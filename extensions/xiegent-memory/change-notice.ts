/**
 * What the background memory jobs changed, made visible (xiegent-pi #61; agy issue #129 is the same feature in Xiegent-Agy).
 *
 * The Reflection (reflect.ts) and the tidy (tidy.ts) write rules lines and notes into the long-term memory without the user asking,
 * and what they write is injected into every later session. Each commit of theirs leaves ONE record next to the run logs
 * (`memory-changes.json`: when, which job, which commit, how many notes and rules lines), and the next turn of any pi session
 * (before_agent_start, never an Orca worker) gives the model one line, once per change, so it can tell the user:
 *
 *   [xiegent-memory] memory (tidy): 1 archived (git show abc1234 in the memory repo)
 *
 * The same wording as agy (`tests/memory-change-notice.test.mjs` pins it with the cases that agy's tests use). The `/memory`
 * command shows the same record as `last change: ...`.
 *
 * The line carries numbers and a commit id only, never a note or a rule text, so it cannot carry an injection. A record is
 * trusted only in its exact shape (integers, a hex commit id, a known kind); anything else shows nothing. A change the user
 * made through the memory tool itself is not recorded (the user saw that write).
 *
 * Reading is the hot path (every turn): one small file read, no lock, and a write only when a change is waiting. Everything is
 * best-effort and never throws: a missing, corrupt or locked record simply yields no notice.
 *
 * Recording runs in the lead's process after a background commit, so its git calls (HEAD before the batch, the commit summary)
 * are asynchronous: on a loaded Windows machine each git call took 0.1 to 1.6 s, and run synchronously they froze the TUI for
 * 0.3 to 2.9 s per record (xiegent-pi #74). Only the short file lock, the record read and the rename stay synchronous.
 *
 * No pi imports: tests import this module directly.
 */
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { killCheckTree, type KillTreeOptions } from "../shared/kill-tree.ts";
import { maskMemory } from "./screen.ts";
import { parseRules, type BatchResult, type RulesDoc } from "./store.ts";

export const CHANGE_FILE = "memory-changes.json";
export const KINDS: ReadonlySet<string> = new Set(["reflection", "tidy", "reflection and tidy"]);
/** A line (the model notice, the status line) is cut to this many characters after it is masked. */
export const LINE_MAX = 300;
const LOCK_WAIT_MS = 1000;
const LOCK_STALE_MS = 10_000;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_STDOUT_BYTES = 1024 * 1024;
const SHUTDOWN_FLUSH_TIMEOUT_MS = 2000;
const HEX_COMMIT = /^[0-9a-f]{7,64}$/;

export interface Counts {
	notes: number;
	changed: number;
	archived: number;
	rules: number;
}

export interface ChangeRecord extends Counts {
	seq: number;
	shown: number;
	kind: string;
	commit: string;
	commits: number;
	at: number;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
export const num = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0);
const shownOf = (c: { shown?: unknown } | undefined): number => (typeof c?.shown === "number" && Number.isInteger(c.shown) ? c.shown : 0);

/** True for a record in its exact shape: an integer `seq`, a hex commit id of 7..64 characters, a known kind. */
export function validChange(c: unknown): c is ChangeRecord {
	if (!c || typeof c !== "object") return false;
	const r = c as Record<string, unknown>;
	return typeof r.seq === "number" && Number.isInteger(r.seq) && typeof r.commit === "string" && HEX_COMMIT.test(r.commit) && typeof r.kind === "string" && KINDS.has(r.kind);
}

/** C0 controls, DEL, C1 controls, and the Unicode line and paragraph separators (written as code points: a raw separator would end a regex literal). */
const LINE_BREAKERS = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`, "g");

/** The line is masked as a whole text first, then control characters go and it is cut: a secret cannot straddle the cut. */
export function finishLine(text: string): string {
	return maskMemory(String(text)).replace(LINE_BREAKERS, " ").slice(0, LINE_MAX);
}

function counts(c: Partial<Record<keyof Counts | "commits", unknown>>): Counts & { commits: number } {
	return { notes: num(c.notes), changed: num(c.changed), archived: num(c.archived), rules: num(c.rules), commits: num(c.commits) };
}

/** `memory (tidy): +2 notes, 1 archived, rules changed: 1 (git show abc1234 in the memory repo)` for one record (several unshown commits say `git log -N`). */
export function noticeText(change: ChangeRecord): string {
	const n = counts(change);
	const parts: string[] = [];
	if (n.notes > 0) parts.push(`+${plural(n.notes, "note", "notes")}`);
	if (n.changed > 0) parts.push(`${plural(n.changed, "note", "notes")} changed`);
	if (n.archived > 0) parts.push(`${n.archived} archived`);
	if (n.rules > 0) parts.push(`rules changed: ${n.rules}`);
	const what = parts.length > 0 ? parts.join(", ") : "changed";
	const where = n.commits > 1 ? `git log -${n.commits} in the memory repo` : `git show ${String(change.commit).slice(0, 7)} in the memory repo`;
	return `memory (${change.kind}): ${what} (${where})`;
}

// ---------------------------------------------------------------- the record file (a lock, an atomic write)

function sleepMs(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs `fn` while holding `<file>.lock` (created exclusively; a lock older than LOCK_STALE_MS is a dead holder's). Undefined when the lock could not be had in time. */
function withLock<T>(file: string, fn: () => T): T | undefined {
	const lock = `${file}.lock`;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			fs.closeSync(fs.openSync(lock, "wx", 0o600));
			break;
		} catch {
			try {
				if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
			} catch {
				/* the holder released it meanwhile */
			}
			if (Date.now() >= deadline) return undefined;
			sleepMs(20);
		}
	}
	try {
		return fn();
	} finally {
		try {
			fs.rmSync(lock, { force: true });
		} catch {
			/* a stale lock is reclaimed by the next caller */
		}
	}
}

function readRecord(file: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

function writeRecord(file: string, record: ChangeRecord): void {
	const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
		fs.renameSync(tmp, file);
	} finally {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* best-effort tmp cleanup */
		}
	}
}

/**
 * The one line for a change that has not been shown yet, marking it shown (under the lock: once per change, over all sessions of
 * all pi processes); else undefined. This runs before EVERY turn: the usual answer (nothing new) is one read, no lock, no write.
 */
export function takeMemoryNotice(file: string): string | undefined {
	try {
		const peek = readRecord(file);
		if (!validChange(peek) || !(peek.seq > shownOf(peek))) return undefined;
		return withLock(file, () => {
			const cur = readRecord(file);
			if (!validChange(cur) || !(cur.seq > shownOf(cur))) return undefined;
			writeRecord(file, { ...cur, shown: cur.seq });
			return finishLine(`[xiegent-memory] ${noticeText(cur)}`);
		});
	} catch {
		return undefined;
	}
}

/** The last recorded change as one status line (what, when), or undefined (also when the record is corrupt). */
export function lastChangeLine(file: string, now = Date.now()): string | undefined {
	const c = readRecord(file);
	if (!validChange(c)) return undefined;
	const s = Math.max(0, Math.round((now - (typeof c.at === "number" && Number.isFinite(c.at) ? c.at : now)) / 1000));
	const ago = s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
	return finishLine(`last change: ${noticeText(c)}, ${ago}`);
}

// ---------------------------------------------------------------- what one commit did

// core.quotepath=false: a Korean project folder name is a path in `projects/<name>-<sha8>/`; git would print it quoted with octal escapes.
// Asynchronous (xiegent-pi #74): the event loop keeps running while git does. Same options as the synchronous call it replaced:
// stdin ignored (closed), stderr ignored (discarded by the OS so large stderr never hits maxBuffer), a timeout that kills git and rejects.
/** Test seams, passed as arguments (never read from the environment): the git timeout, and the command that stands for git. */
export interface GitRun {
	timeoutMs?: number;
	/** The program and its first arguments, run in place of `git` (a test passes a slow fake to hit the timeout). */
	git?: readonly [string, ...string[]];
	/** Which platform's kill to use, and the program that stands for taskkill. */
	killTree?: KillTreeOptions;
}
const gitOut = (home: string, args: string[], { timeoutMs = GIT_TIMEOUT_MS, git = ["git"], killTree, signal }: GitRun & { signal?: AbortSignal } = {}): Promise<string> =>
	new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(Object.assign(new Error("git aborted"), { code: "ABORT_ERR", killed: true }));
			return;
		}
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
			reject(new RangeError(`invalid timeoutMs: ${timeoutMs}`));
			return;
		}
		const [bin, ...pre] = git;
		if (typeof bin !== "string" || bin.length === 0) {
			reject(new TypeError("invalid git command"));
			return;
		}
		let settled = false;
		let killReason: (Error & { code?: string; killed?: boolean }) | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let killFallbackTimer: ReturnType<typeof setTimeout> | undefined;
		const chunks: Buffer[] = [];
		let totalBytes = 0;

		const cleanup = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
			if (killFallbackTimer !== undefined) {
				clearTimeout(killFallbackTimer);
				killFallbackTimer = undefined;
			}
			signal?.removeEventListener("abort", onAbort);
		};
		const fail = (err: Error & { code?: number | string | null; signal?: NodeJS.Signals | null; killed?: boolean }) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};
		const killNow = (reason: Error & { code?: string; killed?: boolean }) => {
			if (settled || killReason) return;
			killReason = reason;
			if ((killTree?.platform ?? process.platform) === "win32") {
				// child.kill() would end git alone and orphan what it started, which taskkill /T can then no longer find.
				void killCheckTree(child, killTree);
			} else {
				try {
					child.kill();
				} catch {
					/* already exited */
				}
			}
			child.stdout?.destroy();
			killFallbackTimer = setTimeout(() => fail(reason), 200);
			killFallbackTimer.unref?.();
		};
		const onAbort = () => {
			killNow(Object.assign(new Error("git aborted"), { code: "ABORT_ERR", killed: true }));
		};

		const child = spawn(bin, [...pre, "-C", home, "-c", "core.quotepath=false", ...args], {
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
		});
		// A failed spawn can return no pipe and emit the actual error on the next tick.
		child.on("error", (err) => fail(err));
		if (signal) signal.addEventListener("abort", onAbort, { once: true });
		if (timeoutMs > 0) {
			timer = setTimeout(() => {
				killNow(Object.assign(new Error(`git timed out after ${timeoutMs} ms`), { code: "ETIMEDOUT", killed: true }));
			}, timeoutMs);
		}

		child.stdout?.on("data", (chunk: Buffer) => {
			if (killReason) return;
			totalBytes += chunk.length;
			if (totalBytes > GIT_MAX_STDOUT_BYTES) {
				killNow(Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }));
				return;
			}
			chunks.push(chunk);
		});
		child.stdout?.on("error", () => {
			/* stream destroyed on kill/abort */
		});
		child.on("exit", () => {
			if (killReason) fail(killReason);
		});
		child.on("close", (code, sig) => {
			if (settled) return;
			if (killReason) {
				fail(killReason);
				return;
			}
			if (code !== 0 || sig !== null) {
				fail(Object.assign(new Error(`git exited with code ${code ?? sig}`), { code, signal: sig, killed: false }));
				return;
			}
			if (!child.stdout) {
				fail(new Error("git stdout pipe unavailable"));
				return;
			}
			settled = true;
			cleanup();
			resolve(Buffer.concat(chunks, totalBytes).toString("utf8"));
		});
	});

/** The full HEAD commit of the memory repo, or "" when there is none or git fails (the asynchronous twin of store.ts headCommit, for recordBatch). */
export async function readHead(home: string): Promise<string> {
	try {
		return (await gitOut(home, ["rev-parse", "HEAD"])).trim();
	} catch {
		return "";
	}
}

/** The counts of items per `section + item` (a rule that is written twice counts twice; a rule moved to another section is a change). */
function itemCounts(doc: RulesDoc): Map<string, number> {
	const out = new Map<string, number>();
	for (const section of ["all", "coding", "review"] as const) for (const item of doc[section]) out.set(`${section}\u0000${item}`, (out.get(`${section}\u0000${item}`) ?? 0) + 1);
	return out;
}

/** How many more of each key `a` has than `b`, summed. */
function surplus(a: Map<string, number>, b: Map<string, number>): number {
	let n = 0;
	for (const [key, count] of a) n += Math.max(0, count - (b.get(key) ?? 0));
	return n;
}

/**
 * What one commit of the memory repo did: notes added, notes changed, notes archived (moved into notes/archive), and rules lines
 * changed (per rules file the larger of items added and items removed, so a replaced line counts once). Rejects on a git error
 * (recordMemoryChange catches it); a commit id that is not hex gives all zeros and runs no git. `run` holds the test seams.
 */
export async function summarizeCommit(home: string, commit: unknown, run: GitRun = {}): Promise<Counts> {
	const out: Counts = { notes: 0, changed: 0, archived: 0, rules: 0 };
	if (typeof commit !== "string" || !HEX_COMMIT.test(commit)) return out;
	const ac = new AbortController();
	const git = (args: string[]): Promise<string> => gitOut(home, args, { ...run, signal: ac.signal });
	try {
		const [nameStatus, names] = await Promise.all([
			git(["diff-tree", "--root", "-r", "-M", "--no-commit-id", "--name-status", commit]),
			git(["diff-tree", "--root", "-r", "--no-commit-id", "--name-only", commit]),
		]);
		const archivedNames = new Set<string>();
		const deleted: string[] = [];
		for (const line of nameStatus.split("\n")) {
			const [status = "", ...paths] = line.split("\t");
			const file = paths.at(-1) ?? "";
			if (/(^|\/)notes\/archive\/[^/]+$/.test(file)) {
				if (status[0] === "R" || status === "A") {
					out.archived += 1;
					archivedNames.add(file.split("/").at(-1) ?? "");
				}
			} else if (/(^|\/)notes\/[^/]+$/.test(file)) {
				if (status === "A") out.notes += 1;
				else if (status === "D") deleted.push(file.split("/").at(-1) ?? "");
				else if (status !== "") out.changed += 1;
			}
		}
		// A note that was edited and archived in the same commit may show as a delete plus an add (git's rename match is by similarity): one archive, not also a change.
		out.changed += deleted.filter((name) => !archivedNames.has(name)).length;
		const isGitMissingExit = (err: unknown): boolean => {
			if (!err || typeof err !== "object") return false;
			const e = err as { killed?: unknown; signal?: unknown; code?: unknown };
			return !e.killed && e.signal == null && typeof e.code === "number" && e.code !== 0;
		};
		const items = async (ref: string, file: string): Promise<Map<string, number>> => {
			try {
				return itemCounts(parseRules(await git(["show", `${ref}:${file}`])));
			} catch (err) {
				if (isGitMissingExit(err)) return new Map();
				throw err;
			}
		};
		const rulesFiles = names.split("\n").filter((file) => /(^|\/)rules\.md$/.test(file));
		const changes = await Promise.all(
			rulesFiles.map(async (file) => {
				const [before, after] = await Promise.all([items(`${commit}^`, file), items(commit, file)]);
				return Math.max(surplus(after, before), surplus(before, after));
			}),
		);
		for (const n of changes) out.rules += n;
		return out;
	} finally {
		ac.abort();
	}
}

/** Shared across /reload and separate jiti module instances so recordings for the same file never split into two queues. */
export const RECORD_QUEUE_KEY = Symbol.for("xiegent.memory.recordQueue.v1");

function getRecordQueue(): Map<string, Promise<void>> {
	const g = globalThis as Record<symbol, unknown>;
	let q = g[RECORD_QUEUE_KEY] as Map<string, Promise<void>> | undefined;
	if (!(q instanceof Map)) {
		q = new Map<string, Promise<void>>();
		g[RECORD_QUEUE_KEY] = q;
	}
	return q;
}

function queueKey(file: string): string {
	const resolved = path.resolve(file);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Leaves the record of one commit of a background job. A change that has not been shown yet is not overwritten: the new one is
 * added to it (counts summed, `commits` raised), so two jobs in a row are both announced. A corrupt record is replaced. Never rejects.
 * The summary's git runs asynchronously and at once; the record itself is written under the file lock (synchronous: a lock, a read,
 * a rename), after every earlier recording of this process to the same file. `timeoutMs` and `git` are the test seams of GitRun.
 */
export function recordMemoryChange(
	file: string,
	home: string,
	{ kind, commit, now = Date.now(), timeoutMs, git }: { kind: "reflection" | "tidy"; commit: string; now?: number } & GitRun,
): Promise<void> {
	try {
		if (typeof commit !== "string" || !HEX_COMMIT.test(commit)) return Promise.resolve();
		const summary = summarizeCommit(home, commit, { timeoutMs, git });
		summary.catch(() => undefined); // a git failure is handled in its turn below, not reported as unhandled meanwhile
		const recordQueue = getRecordQueue();
		const key = queueKey(file);
		const done = (recordQueue.get(key) ?? Promise.resolve()).then(async () => {
			try {
				const s = await summary;
				withLock(file, () => {
					const cur = readRecord(file);
					const prev = validChange(cur) ? cur : undefined;
					let next: ChangeRecord;
					if (prev !== undefined && prev.seq > shownOf(prev)) {
						next = {
							seq: prev.seq + 1,
							shown: shownOf(prev),
							kind: prev.kind === kind ? kind : "reflection and tidy",
							commit,
							commits: Math.max(1, num(prev.commits)) + 1,
							at: now,
							notes: num(prev.notes) + s.notes,
							changed: num(prev.changed) + s.changed,
							archived: num(prev.archived) + s.archived,
							rules: num(prev.rules) + s.rules,
						};
					} else {
						const lastSeq = prev !== undefined ? prev.seq : cur && typeof cur === "object" && Number.isInteger((cur as { seq?: unknown }).seq) ? (cur as { seq: number }).seq : 0;
						const seq = lastSeq + 1;
						next = { seq, shown: prev === undefined ? seq - 1 : shownOf(prev), kind, commit, commits: 1, at: now, ...s };
					}
					writeRecord(file, next);
				});
			} catch {
				/* the change is in the memory repo whether or not the notice could be recorded */
			}
		});
		recordQueue.set(key, done);
		void done.then(() => {
			if (recordQueue.get(key) === done) recordQueue.delete(key);
		});
		return done;
	} catch {
		return Promise.resolve();
	}
}

/**
 * Waits for any in-flight `recordMemoryChange` calls queued for `file` (or all files when omitted),
 * bounded by `timeoutMs` so shutdown cannot hang. Never rejects.
 */
export async function flushMemoryChanges(file?: string, timeoutMs = SHUTDOWN_FLUSH_TIMEOUT_MS): Promise<void> {
	try {
		const q = getRecordQueue();
		const pending = file !== undefined ? [q.get(queueKey(file))].filter((p): p is Promise<void> => p !== undefined) : [...q.values()];
		if (pending.length === 0) return;
		const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
		if (waitMs === 0) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.allSettled(pending),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, waitMs);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	} catch {
		/* shutdown wait is best-effort */
	}
}

/**
 * Runs a batch writer (the Reflection's or the tidy's applyBatch call) and, when the batch made a commit (files written and
 * `res.committed === true`, falling back to `res.commit !== before` for callers that omit `committed`), records the change.
 * The writer's result and its errors pass through untouched; recording never fails a committed write.
 */
export async function recordBatch(
	kind: "reflection" | "tidy",
	file: string,
	home: string,
	headOf: (home: string) => string | undefined | Promise<string | undefined>,
	run: () => Promise<BatchResult>,
): Promise<BatchResult> {
	let before: string | undefined;
	try {
		before = await headOf(home);
	} catch {
		before = undefined;
	}
	const res = await run();
	try {
		const didCommit = res.committed !== undefined ? res.committed : res.commit !== before;
		if (res.files.length > 0 && didCommit) await recordMemoryChange(file, home, { kind, commit: res.commit });
	} catch {
		/* never fails the write */
	}
	return res;
}
