// Issue #1 PR4 (docs/specs/2026-12-08-gate-light-followups-design.md, Requirement 10 a/c/d/e): late verdicts,
// the XIEGENT_DIFFICULTY switch, Orca worker prompts and the U+2028 guard. Every case drives the REAL gate factory
// through its before_agent_start and tool_call handlers. 10-b (MIN_SECOND_ROUND_MS) is pinned by the existing
// "R5 잔여 499/500ms" test in parallel-gate-light.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { resetOrcaWorker } from "../extensions/shared/orca-worker.ts";
import xiegentGate from "../extensions/xiegent-guard/gate/index.ts";

const REPO = fileURLToPath(new URL("../", import.meta.url));
const PLAN_REASON = /Call parallel_plan first/;
const REQUEST = "src 안의 작은 버그를 고쳐줘, 대상은 몇 파일 되지 않아";
const SMALL = "rename the variable foo to bar in util.js";

const scratchDirs = [];
after(() => {
	resetOrcaWorker();
	for (const d of scratchDirs) fs.rmSync(d, { recursive: true, force: true });
});

function scratch() {
	const d = fs.realpathSync(fs.mkdtempSync(path.join(REPO, "light-extra-test-")));
	scratchDirs.push(d);
	fs.mkdirSync(path.join(d, "src"));
	return d;
}
const tick = async () => {
	await new Promise((r) => setImmediate(r));
	await new Promise((r) => setImmediate(r));
};
const light = () => ({ thinking: "medium", tier: "ordinary", confidence: 0.9, risky: false, tierProbs: { mechanical: 0.7, ordinary: 0.2, hard: 0.1 }, hardReported: true, log: "jev fake" });
function deferred() {
	let resolve;
	const promise = new Promise((r) => {
		resolve = r;
	});
	return { promise, resolve };
}
function fakeClock(start = 10_000) {
	let t = start;
	return { now: () => t, advance: (ms) => { t += ms; } };
}
/** "work" is `p` for a task message and 0.05 for the replies (yes, go on); "separate" never says separate. */
const askAll = (p) => async (context) => (context.questions.work ? { stopReason: "stop", answers: { work: { probability: /^(yes|go on)$/.test(context.state.text) ? 0.05 : p } } } : { stopReason: "stop", answers: { separate: { probability: 0 } } });
/** Classifier answering from a queue (a promise entry is a held verdict; the last repeats); records its inputs. */
function queueClassify(answers) {
	const seen = [];
	let i = 0;
	const fn = async (text) => {
		seen.push(text);
		return answers[Math.min(i++, answers.length - 1)];
	};
	fn.seen = seen;
	return fn;
}

function wire(opts, registry = { fakeRegistry: true }) {
	const handlers = {};
	const ctx = { cwd: scratch(), hasUI: true, ui: { setStatus() {} }, modelRegistry: registry };
	xiegentGate({ on: (name, h) => { (handlers[name] ??= []).push(h); return () => {}; }, registerTool() {} }, { env: {}, ...opts });
	assert.equal(handlers.before_agent_start?.length, 1);
	let n = 0;
	return {
		promptNoFlush: (prompt) => handlers.before_agent_start[0]({ prompt, systemPromptOptions: { promptGuidelines: [] } }, ctx),
		prompt: async (prompt) => {
			handlers.before_agent_start[0]({ prompt, systemPromptOptions: { promptGuidelines: [] } }, ctx);
			await tick();
		},
		edit: (p) => handlers.tool_call[0]({ toolName: "edit", input: { path: p, oldText: "x", newText: "y" }, toolCallId: `c${++n}` }, ctx),
	};
}

/**
 * A: light task, two files edited. B: a new task whose verdict is held and arrives `arrivalMs` after the prompt.
 * C: a follow-up ("yes") rated light at once. Returns C's combined classifier input and which of 4 more edits passed.
 */
async function lateScenario(arrivalMs) {
	const held = deferred(), clock = fakeClock();
	const classify = queueClassify([light(), held.promise, light()]);
	const g = wire({ classify, classifyContext: askAll(0.95), now: clock.now });
	await g.prompt(REQUEST);
	assert.equal(await g.edit("src/a.ts"), undefined);
	assert.equal(await g.edit("src/b.ts"), undefined);
	g.promptNoFlush(SMALL);
	clock.advance(arrivalMs);
	held.resolve(light());
	await tick();
	await g.prompt("yes");
	const allowed = [];
	for (const f of ["c", "d", "e", "f"]) allowed.push((await g.edit(`src/${f}.ts`)) === undefined);
	return { combinedInput: classify.seen.at(-1), allowed };
}

test("10-a 늦은 판정: 3000ms는 수락(기억·파일 수 갱신), 3001ms는 둘 다 도착 전과 같다", async () => {
	const onTime = await lateScenario(3000);
	assert.equal(onTime.combinedInput, `${SMALL}\n---\nyes`, "accepted: the new task is the anchor");
	assert.deepEqual(onTime.allowed, [true, true, true, false], "accepted new task cleared the count of A");

	const late = await lateScenario(3001);
	assert.equal(late.combinedInput, `${REQUEST}\n---\n${SMALL}\n---\nyes`, "late: memory is as before the verdict arrived");
	assert.deepEqual(late.allowed, [true, false, false, false], "late: a,b stay counted: 3rd allowed, 4th blocked");
});

test("10-a 두 번 연속 늦은 판정: 기억은 도착 전 그대로, 편집은 계속 차단", async () => {
	const heldB = deferred(), heldC = deferred(), clock = fakeClock();
	const classify = queueClassify([light(), heldB.promise, heldC.promise, light()]);
	const g = wire({ classify, classifyContext: askAll(0.95), now: clock.now });
	await g.prompt(REQUEST);
	g.promptNoFlush(SMALL);
	clock.advance(3001);
	heldB.resolve(light());
	await tick();
	g.promptNoFlush("yes");
	clock.advance(3001);
	heldC.resolve(light());
	await tick();
	const blocked = await g.edit("src/a.ts");
	assert.equal(blocked?.block, true);
	assert.match(blocked.reason, PLAN_REASON);
	await g.prompt("go on");
	assert.equal(classify.seen.at(-1), `${REQUEST}\n---\n${SMALL}\n---\nyes\n---\ngo on`);
});

/** A registry that counts calls: which question set each `classify` got ("tier" = difficulty, "work" = ask). */
function spyRegistry() {
	const asked = [];
	return {
		asked,
		findOfType: () => { asked.push("findOfType"); return { spy: true }; },
		classify: async (_model, context) => {
			asked.push(Object.keys(context.questions)[0]);
			return { stopReason: "error", answers: {} };
		},
	};
}

test("10-c XIEGENT_DIFFICULTY: on이면 difficulty·ask 경로 모두 spy를 부르고, off(대문자 포함)면 0이다", async () => {
	const spy = spyRegistry();
	const spyCalls = async (env) => {
		const start = spy.asked.length;
		await wire({ env }, spy).prompt(REQUEST);
		return spy.asked.slice(start);
	};
	const on = await spyCalls({});
	assert.ok(on.length >= 1, "on: the registry is asked");
	assert.ok(on.includes("tier"), "on: the difficulty path asks");
	assert.ok(on.includes("work"), "on: the ask path asks");
	for (const value of ["off", "OFF", " OFF "]) {
		assert.deepEqual(await spyCalls({ XIEGENT_DIFFICULTY: value }), [], `opts.env=${value}: no registry calls`);
	}
});

test("10-d Orca 워커 프롬프트: 기억이 비워지고 판정이 시작되지 않는다", async () => {
	resetOrcaWorker();
	try {
		const env = {};
		const classify = queueClassify([light()]);
		const g = wire({ env, classify, classifyContext: askAll(0.95) });
		await g.prompt(REQUEST);
		assert.equal(classify.seen.length, 1);
		// An Orca dispatch id in the injected env makes this a worker prompt.
		env.ORCA_DISPATCH_ID = "disp-1";
		await g.prompt(SMALL);
		assert.equal(classify.seen.length, 1, "no verdict starts for a worker prompt");
		// Worker mode ends (explicit off), then a follow-up: nothing of REQUEST is remembered.
		delete env.ORCA_DISPATCH_ID;
		env.XIEGENT_ORCA_WORKER = "off";
		await g.prompt("yes");
		assert.deepEqual(classify.seen.slice(1), ["yes"], "memory was cleared: no combined input with REQUEST");
	} finally {
		resetOrcaWorker();
	}
});

test("10-d Orca: 마커 첫 프롬프트는 워커, ORCA 창 값만 있고 마커가 없으면 워커가 아니다", async () => {
	resetOrcaWorker();
	try {
		const pane = queueClassify([light()]);
		const p = wire({ env: { ORCA_PANE_KEY: "pane-1", ORCA_TAB_ID: "tab-1" }, classify: pane, classifyContext: askAll(0.95) });
		await p.prompt(REQUEST);
		assert.equal(pane.seen.length, 1, "pane values alone do not make a worker: the verdict starts");
		resetOrcaWorker();
		const marked = queueClassify([light()]);
		const m = wire({ env: {}, classify: marked, classifyContext: askAll(0.95) });
		await m.prompt(`[xiegent-orca-worker]\n${REQUEST}`);
		assert.equal(marked.seen.length, 0, "the marker makes a worker: no verdict");
	} finally {
		resetOrcaWorker();
	}
});
