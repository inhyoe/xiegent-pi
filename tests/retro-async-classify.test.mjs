// #177 (docs/specs/2026-12-06-retro-async-classify-design.md): with a classifier, retro judges the prompt in the
// background. before_agent_start does not wait; fixing tools and `memory` wait for the judgment in tool_call; the
// instruction goes in at the run's agent_before_settle (or, after an aborted run, at the next before_agent_start);
// pi.sendMessage is never used. Real factory (extensions/xiegent-memory/retro/index.ts), a fake pi that records
// sendMessage, and a fake classifier registry whose answers the test releases by hand.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import registerRetro from "../extensions/xiegent-memory/retro/index.ts";
import { syncOrcaWorkerFromPrompt } from "../extensions/shared/orca-worker.ts";
import { BLOCK_REASON, RETRO_MARKER } from "../extensions/xiegent-memory/retro/retro.ts";
import { applyBatch, ensureRepo } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const ENV_KEYS = ["XIEGENT_RETRO", "PI_TASK_DEPTH", "XIEGENT_MEMORY_HOME", "XIEGENT_MEMORY_CONSENT", "XIEGENT_ORCA_WORKER"];
let saved = {};
beforeEach(() => {
	saved = {};
	for (const k of ENV_KEYS) saved[k] = process.env[k];
	process.env.XIEGENT_RETRO = "on"; // the gate is opt-in
	delete process.env.PI_TASK_DEPTH;
	process.env.XIEGENT_MEMORY_CONSENT = "off";
});
afterEach(() => {
	for (const k of ENV_KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
});

const POINTED = "Action 거의다 실패했는데 왜 또 이러냐?";
const PLAIN = "설정 화면의 렌더링 지연을 없애줘. 대상 파일은 src/settings.ts이다.";
const GOOD_TEXT = "문제: 저장이 실패하는데 성공이라 했다. 왜 놓쳤나: 읽기 확인이 없었다. 다음엔: 저장 후 읽어 검증한다. 원인 위치: skills/retro/SKILL.md.";

/** A classifier whose calls wait until the test answers them, in call order. */
function manualRegistry() {
	const queue = [];
	const registry = {
		findOfType: (_type, provider) => (provider === "commandcode" ? { provider, id: "typesafe/jev" } : undefined),
		classify: () => new Promise((resolve) => queue.push(resolve)),
	};
	const answer = (p) => {
		const resolve = queue.shift();
		assert.ok(resolve, "no classification is waiting");
		resolve({ stopReason: "stop", answers: { pointed: { probability: p } } });
	};
	return { registry, answer, waiting: () => queue.length };
}

function setup() {
	const home = tmpDir("retro-async-home-");
	const cwd = tmpDir("retro-async-cwd-");
	ensureRepo(home);
	process.env.XIEGENT_MEMORY_HOME = home;
	const handlers = {};
	const sent = [];
	registerRetro({ on: (name, fn) => (handlers[name] = fn), sendMessage: (...a) => void sent.push(a) });
	const reg = manualRegistry();
	const ctx = { cwd, modelRegistry: reg.registry };
	const start = (prompt) => handlers.before_agent_start({ prompt, messageType: "user" }, ctx);
	const tool = (toolName, input, id = `${toolName}-${Math.random()}`) => handlers.tool_call({ toolName, input, toolCallId: id }, ctx);
	const settle = (entries = []) => handlers.agent_before_settle({ entries, outcome: "completed" }, ctx);
	return { home, cwd, handlers, sent, reg, ctx, start, tool, settle };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
/** True when the promise is still pending after the microtask queue drains. */
async function stillPending(promise) {
	let done = false;
	promise.then(
		() => (done = true),
		() => (done = true),
	);
	await tick();
	await tick();
	return !done;
}
const isInjection = (entry) => entry?.customType === "xiegent-retro" && entry?.display === false && String(entry?.content).startsWith(RETRO_MARKER);

test("R1: before_agent_start returns at once while the classifier is still judging", async () => {
	const s = setup();
	const t0 = Date.now();
	assert.equal(await s.start(POINTED), undefined);
	assert.ok(Date.now() - t0 < 100, `before_agent_start took ${Date.now() - t0} ms`);
	assert.equal(s.reg.waiting(), 1, "the judgment started");
	s.reg.answer(0.95);
	await tick();
	assert.equal(s.sent.length, 0);
});

test("R2: a 지적 goes in at agent_before_settle with the earlier entries kept, once", async () => {
	const s = setup();
	await s.start(POINTED);
	s.reg.answer(0.95);
	await tick();
	const other = { type: "custom_message", customType: "other-ext", content: "x", display: false };
	const out = await s.settle([other]);
	assert.equal(out.continue, true);
	assert.equal(out.entries.length, 2);
	assert.deepEqual(out.entries[0], other);
	assert.equal(out.entries[1].type, "custom_message");
	assert.ok(isInjection(out.entries[1]), JSON.stringify(out.entries[1]));
	assert.equal(await s.settle([]), undefined, "the continuation run does not get it again");
	assert.equal(await s.start(PLAIN), undefined, "nor does the next prompt");
	assert.equal(s.sent.length, 0);
});

test("R2: a run that ends before the judgment waits for it at agent_before_settle", async () => {
	const s = setup();
	await s.start(POINTED);
	const settling = s.settle([]);
	assert.equal(await stillPending(settling), true, "agent_before_settle waits for the judgment");
	s.reg.answer(0.95);
	const out = await settling;
	assert.ok(isInjection(out?.entries?.at(-1)));
	assert.equal(s.sent.length, 0);
});

test("R2: a plain prompt puts nothing in", async () => {
	const s = setup();
	await s.start(PLAIN);
	s.reg.answer(0.02);
	await tick();
	assert.equal(await s.settle([]), undefined);
	assert.equal(await s.tool("edit", { path: "a.ts" }), undefined);
	assert.equal(s.sent.length, 0);
});

test("R2: a 지적 run that was aborted (no agent_before_settle) gets the instruction from the next prompt", async () => {
	const s = setup();
	await s.start(POINTED);
	s.reg.answer(0.95);
	await tick();
	const next = await s.start("계속 진행해 주세요 지금 바로");
	assert.ok(isInjection(next?.message), JSON.stringify(next));
	assert.equal(await s.settle([]), undefined, "taken: agent_before_settle does not add a second copy");
	assert.equal(s.sent.length, 0);
});

test("R2: a retro saved during the run puts nothing in at settle, nor at the next prompt after an abort", async () => {
	for (const aborted of [false, true]) {
		const s = setup();
		await s.start(POINTED);
		s.reg.answer(0.95);
		await tick();
		assert.equal((await s.tool("edit", { path: "a.ts" }))?.block, true);
		const target = `notes/retro-2026-12-06-async-${aborted ? "a" : "b"}.md`;
		await applyBatch(s.home, [{ scope: "project", target, action: "add", text: GOOD_TEXT, cwd: s.cwd }]);
		await s.tool("memory", { action: "add", scope: "project", target, text: GOOD_TEXT }, "save");
		await s.handlers.tool_result({ toolName: "memory", toolCallId: "save", isError: false, content: [{ type: "text", text: "Saved" }] }, s.ctx);
		assert.equal(await s.tool("edit", { path: "a.ts" }), undefined, "released");
		if (!aborted) assert.equal(await s.settle([]), undefined, "no instruction after the save");
		assert.equal(await s.start("계속 진행해 주세요 지금 바로"), undefined, `aborted=${aborted}: no instruction at the next prompt`);
		assert.equal(s.sent.length, 0);
	}
});

test("R3: an edit during the judgment waits for it, then is blocked on a 지적", async () => {
	const s = setup();
	await s.start(POINTED);
	const edit = s.tool("edit", { path: "a.ts" });
	assert.equal(await stillPending(edit), true, "the edit waits");
	s.reg.answer(0.95);
	const v = await edit;
	assert.equal(v?.block, true);
	assert.equal(v.reason, BLOCK_REASON);
	assert.equal(s.sent.length, 0);
});

test("R3: an edit during the judgment passes when the prompt is not a 지적", async () => {
	const s = setup();
	await s.start(POINTED);
	const edit = s.tool("edit", { path: "a.ts" });
	s.reg.answer(0.05);
	assert.equal(await edit, undefined);
	assert.equal(s.sent.length, 0);
});

test("R3: a read during the judgment does not wait", async () => {
	const s = setup();
	await s.start(POINTED);
	const read = s.tool("read", { path: "a.ts" });
	assert.equal(read, undefined, "read is judged at once (no promise), not held");
	s.reg.answer(0.95);
	await tick();
	assert.equal(s.sent.length, 0);
});

test("R3: a replace of an older retro note during the judgment is not a release, and the edit stays blocked", async () => {
	const s = setup();
	const target = "notes/retro-2026-11-22-stale.md";
	await applyBatch(s.home, [{ scope: "project", target, action: "add", text: `${GOOD_TEXT}\n처방·반증: 미검증`, cwd: s.cwd }]);
	await s.start(POINTED);
	const input = { action: "replace", scope: "project", target, old: "미검증", text: "검증됨" };
	const call = s.tool("memory", input, "stale");
	assert.equal(await stillPending(call), true, "memory waits for the judgment");
	s.reg.answer(0.95);
	assert.equal(await call, undefined);
	await applyBatch(s.home, [{ scope: "project", target, action: "replace", old: "미검증", text: "검증됨", cwd: s.cwd }]);
	const out = await s.handlers.tool_result({ toolName: "memory", toolCallId: "stale", isError: false, content: [{ type: "text", text: "Replaced" }] }, s.ctx);
	assert.match(out?.content?.at(-1)?.text ?? "", /does not count/);
	assert.equal((await s.tool("edit", { path: "a.ts" }))?.block, true);
	assert.equal(s.sent.length, 0);
});

test("R4: a switch to Orca worker mode after an aborted 지적 run gets no instruction and ends the pending retro", async () => {
	const s = setup();
	await s.start(POINTED);
	// Mid-session, worker mode comes from the environment (a prompt only switches it on as the session's first one).
	process.env.XIEGENT_ORCA_WORKER = "on";
	try {
		const worker = s.start("Task ID: task_9\n이 작업을 단독으로 처리한다.");
		assert.equal(await stillPending(worker), true, "the worker prompt waits for the previous judgment");
		s.reg.answer(0.95);
		assert.equal(await worker, undefined);
		assert.equal(s.sent.length, 0);
	} finally {
		process.env.XIEGENT_ORCA_WORKER = "off";
		syncOrcaWorkerFromPrompt("", process.env);
	}
	// Back in lead mode the pending retro is gone: an edit passes.
	assert.equal(await s.tool("edit", { path: "a.ts" }), undefined);
});

test("R4: a skip reply that arrives while the 지적 is still being judged gets no instruction and releases the gate", async () => {
	const s = setup();
	await s.start(POINTED);
	const skip = s.start("회고 스킵하고 진행해");
	assert.equal(await stillPending(skip), true, "the skip reply waits for the previous judgment");
	s.reg.answer(0.95);
	assert.equal(await skip, undefined);
	assert.equal(await s.tool("edit", { path: "a.ts" }), undefined);
	assert.equal(await s.settle([]), undefined);
	assert.equal(s.sent.length, 0);
});

test("R4: a 지적 judged before session_shutdown is not put in at agent_before_settle afterwards", async () => {
	const s = setup();
	await s.start(POINTED);
	s.reg.answer(0.95);
	await tick();
	await s.handlers.session_shutdown({ type: "session_shutdown" }, s.ctx);
	assert.equal(await s.settle([]), undefined, "agent_before_settle checks dead on its own");
	assert.equal(s.sent.length, 0);
});

test("R4: after session_shutdown neither path puts the instruction in", async () => {
	const s = setup();
	await s.start(POINTED);
	const next = s.start("계속 진행해 주세요 지금 바로");
	await s.handlers.session_shutdown({ type: "session_shutdown" }, s.ctx);
	s.reg.answer(0.95);
	assert.equal(await next, undefined, "the waiting before_agent_start returns nothing");
	assert.equal(await s.settle([]), undefined);
	assert.equal(s.sent.length, 0);
});
