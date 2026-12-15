/**
 * Daily Colab batch cleanup (design §4.3, §4.4, Requirement 9, Requirement 10):
 * runs at most once per local date on the lead's `off -> on` transition, under an
 * atomic lock file (`colab-batch.lock`), to surface:
 * (a) semantically duplicate memory note pairs via `POST /v1/embeddings`, and
 * (b) retro candidate sessions via `POST /v1/judge`.
 *
 * Results are written atomically to `colab-batch-proposals.json` ONLY.
 * Never calls `applyBatch` or `autoApplyBatch`, and never mutates the memory git repo.
 * Secrets are masked over the full raw text BEFORE any truncation or network send.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type ColabClientOptions,
	type ColabJsonResult,
	postEmbeddings,
	postJudge,
} from "../shared/colab-client.ts";
import { redactText } from "../shared/redact.ts";
import { MAX_FILE_BYTES, stripControlChars } from "./session-search.ts";
import { readNote, relPath, type Scope, statNotes } from "./store.ts";

export const MAX_BATCH_NOTES = 200;
export const EMBED_BATCH_SIZE = 32;
export const NOTE_MAX_CHARS = 4096;
export const EMBED_DIMENSIONS = 1024;
export const DEFAULT_DUPLICATE_THRESHOLD = 0.85;
// Pairs kept on disk. One topic recorded N times is N*(N-1)/2 pairs (10 retro notes = 45), so a
// small pair cap let one topic hide every other duplicate; the view groups pairs instead.
export const MAX_DUPLICATE_PROPOSALS = 200;
// Pairs kept per note (keepTopPairsPerNote): one topic of N notes then stores about 2N pairs, not N*(N-1)/2.
export const MAX_PAIRS_PER_NOTE = 3;
export const MAX_DUPLICATE_GROUPS_SHOWN = 10;
export const MAX_GROUP_NOTES_SHOWN = 20;

export const MAX_BATCH_SESSIONS = 30;
export const SESSION_USER_MAX_CHARS = 8000;
export const DEFAULT_RETRO_THRESHOLD = 0.65;
export const MAX_RETRO_PROPOSALS = 10;
export const RETRO_SNIPPET_MAX_CHARS = 200;

export const STALE_LOCK_MS = 30 * 60 * 1000;
export const PROPOSALS_MAX_BYTES = 512 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const TRUNCATED_SUFFIX = "\n...[truncated]";

export const RETRO_QUESTION_ID = "retro";
export const RETRO_INSTRUCTIONS =
	"Did the user express dissatisfaction, point out a mistake, or correct the assistant's approach in this session?";

export interface DuplicateProposal {
	key: string;
	noteA: string;
	descriptionA: string;
	noteB: string;
	descriptionB: string;
	similarity: number;
}

/** Notes linked by duplicate pairs (connected components), biggest group first. */
export interface DuplicateGroup {
	notes: string[];
	minSimilarity: number;
	maxSimilarity: number;
	/** The note with the most pairs in the group (ties: higher summed similarity, then name). */
	representative: string;
	representativeDescription: string;
}

/**
 * Keeps a pair only when it is among the `k` most similar pairs of either of its notes (a k-nearest-
 * neighbour cut of the threshold graph). Grouping all threshold pairs (connected components) puts
 * notes that are not alike into one group through a chain; this cut drops a weak pair that is in
 * neither note's top k (for example a bridge between two dense topics), bounds one topic to about
 * N*k pairs, and still leaves every note its strongest pair. Ties: key order, so the cut is stable.
 */
export function keepTopPairsPerNote(dups: DuplicateProposal[], k: number = MAX_PAIRS_PER_NOTE): DuplicateProposal[] {
	const byNote = new Map<string, DuplicateProposal[]>();
	for (const d of dups) {
		for (const n of [d.noteA, d.noteB]) {
			const list = byNote.get(n) ?? [];
			list.push(d);
			byNote.set(n, list);
		}
	}
	const order = (a: DuplicateProposal, b: DuplicateProposal): number =>
		b.similarity - a.similarity || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
	const keep = new Set<string>();
	for (const list of byNote.values()) {
		for (const d of [...list].sort(order).slice(0, k)) keep.add(d.key);
	}
	return dups.filter((d) => keep.has(d.key));
}

export function groupDuplicates(dups: DuplicateProposal[]): DuplicateGroup[] {
	const parent = new Map<string, string>();
	const find = (x: string): string => {
		let r = x;
		while (parent.get(r) !== r) r = parent.get(r) as string;
		let c = x;
		while (parent.get(c) !== r) {
			const next = parent.get(c) as string;
			parent.set(c, r);
			c = next;
		}
		return r;
	};
	const desc = new Map<string, string>();
	const degree = new Map<string, number>();
	const simSum = new Map<string, number>();
	for (const d of dups) {
		for (const [n, text] of [
			[d.noteA, d.descriptionA],
			[d.noteB, d.descriptionB],
		] as const) {
			if (!parent.has(n)) parent.set(n, n);
			if (!desc.has(n)) desc.set(n, text);
			degree.set(n, (degree.get(n) ?? 0) + 1);
			simSum.set(n, (simSum.get(n) ?? 0) + d.similarity);
		}
		const ra = find(d.noteA);
		const rb = find(d.noteB);
		if (ra !== rb) parent.set(ra, rb);
	}
	const members = new Map<string, string[]>();
	const sims = new Map<string, number[]>();
	for (const n of parent.keys()) {
		const r = find(n);
		const list = members.get(r) ?? [];
		list.push(n);
		members.set(r, list);
	}
	for (const d of dups) {
		const r = find(d.noteA);
		const list = sims.get(r) ?? [];
		list.push(d.similarity);
		sims.set(r, list);
	}
	const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
	const groups: DuplicateGroup[] = [];
	for (const [r, notes] of members) {
		const s = sims.get(r) ?? [0];
		const representative = [...notes].sort(
			(a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0) || (simSum.get(b) ?? 0) - (simSum.get(a) ?? 0) || byName(a, b),
		)[0];
		groups.push({
			notes: [...notes].sort(byName),
			minSimilarity: Math.min(...s),
			maxSimilarity: Math.max(...s),
			representative,
			representativeDescription: desc.get(representative) ?? "",
		});
	}
	return groups.sort(
		(a, b) => b.notes.length - a.notes.length || b.maxSimilarity - a.maxSimilarity || byName(a.representative, b.representative),
	);
}

/**
 * Groups of `all` that changed because of the fresh pairs. `newGroups`: no note of the group was in an
 * older pair. `grownGroups`: the group gained a note or linked two older groups. A fresh pair between
 * notes already grouped together changes no group and is not counted.
 */
export function classifyDuplicateGroups(
	all: DuplicateProposal[],
	isFresh: (d: DuplicateProposal) => boolean,
): { newGroups: number; grownGroups: number } {
	const before = new Map<string, number>();
	groupDuplicates(all.filter((d) => !isFresh(d))).forEach((g, i) => {
		for (const n of g.notes) before.set(n, i);
	});
	const freshNotes = new Set(all.filter(isFresh).flatMap((d) => [d.noteA, d.noteB]));
	let newGroups = 0;
	let grownGroups = 0;
	for (const g of groupDuplicates(all)) {
		if (!g.notes.some((n) => freshNotes.has(n))) continue;
		const olderGroups = new Set(g.notes.flatMap((n) => (before.has(n) ? [before.get(n) as number] : [])));
		if (olderGroups.size === 0) newGroups += 1;
		else if (olderGroups.size > 1 || g.notes.some((n) => !before.has(n))) grownGroups += 1;
	}
	return { newGroups, grownGroups };
}

export interface RetroProposal {
	key: string;
	fileName: string;
	date: string;
	probability: number;
	snippet: string;
}

export interface ColabBatchProposalsFile {
	updatedAt: string;
	duplicates: DuplicateProposal[];
	retro: RetroProposal[];
	droppedDuplicates: number;
	droppedRetro: number;
	droppedCount: number;
}

export interface ColabBatchState {
	lastRunDate?: string;
	lastProcessedAt?: number;
	/** Boundary within a timestamp when a capped batch did not reach the next timestamp. */
	lastProcessedKey?: string;
	/** Failed session keys. Matched against discovered files only, never opened as paths from the state file. */
	retroRetry?: string[];
}

export interface ColabBatchClient {
	postEmbeddings: (req: unknown, opts?: ColabClientOptions) => Promise<ColabJsonResult>;
	postJudge: (req: unknown, opts?: ColabClientOptions) => Promise<ColabJsonResult>;
}

export interface ColabBatchOptions {
	memoryHome: string;
	cwd: string;
	sessionsRoot: string;
	now?: () => number;
	client?: ColabBatchClient;
	csearchHome?: string;
	fetch?: typeof fetch;
	duplicateThreshold?: number;
	retroThreshold?: number;
	stateFile?: string;
	proposalsFile?: string;
	lockFile?: string;
	seenFile?: string;
}

export interface ColabBatchRunResult {
	ran: boolean;
	reason?: "already-ran-today" | "locked" | "offline";
	embeddingsOk: boolean;
	retroOk: boolean;
	addedDuplicates: number;
	/** Groups with no note seen before (classifyDuplicateGroups); set when the batch ran. */
	newDuplicateGroups?: number;
	/** Groups that gained a note or linked two older groups; set when the batch ran. */
	grownDuplicateGroups?: number;
	addedRetro: number;
	totalDuplicates: number;
	totalRetro: number;
	droppedCount: number;
}

export function defaultBatchStateFile(memoryHome: string): string {
	return path.join(path.dirname(memoryHome), "colab-batch-state.json");
}

export function defaultProposalsFile(memoryHome: string): string {
	return path.join(path.dirname(memoryHome), "colab-batch-proposals.json");
}

export function defaultBatchLockFile(memoryHome: string): string {
	return path.join(path.dirname(memoryHome), "colab-batch.lock");
}

/** Remembers which proposals were already shown or dismissed, so neither repeats. */
export function defaultSeenFile(memoryHome: string): string {
	return path.join(path.dirname(memoryHome), "colab-batch-seen.json");
}

/** Local calendar date `YYYY-MM-DD` (design R9.1). */
export function localDateString(ms: number): string {
	const d = new Date(ms);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

function emptyProposals(): ColabBatchProposalsFile {
	return {
		updatedAt: "",
		duplicates: [],
		retro: [],
		droppedDuplicates: 0,
		droppedRetro: 0,
		droppedCount: 0,
	};
}

function atomicWriteJson(file: string, data: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
	fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
	fs.renameSync(tmp, file);
}

function loadBatchState(stateFile: string): ColabBatchState {
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(stateFile, "utf8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const rec = raw as Record<string, unknown>;
		return {
			lastRunDate: typeof rec.lastRunDate === "string" ? rec.lastRunDate : undefined,
			lastProcessedAt:
				typeof rec.lastProcessedAt === "number" && Number.isFinite(rec.lastProcessedAt)
					? rec.lastProcessedAt
					: undefined,
			lastProcessedKey: typeof rec.lastProcessedKey === "string" ? rec.lastProcessedKey : undefined,
			retroRetry: Array.isArray(rec.retroRetry)
				? [...new Set(rec.retroRetry.filter((k): k is string => typeof k === "string" && k.length > 0))].slice(0, MAX_BATCH_SESSIONS)
				: undefined,
		};
	} catch {
		return {};
	}
}

export interface ReadProposalsResult {
	exists: boolean;
	corrupt: boolean;
	proposals: ColabBatchProposalsFile;
}

function sanitizeDup(raw: unknown): DuplicateProposal | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const r = raw as Record<string, unknown>;
	if (typeof r.key !== "string" || typeof r.noteA !== "string" || typeof r.noteB !== "string") return undefined;
	if (typeof r.similarity !== "number" || !Number.isFinite(r.similarity)) return undefined;
	return {
		key: stripControlChars(r.key),
		noteA: stripControlChars(r.noteA),
		descriptionA: typeof r.descriptionA === "string" ? stripControlChars(r.descriptionA) : "",
		noteB: stripControlChars(r.noteB),
		descriptionB: typeof r.descriptionB === "string" ? stripControlChars(r.descriptionB) : "",
		similarity: r.similarity,
	};
}

function sanitizeRetro(raw: unknown): RetroProposal | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const r = raw as Record<string, unknown>;
	if (typeof r.key !== "string" || typeof r.fileName !== "string") return undefined;
	if (typeof r.probability !== "number" || !Number.isFinite(r.probability)) return undefined;
	return {
		key: stripControlChars(r.key),
		fileName: stripControlChars(r.fileName),
		date: typeof r.date === "string" ? stripControlChars(r.date) : "unknown",
		probability: r.probability,
		snippet: typeof r.snippet === "string" ? redactText(stripControlChars(r.snippet)).slice(0, RETRO_SNIPPET_MAX_CHARS) : "",
	};
}

/** Reads `colab-batch-proposals.json`. Corrupt JSON returns `{ corrupt: true, proposals: empty }` without throwing. */
export function readColabProposals(proposalsFile: string): ReadProposalsResult {
	let rawText: string;
	try {
		const st = fs.statSync(proposalsFile, { throwIfNoEntry: false });
		if (!st || !st.isFile()) return { exists: false, corrupt: false, proposals: emptyProposals() };
		rawText = fs.readFileSync(proposalsFile, "utf8");
	} catch {
		return { exists: false, corrupt: false, proposals: emptyProposals() };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		return { exists: true, corrupt: true, proposals: emptyProposals() };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { exists: true, corrupt: true, proposals: emptyProposals() };
	}
	const rec = parsed as Record<string, unknown>;
	const duplicates = Array.isArray(rec.duplicates)
		? rec.duplicates.map(sanitizeDup).filter((x): x is DuplicateProposal => Boolean(x))
		: [];
	const retro = Array.isArray(rec.retro)
		? rec.retro.map(sanitizeRetro).filter((x): x is RetroProposal => Boolean(x))
		: [];
	const droppedDuplicates =
		typeof rec.droppedDuplicates === "number" && Number.isFinite(rec.droppedDuplicates)
			? Math.max(0, Math.trunc(rec.droppedDuplicates))
			: 0;
	const droppedRetro =
		typeof rec.droppedRetro === "number" && Number.isFinite(rec.droppedRetro)
			? Math.max(0, Math.trunc(rec.droppedRetro))
			: 0;
	const droppedCount =
		typeof rec.droppedCount === "number" && Number.isFinite(rec.droppedCount)
			? Math.max(0, Math.trunc(rec.droppedCount))
			: droppedDuplicates + droppedRetro;
	return {
		exists: true,
		corrupt: false,
		proposals: {
			updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : "",
			duplicates,
			retro,
			droppedDuplicates,
			droppedRetro,
			droppedCount,
		},
	};
}

export function clearColabProposals(proposalsFile: string): void {
	fs.rmSync(proposalsFile, { force: true });
}

const SEEN_MAX_KEYS = 2000;

export interface ColabBatchSeen {
	notifiedKeys: string[];
	dismissedKeys: string[];
}

/** Keeps the newest `SEEN_MAX_KEYS` string keys, in order, without duplicates. Non-arrays read as empty. */
function capSeenKeys(keys: unknown): string[] {
	if (!Array.isArray(keys)) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const k of keys) {
		if (typeof k !== "string" || k.length === 0 || seen.has(k)) continue;
		seen.add(k);
		out.push(k);
	}
	return out.slice(-SEEN_MAX_KEYS);
}

/**
 * Namespaced seen-keys of the current proposals (`dup:` / `retro:`), so a duplicate
 * pair whose path contains `::` can never collide with a retro file name.
 */
export function proposalKeys(proposals: ColabBatchProposalsFile): string[] {
	return [
		...proposals.duplicates.map((d) => `dup:${d.key}`),
		...proposals.retro.map((r) => `retro:${r.key}`),
	];
}

/**
 * Reads `colab-batch-seen.json`. A missing file, corrupt JSON, a non-array value or
 * non-string elements all read as empty without throwing or warning.
 */
export function readSeenKeys(seenFile: string): ColabBatchSeen {
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(seenFile, "utf8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return { notifiedKeys: [], dismissedKeys: [] };
		}
		const rec = raw as Record<string, unknown>;
		return { notifiedKeys: capSeenKeys(rec.notifiedKeys), dismissedKeys: capSeenKeys(rec.dismissedKeys) };
	} catch {
		return { notifiedKeys: [], dismissedKeys: [] };
	}
}

/**
 * Adds keys to `colab-batch-seen.json` (atomic tmp+rename, each array capped to the
 * newest 2000). Written outside the batch lock: concurrent writers last-write-wins,
 * whose worst case is one repeated notice. Fail-open: never throws.
 */
export function recordSeenKeys(seenFile: string, notified: string[] = [], dismissed: string[] = []): void {
	try {
		const cur = readSeenKeys(seenFile);
		const notifiedKeys = capSeenKeys([...cur.notifiedKeys, ...notified]);
		const dismissedKeys = capSeenKeys([...cur.dismissedKeys, ...dismissed]);
		if (notifiedKeys.length === 0 && dismissedKeys.length === 0) return;
		atomicWriteJson(seenFile, { notifiedKeys, dismissedKeys });
	} catch {
		/* fail open: at worst the notice repeats once */
	}
}

export function formatColabProposals(proposals: ColabBatchProposalsFile): string {
	if (proposals.duplicates.length === 0 && proposals.retro.length === 0) {
		return "memory proposals: none";
	}
	const lines: string[] = [];
	if (proposals.duplicates.length > 0) {
		const groups = groupDuplicates(proposals.duplicates);
		lines.push(`## 중복 기억 묶음 (${groups.length})`);
		groups.slice(0, MAX_DUPLICATE_GROUPS_SHOWN).forEach((g, i) => {
			const range =
				g.minSimilarity === g.maxSimilarity
					? g.maxSimilarity.toFixed(3)
					: `${g.minSimilarity.toFixed(3)}~${g.maxSimilarity.toFixed(3)}`;
			const rep = stripControlChars(g.representativeDescription).replace(/\s+/g, " ").trim().slice(0, 60);
			lines.push(`${i + 1}. 노트 ${g.notes.length}개 · 유사도 ${range}${rep ? ` · 대표: "${rep}"` : ""}`);
			for (const n of g.notes.slice(0, MAX_GROUP_NOTES_SHOWN)) lines.push(`   - ${stripControlChars(n)}`);
			if (g.notes.length > MAX_GROUP_NOTES_SHOWN) lines.push(`   - … (${g.notes.length - MAX_GROUP_NOTES_SHOWN}개 더)`);
		});
		if (groups.length > MAX_DUPLICATE_GROUPS_SHOWN) {
			lines.push(`… (묶음 ${groups.length - MAX_DUPLICATE_GROUPS_SHOWN}개 더)`);
		}
	}
	if (proposals.retro.length > 0) {
		lines.push(`## retro candidates (${proposals.retro.length})`);
		for (const r of proposals.retro) {
			lines.push(`- ${stripControlChars(r.date)} · ${stripControlChars(r.fileName)} (p=${r.probability.toFixed(2)})`);
			if (r.snippet) lines.push(`  ${stripControlChars(r.snippet)}`);
		}
	}
	if (proposals.droppedCount > 0) {
		lines.push(`(${proposals.droppedCount} lower-scored candidates omitted)`);
	}
	return lines.join("\n");
}

function acquireLock(lockFile: string, nowMs: number): boolean {
	fs.mkdirSync(path.dirname(lockFile), { recursive: true });
	const tryCreate = (): boolean => {
		const fd = fs.openSync(lockFile, "wx", 0o600);
		try {
			fs.writeSync(fd, JSON.stringify({ pid: process.pid, atMs: nowMs }) + "\n");
		} finally {
			fs.closeSync(fd);
		}
		return true;
	};
	try {
		return tryCreate();
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code !== "EEXIST") return false;
		const st = fs.statSync(lockFile, { throwIfNoEntry: false });
		if (st && nowMs - st.mtimeMs < STALE_LOCK_MS) {
			return false;
		}
		// Stale lock (>30m) or disappeared concurrently: reclaim once and retry.
		try {
			fs.rmSync(lockFile, { force: true });
			return tryCreate();
		} catch {
			return false;
		}
	}
}

function releaseLock(lockFile: string): void {
	try {
		fs.unlinkSync(lockFile);
	} catch {
		/* already removed */
	}
}

/** Mask full raw text first, then truncate to `maxChars`. */
function maskThenTruncate(rawText: string, maxChars: number): string {
	const masked = redactText(rawText);
	if (masked.length <= maxChars) return masked;
	const keep = Math.max(0, maxChars - TRUNCATED_SUFFIX.length);
	return `${masked.slice(0, keep)}${TRUNCATED_SUFFIX}`;
}

function cosineSimilarity(a: number[], b: number[]): number {
	if (a.length === 0 || a.length !== b.length) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
		dot += x * y;
		normA += x * x;
		normB += y * y;
	}
	if (normA <= 0 || normB <= 0) return 0;
	return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function extractEmbeddings(body: Record<string, unknown>, expectedCount: number): number[][] | undefined {
	if (!Array.isArray(body.data) || body.data.length !== expectedCount) return undefined;
	const items = body.data.slice();
	const hasIndex = items.every(
		(x) => Boolean(x) && typeof x === "object" && typeof (x as { index?: unknown }).index === "number",
	);
	if (hasIndex) {
		items.sort((a, b) => (a as { index: number }).index - (b as { index: number }).index);
	}
	const out: number[][] = [];
	for (const item of items) {
		if (!item || typeof item !== "object") return undefined;
		const emb = (item as { embedding?: unknown }).embedding;
		if (!Array.isArray(emb) || emb.length === 0) return undefined;
		if (!emb.every((v) => typeof v === "number" && Number.isFinite(v))) return undefined;
		out.push(emb);
	}
	return out;
}

interface LoadedNote {
	rel: string;
	name: string;
	description: string;
	mtimeMs: number;
	rawBody: string;
	maskedText: string;
}

function loadAllNotes(memoryHome: string, cwd: string): LoadedNote[] {
	const out: LoadedNote[] = [];
	for (const scope of ["global", "project"] as Scope[]) {
		for (const st of statNotes(memoryHome, scope, cwd)) {
			try {
				const rawBody = readNote(memoryHome, scope, cwd, st.name);
				const rel = relPath(scope, `notes/${st.name}`, cwd);
				out.push({
					rel,
					name: st.name,
					description: redactText(stripControlChars(st.description)).replace(/\s+/g, " ").trim(),
					mtimeMs: st.mtimeMs,
					rawBody,
					maskedText: maskThenTruncate(rawBody, NOTE_MAX_CHARS),
				});
			} catch {
				/* unreadable note skipped */
			}
		}
	}
	out.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return out;
}

type RetroSessionFile = { file: string; key: string; mtimeMs: number };

function listRecentSessionFiles(
	root: string, sinceMs: number, sinceKey: string | undefined, upperMs: number, retry: ReadonlySet<string>,
): { candidates: RetroSessionFile[]; present: Set<string>; complete: boolean } {
	const candidates: RetroSessionFile[] = [];
	const present = new Set<string>();
	let complete = true;
	const unreadable = (error: unknown): void => {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") complete = false;
	};
	const collect = (dir: string, names: string[]): void => {
		for (const name of names) {
			if (!name.endsWith(".jsonl")) continue;
			const file = path.join(dir, name);
			const key = path.relative(root, file).split(path.sep).join("/");
			present.add(key);
			try {
				const st = fs.statSync(file);
				if (!st.isFile() || st.size > MAX_FILE_BYTES) {
					present.delete(key);
					continue;
				}
				if (!Number.isFinite(st.mtimeMs)) { complete = false; continue; }
				if (st.mtimeMs > upperMs) continue; // never move the watermark into the future
				if (!retry.has(key) && !(st.mtimeMs > sinceMs || (st.mtimeMs === sinceMs && sinceKey !== undefined && key > sinceKey))) continue;
				candidates.push({ file, key, mtimeMs: st.mtimeMs });
			} catch (error) {
				unreadable(error);
			}
		}
	};
	try {
		const top = fs.readdirSync(root, { withFileTypes: true });
		collect(root, top.filter((e) => !e.isDirectory()).map((e) => e.name));
		for (const entry of top) {
			if (!entry.isDirectory()) continue;
			const dir = path.join(root, entry.name);
			try {
				collect(dir, fs.readdirSync(dir));
			} catch (error) {
				unreadable(error);
			}
		}
	} catch (error) {
		unreadable(error);
	}
	// Process the oldest disjoint batch first, using the path as a stable tie break.
	candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	return { candidates, present, complete };
}

function textParts(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const out: string[] = [];
	for (const raw of content) {
		if (!raw || typeof raw !== "object") continue;
		const part = raw as { type?: unknown; text?: unknown };
		if (part.type === "text" && typeof part.text === "string") out.push(part.text);
	}
	return out.join("\n");
}

function readSessionUserText(file: string): { sessionId?: string; maskedMessages: string[] } | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	const lines = raw.split(/\r?\n/);
	let sessionId: string | undefined;
	const maskedMessages: string[] = [];
	let atFirst = true;
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let ev: unknown;
		try {
			ev = JSON.parse(trimmed);
		} catch {
			atFirst = false;
			continue;
		}
		if (!ev || typeof ev !== "object") {
			atFirst = false;
			continue;
		}
		const rec = ev as { type?: unknown; id?: unknown; message?: { role?: unknown; content?: unknown } };
		if (atFirst) {
			atFirst = false;
			if (rec.type === "session") {
				if (typeof rec.id === "string" && rec.id.trim()) sessionId = rec.id.trim();
				continue;
			}
		}
		if (rec.type !== "message" || !rec.message || rec.message.role !== "user") continue;
		const txt = textParts(rec.message.content).trim();
		if (!txt) continue;
		// Mask each whole user message BEFORE joining/truncating.
		maskedMessages.push(redactText(txt));
	}
	return { sessionId, maskedMessages };
}

function sessionDateFrom(file: string, mtimeMs: number): string {
	const m = /^(\d{4}-\d{2}-\d{2})/.exec(path.basename(file));
	return m ? m[1] : localDateString(mtimeMs);
}

function hasExistingRetroNote(
	notes: LoadedNote[],
	fileName: string,
	sessionDate: string,
	sessionId?: string,
): boolean {
	const base = fileName.replace(/\.jsonl$/i, "");
	const dayStartMs = Date.parse(`${sessionDate}T00:00:00`);
	for (const n of notes) {
		const hay = `${n.name}\n${n.description}\n${n.rawBody}`;
		if (hay.includes(fileName) || hay.includes(base)) return true;
		if (sessionId && hay.includes(sessionId)) return true;
		const isRetro = /retro|회고/i.test(`${n.name}\n${n.description}`);
		if (isRetro && hay.includes(sessionDate)) {
			if (!Number.isFinite(dayStartMs) || n.mtimeMs >= dayStartMs) return true;
		}
	}
	return false;
}

function mergeAndCapProposals(
	existing: ColabBatchProposalsFile,
	newDups: DuplicateProposal[],
	newRetro: RetroProposal[],
	nowIso: string,
): {
	merged: ColabBatchProposalsFile;
	addedDuplicates: number;
	newDuplicateGroups: number;
	grownDuplicateGroups: number;
	addedRetro: number;
} {
	const existingDupKeys = new Set(existing.duplicates.map((d) => d.key));
	const existingRetroKeys = new Set(existing.retro.map((r) => r.key));

	const dupMap = new Map<string, DuplicateProposal>();
	for (const d of existing.duplicates) dupMap.set(d.key, d);
	for (const d of newDups) {
		const prev = dupMap.get(d.key);
		if (!prev || d.similarity >= prev.similarity) dupMap.set(d.key, d);
	}
	// Pairs kept from older runs count toward each note's top k too.
	const allDups = keepTopPairsPerNote([...dupMap.values()]).sort((a, b) => b.similarity - a.similarity);
	const duplicates = allDups.slice(0, MAX_DUPLICATE_PROPOSALS);
	const droppedDuplicates = Math.max(0, allDups.length - duplicates.length);

	const retroMap = new Map<string, RetroProposal>();
	for (const r of existing.retro) retroMap.set(r.key, r);
	for (const r of newRetro) {
		const prev = retroMap.get(r.key);
		if (!prev || r.probability >= prev.probability) retroMap.set(r.key, r);
	}
	const allRetro = [...retroMap.values()].sort((a, b) => b.probability - a.probability);
	const retro = allRetro.slice(0, MAX_RETRO_PROPOSALS);
	const droppedRetro = Math.max(0, allRetro.length - retro.length);

	const merged: ColabBatchProposalsFile = {
		updatedAt: nowIso,
		duplicates,
		retro,
		droppedDuplicates,
		droppedRetro,
		droppedCount: droppedDuplicates + droppedRetro,
	};

	// Enforce 512KB file size limit by dropping lowest-scored items if needed.
	while (
		Buffer.byteLength(JSON.stringify(merged), "utf8") > PROPOSALS_MAX_BYTES &&
		(merged.duplicates.length > 0 || merged.retro.length > 0)
	) {
		const lastDup = merged.duplicates[merged.duplicates.length - 1];
		const lastRetro = merged.retro[merged.retro.length - 1];
		if (lastRetro && (!lastDup || lastRetro.probability <= lastDup.similarity)) {
			merged.retro.pop();
			merged.droppedRetro += 1;
		} else {
			merged.duplicates.pop();
			merged.droppedDuplicates += 1;
		}
		merged.droppedCount = merged.droppedDuplicates + merged.droppedRetro;
	}

	const isFresh = (d: DuplicateProposal): boolean => !existingDupKeys.has(d.key);
	const addedRetro = merged.retro.filter((r) => !existingRetroKeys.has(r.key)).length;
	const { newGroups, grownGroups } = classifyDuplicateGroups(merged.duplicates, isFresh);
	return {
		merged,
		addedDuplicates: merged.duplicates.filter(isFresh).length,
		newDuplicateGroups: newGroups,
		grownDuplicateGroups: grownGroups,
		addedRetro,
	};
}

/**
 * Runs the daily Colab batch under an atomic lock file, once per local date.
 * Never throws; never calls `applyBatch`.
 */
export async function runDailyColabBatch(opts: ColabBatchOptions): Promise<ColabBatchRunResult> {
	const nowFn = opts.now ?? Date.now;
	const nowMs = nowFn();
	const today = localDateString(nowMs);
	const stateFile = opts.stateFile ?? defaultBatchStateFile(opts.memoryHome);
	const proposalsFile = opts.proposalsFile ?? defaultProposalsFile(opts.memoryHome);
	const lockFile = opts.lockFile ?? defaultBatchLockFile(opts.memoryHome);
	const seenFile = opts.seenFile ?? defaultSeenFile(opts.memoryHome);

	const initialState = loadBatchState(stateFile);
	if (initialState.lastRunDate === today) {
		return {
			ran: false,
			reason: "already-ran-today",
			embeddingsOk: true,
			retroOk: true,
			addedDuplicates: 0,
			addedRetro: 0,
			totalDuplicates: 0,
			totalRetro: 0,
			droppedCount: 0,
		};
	}

	if (!acquireLock(lockFile, nowMs)) {
		return {
			ran: false,
			reason: "locked",
			embeddingsOk: false,
			retroOk: false,
			addedDuplicates: 0,
			addedRetro: 0,
			totalDuplicates: 0,
			totalRetro: 0,
			droppedCount: 0,
		};
	}

	try {
		// Re-check state inside lock in case a concurrent runner just completed today's batch.
		const state = loadBatchState(stateFile);
		if (state.lastRunDate === today) {
			return {
				ran: false,
				reason: "already-ran-today",
				embeddingsOk: true,
				retroOk: true,
				addedDuplicates: 0,
				addedRetro: 0,
				totalDuplicates: 0,
				totalRetro: 0,
				droppedCount: 0,
			};
		}

		const clientOpts: ColabClientOptions = {
			csearchHome: opts.csearchHome,
			fetch: opts.fetch,
			now: nowFn,
		};
		const client: ColabBatchClient = opts.client ?? {
			postEmbeddings: (req, o) => postEmbeddings(req, o ?? clientOpts),
			postJudge: (req, o) => postJudge(req, o ?? clientOpts),
		};

		const dupThreshold =
			typeof opts.duplicateThreshold === "number" && Number.isFinite(opts.duplicateThreshold)
				? opts.duplicateThreshold
				: DEFAULT_DUPLICATE_THRESHOLD;
		const retroThreshold =
			typeof opts.retroThreshold === "number" && Number.isFinite(opts.retroThreshold)
				? opts.retroThreshold
				: DEFAULT_RETRO_THRESHOLD;

		const allNotes = loadAllNotes(opts.memoryHome, opts.cwd);
		const notesForEmbed = allNotes.slice(0, MAX_BATCH_NOTES);

		// (a) Duplicate note candidate discovery via /v1/embeddings
		let embeddingsAttempted = false;
		let embeddingsOk = true;
		const newDups: DuplicateProposal[] = [];

		if (notesForEmbed.length >= 2) {
			embeddingsAttempted = true;
			const vectors: number[][] = [];
			for (let i = 0; i < notesForEmbed.length; i += EMBED_BATCH_SIZE) {
				const slice = notesForEmbed.slice(i, i + EMBED_BATCH_SIZE);
				let res: ColabJsonResult;
				try {
					res = await client.postEmbeddings(
						{
							input: slice.map((n) => n.maskedText),
							dimensions: EMBED_DIMENSIONS,
							input_type: "document",
							max_length: 2048,
						},
						clientOpts,
					);
				} catch {
					embeddingsOk = false;
					break;
				}
				if (!res.ok) {
					embeddingsOk = false;
					break;
				}
				const batchVecs = extractEmbeddings(res.body, slice.length);
				if (!batchVecs) {
					embeddingsOk = false;
					break;
				}
				vectors.push(...batchVecs);
			}

			if (embeddingsOk && vectors.length === notesForEmbed.length) {
				for (let i = 0; i < notesForEmbed.length; i++) {
					for (let j = i + 1; j < notesForEmbed.length; j++) {
						const sim = cosineSimilarity(vectors[i], vectors[j]);
						if (sim >= dupThreshold) {
							const a = notesForEmbed[i];
							const b = notesForEmbed[j];
							const [first, second] = a.rel <= b.rel ? [a, b] : [b, a];
							newDups.push({
								key: `${first.rel}::${second.rel}`,
								noteA: first.rel,
								descriptionA: first.description,
								noteB: second.rel,
								descriptionB: second.description,
								similarity: Math.round(sim * 10_000) / 10_000,
							});
						}
					}
				}
			}
		}

		// (b) Retro candidate extraction via /v1/judge
		const fallbackSince = nowMs - DAY_MS;
		const savedSince = state.lastProcessedAt;
		const validSince = savedSince !== undefined && Number.isFinite(savedSince) && savedSince <= nowMs;
		const sinceMs = validSince ? savedSince : fallbackSince;
		const sinceKey = validSince ? state.lastProcessedKey : undefined;
		const retry = new Set(state.retroRetry);
		const found = listRecentSessionFiles(opts.sessionsRoot, sinceMs, sinceKey, nowMs, retry);
		if (found.complete) for (const key of retry) if (!found.present.has(key)) retry.delete(key);
		const retryFiles = found.candidates.filter((item) => retry.has(item.key));
		const freshFiles = found.candidates.filter((item) => !retry.has(item.key));
		// Reserve space in the failed queue before accepting new items. It stays bounded
		// even when the tunnel is unavailable and can never displace an unprocessed session.
		const picked = freshFiles.slice(0, MAX_BATCH_SESSIONS - retry.size);
		const recentSessions = [...retryFiles, ...picked];
		let retroAttempted = false;
		let retroSuccessCount = 0;
		const newRetro: RetroProposal[] = [];

		for (const item of recentSessions) {
			const fileName = path.basename(item.file);
			const sessionDate = sessionDateFrom(item.file, item.mtimeMs);
			const read = readSessionUserText(item.file);
			if (!read) { retry.add(item.key); retroAttempted = true; continue; }
			const { sessionId, maskedMessages } = read;
			retry.delete(item.key);
			if (maskedMessages.length === 0 || hasExistingRetroNote(allNotes, fileName, sessionDate, sessionId)) continue;

			const joined = maskedMessages.join("\n\n");
			const bounded =
				joined.length > SESSION_USER_MAX_CHARS
					? `${joined.slice(0, SESSION_USER_MAX_CHARS - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`
					: joined;
			const cleanStateText = stripControlChars(bounded);
			if (!cleanStateText.trim()) continue;

			retroAttempted = true;
			let res: ColabJsonResult;
			try {
				res = await client.postJudge(
					{
						model: "colab/qwen3-reranker",
						state: { text: cleanStateText },
						questions: {
							[RETRO_QUESTION_ID]: {
								type: "noul",
								instructions: RETRO_INSTRUCTIONS,
								criteria: {
									true: "The user expressed dissatisfaction, pointed out a mistake, or corrected the assistant's approach.",
									false: "The user did not express dissatisfaction or correct the assistant.",
								},
							},
						},
					},
					clientOpts,
				);
			} catch {
				retry.add(item.key);
				continue;
			}
			if (!res.ok) { retry.add(item.key); continue; }
			const answers = res.body.answers as Record<string, { type?: unknown; noul?: unknown }> | undefined;
			const p = answers?.[RETRO_QUESTION_ID]?.noul;
			if (typeof p !== "number" || !Number.isFinite(p)) { retry.add(item.key); continue; }

			retroSuccessCount += 1;
			if (p >= retroThreshold) {
				const flat = stripControlChars(joined).replace(/\s+/g, " ").trim();
				const snippet = flat.length > RETRO_SNIPPET_MAX_CHARS ? flat.slice(0, RETRO_SNIPPET_MAX_CHARS) : flat;
				newRetro.push({
					key: fileName,
					fileName,
					date: sessionDate,
					probability: Math.round(p * 10_000) / 10_000,
					snippet,
				});
			}
		}

		const capped = picked.length < freshFiles.length;
		const edge = picked.at(-1);
		const nextState: ColabBatchState = {
			lastProcessedAt: !found.complete ? sinceMs : capped ? edge?.mtimeMs ?? sinceMs : nowMs,
			lastProcessedKey: !found.complete ? sinceKey : capped ? edge?.key ?? sinceKey : undefined,
			...(retry.size > 0 ? { retroRetry: [...retry] } : {}),
		};
		const retroOk = found.complete && !capped && retry.size === 0;
		const anyAttempted = embeddingsAttempted || retroAttempted;
		const anySucceeded = (embeddingsAttempted && embeddingsOk) || retroSuccessCount > 0;

		if (anyAttempted && !anySucceeded) {
			// Save retry/frontier state without claiming today's run. A complete outage can be
			// retried the same day and cannot lose the original input when tomorrow's lookback moves.
			if (retroAttempted) atomicWriteJson(stateFile, { ...nextState, lastRunDate: state.lastRunDate });
			return {
				ran: false,
				reason: "offline",
				embeddingsOk,
				retroOk,
				addedDuplicates: 0,
				addedRetro: 0,
				totalDuplicates: 0,
				totalRetro: 0,
				droppedCount: 0,
			};
		}

		const existing = readColabProposals(proposalsFile).proposals;
		// Dropped before the merge so a dismissed pair never counts as added nor
		// re-enters the proposals file after `/memory proposals clear`.
		const dismissed = new Set(readSeenKeys(seenFile).dismissedKeys);
		// The top-k cut runs on every pair of this run before the dismissed filter: cut after it, a
		// pair that lost to a dismissed one would move up into the top k and come back after a clear.
		const dupsForMerge = (embeddingsOk ? keepTopPairsPerNote(newDups) : []).filter((d) => !dismissed.has(`dup:${d.key}`));
		const retroForMerge = newRetro.filter((r) => !dismissed.has(`retro:${r.key}`));
		const { merged, addedDuplicates, newDuplicateGroups, grownDuplicateGroups, addedRetro } = mergeAndCapProposals(
			existing,
			dupsForMerge,
			retroForMerge,
			new Date(nowMs).toISOString(),
		);

		if (
			dupsForMerge.length > 0 ||
			retroForMerge.length > 0 ||
			merged.duplicates.length > 0 ||
			merged.retro.length > 0
		) {
			atomicWriteJson(proposalsFile, merged);
		}

		atomicWriteJson(stateFile, { ...nextState, lastRunDate: today });

		return {
			ran: true,
			embeddingsOk,
			retroOk,
			addedDuplicates,
			newDuplicateGroups,
			grownDuplicateGroups,
			addedRetro,
			totalDuplicates: merged.duplicates.length,
			totalRetro: merged.retro.length,
			droppedCount: merged.droppedCount,
		};
	} finally {
		releaseLock(lockFile);
	}
}
