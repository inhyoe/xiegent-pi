// Auto-review loop lifecycle: finalization, retry/wall timers, ownership token, cancel
// (the createLoopLifecycle interface of auto-review.ts), driven with a fake clock/timers.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	AUTO_REVIEW_REAPER_MS,
	AUTO_REVIEW_STATE_KEY,
	AUTO_REVIEW_WALL_LIMIT_MS,
	OPEN_LINE,
	clearFinalizeRetryTimer,
	createLoopLifecycle,
	expireAllPending,
	getAutoReviewState,
	groupBatch,
	openLoop,
	recordUsageDelta,
	waitForBatchTurn,
} from "../extensions/xiegent-task/auto-review.ts";
import { createMailbox, pendingQuestions, postQuestion } from "../extensions/shared/task-mailbox.ts";

const reset = () => {
	delete globalThis[AUTO_REVIEW_STATE_KEY];
};
const flush = async () => {
	for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
const fields = (implId) => ({
	implId,
	implTarget: "agent:backend",
	cwd: "/repo",
	cwdReal: "/repo",
	worktree: undefined,
	effectiveContract: "contract",
	allowedFiles: ["a.ts"],
	scope: undefined,
	checks: undefined,
	startFingerprint: "f".repeat(40),
	routeClassified: false,
	routeDecision: null,
	implResumeKey: `${implId}@12345678`,
	implSpec: undefined,
});
const usage = (tok, cost) => ({ input: tok, output: 0, cacheRead: 0, cacheWrite: 0, cost, turns: 1, toolCalls: 0, genMs: 0, dups: 0 });

function makeWorld(opts = {}) {
	let now = opts.now ?? 1_000_000;
	const timers = [];
	const setTimer = (fn, ms) => {
		if (opts.setTimerThrows) throw new Error(opts.setTimerThrows);
		const t = { fn, ms, cleared: false };
		timers.push(t);
		return t;
	};
	const clearTimer = (h) => {
		if (h && typeof h === "object") h.cleared = true;
	};
	const firePending = () => {
		const t = timers.find((x) => !x.cleared && !x.fired);
		assert.ok(t, "a pending timer exists");
		t.fired = true;
		t.fn();
		return t;
	};
	const pendingDelays = () => timers.filter((x) => !x.cleared && !x.fired).map((x) => x.ms);

	const taskMap = new Map();
	const makeTask = (id, over = {}) => {
		const t = {
			id,
			state: {
				label: `task ${id}`,
				target: "agent:backend",
				status: "completed",
				output: "impl output",
				usage: usage(10, 0.01),
				...over.state,
			},
			controller: new AbortController(),
			finishCalls: 0,
			finish() {
				this.finishCalls += 1;
			},
			delivered: false,
			run: 0,
			...over.task,
		};
		taskMap.set(id, t);
		return t;
	};
	const finishDelivery = opts.finishDelivery ?? (() => true);
	const tasks = {
		get: (id) => taskMap.get(id),
		abortChecksStage: opts.abortChecksStage ?? (() => {}),
		collectMeta: opts.collectMeta ?? (async () => {}),
		finishDelivery: (t) => finishDelivery(t),
	};
	const sessions = new Map();
	const makeSession = (id, over = {}) => {
		const s = {
			askLeadActive: false,
			alive: true,
			idle: true,
			closed: 0,
			killed: 0,
			released: 0,
			close() {
				this.closed += 1;
			},
			killTree() {
				this.killed += 1;
				if (over.killTreeThrows) throw new Error("killTree boom");
			},
			releaseIdle() {
				this.released += 1;
			},
			...over.props,
		};
		sessions.set(id, s);
		return s;
	};
	const idleCloser = {
		closedIds: [],
		resumedIds: [],
		closed(id) {
			this.closedIds.push(id);
		},
		resume(id) {
			this.resumedIds.push(id);
		},
	};
	const lifecycle = createLoopLifecycle({
		tasks,
		sessions: () => sessions,
		idleCloser,
		now: () => now,
		setTimer,
		clearTimer,
	});
	lifecycle.claimOwnership();
	return {
		lifecycle,
		tasks,
		taskMap,
		makeTask,
		sessions,
		makeSession,
		idleCloser,
		timers,
		firePending,
		pendingDelays,
		setNow: (v) => {
			now = v;
		},
		getNow: () => now,
		newLifecycle: () =>
			createLoopLifecycle({ tasks, sessions: () => sessions, idleCloser, now: () => now, setTimer, clearTimer }),
	};
}

test("recordUsageDelta: a restarted (smaller) counter adds its total instead of subtracting", () => {
	reset();
	const loop = openLoop(fields("t1"), 0);
	recordUsageDelta(loop, { usage: usage(100, 1) }, "impl");
	assert.deepEqual([loop.cumulativeTokens, loop.cumulativeCostUsd], [100, 1]);
	recordUsageDelta(loop, { usage: usage(150, 1.5) }, "impl");
	assert.deepEqual([loop.cumulativeTokens, loop.cumulativeCostUsd], [150, 1.5], "only the delta is added");
	recordUsageDelta(loop, { usage: usage(20, 0.25) }, "impl");
	assert.deepEqual([loop.cumulativeTokens, loop.cumulativeCostUsd], [170, 1.75], "smaller counter = new run: add, never subtract");
	recordUsageDelta(loop, { usage: {} }, "impl");
	assert.deepEqual([loop.cumulativeTokens, loop.cumulativeCostUsd], [170, 1.75], "missing fields count as 0");
	recordUsageDelta(loop, { usage: usage(7, 0.5) }, "rev");
	assert.deepEqual([loop.cumulativeTokens, loop.cumulativeCostUsd], [177, 2.25], "reviewer usage has its own seen counters");
	assert.match(OPEN_LINE, /task_send\(task_id, message\)/);
});

test("ownership: a stale owner's retry timer callback neither reruns nor clears the new owner's timer", async () => {
	reset();
	let deliveries = 0;
	const w = makeWorld({
		finishDelivery: () => {
			deliveries += 1;
			return false;
		},
	});
	w.makeTask("t1");
	const loop = openLoop(fields("t1"), w.getNow());
	await w.lifecycle.finalize(loop, { status: "blocked", round: 1 });
	assert.equal(loop.phase, "finalizing");
	assert.equal(deliveries, 1);
	assert.deepEqual(w.pendingDelays(), [100], "first retry is scheduled");

	// /reload: a second instance takes ownership and installs its own retry timer.
	const second = w.newLifecycle();
	second.claimOwnership();
	const newTimer = { handle: "new", ownerToken: Symbol("other"), clearTimer: () => {} };
	loop.finalizeRetryTimer = newTimer;
	w.lifecycle.clearOwnedRetryTimer(loop);
	assert.equal(loop.finalizeRetryTimer, newTimer, "clearOwnedRetryTimer of the stale owner must not clear the new owner's timer");

	w.firePending(); // the stale owner's delayed callback fires late
	await flush();
	assert.equal(deliveries, 1, "the stale callback does not rerun finalization");
	assert.equal(loop.finalizeRetryTimer, newTimer, "the new owner's retry timer survives");
	assert.equal(loop.phase, "finalizing");
});

test("ownership: a collectMeta resumed after takeover stops before delivery", async () => {
	reset();
	let releaseMeta;
	let deliveries = 0;
	const w = makeWorld({
		collectMeta: () =>
			new Promise((r) => {
				releaseMeta = r;
			}),
		finishDelivery: () => {
			deliveries += 1;
			return true;
		},
	});
	w.makeTask("t1");
	const loop = openLoop(fields("t1"), w.getNow());
	const p = w.lifecycle.finalize(loop, { status: "blocked", round: 1 });
	await flush();
	w.newLifecycle().claimOwnership();
	releaseMeta();
	await p;
	assert.equal(deliveries, 0, "the stale instance delivers nothing after collectMeta resumes");
	assert.equal(loop.phase, "finalizing", "the new owner still has to finish the loop");
});

test("runFinalizationWithRetry: a concurrent re-entry of the same instance runs collectMeta once", async () => {
	reset();
	let releaseMeta;
	let metaCalls = 0;
	const w = makeWorld({
		collectMeta: () => {
			metaCalls += 1;
			return new Promise((r) => {
				releaseMeta = r;
			});
		},
	});
	w.makeTask("t1");
	const loop = openLoop(fields("t1"), w.getNow());
	const p = w.lifecycle.finalize(loop, { status: "blocked", round: 1 });
	await flush();
	await w.lifecycle.resumeFinalization(loop, loop.gen);
	assert.equal(metaCalls, 1, "finalizeInFlight blocks the duplicate run");
	releaseMeta();
	await p;
	assert.equal(loop.phase, "done");
	assert.equal(loop.finalizeInFlight, undefined, "the owning run releases its in-flight token");
});

test("exhaustion: delivery keeps failing through 3 retries, then an undelivered aborted-error finishes the loop", async () => {
	reset();
	const w = makeWorld({ finishDelivery: () => false });
	const impl = w.makeTask("t1");
	const loop = openLoop(fields("t1"), w.getNow());
	await w.lifecycle.finalize(loop, { status: "blocked", round: 2 });
	for (const delay of [100, 250, 500]) {
		assert.deepEqual(w.pendingDelays(), [delay]);
		w.firePending();
		await flush();
	}
	assert.equal(loop.phase, "done");
	assert.equal(loop.outcome.status, "aborted-error");
	assert.match(loop.finalizing.permanentError, /delivery enqueue failed/);
	assert.equal(impl.holdDelivery, true);
	assert.equal(impl.delivered, false);
	assert.match(impl.state.error, /^auto-review finalization failed \(undelivered\): delivery enqueue failed/);
});

test("exhaustion: a throwing setTimer goes straight to the exhaustion path with the error redacted", async () => {
	reset();
	const w = makeWorld({ finishDelivery: () => false, setTimerThrows: "timer boom sk-abcdefghijklmnopqrstuvwxyz" });
	const impl = w.makeTask("t1");
	const loop = openLoop(fields("t1"), w.getNow());
	await w.lifecycle.finalize(loop, { status: "blocked", round: 1 });
	assert.equal(loop.phase, "done");
	assert.equal(loop.finalizing.retryPending, false);
	assert.match(impl.state.error, /^auto-review finalization failed \(undelivered\): timer boom/);
	assert.equal(impl.state.error.includes("sk-abcdefghijklmnopqrstuvwxyz"), false, "the permanent error is masked by redactText");
});

test("cancel: a throwing killTree / abortChecksStage never blocks the batch-barrier release", async () => {
	reset();
	const w = makeWorld({
		abortChecksStage: () => {
			throw new Error("abortChecksStage boom");
		},
	});
	const impl = w.makeTask("t1", { state: { status: "running" } });
	const rev = w.makeTask("t2", { state: { status: "running" } });
	w.makeTask("t3");
	w.makeSession("t1", { killTreeThrows: true });
	w.makeSession("t2");
	const loop = openLoop(fields("t1"), w.getNow());
	loop.revId = "t2";
	const next = openLoop(fields("t3"), w.getNow());
	groupBatch([loop, next]);
	next.batchArrived = true;
	let woken = false;
	void waitForBatchTurn("t3").then(() => {
		woken = true;
	});

	w.lifecycle.cancel("t1");
	await flush();
	assert.equal(loop.phase, "done", "step 1 finishes the record");
	assert.equal(impl.controller.signal.aborted, true, "step 2 aborts the implementer");
	assert.equal(rev.state.status, "cancelled", "step 3 cancels the hidden reviewer despite step 2's throw");
	assert.equal(woken, true, "step 5 wakes the next batch editor despite steps 2 and 4 throwing");
});

test("syncClockAndTimer: wall-timeout and reaper-timeout escalate and terminate the implementer", async () => {
	reset();
	const w = makeWorld();
	w.makeTask("t1", { state: { status: "running" } });
	const wallSess = w.makeSession("t1", { props: { idle: false } });
	const wall = openLoop(fields("t1"), w.getNow());
	wall.activeElapsedMs = AUTO_REVIEW_WALL_LIMIT_MS;
	w.lifecycle.syncClockAndTimer(wall);
	await flush();
	assert.equal(wall.phase, "done");
	assert.deepEqual([wall.outcome.status, wall.outcome.reason], ["escalated", "wall-timeout"]);
	assert.equal(wallSess.killed, 1);

	reset();
	const w2 = makeWorld();
	w2.makeTask("t1", { state: { status: "running" } });
	w2.makeSession("t1", { props: { idle: false } });
	const reaper = openLoop(fields("t1"), w2.getNow());
	reaper.lastPhaseChangeAt = w2.getNow() - AUTO_REVIEW_REAPER_MS;
	reaper.wallRunningSince = undefined;
	w2.lifecycle.syncClockAndTimer(reaper);
	await flush();
	assert.equal(reaper.phase, "done");
	assert.deepEqual([reaper.outcome.status, reaper.outcome.reason], ["escalated", "reaper-timeout"]);
});

test("syncClockAndTimer: waiting-batch and awaiting-lead pause the wall clock", async () => {
	reset();
	const w = makeWorld();
	w.makeTask("t1");
	const loop = openLoop(fields("t1"), w.getNow());
	loop.phase = "waiting-batch";
	loop.wallRunningSince = w.getNow() - 1000;
	w.lifecycle.syncClockAndTimer(loop);
	assert.equal(loop.activeElapsedMs, 1000, "elapsed before the pause is banked");
	assert.equal(loop.wallRunningSince, undefined, "waiting-batch does not run the wall clock");
	assert.deepEqual(w.pendingDelays(), [AUTO_REVIEW_REAPER_MS], "only the reaper timer remains while paused");

	// A pending ask_lead question pauses too, and expires after 30 minutes.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-ar-lifecycle-"));
	try {
		createMailbox(dir);
		const qid = postQuestion(dir, "which file?");
		w.makeTask("t3", { state: { status: "running", askLeadActive: true, mailbox: dir } });
		const asking = openLoop(fields("t3"), w.getNow());
		assert.equal(w.lifecycle.isAwaitingLead("t3"), true);
		w.lifecycle.syncClockAndTimer(asking);
		assert.equal(asking.wallRunningSince, undefined, "awaiting-lead does not run the wall clock");

		getAutoReviewState().questionSeen.set(qid, w.getNow() - 31 * 60_000);
		w.lifecycle.syncClockAndTimer(asking);
		assert.equal(pendingQuestions(dir).length, 0, "the 30-minute-old question expires");
		assert.equal(w.lifecycle.isAwaitingLead("t3"), false);

		const q2 = postQuestion(dir, "again?");
		expireAllPending(dir, "aborted");
		assert.equal(pendingQuestions(dir).length, 0, "expireAllPending expires every pending question");
		assert.equal(getAutoReviewState().questionSeen.has(q2), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("clearFinalizeRetryTimer with ownerOnly leaves another owner's timer and retryPending alone", () => {
	reset();
	const w = makeWorld();
	const loop = openLoop(fields("t1"), w.getNow());
	loop.finalizing = { outcome: { status: "blocked", round: 1 }, retryPending: true };
	let cleared = 0;
	const other = Symbol("other-owner");
	loop.finalizeRetryTimer = {
		handle: "h",
		ownerToken: other,
		clearTimer: () => {
			cleared += 1;
		},
	};
	w.lifecycle.clearOwnedRetryTimer(loop);
	assert.equal(cleared, 0);
	assert.equal(loop.finalizing.retryPending, true);
	clearFinalizeRetryTimer(loop);
	assert.equal(cleared, 1, "the unguarded clear always clears");
	assert.equal(loop.finalizing.retryPending, false);
});
