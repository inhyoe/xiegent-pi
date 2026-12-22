// Background tasks across /reload (extensions/xiegent-task/index.ts), run through the real extension factory.
// pi packages are replaced by stubs, and the child `pi` is a fake script that prints one assistant message.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-reload-home-"); // the extension's session store resolves ~ through os.homedir()

// Difficulty routing adds one Jev call per fresh task, which breaks this file's
// exact call-counting (the first call is no longer necessarily the verdict
// check). These tests cover reload mechanics, not routing (see difficulty
// tests), so routing stays off here except in the interaction test at the
// bottom that re-enables it.
process.env.XIEGENT_DIFFICULTY = "off";
// Auto-review is not under test here (see auto-review-loop.test.mjs): leaving it on makes the
// parallel-editing backend test run ~20 failing git rev-parse calls + paired reviewer spawns in the
// non-git temp dir, blowing past the 5 s delivery budget under parallel load.
process.env.XIEGENT_AUTO_REVIEW = "off";

const tmp = tmpDir("xg-reload-");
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
	JSON.stringify({ agents: { reviewer: { model: "p/m" } }, categories: { quick: { description: "quick work", model: "p/limited", fallback: ["p/m"] } }, retries: 0 }),
);
// Fake child: reads the first stdin JSONL line {"id":"p1","type":"prompt","message":"…"},
// waits for "sleep:<ms>" from the prompt message, then reports a passing review.
// Model "p/limited" answers with a provider usage-limit error instead.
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
const limited = process.argv[process.argv.indexOf("--model") + 1] === "p/limited";
setTimeout(() => {
	const message = limited
		? { role: "assistant", content: [], stopReason: "error", errorMessage: "429 Too Many Requests: usage limit reached", provider: "p", model: "limited" }
		: { role: "assistant", content: [{ type: "text", text: process.env.PI_TASK_FILES ? "Done: " + process.env.PI_TASK_FILES + "\\nVerified: " + (/<scope>[\\s\\S]*<\\/scope>/.exec(prompt) ?? [""])[0] : "PASS\\nchecked src/a.ts:1" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };
	process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n", () => process.exit(0));
}, ms);
`,
);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]
// Like pi (no module cache), every instance gets a fresh copy of the module.
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

const HANDOFF = Symbol.for("xiegent.task.handoff");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 5000) => {
	for (const end = Date.now() + ms; !cond(); ) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await sleep(20);
	}
};
const verdict = { answers: { verdict: { type: "choice", choice: "pass_with_evidence", confidence: 0.9 }, grounded: { type: "bool", probability: 0.9 } }, stopReason: "stop" };

/** One extension instance with a fake pi; classify(ctx) decides how its Jev check answers. */
async function instance(classify) {
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	const sent = [];
	const classifyCalls = [];
	const pi = {
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async (m) => sent.push(m),
	};
	factory(pi, { codegraphOpts: { pathDirs: [], log: () => {} } });
	const registry = {
		findOfType: (_type, provider) => (provider === "vercel-ai-gateway" ? { provider } : undefined),
		classify: (...a) => (classifyCalls.push(a), classify()),
	};
	const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd: tmp, modelRegistry: registry };
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx)));
	const start = async (prompt, kind = { subagent_type: "reviewer" }) => {
		const res = await tools.task.execute("call", { description: "review", prompt, single_reason: "one review of one change; nothing to split", ...kind }, undefined, undefined, ctx);
		return /\b(t\d+)\b/.exec(res.content[0].text)[1];
	};
	return { fire, start, sent, classifyCalls, tools, ctx };
}

test("a reviewer's notice does not wait for its Jev check; the check runs once across /reload and its mark reaches task_output", async () => {
	let release;
	const a = await instance(() => new Promise((r) => (release = () => r(verdict))));
	await a.fire("session_start", { reason: "startup" });
	const id = await a.start("sleep:0 review the change");
	await until(() => a.classifyCalls.length === 1 && a.sent.length === 1);
	assert.match(a.sent[0].content, new RegExp(`task_id="${id}" status="completed"`));
	assert.equal(a.sent[0].content.includes("jev:"), false, "the notice went out while the check was in flight");
	await a.fire("session_shutdown", { reason: "reload" });
	const b = await instance(async () => verdict);
	await b.fire("session_start", { reason: "reload" });
	release();
	await sleep(700);
	assert.equal(a.sent.length, 1);
	assert.equal(b.sent.length, 0, "delivered once");
	assert.equal(b.classifyCalls.length, 0, "no second Jev check");
	const out = await b.tools.task_output.execute("call", { task_id: id }, undefined, undefined, b.ctx);
	assert.match(out.content[0].text, /jev:ok/, "the mark arrives later in task_output");
	await b.fire("session_shutdown", { reason: "quit" });
});

test("a child still running at /reload is adopted: one delivery, status lines, task_output, and unique ids", async () => {
	const a = await instance(async () => verdict);
	await a.fire("session_start", { reason: "startup" });
	const id = await a.start("sleep:600 review the change");
	await a.fire("session_shutdown", { reason: "reload" });
	assert.ok(globalThis[HANDOFF], "tasks parked for the next instance");
	const b = await instance(async () => verdict);
	await b.fire("session_start", { reason: "reload" });
	assert.equal(globalThis[HANDOFF], undefined, "handoff taken once");
	const out = await b.tools.task_output.execute("call", { task_id: id }, undefined, undefined, b.ctx);
	assert.match(out.content[0].text, new RegExp(`^${id} agent:reviewer "review" status=running`), "the new instance knows the adopted task");
	await until(() => b.sent.length === 1);
	await sleep(700);
	assert.equal(a.sent.length, 0);
	assert.equal(b.sent.length, 1);
	assert.match(b.sent[0].content, new RegExp(`task_id="${id}" status="completed"`));
	assert.equal(b.classifyCalls.length, 1, "the Jev check runs once, in the new instance");
	const id2 = await b.start("sleep:0 review again");
	assert.equal(Number(id2.slice(1)), Number(id.slice(1)) + 1, "ids continue after adoption");
	await until(() => b.sent.length === 2);
	assert.match(b.sent[1].content, new RegExp(`task_id="${id2}"`));
	await b.fire("session_shutdown", { reason: "quit" });
});

test("two reloads in a row still deliver once, from the newest instance", async () => {
	const a = await instance(async () => verdict);
	await a.fire("session_start", { reason: "startup" });
	await a.start("sleep:800 review the change");
	await a.fire("session_shutdown", { reason: "reload" });
	const b = await instance(async () => verdict);
	await b.fire("session_start", { reason: "reload" });
	await b.fire("session_shutdown", { reason: "reload" });
	const c = await instance(async () => verdict);
	await c.fire("session_start", { reason: "reload" });
	await until(() => c.sent.length === 1);
	await sleep(700);
	assert.deepEqual([a.sent.length, b.sent.length, c.sent.length], [0, 0, 1]);
	await c.fire("session_shutdown", { reason: "quit" });
});

test("other shutdown reasons still cancel running children", async () => {
	const a = await instance(async () => verdict);
	await a.fire("session_start", { reason: "startup" });
	const id = await a.start("sleep:3000 review the change");
	await a.fire("session_shutdown", { reason: "quit" });
	assert.equal(globalThis[HANDOFF], undefined);
	await sleep(600);
	const out = await a.tools.task_output.execute("call", { task_id: id }, undefined, undefined, a.ctx);
	assert.match(out.content[0].text, /cancelled/);
	assert.equal(a.sent.length, 0);
});

test("a Jev check that ends after a non-reload shutdown sends nothing more through the stale instance", async () => {
	let release;
	const a = await instance(() => new Promise((r) => (release = () => r(verdict))));
	await a.fire("session_start", { reason: "startup" });
	await a.start("sleep:0 review the change");
	await until(() => a.classifyCalls.length === 1 && a.sent.length === 1);
	await a.fire("session_shutdown", { reason: "new" });
	release();
	await sleep(700);
	assert.equal(a.sent.length, 1, "only the notice sent before the shutdown");
	assert.equal(globalThis[HANDOFF], undefined);
});

test("model rests survive /reload: a model that hit a usage limit is skipped by the next instance", async () => {
	const a = await instance(async () => verdict);
	await a.fire("session_start", { reason: "startup" });
	await a.start("sleep:0 do it", { category: "quick" });
	await until(() => a.sent.length === 1);
	assert.equal(a.sent[0].details.tasks[0].failures, 1, "p/limited failed once, then p/m answered");
	await a.fire("session_shutdown", { reason: "reload" });
	const b = await instance(async () => verdict);
	await b.fire("session_start", { reason: "reload" });
	await b.start("sleep:0 do it again", { category: "quick" });
	await until(() => b.sent.length === 1);
	const s = b.sent[0].details.tasks[0];
	assert.equal(s.failures, 0, "the resting model was not tried again");
	assert.equal(s.model, "p/m");
	await b.fire("session_shutdown", { reason: "quit" });
});

test("parallel editing tasks with files and scope: each child gets its files and the others' scopes", async () => {
	const a = await instance(async () => verdict);
	await a.fire("session_start", { reason: "startup" });
	const run = (tasks) => a.tools.task.execute("call", { tasks }, undefined, undefined, a.ctx);
	await run([
		{ description: "part one", prompt: "sleep:0 edit", subagent_type: "backend", files: ["src/a.ts"], scope: "src/a.ts: parseNote only" },
		{ description: "part two", prompt: "sleep:0 edit", subagent_type: "backend", files: ["src/a.ts", "src/new/"], scope: "src/a.ts: renderNote only" },
		{ description: "look", prompt: "sleep:0 look", subagent_type: "reviewer" }, // not editing: no scope needed
	]);
	await until(() => a.sent.length >= 1 && a.sent.flatMap((m) => m.details.tasks).length === 3);
	const out = Object.fromEntries(a.sent.flatMap((m) => m.details.tasks).map((s) => [s.label, s.output]));
	assert.ok(out["part one"].includes(JSON.stringify([path.join(tmp, "src/a.ts")])));
	assert.match(out["part one"], /Your part: src\/a\.ts: parseNote only[\s\S]*- backend: src\/a\.ts: renderNote only/);
	assert.ok(out["part two"].includes(`${path.join(tmp, "src/new")}/`));
	assert.match(out["part two"], /- backend: src\/a\.ts: parseNote only/);
	assert.match(out.look, /^PASS/);
	await a.fire("session_shutdown", { reason: "quit" });
});

test("reload during difficulty routing still delivers once", async () => {
	const prev = process.env.XIEGENT_DIFFICULTY;
	delete process.env.XIEGENT_DIFFICULTY;
	try {
		let release;
		const a = await instance(() => new Promise((r) => (release = () => r(verdict))));
		await a.fire("session_start", { reason: "startup" });
		const started = a.start("sleep:0 review the change"); // stays pending on the routing call
		await until(() => a.classifyCalls.length === 1);
		// The notice waits for no Jev call, so the old instance may deliver it before its shutdown.
		const sentBeforeShutdown = a.sent.length;
		await a.fire("session_shutdown", { reason: "reload" });
		const b = await instance(async () => verdict);
		await b.fire("session_start", { reason: "reload" });
		release();
		const id = await started;
		await until(() => a.sent.length + b.sent.length === 1, 15000);
		await sleep(700);
		assert.equal(a.sent.length, sentBeforeShutdown, "the stale instance must not send");
		assert.equal(a.sent.length + b.sent.length, 1, "exactly one delivery");
		assert.match([...a.sent, ...b.sent][0].content, new RegExp(`task_id="${id}" status="completed"`));
		await b.fire("session_shutdown", { reason: "quit" });
	} finally {
		if (prev === undefined) delete process.env.XIEGENT_DIFFICULTY;
		else process.env.XIEGENT_DIFFICULTY = prev;
	}
});
