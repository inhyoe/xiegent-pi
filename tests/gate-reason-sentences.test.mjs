// The clarify gate and retro gate bash block names the rejected part, like the
// plan gate does: every gate that blocks bash through the read-only check
// appends readOnlyBlockSentence, and `git branch -vv` (a pure listing with
// upstream info) is read-only. Tested through the real extension factories on a
// fake pi (pattern: tests/bg-guard-parity-gates.test.mjs) plus readOnlyVerdict
// and readOnlyBlockSentence. The expected sentences below are literals from the
// GATE_CHECK_TEXT table, never produced by calling readOnlyBlockSentence.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(HERE, "..", "extensions");
const load = (rel) => import(pathToFileURL(path.join(EXT, rel)).href);

const gateModule = await load("xiegent-guard/gate/gate.ts");
const gateIndex = await load("xiegent-guard/gate/index.ts");
const clarifyIndex = await load("xiegent-ux/clarify/index.ts");
const retroIndex = await load("xiegent-memory/retro/index.ts");
const clarifyGate = await load("xiegent-ux/clarify/gate.ts");
const retroGate = await load("xiegent-memory/retro/retro.ts");

const { readOnlyVerdict, readOnlyBlockSentence, isReadOnlyBash } = gateModule;
const CWD = path.resolve("/repo");

const GIT_LIST_FORM_SENTENCE =
	" Gate check: git branch, tag, remote, or worktree outside its list form. Instead: use -a, -r, -v, --list PATTERN, --show-current, --contains COMMIT, or worktree list (git branch also takes -vv); a change needs the gate step first.";
const NON_STATIC_SENTENCE =
	" Gate check: a $, backtick, glob, brace (such as {}), or ~ in an argument of a command whose options can write or run code. Instead: write the argument as a literal value; quotes help only for glob and brace characters.";
const NO_PLAN_HEAD =
	"Call parallel_plan first: list the parts of this work, the role and files of each, and which can run at the same time. Read-only analysis needs no plan: use read/grep/find, or ctx_execute (language javascript) when available; a heredoc piped into node or python, or a redirect into a file, counts as a change.";

const ENV_KEYS = [
	"PI_TASK_DEPTH",
	"XIEGENT_PARALLEL_GATE",
	"XIEGENT_CLARIFY",
	"XIEGENT_CLARIFY_GATE",
	"XIEGENT_RETRO",
	"XIEGENT_READS",
	"XIEGENT_BASH_WRITE_GUARD",
	"XIEGENT_EDIT_HINT",
	"XIEGENT_LONGCALL",
];

/** Runs `fn` with the guard switches cleared, then restores them. */
async function cleanEnv(fn) {
	const saved = {};
	for (const k of ENV_KEYS) {
		saved[k] = process.env[k];
		delete process.env[k];
	}
	try {
		return await fn();
	} finally {
		for (const k of ENV_KEYS) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}
}

/** A fake pi that records handlers by event name. */
function fakePi() {
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerTool: () => {},
		registerCommand: () => {},
		sendUserMessage: () => {},
	};
	return { pi, handlers };
}

// The explicit (marker) request leaves the verdict pending; the plain auto-injection no longer does.
async function wireClarify() {
	const { pi, handlers } = fakePi();
	clarifyIndex.default(pi);
	const toolCall = handlers.tool_call?.[0];
	assert.equal(typeof toolCall, "function", "the clarify gate must wire a tool_call handler");
	for (const handler of handlers.before_agent_start) await handler({ prompt: `${clarifyIndex.CLARIFY_MARKER}\nsrc/settings.ts 렌더링 지연을 2초 줄여줘`, messageType: "user" }, { cwd: CWD });
	let n = 0;
	return { call: (toolName, input) => toolCall({ toolName, input, toolCallId: `c${++n}` }, { cwd: CWD }) };
}

async function wireRetro() {
	const { pi, handlers } = fakePi();
	retroIndex.default(pi);
	const toolCall = handlers.tool_call?.[0];
	assert.equal(typeof toolCall, "function", "the retro gate must wire a tool_call handler");
	await handlers.before_agent_start[0]({ prompt: "Action 거의다 실패했는데?", messageType: "user" }, { cwd: CWD });
	let n = 0;
	return { call: (toolName, input) => toolCall({ toolName, input, toolCallId: `c${++n}` }, { cwd: CWD }) };
}

// --- R1: `git branch -vv` is read-only, nothing else widens ---

test("R1: git branch accepts -vv in any order, tag/remote/worktree do not", () => {
	for (const command of [
		"git branch -vv",
		"git branch -vv -a",
		"git branch -a -vv",
		"git -C C:/Users/alice/Documents/Github/pi-stereo-view branch -vv",
		"cd C:/Users/alice/Documents/Github/pi-stereo-view && git branch -vv && git status --short | head -10 && git remote -v && git log --oneline -6 --all --graph | head -20",
	]) {
		assert.deepEqual(readOnlyVerdict(command), { readOnly: true }, command);
	}
	for (const command of [
		"git branch -vvv",
		"git branch --vv",
		"git tag -vv",
		"git remote -vv",
		"git worktree -vv",
	]) {
		assert.deepEqual(readOnlyVerdict(command), { readOnly: false, reason: "git-list-form" }, command);
	}
});

// --- R2: every git list-only rejection records "git-list-form" ---

test("R2: git list-only rejections carry git-list-form, and -vv never widens to a change", () => {
	const cases = [
		["git branch -vv newname", "git-list-form"],
		["git branch -vv -m a b", "git-list-form"],
		["git branch -vv -D main", "git-list-form"],
		["git branch -vv --set-upstream-to=origin/x", "git-list-form"],
		["git branch -m x", "git-list-form"],
		["git branch -m '<x>&y'", "git-list-form"],
		["git branch -vvv", "git-list-form"],
		["git branch --vv", "git-list-form"],
		["git tag -vv", "git-list-form"],
		["git remote -vv", "git-list-form"],
		["git worktree -vv", "git-list-form"],
		// The globals path is unchanged and records its own code first.
		["git -c core.pager=x branch -vv", "tool-subcommand"],
	];
	for (const [command, reason] of cases) {
		assert.deepEqual(readOnlyVerdict(command), { readOnly: false, reason }, command);
	}
});

// --- R2: git config keeps its own code ---

test("R2: git config rejects record the config code, not git-list-form", () => {
	// git config is judged by its own read forms as well as the list-only pass, so
	// the list-only rejection inside it must not record a reason.
	for (const command of ["git config user.name Alice", "git config --unset core.x", "git config --get"]) {
		assert.deepEqual(readOnlyVerdict(command), { readOnly: false, reason: "tool-subcommand" }, command);
	}
	// A passing git config read must not poison the reason of a later rejection.
	assert.deepEqual(readOnlyVerdict("git config --global user.name && echo hi > out.txt"), {
		readOnly: false,
		reason: "output-redirection",
	});
	assert.deepEqual(readOnlyVerdict("git config core.hooksPath && rm -rf /tmp/x"), {
		readOnly: false,
		reason: "not-listed",
	});
	assert.deepEqual(readOnlyVerdict("echo $(git config user.name) > out.txt"), {
		readOnly: false,
		reason: "output-redirection",
	});
	assert.deepEqual(readOnlyVerdict("git config --global user.name"), { readOnly: true });
});

// --- R4: readOnlyBlockSentence ---

test("R4: readOnlyBlockSentence is empty for non-strings, read-only commands, and sentence-less codes", () => {
	assert.equal(readOnlyBlockSentence("ls"), "");
	assert.equal(readOnlyBlockSentence(42), "");
	assert.equal(readOnlyBlockSentence(undefined), "");
	assert.equal(readOnlyBlockSentence(""), "");
	assert.equal(readOnlyBlockSentence("rm a.txt"), "");
	assert.equal(readOnlyBlockSentence("git branch -m x"), GIT_LIST_FORM_SENTENCE);
	// The dangling-option rejection point takes the same code.
	assert.equal(readOnlyBlockSentence("git branch --contains"), GIT_LIST_FORM_SENTENCE);
	assert.equal(
		readOnlyBlockSentence("git rev-parse --abbrev-ref --symbolic-full-name @{u}"),
		NON_STATIC_SENTENCE,
	);
});

test("R6: the sentence never echoes the command text", () => {
	const sentence = readOnlyBlockSentence("git branch -m '<x>&y'");
	assert.equal(sentence, GIT_LIST_FORM_SENTENCE);
	assert.ok(!sentence.includes("<x>"), sentence);
	assert.ok(!sentence.includes("&y"), sentence);
});

// --- R5: the clarify gate names the rejected part while pending ---

test("R5: clarify gate passes git branch -vv and names git-list-form on git branch -m x", async () => {
	await cleanEnv(async () => {
		const g = await wireClarify();
		assert.equal(g.call("bash", { command: "git branch -vv" }), undefined, "git branch -vv must pass while pending");
		const blocked = g.call("bash", { command: "git branch -m x" });
		assert.equal(blocked?.reason, clarifyGate.BLOCK_REASON + GIT_LIST_FORM_SENTENCE);
		const atu = g.call("bash", { command: "git rev-parse --abbrev-ref --symbolic-full-name @{u}" });
		assert.equal(atu?.reason, clarifyGate.BLOCK_REASON + NON_STATIC_SENTENCE);
	});
});

test("R5: clarify gate bash block keeps the bare reason for a sentence-less code and a non-string command", async () => {
	await cleanEnv(async () => {
		const g = await wireClarify();
		assert.equal(g.call("bash", { command: "rm -rf /tmp/x" })?.reason, clarifyGate.BLOCK_REASON);
		// Unchanged behavior: a bash call without a string command is not blocked here.
		assert.equal(g.call("bash", {}), undefined);
	});
});

// --- R5: the retro gate names the rejected part while pending ---

test("R5: retro gate passes git branch -vv and names git-list-form on git branch -m x", async () => {
	await cleanEnv(async () => {
		const g = await wireRetro();
		assert.equal(g.call("bash", { command: "git branch -vv" }), undefined, "git branch -vv must pass while a retro is pending");
		const blocked = g.call("bash", { command: "git branch -m x" });
		assert.equal(blocked?.block, true);
		assert.equal(blocked.reason, retroGate.BLOCK_REASON + GIT_LIST_FORM_SENTENCE);
		const atu = g.call("bash", { command: "git rev-parse --abbrev-ref --symbolic-full-name @{u}" });
		assert.equal(atu?.reason, retroGate.BLOCK_REASON + NON_STATIC_SENTENCE);
	});
});

test("R5: retro gate bash block keeps the bare reason for a sentence-less code and a non-string command", async () => {
	await cleanEnv(async () => {
		const g = await wireRetro();
		assert.equal(g.call("bash", { command: "rm -rf /tmp/x" })?.reason, retroGate.BLOCK_REASON);
		assert.equal(g.call("bash", {})?.reason, retroGate.BLOCK_REASON);
	});
});

test("R5: neither gate sentence-appends for git config, which is not a list-only command", async () => {
	await cleanEnv(async () => {
		const c = await wireClarify();
		assert.equal(c.call("bash", { command: "git config user.name Alice" })?.reason, clarifyGate.BLOCK_REASON);
		const r = await wireRetro();
		assert.equal(r.call("bash", { command: "git config user.name Alice" })?.reason, retroGate.BLOCK_REASON);
	});
});

// --- the plan gate keeps its sentence and adds the git-list-form one ---

test("plan gate: git branch -m x with no plan appends the git-list-form sentence", async () => {
	await cleanEnv(async () => {
		const { pi, handlers } = fakePi();
		gateIndex.default(pi);
		const toolCall = handlers.tool_call[0];
		const v = toolCall({ toolName: "bash", input: { command: "git branch -m x" }, toolCallId: "c1" }, { cwd: CWD });
		assert.equal(v?.reason, "[parallel-gate] " + NO_PLAN_HEAD + GIT_LIST_FORM_SENTENCE);
	});
});

// --- the allowlist does not leak into isReadOnlyBash's other callers ---

test("git branch -vv stays read-only through isReadOnlyBash", () => {
	assert.equal(isReadOnlyBash("git branch -vv"), true);
	assert.equal(isReadOnlyBash("git tag -vv"), false);
});
