/**
 * Path identity for the write guard: classifies the place pi's file tools resolve
 * a path to (shared/pi-path.ts) through `fs.realpathSync.native` + `fs.statSync`.
 * The identity key is the realpath result verbatim (no case or unicode folding):
 * a mismatch can only over-block, never let an unseen file through.
 */
import * as fs from "node:fs";
import { isUnreachableNetworkPath, type Reachable } from "../../shared/network.ts";

export { MalformedFileUrlError, resolvePiReadPath, resolvePiToolPath } from "../../shared/pi-path.ts";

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
