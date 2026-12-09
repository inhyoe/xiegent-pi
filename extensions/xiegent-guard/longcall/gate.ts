/**
 * Longcall gate — 순수 로직.
 * 30초를 넘을 수 있는 bash 호출(timeout 30 초과, 원문 매칭 — 아래 참조)은
 * 같은 응답의 도구 호출 앞에 무엇을·얼마나·왜 기다리는지 한 줄 쓰지 않으면
 * 경고 대상이다. 포그라운드 대기(아래 포그라운드 대기 규칙)는 설명과 무관하게
 * 경고 대상이다: gh run watch(gh 명령어+watch, 파서 기반), gh pr checks --watch,
 * watch 명령(파서 기반), sleep 합계 120초 초과(포그라운드 원소만, 루프
 * 반복 횟수를 곱한다), timeout 파라미터·timeout 래퍼 300초 초과. 백그라운드(원소가 `&`로
 * 분리됐거나 setsid로 떼어냈을 때)로 돌리면 경고하지 않는다. sleep·--watch
 * 판정은 원문 텍스트를 보수적으로 매칭할 뿐이다(따옴표·주석 안도 센다).
 * gh/watch 명령어 탐지와 루프 반복은 공유 파서로 본다: 따옴표·인자 속
 * 데이터는 명령이 아니라 세지 않는다. 인자의 값 비교는 따옴표를 벗긴
 * 값으로 한다(셸과 같다): `gh run "watch" 1`의 watch는 여전히 watch다.
 * No pi imports: node tests import this file directly. index.ts가 가변
 * 상태를 들고 pi 이벤트(message_start/message_update/message_end/tool_call)에
 * 배선한다.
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
import { baseName, commandIndex, expandEnvSplitWords, isPipeBefore, reinterpCodes, scanCommandWords, SHELLS } from "../../shared/bash-analyze.ts";

/** 경고 사유 태그. */
export const LONGCALL_TAG = "[longcall-gate]";

/** timeout 상한(초): 이 값을 초과하면 긴 호출이다. */
export const TIMEOUT_LIMIT = 30;

/** 포그라운드 대기 상한(초): timeout 파라미터·timeout 래퍼가 이 값을 초과하면 설명과 무관하게 경고한다. */
export const FOREGROUND_TIMEOUT_LIMIT = 300;

/** sleep 합계 포그라운드 상한(초): 명령 안 sleep 기간 합계가 이 값을 초과하면 설명과 무관하게 경고한다. */
export const SLEEP_ALWAYS_TOTAL = 120;

/** 설명으로 치는 최소 길이: 공백을 뺀 문자 수. */
export const EXPLAIN_MIN = 10;

/** 리드 폴링 sleep 상한(초): 포그라운드 sleep 합계가 이 값 이상이면 폴링으로 본다. */
export const LEAD_POLL_SLEEP = 5;

/** 결정(경고 사유). 경고할 것이 없으면 undefined. */
export interface LongcallBlock {
	reason: string;
	cause: string;
}

/** 현재 assistant 메시지 블록(순서 유지). thinking 블록은 저장하지 않는다. */
export interface LongcallBlockEntry {
	kind: "text" | "toolcall";
	text: string;
	/** toolcall 블록의 호출 id. */
	id?: string;
}

/** 게이트 상태: 현재 assistant 메시지의 블록. */
export interface LongcallGateState {
	blocks: LongcallBlockEntry[];
}

/** 초기 상태: 추적 없음. */
export function emptyGateState(): LongcallGateState {
	return { blocks: [] };
}

/** 공백을 뺀 문자 수. */
export function nonSpaceLength(text: string): number {
	return text.replace(/\s/g, "").length;
}

/** 경고 사유 (태그 + 원인 + 행동 지침). explain-first(30-300초)용. */
export function buildReason(cause: string): string {
	return (
		`${LONGCALL_TAG} This call may exceed 30s (${cause}). ` +
		`Write one line before this tool call in the same response stating what you are waiting for, how long, and why. ` +
		`Prefer splitting it into shorter calls (timeout 30s or less) or running it as a background task.`
	);
}

/**
 * 포그라운드 대기 경고 사유. 설명이 있어도 포그라운드로는 오래 걸리므로
 * 백그라운드 작업 도구(bg_run)를 쓰라고 안내한다: 로그 경로를 바로 돌려주고
 * 끝나면 completion 알림이 오므로 sleep·tail 폴링이 필요 없다.
 */
export function buildBackgroundReason(cause: string, command: string): string {
	const cmd = typeof command === "string" && command.trim() !== "" ? command.trim() : "<cmd>";
	return (
		`${LONGCALL_TAG} Foreground wait call (${cause}). ` +
		`Run it with bg_run: \`bg_run({command: ${JSON.stringify(cmd)}, label: "<name>"})\` — it returns the log path immediately and sends a completion notice when done. ` +
		`Do not poll with sleep or tail. When splitting into shorter calls, keep timeout at 30s or less.`
	);
}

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

/** sleep 명령어의 기간 합계(GNU처럼 인자를 합산). 무한대 표기는 Infinity. */
function sleepArgsSeconds(args: BashWord[]): number {
	let total = 0;
	for (const a of args) {
		if (!a.quoted && a.text.startsWith("-") && a.text !== "-") continue;
		if (INFINITY_WORDS.has(a.text)) return Infinity;
		const secs = parseDuration(a.text.replace(QUOTE_CHARS_RE, ""));
		if (secs !== undefined) total += secs;
	}
	return total;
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
	if (stripped.replace(/\s+$/g, "") === "") return EMPTY_POLL_SCAN;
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
 * 명령이 아니다): 포그라운드 sleep 합계 5초 이상, while/until 루프 본문의
 * sleep(초 수 무관), `watch` 명령, `gh run watch`·`gh pr checks --watch`
 * (--watch=false 제외). `bash|sh|zsh -c CODE`와 `eval CODE`는 같은 규칙으로
 * 재귀 검사한다. 포그라운드 원소만 세므로 `sleep 5; true &`는 차단이고
 * 전부 백그라운드인 명령은 허용된다. 파싱에 실패하면 undefined(막지 않는다).
 * 절대 던지지 않는다.
 */
export function detectLeadPolling(command: unknown): string | undefined {
	if (typeof command !== "string" || command.replace(/\s+$/g, "") === "") return undefined;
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

/**
 * 백그라운드 여부. 공유 파서로 덩어리(파이프·`&&`·`||`로 묶인 단위)마다
 * 가르고, 덩어리 안 원소(세그먼트)마다 따로 본다: 포그라운드 대기 원소를
 * 담는 원소 자체가 `&`로 끝나거나 `( ... ) &`·`{ ...; } &` 안에 있거나,
 * `-w`/`--wait`(따옴표와 무관하게 벗겨낸 텍스트로 본다) 없는 `setsid`로
 * 분리 실행될 때만 백그라운드다. `setsid`는 자신이 접두한 단순 명령만
 * 떼어낸다: `setsid true && gh run watch 1`의 watch는 포그라운드다.
 * `&`가 주석 안에 있으면 분리자가 아니다(`gh run watch 1 # &`는
 * 포그라운드). `a; b &`는 `b`만 백그라운드라 `a`의 대기는 경고 대상이고,
 * `a && b &`는 and-list 통째로 백그라운드라 허용한다. 같은 명령 안
 * 뒤따르는 `wait`는 다시 포그라운드로 본다. sleep 합계는 포그라운드
 * 원소만의 합이다: 백그라운드 sleep은 세지 않는다. 절대 던지지 않는다.
 */
export function isBackgrounded(command: unknown): boolean {
	if (typeof command !== "string") return false;
	if (command.replace(/[\s]+$/, "") === "") return false;
	try {
		const stripped = stripShellComments(command);
		if (stripped.replace(/[\s]+$/, "") === "") return false;
		const { units, waits, trailingAmp, segs, offsets, groups } = analyzeBackground(stripped);
		if (units.length === 0) return false;
		const quiet = (u: BgUnit): boolean => u.detached && !waits.some((w) => w > u.end);
		/** 원소(세그먼트) 단위 백그라운드: `setsid`는 자기 원소만 떼어낸다. */
		const segDetached = (k: number, u: BgUnit): boolean => {
			const end = offsets[k] >= 0 ? offsets[k] + segs[k].length : u.end;
			const inGroup = u.inGroup || segmentInBackgroundGroup(groups, offsets, segs, k);
			return (u.amp || inGroup || unitRunsDetached(segs[k])) && !waits.some((w) => w > end);
		};
		/**
		 * 원소 하나만 보아 30초를 넘을 수 있는 원소. 판정이 안 되면 긴 원소로 본다
		 * (fail-closed: 원소마다 분리됐는지 본다).
		 */
		const segmentIsLong = (text: string): boolean => {
			try {
				if (totalSleepSeconds(text) > TIMEOUT_LIMIT) return true;
				const w = timeoutWrapperSeconds(text);
				if (w !== undefined && w > TIMEOUT_LIMIT) return true;
				return hasGhWatchPair(text) || text.includes(WATCH_FLAG) || hasWatchCommand(text);
			} catch {
				return true;
			}
		};
		if (findAlwaysBlockCause(command, undefined) === undefined) {
			// 포그라운드 대기 원인이 없으면 명령 전체가 분리됐는지만 본다.
			// 다만 그 자체로 긴 원소는 원소마다 따로 본다: 긴 원소가 모두 스스로
			// 분리됐으면 백그라운드다(`( sleep 121 ...; echo EXIT=$? ) ... &` 같은
			// 권장 템플릿). 긴 원소가 없으면 옛 규칙 그대로다.
			if (trailingAmp) return true;
			const wholeQuiet = units.length === 1 && quiet(units[0]);
			// 원소별 허용은 포그라운드 sleep 합계가 30초 이하일 때만이다: 짧은 대기가 여럿
			// 쌓이거나(루프 포함) 30초를 넘으면 옛 규칙(전체 분리) 그대로다.
			let foregroundTotal: number;
			try {
				foregroundTotal = totalSleepSeconds(command);
			} catch {
				foregroundTotal = Number.POSITIVE_INFINITY;
			}
			if (foregroundTotal > TIMEOUT_LIMIT) return wholeQuiet;
			let longSeen = false;
			for (const u of units) {
				if (u.first < 0) {
					// 위치를 못 잡은 덩어리(방어): 긴 원소로 보이면 통째로 판정한다.
					if (segmentIsLong(u.firstSeg)) return false;
					continue;
				}
				for (let k = u.first; k <= u.last; k++) {
					const text = offsets[k] >= 0 ? stripped.slice(offsets[k], offsets[k] + segs[k].length) : segs[k];
					if (!segmentIsLong(text)) continue;
					longSeen = true;
					if (!segDetached(k, u)) return false;
				}
			}
			if (!longSeen) return wholeQuiet;
		}
		for (const u of units) {
			if (u.first < 0) {
				// 위치를 못 잡은 덩어리(방어): 통째로 판정한다.
			const text = u.firstSeg;
			const watchHere = hasGhWatchPair(text) || text.includes(WATCH_FLAG) || hasWatchCommand(text);
			let wrapperBad = false;
			try {
				const w = timeoutWrapperSeconds(text);
				wrapperBad = w !== undefined && w > FOREGROUND_TIMEOUT_LIMIT;
			} catch {
				wrapperBad = false;
			}
			if ((watchHere || wrapperBad) && !quiet(u)) return false;
			continue;
		}
			for (let k = u.first; k <= u.last; k++) {
				const text = offsets[k] >= 0 ? stripped.slice(offsets[k], offsets[k] + segs[k].length) : segs[k];
				const watchHere = hasGhWatchPair(text) || text.includes(WATCH_FLAG) || hasWatchCommand(text);
				let wrapperBad = false;
				try {
					const w = timeoutWrapperSeconds(text);
					wrapperBad = w !== undefined && w > FOREGROUND_TIMEOUT_LIMIT;
				} catch {
					wrapperBad = false;
				}
				if ((watchHere || wrapperBad) && !segDetached(k, u)) return false;
			}
		}
		// sleep 합계는 포그라운드 원소만 센 값이다: 상한을 넘으면 백그라운드가 아니다.
		let total = 0;
		try {
			total = totalSleepSeconds(command);
		} catch {
			return false;
		}
		if (total === Infinity || total > SLEEP_ALWAYS_TOTAL) return false;
		return true;
	} catch {
		return false;
	}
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
 * 본문 안의 `#`는 남긴다(xiegent-gate의 어휘 스캔과 같은 패턴). 원인 탐지는
 * 원문 그대로 하므로 걷기 전 텍스트로 한다.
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

/** `{`의 짝 `}`: 따옴표 인식, 없으면 -1. matchCloseParen의 중괄호版이다. */
function matchCloseBrace(s: string, openIdx: number): number {
	let depth = 0;
	let quote: string | null = null;
	let escaped = false;
	for (let i = openIdx; i < s.length; i++) {
		const c = s[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			if (c === "\\") {
				escaped = true;
				continue;
			}
			if (c === (quote === '"' ? '"' : "'")) quote = null;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			continue;
		}
		if (c === "'") {
			quote = "'";
			continue;
		}
		if (c === '"') {
			quote = '"';
			continue;
		}
		if (c === "$" && s[i + 1] === "'") {
			quote = "$'";
			i++;
			continue;
		}
		if (c === "{") depth++;
		else if (c === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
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
const SIMPLE_TARGET_CHARS = /^[A-Za-z0-9_.\/~:=+,@%-]+$/;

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
			const close = matchCloseParen(stripped, i);
			if (close !== -1 && followedByAmp(close)) spans.push([i, close]);
			i++;
			continue;
		}
		if (
			c === "{" &&
			isWordStarter(i === 0 ? undefined : stripped[i - 1]) &&
			(stripped[i + 1] === " " || stripped[i + 1] === "\t" || stripped[i + 1] === "\n")
		) {
			const close = matchCloseBrace(stripped, i);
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
	start: number;
	end: number;
	detached: boolean;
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

/** 분리자 기준 덩어리·`wait` 위치·명령 끝 `&` 여부. 절대 던지지 않는다. */
function analyzeBackground(stripped: string): {
	units: BgUnit[];
	waits: number[];
	trailingAmp: boolean;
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
			units.push({ start: -1, end: -1, detached: false, firstSeg: segs[k], first: -1, last: -1, amp: false, inGroup: false });
			first = k + 1;
			continue;
		}
		if (k !== segs.length - 1 && !isBoundary(gapAfter(k))) continue;
		const unitStart = offsets[first];
		const unitEnd = offsets[k] + segs[k].length;
		const amp = !unmatchedDollarBrace(segs[k]) && backgroundsPrev(gapAfter(k));
		const inGroup = unitStart >= 0 && groups.some(([s, e]) => s <= unitStart && unitEnd <= e);
		units.push({
			start: unitStart,
			end: unitEnd,
			detached: amp || inGroup || unitRunsDetached(segs[first]),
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
	const trailingAmp =
		segs.length > 0 && offsets[segs.length - 1] >= 0 && backgroundsPrev(gapAfter(segs.length - 1));
	return { units, waits, trailingAmp, segs, offsets, groups };
}

/** timeout 래퍼 값(초). `timeout 1500 <cmd>`, `timeout --signal=KILL 60 <cmd>` 같은 형태에서 첫 기간을 본다. 플래그(`-` 시작, `=` 포함)는 건너뛰고, `-k`/`-s` 계열은 다음 토큰까지 건너뛴다. 없으면 undefined. */
export function timeoutWrapperSeconds(command: string): number | undefined {
	if (typeof command !== "string" || command === "") return undefined;
	const tokens: string[] = command.match(/\S+/g) ?? [];
	let best: number | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const cleaned = tokens[i].replace(/[;()|&'"`]/g, "");
		if (cleaned !== "timeout") continue;
		let j = i + 1;
		let skipNext = false;
		while (j < tokens.length) {
			const raw = tokens[j].replace(/^[;()|&'"`]+|[;()|&'"`,]+$/g, "");
			if (raw === "") {
				j++;
			continue;
		}
			if (skipNext) {
				skipNext = false;
				j++;
				continue;
			}
			if (raw === "-k" || raw === "--kill-after" || raw === "-s" || raw === "--signal") {
				skipNext = true;
				j++;
				continue;
			}
			if (raw.startsWith("-") || raw.includes("=")) {
				j++;
				continue;
			}
			const word = raw.replace(/['"`]/g, "");
			const secs = parseDuration(word);
			if (secs !== undefined) {
				if (best === undefined || secs > best) best = secs;
			}
			break;
		}
	}
	return best;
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

/** 원문의 --watch 문자열. */
const WATCH_FLAG = "--watch";
/** 원문의 단어 sleep(대소문자 구분). */
const SLEEP_WORD_RE = /\bsleep\b/;
/** sleep 구간을 끝내는 셸 연산자. 토큰에 붙어 있으면 연산자 앞부분까지만 기간으로 본다. 줄바꿈은 공백 분리 전에 구간을 자른다. */
const SLEEP_OP_RE = /[;&|)]/;
/** sleep 뒤 토큰에서 벗겨내는 인용 문자. */
const QUOTE_CHARS_RE = /['"`]/g;
/** 무한 대기 인자(GNU sleep 표기, 대소문자 구분). */
const INFINITY_WORDS = new Set(["infinity", "inf"]);

/**
 * 한 명령 문자열의 긴 호출 원인 목록. 원문 텍스트를 보수적으로 매칭한다:
 * 따옴표·주석·heredoc 해석, 셸 파싱, 래퍼 건너뛰기를 하지 않는다. 보안
 * 경계가 아니라 리드에게 설명하라는 넛지이므로, 오탐(설명 한 줄이면
 * 경고하지 않음)보다 미탐(무설명 장시간 대기)을 피하는 쪽으로 잡는다. 인자 속
 * 문자열도 긴 호출로 본다(의도적 오탐: echo 또는 grep 인자 속 gh run watch 같은 경우).
 *
 * - `gh` 명령어의 인자에 인용되지 않은 단어 watch가 있으면 gh run watch
 *   원인(파서 기반: 따옴표·인자 속 데이터는 명령이 아니라 세지 않고,
 *   셸이 다시 해석하는 층(-c 코드·env -S·치환·heredoc 본문)은 재귀 검사한다).
 * - 원문에 --watch가 있으면 gh pr checks --watch 원인.
 * - 원문의 각 sleep 단어 뒤에 오는 같은 구간 안 토큰들(공백 분리, 인용 문자
 *   제거)을 parseDuration으로 해석해 합이 상한을 넘거나, 토큰이
 *   infinity/inf면 sleep N초/sleep infinity 원인. 셸 연산자(`;` `&` `|`
 *   `)` 줄바꿈)를 만나면 그 출현의 구간이 끝나고, 기간으로 해석 안 되는
 *   토큰을 만나도 구간이 끝난다. 숫자로 해석되는 토큰이 하나도 없으면
 *   (sleep $N 등) 원인 아님 — 오탐보다 모름이 낫다는 예외.
 */
export function commandCauses(command: string): string[] {
	const found: string[] = [];
	if (ghWatchPairKind(command) === "command") {
		found.push("gh run watch");
	}
	if (command.includes(WATCH_FLAG)) {
		found.push("gh pr checks --watch");
	}
	const sleepAll = new RegExp(SLEEP_WORD_RE.source, "g");
	const sleeps: Array<{ start: number; end: number }> = [];
	let foundSleep: RegExpExecArray | null;
	while ((foundSleep = sleepAll.exec(command)) !== null) {
		sleeps.push({ start: foundSleep.index, end: foundSleep.index + foundSleep[0].length });
	}
	if (sleeps.length === 0) return found;
	// 명령 전체를 한 번만 토큰으로 나눈다: sleep마다 줄의 나머지를 다시
	// 자르면 sleep 개수에 대해 제곱으로 늘어난다. 토큰별 구간 판정에
	// 필요한 값(연산자 앞부분, 인용 제거, 기간 해석)도 이때 한 번만 구한다.
	interface SleepToken {
		start: number;
		end: number;
		raw: string;
		word: string;
		hasOp: boolean;
		seconds: number | undefined;
		lineBreakBefore: boolean;
	}
	const wordOf = (raw: string): { word: string; hasOp: boolean } => {
		const cut = raw.search(SLEEP_OP_RE);
		return {
			word: (cut === -1 ? raw : raw.slice(0, cut)).replace(QUOTE_CHARS_RE, ""),
			hasOp: cut !== -1,
		};
	};
	const tokens: SleepToken[] = [];
	const tokenRe = /\S+/g;
	let foundToken: RegExpExecArray | null;
	let prevEnd = 0;
	while ((foundToken = tokenRe.exec(command)) !== null) {
		const raw = foundToken[0];
		const { word, hasOp } = wordOf(raw);
		tokens.push({
			start: foundToken.index,
			end: foundToken.index + raw.length,
			raw,
			word,
			hasOp,
			seconds: parseDuration(word),
			lineBreakBefore: /[\r\n]/.test(command.slice(prevEnd, foundToken.index)),
		});
		prevEnd = foundToken.index + raw.length;
	}
	let tokenIdx = 0;
	for (const sleep of sleeps) {
		while (tokenIdx < tokens.length && tokens[tokenIdx].end <= sleep.start) tokenIdx++;
		if (tokenIdx >= tokens.length) break;
		const containing = tokens[tokenIdx];
		let total = 0;
		let any = false;
		let infinite = false;
		// 한 토큰을 구간에 넣어 보고, 구간이 끝났으면 true를 돌린다.
		const consider = (word: string, hasOp: boolean, seconds: number | undefined): boolean => {
			if (word === "") return hasOp;
			if (INFINITY_WORDS.has(word)) {
				infinite = true;
				return true;
			}
			if (seconds === undefined) return true;
			total += seconds;
			any = true;
			return hasOp;
		};
		let stopped = false;
		if (containing.end > sleep.end) {
			// sleep 단어가 토큰 중간에 있으면 그 토큰의 나머지가 구간의 첫 토큰이다.
			const rest = containing.raw.slice(sleep.end - containing.start);
			const { word, hasOp } = wordOf(rest);
			stopped = consider(word, hasOp, parseDuration(word));
		}
		if (!stopped) {
			for (let ti = tokenIdx + 1; ti < tokens.length; ti++) {
				const tok = tokens[ti];
				if (tok.lineBreakBefore) break;
				if (consider(tok.word, tok.hasOp, tok.seconds)) break;
			}
		}
		if (infinite) found.push("sleep infinity");
		else if (any && total > TIMEOUT_LIMIT) found.push("sleep " + total + "s");
	}
	return found;
}

/**
 * 명령어 위치 찾기: 앞쪽 `time` 키워드를 걷고(commandIndex는 건너뛰지
 * 않으므로) 단어 텍스트로 본다. 셸은 따옴표를 벗겨낸 뒤 해석하므로
 * `"-n"`도 여전히 옵션, `"gh"`도 여전히 명령어다.
 */
function dequotedCommandIndex(words: BashWord[]): { index: number; words: BashWord[] } {
	let ws = words;
	while (ws.length > 0 && baseName(ws[0].text) === "time") ws = ws.slice(1);
	const plain: BashWord[] = ws.map((w) => ({ text: w.text, quoted: false }));
	try {
		return { index: commandIndex(plain), words: ws };
	} catch {
		return { index: -1, words: ws };
	}
}

/**
 * env -S 전개: 셸은 따옴표를 벗겨낸 뒤 옵션을 보므로, 전개용 스캔은
 * 따옴표를 무시한다(`nice "-n" 5 env -S "..."`의 env를 찾지 못하면
 * 뒤따르는 gh 탐지가 통째로 빗나간다). 전개된 구조를 취하되, 살아남은
 * 원본 단어의 quoted 플래그는 앞·뒤 공통 부분 매칭으로 되살린다.
 */
function expandWords(words: BashWord[]): BashWord[] {
	const expanded = expandEnvSplitWords(words);
	if (expanded !== words) return expanded;
	const deq = words.map((w) => (w.quoted ? { ...w, quoted: false } : w));
	const probe = expandEnvSplitWords(deq);
	if (probe === deq) return words;
	let pre = 0;
	while (pre < words.length && pre < probe.length && words[pre].text === probe[pre].text) pre++;
	let postW = words.length - 1;
	let postP = probe.length - 1;
	while (postW >= pre && postP >= pre && words[postW].text === probe[postP].text) {
		postW--;
		postP--;
	}
	return [...words.slice(0, pre), ...probe.slice(pre, postP + 1), ...words.slice(postW + 1)];
}

/**
 * `watch` 명령 여부. 공유 파서로 각 세그먼트의 명령어 위치 단어를 본다:
 * 앞뒤 공백·탭·줄바꿈, `;` `&&` `||` `|` 뒤, `( ... )` 안, `do`/`then` 뒤,
 * 앞쪽 래퍼(`sudo`/`env`/`nice`/`time`/`nohup`/`timeout N`/`command` …)
 * 뒤의 whole-word watch가 오면 참이다. `xgh watch`, `echo watch` 같은
 * 인자 위치는 거짓이다. 셸이 다시 해석하는 층(치환·heredoc 본문·-c 코드
 * 등)은 재귀 검사한다. 절대 던지지 않는다.
 */
export function hasWatchCommand(command: string): boolean {
	if (typeof command !== "string" || command === "") return false;
	try {
		return watchCommandInLayers(command, 0);
	} catch {
		return false;
	}
}

function watchCommandInLayers(command: string, depth: number): boolean {
	if (depth > 10) return true;
	let segs: ReturnType<typeof parseBash>;
	try {
		segs = parseBash(command);
	} catch {
		return false;
	}
	for (let i = 0; i < segs.length; i++) {
		const seg = segs[i];
		let words: BashWord[];
		try {
			words = expandWords(seg.words.filter((w) => w.text.trim() !== ""));
		} catch {
			continue;
		}
		const { index, words: ws } = dequotedCommandIndex(words);
		if (index >= 0 && index < ws.length && baseName(ws[index].text) === "watch") return true;
		const layers: string[] = [...seg.substitutions];
		for (const h of seg.heredocs) layers.push(h.body);
		try {
			const prev = i > 0 ? segs[i - 1] : undefined;
			let piped = false;
			try {
				piped = isPipeBefore(command, segs, i);
			} catch {
				piped = false;
			}
			for (const c of reinterpCodes(seg, prev, piped, command)) layers.push(c);
		} catch {
			// 무시하고 직접 단어 판정으로 진행한다.
		}
		for (const body of layers) {
			if (body.trim() !== "" && watchCommandInLayers(body, depth + 1)) return true;
		}
	}
	return false;
}

/**
 * pwsh/powershell -Command 코드: reinterpCodes가 모르는 셸이라 직접 걷는다.
 * `-Command`/`-c` 뒤 첫 단어가 셸이 다시 해석하는 코드다(대소문자 구분 없음).
 */
function pwshCommandCode(ws: BashWord[], index: number): string | undefined {
	if (index < 0 || index >= ws.length) return undefined;
	const base = baseName(ws[index].text).toLowerCase();
	if (base !== "pwsh" && base !== "powershell") return undefined;
	for (let i = index + 1; i < ws.length; i++) {
		const t = ws[i].text;
		if (t === "--") continue;
		if (/^-/.test(t)) {
			const name = t.toLowerCase();
			if (name === "-command" || name === "-c") return ws[i + 1]?.text;
			continue;
		}
	}
	return undefined;
}

/**
 * `gh` 명령어가 watch 대기인 이유: 인자 하나가 (따옴표를 벗긴 값으로)
 * watch이면 `command`(`gh -R o/r run watch 1`, `gh run "watch" 1`), 같은
 * 세그먼트 원문에 `--watch`만 있으면 `flag`(`gh pr checks 57 --watch`)다.
 * 원인 문구는 둘을 구분해야 한다: `--watch`뿐인 명령을 `gh run watch`로
 * 부르면 틀린 원인을 알려주게 된다.
 */
type GhWatchKind = "command" | "flag";

/**
 * `gh`+`watch` 쌍의 파서 기반 탐지: `gh` 명령어의 인자 하나가 (따옴표를
 * 벗긴 값으로) watch이거나(`gh -R o/r run watch 1`, `gh run "watch" 1`),
 * 같은 세그먼트 원문에 `--watch`가 있으면(`gh pr checks 57 --watch`의
 * 동반 원인) 참이다. 인자 속 데이터(`git log --grep="gh run watch"`,
 * `echo gh run watch`)는 단어 하나가 통째로 watch가 아니므로 세지 않는다.
 * 셸이 다시 해석하는 층은 재귀 검사한다. 절대 던지지 않는다.
 */
export function hasGhWatchPair(command: string): boolean {
	return ghWatchPairKind(command) !== undefined;
}

/** hasGhWatchPair의 원인 구분: watch 인자(`command`)인지 `--watch`(`flag`)인지. */
function ghWatchPairKind(command: string): GhWatchKind | undefined {
	if (typeof command !== "string" || command === "") return undefined;
	try {
		return ghWatchKindInLayers(command, 0);
	} catch {
		return undefined;
	}
}

function ghWatchKindInLayers(command: string, depth: number): GhWatchKind | undefined {
	if (depth > 10) return "command";
	let flag = false;
	let segs: ReturnType<typeof parseBash>;
	try {
		segs = parseBash(command);
	} catch {
		return undefined;
	}
	for (let i = 0; i < segs.length; i++) {
		const seg = segs[i];
		let words: BashWord[];
		try {
			words = expandWords(seg.words.filter((w) => w.text.trim() !== ""));
		} catch {
			continue;
		}
		const { index, words: ws } = dequotedCommandIndex(words);
		if (index >= 0 && index < ws.length && baseName(ws[index].text) === "gh") {
			// 셸은 따옴표를 벗긴 뒤 인자를 넘기므로 값으로 비교한다: `gh run "watch" 1`의
			// watch도 watch다. 인자 하나가 통째로 watch인 경우만 세므로
			// `git log --grep="gh run watch"`(--grep=gh run watch 한 단어)는 걸리지 않는다.
			for (let q = index + 1; q < ws.length; q++) {
				if (ws[q].text === "watch") return "command";
			}
			if (seg.raw.includes(WATCH_FLAG)) flag = true;
		}
		const layers: string[] = [...seg.substitutions];
		for (const h of seg.heredocs) layers.push(h.body);
		try {
			const prev = i > 0 ? segs[i - 1] : undefined;
			let piped = false;
			try {
				piped = isPipeBefore(command, segs, i);
			} catch {
				piped = false;
			}
			for (const c of reinterpCodes(seg, prev, piped, command)) layers.push(c);
			const pwshCode = pwshCommandCode(ws, index);
			if (pwshCode !== undefined && pwshCode.trim() !== "") layers.push(pwshCode);
		} catch {
			// 무시하고 직접 단어 판정으로 진행한다.
		}
		for (const body of layers) {
			if (body.trim() === "") continue;
			const kind = ghWatchKindInLayers(body, depth + 1);
			if (kind === "command") return "command";
			if (kind === "flag") flag = true;
		}
	}
	return flag ? "flag" : undefined;
}

/** sleep 한 출현의 같은 구간 합계. */
interface SleepOccurrence {
	total: number;
	infinite: boolean;
}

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

/**
 * 텍스트 안 sleep 출현마다 같은 구간 합계를 구한다. commandCauses의
 * 구간 판정과 같은 스캔이다: 셸 연산자(`;` `&` `|` `)` 줄바꿈)를 만나거나
 * 기간으로 해석 안 되는 토큰을 만나면 그 출현의 구간이 끝나고, 숫자로
 * 해석되는 토큰이 없으면 그 출현은 건너뛴다. 인용 문자 제거·무한대
 * 단어·소수·지수 표기도 commandCauses와 같다.
 */
function sleepOccurrenceTotals(command: string): SleepOccurrence[] {
	const out: SleepOccurrence[] = [];
	const sleepAll = new RegExp(SLEEP_WORD_RE.source, "g");
	const sleeps: Array<{ start: number; end: number }> = [];
	let foundSleep: RegExpExecArray | null;
	while ((foundSleep = sleepAll.exec(command)) !== null) {
		sleeps.push({ start: foundSleep.index, end: foundSleep.index + foundSleep[0].length });
	}
	if (sleeps.length === 0) return out;
	interface SleepToken {
		start: number;
		end: number;
		raw: string;
		word: string;
		hasOp: boolean;
		seconds: number | undefined;
		lineBreakBefore: boolean;
	}
	const wordOf = (raw: string): { word: string; hasOp: boolean } => {
		const cut = raw.search(SLEEP_OP_RE);
		return {
			word: (cut === -1 ? raw : raw.slice(0, cut)).replace(QUOTE_CHARS_RE, ""),
			hasOp: cut !== -1,
		};
	};
	const tokens: SleepToken[] = [];
	const tokenRe = /\S+/g;
	let foundToken: RegExpExecArray | null;
	let prevEnd = 0;
	while ((foundToken = tokenRe.exec(command)) !== null) {
		const raw = foundToken[0];
		const { word, hasOp } = wordOf(raw);
		tokens.push({
			start: foundToken.index,
			end: foundToken.index + raw.length,
			raw,
			word,
			hasOp,
			seconds: parseDuration(word),
			lineBreakBefore: /[\r\n]/.test(command.slice(prevEnd, foundToken.index)),
		});
		prevEnd = foundToken.index + raw.length;
	}
	let tokenIdx = 0;
	for (const sleep of sleeps) {
		while (tokenIdx < tokens.length && tokens[tokenIdx].end <= sleep.start) tokenIdx++;
		if (tokenIdx >= tokens.length) break;
		const containing = tokens[tokenIdx];
		let total = 0;
		let any = false;
		let infinite = false;
		const consider = (word: string, hasOp: boolean, seconds: number | undefined): boolean => {
			if (word === "") return hasOp;
			if (INFINITY_WORDS.has(word)) {
				infinite = true;
				return true;
			}
			if (seconds === undefined) return true;
			total += seconds;
			any = true;
			return hasOp;
		};
		let stopped = false;
		if (containing.end > sleep.end) {
			const rest = containing.raw.slice(sleep.end - containing.start);
			const { word, hasOp } = wordOf(rest);
			stopped = consider(word, hasOp, parseDuration(word));
		}
		if (!stopped) {
			for (let ti = tokenIdx + 1; ti < tokens.length; ti++) {
				const tok = tokens[ti];
				if (tok.lineBreakBefore) break;
				if (consider(tok.word, tok.hasOp, tok.seconds)) break;
			}
		}
		if (infinite) out.push({ total, infinite: true });
		else if (any) out.push({ total, infinite: false });
	}
	return out;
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

/**
 * 명령 안 포그라운드 sleep 기간 총합(초). 각 sleep 출현의 같은 구간
 * infinity/inf가 포그라운드에 하나라도 있으면 Infinity를 돌린다.
 * 30초 이하 출현도 총합에는 들어간다. 백그라운드 원소의 sleep은 세지
 * 않는다. 폴링 루프(`while true; do ... sleep 30; ... done` 처럼 구간이
 * 쪼개져 있어도 총합이 크면) 판정에 쓴다. 루프 본문의 sleep은 반복
 * 횟수만큼 곱한다(for-in 리터럴 목록·중괄호 범위·리터럴 seq·C 스타일
 * 리터럴 조건). while/until처럼 횟수를 모르면 Infinity이고, 통째로
 * 백그라운드인 루프(`for ...; done &`)의 sleep은 세지 않는다.
 */
export function totalSleepSeconds(command: string): number {
	if (typeof command !== "string" || command === "") return 0;
	try {
		const stripped = stripShellComments(command);
		if (stripped.replace(/[\s]+$/, "") === "") return 0;
		const { units, waits, segs, offsets, groups } = analyzeBackground(stripped);
		const detached = segs.map(() => false);
		for (const u of units) {
			if (u.first < 0) continue;
			for (let k = u.first; k <= u.last; k++) {
				const end = offsets[k] >= 0 ? offsets[k] + segs[k].length : u.end;
				detached[k] =
					(u.amp || u.inGroup || segmentInBackgroundGroup(groups, offsets, segs, k) || unitRunsDetached(segs[k])) &&
					!waits.some((w) => w > end);
			}
		}
		// `done`이 백그라운드로 분리된 루프는 본문 전체가 백그라운드다.
		const loops = scanLoops(segs).map((l) => ({ ...l, backgrounded: detached[l.end] === true }));
		let total = 0;
		for (const u of units) {
			if (u.first < 0) {
				// 위치를 못 잡은 덩어리(방어): 포그라운드로 보고 센다.
				for (const o of sleepOccurrenceTotals(u.firstSeg)) {
					if (o.infinite) return Infinity;
					total += o.total;
				}
				continue;
			}
			for (let k = u.first; k <= u.last; k++) {
				if (detached[k]) continue;
				const enclosing = loops.filter((l) => l.start <= k && k <= l.end);
				if (enclosing.some((l) => l.backgrounded)) continue;
				let mult = 1;
				for (const l of enclosing) mult *= l.count;
				for (const o of sleepOccurrenceTotals(segs[k])) {
					if (o.infinite) return Infinity;
					if (o.total === 0) continue;
					if (!Number.isFinite(mult)) return Infinity;
					total += o.total * mult;
				}
			}
		}
		return total;
	} catch {
		return 0;
	}
}

/**
 * 포그라운드 대기 원인. 설명과 무관하게 경고할 것이면 문자열로 돌린다:
 * gh+watch 쌍(파서 기반: gh 명령어+watch), --watch(원문), watch 명령(파서
 * 기반), sleep 총합 120초 초과(포그라운드만, 또는 무한대 — `sleep
 * infinity`나 while/until 루프), tool timeout 300 초과, timeout 래퍼 300 초과.
 * 해당 없으면 undefined.
 */
export function findAlwaysBlockCause(command: unknown, timeout: unknown): string | undefined {
	try {
		if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > FOREGROUND_TIMEOUT_LIMIT) {
			return `timeout ${timeout}s (limit ${FOREGROUND_TIMEOUT_LIMIT}s, foreground wait)`;
		}
		if (typeof command !== "string" || command === "") return undefined;
		const causes: string[] = [];
		try {
			// `gh ... --watch`뿐인 명령은 아래 commandCauses 필터가 `gh pr checks --watch`로
			// 세므로, `gh run watch`는 실제 watch 인자가 있을 때만 원인이다.
			if (ghWatchPairKind(command) === "command") causes.push("gh run watch");
		} catch {
			// 방어적으로 fail-open.
		}
		try {
			const raw = commandCauses(command);
			causes.push(...raw.filter((c) => c === "gh pr checks --watch"));
		} catch {
			// 방어적으로 fail-open.
		}
		if (hasWatchCommand(command)) {
			if (!causes.includes("watch command")) causes.push("watch command");
		}
		let wrapper: number | undefined;
		try {
			wrapper = timeoutWrapperSeconds(command);
		} catch {
			wrapper = undefined;
		}
		if (wrapper !== undefined && wrapper > FOREGROUND_TIMEOUT_LIMIT) {
			causes.push(`timeout ${wrapper}s wrapper (limit ${FOREGROUND_TIMEOUT_LIMIT}s, foreground wait)`);
		}
		let total = 0;
		try {
			total = totalSleepSeconds(command);
		} catch {
			total = 0;
		}
		if (total === Infinity) causes.push("infinite sleep total (foreground wait: sleep infinity or infinite loop)");
		else if (total > SLEEP_ALWAYS_TOTAL) causes.push(`sleep total ${total}s (limit ${SLEEP_ALWAYS_TOTAL}s, foreground wait)`);
		return causes.length > 0 ? causes.join(", ") : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 긴 호출 원인. 하나라도 참이면 문자열로 돌린다:
 * input.timeout이 숫자이고 30 초과 / timeout 래퍼 30 초과 /
 * 원문에 gh·watch 단어가 둘 다 있음 / 원문에 --watch 있음 /
 * 각 sleep 단어 뒤 같은 구간 안 기간 합계가 30 초과(또는 infinity/inf).
 * 숫자로 해석되는 토큰이 없으면 원인 아님. 해당 없으면 undefined.
 * commandCauses는 원문 그대로 보므로 따옴표·주석 안 문자열도 긴 호출로 본다
 * (의도적 오탐: explain-first에서는 설명 한 줄이면 경고하지 않고, 포그라운드 대기 규칙은 제외).
 */
export function findLongcallCause(command: unknown, timeout: unknown): string | undefined {
	const causes: string[] = [];
	if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > TIMEOUT_LIMIT) {
		causes.push(`timeout ${timeout}s (limit ${TIMEOUT_LIMIT}s)`);
	}
	if (typeof command === "string" && command !== "") {
		try {
			const wrapper = timeoutWrapperSeconds(command);
			if (wrapper !== undefined && wrapper > TIMEOUT_LIMIT) {
				causes.push(`timeout ${wrapper}s wrapper (limit ${TIMEOUT_LIMIT}s)`);
			}
		} catch {
			// 래퍼 파싱 실패는 무시하고 원문 매칭으로 진행한다.
		}
		try {
			causes.push(...commandCauses(command));
		} catch {
			// 원문 매칭은 던지지 않지만, 방어적으로 fail-open.
		}
	}
	return causes.length > 0 ? causes.join(", ") : undefined;
}

/** 세션 항목에서 메시지를 꺼낸다: 래퍼({type:"message",message}) 또는 메시지 객체 자체. */
function messageOfEntry(entry: unknown): unknown {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const rec = entry as Record<string, unknown>;
	if (rec.type === "message") return rec.message;
	if (rec.type !== undefined) return undefined;
	if (typeof rec.role === "string") return entry;
	return undefined;
}

/** toolCall 블록의 호출 id: pi 버전에 따라 id/toolCallId/callId. */
function callIdOf(block: Record<string, unknown>): string | undefined {
	for (const key of ["id", "toolCallId", "callId"]) {
		const v = block[key];
		if (typeof v === "string" && v !== "") return v;
	}
	return undefined;
}

/**
 * assistant 메시지에서 순서대로 블록을 꺼낸다. text와 toolCall만 남기고
 * thinking 등은 버린다. assistant가 아니면 undefined.
 */
export function contentBlocks(message: unknown): LongcallBlockEntry[] | undefined {
	if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
	const rec = message as Record<string, unknown>;
	if (rec.role !== "assistant") return undefined;
	const out: LongcallBlockEntry[] = [];
	if (typeof rec.content === "string") {
		out.push({ kind: "text", text: rec.content });
		return out;
	}
	if (!Array.isArray(rec.content)) return out;
	for (const block of rec.content) {
		if (block == null || typeof block !== "object" || Array.isArray(block)) continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string") {
			out.push({ kind: "text", text: b.text });
		} else if ((b.type === "toolCall" || b.type === "tool_call") && typeof b.name === "string") {
			const entry: LongcallBlockEntry = { kind: "toolcall", text: "" };
			const id = callIdOf(b);
			if (id !== undefined) entry.id = id;
			out.push(entry);
		}
	}
	return out;
}

/**
 * 현재 메시지에서 한 호출의 설명을 꺼낸다: 그 호출보다 앞에 있는 텍스트
 * 블록을 모두 잇는다. 앞선 tool call보다 더 앞에 있는 텍스트도 같은
 * 응답의 설명으로 친다. 호출 뒤 텍스트는 세지 않는다. id가 없으면 호출
 * 위치를 알 수 없으므로 메시지 전체 텍스트로 본다.
 * 호출을 찾지 못하면 undefined(판정 근거 없음 → fail-open).
 */
export function textBeforeCall(blocks: LongcallBlockEntry[], toolCallId?: string): string | undefined {
	if (blocks.length === 0) return undefined;
	if (toolCallId == null) {
		return blocks
			.filter((b) => b.kind === "text")
			.map((b) => b.text)
			.join("\n");
	}
	const idx = blocks.findIndex((b) => b.kind === "toolcall" && b.id === toolCallId);
	if (idx === -1) return undefined;
	return blocks
		.slice(0, idx)
		.filter((b) => b.kind === "text")
		.map((b) => b.text)
		.join("\n");
}

/**
 * 중첩 호출의 부모 후보 id들(가까운 순). 명시된 parentToolCallId를 먼저,
 * 없으면 toolCallId의 "<부모>/<n>" 형태에서 부모를 꺼낸다. 부모 자체가
 * 중첩이면("<조부모>/<n>/<m>") 조상까지 차례로 후보에 넣는다.
 */
export function parentCallIds(toolCallId?: string, parentToolCallId?: string): string[] {
	const out: string[] = [];
	const pushChain = (id?: string): void => {
		let cur = id;
		while (cur) {
			if (!out.includes(cur)) out.push(cur);
			const slash = cur.lastIndexOf("/");
			if (slash <= 0) break;
			cur = cur.slice(0, slash);
		}
	};
	if (parentToolCallId) pushChain(parentToolCallId);
	if (toolCallId) {
		const slash = toolCallId.lastIndexOf("/");
		if (slash > 0) pushChain(toolCallId.slice(0, slash));
	}
	return out;
}

/**
 * 한 호출의 설명 텍스트: 호출 자체를 찾으면 그 앞 텍스트, 못 찾으면 부모
 * 호출 앞 텍스트로 판정한다. 결정: 같은 부모 아래 연속된 긴 중첩 호출은
 * 부모 앞 설명 하나를 공유한다 — 중첩 호출 사이에는 새 assistant 텍스트가
 * 낄 수 없고, 부모 호출이 이미 그 응답에서 설명된 셈이기 때문이다.
 * 부모도 못 찾으면 undefined(판정 근거 없음 → fail-open).
 */
function explanationForCall(
	blocks: LongcallBlockEntry[],
	toolCallId?: string,
	parentToolCallId?: string,
): string | undefined {
	const own = textBeforeCall(blocks, toolCallId);
	if (own !== undefined) return own;
	for (const parentId of parentCallIds(toolCallId, parentToolCallId)) {
		const inherited = textBeforeCall(blocks, parentId);
		if (inherited !== undefined) return inherited;
	}
	return undefined;
}

/** 브랜치의 마지막 assistant 메시지 블록. 없으면 undefined. */
export function lastAssistantBlocks(branch: unknown): LongcallBlockEntry[] | undefined {
	if (!Array.isArray(branch)) return undefined;
	let found: LongcallBlockEntry[] | undefined;
	for (const entry of branch) {
		const blocks = contentBlocks(messageOfEntry(entry));
		if (blocks !== undefined) found = blocks;
	}
	return found;
}

/** 브랜치 폴백: 마지막 assistant 메시지에서 호출(또는 부모 호출) 앞 텍스트를 찾는다. */
export function textBeforeCallFromBranch(
	branch: unknown,
	toolCallId?: string,
	parentToolCallId?: string,
): string | undefined {
	const blocks = lastAssistantBlocks(branch);
	if (blocks === undefined) return undefined;
	return explanationForCall(blocks, toolCallId, parentToolCallId);
}

/**
 * 확정 메시지 반영: assistant면 블록을 통째로 교체하고, user면 턴이 바뀌었으므로
 * 비운다. toolResult 등은 손대지 않는다(같은 턴의 다음 호출도 앞선 설명을 본다).
 */
export function noteAssistantMessage(state: LongcallGateState, message: unknown): boolean {
	if (!message || typeof message !== "object" || Array.isArray(message)) return false;
	const role = (message as Record<string, unknown>).role;
	if (role === "user") {
		state.blocks = [];
		return false;
	}
	const blocks = contentBlocks(message);
	if (blocks === undefined) return false;
	state.blocks = blocks;
	return true;
}

/** text_delta 이어붙이기: 마지막이 텍스트면 잇고, 아니면 새 텍스트 블록. */
export function noteAssistantDelta(state: LongcallGateState, delta: unknown): void {
	if (typeof delta !== "string" || delta === "") return;
	const last = state.blocks[state.blocks.length - 1];
	if (last && last.kind === "text") last.text += delta;
	else state.blocks.push({ kind: "text", text: delta });
}

/** 새 메시지가 시작되면 추적을 비운다. */
export function beginMessage(state: LongcallGateState): void {
	state.blocks = [];
}

/**
 * bash 긴 호출 게이트. 대상 도구가 아니거나 긴 호출이 아니면 허용.
 * 백그라운드(`&` 꼬리·setsid)면 항상 허용한다. 포그라운드 대기
 * (watch 계열·sleep 합계 120초 초과·timeout 300초 초과)은 설명과 무관하게
 * 경고 사유를 돌리고 백그라운드 패턴을 안내한다. 나머지는 같은 응답의 호출 앞 설명
 * (공백 제외 10자 이상)이 있을 때만 경고하지 않는다. 설명 근거를 못 찾으면
 * 경고하지 않는다(fail-open). 절대 던지지 않는다.
 */
export function gateToolCall(
	toolName: string,
	input: unknown,
	state: LongcallGateState,
	opts: { toolCallId?: string; parentToolCallId?: string; branch?: unknown } = {},
): LongcallBlock | undefined {
	try {
		if (toolName !== "bash") return undefined;
		const rec =
			input != null && typeof input === "object" && !Array.isArray(input)
				? (input as Record<string, unknown>)
				: {};
		if (typeof rec.command === "string" && isBackgrounded(rec.command)) return undefined;
		const always = findAlwaysBlockCause(rec.command, rec.timeout);
		if (always) {
			const cmdText = typeof rec.command === "string" ? rec.command : "";
			return { cause: always, reason: buildBackgroundReason(always, cmdText) };
		}
		const cause = findLongcallCause(rec.command, rec.timeout);
		if (!cause) return undefined;
		let expl = explanationForCall(state.blocks, opts.toolCallId, opts.parentToolCallId);
		if (expl === undefined) {
			expl = textBeforeCallFromBranch(opts.branch, opts.toolCallId, opts.parentToolCallId);
		}
		if (expl === undefined) return undefined;
		if (nonSpaceLength(expl) >= EXPLAIN_MIN) return undefined;
		return { cause, reason: buildReason(cause) };
	} catch {
		return undefined;
	}
}
