// Review-round and child-time notices in the task tool's background start message
// (extensions/xiegent-task/review-rounds.ts + the start-result wiring in index.ts).
// The unit parts drive the pure functions; the last part drives the real extension factory
// against a fake RPC child (the task-status-sync harness).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { partOf, reviewFailCounts, reviewRoundNotice, timeNotice } from "../extensions/xiegent-task/review-rounds.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

const MIN = 60_000;

const state = (over = {}) => ({
	label: "work",
	target: "agent:reviewer",
	status: "completed",
	output: "",
	items: [],
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, toolCalls: 0, genMs: 0, dups: 0 },
	failures: 0,
	...over,
});

// ---- part tags ----

test("partOf takes the base tag: [P1a-2] and [P1] are the same part, case-insensitively", () => {
	assert.equal(partOf("[P1] fix the parser"), "P1");
	assert.equal(partOf("[P1a-2] fix the parser"), "P1");
	assert.equal(partOf("  [p12] re-review"), "P12");
	assert.equal(partOf("[P3] re-review after narrowing"), "P3");
	assert.equal(partOf("no tag here"), undefined);
	assert.equal(partOf("[X1] not a part tag"), undefined);
	assert.equal(partOf(""), undefined);
	assert.equal(partOf(undefined), undefined);
});

// ---- review fail counts ----

test("reviewFailCounts counts finished reviewer tasks whose first line starts with FAIL, per part", () => {
	const states = [
		state({ label: "[P2] review", output: "FAIL: two blocking issues\nmore" }),
		state({ label: "[P2a-1] re-review", output: "\n  FAIL again: still open" }),
		state({ label: "[P2] review", output: "PASS: looks good" }),
		state({ label: "[P3] review", output: "PASSED with notes" }),
		// An errored reviewer is not a verdict, even if its error text starts with FAIL.
		state({ label: "[P2] review", status: "error", error: "FAIL to spawn", output: "FAIL to spawn" }),
		// A non-reviewer child is never counted.
		state({ label: "[P2] fix", target: "agent:backend", output: "FAIL: could not build" }),
	];
	const counts = reviewFailCounts(states);
	assert.equal(counts.get("P2"), 2);
	assert.equal(counts.get("P3"), undefined, "a PASS verdict is not a fail");
	assert.equal(counts.size, 1, "only parts with a FAIL appear");
});

// ---- review-round notice ----

const fix1 = "notice: P2 already failed review 2 times. Before another round: narrow the scope or defer it as a follow-up, and ask the user once whether to continue.";

test("reviewRoundNotice: one line for a part with two FAILs when a non-reviewer item of that part starts", () => {
	const states = [
		state({ label: "[P2] review", output: "FAIL: two blocking issues" }),
		state({ label: "[P2a-1] re-review", output: "FAIL: still open" }),
	];
	const starting = [state({ label: "[P2] fix the two issues", target: "agent:backend", status: "running" })];
	assert.deepEqual(reviewRoundNotice(states, starting), [fix1]);
	// Two starting items of the same part still get one line.
	const two = [starting[0], state({ label: "[P2b] second fix", target: "agent:backend", status: "running" })];
	assert.deepEqual(reviewRoundNotice(states, two), [fix1]);
});

test("reviewRoundNotice: no line for a single FAIL, an untagged part, or a reviewer starting item", () => {
	const one = [state({ label: "[P2] review", output: "FAIL: one issue" })];
	assert.deepEqual(reviewRoundNotice(one, [state({ label: "[P2] fix", target: "agent:backend" })]), []);
	const two = [...one, state({ label: "[P2] review", output: "FAIL: again" })];
	assert.deepEqual(reviewRoundNotice(two, [state({ label: "untagged fix", target: "agent:backend" })]), []);
	// A reviewer start is the review round itself, not another round of work on the part.
	assert.deepEqual(reviewRoundNotice(two, [state({ label: "[P2] re-review", target: "agent:reviewer" })]), []);
});

// ---- security-reviewer FAILs count toward the same part (design A7) ----

const reviewFails = [
	state({ label: "[P1] review", target: "agent:reviewer", output: "FAIL: two blocking issues" }),
	state({ label: "[P1] security review", target: "agent:security-reviewer", output: "FAIL: one bypass class open" }),
];

test("A7-1: a reviewer FAIL and a security-reviewer FAIL on one part add up, so the fix gets the round notice", () => {
	assert.equal(reviewFailCounts(reviewFails).get("P1"), 2, "both review roles count toward P1");
	const starting = [state({ label: "[P1] fix", target: "agent:backend", status: "running" })];
	assert.deepEqual(reviewRoundNotice(reviewFails, starting), [
		"notice: P1 already failed review 2 times. Before another round: narrow the scope or defer it as a follow-up, and ask the user once whether to continue.",
	]);
});

test("A7-2: a security-reviewer re-review of the same part gets no round notice", () => {
	const starting = [state({ label: "[P1] re-review", target: "agent:security-reviewer", status: "running" })];
	assert.deepEqual(reviewRoundNotice(reviewFails, starting), []);
});

// ---- time notice ----

test("timeNotice: fires at the first full hour with a child running, then only once per further hour", () => {
	const now = 10 * 60 * MIN;
	const states = [
		state({ startedAt: now - 40 * MIN, endedAt: now - 25 * MIN }), // 15 min finished
		state({ startedAt: now - 25 * MIN }), // still running
	];

	assert.equal(timeNotice(states, now, 0), undefined, "40 min is still under the first hour");

	const first = timeNotice(states, now + 25 * MIN, 0);
	assert.ok(first, "65 min crosses the hour");
	assert.equal(first.hours, 1);
	assert.equal(first.line, "notice: child tasks have been running for 65 min this session (65 min added up over parallel ones). Restate done / remaining / blocked in plain words, then the time budget and remaining estimate to the user.");
	assert.equal(timeNotice(states, now + 25 * MIN, 1), undefined, "the same hour is noticed once");

	const later = timeNotice(states, now + 85 * MIN, 1);
	assert.ok(later);
	assert.equal(later.hours, 2);
	assert.match(later.line, /for 125 min this session/);
});

test("timeNotice: children that run side by side count once, and a gap between two children does not count", () => {
	const now = 10 * 60 * MIN;
	const wave = Array.from({ length: 8 }, () => state({ startedAt: now - 20 * MIN }));
	assert.equal(timeNotice(wave, now, 0), undefined, "8 x 20 min side by side are 20 min, not 160");
	const hour = timeNotice(wave, now + 45 * MIN, 0);
	assert.match(hour.line, /for 65 min this session \(520 min added up/);
	const gap = [state({ startedAt: now - 300 * MIN, endedAt: now - 270 * MIN }), state({ startedAt: now - 20 * MIN })];
	assert.equal(timeNotice(gap, now, 0), undefined, "30 + 20 min of running, 250 min of nothing between them");
});

test("timeNotice: states without a start time add nothing", () => {
	const now = 100 * MIN;
	assert.equal(timeNotice([state({ status: "queued" })], now, 0), undefined);
	assert.equal(timeNotice([], now, 0), undefined);
});

// ---- wiring through the real extension factory with a fake RPC child ----

process.env.XIEGENT_DIFFICULTY = "off"; // no Jev routing in these tests
tmpHome("xg-review-rounds-home-"); // the extension's session store resolves ~ through os.homedir()

const tmp = tmpDir("xg-review-rounds-");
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

// Fake RPC child: every prompt is answered with its own text as the child's final answer.
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	[
		"function emit(msg) {",
		'  const message = { role: "assistant", content: [{ type: "text", text: msg }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'  process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n");',
		'  process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"}",
		'let buf = "";',
		'process.stdin.on("data", (d) => {',
		"  buf += d.toString();",
		"  let i;",
		'  while ((i = buf.indexOf("\\n")) >= 0) {',
		"    const line = buf.slice(0, i); buf = buf.slice(i + 1);",
		"    if (!line.trim()) continue;",
		"    let cmd; try { cmd = JSON.parse(line); } catch { continue; }",
		'    if (cmd.type === "prompt") emit(String(cmd.message || ""));',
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

async function instance(config) {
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
	});
	const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd: tmp, modelRegistry: { find: () => ({}) } };
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx)));
	return { handlers, tools, ctx, sent, fire };
}

const SINGLE_REASON = "one small job that cannot be split further";
async function startTask(t, prompt, over = {}) {
	const res = await t.tools.task.execute("call", { description: "work", prompt, subagent_type: "backend", single_reason: SINGLE_REASON, ...over }, undefined, undefined, t.ctx);
	return { id: res.details.background[0], text: res.content[0].text };
}
const settleOf = async (t, id) => {
	await until(async () => /status=(completed|error|cancelled)/.test((await t.tools.task_output.execute("call", { task_id: id })).content[0].text), 15000, `task ${id} to finish`);
};
const shutdown = async (t) => {
	try {
		await t.fire("session_shutdown", { reason: "quit" });
	} finally {
		await sleep(300);
	}
};

const NOTICE = /notice: P2 already failed review 2 times\. Before another round: narrow the scope or defer it as a follow-up, and ask the user once whether to continue\./;
const noticeLine = (text) => text.split("\n").find((l) => l.includes("already failed review"));

test("start message carries the review-round notice after two finished reviewer FAILs on the same part", async () => {
	const t = await instance({ agents: { reviewer: { model: "p/m" }, backend: { model: "p/m" } }, retries: 0 });
	try {
		await t.fire("session_start", { reason: "startup" });
		const review = { description: "[P2] review the parser", subagent_type: "reviewer" };
		const one = await startTask(t, "FAIL\nline 12 breaks the parser", review);
		await settleOf(t, one.id);
		const two = await startTask(t, "FAIL\nstill two blocking issues", review);
		await settleOf(t, two.id);

		const fix = await startTask(t, "PASS", { description: "[P2] fix the parser", subagent_type: "backend" });
		assert.match(noticeLine(fix.text) ?? "", NOTICE, fix.text);
		assert.ok(fix.text.startsWith("Started 1 background task(s):"), "the notice stays a line in the start message");

		// Another part sees no warning.
		const other = await startTask(t, "PASS", { description: "[P3] fix the exporter", subagent_type: "backend" });
		assert.equal(noticeLine(other.text), undefined, other.text);
	} finally {
		await shutdown(t);
	}
});
