// R4 of docs/specs/2026-11-07-ask-notify-bg-wait-design.md: a lead blocking on ask_user while child
// tasks run must pass a bounded timeout. Unit cases run the pure rule from
// extensions/xiegent-task/ask-timeout.ts; the wiring case drives the real extension factory (the
// harness from tests/reload.test.mjs) with one child still running.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { askTimeoutBlock } from "../extensions/xiegent-task/ask-timeout.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

const blocked = (input, running, label) => {
	const reason = askTimeoutBlock(input, running);
	assert.equal(typeof reason, "string", `${label}: expected a block`);
	assert.match(reason, new RegExp(`실행 중인 작업 ${running}개`), `${label}: names the running count`);
	assert.match(reason, /timeout\(예: 300000\)/, `${label}: names the replacement call`);
	assert.match(reason, /기본값으로 진행하라/, `${label}: says what happens when it expires`);
};
const allowed = (input, running, label) => assert.equal(askTimeoutBlock(input, running), undefined, `${label}: expected no block`);

// ---- the rule

test("no timeout while a child runs is blocked, and the reason carries the running count", () => {
	blocked({ question: "승인할까요?" }, 2, "missing timeout, 2 running");
	blocked({ question: "승인할까요?" }, 1, "missing timeout, 1 running");
});

test("a numeric string is not a bounded timeout", () => {
	blocked({ question: "승인할까요?", timeout: "300000" }, 1, "string timeout");
});

test("zero and negative timeouts are not bounded", () => {
	blocked({ question: "승인할까요?", timeout: 0 }, 1, "timeout 0");
	blocked({ question: "승인할까요?", timeout: -1 }, 1, "timeout -1");
});

test("a timeout above a quarter hour is blocked", () => {
	blocked({ question: "승인할까요?", timeout: 3_600_000 }, 1, "timeout 1h");
});

test("the accepted range is exactly 60000..900000 inclusive", () => {
	allowed({ question: "승인할까요?", timeout: 60_000 }, 1, "60s");
	allowed({ question: "승인할까요?", timeout: 300_000 }, 1, "300s");
	allowed({ question: "승인할까요?", timeout: 900_000 }, 1, "900s");
	blocked({ question: "승인할까요?", timeout: 59_999 }, 1, "just under 60s");
	blocked({ question: "승인할까요?", timeout: 900_001 }, 1, "just over 900s");
	blocked({ question: "승인할까요?", timeout: Number.NaN }, 1, "NaN");
});

test("the questions form with a bounded timeout passes", () => {
	allowed({ questions: [{ question: "A?" }, { question: "B?" }], timeout: 300_000 }, 1, "questions + 300s");
	blocked({ questions: [{ question: "A?" }, { question: "B?" }] }, 1, "questions without timeout");
});

test("a task waiting to retry counts as active", () => {
	blocked({ question: "승인할까요?" }, 1, "one task waiting out the retry delay");
});

test("no running task means no block, whatever the timeout", () => {
	allowed({ question: "승인할까요?" }, 0, "0 running, no timeout");
	allowed({ question: "승인할까요?", timeout: "300000" }, 0, "0 running, string timeout");
});

// ---- the wiring: the real factory tool_call handler

tmpHome("xg-ask-home-"); // the extension's session store resolves ~ through os.homedir()
process.env.XIEGENT_DIFFICULTY = "off"; // no routing Jev call: this file counts tasks, not calls

const tmp = tmpDir("xg-ask-");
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
fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ categories: { quick: { description: "quick work", model: "p/m", fallback: ["p/m2"] } }, retries: 1 }));
// Fake child: waits for "sleep:<ms>" from the prompt, then reports PASS. A prompt carrying
// "fail-once" fails the first attempt (exit 3, no answer) on model p/m and passes on the fallback p/m2:
// that is the real retrier path that re-queues the task and waits 1.5 s before the second attempt.
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	`let buf = "";
let first = null;
await new Promise((resolve) => {
\tprocess.stdin.setEncoding("utf8");
\tprocess.stdin.on("data", (d) => {
\t\tbuf += d;
\t\tconst i = buf.indexOf("\\n");
\t\tif (i !== -1 && first === null) { first = buf.slice(0, i); resolve(); }
\t});
\tprocess.stdin.on("end", () => resolve());
});
process.stdin.pause();
let prompt = "";
try { prompt = JSON.parse(first ?? "").message ?? ""; } catch { prompt = ""; }
const ms = Number((/sleep:(\\d+)/.exec(prompt) ?? [])[1] ?? 0);
const model = process.argv[process.argv.indexOf("--model") + 1];
if (/fail-once/.test(prompt) && model === "p/m") process.exit(3); // no answer: the retrier takes over
setTimeout(() => {
\tconst message = { role: "assistant", content: [{ type: "text", text: "PASS\\nchecked src/a.ts:1" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };
\tprocess.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n", () => process.exit(0));
}, ms);
`,
);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 5000) => {
	for (const end = Date.now() + ms; !(await cond()); ) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await sleep(20);
	}
};

async function instance() {
	const { default: factory } = await import(pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href);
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
	// hasUI: the task tool starts a real background child.
	const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd: tmp, modelRegistry: { findOfType: () => undefined } };
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx)));
	const ask = (input) => fire("tool_call", { toolName: "ask_user", input });
	const start = async (prompt) => {
		const res = await tools.task.execute("call", { description: "look", prompt, category: "quick", single_reason: "one tiny lookup that cannot be split further" }, undefined, undefined, ctx);
		return /\b(t\d+)\b/.exec(res.content[0].text)[1];
	};
	/** The task's current status, read through the task_output tool. */
	const status = async (id) => {
		const out = await tools.task_output.execute("call", { task_id: id }, undefined, undefined, ctx);
		return /status=(\w+)/.exec(out.content[0].text)?.[1];
	};
	return { fire, ask, start, status, sent, tools, ctx };
}

test("through the factory: a running child blocks an ask_user without a timeout, and the passing call is let through", async () => {
	const a = await instance();
	await a.fire("session_start", { reason: "startup" });
	// No task yet: the same call passes, so the block below comes from the running child.
	const before = await a.ask({ question: "승인할까요?" });
	assert.equal(before.filter((r) => r && r.block).length, 0, "no running task: not blocked");
	const id = await a.start("sleep:1000 look at the change");
	assert.ok(id);
	const results = await a.ask({ question: "승인할까요?" });
	const blockedResult = results.find((r) => r && r.block);
	assert.ok(blockedResult, "blocked while the child runs");
	assert.match(blockedResult.reason, /실행 중인 작업 1개/);
	assert.match(blockedResult.reason, /timeout\(예: 300000\)/);
	const ok = await a.ask({ question: "승인할까요?", timeout: 300_000 });
	assert.equal(ok.filter((r) => r && r.block).length, 0, "a bounded timeout passes while the child runs");
	const none = await a.ask({ question: "승인할까요?" });
	assert.ok(none.some((r) => r && r.block), "the next unbounded call is blocked again");
	// The child finishes but stays open (idle-open): a completed task is not work in flight.
	await until(() => a.sent.length >= 1, 15000);
	assert.equal(a.sent[0].details.tasks[0].status, "completed");
	const afterDone = await a.ask({ question: "승인할까요?" });
	assert.equal(afterDone.filter((r) => r && r.block).length, 0, "a finished (idle-open) child does not block");
	await a.fire("session_shutdown", { reason: "quit" });
});

test("through the factory: a child waiting out its automatic retry blocks an ask_user without a timeout", async () => {
	const a = await instance();
	await a.fire("session_start", { reason: "startup" });
	// The first attempt fails on p/m (exit 3, no answer), so the real retrier re-queues the task and waits
	// 1.5 s before the fallback attempt. During that wait the task is `queued` but still going to work.
	const id = await a.start("fail-once; sleep:0 look at the change");
	await until(async () => (await a.status(id)) === "queued", 15000);
	const during = await a.ask({ question: "승인할까요?" });
	const blockedDuring = during.find((r) => r && r.block);
	assert.ok(blockedDuring, "blocked while the only child waits to retry");
	assert.match(blockedDuring.reason, /실행 중인 작업 1개/);
	await until(() => a.sent.length >= 1, 20000);
	assert.equal(a.sent[0].details.tasks[0].failures, 1, "the retry succeeded after the queued wait");
	await a.fire("session_shutdown", { reason: "quit" });
});
