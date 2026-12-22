/**
 * Wiki ingest trigger and lifecycle (docs/specs/2026-12-06-ai-docs-llm-wiki-design.md, R3–R6, R9–R11).
 *
 * Receives agent_settled, session_before_compact, and manual /reflect independently
 * of Reflection, waits for Reflection and tidy to finish, tracks its own consumed
 * cursor and tool-call counter, queues at most one compact snapshot while running,
 * separates conversation attempts from per-raw attempts, and escapes repeated
 * failures after 3 attempts (raw-failed / conversation span skip).
 *
 * All store/child/UI access goes through IngestDeps so createIngester has no
 * runtime imports and can be tested with fakes and fake clocks.
 */
import { rankInSlices, tokenize, type RankDoc } from "./bm25.ts";
import { capNotifyText, logSafeText } from "./child-text.ts";
import type { IngestInput, IngestPageInput } from "./ingest-run.ts";
import { conversationCursor, conversationStart, firstConversationKey, type ConvMessage, type ConversationCursor, type SettledMessages } from "./reflect.ts";
import {
	MissingExistingPageError,
	type Hashes,
	type PendingRawFile,
	type Scope,
	type StoredWikiPage,
	type WikiBatchResult,
	type WikiIndexLineItem,
	type WikiProposal,
} from "./store.ts";
import { createPause } from "./tidy.ts";
import {
	countRawFailuresFromLog,
	escapeXmlTags,
	sanitizeLogReason,
	type WikiLintResult,
	type WikiTrigger,
} from "./wiki.ts";

export const DEFAULT_MAX_CONV_BYTES = 64 * 1024;
export const DEFAULT_MIN_CONV_BYTES = 4 * 1024;
export const DEFAULT_MAX_PAGES_BYTES = 40 * 1024;
export const DEFAULT_MAX_RAW_BATCH_BYTES = 48 * 1024;
export const DEFAULT_MAX_RAW_BATCH_COUNT = 3;
export const DEFAULT_MAX_INDEX_LINES = 150;
export const DEFAULT_MAX_LINT_FINDINGS = 20;
/** Index lines stop at this many prompt bytes (escaped, with newlines) as well as at maxIndexLines. */
const MAX_INDEX_BYTES = 16 * 1024;
const FAILURE_ESCAPE_THRESHOLD = 3;

export interface IngestDeps {
	buildPrompt(input: IngestInput): string;
	run(prompt: string, signal: AbortSignal): Promise<string>;
	parse(text: string): WikiProposal[];
	mask(text: string): string;
	listPages(): StoredWikiPage[];
	listIndexLines(): WikiIndexLineItem[];
	listPendingRaw(): PendingRawFile[];
	applyWikiBatch(opts: {
		trigger: WikiTrigger;
		proposals: readonly WikiProposal[];
		expect: Hashes;
		raw?: { scope: Scope; stem: string };
		now: Date;
	}): Promise<WikiBatchResult>;
	commitRawFailed(opts: {
		scope: Scope;
		rawStem: string;
		reason: string;
		now: Date;
	}): Promise<{ commit: string; lint: WikiLintResult }>;
	/** Waits until Reflection and tidy are both idle before starting ingest. */
	waitBeforeRun(): Promise<void>;
	/** One display line for the user (no stderr). */
	notify(line: string): void;
	/** Appends one JSON line to wiki-log.jsonl. */
	appendLog?(line: string): void;
	/** Reads wiki-log.jsonl to count cross-session raw failures. */
	readLog?(): string;
	now(): number;
	home: string;
}

export interface IngestOptions {
	everyToolCalls: number;
	maxConversationBytes?: number;
	minConversationBytes?: number;
	maxPagesBytes?: number;
	maxRawBatchBytes?: number;
	maxRawBatchCount?: number;
	maxIndexLines?: number;
}

export interface Ingester {
	onToolCall(): void;
	onSettled(messages: SettledMessages, sessionId: string): void;
	onBeforeCompact(messages: ConvMessage[], sessionId: string): void;
	ingestNow(messages: ConvMessage[], sessionId: string): Promise<void>;
	resetConversation(): void;
	shutdown(): void;
	readonly running: boolean;
	whenIdle(): Promise<void>;
}

function prefixOf(m: ConvMessage): string {
	if (m.role === "user") return "[user]";
	if (m.role === "assistant") return "[assistant]";
	return m.isError ? "[tool error]" : "[tool]";
}

function errorMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/** Keeps the newest `maxBytes` UTF-8 bytes without splitting a multi-byte character. */
function tailUtf8(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	let start = buf.length - maxBytes;
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
	return buf.subarray(start).toString("utf8");
}

/**
 * The text's distinct tokens joined by spaces. rank scores each distinct query
 * token once, so this ranks exactly like the full text and is tokenized fast
 * by both rank calls of an attempt.
 */
function uniqueQuery(text: string): string {
	return [...new Set(tokenize(text))].join(" ");
}

async function selectRelatedPages(
	allPages: readonly StoredWikiPage[],
	query: string,
	forcedPaths: ReadonlySet<string>,
	mask: (text: string) => string,
	maxBytes: number,
	pause: () => Promise<void> | undefined,
): Promise<{ pages: IngestPageInput[]; expect: Hashes }> {
	const ordered: StoredWikiPage[] = [];
	const seen = new Set<string>();
	// 1. Existing pages whose missing input caused the previous failure come first (R2, T6).
	for (const p of allPages) {
		if (forcedPaths.has(p.relPath) && !seen.has(p.relPath)) {
			ordered.push(p);
			seen.add(p.relPath);
		}
	}
	// 2. BM25-ranked remaining pages.
	const remaining = allPages.filter((p) => !seen.has(p.relPath));
	if (remaining.length > 0 && query.trim() !== "") {
		const docs: RankDoc[] = remaining.map((p) => ({
			id: p.relPath,
			text: `${p.title}\n${p.summary}\n${p.body}`,
		}));
		const byRel = new Map(remaining.map((p) => [p.relPath, p]));
		const hits = await rankInSlices(docs, query, remaining.length);
		await pause();
		for (const h of hits) {
			const page = byRel.get(h.id);
			if (page && !seen.has(page.relPath)) {
				ordered.push(page);
				seen.add(page.relPath);
			}
		}
	}
	const pages: IngestPageInput[] = [];
	const expect: Hashes = {};
	let usedBytes = 0;
	for (const p of ordered) {
		await pause();
		const masked = mask(p.rawText);
		const escapedBytes = Buffer.byteLength(escapeXmlTags(masked), "utf8");
		if (pages.length > 0 && usedBytes + escapedBytes > maxBytes) {
			// Best matches first: the first ranked page that does not fit ends the list, so lower-ranked pages are never masked.
			if (!forcedPaths.has(p.relPath)) break;
			continue;
		}
		if (pages.length === 0 && escapedBytes > maxBytes) {
			// A single oversized hand-edited page still fits via forced/first slot if within budget;
			// cut only after masking so secrets cannot straddle the cut.
			pages.push({ scope: p.scope, target: p.target, content: tailUtf8(masked, maxBytes) });
			expect[p.relPath] = p.sha256;
			usedBytes = maxBytes;
			break;
		}
		pages.push({ scope: p.scope, target: p.target, content: masked });
		expect[p.relPath] = p.sha256;
		usedBytes += escapedBytes;
	}
	return { pages, expect };
}

async function selectIndexLines(
	allLines: readonly WikiIndexLineItem[],
	query: string,
	mask: (text: string) => string,
	maxLines: number,
	pause: () => Promise<void> | undefined,
): Promise<{ lines: string[]; omitted: number }> {
	if (allLines.length === 0) return { lines: [], omitted: 0 };
	let ordered: WikiIndexLineItem[];
	if (query.trim() !== "") {
		const docs: RankDoc[] = allLines.map((l) => ({ id: l.id, text: l.line }));
		const hits = await rankInSlices(docs, query, allLines.length);
		await pause();
		const byId = new Map(allLines.map((l) => [l.id, l]));
		const picked: WikiIndexLineItem[] = [];
		const seen = new Set<string>();
		for (const h of hits) {
			const item = byId.get(h.id);
			if (item && !seen.has(item.id)) {
				picked.push(item);
				seen.add(item.id);
			}
		}
		for (const item of allLines) {
			if (!seen.has(item.id)) picked.push(item);
		}
		ordered = picked;
	} else {
		ordered = [...allLines];
	}
	// Best matches first, until the line count or the byte budget is reached.
	const kept: string[] = [];
	let usedBytes = 0;
	for (const l of ordered) {
		if (kept.length >= maxLines) break;
		await pause();
		const masked = mask(l.line);
		usedBytes += Buffer.byteLength(escapeXmlTags(masked), "utf8") + 1;
		if (usedBytes > MAX_INDEX_BYTES) break;
		kept.push(masked);
	}
	return { lines: kept, omitted: ordered.length - kept.length };
}

function pickRawBatch(
	pending: readonly PendingRawFile[],
	maxBytes: number,
	maxCount: number,
): PendingRawFile[] {
	const picked: PendingRawFile[] = [];
	let totalBytes = 0;
	for (const item of pending) {
		if (picked.length >= maxCount) break;
		if (picked.length > 0 && totalBytes + item.bytes > maxBytes) break;
		picked.push(item);
		totalBytes += item.bytes;
	}
	return picked;
}

export function createIngester(deps: IngestDeps, opts: IngestOptions): Ingester {
	const maxConvBytes = opts.maxConversationBytes ?? DEFAULT_MAX_CONV_BYTES;
	const minConvBytes = opts.minConversationBytes ?? DEFAULT_MIN_CONV_BYTES;
	const maxPagesBytes = opts.maxPagesBytes ?? DEFAULT_MAX_PAGES_BYTES;
	const maxRawBatchBytes = opts.maxRawBatchBytes ?? DEFAULT_MAX_RAW_BATCH_BYTES;
	const maxRawBatchCount = opts.maxRawBatchCount ?? DEFAULT_MAX_RAW_BATCH_COUNT;
	const maxIndexLines = opts.maxIndexLines ?? DEFAULT_MAX_INDEX_LINES;

	let toolCalls = 0;
	let ingestConsumed: ConversationCursor | undefined;
	let cursorSession: string | undefined;
	let isRunning = false;
	let shut = false;
	let controller: AbortController | null = null;
	let idleWaiters: (() => void)[] = [];
	let pendingCompact: { messages: ConvMessage[]; sessionId: string } | null = null;

	let lastFailureLine: string | undefined;
	let lastFailureReason: string | undefined;
	let lastLintFindings: string[] = [];
	const missingExistingPaths = new Set<string>();
	let convFailPosition: string | undefined;
	let convFailStreak = 0;
	const rawFailMemoryCounts = new Map<string, number>();

	const writeLog = (build: () => Record<string, unknown>): void => {
		try {
			deps.appendLog?.(JSON.stringify(build()));
		} catch {
			/* logging must not fail the run */
		}
	};

	const notifyFailure = (rawError: string, isManual: boolean): void => {
		const line = `memory: wiki ingest failed: ${capNotifyText(deps.mask(rawError))}`;
		if (isManual || line !== lastFailureLine) deps.notify(line);
		lastFailureLine = line;
	};

	const countRawFailures = (rawKey: string): number => {
		const inMem = rawFailMemoryCounts.get(rawKey) ?? 0;
		let fromLog = 0;
		try {
			const text = deps.readLog?.();
			if (text) fromLog = countRawFailuresFromLog(text, rawKey);
		} catch {
			/* best effort */
		}
		return Math.max(inMem, fromLog);
	};

	async function runConversationAttempt(
		messages: ConvMessage[],
		sessionId: string,
		trigger: WikiTrigger,
		signal: AbortSignal,
	): Promise<void> {
		if (shut || signal.aborted) return;
		if (sessionId !== cursorSession) {
			cursorSession = sessionId;
			ingestConsumed = undefined;
			convFailPosition = undefined;
			convFailStreak = 0;
			lastFailureLine = undefined;
			lastFailureReason = undefined;
			missingExistingPaths.clear();
		}
		const fresh = messages.slice(conversationStart(messages, ingestConsumed));
		if (fresh.length === 0) return;

		// Mask every message whole before joining and before any length check or cut (R4, T15).
		const maskedLines = fresh.map((m) => `${prefixOf(m)} ${deps.mask(m.text)}`);
		const maskedFull = deps.mask(maskedLines.join("\n"));
		const convBytes = Buffer.byteLength(maskedFull, "utf8");
		// Skip short settled conversations without advancing ingestConsumed; compact and manual always run (R3, T18).
		if (trigger === "settled" && convBytes < minConvBytes) return;

		const conversation = tailUtf8(maskedFull, maxConvBytes);
		const nowMs = deps.now();
		const nowDate = new Date(nowMs);
		const t = nowDate.toISOString();

		try {
			const pause = createPause();
			const allPages = deps.listPages();
			await pause();
			const query = uniqueQuery(conversation);
			const { pages, expect } = await selectRelatedPages(allPages, query, missingExistingPaths, deps.mask, maxPagesBytes, pause);
			const { lines: indexLines, omitted: omittedIndexCount } = await selectIndexLines(
				deps.listIndexLines(),
				query,
				deps.mask,
				maxIndexLines,
				pause,
			);
			if (shut || signal.aborted) return;
			const input: IngestInput = {
				mode: "conversation",
				sessionId,
				conversation,
				pages,
				indexLines,
				omittedIndexCount,
				lintFindings: lastLintFindings.slice(0, DEFAULT_MAX_LINT_FINDINGS),
				...(lastFailureReason ? { lastError: lastFailureReason } : {}),
			};
			const prompt = deps.buildPrompt(input);
			const answer = await deps.run(prompt, signal);
			if (shut || signal.aborted) return;
			const proposals = deps.parse(answer);
			if (shut || signal.aborted) return;
			if (proposals.length === 0) {
				ingestConsumed = conversationCursor(messages);
				convFailStreak = 0;
				convFailPosition = undefined;
				lastFailureLine = undefined;
				lastFailureReason = undefined;
				missingExistingPaths.clear();
				writeLog(() => ({ t, trigger, mode: "conversation", applied: 0, targets: [] }));
				return;
			}
			const result = await deps.applyWikiBatch({
				trigger,
				proposals,
				expect,
				now: nowDate,
			});
			if (shut || signal.aborted) return;
			ingestConsumed = conversationCursor(messages);
			convFailStreak = 0;
			convFailPosition = undefined;
			lastFailureLine = undefined;
			lastFailureReason = undefined;
			missingExistingPaths.clear();
			lastLintFindings = result.lintFindings.slice(0, DEFAULT_MAX_LINT_FINDINGS);
			if (result.applied > 0) {
				deps.notify(`memory: wiki +${result.added} ~${result.updated} (git -C ${deps.home} show)`);
			}
			writeLog(() => ({
				t,
				trigger,
				mode: "conversation",
				applied: result.applied,
				targets: result.targets,
				...(result.dropped.length > 0 ? { dropped: result.dropped } : {}),
			}));
		} catch (e: unknown) {
			if (shut || signal.aborted) return;
			if (e instanceof MissingExistingPageError) {
				missingExistingPaths.add(e.missingExistingPath);
			}
			const msg = errorMessage(e);
			const maskedReason = logSafeText(deps.mask(msg), 300);
			lastFailureReason = maskedReason;
			notifyFailure(msg, trigger === "manual");

			const failurePosition = firstConversationKey(fresh[0]);
			if (convFailPosition === failurePosition) {
				convFailStreak += 1;
			} else {
				convFailPosition = failurePosition;
				convFailStreak = 1;
			}
			const skipped = convFailStreak >= FAILURE_ESCAPE_THRESHOLD;
			if (skipped) {
				// Escape hatch (R11): after 3 consecutive failures at the same position, skip this span.
				ingestConsumed = conversationCursor(messages);
				convFailStreak = 0;
				convFailPosition = undefined;
			}
			writeLog(() => ({
				t,
				trigger,
				mode: "conversation",
				applied: 0,
				targets: [],
				error: maskedReason,
				...(skipped ? { skipped: true, reason: maskedReason } : {}),
			}));
		}
	}

	async function runRawAttempt(
		rawItem: PendingRawFile,
		sessionId: string,
		trigger: WikiTrigger,
		signal: AbortSignal,
	): Promise<void> {
		if (shut || signal.aborted) return;
		const nowMs = deps.now();
		const nowDate = new Date(nowMs);
		const t = nowDate.toISOString();
		const rawKey = rawItem.relPath;
		const maskedRaw = deps.mask(rawItem.text);

		try {
			const pause = createPause();
			const allPages = deps.listPages();
			await pause();
			const query = uniqueQuery(maskedRaw);
			const { pages, expect } = await selectRelatedPages(allPages, query, missingExistingPaths, deps.mask, maxPagesBytes, pause);
			const { lines: indexLines, omitted: omittedIndexCount } = await selectIndexLines(
				deps.listIndexLines(),
				query,
				deps.mask,
				maxIndexLines,
				pause,
			);
			if (shut || signal.aborted) return;
			const input: IngestInput = {
				mode: "raw",
				sessionId,
				raw: {
					scope: rawItem.scope,
					name: rawItem.name,
					stem: rawItem.stem,
					text: maskedRaw,
				},
				pages,
				indexLines,
				omittedIndexCount,
				lintFindings: lastLintFindings.slice(0, DEFAULT_MAX_LINT_FINDINGS),
				...(lastFailureReason ? { lastError: lastFailureReason } : {}),
			};
			const prompt = deps.buildPrompt(input);
			const answer = await deps.run(prompt, signal);
			if (shut || signal.aborted) return;
			const proposals = deps.parse(answer);
			if (shut || signal.aborted) return;

			const result = await deps.applyWikiBatch({
				trigger,
				proposals,
				expect,
				raw: { scope: rawItem.scope, stem: rawItem.stem },
				now: nowDate,
			});
			if (shut || signal.aborted) return;
			lastFailureLine = undefined;
			lastFailureReason = undefined;
			missingExistingPaths.clear();
			lastLintFindings = result.lintFindings.slice(0, DEFAULT_MAX_LINT_FINDINGS);
			if (result.applied > 0) {
				deps.notify(`memory: wiki +${result.added} ~${result.updated} (git -C ${deps.home} show)`);
			}
			writeLog(() => ({
				t,
				trigger,
				mode: "raw",
				raw: rawKey,
				applied: result.applied,
				targets: result.targets,
				...(result.dropped.length > 0 ? { dropped: result.dropped } : {}),
			}));
		} catch (e: unknown) {
			if (shut || signal.aborted) return;
			if (e instanceof MissingExistingPageError) {
				missingExistingPaths.add(e.missingExistingPath);
			}
			const msg = errorMessage(e);
			const maskedReason = logSafeText(deps.mask(msg), 300);
			lastFailureReason = maskedReason;

			rawFailMemoryCounts.set(rawKey, (rawFailMemoryCounts.get(rawKey) ?? 0) + 1);
			writeLog(() => ({
				t,
				trigger,
				mode: "raw",
				raw: rawKey,
				applied: 0,
				targets: [],
				error: maskedReason,
			}));

			const failures = countRawFailures(rawKey);
			if (failures >= FAILURE_ESCAPE_THRESHOLD) {
				try {
					const committed = await deps.commitRawFailed({
						scope: rawItem.scope,
						rawStem: rawItem.stem,
						reason: msg,
						now: nowDate,
					});
					lastLintFindings = committed.lint.findings
						.map((f) => `${rawItem.scope}: ${f}`)
						.slice(0, DEFAULT_MAX_LINT_FINDINGS);
					const shortReason = sanitizeLogReason(msg, deps.mask);
					deps.notify(`memory: 위키에 넣지 못한 자료: ${rawItem.stem} (${shortReason})`);
				} catch {
					/* best effort; next attempt will retry raw-failed commit */
				}
			} else {
				notifyFailure(msg, trigger === "manual");
			}
		}
	}

	async function runCycle(messages: ConvMessage[], sessionId: string, trigger: WikiTrigger): Promise<void> {
		if (shut) return;
		isRunning = true;
		const ac = new AbortController();
		controller = ac;
		const signal = ac.signal;
		try {
			let cur: { messages: ConvMessage[]; sessionId: string; trigger: WikiTrigger } | null = {
				messages,
				sessionId,
				trigger,
			};
			while (cur && !shut && !signal.aborted) {
				await deps.waitBeforeRun();
				if (shut || signal.aborted) break;
				// Reset tool-call counter on every attempt start (settled, compact, manual, queued compact).
				toolCalls = 0;

				// 1. Conversation attempt (isolated from raw, R11).
				await runConversationAttempt(cur.messages, cur.sessionId, cur.trigger, signal);
				if (shut || signal.aborted) break;

				// 2. Pending raw attempts, one file per attempt, up to 48 KB or 3 files per trigger (R4, R11).
				let pending: PendingRawFile[] = [];
				try {
					pending = deps.listPendingRaw();
				} catch {
					pending = [];
				}
				const batch = pickRawBatch(pending, maxRawBatchBytes, maxRawBatchCount);
				for (const item of batch) {
					if (shut || signal.aborted) break;
					await runRawAttempt(item, cur.sessionId, cur.trigger, signal);
				}

				// 3. Drain a queued compact snapshot if one arrived while this run was active (R3, T4).
				if (pendingCompact && !shut && !signal.aborted) {
					const next = pendingCompact;
					pendingCompact = null;
					cur = { messages: next.messages, sessionId: next.sessionId, trigger: "compact" };
				} else {
					cur = null;
				}
			}
		} finally {
			isRunning = false;
			if (controller === ac) controller = null;
			const waiters = idleWaiters;
			idleWaiters = [];
			for (const resolve of waiters) resolve();
		}
	}

	function waitIdle(): Promise<void> {
		if (!isRunning) return Promise.resolve();
		return new Promise((resolve) => idleWaiters.push(resolve));
	}

	return {
		onToolCall(): void {
			toolCalls += 1;
		},
		onSettled(messages: SettledMessages, sessionId: string): void {
			if (shut || isRunning) return;
			if (toolCalls < opts.everyToolCalls) return;
			void runCycle(typeof messages === "function" ? messages() : messages.slice(), sessionId, "settled").catch(() => {});
		},
		onBeforeCompact(messages: ConvMessage[], sessionId: string): void {
			if (shut) return;
			const snapshot = messages.slice();
			if (isRunning) {
				if (!pendingCompact || sessionId !== pendingCompact.sessionId || snapshot.length >= pendingCompact.messages.length) {
					pendingCompact = { messages: snapshot, sessionId };
				}
				return;
			}
			void runCycle(snapshot, sessionId, "compact").catch(() => {});
		},
		async ingestNow(messages: ConvMessage[], sessionId: string): Promise<void> {
			if (shut) return;
			const snapshot = messages.slice();
			while (isRunning) await waitIdle();
			if (shut) return;
			await runCycle(snapshot, sessionId, "manual");
		},
		resetConversation(): void {
			controller?.abort();
			toolCalls = 0;
			cursorSession = undefined;
			ingestConsumed = undefined;
			pendingCompact = null;
			lastFailureReason = undefined;
			lastFailureLine = undefined;
			lastLintFindings = [];
			missingExistingPaths.clear();
			convFailPosition = undefined;
			convFailStreak = 0;
			rawFailMemoryCounts.clear();
			shut = false;
		},
		shutdown(): void {
			shut = true;
			pendingCompact = null;
			try {
				controller?.abort();
			} catch {
				/* abort must not throw */
			}
		},
		get running(): boolean {
			return isRunning;
		},
		whenIdle: waitIdle,
	};
}
