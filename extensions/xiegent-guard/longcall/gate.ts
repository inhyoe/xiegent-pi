/**
 * Longcall gate — 순수 로직. 리드(depth 0)의 포그라운드 폴링만 찾는다:
 * sleep 합계 60초 이상(루프 반복 횟수를 곱한다), while/until 루프 안 sleep,
 * gh run watch, gh pr checks --watch, watch 명령. 원소가 `&`로 분리됐거나
 * setsid로 떼어냈으면 세지 않는다. 명령어 단어만 공유 파서로 본다: 따옴표·인자
 * 속 데이터는 명령이 아니다.
 * No pi imports: node tests import this file directly.
 */

import {
	closeBacktick,
	findHeredocRanges,
	findSubstitutions,
	matchCloseParen,
	parseBash,
	splitSegments,
} from "../../shared/bash-parse.ts";
import type { BashWord } from "../../shared/bash-parse.ts";
import { baseName, commandIndex, expandEnvSplitWords, scanCommandWords, SHELLS } from "../../shared/bash-analyze.ts";

/** 차단 사유 태그. */
const LONGCALL_TAG = "[longcall-gate]";

/** 리드 폴링 sleep 상한(초): 포그라운드 sleep 합계가 이 값 이상이면 폴링으로 본다. */
const LEAD_POLL_SLEEP = 60;

/**
 * 한 계층의 폴링 증거. sleepSeconds는 포그라운드 sleep 명령어의 기간 합계고,
 * hasSleep은 기간과 무관하게 sleep 명령어가 있었는지다.
 */
interface PollScan {
	sleepSeconds: number;
	hasSleep: boolean;
	loopSleep: boolean;
	watchPoll: boolean;
	/** 포그라운드 for 루프 본문 sleep의 기간 합(반복 횟수 곱하기 전). */
	forSleep: number;
	/** 포그라운드 for 루프 중 목록이 리터럴이 아니어서 횟수를 모르는 것. */
	forUnbounded: boolean;
}

const EMPTY_POLL_SCAN: PollScan = {
	sleepSeconds: 0,
	hasSleep: false,
	loopSleep: false,
	watchPoll: false,
	forSleep: 0,
	forUnbounded: false,
};

/** `gh` 인자에 run watch가 있거나, pr checks에 --watch(값이 false가 아닌)가 있으면 참. */
function ghPolls(args: BashWord[]): boolean {
	const texts = args.map((w) => w.text);
	for (let i = 0; i + 1 < texts.length; i++) {
		if (texts[i] === "run" && texts[i + 1] === "watch") return true;
	}
	let prChecks = false;
	for (let i = 0; i + 1 < texts.length; i++) {
		if (texts[i] === "pr" && texts[i + 1] === "checks") prChecks = true;
	}
	if (!prChecks) return false;
	for (const t of texts) {
		if (t === "--watch") return true;
		if (t.startsWith("--watch=") && t.slice("--watch=".length) !== "false") return true;
	}
	return false;
}

/** PowerShell 블록의 시작(`if ($?) {`, `else {`, `try {`): 본문을 이어진 명령으로 한 번 읽는다. */
const PS_BLOCK_RE = /(\)|\b(?:else|try|finally|catch))\s*\{/gi;
/** 백그라운드 작업의 이름, 그리고 문장과 블록의 경계. */
const PS_JOB_RE = /\bstart-(?:thread)?job\b|[;{}\n]/gi;

/** PowerShell 글의 데이터: 주석, here-string, 따옴표 문자열, 백틱 이스케이프. 닫히지 않은 것은 글 끝까지다. */
const PS_DATA_RE = /<#[\s\S]*?(?:#>|$)|(?<![^\s;(){}|&,])#[^\n]*|@(['"])[ \t]*\r?\n[\s\S]*?(?:\r?\n\1@|$)|'(?:[^']|'')*(?:'|$)|"(?:[^"`]|`[\s\S]|"")*(?:"|$)|`\r?\n|`[\s\S]?/g;

/** 백그라운드에서 도는 블록(`Start-Job { ... }`)을 뺀 글. 앞에서 뒤로 한 번만 읽는다. 문자열의 중괄호는 미리 지워져 있다. */
function withoutJobs(text: string): string {
	let out = "";
	let from = 0;
	let job = -1;
	let depth = 0;
	for (const { 0: mark, index } of text.matchAll(PS_JOB_RE)) {
		if (depth > 0) {
			depth += mark === "{" ? 1 : mark === "}" ? -1 : 0;
			if (depth === 0) from = index + 1;
		} else if (mark.length > 1) {
			if (job < 0) job = index;
		} else {
			if (mark === "{" && job >= 0) {
				out += text.slice(from, job);
				depth = 1;
			}
			job = -1;
		}
	}
	return depth > 0 ? out : out + text.slice(from);
}

/**
 * PowerShell 글을 이 판정에 필요한 만큼만 bash처럼 읽는다. 주석·here-string, 문장 첫머리의 문자열(`'watch' = 1`: 값이지 명령이 아니다),
 * 해시테이블 키, 백그라운드 작업의 본문은 명령이 아니다. 놓친 대기는 기다리게 할 뿐이므로 애매하면 세지 않는다.
 */
function powershellAsBash(code: string): string {
	const text = code
		.replace(PS_DATA_RE, (data, _quote, at: number) => {
			if (data.startsWith("<#") || data.startsWith("#")) return " ";
			if (data.startsWith("`")) return /\n/.test(data) ? " " : "";
			if (data.startsWith("@")) return "''";
			let before = at - 1;
			while (before >= 0 && (code[before] === " " || code[before] === "\t")) before--;
			if (before < 0 || /[;{(\n]/.test(code[before])) return "_";
			// 문자열에 적힌 `Start-Job {`은 작업이 아니다. `"$(if ($a) { ... })"`의 중괄호는 코드지만 작업의 끝을 셀 때는 빠져야 하므로 그동안 다른 글자로 둔다.
			const runs = data.startsWith('"') && data.includes("$(");
			return (data.startsWith("'") ? data.replace(/(?<=[^])''(?=[^])/g, "") : data.replace(/`[\s\S]?|(?<=[^])""(?=[^])/g, ""))
				.replace(/[{}]|-(?=(?:thread)?job\b)/gi, (c) => (!runs || c === "-" ? "_" : c === "{" ? "\uE000" : "\uE001"));
		})
		.replace(/(^|[;{(\n\uE000])([ \t]*)(?:watch(?![ \t]+[-\w"'$])|sleep(?=[ \t]*[={]))/gi, "$1$2_");
	return withoutJobs(text).replace(/\uE000/g, "{").replace(/\uE001/g, "}").replace(PS_BLOCK_RE, "$1; ");
}

/** sleep 명령어의 기간 합계(GNU처럼 인자를 합산). 무한대 표기는 Infinity. */
function sleepArgsSeconds(args: BashWord[]): number {
	let total = 0;
	for (const a of args) {
		if (!a.quoted && a.text.startsWith("-") && a.text !== "-") continue;
		if (INFINITY_WORDS.has(a.text)) return Infinity;
		const secs = parseDuration(a.text.replace(QUOTE_CHARS_RE, ""));
		if (secs !== undefined) total += secs;
	}
	// PowerShell의 `sleep -Milliseconds 500`(`-m`, `-ms`)
	return args.some((a) => /^-m(?:s|i[a-z]*)?$/i.test(a.text)) ? total / 1000 : total;
}

/**
 * 한 세그먼트의 명령어 단어를 본다. wrapper 접두(timeout N, env, nice -n N,
 * command, time, stdbuf …)는 commandIndex가 건너뛰고, eval은 그 뒤 단어를,
 * 셸의 -c는 그 다음 단어를 같은 규칙으로 재귀 검사한다. 인자(echo/grep/
 * printf/npm 등)는 데이터라 보지 않는다. 다만 명령 치환(`$(...)`·백틱)은
 * 자리와 관계없이 실행되므로(인자·큰따옴표 안 포함) 같은 규칙으로 재귀 검사한다.
 * 작은따옴표 안 텍스트는 리터럴 데이터라 파서가 치환으로 주지 않는다.
 */
function classifySegment(text: string, depth: number): PollScan {
	let parsed: ReturnType<typeof parseBash>;
	try {
		parsed = parseBash(text);
	} catch {
		return EMPTY_POLL_SCAN;
	}
	if (parsed.length === 0) return EMPTY_POLL_SCAN;
	const scan = classifyWords(parsed[0].words.filter((w) => w.text.trim() !== ""), depth);
	for (const sub of parsed[0].substitutions) {
		if (sub.trim() === "") continue;
		addScan(scan, scanPolling(sub, depth + 1));
	}
	return scan;
}

/** 두 스캔을 하나로 합친다(제자리). */
function addScan(into: PollScan, s: PollScan): void {
	into.sleepSeconds += s.sleepSeconds;
	into.hasSleep = into.hasSleep || s.hasSleep;
	into.watchPoll = into.watchPoll || s.watchPoll;
	into.loopSleep = into.loopSleep || s.loopSleep;
	into.forSleep += s.forSleep;
	into.forUnbounded = into.forUnbounded || s.forUnbounded;
}

/** 한 세그먼트의 단어 목록만 보고 명령어 단어를 판정한다. */
function classifyWords(words: BashWord[], depth: number): PollScan {
	if (words.length === 0) return { ...EMPTY_POLL_SCAN };
	const scan = scanCommandWords(words);
	if (scan.evalIndex >= 0) {
		const code = words
			.slice(scan.evalIndex + 1)
			.map((w) => w.text)
			.join(" ");
		return scanPolling(code, depth + 1);
	}
	const index = scan.index;
	if (index >= words.length) return { ...EMPTY_POLL_SCAN };
	const cmd = baseName(words[index].text);
	const args = words.slice(index + 1);
	if (SHELLS.has(cmd)) {
		for (let i = 0; i < args.length; i++) {
			if (!/^-[A-Za-z]*c$/.test(args[i].text)) continue;
			const code = args[i + 1];
			if (code === undefined) return { ...EMPTY_POLL_SCAN };
			return scanPolling(code.text, depth + 1);
		}
		return { ...EMPTY_POLL_SCAN };
	}
	// `pwsh -Command '...'` waits like the powershell tool with the same text.
	if (/^(?:pwsh|powershell)$/i.test(cmd)) {
		const at = args.findIndex((a) => /^-c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?$/i.test(a.text));
		return at === -1 ? { ...EMPTY_POLL_SCAN } : scanPolling(powershellAsBash(args.slice(at + 1).map((a) => a.text).join(" ")), depth + 1);
	}
	if (cmd === "sleep") {
		return { ...EMPTY_POLL_SCAN, sleepSeconds: sleepArgsSeconds(args), hasSleep: true };
	}
	if (cmd === "watch") return { ...EMPTY_POLL_SCAN, watchPoll: true };
	if (cmd === "gh") return { ...EMPTY_POLL_SCAN, watchPoll: ghPolls(args) };
	return { ...EMPTY_POLL_SCAN };
}

/** 루프 머리 단어(키워드·wrapper 접두를 건너뛴 뒤): for/while/until 중 하나, 모르면 빈 문자열. */
function loopHead(segs: string[], l: LoopRange): string {
	let words: BashWord[];
	try {
		words = (parseBash(segs[l.start])[0]?.words ?? []).filter((w) => !w.quoted && w.text.trim() !== "");
	} catch {
		return "";
	}
	let i = 0;
	while (i < words.length && LOOP_LEAD_KEYWORDS.has(words[i].text)) i++;
	if (i >= words.length) return "";
	const head = baseName(words[i].text);
	return head === "for" || head === "while" || head === "until" ? head : "";
}

/** while/until 루프의 세그먼트 범위(중첩은 스택으로 맞춘다). */
function whileUntilRanges(segs: string[]): LoopRange[] {
	return scanLoops(segs).filter((l) => {
		const head = loopHead(segs, l);
		return head === "while" || head === "until";
	});
}

/**
 * 한 명령 계층의 폴링 증거. 포그라운드 원소만 본다: 자기 원소가 `&`로
 * 끝나거나 `( ... ) &`·`{ ...; } &` 안에 있거나 setsid로 떨어져 있으면
 * 보지 않는다(`sleep 5; true &`의 앞 원소는 포그라운드다). 절대 던지지 않는다.
 */
function scanPolling(command: string, depth: number): PollScan {
	if (depth > 10) return EMPTY_POLL_SCAN;
	let stripped: string;
	try {
		stripped = stripShellComments(command);
	} catch {
		return EMPTY_POLL_SCAN;
	}
	if (stripped.trim() === "") return EMPTY_POLL_SCAN;
	let analysis: ReturnType<typeof analyzeBackground>;
	try {
		analysis = analyzeBackground(stripped);
	} catch {
		return EMPTY_POLL_SCAN;
	}
	const { units, waits, segs, offsets, groups } = analysis;
	const foreground = segs.map(() => false);
	const unplaced: string[] = [];
	for (const u of units) {
		if (u.first < 0) {
			unplaced.push(u.firstSeg);
			continue;
		}
		for (let k = u.first; k <= u.last; k++) {
			const end = offsets[k] >= 0 ? offsets[k] + segs[k].length : u.end;
			const detached =
				(u.amp || u.inGroup || segmentInBackgroundGroup(groups, offsets, segs, k) || unitRunsDetached(segs[k])) &&
				!waits.some((w) => w > end);
			foreground[k] = !detached;
		}
	}
	const scan: PollScan = { ...EMPTY_POLL_SCAN };
	const add = (s: PollScan): void => addScan(scan, s);
	// 루프 본문 sleep은 아래 루프 계산에서만 센다(직접 합계에 두 번 넣지 않는다).
	const loops = scanLoops(segs);
	const inLoop = new Set<number>();
	for (const l of loops) {
		for (let k = l.start + 1; k < l.end; k++) inLoop.add(k);
	}
	for (let k = 0; k < segs.length; k++) {
		if (!foreground[k] || inLoop.has(k)) continue;
		add(classifySegment(segs[k], depth));
	}
	for (const text of unplaced) add(classifySegment(text, depth));
	for (const l of whileUntilRanges(segs)) {
		for (let k = l.start + 1; k < l.end; k++) {
			if (!foreground[k]) continue;
			if (classifySegment(segs[k], depth).hasSleep) {
				scan.loopSleep = true;
				break;
			}
		}
	}
	// for 루프: 본문 sleep을 반복 횟수만큼 곱한다. 목록이 리터럴이 아니면
	// ($(...)·$VAR·glob·{1..N}) 횟수를 모르므로 무한대로 보고 차단한다.
	for (const l of loops) {
		if (loopHead(segs, l) !== "for") continue;
		if (l.count === 1) continue;
		let bodySleep = 0;
		let bodyHasSleep = false;
		for (let k = l.start + 1; k < l.end; k++) {
			if (!foreground[k]) continue;
			const s = classifySegment(segs[k], depth);
			if (!s.hasSleep) continue;
			bodyHasSleep = true;
			bodySleep += s.sleepSeconds;
		}
		if (!bodyHasSleep) continue;
		if (!Number.isFinite(l.count)) {
			scan.forUnbounded = true;
			continue;
		}
		if (bodySleep === Infinity) scan.forSleep = Infinity;
		else if (scan.forSleep !== Infinity) scan.forSleep += bodySleep * l.count;
	}
	return scan;
}

/**
 * 리드(depth 0) 폴링 탐지. 명령어 단어만 본다(인자·따옴표 안 데이터는
 * 명령이 아니다): 포그라운드 sleep 합계 60초 이상, while/until 루프 본문의
 * sleep(초 수 무관), `watch` 명령, `gh run watch`·`gh pr checks --watch`
 * (--watch=false 제외). `bash|sh|zsh -c CODE`와 `eval CODE`는 같은 규칙으로
 * 재귀 검사한다. 포그라운드 원소만 세므로 `sleep 60; true &`는 차단이고
 * 전부 백그라운드인 명령은 허용된다. 파싱에 실패하면 undefined(막지 않는다).
 * 절대 던지지 않는다.
 */
export function detectLeadPolling(command: unknown): string | undefined {
	if (typeof command !== "string" || command.trim() === "") return undefined;
	try {
		const scan = scanPolling(command, 0);
		const causes: string[] = [];
		if (scan.watchPoll) causes.push("gh run watch / gh pr checks --watch / watch command polling");
		if (scan.loopSleep) causes.push("sleep inside while/until loop");
		if (scan.forUnbounded) causes.push("sleep inside for loop body (unknown iteration count)");
		const total = scan.sleepSeconds + scan.forSleep;
		if (total === Infinity) causes.push("infinite sleep");
		else if (total >= LEAD_POLL_SLEEP) causes.push(`foreground sleep total ${total}s`);
		return causes.length > 0 ? causes.join(", ") : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 리드 폴링 차단 사유. 백그라운드 작업 도구(bg_run)를 쓰라고 안내하고
 * sleep·tail 폴링을 하지 말라고 적는다.
 */
export function buildLeadPollingReason(cause: string, command: string): string {
	const cmd = typeof command === "string" && command.trim() !== "" ? command.trim() : "<cmd>";
	return (
		`${LONGCALL_TAG} Lead foreground wait (${cause}). ` +
		`Start it with bg_run: \`bg_run({command: ${JSON.stringify(cmd)}, label: "<name>"})\` — it returns the log path immediately and sends a completion notice when done. ` +
		`Do not poll with sleep or tail.`
	);
}

/** 단어 시작 자리 문자: `#`이 주석을 여는 앞 문자 집합. */
function isWordStarter(prev: string | undefined): boolean {
	if (prev === undefined) return true;
	return (
		prev === " " ||
		prev === "\t" ||
		prev === "\n" ||
		prev === "\r" ||
		prev === ";" ||
		prev === "|" ||
		prev === "&" ||
		prev === "(" ||
		prev === ")" ||
		prev === "{" ||
		prev === "}" ||
		prev === "<" ||
		prev === ">"
	);
}

/**
 * `#` 주석을 걷어낸 명령: 분리자(`&` 등) 판정용이다. 따옴표·치환·heredoc
 * 본문 안의 `#`는 남긴다(xiegent-gate의 어휘 스캔과 같은 패턴).
 */
function stripShellComments(command: string): string {
	const bodies = findHeredocRanges(command).bodies;
	const subs = findSubstitutions(command);
	const covered = (pos: number): boolean => {
		for (const b of bodies) if (pos >= b.start && pos < b.end) return true;
		for (const s of subs) if (pos >= s.start && pos < s.end) return true;
		return false;
	};
	let out = "";
	let i = 0;
	const n = command.length;
	while (i < n) {
		if (covered(i)) {
			out += command[i];
			i++;
			continue;
		}
		const c = command[i];
		if (c === "\\") {
			out += command.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (c === "'") {
			const close = command.indexOf("'", i + 1);
			if (close === -1) {
				out += command.slice(i);
				break;
			}
			out += command.slice(i, close + 1);
			i = close + 1;
			continue;
		}
		if (c === '"') {
			let j = i + 1;
			let done = false;
			while (j < n) {
				const d = command[j];
				if (d === "\\") {
					j += 2;
					continue;
				}
				if (d === "`") {
					const close = closeBacktick(command, j);
					if (close === -1) {
						j = n;
						break;
					}
					j = close + 1;
					continue;
				}
				if (d === "$" && command[j + 1] === "(") {
					const close = matchCloseParen(command, j + 1);
					if (close === -1) {
						j = n;
						break;
					}
					j = close + 1;
					continue;
				}
				if (d === '"') {
					done = true;
					j++;
					break;
				}
				j++;
			}
			out += command.slice(i, done ? j : n);
			i = done ? j : n;
			continue;
		}
		if (c === "$" && command[i + 1] === "'") {
			let j = i + 2;
			let done = false;
			while (j < n) {
				if (command[j] === "\\") {
					j += 2;
					continue;
				}
				if (command[j] === "'") {
					done = true;
					j++;
					break;
				}
				j++;
			}
			out += command.slice(i, done ? j : n);
			i = done ? j : n;
			continue;
		}
		if (c === "`") {
			const close = closeBacktick(command, i);
			if (close === -1) {
				out += command.slice(i);
				break;
			}
			out += command.slice(i, close + 1);
			i = close + 1;
			continue;
		}
		if ((c === "$" || c === "<" || c === ">") && command[i + 1] === "(") {
			const close = matchCloseParen(command, i + 1);
			if (close === -1) {
				out += command.slice(i);
				break;
			}
			out += command.slice(i, close + 1);
			i = close + 1;
			continue;
		}
		if (c === "#" && isWordStarter(i === 0 ? undefined : command[i - 1])) {
			const nl = command.indexOf("\n", i);
			if (nl === -1) break;
			out += "\n";
			i = nl + 1;
			continue;
		}
		out += c;
		i++;
	}
	return out;
}

/**
 * `at`의 `(`나 `{`를 닫는 자리(따옴표를 읽는다). 닫히지 않으면 -1. 한 번 훑으며 그 안의 짝을 모두 `known`에 적어 두므로,
 * 여는 괄호가 이어져도 글을 여러 번 훑지 않는다.
 */
function matchClose(s: string, at: number, known: Map<number, number>): number {
	const seen = known.get(at);
	if (seen !== undefined) return seen;
	const open = s[at];
	const close = open === "(" ? ")" : "}";
	const pending: number[] = [];
	let quote = "";
	for (let i = at; i < s.length; i++) {
		const c = s[i];
		if (quote === "'") {
			if (c === "'") quote = "";
		} else if (c === "\\") i++;
		else if (quote !== "") {
			if (c === quote.at(-1)) quote = "";
		} else if (c === "'" || c === '"') quote = c;
		else if (c === "$" && s[i + 1] === "'") {
			quote = "$'";
			i++;
		} else if (c === open) pending.push(i);
		else if (c === close) {
			known.set(pending.pop() ?? at, i);
			if (pending.length === 0) return i;
		}
	}
	for (const left of pending) known.set(left, -1);
	return -1;
}

/**
 * 리다이렉션 연산자 길이(`>` `>>` `>|` `>&` `<` `<<` `<<<` `<&` `&>` `&>>`) 또는 0.
 * `&&`와 `|&`는 리다이렉션이 아니다.
 */
function redirectionOpLength(s: string, i: number): number {
	const c = s[i];
	const next = s[i + 1] ?? "";
	if (c === "&") {
		if (next !== ">") return 0;
		return s[i + 2] === ">" ? 3 : 2;
	}
	if (c === ">") {
		if (next === ">" || next === "|" || next === "&") return 2;
		return 1;
	}
	if (c === "<") {
		if (next === "<") return s[i + 2] === "<" ? 3 : 2;
		if (next === "&") return 2;
		return 1;
	}
	return 0;
}

/** 리다이렉션 대상 단어로 인정하는 따옴표 없는 글자: `$`·`` ` ``·`\`·따옴표·중괄호·괄호·`<`·`>`·`&`·`|`·`;`·`*`·`?`·`[`·`!`·`#`는 뺓다. */
const SIMPLE_TARGET_CHARS = /^[A-Za-z0-9_./~:=+,@%-]+$/;

/** 리다이렉션 대상 단어를 끝내는 경계: 공백·줄바꿈·`;`·`&`·`|`·`)` 또는 끝. */
const TARGET_BOUNDARY = /[\s;&|)]/;

/**
 * 리다이렉션 대상 단어 끝 위치. 셸 문법을 다 읽지 않고 허용 목록만 본다.
 * 단어는 다음 조각의 연결이다.
 * - 따옴표 없는 글자(SIMPLE_TARGET_CHARS만)
 * - 작은따옴표/큰따옴표 한 쌍: 내용에 `$`·`` ` ``·`\`가 없을 때만
 * 끝까지 갔는데 경계가 아니면(예: `/tmp/${x:-a`, `>(cat)`, `$'a\'`) -1을
 * 돌려 배경으로 보지 않는다(fail-closed). 대상 단어가 아예 없으면 `from`을
 * 그대로 돌려 준다(분리자가 바로 뒤에 오는 `>` 같은 경우).
 */
function scanRedirectionTarget(s: string, from: number): number {
	let m = from;
	for (;;) {
		while (m < s.length && SIMPLE_TARGET_CHARS.test(s[m])) m++;
		const q = m < s.length ? s[m] : "";
		if (q !== "'" && q !== '"') break;
		const close = s.indexOf(q, m + 1);
		if (close === -1) return -1;
		const body = s.slice(m + 1, close);
		if (body.includes("$") || body.includes("`") || body.includes("\\")) return -1;
		m = close + 1;
	}
	if (m === from) return from;
	if (m < s.length && !TARGET_BOUNDARY.test(s[m])) return -1;
	return m;
}

/**
 * 그룹 닫는 문자 뒤에서 리다이렉션(`> f`, `>> f`, `2>&1`, `&> f`)과 공백을
 * 건너뛴 위치: `( ... ) > /dev/null 2>&1 &`처럼 그룹 출력 리다이렉션이 `&`
 * 앞에 와도 `&`를 찾게 한다. `&>`·`>&`는 리다이렉션이라 배경 `&`가 아니다.
 */
function skipRedirections(s: string, from: number): number {
	let i = from;
	for (;;) {
		let j = i;
		while (j < s.length && (s[j] === " " || s[j] === "\t")) j++;
		let k = j;
		while (k < s.length && s[k] >= "0" && s[k] <= "9") k++;
		const opLen = redirectionOpLength(s, k);
		if (opLen === 0) return j;
		let m = k + opLen;
		while (m < s.length && (s[m] === " " || s[m] === "\t")) m++;
		if (s[m] === "&" && /[0-9-]/.test(s[m + 1] ?? "")) {
			// `>&1`·`<&-`: 대상이 파일이 아니라 fd 복제다.
			m++;
			while (m < s.length && s[m] >= "0" && s[m] <= "9") m++;
		} else {
			m = scanRedirectionTarget(s, m);
			// 대상을 확신할 수 없으면 배경 아님으로 끝낸다(fail-closed).
			if (m === -1) return -1;
		}
		// 대상 없는 `>`면 더 나아가지 않는다(followedByAmp가 `&`로 오해하지 않게).
		if (m === k + opLen) return j;
		i = m;
	}
}

/** `&`로 끝나는 `( ... )`·`{ ...; }` 그룹 범위: 안의 원소는 통째로 백그라운드다. */
function backgroundGroups(stripped: string): Array<[number, number]> {
	const spans: Array<[number, number]> = [];
	const bodies = findHeredocRanges(stripped).bodies;
	const subs = findSubstitutions(stripped);
	const covered = (pos: number): boolean => {
		for (const b of bodies) if (pos >= b.start && pos < b.end) return true;
		for (const s of subs) if (pos >= s.start && pos < s.end) return true;
		return false;
	};
	const followedByAmp = (close: number): boolean => {
		const j = skipRedirections(stripped, close + 1);
		if (j === -1) return false;
		return stripped[j] === "&" && stripped[j + 1] !== "&" && stripped[j + 1] !== ">";
	};
	const closes = new Map<number, number>();
	let quote: string | null = null;
	let escaped = false;
	let i = 0;
	while (i < stripped.length) {
		if (covered(i)) {
			i++;
			continue;
		}
		const c = stripped[i];
		if (escaped) {
			escaped = false;
			i++;
			continue;
		}
		if (quote === "'" || quote === '"' || quote === "$'") {
			if (c === "\\" && quote !== "'") escaped = true;
			else if (c === (quote === "'" ? "'" : quote === '"' ? '"' : "'")) quote = null;
			i++;
			continue;
		}
		if (c === "\\") {
			i += 2;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			i++;
			continue;
		}
		if (c === "$" && stripped[i + 1] === "'") {
			quote = "$'";
			i += 2;
			continue;
		}
		if (c === "(") {
			const close = matchClose(stripped, i, closes);
			if (close !== -1 && followedByAmp(close)) spans.push([i, close]);
			i++;
			continue;
		}
		if (
			c === "{" &&
			isWordStarter(i === 0 ? undefined : stripped[i - 1]) &&
			(stripped[i + 1] === " " || stripped[i + 1] === "\t" || stripped[i + 1] === "\n")
		) {
			const close = matchClose(stripped, i, closes);
			if (close !== -1 && followedByAmp(close)) spans.push([i, close]);
			i++;
			continue;
		}
		i++;
	}
	return spans;
}

/** 파이프·and/or로 묶인 한 덩어리: 이 단위로 백그라운드가 갈린다. */
interface BgUnit {
	end: number;
	firstSeg: string;
	/** 덩어리의 첫 세그먼트 번호: setsid는 원소마다 따로 본다. -1이면 미확인. */
	first: number;
	/** 덩어리의 마지막 세그먼트 번호. */
	last: number;
	/** 덩어리 뒤 `&`: and-list·파이프라인 통째로 백그라운드다. */
	amp: boolean;
	/** `( ... ) &`·`{ ...; } &` 안: 안의 원소는 통째로 백그라운드다. */
	inGroup: boolean;
}

/** `setsid` 분리 실행: `-w`/`--wait`(따옴표와 무관하게 벗겨낸 텍스트로 본다)가 있으면 포그라운드다. */
function unitRunsDetached(firstSeg: string): boolean {
	let words: BashWord[];
	try {
		const parsed = parseBash(firstSeg);
		if (parsed.length === 0) return false;
		words = expandEnvSplitWords(parsed[0].words.filter((w) => w.text.trim() !== ""));
	} catch {
		return false;
	}
	if (words.length === 0) return false;
	let idx: number;
	try {
		idx = commandIndex(words);
	} catch {
		return false;
	}
	for (let p = 0; p < idx; p++) {
		const w = words[p];
		if (w.quoted || baseName(w.text) !== "setsid") continue;
		let q = p + 1;
		let ok = true;
		while (q < words.length) {
			const t = words[q].text;
			if (t === "--") break;
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
				q++;
				continue;
			}
			if (
				t === "-w" ||
				t === "--wait" ||
				t.startsWith("--wait=") ||
				(/^-[A-Za-z]+$/.test(t) && t.slice(1).includes("w"))
			) {
				ok = false;
				break;
			}
			if (t.startsWith("-") && t !== "-") {
				q++;
				continue;
			}
			break;
		}
		if (ok) return true;
	}
	return false;
}

/** 분리자 기준 덩어리·`wait` 위치. 절대 던지지 않는다. */
function analyzeBackground(stripped: string): {
	units: BgUnit[];
	waits: number[];
	segs: string[];
	offsets: number[];
	groups: Array<[number, number]>;
} {
	const segs = splitSegments(stripped);
	const offsets: number[] = [];
	let pos = 0;
	for (const seg of segs) {
		const at = stripped.indexOf(seg, pos);
		offsets.push(at);
		if (at >= 0) pos = at + seg.length;
	}
	const gapAfter = (k: number): string => {
		if (offsets[k] < 0) return "";
		const end = offsets[k] + segs[k].length;
		const next = k + 1 < segs.length ? offsets[k + 1] : stripped.length;
		if (next < 0 || next < end) return "";
		return stripped.slice(end, next);
	};
	/**
	 * 자기 세그먼트 텍스트에서 `${`가 아직 닫히지 않았으면 뒤의 `&`는 분리자가
	 * 아니다: 세그먼트 분할이 `${...}` 안의 `&`를 자르므로 보수적으로 fail-closed.
	 */
	const unmatchedDollarBrace = (text: string): boolean => text.lastIndexOf("${") > text.lastIndexOf("}");
	const backgroundsPrev = (gap: string): boolean => {
		const core = gap
			.replace(/[\s]/g, "")
			.replace(/\|&/g, "|")
			.replace(/&&/g, "")
			.replace(/\|\|/g, "");
		return core.includes("&");
	};
	const isBoundary = (gap: string): boolean => {
		if (backgroundsPrev(gap)) return true;
		return /[;\r\n]/.test(gap);
	};
	const groups = backgroundGroups(stripped);
	const units: BgUnit[] = [];
	let first = 0;
	for (let k = 0; k < segs.length; k++) {
		if (offsets[k] < 0) {
			units.push({ end: -1, firstSeg: segs[k], first: -1, last: -1, amp: false, inGroup: false });
			first = k + 1;
			continue;
		}
		if (k !== segs.length - 1 && !isBoundary(gapAfter(k))) continue;
		const unitStart = offsets[first];
		const unitEnd = offsets[k] + segs[k].length;
		const amp = !unmatchedDollarBrace(segs[k]) && backgroundsPrev(gapAfter(k));
		const inGroup = unitStart >= 0 && groups.some(([s, e]) => s <= unitStart && unitEnd <= e);
		units.push({
			end: unitEnd,
			firstSeg: segs[first],
			first,
			last: k,
			amp,
			inGroup,
		});
		first = k + 1;
	}
	const waits: number[] = [];
	for (let k = 0; k < segs.length; k++) {
		if (offsets[k] < 0) continue;
		let words: BashWord[];
		try {
			const parsed = parseBash(segs[k]);
			if (parsed.length === 0) continue;
			words = expandEnvSplitWords(parsed[0].words.filter((w) => w.text.trim() !== ""));
		} catch {
			continue;
		}
		if (words.length === 0) continue;
		let idx = -1;
		try {
			idx = commandIndex(words);
		} catch {
			continue;
		}
		if (idx < words.length && !words[idx].quoted && baseName(words[idx].text) === "wait") {
			waits.push(offsets[k]);
		}
	}
	return { units, waits, segs, offsets, groups };
}

/** sleep 인자 파싱: `31`, `45s`, `2m`, GNU 표기 `.6m`·`1e2` → 초. 기간 형태가 아니면 undefined. */
export function parseDuration(word: string): number | undefined {
	const m = /^((?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(s|sec|secs|second|seconds|m|min|mins|h|hr|hours?|d|day|days)?$/i.exec(word);
	if (!m) return undefined;
	const n = Number(m[1]);
	const unit = (m[2] ?? "").toLowerCase();
	if (unit.startsWith("d")) return n * 86400;
	if (unit.startsWith("h")) return n * 3600;
	if (unit.startsWith("m")) return n * 60;
	return n;
}

/** sleep 뒤 토큰에서 벗겨내는 인용 문자. */
const QUOTE_CHARS_RE = /['"`]/g;
/** 무한 대기 인자(GNU sleep 표기, 대소문자 구분). */
const INFINITY_WORDS = new Set(["infinity", "inf"]);

/**
 * 세그먼트가 `&`로 끝난 `( ... )`·`{ ...; }` 그룹 안에서 시작하면 통째로
 * 백그라운드다: `true && { gh run watch 1; } &`의 watch는 그룹 안에 있다.
 * 그룹 본문이 `;`에서 세그먼트로 쪼개져도 마찬가지로 본다.
 */
function segmentInBackgroundGroup(
	groups: Array<[number, number]>,
	offsets: number[],
	segs: string[],
	k: number,
): boolean {
	if (k < 0 || k >= segs.length || offsets[k] < 0) return false;
	const start = offsets[k];
	return groups.some(([s, e]) => s <= start && start < e);
}

/** 한 루프의 세그먼트 범위: start는 머리, end는 `done` 세그먼트다. */
interface LoopRange {
	start: number;
	end: number;
	/** 반복 횟수: 리터럴로 못 정하면 Infinity(무한 대기)다. */
	count: number;
}

/** 루프 머리 앞에 올 수 있는 키워드: 이 뒤 첫 단어가 루프인지 본다. */
const LOOP_LEAD_KEYWORDS = new Set(["do", "then", "else", "elif", "if", "!", "{", "}"]);

/** 중괄호 숫자 범위 `{1..5}`. */
const BRACE_RANGE_RE = /^\{(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?\}$/;

/**
 * `$(seq N)` / `$(seq A B)` / `$(seq A B STEP)`의 항목 수. 리터럴
 * 숫자가 아니면 undefined다.
 */
function seqCount(code: string): number | undefined {
	const tokens = code.trim().split(/\s+/).filter((t) => t !== "" && !t.startsWith("-"));
	if (baseName(tokens[0] ?? "") !== "seq") return undefined;
	const nums = tokens.slice(1).map((t) => (/^\d+$/.test(t) ? Number(t) : Number.NaN));
	if (nums.length === 0 || nums.some((n) => Number.isNaN(n))) return undefined;
	if (nums.length === 1) return nums[0];
	if (nums.length === 2) return Math.max(0, nums[1] - nums[0] + 1);
	if (nums[2] === 0) return undefined;
	return Math.max(0, Math.floor((nums[1] - nums[0]) / nums[2]) + 1);
}

/**
 * `for` 루프 반복 횟수: 리터럴 항목·중괄호 범위·리터럴 seq는 그 개수,
 * C 스타일 `for ((i=0;i<N;i++))`은 조건의 리터럴 N, 그 밖의 전개·glob·
 * 모르는 값은 Infinity(무한 대기)다.
 */
function forLoopCount(segs: string[], k: number): number {
	const head = segs[k];
	const cStyle = /\bfor\s*\(\(/.exec(head);
	if (cStyle !== null) {
		// 파서는 `(`·`;`에서 세그먼트를 쪼개므로 `))`까지 이어 붙여 조건을 본다.
		let text = head.slice(cStyle.index + cStyle[0].length);
		for (let j = k + 1; j < segs.length && !text.includes("))"); j++) text += ";" + segs[j];
		const close = text.indexOf("))");
		if (close >= 0) text = text.slice(0, close);
		const cond = text.split(";")[1] ?? "";
		const literal = /(?:<=?|!=)\s*(\d+)/.exec(cond);
		return literal === null ? Infinity : Number(literal[1]);
	}
	let parsed: ReturnType<typeof parseBash>[number] | undefined;
	try {
		parsed = parseBash(head)[0];
	} catch {
		return Infinity;
	}
	if (parsed === undefined) return Infinity;
	const words = parsed.words.filter((w) => w.text.trim() !== "");
	const fi = words.findIndex((w) => w.text === "for");
	if (fi < 0) return Infinity;
	const rest = words.slice(fi + 1);
	const inIdx = rest.findIndex((w) => w.text === "in");
	// `for x; do`는 `"$@"`를 돈다: 개수를 모른다.
	if (inIdx < 0) return Infinity;
	let count = 0;
	for (const item of rest.slice(inIdx + 1)) {
		const range = BRACE_RANGE_RE.exec(item.text);
		if (range !== null) {
			const step = range[3] === undefined ? 1 : Math.abs(Number(range[3]));
			count += step === 0 ? 1 : Math.floor(Math.abs(Number(range[2]) - Number(range[1])) / step) + 1;
			continue;
		}
		if (item.text.includes("..") && item.text.startsWith("{")) return Infinity;
		if (/[$`*?[~\]]/.test(item.text)) return Infinity;
		count += 1;
	}
	for (const sub of parsed.substitutions) {
		const n = seqCount(sub);
		if (n === undefined) return Infinity;
		count += n;
	}
	return count;
}

/**
 * 세그먼트 목록에서 `for`/`while`/`until` 루프의 범위와 반복 횟수를
 * 뽑는다. 중첩은 스택으로 맞춘다. 절대 던지지 않는다.
 */
function scanLoops(segs: string[]): LoopRange[] {
	const frames: Array<{ start: number; count: number }> = [];
	const out: LoopRange[] = [];
	for (let k = 0; k < segs.length; k++) {
		let words: BashWord[];
		try {
			words = (parseBash(segs[k])[0]?.words ?? []).filter((w) => !w.quoted && w.text.trim() !== "");
		} catch {
			continue;
		}
		let i = 0;
		while (i < words.length && LOOP_LEAD_KEYWORDS.has(words[i].text)) i++;
		const head = i < words.length ? words[i].text : "";
		if (head === "done") {
			const open = frames.pop();
			if (open !== undefined) out.push({ start: open.start, end: k, count: open.count });
			continue;
		}
		if (head === "for") frames.push({ start: k, count: forLoopCount(segs, k) });
		else if (head === "while" || head === "until") frames.push({ start: k, count: Infinity });
	}
	return out;
}
