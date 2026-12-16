/**
 * xiegent-question-hub 순수 로직: pi import 없음, 시험이 직접 import한다.
 *
 * Orca 안에서 실행 중인 로컬 pi 리드 세션의 질문(ask_user 또는 agent_settled의 `결정 요청:`)을
 * opt-in 설정된 Orca 봇(`--to bot:<name> --type question`)으로 안전하게 전달하기 위한
 * 설정 해석, 바이너리 해석, 마스킹·상한, design-gate 제외, 에코 방지, 전송 헬퍼를 제공한다.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULTS, loadConfig, parseApproval, type DesignGateConfig } from "../../xiegent-guard/design-gate/gate.ts";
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
	if (typeof raw === "string") {
		const label = raw.trim();
		return label ? { label } : undefined;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	const labelRaw =
		typeof rec.label === "string"
			? rec.label
			: typeof rec.title === "string"
				? rec.title
				: typeof rec.value === "string"
					? rec.value
					: "";
	const label = labelRaw.trim();
	if (!label) return undefined;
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
	const multiSelect = typeof rec.multiSelect === "boolean" ? rec.multiSelect : undefined;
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
export function isDesignGateQuestion(input: unknown, cwd: string): boolean {
	try {
		const questions = parseAskUserInput(input);
		if (questions.length === 0) return false;
		const config: DesignGateConfig = loadConfig(cwd)?.config ?? { paths: [] };
		const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
		const approveNorm = norm(config.approvePhrase || DEFAULTS.approvePhrase);
		const skipNorm = norm(config.skipPhrase || DEFAULTS.skipPhrase);
		const matchesPhrase = (text: string | undefined): boolean => {
			if (!text) return false;
			const n = norm(text);
			return (approveNorm !== "" && n.includes(approveNorm)) || (skipNorm !== "" && n.includes(skipNorm));
		};
		for (const q of questions) {
			if (matchesPhrase(q.question) || matchesPhrase(q.header)) return true;
			for (const opt of q.options) {
				if (matchesPhrase(opt.label) || matchesPhrase(opt.description)) return true;
				if (parseApproval(opt.label, config, 0) !== undefined) return true;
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

/** 전송 본문 포맷 조립 후 전체 원본 마스킹·제어문자 제거·4,000B 바이트 상한 적용. */
export function formatQuestionBody(params: {
	cwd: string;
	terminalHandle: string;
	source: QuestionSource;
	questionText: string;
	maxBytes?: number;
	language?: UiLanguage;
}): string {
	const labels = HUB_TEXT[params.language ?? "ko"];
	const projectName = path.basename(params.cwd) || "unknown";
	const sections = [
		`- ${labels.project}: ${sanitizeAndCapText(projectName, 128)}`,
		`- ${labels.terminal}: ${sanitizeAndCapText(params.terminalHandle, 128)}`,
		`- ${labels.source}: ${params.source}`,
		"",
		...(params.source === "ask_user" ? [labels.answer, ""] : []),
		`## ${labels.question}`,
		params.questionText,
	];
	return sanitizeAndCapText(sections.join("\n"), params.maxBytes ?? MAX_BODY_BYTES);
}

/** `orca orchestration send` CLI 인자 배열(셸 없이 execFile로 직접 전달). */
export function buildSendArgs(bot: string, subject: string, bodyFile: string): string[] {
	return [
		"orchestration",
		"send",
		"--to",
		`bot:${bot}`,
		"--type",
		"question",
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
			params.bin, buildSendArgs(params.bot, params.subject, bodyFile), params.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS,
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
