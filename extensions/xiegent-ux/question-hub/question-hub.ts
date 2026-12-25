/**
 * xiegent-question-hub 순수 로직: pi import 없음, 시험이 직접 import한다.
 *
 * Orca 안에서 실행 중인 로컬 pi 리드 세션의 질문(ask_user 또는 agent_settled의 `결정 요청:`)을
 * opt-in 설정된 Orca 봇(`--to bot:<name> --type question`)으로 안전하게 전달하기 위한
 * 설정 해석, 바이너리 해석, 마스킹·상한, design-gate 제외, 에코 방지, 전송 헬퍼를 제공한다.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULTS, answerFromAskUser, loadConfig, parseApproval, type DesignGateConfig } from "../../xiegent-guard/design-gate/gate.ts";
import { isOff } from "../../shared/flags.ts";
import { findOrcaBin, isOrcaAvailable } from "../../shared/orca-install.ts";
import { isOrcaWorker } from "../../shared/orca-worker.ts";
import { redactText } from "../../shared/redact.ts";
import { taskDepth } from "../../shared/task-env.ts";
import type { UiLanguage } from "../../shared/ui-language.ts";

export const QUESTION_HUB_ENV = "XIEGENT_QUESTION_HUB";
const QUESTION_BOT_ENV = "XIEGENT_ORCA_QUESTION_BOT";
const QUESTION_SCOPE_ENV = "XIEGENT_ORCA_QUESTION_SCOPE";
export const QUESTION_HUB_CONFIG_FILE = "xiegent-question-hub.json";
export const MAX_BODY_BYTES = 4000;
const MAX_SUBJECT_CHARS = 120;
export const DEFAULT_SEND_TIMEOUT_MS = 10_000;
export const RECENT_HASH_TTL_MS = 5 * 60 * 1000;

export interface QuestionHubSettings {
	bot: string;
	scope: "all" | "decisions";
}

export type QuestionSource = "ask_user" | "decision_request";

// Only fixed UI strings belong here. Never translate the source, terminal, question or option labels.
export const HUB_TEXT = {
	ko: {
		project: "프로젝트", terminal: "발신 터미널", source: "출처", question: "질문", multi: "복수 선택",
		questionId: "질문 ID", remote: "원격 답변", resolved: "해결됨",
		answer: "Pi 화면에서 답하세요. 이 알림 자체는 답변이나 승인이 아닙니다.",
		description: "로컬 Orca 질문 알림 설정 확인 (전송하지 않음)",
		excluded: "Orca 질문 알림 꺼짐: 이 폴더는 excludeProjects·excludePaths 제외 대상입니다.",
		off: "Orca 질문 알림 꺼짐. Orca 실행 파일, 봇 설정과 scope를 확인하세요.",
		reload: "Orca 질문 알림 설정을 찾았습니다. 이 세션에서 /reload를 실행해 적용하세요.",
		missing: "Orca 질문 알림을 보낼 호환 실행 파일을 찾지 못했습니다.",
		decisions: "Orca 질문 알림: 결정 요청만. 수신이나 승인을 확인한 상태는 아닙니다.",
		all: "Orca 질문 알림: 질문과 결정 요청. 수신이나 승인을 확인한 상태는 아닙니다.",
	},
	en: {
		project: "Project", terminal: "Sending terminal", source: "Source", question: "Question", multi: "select multiple",
		questionId: "Question ID", remote: "Remote answer", resolved: "Resolved",
		answer: "Answer in Pi. This notification is not an answer or approval.",
		description: "Check local Orca question relay configuration (sends nothing)",
		excluded: "Orca question relay is off: this folder is excluded by excludeProjects or excludePaths.",
		off: "Orca question relay is off. Check the Orca executable, bot settings and scope.",
		reload: "Orca question relay settings found. Run /reload in this session to apply them.",
		missing: "No compatible executable found for the Orca question relay.",
		decisions: "Orca relay: decision requests only. This does not confirm delivery or approval.",
		all: "Orca relay: questions and decision requests. This does not confirm delivery or approval.",
	},
} satisfies Record<UiLanguage, Record<string, string>>;

interface AskUserOption {
	label: string;
	description?: string;
}

export interface AskUserQuestion {
	header?: string;
	question: string;
	options: AskUserOption[];
	multiSelect?: boolean;
}

export interface QuestionHubFs {
	readFileSync: (filePath: string, encoding: "utf8") => string;
}

export type ExecOrcaSend = (bin: string, args: string[], timeoutMs: number) => string | Promise<string>;

export type OrcaSendResult =
	| { ok: true; messageId: string }
	| { ok: false; reason: string };

const TRUNCATED_SUFFIX = "\n...(truncated)";
const TRUNCATED_SUFFIX_BYTES = Buffer.byteLength(TRUNCATED_SUFFIX, "utf8");
const WIN_CMD_OR_BAT_RE = /\.(?:cmd|bat)$/i;
const ORCA_MAIL_PROMPT_RE = /^You have\b[^\n]*\borchestration message/i;
const DECISION_REQUEST_LINE_RE = /^\s*(?:#{1,6}\s+|[-*+]\s*|\d+[.)]\s*)?(?:\*\*|__)?(?:결정\s*요청|decision\s+request)(?:\*\*|__)?\s*[:：]\s*(.*)$/i;
// 빈 표시 단독, 또는 빈 표시 바로 뒤에 괄호·대시·콜론으로 시작하는 부가설명만 붙은 경우(`없음 (모두 완료)`,
// `없음 — 추가 조치 불필요`, `none (all done)`). `없음인지 확인해 주세요`처럼 문장이 이어지면 빈 항목이 아니다.
const DECISION_EMPTY_RE = /^(?:없음|없습니다|none|n\/a|-|—)\.?(?:\s*(?:[(（[]|[-–—:：]\s)[^\n]*)?$/i;
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;
// Stop before adjacent report/clarify fields, even when they look like indented answer options.
const SECTION_BOUNDARY_RE = new RegExp(
	String.raw`^\s*(?:#{1,6}\s|---+\s*$|\*{3,}\s*$|(?:[-*+•]\s+|\d+[.)]\s*)?(?:\*\*|__)?` +
		String.raw`(?:상태|status|실패\s*원인\s*근거|failure[\s-]cause\s+evidence|` +
		String.raw`할 일|안 할 것|부족한 것|스스로 채운 것|경계선|질문|to do|not doing|missing|filled in|boundaries|questions)` +
		String.raw`(?:\*\*|__)?\s*[:：])`,
	"i",
);
const FOLLOWUP_ITEM_RE = /^\s*(?:[-*•]\s+|\d+[.)]\s+|\s{2,}\S)/;
// A label line written as a list item. Under a decision line with no text of its own, the list below is the
// decision's options, so an option such as `1. Status: keep` must not end the block, nor may a `+` or `1.x` list stop after its first item.
const LISTED_ITEM_RE = /^\s*(?:[-*+•]\s+|\d+[.)]\s*)/;

function readEnvCaseInsensitive(
	env: NodeJS.ProcessEnv | null | undefined,
	name: string,
	caseInsensitive: boolean,
): { present: boolean; value: string | undefined } {
	if (!env || typeof env !== "object") return { present: false, value: undefined };
	if (Object.prototype.hasOwnProperty.call(env, name)) {
		const value = env[name];
		return { present: value !== undefined, value };
	}
	if (!caseInsensitive) return { present: false, value: undefined };
	const target = name.toLowerCase();
	for (const key of Object.keys(env)) {
		if (key.toLowerCase() === target) {
			const value = env[key];
			return { present: value !== undefined, value };
		}
	}
	return { present: false, value: undefined };
}

function isExecutableFile(filePath: string, platform: string): boolean {
	try {
		const st = fs.statSync(filePath);
		if (!st.isFile()) return false;
		if (platform !== "win32") fs.accessSync(filePath, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** C0(0x00-0x1f), DEL(0x7f), C1(0x80-0x9f) 제어문자가 포함됐는지 검사한다. */
function hasControlChar(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
	}
	return false;
}

/**
 * 제어문자(NUL 포함)를 정리한다.
 * keepMultiline이 true면 `\r\n`/`\r`을 `\n`으로 바꾸고 `\n`·`\t`을 남기며 나머지를 제거한다.
 * keepMultiline이 false면 모든 제어문자를 공백으로 치환한다.
 */
function stripControlChars(text: string, keepMultiline: boolean): string {
	const normalized = keepMultiline ? text.replace(/\r\n?/g, "\n") : text;
	let out = "";
	for (let i = 0; i < normalized.length; i++) {
		const code = normalized.charCodeAt(i);
		const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
		if (!isControl) {
			out += normalized[i];
			continue;
		}
		if (keepMultiline) {
			if (code === 0x0a || code === 0x09) out += normalized[i];
		} else {
			out += " ";
		}
	}
	return out;
}

/** UTF-8 바이트 상한 이하로 코드포인트 경계를 지켜 자른다. */
function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
	if (maxBytes <= 0) return { text: "", truncated: text.length > 0 };
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
	const budget = maxBytes > TRUNCATED_SUFFIX_BYTES ? maxBytes - TRUNCATED_SUFFIX_BYTES : maxBytes;
	let bytes = 0;
	let out = "";
	for (const ch of text) {
		const size = Buffer.byteLength(ch, "utf8");
		if (bytes + size > budget) break;
		bytes += size;
		out += ch;
	}
	return {
		text: maxBytes > TRUNCATED_SUFFIX_BYTES ? out + TRUNCATED_SUFFIX : out,
		truncated: true,
	};
}

/** pi 에이전트 설정 디렉터리(`PI_CODING_AGENT_DIR` 우선, 없으면 `<home>/.pi/agent`). */
export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
	const fromEnv = env.PI_CODING_AGENT_DIR?.trim();
	return fromEnv ? fromEnv : path.join(home, ".pi", "agent");
}

/**
 * 봇 이름 검증: 비어 있거나 `"off"`(대소문자 무관), 공백 포함, 제어문자 포함, `--` 시작 값을 거부한다.
 */
export function validateBotName(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	if (raw.length === 0) return undefined;
	if (raw.toLowerCase() === "off") return undefined;
	if (/\s/.test(raw)) return undefined;
	if (hasControlChar(raw)) return undefined;
	if (raw.startsWith("--")) return undefined;
	return raw;
}

/**
 * 대상 봇 이름 해석: `XIEGENT_ORCA_QUESTION_BOT` 우선(비어 있지 않은 값이 있으면 거부돼도 파일로 폴백하지 않음),
 * 없으면 `<agentDir>/xiegent-question-hub.json`의 `{ "bot": "<name>" }`. 비어 있거나 `"off"`면 undefined.
 */
export function resolveQuestionHubSettings(
	env: NodeJS.ProcessEnv = process.env,
	agentDir: string = resolveAgentDir(env),
	files: QuestionHubFs = { readFileSync: (filePath, enc) => fs.readFileSync(filePath, enc) },
): QuestionHubSettings | undefined {
	const envRaw = env[QUESTION_BOT_ENV];
	const fromEnv = envRaw !== undefined && envRaw !== "";
	const envBot = fromEnv ? validateBotName(envRaw) : undefined;
	if (fromEnv && !envBot) return undefined;
	// A bot set in the environment does not need a configuration file.
	const file = !envBot || env[QUESTION_SCOPE_ENV] === undefined ? readHubConfig(agentDir, files) : undefined;
	const bot = envBot ?? validateBotName(file?.bot);
	const fileScope = file?.scope;
	const scope = env[QUESTION_SCOPE_ENV] ?? (fileScope === undefined ? "all" : fileScope);
	return bot && (scope === "all" || scope === "decisions") ? { bot, scope } : undefined;
}

function readHubConfig(agentDir: string, files: QuestionHubFs): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(files.readFileSync(path.join(agentDir, QUESTION_HUB_CONFIG_FILE), "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/** Compatibility helper for callers that only display the configured bot name. */
export function resolveQuestionBot(
	env: NodeJS.ProcessEnv = process.env, agentDir?: string, files?: QuestionHubFs,
): string | undefined {
	return resolveQuestionHubSettings(env, agentDir, files)?.bot;
}

function stringList(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim());
}

/** 존재하는 가장 가까운 상위 폴더까지 링크를 풀고 나머지 이름을 붙인다. 풀 수 없으면 입력 그대로. */
function realpathNearest(abs: string): string {
	const tail: string[] = [];
	let head = abs;
	for (;;) {
		try {
			return path.join(fs.realpathSync.native(head), ...tail);
		} catch {
			const parent = path.dirname(head);
			if (parent === head) return abs;
			tail.unshift(path.basename(head));
			head = parent;
		}
	}
}

/** 비교용 경로 형태: 절대 경로와 링크를 푼 경로(다를 때만), 모두 소문자. */
function pathForms(p: string): string[] {
	const plain = path.resolve(p);
	const real = realpathNearest(plain);
	return real === plain ? [plain.toLowerCase()] : [plain.toLowerCase(), real.toLowerCase()];
}

// POSIX에서 `\`는 폴더 이름에 쓸 수 있는 문자다. Windows만 두 구분자를 모두 나눈다.
const NATIVE_SEP_RE = path.sep === "\\" ? /[\\/]+/ : /\/+/;

function isSameOrInside(base: string, target: string): boolean {
	const rel = path.relative(base, target);
	return rel === "" || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..");
}

/**
 * `xiegent-question-hub.json`의 `excludeProjects`(cwd 경로의 폴더 이름 중 하나와 같으면 제외)와
 * `excludePaths`(절대 경로 자신과 그 아래)로 cwd를 전달 대상에서 뺀다. 두 비교 모두 대소문자를 무시한다:
 * 제외는 더 넓게 맞는 쪽이 안전하다(회사 프로젝트 질문이 밖으로 나가지 않음). 링크·junction은 양쪽을 푼 경로로도
 * 비교한다(POSIX는 chdir 뒤 process.cwd()가 실제 경로를 돌려준다). 상대 경로 항목은 기준이 모호해 무시한다.
 */
export function isProjectExcluded(
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
	agentDir: string = resolveAgentDir(env),
	files: QuestionHubFs = { readFileSync: (filePath, enc) => fs.readFileSync(filePath, enc) },
): boolean {
	const config = readHubConfig(agentDir, files);
	if (!config || typeof cwd !== "string" || cwd.trim() === "") return false;
	const targets = pathForms(cwd);
	const names = new Set(stringList(config.excludeProjects).map((n) => n.toLowerCase()));
	if (names.size > 0 && targets.some((t) => t.split(NATIVE_SEP_RE).some((seg) => names.has(seg)))) return true;
	for (const raw of stringList(config.excludePaths)) {
		if (!path.isAbsolute(raw)) continue;
		const bases = pathForms(raw);
		if (bases.some((b) => targets.some((t) => isSameOrInside(b, t)))) return true;
	}
	return false;
}

/** `ORCA_TERMINAL_HANDLE`이 공백 외 문자를 담고 있는지 확인한다. */
export function hasOrcaTerminalHandle(env: NodeJS.ProcessEnv = process.env): boolean {
	return typeof env.ORCA_TERMINAL_HANDLE === "string" && env.ORCA_TERMINAL_HANDLE.trim() !== "";
}

/** 질문 허브 활성 조건을 한 곳에서 판정한다. */
export function isQuestionHubActive(
	env: NodeJS.ProcessEnv = process.env,
	opts: {
		agentDir?: string;
		home?: string;
		platform?: string;
		orcaAvailable?: () => boolean;
		fs?: QuestionHubFs;
		cwd?: string;
	} = {},
): boolean {
	if (taskDepth(env) >= 1) return false;
	if (isOrcaWorker(env)) return false;
	if (isOff(QUESTION_HUB_ENV, env)) return false;
	if (!hasOrcaTerminalHandle(env)) return false;
	const available = opts.orcaAvailable ? opts.orcaAvailable() : isOrcaAvailable(env, opts.platform ?? process.platform);
	if (!available) return false;
	const agentDir = opts.agentDir ?? resolveAgentDir(env, opts.home);
	if (resolveQuestionHubSettings(env, agentDir, opts.fs) === undefined) return false;
	return !isProjectExcluded(opts.cwd ?? process.cwd(), env, agentDir, opts.fs);
}

/**
 * Windows에서는 `orca.cmd`/`.bat`가 `orchestration send`를 거절하므로 `orca.exe` 또는 확장자 없는 `orca`만 해석한다.
 * `XIEGENT_ORCA_BIN`이 `.cmd`/`.bat`이면 같은 폴더의 `orca.exe`가 있을 때 치환하고, 없으면 undefined를 돌려준다.
 * POSIX에서는 `findOrcaBin` 결과를 그대로 사용한다.
 */
export function resolveOrcaSendBin(
	env: NodeJS.ProcessEnv = process.env,
	platform: string = process.platform,
): string | undefined {
	try {
		if (platform !== "win32") return findOrcaBin(env, platform);
		const override = readEnvCaseInsensitive(env, "XIEGENT_ORCA_BIN", true);
		if (override.present) {
			const candidate = typeof override.value === "string" ? override.value.trim() : "";
			if (!candidate) return undefined;
			if (WIN_CMD_OR_BAT_RE.test(candidate)) {
				const dir = path.dirname(candidate);
				for (const exeName of ["orca.exe", "orca.EXE"]) {
					const exePath = path.join(dir, exeName);
					if (isExecutableFile(exePath, "win32")) return exePath;
				}
				return undefined;
			}
			return isExecutableFile(candidate, "win32") ? candidate : undefined;
		}
		const pathVar = readEnvCaseInsensitive(env, "PATH", true).value;
		if (typeof pathVar !== "string" || pathVar.trim() === "") return undefined;
		for (const entry of pathVar.split(";")) {
			let dir = entry.trim();
			if (dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
				dir = dir.slice(1, -1).trim();
			}
			if (dir === "") continue;
			for (const name of ["orca.exe", "orca.EXE", "orca"]) {
				const full = path.join(dir, name);
				if (isExecutableFile(full, "win32")) return full;
			}
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function parseOption(raw: unknown): AskUserOption | undefined {
	// Keep the displayed numbers aligned even for pi-ask-user's numeric and boolean options.
	const label = coerceAskOption(raw);
	if (!label) return undefined;
	if (!raw || typeof raw !== "object") return { label };
	const rec = raw as Record<string, unknown>;
	const description = typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
	return description ? { label, description } : { label };
}

function parseQuestionItem(raw: unknown): AskUserQuestion | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.question !== "string" || rec.question.trim() === "") return undefined;
	const options = Array.isArray(rec.options)
		? rec.options.map(parseOption).filter((item): item is AskUserOption => item !== undefined)
		: [];
	const header = typeof rec.header === "string" && rec.header.trim() ? rec.header.trim() : undefined;
	// pi-ask-user's own flag is allowMultiple; multiSelect is kept for other callers.
	const multiSelect = typeof rec.allowMultiple === "boolean" ? rec.allowMultiple : typeof rec.multiSelect === "boolean" ? rec.multiSelect : undefined;
	return {
		...(header ? { header } : {}),
		question: rec.question.trim(),
		options,
		...(multiSelect !== undefined ? { multiSelect } : {}),
	};
}

/**
 * `ask_user` 입력을 단수 `{ question, options }`와 복수 `{ questions: [...] }` 모두에서 정규화한다.
 * null·빈 객체·질문 누락 입력은 빈 배열을 반환한다.
 */
export function parseAskUserInput(input: unknown): AskUserQuestion[] {
	if (!input || typeof input !== "object" || Array.isArray(input)) return [];
	const rec = input as Record<string, unknown>;
	if (Array.isArray(rec.questions)) {
		return rec.questions.map(parseQuestionItem).filter((q): q is AskUserQuestion => q !== undefined);
	}
	const single = parseQuestionItem(rec);
	return single ? [single] : [];
}

/**
 * `ask_user` 입력의 질문 또는 선택지에 프로젝트의 design-gate 승인/생략 문구가 포함됐는지 판정한다.
 * design-gate는 `ask_user`의 `tool_result`로 승인을 기록하므로 가로채지 않고 통과시킨다.
 */
function designGatePhrases(cwd: string): { config: DesignGateConfig; matchesPhrase: (text: string | undefined) => boolean } {
	const config: DesignGateConfig = loadConfig(cwd)?.config ?? { paths: [] };
	const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
	const approveNorm = norm(config.approvePhrase || DEFAULTS.approvePhrase);
	const skipNorm = norm(config.skipPhrase || DEFAULTS.skipPhrase);
	const matchesPhrase = (text: string | undefined): boolean => {
		if (!text) return false;
		const n = norm(text);
		return (approveNorm !== "" && n.includes(approveNorm)) || (skipNorm !== "" && n.includes(skipNorm));
	};
	return { config, matchesPhrase };
}

export function isDesignGateQuestion(input: unknown, cwd: string): boolean {
	try {
		const questions = parseAskUserInput(input);
		if (questions.length === 0) return false;
		const { config, matchesPhrase } = designGatePhrases(cwd);
		for (const q of questions) {
			if (matchesPhrase(q.question) || matchesPhrase(q.header)) return true;
		}
		// Every string key of every option, since pi-ask-user may show any of them as the label.
		const rec = input as Record<string, unknown>;
		for (const item of Array.isArray(rec.questions) ? rec.questions : [rec]) {
			const options = item && typeof item === "object" ? (item as Record<string, unknown>).options : undefined;
			for (const opt of Array.isArray(options) ? options : []) {
				const texts = typeof opt === "string" || typeof opt === "number" || typeof opt === "boolean" ? [String(opt)]
					: opt && typeof opt === "object"
						? [...ASK_OPTION_KEYS, "description"].map((key) => (opt as Record<string, unknown>)[key])
						: [];
				for (const text of texts) {
					if (typeof text !== "string") continue;
					if (matchesPhrase(text) || parseApproval(text.trim(), config, 0) !== undefined) return true;
				}
			}
		}
		return false;
	} catch {
		return false;
	}
}

/** `ask_user` 질문 목록을 읽기 좋은 마크다운 본문 텍스트로 정리한다. */
export function formatAskUserQuestions(questions: readonly AskUserQuestion[], language: UiLanguage = "ko"): string {
	return questions
		.map((q, idx) => {
			const prefix = questions.length > 1 ? `Q${idx + 1}. ` : "";
			const header = q.header ? `[${q.header}] ` : "";
			const lines = [`${prefix}${header}${q.question}${q.multiSelect ? ` (${HUB_TEXT[language].multi})` : ""}`];
			if (q.options.length > 0) {
				q.options.forEach((opt, i) => {
					lines.push(opt.description ? `${i + 1}. ${opt.label} — ${opt.description}` : `${i + 1}. ${opt.label}`);
				});
			}
			return lines.join("\n");
		})
		.join("\n\n");
}

/**
 * 마지막 assistant 응답에서 `결정 요청:` / `Decision request:` 줄(앞뒤 마크다운 강조 허용)을 추출한다.
 * 코드 펜스 안의 예시는 무시하고, `결정 요청: 없음` 같은 빈 항목은 제외한다.
 */
export function extractDecisionRequests(text: string): string[] {
	if (typeof text !== "string" || text.trim() === "") return [];
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	const blocks: string[] = [];
	let fenceChar: string | undefined;
	let fenceLen = 0;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const fenceMatch = FENCE_OPEN_RE.exec(line);
		if (fenceMatch) {
			const seq = fenceMatch[1];
			if (fenceChar === undefined) {
				fenceChar = seq[0];
				fenceLen = seq.length;
			} else if (seq[0] === fenceChar && seq.length >= fenceLen && line.trim() === seq) {
				fenceChar = undefined;
				fenceLen = 0;
			}
			continue;
		}
		if (fenceChar !== undefined) continue;

		const match = DECISION_REQUEST_LINE_RE.exec(line);
		if (!match) continue;
		const head = match[1].replace(/^(?:\*\*|__)+|(?:\*\*|__)+$/g, "").trim();
		const collected: string[] = [];
		if (head) collected.push(head);

		// 바로 아래 이어지는 불릿·번호·들여쓰기 세부 줄을 최대 20줄까지 함께 수집한다.
		let extra = 0;
		while (i + 1 < lines.length && extra < 20) {
			const next = lines[i + 1];
			if (next.trim() === "") break;
			if (FENCE_OPEN_RE.test(next) || DECISION_REQUEST_LINE_RE.test(next)) break;
			if (SECTION_BOUNDARY_RE.test(next) && (head !== "" || !LISTED_ITEM_RE.test(next))) break;
			if (!FOLLOWUP_ITEM_RE.test(next) && !(head === "" && LISTED_ITEM_RE.test(next)) && collected.length > 0) break;
			collected.push(next.trimEnd());
			i++;
			extra++;
		}

		const joined = collected.join("\n").trim();
		if (joined && !DECISION_EMPTY_RE.test(joined)) {
			blocks.push(joined);
		}
	}

	return blocks;
}

/** Joined view for callers that display all decisions together. */
export function extractDecisionRequest(text: string): string | undefined {
	return extractDecisionRequests(text).join("\n\n") || undefined;
}

/** 직전 사용자 프롬프트가 Orca 메일 수신 알림(`You have ... orchestration message`)으로 시작하는지 판정한다. */
export function isOrcaMailPrompt(prompt: unknown): boolean {
	if (typeof prompt !== "string") return false;
	const cleaned = prompt.charCodeAt(0) === 0xfeff ? prompt.slice(1) : prompt;
	return ORCA_MAIL_PROMPT_RE.test(cleaned.trimStart());
}

/** 질문 텍스트의 정규화 SHA-256 해시(에코·중복 방지용). */
export function hashQuestion(text: string): string {
	const normalized = text.replace(/\s+/g, " ").trim().toLowerCase();
	return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/**
 * 전체 원본 텍스트를 먼저 시크릿 마스킹한 뒤 제어문자를 제거하고 UTF-8 바이트 상한으로 자른다.
 * (자르기·제어문자 제거 전에 마스킹해야 경계에 걸친 토큰이나 붙여진 토큰이 새지 않는다.)
 */
export function sanitizeAndCapText(raw: string, maxBytes: number = MAX_BODY_BYTES): string {
	const masked = redactText(raw);
	const cleaned = stripControlChars(masked, true);
	return truncateUtf8Bytes(cleaned, maxBytes).text;
}

/** 제목 문자열: 전체 마스킹 → 제어문자/개행 공백화 → 최대 글자 수 상한. */
export function buildSubject(projectName: string, headline: string, maxChars: number = MAX_SUBJECT_CHARS): string {
	const raw = `[${projectName || "pi"}] ${headline}`;
	const masked = redactText(raw);
	const singleLine = stripControlChars(masked, false).replace(/\s+/g, " ").trim();
	if (singleLine.length <= maxChars) return singleLine;
	return maxChars > 1 ? `${singleLine.slice(0, maxChars - 1)}…` : singleLine.slice(0, maxChars);
}

/** The answer flags each waiting question accepts, in the CLI's order (`--q <n>` per question in a batch). */
function remoteUsage(questions: readonly RemoteQuestion[] | undefined): string {
	if (!questions?.length) return "--option <n>";
	const batch = questions.length > 1;
	return questions.map((q, i) => {
		const forms = [
			...(q.options.length
				? [`--option <n>${q.allowMultiple ? " [--option <n>...]" : ""}${q.allowComment ? " [--comment <text>]" : ""}`]
				: []),
			...(q.options.length === 0 || q.allowFreeform ? ["--text <text>"] : []),
			...(batch ? ["--skip"] : []),
		];
		return batch ? `--q ${i + 1} {${forms.join(" | ")}}` : forms.join(" | ");
	}).join(" ");
}

/** 전송 본문 포맷 조립 후 전체 원본 마스킹·제어문자 제거·4,000B 바이트 상한 적용. */
export function formatQuestionBody(params: {
	cwd: string;
	terminalHandle: string;
	source: QuestionSource;
	questionText: string;
	maxBytes?: number;
	language?: UiLanguage;
	/** Random id of this relay; the remote answer CLI and the resolved status quote it. */
	questionId?: string;
	/** True only while a remote answer can close the open ask_user popup. */
	remoteAnswer?: boolean;
	/** The waiting questions in popup order; the remote line then lists the exact flags each accepts. */
	remoteQuestions?: readonly RemoteQuestion[];
}): string {
	const labels = HUB_TEXT[params.language ?? "ko"];
	const projectName = path.basename(params.cwd) || "unknown";
	const terminal = sanitizeAndCapText(params.terminalHandle, 128);
	const id = params.questionId && QUESTION_ID_RE.test(params.questionId) ? params.questionId : undefined;
	const sections = [
		`- ${labels.project}: ${sanitizeAndCapText(projectName, 128)}`,
		`- ${labels.terminal}: ${terminal}`,
		`- ${labels.source}: ${params.source}`,
		...(id ? [`- ${labels.questionId}: ${id}`] : []),
		...(id && params.remoteAnswer
			? [`- ${labels.remote}: question-hub.ts answer --terminal ${terminal} --question-id ${id} ${remoteUsage(params.remoteQuestions)}`]
			: []),
		"",
		...(params.source === "ask_user" ? [labels.answer, ""] : []),
		`## ${labels.question}`,
		params.questionText,
	];
	return sanitizeAndCapText(sections.join("\n"), params.maxBytes ?? MAX_BODY_BYTES);
}

/** `orca orchestration send` CLI 인자 배열(셸 없이 execFile로 직접 전달). */
export function buildSendArgs(
	bot: string, subject: string, bodyFile: string, type: "question" | "status" = "question",
): string[] {
	return [
		"orchestration",
		"send",
		"--to",
		`bot:${bot}`,
		"--type",
		type,
		"--subject",
		subject,
		"--body-file",
		bodyFile,
		"--json",
	];
}

/** `orca orchestration send --json` stdout 파싱(부가 필드는 넓게 허용). */
export function parseOrcaSendOutput(stdout: string): OrcaSendResult {
	try {
		const parsed: unknown = JSON.parse(stdout.trim());
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ok: false, reason: "invalid-json-shape" };
		}
		const rec = parsed as Record<string, unknown>;
		if (rec.ok !== true) {
			return { ok: false, reason: "not-ok" };
		}
		const asObj = (v: unknown): Record<string, unknown> | undefined =>
			v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
		const resultObj = asObj(rec.result);
		const resultMsgObj = asObj(resultObj?.message);
		const msgObj = asObj(rec.message);
		const dataObj = asObj(rec.data);
		// The envelope's top-level id identifies the request, not the queued message.
		const candidates: unknown[] = [
			resultObj?.messageId,
			resultMsgObj?.id,
			resultObj?.id,
			rec.messageId,
			msgObj?.id,
			dataObj?.messageId,
			dataObj?.id,
		];
		for (const raw of candidates) {
			if (typeof raw === "string" && raw.trim() !== "" && !hasControlChar(raw)) {
				return { ok: true, messageId: raw.trim() };
			}
			if (typeof raw === "number" && Number.isFinite(raw)) return { ok: true, messageId: String(raw) };
		}
		return { ok: false, reason: "missing-message-id" };
	} catch {
		return { ok: false, reason: "invalid-json" };
	}
}

function defaultExecOrcaSend(bin: string, args: string[], timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(bin, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true },
			(error, stdout) => error ? reject(error) : resolve(stdout));
	});
}

/** Private temporary body, bounded CLI call, and cleanup on every result. */
export function sendQuestionToOrca(params: {
	bin: string;
	bot: string;
	subject: string;
	body: string;
	timeoutMs?: number;
	exec?: ExecOrcaSend;
	tmpRoot?: string;
	type?: "question" | "status";
}): OrcaSendResult | Promise<OrcaSendResult> {
	let dir: string | undefined;
	const cleanup = () => {
		if (dir === undefined) return;
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* A failed cleanup must not affect the question. */ }
	};
	const fail = (): OrcaSendResult => ({ ok: false, reason: "exec-failed" });
	try {
		dir = fs.mkdtempSync(path.join(params.tmpRoot ?? os.tmpdir(), "xiegent-qhub-"));
		try { fs.chmodSync(dir, 0o700); } catch { /* Windows may not support chmod. */ }
		const bodyFile = path.join(dir, "question.md");
		fs.writeFileSync(bodyFile, params.body, { encoding: "utf8", mode: 0o600 });
		const output = (params.exec ?? defaultExecOrcaSend)(
			params.bin, buildSendArgs(params.bot, params.subject, bodyFile, params.type), params.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS,
		);
		if (typeof output === "string") {
			cleanup();
			return parseOrcaSendOutput(output);
		}
		return output.then(parseOrcaSendOutput, fail).finally(cleanup);
	} catch {
		cleanup();
		return fail();
	}
}

// ---------------------------------------------------------------------------
// Two-way sync (docs/specs/2026-12-17-question-hub-two-way-design.md)
// ---------------------------------------------------------------------------

export type Resolution = "answered" | "cancelled" | "skipped" | "owner-input";

/** Resolved notice for the lead bot. The first line and keys stay English in every UI language. */
export function formatStatusBody(params: {
	cwd: string;
	terminalHandle: string;
	source: QuestionSource;
	questionId: string;
	items: { title: string; hash: string; resolution: Resolution }[];
	language?: UiLanguage;
}): string {
	const labels = HUB_TEXT[params.language ?? "ko"];
	const projectName = path.basename(params.cwd) || "unknown";
	const lines = [
		"question-hub-status: resolved",
		`- terminal: ${sanitizeAndCapText(params.terminalHandle, 128)}`,
		`- source: ${params.source}`,
		`- questionId: ${QUESTION_ID_RE.test(params.questionId) ? params.questionId : "unknown"}`,
		`- questionHash: ${params.items.map((item) => item.hash).join(",")}`,
		`- resolution: ${params.items.map((item) => item.resolution).join(",")}`,
		`- project: ${sanitizeAndCapText(projectName, 128)}`,
		"",
		`## ${labels.question}`,
		...params.items.map((item, i) => `${i + 1}. ${item.title.replace(/\s+/g, " ").trim()} → ${item.resolution}`),
	];
	return sanitizeAndCapText(lines.join("\n"));
}

export const REMOTE_POLL_MS = 250;
const QUESTION_ID_RE = /^[0-9a-f]{32}$/;
const MAX_TERMINAL_CHARS = 256;
const MAX_ANSWER_TEXT_BYTES = 4000;
const MAX_ANSWER_FILE_BYTES = 16 * 1024;
const MAX_PENDING_FILE_BYTES = 64 * 1024;
// Same key order as pi-ask-user's coerceOption, so a remote label matches the label the popup shows.
const ASK_OPTION_KEYS = ["title", "label", "text", "value", "name", "option"] as const;

export interface RemoteQuestion {
	question: string;
	options: string[];
	allowMultiple: boolean;
	allowFreeform: boolean;
	/** pi-ask-user's resolved allowComment; missing means no comment. */
	allowComment?: boolean;
}

export interface RemotePending {
	v: 1;
	terminal: string;
	questionId: string;
	batch: boolean;
	questions: RemoteQuestion[];
}

interface RemoteAnswerItem {
	select?: string[];
	text?: string;
	comment?: string;
	skip?: boolean;
}

type AskResponseValue = { kind: "selection"; selections: string[]; comment?: string } | { kind: "freeform"; text: string };
type BatchAnswerValue = { status: "answered"; response: AskResponseValue } | { status: "skipped" };
/** The value pi-ask-user's own popup would hand to `done`: one response, or one entry per batch question. */
export type RemoteValue = AskResponseValue | BatchAnswerValue[];

export function newQuestionId(): string {
	return randomBytes(16).toString("hex");
}

function isValidQuestionId(id: unknown): id is string {
	return typeof id === "string" && QUESTION_ID_RE.test(id);
}

function isValidTerminalHandle(handle: unknown): handle is string {
	return typeof handle === "string" && handle.trim() !== "" && handle === handle.trim()
		&& handle.length <= MAX_TERMINAL_CHARS && !hasControlChar(handle);
}

function coerceAskOption(option: unknown): string | undefined {
	if (typeof option === "string" || typeof option === "number" || typeof option === "boolean") {
		return String(option).trim() || undefined;
	}
	if (!option || typeof option !== "object") return undefined;
	const rec = option as Record<string, unknown>;
	for (const key of ASK_OPTION_KEYS) {
		const value = rec[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

/** The questions exactly as pi-ask-user (0.17, 0.18) shows them, or undefined when it would reject the call before any UI. */
export function remoteQuestionsFromAskInput(input: unknown): { batch: boolean; questions: RemoteQuestion[] } | undefined {
	if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
	const rec = input as Record<string, unknown>;
	const entry = (raw: unknown): RemoteQuestion | undefined => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
		const item = raw as Record<string, unknown>;
		const question = typeof item.question === "string" ? item.question.trim() : "";
		if (!question) return undefined;
		const rawOptions = item.options ?? [];
		if (!Array.isArray(rawOptions)) return undefined;
		const options = rawOptions.map(coerceAskOption).filter((o): o is string => o !== undefined);
		if (rawOptions.length > 0 && options.length === 0) return undefined;
		return { question, options, allowMultiple: item.allowMultiple === true, allowFreeform: item.allowFreeform !== false };
	};
	if (rec.questions != null) {
		if (!Array.isArray(rec.questions) || rec.questions.length < 2 || rec.questions.length > 4) return undefined;
		const questions = rec.questions.map(entry);
		if (questions.some((q) => q === undefined)) return undefined;
		const seen = new Set((questions as RemoteQuestion[]).map((q) => q.question.toLowerCase()));
		return seen.size === questions.length ? { batch: true, questions: questions as RemoteQuestion[] } : undefined;
	}
	const single = entry(rec);
	return single ? { batch: false, questions: [single] } : undefined;
}

/** Text from a remote caller: bounded, no NUL or control characters other than newline and tab. */
function safeAnswerText(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const text = raw.replace(/\r\n?/g, "\n");
	if (Buffer.byteLength(text, "utf8") > MAX_ANSWER_TEXT_BYTES) return undefined;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if ((code <= 0x1f && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f)) return undefined;
	}
	return text.trim() || undefined;
}
/** Validate a remote answer against the waiting question; both the CLI and the session run it. */
export function validateRemoteAnswer(
	pending: RemotePending, answer: unknown, terminal: string,
): { ok: true; value: RemoteValue } | { ok: false; reason: string } {
	const fail = (reason: string) => ({ ok: false as const, reason });
	if (!answer || typeof answer !== "object" || Array.isArray(answer)) return fail("invalid-answer");
	const rec = answer as Record<string, unknown>;
	if (rec.v !== 1) return fail("invalid-answer");
	if (rec.terminal !== terminal || pending.terminal !== terminal) return fail("bad-terminal");
	if (rec.questionId !== pending.questionId) return fail("bad-question-id");
	if (!Array.isArray(rec.answers) || rec.answers.length !== pending.questions.length) return fail("invalid-answer");
	const values: BatchAnswerValue[] = [];
	for (let i = 0; i < pending.questions.length; i++) {
		const q = pending.questions[i];
		const raw: unknown = rec.answers[i];
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("invalid-answer");
		const item = raw as Record<string, unknown>;
		if (Object.keys(item).some((key) => !["select", "text", "comment", "skip"].includes(key))) return fail("invalid-answer");
		const kinds = [item.select !== undefined, item.text !== undefined, item.skip !== undefined].filter(Boolean).length;
		if (kinds !== 1) return fail("invalid-answer");
		if (item.skip !== undefined) {
			if (item.skip !== true || !pending.batch || item.comment !== undefined) return fail("invalid-answer");
			values.push({ status: "skipped" });
			continue;
		}
		if (item.text !== undefined) {
			const text = safeAnswerText(item.text);
			if (!text || item.comment !== undefined || (q.options.length > 0 && !q.allowFreeform)) return fail("invalid-answer");
			values.push({ status: "answered", response: { kind: "freeform", text } });
			continue;
		}
		if (!Array.isArray(item.select) || q.options.length === 0) return fail("invalid-answer");
		const selections = item.select.map(safeAnswerText);
		if (selections.length === 0 || selections.some((s) => s === undefined || !q.options.includes(s))) return fail("invalid-answer");
		if (new Set(selections).size !== selections.length || (!q.allowMultiple && selections.length !== 1)) return fail("invalid-answer");
		let comment: string | undefined;
		if (item.comment !== undefined) {
			if (q.allowComment !== true) return fail("invalid-answer");
			comment = safeAnswerText(item.comment);
			if (!comment) return fail("invalid-answer");
		}
		const chosen = selections as string[];
		values.push({
			status: "answered",
			response: comment ? { kind: "selection", selections: chosen, comment } : { kind: "selection", selections: chosen },
		});
	}
	if (pending.batch) return { ok: true, value: values };
	const only = values[0];
	return only.status === "answered" ? { ok: true, value: only.response } : fail("invalid-answer");
}

function lstatOrUndefined(file: string): fs.Stats | undefined {
	try { return fs.lstatSync(file); } catch { return undefined; }
}

function isOwnerOnly(st: fs.Stats): boolean {
	if (process.platform === "win32" || typeof process.getuid !== "function") return true;
	return st.uid === process.getuid() && (st.mode & 0o077) === 0;
}

/**
 * `<agentDir>/question-hub/remote/<sha256(handle)[:32]>`. Every level below the agent directory must be a real
 * directory (no symbolic link or junction) owned by this user without group/other access, and the result must stay
 * inside the agent directory.
 */
export function resolveRemoteChannel(
	agentDir: string, terminal: string, create: boolean,
): { dir: string } | { error: "missing" | "unsafe" } {
	if (typeof agentDir !== "string" || !path.isAbsolute(agentDir) || agentDir.includes("\0")) return { error: "unsafe" };
	if (!isValidTerminalHandle(terminal)) return { error: "unsafe" };
	let base: string;
	try {
		if (create) fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
		base = fs.realpathSync.native(agentDir);
	} catch {
		return { error: create ? "unsafe" : "missing" };
	}
	const key = createHash("sha256").update(terminal, "utf8").digest("hex").slice(0, 32);
	let dir = base;
	for (const part of ["question-hub", "remote", key]) {
		dir = path.join(dir, part);
		let st = lstatOrUndefined(dir);
		if (!st) {
			if (!create) return { error: "missing" };
			try {
				fs.mkdirSync(dir, { mode: 0o700 });
				if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") return { error: "unsafe" };
			}
			st = lstatOrUndefined(dir);
		}
		if (!st || st.isSymbolicLink() || !st.isDirectory() || !isOwnerOnly(st)) return { error: "unsafe" };
	}
	try {
		const rel = path.relative(base, fs.realpathSync.native(dir));
		if (rel === "" || path.isAbsolute(rel) || rel.split(path.sep)[0] === "..") return { error: "unsafe" };
	} catch {
		return { error: "unsafe" };
	}
	return { dir };
}

/** Read a regular, non-link file of at most `maxBytes`, refusing a file swapped in after the check. */
function readBoundedFile(file: string, maxBytes: number): string | undefined {
	const before = lstatOrUndefined(file);
	if (!before || before.isSymbolicLink() || !before.isFile() || before.size > maxBytes || !isOwnerOnly(before)) return undefined;
	const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
		const st = fs.fstatSync(fd);
		if (!st.isFile() || st.size > maxBytes || st.ino !== before.ino || st.dev !== before.dev) return undefined;
		const buffer = Buffer.alloc(st.size);
		const read = st.size === 0 ? 0 : fs.readSync(fd, buffer, 0, st.size, 0);
		return buffer.subarray(0, read).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closing a read-only descriptor cannot lose data */ }
	}
}

function writePrivateJson(file: string, value: unknown): void {
	const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(value), { encoding: "utf8", mode: 0o600, flag: "wx" });
		fs.renameSync(tmp, file);
	} finally {
		removeQuietly(tmp);
	}
}

function removeQuietly(file: string): void {
	try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
}

const pendingFile = (dir: string) => path.join(dir, "pending.json");
const answerFile = (dir: string, id: string) => path.join(dir, `answer-${id}.json`);
// One result per submission, so a later answer or question never replaces the result an earlier CLI waits for.
const resultFile = (dir: string, id: string, submission: string) => path.join(dir, `result-${id}-${submission}.json`);
const STALE_CHANNEL_FILE_MS = 10 * 60_000;
const CONFIRM_MS = 3_000;

function writeResult(dir: string, id: string, submission: string | undefined, status: "applied" | "rejected" | "closed", reason?: string): void {
	if (!submission) return;
	try {
		writePrivateJson(resultFile(dir, id, submission), reason ? { v: 1, questionId: id, status, reason } : { v: 1, questionId: id, status });
	} catch { /* the CLI then reports unconfirmed */ }
}

/** True when pi-ask-user's answer text for this value would read as a design-gate approval or skip. */
function remoteAnswerIsDesignGate(value: RemoteValue, cwd: string, pending: RemotePending, heading?: string): boolean {
	try {
		const { config, matchesPhrase } = designGatePhrases(cwd);
		// What pi-ask-user's formatResponseSummary puts after "User answered:", plus each part alone.
		const texts = (r: AskResponseValue): string[] => r.kind === "freeform"
			? [r.text]
			: [r.comment ? `${r.selections.join(", ")} — ${r.comment}` : r.selections.join(", "), ...r.selections, ...(r.comment ? [r.comment] : [])];
		const all = Array.isArray(value) ? value.flatMap((a) => (a.status === "answered" ? texts(a.response) : [])) : texts(value);
		if (Array.isArray(value)) {
			// A batch has no leading "User answered:" marker. design-gate finds the first one
			// anywhere in the rendered result, including in a heading, question or remote answer.
			const count = value.filter((a) => a.status === "answered").length;
			const lines = value.map((a, i) => {
				const summary = a.status === "answered" ? texts(a.response)[0] : "(skipped)";
				return `${i + 1}. ${pending.questions[i].question} → ${summary}`;
			});
			const extracted = answerFromAskUser([heading, `User answered ${count} of ${value.length} questions:`, ...lines].join("\n"));
			if (extracted) all.push(extracted);
		}
		const now = Date.now();
		return all.some((text) => matchesPhrase(text) || parseApproval(text, config, now) !== undefined);
	} catch {
		return true;
	}
}

function readRemotePending(dir: string): RemotePending | undefined {
	try {
		const text = readBoundedFile(pendingFile(dir), MAX_PENDING_FILE_BYTES);
		if (text === undefined) return undefined;
		const parsed = JSON.parse(text) as RemotePending;
		const valid = parsed && parsed.v === 1 && isValidTerminalHandle(parsed.terminal) && isValidQuestionId(parsed.questionId)
			&& typeof parsed.batch === "boolean" && Array.isArray(parsed.questions) && parsed.questions.length > 0
			&& parsed.questions.every((q) => q && typeof q.question === "string" && Array.isArray(q.options)
				&& q.options.every((o) => typeof o === "string") && typeof q.allowMultiple === "boolean"
				&& typeof q.allowFreeform === "boolean" && (q.allowComment === undefined || typeof q.allowComment === "boolean"));
		return valid ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** Claim the answer for `id` once: rename is atomic, so of two consumers only one gets the file. */
function takeRemoteAnswer(
	dir: string, id: string,
): { ok: true; answer: unknown; submission?: string } | { ok: false; reason: string } | undefined {
	const claimed = path.join(dir, `.claimed-${id}-${randomBytes(6).toString("hex")}.json`);
	try {
		fs.renameSync(answerFile(dir, id), claimed);
	} catch {
		// ENOENT: nothing to claim. EPERM/EBUSY (another process holds the file): leave it for the next poll.
		return undefined;
	}
	try {
		const text = readBoundedFile(claimed, MAX_ANSWER_FILE_BYTES);
		if (text === undefined) return { ok: false, reason: "unsafe-file" };
		const answer: unknown = JSON.parse(text);
		const submission = answer && typeof answer === "object" ? (answer as Record<string, unknown>).submission : undefined;
		return { ok: true, answer, ...(isValidQuestionId(submission) ? { submission } : {}) };
	} catch {
		return { ok: false, reason: "invalid-json" };
	} finally {
		removeQuietly(claimed);
	}
}
export interface RemoteAskHandle {
	readonly questionId: string;
	/** The waiting questions as the CLI validates them (popup order, accepted answer kinds). */
	readonly questions: readonly RemoteQuestion[];
	/** True once a remote answer reached the popup; the direct-answer status then stays silent. */
	readonly resolvedRemotely: boolean;
	/** Check for an answer now (the interval calls this too). */
	poll(): void;
	/** Restore the UI functions, stop polling and close the channel. Safe to call twice. */
	dispose(): void;
}

type UiFn = (...args: any[]) => any;

/** pi-ask-user's comment setting (0.17, 0.18): call parameter, then PI_ASK_USER_ALLOW_COMMENT, then `<agentDir>/ask-user.json`. */
function askAllowComment(input: unknown, agentDir: string): boolean {
	const param = (input as Record<string, unknown>).allowComment;
	if (typeof param === "boolean") return param;
	const env = process.env.PI_ASK_USER_ALLOW_COMMENT?.trim().toLowerCase();
	if (env && ["1", "true", "yes", "on"].includes(env)) return true;
	if (env && ["0", "false", "no", "off"].includes(env)) return false;
	try {
		const settings = JSON.parse(readBoundedFile(path.join(agentDir, "ask-user.json"), MAX_PENDING_FILE_BYTES) ?? "{}") as { allowComment?: unknown };
		return settings.allowComment === true;
	} catch {
		return false;
	}
}

/** An echo can reuse a card only if the displayed options and the accepted answer forms still match. */
export function remoteAskIdentity(input: unknown, agentDir: string): string {
	const rec = input as Record<string, unknown>;
	const entries = Array.isArray(rec.questions) ? rec.questions : [rec];
	const rows = entries.map((q) => [parseQuestionItem(q), q?.context, q?.allowMultiple === true, q?.allowFreeform !== false]);
	return createHash("sha256").update(JSON.stringify([rec.question, rows, askAllowComment(input, agentDir)])).digest("hex");
}

/**
 * pi-ask-user's popup component for exactly this question, by its own field names (AskComponent: question, options
 * with `title`, allowMultiple, allowComment; BatchAskComponent: questions, settings.allowComment). Undefined when the
 * component belongs to any other popup.
 */
function matchAskComponent(component: unknown, pending: RemotePending, input: Record<string, unknown>, heading?: string): { allowComment: boolean } | undefined {
	if (!component || typeof component !== "object") return undefined;
	const c = component as Record<string, unknown>;
	const entries = Array.isArray(input.questions) ? input.questions : [input];
	const same = (entry: unknown, i: number): boolean => {
		if (!entry || typeof entry !== "object") return false;
		const e = entry as Record<string, unknown>;
		const q = pending.questions[i];
		const raw = entries[i];
		const context = typeof raw.context === "string" ? raw.context.trim() || undefined : undefined;
		if (e.question !== (pending.batch ? q.question : raw.question) || e.context !== context
			|| e.allowMultiple !== q.allowMultiple || e.allowFreeform !== q.allowFreeform
			|| !Array.isArray(e.options) || e.options.length !== q.options.length) return false;
		const options = parseQuestionItem(raw)?.options;
		return e.options.every((option: unknown, j: number) => {
			if (!option || typeof option !== "object") return false;
			const o = option as Record<string, unknown>;
			return o.title === q.options[j] && (typeof o.description === "string" ? o.description.trim() || undefined : undefined) === options?.[j]?.description;
		});
	};
	const flag = (value: unknown) => typeof value === "boolean" && (input.allowComment === undefined || input.allowComment === value)
		? { allowComment: value } : undefined;
	if (!pending.batch) return same(c, 0) ? flag(c.allowComment) : undefined;
	const questions = c.questions;
	if (c.heading !== heading || !Array.isArray(questions) || questions.length !== pending.questions.length) return undefined;
	if (!questions.every(same)) return undefined;
	const settings = c.settings;
	return flag(settings && typeof settings === "object" ? (settings as Record<string, unknown>).allowComment : undefined);
}

/**
 * Arm the remote answer path for one ask_user call. Only pi-ask-user's own `ui.custom` popup for this question (see
 * `matchAskComponent`) or, for a question without options, the `ui.input` with exactly pi-ask-user's prompt and
 * placeholder is captured, once; any other popup passes through. A remote value reaches it only after validation
 * against the same question.
 */
export function armRemoteAsk(params: {
	ui: unknown;
	agentDir: string;
	terminal: string;
	input: unknown;
	questionId: string;
	/** Project folder whose design-gate phrases a remote answer must not carry. */
	cwd: string;
	pollMs?: number;
}): RemoteAskHandle | undefined {
	const shape = remoteQuestionsFromAskInput(params.input);
	if (!shape || !isValidQuestionId(params.questionId) || !isValidTerminalHandle(params.terminal)) return undefined;
	const ui = params.ui as Record<string, unknown> | undefined;
	if (!ui || typeof ui !== "object" || typeof ui.custom !== "function" || Object.isFrozen(ui)) return undefined;
	const channel = resolveRemoteChannel(params.agentDir, params.terminal, true);
	if (!("dir" in channel)) return undefined;
	const { dir } = channel;
	const id = params.questionId;
	const allowComment = askAllowComment(params.input, params.agentDir);
	const pending: RemotePending = {
		v: 1, terminal: params.terminal, questionId: id, batch: shape.batch,
		questions: shape.questions.map((q) => ({ ...q, allowComment })),
	};
	try {
		for (const name of fs.readdirSync(dir)) {
			const other = /^answer-([0-9a-f]{32})\.json$/.exec(name);
			if (other) {
				// An answer left for an earlier question must not reach this popup; tell its CLI the question closed.
				const got = takeRemoteAnswer(dir, other[1]);
				if (got?.ok) writeResult(dir, other[1], got.submission, "closed");
			} else if (/^(?:result-|\.claimed-|\.answer-|pending\.json\.)/.test(name)) {
				// A CLI may still be waiting on these; only files abandoned for 10 minutes go.
				const st = lstatOrUndefined(path.join(dir, name));
				if (st && Date.now() - st.mtimeMs > STALE_CHANNEL_FILE_MS) removeQuietly(path.join(dir, name));
			}
		}
		writePrivateJson(pendingFile(dir), pending);
	} catch {
		return undefined;
	}

	const origCustom = ui.custom as UiFn;
	const origInput = typeof ui.input === "function" ? (ui.input as UiFn) : undefined;
	const freeformOnly = !shape.batch && shape.questions[0].options.length === 0;
	// pi-ask-user's ui.input prompt for a question without options (the untrimmed question, trimmed context).
	const rawAsk = params.input as Record<string, unknown>;
	const heading = shape.batch && typeof rawAsk.question === "string" ? rawAsk.question.trim() || undefined : undefined;
	const askContext = typeof rawAsk.context === "string" ? rawAsk.context.trim() || undefined : undefined;
	const inputPrompt = askContext ? `${String(rawAsk.question)}\n\nContext:\n${askContext}` : String(rawAsk.question);
	let closed = false;
	let captured = false;
	let resolvedRemotely = false;
	let deliver: ((value: RemoteValue) => void) | undefined;
	const release = () => { deliver = undefined; };

	const wrappedCustom: UiFn = function (this: unknown, factory: unknown, options: unknown) {
		if (closed || captured || freeformOnly || typeof factory !== "function") return origCustom.call(this, factory, options);
		let mine = false;
		const watched = (tui: unknown, theme: unknown, keybindings: unknown, done: (value: unknown) => void) => {
			const component: unknown = (factory as UiFn)(tui, theme, keybindings, done);
			const match = closed || captured ? undefined : matchAskComponent(component, pending, rawAsk, heading);
			if (match) {
				captured = mine = true;
				deliver = (value) => done(value);
				// The popup's own comment setting wins over the one guessed at arm time.
				if (pending.questions.some((q) => q.allowComment !== match.allowComment)) {
					for (const q of pending.questions) q.allowComment = match.allowComment;
					try { writePrivateJson(pendingFile(dir), pending); } catch { /* the session still checks the popup's value at poll */ }
				}
			}
			return component;
		};
		const result = origCustom.call(this, watched, options);
		const settle = () => { if (mine) release(); };
		Promise.resolve(result).then(settle, settle);
		return result;
	};
	const wrappedInput: UiFn = function (this: unknown, title: unknown, placeholder: unknown, opts: unknown) {
		if (closed || captured || !freeformOnly || title !== inputPrompt || placeholder !== "Type your answer...") {
			return (origInput as UiFn).call(this, title, placeholder, opts);
		}
		captured = true;
		const controller = new AbortController();
		const outer = (opts as { signal?: unknown } | undefined)?.signal;
		const signal = outer instanceof AbortSignal ? AbortSignal.any([outer, controller.signal]) : controller.signal;
		let remoteText: string | undefined;
		deliver = (value) => {
			if (Array.isArray(value) || value.kind !== "freeform") throw new Error("freeform only");
			remoteText = value.text;
			controller.abort();
		};
		const dialogOpts = opts && typeof opts === "object" ? { ...(opts as object), signal } : { signal };
		return Promise.resolve((origInput as UiFn).call(this, title, placeholder, dialogOpts)).then(
			(value) => remoteText ?? value,
			(error) => {
				if (remoteText !== undefined) return remoteText;
				throw error;
			},
		).finally(release);
	};
	ui.custom = wrappedCustom;
	if (origInput) ui.input = wrappedInput;

	const poll = () => {
		if (closed || !deliver) return;
		const got = takeRemoteAnswer(dir, id);
		if (!got?.ok) return; // nothing claimed, or a file without a readable submission to answer
		const respond = (status: "applied" | "rejected" | "closed", reason?: string) => writeResult(dir, id, got.submission, status, reason);
		const checked = validateRemoteAnswer(pending, got.answer, params.terminal);
		if (!checked.ok) return respond("rejected", checked.reason);
		// design-gate records an approval from any ask_user answer text; that approval must stay local.
		if (remoteAnswerIsDesignGate(checked.value, params.cwd, pending, heading)) return respond("rejected", "design-gate");
		// A file locked through every withdrawal attempt must not outlive the CLI's confirmation window.
		const expiresAt = (got.answer as Record<string, unknown>).expiresAt;
		if (expiresAt !== undefined && (typeof expiresAt !== "number" || Date.now() >= expiresAt)) return respond("closed");
		const target = deliver;
		deliver = undefined;
		resolvedRemotely = true;
		try {
			target(checked.value);
			respond("applied");
		} catch {
			resolvedRemotely = false;
			respond("rejected", "popup-closed");
		}
	};
	const timer = setInterval(poll, Math.max(10, params.pollMs ?? REMOTE_POLL_MS));
	timer.unref?.();

	return {
		questionId: id,
		questions: pending.questions,
		get resolvedRemotely() { return resolvedRemotely; },
		poll,
		dispose() {
			if (closed) return;
			closed = true;
			deliver = undefined;
			clearInterval(timer);
			// Another extension may have wrapped these after us; then its wrapper stays in place.
			if (ui.custom === wrappedCustom) ui.custom = origCustom;
			if (origInput && ui.input === wrappedInput) ui.input = origInput;
			if (readRemotePending(dir)?.questionId === id) removeQuietly(pendingFile(dir));
			const got = takeRemoteAnswer(dir, id);
			if (got?.ok) writeResult(dir, id, got.submission, "closed");
		},
	};
}
// ---------------------------------------------------------------------------
// Remote answer CLI: node question-hub.ts answer --terminal <handle> --question-id <id> ...
// ---------------------------------------------------------------------------

interface CliItem { options: number[]; select: string[]; text?: string; comment?: string; skip?: boolean }

export async function runRemoteAnswerCli(
	argv: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
	opts: { sleep?: (ms: number) => Promise<void>; home?: string } = {},
): Promise<{ code: 0 | 1; output: string }> {
	const done = (result: Record<string, unknown>) => ({ code: (result.ok === true ? 0 : 1) as 0 | 1, output: JSON.stringify(result) });
	const fail = (error: string, extra: Record<string, unknown> = {}) => done({ ok: false, error, ...extra });
	if (argv[0] !== "answer") return fail("bad-args");
	let terminal: string | undefined;
	let questionId: string | undefined;
	let agentDir: string | undefined;
	let waitMs = 10_000;
	let current = 1;
	const items = new Map<number, CliItem>();
	const item = () => {
		let found = items.get(current);
		if (!found) items.set(current, found = { options: [], select: [] });
		return found;
	};
	for (let i = 1; i < argv.length; i++) {
		const flag = argv[i];
		if (flag === "--skip") { item().skip = true; continue; }
		const value = argv[i + 1];
		if (value === undefined || value.includes("\0")) return fail("bad-args");
		i++;
		const count = /^\d{1,6}$/.test(value) ? Number(value) : Number.NaN;
		switch (flag) {
			case "--terminal": terminal = value; break;
			case "--question-id": questionId = value; break;
			case "--agent-dir": agentDir = value; break;
			case "--wait-ms":
				if (!(count >= 0 && count <= 120_000)) return fail("bad-args");
				waitMs = count;
				break;
			case "--q":
				if (!(count >= 1 && count <= 4)) return fail("bad-args");
				current = count;
				break;
			case "--option":
				if (!(count >= 1)) return fail("bad-args");
				item().options.push(count);
				break;
			case "--select": item().select.push(value); break;
			case "--text":
				if (item().text !== undefined) return fail("bad-args");
				item().text = value;
				break;
			case "--comment":
				if (item().comment !== undefined) return fail("bad-args");
				item().comment = value;
				break;
			default: return fail("bad-args");
		}
	}
	if (!isValidTerminalHandle(terminal)) return fail("bad-terminal");
	if (!isValidQuestionId(questionId)) return fail("bad-question-id");
	const channel = resolveRemoteChannel(agentDir ?? resolveAgentDir(env, opts.home), terminal, false);
	if (!("dir" in channel)) return fail(channel.error === "unsafe" ? "unsafe-path" : "no-pending");
	const { dir } = channel;
	const pending = readRemotePending(dir);
	if (!pending || pending.terminal !== terminal || pending.questionId !== questionId) return fail("no-pending");
	if ([...items.keys()].some((n) => n > pending.questions.length)) return fail("invalid-answer");
	const answers: RemoteAnswerItem[] = [];
	for (let n = 1; n <= pending.questions.length; n++) {
		const given = items.get(n);
		if (!given) return fail("invalid-answer");
		const labels = given.options.map((o) => pending.questions[n - 1].options[o - 1]);
		if (labels.some((label) => label === undefined)) return fail("invalid-answer");
		const answer: RemoteAnswerItem = {};
		const select = [...labels, ...given.select];
		if (select.length) answer.select = select;
		if (given.text !== undefined) answer.text = given.text;
		if (given.skip) answer.skip = true;
		if (given.comment !== undefined) answer.comment = given.comment;
		answers.push(answer);
	}
	const submission = randomBytes(16).toString("hex");
	const expiresAt = waitMs === 0 ? undefined : Date.now() + waitMs + CONFIRM_MS;
	const payload = { v: 1, terminal, questionId, submission, answers, expiresAt };
	const checked = validateRemoteAnswer(pending, payload, terminal);
	if (!checked.ok) return fail(checked.reason);
	const json = JSON.stringify(payload);
	if (Buffer.byteLength(json, "utf8") > MAX_ANSWER_FILE_BYTES) return fail("invalid-answer");

	const target = answerFile(dir, questionId);
	const tmp = path.join(dir, `.answer-${questionId}-${randomBytes(6).toString("hex")}.tmp`);
	try {
		fs.writeFileSync(tmp, json, { encoding: "utf8", mode: 0o600, flag: "wx" });
		// A hard link publishes the complete file and fails when an answer already exists (no overwrite race).
		fs.linkSync(tmp, target);
	} catch (error) {
		return fail((error as NodeJS.ErrnoException)?.code === "EEXIST" ? "already-answered" : "unsafe-path");
	} finally {
		removeQuietly(tmp);
	}
	if (waitMs === 0) return done({ ok: true, questionId, status: "queued" });
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const ownResult = resultFile(dir, questionId, submission);
	const readResult = () => {
		const text = readBoundedFile(ownResult, 4096);
		if (text === undefined) return undefined;
		removeQuietly(ownResult);
		try {
			const result = JSON.parse(text) as { status?: unknown; reason?: unknown };
			if (result.status === "applied") return done({ ok: true, questionId, status: "applied" });
			if (result.status === "closed") return fail("closed");
			return fail("rejected", typeof result.reason === "string" ? { reason: result.reason } : {});
		} catch {
			return fail("rejected");
		}
	};
	const deadline = Date.now() + waitMs;
	for (;;) {
		const result = readResult();
		if (result) return result;
		if (Date.now() >= deadline) break;
		await sleep(100);
	}
	// Withdraw the answer so the session can never apply it after we report failure; only our own withdrawal is a timeout.
	const withdrawn = path.join(dir, `.claimed-${questionId}-${randomBytes(6).toString("hex")}.json`);
	for (let attempt = 1; ; attempt++) {
		try {
			fs.renameSync(target, withdrawn);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if ((code === "EPERM" || code === "EBUSY") && attempt < 5) {
				await sleep(50);
				continue;
			}
			break; // ENOENT: the session claimed it; otherwise it may still do so
		}
		let mine = false;
		try { mine = (JSON.parse(readBoundedFile(withdrawn, MAX_ANSWER_FILE_BYTES) ?? "{}") as { submission?: unknown }).submission === submission; } catch { /* not ours */ }
		if (mine) {
			removeQuietly(withdrawn);
			return fail("timeout");
		}
		// Another CLI's answer, published after the session claimed ours: put it back.
		try { fs.linkSync(withdrawn, target); } catch { /* a newer answer took its place */ }
		removeQuietly(withdrawn);
		break;
	}
	const confirmBy = Date.now() + CONFIRM_MS;
	for (;;) {
		const result = readResult();
		if (result) return result;
		if (Date.now() >= confirmBy) return fail("unconfirmed");
		await sleep(100);
	}
}

function isMainModule(): boolean {
	try {
		const entry = process.argv[1];
		if (!entry) return false;
		const norm = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
		return norm(entry) === norm(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMainModule()) {
	void runRemoteAnswerCli(process.argv.slice(2)).then(({ code, output }) => {
		process.stdout.write(`${output}\n`);
		process.exitCode = code;
	});
}
