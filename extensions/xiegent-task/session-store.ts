/**
 * Task session persistence and resume for xiegent-task (see ./index.ts).
 *
 * Every child runs as a normal pi session (`--session-dir <root> --session-id <id>`), so its
 * conversation is on disk after the process closes. `<root>/index.json` maps a stable resume key
 * `<taskId>@<first 8 chars of the parent session id>` to what a later `task` call needs to continue
 * that session with the same role, tools, model and cwd.
 *
 * Writes go through a temp file + rename, so two lead sessions writing at the same time never leave a
 * half-written index. The read-modify-write around them runs under `<root>/index.json.lock`, so a writer
 * that started while another one was writing still keeps that writer's entry instead of dropping it. A
 * corrupt index is moved aside under the lock and an empty one is used. A backup with unknown references
 * suspends retention until it is resolved. Otherwise, entries whose conversation has been idle for
 * RETENTION_DAYS, and their files, are deleted on startup; resume and child writes both count as use.
 *
 * No pi imports: tests import this module directly.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WorktreeInfo } from "./worktree.ts";

export const RETENTION_DAYS = 14;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const INDEX_NAME = "index.json";
const CORRUPT_INDEX_PREFIX = `${INDEX_NAME}.corrupt-`;

export function defaultSessionRoot(home: string = os.homedir()): string {
	return path.join(home, ".xiegent", "task-sessions");
}

/** Session id for one new child: unique per task, valid for pi's `--session-id`. */
export function newSessionId(): string {
	return `task-${randomUUID()}`;
}

/** The `@`-suffix of a resume key: the first 8 characters of the parent session id ("00000000" without one). */
export function parentSlot(parentSessionId: string | undefined): string {
	const id = String(parentSessionId ?? "").replace(/[^A-Za-z0-9._-]/g, "");
	return id.slice(0, 8) || "00000000";
}

export function resumeKey(taskId: string, parentSessionId: string | undefined): string {
	return `${taskId}@${parentSlot(parentSessionId)}`;
}

/** A bare task id (t3) means the current parent session; a key already carrying @ is used as it is. */
export function qualifyKey(raw: string, parentSessionId: string | undefined): string {
	const key = String(raw ?? "").trim();
	return key.includes("@") ? key : resumeKey(key, parentSessionId);
}

/** What a resume needs to start the child again; plain JSON for index.json. */
export interface TaskSessionRecord {
	sessionId: string;
	/** "agent:backend" or "category:quick": the role the child ran with. */
	target: string;
	description: string;
	cwd: string;
	model?: string;
	files?: string[];
	scope?: string;
	mustRead?: string[];
	/** Set when the task ran in its own git worktree; a resume reuses it instead of making a new one. */
	worktree?: WorktreeInfo;
	parentSessionId: string;
	/** Epoch ms. Missing or invalid counts as old and is pruned. */
	createdAt: number;
	/** Epoch ms of the last resume. Retention counts from max(createdAt, usedAt), so a resumed entry is young. */
	usedAt?: number;
}

export type SessionIndex = Record<string, TaskSessionRecord>;

export interface SessionStore {
	readonly dir: string;
	/** The record for `key`; undefined also when the index is unreadable. */
	get(key: string): TaskSessionRecord | undefined;
	/**
	 * Writes one record. False when nothing was written: the session file for it does not exist (yet),
	 * so resuming it could not work anyway, or another writer held the index lock for the whole wait.
	 */
	put(key: string, record: TaskSessionRecord): boolean;
	remove(key: string): boolean;
	/**
	 * Marks `key` as used now (a resume just started), so prune counts its retention from there. False
	 * for an unknown key.
	 */
	touch(key: string, nowMs?: number): boolean;
	keys(): string[];
	/** The `n` newest keys, newest first (a bad createdAt counts as oldest). */
	recentKeys(n?: number): string[];
	/** Absolute path of the session file for `sessionId`, or undefined when it is gone. */
	fileFor(sessionId: string): string | undefined;
	/** Deletes entries (and their session files) idle for RETENTION_DAYS, plus orphaned session files by age. */
	prune(nowMs?: number): { entries: number; files: number };
}

const indexFile = (dir: string): string => path.join(dir, INDEX_NAME);

/** Loose record check: an entry without a usable session id can never be resumed. */
function isRecord(v: unknown): v is TaskSessionRecord {
	const r = v as TaskSessionRecord | null;
	return !!r && typeof r === "object" && !Array.isArray(r) && typeof r.sessionId === "string" && r.sessionId.length > 0;
}

/** The original bytes cannot be used as an index, unlike a partial object whose valid records still work. */
class CorruptIndexError extends Error {}

/** Reads do not mutate the store. A mutation needs a complete index or a confirmed absence. */
function loadIndex(dir: string, strict = false): SessionIndex {
	const out: SessionIndex = Object.create(null);
	let raw: Buffer;
	try {
		raw = fs.readFileSync(indexFile(dir));
	} catch (e) {
		if (strict && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		return out;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
	} catch {
		// Do not use replacement characters in a session id after invalid UTF-8.
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		if (strict) throw new CorruptIndexError();
		return out;
	}
	for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
		if (isRecord(value)) out[key] = value;
		else if (strict) throw new Error("invalid session record");
	}
	return out;
}

/** Quarantines the exact bytes, under both locks. Never replace an earlier backup. */
function quarantineIndex(dir: string, warn?: (message: string) => void): boolean {
	let stamp = Date.now();
	let aside = path.join(dir, `${CORRUPT_INDEX_PREFIX}${stamp}`);
	try {
		while (fs.lstatSync(aside, { throwIfNoEntry: false })) {
			aside = path.join(dir, `${CORRUPT_INDEX_PREFIX}${++stamp}`);
		}
		fs.renameSync(indexFile(dir), aside);
	} catch (e) {
		warn?.(`task session index is unreadable and could not be moved aside: ${e instanceof Error ? e.message : String(e)}`);
		return false;
	}
	warn?.(`task session index was unreadable; moved it to ${aside} to start a new index. Retention is paused until the backup is resolved.`);
	return true;
}

/** Temp file + rename: a reader (or a second writer) sees the old index or the new one, never a half-written file.
 * `commitCheck` receives the rename and runs it at the moment the writer has proved it still owns the lock:
 * the caller passes a function that performs the ownership check and the rename as one step, and a check that
 * throws drops the new index instead of overwriting what the new holder is writing. */
function saveIndex(dir: string, index: SessionIndex, commitCheck?: (rename: () => void) => void): void {
	fs.mkdirSync(dir, { recursive: true });
	const tmp = path.join(dir, `.${INDEX_NAME}.${process.pid}.${randomUUID()}.tmp`);
	fs.writeFileSync(tmp, `${JSON.stringify(index, null, 2)}\n`);
	const rename = (): void => fs.renameSync(tmp, indexFile(dir));
	try {
		if (commitCheck) commitCheck(rename);
		else rename();
	} finally {
		try {
			if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
		} catch {
			/* the rename already moved it */
		}
	}
}

export const LOCK_NAME = `${INDEX_NAME}.lock`;
/** The removal mutex: held only while the lock file is checked and unlinked (microseconds). */
export const BREAK_NAME = `${LOCK_NAME}.break`;
const LOCK_WAIT_MS = 2000;
const LOCK_RETRY_MS = 25;
/** A lock file older than this belongs to a process that died inside the lock: it is removed and retaken. */
const LOCK_STALE_MS = 10_000;
/** How long a removal waits for the removal mutex. */
const BREAK_WAIT_MS = 1000;
/**
 * When a removal mutex is reclaimed on age alone. Only reachable for a mutex this host cannot judge: another
 * host's (hostnames differ) or a file whose content is unreadable. A mutex with a readable owner on this
 * host is reclaimed only when that process is proven dead.
 */
const BREAK_STALE_MS = 10 * 60 * 1000;

/** What the removal mutex file holds: who owns it, so a live owner is never reclaimed. */
interface BreakOwner {
	token: string;
	pid: number;
	hostname: string;
}

/** close/unlink failures are never worth reporting: the file state is what counts. */
function closeQuietly(fd: number): void {
	try {
		fs.closeSync(fd);
	} catch {
		/* already closed */
	}
}

/** Synchronous sleep for the retry loop; the store is called from sync code, so this cannot be async. */
function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * A lock somebody else is creating, holding or deleting. On Windows those last two surface as
 * EPERM/EBUSY/EACCES instead of EEXIST, and they mean the same thing: retry, do not give up.
 */
function lockBusy(e: unknown): boolean {
	const code = e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
	return code === "EEXIST" || code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

/**
 * The seam the lock tests use. `beforeBreak` runs inside the removal mutex, right before the stale token is
 * re-checked; `beforeRelease` in the same place for a release; `beforeCommit`/`afterCommitCheck` run inside
 * the removal mutex the commit holds: `beforeCommit` before the ownership check and `afterCommitCheck`
 * between that check and the index rename, the window a test has to attack. The store passes them only when a
 * test gives createSessionStore `lockHooks`; a production call carries none.
 */
export interface LockHooks {
	beforeBreak?(lock: string): void;
	beforeRelease?(lock: string): void;
	beforeCommit?(lock: string): void;
	afterCommitCheck?(lock: string): void;
	/** The clock the removal mutex's age is judged by; a test can age-inject without touching the filesystem. */
	nowMs?(): number;
}

/** The lock was broken as stale and taken by another writer before this one committed: nothing is written. */
export class LockLostError extends Error {
	constructor() {
		super("the index lock was taken by another writer before the index was committed");
		this.name = "LockLostError";
	}
}

/** What a writer may ask about its own lock while it holds it. */
export interface LockGuard {
	/** True while the lock file still holds this writer's token. */
	owns(): boolean;
	/**
	 * Throws `LockLostError` unless the lock file still holds this writer's token. Called just before the
	 * index write is committed: a writer whose lock was broken as stale must never overwrite the index.
	 */
	assertOwned(): void;
	/**
	 * Commits the index write: the ownership check and the rename happen while holding the removal mutex, so
	 * no stale break can slip in between them. Throws `LockLostError` (and writes nothing) when the lock is
	 * not this writer's or the mutex cannot be taken; `commit` is the only work done under the mutex.
	 */
	commit(commit: () => void): void;
}

/**
 * Runs `fn` holding `<dir>/index.json.lock`, so a read-modify-write of the index cannot drop a writer's
 * entry. `fs.openSync(..., "wx")` is the cross-process reservation: only one caller can create the file,
 * and the random token written into it right after names that owner. Removing the lock file (a stale break
 * and a release alike) happens only while holding the short-lived removal mutex `<lock>.break`, and under
 * it the token is checked and the file unlinked: with every removal serialized and the lock present the
 * whole time, no writer can retake a lock between the check and the removal, so one holder is never
 * deleted by another. A lock is broken only when it is old enough to belong to a process that died inside
 * it *and* it still holds the token that was judged; a missing lock is not stale, the create is simply
 * retried. Committing the index takes the same removal mutex: the writer re-checks that the lock still
 * holds its own token and renames the new index in, under one hold, so an owner that turned stale during a
 * preemption cannot be broken between its check and its rename (its old snapshot would erase the new
 * holder's entry). Both steps throwing `LockLostError` write nothing and return `{ locked: false }`. Returns
 * `{ locked: false }` without running `fn` when the lock could not be taken in time or the file cannot be
 * created; then nothing was written.
 */
export function withIndexLock<T>(dir: string, warn: ((message: string) => void) | undefined, fn: (guard: LockGuard) => T, hooks?: LockHooks): { locked: true; value: T } | { locked: false } {
	const lock = path.join(dir, LOCK_NAME);
	const breakLock = path.join(dir, BREAK_NAME);
	const token = randomUUID();

	/** The token in a lock file, or undefined when that file is not there to read. */
	const tokenOf = (file: string): string | undefined => {
		try {
			return fs.readFileSync(file, "utf8");
		} catch {
			return undefined;
		}
	};

	const readLockToken = (): string | undefined => tokenOf(lock);

	/** Who this process is, written into the removal mutex so a live owner is never reclaimed. */
	const me = { pid: process.pid, hostname: os.hostname() };
	const nowMs = (): number => hooks?.nowMs?.() ?? Date.now();

	/** The removal mutex's owner, or undefined when there is none or it cannot be read. */
	const breakOwner = (): BreakOwner | undefined => {
		const raw = tokenOf(breakLock);
		if (raw === undefined) return undefined;
		try {
			const parsed: unknown = JSON.parse(raw);
			const owner = parsed as BreakOwner | null;
			if (!owner || typeof owner !== "object" || typeof owner.token !== "string" || typeof owner.pid !== "number" || typeof owner.hostname !== "string") return undefined;
			return owner;
		} catch {
			return undefined; // unreadable or not JSON: only age can reclaim it
		}
	};

	/** True when `pid` on this host is provably gone: ESRCH. EPERM means the process exists but is not ours. */
	const processIsDead = (pid: number): boolean => {
		try {
			process.kill(pid, 0);
			return false; // it answered: alive
		} catch (e) {
			const code = e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
			return code === "ESRCH";
		}
	};

	/** Creates the lock file with our token in it: the fd while we hold it, -1 while another holder has
	 * it, -2 when it cannot be created at all (then nothing will be written). */
	const take = (): number => {
		try {
			fs.mkdirSync(dir, { recursive: true });
		} catch (e) {
			warn?.(`could not create ${dir}: ${e instanceof Error ? e.message : String(e)}`);
			return -2;
		}
		let fd: number;
		try {
			fd = fs.openSync(lock, "wx");
		} catch (e) {
			if (lockBusy(e)) return -1; // held (on Windows also while it is being created or deleted)
			warn?.(`could not lock ${lock}: ${e instanceof Error ? e.message : String(e)}`);
			return -2; // unwritable: no write happens
		}
		try {
			fs.writeFileSync(fd, token);
		} catch (e) {
			// We created the file, so it is ours to remove: a lock without a token is indistinguishable from a dead holder's.
			closeQuietly(fd);
			try {
				fs.unlinkSync(lock);
			} catch {
				/* we still hold it: nobody else can have taken it yet */
			}
			warn?.(`could not write ${lock}: ${e instanceof Error ? e.message : String(e)}`);
			return -2;
		}
		return fd;
	};

	/**
	 * Runs `remove` while holding the removal mutex, so every removal of the lock file is serialized and the
	 * lock cannot be released and retaken between the token check inside `remove` and the unlink. False when
	 * the mutex could not be taken in time: then nothing was removed.
	 *
	 * The mutex itself is taken the same way as the lock (exclusive create, then the owner written into it).
	 * It is reclaimed only when its owner is proven dead (same host, ESRCH): age alone never reclaims a mutex
	 * whose owner may still be alive and inside its commit, because deleting that mutex would let a second
	 * writer in and the resumed owner's rename would erase its entry. A mutex from another host, or one whose
	 * content cannot be read, can only be judged by age (BREAK_STALE_MS, ten minutes); that is the residual
	 * window, and it needs a cross-host crash or a corrupt file to happen at all.
	 */
	const underBreakMutex = (remove: () => boolean): boolean => {
		const deadline = Date.now() + BREAK_WAIT_MS;
		for (;;) {
			const owner: BreakOwner = { token: randomUUID(), pid: me.pid, hostname: me.hostname };
			let fd: number | undefined;
			try {
				fd = fs.openSync(breakLock, "wx");
				fs.writeFileSync(fd, JSON.stringify(owner));
			} catch (e) {
				if (fd !== undefined) closeQuietly(fd);
				if (!lockBusy(e)) return false; // unwritable: no removal happens now
				dropAbandonedMutex();
				if (Date.now() >= deadline) return false; // the mutex stays busy: leave the removal for later
				sleepSync(LOCK_RETRY_MS / 5); // this path is a few file operations long, not a whole write
				continue;
			}
			let removed: boolean;
			try {
				removed = remove();
			} finally {
				closeQuietly(fd);
				// Only our own mutex is removed: one an abandoned-mutex removal let in is not ours to delete.
				if (breakOwner()?.token === owner.token) {
					try {
						fs.unlinkSync(breakLock);
					} catch {
						/* already gone */
					}
				}
			}
			return removed;
		}
	};

	/**
	 * Removes a removal mutex only when its owner is proven dead, or (other host / unreadable content) when it
	 * is BREAK_STALE_MS old, and only while it still holds the owner it judged.
	 */
	const dropAbandonedMutex = (): void => {
		let age: number;
		try {
			age = nowMs() - fs.statSync(breakLock).mtimeMs;
		} catch {
			return; // gone already: the next attempt creates it
		}
		const seen = breakOwner();
		// A readable owner on this host is reclaimed only when the process is gone: age is no proof of death.
		const reclaimable = seen !== undefined && seen.hostname === me.hostname ? processIsDead(seen.pid) : age > BREAK_STALE_MS;
		if (!reclaimable) return; // a live remover (or one this host cannot judge yet): wait for it
		const judged = tokenOf(breakLock);
		if (judged === undefined || tokenOf(breakLock) !== judged) return; // released and retaken while judged
		try {
			fs.unlinkSync(breakLock);
		} catch {
			/* another waiter dropped it first */
		}
	};

	/**
	 * Removes the lock file only while it still holds `expected`, inside the removal mutex. True when the
	 * judged lock was removed (a stale holder's, or our own on release). A check that is not confirmed leaves
	 * the file alone: that is a live holder, and its lock is not ours to remove.
	 */
	const removeLockIfToken = (expected: string, beforeRemove?: (lock: string) => void): boolean =>
		underBreakMutex(() => {
			// The hook runs before the token is judged, so whatever holds the file at removal time is what the
			// check sees: a lock swapped in here is never the one removed.
			beforeRemove?.(lock);
			if (readLockToken() !== expected) return false; // released or taken over while it was being judged
			try {
				fs.unlinkSync(lock);
				return true;
			} catch (e) {
				return !lockBusy(e) ? false : (warn?.(`could not remove ${lock}: ${e instanceof Error ? e.message : String(e)}`), false);
			}
		});

	/**
	 * Removes a lock left behind by a process that died inside it, and only that one: the file must be
	 * older than the stale limit and still hold the token read before judging it. A lock that is simply
	 * missing is not stale — the caller retries the create instead.
	 */
	const breakStale = (): void => {
		const seen = readLockToken();
		if (seen === undefined) return; // no lock right now: retrying the create is the whole recovery
		let age: number;
		try {
			age = Date.now() - fs.statSync(lock).mtimeMs;
		} catch {
			return; // gone between the read and the stat: same again, just retry the create
		}
		if (!(age > LOCK_STALE_MS)) return; // a live holder, freshly created
		// The token is checked again under the removal mutex, so a lock released and retaken while it was
		// judged here is not the one removed: that holder keeps the lock, and the entry, it is writing.
		removeLockIfToken(seen, hooks?.beforeBreak);
	};

	/** Closes our fd and removes the lock only while it still holds our own token. */
	const release = (fd: number): void => {
		closeQuietly(fd);
		if (!removeLockIfToken(token, hooks?.beforeRelease)) {
			// The lock is left where it is: a stale break retakes it later, and no other writer can be inside
			// it before that. Reporting it keeps a stuck lock from looking like a clean release.
			if (readLockToken() === token) warn?.(`could not remove ${lock} on release; it is broken as stale later`);
		}
	};

	/** The index write is only committed while this writer still owns the lock. */
	const guard: LockGuard = {
		owns: () => readLockToken() === token,
		assertOwned: () => {
			hooks?.beforeCommit?.(lock);
			if (!guard.owns()) throw new LockLostError();
		},
		commit: (write) => {
			// The check and the rename happen under the removal mutex every stale break and release also takes:
			// an already-stale owner cannot be broken between its check and its rename, which would let its old
			// snapshot erase the entry the new holder just wrote. Only the rename runs under the mutex.
			const committed = underBreakMutex(() => {
				hooks?.beforeCommit?.(lock);
				if (!guard.owns()) return false;
				hooks?.afterCommitCheck?.(lock);
				write();
				return true;
			});
			// A mutex that stayed busy counts as a lost lock: writing without it is the lost update.
			if (!committed) throw new LockLostError();
		},
	};

	let fd = take();
	for (const deadline = Date.now() + LOCK_WAIT_MS; fd === -1 && Date.now() < deadline; ) {
		sleepSync(LOCK_RETRY_MS);
		breakStale();
		fd = take();
	}
	if (fd < 0) {
		if (fd === -1) warn?.(`task session index stayed locked by another writer (${lock}); nothing was written`);
		return { locked: false };
	}
	try {
		// A write that may only land while the lock is ours: the commit asks the guard first.
		return { locked: true, value: fn(guard) };
	} catch (e) {
		if (e instanceof LockLostError) {
			warn?.(`another writer took ${lock} before the index was written; nothing was written`);
			return { locked: false };
		}
		throw e;
	} finally {
		release(fd);
	}
}

/** pi names a session file `<timestamp>_<sessionId>.jsonl` inside its session dir. */
function matchesSessionFile(sessionId: string): (name: string) => boolean {
	return (name) => name.endsWith(`_${sessionId}.jsonl`) || name === `${sessionId}.jsonl`;
}

/** Every session id matchesSessionFile accepts for a `.jsonl` name: the stem, and what follows each underscore (an id may hold one). */
function sessionIdsOf(name: string): string[] {
	const stem = name.slice(0, -".jsonl".length);
	const ids = [stem];
	for (let i = stem.indexOf("_"); i >= 0; i = stem.indexOf("_", i + 1)) ids.push(stem.slice(i + 1));
	return ids;
}

const createdAtOf = (record: TaskSessionRecord | undefined): number => {
	const at = Number(record?.createdAt);
	return Number.isFinite(at) ? at : Number.NaN;
};

const usedAtOf = (record: TaskSessionRecord | undefined): number => {
	const at = Number(record?.usedAt);
	return Number.isFinite(at) ? at : Number.NaN;
};

/** Retention counts from the newest of creation and last use; NaN when neither is usable (counts as old). */
const lastUsedOf = (record: TaskSessionRecord): number => {
	const stamps = [createdAtOf(record), usedAtOf(record)].filter((at) => Number.isFinite(at));
	return stamps.length > 0 ? Math.max(...stamps) : Number.NaN;
};

export function createSessionStore(opts: { dir: string; now?: () => number; warn?: (message: string) => void; lockHooks?: LockHooks }): SessionStore {
	const dir = opts.dir;
	const now = opts.now ?? (() => Date.now());
	const read = (): SessionIndex => loadIndex(dir);
	/** True when index.json really holds `index` now: a caller must never report an entry that is not on disk.
	 * `guard` refuses the commit when this writer lost the lock, which surfaces as `{ locked: false }`. */
	const write = (index: SessionIndex, guard?: LockGuard): boolean => {
		try {
			saveIndex(dir, index, guard && ((rename) => guard.commit(rename)));
			return true;
		} catch (e) {
			if (e instanceof LockLostError) throw e; // the lock, not the disk: the caller reports it as a lost lock
			opts.warn?.(`could not write ${indexFile(dir)}: ${e instanceof Error ? e.message : String(e)}`);
			return false;
		}
	};
	const fileFor = (sessionId: string): string | undefined => {
		const id = String(sessionId ?? "");
		if (!id) return undefined;
		const matches = matchesSessionFile(id);
		try {
			for (const name of fs.readdirSync(dir)) if (matches(name)) return path.join(dir, name);
		} catch {
			/* no dir yet: no session file */
		}
		return undefined;
	};
	/** Read-modify-write under the lock. Never turn an unreadable or partial index into an empty one. */
	const update = (fn: (index: SessionIndex, guard: LockGuard) => boolean) =>
		withIndexLock(dir, opts.warn, (guard) => {
			let index: SessionIndex;
			try {
				index = loadIndex(dir, true);
			} catch (e) {
				if (!(e instanceof CorruptIndexError)) {
					opts.warn?.(`task session index is incomplete or unreadable; nothing was written in ${dir}`);
					return false;
				}
				let recovered = false;
				guard.commit(() => { recovered = quarantineIndex(dir, opts.warn); });
				if (!recovered) return false;
				index = Object.create(null);
			}
			return fn(index, guard);
		}, opts.lockHooks);
	return {
		dir,
		get: (key) => read()[String(key ?? "")],
		put: (key, record) => {
			if (!isRecord(record)) return false;
			const written = update((index, guard) => {
				// A concurrent sweep may have removed it before we acquired the index lock.
				if (!fileFor(record.sessionId)) return false;
				index[String(key ?? "")] = record;
				return write(index, guard);
			});
			return written.locked && written.value;
		},
		remove: (key) => {
			const removed = update((index, guard) => {
				if (!(String(key ?? "") in index)) return false;
				delete index[String(key ?? "")];
				return write(index, guard);
			});
			return removed.locked && removed.value;
		},
		touch: (key, nowMs) => {
			const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
			const touched = update((index, guard) => {
				const k = String(key ?? "");
				const record = index[k];
				if (!record) return false; // unknown key: nothing to mark
				index[k] = { ...record, usedAt: at };
				return write(index, guard);
			});
			return touched.locked && touched.value;
		},
		keys: () => Object.keys(read()),
		recentKeys: (n = 5) =>
			Object.entries(read())
				.sort((a, b) => createdAtOf(b[1]) - createdAtOf(a[1]))
				.slice(0, Math.max(0, n))
				.map(([key]) => key),
		fileFor,
		prune: (nowMs) => {
			const at = nowMs ?? now();
			const result = { entries: 0, files: 0 };
			if (!Number.isFinite(at)) return result;
			const expiredFile = (file: string): boolean => {
				try {
					const st = fs.lstatSync(file);
					return st.isFile() && at - st.mtimeMs > RETENTION_MS;
				} catch (e) {
					// Unknown metadata is not evidence that a conversation can be deleted.
					return (e as NodeJS.ErrnoException).code === "ENOENT";
				}
			};
			withIndexLock(dir, opts.warn, (guard) => {
				// Plan the destructive part after proving ownership. Keep both locks until after unlink:
				// another store must not add/touch a reference between the committed index and file deletion.
				guard.commit(() => {
					let index: SessionIndex;
					let names: string[];
					try {
						index = loadIndex(dir, true);
						names = fs.readdirSync(dir);
					} catch (e) {
						if (e instanceof CorruptIndexError) quarantineIndex(dir, opts.warn);
						else opts.warn?.(`could not read the session index or directory; skipped retention cleanup in ${dir}`);
						return;
					}
					// A later lead may already have written a new valid index. Old files are still not
					// proven unused while a quarantined index could hold their only references.
					if (names.some((name) => name.startsWith(CORRUPT_INDEX_PREFIX))) {
						opts.warn?.(`task session retention is paused while a quarantined index remains in ${dir}`);
						return;
					}
					names = names.filter((name) => name.endsWith(".jsonl"));
					const filesOf = new Map<string, string[]>();
					for (const name of names) for (const id of sessionIdsOf(name)) filesOf.set(id, [...(filesOf.get(id) ?? []), name]);
					const kept: SessionIndex = Object.create(null);
					let dropped = 0;
					for (const [key, record] of Object.entries(index)) {
						const lastUsed = lastUsedOf(record);
						if ((!Number.isFinite(lastUsed) || at - lastUsed > RETENTION_MS)
							&& !filesOf.get(record.sessionId)?.some((name) => !expiredFile(path.join(dir, name)))) {
							dropped++;
						} else {
							kept[key] = record;
						}
					}
					// Already inside guard.commit. If the rename fails, delete no file.
					if (dropped && !write(kept)) return;
					result.entries = dropped;
					const live = new Set(Object.values(kept).flatMap((r) => filesOf.get(r.sessionId) ?? []));
					for (const name of names) {
						if (live.has(name)) continue;
						const p = path.join(dir, name);
						// A child writes its JSONL outside the index lock, so re-check age at unlink.
						if (!expiredFile(p)) continue;
						try {
							fs.unlinkSync(p);
							result.files++;
						} catch {
							/* gone already, unreadable or in use; leave it for a later sweep */
						}
					}
				});
			}, opts.lockHooks);
			return result;
		},
	};
}
