/**
 * The recurrence ledger (agreements.json) next to each scope's rules.md:
 * how many distinct user 지적 have landed on each rules item. Pure ledger
 * math here; the locked git transaction is store.ts updateLedger. The
 * ledger never enters a prompt — only the one-line notice at the third
 * recurrence does, through the retro save's tool result.
 *
 * No pi imports: tests import this module directly.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { foldText, squash } from "./consent.ts";
import { maskMemory } from "./screen.ts";
import { updateLedger, type Scope } from "./store.ts";

export const AGREEMENT_MIN_QUOTE = 12;
export const AGREEMENT_MAX_ENTRIES = 50;
export const AGREEMENT_MAX_MSGS = 20;
export const AGREEMENT_RULE_CHARS = 400;
export const AGREEMENT_SUMMARY_CHARS = 80;
export const AGREEMENT_THRESHOLD = 3;

// Korean UI defaults remain stable; the model receives the English recurrence instruction.
export const NOTICE_PREFIX = '[xiegent-agreements] 이 규칙이 3번 깨졌습니다: "';
export const NOTICE_SUFFIX =
	'". 이번 보고 첫머리에 이 사실을 알리고, 문장 규칙을 더 쓰는 대신 가드·코드로 막는 구조 수정을 제안하세요. 작업은 멈추지 않아도 됩니다.';
export const NOTE_UNLINKED =
	"[xiegent-agreements] Related rule did not match a single rules line, so it was not counted toward recurrence. Put 12+ chars copied verbatim from that rules line on the note's 'Related rule:' line and save again.";
/** Session-once warning when the ledger was corrupt or unwritable (§13.9 leaves the wording open). */
export const LEDGER_PROBLEM_NOTICE =
	"[xiegent-agreements] 재발 장부(agreements.json)가 손상되어 계수를 새로 시작했거나 이번 계수를 건너뛰었습니다.";

export interface LedgerEntry {
	rule: string;
	n: number;
	msgs: string[];
	notified: boolean;
}
export interface Ledger {
	version: 1;
	entries: LedgerEntry[];
}

const emptyLedger = (): Ledger => ({ version: 1, entries: [] });

/** Missing or blank is an empty ledger; any shape violation is "corrupt" (the caller moves it aside). */
export function parseLedger(text: string | undefined): Ledger | "corrupt" {
	if (text === undefined || text.trim() === "") return emptyLedger();
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return "corrupt";
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "corrupt";
	const doc = parsed as Record<string, unknown>;
	if (doc.version !== 1 || !Array.isArray(doc.entries)) return "corrupt";
	const entries: LedgerEntry[] = [];
	for (const raw of doc.entries) {
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "corrupt";
		const e = raw as Record<string, unknown>;
		if (
			typeof e.rule !== "string" ||
			typeof e.n !== "number" ||
			!Number.isInteger(e.n) ||
			e.n < 0 ||
			!Array.isArray(e.msgs) ||
			!e.msgs.every((m) => typeof m === "string") ||
			typeof e.notified !== "boolean"
		) {
			return "corrupt";
		}
		entries.push({ rule: e.rule, n: e.n, msgs: [...(e.msgs as string[])], notified: e.notified });
	}
	return { version: 1, entries };
}

export function serializeLedger(ledger: Ledger): string {
	return `${JSON.stringify(ledger, null, 2)}\n`;
}

/** Length of the shared prefix in code points (Array.from, so surrogate pairs stay intact). */
function cpPrefix(a: string, b: string): number {
	const ac = Array.from(a);
	const bc = Array.from(b);
	const limit = Math.min(ac.length, bc.length);
	let i = 0;
	while (i < limit && ac[i] === bc[i]) i += 1;
	return i;
}

/** [label, body] split at the first colon, or undefined when the label is not 2-20 code points. */
function labelBody(s: string): [string, string] | undefined {
	const cps = Array.from(s);
	const idx = cps.findIndex((c) => c === ":" || c === "：");
	if (idx < 2 || idx > 20) return undefined;
	return [cps.slice(0, idx).join(""), cps.slice(idx + 1).join("").replace(/ /g, "")];
}

/**
 * Same rule across edits: equal squashed, the shorter (12+ chars) contained
 * in the longer, the same 머리말 라벨 with a 20+ code-point shared body
 * prefix, or a 24+ code-point shared prefix (a trailing date or later
 * clause was edited, so neither string contains the other any more).
 */
export function sameRule(entryRule: string, item: string): boolean {
	const a = squash(entryRule);
	const b = squash(item);
	if (a === b) return true;
	if (Math.min(a.length, b.length) >= AGREEMENT_MIN_QUOTE && (a.includes(b) || b.includes(a))) return true;
	const la = labelBody(a);
	const lb = labelBody(b);
	if (
		la !== undefined &&
		lb !== undefined &&
		la[0] === lb[0] &&
		Array.from(la[1]).length >= 20 &&
		Array.from(lb[1]).length >= 20 &&
		cpPrefix(la[1], lb[1]) >= 20
	) {
		return true;
	}
	return Array.from(a).length >= 24 && Array.from(b).length >= 24 && cpPrefix(a, b) >= 24;
}

export interface BumpResult {
	ledger: Ledger;
	n: number;
	counted: boolean;
	crossed: boolean;
}

/**
 * Counts one 지적 (msgId) against the first ledger entry the item continues.
 * The third distinct msgId crosses exactly once per entry: notified is set
 * in the same write, so a reload or a hand-set flag can never re-notify.
 */
export function bumpLedger(ledger: Ledger, item: string, msgId: string): BumpResult {
	const entries = ledger.entries.map((e) => ({ rule: e.rule, n: e.n, msgs: [...e.msgs], notified: e.notified }));
	const matchedIdx = entries.flatMap((e, i) => (sameRule(e.rule, item) ? [i] : []));
	let idx = matchedIdx[0] ?? -1;
	let mergedSplit = false;
	if (matchedIdx.length >= 2) {
		// The same rule already split across entries (edited before sameRule
		// learned to follow it): fold them into the first match so the counts
		// add up. dupCount keeps a msgId recorded twice from inflating n,
		// while the max() keeps counts whose msgs slid out of the window.
		const matched = matchedIdx.map((i) => entries[i]);
		const totalMsgs = matched.reduce((sum, e) => sum + e.msgs.length, 0);
		const mergedMsgs = [...new Set(matched.flatMap((e) => e.msgs))];
		const dupCount = totalMsgs - mergedMsgs.length;
		const first = entries[idx];
		first.n = Math.max(mergedMsgs.length, matched.reduce((sum, e) => sum + e.n, 0) - dupCount);
		first.msgs = mergedMsgs.slice(-AGREEMENT_MAX_MSGS);
		first.notified = matched.some((e) => e.notified);
		for (const i of matchedIdx.slice(1).reverse()) entries.splice(i, 1);
		mergedSplit = true;
	}
	if (idx < 0) {
		entries.push({ rule: foldText(item).slice(0, AGREEMENT_RULE_CHARS), n: 0, msgs: [], notified: false });
		idx = entries.length - 1;
		if (entries.length > AGREEMENT_MAX_ENTRIES) {
			let victim = -1;
			for (let i = 0; i < entries.length; i++) {
				if (i === idx) continue;
				if (victim < 0 || entries[i].n < entries[victim].n) victim = i;
			}
			if (victim >= 0) {
				entries.splice(victim, 1);
				if (victim < idx) idx -= 1;
			}
		}
	}
	const entry = entries[idx];
	const alreadyCounted =
		matchedIdx.length >= 2
			? ledger.entries.filter((e) => sameRule(e.rule, item)).some((e) => e.msgs.includes(msgId))
			: entry.msgs.includes(msgId);
	if (alreadyCounted) return { ledger: { version: 1, entries }, n: entry.n, counted: false, crossed: false };
	const prevN = entry.n;
	const wasNotified = entry.notified;
	entry.n += 1;
	entry.msgs.push(msgId);
	while (entry.msgs.length > AGREEMENT_MAX_MSGS) entry.msgs.shift();
	entry.rule = foldText(item).slice(0, AGREEMENT_RULE_CHARS);
	// A merge can land prevN at the threshold ((2+1)+1): that crossing was
	// never notified, so it fires here; a lone entry already past 3 does not.
	const crossed = !wasNotified && entry.n >= AGREEMENT_THRESHOLD && (mergedSplit || prevN < AGREEMENT_THRESHOLD);
	if (crossed) entry.notified = true;
	return { ledger: { version: 1, entries }, n: entry.n, counted: true, crossed };
}

// ---------------------------------------------------------------- the retro note's 관련 규칙 line

export type RelatedRule = { kind: "none" } | { kind: "quote"; quote: string };

const LABEL_LINE_RE = /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?(?:Related rule|관련 규칙)(?:\*\*)?[ \t]*[:：][ \t]*(.+?)[ \t]*$/i;
const QUOTE_PAIRS: Record<string, string> = { '"': '"', "'": "'", "“": "”", "‘": "’", "「": "」", "`": "`" };

/**
 * The first 관련 규칙: line of a retro note (matched line by line, so no
 * `m` flag — §13.8). One surrounding quote pair is stripped; 없음 / none /
 * n/a and a missing line mean the retro names no rule.
 */
export function extractRelatedRule(noteText: string): RelatedRule {
	if (typeof noteText !== "string") return { kind: "none" };
	for (const rawLine of noteText.split("\n")) {
		const m = rawLine.replace(/\r$/, "").match(LABEL_LINE_RE);
		if (!m) continue;
		let value = m[1];
		const close = QUOTE_PAIRS[value[0] ?? ""];
		if (close !== undefined && value.length >= 2 && value.endsWith(close)) value = value.slice(1, -1);
		const flat = squash(value);
		if (flat === "없음" || flat === "none" || flat === "n/a") return { kind: "none" };
		return { kind: "quote", quote: value };
	}
	return { kind: "none" };
}

/** The one rules item containing the quote verbatim (squashed), or undefined when not exactly one. */
export function linkRule<T extends { item: string }>(quote: string, items: T[]): T | undefined {
	const q = squash(quote);
	if (q.length < AGREEMENT_MIN_QUOTE) return undefined;
	const hits = items.filter(({ item }) => squash(item).includes(q));
	return hits.length === 1 ? hits[0] : undefined;
}

// ---------------------------------------------------------------- the third-recurrence notice

/**
 * §13.6 order on untrusted item text: fold, mask the whole text, flatten
 * quotes, cut to 80 code points, then escape (& first, after the cut so no
 * entity is halved). The result is one inert line of at most 647 bytes.
 */
export function agreementNotice(item: string, language: "en" | "ko" = "ko"): string {
	let s = foldText(item);
	s = maskMemory(s);
	s = s.replace(/"/g, "'");
	s = Array.from(s).slice(0, AGREEMENT_SUMMARY_CHARS).join("");
	s = s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	return language === "en"
		? `[xiegent-agreements] This rule was broken three times: "${s}". Say so at the start of the report and propose a structural check instead of adding a rule. The task can continue.`
		: NOTICE_PREFIX + s + NOTICE_SUFFIX;
}

// ---------------------------------------------------------------- one locked bump, corrupt ledgers included

export interface BumpOutcome {
	counted: boolean;
	alreadyCounted: boolean;
	crossed: boolean;
	n: number;
	corruptMoved: boolean;
}

function utcStamp(now: Date): string {
	return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/**
 * Counts one 지적 in the scope's ledger. A corrupt ledger is moved to
 * agreements.corrupt-<UTC>.json in the same commit and counting restarts
 * from empty (§13.9) instead of silently stopping forever; if the move or
 * write fails, updateLedger throws with the original bytes restored.
 */
export async function bumpAgreement(
	home: string,
	scope: Scope,
	cwd: string,
	item: string,
	msgId: string,
	opts?: {
		lockWaitMs?: number;
		now?: Date;
		fsOps?: { writeFileSync?: (abs: string, data: string) => void; renameSync?: (from: string, to: string) => void };
	},
): Promise<BumpOutcome> {
	return updateLedger<BumpOutcome>(
		home,
		scope,
		cwd,
		(text, rel) => {
			const parsed = parseLedger(text);
			if (parsed === "corrupt") {
				const stamp = utcStamp(opts?.now ?? new Date());
				const dirAbs = path.join(home, path.posix.dirname(rel));
				let name = `agreements.corrupt-${stamp}.json`;
				for (let i = 2; fs.existsSync(path.join(dirAbs, name)); i++) {
					name = `agreements.corrupt-${stamp}-${i}.json`;
				}
				const res = bumpLedger(emptyLedger(), item, msgId);
				return {
					next: serializeLedger(res.ledger),
					moves: [{ fromRel: rel, toRel: `${path.posix.dirname(rel)}/${name}` }],
					result: { counted: res.counted, alreadyCounted: false, crossed: res.crossed, n: res.n, corruptMoved: true },
				};
			}
			const alreadyCounted = parsed.entries.filter((e) => sameRule(e.rule, item)).some((e) => e.msgs.includes(msgId));
			const res = bumpLedger(parsed, item, msgId);
			if (!res.counted) {
				return { next: undefined, result: { counted: false, alreadyCounted, crossed: false, n: res.n, corruptMoved: false } };
			}
			return {
				next: serializeLedger(res.ledger),
				result: { counted: true, alreadyCounted: false, crossed: res.crossed, n: res.n, corruptMoved: false },
			};
		},
		{ lockWaitMs: opts?.lockWaitMs, fsOps: opts?.fsOps },
	);
}
