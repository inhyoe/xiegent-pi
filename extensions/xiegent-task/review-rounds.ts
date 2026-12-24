/**
 * Two lead-facing notices for the task tool's background start message (see ./index.ts):
 * a part that keeps failing review, and a session whose children have been running for another hour.
 *
 * Both are plain text lines, never blocks: the lead reads them in the start result and decides.
 * Pure on purpose — no runtime imports and no timers — so tests drive them with plain state objects.
 */
import type { ChildState } from "./child-run.ts";

/** The base part tag of a description: "[P1a-2] fix" and "[P1] fix" are both part "P1". */
export function partOf(label: string | undefined): string | undefined {
	const m = /^\s*\[(P\d+)/i.exec(label ?? "");
	return m ? m[1].toUpperCase() : undefined;
}

/** Wall time a child state has run so far (running states end at `now`); 0 when it never started. */
function wallMs(s: ChildState, now: number): number {
	const start = s.startedAt ?? s.runStartedAt;
	if (start === undefined) return 0;
	const end = s.endedAt ?? now;
	return Math.max(0, end - start);
}

/** The role suffixes whose finished output is a review verdict: reviewer and security-reviewer both count. */
const REVIEW_TARGET_SUFFIXES = [":reviewer", ":security-reviewer"];

/** Whether a child target is a review task (its FAILs count toward the part's review rounds). */
function isReviewTarget(target: string | undefined): boolean {
	return !!target && REVIEW_TARGET_SUFFIXES.some((suffix) => target.endsWith(suffix));
}

/** Per part, how many finished reviewer tasks ended with a verdict line starting with FAIL. */
export function reviewFailCounts(states: ChildState[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const s of states) {
		// Auto-review escalations carry their loop's FAIL rounds on the implementer state.
		if (typeof s.autoReviewFailCount === "number" && s.autoReviewFailCount > 0) {
			const part = partOf(s.label);
			if (part) counts.set(part, (counts.get(part) ?? 0) + s.autoReviewFailCount);
		}
		if (!isReviewTarget(s.target) || s.status !== "completed") continue;
		const part = partOf(s.label);
		if (!part) continue;
		const first = (s.output ?? "").split("\n").find((line) => line.trim() !== "");
		if (!first || !first.trim().startsWith("FAIL")) continue;
		counts.set(part, (counts.get(part) ?? 0) + 1);
	}
	return counts;
}

/** One line per part that already failed review twice and is about to be worked on again. */
export function reviewRoundNotice(states: ChildState[], startingItems: ChildState[]): string[] {
	const counts = reviewFailCounts(states);
	const lines: string[] = [];
	const noticed = new Set<string>();
	for (const item of startingItems) {
		if (isReviewTarget(item.target)) continue;
		const part = partOf(item.label);
		if (!part || noticed.has(part)) continue;
		const n = counts.get(part) ?? 0;
		if (n < 2) continue;
		noticed.add(part);
		lines.push(`notice: ${part} already failed review ${n} times. Before another round: narrow the scope or defer it as a follow-up, and ask the user once whether to continue.`);
	}
	return lines;
}

/** Time during which at least one child ran: parallel children count once. */
function busyMs(states: ChildState[], now: number): number {
	const spans = states
		.map((s) => ({ start: s.startedAt ?? s.runStartedAt, end: s.endedAt ?? now }))
		.filter((span): span is { start: number; end: number } => span.start !== undefined)
		.sort((a, b) => a.start - b.start);
	let total = 0;
	let reached = -Infinity;
	for (const { start, end } of spans) {
		total += Math.max(0, end - Math.max(start, reached));
		reached = Math.max(reached, end);
	}
	return total;
}

/**
 * The time notice, at most once per hour the user waited: fires when the time with a child running crosses the next
 * full hour above `lastNoticedHours`. Returns the line plus the hour count to remember.
 */
export function timeNotice(states: ChildState[], now: number, lastNoticedHours: number): { line: string; hours: number } | undefined {
	const minutes = Math.floor(busyMs(states, now) / 60_000);
	const hours = Math.floor(minutes / 60);
	if (hours < 1 || hours <= lastNoticedHours) return undefined;
	const added = Math.floor(states.reduce((sum, s) => sum + wallMs(s, now), 0) / 60_000);
	return {
		line: `notice: child tasks have been running for ${minutes} min this session (${added} min added up over parallel ones). Restate done / remaining / blocked in plain words, then the time budget and remaining estimate to the user.`,
		hours,
	};
}
