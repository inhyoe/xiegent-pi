#!/usr/bin/env node
// Parity lock for the two Xiegent repositories (spec docs/specs/2026-11-29-agy-pi-split.md 3.2, D3).
// It was byte-identical in xiegent-pi and xiegent-agy (a `same` entry of its own manifest). xiegent-agy is
// archived since 2026-12-05, so a `same` file now changes in pi alone: `--update` without `--sibling` pins
// this repository's side (lead item 187).
//
// `parity/manifest.json` is the same file in both repositories. Each entry names one shared thing by
// its pi path and its agy path:
//   same         the two sides must be identical (line endings do not count). `sha256` pins them.
//   adapted      the sides may differ only in the hunks listed in `parity/adapted/<id>.allow`, each with
//                its reason. `piSha256` and `agySha256` pin each side.
//   independent  the same name exists on both sides, but the content differs by design. Only existence
//                is checked; `reason` says why.
//   platform-only  `{ platform, path, reason }`: a file or folder that exists only in `platform`'s repository.
//                It must exist there and must not exist in the other one (then it is no longer one-sided).
// `coverage` lists, per platform, what the manifest must account for. A rule is `{ dir, ext }` (every file
// with that extension below dir), `{ dir, folders: true }` (every folder directly in dir) or
// `{ dir, files: true }` (every file directly in dir). An item is accounted for when an entry has its path
// or the path of a folder above it. An unlisted item is a warning, and a failure with --strict-coverage.
// A side is a repo-relative path to a file or a folder, or `{ path, from, to }` for a block of a file: the
// lines from the first line that starts with `from` up to (not including) the first later line that
// starts with `to`, or to the end of the file when `to` is missing.
//
// A hunk is a run of lines that differ between the pi file and the agy file, with no common line inside.
// An allow file lists, in file order, the hunks that may differ as
// `{ pi: [lines], agy: [lines], before, after, why }`, where `before` and `after` are the common line just
// above and just below the hunk (null at the start or end of the file). The hunks of the two files must be
// exactly that list: same hunks, same neighbours, same order. So a listed line that moves, a difference
// that shows up at another place with the same text, and a missing final newline all fail.
//
//   node scripts/parity-check.mjs [--platform pi|agy] [--sibling <other repo>]   check
//   node scripts/parity-check.mjs --update [--sibling <other repo>]               rewrite the hashes
//   node scripts/parity-check.mjs --suggest-allow <id> --sibling <other repo>     print an allow skeleton
// Options: --root <repo> (default: this script's repository), --strict-coverage (unlisted files fail).
// Alone it compares the files with the manifest hashes. With --sibling it also compares the manifests,
// the contracts, and every entry across the two repositories. Exit code 0 means ok, 1 means a failure.
import { isUtf8 } from "node:buffer";
import { createHash, hash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MANIFEST_PATH = "parity/manifest.json";
export const ROLE_CONTRACTS_PATH = "parity/role-contracts.json";
/** Files that must be byte-equal across the repositories when either one has them. */
const PAIRED_FILES = [MANIFEST_PATH, ROLE_CONTRACTS_PATH, "parity/features.json", "parity/skill-contracts.json"];
const ALLOW_DIR = "parity/adapted";
const PLATFORMS = ["pi", "agy"];
const KINDS = ["same", "adapted", "independent", "platform-only"];
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const EXT_RE = /^\.[A-Za-z0-9]+$/;
/** Largest line-diff table (cells) that is computed; a bigger file is a failure, not a hang. */
const MAX_DIFF_CELLS = 16_000_000;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const sha256 = (data) => (typeof data === "string" ? createHash("sha256").update(data).digest("hex") : hash("sha256", data, "hex"));
const other = (platform) => (platform === "pi" ? "agy" : "pi");
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const clip = (s, max = 90) => (s.length > max ? `${s.slice(0, max - 3)}...` : s);
const message = (err) => (err instanceof Error ? err.message : String(err));

/**
 * Text with CRLF turned into LF. Bytes that are not text (a NUL, or UTF-8 that does not decode) stay as
 * bytes, so they are hashed as they are.
 */
export function normalizeBytes(buf) {
	if (buf.includes(0)) return buf;
	try {
		const text = UTF8.decode(buf);
		return buf.includes(13) ? text.split("\r\n").join("\n") : text;
	} catch {
		return buf;
	}
}

/**
 * SHA-256 of `normalizeBytes(buf)` without decoding to a UTF-16 string. When `buf` has no CR byte (0x0d),
 * contains a NUL byte, or is not valid UTF-8, `normalizeBytes(buf)` hashes the exact original bytes; for
 * valid UTF-8 with CRLF, stripping 0x0d before 0x0a at the byte level produces the exact UTF-8 encoding
 * of the normalized text (ASCII 0x0d/0x0a never appear inside multibyte UTF-8 sequences).
 */
function hashNormalizedBytes(buf, ctx) {
	let idx = buf.indexOf(13);
	if (idx < 0 || buf.includes(0) || !isUtf8(buf)) return hash("sha256", buf, "hex");
	let out;
	if (ctx) {
		if (ctx.scratch === null || ctx.scratch.length < buf.length) ctx.scratch = Buffer.allocUnsafe(Math.max(buf.length, 65536));
		out = ctx.scratch;
	} else out = Buffer.allocUnsafe(buf.length);
	let src = 0;
	let dst = 0;
	while (idx >= 0) {
		if (idx + 1 < buf.length && buf[idx + 1] === 10) {
			if (idx > src) {
				buf.copy(out, dst, src, idx);
				dst += idx - src;
			}
			src = idx + 1;
		}
		idx = buf.indexOf(13, idx + 1);
	}
	if (src === 0) return hash("sha256", buf, "hex");
	buf.copy(out, dst, src);
	dst += buf.length - src;
	return hash("sha256", out.subarray(0, dst), "hex");
}

/** Call-scoped caches created at the entry of runParity/updateManifest/suggestAllow and dropped on return. */
function createContext() {
	return {
		baseReal: new Map(),
		dirCache: new Map(),
		textCache: new Map(),
		allowCache: new Map(),
		allowIdsCache: new Map(),
		scratch: null,
	};
}

function getBaseReal(root, ctx) {
	if (ctx && ctx.baseReal.has(root)) return ctx.baseReal.get(root);
	let base = null;
	try {
		base = fs.realpathSync.native(root);
	} catch {}
	if (ctx) ctx.baseReal.set(root, base);
	return base;
}

function readDirCached(dir, ctx) {
	if (ctx && ctx.dirCache.has(dir)) return ctx.dirCache.get(dir);
	let entry;
	try {
		const raw = fs.readdirSync(dir, { withFileTypes: true });
		const byName = new Map();
		for (const d of raw) byName.set(d.name, d);
		entry = { raw, byName, sorted: null };
	} catch {
		entry = null;
	}
	if (ctx) ctx.dirCache.set(dir, entry);
	return entry;
}

function sortedDirents(dirInfo) {
	if (dirInfo.sorted === null) dirInfo.sorted = [...dirInfo.raw].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return dirInfo.sorted;
}

/** Resolves a non-symlink directory under `root` to its real path when all segments are plain real directories. */
function resolvePlainDir(root, rel, ctx) {
	if (!ctx) return null;
	const base = getBaseReal(root, ctx);
	if (base === null || base.endsWith(path.sep)) return null;
	let cur = base;
	for (const seg of rel.split("/")) {
		if (seg === "" || seg === "." || seg === ".." || seg.includes("\\")) return null;
		const info = readDirCached(cur, ctx);
		if (info === null) return null;
		const d = info.byName.get(seg);
		if (!d || d.isSymbolicLink() || !d.isDirectory()) return null;
		cur = path.join(cur, seg);
	}
	return cur;
}

/** The problem with a manifest path, or undefined when it is a plain repo-relative path with `/` separators. */
export function pathProblem(p) {
	if (typeof p !== "string" || p === "") return "path is empty";
	if (p.includes("\0")) return "path holds a NUL";
	if (p.includes("\\")) return "path uses a backslash (use /)";
	if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return "path is absolute";
	if (p.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return "path has an empty, . or .. segment";
	return undefined;
}

function sideProblem(side, label) {
	const spec = typeof side === "string" ? { path: side } : side;
	if (!isObject(spec)) return `${label}: must be a path or { path, from, to }`;
	for (const key of Object.keys(spec)) if (!["path", "from", "to"].includes(key)) return `${label}: unknown field ${JSON.stringify(key)}`;
	const bad = pathProblem(spec.path);
	if (bad) return `${label}: ${bad}`;
	if (spec.from !== undefined && (typeof spec.from !== "string" || spec.from === "")) return `${label}: from must be a non-empty string`;
	if (spec.to !== undefined && (typeof spec.to !== "string" || spec.to === "" || spec.from === undefined)) return `${label}: to needs a non-empty string and a from`;
	return undefined;
}

/**
 * The problem with one coverage rule, or undefined. A rule names a folder and what in it must be listed:
 * `{ dir, ext }` every file with that extension anywhere below, `{ dir, folders: true }` every folder
 * directly in it, `{ dir, files: true }` every file directly in it.
 */
function coverageProblem(c) {
	if (!isObject(c) || typeof c.dir !== "string") return "needs { dir } and one of ext, folders, files";
	const kinds = ["ext", "folders", "files"].filter((k) => c[k] !== undefined);
	if (kinds.length !== 1 || Object.keys(c).some((k) => k !== "dir" && k !== kinds[0])) return "needs { dir } and exactly one of ext, folders, files";
	if (kinds[0] === "ext" && !(typeof c.ext === "string" && EXT_RE.test(c.ext))) return "ext must be like .ts";
	if (kinds[0] !== "ext" && c[kinds[0]] !== true) return `${kinds[0]} must be true`;
	return pathProblem(c.dir);
}

/** All problems of a parsed manifest, as one line each. Strict: an unknown field is a problem (catches typos). */
export function manifestProblems(m) {
	const problems = [];
	if (!isObject(m)) return ["manifest is not an object"];
	if (m.version !== 1) problems.push("manifest version must be 1");
	for (const key of Object.keys(m)) if (!["version", "entries", "coverage"].includes(key)) problems.push(`manifest has an unknown field ${JSON.stringify(key)}`);
	if (!Array.isArray(m.entries)) return [...problems, "manifest entries is not an array"];
	const seen = new Set();
	for (const [i, e] of m.entries.entries()) {
		const at = `entries[${i}]`;
		if (!isObject(e)) {
			problems.push(`${at}: not an object`);
			continue;
		}
		const name = typeof e.id === "string" ? e.id : at;
		if (typeof e.id !== "string" || !ID_RE.test(e.id)) problems.push(`${at}: id must match ${ID_RE}`);
		else if (seen.has(e.id)) problems.push(`${name}: duplicate id`);
		else seen.add(e.id);
		if (!KINDS.includes(e.kind)) {
			problems.push(`${name}: kind must be one of ${KINDS.join(", ")}`);
			continue;
		}
		if (e.kind === "platform-only") {
			// One side only: a file or folder that exists in `platform`'s repository and has no counterpart in the other.
			for (const key of Object.keys(e)) if (!["id", "kind", "platform", "path", "reason", "note"].includes(key)) problems.push(`${name}: unknown field ${JSON.stringify(key)} for kind ${e.kind}`);
			if (e.note !== undefined && typeof e.note !== "string") problems.push(`${name}: note must be a string`);
			if (!PLATFORMS.includes(e.platform)) problems.push(`${name}: platform must be pi or agy`);
			const bad = pathProblem(e.path);
			if (bad) problems.push(`${name}.path: ${bad}`);
			if (typeof e.reason !== "string" || e.reason.trim() === "") problems.push(`${name}: platform-only needs a reason`);
			continue;
		}
		const allowed = ["id", "kind", "pi", "agy", "note", ...(e.kind === "same" ? ["sha256"] : e.kind === "adapted" ? ["piSha256", "agySha256"] : ["reason"])];
		for (const key of Object.keys(e)) if (!allowed.includes(key)) problems.push(`${name}: unknown field ${JSON.stringify(key)} for kind ${e.kind}`);
		if (e.note !== undefined && typeof e.note !== "string") problems.push(`${name}: note must be a string`);
		for (const platform of PLATFORMS) {
			const bad = sideProblem(e[platform], `${name}.${platform}`);
			if (bad) problems.push(bad);
		}
		if (e.kind === "same" && !SHA_RE.test(e.sha256 ?? "")) problems.push(`${name}: sha256 must be 64 hex digits`);
		if (e.kind === "adapted") for (const key of ["piSha256", "agySha256"]) if (!SHA_RE.test(e[key] ?? "")) problems.push(`${name}: ${key} must be 64 hex digits`);
		if (e.kind === "independent" && (typeof e.reason !== "string" || e.reason.trim() === "")) problems.push(`${name}: independent needs a reason`);
	}
	if (m.coverage !== undefined) {
		if (!isObject(m.coverage)) problems.push("coverage is not an object");
		else
			for (const [platform, list] of Object.entries(m.coverage)) {
				if (!PLATFORMS.includes(platform) || !Array.isArray(list)) {
					problems.push(`coverage.${platform}: must be pi or agy, holding an array`);
					continue;
				}
				for (const c of list) {
					const bad = coverageProblem(c);
					if (bad) problems.push(`coverage.${platform}: ${bad}`);
				}
			}
	}
	return problems;
}

/**
 * Resolves a manifest path under root: `{ abs }`, or `{ error }` when the path is missing, leaves root
 * through a link, or differs in letter case from the file on disk (a case-sensitive checkout, such as
 * CI on Linux, would not find it).
 */
function resolveUnder(root, rel, ctx) {
	const segs = rel.split("/");
	const abs = path.join(root, ...segs);
	const base = getBaseReal(root, ctx);
	if (base === null) return { error: `missing: ${rel}` };
	if (ctx && !base.endsWith(path.sep)) {
		let cur = base;
		let fastOk = true;
		let lastDirent = null;
		for (let i = 0; i < segs.length; i++) {
			const seg = segs[i];
			if (seg === "" || seg === "." || seg === ".." || seg.includes("\\")) {
				fastOk = false;
				break;
			}
			const info = readDirCached(cur, ctx);
			if (info === null) {
				fastOk = false;
				break;
			}
			const d = info.byName.get(seg);
			if (!d || d.isSymbolicLink()) {
				fastOk = false;
				break;
			}
			if (i < segs.length - 1) {
				if (!d.isDirectory()) {
					fastOk = false;
					break;
				}
				cur = path.join(cur, seg);
			} else {
				if (!d.isDirectory() && !d.isFile()) {
					fastOk = false;
					break;
				}
				lastDirent = d;
			}
		}
		if (fastOk && lastDirent !== null) return { abs, realAbs: path.join(cur, segs[segs.length - 1]), isDirectory: lastDirent.isDirectory() };
	}
	let real;
	try {
		real = fs.realpathSync.native(abs);
	} catch {
		return { error: `missing: ${rel}` };
	}
	if (real !== base && !real.startsWith(base + path.sep)) return { error: `${rel} leaves the repository through a link` };
	const back = path.relative(base, real).split(path.sep).join("/");
	if (back !== rel && back.toLowerCase() === rel.toLowerCase()) return { error: `${rel} differs in letter case from ${back} on disk` };
	return { abs };
}

/**
 * The error main would report for a path the fast path resolved, or undefined. The fast path skips realpath, so
 * when a later read fails, realpath runs once as main runs it: a path realpath cannot open (a read-denied file on
 * Windows) is `missing:` there, not the read error. Called only after a failure, so it costs nothing on success.
 */
function resolveErrorAfterFastPath(root, rel, found) {
	return found.realAbs === undefined ? undefined : resolveUnder(root, rel).error;
}

/** The files of a folder as `name -> sha256` (a folder is `name/ -> ""`), refusing a link inside. */
function readFolder(abs, rel, ctx, realAbs, needHashes = true) {
	const files = needHashes ? new Map() : undefined;
	const walk = (dir, realDir, prefix) => {
		let dirents;
		if (ctx && realDir !== undefined) {
			const info = readDirCached(realDir, ctx);
			dirents = info !== null ? sortedDirents(info) : fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		} else dirents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const d of dirents) {
			const name = d.name;
			const full = path.join(dir, name);
			let isSym = d.isSymbolicLink();
			let isDir = d.isDirectory();
			if (!isSym && !isDir && !d.isFile()) {
				const st = fs.lstatSync(full);
				isSym = st.isSymbolicLink();
				isDir = st.isDirectory();
			}
			if (isSym) throw new Error(`${rel} holds a link: ${prefix}${name}`);
			if (isDir) {
				if (files) files.set(`${prefix}${name}/`, "");
				walk(full, realDir !== undefined ? path.join(realDir, name) : undefined, `${prefix}${name}/`);
			} else if (files) files.set(`${prefix}${name}`, hashNormalizedBytes(fs.readFileSync(full), ctx));
			// read it as main does: an access check does not see Windows ACLs, sharing locks or the 2 GiB limit
			else fs.readFileSync(full);
		}
	};
	walk(abs, realAbs, "");
	return files;
}

/** The lines from the first line starting with `from` up to the first later line starting with `to`. */
export function extractSection(text, from, to) {
	const lines = text.split("\n");
	let start = -1;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].startsWith(from)) {
			start = i;
			break;
		}
	}
	if (start < 0) return { error: `no line starts with ${JSON.stringify(from)}` };
	let end = lines.length;
	if (to !== undefined) {
		let found = -1;
		for (let i = start + 1; i < lines.length; i++) {
			if (lines[i].startsWith(to)) {
				found = i;
				break;
			}
		}
		if (found < 0) return { error: `no line after the start begins with ${JSON.stringify(to)}` };
		end = found;
	}
	while (end > start && lines[end - 1] === "") end--;
	return { text: `${lines.slice(start, end).join("\n")}\n` };
}

function ensureSideText(sideRes) {
	if (sideRes.rawBuf === undefined) return;
	const norm = normalizeBytes(sideRes.rawBuf);
	if (typeof norm === "string") sideRes.text = norm;
	sideRes.rawBuf = undefined;
}

function readSideInternal(root, side, ctx, mode, keepBuf) {
	const spec = typeof side === "string" ? { path: side } : side;
	const found = resolveUnder(root, spec.path, ctx);
	if (found.error) return { error: found.error };
	const res = readResolvedSide(spec, found, ctx, mode, keepBuf);
	if (res.error === undefined) return res;
	const resolveError = resolveErrorAfterFastPath(root, spec.path, found);
	return resolveError === undefined ? res : { error: resolveError };
}

function readResolvedSide(spec, found, ctx, mode, keepBuf) {
	try {
		const isDir = found.isDirectory !== undefined ? found.isDirectory : fs.statSync(found.abs).isDirectory();
		if (isDir) {
			if (spec.from !== undefined) return { error: `${spec.path} is a folder; from/to need a file` };
			if (mode === "exists") {
				readFolder(found.abs, spec.path, ctx, found.realAbs, false);
				return {};
			}
			const files = readFolder(found.abs, spec.path, ctx, found.realAbs, true);
			return { digest: sha256([...files].map(([name, digest]) => `${name}\0${digest}`).join("\n")), files };
		}
		if (mode === "exists" && spec.from === undefined) {
			fs.readFileSync(found.abs); // as main: an access check does not see Windows ACLs, sharing locks or the 2 GiB limit
			return {};
		}
		const buf = fs.readFileSync(found.abs);
		if (mode === "digest" && spec.from === undefined) {
			const digest = hashNormalizedBytes(buf, ctx);
			return keepBuf ? { digest, rawBuf: buf } : { digest };
		}
		const norm = normalizeBytes(buf);
		if (typeof norm !== "string") {
			if (spec.from !== undefined) return { error: `${spec.path} is not text; from/to need a text file` };
			return { digest: sha256(norm) };
		}
		if (spec.from === undefined) return { text: norm, digest: sha256(norm) };
		const sec = extractSection(norm, spec.from, spec.to);
		if (sec.error) return { error: `${spec.path}: ${sec.error}` };
		return { text: sec.text, digest: sha256(sec.text) };
	} catch (err) {
		return { error: message(err) };
	}
}

/**
 * Reads one side of an entry: `{ text, digest }` for a file or a block (digest = sha256 of the normalized
 * text), `{ digest, files }` for a folder (digest of its sorted file list with each file's hash) or for a
 * file that is not text, or `{ error }`.
 */
export function readSide(root, side) {
	return readSideInternal(root, side, undefined, "full", false);
}

const sidePath = (side) => (typeof side === "string" ? side : side.path);

/**
 * The line a text without a final newline ends in, so that "a\nb" and "a\nb\n" differ in the diff. It holds a
 * newline, which no real line can, so no file can contain it as a line of its own.
 */
const NO_EOL = "\n(no newline at end of file)";

/** The lines of a text: its final newline is not a line, a missing one is the NO_EOL line. */
function toLines(text) {
	const parts = text.split("\n");
	if (parts[parts.length - 1] === "") parts.pop();
	else parts.push(NO_EOL);
	return parts;
}

/**
 * The hunks that differ between two texts: `{ aLine, bLine, a: [lines], b: [lines], before, after }` each, in
 * file order. A hunk is a run of changed lines with no common line inside (common start and end are cut off
 * first, then a longest-common-subsequence diff of what is left); `before` and `after` are the common lines
 * just above and below it, or null at the start or end of the file. A moved line is two hunks.
 */
export function diffHunks(aText, bText) {
	const a = toLines(aText);
	const b = toLines(bText);
	let lo = 0;
	while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
	let ea = a.length;
	let eb = b.length;
	while (ea > lo && eb > lo && a[ea - 1] === b[eb - 1]) {
		ea--;
		eb--;
	}
	const n = ea - lo;
	const m = eb - lo;
	if ((n + 1) * (m + 1) > MAX_DIFF_CELLS) throw new Error(`files differ in too many lines to compare (${n} x ${m})`);
	// lcs[i][j] = length of the longest common run of a[lo+i..] and b[lo+j..]
	const w = m + 1;
	const lcs = new Uint32Array((n + 1) * w);
	for (let i = n - 1; i >= 0; i--)
		for (let j = m - 1; j >= 0; j--) lcs[i * w + j] = a[lo + i] === b[lo + j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
	const hunks = [];
	let cur;
	let lastCommon = lo > 0 ? a[lo - 1] : null;
	const open = (i, j) => {
		cur ??= { aLine: lo + i + 1, bLine: lo + j + 1, a: [], b: [], before: lastCommon, after: null };
		return cur;
	};
	const close = (after) => {
		if (cur) {
			cur.after = after;
			hunks.push(cur);
		}
		cur = undefined;
	};
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[lo + i] === b[lo + j]) {
			close(a[lo + i]);
			lastCommon = a[lo + i];
			i++;
			j++;
		} else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) {
			open(i, j).a.push(a[lo + i]);
			i++;
		} else {
			open(i, j).b.push(b[lo + j]);
			j++;
		}
	}
	for (; i < n; i++) open(i, j).a.push(a[lo + i]);
	for (; j < m; j++) open(i, j).b.push(b[lo + j]);
	close(ea < a.length ? a[ea] : null);
	return hunks;
}

const hunkKey = (pi, agy, before, after) => JSON.stringify([pi, agy, before, after]);
const lineList = (lines) => JSON.stringify(clip(lines.join(" ⏎ ")));
/** Where a hunk sits, as its two neighbour lines (long ones are shown up to 240 characters, so a change near the end of one is visible). */
const around = (before, after) => ` (between ${before === null ? "the file start" : JSON.stringify(clip(before, 240))} and ${after === null ? "the file end" : JSON.stringify(clip(after, 240))})`;

/** A parsed allow file `{ reason, hunks: [{ pi: [lines], agy: [lines], before, after, why }] }`, or `{ error }`. */
export function parseAllow(raw) {
	let data;
	try {
		data = JSON.parse(raw);
	} catch {
		return { error: "not valid JSON" };
	}
	if (!isObject(data) || typeof data.reason !== "string" || data.reason.trim() === "" || !Array.isArray(data.hunks)) return { error: "needs a reason and a hunks array" };
	for (const key of Object.keys(data)) if (key !== "reason" && key !== "hunks") return { error: `unknown field ${JSON.stringify(key)}` };
	const oneLine = (t) => t === NO_EOL || (typeof t === "string" && !t.includes("\0") && !t.includes("\n") && !t.includes("\r"));
	const oneLines = (v) => Array.isArray(v) && v.every(oneLine);
	const neighbour = (v) => v === null || oneLine(v);
	for (const [i, h] of data.hunks.entries()) {
		if (!isObject(h) || !oneLines(h.pi) || !oneLines(h.agy) || h.pi.length + h.agy.length === 0 || typeof h.why !== "string" || h.why.trim() === "")
			return { error: `hunks[${i}] needs pi and agy arrays of one-line strings (not both empty) and a why` };
		if (!neighbour(h.before) || !neighbour(h.after)) return { error: `hunks[${i}] needs before and after: the common line just above and below the hunk, or null at the start or end of the file` };
		for (const key of Object.keys(h)) if (!["pi", "agy", "before", "after", "why"].includes(key)) return { error: `hunks[${i}] has an unknown field ${JSON.stringify(key)}` };
		if (JSON.stringify(h.pi) === JSON.stringify(h.agy)) return { error: `hunks[${i}] lists the same lines on both sides, which is no difference` };
	}
	return { allow: data };
}

/**
 * Checks the hunks of the pi text and the agy text against the allow list: they must be the listed hunks,
 * with the same neighbours, in the same order. A differing hunk that is not listed fails, a listed hunk
 * that no longer exists fails (so the list shrinks with the difference), and so does the same hunks in
 * another order. Returns problems, one per line.
 */
export function adaptedProblems(id, piText, agyText, allow) {
	let hunks;
	try {
		hunks = diffHunks(piText, agyText);
	} catch (err) {
		return [`${id}: ${message(err)}`];
	}
	const actual = hunks.map((h) => hunkKey(h.a, h.b, h.before, h.after));
	const listed = allow.hunks.map((h) => hunkKey(h.pi, h.agy, h.before, h.after));
	if (actual.length === listed.length && actual.every((k, i) => k === listed[i])) return [];
	const budget = new Map();
	for (const key of listed) budget.set(key, (budget.get(key) ?? 0) + 1);
	const extra = [];
	for (const [i, h] of hunks.entries()) {
		const left = budget.get(actual[i]) ?? 0;
		if (left > 0) budget.set(actual[i], left - 1);
		else extra.push(`pi line ${h.aLine} ${lineList(h.a)} / agy line ${h.bLine} ${lineList(h.b)}${around(h.before, h.after)}`);
	}
	const problems = [];
	if (extra.length > 0) problems.push(`${id}: ${extra.length} differing hunk(s) are not in ${ALLOW_DIR}/${id}.allow: ${extra.slice(0, 3).join("; ")}${extra.length > 3 ? "; ..." : ""}`);
	const stale = [];
	for (const [key, left] of budget) {
		if (left <= 0) continue;
		const [pi, agy, before, after] = JSON.parse(key);
		stale.push(`pi ${lineList(pi)} / agy ${lineList(agy)}${around(before, after)}`);
	}
	if (stale.length > 0) problems.push(`${id}: ${ALLOW_DIR}/${id}.allow lists ${stale.length} hunk(s) that no longer differ: ${stale.slice(0, 3).join("; ")}${stale.length > 3 ? "; ..." : ""}`);
	if (extra.length === 0 && stale.length === 0) problems.push(`${id}: ${ALLOW_DIR}/${id}.allow lists the hunks in another order than they occur in the files`);
	return problems;
}

/** The platform of a repository from its package.json name, or undefined. */
export function platformOf(root) {
	try {
		const name = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).name;
		return name === "xiegent-agy" ? "agy" : name === "xiegent" ? "pi" : undefined;
	} catch {
		return undefined;
	}
}

function loadManifest(root, ctx) {
	const file = readText(root, MANIFEST_PATH, ctx);
	if (file.error) return { error: file.missing ? `${MANIFEST_PATH} is missing` : file.error };
	let manifest;
	try {
		manifest = JSON.parse(file.text);
	} catch {
		return { error: `${MANIFEST_PATH} is not valid JSON` };
	}
	const problems = manifestProblems(manifest);
	return problems.length > 0 ? { error: problems.join("\n") } : { manifest };
}

/** A text file of the repository: `{ text }`, `{ error, missing: true }` when absent, or `{ error }` (a link out, not text). */
function readText(root, rel, ctx) {
	const key = ctx ? `${root}\0${rel}` : undefined;
	if (ctx && ctx.textCache.has(key)) return ctx.textCache.get(key);
	const found = resolveUnder(root, rel, ctx);
	let res;
	if (found.error) res = { error: found.error, missing: found.error.startsWith("missing:") };
	else {
		try {
			const norm = normalizeBytes(fs.readFileSync(found.abs));
			res = typeof norm === "string" ? { text: norm } : { error: `${rel} is not text` };
		} catch (err) {
			res = { error: message(err) };
		}
		const resolveError = res.error === undefined ? undefined : resolveErrorAfterFastPath(root, rel, found);
		if (resolveError !== undefined) res = { error: resolveError, missing: resolveError.startsWith("missing:") };
	}
	if (ctx) ctx.textCache.set(key, res);
	return res;
}

function listAllowIds(root, ctx) {
	if (ctx && ctx.allowIdsCache.has(root)) return ctx.allowIdsCache.get(root);
	let ids;
	const plain = resolvePlainDir(root, ALLOW_DIR, ctx);
	if (plain !== null) {
		const info = readDirCached(plain, ctx);
		ids = info === null ? [] : info.raw.filter((d) => d.name.endsWith(".allow")).map((d) => d.name.slice(0, -".allow".length)).sort();
	} else {
		try {
			ids = fs.readdirSync(path.join(root, ...ALLOW_DIR.split("/"))).filter((n) => n.endsWith(".allow")).map((n) => n.slice(0, -".allow".length)).sort();
		} catch {
			ids = [];
		}
	}
	if (ctx) ctx.allowIdsCache.set(root, ids);
	return ids;
}

/** The paths a coverage rule asks to be listed: files with an extension below `dir`, or the folders / files directly in it. A link is always an item. */
function coverageItems(root, c, ctx) {
	const out = [];
	const plainBase = resolvePlainDir(root, c.dir, ctx);
	const read = (rel, realDir) => {
		if (ctx && realDir !== null) {
			const info = readDirCached(realDir, ctx);
			return info === null ? [] : info.raw;
		}
		try {
			return fs.readdirSync(path.join(root, ...rel.split("/")), { withFileTypes: true });
		} catch {
			return [];
		}
	};
	if (c.ext === undefined) {
		// A link is an item whatever it points at: Dirent says a link is neither a file nor a folder, and a link
		// that no entry lists must not slip through (git can commit one). readSide refuses a listed link that leaves the repository.
		for (const d of read(c.dir, plainBase)) if (d.isSymbolicLink() || (c.folders ? d.isDirectory() : d.isFile())) out.push(`${c.dir}/${d.name}`);
		return out.sort();
	}
	const walk = (rel, realDir) => {
		for (const d of read(rel, realDir)) {
			const child = `${rel}/${d.name}`;
			if (d.isSymbolicLink()) out.push(child); // never followed, always an item, whatever its name
			else if (d.isDirectory()) walk(child, realDir !== null ? path.join(realDir, d.name) : null);
			else if (d.isFile() && d.name.endsWith(c.ext)) out.push(child);
		}
	};
	walk(c.dir, plainBase);
	return out;
}

/** The sentence part for what a coverage rule lists. */
const coverageWhat = (c) => (c.ext !== undefined ? `${c.ext} file(s)` : c.folders ? "folder(s)" : "file(s)");

/** The path an entry has in `platform`'s repository, or undefined when it has none there (a platform-only entry of the other platform). */
function entryPath(e, platform) {
	if (e.kind === "platform-only") return e.platform === platform ? e.path : undefined;
	return sidePath(e[platform]);
}

function checkContractsFile(root, failures, ctx) {
	const file = readText(root, ROLE_CONTRACTS_PATH, ctx);
	if (file.error) {
		failures.push(file.missing ? `${ROLE_CONTRACTS_PATH} is missing` : `${ROLE_CONTRACTS_PATH}: ${file.error}`);
		return;
	}
	let data;
	try {
		data = JSON.parse(file.text);
	} catch {
		failures.push(`${ROLE_CONTRACTS_PATH} is not valid JSON`);
		return;
	}
	if (!isObject(data) || data.version !== 1 || !isObject(data.roles) || Object.keys(data).length !== 2) {
		failures.push(`${ROLE_CONTRACTS_PATH} must be { version: 1, roles: { <role>: [lines] } }`);
		return;
	}
	for (const [role, lines] of Object.entries(data.roles)) {
		if (!Array.isArray(lines) || lines.length === 0 || lines.some((l) => typeof l !== "string" || l.trim() === "" || l.includes("\n"))) failures.push(`${ROLE_CONTRACTS_PATH}: ${role} must be a non-empty array of one-line strings`);
		else if (new Set(lines).size !== lines.length) failures.push(`${ROLE_CONTRACTS_PATH}: ${role} repeats a contract line`);
	}
}

function isFolder(p) {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function entryReadMode(kind, side) {
	const hasFrom = typeof side === "object" && side.from !== undefined;
	if (hasFrom) return "full";
	return kind === "same" || kind === "adapted" ? "digest" : "exists";
}

/**
 * Runs the check. `root` is this repository, `sibling` the other one (optional). Returns
 * `{ ok, failures, warnings, unverified, compared, entries }`; nothing is printed or exited here.
 */
export function runParity({ root, platform, sibling, strictCoverage = false }) {
	const failures = [];
	const warnings = [];
	const unverified = [];
	const me = platform ?? platformOf(root);
	if (!me) return { ok: false, failures: ["cannot tell the platform: pass --platform pi|agy or run in a repository named xiegent or xiegent-agy"], warnings, unverified, compared: false, entries: 0 };
	const ctx = createContext();
	const loaded = loadManifest(root, ctx);
	if (loaded.error) return { ok: false, failures: loaded.error.split("\n"), warnings, unverified, compared: false, entries: 0 };
	const { manifest } = loaded;
	checkContractsFile(root, failures, ctx);

	const hasSibling = sibling !== undefined;
	const localSides = hasSibling ? new Map() : undefined;
	for (const e of manifest.entries) {
		if (e.kind === "platform-only" && e.platform !== me) continue;
		const side = e.kind === "platform-only" ? e.path : e[me];
		const mode = entryReadMode(e.kind, side);
		const mine = readSideInternal(root, side, ctx, mode, hasSibling && mode === "digest");
		if (localSides) localSides.set(e, mine);
		if (mine.error) {
			failures.push(`${e.id}: ${me} side: ${mine.error}`);
			continue;
		}
		const pinned = e.kind === "same" ? e.sha256 : e.kind === "adapted" ? e[`${me}Sha256`] : undefined;
		if (pinned !== undefined && mine.digest !== pinned)
			failures.push(`${e.id}: ${sidePath(e[me])} changed since the manifest was written; run parity:check -- --update to pin this repository's side`);
		if (e.kind === "adapted") {
			const file = readText(root, `${ALLOW_DIR}/${e.id}.allow`, ctx);
			const parsed = file.error ? { error: file.missing ? "file is missing" : file.error } : parseAllow(file.text);
			ctx.allowCache.set(e.id, parsed);
			if (parsed.error) failures.push(`${e.id}: ${ALLOW_DIR}/${e.id}.allow: ${parsed.error}`);
		}
	}
	const listed = new Set(manifest.entries.filter((e) => e.kind === "adapted").map((e) => e.id));
	for (const id of listAllowIds(root, ctx)) if (!listed.has(id)) failures.push(`${ALLOW_DIR}/${id}.allow has no adapted entry in the manifest`);

	// An item is listed when an entry has its path, or the path of a folder above it.
	const covered = new Set(manifest.entries.map((e) => entryPath(e, me)).filter((p) => p !== undefined));
	const isListed = (p) => {
		for (let at = p; ; at = at.slice(0, at.lastIndexOf("/"))) {
			if (covered.has(at)) return true;
			if (!at.includes("/")) return false;
		}
	};
	for (const c of manifest.coverage?.[me] ?? []) {
		const dirCheck = resolveUnder(root, c.dir, ctx);
		if (dirCheck.error) {
			(strictCoverage ? failures : warnings).push(`coverage.${me}: ${c.dir}/ is not a folder (${dirCheck.error})`);
			continue;
		}
		if (!isFolder(dirCheck.abs)) {
			(strictCoverage ? failures : warnings).push(`coverage.${me}: ${c.dir}/ is not a folder`);
			continue;
		}
		const loose = coverageItems(root, c, ctx).filter((f) => !isListed(f));
		if (loose.length > 0) (strictCoverage ? failures : warnings).push(`${loose.length} ${coverageWhat(c)} under ${c.dir}/ are not in the manifest: ${loose.slice(0, 5).join(", ")}${loose.length > 5 ? ", ..." : ""}`);
	}

	let compared = false;
	if (hasSibling) {
		const sibIsFolder = isFolder(sibling);
		const sibPlatform = sibIsFolder ? platformOf(sibling) : undefined;
		if (!sibIsFolder) failures.push(`--sibling ${sibling} is not a folder`);
		else if (sibPlatform === undefined) failures.push(`--sibling ${sibling} is not a ${other(me)} repository (its package.json name is not ${other(me) === "agy" ? "xiegent-agy" : "xiegent"})`);
		else if (sibPlatform === me) failures.push(`--sibling is another ${me} repository; pass the ${other(me)} one`);
		else if (!fs.existsSync(path.join(sibling, MANIFEST_PATH))) unverified.push(`미확인: 형제 저장소 비교 못 함 (the ${other(me)} repository has no ${MANIFEST_PATH} yet)`);
		else {
			compared = true;
			compareSibling({ root, sibling, me, manifest, failures, ctx, localSides });
		}
	}
	return { ok: failures.length === 0, failures, warnings, unverified, compared, entries: manifest.entries.length };
}

function compareSibling({ root, sibling, me, manifest, failures, ctx, localSides }) {
	const you = other(me);
	const both = (rel) => [readText(root, rel, ctx), readText(sibling, rel, ctx)];
	const gone = (r) => r.error !== undefined && r.missing === true;
	for (const rel of PAIRED_FILES) {
		const [a, b] = both(rel);
		if (gone(a) && gone(b)) continue;
		if (gone(a) || gone(b)) failures.push(`${rel}: only the ${gone(a) ? you : me} repository has it`);
		else if (a.error || b.error) failures.push(`${rel}: ${a.error ? `${me} side: ${a.error}` : `${you} side: ${b.error}`}`);
		else if (a.text !== b.text) failures.push(rel === MANIFEST_PATH ? `${rel}: differs between the repositories (${manifestDelta(a.text, b.text)})` : `${rel}: differs between the repositories`);
	}
	for (const id of new Set([...listAllowIds(root, ctx), ...listAllowIds(sibling, ctx)])) {
		const rel = `${ALLOW_DIR}/${id}.allow`;
		const [a, b] = both(rel);
		if (gone(a) || gone(b)) failures.push(`${rel}: only the ${gone(a) ? you : me} repository has it`);
		else if (a.error || b.error) failures.push(`${rel}: ${a.error ?? b.error}`);
		else if (a.text !== b.text) failures.push(`${rel}: differs between the repositories`);
	}
	for (const e of manifest.entries) {
		if (e.kind === "platform-only") {
			// The owner's side is checked locally; here the other repository must not have the same path, or it is no longer one-sided.
			if (e.platform === me) {
				const ownerSide = localSides.get(e);
				if (!ownerSide.error && !readSideInternal(sibling, e.path, ctx, "exists", false).error)
					failures.push(`${e.id}: ${e.path} exists in both repositories; list it as same, adapted or independent, not platform-only`);
			} else {
				const ownerSide = readSideInternal(sibling, e.path, ctx, "exists", false);
				if (ownerSide.error) failures.push(`${e.id}: ${you} side: ${ownerSide.error}`);
				else if (!readSideInternal(root, e.path, ctx, "exists", false).error)
					failures.push(`${e.id}: ${e.path} exists in both repositories; list it as same, adapted or independent, not platform-only`);
			}
			continue;
		}
		const youMode = entryReadMode(e.kind, e[you]);
		const sides = {
			[me]: localSides.get(e),
			[you]: readSideInternal(sibling, e[you], ctx, youMode, youMode === "digest"),
		};
		// An error on this repository's own side is already reported by the local check above.
		if (sides[you].error) failures.push(`${e.id}: ${you} side: ${sides[you].error}`);
		if (sides.pi.error || sides.agy.error) continue;
		if (e.kind === "independent") continue;
		if (e.kind === "same") {
			if (sides.pi.digest !== sides.agy.digest) {
				ensureSideText(sides.pi);
				ensureSideText(sides.agy);
				failures.push(`${e.id}: pi and agy differ${difference(sides.pi, sides.agy)}`);
			} else if (sides[you].digest !== e.sha256) failures.push(`${e.id}: the ${you} side no longer matches the manifest sha256`);
			continue;
		}
		if (sides[you].digest !== e[`${you}Sha256`]) failures.push(`${e.id}: the ${you} side no longer matches the manifest ${you}Sha256`);
		let parsed = ctx.allowCache.get(e.id);
		if (parsed === undefined) {
			const file = readText(root, `${ALLOW_DIR}/${e.id}.allow`, ctx);
			parsed = file.error ? { error: file.error } : parseAllow(file.text);
		}
		if (parsed.error) continue; // already reported by the local check
		ensureSideText(sides.pi);
		ensureSideText(sides.agy);
		if (sides.pi.text === undefined || sides.agy.text === undefined) failures.push(`${e.id}: an adapted entry must be a text file or a block, not a folder`);
		else failures.push(...adaptedProblems(e.id, sides.pi.text, sides.agy.text, parsed.allow));
	}
}

/** Where two same sides differ, for the failure line: the first differing line, or the files of a folder. */
function difference(piSide, agySide) {
	if (piSide.files && agySide.files) {
		const names = [...new Set([...piSide.files.keys(), ...agySide.files.keys()])].sort();
		const changed = names.filter((n) => piSide.files.has(n) && agySide.files.has(n) && piSide.files.get(n) !== agySide.files.get(n));
		const onlyPi = names.filter((n) => !agySide.files.has(n));
		const onlyAgy = names.filter((n) => !piSide.files.has(n));
		const parts = [];
		if (changed.length > 0) parts.push(`changed: ${changed.slice(0, 4).join(", ")}${changed.length > 4 ? ", ..." : ""}`);
		if (onlyPi.length > 0) parts.push(`only in pi: ${onlyPi.slice(0, 4).join(", ")}${onlyPi.length > 4 ? ", ..." : ""}`);
		if (onlyAgy.length > 0) parts.push(`only in agy: ${onlyAgy.slice(0, 4).join(", ")}${onlyAgy.length > 4 ? ", ..." : ""}`);
		return parts.length > 0 ? ` (${parts.join("; ")})` : "";
	}
	if (piSide.text === undefined || agySide.text === undefined) return "";
	const a = piSide.text.split("\n");
	const b = agySide.text.split("\n");
	const n = Math.max(a.length, b.length);
	for (let i = 0; i < n; i++) if (a[i] !== b[i]) return ` (first difference at line ${i + 1}: pi ${JSON.stringify(clip(a[i] ?? "<end>"))} / agy ${JSON.stringify(clip(b[i] ?? "<end>"))})`;
	return "";
}

/** Which entry ids differ between two manifest texts, for the failure line. */
function manifestDelta(a, b) {
	try {
		const ea = new Map(JSON.parse(a).entries.map((e) => [e.id, JSON.stringify(e)]));
		const eb = new Map(JSON.parse(b).entries.map((e) => [e.id, JSON.stringify(e)]));
		const ids = [...new Set([...ea.keys(), ...eb.keys()])].filter((id) => ea.get(id) !== eb.get(id));
		return ids.length > 0 ? `entries that differ: ${ids.slice(0, 8).join(", ")}${ids.length > 8 ? ", ..." : ""}` : "same entries, other fields";
	} catch {
		return "one is not valid JSON";
	}
}

/**
 * Without `sibling`, rewrites only this repository's hashes (`sha256` of a `same` entry, `<me>Sha256` of an
 * `adapted` one) from this checkout: the other repository is archived, so nothing is compared. Nothing is
 * written when a side cannot be read.
 * With `sibling`, rewrites the hashes of the local manifest from the two checkouts. Nothing is written when any entry is
 * refused: a `same` entry whose sides differ, or an `adapted` entry whose differing hunks are not exactly
 * the ones its allow file lists. So --update cannot hide a drift. Returns `{ changed, errors }`.
 */
export function updateManifest({ root, platform, sibling }) {
	const me = platform ?? platformOf(root);
	const ctx = createContext();
	const loaded = loadManifest(root, ctx);
	if (!me || loaded.error) return { changed: [], errors: [loaded.error ?? "cannot tell the platform"] };
	if (sibling === undefined) return updateOwnSide(root, me, loaded.manifest, ctx);
	const you = other(me);
	const sibPlatform = isFolder(sibling) ? platformOf(sibling) : undefined;
	if (sibPlatform === undefined) return { changed: [], errors: [`--sibling ${sibling} is not an xiegent repository`] };
	if (sibPlatform === me) return { changed: [], errors: [`--sibling is another ${me} repository`] };
	const errors = [];
	const changed = [];
	const next = structuredClone(loaded.manifest);
	for (const e of next.entries) {
		if (e.kind === "independent" || e.kind === "platform-only") continue;
		const meMode = entryReadMode(e.kind, e[me]);
		const youMode = entryReadMode(e.kind, e[you]);
		const mine = readSideInternal(root, e[me], ctx, meMode, meMode === "digest");
		const theirs = readSideInternal(sibling, e[you], ctx, youMode, youMode === "digest");
		if (mine.error || theirs.error) {
			errors.push(`${e.id}: ${mine.error ?? theirs.error}`);
			continue;
		}
		const sides = { [me]: mine, [you]: theirs };
		const before = JSON.stringify(e);
		if (e.kind === "same") {
			if (sides.pi.digest !== sides.agy.digest) {
				ensureSideText(sides.pi);
				ensureSideText(sides.agy);
				errors.push(`${e.id}: pi and agy differ${difference(sides.pi, sides.agy)}; make them equal first (or change the entry to adapted)`);
				continue;
			}
			e.sha256 = sides.pi.digest;
		} else {
			const file = readText(root, `${ALLOW_DIR}/${e.id}.allow`, ctx);
			const parsed = file.error ? { error: file.missing ? "file is missing" : file.error } : parseAllow(file.text);
			if (parsed.error) {
				errors.push(`${e.id}: ${ALLOW_DIR}/${e.id}.allow: ${parsed.error}`);
				continue;
			}
			ensureSideText(sides.pi);
			ensureSideText(sides.agy);
			if (sides.pi.text === undefined || sides.agy.text === undefined) {
				errors.push(`${e.id}: an adapted entry must be a text file or a block, not a folder`);
				continue;
			}
			const problems = adaptedProblems(e.id, sides.pi.text, sides.agy.text, parsed.allow);
			if (problems.length > 0) {
				errors.push(...problems);
				continue;
			}
			e.piSha256 = sides.pi.digest;
			e.agySha256 = sides.agy.digest;
		}
		if (JSON.stringify(e) !== before) changed.push(e.id);
	}
	if (errors.length === 0 && changed.length > 0) fs.writeFileSync(path.join(root, MANIFEST_PATH), `${JSON.stringify(next, null, 2)}\n`);
	return { changed, errors };
}

function updateOwnSide(root, me, manifest, ctx) {
	const errors = [];
	const changed = [];
	const next = structuredClone(manifest);
	for (const e of next.entries) {
		if (e.kind !== "same" && e.kind !== "adapted") continue;
		const mine = readSideInternal(root, e[me], ctx, entryReadMode(e.kind, e[me]), false);
		if (mine.error) {
			errors.push(`${e.id}: ${me} side: ${mine.error}`);
			continue;
		}
		const key = e.kind === "same" ? "sha256" : `${me}Sha256`;
		if (e[key] === mine.digest) continue;
		e[key] = mine.digest;
		changed.push(e.id);
	}
	if (errors.length === 0 && changed.length > 0) fs.writeFileSync(path.join(root, MANIFEST_PATH), `${JSON.stringify(next, null, 2)}\n`);
	return { changed, errors };
}

/** An allow-file skeleton for one adapted entry, with a TODO in each why; `{ error }` when it cannot be made. */
export function suggestAllow({ root, platform, sibling, id }) {
	const me = platform ?? platformOf(root);
	const ctx = createContext();
	const loaded = loadManifest(root, ctx);
	if (!me || loaded.error) return { error: loaded.error ?? "cannot tell the platform" };
	const e = loaded.manifest.entries.find((x) => x.id === id);
	if (!e) return { error: `no entry ${id}` };
	if (e.kind !== "adapted") return { error: `${id} is a ${e.kind} entry; an allow file belongs to an adapted one` };
	if (!isFolder(sibling)) return { error: `--sibling ${sibling} is not a folder` };
	if (platformOf(sibling) === me) return { error: `--sibling is another ${me} repository` };
	const sides = { [me]: readSideInternal(root, e[me], ctx, "full", false), [other(me)]: readSideInternal(sibling, e[other(me)], ctx, "full", false) };
	if (sides.pi.text === undefined || sides.agy.text === undefined) return { error: `${id}: ${sides.pi.error ?? sides.agy.error ?? "needs two text files"}` };
	let hunks;
	try {
		hunks = diffHunks(sides.pi.text, sides.agy.text);
	} catch (err) {
		return { error: `${id}: ${message(err)}` };
	}
	return { text: `${JSON.stringify({ reason: "TODO", hunks: hunks.map((h) => ({ pi: h.a, agy: h.b, before: h.before, after: h.after, why: "TODO" })) }, null, 2)}\n` };
}

function parseArgs(argv) {
	const opts = { strictCoverage: false, update: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--strict-coverage") opts.strictCoverage = true;
		else if (a === "--update") opts.update = true;
		else if (a === "--platform" || a === "--sibling" || a === "--root" || a === "--suggest-allow") {
			const v = argv[++i];
			if (v === undefined || v.startsWith("--")) return { error: `${a} needs a value` };
			opts[a === "--suggest-allow" ? "suggestId" : a.slice(2)] = v;
		} else return { error: `unknown argument ${JSON.stringify(a)}` };
	}
	if (opts.platform !== undefined && !PLATFORMS.includes(opts.platform)) return { error: "--platform must be pi or agy" };
	return { opts };
}

/** CLI entry. Returns the exit code and writes to `out` / `err`. */
export function main(argv, { out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s), here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..") } = {}) {
	const parsed = parseArgs(argv);
	if (parsed.error) {
		err(`parity: ${parsed.error}\n`);
		return 1;
	}
	const { opts } = parsed;
	const root = path.resolve(opts.root ?? here);
	const sibling = opts.sibling === undefined ? undefined : path.resolve(opts.sibling);
	const platform = opts.platform ?? platformOf(root);
	if (opts.suggestId !== undefined && sibling === undefined) {
		err("parity: --suggest-allow needs --sibling <other repo>\n");
		return 1;
	}
	if (opts.suggestId !== undefined) {
		const r = suggestAllow({ root, platform, sibling, id: opts.suggestId });
		if (r.error) {
			err(`parity: ${r.error}\n`);
			return 1;
		}
		out(r.text);
		return 0;
	}
	if (opts.update) {
		const r = updateManifest({ root, platform, sibling });
		for (const e of r.errors) err(`FAIL ${e}\n`);
		if (r.errors.length > 0) {
			err("parity: nothing written\n");
			return 1;
		}
		out(r.changed.length > 0 ? `parity: updated ${r.changed.length} entr${r.changed.length === 1 ? "y" : "ies"}: ${r.changed.join(", ")}${sibling === undefined ? " (this repository only)" : ""}\n` : "parity: manifest already current\n");
		return 0;
	}
	const r = runParity({ root, platform, sibling, strictCoverage: opts.strictCoverage });
	for (const w of r.warnings) out(`warn ${w}\n`);
	for (const u of r.unverified) out(`${u}\n`);
	for (const f of r.failures) err(`FAIL ${f}\n`);
	if (!r.ok) {
		err(`parity: ${r.failures.length} failure(s)\n`);
		return 1;
	}
	out(`parity: ok (${r.entries} entries${r.compared ? ", compared with the sibling repository" : ", this repository only"})\n`);
	return 0;
}

/** True when this file is the program being run, also when it was started through a link or a junction. */
function isEntryPoint() {
	try {
		return process.argv[1] !== undefined && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isEntryPoint()) process.exitCode = main(process.argv.slice(2));
