/**
 * The write guard's known-file registry: which files each session has read,
 * written, or edited, plus the sibling-batch bookkeeping that keeps a
 * same-response `read` from licensing its sibling `write`.
 *
 * State is shared across extension copies and `/reload` through
 * `globalThis[Symbol.for("xiegent.writeguard.v1")]` (each extension gets its
 * own jiti loader, so a module variable would not be shared). The slot
 * object is created once and healed in place: a corrupted field is replaced,
 * the top-level object is not, unless it is not a non-array object at all —
 * losing known files that way only over-blocks.
 *
 * Batch isolation (§13.3-1 of the design): each assistant `message_end`
 * with 2..4096 tool calls records their ids as one batch. A file first read
 * inside a batch is stamped with that batch id and does not count as known
 * for a write in the same batch (parallel or sequential execution alike);
 * from the next response on it counts. A response with more than 4096
 * calls cannot be tracked in full, so the session overflows instead: the
 * first 4096 ids are still stored as a batch, nothing new is recorded as
 * read while overflowed (files known from earlier turns stay writable;
 * anything outside the known set blocks), and only a later assistant
 * message with at most 4096 calls (0/1-call ones included) clears it —
 * `turn_end` does not. Batches are scoped to their session: an entry
 * matches only its own session's lookups.
 */

export const WRITE_GUARD_KEY = Symbol.for("xiegent.writeguard.v1");

export const MAX_SESSIONS = 8;
export const MAX_KEYS_PER_SESSION = 5000;
export const MAX_BATCHES = 32;
export const MAX_IDS_PER_BATCH = 4096;

interface BatchEntry {
	sessionKey: string;
	ids: Set<string>;
}

interface WriteGuardSlot {
	sessions: Map<string, Map<string, number | undefined>>;
	batches: Map<number, BatchEntry>;
	overflowSessions: Set<string>;
	nextBatchId: number;
}

function globalSlot(): Record<symbol, unknown> {
	return globalThis as unknown as Record<symbol, unknown>;
}

function freshSlot(): WriteGuardSlot {
	return { sessions: new Map(), batches: new Map(), overflowSessions: new Set(), nextBatchId: 0 };
}

/** The shared slot, created once and healed in place when a field has the wrong shape. */
function slot(): WriteGuardSlot {
	const g = globalSlot();
	const current = g[WRITE_GUARD_KEY];
	if (current === null || typeof current !== "object" || Array.isArray(current)) {
		const fresh = freshSlot();
		g[WRITE_GUARD_KEY] = fresh;
		return fresh;
	}
	const s = current as Partial<WriteGuardSlot>;
	if (!(s.sessions instanceof Map)) s.sessions = new Map();
	if (!(s.batches instanceof Map)) s.batches = new Map();
	if (!(s.overflowSessions instanceof Set)) s.overflowSessions = new Set();
	if (typeof s.nextBatchId !== "number" || !Number.isFinite(s.nextBatchId) || s.nextBatchId < 0) {
		let max = 0;
		for (const id of s.batches.keys()) if (typeof id === "number" && id > max) max = id;
		s.nextBatchId = max;
	}
	return s as WriteGuardSlot;
}

/** One session's key map, optionally created (and moved to the LRU end) for a write. */
function sessionMap(s: WriteGuardSlot, sessionKey: string, create: boolean): Map<string, number | undefined> | undefined {
	const existing = s.sessions.get(sessionKey);
	if (existing instanceof Map) {
		if (create) {
			s.sessions.delete(sessionKey);
			s.sessions.set(sessionKey, existing);
		}
		return existing;
	}
	if (existing === undefined && !create) return undefined;
	const fresh = new Map<string, number | undefined>();
	s.sessions.delete(sessionKey);
	s.sessions.set(sessionKey, fresh);
	return fresh;
}

/**
 * Records `key` as known in the session. A key already known keeps the
 * batch stamp of its first read (a re-read inside a response must not
 * quarantine a file known since an earlier one); a new key is stamped with
 * `batchId`. LRU caps: at most MAX_SESSIONS sessions and
 * MAX_KEYS_PER_SESSION keys each, oldest evicted first.
 */
export function markKnown(sessionKey: string, key: string, batchId?: number): void {
	const s = slot();
	const map = sessionMap(s, sessionKey, true);
	if (map === undefined) return;
	const had = map.has(key);
	const prevBatch = map.get(key);
	map.delete(key);
	map.set(key, had ? prevBatch : batchId);
	while (map.size > MAX_KEYS_PER_SESSION) {
		const first = map.keys().next();
		if (first.done) break;
		map.delete(first.value);
	}
	while (s.sessions.size > MAX_SESSIONS) {
		const first = s.sessions.keys().next();
		if (first.done) break;
		s.sessions.delete(first.value);
	}
}

/**
 * True when the session knows `key` from outside `callBatchId`'s response: a
 * key first read in that same batch is not known yet for a sibling write.
 * Does not change LRU order.
 */
export function isKnown(sessionKey: string, key: string, callBatchId?: number): boolean {
	const map = sessionMap(slot(), sessionKey, false);
	if (map === undefined || !map.has(key)) return false;
	return callBatchId === undefined || map.get(key) !== callBatchId;
}

/** Tool-call ids of one assistant message's content (items with a non-empty string id). */
function toolCallIds(message: unknown): string[] {
	const content: unknown = Array.isArray(message)
		? message
		: message !== null && typeof message === "object"
			? (message as { content?: unknown }).content
			: undefined;
	if (!Array.isArray(content)) return [];
	const ids: string[] = [];
	for (const item of content) {
		if (item === null || typeof item !== "object") continue;
		const part = item as { type?: unknown; id?: unknown };
		if (part.type === "toolCall" && typeof part.id === "string" && part.id !== "") ids.push(part.id);
	}
	return ids;
}

/** Stores one batch for the session and evicts past MAX_BATCHES, oldest first out. */
function storeBatch(s: WriteGuardSlot, sessionKey: string, ids: Set<string>): number {
	const batchId = ++s.nextBatchId;
	s.batches.set(batchId, { sessionKey, ids });
	while (s.batches.size > MAX_BATCHES) {
		const first = s.batches.keys().next();
		if (first.done) break;
		s.batches.delete(first.value);
	}
	return batchId;
}

/**
 * Applies one assistant `message_end` to the session: more than
 * MAX_IDS_PER_BATCH tool calls overflow the session (the first
 * MAX_IDS_PER_BATCH ids are still stored as a capped batch), 0..4096 calls
 * clear any overflow, and 2..4096 calls are stored as one new batch.
 * Returns the new batch id when one was issued.
 */
export function recordAssistantMessage(sessionKey: string, message: unknown): number | undefined {
	const s = slot();
	const ids = toolCallIds(message);
	if (ids.length > MAX_IDS_PER_BATCH) {
		s.overflowSessions.add(sessionKey);
		return storeBatch(s, sessionKey, new Set(ids.slice(0, MAX_IDS_PER_BATCH)));
	}
	s.overflowSessions.delete(sessionKey);
	if (ids.length < 2) return undefined;
	return storeBatch(s, sessionKey, new Set(ids));
}

/** Clears a session's overflow flag directly (recordAssistantMessage also clears it on a <=4096-call message). */
export function clearSessionOverflow(sessionKey: string): void {
	slot().overflowSessions.delete(sessionKey);
}

/** The newest batch of `sessionKey` containing `toolCallId`, or undefined when it is in no tracked batch of that session. */
export function batchOf(sessionKey: string, toolCallId: string | undefined): number | undefined {
	if (typeof toolCallId !== "string" || toolCallId === "") return undefined;
	const entries = [...slot().batches.entries()];
	for (let i = entries.length - 1; i >= 0; i--) {
		const [batchId, entry] = entries[i];
		if (typeof batchId !== "number" || entry === null || typeof entry !== "object") continue;
		if (entry.sessionKey === sessionKey && entry.ids instanceof Set && entry.ids.has(toolCallId)) return batchId;
	}
	return undefined;
}

/** True while the session's last assistant response had more calls than a batch can hold. */
export function isSessionOverflowed(sessionKey: string): boolean {
	return slot().overflowSessions.has(sessionKey);
}
