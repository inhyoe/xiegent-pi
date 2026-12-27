/**
 * PowerShell reading for the guarded-write scan (gate.ts findBashWriteTarget), pure logic.
 *
 * agy runs `run_command` through PowerShell, and the Claude PowerShell tool does too, but the
 * write scan reads commands as bash. Bash drops an unquoted backslash (`C:\x` is `C:x`), does
 * not know `$env:NAME`, `Set-Location` or a backtick escape, and has no `Remove-Item`. So the
 * same text is also read here as PowerShell, and the caller judges what this reports with the
 * same matcher (spec 2026-11-29-agy-pi-split F16, to-do 28):
 * - `target`: a path a write cmdlet (table below, with its aliases) or an output redirection
 *   writes, as literal text with `/` separators, `~` and resolvable variables expanded.
 * - `native`: any other program (git, node, npm, ...) as bash-quoted words, to judge with the
 *   bash rules in every directory the command may run in.
 * - `opaque`: a statement that runs code this reader cannot follow (.NET method calls, cmd,
 *   `powershell -File`, Start-Process, Invoke-Expression of a computed string).
 *
 * Fail closed where PowerShell itself is ambiguous: a parameter name that is unknown or an
 * ambiguous prefix makes every positional argument a target, a location that may be one of
 * several directories keeps all of them, and a word whose value cannot be known statically is
 * reported as unknown (the caller then cannot attribute it, as for `$VAR` in bash).
 *
 * Parsing rules were measured with the PowerShell 7.6 and Windows PowerShell 5.1 parsers
 * (System.Management.Automation.Language.Parser) and their `Get-Command` metadata; the cmdlet
 * table is the union of both. No imports from gate.ts (gate.ts imports this file).
 */
import { homedir } from "node:os";
import * as path from "node:path";

/** What one PowerShell scan reports; a callback returns true to stop the scan (a hit). */
export interface PsScanHooks {
	/** A written path (`/` separators, absolute or relative to each of `dirs`; [] = unknown location). */
	target(text: string, dirs: string[], deleting?: boolean, written?: string): boolean;
	/** A program run with these bash-quoted words in each of `dirs`; `envTouched` when an env change came before it. */
	native(bashText: string, dirs: string[], envTouched: boolean): boolean;
	/**
	 * Code this reader cannot follow: its raw text, the same with known variables expanded, whether
	 * it calls a write-like method, and `strict` when it runs arbitrary code (cmd, Start-Process, a
	 * computed command or Invoke-Expression string) rather than a .NET method whose name says it reads.
	 * `viaStdin` when the code is a script that reaches a PowerShell through its stdin or a prompt: `raw` is then the whole
	 * line (the script is written in front of the pipe), and a relative spelling of a guarded folder in it counts too.
	 * `foldersFollowed` when this reader parsed the text and followed its folder changes into `dirs` (a write whose target it
	 * cannot name, a write-ish call): a `Set-Location` spelled in it is already in `dirs`, unlike in a script it never reads.
	 * `gaveUp` when the reader stopped at a limit or failed, so nothing else looks at the rest of the text.
	 * `written`, here and for a target: a bash command that writes the same file, when it is not a plain path and the judge asks for it
	 * (PsScanOptions.workedOutOnly): `for f in 'src/*.ts'; do : > 'logs/'"$(basename "$f")"; done`.
	 */
	opaque(raw: string, expanded: string, dirs: string[], writeish: boolean, strict: boolean, viaStdin?: boolean, foldersFollowed?: boolean, gaveUp?: boolean, written?: string): boolean;
}

/** Test seams: the environment and home directory PowerShell would expand `$env:` and `~` with. */
export interface PsScanOptions {
	env?: Record<string, string | undefined>;
	home?: string;
	platform?: NodeJS.Platform;
	/** An environment change came earlier in the same command line (a bash `export`, an assignment or `env` in front of the shell that runs this). */
	envTouched?: boolean;
	/** The text is a script PowerShell runs. Without it the text is a bash line that may start a PowerShell, and only that one's script is read as closely as a script. */
	script?: boolean;
	/** The text is a bash line, and the script of a PowerShell it starts is read no closer than that: its quotes are not what PowerShell gets. */
	lineOnly?: boolean;
	/** Only what the reading with worked-out values finds, when there is one: for a judge that asks what is run and written, and where. */
	workedOutOnly?: boolean;
	/** Environment values bash set in front of this text (`GIT_DIR=x pwsh -c ...`, an earlier `export`): programs started here inherit them. */
	initialEnv?: Map<string, string>;
}

// ---------------------------------------------------------------------------
// Characters (measured: U+2028 and U+0085 separate words like a space; CR ends a statement;
// U+200B stays inside a word; the curly quotes and the en/em dash and horizontal bar act like
// ' " and -).
// ---------------------------------------------------------------------------

const WS_RE = /[ \t\v\f\0\u00A0\u0085\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/;
const isWs = (c: string | undefined): boolean => {
	if (c === undefined) return false;
	const cc = c.charCodeAt(0);
	if (cc === 32 || cc === 9) return true;
	if (cc > 32 && cc < 128) return false;
	return cc === 11 || cc === 12 || cc === 0 || WS_RE.test(c);
};
const isNl = (c: string | undefined): boolean => c === "\n" || c === "\r";
const SQ = new Set(["'", "\u2018", "\u2019", "\u201A", "\u201B"]);
const DQ = new Set(['"', "\u201C", "\u201D", "\u201E"]);
const isSq = (c: string | undefined): boolean => {
	if (c === undefined) return false;
	if (c === "'") return true;
	return c.charCodeAt(0) >= 0x2018 && SQ.has(c);
};
const isDq = (c: string | undefined): boolean => {
	if (c === undefined) return false;
	if (c === '"') return true;
	return c.charCodeAt(0) >= 0x201c && DQ.has(c);
};
const DASHES = new Set(["-", "\u2013", "\u2014", "\u2015"]);
const isDash = (c: string | undefined): boolean => {
	if (c === undefined) return false;
	if (c === "-") return true;
	return c.charCodeAt(0) >= 0x2013 && DASHES.has(c);
};
/** Characters that end a bare word in argument mode. */
const isWordEnd = (c: string | undefined): boolean => {
	if (c === undefined) return true;
	const cc = c.charCodeAt(0);
	if ((cc >= 97 && cc <= 122) || (cc >= 65 && cc <= 90) || (cc >= 48 && cc <= 57) || cc === 95 || cc === 45 || cc === 46 || cc === 47) return false;
	return cc === 32 || cc === 9 || cc === 10 || cc === 13 || cc === 59 || cc === 124 || cc === 38 || cc === 40 || cc === 41 || cc === 123 || cc === 125 || cc === 44 || isWs(c);
};
const VAR_CHAR_RE = /[A-Za-z0-9_?]/;
/** Depth limit for nested blocks, wrappers and Invoke-Expression. */
const MAX_PS_DEPTH = 8;
/** Text that can define a command name without `Set-Alias`/`function`: the `function:` and `alias:` providers, `Import-Alias`, `Import-Module`, `New-Alias`. */
const PS_USER_COMMAND_HINT = /(?:function|alias):|\bImport-(?:Alias|Module)\b|\bNew-Alias\b/i;

/** Most characters of element text one scan may read in all (nested scans included); far above any real command. */
const MAX_PS_WORK = 4_000_000;
/** Characters expandRaw fills variables into, in one scan. */
const MAX_PS_EXPANDED = 500_000;
/** Longest value of a variable that is kept, and longest source text kept for one without: `$a = "$a$a"` doubles it on every line. */
const MAX_PS_VALUE = 32_768;
const MAX_PS_SOURCE = 4_000;

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** `src`: the text of a `(...)`, `$(...)` or `@(...)` group, `member` what is glued to it (`.Path`). */
type PsPart = { t: "lit"; s: string } | { t: "var"; name: string } | { t: "dyn"; src?: string; member?: string };

interface PsWord {
	parts: PsPart[];
	/** The word began with a quote (then it is never a parameter or `--%`). */
	quotedStart: boolean;
	/** `@name`: splatted arguments, never known statically. */
	splat: boolean;
	/** The word is a `{...}` script block. */
	block: boolean;
	raw: string;
}

/** One command argument: comma-joined words form one array argument. */
interface PsArg {
	words: PsWord[];
	raw: string;
}

type PsTok =
	| { k: "arg"; arg: PsArg }
	| { k: "redir"; target: PsArg | undefined }
	| { k: "stop"; text: string }
	| { k: "call" }
	| { k: "dot" };

interface PsElement {
	toks: PsTok[];
	raw: string;
	/** Inner texts of (...), $(...), @(...), @{...} and {...} in this element, in order. */
	nested: string[];
}

/** Index just past the quote that closes a single-quoted string opened at `i` (doubled quotes escape). */
function skipSingle(src: string, i: number): { end: number; text: string } {
	let text = "";
	let j = i + 1;
	while (j < src.length) {
		const runStart = j;
		while (j < src.length && !isSq(src[j])) j++;
		if (j > runStart) text += src.slice(runStart, j);
		if (j >= src.length) break;
		const c = src[j];
		if (isSq(src[j + 1])) {
			text += c;
			j += 2;
			continue;
		}
		return { end: j + 1, text };
	}
	return { end: j, text };
}

/** Index of the bracket closing the one at `open` (strings, comments and nesting honoured), or src.length. */
function findClose(src: string, open: number): number {
	const stack: string[] = [];
	const pair: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
	for (let j = open; j < src.length; j++) {
		const c = src[j];
		if (c === "`") {
			j++;
			continue;
		}
		if (isSq(c)) {
			j = skipSingle(src, j).end - 1;
			continue;
		}
		if (isDq(c)) {
			j = skipDouble(src, j).end - 1;
			continue;
		}
		if (c === "<" && src[j + 1] === "#") {
			const close = src.indexOf("#>", j + 2);
			j = close === -1 ? src.length : close + 1;
			continue;
		}
		if (c === "#" && (j === 0 || isWs(src[j - 1]) || isNl(src[j - 1]) || src[j - 1] === ";" || src[j - 1] === "{" || src[j - 1] === "(")) {
			while (j < src.length && !isNl(src[j])) j++;
			continue;
		}
		if (c === "@" && (isSq(src[j + 1]) || isDq(src[j + 1])) && /^[ \t]*\r?\n/.test(src.slice(j + 2, j + 40))) {
			j = skipHereString(src, j).end - 1;
			continue;
		}
		if (c === "(" || c === "{" || c === "[") stack.push(pair[c]);
		else if (c === ")" || c === "}" || c === "]") {
			if (stack.length === 0) continue;
			if (stack[stack.length - 1] === c) stack.pop();
			if (stack.length === 0) return j;
		}
	}
	return src.length;
}

/** A here-string opened at `i` (`@'` or `@"` followed by a line break), ended by `'@`/`"@` at a line start. */
function skipHereString(src: string, i: number): { end: number; body: string; expandable: boolean } {
	const expandable = isDq(src[i + 1]);
	const nl = src.indexOf("\n", i + 2);
	const bodyStart = nl === -1 ? src.length : nl + 1;
	const closeRe = expandable ? /\r?\n[\u0022\u201C\u201D\u201E]@/g : /\r?\n[\u0027\u2018\u2019\u201A\u201B]@/g;
	closeRe.lastIndex = Math.max(bodyStart - 1, 0);
	const m = closeRe.exec(src);
	if (m === null) return { end: src.length, body: src.slice(bodyStart), expandable };
	return { end: m.index + m[0].length, body: src.slice(bodyStart, m.index), expandable };
}

/** Escape sequences of a backtick inside double quotes or a bare word. */
function backtickChar(c: string): string {
	const map: Record<string, string> = { "0": "\0", a: "\x07", b: "\b", e: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
	return map[c] ?? c;
}

/**
 * A variable reference at `src[i] === "$"`: `${name}`, `$scope:name`, `$name`, the specials, or a
 * `$(...)` subexpression (dynamic; its text is scanned). A lone `$` is literal.
 */
function readVar(src: string, i: number, nested: string[]): { end: number; part: PsPart } {
	const n = src[i + 1];
	if (n === "(") {
		const close = findClose(src, i + 1);
		nested.push(src.slice(i + 2, close));
		return { end: Math.min(close + 1, src.length), part: { t: "dyn", src: src.slice(i + 2, close), member: "" } };
	}
	if (n === "{") {
		let name = "";
		let j = i + 2;
		while (j < src.length && src[j] !== "}") {
			if (src[j] === "`" && j + 1 < src.length) {
				name += src[j + 1];
				j += 2;
				continue;
			}
			name += src[j];
			j++;
		}
		return { end: Math.min(j + 1, src.length), part: { t: "var", name } };
	}
	if (n === "$" || n === "^") return { end: i + 2, part: { t: "dyn" } };
	let j = i + 1;
	let name = "";
	while (j < src.length && VAR_CHAR_RE.test(src[j])) name += src[j++];
	// A scope or drive qualifier (`$env:Path`, `$global:x`) keeps reading after one colon.
	if (name !== "" && src[j] === ":" && VAR_CHAR_RE.test(src[j + 1] ?? "")) {
		name += ":";
		j++;
		while (j < src.length && VAR_CHAR_RE.test(src[j])) name += src[j++];
	}
	if (name === "") return { end: i + 1, part: { t: "lit", s: "$" } };
	return { end: j, part: { t: "var", name } };
}

/** An expandable string opened at `i`: literal text, variables, `$(...)`, backtick escapes, doubled quotes. */
function skipDouble(src: string, i: number, nested: string[] = [], bodyOnly = false): { end: number; parts: PsPart[] } {
	const parts: PsPart[] = [];
	let lit = "";
	const flush = (): void => {
		if (lit !== "") parts.push({ t: "lit", s: lit });
		lit = "";
	};
	let j = i + 1;
	while (j < src.length) {
		const runStart = j;
		while (j < src.length) {
			const ch = src[j];
			if (ch === "`" || ch === "$" || isDq(ch)) break;
			j++;
		}
		if (j > runStart) lit += src.slice(runStart, j);
		if (j >= src.length) break;
		const c = src[j];
		if (c === "`" && j + 1 < src.length) {
			lit += backtickChar(src[j + 1]);
			j += 2;
			continue;
		}
		if (isDq(c)) {
			// A body read on its own (a here-string, the inside of a string) has no closing quote: a quote in it is text.
			if (bodyOnly) {
				lit += c;
				j++;
				continue;
			}
			if (isDq(src[j + 1])) {
				lit += c;
				j += 2;
				continue;
			}
			flush();
			return { end: j + 1, parts };
		}
		if (c === "$") {
			const v = readVar(src, j, nested);
			if (v.part.t === "lit") lit += v.part.s;
			else {
				flush();
				parts.push(v.part);
			}
			j = v.end;
			continue;
		}
		lit += c;
		j++;
	}
	flush();
	return { end: j, parts };
}

/** Expandable text (a here-string body or a double-quoted string's inside) as parts. */
function expandableParts(body: string, nested: string[]): PsPart[] {
	return skipDouble(`"${body}`, 0, nested, true).parts;
}

/**
 * Reads one word at `i` (not whitespace): a quoted string ends the word at its closing quote when
 * the word starts with it, a quote inside a bare word continues it (`a"b"c` is `abc`), and
 * (...)/$(...)/@(...)/{...} groups become dynamic parts whose text is scanned.
 */
function readWord(src: string, i: number, nested: string[]): { end: number; word: PsWord } {
	const start = i;
	const parts: PsPart[] = [];
	let lit = "";
	const flush = (): void => {
		if (lit !== "") parts.push({ t: "lit", s: lit });
		lit = "";
	};
	const word = (end: number, extra: Partial<PsWord> = {}): { end: number; word: PsWord } => {
		flush();
		return { end, word: { parts, quotedStart: false, splat: false, block: false, raw: src.slice(start, end), ...extra } };
	};
	const c0 = src[i];
	if (isSq(c0)) {
		const s = skipSingle(src, i);
		parts.push({ t: "lit", s: s.text });
		return word(s.end, { quotedStart: true });
	}
	if (isDq(c0)) {
		const s = skipDouble(src, i, nested);
		parts.push(...s.parts);
		if (parts.length === 0) parts.push({ t: "lit", s: "" });
		return word(s.end, { quotedStart: true });
	}
	if (c0 === "@" && (isSq(src[i + 1]) || isDq(src[i + 1])) && /^[ \t]*\r?\n/.test(src.slice(i + 2, i + 40))) {
		const h = skipHereString(src, i);
		if (h.expandable) parts.push(...expandableParts(h.body, nested));
		else parts.push({ t: "lit", s: h.body });
		if (parts.length === 0) parts.push({ t: "lit", s: "" });
		return word(h.end, { quotedStart: true });
	}
	if (c0 === "{") {
		const close = findClose(src, i);
		nested.push(src.slice(i + 1, close));
		parts.push({ t: "dyn" });
		return word(Math.min(close + 1, src.length), { block: true });
	}
	if (c0 === "@" && VAR_CHAR_RE.test(src[i + 1] ?? "")) {
		let j = i + 1;
		while (j < src.length && VAR_CHAR_RE.test(src[j])) j++;
		parts.push({ t: "dyn" });
		return word(j, { splat: true });
	}
	let j = i;
	while (j < src.length) {
		const c = src[j];
		if (j > start && isWordEnd(c) && c !== "(") break;
		if (c === "(" || (c === "@" && (src[j + 1] === "(" || src[j + 1] === "{"))) {
			// A group: first in a word it is the argument; after text it starts a new argument
			// (`a(b).txt` is `a` then `(b).txt`), but `.x`, `[0]` and further groups glued after
			// it stay with it as member access.
			if (j > start && parts.length + (lit === "" ? 0 : 1) > 0 && c === "(") break;
			const open = c === "@" ? j + 1 : j;
			const close = findClose(src, open);
			nested.push(src.slice(open + 1, close));
			flush();
			const group: PsPart = { t: "dyn" };
			parts.push(group);
			j = Math.min(close + 1, src.length);
			const after = j;
			while (j < src.length && (src[j] === "." || src[j] === "[" || src[j] === "(" || VAR_CHAR_RE.test(src[j]))) {
				if (src[j] === "[" || src[j] === "(") {
					const inner = findClose(src, j);
					if (src[j] === "(") nested.push(src.slice(j + 1, inner));
					j = Math.min(inner + 1, src.length);
				} else j++;
			}
			// (`member` only for a plain group: `@(...)` is a list.)
			if (c === "(") Object.assign(group, { src: src.slice(open + 1, close), member: src.slice(after, j) });
			else if (src[open] === "(") Object.assign(group, { src: src.slice(open + 1, close) });
			continue;
		}
		if (j > start && isWordEnd(c)) break;
		if (c === "`") {
			if (j + 1 < src.length) {
				lit += src[j + 1] === "\r" && src[j + 2] === "\n" ? "\n" : backtickChar(src[j + 1]);
				j += src[j + 1] === "\r" && src[j + 2] === "\n" ? 3 : 2;
			} else j++;
			continue;
		}
		if (isSq(c)) {
			const s = skipSingle(src, j);
			lit += s.text;
			j = s.end;
			continue;
		}
		if (isDq(c)) {
			const s = skipDouble(src, j, nested);
			for (const p of s.parts) {
				if (p.t === "lit") lit += p.s;
				else {
					flush();
					parts.push(p);
				}
			}
			j = s.end;
			continue;
		}
		if (c === "$") {
			const v = readVar(src, j, nested);
			if (v.part.t === "lit") lit += v.part.s;
			else {
				flush();
				parts.push(v.part);
			}
			j = v.end;
			continue;
		}
		const runStart = j;
		j++;
		while (j < src.length) {
			const ch = src[j];
			if (isWordEnd(ch) || ch === "(" || ch === "@" || ch === "`" || ch === "$" || isSq(ch) || isDq(ch)) break;
			j++;
		}
		const chunk = src.slice(runStart, j);
		lit = lit === "" ? chunk : lit + chunk;
	}
	return word(j);
}

/** Skips spaces and line continuations (a backtick before a line break). Stops at a line break. */
function skipSpaces(src: string, i: number): number {
	let j = i;
	const len = src.length;
	for (;;) {
		while (j < len && (src.charCodeAt(j) === 32 || src.charCodeAt(j) === 9)) j++;
		if (j >= len) return j;
		const c = src[j];
		if (isWs(c)) j++;
		else if (c === "`" && isNl(src[j + 1])) j += src[j + 1] === "\r" && src[j + 2] === "\n" ? 3 : 2;
		else if (c === "<" && src[j + 1] === "#") {
			const close = src.indexOf("#>", j + 2);
			j = close === -1 ? len : close + 2;
		} else return j;
	}
}

/** A redirection operator at `i` (`>`, `>>`, `2>`, `*>>`, `2>&1`, ...): its length and whether it names a file. */
function redirectAt(src: string, i: number): { len: number; file: boolean } | undefined {
	const c = src[i];
	if (c !== ">" && !(((c >= "1" && c <= "6") || c === "*") && src[i + 1] === ">")) return undefined;
	const m = /^(?:[1-6*])?>>?(&[1-6])?/.exec(src.slice(i, i + 5));
	if (m === null) return undefined;
	return { len: m[0].length, file: m[1] === undefined };
}

/**
 * Reads one pipeline element starting at `i`: its tokens up to `|`, `;`, a line break, `&&`, `||`,
 * a lone `&`, a closing bracket or the end. Returns where it stopped and the stop character(s).
 */
function readElement(src: string, i: number, script: boolean): { el: PsElement; end: number; stop: string } {
	const toks: PsTok[] = [];
	const nested: string[] = [];
	const start = i;
	let j = i;
	let stop = "";
	for (;;) {
		j = skipSpaces(src, j);
		const c = src[j];
		if (c === undefined) break;
		if (c === "#") {
			while (j < src.length && !isNl(src[j])) j++;
			continue;
		}
		if (isNl(c) || c === ";" || c === ")" || c === "}") {
			stop = c;
			break;
		}
		if (c === "|") {
			stop = src[j + 1] === "|" ? "||" : "|";
			break;
		}
		if (c === "&") {
			if (src[j + 1] === "&") {
				stop = "&&";
				break;
			}
			// At the start, or in a script right of `=` (`$r = & 'C:/git/git.exe' push`), it calls a program; elsewhere it ends the statement.
			if (toks.length === 0 || (script && /^\s*[$[]/.test(src.slice(start, start + 80)) && /=[ \t]*$/.test(src.slice(Math.max(start, j - 80), j)))) {
				toks.push({ k: "call" });
				j++;
				continue;
			}
			stop = "&";
			break;
		}
		if (c === "." && toks.length === 0 && (isWs(src[j + 1]) || isSq(src[j + 1]) || isDq(src[j + 1]) || src[j + 1] === "{" || src[j + 1] === "$")) {
			toks.push({ k: "dot" });
			j++;
			continue;
		}
		const r = redirectAt(src, j);
		if (r !== undefined) {
			j += r.len;
			if (!r.file) {
				toks.push({ k: "redir", target: undefined });
				continue;
			}
			j = skipSpaces(src, j);
			if (j >= src.length || isNl(src[j]) || src[j] === ";" || src[j] === "|") {
				toks.push({ k: "redir", target: undefined });
				continue;
			}
			const w = readWord(src, j, nested);
			toks.push({ k: "redir", target: { words: [w.word], raw: w.word.raw } });
			j = w.end;
			continue;
		}
		if (c === "-" && src.startsWith("--%", j) && isWordEnd(src[j + 3])) {
			let k = j + 3;
			while (k < src.length && !isNl(src[k]) && src[k] !== "|") k++;
			toks.push({ k: "stop", text: src.slice(j + 3, k) });
			j = k;
			continue;
		}
		if (c === ",") {
			j++;
			continue;
		}
		// One argument: words joined by commas (spaces and line breaks may surround a comma).
		const argStart = j;
		const words: PsWord[] = [];
		let w = readWord(src, j, nested);
		// In a bash line `"$OUT"/lib` and `~/{a,b}` are one word; only PowerShell starts a new one behind the quote and at the brace.
		const glued: PsWord["parts"] = [];
		while (!script && w.end > j && (glued.length > 0 || w.word.quotedStart || src[w.end] === "{") && !/^(?:[\s;|&<>(),]|\}|$)/.test(src.slice(w.end, w.end + 1))) {
			const more = readWord(src, w.end, nested);
			if (more.end <= w.end) break;
			if (glued.length === 0) for (const part of w.word.parts) glued.push(part);
			for (const part of more.word.parts) glued.push(part);
			w = { end: more.end, word: w.word };
		}
		if (w.end > j && glued.length > 0) w = { end: w.end, word: { ...w.word, parts: glued, quotedStart: true, block: false, raw: src.slice(j, w.end) } };
		words.push(w.word);
		j = w.end;
		for (;;) {
			const k = skipSpaces(src, j);
			if (src[k] !== ",") break;
			let m = k + 1;
			for (;;) {
				m = skipSpaces(src, m);
				if (isNl(src[m])) m++;
				else break;
			}
			if (m >= src.length || isWordEnd(src[m]) && src[m] !== "(" && src[m] !== "{") break;
			w = readWord(src, m, nested);
			words.push(w.word);
			j = w.end;
		}
		toks.push({ k: "arg", arg: { words, raw: src.slice(argStart, j) } });
		if (j === argStart) j++;
	}
	return { el: { toks, raw: src.slice(start, j), nested }, end: j, stop };
}

// ---------------------------------------------------------------------------
// Cmdlet table (union of PowerShell 7.6 and Windows PowerShell 5.1 Get-Command metadata).
// Roles: T written, S read source, D destination (written; the current location when unbound),
// N New-Item -Name (joined to -Path or the location), R Rename-Item -NewName (next to the
// path), L a new location, K/V New-PSDrive name/root, C Invoke-Expression code.
// ---------------------------------------------------------------------------

interface PsParam {
	names: string[];
	sw: boolean;
	pos: number | undefined;
	role: string;
}

interface PsCmdlet {
	name: string;
	params: PsParam[];
	/** Only the listed target parameters matter; other named parameters are not modelled. */
	open: boolean;
	/** The written path may come from the pipeline when no target parameter is bound. */
	pipePath: boolean;
}

const COMMON_PARAMS =
	"Verbose(vb)# Debug(db)# ErrorAction(ea) WarningAction(wa) InformationAction(infa) ProgressAction(proga) " +
	"ErrorVariable(ev) WarningVariable(wv) InformationVariable(iv) OutVariable(ov) OutBuffer(ob) PipelineVariable(pv) " +
	"WhatIf(wi)# Confirm(cf)# UseTransaction(usetx)#";
const ITEM_FILTERS = "Filter Include Exclude Force# Credential";
const CONTENT_WRITE = `Path@0:T LiteralPath(PSPath,LP):T Value@1 PassThru# ${ITEM_FILTERS} NoNewline# Encoding AsByteStream# Stream`;

const CMDLET_SPECS: Record<string, string> = {
	"remove-item": `Path@0:T LiteralPath(PSPath,LP):T ${ITEM_FILTERS} Recurse# Stream`,
	"set-content": CONTENT_WRITE,
	"add-content": CONTENT_WRITE,
	"clear-content": `Path@0:T LiteralPath(PSPath,LP):T ${ITEM_FILTERS} Stream`,
	"out-file": "FilePath(Path)@0:T LiteralPath(PSPath,LP):T Encoding@1 Append# Force# NoClobber(NoOverwrite)# Width NoNewline# InputObject",
	"tee-object": "InputObject FilePath(Path)@0:T LiteralPath(PSPath,LP):T Append# Encoding Variable",
	"new-item": "Path@0:T Name:N ItemType(Type) Value(Target) Force# Credential",
	"copy-item": `Path@0:S LiteralPath(PSPath,LP):S Destination@1:D Container# ${ITEM_FILTERS} Recurse# PassThru# FromSession ToSession`,
	"move-item": `Path@0:T LiteralPath(PSPath,LP):T Destination@1:D ${ITEM_FILTERS} PassThru#`,
	"rename-item": "Path@0:T LiteralPath(PSPath,LP):T NewName@1:R Force# PassThru# Credential",
	"set-item": `Path@0:T LiteralPath(PSPath,LP):T Value@1 PassThru# ${ITEM_FILTERS}`,
	"clear-item": `Path@0:T LiteralPath(PSPath,LP):T ${ITEM_FILTERS}`,
	"set-itemproperty": `Path@0:T LiteralPath(PSPath,LP):T Name(PSProperty)@1 Value@2 InputObject PassThru# Type ${ITEM_FILTERS}`,
	"new-itemproperty": `Path@0:T LiteralPath(PSPath,LP):T Name(PSProperty)@1 PropertyType(Type) Value ${ITEM_FILTERS}`,
	"remove-itemproperty": `Path@0:T LiteralPath(PSPath,LP):T Name(PSProperty)@1 ${ITEM_FILTERS}`,
	"clear-itemproperty": `Path@0:T LiteralPath(PSPath,LP):T Name(PSProperty)@1 PassThru# ${ITEM_FILTERS}`,
	"rename-itemproperty": `Path@0:T LiteralPath(PSPath,LP):T Name(PSProperty)@1 NewName@2 PassThru# ${ITEM_FILTERS}`,
	"copy-itemproperty": `Path@0:S LiteralPath(PSPath,LP):S Destination@1:D Name(PSProperty)@2 PassThru# ${ITEM_FILTERS}`,
	"move-itemproperty": `Path@0:T LiteralPath(PSPath,LP):T Destination@1:D Name(PSProperty)@2 PassThru# ${ITEM_FILTERS}`,
	"export-csv":
		"InputObject Path@0:T LiteralPath(PSPath,LP):T Force# NoClobber(NoOverwrite)# Encoding Append# Delimiter@1 UseCulture# " +
		"IncludeTypeInformation(ITI)# NoTypeInformation(NTI)# QuoteFields(QF) UseQuotes(UQ) NoHeader#",
	"export-clixml": "Depth Path@0:T LiteralPath(PSPath,LP):T InputObject Force# NoClobber(NoOverwrite)# Encoding",
	"export-alias": "Path@0:T LiteralPath(PSPath,LP):T Name@1 PassThru# As Append# Force# NoClobber(NoOverwrite)# Description Scope",
	"export-formatdata": "InputObject Path(FilePath):T LiteralPath(PSPath,LP):T Force# NoClobber(NoOverwrite)# IncludeScriptBlock#",
	"start-transcript": "Path@0:T LiteralPath(PSPath,LP):T OutputDirectory:T Append# Force# NoClobber(NoOverwrite)# IncludeInvocationHeader# UseMinimalHeader#",
	"set-acl": "Path@0:T InputObject LiteralPath(PSPath,LP):T AclObject@1 ClearCentralAccessPolicy# Passthru# Filter Include Exclude",
	"expand-archive": "Path@0:S LiteralPath(PSPath):S DestinationPath@1:D Force# PassThru#",
	"compress-archive": "Path@0:S LiteralPath(PSPath):S DestinationPath@1:T CompressionLevel Update# Force# PassThru#",
	"unblock-file": "Path@0:T LiteralPath(PSPath,LP):T",
	"save-help": "DestinationPath(Path)@0:T LiteralPath(PSPath,LP):T Module(Name)@1 FullyQualifiedModule UICulture@2 Credential UseDefaultCredentials# Force# Scope",
	"invoke-webrequest": "Uri@0 OutFile:T InFile Body",
	"invoke-restmethod": "Uri@0 OutFile:T InFile Body",
	"start-process": "FilePath(PSPath,Path)@0 ArgumentList(Args)@1 RedirectStandardOutput(RSO):T RedirectStandardError(RSE):T RedirectStandardInput(RSI) WorkingDirectory",
	"set-location": "Path@0:L LiteralPath(PSPath,LP):L PassThru# StackName",
	"push-location": "Path@0:L LiteralPath(PSPath,LP):L PassThru# StackName",
	"new-psdrive": "Name@0:K PSProvider@1 Root@2:V Description Scope Persist# Credential",
	"invoke-expression": "Command@0:C",
};

/** Cmdlets whose other named parameters are not modelled (only the target ones are read). */
const OPEN_CMDLETS = new Set(["invoke-webrequest", "invoke-restmethod", "start-process"]);
/** Cmdlets that write the path they take from the pipeline when no path parameter is bound (Copy-Item only reads it). */
const PIPE_PATH_CMDLETS = new Set([
	"remove-item", "set-content", "add-content", "clear-content", "new-item", "move-item", "rename-item",
	"set-item", "clear-item", "set-itemproperty", "new-itemproperty", "remove-itemproperty", "clear-itemproperty",
	"rename-itemproperty", "move-itemproperty", "set-acl", "unblock-file",
]);

/** Aliases (Get-Alias union of 5.1.26100 and 7.6) and the mkdir function, to cmdlet names. */
const PS_ALIASES: Record<string, string> = {
	ri: "remove-item", rm: "remove-item", rmdir: "remove-item", del: "remove-item", erase: "remove-item", rd: "remove-item",
	sc: "set-content", ac: "add-content", clc: "clear-content", cli: "clear-item", clp: "clear-itemproperty",
	copy: "copy-item", cp: "copy-item", cpi: "copy-item", cpp: "copy-itemproperty",
	epal: "export-alias", epcsv: "export-csv",
	mi: "move-item", move: "move-item", mv: "move-item", mp: "move-itemproperty",
	ni: "new-item", md: "new-item", mkdir: "new-item",
	ren: "rename-item", rni: "rename-item", rnp: "rename-itemproperty", rp: "remove-itemproperty",
	si: "set-item", sp: "set-itemproperty", tee: "tee-object",
	iwr: "invoke-webrequest", curl: "invoke-webrequest", wget: "invoke-webrequest", irm: "invoke-restmethod",
	saps: "start-process", start: "start-process",
	cd: "set-location", chdir: "set-location", sl: "set-location", pushd: "push-location", popd: "pop-location",
	mount: "new-psdrive", ndr: "new-psdrive", iex: "invoke-expression",
};

/** Statement keywords: what follows them is read as an expression (their blocks are still scanned). */
const PS_KEYWORDS = new Set([
	"if", "elseif", "else", "while", "for", "foreach", "do", "until", "switch", "try", "catch", "finally", "function",
	"filter", "workflow", "configuration", "trap", "param", "begin", "process", "end", "clean", "class", "enum", "data",
	"dynamicparam", "using", "break", "continue", "exit", "parallel", "sequence", "inlinescript",
]);

function parseParams(spec: string): PsParam[] {
	const out: PsParam[] = [];
	for (const item of spec.split(/\s+/).filter((s) => s !== "")) {
		const m = /^([A-Za-z]+)(?:\(([^)]*)\))?(?:@(\d+))?(#)?(?::([A-Z]))?$/.exec(item);
		if (m === null) continue;
		out.push({
			names: [m[1], ...(m[2] ? m[2].split(",") : [])].map((n) => n.toLowerCase()),
			pos: m[3] === undefined ? undefined : Number(m[3]),
			sw: m[4] === "#",
			role: m[5] ?? "",
		});
	}
	return out;
}

const CMDLETS = new Map<string, PsCmdlet>(
	Object.entries(CMDLET_SPECS).map(([name, spec]) => [
		name,
		{ name, params: [...parseParams(spec), ...parseParams(COMMON_PARAMS)], open: OPEN_CMDLETS.has(name), pipePath: PIPE_PATH_CMDLETS.has(name) },
	]),
);

/** Parameters a `-name` token may mean: an exact name or alias wins, else every parameter it is a prefix of. */
function matchParams(cmd: PsCmdlet, name: string): PsParam[] {
	const lower = name.toLowerCase();
	const exact = cmd.params.filter((p) => p.names.includes(lower));
	if (exact.length > 0) return exact.slice(0, 1);
	return cmd.params.filter((p) => p.names.some((n) => n.startsWith(lower)));
}

// ---------------------------------------------------------------------------
// Scan state
// ---------------------------------------------------------------------------

interface PsCtx {
	/** Directories the current location may be; [] = unknown. */
	dirs: string[];
	prevDirs: string[];
	/** Where each `Push-Location` was called, for the `Pop-Location` that goes back. */
	pushed: string[][];
	/** Variables assigned in this command: static value, or null when not known. */
	vars: Map<string, string | null>;
	/** Flow-insensitive static values of bash variables that have a single unambiguous static assignment and no mutation/bare-word uses anywhere in the command. */
	bashStaticVars: Map<string, string>;
	/** Source text of variables assigned a computed value (`$f = Get-Item x`), for the opaque judgement. */
	varRaw: Map<string, string>;
	/** Environment variables assigned in this command (lowercase name). */
	env: Map<string, { name: string; value: string | null }>;
	envTouched: boolean;
	/** The whole text under scan: judged by its spelled paths when a write target cannot be resolved. */
	root: string;
	/** Work done so far, shared by every nested scan; past the limit the scan gives up and the caller fails closed. */
	budget: { work: number; expanded: number; spelled: number };
	/** A command name may have been defined in this command (`Set-Alias`, `function`), so later unknown names are opaque. */
	userCommands: boolean;
	varsUnreliable: boolean;
	/** PSDrive name (lowercase) to root, from New-PSDrive in this command. */
	drives: Map<string, string | null>;
	/** Candidates for `$_` inside a block of a pipeline element: the upstream paths. */
	upstream: Array<{ text: string; dirs: string[] }>;
	/** The pipeline that feeds the block also carries objects whose paths the reader could not read. */
	upstreamUnknown: boolean;
	depth: number;
	stopped: boolean;
	hooks: PsScanHooks;
	env0: Record<string, string | undefined>;
	/** What HOME and USERPROFILE stand for when they have no value here; null: unknown. */
	unsetHome: string | null;
	/**
	 * The text is a script PowerShell runs, not a bash line read as PowerShell: `rm -rf "$HOME"/x` is one word for bash and two for
	 * PowerShell, and `then rm x` is no statement there. The rules that read more of a statement hold only in a script.
	 */
	script: boolean;
	/** Groups and paths are worked out (staticText). A reading of its own: what it finds adds to the reading that takes them as unknown. */
	workOut: boolean;
	/** For a judge that asks what is written (PsScanOptions.workedOutOnly): every write is told, with a bash command that does the same. */
	tellsWrites: boolean;
	/** The option lineOnly. */
	lineOnly: boolean;
	/** What the part in front of the pipe gives the program that is read: its text (null when that is not known), and a bash command that gives the same. */
	piped: { text: string | null; bash: string } | undefined;
	/** The loops `foreach ($f in ...)` around the statement that is read: the list of each variable, as bash words. */
	loops: ReadonlyMap<string, string>;
	/** This is a later reading: the scripts it comes to are read with `workOut`. */
	later: boolean;
	home: string;
	win: boolean;
	pathApi: typeof path.posix;
}

function cloneCtx(ctx: PsCtx, dirs: string[]): PsCtx {
	return {
		...ctx,
		dirs: [...dirs],
		prevDirs: [...ctx.prevDirs],
		pushed: [...ctx.pushed],
		vars: new Map(ctx.vars),
		varRaw: new Map(ctx.varRaw),
		env: new Map(ctx.env),
		drives: new Map(ctx.drives),
		upstream: [],
		upstreamUnknown: false,
		depth: ctx.depth + 1,
	};
}

/** The names of the home folder. Most systems set only one of them. */
const HOME_ENV_RE = /^(?:home|userprofile)$/i;

function lookupEnv(ctx: PsCtx, name: string): string | null {
	const set = ctx.env.get(name.toLowerCase());
	if (set !== undefined) return set.value;
	if (ctx.env0[name] !== undefined) return ctx.env0[name] ?? null;
	if (ctx.win) {
		const lower = name.toLowerCase();
		for (const [k, v] of Object.entries(ctx.env0)) if (k.toLowerCase() === lower && v !== undefined) return v;
	}
	return HOME_ENV_RE.test(name) ? ctx.unsetHome : null;
}

/** The static value of a variable reference, or null. */
function varValue(ctx: PsCtx, rawName: string): string | null {
	let name = rawName.toLowerCase();
	const env = /^env:(.+)$/i.exec(rawName);
	if (env !== null) return lookupEnv(ctx, env[1]);
	name = name.replace(/^(?:global|script|local|private|using):/, "");
	if (name === "home") return ctx.home;
	if (name === "null") return "";
	if (name === "true") return "True";
	if (name === "false") return "False";
	if (name === "pwd") return ctx.dirs.length === 1 ? ctx.dirs[0] : null;
	if (ctx.varsUnreliable) return null;
	if (ctx.vars.has(name)) return ctx.vars.get(name) ?? null;
	return ctx.bashStaticVars.get(name) ?? null;
}

/** The static text of a word, or null when any part is only known at run time. */
function wordText(ctx: PsCtx, w: PsWord): string | null {
	if (w.splat || w.block) return null;
	let s = "";
	for (const [i, p] of w.parts.entries()) {
		// `$file.FullName` of a file named by a path is that path.
		if (p.t === "lit") {
			const member = ctx.workOut && !w.quotedStart && i === 1 && w.parts[0].t !== "lit" && /^\.[a-z]/i.test(p.s);
			if (!member) s += p.s;
			// `$d.Parent`: another value than that of `$d`.
			else if (!PATH_MEMBER_RE.test(p.s)) return null;
		}
		else {
			const v = p.t === "var" ? varValue(ctx, p.name) : !ctx.workOut || p.src === undefined || !(p.member === "" || PATH_MEMBER_RE.test(p.member ?? "")) ? null : staticText(ctx, p.src);
			if (v === null) return null;
			s += v;
		}
	}
	return s;
}

/** A script with something to work out. */
const WORKED_OUT_RE = /\$\(|\s-f\s|\b(?:join-path|(?:resolve|convert)-path|rvpa|cvpa|get-item|gi|get-location|gl|pwd|pop-location|popd)\b/i;
const PATH_MEMBER_RE = /^\.(?:fullname|path|providerpath)$/i;
/** Longest text of a group that is worked out. */
const MAX_GROUP_TEXT = 1000;

/** Cmdlets and aliases that give the path they are given. */
const SAME_PATH_CMDLETS = new Set(["resolve-path", "rvpa", "convert-path", "cvpa", "get-item", "gi"]);

/** The paths `Join-Path`, `Split-Path`, `Get-Item` and the like are given, in the order they are joined; undefined with a parameter that is not known. */
function pathPieces(words: PsWord[]): PsWord[] | undefined {
	const named = new Map<string, PsWord>();
	const rest: PsWord[] = [];
	for (let i = 1; i < words.length; i++) {
		const param = paramOf(words[i])?.name.toLowerCase();
		if (param === undefined) rest.push(words[i]);
		else if (param === "path" || param === "literalpath" || param === "childpath") {
			if (++i >= words.length) return undefined;
			named.set(param === "childpath" ? "child" : "path", words[i]);
		} else if (param !== "force" && param !== "parent" && param !== "leaf") return undefined;
	}
	const path = named.get("path") ?? rest.shift();
	const child = named.get("child");
	return [...(path === undefined ? [] : [path]), ...(child === undefined ? [] : [child]), ...rest];
}

/** `'{0}/{1}' -f 'a', 'b'` is `a/b`; null when a part is not known, has a format of its own (`{0:d2}`) or the text gets long. */
function formattedText(ctx: PsCtx, format: PsWord, values: PsWord[]): string | null {
	const given = values.map((w) => wordText(ctx, w));
	const text = wordText(ctx, format)?.replace(/\{(\d+)\}/g, (whole, n: string) => given[Number(n)] ?? whole);
	return text === undefined || /[{}]/.test(text) || text.length > MAX_GROUP_TEXT ? null : text;
}

/** What a statement gives when its text says so: a variable or a text, `'{0}/b' -f 'a'`, `Join-Path a b`, `Resolve-Path a`, `Get-Item a`, `Get-Location`. */
function staticText(ctx: PsCtx, src: string): string | null {
	if (src.length > MAX_GROUP_TEXT) return null;
	const { el, end } = readElement(src, 0, true);
	if (end < src.length) return null;
	const [first, operator, values] = el.toks;
	if (el.toks.length === 3 && first.k === "arg" && first.arg.words.length === 1 && operator.k === "arg" && operator.arg.raw === "-f" && values.k === "arg") return formattedText(ctx, first.arg.words[0], values.arg.words);
	const words: PsWord[] = [];
	for (const t of el.toks) {
		if (t.k !== "arg" || t.arg.words.length !== 1) return null;
		words.push(t.arg.words[0]);
	}
	if (words.length === 0) return null;
	if (words[0].quotedStart || words[0].parts[0]?.t !== "lit") return words.length === 1 ? wordText(ctx, words[0]) : null;
	const name = wordText(ctx, words[0])?.toLowerCase();
	if (name === "get-location" || name === "gl" || name === "pwd") return words.length === 1 && ctx.dirs.length === 1 ? ctx.dirs[0] : null;
	const joins = name === "join-path";
	if (!joins && !SAME_PATH_CMDLETS.has(name ?? "")) return null;
	const all = pathPieces(words)?.map((w) => wordText(ctx, w));
	if (all === undefined || all.length < (joins ? 2 : 1) || (!joins && all.length > 1) || all.some((p) => p === null)) return null;
	// The file is found from where the script is now, and keeps its place when the script moves on.
	if (!joins) return ctx.dirs.length === 1 && !/^~|^[A-Za-z]:/.test(all[0] ?? "") ? ctx.pathApi.resolve(ctx.dirs[0], all[0] ?? "") : all[0];
	return all.map((p, i) => (i === 0 ? (p ?? "").replace(/(?<=.)[\\/]+$/, "") : (p ?? "").replace(/^[\\/]+/, ""))).join("/");
}

/** True when the word refers to the pipeline object (`$_`, `$PSItem`, `$_.FullName`). */
function isPipelineObject(w: PsWord): boolean {
	return w.parts.some((p) => p.t === "var" && (p.name === "_" || p.name.toLowerCase() === "psitem"));
}

/**
 * What a word with `$_` in it stands for: each path that came down the pipeline, and in a script `"out/$_"` with the text around it too.
 * The path alone stays in the list: `Get-ChildItem ~ -Name | % { Remove-Item "$HOME/$_" }` empties the folder that was listed.
 */
function pipedTexts(ctx: PsCtx, w: PsWord): Array<string | null> {
	const [first, second] = w.parts;
	const whole = first.t === "var" && !w.quotedStart && (second === undefined || (second.t === "lit" && /^\.[a-z]/i.test(second.s)));
	const around = whole || !ctx.script ? [null] : w.parts.map((p) => (isPipelineObject({ ...w, parts: [p] }) ? undefined : wordText(ctx, { ...w, parts: [p] })));
	const joined = around.includes(null) ? [] : ctx.upstream.map((u) => around.map((s) => s ?? u.text).join(""));
	return [...new Set([...ctx.upstream.map((u) => u.text), ...joined, ...(ctx.upstream.length === 0 || ctx.upstreamUnknown ? [null] : [])])];
}

/** A parameter token: an unquoted word starting with a dash and a letter, `_` or `?`. */
function paramOf(w: PsWord): { name: string; nameKnown: boolean; colon: boolean; rest: PsWord | undefined } | undefined {
	if (w.quotedStart || w.splat || w.block) return undefined;
	const first = w.parts[0];
	if (first === undefined || first.t !== "lit") return undefined;
	const s = first.s;
	if (!isDash(s[0]) || !/[A-Za-z_?]/.test(s[1] ?? "")) return undefined;
	const colon = s.indexOf(":");
	if (colon === -1) return { name: s.slice(1), nameKnown: w.parts.length === 1, colon: false, rest: undefined };
	const restParts: PsPart[] = [];
	if (colon + 1 < s.length) restParts.push({ t: "lit", s: s.slice(colon + 1) });
	restParts.push(...w.parts.slice(1));
	const rest = restParts.length === 0 ? undefined : { ...w, parts: restParts, quotedStart: false };
	return { name: s.slice(1, colon), nameKnown: true, colon: true, rest };
}

/** Turns a PowerShell path text into a filesystem path text, or null when it is not a filesystem path. */
function fsPathText(ctx: PsCtx, text: string): string | null {
	let s = text.trim();
	if (s === "") return null;
	s = s.replace(/^(?:Microsoft\.PowerShell\.Core\\)?FileSystem::/i, "");
	const drive = /^([A-Za-z][A-Za-z0-9_]*):/.exec(s);
	if (drive !== null) {
		const name = drive[1].toLowerCase();
		if (ctx.drives.has(name)) {
			const root = ctx.drives.get(name);
			if (root === null || root === undefined) return null;
			s = `${root.replace(/[\\/]+$/, "")}/${s.slice(drive[0].length)}`;
		} else if (name.length > 1 || /::/.test(s)) {
			// env:, variable:, function:, alias:, HKCU:, Cert: and other providers.
			return null;
		}
	}
	if (/^[A-Za-z][A-Za-z0-9.]*::/.test(s)) return null;
	s = s.replace(/\\/g, "/");
	if (s === "~") return ctx.home.replace(/\\/g, "/");
	if (s.startsWith("~/")) return `${ctx.home.replace(/\\/g, "/").replace(/\/+$/, "")}/${s.slice(2)}`;
	return s;
}

/** Absolute location a path text resolves to from each candidate directory (Set-Location targets). */
function locationsOf(ctx: PsCtx, text: string | null): string[] {
	if (text === null) return [];
	const fs = fsPathText(ctx, text);
	if (fs === null || /[*?[]/.test(fs)) return [];
	const rooted = ctx.pathApi.isAbsolute(fs) || /^[A-Za-z]:\//.test(fs);
	if (rooted) return [ctx.pathApi.resolve(fs)];
	return ctx.dirs.map((d) => ctx.pathApi.resolve(d, fs));
}

export function bashQuote(s: string): string {
	return s.includes("'") ? `'${s.replace(/'/g, "'\\''")}'` : `'${s}'`;
}

export const UNRESOLVED_BASH = '"$XIEGENT_PS_UNRESOLVED"';

/** `[IO.File]::Copy(`, up to the bracket: the second argument is the file it writes. */
const FILE_COPY_RE = /\[(?:system\.)?io\.file\]::(?:copy|move)\(/gi;
/** Method calls that may write or run code (`[IO.File]::WriteAllText`, `.Delete()`, `::new(`, `.Invoke()`, ...). */
const WRITEISH_METHOD_RE =
	/(?:::|\.)\s*(?:Write|Append|Delete|Move|Copy|Create|Replace|Encrypt|Decrypt|Set|Open|Save|Extract|new|Invoke|Start|Run|Execute|Remove|Clear|Rename|Add|Flush|Truncate)[A-Za-z]*\s*\(/i;
/**
 * Environment names that git, or a program git starts, reads and that a shell usually exports already: a bare `NAME=value`
 * statement then changes the value a later git inherits. Case-insensitive, since Windows reads environment names without case.
 */
export const GIT_REACHED_ENV_RE = /^(?:GIT_\w*|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|XDG_\w+|PATH|PATHEXT|PAGER|LESS|EDITOR|VISUAL|SSH_\w+|GNUPGHOME|LD_\w+|DYLD_\w+|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|CURL_CA_BUNDLE|SSL_CERT_FILE|SSL_CERT_DIR|TMPDIR|TEMP|TMP|BASH_ENV|ENV)$/i;

/** `$_.LastWriteTime = ...`, `(Get-Item x).IsReadOnly = $false`: changes the file. */
const FILE_PROPERTY_RE = /\.(?:LastWriteTime|LastAccessTime|CreationTime|Attributes|IsReadOnly)(?:Utc)?\s*=(?!=)/i;
/** `[IO.File]::WriteAllText(`, up to the file it writes, and `[IO.Directory]::Delete(`, up to the path it removes or moves. */
const FILE_WRITE_RE = /\[(?:system\.)?io\.file\]::(?:write|append)\w*\(\s*/gi;
const FILE_REMOVAL_RE = /\[(?:system\.)?io\.(?:directory|file)\]::(?:delete|move)\(\s*/i;
/** Any .NET static call or method invocation outside quotes. */
const METHOD_CALL_RE = /::|[\w)\]]\s*\.\s*[A-Za-z_]\w*\s*\(/;
/** A block that acts on the pipeline object (`$_`, `$PSItem`). */
const PIPE_OBJECT_RE = /\$(?:_|psitem)(?![A-Za-z0-9_])/i;
/** A member name that writes (`% Delete`, `ForEach-Object -MemberName MoveTo`): the names WRITEISH_METHOD_RE knows, without the call. */
const MEMBER_WRITES_RE =
	/^(?:Write|Append|Delete|Move|Copy|Create|Replace|Encrypt|Decrypt|Set|Open|Save|Extract|Invoke|Start|Run|Execute|Remove|Clear|Rename|Add|Flush|Truncate)[A-Za-z]*$/i;
/** Code that reads its source from stdin or a prompt. */
export const STDIN_CODE_RE =
	/\$\{?input\}?(?![A-Za-z0-9_])|\$host(?![A-Za-z0-9_])|\bget-host\b|\[\s*(?:system\.)?console\s*\]|\bread-host\b|\/dev\/(?:stdin|fd\/0)|\bopenstandardinput\b/i;
/** Commands that list paths from what they are given; every other first element of a pipeline is a source the reader cannot name. */
const PATH_SOURCE_CMDLETS = new Set(["get-childitem", "get-item", "resolve-path", "get-location", "convert-path", "split-path", "join-path", "test-path"]);
/** Code that runs a string as code: it may be a script that came in on stdin. */
export const EXEC_CODE_RE = /\b(?:iex|invoke-expression|icm|invoke-command|start-job)\b|\[\s*scriptblock\s*\]|\.\s*invoke\s*\(|(?:^|[;|&({\s])[&.]\s*[$("']/i;
/** A word of a `cmd` line that starts a PowerShell (cmd passes its stdin on to it). */
const CMD_STARTS_PWSH_RE = /(?:^|[^A-Za-z0-9_])(?:pwsh|powershell)(?:\.exe)?(?![A-Za-z0-9_])/i;
/** A `-File` value that is stdin. */
const STDIN_FILE_RE = /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/;
/** Statement text with quoted strings blanked, so a method name inside a string does not count. */
function codeOnly(raw: string): string {
	let out = "";
	for (let j = 0; j < raw.length; j++) {
		const c = raw[j];
		if (isSq(c)) {
			j = skipSingle(raw, j).end - 1;
			out += "''";
			continue;
		}
		if (isDq(c)) {
			j = skipDouble(raw, j).end - 1;
			out += '""';
			continue;
		}
		out += c;
	}
	return out;
}

/**
 * Raw text with `$env:X`, `${env:X}`, `$HOME` and known variables replaced by their values, and a
 * variable (or `@splat`) holding a computed value replaced by the source text it was assigned.
 */
function expandRaw(ctx: PsCtx, rawText: string): string {
	const last = lastExpansion;
	if (last !== undefined && last.rawText === rawText && last.home === ctx.home) {
		let same = true;
		for (const [whole, text] of last.names) if (expandName(ctx, whole) !== text) { same = false; break; }
		if (same) return last.expanded;
	}
	// A script that changes a variable before every write is a new text each time: past the limit it is judged as written.
	let room = MAX_PS_EXPANDED - ctx.budget.expanded - rawText.length;
	if (room < 0) return rawText;
	// A home-relative path (`~/x`, `'~\x'`) is read from the home directory, like `$HOME`.
	const raw = ctx.home === "" ? rawText : rawText.replace(/(^|[\s'",;(])~(?=[\\/])/g, (_m, pre: string) => pre + ctx.home);
	const names = new Map<string, string>();
	const expanded = raw.replace(VAR_NAME_RE, (whole) => {
		let text = names.get(whole);
		if (text === undefined) names.set(whole, (text = expandName(ctx, whole)));
		return (room -= text.length) < 0 ? whole : text;
	});
	ctx.budget.expanded += expanded.length;
	lastExpansion = { rawText, home: ctx.home, names, expanded };
	return expanded;
}

/** `$x`, `${x}`, `$env:x`, `@x`. */
const VAR_NAME_RE = /\$\{[^}]+\}|[$@](?:[A-Za-z]+:)?[A-Za-z_][A-Za-z0-9_]*/g;

/** The last text expandRaw read. Every write to an unknown path asks for the whole script again, mostly with the same variable values. */
let lastExpansion: { rawText: string; home: string; names: Map<string, string>; expanded: string } | undefined;

/** What `$name`, `${name}` or `@name` stands for: its value, else the source it was assigned from, else itself. */
function expandName(ctx: PsCtx, whole: string): string {
	const name = whole[1] === "{" ? whole.slice(2, -1) : whole.slice(1);
	const v = whole.startsWith("@") ? null : varValue(ctx, name);
	if (v !== null) return v;
	const src = ctx.varRaw.get(name.toLowerCase().replace(/^(?:global|script|local|private):/, ""));
	return src === undefined ? whole : `(${src})`;
}

// ---------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------

/**
 * Reads `command` as PowerShell from `cwd` and reports every write target, program run and
 * unfollowable statement through `hooks` until one returns true. Never throws.
 */
export function scanPowerShell(command: string, cwd: string, hooks: PsScanHooks, opts: PsScanOptions = {}): void {
	let startDirs: string[] = [];
	try {
		if (typeof command !== "string" || command.trim() === "") return;
		const platform = opts.platform ?? process.platform;
		const pathApi = platform === "win32" ? path.win32 : path.posix;
		startDirs = cwd === "" ? [] : [pathApi.resolve(cwd)];
		const start = (unsetHome: string | null, later: boolean): PsCtx => ({
			dirs: [...startDirs],
			prevDirs: [],
			pushed: [],
			vars: new Map(),
			bashStaticVars: collectBashStaticVars(command),
			varRaw: new Map(),
			env: new Map([...(opts.initialEnv ?? [])].map(([name, value]) => [name.toLowerCase(), { name, value }])),
			envTouched: opts.envTouched === true,
			root: command,
			budget: { work: 0, expanded: 0, spelled: 0 },
			userCommands: PS_USER_COMMAND_HINT.test(command),
			varsUnreliable: false,
			drives: new Map(),
			upstream: [],
			upstreamUnknown: false,
			depth: 0,
			stopped: false,
			hooks,
			env0: opts.env ?? process.env,
			unsetHome,
			script: opts.script === true,
			tellsWrites: opts.workedOutOnly === true,
			lineOnly: opts.lineOnly === true,
			piped: undefined,
			loops: new Map(),
			workOut: later && opts.script === true,
			later,
			home: opts.home ?? homedir(),
			win: platform === "win32",
			pathApi,
		});
		let ctx = start(null, false);
		// More readings of the same script, each on top of the one before. HOME or USERPROFILE without a value here is empty in the script, or
		// has one where the script runs. A group or a path a cmdlet gives may be worked out.
		const runsScript = opts.script === true || (opts.lineOnly !== true && /pwsh|powershell/i.test(command));
		const homeUnset = runsScript && (command.match(/\benv:(?:home|userprofile)\b/gi) ?? []).some((name) => lookupEnv(ctx, name.slice(4)) === null);
		const readings = homeUnset ? [ctx.home, ""] : runsScript && WORKED_OUT_RE.test(command) ? [null] : [];
		if (opts.workedOutOnly !== true || readings.length === 0) scanList(command, ctx);
		for (const unsetHome of readings) if (!ctx.stopped) scanList(command, (ctx = start(unsetHome, true)));
	} catch {
		// A reader failure (a stack overflow, the work limit) must not break the caller's own bash scan, and must not
		// read as "nothing found": the text is judged by its spelled paths, like code the reader cannot follow.
		try {
			hooks.opaque(command, command, startDirs, true, true, false, false, true);
		} catch {
			// The caller's hook failed too: nothing more can be done here.
		}
	}
}

function scanList(src: string, ctx: PsCtx): void {
	if (ctx.depth > MAX_PS_DEPTH) {
		if (ctx.hooks.opaque(src, expandRaw(ctx, src), ctx.dirs, WRITEISH_METHOD_RE.test(src), true, false, false, true)) ctx.stopped = true;
		return;
	}
	let i = 0;
	while (i < src.length && !ctx.stopped) {
		const elements: PsElement[] = [];
		let stop = "|";
		while (stop === "|" && !ctx.stopped) {
			const r = readElement(src, i, ctx.script);
			elements.push(r.el);
			stop = r.stop;
			i = r.end + (r.stop === "" ? 0 : r.stop.length);
		}
		if (ctx.stopped) return;
		scanPipeline(elements, ctx);
		if (stop === "" && i >= src.length) break;
	}
}

function scanNested(texts: string[], ctx: PsCtx): void {
	for (const t of texts) {
		if (ctx.stopped) return;
		ctx.depth++;
		try {
			scanList(t, ctx);
		} finally {
			ctx.depth--;
		}
	}
}

interface PipeInfo {
	/** Static words that may name paths fed down the pipeline, with the location they were read in. */
	words: Array<{ text: string; dirs: string[] }>;
	/**
	 * Set when something upstream carries objects the reader cannot name: a variable it cannot read, a group, a computed
	 * path, a command it does not know. It never clears: a filter cmdlet passes the objects on, so a write further down
	 * the pipeline still acts on them even when the filter's own arguments look like paths.
	 */
	unknown: boolean;
}

function scanPipeline(elements: PsElement[], ctx: PsCtx): void {
	const upstream: PipeInfo = { words: [], unknown: false };
	for (const [idx, el] of elements.entries()) {
		if (ctx.stopped) return;
		const saved = ctx.upstream;
		const savedUnknown = ctx.upstreamUnknown;
		// The block of an `if` in a ForEach-Object block still sees the `$_` around it. A judge of what is written follows that. For the others
		// the object of such a block is not known: a listing with a filter (`Get-ChildItem ~ -Filter *.dmp`) reads as its folder.
		if (idx > 0 || !ctx.tellsWrites) {
			ctx.upstream = upstream.words;
			ctx.upstreamUnknown = upstream.unknown;
		}
		const savedLoops = ctx.loops;
		const loop = ctx.script && ctx.tellsWrites ? loopOf(ctx, el) : undefined;
		if (loop !== undefined) {
			ctx.loops = new Map(savedLoops).set(loop.name, loop.list);
			// `$f = 'x.txt'; foreach ($f in 'a.ts') { ... }`: the loop gives the variable another value.
			ctx.vars.set(loop.name, null);
			ctx.varRaw.delete(loop.name);
		}
		try {
			scanNested(el.nested, ctx);
		} finally {
			ctx.loops = savedLoops;
			ctx.upstream = saved;
			ctx.upstreamUnknown = savedUnknown;
		}
		if (ctx.stopped) return;
		ctx.piped = ctx.script && idx > 0 ? pipedBy(ctx, elements[idx - 1]) : undefined;
		scanElement(el, idx, upstream, ctx, idx + 1 < elements.length);
	}
}

/** `'git push' | bash`, `Get-Content x.sh | bash`: what the shell reads. */
function pipedBy(ctx: PsCtx, el: PsElement): { text: string | null; bash: string } {
	const [head, first] = el.toks;
	const word = head?.k === "arg" ? head.arg.words[0] : undefined;
	const text = word === undefined ? null : wordText(ctx, word);
	const expression = word !== undefined && (word.quotedStart || word.parts[0]?.t !== "lit");
	if (expression && text !== null && el.toks.length === 1) return { text, bash: `echo ${bashQuote(text)}` };
	const given = !expression && first?.k === "arg" && el.toks.length === 2 && first.arg.words.length === 1 ? wordText(ctx, first.arg.words[0]) : null;
	const name = cmdletName(text?.toLowerCase() ?? "");
	if (given !== null && /^(?:echo|write|write-output)$/.test(name)) return { text: given, bash: `echo ${bashQuote(given)}` };
	const file = name === "get-content" ? given : null;
	return { text: null, bash: `cat ${file === null ? LIST_IN_BASH : quoteInBash(file)}` };
}
/** Shells that run what they are given on stdin. */
const STDIN_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
/** Programs that run the source they are given on stdin. */
const STDIN_PROGRAMS = new Set(["python", "python3", "node", "ruby", "perl", "deno", "bun", "php"]);

/** The pipeline object (`$_`) and a list that is not known, as bash variables. */
const ITEM_IN_BASH = "ps_item";
const LIST_IN_BASH = '"$ps_list"';
/** Inside double quotes: what a statement gives that is not worked out (`$(Get-Date)`, `[Guid]::NewGuid()`), read as `$(date +%s)` is, and a value that is not known. */
const RUN_IN_BASH = "$(ps_value)";
const UNKNOWN_IN_BASH = "$XIEGENT_PS_UNRESOLVED";
/** Most words that are spelled out for one path: `$a += $a + $a` names itself again in each of them. */
const MAX_SPELLED = 200;
/** Most words of a list that are handed over. */
const MAX_LIST_WORDS = 50;

/** A text as it stands inside double quotes. */
const inQuotes = (text: string): string => text.replace(/[\\"$`]/g, (c) => (c === "\\" ? "/" : `\\${c}`));
const quoteInBash = (text: string): string => `"${inQuotes(text)}"`;
/** Two texts inside double quotes, one behind the other: `$n` and `x` are `${n}x`. */
const glue = (a: string, b: string): string => (/^\w/.test(b) ? a.replace(/(?<!\\)\$(\w+)$/, "${$1}") : a) + b;

/**
 * The bash command that writes the file a word names: `: > "out/$n.txt"`, in the loops its variables come from. The bash judges give
 * a loop, a temp folder and a path that is only partly known the answer they give a bash script.
 */
function writeInBash(ctx: PsCtx, word: PsWord, making = ": >"): string {
	const used = new Set<string>();
	ctx.budget.spelled = 0;
	return inLoops(ctx, `${making} "${wordInBash(ctx, word, used, 0)}"`, used);
}

/** A bash line in the loops that the variables in it come from. */
function inLoops(ctx: PsCtx, bash: string, used: ReadonlySet<string>): string {
	let line = bash;
	for (const name of used) {
		if (!new RegExp(`\\$\\{?${name}\\b`).test(line)) continue;
		const items = ctx.upstreamUnknown || ctx.upstream.length === 0 ? LIST_IN_BASH : [...new Set(ctx.upstream.map((u) => quoteInBash(u.text)))].slice(0, MAX_LIST_WORDS).join(" ");
		line = `for ${name} in ${name === ITEM_IN_BASH ? items : ctx.loops.get(name)}; do ${line}; done`;
	}
	return line;
}

/** The extension that `-replace '\\.ts$', '.log'`, `.Replace('.ts', '.log')` and ChangeExtension give a path. */
function newExtension(text: string): string | undefined {
	const given = /replace\b|changeextension/i.test(text) ? /,\s*["'](\.[\w.-]+)["']\s*\)*$/.exec(text)?.[1] : undefined;
	return given?.slice(given.lastIndexOf("."));
}

/** A word as the text of a bash word in double quotes. `used` collects the loop variables in it. */
function wordInBash(ctx: PsCtx, w: PsWord, used: Set<string>, depth: number): string {
	if (w.block || w.splat || depth > 8 || ++ctx.budget.spelled > MAX_SPELLED) return UNKNOWN_IN_BASH;
	let out = "";
	for (let i = 0; i < w.parts.length; i++) {
		const p = w.parts[i];
		if (p.t === "lit") {
			out = glue(out, inQuotes(i === 0 && ctx.home !== "" ? p.s.replace(/^~(?=[\\/]|$)/, () => ctx.home) : p.s));
			continue;
		}
		let value = p.t === "var" ? variableInBash(ctx, p.name, used, depth) : p.src === undefined ? UNKNOWN_IN_BASH : groupInBash(ctx, p.src, used, depth + 1);
		let member = p.t === "dyn" ? (p.member ?? "") : "";
		const next = w.parts[i + 1];
		// `$f.FullName`: in an unquoted word the text behind the variable is a member.
		if (p.t === "var" && i === 0 && !w.quotedStart && next?.t === "lit" && /^\.[a-z]/i.test(next.s)) {
			member = next.s;
			i++;
		}
		const extension = newExtension(member);
		if (extension !== undefined) value = RUN_IN_BASH + extension;
		// An unquoted `$f.FullName.Replace('a', 'b')` ends in front of its brackets here: what it gives is not known.
		else if (/\.replace$/i.test(member)) value = UNKNOWN_IN_BASH;
		else if (/^\.basename$/i.test(member)) value = `$(basename "${value}" .x)`;
		else if (/^\.name$/i.test(member)) value = `$(basename "${value}")`;
		// (`(...).FullName.Replace('a', 'b')` still says where the file is from.)
		else if (member !== "" && !/^\.(?:fullname|path|providerpath|pspath)(?:$|\.replace)/i.test(member)) value = RUN_IN_BASH;
		out = glue(out, value);
	}
	return out;
}

function variableInBash(ctx: PsCtx, rawName: string, used: Set<string>, depth: number): string {
	const name = rawName.toLowerCase().replace(/^(?:global|script|local|private|using):/, "");
	if (name === "_" || name === "psitem") {
		used.add(ITEM_IN_BASH);
		return `$${ITEM_IN_BASH}`;
	}
	if (ctx.loops.has(name)) {
		used.add(name);
		return `$${name}`;
	}
	const value = varValue(ctx, rawName);
	if (value !== null) return inQuotes(value);
	const env = /^env:(\w+)$/i.exec(rawName);
	if (env !== null) return `$${env[1]}`;
	const source = ctx.varRaw.get(name);
	const given = source === undefined ? RUN_IN_BASH : groupInBash(ctx, source, used, depth + 1);
	// `$id = [Guid]::NewGuid()`: a variable that is not known, as `id=$(uuidgen)` is.
	if (given !== RUN_IN_BASH) return given;
	return /^\w+$/.test(name) ? `$${name}` : UNKNOWN_IN_BASH;
}

/** The arguments of a .NET call: `[IO.Path]::GetTempPath(), 'x.mjs'`. */
function commaParts(text: string): string[] {
	const parts: string[] = [];
	let from = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (isSq(c)) i = Math.max(i, skipSingle(text, i).end - 1);
		else if (isDq(c)) i = Math.max(i, skipDouble(text, i).end - 1);
		else if (c === "(" || c === "[" || c === "{") i = Math.max(i, findClose(text, i));
		else if (c === ",") {
			parts.push(text.slice(from, i));
			from = i + 1;
		}
	}
	return [...parts, text.slice(from)];
}

/** What a statement gives, as the text of a bash word in double quotes: `Join-Path a $n`, `$f.BaseName + '.txt'`, `[IO.Path]::GetTempPath()`. */
function groupInBash(ctx: PsCtx, src: string, used: Set<string>, depth: number): string {
	const text = src.trim();
	if (depth > 8 || text.length > MAX_GROUP_TEXT) return RUN_IN_BASH;
	const inPath = /^\[(?:system\.)?io\.path\]::(gettemppath|gettempfilename|changeextension)\(/i.exec(text)?.[1].toLowerCase();
	if (inPath === "gettemppath") return "$TMPDIR/";
	if (inPath === "gettempfilename" || /^new-temporaryfile\b/i.test(text)) return "$TMPDIR/ps_temp";
	const combined = /^\[(?:system\.)?io\.path\]::(?:combine|join)\(([\s\S]*)\)$/i.exec(text)?.[1];
	if (combined !== undefined) return commaParts(combined).map((part) => groupInBash(ctx, part, used, depth + 1)).join("/");
	// A new extension says what the file is. Another replacement leaves the file where it was, for all that is known.
	const extension = newExtension(text);
	// (Of `$f.FullName` it is a file next to a source.)
	if (extension !== undefined) return (/\$\w+\.fullname\b/i.test(text) ? UNKNOWN_IN_BASH : RUN_IN_BASH) + extension;
	const replaces = inPath === "changeextension" || /replace\b/i.test(text);
	const { el, end } = readElement(text, 0, true);
	const args = el.toks.map((t) => (t.k === "arg" ? t.arg.words : []));
	if (end < text.length || args.length === 0 || args.some((words) => words.length === 0)) return RUN_IN_BASH;
	const word = (w: PsWord): string => wordInBash(ctx, w, used, depth + 1);
	const first = args[0][0];
	if (first.quotedStart || first.parts[0]?.t !== "lit") {
		// Another replacement (`$f.FullName.Replace('a', 'b')`) leaves the file where it was, for all that is known.
		const source = replaces ? { ...first, parts: first.parts.map((p) => (p.t === "lit" ? { ...p, s: p.s.replace(/\.replace$/i, "") } : p)).filter((p) => p.t !== "lit" || p.s !== "") } : first;
		if (args.length === 1 || replaces) return args[0].length === 1 ? word(source) : RUN_IN_BASH;
		// `$a + '.txt'`
		return args.every((words, i) => words.length === 1 && (i % 2 === 0 || words[0].raw === "+")) ? args.filter((_words, i) => i % 2 === 0).map(([w]) => word(w)).reduce(glue) : RUN_IN_BASH;
	}
	const name = wordText(ctx, first)?.toLowerCase() ?? "";
	const pieces = args.every((words) => words.length === 1) ? pathPieces(args.map(([w]) => w)) : undefined;
	if (name === "get-location" || name === "gl" || name === "pwd") return "$PWD";
	if (pieces === undefined || pieces.length === 0) return RUN_IN_BASH;
	if (name === "join-path") return pieces.map(word).join("/");
	if (SAME_PATH_CMDLETS.has(name)) return word(pieces[0]);
	if (name === "split-path") return `$(${/\s-leaf\b/i.test(text) ? "basename" : "dirname"} "${word(pieces[0])}")`;
	return RUN_IN_BASH;
}

/** The variable and the list of a `foreach ($f in Get-ChildItem src/*.ts) { ... }`. */
function loopOf(ctx: PsCtx, el: PsElement): { name: string; list: string } | undefined {
	const [head, list] = el.toks;
	if (head?.k !== "arg" || list?.k !== "arg" || head.arg.raw.toLowerCase() !== "foreach") return undefined;
	const group = list.arg.words[0].parts[0];
	const m = group?.t === "dyn" && group.src !== undefined ? /^\s*\$(\w+)\s+in\s+/i.exec(group.src) : null;
	return m === null || group?.t !== "dyn" ? undefined : { name: m[1].toLowerCase(), list: listInBash(ctx, group.src?.slice(m[0].length) ?? "", 0) };
}

/** The items of a list as bash words: the texts of `'a', 'b'`, the paths and patterns `Get-ChildItem` is given. What a program or another cmdlet gives is not known. */
function listInBash(ctx: PsCtx, src: string, depth: number): string {
	const first = readElement(src, 0, true).el.toks;
	if (depth > 4 || first[0]?.k !== "arg") return LIST_IN_BASH;
	const [head] = first[0].arg.words;
	const command = head.quotedStart || head.parts[0]?.t !== "lit" || /^\d/.test(head.raw) ? undefined : cmdletName(wordText(ctx, head)?.toLowerCase() ?? "");
	let words = first[0].arg.words;
	if (command !== undefined) {
		if (!PATH_SOURCE_CMDLETS.has(command)) return LIST_IN_BASH;
		words = first.slice(1).flatMap((t) => (t.k === "arg" ? t.arg.words.filter((w) => paramOf(w) === undefined) : []));
	} else if (words.length === 1 && head.parts.length === 1) {
		const [p] = head.parts;
		const source = p.t === "dyn" ? p.src : p.t === "var" && varValue(ctx, p.name) === null ? ctx.varRaw.get(p.name.toLowerCase()) : undefined;
		if (source !== undefined) return listInBash(ctx, source, depth + 1);
	}
	return words.length === 0 ? LIST_IN_BASH : words.slice(0, MAX_LIST_WORDS).map((w) => `"${wordInBash(ctx, w, new Set(), depth + 1)}"`).join(" ");
}

function report(ctx: PsCtx, text: string | null, dirs: string[] = ctx.dirs, deleting = false, word?: PsWord, making?: string): void {
	if (ctx.stopped) return;
	const inBash = (w: PsWord | undefined): string | undefined => (w === undefined || !ctx.script || !ctx.tellsWrites ? undefined : writeInBash(ctx, w, making));
	if (text === null) {
		// A write target the reader cannot resolve (`(Join-Path ...)`, `$(...)`, `@(...)`, a computed variable):
		// a live path spelled anywhere in the text still counts; a target with no path in sight stays the documented fail-open.
		if (ctx.hooks.opaque(ctx.root, expandRaw(ctx, ctx.root), ctx.dirs, true, true, true, true, false, inBash(word))) ctx.stopped = true;
		return;
	}
	const fs = fsPathText(ctx, text);
	if (fs === null) return;
	if (/^nul$/i.test(fs)) return;
	// A plain path says it all. A pipeline object (`"logs/$_.txt"`) is each path that came down the pipeline.
	if (ctx.hooks.target(fs, dirs, deleting, making !== undefined || (word !== undefined && wordText(ctx, word) !== text) ? inBash(word) : undefined)) ctx.stopped = true;
}

/** `NAME=` at the start of an unquoted word: a bash assignment (PowerShell has no such statement). */
const BASH_ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=/;
/** `NAME+=` at the start of an unquoted word: bash append assignment. */
const BASH_APPEND_RE = /^([A-Za-z_][A-Za-z0-9_]*)\+=/;
/** Bash builtins that set variables from `NAME=value` words (`export E=<dir>`, `local O=<dir>`); PowerShell has no command of these names. */
const BASH_DECLARE_WORDS = new Set(["export", "declare", "typeset", "readonly", "local"]);
/** Bash keywords that begin a command/assignment position in a compound command. */
const BASH_START_KEYWORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!"]);
/** Bash reserved words that are structural syntax rather than variable names when appearing bare. */
const BASH_RESERVED_WORDS = new Set(["if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case", "esac", "select", "function"]);
/** Bash commands whose arguments may bind/mutate variable names even when quoted (`read -r "E"`, `declare -x "E=..."`). */
const BASH_VAR_CMDS = new Set(["read", "declare", "export", "typeset", "readonly", "local", "unset", "mapfile", "readarray"]);
/** Commands that cannot mutate parent shell variables (external binaries plus pure-output `echo`), unless shadowed by a shell function in the same script. */
const BASH_SAFE_EXTERNAL_CMDS = new Set([
	"git", "echo", "tr", "cut", "sort", "uniq", "head", "tail", "cat", "wc",
	"ls", "grep", "rg", "diff", "mkdir", "cp", "stat", "basename", "dirname",
	"realpath", "date", "uname", "nl", "comm", "paste", "rev", "fold", "fmt", "tee",
]);
const BASH_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

type BashRhsPart = { t: "lit"; s: string } | { t: "var"; name: string };

function sameBashRhs(a: BashRhsPart[], b: BashRhsPart[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (x.t !== y.t) return false;
		if (x.t === "lit" && y.t === "lit" && x.s !== y.s) return false;
		if (x.t === "var" && y.t === "var" && x.name !== y.name) return false;
	}
	return true;
}

/**
 * Flow-insensitive static bash variable summary (issue #283):
 * A variable name keeps a static value ONLY when, across the entire command regardless of control flow or nesting:
 * - every assignment to it is a plain `NAME=<value>` in a leading/declare assignment position with the exact same static value
 *   (or a static chain of other such variables);
 * - it never appears in any other form: bare word (`read -r D`, `for D`, `printf -v E`, `readonly E`, `unset E`, `mapfile E`),
 *   `${NAME:=...}` / `${NAME=...}`, `NAME+=...`, `NAME=(...)`, `NAME[...]=...`, option-bearing `declare`/`export`,
 *   background `&`, pipeline `|`, backtick substitution, PowerShell `$NAME = ...`, or another letter case (`E` vs `e`).
 * Everything else is omitted (unknown -> null), falling back to main's whole-line live spelling check.
 */
function collectBashStaticVars(command: string): Map<string, string> {
	// Only plain `NAME=<rhs>` assignments add entries to `candidates`, so a command with no `=` cannot yield any static vars.
	if (!command.includes("=")) return new Map();
	const candidates = new Map<string, BashRhsPart[]>();
	const seenCase = new Map<string, string>();
	const tainted = new Set<string>(["home", "pwd", "null", "true", "false", "_"]);
	const definedFuncs = new Set<string>();
	const safeCmdBareWords = new Map<string, Set<string>>();
	let abortAll = false;
	let work = 0;

	const recordSafeBare = (cmd: string, varKey: string): void => {
		let set = safeCmdBareWords.get(cmd);
		if (set === undefined) {
			set = new Set();
			safeCmdBareWords.set(cmd, set);
		}
		set.add(varKey);
	};

	const recordCase = (rawName: string): string => {
		const key = rawName.toLowerCase();
		const prev = seenCase.get(key);
		if (prev === undefined) seenCase.set(key, rawName);
		else if (prev !== rawName) tainted.add(key);
		return key;
	};

	const findBashClose = (src: string, open: number): number => {
		const openCh = src[open];
		const closeCh = openCh === "(" ? ")" : "}";
		let depth = 0;
		for (let j = open; j < src.length; j++) {
			const c = src[j];
			if (c === "\\" && j + 1 < src.length) {
				j++;
				continue;
			}
			if (c === "$" && src[j + 1] === "'") {
				j += 2;
				while (j < src.length && src[j] !== "'") {
					if (src[j] === "\\" && j + 1 < src.length) j += 2;
					else j++;
				}
				continue;
			}
			if (c === "'") {
				const end = src.indexOf("'", j + 1);
				if (end === -1) return src.length;
				j = end;
				continue;
			}
			if (c === '"') {
				j++;
				while (j < src.length && src[j] !== '"') {
					if (src[j] === "\\" && j + 1 < src.length) j += 2;
					else if (src[j] === "$" && src[j + 1] === "(") j = findBashClose(src, j + 1) + 1;
					else j++;
				}
				continue;
			}
			if (c === openCh) depth++;
			else if (c === closeCh) {
				depth--;
				if (depth === 0) return j;
			}
		}
		return src.length;
	};

	const scanExpansions = (text: string, depth: number): void => {
		for (let j = 0; j < text.length && !abortAll; j++) {
			const c = text[j];
			if (c === "\\" && j + 1 < text.length) {
				j++;
				continue;
			}
			if (c === "$" && text[j + 1] === "'") {
				j += 2;
				while (j < text.length && text[j] !== "'") {
					if (text[j] === "\\" && j + 1 < text.length) j += 2;
					else j++;
				}
				continue;
			}
			if (c === "$" && text[j + 1] === "(") {
				const close = findBashClose(text, j + 1);
				if (text[j + 2] === "(" && text.slice(j + 1, Math.min(close + 1, text.length)).includes("<<")) {
					abortAll = true;
					return;
				}
				scanCode(text.slice(j + 2, close), depth + 1);
				j = close;
				continue;
			}
			if (c === "$" && text[j + 1] === "{") {
				const close = findBashClose(text, j + 1);
				const inner = text.slice(j + 2, close);
				const m = /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/s.exec(inner);
				if (m !== null) {
					const key = recordCase(m[1]);
					if (/^:?=/.test(m[2])) tainted.add(key);
					if (m[2].includes("$")) scanExpansions(m[2], depth + 1);
				} else if (inner.includes("$")) {
					scanExpansions(inner, depth + 1);
				}
				j = close;
				continue;
			}
			if (c === "$") {
				const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(j + 1));
				if (m !== null) {
					recordCase(m[1]);
					j += m[1].length;
				}
			}
		}
	};

	/** Parses a bash assignment RHS into static literal/var parts, or returns null when dynamic/unparseable. Always scans nested `$(...)` and `${...}`. */
	const parseStaticRhs = (rhs: string, depth: number): BashRhsPart[] | null => {
		if (rhs.includes("`")) return null;
		const parts: BashRhsPart[] = [];
		let lit = "";
		let dyn = false;
		const flush = (): void => {
			if (lit !== "") parts.push({ t: "lit", s: lit });
			lit = "";
		};
		const readDollar = (j: number, inDq: boolean): number => {
			const nx = rhs[j + 1];
			if (nx === "(") {
				dyn = true;
				const close = findBashClose(rhs, j + 1);
				if (rhs[j + 2] === "(" && rhs.slice(j + 1, Math.min(close + 1, rhs.length)).includes("<<")) {
					abortAll = true;
					return rhs.length;
				}
				scanCode(rhs.slice(j + 2, close), depth + 1);
				return Math.min(close + 1, rhs.length);
			}
			if (nx === "{") {
				const close = findBashClose(rhs, j + 1);
				const inner = rhs.slice(j + 2, close);
				if (BASH_IDENT_RE.test(inner)) {
					flush();
					recordCase(inner);
					parts.push({ t: "var", name: inner });
				} else {
					dyn = true;
					scanExpansions(rhs.slice(j, Math.min(close + 1, rhs.length)), depth + 1);
				}
				return Math.min(close + 1, rhs.length);
			}
			if (!inDq && nx === "'") {
				dyn = true;
				let k = j + 2;
				while (k < rhs.length && rhs[k] !== "'") {
					if (rhs[k] === "\\" && k + 1 < rhs.length) k += 2;
					else k++;
				}
				return k < rhs.length ? k + 1 : rhs.length;
			}
			if (!inDq && nx === '"') {
				dyn = true;
				let k = j + 2;
				while (k < rhs.length && rhs[k] !== '"') {
					if (rhs[k] === "\\" && k + 1 < rhs.length) k += 2;
					else if (rhs[k] === "$" && (rhs[k + 1] === "(" || rhs[k + 1] === "{")) k = findBashClose(rhs, k + 1) + 1;
					else k++;
				}
				scanExpansions(rhs.slice(j + 2, k), depth + 1);
				return k < rhs.length ? k + 1 : rhs.length;
			}
			if (nx !== undefined && (/[0-9*@#?$\-![]/.test(nx) || (inDq && (nx === "'" || nx === '"')))) {
				dyn = true;
				return inDq && nx === '"' ? j + 1 : j + 2;
			}
			const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(rhs.slice(j + 1));
			if (m !== null) {
				flush();
				recordCase(m[1]);
				parts.push({ t: "var", name: m[1] });
				return j + 1 + m[1].length;
			}
			lit += "$";
			return j + 1;
		};
		for (let j = 0; j < rhs.length && !abortAll; ) {
			const c = rhs[j];
			if (c === "'") {
				const end = rhs.indexOf("'", j + 1);
				if (end === -1) return null;
				lit += rhs.slice(j + 1, end);
				j = end + 1;
			} else if (c === '"') {
				j++;
				while (j < rhs.length && rhs[j] !== '"') {
					const ch = rhs[j];
					if (ch === "\\" && j + 1 < rhs.length) {
						const nx = rhs[j + 1];
						if (nx === '"' || nx === "\\" || nx === "$" || nx === "`" || nx === "\n") {
							if (nx !== "\n") lit += nx;
							j += 2;
						} else {
							lit += ch;
							j++;
						}
					} else if (ch === "$") {
						j = readDollar(j, true);
					} else {
						lit += ch;
						j++;
					}
				}
				if (j >= rhs.length) return null;
				j++;
			} else if (c === "\\" && j + 1 < rhs.length) {
				if (rhs[j + 1] !== "\n") lit += rhs[j + 1];
				j += 2;
			} else if (c === "$") {
				j = readDollar(j, false);
			} else {
				lit += c;
				j++;
			}
		}
		if (dyn) return null;
		flush();
		return parts;
	};

	const scanCode = (src: string, depth: number): void => {
		if (abortAll) return;
		if (depth > MAX_PS_DEPTH) {
			abortAll = true;
			return;
		}
		work += src.length + 1;
		if (work > MAX_PS_WORK) {
			abortAll = true;
			return;
		}
		let beforeCmd = true;
		let allowAssign = true;
		let inDeclare = false;
		let afterRedir = false;
		let stmtCmd: string | undefined;
		let printfVNext = false;
		let stmtKeys: string[] = [];
		const pendingHeredocs: Array<{ delim: string; quoted: boolean; stripTab: boolean }> = [];
		let i = 0;

		const resetStmt = (nextAllowAssign: boolean): void => {
			beforeCmd = true;
			allowAssign = nextAllowAssign;
			inDeclare = false;
			afterRedir = false;
			stmtCmd = undefined;
			printfVNext = false;
			stmtKeys = [];
		};

		while (i < src.length && !abortAll) {
			const c = src[i];
			if (c === " " || c === "\t") {
				i++;
				continue;
			}
			// Bash line continuation `\<newline>`: stays inside the same statement.
			if (c === "\\" && (src[i + 1] === "\n" || (src[i + 1] === "\r" && src[i + 2] === "\n"))) {
				i += src[i + 1] === "\r" ? 3 : 2;
				continue;
			}
			if (c === "\r" || c === "\n") {
				i += c === "\r" && src[i + 1] === "\n" ? 2 : 1;
				while (pendingHeredocs.length > 0 && i <= src.length) {
					const h = pendingHeredocs.shift()!;
					const bodyStart = i;
					while (i < src.length) {
						const nl = src.indexOf("\n", i);
						const lineEnd = nl === -1 ? src.length : nl;
						let line = src.slice(i, lineEnd).replace(/\r$/, "");
						if (h.stripTab) line = line.replace(/^\t+/, "");
						i = nl === -1 ? src.length : nl + 1;
						if (line === h.delim) {
							if (!h.quoted) scanExpansions(src.slice(bodyStart, lineEnd - line.length), depth + 1);
							break;
						}
					}
				}
				resetStmt(true);
				continue;
			}
			if (c === "#") {
				while (i < src.length && src[i] !== "\n") i++;
				continue;
			}
			if (c === ";") {
				i++;
				resetStmt(true);
				continue;
			}
			if (c === "|") {
				if (src[i + 1] === "|") {
					i += 2;
					resetStmt(true);
				} else {
					i++;
					resetStmt(false);
				}
				continue;
			}
			if (c === "&") {
				if (src[i + 1] === "&") {
					i += 2;
					resetStmt(true);
				} else if (src[i + 1] === ">") {
					i += src[i + 2] === ">" ? 3 : 2;
					afterRedir = true;
				} else {
					// Background `&`: any assignment on this statement runs in a subshell and must not be trusted in the parent.
					for (const k of stmtKeys) tainted.add(k);
					i++;
					resetStmt(true);
				}
				continue;
			}
			if (c === "(" && src[i + 1] === "(") {
				// Arithmetic `(( ... << ... ))` uses `<<` as bit-shift, not heredoc; fail closed to main's check.
				const close = findBashClose(src, i);
				if (src.slice(i, Math.min(close + 1, src.length)).includes("<<")) {
					abortAll = true;
					return;
				}
				i += 2;
				resetStmt(true);
				continue;
			}
			if (c === "(" || c === ")" || c === "{" || c === "}") {
				i++;
				resetStmt(true);
				continue;
			}
			// Redirection operators (`<<`, `<<-`, `<<<`, `>>`, `>`, `<`, `2>&1`, `2>`).
			const redirM = /^(?:[0-9]+)?(<<<|<<-|<<|>>?&[0-9-]|>>?|<>|<)/.exec(src.slice(i, i + 8));
			if (redirM !== null) {
				const op = redirM[1];
				i += redirM[0].length;
				if (op === "<<" || op === "<<-") {
					while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
					let delim = "";
					let quoted = false;
					while (i < src.length && !/[\s;|&<>()]/.test(src[i])) {
						if (src[i] === "'" || src[i] === '"') {
							quoted = true;
							const q = src[i++];
							while (i < src.length && src[i] !== q) delim += src[i++];
							if (i < src.length) i++;
						} else if (src[i] === "\\" && i + 1 < src.length) {
							quoted = true;
							delim += src[i + 1];
							i += 2;
						} else {
							delim += src[i++];
						}
					}
					if (delim !== "") pendingHeredocs.push({ delim, quoted, stripTab: op === "<<-" });
				} else if (!op.includes("&")) {
					afterRedir = true;
				}
				continue;
			}
			// Read one shell word.
			const wStart = i;
			const quotedStart = c === "'" || c === '"';
			let arrayAssignName: string | undefined;
			while (i < src.length) {
				const ch = src[i];
				if (/[\s;|&<>(){}]/.test(ch)) {
					if (ch === "(" && !quotedStart) {
						const prefix = src.slice(wStart, i);
						const arrM = /^([A-Za-z_][A-Za-z0-9_]*)\+?=$/.exec(prefix);
						if (arrM !== null) arrayAssignName = arrM[1];
					}
					break;
				}
				if (ch === "'" || ch === '"') {
					const q = ch;
					i++;
					while (i < src.length && src[i] !== q) {
						if (q === '"' && src[i] === "\\" && i + 1 < src.length) i += 2;
						else if (q === '"' && src[i] === "$" && src[i + 1] === "(") i = findBashClose(src, i + 1) + 1;
						else if (q === '"' && src[i] === "$" && src[i + 1] === "{") i = findBashClose(src, i + 1) + 1;
						else i++;
					}
					if (i < src.length) i++;
					continue;
				}
				if (ch === "\\" && i + 1 < src.length) {
					i += 2;
					continue;
				}
				if (ch === "$" && src[i + 1] === "'") {
					i += 2;
					while (i < src.length && src[i] !== "'") {
						if (src[i] === "\\" && i + 1 < src.length) i += 2;
						else i++;
					}
					if (i < src.length) i++;
					continue;
				}
				if (ch === "$" && (src[i + 1] === "(" || src[i + 1] === "{")) {
					i = findBashClose(src, i + 1) + 1;
					continue;
				}
				i++;
			}
			const rawWord = src.slice(wStart, i);
			if (rawWord === "") {
				i++;
				continue;
			}
			// Array assignment `NAME=(...)` / `NAME+=(...)`: taint `NAME`, leave `(...)` for next iteration to scan.
			if (arrayAssignName !== undefined) {
				tainted.add(arrayAssignName.toLowerCase());
				beforeCmd = false;
				allowAssign = false;
				inDeclare = false;
				afterRedir = false;
				continue;
			}
			// PowerShell `$NAME = ...` / `$NAME=...`: taint `NAME` so bash static vars never interfere with PowerShell variables.
			const psVarM = /^\$(?:(?:global|script|local|private|using):)?([A-Za-z_][A-Za-z0-9_]*)(?:([+\-*/%]?=(?!=))|$)/i.exec(rawWord);
			if (psVarM !== null) {
				let isPsAssign = psVarM[2] !== undefined;
				if (!isPsAssign) {
					let k = i;
					while (k < src.length && (src[k] === " " || src[k] === "\t")) k++;
					if (/^[+\-*/%]?=(?!=)/.test(src.slice(k, k + 3))) isPsAssign = true;
				}
				if (isPsAssign) {
					tainted.add(psVarM[1].toLowerCase());
					beforeCmd = false;
					allowAssign = false;
					inDeclare = false;
					afterRedir = false;
					continue;
				}
			}
			// Redirection target (`> $E/y`, `<<< <live>`): scan expansions only, never treat as assignment or bare var target.
			if (afterRedir) {
				afterRedir = false;
				if (!quotedStart || rawWord[0] === '"') scanExpansions(rawWord, depth + 1);
				continue;
			}
			// Append `NAME+=...` or indexed `NAME[...]=...`: always taint `NAME` and scan RHS expansions.
			const mutM = !quotedStart ? /^([A-Za-z_][A-Za-z0-9_]*)(?:\+=|\[[^\]]*\]\+?=?)(.*)$/s.exec(rawWord) : null;
			if (mutM !== null) {
				tainted.add(mutM[1].toLowerCase());
				scanExpansions(mutM[2], depth + 1);
				beforeCmd = false;
				allowAssign = false;
				inDeclare = false;
				continue;
			}
			// Plain `NAME=<rhs>` assignment word.
			const assignM = !quotedStart ? /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(rawWord) : null;
			if (assignM !== null) {
				const key = recordCase(assignM[1]);
				const rhs = assignM[2];
				const parts = parseStaticRhs(rhs, depth);
				if (!beforeCmd || !allowAssign || parts === null) {
					tainted.add(key);
				} else {
					stmtKeys.push(key);
					const prev = candidates.get(key);
					if (prev === undefined) candidates.set(key, parts);
					else if (!sameBashRhs(prev, parts)) tainted.add(key);
				}
				continue;
			}
			// Detect `name()` / `name ()` shell function definitions so shadowed external command names are treated as unknown.
			if (!quotedStart && BASH_IDENT_RE.test(rawWord)) {
				let k = i;
				while (k < src.length && (src[k] === " " || src[k] === "\t")) k++;
				if (src[k] === "(") {
					let k2 = k + 1;
					while (k2 < src.length && (src[k2] === " " || src[k2] === "\t")) k2++;
					if (src[k2] === ")") definedFuncs.add(rawWord);
				}
			}
			// Scan any expansions inside this word (skipping single-quoted strings).
			if (!quotedStart || rawWord[0] === '"') scanExpansions(rawWord, depth + 1);
			if (beforeCmd && !inDeclare) {
				if (!quotedStart && BASH_START_KEYWORDS.has(rawWord)) continue;
				if (!quotedStart && BASH_DECLARE_WORDS.has(rawWord)) {
					inDeclare = true;
					stmtCmd = rawWord;
					continue;
				}
				beforeCmd = false;
				allowAssign = false;
				const cmdWord = quotedStart ? rawWord.replace(/^(['"])(.*)\1$/s, "$2") : rawWord;
				if (cmdWord === "eval" || cmdWord === "source" || cmdWord === "." || cmdWord === "alias" || cmdWord === "enable") {
					abortAll = true;
					return;
				}
				if (!quotedStart) {
					stmtCmd = rawWord;
					if (BASH_IDENT_RE.test(rawWord) && !BASH_RESERVED_WORDS.has(rawWord)) {
						if (BASH_SAFE_EXTERNAL_CMDS.has(rawWord)) recordSafeBare(rawWord, rawWord.toLowerCase());
						else tainted.add(rawWord.toLowerCase());
					}
				} else if (BASH_VAR_CMDS.has(cmdWord) || cmdWord === "printf" || cmdWord === "function") {
					stmtCmd = cmdWord;
				}
				continue;
			}
			if (inDeclare) {
				// Bare name after `export`/`readonly` only sets an attribute without changing the value;
				// bare name after `declare`/`typeset`/`local` may shadow or create an empty local: taint it.
				if (!quotedStart && BASH_IDENT_RE.test(rawWord)) {
					if (stmtCmd === "export" || stmtCmd === "readonly") recordCase(rawWord);
					else tainted.add(rawWord.toLowerCase());
				} else if (!quotedStart && rawWord.startsWith("-")) {
					if ((stmtCmd === "declare" || stmtCmd === "local" || stmtCmd === "typeset") && /^-[A-Za-z]*n/.test(rawWord)) {
						abortAll = true;
						return;
					}
					beforeCmd = false;
					allowAssign = false;
					inDeclare = false;
				} else {
					abortAll = true;
					return;
				}
				continue;
			}
			if (stmtCmd === "function") {
				if (!quotedStart && BASH_IDENT_RE.test(rawWord)) definedFuncs.add(rawWord);
				else {
					abortAll = true;
					return;
				}
				stmtCmd = undefined;
				continue;
			}
			// Variable-binding command arguments (including quoted/dynamic names like `read -r "E"`, `declare -x "E=..."`, `printf -v "$V"`).
			if (stmtCmd === "printf" && !quotedStart && (rawWord === "-v" || (rawWord.startsWith("-v") && rawWord.length > 2))) {
				if (rawWord === "-v") printfVNext = true;
				else {
					const restV = rawWord.slice(2);
					const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[|$)/.exec(restV);
					if (m !== null) tainted.add(m[1].toLowerCase());
					else {
						abortAll = true;
						return;
					}
				}
				continue;
			}
			if (printfVNext || (stmtCmd !== undefined && BASH_VAR_CMDS.has(stmtCmd))) {
				const isPrintfV = printfVNext;
				printfVNext = false;
				if (!isPrintfV && !quotedStart && rawWord.startsWith("-")) continue;
				const stripped = rawWord.replace(/^(['"])(.*)\1$/s, "$2");
				const leadName = /^([A-Za-z_][A-Za-z0-9_]*)(?:\+?=|\[|$)/.exec(stripped);
				if (leadName !== null) tainted.add(leadName[1].toLowerCase());
				else if (rawWord.includes("$") || isPrintfV) {
					abortAll = true;
					return;
				}
				continue;
			}
			// Non-assignment position: bare identifier words taint that variable name, except arguments of known
			// external commands (and pure-output `echo`) that cannot mutate parent shell variables unless shadowed by a function.
			if (!quotedStart && BASH_IDENT_RE.test(rawWord) && !BASH_RESERVED_WORDS.has(rawWord)) {
				const key = rawWord.toLowerCase();
				if (stmtCmd !== undefined && BASH_SAFE_EXTERNAL_CMDS.has(stmtCmd)) recordSafeBare(stmtCmd, key);
				else tainted.add(key);
			}
		}
	};

	scanCode(command, 0);
	if (abortAll) return new Map();

	for (const fn of definedFuncs) {
		const words = safeCmdBareWords.get(fn);
		if (words !== undefined) {
			for (const key of words) tainted.add(key);
		}
	}

	const resolved = new Map<string, string>();
	for (let pass = 0; pass < 8; pass++) {
		let changed = false;
		for (const [key, parts] of candidates) {
			if (tainted.has(key) || resolved.has(key)) continue;
			let s = "";
			let ok = true;
			for (const p of parts) {
				if (p.t === "lit") s += p.s;
				else {
					const refKey = p.name.toLowerCase();
					if (tainted.has(refKey) || !resolved.has(refKey)) {
						ok = false;
						break;
					}
					s += resolved.get(refKey)!;
				}
			}
			if (ok) {
				resolved.set(key, s);
				changed = true;
			}
		}
		if (!changed) break;
	}
	return resolved;
}

/**
 * When a statement contains a bash assignment word whose raw text holds a backtick (`E=\`pwd\``, `E="\`git ...\`"`),
 * the PowerShell tokenizer treats the backtick as an escape and can swallow the closing quote, semicolon or newline along
 * with a following write (`> "$E/y"`, `cp`, `Remove-Item`). Mark vars unreliable and hand the whole line to the opaque
 * live-spelling check without altering real PowerShell backtick escapes (which never start with `NAME=`).
 */
function handleBacktickBashAssignment(toks: PsTok[], ctx: PsCtx, raw: string): boolean {
	if (!raw.includes("`") || !raw.includes("=")) return false;
	let matched = false;
	for (const t of toks) {
		if (t.k !== "arg" || t.arg.words.length !== 1) continue;
		const w = t.arg.words[0];
		if (w.quotedStart || w.splat || w.block || w.parts[0]?.t !== "lit") continue;
		const m = BASH_ASSIGNMENT_RE.exec(w.parts[0].s) ?? BASH_APPEND_RE.exec(w.parts[0].s);
		if (m !== null && w.raw.includes("`")) {
			matched = true;
			break;
		}
	}
	if (!matched) return false;
	ctx.varsUnreliable = true;
	if (ctx.hooks.opaque(ctx.root, expandRaw(ctx, ctx.root), ctx.dirs, true, true, true, true)) ctx.stopped = true;
	return true;
}

/**
 * True when a statement is purely bash variable assignments (`E=<dir>`, `A=1 B="x y"`, `TXT=$(printf ...)`), optionally
 * after `export`/`declare`/`typeset`/`readonly`/`local` with plain `NAME` words mixed in. Consuming it here keeps
 * PowerShell from misreading `TXT=$(...)` as a computed command name; variable values come from `ctx.bashStaticVars`.
 */
function isBashAssignmentStatement(toks: PsTok[]): boolean {
	const plain = (t: PsTok | undefined): PsWord | undefined => {
		if (t === undefined || t.k !== "arg" || t.arg.words.length !== 1) return undefined;
		const w = t.arg.words[0];
		return w.quotedStart || w.splat || w.block || w.parts[0]?.t !== "lit" ? undefined : w;
	};
	const head = plain(toks[0]);
	const declare = head !== undefined && head.parts.length === 1 && head.parts[0].t === "lit" && BASH_DECLARE_WORDS.has(head.parts[0].s);
	if (declare && toks.length < 2) return false;
	let count = 0;
	for (const t of declare ? toks.slice(1) : toks) {
		const w = plain(t);
		const lead = w?.parts[0];
		if (w === undefined || lead === undefined || lead.t !== "lit") return false;
		if (BASH_ASSIGNMENT_RE.test(lead.s)) {
			count++;
			continue;
		}
		if (declare && w.parts.length === 1 && BASH_IDENT_RE.test(lead.s)) continue;
		return false;
	}
	return count > 0 || declare;
}

const VAR_MUTATE_CMDLETS = new Set(["set-variable", "new-variable", "sv", "nv", "set-item", "remove-variable", "rv", "clear-variable", "clv"]);

/** Reports the files `[IO.File]::WriteAllText(<file>, ...)` writes. The blocks of the element are read on their own. */
function reportFileWrites(el: PsElement, ctx: PsCtx): void {
	let own = el.raw;
	for (const t of el.toks) if (t.k === "arg") for (const w of t.arg.words) if (w.block) own = own.replace(w.raw, () => "{}");
	for (const call of own.matchAll(FILE_WRITE_RE)) {
		const { word } = readWord(own, call.index + call[0].length, []);
		const text = wordText(ctx, word);
		if (text !== null || ctx.tellsWrites) report(ctx, text, ctx.dirs, false, word);
	}
	if (ctx.tellsWrites) for (const call of own.matchAll(FILE_COPY_RE)) {
		const from = call.index + call[0].length;
		const to = commaParts(own.slice(from, findClose(own, from - 1)))[1]?.trim() ?? "";
		if (to === "") continue;
		const { word } = readWord(to, 0, []);
		report(ctx, wordText(ctx, word), ctx.dirs, false, word);
	}
}

/** Scans the statement that starts at `at` in the text of an element (-1: none). Its groups and blocks were scanned with the element. */
function scanRest(el: PsElement, at: number, idx: number, upstream: PipeInfo, ctx: PsCtx, hasDownstream: boolean): void {
	if (at < 0 || el.raw.slice(at).trim() === "") return;
	scanElement({ ...readElement(el.raw.slice(at), 0, true).el, nested: [] }, idx, upstream, ctx, hasDownstream);
}

function scanElement(el: PsElement, idx: number, upstream: PipeInfo, ctx: PsCtx, hasDownstream = true): void {
	ctx.budget.work += el.raw.length + 1;
	if (ctx.budget.work > MAX_PS_WORK) throw new Error("PowerShell reader work limit");
	// Output redirections write wherever the element is a command or an expression.
	let hasRedir = false;
	for (const t of el.toks) {
		if (t.k === "redir") {
			hasRedir = true;
			if (t.target !== undefined) {
				for (const w of t.target.words) report(ctx, wordText(ctx, w), ctx.dirs, false, w);
			}
		}
	}
	if (ctx.stopped) return;
	const toks = hasRedir ? el.toks.filter((t) => t.k !== "redir") : el.toks;
	let k = 0;
	let dot = false;
	while (k < toks.length && (toks[k].k === "call" || toks[k].k === "dot")) {
		if (toks[k].k === "dot") dot = true;
		k++;
	}
	const head = toks[k];
	if (head === undefined) return;
	if (dot) {
		// Dot-sourcing runs a script in this scope: it may set variables and the environment.
		ctx.envTouched = true;
		ctx.varsUnreliable = true;
	}
	if (el.raw.includes("::") || el.raw.includes("(") || el.raw.includes("[")) {
		const code = codeOnly(el.raw);
		// `gci <live> | % { $_.Delete() }`: the call acts on the pipeline objects, so the paths that fed the block (spelled
		// anywhere in the line) are what it writes, not the text of the block alone.
		const onPipeObjects = PIPE_OBJECT_RE.test(code) && (ctx.upstream.length > 0 || ctx.upstreamUnknown);
		const hasEnvType = el.raw.includes("[") && /\[(?:system\.)?environment\]/i.test(el.raw);
		if (METHOD_CALL_RE.test(code) || hasEnvType) {
			if (hasEnvType) {
				ctx.envTouched = true;
				// `[Environment]::SetEnvironmentVariable(...)` sets what later programs inherit, under a name this reader does not follow.
				ctx.env.set("?unknown", { name: "GIT_DIR", value: null });
			}
			const removed = ctx.script ? FILE_REMOVAL_RE.exec(el.raw) : null;
			if (removed !== null) {
				const text = wordText(ctx, readWord(el.raw, removed.index + removed[0].length, []).word);
				if (text !== null) report(ctx, text, ctx.dirs, true);
				if (ctx.stopped) return;
			}
			const writeish = WRITEISH_METHOD_RE.test(code) || (ctx.script && FILE_PROPERTY_RE.test(code));
			if (ctx.script && writeish) reportFileWrites(el, ctx);
			if (ctx.stopped) return;
			const judged = onPipeObjects && writeish ? ctx.root : el.raw;
			if (ctx.hooks.opaque(judged, expandRaw(ctx, judged), ctx.dirs, writeish, false, writeish, true)) {
				ctx.stopped = true;
				return;
			}
		}
	}
	if (head.k !== "arg") return;
	const first = head.arg.words[0];
	const rest = toks.slice(k + 1);
	// `$out = git push 2>&1`, `$null = Remove-Item x`: the right side runs like any other statement.
	if (k === 0 && ctx.script) scanRest(el, innerStatementAt(el.raw), idx, upstream, ctx, hasDownstream);
	if (ctx.stopped) return;
	// A bash assignment whose raw text holds a backtick: fail closed so a swallowed quote/semicolon cannot hide later writes.
	if (k === 0 && idx === 0 && handleBacktickBashAssignment(toks, ctx, el.raw)) return;
	// A bash assignment statement (`E=<dir>`, `TXT=$(printf ...)`): PowerShell looks for a command of that name and stops with an
	// error, so it writes nothing. Its `$(...)` was scanned with the nested code above, and static values come from `ctx.bashStaticVars`.
	if (k === 0 && idx === 0 && isBashAssignmentStatement(toks)) return;
	// An expression statement: `$x = ...`, `"text" | ...`, `(...)`, `[type]::...`.
	const exprStart =
		first.quotedStart || first.parts[0]?.t === "var" || first.parts[0]?.t === "dyn" || /^[[!+\d]/.test(first.raw);
	if (k === 0 && exprStart && !first.block) {
		scanExpression(el, head.arg, rest, upstream, ctx);
		return;
	}
	const nameText = first.block ? null : wordText(ctx, first);
	// `& "./tool" <path>`: the reader does not know the program, so a guarded path in its own words counts.
	if (ctx.script && toks[0].k === "call" && first.quotedStart && nameText !== null && ctx.hooks.opaque(el.raw, expandRaw(ctx, el.raw), ctx.dirs, false, true)) {
		ctx.stopped = true;
		return;
	}
	if (nameText === null) {
		// `& $cmd`, `& { ... }` (its block was scanned) or a computed command name.
		upstream.unknown = true;
		if (!first.block && ctx.hooks.opaque(el.raw, expandRaw(ctx, el.raw), ctx.dirs, false, true)) ctx.stopped = true;
		return;
	}
	// A key of a hashtable (`@{ cmd = '...'; copy = 'a' }`) is no command; its value is a statement. (In bash `rm = x` runs rm.)
	if (ctx.script && k === 0 && idx === 0 && rest[0]?.k === "arg" && rest[0].arg.raw === "=") {
		scanRest(el, el.raw.indexOf("=", el.raw.indexOf(first.raw) + first.raw.length) + 1, idx, upstream, ctx, hasDownstream);
		return;
	}
	const lowerName = nameText.toLowerCase();
	if (k === 0 && (lowerName === "function" || lowerName === "filter")) ctx.userCommands = true;
	// `param($p) Remove-Item $p`: the rest of the element is a statement whose values come from outside, and the keyword branch below skips it.
	if (k === 0 && lowerName === "param" && ctx.hooks.opaque(ctx.root, expandRaw(ctx, ctx.root), ctx.dirs, true, true)) {
		ctx.stopped = true;
		return;
	}
	if (k === 0 && PS_KEYWORDS.has(lowerName) && !(lowerName === "foreach" && idx > 0)) {
		// `if ($a) { ... } git push`, `param($a) git push`: the next statement may follow the block or group on the same line.
		const block = lowerName === "param" ? toks[k + 1] : [...toks].reverse().find((t) => t.k === "arg" && t.arg.words.some((w) => w.block));
		if (ctx.script && block?.k === "arg") scanRest(el, el.raw.lastIndexOf(block.arg.raw) + block.arg.raw.length, idx, upstream, ctx, hasDownstream);
		return;
	}
	if (k === 0 && (lowerName === "return" || lowerName === "throw")) {
		// Leading `return`/`throw` words are dropped in a loop, so a long run of them stays linear.
		let from = 0;
		for (;;) {
			const w = rest[from];
			if (w === undefined || w.k !== "arg") break;
			const text = w.arg.words[0]?.block === true ? null : wordText(ctx, w.arg.words[0]);
			if (text === null || (text.toLowerCase() !== "return" && text.toLowerCase() !== "throw")) break;
			from++;
		}
		const sub: PsElement = { toks: rest.slice(from), raw: el.raw, nested: [] };
		scanElement(sub, idx, upstream, ctx, hasDownstream);
		return;
	}
	const cmdName = cmdletName(lowerName);
	if (lowerName === "set-alias" || lowerName === "new-alias" || lowerName === "sal" || lowerName === "nal" || cmdName === "set-alias" || cmdName === "new-alias") ctx.userCommands = true;
	const cmd = CMDLETS.get(cmdName);
	if (cmd !== undefined) {
		// Only PowerShell on Windows has these aliases: elsewhere `rm -rf x` runs the program. (A judge that refuses reads it both ways.)
		const program = ctx.script && !ctx.win && /^(?:rm|rmdir|mv|cp|tee)$/.test(lowerName);
		if (!program || !ctx.tellsWrites) scanCmdlet(cmd, rest, idx, upstream, el, ctx);
		if (program && !ctx.stopped) scanNative(nameText, rest, el, upstream, ctx, hasDownstream);
		return;
	}
	if (cmdName === "pop-location") {
		ctx.prevDirs = ctx.dirs;
		ctx.dirs = (ctx.workOut && rest.length === 0 ? ctx.pushed.pop() : undefined) ?? [];
		return;
	}
	// A name this command may have defined itself (`Set-Alias z Remove-Item; z <path>`): only the spelled paths can judge it.
	if (ctx.userCommands && ctx.hooks.opaque(ctx.root, expandRaw(ctx, ctx.root), ctx.dirs, true, true)) {
		ctx.stopped = true;
		return;
	}
	if (VAR_MUTATE_CMDLETS.has(cmdName)) ctx.varsUnreliable = true;
	// The first element of a pipeline that is neither a command that lists paths (and whose path words are read below) nor a filter
	// produces objects the reader cannot name (`Get-Content`, `Import-Csv`, `Invoke-Command`, a function).
	if (idx === 0 && !PATH_SOURCE_CMDLETS.has(cmdName)) upstream.unknown = true;
	if ((cmdName.includes("-") && /^[a-z]+-[a-z0-9]+$/.test(cmdName)) || cmdName === "%" || cmdName === "?" || cmdName === "foreach" || cmdName === "where") {
		// `gci <live> | % Delete`: the member name is called on every object that comes down the pipeline.
		if (
			idx > 0 &&
			(upstream.words.length > 0 || upstream.unknown) &&
			(cmdName === "%" || cmdName === "foreach" || cmdName === "foreach-object") &&
			rest.some((t) => t.k === "arg" && t.arg.words.some((w) => MEMBER_WRITES_RE.test(wordText(ctx, w) ?? "")))
		) {
			if (ctx.hooks.opaque(ctx.root, expandRaw(ctx, ctx.root), ctx.dirs, true, true, true, true)) ctx.stopped = true;
			return;
		}
		// Another cmdlet or function: not a write in the table. Remember its words for the pipeline.
		if (hasDownstream) collectUpstream(rest, upstream, ctx);
		return;
	}
	scanNative(nameText, rest, el, upstream, ctx, hasDownstream);
}

/** Cmdlet name for a command word: aliases resolved, a module qualifier dropped. */
function cmdletName(lower: string): string {
	const unqualified = lower.includes("\\") ? (/^[a-z0-9_.]+\\([a-z]+-[a-z0-9]+)$/.exec(lower)?.[1] ?? lower) : lower;
	return PS_ALIASES[unqualified] ?? unqualified;
}

function collectUpstream(rest: PsTok[], upstream: PipeInfo, ctx: PsCtx): void {
	let any = false;
	for (const t of rest) {
		if (t.k !== "arg") continue;
		for (const w of t.arg.words) {
			if (paramOf(w) !== undefined) continue;
			const text = wordText(ctx, w);
			if (text !== null && text !== "") {
				upstream.words.push({ text, dirs: ctx.dirs });
				any = true;
			} else if (text === null && !w.block) {
				// `gci $p`, `gci (Join-Path ...)`: the objects come from a place the reader cannot name.
				upstream.unknown = true;
			}
		}
	}
	// A command with no path words reads the current location (Get-ChildItem | Remove-Item).
	if (!any) for (const d of ctx.dirs) upstream.words.push({ text: d, dirs: ctx.dirs });
}

/** Longest folder a script is followed into. */
const MAX_PS_LOCATION = 1024;
/** Most folders a script may be in: `Set-Location -` and `cd /d x` keep the folder of now possible too, twice as many each time. */
const MAX_PS_DIRS = 64;

/**
 * Where the statement starts that this one runs inside itself, or -1: what stands right of `=` in `$x = git push`, `[string[]]$x = ...`,
 * `$h['a-b'] = ...`, `$a, $b = ...` and a hashtable entry (`Push = git push`), and right of `in` in the head of a `foreach`.
 */
function innerStatementAt(raw: string): number {
	const loop = /^\s*\$[\w:{}]+\s+in\s+/i.exec(raw);
	if (loop !== null) return loop[0].length;
	const entry = /^\s*[\w-]+(?:\s+=|=(?=\s*[A-Za-z][\w.-]*\s))(?!=)/.exec(raw);
	if (entry !== null) return entry[0].length;
	if (!/^\s*[$['"\u2018-\u201e]/.test(raw)) return -1;
	let depth = 0;
	for (let i = 0; i < raw.length; i++) {
		const c = raw[i];
		if (c === "`") i++;
		else if (isSq(c) || isDq(c)) {
			const same = isSq(c) ? isSq : isDq;
			for (i++; i < raw.length && !same(raw[i]); i++) if (raw[i] === "`" && isDq(c)) i++;
		} else if (c === "(" || c === "[" || c === "{") depth++;
		else if (c === ")" || c === "]" || c === "}") depth--;
		else if (c === "=" && depth === 0) return raw[i + 1] === "=" ? -1 : i + 1;
	}
	return -1;
}

function scanExpression(el: PsElement, first: PsArg, rest: PsTok[], upstream: PipeInfo, ctx: PsCtx): void {
	const head = first.words[0];
	const lead = head.parts[0];
	if (lead?.t === "var") {
		const next = rest[0];
		let op: string | undefined;
		let value: string | null = null;
		let valueRaw = "";
		const glued = head.parts[1];
		if (head.parts.length >= 2 && glued?.t === "lit" && /^[+\-*/%]?=(?!=)/.test(glued.s)) {
			// `$x="C:\y"`: the operator and the value are glued to the variable.
			op = /^[+\-*/%]?=/.exec(glued.s)?.[0];
			const valueWord: PsWord = { ...head, parts: [{ t: "lit", s: glued.s.slice(op?.length ?? 1) }, ...head.parts.slice(2)] };
			value = rest.length === 0 && first.words.length === 1 ? wordText(ctx, valueWord) : null;
			valueRaw = el.raw.slice(el.raw.indexOf("=") + 1);
		} else if (head.parts.length === 1 && next?.k === "arg" && /^[+\-*/%]?=$/.test(next.arg.raw.trim())) {
			op = next.arg.raw.trim();
			const valueToks = rest.slice(1);
			const single = valueToks.length === 1 && valueToks[0].k === "arg" && valueToks[0].arg.words.length === 1;
			value = single && valueToks[0].k === "arg" ? wordText(ctx, valueToks[0].arg.words[0]) : null;
			valueRaw = el.raw.slice(el.raw.indexOf(op) + op.length);
		}
		if (op !== undefined) {
			if (op !== "=") value = null;
			else if (ctx.workOut) value ??= staticText(ctx, valueRaw.trim());
			if (value !== null && value.length > MAX_PS_VALUE) value = null;
			const name = lead.name;
			const env = /^env:(.+)$/i.exec(name);
			if (env !== null) {
				if (!ctx.script || GIT_REACHED_ENV_RE.test(env[1])) ctx.envTouched = true;
				ctx.env.set(env[1].toLowerCase(), { name: env[1], value });
			} else {
				const key = name.toLowerCase().replace(/^(?:global|script|local|private):/, "");
				const before = ctx.vars.get(key) ?? null;
				ctx.vars.set(key, value);
				if (value === null) {
					// `$t = $env:TEMP; $t += '/x.txt'`
					const held = op !== "+=" || !ctx.script ? undefined : before === null ? ctx.varRaw.get(key) : `'${before.replaceAll("'", "''")}'`;
					const added = expandRaw(ctx, valueRaw.trim());
					const source = held === undefined ? added : `${/^["'$(]/.test(held) ? held : `(${held})`} + ${added}`;
					ctx.varRaw.set(key, source.length > MAX_PS_SOURCE ? valueRaw.trim() : source);
				} else ctx.varRaw.delete(key);
			}
			return;
		}
	}
	if (rest.length === 0) {
		// `"C:\x", "C:\y" | Remove-Item`: the strings go down the pipeline.
		for (const w of first.words) {
			const text = wordText(ctx, w);
			if (text !== null && text !== "") upstream.words.push({ text, dirs: ctx.dirs });
			// A variable or group the reader cannot read (`$f | Select -First 1 | rm`, `(gci x) | rm`).
			else if (text === null) upstream.unknown = true;
		}
	} else {
		// An expression with operators or members (`$f.Name -split ','`, `$a + $b`): its values are not read.
		upstream.unknown = true;
	}
}

/** Binds a cmdlet's arguments the way PowerShell does (fail closed when it cannot tell) and reports. */
function scanCmdlet(cmd: PsCmdlet, rest: PsTok[], idx: number, upstream: PipeInfo, el: PsElement, ctx: PsCtx): void {
	const bound = new Map<PsParam, PsWord[]>();
	const positional: PsWord[][] = [];
	let uncertain = false;
	let splatted = false;
	let endOfParams = false;
	const targetsFromNames: PsWord[] = [];
	for (let j = 0; j < rest.length; j++) {
		const t = rest[j];
		if (t.k === "stop") {
			uncertain = true;
			for (const piece of t.text.trim().split(/\s+/).filter((s) => s !== "")) {
				positional.push([{ parts: [{ t: "lit", s: piece }], quotedStart: false, splat: false, block: false, raw: piece }]);
			}
			continue;
		}
		if (t.k !== "arg") continue;
		const w0 = t.arg.words[0];
		if (w0.splat) {
			uncertain = true;
			splatted = true;
			continue;
		}
		const p = endOfParams ? undefined : paramOf(w0);
		if (p === undefined) {
			if (!endOfParams && !w0.quotedStart && w0.parts.length === 1 && w0.parts[0].t === "lit" && w0.parts[0].s === "--") {
				endOfParams = true;
				continue;
			}
			positional.push(t.arg.words);
			continue;
		}
		const matches = p.nameKnown ? matchParams(cmd, p.name) : [];
		const takesValue = matches.length === 1 ? !matches[0].sw : matches.some((m) => !m.sw) || (matches.length === 0 && !cmd.open);
		let value: PsWord[] | undefined;
		if (p.colon) {
			if (p.rest !== undefined) value = [p.rest, ...t.arg.words.slice(1)];
			else {
				const nx = rest[j + 1];
				if (nx?.k === "arg") {
					value = nx.arg.words;
					j++;
				}
			}
		} else if (takesValue && matches.length === 1) {
			const nx = rest[j + 1];
			if (nx?.k === "arg" && paramOf(nx.arg.words[0]) === undefined) {
				value = nx.arg.words;
				j++;
			} else uncertain = true;
		} else if (takesValue) {
			// Unknown or ambiguous parameter: PowerShell refuses to run, but the table may lag the
			// real cmdlet. Its next word is both a possible value and a possible positional.
			const nx = rest[j + 1];
			if (nx?.k === "arg" && paramOf(nx.arg.words[0]) === undefined) value = nx.arg.words;
		}
		if (matches.length !== 1 && !cmd.open) uncertain = true;
		if (value !== undefined) {
			if (matches.some((m) => "TDLKVCNR".includes(m.role) && m.role !== "")) {
				if (matches.length === 1) bound.set(matches[0], value);
				else targetsFromNames.push(...value);
			} else if (matches.length === 1) bound.set(matches[0], value);
		}
	}
	// Positional binding: by position among parameters not bound by name.
	const free = cmd.params
		.filter((p) => p.pos !== undefined && !bound.has(p))
		.sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0));
	const seenPos = new Set<number>();
	const slots = free.filter((p) => {
		if (seenPos.has(p.pos ?? -1)) return false;
		seenPos.add(p.pos ?? -1);
		return true;
	});
	for (const [n, words] of positional.entries()) {
		const slot = slots[n];
		if (slot === undefined) {
			if (!cmd.open) uncertain = true;
			continue;
		}
		bound.set(slot, words);
	}
	const role = (r: string): PsWord[] => [...bound.entries()].filter(([p]) => p.role === r).flatMap(([, w]) => w);
	// `$_` with no known upstream (the pipeline source was a group, a variable or a block) is an unresolved target, not nothing.
	const texts = (ws: PsWord[]): Array<string | null> => ws.flatMap((w) => (isPipelineObject(w) ? pipedTexts(ctx, w) : [wordText(ctx, w)]));

	if (cmd.name === "set-location" || cmd.name === "push-location") {
		const target = role("L");
		const before = ctx.dirs;
		if (cmd.name === "push-location") ctx.pushed.push(before);
		// No path: PowerShell 7 goes home, Windows PowerShell 5.1 stays, so both stay possible.
		if (target.length === 0) ctx.dirs = ctx.dirs.length === 0 || ctx.home === "" ? [] : uniq([...ctx.dirs, ctx.pathApi.resolve(ctx.home)]);
		else {
			const text = target.length === 1 ? wordText(ctx, target[0]) : null;
			// `cd /d <dir>` is cmd.exe's form: PowerShell refuses the second positional word and stays where it is, cmd goes to
			// the folder. Both stay possible, so a later relative write is judged in either place.
			const words = positional.flat();
			const first = words.length >= 2 ? wordText(ctx, words[0]) : null;
			if (first !== null && first.toLowerCase() === "/d") ctx.dirs = uniq([...locationsOf(ctx, wordText(ctx, words[1])), ...ctx.dirs]);
			// PowerShell 7 goes back, Windows PowerShell 5.1 looks for a folder of that name and stays.
			else if (text === "-") ctx.dirs = uniq([...ctx.prevDirs, ...ctx.dirs]);
			else ctx.dirs = locationsOf(ctx, text);
			if (ctx.dirs.some((d) => d.length > MAX_PS_LOCATION)) ctx.dirs = [];
			// The folder the move most likely leads to stands in front.
			if (ctx.dirs.length > MAX_PS_DIRS) ctx.dirs.length = MAX_PS_DIRS;
		}
		ctx.prevDirs = before;
		return;
	}
	if (cmd.name === "new-psdrive") {
		const name = role("K")[0];
		const root = role("V")[0];
		const nameText = name === undefined ? null : wordText(ctx, name);
		if (nameText !== null) {
			const rootText = root === undefined ? null : wordText(ctx, root);
			const locs = locationsOf(ctx, rootText);
			ctx.drives.set(nameText.toLowerCase(), locs.length === 1 ? locs[0] : null);
		}
		return;
	}
	if (cmd.name === "invoke-expression") {
		// What the code writes is only known when it runs: everything it outputs is an object the reader cannot name.
		upstream.unknown = true;
		// The code is the -Command value or, when it comes down the pipeline, the upstream strings.
		const codeWords = role("C");
		const all: Array<string | null> =
			codeWords.length > 0 ? codeWords.map((w) => wordText(ctx, w)) : idx > 0 ? upstream.words.map((u) => u.text) : [];
		if (all.length === 0 || all.some((p) => p === null) || uncertain) {
			if (ctx.hooks.opaque(el.raw, expandRaw(ctx, el.raw), ctx.dirs, false, true)) ctx.stopped = true;
			// `$cmd = "git push origin $branch --force"; iex $cmd`: the part of the text that is known.
			const known = ctx.script && codeWords.length === 1 && !ctx.stopped ? /^\(*"([^"`]*)"\)*$/.exec(expandRaw(ctx, codeWords[0].raw)) : null;
			if (known !== null) scanNested([known[1]], ctx);
			return;
		}
		ctx.depth++;
		try {
			scanList(all.join("\n"), ctx);
		} finally {
			ctx.depth--;
		}
		return;
	}
	if (cmd.name === "start-process") {
		// The program starts in -WorkingDirectory (or here), possibly with a script: the line's spellings of the guarded folder count too.
		if (ctx.hooks.opaque(ctx.root, expandRaw(ctx, ctx.root), ctx.dirs, false, true, true) || ctx.hooks.opaque(el.raw, expandRaw(ctx, el.raw), ctx.dirs, false, true)) {
			ctx.stopped = true;
			return;
		}
	}
	// Splatted arguments (`Remove-Item @p`): judge the text the hashtable was built from.
	if (splatted && ctx.hooks.opaque(el.raw, expandRaw(ctx, el.raw), ctx.dirs, true, true)) {
		ctx.stopped = true;
		return;
	}
	for (const [p, ws] of bound) {
		if (p.names[0] === "path" || p.names[0] === "literalpath") {
			for (const w of ws) {
				const text = wordText(ctx, w);
				if (text !== null && /^env:/i.test(text)) {
					// Set-Item/New-Item/Set-Content/Add-Content on `env:NAME` set the variable the programs started later inherit.
					// The name follows a slash too (`Env:/GIT_DIR`), or comes as `-Name` after a bare `env:` drive.
					let envName = text.slice(4).replace(/^[\\/]+/, "");
					if (envName === "") {
						const nameWord = role("N")[0];
						envName = nameWord === undefined ? "" : (wordText(ctx, nameWord) ?? "");
					}
					const valueWord = [...bound.entries()].find(([q]) => q.names[0] === "value")?.[1][0];
					const value = valueWord === undefined ? null : wordText(ctx, valueWord);
					if (!ctx.script || envName === "" || GIT_REACHED_ENV_RE.test(envName)) ctx.envTouched = true;
					// A name the reader cannot read may be any git variable: a later git run is judged as if one were set to an unknown value.
					if (envName === "") ctx.env.set("?unknown", { name: "GIT_DIR", value: null });
					else ctx.env.set(envName.toLowerCase(), { name: envName, value });
				}
			}
		}
	}
	const written: Array<{ text: string | null; word?: PsWord }> = [];
	const writes = (ws: PsWord[]): void => {
		for (const word of ws) for (const text of texts([word])) written.push({ text, word });
	};
	writes(role("T"));
	writes(targetsFromNames);
	if (uncertain) for (const ws of positional) writes(ws);
	// New-Item -Name joins the path (or the location); Rename-Item -NewName stays next to the item.
	const names = texts(role("N"));
	if (names.length > 0) {
		const bases = texts(role("T"));
		for (const n of names) {
			if (n === null) continue;
			if (bases.length === 0) written.push({ text: n });
			for (const b of bases) if (b !== null) written.push({ text: `${b.replace(/[\\/]+$/, "")}/${n}` });
		}
	}
	for (const nn of texts(role("R"))) {
		if (nn === null) continue;
		for (const b of texts(role("T"))) if (b !== null) written.push({ text: `${b.replace(/[\\/]+$/, "").replace(/[^\\/]*$/, "")}${nn}` });
	}
	const hasD = cmd.params.some((p) => p.role === "D");
	if (hasD) {
		const dest = role("D");
		if (dest.length === 0) for (const d of ctx.dirs) written.push({ text: d });
		else writes(dest);
	}
	// Remove-Item and Move-Item delete or move their sources (not the Move-Item destination): a folder above a guarded root takes the root with it.
	// (Not when a parameter is unknown to the reader, such as a GNU `mv -t DIR`: its words are positional here and may be the destination.)
	const deletes = (cmd.name === "remove-item" || cmd.name === "move-item" || cmd.name === "rename-item") && !uncertain;
	const deletingSources = new Set<string | null>(deletes ? texts(role("T")) : []);
	const pathBound = role("T").length > 0 || role("S").length > 0 || targetsFromNames.length > 0;
	if (cmd.pipePath && idx > 0 && !pathBound) {
		// A source the reader could not read (`(Get-ChildItem x) | Remove-Item`, `$f | Remove-Item`) leaves no words: unresolved, judged by the spelled paths.
		// A filter cmdlet in between (`$f | Select -First 1 | rm`) put its own words in the list, but the objects are still the unread ones.
		if (upstream.words.length === 0 || upstream.unknown) report(ctx, null);
		for (const u of upstream.words) report(ctx, u.text, u.dirs, deletes);
	}
	// What is only removed is no file written, and a folder or a link that is made is none either.
	const itemType = cmd.name !== "new-item" ? "" : /^\s*(?:mkdir|md)\b/i.test(el.raw) ? "d" : ([...bound].find(([p]) => p.names[0] === "itemtype")?.[1][0]?.raw ?? "").replace(/^["']/, "").slice(0, 1).toLowerCase();
	const making = itemType === "d" ? "mkdir -p" : /^[sjh]/.test(itemType) ? "ln -s ps_target" : undefined;
	if (ctx.tellsWrites && cmd.name === "remove-item") {
		if (ctx.hooks.target(".", ctx.dirs, true)) ctx.stopped = true;
		return;
	}
	// (A source that is moved away is a changed source for that judge, as with `mv`.)
	for (const { text, word } of written) report(ctx, text, ctx.dirs, !ctx.tellsWrites && deletingSources.has(text), word, making);
}

function uniq(list: string[]): string[] {
	return [...new Set(list)];
}

/** git's options in front of the subcommand that take the next word as their value. */
const GIT_GLOBAL_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path", "--list-cmds"]);

/**
 * True when an unresolved word of a git command line may change what git does beyond the words the bash rules are handed: one in front
 * of the subcommand (a folder, a config, the subcommand itself), or after it one that may expand to an option (`$x` may be
 * `--output=<file>`). Only a word after `--` is an operand: this reading also judges bash lines, where an unquoted `skills/$s` splits
 * into more words and one may start with `-`.
 */
function gitWordMayBeOption(words: Array<string | null>): boolean {
	let i = 0;
	for (; i < words.length; i++) {
		const w = words[i];
		if (w === null) return true;
		if (GIT_GLOBAL_VALUE_OPTIONS.has(w)) {
			if (words[++i] === null) return true;
		} else if (!w.startsWith("-")) break;
	}
	for (let j = i + 1; j < words.length; j++) {
		if (words[j] === "--") return false;
		if (words[j] === null) return true;
	}
	return false;
}

/** A program: wrappers that run PowerShell are followed, cmd is opaque, anything else goes to the bash rules. */
function scanNative(nameText: string, rest: PsTok[], el: PsElement, upstream: PipeInfo, ctx: PsCtx, hasDownstream: boolean): void {
	// A program's output (a child pwsh or cmd, git, anything) is text the reader cannot name.
	upstream.unknown = true;
	const base =
		nameText.includes("/") || nameText.includes("\\") || nameText.includes(".")
			? (nameText.replace(/\\/g, "/").split("/").pop()?.toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, "") ?? "")
			: nameText.toLowerCase();
	const words: Array<string | null> = [];
	/** What a word that is not known is for bash, when a part of it is: `cmd /c "type $f"` runs `type`. */
	const partly = new Map<number, string>();
	const given: PsWord[] = [];
	for (const t of rest) {
		if (t.k === "stop") {
			for (const piece of t.text.match(/"[^"]*"|\S+/g) ?? []) words.push(piece.replace(/^"(.*)"$/, "$1"));
			continue;
		}
		if (t.k !== "arg") continue;
		for (const w of t.arg.words) {
			const text = w.block ? null : wordText(ctx, w);
			if (text === null && (ctx.script || base === "cmd") && w.parts.length > 1 && !w.block && !w.splat) partly.set(words.length, w.parts.map((p) => wordText(ctx, { ...w, parts: [p] })).map((s) => (s === null ? UNRESOLVED_BASH : bashQuote(s))).join(""));
			given[words.length] = w;
			words.push(text);
		}
	}
	if (base === "powershell" || base === "pwsh") {
		scanPowerShellCli(base, words, el, ctx);
		return;
	}
	if (base === "cmd") {
		// `cmd /c pwsh` gives the PowerShell it starts the stdin of cmd: the text in front of the pipe is that script.
		if (words.some((w) => w !== null && CMD_STARTS_PWSH_RE.test(w)) && ctx.hooks.opaque(ctx.root, expandRaw(ctx, ctx.root), ctx.dirs, false, true, true)) {
			ctx.stopped = true;
			return;
		}
		if (!ctx.tellsWrites && ctx.hooks.opaque(el.raw, expandRaw(ctx, el.raw), ctx.dirs, false, true)) {
			ctx.stopped = true;
			return;
		}
		if (!ctx.script) return;
	} else if (hasDownstream) collectUpstream(rest, upstream, ctx);
	// (A variable git does not read says nothing about what git does.)
	const envPrefix = ctx.env.size === 0 ? "" : [...ctx.env.values()].filter((e) => !ctx.script || base !== "git" || GIT_REACHED_ENV_RE.test(e.name)).map((e) => `${e.name}=${e.value === null ? UNRESOLVED_BASH : bashQuote(e.value)} `).join("");
	// PowerShell finds a program whatever the case, directory or extension (`Git`, `GIT.EXE`, `C:/tools/node.exe`), and the bash
	// judges compare the command word exactly, so a plain program is handed over as its lower-case bare name (`git`, `node`).
	const head = /^[a-z0-9_.-]+$/.test(base) ? base : bashQuote(nameText);
	// `git -C ('<path>') ...`: a word the reader cannot resolve cannot be judged, but a live path spelled in the text can.
	const gitEnvUnknown =
		base === "git" &&
		ctx.env.size > 0 &&
		[...ctx.env.values()].some((e) => e.value === null && /^git_(?:dir|work_tree|index_file|object_directory|common_dir)$/i.test(e.name));
	if (base === "git" && !ctx.tellsWrites && (gitEnvUnknown || gitWordMayBeOption(words)) && ctx.hooks.opaque(ctx.root, expandRaw(ctx, ctx.root), ctx.dirs, gitEnvUnknown, true)) {
		ctx.stopped = true;
		return;
	}
	// For a judge of what is written each word is spelled out (`cp a.ts "$env:TEMP/a.ts"`), in the loop its variables come from:
	// `foreach ($f in Get-ChildItem src/*.ts) { sed -i s/a/b/ $f }`.
	const used = new Set<string>();
	ctx.budget.spelled = 0;
	const quotedWords: string[] = [head];
	for (let wi = 0; wi < words.length; wi++) {
		const w = words[wi];
		const spelled = w === null && ctx.script && ctx.tellsWrites && given[wi] !== undefined ? `"${wordInBash(ctx, given[wi], used, 0)}"` : undefined;
		quotedWords.push(w === null ? (spelled ?? partly.get(wi) ?? UNRESOLVED_BASH) : bashQuote(w));
	}
	// `@'...'@ | python -` runs the text as `python - <<'EOF'` does.
	const program = STDIN_PROGRAMS.has(base) && used.size === 0 && ctx.piped?.text ? ` <<'XIEGENT_PS_TEXT'\n${ctx.piped.text}\nXIEGENT_PS_TEXT` : "";
	const bash = `${ctx.piped !== undefined && STDIN_SHELLS.has(base) ? `${ctx.piped.bash} | ` : ""}${envPrefix}${quotedWords.join(" ")}${program}`;
	if (ctx.hooks.native(inLoops(ctx, bash, used), ctx.dirs, ctx.envTouched)) ctx.stopped = true;
}

/**
 * powershell/pwsh command-line parameters, checked in this order: a word matches an entry when it
 * is one of its short names or a prefix of its full name at least `min` long (pwsh and 5.1 help).
 */
const PS_CLI_PARAMS: Array<{ full: string; min: number; short: string[]; kind: "command" | "cwa" | "encoded" | "file" | "wd" | "value" | "switch" }> = [
	{ full: "command", min: 1, short: [], kind: "command" },
	{ full: "commandwithargs", min: 8, short: ["cwa"], kind: "cwa" },
	{ full: "configurationname", min: 3, short: ["config"], kind: "value" },
	{ full: "custompipename", min: 2, short: [], kind: "value" },
	{ full: "executionpolicy", min: 2, short: ["ep", "ex"], kind: "value" },
	{ full: "encodedarguments", min: 8, short: ["ea", "encodeda"], kind: "value" },
	{ full: "encodedcommand", min: 1, short: ["e", "ec"], kind: "encoded" },
	{ full: "file", min: 1, short: [], kind: "file" },
	{ full: "workingdirectory", min: 2, short: ["wd"], kind: "wd" },
	{ full: "windowstyle", min: 1, short: ["w"], kind: "value" },
	{ full: "inputformat", min: 2, short: ["inp", "if"], kind: "value" },
	{ full: "outputformat", min: 1, short: ["o", "of"], kind: "value" },
	{ full: "settingsfile", min: 2, short: [], kind: "value" },
	{ full: "version", min: 1, short: ["v"], kind: "value" },
	{ full: "psconsolefile", min: 2, short: [], kind: "value" },
	{ full: "noprofile", min: 3, short: ["nop"], kind: "switch" },
	{ full: "noninteractive", min: 4, short: ["noni"], kind: "switch" },
	{ full: "nologo", min: 4, short: ["nol"], kind: "switch" },
	{ full: "noexit", min: 4, short: ["noe"], kind: "switch" },
	{ full: "noprofileloadtime", min: 10, short: [], kind: "switch" },
	{ full: "sta", min: 3, short: [], kind: "switch" },
	{ full: "mta", min: 3, short: [], kind: "switch" },
	{ full: "login", min: 1, short: ["l"], kind: "switch" },
	{ full: "interactive", min: 1, short: ["i"], kind: "switch" },
	{ full: "help", min: 1, short: ["?", "h"], kind: "switch" },
];

function psCliParam(name: string): (typeof PS_CLI_PARAMS)[number] | undefined {
	return PS_CLI_PARAMS.find((p) => p.short.includes(name) || (name.length >= p.min && p.full.startsWith(name)));
}

/** Follows `powershell`/`pwsh` -Command, -EncodedCommand and -WorkingDirectory; -File and unknown parameters are opaque. */
function scanPowerShellCli(base: string, words: Array<string | null>, el: PsElement, ctx: PsCtx): void {
	let dirs = ctx.dirs;
	const codes: string[] = [];
	let opaque = false;
	// The script comes from stdin or a prompt: written in front of the pipe, not in this element.
	let stdinScript = false;
	let fileGiven = false;
	for (let j = 0; j < words.length; j++) {
		const w = words[j];
		if (w === null) {
			opaque = true;
			continue;
		}
		const m = /^(?:--?|\/|[–—―])([A-Za-z?]+)(?::(.*))?$/s.exec(w);
		if (m === null) {
			// The first plain word: a command for Windows PowerShell, a script file for pwsh.
			codes.push(words.slice(j).map((x) => x ?? "").join(" "));
			if (base === "pwsh" || words.slice(j).some((x) => x === null)) opaque = true;
			break;
		}
		const param = psCliParam(m[1].toLowerCase());
		const value = (): string | null | undefined => (m[2] !== undefined ? m[2] : words[++j]);
		if (param === undefined) {
			opaque = true;
			continue;
		}
		if (param.kind === "command") {
			const rest = m[2] !== undefined ? [m[2], ...words.slice(j + 1)] : words.slice(j + 1);
			if (rest.length === 0 || rest.some((x) => x === null) || rest[0] === "-") opaque = true;
			else codes.push(rest.join(" "));
			if (rest.length === 0 || rest[0] === "-") stdinScript = true;
			break;
		}
		if (param.kind === "cwa") {
			const v = value();
			if (v === null || v === undefined) opaque = true;
			else codes.push(v);
			break;
		}
		if (param.kind === "encoded") {
			const v = value();
			const decoded = typeof v === "string" && /^[A-Za-z0-9+/=\s]+$/.test(v) ? Buffer.from(v, "base64").toString("utf16le") : "";
			if (decoded.trim() === "") opaque = true;
			else codes.push(decoded);
			continue;
		}
		if (param.kind === "file") {
			opaque = true;
			fileGiven = true;
			const target = value();
			if (target === undefined || target === null || STDIN_FILE_RE.test(target)) stdinScript = true;
			break;
		}
		if (param.kind === "wd") {
			const v = value();
			dirs = v === null || v === undefined ? [] : locationsOf(ctx, v);
			continue;
		}
		if (param.kind === "value") value();
	}
	// No command and no file: the script comes from stdin, which no scan of this element can see.
	if (codes.length === 0) {
		opaque = true;
		if (!fileGiven) stdinScript = true;
	}
	// Code that reads its own source from stdin or a prompt (`$input | iex`, `[Console]::In.ReadToEnd() | iex`, `iex (Read-Host)`).
	if (codes.some((c) => STDIN_CODE_RE.test(c) || EXEC_CODE_RE.test(c))) stdinScript = true;
	if (stdinScript && codes.length === 0 && ctx.piped !== undefined && ctx.piped.text !== null) codes.push(ctx.piped.text);
	if (stdinScript) {
		// The script is the text in front of the pipe: the whole line is judged, with its relative spellings of a guarded folder,
		// from where PowerShell starts (a -WorkingDirectory moves it).
		if (ctx.hooks.opaque(ctx.root, expandRaw(ctx, ctx.root), [...new Set([...ctx.dirs, ...dirs])], false, true, true)) {
			ctx.stopped = true;
			return;
		}
	}
	if (opaque && ctx.hooks.opaque(el.raw, expandRaw(ctx, el.raw), ctx.dirs, false, true)) {
		ctx.stopped = true;
		return;
	}
	for (const code of codes) {
		if (ctx.stopped) return;
		// A child process: it starts in the location and with the environment set so far, and its
		// own changes do not come back.
		const child = cloneCtx(ctx, dirs);
		child.script = !ctx.lineOnly;
		child.workOut = ctx.later;
		// The text of a decoded command (-EncodedCommand) is not in the line: it is part of what the child is judged on.
		child.root = `${ctx.root}\n${code}`;
		scanList(code, child);
		if (child.stopped) ctx.stopped = true;
	}
}

// ---------------------------------------------------------------------------
// Wildcard paths
// ---------------------------------------------------------------------------

/** True when `ch` is in a wildcard character class body (`abc`, `a-z`, a mix). */
function wildcardSetHas(body: string, ch: string): boolean {
	for (let i = 0; i < body.length; i++) {
		if (i + 2 < body.length && body[i + 1] === "-") {
			if (ch >= body[i] && ch <= body[i + 2]) return true;
			i += 2;
		} else if (body[i] === ch) return true;
	}
	return false;
}

type WildcardToken = { kind: "star" } | { kind: "any" } | { kind: "set"; body: string } | { kind: "lit"; ch: string };

/**
 * True when one path segment matches a PowerShell wildcard segment (`*`, `?`, `[...]`). Matched with a single
 * backtrack point (the last `*`), so the time is at most pattern x segment length: a pattern of many stars cannot
 * stall the guard the way a regular expression of nested `[\s\S]*` does.
 */
export function wildcardSegmentMatch(pattern: string, segment: string): boolean {
	if (!/[*?[]/.test(pattern)) return pattern === segment;
	const toks: WildcardToken[] = [];
	// The last closing bracket is found once: a `[` after it is a plain character, with no scan (a word of many `[` costs time in proportion to its length).
	const lastClose = pattern.lastIndexOf("]");
	for (let j = 0; j < pattern.length; j++) {
		const c = pattern[j];
		if (c === "*") {
			if (toks.length === 0 || toks[toks.length - 1].kind !== "star") toks.push({ kind: "star" });
		} else if (c === "?") toks.push({ kind: "any" });
		else if (c === "[" && lastClose <= j) toks.push({ kind: "lit", ch: "[" });
		else if (c === "[") {
			// A bash class may be negated (`[!.]`, `[^.]`) or hold POSIX classes (`[[:alpha:]]`): read as one character that may be anything, so the match errs toward asking.
			// The scan is bounded (a class is a few characters): a long run of `[` cannot make the time grow with the square of the pattern.
			const limit = Math.min(pattern.length, j + 1 + 256);
			let k = j + 1;
			const negated = pattern[k] === "!" || pattern[k] === "^";
			if (negated) k++;
			if (pattern[k] === "]") k++;
			let posix = false;
			while (k < limit && pattern[k] !== "]") {
				if (pattern[k] === "[" && pattern[k + 1] === ":") {
					const end = pattern.slice(k + 2, limit).indexOf(":]");
					if (end === -1) break;
					posix = true;
					k = k + 2 + end + 2;
				} else k++;
			}
			if (k < limit && pattern[k] === "]") {
				toks.push(negated || posix ? { kind: "any" } : { kind: "set", body: pattern.slice(j + 1, k) });
				j = k;
			} else if (limit < pattern.length && k >= limit) {
				// a class longer than the bound: one character that may be anything, up to the next closing bracket
				const close = pattern.indexOf("]", limit);
				if (close === -1) toks.push({ kind: "lit", ch: "[" });
				else {
					toks.push({ kind: "any" });
					j = close;
				}
			} else toks.push({ kind: "lit", ch: "[" });
		} else toks.push({ kind: "lit", ch: c });
	}
	const one = (t: WildcardToken, ch: string): boolean => (t.kind === "any" ? true : t.kind === "set" ? wildcardSetHas(t.body, ch) : t.kind === "lit" ? t.ch === ch : false);
	let p = 0;
	let s = 0;
	let starP = -1;
	let starS = 0;
	while (s < segment.length) {
		const t = toks[p];
		if (t !== undefined && t.kind === "star") {
			starP = p;
			starS = s;
			p++;
		} else if (t !== undefined && one(t, segment[s])) {
			p++;
			s++;
		} else if (starP !== -1) {
			p = starP + 1;
			starS++;
			s = starS;
		} else return false;
	}
	while (p < toks.length && toks[p].kind === "star") p++;
	return p === toks.length;
}

/**
 * True when an absolute wildcard path (normalized like the root: `/` separators, same case
 * folding) may name the root or a path below it: every root segment is matched in turn.
 */
export function wildcardPathMayCover(pattern: string, root: string): boolean {
	const ps = pattern.split("/");
	const rs = root.split("/");
	if (rs[rs.length - 1] === "") rs.pop();
	// The pattern names one folder: the root (all its segments) or one of the folders above it (the first ps.length segments).
	if (ps.length > rs.length) return false;
	for (let j = 0; j < ps.length; j++) {
		if (!wildcardSegmentMatch(ps[j], rs[j])) return false;
	}
	return true;
}

/** True when an absolute wildcard path may name the root or a path below it (see above). */
export function wildcardPathMayBeInside(pattern: string, root: string): boolean {
	const ps = pattern.split("/");
	const rs = root.split("/");
	if (rs[rs.length - 1] === "") rs.pop();
	if (ps.length < rs.length) return false;
	for (let j = 0; j < rs.length; j++) {
		if (!wildcardSegmentMatch(ps[j], rs[j])) return false;
	}
	return true;
}
