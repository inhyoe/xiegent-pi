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
	"[xiegent] 답이 없다(시간 초과 또는 취소). 되돌릴 수 있는 일만 추천안으로 진행하고, 배포·공개 전환·삭제·외부 업로드·결제·병합처럼 되돌리기 어려운 일은 하지 말고 보고의 결정 요청에 남겨라.";

/** What the blocked call must do instead, quoted in the block reason. */
export const ASK_TIMEOUT_HINT = "timeout(예: 300000)과 기본값을 설명에 넣어 다시 호출하라. 시간이 지나면 기본값으로 진행하라.";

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
	const shown = timeout === undefined ? "timeout이 없다" : `timeout=${JSON.stringify(timeout)}은(는) 60000~900000ms의 숫자가 아니다`;
	return `ask_user: ${shown}, 그런데 실행 중인 작업 ${activeCount}개가 있다. 답이 오지 않으면 그 결과들이 처리되지 않은 채 계속 기다린다. ${ASK_TIMEOUT_HINT}`;
}
