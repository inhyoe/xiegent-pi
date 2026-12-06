// runChild in RPC mode (extensions/xiegent-task/child-run.ts): prompt via stdin, settle on
// agent_settled, and the live ChildSession (steer / followUp / close / keepAlive).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createChildState, runChild } from "../extensions/xiegent-task/child-run.ts";

const harness = fs.mkdtempSync(path.join(os.tmpdir(), "xg-child-rpc-"));

// Fake RPC child: reads JSONL commands from stdin, records each to RPC_RECORD, and per prompt
// prints message/turn/agent_end/agent_settled events without exiting (exits on stdin end).
// "WAIT" prompts answer after a delay (so a steer can land mid-run); "FAILPROMPT" answers with a
// failed prompt response and no settle. The fake processes stdin lines serially in arrival order:
// when the line is "buffered steer" it waits 750ms before recording/handling it (and every later
// line queues behind it). The parent can therefore observe the prompt's agent_settled before the
// child has recorded the steer written right after that prompt (settle implies no such ordering),
// while the record still reflects true wire order.
const fake = path.join(harness, "fake-rpc-pi.mjs");
fs.writeFileSync(
	fake,
	[
		'import fs from "node:fs";',
		"const record = process.env.RPC_RECORD;",
		"const startup = process.env.RPC_STARTUP;",
		'try { fs.writeFileSync(startup, JSON.stringify({ argv: process.argv.slice(2), mailbox: process.env.PI_TASK_MAILBOX || "", mailboxExists: !!(process.env.PI_TASK_MAILBOX && fs.existsSync(process.env.PI_TASK_MAILBOX)) })); } catch {}',
		'let buf = "";',
		'const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
		'let queue = Promise.resolve();',
		"const answer = (cmd) => {",
		'  emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });',
		'  const message = { role: "assistant", content: [{ type: "text", text: "answer: " + cmd.message }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'  emit({ type: "turn_start" });',
		'  emit({ type: "message_end", message });',
		'  emit({ type: "turn_end", message, toolResults: [] });',
		'  emit({ type: "agent_end", messages: [message], willRetry: false });',
		'  emit({ type: "agent_settled", aborted: false });',
		"};",
		'process.stdin.on("data", (d) => {',
		"  buf += d.toString();",
		"  let i;",
		'  while ((i = buf.indexOf("\\n")) >= 0) {',
		"    const line = buf.slice(0, i); buf = buf.slice(i + 1);",
		"    queue = queue.then(async () => {",
		"      if (!line.trim()) return;",
		"      let cmd; try { cmd = JSON.parse(line); } catch { return; }",
		'      const recordLine = () => { try { fs.appendFileSync(record, line + "\\n"); } catch {} };',
		'      if (cmd.type === "steer" && cmd.message === "buffered steer") await new Promise((r) => setTimeout(r, 750));',
		'      recordLine();',
		'      if (cmd.type === "prompt") {',
		'      if (String(cmd.message).includes("FAILPROMPT")) emit({ type: "response", id: cmd.id, command: "prompt", success: false, error: "prompt rejected" });',
		'      else if (String(cmd.message).includes("WAITLONG")) setTimeout(() => answer(cmd), 3000);',
		'      else if (String(cmd.message).includes("WAIT")) setTimeout(() => answer(cmd), 300);',
		"      else answer(cmd);",
		"      }",
		"    });",
		"  }",
		"});",
		'process.stdin.on("end", () => process.exit(0));',
		"",
	].join("\n"),
);

let seq = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 3000) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (cond()) return true;
		await sleep(10);
	}
	return cond();
}

/** Starts one runChild against the fake; returns handles to inspect what the child saw. */
function start(prompt, opts, specOver = {}, maxConcurrent = 4) {
	const n = ++seq;
	const record = path.join(harness, `record-${n}.jsonl`);
	const startup = path.join(harness, `startup-${n}.json`);
	process.env.RPC_RECORD = record;
	process.env.RPC_STARTUP = startup;
	const spec = { label: "t", target: "agent:explore", prompt, systemPrompt: "sys", tools: ["read"], cwd: harness, timeoutMs: 10_000, ...specOver };
	const state = createChildState(spec);
	let session;
	const prevArgv1 = process.argv[1];
	process.argv[1] = fake;
	const done = runChild(spec, state, maxConcurrent, undefined, () => {}, { ...opts, onSession: (s) => { session = s; } })
		.finally(() => { process.argv[1] = prevArgv1; });
	return {
		state,
		done,
		get session() { return session; },
		commands: () => (fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
		startup: () => JSON.parse(fs.readFileSync(startup, "utf8")),
	};
}

test("first prompt goes over stdin, run settles on agent_settled without exit, mailbox and comm tools are passed", async () => {
	const r = start("hello rpc", { keepAliveMs: 30_000 });
	await r.done;
	assert.equal(r.state.status, "completed");
	assert.equal(r.state.output, "answer: hello rpc");
	// Prompt delivered as an RPC command, not as a positional argument.
	assert.deepEqual(r.commands()[0], { id: "p1", type: "prompt", message: "hello rpc" });
	const seen = r.startup();
	assert.deepEqual(seen.argv.slice(0, 2), ["--mode", "rpc"]);
	assert.equal(seen.argv.includes("-p"), false);
	assert.equal(seen.argv.includes("hello rpc"), false);
	const tools = seen.argv[seen.argv.indexOf("--tools") + 1];
	assert.ok(tools.split(",").includes("ask_lead"), tools);
	assert.ok(tools.split(",").includes("report_lead"), tools);
	// Settled without exiting: the session is alive and idle, mailbox dir present.
	assert.equal(r.session.alive, true);
	assert.equal(r.session.idle, true);
	assert.ok(r.state.mailbox);
	assert.equal(seen.mailbox, r.state.mailbox);
	assert.equal(seen.mailboxExists, true);
	assert.equal(fs.existsSync(r.state.mailbox), true);
	r.session.close();
});

test("steer during a run is received, and followUp runs a second prompt to a new settle", async () => {
	const r = start("WAIT first", { keepAliveMs: 30_000 });
	assert.equal(await waitFor(() => !!r.session), true);
	await sleep(50);
	assert.equal(r.session.steer("change direction"), true);
	await r.done;
	assert.equal(r.state.output, "answer: WAIT first");
	assert.deepEqual(r.commands().map((c) => c.type), ["prompt", "steer"]);
	assert.equal(r.commands()[1].message, "change direction");
	assert.equal(r.session.idle, true);
	// Steer only applies while a run is active.
	assert.equal(r.session.steer("too late"), false);
	const after = await r.session.followUp("second");
	assert.equal(after, r.state);
	assert.equal(r.state.status, "completed");
	assert.equal(r.state.output, "answer: second");
	assert.deepEqual(r.commands().map((c) => c.type), ["prompt", "steer", "prompt"]);
	r.session.close();
});

test("close ends the process, removes tmpDir, is idempotent, and followUp then rejects", async () => {
	const r = start("to close", { keepAliveMs: 30_000 });
	await r.done;
	const tmpDir = path.dirname(r.state.mailbox);
	assert.equal(fs.existsSync(tmpDir), true);
	r.session.close();
	r.session.close();
	// tmpDir is removed when the child actually exits (stdin end first), not synchronously.
	assert.equal(await waitFor(() => !fs.existsSync(tmpDir), 5000), true);
	assert.equal(await waitFor(() => !r.session.alive), true);
	assert.equal(r.session.idle, false);
	await assert.rejects(() => r.session.followUp("again"), /closed/);
});

test("keepAliveMs=0 closes the child right after the first run", async () => {
	const r = start("one shot", {});
	await r.done;
	assert.equal(r.state.status, "completed");
	const tmpDir = path.dirname(r.state.mailbox);
	assert.equal(await waitFor(() => !fs.existsSync(tmpDir), 5000), true);
	assert.equal(await waitFor(() => !r.session.alive), true);
});

test("idle cap closes the child after keepAliveMs of idleness", async () => {
	const r = start("will idle out", { keepAliveMs: 60 });
	await r.done;
	assert.equal(r.state.status, "completed");
	const tmpDir = path.dirname(r.state.mailbox);
	assert.equal(await waitFor(() => !fs.existsSync(tmpDir)), true);
	assert.equal(await waitFor(() => !r.session.alive), true);
});

test("an idle child holds no semaphore slot: another runChild with maxConcurrent 1 still runs", async () => {
	const first = start("first stays idle", { keepAliveMs: 30_000 }, {}, 1);
	await first.done;
	assert.equal(first.session.idle, true);
	const second = start("second needs the slot", {}, {}, 1);
	let timer;
	const raced = await Promise.race([second.done.then(() => "done"), new Promise((r) => { timer = setTimeout(() => r("blocked"), 3000); })]);
	clearTimeout(timer);
	assert.equal(raced, "done");
	assert.equal(second.state.status, "completed");
	assert.equal(second.state.output, "answer: second needs the slot");
	first.session.close();
});

test("a failed prompt response ends the run as an error", async () => {
	const r = start("FAILPROMPT please", {});
	await r.done;
	assert.equal(r.state.status, "error");
	assert.equal(r.state.error, "prompt rejected");
});

test("a failed run with keepAliveMs > 0 is closed, not kept alive (no leaked process)", async () => {
	const r = start("FAILPROMPT please", { keepAliveMs: 30_000 });
	await r.done;
	assert.equal(r.state.status, "error");
	assert.equal(r.state.error, "prompt rejected");
	assert.equal(await waitFor(() => !fs.existsSync(path.dirname(r.state.mailbox)), 5000), true);
	assert.equal(await waitFor(() => !r.session.alive), true);
	assert.equal(r.session.idle, false);
	assert.equal(r.session.steer("too late"), false);
});

test("steer while a followUp waits for a slot buffers and is sent right after the prompt", async () => {
	const holder = start("holder", { keepAliveMs: 30_000 }, {}, 1);
	await holder.done;
	assert.equal(holder.session.idle, true);
	assert.equal(holder.session.pending, false);
	assert.equal(holder.session.steer("no follow-up"), false);
	const blocker = start("WAITLONG blocker", {}, {}, 1);
	assert.equal(await waitFor(() => blocker.commands().length > 0), true);
	const followed = holder.session.followUp("second prompt");
	assert.equal(holder.session.pending, true);
	assert.equal(holder.session.steer("buffered steer"), true);
	assert.equal(holder.session.pending, true);
	await followed;
	assert.equal(holder.session.pending, false);
	assert.equal(holder.state.status, "completed");
	assert.equal(holder.state.output, "answer: second prompt");
	// Settling is observed via the prompt's events; it does not order the parent after the child
	// process has read the steer line written right after that prompt. Wait for the child's own
	// record of the steer (a genuinely dropped steer times out here) before asserting on it.
	assert.equal(await waitFor(() => holder.commands().length === 3, 5000), true);
	assert.deepEqual(holder.commands().map((c) => c.type), ["prompt", "prompt", "steer"]);
	assert.deepEqual(holder.commands().map((c) => c.message), ["holder", "second prompt", "buffered steer"]);
	await blocker.done;
	holder.session.close();
});

test("closing while a followUp waits drops the buffered steers", async () => {
	const holder = start("holder2", { keepAliveMs: 30_000 }, {}, 1);
	await holder.done;
	const blocker = start("WAITLONG blocker2", {}, {}, 1);
	assert.equal(await waitFor(() => blocker.commands().length > 0), true);
	const followed = holder.session.followUp("never sent");
	assert.equal(holder.session.pending, true);
	assert.equal(holder.session.steer("dropped"), true);
	holder.session.close();
	await assert.rejects(() => followed, /closed/);
	assert.equal(holder.session.pending, false);
	assert.deepEqual(holder.commands().map((c) => c.type), ["prompt"]);
	await blocker.done;
});
