// Requirement 5 (docs/specs/2026-11-13-write-guard-noninteractive-git-design.md): the noninteractive
// sub fills four git environment variables once at load, never overwrites a value that is already
// there, honours XIEGENT_NONINTERACTIVE=off, and — against real git — keeps `git commit` without
// `-m`, `git rebase -i` and a credential prompt from waiting on a person (Scenarios 5-1 to 5-7).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, test } from "node:test";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import xiegentNoninteractive, { NONINTERACTIVE_ENV, applyNonInteractiveEnv } from "../extensions/xiegent-guard/noninteractive/index.ts";
import { childEnv } from "../extensions/xiegent-task/retry.ts";
import { tmpDir } from "./tmp.mjs";

const NAMES = ["GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_PAGER", "GIT_TERMINAL_PROMPT"];
const VALUES = [":", "false", "cat", "0"];

// The factory writes to process.env, so the four names and the off switch are saved up front and
// restored when this file is done.
const SAVED = new Map();
for (const name of [...NAMES, "XIEGENT_NONINTERACTIVE", "GCM_INTERACTIVE"]) SAVED.set(name, process.env[name]);
after(() => {
	for (const [name, value] of SAVED) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	if (process.platform === "win32") delete process.env.git_editor;
});

function clearProcessEnv() {
	for (const name of NAMES) delete process.env[name];
	delete process.env.XIEGENT_NONINTERACTIVE;
	delete process.env.GCM_INTERACTIVE;
	if (process.platform === "win32") delete process.env.git_editor;
}

/** A pi API that only records `on` registrations: the factory must register none. */
function fakePi() {
	const onCalls = [];
	return { api: { on: (event, handler) => void onCalls.push([event, handler]) }, onCalls };
}

/** A pi API wide enough to load the whole guard group, as in tests/extension-groups.test.mjs. */
function fakeGroupPi() {
	const handlers = new Map();
	const api = {
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerTool: () => {},
		registerCommand: () => {},
		registerProvider: () => {},
		registerMessageRenderer: () => {},
		registerFlag: () => {},
		registerShortcut: () => {},
		sendMessage: async () => {},
		sendUserMessage: () => {},
	};
	return { api, handlers };
}

const slash = (p) => p.split(path.sep).join("/");

function git(args, cwd, env) {
	return spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
}

/** Async twin of git() for Scenario 5-7, whose server shares this process: spawnSync would starve it. */
function gitAsync(args, cwd, env) {
	return new Promise((resolve) => {
		const child = spawn("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let error;
		const timer = setTimeout(() => {
			error = new Error("git did not finish in 10s");
			child.kill();
		}, 10_000);
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("error", (e) => (error = e));
		child.on("close", (status) => {
			clearTimeout(timer);
			resolve({ status, stdout, stderr, error });
		});
	});
}

function gitOk(args, cwd, env) {
	const r = git(args, cwd, env);
	assert.equal(r.error, undefined, `git ${args.join(" ")} spawn error: ${r.error}`);
	assert.equal(r.status, 0, `git ${args.join(" ")} failed (${r.status})\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
	return r.stdout.trim();
}

/** process.env without the four names or any askpass helper, with git's home pointed at an empty dir. */
function cleanGitEnv(home) {
	const env = { ...process.env };
	for (const name of NAMES) delete env[name];
	delete env.XIEGENT_NONINTERACTIVE;
	delete env.GIT_ASKPASS;
	delete env.SSH_ASKPASS;
	env.HOME = home;
	env.USERPROFILE = home;
	env.GIT_CONFIG_NOSYSTEM = "1";
	return env;
}

const FAKE_EDITOR = [
	'import fs from "node:fs";',
	"const marker = process.env.FAKE_EDITOR_MARKER;",
	'if (marker) fs.writeFileSync(marker, "ran\\n");',
	"",
].join("\n");

/** A fresh repo (identity t / t@t) plus a fake editor that leaves a marker file when git runs it. */
function makeRepo(prefix) {
	const root = tmpDir(prefix);
	const home = path.join(root, "home");
	const repo = path.join(root, "repo");
	fs.mkdirSync(home);
	fs.mkdirSync(repo);
	const script = path.join(root, "fake-editor.mjs");
	fs.writeFileSync(script, FAKE_EDITOR);
	const editor = `"${slash(process.execPath)}" "${slash(script)}"`;
	const env = cleanGitEnv(home);
	gitOk(["init", "-q"], repo, env);
	gitOk(["config", "user.name", "t"], repo, env);
	gitOk(["config", "user.email", "t@t"], repo, env);
	return { root, home, repo, editor, env };
}

/** Git Bash where pi's bash tool looks for it on win32 (known installs, then PATH minus WSL's bash). */
function hasGitBash() {
	if (process.platform !== "win32") return true;
	const candidates = [];
	for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
		if (base) candidates.push(path.join(base, "Git", "bin", "bash.exe"));
	}
	for (const dir of (process.env.PATH ?? "").split(";")) {
		if (dir && !/\\(?:System32|Sysnative)(?:\\|$)/i.test(dir)) candidates.push(path.join(dir, "bash.exe"));
	}
	return candidates.some((p) => fs.existsSync(p));
}

test("Scenario 5-1: an empty env gets the four values, and the factory fills process.env", () => {
	const env = {};
	const filled = applyNonInteractiveEnv(env);
	assert.deepEqual(filled, NAMES);
	assert.deepEqual(
		NONINTERACTIVE_ENV.map(([n, v]) => [n, v]),
		[
			["GIT_EDITOR", ":"],
			["GIT_SEQUENCE_EDITOR", "false"],
			["GIT_PAGER", "cat"],
			["GIT_TERMINAL_PROMPT", "0"],
		],
	);
	for (let i = 0; i < NAMES.length; i++) assert.equal(env[NAMES[i]], VALUES[i], NAMES[i]);
	assert.deepEqual(VALUES.map((v) => Buffer.byteLength(v)), [1, 5, 3, 1]);
	assert.equal(env.GCM_INTERACTIVE, undefined);

	clearProcessEnv();
	const pi = fakePi();
	xiegentNoninteractive(pi.api);
	assert.equal(pi.onCalls.length, 0, "the factory registers no handler");
	for (let i = 0; i < NAMES.length; i++) assert.equal(process.env[NAMES[i]], VALUES[i], NAMES[i]);
	assert.equal(process.env.GCM_INTERACTIVE, undefined);
});

test("Scenario 5-1 (group): loading the guard group entry fills process.env through this sub", async () => {
	// The sub registers no handler, so the group-parity test cannot see it: only the filled env proves
	// the group entry really loads it. PI_TASK_*/XIEGENT_* are cleared while the group loads (as in
	// tests/extension-groups.test.mjs, the lead case) and restored afterwards.
	const saved = new Map();
	for (const key of Object.keys(process.env)) {
		if (/^(PI_TASK_|XIEGENT_)/.test(key)) saved.set(key, process.env[key]);
	}
	try {
		for (const key of saved.keys()) delete process.env[key];
		clearProcessEnv();
		const mod = await import(new URL("../extensions/xiegent-guard/index.ts", import.meta.url).href);
		await mod.default(fakeGroupPi().api);
		for (let i = 0; i < NAMES.length; i++) assert.equal(process.env[NAMES[i]], VALUES[i], NAMES[i]);
	} finally {
		for (const key of Object.keys(process.env)) {
			if (/^(PI_TASK_|XIEGENT_)/.test(key)) delete process.env[key];
		}
		for (const [key, value] of saved) process.env[key] = value;
		clearProcessEnv();
	}
});

test("Scenario 5-2: existing values (including an empty string) are not overwritten", () => {
	const env = { GIT_EDITOR: "code --wait", GIT_PAGER: "" };
	const filled = applyNonInteractiveEnv(env);
	assert.deepEqual(filled, ["GIT_SEQUENCE_EDITOR", "GIT_TERMINAL_PROMPT"]);
	assert.equal(env.GIT_EDITOR, "code --wait");
	assert.equal(env.GIT_PAGER, "");
	assert.equal(env.GIT_SEQUENCE_EDITOR, "false");
	assert.equal(env.GIT_TERMINAL_PROMPT, "0");
});

test(
	"Scenario 5-2 (win32): a lower-case git_editor already in process.env wins",
	{ skip: process.platform !== "win32" && "win32 only: Windows environment names ignore case" },
	() => {
		clearProcessEnv();
		try {
			process.env.git_editor = "x";
			xiegentNoninteractive(fakePi().api);
			assert.equal(process.env.GIT_EDITOR, "x");
		} finally {
			delete process.env.git_editor;
			clearProcessEnv();
		}
	},
);

test("Scenario 5-3: XIEGENT_NONINTERACTIVE=off (any case, spaces trimmed) fills nothing; other values fill", () => {
	for (const off of ["off", " OFF "]) {
		const env = { XIEGENT_NONINTERACTIVE: off };
		xiegentNoninteractive(fakePi().api, { env });
		for (const name of NAMES) assert.equal(env[name], undefined, `${JSON.stringify(off)} must leave ${name} unset`);
	}
	for (const on of ["0", "false", ""]) {
		const env = { XIEGENT_NONINTERACTIVE: on };
		xiegentNoninteractive(fakePi().api, { env });
		for (let i = 0; i < NAMES.length; i++) assert.equal(env[NAMES[i]], VALUES[i], `${JSON.stringify(on)} must fill ${NAMES[i]}`);
	}
});

test("Scenario 5-4: a second factory run fills nothing, and childEnv inherits the four values", () => {
	// The factory returns void like every other sub (runGroup's SubFactory); only applyNonInteractiveEnv
	// returns the filled names. A repeated load is therefore shown by behaviour: a sentinel put in
	// GIT_PAGER between the two runs must survive the second, and a later apply fills nothing.
	clearProcessEnv();
	xiegentNoninteractive(fakePi().api);
	for (let i = 0; i < NAMES.length; i++) assert.equal(process.env[NAMES[i]], VALUES[i], NAMES[i]);

	const child = childEnv({ tmpDir: tmpDir("xg-"), spec: {}, depth: 0 });
	for (let i = 0; i < NAMES.length; i++) assert.equal(child[NAMES[i]], VALUES[i], `childEnv ${NAMES[i]}`);

	process.env.GIT_PAGER = "sentinel";
	xiegentNoninteractive(fakePi().api);
	assert.equal(process.env.GIT_PAGER, "sentinel", "the second run must not overwrite a value that appeared after the first");
	assert.equal(process.env.GIT_EDITOR, ":");
	assert.equal(process.env.GIT_SEQUENCE_EDITOR, "false");
	assert.equal(process.env.GIT_TERMINAL_PROMPT, "0");
	assert.deepEqual(applyNonInteractiveEnv(process.env), [], "nothing is left to fill after the two runs");
});

test(
	"Scenario 5-4: the SDK bash tool runs with GIT_EDITOR=: after the factory ran",
	{ skip: !hasGitBash() && "win32 without Git Bash: pi's bash tool has no shell to run" },
	async () => {
		clearProcessEnv();
		xiegentNoninteractive(fakePi().api);
		const tool = createBashTool(tmpDir("xg-nonint-bash-"));
		const result = await tool.execute("id", { command: 'printf %s "$GIT_EDITOR"' });
		const text = (result.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
		assert.equal(text, ":");
	},
);

test("Scenario 5-5: real git commit without -m does not open the editor", (t) => {
	const { root, home, repo, editor, env } = makeRepo("xg-nonint-55-");
	if (root.includes(" ")) {
		t.skip(`temp path contains a space: ${root}`);
		return;
	}
	fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
	gitOk(["add", "a.txt"], repo, env);

	// Control first: without GIT_EDITOR the fake editor from core.editor must run, or this test
	// proves nothing. The fake editor edits nothing, so the commit aborts and the index stays staged.
	const controlMarker = path.join(root, "control.marker");
	const controlEnv = { ...cleanGitEnv(home), FAKE_EDITOR_MARKER: controlMarker };
	const control = git(["-c", `core.editor=${editor}`, "commit"], repo, controlEnv);
	assert.equal(control.error, undefined, `control spawn error: ${control.error}`);
	assert.ok(
		fs.existsSync(controlMarker),
		`control: the fake editor did not run, so the experiment would prove nothing (status ${control.status})\nstderr: ${control.stderr}`,
	);

	clearProcessEnv();
	xiegentNoninteractive(fakePi().api);
	const experimentMarker = path.join(root, "experiment.marker");
	const experimentEnv = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", FAKE_EDITOR_MARKER: experimentMarker };
	const experiment = git(["-c", `core.editor=${editor}`, "commit"], repo, experimentEnv);
	assert.equal(experiment.error, undefined, `experiment did not finish in 10s or failed to spawn: ${experiment.error}`);
	assert.ok(!fs.existsSync(experimentMarker), "experiment: the editor ran even though GIT_EDITOR=: was set");
	assert.notEqual(experiment.status, 0, `experiment: expected a non-zero exit\nstdout: ${experiment.stdout}\nstderr: ${experiment.stderr}`);
	const head = git(["rev-parse", "HEAD"], repo, experimentEnv);
	assert.notEqual(head.status, 0, "experiment: a commit was created");
});

test("Scenario 5-6: real git rebase -i fails loudly instead of opening the todo list", (t) => {
	const { root, home, repo, editor, env } = makeRepo("xg-nonint-56-");
	if (root.includes(" ")) {
		t.skip(`temp path contains a space: ${root}`);
		return;
	}
	for (const [file, text] of [
		["a.txt", "one\n"],
		["b.txt", "two\n"],
	]) {
		fs.writeFileSync(path.join(repo, file), text);
		gitOk(["add", file], repo, env);
		gitOk(["commit", "-q", "-m", file], repo, env);
	}
	const args = ["-c", `core.editor=${editor}`, "-c", `sequence.editor=${editor}`, "rebase", "-i", "HEAD~1"];

	clearProcessEnv();
	xiegentNoninteractive(fakePi().api);
	const experimentMarker = path.join(root, "experiment.marker");
	const experimentEnv = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", FAKE_EDITOR_MARKER: experimentMarker };
	const headBefore = gitOk(["rev-parse", "HEAD"], repo, experimentEnv);
	const experiment = git(args, repo, experimentEnv);
	t.diagnostic(`Scenario 5-6 experiment stderr:\n${experiment.stderr}`);
	assert.equal(experiment.error, undefined, `experiment did not finish in 10s or failed to spawn: ${experiment.error}`);
	assert.notEqual(experiment.status, 0, `experiment: rebase -i should fail\nstdout: ${experiment.stdout}\nstderr: ${experiment.stderr}`);
	assert.equal(gitOk(["rev-parse", "HEAD"], repo, experimentEnv), headBefore, "experiment: HEAD moved");
	const rebaseMerge = gitOk(["rev-parse", "--git-path", "rebase-merge"], repo, experimentEnv);
	const rebaseMergeAbs = path.isAbsolute(rebaseMerge) ? rebaseMerge : path.join(repo, rebaseMerge);
	assert.ok(!fs.existsSync(rebaseMergeAbs), `experiment: ${rebaseMergeAbs} exists, so a rebase started`);
	assert.ok(!fs.existsSync(experimentMarker), "experiment: the fake editor ran even though GIT_SEQUENCE_EDITOR=false");

	// Control: with ":" as the sequence editor the same command succeeds quietly with HEAD unchanged.
	const controlEnv = { ...experimentEnv, GIT_SEQUENCE_EDITOR: ":", FAKE_EDITOR_MARKER: path.join(root, "control.marker") };
	const control = git(args, repo, controlEnv);
	t.diagnostic(`Scenario 5-6 control stderr:\n${control.stderr}`);
	assert.equal(control.error, undefined, `control spawn error: ${control.error}`);
	assert.equal(control.status, 0, `control: rebase -i with GIT_SEQUENCE_EDITOR=: should succeed\nstdout: ${control.stdout}\nstderr: ${control.stderr}`);
	assert.equal(gitOk(["rev-parse", "HEAD"], repo, controlEnv), headBefore, "control: HEAD moved");
});

test("Scenario 5-7: real git credential prompt is blocked by GIT_TERMINAL_PROMPT=0", async (t) => {
	const home = tmpDir("xg-nonint-57-");
	const server = http.createServer((_req, res) => {
		res.writeHead(401, { "WWW-Authenticate": 'Basic realm="x"' });
		res.end("unauthorized\n");
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	try {
		const address = server.address();
		assert.ok(address !== null && typeof address === "object", "server has no address");
		const env = { ...cleanGitEnv(home) };
		xiegentNoninteractive(fakePi().api, { env });
		assert.equal(env.GIT_TERMINAL_PROMPT, "0");
		const r = await gitAsync(["-c", "credential.helper=", "ls-remote", `http://127.0.0.1:${address.port}/r.git`], home, env);
		t.diagnostic(`Scenario 5-7 stderr:\n${r.stderr}`);
		assert.equal(r.error, undefined, `ls-remote did not finish in 10s or failed to spawn: ${r.error}`);
		assert.notEqual(r.status, 0, `ls-remote should fail\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
		assert.ok(r.stderr.includes("terminal prompts disabled"), `stderr lacks "terminal prompts disabled":\n${r.stderr}`);
	} finally {
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
	}
});
