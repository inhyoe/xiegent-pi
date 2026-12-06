// Task communication end-to-end: the REAL xiegent-task extension factory drives REAL
// child `pi --mode rpc` processes (a fake script standing in for pi), the REAL on-disk
// mailbox (extensions/shared/task-mailbox.ts), and the REAL idle-closer policy.
// Harness (stub pi packages, copied extension tree, process.argv[1] child override)
// follows tests/reload.test.mjs / tests/render-wiring.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir, tmpHome } from "./tmp.mjs";

// Difficulty routing adds a Jev call per fresh task; these tests cover task
// communication, not routing, so it stays off (as in reload.test.mjs).
process.env.XIEGENT_DIFFICULTY = "off";
tmpHome("xg-comm-home-"); // the extension's session store resolves ~ through os.homedir()

const tmp = tmpDir("xg-comm-");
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
fs.writeFileSync(
	path.join(agentDir, "xiegent-task.json"),
	JSON.stringify({ agents: { reviewer: { model: "p/m" } }, retries: 0 }),
);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];
process.env.XG_EXT = path.join(tmp, "extensions");

// Fake RPC child: reads JSONL commands from stdin ({type:'prompt'|'steer', message}).
// First prompt: optional SLEEP:<ms>, optional Q:<text> (posts a mailbox question via
// the real task-mailbox.ts and polls for the answer), optional R:<text> (posts a
// report), then emits one assistant turn ending in agent_settled. Later prompts
// (follow-ups) answer 'followup:<message>'. Steers are recorded for the final
// output. Every received command is appended to $XG_LOG; 'end' on stdin logs EXIT
// and exits. Stays alive idle between runs until stdin closes.
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	[
		'import fs from "node:fs";',
		'import path from "node:path";',
		'import { pathToFileURL } from "node:url";',
		'const logFile = process.env.XG_LOG || "";',
		"const log = (obj) => { if (!logFile) return; try { fs.appendFileSync(logFile, JSON.stringify(obj) + chr(10)); } catch {} };",
		'process.on("uncaughtException", (e) => { log({ event: "child-error", message: String((e && e.stack) || e) }); process.exit(1); });',
		"let mb = null;",
		"try {",
		'  mb = await import(pathToFileURL(path.join(process.env.XG_EXT, "shared", "task-mailbox.ts")).href);',
		"} catch (e) {",
		'  log({ event: "child-error", message: "mailbox import failed: " + e.message });',
		"  process.exit(1);",
		"}",
		"const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
		"const steers = [];",
		"let prompts = 0;",
		'let buf = "";',
		"let ended = false;",
		"function emit(text) {",
		'  const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: "p", model: "m",',
		"    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } };",
		'  process.stdout.write(JSON.stringify({ type: "turn_start" }) + chr(10));',
		'  process.stdout.write(JSON.stringify({ type: "message_end", message }) + chr(10));',
		'  process.stdout.write(JSON.stringify({ type: "turn_end" }) + chr(10));',
		'  process.stdout.write(JSON.stringify({ type: "agent_end" }) + chr(10));',
		'  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + chr(10));',
		"}",
		"function emitError(text) {",
		'  const message = { role: "assistant", content: [], stopReason: "error", errorMessage: "boom: " + text, provider: "p", model: "m",',
		"    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } };",
		'  process.stdout.write(JSON.stringify({ type: "message_end", message }) + chr(10));',
		'  process.stdout.write(JSON.stringify({ type: "agent_end" }) + chr(10));',
		'  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + chr(10));',
		"}",
		"async function handlePrompt(raw) {",
		"  prompts += 1;",
		'  const message = String(raw || "");',
		"  try {",
		"    if (prompts > 1) {",
		"      const m = /SLEEP:(\\d+)/i.exec(message);",
		"      if (m) await sleep(Number(m[1]));",
		'      emit("followup:" + message);',
		"      return;",
		"    }",
		"    const mFail = /^\\s*FAIL:/.exec(message);",
		"    if (mFail) {",
		'      emitError(message.trim().slice(0, 300));',
		"      return;",
		"    }",
		"    const mSleep = /SLEEP:(\\d+)/i.exec(message);",
		"    if (mSleep) await sleep(Number(mSleep[1]));",
		"    const mQX = /QEXP:([\\s\\S]+)/.exec(message);",
		"    if (mQX) {",
		'      const dir = process.env.PI_TASK_MAILBOX;',
		"      const q = mQX[1].trim().slice(0, 300);",
		"      const id = mb.postQuestion(dir, q);",
		'      log({ event: "asked", id, question: q });',
		'      const ok = mb.expireQuestion(dir, id, "timeout");',
		'      log({ event: "expired", id, ok });',
		'      let suffix = "";',
		'      if (steers.length) suffix += " steered:" + steers.join("|");',
		'      emit("done-first expired:" + q + suffix);',
		"      return;",
		"    }",
		"    const mQ = /Q:([\\s\\S]+)/.exec(message);",
		"    const mR = /R:([\\s\\S]+)/.exec(message);",
		'    let suffix = "";',
		"    if (mQ) {",
		"      const dir = process.env.PI_TASK_MAILBOX;",
		"      const q = mQ[1].trim().slice(0, 300);",
		"      const id = mb.postQuestion(dir, q);",
		'      log({ event: "asked", id, question: q });',
		"      const answer = await mb.waitForAnswer(dir, id, { timeoutMs: 20000, pollMs: 50 });",
		'      log({ event: "answered", id, answer: answer === undefined ? null : answer });',
		'      suffix += " answer:" + (answer === undefined ? "<none>" : answer);',
		"    }",
		"    if (mR) {",
		"      const dir = process.env.PI_TASK_MAILBOX;",
		"      const text = mR[1].trim().slice(0, 300);",
		"      mb.postReport(dir, text);",
		'      log({ event: "reported", text });',
		"    }",
		'    if (steers.length) suffix += " steered:" + steers.join("|");',
		'    emit("done-first" + suffix);',
		"  } catch (e) {",
		'    log({ event: "child-error", message: String((e && e.stack) || e) });',
		'    emit("child-error: " + e.message);',
		"  }",
		"}",
		'process.stdin.setEncoding("utf8");',
		'process.stdin.on("data", (d) => {',
		"  buf += d;",
		"  let i = -1;",
		'  while ((i = buf.indexOf(chr(10))) !== -1) {',
		"    const line = buf.slice(0, i);",
		"    buf = buf.slice(i + 1);",
		"    if (!line.trim()) continue;",
		"    let cmd = null;",
		"    try { cmd = JSON.parse(line); } catch { continue; }",
		'    log({ event: "recv", type: cmd.type, message: String(cmd.message || "").slice(0, 200) });',
		'    if (cmd.type === "steer") steers.push(String(cmd.message || ""));',
		'    else if (cmd.type === "prompt") void handlePrompt(cmd.message || "");',
		"  }",
		"});",
		'process.stdin.on("end", () => {',
		"  if (ended) return;",
		"  ended = true;",
		'  log({ event: "EXIT" });',
		"  process.exit(0);",
		"});",
	].join("\n").replaceAll("chr(10)", '"\\n"'),
);
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

const verdict = { answers: { verdict: { type: "choice", choice: "pass_with_evidence", confidence: 0.9 }, grounded: { type: "bool", probability: 0.9 } }, stopReason: "stop" };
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

/** One extension instance with a fake pi, like reload.test.mjs. */
async function instance() {
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	const sent = [];
	const pi = {
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async (m) => sent.push(m),
	};
	factory(pi);
	const registry = {
		findOfType: (_type, provider) => (provider === "vercel-ai-gateway" ? { provider } : undefined),
		classify: async () => verdict,
	};
	const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd: tmp, modelRegistry: registry };
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx)));
	return { fire, tools, ctx, sent };
}

const SINGLE_REASON = "one check of one change; nothing to split";
async function startTask(t, prompt, logPath) {
	process.env.XG_LOG = logPath;
	const res = await t.tools.task.execute("call", { description: "work", prompt, subagent_type: "reviewer", single_reason: SINGLE_REASON }, undefined, undefined, t.ctx);
	return /\b(t\d+)\b/.exec(res.content[0].text)[1];
}
// Notifications are batched (task-registry.ts flushes every 500 ms), so one message can carry blocks of several tasks:
// a block counts only when its own opening tag names the task (#227).
const withTag = (sent, id, tag) =>
	sent.filter(
		(m) =>
			typeof m.content === "string" &&
			m.content
				.split(tag)
				.slice(1)
				.some((rest) => rest.slice(0, rest.indexOf(">") + 1).includes(` task_id="${id}"`)),
	);
function logLines(p) {
	try {
		return fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
	} catch {
		return [];
	}
}
async function shutdown(t) {
	try {
		await t.fire("session_shutdown", { reason: "quit" });
	} finally {
		await sleep(300);
	}
}
const logPath = (name) => path.join(tmp, `${name}.log`);

test("1. question round trip: task_send answers the waiting child, output carries the answer, task stays open", async () => {
	const t = await instance();
	try {
		await t.fire("session_start", { reason: "startup" });
		const id = await startTask(t, "Q:pick a color, red or blue?", logPath("q1"));
		await until(() => withTag(t.sent, id, "<task-question").length === 1, 15000, "question notification");
		const q = withTag(t.sent, id, "<task-question")[0].content;
		assert.match(q, /pick a color/, "notification carries the question text");
		assert.match(q, /question_id="[^"]+"/, "notification carries a question id");
		const ans = await t.tools.task_send.execute("call", { task_id: id, message: "blue" });
		assert.match(ans.content[0].text, /Answered question/, "task_send answers the pending question");
		await until(() => withTag(t.sent, id, "<task-notification").length === 1, 15000, "completion notification");
		const done = withTag(t.sent, id, "<task-notification")[0].content;
		assert.match(done, /status="completed"/);
		assert.match(done, /blue/, "child output includes the lead's answer");
		assert.match(done, /This task is still open/, "open task completion invites follow-ups");
		const recvs = logLines(logPath("q1")).filter((l) => l.event === "recv");
		assert.ok(recvs.some((l) => l.type === "prompt"), "child received the prompt");
	} finally {
		await shutdown(t);
	}
});

test("2. follow-up: task_send on an idle task reruns the same child process", async () => {
	const t = await instance();
	try {
		await t.fire("session_start", { reason: "startup" });
		const id = await startTask(t, "first-run", logPath("q2"));
		await until(() => withTag(t.sent, id, "<task-notification").length === 1, 15000, "first completion");
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "second please" });
		assert.match(r.content[0].text, /Follow-up started/, "idle task accepts a follow-up");
		await until(() => withTag(t.sent, id, "<task-notification").length === 2, 15000, "second completion");
		const done2 = withTag(t.sent, id, "<task-notification")[1].content;
		assert.match(done2, /followup:second please/, "follow-up output echoes the new message");
		const prompts = logLines(logPath("q2")).filter((l) => l.event === "recv" && l.type === "prompt");
		assert.equal(prompts.length, 2, "the same child process received two prompts");
	} finally {
		await shutdown(t);
	}
});

test("3. steer: task_send reaches a running child mid-run and the output reflects it", async () => {
	const t = await instance();
	try {
		await t.fire("session_start", { reason: "startup" });
		const id = await startTask(t, "SLEEP:2000 long job", logPath("q3"));
		await until(() => logLines(logPath("q3")).some((l) => l.event === "recv" && l.type === "prompt"), 15000, "child started");
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "prefer redis" });
		assert.match(r.content[0].text, /Sent to running/, "message is steered into the running child");
		await until(() => withTag(t.sent, id, "<task-notification").length === 1, 15000, "completion");
		const done = withTag(t.sent, id, "<task-notification")[0].content;
		assert.match(done, /prefer redis/, "child output reflects the steered message");
		const recvs = logLines(logPath("q3")).filter((l) => l.event === "recv");
		assert.ok(recvs.some((l) => l.type === "steer" && l.message === "prefer redis"), "child log shows a steer command");
	} finally {
		await shutdown(t);
	}
});

test("4. enforced close: a full lead turn after delivery then agent_end exits the child; task_send then reports closed", async () => {
	const t = await instance();
	try {
		await t.fire("session_start", { reason: "startup" });
		const id = await startTask(t, "bye", logPath("q4"));
		await until(() => withTag(t.sent, id, "<task-notification").length === 1, 15000, "completion delivered");
		assert.ok(!logLines(logPath("q4")).some((l) => l.event === "EXIT"), "child alive before agent_end");
		await t.fire("turn_start", {});
		await t.fire("turn_end", {});
		await t.fire("agent_end", {});
		await until(() => logLines(logPath("q4")).some((l) => l.event === "EXIT"), 10000, "child exit");
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "hello again" });
		assert.match(r.content[0].text, /is closed/, "closed task cannot be continued");
	} finally {
		await shutdown(t);
	}
});

test("4a. agent_end alone does not close: delivered then agent_end without a turn keeps the child", async () => {
	const t = await instance();
	try {
		await t.fire("session_start", { reason: "startup" });
		const id = await startTask(t, "still here", logPath("q4a"));
		await until(() => withTag(t.sent, id, "<task-notification").length === 1, 8000, "completion delivered");
		await t.fire("agent_end", {});
		await sleep(600);
		assert.ok(!logLines(logPath("q4a")).some((l) => l.event === "EXIT"), "agent_end without a lead turn does not close the child");
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "more" });
		assert.match(r.content[0].text, /Follow-up started/, "child still accepts follow-ups");
		await until(() => withTag(t.sent, id, "<task-notification").length === 2, 8000, "second completion");
	} finally {
		await shutdown(t);
	}
});

test("4b. partial turn does not close: delivery inside an open turn survives turn_end + agent_end, then a full turn closes", async () => {
	const t = await instance();
	try {
		await t.fire("session_start", { reason: "startup" });
		await t.fire("turn_start", {}); // the lead turn opens before the child delivers
		const id = await startTask(t, "during turn", logPath("q4b"));
		await until(() => withTag(t.sent, id, "<task-notification").length === 1, 8000, "completion delivered mid-turn");
		await t.fire("turn_end", {});
		await t.fire("agent_end", {});
		await sleep(600);
		assert.ok(!logLines(logPath("q4b")).some((l) => l.event === "EXIT"), "a turn that started before delivery does not arm the closer");
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "again" });
		assert.match(r.content[0].text, /Follow-up started/, "child still accepts follow-ups");
		await until(() => withTag(t.sent, id, "<task-notification").length === 2, 8000, "second completion");
		await t.fire("turn_start", {});
		await t.fire("turn_end", {});
		await t.fire("agent_end", {});
		await until(() => logLines(logPath("q4b")).some((l) => l.event === "EXIT"), 8000, "child exit after a full turn");
		const closed = await t.tools.task_send.execute("call", { task_id: id, message: "x" });
		assert.match(closed.content[0].text, /is closed/);
	} finally {
		await shutdown(t);
	}
});

test("5. used then kept: follow-up during the turn survives agent_end", async () => {
	const t = await instance();
	try {
		await t.fire("session_start", { reason: "startup" });
		const id = await startTask(t, "hello", logPath("q5"));
		await until(() => withTag(t.sent, id, "<task-notification").length === 1, 15000, "first completion");
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "SLEEP:1500 second-leg" });
		assert.match(r.content[0].text, /Follow-up started/);
		await t.fire("agent_end", {}); // fires while the follow-up is still running
		await until(() => withTag(t.sent, id, "<task-notification").length === 2, 15000, "second completion");
		const done2 = withTag(t.sent, id, "<task-notification")[1].content;
		assert.match(done2, /followup:/, "follow-up completed");
		assert.match(done2, /second-leg/);
		await sleep(800);
		assert.ok(!logLines(logPath("q5")).some((l) => l.event === "EXIT"), "used child is NOT closed by agent_end");
		const r2 = await t.tools.task_send.execute("call", { task_id: id, message: "third" });
		assert.match(r2.content[0].text, /Follow-up started/, "child still accepts follow-ups");
		await until(() => withTag(t.sent, id, "<task-notification").length === 3, 15000, "third completion");
	} finally {
		await shutdown(t);
	}
});

test("6. task_close all closes idle children", async () => {
	const t = await instance();
	try {
		await t.fire("session_start", { reason: "startup" });
		const a = await startTask(t, "ALPHA", logPath("q6a"));
		const b = await startTask(t, "BETA", logPath("q6b"));
		await until(() => withTag(t.sent, a, "<task-notification").length === 1 && withTag(t.sent, b, "<task-notification").length === 1, 15000, "both completions");
		const r = await t.tools.task_close.execute("call", { task_id: "all" });
		assert.match(r.content[0].text, new RegExp(`Closed: .*${a}`), "close lists the first task");
		assert.match(r.content[0].text, new RegExp(b), "close lists the second task");
		await until(() => logLines(logPath("q6a")).some((l) => l.event === "EXIT"), 10000, "first child exit");
		await until(() => logLines(logPath("q6b")).some((l) => l.event === "EXIT"), 10000, "second child exit");
		const closed = await t.tools.task_send.execute("call", { task_id: a, message: "x" });
		assert.match(closed.content[0].text, /is closed/);
	} finally {
		await shutdown(t);
	}
});

test("idle cap closes long-idle children", async () => {
	process.env.XIEGENT_TASK_KEEP_ALIVE_MS = "300";
	const t = await instance();
	try {
		await t.fire("session_start", { reason: "startup" });
		const id = await startTask(t, "idle away", logPath("qidle"));
		await until(() => withTag(t.sent, id, "<task-notification").length === 1, 15000, "completion notification");
		// The lead does nothing: the idle cap alone must close the child.
		await until(() => logLines(logPath("qidle")).some((l) => l.event === "EXIT"), 10000, "child exit after the idle cap");
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "hello again" });
		assert.match(r.content[0].text, /is closed/, "idle-capped task cannot be continued");
	} finally {
		delete process.env.XIEGENT_TASK_KEEP_ALIVE_MS;
		await shutdown(t);
	}
});

test("7. report_lead path: child report arrives as a <task-report> notification", async () => {
	const t = await instance();
	try {
		await t.fire("session_start", { reason: "startup" });
		const id = await startTask(t, "R:milestone reached by worker", logPath("q7"));
		await until(() => withTag(t.sent, id, "<task-report").length === 1, 15000, "report notification");
		const rep = withTag(t.sent, id, "<task-report")[0].content;
		assert.match(rep, /milestone reached by worker/, "report notification carries the report text");
		await until(() => withTag(t.sent, id, "<task-notification").length === 1, 15000, "completion notification");
	} finally {
		await shutdown(t);
	}
});

test("7a. final report survives an immediate task_close before the next mailbox poll", async () => {
	const t = await instance();
	const lp = logPath("q7a");
	try {
		await t.fire("session_start", { reason: "startup" });
		const id = await startTask(t, "R:last words before close", lp);
		await until(() => withTag(t.sent, id, "<task-notification").length === 1, 15000, "completion notification");
		// Close at once, without waiting for the report (or a poll tick) first.
		const closed = await t.tools.task_close.execute("call", { task_id: id });
		assert.match(closed.content[0].text, new RegExp(`Closed: .*${id}`));
		await until(() => withTag(t.sent, id, "<task-report").length === 1, 15000, "report notification after close");
		assert.match(withTag(t.sent, id, "<task-report")[0].content, /last words before close/, "the final report is not lost with the mailbox");
		// The late mailbox-dir cleanup must not duplicate or resurrect anything: the
		// child is gone and the owner maps forget the task, leaving exactly one report.
		const owner = globalThis[Symbol.for("xiegent-task.owner")];
		await until(() => logLines(lp).some((l) => l.event === "EXIT"), 10000, "child exit");
		await until(() => !owner.sessions.has(id) && !owner.cursors.has(id), 10000, "owner forgets the closed task");
		assert.equal(withTag(t.sent, id, "<task-report").length, 1, "no duplicate report after cleanup");
	// A batched send (500ms) could still be in flight: observe past it and re-assert.
	await sleep(700);
	assert.equal(withTag(t.sent, id, "<task-report").length, 1, "still exactly one report after the batch window");
	} finally {
		await shutdown(t);
	}
});

test("8. expired question: task_send after the child timed out starts a follow-up, not an answer", async () => {
	const t = await instance();
	try {
		await t.fire("session_start", { reason: "startup" });
		const id = await startTask(t, "QEXP:pick red or blue", logPath("q8"));
		await until(() => withTag(t.sent, id, "<task-notification").length === 1, 8000, "completion delivered");
		assert.ok(logLines(logPath("q8")).some((l) => l.event === "expired" && l.ok === true), "child expired its unanswered question");
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "blue" });
		assert.match(r.content[0].text, /Follow-up started/, "no pending question: the message starts a follow-up");
		assert.doesNotMatch(r.content[0].text, /Answered question/, "not treated as an answer");
		await until(() => withTag(t.sent, id, "<task-notification").length === 2, 8000, "second completion");
		assert.match(withTag(t.sent, id, "<task-notification")[1].content, /followup:blue/, "follow-up output echoes the message");
		assert.ok(!logLines(logPath("q8")).some((l) => l.event === "answered"), "nothing was ever recorded as an answer");
	} finally {
		await shutdown(t);
	}
});

test("9. reload: an idle child and its mailbox move to the next instance", async () => {
	const a = await instance();
	let b;
	try {
		await a.fire("session_start", { reason: "startup" });
		const id = await startTask(a, "hello", logPath("qr"));
		await until(() => withTag(a.sent, id, "<task-notification").length === 1, 8000, "completion delivered");
		await a.fire("session_shutdown", { reason: "reload" });
		b = await instance();
		await b.fire("session_start", { reason: "reload" });
		// Same process, still idle: a follow-up runs in it.
		const r = await b.tools.task_send.execute("call", { task_id: id, message: "second please" });
		assert.match(r.content[0].text, /Follow-up started/, "follow-up works in the new instance");
		await until(() => withTag(b.sent, id, "<task-notification").length === 1, 8000, "follow-up completion in the new instance");
		assert.match(withTag(b.sent, id, "<task-notification")[0].content, /followup:second please/);
		assert.equal(logLines(logPath("qr")).filter((l) => l.event === "recv" && l.type === "prompt").length, 2, "the same child process received two prompts");
		assert.ok(!logLines(logPath("qr")).some((l) => l.event === "EXIT"), "no restart in between");
		const closed = await b.tools.task_close.execute("call", { task_id: id });
		assert.match(closed.content[0].text, new RegExp(`Closed: .*${id}`));
		await until(() => logLines(logPath("qr")).some((l) => l.event === "EXIT"), 8000, "child exit");
		// A child that asks after reload reaches the new instance.
		const qid = await startTask(b, "SLEEP:2000 Q:which color?", logPath("qrq"));
		await until(() => withTag(b.sent, qid, "<task-question").length === 1, 8000, "question notification in the new instance");
		assert.match(withTag(b.sent, qid, "<task-question")[0].content, /which color/);
		const ans = await b.tools.task_send.execute("call", { task_id: qid, message: "green" });
		assert.match(ans.content[0].text, /Answered question/);
		await until(() => withTag(b.sent, qid, "<task-notification").length === 1, 8000, "completion in the new instance");
		assert.match(withTag(b.sent, qid, "<task-notification")[0].content, /green/);
	} finally {
		// Shut down the adopter first (closes the live child), then retire the
		// old instance with a terminal reason. Its /reload shutdown keeps the
		// handed-off idle-closer timers (600 s, ref'd), which would otherwise
		// hold the test process open. Its session/child maps are empty after
		// the handoff, so this only clears its leftover timers.
		if (b) await shutdown(b);
		await a.fire("session_shutdown", { reason: "quit" });
		await sleep(300);
	}
});

test("10. failed run: an errored child exits and task_send reports closed", async () => {
	const t = await instance();
	try {
		await t.fire("session_start", { reason: "startup" });
		const id = await startTask(t, "FAIL:boom", logPath("q10"));
		await until(() => withTag(t.sent, id, "<task-notification").length === 1, 8000, "error notification delivered");
		assert.match(withTag(t.sent, id, "<task-notification")[0].content, /status="error"/);
		await until(() => logLines(logPath("q10")).some((l) => l.event === "EXIT"), 8000, "child exit");
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "retry please" });
		assert.match(r.content[0].text, /is closed/, "failed task cannot be continued");
	} finally {
		await shutdown(t);
	}
});

test("11. reload queued slot: a task waiting for a slot spawns after reload and its question routes to the new instance", async () => {
	const cfgPath = path.join(agentDir, "xiegent-task.json");
	const prev = fs.readFileSync(cfgPath, "utf8");
	fs.writeFileSync(cfgPath, JSON.stringify({ agents: { reviewer: { model: "p/m" } }, retries: 0, maxConcurrent: 1 }));
	const a = await instance();
	let b;
	try {
		await a.fire("session_start", { reason: "startup" });
		const first = await startTask(a, "SLEEP:1200 first job", logPath("qr11a"));
		const second = await startTask(a, "Q:slot color?", logPath("qr11b"));
		await a.fire("session_shutdown", { reason: "reload" });
		b = await instance();
		await b.fire("session_start", { reason: "reload" });
		// The first task settles through the new instance, freeing the slot for the queued child.
		await until(() => withTag(b.sent, first, "<task-notification").length === 1, 10000, "first completion in the new instance");
		// The queued child spawns after reload; its mailbox question must reach the new instance.
		await until(() => withTag(b.sent, second, "<task-question").length === 1, 12000, "queued child question in the new instance");
		assert.match(withTag(b.sent, second, "<task-question")[0].content, /slot color/);
		const ans = await b.tools.task_send.execute("call", { task_id: second, message: "blue" });
		assert.match(ans.content[0].text, /Answered question/);
		await until(() => withTag(b.sent, second, "<task-notification").length === 1, 10000, "queued child completion in the new instance");
		assert.match(withTag(b.sent, second, "<task-notification")[0].content, /blue/, "child output contains the answer");
	} finally {
		fs.writeFileSync(cfgPath, prev);
		if (b) await shutdown(b);
		await a.fire("session_shutdown", { reason: "quit" });
		await sleep(300);
	}
});

test("11a. withTag: a bundled message counts a block only for the task its own opening tag names (#227)", () => {
	const bundled = {
		content:
			'<task-notification task_id="t1" status="completed" target="agent:reviewer">\nfirst done\n</task-notification>\n\n' +
			'<task-question task_id="t2" question_id="q1" target="agent:reviewer">\nslot color?\n</task-question>',
	};
	assert.equal(withTag([bundled], "t2", "<task-notification").length, 0, "t1's completion is not t2's completion");
	assert.equal(withTag([bundled], "t2", "<task-question").length, 1);
	assert.equal(withTag([bundled], "t1", "<task-notification").length, 1);
	assert.equal(withTag([bundled], "t1", "<task-question").length, 0, "t2's question is not t1's");
});

test("13. a late quit of the retired instance does not touch tasks the new instance adopted", async () => {
	const a = await instance();
	let b;
	const lp = logPath("qr13");
	try {
		await a.fire("session_start", { reason: "startup" });
		const id = await startTask(a, "plain job", lp);
		await until(() => withTag(a.sent, id, "<task-notification").length === 1, 10000, "first completion");
		await a.fire("session_shutdown", { reason: "reload" });
		b = await instance();
		await b.fire("session_start", { reason: "reload" });
		await a.fire("session_shutdown", { reason: "quit" });
		await sleep(300);
		assert.ok(!logLines(lp).some((l) => l.event === "EXIT"), "adopted child still alive after the retired instance quit");
		const r = await b.tools.task_send.execute("call", { task_id: id, message: "again" });
		assert.match(r.content[0].text, /Follow-up started/);
		await until(() => withTag(b.sent, id, "<task-notification").some((m) => /followup:again/.test(m.content)), 10000, "follow-up completion in the new instance");
	} finally {
		if (b) await shutdown(b);
		await a.fire("session_shutdown", { reason: "quit" });
		await sleep(300);
	}
});

test("12. reload running child: completion arrives via the new instance and a full lead turn closes the handed-off child", async () => {
	const a = await instance();
	let b;
	const lp = logPath("qr12");
	try {
		await a.fire("session_start", { reason: "startup" });
		const id = await startTask(a, "SLEEP:1500 long job", lp);
		await until(() => logLines(lp).some((l) => l.event === "recv" && l.type === "prompt"), 8000, "child started");
		await a.fire("session_shutdown", { reason: "reload" });
		b = await instance();
		await b.fire("session_start", { reason: "reload" });
		await until(() => withTag(b.sent, id, "<task-notification").length === 1, 10000, "completion in the new instance");
		assert.match(withTag(b.sent, id, "<task-notification")[0].content, /status="completed"/);
		assert.ok(!logLines(lp).some((l) => l.event === "EXIT"), "child alive before the lead turn");
		await b.fire("turn_start", {});
		await b.fire("turn_end", {});
		await b.fire("agent_end", {});
		await until(() => logLines(lp).some((l) => l.event === "EXIT"), 8000, "handed-off child exit");
		const r = await b.tools.task_send.execute("call", { task_id: id, message: "hello again" });
		assert.match(r.content[0].text, /is closed/, "closed task cannot be continued");
	} finally {
		if (b) await shutdown(b);
		await a.fire("session_shutdown", { reason: "quit" });
		await sleep(300);
	}
});

test("12a. reload during a reporting run: the report arrives exactly once via the new instance", async () => {
	const a = await instance();
	let b;
	const lp = logPath("qr12a");
	try {
		await a.fire("session_start", { reason: "startup" });
		const id = await startTask(a, "SLEEP:1500 R:reload report here", lp);
		await until(() => logLines(lp).some((l) => l.event === "recv" && l.type === "prompt"), 8000, "child started");
		await a.fire("session_shutdown", { reason: "reload" });
		b = await instance();
		await b.fire("session_start", { reason: "reload" });
		await until(() => withTag(b.sent, id, "<task-report").length === 1, 10000, "report in the new instance");
		assert.match(withTag(b.sent, id, "<task-report")[0].content, /reload report here/);
		await until(() => withTag(b.sent, id, "<task-notification").length === 1, 10000, "completion in the new instance");
		assert.match(withTag(b.sent, id, "<task-notification")[0].content, /status="completed"/);
		assert.ok(!logLines(lp).some((l) => l.event === "EXIT"), "child alive before the lead turn");
		// No duplicate even after more mailbox polls tick.
		await sleep(1500);
		assert.equal(withTag(b.sent, id, "<task-report").length, 1, "exactly one report");
		assert.equal(withTag(a.sent, id, "<task-report").length, 0, "retired instance delivered nothing");
	} finally {
		if (b) await shutdown(b);
		await a.fire("session_shutdown", { reason: "quit" });
		await sleep(300);
	}
});

test("12b. reload then immediate close: the final report still arrives exactly once via the new instance", async () => {
	const a = await instance();
	let b;
	const lp = logPath("qr12b");
	try {
		await a.fire("session_start", { reason: "startup" });
		const id = await startTask(a, "SLEEP:1500 R:close-race report here", lp);
		await until(() => logLines(lp).some((l) => l.event === "recv" && l.type === "prompt"), 8000, "child started");
		await a.fire("session_shutdown", { reason: "reload" });
		b = await instance();
		await b.fire("session_start", { reason: "reload" });
		// Reviewer repro: close at once on the completion notice, without waiting for the report first.
		await until(() => withTag(b.sent, id, "<task-notification").length === 1, 10000, "completion in the new instance");
		const closed = await b.tools.task_close.execute("call", { task_id: id });
		assert.match(closed.content[0].text, new RegExp(`Closed: .*${id}`));
		await until(() => withTag(b.sent, id, "<task-report").length === 1, 10000, "report in the new instance after close");
		assert.match(withTag(b.sent, id, "<task-report")[0].content, /close-race report here/);
		// No duplicate even after more mailbox polls tick.
		await sleep(1500);
		assert.equal(withTag(b.sent, id, "<task-report").length, 1, "exactly one report");
		assert.equal(withTag(a.sent, id, "<task-report").length, 0, "retired instance delivered nothing");
	} finally {
		if (b) await shutdown(b);
		await a.fire("session_shutdown", { reason: "quit" });
		await sleep(300);
	}
});
