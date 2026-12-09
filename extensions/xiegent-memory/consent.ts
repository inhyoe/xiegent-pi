/**
 * Consent receipts for memory rules (docs/specs/2026-11-13-memory-consent-agreements-design.md,
 * narrowed by §13 and §14, which win over the earlier sections).
 *
 * A rules line may keep a 사용자 지시 / 사용자 결정 marker only when the line
 * without its trailing marker bundle is, after the closed trims of §14.3,
 * character-identical to one whole message the user typed this session
 * (interactive input or a /remember argument). Telegram input is not
 * evidence (§14.9-4: section/button prompts arrive indistinguishable).
 * There is no proposal-consent path and no partial matching.
 * Anything else is still saved, with the marker rewritten to 에이전트 제안.
 *
 * The genuine-message log is shared state on globalThis under a Symbol.for
 * key (each extension loads through its own jiti loader), updated in place
 * and repaired in place when tampered with. No pi imports: tests import
 * this module directly.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { PROTECTED_RULES_LINE, RULES_WRITE_REJECTED, type ConsentReviewer } from "./store.ts";

export const CONSENT_STATE_KEY = Symbol.for("xiegent.memory-consent.v1");
export const AGENT_PROPOSAL_LABEL = "에이전트 제안";
export const CONSENT_MIN_BODY = 4;
export const CONSENT_MAX_BODY = 400;
export const CONSENT_ENTRY_CHARS = 8192;
export const CONSENT_MAX_ENTRIES = 100;
export const CONSENT_MAX_CHECKED = 10;
export const TELEGRAM_PREFIX = "[telegram] ";

export const REFLECT_MARKER_LINE =
	"- mark a rules line 사용자 지시 or 사용자 결정 only when the line without the marker is exactly one whole [user] message of this session that has no question mark; otherwise mark it 에이전트 제안, because a marker without that evidence is rewritten to 에이전트 제안 when saved";
export const TOOL_MARKER_SENTENCE =
	"A rules line may carry 사용자 지시 or 사용자 결정 only when, without the marker, it is exactly one whole user message of this session that has no question mark; otherwise the marker is rewritten to 에이전트 제안.";

export function consentLine(n: number): string {
	return `[xiegent-consent] Rewrote the '사용자 지시/결정' marker to '에이전트 제안' on ${n} line(s) because no matching user message was found in this session. If the user actually said it, ask the user to repeat it and update that line with replace.`;
}
export function consentNotify(n: number): string {
	return `memory: 근거 없는 '사용자 지시/결정' 표식 ${n}개를 '에이전트 제안'으로 바꿔 저장했다`;
}

// ---------------------------------------------------------------- folding

/**
 * Characters deleted by folding: default-ignorable, format (Cf), and marks
 * (M, so a combining stroke cannot fake "="), plus the braille blank. The
 * `u` flag is required (§13.8): without it \p{Cf} is just five literals.
 */
const FOLD_DELETE_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{M}\u2800]/gu;
const FOLD_SPACE_RE = /[\p{White_Space}\p{Cc}]+/gu;

function foldWithStability(input: string): { text: string; stable: boolean } {
	let cur = input;
	let stable = false;
	for (let i = 0; i < 4; i++) {
		const next = cur.replace(FOLD_DELETE_RE, "").normalize("NFKC");
		if (next === cur) {
			stable = true;
			break;
		}
		cur = next;
	}
	const deleted = cur.replace(FOLD_DELETE_RE, "");
	return { text: deleted.replace(FOLD_SPACE_RE, " ").trim(), stable };
}

/**
 * §13.4 folding: [delete hidden/format/mark characters, then NFKC] repeated
 * to a fixed point (max 4 passes) plus one final delete, then whitespace
 * runs collapse to one space and the ends are trimmed.
 */
export function foldText(s: string): string {
	return typeof s === "string" ? foldWithStability(s).text : "";
}

/** foldText with every space removed, lowercased. */
export function squash(s: string): string {
	return foldText(s).replace(/ /g, "").toLowerCase();
}

const MARKER_RE = /사 ?용 ?자 ?(?:지 ?시|결 ?정)/;
const MARKER_RE_G = /사 ?용 ?자 ?(?:지 ?시|결 ?정)/g;

/** True when the folded item carries a 사용자 지시/결정 marker in any spacing. */
export function hasUserMarker(item: string): boolean {
	return typeof item === "string" && MARKER_RE.test(foldText(item));
}

// ---------------------------------------------------------------- shared log of genuine user messages

export type GenuineSource = "interactive" | "command" | "telegram";

export interface GenuineEntry {
	seq: number;
	source: GenuineSource;
	/** squash(text) capped at CONSENT_ENTRY_CHARS; what findGenuineMsgId compares. */
	norm: string;
	msgId: string;
	/** The message as typed; §14 compares raw text. */
	raw: string;
}

export interface ConsentState {
	version: 1;
	sessionKey: string;
	seq: number;
	entries: GenuineEntry[];
	/** The corrupt-ledger warning fires once per session (§13.9). */
	ledgerWarned: boolean;
}

function isValidEntry(e: unknown): e is GenuineEntry {
	if (e === null || typeof e !== "object" || Array.isArray(e)) return false;
	const r = e as Record<string, unknown>;
	return (
		typeof r.seq === "number" &&
		Number.isFinite(r.seq) &&
		(r.source === "interactive" || r.source === "command" || r.source === "telegram") &&
		typeof r.norm === "string" &&
		typeof r.msgId === "string" &&
		/^[0-9a-f]{16}$/.test(r.msgId) &&
		typeof r.raw === "string"
	);
}

/**
 * The shared state object, created once and thereafter repaired in place
 * (never replaced while it is an object), so every module copy and every
 * /reload sees the same log. A tampered shape fails closed: malformed
 * entries are dropped, which can only remove evidence.
 */
export function consentState(): ConsentState {
	const g = globalThis as unknown as Record<symbol, unknown>;
	const cur = g[CONSENT_STATE_KEY];
	if (cur !== null && typeof cur === "object" && !Array.isArray(cur)) {
		const s = cur as Record<string, unknown>;
		s.version = 1;
		if (!Array.isArray(s.entries)) s.entries = [];
		const arr = s.entries as unknown[];
		const valid = arr.filter(isValidEntry);
		if (valid.length !== arr.length) {
			arr.length = 0;
			arr.push(...valid);
		}
		if (typeof s.sessionKey !== "string") s.sessionKey = "";
		if (typeof s.seq !== "number" || !Number.isFinite(s.seq)) s.seq = arr.length;
		if (typeof s.ledgerWarned !== "boolean") s.ledgerWarned = false;
		return cur as ConsentState;
	}
	const fresh: ConsentState = { version: 1, sessionKey: "", seq: 0, entries: [], ledgerWarned: false };
	g[CONSENT_STATE_KEY] = fresh;
	return fresh;
}

/**
 * Records one genuine user message; blank text records nothing, and a
 * message longer than CONSENT_ENTRY_CHARS records nothing either (never
 * truncated: a cut could hide a trailing "?" or refusal from §14.3).
 * Never throws.
 */
export function recordGenuine(source: GenuineSource, text: string): GenuineEntry | undefined {
	try {
		if (typeof text !== "string" || text.trim() === "" || text.length > CONSENT_ENTRY_CHARS) return undefined;
		const st = consentState();
		st.seq += 1;
		const norm = squash(text).slice(0, CONSENT_ENTRY_CHARS);
		const msgId = createHash("sha256").update(`${st.sessionKey}\0${st.seq}\0${norm}`, "utf8").digest("hex").slice(0, 16);
		const entry: GenuineEntry = { seq: st.seq, source, norm, msgId, raw: text };
		st.entries.push(entry);
		while (st.entries.length > CONSENT_MAX_ENTRIES) st.entries.shift();
		return entry;
	} catch {
		return undefined;
	}
}

/** A different session starts with an empty log; the same key (reload) keeps it. */
export function resetConsentSession(sessionKey: string): void {
	try {
		const st = consentState();
		const key = typeof sessionKey === "string" ? sessionKey : "";
		if (st.sessionKey === key) return;
		st.sessionKey = key;
		st.entries.length = 0;
		st.seq = 0;
		st.ledgerWarned = false;
	} catch {
		/* the log is best-effort */
	}
}

/**
 * The input-event filter (§14.8-3, narrowed by §14.9-4): only interactive
 * input counts. rpc records nothing, and extension input — telegram
 * included — records nothing either: the bridge enqueues section/button
 * prompts as "[telegram] <prompt>" through the same sendUserMessage
 * dispatch as typed messages, and no input-event field separates them.
 */
export function genuineFromInput(source: unknown, text: unknown): { source: GenuineSource; text: string } | undefined {
	if (typeof text !== "string" || text.trim() === "") return undefined;
	if (source === "interactive") return { source: "interactive", text };
	return undefined;
}

/**
 * The msgId of the newest genuine entry whose evidence form is this
 * prompt's. Both sides go through evidenceForm (§14.3 trims and the "?"
 * exclusion), so a telegram prompt — never recorded since §14.9-4 — and
 * any prompt containing "?" find nothing. Extension-sourced prompts were
 * never recorded either, so they find nothing.
 */
export function findGenuineMsgId(prompt: string): string | undefined {
	try {
		if (typeof prompt !== "string" || prompt === "") return undefined;
		const want = evidenceForm("interactive", prompt);
		if (want === undefined || want === "") return undefined;
		const entries = consentState().entries;
		for (let i = entries.length - 1; i >= 0; i--) {
			if (evidenceOf(entries[i]) === want) return entries[i].msgId;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------- §14.3 trims and the body

/** §14.3 steps 3-4: front whitespace only; back whitespace plus .。!！; inner runs collapse. */
function trimEndsCollapse(s: string): string {
	return s.replace(/^\s+/, "").replace(/[\s.。!！]+$/, "").replace(/\s+/g, " ");
}

/**
 * The evidence form of one message, or undefined when §14.3 excludes it.
 * Telegram is excluded as a source (§14.9-4), whatever its text.
 */
function evidenceForm(source: GenuineSource, raw: string): string | undefined {
	if (source === "telegram") return undefined;
	if (raw.includes("?") || raw.includes("？")) return undefined;
	return trimEndsCollapse(raw);
}

function evidenceOf(entry: GenuineEntry): string | undefined {
	return evidenceForm(entry.source, entry.raw);
}

interface MarkerBundle {
	start: number;
	end: number;
	inner: string;
}

function markerBundles(item: string): MarkerBundle[] {
	const out: MarkerBundle[] = [];
	for (const m of item.matchAll(/\(([^()]*)\)/g)) {
		if (MARKER_RE.test(m[1])) out.push({ start: m.index, end: m.index + m[0].length, inner: m[1] });
	}
	return out;
}

const BUNDLE_PUNCT_RE = /[.,;:!?。、，．…]/g;
const BUNDLE_DATE_RE = /\d{4}-\d{2}-\d{2}/g;

/**
 * §13.2 body: inside the one trailing marker bundle only the marker, a
 * YYYY-MM-DD date, spaces, and the closed PUNCT set are removed; anything
 * left stays in the body (parentheses included), so smuggled text breaks
 * the equality check. Ends and inner spaces follow §14.3.
 */
function itemBody(item: string, bundle: MarkerBundle): string {
	const left = bundle.inner.replace(MARKER_RE_G, "").replace(BUNDLE_DATE_RE, "").replace(BUNDLE_PUNCT_RE, "").replace(/\s+/g, "");
	const joined = item.slice(0, bundle.start) + (left === "" ? "" : `(${left})`) + item.slice(bundle.end);
	return trimEndsCollapse(joined);
}

/** Body length for the judgment log, best-effort for items rejected before the body step. */
function bodyLength(item: string): number {
	const bundles = markerBundles(item);
	return bundles.length === 1 ? itemBody(item, bundles[0]).length : item.length;
}

function downgradeMarker(folded: string): string {
	return folded.replace(MARKER_RE_G, () => AGENT_PROPOSAL_LABEL);
}

// ---------------------------------------------------------------- the reviewer

export interface ConsentLogEntry {
	t: string;
	d: "keep" | "downgrade" | "skip" | "ledger-error";
	len?: number;
}

export interface ConsentReviewerHandle {
	review: ConsentReviewer;
	downgradeCount: () => number;
	drainLogs: () => ConsentLogEntry[];
}

/**
 * One reviewer per applyBatch/applyWrite call (§14): a marker item keeps
 * its marker only when it is already in folded form, carries exactly one
 * marker bundle at its end, and its body equals one genuine entry's
 * evidence text character for character. Pure: judgments are collected
 * for the caller to log, never written here.
 */
export function createConsentReviewer(): ConsentReviewerHandle {
	let checked = 0;
	let downgrades = 0;
	const logs: ConsentLogEntry[] = [];
	const log = (d: ConsentLogEntry["d"], len: number): void => {
		logs.push({ t: new Date().toISOString(), d, len });
	};
	const downgrade = (folded: string, len: number, skip = false): string => {
		downgrades += 1;
		log(skip ? "skip" : "downgrade", len);
		return downgradeMarker(folded);
	};
	const review: ConsentReviewer = (item: string): string | undefined => {
		if (typeof item !== "string") return undefined;
		const { text: folded, stable } = foldWithStability(item);
		if (!stable) throw new Error(RULES_WRITE_REJECTED);
		if (!MARKER_RE.test(folded)) return undefined;
		checked += 1;
		if (checked > CONSENT_MAX_CHECKED) return downgrade(folded, bodyLength(folded), true);
		if (folded !== item) return downgrade(folded, bodyLength(folded));
		const bundles = markerBundles(item);
		if (bundles.length !== 1 || !/^\s*$/.test(item.slice(bundles[0].end))) {
			return downgrade(folded, item.length);
		}
		const body = itemBody(item, bundles[0]);
		if (body.length < CONSENT_MIN_BODY || body.length > CONSENT_MAX_BODY) {
			return downgrade(folded, body.length, true);
		}
		for (const entry of consentState().entries) {
			if (evidenceOf(entry) === body) {
				log("keep", body.length);
				return PROTECTED_RULES_LINE.test(item) ? undefined : folded;
			}
		}
		return downgrade(folded, body.length);
	};
	return {
		review,
		downgradeCount: () => downgrades,
		drainLogs: () => logs.splice(0, logs.length),
	};
}

/** Appends one judgment line next to the memory repo (never inside it). Best-effort. */
export function appendConsentLog(home: string, entry: ConsentLogEntry): void {
	try {
		fs.appendFileSync(path.join(path.dirname(home), "consent-log.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	} catch {
		/* logging is best-effort */
	}
}
