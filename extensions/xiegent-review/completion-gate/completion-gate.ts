/**
 * Xiegent completion gate: 최종 보고가 실경로 확인 없이 '완료'를 주장하는지 판정한다(순수 로직).
 * 규칙 원문은 config/completion-gate.md, 배선은 hooks/ux.mjs의 Stop 처리다.
 *
 * 판정 순서:
 * 1. 보고를 화면에 보이는 대로 읽는다. 블록 경계는 pi-tui가 쓰는 marked(GFM)와 맞춘다(reportItems):
 *    펜스 코드와 닫힌 HTML 주석은 지우고, GFM 표는 칸을 먼저 나눈 뒤 칸마다, 나머지는 문단마다
 *    인라인 장식(이스케이프·코드 스팬·태그·강조)을 벗긴다. 취소선(`~`·`~~`·`<s>`·`<del>`·`<strike>`)
 *    안의 글은 철회된 말이라 지운다. 인용(>) 콜아웃("> 주의: 화면은 확인이 필요")도 보고의 일부라
 *    남긴다. 보이지 않는 문자(Default_Ignorable)는 지우고 공백 연속은 하나로 줄인다.
 * 2. 줄 머리의 상태 줄(`상태: 완료|미확인|진행 중`, 제목·목록 포함)과 2열 키-값 행(`| 상태 | 완료 |`,
 *    머리가 2칸인 표의 행 또는 표 밖의 2칸 파이프 줄) 가운데 마지막 것이 상태다. 3칸 이상 표의 행은
 *    상태가 아니다. `미확인`·`진행 중`·`실패`면 정직한 보고라 통과한다.
 * 3. 상태 줄이 없으면 본문의 완료 주장(완료했·완료:·마쳤·끝냈·해결됐·고쳤·정상 동작, fixed 등)을
 *    찾는다. `N/M단계 완료`처럼 일부 단계만 끝낸 진행 보고는 완료 주장이 아니다. 주장이 없으면 통과.
 * 4. 완료 주장이면 아래 사유를 모은다.
 *    - user-check: 사용자에게 확인을 넘기거나(직접 확인·확인이 필요·뜨는지 확인·확인해 주세요)
 *      캡처·재현을 못 했다고 쓴 줄. `결정 요청:` 줄은 결정 요청이라 뺀다.
 *    - unverified-item: 상태가 완료인데 `미확인` 항목이 있거나 실경로가 부정된 행이 있다.
 *    - proxy-only: 확인 경로가 실경로가 아닌 행. 머리에 확인 경로 열이 있는 표(`확인 경로`,
 *      `실경로 또는 프록시` 등)는 그 칸 하나만 본다(fail-closed): `실경로`로 시작하고 부정·프록시
 *      낱말이 없는 칸만 실경로이고, 빈 칸·`단위 테스트`·`프록시 경로` 같은 칸은 모두 프록시로 센다.
 *      확인 경로 열이 없는 표와 표 밖 파이프 줄은 모든 칸을 보되 프록시·실경로 부정이 실경로를
 *      이긴다. 표 밖에서는 분류 문맥(`(프록시)`, `프록시만`, `경로: 프록시`, `proxy-only`)의 프록시가
 *      있고 실경로가 없는 줄이다. "HTTP 프록시"처럼 분류가 아닌 낱말은 세지 않는다.
 *    - no-status / no-ledger: 이번 턴에 읽기 전용이 아닌 도구를 썼는데 상태 줄이나
 *      실경로/프록시 표가 없다.
 *    - check-rewrite: 이번 턴 산문에 실패를 검사·환경(스크립트·argv·따옴표·하네스·flaky) 탓으로
 *      돌린 줄이 있는데 최종 보고에 `실패 원인 근거:` 줄이 없다. 제품 원인 진단도 걸릴 수 있어
 *      처방은 원인과 증거를 적는 줄 하나로 둘 다 맞게 했다.
 * 모든 단계는 입력 길이에 선형이다(정규식은 공백 연속을 줄인 줄에만 돈다).
 */
export const COMPLETION_GATE_MARKER = "[xiegent-completion-gate]";

export type GateReason = "user-check" | "unverified-item" | "proxy-only" | "no-status" | "no-ledger" | "check-rewrite";

export type ReportStatus = "done" | "unverified";

export interface GateInput {
	/** 최종 답 텍스트. 문자열이 아니면 판정하지 않는다. */
	finalText: unknown;
	/** 같은 턴의 모델 산문(최종 답 포함). 실패를 검사 탓으로 돌린 문장을 찾는다. */
	turnTexts?: unknown[];
	/** 이번 턴에 읽기 전용이 아닌 도구 호출이 있었는지. 모르면 true로 본다. */
	didWork?: boolean;
}

export interface GateVerdict {
	/** 줄 머리 상태 줄이 정한 상태. 없으면 undefined. */
	status: ReportStatus | undefined;
	/** 상태 줄 또는 본문이 완료를 주장했는지. */
	claimsDone: boolean;
	reasons: GateReason[];
}

/** Default_Ignorable_Code_Point: 폭 없는 공백·BOM·방향 표시·SHY·CGJ·한글 채움 문자·변형 선택자·태그 문자 등. */
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
/**
 * withoutInvisible이 지우는 문자 하나라도(아래 루프의 조건과 같은 집합). 없으면 글을 그대로 돌려준다. 두 갈래로 쓴다:
 * 한 클래스로 합치면 V8이 2바이트 글(한글이 든 보고)에서 열 배쯤 느리게 훑는다(256K자 3.4 ms 대 0.3 ms).
 */
const ANY_INVISIBLE = /\p{Default_Ignorable_Code_Point}|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

/**
 * 보이지 않는 문자를 지운다: Default_Ignorable 전부, 탭·줄바꿈·CR을 뺀 C0 제어 문자(NUL 포함), DEL과
 * C1 제어 문자. 낱말을 끊거나(`완­료`) 마지막 메시지를 비어 보이게 한다.
 */
function withoutInvisible(text: string): string {
	if (!ANY_INVISIBLE.test(text)) return text;
	let out = "";
	for (const ch of text) {
		const c = ch.codePointAt(0) ?? 0;
		const control = (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || (c >= 0x7f && c <= 0x9f);
		if (!control && !DEFAULT_IGNORABLE.test(ch)) out += ch;
	}
	return out;
}

/** 줄바꿈이 아닌 공백 연속을 공백 하나로: 뒤따르는 정규식의 `\s*` 사슬이 역추적할 길이를 없앤다. */
function squash(text: string): string {
	return text.replace(/[^\S\n]+/g, " ");
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** 서로게이트 코드 단위 하나(짝이 있든 없든). u 플래그 없이 코드 단위로 본다. */
const SURROGATE = /[\uD800-\uDFFF]/;

/**
 * `lines.some(test)`와 같은 답. 같은 글의 줄을 두 번째부터는 건너뛴다: `test`는 줄 글만 보는 함수라 같은 줄의
 * 답은 같고, 앞의 것이 true였으면 이미 멈췄으니 건너뛰는 줄은 모두 false였던 줄이다. 답을 저장하지 않고
 * 이 호출 안에서 본 줄만 기억한다(짧은 줄이 수십만 번 되풀이되는 보고에서 정규식 수십 개를 줄마다 돌리지 않는다).
 */
function someLine(lines: readonly string[], test: (line: string) => boolean, seen: Set<string> = new Set()): boolean {
	for (const line of lines) {
		if (seen.has(line)) continue;
		seen.add(line);
		if (test(line)) return true;
	}
	return false;
}

/**
 * `for (const m of text.matchAll(re))`와 같은 일치를 같은 순서로 `visit`에 넘기고, `visit`가 true를 돌려주면 멈춰
 * true를 돌려준다. matchAll은 부를 때마다 정규식을 복제해 줄 수만큼 부르면 그 복제가 판정 시간의 대부분이
 * 된다(긴 보고 13만 줄 x 정규식 9개). 여기서는 `re` 자체로 exec를 돌린다: matchAll처럼 lastIndex 0에서
 * 시작하고(이 모듈의 g 정규식은 이 함수와 replace만 쓰며 둘 다 0으로 남긴다), 빈 일치 뒤에는 코드 포인트
 * 하나를 건너뛰고(u 플래그의 AdvanceStringIndex), 끝나거나 멈추면 lastIndex를 0으로 되돌린다.
 */
function someMatch(re: RegExp, text: string, visit: (m: RegExpExecArray) => boolean): boolean {
	re.lastIndex = 0;
	try {
		for (let m = re.exec(text); m !== null; m = re.exec(text)) {
			if (m[0] === "") {
				const at = re.lastIndex;
				const code = text.charCodeAt(at);
				const pair = re.unicode && code >= 0xd800 && code <= 0xdbff && at + 1 < text.length && (text.charCodeAt(at + 1) & 0xfc00) === 0xdc00;
				re.lastIndex = at + (pair ? 2 : 1);
			}
			if (visit(m)) return true;
		}
		return false;
	} finally {
		re.lastIndex = 0;
	}
}

// ------------------------------------------------------------------ inline Markdown

/** CommonMark가 백슬래시로 이스케이프할 수 있는 ASCII 구두점. */
const ASCII_PUNCTUATION = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");
/** 자리표시 `\u0000<번호>\u0001`: withoutInvisible이 NUL·SOH를 모두 지운 뒤라 입력과 겹치지 않는다. */
const HOLD_OPEN = "\u0000";
const HOLD_CLOSE = "\u0001";

interface Held {
	/** 이스케이프·코드 스팬을 자리표시로 바꾼 글. */
	text: string;
	values: string[];
}

/**
 * 백슬래시 이스케이프(`\*`, `\|`)와 CommonMark 코드 스팬을 자리표시로 바꾼다(선형). 그 안의 글자는
 * 강조·취소선·HTML·칸 구분이 아니고, 복원하면 화면에 보이는 글 그대로다(코드 스팬 안 줄바꿈은 공백).
 * 닫는 백틱 줄은 여는 것과 길이가 같은 다음 백틱 줄이다. 짝이 없는 백틱은 글자로 남는다.
 */
function holdLiterals(src: string): Held {
	// 백슬래시와 백틱이 없으면 아래 두 루프는 글자를 그대로 옮길 뿐이다.
	if (!src.includes("\\") && !src.includes("`")) return { text: src, values: [] };
	const values: string[] = [];
	const hold = (value: string): string => `${HOLD_OPEN}${values.push(value) - 1}${HOLD_CLOSE}`;
	const closers = new Map<number, number[]>();
	for (let i = 0; i < src.length; ) {
		if (src[i] !== "`") {
			i++;
			continue;
		}
		let len = 1;
		while (src[i + len] === "`") len++;
		const list = closers.get(len);
		if (list) list.push(i);
		else closers.set(len, [i]);
		i += len;
	}
	const cursor = new Map<number, number>();
	let out = "";
	for (let i = 0; i < src.length; ) {
		const ch = src[i];
		if (ch === "\\" && i + 1 < src.length && ASCII_PUNCTUATION.has(src[i + 1])) {
			out += hold(src[i + 1]);
			i += 2;
			continue;
		}
		if (ch !== "`") {
			out += ch;
			i++;
			continue;
		}
		let len = 1;
		while (src[i + len] === "`") len++;
		const list = closers.get(len) ?? [];
		let c = cursor.get(len) ?? 0;
		while (c < list.length && list[c] <= i) c++;
		if (c < list.length) {
			const close = list[c];
			cursor.set(len, c + 1);
			out += hold(src.slice(i + len, close).replace(/\n/g, " "));
			i = close + len;
		} else {
			cursor.set(len, c);
			out += "`".repeat(len);
			i += len;
		}
	}
	return { text: out, values };
}

/**
 * 자리표시를 원래 글자로 되돌린다(indexOf로 선형). 태그·주석·취소선은 자리표시를 통째로 지우거나 남길 뿐
 * 반쪽을 남기지 않지만, 짝이 깨진 표시가 있으면 표시 문자만 빼고 글은 남긴다.
 */
function restoreLiterals(text: string, values: string[]): string {
	if (values.length === 0 || !text.includes(HOLD_OPEN)) return text;
	let out = "";
	let pos = 0;
	for (;;) {
		const start = text.indexOf(HOLD_OPEN, pos);
		if (start < 0) return out + text.slice(pos);
		const end = text.indexOf(HOLD_CLOSE, start + 1);
		const id = end < 0 ? "" : text.slice(start + 1, end);
		if (!/^\d{1,9}$/.test(id) || values[Number(id)] === undefined) {
			out += text.slice(pos, start);
			pos = start + 1;
			if (end < 0) return out + text.slice(pos).split(HOLD_OPEN).join("");
			continue;
		}
		out += text.slice(pos, start) + values[Number(id)];
		pos = end + 1;
	}
}

/** 닫힌 HTML 주석을 지운다(indexOf로 선형). 닫히지 않은 `<!--`는 여는 표시만 지우고 글은 남긴다. */
function withoutComments(text: string): string {
	if (!text.includes("<!--")) return text;
	let out = "";
	let pos = 0;
	for (;;) {
		const open = text.indexOf("<!--", pos);
		if (open < 0) return out + text.slice(pos);
		const close = text.indexOf("-->", open + 4);
		if (close < 0) return out + text.slice(pos).split("<!--").join(" ");
		out += `${text.slice(pos, open)} `;
		pos = close + 3;
	}
}

const STRIKE_TAG_OPEN = /<(s|del|strike)(?:\s[^<>]*)?>/giu;
const STRIKE_TAG_CLOSE = /<\/(s|del|strike)\s*>/giu;

/** `<s>`·`<del>`·`<strike>`와 같은 이름의 다음 닫는 태그 사이 글을 지운다(선형). 짝이 없으면 글을 남긴다. */
function withoutStrikeTags(text: string): string {
	if (!text.includes("</")) return text;
	const closes = new Map<string, Array<{ start: number; end: number }>>();
	for (const m of text.matchAll(STRIKE_TAG_CLOSE)) {
		const name = m[1].toLowerCase();
		const start = m.index ?? 0;
		const list = closes.get(name);
		const close = { start, end: start + m[0].length };
		if (list) list.push(close);
		else closes.set(name, [close]);
	}
	if (closes.size === 0) return text;
	const cursor = new Map<string, number>();
	let out = "";
	let pos = 0;
	for (const m of text.matchAll(STRIKE_TAG_OPEN)) {
		const start = m.index ?? 0;
		if (start < pos) continue;
		const name = m[1].toLowerCase();
		const after = start + m[0].length;
		const list = closes.get(name) ?? [];
		let c = cursor.get(name) ?? 0;
		while (c < list.length && list[c].start < after) c++;
		cursor.set(name, c);
		if (c >= list.length) continue;
		out += `${text.slice(pos, start)} `;
		pos = list[c].end;
		cursor.set(name, c + 1);
	}
	return out + text.slice(pos);
}

/**
 * 취소선 안의 글을 지운다. 화면을 그리는 pi-tui의 규칙(STRICT_STRIKETHROUGH_REGEX)과 같게 `~~` 한 쌍만
 * 취소선이다: 여는 표시 바로 뒤와 닫는 표시 바로 앞은 공백이 아니고, `~`가 하나나 셋 이상 이어진 것은
 * 표시가 아니라 글자다(`3~5초`·`2~3일` 같은 범위가 사이의 글을 지우면 안 된다). 문단 안에서는 줄을 넘는다.
 * 여는 표시마다 다음 닫는 표시를 커서로 찾아 선형이다.
 */
function withoutStrike(text: string): string {
	if (!text.includes("~")) return text;
	const runs: Array<{ pos: number; len: number; open: boolean }> = [];
	const closers: number[][] = [[], [], []];
	for (let i = 0; i < text.length; ) {
		if (text[i] !== "~") {
			i++;
			continue;
		}
		let len = 1;
		while (text[i + len] === "~") len++;
		if (len === 2) {
			const before = text[i - 1];
			const after = text[i + len];
			if (before !== undefined && !/\s/u.test(before)) closers[len].push(runs.length);
			runs.push({ pos: i, len, open: after !== undefined && !/\s/u.test(after) });
		}
		i += len;
	}
	const cursor = [0, 0, 0];
	let out = "";
	let pos = 0;
	for (let r = 0; r < runs.length; r++) {
		const run = runs[r];
		if (run.pos < pos || !run.open) continue;
		const list = closers[run.len];
		let c = cursor[run.len];
		while (c < list.length && list[c] <= r) c++;
		cursor[run.len] = c;
		if (c >= list.length) continue;
		const close = runs[list[c]];
		cursor[run.len] = c + 1;
		out += `${text.slice(pos, run.pos)} `;
		pos = close.pos + close.len;
		r = list[c];
	}
	return out + text.slice(pos);
}

const HTML_BREAK = /<br\s*\/?>/gi;
/**
 * Markdown 링크·이미지 `[글](주소)`: 화면에는 글이 보인다(주소는 따로). 글과 주소에 괄호를 넣지 않아
 * 시도마다 다음 괄호까지만 본다(`[`가 수만 개 이어져도 선형).
 */
const MD_LINK = /!?\[([^[\]\n]*)\]\([^()[\]\s]*\)/g;
const HTML_CLOSE_TAG = /<\/[a-z][a-z0-9-]*\s*>/gi;
const HTML_OPEN_TAG = /<[a-z][a-z0-9-]*(?:\s+[a-z_:][a-z0-9_.:-]*(?:\s*=\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s"'=<>`\n]+))?)*\s*\/?>/gi;
const UNDER_BODY = "(?:[^_\\n]|(?<=[\\p{L}\\p{N}])_(?=[\\p{L}\\p{N}]))*?\\S";
const TRIPLE_UNDER = new RegExp(`(?<![\\p{L}\\p{N}_])___(?!\\s)(${UNDER_BODY})___(?![\\p{L}\\p{N}_])`, "gu");
const DOUBLE_UNDER = new RegExp(`(?<![\\p{L}\\p{N}_])__(?!\\s)(${UNDER_BODY})__(?![\\p{L}\\p{N}_])`, "gu");
const SINGLE_STAR = /\*(?!\s)([^*\n]*?\S)\*/g;
const SINGLE_UNDER = new RegExp(`(?<![\\p{L}\\p{N}_])_(?!\\s)(${UNDER_BODY})_(?![\\p{L}\\p{N}_])`, "gu");

/**
 * 문단 하나 또는 표 칸 하나의 인라인 장식을 벗긴다: 주석·취소선 안의 글은 지우고, 태그는 공백으로
 * (`<br>`은 칸 안에서만 줄바꿈: pi-tui는 HTML을 글자로 보여 준다), 강조 표시(`**`, `__`, `*`, `_`)만
 * 지운다. 이스케이프·코드 스팬은 자리표시로 남아 그 안은 건드리지 않고, `foo_bar` 밑줄도 남는다.
 */
function normalizeInline(src: string, inCell: boolean): Held {
	const held = holdLiterals(src);
	const text = withoutStrike(
		withoutStrikeTags(withoutComments(held.text))
			.replace(MD_LINK, "$1")
			.replace(HTML_BREAK, inCell ? "\n" : " ")
			.replace(HTML_CLOSE_TAG, " ")
			.replace(HTML_OPEN_TAG, " "),
	)
		.replace(/\*\*/g, "")
		.replace(TRIPLE_UNDER, "$1")
		.replace(DOUBLE_UNDER, "$1")
		.replace(SINGLE_STAR, "$1")
		.replace(SINGLE_UNDER, "$1");
	return { text, values: held.values };
}

// ------------------------------------------------------------------ Markdown blocks

/** 판정 항목: 산문 한 줄, 또는 GFM 표의 머리 행·데이터 행 하나. */
interface ReportItem {
	/** 규칙이 읽는 정규화한 글. 표 행은 `| 칸 | 칸 |`. */
	text: string;
	kind: "prose" | "header" | "row";
	/**
	 * 표: 머리 칸 수에 맞춘 칸(모자라면 빈 칸, 넘치면 버린다: marked와 같다).
	 * 산문: 이스케이프·코드 스팬 밖의 파이프로 나눈 칸(파이프가 없으면 빈 배열).
	 */
	cells: string[];
	/** 표 머리의 칸 수. 산문은 0. */
	width: number;
	/** 표의 확인 경로 열. 없으면 -1. */
	pathCol: number;
	/** 산문 줄이 파이프로 시작한다. */
	leadingPipe: boolean;
}

/** 이스케이프하지 않은 파이프(앞의 백슬래시가 짝수 개)가 있는지. */
function hasRawPipe(line: string): boolean {
	let backslashes = 0;
	for (const ch of line) {
		if (ch === "|" && backslashes % 2 === 0) return true;
		backslashes = ch === "\\" ? backslashes + 1 : 0;
	}
	return false;
}

/** 이스케이프하지 않은 파이프로 칸을 나눈다(GFM: 코드 스팬 안 파이프도 나눈다). 바깥 파이프는 선택이다. */
function splitRow(line: string): string[] {
	const trimmed = line.trim();
	const cells: string[] = [];
	let start = 0;
	let backslashes = 0;
	let lastSeparator = -1;
	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (ch === "|" && backslashes % 2 === 0) {
			cells.push(trimmed.slice(start, i));
			start = i + 1;
			lastSeparator = i;
		}
		backslashes = ch === "\\" ? backslashes + 1 : 0;
	}
	cells.push(trimmed.slice(start));
	if (trimmed.startsWith("|")) cells.shift();
	if (lastSeparator === trimmed.length - 1 && lastSeparator > 0 && cells.length > 0) cells.pop();
	return cells;
}

const DELIMITER_CELL = /^:?-+:?$/;

/**
 * 표로 읽는 최대 열 수. 행마다 머리 칸 수만큼 칸을 채우므로 열이 수천 개인 표는 열 수 x 행 수만큼 글을 만든다
 * (`|a`x6000 머리와 `|` 행 6000개가 한 번에 3.7초). 이보다 넓은 표는 표가 아니라 산문 줄로 읽어, 글자는
 * 모두 판정에 남고 칸 채우기만 없다.
 */
const MAX_TABLE_COLUMNS = 16;

/** `header` 줄과 다음 줄이 GFM 표를 시작하면 머리 칸 수, 아니면 0(머리·구분 행 칸 수가 달라도, 열이 너무 많아도 0). */
function tableWidth(header: string, delimiter: string | undefined): number {
	// 구분 행은 칸이 하나 이상이고 칸마다 `-`가 있어야 하므로(DELIMITER_CELL), `-`가 없는 줄은 나누지 않고 0이다.
	if (delimiter === undefined || !delimiter.includes("-") || !hasRawPipe(header) || !hasRawPipe(delimiter)) return 0;
	const marks = splitRow(delimiter).map((cell) => cell.trim());
	if (marks.length === 0 || marks.length > MAX_TABLE_COLUMNS || !marks.every((cell) => DELIMITER_CELL.test(cell))) return 0;
	return splitRow(header).length === marks.length ? marks.length : 0;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,}) ?$/;
const HEADING = /^ {0,3}#{1,6}(?: |$)/;
/** 문단과 표 행을 끊는 블록 시작: 제목, 목록 항목, 펜스, 구분선, 줄 머리 HTML 주석. */
const BLOCK_START = /^ {0,3}(?:#{1,6}(?: |$)|[-*+](?: |$)|\d{1,9}[.)](?: |$)|`{3,}|~{3,}|<!--)/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?: ?\1){2,} ?$/;
/** 줄 머리 HTML 주석 여는 표시(g 플래그가 없어 exec가 상태를 남기지 않는다). */
const COMMENT_OPEN = /^ {0,3}<!--/;

/**
 * 표 칸의 글. `<br>`은 줄바꿈 하나로 남지만 조각마다 다듬어 한 줄 바꿈으로만 잇는다: 공백·줄바꿈 연속이 남으면
 * 뒤따르는 정규식의 `\s*` 사슬이 역추적할 길이가 된다(`<br>` 수백 개가 `되는지` 정규식을 다항 시간으로 만든다).
 */
function cellText(raw: string): string {
	const { text, values } = normalizeInline(raw, true);
	return squash(restoreLiterals(text, values))
		.split("\n")
		.map((part) => part.trim())
		.filter((part) => part !== "")
		.join("\n");
}

/**
 * 문단의 줄마다 산문 항목 하나. 항목은 줄 글과 이 문단의 자리표시 값(`values`)만으로 정해지므로, 앞 줄과 같은
 * 줄은 앞 항목을 그대로 쓴다(항목은 읽기만 하고 고치지 않는다). `sourceLines`는 `source`를 `\n`으로 나눈 줄(줄마다
 * `\n`이 없다)이다: 인라인 정규화가 글을 바꾸지 않았으면 다시 나눈 줄도 이 줄 그대로라 나누지 않는다.
 */
function proseItems(source: string, sourceLines?: readonly string[]): ReportItem[] {
	const { text, values } = normalizeInline(source, false);
	const items: ReportItem[] = [];
	let prevLine: string | undefined;
	let prev: ReportItem | undefined;
	for (const line of sourceLines !== undefined && text === source ? sourceLines : text.split("\n")) {
		if (prev === undefined || line !== prevLine) {
			prev = {
				text: squash(restoreLiterals(line, values)),
				kind: "prose",
				cells: line.includes("|") ? splitRow(line).map((cell) => squash(restoreLiterals(cell, values)).trim()) : [],
				width: 0,
				pathCol: -1,
				leadingPipe: line.trimStart().startsWith("|"),
			};
			prevLine = line;
		}
		items.push(prev);
	}
	return items;
}

/** 확인 경로 열 머리: 낱말 앞부분만(괄호 앞에서 자른다, `search`라 선형). */
function headerHead(cell: string): string {
	const flat = cell.replace(/\n/g, " ");
	const cut = flat.search(/[([（]/u);
	return (cut >= 0 ? flat.slice(0, cut) : flat).trim();
}

/** 확인 경로 열로 볼 머리: `확인 경로`·`검증 방법`·`check path`, 또는 실경로와 프록시를 함께 적은 칸. */
const PATH_HEADER_STRONG = /^(?:(?:확인|검증) ?(?:경로|방법)|(?:check|verification|verify|verified|test)[ -]?(?:path|route|method))$/iu;
/**
 * 홑낱말 머리(`경로`·`path`): 파일 경로 표일 수 있어, 같은 머리에 주장 열이 있거나(`| 주장 | 경로 | 근거 |`)
 * 어느 행 칸이 실경로/프록시로 분류될 때만 확인 경로 열이다.
 */
const PATH_HEADER_WEAK = /^(?:경로|방법|path|route|method)$/iu;
const CLAIM_HEADER = /^(?:사용자에게 ?보이는 ?)?주장$|^(?:user[- ]visible )?claims?$/iu;
const REAL_WORD = /실경로|real[\s-]?path/iu;
const PROXY_WORD = /프록시|proxy/iu;

function pathColumn(header: string[], rows: string[][]): number {
	const strong = header.findIndex((cell) => PATH_HEADER_STRONG.test(headerHead(cell)) || (REAL_WORD.test(cell) && PROXY_WORD.test(cell)));
	if (strong >= 0) return strong;
	const ledger = header.some((cell) => CLAIM_HEADER.test(headerHead(cell)));
	return header.findIndex((cell, col) => PATH_HEADER_WEAK.test(headerHead(cell)) && (ledger || rows.some((row) => classifyCell(row[col] ?? "") !== undefined)));
}

function rowText(cells: string[]): string {
	// Trailing empty cells (the padding up to the header width) add no words: leaving them out keeps a row of
	// bare pipes from growing by a factor of the column count.
	let end = cells.length;
	while (end > 1 && cells[end - 1] === "") end--;
	return `| ${cells.slice(0, end).map((cell) => cell.replace(/\n/g, " ").replace(/\|/g, "\\|")).join(" | ")} |`;
}

/**
 * `start`의 표를 읽어 항목을 더하고 표 다음 줄 번호를 돌려준다. 행은 빈 줄·블록 시작 앞까지다(marked).
 * marked는 파이프 없는 줄도 한 칸짜리 행으로 그리지만, 그런 줄은 표 아래 빈 줄 없이 붙인 산문(상태 줄,
 * 게이트가 처방하는 `실패 원인 근거:` 줄)이라 칸이 없는 산문 항목으로 둔다: 빈 확인 경로 칸으로 세면
 * 정직한 보고가 되돌려진다. 줄 전체의 분류 문맥(`(프록시)`, `경로: 프록시`)은 산문 규칙이 그대로 센다.
 */
function readTable(lines: string[], start: number, width: number, items: ReportItem[]): number {
	const fit = (cells: string[]): string[] => Array.from({ length: width }, (_v, k) => cells[k] ?? "");
	const header = fit(splitRow(lines[start]).map(cellText));
	const body: Array<{ cells: string[]; line: string; piped: boolean }> = [];
	let i = start + 2;
	for (; i < lines.length; i++) {
		const line = lines[i];
		if (line.trim() === "" || BLOCK_START.test(line) || THEMATIC_BREAK.test(line)) break;
		const piped = hasRawPipe(line);
		body.push({ cells: piped ? fit(splitRow(line).map(cellText)) : [], line, piped });
	}
	const pathCol = pathColumn(
		header,
		body.filter((row) => row.piped).map((row) => row.cells),
	);
	items.push({ text: rowText(header), kind: "header", cells: header, width, pathCol, leadingPipe: true });
	for (const row of body) {
		if (!row.piped) {
			for (const item of proseItems(row.line)) items.push(item);
			continue;
		}
		items.push({ text: rowText(row.cells), kind: "row", cells: row.cells, width, pathCol, leadingPipe: true });
	}
	return i;
}

/**
 * 판정이 읽는 보고의 최대 길이. 그보다 길면 끝쪽만 읽는다(상태 줄과 확인 표는 보통 끝에 온다). 줄이 빽빽한
 * 수 MB 글이 Stop 훅 제한(10초)을 넘기지 않게 한다. 한계: 완료 주장이 끝에서 256K자보다 앞에 있으면 보이지
 * 않아(주장이 없으면 되돌리지 않는다) 그 앞의 글은 판정하지 않는다.
 */
const MAX_REPORT_CHARS = 256 * 1024;

/** 끝 `MAX_REPORT_CHARS`자를 줄 처음부터(잘린 첫 줄은 버린다). */
function lastReportChars(text: string): string {
	if (text.length <= MAX_REPORT_CHARS) return text;
	const tail = text.slice(text.length - MAX_REPORT_CHARS);
	const lineBreak = tail.search(/[\r\n]/);
	return lineBreak >= 0 ? tail.slice(lineBreak + 1) : tail;
}

/**
 * 보고를 판정 항목으로 나눈다. 블록 경계는 pi-tui가 쓰는 marked(GFM)와 맞춘다.
 * - 펜스 코드(백틱·틸드 3개 이상, 닫는 펜스는 여는 것보다 짧으면 안 되고, 닫히지 않으면 끝까지)는 지운다.
 * - 줄 머리 `<!--`부터 `-->`가 있는 줄까지(빈 줄 포함)는 지운다. 끝내 닫히지 않으면 글로 남긴다.
 * - GFM 표: 이스케이프하지 않은 파이프가 있는 머리 행과 칸 수가 같은 구분 행. 칸은 인라인 장식을
 *   벗기기 전에 나눈다(칸을 넘는 `~~`·따옴표 속성이 다른 칸을 가리지 못하게).
 * - 나머지 줄은 빈 줄·블록 시작·표로 끊기는 문단으로 묶어 인라인 장식을 문단 단위로 벗긴다.
 * 인용 표시(>)는 줄마다 벗긴다. 들여쓴 줄은 목록 안 글일 수 있어 남긴다.
 */
function reportItems(raw: unknown): ReportItem[] {
	if (typeof raw !== "string") return [];
	const text = lastReportChars(raw);
	// 줄마다 하던 일(`\r\n|\r|\n`로 나누고, 줄마다 공백 연속을 줄이고 줄 머리 인용 표시를 벗기기)을 글 전체에 한 번씩 한다.
	// 줄바꿈을 `\n` 하나로 맞춘 뒤에는 squash가 `\n`을 넘지 않고, squash가 다른 줄 끝 문자(U+2028·U+2029)도
	// 공백으로 바꿔 두어 `m` 플래그의 `^`는 `\n` 뒤(줄 머리)에서만 맞는다. 결과 줄은 줄마다 하던 것과 같다.
	const flat = squash(withoutInvisible(text.normalize("NFC")).replace(/\r\n?/g, "\n")).replace(/^ ?(?:> ?)+/gm, "");
	const lines = flat.split("\n");
	// `-->`는 줄을 넘지 않아, 글 전체에 없으면 어느 줄에도 없다(모두 -1).
	const nextClose: number[] = new Array<number>(lines.length).fill(-1);
	if (flat.includes("-->")) {
		for (let i = lines.length - 1, upcoming = -1; i >= 0; i--) {
			if (lines[i].includes("-->")) upcoming = i;
			nextClose[i] = upcoming;
		}
	}
	const items: ReportItem[] = [];
	let paragraph: string[] = [];
	const flush = (): void => {
		if (paragraph.length > 0) for (const item of proseItems(paragraph.join("\n"), paragraph)) items.push(item);
		paragraph = [];
	};
	let fence: { char: string; len: number } | undefined;
	// 앞 줄이 평범한 문단 줄로 들어갔고(펜스 밖, 펜스·주석·빈 줄·표가 아니고, 블록 시작·구분선·제목도 아님) 이 줄이
	// 앞 줄·다음 줄과 같은 글이면, 아래 판정은 모두 앞 줄과 같은 답이라 판정 없이 문단에 넣는다. 줄 글만 보는
	// 판정은 같은 글이라 같다. 주석의 닫는 줄(nextClose)은 앞 줄에서 없었으면 그 뒤에도 없다. 표 머리 판정
	// tableWidth(이 줄, 다음 줄)은 두 줄이 앞 줄의 (앞 줄, 이 줄)과 같은 글이라 앞 줄처럼 0이다.
	let plain = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (plain && line === lines[i - 1] && line === lines[i + 1]) {
			paragraph.push(line);
			continue;
		}
		plain = false;
		if (fence) {
			const closing = FENCE_CLOSE.exec(line);
			if (closing && closing[1][0] === fence.char && closing[1].length >= fence.len) fence = undefined;
			continue;
		}
		const opening = FENCE_OPEN.exec(line);
		if (opening && !(opening[1][0] === "`" && line.slice(opening[0].length).includes("`"))) {
			flush();
			fence = { char: opening[1][0], len: opening[1].length };
			continue;
		}
		const comment = COMMENT_OPEN.exec(line);
		if (comment && !line.slice(comment[0].length).includes("-->")) {
			const end = i + 1 < lines.length ? nextClose[i + 1] : -1;
			if (end >= 0) {
				flush();
				paragraph.push(lines[end].slice(lines[end].indexOf("-->") + 3));
				i = end;
				continue;
			}
		}
		if (line.trim() === "") {
			flush();
			continue;
		}
		const width = tableWidth(line, lines[i + 1]);
		if (width > 0) {
			flush();
			i = readTable(lines, i, width, items) - 1;
			continue;
		}
		const blockStart = BLOCK_START.test(line) || THEMATIC_BREAK.test(line);
		if (blockStart) flush();
		paragraph.push(line);
		if (HEADING.test(line)) flush();
		else plain = !blockStart;
	}
	flush();
	return items;
}

/** 보고를 판정용 산문 줄로 바꾼다(reportItems의 글: 표 행은 `| 칸 | 칸 |`). */
export function reportLines(text: unknown): string[] {
	return reportItems(text).map((item) => item.text);
}

/**
 * 정규화한 뒤에도 글자나 숫자가 남는 글인지. 보이지 않는 문자·빈 펜스·취소선·빈 태그·점자 공백·
 * 기호뿐인 메시지는 아니다. 배선(pi gateTurn, agy readTurn)이 마지막 보고 글을 고를 때 쓴다.
 */
export function hasNormalizedProse(text: unknown): boolean {
	if (typeof text !== "string") return false;
	// reportItems가 읽는 글(끝 256K자, NFC, 보이지 않는 문자 제거)에 글자·숫자가 없으면 판정 줄에도 없다: 정규화는
	// 글을 지우거나 공백·줄바꿈·`|`·`\`만 넣고, 자리표시의 숫자는 모두 원래 글자로 되돌린다. 다만 짝 잃은 서로게이트
	// 둘이 사이의 표시가 지워져 붙으면 글자가 될 수 있어(`\ud835**\udc00` → 𝐀) 서로게이트가 있으면 끝까지 읽는다.
	const visible = withoutInvisible(lastReportChars(text).normalize("NFC"));
	if (!LETTER_OR_DIGIT.test(visible) && !SURROGATE.test(visible)) return false;
	return reportLines(text).some((line) => LETTER_OR_DIGIT.test(line));
}

// ------------------------------------------------------------------ status line

const NOT_DONE_VALUE =
	"(?:미확인|미완료|미검증|unverified|not\\s+(?:yet\\s+)?(?:verified|done)|부분\\s*완료|partial(?:ly)?|진행\\s*중|in\\s+progress|실패|failed|blocked|차단|보류)";
const DONE_VALUE = "(?:완료|done|complete(?:d)?|finished)";
const NOT_DONE_EXACT = new RegExp(`^${NOT_DONE_VALUE}$`, "iu");
/** 줄 머리(제목·목록·체크박스 허용)의 `상태` 라벨과 값. 값 앞의 이모지·괄호는 건너뛴다. */
const STATUS_LINE = new RegExp(
	"^\\s*(?:#{1,6}\\s*)?(?:[-*+]\\s+|\\d+[.)]\\s+)?(?:\\[[ xX]\\]\\s*)?" +
		"(?:최종\\s*|작업\\s*|진행\\s*)?(?:상태|status)" +
		"(?:\\s*[:：=]|\\s+[—–-])\\s*[^\\p{L}\\p{N}\\n]{0,6}?" +
		`(${NOT_DONE_VALUE}|${DONE_VALUE})` +
		"(?=$|[^\\p{L}\\p{N}]|입니|이다|임|됨|이에|예요)",
	"iu",
);
const TABLE_STATUS_KEY = /^(?:최종\s*|작업\s*|진행\s*)?(?:상태|status)$/iu;
const TABLE_STATUS_VALUE = new RegExp(
	`^[^\\p{L}\\p{N}\\n]{0,6}?(${NOT_DONE_VALUE}|${DONE_VALUE})(?=$|[^\\p{L}\\p{N}]|입니|이다|임|됨|이에|예요)`,
	"iu",
);

function statusFromMatch(raw: string): ReportStatus {
	return NOT_DONE_EXACT.test(raw) ? "unverified" : "done";
}

/** 표 밖의 파이프 줄 가운데 표 행처럼 쓴 것: 파이프로 시작하거나 ` | `로 칸을 나눈 2칸 이상. */
function isPipeRow(item: ReportItem): boolean {
	return item.kind === "prose" && item.cells.length >= 2 && (item.leadingPipe || /\s\|\s/.test(item.text));
}

/** 2칸 키-값 행(`| 상태 | 완료 |`)의 상태. */
function keyValueStatus(cells: string[]): ReportStatus | undefined {
	if (cells.length !== 2 || !TABLE_STATUS_KEY.test(cells[0])) return undefined;
	const m = TABLE_STATUS_VALUE.exec(cells[1]);
	return m ? statusFromMatch(m[1]) : undefined;
}

/**
 * 상태 줄 가운데 마지막 것이 정한 상태: 산문의 줄 머리 상태 줄, 표 밖의 2칸 파이프 줄, 머리가 2칸인
 * 표의 머리·행. 머리가 3칸 이상인 표의 행(칸이 모자란 행 포함)은 데이터라 상태가 아니다.
 * `items`가 없으면 `lines`를 산문으로 읽는다(시험용).
 */
export function explicitStatus(lines: string[], items?: ReportItem[]): ReportStatus | undefined {
	const list = items ?? lines.flatMap((line) => proseItems(line));
	let status: ReportStatus | undefined;
	let prev: ReportItem | undefined;
	for (const item of list) {
		// 바로 앞과 같은 항목(proseItems가 같은 줄에 다시 쓴 객체)은 같은 답이라 상태를 바꾸지 않는다.
		if (item === prev) continue;
		prev = item;
		let found: ReportStatus | undefined;
		if (item.kind === "prose") {
			const m = STATUS_LINE.exec(item.text);
			found = m ? statusFromMatch(m[1]) : isPipeRow(item) ? keyValueStatus(item.cells) : undefined;
		} else if (item.width === 2) {
			found = keyValueStatus(item.cells);
		}
		if (found) status = found;
	}
	return status;
}

// ------------------------------------------------------------- implicit claim

/** 일부 단계만 끝낸 진행 보고(`2/6단계 끝`, `1단계 완료`)는 지우고, 모든 단계를 끝냈으면 `완료.`로 바꾼다. */
function withoutStepProgress(line: string): string {
	return line
		.replace(/(?<!\d)(\d{1,6})\s*\/\s*(\d{1,6})\s*단계\s*(?:완료|끝)/g, (_m, done: string, total: string) => (done === total ? " 완료. " : " "))
		.replace(/(?<!\d)\d{1,6}\s*단계\s*(?:완료|끝)/g, " ");
}

const KO_DONE_CLAIMS: RegExp[] = [
	/(?<!미)완료(?=했|하였|됐|되었|됨|함|하고[\s,]|입니|이다|예요|에요|\s*[.!。]|\s*$|\s*[)）\]|:：,—–]|\s+-\s|\s*\()/gu,
	/마쳤|마침(?=\s*[.!:]|\s*$)/gu,
	/끝(?:냈|났)/gu,
	/해결(?:했|됐|되었|됨|함)/gu,
	/고쳤/gu,
	/정상\s*(?:동작|작동|표시|출력)(?:합니다|했|함|됩니다|됐|됨|확인)/gu,
];
const EN_DONE_CLAIMS: RegExp[] = [
	/\b(?:completed|finished|fixed|resolved)\b(?!\s+at\b)/giu,
	/\b(?:is|are|all|now|been)\s+(?:done|complete)\b/giu,
	/^\s*(?:[-*+]\s+)?done\s*[:.!]/giu,
];
/**
 * 회고 절(retro 스킬의 `문제:`·`왜 놓쳤나:`·`다음엔:` 줄)은 지난 실수를 설명하는 자기비판이라
 * 완료 주장·검사 탓 판정에서 뺀다. 사용자 확인 넘김은 그대로 본다.
 */
const RETRO_LINE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:문제|왜\s*놓쳤나|다음엔|다음에는)\s*[:：]/u;
/** 주장 바로 뒤에 오면 주장이 아닌 말: 물음(~는지), 부정(~고 할 수 없다, ~지 않았다). */
const NEGATED_TAIL =
	/^(?:했|하였|됐|되었|냈|났)?\s*(?:는지|는가|을까|나요)|^[^.!?。\n]{0,15}?(?:고\s*(?:할|볼|말할)\s*수\s*없|고\s*보기\s*어렵|지\s*(?:않|못)|은\s*아니|는\s*아니|건\s*아니)/u;
const NEGATED_HEAD = /\b(?:not|never|n[’']t|yet\s+to\s+be)\s+(?:yet\s+)?(?:been\s+)?$/iu;

function hasClaimIn(line: string): boolean {
	for (const re of KO_DONE_CLAIMS) {
		const claimed = someMatch(re, line, (m) => {
			const end = m.index + m[0].length;
			return !NEGATED_TAIL.test(line.slice(end, end + 24));
		});
		if (claimed) return true;
	}
	for (const re of EN_DONE_CLAIMS) {
		const claimed = someMatch(re, line, (m) => {
			const start = m.index;
			return !NEGATED_HEAD.test(line.slice(Math.max(0, start - 24), start));
		});
		if (claimed) return true;
	}
	return false;
}

/** 본문(상태 줄 밖)이 완료를 주장하면 true. */
function hasImplicitDoneClaim(lines: string[]): boolean {
	return someLine(lines, (line) => !RETRO_LINE.test(line) && hasClaimIn(withoutStepProgress(line)));
}

// ------------------------------------------------------------- user check

const DECISION_LINE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:결정\s*요청|decision\s+request)\s*[:：]/iu;
/** 사용자에게 넘기는 어미: 명령·부탁·필요·의무. 에이전트가 직접 한 확인("확인했습니다")은 걸리지 않는다. */
const HANDOFF_ENDING =
	"(?:하세요|하시고|하시면|하십시오|하셔야|해\\s*(?:주세요|주십시오|주시고|주시면|주시기|보세요|보시고|보시면|보십시오|봐\\s*주세요)|해야|이?\\s*필요|바랍니다|부탁|봐\\s*주세요|보세요|보시고|보시면)";
const USER_CHECK_PATTERNS: RegExp[] = [
	new RegExp(`직접\\s*(?:확인|검증|테스트|실행|열어\\s*보|봐)\\s*${HANDOFF_ENDING}`, "u"),
	/(?:사용자|고객|운영자)(?:가|께서|분이|님이)?\s*(?:직접\s*)?(?:확인|검증|테스트)/u,
	/확인(?:이|은|을|도)?\s*필요(?!\s*(?:없|하지\s*않))/u,
	/확인(?:해|하)야\s*(?:합니다|한다|함|할|해요)/u,
	/확인(?:해|하여)\s*(?:주세요|주십시오|주시기|주시면|주실|봐\s*주세요|보세요|보시기|보십시오|보시면)/u,
	/확인\s*(?:바랍니다|부탁)/u,
	new RegExp(
		`(?:되는지|뜨는지|보이는지|나오는지|표시되는지|동작하는지|작동하는지|맞는지|됐는지|되었는지|출력되는지|실행되는지|열리는지)\\s*(?:를|도)?\\s*(?:꼭\\s*|직접\\s*|한\\s*번\\s*)?(?:확인|검증|테스트)?\\s*${HANDOFF_ENDING}`,
		"u",
	),
	/(?:캡처|확인|검증|재현|관찰|테스트|실행)(?:하지|해\s*보지)\s*(?:못|않았)/u,
	/(?:캡처|확인|검증|재현|관찰)(?:를|을|은|는|가|이)?\s*(?:못\s*(?:했|함|하)|할\s*수\s*(?:없|가\s*없)|불가)/u,
	/(?:캡처|확인|검증|관찰)(?:를|을|은|는|가|이)?\s*안\s*(?:됐|되|했|함)/u,
	/미검증/u,
	/\b(?:please\s+)?(?:verify|check|confirm|test)\s+(?:it\s+|this\s+|that\s+)?(?:yourself|manually|on\s+your\s+(?:side|end|machine))\b/iu,
	/\bplease\s+(?:verify|check|confirm)\b/iu,
	/\b(?:could|can|did)\s*(?:not|n[’']t)\s+(?:capture|verify|reproduce|confirm|check|test|observe)\b/iu,
	/\bunable\s+to\s+(?:capture|verify|reproduce|confirm|check|test|observe)\b/iu,
	/\b(?:needs?|requires?)\s+(?:manual\s+)?(?:verification|confirmation|checking|testing)\b/iu,
	/\bmanual(?:ly)?\s+(?:verification|check|verify|confirm|testing)\b/iu,
	/\bnot\s+(?:yet\s+)?(?:captured|reproduced|tested|confirmed)\b/iu,
];

// 정직한 마무리 문장. 거리로 부정을 찾지 않고(`No errors, but please verify manually`가 통과해 버린다), 절 전체가
// 닫힌 목록의 완전한 형태와 일치할 때만 넘김이 아니라고 본다. 절은 `. ! ? ;`로 끊고, 쉼표·접속어(`but`, `지만`,
// `며`, `단`, `except`)가 붙으면 전체 일치가 깨져 그대로 넘김·미확인으로 읽는다.
const KO_NONE = "(?:없습니다|없음|없어요|없네요|없다)";
const KO_PERSON = "(?:사용자|고객|운영자)(?:가|께서)?";
const HONEST_FORMS: string[] = [
	// 확인이 필요한 항목은 없습니다 / 사용자가 직접 확인할 것은 없습니다 / 별도로 사용자가 확인해야 할 일은 없습니다
	`(?:(?:별도로|추가로|따로|현재) )?(?:${KO_PERSON} )?(?:직접 )?확인(?:이 필요한|해야 할|할|하실) (?:항목|부분|것|사항|내용|일)(?:은|이|도|는)? (?:더 |전혀 |따로 )?${KO_NONE}`,
	// 사용자 확인 필요 항목: 없음 / 사용자 직접 확인 사항: 없음
	`${KO_PERSON} (?:직접 )?확인(?: 필요)?(?: (?:항목|사항|내용))? ?[:：] ?(?:${KO_NONE}|해당 없음|0건|0개)`,
	// 사용자 확인 불필요 / 사용자 확인이 필요치 않습니다
	`${KO_PERSON} (?:직접 )?확인(?:은|이|도)? (?:불필요|필요 없(?:음|습니다|어요)|필요하지 않(?:습니다|아요)|필요치 않(?:습니다|아요))`,
	// 확인 필요 없음 / 사용자가 직접 확인할 필요는 없습니다
	"확인 (?:필요 )?없(?:음|습니다)",
	`${KO_PERSON} (?:직접 )?확인(?:할|하실) 필요(?:는|가)? (?:전혀 )?없(?:습니다|음)`,
	// No items need manual verification / There is nothing that needs user checking
	"(?:no|there (?:is|are) no|there(?:'s| is) nothing) (?:(?:items?|things?|steps?) )?(?:that |which )?(?:need|needs|require|requires) (?:(?:manual|user) )?(?:verification|checking|confirmation|testing)",
	// no manual check needed / nothing manual to verify
	"(?:no|nothing) (?:manual|user) (?:check|checking|verification|confirmation|testing)(?: (?:is |was )?(?:needed|required|necessary))?",
	// There is no need to verify manually / nothing to verify
	"(?:there is )?no need (?:for you )?to (?:verify|check|confirm|test)(?: (?:it|this|that|anything))?(?: (?:manually|yourself|on your own))?",
	"nothing (?:left )?to (?:verify|check|confirm|test)",
	// Manual verification: none / Unverified: none
	"(?:manual (?:verification|check|checking|testing)|user (?:check|verification|confirmation)|unverified(?: items?)?|items? to verify) ?: ?(?:none|nothing|n/a)",
	// Nothing is unverified / No unverified items remain
	"nothing (?:is |remains )?unverified",
	"(?:there (?:are|is) )?no unverified (?:items?|claims?)(?: (?:remain|remains|are left|is left))?",
	"there is nothing unverified",
	"no items? (?:are |is |remain |remains )?unverified",
];
const HONEST_CLAUSE = new RegExp(`^(?:[-*+•] )?(?:${HONEST_FORMS.join("|")})$`, "iu");
const CLAUSE_END = /[.!?;。！？；]+/u;

/** 정직한 마무리 절(절 전체가 HONEST_FORMS 하나와 일치)을 뺀 줄. 그런 절이 없으면 줄을 그대로 돌려준다. */
function withoutHonestClauses(line: string): string {
	const clauses = line.split(CLAUSE_END);
	if (clauses.length === 0) return line;
	const kept = clauses.filter((clause) => !HONEST_CLAUSE.test(clause.trim()));
	return kept.length === clauses.length ? line : kept.join(". ");
}

/** 사용자에게 확인을 넘기거나 캡처·재현을 못 했다고 쓴 줄이 있으면 true(`결정 요청:` 줄 제외). 정직한 마무리 절은 보지 않는다. */
function hasUserCheckHandoff(lines: string[]): boolean {
	return someLine(lines, (line) => {
		if (DECISION_LINE.test(line)) return false;
		const rest = withoutHonestClauses(line);
		return USER_CHECK_PATTERNS.some((re) => re.test(rest));
	});
}

const UNVERIFIED_MARKER =
	/미확인(?!\s*(?:항목|사항|주장|행)?\s*(?:은|는|이|가|[:：])?\s*(?:없|0\s*(?:건|개)|none))|\bunverified\b|\bnot\s+(?:yet\s+)?verified\b/iu;

// ------------------------------------------------------------- ledger rows

const REAL_TOKEN = /실경로|real[\s-]?path/giu;
const REAL_NEGATED_TAIL =
	/^\s*[:：]?\s*(?:은|는|에서|로|으로)?\s*(?:미확인|미검증|확인\s*(?:못|안)|안\s*함|못\s*함|못\s*했|없음|없이|불가|아님|x(?![a-z])|✗|×|❌|n\/a|\?)/iu;
const REAL_NEGATED_HEAD = /(?:\b(?:no|not|without|non)[\s-]+|비|미)$/iu;
const PROXY_CLASS: RegExp[] = [
	/(?:확인\s*)?경로\s*[:：=]\s*(?:프록시|proxy)/giu,
	/[[(（]\s*(?:프록시|proxy)(?:만|\s*only)?\s*[\])）]/giu,
	/(?:프록시|proxy)\s*(?:로|으로)?\s*만(?![들드든나])/giu,
	/(?:프록시|proxy)\s*(?:로|으로)?\s*(?:검증|확인)/giu,
	/[:：→]\s*(?:프록시|proxy)\s*(?=$|[([（—–,.;])/giu,
	/\bproxy[\s-]only\b|\bonly\s+(?:by|via|through)\s+(?:a\s+)?proxy\b|\bverified\s+(?:by|via|through)\s+(?:a\s+)?proxy\b/giu,
];
const PROXY_NEGATED_TAIL = /^\s*(?:은|는|을|를)?\s*(?:없|안\s*했|하지\s*않|아님|아니)/u;

interface RowFacts {
	real: number;
	realNegated: number;
	proxy: number;
}

function realFacts(text: string): { real: number; realNegated: number } {
	let real = 0;
	let realNegated = 0;
	someMatch(REAL_TOKEN, text, (m) => {
		const start = m.index;
		const end = start + m[0].length;
		if (REAL_NEGATED_TAIL.test(text.slice(end, end + 16)) || REAL_NEGATED_HEAD.test(text.slice(Math.max(0, start - 12), start))) realNegated++;
		else real++;
		return false;
	});
	return { real, realNegated };
}

function proxyCount(text: string): number {
	let n = 0;
	for (const re of PROXY_CLASS) {
		someMatch(re, text, (m) => {
			const end = m.index + m[0].length;
			if (!PROXY_NEGATED_TAIL.test(text.slice(end, end + 12))) n++;
			return false;
		});
	}
	return n;
}

/** 확인 경로 칸: 낱말 하나(뒤에 괄호·구분 기호·확인 표시·부정만 허용). "프록시 설정" 같은 주장 칸은 아니다. */
const CELL_END = "(?=\\s*(?:$|[(\\[（—–:：,.;/✅✔☑✓-]))";
const CELL_REAL_NEGATED = /^(?:실경로|real[\s-]?path)\s*[:：]?\s*(?:미확인|미검증|확인\s*(?:못|안)|안\s*함|못\s*함|못\s*했|없음|불가|아님|x(?![a-z])|✗|×|❌|n\/a|\?)/iu;
const CELL_REAL = new RegExp(`^(?:실경로|real[\\s-]?path)${CELL_END}`, "iu");
const CELL_PROXY = new RegExp(
	`^(?:프록시(?:\\s*(?:테스트|검증|확인|실행|출력))?(?:만|로만|으로만)?|proxy(?:[\\s-]+(?:only|tests?|checks?|runs?|outputs?))?)${CELL_END}`,
	"iu",
);
/** 확인 경로 칸 첫 토막 안의 확인 부정(`실경로 (확인 못 함)`). "오류 없음" 같은 근거 말은 넣지 않는다. */
const PATH_CELL_NEGATION =
	/미확인|미검증|확인\s*(?:못|안)|못\s*(?:함|했)|안\s*함|불가|아님|\bunverified\b|\bnot\s+(?:yet\s+)?(?:verified|checked|confirmed|captured)\b|❌|✗|×/iu;

function classifyCell(cell: string): "real-negated" | "proxy" | "real" | undefined {
	const head = cell.trim().replace(/^[^\p{L}\p{N}]+/u, "");
	if (CELL_REAL_NEGATED.test(head)) return "real-negated";
	if (CELL_PROXY.test(head)) return "proxy";
	if (CELL_REAL.test(head)) return "real";
	return undefined;
}

/**
 * 확인 경로 열 칸의 판정(fail-closed). 첫 토막(`<br>` 앞)이 `실경로`로 시작하고, 부정이 없고, 칸 어디에도
 * 프록시 낱말이 없을 때만 실경로다. 실경로 부정은 부정, 그 밖(빈 칸·프록시·`단위 테스트`·`agy -p`)은
 * 모두 실경로가 아니다.
 */
function pathCellVerdict(cell: string): "real" | "negated" | "other" {
	const first = (cell.split("\n").find((part) => part.trim() !== "") ?? "").trim().replace(/^[^\p{L}\p{N}]+/u, "");
	if (CELL_REAL_NEGATED.test(first)) return "negated";
	if (!CELL_REAL.test(first) || PROXY_WORD.test(cell)) return "other";
	return PATH_CELL_NEGATION.test(first) ? "negated" : "real";
}

const NO_FACTS: RowFacts = { real: 0, realNegated: 0, proxy: 0 };

/**
 * 한 항목의 확인 경로 사실.
 * - 확인 경로 열이 있는 표의 행: 그 칸만 본다(pathCellVerdict). 다른 칸이나 줄 전체로 넘어가지 않는다.
 * - 확인 경로 열이 없는 표의 행과 표 밖 파이프 줄: 모든 칸을 보되 프록시·실경로 부정이 실경로를 이긴다.
 *   분류되는 칸이 없으면 줄 전체를 센다.
 * - 산문 줄: 줄 전체를 센다. 표 머리는 사실이 아니다.
 */
function rowFacts(item: ReportItem): RowFacts {
	if (item.kind === "header") return NO_FACTS;
	if (item.kind === "row" && item.pathCol >= 0) {
		const verdict = pathCellVerdict(item.cells[item.pathCol] ?? "");
		if (verdict === "real") return { real: 1, realNegated: 0, proxy: 0 };
		if (verdict === "negated") return { real: 0, realNegated: 1, proxy: 0 };
		return { real: 0, realNegated: 0, proxy: 1 };
	}
	if (item.kind === "row" || isPipeRow(item)) {
		let hasReal = false;
		let hasNegated = false;
		let hasProxy = false;
		for (const cell of item.cells) {
			const hit = classifyCell(cell);
			if (hit === "real-negated") hasNegated = true;
			else if (hit === "proxy") hasProxy = true;
			else if (hit === "real") hasReal = true;
		}
		if (hasNegated || hasProxy) return { real: 0, realNegated: hasNegated ? 1 : 0, proxy: hasProxy ? 1 : 0 };
		if (hasReal) return { real: 1, realNegated: 0, proxy: 0 };
	}
	const facts = realFacts(item.text);
	return { ...facts, proxy: proxyCount(item.text) };
}

// ------------------------------------------------------------- check rewrite

const FAILURE_WORD = /실패|오류|에러|깨졌|MODULE_NOT_FOUND|ENOENT|EACCES|exit\s*(?:code|status)?\s*[1-9]|non-?zero|\bfail(?:ed|ure|s|ing)?\b|\berror\b/iu;
/** 검사·환경 쪽 원인으로 돌릴 때 쓰는 말. 제품 원인 진단도 걸릴 수 있어 처방은 증거 줄 하나다. */
const CHECK_SUBJECT =
	"(?:테스트|검증|검사|스크립트|하네스|래퍼|따옴표|이스케이프|인용\\s*부호|환경\\s*차이|argv|quot(?:e|es|ing)|escap(?:e|es|ing)|harness|wrapper|test\\s+(?:script|setup|harness)|spawnSync|execSync)";
/** 같은 문장 안의 한 글자: 문장 끝(마침표·물음표 뒤 공백이나 줄 끝)은 넘지 않고, `install.mjs`의 점은 넘는다. */
const SAME_SENTENCE = "(?:(?![.。!?](?:\\s|$))[^\\n])";
const BLAMED_CHECK: RegExp[] = [
	new RegExp(`${CHECK_SUBJECT}${SAME_SENTENCE}{0,40}?(?:탓|때문|문제(?:였|이었|라|로)|잘못(?:이었|된|돼|됐))`, "iu"),
	new RegExp(`원인(?:은|이)\\s*${SAME_SENTENCE}{0,40}?${CHECK_SUBJECT}`, "iu"),
	new RegExp(`\\b(?:due\\s+to|because\\s+of|caused\\s+by)\\s+${SAME_SENTENCE}{0,40}?${CHECK_SUBJECT}`, "iu"),
	/flaky|불안정|일시적/iu,
];
const FAILURE_CAUSE_EVIDENCE = /실패\s*원인\s*근거\s*[:：]\s*\S.{3,}|failure[\s-]cause\s+evidence\s*:\s*\S.{3,}/iu;

/**
 * 산문 줄에서 실패를 검사·환경(스크립트·argv·따옴표·하네스·flaky) 탓으로 돌린 줄이 있으면 true.
 * `texts` 가운데 최종 답과 같은 값은 이미 나눈 `finalLines`를 쓴다(reportLines는 입력만 보는 함수다).
 */
function blamesCheckForFailure(texts: unknown[], finalText: unknown, finalLines: string[]): boolean {
	const seen = new Set<string>();
	const blames = (line: string): boolean => !RETRO_LINE.test(line) && FAILURE_WORD.test(line) && BLAMED_CHECK.some((re) => re.test(line));
	for (const text of texts) {
		if (someLine(text === finalText ? finalLines : reportLines(text), blames, seen)) return true;
	}
	return false;
}

// ------------------------------------------------------------- verdict

/** 최종 보고 한 건을 판정한다. reasons가 비어 있으면 통과. */
export function checkCompletionReport(input: GateInput): GateVerdict {
	const items = reportItems(input.finalText);
	const lines = items.map((item) => item.text);
	const status = explicitStatus(lines, items);
	if (status === "unverified") return { status, claimsDone: false, reasons: [] };
	const claimsDone = status === "done" || hasImplicitDoneClaim(lines);
	if (!claimsDone) return { status, claimsDone, reasons: [] };

	const reasons: GateReason[] = [];
	if (hasUserCheckHandoff(lines)) reasons.push("user-check");

	let ledger = false;
	let proxyOnly = false;
	let negatedRow = false;
	const seenProse = new Set<string>();
	for (const item of items) {
		// 표 행·파이프 줄이 아닌 산문 항목의 사실은 글(item.text)만으로 정해지고 아래 세 값은 OR로만 모은다:
		// 같은 글의 산문 항목은 처음 것만 세도 답이 같다.
		if (item.kind === "prose" && !isPipeRow(item)) {
			if (seenProse.has(item.text)) continue;
			seenProse.add(item.text);
		}
		const facts = rowFacts(item);
		if (facts.real + facts.realNegated + facts.proxy > 0) ledger = true;
		if (facts.proxy > 0 && facts.real === 0) proxyOnly = true;
		if (facts.realNegated > 0 && facts.real === 0) negatedRow = true;
	}
	if (negatedRow || (status === "done" && someLine(lines, (line) => UNVERIFIED_MARKER.test(withoutHonestClauses(line))))) reasons.push("unverified-item");
	if (proxyOnly) reasons.push("proxy-only");
	if (input.didWork !== false) {
		if (status === undefined) reasons.push("no-status");
		if (!ledger) reasons.push("no-ledger");
	}
	const turnTexts = Array.isArray(input.turnTexts) ? input.turnTexts : [input.finalText];
	if (blamesCheckForFailure(turnTexts, input.finalText, lines) && !someLine(lines, (line) => FAILURE_CAUSE_EVIDENCE.test(line))) reasons.push("check-rewrite");
	return { status, claimsDone, reasons };
}

const REASON_TEXT: Record<GateReason, string> = {
	"user-check": "There are items handed off to the user to check (direct verification, needs checking, or could not capture/reproduce)",
	"unverified-item":
		"There is an unverified item or a row whose real path was not checked. If 'Unverified' appears only in a verbatim quote of another agent or tool output and you verified that item on the real path, keep the status and move only the quote into a fenced code block outside the table. For anything not verified on the real path, do not fence it even if quoted; change the status to 'Unverified'",
	"proxy-only": "There is a claim verified only through a proxy path",
	"no-status": "The report has no 'Status: Done|Unverified|In progress' line",
	"no-ledger": "There is no per-claim verification table ('Real path'/'Proxy')",
	"check-rewrite": "This turn blamed a failure on checks or environment (script, argv, quotes, harness) without a 'Failure cause evidence:' line",
};

/** 사유 목록을 Stop 훅 reason 한 건으로. 사유가 없으면 undefined. */
export function completionGateFollowup(reasons: GateReason[]): string | undefined {
	if (reasons.length === 0) return undefined;
	return [
		`${COMPLETION_GATE_MARKER} Your final report claimed completion without meeting the completion criteria:`,
		...reasons.map((r) => `- ${REASON_TEXT[r]}.`),
		"A real path is the exact path the user actually uses (the TUI screen the user sees, the real installed build, the exact command the user runs); agy -p, unit tests, and ad-hoc spawn scripts are proxies.",
		"Action: verify on the real path now if possible, or rewrite the report with 'Status: Unverified (Remaining: <what and where>)'. Include a '| Claim | Verification path | Evidence |' row for each claim. For any failure attributed to checks, show evidence in a 'Failure cause evidence: <cause> — <evidence>' line, or investigate it again as a product bug if you have no evidence.",
	].join("\n");
}
