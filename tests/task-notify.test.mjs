// Pure notification code in extensions/xiegent-task/task-notify.ts, imported directly,
// plus proof that task-registry.ts re-exports the very same functions.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as notify from "../extensions/xiegent-task/task-notify.ts";
import * as registry from "../extensions/xiegent-task/task-registry.ts";

const { trimNotificationBody, formatGitStatusBlock, graceDelayMs, graceLeadMs } = notify;
const bytes = (s) => Buffer.byteLength(s, "utf8");

test("trimNotificationBody keeps a body of exactly 16384 bytes, trims 16385", () => {
	assert.equal(notify.NOTIFY_BODY_MAX_BYTES, 16384);
	const exact = "a".repeat(16384);
	assert.equal(trimNotificationBody(exact, "t1"), exact);
	const over = trimNotificationBody("a".repeat(16385), "t1");
	assert.notEqual(over, "a".repeat(16385));
	assert.ok(bytes(over) <= 16384);
	const [head, marker, tail] = over.split("\n");
	assert.equal(head, "a".repeat(4096));
	assert.equal(marker, `[… ${16385 - bytes(head + tail)} bytes omitted in middle — retained report via task_output(task_id="t1"); follow next cursor]`);
});

test("trimNotificationBody keeps a 12 KB report whole", () => {
	const report = `${"line of the report\n".repeat(640)}Done: x`; // 12,167 bytes
	assert.ok(bytes(report) > 12_000);
	assert.equal(trimNotificationBody(report, "t1"), report);
});

test("trimNotificationBody never splits a multi-byte character at the cut", () => {
	const text = "가".repeat(7000); // 21000 bytes, 3 bytes per char, cuts fall inside no char
	const out = trimNotificationBody(text, "t2");
	assert.ok(!out.includes("\uFFFD"));
	const [head, , tail] = out.split("\n");
	assert.ok(bytes(head) <= notify.NOTIFY_HEAD_BYTES);
	assert.ok(bytes(tail) <= notify.NOTIFY_TAIL_BYTES);
	assert.match(head, /^가+$/);
	assert.match(tail, /^가+$/);
	// 2-byte start offset: the 4-byte emoji straddles the 4096 boundary and must be dropped whole.
	const emoji = trimNotificationBody("a".repeat(4094) + "😀".repeat(5000), "t3");
	assert.ok(!emoji.includes("\uFFFD"));
	assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji));
});

test("trimNotificationBody backs off to a line boundary within 200 bytes", () => {
	const text = `${"a".repeat(4000)}\n${"b".repeat(20000)}`;
	assert.ok(trimNotificationBody(text, "t4").startsWith(`${"a".repeat(4000)}\n[…`));
});

test("formatGitStatusBlock handles undefined, empty, blank and the line cap", () => {
	assert.equal(formatGitStatusBlock(undefined), undefined);
	assert.equal(formatGitStatusBlock(""), undefined);
	assert.equal(formatGitStatusBlock("\n\n"), undefined);
	assert.equal(formatGitStatusBlock("## main\r\n M a.ts\r\n"), `${notify.GIT_STATUS_LABEL}\n## main\n M a.ts`);
	const lines = Array.from({ length: 35 }, (_, i) => `?? f${i}`);
	const out = formatGitStatusBlock(lines.join("\n"));
	assert.equal(out, `${notify.GIT_STATUS_LABEL}\n${lines.slice(0, 30).join("\n")}\n... truncated (5 more lines)`);
	const exact = formatGitStatusBlock(lines.slice(0, 30).join("\n"));
	assert.ok(!exact.includes("truncated"));
});

test("graceDelayMs stays undefined for tiny, zero and non-finite limits", () => {
	for (const ms of [0, 1, 179_999, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(graceDelayMs(ms), undefined);
	assert.equal(graceDelayMs(180_000), 120_000);
	assert.equal(graceLeadMs(600_000), 60_000);
	assert.equal(graceDelayMs(600_000), 540_000);
	assert.equal(graceLeadMs(3_600_000), 180_000);
});

test("createGraceScheduler steers once at the delay and not for short limits", () => {
	const timers = [];
	const steered = [];
	const sched = notify.createGraceScheduler({
		steer: (id, text) => (steered.push([id, text]), true),
		setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length),
		clearTimer: () => {},
	});
	sched.arm("short", 1000);
	assert.equal(timers.length, 0);
	sched.arm("a", 600_000);
	assert.equal(timers[0].ms, 540_000);
	timers[0].fn();
	assert.deepEqual(steered, [["a", notify.GRACE_MESSAGE]]);
});

test("runClockLine names the start, the stop time and `date`, for a short and a long limit; none without a limit", () => {
	const start = new Date(2026, 11, 23, 9, 5).getTime();
	assert.equal(notify.runClockLine(5 * 60_000, start, true, "linux"), "Run started 09:05 local; the harness stops it at 09:10 (5 min limit). Run `date` before you stop for time.");
	assert.equal(notify.runClockLine(60 * 60_000, start, undefined, "darwin"), "Run started 09:05 local; the harness stops it at 10:05 (60 min limit). Run `date` before you stop for time.");
	assert.match(notify.runClockLine(20 * 60_000, start, true, "win32"), /stops it at 09:25 \(20 min limit\)\. Run `date` \(Git Bash\) or `Get-Date` \(PowerShell\)/);
	assert.equal(notify.runClockLine(5 * 60_000, start, false), "Run started 09:05 local; the harness stops it at 09:10 (5 min limit).", "a child without bash is not sent to a command");
	for (const none of [undefined, 0, Number.POSITIVE_INFINITY]) assert.equal(notify.runClockLine(none, start), undefined);
});

test("task-registry re-exports the same functions and constants", () => {
	for (const name of [
		"graceLeadMs", "graceDelayMs", "createGraceScheduler", "formatGitStatusBlock", "trimNotificationBody",
		"NOTIFY_HEAD_BYTES", "NOTIFY_TAIL_BYTES", "NOTIFY_BODY_MAX_BYTES", "GIT_STATUS_LABEL", "GIT_STATUS_MAX_LINES",
		"GRACE_LEAD_RATIO", "GRACE_LEAD_MIN_MS", "GRACE_LEAD_MAX_MS", "GRACE_MIN_TIMEOUT_MS", "GRACE_MESSAGE",
	]) {
		assert.notEqual(notify[name], undefined, name);
		assert.ok(registry[name] === notify[name], name);
	}
});
