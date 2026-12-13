/**
 * The personal role table file of /mapping: read it, and replace it atomically after a conflict check.
 * Only `<agent dir>/role-model-table.json` is ever touched: a regular file, or the symlink the installer makes to the owner's
 * `~/.xiegent/memory/overlay/config/role-model-table.json` (the link itself is never replaced; its trusted target is). No path comes
 * from the user. Failures return an error kind only, never a path or file text.
 *
 * A save uses 2-space JSON. Refuse duplicate keys and numbers that cannot round-trip before the parsed value becomes the snapshot.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ROLE_TABLE_FILE = "role-model-table.json";
const STALE_LOCK_MS = 30_000;

interface LockOwner {
	token: string;
	pid: number;
	hostname: string;
}

interface InspectedLock {
	raw: string;
	ino: number;
	mtimeMs: number;
	owner: LockOwner | undefined;
	reclaimable: boolean;
}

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

const errorCode = (e: unknown): string | undefined => {
	const code = (e as { code?: unknown } | null)?.code;
	return typeof code === "string" ? code : undefined;
};

const isBusyCode = (e: unknown): boolean => {
	const code = errorCode(e);
	return code === "EEXIST" || code === "EBUSY";
};

function closeQuietly(fd: number): void {
	try {
		fs.closeSync(fd);
	} catch {
		/* already closed */
	}
}

function readRaw(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

function parseOwner(raw: string | undefined): LockOwner | undefined {
	if (!raw) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed)) return undefined;
		if (typeof parsed.token !== "string" || parsed.token.length === 0) return undefined;
		if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return undefined;
		if (typeof parsed.hostname !== "string") return undefined;
		return { token: parsed.token, pid: parsed.pid, hostname: parsed.hostname };
	} catch {
		return undefined;
	}
}

function processIsDead(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (e) {
		return errorCode(e) === "ESRCH";
	}
}

function inspectLockFile(file: string, hostname: string): InspectedLock | "missing" | "unusable" {
	let st: fs.Stats;
	try {
		st = fs.lstatSync(file);
	} catch (e) {
		return errorCode(e) === "ENOENT" ? "missing" : "unusable";
	}
	if (!st.isFile()) return "unusable";
	const raw = readRaw(file);
	if (raw === undefined) return "missing";
	const owner = parseOwner(raw);
	const age = Date.now() - st.mtimeMs;
	const reclaimable = owner !== undefined && owner.hostname === hostname ? processIsDead(owner.pid) : age > STALE_LOCK_MS;
	return { raw, ino: st.ino, mtimeMs: st.mtimeMs, owner, reclaimable };
}

function createOwnedFile(file: string, owner: LockOwner): boolean {
	let fd: number;
	try {
		fd = fs.openSync(file, "wx", 0o600);
	} catch (e) {
		if (isBusyCode(e)) return false;
		throw e;
	}
	try {
		fs.writeFileSync(fd, JSON.stringify(owner));
	} catch (e) {
		closeQuietly(fd);
		try {
			fs.unlinkSync(file);
		} catch {
			/* ignore */
		}
		throw e;
	}
	closeQuietly(fd);
	return true;
}

function sameLock(a: InspectedLock, b: InspectedLock): boolean {
	return a.raw === b.raw && a.ino === b.ino && a.mtimeMs === b.mtimeMs;
}

/** On valid JSON, count object members and compare exact decimal values outside strings.
 * Parsing drops duplicate keys and can round a number before the ordinary save verification sees it. */
function jsonSignature(text: string): string {
	const tokens = text.replace(/"(?:[^"\\]|\\.)*"/g, "").match(/:|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g) ?? [];
	return tokens.map((token) => {
		if (token === ":") return token;
		const [mantissa, exponent] = token.split(/[eE]/);
		const [whole, fraction = ""] = mantissa.replace(/^-/, "").split(".");
		const digits = (whole + fraction).replace(/^0+/, "");
		if (!digits) return token.startsWith("-") ? "-0" : "0";
		const significant = digits.replace(/0+$/, "");
		return (token.startsWith("-") ? "-" : "") + significant + "e" + (Number(exponent ?? 0) - fraction.length + digits.length - significant.length);
	}).sort().join(" ");
}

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
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(real));
		st = fs.statSync(real);
	} catch {
		return { ok: false, error: "unsafe-target" };
	}
	let json: unknown;
	try {
		json = JSON.parse(text);
		if (jsonSignature(text) !== jsonSignature(JSON.stringify(json))) return { ok: false, error: "bad-shape" };
	} catch {
		return { ok: false, error: "bad-json" };
	}
	if (!isRecord(json) || (Object.prototype.hasOwnProperty.call(json, "roles") && !isRecord(json.roles))) return { ok: false, error: "bad-shape" };
	if (Object.prototype.hasOwnProperty.call(json, "version") && json.version !== 1) return { ok: false, error: "unknown-version" };
	return { ok: true, snap: { kind, real, dir, home: homeDir, json, sha: digest(text), ino: st.ino, mode: st.mode & 0o777 } };
}

/**
 * Replaces the personal file with `edit(its parsed content)` when it is still exactly what `base` saw. The check, the exclusive temp
 * file in the same directory, the reparse (`verify(new content, old content)`) and the rename all run under `<file>.lock` whose
 * owner payload (`token`, `pid`, `hostname`) prevents live lock theft. Reclaim, commit (`ownsLock` + `renameSync`) and lock release
 * are serialized by `<file>.lock.reclaim` (dead or expired reclaimers are recovered while live ones are protected), and cleanup errors
 * never mask a committed save or skip lock release. Everything is synchronous, so saves of one process cannot interleave either.
 */
export function savePersonal(
	base: PersonalSnapshot,
	edit: (json: Record<string, unknown>) => Record<string, unknown>,
	verify: (parsed: Record<string, unknown>, original: Record<string, unknown>) => boolean,
): { ok: true } | { ok: false; error: StoreError } {
	const dir = path.dirname(base.real);
	const lock = `${base.real}.lock`;
	const reclaim = `${lock}.reclaim`;
	const hostname = os.hostname();
	const newOwner = (): LockOwner => ({ token: crypto.randomUUID(), pid: process.pid, hostname });

	const dropAbandonedReclaim = (): boolean => {
		const seen = inspectLockFile(reclaim, hostname);
		if (seen === "missing") return true;
		if (seen === "unusable" || !seen.reclaimable) return false;
		const again = inspectLockFile(reclaim, hostname);
		if (again === "missing") return true;
		if (again === "unusable" || !again.reclaimable || !sameLock(seen, again)) return false;
		try {
			fs.unlinkSync(reclaim);
			return true;
		} catch (e) {
			return errorCode(e) === "ENOENT";
		}
	};

	const underReclaimMutex = <T>(fn: () => T): { entered: true; value: T } | { entered: false } => {
		const owner = newOwner();
		let got = createOwnedFile(reclaim, owner);
		if (!got && dropAbandonedReclaim()) got = createOwnedFile(reclaim, owner);
		if (!got) return { entered: false };
		try {
			return { entered: true, value: fn() };
		} finally {
			if (parseOwner(readRaw(reclaim))?.token === owner.token) {
				try {
					fs.unlinkSync(reclaim);
				} catch {
					/* ignore */
				}
			}
		}
	};

	const lockOwner = newOwner();
	const ownsLock = (): boolean => parseOwner(readRaw(lock))?.token === lockOwner.token;
	const acquire = (): boolean => createOwnedFile(lock, lockOwner);
	try {
		if (!acquire()) {
			const seen = inspectLockFile(lock, hostname);
			if (seen === "unusable") return { ok: false, error: "write-failed" };
			if (seen !== "missing") {
				if (!seen.reclaimable) return { ok: false, error: "busy" };
				const reclaimed = underReclaimMutex(() => {
					const cur = inspectLockFile(lock, hostname);
					if (cur === "missing") return;
					if (cur === "unusable" || !cur.reclaimable || !sameLock(seen, cur)) return;
					try {
						fs.unlinkSync(lock);
					} catch (e) {
						if (errorCode(e) !== "ENOENT") throw e;
					}
				});
				if (!reclaimed.entered) return { ok: false, error: "busy" };
			}
			if (!acquire()) return { ok: false, error: "busy" };
		}
	} catch {
		return { ok: false, error: "write-failed" };
	}
	let temp: string | undefined;
	let committed = false;
	let released = false;
	try {
		const cur = readPersonal(base.dir, base.home);
		if (!cur.ok) return cur;
		const unchanged = (snap: PersonalSnapshot): boolean =>
			snap.kind === base.kind && snap.real === base.real && snap.sha === base.sha && snap.ino === base.ino && snap.mode === base.mode;
		if (!unchanged(cur.snap)) return { ok: false, error: "conflict" };
		const text = `${JSON.stringify(edit(structuredClone(cur.snap.json)), null, 2)}\n`;
		const candidate = path.join(dir, `${ROLE_TABLE_FILE}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
		const fd = fs.openSync(candidate, "wx", cur.snap.mode);
		temp = candidate;
		try {
			fs.writeSync(fd, text);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		const parsed: unknown = JSON.parse(fs.readFileSync(temp, "utf8"));
		if (!isRecord(parsed) || !verify(parsed, cur.snap.json)) return { ok: false, error: "verify-failed" };
		const commitRes = underReclaimMutex<"ok" | "lost">(() => {
			// An external editor or a link change need not take our lock. Never overwrite a newer target.
			const latest = readPersonal(base.dir, base.home);
			if (!latest.ok || !unchanged(latest.snap) || !ownsLock()) return "lost";
			fs.renameSync(temp!, cur.snap.real);
			temp = undefined;
			committed = true;
			try {
				fs.unlinkSync(lock);
			} catch {
				/* cleanup failure must never mask a committed save */
			}
			released = true;
			return "ok";
		});
		if (!commitRes.entered) return { ok: false, error: "busy" };
		if (commitRes.value === "lost") return { ok: false, error: "conflict" };
		return { ok: true };
	} catch {
		return committed ? { ok: true } : { ok: false, error: "write-failed" };
	} finally {
		if (temp) {
			try {
				fs.rmSync(temp, { force: true });
			} catch {
				/* cleanup failure must never mask the result or skip lock release */
			}
		}
		if (!released) {
			try {
				underReclaimMutex(() => {
					if (!ownsLock()) return;
					try {
						fs.unlinkSync(lock);
					} catch {
						/* cleanup failure must never mask the result */
					}
				});
			} catch {
				/* cleanup failure must never mask the result */
			}
		}
	}
}
