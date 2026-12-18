/**
 * Clarify verdict gate — 순수 로직 (docs/specs/2026-11-03-clarify-verdict-gate-design.md, R1~R5).
 * No pi imports: node tests import this file directly. index.ts가 가변 상태를
 * 들고 pi 이벤트(before_agent_start/message_update/message_end/tool_call)에 배선한다.
 */
import { isMutatingBash, readOnlyBlockSentence } from "../../xiegent-guard/gate/gate.ts";

/** English is the wire format. Preserve the Korean syntax and both colon forms for saved sessions.
 * A model often capitalizes the answer ("Clear: Yes"); that is the same verdict, not a missing line. */
export const VERDICT_RE = /(?:명확한가\s*[:：]\s*(예|아니오)|(?<![\p{L}\p{N}])Clear[ \t]*[:：][ \t]*([Yy]es|[Nn]o)(?!\p{M}|\p{Pc}+[\p{L}\p{N}\p{M}]))(?![\p{L}\p{N}])/u;
const SCORE_RE = /^[^\r\n\d]{0,12}?(\d{1,2})[ \t]*\/[ \t]*10(?!\d)/;
const VERDICT_RE_GLOBAL = new RegExp(VERDICT_RE.source, "gu");

export type VerdictIssue = "ok" | "no-line" | "no-score" | "mismatch" | "conflict";

/** Never join fragments from separate text blocks. Preserve the legacy first-correct
 * rule for one language; a bilingual submission must agree on both verdict and score. */
function inspectVerdicts(blocks: readonly string[]): VerdictIssue {
	let issue: VerdictIssue = "no-line", valid = false;
	let en = false, ko = false, different = false;
	let firstValue: string | undefined;
	for (const text of blocks) {
		for (const match of text.matchAll(VERDICT_RE_GLOBAL)) {
			const yes = match[1] === "예" || match[2]?.toLowerCase() === "yes";
			const restStart = match.index + match[0].length;
			const score = SCORE_RE.exec(text.slice(restStart));
			const n = score ? Number(score[1]) : undefined;
			const value = `${yes}:${n}`;
			firstValue ??= value;
			different ||= firstValue !== value;
			en ||= !!match[2];
			ko ||= !!match[1];
			if (en && ko && different) return "conflict";
			if (n !== undefined && (yes ? n === 10 : n <= 9)) valid = true;
			else if (issue === "no-line") issue = n === undefined ? "no-score" : "mismatch";
		}
	}
	return valid ? "ok" : issue;
}

export function verdictIssue(text: unknown): VerdictIssue {
	return typeof text === "string" ? inspectVerdicts([text]) : "no-line";
}

export function hasVerdictLine(text: unknown): boolean {
	return verdictIssue(text) === "ok";
}

// A score must follow the verdict token, so a token at the buffer end cannot unlock the gate.
export function hasStreamingVerdictLine(text: unknown): boolean {
	return hasVerdictLine(text);
}

/** R3 차단 사유 (설계 3절 문구 그대로). 해제 채널은 clarify_verdict 제출이다. */
export const BLOCK_REASON =
	"[clarify-gate] Before any work or questions, submit the verdict line ('Clear: yes - 10/10' or 'Clear: no - N/10', N=0..9) via clarify_verdict first, and write the same verdict line on the first line of your visible text. For a factual question, answer without a verdict and do not use mutating tools.";

/** R3 해제 채널: provider-agnostic 판정 제출 도구. 일부 provider는 tool-bearing assistant 메시지에 text 블록을 두지 않아(thinking+toolCall만) 텍스트 기반 해제가 동작하지 않으므로, 텍스트가 없어도 이 도구 호출로 판정을 기록한다. */
export const CLARIFY_VERDICT_TOOL = "clarify_verdict";

/** clarify_verdict 실행 성공 확인 (짧게, 명령 실행·파일 변경 없음). */
export const VERDICT_TOOL_OK = "[clarify-gate] Verdict recorded.";

/** clarify_verdict 입력에 유효한 판정 줄이 없을 때의 도구 결과 (요구 형식 고지). */
export const VERDICT_TOOL_FORMAT =
	"[clarify-gate] Missing verdict line. Call with a verdict line formatted as 'Clear: yes/no - N/10' in verdict.";

/** clarify_verdict 입력의 판정 줄에 점수가 없을 때의 도구 결과. */
export const VERDICT_TOOL_NO_SCORE =
	"[clarify-gate] Verdict line is missing a score. Resubmit on the same line as 'Clear: yes - 10/10' or 'Clear: no - N/10' (N=0..9, ASCII digits).";

/** clarify_verdict 입력의 판정과 점수가 어긋날 때의 도구 결과. */
export const VERDICT_TOOL_CONFLICT =
	"[clarify-gate] Conflicting verdicts. Check the decision and submit one consistent scored verdict.";

export const VERDICT_TOOL_MISMATCH =
	"[clarify-gate] Verdict and score do not match. Use 'yes - 10/10' only when all 5 axes are Clear; if any axis is not Clear, use 'no - N/10' (N=0..9). Re-score and resubmit.";

/** R3 차단 대상 구현 역할. */
export const IMPLEMENTER_ROLES = ["backend", "frontend", "designer", "devops", "qa"];

/** R3 허용 조사 역할 (task 위임). */
export const RESEARCH_ROLES = ["explore", "librarian"];

/** 게이트 상태: /clarify command 실행·마커 실행의 판정 대기 여부 + /clarify command 모드 예약 + 스트리밍 델타 누적 버퍼. */
export interface ClarifyGateState {
	verdictPending: boolean;
	commandArmed: boolean;
	streamedText: string;
	// A late conflicting alias in a cumulative snapshot must cancel an earlier partial release.
	textVerdict?: "released" | "conflict";
}

/** 스트리밍 버퍼 상한: 판정 줄 인식에 필요한 꼬리만 유지한다. */
const STREAMED_TEXT_CAP = 4000;

/** 초기 상태: 대기 없음. */
export function emptyGateState(): ClarifyGateState {
	return { verdictPending: false, commandArmed: false, streamedText: "" };
}

/** /clarify command가 위임 메시지를 보낼 때 다음 실행을 게이트 대상으로 예약한다. */
export function armForCommandRun(state: ClarifyGateState): void {
	state.commandArmed = true;
}

/**
 * 실행 시작 시 상태 초기화. command 예약이나 프롬프트의 마커가 있으면 pending이다
 * (명시 /clarify 경로: 판정 줄 전에는 변경·질문을 막는다). 그 밖의 실행은 자동 주입을
 * 받았더라도 pending이 아니다(2026-12-09: 불명확하면 ask_user로 묻고 명확하면 판정 없이
 * 진행하므로 자동 주입이 판정을 강제하지 않는다). command 예약은 여기서 소비한다.
 */
export function beginRun(state: ClarifyGateState, promptHasMarker: boolean): void {
	const armed = state.commandArmed;
	state.commandArmed = false;
	state.verdictPending = armed || promptHasMarker;
	state.textVerdict = undefined;
	state.streamedText = "";
}

function noteTextVerdicts(state: ClarifyGateState, blocks: string[]): boolean {
	if (!state.verdictPending && state.textVerdict !== "released") return false;
	const issue = inspectVerdicts(blocks);
	if (issue === "conflict") {
		state.verdictPending = true;
		state.textVerdict = "conflict";
		return false;
	}
	if (issue !== "ok" || !state.verdictPending) return false;
	state.verdictPending = false;
	state.textVerdict = "released";
	return true;
}

export function noteAssistantText(state: ClarifyGateState, text: unknown): boolean {
	return typeof text === "string" && noteTextVerdicts(state, [text]);
}

/**
 * clarify_verdict 제출로 pending을 해제한다 (provider-agnostic 해제 채널).
 * toolName이 정확히 일치하고 input.verdict에 판정 줄이 있을 때만 해제한다.
 * 부분 일치는 인정하지 않는다 ("clarify_verdict2"·"x_clarify_verdict" 불가).
 * input.verdict가 없거나·비었거나·lookalike("예시" 등)면 해제하지 않는다. 해제했으면 true.
 */
export function noteVerdictToolCall(
	state: ClarifyGateState,
	toolName: unknown,
	input: unknown,
): boolean {
	if (!state.verdictPending) return false;
	if (toolName !== CLARIFY_VERDICT_TOOL) return false;
	const verdict =
		input != null && typeof input === "object" && !Array.isArray(input)
			? (input as Record<string, unknown>).verdict
			: undefined;
	const issue = verdictIssue(verdict);
	if (issue === "conflict") state.textVerdict = "conflict";
	if (issue !== "ok") return false;
	state.textVerdict = undefined;
	state.verdictPending = false;
	return true;
}

// 스트리밍 중간 텍스트용: 버퍼 꼬리에서 끝나는 일치는 미정으로 둔다. 해제했으면 true.
export function noteAssistantTextStreaming(state: ClarifyGateState, text: unknown): boolean {
	return noteAssistantText(state, text);
}

// 새 assistant 메시지·텍스트 블록이 시작될 때 델타 버퍼를 비운다.
// 버퍼가 메시지 경계를 넘으면 두 메시지의 조각이 이어 붙어 가짜 판정이 된다.
export function beginAssistantText(state: ClarifyGateState): void {
	state.streamedText = "";
}

/**
 * text_delta 델타를 버퍼에 이어 붙이고 판정 줄을 검사한다. 누적 스냅샷 없이
 * 델타만 오는 provider에서도, 판정 줄이 청크 경계로 갈려도 인식한다.
 * 문자열이 아닌 델타는 무시한다. 해제했으면 true.
 */
export function noteAssistantDelta(state: ClarifyGateState, delta: unknown): boolean {
	if (typeof delta !== "string") return false;
	// 자르기 전에 검사한다: 거대한 단일 델타(판정 줄 + 수천 자)에서는 상한으로
	// 앞을 자르면 진짜 판정이 사라진다. 검사 뒤 버퍼에는 꼬리 겹침만 남긴다.
	const combined = state.streamedText + delta;
	const cleared = noteAssistantTextStreaming(state, combined);
	state.streamedText = combined.slice(-STREAMED_TEXT_CAP);
	return cleared;
}

/**
 * assistant 메시지에서 텍스트만 꺼낸다. assistant가 아니면 undefined.
 * content가 문자열이면 그대로, 배열이면 text 블록들을 줄바꿈으로 잇는다.
 */
export function assistantTextOf(message: unknown): string | undefined {
	if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
	const rec = message as Record<string, unknown>;
	if (rec.role !== "assistant") return undefined;
	if (typeof rec.content === "string") return rec.content;
	if (!Array.isArray(rec.content)) return undefined;
	const parts: string[] = [];
	for (const block of rec.content) {
		if (block != null && typeof block === "object" && !Array.isArray(block)) {
			const b = block as Record<string, unknown>;
			if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
		}
	}
	return parts.join("\n");
}

/** 세션 항목에서 메시지를 꺼낸다: 래퍼({type:"message",message}) 또는 메시지 객체 자체. */
function messageOfEntry(entry: unknown): unknown {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const rec = entry as Record<string, unknown>;
	if (rec.type === "message") return rec.message;
	// type이 있는데 message가 아닌 항목(custom 등)은 role을 달고 있어도 메시지로 보지 않는다.
	if (rec.type !== undefined) return undefined;
	if (typeof rec.role === "string") return entry;
	return undefined;
}

/** 메시지의 role. 메시지가 아니면 undefined. */
function roleOf(message: unknown): string | undefined {
	if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
	const role = (message as Record<string, unknown>).role;
	return typeof role === "string" ? role : undefined;
}

/**
 * 메시지에서 텍스트 블록 목록만 꺼낸다. 판정 검사용: 블록 경계를 넘나드는
 * 일치를 막으려 문자열 content는 블록 하나로 본다. assistant가 아니면 undefined.
 */
export function assistantTextBlocks(message: unknown): string[] | undefined {
	if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
	const rec = message as Record<string, unknown>;
	if (rec.role !== "assistant") return undefined;
	if (typeof rec.content === "string") return [rec.content];
	if (!Array.isArray(rec.content)) return undefined;
	const parts: string[] = [];
	for (const block of rec.content) {
		if (block != null && typeof block === "object" && !Array.isArray(block)) {
			const b = block as Record<string, unknown>;
			if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
		}
	}
	return parts;
}

/** Validate all blocks as one submission without splicing partial verdicts together. */
export function noteAssistantMessage(state: ClarifyGateState, message: unknown): boolean {
	const blocks = assistantTextBlocks(message);
	return blocks !== undefined && noteTextVerdicts(state, blocks);
}

export function noteAssistantMessageStreaming(state: ClarifyGateState, message: unknown): boolean {
	return noteAssistantMessage(state, message);
}

/**
 * 스트리밍 이벤트를 놓쳤을 때의 폴백: 세션 브랜치에서 마지막 user 메시지
 * 뒤의 assistant 텍스트에 판정 줄이 있으면 pending을 해제한다. user·toolResult
 * 반향은 assistantTextBlocks의 role 검사가 막는다. 블록 단위로 검사한다.
 * 해제했으면 true.
 */
export function noteBranch(state: ClarifyGateState, branch: unknown): boolean {
	if (!state.verdictPending) return false;
	if (!Array.isArray(branch)) return false;
	let start = -1;
	for (let i = 0; i < branch.length; i++) {
		if (roleOf(messageOfEntry(branch[i])) === "user") start = i + 1;
	}
	// user 경계가 없으면 어느 턴의 판정인지 알 수 없으므로 스캔하지 않는다.
	if (start < 0) return false;
	// A stale valid message must not override a newer conflict on the same turn.
	for (let i = branch.length - 1; i >= start; i--) {
		if (state.textVerdict === "conflict") return false;
		if (noteAssistantMessage(state, messageOfEntry(branch[i]))) return true;
	}
	return false;
}

/** task 입력에서 위임 항목들을 꺼낸다 (단건 또는 tasks 배치). */
function taskItems(input: unknown): Array<Record<string, unknown>> {
	if (!input || typeof input !== "object" || Array.isArray(input)) return [];
	const rec = input as Record<string, unknown>;
	if (Array.isArray(rec.tasks)) {
		return rec.tasks.filter(
			(t): t is Record<string, unknown> => !!t && typeof t === "object" && !Array.isArray(t),
		);
	}
	return [rec];
}

/**
 * task 위임의 역할 목록. category 위임은 어떤 도구를 갖는지 여기서 알 수 없고,
 * 역할이 없거나 비어 있어도 무엇이 올지 모르므로 undefined(=차단 쪽)를 돌린다.
 */
function taskRoles(input: unknown): string[] | undefined {
	const items = taskItems(input);
	if (items.length === 0) return undefined;
	const roles: string[] = [];
	for (const it of items) {
		if (typeof it.category === "string" && it.category.trim() !== "") return undefined;
		if (typeof it.subagent_type !== "string" || it.subagent_type.trim() === "") return undefined;
		roles.push(it.subagent_type.trim().toLowerCase());
	}
	return roles;
}

/** 차단 결정. 허용이면 undefined. */
export interface GateBlock {
	reason: string;
}

/**
 * R3 허용/차단 표. pending이 아니면 전부 허용, pending이면 edit·write·변경
 * bash·구현 역할 task·parallel_plan·ask_user를 막는다. 그 밖(read·검색·조사용
 * bash·explore/librarian task·memory·web 조사 도구)은 허용한다.
 */
export function gateToolCall(
	toolName: string,
	input: unknown,
	state: ClarifyGateState,
): GateBlock | undefined {
	if (!state.verdictPending) return undefined;
	// 해제 채널은 정확히 일치할 때만 통과한다 (부분 일치 금지).
	if (toolName === CLARIFY_VERDICT_TOOL) return undefined;
	if (toolName === "edit" || toolName === "write") return { reason: BLOCK_REASON };
	if (toolName === "parallel_plan") return { reason: BLOCK_REASON };
	if (typeof toolName === "string" && toolName.includes("ask_user")) return { reason: BLOCK_REASON };
	if (toolName === "task") {
		const roles = taskRoles(input);
		if (roles !== undefined && roles.length > 0 && roles.every((r) => RESEARCH_ROLES.includes(r))) {
			return undefined;
		}
		return { reason: BLOCK_REASON };
	}
	if (toolName === "bash") {
		const command =
			input != null && typeof input === "object" && !Array.isArray(input)
				? (input as Record<string, unknown>).command
				: undefined;
		if (typeof command === "string" && isMutatingBash(command)) {
			return { reason: BLOCK_REASON + readOnlyBlockSentence(command) };
		}
		return undefined;
	}
	return undefined;
}
