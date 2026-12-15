/**
 * ask_user timeout guard (R4 of docs/specs/2026-11-07-ask-notify-bg-wait-design.md).
 *
 * A lead that calls ask_user while a child task runs waits on the answer; if the answer never comes
 * (the 2026-11-07 stall: 58 minutes on one approval), finished children pile up unread. So while at
 * least one child is active the call must carry a bounded timeout. Pure: the caller counts the active
 * tasks. Active means `running` or `queued` (a child waiting out the automatic retry delay keeps
 * working afterwards); idle-open completed tasks and scheduled jobs do not count.
 */

/** Shortest accepted ask_user timeout (ms): below a minute the question is gone before anyone reads it. */
export const ASK_TIMEOUT_MIN_MS = 60_000;
/** Longest accepted ask_user timeout (ms): a quarter hour is the most waiting one question may hold. */
export const ASK_TIMEOUT_MAX_MS = 900_000;

/** The timeout (ms) filled in when the lead calls ask_user without one: ten minutes, inside the accepted range. */
export const ASK_TIMEOUT_DEFAULT_MS = 600_000;

/** Appended to an ask_user result that carries no answer (timeout or cancel): do only what can be undone. */
export const ASK_NO_ANSWER_NOTE =
	"[xiegent] No answer (timed out or cancelled). Proceed with the recommended option only for reversible work; do not perform hard-to-reverse actions (deploy, making public, delete, external upload, payment, merge) and leave them under 'Decision request:' in the report.";

/** What the blocked call must do instead, quoted in the block reason. */
export const ASK_TIMEOUT_HINT = "Call again with timeout (e.g. 300000) and state the default in the description. Proceed with the default when time expires.";

/**
 * The block reason for one ask_user call while `activeCount` child tasks run or wait to retry, or undefined
 * to let it pass. `timeout` passes only as a real number (a numeric string is not a number) inside the
 * accepted range.
 */
export function askTimeoutBlock(input: unknown, activeCount: number): string | undefined {
	if (typeof activeCount !== "number" || !Number.isFinite(activeCount) || activeCount < 1) return undefined;
	const timeout = (input as { timeout?: unknown } | null | undefined)?.timeout;
	const bounded =
		typeof timeout === "number" && Number.isFinite(timeout) && timeout >= ASK_TIMEOUT_MIN_MS && timeout <= ASK_TIMEOUT_MAX_MS;
	if (bounded) return undefined;
	const shown = timeout === undefined ? "missing timeout" : `timeout=${JSON.stringify(timeout)} is not a number in 60000..900000ms`;
	return `ask_user: ${shown}, while ${activeCount} task(s) are running. Without an answer, their results wait unhandled. ${ASK_TIMEOUT_HINT}`;
}
