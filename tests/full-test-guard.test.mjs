// Full-suite guard: repoRunsTestsInCi / fullSuiteCommand (checks.ts), the in-child bash block
// (child-guards.ts registerBashGuard), and checks rejection at task call time (index.ts
// validateChecksCall through the real extension factory, harness pattern from task-checks.test.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { fullSuiteCommand, readTestScript, repoRunsTestsInCi, scopedTestSuggestion, validateCheck } from "../extensions/xiegent-task/checks.ts";
import { registerChildGuards } from "../extensions/xiegent-task/child-guards.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-full-guard-home-");
process.env.XIEGENT_DIFFICULTY = "off";

const GLOB_SCRIPT = "node --test --import ./tests/hermetic-env.mjs tests/*.test.mjs";
const SUGGESTION = "node --test --import ./tests/hermetic-env.mjs <test files>";

function makeRepo({ ci = "npm test", script = GLOB_SCRIPT, brokenPkg = false, withGit = true } = {}) {
	const dir = tmpDir("xg-full-guard-");
	if (withGit) fs.mkdirSync(path.join(dir, ".git"));
	if (ci !== null) {
		fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
		fs.writeFileSync(path.join(dir, ".github", "workflows", "test.yml"), `name: test\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${ci}\n`);
	}
	if (brokenPkg) fs.writeFileSync(path.join(dir, "package.json"), "{ not json");
	else if (script !== null) fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", scripts: { test: script } }));
	return dir;
}

// ---------------------------------------------------------------- pure: repoRunsTestsInCi
test("repoRunsTestsInCi: CI test command found from a nested cwd; no CI / no test command / no .git is false", () => {
	const repo = makeRepo();
	const deep = path.join(repo, "sub", "deep");
	fs.mkdirSync(deep, { recursive: true });
	assert.equal(repoRunsTestsInCi(repo), true);
	assert.equal(repoRunsTestsInCi(deep), true);
	assert.equal(repoRunsTestsInCi(makeRepo({ ci: null })), false);
	assert.equal(repoRunsTestsInCi(makeRepo({ ci: "npm run typecheck" })), false);
	assert.equal(repoRunsTestsInCi(makeRepo({ withGit: false })), false);
	const yaml = makeRepo({ ci: null });
	fs.mkdirSync(path.join(yaml, ".github", "workflows"), { recursive: true });
	fs.writeFileSync(path.join(yaml, ".github", "workflows", "ci.yaml"), "steps:\n  - run: python -m pytest -q\n");
	assert.equal(repoRunsTestsInCi(yaml), true);
	assert.equal(repoRunsTestsInCi(path.join(makeRepo({ ci: null, withGit: false }), "missing")), false);
});

// ---------------------------------------------------------------- pure: fullSuiteCommand
test("fullSuiteCommand: npm-family with no args is the full suite; args only help when scripts.test has no glob", () => {
	for (const cmd of ["npm test", "npm t", "npm tst", "npm run test", "npm run-script test", "pnpm test", "pnpm run test", "yarn test", "yarn run test"]) {
		assert.equal(fullSuiteCommand(cmd), cmd, cmd);
	}
	assert.equal(fullSuiteCommand("npm test -- tests/a.test.mjs", { testScript: GLOB_SCRIPT }), "npm test -- tests/a.test.mjs");
	assert.equal(fullSuiteCommand("npm test -- tests/a.test.mjs", { testScript: "jest" }), undefined);
	assert.equal(fullSuiteCommand("npm test -- tests/a.test.mjs"), undefined);
	assert.equal(fullSuiteCommand("npm run typecheck"), undefined);
	assert.equal(fullSuiteCommand("make test"), undefined);
});

test("fullSuiteCommand: segments, prefixes and bash -c are seen through; quotes and other commands are left alone", () => {
	assert.equal(fullSuiteCommand("cd sub && FOO=1 npm run test"), "FOO=1 npm run test");
	assert.ok(fullSuiteCommand('bash -c "npm test"'));
	assert.ok(fullSuiteCommand("bash -c 'node --test'"));
	assert.ok(fullSuiteCommand("env FOO=1 npm test"));
	assert.ok(fullSuiteCommand("time npm test"));
	assert.ok(fullSuiteCommand("echo hi; npm test"));
	assert.ok(fullSuiteCommand("echo hi\nnpm test"));
	assert.ok(fullSuiteCommand("false || npm test"));
	assert.ok(fullSuiteCommand("npm test | tee log"));
	assert.equal(fullSuiteCommand("echo npm test"), undefined);
	assert.equal(fullSuiteCommand('grep "npm test" f'), undefined);
	assert.equal(fullSuiteCommand('echo "a && npm test"'), undefined);
});

// 2026-12-23: six children tried the whole suite in these forms 11 times; four of those runs took 105 to 291 seconds.
test("fullSuiteCommand: groups, loops, conditions, timeout and nohup are seen through; a file list from xargs or a substitution is not the full suite", () => {
	const node = "node --test --import ./tests/hermetic-env.mjs";
	for (const cmd of [
		"(npm test)",
		"(npm test > /tmp/x.log 2>&1; echo DONE >> /tmp/x.log) & p=$!",
		"cd a && (cd b; (npm test))",
		// The `)` of a substitution does not close the group around it.
		"(cd $(git rev-parse --show-toplevel) && npm test) &",
		"(true; node --test --test-concurrency $(echo 1) tests/*.test.mjs)",
		"{ npm test; }",
		"for i in 1 2; do npm test; done",
		"if ! npm test; then echo no; fi",
		"while true; do npm test; done",
		"timeout 600 npm test",
		"timeout -k 5 --signal=KILL 600 env CI=1 npm test",
		"nohup npm test > x &",
		"nice -n 10 npm test",
		"nice npm test",
		`(${node} tests/*.test.mjs > /tmp/full.txt 2>&1; echo "exit $?" >> /tmp/full.txt) & P=$!`,
		`timeout 280 ${node} tests/*.test.mjs`,
	]) assert.ok(fullSuiteCommand(cmd, { testScript: GLOB_SCRIPT }), cmd);
	for (const cmd of [
		`(${node} tests/a.test.mjs)`,
		`timeout 280 ${node} tests/a.test.mjs tests/b.test.mjs`,
		`grep -l x tests/a.mjs | xargs ${node}`,
		`${node} $(cat /tmp/list)`,
		`(${node} $(cat /tmp/list) tests/a.test.mjs)`,
		"timeout 600",
		"timeout 600 npm run typecheck",
		"echo (npm test)",
		"echo '(npm test)'",
		"nice -n 10",
		"{ echo npm test; }",
	]) assert.equal(fullSuiteCommand(cmd, { testScript: GLOB_SCRIPT }), undefined, cmd);
});

test("fullSuiteCommand: node --test file/glob/option-value rules", () => {
	assert.ok(fullSuiteCommand("node --test --import ./tests/hermetic-env.mjs"));
	assert.equal(fullSuiteCommand("node --test --import ./tests/hermetic-env.mjs tests/a.test.mjs"), undefined);
	assert.ok(fullSuiteCommand("node --test tests/*.test.mjs"));
	assert.ok(fullSuiteCommand("node --test --test-name-pattern foo"));
	assert.ok(fullSuiteCommand("node --test --test-reporter spec --env-file .env"));
	assert.equal(fullSuiteCommand("node --test --test-name-pattern=foo tests/a.test.mjs"), undefined);
	assert.equal(fullSuiteCommand("node tests/a.test.mjs"), undefined);
});

test("fullSuiteCommand: pytest/flutter/dart/bun/jest/vitest file rules", () => {
	assert.ok(fullSuiteCommand("pytest -k foo"));
	assert.equal(fullSuiteCommand("pytest tests/test_a.py"), undefined);
	assert.ok(fullSuiteCommand("python -m pytest"));
	assert.equal(fullSuiteCommand("python3 -m pytest tests/test_a.py"), undefined);
	assert.ok(fullSuiteCommand("uv run pytest -k foo"));
	assert.ok(fullSuiteCommand("flutter test --name foo"));
	assert.equal(fullSuiteCommand("flutter test test/a_test.dart"), undefined);
	assert.ok(fullSuiteCommand("dart test -t smoke"));
	assert.equal(fullSuiteCommand("dart test test/a_test.dart"), undefined);
	assert.ok(fullSuiteCommand("bun test"));
	assert.equal(fullSuiteCommand("bun test test/a.test.ts"), undefined);
	assert.ok(fullSuiteCommand("jest -t foo"));
	assert.equal(fullSuiteCommand("jest src/a.test.ts"), undefined);
	assert.ok(fullSuiteCommand("vitest run"));
	assert.ok(fullSuiteCommand("vitest --config vitest.config.ts"));
	assert.equal(fullSuiteCommand("vitest run src/a.test.ts"), undefined);
	assert.ok(fullSuiteCommand("npx jest"));
	assert.ok(fullSuiteCommand("jest src/*.test.ts"));
});

test("fullSuiteCommand GS8-GS9: node valued test options are not paths, and uv run is stripped before judging", () => {
	assert.ok(fullSuiteCommand("node --test --test-concurrency 1"));
	assert.ok(fullSuiteCommand("node --test --test-timeout 60000"));
	assert.ok(fullSuiteCommand("node --test --test-skip-pattern x"));
	assert.ok(fullSuiteCommand("uv run python -m pytest"));
	assert.ok(fullSuiteCommand("uv run python3 -m pytest -q"));
	assert.equal(fullSuiteCommand("node --test --test-concurrency 1 tests/a.test.mjs"), undefined);
	assert.equal(fullSuiteCommand("uv run python -m pytest tests/test_a.py"), undefined);
	assert.equal(fullSuiteCommand("uv run ruff check"), undefined);
});

test("readTestScript + suggestion: glob becomes <test files>; broken package.json reads as no script, so scoped npm test stays allowed", () => {
	const repo = makeRepo();
	assert.equal(readTestScript(repo), GLOB_SCRIPT);
	assert.equal(scopedTestSuggestion(readTestScript(repo)), SUGGESTION);
	assert.equal(scopedTestSuggestion(undefined), "node --test <test files>");
	assert.equal(scopedTestSuggestion("jest"), "jest <test files>");
	const broken = makeRepo({ brokenPkg: true });
	assert.equal(readTestScript(broken), undefined);
	assert.equal(fullSuiteCommand("npm test -- tests/a.test.mjs", { testScript: readTestScript(broken) }), undefined);
	assert.ok(fullSuiteCommand("npm test", { testScript: readTestScript(broken) }));
});

// ---------------------------------------------------------------- pure: validateCheck --import
test("validateCheck: one node --test --import <./ path> is allowed, other options stay rejected", () => {
	const ok = validateCheck("node --test --import ./tests/hermetic-env.mjs tests/a.test.mjs");
	assert.equal(ok.ok, true);
	assert.deepEqual(ok.argv, "node --test --import ./tests/hermetic-env.mjs tests/a.test.mjs".split(" "));
	for (const bad of [
		// Without ./ node looks the name up as a package in node_modules, here and in every folder above.
		"node --test --import tests/hermetic-env.mjs tests/a.test.mjs",
		"node --test --import x",
		"node --test --import ./a.mjs --import ./b.mjs tests/a.test.mjs",
		"node --test --import ../outside.mjs tests/a.test.mjs",
		"node --test --import /abs/x.mjs tests/a.test.mjs",
		"node --test --import",
		"node --test tests/a.test.mjs --import ./x.mjs",
		"node --test --require ./x.js tests/a.test.mjs",
	]) {
		const v = validateCheck(bad);
		assert.equal(v.ok, false, bad);
		assert.equal(v.reason, "argument", bad);
	}
});

// ---------------------------------------------------------------- child guards
function guardSetup(env, cwd) {
	const handlers = {};
	registerChildGuards({ on: (ev, fn) => ((handlers[ev] ??= []).push(fn)) }, env);
	let n = 0;
	return {
		call: async (command, toolName = "bash") => {
			let res;
			for (const h of handlers.tool_call ?? []) {
				res = await h({ toolName, toolCallId: `c${++n}`, input: { command } }, { cwd });
				if (res?.block) break;
			}
			return res;
		},
	};
}

test("child bash guard: full suite blocked in a CI repo with the scoped suggestion; scoped commands pass", async () => {
	const repo = makeRepo();
	const g = guardSetup({}, repo);
	const blocked = await g.call("npm test");
	assert.equal(blocked?.block, true);
	assert.match(blocked.reason, /CI runs every test before merge/);
	assert.ok(blocked.reason.includes(SUGGESTION), blocked.reason);
	assert.equal(blocked.reason.includes("\n"), false, "one line");
	assert.equal((await g.call("node --test --import ./tests/hermetic-env.mjs"))?.block, true);
	assert.equal((await g.call("cd sub && npm test"))?.block, true);
	assert.equal(await g.call("node --test --import ./tests/hermetic-env.mjs tests/a.test.mjs"), undefined);
	assert.equal(await g.call("echo npm test"), undefined);
	for (const command of ["npm test", "Set-Location sub; npm test"]) assert.equal((await g.call(command, "powershell"))?.block, true, command);
	for (const command of ["node --test --import ./tests/hermetic-env.mjs tests/a.test.mjs", "Write-Output 'npm test'"]) assert.equal(await g.call(command, "powershell"), undefined, command);
});

test("child bash guard: gitWrite (devops), flag off, and a repo without CI tests are exempt", async () => {
	const repo = makeRepo();
	assert.equal(await guardSetup({ PI_TASK_GIT_WRITE: "1" }, repo).call("npm test"), undefined);
	assert.equal(await guardSetup({ XIEGENT_FULL_TEST_GUARD: "off" }, repo).call("npm test"), undefined);
	assert.equal(await guardSetup({}, makeRepo({ ci: null })).call("npm test"), undefined);
	assert.equal(await guardSetup({}, makeRepo({ ci: "npm run typecheck" })).call("npm test"), undefined);
});

// ---------------------------------------------------------------- extension factory (task execute)
const FTMP = tmpDir("xg-full-guard-factory-");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(FTMP, "extensions"), { recursive: true });
const stub = (name, code) => {
	const d = path.join(FTMP, "node_modules", ...name.split("/"));
	fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(d, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

function agentDirWith(config) {
	const d = path.join(FTMP, `agent-${Math.random().toString(36).slice(2, 8)}`);
	fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(d, "xiegent-task.json"), JSON.stringify(config));
	return d;
}
const spawnLog = path.join(FTMP, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const childOutFile = path.join(FTMP, "child-out.json");
process.env.XG_CHILD_OUT = childOutFile;
fs.writeFileSync(childOutFile, JSON.stringify({ text: "Done: ok\nVerified: x\nOpen: none" }));
const child = path.join(FTMP, "fake-pi.mjs");
fs.writeFileSync(child, [
	'import fs from "node:fs";',
	'import path from "node:path";',
	'fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ cwd: process.cwd() }) + "\\n");',
	"const argv = process.argv.slice(2);",
	"const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };",
	'const dir = flag("--session-dir"); const sid = flag("--session-id"); const resume = flag("--session");',
	'try { if (dir && sid) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "2026-01-01T00-00-00-000Z_" + sid + ".jsonl"), JSON.stringify({ type: "session", version: 3, id: sid, cwd: process.cwd() }) + "\\n"); } else if (resume) fs.appendFileSync(resume, JSON.stringify({ type: "message", role: "user" }) + "\\n"); } catch {}',
	'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
	'function answer(cmd) { const spec = JSON.parse(fs.readFileSync(process.env.XG_CHILD_OUT, "utf8")); const message = { role: "assistant", content: [{ type: "text", text: spec.text }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } }; out({ type: "turn_start" }); out({ type: "message_end", message }); out({ type: "turn_end" }); out({ type: "agent_end" }); out({ type: "agent_settled" }); }',
	'let buf = "";',
	'process.stdin.setEncoding("utf8");',
	'process.stdin.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\\n")) !== -1) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; let cmd; try { cmd = JSON.parse(line); } catch { continue; } if (cmd.type === "prompt") answer(cmd); } });',
	'process.stdin.on("end", () => process.exit(0));',
].join("\n"));
const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).length : 0);
delete process.env.PI_TASK_DEPTH;
process.argv[1] = child;
delete globalThis[Symbol.for("xiegent.task.handoff")];
const href = pathToFileURL(path.join(FTMP, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;
const passResult = (cmds = ["npm test"]) => ({ status: "pass", commands: cmds.map((c) => ({ command: c, ok: true, reason: "exit 0" })) });

async function instance(ctxCwd) {
	process.env.PI_CODING_AGENT_DIR = agentDirWith({ agents: { backend: { model: "p/m" }, frontend: { model: "p/m" }, devops: { model: "p/m" }, explore: { model: "p/m" } }, retries: 0 });
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	factory(
		{
			on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
			registerTool: (t) => (tools[t.name] = t),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: async () => {},
		},
		{ runTaskChecks: async () => passResult() },
	);
	const ctx = { hasUI: false, mode: "print", ui: { notify: () => {}, setWidget: () => {} }, cwd: ctxCwd, sessionManager: { getSessionId: () => "testsess" }, modelRegistry: { findOfType: () => undefined, classify: async () => ({ answers: {}, stopReason: "stop" }) } };
	for (const h of handlers.session_start ?? []) await h({ reason: "startup" }, ctx);
	return { run: (params, signal) => tools.task.execute("call", params, signal, undefined, ctx) };
}

function gitRepo({ ci = true } = {}) {
	const dir = tmpDir("xg-full-guard-git-");
	const g = (...args) => execFileSync("git", args, { cwd: dir, windowsHide: true });
	g("init", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	fs.writeFileSync(path.join(dir, "README.md"), "x\n");
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", scripts: { test: GLOB_SCRIPT } }));
	if (ci) {
		fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
		fs.writeFileSync(path.join(dir, ".github", "workflows", "test.yml"), "name: test\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n");
	}
	g("add", "-A");
	g("commit", "-m", "init");
	return dir;
}
const BE = (over = {}) => ({ description: "impl work", prompt: "implement the thing", subagent_type: "backend", single_reason: "one feature with its tests, one implementer", ...over });

test("factory: backend checks with a full suite are dropped with a note in a CI repo; scoped checks, devops and flag-off pass", async () => {
	const repo = gitRepo();
	const t = await instance(repo);
	const before = spawns();
	const full = await t.run(BE({ checks: ["npm test"] }));
	assert.ok(full.content[0].text.includes('note: "impl work": checks entry dropped (full suite, CI runs it; list only the test files for this change, e.g. "node --test --import ./tests/hermetic-env.mjs <test files>"): "npm test"'), full.content[0].text);
	assert.doesNotMatch(full.content[0].text, /checks: (?:PASS|FAIL)/);
	assert.equal(spawns(), before + 1);
	const scoped = await t.run(BE({ checks: ["node --test --import ./tests/hermetic-env.mjs tests/a.test.mjs"] }));
	assert.equal(scoped.details.children[0].status, "completed");
	const devops = await t.run(BE({ subagent_type: "devops", checks: ["npm test"] }));
	assert.equal(devops.details.children[0].status, "completed");
	process.env.XIEGENT_FULL_TEST_GUARD = "off";
	try {
		const off = await t.run(BE({ checks: ["npm test"] }));
		assert.equal(off.details.children[0].status, "completed");
	} finally {
		delete process.env.XIEGENT_FULL_TEST_GUARD;
	}
});

test("factory: backend checks with npm test stay allowed when CI runs no tests", async () => {
	const repo = gitRepo({ ci: false });
	const t = await instance(repo);
	const res = await t.run(BE({ checks: ["npm test"] }));
	assert.equal(res.details.children[0].status, "completed");
});
