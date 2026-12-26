/**
 * Keeps the text Orca pastes into an antigravity (agy) worker under 4,000 UTF-16 units (issue #102).
 *
 * Why: agy 1.5.20 on a Windows terminal overwrites the front of a bracketed paste longer than 4,096
 * UTF-16 units with its tail (xiegent-agy #238). Orca pastes "worker preamble + `=== TASK ===` + spec" into a
 * terminal agy worker, so a long spec erases the preamble and the worker never turns worker mode on.
 *
 * Preamble length (ORCA_PREAMBLE_MEASURED), measured on Orca 1.4.277 by running its own template (the `cT`
 * function in `out/main/chunks/bot-request-outcome-*.js`) with real-length ids (`term_<uuid>`,
 * `orca_session_id:<uuid>`), up to and including the `=== TASK ===` line: 2,455-2,511 units without the
 * sub-dispatch block, 3,220-3,276 with it. A worker pane that has an Orca session id is addressed by it, which
 * gives the "chat" wording; the unread-mail line adds 2-56. The largest form is 76 over the 3,200 reserve of
 * the 4000 target, but the target already stays 96 under agy's 4,096, so the largest paste is
 * 3,276 + 800 = 4,076. A rewritten short spec is at most SHORT_SPEC_LIMIT (300) units, which leaves room for
 * one BASE DRIFT block of a few hundred units if Orca ever adds it to this path.
 *
 * BASE DRIFT block (issue #110, measured on Orca 1.4.277): Orca adds it (template `hT`) only in the
 * `orchestration.run` coordinator loop (`dispatchReadyTasks` -> probeWorktreeDrift), which refuses a worktree
 * more than 20 commits behind. `worker-start` and `dispatch` never pass it, so the pastes this guard sees carry
 * none, and the guard does not count it (counting a block Orca does not paste would block plain starts). It
 * lists at most 5 commit subjects of any length; with this repo's subjects (median 76 units, longest 221) and
 * base `origin/main` it is 370 units for one 72-unit subject and 678-818 for five (BASE_DRIFT_MEASURED). Five
 * long subjects would overflow 4,096 even with an empty spec. Revisit if Orca adds it to `worker-start` or a
 * pi lead runs agy through `orchestration.run` tasks.
 *
 * Rule: change a file only when it is certain to be the spec; when unsure, block and say how to fix it. Every
 * antigravity `worker-start` in one bash call is judged first (`&&`, `;`, newlines, `& ... wait`); if any of
 * them must be blocked, the whole call is blocked and nothing is written.
 * - `--spec-file <path>` longer than AGY_SPEC_LIMIT is rewritten in place only when the file's real path is in
 *   the OS temp folder or its first line carries the pi spec marker `[xiegent-orca-worker]`, and no part of the
 *   path below the temp folder is a link or junction. The original is first copied byte for byte to a sibling
 *   `<name>.full<ext>` (the first free `.full-<n>` name; a name another writer takes first is skipped, issue #109);
 *   the short spec is written to a temp sibling and renamed over the spec (on Windows a rename refused with
 *   EPERM/EBUSY/EACCES is tried again for up to 375 ms), and on any failure the guard's own files are removed and
 *   the original stays. The spec becomes a short spec of at most SHORT_SPEC_LIMIT units: its first line, the
 *   full file's path, "read that file first" and as many goal lines as still fit (a path too long for that
 *   falls back to AGY_SPEC_LIMIT). Any other long file (repo docs, ~/.claude/agents, a live checkout, a link) is
 *   blocked.
 * - A path that cannot be read with certainty is blocked: an unknown variable, a command substitution, stdin
 *   (`-`) from a pipe, a missing or unreadable file, or a relative path after a `cd`/`pushd` earlier in the same call
 *   (a `cd` inside `( ... )` ends at its `)`, and `env -C <dir> cmd` changes the folder of `cmd` only).
 * - Text that is in the command itself is measured, not rewritten (issue #106): a `--spec-file -` fed by a heredoc
 *   or here-string, and a file a `cat <<'EOF' > F` earlier in the same call writes. At most AGY_SPEC_LIMIT
 *   passes, longer is blocked; an unquoted body with `$`/backticks, a body with no closing line, or `>>`, cannot be
 *   measured and is blocked. A heredoc inside `$(...)` or backticks is measured from its own body.
 * - A start is found after `then`/`do`/`time`/`{`/`!`, behind `env`/`command`/`exec`/`nohup`, inside `$(...)`
 *   and backticks, in a `( ... )` subshell, and with its flags before `worker-start` (issues #106, #115). An
 *   array assignment `NAME=( ... )` runs nothing and is not read as a command.
 * - `--spec "<text>"` longer than the limit, or one whose text cannot be read, is blocked.
 * - Other agents and `--task` are unchanged.
 *
 * Values are read from the segment text with bash quoting rules here (single quotes literal; inside double
 * quotes a backslash is dropped only before `$`, backtick, `"`, `\` and a newline), because the shared tokenizer
 * (shared/bash-parse.ts, kept byte-equal with xiegent-agy) drops every backslash inside double quotes, which
 * breaks `"C:\Users\...\spec.md"`.
 *
 * Threat model (team rules section 6): a safety net for a cooperative lead whose spec is simply long, not a
 * boundary against a command crafted to hide its length. Pure logic: fs, env, home and the temp folder come in
 * as arguments.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type BashSegment, type HeredocRange, closeBacktick, findHeredocRanges, findSubstitutions, matchCloseParen, parseBash } from "../../shared/bash-parse.ts";

/** agy 1.5.20 overwrites the front of a paste longer than this many UTF-16 units (xiegent-agy #238). */
export const AGY_PASTE_HARD_LIMIT = 4096;
/** Paste target, in UTF-16 units: agy's 4,096 less a margin. */
export const AGY_PASTE_LIMIT = 4000;
/** UTF-16 units kept for the Orca preamble and `=== TASK ===` line (PR #103 rounding; see ORCA_PREAMBLE_MEASURED). */
export const ORCA_PREAMBLE_RESERVE = 3200;
/** Longest spec, in UTF-16 units, that passes unchanged (800 = 4000 - 3200). */
export const AGY_SPEC_LIMIT = AGY_PASTE_LIMIT - ORCA_PREAMBLE_RESERVE;
/** Longest short spec the guard writes in place of a long one (issue #110). */
export const SHORT_SPEC_LIMIT = 300;
/** First-line marker of a pi worker spec (config/three-tier.md, "Starting a worker" step 1). */
export const SPEC_MARKER = "[xiegent-orca-worker]";

/**
 * Orca 1.4.277 preamble lengths through the `=== TASK ===` line, UTF-16 units (template `cT`, real-length ids).
 * Documentation constants for the tests; the guard itself uses AGY_SPEC_LIMIT.
 */
export const ORCA_PREAMBLE_MEASURED = Object.freeze({
	/** Worker pane addressed by `term_<uuid>`, no sub-dispatch block. */
	terminal: 2493,
	/** Addressed by `orca_session_id:<uuid>` ("chat" wording), no sub-dispatch block. */
	chat: 2455,
	/** As `terminal`, with the sub-dispatch block. */
	terminalSubDispatch: 3236,
	/** As `chat`, with the sub-dispatch block. */
	chatSubDispatch: 3220,
	/** Largest form: `chat` with the sub-dispatch block and the unread-mail line. */
	largest: 3276,
});

/**
 * BASE DRIFT block lengths (Orca 1.4.277 template `hT`, base `origin/main`), UTF-16 units. Documentation only:
 * Orca adds the block in the `orchestration.run` loop, not on `worker-start` (see the file header).
 */
export const BASE_DRIFT_MEASURED = Object.freeze({
	/** One subject of 72 units. */
	oneCommit: 370,
	/** Five subjects of 72 units. */
	fiveCommits: 678,
	/** Five subjects of 100 units (this repo's subjects: median 76, 90th percentile 127). */
	fiveLongCommits: 818,
});

/** How the guard words agy's limit, the same in the short spec, the block reason and config/three-tier.md. */
export const AGY_OVERWRITE_KO = "agy 1.5.20 overwrites paste front >4,096 UTF-16 units";

/** The Orca agent id of the agy worker. */
const AGY_AGENT = "antigravity";

/** Goal lines kept in the short spec at most. */
const MAX_GOAL_LINES = 5;
/** A goal line longer than this is cut (UTF-16 units). */
const MAX_GOAL_LINE = 100;
/** A title (first line) longer than this is cut (UTF-16 units). */
const MAX_TITLE = 100;
/** A goal line is not cut shorter than this to squeeze it in (UTF-16 units). */
const MIN_GOAL_PART = 12;

/** Commands that change the working folder of the rest of the call. */
const CD_STEMS: ReadonlySet<string> = new Set(["cd", "pushd", "popd", "chdir", "set-location", "sl"]);

/** Length as JavaScript strings and terminals count it: UTF-16 code units (a surrogate-pair emoji is 2). */
export function utf16Length(text: string): number {
	return text.length;
}

/** One word as bash hands it to the program. */
interface ShellWord {
	text: string;
	/** Part of it expands at run time to something not known here (unknown variable, `$(...)`, backtick). */
	dynamic: boolean;
	/** Starts with an unquoted `~` (or is `NAME=~...`), so bash expands it to the home folder. */
	tilde: boolean;
	/** The first variable in it that has no known value, as `$NAME` (for the block reason). */
	unknown?: string;
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

/** One redirection of a segment: its operator and the target word (a heredoc's delimiter for `<<`). */
interface ShellRedirect {
	op: string;
	target?: ShellWord;
}

/** A segment read as bash reads it: the words the program gets and the redirections bash handles itself. */
interface ShellLine {
	words: ShellWord[];
	redirects: ShellRedirect[];
	/** Subshell `(` outside quotes (not `$(`, `<(`, `>(` or an array `NAME=(`): a `cd` after it ends at its `)`. */
	opens: number;
	/** `)` outside quotes that closes a subshell. */
	closes: number;
}

/** `NAME=` or `NAME+=` with nothing after it yet: a `(` right after it opens an array, not a subshell. */
const ARRAY_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=$/;

/** Redirection operators, longest first (`2>` and `2>&1` keep their fd digits in the word before, see shellWords). */
const REDIRECT_RE = /^(?:&>>?|<<<|<<-?|<>|>>|>\||>&|<&|>|<)/;

/**
 * Splits one segment's text into words with bash quoting rules. `$NAME` and `${NAME}` outside single quotes
 * are replaced from `env`; any other expansion marks the word dynamic, and a `$(...)`, backtick or `<(...)`
 * span is skipped whole (findWorkerStarts reads its command separately). An unquoted `#` at a word start ends
 * the line (comment). Outside quotes `(`, `)`, `|`, `;` and `&` end a word and are dropped (issue #115), and a
 * redirection (`>out`, `2>&1`, `<<'EOF'`, `&>log`) is taken out of the words with its target, so
 * `--spec-file "a.md">out.txt` reads `a.md`. An array assignment `NAME=( ... )` is one word whose value is not
 * read (PR #159 review, finding 3): its elements are not a command.
 */
function shellWords(raw: string, env: NodeJS.ProcessEnv, vars: ReadonlyMap<string, string | undefined>): ShellLine {
	const words: ShellWord[] = [];
	const redirects: ShellRedirect[] = [];
	let opens = 0;
	let closes = 0;
	let cur: ShellWord | null = null;
	let pending: ShellRedirect | null = null;
	const begin = (): ShellWord => (cur ??= { text: "", dynamic: false, tilde: false });
	const finish = (): void => {
		if (cur) {
			if (pending) pending.target = cur;
			else words.push(cur);
			pending = null;
		}
		cur = null;
	};
	/** Past the `(...)` whose `(` is at `open`: the whole span is one unknown part of the current word. */
	const skipParen = (open: number): number => {
		begin().dynamic = true;
		const close = matchCloseParen(raw, open);
		return close === -1 ? raw.length : close + 1;
	};
	const expand = (i: number): number => {
		// raw[i] === "$"; returns the index after the expansion.
		const w = begin();
		const rest = raw.slice(i + 1);
		if (rest.startsWith("(")) return skipParen(i + 1);
		const braced = /^\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(rest);
		const plain = NAME_RE.exec(rest);
		const name = braced?.[1] ?? plain?.[0];
		if (name !== undefined) {
			const got = vars.has(name) ? vars.get(name) : env[name];
			if (got === undefined || got === "") {
				w.dynamic = true;
				w.unknown ??= `$${name}`;
			} else w.text += got;
			return i + 1 + (braced ? braced[0].length : name.length);
		}
		w.dynamic = true;
		if (rest.startsWith("{")) {
			const close = raw.indexOf("}", i + 2);
			return close === -1 ? raw.length : close + 1;
		}
		return i + 1;
	};
	let i = 0;
	while (i < raw.length) {
		const c = raw[i];
		if (c === " " || c === "\t" || c === "\n" || c === "\r") {
			finish();
			i++;
			continue;
		}
		if (c === "#" && cur === null && pending === null) {
			// A comment ends at the line break; the command line may go on past a quoted newline (finding 8).
			const nl = raw.indexOf("\n", i);
			if (nl === -1) break;
			i = nl;
			continue;
		}
		if ((c === "<" || c === ">") && raw[i + 1] === "(") {
			i = skipParen(i + 1);
			continue;
		}
		if (c === "<" || c === ">" || (c === "&" && raw[i + 1] === ">")) {
			// `2>`: digits right before the operator name the fd, not a word.
			const fd = cur as ShellWord | null;
			if (fd !== null && !fd.dynamic && !fd.tilde && /^\d+$/.test(fd.text) && /\d/.test(raw[i - 1] ?? "")) cur = null;
			else finish();
			const op = REDIRECT_RE.exec(raw.slice(i))?.[0] ?? c;
			pending = { op };
			redirects.push(pending);
			i += op.length;
			continue;
		}
		const array = c === "(" && pending === null ? (cur as ShellWord | null) : null;
		if (array !== null && !array.dynamic && ARRAY_ASSIGN_RE.test(array.text)) {
			// `NAME=( ... )`: an array of words, not a subshell; its value is not known here.
			array.dynamic = true;
			const close = matchCloseParen(raw, i);
			i = close === -1 ? raw.length : close + 1;
			continue;
		}
		if (c === "(" || c === ")" || c === "|" || c === ";" || c === "&") {
			finish();
			pending = null;
			if (c === "(") opens++;
			else if (c === ")") closes++;
			i++;
			continue;
		}
		if (c === "'") {
			const end = raw.indexOf("'", i + 1);
			const w = begin();
			if (end === -1) {
				w.dynamic = true;
				w.text += raw.slice(i + 1);
				break;
			}
			w.text += raw.slice(i + 1, end);
			i = end + 1;
			continue;
		}
		if (c === '"') {
			const w = begin();
			let j = i + 1;
			for (; j < raw.length && raw[j] !== '"'; j++) {
				const d = raw[j];
				if (d === "\\" && j + 1 < raw.length && '$`"\\\n'.includes(raw[j + 1])) {
					if (raw[j + 1] !== "\n") w.text += raw[j + 1];
					j++;
				} else if (d === "$") {
					j = expand(j) - 1;
				} else if (d === "`") {
					w.dynamic = true;
					const close = closeBacktick(raw, j);
					j = close === -1 ? raw.length : close;
				} else {
					w.text += d;
				}
			}
			if (j >= raw.length) w.dynamic = true;
			i = j + 1;
			continue;
		}
		if (c === "\\") {
			const w = begin();
			if (i + 1 < raw.length && raw[i + 1] !== "\n") w.text += raw[i + 1];
			i += 2;
			continue;
		}
		if (c === "$") {
			i = expand(i);
			continue;
		}
		if (c === "`") {
			begin().dynamic = true;
			const close = closeBacktick(raw, i);
			i = close === -1 ? raw.length : close + 1;
			continue;
		}
		const w = begin();
		if (c === "~" && (w.text === "" || ARRAY_ASSIGN_RE.test(w.text)) && !w.dynamic) w.tilde = true;
		w.text += c;
		i++;
	}
	finish();
	return { words, redirects, opens, closes };
}

/** Command name of a word, lowercase, without folders and `.exe`/`.cmd` (`C:\x\ORCA.EXE` -> `orca`). */
function stemOf(text: string): string {
	const base = text.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
	return base.replace(/\.(?:exe|cmd|bat)$/, "");
}

const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Reserved words after which the next word is still a command (`then orca ...`, `{ orca ...; }`, issue #106). */
const KEYWORDS: ReadonlySet<string> = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{", "time"]);
/** Commands that run their next word as the command, when no option follows them (`command -v orca` only looks it up). */
const WRAPPERS: ReadonlySet<string> = new Set(["command", "exec", "nohup", "builtin"]);

/**
 * The command words of a segment: leading `NAME=value` assignments, reserved words (`then`, `do`, `time -p`, `{`,
 * `!`, ...), `env [-i] [-u NAME] [NAME=value]...` and `command`/`exec`/`nohup` dropped (issue #106). `cd` is true
 * when `env -C <dir>` changes the folder of that one command (not of the commands after it).
 */
function commandWords(words: ShellWord[]): { words: ShellWord[]; cd: boolean } {
	let k = 0;
	let cd = false;
	for (;;) {
		while (k < words.length && ASSIGN_RE.test(words[k].text)) k++;
		const t = words[k]?.text;
		if (t === undefined) break;
		if (KEYWORDS.has(t)) {
			k++;
			if (t === "time") while (k < words.length && /^-[a-z]+$/.test(words[k].text)) k++;
			continue;
		}
		const stem = stemOf(t);
		if (WRAPPERS.has(stem) && words[k + 1] !== undefined && !words[k + 1].text.startsWith("-")) {
			k++;
			continue;
		}
		if (stem === "env") {
			k++;
			while (k < words.length) {
				const o = words[k].text;
				if (o === "-u" || o === "--unset" || o === "-C" || o === "--chdir") {
					if (o === "-C" || o === "--chdir") cd = true;
					k += 2;
				} else if (o.startsWith("-") || ASSIGN_RE.test(o)) {
					if (o.startsWith("--chdir=") || /^-C./.test(o)) cd = true;
					k++;
				} else break;
			}
			continue;
		}
		break;
	}
	return { words: words.slice(k), cd };
}

/** A file a heredoc writes earlier in the same call (`cat <<'EOF' > F`), issue #106. */
interface HeredocWrite {
	target: ShellWord;
	cdBefore: boolean;
	/** The body as written; undefined when its length is not known here (`$`/backtick in an unquoted body, `>>`). */
	text?: string;
}

export interface WorkerStartCall {
	agent?: ShellWord;
	/** `--spec-file` value (bash quoting already applied). */
	specFile?: ShellWord;
	/** `--spec` value (bash quoting already applied). */
	spec?: ShellWord;
	/** A `cd`/`pushd`/... ran earlier in the same call. */
	cdBefore: boolean;
	/** Files heredocs wrote earlier in the same call, in order (issue #106). */
	heredocWrites: HeredocWrite[];
	/** The heredoc or here-string on this start's stdin, for `--spec-file -`; `text` undefined when not known. */
	stdin?: { text?: string };
}

/** Flags whose value is read here; every other `--flag` that is followed by a non-flag word is assumed to take it. */
function readFlags(words: ShellWord[], cdBefore: boolean): WorkerStartCall {
	const call: WorkerStartCall = { cdBefore, heredocWrites: [] };
	for (let i = 0; i < words.length; i++) {
		const t = words[i].text;
		if (!t.startsWith("--")) continue;
		const eq = t.indexOf("=");
		const name = (eq === -1 ? t.slice(2) : t.slice(2, eq)).toLowerCase();
		let value: ShellWord | undefined;
		if (eq !== -1) value = { ...words[i], text: t.slice(eq + 1), tilde: false };
		else if (words[i + 1] !== undefined && !words[i + 1].text.startsWith("--")) value = words[i + 1];
		if (value === undefined) continue;
		if (name === "agent") call.agent = value;
		else if (name === "spec-file") call.specFile = value;
		else if (name === "spec") call.spec = value;
	}
	return call;
}

/** The Orca CLI word this guard looks for, in any case (scanSegment compares it in lower case too). */
const WORKER_START_RE = /worker-start/i;
/** A word that could name a variable to set: not part of a path or flag, and not a `$NAME`/`${NAME}` use. */
const NAMED_RE = /(?<![\w$/.\\-])(?<!\$\{)[A-Za-z_]\w*/g;
/** Bash builtins that assign their `NAME=value` arguments. */
const DECLARE_WORDS: ReadonlySet<string> = new Set(["export", "declare", "typeset", "readonly"]);
/** How deep `$(...)` inside `$(...)` is followed. */
const MAX_SUBST_DEPTH = 4;
/** Redirections that write their target with the command's output. */
const WRITE_OPS: ReadonlySet<string> = new Set([">", ">|", ">>", "&>", "&>>"]);

interface ScanState {
	cdBefore: boolean;
	writes: HeredocWrite[];
	/** Variables assigned so far in the call; undefined when the value is not certain here. */
	vars: Map<string, string | undefined>;
	/** How often the whole call names each word outside a path and a `$NAME`/`${NAME}` use: more than once is a second assignment, `read`, a loop. */
	named: ReadonlyMap<string, number>;
	/** `cdBefore` as it was at each open subshell `(`, restored at its `)` (PR #159 review, finding 2). */
	subshells: boolean[];
}

/** `raw` with every heredoc body (closing line included) turned into spaces: the command line without its data, at the same offsets. */
function blankBodies(raw: string, bodies: readonly HeredocRange[]): string {
	let out = "";
	let pos = 0;
	for (const b of [...bodies].sort((x, y) => x.start - y.start)) {
		if (b.end <= pos) continue;
		const from = Math.max(pos, b.start);
		out += raw.slice(pos, from) + " ".repeat(b.end - from);
		pos = b.end;
	}
	return out + raw.slice(pos);
}

/**
 * The commands inside the segment's `$(...)`/backticks, with their heredoc bodies (PR #159 review, finding 1).
 * parseBash gives the body of `$(cmd <<'EOF' ... EOF)` to the outer segment and leaves only the marker line in the
 * substitution text, which would read as an empty body. Each such text is replaced by the same span of the segment
 * with its bodies; a text that cannot be matched keeps its empty body, which stdinText reads as unknown (block).
 */
function substitutionTexts(seg: BashSegment, bodies: readonly HeredocRange[]): string[] {
	if (bodies.length === 0 || !seg.substitutions.some((s) => s.includes("<<"))) return seg.substitutions;
	const blanked = blankBodies(seg.raw, bodies);
	const full = findSubstitutions(blanked)
		.map((r) => {
			const from = blanked[r.start] === "`" ? r.start + 1 : r.start + 2;
			return seg.raw.slice(from, from + r.body.length);
		})
		.filter((t) => t.includes("<<"));
	let k = 0;
	return seg.substitutions.map((s) => {
		const at = s.indexOf("<<");
		if (at === -1 || k >= full.length || !full[k].startsWith(s.slice(0, at))) return s;
		return full[k++];
	});
}

/**
 * Every `orca orchestration worker-start ...` in the command, in order (top-level segments: `&&`, `;`, `|`,
 * `&` and newlines split them; the commands inside `$(...)` and backticks are read too, issue #106). `env`
 * and the assignments earlier in the command fill `$NAME` values.
 */
export function findWorkerStarts(command: string, env: NodeJS.ProcessEnv = {}): WorkerStartCall[] {
	if (typeof command !== "string" || !WORKER_START_RE.test(command)) return [];
	const found: WorkerStartCall[] = [];
	const source = command.replaceAll("\0", "");
	const named = new Map<string, number>();
	for (const [name] of source.matchAll(NAMED_RE)) named.set(name, (named.get(name) ?? 0) + 1);
	scanStarts(source, env, { cdBefore: false, writes: [], vars: new Map(), named, subshells: [] }, found, 0);
	return found;
}

function scanStarts(command: string, env: NodeJS.ProcessEnv, state: ScanState, found: WorkerStartCall[], depth: number): void {
	let segments;
	try {
		// Bodies go to the segment that opened them (`cat > F <<EOF && orca ...`: the body is cat's stdin, not orca words).
		segments = parseBash(command, { bodiesToOpener: true });
	} catch {
		return;
	}
	for (const seg of segments) {
		const bodies = seg.heredocs.length > 0 ? findHeredocRanges(seg.raw).bodies : [];
		// The commands inside `$(...)`/backticks run first. A `cd` there stays in its subshell; a file it writes does not.
		if (depth < MAX_SUBST_DEPTH) {
			for (const inner of substitutionTexts(seg, bodies)) {
				if (WORKER_START_RE.test(inner) || /<</.test(inner)) scanStarts(inner, env, { ...state, subshells: [] }, found, depth + 1);
			}
		}
		// A heredoc body is data: read the command line without it, past newlines in quotes and line continuations
		// (PR #159 review, finding 8).
		const line = shellWords(bodies.length > 0 ? blankBodies(seg.raw, bodies) : seg.raw, env, state.vars);
		for (let n = 0; n < line.opens; n++) state.subshells.push(state.cdBefore);
		noteAssignments(line.words, env, state);
		scanSegment(seg, bodies, line, state, found);
		// A `cd` inside `( ... )` ends at its `)` (PR #159 review, finding 2).
		for (let n = 0; n < line.closes && state.subshells.length > 0; n++) state.cdBefore = state.subshells.pop() === true;
	}
}

/**
 * Keeps the variables a segment sets for the commands after it (`SPEC=/tmp/a.md`, `export SPEC=...`; `NAME=x cmd` sets
 * it for `cmd` only). A value is certain only when nothing else in the call names the variable (a second assignment,
 * `read`, `unset`, a loop) and env has none, so an assignment that did not run can only leave it empty.
 */
function noteAssignments(words: ShellWord[], env: NodeJS.ProcessEnv, state: ScanState): void {
	const cmd = commandWords(words).words;
	if (cmd.length > 0 && !DECLARE_WORDS.has(cmd[0].text)) return;
	for (const w of words) {
		const m = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=/.exec(w.text);
		if (m === null) continue;
		const [head, name, plus] = m;
		let value: string | undefined = w.text.slice(head.length);
		if (w.tilde && (value === "~" || value.startsWith("~/"))) value = env.HOME ? env.HOME + value.slice(1) : undefined;
		state.vars.set(name, w.dynamic || plus !== "" || env[name] || state.named.get(name) !== 1 ? undefined : value);
	}
}

/** One segment's command: a `cd`, a `cat <<'EOF' > F` write, or an `orca orchestration worker-start`. */
function scanSegment(seg: BashSegment, bodies: readonly HeredocRange[], line: ShellLine, state: ScanState, found: WorkerStartCall[]): void {
	const cmd = commandWords(line.words);
	const words = cmd.words;
	if (words.length === 0) return;
	// `env -C <dir> cmd` runs only that command in `<dir>` (PR #159 review, finding 2).
	const cdBefore = state.cdBefore || cmd.cd;
	const stem = stemOf(words[0].text);
	if (CD_STEMS.has(stem)) {
		state.cdBefore = true;
		return;
	}
	const stdin = stdinText(seg.heredocs, bodies, line.redirects);
	// `cat <<'EOF' > F`: F holds the body when a later start in this call reads it (issue #106).
	if (stem === "cat" && stdin !== undefined && words.slice(1).every((w) => w.text.startsWith("-"))) {
		for (const r of line.redirects) {
			if (r.target !== undefined && WRITE_OPS.has(r.op)) state.writes.push({ target: r.target, cdBefore, text: r.op.endsWith(">>") ? undefined : stdin.text });
		}
		return;
	}
	// The command word itself must be Orca: `echo orca orchestration worker-start` is data.
	if (stem !== "orca") return;
	const rest = words.slice(1);
	const top = rest.findIndex((w) => w.text.toLowerCase() === "orchestration");
	const sub = rest.findIndex((w) => w.text.toLowerCase() === "worker-start");
	if (top === -1 || sub === -1 || sub < top) return;
	// Flags may come before `worker-start` too (`orca orchestration --agent antigravity worker-start`).
	const call = readFlags(
		rest.filter((_, k) => k !== top && k !== sub),
		cdBefore,
	);
	call.heredocWrites = [...state.writes];
	if (stdin !== undefined) call.stdin = stdin;
	found.push(call);
}

/**
 * The text a segment's heredoc or here-string feeds its stdin; `text` is undefined when its length is not known here
 * (an unquoted body with `$`/backticks, a body with no closing line, a `$'...'` delimiter).
 */
function stdinText(heredocs: BashSegment["heredocs"], bodies: readonly HeredocRange[], redirects: ShellRedirect[]): { text?: string } | undefined {
	const markers = redirects.filter((r) => r.op === "<<" || r.op === "<<-");
	if (markers.length > 0) {
		if (markers.length !== 1 || heredocs.length !== 1 || bodies.length !== 1) return {};
		const h = heredocs[0];
		// No closing line (also a body parseBash left with the outer segment, PR #159 review finding 1): unknown.
		if (bodies[0].unterminated === true || bodies[0].uncertain === true || h.uncertain === true) return {};
		// An unquoted delimiter expands `$...` and backticks in the body.
		return h.quoted || !/[$`]/.test(h.body) ? { text: h.body } : {};
	}
	const here = redirects.filter((r) => r.op === "<<<");
	if (here.length === 0) return undefined;
	const w = here[here.length - 1].target;
	return w === undefined || w.dynamic ? {} : { text: w.text };
}

interface PathEnv {
	cwd: string;
	home: string;
	env: NodeJS.ProcessEnv;
	platform: NodeJS.Platform;
	/** The OS temp folder (default os.tmpdir()). */
	tmpDir?: string;
}

/** The file a `--spec-file` value names, or why it cannot be named with certainty. */
function resolveSpecPath(w: ShellWord, cdBefore: boolean, p: PathEnv): { path: string } | { why: string } {
	if (w.dynamic) return { why: `\`--spec-file\` path contains a variable or command substitution that cannot be resolved here (${w.unknown ?? (w.text || "command substitution")}).` };
	let v = w.text;
	if (v === "") return { why: "`--spec-file` value is empty." };
	if (v === "-") return { why: "`--spec-file -` (stdin) length cannot be measured." };
	if (w.tilde && (v === "~" || v.startsWith("~/"))) v = path.join(p.home, v.slice(1));
	// Git Bash writes C: as /c/ and mounts the user's temp folder at /tmp.
	if (p.platform === "win32") {
		const m = /^\/([A-Za-z])(\/.*)?$/.exec(v);
		if (m) v = `${m[1].toUpperCase()}:${m[2] ?? "/"}`;
		else if (v === "/tmp" || v.startsWith("/tmp/")) v = path.join(p.tmpDir ?? os.tmpdir(), v.slice(4));
	}
	const absolute = path.isAbsolute(v) || /^[A-Za-z]:[\\/]/.test(v);
	if (!absolute && cdBefore) return { why: `Relative path \`${v}\` follows \`cd\` or another folder change in the same command, so which file it refers to is uncertain.` };
	return { path: path.resolve(p.cwd, v) };
}

/** Lines of the goal section (`## 목표`, `## Goal`, `## 목적`, `## Objective`), else the first body lines. */
function goalLines(lines: string[]): string[] {
	// `\b` does not work after Hangul (not a \w character), so the end is "not followed by a word character".
	const heading = /^#{1,6}\s*(?:목표|목적|goals?|objective)(?![\p{L}\p{N}_])/iu;
	const start = lines.findIndex((l) => heading.test(l.trim()));
	const picked: string[] = [];
	const from = start === -1 ? 1 : start + 1;
	for (let i = from; i < lines.length && picked.length < MAX_GOAL_LINES; i++) {
		const t = lines[i].trim();
		if (t === "") continue;
		if (/^#{1,6}\s/.test(t)) {
			if (start !== -1 || picked.length > 0) break;
			continue;
		}
		picked.push(cut(t, MAX_GOAL_LINE));
	}
	return picked;
}

/** `text` cut to at most `max` UTF-16 units, ending in `…` when cut, never splitting a surrogate pair. */
function cut(text: string, max: number): string {
	if (utf16Length(text) <= max) return text;
	let head = text.slice(0, Math.max(0, max - 1));
	if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
	return `${head}…`;
}

/** Forward-slash form of a path (Orca and agy read both; the spec text stays free of backslash escapes). */
const slashed = (p: string): string => p.replace(/\\/g, "/");

/**
 * The short spec that replaces a long one (at most `limit` units), or undefined when even the marker, the full
 * file's path and the read-first line do not fit. Order of what is kept: the title (cut if needed), the path,
 * "read that file first", the reason line, then whole goal lines and one cut goal line while they fit.
 */
export function shortSpec(original: string, fullPath: string, limit = SHORT_SPEC_LIMIT): string | undefined {
	const lines = original.replace(/^\uFEFF/, "").split(/\r?\n/);
	const first = Math.max(0, lines.findIndex((l) => l.trim() !== ""));
	const fullTitle = cut(lines[first]?.trim() ?? "", MAX_TITLE);
	const goals = goalLines(lines.slice(first));
	const build = (title: string, g: string[]): string =>
		[
			title,
			`Full spec: ${slashed(fullPath)}`,
			"Read & follow this file in full first; overrides summary.",
			...(g.length > 0 ? ["Goals:", ...g.map((l) => (l.startsWith("-") ? l : `- ${l}`))] : []),
			`(${AGY_OVERWRITE_KO}; xiegent shortened)`,
			"",
		].join("\n");
	const room = limit - utf16Length(build("", []));
	// The title carries the spec marker: keep at least the marker and a little after it, else give up.
	if (room < Math.min(utf16Length(fullTitle), SPEC_MARKER.length + 2)) return undefined;
	const title = cut(fullTitle, room);
	for (let n = goals.length; n >= 0; n--) {
		const kept = goals.slice(0, n);
		const text = build(title, kept);
		if (utf16Length(text) > limit) continue;
		if (n < goals.length) {
			// Room for part of the next goal line: what a one-unit line would cost, less that unit. A line that already
			// starts with "-" is written as it is, without the "- " the other lines get (issue #123).
			const part = limit - (utf16Length(build(title, [...kept, goals[n].startsWith("-") ? "-" : "x"])) - 1);
			if (part >= MIN_GOAL_PART) {
				const more = build(title, [...kept, cut(goals[n], part)]);
				if (utf16Length(more) <= limit) return more;
			}
		}
		return text;
	}
	return undefined;
}

/** How many `.full-<n>` names the guard tries before it gives up (issue #109). */
const MAX_FULL_NAMES = 100;

/** The n-th sibling name for the full spec: `<dir>/<name>.full<ext>`, then `.full-2`, `.full-3`, ... */
function fullName(specPath: string, n: number): string {
	const ext = path.extname(specPath);
	const stem = specPath.slice(0, specPath.length - ext.length);
	return `${stem}.full${n === 1 ? "" : `-${n}`}${ext}`;
}

/** The first sibling name `exists` does not report (a prediction; the `wx` write decides). */
function fullPathFor(specPath: string, exists: (p: string) => boolean): string {
	for (let n = 1; n <= MAX_FULL_NAMES; n++) {
		const candidate = fullName(specPath, n);
		if (!exists(candidate)) return candidate;
	}
	return fullName(specPath, MAX_FULL_NAMES);
}

const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException)?.code;

interface Rewrite {
	specPath: string;
	fullPath: string;
	units: number;
}

export type AgySpecVerdict =
	| { action: "pass" }
	| ({ action: "rewrote"; rewrites: Rewrite[] } & Rewrite)
	| { action: "block"; reason: string };

const WHY_TRUNCATES = `${AGY_OVERWRITE_KO}, which strips the Orca preamble and turns off worker mode.`;
const METHOD =
	`Method: write the full spec to a new file in the OS temp folder (temp) using the \`write\` tool, then write a separate short spec file starting with \`${SPEC_MARKER} ...\` on line 1 and <= ${AGY_SPEC_LIMIT} units (around ${SHORT_SPEC_LIMIT} units recommended, like the guard creates) containing a few key goal lines, the full spec file's absolute path, and "read that file in full first", and pass \`--spec-file "<absolute path to short spec>"\`.`;

/** The block reason: what went wrong, the limit, why it matters and the method. */
function blockReason(why: string): string {
	return `[xiegent-agy-spec] antigravity (agy) worker spec limit ${AGY_SPEC_LIMIT} UTF-16 units (${AGY_SPEC_LIMIT} = paste target with preamble ${AGY_PASTE_LIMIT} - Orca preamble reserve ${ORCA_PREAMBLE_RESERVE}). ${why} ${WHY_TRUNCATES} ${METHOD}`;
}

const samePath = (a: string, b: string, platform: NodeJS.Platform): boolean =>
	platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

const isInside = (child: string, parent: string, platform: NodeJS.Platform): boolean => {
	const rel = path.relative(platform === "win32" ? parent.toLowerCase() : parent, platform === "win32" ? child.toLowerCase() : child);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/** The real path; `.native` also turns a Windows 8.3 short name into the long one. */
function realOrSelf(p: string): string {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return p;
	}
}

/**
 * True when the file, or a folder above it, is a link or junction. The walk stops at the temp folder (macOS
 * reaches it through the `/var` link, which is not the spec's doing).
 */
function hasLink(file: string, tmpDir: string, platform: NodeJS.Platform): boolean {
	const sys = os.tmpdir();
	const stops = [path.resolve(tmpDir), realOrSelf(tmpDir), path.resolve(sys), realOrSelf(sys)];
	let c = path.resolve(file);
	for (;;) {
		if (stops.some((s) => samePath(c, s, platform))) return false;
		try {
			if (fs.lstatSync(c).isSymbolicLink()) return true;
		} catch {
			/* a folder we cannot stat is not judged a link */
		}
		const up = path.dirname(c);
		if (up === c) return false;
		c = up;
	}
}

export interface CheckOptions extends PathEnv {
	readFile?: (p: string) => Buffer;
	/** A test writer simulating a partial write calls created after exclusive open, before throwing. */
	writeFile?: (p: string, data: Buffer | string, flag: "wx", created: () => void) => void;
	/** Replaces `to` with `from` in one step (issue #109: the spec is never left half written). */
	renameFile?: (from: string, to: string) => void;
	removeFile?: (p: string) => void;
	exists?: (p: string) => boolean;
	/** Blocks for `ms` before a rename is tried again (default: a synchronous wait). */
	sleep?: (ms: number) => void;
}

/**
 * Waits before each new try of a rename Windows refused for a moment, 375 ms in all (PR #159 review, finding 5): a
 * virus scanner, indexer or editor that has just opened the spec keeps a rename over it from going through.
 */
const RENAME_RETRY_MS: readonly number[] = [25, 50, 100, 200];
/** The codes Windows gives a rename over a file another process holds open. */
const RENAME_BUSY: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

type Plan = { kind: "ok" } | { kind: "block"; why: string } | { kind: "rewrite"; specPath: string; raw: Buffer; text: string; units: number };

/** What to do with one antigravity `--spec-file`, without writing anything. */
function planSpecFile(call: WorkerStartCall, w: ShellWord, opts: CheckOptions, readFile: (p: string) => Buffer): Plan {
	// `--spec-file -` with a heredoc or here-string on stdin: the text is in the command (issue #106).
	if (!w.dynamic && w.text === "-" && call.stdin !== undefined) {
		if (call.stdin.text === undefined) return { kind: "block", why: "The heredoc passed via `--spec-file -` contains a variable or command substitution that cannot be resolved here, so its length cannot be measured. Use a quoted delimiter (<<'EOF') or pass a file." };
		const units = utf16Length(call.stdin.text.replace(/^\uFEFF/, ""));
		if (units <= AGY_SPEC_LIMIT) return { kind: "ok" };
		return { kind: "block", why: `The heredoc spec passed via \`--spec-file -\` is ${units} UTF-16 units. Because this text is inline on the command line, the guard cannot rewrite it into a file.` };
	}
	const resolved = resolveSpecPath(w, call.cdBefore, opts);
	if ("why" in resolved) return { kind: "block", why: `${resolved.why} Pass an absolute path instead.` };
	const specPath = resolved.path;
	// A heredoc earlier in the same call writes this file when the command runs: measure that body (issue #106).
	for (let k = call.heredocWrites.length - 1; k >= 0; k--) {
		const hw = call.heredocWrites[k];
		const target = resolveSpecPath(hw.target, hw.cdBefore, opts);
		if (!("path" in target) || !samePath(target.path, specPath, opts.platform)) continue;
		const where = `The spec \`${slashed(specPath)}\` written by a heredoc in the same command`;
		if (hw.text === undefined) return { kind: "block", why: `${where} has unknown length here (the body uses variables/command substitution or appends with \`>>\`). Write the file first, then start separately.` };
		const units = utf16Length(hw.text.replace(/^\uFEFF/, ""));
		if (units <= AGY_SPEC_LIMIT) return { kind: "ok" };
		return { kind: "block", why: `${where} is ${units} UTF-16 units. Because this file is created when the command runs, the guard cannot shorten it beforehand. Write the file first, then start separately.` };
	}
	let raw: Buffer;
	try {
		raw = readFile(specPath);
	} catch (e) {
		return { kind: "block", why: `Could not read \`--spec-file\` file \`${slashed(specPath)}\` (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}). Verify the absolute path and try again.` };
	}
	// The on-disk file is pasted with readFile("utf8"), including a leading BOM.
	// Strip it only for title/marker interpretation, not from the paste budget.
	const decoded = raw.toString("utf8");
	const units = utf16Length(decoded);
	const text = decoded.replace(/^\uFEFF/, "");
	if (units <= AGY_SPEC_LIMIT) return { kind: "ok" };
	const tmpDir = opts.tmpDir ?? os.tmpdir();
	const where = `\`${slashed(specPath)}\` (${units} UTF-16 units)`;
	if (hasLink(specPath, tmpDir, opts.platform)) {
		return { kind: "block", why: `The path to long spec ${where} contains a symlink or junction, so the guard will not rewrite it to a short spec.` };
	}
	const inTemp = isInside(realOrSelf(specPath), realOrSelf(tmpDir), opts.platform) || isInside(specPath, path.resolve(tmpDir), opts.platform);
	const marked = text.startsWith(SPEC_MARKER);
	if (!inTemp && !marked) {
		return {
			kind: "block",
			why: `Long spec ${where} is outside the OS temp folder and lacks the \`${SPEC_MARKER}\` marker on line 1, so the guard will not rewrite a file that may not be a spec.`,
		};
	}
	return { kind: "rewrite", specPath, raw, text, units };
}

/**
 * Judges one bash command. Every antigravity start is judged before anything is written: one block blocks the
 * call, otherwise every long `--spec-file` is rewritten in place (the full text kept beside it).
 */
type RewritePlan = Extract<Plan, { kind: "rewrite" }>;

/** Every antigravity start of the command judged, nothing written: the block reason, or the files to rewrite. */
function planStarts(command: string, opts: CheckOptions): { reason: string } | { rewrites: RewritePlan[] } {
	const readFile = opts.readFile ?? ((p: string) => fs.readFileSync(p));
	const blocks: string[] = [];
	const rewrites: RewritePlan[] = [];
	for (const call of findWorkerStarts(command, opts.env)) {
		if (call.agent === undefined) continue;
		if (call.agent.dynamic) {
			if (call.specFile || call.spec) blocks.push("Cannot read `--agent` value here to verify whether it is antigravity. Write the agent name literally.");
			continue;
		}
		if (call.agent.text.toLowerCase() !== AGY_AGENT) continue;
		if (call.specFile !== undefined) {
			const plan = planSpecFile(call, call.specFile, opts, readFile);
			if (plan.kind === "block") blocks.push(plan.why);
			else if (plan.kind === "rewrite" && !rewrites.some((r) => samePath(r.specPath, plan.specPath, opts.platform))) rewrites.push(plan);
			continue;
		}
		if (call.spec !== undefined) {
			if (call.spec.dynamic) blocks.push("`--spec` text contains a variable or command substitution that cannot be resolved here, so its length cannot be measured.");
			else if (utf16Length(call.spec.text) > AGY_SPEC_LIMIT) {
				blocks.push(`\`--spec\` text is ${utf16Length(call.spec.text)} UTF-16 units. Because this text is inline on the command line, the guard cannot rewrite it into a file.`);
			}
		}
	}
	return blocks.length > 0 ? { reason: blockReason(blocks.join(" ")) } : { rewrites };
}

/**
 * Judges one bash command without writing anything (issue #105): the block checkAgyWorkerStart would return, or
 * pass. The pi lead runs this where xiegent-ux loads (before xiegent-guard) and checkAgyWorkerStart, which writes,
 * after the guard, so a call the guard blocks never changes a spec file.
 */
export function judgeAgyWorkerStart(command: string, opts: CheckOptions): { action: "pass" } | { action: "block"; reason: string } {
	const plan = planStarts(command, opts);
	return "reason" in plan ? { action: "block", reason: plan.reason } : { action: "pass" };
}

function writeExclusive(p: string, data: Buffer | string, flag: "wx", created: () => void): void {
	const fd = fs.openSync(p, flag);
	created();
	try {
		fs.writeFileSync(fd, data);
	} catch (error) {
		try { fs.closeSync(fd); } catch { /* retain the write error */ }
		throw error;
	}
	fs.closeSync(fd);
}

export function checkAgyWorkerStart(command: string, opts: CheckOptions): AgySpecVerdict {
	const writeFile = opts.writeFile ?? writeExclusive;
	const renameFile = opts.renameFile ?? ((from: string, to: string) => fs.renameSync(from, to));
	const removeFile = opts.removeFile ?? ((p: string) => fs.rmSync(p, { force: true }));
	const exists = opts.exists ?? ((p: string) => fs.existsSync(p));
	const sleep = opts.sleep ?? sleepSync;
	const cleanupFailures: string[] = [];
	const tryRemove = (p: string): void => {
		try {
			removeFile(p);
		} catch (e) {
			if (errCode(e) !== "ENOENT") cleanupFailures.push(p);
		}
	};
	const cleanupNote = (): string => cleanupFailures.length === 0 ? "" :
		` Cleanup could not confirm removal of ${cleanupFailures.length} generated file(s): ${cleanupFailures.slice(0, 2).map(slashed).join(", ")}${cleanupFailures.length > 2 ? ", …" : ""}.`;
	/** renameFile, tried again a few times on Windows while another process holds the spec open; throws the last error. */
	const replace = (from: string, to: string): void => {
		for (let n = 0; ; n++) {
			try {
				renameFile(from, to);
				return;
			} catch (e) {
				if (opts.platform !== "win32" || n >= RENAME_RETRY_MS.length || !RENAME_BUSY.has(errCode(e) ?? "")) throw e;
				sleep(RENAME_RETRY_MS[n]);
			}
		}
	};

	const plan = planStarts(command, opts);
	if ("reason" in plan) return { action: "block", reason: plan.reason };
	const rewrites = plan.rewrites;
	if (rewrites.length === 0) return { action: "pass" };

	const done: Rewrite[] = [];
	// A path too long for the 300-unit form falls back to the pass limit, which still fits without BASE DRIFT.
	const shortFor = (r: (typeof rewrites)[number], fullPath: string): string | undefined => shortSpec(r.text, fullPath) ?? shortSpec(r.text, fullPath, AGY_SPEC_LIMIT);
	const tooLong = (r: (typeof rewrites)[number]) => ({ action: "block" as const, reason: blockReason(`Even the auto-shortened spec exceeds the limit (path too long): \`${slashed(r.specPath)}\`.${cleanupNote()}`) });
	// Issue #123: every start is checked before the first file is written, so a later start whose short spec cannot fit
	// leaves the earlier specs as they were (the block says "nothing is written"). The write below still checks the name
	// it really got, which can differ when another writer took the predicted one.
	for (const r of rewrites) if (shortFor(r, fullPathFor(r.specPath, exists)) === undefined) return tooLong(r);
	// Stage 1: every full copy is written and every short spec is made before any spec is replaced, so a later start
	// whose real name came out longer (EEXIST race) still blocks with every spec as it was; its own copies go (#123).
	const staged: Array<{ r: (typeof rewrites)[number]; fullPath: string; short: string }> = [];
	const dropStaged = (from: number): void => {
		for (const s of staged.slice(from)) tryRemove(s.fullPath);
	};
	for (const r of rewrites) {
		// Issue #109: `wx` is the real test for a free name; another writer may take one between `exists` and the write.
		let fullPath: string | undefined;
		let lastError: unknown;
		for (let n = 1; n <= MAX_FULL_NAMES && fullPath === undefined; n++) {
			const candidate = fullName(r.specPath, n);
			if (exists(candidate)) continue;
			let created = false;
			try {
				writeFile(candidate, r.raw, "wx", () => { created = true; });
				fullPath = candidate;
			} catch (e) {
				lastError = e;
				if (created) tryRemove(candidate);
				if (created || errCode(e) !== "EEXIST") break;
			}
		}
		if (fullPath === undefined) {
			dropStaged(0);
			const why = lastError === undefined ? `could not find a free name (\`.full\`~\`.full-${MAX_FULL_NAMES}\`)` : (lastError as Error).message;
			return { action: "block", reason: blockReason(`Could not move full spec beside \`${slashed(fullName(r.specPath, 1))}\`: ${why}.${cleanupNote()}`) };
		}
		const short = shortFor(r, fullPath);
		if (short === undefined) {
			tryRemove(fullPath);
			dropStaged(0);
			return tooLong(r);
		}
		staged.push({ r, fullPath, short });
	}
	// Stage 2: issue #109: write each short spec beside its spec and rename it over the spec, so an interrupted write
	// never leaves a cut spec; on a failure the guard's own files for this and the later starts go and their originals stay.
	for (const [i, { r, fullPath, short }] of staged.entries()) {
		const tmpPath = `${r.specPath}.xg-${process.pid}-${Date.now().toString(36)}.tmp`;
		let created = false;
		try {
			writeFile(tmpPath, short, "wx", () => { created = true; });
			created = true; // A successful injected writer also owns its output.
			replace(tmpPath, r.specPath);
		} catch (e) {
			if (created) tryRemove(tmpPath);
			dropStaged(i);
			return { action: "block", reason: blockReason(`Could not write short spec to \`${slashed(r.specPath)}\`: ${(e as Error).message}.${cleanupNote()}`) };
		}
		done.push({ specPath: r.specPath, fullPath, units: r.units });
	}
	return { action: "rewrote", ...done[0], rewrites: done };
}
