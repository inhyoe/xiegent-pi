// bg_run guard parity for guardrails: a bg_run call must be judged exactly
// like the bash call it amounts to (its command, in bg_run's cwd). The
// design is docs/specs/2026-11-08-bg-run-guard-parity-design.md; the
// extension factory is driven on a fake pi with real temp git repos, so
// removing the asShellToolCall normalization in the tool_call handler fails
// these tests behaviorally.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

delete process.env.PI_TASK_DEPTH; // these tests wire guardrails as the lead session

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "index.ts");

const indexModule = await import(pathToFileURL(INDEX_PATH).href);

const slash = (p) => p.replace(/\\/g, "/");
const REAL_TMP = fs.realpathSync(os.tmpdir());
// A plain directory outside any repo, the ctx cwd by default.
const PLAIN_DIR = fs.realpathSync(fs.mkdtempSync(path.join(REAL_TMP, "bg-parity-plain-")));

function git(dir, ...args) {
	return execFileSync("git", args, {
		cwd: dir,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "bg parity test",
			GIT_AUTHOR_EMAIL: "bg-parity@example.com",
			GIT_COMMITTER_NAME: "bg parity test",
			GIT_COMMITTER_EMAIL: "bg-parity@example.com",
		},
	}).trim();
}

function writeFiles(dir, files) {
	for (const [rel, content] of Object.entries(files)) {
		const abs = path.join(dir, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content, "utf8");
	}
}

function commitAll(dir, message) {
	git(dir, "add", "-A");
	git(dir, "commit", "-m", message);
}

/** A fresh git repo in a temp dir with one commit holding the given files. */
function makeRepo(t, files) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bg-parity-repo-"));
	t.after(() => {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// Temp cleanup is best-effort.
		}
	});
	git(dir, "init", "-b", "main");
	writeFiles(dir, files);
	commitAll(dir, "initial");
	return fs.realpathSync(dir);
}

/** A temp directory that is not a git repo (ctx cwd outside a guarded one). */
function makePlainDir(t, prefix) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(REAL_TMP, prefix)));
	t.after(() => {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort.
		}
	});
	return dir;
}

/** Wires the guardrails factory on a fake pi and exposes small drivers. */
function harness(opts = { liveRoot: PLAIN_DIR }) {
	const handlers = {};
	const commands = {};
	const notices = [];
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: (name, spec) => {
			commands[name] = spec;
		},
	};
	indexModule.guardrailsExtension(opts)(pi);
	const call = (toolName, input, cwd = PLAIN_DIR) => {
		assert.ok(Array.isArray(handlers.tool_call), "tool_call must be wired");
		return handlers.tool_call[0]({ toolName, input, toolCallId: "c1" }, { cwd });
	};
	return {
		handlers,
		commands,
		notices,
		call,
		bash: (command, cwd) => call("bash", { command }, cwd),
		bgRun: (input, cwd) => call("bg_run", { label: "t", ...input }, cwd),
		result: (toolName, input, cwd = PLAIN_DIR) => {
			assert.ok(Array.isArray(handlers.tool_result), "tool_result must be wired");
			return handlers.tool_result[0](
				{ toolName, toolCallId: "c1", input, isError: false, details: { exitCode: 0 }, content: [{ type: "text", text: "ok" }] },
				{ cwd },
			);
		},
		input: (text, source = "interactive") => handlers.input[0]({ type: "input", text, source }, {}),
		before: (prompt, cwd = PLAIN_DIR) =>
			handlers.before_agent_start[0]({ type: "before_agent_start", messageType: "user", prompt }, { cwd }),
		command: async (name, args = "", cwd = PLAIN_DIR) => {
			assert.ok(commands[name], `/${name} must be registered`);
			await commands[name].handler(args, { cwd, ui: { notify: (text) => notices.push(text) } });
		},
	};
}

function assertBlocked(result, pattern, label) {
	assert.ok(result?.block === true, `${label}: must be blocked, got ${JSON.stringify(result)}`);
	assert.match(String(result.reason), pattern, `${label}: reason`);
}

function assertAllowed(result, label) {
	assert.equal(result, undefined, `${label}: must be allowed, got ${JSON.stringify(result)}`);
}

/** Turns read-only mode on the way the user does (prompt phrase), without touching env. */
function turnReadOnlyOn(h) {
	h.input("무조건 read모드로 해");
	const notice = h.before("무조건 read모드로 해");
	assert.match(String(notice?.message?.content), /Read-only mode is ON/, "read-only mode must be on");
}

// Spec Requirement 1 (docs/specs/2026-11-08-bg-run-guard-parity-design.md): every command, both tools.
const PARITY_COMMANDS = [
	"git push --force origin main",
	"git commit --amend -m x",
	"echo x > a.ts",
	"rm -rf build",
	"ls -la",
	"git status",
	"npm test",
	"bash -c 'git push -f origin main'",
];

test("bg_run with guardrails in its default state: verdicts match bash for every command", () => {
	const h = harness();
	for (const command of PARITY_COMMANDS) {
		assert.deepEqual(h.bgRun({ command }), h.bash(command), `${command}: bg_run must be judged exactly like bash`);
	}
});

test("bg_run in read-only mode: the mutation is blocked, reads pass, verdicts match bash", () => {
	const h = harness();
	turnReadOnlyOn(h);

	assertBlocked(h.bgRun({ command: "echo x > a.txt" }), /Read-only mode is on/, "bg_run redirect write");
	assertAllowed(h.bgRun({ command: "git log -1" }), "bg_run git log");

	// Same state, same commands: the two tools must not disagree.
	// Spec Requirement 1: the full command table.
	for (const command of PARITY_COMMANDS) {
		const viaBg = h.bgRun({ command });
		const viaBash = h.bash(command);
		assert.deepEqual(viaBg, viaBash, `${command}: bg_run must be judged exactly like bash`);
	}
	assertBlocked(h.bgRun({ command: "echo x > a.ts" }), /Read-only mode is on/, "bg_run .ts redirect");
	assertBlocked(h.bgRun({ command: "rm -rf build" }), /Read-only mode is on/, "bg_run rm -rf");
	assertAllowed(h.bgRun({ command: "ls -la" }), "bg_run ls -la");
	assertAllowed(h.bgRun({ command: "git status" }), "bg_run git status");
});

test("bg_run in read-only mode: /readonly on is honoured too (the command path)", async () => {
	const h = harness();
	await h.command("readonly", "on");
	h.before("뭐든 다음 요청");

	assertBlocked(h.bgRun({ command: "echo x > a.txt" }), /Read-only mode is on/, "bg_run write after /readonly on");
	assertAllowed(h.bgRun({ command: "git log -1" }), "bg_run read after /readonly on");
	assert.deepEqual(h.bgRun({ command: "rm -rf build" }), h.bash("rm -rf build"), "rm -rf parity");
});

test("bg_run live checkout: its own cwd decides, not ctx.cwd", (t) => {
	const main = makeRepo(t, {
		"package.json": JSON.stringify({ name: "xiegent", version: "0.0.0" }),
		"extensions/demo/index.ts": "export const x = 1;\n",
	});
	const elsewhere = makePlainDir(t, "bg-parity-elsewhere-");
	fs.writeFileSync(path.join(elsewhere, "src.txt"), "v1\n", "utf8");

	const h = harness({ liveRoot: main });

	assertBlocked(
		h.bgRun({ command: "echo x > f.txt", cwd: main }, elsewhere),
		/git worktree add/,
		"bg_run writing in its cwd inside the live root, ctx cwd outside",
	);
	// The bash call it amounts to is blocked identically.
	assert.deepEqual(h.bgRun({ command: "echo x > f.txt", cwd: main }, elsewhere), h.bash("echo x > f.txt", main));

	// Same command, bg_run cwd outside the live root: no live-checkout block.
	const outside = h.bgRun({ command: "echo x > f.txt", cwd: elsewhere }, elsewhere);
	assert.ok(
		!String(outside?.reason ?? "").match(/git worktree add/),
		`cwd outside the live root must not hit the live guard, got ${JSON.stringify(outside)}`,
	);
	assert.deepEqual(outside, h.bash("echo x > f.txt", elsewhere), "outside-root parity with bash");

	// An absolute target into the live root is still caught from an outside cwd.
	assertBlocked(
		h.bgRun({ command: `echo x > "${slash(main)}/extensions/demo/index.ts"`, cwd: elsewhere }, elsewhere),
		/git worktree add/,
		"bg_run redirect naming the live root from outside",
	);
});

test("bg_run git dir write: blocked like the bash case, judged in bg_run's cwd", (t) => {
	const repo = makeRepo(t, {
		"package.json": JSON.stringify({ name: "app", scripts: { typecheck: "tsc --noEmit" } }),
		"src.txt": "v1\n",
	});
	const elsewhere = makePlainDir(t, "bg-parity-gitdir-");
	const h = harness();

	assertBlocked(
		h.bgRun({ command: "echo x > .git/xiegent-verify.json", cwd: repo }, elsewhere),
		/git directory|xiegent-verify\.json/,
		"bg_run relative write into the git dir of its own cwd",
	);
	const viaBash = h.bash("echo x > .git/xiegent-verify.json", repo);
	assertBlocked(viaBash, /git directory|xiegent-verify\.json/, "the bash equivalent");
	assert.deepEqual(
		h.bgRun({ command: "echo x > .git/xiegent-verify.json", cwd: repo }, elsewhere),
		viaBash,
		"bg_run must be judged exactly like bash",
	);

	// The same relative write from an outside cwd is not that repo's git dir.
	assertAllowed(
		h.bgRun({ command: "echo x > ordinary.txt", cwd: elsewhere }, elsewhere),
		"bg_run ordinary write outside any git dir",
	);
});

test("bg_run pre-push: blocked until verification; a bg_run tool_result records nothing", (t) => {
	const repo = makeRepo(t, {
		"package.json": JSON.stringify({ name: "app", scripts: { typecheck: "tsc --noEmit" } }),
		"src.txt": "v1\n",
	});
	const elsewhere = makePlainDir(t, "bg-parity-prepush-");
	const gitDir = git(repo, "rev-parse", "--absolute-git-dir");
	const recordFile = path.join(gitDir, "xiegent-verify.json");
	const h = harness();

	assertBlocked(
		h.bgRun({ command: "git push", cwd: repo }, elsewhere),
		/npm run typecheck/,
		"bg_run push in its cwd, ctx cwd elsewhere",
	);
	assert.deepEqual(h.bgRun({ command: "git push", cwd: repo }, elsewhere), h.bash("git push", repo), "push parity with bash");

	// bg_run's tool_result means "started", not "exited 0": no record.
	h.result("bg_run", { command: "npm run typecheck", label: "t", cwd: repo }, elsewhere);
	assert.equal(fs.existsSync(recordFile), false, "a bg_run tool_result must not write a verify record");
	assertBlocked(h.bash("git push", repo), /npm run typecheck/, "push still blocked after a bg_run result");
	assertBlocked(h.bgRun({ command: "git push", cwd: repo }, elsewhere), /npm run typecheck/, "bg_run push still blocked too");

	// Control: the equivalent bash tool_result does record (the existing path).
	h.result("bash", { command: "npm run typecheck" }, repo);
	assert.equal(fs.existsSync(recordFile), true, "a successful bash verify run records");
	assertAllowed(h.bash("git push", repo), "push passes after the bash verify record");
	assertAllowed(h.bgRun({ command: "git push", cwd: repo }, elsewhere), "bg_run push passes after the same record");
});
