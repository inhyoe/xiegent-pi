/**
 * Scheduled runs for xiegent-task (`task.schedule`, see ./index.ts).
 *
 * Parses one schedule (a relative delay, an ISO 8601 time, an interval, or a 5-field cron in local
 * time), computes the next fire time, and fires the batch through a caller-supplied `start`
 * closure — the extension re-enters the `task` tool, so a firing validates and starts exactly as a
 * direct call would.
 *
 * Jobs live in the lead process's memory only: session end or /reload forgets them. The clock and
 * the timer come through function arguments so tests inject a fake clock; the module has no pi
 * imports.
 */
import { redactText } from "../shared/redact.ts";

/** Shortest interval `5m` / `1h` may express. */
export const MIN_INTERVAL_MS = 60_000;
/** How far ahead an ISO 8601 time may point. */
export const MAX_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;

/** The formats `schedule` accepts; appended to every parse error and repeated in the tool description. */
export const SCHEDULE_FORMATS = [
	"Accepted schedule formats:",
	"  +10m, +2h, +1d      run once, that long from now",
	"  2026-03-01T09:00    run once at an ISO 8601 time (local time unless it carries an offset), within 30 days",
	"  5m, 1h              run every 5 minutes / every hour (shortest 1m)",
	'  "0 9 * * 1"         5-field cron in local time: minute hour day-of-month month day-of-week',
	"                      each field takes *, a number, a range a-b, a list a,b, or a step */n",
].join("\n");

export interface CronFields {
	minute: number[];
	hour: number[];
	dom: number[];
	month: number[];
	dow: number[];
	/** True when the field was written as `*`: an unrestricted day field defers to the other one. */
	domAny: boolean;
	dowAny: boolean;
}

export type ScheduleSpec =
	| { kind: "once"; at: number; label: string }
	| { kind: "interval"; everyMs: number; label: string }
	| { kind: "cron"; fields: CronFields; label: string };

export type ParseSchedule = { ok: true; spec: ScheduleSpec } | { ok: false; error: string };

const pad = (n: number): string => String(n).padStart(2, "0");

/** Local wall-clock time of an epoch ms: `2026-03-01 09:00`. Cron and next-fire text use local time. */
export function formatLocal(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A span in words: `45s`, `3m 12s`, `2h 5m`, `27h`. */
export function formatSpan(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${s % 60 ? ` ${s % 60}s` : ""}`;
	return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
}

const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const daysInMonth = (year: number, month: number): number =>
	month === 2 && (year % 4 !== 0 || (year % 100 === 0 && year % 400 !== 0)) ? 28 : (MONTH_DAYS[month - 1] ?? 0);
const validFireTime = (at: number): boolean => Number.isFinite(new Date(at).getTime());

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

// ---------------------------------------------------------------- cron

const CRON_FIELDS = [
	{ name: "minute", min: 0, max: 59 },
	{ name: "hour", min: 0, max: 23 },
	{ name: "day-of-month", min: 1, max: 31 },
	{ name: "month", min: 1, max: 12 },
	{ name: "day-of-week", min: 0, max: 7 },
];

/** One cron field: `*`, `a`, `a-b`, `a,b,...`, each with an optional `/n` step. Throws on anything else. */
function parseCronField(text: string, name: string, min: number, max: number): number[] {
	const values = new Set<number>();
	for (const piece of text.split(",")) {
		const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(piece);
		if (!m) throw new Error(`cron ${name} "${piece}" is not *, a number, a range a-b, a list a,b or a step */n`);
		let lo: number;
		let hi: number;
		if (m[1] === "*") {
			lo = min;
			hi = max;
		} else if (m[1].includes("-")) {
			const [from, to] = m[1].split("-").map(Number);
			lo = from;
			hi = to;
			if (lo > hi) throw new Error(`cron ${name} range "${m[1]}" is backwards`);
		} else {
			lo = Number(m[1]);
			// `5/10` steps from 5 to the field's maximum, like Vixie cron.
			hi = m[2] === undefined ? lo : max;
		}
		const step = m[2] === undefined ? 1 : Number(m[2]);
		if (step < 1) throw new Error(`cron ${name} step must be 1 or more`);
		if (lo < min || hi > max) throw new Error(`cron ${name} value ${lo < min ? lo : hi} is out of range ${min}-${max}`);
		for (let v = lo; v <= hi; v += step) values.add(v);
	}
	return [...values].sort((a, b) => a - b);
}

function parseCron(text: string): CronFields {
	const parts = text.split(/\s+/).filter(Boolean);
	if (parts.length !== 5) throw new Error(`cron needs 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}`);
	const [minute, hour, dom, month, dow] = parts.map((p, i) => parseCronField(p, CRON_FIELDS[i].name, CRON_FIELDS[i].min, CRON_FIELDS[i].max));
	// 7 is Sunday too; normalize so a day-of-week list stays one form.
	const days = [...new Set(dow.map((d) => (d === 7 ? 0 : d)))].sort((a, b) => a - b);
	return { minute, hour, dom, month, dow: days, domAny: parts[2].trim() === "*", dowAny: parts[4].trim() === "*" };
}

/**
 * Standard cron day rule: a `*` day field defers to the other one, and when both are restricted a day
 * matches if either matches.
 */
function dayMatches(fields: CronFields, day: Date): boolean {
	const domHit = fields.dom.includes(day.getDate());
	const dowHit = fields.dow.includes(day.getDay());
	if (fields.domAny && fields.dowAny) return true;
	if (fields.domAny) return dowHit;
	if (fields.dowAny) return domHit;
	return domHit || dowHit;
}

/**
 * The first cron fire strictly after `after`, in local time. The month and the day rule (see
 * dayMatches) have to match. A local time that does not exist that day (a spring-forward DST gap) is
 * skipped in favour of the next valid one; a time that exists twice (a fall-back hour) fires at its
 * first occurrence.
 */
function nextCronFire(fields: CronFields, after: number): number | undefined {
	const first = new Date(after + 60_000);
	const firstDay = new Date(first.getFullYear(), first.getMonth(), first.getDate());
	// A century not divisible by 400 can leave eight years between leap days.
	for (let i = 0; i < 366 * 8; i++) {
		const day = new Date(firstDay.getFullYear(), firstDay.getMonth(), firstDay.getDate() + i);
		if (!fields.month.includes(day.getMonth() + 1)) continue;
		if (!dayMatches(fields, day)) continue;
		for (const h of fields.hour) {
			for (const m of fields.minute) {
				const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
				const back = new Date(at);
				// A spring-forward gap has no such local time: the Date rolls forward, so skip it.
				if (back.getHours() !== h || back.getMinutes() !== m) continue;
				if (at > after) return at;
			}
		}
	}
	return undefined;
}

// ---------------------------------------------------------------- schedule text

/**
 * Parses one `schedule` value. `now` (epoch ms) anchors the relative forms and bounds the ISO form.
 * Errors name the problem and list the accepted formats, so the lead can fix the call at once.
 */
export function parseSchedule(text: string, now: number): ParseSchedule {
	const raw = String(text ?? "").trim();
	const fail = (why: string): ParseSchedule => ({ ok: false, error: `Invalid schedule "${redactText(raw)}": ${why}\n${SCHEDULE_FORMATS}` });
	if (!raw) return fail("it is empty");

	// +10m / +2h / +1d: once, after a delay.
	const rel = /^\+(\d+)([smhd])$/.exec(raw);
	if (rel) {
		if (Number(rel[1]) <= 0) return fail("the delay must be more than zero");
		const at = now + Number(rel[1]) * UNIT_MS[rel[2]];
		if (!validFireTime(at)) return fail("the delay is out of range");
		return { ok: true, spec: { kind: "once", at, label: `once at ${formatLocal(at)} (+${rel[1]}${rel[2]})` } };
	}

	// 5m / 1h: interval, at least a minute.
	const every = /^(\d+)([smhd])$/.exec(raw);
	if (every) {
		const ms = Number(every[1]) * UNIT_MS[every[2]];
		if (!validFireTime(now + ms)) return fail("the interval is out of range");
		if (ms < MIN_INTERVAL_MS) return fail("the shortest interval is 1m; write +30s for a single run after 30 seconds");
		return { ok: true, spec: { kind: "interval", everyMs: ms, label: `every ${raw}` } };
	}

	// ISO 8601 timestamp: once, at an absolute time.
	const iso = /^(\d{4})-(\d{2})-(\d{2})T/.exec(raw);
	if (iso) {
		const [, year, month, day] = iso.map(Number);
		if (day < 1 || day > daysInMonth(year, month)) return fail("it is not a valid calendar date");
		const at = Date.parse(raw);
		if (!Number.isFinite(at)) return fail("it is not a valid ISO 8601 timestamp");
		if (at <= now) return fail(`it is in the past (now is ${formatLocal(now)})`);
		if (at > now + MAX_AHEAD_MS) return fail(`it is more than 30 days ahead (now is ${formatLocal(now)})`);
		return { ok: true, spec: { kind: "once", at, label: `once at ${formatLocal(at)}` } };
	}

	// 5-field cron. Three or more words is a cron attempt, so a 6-field one gets the cron error.
	const words = raw.split(/\s+/).filter(Boolean);
	if (words.length >= 3) {
		try {
			const fields = parseCron(raw);
			if (!fields.domAny && fields.dowAny && !fields.month.some((m) => fields.dom.some((d) => d <= MONTH_DAYS[m - 1]))) {
				return fail("the cron calendar has no matching day");
			}
			return { ok: true, spec: { kind: "cron", fields, label: `cron "${words.join(" ")}" (local time)` } };
		} catch (e) {
			return fail(e instanceof Error ? e.message : String(e));
		}
	}
	return fail("it is not one of the formats below");
}

/** The first fire time strictly after `after`; undefined once a one-shot time has passed. */
export function nextFireAt(spec: ScheduleSpec, after: number): number | undefined {
	if (spec.kind === "once") return spec.at > after ? spec.at : undefined;
	if (spec.kind === "interval") return after + spec.everyMs;
	return nextCronFire(spec.fields, after);
}

// ---------------------------------------------------------------- scheduler

/** One registered schedule. `start` runs the batch of one firing and resolves to the task ids it started. */
export interface ScheduleJob {
	id: string;
	/** The schedule text as the caller wrote it. */
	text: string;
	spec: ScheduleSpec;
	/** Epoch ms of the next firing; undefined once a one-shot job has fired or the job is cancelled. */
	nextFireAt?: number;
	runs: number;
	/** Task ids the last firing started; the skip check asks whether any of them is still running. */
	lastTaskIds: string[];
	/**
	 * True from the moment `start` is called until it settles: the ids of the batch are still unknown
	 * then, so the stillRunning check cannot see it yet and a tick inside that window is skipped too.
	 */
	starting: boolean;
	/** Firings skipped because the previous run of this job was still running. */
	skipped: number;
	createdAt: number;
	/** The last fire-time failure (the batch no longer validates); cleared by a firing that starts. */
	lastError?: string;
	start: () => Promise<string[]>;
}

export interface SchedulerDeps {
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	/** True when any of these task ids is still running; interval and cron jobs then skip the firing. */
	stillRunning?: (taskIds: string[]) => boolean;
	/** Where skip and start-failure lines go (default console.error). */
	log?: (line: string) => void;
}

export interface Scheduler {
	/** Registers a job; throws with the accepted formats when the schedule text is invalid. */
	add(scheduleText: string, start: () => Promise<string[]>): ScheduleJob;
	get(id: string): ScheduleJob | undefined;
	list(): ScheduleJob[];
	/** The task_output text of one job: format, next fire, run count, last task ids. */
	describe(id: string): string;
	/** Cancels one job or "all"; returns the cancelled job ids (empty when nothing matched). */
	cancel(id: string): string[];
	/** Prefixes a completion message with the `[schedule jN fired]` notes of the tasks it carries. */
	annotate(content: string): string;
	/** session_shutdown: clears every timer. Jobs are memory-only, so nothing is persisted. */
	dispose(): void;
}

export function createScheduler(deps: SchedulerDeps = {}): Scheduler {
	const now = deps.now ?? (() => Date.now());
	const setTimer =
		deps.setTimer ??
		((fn: () => void, ms: number) => {
			const h = setTimeout(fn, ms);
			(h as { unref?: () => void }).unref?.();
			return h;
		});
	const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
	const log = deps.log ?? ((line: string) => console.error(line));
	const jobs = new Map<string, ScheduleJob>();
	const timers = new Map<string, unknown>();
	/** Task id → the note line its completion notification is prefixed with. */
	const notes = new Map<string, string>();
	/** Longest delay setTimeout honours: a longer one fires after 1 ms, so the timer is armed in chunks. */
	const MAX_TIMER_MS = 2_147_483_647;
	let seq = 0;
	let disposed = false;

	const clear = (id: string): void => {
		const handle = timers.get(id);
		if (handle === undefined) return;
		clearTimer(handle);
		timers.delete(id);
	};
	/**
	 * Arms at most MAX_TIMER_MS ahead, however far the fire time is: setTimeout overflows to 1 ms. Each
	 * wake re-reads the clock and arms again, so a wall clock that jumps backwards also waits correctly.
	 */
	const armFrom = (job: ScheduleJob, at: number): void => {
		if (disposed || jobs.get(job.id) !== job) return;
		const delay = at - now();
		if (delay > MAX_TIMER_MS) {
			timers.set(
				job.id,
				setTimer(() => armFrom(job, at), MAX_TIMER_MS),
			);
			return;
		}
		timers.set(
			job.id,
			setTimer(() => {
				timers.delete(job.id);
				const actual = now();
				if (actual < at) armFrom(job, at);
				else void fire(job, actual);
			}, Math.max(0, delay)),
		);
	};
	const arm = (job: ScheduleJob): void => {
		clear(job.id);
		if (disposed || job.nextFireAt === undefined) return;
		armFrom(job, job.nextFireAt);
	};
	/**
	 * Computes the next firing from `at` (the moment this firing really happened). A late timer — the
	 * computer slept, the clock jumped — therefore lands on the next regular time from now instead of
	 * replaying the missed runs.
	 */
	const advance = (job: ScheduleJob, at: number): void => {
		job.nextFireAt = nextFireAt(job.spec, Math.max(at, job.nextFireAt ?? at));
		arm(job);
	};
	const fire = async (job: ScheduleJob, at: number): Promise<void> => {
		if (disposed || jobs.get(job.id) !== job) return;
		const previousRunning = job.starting || (job.lastTaskIds.length > 0 && (deps.stillRunning?.(job.lastTaskIds) ?? false));
		if (previousRunning) {
			job.skipped++;
			log(`[schedule ${job.id}] skipped: the previous run is still running (${job.lastTaskIds.length ? job.lastTaskIds.join(", ") : "still starting"})`);
			advance(job, at);
			return;
		}
		const skipped = job.skipped;
		job.skipped = 0;
		job.runs++;
		const note = `[schedule ${job.id} fired${skipped ? `; skipped ${skipped} firing(s) because the previous run was still running` : ""}]`;
		// Arm the next firing before starting: a throwing start never stops a recurring job.
		advance(job, at);
		for (const id of job.lastTaskIds) notes.delete(id);
		job.lastTaskIds = [];
		// Marked before the await: a worktree preparation or routing slower than the interval makes the
		// next tick land on a firing that is starting, and starting it twice would run the batch twice.
		job.starting = true;
		try {
			const ids = await job.start();
			job.lastTaskIds = (ids ?? []).filter(Boolean);
			job.lastError = undefined;
			for (const id of job.lastTaskIds) notes.set(id, note);
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			job.lastError = message;
			log(`[schedule ${job.id}] fired but the batch did not start: ${message}`);
		} finally {
			job.starting = false;
		}
	};

	return {
		add: (scheduleText, start) => {
			const at = now();
			const parsed = parseSchedule(scheduleText, at);
			if (!parsed.ok) throw new Error(parsed.error);
			const next = nextFireAt(parsed.spec, at);
			if (next === undefined || !validFireTime(next)) throw new Error("Schedule has no upcoming valid fire time.");
			const job: ScheduleJob = {
				id: `j${++seq}`,
				text: String(scheduleText ?? "").trim(),
				spec: parsed.spec,
				runs: 0,
				lastTaskIds: [],
				starting: false,
				skipped: 0,
				createdAt: at,
				start,
				nextFireAt: next,
			};
			jobs.set(job.id, job);
			arm(job);
			return job;
		},

		get: (id) => jobs.get(id),
		list: () => [...jobs.values()],

		describe: (id) => {
			const job = jobs.get(id);
			if (!job) throw new Error(`No schedule job ${id}. Known: ${[...jobs.keys()].join(", ") || "none"}`);
			const at = now();
			const next =
				job.nextFireAt === undefined
					? "none (one-shot, already fired)"
					: `${formatLocal(job.nextFireAt)} local time, in ${formatSpan(job.nextFireAt - at)}`;
			const lines = [
				`${job.id} schedule "${redactText(job.text)}" — ${job.spec.label}`,
				`next fire: ${next}`,
				`runs: ${job.runs}${job.skipped ? `, skipped ${job.skipped} firing(s) while the previous run was still running` : ""}`,
				`last tasks: ${job.lastTaskIds.join(", ") || "none yet"}`,
			];
			if (job.lastError) lines.push(`last error: ${redactText(job.lastError)}`);
			lines.push("Scheduled jobs live in this session's memory only: session end or /reload forgets them.");
			return lines.join("\n");
		},

		cancel: (id) => {
			const targets = id === "all" ? [...jobs.values()] : [jobs.get(id)].filter((j): j is ScheduleJob => Boolean(j));
			const cancelled: string[] = [];
			for (const job of targets) {
				clear(job.id);
				job.nextFireAt = undefined;
				jobs.delete(job.id);
				for (const t of job.lastTaskIds) notes.delete(t);
				cancelled.push(job.id);
			}
			return cancelled;
		},

		annotate: (content) => {
			const lines = [...content.matchAll(/<task-notification task_id="([^"]+)"/g)]
				.map((m) => notes.get(m[1]))
				.filter((n): n is string => Boolean(n))
				.filter((n, i, all) => all.indexOf(n) === i);
			return lines.length ? `${lines.join("\n")}\n${content}` : content;
		},

		dispose: () => {
			disposed = true;
			for (const id of [...timers.keys()]) clear(id);
			jobs.clear();
			notes.clear();
		},
	};
}
