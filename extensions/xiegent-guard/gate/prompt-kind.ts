export const INJECTED_TAGS: readonly string[] = [
	"task-notification", "task-question", "task-report", "task-stall", "xiegent-continue", "xiegent-audit",
	"xiegent-worklog", "xiegent-git-drift", "xiegent-state", "xiegent-handoff", "bg-completion",
];
const TAG_PREFIX = `<(${INJECTED_TAGS.join("|")})`;
const KNOWN_START = new RegExp(`^${TAG_PREFIX}(?=[\\s>])`);
const OPEN_TAG = new RegExp(`${TAG_PREFIX}(?:\\s[^<>]*)?>`, "y");

export function parseEnvelopes(text: unknown): string[] | undefined {
	// eslint-disable-next-line no-control-regex
	if (typeof text !== "string" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return undefined;
	const input = text.trim();
	const names: string[] = [];
	let pos = 0;
	while (pos < input.length) {
		OPEN_TAG.lastIndex = pos;
		const open = OPEN_TAG.exec(input);
		if (!open) return undefined;
		const name = open[1];
		const body = OPEN_TAG.lastIndex;
		const close = `</${name}>`;
		const end = input.indexOf(close, body);
		if (end === -1 || input.slice(body, end).includes(`<${name}`)) return undefined;
		names.push(name);
		pos = end + close.length;
		while (pos < input.length && /\s/.test(input[pos])) pos++;
	}
	return names.length ? names : undefined;
}

export function isSystemEnvelope(text: unknown): boolean {
	return parseEnvelopes(text) !== undefined;
}

export function startsWithKnownTag(text: unknown): boolean {
	return typeof text === "string" && KNOWN_START.test(text.trim());
}

export function promptKind(prompt: unknown, messageType: unknown): "injected" | "tagged-unparsed" | "user" {
	if (messageType === "custom" || isSystemEnvelope(prompt)) return "injected";
	return startsWithKnownTag(prompt) ? "tagged-unparsed" : "user";
}

export function isInjectedPrompt(prompt: unknown, messageType: unknown): boolean {
	return promptKind(prompt, messageType) === "injected";
}

const APPROVAL_MAX_CHARS = 200;
const APPROVAL_MAX_TOKENS = 16;
const APPROVAL_WORDS = new Set((
	"yes yep yeah yup ok okay sure please go ahead and then now proceed continue implement execute run start do it the plan this that as is written proposed looks good great fine perfect thanks thank you sounds lgtm approved approve " +
	"네 예 응 ㅇㅇ 좋아 좋아요 좋습니다 그래 그래요 맞아 맞아요 승인 승인합니다 동의 확인 진행 진행해 진행해줘 진행해주세요 진행하세요 진행해요 해줘 해주세요 해요 하세요 계속 계속해 계속해줘 계속해주세요 구현해 구현해줘 구현해주세요 시작해 시작해줘 시작해주세요 계획대로 그대로 이대로 계획 주세요 줘 감사합니다 고마워 고마워요"
).split(" "));

export function isPlanApproval(prompt: unknown): boolean {
	// eslint-disable-next-line no-control-regex
	if (typeof prompt !== "string" || prompt.length > APPROVAL_MAX_CHARS || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060\ufeff]/.test(prompt)) return false;
	const tokens = prompt.trim().split(/[\s,]+/).filter(Boolean);
	return tokens.length > 0 && tokens.length <= APPROVAL_MAX_TOKENS && tokens.every((token) => APPROVAL_WORDS.has(token.replace(/[.!~]+$/, "").toLowerCase()));
}
