// Tests for docs/specs/2026-11-12-child-prompt-scope-design.md Requirement R5:
// in a child process (task depth > 0) delegated text and the slash commands
// must not change the guardrails state (readOnly, pendingNotice,
// allowLiveEdit, skipVerifyOnce), while the lead keeps the phrases and
// commands and the child's other guards (here: live checkout) still block.
// Driven through wireGuardrails with an explicit state (opts.child, never the
// environment — R5.8 is the one real-entry-point case), so removing either
// child branch in index.ts fails these tests behaviorally.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "gate.ts");
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "index.ts");

const gate = await import(pathToFileURL(GATE_PATH).href);
const indexModule = await import(pathToFileURL(INDEX_PATH).href);

const slash = (p) => p.replace(/\\/g, "/");
const PLAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "guardrails-child-plain-"));

const TOGGLE_COMMANDS = ["readonly", "allow-live-edit", "skip-verify-once"];

function git(dir, ...args) {
	return execFileSync("git", args, {
		cwd: dir,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Guardrails Test",
			GIT_AUTHOR_EMAIL: "guardrails@example.com",
			GIT_COMMITTER_NAME: "Guardrails Test",
			GIT_COMMITTER_EMAIL: "guardrails@example.com",
		},
	}).trim();
}

/** A temp git repo initialised as a main worktree with one commit. */
function makeRepo(t, files) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guardrails-child-repo-"));
	t.after(() => {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// Temp cleanup is best-effort.
		}
	});
	git(dir, "init", "-b", "main");
	for (const [rel, content] of Object.entries(files)) {
		const abs = path.join(dir, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content, "utf8");
	}
	git(dir, "add", "-A");
	git(dir, "commit", "-m", "initial");
	return dir;
}

/** Wires wireGuardrails on a fake pi over a state we can read. */
function harness(opts = {}) {
	const handlers = {};
	const commands = {};
	const state = gate.emptyGuardrailsState();
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: (name, spec) => {
			commands[name] = spec;
		},
	};
	indexModule.wireGuardrails(pi, state, { liveRoot: PLAIN_DIR, ...opts });
	const commandNames = () => Object.keys(commands);
	return {
		state,
		handlers,
		commands,
		commandNames,
		input: (text, source = "rpc") => handlers.input[0]({ type: "input", text, source }, {}),
		before: (prompt = "next request", cwd = PLAIN_DIR) =>
			handlers.before_agent_start[0]({ type: "before_agent_start", messageType: "user", prompt }, { cwd }),
		call: (toolName, input, cwd = PLAIN_DIR) =>
			handlers.tool_call[0]({ toolName, input, toolCallId: "c1" }, { cwd }),
	};
}

/** The four state values the spec names, unchanged from emptyGuardrailsState(). */
function assertStateUntouched(state, label) {
	assert.equal(state.readOnly, false, `${label}: readOnly`);
	assert.ok(
		state.pendingNotice === undefined || state.pendingNotice === "",
		`${label}: pendingNotice must stay empty, got ${JSON.stringify(state.pendingNotice)}`,
	);
	assert.equal(state.allowLiveEdit, false, `${label}: allowLiveEdit`);
	assert.equal(state.skipVerifyOnce, false, `${label}: skipVerifyOnce`);
}

// Scenario R5.1: an English ON phrase from an RPC instruction.
test("R5.1 child: an English ON phrase does not turn read-only mode on", () => {
	const h = harness({ child: true });
	const INPUT = "Check this in read-only mode and report";

	assert.deepEqual(h.input(INPUT, "rpc"), { action: "continue" }, "the input handler only continues");
	assertStateUntouched(h.state, "after the ON input");
	assert.equal(h.before(INPUT), undefined, "no read-only notice in the next turn");
	assert.equal(
		h.call("edit", { path: path.join(PLAIN_DIR, "src", "x.ts") }),
		undefined,
		"an edit inside the working folder is not blocked for the RO reason",
	);
});

// Scenario R5.2: the phrases sit inside a fenced block of a Korean instruction.
test("R5.2 child: phrases inside a fenced block of a Korean instruction are not read", () => {
	const h = harness({ child: true });
	const INPUT = "다음을 조사해라\n```\n읽기 전용으로 열 것\n```\nread모드 관련 코드를 고쳐라";

	assert.deepEqual(h.input(INPUT, "rpc"), { action: "continue" }, "the input handler only continues");
	assertStateUntouched(h.state, "after the multi-line ON input");
	assert.equal(h.before(INPUT), undefined, "no read-only notice in the next turn");
	assert.equal(
		h.call("edit", { path: path.join(PLAIN_DIR, "src", "x.ts") }),
		undefined,
		"an edit inside the working folder is not blocked for the RO reason",
	);
});

// Scenario R5.3: the OFF phrase keeps every state value at its initial value.
test("R5.3 child: the OFF phrase leaves all four state values at their initial values", () => {
	const h = harness({ child: true });

	assert.deepEqual(h.input("수정해도 돼", "rpc"), { action: "continue" }, "the input handler only continues");
	assertStateUntouched(h.state, "after the OFF input");
	assert.equal(h.before("수정해도 돼"), undefined, "no notice either way");
});

// Scenario R5.4: extension-sourced input (the telegram prefix path) is not read.
test("R5.4 child: extension-sourced telegram input does not change the state", () => {
	const h = harness({ child: true });

	assert.deepEqual(h.input("[telegram] read모드", "extension"), { action: "continue" }, "the input handler only continues");
	assertStateUntouched(h.state, "after the extension input");
	assert.equal(h.before("[telegram] read모드"), undefined, "no notice in the next turn");
});

// Scenario R5.5: the three toggles are registered for the lead only.
test("R5.5 the three toggle commands are not registered in a child, all three in the lead", () => {
	const child = harness({ child: true });
	assert.deepEqual(
		child.commandNames().filter((name) => TOGGLE_COMMANDS.includes(name)),
		[],
		"a child registers none of readonly, allow-live-edit, skip-verify-once",
	);

	const lead = harness({ child: false });
	assert.deepEqual(
		lead.commandNames().filter((name) => TOGGLE_COMMANDS.includes(name)).sort(),
		[...TOGGLE_COMMANDS].sort(),
		"the lead registers all three",
	);
});

// Scenario R5.6: a follow-up message walks the same early return.
test("R5.6 child: a second ON-phrase input leaves the state unchanged again", () => {
	const h = harness({ child: true });
	const INPUT = "Check this in read-only mode and report";

	assert.deepEqual(h.input(INPUT, "rpc"), { action: "continue" }, "first instruction");
	assertStateUntouched(h.state, "after the first input");

	assert.deepEqual(h.input(INPUT, "rpc"), { action: "continue" }, "follow-up message");
	assertStateUntouched(h.state, "after the follow-up input");
	assert.equal(h.before("next request"), undefined, "no notice in the next turn");
});

// Scenario R5.7: the child's other guards still block (regression).
test("R5.7 child: the live checkout guard still blocks an edit inside the live root", () => {
	const main = fs.realpathSync(makeRepo(test, { "extensions/demo/index.ts": "export const x = 1;\n" }));
	const h = harness({ child: true, liveRoot: main });

	const target = path.join(main, "extensions", "demo", "index.ts");
	assert.equal(slash(fs.realpathSync(target)), slash(target), "the target is compared through its real path");

	const blocked = h.call("edit", { path: target }, main);
	assert.ok(blocked?.block === true, `must be blocked, got ${JSON.stringify(blocked)}`);
	assert.match(String(blocked.reason), /git worktree add/, "the live checkout reason");
	assert.doesNotMatch(String(blocked.reason), /Read-only mode/, "not the read-only reason");
	assertStateUntouched(h.state, "after the blocked edit");
});

// Scenario R5.8: the real entry point reads the child flag from the environment.
test("R5.8 real entry point: PI_TASK_DEPTH=1 wires the child behaviour and restores the variable", () => {
	const previous = process.env.PI_TASK_DEPTH;
	const handlers = {};
	const commands = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: (name, spec) => {
			commands[name] = spec;
		},
	};
	try {
		process.env.PI_TASK_DEPTH = "1";
		indexModule.default(pi);

		assert.deepEqual(handlers.input[0]({ type: "input", text: "read-only mode", source: "rpc" }, {}), {
			action: "continue",
		});
		assert.equal(
			handlers.before_agent_start[0]({ type: "before_agent_start", messageType: "user", prompt: "read-only mode" }, { cwd: PLAIN_DIR }),
			undefined,
			"no read-only notice from the child entry point",
		);
		assert.deepEqual(
			Object.keys(commands).filter((name) => TOGGLE_COMMANDS.includes(name)),
			[],
			"the child entry point registers none of the three toggles",
		);
	} finally {
		if (previous === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = previous;
	}
});

// Scenario R5.9: the lead keeps the phrases, the notice and the RO block.
test("R5.9 lead: the ON phrase turns read-only mode on, the OFF phrase releases it", () => {
	const h = harness({ child: false });

	assert.deepEqual(h.input("read모드로 해", "interactive"), { action: "continue" }, "the input handler only continues");
	assert.equal(h.state.readOnly, true, "the ON phrase reaches the lead state");

	const notice = h.before("next request");
	assert.match(String(notice?.message?.content), /Read-only mode is ON/, "the RO notice lands in the next turn");

	const blocked = h.call("edit", { path: path.join(PLAIN_DIR, "src", "x.ts") });
	assert.ok(blocked?.block === true, `the edit must be blocked, got ${JSON.stringify(blocked)}`);
	assert.match(String(blocked.reason), /Read-only mode is on/, "the RO reason");

	h.input("수정해도 돼", "interactive");
	assert.equal(h.state.readOnly, false, "the OFF phrase releases the lead state");
	assert.equal(h.call("edit", { path: path.join(PLAIN_DIR, "src", "x.ts") }), undefined, "the edit is allowed again");
});
