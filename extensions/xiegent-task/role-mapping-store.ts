/**
 * The personal role table file of /mapping: read it, and replace it atomically after a conflict check.
 * Only `<agent dir>/role-model-table.json` is ever touched: a regular file, or the symlink the installer makes to the owner's
 * `~/.xiegent/memory/overlay/config/role-model-table.json` (the link itself is never replaced; its trusted target is). No path comes
 * from the user. Failures return an error kind only, never a path or file text.
 *
 * shortcut: duplicate keys, number formatting and indentation of a hand-edited file are not detected or kept (the file is written as
 * 2-space JSON of its parsed value); the reparse check keeps every parsed value. Upgrade if a token-level round trip is needed.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const ROLE_TABLE_FILE = "role-model-table.json";
const STALE_LOCK_MS = 30_000;

export type StoreError = "busy" | "conflict" | "unsafe-target" | "bad-json" | "bad-shape" | "unknown-version" | "write-failed" | "verify-failed";
export interface PersonalSnapshot {
	kind: "absent" | "file" | "link";
	/** The file that is read and replaced (the link's trusted target for a link). */
	real: string;
	/** Where it was read from, so the save re-reads the same place under the lock. */
	dir: string;
	home: string;
	json: Record<string, unknown>;
	sha: string;
	ino: number;
	mode: number;
}

const isRecord = (o: unknown): o is Record<string, unknown> => typeof o === "object" && o !== null && !Array.isArray(o);
const digest = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

/** The personal file in `dir` as it is now, or why it must not be written. */
export function readPersonal(dir: string, homeDir: string): { ok: true; snap: PersonalSnapshot } | { ok: false; error: StoreError } {
	const file = path.join(dir, ROLE_TABLE_FILE);
	let kind: PersonalSnapshot["kind"];
	let real = file;
	let lst: fs.Stats;
	try {
		lst = fs.lstatSync(file);
	} catch (e) {
		if ((e as { code?: unknown } | null)?.code !== "ENOENT") return { ok: false, error: "unsafe-target" };
		return { ok: true, snap: { kind: "absent", real: file, dir, home: homeDir, json: {}, sha: "absent", ino: 0, mode: 0o600 } };
	}
	try {
		const st = lst;
		if (st.isSymbolicLink()) {
			const trusted = path.join(homeDir, ".xiegent", "memory", "overlay", "config", ROLE_TABLE_FILE);
			real = fs.realpathSync(file);
			if (real !== fs.realpathSync(trusted) || !fs.lstatSync(trusted).isFile() || !fs.lstatSync(real).isFile()) return { ok: false, error: "unsafe-target" };
			kind = "link";
		} else if (st.isFile()) kind = "file";
		else return { ok: false, error: "unsafe-target" };
	} catch {
		return { ok: false, error: "unsafe-target" };
	}
	let text: string;
	let st: fs.Stats;
	try {
		text = fs.readFileSync(real, "utf8");
		st = fs.statSync(real);
	} catch {
		return { ok: false, error: "unsafe-target" };
	}
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return { ok: false, error: "bad-json" };
	}
	if (!isRecord(json) || (Object.prototype.hasOwnProperty.call(json, "roles") && !isRecord(json.roles))) return { ok: false, error: "bad-shape" };
	if (Object.prototype.hasOwnProperty.call(json, "version") && json.version !== 1) return { ok: false, error: "unknown-version" };
	return { ok: true, snap: { kind, real, dir, home: homeDir, json, sha: digest(text), ino: st.ino, mode: st.mode & 0o777 } };
}

/**
 * Replaces the personal file with `edit(its parsed content)` when it is still exactly what `base` saw. The check, the exclusive temp
 * file in the same directory, the reparse (`verify(new content, old content)`) and the rename all run inside one exclusive lock file
 * (`<file>.lock`; a lock older than 30 s is stale). Everything is synchronous, so saves of one process cannot interleave either.
 */
export function savePersonal(
	base: PersonalSnapshot,
	edit: (json: Record<string, unknown>) => Record<string, unknown>,
	verify: (parsed: Record<string, unknown>, original: Record<string, unknown>) => boolean,
): { ok: true } | { ok: false; error: StoreError } {
	const dir = path.dirname(base.real);
	const lock = `${base.real}.lock`;
	const acquire = (): boolean => {
		try {
			fs.closeSync(fs.openSync(lock, "wx", 0o600));
			return true;
		} catch (e) {
			if ((e as { code?: unknown } | null)?.code !== "EEXIST") throw e;
			return false;
		}
	};
	try {
		if (!acquire()) {
			if (Date.now() - fs.statSync(lock).mtimeMs <= STALE_LOCK_MS) return { ok: false, error: "busy" };
			const reclaim = `${lock}.reclaim`;
			let gotReclaim = false;
			try {
				fs.closeSync(fs.openSync(reclaim, "wx", 0o600));
				gotReclaim = true;
			} catch (e) {
				if ((e as { code?: unknown } | null)?.code === "EEXIST") return { ok: false, error: "busy" };
				throw e;
			}
			try {
				let stillStale = false;
				try {
					stillStale = Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS;
				} catch (e) {
					if ((e as { code?: unknown } | null)?.code !== "ENOENT") throw e;
				}
				if (stillStale) {
					try {
						fs.unlinkSync(lock);
					} catch (e) {
						if ((e as { code?: unknown } | null)?.code !== "ENOENT") throw e;
					}
				}
			} finally {
				if (gotReclaim) fs.rmSync(reclaim, { force: true });
			}
			if (!acquire()) return { ok: false, error: "busy" };
		}
	} catch {
		return { ok: false, error: "write-failed" };
	}
	let temp: string | undefined;
	try {
		const cur = readPersonal(base.dir, base.home);
		if (!cur.ok) return cur;
		if (cur.snap.kind !== base.kind || cur.snap.real !== base.real || cur.snap.sha !== base.sha || cur.snap.ino !== base.ino) return { ok: false, error: "conflict" };
		const text = `${JSON.stringify(edit(structuredClone(cur.snap.json)), null, 2)}\n`;
		temp = path.join(dir, `${ROLE_TABLE_FILE}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
		const fd = fs.openSync(temp, "wx", cur.snap.mode);
		try {
			fs.writeSync(fd, text);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		const parsed: unknown = JSON.parse(fs.readFileSync(temp, "utf8"));
		if (!isRecord(parsed) || !verify(parsed, cur.snap.json)) return { ok: false, error: "verify-failed" };
		fs.renameSync(temp, cur.snap.real);
		temp = undefined;
		return { ok: true };
	} catch {
		return { ok: false, error: "write-failed" };
	} finally {
		if (temp) fs.rmSync(temp, { force: true });
		fs.rmSync(lock, { force: true });
	}
}
