/**
 * Shared handoff state: xiegent-task and xiegent-ux/bg publish snapshot readers,
 * and xiegent-ux/handoff records lead user prompts per session. Each extension
 * loads through its own jiti loader (moduleCache: false), so the state lives on
 * globalThis under a Symbol.for key and is updated in place.
 * No pi imports: tests import this module directly.
 */
import { randomUUID } from "node:crypto";
import { stripInvisible } from "./invisible.ts";
import { redactText } from "./redact.ts";

export const HANDOFF_STATE_KEY = Symbol.for("xiegent.handoff.v1");

export interface TaskSnapshotItem {
	id: string;
	label: string;
	status: "queued" | "running" | "completed" | "error" | "cancelled";
	delivered: boolean;
	resumeKey?: string;
}

export interface BgSnapshotItem {
	id: string;
	label: string;
	status: "starting" | "running";
}

export interface PromptItem {
	id: string;
	source: "interactive" | "telegram" | "unknown";
	text: string;
	incomplete?: true;
}

export interface DecisionItem {
	id: string;
	question: string;
	answer: string;
	incomplete?: true;
}

export const RAW_HARD_MAX_CP = 200_000;
export const PROMPT_STORAGE_MAX_CP = 2_000;
export const OVERLONG_PLACEHOLDER = "(길이 초과 생략)";

const MAX_SESSIONS = 8;

interface SharedHandoffState {
	sources: { task?: () => TaskSnapshotItem[]; bg?: () => BgSnapshotItem[] };
	promptsBySession: Map<string, PromptItem[]>;
}

function slot(): Record<symbol, unknown> {
	return globalThis as unknown as Record<symbol, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ensureState(): SharedHandoffState {
	const g = slot();
	const current = g[HANDOFF_STATE_KEY];
	if (isPlainObject(current)) {
		const state = current as unknown as SharedHandoffState;
		if (!isPlainObject(state.sources)) state.sources = {};
		if (!(state.promptsBySession instanceof Map)) state.promptsBySession = new Map();
		return state;
	}
	const fresh: SharedHandoffState = {
		sources: {},
		promptsBySession: new Map(),
	};
	g[HANDOFF_STATE_KEY] = fresh;
	return fresh;
}

export function registerTaskSnapshot(read: () => TaskSnapshotItem[]): void {
	ensureState().sources.task = read;
}

export function registerBgSnapshot(read: () => BgSnapshotItem[]): void {
	ensureState().sources.bg = read;
}

export function readSharedSnapshots(): {
	tasks: TaskSnapshotItem[] | undefined;
	bg: BgSnapshotItem[] | undefined;
} {
	try {
		const current = slot()[HANDOFF_STATE_KEY];
		if (!isPlainObject(current)) return { tasks: undefined, bg: undefined };
		const sources = (current as { sources?: unknown }).sources;
		if (!isPlainObject(sources)) return { tasks: undefined, bg: undefined };
		const rec = sources as Record<string, unknown>;
		return { tasks: callSnapshot(rec.task), bg: callSnapshot(rec.bg) };
	} catch {
		return { tasks: undefined, bg: undefined };
	}
}

function callSnapshot<T>(fn: unknown): T[] | undefined {
	if (typeof fn !== "function") return undefined;
	try {
		const value: unknown = (fn as () => unknown)();
		return Array.isArray(value) ? (value as T[]) : undefined;
	} catch {
		return undefined;
	}
}

/** Code-point count with early exit once `limit` is exceeded. */
export function codePointCountExceeds(text: string, limit: number): boolean {
	let count = 0;
	for (const _ch of text) {
		count++;
		if (count > limit) return true;
	}
	return false;
}

/**
 * Storage preparation (design §11.7-2): NFKC and invisible removal on the whole
 * original, then whole-text redaction, and only then truncation to the storage
 * length. Raw text over the hard cap is never cut (a secret could straddle the
 * cut); the item becomes the overlong placeholder and is marked incomplete.
 */
export function prepareStoredText(
	raw: unknown,
	maxCp: number,
	redactFn: (text: string) => string = redactText,
): { text: string; incomplete: boolean } {
	if (typeof raw !== "string") return { text: "", incomplete: false };
	if (codePointCountExceeds(raw, RAW_HARD_MAX_CP)) {
		return { text: OVERLONG_PLACEHOLDER, incomplete: true };
	}
	const redacted = redactFn(stripInvisible(raw.normalize("NFKC")));
	const cps = Array.from(redacted);
	if (cps.length > maxCp) return { text: cps.slice(0, maxCp).join(""), incomplete: true };
	return { text: redacted, incomplete: false };
}

export function recordUserInput(sessionKey: string, text: string, source: unknown): void {
	try {
		if (typeof sessionKey !== "string" || sessionKey.length === 0) return;
		if (typeof text !== "string") return;
		let promptSource: PromptItem["source"] | undefined;
		if (source === "interactive") {
			const trimmed = text.trim();
			if (trimmed.length === 0 || trimmed.startsWith("/")) return;
			promptSource = "interactive";
		} else if (source === "extension" && text.startsWith("[telegram] ")) {
			promptSource = "telegram";
		} else {
			return;
		}
		const state = ensureState();
		// §11.9: a fresh id per input event, so a repeated sentence after a
		// restart never collides with a carried item's id and gets dropped.
		const id = "p:" + randomUUID();
		const prepared = prepareStoredText(text, PROMPT_STORAGE_MAX_CP);
		const item: PromptItem = {
			id,
			source: promptSource,
			text: prepared.text,
			...(prepared.incomplete ? { incomplete: true as const } : {}),
		};
		const existing = state.promptsBySession.get(sessionKey);
		if (existing) {
			existing.push(item);
			// LRU touch: move the session to the end.
			state.promptsBySession.delete(sessionKey);
			state.promptsBySession.set(sessionKey, existing);
			return;
		}
		if (state.promptsBySession.size >= MAX_SESSIONS) {
			const oldest = state.promptsBySession.keys().next().value;
			if (typeof oldest === "string") state.promptsBySession.delete(oldest);
		}
		state.promptsBySession.set(sessionKey, [item]);
	} catch {
		// Recording must never break the caller's input handler.
	}
}

export function readUserPrompts(sessionKey: string): PromptItem[] {
	try {
		if (typeof sessionKey !== "string" || sessionKey.length === 0) return [];
		const current = slot()[HANDOFF_STATE_KEY];
		if (!isPlainObject(current)) return [];
		const bySession = (current as { promptsBySession?: unknown }).promptsBySession;
		if (!(bySession instanceof Map)) return [];
		const list = bySession.get(sessionKey);
		if (!Array.isArray(list)) return [];
		return list.filter(isPromptItem).map((item) => ({ ...item }));
	} catch {
		return [];
	}
}

export function readUserInputs(sessionKey: string): string[] {
	return readUserPrompts(sessionKey).map((item) => item.text);
}

function isPromptItem(value: unknown): value is PromptItem {
	if (!isPlainObject(value)) return false;
	return (
		typeof value.id === "string" &&
		typeof value.text === "string" &&
		(value.source === "interactive" || value.source === "telegram" || value.source === "unknown")
	);
}
