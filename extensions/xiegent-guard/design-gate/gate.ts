/**
 * Xiegent design-gate pure logic (no pi imports; wired up in index.ts).
 *
 * Design files (globs in <root>/.pi/design-gate.json) cannot be edited until the
 * USER approves: the user types the approve/skip phrase in chat (or picks it via
 * ask_user) and the approval, with an expiry, is kept in the main pi process's
 * environment (ENV_KEY). v1 kept it in a file guarded by blocking bash commands
 * that named it; an agent split the string in the shell and could have forged
 * it. The LLM's bash runs in a child process and cannot change its parent's env,
 * and sub-agents inherit the env when they are spawned.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { globToRegExp } from "../../shared/glob.ts";
import { DESIGN_GATE_DIRS } from "../../shared/platform.ts";

export interface DesignGateConfig {
	paths: string[];
	exclude?: string[];
	approvePhrase?: string;
	skipPhrase?: string;
	ttlHours?: number;
	skipTtlHours?: number;
	figmaPage?: string;
}

export interface Approval {
	kind: "approve" | "skip";
	at: number;
	expiresAt: number;
	text: string;
}

export const DEFAULTS: {
	approvePhrase: "디자인 승인";
	skipPhrase: "디자인 생략";
	ttlHours: 6;
	skipTtlHours: 1;
	figmaPage: "Design proposals";
} = {
	approvePhrase: "디자인 승인",
	skipPhrase: "디자인 생략",
	ttlHours: 6,
	skipTtlHours: 1,
	figmaPage: "Design proposals",
};

/** Project config by config file path, re-read only when the file's mtime changes. */
const configCache = new Map<string, { mtimeMs: number; found: { config: DesignGateConfig; root: string } | undefined }>();

function parseConfigFile(cfgPath: string, root: string): { config: DesignGateConfig; root: string } | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const config = parsed as DesignGateConfig;
	if (!Array.isArray(config.paths)) return undefined;
	const nonEmpty = config.paths.some((p) => typeof p === "string" && p.length > 0);
	if (!nonEmpty) return undefined;
	return { config, root };
}

/**
 * Walk up from cwd to the first dir containing .pi/design-gate.json.
 * root is that dir. Undefined when none is found, the JSON is invalid,
 * or there is no non-empty paths array.
 */
export function loadConfig(cwd: string): { config: DesignGateConfig; root: string } | undefined {
	let dir = path.resolve(cwd);
	while (true) {
		const cfgPath = path.join(dir, ".pi", "design-gate.json");
		let mtimeMs: number | undefined;
		try {
			const st = fs.statSync(cfgPath);
			if (st.isFile()) mtimeMs = st.mtimeMs;
		} catch {
			mtimeMs = undefined;
		}
		if (mtimeMs !== undefined) {
			const hit = configCache.get(cfgPath);
			if (hit && hit.mtimeMs === mtimeMs) return hit.found;
			const found = parseConfigFile(cfgPath, dir);
			configCache.set(cfgPath, { mtimeMs, found });
			return found;
		}
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

// Glob matching is shared with warden and reads (see extensions/shared/glob.ts); re-exported for existing importers.
export { globToRegExp };

/**
 * relPath is posix, relative to root. True when it matches any paths glob
 * and no exclude glob. False for paths starting with '..'.
 */
export function isDesignPath(config: DesignGateConfig, relPath: string): boolean {
	if (relPath === "" || relPath.startsWith("..")) return false;
	const paths = Array.isArray(config.paths) ? config.paths : [];
	const matched = paths.some((g) => typeof g === "string" && g !== "" && globToRegExp(g).test(relPath));
	if (!matched) return false;
	const exclude = Array.isArray(config.exclude) ? config.exclude : [];
	return !exclude.some((g) => typeof g === "string" && g !== "" && globToRegExp(g).test(relPath));
}

const norm = (s: string): string => s.replace(/\s+/g, "");

/** 초성 19자. */
const CHOSEONG = ["ㄱ", "ㄲ", "ㄴ", "ㄷ", "ㄸ", "ㄹ", "ㅁ", "ㅂ", "ㅃ", "ㅅ", "ㅆ", "ㅇ", "ㅈ", "ㅉ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ"];
/** 중성 21자. */
const JUNGSEONG = ["ㅏ", "ㅐ", "ㅑ", "ㅒ", "ㅓ", "ㅔ", "ㅕ", "ㅖ", "ㅗ", "ㅘ", "ㅙ", "ㅚ", "ㅛ", "ㅜ", "ㅝ", "ㅞ", "ㅟ", "ㅠ", "ㅡ", "ㅢ", "ㅣ"];
/** 종성 28칸(0=없음). 복합 종성은 한 토큰으로 본다. */
const JONGSEONG = ["", "ㄱ", "ㄲ", "ㄳ", "ㄴ", "ㄵ", "ㄶ", "ㄷ", "ㄹ", "ㄺ", "ㄻ", "ㄼ", "ㄽ", "ㄾ", "ㄿ", "ㅀ", "ㅁ", "ㅂ", "ㅄ", "ㅅ", "ㅆ", "ㅇ", "ㅈ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ"];

/** 한 음절을 자모 문자 배열로 푼다. `생략`→`새얅` 같은 오타를 잡는다. */
function jamoCharsOf(s: string): string[] {
	const out: string[] = [];
	for (const ch of s) {
		const code = ch.codePointAt(0) ?? 0;
		if (code >= 0xac00 && code <= 0xd7a3) {
			const o = code - 0xac00;
			out.push(CHOSEONG[Math.floor(o / 588)], JUNGSEONG[Math.floor((o % 588) / 28)]);
			const jong = JONGSEONG[o % 28];
			if (jong !== "") out.push(jong);
		} else {
			out.push(ch);
		}
	}
	return out;
}

/** 편집 거리(Levenshtein). 짧은 승인어 비교용. */
function editDistance(a: string[], b: string[]): number {
	const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
	for (let i = 0; i <= a.length; i++) dp[i][0] = i;
	for (let j = 0; j <= b.length; j++) dp[0][j] = j;
	for (let i = 1; i <= a.length; i++) {
		for (let j = 1; j <= b.length; j++) {
			dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
		}
	}
	return dp[a.length][b.length];
}

/**
 * `디자인` 뒤 두 글자의 오타 판정: 자모 거리 기준.
 * - 자모 1개 차이(`승은`→`승인`)는 단일 자모 오타로 본다.
 * - 자모 2개 차이는 두 음절에 분산된 경우만(`새얅`→`생략`: 종성 탈락 + 초성·종성 교체) 오타로 본다.
 *   한 음절에 몰린 자모-2 차이(`시인`→`승인`)는 다른 단어이므로 거부한다.
 * 실측: 새얅/생략=2, 승은/승인=1, 확인/승인=3, 승계/승인=3, 시인/승인=2.
 * 이전의 음절-거리(<=1) 규칙은 확인·승계·시인을 오탐했으므로 삭제했다.
 */
function isTypoOf(candidate: string, target: string): boolean {
	if (candidate === target) return true;
	if (candidate.length !== target.length) return false;
	const jamo = editDistance(jamoCharsOf(candidate), jamoCharsOf(target));
	if (jamo <= 1) return true;
	return jamo <= 2 && editDistance([...candidate], [...target]) >= 2;
}

/**
 * 정식 문구 포함(canonical containment) 판정용 긍정 꼬리 허용 목록(allow-list). 공백 제거 문자열 기준.
 * 부정어를 하나씩 빼는 방식은 `디자인 승인 안 했어`·`디자인 생략 안 할게`처럼 목록에 없는
 * 거절·상태 서술을 계속 통과시켰다. 그래서 문구 뒤 같은 문장이 아래 꼬리 중 하나일 때만 승인·스킵으로
 * 본다: 없음·해·해줘·해요·합니다·할게·할게요·했어·가자·하고진행해·진행해. `안 할게`·`안 했어`는
 * 꼬리가 `안할게`·`안했어`가 되어 거부된다. 문구 앞(같은 문장)에 아직·안·못·전·말고·없이 있어도
 * 거부한다(`아직 디자인 승인 전이야`). `B방식으로, 디자인 승인`은 받는다. 구두점(. ! ? ~) 뒤의 다음
 * 문장은 판정하지 않는다(`디자인 승인! 진행해`). 통과하는 위치가 하나라도 있으면 참(`취소. 디자인 승인`).
 */
const CANON_AFFIRMATIVE_TAILS = new Set(["", "해", "해줘", "해요", "합니다", "할게", "할게요", "했어", "가자", "하고진행해", "진행해"]);

/** 문구 앞 같은 문장에 있으면 승인이 아니라 거절·상태·계획 서술로 보는 말. */
const CANON_LEAD_REJECT_RE = /아직|안|못|전|말고|없/;
/** 문장 경계로 쓰는 구두점. */
const SENTENCE_SEPARATORS = [".", "!", "?", "~"];

/** `at` 이후 첫 문장 경계 위치(없으면 문자열 끝). */
function sentenceEnd(hay: string, at: number): number {
	let end = hay.length;
	for (const sep of SENTENCE_SEPARATORS) {
		const j = hay.indexOf(sep, at);
		if (j >= 0 && j < end) end = j;
	}
	return end;
}

/** `at` 이전 마지막 문장 경계 다음 위치(없으면 0). */
function sentenceStart(hay: string, at: number): number {
	let start = 0;
	for (const sep of SENTENCE_SEPARATORS) {
		const j = hay.lastIndexOf(sep, at - 1);
		if (j + 1 > start) start = j + 1;
	}
	return start;
}

/** 정식 문구가 긍정 형태(허용 꼬리, 깨끗한 도입부)로 쓰였는지. 통과하는 위치가 하나라도 있으면 참. */
function canonicalAllowed(hay: string, phrase: string): boolean {
	if (phrase === "") return false;
	let idx = hay.indexOf(phrase);
	while (idx >= 0) {
		const afterIdx = idx + phrase.length;
		const tail = hay.slice(afterIdx, sentenceEnd(hay, afterIdx));
		const lead = hay.slice(sentenceStart(hay, idx), idx);
		if (CANON_AFFIRMATIVE_TAILS.has(tail) && !CANON_LEAD_REJECT_RE.test(lead)) return true;
		idx = hay.indexOf(phrase, idx + 1);
	}
	return false;
}

/**
 * 부정·조건·질문 표현 (공백 제거된 문자열에 적용). 있으면 승인도 스킵도 아니다.
 * `디자인 생략하지 마`·`생략하지 말고 디자인해`·`확정되면`·`디자인 생략 여부를 물어봐`·
 * `디자인 생략할까?`·`디자인 스킵 안 돼`는 스킵도 승인도 아니다.
 */
const NEGATION_RE = /하지|말고|말아|지마|않|마라|마세요|안돼|안됨|되면|하면|나중에|여부|할까|해야|물어|어때|되나|해도될까|\?/;

/** 영문 부정·질문 표현 (소문자로 바꾼 원문에 적용). */
const EN_NEGATION_RE = /\bno\b|\bnot\b|\bnever\b|\bwhether\b|don't|\bdo\s+not\b|\?/;

/** `디자인` 바로 뒤(조사 한 글자 허용)에 오면 스킵으로 보는 말. */
const SKIP_AFTER_DESIGN = ["생략", "스킵", "건너뛰", "없이", "필요없"];
/** `디자인` 바로 뒤(조사 한 글자 허용)에 오면 승인으로 보는 말. */
const APPROVE_AFTER_DESIGN = ["승인", "좋아", "오케이", "확정", "ok"];
/** 키워드 뒤에 붙을 수 있는 짧은 명령형 꼬리. `진행`은 기존 `디자인 없이 진행` 스킵 판정을 유지하려고 포함한다. */
const TAIL_RE = /^(?:해줘|해요|할게|해도돼|하고진행해|진행해|진행|해)?[.,!~…]*$/;
/** 흔한 활용형이라 키워드+꼬리로 안 떨어지는 나머지 통째 집합. */
const SKIP_FULL_REST = new Set(["건너뛰기", "건너뛰어", "필요없어", "필요없다", "필요없음"]);
const APPROVE_FULL_REST = new Set(["좋아요"]);
/** `디자인` 뒤에 붙어도 되는 조사. */
const PARTICLE_RE = /^(?:은|는|이|가|을|를|도|요)/;

/** exact(텔레그램 첫 줄) 판정용 나머지 통째 비교 집합. */
const SKIP_EXACT_REST = new Set(["생략", "스킵", "건너뛰기", "건너뛰어", "없이", "필요없", "필요없어", "필요없다", "필요없음"]);
const APPROVE_EXACT_REST = new Set(["승인", "좋아", "오케이", "확정", "ok"]);

/**
 * `디자인`으로 시작하는 짧은 명령형 메시지의 나머지 판정: 키워드 자체·흔한 활용형·
 * 키워드+꼬리·앞 두 글자 오타+꼬리만 참. 꼬리 뒤에 다른 말이 붙으면 거짓.
 */
function matchRest(after: string, words: string[], full: Set<string>, typoTarget: string): boolean {
	if (full.has(after)) return true;
	for (const w of words) {
		if (after === w || (after.startsWith(w) && TAIL_RE.test(after.slice(w.length)))) return true;
	}
	return after.length >= 2 && TAIL_RE.test(after.slice(2)) && isTypoOf(after.slice(0, 2), typoTarget);
}

/**
 * Whitespace-insensitive contains: approvePhrase -> approve (expiresAt =
 * now + ttlHours h), else skipPhrase -> skip (skipTtlHours). text is the
 * first 200 chars. A bare '승인' without '디자인' is NOT an approval.
 *
 * 부정·조건·질문 표현(한글 NEGATION_RE, 영문 EN_NEGATION_RE)이 있으면 설정 문구 포함까지
 * 포함해 승인도 스킵도 아니다. 자연어 변형·오타·영문은 `디자인`으로 시작하는 짧은 명령형
 * 메시지 전체가 키워드(+허용 꼬리)일 때만 받는다: `디자인` 바로 뒤(조사 한 글자 허용)가
 * 스킵 말(생략·스킵·건너뛰·없이·필요없)이나 승인 말(승인·좋아·ok·오케이·확정)이거나, 앞 두
 * 글자가 `생략`/`승인`의 오타(자모 기준, 예: `디자인 새얅`)면 같은 뜻으로 본다. 영문은
 * `skip design`·`design skip`·`approve design`·`design approved`·`design ok`가 메시지 전체일
 * 때만 받는다. 설정 승인/스킵 문구의 정확 포함은 예전처럼 문장 어디서든 받는다
 * (`B방식으로, 디자인 승인`). 단, 정식 문구 포함도 문구부터 문장 끝까지에
 * CANON_AFFIRMATIVE_TAILS 허용 목록을 따른다(문구 뒤 같은 문장이 긍정 꼬리가 아니거나 앞에 아직·안·못·전이 있으면
 * 승인·스킵이 아니다.
 */
export function parseApproval(text: string, config: DesignGateConfig, now: number): Approval | undefined {
	const hay = norm(text);
	const approveNorm = norm(config.approvePhrase ?? "") || norm(DEFAULTS.approvePhrase);
	const skipNorm = norm(config.skipPhrase ?? "") || norm(DEFAULTS.skipPhrase);
	if (NEGATION_RE.test(hay) || EN_NEGATION_RE.test(text.toLowerCase())) return undefined;
	const approve = (): Approval => {
		const ttl = config.ttlHours ?? DEFAULTS.ttlHours;
		return { kind: "approve", at: now, expiresAt: now + ttl * 3600_000, text: text.slice(0, 200) };
	};
	const skip = (): Approval => {
		const ttl = config.skipTtlHours ?? DEFAULTS.skipTtlHours;
		return { kind: "skip", at: now, expiresAt: now + ttl * 3600_000, text: text.slice(0, 200) };
	};
	if (approveNorm !== "" && canonicalAllowed(hay, approveNorm)) return approve();
	if (skipNorm !== "" && canonicalAllowed(hay, skipNorm)) return skip();
	const hayLower = hay.toLowerCase();
	if (hayLower.startsWith("디자인")) {
		const after = hayLower.slice(3).replace(PARTICLE_RE, "");
		if (matchRest(after, APPROVE_AFTER_DESIGN, APPROVE_FULL_REST, "승인")) return approve();
		if (matchRest(after, SKIP_AFTER_DESIGN, SKIP_FULL_REST, "생략")) return skip();
	}
	const en = text.toLowerCase().replace(/\s+/g, " ").trim().replace(/[.,!~…]+$/, "");
	if (/^(?:skip design|design skip)$/.test(en)) return skip();
	if (/^(?:approve design|design approved?|design ok)$/.test(en)) return approve();
	return undefined;
}

/**
 * 텔레그램 첫 줄 같은 exact 판정: 한 줄 전체가 승인/스킵 문구여야 한다.
 * `디자인 생략 해줘`·`B방식, 디자인 승인`처럼 앞뒤가 붙으면 인정하지 않는다.
 * 자연어 변형(`디자인 스킵`·`skip design` 등)과 `디자인` 뒤 한 단어 오타(`디자인 새얅`)는
 * 정확히 그 한 줄일 때만 받는다.
 */
export function parseApprovalExact(line: string, config: DesignGateConfig, now: number): Approval | undefined {
	const trimmed = line.trim();
	if (trimmed === "") return undefined;
	const approve = (): Approval => {
		const ttl = config.ttlHours ?? DEFAULTS.ttlHours;
		return { kind: "approve", at: now, expiresAt: now + ttl * 3600_000, text: trimmed.slice(0, 200) };
	};
	const skip = (): Approval => {
		const ttl = config.skipTtlHours ?? DEFAULTS.skipTtlHours;
		return { kind: "skip", at: now, expiresAt: now + ttl * 3600_000, text: trimmed.slice(0, 200) };
	};
	if (trimmed === (config.approvePhrase || DEFAULTS.approvePhrase)) return approve();
	if (trimmed === (config.skipPhrase || DEFAULTS.skipPhrase)) return skip();
	const lower = norm(trimmed).toLowerCase();
	if (lower === "skipdesign" || lower === "designskip") return skip();
	if (["approvedesign", "designapprove", "designok", "okdesign"].includes(lower)) return approve();
	if (!lower.startsWith("디자인")) return undefined;
	const rest = lower.slice(3);
	if (SKIP_EXACT_REST.has(rest) || (rest.length === 2 && isTypoOf(rest, "생략"))) return skip();
	if (APPROVE_EXACT_REST.has(rest) || (rest.length === 2 && isTypoOf(rest, "승인"))) return approve();
	return undefined;
}

/** Env var (on the main pi process) holding the JSON-encoded approval. */
export const ENV_KEY: "XIEGENT_DESIGN_APPROVAL" = "XIEGENT_DESIGN_APPROVAL";

/** JSON-encode an approval for the env. */
export function encodeApproval(a: Approval): string {
	return JSON.stringify(a);
}

/** Undefined when missing, corrupt, wrong shape, or now >= expiresAt. */
export function decodeApproval(raw: string | undefined, now: number): Approval | undefined {
	if (typeof raw !== "string" || raw === "") return undefined;
	let v: unknown;
	try {
		v = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
	const o = v as Record<string, unknown>;
	if (o.kind !== "approve" && o.kind !== "skip") return undefined;
	if (typeof o.at !== "number" || typeof o.expiresAt !== "number" || typeof o.text !== "string") return undefined;
	if (now >= (o.expiresAt as number)) return undefined;
	return { kind: o.kind as "approve" | "skip", at: o.at as number, expiresAt: o.expiresAt as number, text: o.text as string };
}

/**
 * The gate config and this extension's own source are gated like design files,
 * so neither can be edited to switch the gate off without the user's approval.
 * The group entry xiegent-guard/index.ts is protected too: it decides whether the
 * design-gate sub loads at all.
 * relPath is posix (relative to the config root or the cwd) or absolute.
 * The comparison is always case-insensitive: on a case-insensitive FS (Windows,
 * default macOS) `extensions/XIEGENT-GUARD/INDEX.TS` is the same file, and
 * over-protecting a distinct upper-case file on a case-sensitive FS is harmless
 * while a bypass is not.
 * A hard link (`ln gate.ts elsewhere/foo.ts`) has a path of its own, so these
 * string checks miss it; the file identity check (isProtectedFileIdentity) below
 * covers it.
 * Scope: only this config, the design-gate files and the guard group entry are
 * protected. Adding shared/*.ts or the other group entries would put ordinary
 * xiegent development behind design approval (protected paths are gated even with
 * no config), while bash can write files anyway, so the extra coverage is small.
 */
export function isProtectedPath(relPath: string): boolean {
	const lower = relPath.toLowerCase();
	if (lower === ".pi/design-gate.json" || lower.endsWith("/.pi/design-gate.json")) return true;
	if (lower === "xiegent-guard/index.ts" || lower.endsWith("/xiegent-guard/index.ts")) return true;
	return DESIGN_GATE_DIRS.some((dir) => lower.includes(dir));
}

/** This module's own directory: <extensions>/xiegent-guard/design-gate. */
const DESIGN_GATE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** `dev:ino` of a file, or undefined when it cannot be stated. */
function fileIdentity(absPath: string): string | undefined {
	try {
		const st = fs.statSync(absPath, { bigint: true });
		return `${st.dev}:${st.ino}`;
	} catch {
		return undefined;
	}
}

/** Bound on the per-call walk: the protected tree is a few files, never more. */
const MAX_WALK_ENTRIES = 2000;

/**
 * Files under dir, appended to out. Returns false when the walk did not see the
 * whole tree: an unreadable directory or the entry limit stopped it. The caller
 * treats an incomplete walk as 'cannot rule out a protected file' (fail closed).
 */
function walkFiles(dir: string, out: string[], limit: number): boolean {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return false;
	}
	for (const entry of entries) {
		if (out.length >= limit) return false;
		// Dirent's type comes from lstat, so a symlink or junction to a directory
		// reports isSymbolicLink() and never isDirectory(): the walk stays in the tree.
		if (entry.isSymbolicLink()) continue;
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!walkFiles(p, out, limit)) return false;
		} else out.push(p);
	}
	return true;
}

/**
 * The protected files on disk: every file under this module's directory plus the
 * guard group entry xiegent-guard/index.ts, both located from this module's own
 * directory and not from cwd. complete is false when the walk was cut short.
 */
function defaultProtectedRoots(limit: number): { files: string[]; complete: boolean } {
	const files: string[] = [];
	const complete = walkFiles(DESIGN_GATE_DIR, files, limit);
	files.push(path.join(path.dirname(DESIGN_GATE_DIR), "index.ts"));
	return { files, complete };
}

/**
 * dev+ino of the roots' files; a directory root is walked, a file root taken as is.
 * complete is false when any root's walk was cut short.
 */
function identitySetOf(roots: string[], limit: number): { ids: Set<string>; complete: boolean } {
	const ids = new Set<string>();
	let complete = true;
	for (const root of roots) {
		const files: string[] = [];
		let st: fs.Stats;
		try {
			st = fs.lstatSync(root);
		} catch {
			complete = false;
			continue;
		}
		if (st.isDirectory()) {
			if (!walkFiles(root, files, limit)) complete = false;
		} else files.push(root);
		for (const file of files) {
			const id = fileIdentity(file);
			if (id !== undefined) ids.add(id);
		}
	}
	return { ids, complete };
}

/**
 * True when absTarget is the same file (dev+ino) as a protected file: a hard link
 * shares the inode while its path and its real path are its own, so only the
 * identity tells them apart. Only a file with nlink > 1 can be such an alias, so
 * the set is built only then, on each call and never cached: git checkout and
 * editors that write a new file and rename it give a protected file a new inode,
 * and a cached set would then wave through a hard link to the new file.
 * roots defaults to this module's own files and the guard group entry; the optional
 * roots and limit parameters exist so tests can point at copies and use a small
 * limit instead of creating thousands of files.
 * An incomplete walk (entry limit or unreadable directory) answers true: the
 * target is multiply linked and may be the alias the walk did not reach, so it is
 * gated rather than let through. That holds for the default walk too, whose own
 * completeness is carried into the decision. A missing target has no identity to
 * compare (false). Other errors mean 'not protected' (fail-open) like the rest of
 * the handler.
 */
export function isProtectedFileIdentity(
	absTarget: string,
	configPath: string | undefined,
	roots?: string[],
	limit: number = MAX_WALK_ENTRIES,
): boolean {
	try {
		const st = fs.statSync(absTarget, { bigint: true });
		if (!st.isFile() || st.nlink <= 1n) return false;
		const id = `${st.dev}:${st.ino}`;
		let scanned: { ids: Set<string>; complete: boolean };
		if (roots === undefined) {
			const defaults = defaultProtectedRoots(limit);
			const set = identitySetOf(defaults.files, limit);
			scanned = { ids: set.ids, complete: set.complete && defaults.complete };
		} else {
			scanned = identitySetOf(roots, limit);
		}
		if (!scanned.complete) return true;
		if (scanned.ids.has(id)) return true;
		// The config file is stat'ed per call, not cached: rewriting it changes the
		// inode, and a cached identity would then over- or under-block.
		return configPath !== undefined && fileIdentity(configPath) === id;
	} catch {
		return false;
	}
}

export function blockReason(relPath: string, config: DesignGateConfig, language: "en" | "ko" = "ko"): string {
	const page = config.figmaPage || DEFAULTS.figmaPage;
	const approve = config.approvePhrase || (language === "en" ? "Approve design" : DEFAULTS.approvePhrase);
	const skip = config.skipPhrase || (language === "en" ? "Skip design" : DEFAULTS.skipPhrase);
	const ttl = config.ttlHours ?? DEFAULTS.ttlHours;
	const skipTtl = config.skipTtlHours ?? DEFAULTS.skipTtlHours;
	return [
		`Design gate: '${relPath}' needs Figma approval before editing.`,
		`1) Draft the proposed design on Figma page '${page}'. Render the Flutter mock from test/tool/ and import it with tool/figma_import/import.mjs --hotspots <dir> --page '${page}', or draw it with figma-cli.`,
		"2) Give the user a link and ask them to review it.",
		`3) An explicit user choice of '${approve}' allows work for ${ttl} hours. For a very small change, '${skip}' allows work for ${skipTtl} hours. Approval applies to this session and children it launches afterward. The agent cannot create approval.`,
		`Use ask_user with '${approve}' and '${skip}' so the user can click a choice instead of typing it.`,
		"Do not bypass this gate. Request approval for the proposed design.",
	].join("\n");
}

/**
 * ask_user results look like 'User answered: <answer>' (may be multi-line,
 * may include 'Comment:' etc.). Return the text after the first marker,
 * trimmed; undefined when there is no marker.
 */
export function answerFromAskUser(resultText: string): string | undefined {
	const marker = "User answered:";
	const i = resultText.indexOf(marker);
	if (i < 0) return undefined;
	return resultText.slice(i + marker.length).trim();
}
