/**
 * Xiegent replycheck 긴 응답 경고(순수 판정). 회고 compaction-long-edit-stall(2026-11-15):
 * 리드가 긴 edit·write 인자를 한 응답에 만들다 화면에 아무것도 없이 멈춘다.
 * 응답 하나가 오래 걸렸거나(durationMs) 출력이 크면(usage.output) 다음 tool_result에 붙일 경고를 돌려준다.
 */

/** 이 시간을 넘긴 응답(ms)은 길다고 본다(경계값 120초 자체는 길지 않다). */
export const LONG_TURN_MS = 120_000;
/** 이 출력 토큰 수를 넘긴 응답은 길다고 본다(경계값 5,000 자체는 길지 않다). */
export const LONG_TURN_OUTPUT_TOKENS = 5_000;

export const LONG_TURN_NOTICE =
	"[xiegent-replycheck] Your last response took over 2 minutes or 5,000 tokens. Split long edit/write arguments by document or section (around 40 lines) and edit one at a time.";

const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/**
 * assistant 메시지(message_end)가 길었으면 경고 문구, 아니면 undefined.
 * durationMs는 pi가 단조 시계로 잰 값이라 되감김(음수)·누락이면 시간 조건만 건너뛴다.
 * shortcut: durationMs가 없는 옛 메시지는 시간 검사를 못 한다(토큰 검사만), 시작 시각 폴백이 필요해지면 timestamp를 더한다.
 */
export function longTurnNotice(message: unknown): string | undefined {
	if (typeof message !== "object" || message === null) return undefined;
	const m = message as { role?: unknown; durationMs?: unknown; usage?: unknown };
	if (m.role !== "assistant") return undefined;
	const durationMs = num(m.durationMs);
	const output = typeof m.usage === "object" && m.usage !== null ? num((m.usage as { output?: unknown }).output) : undefined;
	if ((durationMs !== undefined && durationMs > LONG_TURN_MS) || (output !== undefined && output > LONG_TURN_OUTPUT_TOKENS)) {
		return LONG_TURN_NOTICE;
	}
	return undefined;
}
