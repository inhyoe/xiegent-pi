/**
 * Short-answer detection shared by xiegent-clarify (does this prompt deserve the
 * clarify injection?) and xiegent-gate (does this prompt keep the current plan
 * instead of starting a new request?).
 *
 * No pi imports: tests import this module directly.
 */

/** 답으로 보는 짧은 문구(소문자 비교). */
export const SHORT_ANSWERS = [
	"네",
	"예",
	"아니오",
	"스킵",
	"skip",
	"진행해",
	"진행",
	"계속",
	"응",
	"ㅇㅇ",
	"동의",
	"확인",
	"ok",
	"continue",
];

/**
 * True when the prompt is a short answer or follow-up rather than a new request:
 * empty or up to 4 non-space characters, digits only, one of SHORT_ANSWERS, a
 * round answer (only digits, commas, dots and spaces), or only answer tokens
 * separated by commas/spaces ("continue\n\ncontinue").
 */
export function isShortAnswer(prompt: string): boolean {
	const trimmed = prompt.trim();
	const squashed = trimmed.replace(/\s+/g, "");
	if (squashed.length <= 4) return true;
	if (/^\d+$/.test(squashed)) return true;
	if (SHORT_ANSWERS.includes(trimmed.toLowerCase())) return true;
	// 라운드 답: "1,1,1,1"처럼 숫자·쉼표·점·공백만이면 답으로 본다.
	if (/^[\d,.\s]+$/.test(trimmed)) return true;
	// 라운드 답: "동의,동의,동의"처럼 답 토큰만 나열돼도 답으로 본다. 다른 단어가 하나라도 있으면 답이 아니다.
	const answerTokens = trimmed.toLowerCase().split(/[\s,]+/).filter((t) => t.length > 0);
	if (answerTokens.length > 0 && answerTokens.every((t) => SHORT_ANSWERS.includes(t))) return true;
	return false;
}
