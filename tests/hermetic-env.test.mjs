// Hermetic test environment (docs/specs/2026-11-13-test-hermetic-home-design.md, R1~R2):
// the preload in tests/hermetic-env.mjs must reach every test-file process, inherited
// git state must be cleared, a test's own tmpHome() must still win, and the retro log
// must land under the home that is current when it is written, never the real home.
// This file deliberately does not call tmpHome() at the top: without the preload in
// package.json, XIEGENT_TEST_HERMETIC_ROOT is absent and Scenario 1-1 / 2-1 fail.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import registerRetro from "../extensions/xiegent-memory/retro/index.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

// --import needs a file:// URL for an absolute path on Windows.
const HERMETIC_ENV = new URL("./hermetic-env.mjs", import.meta.url).href;

// CI is macOS (case-insensitive, /var -> /private/var): compare realpaths, folded where
// the file system folds case.
const fold = (p) => (process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p);
const samePath = (a, b) => fold(fs.realpathSync(a)) === fold(fs.realpathSync(b));

function hermeticRoot() {
	const root = process.env.XIEGENT_TEST_HERMETIC_ROOT;
	assert.ok(root, "XIEGENT_TEST_HERMETIC_ROOT is set (the hermetic preload ran)");
	return root;
}

function collectHandlers() {
	const saved = { XIEGENT_RETRO: process.env.XIEGENT_RETRO, PI_TASK_DEPTH: process.env.PI_TASK_DEPTH };
	process.env.XIEGENT_RETRO = "on";
	delete process.env.PI_TASK_DEPTH;
	try {
		const handlers = {};
		registerRetro({ on: (name, fn) => (handlers[name] = fn) });
		return handlers;
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

/** Runs one log-writing user prompt through the retro wiring, as tests/retro-gate.test.mjs does. */
async function logOneJudgment() {
	const handlers = collectHandlers();
	assert.equal(typeof handlers.before_agent_start, "function", "retro registered before_agent_start");
	await handlers.before_agent_start({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd: process.cwd() });
}

const sizeOrNull = (p) => (fs.existsSync(p) ? fs.statSync(p).size : null);
const lineCount = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8").split("\n").filter(Boolean).length : 0);

// ---------- Scenario 1-1: the preload reaches the test-file process ----------

test("Scenario 1-1: preload points HOME at a fresh xg-hermetic- root and git at the hermetic config", () => {
	const root = hermeticRoot();
	const tmpBase = fs.realpathSync(os.tmpdir());
	assert.ok(
		fold(root).startsWith(fold(tmpBase + path.sep)),
		`hermetic root ${root} is under realpath(os.tmpdir()) ${tmpBase}`,
	);
	assert.ok(path.basename(root).startsWith("xg-hermetic-"), `root basename: ${path.basename(root)}`);

	assert.ok(samePath(os.homedir(), path.join(root, "home")), `os.homedir()=${os.homedir()}, root=${root}`);

	const realHome = process.env.XIEGENT_TEST_REAL_HOME;
	assert.ok(realHome, "XIEGENT_TEST_REAL_HOME is set");
	assert.ok(!samePath(os.homedir(), realHome), "the hermetic home is not the real home");

	const git = spawnSync("git", ["config", "--global", "--get", "maintenance.auto"], { encoding: "utf8" });
	assert.equal(git.status, 0, git.stderr);
	assert.equal(git.stdout.trim(), "false");
});

// ---------- Scenario 1-2: inherited git environment is cleared ----------

const FIXTURE = `
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const keys = ["GIT_DIR", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"];
const present = Object.fromEntries(keys.map((k) => [k, process.env[k] !== undefined]));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xg-hermetic-fixture-"));
const init = spawnSync("git", ["init"], { cwd: dir, encoding: "utf8" });
const status = spawnSync("git", ["status"], { cwd: dir, encoding: "utf8" });
console.log(JSON.stringify({ present, initStatus: init.status, statusStatus: status.status }));
`;

test("Scenario 1-2: inherited GIT_DIR/GIT_CONFIG_COUNT/KEY_0/VALUE_0 are cleared by the preload (control without --import fails git status)", () => {
	const dir = tmpDir("xg-hermetic-1-2-");
	const fixture = path.join(dir, "fixture.mjs");
	fs.writeFileSync(fixture, FIXTURE);
	const env = {
		...process.env,
		GIT_DIR: "/nonexistent",
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "alias.x",
		GIT_CONFIG_VALUE_0: "push",
	};

	const withImport = spawnSync(process.execPath, ["--import", HERMETIC_ENV, fixture], { env, encoding: "utf8" });
	assert.equal(withImport.status, 0, withImport.stderr);
	const got = JSON.parse(withImport.stdout.trim().split("\n").at(-1));
	assert.deepEqual(got.present, { GIT_DIR: false, GIT_CONFIG_COUNT: false, GIT_CONFIG_KEY_0: false, GIT_CONFIG_VALUE_0: false });
	assert.equal(got.statusStatus, 0, "git status succeeds in a freshly init-ed temp repo");

	// Control: the same fixture and environment without the preload keeps the
	// inherited git state, and git status fails. On Windows the fixture's `git init`
	// can really create the GIT_DIR path (C:\\nonexistent); remove it again if this
	// run created it, never a path that was already there.
	const fakeGitDir = path.resolve("/nonexistent");
	const fakeGitDirWasThere = fs.existsSync(fakeGitDir);
	try {
		const without = spawnSync(process.execPath, [fixture], { env, encoding: "utf8" });
		assert.equal(without.status, 0, without.stderr);
		const control = JSON.parse(without.stdout.trim().split("\n").at(-1));
		assert.deepEqual(control.present, { GIT_DIR: true, GIT_CONFIG_COUNT: true, GIT_CONFIG_KEY_0: true, GIT_CONFIG_VALUE_0: true });
		assert.notEqual(control.statusStatus, 0, "git status fails without the preload (control)");
	} finally {
		if (!fakeGitDirWasThere) fs.rmSync(fakeGitDir, { recursive: true, force: true });
	}
});

// ---------- Scenario 1-4: the run context (child-agent contract, user switches) does not leak in ----------

const RUN_CONTEXT = {
	PI_TASK_DEPTH: "1",
	PI_TASK_MUST_READ: "[]",
	XIEGENT_RETRO: "off",
	XIEGENT_GIT_LIFECYCLE: "off",
	XIEGENT_COLAB_JUDGE_MODE: "shadow",
	XIEGENT_CHECKPOINT_STORE: path.join(os.tmpdir(), "xg-not-a-real-store"),
	XIEGENT_CHECKPOINT_TURN: "3",
};
const ENV_PROBE = `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(RUN_CONTEXT))}.map((k) => [k, process.env[k] !== undefined]))));`;
const none = Object.fromEntries(Object.keys(RUN_CONTEXT).map((k) => [k, false]));
const all = Object.fromEntries(Object.keys(RUN_CONTEXT).map((k) => [k, true]));

test("Scenario 1-4: a top-level test process drops inherited PI_TASK_* and user switches; a nested child keeps the test's values", () => {
	const dir = tmpDir("xg-hermetic-1-4-");
	const probe = path.join(dir, "probe.mjs");
	fs.writeFileSync(probe, ENV_PROBE);
	const topLevel = { ...process.env, ...RUN_CONTEXT };
	delete topLevel.XIEGENT_TEST_HERMETIC_ROOT;
	const run = (env) => {
		const r = spawnSync(process.execPath, ["--import", HERMETIC_ENV, probe], { env, encoding: "utf8" });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout.trim().split("\n").at(-1));
	};
	assert.deepEqual(run(topLevel), none, "a test started from a child agent or a configured shell sees none of them");
	// A child node that a test spawns re-runs the preload with XIEGENT_TEST_HERMETIC_ROOT set: the test's values stay.
	assert.deepEqual(run({ ...topLevel, XIEGENT_TEST_HERMETIC_ROOT: hermeticRoot() }), all);
	// Control: without the preload the inherited values are all there.
	const control = spawnSync(process.execPath, [probe], { env: topLevel, encoding: "utf8" });
	assert.deepEqual(JSON.parse(control.stdout.trim().split("\n").at(-1)), all);
});

// ---------- Scenario 1-3: a test's own tmpHome() wins ----------

test("Scenario 1-3: tmpHome() called by the test itself wins over the preload home", () => {
	const root = hermeticRoot();
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	try {
		const own = tmpHome("xg-hermetic-self-");
		assert.ok(samePath(os.homedir(), own), `os.homedir()=${os.homedir()}, tmpHome()=${own}`);
		assert.ok(!samePath(os.homedir(), path.join(root, "home")), "the preload home no longer wins");
	} finally {
		process.env.HOME = saved.HOME;
		process.env.USERPROFILE = saved.USERPROFILE;
	}
});

// ---------- Scenario 2-1: the retro log is not written to the real home ----------

test("Scenario 2-1: retro log lands under the hermetic home and the real retro log does not grow", async () => {
	const root = hermeticRoot();
	const realHome = process.env.XIEGENT_TEST_REAL_HOME;
	assert.ok(realHome, "XIEGENT_TEST_REAL_HOME is set");

	const hermeticLog = path.join(root, "home", ".xiegent", "retro-log.jsonl");
	const realLog = path.join(realHome, ".xiegent", "retro-log.jsonl");
	const linesBefore = lineCount(hermeticLog);
	const realSizeBefore = sizeOrNull(realLog);

	await logOneJudgment();

	assert.equal(lineCount(hermeticLog), linesBefore + 1, `one new line in ${hermeticLog}`);
	const last = JSON.parse(fs.readFileSync(hermeticLog, "utf8").trim().split("\n").at(-1));
	assert.equal(last.via, "keyword");
	if (realSizeBefore !== null) {
		assert.equal(sizeOrNull(realLog), realSizeBefore, "the real ~/.xiegent/retro-log.jsonl did not grow");
	}
});

// ---------- Scenario 2-2: the log path is resolved at write time ----------

test("Scenario 2-2: changing HOME after the retro module was imported redirects the log", async () => {
	// registerRetro was imported at the top of this file, while HOME was the hermetic
	// home; a path fixed at import time would keep writing there and fail below.
	const other = tmpDir("xg-hermetic-retro2-");
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	try {
		process.env.HOME = other;
		process.env.USERPROFILE = other;
		await logOneJudgment();
	} finally {
		if (saved.HOME === undefined) delete process.env.HOME;
		else process.env.HOME = saved.HOME;
		if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = saved.USERPROFILE;
	}
	const log = path.join(other, ".xiegent", "retro-log.jsonl");
	assert.equal(lineCount(log), 1, `one line in ${log}`);
	assert.equal(JSON.parse(fs.readFileSync(log, "utf8").trim()).via, "keyword");
});

// ---------- Scenario 2-3: XIEGENT_STATE_DIR overrides the retro log directory ----------

test("Scenario 2-3: XIEGENT_STATE_DIR redirects the retro log without changing HOME", async () => {
	const customStateDir = tmpDir("xg-retro-state-");
	const homeLog = path.join(os.homedir(), ".xiegent", "retro-log.jsonl");
	const homeLinesBefore = lineCount(homeLog);
	const customLog = path.join(customStateDir, "retro-log.jsonl");
	const saved = process.env.XIEGENT_STATE_DIR;
	try {
		process.env.XIEGENT_STATE_DIR = customStateDir;
		await logOneJudgment();
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_STATE_DIR;
		else process.env.XIEGENT_STATE_DIR = saved;
	}
	assert.equal(lineCount(customLog), 1, `one line in ${customLog}`);
	assert.ok(samePath(path.dirname(customLog), customStateDir), `log is inside ${customStateDir}`);
	assert.ok(samePath(customLog, path.join(customStateDir, "retro-log.jsonl")), "retro log path compares by realpath");
	assert.equal(JSON.parse(fs.readFileSync(customLog, "utf8").trim()).via, "keyword");
	assert.equal(lineCount(homeLog), homeLinesBefore, "HOME/.xiegent/retro-log.jsonl did not grow");
});

// ---------- Scenario 2-4: malformed XIEGENT_STATE_DIR falls back to HOME ----------

test("Scenario 2-4: malformed XIEGENT_STATE_DIR values fall back to ~/.xiegent/retro-log.jsonl", async () => {
	const { resolveRetroStateDir } = await import("../extensions/xiegent-memory/retro/index.ts");
	const expectedFallback = path.join(os.homedir(), ".xiegent");
	// Direct env-object seam tests NUL without Win32 SetEnvironmentVariableW truncating at '\0'.
	for (const bad of ["", "   ", "rel/dir", "/tmp/bad\0dir", "C:\\bad\0dir"]) {
		assert.equal(resolveRetroStateDir({ XIEGENT_STATE_DIR: bad }, "linux"), expectedFallback);
		assert.equal(resolveRetroStateDir({ XIEGENT_STATE_DIR: bad }, "win32"), expectedFallback);
	}
	assert.equal(resolveRetroStateDir({ XIEGENT_STATE_DIR: "/bare/root" }, "win32"), expectedFallback);
	assert.equal(resolveRetroStateDir({ XIEGENT_STATE_DIR: "/abs/posix" }, "linux"), "/abs/posix");
	assert.equal(resolveRetroStateDir({ XIEGENT_STATE_DIR: "C:\\abs\\win" }, "win32"), "C:\\abs\\win");

	const homeLog = path.join(os.homedir(), ".xiegent", "retro-log.jsonl");
	const saved = process.env.XIEGENT_STATE_DIR;
	try {
		for (const bad of ["rel/dir", "   "]) {
			const linesBefore = lineCount(homeLog);
			process.env.XIEGENT_STATE_DIR = bad;
			await logOneJudgment();
			assert.equal(lineCount(homeLog), linesBefore + 1, `fallback log grew for ${JSON.stringify(bad)}`);
			assert.ok(samePath(path.dirname(homeLog), expectedFallback), "fallback directory compares by realpath");
		}
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_STATE_DIR;
		else process.env.XIEGENT_STATE_DIR = saved;
	}
	assert.ok(!fs.existsSync(path.join(process.cwd(), "rel", "dir", "retro-log.jsonl")), "relative override was not used");
});
