// Model rules for xiegent-task: the admission controller in child-run.ts (per-model concurrency with
// FIFO hand-off), the modelRules config path in spec.ts, and the thinking override in the spawn args.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createChildState, createSlots, runChild, sharedSlots } from "../extensions/xiegent-task/child-run.ts";
import { createRetrier } from "../extensions/xiegent-task/retry.ts";
import { parseTaskConfig } from "../extensions/xiegent-task/spec.ts";

const GEMINI = { match: "gemini", maxConcurrent: 3, thinking: "high" };
const tick = () => new Promise((r) => setImmediate(r));
async function waitFor(cond, ms = 10_000) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (cond()) return true;
		await new Promise((r) => setTimeout(r, 10));
	}
	return cond();
}

// ---- 1. the admission controller ---------------------------------------------------------------

test("slots: a released slot is handed to the queued waiter, never to a late acquirer", async () => {
	const c = createSlots({ maxConcurrent: 1 });
	const a = await c.acquire("openai/gpt-5");
	const order = [];
	const bP = c.acquire("openai/gpt-5").then((s) => { order.push("b"); return s; });
	await tick();
	c.release(a);
	// Arrives in the same tick as the release: the queued waiter already owns the slot.
	const lateP = c.acquire("openai/gpt-5").then((s) => { order.push("late"); return s; });
	await tick();
	assert.deepEqual(order, ["b"], "the queued waiter is served before a late acquirer");
	const b = await bP;
	c.release(b);
	const late = await lateP;
	assert.deepEqual(order, ["b", "late"]);
	c.release(late);
});

test("slots: 5 gemini waiters and 2 others under max 16 -> exactly 3 gemini and both others run", async () => {
	const c = createSlots({ maxConcurrent: 16, rules: [GEMINI] });
	const granted = [];
	const acquire = (m) => c.acquire(m).then((s) => { granted.push(s); return s; });
	const gemini = Array.from({ length: 5 }, (_, i) => acquire(`google/gemini-3-pro-${i}`));
	const others = [acquire("openai/gpt-5"), acquire("anthropic/claude-sonnet")];
	await tick();
	assert.equal(granted.filter((s) => s.rule).length, 3, "at most 3 gemini children run at once");
	assert.equal(granted.filter((s) => !s.rule).length, 2, "unruled children are not held back by the gemini queue");
	const held = granted.find((s) => s.rule);
	c.release(held);
	await tick();
	assert.equal(granted.filter((s) => s.rule).length, 4, "the next gemini waiter is admitted");
	c.release(held); // idempotent: a second release frees nothing
	await tick();
	assert.equal(granted.filter((s) => s.rule).length, 4);
	// Draining: every remaining waiter eventually runs.
	while (granted.length < 7) {
		for (const s of [...granted]) if (granted.length < 7) c.release(s);
		await tick();
	}
	assert.equal(granted.length, 7);
	for (const s of granted) c.release(s);
	await Promise.all([...gemini, ...others]);
});

test("slots: a full global limit blocks every waiter, including one whose rule has room", async () => {
	const c = createSlots({ maxConcurrent: 2, rules: [{ match: "gemini", maxConcurrent: 5 }] });
	const first = await c.acquire("google/gemini-3-pro");
	const second = await c.acquire("openai/gpt-5");
	let third = false;
	const queued = c.acquire("google/gemini-3-flash").then((s) => { third = true; return s; });
	await tick();
	assert.equal(third, false, "global limit 2 is reached by an unruled child too");
	c.release(first);
	const granted = await queued;
	assert.equal(third, true);
	c.release(granted);
	c.release(second);
});

test("slots: aborting a queued waiter frees no slot and leaves no stale waiter", async () => {
	const c = createSlots({ maxConcurrent: 1 });
	const holder = await c.acquire("openai/gpt-5");
	const ac = new AbortController();
	const queued = c.acquire("openai/gpt-5", ac.signal);
	await tick();
	ac.abort();
	await assert.rejects(() => queued, /aborted/);
	let admitted = 0;
	const next = c.acquire("openai/gpt-5").then((s) => { admitted++; return s; });
	await tick();
	assert.equal(admitted, 0, "the aborted waiter did not release the holder's slot");
	c.release(holder);
	const token = await next;
	assert.equal(admitted, 1);
	c.release(token);
});

test("slots: a token whose waiter was aborted right after the grant releases exactly once", async () => {
	const c = createSlots({ maxConcurrent: 1 });
	const holder = await c.acquire("openai/gpt-5");
	const ac = new AbortController();
	const queued = c.acquire("openai/gpt-5", ac.signal);
	await tick();
	c.release(holder); // grants `queued` synchronously
	const token = await queued;
	ac.abort(); // the grant already happened: the abort frees nothing
	await tick();
	c.release(token);
	c.release(token); // double release must not free two slots
	const admitted = [];
	const p1 = c.acquire("openai/gpt-5").then((s) => { admitted.push(s); return s; });
	const p2 = c.acquire("openai/gpt-5").then((s) => { admitted.push(s); return s; });
	await tick();
	assert.equal(admitted.length, 1, "exactly one slot was freed");
	c.release(admitted[0]);
	await tick();
	assert.equal(admitted.length, 2);
	c.release(admitted[1]);
	await Promise.all([p1, p2]);
});

// ---- 1b. the process-wide controller: limits are updated in place, never rebuilt -------------------

test("slots: a limit/rule change keeps the same pool, so a new child cannot overtake a queued one", async () => {
	const c = createSlots({ maxConcurrent: 1, rules: [{ match: "gemini", maxConcurrent: 1, thinking: "high" }] });
	const a = await c.acquire("google/gemini-3-pro");
	const granted = [];
	const bP = c.acquire("google/gemini-3-pro").then((s) => { granted.push("B"); return s; });
	await tick();
	assert.deepEqual(granted, []);
	// The reviewer's case: the next config differs only in the rule's thinking level.
	c.update({ rules: [{ match: "gemini", maxConcurrent: 1, thinking: "medium" }] });
	const cP = c.acquire("google/gemini-3-pro").then((s) => { granted.push("C"); return s; });
	await tick();
	assert.deepEqual(granted, [], "C must not run while A holds the only gemini slot");
	c.release(a);
	await tick();
	assert.deepEqual(granted, ["B"], "B was queued first, so B is served before C");
	c.release(await bP);
	await tick();
	assert.deepEqual(granted, ["B", "C"]);
	c.release(await cP);
});

test("slots: raising a limit in place grants the waiting children at once, in FIFO order", async () => {
	const c = createSlots({ maxConcurrent: 16, rules: [{ match: "gemini", maxConcurrent: 1 }] });
	const a = await c.acquire("google/gemini-3-pro");
	const granted = [];
	const queued = ["one", "two"].map((name) => c.acquire(`google/gemini-3-${name}`).then((s) => { granted.push(name); return s; }));
	await tick();
	assert.deepEqual(granted, []);
	c.update({ rules: [{ match: "gemini", maxConcurrent: 3 }] });
	await tick();
	assert.deepEqual(granted, ["one", "two"], "the raised limit admits the queue in arrival order");
	c.release(a);
	for (const s of await Promise.all(queued)) c.release(s);
});

test("slots: lowering a limit never preempts a running child, it only delays new grants", async () => {
	const c = createSlots({ maxConcurrent: 16, rules: [{ match: "gemini", maxConcurrent: 3 }] });
	const running = await Promise.all(["a", "b", "c"].map((n) => c.acquire(`google/gemini-3-${n}`)));
	c.update({ rules: [{ match: "gemini", maxConcurrent: 1 }] });
	const granted = [];
	const queued = c.acquire("google/gemini-3-d").then((s) => { granted.push("d"); return s; });
	await tick();
	assert.deepEqual(granted, [], "the new limit blocks the next child");
	c.release(running[0]);
	await tick();
	assert.deepEqual(granted, [], "two of the three running children still exceed the new limit of 1");
	c.release(running[1]);
	c.release(running[2]);
	const d = await queued;
	assert.deepEqual(granted, ["d"], "the waiters resume once the running count is under the new limit");
	c.release(d);
});

test("runChild: a changed modelRules config does not let a new child overtake a queued one", async () => {
	// A holds the only slot (gemini limit 1), B queues behind it, and C starts after a config whose
	// gemini rule differs only in its thinking level. C must not run before B.
	const record = newRecord("overtake");
	const limits = { maxConcurrent: 1, rules: [{ match: "gemini", maxConcurrent: 1, thinking: "high" }] };
	const a = startChild({ model: "google/gemini-3-pro", prompt: "a" }, { keepAliveMs: 30_000, modelRules: limits.rules });
	await a.done;
	assert.equal(a.state.status, "completed");
	// A is idle again but still holds the process-wide controller's slot until it is released: reacquire one
	// for A by running a follow-up that is granted, then queue B behind it.
	const shared = sharedSlots();
	shared.update({ maxConcurrent: 1, rules: limits.rules });
	const held = await shared.acquire("google/gemini-3-pro");
	const b = startChild({ model: "google/gemini-3-pro", prompt: "b" }, { modelRules: limits.rules });
	assert.equal(await waitFor(() => b.state.status === "queued"), true);
	const c = startChild({ model: "google/gemini-3-pro", prompt: "c" }, { modelRules: [{ match: "gemini", maxConcurrent: 1, thinking: "medium" }] });
	await tick();
	assert.equal(recordOf(record).length, 1, "C must not spawn while A holds the only gemini slot");
	assert.equal(b.state.status, "queued", "B is still queued behind A");
	assert.equal(c.state.status, "queued", "C did not overtake B");
	shared.release(held);
	const bOut = await b.done;
	assert.equal(bOut.output, "gemini answer");
	const cOut = await c.done;
	assert.equal(cOut.output, "gemini answer");
	const seen = recordOf(record);
	assert.equal(seen.length, 3);
	a.session.close();
});

test("runChild: two module copies share one process-wide controller", async () => {
	// The SDK loads extensions with separate jiti loaders (moduleCache: false), so /reload builds a second
	// module instance. Both copies must see the same controller: a slot taken through one is taken for the other.
	const other = await import("../extensions/xiegent-task/child-run.ts?second-copy");
	assert.notEqual(other.createSlots, createSlots, "a separate module instance (distinct function identity)");
	assert.equal(other.sharedSlots(), sharedSlots(), "both copies resolve to the same controller object");
	const c = sharedSlots();
	c.update({ maxConcurrent: 1, rules: [{ match: "gemini", maxConcurrent: 1 }] });
	const held = await other.sharedSlots().acquire("google/gemini-3-pro");
	let granted = false;
	const queued = sharedSlots().acquire("google/gemini-3-pro").then((s) => { granted = true; return s; });
	await tick();
	assert.equal(granted, false, "the slot taken through the other copy blocks this one");
	c.release(held);
	const token = await queued;
	assert.equal(granted, true);
	c.release(token);
});

// ---- 2. runChild: follow-ups, fallbacks, and the thinking override ------------------------------

const harness = fs.mkdtempSync(path.join(os.tmpdir(), "xg-model-rules-"));
// Fake RPC child: records its argv (model, thinking) and answers gemini prompts with text, every other
// model with a usage-limit error, so a retry falls through to the next model in the chain.
const fake = path.join(harness, "fake-model-child.mjs");
fs.writeFileSync(
	fake,
	[
		'import fs from "node:fs";',
		"const argv = process.argv.slice(2);",
		'const model = argv[argv.indexOf("--model") + 1] || "";',
		'try { fs.appendFileSync(process.env.MODEL_RECORD, JSON.stringify({ argv, model }) + "\\n"); } catch {}',
		'let buf = "";',
		'const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
		"const answer = (cmd, text, stopReason, errorMessage) => {",
		'  emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });',
		'  const message = { role: "assistant", content: [{ type: "text", text }], stopReason, provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		"  if (errorMessage) message.errorMessage = errorMessage;",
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
		"    if (!line.trim()) continue;",
		"    let cmd; try { cmd = JSON.parse(line); } catch { continue; }",
		'    if (cmd.type !== "prompt") continue;',
		'    if (/gemini/i.test(model)) answer(cmd, "gemini answer", "stop");',
		'    else answer(cmd, "limit hit", "error", "429 rate limit exceeded");',
		"  }",
		"});",
		'process.stdin.on("end", () => process.exit(0));',
		"",
	].join("\n"),
);

const recordOf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const newRecord = (name) => {
	const file = path.join(harness, `${name}-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`);
	process.env.MODEL_RECORD = file;
	return file;
};
const specOf = (over = {}) => ({ label: "t", target: "agent:explore", prompt: "go", systemPrompt: "sys", tools: ["read"], cwd: harness, timeoutMs: 20_000, ...over });
/** Starts one runChild against the fake child; process.argv[1] stays fake for the whole run. */
function startChild(over, opts) {
	const spec = specOf(over);
	const state = createChildState(spec);
	let session;
	const prevArgv = process.argv[1];
	process.argv[1] = fake;
	const done = runChild(spec, state, 16, undefined, () => {}, { ...opts, onSession: (s) => { session = s; } }).finally(() => {
		process.argv[1] = prevArgv;
	});
	return { spec, state, done, get session() { return session; } };
}

test("runChild: a follow-up on an idle gemini child waits for a rule slot, and close removes the waiter", async () => {
	const c = createSlots({ maxConcurrent: 16, rules: [{ match: "gemini", maxConcurrent: 1, thinking: "high" }] });
	newRecord("followup");
	const r = startChild({ model: "google/gemini-3-pro", prompt: "first" }, { keepAliveMs: 30_000, slots: c });
	await r.done;
	assert.equal(r.state.status, "completed");
	assert.equal(r.session.idle, true, "an idle child holds no slot");
	const holder = await c.acquire("google/gemini-3-pro"); // the only gemini slot is taken again
	const followed = r.session.followUp("second");
	assert.equal(r.session.pending, true);
	assert.equal(r.state.status, "queued", "a follow-up waiting for a slot shows as queued");
	r.session.close();
	await assert.rejects(() => followed, /closed/);
	assert.equal(r.session.pending, false);
	assert.equal(r.state.status, "completed", "a follow-up that never started leaves the last status alone");
	c.release(holder);
	// The closed waiter left the queue: the next gemini acquirer is admitted at once.
	const next = await c.acquire("google/gemini-3-pro");
	c.release(next);
	assert.equal(await waitFor(() => !r.session.alive), true);
});

test("runChild: a fallback from an unruled model into gemini waits for a gemini slot", async () => {
	const c = createSlots({ maxConcurrent: 16, rules: [{ match: "gemini", maxConcurrent: 1 }] });
	const holder = await c.acquire("google/gemini-3-pro");
	const record = newRecord("fallback");
	const retrier = createRetrier({ runChild, rests: new Map(), maskModel: (m) => m });
	const spec = specOf({ model: "openai/gpt-5", fallback: ["google/gemini-3-pro"] });
	const state = createChildState(spec);
	let finished = false;
	const prevArgv = process.argv[1];
	process.argv[1] = fake;
	const run = retrier
		.runWithRetry(spec, state, 16, 0, undefined, () => {}, { slots: c })
		.then((s) => { finished = true; return s; })
		.finally(() => { process.argv[1] = prevArgv; });
	assert.equal(await waitFor(() => state.failures === 1 && state.status === "queued"), true, "the gemini attempt is queued");
	assert.equal(finished, false);
	assert.deepEqual(recordOf(record).map((s) => s.model), ["openai/gpt-5"], "the gemini attempt has not spawned while the slot is taken");
	c.release(holder);
	const out = await run;
	assert.equal(out.status, "completed");
	assert.equal(out.output, "gemini answer");
	assert.deepEqual(recordOf(record).map((s) => s.model), ["openai/gpt-5", "google/gemini-3-pro"]);
});

test("runChild: a gemini child runs with --thinking high even when the task asked for medium", async () => {
	const c = createSlots({ maxConcurrent: 16, rules: [{ match: "Gemini", maxConcurrent: 3, thinking: "high" }] });
	const record = newRecord("args-gemini");
	const r = startChild({ model: "google/gemini-3-pro", thinking: "medium" }, { slots: c });
	await r.done;
	assert.equal(r.state.status, "completed");
	const [seen] = recordOf(record);
	assert.equal(seen.argv[seen.argv.indexOf("--thinking") + 1], "high");
	assert.equal(r.state.thinking, "high");
});

test("runChild: a non-gemini child keeps its thinking level and ignores the gemini limit", async () => {
	const c = createSlots({ maxConcurrent: 16, rules: [{ match: "gemini", maxConcurrent: 1, thinking: "high" }] });
	const holder = await c.acquire("google/gemini-3-pro");
	const record = newRecord("args-other");
	const r = startChild({ model: "openai/gpt-5", thinking: "medium" }, { slots: c });
	await r.done; // runs to its end while the only gemini slot stays taken
	const [seen] = recordOf(record);
	assert.equal(seen.argv[seen.argv.indexOf("--thinking") + 1], "medium");
	assert.equal(r.state.thinking, "medium");
	c.release(holder);
});

// ---- 3. the modelRules config path -------------------------------------------------------------

test("config: modelRules parses valid entries", () => {
	const { config, warnings } = parseTaskConfig({ modelRules: [{ match: "gemini", maxConcurrent: 3, thinking: "high" }, { match: "gpt-", maxConcurrent: 2 }] });
	assert.deepEqual(warnings, []);
	assert.deepEqual(config.modelRules, [{ match: "gemini", maxConcurrent: 3, thinking: "high" }, { match: "gpt-", maxConcurrent: 2 }]);
	assert.deepEqual(parseTaskConfig({}).config.modelRules, []);
});

test("config: invalid modelRules entries are dropped with a warning", () => {
	const { config, warnings } = parseTaskConfig({
		modelRules: [
			{ match: "gemini", maxConcurrent: 0 },
			{ match: "gemini", maxConcurrent: -1 },
			{ match: "gemini", maxConcurrent: 1.5 },
			{ match: "gemini", maxConcurrent: "3" },
			{ match: "", maxConcurrent: 3 },
		],
	});
	assert.deepEqual(config.modelRules, []);
	assert.equal(warnings.length, 5, warnings.join("\n"));
	assert.deepEqual(
		warnings.map((w) => w.split(" ")[0]),
		["config.modelRules[0].maxConcurrent:", "config.modelRules[1].maxConcurrent:", "config.modelRules[2].maxConcurrent:", "config.modelRules[3].maxConcurrent:", "config.modelRules[4].match:"],
	);
});
