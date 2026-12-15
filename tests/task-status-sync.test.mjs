// Lead status sync (extensions/xiegent-task): the before_agent_start status block, task_send
// follow-ups on finished-but-open tasks, per-role timeoutMinutes, and the pre-timeout grace steer.
// Unit parts drive spec.ts / task-registry.ts directly; the wiring parts drive the real extension
// factory against a fake RPC child (the task-comm-e2e / thinking-override harness).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { createChildState, runChild } from "../extensions/xiegent-task/child-run.ts";
import { parseTaskConfig } from "../extensions/xiegent-task/spec.ts";
import { GRACE_MESSAGE, createGraceScheduler, createTaskRegistry, filterTaskStatus, graceDelayMs, graceLeadMs } from "../extensions/xiegent-task/task-registry.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

const NOW = 1_700_000_000_000;

// ---- per-role timeoutMinutes (spec.ts) ----

test("spec: agents.<role>.timeoutMinutes is kept when a positive number", () => {
	const { config, warnings } = parseTaskConfig({ agents: { backend: { model: "p/m", timeoutMinutes: 5 } } });
	assert.equal(config.agents.backend.timeoutMinutes, 5);
	assert.ok(!warnings.some((w) => w.includes("timeoutMinutes")), JSON.stringify(warnings));
});

test("spec: timeoutMinutes must be a positive number; bad values warn and are dropped", () => {
	for (const bad of [0, -3, "5", Number.NaN, null, true]) {
		const { config, warnings } = parseTaskConfig({ agents: { backend: { timeoutMinutes: bad } } });
		assert.equal(config.agents.backend.timeoutMinutes, undefined, `value ${String(bad)} must be dropped`);
		assert.ok(warnings.some((w) => w.includes("agents.backend.timeoutMinutes")), `value ${String(bad)} must warn: ${JSON.stringify(warnings)}`);
	}
	// Categories share the role shape.
	const { config } = parseTaskConfig({ categories: { quick: { description: "q", timeoutMinutes: 2 } } });
	assert.equal(config.categories.quick.timeoutMinutes, 2);
	// Unknown role keys still warn (the key set did not silently widen).
	const { warnings } = parseTaskConfig({ agents: { backend: { bogus: 1 } } });
	assert.ok(warnings.some((w) => w.includes('unknown key "bogus"')), JSON.stringify(warnings));
});

// ---- status block (task-registry.ts) ----

function fakeRegistry(openIds = new Set(), extraHooks = {}) {
	const timers = [];
	const reg = createTaskRegistry({
		send: () => {},
		isOpen: (id) => openIds.has(id),
		...extraHooks,
		now: () => NOW,
		setTimer: (fn, ms) => {
			const h = { fn, ms, cleared: false };
			timers.push(h);
			return h;
		},
		clearTimer: (h) => {
			h.cleared = true;
		},
	});
	return { reg, timers };
}

function addTask(reg, label, over = {}) {
	const spec = { label, target: "agent:backend", prompt: "p", systemPrompt: "s", tools: ["read"], cwd: "/tmp", timeoutMs: 60_000 };
	const state = createChildState(spec);
	Object.assign(state, over);
	let finish;
	const done = new Promise((r) => {
		finish = r;
	});
	return reg.register({ state, controller: new AbortController(), done, finish, timeoutMs: spec.timeoutMs });
}

test("statusBlock is absent when there are no tasks", () => {
	const { reg } = fakeRegistry();
	assert.equal(reg.statusBlock(NOW), undefined);
});

test("statusBlock lists id, label, status and delivery for every state", () => {
	const open = new Set();
	const { reg } = fakeRegistry(open);
	addTask(reg, "running job", { status: "running", startedAt: NOW - 7 * 60_000 });
	const doneDelivered = addTask(reg, "done job", { status: "completed", startedAt: NOW - 9 * 60_000, endedAt: NOW - 60_000, output: "ok" });
	doneDelivered.delivered = true;
	const doneOpen = addTask(reg, "open job", { status: "completed", startedAt: NOW - 5 * 60_000, endedAt: NOW - 10_000, output: "ok2" });
	open.add(doneOpen.id);
	addTask(reg, "failed job", { status: "error", startedAt: NOW - 3 * 60_000, endedAt: NOW - 20_000, error: "boom" });
	addTask(reg, "queued job", { status: "queued" });

	const block = reg.statusBlock(NOW);
	assert.ok(block, "block exists when tasks exist");
	assert.match(block, /- t1 "running job" \[agent:backend\] running 7m, result pending/);
	assert.equal(block.includes('"done job"'), false, "finished + delivered tasks are folded, not listed");
	assert.match(block, /- \+1 finished task\(s\) with results delivered \(not listed\)/);
	assert.match(block, /- t3 "open job" \[agent:backend\] completed idle-open, result NOT delivered yet/);
	assert.match(block, /- t4 "failed job" \[agent:backend\] failed, result NOT delivered yet/);
	assert.match(block, /- t5 "queued job" \[agent:backend\] queued, result pending/);
	assert.ok(block.split("\n").length <= 15, block);
});

test("statusBlock folds finished delivered tasks into one summary line", () => {
	const { reg } = fakeRegistry();
	addTask(reg, "still running", { status: "running", startedAt: NOW - 60_000 });
	addTask(reg, "done unread", { status: "completed", startedAt: NOW - 120_000, endedAt: NOW - 60_000, output: "ok" });
	const delivered = addTask(reg, "done read", { status: "completed", startedAt: NOW - 180_000, endedAt: NOW - 60_000, output: "ok" });
	delivered.delivered = true;
	const block = reg.statusBlock(NOW);
	assert.match(block, /- t1 "still running"/);
	assert.match(block, /- t2 "done unread" \[agent:backend\] completed, result NOT delivered yet/);
	assert.equal(block.includes("done read"), false, block);
	assert.match(block, /- \+1 finished task\(s\) with results delivered \(not listed\)/);
	assert.equal(block.includes("finished task(s) with results delivered") && block.split("\n").filter((l) => l.includes("finished task(s)")).length, 1);
});

test("statusBlock is absent when every task is finished and delivered", () => {
	const { reg } = fakeRegistry();
	const a = addTask(reg, "done a", { status: "completed", startedAt: NOW - 120_000, endedAt: NOW - 60_000, output: "ok" });
	a.delivered = true;
	const b = addTask(reg, "failed b", { status: "error", startedAt: NOW - 120_000, endedAt: NOW - 60_000, error: "boom" });
	b.delivered = true;
	assert.equal(reg.statusBlock(NOW), undefined);
});

test("statusBlock keeps finished delivered tasks that are idle-open or in a loop phase", () => {
	const open = new Set();
	const { reg } = fakeRegistry(open, { loop: { phaseLabel: (id) => (id === "t2" ? "auto-review r1/3 reviewing" : undefined) } });
	const openTask = addTask(reg, "open delivered", { status: "completed", startedAt: NOW - 120_000, endedAt: NOW - 60_000, output: "ok" });
	openTask.delivered = true;
	open.add(openTask.id);
	const phased = addTask(reg, "phased delivered", { status: "completed", startedAt: NOW - 120_000, endedAt: NOW - 60_000, output: "ok" });
	phased.delivered = true;
	const block = reg.statusBlock(NOW);
	assert.match(block, /- t1 "open delivered" \[agent:backend\] completed idle-open, result delivered/);
	assert.match(block, /- t2 "phased delivered" \[agent:backend\] auto-review r1\/3 reviewing, result pending/);
	assert.equal(block.includes("finished task(s) with results delivered"), false, block);
});

test("statusBlock stays under 15 lines with many tasks", () => {
	const { reg } = fakeRegistry();
	for (let i = 0; i < 20; i++) addTask(reg, `job ${i}`, { status: "running", startedAt: NOW - 60_000 });
	const block = reg.statusBlock(NOW);
	assert.ok(block.split("\n").length <= 15, block);
	assert.match(block, /\+8 earlier task\(s\) not shown/);
	assert.match(block, /"job 19"/, "the newest tasks are shown");
});

const snapshot = content => ({ role: "custom", customType: "xiegent-task:status", display: false, content });

test("context only omits superseded hidden snapshots; preserve order, evidence and persisted history", () => {
	const old = snapshot("old");
	const latest = snapshot("current");
	const same = { ...latest };
	const keep = [
		{ ...old, role: "user" }, { ...old, display: true }, { ...old, customType: "xiegent-task:status-detail" },
		{ role: "custom", customType: "xiegent-task", display: false, content: "<task-notification>" },
		{ role: "assistant", content: [] }, { role: "toolResult", content: [] },
	];
	const tail = { role: "user", content: "current" };
	const history = Object.freeze([old, ...keep, same, latest, tail].map(Object.freeze));
	assert.equal(filterTaskStatus(keep, undefined), undefined, "no rewrite on a clean request");
	assert.equal(filterTaskStatus([latest, tail], "current"), undefined, "keep a sole live snapshot without a copy");
	const filtered = filterTaskStatus(history, "current");
	assert.deepEqual(filtered, [...keep, latest, tail]);
	assert.equal(filtered.at(-2), latest, "retain the last equal snapshot in its original position");
	assert.deepEqual(filterTaskStatus(history, undefined), [...keep, tail], "no live block: omit even the last stale snapshot");
	assert.deepEqual(filterTaskStatus([old, tail], "current"), [tail], "missing live snapshot: do not promote stale status");
	assert.equal(filterTaskStatus(filtered, "current"), undefined, "idempotent across tool continuations");
	assert.equal(history.length, keep.length + 4);
});

test("status payload stays at one registry block across 20 requests, including the 12/13 task boundary", () => {
	for (const count of [1, 8, 12, 13, 50]) {
		const { reg } = fakeRegistry();
		for (let i = 0; i < count; i++) addTask(reg, `job ${i}`, { status: "running", startedAt: NOW });
		const history = [];
		for (let turn = 0; turn < 20; turn++) {
			const block = reg.statusBlock(NOW + turn * 60_000);
			const latest = snapshot(block);
			history.push({ role: "user", content: `request ${turn}` }, latest);
			const request = filterTaskStatus(history, block) ?? history;
			assert.equal(request.length, turn + 2);
			assert.equal(request.at(-1), latest);
			assert.equal(block.includes("earlier task(s) not shown"), count > 12);
			assert.equal(history.length, (turn + 1) * 2);
		}
	}
});

// ---- pre-timeout grace steer (task-registry.ts) ----

function fakeTimers() {
	const scheduled = [];
	return {
		scheduled,
		setTimer: (fn, ms) => {
			const h = { fn, ms, cleared: false };
			scheduled.push(h);
			return h;
		},
		clearTimer: (h) => {
			h.cleared = true;
		},
		fire: (h) => {
			if (!h.cleared) h.fn();
		},
	};
}

test("graceLeadMs: 10% of the limit clamped to 60s..180s, and never more than half the run", () => {
	assert.equal(graceLeadMs(5 * 60_000), 60_000, "5 min -> the 60s floor");
	assert.equal(graceLeadMs(10 * 60_000), 60_000, "10 min -> 60s (the floor wins)");
	assert.equal(graceLeadMs(20 * 60_000), 120_000, "20 min -> 120s");
	assert.equal(graceLeadMs(30 * 60_000), 180_000, "30 min -> 180s");
	assert.equal(graceLeadMs(60 * 60_000), 180_000, "60 min -> the 180s ceiling");
	assert.equal(graceLeadMs(100_000), 50_000, "under 2x the floor: half the run instead");
	assert.equal(graceLeadMs(120_000), 60_000, "exactly 2x the floor: the full 60s");
});

test("graceDelayMs: the lead time before the limit, and no grace under 3 minutes", () => {
	assert.equal(graceDelayMs(5 * 60_000), 4 * 60_000);
	assert.equal(graceDelayMs(20 * 60_000), 18 * 60_000, "20 min run: steered at 18 min, not 19");
	assert.equal(graceDelayMs(30 * 60_000), 27 * 60_000, "30 min run: steered at 27 min, not 29");
	assert.equal(graceDelayMs(180_000), 120_000, "3 min run: the 60s floor (half the run would be 90s, below the floor)");
	assert.equal(graceDelayMs(179_999), undefined);
	assert.equal(graceDelayMs(60_000), undefined);
	assert.equal(graceDelayMs(Number.NaN), undefined);
});

test("grace scheduler steers once, graceLeadMs before the limit; short limits arm nothing", () => {
	const timers = fakeTimers();
	const steered = [];
	const grace = createGraceScheduler({
		steer: (id, text) => (steered.push([id, text]), true),
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		now: () => NOW,
	});
	grace.arm("t1", 5 * 60_000);
	assert.equal(timers.scheduled.length, 1);
	assert.equal(timers.scheduled[0].ms, 4 * 60_000, "steer lands 60s before the 5-minute limit");
	assert.deepEqual(steered, [], "nothing steered before the grace moment");
	timers.fire(timers.scheduled[0]);
	assert.deepEqual(steered, [["t1", GRACE_MESSAGE]]);
	assert.match(GRACE_MESSAGE, /stop starting new work/);
	assert.match(GRACE_MESSAGE, /changed files|files/);
	assert.match(GRACE_MESSAGE, /test results/);
	assert.match(GRACE_MESSAGE, /what is left/);

	grace.arm("t2", 2 * 60_000); // under 3 minutes: skipped
	assert.equal(timers.scheduled.length, 1, "no timer for a short limit");

	grace.arm("t3", 5 * 60_000);
	grace.disarm("t3");
	assert.equal(timers.scheduled[1].cleared, true, "disarm clears the pending steer");
	timers.fire(timers.scheduled[1]);
	assert.equal(steered.length, 1, "a disarmed steer never fires");

	// Re-arming (a retry attempt) replaces the previous timer instead of stacking a second steer.
	grace.arm("t4", 5 * 60_000);
	grace.arm("t4", 5 * 60_000);
	assert.equal(timers.scheduled[2].cleared, true);
	timers.fire(timers.scheduled[3]);
	assert.deepEqual(steered[1], ["t4", GRACE_MESSAGE]);

	// After /reload adoption the delay is timed from the run's real start.
	grace.arm("t5", 5 * 60_000, NOW - 200_000);
	assert.equal(timers.scheduled[4].ms, 40_000);
	grace.disarmAll();
	assert.equal(timers.scheduled[4].cleared, true);
});

test("grace scheduler gives a 20-minute run 120s and a 30-minute run 180s of lead time", () => {
	const timers = fakeTimers();
	const steered = [];
	const grace = createGraceScheduler({
		steer: (id, text) => (steered.push([id, text]), true),
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		now: () => NOW,
	});
	grace.arm("t20", 20 * 60_000);
	grace.arm("t30", 30 * 60_000);
	assert.equal(timers.scheduled[0].ms, 18 * 60_000, "20 min run: one steer at 18 min (120s of lead)");
	assert.equal(timers.scheduled[1].ms, 27 * 60_000, "30 min run: one steer at 27 min (180s of lead)");
	assert.notEqual(timers.scheduled[0].ms, 20 * 60_000 - 60_000, "the fixed 60s lead is gone");
});

test("grace schedulers sharing a timer store can disarm each other's timers across /reload", () => {
	const timers = fakeTimers();
	const sharedTimers = new Map();
	const steered = [];
	const deps = {
		steer: (id, text) => (steered.push([id, text]), true),
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		now: () => NOW,
		timers: sharedTimers,
	};
	const retiring = createGraceScheduler(deps);
	const adopted = createGraceScheduler(deps);

	adopted.arm("t1", 5 * 60_000, NOW);
	assert.equal(sharedTimers.size, 1, "the adopted instance's timer is in the shared store");
	retiring.disarm("t1");
	assert.equal(sharedTimers.size, 0, "the retiring instance's completion callback removed it");
	assert.equal(timers.scheduled[0].cleared, true);
	timers.fire(timers.scheduled[0]);
	assert.deepEqual(steered, [], "no stale steer fires after the cross-instance disarm");
});

test("grace fires once per run across /reload: re-arming a fired run stays silent", () => {
	const timers = fakeTimers();
	const sharedTimers = new Map();
	const sharedFired = new Map();
	let at = NOW;
	const steered = [];
	const deps = {
		steer: (id, text) => (steered.push([id, text]), true),
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		now: () => at,
		timers: sharedTimers,
		fired: sharedFired,
	};
	const FIVE_MIN = 5 * 60_000;
	const startedAt = NOW;
	// A 5-minute run arms its grace 60 s before the limit.
	const retiring = createGraceScheduler(deps);
	retiring.arm("t1", FIVE_MIN, startedAt);
	assert.equal(timers.scheduled.length, 1);
	assert.equal(timers.scheduled[0].ms, 4 * 60_000);
	// The grace moment arrives and steers once.
	at = NOW + 4 * 60_000;
	timers.fire(timers.scheduled[0]);
	assert.equal(steered.length, 1);
	assert.deepEqual(steered[0][1], GRACE_MESSAGE);
	// session_shutdown(reload): pending timers are cleared, fired records survive.
	retiring.disarmAll();
	assert.equal(sharedTimers.size, 0);
	// The new factory's session_start(reload) adopts the same run and re-arms from its start.
	const adopted = createGraceScheduler(deps);
	const before = timers.scheduled.length;
	adopted.arm("t1", FIVE_MIN, startedAt);
	const added = timers.scheduled.slice(before);
	assert.equal(added.length, 0, "no second timer for an already-fired run");
	at = NOW + FIVE_MIN; // the hard limit arrives: nothing more may steer
	for (const h of added) timers.fire(h);
	assert.equal(steered.length, 1, "the steer is sent exactly once across the reload");
});

test("grace re-arm before fire keeps one steer at the run's grace moment", () => {
	const timers = fakeTimers();
	const sharedTimers = new Map();
	const sharedFired = new Map();
	let at = NOW;
	const steered = [];
	const deps = {
		steer: (id, text) => (steered.push([id, text]), true),
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		now: () => at,
		timers: sharedTimers,
		fired: sharedFired,
	};
	const FIVE_MIN = 5 * 60_000;
	const startedAt = NOW;
	const retiring = createGraceScheduler(deps);
	retiring.arm("t1", FIVE_MIN, startedAt);
	// /reload one minute into the run, before the grace moment: shutdown clears the timer.
	at = NOW + 60_000;
	retiring.disarmAll();
	assert.equal(timers.scheduled[0].cleared, true);
	// The adopted instance re-arms the same run from its real start (60s before the limit).
	const adopted = createGraceScheduler(deps);
	adopted.arm("t1", FIVE_MIN, startedAt);
	assert.equal(timers.scheduled.length, 2, "the adopted run re-arms its grace");
	assert.equal(timers.scheduled[1].ms, 3 * 60_000, "timed from the run's real start, not the reload");
	// Firing before the grace moment would be a second steer: only the grace moment's timer may steer.
	at = NOW + 3 * 60_000;
	timers.fire(timers.scheduled[0]); // cleared on shutdown: stays silent
	assert.equal(steered.length, 0, "the retired timer never steers, even if fired");
	at = NOW + 4 * 60_000;
	timers.fire(timers.scheduled[1]);
	assert.equal(steered.length, 1, "one steer at the grace moment");
	// And the fired run re-arms to nothing afterwards.
	adopted.arm("t1", FIVE_MIN, startedAt);
	assert.equal(timers.scheduled.length, 2, "no second steer after the adopted run fired");
});

test("grace disarm on run end forgets the fired record so the next run steers again", () => {
	const timers = fakeTimers();
	const sharedTimers = new Map();
	const sharedFired = new Map();
	let at = NOW;
	const steered = [];
	const mk = () =>
		createGraceScheduler({
			steer: (id, text) => (steered.push([id, text]), true),
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			now: () => at,
			timers: sharedTimers,
			fired: sharedFired,
		});
	const FIVE_MIN = 5 * 60_000;
	const grace = mk();
	// The first run fires its grace, then the run ends (the hard timeout kills it).
	grace.arm("t1", FIVE_MIN, NOW);
	at = NOW + 4 * 60_000;
	timers.fire(timers.scheduled[0]);
	assert.equal(steered.length, 1);
	grace.disarm("t1"); // onRunEnd / settleTask clears the run's record
	// A follow-up run arms fresh and gets its own steer.
	at = NOW + 5 * 60_000;
	grace.arm("t1", FIVE_MIN, NOW + 5 * 60_000);
	assert.equal(timers.scheduled.length, 2);
	at = NOW + 9 * 60_000;
	timers.fire(timers.scheduled[1]);
	assert.deepEqual(
		steered.map(([id]) => id),
		["t1", "t1"],
		"one steer per run, not one per task",
	);
});

// ---- wiring through the real extension factory with a fake RPC child ----

process.env.XIEGENT_DIFFICULTY = "off"; // no Jev routing in these tests
tmpHome("xg-status-sync-home-"); // the extension's session store resolves ~ through os.homedir()

const tmp = tmpDir("xg-status-sync-");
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
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];

// Fake RPC child. Prompt markers: SLEEP:<ms>/WAIT:<ms> delay the answer; TOOL adds a toolCall
// content part (counted by child-run); EXITAFTER:<ms> exits that long after answering (the
// session dies on its own while idle-open). Later prompts answer "followup:<message>".
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	[
		"let prompts = 0;",
		"const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
		"function emit(msg) {",
		'  const content = msg.includes("TOOL") ? [{ type: "toolCall", name: "read", arguments: { path: "x.txt" } }, { type: "text", text: (prompts > 1 ? "followup:" : "first:") + msg }] : [{ type: "text", text: (prompts > 1 ? "followup:" : "first:") + msg }];',
		'  const message = { role: "assistant", content, stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'  process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n");',
		'  process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"}",
		"async function handle(msg) {",
		"  prompts += 1;",
		"  const s = /(?:SLEEP|WAIT):(\\d+)/.exec(msg);",
		"  if (s) await sleep(Number(s[1]));",
		"  emit(msg);",
		"  const x = /EXITAFTER:(\\d+)/.exec(msg);",
		"  if (x) setTimeout(() => process.exit(0), Number(x[1]));",
		"}",
		'let buf = "";',
		'process.stdin.on("data", (d) => {',
		"  buf += d.toString();",
		"  let i;",
		'  while ((i = buf.indexOf("\\n")) >= 0) {',
		"    const line = buf.slice(0, i); buf = buf.slice(i + 1);",
		"    if (!line.trim()) continue;",
		"    let cmd; try { cmd = JSON.parse(line); } catch { continue; }",
		'    if (cmd.type === "prompt") void handle(String(cmd.message || ""));',
		"  }",
		"});",
		'process.stdin.on("end", () => process.exit(0));',
		"",
	].join("\n"),
);
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 15000, what = "condition") => {
	for (const end = Date.now() + ms; ; ) {
		let ok = false;
		try {
			ok = await cond();
		} catch {
			ok = false;
		}
		if (ok) return;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
};

async function instance(config, testDeps) {
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify(config));
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	const sent = [];
	factory({
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async (m) => sent.push(m),
	}, testDeps);
	const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd: tmp, modelRegistry: { find: () => ({}) } };
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx)));
	return { handlers, tools, ctx, sent, fire };
}

const SINGLE_REASON = "one small job that cannot be split further";
async function startTask(t, prompt, over = {}) {
	const res = await t.tools.task.execute("call", { description: "status work", prompt, subagent_type: "backend", single_reason: SINGLE_REASON, ...over }, undefined, undefined, t.ctx);
	return { id: res.details.background[0], state: res.details.children[0] };
}
const notifications = (sent, id) => sent.filter((m) => typeof m.content === "string" && m.content.includes("<task-notification") && m.content.includes(`task_id="${id}"`));
async function shutdown(t) {
	try {
		await t.fire("session_shutdown", { reason: "quit" });
	} finally {
		await sleep(300);
	}
}
const injectedStatus = async (t) => {
	const results = await t.fire("before_agent_start", { prompt: "what is running?", messageType: "user" });
	return results.map((r) => r?.message).find((m) => m?.customType === "xiegent-task:status");
};

// Like the host, transform a cloned request in handler order, not persisted session history.
async function requestContext(t, history) {
	let messages = structuredClone(history);
	for (const handler of t.handlers.context ?? []) messages = (await handler({ messages }, t.ctx))?.messages ?? messages;
	return messages;
}

function directGrace(id) {
	const timers = fakeTimers();
	const grace = createGraceScheduler({
		steer: () => true,
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		now: () => Date.now(),
	});
	return {
		timers,
		opts: {
			onRunStart: (startedAt, timeoutMs) => grace.arm(id, timeoutMs, startedAt),
			onRunEnd: () => grace.disarm(id),
		},
	};
}
const directSpec = (label, prompt) => ({ label, target: "agent:backend", prompt, systemPrompt: "s", tools: ["read"], cwd: tmp, timeoutMs: 5 * 60_000 });

test("runChild arms grace only when a queued first run acquires its slot", async () => {
	const harness = directGrace("queued-first");
	const blockerState = createChildState(directSpec("blocker", "SLEEP:1500 blocker"));
	const blockerDone = runChild(directSpec("blocker", "SLEEP:1500 blocker"), blockerState, 1, undefined, () => {});
	const queuedSpec = directSpec("queued", "SLEEP:250 queued");
	const queuedState = createChildState(queuedSpec);
	const queuedDone = runChild(queuedSpec, queuedState, 1, undefined, () => {}, harness.opts);

	await until(() => blockerState.status === "running", 15000, "blocker to acquire the only slot");
	await sleep(100);
	assert.equal(queuedState.status, "queued");
	assert.equal(harness.timers.scheduled.length, 0, "no grace timer exists while the first run waits for a slot");

	await Promise.all([blockerDone, queuedDone]);
	assert.equal(harness.timers.scheduled.length, 1, "the queued run arms grace when its hard timeout starts");
	assert.ok(harness.timers.scheduled[0].ms >= 239_000 && harness.timers.scheduled[0].ms <= 240_000, `grace delay was ${harness.timers.scheduled[0].ms}`);
	assert.equal(harness.timers.scheduled[0].cleared, true, "the run-end callback disarmed it");
});

test("runChild arms grace only when a queued follow-up acquires its slot", async () => {
	const harness = directGrace("queued-follow-up");
	const holderSpec = directSpec("holder", "holder first");
	const holderState = createChildState(holderSpec);
	let session;
	try {
		await runChild(holderSpec, holderState, 1, undefined, () => {}, { ...harness.opts, keepAliveMs: 30_000, onSession: (s) => (session = s) });
		assert.equal(harness.timers.scheduled.length, 1, "the first run armed and disarmed its own grace timer");
		assert.equal(harness.timers.scheduled[0].cleared, true);

		const blockerState = createChildState(directSpec("blocker", "SLEEP:1500 follow-up blocker"));
		const blockerDone = runChild(directSpec("blocker", "SLEEP:1500 follow-up blocker"), blockerState, 1, undefined, () => {});
		await until(() => blockerState.status === "running", 15000, "blocker to acquire the only slot");
		const followed = session.followUp("SLEEP:250 follow-up");
		assert.equal(session.pending, true);
		await sleep(100);
		assert.equal(harness.timers.scheduled.length, 1, "no follow-up grace timer exists while it waits for a slot");

		await followed;
		await blockerDone;
		assert.equal(harness.timers.scheduled.length, 2, "the follow-up arms grace when its hard timeout starts");
		assert.ok(harness.timers.scheduled[1].ms >= 239_000 && harness.timers.scheduled[1].ms <= 240_000, `grace delay was ${harness.timers.scheduled[1].ms}`);
		assert.equal(harness.timers.scheduled[1].cleared, true, "the follow-up's run-end callback disarmed it");
	} finally {
		session?.close();
	}
});

test("factory: before_agent_start injects live task status for the lead, and nothing with no tasks", async () => {
	const t = await instance({ agents: { backend: { model: "p/m" } }, retries: 0 }, { autoReview: false });
	try {
		await t.fire("session_start", { reason: "startup" });
		assert.equal(await injectedStatus(t), undefined, "no tasks: no injection");
		const { id } = await startTask(t, "SLEEP:2000 statuscheck");
		const running = await injectedStatus(t);
		assert.ok(running, "status injected while a task exists");
		assert.equal(running.display, false);
		assert.match(running.content, new RegExp(`${id} "status work"`));
		assert.match(running.content, /running 0m, result pending/);
		await until(() => notifications(t.sent, id).length === 1, 15000, "completion notification");
		const done = await injectedStatus(t);
		assert.match(done.content, /completed idle-open, result delivered/, done.content);
		const notice = { role: "custom", ...notifications(t.sent, id)[0] };
		const history = [{ role: "custom", ...running }, notice, { role: "custom", ...done }];
		assert.deepEqual(await requestContext(t, history), history.slice(1), "keep latest idle-open block and real notification");
		await t.tools.task_close.execute("call", { task_id: id });
		assert.equal(await injectedStatus(t), undefined);
		assert.deepEqual(await requestContext(t, history), [notice], "closed: previous snapshots are no longer current");
	} finally {
		await shutdown(t);
	}
});

test("factory: before_agent_start injects nothing once the only task is finished, delivered and closed", async () => {
	const t = await instance({ agents: { backend: { model: "p/m" } }, retries: 0 }, { autoReview: false });
	try {
		await t.fire("session_start", { reason: "startup" });
		const { id } = await startTask(t, "quick statuscheck");
		await until(() => notifications(t.sent, id).length === 1, 15000, "completion notification");
		await t.tools.task_close.execute("call", { task_id: id });
		assert.equal(await injectedStatus(t), undefined, "finished + delivered + no longer idle-open: no status block");
	} finally {
		await shutdown(t);
	}
});

/**
 * Runs `body` with the child-only environment variables removed, then puts every one of them back exactly
 * as it was (including the ones that were unset). A lead session exports PI_TASK_MUST_REPORT and friends,
 * and the child-guards extension they switch on registers a before_agent_start handler of its own.
 */
async function withoutChildEnv(body) {
	const saved = {};
	for (const name of ["PI_TASK_FINAL_FORMAT", "PI_TASK_MAILBOX", "PI_TASK_MUST_REPORT", "PI_TASK_MUST_READ"]) {
		saved[name] = process.env[name];
		delete process.env[name];
	}
	try {
		return await body();
	} finally {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

test("factory: child sessions (PI_TASK_DEPTH=1) get no status injection and no task tool", async () => {
	process.env.PI_TASK_DEPTH = "1";
	try {
		await withoutChildEnv(async () => {
			const { default: factory } = await import(`${href}?copy=${++copies}`);
			const handlers = {};
			const tools = {};
			factory({
				on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
				registerTool: (tool) => (tools[tool.name] = tool),
				registerCommand: () => {},
				registerMessageRenderer: () => {},
				sendMessage: async () => {},
			});
			assert.equal(tools.task, undefined, "children get no delegation tools");
			assert.equal((handlers.before_agent_start ?? []).length, 0, "children get no before_agent_start status handler");
		});
	} finally {
		delete process.env.PI_TASK_DEPTH;
	}
});

test("child env helper: every removed variable comes back with its exact value", async () => {
	const names = ["PI_TASK_FINAL_FORMAT", "PI_TASK_MAILBOX", "PI_TASK_MUST_REPORT", "PI_TASK_MUST_READ"];
	const sentinels = { PI_TASK_FINAL_FORMAT: "fmt-sentinel", PI_TASK_MAILBOX: "mailbox-sentinel", PI_TASK_MUST_REPORT: '["report-sentinel"]', PI_TASK_MUST_READ: '["read-sentinel"]' };
	const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
	Object.assign(process.env, sentinels);
	try {
		await withoutChildEnv(async () => {
			for (const name of names) assert.equal(process.env[name], undefined, `${name} is still set inside the child check`);
		});
		assert.deepEqual(
			Object.fromEntries(names.map((name) => [name, process.env[name]])),
			sentinels,
			"a variable the child check removed was not restored",
		);
	} finally {
		for (const [name, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test("factory: agents.<role>.timeoutMinutes overrides the global and max-effort limits", async () => {
	const t = await instance({ agents: { backend: { model: "p/m", timeoutMinutes: 0.02 } }, timeoutMinutes: 20, maxEffortTimeoutMinutes: 30, retries: 0 }, { autoReview: false });
	try {
		await t.fire("session_start", { reason: "startup" });
		// thinking "max" is capped to xhigh for every child (quality-first spec, Requirement 5), so the 30-minute
		// maxEffortTimeoutMinutes no longer applies; the child answers after 30 s, so only the 1.2 s role limit can end it quickly.
		const { id, state } = await startTask(t, "WAIT:30000 long job", { thinking: "max" });
		assert.equal(state.thinking, "xhigh");
		await until(() => notifications(t.sent, id).length === 1, 15000, "timeout notification");
		assert.match(notifications(t.sent, id)[0].content, /status="error"/);
		assert.match(notifications(t.sent, id)[0].content, /timed out/);
		assert.equal(state.status, "error");
	} finally {
		await shutdown(t);
	}
});

test("factory: a follow-up via task_send on a completed open task can call tools", async () => {
	const t = await instance({ agents: { backend: { model: "p/m" } }, retries: 0 });
	try {
		await t.fire("session_start", { reason: "startup" });
		const { id, state } = await startTask(t, "TOOL first job");
		await until(() => notifications(t.sent, id).length === 1, 15000, "first completion");
		assert.equal(state.status, "completed");
		assert.equal(state.usage.toolCalls, 1, "first run used a tool");
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "TOOL second job" });
		assert.match(r.content[0].text, /Follow-up started/);
		await until(() => notifications(t.sent, id).length === 2, 15000, "follow-up completion");
		assert.equal(state.status, "completed");
		assert.equal(state.usage.toolCalls, 2, "follow-up run used a tool too");
		assert.match(notifications(t.sent, id)[1].content, /followup:TOOL second job/);
	} finally {
		await shutdown(t);
	}
});

test("factory: a follow-up whose session died while waiting for a slot fails fast with the previous answer", async () => {
	const t = await instance({ agents: { backend: { model: "p/m" } }, retries: 0, maxConcurrent: 1 }, { autoReview: false });
	try {
		await t.fire("session_start", { reason: "startup" });
		// A finishes, stays open, then its process exits on its own 4 s later. B holds the only
		// slot for 9 s, so A's follow-up is still waiting for a slot when the session dies:
		// followUp() then rejects instead of starting a run.
		const a = await startTask(t, "EXITAFTER:4000 prevtoken");
		await until(() => notifications(t.sent, a.id).length === 1, 15000, "A completion");
		const b = await startTask(t, "SLEEP:9000 blocker");
		const r = await t.tools.task_send.execute("call", { task_id: a.id, message: "more work please" });
		assert.match(r.content[0].text, /Follow-up started/);
		await until(() => notifications(t.sent, a.id).length === 2, 25000, "A follow-up failure notification");
		const second = notifications(t.sent, a.id)[1].content;
		assert.match(second, /status="error"/);
		assert.match(second, /follow-up could not start/, "the lead is told the follow-up never ran");
		assert.match(second, /prevtoken/, "the previous answer is handed back, not wiped by reopen");
		assert.equal(a.state.status, "error", "the task does not stay 'running' forever");
		await until(() => notifications(t.sent, b.id).length === 1, 15000, "B completion");
	} finally {
		await shutdown(t);
	}
});

test("factory: task_send to a closed task fails fast and includes the previous answer", async () => {
	const t = await instance({ agents: { backend: { model: "p/m" } }, retries: 0 });
	try {
		await t.fire("session_start", { reason: "startup" });
		const { id } = await startTask(t, "closetoken job");
		await until(() => notifications(t.sent, id).length === 1, 15000, "completion");
		const closed = await t.tools.task_close.execute("call", { task_id: id });
		assert.match(closed.content[0].text, /Closed/);
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "again please" });
		assert.match(r.content[0].text, /is closed; it cannot be continued/);
		assert.match(r.content[0].text, /start a new task/);
		assert.match(r.content[0].text, /Previous answer:/);
		assert.match(r.content[0].text, /closetoken/, "the previous answer rides along for the new task's prompt");
	} finally {
		await shutdown(t);
	}
});
