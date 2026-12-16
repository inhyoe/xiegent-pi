/**
 * Xiegent replycheck: 리드 최종 답 검사 (순수 로직, pi import 없음).
 * 배선은 index.ts가 agent_settled에서 한다. 이 모듈은 텍스트만 판정한다.
 *
 * - 언어 검사(R1): 펜스 코드·인라인 코드·URL·파일 경로·GFM 표 행·인용(>)·
 *   들여쓴 코드·로그/스택으로 보이는 줄을 지운 뒤 남은 글자가 40자 이상인데
 *   한글(가-힣) 비중이 0.3 미만이면 한국어가 아니다. 200자 이하 한 줄이
 *   커밋 메시지·명령어·식별자로 보이면 산문으로 판정하지 않는다.
 * - 허락 질문 검사(R2): 마지막 비어 있지 않은 줄이 허락 구문
 *   (~할까? / 할까요? / 진행할까 / 해드릴까 / 원해? / 괜찮을까 /
 *   Want me to / Shall I / Should I)으로 끝나고, 되돌릴 수 없는
 *   키워드(삭제, 배포, 출시, 릴리스, force push, drop, rm -rf,
 *   머지, merge, 결제)가 본문에 없으면 묻지 말고 진행할 일이다.
 * - 조건부 착수 끝줄도 허락 질문으로 본다(R6): 끝줄 양끝의 마크다운 강조
 *   기호(`**`, `__`, `*`, `_`, 백틱)를 벗긴 뒤, 사용자 행동 조건절(정하면·
 *   고르면·선택하면·승인하면·답하면·말하면·원하면·동의하면·허락하면·
 *   알려 주면·확인해 주면·라고 하면과 높임꼴 `<어간>(해|어|아)? ?주시면`)
 *   뒤 40자 안에 착수 동사(시작·진행·착수)(한다·하겠다·할게·할게요·
 *   합니다·하겠습니다·해요)가 줄 끝에 오면 사용자가 결정을 기다린 채 턴을
 *   끝낸 것이다. 주어를 보지 않으므로 `자동 검사기가 승인하면 검증을
 *   진행한다.`는 오탐이다.
 * - 미룸 끝줄 검사(R7): 끝줄(양끝 강조 기호를 벗긴 뒤)에 남은 일을 뒤로 미루는
 *   시간 표지(다음 턴·다음 세션·다음 차례·다음 대화·나중에·추후)가 있고 줄이
 *   서술 종결(…니다·…다·…요)로 끝나는지 본다. 표 행이나 사용자 안내·완료·진행
 *   보고에 쓰이는 종결은 제외한다. 해당하면 할 수 있는 일을 다음으로 넘기고 턴을
 *   끝낸 것이다(2026-12-07 "다음: 다음 턴에서 … 확인합니다"). 미루는 것은
 *   허락 요청이 아니므로 되돌릴 수 없는 키워드가 본문에 있어도 판정한다.
 * - 언어 예외: 사용자 최신 프롬프트가 다른 언어로 답하라고 명시했으면
 *   언어 검사를 건너뛴다. 패턴 목록은 보수적이다: 산출물 언어 요청
 *   ("문서는 일본어로"처럼 답은 한국어여야 하는 경우)까지 건너뛸 수 있다.
 *   답 언어와 산출물 언어를 구분하려면 모델 판단이 필요한데, 단순 정규식
 *   확장이 그 판단을 대신할 수 없어 단순함을 택했다. 의심되면 한국어로
 *   답하고 산출물만 요청 언어로 쓰면 된다.
 */
import type { UiLanguage } from "../../shared/ui-language.ts";

export const REPLYCHECK_MARKER = "[xiegent-replycheck]";

const LANG_BODY = "Your last reply to the user was not in Korean. Rewrite the same content in Korean.";
const PERM_BODY =
	"Proceed with reversible follow-up work without asking. If a user decision is strictly needed, ask once using ask_user with reasons and a recommendation.";
export const UNSTARTED_BODY =
	"Your last reply listed work the agent can do without starting it. Start reversible items immediately in the same turn and write '진행 중: X'.";
const UNSTARTED_BODY_EN =
	"Your last reply listed work the agent can do without starting it. Start reversible items immediately in the same turn and write 'In progress: X'.";
export const DEFERRED_BODY =
	"Your last reply ended by deferring remaining work to the next turn or later. Do not push it off to 'next'; continue now until finished.";

export const LANG_FOLLOWUP = `${REPLYCHECK_MARKER} ${LANG_BODY}`;
export const PERM_FOLLOWUP = `${REPLYCHECK_MARKER} ${PERM_BODY}`;
export const COMBINED_FOLLOWUP = `${REPLYCHECK_MARKER} ${LANG_BODY} ${PERM_BODY}`;
export const UNSTARTED_FOLLOWUP = `${REPLYCHECK_MARKER} ${UNSTARTED_BODY}`;
export const DEFERRED_FOLLOWUP = `${REPLYCHECK_MARKER} ${DEFERRED_BODY}`;

/** 언어 판정에 들어가는 최소 글자 수: 짧은 답("OK, done.")은 검사하지 않는다. */
export const MIN_LETTERS = 40;
/** 이 비중 미만이면 한국어가 아니다. */
export const HANGUL_MIN_SHARE = 0.3;

// 타임스탬프·[레벨] 접두, JS/Python 스택 프레임처럼 로그 출력으로 보이는 줄.
const LOG_LIKE_LINE =
	/^\s*\[?\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}|^\s*\[?\d{1,2}:\d{2}:\d{2}(\.\d+)?\]?\s|^\s*\[(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\]|^\s*at\s+[\w.$<>]+\s*\([^)]*:\d+:\d+\)|^\s*at\s+\S+:\d+(?::\d+)?\s*$|^\s*File\s+"[^"]+",\s*line\s+\d+|^\s*Traceback \(most recent call last\)/;

/**
 * 코드와 인용을 줄 단위로 지운다: CommonMark 펜스(백틱·틸드, 3개 이상,
 * 닫는 펜스는 여는 펜스보다 짧으면 안 되며 닫히지 않은 펜스는 끝까지),
 * 인용 줄(>), 들여쓴 코드 줄(4칸·탭). 백틱 펜스의 정보 문자열에 백틱이
 * 있으면 펜스가 아니라 인라인 코드 줄로 보아 뒤 본문을 삼키지 않는다.
 */
export function stripCodeAndQuotes(text: string): string {
	if (typeof text !== "string") return "";
	let fence: { char: "`" | "~"; len: number } | undefined;
	const kept: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (fence) {
			const closing = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
			if (closing && closing[1][0] === fence.char && closing[1].length >= fence.len) fence = undefined;
			continue;
		}
		const opening = line.match(/^ {0,3}(`{3,}|~{3,})/);
		if (opening) {
			const marker = opening[1];
			const rest = line.slice(opening[0].length);
			if (!(marker[0] === "`" && rest.includes("`"))) {
				fence = { char: marker[0] === "`" ? "`" : "~", len: marker.length };
				continue;
			}
		}
		if (/^\s*>/.test(line) || /^(?: {4}|\t)/.test(line)) continue;
		kept.push(line);
	}
	return kept.join("\n");
}

/**
 * 언어 비중 계산에서 제외할 것: 펜스 코드 블록, GFM 표 행(코드 셀 포함),
 * 인용 줄(>), 들여쓴 코드 블록(4칸·탭), 로그/스택으로 보이는 줄,
 * 인라인 코드, URL, Windows/Unix 경로, 확장자 있는 파일명.
 */
export function stripForLangCheck(text: string): string {
	if (typeof text !== "string") return "";
	return stripCodeAndQuotes(text)
		.split("\n")
		.filter(
			(line) =>
				!/^\s*\|.*\|\s*$/.test(line) &&
				!/^\s*>/.test(line) &&
				!/^(?: {4}|\t)/.test(line) &&
				!LOG_LIKE_LINE.test(line),
		)
		.join("\n")
		.replace(/`[^`\n]*`/g, " ")
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/[A-Za-z]:\\[^\s]*/g, " ")
		.replace(/[\w.~-]+(?:\/[\w.~-]+)+/g, " ")
		.replace(/[\w~-]+\.[A-Za-z0-9]{1,5}\b/g, " ");
}

function isHangul(ch: string): boolean {
	return ch >= "가" && ch <= "힣";
}

/** 이 길이 이하의 한 줄 답만 산문이 아닌 산출물로 본다. */
const SHORT_ARTIFACT_MAX_CHARS = 200;
const COMMIT_LINE =
	/^(?:feat|fix|docs|style|refactor|perf|test|tests|build|ci|chore|revert)(?:\([^)\n]*\))?!?:\s+\S/;
const COMMAND_LINE =
	/^\$\s+\S|^(?:git|npm|npx|node|pnpm|yarn|bun|deno|cargo|go|python3?|pip3?|docker|kubectl|gh|curl|wget|ls|cd|mkdir|rm|cp|mv|cat|echo|grep|find|sed|awk|tsc|eslint|prettier|make|bash|sh|pwsh|powershell)\s+\S/;

/**
 * 200자 이하 한 줄이 커밋 메시지·명령어·식별자면 true. 영어 산문 한 줄은
 * 공백 있는 여러 단어인데 커밋 접두도 명령어도 아니라 여기서 걸리지 않는다.
 */
function isShortArtifactLine(reply: string): boolean {
	const line = reply.trim();
	if (!line || line.length > SHORT_ARTIFACT_MAX_CHARS || line.includes("\n")) return false;
	if (COMMIT_LINE.test(line) || COMMAND_LINE.test(line)) return true;
	return /^\S+$/.test(line) && /^[A-Za-z0-9_.\-/\\:@~+]+$/.test(line);
}

/**
 * 도구 결과 끝에 붙이는 한국어 알림. 리드가 답을 쓰기 직전에 보도록
 * 모델 요청의 도구 결과 마지막 텍스트로 들어간다.
 */
export const KOREAN_NOTICE =
	"\n[xiegent-replycheck] Write your next visible text to the user in Korean (even if tool results are in English).";

export const KOREAN_DRIFT_NOTICE =
	"\n[xiegent-replycheck] Your last visible text was in English. Reply to the user in Korean from your next text onward (even if tool results are in English).";

/** 반복 drift 알림에 인용하는 직전 영어 글의 길이(글자 수). */
export const DRIFT_QUOTE_CHARS = 60;

/**
 * 같은 에이전트 실행에서 두 번째 이후 drift의 알림. 도구 결과 끝 알림은 기억 recall 줄 뒤에 묻혀 읽히지
 * 않았으므로(2026-12-07 회고 23·24회차) 결과 맨 앞에 붙이고, 직전 영어 글 첫 DRIFT_QUOTE_CHARS자를 한 줄로 인용한다.
 * 차단은 하지 않는다. 줄바꿈·제어 문자는 공백 하나로 바꾼다. 절대 던지지 않는다.
 */
export function repeatedDriftNotice(count: number, englishText: unknown): string {
	const flat = (typeof englishText === "string" ? englishText : "").replace(/[\s\u0000-\u001F\u007F]+/g, " ").trim();
	const chars = [...flat];
	const quote = chars.slice(0, DRIFT_QUOTE_CHARS).join("") + (chars.length > DRIFT_QUOTE_CHARS ? "…" : "");
	const nth = Number.isInteger(count) && count > 0 ? count : 2;
	return `[xiegent-replycheck] This is English text #${nth} in this run. Previous text: "${quote}". Start your next reply to the user by rewriting that content in Korean.\n`;
}

/** 긴 도구 결과 앞에 붙이는 한국어 한 줄(영어·코드 diff 뒤 영어 드리프트 예방). */
export const KOREAN_HEAD_NOTICE = "[xiegent-replycheck] Write your next reply to the user in Korean.\n";

/** 앞머리 알림을 붙이는 도구 결과의 최소 길이(글자 수, 약 2KB). */
export const LONG_RESULT_CHARS = 2000;

/**
 * text 블록이 이어 붙여 2000자 이상이고 원문 글자 중 한글이 0.3 미만이면 true.
 * 코드 diff도 세야 하므로 stripForLangCheck를 쓰지 않는다. 배열이 아니면 false. 절대 던지지 않는다.
 */
export function isLongForeignResult(content: unknown): boolean {
	try {
		if (!Array.isArray(content)) return false;
		const parts: string[] = [];
		for (const block of content) {
			if (block === null || typeof block !== "object" || Array.isArray(block)) continue;
			const rec = block as Record<string, unknown>;
			if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
		}
		const joined = parts.join("\n");
		if (joined.length < LONG_RESULT_CHARS) return false;
		const letters = joined.match(/\p{L}/gu) ?? [];
		if (letters.length === 0) return false;
		return letters.filter(isHangul).length / letters.length < HANGUL_MIN_SHARE;
	} catch {
		return false;
	}
}

/** 줄 첫머리 영어 혼잣말: Wait·Hmm·Actually·Okay so 뒤에 영어 낱말 3개 이상. */
const ENGLISH_ASIDE_LINE =
	/^[ ]{0,3}(?:Wait|Hmm+|Actually|(?:Okay|OK|Ok),? so)\b(?:[ ]*[,.…:!?—–-]+)?[ ]+[A-Za-z']+(?:[ ,.!?—–-]+[A-Za-z']+){2,}/;

/**
 * 한국어 본문 속 줄 첫머리 영어 혼잣말이면 true. 코드 블록·인용·들여쓴 줄은 먼저 지우고,
 * 인라인 코드는 줄 첫머리가 아니므로 걸리지 않는다. 절대 던지지 않는다.
 */
export function hasEnglishAside(text: unknown): boolean {
	try {
		if (typeof text !== "string") return false;
		return stripCodeAndQuotes(text)
			.split("\n")
			.some((line) => ENGLISH_ASIDE_LINE.test(line));
	} catch {
		return false;
	}
}

/** 남은 글자가 40자 이상인데 한글 비중이 0.3 미만이면 true. */
export function needsKoreanRewrite(reply: unknown): boolean {
	if (typeof reply !== "string") return false;
	if (isShortArtifactLine(reply)) return false;
	const letters = stripForLangCheck(reply).match(/\p{L}/gu) ?? [];
	if (letters.length < MIN_LETTERS) return false;
	const hangul = letters.filter(isHangul).length;
	return hangul / letters.length < HANGUL_MIN_SHARE;
}

/**
 * 도구 결과(content)가 영어 대부분이라 한국어 알림이 필요하면 true.
 * text 블록만 이어 붙여 판정하고 다른 타입(이미지 등)은 무시한다.
 * 배열이 아니면 false. 절대 던지지 않는다.
 */
/** tool_result 알림 조립에 쓰는 실행 상태. agent_start마다 초기화된다. */
export interface ToolResultState {
	noticed: boolean;
	drifted: boolean;
	driftCount: number;
	lastDriftText: string;
	longTurn: string | undefined;
}

type ToolResultPart = { type: "text"; text: string };

/**
 * tool_result 한 건의 알림 조립 규칙. 긴 응답 경고(lead)는 맨 앞에 한 번, 일반 알림은 실행당 한 번,
 * drift 알림은 drift마다. readAnchor는 사용자 anchor 문구를 읽으며 던질 수 있다(던지면 한국어 기본).
 * 반환 content가 undefined이면 붙일 것이 없다(원본 유지).
 */
export function composeToolResult(
	state: ToolResultState,
	input: { language?: UiLanguage; content: unknown; readAnchor: () => string | undefined },
): { content: unknown[] | undefined; state: ToolResultState } {
	const next: ToolResultState = { ...state, longTurn: undefined };
	const original = Array.isArray(input.content) ? input.content : [];
	const lead: ToolResultPart[] = state.longTurn ? [{ type: "text", text: state.longTurn }] : [];
	const leadOnly = () => ({ content: lead.length ? [...lead, ...original] : undefined, state: next });
	if (input.language === "en" || (!state.drifted && state.noticed)) return leadOnly();
	const needsNotice = toolResultNeedsNotice(input.content);
	const longForeign = isLongForeignResult(input.content);
	if (!state.drifted && !needsNotice && !longForeign) return leadOnly();
	try {
		if (userAskedOtherLanguage(input.readAnchor())) return leadOnly();
	} catch {
		// 사용자 언어를 못 읽으면 알림은 붙인다(한국어가 기본).
	}
	next.noticed = true;
	next.drifted = false;
	const isDrift = state.drifted;
	if (isDrift && state.driftCount >= 2) {
		return { content: [...lead, { type: "text", text: repeatedDriftNotice(state.driftCount, state.lastDriftText) }, ...original], state: next };
	}
	const head: ToolResultPart[] = longForeign ? [{ type: "text", text: KOREAN_HEAD_NOTICE }] : [];
	const tail: ToolResultPart[] =
		isDrift || (needsNotice && !longForeign) ? [{ type: "text", text: isDrift ? KOREAN_DRIFT_NOTICE : KOREAN_NOTICE }] : [];
	return { content: [...lead, ...head, ...original, ...tail], state: next };
}

export function toolResultNeedsNotice(content: unknown): boolean {
	try {
		if (!Array.isArray(content)) return false;
		const parts: string[] = [];
		for (const block of content) {
			if (block === null || typeof block !== "object" || Array.isArray(block)) continue;
			const rec = block as Record<string, unknown>;
			if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
		}
		return needsKoreanRewrite(parts.join("\n"));
	} catch {
		return false;
	}
}

// 명시적 타언어 요청. 보수적 목록이라 산출물 언어 요청까지 건너뛸 수 있다(위 주석).
const OTHER_LANG_REQUESTS: RegExp[] = [
	/영어로/,
	/일본어로/,
	/日本語で/,
	/영문/,
	/일문/,
	/英語/,
	/日本語/,
	/영어\s*버전/,
	/일본어\s*버전/,
	/영어판/,
	/일본어판/,
	/커밋\s*메시지/,
	/commit message/i,
	/\benglish\b/i,
	/\bjapanese\b/i,
	/in english/i,
	/answer in (english|japanese)/i,
	/reply in (english|japanese)/i,
	/respond in (english|japanese)/i,
	/작성은 일본어/,
	/일본어(로| 답변| 대답)/,
	/영어(로 답변|로 대답)/,
];

/** 사용자 최신 프롬프트가 다른 언어로 답하라고 명시했으면 true. */
export function userAskedOtherLanguage(prompt: unknown): boolean {
	if (typeof prompt !== "string") return false;
	return OTHER_LANG_REQUESTS.some((re) => re.test(prompt));
}

/** 되돌릴 수 없는 키워드: 있으면 허락 질문이라도 막지 않는다. */
const IRREVERSIBLE_KEYWORDS = [
	"삭제",
	"배포",
	"출시",
	"릴리스",
	"force push",
	"drop",
	"rm -rf",
	"머지",
	"merge",
	"결제",
	"delete",
	"deploy",
	"release",
	"publish",
	"payment",
	"purchase",
	"pay for",
];

const PERM_KO = /(할까|할까요|진행할까|해드릴까|원해|괜찮을까)\s*[?？]*$/;
const PERM_EN = /(want me to|shall i|should i)\b[^.!?。]*\?*\s*$/i;

/** 사용자 행동을 조건으로 거는 절. 높임꼴은 아래 같은 어간에서 만든다. */
const USER_ACTION_CLAUSES = [
	"정하면",
	"고르면",
	"선택하면",
	"승인하면",
	"답하면",
	"말하면",
	"원하면",
	"동의하면",
	"허락하면",
	"알려\\s?주면",
	"확인해\\s?주면",
	"(?:이)?라고\\s?하면",
	// 높임꼴: 위 어간 + (해|어|아)? ?주시면. 어간이 줄 때(정하→정해, 알리→알려,
	// 고르→골라)의 실제 표기도 함께 받는다.
	"(?:정하|정해|고르|골라|선택하|선택해|승인하|승인해|답하|답해|말하|말해|원하|원해|동의하|동의해|허락하|허락해|알리|알려|확인하|확인해)(?:해|어|아)?\\s?주시면",
];

/** 조건절 앞에 올 수 있는 문자(줄 시작 포함). 단어 중간 일치는 인정하지 않는다. */
const CLAUSE_BOUNDARY = "(?:^|[\\s.,!?:;('\"‘“*])";

/** 착수 동사 + 종결. 뒤에는 마침표·느낌표(전각 포함)·공백이 어떤 순서로든 온다. */
const START_ENDING = "(?:시작|진행|착수)(?:하겠습니다|하겠다|합니다|할게요|할게|한다|해요)[.!！\\s]*";

/** 사용자 행동 조건절 뒤 40자 안에 착수 동사가 줄 끝에 오는 줄. */
const CONDITIONAL_START = new RegExp(
	`${CLAUSE_BOUNDARY}(?:${USER_ACTION_CLAUSES.join("|")}).{0,40}?${START_ENDING}$`,
);

/** 따옴표로 감싼 마지막 줄("...할까?")까지 벗겨서 본다. */
function lastLine(text: string): string {
	const lines = text
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	const raw = lines.length > 0 ? lines[lines.length - 1] : "";
	return raw.replace(/^["'«»“”‘’『』「」]+|["'«»“”‘’『』「」]+$/g, "");
}

/** 줄 양끝의 마크다운 강조 기호만 벗긴다(줄 안쪽 `**다음:**`는 그대로). */
function stripEdgeEmphasis(line: string): string {
	return line.replace(/^(?:\*\*|__|\*|_|`)+|(?:\*\*|__|\*|_|`)+$/g, "").trim();
}

/** '원하시면 …하겠습니다/드리겠습니다/할게요' 꼴 제안 끝줄. */
const OFFER_END = new RegExp(
	`${CLAUSE_BOUNDARY}(?:원하시면|원하신다면|원하면)[^.!?。！？]*(?:하겠습니다|드리겠습니다|드릴게요|게요)[.!！\\s]*$`,
);
/** '결정 요청:' 줄(강조 표기 포함)은 config/completion-gate.md가 사용자 결정용으로 정한 줄이다. */
const DECISION_REQUEST_LINE = /^(?:[-*]\s*)?(?:\*\*|__)?(?:결정\s*요청|Decision request)(?:\*\*|__)?\s*[:：]/i;

/**
 * 마지막 비어 있지 않은 줄이 허락 구문으로 끝나거나, 사용자 행동을 조건으로
 * 착수를 미루는 문장이면 true. '결정 요청:' 줄과 코드·인용 안 문구는 제외.
 */
export function isPermissionAsk(reply: unknown): boolean {
	if (typeof reply !== "string") return false;
	const last = lastLine(stripCodeAndQuotes(reply));
	if (!last) return false;
	const clean = stripEdgeEmphasis(last);
	if (DECISION_REQUEST_LINE.test(last) || DECISION_REQUEST_LINE.test(clean)) return false;
	if (PERM_KO.test(last) || PERM_EN.test(last)) return true;
	return OFFER_END.test(clean.slice(-300)) || CONDITIONAL_START.test(clean);
}

// 에이전트가 할 수 있는 일을 목록 제목으로만 적어 둔 줄(R3)과 실제 착수를 알리는 줄.
const LISTED_AGENT_WORK_HEADING =
	/^(?:\s*(?:#{1,6}|\d+[.)]|[-*])\s*)?(?:\*\*|__)?(?:에이전트가\s*(?:이어서\s*|바로\s*|직접\s*)?할\s*수\s*있는|(?:남은\s*)?손댈\s*일)[^\n]{0,40}?(?:\*\*|__)?\s*:?\s*$/m;
const IN_PROGRESS_LINE = /(?:^|\n)\s*(?:[-*]\s*|\d+[.)]\s*)?(?:\*\*|__)?(?:진행\s*중|In progress)(?:\*\*|__)?\s*:/i;

// 미실행 고백과, 사용자에게 백틱 셸 명령을 실행시키는 줄(R3).
const NOT_RUN_CONFESSION = /(?:실행하|수행하|검증하|돌리|해\s?보)지\s?(?:는\s?)?않았(?:습니다|어요|다)/;
// 슬래시 명령(`/reload`, `/skill:foo`)은 셸 명령이 아니다. 두 번째 `/`가 있는 경로는 셸로 본다.
const INLINE_CODE_CMD = /`(?!\/[A-Za-z0-9:-]+(?:\s[^`\n]*)?`)[^`\n]+`/;
const SHELL_RUN_REQUEST =
	/(?:(?:실행|수행|구동)\s?(?:하세요|하십시오|해\s?주세요|해\s?주십시오|해\s?보세요|하시면\s?(?:됩니다|돼요))|돌(?:리세요|리십시오|려\s?주세요|려\s?주십시오|려\s?보세요|려\s?보시면\s?(?:됩니다|돼요)))/;

/**
 * 코드(펜스·들여쓰기)와 인용 줄을 지운 뒤 true인 경우:
 * (1) 미실행 고백과 함께, 백틱 명령을 사용자에게 실행시키는 줄이 있다(셸 명령 넘김).
 * (2) 에이전트 작업 목록 제목은 있는데 `진행 중:` 줄이 없다.
 */
export function hasUnstartedAgentList(reply: unknown): boolean {
	if (typeof reply !== "string") return false;
	const stripped = stripCodeAndQuotes(reply);
	if (NOT_RUN_CONFESSION.test(stripped) && stripped.split("\n").some((l) => INLINE_CODE_CMD.test(l) && SHELL_RUN_REQUEST.test(l))) return true;
	return LISTED_AGENT_WORK_HEADING.test(stripped) && !IN_PROGRESS_LINE.test(stripped);
}

/** 남은 일을 뒤로 미루는 시간 표지. 단어 중간 일치(예: '다음턴널')는 인정하지 않는다. */
const DEFERRAL_MARKER = /(?:^|[\s.,:;('"‘“*])(?:다음\s?(?:턴|세션|차례|대화)|나중에|추후에?)(?=$|[\s.,!?:;)'"’”*]|에|부터|에서|로)/;
/** 서술 종결: …니다·…다·…요(뒤에 마침표·느낌표·공백). 물음표로 끝나는 줄은 R2가 본다. */
const DECLARATIVE_END = /(?:다|요)[.!！\s]*$/;
/** 사용자에게 하는 안내·요청과 이미 마쳤거나 진행 중이라는 보고는 착수 약속이 아니다. */
const NON_COMMITMENT_END = /(?:시면\s*(?:됩니다|돼요)|세요|십시오|(?:했|됐|었|았)(?:습니다|어요|다)|고\s*있(?:습니다|어요|다))[.!！\s]*$/;

/** 끝줄이 남은 일을 다음 턴·나중으로 미루는 서술문이면 true(코드·인용 줄은 지운 뒤). */
export function isDeferredToLater(reply: unknown): boolean {
	if (typeof reply !== "string") return false;
	const prose = stripCodeAndQuotes(reply).trimEnd();
	const last = stripEdgeEmphasis(lastLine(prose));
	if (!DEFERRAL_MARKER.test(last) || !DECLARATIVE_END.test(last) || NON_COMMITMENT_END.test(last)) return false;
	if (last.startsWith("|")) return false;
	// 바깥쪽 |가 없는 Markdown 표라면 마지막 행 위에 표 구분 행이 있다.
	if (last.includes("|")) {
		const rows = prose.split("\n");
		for (let i = rows.length - 2; i >= 0 && rows[i].includes("|"); i--) {
			if (/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/.test(rows[i])) return false;
		}
	}
	return true;
}

/** 본문에 되돌릴 수 없는 키워드가 있으면 true. */
export function hasIrreversible(reply: unknown): boolean {
	if (typeof reply !== "string") return false;
	const lower = reply.toLowerCase();
	return IRREVERSIBLE_KEYWORDS.some((k) => lower.includes(k.toLowerCase()));
}

export interface ReplyVerdict {
	lang: boolean;
	perm: boolean;
	unstarted: boolean;
	deferred?: boolean;
}

/** 언어 위반, 허락 질문, 미착수 목록을 각각 판정한다. */
export function checkReply(reply: unknown, userPrompt: unknown, wakeups = 0, language: UiLanguage = "ko"): ReplyVerdict {
	// 숫자가 아니거나 0보다 크면 이미 백그라운드 작업이 돌고 있는 것으로 보고,
	// 음수·NaN은 안전하게 0으로 취급한다.
	const effectiveWakeups =
		typeof wakeups === "number" && Number.isFinite(wakeups) && wakeups > 0
			? wakeups
			: typeof wakeups === "number"
				? 0
				: 1;
	return {
		lang: language === "ko" && needsKoreanRewrite(reply) && !userAskedOtherLanguage(userPrompt),
		perm: isPermissionAsk(reply) && !hasIrreversible(reply),
		unstarted: effectiveWakeups === 0 && hasUnstartedAgentList(reply) && !hasIrreversible(reply),
		deferred: isDeferredToLater(reply),
	};
}

/** 판정을 후속 메시지 하나로: 걸린 본문을 모두 합치고, 없으면 undefined. */
export function followupFor(
	verdict: Partial<ReplyVerdict> & { lang: boolean; perm: boolean },
	language: UiLanguage = "ko",
): string | undefined {
	const bodies = [
		language === "ko" && verdict.lang && LANG_BODY,
		verdict.perm && PERM_BODY,
		verdict.unstarted && (language === "ko" ? UNSTARTED_BODY : UNSTARTED_BODY_EN),
		verdict.deferred && DEFERRED_BODY,
	].filter(Boolean);
	if (bodies.length === 0) return undefined;
	return `${REPLYCHECK_MARKER} ${bodies.join(" ")}`;
}

/**
 * pi-telegram 브리지가 만든 턴인지: 브리지는 프롬프트를 "[telegram]"(또는
 * "[telegram|...]")으로 시작한다(turns.js TELEGRAM_PREFIX).
 */
export function isTelegramPrompt(prompt: unknown): boolean {
	if (typeof prompt !== "string") return false;
	return /^\s*\[telegram[\]|]/.test(prompt);
}

/**
 * 답과 사용자 프롬프트에서 바로 후속 메시지를 구한다.
 * 텔레그램 턴에는 후속 메시지를 만들지 않는다: 브리지는 agent_end에서
 * 활성 턴(원래 chat/thread)을 비우고 최종 답을 이미 배달하므로,
 * agent_settled에서 sendUserMessage로 연 새 턴은 활성 텔레그램 턴이 없는
 * autonomous 실행이 되어 배정/기본 대상으로 배달된다. agent_before_settle
 * 연속도 agent_end 뒤라 마찬가지이고, deliverAs(steer/followUp)는
 * 스트리밍 중 큐잉 방식만 정할 뿐 원래 턴에 다시 붙여 주지 않는다.
 * 같은 chat/thread로 보낼 공개 경로가 없어 건너뛴다.
 */
export function decideFollowup(reply: unknown, userPrompt: unknown, wakeups = 0, language: UiLanguage = "ko"): string | undefined {
	if (isTelegramPrompt(userPrompt)) return undefined;
	return followupFor(checkReply(reply, userPrompt, wakeups, language), language);
}

/**
 * getBranch() 항목을 메시지 목록으로 푼다.
 * 항목은 { type: "message", message } 래퍼이거나 베어 메시지다.
 * 배열이 아니면 [] (fail-open).
 */
export function branchMessages(branch: unknown): unknown[] {
	if (!Array.isArray(branch)) return [];
	return branch.map((entry) => {
		if (entry !== null && typeof entry === "object" && !Array.isArray(entry) && "message" in entry) {
			const inner = (entry as Record<string, unknown>).message;
			if (inner !== null && typeof inner === "object" && !Array.isArray(inner)) return inner;
		}
		return entry;
	});
}

function messageRole(message: unknown): string | undefined {
	if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
	const role = (message as Record<string, unknown>).role;
	return typeof role === "string" ? role : undefined;
}

/**
 * 메시지 텍스트: 문자열 content는 그대로, 블록 배열은 text 블록만 이어 붙인다
 * (toolCall·thinking 블록은 답이 아니다).
 */
export function messageText(message: unknown): string | undefined {
	if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
	const content = (message as Record<string, unknown>).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const block of content) {
		if (block !== null && typeof block === "object" && !Array.isArray(block)) {
			const rec = block as Record<string, unknown>;
			if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
		}
	}
	return parts.join("\n");
}

/** 가장 마지막 user 메시지 텍스트. */
export function lastUserText(messages: unknown[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messageRole(messages[i]) === "user") {
			const text = messageText(messages[i]);
			if (text !== undefined) return text;
		}
	}
	return undefined;
}

function messageStopReason(message: unknown): string | undefined {
	if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
	const stopReason = (message as Record<string, unknown>).stopReason;
	return typeof stopReason === "string" ? stopReason : undefined;
}

export interface SettledTurn {
	userPrompt: string;
	/** 최신 user 메시지보다 뒤에 있는 마지막 assistant 텍스트. 아직 답이 없으면 undefined. */
	reply: string | undefined;
	/** 그 답의 stopReason이 aborted/error이면 true. */
	abortedOrErrored: boolean;
}

/**
 * 판정 대상 턴: 최신 user 메시지와 그 뒤의 assistant 답만 본다.
 * 새 작업을 시작하자마자 취소해 답이 없으면 reply가 undefined라
 * 이전 턴의 답을 지금 답으로 오판정하지 않는다.
 */
export function settledTurn(messages: unknown[]): SettledTurn | undefined {
	let userIndex = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messageRole(messages[i]) === "user") {
			userIndex = i;
			break;
		}
	}
	if (userIndex < 0) return undefined;
	const userPrompt = messageText(messages[userIndex]) ?? "";
	for (let i = messages.length - 1; i > userIndex; i--) {
		if (messageRole(messages[i]) !== "assistant") continue;
		const text = messageText(messages[i]);
		if (text === undefined) continue;
		const stopReason = messageStopReason(messages[i]);
		return {
			userPrompt,
			reply: text,
			abortedOrErrored: stopReason === "aborted" || stopReason === "error",
		};
	}
	return { userPrompt, reply: undefined, abortedOrErrored: false };
}

/** 가장 마지막 assistant 메시지 텍스트. */
export function lastAssistantText(messages: unknown[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messageRole(messages[i]) === "assistant") {
			const text = messageText(messages[i]);
			if (text !== undefined) return text;
		}
	}
	return undefined;
}
