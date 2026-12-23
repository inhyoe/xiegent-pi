// A run without a UI (`pi -p`, `--mode json`) waits for its background work instead of ending first.
// Source: the ECC vs xiegent benchmark (2026-12-22): one trial ended while its bg_run job still ran, and a `task` call
// kept the lead idle until the child was done. Real pi session + the real extensions + a scripted model; only the child
// process of `task` is a fake.
//
// Revert proof: without registerHeadlessHold the first scene ends on "기다린다" (the job is killed with the process), and
// with the old `if (ctx.hasUI)` in the task tool the "keeps working" scene times out: the call never returns, because the
// fake children wait for gates that only later model turns open.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

import { HEADLESS_JOBS_CUSTOM_TYPE, jobsNotice, registerHeadlessHold } from "../extensions/shared/headless-hold.ts";
import { registerBgSnapshot } from "../extensions/shared/handoff-state.ts";
import { WAKE_STATE_KEY, noteWakeQueued, pendingBySource, registerWakeSource, wakesQueued } from "../extensions/shared/wake-state.ts";
import xiegentTask from "../extensions/xiegent-task/index.ts";
import xiegentBg from "../extensions/xiegent-ux/bg/index.ts";
import { createScenario } from "./helpers/scenario-session.mjs";
import { tmpDir } from "./tmp.mjs";

const say = (text) => fauxAssistantMessage(text);
const call = (name, args, id) => fauxAssistantMessage([fauxToolCall(name, args, { id })]);
const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text ?? "").join(""));

/** A child that reports `Done` as soon as its prompt's `release` promise resolves. */
function fakeChildren(release) {
	const stream = () => Object.assign(new EventEmitter(), { setEncoding() {} });
	let pid = 80_000;
	return () => {
		const proc = Object.assign(new EventEmitter(), { pid: ++pid, exitCode: null, stdout: stream(), stderr: stream() });
		const exit = (code) => {
			if (proc.exitCode !== null) return;
			proc.exitCode = code;
			setImmediate(() => {
				proc.stdout.emit("end");
				proc.emit("exit", code);
				proc.emit("close", code);
			});
		};
		proc.kill = () => (exit(143), true);
		const emit = (event) => proc.stdout.emit("data", `${JSON.stringify(event)}\n`);
		proc.stdin = Object.assign(new EventEmitter(), {
			destroyed: false,
			end: () => exit(0),
			write(chunk) {
				for (const line of String(chunk).split("\n").filter(Boolean)) {
					const message = JSON.parse(line);
					if (message.type !== "prompt") continue;
					void release(String(message.message)).then(() => {
						emit({ type: "turn_start" });
						emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Done: part\nVerified: ran it\nOpen: none" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } });
						emit({ type: "agent_end" });
						emit({ type: "agent_settled" });
					});
				}
				return true;
			},
		});
		return proc;
	};
}

async function scene(responses, { release = async () => {}, ...options } = {}) {
	for (const key of ["xiegent.task.handoff", "xiegent-task.owner", "xiegent.task-slots.v1", "xiegent.wake.v1", "xiegent.bg.reload.v1"]) delete globalThis[Symbol.for(key)];
	const deps = {
		sessionRoot: tmpDir("xg-headless-sessions-"),
		codegraphOpts: { pathDirs: [], log: () => {} },
		csearchOpts: { pathDirs: [], log: () => {} },
		gitStatus: async () => "## main\n",
		classifyJev: async () => ({ answers: {} }),
		spawnFn: fakeChildren(release),
	};
	return createScenario({
		env: { PI_TASK_DEPTH: undefined, XIEGENT_BG: undefined },
		factories: [(pi) => xiegentTask(pi, deps), xiegentBg],
		tools: ["bash", "bg_run", "bg_stop", "task"],
		responses,
		hasUI: false,
		...options,
	});
}
async function quit(s) {
	await s.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	s.dispose();
}
const within = (promise, ms, what) => {
	let timer;
	return Promise.race([promise, new Promise((_, no) => (timer = setTimeout(() => no(new Error(`${what} took over ${ms} ms`)), ms)))]).finally(() => clearTimeout(timer));
};

test("화면 없는 실행에서 bg_run 작업이 남은 채 턴을 끝내면, 작업이 끝날 때까지 기다렸다가 그 결과로 이어서 답한다", async () => {
	const s = await scene([call("bg_run", { command: "sleep 1; echo built-ok", label: "빌드" }, "c1"), say("기다린다"), say("계속 기다린다"), say("빌드가 끝났다")]);
	try {
		await within(s.prompt("빌드를 돌리고 결과를 알려 줘"), 20_000, "the run");
		assert.equal(s.lastAssistantText(), "빌드가 끝났다", "the run went on after the job ended");
		const notices = s.customMessages(HEADLESS_JOBS_CUSTOM_TYPE).map(textOf);
		assert.equal(notices.length, 1, "the lead is told once that the job still runs");
		assert.match(notices[0], /still running: b1 "빌드"/);
		const done = s.customMessages("xiegent-bg:completion").map(textOf);
		assert.equal(done.length, 1);
		assert.match(done[0], /status="exit 0"[\s\S]*built-ok/);
		assert.deepEqual(s.errors.filter((e) => e.event !== "register_mcp_server"), []);
	} finally {
		await quit(s);
	}
});

test("화면이 있으면 기다리지 않는다 (대조군): 턴이 바로 끝나고 알림은 나중에 새 턴으로 온다", async () => {
	const s = await scene([call("bg_run", { command: "sleep 30", label: "빌드" }, "c1"), say("기다린다"), say("여분")], { hasUI: true });
	try {
		await within(s.prompt("빌드를 돌려 줘"), 5_000, "the run");
		assert.equal(s.lastAssistantText(), "기다린다");
		assert.equal(s.customMessages(HEADLESS_JOBS_CUSTOM_TYPE).length, 0);
	} finally {
		await quit(s);
	}
});

test("끝나지 않는 작업(서버)은 안내를 받은 리드가 멈추고, 실행은 기다리지 않고 끝난다", async () => {
	const s = await scene([call("bg_run", { command: "sleep 60", label: "개발 서버" }, "c1"), say("다 됐다"), call("bg_stop", { id: "b1" }, "c2"), say("다 됐다: 전체 답")]);
	try {
		await within(s.prompt("서버를 띄워 확인하고 끝내 줘"), 15_000, "the run");
		assert.equal(s.lastAssistantText(), "다 됐다: 전체 답");
		assert.equal(s.callCount(), 4, "one extra request to say it, one to stop the job");
	} finally {
		await quit(s);
	}
});

test("기다리는 동안 중단 요청(SIGTERM의 session.abort)이 오면 바로 끝난다", async () => {
	const s = await scene([call("bg_run", { command: "sleep 60", label: "긴 작업" }, "c1"), say("기다린다"), say("계속 기다린다"), say("여분")]);
	try {
		const run = s.prompt("돌려 줘");
		await within((async () => { while (s.callCount() < 3) await new Promise((r) => setTimeout(r, 20)); })(), 10_000, "the wait");
		await new Promise((r) => setTimeout(r, 300));
		await within(s.session.abort(), 2_000, "abort()");
		await within(run, 2_000, "the run after abort()");
		assert.equal(s.callCount(), 3, "no request after the abort");
	} finally {
		await quit(s);
	}
});

test("화면 없는 실행에서도 task는 바로 돌아오고, 리드는 자식이 도는 동안 일한 뒤 보고를 차례로 받는다", async () => {
	const gates = {};
	const release = (prompt) => new Promise((done) => (gates[/PART-(\w)/.exec(prompt)[1]] = done));
	const running = [];
	const s = await scene(
		[
			fauxAssistantMessage(["A", "B"].map((part) => fauxToolCall("task", { description: `part ${part}`, prompt: `PART-${part}: look`, subagent_type: "explore" }, { id: `t-${part}` }))),
			() => (running.push(pendingBySource().task), call("bash", { command: "echo mine" }, "own")),
			() => (setTimeout(() => gates.A(), 50), say("기다린다")),
			() => (running.push(pendingBySource().task), setTimeout(() => gates.B(), 50), say("A 확인")),
			say("A와 B 확인"),
			say("여분"),
		],
		{ release },
	);
	try {
		await within(s.prompt("둘로 나눠서 봐 줘"), 20_000, "the run");
		assert.match(s.toolResultTexts()[0], /^Started 1 background task\(s\)/);
		assert.match(s.toolResultTexts()[1], /^Started 1 background task\(s\)/);
		assert.deepEqual(running, [2, 1], "the lead made its next request while both children ran, and one more while B still ran");
		const reports = s.customMessages("xiegent-task:completion").map(textOf);
		assert.equal(reports.length, 2, "one report each");
		assert.match(reports[0], /task_id="t1" status="completed"/);
		assert.match(reports[1], /task_id="t2" status="completed"/);
		assert.equal(s.lastAssistantText(), "A와 B 확인");
		assert.equal(s.customMessages(HEADLESS_JOBS_CUSTOM_TYPE).length, 0, "tasks need no question: they always end");
	} finally {
		await quit(s);
	}
});

/** The hold alone, on a fake pi whose sleep runs `step` instead of waiting. */
function hold({ task = 0, bg = [], step = () => {} } = {}) {
	delete globalThis[WAKE_STATE_KEY];
	const state = { task, bg, sleeps: 0, sent: [] };
	registerWakeSource("task", () => state.task);
	registerWakeSource("bg", () => state.bg.length);
	registerBgSnapshot(() => state.bg.map((id) => ({ id, label: `job ${id}`, status: "running" })));
	const handlers = {};
	registerHeadlessHold({ on: (name, fn) => (handlers[name] ??= []).push(fn), sendMessage: (message, options) => (state.sent.push({ message, options }), noteWakeQueued()) }, async () => {
		if (++state.sleeps > 50) throw new Error("the hold never ended");
		await step(state);
	});
	const fire = async (name, event = {}, ctx = {}) => {
		for (const fn of handlers[name] ?? []) await fn(event, ctx);
	};
	const end = (last = { role: "assistant", stopReason: "stop" }, ctx = {}) => fire("agent_end", { messages: [last] }, { hasUI: false, ...ctx });
	return { state, fire, end };
}

test("the hold ends on the first queued message, or when nothing is left to wait for", async () => {
	const waits = hold({ task: 2, step: (s) => s.sleeps === 3 && noteWakeQueued() });
	await waits.end();
	assert.equal(waits.state.sleeps, 3, "a second pending task does not keep a queued report waiting");
	const cancelled = hold({ task: 1, step: (s) => (s.task = 0) });
	await cancelled.end();
	assert.equal(cancelled.state.sleeps, 1, "a cancelled task sends no message");
	const idle = hold();
	await idle.end();
	assert.equal(idle.state.sleeps, 0);
});

test("a message queued after the last turn_end is still unread: the hold does not wait past it", async () => {
	const h = hold({ task: 1, step: (s) => (s.task = 0) });
	noteWakeQueued();
	await h.fire("turn_end");
	await h.end();
	assert.equal(h.state.sleeps, 1, "a message queued before turn_end was read by pi: wait");
	h.state.task = 1;
	noteWakeQueued();
	await h.end();
	assert.equal(h.state.sleeps, 1, "a message queued after turn_end is unread: continue at once");
});

test("no wait with a UI, after a failed or aborted request, or once the run is aborted or the session closed", async () => {
	for (const [last, ctx] of [
		[undefined, { hasUI: true }],
		[{ role: "assistant", stopReason: "error" }, {}],
		[{ role: "assistant", stopReason: "aborted" }, {}],
		[undefined, { signal: AbortSignal.abort() }],
	]) {
		const h = hold({ task: 1 });
		await h.end(last, ctx);
		assert.equal(h.state.sleeps, 0, JSON.stringify([last, Object.keys(ctx)]));
	}
	const abort = new AbortController();
	const h = hold({ task: 1, step: (s) => s.sleeps === 2 && abort.abort() });
	await h.end(undefined, { signal: abort.signal });
	assert.equal(h.state.sleeps, 2);
	const closed = hold({ task: 1, step: () => closed.fire("session_shutdown") });
	await closed.end();
	assert.equal(closed.state.sleeps, 1);
});

test("jobs: the lead is told once per job, a running task comes first, and a new job is told again", async () => {
	const h = hold({ task: 1, bg: ["b1"], step: (s) => (s.task = 0) });
	await h.end();
	assert.equal(h.state.sleeps, 1, "waits for the task before it asks about the job");
	assert.equal(h.state.sent.length, 1);
	assert.equal(h.state.sent[0].message.customType, HEADLESS_JOBS_CUSTOM_TYPE);
	assert.deepEqual(h.state.sent[0].options, { deliverAs: "steer" });
	await h.fire("turn_end");
	h.state.sleeps = 0;
	h.state.bg = ["b1"];
	await assert.rejects(h.end(), /never ended/, "ending the turn again means: wait for the job");
	h.state.sleeps = 0;
	h.state.bg = ["b1", "b2"];
	await h.end();
	assert.equal(h.state.sleeps, 0);
	assert.match(h.state.sent[1].message.content, /these jobs are still running: b1 "job b1", b2 "job b2"/);
});

test("the notice masks secrets in a label and keeps it on one line", () => {
	const secret = ["ghp", "a".repeat(36)].join("_");
	const text = jobsNotice([{ id: "b1", label: `serve\n${secret}` }]);
	assert.ok(!text.includes(secret));
	assert.match(text, /this job is still running: b1 "serve \S+"/);
});

test("pendingBySource and wakesQueued survive a missing or broken shared state", () => {
	for (const shape of [undefined, null, 3, [], {}, { sources: [] }, { sources: { task: "x", bg: () => -1 }, queued: -2 }, { sources: { task: () => { throw new Error("x"); } }, queued: "9" }]) {
		if (shape === undefined) delete globalThis[WAKE_STATE_KEY];
		else globalThis[WAKE_STATE_KEY] = shape;
		assert.deepEqual(pendingBySource(), { task: 0, bg: 0 }, JSON.stringify(shape));
		assert.equal(wakesQueued(), 0);
		noteWakeQueued();
		assert.equal(wakesQueued(), 1, "the first note repairs the state");
	}
});
