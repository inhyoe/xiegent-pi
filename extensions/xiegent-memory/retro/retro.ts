/**
 * Pure logic of the retro gate (specs/2026-11-03-retro-gate-design.md, R1~R7).
 * No pi imports: node tests import this file directly. The extension wrapper in
 * index.ts keeps the pending state and calls these functions for the lead only.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isReadOnlyBash, readOnlyBlockSentence } from "../../xiegent-guard/gate/gate.ts";

/** Marker heading the injected instruction; prompts already carrying it are skipped. */
export const RETRO_MARKER = "[xiegent-retro]";
/** Setting this env to off disables the whole extension. */
export const RETRO_ENV = "XIEGENT_RETRO";
/** A user reply containing this phrase releases one pending retro (R5). */
export const SKIP_PHRASE = "회고 스킵";
/** Jev probability at or above which a prompt counts as a 지적 (R1). */
export const JEV_THRESHOLD = 0.7;
/** Upper bound for one Jev judgment; past it the keyword fallback decides (R1). */
export const JEV_TIMEOUT_MS = 3000;
/** Decision log file name under ~/.xiegent/ (hash, probability, path, latency; never the text). */
export const RETRO_LOG = "retro-log.jsonl";

/** Reason returned when a change is blocked while a retro is pending (R3). */
export const BLOCK_REASON =
	"[retro-gate] 사용자 지적이 감지됐다. 고치기 전에 회고를 memory 에 notes/retro-*.md 로 저장하라 (문제 / 왜 놓쳤나 / 다음엔 / 원인 위치 / 처방·반증).";

/** Default 지적 keywords (R1); overridable via ~/.pi/agent/xiegent-retro.json. */
export const DEFAULT_KEYWORDS = [
	"왜 이리",
	"왜이리",
	"느려",
	"실패했",
	"정상이 아니",
	"또 ",
	"하지 말라",
	"잘못",
	"틀렸",
	"안 했",
	"안했",
	"짜증",
	"제대로",
];

export interface RetroConfig {
	keywords: string[];
}

/** Reads the agent-dir xiegent-retro.json; missing or broken means the defaults. */
export function loadRetroConfig(agentDir?: string): RetroConfig {
	const dir = agentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, "xiegent-retro.json"), "utf8"));
		const keywords = (parsed as { keywords?: unknown } | null)?.keywords;
		if (Array.isArray(keywords) && keywords.length > 0 && keywords.every((k) => typeof k === "string")) {
			return { keywords: [...keywords] };
		}
	} catch {
		/* fall through to defaults */
	}
	return { keywords: [...DEFAULT_KEYWORDS] };
}

/**
 * Whether a prompt qualifies for 지적 judgment (R1 exclusions): a user message
 * that is not a slash command, not a system injection, not a ≤4-char short
 * reply, and not already carrying the retro marker.
 */
export function isEligiblePrompt(prompt: string, messageType?: string): boolean {
	if (messageType !== "user") return false;
	const trimmed = prompt.trim();
	if (trimmed.startsWith("/")) return false;
	if (trimmed.startsWith("<")) return false;
	if (trimmed.includes(RETRO_MARKER)) return false;
	if (trimmed.replace(/\s+/g, "").length <= 4) return false;
	return true;
}

/** True when any keyword occurs in the prompt (R1 fallback path). */
export function matchesKeyword(prompt: string, keywords: string[]): boolean {
	return keywords.some((k) => k !== "" && prompt.includes(k));
}

/** The one Jev question: does this message point out an agent fault or grievance? */
export const RETRO_QUESTIONS = {
	pointed: {
		type: "bool",
		instructions:
			"이 사용자 메시지가 에이전트의 잘못·느림·실패·규칙 위반을 지적하거나, 에이전트 작업에 대한 불만·짜증을 드러내는가?",
	},
} as const;

/** Reads a Jev answer: p null means the judgment failed and the keyword path decides. */
export function jevVerdict(res: unknown): { pointed: boolean; p: number | null } {
	const rec = (typeof res === "object" && res !== null ? res : {}) as {
		stopReason?: unknown;
		answers?: unknown;
	};
	if (rec.stopReason !== "stop") return { pointed: false, p: null };
	const answers = (typeof rec.answers === "object" && rec.answers !== null ? rec.answers : {}) as Record<
		string,
		unknown
	>;
	const pointed = (typeof answers.pointed === "object" && answers.pointed !== null ? answers.pointed : {}) as {
		probability?: unknown;
	};
	const p = pointed.probability;
	if (typeof p !== "number" || !Number.isFinite(p)) return { pointed: false, p: null };
	return { pointed: p >= JEV_THRESHOLD, p };
}

/** True when the user asks to skip this one retro (R5). */
export function isSkipReply(prompt: string): boolean {
	return prompt.includes(SKIP_PHRASE);
}

/** Implementer roles whose task delegation is blocked while a retro is pending (R3). */
const RETRO_IMPLEMENTER_ROLES = ["backend", "frontend", "designer", "planner", "devops"];

/** True when a task call (single or batched) delegates to an implementer role or a category worker. */
function taskTargetsImplementer(input: Record<string, unknown>): boolean {
	const items: unknown[] =
		Array.isArray(input.tasks) && (input.tasks as unknown[]).length > 0 ? (input.tasks as unknown[]) : [input];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.category === "string" && rec.category.trim() !== "") return true;
		if (typeof rec.subagent_type === "string" && RETRO_IMPLEMENTER_ROLES.includes(rec.subagent_type.trim())) {
			return true;
		}
	}
	return false;
}

/**
 * Decides whether a lead tool call is blocked while a retro is pending (R3).
 * Blocked: edit, write, mutating bash, implementer/category task delegation.
 * Never blocked: reading, search, memory, ask_user, parallel_plan, and
 * explore/librarian/reviewer/security-reviewer/debugger/qa delegation.
 */
export function retroToolCall(
	toolName: string,
	input: Record<string, unknown>,
	pending: boolean,
): { block: true; reason: string } | undefined {
	if (!pending) return undefined;
	if (toolName === "edit" || toolName === "write") return { block: true, reason: BLOCK_REASON };
	if (toolName === "bash") {
		if (typeof input.command !== "string" || !isReadOnlyBash(input.command)) {
			return { block: true, reason: BLOCK_REASON + readOnlyBlockSentence(input.command) };
		}
		return undefined;
	}
	if (toolName === "task") {
		if (taskTargetsImplementer(input)) return { block: true, reason: BLOCK_REASON };
		return undefined;
	}
	return undefined;
}

const NEEDLES: Array<{ label: string; tests: RegExp[] }> = [
	{ label: "문제", tests: [/문제/, /problem/i] },
	// The narrowed /원인(?!\s*위치)/ keeps a single "원인 위치" line from
	// filling both needles (2026-11-11 retro backprop design, R3).
	{ label: "왜·원인", tests: [/왜/, /원인(?!\s*위치)/, /why/i] },
	{ label: "다음", tests: [/다음/, /next/i] },
	{ label: "원인 위치", tests: [/원인\s*위치/, /\bowner\b/i] },
];

export interface ReleaseInput {
	action?: unknown;
	target?: unknown;
	text?: unknown;
	isError?: boolean;
}

export type ReleaseCheck =
	| { released: true }
	| { released: false; retro: false }
	| { released: false; retro: true; missing: string[] };

/**
 * Validates a memory target as a safe retro note path (`notes/retro-<name>.md`)
 * and returns its note file name (`retro-<name>.md`), or `undefined` if invalid.
 */
export function retroNoteName(target: unknown): string | undefined {
	if (typeof target !== "string") return undefined;
	const normalized = target.replace(/\\/g, "/");
	if (!normalized.startsWith("notes/retro-") || !normalized.endsWith(".md")) return undefined;
	const noteName = normalized.slice("notes/".length);
	if (
		noteName.includes("/") ||
		noteName.includes("\\") ||
		noteName.includes("..") ||
		noteName.includes("\0") ||
		noteName.includes("\r") ||
		noteName.includes("\n")
	) {
		return undefined;
	}
	return noteName;
}

/** True when `target` names a safe retro note path (`notes/retro-<name>.md`). */
export function isRetroNoteTarget(target: unknown): boolean {
	return retroNoteName(target) !== undefined;
}

/**
 * Checks a memory tool result for the release condition (R4): a successful
 * add or replace save whose target is a safe retro note (`notes/retro-*.md`)
 * and whose text carries all four needles (문제/왜·원인/다음/원인 위치, English
 * problem/why/next/owner allowed). 처방·반증 stays free-form and is not a
 * needle. For replace, the caller passes the full stored note body read from
 * disk. Other actions (read/search/remove) never release.
 */
export function checkRelease(input: ReleaseInput): ReleaseCheck {
	if (input.isError) return { released: false, retro: false };
	const action = typeof input.action === "string" ? input.action : "";
	if (action !== "add" && action !== "replace") return { released: false, retro: false };
	if (!isRetroNoteTarget(input.target)) return { released: false, retro: false };
	const text = typeof input.text === "string" ? input.text : "";
	const missing = NEEDLES.filter((n) => !n.tests.some((re) => re.test(text))).map((n) => n.label);
	if (missing.length > 0) return { released: false, retro: true, missing };
	return { released: true };
}

/** Appended to retroInjection's second line: the 관련 규칙 label links a retro to its rules item for the recurrence ledger. */
export const RETRO_LINK_HINT = ' rules 줄이 있으면 노트에 줄 하나를 더하라: 관련 규칙: "<그 줄에서 그대로 옮긴 12자 이상>"';

/**
 * The invisible retro instruction (R2, at most 5 lines): save the retro before
 * fixing, follow skills/retro/SKILL.md, and propose turning a checkable lesson
 * into an automated check (R7).
 */
export function retroInjection(): string {
	return [
		RETRO_MARKER,
		"사용자 지적이 감지됐다. 고치기 전에 회고를 memory 도구(action add)로 notes/retro-YYYY-MM-DD-<slug>.md에 저장하라(프로젝트 고유 실수면 scope project, 작업 방식 실수면 global)." +
			RETRO_LINK_HINT,
		"저장 전에 memory search·read로 같은 실수를 다루는 rules 줄이나 노트를 먼저 찾아라. 있으면 새 줄을 add하지 말고 그 줄이 작동하지 않은 이유를 적어라.",
		"회고 5항목: (1) 무엇이 문제였나 (2) 왜 놓쳤나(빠진 단계·검사) (3) 다음엔 무엇을 어떻게 다르게 할지 (4) 원인 위치(실수가 났거나 예방할 수 있었던 곳 하나를 경로로) (5) 처방·반증(처방이 있으면 전제와 그 전제를 깨는 가장 싼 실험, 처음 난 1회성 실수면 관찰도 가능). 형식은 skills/retro/SKILL.md를 따르고, 사용자 답 첫머리에 회고 요약을 써라.",
		"같은 실수가 두 번째 이상이고 '다음엔'이 기계로 확인할 수 있을 때만(포맷·린트·경로 필터·push 전 확인 등) 메모리 저장에 더해 검사(훅·CI·게이트)로 만들자는 제안을 한 줄로 덧붙이라. 새 검사보다 기존 규칙 수정·삭제를 먼저 검토하라.",
	].join("\n");
}

/** Short hash of a prompt for the decision log (never the text itself). */
export function hashPrompt(prompt: string): string {
	return createHash("sha256").update(prompt, "utf8").digest("hex").slice(0, 16);
}

export interface RetroLogEntry {
	t: string;
	hash: string;
	p: number | null;
	via: "jev" | "keyword";
	ms: number;
}

/** One JSON log line per judgment (R5): hash, probability, path, latency. */
export function formatLogEntry(entry: RetroLogEntry): string {
	return JSON.stringify(entry);
}
