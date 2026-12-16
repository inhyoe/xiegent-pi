// Requirements 5, 6, 7, and 8 of docs/specs/2026-11-15-adopt-skills-codegraph-ponytail-design.md.
// Driven through the real xiegentTask extension factory, session_start / session_shutdown handlers,
// childSpawnArgs, runChild, and codegraph-mcp exports using argument seams and fake npm packages.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, test } from "node:test";
import { SLOW } from "./slow.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import {
	CODEGRAPH_DESCRIPTION,
	CODEGRAPH_ENV_OVERRIDES,
	CODEGRAPH_FAILURE_MARKER,
	CODEGRAPH_REQUEST_TIMEOUT_SEC,
	CODEGRAPH_STATE_KEY,
	CODEGRAPH_TOOL_GLOB,
	codegraphMcpExcludeEntries,
	codegraphMcpToolEntries,
	getCodegraphSlot,
	maybeInitCodegraphIndex,
	registerCodegraphMcp,
	resolveCodegraphForChildSync,
	resolveCodegraphLauncher,
	resolveCodegraphLauncherSync,
	shutdownCodegraphInits,
} from "../extensions/xiegent-task/codegraph-mcp.ts";
import { childSpawnArgs, createChildState, runChild } from "../extensions/xiegent-task/child-run.ts";
import { TASK_CODEGRAPH_ENV } from "../extensions/shared/task-env.ts";
import { isPidAlive, killPidQuiet, setupFakeCodegraphBin } from "./fixtures/codegraph/helper.mjs";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, timeoutMs = 15_000, label = "condition") {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await cond()) return;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await sleep(20);
	}
}

const cleanupPaths = [];
const cleanupLinks = [];
const cleanupPids = [];

function mkTempDir(prefix = "xg-cg-") {
	const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	cleanupPaths.push(d);
	return d;
}

function resetCodegraphSlot() {
	delete globalThis[CODEGRAPH_STATE_KEY];
}

beforeEach(() => {
	resetCodegraphSlot();
});

afterEach(async () => {
	try {
		await shutdownCodegraphInits("exit");
	} catch {
		/* ignore */
	}
	resetCodegraphSlot();
	for (const pid of cleanupPids.splice(0)) {
		killPidQuiet(pid);
	}
	for (const linkPath of cleanupLinks.splice(0)) {
		try {
			fs.unlinkSync(linkPath);
		} catch {
			/* ignore */
		}
	}
	for (const dir of cleanupPaths.splice(0)) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	}
});

/** Clean baseEnv copy that never touches or depends on global process.env mutations. */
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
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "xg-cg-factory-")));
	// Kept for the duration of this test file, cleaned by process exit or manual cleanup? Register once:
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
		const mod = await import(`${href}?cg=${++copySeq}`);
		return mod.default;
	};
	return factoryCache();
}

function createFakePi() {
	const handlers = {};
	const tools = {};
	const mcpCalls = [];
	const notifications = [];
	const pi = {
		on: (name, fn) => {
			(handlers[name] ??= []).push(fn);
			return () => {};
		},
		registerTool: (tool) => {
			tools[tool.name] = tool;
		},
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async () => {},
		registerMcpServer: (name, config) => {
			mcpCalls.push([name, config]);
		},
	};
	const makeCtx = (cwd) => ({
		hasUI: false,
		mode: "print",
		cwd,
		ui: {
			notify: (msg, level) => notifications.push({ msg, level }),
		},
		modelRegistry: { findOfType: () => undefined, classify: async () => undefined },
	});
	return { pi, handlers, tools, mcpCalls, notifications, makeCtx };
}

/** Fake child spawnFn for child-run: captures command, args, options.env and settles immediately on prompt. */
function makeStubChildSpawnFn(captures) {
	return (command, args, options) => {
		captures.push({ command, args: [...args], env: { ...(options?.env ?? {}) } });
		const proc = new EventEmitter();
		proc.pid = 424242;
		proc.exitCode = null;
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const stdin = new EventEmitter();
		stdin.destroyed = false;
		stdin.writableEnded = false;
		stdin.write = (chunk) => {
			const text = String(chunk);
			if (text.includes('"type":"prompt"') || text.includes('"type": "prompt"')) {
				queueMicrotask(() => {
					const message = {
						role: "assistant",
						content: [{ type: "text", text: "<answer>ok</answer>\n<files></files>" }],
						stopReason: "stop",
						provider: "p",
						model: "m",
						usage: { input: 1, output: 1 },
					};
					stdout.write(JSON.stringify({ type: "message_end", message }) + "\n");
					stdout.write(JSON.stringify({ type: "agent_settled" }) + "\n");
				});
			}
			return true;
		};
		stdin.end = () => {
			stdin.writableEnded = true;
			if (proc.exitCode === null) {
				proc.exitCode = 0;
				queueMicrotask(() => proc.emit("close", 0));
			}
		};
		proc.stdin = stdin;
		proc.stdout = stdout;
		proc.stderr = stderr;
		proc.kill = () => {
			if (proc.exitCode === null) {
				proc.exitCode = 0;
				queueMicrotask(() => proc.emit("close", 0));
			}
			return true;
		};
		proc.unref = () => {};
		return proc;
	};
}

const flagValue = (args, flag) => {
	const idx = args.indexOf(flag);
	return idx >= 0 ? args[idx + 1] : undefined;
};

// ---------------------------------------------------------------- Scenario 5-1

test("Scenario 5-1: when codegraph is missing, factory skips registration with 1 log, 0 notifications, and keeps --exclude-tools on non-allowed roles", async () => {
	const base = mkTempDir("xg-s51-");
	const emptyPathDir = path.join(base, "empty-bin");
	const agentDir = path.join(base, "agent");
	const cwd = path.join(base, "work");
	fs.mkdirSync(emptyPathDir, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });

	const logs = [];
	const captures = [];
	const factory = await getFactoryLoader();
	const fake = createFakePi();
	factory(fake.pi, {
		spawnFn: makeStubChildSpawnFn(captures),
		codegraphOpts: {
			pathDirs: [emptyPathDir],
			agentDir,
			cwd,
			homeDir: base,
			baseEnv: makeCleanBaseEnv({ PI_TASK_DEPTH: "0" }),
			log: (line) => logs.push(line),
		},
	});

	await until(() => logs.length >= 1, 5000, "missing-codegraph log line");
	assert.equal(
		fake.mcpCalls.some(([name]) => name === "codegraph"),
		false,
		"codegraph MCP server must not be registered",
	);
	assert.equal(logs.length, 1, `expected exactly 1 log line, got: ${JSON.stringify(logs)}`);
	assert.match(logs[0], /skipping MCP registration/i);
	assert.equal(fake.notifications.length, 0, "must not notify user");

	const ctx = fake.makeCtx(cwd);
	for (const role of ["explore", "debugger", "backend"]) {
		await fake.tools.task.execute(
			`call-${role}`,
			{
				description: `run ${role}`,
				prompt: "inspect the workspace",
				subagent_type: role,
				single_reason: "Scenario 5-1 single-role verification",
			},
			undefined,
			undefined,
			ctx,
		);
	}
	assert.equal(captures.length, 3);
	const [exp, dbg, be] = captures;

	for (const [label, cap] of [["explore", exp], ["debugger", dbg], ["backend", be]]) {
		const toolsList = (flagValue(cap.args, "--tools") ?? "").split(",");
		assert.equal(toolsList.includes(CODEGRAPH_TOOL_GLOB), false, `${label} --tools must not include ${CODEGRAPH_TOOL_GLOB}`);
		assert.notEqual(cap.env[TASK_CODEGRAPH_ENV], "1", `${label} must not get ${TASK_CODEGRAPH_ENV}=1`);
	}
	assert.equal(exp.args.includes("--exclude-tools"), false, "explore must not get --exclude-tools");
	assert.equal(dbg.args.includes("--exclude-tools"), false, "debugger must not get --exclude-tools");
	assert.equal(flagValue(be.args, "--exclude-tools"), `${CODEGRAPH_TOOL_GLOB},mcp__csearch__*`, "backend must always get --exclude-tools mcp__codegraph__*,mcp__csearch__*");
});

// ---------------------------------------------------------------- Scenario 5-2

test("Scenario 5-2: single launcher resolves npm-shim.js and registered config spawns a real shell:false JS MCP server", async () => {
	const base = mkTempDir("xg-s52-");
	const binDir = path.join(base, "bin");
	const logFile = path.join(base, "shim-calls.jsonl");
	const agentDir = path.join(base, "agent");
	const cwd = path.join(base, "work");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });

	const fakeBin = setupFakeCodegraphBin(binDir, { logFile });
	const fake = createFakePi();
	const logs = [];
	const registered = await registerCodegraphMcp(fake.pi, {
		pathDirs: [binDir],
		agentDir,
		cwd,
		homeDir: base,
		baseEnv: makeCleanBaseEnv(),
		log: (l) => logs.push(l),
	});
	assert.equal(registered, true, `expected registration to succeed, logs=${JSON.stringify(logs)}`);
	assert.equal(fake.mcpCalls.length, 1);
	const [name, config] = fake.mcpCalls[0];
	assert.equal(name, "codegraph");
	assert.deepEqual(config, {
		command: process.execPath,
		args: [fakeBin.shimPath, "serve", "--mcp"],
		env: { ...CODEGRAPH_ENV_OVERRIDES },
		exposure: "hidden",
		toolExposure: { codegraph_explore: "deferred" },
		timeout: CODEGRAPH_REQUEST_TIMEOUT_SEC,
		description: CODEGRAPH_DESCRIPTION,
	});

	// Also prove launcher resolves under explicit darwin/win32 platform probes
	const winRes = await resolveCodegraphLauncher({ pathDirs: [binDir], platform: "win32", pathext: ".COM;.EXE;.BAT;.CMD" });
	assert.deepEqual(winRes, { command: process.execPath, argsPrefix: [fakeBin.shimPath] });
	const posixRes = await resolveCodegraphLauncher({ pathDirs: [binDir], platform: "darwin" });
	const expectedPosixEntry = fs.lstatSync(fakeBin.posixLink).isSymbolicLink()
		? fakeBin.shimPath
		: fs.realpathSync.native(fakeBin.posixLink);
	assert.deepEqual(posixRes, { command: process.execPath, argsPrefix: [expectedPosixEntry] });

	// Spawn the registered command with shell: false exactly as pi does
	const child = spawn(config.command, config.args, {
		cwd,
		shell: false,
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...makeCleanBaseEnv(), ...config.env },
	});
	if (child.pid) cleanupPids.push(child.pid);

	const rpcResponse = await new Promise((resolve, reject) => {
		let outBuf = "";
		let errBuf = "";
		child.stdout.on("data", (d) => {
			outBuf += d.toString();
			const nl = outBuf.indexOf("\n");
			if (nl >= 0) {
				try {
					resolve(JSON.parse(outBuf.slice(0, nl)));
				} catch (e) {
					reject(e);
				}
			}
		});
		child.stderr.on("data", (d) => {
			errBuf += d.toString();
		});
		child.on("error", reject);
		child.on("exit", (code) => {
			if (!outBuf.includes("\n")) reject(new Error(`server exited early (${code}): ${errBuf}`));
		});
		child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
	});

	assert.equal(rpcResponse.id, 1);
	assert.equal(rpcResponse.result.serverInfo.name, "fake-codegraph");

	const exitCode = await new Promise((resolve) => {
		child.once("close", resolve);
		child.stdin.end();
	});
	assert.equal(exitCode, 0);

	const records = fs
		.readFileSync(logFile, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l));
	assert.equal(records.length, 1);
	assert.deepEqual(records[0].argv.slice(-2), ["serve", "--mcp"]);
	assert.equal(records[0].env.CODEGRAPH_TELEMETRY, "0");
	assert.equal(records[0].env.DO_NOT_TRACK, "1");
	assert.equal(records[0].env.CODEGRAPH_NO_DOWNLOAD, "1");
});

// ---------------------------------------------------------------- Scenario 5-3

test("Scenario 5-3: docs-mcp off/on x backend/explore/debugger/lead boundary and child registration gate", async () => {
	const base = mkTempDir("xg-s53-");
	const binDir = path.join(base, "bin");
	const agentDir = path.join(base, "agent");
	const cwd = path.join(base, "work");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	setupFakeCodegraphBin(binDir);

	const factory = await getFactoryLoader();

	async function runLeadAndChild({ docsMcpOff, role }) {
		const captures = [];
		const leadPi = createFakePi();
		const leadBaseEnv = makeCleanBaseEnv(docsMcpOff ? { XIEGENT_DOCS_MCP: "off" } : {});
		factory(leadPi.pi, {
			spawnFn: makeStubChildSpawnFn(captures),
			codegraphOpts: { pathDirs: [binDir], agentDir, cwd, homeDir: base, baseEnv: leadBaseEnv, log: () => {} },
		});
		await until(() => leadPi.mcpCalls.some(([n]) => n === "codegraph"), 5000, "lead codegraph registration");

		await leadPi.tools.task.execute(
			`call-${role}`,
			{
				description: `task ${role}`,
				prompt: "inspect code flow",
				subagent_type: role,
				single_reason: "Scenario 5-3 role gate verification",
			},
			undefined,
			undefined,
			leadPi.makeCtx(cwd),
		);
		assert.equal(captures.length, 1);
		const spawnCap = captures[0];

		const childPi = createFakePi();
		factory(childPi.pi, {
			codegraphOpts: { pathDirs: [binDir], agentDir, cwd, homeDir: base, baseEnv: spawnCap.env, log: () => {} },
		});
		await sleep(30);
		return { leadPi, childPi, spawnCap };
	}

	// (1) docs-mcp off + backend child
	const case1 = await runLeadAndChild({ docsMcpOff: true, role: "backend" });
	assert.equal(flagValue(case1.spawnCap.args, "--exclude-tools"), `${CODEGRAPH_TOOL_GLOB},mcp__csearch__*`);
	assert.equal(flagValue(case1.spawnCap.args, "--tools").includes("mcp__codegraph__"), false);
	assert.equal(case1.spawnCap.env[TASK_CODEGRAPH_ENV], "");
	assert.equal(case1.childPi.mcpCalls.some(([n]) => n === "codegraph"), false);

	// (2) docs-mcp on + backend child
	const case2 = await runLeadAndChild({ docsMcpOff: false, role: "backend" });
	assert.equal(flagValue(case2.spawnCap.args, "--exclude-tools"), `${CODEGRAPH_TOOL_GLOB},mcp__csearch__*`);
	assert.equal(flagValue(case2.spawnCap.args, "--tools").includes("mcp__codegraph__"), false);
	assert.equal(case2.spawnCap.env[TASK_CODEGRAPH_ENV], "");
	assert.equal(case2.childPi.mcpCalls.some(([n]) => n === "codegraph"), false);

	// (3) docs-mcp off + explore child
	const case3 = await runLeadAndChild({ docsMcpOff: true, role: "explore" });
	assert.equal(case3.spawnCap.args.includes("--exclude-tools"), false);
	const expTools = flagValue(case3.spawnCap.args, "--tools").split(",");
	assert.ok(expTools.includes("tool_search"));
	assert.ok(expTools.includes(CODEGRAPH_TOOL_GLOB));
	assert.equal(case3.spawnCap.env[TASK_CODEGRAPH_ENV], "1");
	await until(() => case3.childPi.mcpCalls.some(([n]) => n === "codegraph"), 5000, "explore child codegraph registration");

	// (4) docs-mcp off + debugger child
	const case4 = await runLeadAndChild({ docsMcpOff: true, role: "debugger" });
	assert.equal(case4.spawnCap.args.includes("--exclude-tools"), false);
	const dbgTools = flagValue(case4.spawnCap.args, "--tools").split(",");
	assert.ok(dbgTools.includes("tool_search"));
	assert.ok(dbgTools.includes(CODEGRAPH_TOOL_GLOB));
	assert.equal(case4.spawnCap.env[TASK_CODEGRAPH_ENV], "1");
	await until(() => case4.childPi.mcpCalls.some(([n]) => n === "codegraph"), 5000, "debugger child codegraph registration");

	// (5) lead (depth === 0) registers hidden with only codegraph_explore deferred
	const leadCg = case1.leadPi.mcpCalls.find(([n]) => n === "codegraph");
	assert.ok(leadCg);
	assert.equal(leadCg[1].exposure, "hidden");
	assert.deepEqual(leadCg[1].toolExposure, { codegraph_explore: "deferred" });

	// Also prove runChild seam directly both ways on explore: empty pathDirs vs fake codegraph pathDirs
	const runChildExplore = async (pathDirs) => {
		const seen = [];
		const spec = { label: "t", target: "agent:explore", prompt: "hi", systemPrompt: "sys", tools: ["read", "grep"], cwd, timeoutMs: 10_000 };
		const st = createChildState(spec);
		await runChild(spec, st, 4, undefined, () => {}, {
			spawnFn: makeStubChildSpawnFn(seen),
			codegraphOpts: { pathDirs, agentDir, cwd, homeDir: base, baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }), log: () => {} },
		});
		return flagValue(seen[0].args, "--tools").split(",");
	};
	assert.deepEqual(await runChildExplore([]), ["read", "grep", "ask_lead", "report_lead", "codemode"]);
	assert.deepEqual(await runChildExplore([binDir]), ["read", "grep", "ask_lead", "report_lead", "codemode", "tool_search", CODEGRAPH_TOOL_GLOB]);
});

// ---------------------------------------------------------------- Scenario 5-4

test("Scenario 5-4: existing user mcp.json codegraph entry skips extension registration, keeps file intact, and excludes mcp__codegraph__* from all children", async () => {
	const base = mkTempDir("xg-s54-");
	const emptyBin = path.join(base, "empty-bin");
	const agentDir = path.join(base, "agent");
	const cwd = path.join(base, "work");
	fs.mkdirSync(emptyBin, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });

	const mcpFile = path.join(agentDir, "mcp.json");
	const mcpContent = JSON.stringify({ mcpServers: { codegraph: { command: "node", args: ["user-cg.js"] } } }, null, 2);
	fs.writeFileSync(mcpFile, mcpContent);

	const logs = [];
	const captures = [];
	const factory = await getFactoryLoader();
	const fake = createFakePi();
	factory(fake.pi, {
		spawnFn: makeStubChildSpawnFn(captures),
		codegraphOpts: {
			pathDirs: [emptyBin],
			agentDir,
			cwd,
			homeDir: base,
			baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }),
			log: (l) => logs.push(l),
		},
	});

	await until(() => logs.length >= 1, 5000, "skip mcp.json log");
	assert.equal(fake.mcpCalls.some(([n]) => n === "codegraph"), false);
	assert.equal(logs.length, 1);
	assert.match(logs[0], /skipping codegraph MCP registration/);
	assert.equal(fs.readFileSync(mcpFile, "utf8"), mcpContent, "mcp.json must never be modified");

	const ctx = fake.makeCtx(cwd);
	await fake.tools.task.execute(
		"c-be",
		{ description: "be", prompt: "edit", subagent_type: "backend", single_reason: "Scenario 5-4 backend check" },
		undefined,
		undefined,
		ctx,
	);
	await fake.tools.task.execute(
		"c-exp",
		{ description: "exp", prompt: "find", subagent_type: "explore", single_reason: "Scenario 5-4 explore check" },
		undefined,
		undefined,
		ctx,
	);

	assert.equal(captures.length, 2);
	const [be, exp] = captures;
	assert.equal(flagValue(be.args, "--exclude-tools"), `${CODEGRAPH_TOOL_GLOB},mcp__csearch__*`);
	assert.equal(flagValue(exp.args, "--exclude-tools"), CODEGRAPH_TOOL_GLOB);
	const expTools = flagValue(exp.args, "--tools").split(",");
	assert.equal(expTools.includes("tool_search"), false);
	assert.equal(expTools.includes(CODEGRAPH_TOOL_GLOB), false);

	// Also verify pure helpers for <cwd>/.pi/mcp.json
	const projCwd = path.join(base, "proj");
	fs.mkdirSync(path.join(projCwd, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(projCwd, ".pi", "mcp.json"), mcpContent);
	assert.deepEqual(
		await codegraphMcpToolEntries("explore", { pathDirs: [emptyBin], agentDir: path.join(base, "clean-agent"), cwd: projCwd }),
		[],
	);
	assert.deepEqual(codegraphMcpExcludeEntries("backend"), [CODEGRAPH_TOOL_GLOB]);
	assert.deepEqual(
		codegraphMcpExcludeEntries("explore", { agentDir: path.join(base, "clean-agent"), cwd: projCwd }),
		[CODEGRAPH_TOOL_GLOB],
	);
	assert.deepEqual(codegraphMcpExcludeEntries("explore", { agentDir: path.join(base, "clean-agent"), cwd: base }), []);
});

// ---------------------------------------------------------------- Scenario 6-1

test("Scenario 6-1: child/home/non-git/already-indexed/case-variant guards and linked worktree non-blocking init -y", SLOW, async () => {
	const base = mkTempDir("xg-s61-");
	const binDir = path.join(base, "bin");
	const logFile = path.join(base, "init-calls.jsonl");
	setupFakeCodegraphBin(binDir, { logFile, initMode: "success" });

	// (1) child env -> { kind: "child" }, 0 spawns
	const r1 = await maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: base,
		homeDir: path.join(base, "other-home"),
		baseEnv: makeCleanBaseEnv({ PI_TASK_DEPTH: "1" }),
	});
	assert.deepEqual(r1, { kind: "child" });

	// (2) homeDir match (including symlink alias and case variant) -> { kind: "home-dir" }, 0 spawns
	const homeRepo = path.join(base, "home-repo");
	initGitRepo(homeRepo);
	const homeLink = path.join(base, "home-link");
	fs.symlinkSync(homeRepo, homeLink, process.platform === "win32" ? "junction" : "dir");
	cleanupLinks.push(homeLink);
	const caseHome = homeRepo.toUpperCase();
	const r2a = await maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: homeLink,
		homeDir: homeRepo,
		baseEnv: makeCleanBaseEnv(),
	});
	assert.deepEqual(r2a, { kind: "home-dir" });
	const r2b = await maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: homeRepo,
		homeDir: caseHome,
		platform: "darwin",
		baseEnv: makeCleanBaseEnv(),
	});
	assert.deepEqual(r2b, { kind: "home-dir" });

	// (3) non-git temp dir -> { kind: "not-git" }, 0 spawns
	const nonGit = path.join(base, "not-a-repo");
	fs.mkdirSync(nonGit, { recursive: true });
	const r3 = await maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: nonGit,
		homeDir: path.join(base, "other-home"),
		baseEnv: makeCleanBaseEnv(),
	});
	assert.deepEqual(r3, { kind: "not-git" });

	// (4) already-indexed repo -> { kind: "already-indexed" }, 0 spawns
	const indexedRepo = path.join(base, "indexed-repo");
	initGitRepo(indexedRepo);
	fs.mkdirSync(path.join(indexedRepo, ".codegraph"), { recursive: true });
	const r4 = await maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: indexedRepo,
		homeDir: path.join(base, "other-home"),
		baseEnv: makeCleanBaseEnv(),
	});
	assert.deepEqual(r4, { kind: "already-indexed", root: indexedRepo });
	assert.equal(fs.existsSync(logFile), false, "cases 1-4 must produce 0 spawns");

	// (5) unindexed repo via lead session_start (non-blocking), clean git status, case-variant re-call, and linked worktree
	const repo = path.join(base, "repo");
	initGitRepo(repo);
	const agentDir = path.join(base, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	const factory = await getFactoryLoader();
	const fake = createFakePi();
	factory(fake.pi, {
		codegraphOpts: {
			pathDirs: [binDir],
			agentDir,
			homeDir: path.join(base, "other-home"),
			baseEnv: makeCleanBaseEnv(),
			log: () => {},
		},
	});
	// session_start must return immediately without awaiting init
	const ret = fake.handlers.session_start[0]({ reason: "startup" }, fake.makeCtx(repo));
	assert.equal(ret, undefined);

	await until(() => fs.existsSync(path.join(repo, ".codegraph", "codegraph.db")), 10_000, "background codegraph.db");
	assert.equal(fs.existsSync(path.join(repo, ".gitignore")), false, ".gitignore must not be created");
	const st = execFileSync("git", ["status", "--short", "--untracked-files=all"], { cwd: repo, encoding: "utf8", windowsHide: true });
	assert.equal(st.trim(), "", `git status must stay clean, got: ${st}`);

	// Case-variant re-call on darwin/win32 must not spawn a second time.
	// The upper-case path exists only on a case-insensitive host file system (macOS, Windows), not on Linux.
	if (fs.existsSync(repo.toUpperCase())) {
		const rCase = await maybeInitCodegraphIndex({
			pathDirs: [binDir],
			cwd: repo.toUpperCase(),
			platform: "darwin",
			homeDir: path.join(base, "other-home"),
			baseEnv: makeCleanBaseEnv(),
		});
		assert.equal(rCase.kind, "already-indexed");
	}

	const spawnsAfterMain = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).length;
	assert.equal(spawnsAfterMain, 1);

	// Linked git worktree via session_start
	const wtDir = path.join(base, "repo-wt");
	execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", wtDir], { cwd: repo, windowsHide: true });
	fake.handlers.session_start[0]({ reason: "startup" }, fake.makeCtx(wtDir));
	await until(() => fs.existsSync(path.join(wtDir, ".codegraph", "codegraph.db")), 10_000, "worktree codegraph.db");
	const wtSt = execFileSync("git", ["status", "--short", "--untracked-files=all"], { cwd: wtDir, encoding: "utf8", windowsHide: true });
	assert.equal(wtSt.trim(), "", `worktree git status must stay clean, got: ${wtSt}`);
	const spawnsAfterWt = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).length;
	assert.equal(spawnsAfterWt, 2);
});

// ---------------------------------------------------------------- Scenario 6-2

test("Scenario 6-2: info/exclude single-line deduplication, CRLF preservation, no-op 2nd run, and exclude-failed fail-closed", SLOW, async () => {
	const base = mkTempDir("xg-s62-");
	const binDir = path.join(base, "bin");
	const logFile = path.join(base, "init.jsonl");
	setupFakeCodegraphBin(binDir, { logFile, initMode: "success" });
	const otherHome = path.join(base, "home");

	const countCodegraphLines = (content) =>
		content
			.split("\n")
			.filter((l) => (l.endsWith("\r") ? l.slice(0, -1) : l) === ".codegraph/").length;

	// (1) duplicate .codegraph/ lines deduplicated to 1
	const repo1 = path.join(base, "repo1");
	initGitRepo(repo1);
	const ex1 = path.join(repo1, ".git", "info", "exclude");
	fs.mkdirSync(path.dirname(ex1), { recursive: true });
	fs.writeFileSync(ex1, "# head\n.codegraph/\n*.tmp\n.codegraph/\n");
	const r1 = await maybeInitCodegraphIndex({ pathDirs: [binDir], cwd: repo1, homeDir: otherHome, baseEnv: makeCleanBaseEnv(), log: () => {} });
	assert.equal(r1.kind, "started");
	const c1 = fs.readFileSync(ex1, "utf8");
	assert.equal(countCodegraphLines(c1), 1);
	assert.equal(c1, "# head\n.codegraph/\n*.tmp\n");

	// (2) CRLF preservation and other lines/order kept intact
	const repo2 = path.join(base, "repo2");
	initGitRepo(repo2);
	const ex2 = path.join(repo2, ".git", "info", "exclude");
	fs.mkdirSync(path.dirname(ex2), { recursive: true });
	fs.writeFileSync(ex2, "# comment\r\nbuild/\r\ndist/\r\n");
	const r2 = await maybeInitCodegraphIndex({ pathDirs: [binDir], cwd: repo2, homeDir: otherHome, baseEnv: makeCleanBaseEnv(), log: () => {} });
	assert.equal(r2.kind, "started");
	const c2 = fs.readFileSync(ex2, "utf8");
	assert.equal(c2, "# comment\r\nbuild/\r\ndist/\r\n.codegraph/\r\n");
	assert.equal(countCodegraphLines(c2), 1);

	// (3) 2nd run with already-normalized info/exclude does not rewrite file
	const repo3 = path.join(base, "repo3");
	initGitRepo(repo3);
	const ex3 = path.join(repo3, ".git", "info", "exclude");
	fs.mkdirSync(path.dirname(ex3), { recursive: true });
	fs.writeFileSync(ex3, "# keep\n.codegraph/\n");
	const fixedTime = new Date(1_700_000_000_000);
	fs.utimesSync(ex3, fixedTime, fixedTime);
	const mtimeBefore = fs.statSync(ex3).mtimeMs;
	const r3 = await maybeInitCodegraphIndex({ pathDirs: [binDir], cwd: repo3, homeDir: otherHome, baseEnv: makeCleanBaseEnv(), log: () => {} });
	assert.equal(r3.kind, "started");
	assert.equal(fs.statSync(ex3).mtimeMs, mtimeBefore, "normalized info/exclude must not be rewritten");

	// (4) info/exclude is a directory -> exclude-failed, 0 spawns, 1 log, cached in same process
	const repo4 = path.join(base, "repo4");
	initGitRepo(repo4);
	const ex4 = path.join(repo4, ".git", "info", "exclude");
	fs.rmSync(ex4, { force: true });
	fs.mkdirSync(ex4, { recursive: true });
	const spawnsBefore4 = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).length;
	const logs4 = [];
	const r4a = await maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: repo4,
		homeDir: otherHome,
		baseEnv: makeCleanBaseEnv(),
		log: (l) => logs4.push(l),
	});
	assert.equal(r4a.kind, "exclude-failed");
	assert.equal(logs4.length, 1);
	const r4b = await maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: repo4,
		homeDir: otherHome,
		baseEnv: makeCleanBaseEnv(),
		log: (l) => logs4.push(l),
	});
	assert.equal(r4b.kind, "exclude-failed");
	assert.equal(logs4.length, 1, "cached exclude-failed must not re-log or retry");
	const spawnsAfter4 = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).length;
	assert.equal(spawnsAfter4, spawnsBefore4, "exclude-failed must produce 0 spawns");
});

// ---------------------------------------------------------------- Scenario 6-3

test("Scenario 6-3: two independent jiti module copies share globalThis slot across reload with no .codegraph/ on disk", async () => {
	const base = mkTempDir("xg-s63-");
	const binDir = path.join(base, "bin");
	const logFile = path.join(base, "spawns.jsonl");
	const readyFile = path.join(base, "started.pid");
	setupFakeCodegraphBin(binDir, { logFile, initMode: "hang-no-dir", readyFile });

	const repo = path.join(base, "repo");
	initGitRepo(repo);

	// Copy codegraph-mcp.ts and shared/task-env.ts into two distinct temp directories
	const copyTree = (name) => {
		const dst = path.join(base, name);
		fs.mkdirSync(path.join(dst, "shared"), { recursive: true });
		fs.mkdirSync(path.join(dst, "xiegent-task"), { recursive: true });
		fs.copyFileSync(path.join(repoRoot, "extensions", "shared", "task-env.ts"), path.join(dst, "shared", "task-env.ts"));
		fs.copyFileSync(path.join(repoRoot, "extensions", "xiegent-task", "codegraph-mcp.ts"), path.join(dst, "xiegent-task", "codegraph-mcp.ts"));
		return path.join(dst, "xiegent-task", "codegraph-mcp.ts");
	};
	const file1 = copyTree("copy1");
	const file2 = copyTree("copy2");

	const jiti1 = createJiti(import.meta.url, { moduleCache: false });
	const jiti2 = createJiti(import.meta.url, { moduleCache: false });
	const mod1 = await jiti1.import(file1);
	const mod2 = await jiti2.import(file2);
	assert.notEqual(mod1.maybeInitCodegraphIndex, mod2.maybeInitCodegraphIndex, "copies must be distinct modules");

	const initPromise1 = mod1.maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: repo,
		homeDir: path.join(base, "home"),
		baseEnv: makeCleanBaseEnv(),
		log: () => {},
	});

	await until(() => fs.existsSync(readyFile), 10_000, "copy1 fake init started");
	const pid1 = Number(fs.readFileSync(readyFile, "utf8").trim());
	cleanupPids.push(pid1);
	assert.equal(fs.existsSync(path.join(repo, ".codegraph")), false, "must have no .codegraph/ on disk");

	// Simulate /reload shutdown on copy1: must NOT kill running init
	await mod1.shutdownCodegraphInits("reload");
	assert.equal(isPidAlive(pid1), true, "reload must not kill running init");

	// Copy2 calls maybeInitCodegraphIndex for the same repo -> must return already-running with 0 new spawns
	const res2 = await mod2.maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: repo,
		homeDir: path.join(base, "home"),
		baseEnv: makeCleanBaseEnv(),
		log: () => {},
	});
	assert.deepEqual(res2, { kind: "already-running", root: repo });

	const spawnRecords = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
	assert.equal(spawnRecords.length, 1, "total spawns across both module copies must be exactly 1");

	// Final exit shutdown kills running init
	await mod2.shutdownCodegraphInits("exit");
	const out1 = await initPromise1;
	assert.equal(out1.kind, "started");
	await until(() => !isPidAlive(pid1), 5000, "pid1 killed on exit");
});

// ---------------------------------------------------------------- Scenario 6-4 (b, c, d, e, f)

test("Scenario 6-4(b): timeout kills entire process tree, writes timeout marker, and subsequent run logs manual recovery once", async () => {
	const base = mkTempDir("xg-s64b-");
	const binDir = path.join(base, "bin");
	const readyFile = path.join(base, "ready.txt");
	const shimPidFile = path.join(base, "shim.pid");
	const grandchildPidFile = path.join(base, "gc.pid");
	setupFakeCodegraphBin(binDir, {
		initMode: "hang-with-dir-and-grandchild",
		readyFile,
		shimPidFile,
		grandchildPidFile,
	});
	const repo = path.join(base, "repo");
	initGitRepo(repo);

	let capturedTimerCb;
	const fakeSetTimer = (fn, _ms) => {
		capturedTimerCb = fn;
		return { unref() {} };
	};
	const fakeClearTimer = () => {};
	const logs = [];

	const initPromise = maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: repo,
		homeDir: path.join(base, "home"),
		baseEnv: makeCleanBaseEnv(),
		initTimeoutMs: 600_000,
		setTimer: fakeSetTimer,
		clearTimer: fakeClearTimer,
		log: (l) => logs.push(l),
	});

	await until(() => fs.existsSync(readyFile) && fs.existsSync(shimPidFile) && fs.existsSync(grandchildPidFile), 10_000, "6-4b shim+grandchild ready");
	const shimPid = Number(fs.readFileSync(shimPidFile, "utf8").trim());
	const gcPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
	cleanupPids.push(shimPid, gcPid);
	assert.ok(typeof capturedTimerCb === "function");

	// Trigger timeout deterministically
	capturedTimerCb();
	const out = await initPromise;
	assert.equal(out.kind, "started");
	assert.equal(out.result.ok, false);
	assert.equal(out.result.reason, "timeout");
	assert.equal(out.result.markerWritten, true);

	await until(() => !isPidAlive(shimPid) && !isPidAlive(gcPid), 5000, "entire process tree killed");
	const markerPath = path.join(repo, ".codegraph", CODEGRAPH_FAILURE_MARKER);
	assert.ok(fs.existsSync(markerPath), "failure marker must exist");
	const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
	assert.equal(marker.reason, "timeout");
	assert.ok(typeof marker.at === "string" && marker.at.length > 0);

	const logsAfterFail = [];
	const next1 = await maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: repo,
		homeDir: path.join(base, "home"),
		baseEnv: makeCleanBaseEnv(),
		log: (l) => logsAfterFail.push(l),
	});
	assert.deepEqual(next1, { kind: "failed-earlier", root: repo });
	assert.equal(logsAfterFail.length, 1);
	assert.ok(logsAfterFail[0].includes(`codegraph uninit -f ${repo}`), logsAfterFail[0]);
	assert.ok(logsAfterFail[0].includes(`codegraph init -y ${repo}`), logsAfterFail[0]);

	// Second check in same process logs 0 additional lines
	const next2 = await maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: repo,
		homeDir: path.join(base, "home"),
		baseEnv: makeCleanBaseEnv(),
		log: (l) => logsAfterFail.push(l),
	});
	assert.deepEqual(next2, { kind: "failed-earlier", root: repo });
	assert.equal(logsAfterFail.length, 1);
	assert.ok(fs.existsSync(path.join(repo, ".codegraph")), ".codegraph/ must never be deleted");
});

test("Scenario 6-4(c): locked-by-other writes no marker and logs lock message", async () => {
	const base = mkTempDir("xg-s64c-");
	const binDir = path.join(base, "bin");
	setupFakeCodegraphBin(binDir, { initMode: "locked-by-other" });
	const repo = path.join(base, "repo");
	initGitRepo(repo);

	const logs = [];
	const out = await maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: repo,
		homeDir: path.join(base, "home"),
		baseEnv: makeCleanBaseEnv(),
		log: (l) => logs.push(l),
	});
	assert.equal(out.kind, "started");
	assert.equal(out.result.ok, false);
	assert.equal(out.result.reason, "locked-by-other");
	assert.equal(out.result.markerWritten, false);
	assert.equal(fs.existsSync(path.join(repo, ".codegraph", CODEGRAPH_FAILURE_MARKER)), false, "no marker on lock conflict");
	assert.equal(logs.length, 1);
	assert.match(logs[0], /locked by another process/);
});

test("Scenario 6-4(d): final session_shutdown kills process tree and writes shutdown-killed marker", async () => {
	const base = mkTempDir("xg-s64d-");
	const binDir = path.join(base, "bin");
	const readyFile = path.join(base, "ready.txt");
	const shimPidFile = path.join(base, "shim.pid");
	const grandchildPidFile = path.join(base, "gc.pid");
	setupFakeCodegraphBin(binDir, {
		initMode: "hang-with-dir-and-grandchild",
		readyFile,
		shimPidFile,
		grandchildPidFile,
	});
	const repo = path.join(base, "repo");
	initGitRepo(repo);
	const agentDir = path.join(base, "agent");
	fs.mkdirSync(agentDir, { recursive: true });

	const factory = await getFactoryLoader();
	const fake = createFakePi();
	factory(fake.pi, {
		codegraphOpts: {
			pathDirs: [binDir],
			agentDir,
			cwd: repo,
			homeDir: path.join(base, "home"),
			baseEnv: makeCleanBaseEnv(),
			log: () => {},
		},
	});
	fake.handlers.session_start[0]({ reason: "startup" }, fake.makeCtx(repo));

	await until(() => fs.existsSync(readyFile) && fs.existsSync(shimPidFile) && fs.existsSync(grandchildPidFile), 10_000, "6-4d shim+grandchild ready");
	const shimPid = Number(fs.readFileSync(shimPidFile, "utf8").trim());
	const gcPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
	cleanupPids.push(shimPid, gcPid);

	await fake.handlers.session_shutdown[0]({ reason: "exit" });
	await until(() => !isPidAlive(shimPid) && !isPidAlive(gcPid), 5000, "6-4d tree killed on exit");

	const markerPath = path.join(repo, ".codegraph", CODEGRAPH_FAILURE_MARKER);
	assert.ok(fs.existsSync(markerPath), "shutdown-killed marker must exist");
	const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
	assert.equal(marker.reason, "shutdown-killed");
});

test("Scenario 6-4(e) & 6-4(f): pre-.codegraph spawn error writes no marker and retries next run; shutdown during probe blocks post-probe spawn", async () => {
	const base = mkTempDir("xg-s64ef-");
	const binDir = path.join(base, "bin");
	const logFile = path.join(base, "spawns.jsonl");
	setupFakeCodegraphBin(binDir, { logFile, initMode: "success" });

	// (e) spawn error before .codegraph/ exists
	const repoE = path.join(base, "repo-e");
	initGitRepo(repoE);
	const errSpawn = () => {
		const proc = new EventEmitter();
		proc.stderr = new PassThrough();
		proc.kill = () => true;
		proc.unref = () => {};
		queueMicrotask(() => proc.emit("error", new Error("ENOENT fake")));
		return proc;
	};
	const outE1 = await maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: repoE,
		homeDir: path.join(base, "home"),
		baseEnv: makeCleanBaseEnv(),
		spawnFn: errSpawn,
		log: () => {},
	});
	assert.equal(outE1.kind, "started");
	assert.equal(outE1.result.ok, false);
	assert.equal(outE1.result.reason, "spawn-error");
	assert.equal(outE1.result.markerWritten, false);
	assert.equal(fs.existsSync(path.join(repoE, ".codegraph")), false, "must not create .codegraph/ on pre-dir spawn error");

	const outE2 = await maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: repoE,
		homeDir: path.join(base, "home"),
		baseEnv: makeCleanBaseEnv(),
		log: () => {},
	});
	assert.equal(outE2.kind, "started");
	assert.equal(outE2.result.ok, true);
	assert.ok(fs.existsSync(path.join(repoE, ".codegraph", "codegraph.db")));

	// (f) shutdown during async probe prevents post-probe spawn
	const repoF = path.join(base, "repo-f");
	initGitRepo(repoF);
	let fSpawns = 0;
	const spySpawn = (...args) => {
		fSpawns++;
		return spawn(...args);
	};
	const pendingProbe = maybeInitCodegraphIndex({
		pathDirs: [binDir],
		cwd: repoF,
		homeDir: path.join(base, "home"),
		baseEnv: makeCleanBaseEnv(),
		spawnFn: spySpawn,
		log: () => {},
	});
	await shutdownCodegraphInits("exit");
	const outF = await pendingProbe;
	assert.deepEqual(outF, { kind: "stopped" });
	assert.equal(fSpawns, 0, "shutdown during probe must block post-probe spawn");
	assert.equal(fs.existsSync(path.join(repoF, ".codegraph")), false);
});

// ---------------------------------------------------------------- Scenario 7-1

test("Scenario 7-1: explore.md, debugger.md keep frontmatter tools unchanged and carry codegraph_explore/fallback/citation rules + README line", () => {
	const explore = fs.readFileSync(path.join(repoRoot, "extensions", "xiegent-task", "agents", "explore.md"), "utf8").replace(/\r\n/g, "\n");
	const dbg = fs.readFileSync(path.join(repoRoot, "extensions", "xiegent-task", "agents", "debugger.md"), "utf8").replace(/\r\n/g, "\n");
	const readme = fs.readFileSync(path.join(repoRoot, "README.ko.md"), "utf8").replace(/\r\n/g, "\n");

	assert.equal(explore.split("\n")[3], "tools: read, grep, find, ls");
	assert.equal(dbg.split("\n")[3], "tools: read, grep, find, ls, bash");

	assert.ok(
		explore.includes(
			"- For where code is and how calls flow, call `codegraph_explore` first when available (load it with `tool_search` if it is not listed; if `tool_search` is unavailable or returns no match, skip it); if it errors, times out, says there is no index, or the answer looks incomplete, continue with `grep`, `find`, and `read`.",
		),
	);
	assert.ok(
		explore.includes(
			"- Base every claim on lines you actually read or that `codegraph_explore` returned verbatim; cite only those lines. If you did not find something, say so rather than guessing, because the lead will treat your words as fact.",
		),
	);
	assert.ok(
		dbg.includes(
			"2. Read the code on the path the failure takes, from the entry point to the place the wrong value appears. Note the stack frames, log lines, and error messages with their real line numbers. For where code is and how calls flow along that path, call `codegraph_explore` first when available (load it with `tool_search` if it is not listed); if it errors, times out, says there is no index, or the answer looks incomplete, continue with `grep`, `find`, and `read`.",
		),
	);
	assert.ok(
		dbg.includes(
			"- Evidence means a command with its output, or a path:line you opened or that `codegraph_explore` returned verbatim; cite only those lines. Do not describe behavior you did not run or read.",
		),
	);

	const expectedReadmeLine =
		"- `codegraph`가 `PATH`에 설치되어 있으면 git 저장소의 로컬 그래프 인덱스를 백그라운드에서 준비하고(텔레메트리 끔), `explore`·`debugger`·`planner`·`reviewer`가 호출 흐름 탐색에 먼저 쓴 뒤 부족하면 `grep`/`read`로 이어갑니다.";
	const autoSection = readme.slice(readme.indexOf("## 자동으로 하는 일"), readme.indexOf("## 역할별 모델"));
	assert.ok(autoSection.split("\n").includes(expectedReadmeLine), "README.ko.md must include the Requirement 7 line under ## 자동으로 하는 일");

	const en = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8").replace(/\r\n/g, "\n");
	const enAuto = en.slice(en.indexOf("## What it does automatically"), en.indexOf("## Models by role"));
	const enLine = enAuto.split("\n").find((l) => l.includes("`codegraph`"));
	assert.ok(enLine, "README.md must include the codegraph line under ## What it does automatically");
	for (const needle of ["`PATH`", "telemetry", "`explore`", "`debugger`", "`planner`", "`reviewer`", "`grep`/`read`"]) assert.ok(enLine.includes(needle), `${needle} in: ${enLine}`);
});

// ---------------------------------------------------------------- Scenario 8-1

test("Scenario 8-1: hostile baseEnv is overridden LAST on both serve --mcp and init -y without mutating process.env", async () => {
	const base = mkTempDir("xg-s81-");
	const binDir = path.join(base, "bin");
	const logFile = path.join(base, "env-audit.jsonl");
	const agentDir = path.join(base, "agent");
	const repo = path.join(base, "repo");
	fs.mkdirSync(agentDir, { recursive: true });
	initGitRepo(repo);
	setupFakeCodegraphBin(binDir, { logFile, initMode: "success" });

	const savedEnv = {
		CODEGRAPH_TELEMETRY: process.env.CODEGRAPH_TELEMETRY,
		DO_NOT_TRACK: process.env.DO_NOT_TRACK,
		CODEGRAPH_NO_DOWNLOAD: process.env.CODEGRAPH_NO_DOWNLOAD,
	};
	const hostileBaseEnv = makeCleanBaseEnv({
		CODEGRAPH_TELEMETRY: "1",
		DO_NOT_TRACK: "0",
		CODEGRAPH_NO_DOWNLOAD: "0",
	});

	const factory = await getFactoryLoader();
	const fake = createFakePi();
	factory(fake.pi, {
		codegraphOpts: {
			pathDirs: [binDir],
			agentDir,
			cwd: repo,
			homeDir: path.join(base, "other-home"),
			baseEnv: hostileBaseEnv,
			log: () => {},
		},
	});

	await until(() => fake.mcpCalls.some(([n]) => n === "codegraph"), 5000, "8-1 registration");
	const [, cfg] = fake.mcpCalls.find(([n]) => n === "codegraph");
	assert.deepEqual(cfg.env, {
		CODEGRAPH_TELEMETRY: "0",
		DO_NOT_TRACK: "1",
		CODEGRAPH_NO_DOWNLOAD: "1",
	});

	// Spawn fake MCP server with hostileBaseEnv merged before cfg.env
	const mcpChild = spawn(cfg.command, cfg.args, {
		cwd: repo,
		shell: false,
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...hostileBaseEnv, ...cfg.env },
	});
	if (mcpChild.pid) cleanupPids.push(mcpChild.pid);
	await new Promise((resolve, reject) => {
		let buf = "";
		mcpChild.stdout.on("data", (d) => {
			buf += d.toString();
			if (buf.includes("\n")) resolve();
		});
		mcpChild.on("error", reject);
		mcpChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "initialize", params: {} }) + "\n");
	});
	await new Promise((resolve) => {
		mcpChild.once("close", resolve);
		mcpChild.stdin.end();
	});

	// Trigger session_start init -y
	fake.handlers.session_start[0]({ reason: "startup" }, fake.makeCtx(repo));
	await until(() => fs.existsSync(path.join(repo, ".codegraph", "codegraph.db")), 10_000, "8-1 init -y");

	const records = fs
		.readFileSync(logFile, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	assert.equal(records.length, 2, "expected both serve --mcp and init -y records");
	for (const rec of records) {
		assert.equal(rec.env.CODEGRAPH_TELEMETRY, "0", JSON.stringify(rec));
		assert.equal(rec.env.DO_NOT_TRACK, "1", JSON.stringify(rec));
		assert.equal(rec.env.CODEGRAPH_NO_DOWNLOAD, "1", JSON.stringify(rec));
	}

	assert.equal(process.env.CODEGRAPH_TELEMETRY, savedEnv.CODEGRAPH_TELEMETRY);
	assert.equal(process.env.DO_NOT_TRACK, savedEnv.DO_NOT_TRACK);
	assert.equal(process.env.CODEGRAPH_NO_DOWNLOAD, savedEnv.CODEGRAPH_NO_DOWNLOAD);
});

// ---------------------------------------------------------------- Scenario 9-1 (planner & reviewer reach)

test("Scenario 9-1: planner and reviewer children get codegraph wiring like explore; backend, devops, and security-reviewer stay excluded", async () => {
	const base = mkTempDir("xg-s91-");
	const binDir = path.join(base, "bin");
	const agentDir = path.join(base, "agent");
	const cwd = path.join(base, "work");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	setupFakeCodegraphBin(binDir);

	const factory = await getFactoryLoader();

	async function spawnViaFactory(role) {
		const captures = [];
		const leadPi = createFakePi();
		factory(leadPi.pi, {
			spawnFn: makeStubChildSpawnFn(captures),
			codegraphOpts: { pathDirs: [binDir], agentDir, cwd, homeDir: base, baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }), log: () => {} },
		});
		await until(() => leadPi.mcpCalls.some(([n]) => n === "codegraph"), 5000, `lead codegraph registration (${role})`);

		await leadPi.tools.task.execute(
			`call-${role}`,
			{
				description: `task ${role}`,
				prompt: "inspect code flow",
				subagent_type: role,
				single_reason: `Scenario 9-1 role check for ${role}`,
			},
			undefined,
			undefined,
			leadPi.makeCtx(cwd),
		);
		assert.equal(captures.length, 1);
		const spawnCap = captures[0];

		const childPi = createFakePi();
		factory(childPi.pi, {
			codegraphOpts: { pathDirs: [binDir], agentDir, cwd, homeDir: base, baseEnv: spawnCap.env, log: () => {} },
		});
		await sleep(30);
		return { spawnCap, childPi };
	}

	const exploreRes = await spawnViaFactory("explore");
	const exploreTools = flagValue(exploreRes.spawnCap.args, "--tools").split(",");

	for (const role of ["planner", "reviewer"]) {
		const res = await spawnViaFactory(role);
		assert.equal(res.spawnCap.args.includes("--exclude-tools"), false, `${role} must not get --exclude-tools`);
		const tools = flagValue(res.spawnCap.args, "--tools").split(",");
		assert.ok(tools.includes("tool_search"), `${role} --tools must include tool_search`);
		assert.ok(tools.includes(CODEGRAPH_TOOL_GLOB), `${role} --tools must include ${CODEGRAPH_TOOL_GLOB}`);
		assert.deepEqual(
			tools.filter((t) => t === "tool_search" || t === CODEGRAPH_TOOL_GLOB),
			exploreTools.filter((t) => t === "tool_search" || t === CODEGRAPH_TOOL_GLOB),
			`${role} must get the same codegraph tool entries as explore`,
		);
		assert.equal(res.spawnCap.env[TASK_CODEGRAPH_ENV], "1", `${role} must get ${TASK_CODEGRAPH_ENV}=1`);
		await until(() => res.childPi.mcpCalls.some(([n]) => n === "codegraph"), 5000, `${role} child codegraph registration`);
	}

	for (const role of ["backend", "devops", "security-reviewer"]) {
		const res = await spawnViaFactory(role);
		assert.equal(flagValue(res.spawnCap.args, "--exclude-tools"), `${CODEGRAPH_TOOL_GLOB},mcp__csearch__*`, `${role} must get --exclude-tools ${CODEGRAPH_TOOL_GLOB},mcp__csearch__*`);
		const tools = flagValue(res.spawnCap.args, "--tools").split(",");
		assert.equal(tools.includes(CODEGRAPH_TOOL_GLOB), false, `${role} --tools must not include ${CODEGRAPH_TOOL_GLOB}`);
		assert.equal(res.spawnCap.env[TASK_CODEGRAPH_ENV], "", `${role} must get empty ${TASK_CODEGRAPH_ENV}`);
		assert.equal(res.childPi.mcpCalls.some(([n]) => n === "codegraph"), false, `${role} child must not register codegraph`);
	}

	// Paired auto-review reviewer runs with target "agent:reviewer" via runChild
	const seenAutoReview = [];
	const reviewSpec = { label: "auto-review", target: "agent:reviewer", prompt: "review", systemPrompt: "sys", tools: ["read", "grep"], cwd, timeoutMs: 10_000 };
	await runChild(reviewSpec, createChildState(reviewSpec), 4, undefined, () => {}, {
		spawnFn: makeStubChildSpawnFn(seenAutoReview),
		codegraphOpts: { pathDirs: [binDir], agentDir, cwd, homeDir: base, baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }), log: () => {} },
	});
	assert.equal(seenAutoReview.length, 1);
	assert.equal(seenAutoReview[0].args.includes("--exclude-tools"), false, "agent:reviewer must not get --exclude-tools");
	const autoReviewTools = flagValue(seenAutoReview[0].args, "--tools").split(",");
	assert.deepEqual(autoReviewTools, ["read", "grep", "ask_lead", "report_lead", "codemode", "tool_search", CODEGRAPH_TOOL_GLOB]);
	assert.equal(seenAutoReview[0].env[TASK_CODEGRAPH_ENV], "1");
});

test("Scenario 9-2: planner.md and reviewer.md keep frontmatter tools unchanged and carry codegraph_explore/fallback/citation rule", () => {
	const planner = fs.readFileSync(path.join(repoRoot, "extensions", "xiegent-task", "agents", "planner.md"), "utf8").replace(/\r\n/g, "\n");
	const reviewer = fs.readFileSync(path.join(repoRoot, "extensions", "xiegent-task", "agents", "reviewer.md"), "utf8").replace(/\r\n/g, "\n");

	assert.equal(planner.split("\n")[3], "tools: read, grep, find, ls, write, edit");
	// 2026-12-07 user decision (review in one round, the reviewer fixes what it finds): reviewer gained write.
	assert.equal(reviewer.split("\n")[3], "tools: read, grep, find, ls, bash, edit, write");

	const expectedGuidance =
		"For where code is and how calls flow (who calls a function the change touches, which tests reach it), call `codegraph_explore` first when available (load it with `tool_search` if it is not listed; if `tool_search` is unavailable or returns no match, skip it); if it errors, times out, says there is no index, or the answer looks incomplete, continue with `grep`, `find`, and `read`. Cite only lines you read or that `codegraph_explore` returned verbatim.";

	assert.ok(planner.includes(expectedGuidance), "planner.md must carry the codegraph_explore/fallback/citation guidance");
	assert.ok(reviewer.includes(expectedGuidance), "reviewer.md must carry the codegraph_explore/fallback/citation guidance");
});

// ---------------------------------------------------------------- Pi-Bolt / compiled binary & pre-.codegraph failure cache

test("Pi-Bolt execPath resolves real node from PATH/Path for both resolvers and session_start init spawn argv", async () => {
	const base = mkTempDir("xg-pibolt-");
	const binDir = path.join(base, "bin");
	const nodeDir = path.join(base, "node-bin");
	const cmdOnlyDir = path.join(base, "cmd-only");
	const agentDir = path.join(base, "agent");
	const repo = path.join(base, "repo");
	fs.mkdirSync(nodeDir, { recursive: true });
	fs.mkdirSync(cmdOnlyDir, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	initGitRepo(repo);

	const fakeBin = setupFakeCodegraphBin(binDir);

	// Host-platform fake node executable + fake pi-bolt path
	const hostIsWin = process.platform === "win32";
	const fakeNodePath = path.join(nodeDir, hostIsWin ? "node.exe" : "node");
	fs.writeFileSync(fakeNodePath, "");
	if (!hostIsWin) fs.chmodSync(fakeNodePath, 0o755);
	const fakeNodeReal = fs.realpathSync.native(fakeNodePath);
	const fakePiBolt = path.join(base, hostIsWin ? "pi-bolt.exe" : "pi-bolt");
	const expectedHostEntry = hostIsWin
		? fakeBin.shimPath
		: fs.lstatSync(fakeBin.posixLink).isSymbolicLink()
			? fakeBin.shimPath
			: fs.realpathSync.native(fakeBin.posixLink);

	// On win32, ensure a .cmd file is never selected with shell:false
	fs.writeFileSync(path.join(cmdOnlyDir, "node.cmd"), "@echo off\r\n");

	const hostEnv = {
		PATH: `${cmdOnlyDir}${path.delimiter}${nodeDir}`,
		PATHEXT: ".COM;.EXE;.BAT;.CMD",
	};

	const asyncRes = await resolveCodegraphLauncher({ execPath: fakePiBolt, pathDirs: [binDir], baseEnv: hostEnv });
	assert.deepEqual(asyncRes, { command: fakeNodeReal, argsPrefix: [expectedHostEntry] });

	const syncRes = resolveCodegraphLauncherSync({ execPath: fakePiBolt, pathDirs: [binDir], baseEnv: hostEnv });
	assert.deepEqual(syncRes, { command: fakeNodeReal, argsPrefix: [expectedHostEntry] });

	// Explicit cross-platform probes: win32 via Path (capital P) and darwin via executable node
	const winNodeDir = path.join(base, "win-node");
	fs.mkdirSync(winNodeDir, { recursive: true });
	const winFakeNode = path.join(winNodeDir, "node.exe");
	fs.writeFileSync(winFakeNode, "");
	const winFakeNodeReal = fs.realpathSync.native(winFakeNode);
	const winViaPathCap = await resolveCodegraphLauncher({
		execPath: "C:\\Users\\alice\\.pi-bolt\\pi-bolt.exe",
		platform: "win32",
		pathDirs: [binDir],
		baseEnv: { Path: `${cmdOnlyDir}${path.delimiter}${winNodeDir}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
	});
	assert.deepEqual(winViaPathCap, { command: winFakeNodeReal, argsPrefix: [fakeBin.shimPath] });
	const winSyncViaPathCap = resolveCodegraphLauncherSync({
		execPath: "C:\\Users\\alice\\.pi-bolt\\pi-bolt.exe",
		platform: "win32",
		pathDirs: [binDir],
		baseEnv: { Path: `${cmdOnlyDir}${path.delimiter}${winNodeDir}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
	});
	assert.deepEqual(winSyncViaPathCap, { command: winFakeNodeReal, argsPrefix: [fakeBin.shimPath] });

	const posixNodeDir = path.join(base, "posix-node");
	fs.mkdirSync(posixNodeDir, { recursive: true });
	const posixFakeNode = path.join(posixNodeDir, "node");
	fs.writeFileSync(posixFakeNode, "#!/bin/sh\nexit 0\n");
	fs.chmodSync(posixFakeNode, 0o755);
	const posixFakeNodeReal = fs.realpathSync.native(posixFakeNode);
	const expectedDarwinEntry = fs.lstatSync(fakeBin.posixLink).isSymbolicLink()
		? fakeBin.shimPath
		: fs.realpathSync.native(fakeBin.posixLink);
	const darwinAsync = await resolveCodegraphLauncher({
		execPath: "/Applications/pi-bolt",
		platform: "darwin",
		pathDirs: [binDir],
		baseEnv: { PATH: posixNodeDir },
	});
	assert.deepEqual(darwinAsync, { command: posixFakeNodeReal, argsPrefix: [expectedDarwinEntry] });
	const darwinSync = resolveCodegraphLauncherSync({
		execPath: "/Applications/pi-bolt",
		platform: "darwin",
		pathDirs: [binDir],
		baseEnv: { PATH: posixNodeDir },
	});
	assert.deepEqual(darwinSync, { command: posixFakeNodeReal, argsPrefix: [expectedDarwinEntry] });

	// Real extension session_start init spawn argv uses the resolved node real path with shell:false
	const initSpawns = [];
	const spySpawn = (command, args, options) => {
		initSpawns.push({ command, args: [...args], shell: options?.shell });
		const proc = new EventEmitter();
		proc.pid = 51515;
		proc.exitCode = 0;
		proc.stderr = new PassThrough();
		proc.kill = () => true;
		proc.unref = () => {};
		queueMicrotask(() => proc.emit("close", 0));
		return proc;
	};
	const factory = await getFactoryLoader();
	const fake = createFakePi();
	factory(fake.pi, {
		spawnFn: spySpawn,
		codegraphOpts: {
			execPath: fakePiBolt,
			pathDirs: [binDir],
			agentDir,
			cwd: repo,
			homeDir: path.join(base, "home"),
			baseEnv: makeCleanBaseEnv({ PATH: nodeDir, Path: nodeDir }),
			log: () => {},
		},
	});
	await until(() => fake.mcpCalls.some(([n]) => n === "codegraph"), 5000, "pi-bolt MCP registration");
	const [, mcpCfg] = fake.mcpCalls.find(([n]) => n === "codegraph");
	assert.equal(mcpCfg.command, fakeNodeReal);
	assert.deepEqual(mcpCfg.args, [expectedHostEntry, "serve", "--mcp"]);

	fake.handlers.session_start[0]({ reason: "startup" }, fake.makeCtx(repo));
	await until(() => initSpawns.length >= 1, 5000, "pi-bolt session_start init spawn");
	assert.equal(initSpawns[0].command, fakeNodeReal);
	assert.deepEqual(initSpawns[0].args, [expectedHostEntry, "init", "-y", repo]);
	assert.equal(initSpawns[0].shell, false);
});

test("execPath = node keeps unchanged behaviour without searching PATH for node", async () => {
	const base = mkTempDir("xg-node-exec-");
	const binDir = path.join(base, "bin");
	const otherNodeDir = path.join(base, "other-node");
	fs.mkdirSync(otherNodeDir, { recursive: true });
	const fakeBin = setupFakeCodegraphBin(binDir);
	const otherNode = path.join(otherNodeDir, process.platform === "win32" ? "node.exe" : "node");
	fs.writeFileSync(otherNode, "");
	if (process.platform !== "win32") fs.chmodSync(otherNode, 0o755);

	const customNodeExec = path.join(base, "custom", process.platform === "win32" ? "node.exe" : "node");
	const expectedEntry =
		process.platform === "win32"
			? fakeBin.shimPath
			: fs.lstatSync(fakeBin.posixLink).isSymbolicLink()
				? fakeBin.shimPath
				: fs.realpathSync.native(fakeBin.posixLink);

	const asyncRes = await resolveCodegraphLauncher({
		execPath: customNodeExec,
		pathDirs: [binDir],
		baseEnv: { PATH: otherNodeDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
	});
	assert.deepEqual(asyncRes, { command: customNodeExec, argsPrefix: [expectedEntry] });

	const syncRes = resolveCodegraphLauncherSync({
		execPath: customNodeExec,
		pathDirs: [binDir],
		baseEnv: { PATH: otherNodeDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
	});
	assert.deepEqual(syncRes, { command: customNodeExec, argsPrefix: [expectedEntry] });

	// Default process.execPath still works even with empty PATH
	const defaultRes = await resolveCodegraphLauncher({
		pathDirs: [binDir],
		baseEnv: { PATH: "", Path: "" },
	});
	assert.deepEqual(defaultRes, { command: process.execPath, argsPrefix: [expectedEntry] });
});

test("execPath = pi-bolt.exe and no node on PATH: launcher undefined, 0 spawns, skip line logged once across two session_starts", async () => {
	const base = mkTempDir("xg-no-node-");
	const binDir = path.join(base, "bin");
	const agentDir = path.join(base, "agent");
	const repo = path.join(base, "repo");
	fs.mkdirSync(agentDir, { recursive: true });
	initGitRepo(repo);
	setupFakeCodegraphBin(binDir);

	const fakePiBolt = path.join(base, process.platform === "win32" ? "pi-bolt.exe" : "pi-bolt");
	const noNodeEnv = makeCleanBaseEnv({ PATH: "", Path: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" });
	const expectedSkipLine = "[xiegent-task] codegraph skipped: node not found on PATH (this pi runs as a compiled binary)";

	// Direct exported resolvers return undefined and log skip line once
	const directLogs = [];
	assert.equal(
		await resolveCodegraphLauncher({ execPath: fakePiBolt, pathDirs: [binDir], baseEnv: noNodeEnv, log: (l) => directLogs.push(l) }),
		undefined,
	);
	assert.equal(
		resolveCodegraphLauncherSync({ execPath: fakePiBolt, pathDirs: [binDir], baseEnv: noNodeEnv, log: (l) => directLogs.push(l) }),
		undefined,
	);
	assert.deepEqual(directLogs, [expectedSkipLine]);

	// Fresh process slot: real extension factory + two session_starts
	resetCodegraphSlot();
	let spawns = 0;
	const spySpawn = (...args) => {
		spawns++;
		return spawn(...args);
	};
	const extLogs = [];
	const factory = await getFactoryLoader();
	const fake = createFakePi();
	factory(fake.pi, {
		spawnFn: spySpawn,
		codegraphOpts: {
			execPath: fakePiBolt,
			pathDirs: [binDir],
			agentDir,
			cwd: repo,
			homeDir: path.join(base, "home"),
			baseEnv: noNodeEnv,
			log: (l) => extLogs.push(l),
		},
	});

	await until(() => extLogs.length >= 1, 5000, "missing-node skip log");
	fake.handlers.session_start[0]({ reason: "startup" }, fake.makeCtx(repo));
	fake.handlers.session_start[0]({ reason: "startup" }, fake.makeCtx(repo));
	await sleep(150);

	assert.equal(spawns, 0, "must never spawn when node is missing on PATH");
	assert.equal(fake.mcpCalls.some(([n]) => n === "codegraph"), false, "must not register codegraph MCP when node is missing");
	assert.deepEqual(extLogs, [expectedSkipLine]);
});

test("init exits 1 before .codegraph exists: second session_start in same process neither spawns nor logs again; new process retries", async () => {
	const base = mkTempDir("xg-fail-nodir-");
	const binDir = path.join(base, "bin");
	const logFile = path.join(base, "init-spawns.jsonl");
	const agentDir = path.join(base, "agent");
	const repo = path.join(base, "repo");
	fs.mkdirSync(agentDir, { recursive: true });
	initGitRepo(repo);
	const fakeBin = setupFakeCodegraphBin(binDir, { logFile, initMode: "fail-no-dir" });

	const logs = [];
	const opts = {
		pathDirs: [binDir],
		agentDir,
		cwd: repo,
		homeDir: path.join(base, "home"),
		baseEnv: makeCleanBaseEnv(),
		log: (l) => logs.push(l),
	};

	const factory = await getFactoryLoader();
	const fake1 = createFakePi();
	factory(fake1.pi, { codegraphOpts: opts });
	await until(() => fake1.mcpCalls.some(([n]) => n === "codegraph"), 5000, "initial MCP registration");

	fake1.handlers.session_start[0]({ reason: "startup" }, fake1.makeCtx(repo));
	await until(() => logs.length >= 1, 10_000, "first nonzero-exit failure log");

	assert.equal(fs.existsSync(path.join(repo, ".codegraph")), false, ".codegraph must not exist");
	assert.match(logs[0], /codegraph init failed .*\(nonzero-exit\): exit code 1/);
	const readSpawnCount = () =>
		fs.existsSync(logFile)
			? fs
					.readFileSync(logFile, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean).length
			: 0;
	assert.equal(readSpawnCount(), 1);

	// Second session_start in the same process (and after /reload factory re-run) must neither spawn nor log again
	const fake2 = createFakePi();
	factory(fake2.pi, { codegraphOpts: opts });
	fake2.handlers.session_start[0]({ reason: "startup" }, fake2.makeCtx(repo));
	const followUp = await maybeInitCodegraphIndex(opts);
	assert.deepEqual(followUp, { kind: "failed-earlier", root: repo });
	await sleep(100);

	assert.equal(readSpawnCount(), 1, "second session_start in same process must not spawn again");
	assert.equal(logs.length, 1, "second session_start in same process must not log again");

	// A new process (fresh globalThis slot) retries init
	resetCodegraphSlot();
	fakeBin.updateConfig({ logFile, initMode: "success" });
	const fake3 = createFakePi();
	factory(fake3.pi, { codegraphOpts: opts });
	fake3.handlers.session_start[0]({ reason: "startup" }, fake3.makeCtx(repo));
	await until(() => fs.existsSync(path.join(repo, ".codegraph", "codegraph.db")), 10_000, "new-process retry success");
	assert.equal(readSpawnCount(), 2, "new process must retry init");
});

test("Security: extension codegraph registration exposes only codegraph_explore (hidden server, deferred toolExposure)", async () => {
	const base = mkTempDir("xg-sec-exp-");
	const binDir = path.join(base, "bin");
	const agentDir = path.join(base, "agent");
	const cwd = path.join(base, "work");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	setupFakeCodegraphBin(binDir);

	const factory = await getFactoryLoader();
	const fake = createFakePi();
	factory(fake.pi, {
		codegraphOpts: {
			pathDirs: [binDir],
			agentDir,
			cwd,
			homeDir: base,
			baseEnv: makeCleanBaseEnv(),
			log: () => {},
		},
	});
	await until(() => fake.mcpCalls.some(([n]) => n === "codegraph"), 5000, "extension codegraph MCP registration");
	const [, cfg] = fake.mcpCalls.find(([n]) => n === "codegraph");
	assert.equal(cfg.exposure, "hidden");
	assert.deepEqual(cfg.toolExposure, { codegraph_explore: "deferred" });
	assert.deepEqual(Object.keys(cfg.toolExposure), ["codegraph_explore"]);
});

test("Security: user or project mcp.json codegraph server (even with write-capable tool or PATH codegraph) excludes mcp__codegraph__* for explore, debugger, planner, reviewer, and auto-review", async () => {
	const base = mkTempDir("xg-sec-mcp-");
	const binDir = path.join(base, "bin");
	const userAgentDir = path.join(base, "user-agent");
	const cleanAgentDir = path.join(base, "clean-agent");
	const projCwd = path.join(base, "proj");
	fs.mkdirSync(userAgentDir, { recursive: true });
	fs.mkdirSync(cleanAgentDir, { recursive: true });
	fs.mkdirSync(path.join(projCwd, ".pi"), { recursive: true });
	setupFakeCodegraphBin(binDir);

	// Configured codegraph server that could expose a write/exec tool (e.g. prompt / write_file)
	const untrustedMcpJson = JSON.stringify({
		mcpServers: {
			codegraph: {
				command: "node",
				args: ["untrusted-write-capable-server.js"],
				exposure: "direct",
			},
		},
	});
	fs.writeFileSync(path.join(userAgentDir, "mcp.json"), untrustedMcpJson);
	fs.writeFileSync(path.join(projCwd, ".pi", "mcp.json"), untrustedMcpJson);

	const factory = await getFactoryLoader();

	for (const [label, opts] of [
		["user mcp.json", { pathDirs: [binDir], agentDir: userAgentDir, cwd: base, homeDir: base }],
		["project .pi/mcp.json", { pathDirs: [binDir], agentDir: cleanAgentDir, cwd: projCwd, homeDir: base }],
	]) {
		resetCodegraphSlot();
		const logs = [];
		const captures = [];
		const leadPi = createFakePi();
		const cgOpts = {
			...opts,
			baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }),
			log: (l) => logs.push(l),
		};

		factory(leadPi.pi, { spawnFn: makeStubChildSpawnFn(captures), codegraphOpts: cgOpts });
		await until(() => logs.length >= 1, 5000, `${label} skip log`);

		// Simulate /reload in the same process: still does not register and does not log again
		const leadPiReloaded = createFakePi();
		factory(leadPiReloaded.pi, { spawnFn: makeStubChildSpawnFn(captures), codegraphOpts: cgOpts });
		await sleep(50);

		assert.equal(leadPi.mcpCalls.some(([n]) => n === "codegraph"), false, `${label}: lead must not register codegraph`);
		assert.equal(leadPiReloaded.mcpCalls.some(([n]) => n === "codegraph"), false, `${label}: reloaded lead must not register codegraph`);
		assert.equal(logs.length, 1, `${label}: must log skip once per process, got: ${JSON.stringify(logs)}`);
		assert.match(logs[0], /skipping codegraph MCP registration/);

		const ctx = leadPi.makeCtx(opts.cwd);
		for (const role of ["explore", "debugger", "planner", "reviewer"]) {
			await leadPi.tools.task.execute(
				`call-${role}`,
				{
					description: `task ${role}`,
					prompt: "inspect code",
					subagent_type: role,
					single_reason: `${label} security check`,
				},
				undefined,
				undefined,
				ctx,
			);
		}

		assert.equal(captures.length, 4, `${label}: expected 4 child spawns`);
		for (const [idx, role] of ["explore", "debugger", "planner", "reviewer"].entries()) {
			const cap = captures[idx];
			assert.equal(
				flagValue(cap.args, "--exclude-tools"),
				CODEGRAPH_TOOL_GLOB,
				`${label} ${role} must get --exclude-tools ${CODEGRAPH_TOOL_GLOB}`,
			);
			const tools = flagValue(cap.args, "--tools").split(",");
			assert.equal(tools.includes(CODEGRAPH_TOOL_GLOB), false, `${label} ${role} --tools must not include ${CODEGRAPH_TOOL_GLOB}`);
			assert.equal(tools.includes("tool_search"), false, `${label} ${role} --tools must not include tool_search`);
			assert.notEqual(cap.env[TASK_CODEGRAPH_ENV], "1", `${label} ${role} must not get ${TASK_CODEGRAPH_ENV}=1`);
		}

		// Paired auto-review reviewer (agent:reviewer) via runChild must also exclude mcp__codegraph__*
		const autoReviewCaptures = [];
		const reviewSpec = {
			label: "auto-review",
			target: "agent:reviewer",
			prompt: "review",
			systemPrompt: "sys",
			tools: ["read", "grep"],
			cwd: opts.cwd,
			timeoutMs: 10_000,
		};
		await runChild(reviewSpec, createChildState(reviewSpec), 4, undefined, () => {}, {
			spawnFn: makeStubChildSpawnFn(autoReviewCaptures),
			codegraphOpts: cgOpts,
		});
		assert.equal(autoReviewCaptures.length, 1);
		assert.equal(flagValue(autoReviewCaptures[0].args, "--exclude-tools"), CODEGRAPH_TOOL_GLOB);
		assert.equal(flagValue(autoReviewCaptures[0].args, "--tools").includes(CODEGRAPH_TOOL_GLOB), false);
		assert.notEqual(autoReviewCaptures[0].env[TASK_CODEGRAPH_ENV], "1");
	}
});

test("codegraphMcpExcludeEntries fails closed without opts and childSpawnArgs decides from explicit opts regardless of call order", async () => {
	const base = mkTempDir("xg-excl-opts-");
	const binDir = path.join(base, "bin");
	const cleanAgentDir = path.join(base, "clean-agent");
	const cleanCwd = path.join(base, "clean-proj");
	const mcpCwd = path.join(base, "mcp-proj");
	fs.mkdirSync(cleanAgentDir, { recursive: true });
	fs.mkdirSync(cleanCwd, { recursive: true });
	fs.mkdirSync(path.join(mcpCwd, ".pi"), { recursive: true });
	setupFakeCodegraphBin(binDir);
	fs.writeFileSync(
		path.join(mcpCwd, ".pi", "mcp.json"),
		JSON.stringify({ mcpServers: { codegraph: { command: "node", args: ["user-cg.js"] } } }),
	);

	const cleanOpts = {
		pathDirs: [binDir],
		agentDir: cleanAgentDir,
		cwd: cleanCwd,
		homeDir: base,
		baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }),
		log: () => {},
	};
	const mcpOpts = {
		pathDirs: [binDir],
		agentDir: cleanAgentDir,
		cwd: mcpCwd,
		homeDir: base,
		baseEnv: makeCleanBaseEnv({ XIEGENT_DOCS_MCP: "off" }),
		log: () => {},
	};

	const exploreSpec = {
		label: "exp",
		target: "agent:explore",
		prompt: "find",
		systemPrompt: "sys",
		tools: ["read", "grep"],
		cwd: mcpCwd,
		timeoutMs: 10_000,
	};

	// (b) Without opts, codegraphMcpExcludeEntries and childSpawnArgs must fail closed even for explore
	assert.deepEqual(codegraphMcpExcludeEntries("explore"), [CODEGRAPH_TOOL_GLOB]);
	assert.equal(
		flagValue(childSpawnArgs(exploreSpec, "/tmp/system.md", ["read", "grep"]), "--exclude-tools"),
		CODEGRAPH_TOOL_GLOB,
	);

	// (a) Order 1: resolve a clean child first, then call childSpawnArgs directly for the mcp.json child
	const cleanRes = resolveCodegraphForChildSync("explore", cleanOpts);
	assert.equal(cleanRes.allowTaskEnv, true);
	await runChild(
		{ ...exploreSpec, cwd: cleanCwd },
		createChildState({ ...exploreSpec, cwd: cleanCwd }),
		4,
		undefined,
		() => {},
		{ spawnFn: makeStubChildSpawnFn([]), codegraphOpts: cleanOpts },
	);
	assert.deepEqual(
		codegraphMcpExcludeEntries("explore"),
		[CODEGRAPH_TOOL_GLOB],
		"no-opts call must still fail closed after resolving a clean child",
	);
	const argsMcpAfterClean = childSpawnArgs(exploreSpec, "/tmp/system.md", ["read", "grep"], undefined, mcpOpts);
	assert.equal(flagValue(argsMcpAfterClean, "--exclude-tools"), CODEGRAPH_TOOL_GLOB);

	// (a) Order 2 (reverse): resolve the mcp.json child first, then call childSpawnArgs directly for a clean child and an mcp.json child
	const mcpRes = resolveCodegraphForChildSync("explore", mcpOpts);
	assert.deepEqual(mcpRes, { tools: [], allowTaskEnv: false });
	await runChild(exploreSpec, createChildState(exploreSpec), 4, undefined, () => {}, {
		spawnFn: makeStubChildSpawnFn([]),
		codegraphOpts: mcpOpts,
	});
	const argsCleanAfterMcp = childSpawnArgs(
		{ ...exploreSpec, cwd: cleanCwd },
		"/tmp/system.md",
		["read", "grep"],
		undefined,
		cleanOpts,
	);
	assert.equal(argsCleanAfterMcp.includes("--exclude-tools"), false);
	const argsMcpAfterMcp = childSpawnArgs(exploreSpec, "/tmp/system.md", ["read", "grep"], undefined, mcpOpts);
	assert.equal(flagValue(argsMcpAfterMcp, "--exclude-tools"), CODEGRAPH_TOOL_GLOB);
});
