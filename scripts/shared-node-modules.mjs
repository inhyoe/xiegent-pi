#!/usr/bin/env node
// Shared node_modules cache (#155, docs/specs/2026-12-14-shared-node-modules-design.md R1-R4):
//   node shared-node-modules.mjs link <worktree> [--replace-legacy]   exit 0 linked | 10 no usable entry | 11 not applicable or no lock | 12 error or protected item
//   node shared-node-modules.mjs populate <worktree> <hash>           exit 0 entry ready | 10 another install holds it | 11 not applicable | 12 failure
// Node standard library only. Run with the home directory as cwd. Only the fixed Windows publication can
// opt into protected reads (R6). No CLI deployment can start npm. Tests inject capabilities through
// runSharedNodeModules(mode, worktree, hash, deps); the CLI exposes no test arguments or environment switches.
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const OK = 0;
export const NOT_READY = 10;
export const NOT_APPLICABLE = 11;
export const FAILED = 12;
const HASH = /^[0-9a-f]{64}$/;
const STALE_LOCK_MS = 5 * 60_000;
const win = process.platform === "win32";
const MANIFESTS = ["package.json", "package-lock.json"];
const WINDOWS_ROOT = String.raw`C:\Program Files\Xiegent\SharedDeps`;
const WINDOWS_NODE = String.raw`C:\Program Files\nodejs\node.exe`;
const WINDOWS_GIT = String.raw`C:\Program Files\Git\cmd\git.exe`;
const systemEnv = { SystemRoot: "C:\\Windows", PATH: "C:\\Windows\\System32" };
// The manifests of the one reviewed Windows publication under WINDOWS_ROOT: main 447eb9b, approved full CRLF checkout
// (disk bytes, never normalized). They are not meant to follow this repository's current files: after a dependency
// update a Windows link gives 10 and the ordinary lookup is used until a new publication is reviewed and pinned here.
const WINDOWS_JSON = "483b342aa0e817d3991be5b85f38a35ef91ac906a8245b9d374c73154a4a14dc";
const WINDOWS_LOCK = "8088647eae44eabc71abbd7ae39bdb61c3293b6c966acd6b8c87d51b089c895f";

export const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const toCrlf = (lf) => Buffer.from(lf.toString("latin1").replace(/\n/g, "\r\n"), "latin1");
const norm = (p) => (win ? path.resolve(p).toLowerCase() : path.resolve(p));
const same = (a, b) => norm(a) === norm(b);
const lstat = (p) => {
	try {
		return fs.lstatSync(p);
	} catch (e) {
		if (e?.code === "ENOENT") return null;
		throw e;
	}
};
const realDir = (p) => {
	const st = lstat(p);
	return !!st && st.isDirectory() && !st.isSymbolicLink();
};
const physicalDir = (p) => realDir(p) && same(fs.realpathSync.native(p), p);
const sameId = (a, b) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;
const validPid = (pid) => Number.isSafeInteger(pid) && pid > 0;
const validStart = (id) => typeof id === "string" && id.trim().length > 0;
/** Removes a link itself, never its target: a non-recursive rmdir for a Windows junction, unlink for a symlink. */
const unlinkLink = (p) => {
	const st = lstat(p);
	if (!st?.isSymbolicLink()) return;
	if (win) fs.rmdirSync(p);
	else fs.unlinkSync(p);
};
/** The link at `p` when its own text names `target` (a junction may carry an NT `\\?\` or `\??\` prefix); read before any realpath. */
const linkTo = (p, target) => {
	const st = lstat(p);
	return st?.isSymbolicLink() && same(fs.readlinkSync(p).replace(/^\\(?:\\\?|\?\?)\\/, ""), target) ? st : undefined;
};
/** Removes the link at `p` only while it is still `mine` with the same text; a substituted or raced-in object stays. */
const dropOwn = (p, mine, target) => {
	try {
		if (sameId(linkTo(p, target), mine)) unlinkLink(p);
	} catch {
		/* left in place: not provably ours */
	}
};

/** The approved byte pairs from the trusted baseline: the LF blobs, plus their full CRLF form when the policy allows it. */
export function approvedPairs(baseline, policy) {
	const json = baseline?.packageJson;
	const lock = baseline?.packageLock;
	if (!Buffer.isBuffer(json) || !Buffer.isBuffer(lock) || typeof policy?.crlf !== "boolean") return [];
	if (json.includes(0x0d) || lock.includes(0x0d)) return [];
	const pairs = [[json, lock]];
	if (policy.crlf) pairs.push([toCrlf(json), toCrlf(lock)]);
	return pairs;
}

/** Both manifests as regular files: [json, lock], undefined when the lock is missing; throws on a link or read failure. */
function readManifests(dir) {
	const out = [];
	for (const name of MANIFESTS) {
		const file = path.join(dir, name);
		const st = lstat(file);
		if (!st && name === "package-lock.json") return undefined;
		if (!st || !st.isFile()) throw new Error(`${name} is not a regular file`);
		out.push(fs.readFileSync(file));
	}
	return out;
}

const matchingPair = (pair, deps) => approvedPairs(deps.baseline?.(), deps.policy).find(([j, l]) => j.equals(pair[0]) && l.equals(pair[1]));

function defaultGit(cwd, args, protectedHome) {
	try {
		const env = protectedHome ? { ...systemEnv, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL", GIT_TERMINAL_PROMPT: "0" } : undefined;
		const stdout = execFileSync(protectedHome ? WINDOWS_GIT : "git", ["-C", cwd, ...args], {
			cwd: protectedHome ?? os.homedir(), env, timeout: protectedHome ? 15_000 : undefined, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
		});
		return { code: 0, stdout: stdout.toString() };
	} catch {
		return { code: 1, stdout: "" };
	}
}

function commonDir(git, dir) {
	const r = git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	if (r.code !== 0 || !r.stdout.trim()) return undefined;
	try {
		return fs.realpathSync.native(r.stdout.trim());
	} catch {
		return undefined;
	}
}

/** Worktree paths of the target's repository in `git worktree list --porcelain -z` order. */
function worktrees(git, dir) {
	const r = git(dir, ["worktree", "list", "--porcelain", "-z"]);
	if (r.code !== 0) return [];
	return r.stdout.split("\0").filter((f) => f.startsWith("worktree ")).map((f) => f.slice("worktree ".length));
}

/** True when the cache entry for `hash` passes R1 for the approved `pair`: real directories, matching bytes, trusted publication. */
function entryValid(root, hash, pair, deps) {
	try {
		const entry = path.join(root, hash);
		const nm = path.join(entry, "node_modules");
		if (!rootTrusted(root, deps) || ![entry, nm].every(realDir)) return false;
		if (!same(fs.realpathSync.native(nm), nm)) return false;
		const kept = readManifests(entry);
		if (!kept || !kept[0].equals(pair[0]) || !kept[1].equals(pair[1]) || sha256(kept[1]) !== hash) return false;
		return deps.protection?.verifyEntry?.(entry) === true;
	} catch {
		return false;
	}
}

/** The shared root and its parent are real directories reached through no link, and the platform confirms the root's protection. */
function rootTrusted(root, deps) {
	try {
		return realDir(path.dirname(root)) && realDir(root) && same(fs.realpathSync.native(root), root) && deps.protection?.verifyRoot?.(root) === true;
	} catch {
		return false;
	}
}

/** The shared root, the target's lock hash and its approved pair; `code` set when the run ends here. */
function prepare(worktree, deps) {
	const home = deps.home ?? os.homedir();
	const git = deps.git ?? defaultGit;
	const checkout = path.join(home, "xiegent-pi");
	const live = commonDir(git, checkout);
	const target = commonDir(git, worktree);
	if (!live || !target || !same(live, target)) return { code: NOT_APPLICABLE };
	const physical = fs.realpathSync.native(worktree);
	if (!realDir(worktree) || same(physical, fs.realpathSync.native(checkout)) ||
		!worktrees(git, checkout).some((p) => same(p, physical))) return { code: NOT_APPLICABLE };
	if (!lstat(path.join(worktree, "package-lock.json"))) return { code: NOT_APPLICABLE };
	let pair;
	try {
		pair = readManifests(worktree);
	} catch {
		return { code: FAILED };
	}
	if (!pair) return { code: NOT_APPLICABLE };
	let realHome;
	try {
		realHome = fs.realpathSync.native(home);
	} catch {
		return { code: FAILED };
	}
	const legacy = path.join(realHome, ".xiegent-worktrees", ".node_modules");
	const root = deps.publication ?? legacy;
	const stores = [legacy, root];
	if (deps.publication && lstat(legacy)) stores.push(fs.realpathSync.native(legacy));
	const inStore = (p) => stores.some((store) => same(p, store) || norm(p).startsWith(norm(store) + path.sep));
	if (inStore(physical) || inStore(worktree)) return { code: NOT_APPLICABLE };
	const id = lstat(worktree);
	const current = () => {
		if (!sameId(id, lstat(worktree)) || !same(fs.realpathSync.native(worktree), physical)) return false;
		const files = readManifests(worktree);
		return !!files && files.every((bytes, i) => bytes.equals(pair[i]));
	};
	return { home, git, pair, current, hash: sha256(pair[1]), root, inStore };
}

/** The real node_modules of another worktree of the same repository with the same lock bytes, when `target` is a link to one. */
function legacySource(git, worktree, real, lock) {
	const owner = path.dirname(real);
	if (path.basename(real) !== "node_modules" || same(owner, worktree)) return false;
	if (!worktrees(git, worktree).some((w) => same(w, owner))) return false;
	try {
		const own = path.join(owner, "node_modules");
		const peer = commonDir(git, owner);
		const target = commonDir(git, worktree);
		const file = path.join(owner, "package-lock.json");
		return !!peer && !!target && same(peer, target) && physicalDir(own) && lstat(file)?.isFile() && fs.readFileSync(file).equals(lock);
	} catch {
		return false;
	}
}

/** R4 requires an actual package read, not just a successful listing of node_modules. */
function readablePackage(nm) {
	for (const name of fs.readdirSync(nm)) {
		const dir = path.join(nm, name);
		if (name.startsWith(".") || !realDir(dir)) continue;
		const packages = name.startsWith("@") ? fs.readdirSync(dir).map((child) => path.join(dir, child)) : [dir];
		for (const pkg of packages) {
			if (!realDir(pkg)) continue;
			for (const file of ["package.json", "index.js"]) {
				const p = path.join(pkg, file);
				if (lstat(p)?.isFile()) return fs.readFileSync(p).length > 0;
			}
		}
	}
	return false;
}

/** R4 step 3: swap the link `dest` (seen as `seen`) for a link to `nm` through next/prev names, restoring it on any failure. */
function swapLink(dest, nm, seen, deps) {
	const ops = { symlink: fs.symlinkSync, rename: fs.renameSync, ...deps.fsOps };
	const token = crypto.randomUUID();
	const next = `${dest}.next-${token}`;
	const prev = `${dest}.prev-${token}`;
	if (lstat(next) || lstat(prev)) return FAILED;
	let mine;
	/** Compare the link text as well as identity: the verified destination might have disappeared during the swap. */
	const dropMine = (p) => dropOwn(p, mine, nm);
	try {
		ops.symlink(nm, next, win ? "junction" : "dir");
		mine = linkTo(next, nm);
		if (!mine || !same(fs.realpathSync.native(next), nm)) throw new Error("next link mismatch");
		if (!readablePackage(next) || !seen.current()) throw new Error("next link validation failed");
	} catch {
		dropMine(next);
		return FAILED;
	}
	const now = lstat(dest);
	let target;
	try {
		target = fs.realpathSync.native(dest);
	} catch {
		target = undefined;
	}
	if (!now?.isSymbolicLink() || now.ino !== seen.st.ino || now.dev !== seen.st.dev || !target || !same(target, seen.real) || lstat(prev)) {
		dropMine(next);
		return FAILED;
	}
	try {
		ops.rename(dest, prev);
	} catch {
		dropMine(next);
		return FAILED;
	}
	try {
		if (lstat(dest) || !sameId(lstat(prev), seen.st) || !sameId(lstat(next), mine)) throw new Error("link changed during swap");
		ops.rename(next, dest);
		if (!sameId(lstat(dest), mine) || !same(fs.realpathSync.native(dest), nm) || !readablePackage(dest)) throw new Error("linked to the wrong place");
	} catch {
		dropMine(next);
		dropMine(dest);
		// shortcut: lstat-then-rename leaves a tiny window in which a third party could still take `dest`; a later
		// re-scan (R4 step 3) finds the original at its backup name. Upgrade to an atomic no-replace rename when Node has one.
		try {
			if (!lstat(dest) && sameId(lstat(prev), seen.st)) fs.renameSync(prev, dest);
		} catch {
			/* the original stays at its backup name */
		}
		return FAILED;
	}
	const back = lstat(prev);
	if (back?.isSymbolicLink() && back.ino === seen.st.ino && back.dev === seen.st.dev) unlinkLink(prev);
	return OK;
}

function link(worktree, replaceLegacy, deps, out) {
	const ctx = prepare(worktree, deps);
	if (ctx.code !== undefined) return ctx.code;
	out.hash = ctx.hash;
	const nm = path.join(ctx.root, ctx.hash, "node_modules");
	const dest = path.join(worktree, "node_modules");
	let st;
	try {
		st = lstat(dest);
	} catch {
		return FAILED;
	}
	const pair = deps.publication
		? ctx.hash === deps.approved.lock && sha256(ctx.pair[0]) === deps.approved.json && ctx.pair
		: matchingPair(ctx.pair, deps);
	const valid = !!pair && entryValid(ctx.root, ctx.hash, pair, deps) && ctx.current();
	if (!st) {
		if (!valid) return NOT_READY;
		let mine;
		try {
			(deps.fsOps?.symlink ?? fs.symlinkSync)(nm, dest, win ? "junction" : "dir");
			mine = linkTo(dest, nm);
			if (mine && same(fs.realpathSync.native(dest), nm)) return OK;
		} catch {
			/* removed below while still ours */
		}
		dropOwn(dest, mine, nm);
		return FAILED;
	}
	if (!st.isSymbolicLink()) return FAILED;
	let real;
	try {
		real = fs.realpathSync.native(dest);
	} catch {
		return FAILED;
	}
	if (valid && same(real, fs.realpathSync.native(nm))) return OK;
	if (!replaceLegacy || !legacySource(ctx.git, worktree, real, ctx.pair[1])) return FAILED;
	if (!valid) return NOT_READY;
	if (ctx.inStore(real)) return FAILED;
	return swapLink(dest, nm, { st, real, current: ctx.current }, deps);
}

const ownerName = (pid, token) => `owner-${pid}-${token}`;
const writeOwner = (file, data) => fs.writeFileSync(file, JSON.stringify(data));

/** True only when the process is known dead: not alive, or its PID now belongs to a process with another start identity. */
function dead(deps, pid, startId) {
	try {
		const alive = deps.pidAlive?.(pid);
		if (alive === false) return true;
		const now = alive === true ? deps.startId?.(pid) : undefined;
		return validStart(now) && now !== startId;
	} catch {
		return false;
	}
}

/** Reclaims `lockDir` only when it is empty or its single owner is known dead for 5+ minutes (and so is a running installer). */
function reclaim(lockDir, deps) {
	let names;
	try {
		if (!realDir(lockDir) || !same(fs.realpathSync.native(lockDir), lockDir)) return false;
		names = fs.readdirSync(lockDir);
	} catch {
		return false;
	}
	try {
		if (names.length === 0) {
			fs.rmdirSync(lockDir);
			return true;
		}
		if (names.length !== 1 || !/^owner-[1-9]\d*-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(names[0])) return false;
		const file = path.join(lockDir, names[0]);
		const id = lstat(file);
		if (!id?.isFile()) return false;
		const bytes = fs.readFileSync(file);
		const o = JSON.parse(bytes.toString("utf8"));
		const identity = (x) => validPid(x?.pid) && validStart(x.startId);
		if (!identity(o) || !names[0].startsWith(`owner-${o.pid}-`) || !Number.isSafeInteger(o.acquiredAtMs) || o.acquiredAtMs <= 0) return false;
		if (!(o.phase === "prepared" && o.installer === null) && !(o.phase === "running" && identity(o.installer))) return false;
		const now = (deps.now ?? Date.now)();
		if (!Number.isSafeInteger(now) || now - o.acquiredAtMs < STALE_LOCK_MS || !dead(deps, o.pid, o.startId)) return false;
		if (o.phase === "running" && !dead(deps, o.installer.pid, o.installer.startId)) return false;
		if (!physicalDir(lockDir) || !sameId(id, lstat(file)) || !fs.readFileSync(file).equals(bytes)) return false;
		fs.unlinkSync(file);
		fs.rmdirSync(lockDir);
		return true;
	} catch {
		return false;
	}
}

// Only the trusted adapter's synchronous pre-spawn failure proves there is no child.
// Other throws, missing exit notifications and rejected exits leave ownership intact.
class InstallerNotStarted extends Error {}

async function populate(worktree, hash, deps) {
	if (typeof hash !== "string" || !HASH.test(hash)) return FAILED;
	const ctx = prepare(worktree, deps);
	if (ctx.code !== undefined) return ctx.code;
	if (ctx.hash !== hash) return FAILED;
	const pair = matchingPair(ctx.pair, deps);
	const pid = deps.pid ?? process.pid;
	const startId = deps.startId?.(pid);
	if (!pair || !validPid(pid) || !validStart(startId) || !deps.protection?.verifyRoot || !deps.protection.verifyEntry || !deps.protection.protect || !deps.installer?.launch || deps.network?.isolated !== true || !ctx.current()) return FAILED;
	const { root } = ctx;
	try {
		if (!physicalDir(path.dirname(root))) return FAILED;
		if (!lstat(root)) {
			try { fs.mkdirSync(root); } catch (e) { if (e.code !== "EEXIST") throw e; }
		}
		if (!rootTrusted(root, deps)) return FAILED;
	} catch {
		return FAILED;
	}
	// An existing entry is reused only when valid; an invalid one is never reinstalled or overwritten.
	const existing = () => {
		try {
			return lstat(path.join(root, hash)) ? (entryValid(root, hash, pair, deps) ? OK : FAILED) : undefined;
		} catch {
			return FAILED;
		}
	};
	const found = existing();
	if (found !== undefined) return found;
	const token = crypto.randomUUID();
	const lockDir = path.join(root, `${hash}.lock`);
	const tmpLock = path.join(root, `${hash}.lock.tmp-${pid}-${token}`);
	let owner = { pid, startId, acquiredAtMs: (deps.now ?? Date.now)(), phase: "prepared", installer: null };
	if (!Number.isSafeInteger(owner.acquiredAtMs) || owner.acquiredAtMs <= 0 || !physicalDir(root)) return FAILED;
	const tmpOwner = path.join(tmpLock, ownerName(pid, token));
	let ownerId;
	try {
		fs.mkdirSync(tmpLock);
		if (!physicalDir(tmpLock)) return FAILED;
		fs.writeFileSync(tmpOwner, JSON.stringify(owner), { flag: "wx" });
		ownerId = lstat(tmpOwner);
	} catch {
		return FAILED;
	}
	const ownerFile = path.join(lockDir, ownerName(pid, token));
	let held = false;
	for (let tries = 0; tries < 2 && !held; tries++) {
		try {
			if (lstat(lockDir)) throw Object.assign(new Error("held"), { code: "EEXIST" });
			fs.renameSync(tmpLock, lockDir);
			held = true;
		} catch {
			if (tries === 0 && reclaim(lockDir, deps)) continue;
			break;
		}
	}
	if (!held) {
		if (physicalDir(tmpLock) && sameId(ownerId, lstat(tmpOwner))) {
			fs.unlinkSync(tmpOwner);
			fs.rmdirSync(tmpLock);
		}
		return NOT_READY;
	}
	const owns = () => physicalDir(lockDir) && sameId(ownerId, lstat(ownerFile)) && fs.readFileSync(ownerFile, "utf8") === JSON.stringify(owner);
	const advance = (phase, installer = null) => {
		if (!owns()) throw new Error("lost ownership");
		owner = { ...owner, phase, installer };
		writeOwner(ownerFile, owner);
	};
	const release = () => {
		if (!owns()) return;
		fs.unlinkSync(ownerFile);
		try {
			fs.rmdirSync(lockDir);
		} catch {
			/* another owner file appeared: never removed here */
		}
	};
	let run;
	let keepLock = false;
	try {
		const ready = existing();
		if (ready !== undefined) return ready;
		const staging = path.join(root, `${hash}.tmp-${pid}-${token}`);
		if (!rootTrusted(root, deps) || !owns()) return FAILED;
		fs.mkdirSync(staging);
		const stagingId = lstat(staging);
		const inPlace = () => physicalDir(staging) && sameId(stagingId, lstat(staging)) && owns();
		if (!inPlace()) return FAILED;
		fs.writeFileSync(path.join(staging, "package.json"), pair[0], { flag: "wx" });
		fs.writeFileSync(path.join(staging, "package-lock.json"), pair[1], { flag: "wx" });
		const staged = readManifests(staging);
		const again = readManifests(worktree);
		if (!staged || !staged[0].equals(pair[0]) || !staged[1].equals(pair[1]) || sha256(staged[1]) !== hash) return FAILED;
		if (!again || !again[0].equals(ctx.pair[0]) || !again[1].equals(ctx.pair[1])) return FAILED;
		if (!inPlace() || !ctx.current()) return FAILED;
		advance("launching");
		keepLock = true;
		try {
			run = deps.installer.launch({ cwd: staging, args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], env: { ...deps.network.env }, windowsHide: true });
		} catch (error) {
			if (error instanceof InstallerNotStarted) keepLock = false;
			return FAILED;
		}
		if (typeof run?.exit?.then !== "function") return FAILED;
		const installerStart = validPid(run.pid) ? deps.startId?.(run.pid) : undefined;
		if (!validStart(installerStart)) return FAILED;
		advance("running", { pid: run.pid, startId: installerStart });
		const code = await run.exit;
		run = undefined;
		keepLock = !Number.isInteger(code);
		if (code !== 0 || !inPlace() || !ctx.current()) return FAILED;
		const after = readManifests(staging);
		const target = readManifests(worktree);
		const entry = path.join(root, hash);
		if (!after || !after[0].equals(pair[0]) || !after[1].equals(pair[1]) || sha256(after[1]) !== hash || !realDir(path.join(staging, "node_modules"))) return FAILED;
		if (!target || !target[0].equals(ctx.pair[0]) || !target[1].equals(ctx.pair[1]) || matchingPair(target, deps) === undefined) return FAILED;
		if (!rootTrusted(root, deps) || !inPlace() || deps.protection.protect(staging) !== true || !inPlace() || !ctx.current() || lstat(entry)) return FAILED;
		const final = readManifests(staging);
		if (!final || !final.every((bytes, i) => bytes.equals(pair[i])) || !physicalDir(path.join(staging, "node_modules"))) return FAILED;
		fs.renameSync(staging, entry);
		return entryValid(root, hash, pair, deps) ? OK : FAILED;
	} catch {
		return FAILED;
	} finally {
		// A launched installer may still be running: the lock is released only after it exits, and kept when that cannot be known.
		if (typeof run?.exit?.then === "function") keepLock = !(await run.exit.then(Number.isInteger, () => false));
		if (!keepLock) release();
	}
}

const REGISTRY_TARBALL = /^https:\/\/registry\.npmjs\.org\/(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*\/-\/[A-Za-z0-9._~-]+\.tgz$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

/** True when every non-root package of the lock is a sha512-pinned registry.npmjs.org tarball (or bundled inside one). */
function registryOnly(lockBytes) {
	try {
		const lock = JSON.parse(lockBytes.toString("utf8"));
		if (!(lock?.lockfileVersion >= 2) || typeof lock.packages !== "object" || lock.packages === null) return false;
		return Object.entries(lock.packages).every(([key, entry]) => {
			if (key === "") return true;
			if (typeof entry !== "object" || entry === null || entry.link === true) return false;
			if (entry.inBundle === true && entry.resolved === undefined && entry.integrity === undefined) return true;
			return typeof entry.resolved === "string" && REGISTRY_TARBALL.test(entry.resolved) && typeof entry.integrity === "string" && SHA512.test(entry.integrity);
		});
	} catch {
		return false;
	}
}

const regularFile = (p) => typeof p === "string" && path.isAbsolute(p) && !!lstat(p)?.isFile();

/**
 * Opt-in isolated offline npm launcher, the `installer` capability of populate. `node` and `npmCli` are fixed absolute
 * regular files (never from PATH or a worktree) and `cache` a pre-verified npm cache directory, all supplied by the trusted
 * platform. It refuses anything but the exact `ci` call in a staging folder holding only the two manifests whose lock names
 * sha512-pinned registry.npmjs.org tarballs, and runs `npm ci --offline` with no inherited environment, user, global or
 * project config. Returns undefined when an input is not trustworthy. Not wired into the CLI: nothing activates it today.
 */
export function offlineNpmInstaller({ node, npmCli, cache, systemRoot } = {}) {
	let fixed;
	try {
		if (!regularFile(node) || !regularFile(npmCli) || typeof cache !== "string" || !path.isAbsolute(cache) || !realDir(cache)) return undefined;
		if (systemRoot !== undefined && (!path.isAbsolute(systemRoot) || !realDir(systemRoot))) return undefined;
		fixed = [node, npmCli, cache, ...(systemRoot ? [systemRoot] : [])].map((p) => ({ p, id: lstat(p), real: fs.realpathSync.native(p) }));
	} catch {
		return undefined;
	}
	const registry = "https://registry.npmjs.org/";
	const adapter = {
		start({ cwd, args }) {
			if (JSON.stringify(args) !== JSON.stringify(["ci", "--ignore-scripts", "--no-audit", "--no-fund"])) throw new Error("unexpected npm arguments");
			if (!path.isAbsolute(cwd) || !physicalDir(cwd) || !MANIFESTS.every((name) => lstat(path.join(cwd, name))?.isFile()) || fs.readdirSync(cwd).length !== 2) throw new Error("staging must hold only two regular manifests");
			for (const { p, id, real } of fixed) {
				const now = lstat(p);
				if (!sameId(id, now) || !same(real, fs.realpathSync.native(p)) || now.isSymbolicLink() ||
					(id.isFile() && (!now.isFile() || now.size !== id.size || now.mtimeMs !== id.mtimeMs))) throw new Error("installer paths changed");
			}
			if (!registryOnly(fs.readFileSync(path.join(cwd, "package-lock.json")))) throw new Error("the lock names a source outside registry.npmjs.org");
			// Two distinct private empty config files in a new random child of the trusted cache: npm 11 refuses one file
			// (os.devNull) loaded as both user and global config. Only these files and their folder are removed afterwards.
			const cfgDir = path.join(cache, `.xg-npm-config-${crypto.randomUUID()}`);
			const userCfg = path.join(cfgDir, "user.ini");
			const globalCfg = path.join(cfgDir, "global.ini");
			fs.mkdirSync(cfgDir);
			const cleanup = () => {
				for (const f of [userCfg, globalCfg]) {
					const st = lstat(f);
					if (st?.isFile()) fs.unlinkSync(f);
				}
				try {
					fs.rmdirSync(cfgDir);
				} catch {
					/* something else appeared in it: left in place */
				}
			};
			let child;
			try {
				fs.writeFileSync(userCfg, "", { flag: "wx" });
				fs.writeFileSync(globalCfg, "", { flag: "wx" });
			} catch (e) {
				cleanup();
				throw e;
			}
			// A fixed minimal environment: nothing inherited (no PATH, credentials, proxies or npm_config_* of the caller).
			const env = { npm_config_userconfig: userCfg, npm_config_globalconfig: globalCfg, npm_config_cache: cache, npm_config_offline: "true", npm_config_ignore_scripts: "true", npm_config_registry: registry, npm_config_update_notifier: "false" };
			if (systemRoot) Object.assign(env, { SystemRoot: systemRoot, PATH: path.join(systemRoot, "System32") });
			try {
				child = spawn(node, [npmCli, "ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", `--cache=${cache}`, `--userconfig=${userCfg}`, `--globalconfig=${globalCfg}`, `--registry=${registry}`, "--update-notifier=false"], { cwd, env, stdio: "ignore", windowsHide: true, shell: false });
			} catch (e) {
				cleanup();
				throw e;
			}
			return { child, cleanup };
		},
	};
	return {
		launch(options) {
			let started;
			try {
				// start returns immediately upon spawn; no post-launch work is covered by this catch.
				started = adapter.start(options);
			} catch (error) {
				throw new InstallerNotStarted(error.message, { cause: error });
			}
			const { child, cleanup } = started;
			const exit = new Promise((resolve) => {
				let done = false;
				const finish = (code) => {
					if (done) return;
					done = true;
					try {
						cleanup();
					} catch {
						/* the exit code still counts; a leftover empty config is harmless */
					}
					resolve(code);
				};
				child.once("error", () => {
					if (!child.pid) finish(1); // failed spawn; an error on a started child is not its exit
				});
				child.once("close", (code) => finish(code ?? 1));
			});
			return { pid: child.pid, exit };
		},
	};
}

/**
 * The single implementation behind both creation paths. `deps` are the trusted platform capabilities (home, git, baseline,
 * policy, protection, installer, network, pid, startId, pidAlive, now, fsOps); every one that is missing fails closed.
 * Resolves to { code, hash } where hash is the lock hash `link` computed ("" when none).
 */
export async function runSharedNodeModules(mode, worktreePath, expectedHash, deps = {}) {
	const out = { hash: "" };
	if (typeof worktreePath !== "string" || !path.isAbsolute(worktreePath) || worktreePath.includes("\0")) return { code: FAILED, hash: "" };
	const wt = path.resolve(worktreePath);
	try {
		if (mode === "link") return { code: link(wt, expectedHash === "--replace-legacy", deps, out), hash: out.hash };
		if (mode === "populate") return { code: await populate(wt, expectedHash, deps), hash: "" };
	} catch {
		return { code: FAILED, hash: out.hash };
	}
	return { code: FAILED, hash: "" };
}

// Inspect the raw DACL: unknown ACEs, null ACLs and any uncertainty fail closed. The drive
// permits creating unrelated directories, never deleting/replacing Program Files. No profiles or modules.
const checkWindowsTree = String.raw`
$ErrorActionPreference = 'Stop'
$PSModuleAutoLoadingPreference = 'None'
$admins = 'S-1-5-32-544'
$system = 'S-1-5-18'
$users = 'S-1-5-32-545'
$installer = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 1 }
foreach ($p in @('C:\','C:\Program Files','C:\Program Files\Git','C:\Program Files\Git\cmd','C:\Program Files\Git\cmd\git.exe')) {
  if ([int][IO.File]::GetAttributes($p) -band 1024) { exit 1 }
  $acl = [Security.AccessControl.RawSecurityDescriptor]::new([IO.File]::GetAccessControl($p).GetSecurityDescriptorSddlForm('Owner,Access'))
  if (!$acl.DiscretionaryAcl -or $acl.Owner.Value -notin @($admins,$system,$installer)) { exit 1 }
  foreach ($ace in $acl.DiscretionaryAcl) {
    if ($ace.AceType -ne 'AccessAllowed') { exit 1 }
    if (([int]$ace.AceFlags -band 8) -or $ace.SecurityIdentifier.Value -in @($admins,$system,$installer)) { continue }
    $mask = if ($p -eq 'C:\') { 0x1200ad } else { 0x1200a9 }
    if ($ace.AccessMask -band (-bnot $mask)) { exit 1 }
  }
}
$root = [IO.DirectoryInfo]::new([Console]::In.ReadToEnd())
$pending = [Collections.Generic.Stack[IO.FileSystemInfo]]::new()
$pending.Push($root)
$pending.Push($root.Parent)
$checked = @{}
while ($pending.Count) {
  $item = $pending.Pop()
  if ([int]$item.Attributes -band 1024) { exit 1 }
  $vendor = $item.FullName -eq $root.Parent.FullName
  $dir = $item -is [IO.DirectoryInfo]
  $flags = if ($vendor) { 3 } elseif ($dir) { 19 } else { 16 }
  $sddl = $item.GetAccessControl().GetSecurityDescriptorSddlForm('Owner,Access')
  $key = "$flags/$sddl"
  if (!$checked[$key]) {
    $acl = [Security.AccessControl.RawSecurityDescriptor]::new($sddl)
    if ($acl.Owner.Value -notin @($admins,$system) -or $acl.DiscretionaryAcl.Count -ne 3 -or
        [bool]([int]$acl.ControlFlags -band 4096) -ne $vendor) { exit 1 }
    $rights = @{ $admins = 0x1f01ff; $system = 0x1f01ff; $users = 0x1200a9 }
    foreach ($ace in $acl.DiscretionaryAcl) {
      $sid = $ace.SecurityIdentifier.Value
      if ($ace.AceType -ne 'AccessAllowed' -or [int]$ace.AceFlags -ne $flags -or $rights[$sid] -ne $ace.AccessMask) { exit 1 }
      $rights.Remove($sid)
    }
    $checked[$key] = $true
  }
  if ($dir -and !$vendor) {
    foreach ($child in $item.EnumerateFileSystemInfos()) { $pending.Push($child) }
  }
}
[Console]::Write('verified')`;

function verifyWindowsTree(root) {
	return win && execFileSync(String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
		["-NoProfile", "-NonInteractive", "-Command", checkWindowsTree], {
			cwd: "C:\\Windows\\System32", env: systemEnv, input: root, encoding: "utf8", timeout: 90_000, windowsHide: true,
			stdio: ["pipe", "pipe", "ignore"],
		}) === "verified";
}

/** The administrator's receipt attests the entire published archive, not just its lock. Only tests hand in `approved`; main() never does. */
export function windowsPublication(root, verifyTree = verifyWindowsTree, approved = { json: WINDOWS_JSON, lock: WINDOWS_LOCK }) {
	return {
		publication: root,
		approved,
		protection: {
			verifyRoot: (p) => p === root && verifyTree(root) === true,
			verifyEntry: (entry) => {
				const receipt = path.join(root, "publication.sha256");
				const st = lstat(receipt);
				return st?.isFile() && st.nlink === 1 && st.size === 65 && /^[0-9a-f]{64}\n$/.test(fs.readFileSync(receipt, "utf8")) &&
					readablePackage(path.join(entry, "node_modules"));
			},
		},
	};
}

async function main(argv) {
	const [mode, wt, extra, ...rest] = argv;
	const valid = rest.length === 0 && ((mode === "link" && (extra === undefined || extra === "--replace-legacy")) || (mode === "populate" && extra !== undefined));
	if (!valid) return FAILED;
	const script = path.join(WINDOWS_ROOT, "shared-node-modules.mjs");
	let deps = {};
	if (win && process.argv[1] === script && fileURLToPath(import.meta.url) === script) {
		if (process.execPath !== WINDOWS_NODE || mode !== "link") return FAILED;
		const home = os.userInfo().homedir;
		deps = { ...windowsPublication(WINDOWS_ROOT), home, git: (cwd, args) => defaultGit(cwd, args, home) };
	}
	const { code, hash } = await runSharedNodeModules(mode, wt, extra, deps);
	if (hash) process.stdout.write(`${hash}\n`);
	return code;
}

if (process.argv[1] && same(fileURLToPath(import.meta.url), process.argv[1])) {
	main(process.argv.slice(2)).then(
		(code) => (process.exitCode = code),
		() => (process.exitCode = FAILED),
	);
}
