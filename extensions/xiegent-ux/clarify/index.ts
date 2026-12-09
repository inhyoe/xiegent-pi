// 자격 있는 일반 요청에는 before_agent_start에서 판정 지시를 주입하고(판정을 강제하지 않는다:
// 불명확하면 ask_user로 묻고 명확하면 바로 진행), /clarify 명시 호출에는 판정을 요구하는
// 지시문(command 모드)을 보낸다.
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
			// 자동 주입은 판정 게이트를 걸지 않는다: /clarify와 마커 경로(wireClarifyGate)만 pending을 켠다.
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
						`Clarify the request below until it is clear. After an answer, recount boundaries and proceed only when no boundaries remain. Do not stop after asking once.`,
						`Request: ${text}`,
						`Design doc path: ${designDir}/YYYY-MM-DD-<slug>-design.md (record agreed Q&A under '## Clarifications' in this doc)`,
						clarifyInstructions(designDir, { mode: "command", verdictTool }),
						`If the user replies "스킵", announce the defaults in one line and proceed.`,
					].join("\n\n"),
				);
			},
		});
	};
}

export function clarifyShortInstructions(opts: { verdictTool?: boolean } = {}): string {
	return opts.verdictTool === true
		? "Unclear request: write '명확한가: 아니오 - N/10' and ask with ask_user. Clear request: proceed directly, no verdict line and no clarify_verdict call. Other rules match the earlier [xiegent-clarify] instructions."
		: "Unclear request: write '명확한가: 아니오 - N/10' and ask with ask_user. Clear request: proceed directly, no verdict line. Other rules match the earlier [xiegent-clarify] instructions.";
}

export function clarifyInstructions(
	designDir = "docs/specs",
	opts: { mode?: "injected" | "command"; verdictTool?: boolean } = {},
): string {
	const mode = opts.mode ?? "command";
	const hasTool = opts.verdictTool ?? false;
	const factual = mode === "injected";
	// 주입 모드(factual)는 판정을 강제하지 않는다(게이트 없음): 불명확하면 ask_user로 묻고 명확하면 바로 진행한다.
	const firstAction = factual
		? `Unclear request: write '명확한가: 아니오 - N/10' and ask with ask_user. Question-form proposal: answer line 1, verdict below. Clear request or single-interpretation factual question: proceed directly, no verdict line${hasTool ? " and no clarify_verdict call" : ""}.`
		: hasTool
			? "First action: submit '명확한가: 예/아니오 - N/10' to clarify_verdict and write it on first text line. Question-form proposal: answer line 1, verdict below. Gate blocks changes, parallel_plan, ask_user, implementation tasks until then."
			: "First action: write '명확한가: 예/아니오 - N/10' verdict line on first text line. Question-form proposal: answer line 1, verdict below.";
	const allClear = factual ? "All Clear: proceed directly, no verdict line." : "All Clear: '명확한가: 예 - 10/10'.";
	return [
		firstAction,
		"Read repo/context first, judge directly: 5 axes goal, scope & non-goals, I/O examples, constraints & prohibitions, verification = Clear 2/Partial 1/Missing 0, N/10 (예=10/10 only).",
		...(factual ? [] : ["Always start reply with verdict block."]),
		"'할 일:' numbered what->done criteria, '안 할 것:'; '부족한 것:' reason per non-Clear axis; '스스로 채운 것:' facts/recommended (mark '(추정)', Partial); '경계선:' hard-to-reverse forks; '질문:' boundaries only.",
		`${allClear} No boundaries: even on 아니오, '질문: 없음 - 추천안으로 진행'.`,
		"ask_user 1-4 per round (1=question, 2-4=questions array), max 2 rounds. Recommended first, title ends ' (추천)', reason in description, last '스킵' with default in description, freeform allowed.",
		"Recount boundaries; proceed if empty (continue if replying to prior answer). After 2 rounds, close remaining boundaries with recommended choices, proceed, and report.",
		"Means without a goal -> focus-lens.",
		`quick (request is spec, finish in chat)/small (1-line agreement summary)/project (design: ${designDir}/YYYY-MM-DD-<slug>-design.md). ## Clarifications: - Q: ...`,
		"project only HARD-GATE: no product code before approval.",
		"builder-check: Answered=meets request / Minor=minor diff (proceed) / Theirs=outside my call, hard to reverse (ask if rounds left, else leave in '결정 요청:'). On '스킵', state default in 1 line and proceed.",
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
 * 실행마다 pending을 초기화한다. pending은 /clarify 예약과 프롬프트의 마커로만 켜지고,
 * 자동 주입은 켜지 않는다.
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
			"Submit the verdict line for clarify-gate.",
			"Call with the verdict line in verdict ('명확한가: 예 - 10/10' or '명확한가: 아니오 - N/10', N=0..9; a full verdict block is also accepted).",
			"A verdict line with a matching score unlocks the gate; otherwise it stays blocked. Runs no commands and touches no files.",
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
