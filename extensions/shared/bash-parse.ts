/**
 * Shared bash parsing layer — bash 해석 (GLOSSARY.md): the shell PARSING
 * layer extracted from extensions/xiegent-guard/gate/gate.ts so other extensions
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
	/**
	 * Set only when true: the delimiter word used `$'...'` or `$"..."`
	 * quoting, so the delimiter this lexical parse computes is not
	 * certainly the one bash uses (ANSI-C escapes decode, $"..." is
	 * locale-translated). Safety checks must fail closed. Absent (not
	 * false) otherwise so range shapes stay stable.
	 */
	uncertain?: boolean;
	/**
	 * Set only when true: no line closes the body, so it runs to the end of
	 * the command. Absent (not false) otherwise, like `uncertain`.
	 */
	unterminated?: boolean;
}

/** Heredoc spans of a command: `strip` ranges plus per-body ranges (see findHeredocRanges). */
export interface HeredocRanges {
	strip: Array<[number, number]>;
	bodies: HeredocRange[];
}

/** One heredoc marker of a command at the code level (not inside a quote or another body), with the index of its `<<` and past its delimiter. */
interface ScannedMarker {
	at: number;
	end: number;
	delim: string;
	quoted: boolean;
	uncertain: boolean;
	/** Inside a `$(...)`, `<(...)`, `>(...)` or backtick substitution. */
	nested: boolean;
	/** Inside a substitution opened within double quotes (`"$(cat <<'EOF' ...)"`), which the older scan did not read. */
	inQuotedSub: boolean;
	/** For a marker directly inside a `$(`: the index right after that `$(`. */
	frameStart?: number;
}

/** A body together with the index (in `markers`) of the marker it belongs to. */
interface ScannedBody extends HeredocRange {
	marker: number;
}

interface HeredocScan {
	markers: ScannedMarker[];
	strip: Array<[number, number]>;
	bodies: ScannedBody[];
}

type ScanFrame = { kind: "$(" | "<("; depth: number; start: number };

/** `$((1<<2))`, `((x <<= 1))`: arithmetic that ends on its line. With a quote or an escape (`((echo \)) )` is a subshell) it is not taken for one. */
const ARITHMETIC_RE = /\$?\(\((?:[^()\n'"`\\]|\((?:[^()\n'"`\\]|\((?:[^()\n'"`\\]|\([^()\n'"`\\]*\))*\))*\))*\)\)/y;

/**
 * One pass over a command that finds its heredoc markers and bodies the way bash reads them (agy #204):
 * - A marker counts only at the code level: not in a quote, not in a comment, not inside another body. Once the
 *   line of a marker ends (an unquoted, unescaped newline), its bodies are read to their closing lines and the scan
 *   goes on after them, so a `<<'X'` example or a lone `'` (`don't`) inside a body is data, never a marker or a quote.
 * - `$(...)`, `<(...)`, `>(...)` and backticks are code again, inside double quotes too
 *   (`git commit -m "$(cat <<'EOF' ... EOF)"`); their markers are `nested`, and their end returns to the text around them.
 * - A body with no closing line runs to the end of the command (`unterminated`), and nothing after it is read.
 */
function scanHeredocs(command: string): HeredocScan {
	const markers: ScannedMarker[] = [];
	const strip: Array<[number, number]> = [];
	const bodies: ScannedBody[] = [];
	// Only a `<<` opens a marker, and with no marker nothing is pending, stripped or a body: the scan below finds nothing.
	if (!command.includes("<<")) return { markers, strip, bodies };
	// Markers of the current line still waiting for their bodies.
	let pending: number[] = [];
	// Transient single-quote states; double quotes, backticks and substitution frames are a stack.
	let quote: "'" | "$'" | null = null;
	const stack: Array<'"' | "`" | ScanFrame> = [];
	// Arithmetic being read, with the stack height at its start: a `<<` at that height is a shift, one in a `$(...)` inside it opens a heredoc.
	const arithmetic: Array<{ end: number; height: number }> = [];
	let escaped = false;
	let atWordStart = true;
	const inArithmetic = (i: number): boolean => {
		while (arithmetic.length > 0 && arithmetic[arithmetic.length - 1].end <= i) arithmetic.pop();
		return arithmetic.length > 0 && arithmetic[arithmetic.length - 1].height === stack.length;
	};
	const openFrame = (kind: "$(" | "<(", start: number) => {
		stack.push({ kind, depth: 0, start });
	};
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (escaped) {
			escaped = false;
			atWordStart = false;
			continue;
		}
		if (quote === "'") {
			if (c === "'") quote = null;
			atWordStart = false;
			continue;
		}
		if (quote === "$'") {
			if (c === "\\") escaped = true;
			else if (c === "'") quote = null;
			continue;
		}
		const top = stack[stack.length - 1];
		if (top === '"') {
			if (c === "\\") escaped = true;
			else if (c === '"') stack.pop();
			else if (c === "`") stack.push("`");
			else if (c === "$" && command[i + 1] === "(" && command[i + 2] !== "(") {
				openFrame("$(", i + 2);
				i++;
				atWordStart = true;
			}
			continue;
		}
		// Code level: the top of the command, or inside a substitution.
		if (c === "\n" && pending.length > 0) {
			const lineEnd = i;
			const inSubstitution = top !== undefined && top !== "`";
			let pos = i + 1;
			for (const m of pending) {
				const { delim, quoted, uncertain } = markers[m];
				const bodyStart = pos;
				let cur = pos;
				let termContentEnd = -1;
				let termLineEnd = -1;
				while (cur <= command.length) {
					const nl = command.indexOf("\n", cur);
					const line = nl === -1 ? command.slice(cur) : command.slice(cur, nl);
					if (line.trim() === delim) {
						termContentEnd = nl === -1 ? command.length : nl;
						termLineEnd = nl === -1 ? command.length : nl + 1;
						break;
					}
					// `$(cat <<EOF ... EOF)`: bash ends the text in front of that bracket too.
					const word = inSubstitution && delim !== "" ? line.length - line.replace(/^\t+/, "").length : -1;
					if (word >= 0 && line.startsWith(delim, word) && /^[ \t]*\)/.test(line.slice(word + delim.length))) {
						termContentEnd = cur + word + delim.length;
						termLineEnd = termContentEnd;
						break;
					}
					if (nl === -1) break;
					cur = nl + 1;
				}
				if (termContentEnd === -1) {
					const range: ScannedBody = { start: bodyStart, end: command.length, quoted, marker: m };
					if (uncertain) range.uncertain = true;
					range.unterminated = true;
					bodies.push(range);
					strip.push([lineEnd, command.length]);
					return { markers, strip, bodies };
				}
				const range: ScannedBody = { start: bodyStart, end: termContentEnd, quoted, marker: m };
				if (uncertain) range.uncertain = true;
				bodies.push(range);
				pos = termLineEnd;
			}
			strip.push([lineEnd, pos === lineEnd + 1 ? lineEnd : command[pos - 1] === "\n" || pos === command.length ? pos - 1 : pos]);
			pending = [];
			// Go on after the last closing line, at the start of a line.
			i = pos - 1;
			atWordStart = true;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			atWordStart = false;
			continue;
		}
		if (c === "'") {
			quote = "'";
			atWordStart = false;
			continue;
		}
		if (c === '"') {
			stack.push('"');
			atWordStart = false;
			continue;
		}
		if (c === "$" && command[i + 1] === "'") {
			quote = "$'";
			i++;
			atWordStart = false;
			continue;
		}
		if (c === "#" && atWordStart) {
			const nl = command.indexOf("\n", i);
			if (nl === -1) break;
			i = nl - 1;
			continue;
		}
		if (c === "`") {
			if (top === "`") stack.pop();
			else stack.push("`");
			atWordStart = true;
			continue;
		}
		if (command[i + 1] === "(" && (c === "(" || (c === "$" && command[i + 2] === "("))) {
			ARITHMETIC_RE.lastIndex = i;
			const m = ARITHMETIC_RE.exec(command);
			if (m !== null) arithmetic.push({ end: i + m[0].length, height: stack.length });
			else if (c === "$") arithmetic.length = 0; // `$((a) b)` is a substitution
		}
		if (c === "$" && command[i + 1] === "(" && command[i + 2] !== "(") {
			openFrame("$(", i + 2);
			i++;
			atWordStart = true;
			continue;
		}
		if ((c === "<" || c === ">") && command[i + 1] === "(" && !inArithmetic(i)) {
			openFrame("<(", i + 2);
			i++;
			atWordStart = true;
			continue;
		}
		if (top !== undefined && top !== "`") {
			if (c === "(") top.depth++;
			else if (c === ")") {
				if (top.depth === 0) {
					stack.pop();
					atWordStart = false;
					continue;
				}
				top.depth--;
			}
		}
		if (c === "<" && command[i + 1] === "<") {
			if (inArithmetic(i)) {
				i++;
				atWordStart = false;
				continue;
			}
			const m = parseMarkerAt(command, i);
			if (m) {
				pending.push(markers.length);
				const marker: ScannedMarker = {
					at: i,
					end: m.end,
					delim: m.delim,
					quoted: m.quoted,
					uncertain: m.uncertain,
					nested: stack.some((s) => s !== '"'),
					inQuotedSub: stack.includes('"'),
				};
				if (top !== undefined && top !== "`" && top.kind === "$(") marker.frameStart = top.start;
				markers.push(marker);
			}
			i = (m ? m.end : i + 2) - 1;
			atWordStart = false;
			continue;
		}
		atWordStart = c === " " || c === "\t" || c === "\n" || c === "\r" || c === ";" || c === "|" || c === "&" || c === "(" || c === "<" || c === ">";
	}
	return { markers, strip, bodies };
}

/**
 * The scan as the older scan saw it, for the callers that place and strip bodies (splitSegments, parseSegment) and
 * the exported finders: a marker inside a substitution opened within double quotes is left out with its body (those
 * bodies stay in the substitution text, which callers parse again), the rest is the same.
 */
function visibleHeredocs(command: string): HeredocScan {
	const scan = scanHeredocs(command);
	if (!scan.markers.some((m) => m.inQuotedSub)) return scan;
	const keep = scan.markers.map((m) => !m.inQuotedSub);
	const renumber = new Map<number, number>();
	const markers: ScannedMarker[] = [];
	for (const [idx, m] of scan.markers.entries()) {
		if (!keep[idx]) continue;
		renumber.set(idx, markers.length);
		markers.push(m);
	}
	const bodies: ScannedBody[] = [];
	const strip: Array<[number, number]> = [];
	for (const b of scan.bodies) if (keep[b.marker]) bodies.push({ ...b, marker: renumber.get(b.marker) as number });
	// A strip holds the bodies of one line; it stays when one of them is kept, cut to start at the line break (a kept
	// body never shares a line with a left-out one in a way the older scan read differently enough to matter here).
	for (const [s, e] of scan.strip) if (bodies.some((b) => b.start > s && b.start <= e + 1)) strip.push([s, e]);
	return { markers, strip, bodies };
}

/** Heredoc spans in a command: `strip` ranges (marker line through terminator) to keep attached to their segment and cut before checks, plus per-body ranges with the delimiter's quoting. */
export function findHeredocRanges(command: string): HeredocRanges {
	const { strip, bodies } = visibleHeredocs(command);
	return {
		strip,
		bodies: bodies.map(({ start, end, quoted, uncertain, unterminated }) => {
			const range: HeredocRange = { start, end, quoted };
			if (uncertain === true) range.uncertain = true;
			if (unterminated === true) range.unterminated = true;
			return range;
		}),
	};
}

/**
 * Closed heredoc bodies of a command that are the stdin of the command that opened them and nothing else (agy #204):
 * a body at the top of the command (bash reads it as that command's stdin; parseBash with `bodiesToOpener` puts it
 * there), and the body of `$(cat <<'X' ... X)`, a quoted body whose substitution is that `cat` alone (its text becomes
 * a word, as in `git commit -m "$(cat <<'EOF' ... EOF)"`). Left out: a body with no closing line, a `$'...'`/`$"..."`
 * delimiter, and a body inside any other substitution.
 */
export function findOpenerHeredocBodies(command: string): Array<{ start: number; end: number }> {
	const scan = scanHeredocs(command);
	const out: Array<{ start: number; end: number }> = [];
	for (const b of scan.bodies) {
		if (b.unterminated === true || b.uncertain === true) continue;
		const m = scan.markers[b.marker];
		if (m.nested) {
			if (!m.quoted || m.frameStart === undefined) continue;
			// `$(cat <<'X'`: only `cat` before the marker, nothing after the delimiter on its line, and `)` right after the closing line.
			if (command.slice(m.frameStart, m.at).trim() !== "cat") continue;
			const lineEnd = command.indexOf("\n", m.end);
			if (lineEnd === -1 || command.slice(m.end, lineEnd).trim() !== "" || b.start !== lineEnd + 1) continue;
			if (!/^\s*\)/.test(command.slice(b.end))) continue;
		}
		out.push({ start: b.start, end: b.end });
	}
	return out;
}

/** How splitSegments places heredoc bodies. */
export interface SplitOptions {
	/**
	 * Attach each heredoc body to the segment that holds its `<<` (agy #204): in `bash <<'EOF' && echo ok` the body is the
	 * stdin of `bash`, not words of `echo ok`; in `cat <<'EOF' | tee f` it is the stdin of `cat`, not file names for `tee`.
	 * Off (the default), a body stays with the last segment of the line that opened it. A body whose marker the split does
	 * not see at its own level (inside a substitution it skips) keeps the default placement.
	 */
	bodiesToOpener?: boolean;
}

/** Splits on unquoted &&, ||, ;, |, |& and newlines (>| is a redirection); heredoc bodies stay attached (see SplitOptions for which segment). Separators inside `$(...)`, `<(...)`, `>(...)` and backtick substitutions are not boundaries (callers recurse into the bodies); an unbalanced substitution keeps the rest of the command in this segment (fail-closed). Plain `( ... )` subshells and `{ ...; }` groups still split. */
export function splitSegments(command: string, opts: SplitOptions = {}): string[] {
	const scan = visibleHeredocs(command);
	const protectedRanges = scan.strip;
	const hasProtected = protectedRanges.length > 0;
	const toOpener = opts.bodiesToOpener === true && (hasProtected || scan.markers.length > 0);
	const isProtected = (pos: number): boolean => {
		for (const [s, e] of protectedRanges) if (pos >= s && pos < e) return true;
		return false;
	};
	// bodiesToOpener: the segment index each marker was seen in, and the body texts (closing line included) to add to each segment.
	const markerAt = toOpener ? new Map<number, number>() : undefined;
	if (markerAt !== undefined) {
		for (const [idx, m] of scan.markers.entries()) markerAt.set(m.at, idx);
	}
	const ownerOf = toOpener ? new Map<number, number>() : undefined;
	const attached = toOpener ? new Map<number, string[]>() : undefined;
	const segs: string[] = [];
	let segStart = 0;
	let quote: string | null = null;
	let escaped = false;
	let escapedAt = -1;
	let atWordStart = true;
	const pushAt = (endIdx: number) => {
		if (toOpener) {
			segs.push(command.slice(segStart, endIdx));
		} else {
			const trimmed = command.slice(segStart, endIdx).trim();
			if (trimmed.length > 0) segs.push(trimmed);
		}
		atWordStart = true;
	};
	for (let i = 0; i < command.length; i++) {
		if (toOpener && quote === null && !escaped) {
			const marker = markerAt!.get(i);
			if (marker !== undefined) ownerOf!.set(marker, segs.length);
			const strip = hasProtected ? protectedRanges.find(([s]) => s === i) : undefined;
			if (strip !== undefined) {
				const [s, e] = strip;
				const own = scan.bodies.filter((b) => b.start > s && b.start <= e + 1);
				if (own.length > 0 && own.every((b) => ownerOf!.has(b.marker))) {
					for (const b of own) {
						const at = ownerOf!.get(b.marker) as number;
						const list = attached!.get(at) ?? [];
						list.push(command.slice(b.start, b.end));
						attached!.set(at, list);
					}
					// The line break that opened the bodies ends this segment; the text after the closing line goes on. A strip
					// stops one character early when the closing line ends the command, so its last character is skipped too.
					pushAt(i);
					const nextI = e < command.length && command[e] !== "\n" ? e + 1 : e;
					segStart = nextI;
					i = nextI - 1;
					continue;
				}
			}
		}
		if (hasProtected && isProtected(i)) continue;
		const c = command[i];
		if (escaped) {
			escaped = false;
			escapedAt = i;
			atWordStart = false;
			continue;
		}
		if (quote === "'") {
			const close = command.indexOf("'", i);
			if (close === -1) {
				i = command.length;
				break;
			}
			i = close;
			quote = null;
			atWordStart = false;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			// Inside double quotes `$(...)` and backticks still expand and their inner quotes restart, so skip the whole body (as findSubstitutions does); $'..' expands nothing. `<(`/`>(` are literal here.
			if (quote === '"' && c === "$" && command[i + 1] === "(") {
				const close = matchCloseParen(command, i + 1);
				if (close === -1) break;
				i = close;
				continue;
			}
			if (quote === '"' && c === "`") {
				const close = closeBacktick(command, i);
				if (close === -1) break;
				i = close;
				continue;
			}
			if (c === "\\") {
				escaped = true;
				continue;
			}
			const end = quote === '"' ? '"' : "'";
			if (c === end) {
				quote = null;
				continue;
			}
			if (!hasProtected && !toOpener) {
				if (quote === '"') {
					let j = i + 1;
					while (j < command.length) {
						const cc = command.charCodeAt(j);
						if (cc === 34 || cc === 92 || cc === 36 || cc === 96) break;
						j++;
					}
					i = j - 1;
				} else {
					let j = i + 1;
					while (j < command.length) {
						const cc = command.charCodeAt(j);
						if (cc === 39 || cc === 92) break;
						j++;
					}
					i = j - 1;
				}
			}
			continue;
		}
		if (c === "\\") {
			escaped = true;
			atWordStart = false;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			atWordStart = false;
			continue;
		}
		if (c === "$" && command[i + 1] === "'") {
			quote = "$'";
			i++;
			atWordStart = false;
			continue;
		}
		if ((c === "$" || c === "<" || c === ">") && command[i + 1] === "(") {
			const close = matchCloseParen(command, i + 1);
			if (close === -1) break;
			i = close;
			atWordStart = false;
			continue;
		}
		if (c === "`") {
			const close = closeBacktick(command, i);
			if (close === -1) break;
			i = close;
			atWordStart = false;
			continue;
		}
		if (c === "#" && atWordStart) {
			const nl = command.indexOf("\n", i);
			if (nl === -1) break;
			i = nl - 1;
			continue;
		}
		if (c === "\n" || c === ";") {
			pushAt(i);
			if (c === ";" && command[i + 1] === ";") i++;
			segStart = i + 1;
			continue;
		}
		if (c === "|") {
			if (i > 0 && command[i - 1] === ">") {
				atWordStart = true;
				continue;
			}
			pushAt(i);
			if (command[i + 1] === "|" || command[i + 1] === "&") i++;
			segStart = i + 1;
			continue;
		}
		if (c === "&") {
			const prev = i > 0 && escapedAt !== i - 1 ? command[i - 1] : "";
			const next = i + 1 < command.length ? command[i + 1] : "";
			// (`<&-` and `<&3` are one redirect, as `>&2` is; the `<` of `\<&` is data.)
			if (prev === ">" || prev === "<" || next === ">") {
				atWordStart = true;
				continue;
			}
			pushAt(i);
			if (next === "&") i++;
			segStart = i + 1;
			continue;
		}
		atWordStart = c === " " || c === "\t" || c === "\r" || c === "(" || c === "<" || c === ">";
		if (!hasProtected && !toOpener) {
			// Fast inner run over plain non-special characters (letters, digits, punctuation outside shell operators/quotes).
			let j = i + 1;
			while (j < command.length) {
				const cc = command.charCodeAt(j);
				// Stop on control/whitespace (\t=9,\n=10,\r=13,space=32), quotes ("=34,'=39,`=96), comment (#=35),
				// operators ($=36,&=38,(=40,;=59,<=60,>=62,\=92,|=124).
				if (
					cc <= 36 ||
					cc === 38 ||
					cc === 39 ||
					cc === 40 ||
					cc === 59 ||
					cc === 60 ||
					cc === 62 ||
					cc === 92 ||
					cc === 96 ||
					cc === 124
				) {
					break;
				}
				j++;
			}
			if (j > i + 1) {
				atWordStart = false;
				i = j - 1;
			}
		}
	}
	pushAt(command.length);
	if (!toOpener) return segs;
	return segs
		.map((s, idx) => {
			const bodies = attached!.get(idx);
			return bodies === undefined ? s.trim() : [s.trim(), ...bodies].join("\n");
		})
		.filter((s) => s.length > 0);
}

export interface WordToken {
	text: string;
	quoted: boolean;
	/**
	 * Set only when true: some ANSI-C escape in the word has no single
	 * certain decoding (see AnsiCDecode). Safety checks must fail
	 * closed. Absent (not false) otherwise so word shapes stay stable.
	 */
	uncertain?: boolean;
}

/** Splits a segment into words; quoted spans ($'..', '..', "..") stay single tokens with quotes stripped. ANSI-C content is decoded with
 * decodeAnsiC (the value bash passes on); a word whose escapes cannot be
 * decoded with certainty carries `uncertain`. For NAME=value tokens, `quoted` only reflects quotes in the NAME= prefix so `FOO="a b"` still counts as an assignment. */
export function tokenizeWords(seg: string, keepEmptyQuoted = false): WordToken[] {
	const toks: WordToken[] = [];
	let buf = "";
	let bufQuoted = false;
	let quoteInName = false;
	let hasAssignEquals = false;
	let ansiRaw = "";
	let wordUncertain = false;
	let quote: string | null = null;
	let escaped = false;
	const flush = () => {
		if (buf !== "" || (keepEmptyQuoted && bufQuoted)) {
			const isAssign = hasAssignEquals && /^[A-Za-z_][A-Za-z0-9_]*=/.test(buf);
			const tok: WordToken = { text: buf, quoted: isAssign ? quoteInName : bufQuoted };
			if (wordUncertain) tok.uncertain = true;
			toks.push(tok);
			buf = "";
			bufQuoted = false;
			quoteInName = false;
			hasAssignEquals = false;
		}
		wordUncertain = false;
	};
	for (let i = 0; i < seg.length; i++) {
		const c = seg[i];
		if (quote === "$'") {
			if (c === "'") {
				const decoded = decodeAnsiC(ansiRaw);
				buf += decoded.text;
				if (decoded.uncertain) wordUncertain = true;
				ansiRaw = "";
				quote = null;
				continue;
			}
			if (c === "\\" && i + 1 < seg.length) {
				if (seg[i + 1] === "\n") {
					i++;
					continue;
				}
				if (seg[i + 1] === "\r" && seg[i + 2] === "\n") {
					i += 2;
					continue;
				}
				ansiRaw += c + seg[i + 1];
				i++;
				continue;
			}
			ansiRaw += c;
			continue;
		}
		if (escaped) {
			buf += c;
			if (c === "=") bufQuoted = true;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			const close = seg.indexOf("'", i);
			if (close === -1) {
				buf += seg.slice(i);
				break;
			}
			if (close > i) buf += seg.slice(i, close);
			quote = null;
			i = close;
			continue;
		}
		if (quote === '"') {
			if (c === "\\") {
				escaped = true;
				continue;
			}
			if (c === '"') {
				quote = null;
				continue;
			}
			let j = i + 1;
			while (j < seg.length) {
				const d = seg[j];
				if (d === "\\" || d === '"') break;
				j++;
			}
			buf += seg.slice(i, j);
			i = j - 1;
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
			ansiRaw = "";
			bufQuoted = true;
			if (!hasAssignEquals) quoteInName = true;
			i++;
			continue;
		}
		if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === ">" || c === "<") {
			flush();
			continue;
		}
		if (c === "=") {
			if (!hasAssignEquals && /^[A-Za-z_][A-Za-z0-9_]*$/.test(buf)) hasAssignEquals = true;
			buf += "=";
			continue;
		}
		let j = i + 1;
		while (j < seg.length) {
			const d = seg[j];
			if (
				d === " " ||
				d === "\t" ||
				d === "\n" ||
				d === "\r" ||
				d === ";" ||
				d === "|" ||
				d === "&" ||
				d === "(" ||
				d === ")" ||
				d === ">" ||
				d === "<" ||
				d === "'" ||
				d === '"' ||
				d === "\\" ||
				d === "=" ||
				(d === "$" && seg[j + 1] === "'")
			) {
				break;
			}
			j++;
		}
		const chunk = seg.slice(i, j);
		buf = buf === "" ? chunk : buf + chunk;
		i = j - 1;
	}
	if (quote === "$'" && ansiRaw !== "") {
		const decoded = decodeAnsiC(ansiRaw);
		buf += decoded.text;
		if (decoded.uncertain) wordUncertain = true;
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

/** The heredoc texts of the string matchCloseParen was last asked about: from the line break in front of each to the end of its closing line. */
let heredocLines: { text: string; ranges: ReadonlyArray<[number, number]> } = { text: "", ranges: [] };

/** The heredoc texts that have their closing line, also inside quoted substitutions. (One without hides nothing: `$((1<<2))` opens none.) */
function closedHeredocs(s: string): Array<[number, number]> {
	const { strip, bodies } = scanHeredocs(s);
	return bodies.at(-1)?.unterminated === true ? strip.slice(0, -1) : strip;
}

/** A text without its heredoc texts: what stands in front of them and behind their closing lines. */
export function withoutHeredocTexts(s: string): string {
	let out = "";
	let pos = 0;
	for (const [from, to] of closedHeredocs(s)) {
		out += s.slice(pos, from);
		pos = to < s.length && !/[\n\t )]/.test(s[to]) ? to + 1 : to;
	}
	return out + s.slice(pos);
}

/** Index of the ")" closing the "(" at openIdx, quote-aware; -1 when unbalanced. A heredoc text is skipped: the `'` of `it's` in it opens no quote. */
export function matchCloseParen(s: string, openIdx: number): number {
	if (heredocLines.text !== s) heredocLines = { text: s, ranges: closedHeredocs(s) };
	const { ranges } = heredocLines;
	let at = 0;
	while (at < ranges.length && ranges[at][0] < openIdx) at++;
	let depth = 0;
	let quote: string | null = null;
	let escaped = false;
	for (let i = openIdx; i < s.length; i++) {
		const c = s[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (at < ranges.length && i === ranges[at][0]) {
			// (Read on at what ends the closing line: a line break, or the `)` of `EOF)`.)
			i = Math.max(i, ranges[at++][1] - 1);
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
	if (!s.includes("$(") && !s.includes("`") && !s.includes("<(")) return [];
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
	if (!body.includes("$(") && !body.includes("`")) return [];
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

/** One word of a segment: `text` has quotes stripped, `quoted` mirrors tokenizeWords. `uncertain` mirrors WordToken.uncertain (set only when true). */
export interface BashWord {
	text: string;
	quoted: boolean;
	uncertain?: boolean;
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
	/** Set only when true: the delimiter word used `$'...'` or `$"..."` quoting (see HeredocRange.uncertain). */
	uncertain?: boolean;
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
	if (ranges.length === 0) return s;
	const len = s.length;
	const clamped: Array<[number, number]> = [];
	for (const r of ranges) {
		const st = r.start < 0 ? 0 : r.start;
		const en = r.end > len ? len : r.end;
		if (st < en) clamped.push([st, en]);
	}
	if (clamped.length === 0) return s;
	if (clamped.length > 1) clamped.sort((a, b) => a[0] - b[0]);
	const parts: string[] = [];
	let pos = 0;
	for (const [st, en] of clamped) {
		if (en <= pos) continue;
		const from = st < pos ? pos : st;
		if (from > pos) parts.push(s.slice(pos, from));
		parts.push(" ".repeat(en - from));
		pos = en;
	}
	if (pos < len) parts.push(s.slice(pos));
	return parts.join("");
}

/**
 * `>(...)` spans at the top level of `s` (findSubstitutions covers `$(...)`,
 * backticks and `<(...)` only). Quote rules mirror findSubstitutions: single
 * quotes suppress, double quotes are literal for `>(`. `skip` ranges
 * (already-found substitutions) are ignored so nested spans stay with their
 * outer body.
 */
function findGreaterProcessSubstitutions(s: string, skip: SubstRange[]): SubstRange[] {
	if (!s.includes(">(")) return [];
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
 * textual order, from the same scan as findHeredocRanges (single quotes
 * suppress, `<<<` is a here-string, a `<<` inside another body is data). Pairs
 * with findHeredocRanges bodies by index; a trailing marker without a newline
 * has no body and is dropped when zipping.
 */
export function findHeredocMarkers(command: string): Array<{ delim: string; quoted: boolean; uncertain?: boolean }> {
	return visibleHeredocs(command).markers.map((m) => (m.uncertain ? { delim: m.delim, quoted: m.quoted, uncertain: true } : { delim: m.delim, quoted: m.quoted }));
}

/**
 * Heredoc marker at `s[i] === "<"` (`<<`): delimiter with quotes stripped,
 * whether it was quoted, and the index past the delimiter. Null when no
 * delimiter follows. Same detection as findHeredocRanges.
 */
function parseMarkerAt(s: string, i: number): { delim: string; quoted: boolean; uncertain: boolean; end: number } | null {
	let j = i + 2;
	if (s[j] === "-") j++;
	while (s[j] === " " || s[j] === "\t") j++;
	let delim = "";
	let quoted = false;
	let uncertain = false;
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
			uncertain = true;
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
		if (d === "$" && s[j + 1] === '"') {
			quoted = true;
			uncertain = true;
			j += 2;
			while (j < s.length && s[j] !== '"') {
				if (s[j] === "\\" && j + 1 < s.length) {
					delim += s[j + 1];
					j += 2;
				} else {
					delim += s[j];
					j++;
				}
			}
			if (s[j] === '"') j++;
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
	return { delim, quoted, uncertain, end: j };
}

/**
 * Decoded ANSI-C (`$'...'`) content: `text` is the value bash passes on as
 * the word (a decoded NUL ends it: a shell word cannot carry one),
 * `uncertain` is true when some escape has no single certain decoding -
 * a trailing lone backslash, `\c` with no following character, `\c`
 * over a non-ASCII character, or `\u`/`\U` outside Unicode range
 * (including surrogates, which bash versions encode differently).
 * Safety checks must fail closed when `uncertain` is set.
 */
export interface AnsiCDecode {
	text: string;
	uncertain: boolean;
}

/**
 * ANSI-C (`$'...'`) escape sequences decoded per the GNU Bash manual:
 * the one-letter escapes, 1-3 digit octal, 1-2 digit `\x`, 1-4 digit
 * `\u`, 1-8 digit `\U`, and `\cx` control characters. Unknown escapes
 * and digit-less `\x`/`\u`/`\U` keep their backslash (as bash leaves
 * them), and a decoded NUL ends the value.
 */
export function decodeAnsiC(content: string): AnsiCDecode {
	const simple: Record<string, string> = {
		a: String.fromCharCode(7),
		b: String.fromCharCode(8),
		e: String.fromCharCode(27),
		E: String.fromCharCode(27),
		f: String.fromCharCode(12),
		n: String.fromCharCode(10),
		r: String.fromCharCode(13),
		t: String.fromCharCode(9),
		v: String.fromCharCode(11),
		"\\": "\\",
		"'": "'",
		'"': '"',
		"?": "?",
	};
	let out = "";
	let uncertain = false;
	for (let i = 0; i < content.length; ) {
		const c = content[i];
		if (c !== "\\") {
			out += c;
			i++;
			continue;
		}
		const next = content[i + 1];
		if (next === undefined) {
			out += c;
		uncertain = true;
		break;
		}
		if (simple[next] !== undefined) {
			out += simple[next];
			i += 2;
			continue;
		}
		if (next >= "0" && next <= "7") {
			let j = i + 1;
			let digits = "";
			while (j < content.length && digits.length < 3 && content[j] >= "0" && content[j] <= "7") {
				digits += content[j];
				j++;
			}
			const value = parseInt(digits, 8) & 0xff;
			if (value === 0) return { text: out, uncertain };
			out += String.fromCharCode(value);
			i = j;
			continue;
		}
		if (next === "x" || next === "u" || next === "U") {
			const maxDigits = next === "x" ? 2 : next === "u" ? 4 : 8;
			let j = i + 2;
			let digits = "";
			while (j < content.length && digits.length < maxDigits && /[0-9A-Fa-f]/.test(content[j])) {
				digits += content[j];
				j++;
			}
			if (digits === "") {
				out += c + next;
				i += 2;
				continue;
			}
			const value = parseInt(digits, 16);
			if (value === 0) return { text: out, uncertain };
			if (next === "x") {
				out += String.fromCharCode(value & 0xff);
			} else {
				if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) uncertain = true;
				out += value <= 0x10ffff ? String.fromCodePoint(value) : String.fromCharCode(0xfffd);
			}
			i = j;
			continue;
		}
		if (next === "c") {
			const ctrl = content[i + 2];
			if (ctrl === undefined) {
				out += c + next;
				uncertain = true;
				break;
			}
			if (ctrl.charCodeAt(0) > 0x7f) uncertain = true;
			const value = ctrl.charCodeAt(0) & 0x1f;
			if (value === 0) return { text: out, uncertain };
			out += String.fromCharCode(value);
			i += 3;
			continue;
		}
		out += c + next;
		i += 2;
	}
	return { text: out, uncertain };
}

/**
 * `decodeAnsiC(content).text`: the ANSI-C decoded value without the
 * uncertainty flag. Callers judging safety must use decodeAnsiC and
 * fail closed when `uncertain` is set.
 */
export function decodeAnsiCEscapes(content: string): string {
	return decodeAnsiC(content).text;
}

/**
 * Target word after a redirect operator: adjacent quoted/unquoted pieces
 * joined the way Bash joins them, stopping at whitespace, shell
 * metacharacters, or masked (substitution) spans. `$'...'` pieces are
 * decoded with decodeAnsiCEscapes (undefined escapes keep their
 * backslash); inside `"..."` a backslash is removed only before `$`,
 * backtick, `"`, `\` or a newline and kept otherwise; `'...'` is
 * literal; an unquoted backslash makes the next character literal.
 */
function readTarget(core: string, masked: boolean[], j: number): { target: string; end: number } {
	let p = j;
	while (p < core.length && (core[p] === " " || core[p] === "\t")) p++;
	if (p >= core.length || masked[p]) return { target: "", end: p };
	let k = p;
	let t = "";
	while (k < core.length && !masked[k]) {
		const ch = core[k];
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "<" || ch === ">") break;
		if (ch === "'") {
			k++;
			while (k < core.length && !masked[k] && core[k] !== "'") {
				t += core[k];
				k++;
			}
			if (core[k] === "'") k++;
			continue;
		}
		if (ch === '"') {
			k++;
			while (k < core.length && !masked[k] && core[k] !== '"') {
				if (core[k] === "\\" && k + 1 < core.length) {
					const n = core[k + 1];
					if (n === "\n") {
						k += 2;
					} else if (n === "$" || n === "`" || n === '"' || n === "\\") {
						t += n;
						k += 2;
					} else {
						t += core[k] + n;
						k += 2;
					}
				} else {
					t += core[k];
					k++;
				}
			}
			if (core[k] === '"') k++;
			continue;
		}
		if (ch === "$" && core[k + 1] === "'") {
			k += 2;
			let raw = "";
			while (k < core.length && core[k] !== "'") {
				if (core[k] === "\\" && k + 1 < core.length) {
					raw += core.slice(k, k + 2);
					k += 2;
				} else {
					raw += core[k];
					k++;
				}
			}
			if (core[k] === "'") k++;
			t += decodeAnsiCEscapes(raw);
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
	if (!core.includes("<") && !core.includes(">")) {
		return { redirects: [], clean: subs.length === 0 ? core : blankRanges(core, subs) };
	}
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

/** Leading keywords that open a fresh command position, so a `NAME=value` right after them is an assignment, not the command word. A bare `(` is dropped by tokenizing, but an escaped `\(` stays an unquoted `(` token. */
const COMMAND_POSITION_KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "{", "(", "!", "time"]);

/** Lexical view of one trimmed segment. `raw` keeps heredoc bodies attached. */
function parseSegment(raw: string): BashSegment {
	const docs = visibleHeredocs(raw);
	let core = raw;
	if (docs.strip.length > 0) {
		// Strip ends are exclusive but stop one char early when the
		// terminator is the last line (the trailing "\n" split point is
		// missing there); extend over the terminator's final char so it never
		// leaks into words. (Behind `EOF)` the strip ends at the bracket, which stays.)
		let out = "";
		let pos = 0;
		for (const [s, e] of docs.strip) {
			const end = e < raw.length && !/[\n\t )]/.test(raw[e]) ? e + 1 : e;
			out += raw.slice(pos, s);
			pos = end;
		}
		out += raw.slice(pos);
		core = out;
	}
	const headSubs = findSubstitutions(core);
	const allSubs = dropNested([...headSubs, ...findGreaterProcessSubstitutions(core, headSubs)]);
	const substitutions = allSubs.map((r) => r.body);
	const heredocs: BashHeredoc[] = [];
	for (const range of docs.bodies) {
		const marker = docs.markers[range.marker];
		const body = stripTerminatorLine(raw.slice(range.start, range.end), marker.delim);
		const heredoc: BashHeredoc = { delim: marker.delim, quoted: marker.quoted, body };
		if (marker.uncertain) heredoc.uncertain = true;
		heredocs.push(heredoc);
		if (!range.quoted) substitutions.push(...findHeredocBodySubstitutions(body));
	}
	const head = parseHead(core, allSubs);
	const toks = tokenizeWords(head.clean);
	const assignments: BashWord[] = [];
	const words: BashWord[] = [];
	const toWord = (t: WordToken): BashWord =>
		t.uncertain ? { text: t.text, quoted: t.quoted, uncertain: true } : { text: t.text, quoted: t.quoted };
	let k = 0;
	// Leading compound keywords stay in `words` (callers skip them), and
	// the assignments that follow them are assignments all the same:
	// in `do n=$(...)` the segment has no command word, `n=...` is not one.
	while (k < toks.length && !toks[k].quoted && COMMAND_POSITION_KEYWORDS.has(toks[k].text)) {
		words.push(toWord(toks[k]));
		k++;
	}
	while (k < toks.length && !toks[k].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[k].text)) {
		assignments.push(toWord(toks[k]));
		k++;
	}
	for (; k < toks.length; k++) words.push(toWord(toks[k]));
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
	if (!command.includes("\\\n") && !command.includes("\\\r\n")) return command;
	const sorted = bodies.length > 1 ? [...bodies].sort((a, b) => a.start - b.start) : bodies;
	const hasBodies = sorted.length > 0;
	let bodyIdx = 0;
	const parts: string[] = [];
	let chunkStart = 0;
	let quote: string | null = null;
	let escaped = false;
	let i = 0;
	while (i < command.length) {
		if (hasBodies) {
			while (bodyIdx < sorted.length && sorted[bodyIdx].end <= i) bodyIdx++;
			if (bodyIdx < sorted.length && i >= sorted[bodyIdx].start && i < sorted[bodyIdx].end) {
				i = sorted[bodyIdx].end;
				continue;
			}
		}
		const c = command[i];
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
				const n1 = command[i + 1];
				const n2 = command[i + 2];
				if (n1 === "\n") {
					if (i > chunkStart) parts.push(command.slice(chunkStart, i));
					i += 2;
					chunkStart = i;
					continue;
				}
				if (n1 === "\r" && n2 === "\n") {
					if (i > chunkStart) parts.push(command.slice(chunkStart, i));
					i += 3;
					chunkStart = i;
					continue;
				}
				escaped = true;
				i++;
				continue;
			}
			const end = quote === '"' ? '"' : "'";
			if (c === end) quote = null;
			i++;
			continue;
		}
		if (c === "\\") {
			const n1 = command[i + 1];
			const n2 = command[i + 2];
			if (n1 === "\n") {
				if (i > chunkStart) parts.push(command.slice(chunkStart, i));
				i += 2;
				chunkStart = i;
				continue;
			}
			if (n1 === "\r" && n2 === "\n") {
				if (i > chunkStart) parts.push(command.slice(chunkStart, i));
				i += 3;
				chunkStart = i;
				continue;
			}
			escaped = true;
			i++;
			continue;
		}
		if (c === "'") {
			quote = "'";
			i++;
			continue;
		}
		if (c === '"') {
			quote = '"';
			i++;
			continue;
		}
		if (c === "$" && command[i + 1] === "'") {
			quote = "$'";
			i += 2;
			continue;
		}
		i++;
	}
	if (chunkStart === 0) return command;
	if (chunkStart < command.length) parts.push(command.slice(chunkStart));
	return parts.join("");
}

/** Deepest nesting of quotes and substitutions that is followed. */
const MAX_NESTED_QUOTES = 100;

/** Index behind the bracket that closes the one at `open`; the end of the text when none does. */
function skipGroup(s: string, open: number, nested = 0): number {
	if (nested > MAX_NESTED_QUOTES) return s.length;
	let depth = 0;
	for (let i = open; i < s.length; i++) {
		const behind = skipData(s, i, nested);
		if (behind > i) i = behind - 1;
		else if (s[i] === "(") depth++;
		else if (s[i] === ")" && --depth === 0) return i + 1;
	}
	return s.length;
}

/** Index behind the escape, the quoted text, the `${...}` or the backticks that start at `at`: a bracket in there is none of the line's own. `at` itself when none does. */
export function skipData(s: string, at: number, nested = 0): number {
	const c = s[at];
	if (c === "\\") return at + 2;
	if (c === "`") return (closeBacktick(s, at) + 1) || s.length;
	const ansi = c === "$" && s[at + 1] === "'";
	const braced = c === "$" && s[at + 1] === "{";
	if (c !== "'" && c !== '"' && !ansi && !braced) return at;
	if (nested > MAX_NESTED_QUOTES) return s.length;
	const end = braced ? "}" : ansi ? "'" : c;
	for (let i = at + (ansi || braced ? 2 : 1); i < s.length; i++) {
		if (s[i] === end) return i + 1;
		if (c === "'") continue;
		if (s[i] === "\\") i++;
		else if (ansi) continue;
		else if (s[i] === "$" && s[i + 1] === "(") i = skipGroup(s, i + 1, nested + 1) - 1;
		else if (s[i] === "`") i = skipData(s, i, nested + 1) - 1;
		else if (braced || (s[i] === "$" && s[i + 1] === "{")) i = Math.max(i, skipData(s, i, nested + 1) - 1);
	}
	return s.length;
}

/** The length of `case <word> in` and the blanks behind it, up to the first pattern; 0 when the text starts none. */
function caseHead(s: string): number {
	if (!/^case\s/.test(s)) return 0;
	for (let i = 4; i < s.length; i++) {
		const behind = s[i] === "$" && s[i + 1] === "(" ? skipGroup(s, i + 1) : skipData(s, i);
		if (behind > i) i = behind - 1;
		else if (/\s/.test(s[i])) {
			const m = /^\s+in(?=\s|$)\s*/.exec(s.slice(i, i + 200));
			if (m !== null && i > 4) return i + m[0].length;
		}
	}
	return 0;
}

/**
 * Where the pattern of a `case` branch ends in `s`, with its bracket and the blanks behind it: `a)`, `(a|b)`, `"x y")`, `$(echo a))`, `+([0-9]))`.
 * `end` is 0 when its bracket is not in `s`. `depth`: how many brackets of the pattern are open (`@(a` of `@(a|b))`), before `s` and behind it.
 */
function casePatternEnd(s: string, begins: boolean, depth: number): { end: number; depth: number } {
	for (let i = begins && s[0] === "(" ? 1 : 0; i < s.length; i++) {
		const behind = s[i] === "$" && s[i + 1] === "(" ? skipGroup(s, i + 1) : skipData(s, i);
		if (behind > i) i = behind - 1;
		else if (s[i] === "(") depth++;
		else if (s[i] === ")" && --depth < 0) {
			let end = i + 1;
			while (end < s.length && /\s/.test(s[end])) end++;
			return { end, depth: 0 };
		}
	}
	return { end: 0, depth };
}
/** What may stand in front of a `case` in its segment. */
const CASE_LEAD_RE = /^(?:\(|(?:\{|if|while|until|then|else|elif|do|time\s+-p|time|!)(?=[\s(])|(?:function\s+)?[\w.:+-]+\s*\(\s*\))\s*/;

/**
 * Splits the pattern of a `case` branch from the command behind it: in `case x in a) rm b;; c) ls` the commands are `rm b` and `ls`, not
 * `case` and `c`. The pattern stays a segment of its own, so the segments still cover the whole text.
 */
function splitCasePatterns(command: string, raws: string[]): { raws: string[]; patterns: ReadonlySet<number> } {
	if (!/(?:^|[\s;&|({])case\s/.test(command)) return { raws, patterns: new Set() };
	const out: string[] = [];
	/** Which of them are patterns alone: no command runs there but the `$(...)` in it. */
	const patterns = new Set<number>();
	const pushPattern = (text: string): void => {
		patterns.add(out.length);
		out.push(text);
	};
	let cases = 0;
	let pos = 0;
	// The `|` of `a|b)` splits the pattern: its parts up to the bracket are no commands either.
	let inPattern = false;
	let depth = 0;
	// `case x in` was the end of the segment before, or a comment behind it.
	let expected = false;
	for (const raw of raws) {
		const at = command.indexOf(raw, pos);
		const between = at < 0 ? "" : command.slice(pos, at).trim();
		if (at >= 0) pos = at + raw.length;
		let rest = raw;
		let front = "";
		let split = false;
		const takePattern = (begins: boolean): void => {
			const pattern = casePatternEnd(rest, begins, begins ? 0 : depth);
			front += rest.slice(0, pattern.end);
			rest = rest.slice(pattern.end);
			inPattern = pattern.end === 0;
			depth = pattern.depth;
		};
		const begins = expected || /^;(?:;|&)/.test(between);
		// (Only a `|` goes on with a pattern: whatever stands behind another separator is a command.)
		const goesOn = inPattern && (between === "|" || at < 0);
		inPattern = false;
		expected = false;
		if (/^esac(?![\w-])/.test(rest)) cases = Math.max(0, cases - 1);
		else if (cases > 0 && (begins || goesOn)) {
			if (rest.startsWith("#")) expected = true;
			else takePattern(begins);
		}
		for (;;) {
			let lead = 0;
			for (let m = CASE_LEAD_RE.exec(rest); m !== null; m = CASE_LEAD_RE.exec(rest.slice(lead))) lead += m[0].length;
			const head = caseHead(rest.slice(lead));
			if (head === 0) break;
			cases++;
			// What the pattern of the branch before leaves in front is a segment too.
			if (front.trim() !== "") pushPattern(front.trim());
			front = rest.slice(0, lead + head);
			rest = rest.slice(lead + head);
			// `case x in esac` has no branch.
			if (/^esac(?![\w-])/.test(rest)) cases--;
			else if (rest === "" || rest.startsWith("#")) expected = true;
			else takePattern(true);
			out.push(front.trim());
			front = "";
			split = true;
		}
		if (front.trim() !== "") pushPattern(front.trim());
		// (`c` of `c|d)` is a pattern too. Only one plain word is taken for that: a command that is misread here would not be judged.)
		if (inPattern && /^\(?[^\s;&<>()$`]+$/.test(rest)) pushPattern(rest);
		else if (rest.trim() !== "" || !(split || front.trim() !== "")) out.push(rest);
	}
	return { raws: out, patterns };
}

/**
 * The parseBash results of the {@link withParseMemo} scope now running, by text, one map per `bodiesToOpener` value;
 * undefined outside a scope (then every call parses and nothing is kept).
 */
let parseMemo: { plain: Map<string, BashSegment[]>; toOpener: Map<string, BashSegment[]> } | undefined;

/**
 * Shared read-only parse result inside a {@link withParseMemo} scope (and with duplicate raw segments within one command
 * sharing the same parsed object). Callers MUST NOT mutate the returned array or any segment inside it.
 * {@link parseBash} wraps this with deep copies so external callers remain fully isolated.
 */
export function parseBashShared(command: string, opts: SplitOptions = {}): readonly BashSegment[] {
	if (typeof command !== "string") return [];
	const memo = parseMemo === undefined ? undefined : opts.bodiesToOpener === true ? parseMemo.toOpener : parseMemo.plain;
	const known = memo?.get(command);
	if (known !== undefined) return known;
	const bodies = findHeredocRanges(command).bodies;
	const stripped = stripLineContinuationsForParseBash(command, bodies);
	const { raws: rawSegs, patterns } = splitCasePatterns(stripped, splitSegments(stripped, opts));
	const segCache = rawSegs.length > 1 ? new Map<string, BashSegment>() : undefined;
	const segments: BashSegment[] = [];
	for (let i = 0; i < rawSegs.length; i++) {
		const raw = rawSegs[i];
		const cached = segCache?.get(raw);
		if (patterns.has(i)) {
			segments.push({ ...parseSegment(raw), words: [], assignments: [], redirects: [] });
		} else if (cached !== undefined) {
			segments.push(cached);
		} else {
			const parsed = parseSegment(raw);
			segCache?.set(raw, parsed);
			segments.push(parsed);
		}
	}
	memo?.set(command, segments);
	return segments;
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
 * `assignments`, including ones directly after a leading compound keyword
 * such as `do` or `then`). `substitutions` holds the inner command text of top-level
 * `$(...)`, backtick and `<(...)` / `>(...)` spans (never `$((...))`
 * arithmetic itself) plus `$(...)` / backtick spans of unquoted heredoc
 * bodies; callers recurse into them themselves.
 *
 * Inside {@link withParseMemo} a text parsed before (with the same `bodiesToOpener`) is not parsed again: the call gets a
 * fresh copy of the earlier result, equal to what parsing would give.
 */
export function parseBash(command: string, opts: SplitOptions = {}): BashSegment[] {
	if (typeof command !== "string") return [];
	const memo = parseMemo === undefined ? undefined : opts.bodiesToOpener === true ? parseMemo.toOpener : parseMemo.plain;
	const known = memo?.get(command);
	if (known !== undefined) return known.map(copySegment);
	const shared = parseBashShared(command, opts);
	// When memoized, return fresh copies so caller mutations cannot corrupt parseMemo;
	// when unmemoized, still isolate duplicate raw segments that shared a parsed object inside shared.
	if (memo !== undefined || shared.length > 1) return shared.map(copySegment);
	return [...shared];
}

/**
 * Runs `fn` with each text parseBash is given parsed only once until `fn` returns. One judgment reads the same command
 * lines again and again: a chain `find -exec xargs find -exec ...` is parsed at every level by every check, and the
 * readings of the commands it runs repeat the levels below them, so the work grew roughly with the cube of the chain length.
 * Every call still gets its own copy (a caller that changes what it got changes nothing for the next one), so the
 * results are the same as without the scope. The judgment is synchronous: the scope ends when `fn` returns or throws,
 * and a scope opened inside another one shares the outer one's results.
 */
export function withParseMemo<T>(fn: () => T): T {
	if (parseMemo !== undefined) return fn();
	parseMemo = { plain: new Map(), toOpener: new Map() };
	try {
		return fn();
	} finally {
		parseMemo = undefined;
	}
}

/** A segment rebuilt from new objects: every field kept, every list and every element of it new (they are flat objects or strings). */
function copySegment(seg: BashSegment): BashSegment {
	return {
		...seg,
		words: seg.words.map((w) => ({ ...w })),
		assignments: seg.assignments.map((w) => ({ ...w })),
		redirects: seg.redirects.map((r) => ({ ...r })),
		heredocs: seg.heredocs.map((h) => ({ ...h })),
		substitutions: [...seg.substitutions],
	};
}
