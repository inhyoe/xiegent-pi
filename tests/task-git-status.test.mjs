// Working-tree block in implementer completion notifications: extensions/xiegent-task/task-registry.ts
// driven with a fake git runner injected as a hook (no real repository), plus one end-to-end case
// through the real extension factory in a real temp repo proving index.ts wires a real runner.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { emptyUsage } from "../extensions/xiegent-task/child-run.ts";
import { createTaskRegistry } from "../extensions/xiegent-task/task-registry.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

const LABEL = "Working tree at completion (may include other workers' changes):";
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fake 500 ms flush timer: fire() runs everything queued. */
function fakeTimers() {
	let due = [];
	return {
		setTimer: (fn) => (due.push(fn), due.length),
		clearTimer: () => {},
		fire: () => {
			const fns = due;
			due = [];
			for (const fn of fns) fn();
		},
	};
}

function harness(extraHooks = {}) {
	const sent = [];
	const timers = fakeTimers();
	const reg = createTaskRegistry({
		send: (m) => sent.push(m),
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		...extraHooks,
	});
	return { reg, sent, timers };
}

/** Registers one running task (the parts index.ts startBackground builds) and returns it. */
function start(h, label = "work", target = "agent:backend", cwd = "/work/item") {
	let finish;
	const done = new Promise((r) => (finish = r));
	const state = { label, prompt: "p", cwd, target, status: "running", output: "", error: undefined, items: [], usage: emptyUsage(), failures: 0, startedAt: undefined, endedAt: undefined, lastEventAt: undefined };
	return h.reg.register({ state, controller: new AbortController(), done, finish });
}

/** Waits (real time, so an async git runner/timeout can run) until `count` messages were sent. */
async function flushUntil(h, count, ms = 5000) {
	for (const end = Date.now() + ms; h.sent.length < count; ) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${count} sent message(s), got ${h.sent.length}`);
		await tick();
		await sleep(5);
		h.timers.fire();
	}
	h.timers.fire();
}

/** Marks the task completed, settles it, and waits for the next notification. */
async function complete(h, t, output = "Done: x") {
	const before = h.sent.length;
	Object.assign(t.state, { status: "completed", output, endedAt: Date.now() });
	h.reg.settle(t);
	await flushUntil(h, before + 1);
}

test("backend completion includes the working-tree block from the injected git runner, run in the child's cwd", async () => {
	const calls = [];
	const h = harness({
		gitStatus: async (cwd) => {
			calls.push(cwd);
			return "## fix/branch...origin/main\n M extensions/xiegent-task/index.ts\n?? tests/task-git-status.test.mjs\n";
		},
	});
	const t = start(h, "work", "agent:backend", "/work/item");
	await complete(h, t);
	assert.deepEqual(calls, ["/work/item"], "the runner runs in the child's effective cwd");
	assert.equal(h.sent.length, 1);
	const c = h.sent[0].content;
	assert.ok(c.includes(`Done: x\n\n${LABEL}\n## fix/branch...origin/main\n M extensions/xiegent-task/index.ts\n?? tests/task-git-status.test.mjs\n</task-notification>`), c);
	await t.done;
	assert.equal(t.delivered, true);
});

test("git block is implementer-only: reviewer completion has none and the runner is not called for it", async () => {
	const calls = [];
	const h = harness({
		gitStatus: async (cwd) => {
			calls.push(cwd);
			return "## main\n M a.ts\n";
		},
	});
	// Control first: a backend in the same registry does get the block (so the runner is wired at all).
	const b = start(h, "build", "agent:backend", "/work/backend");
	await complete(h, b);
	assert.ok(h.sent[0].content.includes(LABEL), h.sent[0].content);
	assert.deepEqual(calls, ["/work/backend"]);

	for (const target of ["agent:reviewer", "agent:explore", "agent:librarian", "agent:qa"]) {
		const t = start(h, "look", target, `/work/${target}`);
		const before = h.sent.length;
		await complete(h, t, "checked");
		assert.equal(h.sent.length, before + 1);
		assert.equal(h.sent[before].content.includes(LABEL), false, `${target} must not get a git block:\n${h.sent[before].content}`);
		assert.ok(h.sent[before].content.includes("checked"), h.sent[before].content);
	}
	assert.deepEqual(calls, ["/work/backend"], "the runner runs only for implementers");
});

test("frontend and devops completions also include the block", async () => {
	const calls = [];
	const h = harness({
		gitStatus: async (cwd) => {
			calls.push(cwd);
			return "## main\n?? new.ts\n";
		},
	});
	for (const target of ["agent:frontend", "agent:devops"]) {
		const t = start(h, "ship", target, `/work/${target}`);
		const before = h.sent.length;
		await complete(h, t);
		assert.ok(h.sent[before].content.includes(`${LABEL}\n## main\n?? new.ts`), `${target}:\n${h.sent[before].content}`);
	}
	assert.deepEqual(calls, ["/work/agent:frontend", "/work/agent:devops"]);
});

test("A9-1: planner completions carry the block; debugger and security-reviewer completions do not", async () => {
	const calls = [];
	const h = harness({
		gitStatus: async (cwd) => {
			calls.push(cwd);
			return "## main\n?? docs/specs/new-design.md\n";
		},
	});
	const planner = start(h, "write the spec", "agent:planner", "/work/planner");
	await complete(h, planner);
	assert.ok(h.sent[0].content.includes(`${LABEL}\n## main\n?? docs/specs/new-design.md`), `planner gets the git block:\n${h.sent[0].content}`);
	assert.deepEqual(calls, ["/work/planner"]);

	for (const target of ["agent:debugger", "agent:security-reviewer"]) {
		const t = start(h, "diagnose", target, `/work/${target}`);
		const before = h.sent.length;
		await complete(h, t, "CAUSE: probable");
		assert.equal(h.sent.length, before + 1);
		assert.equal(h.sent[before].content.includes(LABEL), false, `${target} must not get a git block:\n${h.sent[before].content}`);
	}
	assert.deepEqual(calls, ["/work/planner"], "the runner runs only for the implementers, planner included");
});

test("a throwing git runner leaves the backend completion intact, with no throw", async () => {
	const calls = [];
	const h = harness({
		gitStatus: (cwd) => {
			calls.push(cwd);
			throw new Error("fatal: not a git repository");
		},
	});
	const t = start(h, "work", "agent:backend", "/work/none");
	await complete(h, t, "Done despite git");
	assert.deepEqual(calls, ["/work/none"], "the runner was attempted");
	assert.equal(h.sent.length, 1);
	assert.ok(h.sent[0].content.includes("Done despite git\n</task-notification>"), h.sent[0].content);
	assert.equal(h.sent[0].content.includes(LABEL), false, h.sent[0].content);
	await t.done; // settle still finished the task
});

test("a git runner that never returns times out and the completion still arrives", async () => {
	const calls = [];
	const h = harness({
		gitStatus: (cwd) => {
			calls.push(cwd);
			return new Promise(() => {}); // never settles
		},
		gitStatusTimeoutMs: 50,
	});
	const t = start(h, "work", "agent:backend", "/work/slow");
	await complete(h, t, "Done before git");
	assert.deepEqual(calls, ["/work/slow"], "the runner was attempted");
	assert.equal(h.sent.length, 1);
	assert.ok(h.sent[0].content.includes("Done before git"), h.sent[0].content);
	assert.equal(h.sent[0].content.includes(LABEL), false, h.sent[0].content);
});

test("git output is capped at 30 lines with a truncation note", async () => {
	const lines = ["## main", ...Array.from({ length: 60 }, (_, i) => ` M file-${i + 1}.ts`)];
	const h = harness({ gitStatus: async () => lines.join("\n") + "\n" });
	const t = start(h, "work", "agent:backend", "/work/many");
	await complete(h, t);
	const c = h.sent[0].content;
	assert.ok(c.includes(LABEL), c);
	assert.ok(c.includes(" M file-29.ts"), "the 30th line (branch + 29 files) is kept");
	assert.equal(c.includes(" M file-30.ts"), false, "lines past the cap are dropped");
	assert.equal(c.includes(" M file-60.ts"), false, "lines past the cap are dropped");
	assert.match(c, /truncat/i, "truncation is noted");
	const block = c.slice(c.indexOf(LABEL) + LABEL.length + 1, c.indexOf("\n</task-notification>"));
	assert.equal(block.split("\n").length, 31, `30 status lines + the truncation note:\n${block}`);
});

test("stale git collection after reopen settles nothing; follow-up delivers once with its own block", async () => {
	let releaseStale;
	const staleGate = new Promise((r) => (releaseStale = r));
	const calls = [];
	const h = harness({
		gitStatus: (cwd) => {
			calls.push(cwd);
			if (calls.length === 1) return staleGate;
			return Promise.resolve("## main\n?? followup.ts\n");
		},
	});
	const t = start(h, "work", "agent:backend", "/work/item");
	Object.assign(t.state, { status: "completed", output: "first", endedAt: Date.now() });
	h.reg.settle(t);
	for (let i = 0; i < 200 && calls.length === 0; i++) await tick();
	assert.equal(calls.length, 1, "collection should be in flight");
	assert.equal(h.reg.reopen(t.id), true);
	assert.equal(t.state.status, "running", "follow-up is running while the stale collection is pending");
	releaseStale("## main\n M stale.ts\n");
	for (let i = 0; i < 10; i++) await tick();
	await sleep(20);
	for (let i = 0; i < 10; i++) await tick();
	h.timers.fire();
	assert.equal(h.sent.length, 0, "stale collection must not notify");
	assert.equal(Boolean(t.settled), false, "stale collection must not settle the running follow-up");
	assert.equal(t.delivered, false);

	Object.assign(t.state, { status: "completed", output: "second", endedAt: Date.now() });
	h.reg.settle(t);
	await flushUntil(h, 1);
	assert.equal(h.sent.length, 1, "exactly one notification, for the follow-up");
	const c = h.sent[0].content;
	assert.ok(c.includes("second"), c);
	assert.ok(c.includes("?? followup.ts"), `follow-up block expected:\n${c}`);
	assert.equal(c.includes("stale.ts"), false, `stale block must not leak:\n${c}`);
	assert.equal(c.includes("ERROR"), false, `no spurious error:\n${c}`);
	await t.done;
});

test("stale git rejection after reopen settles nothing; follow-up still delivers", async () => {
	let rejectStale;
	const staleGate = new Promise((_, rej) => (rejectStale = rej));
	// Attach a no-op catch so the intentional rejection never surfaces as unhandled.
	staleGate.catch(() => {});
	const calls = [];
	const h = harness({
		gitStatus: (cwd) => {
			calls.push(cwd);
			if (calls.length === 1) return staleGate;
			return Promise.resolve("## main\n?? followup2.ts\n");
		},
	});
	const t = start(h, "work", "agent:backend", "/work/item");
	Object.assign(t.state, { status: "completed", output: "first", endedAt: Date.now() });
	h.reg.settle(t);
	for (let i = 0; i < 200 && calls.length === 0; i++) await tick();
	assert.equal(calls.length, 1, "collection should be in flight");
	assert.equal(h.reg.reopen(t.id), true);
	rejectStale(new Error("git failed"));
	for (let i = 0; i < 10; i++) await tick();
	await sleep(20);
	for (let i = 0; i < 10; i++) await tick();
	h.timers.fire();
	assert.equal(h.sent.length, 0, "stale rejection must not notify");
	assert.equal(Boolean(t.settled), false, "stale rejection must not settle the running follow-up");

	Object.assign(t.state, { status: "completed", output: "second", endedAt: Date.now() });
	h.reg.settle(t);
	await flushUntil(h, 1);
	assert.equal(h.sent.length, 1, "exactly one notification, for the follow-up");
	const c = h.sent[0].content;
	assert.ok(c.includes("second"), c);
	assert.ok(c.includes("?? followup2.ts"), `follow-up block expected:\n${c}`);
	assert.equal(c.includes("ERROR"), false, `no spurious error:\n${c}`);
	await t.done;
});

test("normal path with a delayed git runner delivers exactly once with the block", async () => {
	let release;
	const gate = new Promise((r) => (release = r));
	const h = harness({
		gitStatus: () => gate,
	});
	const t = start(h, "work", "agent:backend", "/work/item");
	Object.assign(t.state, { status: "completed", output: "Done: normal", endedAt: Date.now() });
	h.reg.settle(t);
	for (let i = 0; i < 10; i++) await tick();
	h.timers.fire();
	assert.equal(h.sent.length, 0, "no delivery while git is pending");
	release("## main\n M normal.ts\n");
	await flushUntil(h, 1);
	assert.equal(h.sent.length, 1);
	const c = h.sent[0].content;
	assert.ok(c.includes("Done: normal"), c);
	assert.ok(c.includes(`${LABEL}\n## main\n M normal.ts`), c);
	await sleep(10);
	h.timers.fire();
	assert.equal(h.sent.length, 1, "exactly once");
	await t.done;
});

// ---- end to end: the real factory wires a real git runner, in the per-item cwd ----

test("end to end: a backend background completion shows real git status from its item cwd", async () => {
	process.env.XIEGENT_DIFFICULTY = "off";
	tmpHome("xg-git-status-home-"); // the extension's session store resolves ~ through os.homedir()
	const tmp = tmpDir("xg-git-status-");
	fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
	const stub = (name, code) => {
		const dir = path.join(tmp, "node_modules", ...name.split("/"));
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
		fs.writeFileSync(path.join(dir, "index.js"), code);
	};
	stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
	stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text {}\nexport const truncateToWidth = (s) => s;\n");
	stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");
	const agentDir = path.join(tmp, "agent");
	fs.mkdirSync(agentDir);
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ retries: 0 }));

	const repo = path.join(tmp, "repo");
	const elsewhere = path.join(tmp, "elsewhere");
	fs.mkdirSync(repo);
	fs.mkdirSync(elsewhere);
	execFileSync("git", ["init", "-q"], { cwd: repo });
	fs.writeFileSync(path.join(repo, "untracked-e2e.txt"), "new\n");

	const fakePi = path.join(tmp, "fake-pi.mjs");
	fs.writeFileSync(
		fakePi,
		`const message = { role: "assistant", content: [{ type: "text", text: "Done: e2e\\nVerified: fake child ran" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };\nprocess.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");\n`,
	);
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevArgv1 = process.argv[1];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_TASK_DEPTH;
	process.argv[1] = fakePi;
	try {
		const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
		const { default: factory } = await import(`${href}?e2e=1`);
		const handlers = {};
		const tools = {};
		const sent = [];
		factory({
			on: (e, fn) => ((handlers[e] ??= []).push(fn), () => {}),
			registerTool: (t) => (tools[t.name] = t),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: async (m) => sent.push(m),
		}, { autoReview: false });
		const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd: elsewhere, modelRegistry: undefined };
		const fire = (e, event) => Promise.all((handlers[e] ?? []).map((fn) => fn(event, ctx)));
		await fire("session_start", { reason: "startup" });
		await tools.task.execute(
			"call",
			{ tasks: [{ description: "e2e work", prompt: "do the small thing", subagent_type: "backend", cwd: repo, single_reason: "one small piece in one repo; nothing to split" }], cwd: elsewhere },
			undefined,
			undefined,
			ctx,
		);
		for (const end = Date.now() + 10000; sent.length === 0; ) {
			if (Date.now() > end) throw new Error("timed out waiting for the completion notification");
			await sleep(25);
		}
		assert.ok(sent[0].content.includes("Done: e2e"), sent[0].content);
		assert.ok(sent[0].content.includes(LABEL), `the notification should carry the git block:\n${sent[0].content}`);
		assert.ok(sent[0].content.includes("?? untracked-e2e.txt"), `git status should come from the item cwd repo:\n${sent[0].content}`);
		await fire("session_shutdown", { reason: "quit" });
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		process.argv[1] = prevArgv1;
	}
});
