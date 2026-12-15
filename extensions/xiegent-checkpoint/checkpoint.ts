/**
 * Xiegent checkpoint: keeps the original bytes of the files the edit/write tools are about to change,
 * so `/rewind` puts them back. Files only; the conversation is not rewound, and nothing a bash
 * command changed is tracked or restored.
 *
 * A store (`~/.pi/agent/xiegent-checkpoints/<session>/`) holds turns.jsonl {turn,time,prompt},
 * backups.jsonl {turn,path,existed,size,skipped?,backupFailed?}, after.jsonl {path,afterSha256} and
 * `<turn>/<sha256(path)>` with the bytes a path had before that turn's first edit of it. Each line is
 * one `appendFileSync`, and bytes are copied only while `<turn>/<key>` is absent, so the lead and its
 * children share a store: the first observation of a path in a turn defines its restore boundary.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Session store dir and current turn (lead sets, child inherits); size cap; age cap; prompt in turns.jsonl. */
export const STORE_ENV = "XIEGENT_CHECKPOINT_STORE";
export const TURN_ENV = "XIEGENT_CHECKPOINT_TURN";
export const MAX_BYTES = 5 * 1024 * 1024;
export const KEEP_DAYS = 7;
const PROMPT_MAX = 60;

export interface TurnRecord {
	turn: number;
	time: string;
	prompt: string;
}
export interface BackupRecord {
	turn: number;
	path: string;
	existed: boolean;
	size: number;
	skipped?: boolean;
	backupFailed?: boolean;
}
/** What `/rewind` would put back, plus the paths it refuses to touch and why. */
export interface RestorePlan {
	restore: { path: string; turn: number; existed: boolean; expectedSha256: string }[];
	skipped: { path: string; reason: string }[];
}
/** What the approved restore actually wrote, deleted, skipped, or failed on. */
export interface RestoreResult {
	restored: string[];
	deleted: string[];
	skipped: RestorePlan["skipped"];
	failed: { path: string; error: string }[];
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** Root holding one store per session, a name for a session without an id, and a path's backup name. */
export const checkpointRoot = (home: string = os.homedir()): string => path.join(home, ".pi", "agent", "xiegent-checkpoints");
export const newStoreName = (): string => randomUUID();
export const pathKey = (abs: string): string => sha256(abs);

/** The absolute path a tool call names, resolved the way the edit/write tools do: `@` prefix, `~/`, cwd. */
export function resolveToolPath(raw: string, cwd: string): string | undefined {
	let s = String(raw ?? "").trim();
	if (s.startsWith("@")) s = s.slice(1);
	if (s === "") return undefined;
	if (s === "~") return os.homedir();
	if (s.startsWith("~/") || s.startsWith("~\\")) return path.resolve(os.homedir(), s.slice(2));
	return path.resolve(cwd, s);
}

/** sha256 of a file's bytes, or undefined when it cannot be read. */
export function fileSha(file: string): string | undefined {
	try {
		return sha256(fs.readFileSync(file));
	} catch {
		return undefined;
	}
}

const appendLine = (file: string, value: unknown, prefix = ""): void => fs.appendFileSync(file, `${prefix}${JSON.stringify(value)}\n`);

/** Only the lead numbers turns. Normally a single 4 KiB page holds many PROMPT_MAX-sized records.
 * Look farther only for damaged tails, never into backups. Don't guess a turn if recovery is ambiguous. */
function turnTail(file: string): { turn: number; prefix: string } {
	let fd: number;
	try {
		fd = fs.openSync(file, "r");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return { turn: 0, prefix: "" };
		throw e;
	}
	try {
		const size = fs.fstatSync(fd).size;
		let end = size;
		let prefix = "";
		let partial = Buffer.alloc(0);
		while (end > 0 && size - end < 65_536) {
			const page = Buffer.allocUnsafe(Math.min(4096, end));
			const start = end - page.length;
			if (fs.readSync(fd, page, 0, page.length, start) !== page.length) throw new Error("short checkpoint read");
			if (end === size && page.at(-1) !== 10) prefix = "\n"; // isolate even an unterminated torn append
			const bytes = partial.length ? Buffer.concat([page, partial]) : page;
			const first = start === 0 ? 0 : bytes.indexOf(10) + 1;
			if (start === 0 || first > 0) {
				const lines = bytes.toString("utf8", first).split("\n");
				for (let i = lines.length - 1; i >= 0; i--) {
					if (!lines[i].trim()) continue;
					try {
						const turn = JSON.parse(lines[i])?.turn;
						if (Number.isSafeInteger(turn) && turn > 0) return { turn, prefix };
					} catch {
						// Skip torn lines as in readJsonl.
					}
				}
			}
			partial = first ? bytes.subarray(0, first - 1) : bytes;
			end = start;
		}
		if (end > 0) throw new Error("no valid turn in checkpoint tail");
		return { turn: 0, prefix };
	} finally {
		fs.closeSync(fd);
	}
}

/** Reads a JSONL file, dropping unreadable or half-written lines. */
export function readJsonl<T>(file: string): T[] {
	try {
		return fs
			.readFileSync(file, "utf8")
			.split("\n")
			.flatMap((line) => {
				try {
					return line.trim() === "" ? [] : [JSON.parse(line) as T];
				} catch {
					return []; // a torn append: ignore that line only
				}
			});
	} catch {
		return [];
	}
}

/** Turns recorded so far, oldest first, each with how many distinct paths it backed up. */
export function listTurns(store: string): (TurnRecord & { changed: number })[] {
	const paths = new Map<number, { seen: Set<string>; changed: number }>();
	for (const b of readJsonl<BackupRecord>(path.join(store, "backups.jsonl"))) {
		const turn = paths.get(b.turn) ?? { seen: new Set<string>(), changed: 0 };
		if (turn.seen.has(b.path)) continue;
		turn.seen.add(b.path);
		if (!b.skipped) turn.changed++;
		paths.set(b.turn, turn);
	}
	return readJsonl<TurnRecord>(path.join(store, "turns.jsonl")).map((t) => ({ ...t, changed: paths.get(t.turn)?.changed ?? 0 }));
}

/** Numbers the next user turn, records it, and returns its number. */
export function recordTurn(store: string, prompt: string): number {
	const file = path.join(store, "turns.jsonl");
	const tail = turnTail(file);
	const turn = tail.turn + 1;
	if (!Number.isSafeInteger(turn)) throw new Error("checkpoint turn overflow");
	appendLine(file, { turn, time: new Date().toISOString(), prompt: prompt.slice(0, PROMPT_MAX) }, tail.prefix);
	return turn;
}

/** stat follows links. A dangling link still has a directory entry that rewind must not unlink. */
function missingEntry(file: string): boolean {
	try {
		fs.lstatSync(file);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "ENOENT";
	}
}

/**
 * Copies `file`'s current bytes into `turn`'s directory unless that turn already holds them. Returns
 * what was recorded, or undefined when nothing was (already backed up, or not a regular file).
 */
export function backupFile(store: string, turn: number, file: string): BackupRecord | undefined {
	const dir = path.join(store, String(turn));
	const copy = path.join(dir, pathKey(file));
	if (fs.existsSync(copy)) return undefined;
	let record: BackupRecord;
	let stat: fs.Stats | undefined;
	try {
		stat = fs.statSync(file);
		if (!stat.isFile()) return undefined;
		if (stat.size > MAX_BYTES) record = { turn, path: file, existed: true, size: stat.size, skipped: true };
		else {
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(copy, fs.readFileSync(file));
			record = { turn, path: file, existed: true, size: stat.size };
		}
	} catch (error) {
		// Only a missing source at the initial stat authorizes deleting a newly created file.
		// Even ENOENT after stat (a failed read or missing backup directory) is not evidence of absence.
		record = !stat && (error as NodeJS.ErrnoException)?.code === "ENOENT" && missingEntry(file)
			? { turn, path: file, existed: false, size: 0 }
			: { turn, path: file, existed: true, size: stat?.size ?? 0, skipped: true, backupFailed: true };
	}
	appendLine(path.join(store, "backups.jsonl"), record); // the tool handler warns on a store error
	return record;
}

/** Remembers what the path holds after a successful edit/write. */
export function recordAfter(store: string, file: string): void {
	const afterSha256 = fileSha(file);
	if (afterSha256 !== undefined) appendLine(path.join(store, "after.jsonl"), { path: file, afterSha256 });
}

/** What `/rewind <fromTurn>` would restore: per path, the earliest backup at or after that turn. A path
 * whose current bytes differ from the last content a tool recorded is skipped, since something outside
 * the tools (a bash command, another editor) changed it since. */
export function planRestore(store: string, fromTurn: number): RestorePlan {
	const earliest = new Map<string, BackupRecord>();
	for (const b of readJsonl<BackupRecord>(path.join(store, "backups.jsonl"))) {
		// The first observation wins, even when unavailable. Retrying after an edit
		// would otherwise silently substitute an intermediate version for the original.
		if (b.turn < fromTurn) continue;
		const seen = earliest.get(b.path);
		if (!seen || b.turn < seen.turn) earliest.set(b.path, b);
	}
	const after = new Map(readJsonl<{ path: string; afterSha256: string }>(path.join(store, "after.jsonl")).map((r) => [r.path, r.afterSha256]));
	const plan: RestorePlan = { restore: [], skipped: [] };
	for (const [file, b] of [...earliest].sort(([a], [c]) => a.localeCompare(c))) {
		const expected = after.get(file);
		if (b.skipped) plan.skipped.push({ path: file, reason: b.backupFailed ? "backup failed" : "larger than 5MB" });
		else if (expected === undefined) plan.skipped.push({ path: file, reason: "the tool's result was never recorded" });
		else if (fileSha(file) !== expected) plan.skipped.push({ path: file, reason: "changed outside tools since" });
		else plan.restore.push({ path: file, turn: b.turn, existed: b.existed, expectedSha256: expected });
	}
	return plan;
}

/** Puts approved paths back only if their current bytes still match the approved plan. */
export function applyRestore(store: string, plan: RestorePlan): RestoreResult {
	const result: RestoreResult = { restored: [], deleted: [], skipped: [], failed: [] };
	for (const entry of plan.restore) {
		try {
			const original = entry.existed ? fs.readFileSync(path.join(store, String(entry.turn), pathKey(entry.path))) : undefined;
			// Approval may take time. Recheck the pinned bytes after reading the backup, just before
			// changing this path. The check and mutation are separate filesystem operations, not atomic.
			const current = fileSha(entry.path);
			if (current === undefined || current !== entry.expectedSha256) {
				const reason = current === undefined ? "could not verify current contents" : "changed after the restore was planned";
				result.skipped.push({ path: entry.path, reason });
				continue;
			}
			if (original !== undefined) {
				fs.writeFileSync(entry.path, original);
				result.restored.push(entry.path);
			} else {
				fs.unlinkSync(entry.path);
				result.deleted.push(entry.path);
			}
		} catch (e) {
			result.failed.push({ path: entry.path, error: String((e as Error)?.message ?? e) });
		}
	}
	return result;
}

/** A journal append updates the file, not its containing directory. Unknown activity is not stale. */
function checkpointActivity(dir: string, directoryMtime: number): number | undefined {
	let latest = directoryMtime;
	for (const name of ["turns.jsonl", "backups.jsonl", "after.jsonl"]) {
		try {
			const journal = fs.lstatSync(path.join(dir, name));
			if (!journal.isFile() || !Number.isFinite(journal.mtimeMs)) return undefined;
			latest = Math.max(latest, journal.mtimeMs);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
		}
	}
	return latest;
}

/** Deletes the stores untouched for `days`; returns how many went. */
export function cleanupStores(root: string, now: number = Date.now(), days: number = KEEP_DAYS): number {
	const cutoff = now - days * 86_400_000;
	if (!Number.isFinite(cutoff) || days < 0) return 0;
	let names: string[] = [];
	try {
		names = fs.readdirSync(root);
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of names) {
		const dir = path.join(root, name);
		try {
			const initial = fs.lstatSync(dir);
			if (!initial.isDirectory() || !(initial.mtimeMs <= cutoff)) continue;
			const last = checkpointActivity(dir, initial.mtimeMs);
			if (last === undefined || last > cutoff) continue;
			// A writer may have re-used the store or appended during the first scan. Recheck
			// before removal; neither the directory nor journal check is a writer lock.
			const current = fs.lstatSync(dir);
			if (!current.isDirectory() || current.dev !== initial.dev || current.ino !== initial.ino
				|| !(current.mtimeMs <= cutoff)) continue;
			const rechecked = checkpointActivity(dir, current.mtimeMs);
			if (rechecked === undefined || rechecked > cutoff) continue;
			fs.rmSync(dir, { recursive: true, force: true });
			removed++;
		} catch {
			// Leave what cannot be read or removed alone.
		}
	}
	return removed;
}
