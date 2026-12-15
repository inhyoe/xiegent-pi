/**
 * Xiegent longcall: 30초를 넘을 수 있는 bash 호출은 막지 않고, 같은 응답의 도구
 * 호출 앞에 무엇을·얼마나·왜 기다리는지 한 줄 쓰라고 경고한다.
 * 다만 리드(depth 0)의 폴링(포그라운드 sleep 합계 5초 이상, while/until 루프 안
 * sleep, gh run watch/--watch)은 막고 bg_run을 쓰라고 한다.
 *
 * - 리드 세션에서만 동작 (`PI_TASK_DEPTH`>=1 이면 등록 안 함).
 * - `XIEGENT_LONGCALL=off` 로 끔.
 * - 대상 도구는 bash. 긴 호출 판정과 설명 추적은 gate.ts(순수 로직).
 * - 실행(run)마다 경고는 한 번: 첫 긴 호출에서 ui.notify로 알리고 그 호출의
 *   tool_result에 사유를 한 줄 덧붙인다(before_agent_start에서 초기화).
 * - 핸들러는 절대 던지지 않는다(관찰은 실패 개방, 경고 실패는 무시).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { taskDepth } from "../../shared/task-env.ts";
import {
	beginMessage,
	buildLeadPollingReason,
	detectLeadPolling,
	emptyGateState,
	gateToolCall,
	noteAssistantDelta,
	noteAssistantMessage,
	type LongcallGateState,
} from "./gate.ts";

/** message_update/message_end 이벤트에서 assistant 메시지를 꺼낸다. */
function messageOf(event: unknown): unknown {
	return (event as { message?: unknown }).message;
}

/** message_update의 스트리밍 페이로드. */
function assistantEventOf(event: unknown): {
	type?: unknown;
	delta?: unknown;
	content?: unknown;
	partial?: unknown;
} | null {
	const ame = (event as { assistantMessageEvent?: unknown }).assistantMessageEvent;
	if (ame != null && typeof ame === "object" && !Array.isArray(ame)) {
		return ame as { type?: unknown; delta?: unknown; content?: unknown; partial?: unknown };
	}
	return null;
}

/** role 문자열. 메시지가 아니면 undefined. */
function roleOf(message: unknown): string | undefined {
	if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
	const role = (message as Record<string, unknown>).role;
	return typeof role === "string" ? role : undefined;
}

/**
 * longcall 게이트 배선. message_start/message_update/message_end로 현재
 * assistant 메시지 블록을 추적하고, tool_call에서 같은 응답의 호출 앞
 * 텍스트가 공백 제외 10자 미만이면 경고한다(호출은 그대로 실행한다).
 * 리드(depth 0)의 폴링(포그라운드 sleep 합계 5초 이상, while/until 루프 안
 * sleep, gh run watch/--watch)은 막고 bg_run을 쓰라고 안내한다. 자식은 경고만 한다.
 * toolCallId로 호출을 식별하고, 스트리밍을 놓쳤으면 세션 브랜치의
 * 마지막 assistant 메시지에서 찾는다. 중첩 호출(parentToolCallId가 있거나
 * toolCallId가 "<부모>/<n>" 형태)은 메시지·브랜치에 없는 id 대신 부모
 * 호출 앞 텍스트로 판정한다. 근거가 없으면 허용(fail-open).
 */
export function wireLongcallGate(pi: ExtensionAPI, state: LongcallGateState, depth = taskDepth()): void {
	// depth는 배선 시점에 고정한다: 리드만 폴링을 막고 자식은 경고만 한다.
	const lead = depth === 0;
	// 실행 단위 상태: 경고는 실행마다 한 번이고, 그 경고는 알린 호출의
	// tool_result에만 붙는다.
	let warned = false;
	let pending: { toolCallId: string; reason: string } | null = null;
	pi.on("before_agent_start", () => {
		try {
			warned = false;
			pending = null;
			beginMessage(state);
		} catch {
			// Fail open.
		}
	});
	pi.on("message_start", (event) => {
		try {
			const role = roleOf(messageOf(event));
			if (role === "assistant" || role === "user") beginMessage(state);
		} catch {
			// Notification only: ignore.
		}
	});
	pi.on("message_update", (event) => {
		try {
			const snapshot = messageOf(event);
			if (snapshot !== undefined) {
				noteAssistantMessage(state, snapshot);
				return;
			}
			const ame = assistantEventOf(event);
			if (ame === null) return;
			if (ame.partial !== undefined) {
				noteAssistantMessage(state, ame.partial);
				return;
			}
			// 누적 스냅샷 없이 델타만 오는 provider에 대비해 이어붙인다.
			if (ame.type === "text_delta" && typeof ame.delta === "string") {
				noteAssistantDelta(state, ame.delta);
				return;
			}
			if (ame.type === "text_end" && typeof ame.content === "string") {
				// 델타로 이미 받은 꼬리와 같은 내용이면 중복으로 잇지 않는다.
				const last = state.blocks[state.blocks.length - 1];
				if (!(last && last.kind === "text" && last.text.endsWith(ame.content))) {
					noteAssistantDelta(state, ame.content);
				}
			}
		} catch {
			// Notification only: ignore.
		}
	});
	pi.on("message_end", (event) => {
		try {
			noteAssistantMessage(state, messageOf(event));
		} catch {
			// Notification only: ignore.
		}
	});
	pi.on("tool_call", (event, ctx) => {
		try {
			// gateToolCall only examines bash; bg_run is already backgrounded.
			if (event.toolName !== "bash") return undefined;
			if (lead) {
				const input = event.input as { command?: unknown } | null | undefined;
				const cause = detectLeadPolling(input?.command);
				if (cause !== undefined) {
					const command = typeof input?.command === "string" ? input.command : "";
					return { block: true, reason: buildLeadPollingReason(cause, command) };
				}
			}
			let branch: unknown;
			try {
				branch = ctx?.sessionManager?.getBranch?.();
			} catch {
				// Fail open: 브랜치를 읽지 못하면 추적 상태만으로 막지 않는다.
				return undefined;
			}
			const v = gateToolCall(event.toolName, event.input, state, {
				toolCallId:
					typeof event.toolCallId === "string" && event.toolCallId !== ""
						? event.toolCallId
						: undefined,
				parentToolCallId:
					typeof event.parentToolCallId === "string" && event.parentToolCallId !== ""
						? event.parentToolCallId
						: undefined,
				branch,
			});
			if (!v || warned) return undefined;
			// 막지 않는다: 경고만 남기고 호출은 그대로 실행한다.
			warned = true;
			if (typeof event.toolCallId === "string" && event.toolCallId !== "") {
				pending = { toolCallId: event.toolCallId, reason: v.reason };
			}
			try {
				ctx?.ui?.notify?.(v.reason, "warning");
			} catch {
				// 알림 실패는 무시한다: 호출은 그대로 진행한다.
			}
			return undefined;
		} catch {
			return undefined;
		}
	});
	pi.on("tool_result", (event) => {
		try {
			const w = pending;
			if (w === null || event.toolCallId !== w.toolCallId) return undefined;
			pending = null;
			const content = Array.isArray(event.content) ? event.content : [];
			return { content: [...content, { type: "text" as const, text: `\n[longcall] ${w.reason}` }] };
		} catch {
			return undefined;
		}
	});
}

export default function xiegentLongcall(pi: ExtensionAPI): void {
	if (taskDepth() >= 1) return;
	if (isOff("XIEGENT_LONGCALL")) return;
	wireLongcallGate(pi, emptyGateState());
}
