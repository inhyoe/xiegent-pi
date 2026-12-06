/**
 * Path identity for the write guard: resolves a tool path argument exactly the
 * way pi's write tool does (`resolveToCwd` in its path-utils, built on
 * `resolvePath`/`normalizePath` in dist/utils/paths.js), then classifies the
 * resolved target through `fs.realpathSync.native` + `fs.statSync`. The
 * identity key is the realpath result verbatim (no case or unicode folding):
 * a mismatch can only over-block, never let an unseen file through.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isUnreachableNetworkPath, type Reachable } from "../guardrails/network.ts";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Thrown only when `fileURLToPath` rejects a `file://` spelling in
 * `resolvePiToolPath` — including `URIError` for bad percent escapes
 * (`file:///foo%ZZ`), which carries no `.code`. The write tool fails on the
 * same input, so the guard lets these through instead of failing closed.
 */
export class MalformedFileUrlError extends Error {
	readonly cause: unknown;
	constructor(cause: unknown) {
		super("malformed file:// URL");
		this.name = "MalformedFileUrlError";
		this.cause = cause;
	}
}

/** Convert Git Bash, MSYS, Cygwin, and WSL drive paths the way pi's `normalizeWindowsShellPath` does. */
function normalizeWindowsShellPath(filePath: string): string {
	if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
	const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!match) return filePath;
	const suffix = match[2]?.replaceAll("/", "\\");
	return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

/**
 * Resolves `raw` against `cwd` with pi's write-tool steps, in order:
 * (a) unicode spaces become ASCII spaces, (b) one leading `@` is stripped,
 * (c) on win32 `/c/…`, `/mnt/c/…`, `/cygdrive/c/…` become `C:\…`,
 * (d) `~`, `~/` (and `~\` on win32) expand to the home dir,
 * (e) `file://` goes through `fileURLToPath` (a malformed URL throws, the
 * caller decides), (f) absolute results resolve alone, the rest against the
 * normalized base dir. Never trims. Every path operation goes through the
 * `opts.platform` path module (win32 vs posix) so tests can drive win32
 * shapes on any host; `opts.home` is the home used by (d).
 */
export function resolvePiToolPath(raw: string, cwd: string, opts?: { platform?: NodeJS.Platform; home?: string }): string {
	const isWin = (opts?.platform ?? process.platform) === "win32";
	const p = isWin ? path.win32 : path.posix;
	const home = opts?.home ?? os.homedir();

	const normalize = (input: string, toolInput: boolean): string => {
		let normalized = input;
		if (toolInput) {
			normalized = normalized.replace(UNICODE_SPACES, " ");
			if (normalized.startsWith("@")) normalized = normalized.slice(1);
		}
		if (isWin) normalized = normalizeWindowsShellPath(normalized);
		if (normalized === "~") return home;
		if (normalized.startsWith("~/") || (isWin && normalized.startsWith("~\\"))) {
			return p.join(home, normalized.slice(2));
		}
		if (normalized.startsWith("file://")) {
			try {
				return fileURLToPath(normalized, { windows: isWin });
			} catch (e) {
				throw new MalformedFileUrlError(e);
			}
		}
		return normalized;
	};

	const normalized = normalize(raw, true);
	const normalizedBaseDir = normalize(cwd, false);
	return p.isAbsolute(normalized) ? p.resolve(normalized) : p.resolve(normalizedBaseDir, normalized);
}

export type ClassifyResult =
	| { kind: "file"; key: string }
	| { kind: "absent" }
	| { kind: "other" }
	| { kind: "invalid" }
	| { kind: "unreadable" };

function errorCode(e: unknown): string | undefined {
	if (e !== null && (typeof e === "object" || typeof e === "function")) {
		const code = (e as { code?: unknown }).code;
		if (typeof code === "string") return code;
	}
	return undefined;
}

const isAbsentError = (e: unknown): boolean => errorCode(e) === "ENOENT" || errorCode(e) === "ENOTDIR";

/**
 * Classifies one resolved absolute path. Total function: it never throws.
 * `opts.mode` is required — "check" (the blocking side) merges a win32 ADS
 * spelling (`f:stream`, `f::$DATA`) onto its base file, "fill" (the side
 * that records what was read) never credits an ADS read to the base file.
 * Only `invalid` (empty, NUL, or over 32,767 chars — the tool itself rejects
 * those) and `absent`/`other` pass a write; every other filesystem failure
 * is `unreadable`, which the guard blocks (fail closed).
 */
export function classifyTarget(
	abs: string,
	opts: { mode: "check" | "fill"; platform?: NodeJS.Platform; realpath?: (p: string) => string; stat?: (p: string) => fs.Stats; reachable?: Reachable },
): ClassifyResult {
	// (0) Argument validation, before any syscall.
	if (typeof abs !== "string" || abs === "" || abs.includes("\0") || abs.length > 32767) return { kind: "invalid" };
	if (opts === null || typeof opts !== "object" || (opts.mode !== "check" && opts.mode !== "fill")) return { kind: "unreadable" };

	// (1) win32 ADS: after an optional `\\?\UNC\`, `\\?\`, or `\\.\` prefix and
	// one optional drive colon, any other `:` anywhere names a stream.
	let target = abs;
	if ((opts.platform ?? process.platform) === "win32") {
		let prefixLen = 0;
		if (abs.startsWith("\\\\?\\UNC\\")) prefixLen = 8;
		else if (abs.startsWith("\\\\?\\") || abs.startsWith("\\\\.\\")) prefixLen = 4;
		const rest = abs.slice(prefixLen);
		const searchFrom = /^[A-Za-z]:/.test(rest) ? 2 : 0;
		const colon = rest.indexOf(":", searchFrom);
		if (colon !== -1) {
			if (opts.mode === "fill") return { kind: "other" };
			const baseRest = rest.slice(0, colon);
			if (baseRest === "" || /^[A-Za-z]:$/.test(baseRest)) return { kind: "other" };
			target = abs.slice(0, prefixLen + colon);
		}
	}

	// A path on another host that does not answer in time is never opened: a synchronous call has no time limit and such a host holds
	// it for about 20 seconds. Nothing is known about it, so a write passes (what an absent file does) and a read credits nothing.
	if (isUnreachableNetworkPath(abs, opts.reachable)) return { kind: opts.mode === "check" ? "absent" : "other" };

	const realpath = opts.realpath ?? fs.realpathSync.native;
	const stat = opts.stat ?? fs.statSync;
	const byStat = (statPath: string, key: string): ClassifyResult => {
		let st: fs.Stats;
		try {
			st = stat(statPath);
		} catch (e) {
			return isAbsentError(e) ? { kind: "absent" } : { kind: "unreadable" };
		}
		let isFile: unknown;
		try {
			isFile = st.isFile();
		} catch {
			return { kind: "unreadable" };
		}
		if (isFile === true) return { kind: "file", key };
		if (isFile === false) return { kind: "other" };
		return { kind: "unreadable" };
	};

	// (2)–(4) realpath first; ENOENT/ENOTDIR is absent, any other realpath
	// failure falls back to stat on the unresolved target.
	let rp: string;
	try {
		rp = realpath(target);
	} catch (e) {
		if (isAbsentError(e)) return { kind: "absent" };
		return byStat(target, target);
	}
	return byStat(rp, rp);
}
