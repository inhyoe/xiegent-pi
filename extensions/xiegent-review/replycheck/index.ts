/**
 * Xiegent replycheck: 리드 세션에서만 각 사용자 턴의 최종 답을 검사하고,
 * 위반이면 턴당 최대 한 번 교정 후속 메시지를 보낸다.
 *
 * - 리드 전용 (`PI_TASK_DEPTH`>=1이면 등록 안 함); `XIEGENT_REPLYCHECK=off`로 끈다.
 * - `agent_settled`에서 최신 user 메시지 뒤의 assistant 메시지만 최종 답으로 본다
 *   (재시도·복구가 agent_end 뒤에 또 실행될 수 있어 agent_end는 최종이 아니다.
 *   새 작업을 취소해 답이 없으면 이전 턴의 답을 판정하지 않는다).
 * - 중단된 실행(`event.aborted`)과 stopReason이 aborted/error인 답은 건너뛴다.
 * - 위반이면 `pi.sendUserMessage`로 새 턴을 열어 리드가 다음 메시지에서 고치게 한다.
 *   텔레그램 턴은 replycheck.ts의 decideFollowup이 건너뛴다: 브리지가 agent_end에서
 *   활성 턴을 비워 후속 턴의 답이 원래 chat/thread가 아닌 배정/기본 대상으로 간다.
 * - 유발 턴에는 다시 걸지 않는다: 마지막 user 메시지가 우리 마커로 시작하면 건너뛴다.
 * - 쓰기 직전 알림: 에이전트 실행 한 번에 최대 한 번, 영어가 대부분인 `tool_result`
 *   끝에 KOREAN_NOTICE 한 줄을 붙여 리드가 답을 쓰기 전에 보게 한다(agent_start마다 초기화).
 * - 드리프트 알림: 보이는 assistant 텍스트가 영어면(message_end) 다음 `tool_result`에
 *   결과 언어와 무관하게 KOREAN_DRIFT_NOTICE를 붙인다(같은 실행에서도 drift마다 1회). 같은 실행의 두 번째
 *   drift부터는 repeatedDriftNotice를 결과 맨 앞에 붙이고 직전 영어 글을 인용한다(개수는 agent_start마다 초기화).
 * - 긴 응답 경고: assistant 응답 하나가 120초 또는 출력 5,000토큰을 넘으면(message_end의 durationMs·usage.output)
 *   다음 `tool_result` 맨 앞에 LONG_TURN_NOTICE를 한 번 붙인다(알림만, 도구 호출은 막지 않는다. agent_start마다 초기화).
 * - 순수 판정은 replycheck.ts·long-turn.ts에 있고, 이 파일은 배선만 한다. 핸들러는 절대 던지지 않는다.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { claimFollowup, settleKey } from "../../shared/followup-claim.ts";
import { isOrcaWorker } from "../../shared/orca-worker.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { pendingWakeups } from "../../shared/wake-state.ts";
import { anchorUserText } from "../continue/continue.ts";
import { longTurnNotice } from "./long-turn.ts";
import {
	KOREAN_DRIFT_NOTICE,
	KOREAN_HEAD_NOTICE,
	KOREAN_NOTICE,
	REPLYCHECK_MARKER,
	branchMessages,
	decideFollowup,
	hasEnglishAside,
	isLongForeignResult,
	messageText,
	needsKoreanRewrite,
	repeatedDriftNotice,
	settledTurn,
	toolResultNeedsNotice,
	userAskedOtherLanguage,
} from "./replycheck.ts";

export default function xiegentReplycheck(pi: ExtensionAPI): void {
	if (taskDepth() >= 1) return;
	if (isOff("XIEGENT_REPLYCHECK")) return;
	// 일반 알림은 에이전트 실행 한 번당 최대 한 번. agent_start마다 되돌린다.
	// drift 플래그는 다음 모델 요청이 시작되면(turn_start) 낡은 것으로 보고 지운다.
	let noticed = false;
	let drifted = false;
	// 이번 실행에서 감지한 영어 글 수와 마지막 영어 글. 두 번째부터 알림을 결과 맨 앞에 둔다.
	let driftCount = 0;
	let lastDriftText = "";
	// 긴 응답이 남긴 경고. 다음 tool_result가 가져가면 비운다(응답마다 한 번).
	let longTurn: string | undefined;
	pi.on("agent_start", () => {
		longTurn = undefined;
		noticed = false;
		drifted = false;
		driftCount = 0;
		lastDriftText = "";
	});
	pi.on("turn_start", () => {
		drifted = false;
	});
	pi.on("message_end", (event) => {
		try {
			if (isOrcaWorker()) return undefined;
			if (event?.message?.role === "assistant") {
				longTurn = longTurnNotice(event.message) ?? longTurn;
				const text = messageText(event.message);
				if (needsKoreanRewrite(text) || hasEnglishAside(text)) {
					drifted = true;
					driftCount += 1;
					lastDriftText = typeof text === "string" ? text : "";
				}
			}
		} catch {
			// Notification-only: ignore.
		}
		return undefined;
	});
	pi.on("tool_result", (event, ctx) => {
		try {
			if (isOrcaWorker()) return undefined;
			// 긴 응답 경고는 언어 알림과 무관하게 이 결과 맨 앞에 한 번 붙는다.
			const lead = longTurn ? [{ type: "text" as const, text: longTurn }] : [];
			longTurn = undefined;
			const leadOnly = () => (lead.length ? { content: [...lead, ...(Array.isArray(event.content) ? event.content : [])] } : undefined);
			// drift 알림은 일반 알림이 이미 나갔어도 drift마다 나간다.
			if (!drifted && noticed) return leadOnly();
			const needsNotice = toolResultNeedsNotice(event.content);
			const longForeign = isLongForeignResult(event.content);
			if (!drifted && !needsNotice && !longForeign) return leadOnly();
			try {
				const messages = branchMessages(ctx.sessionManager.getBranch());
				if (userAskedOtherLanguage(anchorUserText(messages))) return leadOnly();
			} catch {
				// 사용자 언어를 못 읽으면 알림은 붙인다(한국어가 기본).
			}
			noticed = true;
			const isDrift = drifted;
			drifted = false;
			const content = Array.isArray(event.content) ? event.content : [];
			if (isDrift && driftCount >= 2) {
				return { content: [...lead, { type: "text" as const, text: repeatedDriftNotice(driftCount, lastDriftText) }, ...content] };
			}
			const head = longForeign ? [{ type: "text" as const, text: KOREAN_HEAD_NOTICE }] : [];
			const tail = isDrift || (needsNotice && !longForeign) ? [{ type: "text" as const, text: isDrift ? KOREAN_DRIFT_NOTICE : KOREAN_NOTICE }] : [];
			return { content: [...lead, ...head, ...content, ...tail] };
		} catch {
			return undefined;
		}
	});
	pi.on("agent_settled", (event, ctx) => {
		try {
			if (isOrcaWorker()) return;
			if (event.aborted) return;
			const messages = branchMessages(ctx.sessionManager.getBranch());
			const turn = settledTurn(messages);
			if (!turn || turn.abortedOrErrored) return;
			const { userPrompt, reply } = turn;
			if (userPrompt.trimStart().startsWith(REPLYCHECK_MARKER)) return;
			if (!reply) return;
			const followup = decideFollowup(reply, anchorUserText(messages), pendingWakeups());
			if (followup && claimFollowup(settleKey(ctx), "replycheck")) pi.sendUserMessage(followup);
		} catch {
			// Notification-only: ignore.
		}
	});
}
