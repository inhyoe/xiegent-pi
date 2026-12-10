// Requirement 3 (docs/specs/2026-11-19-colab-gpu-integration-design.md):
// Subagent csearch MCP isolation (explore/debugger/planner/reviewer only) and
// lead session_start background workspace indexing (`uv run --script <csearch.py> index --workspace <cwd> --require-online`).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	CSEARCH_DEFAULT_SCRIPT,
	CSEARCH_ROLES,
	CSEARCH_SEMANTIC_SEARCH_TOOL,
	CSEARCH_STATE_KEY,
	CSEARCH_TOOL_GLOB,
	csearchMcpExcludeEntries,
	csearchMcpToolEntries,
	maybeIndexCsearchWorkspace,
	resolveCsearchScriptPath,
	shutdownCsearchInits,
} from "../extensions/xiegent-task/csearch-mcp.ts";
import { childSpawnArgs, createChildState, runChild } from "../extensions/xiegent-task/child-run.ts";
import { CODEGRAPH_TOOL_GLOB } from "../extensions/xiegent-task/codegraph-mcp.ts";
import { TASK_DEPTH_ENV } from "../extensions/shared/task-env.ts";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, timeoutMs = 10_000, label = "condition") {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await cond()) return;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await sleep(20);
	}
}

const cleanupPaths = [];

function mkTempDir(prefix = "xg-cs-") {
	const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	cleanupPaths.push(d);
	return d;
}

function flagValue(args, flag) {
	const idx = args.indexOf(flag);
	return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function resetCsearchSlot() {
	delete globalThis[CSEARCH_STATE_KEY];
}

beforeEach(() => {
	resetCsearchSlot();
});

afterEach(async () => {
	try {
		await shutdownCsearchInits("exit");
	} catch {
		/* ignore */
	}
	resetCsearchSlot();
	for (const dir of cleanupPaths.splice(0)) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	}
});

function makeCleanBaseEnv(extra = {}) {
	return {
		PATH: process.env.PATH,
		Path: process.env.Path,
		PATHEXT: process.env.PATHEXT,
		SYSTEMROOT: process.env.SYSTEMROOT,
		SystemRoot: process.env.SystemRoot,
		TEMP: process.env.TEMP,
		TMP: process.env.TMP,
		HOME: process.env.HOME,
		USERPROFILE: process.env.USERPROFILE,
		...extra,
	};
}

function initGitRepo(dir) {
	fs.mkdirSync(dir, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["config", "user.name", "xiegent-test"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["config", "user.email", "xiegent-test@example.invalid"], { cwd: dir, windowsHide: true });
	fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
	execFileSync("git", ["add", "README.md"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, windowsHide: true });
}

let factoryCache;
function getFactoryLoader() {
	if (factoryCache) return factoryCache();
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "xg-cs-factory-")));
	const stub = (name, code) => {
		const dir = path.join(root, "node_modules", ...name.split("/"));
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
		fs.writeFileSync(path.join(dir, "index.js"), code);
	};
	const stubAgentDir = path.join(root, "stub-agent");
	fs.mkdirSync(stubAgentDir, { recursive: true });
	fs.writeFileSync(path.join(stubAgentDir, "xiegent-task.json"), JSON.stringify({ retries: 0 }));
	stub("@earendil-works/pi-coding-agent", `export const getAgentDir = () => ${JSON.stringify(stubAgentDir)};\nexport const getMarkdownTheme = () => ({});\n`);
	stub(
		"@earendil-works/pi-tui",
		"export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(t) { this.text = t; } }\nexport const truncateToWidth = (s) => s;\n",
	);
	stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");
	fs.cpSync(path.join(repoRoot, "extensions"), path.join(root, "extensions"), { recursive: true });
	const href = pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href;
	process.on("exit", () => {
		try {
			fs.rmSync(root, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	});
	let copySeq = 0;
	factoryCache = async () => {
		const mod = await import(`${href}?cs=${++copySeq}`);
		return mod.default;
	};
	return factoryCache();
}

function createFakePi() {
	const handlers = {};
	const pi = {
		on: (name, fn) => {
			(handlers[name] ??= []).push(fn);
			return () => {};
		},
		registerTool: () => {},
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async () => {},
		registerMcpServer: () => {},
	};
	const makeCtx = (cwd) => ({
		hasUI: false,
		mode: "print",
		cwd,
		ui: { notify: () => {} },
		modelRegistry: { findOfType: () => undefined, classify: async () => undefined },
	});
	return { pi, handlers, makeCtx };
}

function writeFakeUvScript(dir, opts = {}) {
	const script = path.join(dir, "fake-uv.mjs");
	const logFile = path.join(dir, "uv-calls.jsonl");
	const exitCode = opts.exitCode ?? 0;
	const hangMs = opts.hangMs ?? 0;
	fs.writeFileSync(
		script,
		[
			'import fs from "node:fs";',
			`const logFile = ${JSON.stringify(logFile)};`,
			`fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd() }) + "\\n");`,
			hangMs > 0
				? `setTimeout(() => process.exit(${exitCode}), ${hangMs});`
				: `process.exit(${exitCode});`,
		].join("\n"),
	);
	const readCalls = () => {
		if (!fs.existsSync(logFile)) return [];
		return fs
			.readFileSync(logFile, "utf8")
			.trim()
			.split(/\r?\n/)
			.filter(Boolean)
			.map((l) => JSON.parse(l));
	};
	return { script, logFile, readCalls };
}

test("Scenario 3-1(a): with csearch in mcp.json, only the 4 allowed roles receive semantic_search and all others are excluded", () => {
	const base = mkTempDir();
	const agentDir = path.join(base, "agent");
	const cwd = path.join(base, "work");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				csearch: { command: "uv", args: ["run", "--script", "C:/tools/csearch/csearch.py", "mcp"], exposure: "direct" },
			},
		}),
	);

	assert.deepEqual([...CSEARCH_ROLES].sort(), ["debugger", "explore", "planner", "reviewer"]);

	for (const role of ["explore", "agent:debugger", "planner", "reviewer"]) {
		assert.deepEqual(csearchMcpToolEntries(role, { agentDir, cwd }), [CSEARCH_SEMANTIC_SEARCH_TOOL], `${role} tools`);
		assert.deepEqual(csearchMcpExcludeEntries(role), [], `${role} exclude`);
	}

	for (const role of ["backend", "frontend", "devops", "qa", undefined]) {
		assert.deepEqual(csearchMcpToolEntries(role, { agentDir, cwd }), [], `${String(role)} tools`);
		assert.deepEqual(csearchMcpExcludeEntries(role), [CSEARCH_TOOL_GLOB], `${String(role)} exclude`);
	}
});

test("Scenario 3-1(a-variants): role normalization matches codegraph (case/whitespace/agent: prefix) and rejects lookalikes like explorer", () => {
	const base = mkTempDir();
	const agentDir = path.join(base, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { csearch: { command: "uv", args: ["run", "--script", "csearch.py", "mcp"] } } }),
	);

	for (const variant of ["agent:Explore", " explore ", "EXPLORE", "  agent:Reviewer  "]) {
		assert.deepEqual(csearchMcpToolEntries(variant, { agentDir }), [CSEARCH_SEMANTIC_SEARCH_TOOL], variant);
		assert.deepEqual(csearchMcpExcludeEntries(variant), [], variant);
	}

	for (const bad of ["explorer", "category:quick", "category:explore", "", "   ", undefined]) {
		assert.deepEqual(csearchMcpToolEntries(bad, { agentDir }), [], String(bad));
		assert.deepEqual(csearchMcpExcludeEntries(bad), [CSEARCH_TOOL_GLOB], String(bad));
	}
});

test("Scenario 3-1(b): missing/broken/disabled/unregistered mcp.json or omitted opts fail closed for tools while preserving role exclude behavior", () => {
	const base = mkTempDir();
	const emptyAgent = path.join(base, "empty-agent");
	const brokenAgent = path.join(base, "broken-agent");
	const disabledAgent = path.join(base, "disabled-agent");
	const otherServerAgent = path.join(base, "other-agent");
	for (const d of [emptyAgent, brokenAgent, disabledAgent, otherServerAgent]) fs.mkdirSync(d, { recursive: true });

	fs.writeFileSync(path.join(brokenAgent, "mcp.json"), "{bad json");
	fs.writeFileSync(
		path.join(disabledAgent, "mcp.json"),
		JSON.stringify({ mcpServers: { csearch: { command: "uv", enabled: false } } }),
	);
	fs.writeFileSync(
		path.join(otherServerAgent, "mcp.json"),
		JSON.stringify({ mcpServers: { other: { command: "node" } } }),
	);

	// Omitted opts
	assert.deepEqual(csearchMcpToolEntries("explore"), []);
	assert.deepEqual(csearchMcpToolEntries("backend"), []);
	assert.deepEqual(csearchMcpExcludeEntries("explore"), []);
	assert.deepEqual(csearchMcpExcludeEntries("backend"), [CSEARCH_TOOL_GLOB]);

	// Missing, broken, disabled, unregistered mcp.json
	for (const agentDir of [emptyAgent, brokenAgent, disabledAgent, otherServerAgent]) {
		assert.deepEqual(csearchMcpToolEntries("explore", { agentDir }), [], agentDir);
		assert.deepEqual(csearchMcpToolEntries("backend", { agentDir }), [], agentDir);
	}

	// Project-level <cwd>/.pi/mcp.json with valid csearch enables explore
	const projCwd = path.join(base, "proj");
	fs.mkdirSync(path.join(projCwd, ".pi"), { recursive: true });
	fs.writeFileSync(
		path.join(projCwd, ".pi", "mcp.json"),
		JSON.stringify({ mcpServers: { csearch: { command: "uv", args: ["run", "--script", "csearch.py", "mcp"] } } }),
	);
	assert.deepEqual(csearchMcpToolEntries("explore", { agentDir: emptyAgent, cwd: projCwd }), [CSEARCH_SEMANTIC_SEARCH_TOOL]);
});

test("Scenario 3-1(c): childSpawnArgs combines codegraph and csearch excludes without duplicates for backend and omits --exclude-tools for clean explore", async () => {
	const base = mkTempDir();
	const emptyBin = path.join(base, "empty-bin");
	const agentDir = path.join(base, "agent");
	const cwd = path.join(base, "work");
	fs.mkdirSync(emptyBin, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { csearch: { command: "uv", args: ["run", "--script", "csearch.py", "mcp"] } } }),
	);

	const cleanOpts = { pathDirs: [emptyBin], agentDir, cwd, homeDir: base, log: () => {} };
	const exploreSpec = {
		label: "exp",
		target: "agent:explore",
		prompt: "find",
		systemPrompt: "sys",
		tools: ["read", "grep"],
		cwd,
		timeoutMs: 10_000,
	};
	const backendSpec = {
		...exploreSpec,
		label: "be",
		target: "agent:backend",
	};

	const exploreArgs = childSpawnArgs(exploreSpec, "/tmp/sys.md", ["read", "grep"], undefined, cleanOpts);
	assert.equal(exploreArgs.includes("--exclude-tools"), false, "clean explore must not receive --exclude-tools");

	const backendArgs = childSpawnArgs(backendSpec, "/tmp/sys.md", ["read", "grep"], undefined, cleanOpts);
	const excluded = flagValue(backendArgs, "--exclude-tools")?.split(",") ?? [];
	assert.deepEqual(excluded, [CODEGRAPH_TOOL_GLOB, CSEARCH_TOOL_GLOB]);
	assert.equal(new Set(excluded).size, excluded.length, "exclude-tools must have no duplicates");

	// Also prove runChild includes mcp__csearch__semantic_search for explore when mcp.json has csearch
	const seen = [];
	const stubSpawn = (command, args) => {
		seen.push({ command, args: [...args] });
		throw new Error("stop after capturing spawn args");
	};
	await runChild(exploreSpec, createChildState(exploreSpec), 4, undefined, () => {}, {
		spawnFn: stubSpawn,
		codegraphOpts: { ...cleanOpts, baseEnv: { XIEGENT_DOCS_MCP: "off" } },
	}).catch(() => {});
	assert.equal(seen.length, 1);
	const runTools = flagValue(seen[0].args, "--tools")?.split(",") ?? [];
	assert.ok(runTools.includes(CSEARCH_SEMANTIC_SEARCH_TOOL), `explore --tools must include ${CSEARCH_SEMANTIC_SEARCH_TOOL}: ${runTools.join(",")}`);
});

test("Scenario 3-2: session_start triggers background uv index --require-online only when lead, Colab online, and git repo; double session_start runs once", async () => {
	const base = mkTempDir();
	const binDir = path.join(base, "bin");
	const agentDir = path.join(base, "agent");
	const gitRepo = path.join(base, "공백 한글 repo");
	const nonGitDir = path.join(base, "not-git");
	const fakeScriptPath = path.join(base, "csearch.py");
	fs.mkdirSync(binDir, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(nonGitDir, { recursive: true });
	fs.writeFileSync(fakeScriptPath, "# fake\n");
	initGitRepo(gitRepo);

	const factory = await getFactoryLoader();
	const onlineHealth = async () => ({ ok: true, idleSeconds: 12, idleStopMin: 45, remainingMin: 44, atMs: Date.now() });
	const offlineHealth = async () => ({ ok: false, reason: "network" });

	// (a) Colab online + git repo (with spaces & Korean in cwd) + two session_start calls -> exactly 1 uv call
	const fakeUvA = writeFakeUvScript(base);
	const fakeA = createFakePi();
	factory(fakeA.pi, {
		codegraphOpts: { pathDirs: [binDir], agentDir, cwd: gitRepo, homeDir: base, baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }), log: () => {} },
		csearchOpts: {
			uvCommand: process.execPath,
			uvArgsPrefix: [fakeUvA.script],
			csearchScript: fakeScriptPath,
			checkHealthFn: onlineHealth,
			baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }),
			log: () => {},
		},
	});
	const retA = fakeA.handlers.session_start[0]({ reason: "startup" }, fakeA.makeCtx(gitRepo));
	assert.equal(retA, undefined, "session_start must not block on background csearch indexing");
	fakeA.handlers.session_start[0]({ reason: "startup" }, fakeA.makeCtx(gitRepo));
	await until(() => fakeUvA.readCalls().length >= 1, 5000, "fake uv call");
	await sleep(80);
	const callsA = fakeUvA.readCalls();
	assert.equal(callsA.length, 1, "two session_start calls in the same session must spawn uv once");
	assert.deepEqual(callsA[0].argv, ["run", "--script", fakeScriptPath, "index", "--workspace", gitRepo, "--require-online"]);
	assert.equal(callsA[0].cwd, gitRepo);

	// Reset slot before subcases (b)-(d)
	resetCsearchSlot();

	// (b) Colab offline + git repo -> 0 uv calls
	const dirB = path.join(base, "case-b");
	fs.mkdirSync(dirB, { recursive: true });
	const fakeUvB = writeFakeUvScript(dirB);
	const fakeB = createFakePi();
	factory(fakeB.pi, {
		codegraphOpts: { pathDirs: [binDir], agentDir, cwd: gitRepo, homeDir: base, baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }), log: () => {} },
		csearchOpts: {
			uvCommand: process.execPath,
			uvArgsPrefix: [fakeUvB.script],
			csearchScript: fakeScriptPath,
			checkHealthFn: offlineHealth,
			baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }),
			log: () => {},
		},
	});
	fakeB.handlers.session_start[0]({ reason: "startup" }, fakeB.makeCtx(gitRepo));
	await sleep(100);
	assert.equal(fakeUvB.readCalls().length, 0, "Colab offline must result in 0 uv calls");

	resetCsearchSlot();

	// (c) Colab online + non-git dir -> 0 uv calls
	const dirC = path.join(base, "case-c");
	fs.mkdirSync(dirC, { recursive: true });
	const fakeUvC = writeFakeUvScript(dirC);
	const fakeC = createFakePi();
	factory(fakeC.pi, {
		codegraphOpts: { pathDirs: [binDir], agentDir, cwd: nonGitDir, homeDir: base, baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }), log: () => {} },
		csearchOpts: {
			uvCommand: process.execPath,
			uvArgsPrefix: [fakeUvC.script],
			csearchScript: fakeScriptPath,
			checkHealthFn: onlineHealth,
			baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }),
			log: () => {},
		},
	});
	fakeC.handlers.session_start[0]({ reason: "startup" }, fakeC.makeCtx(nonGitDir));
	await sleep(100);
	assert.equal(fakeUvC.readCalls().length, 0, "non-git directory must result in 0 uv calls");

	resetCsearchSlot();

	// (d) Child session (PI_TASK_DEPTH=1) + Colab online + git repo -> 0 uv calls
	const dirD = path.join(base, "case-d");
	fs.mkdirSync(dirD, { recursive: true });
	const fakeUvD = writeFakeUvScript(dirD);
	const fakeD = createFakePi();
	factory(fakeD.pi, {
		codegraphOpts: { pathDirs: [binDir], agentDir, cwd: gitRepo, homeDir: base, baseEnv: makeCleanBaseEnv({ [TASK_DEPTH_ENV]: "1", XIEGENT_DOCS_MCP: "off" }), log: () => {} },
		csearchOpts: {
			uvCommand: process.execPath,
			uvArgsPrefix: [fakeUvD.script],
			csearchScript: fakeScriptPath,
			checkHealthFn: onlineHealth,
			baseEnv: makeCleanBaseEnv({ [TASK_DEPTH_ENV]: "1", XIEGENT_DOCS_MCP: "off" }),
			log: () => {},
		},
	});
	assert.equal(fakeD.handlers.session_start, undefined, "child session registers no lead session_start handler");
	const directChildOutcome = await maybeIndexCsearchWorkspace({
		cwd: gitRepo,
		uvCommand: process.execPath,
		uvArgsPrefix: [fakeUvD.script],
		csearchScript: fakeScriptPath,
		checkHealthFn: onlineHealth,
		baseEnv: makeCleanBaseEnv({ [TASK_DEPTH_ENV]: "1" }),
		log: () => {},
	});
	assert.equal(directChildOutcome.kind, "child");
	assert.equal(fakeUvD.readCalls().length, 0, "child session must result in 0 uv calls");
});

test("uv missing, uv non-zero exit, and session_shutdown cleanup do not throw and resolve csearch.py arg -> CSEARCH_SCRIPT -> default", async () => {
	const base = mkTempDir();
	const emptyBin = path.join(base, "empty-bin");
	const repo = path.join(base, "repo");
	fs.mkdirSync(emptyBin, { recursive: true });
	initGitRepo(repo);

	// Script path priority: arg -> CSEARCH_SCRIPT -> default
	assert.equal(resolveCsearchScriptPath({ csearchScript: "X:/custom.py", baseEnv: { CSEARCH_SCRIPT: "Y:/env.py" } }), "X:/custom.py");
	assert.equal(resolveCsearchScriptPath({ baseEnv: { CSEARCH_SCRIPT: "Y:/env.py" } }), "Y:/env.py");
	assert.equal(resolveCsearchScriptPath({ csearchHome: path.join(base, "no-install"), baseEnv: {} }), CSEARCH_DEFAULT_SCRIPT);
	// R7: install.json in the csearch home beats the default (real temp csearch.py).
	const installHome = path.join(base, "csearch-home");
	const installedScript = path.join(base, "installed", "csearch.py");
	fs.mkdirSync(path.dirname(installedScript), { recursive: true });
	fs.mkdirSync(installHome, { recursive: true });
	fs.writeFileSync(installedScript, "# fake\n");
	const installedPosix = installedScript.split(path.sep).join("/");
	fs.writeFileSync(path.join(installHome, "install.json"), JSON.stringify({ version: 1, script: installedPosix }));
	assert.equal(resolveCsearchScriptPath({ baseEnv: {}, csearchHome: installHome }), installedPosix);

	const onlineHealth = async () => ({ ok: true, idleSeconds: 1, idleStopMin: 45, remainingMin: 44, atMs: Date.now() });

	// Missing uv on PATH -> no throw, uv-not-found
	const missingOutcome = await maybeIndexCsearchWorkspace({
		cwd: repo,
		pathDirs: [emptyBin],
		baseEnv: makeCleanBaseEnv({ PATH: emptyBin, Path: emptyBin }),
		checkHealthFn: onlineHealth,
		log: () => {},
	});
	assert.equal(missingOutcome.kind, "uv-not-found");

	resetCsearchSlot();

	// Failing uv (exit code 1) -> no throw, settled failure result
	const failDir = path.join(base, "fail");
	fs.mkdirSync(failDir, { recursive: true });
	const failUv = writeFakeUvScript(failDir, { exitCode: 1 });
	const failOutcome = await maybeIndexCsearchWorkspace({
		cwd: repo,
		uvCommand: process.execPath,
		uvArgsPrefix: [failUv.script],
		csearchScript: path.join(base, "csearch.py"),
		checkHealthFn: onlineHealth,
		baseEnv: makeCleanBaseEnv(),
		log: () => {},
	});
	assert.equal(failOutcome.kind, "started");
	assert.equal(failOutcome.result.ok, false);
	assert.equal(failOutcome.result.reason, "nonzero-exit");

	resetCsearchSlot();

	// In-flight uv process is terminated on session_shutdown (non-reload)
	const hangDir = path.join(base, "hang");
	fs.mkdirSync(hangDir, { recursive: true });
	const hangUv = writeFakeUvScript(hangDir, { hangMs: 60_000 });
	const hangPromise = maybeIndexCsearchWorkspace({
		cwd: repo,
		uvCommand: process.execPath,
		uvArgsPrefix: [hangUv.script],
		csearchScript: path.join(base, "csearch.py"),
		checkHealthFn: onlineHealth,
		baseEnv: makeCleanBaseEnv(),
		log: () => {},
	});
	await until(() => hangUv.readCalls().length >= 1, 5000, "hanging uv started");
	await shutdownCsearchInits("exit");
	const hangOutcome = await hangPromise;
	assert.equal(hangOutcome.kind, "started");
	assert.equal(hangOutcome.result.ok, false);
	assert.equal(hangOutcome.result.reason, "shutdown-killed");
});

test("R3.3: explore, debugger, planner, and reviewer prompts keep frontmatter tools and carry semantic_search guidance", () => {
	const expectedSemanticGuidance =
		"For questions about behavior or flow (where something is handled, how a value moves, what happens when X), even when you know an identifier, and for natural-language searches where identifiers or file names are unknown (bug symptoms, cross-language design-to-code mapping, or related multi-file lookup), call `semantic_search` once first before guessing keywords; use `grep` or `find` first only to locate a definition you can name, and switch to `semantic_search` after two keyword searches return nothing; if it fails, is unavailable, or returns insufficient results, continue with `codegraph_explore`, `grep`, `find`, and `read`.";

	const expectedToolsLine = {
		"explore.md": "tools: read, grep, find, ls",
		"debugger.md": "tools: read, grep, find, ls, bash",
		"planner.md": "tools: read, grep, find, ls, write, edit",
		// 2026-12-07 user decision (review in one round, the reviewer fixes what it finds): reviewer gained write.
		"reviewer.md": "tools: read, grep, find, ls, bash, edit, write",
	};

	for (const [file, toolsLine] of Object.entries(expectedToolsLine)) {
		const content = fs.readFileSync(path.join(repoRoot, "extensions", "xiegent-task", "agents", file), "utf8").replace(/\r\n/g, "\n");
		assert.equal(content.split("\n")[3], toolsLine, `${file} frontmatter tools unchanged`);
		assert.ok(content.includes(expectedSemanticGuidance), `${file} must carry semantic_search guidance`);
		assert.ok(
			content.includes("Its name in your tool list is `mcp__csearch__semantic_search`; call it by that name."),
			`${file} must name the real csearch tool (children never called the short name)`,
		);
	}
});

// ---- index idle timeout / max cap (fake spawn + fake clock, no real waiting) ----

const IDLE_MS = 120_000;
const MAX_MS = 1_800_000;
const onlineHealthForIdle = async () => ({ ok: true, idleSeconds: 1, idleStopMin: 45, remainingMin: 44, atMs: Date.now() });

function createFakeClock() {
	let now = 0;
	let nextId = 1;
	const timers = [];
	return {
		timers,
		setTimer: (fn, ms) => {
			const timer = { id: nextId++, fn, at: now + ms, ms, cleared: false, fired: false };
			timers.push(timer);
			return timer;
		},
		clearTimer: (timer) => {
			timer.cleared = true;
		},
		advance(ms) {
			const target = now + ms;
			for (;;) {
				const due = timers.filter((t) => !t.cleared && !t.fired && t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
				if (!due) break;
				now = Math.max(now, due.at);
				due.fired = true;
				due.fn();
			}
			now = target;
		},
		pending: () => timers.filter((t) => !t.cleared && !t.fired),
	};
}

/** Fake child: kill() closes it (code null) unless `closeOnKill` is false. */
function createFakeIndexChild({ closeOnKill = true } = {}) {
	const child = new EventEmitter();
	child.stderr = new EventEmitter();
	child.pid = 4242;
	child.exitCode = null;
	child.killCalls = 0;
	child.unref = () => {};
	child.kill = () => {
		child.killCalls++;
		if (closeOnKill) child.emit("close", null);
		return true;
	};
	return child;
}

async function startFakeIndex(childOpts, extraOpts = {}) {
	const base = mkTempDir();
	const repo = path.join(base, "repo");
	initGitRepo(repo);
	const clock = createFakeClock();
	const child = createFakeIndexChild(childOpts);
	let spawned = false;
	const logs = [];
	const promise = maybeIndexCsearchWorkspace({
		cwd: repo,
		uvCommand: process.execPath,
		uvArgsPrefix: [],
		csearchScript: path.join(base, "csearch.py"),
		checkHealthFn: onlineHealthForIdle,
		baseEnv: makeCleanBaseEnv(),
		log: (line) => logs.push(line),
		spawnFn: () => {
			spawned = true;
			return child;
		},
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		...extraOpts,
	});
	await until(() => spawned, 5000, "fake index child spawned");
	return { child, clock, logs, promise };
}

test("index: steady stderr progress for 130s then exit 0 is ok with no warning (idle timer re-armed, not killed at 120s)", async () => {
	const { child, clock, logs, promise } = await startFakeIndex();
	for (let t = 2; t <= 130; t += 2) {
		clock.advance(2000);
		child.stderr.emit("data", Buffer.from(`[색인] 파일 ${t}/645 · ${t}초 경과\n`));
	}
	assert.equal(child.killCalls, 0);
	child.emit("close", 0);
	const outcome = await promise;
	assert.equal(outcome.kind, "started");
	assert.deepEqual(outcome.result, { ok: true, exitCode: 0 });
	assert.equal(logs.length, 0);
});

test("index: child that never writes stderr is killed by the idle limit, detail says no output", async () => {
	const { child, clock, logs, promise } = await startFakeIndex();
	clock.advance(IDLE_MS - 1);
	assert.equal(child.killCalls, 0, "not killed before the idle limit");
	clock.advance(1);
	assert.equal(child.killCalls, 1);
	const outcome = await promise;
	assert.equal(outcome.result.ok, false);
	assert.equal(outcome.result.reason, "timeout");
	assert.equal(outcome.result.detail, "진행 출력 없이 120초 지남 · 마지막 출력: 없음");
	assert.equal(logs.length, 1);
	assert.ok(logs[0].endsWith("(timeout): 진행 출력 없이 120초 지남 · 마지막 출력: 없음"), logs[0]);
});

test("index: child that wrote a few lines then stalled reports the last lines (multi-line chunk, mid-line split, CRLF)", async () => {
	const { child, clock, promise } = await startFakeIndex();
	child.stderr.emit("data", "[색인] 1/9 파일\r\n[색인] 2/9 파일\r\n");
	child.stderr.emit("data", Buffer.from("[색인] 임베딩 25"));
	child.stderr.emit("data", Buffer.from("6/900 청크 · 40초 경과\r\n\r\n"));
	clock.advance(IDLE_MS);
	const outcome = await promise;
	assert.equal(outcome.result.reason, "timeout");
	assert.equal(
		outcome.result.detail,
		"진행 출력 없이 120초 지남 · 마지막 출력: [색인] 1/9 파일 / [색인] 2/9 파일 / [색인] 임베딩 256/900 청크 · 40초 경과",
	);
	assert.ok(!outcome.result.detail.includes("\r"));
});

test("index: last output keeps only the final 3 lines and at most 300 chars", async () => {
	const { child, clock, promise } = await startFakeIndex();
	child.stderr.emit("data", "a1\na2\na3\na4\n");
	child.stderr.emit("data", `${"x".repeat(500)}END\n`);
	clock.advance(IDLE_MS);
	const { detail } = (await promise).result;
	const last = detail.split("마지막 출력: ")[1];
	assert.equal(last.length, 300);
	assert.ok(last.endsWith("a4 / " + "x".repeat(500) + "END") || last.endsWith("x".repeat(290) + "END"));
	assert.ok(!last.includes("a1") && !last.includes("a2"));
});

test("index: secrets in the stderr tail are masked before the warning is built", async () => {
	const secret = ["ghp", "_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4"].join("");
	const { child, clock, logs, promise } = await startFakeIndex();
	child.stderr.emit("data", `[색인] 인증 실패 ${secret}\n`);
	clock.advance(IDLE_MS);
	const { detail } = (await promise).result;
	assert.ok(detail.includes("인증 실패"), "surrounding text kept");
	assert.ok(!detail.includes(secret) && !logs[0].includes(secret));
});

test("index: output that keeps coming is still killed by the overall cap, detail names the cap", async () => {
	const { child, clock, promise } = await startFakeIndex();
	let t = 0;
	while (child.killCalls === 0 && t < MAX_MS + 10_000) {
		clock.advance(2000);
		t += 2000;
		if (child.killCalls === 0) child.stderr.emit("data", `[색인] ${t / 1000}초 경과\n`);
	}
	assert.equal(t, MAX_MS, "killed exactly at the cap, not before");
	const outcome = await promise;
	assert.equal(outcome.result.reason, "timeout");
	assert.equal(
		outcome.result.detail,
		`전체 상한 30분 넘김 · 마지막 출력: [색인] ${(MAX_MS - 6000) / 1000}초 경과 / [색인] ${(MAX_MS - 4000) / 1000}초 경과 / [색인] ${(MAX_MS - 2000) / 1000}초 경과`,
	);
});

test("index: indexMaxMs and indexTimeoutMs opts are honoured", async () => {
	const { child, clock, promise } = await startFakeIndex(undefined, { indexTimeoutMs: 5_000, indexMaxMs: 60_000 });
	clock.advance(5_000);
	assert.equal(child.killCalls, 1);
	assert.equal((await promise).result.detail, "진행 출력 없이 5초 지남 · 마지막 출력: 없음");
	resetCsearchSlot();
	const second = await startFakeIndex(undefined, { indexTimeoutMs: 5_000, indexMaxMs: 60_000 });
	for (let i = 0; i < 20 && second.child.killCalls === 0; i++) {
		second.clock.advance(4_000);
		if (second.child.killCalls === 0) second.child.stderr.emit("data", "tick\n");
	}
	assert.equal((await second.promise).result.detail, "전체 상한 1분 넘김 · 마지막 출력: tick / tick / tick");
});

test("index: stderr arriving after the timeout fired does not re-arm the idle timer", async () => {
	const { child, clock, promise } = await startFakeIndex({ closeOnKill: false });
	clock.advance(IDLE_MS);
	assert.equal(child.killCalls, 1);
	const timersBefore = clock.timers.length;
	child.stderr.emit("data", "late line\n");
	assert.equal(clock.timers.length, timersBefore, "no new timer after the kill");
	child.emit("close", null);
	const outcome = await promise;
	assert.equal(outcome.result.reason, "timeout");
	assert.ok(outcome.result.detail.startsWith("진행 출력 없이 120초 지남"), "cause stays idle");
});

test("index: stderr arriving after close is ignored and no timer is left pending (clearTimer called)", async () => {
	const { child, clock, promise } = await startFakeIndex();
	child.stderr.emit("data", "x\n");
	child.emit("close", 0);
	assert.deepEqual((await promise).result, { ok: true, exitCode: 0 });
	assert.equal(clock.pending().length, 0, "every timer cleared after close");
	const timersBefore = clock.timers.length;
	child.stderr.emit("data", "late\n");
	assert.equal(clock.timers.length, timersBefore, "late data does not arm a timer");
	assert.equal(clock.pending().length, 0);
});

test("index: nonzero exit still reports the stderr tail and shutdown-kill keeps its reason", async () => {
	const { child, promise } = await startFakeIndex();
	child.stderr.emit("data", "boom happened\n");
	child.emit("close", 3);
	const outcome = await promise;
	assert.equal(outcome.result.reason, "nonzero-exit");
	assert.equal(outcome.result.detail, "boom happened");
	resetCsearchSlot();
	const second = await startFakeIndex();
	await shutdownCsearchInits("exit");
	const shut = await second.promise;
	assert.equal(shut.result.reason, "shutdown-killed");
	assert.equal(shut.result.detail, "shutdown-killed");
});
