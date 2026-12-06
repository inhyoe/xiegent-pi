// Idle-child closer policy (extensions/xiegent-task/idle-closer.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createIdleCloser } from "../extensions/xiegent-task/idle-closer.ts";

/** Controllable timers: `setTimer` records, `advance` fires whatever is due. */
function fakes() {
	let now = 0;
	let seq = 0;
	const timers = new Map();
	const calls = [];
	const setTimer = (fn, ms) => {
		const h = `t${seq++}`;
		timers.set(h, { fn, due: now + ms });
		calls.push(ms);
		return h;
	};
	const clearTimer = (h) => {
		timers.delete(h);
	};
	const advance = (ms) => {
		now += ms;
		for (const [h, t] of [...timers]) {
			if (t.due <= now) {
				timers.delete(h);
				t.fn();
			}
		}
	};
	return { timers, calls, setTimer, clearTimer, advance };
}

function setup(keepAliveMs = 1000) {
	const t = fakes();
	const closed = [];
	const closer = createIdleCloser({
		close: (id, reason) => closed.push([id, reason]),
		keepAliveMs,
		setTimer: t.setTimer,
		clearTimer: t.clearTimer,
	});
	return { t, closed, closer };
}

const reasons = (closed) => closed.map(([, r]) => r);

test("(a) notified, full lead turn, then agent_end with no use -> closed", () => {
	const { closed, closer } = setup();
	closer.settled("a");
	closer.notified(["a"]);
	closer.leadTurnStarted();
	closer.leadTurnFinished();
	const ids = closer.leadTurnEnded();
	assert.deepEqual(ids, ["a"]);
	assert.deepEqual(closed, [["a", "not used after the lead read its result"]]);
	// Marks are consumed: a second turn end closes nothing more.
	assert.deepEqual(closer.leadTurnEnded(), []);
	assert.equal(closed.length, 1);
});

test("(a) used -> kept; running again -> kept", () => {
	const { closed, closer } = setup();
	closer.settled("a");
	closer.notified(["a"]);
	closer.used("a");
	assert.deepEqual(closer.leadTurnEnded(), []);
	assert.deepEqual(closed, []);
	assert.deepEqual(closer.idleIds(), ["a"]);

	closer.notified(["a"]);
	closer.running("a");
	assert.deepEqual(closer.leadTurnEnded(), []);
	assert.deepEqual(closed, []);
	assert.deepEqual(closer.idleIds(), []);
});

test("(a) running children are never marked by notified", () => {
	const { closed, closer } = setup();
	closer.running("a");
	closer.notified(["a"]);
	assert.deepEqual(closer.leadTurnEnded(), []);
	assert.deepEqual(closed, []);
});

test("(a) notified twice for the same id -> one close", () => {
	const { closed, closer } = setup();
	closer.settled("a");
	closer.notified(["a"]);
	closer.notified(["a"]);
	closer.leadTurnStarted();
	closer.leadTurnFinished();
	assert.deepEqual(closer.leadTurnEnded(), ["a"]);
	assert.equal(closed.length, 1);
});

test("(a) marks persist until a full lead turn plus agent_end", () => {
	const { closed, closer } = setup();
	closer.settled("a");
	closer.notified(["a"]);
	// No turn yet: agent_end alone closes nothing and the mark survives.
	assert.deepEqual(closer.leadTurnEnded(), []);
	assert.deepEqual(closed, []);
	closer.leadTurnStarted();
	closer.leadTurnFinished();
	assert.deepEqual(closer.leadTurnEnded(), ["a"]);
});

test("(b) idle timer fires after keepAliveMs -> closed", () => {
	const { t, closed, closer } = setup(1000);
	closer.settled("a");
	assert.deepEqual(t.calls, [1000]);
	t.advance(999);
	assert.deepEqual(closed, []);
	t.advance(1);
	assert.deepEqual(closed, [["a", "idle timeout"]]);
});

test("default keepAliveMs is 600_000", () => {
	const t = fakes();
	const closed = [];
	const closer = createIdleCloser({
		close: (id, reason) => closed.push([id, reason]),
		setTimer: t.setTimer,
		clearTimer: t.clearTimer,
	});
	closer.settled("a");
	assert.deepEqual(t.calls, [600_000]);
});

test("(b) running stops the timer", () => {
	const { t, closed, closer } = setup();
	closer.settled("a");
	closer.running("a");
	assert.equal(t.timers.size, 0);
	t.advance(5000);
	assert.deepEqual(closed, []);
});

test("(b) settled again restarts the timer", () => {
	const { t, closed, closer } = setup(1000);
	closer.settled("a");
	t.advance(800);
	closer.settled("a"); // new deadline at t=1800
	t.advance(800); // t=1600: old deadline passed, must not close
	assert.deepEqual(closed, []);
	t.advance(200); // t=1800
	assert.deepEqual(closed, [["a", "idle timeout"]]);
});

test("(b) + (a): timer close is idempotent with leadTurnEnded", () => {
	const { t, closed, closer } = setup();
	closer.settled("a");
	closer.notified(["a"]);
	t.advance(1000);
	assert.equal(closed.length, 1);
	assert.deepEqual(closer.leadTurnEnded(), []);
	assert.equal(closed.length, 1);
	assert.deepEqual(reasons(closed), ["idle timeout"]);
});

test("(c) closeAll closes everything tracked with the given reason", () => {
	const { closed, closer } = setup();
	closer.settled("a");
	closer.running("b");
	closer.settled("c");
	closer.notified(["c"]);
	const ids = closer.closeAll("shutdown").sort();
	assert.deepEqual(ids, ["a", "b", "c"]);
	assert.deepEqual(closed.map(([id]) => id).sort(), ["a", "b", "c"]);
	assert.ok(closed.every(([, r]) => r === "shutdown"));
	assert.deepEqual(closer.leadTurnEnded(), []);
	assert.deepEqual(closer.idleIds(), []);
});

test("(c) closed(id) prevents later closes", () => {
	const { t, closed, closer } = setup();
	closer.settled("a");
	closer.closed("a");
	t.advance(5000);
	assert.deepEqual(closed, []);
	// A stale late notification for the forgotten child must not close it.
	closer.notified(["a"]);
	closer.leadTurnStarted();
	closer.leadTurnFinished();
	assert.deepEqual(closer.leadTurnEnded(), []);
	assert.deepEqual(closed, []);
	assert.deepEqual(closer.idleIds(), []);
});

test("(a) delivered, turn_start, agent_end without turn_end -> kept", () => {
	const { closed, closer } = setup();
	closer.settled("a");
	closer.notified(["a"]);
	closer.leadTurnStarted();
	assert.deepEqual(closer.leadTurnEnded(), []);
	assert.deepEqual(closed, []);
	// The interrupted turn did not count: one more full turn closes.
	closer.leadTurnStarted();
	closer.leadTurnFinished();
	assert.deepEqual(closer.leadTurnEnded(), ["a"]);
});

test("(a) delivered mid-turn needs another full turn -> kept, then closed", () => {
	const { closed, closer } = setup();
	closer.settled("a");
	closer.leadTurnStarted(); // lead turn begins before delivery
	closer.notified(["a"]); // queued mid-run as a steer
	closer.leadTurnFinished();
	assert.deepEqual(closer.leadTurnEnded(), []);
	assert.deepEqual(closed, []);
	// Next full turn then agent_end -> closed.
	closer.leadTurnStarted();
	closer.leadTurnFinished();
	assert.deepEqual(closer.leadTurnEnded(), ["a"]);
	assert.deepEqual(closed, [["a", "not used after the lead read its result"]]);
});

test("(a) used after a full turn started but before agent_end -> kept", () => {
	const { closed, closer } = setup();
	closer.settled("a");
	closer.notified(["a"]);
	closer.leadTurnStarted();
	closer.used("a");
	closer.leadTurnFinished();
	assert.deepEqual(closer.leadTurnEnded(), []);
	assert.deepEqual(closed, []);
	assert.deepEqual(closer.idleIds(), ["a"]);
});

test("(b) idle cap still closes without any lead turn", () => {
	const { t, closed, closer } = setup(1000);
	closer.settled("a");
	closer.notified(["a"]);
	t.advance(1000);
	assert.deepEqual(closed, [["a", "idle timeout"]]);
	assert.deepEqual(closer.leadTurnEnded(), []);
});
