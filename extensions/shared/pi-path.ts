/**
 * The place a path given to pi's file tools names, as pi 1.11 and later resolve it (read from 1.12.0:
 * dist/core/tools/path-utils.js and dist/utils/paths.js, which pi does not export). A path is taken as written: a leading
 * `@` and Unicode spaces are part of the name. `write` uses that place; `read`, `edit`, `grep`, `find` and `ls` take the
 * first of its other spellings that exists. Before 1.11 every tool dropped one leading `@` and turned Unicode spaces into
 * plain ones first; the pi that runs this process decides. The guards that judge a tool's path resolve it here, so they
 * judge the file the tool opens (design-gate does not yet). No pi imports.
 */
import { existsSync, lstatSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultReachable, isUnreachableNetworkPath, type Reachable } from "./network.ts";
import { isPiOlder } from "./pi-version.ts";

/**
 * Thrown only when `fileURLToPath` rejects a `file://` spelling — including `URIError` for bad percent escapes
 * (`file:///foo%ZZ`), which carries no `.code`. pi's tools fail on the same input.
 */
export class MalformedFileUrlError extends Error {
	readonly cause: unknown;
	constructor(cause: unknown) {
		super("malformed file:// URL");
		this.name = "MalformedFileUrlError";
		this.cause = cause;
	}
}

/**
 * `platform` picks the path module, so tests can drive win32 shapes on any host; `home` is what `~` expands to; `reachable` tells
 * whether another host answers; `beforePi111` picks the rule of an older pi.
 */
export interface PiPathOptions {
	platform?: NodeJS.Platform;
	home?: string;
	reachable?: Reachable;
	beforePi111?: boolean;
}

const isWindows = (opts?: PiPathOptions): boolean => (opts?.platform ?? process.platform) === "win32";

/** Convert Git Bash, MSYS, Cygwin, and WSL drive paths the way pi's `normalizeWindowsShellPath` does. */
function normalizeWindowsShellPath(filePath: string): string {
	if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
	const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!match) return filePath;
	const suffix = match[2]?.replaceAll("/", "\\");
	return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

/**
 * pi's `normalizePath`: on win32 `/c/…`, `/mnt/c/…`, `/cygdrive/c/…` become `C:\…`; `~`, `~/` (and `~\` on win32) expand to
 * the home dir; `file://` goes through `fileURLToPath` (a malformed URL throws, the caller decides). Never trims.
 */
export function normalizePiPath(raw: string, opts?: PiPathOptions): string {
	const isWin = isWindows(opts);
	const home = opts?.home ?? os.homedir();
	const normalized = isWin ? normalizeWindowsShellPath(raw) : raw;
	if (normalized === "~") return home;
	if (normalized.startsWith("~/") || (isWin && normalized.startsWith("~\\"))) {
		return (isWin ? path.win32 : path.posix).join(home, normalized.slice(2));
	}
	if (normalized.startsWith("file://")) {
		try {
			return fileURLToPath(normalized, { windows: isWin });
		} catch (e) {
			throw new MalformedFileUrlError(e);
		}
	}
	return normalized;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

let runningPiIsOld: boolean | undefined;

/** `raw` as the running pi reads it. */
function asRead(raw: string, opts?: PiPathOptions): string {
	const old = opts?.beforePi111 ?? (runningPiIsOld ??= isPiOlder(process.argv[1], [1, 11, 0]));
	return old ? raw.replace(UNICODE_SPACES, " ").replace(/^@/, "") : raw;
}

/** pi's `resolveToCwd`: the place `raw` names as written, which is what `write` creates. */
export const resolvePiToolPath = (raw: string, cwd: string, opts?: PiPathOptions): string => placeOf(asRead(raw, opts), cwd, opts);

function placeOf(name: string, cwd: string, opts?: PiPathOptions): string {
	const p = isWindows(opts) ? path.win32 : path.posix;
	const normalized = normalizePiPath(name, opts);
	return p.isAbsolute(normalized) ? p.resolve(normalized) : p.resolve(normalizePiPath(cwd, opts), normalized);
}

/** `name`, then the spellings macOS gives names a model types otherwise: U+202F before AM/PM, NFD accents, a curly apostrophe. */
function variants(name: string): string[] {
	const decomposed = name.normalize("NFD");
	return [name, name.replace(/ (AM|PM)\./gi, "\u202F$1."), decomposed, name.replace(/'/g, "\u2019"), decomposed.replace(/'/g, "\u2019")];
}

/** The variants of `name`, then those of `name` with plain spaces: as many for every name, so a URL's names vary alike. */
const forms = (name: string): string[] => [...variants(name), ...variants(name.replace(UNICODE_SPACES, " "))];

/** The changed spellings of a file URL: the forms of its decoded names, each written back percent-encoded. */
function urlForms(href: string): string[] {
	let url: URL;
	let names: string[][];
	try {
		url = new URL(href);
		names = url.pathname.split("/").map((name) => forms(decodeURIComponent(name)));
	} catch {
		return []; // malformed: resolving the URL as written reports it
	}
	const changed: string[] = [];
	for (let form = 1; form < names[0].length; form++) {
		if (names.every((name) => name[form] === name[0])) continue;
		const varied = new URL(url);
		varied.pathname = names.map((name) => encodeURIComponent(name[form]).replace(/%3A/gi, ":")).join("/");
		changed.push(varied.href);
	}
	return changed;
}

/**
 * The file a call of pi's `edit`, `write` or `read` works on: `write` takes the path as written, the others open the first of its
 * spellings that exists. A URL pi cannot read makes the tool itself fail; it is placed below `cwd` as written.
 */
export function piToolTarget(toolName: string | undefined, raw: string, cwd: string, opts?: PiPathOptions): string {
	try {
		return (toolName === "write" ? resolvePiToolPath : resolvePiReadPath)(raw, cwd, opts);
	} catch {
		return path.resolve(cwd, raw);
	}
}

/**
 * A path the lead wrote, without the "@" of a file mention: `@src/a.ts` means `src/a.ts` when nothing has the name of its first
 * segment (`@src`) and something has that name without the "@". Otherwise, and for a tool's own path, the "@" is part of the name.
 * Nothing is looked up in a `cwd` on a host that does not answer.
 */
export function withoutMention(raw: string, cwd: string, opts?: PiPathOptions): string {
	if (!raw.startsWith("@") || isUnreachableNetworkPath(cwd, opts?.reachable ?? defaultReachable, opts?.platform)) return raw;
	const top = raw.split(/[\\/]/)[0];
	const exists = (p: string): boolean => existsSync(placeOf(p, cwd, opts));
	return !exists(top) && exists(top.slice(1) || "/") ? raw.slice(1) : raw;
}

/** pi's `readCandidates`: every place a tool that needs an existing entry may open for `raw`, in the order tried, as written first. */
export function piReadCandidates(raw: string, cwd: string, opts?: PiPathOptions): string[] {
	const name = asRead(raw, opts);
	const spellings = name.startsWith("file://") ? [name, ...urlForms(name)] : forms(name);
	return [...new Set(spellings.map((spelling) => placeOf(spelling, cwd, opts)))];
}

/**
 * The place `read` and `edit` open: the first candidate that names an entry, else the path as written. Asked by `lstat`, so a
 * folder or a dangling link named as written wins. Only ENOENT is absence: on any other error pi stops at that candidate.
 * A host that does not answer would hold each question for many seconds, so it is not asked: the path as written. A caller that
 * then opens the file checks that itself (`isUnreachableNetworkPath`).
 */
export function resolvePiReadPath(raw: string, cwd: string, opts?: PiPathOptions): string {
	const candidates = piReadCandidates(raw, cwd, opts);
	if (candidates.length === 1 || isUnreachableNetworkPath(candidates[0], opts?.reachable ?? defaultReachable, opts?.platform)) return candidates[0];
	const found = candidates.find((candidate) => {
		try {
			lstatSync(candidate);
			return true;
		} catch (e) {
			return (e as NodeJS.ErrnoException).code !== "ENOENT";
		}
	});
	return found ?? candidates[0];
}
