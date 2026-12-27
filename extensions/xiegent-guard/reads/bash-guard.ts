/**
 * Bash write guard for xiegent-reads.
 *
 * Agents must not modify guarded source files through the bash tool
 * (sed -i, perl -i, shell redirects, tee, inline python/node/ruby scripts,
 * cp/mv/install/rsync), because those edits bypass the read guard and the
 * Jev review, which only see the edit/write tools. Generators such as
 * `dart format`, `flutter gen-l10n` and `dart run` stay allowed.
 *
 * Pure module: no side effects, never throws (imports the shared bash-parse layer).
 */

import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

import { decodeAnsiC, decodeAnsiCEscapes, findHeredocRanges, findSubstitutions, matchCloseParen, parseBashShared, withParseMemo } from "../../shared/bash-parse.ts";
import type { BashRedirect, BashSegment, BashWord, HeredocRange } from "../../shared/bash-parse.ts";
import { GUARD_TEXT } from "../../shared/platform.ts";
import { baseName, commandIndex, COMMAND_KEYWORDS, COMMAND_WRAPPERS, decodeAnsiCQuoting, expandEnvSplitWords, findEnvSplit, findExecCodes, isCodeRunnerInvocation, isPipeBefore, producerCodes, reinterpCodes, scanCommandWords, SHELLS, shellInvocation, WRAPPER_LONG_ARG_OPTIONS } from "../../shared/bash-analyze.ts";

export const GUARDED_EXT: readonly string[] = [
	".dart",
	".arb",
	".yaml",
	".yml",
	".ts",
	".tsx",
	".js",
	".mjs",
	".cjs",
	".kt",
	".kts",
	".swift",
	".gradle",
	".plist",
];

/** Canonical stand-in root for a symbolic temp variable ($TEMP, $TMP, $TMPDIR). */
const TEMP_SYMBOLIC_ROOT = "/__xiegent_temp_root__";

/** Top-level command under analysis: taint flows across segments, so nested code is judged against the whole string. Set by bashWriteViolation; empty outside it. */
let activeTopCommand = "";

/** Variables allowed to stand for a temp root symbolically. */
const TEMP_SYMBOLIC_VARS = ["TEMP", "TMP", "TMPDIR"] as const;

/**
 * True when `v` is (re)defined anywhere in `top`: a `v=`/`v+=`/`v[sub]=`
 * assignment (covers `export v=`, `env v=`, `(v=...)`, leading `v=...`
 * prefixes), a `for`/`select` loop variable, `export`/`readonly`/`declare`/
 * `local`/`typeset` naming it (including `-a`/`-A`), `read`/`mapfile`/
 * `readarray`/`getopts`/`unset` naming it, `env` naming it (`env -u v`),
 * a `v()`/`function v` definition, or `printf -v v`. Any match taints the
 * variable for the whole command. `eval`/`source`/`.` anywhere taint every
 * symbolic temp variable (fail closed: the command re-parses text the
 * guard cannot see, so no `$TEMP` in it can be proven to be the OS temp).
 */
function isTempVarTainted(top: string, v: string): boolean {
	if (hasDynamicEvalSource(top)) return true;
	if (new RegExp("(^|[^A-Za-z0-9_$%{}])" + v + "\\+?=").test(top)) return true;
	if (new RegExp(`\\b${v}\\s*\\[[^\\]]*\\]\\s*\\+?=`).test(top)) return true;
	if (new RegExp(`\\b(?:for|select)\\s+${v}\\b`).test(top)) return true;
	if (new RegExp(`\\bfunction\\s+${v}\\b`).test(top)) return true;
	if (new RegExp(`\\b(?:export|readonly|declare|local|typeset)\\b[^\\n;|&]*\\b${v}\\b`).test(top)) return true;
	if (new RegExp(`\\b(?:read|unset)\\b[^\\n;|&]*\\b${v}\\b`).test(top)) return true;
	if (new RegExp(`\\b(?:mapfile|readarray)\\b[^\\n;|&]*\\b${v}\\b`).test(top)) return true;
	if (new RegExp(`\\bgetopts\\b[^\\n;|&]*\\b${v}\\b`).test(top)) return true;
	if (new RegExp(`\\benv\\b[^\\n;|&]*\\b${v}\\b`).test(top)) return true;
	if (new RegExp(`\\b${v}\\s*\\(\\s*\\)`).test(top)) return true;
	if (new RegExp(`\\bprintf\\b[^\\n;|&]*\\s-v\\s[^\\n;|&]*\\b${v}\\b`).test(top)) return true;
	return false;
}

/**
 * True when the command re-parses text the guard cannot see: an `eval`,
 * a `source`, or a standalone `.` (the source builtin) anywhere. Fail
 * closed: no symbolic temp trust at all when one is present. The `.`
 * match needs a command-boundary separator on both sides so `./x`,
 * `.bashrc` and other dotted paths never count.
 */
function hasDynamicEvalSource(top: string): boolean {
	if (/\beval\b/.test(top)) return true;
	if (/\bsource\b/.test(top)) return true;
	if (/(^|[\s;|&(){}!])\.(?=[\s;|&(){}]|$)/.test(top)) return true;
	return false;
}

/** End index past the `$v` / `${v}` reference at `text[i] === "$"`, or -1. */
function tempVarRefEnd(text: string, i: number, v: string): number {
	if (text[i + 1] === "{" && text.startsWith(v, i + 2) && text[i + 2 + v.length] === "}") return i + 3 + v.length;
	if (text.startsWith(v, i + 1) && !/[A-Za-z0-9_]/.test(text[i + 1 + v.length] ?? "")) return i + 1 + v.length;
	return -1;
}

/**
 * True when `context` holds at least one real expansion of `$v`: unquoted
 * or double-quoted, not backslash-escaped and not inside single quotes or
 * `$'...'`. A single-quoted '$v' is a literal file name, not an expansion.
 * Legacy whole-context check, kept for derived write paths (e.g. cp
 * destCandidates) that have no single source token of their own.
 */
function hasRealTempExpansion(context: string, v: string): boolean {
	let quote: string | null = null;
	let escaped = false;
	for (let i = 0; i < context.length; i++) {
		const c = context[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (quote === "$'") {
			if (c === "\\") escaped = true;
			else if (c === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (c === "\\") escaped = true;
			else if (c === '"') quote = null;
			else if (c === "$" && tempVarRefEnd(context, i, v) !== -1) return true;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			continue;
		}
		if (c === "'") {
			quote = "'";
			continue;
		}
		if (c === '"') {
			quote = '"';
			continue;
		}
		if (c === "$" && context[i + 1] === "'") {
			quote = "$'";
			i++;
			continue;
		}
		if (c === "$" && tempVarRefEnd(context, i, v) !== -1) return true;
	}
	return false;
}

/**
 * True when the exact target word behind a symbolic `$v` temp path expands
 * it for real: `context` (the raw text the stripped target came from) is
 * scanned with the same quote/escape tracking as the parser, but only a
 * `$v`/`${v}` occurrence whose following text (quote characters skipped)
 * matches the target's own remainder after the variable counts. A `$v`
 * sitting inside single quotes or `$'...'` is a literal file name, never
 * temp, no matter how many real expansions other words hold.
 */
function targetHasRealTempExpansion(context: string, v: string, rest: string): boolean {
	const matchesRest = (end: number): boolean => {
		if (rest === "") return true;
		const probe = context.slice(end, end + rest.length + 4).replace(/['"]/g, "");
		return probe.startsWith(rest);
	};
	let quote: string | null = null;
	let escaped = false;
	for (let i = 0; i < context.length; i++) {
		const c = context[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (quote === "$'") {
			if (c === "\\") escaped = true;
			else if (c === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (c === "\\") escaped = true;
			else if (c === '"') quote = null;
			else if (c === "$" && tempVarRefEnd(context, i, v) !== -1 && matchesRest(tempVarRefEnd(context, i, v))) return true;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			continue;
		}
		if (c === "'") {
			quote = "'";
			continue;
		}
		if (c === '"') {
			quote = '"';
			continue;
		}
		if (c === "$" && context[i + 1] === "'") {
			quote = "$'";
			i++;
			continue;
		}
		if (c === "$" && tempVarRefEnd(context, i, v) !== -1 && matchesRest(tempVarRefEnd(context, i, v))) return true;
	}
	return false;
}

/**
 * True when the symbolic `$v` expansion may stand for a temp root: the
 * variable is not redefined anywhere in the top-level command. The
 * expansion itself must be real (unquoted or double-quoted, never
 * single-quoted literal text): when `spans` (the exact raw spans of the
 * target token) is given, every span must expand `$v` for real with the
 * target's own remainder after the variable; otherwise the whole context
 * is searched (legacy, for derived paths with no single source token).
 * Anything unsure fails closed. `%VAR%` spellings are never trusted:
 * bash does not expand them, so they are literal relative paths.
 */
function isSymbolicTempTrusted(v: string, rawContext?: string, rest?: string, spans?: string[]): boolean {
	if (hasDynamicEvalSource(activeTopCommand)) return false;
	if (activeTopCommand !== "" && isTempVarTainted(activeTopCommand, v)) return false;
	const ctx = rawContext ?? activeTopCommand;
	if (ctx !== activeTopCommand && isTempVarTainted(ctx, v)) return false;
	if (ctx === "") return false;
	if (spans !== undefined) return spans.length > 0 && spans.every((sp) => targetHasRealTempExpansion(sp, v, rest ?? ""));
	return hasRealTempExpansion(ctx, v);
}

/** Raw spans of one segment's tokens, verified against the parser's own output. */
interface TrustSpans {
	/** Raw substring of every redirect target, parallel to seg.redirects. */
	redir: Array<string | undefined>;
	/** Stripped text of every plain word (assignments and keywords included). */
	wordTexts: string[];
	/** Raw substring of every plain word, parallel to wordTexts. */
	wordSpans: string[];
}

/** True for `[A-Za-z0-9_]` (mirrors bash-parse for the fd-prefix check). */
function trustIsWordChar(ch: string | undefined): boolean {
	return ch !== undefined && ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_");
}

/** True for `[0-9]`. */
function trustIsDigit(ch: string | undefined): boolean {
	return ch !== undefined && ch >= "0" && ch <= "9";
}

/**
 * Raw token spans of a segment, located by re-scanning its raw text with
 * the parser's own discipline (quote/escape tracking, substitution and
 * heredoc masking, redirect operators) and verified token-for-token
 * against the parser's output (redirect ops/targets, then the multiset
 * of word texts with quoting flags). Anything that does not verify —
 * exotic quoting the re-scan reads differently — yields undefined, and
 * callers fall back to the legacy whole-context check. The spans index
 * a whitespace-masked view, but spans never cover masked characters,
 * so every span is also a verbatim substring of the raw segment text.
 */
function buildTrustSpans(seg: BashSegment): TrustSpans | undefined {
	try {
		const scanned = scanTrustTokens(seg.raw);
		if (scanned === undefined) return undefined;
		if (scanned.redirs.length !== seg.redirects.length) return undefined;
		for (let i = 0; i < scanned.redirs.length; i++) {
			if (scanned.redirs[i].op !== seg.redirects[i].op || scanned.redirs[i].target !== seg.redirects[i].target) return undefined;
		}
		const mine = scanned.words.map((w) => `${w.quoted ? 1 : 0}:${w.uncertain ? 1 : 0}:${w.text}`).sort();
		const theirs = [...seg.words, ...seg.assignments].map((w) => `${w.quoted ? 1 : 0}:${w.uncertain === true ? 1 : 0}:${w.text}`).sort();
		if (mine.length !== theirs.length) return undefined;
		for (let i = 0; i < mine.length; i++) {
			if (mine[i] !== theirs[i]) return undefined;
		}
		return {
			redir: scanned.redirs.map((r) => r.span),
			wordTexts: scanned.words.map((w) => w.text),
			wordSpans: scanned.words.map((w) => w.span),
		};
	} catch {
		return undefined;
	}
}

/** One re-scanned redirect: operator, stripped target, raw span. */
interface TrustRedirect {
	op: string;
	target: string;
	span: string;
}

/** One re-scanned plain word: stripped text, quoting flags, raw span. */
interface TrustWord {
	text: string;
	quoted: boolean;
	uncertain: boolean;
	span: string;
}

/**
 * Re-scan of a segment head mirroring parseHead/readTarget/tokenizeWords
 * (same quote, escape, masking and operator discipline), recording the
 * raw span of every redirect target and plain word. Returns undefined on
 * any internal inconsistency so the caller falls back safely.
 */
function scanTrustTokens(segRaw: string): { redirs: TrustRedirect[]; words: TrustWord[] } | undefined {
	const bodies = findHeredocRanges(segRaw).bodies;
	const chars = segRaw.split("");
	for (const b of bodies) {
		for (let i = Math.max(0, b.start); i < Math.min(chars.length, b.end); i++) chars[i] = " ";
	}
	const masked = new Array<boolean>(chars.length).fill(false);
	const mask = (from: number, to: number): void => {
		for (let i = Math.max(0, from); i < Math.min(chars.length, to); i++) {
			masked[i] = true;
			chars[i] = " ";
		}
	};
	maskAllSubstitutions(chars, masked, mask);
	const s = chars.join("");
	const redirs: TrustRedirect[] = [];
	const words: TrustWord[] = [];
	let escaped = false;
	let i = 0;
	const skipMarker = (at: number): number => {
		let p = at + 2;
		if (s[p] === "-") p++;
		while (s[p] === " " || s[p] === "\t") p++;
		if (s[p] === "'" || s[p] === '"') {
			const q = s[p];
			p++;
			while (p < s.length && s[p] !== q) p++;
			return Math.min(p + 1, s.length);
		}
		if (s[p] === "$" && s[p + 1] === "'") {
			p += 2;
			while (p < s.length && s[p] !== "'") {
				if (s[p] === "\\") p++;
				p++;
			}
			return Math.min(p + 1, s.length);
		}
		if (s[p] === "\\") p++;
		while (p < s.length && !" \t\n\r;|&<>()".includes(s[p] ?? "")) p++;
		return p;
	};
	const captureTarget = (from: number): { target: string; end: number; span: string } => {
		let p = from;
		while (p < s.length && (s[p] === " " || s[p] === "\t")) p++;
		if (p >= s.length || masked[p]) return { target: "", end: p, span: "" };
		const start = p;
		let k = p;
		let t = "";
		while (k < s.length && !masked[k]) {
			const ch = s[k];
			if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "<" || ch === ">") break;
			if (ch === "'") {
				k++;
				while (k < s.length && !masked[k] && s[k] !== "'") {
					t += s[k];
					k++;
				}
				if (s[k] === "'") k++;
				continue;
			}
			if (ch === '"') {
				k++;
				while (k < s.length && !masked[k] && s[k] !== '"') {
					if (s[k] === "\\" && k + 1 < s.length) {
						const nx = s[k + 1];
						if (nx === "\n") {
							k += 2;
						} else if (nx === "$" || nx === "`" || nx === '"' || nx === "\\") {
							t += nx;
							k += 2;
						} else {
							t += s[k] + nx;
							k += 2;
						}
					} else {
						t += s[k];
						k++;
					}
				}
				if (s[k] === '"') k++;
				continue;
			}
			if (ch === "$" && s[k + 1] === "'") {
				k += 2;
				let r = "";
				while (k < s.length && s[k] !== "'") {
					if (s[k] === "\\" && k + 1 < s.length) {
						r += s.slice(k, k + 2);
						k += 2;
					} else {
						r += s[k];
						k++;
					}
				}
				if (s[k] === "'") k++;
				t += decodeAnsiCEscapes(r);
				continue;
			}
			if (ch === "\\" && k + 1 < s.length && !masked[k + 1]) {
				t += s[k + 1];
				k += 2;
				continue;
			}
			t += ch;
			k++;
		}
		return { target: t, end: k, span: s.slice(start, k) };
	};
	const captureWord = (from: number): { text: string; quoted: boolean; uncertain: boolean; end: number } => {
		let buf = "";
		let bufQuoted = false;
		let quoteInName = false;
		let hasAssignEquals = false;
		let uncertain = false;
		let ansiRaw = "";
		let q: string | null = null;
		let esc = false;
		let k = from;
		const flushAnsi = (): void => {
			const decoded = decodeAnsiC(ansiRaw);
			buf += decoded.text;
			if (decoded.uncertain) uncertain = true;
			ansiRaw = "";
		};
		while (k < s.length) {
			if (masked[k]) break;
			const c = s[k];
			if (q === "$'") {
				if (c === "'") {
					flushAnsi();
					q = null;
					k++;
					continue;
				}
				if (c === "\\" && k + 1 < s.length) {
					if (s[k + 1] === "\n") {
						k += 2;
						continue;
					}
					if (s[k + 1] === "\r" && s[k + 2] === "\n") {
						k += 3;
						continue;
					}
					ansiRaw += c + s[k + 1];
					k += 2;
					continue;
				}
				ansiRaw += c;
				k++;
				continue;
			}
			if (esc) {
				buf += c;
				if (c === "=") bufQuoted = true;
				esc = false;
				k++;
				continue;
			}
			if (q === "'") {
				if (c === "'") q = null;
				else buf += c;
				k++;
				continue;
			}
			if (q === '"') {
				if (c === "\\") {
					esc = true;
					k++;
					continue;
				}
				if (c === '"') q = null;
				else buf += c;
				k++;
				continue;
			}
			if (c === "\\") {
				esc = true;
				k++;
				continue;
			}
			if (c === "'" || c === '"') {
				q = c;
				bufQuoted = true;
				if (!hasAssignEquals) quoteInName = true;
				k++;
				continue;
			}
			if (c === "$" && s[k + 1] === "'") {
				q = "$'";
				ansiRaw = "";
				bufQuoted = true;
				if (!hasAssignEquals) quoteInName = true;
				k += 2;
				continue;
			}
			if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === ">" || c === "<") break;
			if (c === "=" && !hasAssignEquals && /^[A-Za-z_][A-Za-z0-9_]*$/.test(buf)) hasAssignEquals = true;
			buf += c;
			k++;
		}
		if (q === "$'" && ansiRaw !== "") flushAnsi();
		const isAssign = hasAssignEquals && /^[A-Za-z_][A-Za-z0-9_]*=/.test(buf);
		return { text: buf, quoted: isAssign ? quoteInName : bufQuoted, uncertain, end: k };
	};
	while (i < s.length) {
		if (masked[i]) {
			i++;
			continue;
		}
		const c = s[i];
		if (escaped) {
			escaped = false;
			i++;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			i++;
			continue;
		}
		if (c === "'" || c === '"' || (c === "$" && s[i + 1] === "'")) {
			// A token may start with a quote (`tee "$TMP/x.ts"`): capture it
			// whole, so the word and its raw span reach the caller's per-word
			// span verification instead of being skipped.
			const w = captureWord(i);
			if (w.text !== "") words.push({ text: w.text, quoted: w.quoted, uncertain: w.uncertain, span: s.slice(i, w.end) });
			i = w.end > i ? w.end : i + 1;
			continue;
		}
		if (c === "<") {
			if (s[i + 1] === "<" && s[i + 2] === "<") {
				const t = captureTarget(i + 3);
				redirs.push({ op: "<<<", target: t.target, span: t.span });
				i = t.end;
				continue;
			}
			if (s[i + 1] === "<") {
				i = skipMarker(i);
				continue;
			}
			let op = "<";
			let p = i + 1;
			if (s[p] === "&") {
				op = "<&";
				p++;
			} else if (s[p] === ">") {
				op = "<>";
				p++;
			}
			const t = captureTarget(p);
			redirs.push({ op, target: t.target, span: t.span });
			i = t.end;
			continue;
		}
		if (c === ">") {
			if (s[i + 1] === "(") {
				i++;
				continue;
			}
			let op = ">";
			let p = i + 1;
			if (s[p] === ">") {
				op = ">>";
				p++;
			} else if (s[p] === "|") {
				op = ">|";
				p++;
			} else if (s[p] === "&") {
				op = ">&";
				p++;
			}
			const t = captureTarget(p);
			redirs.push({ op, target: t.target, span: t.span });
			i = t.end;
			continue;
		}
		if (c === "&" && s[i + 1] === ">" && !masked[i + 1]) {
			let op = "&>";
			let p = i + 2;
			if (s[p] === ">") {
				op = "&>>";
				p++;
			}
			const t = captureTarget(p);
			redirs.push({ op, target: t.target, span: t.span });
			i = t.end;
			continue;
		}
		if (trustIsDigit(c) && (i === 0 || !trustIsWordChar(s[i - 1]))) {
			let p = i;
			while (p < s.length && trustIsDigit(s[p]) && !masked[p]) p++;
			if (p < s.length && !masked[p]) {
				const fd = s.slice(i, p);
				const n0 = s[p];
				const n1 = s[p + 1];
				const n2 = s[p + 2];
				let op: string | null = null;
				let q = p;
				if (n0 === ">" && n1 === "&") {
					op = `${fd}>&`;
					q = p + 2;
				} else if (n0 === ">" && n1 === ">") {
					op = `${fd}>>`;
					q = p + 2;
				} else if (n0 === ">" && n1 === "|") {
					op = `${fd}>|`;
					q = p + 2;
				} else if (n0 === ">") {
					op = `${fd}>`;
					q = p + 1;
				} else if (n0 === "<" && n1 === "&") {
					op = `${fd}<&`;
					q = p + 2;
				} else if (n0 === "<" && n1 === "<" && n2 === "<") {
					op = `${fd}<<<`;
					q = p + 3;
				} else if (n0 === "<" && n1 === "<") {
					i = skipMarker(p);
					continue;
				} else if (n0 === "<") {
					op = `${fd}<`;
					q = p + 1;
				}
				if (op !== null) {
					const t = captureTarget(q);
					redirs.push({ op, target: t.target, span: t.span });
					i = t.end;
					continue;
				}
			}
		}
		if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")") {
			i++;
			continue;
		}
		const w = captureWord(i);
		if (w.text !== "") words.push({ text: w.text, quoted: w.quoted, uncertain: w.uncertain, span: s.slice(i, w.end) });
		i = w.end > i ? w.end : i + 1;
	}
	return { redirs, words };
}

/**
 * Mask substitution spans in the working view: the parser's own
 * findSubstitutions plus `>(...)` process substitutions (matched with
 * the parser's matchCloseParen, like its findGreaterProcessSubstitutions).
 */
function maskAllSubstitutions(chars: string[], masked: boolean[], mask: (from: number, to: number) => void): void {
	const s0 = chars.join("");
	const subs = findSubstitutions(s0);
	for (const r of subs) mask(r.start, r.end);
	if (!s0.includes(">(")) return;
	let quote: string | null = null;
	let escaped = false;
	// Joined once: `mask` only blanks `[i, close]` and the scan then jumps past it, so no position read later differs
	// from this text. Joining again for every character made the whole scan quadratic in the command length.
	const s = subs.length === 0 ? s0 : chars.join("");
	for (let i = 0; i < chars.length; ) {
		if (masked[i]) {
			i++;
			continue;
		}
		const c = s[i];
		if (escaped) {
			escaped = false;
			i++;
			continue;
		}
		if (quote === "'") {
			if (c === "'") quote = null;
			i++;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			if (c === "\\") {
				escaped = true;
				i++;
				continue;
			}
			if (c === (quote === '"' ? '"' : "'")) quote = null;
			i++;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			i++;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			i++;
			continue;
		}
		if (c === "$" && s[i + 1] === "'") {
			quote = "$'";
			i += 2;
			continue;
		}
		if (c === ">" && s[i + 1] === "(") {
			const close = matchCloseParen(s, i + 1);
			if (close === -1) {
				mask(i, s.length);
				return;
			}
			mask(i, close + 1);
			i = close + 1;
			continue;
		}
		i++;
	}
}

/** Temp roots that need no environment lookup (POSIX / macOS spellings). */
const POSIX_TEMP_ROOTS = ["/tmp", "/private/tmp"];

/**
 * Roots that hold per-process temp dirs but are not one themselves:
 * macOS puts every `TMPDIR` below `/var/folders`. A literal path under
 * one is a temp file, but a spelling that climbs with `..` from a deeper
 * directory is judged against the real roots only, so
 * `/var/folders/a/b/T/../src` cannot borrow the catch-all root.
 */
const CATCH_ALL_TEMP_ROOTS = ["/var/folders", "/private/var/folders"];

/**
 * One absolute path in canonical lexical form for temp comparison:
 * backslashes become slashes, a Windows drive (`C:/...`), MSYS drive
 * (`/c/...`) or `/cygdrive/c/...` becomes a lower-cased drive root with
 * the whole path lower-cased (Windows paths are case-insensitive), `.`
 * segments drop and (unless `resolveDotDot` is off) `..` pops. Purely
 * lexical like the rest of the guard: the filesystem is never probed, so
 * a `..` is resolved by the spelling alone. Undefined for anything not
 * absolute in one of those forms (relative, drive-relative `C:Temp`,
 * `~`-rooted), so callers fail closed.
 */
function canonicalAbsolutePath(input: string, resolveDotDot = true): string | undefined {
	const s = input.replace(/\\/g, "/");
	let root = "";
	let rest: string;
	let windows = false;
	const drive = /^([A-Za-z]):\/(.*)$/.exec(s) ?? /^\/(?:cygdrive\/)?([A-Za-z])\/(.*)$/.exec(s);
	if (drive !== null) {
		windows = true;
		root = `${(drive[1] ?? "").toLowerCase()}:`;
		rest = drive[2] ?? "";
	} else if (s.startsWith("/")) {
		// A leading `//` is a UNC spelling (//server/share), not the POSIX
		// root: keep it distinct so it can never match a POSIX temp root.
		if (s.startsWith("//")) root = "/";
		rest = s.slice(1);
	} else {
		return undefined;
	}
	const segs: string[] = [];
	for (const part of rest.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === ".." && resolveDotDot) {
			segs.pop();
			continue;
		}
		segs.push(windows ? part.toLowerCase() : part);
	}
	return `${root}/${segs.join("/")}`;
}

/** resolve(2) of a path, or undefined when the filesystem cannot answer (it usually does not exist yet). */
function realPathOf(input: string): string | undefined {
	try {
		return realpathSync(input);
	} catch {
		return undefined;
	}
}

/**
 * Canonical temp roots of this machine, split into real roots and the
 * catch-all parents. Every spelling of os.tmpdir() and the temp
 * environment variables is included - as given and as realpath'd, both
 * lexically normalized. The real variant is what a macOS agent sees:
 * os.tmpdir() is `/var/folders/.../T` while `/var` is a symlink to
 * `/private/var`, so a command may name either form.
 */
function tempCanonicalRoots(): { roots: string[]; catchAll: string[] } {
	const roots = [...POSIX_TEMP_ROOTS];
	const candidates: Array<string | undefined> = [tmpdir(), process.env.TMPDIR, process.env.TEMP, process.env.TMP];
	if (process.env.LOCALAPPDATA) candidates.push(`${process.env.LOCALAPPDATA}/Temp`);
	for (const c of candidates) {
		// A relative or drive-relative value names no temp dir. Checking the
		// given spelling first keeps realpath from turning `TEMP=extensions`
		// into <cwd>/extensions and trusting a repo directory.
		if (!c || canonicalAbsolutePath(c) === undefined) continue;
		for (const variant of [c, realPathOf(c)]) {
			if (variant === undefined) continue;
			const canon = canonicalAbsolutePath(variant);
			if (canon !== undefined && !roots.includes(canon)) roots.push(canon);
		}
	}
	return { roots, catchAll: CATCH_ALL_TEMP_ROOTS };
}

/**
 * The prefix of a canonical spelling up to its first `..` segment: the
 * directory the spelling claims to start in before it climbs. Without
 * `..` the whole path is the anchor.
 */
function spellingAnchor(pathForm: string): string {
	const segs = pathForm.split("/");
	const at = segs.indexOf("..");
	if (at === -1) return pathForm;
	return segs.slice(0, at).join("/") || "/";
}

/**
 * The deepest temp root a path names, judged from the spelling before its
 * first `..`: that is the temp dir the author started from, so a climb out
 * of it is never rescued by a coarser root that also covers the escaped
 * path.
 */
function claimedTempRoot(anchor: string, roots: string[]): string | undefined {
	let best: string | undefined;
	for (const root of roots) {
		if (anchor !== root && !anchor.startsWith(`${root}/`)) continue;
		if (best === undefined || root.length > best.length) best = root;
	}
	return best;
}

/**
 * True when a write target provably resolves inside an OS temp dir
 * (temp files cannot change the repo; executing one later is a
 * separate check). Only the exact variables $TEMP, $TMP, $TMPDIR
 * (braced or not) may stand for a root symbolically — the treatment
 * $TMPDIR always had, now with the remainder lexically normalized —
 * and only when the reference is a real expansion (unquoted or
 * double-quoted, never single-quoted literal text) of a variable that
 * is not redefined anywhere in the same command; any other expansion,
 * glob or brace character, or a `..` that escapes after normalization,
 * fails closed. Bash never expands %VAR%, so `%TEMP%` and
 * `%LOCALAPPDATA%` spellings are literal relative paths, never temp.
 * Roots are compared against the canonically normalized path, never a
 * raw prefix, so `/tmp/../repo/src/a.ts` is not a temp file.
 */
function isTempPath(p: string, rawContext?: string, spans?: string[]): boolean {
	if (tempExemptionDisabled) return false;
	let s = p.trim();
	if (s === "") return false;
	let symbolicVar: string | undefined;
	let symbolicRest = "";
	const varRoot = /^\$(?:\{(?:TEMP|TMP|TMPDIR)\}|(?:TEMP|TMP|TMPDIR))(?=$|[/\\])/.exec(s);
	if (varRoot !== null) {
		const name = varRoot[0].startsWith("${") ? varRoot[0].slice(2, -1) : varRoot[0].slice(1);
		if (!(TEMP_SYMBOLIC_VARS as readonly string[]).includes(name)) return false;
		symbolicVar = name;
		symbolicRest = s.slice(varRoot[0].length);
		s = TEMP_SYMBOLIC_ROOT + symbolicRest;
	}
	if (/[$`*?[\]{}]/.test(s)) return false;
	const canon = canonicalAbsolutePath(s);
	if (canon === undefined) return false;
	if (symbolicVar !== undefined) {
		if (canon !== TEMP_SYMBOLIC_ROOT && !canon.startsWith(`${TEMP_SYMBOLIC_ROOT}/`)) return false;
		return isSymbolicTempTrusted(symbolicVar, rawContext, symbolicRest, spans);
	}
	// The root the spelling names must still hold the path once `..` is
	// resolved: a path that climbs out of its temp root is never temp. A
	// climb is judged against the real roots only, so the macOS
	// catch-all parent cannot rescue it.
	const canonSpelling = canonicalAbsolutePath(s, false);
	if (canonSpelling === undefined) return false;
	const { roots, catchAll } = tempCanonicalRoots();
	const climbing = canonSpelling.split("/").includes("..");
	const candidateRoots = climbing ? roots : [...roots, ...catchAll];
	const anchor = spellingAnchor(canonSpelling);
	const claimed = claimedTempRoot(anchor, candidateRoots);
	if (claimed === undefined) return false;
	return canon === claimed || canon.startsWith(`${claimed}/`);
}

/** Command names that are never violations (checked after env assignments). */
const ALLOWLIST = new Set([
	"flutter",
	"git",
	"npm",
	"npx",
	"pnpm",
	"yarn",
	"pod",
	"gradle",
	"gradlew",
	"xcodebuild",
]);

/** Interpreters for the inline-code rule. */
const INTERPRETERS = new Set(["python", "python3", "node", "ruby", "perl", "deno", "bun"]);

/** Write calls for the inline-code rule (`open(` needs a write mode, checked separately). */
const WRITE_HITS = [
	"write_text(",
	"write_bytes(",
	"writeFileSync(",
	"writeFile(",
	"appendFileSync(",
	"File.write(",
	"fs.write",
	".write(",
];

/** Shared maximum recursion depth into substitutions and shell re-interpretation. */
const MAX_SUBST_DEPTH = 8;

/** Markers substituted for expansions parseBash would blank out, so the word that held one stays visible (and non-empty). */
const RUNTIME_MARKER = "__xiegent_runtime__";
const POSITIONAL_MARKER = "__xiegent_positional__";
const GLOB_MARKER = "__xiegent_glob__";

function fail(what: string, target: string): string {
	// The model never sees the guard's internal markers; each stands for a value known only at run time.
	const shown = target.replace(/__xiegent_[A-Za-z0-9_]*?__/g, "<run-time value>");
	return (
		`Do not modify source files through bash (${what}: ${shown}). ` +
		`${GUARD_TEXT.editTool} ` +
		`Generators such as dart format, flutter gen-l10n and dart run stay allowed.` +
		` ${GUARD_TEXT.readOnlyAnalysis}`
	);
}

/** True when the trimmed path ends with one of the guarded source extensions. */
function hasGuardedExt(s: string): boolean {
	if (s.indexOf(".") === -1) return false;
	const lower = s.toLowerCase();
	for (const e of GUARDED_EXT) {
		if (lower.endsWith(e)) return true;
	}
	return false;
}

/** True when the path names a guarded source file. */
function isGuardedPath(p: string, rawContext?: string, spans?: string[]): boolean {
	const s = p.trim();
	if (s === "") return false;
	if (!hasGuardedExt(s)) return false;
	if (isTempPath(s, rawContext, spans)) return false;
	const n = s.startsWith("./") ? s.slice(2) : s;
	if (n.startsWith(".dart_tool/") || n.startsWith("build/")) return false;
	if (n.includes("/.dart_tool/") || n.includes("/build/")) return false;
	return true;
}

/**
 * First guarded path in the words, in order (quoted words checked whole,
 * unquoted split). `getSpans` maps a word's stripped text to the exact
 * raw spans of the tokens behind it (verified against the parser); when
 * given, temp trust is decided from those spans only, never from text
 * elsewhere in the command. Undefined (or no entry) falls back to the
 * legacy whole-context check.
 */
function firstGuardedWord(list: BashWord[], rawContext?: string, getSpans?: (parentText: string) => string[] | undefined): string | undefined {
	for (const w of list) {
		if (w.quoted) {
			const s = w.text.trim();
			if (s !== "" && !s.startsWith("-") && isGuardedPath(s, rawContext, getSpans?.(w.text))) return s;
			continue;
		}
		// A word that is itself (or an assignment value that is) a temp path
		// contributes no guarded fragments: splitting `C:/.../Temp/t.js` on
		// `:` would leave a drive-less fragment that resolves nowhere.
		if (isTempPath(w.text.trim().replace(/^[A-Za-z_][A-Za-z0-9_]*=/, ""), rawContext, getSpans?.(w.text))) continue;
		for (const part of w.text.split(/[(),;:'"=]+/)) {
			const s = part.trim().replace(/^[([]+/, "").replace(/[,;:)\]]+$/, "");
			if (s === "" || s.startsWith("-")) continue;
			if (isGuardedPath(s, rawContext, getSpans?.(w.text))) return s;
		}
	}
	return undefined;
}

/**
 * True when a word's value is only known at run time: a `$` expansion
 * (variable, `${...}`, `$(...)`) or backtick substitution anywhere in
 * the value, or glob / brace expansion in an unquoted value. Word
 * texts already have quotes stripped by parseBash, so a `$` in the
 * value means *some* shell expands it before the value is used — the
 * current shell for an unquoted or double-quoted word, and the shell
 * receiving the value as code for single-quoted text a producer pipes
 * into it. A glob or brace form only expands when left unquoted.
 */
function wordHasRuntimeExpansion(w: BashWord): boolean {
	const t = w.text;
	if (t.includes("$") || t.includes("`")) return true;
	if (!w.quoted) {
		if (/[*?[]/.test(t)) return true;
		if (/\{[^}]*[,]|\{[^}]*\.\./.test(t)) return true;
	}
	return false;
}

/** True when an unquoted heredoc body would be expanded by the shell (`$` / backtick, backslash escapes skipped). */
function heredocBodyHasExpansion(body: string): boolean {
	let escaped = false;
	for (const c of body) {
		if (escaped) {
			escaped = false;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			continue;
		}
		if (c === "$" || c === "`") return true;
	}
	return false;
}

/** Expansion at `text[start] === "$"`: the marker standing for it and the index just past it. */
function runtimeExpansionAt(text: string, start: number): { marker: string; end: number } | undefined {
	const next = text[start + 1];
	if (next === undefined) return undefined;
	if (next === "{") {
		const first = text[start + 2] ?? "";
		const second = text[start + 3] ?? "";
		const positional =
			/[0-9@*]/.test(first) ||
			(first === "#" && (second === "}" || second === "@" || second === "*")) ||
			("?$!-".includes(first) && second === "}");
		const marker = positional ? POSITIONAL_MARKER : RUNTIME_MARKER;
		let depth = 0;
		for (let j = start + 1; j < text.length; j++) {
			if (text[j] === "{") depth++;
			else if (text[j] === "}") {
				depth--;
				if (depth === 0) return { marker, end: j + 1 };
			}
		}
		return { marker, end: start + 1 };
	}
	if (/[0-9@*#?$!-]/.test(next)) return { marker: POSITIONAL_MARKER, end: start + 2 };
	if (/[A-Za-z_]/.test(next)) {
		let j = start + 2;
		while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
		return { marker: RUNTIME_MARKER, end: j };
	}
	if (next === "(") return { marker: RUNTIME_MARKER, end: start + 1 };
	return undefined;
}

/** End index of the unquoted glob/brace expansion at `text[start]`, when one starts there. */
function globExpansionEnd(text: string, start: number): number | undefined {
	const c = text[start];
	if (c === "*" || c === "?") return start + 1;
	if (c === "[") {
		let j = start + 1;
		if (text[j] === "!" || text[j] === "^") j++;
		if (text[j] === "]") j++;
		while (j < text.length && !/[\s;|&<>()]/.test(text[j])) {
			if (text[j] === "\\") {
				j += 2;
				continue;
			}
			if (text[j] === "]") return j + 1;
			j++;
		}
		return undefined;
	}
	if (c === "{") {
		let depth = 0;
		let expands = false;
		let quote: string | null = null;
		let escaped = false;
		for (let j = start; j < text.length; j++) {
			const d = text[j];
			if (escaped) {
				escaped = false;
				continue;
			}
			if (quote !== null) {
				if (d === quote) quote = null;
				continue;
			}
			if (d === "\\") {
				escaped = true;
				continue;
			}
			if (d === "'" || d === '"') {
				quote = d;
				continue;
			}
			if (/[\s;|&<>()]/.test(d)) return undefined;
			if (d === "{") depth++;
			else if (d === "}") {
				depth--;
				if (depth === 0) return expands ? j + 1 : undefined;
			} else if (depth === 1 && (d === "," || (d === "." && text[j + 1] === "."))) expands = true;
		}
	}
	return undefined;
}

/**
 * `code` with every expansion the shell would perform at this level
 * (command/process substitutions and backticks, plus `$` expansions
 * and unquoted glob/brace forms outside single quotes and heredoc
 * bodies) replaced by a marker word.
 * parseBash blanks substitution spans, which can leave an empty word
 * where text existed (`bash -ec "$(...)"`); the marker keeps such a
 * word present so command- and code-argument positions stay checkable.
 * Single-quoted `$` text and heredoc bodies are literal at this level
 * and are copied verbatim: a later re-parse marks them at its own level.
 * Positional/special refs (`$1`, `$@`, `${0}`, ...) get their own marker
 * so code strings can keep them as argument references.
 */
function markRuntimeExpansions(code: string): string {
	let marked = code;
	const inBody = (ranges: HeredocRange[], pos: number): boolean => ranges.some((b) => pos >= b.start && pos < b.end);
	if (code.includes("$(") || code.includes("`") || code.includes("<(")) {
		const bodies = findHeredocRanges(code).bodies;
		const ranges = findSubstitutions(code).filter((r) => !inBody(bodies, r.start));
		if (ranges.length > 0) {
			let out = "";
			let pos = 0;
			for (const r of ranges) {
				if (r.start < pos) continue;
				out += code.slice(pos, r.start) + RUNTIME_MARKER;
				pos = r.end;
			}
			marked = out + code.slice(pos);
		}
	}
	if (!/[$*?[{]/.test(marked)) return marked;
	const markedBodies = findHeredocRanges(marked).bodies;
	const hasBodies = markedBodies.length > 0;
	const parts: string[] = [];
	let chunkStart = 0;
	let quote: string | null = null;
	let escaped = false;
	for (let i = 0; i < marked.length; ) {
		if (hasBodies && inBody(markedBodies, i)) {
			i++;
			continue;
		}
		const c = marked[i];
		if (escaped) {
			escaped = false;
			i++;
			continue;
		}
		if (quote === "'") {
			const close = marked.indexOf("'", i);
			if (close === -1) break;
			quote = null;
			i = close + 1;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			if (c === "\\") {
				escaped = true;
				i++;
				continue;
			}
			if (quote === '"' && c === "$") {
				const expansion = runtimeExpansionAt(marked, i);
				if (expansion !== undefined) {
					if (i > chunkStart) parts.push(marked.slice(chunkStart, i));
					parts.push(expansion.marker);
					i = expansion.end;
					chunkStart = i;
					continue;
				}
			}
			if (c === (quote === '"' ? '"' : "'")) quote = null;
			i++;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			i++;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			i++;
			continue;
		}
		if (c === "$" && marked[i + 1] === "'") {
			quote = "$'";
			i += 2;
			continue;
		}
		if (c === "$" && marked[i + 1] !== '"') {
			const expansion = runtimeExpansionAt(marked, i);
			if (expansion !== undefined) {
				if (i > chunkStart) parts.push(marked.slice(chunkStart, i));
				parts.push(expansion.marker);
				i = expansion.end;
				chunkStart = i;
				continue;
			}
		}
		if (c === "*" || c === "?" || c === "[" || c === "{") {
			const globEnd = globExpansionEnd(marked, i);
			if (globEnd !== undefined) {
				if (i > chunkStart) parts.push(marked.slice(chunkStart, i));
				parts.push(GLOB_MARKER);
				i = globEnd;
				chunkStart = i;
				continue;
			}
		}
		i++;
	}
	if (chunkStart === 0 && parts.length === 0) return marked;
	if (chunkStart < marked.length) parts.push(marked.slice(chunkStart));
	return parts.join("");
}

/** True when a marked word in command position is decided at run time (any expansion, glob or brace form). */
function isDynamicCommandWord(w: BashWord): boolean {
	// The test builtins are static command words, not bracket globs.
	if (w.text === "[" || w.text === "[[") return false;
	return w.text.includes(RUNTIME_MARKER) || w.text.includes(POSITIONAL_MARKER) || w.text.includes(GLOB_MARKER) || wordHasRuntimeExpansion(w);
}





/** sed with -i in any form (-i, -i '', -i.bak, --in-place). Words include the command at [0]. */
function sedInPlace(words: string[]): boolean {
	for (let k = 1; k < words.length; k++) {
		const w = words[k];
		if (w === "-i" || w === "--in-place" || w.startsWith("--in-place=")) return true;
		if (/^-i./.test(w)) return true;
		if (/^-[a-z]+$/.test(w) && w.includes("i")) return true;
	}
	return false;
}

/** perl with -i / -pi / -pie (and similar clusters). Words include the command at [0]. */
function perlInPlace(words: string[]): boolean {
	for (let k = 1; k < words.length; k++) {
		const w = words[k];
		if (w === "-i" || /^-i./.test(w)) return true;
		if (/^-[pne]*i[pne]*$/.test(w)) return true;
	}
	return false;
}

/** Inline-code indicator: -c, -e, --eval, a lone - (stdin), or a heredoc. */
function hasInlineCode(words: BashWord[], seg: BashSegment): boolean {
	for (let k = 1; k < words.length; k++) {
		const t = words[k].text;
		if (t === "-c" || t === "-e" || t === "--eval" || t === "-" || t.startsWith("--eval=")) {
			return true;
		}
	}
	return seg.heredocs.length > 0;
}

/** Any `open(` with a write-mode string (mode contains w/a/x/+); every call is checked, not just the first. */
function openWithWriteMode(text: string): boolean {
	const re = /(?<![A-Za-z0-9_.])open\s*\(\s*(?:"[^"]*"|'[^']*'|`[^`]*`)\s*,\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		if (/[wax+]/.test((m[1] ?? "") + (m[2] ?? "") + (m[3] ?? ""))) return true;
	}
	return false;
}

function hasWriteCall(text: string): boolean {
	for (const w of WRITE_HITS) {
		if (text.includes(w)) return true;
	}
	return openWithWriteMode(text);
}

/**
 * Guarded target of a write redirect (`>`, `>>`, `&>`, any fd). Only
 * /dev/null and fd duplication are exempt: main's stderr exception was
 * for a redirect whose fd is exactly 2 discarded to /dev/null, while a
 * numeric fd such as 20> or 21> (and even 2>) opened on a guarded file
 * truncates/writes it, so there is no blanket exception for ops whose
 * text merely starts with "2". `redirSpans` (parallel to redirects)
 * binds each target to its own raw span, verified against the parser;
 * a missing entry falls back to the legacy whole-context check.
 */
function redirectTarget(
	redirects: BashRedirect[],
	rawContext?: string,
	redirSpans?: Array<string | undefined> | (() => Array<string | undefined> | undefined),
): string | undefined {
	if (redirects.length === 0) return undefined;
	let resolvedSpans: Array<string | undefined> | undefined;
	let spansLoaded = false;
	for (let idx = 0; idx < redirects.length; idx++) {
		const r = redirects[idx];
		if (!r.op.includes(">")) continue;
		const t = r.target.trim();
		if (t === "" || t === "/dev/null") continue; // incl. the 2>/dev/null discard idiom (fd exactly 2)
		if (r.op.endsWith("&") && /^(?:[0-9]+|-)$/.test(t)) continue; // >&2, 2>&1, 1>&-: fd duplication, no file
		if (!hasGuardedExt(t)) continue;
		if (!spansLoaded) {
			resolvedSpans = typeof redirSpans === "function" ? redirSpans() : redirSpans;
			spansLoaded = true;
		}
		const spans = resolvedSpans?.[idx] === undefined ? undefined : [resolvedSpans[idx] as string];
		if (isGuardedPath(t, rawContext, spans)) return t;
	}
	return undefined;
}

/** Last path argument (options and env assignments skipped). Words include the command at [0]. */
function lastPathArg(words: string[]): string | undefined {
	const args = words
		.slice(1)
		.filter((w) => w !== "" && !w.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
	if (args.length === 0) return undefined;
	return args[args.length - 1];
}

/**
 * What parts the words of inline code. The colon of a drive does not: `\\temp\\x.ts` is not the file that `C:\\temp\\x.ts` names. A drive is
 * one letter at the start of a word: `/tmp/x:/repo/a.ts` is a list of two paths.
 */
const CODE_GAP_RE = /(?:[\s(),;'"`]|(?<!(?:^|[\s(),;'"`=])[A-Za-z]):(?=[\\/])|:(?![\\/]))+/;
const CODE_GAP_OR_EQUALS_RE = /(?:[\s(),;'"`=]|(?<!(?:^|[\s(),;'"`=])[A-Za-z]):(?=[\\/])|:(?![\\/]))+/;

/** First guarded path in inline code (the segment raw text, heredoc bodies included). */
function firstGuardedInCode(text: string): string | undefined {
	const clean = (part: string): string => part.trim().replace(/^[([]+/, "").replace(/[,;:)\]]+$/, "");
	// A quoted string is a candidate whole, exactly as written, before any
	// splitting: splitting `lib/k=build/a.ts` on `=` leaves an excluded
	// `build/` fragment and would let the write through. The splits (here
	// without `=`, below with it) only ever add further candidates.
	const quoted = /'([^']*)'|"([^"]*)"|`([^`]*)`/g;
	let m: RegExpExecArray | null;
	while ((m = quoted.exec(text)) !== null) {
		const inner = m[1] ?? m[2] ?? m[3] ?? "";
		for (const part of [inner, ...inner.split(CODE_GAP_RE)]) {
			const s = clean(part);
			if (s === "" || s.startsWith("-")) continue;
			if (isGuardedPath(s, text)) return s;
		}
	}
	for (const part of text.split(CODE_GAP_OR_EQUALS_RE)) {
		const s = clean(part);
		if (s === "" || s.startsWith("-")) continue;
		if (isGuardedPath(s, text)) return s;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Table-driven writer model: command name -> the paths that invocation
// writes. `cannotCheck` is set when the written names are decided by
// data the guard cannot see (a patch file's headers, an archive's member
// list, a dynamic awk expression), which fails closed per ADR-0002.
// Deletion/metadata commands (rm, unlink, chmod, chown) are absent on
// purpose: neither the frozen baseline nor the previous guard treated
// them as source writes, so they are not newly blocked here.
// ---------------------------------------------------------------------------

interface WriterOutcome {
	paths: string[];
	cannotCheck?: string;
}

interface ParsedOptions {
	operands: string[];
	flags: Set<string>;
	values: Map<string, string[]>;
}

/** GNU-style option scan (options may follow operands): short options in `argShorts` and long options in `argLongs` take the rest of the word or the next word. Long options in `optLongs` take an optional argument only in `--opt=value` form; a bare `--opt` consumes no next word (e.g. split `--numeric-suffixes[=FROM]`). */
function parseOptions(texts: string[], argShorts: string, argLongs: readonly string[], optLongs: readonly string[] = []): ParsedOptions {
	const operands: string[] = [];
	const flags = new Set<string>();
	const values = new Map<string, string[]>();
	const longArgs = new Set(argLongs);
	const optArgs = new Set(optLongs);
	const pushVal = (key: string, value: string): void => {
		const list = values.get(key) ?? [];
		list.push(value);
		values.set(key, list);
	};
	let ended = false;
	for (let i = 1; i < texts.length; i++) {
		const t = texts[i];
		if (t === "") continue;
		if (!ended && t === "--") {
			ended = true;
			continue;
		}
		if (!ended && t.length > 2 && t.startsWith("--")) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t.slice(2) : t.slice(2, eq);
			flags.add(`l:${name}`);
			if (eq !== -1) pushVal(`l:${name}`, t.slice(eq + 1));
			else if (longArgs.has(name) && i + 1 < texts.length) pushVal(`l:${name}`, texts[++i]);
			else if (optArgs.has(name)) {
				// Optional-argument long option without `=`: a flag only, the next word stays an operand.
			}
			continue;
		}
		if (!ended && t.length > 1 && t.startsWith("-") && t !== "-") {
			for (let j = 1; j < t.length; j++) {
				const ch = t[j];
				flags.add(`s:${ch}`);
				if (!argShorts.includes(ch)) continue;
				let rest = t.slice(j + 1);
				if (rest.startsWith("=")) rest = rest.slice(1);
				if (rest !== "") pushVal(`s:${ch}`, rest);
				else if (i + 1 < texts.length) pushVal(`s:${ch}`, texts[++i]);
				break;
			}
			continue;
		}
		operands.push(t);
	}
	return { operands, flags, values };
}

function optValues(p: ParsedOptions, short: string, longs: readonly string[]): string[] {
	const out: string[] = [];
	if (short !== "") out.push(...(p.values.get(`s:${short}`) ?? []));
	for (const name of longs) out.push(...(p.values.get(`l:${name}`) ?? []));
	return out;
}

function lastOptValue(p: ParsedOptions, short: string, longs: readonly string[]): string | undefined {
	const values = optValues(p, short, longs);
	return values.length > 0 ? values[values.length - 1] : undefined;
}

function hasAnyOpt(p: ParsedOptions, shorts: string, longs: readonly string[]): boolean {
	for (const ch of shorts) if (p.flags.has(`s:${ch}`)) return true;
	for (const name of longs) if (p.flags.has(`l:${name}`)) return true;
	return false;
}

/** Trailing-slash-stripped last path component. */
function pathBase(p: string): string {
	const t = p.replace(/\/+$/, "");
	const i = t.lastIndexOf("/");
	return i >= 0 ? t.slice(i + 1) : t;
}

function joinPath(dir: string, name: string): string {
	if (name.startsWith("/") || dir === "") return name;
	return dir.endsWith("/") ? dir + name : `${dir}/${name}`;
}

/** A destination may itself be the file, or a directory each source lands in by basename: both readings are candidates (syntax only, no filesystem). */
function destCandidates(dest: string, sources: string[]): string[] {
	return [dest, ...sources.map((s) => joinPath(dest, pathBase(s)))];
}

/** Directory names holding build output or scratch data rather than sources. */
const SCRATCH_DIR_NAMES = new Set(["dist", "build", "out", "coverage", "node_modules", ".cache", ".dart_tool", "tmp", "temp"]);

/**
 * True when a directory must be treated as source area for writers whose
 * output file names are decided by data the guard cannot see (archive
 * members, a recursively copied tree). Purely syntactic, like the rest of
 * the guard, which never learns the working directory: absolute, `~`- and
 * `$`-rooted paths (the temp roots included), paths that climb
 * out with a leading `..`, and paths with a scratch/output segment are
 * safe; every other relative path, including `.` itself, lies inside the
 * working tree, where those unseen names can land on guarded sources.
 */
function isSourceAreaDir(dir: string): boolean {
	const s = dir.trim();
	if (s === "") return true;
	if (isTempPath(s)) return false;
	if (s.startsWith("/") || s.startsWith("~") || s.startsWith("$")) return false;
	const segs: string[] = [];
	for (const part of s.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (segs.length === 0) return false;
			segs.pop();
			continue;
		}
		segs.push(part);
	}
	return !segs.some((seg) => SCRATCH_DIR_NAMES.has(seg));
}

/** A recursive copy into source area writes names only the copied tree knows, so it fails closed; the plain destCandidates stay as paths. */
function recursiveCopyOutcome(base: string, destDir: string, sources: string[], paths: string[]): WriterOutcome {
	const dirs = [destDir, ...sources.map((s) => joinPath(destDir, pathBase(s)))];
	return dirs.some((d) => isSourceAreaDir(d)) ? { paths, cannotCheck: `${base} write target cannot be checked` } : { paths };
}

/** cp/mv/install/ln: `-t DIR` collects DIR/basename(source), `-T` pins the last operand, otherwise the last operand is read both ways; mv also writes (moves away) its sources. */
function copyLikeWriter(kind: "cp" | "mv" | "install" | "ln") {
	return (texts: string[]): WriterOutcome => {
		const argShorts = kind === "install" ? "mogSt" : "St";
		const p = parseOptions(texts, argShorts, ["target-directory", "suffix", "mode", "owner", "group", "context"]);
		if (kind === "install" && hasAnyOpt(p, "d", ["directory"])) return { paths: p.operands };
		const targetDir = lastOptValue(p, "t", ["target-directory"]);
		const recursive = kind === "cp" && hasAnyOpt(p, "rRa", ["recursive", "archive"]);
		const sources = p.operands;
		if (targetDir !== undefined) {
			const paths = sources.map((s) => joinPath(targetDir, pathBase(s)));
			if (kind === "mv") paths.push(...sources);
			return recursive ? recursiveCopyOutcome(kind, targetDir, sources, paths) : { paths };
		}
		if (sources.length === 0) return { paths: [] };
		if (kind === "ln" && sources.length === 1) return { paths: [joinPath(".", pathBase(sources[0]))] };
		if (sources.length === 1) return { paths: [] };
		const dest = sources[sources.length - 1];
		const srcs = sources.slice(0, -1);
		const paths = hasAnyOpt(p, "T", ["no-target-directory"]) ? [dest] : destCandidates(dest, srcs);
		if (kind === "mv") paths.push(...srcs);
		return recursive ? recursiveCopyOutcome(kind, dest, srcs, paths) : { paths };
	};
}

function operandsWriter(argShorts: string, argLongs: readonly string[] = [], optLongs: readonly string[] = []) {
	return (texts: string[]): WriterOutcome => ({ paths: parseOptions(texts, argShorts, argLongs, optLongs).operands.filter((o) => o !== "-") });
}

function patchWriter(texts: string[]): WriterOutcome {
	let dry = false;
	let out: string | undefined;
	let dir: string | undefined;
	const operands: string[] = [];
	const argLongs = new Set(["directory", "output", "reject-file", "prefix", "suffix", "strip", "input", "fuzz", "quoting-style", "read-only", "version-control", "backup-prefix", "basename-prefix"]);
	let ended = false;
	for (let i = 1; i < texts.length; i++) {
		const t = texts[i];
		if (t === "") continue;
		if (!ended && t === "--") {
			ended = true;
			continue;
		}
		if (!ended && t.length > 2 && t.startsWith("--")) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t.slice(2) : t.slice(2, eq);
			if (name === "dry-run" || name === "check") dry = true;
			let value = eq === -1 ? undefined : t.slice(eq + 1);
			if (value === undefined && argLongs.has(name) && i + 1 < texts.length) value = texts[++i];
			if (name === "output") out = value;
			if (name === "directory") dir = value;
			continue;
		}
		if (!ended && t.length > 1 && t.startsWith("-") && t !== "-") {
			for (let j = 1; j < t.length; j++) {
				const ch = t[j];
				if (ch === "C") dry = true;
				if (!"doprBFYzi".includes(ch)) continue;
				let rest = t.slice(j + 1);
				if (rest.startsWith("=")) rest = rest.slice(1);
				const value = rest !== "" ? rest : i + 1 < texts.length ? texts[++i] : undefined;
				if (ch === "o") out = value;
				if (ch === "d") dir = value;
				break;
			}
			continue;
		}
		operands.push(t);
	}
	if (dry) return { paths: [] };
	if (out !== undefined) return { paths: [joinPath(dir ?? "", out)] };
	if (operands.length > 0) return { paths: [joinPath(dir ?? "", operands[0])] };
	return { paths: [], cannotCheck: "patch target cannot be checked" };
}

function tarWriter(texts: string[]): WriterOutcome {
	let mode = "";
	let toStdout = false;
	let dir: string | undefined;
	let archive: string | undefined;
	const members: string[] = [];
	const argLongs = new Set(["file", "directory", "exclude", "exclude-from", "files-from", "transform", "strip-components", "occurrence", "newer", "after-date", "owner", "group", "mode", "format", "record-size", "blocking-factor", "label", "use-compress-program", "listed-incremental", "starting-file", "checkpoint-action", "seek", "hole-detection"]);
	const modeLongs: Record<string, string> = { extract: "x", get: "x", create: "c", list: "t", diff: "d", compare: "d", append: "r", update: "u", catenate: "A", concatenate: "A", delete: "c" };
	let cur = 1;
	const takeValue = (rest: string): string | undefined => {
		if (rest !== "") return rest.startsWith("=") ? rest.slice(1) : rest;
		if (cur + 1 < texts.length) return texts[++cur];
		return undefined;
	};
	const processCluster = (cluster: string): void => {
		for (let j = 0; j < cluster.length; j++) {
			const ch = cluster[j];
			if ("ctxrudA".includes(ch)) {
				mode = ch;
				continue;
			}
			if (ch === "O") {
				toStdout = true;
				continue;
			}
			if ("fCbBFHIKLMNTVXsg".includes(ch)) {
				const value = takeValue(cluster.slice(j + 1));
				if (ch === "f") archive = value;
				if (ch === "C") dir = value;
				break;
			}
		}
	};
	let ended = false;
	for (cur = 1; cur < texts.length; cur++) {
		const t = texts[cur];
		if (t === "") continue;
		if (!ended && cur === 1 && /^[A-Za-z]+$/.test(t)) {
			processCluster(t);
			continue;
		}
		if (!ended && t === "--") {
			ended = true;
			continue;
		}
		if (!ended && t.length > 2 && t.startsWith("--")) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t.slice(2) : t.slice(2, eq);
			if (modeLongs[name] !== undefined) mode = modeLongs[name];
			if (name === "to-stdout") toStdout = true;
			let value = eq === -1 ? undefined : t.slice(eq + 1);
			if (value === undefined && argLongs.has(name)) value = takeValue("");
			if (name === "file") archive = value;
			if (name === "directory") dir = value;
			continue;
		}
		if (!ended && t.length > 1 && t.startsWith("-") && t !== "-") {
			processCluster(t.slice(1));
			continue;
		}
		members.push(t);
	}
	if (mode === "x") {
		if (toStdout) return { paths: [] };
		if (members.length === 0) return { paths: [], cannotCheck: "tar target cannot be checked" };
		return { paths: members.map((m) => joinPath(dir ?? "", m)) };
	}
	if (mode === "c" || mode === "r" || mode === "u" || mode === "A") {
		return { paths: archive !== undefined && archive !== "-" ? [archive] : [] };
	}
	return { paths: [] };
}

function unzipWriter(texts: string[]): WriterOutcome {
	let noWrite = false;
	let exclude = false;
	let dir: string | undefined;
	const operands: string[] = [];
	for (let i = 1; i < texts.length; i++) {
		const t = texts[i];
		if (t === "") continue;
		// Info-ZIP unzip accepts options after the zipfile (`unzip a.zip -d
		// lib`, `unzip a.zip x.ts -d lib`), so option words are read in any
		// position; after `-x`/`-i` only `-d` still reads as an option and
		// the remaining words are the exclude/include member list.
		if (t.length > 1 && t.startsWith("-") && t !== "-" && (!exclude || t[1] === "d")) {
			for (let j = 1; j < t.length; j++) {
				const ch = t[j];
				if ("pcltvZ".includes(ch)) noWrite = true;
				if (ch === "x" || ch === "i") {
					exclude = true;
					break;
				}
				if ("dPO".includes(ch)) {
					let rest = t.slice(j + 1);
					if (rest.startsWith("=")) rest = rest.slice(1);
					const value = rest !== "" ? rest : i + 1 < texts.length ? texts[++i] : undefined;
					if (ch === "d") dir = value;
					break;
				}
			}
			continue;
		}
		if (!exclude) operands.push(t);
	}
	if (noWrite) return { paths: [] };
	if (operands.length <= 1) {
		// No member list: the archive contents name the extracted files,
		// which fails closed unless they all land in a scratch directory.
		if (dir !== undefined && !isSourceAreaDir(dir)) return { paths: [] };
		return { paths: [], cannotCheck: "unzip target cannot be checked" };
	}
	return { paths: operands.slice(1).map((m) => joinPath(dir ?? "", m)) };
}

/** The double-quoted awk string starting at `start`, backslash escapes collapsed to the escaped character. */
function awkStringAt(program: string, start: number): string {
	let out = "";
	for (let i = start + 1; i < program.length; i++) {
		const c = program[i];
		if (c === "\\" && i + 1 < program.length) {
			out += program[++i];
			continue;
		}
		if (c === '"') break;
		out += c;
	}
	return out;
}

function awkWriter(texts: string[]): WriterOutcome {
	const base = baseName(texts[0] ?? "awk");
	const programParts: string[] = [];
	let programFromFile = false;
	let sawPositionalProgram = false;
	let inplace = false;
	const inputs: string[] = [];
	const argLongs = new Set(["assign", "field-separator", "file", "source", "include", "load", "exec", "lint", "optimize", "profile", "sandbox", "characters-as-bytes"]);
	let ended = false;
	for (let i = 1; i < texts.length; i++) {
		const t = texts[i];
		if (t === "") continue;
		if (!sawPositionalProgram && !programFromFile) {
			if (!ended && t === "--") {
				ended = true;
				continue;
			}
			if (!ended && t.length > 2 && t.startsWith("--")) {
				const eq = t.indexOf("=");
				const name = eq === -1 ? t.slice(2) : t.slice(2, eq);
				let value = eq === -1 ? undefined : t.slice(eq + 1);
				if (value === undefined && argLongs.has(name) && i + 1 < texts.length) value = texts[++i];
				if (name === "source" && value !== undefined) programParts.push(value);
				if (name === "file" || name === "exec") programFromFile = true;
				if ((name === "include" || name === "load") && value === "inplace") inplace = true;
				continue;
			}
			if (!ended && t.length > 1 && t.startsWith("-") && t !== "-") {
				for (let j = 1; j < t.length; j++) {
					const ch = t[j];
					if (!"FvfWileE".includes(ch)) continue;
					let rest = t.slice(j + 1);
					if (rest.startsWith("=")) rest = rest.slice(1);
					const value = rest !== "" ? rest : i + 1 < texts.length ? texts[++i] : undefined;
					if (ch === "e" && value !== undefined) programParts.push(value);
					if (ch === "f" || ch === "E") programFromFile = true;
					if ((ch === "i" || ch === "l") && value === "inplace") inplace = true;
					break;
				}
				continue;
			}
			if (programParts.length > 0) {
				if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) && t !== "-") inputs.push(t);
				continue;
			}
			programParts.push(t);
			sawPositionalProgram = true;
			continue;
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue;
		if (t !== "-") inputs.push(t);
	}
	const paths: string[] = inplace ? [...inputs] : [];
	const program = programParts.length > 0 ? programParts.join("\n") : undefined;
	// A program read from a file (`-f`, `--file`, `-E`, `--exec`) can hold
	// any redirection, and the guard cannot see the file: fails closed.
	let cannotCheck: string | undefined = programFromFile ? `${base} write target cannot be checked` : undefined;
	if (program !== undefined) {
		if (/\bsystem\s*\(/.test(program)) cannotCheck = `${base} write target cannot be checked`;
		const printRe = /\bprintf?\b/g;
		let m: RegExpExecArray | null;
		while (cannotCheck === undefined && (m = printRe.exec(program)) !== null) {
			let paren = 0;
			let inStr = false;
			let escaped = false;
			for (let pos = m.index + m[0].length; pos < program.length; pos++) {
				const c = program[pos];
				if (escaped) {
					escaped = false;
					continue;
				}
				if (inStr) {
					if (c === "\\") escaped = true;
					else if (c === '"') inStr = false;
					continue;
				}
				if (c === '"') {
					inStr = true;
					continue;
				}
				if (c === "(") paren++;
				else if (c === ")") paren = Math.max(0, paren - 1);
				else if (paren === 0 && (c === ";" || c === "}" || c === "\n")) break;
				else if (paren === 0 && c === "|" && program[pos + 1] !== "|" && program[pos - 1] !== "|") {
					cannotCheck = `${base} write target cannot be checked`;
					break;
				} else if (paren === 0 && c === ">" && program[pos + 1] !== "=") {
					let ti = pos + 1;
					if (program[ti] === ">") ti++;
					while (ti < program.length && /\s/.test(program[ti])) ti++;
					if (program[ti] === '"') paths.push(awkStringAt(program, ti));
					else cannotCheck = `${base} write target cannot be checked`;
					break;
				}
			}
		}
		if (cannotCheck === undefined && /\|&/.test(program)) cannotCheck = `${base} write target cannot be checked`;
	}
	return cannotCheck === undefined ? { paths } : { paths, cannotCheck };
}

/**
 * File names written by a sed script: the `w`/`W` commands and the `w`
 * flag of `s` commands. Commands are tokenised across `{`, `}`, `;` and
 * newlines (blocks may nest and may span several `-e` parts, joined by
 * the caller), with addresses, `s`/`y` bodies, `a`/`i`/`c` text, labels
 * and comments skipped so their contents are never read as commands.
 */
function sedScriptWriteFiles(script: string): string[] {
	const out: string[] = [];
	const n = script.length;
	let i = 0;
	/** Skip to just past the next unescaped `delim` at or after `from`. */
	const skipDelimited = (delim: string, from: number): number => {
		for (let j = from; j < n; j++) {
			if (script[j] === "\\") j++;
			else if (script[j] === delim) return j + 1;
			else if (script[j] === "\n" && delim !== "\n") return j;
		}
		return n;
	};
	const readPath = (from: number): void => {
		let j = from;
		while (j < n && (script[j] === " " || script[j] === "\t")) j++;
		let end = j;
		while (end < n && script[end] !== " " && script[end] !== "\t" && script[end] !== "\n" && script[end] !== ";" && script[end] !== "}") end++;
		if (end > j) out.push(script.slice(j, end));
		i = end;
	};
	const skipToken = (from: number): void => {
		let j = from;
		while (j < n && (script[j] === " " || script[j] === "\t")) j++;
		while (j < n && script[j] !== " " && script[j] !== "\t" && script[j] !== "\n" && script[j] !== ";" && script[j] !== "}") j++;
		i = j;
	};
	while (i < n) {
		const c = script[i];
		if (c === " " || c === "\t" || c === ";" || c === "{" || c === "}" || c === "\n" || c === "!") {
			i++;
			continue;
		}
		if (c === "#") {
			while (i < n && script[i] !== "\n") i++;
			continue;
		}
		// Up to two addresses (`1`, `$`, `/re/`, `\crec`, `+N`, `~N`, `,` range).
		let sawAddress = true;
		while (sawAddress && i < n) {
			sawAddress = false;
			while (i < n && /[0-9$,~+!\s]/.test(script[i])) {
				sawAddress = true;
				i++;
			}
			if (script[i] === "/") {
				i = skipDelimited("/", i + 1);
				sawAddress = true;
			} else if (script[i] === "\\" && i + 1 < n && !/[0-9]/.test(script[i + 1])) {
				i = skipDelimited(script[i + 1], i + 2);
				sawAddress = true;
			}
		}
		if (i >= n) break;
		const cmd = script[i++];
		if (cmd === "s" || cmd === "y") {
			const delim = script[i];
			if (delim === undefined || delim === "\n") continue;
			i = skipDelimited(delim, i + 1);
			i = skipDelimited(delim, i);
			if (cmd === "s") {
				let j = i;
				while (j < n && /[0-9A-Za-z]/.test(script[j])) {
					if (script[j] === "w") {
						readPath(j + 1);
						j = i;
						break;
					}
					j++;
				}
				i = j;
			}
			continue;
		}
		if (cmd === "w" || cmd === "W") {
			readPath(i);
			continue;
		}
		if (cmd === "a" || cmd === "i" || cmd === "c") {
			while (i < n && (script[i] !== "\n" || script[i - 1] === "\\")) i++;
			continue;
		}
		if (cmd === "e") {
			while (i < n && script[i] !== "\n" && script[i] !== ";" && script[i] !== "}") i++;
			continue;
		}
		if (cmd === "r" || cmd === "R" || cmd === "F" || cmd === ":" || cmd === "b" || cmd === "t" || cmd === "T") {
			skipToken(i);
			continue;
		}
		// Every other command letter takes no file argument.
	}
	return out;
}

function sedWriter(texts: string[]): WriterOutcome {
	const scripts: string[] = [];
	const inputs: string[] = [];
	let hasScript = false;
	let scriptFromFile = false;
	for (let i = 1; i < texts.length; i++) {
		const t = texts[i];
		if (t === "") continue;
		if (t.length > 2 && t.startsWith("--")) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t.slice(2) : t.slice(2, eq);
			let value = eq === -1 ? undefined : t.slice(eq + 1);
			if (value === undefined && (name === "expression" || name === "file" || name === "line-length") && i + 1 < texts.length) value = texts[++i];
			if (name === "expression" && value !== undefined) {
				scripts.push(value);
				hasScript = true;
			}
			if (name === "file") {
				hasScript = true;
				scriptFromFile = true;
			}
			continue;
		}
		if (t.length > 1 && t.startsWith("-") && t !== "-") {
			for (let j = 1; j < t.length; j++) {
				const ch = t[j];
				if (ch === "e" || ch === "f" || ch === "l") {
					let rest = t.slice(j + 1);
					if (rest.startsWith("=")) rest = rest.slice(1);
					const value = rest !== "" ? rest : i + 1 < texts.length ? texts[++i] : undefined;
					if (ch === "e" && value !== undefined) scripts.push(value);
					if (ch === "f") scriptFromFile = true;
					if (ch !== "l") hasScript = true;
					break;
				}
				if (ch === "i") break;
			}
			continue;
		}
		if (!hasScript) {
			scripts.push(t);
			hasScript = true;
		} else inputs.push(t);
	}
	// Blocks can span -e parts (`-e '1{' -e 'w f' -e '}'`), so the parts
	// are joined into the one script sed runs before tokenising.
	const paths: string[] = scripts.length > 0 ? sedScriptWriteFiles(scripts.join("\n")) : [];
	if (sedInPlace(texts)) paths.push(...inputs);
	// A script read from a file (`-f`, `--file`) can hold any `w` command
	// and the guard cannot see the file: fails closed (accepted false
	// positive, mirrored in the test name).
	if (scriptFromFile) return { paths, cannotCheck: "sed write target cannot be checked" };
	return { paths };
}

function perlWriter(texts: string[]): WriterOutcome {
	if (!perlInPlace(texts)) return { paths: [] };
	const inputs: string[] = [];
	let hasInlineScript = false;
	let sawOperand = false;
	for (let i = 1; i < texts.length; i++) {
		const t = texts[i];
		if (t === "") continue;
		if (t.length > 1 && t.startsWith("-") && t !== "-") {
			for (let j = 1; j < t.length; j++) {
				const ch = t[j];
				if (ch === "e" || ch === "E") {
					hasInlineScript = true;
					if (t.slice(j + 1) === "" && i + 1 < texts.length) i++;
					break;
				}
				if ("IMmx".includes(ch)) {
					if (t.slice(j + 1) === "" && i + 1 < texts.length) i++;
					break;
				}
				if (ch === "i") break;
			}
			continue;
		}
		if (!hasInlineScript && !sawOperand) {
			sawOperand = true;
			continue;
		}
		sawOperand = true;
		inputs.push(t);
	}
	return { paths: inputs };
}

/** Values of one output option spelled `-o`, `-soFILE`, `-o FILE`, `--output=FILE` or `--output FILE`. */
function scanOutputOption(texts: string[], short: string, longs: readonly string[]): string[] {
	const out: string[] = [];
	for (let i = 1; i < texts.length; i++) {
		const t = texts[i];
		if (t.length > 2 && t.startsWith("--")) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t.slice(2) : t.slice(2, eq);
			if (!longs.includes(name)) continue;
			if (eq !== -1) out.push(t.slice(eq + 1));
			else if (i + 1 < texts.length) out.push(texts[++i]);
			continue;
		}
		if (short !== "" && t.length > 1 && t.startsWith("-") && t !== "-" && !t.startsWith("--")) {
			const at = t.indexOf(short, 1);
			if (at === -1) continue;
			let rest = t.slice(at + 1);
			if (rest.startsWith("=")) rest = rest.slice(1);
			if (rest !== "") out.push(rest);
			else if (i + 1 < texts.length) out.push(texts[++i]);
		}
	}
	return out;
}

function rsyncWriter(texts: string[]): WriterOutcome {
	const p = parseOptions(texts, "BefMT", ["exclude", "include", "exclude-from", "include-from", "files-from", "filter", "temp-dir", "backup-dir", "suffix", "port", "address", "password-file", "bwlimit", "timeout", "compress-level", "skip-compress", "compare-dest", "copy-dest", "link-dest", "max-size", "min-size", "modify-window", "out-format", "iconv", "chown", "chmod", "usermap", "groupmap", "remote-option", "rsync-path", "log-file", "write-batch", "only-write-batch", "read-batch", "protocol", "checksum-seed", "block-size", "max-delete", "partial-dir", "rsh", "daemon", "config", "sockopts", "outbuf", "stop-at", "time-limit", "contimeout", "msgs2stderr"]);
	if (hasAnyOpt(p, "n", ["dry-run"])) return { paths: [] };
	if (p.operands.length < 2) return { paths: p.operands };
	const dest = p.operands[p.operands.length - 1];
	const sources = p.operands.slice(0, -1);
	const paths = destCandidates(dest, sources);
	if (p.flags.has("l:remove-source-files")) paths.push(...sources);
	// A recursive transfer into a remote destination writes nothing here.
	const remoteDest = /^[^/\s]*:/.test(dest);
	if (!remoteDest && hasAnyOpt(p, "ra", ["recursive", "archive"])) return recursiveCopyOutcome("rsync", dest, sources, paths);
	return { paths };
}

/** A csplit `-b` sprintf format with its conversions evaluated at 0 (`%02d.ts` -> `0.ts`), enough to judge the output names' paths and extensions. */
function csplitFormattedSuffix(format: string): string {
	return format.replace(/%%|%[-+ #0]*\d*(?:\.\d+)?[diouxXeEfFgGcs]/g, (m) => (m === "%%" ? "%" : "0"));
}

function compressWriter(texts: string[]): WriterOutcome {
	const p = parseOptions(texts, "S", ["suffix"]);
	if (hasAnyOpt(p, "ctl", ["stdout", "to-stdout", "test", "list"])) return { paths: [] };
	const base = baseName(texts[0]);
	const decompress =
		base === "gunzip" || base === "bunzip2" || base === "unxz" || hasAnyOpt(p, "d", ["decompress"]);
	const paths: string[] = [];
	for (const operand of p.operands) {
		if (operand === "-") continue;
		paths.push(operand);
		if (!decompress) continue;
		// Decompression writes the operand with its compression suffix off.
		if (/\.tgz$/i.test(operand)) paths.push(`${operand.slice(0, -4)}.tar`);
		else if (/\.(?:gz|bz2|bz|xz|lzma|zst|z)$/i.test(operand)) paths.push(operand.replace(/\.[^./]+$/, ""));
	}
	return { paths };
}

const WRITER_TABLE: Record<string, (texts: string[]) => WriterOutcome> = {
	dd: (texts) => {
		const paths: string[] = [];
		for (const t of texts.slice(1)) {
			const m = /^of=(.*)$/.exec(t);
			if (m !== null && m[1] !== "") paths.push(m[1]);
		}
		return { paths };
	},
	truncate: operandsWriter("sr", ["size", "reference"]),
	touch: operandsWriter("drt", ["date", "reference", "time"]),
	shred: operandsWriter("ns", ["iterations", "size"]),
	tee: operandsWriter("", [], ["output-error"]),
	mkdir: operandsWriter("mZ", ["mode", "context"]),
	cp: copyLikeWriter("cp"),
	mv: copyLikeWriter("mv"),
	install: copyLikeWriter("install"),
	ln: copyLikeWriter("ln"),
	patch: patchWriter,
	tar: tarWriter,
	unzip: unzipWriter,
	zip: (texts) => {
		const p = parseOptions(texts, "bt", []);
		return { paths: p.operands.length > 0 ? [p.operands[0]] : [] };
	},
	awk: awkWriter,
	gawk: awkWriter,
	mawk: awkWriter,
	nawk: awkWriter,
	sort: (texts) => {
		const p = parseOptions(texts, "koStT", ["key", "output", "field-separator", "buffer-size", "temporary-directory", "parallel", "random-source"]);
		const out = lastOptValue(p, "o", ["output"]);
		return { paths: out === undefined ? [] : [out] };
	},
	uniq: (texts) => {
		const p = parseOptions(texts, "fsw", ["skip-fields", "skip-chars", "check-chars"]);
		return { paths: p.operands.length > 1 ? [p.operands[1]] : [] };
	},
	split: (texts) => {
		const p = parseOptions(texts, "abClnt", ["suffix-length", "bytes", "line-bytes", "lines", "number", "separator", "filter", "additional-suffix"], ["numeric-suffixes", "hex-suffixes"]);
		const paths: string[] = [];
		const prefix = p.operands.length > 1 ? p.operands[1] : undefined;
		if (prefix !== undefined) paths.push(prefix);
		const lenParsed = Number.parseInt(lastOptValue(p, "a", ["suffix-length"]) ?? "", 10);
		const len = Number.isInteger(lenParsed) && lenParsed > 0 && lenParsed <= 8 ? lenParsed : 2;
		const firstSuffix = (hasAnyOpt(p, "dx", ["numeric-suffixes", "hex-suffixes"]) ? "0" : "a").repeat(len);
		const suffix = lastOptValue(p, "", ["additional-suffix"]) ?? "";
		paths.push(`${prefix ?? "x"}${firstSuffix}${suffix}`);
		return { paths };
	},
	csplit: (texts) => {
		const p = parseOptions(texts, "bfn", ["suffix-format", "prefix", "digits"]);
		const prefix = lastOptValue(p, "f", ["prefix"]) ?? "xx";
		const paths: string[] = [prefix];
		const format = lastOptValue(p, "b", ["suffix-format"]);
		if (format !== undefined) paths.push(prefix + csplitFormattedSuffix(format));
		else {
			const digitsParsed = Number.parseInt(lastOptValue(p, "n", ["digits"]) ?? "", 10);
			const digits = Number.isInteger(digitsParsed) && digitsParsed > 0 && digitsParsed <= 8 ? digitsParsed : 2;
			paths.push(prefix + "0".repeat(digits));
		}
		return { paths };
	},
	sed: sedWriter,
	perl: perlWriter,
	sponge: (texts) => {
		const p = parseOptions(texts, "", []);
		return { paths: p.operands.slice(0, 1) };
	},
	xxd: (texts) => {
		const p = parseOptions(texts, "cglnso", ["cols", "groupsize", "len", "seek", "name", "offset"]);
		if (!hasAnyOpt(p, "r", ["revert"])) return { paths: [] };
		return { paths: p.operands.length > 1 ? [p.operands[1]] : [] };
	},
	curl: (texts) => ({ paths: scanOutputOption(texts, "o", ["output"]) }),
	wget: (texts) => ({ paths: scanOutputOption(texts, "O", ["output-document"]) }),
	openssl: (texts) => {
		const paths: string[] = [];
		for (let i = 1; i < texts.length; i++) {
			if (texts[i] === "-out" && i + 1 < texts.length) paths.push(texts[++i]);
			else if (texts[i].startsWith("-out=")) paths.push(texts[i].slice(5));
		}
		return { paths };
	},
	gzip: compressWriter,
	gunzip: compressWriter,
	bzip2: compressWriter,
	bunzip2: compressWriter,
	xz: compressWriter,
	unxz: compressWriter,
	rsync: rsyncWriter,
};

function writerOutcome(cmdWords: BashWord[]): { base: string; outcome: WriterOutcome } | undefined {
	if (cmdWords.length === 0) return undefined;
	const texts = cmdWords.map((w) => w.text);
	const base = baseName(texts[0]);
	const handler = WRITER_TABLE[base];
	if (handler === undefined) return undefined;
	const outcome =
		texts.slice(1).some((t) => t === "--help" || t === "--version") ? { paths: [] } : handler(texts);
	// Frozen-baseline floor for the commands it already covered: its last
	// path argument stays a candidate, so spellings the table reads more
	// narrowly (for example `rsync --dry-run src lib/a.ts`, where its
	// last-argument scan ignores `--dry-run`) are never newly allowed.
	if (base === "cp" || base === "mv" || base === "install" || base === "rsync") {
		const last = lastPathArg(texts);
		if (last !== undefined && !outcome.paths.includes(last)) outcome.paths.push(last);
	}
	return { base, outcome };
}

/** True for a word that can be a plain path argument: no `key=` prefix, not an option. */
function isBarePathWord(t: string): boolean {
	return t !== "" && !t.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t);
}

/**
 * True when `t` carries `p` inside it rather than being `p`: the value part
 * of `key=value` (`dd of=`, `--output=`) or of an attached short option
 * (`-oPATH`, `-soPATH`). The stripped text loses where the value starts, so
 * only the word's own span can tell whether that value really expands a
 * temp variable.
 */
function isValuePartOf(t: string, p: string): boolean {
	if (t === p || t.length <= p.length || !t.endsWith(p)) return false;
	const head = t.slice(0, t.length - p.length);
	if (head.endsWith("=")) return true;
	return /^-[A-Za-z]+$/.test(head);
}

/**
 * Temp trust for one path a writer table produced, decided from the
 * command's own tokens only. A whole-word target, or a value carried inside
 * a word (`dd of=`, `--output=`, `-oPATH`), is judged by that word's exact
 * span, so a real `$TEMP` expansion in a different argument cannot launder a
 * literal one. A name the table composed from a bare path word
 * (`cp a.js "$TEMP/"`, a split prefix, a decompressed name) is trusted only
 * when that word is itself a temp path under its own span. A path no token
 * carries is never trusted (fail closed). Undefined only when the segment
 * has no verified spans, which keeps the legacy whole-context check.
 */
function writeTargetTrust(p: string, cmdWords: BashWord[], raw: string, getSpans?: (parentText: string) => string[] | undefined): string[] | "temp" | undefined {
	if (getSpans === undefined) return undefined;
	const valueSpans: string[] = [];
	let valueCarried = false;
	for (const w of cmdWords) {
		const t = w.text.trim();
		if (t === "" || (t !== p && !isValuePartOf(t, p))) continue;
		valueCarried = true;
		valueSpans.push(...(getSpans(w.text) ?? []));
	}
	if (valueCarried) return valueSpans;
	for (const w of cmdWords) {
		const t = w.text.trim();
		if (!isBarePathWord(t) || !(p.startsWith(t) || t.startsWith(p))) continue;
		if (isTempPath(t, raw, getSpans(w.text))) return "temp";
	}
	return [];
}

function writerViolation(
	cmdWords: BashWord[],
	raw: string,
	getSpansFactory?: () => ((parentText: string) => string[] | undefined) | undefined,
): string | undefined {
	const found = writerOutcome(cmdWords);
	if (found === undefined) return undefined;
	const getSpans = getSpansFactory?.();
	const { base, outcome } = found;
	for (const p of outcome.paths) {
		const trust = writeTargetTrust(p, cmdWords, raw, getSpans);
		if (trust === "temp") continue;
		if (isGuardedPath(p, raw, trust)) return fail(base, p);
	}
	if (outcome.cannotCheck !== undefined) {
		return fail(outcome.cannotCheck, firstGuardedWord(cmdWords.slice(1), raw, getSpans) ?? firstGuardedInCode(raw) ?? base);
	}
	return undefined;
}

/** Stand-in for one item arriving from xargs / find input: a guarded file name, so a simulated invocation only trips when the item lands in a written position. */
const RUNTIME_INPUT_SENTINEL = "__xiegent_runtime_input__.ts";

function outcomeWritesSentinel(outcome: WriterOutcome): boolean {
	return outcome.paths.some((p) => p.includes(RUNTIME_INPUT_SENTINEL) && isGuardedPath(p));
}

/** Placeholder strings an xargs invocation substitutes (`-I{}`, `-i`, `-J replstr`, `--replace[=str]`) between the xargs word and its command. */
function xargsPlaceholders(words: BashWord[], xargsPos: number, start: number): string[] {
	const out: string[] = [];
	const add = (value: string | undefined): void => {
		const v = value === undefined || value === "" ? "{}" : value;
		if (!out.includes(v)) out.push(v);
	};
	for (let i = xargsPos + 1; i < start; i++) {
		const t = words[i].text;
		if (t.startsWith("--replace")) {
			const eq = t.indexOf("=");
			add(eq === -1 ? (i + 1 < start ? words[i + 1].text : undefined) : t.slice(eq + 1));
			continue;
		}
		if (t.length <= 1 || !t.startsWith("-") || t.startsWith("--")) continue;
		for (let j = 1; j < t.length; j++) {
			const ch = t[j];
			if (ch === "I" || ch === "J") {
				const rest = t.slice(j + 1);
				add(rest !== "" ? rest : i + 1 < start ? words[i + 1].text : undefined);
				break;
			}
			if (ch === "i") {
				add(t.slice(j + 1) || undefined);
				break;
			}
			if ("IJLnPsEad".includes(ch)) break;
		}
	}
	return out;
}

/**
 * Returns `words` unchanged when every entry has non-whitespace text (the words `words.filter((w) => w.text.trim() !== "")` keeps),
 * avoiding an allocation on the common path. Only text that starts with a printable ASCII character (33-126, which trim() never
 * strips) skips the check; every other first character, non-ASCII spaces (U+00A0, U+3000, U+2028, U+FEFF ...) included, is judged by trim().
 */
function nonBlankWords(words: BashWord[]): BashWord[] {
	for (let i = 0; i < words.length; i++) {
		const t = words[i].text;
		const c = t.length === 0 ? 0 : t.charCodeAt(0);
		if (c > 32 && c < 127) continue;
		if (t.trim() === "") return words.filter((w) => w.text.trim() !== "");
	}
	return words;
}

/**
 * xargs feeding a writer from the table: the written position filled by
 * its input (appended operands, or a `-I` placeholder standing in one)
 * is only known at run time, so it fails closed. Simulated with the
 * sentinel above, so `xargs cp {} /tmp/` (input only read) and plain
 * readers (`xargs grep`, `xargs -I{} cat {}`) stay allowed.
 */
function xargsWriterViolation(seg: BashSegment, preRaw?: BashWord[], preExpanded?: BashWord[]): string | undefined {
	const rawWords = preRaw ?? nonBlankWords(seg.words);
	if (rawWords.length === 0) return undefined;
	const expanded = preExpanded ?? expandEnvSplitWords(rawWords);
	const wordLists = expanded === rawWords ? [rawWords] : [rawWords, expanded];
	for (const words of wordLists) {
		const scan = scanCommandWords(words);
		if (scan.index === 0) continue;
		let xargsPos = -1;
		for (let i = 0; i < scan.index; i++) {
			if (baseName(words[i].text) === "xargs") {
				xargsPos = i;
				break;
			}
		}
		if (xargsPos === -1) continue;
		for (const start of xargsCommandStarts(words, xargsPos)) {
			const expanded = expandEnvSplitWords(words.slice(start));
			const cmdWords = expanded.slice(scanCommandWords(expanded).index);
			if (cmdWords.length === 0) continue;
			const placeholders = xargsPlaceholders(words, xargsPos, start);
			const candidates: BashWord[][] = [];
			if (placeholders.length > 0) {
				for (const ph of placeholders) {
					if (!cmdWords.some((w) => w.text.includes(ph))) continue;
					candidates.push(cmdWords.map((w) => ({ ...w, text: w.text.split(ph).join(RUNTIME_INPUT_SENTINEL) })));
				}
			} else {
				candidates.push([...cmdWords, { text: RUNTIME_INPUT_SENTINEL, quoted: false }]);
			}
			for (const candidate of candidates) {
				const found = writerOutcome(candidate);
				if (found !== undefined && outcomeWritesSentinel(found.outcome)) {
					return fail("write target decided at run time cannot be checked", firstGuardedInCode(seg.raw) ?? found.base);
				}
			}
		}
	}
	return undefined;
}

/** `find ... -exec writer ... {} ...`: the `{}` position is filled by found paths at run time; simulated like the xargs case. */
function findExecWriterViolation(cmdWords: BashWord[], raw: string): string | undefined {
	for (const code of findExecCodes(cmdWords)) {
		for (const execSeg of parseBashShared(code)) {
			const execWords = execSeg.words.filter((w) => w.text.trim() !== "");
			const inner = execWords.slice(scanCommandWords(execWords).index);
			if (inner.length === 0 || !inner.some((w) => w.text.includes("{}"))) continue;
			const candidate = inner.map((w) => ({ ...w, text: w.text.split("{}").join(RUNTIME_INPUT_SENTINEL) }));
			const found = writerOutcome(candidate);
			if (found !== undefined && outcomeWritesSentinel(found.outcome)) {
				return fail("write target decided at run time cannot be checked", firstGuardedInCode(raw) ?? found.base);
			}
		}
	}
	return undefined;
}

/** True when the wrapper chain holds a `sudo -s` / `sudo -i`, whether or not a command word follows it. */
function sudoShellModeInChain(words: BashWord[]): boolean {
	const limit = scanCommandWords(words).index;
	let sudoPos = -1;
	for (let i = 0; i < limit; i++) {
		if (baseName(words[i].text) === "sudo") {
			sudoPos = i;
			break;
		}
	}
	if (sudoPos === -1) return false;
	for (let i = sudoPos + 1; i < words.length; ) {
		const w = words[i];
		const t = w.text;
		if (t === "--") return false;
		if (!w.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
			i++;
			continue;
		}
		if (t.startsWith("--")) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t : t.slice(0, eq);
			if (name === "--shell" || name === "--login") return true;
			i += eq === -1 && WRAPPER_LONG_ARG_OPTIONS.has(name) ? 2 : 1;
			continue;
		}
		if (t.length > 1 && t.startsWith("-") && /[A-Za-z]/.test(t[1])) {
			let skipNext = false;
			for (let j = 1; j < t.length && /[A-Za-z]/.test(t[j]); j++) {
				const flag = t[j];
				if (flag === "s" || flag === "i") return true;
				if ("ughpCcDRTU".includes(flag)) {
					skipNext = t.slice(j + 1) === "";
					break;
				}
			}
			i += skipNext ? 2 : 1;
			continue;
		}
		return false;
	}
	return false;
}

/** Long xargs options whose argument is required (a separate word is consumed). */
const XARGS_REQUIRED_LONG_OPTIONS = new Set(["--max-args", "--max-procs", "--max-chars", "--arg-file", "--delimiter", "--process-slot-var"]);

/** Long xargs options whose argument is optional: GNU takes it only via `=`, other parsings may take the next word. */
const XARGS_OPTIONAL_LONG_OPTIONS = new Set(["--replace", "--max-lines", "--eof"]);

/**
 * Candidate command starts after the xargs at `xargsPos`: xargs options
 * are skipped (`-0`, clusters, options taking the rest of the cluster
 * or the next word), and an optional-argument long option (`--replace`)
 * yields both readings of the following word (command, or the option's
 * argument with the command after it) so neither spelling can hide the
 * command xargs will run.
 */
function xargsCommandStarts(words: BashWord[], xargsPos: number): number[] {
	let i = xargsPos + 1;
	let ambiguous = false;
	while (i < words.length) {
		const t = words[i].text;
		if (t === "--") {
			i++;
			break;
		}
		if (t.startsWith("--") && t.length > 2) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t : t.slice(0, eq);
			if (eq === -1 && XARGS_OPTIONAL_LONG_OPTIONS.has(name)) ambiguous = true;
			i += eq === -1 && XARGS_REQUIRED_LONG_OPTIONS.has(name) ? 2 : 1;
			continue;
		}
		if (t.length > 1 && t.startsWith("-")) {
			let consumedNext = false;
			for (let j = 1; j < t.length; j++) {
				const flag = t[j];
				if ("IJLnPsEad".includes(flag)) {
					consumedNext = t.slice(j + 1) === "";
					break;
				}
				if (flag === "i" || flag === "e") break;
				if (!/[A-Za-z0-9]/.test(flag)) break;
			}
			i += consumedNext ? 2 : 1;
			continue;
		}
		break;
	}
	if (i >= words.length) return [];
	const starts = [i];
	if (ambiguous && i + 1 < words.length) starts.push(i + 1);
	return starts;
}

/** True when the argv starting at `start` unwraps to a code runner (or to a command word decided at run time). */
function xargsCandidateIsCodeRunner(words: BashWord[], start: number): boolean {
	const suffix = words.slice(start);
	if (suffix.length === 0) return false;
	if (envSplitPending(suffix)) return true;
	const rawLimit = scanCommandWords(suffix).index;
	for (let envPos = 0; envPos < Math.max(rawLimit, 1) && envPos < suffix.length; envPos++) {
		if (baseName(suffix[envPos].text) === "env" && findEnvSplit(suffix, envPos) !== undefined) return true;
	}
	const expanded = expandEnvSplitWords(suffix);
	const scan = scanCommandWords(expanded);
	if (scan.evalIndex >= 0) return true;
	if (sudoShellModeInChain(expanded)) return true;
	const cmdWords = expanded.slice(scan.index);
	// Wrappers with nothing static behind them (`xargs env`, `xargs sudo`,
	// `xargs nice`): the command word itself arrives from xargs's input.
	if (cmdWords.length === 0) return true;
	if (isDynamicCommandWord(cmdWords[0])) return true;
	if (isCodeRunnerInvocation(cmdWords)) return true;
	const base = baseName(cmdWords[0].text);
	if (base === "find") {
		for (const code of findExecCodes(cmdWords)) {
			if (execCodeRunsCodeRunner(code)) return true;
		}
	}
	return false;
}

/**
 * The answers of {@link execCodeRunsCodeRunner} by exec code, for one {@link bashWriteViolation} call (undefined outside one:
 * nothing is kept). A chain `find -exec xargs find -exec xargs ...` holds the codes of all its inner links, and every
 * level of checkDepth, both word readings of xargsCodeRunnerViolation and both of its callers walk the chain again: without
 * the memo each walk re-reads every inner link (time grew roughly with the cube of the chain length).
 */
let execRunnerMemo: Map<string, boolean> | undefined;

/** True when a command line a find `-exec` runs is (or ends in) a code runner, by xargsCandidateIsCodeRunner on each of its segments. A function of the code text alone. */
function execCodeRunsCodeRunner(code: string): boolean {
	const known = execRunnerMemo?.get(code);
	if (known !== undefined) return known;
	let runs = false;
	for (const execSeg of parseBashShared(code)) {
		if (xargsCandidateIsCodeRunner(execSeg.words.filter((w) => w.text.trim() !== ""), 0)) {
			runs = true;
			break;
		}
	}
	execRunnerMemo?.set(code, runs);
	return runs;
}

/** True when an env in the wrapper chain still shows an unexpanded `-S` (no split-string word is visible, so split input would supply it). */
function envSplitPending(words: BashWord[]): boolean {
	const limit = scanCommandWords(words).index;
	for (let envPos = 0; envPos < limit; envPos++) {
		if (baseName(words[envPos].text) !== "env") continue;
		if (findEnvSplit(words, envPos) !== undefined) continue;
		for (let i = envPos + 1; i < words.length; i++) {
			const t = words[i].text;
			if (t === "--split-string" || t.startsWith("--split-string=")) return true;
			if (/^-[A-Za-z]*S/.test(t)) return true;
			if (!t.startsWith("-") || t === "--") break;
		}
	}
	return false;
}

/**
 * xargs with a code runner as its command (I3): xargs builds that
 * command's argv from run-time stdin, so the code it will reinterpret
 * (a shell's `-c` string or stdin, eval's joined words, `env -S`
 * split string, a `sudo -s`/`-i` shell command, script/su/flock's
 * `-c`, watch, parallel, or a find `-exec` shell behind it) cannot be
 * known statically — fail closed for every such invocation, whatever
 * its placeholder options are. A plain argv command (`xargs cat`,
 * `xargs -I{} grep {}`, `xargs wc -l`) keeps the normal wrapper
 * handling: stdin only supplies its operands.
 */
function xargsCodeRunnerViolation(seg: BashSegment, preRaw?: BashWord[], preExpanded?: BashWord[]): string | undefined {
	const rawWords = preRaw ?? nonBlankWords(seg.words);
	if (rawWords.length === 0) return undefined;
	const expanded = preExpanded ?? expandEnvSplitWords(rawWords);
	const wordLists = expanded === rawWords ? [rawWords] : [rawWords, expanded];
	for (const words of wordLists) {
		const scan = scanCommandWords(words);
		if (scan.index === 0) continue;
		let xargsPos = -1;
		for (let i = 0; i < scan.index; i++) {
			if (baseName(words[i].text) === "xargs") {
				xargsPos = i;
				break;
			}
		}
		if (xargsPos === -1) continue;
		const starts = xargsCommandStarts(words, xargsPos);
		// `xargs` with no command at all: nothing static stands between its
		// input and execution, so the runner fails closed like the rest.
		if (starts.length === 0) return fail("xargs command cannot be checked", firstGuardedInCode(seg.raw) ?? "xargs");
		for (const start of starts) {
			if (xargsCandidateIsCodeRunner(words, start)) {
				return fail("xargs command cannot be checked", firstGuardedInCode(seg.raw) ?? "xargs");
			}
		}
	}
	return undefined;
}

/** A script path whose contents arrive at run time through stdin / an fd. */
function isRuntimeFdPath(text: string): boolean {
	const t = text.trim();
	return t === "/dev/stdin" || t.startsWith("/dev/fd/") || /^\/proc\/[^/]+\/fd\//.test(t);
}

/**
 * A shell/source script taken from a process substitution or a runtime
 * fd (`/dev/stdin`, `/dev/fd/N`, `/proc/self/fd/N`) cannot be known
 * statically, so it is blocked unconditionally instead of simulating
 * the producer. Process substitutions in the whole command are masked
 * with marker words before parsing: parseBash (shared/bash-parse.ts)
 * splits a `<(a; b)` body at its `;`, while findSubstitutions keeps the
 * whole span, so masking first keeps the body in one piece. A process
 * substitution used as a read argument of another command (`cat <(...)`,
 * `diff <(...) <(...)`) is not a script here and stays allowed.
 */
function unknowableScriptViolation(command: string): string | undefined {
	// Only `<(...)` process substitutions or `/dev/...` / `/proc/...` paths (which require `/` or an ANSI-C escape `$'...'` that decodes to `/`) can trigger a match.
	if (!command.includes("<(") && !command.includes("/") && !command.includes("$'")) return undefined;
	const markers: string[] = [];
	let transformed = command;
	if (command.includes("<(")) {
		const ranges = findSubstitutions(command).filter((r) => command[r.start] === "<");
		if (ranges.length > 0) {
			transformed = "";
			let pos = 0;
			for (const [idx, r] of ranges.entries()) {
				const marker = `__xiegent_proc_${idx}__`;
				markers.push(marker);
				transformed += command.slice(pos, r.start) + marker;
				pos = r.end;
			}
			transformed += command.slice(pos);
		}
	}
	let guarded: string | undefined;
	let guardedDone = false;
	const getGuarded = (): string | undefined => {
		if (!guardedDone) {
			guarded = firstGuardedInCode(command);
			guardedDone = true;
		}
		return guarded;
	};
	const kindOf = (text: string | undefined): string | undefined => {
		if (text === undefined) return undefined;
		if (markers.some((m) => text.includes(m))) return "process substitution";
		if (isRuntimeFdPath(text)) return "/dev/stdin or fd";
		return undefined;
	};
	const blocked = (kind: string, text: string | undefined): string =>
		fail(`script from ${kind} cannot be checked`, getGuarded() ?? (kind === "process substitution" ? kind : (text ?? kind)));
	for (const seg of parseBashShared(transformed)) {
		if (seg.words.length === 0) continue;
		const words = expandEnvSplitWords(seg.words.filter((w) => w.text.trim() !== ""));
		const cmdIndex = commandIndex(words);
		if (cmdIndex >= words.length) continue;
		const cmdWords = words.slice(cmdIndex);
		const base = baseName(cmdWords[0].text);
		if (base === "source" || cmdWords[0].text === ".") {
			let arg = 1;
			if (cmdWords[arg]?.text === "--") arg++;
			else if (cmdWords[arg]?.text === "-p") arg += 2;
			const kind = kindOf(cmdWords[arg]?.text);
			if (kind !== undefined) return blocked(kind, cmdWords[arg]?.text);
			continue;
		}
		if (!SHELLS.has(base)) continue;
		const invocation = shellInvocation(cmdWords);
		if (invocation.code !== undefined) continue;
		const scriptKind = kindOf(invocation.script);
		if (scriptKind !== undefined) return blocked(scriptKind, invocation.script);
		if (!invocation.stdin) continue;
		for (const r of seg.redirects) {
			if (r.op.endsWith("<<<")) continue;
			if (!r.op.endsWith("<") && !r.op.endsWith("<>")) continue;
			const kind = kindOf(r.target);
			if (kind !== undefined) return blocked(kind, r.target);
		}
	}
	return undefined;
}

/**
 * True when a pipeline producer's stdout is statically literal: a plain
 * echo, a printf with exactly one argument and no `%` format directive,
 * or a cat whose only input is a heredoc / here-string in the command,
 * with no run-time expansion anywhere in what it would print. A word
 * whose value the shell only knows at run time (a variable or command
 * substitution, an unquoted glob or brace form) makes the produced
 * code run-time too, and an unquoted heredoc delimiter lets the shell
 * expand the body before cat sees it. Anything else (curl, a
 * file-reading cat, a printf assembling its output from format
 * arguments) is likewise only known at run time.
 */
function isLiteralPipeProducer(prevSeg: BashSegment, shellSeg: BashSegment, command: string): boolean {
	if (prevSeg.substitutions.length > 0) return false;
	// A parenthesised group is a producer list, not one plain literal
	// command; parseBash drops its parentheses from the segment words.
	const raw = prevSeg.raw.trim();
	if (raw.startsWith("(") || raw.endsWith(")")) return false;
	const words = expandEnvSplitWords(prevSeg.words.filter((w) => w.text.trim() !== ""));
	if (words.length === 0) return false;
	const cmdWords = words.slice(commandIndex(words));
	if (cmdWords.length === 0) return false;
	const base = baseName(cmdWords[0].text);
	if (base === "echo") {
		return !cmdWords.slice(1).some((w) => wordHasRuntimeExpansion(w));
	}
	if (base === "printf") {
		const start = cmdWords[1]?.text === "--" ? 2 : 1;
		const args = cmdWords.slice(start);
		return args.length === 1 && !args[0].text.includes("%") && !args.some((w) => wordHasRuntimeExpansion(w));
	}
	if (base === "cat") {
		let operands = 0;
		let optionsDone = false;
		for (const w of cmdWords.slice(1)) {
			const t = w.text;
			if (!optionsDone && t === "--") {
				optionsDone = true;
				continue;
			}
			if (!optionsDone && t.length > 1 && t.startsWith("-")) continue;
			if (wordHasRuntimeExpansion(w)) return false;
			operands++;
		}
		for (const h of prevSeg.heredocs) {
			if (!h.quoted && heredocBodyHasExpansion(h.body)) return false;
		}
		for (const r of prevSeg.redirects) {
			if (r.op.endsWith("<<<") && (r.target.includes("$") || r.target.includes("`"))) return false;
		}
		// A piped heredoc body can ride on the shell segment's raw text;
		// the command-wide ranges see it regardless of the attachment.
		for (const range of findHeredocRanges(command).bodies) {
			if (!range.quoted && heredocBodyHasExpansion(command.slice(range.start, range.end))) return false;
		}
		return operands === 0 && producerCodes(prevSeg, shellSeg, command).length > 0;
	}
	return false;
}

/**
 * A pipe into a shell that reads its commands from stdin: when the
 * producer is not a plain literal (above), the code that runs is only
 * known at run time, so fail closed instead of simulating it. A shell
 * with `-c` code or a script file does not execute its piped stdin,
 * and a heredoc / here-string / input redirect replaces the pipe as
 * the shell's stdin, so those keep their existing handling.
 */
function pipeIntoShellViolation(seg: BashSegment, prevSeg: BashSegment | undefined, piped: boolean, command: string): string | undefined {
	if (!piped || prevSeg === undefined) return undefined;
	let effectiveWords = expandEnvSplitWords(seg.words.filter((w) => w.text.trim() !== ""));
	if (prevSeg.raw.includes("<<") && seg.heredocs.length === 0) {
		const nl = seg.raw.indexOf(String.fromCharCode(10));
		if (nl >= 0) {
			const head = parseBashShared(seg.raw.slice(0, nl));
			if (head.length === 1) effectiveWords = expandEnvSplitWords(head[0].words.filter((w) => w.text.trim() !== ""));
		}
	}
	if (effectiveWords.length === 0 || scanCommandWords(effectiveWords).evalIndex >= 0) return undefined;
	const cmdIndex = commandIndex(effectiveWords);
	if (cmdIndex >= effectiveWords.length) return undefined;
	const cmdWords = effectiveWords.slice(cmdIndex);
	if (!SHELLS.has(baseName(cmdWords[0].text))) return undefined;
	const invocation = shellInvocation(cmdWords);
	if (invocation.code !== undefined || invocation.script !== undefined || !invocation.stdin) return undefined;
	if (seg.heredocs.length > 0) return undefined;
	for (const r of seg.redirects) {
		const fd = /^\d+/.exec(r.op)?.[0];
		if ((fd === undefined || fd === "0") && r.op.includes("<")) return undefined;
	}
	if (isLiteralPipeProducer(prevSeg, seg, command)) return undefined;
	return fail("script piped into a shell cannot be checked", firstGuardedInCode(command) ?? "piped script");
}

/**
 * Shell code whose effective command word is only known at run time:
 * the string handed to `sh -c`, eval, or a shell's stdin carries a `$`
 * expansion, a backtick substitution, or an unquoted glob / brace form
 * in command position, so the shell forms the command itself from a
 * value. Stricter rules elsewhere stay as they are; this only adds the
 * fail-closed verdict for the command-forming position.
 */
function runtimeCodeViolation(code: string): string | undefined {
	for (const seg of parseBashShared(code)) {
		const words = expandEnvSplitWords(seg.words.filter((w) => w.text.trim() !== ""));
		if (words.length === 0) continue;
		const cmdIndex = commandIndex(words);
		if (cmdIndex >= words.length) continue;
		if (wordHasRuntimeExpansion(words[cmdIndex])) {
			return fail("expanded command cannot be checked", firstGuardedInCode(code) ?? "expanded command");
		}
	}
	return undefined;
}

/**
 * Function-definition and coproc headers stripped (outside heredoc
 * bodies), leaving the compound body (`{ ...; }` / `( ... )`, or the
 * coproc's simple command) as ordinary code for the normal segment
 * checks: a body is analysed whether or not the function/coproc is
 * ever invoked. Only the header at a command boundary is rewritten.
 */
function normalizeCompoundHeaders(text: string): string {
	if (!text.includes("coproc") && !text.includes("()") && !text.includes("function")) return text;
	const transform = (chunk: string): string => {
		let out = chunk;
		out = out.replace(/(^\s*|[\n;|&(){}]\s*|\b(?:then|else|do|if|elif|while|until)\s+)coproc\s+(?:[A-Za-z_][A-Za-z0-9_]*\s+)?(?=\{)/g, "$1");
		out = out.replace(/(^\s*|[\n;|&(){}]\s*|\b(?:then|else|do|if|elif|while|until)\s+)coproc\s+/g, "$1");
		out = out.replace(/(^\s*|[\n;|&(){}]\s*|\b(?:then|else|do|if|elif|while|until)\s+)function\s+[A-Za-z_][A-Za-z0-9_.-]*\s*(?:\(\s*\)\s*)?(?=[{(])/g, "$1");
		out = out.replace(/(^\s*|[\n;|&(){}]\s*|\b(?:then|else|do|if|elif|while|until)\s+)[A-Za-z_][A-Za-z0-9_.-]*\s*\(\s*\)\s*(?=[{(])/g, "$1");
		return out;
	};
	const bodies = [...findHeredocRanges(text).bodies].sort((a, b) => a.start - b.start);
	if (bodies.length === 0) return transform(text);
	let out = "";
	let pos = 0;
	for (const body of bodies) {
		if (body.start < pos) continue;
		out += transform(text.slice(pos, body.start)) + text.slice(body.start, body.end);
		pos = body.end;
	}
	return out + transform(text.slice(pos));
}

/** True for a character that can continue a shell word (keyword boundaries repel it on both sides). */
function isWordChar(c: string | undefined): boolean {
	return c !== undefined && /[A-Za-z0-9_]/.test(c);
}

/** Index past the quoted span opening at `text[i]` (`'`, `"`, `$'`), or `i + 1` when none opens there. */
function skipQuotedSpan(text: string, i: number): number {
	const c = text[i];
	if (c === "$" && text[i + 1] === "'") {
		let j = i + 2;
		while (j < text.length && text[j] !== "'") {
			if (text[j] === "\\") j++;
			j++;
		}
		return Math.min(j + 1, text.length);
	}
	if (c === "'") {
		const close = text.indexOf("'", i + 1);
		return close === -1 ? text.length : close + 1;
	}
	if (c === '"') {
		let j = i + 1;
		while (j < text.length && text[j] !== '"') {
			if (text[j] === "\\") j++;
			j++;
		}
		return Math.min(j + 1, text.length);
	}
	return i + 1;
}

/**
 * The arm bodies of the case statement whose subject starts at
 * `start` (just past `case` and its whitespace), plus the index just
 * past the closing `esac`. Each item is `[ ( ] pattern-list ) body`
 * closed by `;;`, `;&`, `;;&`, or (for the last item) `esac` itself;
 * patterns are only skipped (paren depth covers the `(pattern)`
 * form and extglob groups), quoted spans and substitutions are
 * stepped over whole, and a nested case counts toward the depth so
 * its own `esac` is not read as this one's. Undefined for anything
 * that does not parse as a case statement, so the caller keeps those
 * bytes untouched.
 */
function parseCaseArms(text: string, start: number): { end: number; bodies: string[] } | undefined {
	let i = start;
	while (i < text.length) {
		const c = text[i];
		if (/\s/.test(c)) break;
		if (c === "\\") {
			i += 2;
			continue;
		}
		if (c === "$" && text[i + 1] === "(") {
			const close = matchCloseParen(text, i + 1);
			if (close === -1) return undefined;
			i = close + 1;
			continue;
		}
		if (c === "'" || c === '"' || (c === "$" && text[i + 1] === "'")) {
			i = skipQuotedSpan(text, i);
			continue;
		}
		i++;
	}
	while (i < text.length && /\s/.test(text[i])) i++;
	if (!text.startsWith("in", i) || isWordChar(text[i + 2])) return undefined;
	i += 2;
	const bodies: string[] = [];
	for (;;) {
		while (i < text.length && /\s/.test(text[i])) i++;
		if (i >= text.length) return undefined;
		if (text.startsWith("esac", i) && !isWordChar(text[i + 4])) return { end: i + 4, bodies };
		// An item may open with a literal `(`: that paren is syntax, and the
		// item's own closing `)` is what ends the pattern list.
		if (text[i] === "(") i++;
		let depth = 0;
		let patternDone = false;
		while (i < text.length) {
			const c = text[i];
			if (c === "\\") {
				i += 2;
				continue;
			}
			if (c === "'" || c === '"' || (c === "$" && text[i + 1] === "'")) {
				i = skipQuotedSpan(text, i);
				continue;
			}
			if (c === "$" && text[i + 1] === "(") {
				const close = matchCloseParen(text, i + 1);
				if (close === -1) return undefined;
				i = close + 1;
				continue;
			}
			if (c === "(") depth++;
			else if (c === ")") {
				if (depth === 0) {
					patternDone = true;
					i++;
					break;
				}
				depth--;
			}
			i++;
		}
		if (!patternDone) return undefined;
		const bodyStart = i;
		let caseDepth = 0;
		let bodyEnd = -1;
		let next = -1;
		let atEsac = false;
		while (i < text.length) {
			const c = text[i];
			if (c === "\\") {
				i += 2;
				continue;
			}
			if (c === "'" || c === '"' || (c === "$" && text[i + 1] === "'")) {
				i = skipQuotedSpan(text, i);
				continue;
			}
			if (c === "$" && text[i + 1] === "(") {
				const close = matchCloseParen(text, i + 1);
				if (close === -1) return undefined;
				i = close + 1;
				continue;
			}
			if (!isWordChar(text[i - 1]) && text.startsWith("case", i) && /\s/.test(text[i + 4] ?? "")) {
				caseDepth++;
				i += 4;
				continue;
			}
			if (!isWordChar(text[i - 1]) && text.startsWith("esac", i) && !isWordChar(text[i + 4])) {
				if (caseDepth > 0) {
					caseDepth--;
					i += 4;
					continue;
				}
				bodyEnd = i;
				next = i + 4;
				atEsac = true;
				break;
			}
			if (caseDepth === 0) {
				if (text.startsWith(";;&", i)) {
					bodyEnd = i;
					next = i + 3;
					break;
				}
				if (text.startsWith(";;", i) || text.startsWith(";&", i)) {
					bodyEnd = i;
					next = i + 2;
					break;
				}
			}
			i++;
		}
		if (bodyEnd === -1) return undefined;
		bodies.push(text.slice(bodyStart, bodyEnd));
		if (atEsac) return { end: next, bodies };
		i = next;
	}
}

/** One chunk (outside heredoc bodies) with every well-formed case statement replaced by its arm bodies joined as consecutive commands. */
function rewriteCaseChunk(chunk: string): string {
	const re = /(^|[\n;|&(){}]\s*|\b(?:then|else|do|if|elif|while|until)\s+)(case\s+)/g;
	let out = "";
	let pos = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(chunk)) !== null) {
		const caseStart = m.index + m[1].length;
		const parsed = parseCaseArms(chunk, caseStart + m[2].length);
		if (parsed === undefined) {
			re.lastIndex = caseStart + 4;
			continue;
		}
		out += chunk.slice(pos, caseStart);
		out += parsed.bodies.map((b) => rewriteCaseChunk(b)).filter((b) => b.trim() !== "").join(" ; ");
		pos = parsed.end;
		re.lastIndex = parsed.end;
	}
	return out + chunk.slice(pos);
}

/**
 * Case statements rewritten to their arm bodies (heredoc bodies kept
 * verbatim, like the other normalizations): patterns are glob text
 * and must never be read as command words, while every arm body is
 * code the normal segment checks must see. A case that does not
 * parse keeps its bytes, so the rewrite can only add blocks.
 */
function normalizeCaseArms(text: string): string {
	if (!text.includes("case")) return text;
	const bodies = [...findHeredocRanges(text).bodies].sort((a, b) => a.start - b.start);
	if (bodies.length === 0) return rewriteCaseChunk(text);
	let out = "";
	let pos = 0;
	for (const body of bodies) {
		if (body.start < pos) continue;
		out += rewriteCaseChunk(text.slice(pos, body.start)) + text.slice(body.start, body.end);
		pos = body.end;
	}
	return out + rewriteCaseChunk(text.slice(pos));
}

/**
 * True when the bounded env `-S` expansion ran out of passes with an
 * unexpanded `-S` still in the chain: the remaining split text is
 * code the guard never saw, so the limit must fail closed, never allow.
 */
function envSplitExpansionExceeded(words: BashWord[]): boolean {
	const expanded = expandEnvSplitWords(words);
	const onceMore = expandEnvSplitWords(expanded);
	if (onceMore.length !== expanded.length) return true;
	return onceMore.some((w, i) => w.text !== expanded[i].text || w.quoted !== expanded[i].quoted);
}

/** An `env -S`/`--split-string` value formed by a run-time expansion (its split argv is code the guard cannot see). */
function envSplitCodeViolation(words: BashWord[], whole: string): string | undefined {
	if (envSplitExpansionExceeded(words)) {
		return fail("code decided at run time cannot be checked", firstGuardedInCode(whole) ?? "dynamic code");
	}
	const limit = scanCommandWords(words).index;
	for (let envPos = 0; envPos < limit; envPos++) {
		if (baseName(words[envPos].text) !== "env") continue;
		const split = findEnvSplit(words, envPos);
		if (split === undefined) continue;
		const value = split.value;
		if (value.includes(RUNTIME_MARKER) || value.includes(POSITIONAL_MARKER) || /\$\{(?![0-9@*#?$!])/.test(value)) {
			return fail("code decided at run time cannot be checked", firstGuardedInCode(whole) ?? "dynamic code");
		}
	}
	return undefined;
}

/**
 * I2 for one code string handed to a re-interpreter: the string must
 * be static. A marker means the supplying word was itself formed by
 * an expansion/substitution at the outer level; inside the string,
 * every segment is re-parsed (markers for its own expansions) and any
 * run-time expansion outside argument-position positional refs
 * (`$1`, `$@`, `$0`, ...) fails closed, as does a dynamic command
 * word (positional refs included there). Nested re-interpreters are
 * judged again when checkDepth recurses into this code.
 */
function staticCodeViolation(code: string, whole: string): string | undefined {
	const decoded = decodeAnsiCQuoting(code);
	// Only the failure message needs it; scanning the whole command for every code string made a line of many `sh -c` strings quadratic.
	let found: string | undefined;
	const targetOf = (): string => (found ??= firstGuardedInCode(whole) ?? firstGuardedInCode(code) ?? "dynamic code");
	if (decoded.includes(RUNTIME_MARKER)) return fail("code decided at run time cannot be checked", targetOf());
	const marked = markRuntimeExpansions(decoded);
	for (const seg of parseBashShared(marked)) {
		const rawWords = seg.words.filter((w) => w.text.trim() !== "");
		const envHit = envSplitCodeViolation(rawWords, whole);
		if (envHit !== undefined) return envHit;
		const extras = [...seg.assignments.map((w) => w.text), ...seg.redirects.map((r) => r.target)];
		if (extras.some((t) => t.includes(RUNTIME_MARKER))) return fail("code decided at run time cannot be checked", targetOf());
		const words = expandEnvSplitWords(rawWords);
		if (words.length === 0) continue;
		const cmdIdx = commandIndex(words);
		for (let i = 0; i < words.length; i++) {
			const w = words[i];
			if (i === cmdIdx) {
				if (isDynamicCommandWord(w)) return fail("command name decided at run time cannot be checked", targetOf());
				continue;
			}
			if (w.text.includes(RUNTIME_MARKER)) return fail("code decided at run time cannot be checked", targetOf());
		}
	}
	return undefined;
}

/**
 * A function/coproc header the normalization could not strip: analyse
 * the first body chunk as code (following chunks are segments of
 * their own); a header whose body cannot even be located fails closed.
 */
function compoundBodyViolation(seg: BashSegment, words: BashWord[], cmdIdx: number, depth: number, whole: string): string | undefined {
	if (seg.raw.includes("coproc")) {
		const coprocPos = words.findIndex((w) => w.text === "coproc");
		if (coprocPos >= 0 && coprocPos <= cmdIdx) {
			const bracePos = words.findIndex((w, i) => i > coprocPos && w.text === "{");
			if (bracePos >= 0) {
				const at = seg.raw.indexOf("{", seg.raw.indexOf("coproc"));
				if (at < 0) return fail("coproc command cannot be checked", firstGuardedInCode(whole) ?? "coproc");
				const body = seg.raw.slice(at + 1);
				return body.trim() === "" ? undefined : checkDepth(body, depth);
			}
			return undefined;
		}
	}
	if (!seg.raw.includes("(") && !seg.raw.includes("{")) return undefined;
	const fn = /(?:^|[\s{}(;|&])(?:function\s+[A-Za-z_][A-Za-z0-9_.-]*(?:\s*\(\s*\))?|[A-Za-z_][A-Za-z0-9_.-]*\s*\(\s*\))\s*([{(])/.exec(seg.raw);
	if (fn !== null) {
		const body = seg.raw.slice(fn.index + fn[0].length);
		return body.trim() === "" ? undefined : checkDepth(body, depth);
	}
	return undefined;
}

/**
 * Words after leading array assignments (`a=(*.ts) cmd ...`): parseBash
 * drops the parentheses, leaving the array elements where a command
 * word would sit. Returns the words of the command following the
 * assignments (empty for an assignment-only segment), or undefined
 * when the segment does not start with an array assignment.
 */
function wordsAfterArrayAssignments(firstSeg: BashSegment): BashWord[] | undefined {
	let seg = firstSeg;
	for (let n = 0; n < 8; n++) {
		if (seg.assignments.length === 0) {
			return n === 0 ? undefined : expandEnvSplitWords(seg.words.filter((w) => w.text.trim() !== ""));
		}
		const eq = seg.raw.indexOf("=(");
		if (eq < 0) return n === 0 ? undefined : expandEnvSplitWords(seg.words.filter((w) => w.text.trim() !== ""));
		const prefix = seg.raw.slice(0, eq);
		if (!/^\s*(?:[({][( {]*)?(?:(?:do|then|else|elif|if|while|until|time|!)\s+(?:[({][( {]*)?)*((?:[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=[^\s()]*\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?)$/.test(prefix)) return undefined;
		const close = matchCloseParen(seg.raw, eq + 1);
		if (close < 0) return undefined;
		const suffix = seg.raw.slice(close + 1);
		if (suffix.trim() === "") return [];
		const suffixSeg = parseBashShared(suffix)[0];
		if (suffixSeg === undefined) return [];
		seg = suffixSeg;
	}
	return undefined;
}

/**
 * Names a shell later evaluates as deferred code rather than data:
 * PROMPT_COMMAND runs before each prompt, BASH_ENV/ENV name a startup
 * file every non-interactive (resp. interactive) shell sources, PS0/
 * PS1 expand command substitutions at display time, and BASH_FUNC_*
 * imports a function definition from the environment. SHELLOPTS and
 * BASHOPTS are not here: bash exports them read-only, an assignment
 * to them has no effect, and their value is never evaluated as code.
 */
const STARTUP_FILE_NAMES = new Set(["BASH_ENV", "ENV"]);
const DECLARATION_COMMANDS = new Set(["export", "readonly", "local", "declare", "typeset"]);

/**
 * One `NAME=value` word from a deferred-code family. A marker in the
 * value (a run-time expansion, a positional reference, or a glob —
 * a process substitution reaches this parse as a marker too) makes
 * the value unknowable here, so it fails closed. A static value is
 * analysed as the code it will become: a command line for
 * PROMPT_COMMAND, the inner commands of command substitutions for
 * PS0/PS1 (prompt escapes around them stay data), a function body
 * for `BASH_FUNC_*`; a startup-file value is a path and stays
 * allowed like `source file`, except a run-time fd path.
 */
function deferredAssignmentViolation(word: string, whole: string, depth: number): string | undefined {
	const eq = word.indexOf("=");
	if (eq === -1) return undefined;
	const rawName = word.slice(0, eq);
	const name = rawName.endsWith("+") ? rawName.slice(0, -1) : rawName;
	const deferred = name === "PROMPT_COMMAND" || name === "PS0" || name === "PS1" || STARTUP_FILE_NAMES.has(name) || name.startsWith("BASH_FUNC_");
	if (!deferred) return undefined;
	const value = word.slice(eq + 1);
	const target = firstGuardedInCode(whole) ?? "deferred code";
	if (value.includes(RUNTIME_MARKER) || value.includes(POSITIONAL_MARKER) || value.includes(GLOB_MARKER)) {
		return fail("deferred code cannot be checked", target);
	}
	if (STARTUP_FILE_NAMES.has(name)) {
		return isRuntimeFdPath(value) ? fail("deferred code cannot be checked", target) : undefined;
	}
	if (name === "PS0" || name === "PS1") {
		for (const sub of findSubstitutions(value)) {
			const hit = checkDepth(sub.body, depth);
			if (hit !== undefined) return hit;
		}
		return undefined;
	}
	const code = value.trimStart().startsWith("()") ? `__deferred_fn${value}` : value;
	const staticHit = staticCodeViolation(code, whole);
	if (staticHit !== undefined) return staticHit;
	return code.trim() === "" ? undefined : checkDepth(code, depth);
}

/**
 * `NAME=value` operands handed to a wrapper that sets the child's
 * environment (`env`, `sudo`), wherever it sits in a wrapper chain
 * (`nice timeout 5 env ...`): the child shell inherits them exactly
 * like a leading shell assignment, so they get the deferred check.
 * Walks the chain like scanCommandWords — wrapper options with
 * their arguments, a timeout duration, a chroot root — and checks
 * every assignment operand before the child command word, including
 * after `--` (env still treats them as settings there). Operands of
 * other wrappers are skipped unjudged: `nice FOO=1 cmd` runs a
 * program named `FOO=1`, it sets nothing. Quoting is irrelevant
 * (the shell strips it before the wrapper sees the word); the name
 * pattern also admits the `%%` suffix of an exported `BASH_FUNC_*`.
 * Callers pass the `env -S`-expanded words too, so assignments
 * inside split text are judged as the operands they become.
 */
function envAssignmentViolation(words: BashWord[], whole: string, depth: number): string | undefined {
	let i = 0;
	while (i < words.length) {
		if (COMMAND_KEYWORDS.has(words[i].text)) {
			i++;
			continue;
		}
		const base = baseName(words[i].text);
		const argOpts = COMMAND_WRAPPERS[base];
		if (argOpts === undefined) break;
		const setsEnv = base === "env" || base === "sudo";
		i++;
		let sawDuration = false;
		while (i < words.length) {
			const w = words[i];
			if (/^[A-Za-z_][A-Za-z0-9_]*%*\+?=/.test(w.text)) {
				if (setsEnv) {
					const hit = deferredAssignmentViolation(w.text, whole, depth);
					if (hit !== undefined) return hit;
				}
				i++;
				continue;
			}
			if (w.text === "--") {
				i++;
				if (setsEnv) continue;
				break;
			}
			// A bare `-` is env's old spelling of `-i`, not the child.
			if (base === "env" && w.text === "-") {
				i++;
				continue;
			}
			if (!w.quoted && w.text.startsWith("-") && w.text !== "-") {
				const takesArg =
					(/^[A-Za-z]$/.test(w.text.slice(1)) && argOpts.includes(w.text[1])) ||
					WRAPPER_LONG_ARG_OPTIONS.has(w.text);
				i++;
				if (takesArg && i < words.length) i++;
				continue;
			}
			if (base === "timeout" && !sawDuration && /^[0-9]+(?:\.[0-9]+)?[smhd]?$/.test(w.text)) {
				sawDuration = true;
				i++;
				continue;
			}
			if (base === "chroot" && !sawDuration) {
				sawDuration = true;
				i++;
				continue;
			}
			break;
		}
	}
	return undefined;
}

/**
 * General fail-closed invariants, applied to every command string
 * checkDepth visits (the top-level command and every reinterpreted
 * code string alike), on a marker-preserving parse:
 * I1 the effective command word (after unwrapping env/sudo/nice/
 * timeout/command/builtin/exec/nohup/... and expanding `env -S`) must
 * be static — no `$` expansion, substitution marker, or unquoted
 * glob/brace form may form it (`$'...'` was decoded before parsing).
 * I2 a code string handed to a re-interpreter must be static
 * (staticCodeViolation). I3 xargs running a code runner fails closed
 * (xargsCodeRunnerViolation). I4 indirection the guard cannot see
 * fails closed: any `alias NAME=...` definition, and function/coproc
 * bodies are analysed as code (normalizeCompoundHeaders, with
 * compoundBodyViolation as the fallback). `source`/`.` of a plain
 * file path keeps its baseline treatment (allowed; only process-
 * substitution and runtime-fd scripts are blocked, elsewhere).
 */
/**
 * True when the wrapper chain before `cmdIdx` ends in `command -v` or `command -V`: those print how
 * each name would resolve and run nothing, so a name known only at run time is safe there.
 */
function isCommandLookup(words: BashWord[], cmdIdx: number): boolean {
	let i = cmdIdx - 1;
	let lookup = false;
	for (; i >= 0 && !words[i].quoted && words[i].text.startsWith("-"); i--) {
		if (/^-[pvV]*[vV][pvV]*$/.test(words[i].text)) lookup = true;
	}
	return lookup && i >= 0 && baseName(words[i].text) === "command";
}

function generalInvariantViolation(command: string, depth: number): string | undefined {
	const marked = markRuntimeExpansions(command);
	const segments = parseBashShared(marked);
	const checkedSegRaw = segments.length > 1 ? new Set<string>() : undefined;
	const checkedUnpipedReinterp = segments.length > 1 ? new Set<string>() : undefined;
	const checkedPipedReinterp = segments.length > 1 ? new Set<string>() : undefined;
	for (const [idx, seg] of segments.entries()) {
		if (checkedSegRaw === undefined || !checkedSegRaw.has(seg.raw)) {
			const rawWords = nonBlankWords(seg.words);
			const expandedRaw = expandEnvSplitWords(rawWords);
			const xargsHit = xargsCodeRunnerViolation(seg, rawWords, expandedRaw);
			if (xargsHit !== undefined) return xargsHit;
			// When expandEnvSplitWords returned rawWords unchanged, pass 0 found no `env -S` in the wrapper chain, so envSplitCodeViolation is guaranteed undefined.
			if (expandedRaw !== rawWords) {
				const envHit = envSplitCodeViolation(rawWords, command);
				if (envHit !== undefined) return envHit;
			}
			for (const assignment of seg.assignments) {
				const deferredHit = deferredAssignmentViolation(assignment.text, command, depth);
				if (deferredHit !== undefined) return deferredHit;
			}
			// Assignments before an `env -S` are dropped by the expansion
			// below, so the raw words are judged as well as the expanded.
			const rawEnvHit = envAssignmentViolation(rawWords, command, depth);
			if (rawEnvHit !== undefined) return rawEnvHit;
			const words = wordsAfterArrayAssignments(seg) ?? expandedRaw;
			if (words !== rawWords) {
				const envAssignHit = envAssignmentViolation(words, command, depth);
				if (envAssignHit !== undefined) return envAssignHit;
			}
			if (words.length > 0) {
				const cmdIdx = commandIndex(words);
				const bodyHit = compoundBodyViolation(seg, words, cmdIdx, depth, command);
				if (bodyHit !== undefined) return bodyHit;
				if (cmdIdx < words.length) {
					const cmdWord = words[cmdIdx];
					const base = baseName(cmdWord.text);
					if (base === "alias") {
						for (const arg of words.slice(cmdIdx + 1)) {
							if (arg.text.startsWith("-")) continue;
							// An alias word formed at run time may carry a definition the
							// guard cannot see (`alias "$a"` with `a='t=tee'`).
							if (isDynamicCommandWord(arg)) {
								return fail("alias definition cannot be checked", firstGuardedInCode(command) ?? "alias");
							}
							if (arg.text.includes("=")) {
								return fail("alias definition cannot be checked", firstGuardedInCode(command) ?? arg.text.slice(0, arg.text.indexOf("=")));
							}
						}
					}
					if (DECLARATION_COMMANDS.has(base)) {
						for (const arg of words.slice(cmdIdx + 1)) {
							if (arg.text.startsWith("-")) continue;
							const deferredHit = deferredAssignmentViolation(arg.text, command, depth);
							if (deferredHit !== undefined) return deferredHit;
						}
					}
					if (!seg.raw.trimStart().startsWith("((") && isDynamicCommandWord(cmdWord) && !isCommandLookup(words, cmdIdx)) {
						return fail("command name decided at run time cannot be checked", firstGuardedInCode(command) ?? cmdWord.text);
					}
				}
			}
			checkedSegRaw?.add(seg.raw);
		}
		const piped = isPipeBefore(marked, segments, idx);
		const prevSeg = idx > 0 ? segments[idx - 1] : undefined;
		if (!piped) {
			if (checkedUnpipedReinterp?.has(seg.raw)) continue;
			for (const code of reinterpCodes(seg, prevSeg, false, marked)) {
				const codeHit = staticCodeViolation(code, command);
				if (codeHit !== undefined) return codeHit;
			}
			checkedUnpipedReinterp?.add(seg.raw);
		} else {
			const pairKey = prevSeg !== undefined && checkedPipedReinterp !== undefined ? `${prevSeg.raw}\u0000${seg.raw}` : undefined;
			if (pairKey !== undefined && checkedPipedReinterp!.has(pairKey)) continue;
			for (const code of reinterpCodes(seg, prevSeg, true, marked)) {
				const codeHit = staticCodeViolation(code, command);
				if (codeHit !== undefined) return codeHit;
			}
			if (pairKey !== undefined) checkedPipedReinterp!.add(pairKey);
		}
	}
	return undefined;
}

/**
 * A heredoc feeding a shell that reads its commands from stdin: with an
 * unquoted delimiter the shell expands `$` / backtick spans of the body
 * before the inner shell ever sees it, so the code that runs is only
 * known at run time — fail closed, wherever the expansion sits.
 * Quoted-delimiter bodies stay literal text for the re-parse.
 */
function shellHeredocViolation(seg: BashSegment): string | undefined {
	if (seg.heredocs.length === 0) return undefined;
	const words = expandEnvSplitWords(seg.words.filter((w) => w.text.trim() !== ""));
	if (words.length === 0 || scanCommandWords(words).evalIndex >= 0) return undefined;
	const cmdIndex = commandIndex(words);
	if (cmdIndex >= words.length) return undefined;
	const cmdWords = words.slice(cmdIndex);
	if (!SHELLS.has(baseName(cmdWords[0].text))) return undefined;
	const invocation = shellInvocation(cmdWords);
	if (invocation.code !== undefined || invocation.script !== undefined || !invocation.stdin) return undefined;
	for (const h of seg.heredocs) {
		if (!h.quoted && heredocBodyHasExpansion(h.body)) {
			return fail("heredoc script cannot be checked", firstGuardedInCode(h.body) ?? "heredoc script");
		}
	}
	return undefined;
}

/**
 * The answers of checkDepth (by depth and text) and checkSegment (by every field of the segment) while one
 * bashWriteViolation call runs; undefined outside one. A long line repeats the same segments (`echo a | cat | cat ...`)
 * and the same code in them (`sh -c 'echo a'; sh -c 'echo a'; ...`, `echo $(a) $(a) ...`). Within one call the answers are
 * for these inputs alone: the top command and the temp exemption are fixed for the whole call, nothing the checks call
 * keeps state that changes an answer (the parse and exec-code memos give what working it out anew gives), and no check
 * changes the segment it is given. A new call starts with empty maps, and a throw is not kept.
 */
let checkMemo: { depth: Map<string, string | undefined>; segment: Map<string, string | undefined> } | undefined;

/** checkSegmentUncached, worked out once per segment content within one bashWriteViolation call. */
function checkSegment(seg: BashSegment, isRawParseSegment = false): string | undefined {
	const memo = checkMemo?.segment;
	if (memo === undefined) return checkSegmentUncached(seg);
	// A segment straight from parseBash(decoded) is a pure function of seg.raw; loop-variable sentinel variants use full JSON.
	const key = isRawParseSegment ? `r\u0000${seg.raw}` : `v\u0000${JSON.stringify(seg)}`;
	if (memo.has(key)) return memo.get(key);
	const hit = checkSegmentUncached(seg);
	memo.set(key, hit);
	return hit;
}

function checkSegmentUncached(seg: BashSegment): string | undefined {
	const rawWords = nonBlankWords(seg.words);
	const words = expandEnvSplitWords(rawWords);
	// Trust spans are computed lazily: most segments have no guarded write redirect and no writer command.
	let tspan: TrustSpans | undefined;
	let tspanBuilt = false;
	let spanMap: Map<string, string[]> | undefined;
	const getTrustSpans = (): TrustSpans | undefined => {
		if (!tspanBuilt) {
			tspan = buildTrustSpans(seg);
			tspanBuilt = true;
			if (tspan !== undefined) {
				spanMap = new Map<string, string[]>();
				for (let k = 0; k < tspan.wordTexts.length; k++) {
					const arr = spanMap.get(tspan.wordTexts[k]) ?? [];
					arr.push(tspan.wordSpans[k]);
					spanMap.set(tspan.wordTexts[k], arr);
				}
			}
		}
		return tspan;
	};
	const getSpansFn = (): ((parentText: string) => string[] | undefined) | undefined => {
		const ts = getTrustSpans();
		return ts === undefined ? undefined : (parentText: string) => spanMap?.get(parentText);
	};
	// The segment's own redirects are checked before every exemption
	// below: an allowlisted or generator command must not write a guarded
	// file through `>`. Heredoc bodies and process substitutions are
	// recursed into by checkDepth regardless of any early return here,
	// and a pipe's tee is a segment of its own (also checked pre-allowlist).
	const redir = redirectTarget(seg.redirects, seg.raw, () => getTrustSpans()?.redir);
	if (redir !== undefined) return fail("redirect", redir);
	if (words.length === 0) return undefined;
	// xargs can end the wrapper chain itself (`xargs eval`), so its check
	// runs before the effective-command lookup below bails out.
	const xargsHit = xargsCodeRunnerViolation(seg, rawWords, words);
	if (xargsHit !== undefined) return xargsHit;
	const xargsWriterHit = xargsWriterViolation(seg, rawWords, words);
	if (xargsWriterHit !== undefined) return xargsWriterHit;
	const cmdIndex = commandIndex(words);
	if (cmdIndex >= words.length) return undefined;
	const cmdWords = words.slice(cmdIndex);
	const base = baseName(cmdWords[0].text);
	const texts = cmdWords.map((t) => t.text);
	if (base === "tee") {
		const g = firstGuardedWord(cmdWords.slice(1), seg.raw, getSpansFn());
		if (g !== undefined) return fail("tee", g);
	}
	if (base === "parallel") {
		// GNU parallel substitutes its inputs (from `:::`, `::::` files or
		// stdin) into the command template it runs, so the executed command
		// is only known at run time: fail closed for every invocation that
		// runs anything. Only the informational flags stay allowed.
		const informational = cmdWords.length === 2 && (texts[1] === "--version" || texts[1] === "--help");
		if (!informational) {
			const g = firstGuardedWord(cmdWords.slice(1), seg.raw, getSpansFn()) ?? firstGuardedInCode(seg.raw);
			return fail("parallel command cannot be checked", g ?? "parallel");
		}
	}
	if (ALLOWLIST.has(base)) return undefined;
	if (base === "dart" && texts.length > 1 && (texts[1] === "format" || texts[1] === "fix" || texts[1] === "run")) {
		return undefined;
	}

	if (base === "sed" && sedInPlace(texts)) {
		const g = firstGuardedWord([...seg.assignments, ...words], seg.raw, getSpansFn());
		if (g !== undefined) return fail("sed -i", g);
	}
	if (base === "perl" && perlInPlace(texts)) {
		const g = firstGuardedWord([...seg.assignments, ...words], seg.raw, getSpansFn());
		if (g !== undefined) return fail("perl -i", g);
	}
	if (INTERPRETERS.has(base) && hasInlineCode(cmdWords, seg)) {
		const g = firstGuardedInCode(seg.raw);
		if (g !== undefined && hasWriteCall(seg.raw)) return fail(`inline ${base}`, g);
	}
	if (base === "find") {
		const findHit = findExecWriterViolation(cmdWords, seg.raw);
		if (findHit !== undefined) return findHit;
	}
	const writerHit = writerViolation(cmdWords, seg.raw, getSpansFn);
	if (writerHit !== undefined) return writerHit;
	return undefined;
}

// ---------------------------------------------------------------------------
// Belt and braces: main's raw-text scan, ported as a private fallback.
// Applied only when the parse-based checks found nothing but the command
// re-parses text through a shell (eval, shell -c, a pipe/heredoc into a
// shell) or carries an escaped redirect — the shapes main caught by
// scanning raw text. On those paths the result can never be looser than
// main: the scan runs on the unescaped text and on the original.
// ---------------------------------------------------------------------------

// Everything from here to legacyRawViolation is a verbatim copy of main's
// implementation (`git show main:extensions/xiegent-guard/reads/bash-guard.ts`),
// renamed with a legacy prefix and sharing no helper with the parse-based
// checks above, so the floor cannot drift from main again. Keep it
// byte-identical apart from the names and the read-only analysis hint that
// legacyFail appends to its reason (same text as fail()); a test diffs
// behaviour vs main.

const LEGACY_GUARDED_EXT: readonly string[] = [
	".dart",
	".arb",
	".yaml",
	".yml",
	".ts",
	".tsx",
	".js",
	".mjs",
	".cjs",
	".kt",
	".kts",
	".swift",
	".gradle",
	".plist",
];

/** Path prefixes that are never guarded (scratch / temp locations). */
const LEGACY_TMP_PREFIXES = ["/tmp/", "/private/tmp/", "/var/folders/", "$TMPDIR", "${TMPDIR}"];

/** Command names that are never violations (checked after env assignments). */
const LEGACY_ALLOWLIST = new Set([
	"flutter",
	"git",
	"npm",
	"npx",
	"pnpm",
	"yarn",
	"pod",
	"gradle",
	"gradlew",
	"xcodebuild",
]);

/** Interpreters for the inline-code rule. */
const LEGACY_INTERPRETERS = new Set(["python", "python3", "node", "ruby", "perl", "deno", "bun"]);

/** Write calls for the inline-code rule (`open(` needs a write mode, checked separately). */
const LEGACY_WRITE_HITS = [
	"write_text(",
	"write_bytes(",
	"writeFileSync(",
	"writeFile(",
	"appendFileSync(",
	"File.write(",
	"fs.write",
	".write(",
];

type LegacyTok = { t: string; q: boolean };
type LegacySeg = { head: string; body: string };

function legacyFail(what: string, target: string): string {
	return (
		`Do not modify source files through bash (${what}: ${target}). ` +
		`${GUARD_TEXT.editTool} ` +
		`Generators such as dart format, flutter gen-l10n and dart run stay allowed.` +
		` ${GUARD_TEXT.readOnlyAnalysis}`
	);
}

/** True when the path names a guarded source file. */
function legacyIsGuardedPath(p: string): boolean {
	const s = p.trim();
	if (s === "") return false;
	if (!LEGACY_GUARDED_EXT.some((e) => s.toLowerCase().endsWith(e))) return false;
	if (!tempExemptionDisabled) {
		for (const t of LEGACY_TMP_PREFIXES) {
			if (s.startsWith(t)) return false;
		}
	}
	const n = s.startsWith("./") ? s.slice(2) : s;
	if (n.startsWith(".dart_tool/") || n.startsWith("build/")) return false;
	if (n.includes("/.dart_tool/") || n.includes("/build/")) return false;
	return true;
}

/** Split a segment into tokens, keeping track of quoting. */

function legacyTokenize(seg: string): LegacyTok[] {
	const out: LegacyTok[] = [];
	const re = /'([^']*)'|"([^"]*)"|`([^`]*)`|[^\s'"`]+/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(seg)) !== null) {
		if (m[1] !== undefined) out.push({ t: m[1], q: true });
		else if (m[2] !== undefined) out.push({ t: m[2], q: true });
		else if (m[3] !== undefined) out.push({ t: m[3], q: true });
		else out.push({ t: m[0], q: false });
	}
	return out;
}

function legacyHeredocMarkers(line: string): string[] {
	const out: string[] = [];
	const re = /(?<!<)<<-?(?!<)\s*(?:"([^"\s]+)"|'([^'\s]+)'|([^\s;|&<>()'"]+))/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(line)) !== null) {
		out.push(m[1] ?? m[2] ?? m[3]);
	}
	return out;
}

function legacySplitOperators(line: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quote: string | null = null;
	let esc = false;
	for (let k = 0; k < line.length; k++) {
		const c = line[k];
		if (esc) {
			cur += c;
			esc = false;
			continue;
		}
		if (c === "\\") {
			cur += c;
			esc = true;
			continue;
		}
		if (quote !== null) {
			cur += c;
			if (c === quote) quote = null;
			continue;
		}
		if (c === "'" || c === '"' || c === "`") {
			quote = c;
			cur += c;
			continue;
		}
		if (c === "&" && line[k + 1] === "&") {
			out.push(cur);
			cur = "";
			k++;
			continue;
		}
		if (c === "|" && line[k + 1] === "|") {
			out.push(cur);
			cur = "";
			k++;
			continue;
		}
		if (c === ";" || c === "|") {
			out.push(cur);
			cur = "";
			continue;
		}
		cur += c;
	}
	out.push(cur);
	return out;
}

function legacyBaseName(word: string): string {
	const w = word.startsWith("./") ? word.slice(2) : word;
	const i = w.lastIndexOf("/");
	return i >= 0 ? w.slice(i + 1) : w;
}

/** Split the command into segments, keeping each heredoc body attached to its opener. */
function legacySplitSegments(command: string): LegacySeg[] {
	const lines = command.split(/\r?\n/);
	const heads: string[] = [];
	const bodies: string[] = [];
	let i = 0;
	while (i < lines.length) {
		const markers = legacyHeredocMarkers(lines[i]);
		if (markers.length === 0) {
			heads.push(lines[i]);
			bodies.push("");
			i++;
			continue;
		}
		const opener = i;
		const parts: string[] = [];
		i++;
		let qi = 0;
		while (i < lines.length && qi < markers.length) {
			if (lines[i].trim() === markers[qi]) {
				qi++;
				i++;
				continue;
			}
			parts.push(lines[i]);
			i++;
		}
		heads.push(lines[opener] ?? "");
		bodies.push(parts.join(" "));
	}
	const segs: LegacySeg[] = [];
	for (let h = 0; h < heads.length; h++) {
		const pieces = legacySplitOperators(heads[h]);
		let idx = pieces.findIndex((p) => legacyHeredocMarkers(p).length > 0);
		if (idx < 0) idx = 0;
		for (let j = 0; j < pieces.length; j++) {
			const t = pieces[j].trim();
			if (t === "") continue;
			segs.push({ head: t, body: j === idx ? bodies[h] : "" });
		}
	}
	return segs;
}

/** First guarded path in the tokens, in order. */
function legacyFirstGuarded(toks: LegacyTok[]): string | undefined {
	for (const tok of toks) {
		if (tok.q) {
			const s = tok.t.trim();
			if (s !== "" && !s.startsWith("-") && legacyIsGuardedPath(s)) return s;
			continue;
		}
		for (const part of tok.t.split(/[(),;:'"=]+/)) {
			const s = part.trim().replace(/^[([]+/, "").replace(/[,;:)\]]+$/, "");
			if (s === "" || s.startsWith("-")) continue;
			if (legacyIsGuardedPath(s)) return s;
		}
	}
	return undefined;
}

/** sed with -i in any form (-i, -i '', -i.bak, --in-place). Words include the command at [0]. */
function legacySedInPlace(words: string[]): boolean {
	for (let k = 1; k < words.length; k++) {
		const w = words[k];
		if (w === "-i" || w === "--in-place" || w.startsWith("--in-place=")) return true;
		if (/^-i./.test(w)) return true;
		if (/^-[a-z]+$/.test(w) && w.includes("i")) return true;
	}
	return false;
}

/** perl with -i / -pi / -pie (and similar clusters). Words include the command at [0]. */
function legacyPerlInPlace(words: string[]): boolean {
	for (let k = 1; k < words.length; k++) {
		const w = words[k];
		if (w === "-i" || /^-i./.test(w)) return true;
		if (/^-[pne]*i[pne]*$/.test(w)) return true;
	}
	return false;
}

/** Inline-code indicator: -c, -e, --eval, a lone - (stdin), or a heredoc. */

function legacyHasInline(headToks: LegacyTok[], head: string, body: string): boolean {
	for (let k = 1; k < headToks.length; k++) {
		const t = headToks[k].t;
		if (t === "-c" || t === "-e" || t === "--eval" || t === "-" || t.startsWith("--eval=")) {
			return true;
		}
	}
	if (body !== "") return true;
	return /(?<!<)<<-?(?!<)/.test(head);
}

/** `open(` with a write-mode string (mode contains w/a/x/+). */
function legacyOpenWithWriteMode(text: string): boolean {
	const m = /(?<![A-Za-z0-9_.])open\s*\(\s*(?:"[^"]*"|'[^']*'|`[^`]*`)\s*,\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/.exec(text);
	if (!m) return false;
	return /[wax+]/.test((m[1] ?? "") + (m[2] ?? "") + (m[3] ?? ""));
}

function legacyHasWriteCall(text: string): boolean {
	for (const w of LEGACY_WRITE_HITS) {
		if (text.includes(w)) return true;
	}
	return legacyOpenWithWriteMode(text);
}

/** Guarded target of a stdout `>` / `>>` redirect (stderr and /dev/null excluded). */

function legacyRedirectTarget(headToks: LegacyTok[]): string | undefined {
	for (let k = 0; k < headToks.length; k++) {
		const tok = headToks[k];
		if (tok.q) continue;
		const m = tok.t.match(/^(.*?)([12]?>>?\|?|&>>?\|?)(.*)$/);
		if (!m) continue;
		const op = m[2];
		let target = m[3];
		if (target.startsWith("&")) continue; // >&2, 2>&1: fd duplication
		if (op.startsWith("2")) continue; // 2>, 2>>: stderr
		if (target === "") {
			const nxt = headToks[k + 1];
			if (!nxt) continue;
			target = nxt.t;
		}
		const t = target.trim();
		if (t === "" || t === "/dev/null") continue;
		if (legacyIsGuardedPath(t)) return t;
	}
	return undefined;
}

/** Last path argument (options and env assignments skipped). Words include the command at [0]. */
function legacyLastPathArg(words: string[]): string | undefined {
	const args = words
		.slice(1)
		.filter((w) => w !== "" && !w.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
	if (args.length === 0) return undefined;
	return args[args.length - 1];
}

/** First guarded path in inline code: also looks inside quoted code strings. */
function legacyFirstGuardedInCode(text: string): string | undefined {
	for (const tok of legacyTokenize(text)) {
		const parts = tok.q ? tok.t.split(/[\s(),;:'"`]+/) : tok.t.split(/[(),;:'"=]+/);
		for (const part of parts) {
			const s = part.trim().replace(/^[([]+/, "").replace(/[,;:)\]]+$/, "");
			if (s === "" || s.startsWith("-")) continue;
			if (legacyIsGuardedPath(s)) return s;
		}
	}
	return undefined;
}

function legacyCheckSegment(seg: LegacySeg): string | undefined {
	const head = seg.head.trim();
	if (head === "") return undefined;
	const toks = legacyTokenize(head);
	let k = 0;
	while (k < toks.length && !toks[k].q && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[k].t)) k++;
	const rest = toks.slice(k);
	if (rest.length === 0) return undefined;
	const base = legacyBaseName(rest[0].t);
	if (LEGACY_ALLOWLIST.has(base)) return undefined;
	const words = rest.map((t) => t.t);
	if (base === "dart" && words.length > 1 && (words[1] === "format" || words[1] === "fix" || words[1] === "run")) {
		return undefined;
	}

	if (base === "sed" && legacySedInPlace(words)) {
		const g = legacyFirstGuarded(toks);
		if (g !== undefined) return legacyFail("sed -i", g);
	}
	if (base === "perl" && legacyPerlInPlace(words)) {
		const g = legacyFirstGuarded(toks);
		if (g !== undefined) return legacyFail("perl -i", g);
	}
	if (base === "tee") {
		const g = legacyFirstGuarded(rest.slice(1));
		if (g !== undefined) return legacyFail("tee", g);
	}
	if (LEGACY_INTERPRETERS.has(base) && legacyHasInline(rest, head, seg.body)) {
		const full = seg.body === "" ? head : `${head} ${seg.body}`;
		const g = legacyFirstGuardedInCode(full);
		if (g !== undefined && legacyHasWriteCall(full)) return legacyFail(`inline ${base}`, g);
	}
	const redir = legacyRedirectTarget(toks);
	if (redir !== undefined) return legacyFail("redirect", redir);
	if (base === "cp" || base === "mv" || base === "install" || base === "rsync") {
		const last = legacyLastPathArg(words);
		if (last !== undefined && legacyIsGuardedPath(last)) return legacyFail(base, last);
	}
	return undefined;
}

/** Main's raw-text check, segment for segment, on already-prepared text. */
function legacyRawViolation(command: string): string | undefined {
	if (typeof command !== "string" || command === "") return undefined;
	const segments = legacySplitSegments(command);
	for (const seg of segments) {
		const hit = legacyCheckSegment(seg);
		if (hit !== undefined) return hit;
	}
	return undefined;
}

/** Test seam: the floor must agree with main's bashWriteViolation. */
export const __legacyRawViolationForTest = legacyRawViolation;

/**
 * The text with shell backslash escapes resolved (quote delimiters kept,
 * single-quoted contents literal, line continuations joined), so an
 * escaped operator such as `\>` becomes visible to the raw scan.
 */
function unescapeShellText(text: string): string {
	if (!text.includes("\\")) return text;
	let out = "";
	let quote: string | null = null;
	for (let i = 0; i < text.length; ) {
		const c = text[i];
		if (quote === "'") {
			out += c;
			if (c === "'") quote = null;
			i++;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			const end = quote === '"' ? '"' : "'";
			if (c === "\\" && i + 1 < text.length) {
				const next = text[i + 1];
				if (quote === "$'") {
					out += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next;
					i += 2;
					continue;
				}
				if (next === "$" || next === "`" || next === '"' || next === "\\") {
					out += next;
					i += 2;
					continue;
				}
				if (next === "\n") {
					i += 2;
					continue;
				}
				out += c;
				i++;
				continue;
			}
			out += c;
			if (c === end) quote = null;
			i++;
			continue;
		}
		if (c === "\\") {
			if (i + 1 >= text.length) {
				out += c;
				i++;
				continue;
			}
			const next = text[i + 1];
			if (next === "\n") {
				i += 2;
				continue;
			}
			if (next === "\r" && text[i + 2] === "\n") {
				i += 3;
				continue;
			}
			out += next;
			i += 2;
			continue;
		}
		if (c === "'") {
			quote = "'";
			out += c;
			i++;
			continue;
		}
		if (c === '"') {
			quote = '"';
			out += c;
			i++;
			continue;
		}
		if (c === "$" && text[i + 1] === "'") {
			quote = "$'";
			out += "$'";
			i += 2;
			continue;
		}
		out += c;
		i++;
	}
	return out;
}

/** An option with a `c` (`-c`, `-lc`) at the start of the next line. */
const NEXT_LINE_CODE_OPTION_RE = /\n[-+](?=[A-Za-z]*c)[A-Za-z]*(?![A-Za-z0-9_])/y;

/** True when the text re-parses through a shell or carries an escaped redirect. */
function hasReinterpTrigger(text: string): boolean {
	if (/\beval\b/.test(text) || /\\>/.test(text) || /\|[^;|&\n]*\b(?:sh|bash|zsh|dash|ksh)\b/.test(text)) return true;
	// `bash ... -c` and `bash ... <<`: each command with a shell name is read once, from the first name on.
	for (const { 0: call, index } of text.matchAll(/\b(?:sh|bash|zsh|dash|ksh)\b[^;|&\n]*/g)) {
		if (call.includes("<<") || /\s[-+](?=[A-Za-z]*c)[A-Za-z]*(?![A-Za-z0-9_])/.test(call)) return true;
		NEXT_LINE_CODE_OPTION_RE.lastIndex = index + call.length;
		if (NEXT_LINE_CODE_OPTION_RE.test(text)) return true;
	}
	return false;
}

function beltViolation(command: string): string | undefined {
	const unescaped = unescapeShellText(command);
	if (unescaped === command) {
		if (!hasReinterpTrigger(command)) return undefined;
		return legacyRawViolation(command);
	}
	if (!hasReinterpTrigger(command) && !hasReinterpTrigger(unescaped)) return undefined;
	return legacyRawViolation(unescaped) ?? legacyRawViolation(command);
}

/** Text with every reference to variable `name` (`$name`, `${name}`, `${name%pat}`, `${#name}`...) replaced by the runtime-input sentinel. */
function replaceLoopVarRefs(text: string, name: string): string {
	return text
		.replace(new RegExp(`\\$\\{[!#]?${name}(?![A-Za-z0-9_])[^}]*\\}`, "g"), RUNTIME_INPUT_SENTINEL)
		.replace(new RegExp(`\\$${name}(?![A-Za-z0-9_])`, "g"), RUNTIME_INPUT_SENTINEL);
}

/**
 * `for`/`select` variables whose list names guarded files (`for f in
 * src/*.ts`), collected from the headers before segment `idx`, with
 * the first guarded list word as the evidence for the reason.
 */
function guardedLoopVarsBefore(segments: readonly BashSegment[], idx: number): Map<string, string> {
	// Asked for each segment in turn: a cached prefix is extended instead of re-reading every earlier header (a command of
	// many segments was quadratic in its length). A request for an earlier index, or a changed segment count, starts over.
	let entry = LOOP_VAR_CACHE.get(segments);
	if (entry === undefined || entry.upTo > idx || entry.count !== segments.length) {
		entry = { upTo: 0, count: segments.length, vars: new Map<string, string>() };
		LOOP_VAR_CACHE.set(segments, entry);
	}
	const vars = entry.vars;
	try {
		for (let i = entry.upTo; i < idx; i++) {
			const segWords = segments[i].words;
			if (segWords.length < 3) continue;
			const first = segWords[0].text;
			if (first !== "for" && first !== "select" && !COMMAND_KEYWORDS.has(first) && first.trim() !== "") continue;
			const words = segWords.filter((w) => w.text.trim() !== "");
			let at = 0;
			while (at < words.length && COMMAND_KEYWORDS.has(words[at].text)) at++;
			if (words[at]?.text !== "for" && words[at]?.text !== "select") continue;
			const name = words[at + 1]?.text ?? "";
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || words[at + 2]?.text !== "in") continue;
			for (const w of words.slice(at + 3)) {
				if (isGuardedPath(w.text, segments[i].raw)) {
					vars.set(name, w.text);
					break;
				}
			}
		}
	} catch (error) {
		// A request past the last segment throws; the partly filled cache must not answer a later, lower index.
		LOOP_VAR_CACHE.delete(segments);
		throw error;
	}
	entry.upTo = idx;
	return vars;
}

/** Loop variables collected so far for one parse (see {@link guardedLoopVarsBefore}). */
const LOOP_VAR_CACHE = new WeakMap<readonly BashSegment[], { upTo: number; count: number; vars: Map<string, string> }>();

/** A copy of the segment with the given loop variables replaced by the runtime-input sentinel everywhere a writer target can hide. */
function segmentWithLoopVarSentinels(seg: BashSegment, names: string[]): BashSegment {
	const apply = (text: string): string => names.reduce((t, name) => replaceLoopVarRefs(t, name), text);
	return {
		raw: apply(seg.raw),
		words: seg.words.map((w) => ({ ...w, text: apply(w.text) })),
		assignments: seg.assignments.map((w) => ({ ...w, text: apply(w.text) })),
		redirects: seg.redirects.map((r) => ({ ...r, target: apply(r.target) })),
		heredocs: seg.heredocs.map((h) => ({ ...h, body: apply(h.body) })),
		substitutions: seg.substitutions.map(apply),
	};
}

/**
 * A writer whose target is a for/select variable iterating over
 * guarded files (`for f in src/*.ts; do sed -i x "$f"; done`): the
 * written name is decided at run time, so it fails closed, simulated
 * with the sentinel like the xargs/find cases so reads of the same
 * variable (`wc -l "$f"`, `cp "$f" /tmp/`) stay allowed.
 */
function loopVarWriterViolation(segments: readonly BashSegment[], idx: number, seg: BashSegment, depth: number): string | undefined {
	const vars = guardedLoopVarsBefore(segments, idx);
	if (vars.size === 0) return undefined;
	const used = [...vars.entries()].filter(([name]) => replaceLoopVarRefs(seg.raw, name) !== seg.raw);
	if (used.length === 0) return undefined;
	const variant = segmentWithLoopVarSentinels(seg, used.map(([name]) => name));
	const evidence = used[0]?.[1] ?? "loop variable";
	if (checkSegment(variant) !== undefined) {
		return fail("write target decided at run time cannot be checked", evidence);
	}
	for (const [i, sub] of variant.substitutions.entries()) {
		if (sub !== seg.substitutions[i] && checkDepth(sub, depth + 1) !== undefined) {
			return fail("write target decided at run time cannot be checked", evidence);
		}
	}
	return undefined;
}

/** checkDepthUncached, worked out once per depth and text within one bashWriteViolation call (see checkMemo). */
function checkDepth(command: string, depth: number): string | undefined {
	const memo = checkMemo?.depth;
	if (memo === undefined) return checkDepthUncached(command, depth);
	const key = `${depth}\u0000${command}`;
	if (memo.has(key)) return memo.get(key);
	const hit = checkDepthUncached(command, depth);
	memo.set(key, hit);
	return hit;
}

function checkDepthUncached(command: string, depth: number): string | undefined {
	// ANSI-C words are decoded once per level: still one literal quoted
	// word here, and the value a nested `-c` / eval would re-parse below.
	// Function/coproc headers are stripped once per level too, so their
	// bodies are judged as ordinary code below (and by the invariants).
	const decoded = normalizeCaseArms(normalizeCompoundHeaders(decodeAnsiCQuoting(command)));
	if (depth > MAX_SUBST_DEPTH) {
		// Fail closed: nesting past the limit cannot be verified, so it is
		// a violation instead of an allow. The guarded path is recovered
		// from the remaining raw text for the reason when one is visible
		// (main's raw scan caught such targets at any depth).
		const g = firstGuardedInCode(decoded) ?? firstGuardedInCode(command);
		return fail("unverifiable deeply nested substitution", g ?? "command substitution nested too deeply");
	}
	// A script from a process substitution or a runtime fd is only known
	// at run time; check the whole command (with `<(...)` spans masked,
	// so a `;` inside one cannot split it) before judging segments.
	const unknowableScript = unknowableScriptViolation(decoded);
	if (unknowableScript !== undefined) return unknowableScript;
	const invariant = generalInvariantViolation(decoded, depth);
	if (invariant !== undefined) return invariant;
	const segments = parseBashShared(decoded);
	const checkedUnpipedReinterp = segments.length > 1 ? new Set<string>() : undefined;
	const checkedPipedPair = segments.length > 1 ? new Set<string>() : undefined;
	for (const [idx, seg] of segments.entries()) {
		const hit = checkSegment(seg, true);
		if (hit !== undefined) return hit;
		const loopHit = loopVarWriterViolation(segments, idx, seg, depth);
		if (loopHit !== undefined) return loopHit;
		let lastSub: string | undefined;
		for (const sub of seg.substitutions) {
			if (sub === lastSub) continue;
			const inner = checkDepth(sub, depth + 1);
			if (inner !== undefined) return inner;
			lastSub = sub;
		}
		const piped = isPipeBefore(decoded, segments, idx);
		const prevSeg = idx > 0 ? segments[idx - 1] : undefined;
		if (piped && prevSeg !== undefined) {
			const pairKey = checkedPipedPair === undefined ? undefined : `${prevSeg.raw}\u0000${seg.raw}`;
			if (pairKey === undefined || !checkedPipedPair!.has(pairKey)) {
				const pipeHit = pipeIntoShellViolation(seg, prevSeg, true, decoded);
				if (pipeHit !== undefined) return pipeHit;
				const heredocHit = shellHeredocViolation(seg);
				if (heredocHit !== undefined) return heredocHit;
				// Shell re-interpretation shares the substitution depth budget:
				// every eval / shell -c / shell-stdin hop costs one more level.
				const codes = reinterpCodes(seg, prevSeg, true, decoded);
				for (const code of codes) {
					const runtime = runtimeCodeViolation(code);
					if (runtime !== undefined) return runtime;
					const inner = checkDepth(code, depth + 1);
					if (inner !== undefined) return inner;
				}
				if (pairKey !== undefined) checkedPipedPair!.add(pairKey);
			}
		} else {
			if (checkedUnpipedReinterp === undefined || !checkedUnpipedReinterp.has(seg.raw)) {
				const heredocHit = shellHeredocViolation(seg);
				if (heredocHit !== undefined) return heredocHit;
				const codes = reinterpCodes(seg, prevSeg, false, decoded);
				for (const code of codes) {
					const runtime = runtimeCodeViolation(code);
					if (runtime !== undefined) return runtime;
					const inner = checkDepth(code, depth + 1);
					if (inner !== undefined) return inner;
				}
				checkedUnpipedReinterp?.add(seg.raw);
			}
		}
	}
	// The floor runs on the original text first (exactly as before), then
	// on the ANSI-C decoded text, so decoding can only ever add blocks.
	return beltViolation(command) ?? (decoded !== command ? beltViolation(decoded) : undefined);
}

/** Options for {@link bashWriteViolation}. `allowTemp: false` disables only the OS-temp-dir exemption, so writes to temp paths count as violations (the live-package guard uses this: the live root must stay guarded wherever it lives). Default true, preserving existing behavior. */
export interface BashWriteViolationOptions {
	allowTemp?: boolean;
}

/** Scoped override set by {@link bashWriteViolation} while `allowTemp: false` is in effect; read by the temp checks so the whole analysis runs with the exemption off. */
let tempExemptionDisabled = false;

export function bashWriteViolation(command: string, options?: BashWriteViolationOptions): string | undefined {
	if (typeof command !== "string" || command === "") return undefined;
	const prevTop = activeTopCommand;
	activeTopCommand = command;
	const prevMemo = execRunnerMemo;
	execRunnerMemo = prevMemo ?? new Map();
	// Answers of the checks for this top command only: a new call (another top command) starts with empty maps.
	const prevCheck = checkMemo;
	checkMemo = { depth: new Map(), segment: new Map() };
	try {
		// Every level of checkDepth and every check in it parses the same lines again: each is parsed once (withParseMemo).
		if (options?.allowTemp === false) {
			const prev = tempExemptionDisabled;
			tempExemptionDisabled = true;
			try {
				return withParseMemo(() => checkDepth(command, 0));
			} finally {
				tempExemptionDisabled = prev;
			}
		}
		return withParseMemo(() => checkDepth(command, 0));
	} finally {
		activeTopCommand = prevTop;
		execRunnerMemo = prevMemo;
		checkMemo = prevCheck;
	}
}
