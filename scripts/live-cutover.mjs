#!/usr/bin/env node
// Backs up, and puts back, what a live cutover of xiegent changes on one PC
// (docs/specs/2026-11-29-agy-pi-split.md 12.2-4, D12, D13, D27, task 15). Only node built-ins: the backup
// carries a copy of this file, and the restore runs from that copy.
//
//   node scripts/live-cutover.mjs backup --dest <new folder> [--scope pi,agy,claude] [--home <dir>]
//                                        [--appdata <dir>] [--marker <text>] [--dry-run]
//   node <backup>/live-cutover.mjs restore [--scope ...] [--home <dir>] [--appdata <dir>]
//                                          [--revert-split-commits] [--marker <text>] [--dry-run]
//   node scripts/live-cutover.mjs restore --backup <backup> ...     (the same, run from a checkout)
//
// Scopes. Backup takes all three unless --scope says otherwise; restore takes every scope the backup has.
//   pi      ~/.pi/agent/settings.json: only "packages" is put back, every other key keeps its current value.
//           The links xiegent-task.json, APPEND_SYSTEM.md, xiegent-clarify.json in ~/.pi/agent go back to
//           the recorded targets (a regular file found there is saved as <name>.bak.<time> first).
//           xiegent-memory.json is compared and reported, never overwritten.
//           The memory store ~/.xiegent/memory: its HEAD and ~/.xiegent/backups/split-memory-head.txt are
//           recorded. A restore lists the commits after that HEAD; with --revert-split-commits it reverts,
//           newest first and under the memory lock, only the commits whose message carries the marker
//           (DEFAULT_MARKER, or --marker; the backup records the one it was given). Other commits are only
//           listed. A marked commit whose change is no longer in HEAD is skipped (its revert would be empty).
//   agy     ~/.gemini: antigravity-cli/settings.json, config/config.json, config/import_manifest.json and
//           config/mcp_config.json (each put back whole), and the folder config/plugins/xiegent.
//   claude  ~/.claude/settings.json and ~/.claude/CLAUDE.md (whole), the folders ~/.claude/agents and
//           ~/.claude/skills, ~/.claude.json (only "mcpServers" is put back, the other keys keep their
//           current value), and for every Orca profile <appdata>/orca/claude-profiles/<id>/home:
//           settings.json (whole) and .claude.json (only "mcpServers").
// A folder is put back file by file: every backed-up file and link is written back (links are recorded,
// never followed), files, file links and emptied folders the backup does not have are removed, a folder link
// the backup does not have is left as it is (Orca links skill folders into ~/.claude/skills), and
// hooks/claude-guard.mjs and plugin.json go last. A path missing at backup time is left as it is now.
//
// Rules:
// - Everything is checked before the first write: the manifest and the hash of every backup file, the HOME
//   (and the Orca app data folder) the backup was made for, a folder where the backup has a file or the
//   other way round, a current settings.json or .claude.json that is not a JSON object, and for
//   --revert-split-commits the memory store and the recorded HEAD. A failed check writes nothing.
// - Every write goes to a temp file next to the target and is renamed over it, retried while Windows
//   reports the target busy; a target that stays locked is written in place as the last try. A write that
//   fails is reported, its temp file removed, and the run ends with exit 1 after doing the rest.
// - A busy link moves aside intact to <name>.restore-link. If interrupted there, check that link manually
//   and move it out of the way before rerunning. Never guess the type of a dangling Windows link.
// - --dry-run writes nothing (no backup folder, no lock, no temp file) and prints only paths: what would be
//   copied, written, linked or removed. No run prints file contents or values; .claude.json and settings
//   files can hold account data.
// - --home defaults to os.homedir(). A restore compares the HOME with the one in the manifest and refuses
//   when they differ, also when --home is not given. --appdata (the folder that holds Orca's `orca` folder)
//   defaults to %APPDATA% on Windows (<home>\AppData\Roaming when --home is given), <home>/Library/
//   Application Support on macOS and $XDG_CONFIG_HOME or <home>/.config elsewhere.
// - The backup folder must be new or empty. Exit 0 on success, 1 on a refusal or a failure, 2 on bad usage.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The marker the 2026-11-29 split put in its memory commits. The next cutover passes its own with --marker. */
export const DEFAULT_MARKER = "[xiegent-split-2026-11-29]";
export const SCOPES = Object.freeze(["pi", "agy", "claude"]);
export const PI_LINKS = Object.freeze(["xiegent-task.json", "APPEND_SYSTEM.md", "xiegent-clarify.json"]);
export const TOOL_FILE = "live-cutover.mjs";
const TOOL = "xiegent-live-cutover";
const VERSION = 2;
const MEMORY_REPO = ".xiegent/memory";
const SPLIT_HEAD_FILE = ".xiegent/backups/split-memory-head.txt";
const LOCK_FILE = "xiegent-memory.lock";
const LOCK_WAIT_MS = 5000;
const RETRIES = 20;
const RETRY_MS = 100;
const LOCKISH = new Set(["EPERM", "EBUSY", "EACCES"]);
const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";
// Same identity as the memory store's own commits (extensions/xiegent-memory/store.ts GIT_IDENTITY): a
// commit.gpgsign=true in any git config must not make the revert commits fail.
const GIT_ID = ["-c", "user.name=xiegent-memory", "-c", "user.email=xiegent-memory@localhost", "-c", "commit.gpgsign=false"];
// Variables that would point git at another repository (set inside a git hook, for one).
const GIT_REDIRECT = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE"];
// Written last inside a folder: the entry files import the rest (spec task 27, F15).
const LAST_IN_DIR = ["hooks/claude-guard.mjs", "plugin.json"];
const REOPEN = "열린 pi 창을 /reload가 아니라 완전히 닫고 다시 여세요. (Close every open pi window completely and open it again; /reload is not enough.)";
const REOPEN_AGY = "agy와 Claude 창도 새로 열어야 되돌린 파일을 읽습니다. (Open agy and Claude sessions again to load the restored files.)";
const DEV_MODE_HINT =
	"On Windows turn on Developer Mode (Settings > System > For developers) or run as administrator, then rerun. A copy is not used instead of the link.";
const USAGE = [
	"usage: node live-cutover.mjs backup --dest <new folder> [--scope pi,agy,claude] [--home <dir>] [--appdata <dir>] [--marker <text>] [--dry-run]",
	"       node live-cutover.mjs restore [--backup <folder>] [--scope pi,agy,claude] [--home <dir>] [--appdata <dir>] [--revert-split-commits] [--marker <text>] [--dry-run]",
	"scopes: pi (~/.pi/agent and the memory store), agy (~/.gemini), claude (~/.claude, ~/.claude.json, Orca profiles)",
].join("\n");

class Refusal extends Error {}
const refuse = (msg) => {
	throw new Refusal(msg);
};

// ------------------------------------------------------------------ small helpers

export function sha256File(file) {
	return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function hashOrUndefined(file) {
	try {
		return sha256File(file);
	} catch {
		return undefined;
	}
}

function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lstatOrUndefined(p) {
	try {
		return fs.lstatSync(p);
	} catch (e) {
		if (e && e.code === "ENOENT") return undefined;
		throw e;
	}
}

/**
 * Inspects `abs` under `baseRoot`. Returns `{ st }` when `abs` exists, `{ st: undefined }` when it does
 * not exist under existing or creatable folders, or `{ blocked }` when an ancestor between `baseRoot` and
 * `abs` is not a folder (handles both POSIX ENOTDIR and Windows ENOENT when a parent is a regular file).
 */
function probeTarget(abs, baseRoot) {
	try {
		return { st: fs.lstatSync(abs) };
	} catch (e) {
		if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) throw e;
	}
	const stop = normPath(baseRoot);
	let cur = path.dirname(abs);
	for (;;) {
		let st;
		try {
			st = fs.lstatSync(cur);
		} catch (e) {
			if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) {
				const up = path.dirname(cur);
				if (up === cur || normPath(cur) === stop) break;
				cur = up;
				continue;
			}
			throw e;
		}
		if (st.isDirectory()) break;
		if (st.isSymbolicLink()) {
			try {
				if (fs.statSync(cur).isDirectory()) break;
			} catch {
				/* dangling link */
			}
			return { blocked: `${cur} is a link that does not lead to a folder, blocking ${abs}` };
		}
		return { blocked: `${cur} is ${describe(st)} now, blocking ${abs}` };
	}
	return { st: undefined };
}

function normPath(p) {
	const r = path.resolve(p);
	return process.platform === "win32" ? r.toLowerCase() : r;
}

function samePath(a, b) {
	return normPath(a) === normPath(b);
}

function isInside(child, parent) {
	const c = normPath(child);
	const p = normPath(parent);
	return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

/** Link targets compare as stored; on Windows `/` and `\` and letter case are the same. */
function sameTarget(a, b) {
	if (a === b) return true;
	if (process.platform !== "win32") return false;
	return a.replace(/\//g, "\\").toLowerCase() === b.replace(/\//g, "\\").toLowerCase();
}

/** A relative path in the manifest: `/` separated, no empty, `.` or `..` segment, nothing absolute. */
function relProblem(rel) {
	if (typeof rel !== "string" || rel === "") return "an empty path";
	if (rel.includes("\0") || rel.includes("\\")) return "a NUL or a backslash in the path";
	if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return "an absolute path";
	if (rel.split("/").some((s) => s === "" || s === "." || s === "..")) return "an empty, . or .. segment";
	return undefined;
}

function under(root, rel) {
	return path.join(root, ...rel.split("/"));
}

function isPlainObject(v) {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

function describe(st) {
	if (st.isSymbolicLink()) return "a link";
	if (st.isDirectory()) return "a folder";
	if (st.isFile()) return "a regular file";
	return "not a file, folder or link";
}

function describeType(type) {
	return { symlink: "a link", dir: "a folder", file: "a regular file" }[type] ?? "not a file, folder or link";
}

function errCode(e) {
	return (e && (e.code || e.message)) || String(e);
}

const isControl = (ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f;

/** One line of a git commit subject for the terminal: no control characters, at most 120 characters. */
function oneLine(s) {
	const t = [...String(s ?? "")].map((ch) => (isControl(ch) ? " " : ch)).join("");
	return t.length > 120 ? `${t.slice(0, 117)}...` : t;
}

/** A JSON.parse failure, said without the text around it (it can hold account data). */
function jsonProblem(e) {
	const m = /position (\d+)/.exec(String(e && e.message));
	return m ? `not valid JSON (error at character ${m[1]})` : "not valid JSON";
}

/** The layout of a JSON text, so a rewrite keeps it: byte order mark, line ends, indent, final newline. */
function textFormat(text) {
	const bom = text.startsWith("\uFEFF");
	const body = bom ? text.slice(1) : text;
	const eol = body.includes("\r\n") ? "\r\n" : "\n";
	const m = /\n([ \t]+)\S/.exec(body);
	const multiline = body.trim().includes("\n");
	const indent = !multiline ? 0 : m ? (m[1].startsWith("\t") ? "\t" : m[1].length) : 2;
	return { bom, eol, indent, trailing: /\r?\n$/.test(body) };
}

function serialize(obj, fmt) {
	let s = JSON.stringify(obj, null, fmt.indent);
	if (fmt.eol === "\r\n") s = s.replace(/\n/g, "\r\n");
	if (fmt.trailing) s += fmt.eol;
	return (fmt.bom ? "\uFEFF" : "") + s;
}

/** Reads a JSON file; a UTF-8 byte order mark is dropped before parsing and remembered in `fmt`. */
function readJson(file) {
	const text = fs.readFileSync(file, "utf8");
	const fmt = textFormat(text);
	try {
		return { obj: JSON.parse(fmt.bom ? text.slice(1) : text), fmt };
	} catch (e) {
		throw Object.assign(new Error(jsonProblem(e)), { why: "json" });
	}
}

function readJsonProblem(e) {
	return e && e.why === "json" ? e.message : `unreadable (${errCode(e)})`;
}

/** `obj` with `key` set to `value` (or removed when `has` is false), the key order kept. */
function setKey(obj, key, has, value) {
	if (!has) return Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));
	if (Object.hasOwn(obj, key)) return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, k === key ? value : v]));
	return Object.fromEntries([...Object.entries(obj), [key, value]]);
}

function gitEnv() {
	const env = { ...process.env };
	for (const k of GIT_REDIRECT) delete env[k];
	return env;
}

function runGit(repo, args) {
	return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: gitEnv(), maxBuffer: 64 * 1024 * 1024 });
}

function gitError(e) {
	return ((e && (e.stderr || e.message)) || String(e)).toString().trim();
}

function firstSha(text) {
	const m = /\b[0-9a-f]{40}\b/.exec(text);
	return m ? m[0] : undefined;
}

export function markerProblem(marker) {
	if (typeof marker !== "string" || marker.trim() === "") return "--marker needs a non-empty text";
	if (marker.length > 200) return "--marker is longer than 200 characters";
	if ([...marker].some(isControl)) return "--marker holds a control character";
	return undefined;
}

/** The folder that holds Orca's `orca` folder. */
export function defaultAppdata(home, homeGiven, env = process.env, platform = process.platform) {
	if (platform === "win32") return homeGiven ? path.join(home, "AppData", "Roaming") : env.APPDATA || path.join(home, "AppData", "Roaming");
	if (platform === "darwin") return path.join(home, "Library", "Application Support");
	return homeGiven ? path.join(home, ".config") : env.XDG_CONFIG_HOME || path.join(home, ".config");
}

// ------------------------------------------------------------------ what each scope covers

function target(scope, root, rel, extra = {}) {
	return { scope, root, rel, mode: "replace", ...extra };
}

function orcaProfiles(appdata) {
	let ents;
	try {
		ents = fs.readdirSync(path.join(appdata, "orca", "claude-profiles"), { withFileTypes: true });
	} catch {
		return [];
	}
	return ents
		.filter((d) => d.isDirectory() && !relProblem(d.name))
		.map((d) => d.name)
		.sort();
}

/** The paths a scope backs up. `root` is home or appdata; `mode` says how a restore puts the path back. */
function scopeTargets(scope, appdata) {
	if (scope === "agy") {
		return [
			target("agy", "home", ".gemini/antigravity-cli/settings.json"),
			target("agy", "home", ".gemini/config/plugins/xiegent"),
			target("agy", "home", ".gemini/config/config.json"),
			target("agy", "home", ".gemini/config/import_manifest.json"),
			target("agy", "home", ".gemini/config/mcp_config.json"),
		];
	}
	if (scope === "claude") {
		const list = [
			target("claude", "home", ".claude/settings.json"),
			target("claude", "home", ".claude/CLAUDE.md"),
			target("claude", "home", ".claude.json", { mode: "json-key", key: "mcpServers" }),
			target("claude", "home", ".claude/agents"),
			target("claude", "home", ".claude/skills"),
		];
		for (const id of orcaProfiles(appdata)) {
			list.push(target("claude", "appdata", `orca/claude-profiles/${id}/home/settings.json`));
			list.push(target("claude", "appdata", `orca/claude-profiles/${id}/home/.claude.json`, { mode: "json-key", key: "mcpServers" }));
		}
		return list;
	}
	return [
		target("pi", "home", ".pi/agent/settings.json", { mode: "json-key", key: "packages", required: true }),
		target("pi", "home", ".pi/agent/xiegent-memory.json", { mode: "report" }),
		...PI_LINKS.map((n) => target("pi", "home", `.pi/agent/${n}`, { saveAside: true })),
	];
}

/**
 * Target kind of a link: "dir", "file", or "unknown" when the target does not exist and the link target text
 * itself does not prove it is a folder link (a dangling Windows junction cannot be told apart from a file link
 * via lstat alone).
 */
function linkTypeOf(p) {
	try {
		return fs.statSync(p).isDirectory() ? "dir" : "file";
	} catch {
		try {
			const t = fs.readlinkSync(p);
			if (t.endsWith("/") || t.endsWith("\\")) return "dir";
		} catch {
			/* unreadable link */
		}
		return "unknown";
	}
}

/** Every entry below `dir` in walk order (a folder before what it holds); links are recorded, never followed. */
function walkTree(dir) {
	const out = [];
	const visit = (abs, rel) => {
		for (const name of fs.readdirSync(abs).sort()) {
			const p = path.join(abs, name);
			const r = rel ? `${rel}/${name}` : name;
			const st = fs.lstatSync(p);
			if (st.isSymbolicLink()) out.push([r, { type: "symlink", target: fs.readlinkSync(p), linkType: linkTypeOf(p) }]);
			else if (st.isDirectory()) {
				out.push([r, { type: "dir" }]);
				visit(p, r);
			} else if (st.isFile()) out.push([r, { type: "file" }]);
			else out.push([r, { type: "other" }]);
		}
	};
	visit(dir, "");
	return out;
}

const caseKey = (rel) => (CASE_INSENSITIVE ? rel.toLowerCase() : rel);

function treeCounts(tree) {
	const n = (type) => tree.filter(([, i]) => i.type === type).length;
	const other = n("other");
	return `${n("file")} files, ${n("symlink")} links recorded, not followed${other ? `, ${other} other entries skipped` : ""}`;
}

// ------------------------------------------------------------------ writes

function rmQuiet(p) {
	try {
		fs.rmSync(p, { force: true });
	} catch {
		try {
			if (!lstatOrUndefined(p)?.isFile()) return; // never chmod through a temp link
			fs.chmodSync(p, 0o666);
			fs.rmSync(p, { force: true });
		} catch {
			/* nothing more to try; the caller reports the failure itself */
		}
	}
}

function isReadOnlyFile(p) {
	try {
		const st = fs.lstatSync(p);
		return st.isFile() && (st.mode & 0o200) === 0;
	} catch {
		return false;
	}
}

function tmpNameFor(dst) {
	return path.join(path.dirname(dst), `.${path.basename(dst)}.restore-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`);
}

const savedLinkFor = (dst) => `${dst}.restore-link`;
const savedLinkConflict = (saved) => `check and move aside ${saved} first; it may hold the original link from an interrupted restore`;

/**
 * Windows cannot rename over a junction. Move the link itself, not its target: lstat and the target text
 * cannot tell us how to recreate a dangling reparse point. A failed rollback keeps the original for recovery.
 */
function replaceBusyLink(tmp, dst, original) {
	const saved = savedLinkFor(dst);
	if (lstatOrUndefined(saved)) throw new Error(savedLinkConflict(saved));
	const matches = () => {
		const st = fs.lstatSync(saved, { bigint: true });
		return st.isSymbolicLink() && st.dev === original.dev && st.ino === original.ino;
	};
	fs.renameSync(dst, saved);
	let installed = false;
	try {
		if (!matches()) throw new Error("link changed during restore");
		if (lstatOrUndefined(dst)) throw new Error("destination changed during restore");
		fs.renameSync(tmp, dst);
		installed = true;
		if (!matches()) throw new Error("parked link changed during restore");
		fs.unlinkSync(saved);
	} catch (e) {
		let restored = false;
		if (!installed) {
			try {
				if (matches() && !lstatOrUndefined(dst)) {
					fs.renameSync(saved, dst);
					restored = true;
				}
			} catch {
				/* leave the original parked and report its location */
			}
		}
		if (!restored) Object.assign(e, { savedLink: saved, installed });
		throw e;
	}
}

/** fs.symlinkSync's type: a folder link with an absolute target is a junction on Windows (no privilege needed). */
function symlinkType(target, linkType) {
	if (linkType !== "dir") return "file";
	return process.platform === "win32" && path.isAbsolute(target) ? "junction" : "dir";
}

/**
 * Renames `tmp` over `dst`, retrying while Windows says busy. A read-only target is not retried (it stays so).
 */
function renameRetry(tmp, dst) {
	for (let i = 0; ; i++) {
		try {
			fs.renameSync(tmp, dst);
			return;
		} catch (e) {
			if (e && LOCKISH.has(e.code)) {
				const st = fs.lstatSync(dst, { bigint: true, throwIfNoEntry: false });
				if (st?.isSymbolicLink()) {
					try {
						return replaceBusyLink(tmp, dst, st);
					} catch (failure) {
						// Never fall back to an in-place write over a new occupant of a link path.
						throw Object.assign(failure, { linkSwap: true });
					}
				}
			}
			const retry = i < RETRIES && e && LOCKISH.has(e.code) && !(process.platform === "win32" && isReadOnlyFile(dst));
			if (!retry) throw e;
			sleepSync(RETRY_MS);
		}
	}
}

function writeFailure(dst, e) {
	return `${errCode(e)}${isReadOnlyFile(dst) ? ", the file is read-only" : ""}`;
}

/**
 * Puts the bytes of `from` (a backup file) at `dst`. The regular file that is there is saved as
 * `<dst>.bak.<time>` first when `saveAside`; that copy is removed again when nothing was written.
 * Returns { how: "renamed" | "in place", bak }. A savedLink error identifies an incomplete link swap.
 */
function writeFileFrom(dst, from, { saveAside = false } = {}) {
	fs.mkdirSync(path.dirname(dst), { recursive: true });
	const tmp = tmpNameFor(dst);
	try {
		fs.copyFileSync(from, tmp, fs.constants.COPYFILE_EXCL);
	} catch (e) {
		rmQuiet(tmp);
		throw e;
	}
	let bak;
	if (saveAside && lstatOrUndefined(dst)?.isFile()) {
		bak = `${dst}.bak.${Date.now()}`;
		try {
			fs.copyFileSync(dst, bak, fs.constants.COPYFILE_EXCL);
		} catch (e) {
			rmQuiet(tmp);
			throw e;
		}
	}
	try {
		renameRetry(tmp, dst);
		return { how: "renamed", bak };
	} catch (e) {
		rmQuiet(tmp);
		if (!e.linkSwap && LOCKISH.has(e.code) && lstatOrUndefined(dst)?.isFile()) {
			try {
				fs.copyFileSync(from, dst);
				return { how: "in place", bak };
			} catch (e2) {
				if (bak) rmQuiet(bak);
				throw e2;
			}
		}
		if (bak) rmQuiet(bak);
		throw e;
	}
}

/** Writes `text` over the regular file `dst` the same way, keeping its permission bits. */
function writeTextOver(dst, text) {
	const mode = process.platform === "win32" ? undefined : fs.statSync(dst).mode & 0o7777;
	const tmp = tmpNameFor(dst);
	try {
		fs.writeFileSync(tmp, text, { flag: "wx", mode: mode ?? 0o666 });
		if (mode !== undefined) fs.chmodSync(tmp, mode);
	} catch (e) {
		rmQuiet(tmp);
		throw e;
	}
	try {
		renameRetry(tmp, dst);
		return "renamed";
	} catch (e) {
		rmQuiet(tmp);
		if (!e.linkSwap && LOCKISH.has(e.code) && lstatOrUndefined(dst)?.isFile()) {
			fs.writeFileSync(dst, text);
			return "in place";
		}
		throw e;
	}
}

/** Makes `dst` a link to `target`: a temp link next to it, renamed over. A failed rollback keeps the old link. */
function linkOver(dst, target, linkType, symlink, { saveAside = false } = {}) {
	fs.mkdirSync(path.dirname(dst), { recursive: true });
	const tmp = tmpNameFor(dst);
	try {
		symlink(target, tmp, symlinkType(target, linkType));
		if (!fs.lstatSync(tmp).isSymbolicLink()) throw new Error("the created entry is not a link");
	} catch (e) {
		rmQuiet(tmp);
		throw Object.assign(e instanceof Error ? e : new Error(String(e)), { linkCreate: true });
	}
	let bak;
	if (saveAside && lstatOrUndefined(dst)?.isFile()) {
		bak = `${dst}.bak.${Date.now()}`;
		try {
			fs.copyFileSync(dst, bak, fs.constants.COPYFILE_EXCL);
		} catch (e) {
			rmQuiet(tmp);
			throw e;
		}
	}
	try {
		renameRetry(tmp, dst);
		return { bak };
	} catch (e) {
		rmQuiet(tmp);
		if (bak) rmQuiet(bak);
		throw e;
	}
}

// ------------------------------------------------------------------ backup

/** What is at a target now. A JSON or report target is read through a link; the others record the link. */
function examine(t, abs) {
	let st;
	try {
		st = lstatOrUndefined(abs);
	} catch (e) {
		if (e && e.code === "ENOTDIR") return { kind: "unusable", why: "a parent path is not a folder" };
		throw e;
	}
	if (!st) return { kind: "missing" };
	if (t.mode !== "replace") {
		let real;
		try {
			real = fs.statSync(abs);
		} catch {
			return { kind: "unusable", why: "a link that leads nowhere" };
		}
		if (!real.isFile()) return { kind: "unusable", why: real.isDirectory() ? "a folder" : "not a regular file" };
		return { kind: "file", linkTarget: st.isSymbolicLink() ? fs.readlinkSync(abs) : undefined };
	}
	if (st.isSymbolicLink()) return { kind: "symlink", target: fs.readlinkSync(abs), linkType: linkTypeOf(abs) };
	if (st.isDirectory()) return { kind: "dir" };
	if (st.isFile()) return { kind: "file" };
	return { kind: "unusable", why: "not a file, folder or link" };
}

/**
 * Makes the backup. `deps.copyFile` copies one file and `deps.git` runs git (tests pass failing ones),
 * `log`/`err` print. Returns the exit code: 0 done, 1 refused.
 */
export function backup(opts, deps = {}) {
	const log = deps.log ?? ((s) => console.log(s));
	const err = deps.err ?? ((s) => console.error(s));
	const copyFile = deps.copyFile ?? ((a, b) => fs.copyFileSync(a, b));
	const git = deps.git ?? runGit;
	const { home, appdata, dest, scopes, marker, dryRun, selfPath } = opts;
	const tag = dryRun ? "[dry-run] " : "";
	let destMade = false;
	try {
		// ---- checks before the first write
		const destProbe = probeTarget(dest, path.parse(dest).root);
		if (destProbe.blocked) refuse(destProbe.blocked);
		const dstat = destProbe.st;
		if (dstat) {
			if (!dstat.isDirectory()) refuse(`${dest} exists and is not a folder`);
			if (fs.readdirSync(dest).length > 0) refuse(`${dest} is not empty; pick a new folder (nothing was overwritten)`);
		}
		if (!fs.existsSync(selfPath)) refuse(`${selfPath} cannot be read; the backup carries a copy of it`);
		const targets = [];
		for (const scope of SCOPES.filter((s) => scopes.includes(s))) {
			for (const t of scopeTargets(scope, appdata)) targets.push({ ...t, abs: under(t.root === "home" ? home : appdata, t.rel) });
		}
		for (const t of targets) {
			if (isInside(dest, t.abs)) refuse(`${dest} is inside ${t.abs}; a restore would rewrite or remove the backup itself`);
		}
		const found = targets.map((t) => ({ t, e: examine(t, t.abs) }));
		for (const { t, e } of found) {
			if (t.required && e.kind !== "file") {
				refuse(`${t.abs} cannot be read (${e.kind === "missing" ? "ENOENT" : e.why}); nothing to back up. Leave pi out with --scope agy,claude when this PC has no pi`);
			}
			if (t.mode === "json-key" && e.kind === "file") {
				let obj;
				try {
					obj = readJson(t.abs).obj;
				} catch (x) {
					refuse(`${t.abs} is ${readJsonProblem(x)}; a restore could not put "${t.key}" back into it`);
				}
				if (!isPlainObject(obj)) refuse(`${t.abs} is not a JSON object`);
				if (t.required && !Object.hasOwn(obj, t.key)) {
					refuse(`${t.abs} has no "${t.key}" key; the cutover changes that key, so there is nothing to restore it to`);
				}
			}
			if (e.kind === "dir") {
				e.tree = walkTree(t.abs);
				for (const [rel] of e.tree) if (relProblem(rel)) refuse(`${under(t.abs, rel)} cannot be recorded (${relProblem(rel)})`);
			}
		}
		const repo = under(home, MEMORY_REPO);
		const splitHead = under(home, SPLIT_HEAD_FILE);
		const withPi = scopes.includes("pi");
		const repoPresent = withPi && fs.existsSync(path.join(repo, ".git"));

		if (dryRun) {
			log(`${tag}backup to ${dest} (scopes: ${SCOPES.filter((s) => scopes.includes(s)).join(", ")})`);
			for (const { t, e } of found) {
				const where = `${t.scope.padEnd(6)} ${t.abs}`;
				if (e.kind === "missing") log(`${tag}missing  ${where}`);
				else if (e.kind === "unusable") log(`${tag}skip     ${where} (${e.why})`);
				else if (e.kind === "symlink") {
					log(`${tag}link     ${where} -> ${e.target}${e.linkType === "unknown" ? " (warning: target missing; link type unknown, recorded as unknown)" : ""}`);
				} else if (e.kind === "dir") {
					log(`${tag}folder   ${where} (${treeCounts(e.tree)})`);
					for (const [rel, info] of e.tree) {
						if (info.type === "symlink" && info.linkType === "unknown") {
							log(`${tag}warn     ${t.scope.padEnd(6)} ${under(t.abs, rel)} -> ${info.target} (target missing; link type unknown, recorded as unknown)`);
						}
					}
				} else log(`${tag}copy     ${where}${e.linkTarget ? ` (through the link -> ${e.linkTarget})` : ""}`);
			}
			if (withPi) {
				log(`${tag}${repoPresent ? "memory  " : "missing "} pi     ${repo}${repoPresent ? " (its HEAD)" : " (not a git repository)"}`);
				log(`${tag}${fs.existsSync(splitHead) ? "copy    " : "missing "} pi     ${splitHead}`);
			}
			log(`${tag}copy     tool   ${selfPath} -> ${path.join(dest, TOOL_FILE)}`);
			log(`${tag}nothing was written.`);
			return 0;
		}

		// ---- writes
		fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
		destMade = true;
		const manifest = {
			tool: TOOL,
			version: VERSION,
			createdAt: new Date().toISOString(),
			home,
			appdata,
			scopes: SCOPES.filter((s) => scopes.includes(s)),
			entries: [],
			memory: undefined,
			toolCopy: undefined,
		};
		const copyInto = (src, rel) => {
			const out = under(dest, rel);
			fs.mkdirSync(path.dirname(out), { recursive: true });
			copyFile(src, out);
			return sha256File(out);
		};
		for (const { t, e } of found) {
			const entry = { scope: t.scope, root: t.root, rel: t.rel, mode: t.mode };
			if (t.key) entry.key = t.key;
			if (t.required) entry.required = true;
			if (t.saveAside) entry.saveAside = true;
			const where = `${t.scope.padEnd(6)} ${t.abs}`;
			const backupRel = `${t.scope}/${t.root}/${t.rel}`;
			if (e.kind === "missing" || e.kind === "unusable") {
				entry.kind = "missing";
				log(e.kind === "missing" ? `missing  ${where}` : `skip     ${where} (${e.why}; recorded as missing)`);
			} else if (e.kind === "symlink") {
				Object.assign(entry, { kind: "symlink", target: e.target, linkType: e.linkType });
				log(`link     ${where} -> ${e.target}${e.linkType === "unknown" ? " (warning: target missing; link type unknown, recorded as unknown)" : ""}`);
			} else if (e.kind === "file") {
				try {
					entry.sha256 = copyInto(t.abs, backupRel);
				} catch (x) {
					if (t.mode === "report") {
						entry.kind = "missing";
						log(`missing  ${where} (${errCode(x)})`);
						manifest.entries.push(entry);
						continue;
					}
					refuse(`${t.abs} could not be copied into ${dest} (${errCode(x)}); the backup there is incomplete (no manifest.json) and must not be used`);
				}
				Object.assign(entry, { kind: "file", backup: backupRel });
				if (e.linkTarget) entry.linkTarget = e.linkTarget;
				if (t.mode === "json-key") {
					// the copy is what a restore reads: it must parse as the live file did a moment ago
					try {
						if (!isPlainObject(readJson(under(dest, backupRel)).obj)) throw new Error("not a JSON object");
					} catch (x) {
						refuse(`the copy of ${t.abs} is ${readJsonProblem(x)}; the backup at ${dest} is incomplete (no manifest.json) and must not be used`);
					}
				}
				log(`copied   ${where}`);
			} else {
				const items = {};
				fs.mkdirSync(under(dest, backupRel), { recursive: true });
				for (const [rel, info] of e.tree) {
					if (info.type === "dir") {
						fs.mkdirSync(under(dest, `${backupRel}/${rel}`), { recursive: true });
						items[rel] = { type: "dir" };
					} else if (info.type === "symlink") {
						items[rel] = { type: "symlink", target: info.target, linkType: info.linkType };
						if (info.linkType === "unknown") {
							log(`warn     ${t.scope.padEnd(6)} ${under(t.abs, rel)} -> ${info.target} (target missing; link type unknown, recorded as unknown)`);
						}
					} else if (info.type === "file") {
						try {
							items[rel] = { type: "file", sha256: copyInto(under(t.abs, rel), `${backupRel}/${rel}`) };
						} catch (x) {
							refuse(`${under(t.abs, rel)} could not be copied into ${dest} (${errCode(x)}); the backup there is incomplete (no manifest.json) and must not be used`);
						}
					} else log(`skip     ${t.scope.padEnd(6)} ${under(t.abs, rel)} (not a file, folder or link)`);
				}
				Object.assign(entry, { kind: "dir", backup: backupRel, items });
				log(`folder   ${where} (${treeCounts(e.tree)})`);
			}
			manifest.entries.push(entry);
		}

		if (withPi) {
			manifest.memory = { repo: MEMORY_REPO, marker };
			if (!repoPresent) {
				manifest.memory.head = { status: "missing", error: "not a git repository" };
				log(`missing  pi     memory HEAD (${repo} is not a git repository)`);
			} else {
				try {
					const head = git(repo, ["rev-parse", "HEAD"]).trim();
					if (!/^[0-9a-f]{40}$/.test(head)) throw new Error("rev-parse HEAD gave no commit id");
					const rel = "pi/memory-head.txt";
					fs.writeFileSync(under(dest, rel), `${head}\n`);
					manifest.memory.head = { status: "copied", backup: rel, commit: head, sha256: sha256File(under(dest, rel)) };
					log(`memory   pi     ${repo} HEAD ${head}`);
				} catch (x) {
					manifest.memory.head = { status: "missing", error: gitError(x).split("\n")[0] };
					log(`missing  pi     memory HEAD of ${repo}`);
				}
			}
			const rel = "pi/memory-head-before-copy.txt";
			try {
				manifest.memory.beforeCopy = { status: "copied", source: SPLIT_HEAD_FILE, backup: rel, sha256: copyInto(splitHead, rel) };
				log(`copied   pi     ${splitHead}`);
			} catch (x) {
				manifest.memory.beforeCopy = { status: "missing", source: SPLIT_HEAD_FILE, error: errCode(x) };
				log(`missing  pi     ${splitHead}`);
			}
		}

		// the tool, then the manifest last: a folder without manifest.json is refused by restore
		manifest.toolCopy = { backup: TOOL_FILE, sha256: copyInto(selfPath, TOOL_FILE) };
		fs.writeFileSync(path.join(dest, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
		log(`backup done: ${dest}`);
		log(`to undo:     node "${path.join(dest, TOOL_FILE)}" restore${withPi ? "   (add --revert-split-commits to revert the marked memory commits too)" : ""}`);
		return 0;
	} catch (e) {
		if (e instanceof Refusal) {
			err(`REFUSED: ${e.message}`);
			if (destMade && !fs.existsSync(path.join(dest, "manifest.json"))) err(`${dest} holds a partial backup without manifest.json; remove it before the next try`);
			return 1;
		}
		throw e;
	}
}

// ------------------------------------------------------------------ restore: reading the backup

/** Reads manifest.json and checks every backup file the chosen scopes need. Throws Refusal; writes nothing. */
export function loadBackup(backupDir, scopesWanted) {
	const manifestPath = path.join(backupDir, "manifest.json");
	if (!fs.existsSync(manifestPath)) refuse(`no manifest.json in ${backupDir} (pass the backup folder with --backup)`);
	let m;
	try {
		m = readJson(manifestPath).obj;
	} catch (e) {
		refuse(`manifest.json is ${readJsonProblem(e)}`);
	}
	if (!isPlainObject(m) || m.tool !== TOOL || m.version !== VERSION) refuse(`manifest.json is not a ${TOOL} manifest (version ${VERSION})`);
	if (typeof m.home !== "string" || !path.isAbsolute(m.home) || typeof m.appdata !== "string" || !Array.isArray(m.scopes) || !Array.isArray(m.entries)) {
		refuse("manifest.json lacks home, appdata, scopes or entries");
	}
	if (m.scopes.some((s) => !SCOPES.includes(s)) || new Set(m.scopes).size !== m.scopes.length) refuse("manifest.json names an unknown scope");
	const scopes = scopesWanted ?? m.scopes;
	for (const s of scopes) if (!m.scopes.includes(s)) refuse(`the backup has no ${s} scope (it has: ${m.scopes.join(", ") || "none"})`);

	const check = (rel, sha, what) => {
		if (relProblem(rel)) refuse(`${what}: bad backup path in manifest (${relProblem(rel)})`);
		const p = under(backupDir, rel);
		let st;
		try {
			st = lstatOrUndefined(p);
		} catch (e) {
			if (e && e.code === "ENOTDIR") st = undefined;
			else throw e;
		}
		if (!st || !st.isFile()) refuse(`${what}: backup file ${rel} is missing`);
		const got = sha256File(p);
		if (got !== sha) refuse(`${what}: backup file ${rel} does not match its manifest hash (manifest ${sha}, file ${got})`);
		return p;
	};
	const entries = [];
	for (const raw of m.entries) {
		if (!isPlainObject(raw) || !m.scopes.includes(raw.scope) || (raw.root !== "home" && raw.root !== "appdata") || relProblem(raw.rel)) {
			refuse("manifest.json has a malformed entry");
		}
		if (!["replace", "json-key", "report"].includes(raw.mode) || !["file", "symlink", "dir", "missing"].includes(raw.kind)) {
			refuse(`manifest entry ${raw.rel}: unknown mode or kind`);
		}
		if (!scopes.includes(raw.scope)) continue;
		const e = { ...raw };
		const what = `${raw.scope} ${raw.rel}`;
		if (raw.kind === "file") {
			e.backupPath = check(raw.backup, raw.sha256, what);
			if (raw.mode === "json-key") {
				if (typeof raw.key !== "string" || raw.key === "") refuse(`manifest entry ${raw.rel}: no key`);
				try {
					e.backupObj = readJson(e.backupPath).obj;
				} catch (x) {
					refuse(`backup ${raw.rel} is ${readJsonProblem(x)}`);
				}
				if (!isPlainObject(e.backupObj)) refuse(`backup ${raw.rel} is not a JSON object`);
				if (raw.required && !Object.hasOwn(e.backupObj, raw.key)) refuse(`backup ${raw.rel} has no "${raw.key}" key`);
			}
		} else if (raw.kind === "symlink") {
			if (raw.mode !== "replace" || typeof raw.target !== "string" || raw.target === "") refuse(`link ${raw.rel}: empty target in manifest`);
			if (raw.linkType !== undefined && !["file", "dir", "unknown"].includes(raw.linkType)) refuse(`link ${raw.rel}: unknown linkType in manifest`);
		} else if (raw.kind === "dir") {
			if (raw.mode !== "replace" || relProblem(raw.backup) || !isPlainObject(raw.items)) refuse(`folder ${raw.rel}: malformed manifest entry`);
			for (const [rel, info] of Object.entries(raw.items)) {
				if (relProblem(rel) || !isPlainObject(info)) refuse(`folder ${raw.rel}: bad item path in manifest`);
				// every item sits in a folder the manifest lists, so a write never goes through a link that is there now
				const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : undefined;
				if (parent !== undefined && raw.items[parent]?.type !== "dir") refuse(`folder ${raw.rel}: item ${rel} has no folder ${parent} in the manifest`);
				if (info.type === "file") check(`${raw.backup}/${rel}`, info.sha256, `${what}/${rel}`);
				else if (info.type === "symlink") {
					if (typeof info.target !== "string" || info.target === "") refuse(`folder ${raw.rel}: link ${rel} has an empty target`);
					if (info.linkType !== undefined && !["file", "dir", "unknown"].includes(info.linkType)) refuse(`folder ${raw.rel}: link ${rel} has an unknown linkType`);
				} else if (info.type !== "dir") refuse(`folder ${raw.rel}: item ${rel} has an unknown type`);
			}
			e.backupPath = under(backupDir, raw.backup);
		} else if (raw.required) {
			refuse(`the manifest has no ${raw.rel} backup`);
		}
		entries.push(e);
	}
	if (scopes.includes("pi") && !entries.some((e) => e.scope === "pi" && e.required && e.kind === "file")) refuse("the manifest has no settings.json backup");

	const heads = {};
	let marker;
	if (scopes.includes("pi") && m.memory !== undefined) {
		if (!isPlainObject(m.memory)) refuse("manifest.json memory is malformed");
		if (m.memory.marker !== undefined && markerProblem(m.memory.marker)) refuse("manifest.json memory marker is malformed");
		marker = m.memory.marker;
		for (const key of ["head", "beforeCopy"]) {
			const h = m.memory[key];
			if (h && h.status === "copied") {
				const p = check(h.backup, h.sha256, `memory ${key}`);
				const sha = firstSha(fs.readFileSync(p, "utf8"));
				if (!sha) refuse(`memory ${key}: ${h.backup} holds no commit id`);
				heads[key] = sha;
			}
		}
	}
	return { manifest: m, scopes, entries, heads, marker };
}

// ------------------------------------------------------------------ restore: the plan

function labelOf(e, abs) {
	if (e.scope !== "pi") return abs;
	const name = e.rel.split("/").pop();
	return PI_LINKS.includes(name) ? `link ${name}` : name;
}

function planReplace(it, conflicts) {
	const { e, abs, baseRoot } = it;
	const probed = probeTarget(abs, baseRoot);
	if (e.kind === "missing") {
		it.notes.push(probed.st ? "did not exist at backup time; left as it is" : "missing, as at backup time");
		return;
	}
	if (probed.blocked) {
		conflicts.push(probed.blocked);
		return;
	}
	const st = probed.st;
	if (e.kind === "dir") {
		planDir(it, st, conflicts);
		return;
	}
	if (lstatOrUndefined(savedLinkFor(abs))) conflicts.push(savedLinkConflict(savedLinkFor(abs)));
	if (e.kind === "file") {
		if (!st) it.actions.push({ op: "write", verb: "create", path: abs, from: e.backupPath, detail: "missing => file from backup" });
		else if (st.isFile()) {
			if (hashOrUndefined(abs) === e.sha256) it.notes.push("unchanged (same as backup)");
			else it.actions.push({ op: "write", verb: "replace", path: abs, from: e.backupPath, saveAside: !!e.saveAside, detail: "changed file => file from backup" });
		} else if (st.isSymbolicLink()) {
			it.actions.push({ op: "write", verb: "replace", path: abs, from: e.backupPath, detail: `link -> ${fs.readlinkSync(abs)} => regular file from backup (it was not a link at backup time)` });
		} else conflicts.push(`${abs} is ${describe(st)} now, where the backup has a file`);
		return;
	}
	// symlink
	const isPiFileLink = e.scope === "pi" && PI_LINKS.includes(e.rel.split("/").pop());
	const effLinkType = e.linkType === "unknown" && isPiFileLink ? "file" : e.linkType;
	if (st && st.isSymbolicLink()) {
		const now = fs.readlinkSync(abs);
		if (sameTarget(now, e.target)) it.notes.push(`unchanged (link -> ${e.target})`);
		else if (effLinkType === "unknown") {
			it.unknownLeft++;
			it.notes.push(`left as it is (backup link -> ${e.target} had unknown type; not replaced with a different link type)`);
		} else it.actions.push({ op: "link", verb: "relink", path: abs, target: e.target, linkType: effLinkType, detail: `link -> ${now} => link -> ${e.target}` });
	} else if (st && !st.isFile()) {
		conflicts.push(`${abs} is ${describe(st)} now, where the backup has a link`);
	} else if (effLinkType === "unknown") {
		it.unknownLeft++;
		it.notes.push(
			st
				? `left as it is (backup link -> ${e.target} had unknown type; not replaced with a different link type)`
				: `skipped (backup link -> ${e.target} had unknown type; not recreated as a guessed link type)`,
		);
	} else {
		it.actions.push({ op: "link", verb: "relink", path: abs, target: e.target, linkType: effLinkType, saveAside: !!e.saveAside && !!st, detail: `${st ? "regular file" : "missing"} => link -> ${e.target}` });
	}
}

function planDir(it, st, conflicts) {
	const { e, abs } = it;
	if (st && !st.isDirectory()) {
		conflicts.push(`${abs} is ${describe(st)} now, where the backup has a folder`);
		return;
	}
	const live = new Map();
	if (st) for (const [rel, info] of walkTree(abs)) live.set(caseKey(rel), { rel, ...info });
	const items = Object.entries(e.items).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const wanted = new Set(items.map(([rel]) => caseKey(rel)));
	const mkdirs = st ? [] : [{ op: "mkdir", verb: "create folder", path: abs }];
	const writes = [];
	const links = [];
	const lasts = [];
	const deletes = [];
	const rmdirs = [];
	let unchanged = 0;
	for (const [rel, info] of items) {
		const p = under(abs, rel);
		const cur = live.get(caseKey(rel));
		if (info.type !== "dir" && live.has(caseKey(savedLinkFor(rel)))) conflicts.push(savedLinkConflict(savedLinkFor(p)));
		if (info.type === "dir") {
			if (!cur) mkdirs.push({ op: "mkdir", verb: "create folder", path: p });
			else if (cur.type === "dir") unchanged++;
			else conflicts.push(`${under(abs, cur.rel)} is ${describeType(cur.type)} now, where the backup has a folder`);
		} else if (info.type === "file") {
			const from = under(e.backupPath, rel);
			const list = LAST_IN_DIR.includes(rel) ? lasts : writes;
			if (!cur) list.push({ op: "write", verb: "create", path: p, from, rel });
			else if (cur.type === "file") {
				if (hashOrUndefined(under(abs, cur.rel)) === info.sha256) unchanged++;
				else list.push({ op: "write", verb: "replace", path: under(abs, cur.rel), from, rel });
			} else if (cur.type === "symlink") list.push({ op: "write", verb: "replace", path: under(abs, cur.rel), from, rel, detail: "a link now" });
			else conflicts.push(`${under(abs, cur.rel)} is ${describeType(cur.type)} now, where the backup has a file`);
		} else if (cur && cur.type === "symlink" && sameTarget(cur.target, info.target)) unchanged++;
		else if (cur && cur.type !== "file" && cur.type !== "symlink") {
			conflicts.push(`${under(abs, cur.rel)} is ${describeType(cur.type)} now, where the backup has a link`);
		} else if (info.linkType === "unknown") {
			it.unknownLeft++;
			it.notes.push(
				cur
					? `left as it is (backup link ${rel} -> ${info.target} had unknown type; not replaced with a different link type): ${under(abs, cur.rel)}`
					: `skipped (backup link ${rel} -> ${info.target} had unknown type; not recreated as a guessed link type): ${p}`,
			);
		} else {
			links.push({ op: "link", verb: "relink", path: cur ? under(abs, cur.rel) : p, target: info.target, linkType: info.linkType, detail: `=> link -> ${info.target}` });
		}
	}
	// What the backup does not have: files and file links go, as in the 2026-12-01 restore.mjs. A folder link
	// (Orca links skill folders into ~/.claude/skills) or a dangling link whose type is unknown is left as it
	// is, and so is anything that is not a file, folder or link; a folder goes only when nothing in it is left.
	const kept = [];
	for (const [key, cur] of live) {
		if (wanted.has(key)) continue;
		const p = under(abs, cur.rel);
		if (cur.type === "dir") rmdirs.push({ op: "rmdir", verb: "remove folder", path: p, rel: cur.rel });
		else if (cur.type === "file" || (cur.type === "symlink" && cur.linkType === "file")) deletes.push({ op: "delete", verb: "remove", path: p, detail: "not in the backup" });
		else {
			kept.push(cur.rel);
			if (cur.type === "symlink" && cur.linkType === "unknown") it.unknownLeft++;
			const why =
				cur.type !== "symlink"
					? "not a file, folder or link"
					: cur.linkType === "dir"
						? `a folder link the backup does not have, -> ${cur.target}`
						: `a dangling link of unknown type the backup does not have, -> ${cur.target}`;
			it.notes.push(`left as it is (${why}): ${p}`);
		}
	}
	const holdsKept = (rel) => kept.some((k) => caseKey(k).startsWith(`${caseKey(rel)}/`));
	for (let i = rmdirs.length - 1; i >= 0; i--) {
		if (holdsKept(rmdirs[i].rel)) {
			it.notes.push(`left as it is (a folder the backup does not have, holding something kept): ${rmdirs[i].path}`);
			rmdirs.splice(i, 1);
		}
	}
	lasts.sort((a, b) => LAST_IN_DIR.indexOf(a.rel) - LAST_IN_DIR.indexOf(b.rel));
	rmdirs.reverse();
	it.actions.push(...mkdirs, ...writes, ...links, ...lasts, ...deletes, ...rmdirs);
	it.notes.push(`folder: ${unchanged} unchanged, ${it.actions.length} to do`);
}

function planJsonKey(it, conflicts) {
	const { e, abs, baseRoot } = it;
	const probed = probeTarget(abs, baseRoot);
	if (e.kind === "missing") {
		it.notes.push(probed.st ? "did not exist at backup time; left as it is" : "missing, as at backup time");
		return;
	}
	if (probed.blocked) {
		conflicts.push(probed.blocked);
		return;
	}
	const st = probed.st;
	if (!st) {
		if (e.required) conflicts.push(`${abs} is missing`);
		else it.actions.push({ op: "write", verb: "create", path: abs, from: e.backupPath, detail: "missing now; the whole backup copy is put back" });
		return;
	}
	let file = abs;
	if (st.isSymbolicLink()) {
		let real;
		try {
			real = fs.realpathSync(abs);
		} catch {
			real = undefined;
		}
		if (!real || !fs.statSync(real).isFile()) {
			conflicts.push(`${abs} is a link that does not lead to a regular file`);
			return;
		}
		file = real;
	} else if (!st.isFile()) {
		conflicts.push(`${abs} is ${describe(st)} now, where the backup has a file`);
		return;
	}
	let cur;
	try {
		cur = readJson(file).obj;
	} catch (x) {
		conflicts.push(`the current ${abs} is ${readJsonProblem(x)}; its other keys cannot be kept`);
		return;
	}
	if (!isPlainObject(cur)) {
		conflicts.push(`the current ${abs} is not a JSON object`);
		return;
	}
	const has = Object.hasOwn(e.backupObj, e.key);
	const value = e.backupObj[e.key];
	if (Object.hasOwn(cur, e.key) === has && (!has || JSON.stringify(cur[e.key]) === JSON.stringify(value))) {
		it.notes.push(`"${e.key}" already equals the backup; unchanged`);
		return;
	}
	const how = has ? `set "${e.key}" from the backup` : `remove "${e.key}" (the backup has none)`;
	it.actions.push({ op: "json-key", verb: "set key", path: abs, file, key: e.key, has, value, detail: `${how}; other keys kept${file !== abs ? `; written to the link's file ${file}` : ""}` });
}

/** Names only: the values can hold account data. */
function keysThatDiffer(a, b) {
	return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => Object.hasOwn(a, k) !== Object.hasOwn(b, k) || JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

function planReport(it) {
	const { e, abs } = it;
	if (e.kind !== "file") {
		it.notes.push("not in backup (it was missing then)");
		return;
	}
	let st;
	try {
		st = fs.statSync(abs);
	} catch {
		st = undefined;
	}
	if (!st) it.notes.push("missing now (backup has it); not restored, compare by hand");
	else if (!st.isFile()) it.notes.push(`is ${st.isDirectory() ? "a folder" : "not a regular file"} now; not restored, compare by hand. Backup copy: ${e.backupPath}`);
	else if (hashOrUndefined(abs) === e.sha256) it.notes.push("same as backup");
	else {
		let keys;
		try {
			const a = readJson(e.backupPath).obj;
			const c = readJson(abs).obj;
			if (isPlainObject(a) && isPlainObject(c)) keys = keysThatDiffer(a, c);
		} catch {
			keys = undefined;
		}
		const which = keys ? (keys.length ? ` (keys that differ: ${keys.join(", ")})` : " (same keys and values, other layout)") : " (not both JSON objects; compare the files by hand)";
		it.notes.push(`differs from backup; not overwritten${which}. Backup copy: ${e.backupPath}`);
	}
}

// ------------------------------------------------------------------ restore: memory

/** Commits after `base` up to HEAD, newest first, with marker and revert bookkeeping. */
function memoryCommits(git, repo, base, marker) {
	const out = git(repo, ["log", "--format=%H%x1f%s%x1f%B%x1e", `${base}..HEAD`]);
	const commits = [];
	for (const rec of out.split("\x1e")) {
		const t = rec.replace(/^\s+/, "");
		if (!t) continue;
		const [sha, subject, body] = t.split("\x1f");
		const reverts = [...(body ?? "").matchAll(/This reverts commit ([0-9a-f]{40})/g)].map((x) => x[1]);
		commits.push({ sha, subject: subject ?? "", body: body ?? "", reverts });
	}
	const reverted = new Set(commits.flatMap((c) => c.reverts));
	for (const c of commits) {
		c.marked = c.body.includes(marker) || c.subject.includes(marker);
		c.isRevert = c.reverts.length > 0;
		c.alreadyReverted = reverted.has(c.sha);
		c.toRevert = c.marked && !c.isRevert && !c.alreadyReverted;
	}
	return commits;
}

/**
 * True when every path `sha` changed is, in HEAD, as it was before `sha`: reverting it would change
 * nothing, and git would stop with "nothing to commit" on every run.
 */
function revertWouldBeEmpty(git, repo, sha) {
	const touched = git(repo, ["diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", sha]).split("\0").filter(Boolean);
	if (touched.length === 0) return true;
	let since;
	try {
		since = new Set(git(repo, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", `${sha}^`, "HEAD"]).split("\0").filter(Boolean));
	} catch {
		return false;
	}
	return touched.every((p) => !since.has(p));
}

function readLockInfo(lock) {
	try {
		const v = JSON.parse(fs.readFileSync(lock, "utf8"));
		return isPlainObject(v) ? v : undefined;
	} catch {
		return undefined;
	}
}

/** Same rule as the memory store: the owner is gone only on this host and platform when signal 0 says ESRCH. */
function ownerProvenDead(info) {
	if (!info || info.hostname !== os.hostname() || info.platform !== process.platform) return false;
	if (!Number.isInteger(info.pid) || info.pid <= 0) return false;
	try {
		process.kill(info.pid, 0);
		return false;
	} catch (e) {
		return !!e && e.code === "ESRCH";
	}
}

/** The memory store's lock (`.git/xiegent-memory.lock`, store.ts): exclusive create, waits, never takes over. */
function acquireMemoryLock(repo) {
	const lock = path.join(repo, ".git", LOCK_FILE);
	const info = { pid: process.pid, hostname: os.hostname(), token: `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`, platform: process.platform };
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			fs.writeFileSync(lock, JSON.stringify(info), { flag: "wx", mode: 0o600 });
			return { lock, token: info.token };
		} catch (e) {
			if (!e || e.code !== "EEXIST") throw e;
			if (Date.now() >= deadline) {
				const owner = readLockInfo(lock);
				const who = owner && Number.isInteger(owner.pid) ? ` by pid ${owner.pid}` : "";
				const hint = ownerProvenDead(owner)
					? `. Its owner process is gone: remove the stale lock file ${lock} and run again`
					: "; wait for it to finish, or remove the file only if its owner is gone";
				refuse(`the memory store is locked${who} (${lock})${hint}`);
			}
			sleepSync(50);
		}
	}
}

function releaseMemoryLock(held) {
	const cur = readLockInfo(held.lock);
	if (cur && cur.token === held.token) {
		try {
			fs.unlinkSync(held.lock);
		} catch {
			/* a lock that is already gone is fine */
		}
	}
}

/**
 * Puts the memory repository back to `pre` after a failed revert. A conflict leaves REVERT_HEAD
 * (`revert --abort` undoes it); a failure at the commit step (a hook, signing) leaves the change
 * staged with no REVERT_HEAD, so `--abort` cannot help and `reset --merge` does. `reset --hard` is
 * the last step: the tree was checked clean under the lock just before, so it holds only the revert.
 */
function putBack(git, repo, pre) {
	const steps = [];
	const state = () => {
		try {
			return { head: git(repo, ["rev-parse", "HEAD"]).trim(), dirty: git(repo, ["--no-optional-locks", "status", "--porcelain"]).trim() };
		} catch (e) {
			return { head: "unknown", dirty: `(git status failed: ${gitError(e).split("\n")[0]})` };
		}
	};
	const attempt = (args, label) => {
		try {
			git(repo, args);
			steps.push(label);
		} catch (e) {
			steps.push(`${label} failed: ${gitError(e).split("\n")[0]}`);
		}
	};
	if (fs.existsSync(path.join(repo, ".git", "REVERT_HEAD"))) attempt(["revert", "--abort"], "git revert --abort");
	let s = state();
	if (s.dirty && s.head === pre) {
		attempt(["reset", "--merge"], "git reset --merge");
		s = state();
	}
	if (s.dirty && s.head === pre) {
		attempt(["reset", "--hard", pre], `git reset --hard ${pre.slice(0, 12)}`);
		s = state();
	}
	return { ...s, clean: !s.dirty && s.head === pre, how: steps.length ? steps.join("; ") : "nothing was left to undo" };
}

/** Lists the memory commits and, with --revert-split-commits, reverts the marked ones. "ok" | "failed"; throws Refusal. */
function memoryPhase(ctx) {
	const { b, opts, git, log, err, tag, repo, base, marker } = ctx;
	if (!base) {
		log("memory: no memory HEAD was recorded in the backup; nothing to list");
		return "ok";
	}
	if (!fs.existsSync(path.join(repo, ".git"))) {
		log(`memory: ${repo} is not a git repository now; nothing to list`);
		return "ok";
	}
	// The lock comes before the history is read, so the list, the clean-tree check and the reverts all see
	// one state; the caller releases it in finally.
	let commits;
	try {
		git(repo, ["merge-base", "--is-ancestor", base, "HEAD"]);
		commits = memoryCommits(git, repo, base, marker);
	} catch {
		err(`memory: ${base} is not an ancestor of the current HEAD (history was rewritten?); listing and reverting skipped`);
		if (opts.revertSplitCommits) refuse("--revert-split-commits needs the recorded memory HEAD in the current history");
		return "ok";
	}
	const short = (c) => `${c.sha.slice(0, 12)} ${oneLine(c.subject)}`;
	log(`memory: ${commits.length} commit(s) after ${base.slice(0, 12)} (${b.heads.beforeCopy ? "memory-head-before-copy.txt" : "memory-head.txt"}), newest first, marker ${marker}:`);
	for (const c of commits) {
		const mark = c.toRevert ? (opts.revertSplitCommits ? "REVERT" : "split ") : c.marked ? "done  " : "keep  ";
		log(`  ${mark} ${short(c)}`);
	}
	const todo = commits.filter((c) => c.toRevert);
	if (!opts.revertSplitCommits) {
		if (todo.length) log('  (split commits are reverted only with --revert-split-commits; "keep" commits are never reverted)');
		return "ok";
	}
	if (todo.length && !opts.dryRun) {
		// --no-optional-locks: a refusal must leave even .git/index (its stat cache) untouched
		const dirty = git(repo, ["--no-optional-locks", "status", "--porcelain"]).trim();
		if (dirty) refuse(`the memory repository has uncommitted changes:\n${dirty}`);
	}
	const done = [];
	for (const c of todo) {
		let empty;
		try {
			empty = revertWouldBeEmpty(git, repo, c.sha);
		} catch {
			empty = false;
		}
		if (empty) {
			log(`${tag}memory: ${opts.dryRun ? "would skip" : "skipped"} ${short(c)}: its change is no longer in HEAD (the revert would be empty)`);
			continue;
		}
		if (opts.dryRun) {
			log(`${tag}memory: would revert ${short(c)}`);
			continue;
		}
		const pre = git(repo, ["rev-parse", "HEAD"]).trim();
		try {
			git(repo, [...GIT_ID, "revert", "--no-edit", c.sha]);
			done.push(c);
			log(`memory: reverted ${short(c)}`);
		} catch (e) {
			const reason = gitError(e);
			const back = putBack(git, repo, pre);
			const left = todo.filter((x) => !done.includes(x)).map(short).join("; ");
			const before = done.length ? `Reverted before the failure (kept): ${done.map(short).join("; ")}.` : "No split commit was reverted.";
			if (back.clean) {
				err(
					`memory: reverting ${short(c)} failed: ${reason}\n` +
						`memory: the repository was put back to ${pre.slice(0, 12)} (${back.how}); the working tree and index are clean. ${before} Not reverted: ${left}. Fix the cause and run again; reverted commits are skipped.`,
				);
			} else {
				err(
					`memory: reverting ${short(c)} failed: ${reason}\n` +
						`memory: putting the repository back to ${pre.slice(0, 12)} did NOT finish (${back.how}). HEAD is ${back.head.slice(0, 12)}; uncommitted changes:\n${back.dirty || "(none)"}\n` +
						`${before} Not reverted: ${left}. Clean it by hand (git -C "${repo}" reset --merge) before the next run.`,
				);
			}
			return "failed";
		}
	}
	return "ok";
}

// ------------------------------------------------------------------ restore: running it

function line(tag, scope, word, p, detail) {
	return `${tag}${scope.padEnd(6)} ${word.padEnd(14)} ${p}${detail ? `  (${detail})` : ""}`;
}

/**
 * Runs the restore. `deps.symlink` makes links, `deps.git` runs git (tests pass failing ones);
 * `log`/`err` print. Returns the exit code.
 */
export function restore(opts, deps = {}) {
	const log = deps.log ?? ((s) => console.log(s));
	const err = deps.err ?? ((s) => console.error(s));
	const symlink = deps.symlink ?? ((t, p, type) => fs.symlinkSync(t, p, type));
	const git = deps.git ?? runGit;
	const tag = opts.dryRun ? "[dry-run] " : "";

	// ---- check everything before the first write
	let b;
	let home;
	let appdata;
	let plan;
	let memoryCtx;
	try {
		b = loadBackup(opts.backupDir, opts.scopes);
		if (opts.home !== undefined) {
			home = path.resolve(opts.home);
			if (!samePath(home, b.manifest.home)) refuse(`--home ${home} is not the HOME this backup was made from (${b.manifest.home})`);
		} else {
			home = path.resolve(os.homedir());
			if (!samePath(home, b.manifest.home)) {
				refuse(`the current home ${home} is not the HOME this backup was made from (${b.manifest.home}); run it as that user, or pass --home "${b.manifest.home}" if you mean that folder`);
			}
		}
		appdata = path.resolve(opts.appdata ?? defaultAppdata(home, opts.home !== undefined));
		if (b.entries.some((e) => e.root === "appdata") && !samePath(appdata, b.manifest.appdata)) {
			refuse(`the Orca app data folder ${appdata} is not the one this backup was made from (${b.manifest.appdata}); pass --appdata "${b.manifest.appdata}" if you mean that folder`);
		}
		const conflicts = [];
		const items = [];
		for (const e of b.entries) {
			const baseRoot = e.root === "home" ? home : appdata;
			const abs = under(baseRoot, e.rel);
			const it = { e, scope: e.scope, abs, baseRoot, label: labelOf(e, abs), notes: [], actions: [], unknownLeft: 0 };
			if (e.mode === "report") planReport(it);
			else if (e.mode === "json-key") planJsonKey(it, conflicts);
			else planReplace(it, conflicts);
			items.push(it);
		}
		if (conflicts.length) refuse(`${conflicts.join("; ")}. Move it aside (or put the right kind back) and run again`);
		plan = items;
		if (b.scopes.includes("pi")) {
			const repo = under(home, MEMORY_REPO);
			const base = b.heads.beforeCopy ?? b.heads.head;
			if (opts.revertSplitCommits && (!base || !fs.existsSync(path.join(repo, ".git")))) {
				const why = !base
					? "a memory HEAD recorded in the backup (memory-head-before-copy.txt or memory-head.txt), and the backup has none"
					: `the memory repository ${repo}, and it is not a git repository now`;
				refuse(`--revert-split-commits needs ${why}. Run without --revert-split-commits to restore only the links and settings.json.`);
			}
			memoryCtx = { b, opts, git, log, err, tag, repo, base, marker: opts.marker ?? b.marker ?? DEFAULT_MARKER };
		} else if (opts.revertSplitCommits) {
			refuse("--revert-split-commits needs the pi scope");
		}
	} catch (e) {
		if (e instanceof Refusal) {
			err(`REFUSED (nothing was written): ${e.message}`);
			return 1;
		}
		throw e;
	}

	log(`backup: ${opts.backupDir} (made ${b.manifest.createdAt})`);
	log(`HOME:   ${home}`);
	log(`scopes: ${b.scopes.join(", ")}`);
	let problems = 0;
	const problem = (msg) => {
		problems++;
		err(msg);
	};

	// 1. memory, under its lock (taken only for real reverts); a refusal here still comes before any write
	if (memoryCtx) {
		let lock;
		try {
			if (opts.revertSplitCommits && !opts.dryRun && memoryCtx.base && fs.existsSync(path.join(memoryCtx.repo, ".git"))) lock = acquireMemoryLock(memoryCtx.repo);
			if (memoryPhase(memoryCtx) === "failed") problems++;
		} catch (e) {
			if (e instanceof Refusal) {
				err(`REFUSED (nothing was written): ${e.message}`);
				return 1;
			}
			throw e;
		} finally {
			if (lock) releaseMemoryLock(lock);
		}
	}

	let changedPi = false;
	let changedOther = false;
	const run = (it, a) => {
		if (opts.dryRun) {
			log(line(tag, it.scope, `would ${a.verb}`, a.path, a.detail));
			return true;
		}
		try {
			if (a.op === "mkdir") fs.mkdirSync(a.path, { recursive: true });
			else if (a.op === "write") {
				const r = writeFileFrom(a.path, a.from, { saveAside: a.saveAside });
				const extra = [a.detail, r.how === "in place" ? "written in place, not atomically: the file was locked against replacing" : "", r.bak ? `the file that was there is saved as ${r.bak}` : ""]
					.filter(Boolean)
					.join("; ");
				log(line("", it.scope, `${a.verb}d`, a.path, extra));
				return true;
			} else if (a.op === "link") {
				const r = linkOver(a.path, a.target, a.linkType, symlink, { saveAside: a.saveAside });
				log(line("", it.scope, "relinked", a.path, [a.detail, r.bak ? `the file that was there is saved as ${r.bak}` : ""].filter(Boolean).join("; ")));
				return true;
			} else if (a.op === "delete") fs.rmSync(a.path, { force: true });
			else if (a.op === "rmdir") fs.rmdirSync(a.path);
			else if (a.op === "json-key") {
				const { obj, fmt } = readJson(a.file);
				if (!isPlainObject(obj)) throw Object.assign(new Error("it is not a JSON object now"), { code: "not a JSON object now" });
				const how = writeTextOver(a.file, serialize(setKey(obj, a.key, a.has, a.value), fmt));
				log(line("", it.scope, "set key", a.path, [a.detail, how === "in place" ? "written in place, not atomically: the file was locked against replacing" : ""].filter(Boolean).join("; ")));
				return true;
			}
			log(line("", it.scope, { mkdir: "created folder", delete: "removed", rmdir: "removed folder" }[a.op], a.path, a.detail));
			return true;
		} catch (e) {
			const hint = a.op === "link" && e.linkCreate ? ` ${DEV_MODE_HINT}` : "";
			const why = e && e.why === "json" ? e.message : writeFailure(a.path, e);
			const state = e?.savedLink
				? `${e.installed ? "replacement installed" : "could not roll back"}; check the original link saved at ${e.savedLink}`
				: "it was left as it was";
			problem(`ERROR could not ${a.verb} ${a.path} (${why}); ${state}.${hint}`);
			return false;
		}
	};
	const runItem = (it) => {
		for (const n of it.notes) log(`${it.scope.padEnd(6)} ${it.label}: ${n}`);
		let ok = true;
		for (const a of it.actions) {
			if (run(it, a)) {
				if (!opts.dryRun) {
					if (it.scope === "pi") changedPi = true;
					else changedOther = true;
				}
			} else ok = false;
		}
		return ok;
	};

	// 2. agy and claude, in manifest order
	for (const it of plan.filter((x) => x.scope !== "pi")) runItem(it);

	// 3. pi: xiegent-memory.json (report), the links, settings.json last (an idle pi window reloads on its change)
	const pi = plan.filter((x) => x.scope === "pi");
	if (pi.length) {
		for (const it of pi.filter((x) => x.e.mode === "report")) runItem(it);
		let linksOk = true;
		for (const it of pi.filter((x) => x.e.mode === "replace")) if (!runItem(it)) linksOk = false;
		for (const it of pi.filter((x) => x.e.mode === "json-key")) {
			if (!linksOk) {
				problem("settings.json was not changed because a link above could not be put back. Fix that and run this script again.");
				continue;
			}
			runItem(it);
		}
	}

	if (b.scopes.includes("pi")) log(REOPEN);
	if (changedOther) log(REOPEN_AGY);
	if (problems) {
		log(`restore did NOT finish: ${problems} problem(s); see stderr.`);
		err(`restore did NOT finish: ${problems} problem(s), see the lines above. What was put back stays; rerun after fixing the cause (finished parts are skipped).`);
		return 1;
	}
	const unknownLeft = plan.reduce((n, it) => n + it.unknownLeft, 0);
	const unknownTail = unknownLeft ? `; ${unknownLeft} link${unknownLeft === 1 ? "" : "s"} of unknown type left as it is (see above)` : "";
	if (opts.dryRun) log("[dry-run] nothing was written.");
	else if (unknownLeft) log(`restore finished${unknownTail}.`);
	else log(changedPi || changedOther ? "restore finished." : "restore finished: nothing needed to change.");
	return 0;
}

// ------------------------------------------------------------------ command line

function parseScopes(text) {
	const parts = text.split(",").map((s) => s.trim());
	const bad = parts.filter((s) => !SCOPES.includes(s));
	if (parts.length === 0 || bad.length) return { error: `unknown scope ${JSON.stringify(bad[0] ?? text)} in --scope (pick from ${SCOPES.join(", ")}, comma separated)` };
	if (new Set(parts).size !== parts.length) return { error: "--scope names a scope twice" };
	return { scopes: SCOPES.filter((s) => parts.includes(s)) };
}

export function parseArgs(argv) {
	const [cmd, ...rest] = argv;
	if (cmd === "--help" || cmd === "-h") return { help: true };
	if (cmd !== "backup" && cmd !== "restore") return { error: cmd === undefined ? "missing command: backup or restore" : `unknown command ${JSON.stringify(cmd)}: backup or restore` };
	const values = cmd === "backup" ? ["--dest", "--scope", "--home", "--appdata", "--marker"] : ["--backup", "--scope", "--home", "--appdata", "--marker"];
	const flags = cmd === "backup" ? ["--dry-run"] : ["--dry-run", "--revert-split-commits"];
	const out = { cmd, flags: new Set(), values: {} };
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === "--help" || a === "-h") return { help: true };
		if (flags.includes(a)) {
			if (out.flags.has(a)) return { error: `${a} is given twice` };
			out.flags.add(a);
		} else if (values.includes(a)) {
			const v = rest[++i];
			if (v === undefined || v.startsWith("--") || v === "") return { error: `${a} needs a value` };
			if (Object.hasOwn(out.values, a)) return { error: `${a} is given twice` };
			out.values[a] = v;
		} else return { error: `unknown argument ${JSON.stringify(a)} for ${cmd}` };
	}
	if (cmd === "backup" && out.values["--dest"] === undefined) return { error: "backup needs --dest <new folder>" };
	if (out.values["--scope"] !== undefined) {
		const s = parseScopes(out.values["--scope"]);
		if (s.error) return s;
		out.scopes = s.scopes;
	}
	if (out.values["--marker"] !== undefined) {
		const p = markerProblem(out.values["--marker"]);
		if (p) return { error: p };
	}
	return out;
}

/** The command line. `deps` reaches backup() and restore() (tests pass failing helpers through a driver). */
export function main(argv = process.argv.slice(2), deps = {}) {
	const log = deps.log ?? ((s) => console.log(s));
	const err = deps.err ?? ((s) => console.error(s));
	const a = parseArgs(argv);
	if (a.help) {
		log(USAGE);
		return 0;
	}
	if (a.error) {
		err(`${a.error}\n${USAGE}`);
		return 2;
	}
	const self = fs.realpathSync(fileURLToPath(import.meta.url));
	const homeGiven = a.values["--home"] !== undefined;
	const home = path.resolve(a.values["--home"] ?? os.homedir());
	try {
		if (a.cmd === "backup") {
			return backup(
				{
					home,
					appdata: path.resolve(a.values["--appdata"] ?? defaultAppdata(home, homeGiven)),
					dest: path.resolve(a.values["--dest"]),
					scopes: a.scopes ?? [...SCOPES],
					marker: a.values["--marker"] ?? DEFAULT_MARKER,
					dryRun: a.flags.has("--dry-run"),
					selfPath: self,
				},
				deps,
			);
		}
		return restore(
			{
				backupDir: path.resolve(a.values["--backup"] ?? path.dirname(self)),
				home: homeGiven ? home : undefined,
				appdata: a.values["--appdata"],
				scopes: a.scopes,
				marker: a.values["--marker"],
				dryRun: a.flags.has("--dry-run"),
				revertSplitCommits: a.flags.has("--revert-split-commits"),
			},
			deps,
		);
	} catch (e) {
		err(`ERROR (the lines above show what was done before it): ${e && e.message ? e.message : String(e)}`);
		return 1;
	}
}

/** Run as a program, also through a junction or a link (the real paths are compared). */
function invokedDirectly() {
	if (typeof import.meta.main === "boolean") return import.meta.main;
	const arg = process.argv[1];
	if (!arg) return false;
	try {
		return samePath(fs.realpathSync(arg), fs.realpathSync(fileURLToPath(import.meta.url)));
	} catch {
		return false;
	}
}

if (invokedDirectly()) process.exitCode = main();
