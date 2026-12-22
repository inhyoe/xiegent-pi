/**
 * Pure completion-notification code split out of ./task-registry.ts: grace-steer timing, the git status block,
 * and the notification body byte cap. No registry imports.
 */
import { redactText } from "../shared/redact.ts";
import { utf8Prefix } from "./utf8.ts";

/** Grace lead time is this share of the run's hard limit... */
export const GRACE_LEAD_RATIO = 0.1;
/** ...clamped to this range: a short run still gets a minute, a long one never more than three. */
export const GRACE_LEAD_MIN_MS = 60_000;
export const GRACE_LEAD_MAX_MS = 180_000;
/** Runs shorter than this get no grace steer: half the run would be the grace turn. */
export const GRACE_MIN_TIMEOUT_MS = 180_000;
export const GRACE_MESSAGE =
	"Time is almost up: stop starting new work and report what you have now — what you changed (files), test results, and what is left — in the required final format.";

/** What a child that ran into its limit gets for its last turn: its step is stopped and it writes its report (child-run.ts onRunLimit). */
export const WRAP_UP_MS = 180_000;
/** The prompt of that last turn; the child's guard blocks every tool call in it (child-guards.ts registerWrapUpGuard). */
export const WRAP_UP_MESSAGE =
	"[xiegent-task] Time is up: the harness stopped your current step, and tools are off now. Write your final report in the required format from what you already know: what you changed (files), which checks passed, failed or did not run, and what is left.";

/**
 * How long before a run's hard time limit the child is steered to stop and report (item H1 grace turn):
 * 10% of the limit clamped to GRACE_LEAD_MIN_MS..GRACE_LEAD_MAX_MS, and never more than half the run
 * (a limit under 2x the lead gets timeoutMs / 2, so the steer still lands mid-run).
 */
export function graceLeadMs(timeoutMs: number): number {
	const lead = Math.min(GRACE_LEAD_MAX_MS, Math.max(GRACE_LEAD_MIN_MS, Math.round(timeoutMs * GRACE_LEAD_RATIO)));
	return Math.min(lead, Math.round(timeoutMs / 2));
}

/** Delay from a run's start until its grace steer, or undefined when the limit gets no grace steer. */
export function graceDelayMs(timeoutMs: number): number | undefined {
	if (!Number.isFinite(timeoutMs) || timeoutMs < GRACE_MIN_TIMEOUT_MS) return undefined;
	return timeoutMs - graceLeadMs(timeoutMs);
}

export interface GraceScheduler {
	/** (Re)arm one run's grace steer. `startedAt` (epoch ms) times it from the run's real start (e.g. after /reload adoption) and identifies the run for fired-once tracking; without it, timed from now with no fired tracking. When the grace moment already passed (adoption inside the last grace lead), the steer fires immediately (delay 0) so the run still gets its one turn. Re-arming a run whose grace already fired is a no-op. */
	arm(id: string, timeoutMs: number, startedAt?: number): void;
	/** Ends one run's grace tracking: clears its pending timer and forgets its fired record. */
	disarm(id: string): void;
	/** Clears pending timers only: fired records survive so a /reload re-arm still skips already-fired runs. */
	disarmAll(): void;
}

/** One armed grace timer. The creating scheduler's clearTimer travels with its handle. */
export interface GraceTimer {
	handle: unknown;
	clearTimer: (handle: unknown) => void;
}
/** Grace timers keyed by task id; pass one shared store across /reload so any instance can disarm. */
export type GraceTimerStore = Map<string, GraceTimer>;
/**
 * Runs whose grace steer already fired, keyed by task id to the firing run's `startedAt`.
 * Pass one shared store across /reload (alongside the timer store) so the adopting instance
 * re-arms only runs that have not fired yet. Entries are forgotten when the run ends
 * (disarm) and replaced when a new run arms; disarmAll keeps them because the runs continue.
 */
export type GraceFiredStore = Map<string, number>;

/**
 * One steer per run, graceLeadMs(timeoutMs) before the hard limit kills the child, so a worker
 * that would be cut off mid-investigation gets one chance to stop starting work and report what it has. Timers and the
 * clock come through deps so tests drive it with fake timers; `steer` returning false (child not
 * running) is fine — the steer is simply lost.
 */
export function createGraceScheduler(deps: {
	steer: (id: string, text: string) => boolean;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (h: unknown) => void;
	now?: () => number;
	/** Shared across extension instances on /reload; timers stay keyed by task id. */
	timers?: GraceTimerStore;
	/** Shared across extension instances on /reload; fired runs stay keyed by task id. */
	fired?: GraceFiredStore;
}): GraceScheduler {
	const setTimer =
		deps.setTimer ??
		((fn: () => void, ms: number) => {
			const h = setTimeout(fn, ms);
			(h as { unref?: () => void }).unref?.();
			return h;
		});
	const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
	const now = deps.now ?? (() => Date.now());
	const timers = deps.timers ?? new Map<string, GraceTimer>();
	const fired = deps.fired ?? new Map<string, number>();
	const clearTimerOnly = (id: string): void => {
		const timer = timers.get(id);
		if (timer !== undefined) {
			timer.clearTimer(timer.handle);
			timers.delete(id);
		}
	};
	const disarm = (id: string): void => {
		clearTimerOnly(id);
		fired.delete(id); // the run ended: its fired record must not block the next run
	};
	return {
		arm(id, timeoutMs, startedAt) {
			// A run whose grace already fired never steers twice, even when /reload re-arms it.
			if (startedAt !== undefined && fired.get(id) === startedAt) return;
			clearTimerOnly(id);
			if (startedAt !== undefined && fired.has(id)) fired.delete(id); // stale record of an older run
			const base = graceDelayMs(timeoutMs);
			if (base === undefined) return;
			const delay = startedAt === undefined ? base : Math.max(0, startedAt + base - now());
			const timer: GraceTimer = { handle: undefined, clearTimer };
			timer.handle = setTimer(() => {
				if (timers.get(id) === timer) timers.delete(id);
				if (startedAt !== undefined) fired.set(id, startedAt);
				try {
					deps.steer(id, GRACE_MESSAGE);
				} catch { /* a throwing steer loses the grace turn, never the run */ }
			}, delay);
			timers.set(id, timer);
		},
		disarm,
		disarmAll() {
			for (const id of [...timers.keys()]) clearTimerOnly(id);
		},
	};
}

/**
 * The line at the end of a run's first message: a child cannot see the clock, so it is told when the run started and when
 * the harness stops it. In the message, not the system prompt, which must stay the same between children (prompt cache).
 * A child without bash is not sent to a command it cannot run. undefined when no limit applies.
 */
export function runClockLine(timeoutMs: number | undefined, startMs: number, bash = true, platform: string = process.platform): string | undefined {
	if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
	const hm = (ms: number) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
	const clock = platform === "win32" ? "`date` (Git Bash) or `Get-Date` (PowerShell)" : "`date`";
	return `Run started ${hm(startMs)} local; the harness stops it at ${hm(startMs + timeoutMs)} (${Math.round(timeoutMs / 60_000)} min limit).${bash ? ` Run ${clock} before you stop for time.` : ""}`;
}

export const GIT_STATUS_LABEL = "Working tree at completion (may include other workers' changes):";
export const GIT_STATUS_MAX_LINES = 30;

/** Formats raw `git status --short --branch` output as the completion block, capped at GIT_STATUS_MAX_LINES lines. */
export function formatGitStatusBlock(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const text = redactText(raw).replace(/\r\n?/g, "\n").replace(/\n+$/, "");
	if (!text.trim()) return undefined;
	const lines = text.split("\n");
	const kept = lines.slice(0, GIT_STATUS_MAX_LINES);
	const note = lines.length > kept.length ? `\n... truncated (${lines.length - kept.length} more lines)` : "";
	return `${GIT_STATUS_LABEL}\n${kept.join("\n")}${note}`;
}

/** Head/tail bytes kept in a completion notification whose body exceeds NOTIFY_BODY_MAX_BYTES. */
export const NOTIFY_HEAD_BYTES = 4096;
export const NOTIFY_TAIL_BYTES = 12288;

/** Body size above which the notification keeps only its head and tail. Large enough that a normal report arrives whole: a cut report costs the lead a task_output request. */
export const NOTIFY_BODY_MAX_BYTES = 16384;

/** How far a cut may move to reach a line boundary; keeps both ends within their byte budget. */
const NOTIFY_SNAP_BYTES = 200;

/** Keep the head and verdict tail, including the omission marker in the byte budget. */
export function trimNotificationBody(text: string, id: string): string {
	const bytes = Buffer.byteLength(text);
	if (bytes <= NOTIFY_BODY_MAX_BYTES) return text;
	const marker = (n: number) => `\n[… ${n} bytes omitted in middle — retained report via task_output(task_id="${id}"); follow next cursor]\n`;
	let head = utf8Prefix(text, NOTIFY_HEAD_BYTES);
	const last = head.lastIndexOf("\n");
	if (last >= 0 && Buffer.byteLength(head.slice(last)) <= NOTIFY_SNAP_BYTES) head = head.slice(0, last);

	// Only encode the bounded suffix, then skip continuation bytes at its left edge.
	const limit = NOTIFY_TAIL_BYTES - Buffer.byteLength(marker(bytes));
	const suffix = Buffer.from(text.slice(-limit));
	let start = suffix.length - limit;
	while ((suffix[start] & 0xc0) === 0x80) start++;
	const first = suffix.indexOf(10, start);
	if (first >= 0 && first + 1 - start <= NOTIFY_SNAP_BYTES) start = first + 1;
	const tail = suffix.toString("utf8", start);
	return head + marker(bytes - Buffer.byteLength(head) - Buffer.byteLength(tail)) + tail;
}
