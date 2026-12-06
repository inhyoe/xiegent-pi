// 자격 있는 일반 요청에는 before_agent_start에서 판정 지시를 주입하고,
// /clarify 명시 호출에는 같은 지시문(command 모드)을 보낸다.
// 명확도는 정규식 점수가 아니라 에이전트가 직접 판정한다(스펙킷 방식).
// 자식 세션(PI_TASK_DEPTH>=1)과 XIEGENT_CLARIFY=off에서는 동작 안 함.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isOff } from "../../shared/flags.ts";
import { isOrcaWorker, resetOrcaWorker, syncOrcaWorkerFromPrompt } from "../../shared/orca-worker.ts";
import { asShellToolCall } from "../../shared/shell-call.ts";
import { isShortAnswer } from "../../shared/short-answer.ts";
import { taskDepth } from "../../shared/task-env.ts";
import {
	armForCommandRun,
	assistantTextBlocks,
	assistantTextOf,
	beginAssistantText,
	beginRun,
	CLARIFY_VERDICT_TOOL,
	emptyGateState,
	gateToolCall,
	markInjected,
	noteAssistantDelta,
	noteAssistantMessage,
	noteAssistantMessageStreaming,
	noteAssistantText,
	noteBranch,
	noteVerdictToolCall,
	type ClarifyGateState,
	VERDICT_TOOL_FORMAT,
	VERDICT_TOOL_MISMATCH,
	VERDICT_TOOL_NO_SCORE,
	VERDICT_TOOL_OK,
	verdictIssue,
} from "./gate.ts";

const DEFAULT_DESIGN_DIR = "docs/specs";

export interface ClarifyConfig {
	designDir: string;
}

// 주입 메시지와 /clarify가 보내는 메시지의 첫머리에 붙는 표식.
// 이미 지시가 들어간 프롬프트에 중복 주입하지 않으려고 검사한다.
export const CLARIFY_MARKER = "[xiegent-clarify]";

// before_agent_start 주입 자격 판정 (순수 함수). 하나라도 해당하면 주입하지 않는다:
// messageType이 "user"가 아님, "/"로 시작(슬래시 명령), "<"로 시작(시스템 주입),
// 단답·라운드 답(shared/short-answer.ts, 게이트와 같은 규칙), 마커가 이미 있음.
export function isEligiblePrompt(prompt: string, messageType?: string): boolean {
	if (messageType !== "user") return false;
	const trimmed = prompt.trim();
	if (trimmed.startsWith("/")) return false;
	if (trimmed.startsWith("<")) return false;
	if (trimmed.includes(CLARIFY_MARKER)) return false;
	if (isShortAnswer(prompt)) return false;
	return true;
}

// config/xiegent-clarify.json(에이전트 디렉터리)을 읽는다. 없거나 깨졌으면 기본값을 쓴다.
export function loadClarifyConfig(agentDir?: string): ClarifyConfig {
	const dir = agentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, "xiegent-clarify.json"), "utf8"));
		const record = (typeof parsed === "object" && parsed !== null ? parsed : {}) as {
			designDir?: unknown;
		};
		const designDir =
			typeof record.designDir === "string" && record.designDir.length > 0 ? record.designDir : DEFAULT_DESIGN_DIR;
		return { designDir };
	} catch {
		return { designDir: DEFAULT_DESIGN_DIR };
	}
}

export function clarifyExtension(opts: { designDir?: string; gate?: ClarifyGateState } = {}) {
	const designDir = opts.designDir ?? DEFAULT_DESIGN_DIR;
	const gate = opts.gate;
	const verdictTool = gate !== undefined;
	let fullSent = false;
	return (pi: ExtensionAPI): void => {
		pi.on("session_start", (event) => {
			if ((event as { reason?: unknown } | undefined)?.reason !== "reload") resetOrcaWorker();
			fullSent = false;
		});
		pi.on("session_compact", () => {
			fullSent = false;
		});
		pi.on("before_agent_start", (event) => {
			const messageType = (event as { messageType?: unknown }).messageType;
			const prompt = "prompt" in event && typeof event.prompt === "string" ? event.prompt : "";
			if (syncOrcaWorkerFromPrompt(prompt)) return;
			if (!isEligiblePrompt(prompt, typeof messageType === "string" ? messageType : undefined)) return;
			if (gate) markInjected(gate);
			if (!fullSent) {
				fullSent = true;
				return {
					message: {
						customType: "xiegent-clarify",
						content: `${CLARIFY_MARKER}\n${clarifyInstructions(designDir, { mode: "injected", verdictTool })}`,
						display: false,
					},
				};
			}
			return {
				message: {
					customType: "xiegent-clarify",
					content: `${CLARIFY_MARKER}\n${clarifyShortInstructions({ verdictTool })}`,
					display: false,
				},
			};
		});
		pi.registerCommand("clarify", {
			description: "Clarify the request with the agent until it is clear",
			handler: async (args, ctx) => {
				const text = args.trim();
				if (!text) {
					ctx.ui.notify("clarify: give the request text after /clarify.", "info");
					return;
				}
				if (gate) armForCommandRun(gate);
				pi.sendUserMessage(
					[
						CLARIFY_MARKER,
						`다음 요청을 명확해질 때까지 구체화하라. 답이 오면 경계선을 다시 세고, 남은 경계선이 없을 때만 진행한다. 한 번 묻고 끝내지 않는다.`,
						`요청문: ${text}`,
						`설계 문서 위치: ${designDir}/YYYY-MM-DD-<slug>-design.md (합의한 질문과 답은 이 문서의 '## Clarifications'에 기록)`,
						clarifyInstructions(designDir, { mode: "command", verdictTool }),
						`"스킵"이라 답하면 기본값을 한 줄 고지하고 진행한다.`,
					].join("\n\n"),
				);
			},
		});
	};
}

export function clarifyShortInstructions(opts: { verdictTool?: boolean } = {}): string {
	return opts.verdictTool === true
		? "첫 행동: clarify_verdict에 '명확한가: 예/아니오 - N/10'을 먼저 내고 텍스트 첫 줄에도 쓴다(사실 질문은 생략). 나머지 규칙은 앞선 [xiegent-clarify] 안내와 같다."
		: "첫 행동: 텍스트 첫 줄에 '명확한가: 예/아니오 - N/10' 판정 줄을 먼저 쓴다(사실 질문은 생략). 나머지 규칙은 앞선 [xiegent-clarify] 안내와 같다.";
}

export function clarifyInstructions(
	designDir = "docs/specs",
	opts: { mode?: "injected" | "command"; verdictTool?: boolean } = {},
): string {
	const mode = opts.mode ?? "command";
	const hasTool = opts.verdictTool ?? false;
	const factual = mode === "injected";
	const factualSkip = ` 해석 하나뿐인 사실 질문(읽기·탐색만, 파일 변경·다단계 작업·제품/설계 결정 아님)은 판정 블록·${hasTool ? "이 제출" : "이 판정 줄"}을 생략.`;
	const firstAction =
		(hasTool
			? "첫 행동: clarify_verdict에 '명확한가: 예/아니오 - N/10'을 내고 텍스트 첫 줄에도 쓴다. 그전 edit·write·변경 bash·parallel_plan·ask_user·구현 task는 gate가 차단."
			: "첫 행동: 텍스트 첫 줄에 '명확한가: 예/아니오 - N/10' 판정 줄.") +
		(factual ? factualSkip : "");
	return [
		firstAction,
		"저장소·문맥 먼저 읽고 직접 판정: 5축 목표/범위·비목표/입출력 예시/제약·금지/검증 = Clear 2/Partial 1/Missing 0, N/10(예=10/10만).",
		...(factual ? [] : ["답 첫머리는 항상 판정 블록."]),
		"할 일: 번호별 무엇→끝 기준, 안 할 것 / 부족한 것: Clear 아닌 축마다 요청 근거 한 줄(정의 금지) / 스스로 채운 것: 저장소·문맥에서 찾은 것(추정 표시) / 경계선: 답 갈리면 작업 갈림 / 질문: 라운드 2~4개.",
		"전부 Clear면 질문 없이 같은 턴 진행, 판정(명확한가: 예 - 10/10)+할 일.",
		"ask_user questions 배열로 라운드당 경계선 2~4개. 권장안 먼저·제목 끝 ' (추천)'·이유는 설명, 마지막은 기본값을 설명에 적은 '스킵', 주관식 허용. 저장소가 답할 것·근거 없는 선택지 금지.",
		"경계선 재계산, 비면 진행(직전 답이면 이어감).",
		"목표 없는 수단이면 focus-lens.",
		`크기 quick(요청 자체가 명세, 채팅으로 끝)/small(합의 한 줄 요약)/project(설계 문서 ${designDir}/YYYY-MM-DD-<slug>-design.md: 요구사항마다 Requirement + SHALL + Scenario(WHEN/THEN)). Q/A는 '## Clarifications'에 '- Q: … → A: …'.`,
		"HARD-GATE: 승인 전 제품 코드·스캐폴딩·의존성 설치 금지, 읽기·탐색만.",
		"builder-check: Answered=요구 충족 / Minor=사소한 차이(그냥 진행) / Theirs=내 판단 밖(이것만 다시 질문). 스킵이면 기본값을 한 줄 고지하고 진행.",
	].join("\n");
}

/** 실행 시작 이벤트에 clarify 마커가 있으면 command 모드 실행으로 본다. */
function messageHasMarker(message: unknown): boolean {
	if (typeof message === "string") return message.includes(CLARIFY_MARKER);
	if (!message || typeof message !== "object" || Array.isArray(message)) return false;
	const content = (message as Record<string, unknown>).content;
	if (typeof content === "string") return content.includes(CLARIFY_MARKER);
	if (Array.isArray(content)) {
		return content.some(
			(b) =>
				b != null &&
				typeof b === "object" &&
				!Array.isArray(b) &&
				typeof (b as Record<string, unknown>).text === "string" &&
				((b as Record<string, unknown>).text as string).includes(CLARIFY_MARKER),
		);
	}
	return false;
}

/** 실행 시작 이벤트의 프롬프트·메시지에 clarify 마커가 있는지 본다. */
function eventHasMarker(event: unknown): boolean {
	if (!event || typeof event !== "object" || Array.isArray(event)) return false;
	const rec = event as Record<string, unknown>;
	if (typeof rec.prompt === "string" && rec.prompt.includes(CLARIFY_MARKER)) return true;
	return messageHasMarker(rec.message);
}

/**
 * verdict 게이트 배선. before_agent_start 리셋을 주입 핸들러보다 먼저 등록해
 * 실행마다 pending을 초기화한 뒤 주입 여부가 뒤이어 기록되게 한다.
 * 핸들러는 절대 던지지 않는다(관찰은 실패 개방, tool_call은 실패 시 허용).
 */
export function wireClarifyGate(pi: ExtensionAPI, state: ClarifyGateState): void {
	pi.on("before_agent_start", (event) => {
		try {
			const rec = event as { messageType?: unknown; prompt?: unknown };
			if (syncOrcaWorkerFromPrompt(rec.prompt)) {
				state.verdictPending = false;
				state.commandArmed = false;
				state.streamedText = "";
				return;
			}
			const notUserPrompt =
				rec.messageType !== "user" || typeof rec.prompt !== "string" || rec.prompt.trim().startsWith("<");
			// 사용자가 친 프롬프트가 아닌 실행은 대기를 지우지 않는다. 단 /clarify로 armed된
			// 경우만 beginRun으로 armed를 소비한다(결과는 pending=true뿐이라 지울 일이 없다).
			if (notUserPrompt && !state.commandArmed) return;
			beginRun(state, eventHasMarker(event));
		} catch {
			// Fail open.
		}
	});
	pi.on("message_update", (event) => {
		try {
			const message = (event as { message?: unknown }).message;
			const ame = (event as {
				assistantMessageEvent?: { type?: unknown; delta?: unknown; content?: unknown; partial?: unknown };
			}).assistantMessageEvent;
			if (ame?.type === "text_start") beginAssistantText(state);
			// 누적 스냅샷은 스트리밍 중간 상태라 마지막 블록의 꼬리 일치는 미정으로 둔다
			// (분할 lookalike 방지). 블록을 이어 붙이지 않고 블록 단위로 검사한다.
			const snapshot = assistantTextBlocks(message) !== undefined ? message : ame?.partial;
			if (snapshot !== undefined) noteAssistantMessageStreaming(state, snapshot);
			if (ame?.type === "text_delta" && typeof ame.delta === "string") noteAssistantDelta(state, ame.delta);
			if (ame?.type === "text_end" && typeof ame.content === "string") noteAssistantText(state, ame.content);
		} catch {
			// Notification only: ignore.
		}
	});
	pi.on("message_start", (event) => {
		try {
			// 델타 버퍼가 메시지 경계를 넘으면 조각이 이어 붙어 가짜 판정이 된다.
			if (assistantTextOf((event as { message?: unknown }).message) !== undefined) beginAssistantText(state);
		} catch {
			// Notification only: ignore.
		}
	});
	pi.on("message_end", (event) => {
		try {
			noteAssistantMessage(state, (event as { message?: unknown }).message);
		} catch {
			// Notification only: ignore.
		}
	});
	pi.on("tool_call", (event, ctx) => {
		try {
			if (isOrcaWorker()) return undefined;
			// 텍스트 없는 assistant 메시지 뒤에도 clarify_verdict 제출이면 여기서 해제한다 (무효 제출은 무시).
			noteVerdictToolCall(state, event.toolName, event.input);
			const call = asShellToolCall(event.toolName, event.input, ctx?.cwd);
			const v = gateToolCall(call.toolName, call.input, state);
			if (!v) return undefined;
			// 스트리밍 이벤트를 놓쳤을 수 있다: 세션 브랜치에서 판정 줄을 다시 찾는다.
			try {
				if (noteBranch(state, ctx?.sessionManager?.getBranch())) {
					const retry = gateToolCall(call.toolName, call.input, state);
					if (!retry) return undefined;
					return { block: true, reason: retry.reason };
				}
			} catch {
				// 폴백 실패(브랜치 조회 예외) 시 원래 차단 결정을 유지한다.
			}
			return { block: true, reason: v.reason };
		} catch {
			return undefined;
		}
	});
}

export default function xiegentClarify(pi: ExtensionAPI): void {
	if (taskDepth() >= 1) return;
	if (isOff("XIEGENT_CLARIFY")) return;
	if (isOff("XIEGENT_CLARIFY_GATE")) {
		clarifyExtension(loadClarifyConfig())(pi);
		return;
	}
	const gate = emptyGateState();
	wireClarifyGate(pi, gate);
	clarifyExtension({ ...loadClarifyConfig(), gate })(pi);
	pi.registerTool<any, unknown>({
		name: CLARIFY_VERDICT_TOOL,
		label: "Clarify verdict",
		description: [
			"clarify-gate의 판정 줄을 제출한다.",
			"verdict에 판정 줄('명확한가: 예 - 10/10' 또는 '명확한가: 아니오 - N/10', N은 0~9. 전체 판정 블록도 가능)을 넣어 호출하라.",
			"점수가 있고 판정과 맞는 판정 줄이면 게이트가 해제되고, 아니면 해제되지 않는다. 명령을 실행하거나 파일을 건드리지 않는다.",
		].join(" "),
		parameters: {
			type: "object",
			properties: { verdict: { type: "string" } },
			required: ["verdict"],
		},

		async execute(_id, params, _signal, _onUpdate, _ctx) {
			const verdict =
				params != null && typeof params === "object"
					? (params as { verdict?: unknown }).verdict
					: undefined;
			const issue = verdictIssue(verdict);
			if (issue === "no-line") {
				return { content: [{ type: "text", text: VERDICT_TOOL_FORMAT }], details: undefined };
			}
			if (issue === "no-score") {
				return { content: [{ type: "text", text: VERDICT_TOOL_NO_SCORE }], details: undefined };
			}
			if (issue === "mismatch") {
				return { content: [{ type: "text", text: VERDICT_TOOL_MISMATCH }], details: undefined };
			}
			noteVerdictToolCall(gate, CLARIFY_VERDICT_TOOL, params);
			return { content: [{ type: "text", text: VERDICT_TOOL_OK }], details: undefined };
		},
	});
}
