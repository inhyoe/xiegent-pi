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
/** Process env override: off disables; any other non-empty value enables over xiegent-retro.json. */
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
	"[retro-gate] User criticism detected. Before fixing, save a retro to memory at notes/retro-*.md (problem / why / next / owner / prescription & falsification).";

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
	enabled: boolean;
	keywords: string[];
}

/** Reads the agent-dir xiegent-retro.json; missing or broken means the defaults. */
export function loadRetroConfig(agentDir?: string): RetroConfig {
	const envDir = process.env.PI_CODING_AGENT_DIR;
	const dir =
		(agentDir !== undefined && agentDir.trim() !== "" ? agentDir : undefined) ??
		(envDir !== undefined && envDir.trim() !== "" ? envDir : path.join(os.homedir(), ".pi", "agent"));
	let enabled = false;
	let keywords = [...DEFAULT_KEYWORDS];
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, "xiegent-retro.json"), "utf8"));
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			const rec = parsed as { enabled?: unknown; keywords?: unknown };
			if (rec.enabled === true) enabled = true;
			if (Array.isArray(rec.keywords) && rec.keywords.length > 0 && rec.keywords.every((k) => typeof k === "string")) {
				keywords = [...rec.keywords];
			}
		}
	} catch {
		/* fall through to defaults */
	}
	return { enabled, keywords };
}

/**
 * Whether the retro gate is active for the lead (opt-in): an explicit non-empty
 * `XIEGENT_RETRO` value wins (`off`, `false`, `0` and `no`, case-insensitive, disable);
 * when unset or whitespace, only `config.enabled === true` enables.
 */
export function isRetroEnabled(config: Pick<RetroConfig, "enabled">, env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env[RETRO_ENV] ?? "").trim();
	if (raw !== "") return !["off", "false", "0", "no"].includes(raw.toLowerCase());
	return config.enabled === true;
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
			"Does this user message point out an agent mistake, slowness, failure, rule violation, or express frustration with the agent's work?",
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
	return prompt.includes(SKIP_PHRASE) || prompt.trim().toLowerCase() === "skip retro";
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
 * Never blocked: reading, search, memory, ask_user, and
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
export const RETRO_LINK_HINT = ' If a rules line exists, add one line to the note: Related rule: "<12+ chars copied verbatim from that line>"';

/**
 * The invisible retro instruction (R2, at most 5 lines): save the retro before
 * fixing, follow skills/retro/SKILL.md, and propose turning a checkable lesson
 * into an automated check (R7).
 */
export function retroInjection(): string {
	return [
		RETRO_MARKER,
		"User criticism detected. Before fixing, save a retro with the memory tool (action add) to notes/retro-YYYY-MM-DD-<slug>.md (scope project for project-specific mistakes, global for workflow mistakes)." +
			RETRO_LINK_HINT,
		"Before saving, use memory search and read to look for a rules line or note covering the same mistake. If one exists, do not add a new line; record why that line did not work.",
		"5 retro items: (1) Problem: what went wrong (2) Why missed (missing step or check) (3) Next: what to do differently and how (4) Owner: one path where the mistake happened or could have been prevented (5) Prescription & falsification (if prescribed, the assumption and cheapest experiment to break it; observation is allowed for a first-time one-off slip). Follow skills/retro/SKILL.md and write the retro summary at the top of your reply to the user.",
		"Only when the same mistake has happened twice or more and the 'Next' item can be checked by machine (formatting, lint, path filter, pre-push check, etc.), add a one-line proposal to turn it into a check (hook, CI, gate) in addition to saving to memory. Review editing or removing an existing rule before adding a new check.",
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
