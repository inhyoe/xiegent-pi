// Scheduled runs for xiegent-task: the `schedule` parser (relative, ISO, interval, 5-field cron
// with lists/ranges/steps), next-fire computation in local time (DST gap, no catch-up), the
// skip-while-running rule, cancel, and one end-to-end run through the real task tool execute path
// with an injected clock.
// Unit parts drive schedule.ts directly; the wiring part drives the extension factory against a
// fake RPC child (the task-status-sync / task-worktree-batch harness).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { MAX_AHEAD_MS, MIN_INTERVAL_MS, SCHEDULE_FORMATS, createScheduler, formatLocal, formatSpan, nextFireAt, parseSchedule } from "../extensions/xiegent-task/schedule.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

// A fixed clock: 2026-03-05 10:00 local time. Every expectation below is computed from the local
// calendar, so the tests hold in any timezone.
const NOW = new Date(2026, 2, 5, 10, 0, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const ok = (text, now = NOW) => {
	const res = parseSchedule(text, now);
	assert.ok(res.ok, `"${text}" must parse: ${res.ok ? "" : res.error}`);
	return res.spec;
};
const err = (text, now = NOW) => {
	const res = parseSchedule(text, now);
	assert.equal(res.ok, false, `"${text}" must be rejected`);
	return res.error;
};

// ---- parser ----

test("parse: relative one-shot +10m / +2h / +1d", () => {
	for (const [text, ms] of [["+10m", 10 * MIN], ["+2h", 2 * HOUR], ["+1d", DAY]]) {
		const spec = ok(text);
		assert.equal(spec.kind, "once", text);
		assert.equal(spec.at - NOW, ms, text);
	}
	assert.match(ok("+10m").label, /^once at \d{4}-\d{2}-\d{2} 10:10/);
	assert.match(err("+0m"), /delay must be more than zero/, "a zero delay is not a delay");
});

test("parse: interval 5m / 1h / 1d, and the 1m minimum", () => {
	assert.equal(ok("5m").everyMs, 5 * MIN);
	assert.equal(ok("1h").everyMs, HOUR);
	assert.equal(ok("1d").everyMs, DAY);
	assert.equal(ok("1m").everyMs, MIN_INTERVAL_MS, "exactly one minute is allowed");
	const message = err("30s");
	assert.match(message, /shortest interval is 1m/, message);
	assert.ok(message.includes(SCHEDULE_FORMATS), "the error lists the accepted formats");
});

test("parse: ISO 8601 timestamp, past and over 30 days rejected", () => {
	const future = new Date(NOW + 3 * HOUR);
	const iso = `${future.getFullYear()}-${String(future.getMonth() + 1).padStart(2, "0")}-${String(future.getDate()).padStart(2, "0")}T${String(future.getHours()).padStart(2, "0")}:00`;
	const spec = ok(iso);
	assert.equal(spec.kind, "once");
	assert.equal(spec.at, future.getTime() - future.getSeconds() * 1000 - future.getMilliseconds(), "local wall clock, to the minute");

	assert.match(err(new Date(NOW - HOUR).toISOString()), /in the past/);
	assert.ok(parseSchedule(new Date(NOW + MAX_AHEAD_MS - DAY).toISOString(), NOW).ok, "29 days ahead is inside the window");
	assert.match(err(new Date(NOW + MAX_AHEAD_MS + DAY).toISOString()), /more than 30 days ahead/);
});

test("parse: invalid ISO calendar days and unschedulable cron days are rejected", () => {
	const now = new Date(2027, 1, 27).getTime();
	assert.match(err("2027-02-29T09:00:00", now), /calendar/i);
	assert.match(err("0 9 31 2 *", now), /calendar/i);
	assert.ok(parseSchedule("0 9 31 2 1", now).ok, "a restricted weekday can still match by cron OR rules");
	assert.ok(parseSchedule("2028-02-29T09:00:00", new Date(2028, 1, 27).getTime()).ok);
});

test("parse: numerically unrepresentable relative and interval schedules are rejected", () => {
	const tooLong = "99999999999999999999999d";
	assert.match(err("+" + tooLong), /out of range/);
	assert.match(err(tooLong), /out of range/);
});

test("next fire: a Gregorian century skip does not lose an otherwise valid leap-day schedule", () => {
	const beforeSkip = new Date(2096, 1, 29, 12).getTime();
	const expected = new Date(2104, 1, 29, 9).getTime();
	assert.equal(nextFireAt(ok("0 9 29 2 *", beforeSkip), beforeSkip), expected);
});

test("scheduler: wall-clock rollback re-arms instead of firing an absolute or cron job early", async () => {
	for (const text of [new Date(NOW + 5 * MIN).toISOString(), "5 10 * * *"]) {
		let now = NOW;
		const timers = [];
		let fired = 0;
		const scheduler = createScheduler({
			now: () => now,
			setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
			clearTimer: () => {},
		});
		const job = scheduler.add(text, async () => { fired++; return ["t1"]; });
		assert.equal(timers[0].ms, 5 * MIN);
		// The monotonic timer fired after five minutes, but the wall clock fell back three.
		now = NOW + 2 * MIN;
		timers[0].fn();
		assert.equal(fired, 0);
		assert.equal(job.runs, 0);
		assert.equal(timers[1].ms, 3 * MIN);
		now = NOW + 5 * MIN;
		timers[1].fn();
		await Promise.resolve();
		assert.equal(fired, 1);
		assert.equal(job.runs, 1);
	}
});

test("parse: cron accepts *, numbers, lists, ranges and steps", () => {
	const spec = ok("*/15 9-17 * * 1-5");
	assert.equal(spec.kind, "cron");
	assert.deepEqual(spec.fields.minute, [0, 15, 30, 45]);
	assert.deepEqual(spec.fields.hour, [9, 10, 11, 12, 13, 14, 15, 16, 17]);
	assert.deepEqual(spec.fields.dow, [1, 2, 3, 4, 5]);
	const list = ok("0,30 8,20 1,15 * *");
	assert.deepEqual(list.fields.minute, [0, 30]);
	assert.deepEqual(list.fields.hour, [8, 20]);
	assert.deepEqual(list.fields.dom, [1, 15]);
	assert.match(spec.label, /local time/);
});

test("parse: malformed cron is rejected with the field named", () => {
	assert.match(err("0 9 * * 1 0"), /cron needs 5 fields.*got 6/);
	assert.match(err("* * * * * *"), /got 6/);
	assert.match(err("61 * * * *"), /cron minute value 61 is out of range 0-59/);
	assert.match(err("* 24 * * *"), /cron hour value 24 is out of range 0-23/);
	assert.match(err("* * 0 * *"), /cron day-of-month value 0 is out of range 1-31/);
	assert.match(err("* * * 13 *"), /cron month value 13 is out of range 1-12/);
	assert.match(err("* * * * 8"), /cron day-of-week value 8 is out of range 0-7/);
	assert.match(err("*/0 * * * *"), /step must be 1 or more/);
	assert.match(err("5-1 * * * *"), /range "5-1" is backwards/);
	assert.match(err("0 9 * * MON"), /cron day-of-week "MON" is not/, "names are not part of the format");
});

test("parse: anything else is rejected with the accepted formats", () => {
	for (const text of ["", "   ", "tomorrow", "10m from now", "13:00", "+10x", "0 9 * *"]) {
		const message = err(text);
		assert.ok(message.startsWith("Invalid schedule"), `${text}: ${message}`);
		assert.ok(message.includes(SCHEDULE_FORMATS), `${text}: the error lists the accepted formats`);
	}
});

// ---- next fire ----

test("next fire: interval counts from the firing, not from the schedule", () => {
	const spec = ok("10m");
	assert.equal(nextFireAt(spec, NOW), NOW + 10 * MIN);
	// A timer that fires late (sleep, clock jump) restarts the interval from the real firing time.
	assert.equal(nextFireAt(spec, NOW + 45 * MIN), NOW + 55 * MIN);
});

test("next fire: a one-shot has exactly one firing", () => {
	const spec = ok("+10m");
	assert.equal(nextFireAt(spec, NOW), NOW + 10 * MIN);
	assert.equal(nextFireAt(spec, NOW + 10 * MIN), undefined);
	assert.equal(nextFireAt(spec, NOW + 11 * MIN), undefined);
});

test("next fire: cron lands on the next matching local time", () => {
	// 2026-03-05 is a Thursday (dow 4): the next Monday 09:00 is 2026-03-09.
	const monday = ok("0 9 * * 1");
	const at = nextFireAt(monday, NOW);
	assert.equal(new Date(at).getDay(), 1);
	assert.equal(new Date(at).getHours(), 9);
	assert.equal(new Date(at).getMinutes(), 0);
	assert.equal(new Date(at).getDate(), 9);
	// Strictly after: standing exactly on a firing moves to the next one.
	assert.equal(nextFireAt(monday, at), at + 7 * DAY);
	// Every 15 minutes from a time that is not on the grid.
	const quarter = ok("*/15 * * * *");
	const q = nextFireAt(quarter, NOW + 7 * MIN);
	assert.equal(new Date(q).getMinutes(), 15);
	// A daily time already past today moves to tomorrow.
	const daily = ok("0 9 * * *");
	assert.equal(new Date(nextFireAt(daily, NOW)).getDate(), 6);
});

test("next fire: cron day-of-month and day-of-week are ORed when both are restricted", () => {
	// 2026-03-05 is a Thursday, so the next Monday is 2026-03-09 and the next 1st of a month is 04-01.
	const at = (text) => formatLocal(nextFireAt(ok(text), NOW));
	assert.equal(at("0 9 1 * 1"), "2026-03-09 09:00", "either day field matches (AND would wait for 2026-06-01)");
	assert.equal(at("0 9 1 * *"), "2026-04-01 09:00", "a * day-of-week leaves day-of-month alone");
	assert.equal(at("0 9 * * 1"), "2026-03-09 09:00", "a * day-of-month leaves day-of-week alone");
});

test("next fire: a local time that does not exist that day is skipped, not shifted", () => {
	// DST depends on the machine's timezone, so the check runs in a child process with TZ set:
	// America/New_York springs forward on 2026-03-08, when 02:30 does not exist.
	const script = `
import { parseSchedule, nextFireAt, formatLocal } from ${JSON.stringify(new URL("../extensions/xiegent-task/schedule.ts", import.meta.url).href)};
const from = new Date(2026, 2, 8, 1, 0, 0).getTime();
const spec = parseSchedule("30 2 * * *", from);
if (!spec.ok) throw new Error(spec.error);
const at = nextFireAt(spec.spec, from);
process.stdout.write(JSON.stringify({ at, local: formatLocal(at), hours: new Date(at).getHours(), date: new Date(at).getDate() }));
`;
	const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, TZ: "America/New_York" }, encoding: "utf8" });
	const res = JSON.parse(out);
	assert.equal(res.hours, 2, "the returned time really is 02:30 local");
	assert.match(res.local, /^2026-03-09 02:30/, `2026-03-08 has no 02:30 local time, so the fire moves to the next day: ${res.local}`);
});

// ---- scheduler ----

/** A scheduler driven by a fake clock: advance(ms) moves the clock and fires every timer now due. */
function fake() {
	let at = NOW;
	let seq = 0;
	const timers = [];
	const logs = [];
	const running = new Set();
	const started = [];
	const scheduler = createScheduler({
		now: () => at,
		setTimer: (fn, ms) => {
			const h = { id: ++seq, fn, due: at + ms, cleared: false };
			timers.push(h);
			return h;
		},
		clearTimer: (h) => {
			if (h) h.cleared = true;
		},
		stillRunning: (ids) => ids.some((id) => running.has(id)),
		log: (line) => logs.push(line),
	});
	/** Starts a batch that records its ids; `taskIds(i)` gives the ids firing i starts. */
	const batch = (name = "batch") => async () => {
		const ids = [`${name}${started.length + 1}`];
		started.push(ids[0]);
		running.add(ids[0]);
		return ids;
	};
	const advance = async (ms) => {
		at += ms;
		for (;;) {
			const due = timers.filter((h) => !h.cleared && h.due <= at && !h.done);
			if (due.length === 0) break;
			due.sort((a, b) => a.due - b.due);
			const h = due[0];
			h.done = true;
			h.fn();
		}
		await new Promise((r) => setImmediate(r));
		await new Promise((r) => setImmediate(r));
	};
	return { scheduler, timers, logs, running, started, batch, advance, now: () => at };
}

test("scheduler: one-shot fires once, then reports no next fire", async () => {
	const f = fake();
	const job = f.scheduler.add("+1m", f.batch());
	assert.equal(job.id, "j1");
	assert.equal(job.nextFireAt, NOW + MIN);
	assert.deepEqual(f.started, [], "nothing starts before the fire time");
	await f.advance(MIN - 1);
	assert.deepEqual(f.started, []);
	await f.advance(1);
	assert.deepEqual(f.started, ["batch1"]);
	assert.equal(job.runs, 1);
	assert.deepEqual(job.lastTaskIds, ["batch1"]);
	assert.equal(job.nextFireAt, undefined);
	assert.match(f.scheduler.describe("j1"), /next fire: none \(one-shot, already fired\)/);
	await f.advance(10 * DAY);
	assert.deepEqual(f.started, ["batch1"], "a one-shot never fires twice");
});

test("scheduler: a wait longer than setTimeout's limit is armed in chunks instead of firing at once", async () => {
	// setTimeout fires after 1 ms when the delay exceeds 2^31-1 ms, which a 29-day wait does; the fake
	// timer below overflows the same way, so only arming in chunks keeps the firing at the target.
	let at = NOW;
	let seq = 0;
	const timers = [];
	const started = [];
	const scheduler = createScheduler({
		now: () => at,
		setTimer: (fn, ms) => {
			const h = { id: ++seq, fn, due: at + (ms > 2_147_483_647 ? 1 : ms), cleared: false };
			timers.push(h);
			return h;
		},
		clearTimer: (h) => {
			if (h) h.cleared = true;
		},
	});
	const target = new Date(NOW + 29 * DAY);
	const iso = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, "0")}-${String(target.getDate()).padStart(2, "0")}T${String(target.getHours()).padStart(2, "0")}:${String(target.getMinutes()).padStart(2, "0")}`;
	const job = scheduler.add(iso, async () => {
		started.push(iso);
		return ["t1"];
	});
	assert.equal(job.nextFireAt, target.getTime());
	const advance = async (ms) => {
		at += ms;
		for (;;) {
			const due = timers.filter((h) => !h.cleared && !h.done && h.due <= at);
			if (due.length === 0) break;
			due.sort((a, b) => a.due - b.due);
			const h = due[0];
			h.done = true;
			h.fn();
			await new Promise((r) => setImmediate(r));
		}
	};
	await advance(1);
	assert.deepEqual(started, [], "a 29-day one-shot must not fire after 1 ms");
	assert.equal(job.nextFireAt, target.getTime(), "the fire time is unchanged");
	await advance(28 * DAY);
	assert.deepEqual(started, [], "still waiting 28 days later");
	await advance(DAY);
	assert.deepEqual(started, [iso], "the clock reaching the target fires it");
	assert.equal(job.runs, 1);
	assert.equal(job.nextFireAt, undefined);
});

test("scheduler: interval skips a firing while the previous run still runs, and records it", async () => {
	const f = fake();
	const job = f.scheduler.add("5m", f.batch());
	await f.advance(5 * MIN);
	assert.deepEqual(f.started, ["batch1"]);
	assert.equal(job.runs, 1);
	assert.match(f.scheduler.annotate('<task-notification task_id="batch1" status="running">'), /^\[schedule j1 fired\]\n/);

	await f.advance(5 * MIN); // batch1 still running
	assert.deepEqual(f.started, ["batch1"], "the second firing is skipped");
	assert.equal(job.runs, 1);
	assert.equal(job.skipped, 1);
	assert.match(f.logs.join("\n"), /\[schedule j1\] skipped: the previous run is still running \(batch1\)/);
	assert.equal(job.nextFireAt, f.now() + 5 * MIN, "the next fire is still computed from now");

	f.running.delete("batch1"); // the first run ends
	await f.advance(5 * MIN);
	assert.deepEqual(f.started, ["batch1", "batch2"]);
	assert.equal(job.skipped, 0, "the skip count is reported once, with the next completion");
	const note = f.scheduler.annotate('<task-notification task_id="batch2" status="completed">');
	assert.equal(note.split("\n")[0], "[schedule j1 fired; skipped 1 firing(s) because the previous run was still running]");
	assert.equal(note.split("\n")[1], '<task-notification task_id="batch2" status="completed">');
});

test("scheduler: a sleep or clock jump never replays missed interval runs", async () => {
	const f = fake();
	const job = f.scheduler.add("10m", f.batch());
	await f.advance(10 * MIN);
	assert.deepEqual(f.started, ["batch1"]);
	f.running.delete("batch1");
	// The machine slept for an hour: one late firing, then the next one is 10m from now.
	await f.advance(HOUR);
	assert.deepEqual(f.started, ["batch1", "batch2"], "exactly one catch-up firing");
	assert.equal(job.nextFireAt, f.now() + 10 * MIN);
});

test("scheduler: cancel stops a job; cancel all stops every job", async () => {
	const f = fake();
	const one = f.scheduler.add("+1m", f.batch());
	const two = f.scheduler.add("5m", f.batch());
	assert.deepEqual(f.scheduler.cancel(one.id), ["j1"]);
	assert.deepEqual(f.scheduler.cancel("j9"), [], "an unknown id cancels nothing");
	await f.advance(MIN);
	assert.deepEqual(f.started, [], "a cancelled one-shot never fires");
	assert.equal(f.scheduler.get(one.id), undefined);
	assert.deepEqual(f.scheduler.cancel("all"), ["j2"]);
	await f.advance(HOUR);
	assert.deepEqual(f.started, []);
	assert.deepEqual(f.scheduler.list(), []);
	assert.equal(two.nextFireAt, undefined);
});

test("scheduler: a firing whose batch no longer validates keeps the schedule alive", async () => {
	const f = fake();
	let calls = 0;
	const job = f.scheduler.add("5m", async () => {
		calls++;
		throw new Error("Parallel guard: refused");
	});
	await f.advance(5 * MIN);
	assert.equal(calls, 1);
	assert.equal(job.runs, 1);
	assert.match(job.lastError, /Parallel guard/);
	assert.equal(job.nextFireAt, f.now() + 5 * MIN, "an interval survives a failing start");
	await f.advance(5 * MIN);
	assert.equal(calls, 2);
	assert.match(f.logs.join("\n"), /\[schedule j1\] fired but the batch did not start: Parallel guard: refused/);
});

test("scheduler: describe reports format, next fire, run count and last task ids", async () => {
	const f = fake();
	f.scheduler.add("0 9 * * 1", f.batch());
	const text = f.scheduler.describe("j1");
	assert.match(text, /j1 schedule "0 9 \* \* 1" — cron "0 9 \* \* 1" \(local time\)/);
	assert.match(text, /next fire: \d{4}-\d{2}-\d{2} 09:00 local time, in \d+h/);
	assert.match(text, /runs: 0/);
	assert.match(text, /last tasks: none yet/);
	assert.match(text, /memory only/);
	assert.throws(() => f.scheduler.describe("j9"), /No schedule job j9/);
});

test("formatSpan: coarse, human durations", () => {
	assert.equal(formatSpan(45_000), "45s");
	assert.equal(formatSpan(3 * MIN + 12_000), "3m 12s");
	assert.equal(formatSpan(2 * HOUR + 5 * MIN), "2h 5m");
	assert.equal(formatSpan(DAY + 3 * HOUR), "27h");
});

// The feature reference moved from README.md to docs/features.md (README keeps only the minimal guide).
test("docs/features.md documents the schedule feature in the xiegent-task section", () => {
	const readme = fs.readFileSync(new URL("../docs/features.md", import.meta.url), "utf8");
	const section = readme.split("\n").find((l) => l.includes("예약 실행(`schedule`)")) ?? "";
	for (const needle of ["+10m", "+2h", "30일", "5m", "1h", "최소 1m", "5필드 cron", "둘 중 하나만 맞아도", "`*`", "메모리에만", "`/reload`", "건너뜁니다", "task_output(j1)", "task_cancel(j1)", "task_cancel(all)", "XIEGENT_TASK_SCHEDULE=off"])
		assert.ok(section.includes(needle), `the schedule section mentions ${needle}: ${section.slice(0, 200)}`);
});

// ---- wiring through the real extension factory with a fake RPC child ----

process.env.XIEGENT_DIFFICULTY = "off"; // no Jev routing in these tests
tmpHome("xg-schedule-home-"); // the extension's session store resolves ~ through os.homedir()

const tmp = tmpDir("xg-schedule-");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];

// Fake RPC child: one assistant turn and agent_settled per prompt, with the prompt echoed so the
// test can prove which prompt ran. Every spawn is logged, so a schedule that fires too early shows up.
const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).length : 0);
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	[
		'import fs from "node:fs";',
		'fs.appendFileSync(process.env.XG_SPAWN_LOG, "spawn\\n");',
		"function emit(text) {",
		'  const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'  process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"}",
		'let buf = "";',
		'process.stdin.on("data", (d) => {',
		"  buf += d.toString();",
		"  let i;",
		'  while ((i = buf.indexOf("\\n")) >= 0) {',
		"    const line = buf.slice(0, i); buf = buf.slice(i + 1);",
		"    if (!line.trim()) continue;",
		"    let cmd; try { cmd = JSON.parse(line); } catch { continue; }",
		'    if (cmd.type === "prompt") emit("ran:" + String(cmd.message || ""));',
		"  }",
		"});",
		'process.stdin.on("end", () => process.exit(0));',
		"",
	].join("\n"),
);
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

// ---- the fake clock. Every lead instance in this file runs on it: the scheduler asks Date.now()
// when it fires, and the extension's timers become entries advance() can run on demand. sleep/until
// keep the real timer so child processes still make progress in real time.
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const clock = { at: NOW, timers: [] };
Date.now = () => clock.at;
globalThis.setTimeout = (fn, ms, ...rest) => {
	const h = { fn: () => fn(...rest), due: clock.at + Number(ms || 0), cleared: false, unref() {}, ref() {} };
	clock.timers.push(h);
	return h;
};
globalThis.clearTimeout = (h) => {
	if (h && typeof h === "object" && "due" in h) h.cleared = true;
	else realClearTimeout(h);
};
/** Moves the fake clock forward and runs every timer that is now due (newly armed ones too). */
async function advanceClock(ms) {
	clock.at += ms;
	for (;;) {
		const due = clock.timers.filter((h) => !h.cleared && !h.done && h.due <= clock.at);
		if (due.length === 0) return;
		due.sort((a, b) => a.due - b.due);
		const h = due[0];
		h.done = true;
		await h.fn();
	}
}

const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));
const until = async (cond, ms = 15000, what = "condition") => {
	for (const end = performance.now() + ms; ; ) {
		let ok2 = false;
		try {
			ok2 = await cond();
		} catch {
			ok2 = false;
		}
		if (ok2) return;
		if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
};

/** A lead instance on the file's fake clock. `modelRegistry` overrides the ctx registry (difficulty routing). */
async function instance({ modelRegistry, testDeps } = {}) {
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ agents: { backend: { model: "p/m" } }, retries: 0 }));
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	const sent = [];
	factory({
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async (m) => sent.push(m),
	}, testDeps);
	const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd: tmp, modelRegistry: modelRegistry ?? { find: () => ({}) } };
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx)));
	await fire("session_start", { reason: "startup" });
	const run = (params) => tools.task.execute("call", params, undefined, undefined, ctx);
	return { tools, sent, fire, run, ctx, advance: advanceClock };
}

const SINGLE_REASON = "one small job that cannot be split further";
const notifications = (sent, id) => sent.filter((m) => typeof m.content === "string" && m.content.includes("<task-notification") && m.content.includes(`task_id="${id}"`));

test("factory: task with schedule +1m returns a job id, starts nothing, then starts the batch when the clock advances", async () => {
	const t = await instance();
	const before = spawns();
	try {
		const res = await t.run({ description: "later job", prompt: "scheduled prompt", subagent_type: "backend", single_reason: SINGLE_REASON, schedule: "+1m" });
		const text = res.content[0].text;
		assert.match(text, /Scheduled job j1/, text);
		assert.match(text, /next fire: \d{4}-\d{2}-\d{2} \d{2}:\d{2} local time, in 1m/);
		assert.match(text, /memory only/, "the result says the job is memory-only");
		assert.deepEqual(res.details.background, [], "a scheduled call claims no task ids");
		await sleep(300);
		assert.equal(spawns(), before, "no child starts before the schedule fires");

		const out = await t.tools.task_output.execute("call", { task_id: "j1" }, undefined, undefined, t.ctx);
		assert.match(out.content[0].text, /j1 schedule "\+1m" — once at /);
		assert.match(out.content[0].text, /runs: 0/);

		await t.advance(MIN);
		await until(() => spawns() === before + 1, 15000, "the scheduled child to start");
		// The completion batch is delivered on a 500 ms timer, which runs on this same fake clock.
		await until(
			async () => {
				await t.advance(5_000);
				return t.sent.some((m) => typeof m.content === "string" && m.content.includes("[schedule j1 fired]") && m.content.includes("ran:scheduled prompt"));
			},
			20000,
			"the completion notification with the schedule note",
		);
		const note = t.sent.find((m) => typeof m.content === "string" && m.content.includes("[schedule j1 fired]"));
		assert.match(note.content, /^\[schedule j1 fired\]\n<task-notification task_id="t\d+"/, note.content);
		const after = await t.tools.task_output.execute("call", { task_id: "j1" }, undefined, undefined, t.ctx);
		assert.match(after.content[0].text, /runs: 1/);
		assert.match(after.content[0].text, /last tasks: t\d+/);
	} finally {
		await t.fire("session_shutdown", { reason: "quit" });
	}
});

test("factory: a scheduled call rejects an invalid task before creating a job", async () => {
	const t = await instance();
	try {
		await assert.rejects(
			() => t.run({ description: "unknown role", prompt: "p", subagent_type: "not-an-agent", schedule: "+5m" }),
			/Unknown subagent_type "not-an-agent"/,
			"the same task validation rejects a scheduled call",
		);
		await assert.rejects(() => t.tools.task_output.execute("call", { task_id: "j1" }, undefined, undefined, t.ctx), /No schedule job j1/, "no job was created");
	} finally {
		await t.fire("session_shutdown", { reason: "quit" });
	}
});

test("factory: a malformed schedule is a tool error at call time, naming the accepted formats", async () => {
	const t = await instance();
	try {
		await assert.rejects(
			() => t.run({ description: "bad cron", prompt: "p", subagent_type: "backend", single_reason: SINGLE_REASON, schedule: "61 * * * *" }),
			(e) => /Invalid schedule "61 \* \* \* \*": cron minute value 61 is out of range 0-59/.test(e.message) && e.message.includes(SCHEDULE_FORMATS),
		);
	} finally {
		await t.fire("session_shutdown", { reason: "quit" });
	}
});

test("factory: task_cancel j1 cancels the job, and all cancels jobs too", async () => {
	const t = await instance();
	const before = spawns();
	try {
		await t.run({ description: "cancel me", prompt: "p", subagent_type: "backend", single_reason: SINGLE_REASON, schedule: "+1m" });
		await t.run({ description: "keep me", prompt: "p", subagent_type: "backend", single_reason: SINGLE_REASON, schedule: "2h" });
		const cancelled = await t.tools.task_cancel.execute("call", { task_id: "j1" }, undefined, undefined, t.ctx);
		assert.match(cancelled.content[0].text, /Cancelled schedule job\(s\): j1/, cancelled.content[0].text);
		await t.advance(2 * MIN);
		await sleep(200);
		assert.equal(spawns(), before, "a cancelled job never starts a child");

		const all = await t.tools.task_cancel.execute("call", { task_id: "all" }, undefined, undefined, t.ctx);
		assert.match(all.content[0].text, /Cancelled schedule job\(s\): j2/);
		await assert.rejects(() => t.tools.task_output.execute("call", { task_id: "j2" }, undefined, undefined, t.ctx), /No schedule job j2/);
	} finally {
		await t.fire("session_shutdown", { reason: "quit" });
	}
});

test("factory: session_shutdown while a fired job awaits difficulty routing starts no child", async () => {
	// Difficulty routing is the await between the fire and startBackground; a registry whose classify
	// call stays pending holds the firing there until the test resolves it.
	delete process.env.XIEGENT_DIFFICULTY;
	let release;
	const routed = new Promise((r) => {
		release = r;
	});
	const modelRegistry = {
		find: () => ({}),
		findOfType: () => ({}),
		classify: async () => {
			await routed;
			return { stopReason: "stop", answers: { tier: { choice: "ordinary", confidence: 0.8 }, effort: { score: 1 }, risky: { probability: 0.1 } } };
		},
	};
	const t = await instance({ modelRegistry });
	const before = spawns();
	try {
		await t.run({ description: "late job", prompt: "routed prompt", subagent_type: "backend", single_reason: SINGLE_REASON, schedule: "+1m" });
		await t.advance(MIN);
		await sleep(200);
		assert.equal(spawns(), before, "nothing starts while routing is pending");
		await t.fire("session_shutdown", { reason: "quit" });
		release();
		await sleep(300);
		assert.equal(spawns(), before, "the firing is abandoned, not started, after session_shutdown");
	} finally {
		release();
		process.env.XIEGENT_DIFFICULTY = "off";
		await t.fire("session_shutdown", { reason: "quit" });
	}
});

test("factory: task_cancel while a fired job awaits difficulty routing starts no child", async () => {
	// task_cancel(j1) and task_cancel(all) both drop the job at once, but its firing is still resolving
	// at the routing await: it must abandon the batch, as session_shutdown does.
	delete process.env.XIEGENT_DIFFICULTY;
	const pending = [];
	const modelRegistry = {
		find: () => ({}),
		findOfType: () => ({}),
		classify: () => new Promise((resolve) => pending.push(resolve)),
	};
	const decision = { stopReason: "stop", answers: { tier: { choice: "ordinary", confidence: 0.8 }, effort: { score: 1 }, risky: { probability: 0.1 } } };
	try {
		for (const taskId of ["j1", "all"]) {
			const t = await instance({ modelRegistry });
			const before = spawns();
			try {
				await t.run({ description: "cancelled late", prompt: "routed prompt", subagent_type: "backend", single_reason: SINGLE_REASON, schedule: "+1m" });
				await t.advance(MIN);
				await sleep(200);
				assert.equal(spawns(), before, "nothing starts while routing is pending");
				const res = await t.tools.task_cancel.execute("call", { task_id: taskId }, undefined, undefined, t.ctx);
				assert.match(res.content[0].text, /Cancelled schedule job\(s\): j1/, res.content[0].text);
				for (const release of pending.splice(0)) release(decision);
				await sleep(500);
				assert.equal(spawns(), before, `the firing is abandoned, not started, after task_cancel(${taskId})`);
			} finally {
				for (const release of pending.splice(0)) release(decision);
				await t.fire("session_shutdown", { reason: "quit" });
			}
		}
	} finally {
		process.env.XIEGENT_DIFFICULTY = "off";
	}
});

test("factory: schedule-time validation rejects what an immediate call rejects, with the same text", async () => {
	const t = await instance();
	const before = spawns();
	const base = { description: "bad call", prompt: "p", subagent_type: "backend", single_reason: SINGLE_REASON };
	const cases = [
		{ ...base, prompt: "" },
		{ ...base, subagent_type: "nope" },
		{ ...base, category: "research" },
		{ ...base, thinking: "extreme" },
	];
	try {
		for (const params of cases) {
			const immediate = await t.run(params).then(
				() => assert.fail(`an immediate call must reject ${JSON.stringify(params)}`),
				(e) => e.message,
			);
			const scheduled = await t.run({ ...params, schedule: "+5m" }).then(
				() => assert.fail(`a scheduled call must reject ${JSON.stringify(params)} at schedule time`),
				(e) => e.message,
			);
			assert.equal(scheduled, immediate, `same error as the immediate call for ${JSON.stringify(params)}`);
		}
		assert.deepEqual((await t.run({ ...base, prompt: "" }).catch((e) => e.message)) || "", "prompt is required");
		assert.equal(spawns(), before, "no child started and no worktree was made");
		await assert.rejects(() => t.tools.task_output.execute("call", { task_id: "j1" }, undefined, undefined, t.ctx), /No schedule job j1/, "no job was created");
	} finally {
		await t.fire("session_shutdown", { reason: "quit" });
	}
});

test("factory: schedule 1m whose worktree step outlasts the interval starts the batch once", async () => {
	// git worktree add takes real time (the fake clock advances in microtasks only), so the next 1m tick
	// lands while the previous firing is still resolving. The job is marked starting from the moment its
	// start() is called, so that tick is a skip and the batch runs once.
	const root = path.join(tmp, "schedule-worktree");
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(path.join(root, "readme.txt"), "base\n");
	const g = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	g("config", "commit.gpgsign", "false");
	g("add", "-A");
	g("commit", "-q", "-m", "base");
	const t = await instance({ testDeps: { autoReview: false } });
	const before = spawns();
	try {
		await t.run({ description: "slow start", prompt: "worktree prompt", subagent_type: "backend", single_reason: SINGLE_REASON, cwd: root, worktree: true, schedule: "1m" });
		await t.advance(MIN);
		// The tick lands before any real timer runs, so the worktree step is still pending here.
		await t.advance(MIN);
		await until(() => spawns() >= before + 1, 20000, "the scheduled child to start");
		await sleep(500);
		assert.equal(spawns(), before + 1, "the firing that was still starting is skipped, not run twice");
		const out = await t.tools.task_output.execute("call", { task_id: "j1" }, undefined, undefined, t.ctx);
		assert.match(out.content[0].text, /runs: 1, skipped 1 firing\(s\) while the previous run was still running/, out.content[0].text);
	} finally {
		await t.fire("session_shutdown", { reason: "quit" });
	}
});

test("factory: XIEGENT_TASK_SCHEDULE=off rejects schedule and drops it from the description", async () => {
	process.env.XIEGENT_TASK_SCHEDULE = "off";
	try {
		const t = await instance();
		try {
			await assert.rejects(
				() => t.run({ description: "nope", prompt: "p", subagent_type: "backend", single_reason: SINGLE_REASON, schedule: "+1m" }),
				/Scheduling is off \(XIEGENT_TASK_SCHEDULE=off\)/,
			);
			assert.ok(!t.tools.task.description.includes("`schedule`:"), "the off switch hides the schedule line");
		} finally {
			await t.fire("session_shutdown", { reason: "quit" });
		}
	} finally {
		delete process.env.XIEGENT_TASK_SCHEDULE;
	}
});
