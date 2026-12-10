/**
 * Pure completion-notification code split out of ./task-registry.ts: grace-steer timing, the git status block,
 * and the notification body byte cap. No registry imports.
 */
import { redactText } from "../shared/redact.ts";

/** Grace lead time is this share of the run's hard limit... */
export const GRACE_LEAD_RATIO = 0.1;
/** ...clamped to this range: a short run still gets a minute, a long one never more than three. */
export const GRACE_LEAD_MIN_MS = 60_000;
export const GRACE_LEAD_MAX_MS = 180_000;
/** Runs shorter than this get no grace steer: half the run would be the grace turn. */
export const GRACE_MIN_TIMEOUT_MS = 180_000;
export const GRACE_MESSAGE =
	"Time is almost up: stop starting new work and report what you have now — what you changed (files), test results, and what is left — in the required final format.";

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
export const NOTIFY_HEAD_BYTES = 1024;
export const NOTIFY_TAIL_BYTES = 3072;

/** Body size above which the notification keeps only its head and tail. */
export const NOTIFY_BODY_MAX_BYTES = 4096;

/** How far a cut may move to reach a line boundary; keeps both ends within their byte budget. */
const NOTIFY_SNAP_BYTES = 200;

/**
 * The completion-notification body: the whole text up to NOTIFY_BODY_MAX_BYTES, else its first
 * NOTIFY_HEAD_BYTES and last NOTIFY_TAIL_BYTES around one omission line. The lead reads the full text with
 * task_output, and reports end with Done:/Verified:/Open:, so the tail is what the notification must keep.
 * Cuts never split a UTF-16 surrogate pair or a multi-byte character (they count UTF-8 bytes per code
 * point), and back off to a line boundary when one is within NOTIFY_SNAP_BYTES of the cut.
 */
export function trimNotificationBody(text: string, id: string): string {
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes <= NOTIFY_BODY_MAX_BYTES) return text;
	const omittedKb = Math.max(1, Math.round((bytes - NOTIFY_HEAD_BYTES - NOTIFY_TAIL_BYTES) / 1024));
	const marker = `[… ${omittedKb} KB omitted in middle — full output via task_output("${id}")]`;
	return `${cutBytes(text, NOTIFY_HEAD_BYTES, true)}\n${marker}\n${cutBytes(text, bytes - NOTIFY_TAIL_BYTES, false)}`;
}

/** The first `max` bytes of `text` (fromStart) or its last ones, moved back to a line boundary when one is close. */
function cutBytes(text: string, max: number, fromStart: boolean): string {
	const chars = Array.from(text); // code points: never splits a surrogate pair
	const sizes = chars.map((c) => Buffer.byteLength(c, "utf8"));
	const total = sizes.reduce((a, b) => a + b, 0);
	if (fromStart) {
		let used = 0;
		let end = 0;
		while (end < chars.length && used + sizes[end] <= max) used += sizes[end++];
		let back = 0;
		for (let at = end; at > 0 && back + sizes[at - 1] <= NOTIFY_SNAP_BYTES; ) {
			const c = chars[at - 1];
			back += sizes[at - 1];
			at--;
			if (c === "\n") return chars.slice(0, at).join("");
		}
		return chars.slice(0, end).join("");
	}
	let used = 0;
	let start = chars.length;
	while (start > 0 && used + sizes[start - 1] <= total - max) used += sizes[--start];
	let fwd = 0;
	for (let at = start; at < chars.length && fwd + sizes[at] <= NOTIFY_SNAP_BYTES; ) {
		const c = chars[at];
		fwd += sizes[at];
		at++;
		if (c === "\n") return chars.slice(at).join("");
	}
	return chars.slice(start).join("");
}
