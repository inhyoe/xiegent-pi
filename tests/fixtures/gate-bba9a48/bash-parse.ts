/**
 * Shared bash parsing layer — bash 해석 (GLOSSARY.md): the shell PARSING
 * layer extracted from extensions/xiegent-gate/gate.ts so other extensions
 * (parallel plan guard, reads guard, child guards) judge the same segments.
 *
 * No pi imports: node tests import this file directly, and pi resolves the
 * relative `../shared/bash-parse.ts` imports at runtime (jiti).
 */

/** One heredoc body: byte range plus whether its delimiter was quoted (no expansion in the body). */
export interface HeredocRange {
	start: number;
	end: number;
	quoted: boolean;
}

/** Heredoc spans of a command: `strip` ranges plus per-body ranges (see findHeredocRanges). */
export interface HeredocRanges {
	strip: Array<[number, number]>;
	bodies: HeredocRange[];
}

/** Heredoc spans in a command: `strip` ranges (marker line through terminator) to keep attached to their segment and cut before checks, plus per-body ranges with the delimiter's quoting. */
export function findHeredocRanges(command: string): HeredocRanges {
	const found: Array<{ delim: string; quoted: boolean; lineEnd: number }> = [];
	let quote: string | null = null;
	let escaped = false;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			if (c === "\\") {
				escaped = true;
				continue;
			}
			const end = quote === '"' ? '"' : "'";
			if (c === end) quote = null;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === "$" && command[i + 1] === "'") {
			quote = "$'";
			i++;
			continue;
		}
		if (c === "<" && command[i + 1] === "<") {
			let j = i + 2;
			if (command[j] === "-") j++;
			while (command[j] === " " || command[j] === "\t") j++;
			let delim = "";
			let quoted = false;
			let consumed = false;
			while (j < command.length) {
				const d = command[j];
				if (d === "'" || d === '"') {
					quoted = true;
					const q = d;
					j++;
					while (j < command.length && command[j] !== q) {
						if (q === '"' && command[j] === "\\" && j + 1 < command.length) {
							delim += command[j + 1];
							j += 2;
						} else {
							delim += command[j];
							j++;
						}
					}
					if (command[j] === q) j++;
					consumed = true;
					continue;
				}
				if (d === "$" && command[j + 1] === "'") {
					quoted = true;
					j += 2;
					while (j < command.length && command[j] !== "'") {
						if (command[j] === "\\" && j + 1 < command.length) {
							delim += command[j + 1];
							j += 2;
						} else {
							delim += command[j];
							j++;
						}
					}
					if (command[j] === "'") j++;
					consumed = true;
					continue;
				}
				if (d === "\\") {
					quoted = true;
					if (j + 1 < command.length) {
						delim += command[j + 1];
						j += 2;
					} else {
						j++;
					}
					consumed = true;
					continue;
				}
				if (/[\s;|&><()'"$`]/.test(d)) break;
				delim += d;
				j++;
				consumed = true;
			}
			if (consumed && delim !== "") {
				let lineEnd = command.indexOf("\n", i);
				if (lineEnd === -1) lineEnd = command.length;
				found.push({ delim, quoted, lineEnd });
			}
			i = j - 1;
			continue;
		}
	}
	const strip: Array<[number, number]> = [];
	const bodies: HeredocRange[] = [];
	const groups = new Map<number, Array<{ delim: string; quoted: boolean }>>();
	for (const { delim, quoted, lineEnd } of found) {
		const list = groups.get(lineEnd);
		if (list) list.push({ delim, quoted });
		else groups.set(lineEnd, [{ delim, quoted }]);
	}
	let searchPos = 0;
	for (const [lineEnd, docs] of groups) {
		if (lineEnd >= command.length || command[lineEnd] !== "\n") continue;
		let pos = Math.max(searchPos, lineEnd + 1);
		let ok = true;
		for (const { delim, quoted } of docs) {
			const bodyStart = pos;
			let cur = pos;
			let termContentEnd = -1;
			let termLineEnd = -1;
			while (cur <= command.length) {
				const nl = command.indexOf("\n", cur);
				const line = nl === -1 ? command.slice(cur) : command.slice(cur, nl);
				const contentEnd = nl === -1 ? command.length : nl;
				const lineEndIdx = nl === -1 ? command.length : nl + 1;
				if (line.trim() === delim) {
					termContentEnd = contentEnd;
					termLineEnd = lineEndIdx;
					break;
				}
				if (nl === -1) break;
				cur = nl + 1;
			}
			if (termContentEnd === -1) {
				bodies.push({ start: bodyStart, end: command.length, quoted });
				strip.push([lineEnd, command.length]);
				ok = false;
				break;
			}
			bodies.push({ start: bodyStart, end: termContentEnd, quoted });
			pos = termLineEnd;
		}
		if (!ok) break;
		strip.push([lineEnd, pos === lineEnd + 1 ? lineEnd : pos - 1]);
		searchPos = pos;
	}
	return { strip, bodies };
}

/** Splits on unquoted &&, ||, ;, |, |& and newlines (>| is a redirection); heredoc bodies stay attached. */
export function splitSegments(command: string): string[] {
	const protectedRanges = findHeredocRanges(command).strip;
	const isProtected = (pos: number): boolean => {
		for (const [s, e] of protectedRanges) if (pos >= s && pos < e) return true;
		return false;
	};
	const segs: string[] = [];
	let cur = "";
	let quote: string | null = null;
	let escaped = false;
	const push = () => {
		segs.push(cur);
		cur = "";
	};
	for (let i = 0; i < command.length; i++) {
		if (isProtected(i)) {
			cur += command[i];
			continue;
		}
		const c = command[i];
		if (escaped) {
			cur += c;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			cur += c;
			if (c === "'") quote = null;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			cur += c;
			if (c === "\\") {
				escaped = true;
				continue;
			}
			const end = quote === '"' ? '"' : "'";
			if (c === end) quote = null;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			cur += c;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			cur += c;
			continue;
		}
		if (c === "$" && command[i + 1] === "'") {
			quote = "$'";
			cur += c;
			cur += command[i + 1];
			i++;
			continue;
		}
		if (c === "\n" || c === ";") {
			push();
			if (c === ";" && command[i + 1] === ";") i++;
			continue;
		}
		if (c === "|") {
			if (i > 0 && command[i - 1] === ">") {
				cur += c;
				continue;
			}
			push();
			if (command[i + 1] === "|" || command[i + 1] === "&") i++;
			continue;
		}
		if (c === "&") {
			const prev = i > 0 ? command[i - 1] : "";
			const next = i + 1 < command.length ? command[i + 1] : "";
			if (prev === ">" || next === ">") {
				cur += c;
				continue;
			}
			push();
			if (next === "&") i++;
			continue;
		}
		cur += c;
	}
	push();
	return segs.map((s) => s.trim()).filter((s) => s.length > 0);
}

export interface WordToken {
	text: string;
	quoted: boolean;
}

/** Splits a segment into words; quoted spans ($'..', '..', "..") stay single tokens with quotes stripped. For NAME=value tokens, `quoted` only reflects quotes in the NAME= prefix so `FOO="a b"` still counts as an assignment. */
export function tokenizeWords(seg: string): WordToken[] {
	const toks: WordToken[] = [];
	let buf = "";
	let bufQuoted = false;
	let quoteInName = false;
	let hasAssignEquals = false;
	let quote: string | null = null;
	let escaped = false;
	const flush = () => {
		if (buf !== "") {
			const isAssign = hasAssignEquals && /^[A-Za-z_][A-Za-z0-9_]*=/.test(buf);
			toks.push({ text: buf, quoted: isAssign ? quoteInName : bufQuoted });
			buf = "";
			bufQuoted = false;
			quoteInName = false;
			hasAssignEquals = false;
		}
	};
	for (let i = 0; i < seg.length; i++) {
		const c = seg[i];
		if (escaped) {
			buf += c;
			if (c === "=") bufQuoted = true;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (c === "'") {
				quote = null;
				continue;
			}
			buf += c;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			if (c === "\\") {
				escaped = true;
				continue;
			}
			const end = quote === '"' ? '"' : "'";
			if (c === end) {
				quote = null;
				continue;
			}
			buf += c;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			bufQuoted = true;
			if (!hasAssignEquals) quoteInName = true;
			continue;
		}
		if (c === "$" && seg[i + 1] === "'") {
			quote = "$'";
			bufQuoted = true;
			if (!hasAssignEquals) quoteInName = true;
			i++;
			continue;
		}
		if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === ">" || c === "<") {
			flush();
			continue;
		}
		if (c === "=" && !hasAssignEquals && /^[A-Za-z_][A-Za-z0-9_]*$/.test(buf)) {
			hasAssignEquals = true;
		}
		buf += c;
	}
	flush();
	return toks;
}

/** One command substitution body: $(...), `...` or <(...) at top level of a segment. */
export interface SubstRange {
	start: number;
	end: number;
	body: string;
}

/** Index of the ")" closing the "(" at openIdx, quote-aware; -1 when unbalanced. */
export function matchCloseParen(s: string, openIdx: number): number {
	let depth = 0;
	let quote: string | null = null;
	let escaped = false;
	for (let i = openIdx; i < s.length; i++) {
		const c = s[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			if (c === "\\") {
				escaped = true;
				continue;
			}
			if (c === (quote === '"' ? '"' : "'")) quote = null;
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
		if (c === "$" && s[i + 1] === "'") {
			quote = "$'";
			i++;
			continue;
		}
		if (c === "(") depth++;
		else if (c === ")") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/** Index of the backtick closing the one at openIdx, backslash-aware; -1 when missing. */
export function closeBacktick(s: string, openIdx: number): number {
	let escaped = false;
	for (let j = openIdx + 1; j < s.length; j++) {
		const d = s[j];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (d === "\\") {
			escaped = true;
			continue;
		}
		if (d === "`") return j;
	}
	return -1;
}

/** Top-level $(...), backtick and <(...) spans; single quotes suppress them, double quotes still expand $() and backticks. Arithmetic $((...)) runs no command itself, so only command substitutions nested inside it are reported. */
export function findSubstitutions(s: string): SubstRange[] {
	const out: SubstRange[] = [];
	const pushArithmetic = (i: number): number => {
		const open = i + 1;
		const close = matchCloseParen(s, open);
		if (close === -1) {
			out.push({ start: i, end: s.length, body: s.slice(open + 1) });
			return s.length;
		}
		const base = i + 3;
		if (base < close - 1) {
			for (const r of findSubstitutions(s.slice(base, close - 1))) {
				out.push({ start: r.start + base, end: r.end + base, body: r.body });
			}
		}
		return close;
	};
	const pushParen = (i: number, open: number): number => {
		const close = matchCloseParen(s, open);
		if (close === -1) {
			out.push({ start: i, end: s.length, body: s.slice(open + 1) });
			return s.length;
		}
		out.push({ start: i, end: close + 1, body: s.slice(open + 1, close) });
		return close;
	};
	const pushTick = (i: number): number => {
		const close = closeBacktick(s, i);
		if (close === -1) {
			out.push({ start: i, end: s.length, body: s.slice(i + 1) });
			return s.length;
		}
		out.push({ start: i, end: close + 1, body: s.slice(i + 1, close) });
		return close;
	};
	let quote: string | null = null;
	let escaped = false;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			if (c === "\\") {
				escaped = true;
				continue;
			}
			if (c === (quote === '"' ? '"' : "'")) {
				quote = null;
				continue;
			}
			if (quote === '"' && c === "`") {
				i = pushTick(i);
				continue;
			}
			if (c === "$" && s[i + 1] === "(") {
				if (s[i + 2] === "(") i = pushArithmetic(i);
				else i = pushParen(i, i + 1);
				continue;
			}
			continue;
		}
		if (c === "\\") {
			escaped = true;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === "$" && s[i + 1] === "'") {
			quote = "$'";
			i++;
			continue;
		}
		if (c === "`") {
			i = pushTick(i);
			continue;
		}
		if (c === "$" && s[i + 1] === "(") {
			if (s[i + 2] === "(") i = pushArithmetic(i);
			else i = pushParen(i, i + 1);
			continue;
		}
		if (c === "<" && s[i + 1] === "(") {
			i = pushParen(i, i + 1);
			continue;
		}
	}
	return out;
}

/** Command substitutions in an unquoted heredoc body: quotes do not suppress expansion there, so `$(...)` and backticks are found literally (a backslash escapes them, `$((...))` is arithmetic and only nested substitutions inside it count). */
export function findHeredocBodySubstitutions(body: string): string[] {
	const out: string[] = [];
	let i = 0;
	while (i < body.length) {
		const c = body[i];
		if (c === "\\") {
			i += 2;
			continue;
		}
		if (c === "`") {
			const close = closeBacktick(body, i);
			if (close === -1) {
				out.push(body.slice(i + 1));
				break;
			}
			out.push(body.slice(i + 1, close));
			i = close + 1;
			continue;
		}
		if (c === "$" && body[i + 1] === "(") {
			const close = matchCloseParen(body, i + 1);
			if (close === -1) {
				out.push(body.slice(i + 2));
				break;
			}
			if (body[i + 2] === "(") {
				const base = i + 3;
				if (base < close - 1) out.push(...findHeredocBodySubstitutions(body.slice(base, close - 1)));
			} else {
				out.push(body.slice(i + 2, close));
			}
			i = close + 1;
			continue;
		}
		i++;
	}
	return out;
}

// ---------------------------------------------------------------------------
// parseBash: one lexical segment view, built only from the helpers above.
// ---------------------------------------------------------------------------

/** One word of a segment: `text` has quotes stripped, `quoted` mirrors tokenizeWords. */
export interface BashWord {
	text: string;
	quoted: boolean;
}

/**
 * One redirection of a segment: `op` is the operator (`>`, `>>`, `>|`, `<`,
 * `<<<`, `<>`, `&>`, `&>>`, `>&`, `<&`, with an optional `n` file-descriptor
 * prefix like `2>` or `2>&`), `target` is the redirect target with quotes
 * stripped. Heredoc markers (`<<`, `<<-`) are not redirects: they appear in
 * `heredocs`.
 */
export interface BashRedirect {
	op: string;
	target: string;
}

/**
 * One heredoc attached to a segment: `delim` is the delimiter with quotes
 * stripped, `quoted` is true when the delimiter was quoted (no expansion in
 * the body), `body` is the raw body text without the terminator line.
 */
export interface BashHeredoc {
	delim: string;
	quoted: boolean;
	body: string;
}

/** Lexical view of one `; && || | |& &` / newline segment. */
export interface BashSegment {
	/** The trimmed segment text, heredoc bodies included. */
	raw: string;
	/** Words with redirect operators/targets, heredoc markers and leading assignments removed. */
	words: BashWord[];
	/** Leading `NAME=value` words (unquoted name), in order. */
	assignments: BashWord[];
	/** Redirections in textual order. */
	redirects: BashRedirect[];
	/** Heredocs in marker order. */
	heredocs: BashHeredoc[];
	/**
	 * Inner command text of top-level `$(...)`, backtick and `<(...)` /
	 * `>(...)` spans (never `$((...))` arithmetic itself) plus `$(...)` /
	 * backtick spans of unquoted heredoc bodies, in textual order. Callers
	 * recurse into these themselves.
	 */
	substitutions: string[];
}

/** `s` with `ranges` replaced by spaces (length-preserving) so later scans ignore them. */
function blankRanges(s: string, ranges: SubstRange[]): string {
	const chars = s.split("");
	for (const r of ranges) {
		for (let i = Math.max(0, r.start); i < Math.min(chars.length, r.end); i++) chars[i] = " ";
	}
	return chars.join("");
}

/**
 * `>(...)` spans at the top level of `s` (findSubstitutions covers `$(...)`,
 * backticks and `<(...)` only). Quote rules mirror findSubstitutions: single
 * quotes suppress, double quotes are literal for `>(`. `skip` ranges
 * (already-found substitutions) are ignored so nested spans stay with their
 * outer body.
 */
function findGreaterProcessSubstitutions(s: string, skip: SubstRange[]): SubstRange[] {
	const masked = blankRanges(s, skip);
	const out: SubstRange[] = [];
	let quote: string | null = null;
	let escaped = false;
	for (let i = 0; i < masked.length; i++) {
		const c = masked[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			if (c === "\\") {
				escaped = true;
				continue;
			}
			if (c === (quote === '"' ? '"' : "'")) quote = null;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === "$" && masked[i + 1] === "'") {
			quote = "$'";
			i++;
			continue;
		}
		if (c === ">" && masked[i + 1] === "(") {
			const close = matchCloseParen(s, i + 1);
			if (close === -1) {
				out.push({ start: i, end: s.length, body: s.slice(i + 2) });
				break;
			}
			out.push({ start: i, end: close + 1, body: s.slice(i + 2, close) });
			i = close;
		}
	}
	return out;
}

/** Drops ranges strictly contained in an earlier range (a `<(...)` nested in a `>(...)` stays with its outer body; callers recurse). */
function dropNested(ranges: SubstRange[]): SubstRange[] {
	const sorted = [...ranges].sort((a, b) => a.start - b.start || b.end - a.end);
	const kept: SubstRange[] = [];
	for (const r of sorted) {
		const parent = kept[kept.length - 1];
		if (parent && r.start >= parent.start && r.end <= parent.end && (r.start > parent.start || r.end < parent.end)) continue;
		kept.push(r);
	}
	return kept;
}

/**
 * Heredoc markers (`<<` / `<<-` with the delimiter quoting) of a command in
 * textual order, using the same `<<` detection as findHeredocRanges (single
 * quotes suppress, `<<<` is a here-string, not a heredoc). Pairs with
 * findHeredocRanges bodies by index: both scan the same string the same way,
 * except a trailing marker without a newline has no body and is dropped when
 * zipping.
 */
function findHeredocMarkers(command: string): Array<{ delim: string; quoted: boolean }> {
	const markers: Array<{ delim: string; quoted: boolean }> = [];
	let quote: string | null = null;
	let escaped = false;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			if (c === "\\") {
				escaped = true;
				continue;
			}
			const end = quote === '"' ? '"' : "'";
			if (c === end) quote = null;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === "$" && command[i + 1] === "'") {
			quote = "$'";
			i++;
			continue;
		}
		if (c === "<" && command[i + 1] === "<") {
			const m = parseMarkerAt(command, i);
			if (m) markers.push({ delim: m.delim, quoted: m.quoted });
			i = (m ? m.end : i + 2) - 1;
			continue;
		}
	}
	return markers;
}

/**
 * Heredoc marker at `s[i] === "<"` (`<<`): delimiter with quotes stripped,
 * whether it was quoted, and the index past the delimiter. Null when no
 * delimiter follows. Same detection as findHeredocRanges.
 */
function parseMarkerAt(s: string, i: number): { delim: string; quoted: boolean; end: number } | null {
	let j = i + 2;
	if (s[j] === "-") j++;
	while (s[j] === " " || s[j] === "\t") j++;
	let delim = "";
	let quoted = false;
	let consumed = false;
	while (j < s.length) {
		const d = s[j];
		if (d === "'" || d === '"') {
			quoted = true;
			const q = d;
			j++;
			while (j < s.length && s[j] !== q) {
				if (q === '"' && s[j] === "\\" && j + 1 < s.length) {
					delim += s[j + 1];
					j += 2;
				} else {
					delim += s[j];
					j++;
				}
			}
			if (s[j] === q) j++;
			consumed = true;
			continue;
		}
		if (d === "$" && s[j + 1] === "'") {
			quoted = true;
			j += 2;
			while (j < s.length && s[j] !== "'") {
				if (s[j] === "\\" && j + 1 < s.length) {
					delim += s[j + 1];
					j += 2;
				} else {
					delim += s[j];
					j++;
				}
			}
			if (s[j] === "'") j++;
			consumed = true;
			continue;
		}
		if (d === "\\") {
			quoted = true;
			if (j + 1 < s.length) {
				delim += s[j + 1];
				j += 2;
			} else {
				j++;
			}
			consumed = true;
			continue;
		}
		if (/[\s;|&><()'"$`]/.test(d)) break;
		delim += d;
		j++;
		consumed = true;
	}
	if (!consumed || delim === "") return null;
	return { delim, quoted, end: j };
}

/**
 * Target word after a redirect operator: quotes stripped, backslash escapes
 * kept literal. Stops at whitespace, shell metacharacters, or masked
 * (substitution) spans.
 */
function readTarget(core: string, masked: boolean[], j: number): { target: string; end: number } {
	let p = j;
	while (p < core.length && (core[p] === " " || core[p] === "\t")) p++;
	if (p >= core.length || masked[p]) return { target: "", end: p };
	if (core[p] === "'" || core[p] === '"') {
		const q = core[p];
		let k = p + 1;
		let t = "";
		while (k < core.length && core[k] !== q) {
			if (q === '"' && core[k] === "\\" && k + 1 < core.length) {
				t += core[k + 1];
				k += 2;
			} else {
				t += core[k];
				k++;
			}
		}
		if (core[k] === q) k++;
		return { target: t, end: k };
	}
	if (core[p] === "$" && core[p + 1] === "'") {
		let k = p + 2;
		let t = "";
		while (k < core.length && core[k] !== "'") {
			if (core[k] === "\\" && k + 1 < core.length) {
				t += core[k + 1];
				k += 2;
			} else {
				t += core[k];
				k++;
			}
		}
		if (core[k] === "'") k++;
		return { target: t, end: k };
	}
	let k = p;
	let t = "";
	while (k < core.length && !masked[k]) {
		const ch = core[k];
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "<" || ch === ">") break;
		if (ch === "'" || ch === '"') {
			const q = ch;
			k++;
			while (k < core.length && !masked[k] && core[k] !== q) {
				if (q === '"' && core[k] === "\\" && k + 1 < core.length) {
					t += core[k + 1];
					k += 2;
				} else {
					t += core[k];
					k++;
				}
			}
			if (core[k] === q) k++;
			continue;
		}
		if (ch === "\\" && k + 1 < core.length && !masked[k + 1]) {
			t += core[k + 1];
			k += 2;
			continue;
		}
		t += ch;
		k++;
	}
	return { target: t, end: k };
}

/** True for `[A-Za-z0-9_]`: digits after such a char belong to a word, not to an `n>` file-descriptor prefix. */
function isWordChar(ch: string): boolean {
	return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_";
}

/**
 * Redirects of one segment head (heredoc bodies already stripped,
 * substitutions in `subs` skipped): operators, targets and heredoc markers
 * are blanked out of `clean` so tokenizeWords sees words only.
 */
function parseHead(core: string, subs: SubstRange[]): { redirects: BashRedirect[]; clean: string } {
	const masked = new Array<boolean>(core.length).fill(false);
	for (const r of subs) {
		for (let i = Math.max(0, r.start); i < Math.min(core.length, r.end); i++) masked[i] = true;
	}
	const blank = core.split("");
	const redirects: BashRedirect[] = [];
	let quote: string | null = null;
	let escaped = false;
	let i = 0;
	const erase = (from: number, to: number): void => {
		for (let k = from; k < to; k++) blank[k] = " ";
	};
	while (i < core.length) {
		if (masked[i]) {
			blank[i] = " ";
			i++;
			continue;
		}
		const c = core[i];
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
		if (c === "$" && core[i + 1] === "'") {
			quote = "$'";
			i += 2;
			continue;
		}
		if (c === "<") {
			if (core[i + 1] === "<" && core[i + 2] === "<") {
				const t = readTarget(core, masked, i + 3);
				redirects.push({ op: "<<<", target: t.target });
				erase(i, t.end);
				i = t.end;
				continue;
			}
			if (core[i + 1] === "<") {
				const m = parseMarkerAt(core, i);
				const end = m ? m.end : i + 2;
				erase(i, end);
				i = end;
				continue;
			}
			let op = "<";
			let p = i + 1;
			if (core[p] === "&") {
				op = "<&";
				p++;
			} else if (core[p] === ">") {
				op = "<>";
				p++;
			}
			const t = readTarget(core, masked, p);
			redirects.push({ op, target: t.target });
			erase(i, t.end);
			i = t.end;
			continue;
		}
		if (c === ">") {
			if (core[i + 1] === "(") {
				i++;
				continue;
			}
			let op = ">";
			let p = i + 1;
			if (core[p] === ">") {
				op = ">>";
				p++;
			} else if (core[p] === "|") {
				op = ">|";
				p++;
			} else if (core[p] === "&") {
				op = ">&";
				p++;
			}
			const t = readTarget(core, masked, p);
			redirects.push({ op, target: t.target });
			erase(i, t.end);
			i = t.end;
			continue;
		}
		if (c === "&" && core[i + 1] === ">" && !masked[i + 1]) {
			let op = "&>";
			let p = i + 2;
			if (core[p] === ">") {
				op = "&>>";
				p++;
			}
			const t = readTarget(core, masked, p);
			redirects.push({ op, target: t.target });
			erase(i, t.end);
			i = t.end;
			continue;
		}
		if (c >= "0" && c <= "9" && (i === 0 || !isWordChar(core[i - 1]))) {
			let p = i;
			while (p < core.length && core[p] >= "0" && core[p] <= "9" && !masked[p]) p++;
			if (p >= core.length || masked[p]) {
				i++;
				continue;
			}
			const fd = core.slice(i, p);
			const n0 = core[p];
			const n1 = core[p + 1];
			const n2 = core[p + 2];
			let op: string | null = null;
			let q = p;
			if (n0 === ">" && n1 === "&") {
				op = fd + ">&";
				q = p + 2;
			} else if (n0 === ">" && n1 === ">") {
				op = fd + ">>";
				q = p + 2;
			} else if (n0 === ">" && n1 === "|") {
				op = fd + ">|";
				q = p + 2;
			} else if (n0 === ">") {
				op = fd + ">";
				q = p + 1;
			} else if (n0 === "<" && n1 === "&") {
				op = fd + "<&";
				q = p + 2;
			} else if (n0 === "<" && n1 === "<" && n2 === "<") {
				op = fd + "<<<";
				q = p + 3;
			} else if (n0 === "<" && n1 === "<") {
				const m = parseMarkerAt(core, p);
				const end = m ? m.end : p + 2;
				erase(i, end);
				i = end;
				continue;
			} else if (n0 === "<") {
				op = fd + "<";
				q = p + 1;
			}
			if (op === null) {
				i++;
				continue;
			}
			const t = readTarget(core, masked, q);
			redirects.push({ op, target: t.target });
			erase(i, t.end);
			i = t.end;
			continue;
		}
		i++;
	}
	return { redirects, clean: blank.join("") };
}

/** Body text of one heredoc range: the range ends with the terminator line, so drop that last line when it trims to the delimiter (an unterminated body has no terminator and is kept whole). */
function stripTerminatorLine(full: string, delim: string): string {
	const idx = full.lastIndexOf("\n");
	const last = idx === -1 ? full : full.slice(idx + 1);
	if (last.trim() !== delim) return full;
	return idx === -1 ? "" : full.slice(0, idx);
}

/** Lexical view of one trimmed segment. `raw` keeps heredoc bodies attached. */
function parseSegment(raw: string): BashSegment {
	const docs = findHeredocRanges(raw);
	let core = raw;
	if (docs.strip.length > 0) {
		// Strip ends are exclusive but stop one char early when the
		// terminator is the last line (the trailing "\n" split point is
		// missing there); extend over the terminator's final char so it never
		// leaks into words.
		let out = "";
		let pos = 0;
		for (const [s, e] of docs.strip) {
			const end = e < raw.length && raw[e] !== "\n" ? e + 1 : e;
			out += raw.slice(pos, s);
			pos = end;
		}
		out += raw.slice(pos);
		core = out;
	}
	const headSubs = findSubstitutions(core);
	const allSubs = dropNested([...headSubs, ...findGreaterProcessSubstitutions(core, headSubs)]);
	const substitutions = allSubs.map((r) => r.body);
	const markers = findHeredocMarkers(raw);
	const count = Math.min(markers.length, docs.bodies.length);
	const heredocs: BashHeredoc[] = [];
	for (let j = 0; j < count; j++) {
		const body = stripTerminatorLine(raw.slice(docs.bodies[j].start, docs.bodies[j].end), markers[j].delim);
		heredocs.push({ delim: markers[j].delim, quoted: markers[j].quoted, body });
		if (!docs.bodies[j].quoted) substitutions.push(...findHeredocBodySubstitutions(body));
	}
	const head = parseHead(core, allSubs);
	const toks = tokenizeWords(head.clean);
	const assignments: BashWord[] = [];
	const words: BashWord[] = [];
	let k = 0;
	while (k < toks.length && !toks[k].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[k].text)) {
		assignments.push({ text: toks[k].text, quoted: toks[k].quoted });
		k++;
	}
	for (; k < toks.length; k++) words.push({ text: toks[k].text, quoted: toks[k].quoted });
	return { raw, words, assignments, redirects: head.redirects, heredocs, substitutions };
}

/**
 * Removes shell line continuations for the parseBash path only: an unquoted
 * backslash immediately followed by a newline is deleted entirely, joining
 * the words/lines. Single-quoted spans keep both characters and heredoc
 * bodies are copied verbatim; double quotes and $'..' still strip the pair
 * (staying inside the quote). Escaped backslashes (`\\` + newline) do not
 * count: the first backslash escapes the second, so the newline stays.
 */
function stripLineContinuationsForParseBash(command: string, bodies: HeredocRange[]): string {
	const sorted = [...bodies].sort((a, b) => a.start - b.start);
	const isInBody = (pos: number): boolean => {
		for (const b of sorted) {
			if (pos >= b.start && pos < b.end) return true;
			if (b.start > pos) break;
		}
		return false;
	};
	let out = "";
	let quote: string | null = null;
	let escaped = false;
	let i = 0;
	while (i < command.length) {
		if (isInBody(i)) {
			out += command[i];
			i++;
			continue;
		}
		const c = command[i];
		if (escaped) {
			out += c;
			escaped = false;
			i++;
			continue;
		}
		if (quote === "'") {
			out += c;
			if (c === "'") quote = null;
			i++;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			if (c === "\\") {
				const n1 = command[i + 1];
				const n2 = command[i + 2];
				if (n1 === "\n") {
					i += 2;
					continue;
				}
				if (n1 === "\r" && n2 === "\n") {
					i += 3;
					continue;
				}
				out += c;
				escaped = true;
				i++;
				continue;
			}
			out += c;
			const end = quote === '"' ? '"' : "'";
			if (c === end) quote = null;
			i++;
			continue;
		}
		if (c === "\\") {
			const n1 = command[i + 1];
			const n2 = command[i + 2];
			if (n1 === "\n") {
				i += 2;
				continue;
			}
			if (n1 === "\r" && n2 === "\n") {
				i += 3;
				continue;
			}
			out += c;
			escaped = true;
			i++;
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
		if (c === "$" && command[i + 1] === "'") {
			quote = "$'";
			out += c;
			out += command[i + 1];
			i += 2;
			continue;
		}
		out += c;
		i++;
	}
	return out;
}

/**
 * Lexically splits a bash command into segments (on unquoted `;`, `&&`, `||`,
 * `|`, `|&`, `&` and newlines; heredoc bodies stay attached to their segment
 * and backslash-newline continues the segment) and describes each segment's
 * words, leading assignments, redirects, heredocs and substitutions.
 *
 * This is a lexical parse only: no expansion (`$x`, globs, `~`), no aliases,
 * no probing the machine. `words` excludes redirect operators and their
 * targets, heredoc markers and leading `NAME=value` assignments (those go in
 * `assignments`). `substitutions` holds the inner command text of top-level
 * `$(...)`, backtick and `<(...)` / `>(...)` spans (never `$((...))`
 * arithmetic itself) plus `$(...)` / backtick spans of unquoted heredoc
 * bodies; callers recurse into them themselves.
 */
export function parseBash(command: string): BashSegment[] {
	if (typeof command !== "string") return [];
	const bodies = findHeredocRanges(command).bodies;
	const stripped = stripLineContinuationsForParseBash(command, bodies);
	return splitSegments(stripped).map((raw) => parseSegment(raw));
}
