/**
 * Guardrails gate - pure logic (no pi imports; node tests import this file
 * directly). Three guards: live-package edits, read-only mode and pre-push
 * verification. Bash parsing reuses the shared parser/analyzer and the
 * read-only classifier from xiegent-gate (one raw word re-reader only
 * recovers quoted Windows path operands the tokenizer mangles).
 * Filesystem and git access live in repo.ts / verify.ts.
 */
import { homedir } from "node:os";
import * as path from "node:path";
import { findOpenerHeredocBodies, parseBash, parseBashShared, skipData, withoutHeredocTexts, withParseMemo } from "../../shared/bash-parse.ts";
import type { BashSegment, BashWord } from "../../shared/bash-parse.ts";
import {
	baseName,
	decodeAnsiCQuoting,
	expandEnvSplitWords,
	isPipeBefore,
	reinterpCodes,
	scanCommandWords,
	ShellFolders,
	SHELLS,
} from "../../shared/bash-analyze.ts";
import { parseGitInvocation } from "../../shared/git-invocation.ts";
import { GUARD_TEXT } from "../../shared/platform.ts";
import { isReadOnlyBash } from "../gate/gate.ts";
import { bashWriteViolation, GUARDED_EXT } from "../reads/bash-guard.ts";
import { bashQuote, EXEC_CODE_RE, GIT_REACHED_ENV_RE, scanPowerShell, STDIN_CODE_RE, UNRESOLVED_BASH, wildcardPathMayBeInside, wildcardPathMayCover, wildcardSegmentMatch } from "./powershell.ts";

/** Block/notice tag shared by all three guards. */
export const GUARDRAILS_TAG = "[guardrails]";

/** The only roles a task call may target in read-only mode (research/review only). */
export const READONLY_ALLOWED_ROLES = ["explore", "librarian", "reviewer", "security-reviewer", "debugger"];

/** Mutable guardrails memory for one session process. */
export interface GuardrailsState {
	readOnly: boolean;
	allowLiveEdit: boolean;
	skipVerifyOnce: boolean;
	/** Read-only change announcement to inject into the next turn's context. */
	pendingNotice?: string;
}

export function emptyGuardrailsState(): GuardrailsState {
	return { readOnly: false, allowLiveEdit: false, skipVerifyOnce: false };
}

/** Block decision. Allowed calls return undefined. */
export interface GuardBlock {
	reason: string;
}

export const READONLY_ON_NOTICE =
	`${GUARDRAILS_TAG} Read-only mode is ON. edit/write, mutating bash and task calls to any ` +
	`role other than explore/librarian/reviewer/security-reviewer/debugger (qa included: it installs apps and drives ` +
	`devices) are blocked until the user runs /readonly off (or says read모드 해제 / ` +
	`수정해도 돼). Read and inspect only.`;

export const READONLY_OFF_NOTICE =
	`${GUARDRAILS_TAG} Read-only mode is OFF. File changes and implementer task calls are allowed again.`;

// ---------------------------------------------------------------------------
// Read-only mode: prompt phrases and the tool table.
// ---------------------------------------------------------------------------

const READONLY_OFF_PHRASES = ["/readonly off", "read모드 해제", "읽기 전용 해제", "read-only mode off", "수정해도 돼", "수정해도돼"];
const READONLY_ON_PHRASES = ["read모드", "읽기 전용", "읽기만 해", "읽기만해", "read-only mode"];

/**
 * Whether a user prompt turns read-only mode on or off. Off phrases are
 * checked first: "read모드 해제" also contains "read모드".
 */
export function detectReadOnlyPrompt(text: unknown): "on" | "off" | undefined {
	if (typeof text !== "string" || text === "") return undefined;
	const lower = text.toLowerCase();
	for (const phrase of READONLY_OFF_PHRASES) {
		if (lower.includes(phrase)) return "off";
	}
	for (const phrase of READONLY_ON_PHRASES) {
		if (lower.includes(phrase)) return "on";
	}
	return undefined;
}

const TELEGRAM_INPUT_PREFIX = "[telegram] ";

/**
 * The text of an `input` event that may toggle read-only mode, or
 * undefined when the event is not the user speaking. Extension-sourced
 * input only counts when it is a Telegram bridge user message (the
 * design-gate convention): the text after the "[telegram] " prefix, first
 * line only. Any other source (interactive/TUI/RPC) is the user as-is.
 * `before_agent_start` prompts never go through here, so injected task or
 * system text carrying a toggle phrase cannot flip the mode.
 */
export function userToggleText(source: unknown, text: unknown): string | undefined {
	if (typeof text !== "string" || text === "") return undefined;
	if (source === "extension") {
		if (!text.startsWith(TELEGRAM_INPUT_PREFIX)) return undefined;
		const line = text.slice(TELEGRAM_INPUT_PREFIX.length).split("\n", 1)[0].trim();
		return line === "" ? undefined : line;
	}
	return text;
}

/** Applies a prompt phrase to the state. Returns true when the mode changed. */
export function applyPromptToReadOnly(state: GuardrailsState, text: unknown): boolean {
	const change = detectReadOnlyPrompt(text);
	if (change === "on" && !state.readOnly) {
		state.readOnly = true;
		state.pendingNotice = READONLY_ON_NOTICE;
		return true;
	}
	if (change === "off" && state.readOnly) {
		state.readOnly = false;
		state.pendingNotice = READONLY_OFF_NOTICE;
		return true;
	}
	return false;
}

/** Task items of a task call (single call or tasks batch). */
function taskItems(input: unknown): Array<Record<string, unknown>> | undefined {
	if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
	const rec = input as Record<string, unknown>;
	if (Array.isArray(rec.tasks)) {
		return rec.tasks.filter(
			(t): t is Record<string, unknown> => !!t && typeof t === "object" && !Array.isArray(t),
		);
	}
	return [rec];
}

/**
 * True when a task call delegates outside the read-only allowlist
 * (explore/librarian/reviewer/security-reviewer/debugger). A call whose role cannot be read
 * (category delegation, missing subagent_type) counts too: read-only
 * mode fails closed on unknown delegation.
 */
export function taskTargetsImplementer(input: unknown): boolean {
	const items = taskItems(input);
	if (items === undefined || items.length === 0) return true;
	for (const item of items) {
		const role =
			typeof item.subagent_type === "string" ? item.subagent_type.trim().toLowerCase() : "";
		if (role === "") return true;
		if (!READONLY_ALLOWED_ROLES.includes(role)) return true;
	}
	return false;
}

function readOnlyReason(toolName: string): string {
	return (
		`${GUARDRAILS_TAG} Read-only mode is on, so this ${toolName} call is blocked. ` +
		`Read and inspect only; the user can run /readonly off to allow changes.`
	);
}

/**
 * Read-only tool table: edit/write, mutating bash (per the gate's
 * classifier) and implementer task calls are blocked while the mode is on.
 * Everything else (read, search, read-only bash, research tasks) passes.
 */
export function gateReadOnlyToolCall(
	toolName: string,
	input: unknown,
	state: GuardrailsState,
): GuardBlock | undefined {
	if (!state.readOnly) return undefined;
	if (toolName === "edit" || toolName === "write") return { reason: readOnlyReason(toolName) };
	if (toolName === "bash") {
		const command =
			input != null && typeof input === "object" && !Array.isArray(input)
				? (input as Record<string, unknown>).command
				: undefined;
		if (typeof command === "string" && !isReadOnlyBash(command)) {
			return { reason: readOnlyReason(toolName) };
		}
		return undefined;
	}
	if (toolName === "task" && taskTargetsImplementer(input)) {
		return { reason: readOnlyReason(toolName) };
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Path helpers.
// ---------------------------------------------------------------------------

/** Absolute, slash-normalized path for containment compares (drive-letter case folded on Windows). */
export function normalizePathForCompare(p: string): string {
	let resolved = path.resolve(p).replace(/\\/g, "/");
	if (resolved.length > 1) resolved = resolved.replace(/\/+$/, "");
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** True when target is the root itself or strictly below it. Both must be absolute. */
export function isInsideOrEqual(target: string, root: string): boolean {
	const t = normalizePathForCompare(target);
	const r = normalizePathForCompare(root);
	return t === r || t.startsWith(`${r}/`);
}

/**
 * Resolves one path candidate from a tool input or bash word against cwd:
 * strips a leading "@", expands "~". Words carrying shell expansion
 * ($VAR, globs, braces) cannot be resolved statically and yield "".
 */
export function resolveCandidatePath(raw: string, cwd: string): string {
	let s = raw.trim();
	if (s.startsWith("@")) s = s.slice(1);
	if (s === "") return "";
	if (/[$`*?{}[\]]/.test(s)) return "";
	if (s === "~") return homedir();
	if (s.startsWith("~/") || s.startsWith("~\\")) return path.resolve(homedir(), s.slice(2));
	if (process.platform === "win32") {
		// MSYS/Git-Bash drive spellings (/c/Users/..., /cygdrive/c/...):
		// Node's win32 resolve would root them on the current drive instead.
		const msys = /^\/(?:cygdrive\/)?([A-Za-z])(\/.*)?$/.exec(s.replace(/\\/g, "/"));
		if (msys) return path.resolve(`${msys[1]}:/`, `.${msys[2] ?? "/"}`);
	}
	return path.resolve(cwd, s);
}

/** True for a path that needs no base directory (absolute in either OS spelling). */
function isRootedPath(raw: string): boolean {
	return path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw);
}

// ---------------------------------------------------------------------------
// Raw word recovery for path operands (Windows drive paths).
// ---------------------------------------------------------------------------

/**
 * Word texts of one segment head re-read from its raw text with bash's
 * double-quote backslash rule (a backslash is kept unless it escapes
 * `$`, a backtick, `"`, `\` or a newline). The shared tokenizer drops
 * every backslash inside double quotes, so a quoted "C:\\Users\\repo"
 * operand reaches the parsed words mangled to "C:Usersrepo"; path
 * operands that decide a guard (cd targets, `git -C`, write targets)
 * are recovered from the raw text instead. Only used to recover such
 * operands - command judgement stays on the shared parser. Never throws.
 */
export function rawWordTexts(raw: string, maxTokens?: number): string[] {
	const toks: string[] = [];
	let buf = "";
	let has = false;
	// Index in raw where the word in buf started, so a digits-only word can be
	// told apart from an fd number by what comes right before its first digit.
	let start = 0;
	// True while every character of buf was added literally (unquoted, unescaped):
	// a digits-only buf of those is a cheap fd-number candidate.
	let plain = true;
	let quote: string | null = null;
	const flush = (): boolean => {
		if (has) {
			toks.push(buf);
			if (maxTokens !== undefined && toks.length >= maxTokens) return true;
		}
		buf = "";
		has = false;
		plain = true;
		return false;
	};
	/** Marks the start of a new word at index i (quoted or escaped words too). */
	const begin = (i: number): void => {
		if (!has) start = i;
		has = true;
	};
	for (let i = 0; i < raw.length; i++) {
		const c = raw[i];
		if (quote === "'") {
			if (c === "'") quote = null;
			else buf += c;
			continue;
		}
		if (quote === '"') {
			if (c === "\\") {
				const n = raw[i + 1];
				if (n === "\n") i++;
				else if (n === "$" || n === "`" || n === '"' || n === "\\") {
					buf += n;
					i++;
				} else buf += c;
				continue;
			}
			if (c === '"') quote = null;
			else buf += c;
			continue;
		}
		if (quote === "$'") {
			if (c === "\\" && i + 1 < raw.length) {
				buf += raw[i + 1];
				i++;
			} else if (c === "'") quote = null;
			else buf += c;
			continue;
		}
		if (c === "\\") {
			const n = raw[i + 1];
			if (n === "\n") i++;
			else if (n !== undefined) {
				begin(i);
				buf += n;
				plain = false;
				i++;
			}
			continue;
		}
		if (c === "'" || c === '"') {
			begin(i);
			plain = false;
			quote = c;
			continue;
		}
		if (c === "$" && raw[i + 1] === "'") {
			begin(i);
			plain = false;
			quote = "$'";
			i++;
			continue;
		}
		if (c === "#" && !has) break;
		if (c === "<" || c === ">") {
			// A digits-only word that starts at a word boundary right before a
			// redirect is an fd number (`2>&1`, `2>/dev/null`), not an operand,
			// so drop it instead of turning it into a path. Digits glued to a
			// word (`$(a)2`, `""2`, `x2`) stay operands. An fd duplication
			// (`>&1`, `2>&-`, `<&0`) is skipped whole.
			if (has && plain && /^[0-9]+$/.test(buf) && isFdBoundary(raw, start)) {
				buf = "";
				has = false;
			} else {
				if (flush()) return toks;
			}
			const dup = raw[i + 1] === "&" ? /^&[0-9-]+/.exec(raw.slice(i + 1)) : null;
			if (dup) i += dup[0].length;
			continue;
		}
		if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")") {
			if (flush()) return toks;
			continue;
		}
		buf += c;
		if (!has) start = i;
		has = true;
	}
	flush();
	return toks;
}

/** True when the character at `i` is in the `\s` set (ASCII 9-13 and 32, and the non-ASCII spaces `\s` knows); a control character is not. */
function isJsSpaceAt(s: string, i: number): boolean {
	const c = s.charCodeAt(i);
	if (c === 32 || (c >= 9 && c <= 13)) return true;
	return c >= 128 && /\s/.test(s[i]);
}

/** First word of `s` as `s.trim().split(/\s+/)[0]` gives it (empty when blank), without splitting the rest of `s`. */
function firstWordOf(s: string): string {
	let i = 0;
	const len = s.length;
	while (i < len && isJsSpaceAt(s, i)) i++;
	if (i >= len) return "";
	let j = i + 1;
	while (j < len && !isJsSpaceAt(s, j)) j++;
	return s.slice(i, j);
}

/** True when the character before a word start leaves the digits a bare word (an fd number). */
function isFdBoundary(raw: string, start: number): boolean {
	if (start === 0) return true;
	return " \t\r\n;|&(".includes(raw[start - 1]);
}

/** The part of a segment before any heredoc body (where its own words live). */
function segmentHeadRaw(segment: BashSegment): string {
	if (segment.heredocs.length === 0) return segment.raw;
	const nl = segment.raw.indexOf("\n");
	return nl === -1 ? segment.raw : segment.raw.slice(0, nl);
}

/** True when bash fills something into this text before it runs it: a `$` or a backtick outside single quotes and not escaped. */
function bashFillsIn(raw: string): boolean {
	return !/^(?:[^\\'"$`]|\\[\s\S]|'[^']*'|"(?:[^\\"$`]|\\[\s\S])*")*$/.test(raw);
}

/** A quote of a script inside the single quotes of bash. In the raw text it ends a text of the script too early, and the rest looks like code: only the reading as a bash line gets that. */
const MISREAD_QUOTES_RE = /'\\''/;

/** Reads the text of a PowerShell call as a bash line first, then as the script it is: the closer reading adds to what the first one refuses. Both use up one bound of file look-ups; the commands the second one runs do not count for what is read after it. */
function inBothReadings(misread: boolean, read: (lineOnly: boolean, spellings: SpellingMemo) => string | undefined): string | undefined {
	const spellings = newSpellingMemo();
	return read(true, spellings) ?? (misread ? undefined : read(false, spellings));
}

/** cd/pushd argument words recovered from a segment's raw text, when the segment is a cd. */
function rawCdArgs(segment: BashSegment): string[] | undefined {
	const toks = rawWordTexts(segmentHeadRaw(segment));
	if (toks.length === 0) return undefined;
	const head = baseName(toks[0]);
	if (head !== "cd" && head !== "pushd" && head !== "chdir") return undefined;
	return toks.slice(1);
}

/** Option letters `cd` accepts in bash (-L, -P, -e, -@; combined groups allowed). */
const CD_OPTION_LETTERS = new Set(["L", "P", "e", "@"]);

/**
 * The directory a `cd`/`pushd` with these argument words changes to, read
 * the way bash reads them: option groups are consumed, `--` ends them, `-`
 * means the previous directory (OLDPWD, i.e. the directory before an
 * earlier `cd` in the same command) and no operand means HOME. Undefined
 * when the directory cannot be determined - an operand carrying shell
 * expansion ($VAR, command substitution, globs) or `-` before any earlier
 * cd - so callers know every following command runs somewhere unknown
 * (fail closed for pushes). An unknown option letter makes bash print an
 * error and stay put, so the current directory is the answer.
 */
function cdTargetDir(texts: string[], curDir: string, prevDir: string | undefined): string | undefined {
	let i = 0;
	// cmd.exe's `cd /d <dir>` (also `chdir /d <dir>`, e.g. inside `cmd /c "..."`): `/d` only lets the drive change too, the
	// operand is the folder. Bash would read `/d` as a folder and refuse the second operand; the folder that follows is
	// followed here, the reading that matters for what a later relative write reaches. A lone `/d` stays a folder named d.
	if (texts[0] !== undefined && texts[0].toLowerCase() === "/d" && texts.slice(1).some((t) => t !== "")) i = 1;
	for (; i < texts.length; i++) {
		const t = texts[i];
		if (t === "--") {
			i++;
			break;
		}
		if (!t.startsWith("-") || t === "-") break;
		for (const letter of t.slice(1)) {
			if (!CD_OPTION_LETTERS.has(letter)) return curDir;
		}
	}
	// `cd $HOME`, `cd ${HOME}`, `cd $USERPROFILE`, `cd %USERPROFILE%` go where `cd ~` goes.
	const operandRaw = texts.slice(i).find((t) => t !== "");
	// A bare drive (`cd C:`) is the drive's root here, as it is for `rm -rf C:` (not the drive's current folder).
	const operand = operandRaw === undefined ? undefined : homeSpelled(/^[A-Za-z]:$/.test(operandRaw) ? `${operandRaw}/` : operandRaw);
	if (operand === undefined) return homedir();
	if (operand === "-") return prevDir;
	if (curDir === "" && !isRootedPath(operand)) return undefined;
	const resolved = resolveCandidatePath(operand, curDir);
	return resolved === "" ? undefined : resolved;
}

// ---------------------------------------------------------------------------
// Segment walking over the shared bash parser.
// ---------------------------------------------------------------------------

/** The commands of cmd.exe itself that remove, copy or move files, as the programs the bash judges know. */
const CMD_PROGRAMS: Record<string, string> = { rd: "rmdir", rmdir: "rmdir", del: "rm", erase: "rm", copy: "cp", move: "mv", ren: "mv", rename: "mv", xcopy: "cp" };

/**
 * The command line a `cmd` invocation runs (`cmd /c "..."`, `cmd.exe /d /s /c ...`, `/k`, `/r`): the words after the first
 * `/c`, `/k` or `/r` switch joined by spaces. The switch may also carry its text (`/c"echo x"` is the word `/cecho x`).
 */
export function cmdStringCodes(segment: BashSegment, commandWords: BashWord[]): string[] {
	if (commandWords.length === 0 || !/cmd(?:\.exe)?$/i.test(commandWords[0].text)) return [];
	const words = windowsWords(segment, commandWords);
	if (!/^cmd(?:\.exe)?$/i.test(baseName(words[0]))) return [];
	for (let i = 1; i < words.length; i++) {
		// Git Bash writes `cmd //c`: it turns a single `/c` into the path of drive C.
		const match = /^\/\/?[ckr]/i.exec(words[i]);
		if (match === null) continue;
		const rest = [words[i].slice(match[0].length), ...words.slice(i + 1)].filter((w) => w !== "");
		// The first word starts the command line; a later word with a space was quoted, and so was a program path. One with an operator is read as commands.
		const quoted = (w: string, i: number): boolean => rest.length > 1 && /\s/.test(w) && !/["&|<>]/.test(w) && (i > 0 || /^(?:[A-Za-z]:|\.{0,2})[\\/].*\.(?:exe|cmd|bat|com)$/i.test(w));
		const line = rest.map((w, n) => (quoted(w, n) ? `"${w}"` : w)).join(" ").trim();
		// A `'` is a plain character of cmd.exe (`echo it's done & del x`), but a bash it starts reads `bash -c 'rm x'` as quoted: read as
		// quotes when they come in pairs, and as nothing when they may hide an operator.
		const quotes = line.split("'").length - 1;
		const hides = quotes % 2 === 1 || (line.match(/'[^']*'/g) ?? []).some((pair) => /[&|<>]/.test(pair));
		const readings = [...(quotes === 0 || hides ? [cmdAsBash(line.replaceAll("'", ""))] : []), ...(quotes > 1 ? [cmdAsBash(line)] : [])];
		return [...new Set(readings)].filter((code) => code !== "");
	}
	return [];
}

/** The words of a command with the backslashes bash keeps inside double quotes, which the shared parser drops (see rawWordTexts). */
function windowsWords(segment: BashSegment, commandWords: BashWord[]): string[] {
	const texts = commandWords.map((w) => w.text);
	if (!segment.raw.includes("\\")) return texts;
	const raws = rawWordTexts(segmentHeadRaw(segment));
	const bare = texts.map((t) => t.replaceAll("\\", ""));
	for (let at = 0; at + bare.length <= raws.length; at++) if (bare.every((t, i) => t === raws[at + i].replaceAll("\\", ""))) return raws.slice(at, at + bare.length);
	return texts;
}

/** What may stand in front of a command in cmd.exe: `call`, `start` with a title and switches, `if [not] exist x`, `@`. */
const CMD_PREFIX_RE = /(^\s*|[&|()]\s*)(?:@\s*|call\s+|start\s+(?:"[^"]*"\s+)?(?:\/\S+\s+)*|if\s+(?:\/i\s+)?(?:not\s+)?(?:exist\s+(?:"[^"]*"|[^\s"]+)|errorlevel\s+\d+|defined\s+\S+|[^\s=]+==[^\s=]+|\S+\s+(?:equ|neq|lss|leq|gtr|geq)\s+\S+)\s*(?=[\s(]))/gi;

/** A cmd.exe command line as bash reads the same commands. */
function cmdAsBash(line: string): string {
	// A backslash only separates folders, `^` only quotes the next character, and `#` is a plain character.
	let text = line
		.replaceAll("^", "")
		.replaceAll("\\", "/")
		.split('"')
		.map((part, i) => (i % 2 === 0 ? part.replace(/(^|\s)#/g, "$1\\#") : part))
		.join('"')
		.replace(/%(?:userprofile|home|homedrive%%homepath)%/gi, "$HOME")
		.replace(/%localappdata%\/temp\b|%(?:temp|tmp)%/gi, "$TEMP")
		.replace(/>\s*nul(?=[\s&|)]|$)/gi, ">/dev/null")
		.replace(/\)\s*(?:else|do)\s+/gi, ") & ");
	for (let i = 0; i < 4; i++) text = text.replace(CMD_PREFIX_RE, "$1");
	text = text.replace(/((?:^|[&|()])\s*)(?:cd|chdir)\s+\/d\s+/gi, "$1cd ");
	// The switches of a copy (`copy /Y a b`, `xcopy a b /E /I`) are no files.
	text = text.replace(/(?:^|[&|()])\s*(?:x?copy|move)\s[^&|]*/gi, (one) => one.replace(/\s\/-?[a-z](?::[^\s"]*)?(?=[\s)]|$)/gi, ""));
	text = text.replace(/(^\s*|[&|()]\s*)(rd|rmdir|del|erase|copy|xcopy|move|ren|rename)(?=[\s/])(\/)?/gi, (_m, before: string, name: string, slash?: string) => `${before}${CMD_PROGRAMS[name.toLowerCase()]}${slash === undefined ? "" : " /"}`);
	// `a & b` runs one after the other in cmd.exe; in bash the first would run in the background.
	return text
		.split('"')
		.map((part, i) => (i % 2 === 0 ? part.replace(/(?<![&<>])&(?![&>])/g, ";") : part))
		.join('"');
}

/** One visited segment: effective command words plus the dir it runs in (cd tracked). */
export interface SegmentVisit {
	segment: BashSegment;
	words: BashWord[];
	commandWords: BashWord[];
	base: string;
	cwd: string;
	/** A pipe joins this segment to the one before it (its stdin is that segment's output). */
	pipeBefore: boolean;
	/** 0 for the command itself; more for a substitution or code the shell re-reads (`sh -c`). */
	depth: number;
	/** One object per walk: the segments of a command, shell code run by one of them, and a substitution inside one (which shares its parent's). */
	scope: object;
	/** How this walk came about when it is nested: a `$(...)` substitution or code the shell re-reads (`sh -c`). */
	via?: "substitution" | "code";
	/** The segment stands in code another program reads again (`sh -c`, `eval`, `cmd /c`, a pipe into a shell). */
	nested?: boolean;
}

const MAX_WALK_DEPTH = 4;

/** The branch of a `case` that is taken for the one that ran, while a line is read once for each (findBashWriteTarget). */
let caseBranchTaken: number | undefined;
/** Most branches that are read one by one. */
const MAX_CASE_BRANCHES = 64;
/** How many branches the `case`s of a command have at most, 0 when no `cd` stands behind the first. (Two searches: one pattern for both reads the rest of the text again at every `case`.) */
function caseBranchCount(command: string): number {
	const first = command.search(/\bcase\s/);
	if (first === -1 || !/\b(?:cd|chdir|pushd|popd)\b/.test(command.slice(first + 5))) return 0;
	return (command.match(/;;&?|;&|\bcase\s/g) ?? []).length;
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

const REINTERP_WALK_BASES = new Set(["find", "script", "su", "flock", "watch", "parallel", "trap", ...SHELLS]);

/**
 * Visits every segment of a command (substitutions and shell
 * re-interpretation recursed into), tracking `cd`/`pushd` so each visit
 * knows the directory its segment runs in. `unknownStart` starts the walk
 * in an unknown directory (`cwd: ""` in every visit until a cd to a rooted
 * path). Never throws.
 */
export function walkSegments(
	command: string,
	cwd: string,
	visit: (v: SegmentVisit) => void,
	depth = 0,
	unknownStart = false,
	scope: object = {},
	via?: "substitution" | "code",
	sharedParse = false,
	nested = false,
): void {
	try {
		if (typeof command !== "string" || command.trim() === "" || depth > MAX_WALK_DEPTH) return;
		const decoded = decodeAnsiCQuoting(command);
		// A heredoc body goes with the segment that opened it (agy #204): in `bash <<'EOF' && echo ok` it is what bash runs.
		const segments = sharedParse ? parseBashShared(decoded, { bodiesToOpener: true }) : parseBash(decoded, { bodiesToOpener: true });
		const folders = new ShellFolders(decoded, segments, unknownStart ? "" : path.resolve(cwd || process.cwd()), caseBranchTaken);
		for (let idx = 0; idx < segments.length; idx++) {
			const segment = segments[idx];
			folders.enter(idx);
			const curDir = folders.cur;
			try {
				const words = expandEnvSplitWords(nonBlankWords(segment.words));
				const scan = words.length > 0 ? scanCommandWords(words) : { index: 0, evalIndex: -1 };
				const cmdIdx = scan.index;
				const commandWords = cmdIdx === 0 ? words : cmdIdx < words.length ? words.slice(cmdIdx) : [];
				const base0 = commandWords.length > 0 ? baseName(commandWords[0].text) : "";
				const base = (commandWords.length > 0 ? deletingBase(commandWords[0].text) : undefined) ?? base0;
				const pipeBefore = idx > 0 && isPipeBefore(decoded, segments, idx);
				visit({ segment, words, commandWords, base, cwd: curDir, pipeBefore, depth, scope, via, nested });
				for (const sub of segment.substitutions) walkSegments(sub, curDir, visit, depth + 1, false, scope, "substitution", sharedParse, nested);
				const prevSeg = idx > 0 ? segments[idx - 1] : undefined;
				let codes: string[] = [];
				if (
					scan.evalIndex >= 0 ||
					cmdIdx > 0 ||
					REINTERP_WALK_BASES.has(base0) ||
					(pipeBefore && prevSeg !== undefined && prevSeg.raw.includes("<<") && segment.heredocs.length === 0)
				) {
					try {
						codes = reinterpCodes(segment, prevSeg, pipeBefore, decoded, { words, scan });
					} catch {
						judgmentThrowCount++;
						codes = [];
					}
				}
				for (const code of codes) walkSegments(code, curDir, visit, depth + 1, false, { parent: scope, fed: pipeBefore }, "code", sharedParse, true);
				// `cmd /c "cd /d x && echo y > z"`: cmd.exe runs the string, read here as one more command line (its `&`, `&&` and `>` read alike).
				for (const code of cmdStringCodes(segment, commandWords)) walkSegments(code, curDir, visit, depth + 1, false, {}, undefined, sharedParse, true);
				if (base === "cd" || base === "pushd" || base === "chdir") {
					const args = rawCdArgs(segment) ?? commandWords.slice(1).map((w) => w.text);
					// "" means the cd target could not be determined: later
					// segments run in an unknown directory.
					folders.move(idx, cdTargetDir(args, curDir, folders.prev) ?? "");
				} else if (base === "popd") {
					// The directory stack popd restores is not tracked.
					folders.move(idx, "");
				}
			} catch {
				// One bad segment must not stop the rest of the walk.
				judgmentThrowCount++;
			}
			folders.leave(idx);
		}
	} catch {
		// Fail open: callers treat "nothing found" as allow.
		judgmentThrowCount++;
	}
}

// ---------------------------------------------------------------------------
// gh pr merge --auto hard block (Requirement 2).
// ---------------------------------------------------------------------------

const GH_PR_MERGE_JQ_GUIDE =
	"gh pr checks <n> --watch --fail-fast; gh pr checks <n> --json bucket --jq 'length>0 and all(.[]; .bucket==\"pass\" or .bucket==\"skipping\")' | grep -qx true && gh pr merge <n> --squash";

export const GH_PR_MERGE_AUTO_GUIDE =
	"node <절대 경로>/scripts/pr-merge-ready.mjs <n> --repo <owner/name> && gh pr merge <n> --repo <owner/name> --squash\n" +
	`  ${GH_PR_MERGE_JQ_GUIDE}`;

function helperRun(helperPath: string): string {
	const norm = helperPath.replaceAll("\\", "/");
	return `node ${/^[A-Za-z0-9_./:-]+$/.test(norm) ? norm : `'${norm.replaceAll("'", "'\\''")}'`} `;
}

function helperMergeLine(helperPath: string, pr: string, repo: string): string {
	return `${helperRun(helperPath)}${pr} --repo ${repo} && gh pr merge ${pr} --repo ${repo} --squash`;
}

function formatGhPrMergeGuide(helperPath?: string): string {
	if (helperPath === undefined || helperPath === "") return GH_PR_MERGE_AUTO_GUIDE;
	return `${helperMergeLine(helperPath, "<n>", "<owner/name>")}\n  ${GH_PR_MERGE_JQ_GUIDE}`;
}

/** A line that starts with the documented helper run only reads the installed checkout there. The run is known by its literal text
 * at the very start, so nothing before it can change what `node` means and every shell reads the same words.
 * Every byte after it, and every byte of any other command, is inspected as before. */
export function liveScanMergeCommand(command: string, helperPath: string): string {
	const run = helperRun(helperPath);
	const args = command.startsWith(run) ? /^[1-9][0-9]* --repo [A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?= && |$)/.exec(command.slice(run.length)) : null;
	return args === null ? command : `true${command.slice(run.length + args[0].length)}`;
}

export function buildGhPrMergeAutoReason(): string {
	return (
		`[xiegent-guardrails] Blocked \`gh pr merge --auto\`: main has no branch protection rule, ` +
		`so \`--auto\` merges immediately before CI finishes. Wait for CI first, then verify every check bucket is pass or skipping, then merge:\n` +
		`  ${GH_PR_MERGE_AUTO_GUIDE}`
	);
}

function hasGhAndMergeFallback(command: unknown): boolean {
	if (typeof command !== "string") return false;
	const lower = command.toLowerCase();
	return lower.includes("gh") && lower.includes("merge");
}

/** For a command that could not be read (also: past MAX_AUTO_SCOPES or MAX_AUTO_BRACE_LISTS): refused when its words may be spelled in pieces (`g\h`, `m{erge,x}`). */
function hasGhAndMergeExceptionFallback(command: unknown): boolean {
	if (typeof command !== "string") return false;
	if (/['"\\$`\0{]/.test(command)) return true;
	return hasGhAndMergeFallback(command);
}

export function findGhPrMergeAutoBlock(
	command: string,
	scan: (command: string, inherited: AutoVars, depth: number) => boolean = autoScanCommand,
): { reason: string } | undefined {
	try {
		return scan(command, new Map(), 0) ? { reason: buildGhPrMergeAutoReason() } : undefined;
	} catch {
		return hasGhAndMergeExceptionFallback(command) ? { reason: buildGhPrMergeAutoReason() } : undefined;
	}
}

// ---------------------------------------------------------------------------
// gh pr merge without a check-bucket verification earlier in the command
// (issue #341: `gh pr checks` exits 0 when the checks were cancelled).
// ---------------------------------------------------------------------------

export interface BucketHelperOpts {
	helperPath: string;
	platform?: NodeJS.Platform;
}

const BUCKET_JQ_EXPRESSION = `length>0andall(.[];.bucket=="pass"or.bucket=="skipping")`;
const BUCKET_CHECKS_LONG_VALUES = new Set(["--repo", "--json", "--jq", "--template", "--interval"]);
const BUCKET_CHECKS_SHORT_VALUES = "Rqti";
const BUCKET_MERGE_LONG_VALUES = new Set(["--repo", "--hostname", "--body", "--body-file", "--subject", "--author-email", "--match-head-commit"]);
const BUCKET_MERGE_SHORT_VALUES = "RbFtA";
const BUCKET_CHAIN_START_OPS = new Set(["", ";", "\n", "&&"]);
const BUCKET_CONTROL_RE = /[\x00-\x1f\x7f]/;
const BUCKET_UNICODE_SPACE_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/;
const BUCKET_UNQUOTED_META_RE = /[{}*?[]/;
const BUCKET_PR_RE = /^(?:[1-9][0-9]*|https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/[1-9][0-9]*)$/;
const BUCKET_REPO_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){1,2}$/;
const BUCKET_WIN32_ABS_RE = /^[A-Za-z]:\/[^\x00-\x1f\x7f\\]+$/;
const BUCKET_POSIX_ABS_RE = /^\/[^\x00-\x1f\x7f\\]+$/;

interface BucketTarget { pr: string | undefined; repo: string | undefined }
interface BucketChain { kind: "checks" | "helper"; target: BucketTarget }
interface BucketArg { name: string; value: string | undefined }

function bucketGhArgs(args: AutoToken[], longValues: Set<string>, shortValues: string): { pos: Array<{ token: AutoToken; index: number }>; preEnd: number; opts: BucketArg[] } {
	const pos: Array<{ token: AutoToken; index: number }> = [];
	const opts: BucketArg[] = [];
	const consumed = new Set<number>();
	let preEnd = args.length;
	for (let i = 0; i < args.length; i++) {
		if (consumed.has(i)) continue;
		const token = args[i];
		const t = token.text;
		if (t === "--") { preEnd = i; break; }
		if (t.startsWith("--") && t.length > 2) {
			const eq = t.indexOf("=");
			const name = (eq === -1 ? t : t.slice(0, eq)).toLowerCase();
			if (!longValues.has(name)) continue;
			opts.push({ name, value: eq === -1 ? args[i + 1]?.text : t.slice(eq + 1) });
			if (eq === -1 && i + 1 < args.length) consumed.add(i + 1);
			continue;
		}
		if (t.startsWith("-") && t !== "-") {
			const rawCluster = t.slice(1);
			const cluster = rawCluster.split("=")[0] ?? "";
			for (let j = 0; j < cluster.length; j++) {
				if (!shortValues.includes(cluster[j])) continue;
				const eq = t.indexOf("=");
				const value = j < cluster.length - 1 ? rawCluster.slice(j + 1) : (eq === -1 ? args[i + 1]?.text : t.slice(eq + 1));
				opts.push({ name: `-${cluster[j]}`, value });
				if (j === cluster.length - 1 && eq === -1 && i + 1 < args.length) consumed.add(i + 1);
				break;
			}
			continue;
		}
		pos.push({ token, index: i });
	}
	return { pos, preEnd, opts };
}

/** The merge this segment runs, or undefined when it is not a merge at all. */
function bucketMergeTarget(tokens: AutoToken[]): BucketTarget | undefined {
	if (tokens.length === 0) return undefined;
	const bin = autoNormalizeBin(tokens[0]);
	if (!autoTokenCouldMatch(bin, "gh")) return undefined;
	if (bin.hasDynamic && !bin.hasSplittable && bin.litParts.length === 1 && bin.litParts[0].toLowerCase() !== "gh") return undefined;
	if (bin.pureDynamic || (bin.hasDynamic && !(autoDynamicCanBe(bin, "gh") || autoDynamicCanBe(bin, "gh.exe") || autoDynamicCanBe(bin, "gh.cmd") || autoDynamicCanBe(bin, "gh.bat")))) { const hint = tokens.slice(1).some((t) => autoTokenCouldMatch(t, "pr", false) || autoTokenCouldMatch(t, "merge", false)); if (!hint) return undefined; }
	const args = tokens.slice(1);
	const { pos, preEnd, opts } = bucketGhArgs(args, BUCKET_MERGE_LONG_VALUES, BUCKET_MERGE_SHORT_VALUES);
	const condA = pos.length >= 2 && autoTokenCouldMatch(pos[0].token, "pr") && autoTokenCouldMatch(pos[1].token, "merge") && pos[0].index < preEnd && pos[1].index < preEnd;
	const condB = pos.length >= 1 && pos[0].token.startsWithDynamic && pos[0].token.hasSplittable;
	if (!condA && !condB) return undefined;
	for (let i = 0; i < preEnd; i++) if (args[i].text.toLowerCase() === "--disable-auto") return undefined;
	const repo = opts.find((o) => o.name === "--repo" || o.name === "-R")?.value;
	return { pr: condA ? (pos[2]?.token.text ?? args[preEnd + 1]?.text) : undefined, repo };
}

/** The PR a `gh pr checks --json bucket --jq <canonical>` segment inspects, or undefined. */
function bucketChecksTarget(tokens: AutoToken[]): BucketTarget | undefined {
	if (tokens.length < 3) return undefined;
	const bin = autoNormalizeBin(tokens[0]);
	if (bin.text !== "gh" || bin.hasDynamic || bin.hasUnquotedGlob) return undefined;
	const { pos, opts } = bucketGhArgs(tokens.slice(1), BUCKET_CHECKS_LONG_VALUES, BUCKET_CHECKS_SHORT_VALUES);
	if (pos.length < 2) return undefined;
	for (const slot of [pos[0].token, pos[1].token]) if (slot.hasDynamic || slot.hasUnquotedGlob || slot.text.toLowerCase() !== (slot === pos[0].token ? "pr" : "checks")) return undefined;
	const json = opts.filter((o) => o.name === "--json");
	if (json.length !== 1 || json[0].value === undefined) return undefined;
	if (!json[0].value.split(",").map((f) => f.trim()).includes("bucket")) return undefined;
	const jq = opts.filter((o) => o.name === "--jq" || o.name === "-q");
	if (jq.length !== 1 || jq[0].value === undefined) return undefined;
	if (jq[0].value.replace(/\s+/g, "") !== BUCKET_JQ_EXPRESSION) return undefined;
	const repo = opts.find((o) => o.name === "--repo" || o.name === "-R")?.value;
	return { pr: pos[2]?.token.text, repo };
}

/** True for `grep` whose flag set is exactly {q, x} (quiet + line-regexp) and the single literal pattern `true`. */
function bucketIsGrepTrue(tokens: AutoToken[]): boolean {
	if (tokens.length < 2) return false;
	const bin = autoNormalizeBin(tokens[0]);
	if (bin.text !== "grep" || bin.hasDynamic || bin.hasUnquotedGlob) return false;
	let pattern: AutoToken | undefined;
	let afterEnd = false;
	const flags = new Set<string>();
	for (const token of tokens.slice(1)) {
		const t = token.text;
		if (!afterEnd && (token.hasDynamic || token.hasUnquotedGlob) && t.startsWith("-")) return false;
		if (!afterEnd && t === "--") { afterEnd = true; continue; }
		if (!afterEnd && t.startsWith("--")) {
			if (t === "--quiet") flags.add("q");
			else if (t === "--line-regexp") flags.add("x");
			else return false;
			continue;
		}
		if (!afterEnd && t.startsWith("-") && t.length > 1) {
			if (!/^[qx]+$/.test(t.slice(1))) return false;
			for (const c of t.slice(1)) flags.add(c);
			continue;
		}
		if (pattern !== undefined) return false;
		pattern = token;
	}
	if (flags.size !== 2 || !flags.has("q") || !flags.has("x")) return false;
	return pattern !== undefined && pattern.text === "true" && !pattern.hasDynamic && !pattern.hasUnquotedGlob;
}

function bucketSameTarget(a: BucketTarget, b: BucketTarget): boolean {
	return a.pr === b.pr && a.repo === b.repo;
}

function isPureRawSegment(seg: AutoSegment): boolean {
	for (const raw of seg.tokens) {
		for (const part of raw.parts) {
			if (part.type !== "lit") return false;
			if (BUCKET_CONTROL_RE.test(part.text)) return false;
			if (!part.quoted && BUCKET_UNQUOTED_META_RE.test(part.text)) return false;
		}
	}
	return true;
}

function compareHelperPath(rawText: string, helperPath: string, platform: NodeJS.Platform): boolean {
	const norm = (s: string): string => s.replaceAll("\\", "/");
	return platform === "win32"
		? norm(rawText).toLowerCase() === norm(helperPath).toLowerCase()
		: norm(rawText) === norm(helperPath);
}

function isExactAbsoluteHelperPath(rawText: string, helperPath: string, platform: NodeJS.Platform): boolean {
	if (
		rawText === "" ||
		rawText.startsWith("-") ||
		rawText.startsWith("@") ||
		rawText.startsWith("~") ||
		rawText.startsWith("file:") ||
		rawText.includes("\\") ||
		BUCKET_CONTROL_RE.test(rawText) ||
		BUCKET_UNICODE_SPACE_RE.test(rawText)
	) {
		return false;
	}
	if (platform === "win32") {
		if (!BUCKET_WIN32_ABS_RE.test(rawText)) return false;
		const parts = rawText.slice(3).split("/");
		if (parts.length === 0 || parts.some((p) => p === "" || p === "." || p === "..")) return false;
	} else {
		if (!BUCKET_POSIX_ABS_RE.test(rawText)) return false;
		const parts = rawText.slice(1).split("/");
		if (parts.length === 0 || parts.some((p) => p === "" || p === "." || p === "..")) return false;
	}
	return compareHelperPath(rawText, helperPath, platform);
}

function parseStrictPrAndRepo(args: AutoToken[]): BucketTarget | undefined {
	let pr: string | undefined;
	let repo: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const t = args[i].text;
		if (t === "" || BUCKET_CONTROL_RE.test(t)) return undefined;
		if (t === "--repo" || t === "-R") {
			if (repo !== undefined) return undefined;
			const next = args[++i]?.text;
			if (next === undefined || BUCKET_CONTROL_RE.test(next) || !BUCKET_REPO_RE.test(next)) return undefined;
			repo = next;
			continue;
		}
		if (t.startsWith("--repo=")) {
			if (repo !== undefined) return undefined;
			const val = t.slice("--repo=".length);
			if (BUCKET_CONTROL_RE.test(val) || !BUCKET_REPO_RE.test(val)) return undefined;
			repo = val;
			continue;
		}
		if (t.startsWith("-")) return undefined;
		if (pr !== undefined || !BUCKET_PR_RE.test(t)) return undefined;
		pr = t;
	}
	if (pr === undefined || repo === undefined) return undefined;
	return { pr, repo };
}

function bucketHelperTarget(
	seg: AutoSegment,
	variant: AutoToken[],
	peeledTokens: AutoToken[],
	opts: BucketHelperOpts | undefined,
): BucketTarget | undefined {
	if (opts === undefined || !isPureRawSegment(seg)) return undefined;
	if (seg.pipeBefore || !BUCKET_CHAIN_START_OPS.has(seg.opBefore) || seg.opAfter !== "&&") return undefined;
	if (seg.extras.length > 0 || seg.hereStrings.length > 0 || seg.heredocs.length > 0) return undefined;
	if (peeledTokens.length !== variant.length || peeledTokens.length < 3) return undefined;
	const binRaw = peeledTokens[0].text;
	if (binRaw.includes("/") || binRaw.includes("\\")) return undefined;
	const binLower = binRaw.toLowerCase();
	if (binLower !== "node" && binLower !== "node.exe") return undefined;
	const platform = opts.platform ?? process.platform;
	if (!isExactAbsoluteHelperPath(peeledTokens[1].text, opts.helperPath, platform)) return undefined;
	return parseStrictPrAndRepo(peeledTokens.slice(2));
}

function bucketStrictMergeTarget(
	seg: AutoSegment,
	variant: AutoToken[],
	peeledTokens: AutoToken[],
): BucketTarget | undefined {
	if (!isPureRawSegment(seg)) return undefined;
	if (peeledTokens.length !== variant.length || peeledTokens.length < 4) return undefined;
	const binRaw = peeledTokens[0].text;
	if (binRaw.includes("/") || binRaw.includes("\\")) return undefined;
	const binLower = binRaw.toLowerCase();
	if (binLower !== "gh" && binLower !== "gh.exe") return undefined;
	const args = peeledTokens.slice(1);
	if (args.some((t) => t.text === "--")) return undefined;
	const pos: string[] = [];
	const repos: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const t = args[i].text;
		if (t === "" || BUCKET_CONTROL_RE.test(t)) return undefined;
		if (t === "--repo" || t === "-R") {
			const next = args[++i]?.text;
			if (next === undefined || BUCKET_CONTROL_RE.test(next) || !BUCKET_REPO_RE.test(next)) return undefined;
			repos.push(next);
			continue;
		}
		if (t.startsWith("--repo=")) {
			const val = t.slice("--repo=".length);
			if (BUCKET_CONTROL_RE.test(val) || !BUCKET_REPO_RE.test(val)) return undefined;
			repos.push(val);
			continue;
		}
		if (t.toLowerCase().startsWith("--repo") || (t.startsWith("-R") && t !== "-R")) return undefined;
		if (t.startsWith("--") && t.length > 2) {
			const eq = t.indexOf("=");
			const name = (eq === -1 ? t : t.slice(0, eq)).toLowerCase();
			if (BUCKET_MERGE_LONG_VALUES.has(name) && eq === -1) {
				if (i + 1 >= args.length) return undefined;
				i++;
			}
			continue;
		}
		if (t.startsWith("-") && t !== "-") {
			const rawCluster = t.slice(1);
			if (rawCluster.includes("R")) return undefined;
			const cluster = rawCluster.split("=")[0] ?? "";
			for (let j = 0; j < cluster.length; j++) {
				if (!BUCKET_MERGE_SHORT_VALUES.includes(cluster[j])) continue;
				if (j === cluster.length - 1 && !rawCluster.includes("=")) {
					if (i + 1 >= args.length) return undefined;
					i++;
				}
				break;
			}
			continue;
		}
		pos.push(t);
	}
	if (pos.length !== 3 || pos[0].toLowerCase() !== "pr" || pos[1].toLowerCase() !== "merge") return undefined;
	if (!BUCKET_PR_RE.test(pos[2]) || repos.length !== 1 || !BUCKET_REPO_RE.test(repos[0])) return undefined;
	return { pr: pos[2], repo: repos[0] };
}

function bucketScanCommand(command: string, inherited: AutoVars, depth: number, helperOpts?: BucketHelperOpts): boolean {
	if (typeof command !== "string") return false;
	if (depth > 8) return hasGhAndMergeFallback(command);
	const prepared = decodeAnsiCQuoting(autoJoinLineContinuations(command.replace(/\0/g, "")));
	let vars = new Map(inherited);
	const scopeStack: AutoVars[] = [];
	const chainStack: Array<BucketChain | undefined> = [];
	let chain: BucketChain | undefined;
	let activeScopePath = [0];
	let lastScopeKey = "0";
	let prevChecks: BucketTarget | undefined;
	let prev: AutoPrev | undefined; let controlDepth = 0;
	const scanNested = (code: string, v: AutoVars, d: number): boolean => bucketScanCommand(code, v, d);
	let segIndex = 0;
	for (const seg of autoLex(prepared)) {
		// A helper chain starts only at the very first top-level segment: an earlier segment can
		// shadow `node` (function, alias, hash -p) so the helper never runs (security review, 2026-12-09).
		const firstTopSegment = segIndex++ === 0 && seg.scopePath.length === 1;
		let common = 0;
		while (common < activeScopePath.length && common < seg.scopePath.length && activeScopePath[common] === seg.scopePath[common]) common++;
		while (activeScopePath.length > common) { vars = scopeStack.pop() ?? vars; chain = chainStack.pop(); activeScopePath.pop(); }
		while (activeScopePath.length < seg.scopePath.length) { scopeStack.push(vars); vars = new Map(vars); chainStack.push(chain); chain = undefined; activeScopePath.push(seg.scopePath[activeScopePath.length]); }
		const scopeKey = seg.scopePath.join(".");
		if (scopeKey !== lastScopeKey) { prevChecks = undefined; lastScopeKey = scopeKey; }
		// Only `&&` carries a completed check chain forward to the merge.
		if (chain !== undefined && seg.opBefore !== "&&") chain = undefined;
		const canStartChain = !seg.pipeBefore && BUCKET_CHAIN_START_OPS.has(seg.opBefore);
		const nested: string[] = [];
		for (const raw of [...seg.tokens, ...seg.extras, ...seg.hereStrings]) for (const part of raw.parts) if (part.type === "exp") nested.push(...part.nested);
		for (const heredoc of seg.heredocs) if (!heredoc.quoted) nested.push(...autoExtractNested(heredoc.body));
		for (const code of nested) if (scanNested(code, vars, depth + 1)) return true;
		const variants = autoExpandSegment(seg, vars);
		let segChecks: BucketTarget | undefined;
		let segHelper: BucketTarget | undefined;
		// A segment is a checks or grep step only when EVERY expansion variant is one (a conditional
		// assignment such as `false || F=-qxv` must not pass on its other value), and never when a bare
		// `!` negates the pipeline (it flips the grep's exit status).
		let checksAll = variants.length > 0;
		let grepAll = variants.length > 0;
		let helperAll = depth === 0 && firstTopSegment && helperOpts !== undefined && variants.length === 1;
		for (const variant of variants) {
			const peeled = autoPeelSimple(variant, seg, prev, vars, depth, scanNested);
			if ("blocked" in peeled) { if (peeled.blocked) return true; checksAll = false; grepAll = false; helperAll = false; continue; }
			const merge = bucketMergeTarget(peeled.tokens);
			if (merge !== undefined) {
				if (chain === undefined) return true;
				if (chain.kind === "helper") {
					const strict = bucketStrictMergeTarget(seg, variant, peeled.tokens);
					if (strict === undefined || !bucketSameTarget(chain.target, strict)) return true;
				} else if (!bucketSameTarget(chain.target, merge)) {
					return true;
				}
				checksAll = false; grepAll = false; helperAll = false; continue;
			}
			const negated = variant.some((t) => t.text === "!");
			const checks = negated ? undefined : bucketChecksTarget(peeled.tokens);
			// Only permitted chain-start separators (`""`, `;`, `\n`, `&&`) without pipe-before can open a check chain.
			if (checks !== undefined && canStartChain && (segChecks === undefined || bucketSameTarget(segChecks, checks))) segChecks = checks;
			else checksAll = false;
			if (negated || !bucketIsGrepTrue(peeled.tokens)) grepAll = false;
			const helper = helperAll ? bucketHelperTarget(seg, variant, peeled.tokens, helperOpts) : undefined;
			if (helper !== undefined) segHelper = helper;
			else helperAll = false;
		}
		if (!checksAll) segChecks = undefined;
		if (!helperAll) segHelper = undefined;
		const segGrep = grepAll;
		if (segHelper !== undefined) {
			chain = { kind: "helper", target: segHelper };
			prevChecks = undefined;
		} else if (segGrep && seg.pipeBefore && prevChecks !== undefined) {
			chain = { kind: "checks", target: prevChecks };
		} else if (chain?.kind === "helper") {
			// A helper check chain must be consumed immediately by the very next segment.
			chain = undefined;
		}
		prevChecks = segHelper === undefined && segChecks !== undefined && seg.opAfter === "|" ? segChecks : undefined;
		const firstKw = variants[0]?.[0]?.text ?? ""; let conditional = seg.pipeBefore || seg.opAfter === "|" || seg.opAfter === "|&" || seg.opAfter === "&" || !(seg.opBefore === "" || seg.opBefore === ";" || seg.opBefore === "\n") || controlDepth > 0; if (new Set(["if", "while", "until", "for", "case", "select"]).has(firstKw)) { conditional = true; controlDepth++; } else if (new Set(["fi", "done", "esac"]).has(firstKw)) { conditional = true; controlDepth = Math.max(0, controlDepth - 1); } else if (new Set(["then", "elif", "else", "do", "!"]).has(firstKw)) conditional = true; variants.forEach((variant, idx) => autoUpdateVars(variant, vars, conditional || idx > 0));
		prev = { tokens: variants[0] ?? [], segment: seg };
	}
	return false;
}

export function buildGhPrMergeBucketReason(helperPath?: string): string {
	return (
		`[xiegent-guardrails] Blocked \`gh pr merge\` without a check-bucket verification earlier in the same command: ` +
		`\`gh pr checks\` exits 0 when checks were cancelled (bucket \`cancel\`), so a cancelled-CI PR can merge. ` +
		`Verify required checks with the helper (or every bucket is pass or skipping) and chain the merge with \`&&\`:\n` +
		`  ${formatGhPrMergeGuide(helperPath)}`
	);
}

export function findGhPrMergeBucketBlock(
	command: string,
	helperOpts?: BucketHelperOpts,
	scan: (command: string, inherited: AutoVars, depth: number, helperOpts?: BucketHelperOpts) => boolean = bucketScanCommand,
): { reason: string } | undefined {
	try {
		return scan(command, new Map(), 0, helperOpts) ? { reason: buildGhPrMergeBucketReason(helperOpts?.helperPath) } : undefined;
	} catch {
		return hasGhAndMergeExceptionFallback(command) ? { reason: buildGhPrMergeBucketReason(helperOpts?.helperPath) } : undefined;
	}
}

type AutoExpKind = "var" | "brace" | "cmd" | "backtick" | "proc" | "arith";
interface AutoPartLit { type: "lit"; text: string; quoted: boolean }
interface AutoPartExp { type: "exp"; raw: string; quoted: boolean; kind: AutoExpKind; varName?: string; nested: string[] }
type AutoPart = AutoPartLit | AutoPartExp;
interface AutoRawToken { parts: AutoPart[] }
interface AutoHeredoc { body: string; quoted: boolean }
interface AutoSegment { tokens: AutoRawToken[]; extras: AutoRawToken[]; hereStrings: AutoRawToken[]; heredocs: AutoHeredoc[]; pipeBefore: boolean; scopePath: number[]; opBefore: string; opAfter: string }
type AutoVars = Map<string, Set<string> | "dynamic">;
interface AutoToken {
	text: string;
	hasUnquotedGlob: boolean;
	firstCharGlob: boolean;
	hasDynamic: boolean;
	startsWithDynamic: boolean;
	hasSplittable: boolean;
	pureDynamic: boolean;
	/** The literal text between the expansions of the word (`$d,` is ["", ","], `g$h` is ["g", ""], a word with no expansion is one run). */
	litParts: string[];
	pureSimpleVar: boolean;
	startsUnquotedLit: boolean;
	nested: string[];
}
const AUTO_LITERAL_RE = /^(?:--au(?:t(?:o)?)?|--enable-auto-merge|-auto)(?:=.*)?$/i;
const AUTO_GLOB_CHARS = "*?[";

function autoFindParen(s: string, open: number): number {
	let depth = 0;
	let quote: string | null = null;
	let escaped = false;
	for (let i = open; i < s.length; i++) {
		const c = s[i];
		if (escaped) { escaped = false; continue; }
		if (quote === "'") { if (c === "'") quote = null; continue; }
		if (quote === "$'" || quote === '"' || quote === "`") {
			if (c === "\\") escaped = true;
			else if (c === (quote === "$'" ? "'" : quote)) quote = null;
			continue;
		}
		if (c === "\\") { escaped = true; continue; }
		if (c === "$" && s[i + 1] === "'") { quote = "$'"; i++; continue; }
		if (c === "'" || c === '"' || c === "`") { quote = c; continue; }
		if (c === "(") depth++;
		else if (c === ")") { depth--; if (depth === 0) return i + 1; }
	}
	return s.length;
}

function autoFindBrace(s: string, open: number): number {
	let depth = 0;
	let paren = 0;
	let quote: string | null = null;
	let escaped = false;
	for (let i = open; i < s.length; i++) {
		const c = s[i];
		if (escaped) { escaped = false; continue; }
		if (quote === "'") { if (c === "'") quote = null; continue; }
		if (quote === "$'" || quote === '"' || quote === "`") {
			if (c === "\\") escaped = true;
			else if (c === (quote === "$'" ? "'" : quote)) quote = null;
			continue;
		}
		if (c === "\\") { escaped = true; continue; }
		if (c === "$" && s[i + 1] === "'") { quote = "$'"; i++; continue; }
		if (c === "'" || c === '"' || c === "`") { quote = c; continue; }
		if (c === "(") paren++;
		else if (c === ")") paren = Math.max(0, paren - 1);
		else if (paren === 0 && c === "{") depth++;
		else if (paren === 0 && c === "}") { depth--; if (depth === 0) return i + 1; }
	}
	return s.length;
}

function autoExtractNested(text: string): string[] {
	const out: string[] = [];
	let quote: string | null = null;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (escaped) { escaped = false; continue; }
		if (quote === "'") { if (c === "'") quote = null; continue; }
		if (c === "\\") { escaped = true; continue; }
		if (quote === '"') { if (c === '"') quote = null; }
		else if (c === "'" || c === '"') { quote = c; continue; }
		if (c === "$" && text[i + 1] === "(") {
			if (text[i + 2] === "(") { i += 2; continue; }
			const end = autoFindParen(text, i + 1);
			out.push(text.slice(i + 2, text[end - 1] === ")" ? end - 1 : end));
			i = end - 1;
			continue;
		}
		if (c === "`") {
			let j = i + 1;
			let inner = "";
			for (; j < text.length; j++) {
				if (text[j] === "\\" && j + 1 < text.length && "`$\\".includes(text[j + 1])) { inner += text[j + 1]; j++; continue; }
				if (text[j] === "`") break;
				inner += text[j];
			}
			out.push(inner);
			i = j;
		}
	}
	return out;
}

function autoDecodeAnsiAt(s: string, i: number): { text: string; end: number } {
	const n = s[i + 1] ?? "";
	const simple: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
	if (n === "x") { const hex = /^[0-9a-fA-F]{1,2}/.exec(s.slice(i + 2))?.[0] ?? ""; return hex ? { text: String.fromCharCode(parseInt(hex, 16)), end: i + 2 + hex.length } : { text: "x", end: i + 2 }; }
	if (n === "u" || n === "U") { const len = n === "u" ? 4 : 8; const hex = s.slice(i + 2, i + 2 + len); return /^[0-9a-fA-F]+$/.test(hex) ? { text: String.fromCodePoint(parseInt(hex, 16)), end: i + 2 + hex.length } : { text: n, end: i + 2 }; }
	if (/[0-7]/.test(n)) { const oct = /^[0-7]{1,3}/.exec(s.slice(i + 1))?.[0] ?? n; return { text: String.fromCharCode(parseInt(oct, 8)), end: i + 1 + oct.length }; }
	if (n === "c" && s[i + 2] !== undefined) return { text: String.fromCharCode(s.charCodeAt(i + 2) & 31), end: i + 3 };
	return { text: simple[n] ?? n, end: i + 2 };
}

function autoJoinLineContinuations(s: string): string {
	let out = "";
	let state: "normal" | "sq" | "ansi" | "dq" | "bt" = "normal";
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (state === "sq") { out += c; if (c === "'") state = "normal"; continue; }
		if (state === "ansi") { out += c; if (c === "\\" && i + 1 < s.length) { out += s[i + 1]; i++; } else if (c === "'") state = "normal"; continue; }
		if (c === "\\") {
			if (s[i + 1] === "\n") { i++; continue; }
			if (s[i + 1] === "\r" && s[i + 2] === "\n") { i += 2; continue; }
			out += c;
			if (i + 1 < s.length) { out += s[i + 1]; i++; }
			continue;
		}
		if (state === "dq") { out += c; if (c === '"') state = "normal"; continue; }
		if (state === "bt") { out += c; if (c === "`") state = "normal"; continue; }
		out += c;
		if (c === "$" && s[i + 1] === "'") { out += s[i + 1]; i++; state = "ansi"; }
		else if (c === "'") state = "sq";
		else if (c === '"') state = "dq";
		else if (c === "`") state = "bt";
	}
	return out;
}

interface AutoBuilder { parts: AutoPart[]; has: boolean }
function autoNewBuilder(): AutoBuilder { return { parts: [], has: false }; }
function autoAddLit(b: AutoBuilder, text: string, quoted: boolean): void {
	b.has = true;
	const last = b.parts[b.parts.length - 1];
	if (last !== undefined && last.type === "lit" && last.quoted === quoted) last.text += text;
	else b.parts.push({ type: "lit", text, quoted });
}
function autoAddExp(b: AutoBuilder, part: AutoPartExp): void { b.has = true; b.parts.push(part); }

/** Most brackets open at once outside quotes: every segment notes all of them, so 10,000 took 2 GB of memory. */
const MAX_AUTO_SCOPES = 500;

function autoLex(source: string): AutoSegment[] {
	const s = source;
	const segments: AutoSegment[] = [];
	let nextPipeBefore = false;
	let nextScopeId = 1;
	let scopePath = [0];
	let nextOpBefore = "";
	let seg: AutoSegment = { tokens: [], extras: [], hereStrings: [], heredocs: [], pipeBefore: false, scopePath: [0], opBefore: "", opAfter: "" };
	let cur = autoNewBuilder();
	let pending: Array<{ delim: string; stripTabs: boolean; quoted: boolean }> = [];
	const newSeg = (): AutoSegment => ({ tokens: [], extras: [], hereStrings: [], heredocs: [], pipeBefore: nextPipeBefore, scopePath: [...scopePath], opBefore: nextOpBefore, opAfter: "" });
	const flushToken = (): void => { if (cur.has) seg.tokens.push({ parts: cur.parts }); cur = autoNewBuilder(); };
	const flushSegment = (sep = ""): void => { flushToken(); seg.opAfter = sep; const pushed = seg.tokens.length > 0 || seg.extras.length > 0 || seg.hereStrings.length > 0 || seg.heredocs.length > 0; if (pushed) segments.push(seg); if (sep === "(") { if (scopePath.length > MAX_AUTO_SCOPES) throw new RangeError("too many open brackets to read"); scopePath = [...scopePath, nextScopeId++]; } else if (sep === ")") scopePath = scopePath.length > 1 ? scopePath.slice(0, -1) : [0]; const keepPending = !pushed && ["&&", "||", "|", "|&", "&", "("].includes(seg.opBefore); nextPipeBefore = keepPending ? seg.pipeBefore : sep === "|" || sep === "|&"; nextOpBefore = keepPending ? seg.opBefore : sep; seg = newSeg(); };

	function parseSingle(i: number, b: AutoBuilder): number { const end = s.indexOf("'", i + 1); autoAddLit(b, end === -1 ? s.slice(i + 1) : s.slice(i + 1, end), true); return end === -1 ? s.length : end + 1; }
	function parseAnsi(i: number, b: AutoBuilder): number { let j = i + 2; let text = ""; for (; j < s.length;) { const c = s[j]; if (c === "'") { j++; break; } if (c === "\\" && j + 1 < s.length) { const decoded = autoDecodeAnsiAt(s, j); text += decoded.text; j = decoded.end; continue; } text += c; j++; } autoAddLit(b, text, true); return j; }
	function parseBacktick(i: number, quoted: boolean, b: AutoBuilder): number { let j = i + 1; let inner = ""; for (; j < s.length; j++) { const c = s[j]; if (c === "\\" && j + 1 < s.length && "`$\\".includes(s[j + 1])) { inner += s[j + 1]; j++; continue; } if (c === "`") { j++; break; } inner += c; } autoAddExp(b, { type: "exp", raw: s.slice(i, j), quoted, kind: "backtick", nested: [inner] }); return j; }
	function parseProcess(i: number, b: AutoBuilder): number { const end = autoFindParen(s, i + 1); const inner = s.slice(i + 2, s[end - 1] === ")" ? end - 1 : end); autoAddExp(b, { type: "exp", raw: s.slice(i, end), quoted: false, kind: "proc", nested: [inner] }); return end; }
	function parseDollar(i: number, quoted: boolean, b: AutoBuilder, inDouble = false): number {
		const n = s[i + 1] ?? "";
		if (n === "'" && !inDouble) return parseAnsi(i, b);
		if (n === '"' && !inDouble) return parseDouble(i + 1, b);
		if (n === "(") { const end = autoFindParen(s, i + 1); const inner = s.slice(i + 2, s[end - 1] === ")" ? end - 1 : end); const arith = s[i + 2] === "("; autoAddExp(b, { type: "exp", raw: s.slice(i, end), quoted, kind: arith ? "arith" : "cmd", nested: arith ? autoExtractNested(inner) : [inner] }); return end; }
		if (n === "{") { const end = autoFindBrace(s, i + 1); const inner = s.slice(i + 2, s[end - 1] === "}" ? end - 1 : end); const varName = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])/.exec(inner)?.[0]; autoAddExp(b, { type: "exp", raw: s.slice(i, end), quoted, kind: "brace", varName, nested: autoExtractNested(inner) }); return end; }
		if (/[A-Za-z_]/.test(n)) { let j = i + 1; while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j++; autoAddExp(b, { type: "exp", raw: s.slice(i, j), quoted, kind: "var", varName: s.slice(i + 1, j), nested: [] }); return j; }
		if (/[0-9@*#?$!-]/.test(n)) { autoAddExp(b, { type: "exp", raw: s.slice(i, i + 2), quoted, kind: "var", varName: n, nested: [] }); return i + 2; }
		autoAddLit(b, "$", quoted); return i + 1;
	}
	function parseDouble(i: number, b: AutoBuilder): number {
		autoAddLit(b, "", true);
		let j = i + 1;
		for (; j < s.length;) { const c = s[j]; if (c === '"') return j + 1; if (c === "\\" && j + 1 < s.length) { const n = s[j + 1]; if (n === "\n") { j += 2; continue; } autoAddLit(b, "$`\"\\".includes(n) ? n : `\\${n}`, true); j += 2; continue; } if (c === "$") { j = parseDollar(j, true, b, true); continue; } if (c === "`") { j = parseBacktick(j, true, b); continue; } autoAddLit(b, c, true); j++; }
		return j;
	}
	function parseFragment(i: number, b: AutoBuilder): number | undefined {
		const c = s[i];
		if ((c === "<" || c === ">") && s[i + 1] === "(") return parseProcess(i, b);
		if (c === "'") return parseSingle(i, b);
		if (c === '"') return parseDouble(i, b);
		if (c === "$") return parseDollar(i, false, b);
		if (c === "`") return parseBacktick(i, false, b);
		if (c === "\\" && i + 1 < s.length) { if (s[i + 1] !== "\n") autoAddLit(b, s[i + 1], true); else b.has = true; return i + 2; }
		return undefined;
	}
	function parseWordAt(i: number): { token: AutoRawToken; end: number } | undefined {
		const b = autoNewBuilder(); let j = i;
		for (; j < s.length;) { const c = s[j]; if ((c === "<" || c === ">") && s[j + 1] === "(") { j = parseProcess(j, b); continue; } if (" \t\r\n;|&<>()".includes(c)) break; const f = parseFragment(j, b); if (f !== undefined) { j = f; continue; } autoAddLit(b, c, false); j++; }
		return b.has ? { token: { parts: b.parts }, end: j } : undefined;
	}
	function finishForRedirect(): void { if (!cur.has) return; const text = cur.parts.every((p) => p.type === "lit") ? cur.parts.map((p) => p.type === "lit" ? p.text : "").join("") : ""; const fd = /^[0-9]+$/.test(text) && cur.parts.every((p) => p.type === "lit" && !p.quoted); if (fd) cur = autoNewBuilder(); else flushToken(); }
	function parseRedirect(i: number): number {
		finishForRedirect();
		const op = /^(?:<<<|<<-|<<|&>>|&>|>>|>\||>&|<>|<&|>|<)/.exec(s.slice(i))?.[0] ?? s[i];
		let j = i + op.length;
		if (op === "<<" || op === "<<-") { while (s[j] === " " || s[j] === "\t") j++; const word = parseWordAt(j); if (word === undefined) return j; const delim = autoRawTokenText(word.token, new Map()); pending.push({ delim, stripTabs: op === "<<-", quoted: word.token.parts.some((p) => p.type === "lit" && p.quoted) }); return word.end; }
		if (op === "<<<") { while (s[j] === " " || s[j] === "\t") j++; const word = parseWordAt(j); if (word !== undefined) { seg.hereStrings.push(word.token); return word.end; } return j; }
		if (op.endsWith("&")) { const dup = /^[0-9-]+/.exec(s.slice(j)); if (dup) return j + dup[0].length; }
		while (s[j] === " " || s[j] === "\t") j++;
		if (j >= s.length || "\n;|&".includes(s[j])) return j;
		const word = parseWordAt(j); if (word !== undefined) { seg.extras.push(word.token); return word.end; }
		return j;
	}

	for (let i = 0; i < s.length;) {
		const c = s[i]; const n = s[i + 1] ?? "";
		if (c === " " || c === "\t" || c === "\r") { flushToken(); i++; continue; }
		if (c === "\n") { flushToken(); i++; if (pending.length > 0) { const todo = pending; pending = []; for (const h of todo) { const lines: string[] = []; for (; i < s.length;) { let e = s.indexOf("\n", i); if (e === -1) e = s.length; const line = s.slice(i, e).replace(/\r$/, ""); i = e + 1; const check = h.stripTabs ? line.replace(/^\t+/, "") : line; if (check === h.delim) break; lines.push(line); if (e === s.length) break; } seg.heredocs.push({ body: lines.join("\n"), quoted: h.quoted }); } } flushSegment("\n"); continue; }
		if (c === "#" && !cur.has) { const e = s.indexOf("\n", i); i = e === -1 ? s.length : e; continue; }
		if (c === ";") { flushSegment(";"); i++; continue; }
		if (c === "&") { if (n === ">") { i = parseRedirect(i); continue; } flushSegment(n === "&" ? "&&" : "&"); i += n === "&" ? 2 : 1; continue; }
		if (c === "|") { const sep = n === "|" ? "||" : n === "&" ? "|&" : "|"; flushSegment(sep); i += sep.length; continue; }
		if (c === "(" || c === ")") { flushSegment(c); i++; continue; }
		if (c === "{" && !cur.has && (n === "" || " \t\r\n;".includes(n))) { flushSegment("{"); i++; continue; }
		if (c === "}" && !cur.has && (n === "" || " \t\r\n;|&".includes(n))) { flushSegment("}"); i++; continue; }
		if ((c === "<" || c === ">") && n === "(") { i = parseProcess(i, cur); continue; }
		if (c === "<" || c === ">") { i = parseRedirect(i); continue; }
		const f = parseFragment(i, cur); if (f !== undefined) { i = f; continue; }
		autoAddLit(cur, c, false); i++;
	}
	flushSegment();
	return segments;
}

type AutoCell = { type: "ch"; ch: string; quoted: boolean } | { type: "exp"; part: AutoPartExp };
/** Most lists of one word that are spelled out: each copies the word. */
const MAX_AUTO_BRACE_LISTS = 64;
/** The first `{a,b}` of a word: where it opens, its commas, where it closes. */
function autoFirstBraceList(cells: AutoCell[]): number[] | undefined {
	const open: number[][] = []; let first: number[] | undefined;
	for (let j = 0; j < cells.length; j++) {
		const cell = cells[j]; if (cell.type !== "ch" || cell.quoted) continue;
		if (cell.ch === "{") open.push([j]);
		else if (cell.ch === ",") open[open.length - 1]?.push(j);
		else if (cell.ch === "}") { const list = open.pop(); if (list !== undefined && list.length > 1 && (first === undefined || list[0] < first[0])) first = [...list, j]; }
	}
	return first;
}
function autoBraceExpand(cells: AutoCell[], lists = 0): AutoCell[][] {
	const bounds = autoFirstBraceList(cells);
	if (bounds === undefined) return [cells];
	if (lists >= MAX_AUTO_BRACE_LISTS) throw new RangeError("too many brace lists to spell out");
	const open = bounds[0]; const close = bounds[bounds.length - 1]; const out: AutoCell[][] = [];
	for (let k = 0; k + 1 < bounds.length; k++) { const variant = [...cells.slice(0, open), ...cells.slice(bounds[k] + 1, bounds[k + 1]), ...cells.slice(close + 1)]; for (const expanded of autoBraceExpand(variant, lists + 1)) { out.push(expanded); if (out.length >= 32) return out; } }
	return out;
}

function autoSoleVar(vars: AutoVars, name: string): string | undefined { const entry = vars.get(name); return entry !== undefined && entry !== "dynamic" && entry.size === 1 ? [...entry][0] : undefined; }
function autoResolveExp(part: AutoPartExp, vars: AutoVars): string | undefined {
	if (part.kind === "var" && part.varName !== undefined) return autoSoleVar(vars, part.varName);
	if (part.kind !== "brace" || part.varName === undefined || !vars.has(part.varName)) return undefined;
	const value = autoSoleVar(vars, part.varName); if (value === undefined) return undefined;
	const inner = part.raw.endsWith("}") ? part.raw.slice(2, -1) : part.raw.slice(2);
	const rest = inner.slice(part.varName.length);
	const literal = (text: string): string | undefined => /[$`]/.test(text) ? undefined : text;
	if (rest === "") return value;
	if (rest.startsWith(":-") || rest.startsWith(":=")) return value !== "" ? value : literal(rest.slice(2));
	if (rest.startsWith("-") || rest.startsWith("=")) return literal(value);
	if (rest.startsWith(":+")) return value !== "" ? literal(rest.slice(2)) : "";
	if (rest.startsWith("+")) return literal(rest.slice(1));
	if (rest.startsWith(":?")) return value !== "" ? value : undefined;
	if (rest.startsWith("?")) return value;
	return undefined;
}

interface AutoFinalBuilder { runs: string[]; cur: string; text: string; hasAny: boolean; pieces: number; litChars: number; expCount: number; soleExp?: AutoPartExp; hasUnquotedGlob: boolean; firstCharGlob: boolean; hasDynamic: boolean; startsWithDynamic: boolean; hasSplittable: boolean; startsUnquotedLit: boolean; nested: string[] }
function autoNewFinal(): AutoFinalBuilder { return { runs: [], cur: "", text: "", hasAny: false, pieces: 0, litChars: 0, expCount: 0, hasUnquotedGlob: false, firstCharGlob: false, hasDynamic: false, startsWithDynamic: false, hasSplittable: false, startsUnquotedLit: false, nested: [] }; }
function autoAppendFinalLit(b: AutoFinalBuilder, text: string, globActive: boolean, quoted: boolean): void {
	b.hasAny = true;
	if (text === "") { if (b.pieces === 0) b.startsUnquotedLit = !quoted; return; }
	if (b.pieces === 0) { b.startsUnquotedLit = !quoted; b.firstCharGlob = globActive && AUTO_GLOB_CHARS.includes(text[0]); }
	if (globActive && [...text].some((ch) => AUTO_GLOB_CHARS.includes(ch))) b.hasUnquotedGlob = true;
	b.text += text; b.cur += text; b.litChars += text.length; b.pieces++;
}
function autoIsPureSimpleVar(part: AutoPartExp | undefined): boolean {
	if (part === undefined || part.quoted) return false;
	if (part.kind === "var") return true;
	if (part.kind !== "brace" || part.varName === undefined) return false;
	const inner = part.raw.endsWith("}") ? part.raw.slice(2, -1) : part.raw.slice(2);
	return inner === part.varName || inner === `${part.varName}[@]` || inner === `${part.varName}[*]`;
}
function autoBuildTokens(cells: AutoCell[], vars: AutoVars): AutoToken[] {
	const builders: AutoFinalBuilder[] = []; let b = autoNewFinal();
	let lit = ""; let litQuoted: boolean | undefined;
	const flushLit = (): void => { if (litQuoted !== undefined) autoAppendFinalLit(b, lit, !litQuoted, litQuoted); lit = ""; litQuoted = undefined; };
	for (const cell of cells) {
		if (cell.type === "ch") { if (litQuoted !== undefined && litQuoted !== cell.quoted) flushLit(); litQuoted = cell.quoted; lit += cell.ch; continue; }
		flushLit();
		const part = cell.part; const resolved = autoResolveExp(part, vars);
		if (resolved !== undefined) {
			if (part.quoted) autoAppendFinalLit(b, resolved, false, true);
			else for (const chunk of resolved.match(/\s+|\S+/g) ?? []) { if (/^\s+$/.test(chunk)) { if (b.hasAny) builders.push(b); b = autoNewFinal(); } else autoAppendFinalLit(b, chunk, true, false); }
			continue;
		}
		if (b.pieces === 0 && b.text === "") b.startsWithDynamic = true;
		b.hasAny = true; b.runs.push(b.cur); b.cur = ""; b.text += part.raw; b.pieces++; b.expCount++; if (b.expCount === 1) b.soleExp = part;
		b.hasDynamic = true; if (!part.quoted && (part.kind === "var" || part.kind === "brace" || part.kind === "cmd" || part.kind === "backtick")) b.hasSplittable = true;
		b.nested.push(...part.nested);
	}
	flushLit(); if (b.hasAny) builders.push(b);
	return builders.map((x) => { const pure = x.expCount === 1 && x.litChars === 0 && x.pieces === 1; return { text: x.text, hasUnquotedGlob: x.hasUnquotedGlob, firstCharGlob: x.firstCharGlob, hasDynamic: x.hasDynamic, startsWithDynamic: x.startsWithDynamic, hasSplittable: x.hasSplittable, pureDynamic: pure, litParts: [...x.runs, x.cur], pureSimpleVar: pure && autoIsPureSimpleVar(x.soleExp), startsUnquotedLit: x.startsUnquotedLit, nested: x.nested }; });
}
function autoFinalizeRawTokenSingle(raw: AutoRawToken, vars: AutoVars): AutoToken[][] {
	const cells: AutoCell[] = [];
	for (const part of raw.parts) { if (part.type === "lit") { for (const ch of part.text) cells.push({ type: "ch", ch, quoted: part.quoted }); if (part.text === "") cells.push({ type: "ch", ch: "", quoted: part.quoted }); } else cells.push({ type: "exp", part }); }
	return autoBraceExpand(cells).map((variant) => autoBuildTokens(variant, vars));
}
function autoFinalizeRawToken(raw: AutoRawToken, vars: AutoVars): AutoToken[][] {
	const multi: Array<[string, string[]]> = [];
	for (const part of raw.parts) { if (part.type !== "exp" || part.varName === undefined || multi.some(([n]) => n === part.varName)) continue; const entry = vars.get(part.varName); if (entry !== undefined && entry !== "dynamic" && entry.size > 1) multi.push([part.varName, [...entry]]); }
	if (multi.length === 0) return autoFinalizeRawTokenSingle(raw, vars);
	let combos: AutoVars[] = [new Map(vars)];
	for (const [name, values] of multi) { const next: AutoVars[] = []; for (const base of combos) for (const value of values) { const clone: AutoVars = new Map(base); clone.set(name, new Set([value])); next.push(clone); if (next.length > 16) break; } combos = next; if (combos.length > 16) break; }
	if (combos.length > 16) { const dyn: AutoVars = new Map(vars); for (const [name] of multi) dyn.set(name, "dynamic"); return autoFinalizeRawTokenSingle(raw, dyn); }
	const out: AutoToken[][] = []; for (const combo of combos) { const vs = autoFinalizeRawTokenSingle(raw, combo); if (out.length + vs.length > 16) { const dyn: AutoVars = new Map(vars); for (const [name] of multi) dyn.set(name, "dynamic"); return autoFinalizeRawTokenSingle(raw, dyn); } out.push(...vs); } return out;
}
function autoRawTokenText(raw: AutoRawToken, vars: AutoVars): string { return autoFinalizeRawToken(raw, vars)[0]?.map((t) => t.text).join(" ") ?? ""; }
// One variant and one alternative (the usual case) extend that variant in place: copying the whole variant for every token made a segment of many words quadratic in its length.
function autoExpandSegment(seg: AutoSegment, vars: AutoVars): AutoToken[][] {
	let variants: AutoToken[][] = [[]];
	for (const raw of seg.tokens) { const alternatives = autoFinalizeRawToken(raw, vars); if (variants.length === 1 && alternatives.length === 1) { for (const t of alternatives[0]) variants[0].push(t); continue; } const next: AutoToken[][] = []; for (const variant of variants) for (const alt of alternatives) { next.push([...variant, ...alt]); if (next.length > 16) break; } if (next.length > 16) { const dyn: AutoVars = new Map(vars); for (const [name, entry] of dyn) if (entry !== "dynamic" && entry.size > 1) dyn.set(name, "dynamic"); const flat: AutoToken[] = []; for (const r of seg.tokens) flat.push(...(autoFinalizeRawTokenSingle(r, dyn)[0] ?? [])); return [flat]; } variants = next.length > 0 ? next : [[]]; }
	return variants;
}

type AutoGlobUnit = { kind: "star" } | { kind: "any" } | { kind: "lit"; ch: string } | { kind: "class"; neg: boolean; chars: Set<string>; ranges: Array<[string, string]> };
function autoGlobMatch(pattern: string, target: string): boolean {
	const units: AutoGlobUnit[] = [];
	for (let i = 0; i < pattern.length;) { const c = pattern[i]; if (c === "*") { units.push({ kind: "star" }); i++; continue; } if (c === "?") { units.push({ kind: "any" }); i++; continue; } if (c === "[") { let j = i + 1; let neg = false; if (pattern[j] === "!" || pattern[j] === "^") { neg = true; j++; } const chars = new Set<string>(); const ranges: Array<[string, string]> = []; let closed = false; let first = true; for (; j < pattern.length; j++) { if (pattern[j] === "]" && !first) { closed = true; break; } first = false; if (pattern[j + 1] === "-" && pattern[j + 2] !== undefined && pattern[j + 2] !== "]") { ranges.push([pattern[j], pattern[j + 2]]); j += 2; } else chars.add(pattern[j]); } if (closed) { units.push({ kind: "class", neg, chars, ranges }); i = j + 1; continue; } } units.push({ kind: "lit", ch: c }); i++; }
	const matches = (u: AutoGlobUnit, ch: string): boolean => u.kind === "any" || (u.kind === "lit" && u.ch === ch) || (u.kind === "class" && ((u.chars.has(ch) || u.ranges.some(([a, z]) => ch >= a && ch <= z)) !== u.neg));
	let prev = new Array<boolean>(target.length + 1).fill(false); prev[0] = true;
	for (const u of units) { const cur = new Array<boolean>(target.length + 1).fill(false); if (u.kind === "star") { let seen = false; for (let j = 0; j <= target.length; j++) { seen = seen || prev[j]; cur[j] = seen; } } else { for (let j = 1; j <= target.length; j++) cur[j] = prev[j - 1] && matches(u, target[j - 1]); } prev = cur; }
	return prev[target.length];
}
/**
 * True when an expansion in `token` can leave exactly `target`: the literal text in front of the first expansion must start it, the literal text
 * after the last one must end it, and the runs in between must occur in order. `$d,` can never be `gh` (a word that ends in a comma), `g$h`,
 * `gh$EMPTY` and a path whose last name is `gh` can. A word whose name is fully literal (one run) is compared as it is.
 */
function autoDynamicCanBe(token: AutoToken, target: string): boolean {
	const parts = token.litParts.map((p) => p.toLowerCase());
	if (parts.length === 1) return parts[0] === target;
	// A Windows path whose backslashes the lexer took away (`$env:GH_BIN\gh.exe` reads `$env` and `:gh_bingh.exe`) still ends in the name.
	if (parts[parts.length - 1].replace(/\.(?:exe|cmd|bat)$/, "").endsWith(target)) return true;
	const first = parts[0];
	const last = parts[parts.length - 1];
	if (first.length + last.length > target.length || !target.startsWith(first) || !target.endsWith(last)) return false;
	const end = target.length - last.length;
	let pos = first.length;
	for (let i = 1; i < parts.length - 1; i++) {
		const at = target.indexOf(parts[i], pos);
		if (at === -1 || at + parts[i].length > end) return false;
		pos = at + parts[i].length;
	}
	return true;
}
function autoTokenCouldMatch(token: AutoToken, target: string, includeDynamic = true): boolean { const text = token.text.toLowerCase(); return text === target || (token.hasUnquotedGlob && autoGlobMatch(text, target)) || (includeDynamic && token.hasDynamic); }
/** The literal runs of the last path segment of a word: `$HOME/bin/gh` is one run `gh`, `$DIR/g$x` is `g` and an empty run. */
function autoBinNameParts(parts: string[]): string[] {
	for (let i = parts.length - 1; i >= 0; i--) {
		const at = Math.max(parts[i].lastIndexOf("/"), parts[i].lastIndexOf("\\"));
		if (at !== -1) return [parts[i].slice(at + 1), ...parts.slice(i + 1)];
	}
	return parts;
}
function autoNormalizeBin(token: AutoToken): AutoToken { const pieces = token.text.split(/[\\/]+/).filter((x) => x !== ""); const last = (pieces[pieces.length - 1] ?? token.text).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, ""); const parts = autoBinNameParts(token.litParts); parts[parts.length - 1] = parts[parts.length - 1].replace(/\.(?:exe|cmd|bat)$/i, ""); return { ...token, text: last, litParts: parts }; }
function autoStripLeadingAssignments(tokens: AutoToken[]): AutoToken[] { let i = 0; while (i < tokens.length && tokens[i].startsUnquotedLit && splitAssignment(tokens[i].text) !== undefined) i++; return tokens.slice(i); }

function autoFindAfterOptions(tokens: AutoToken[], start: number, shortValues: string, longValues: Set<string>): number {
	let i = start;
	for (; i < tokens.length;) { const t = tokens[i].text; if (t === "--") return i + 1; if (t.startsWith("--")) { const eq = t.indexOf("="); const name = eq === -1 ? t : t.slice(0, eq); i += eq === -1 && longValues.has(name) ? 2 : 1; continue; } if (t.startsWith("-") && t !== "-") { const cluster = (t.slice(1).split("=")[0] ?? ""); let skipNext = false; for (let j = 0; j < cluster.length; j++) if (shortValues.includes(cluster[j])) { skipNext = j === cluster.length - 1 && !t.includes("="); break; } i += skipNext ? 2 : 1; continue; } break; }
	return i;
}
function autoTokensFromEnvSplit(value: string, vars: AutoVars): AutoToken[] { const out: AutoToken[] = []; for (const seg of autoLex(value)) out.push(...(autoExpandSegment(seg, vars)[0] ?? [])); return out; }
function autoStripWrapper(tokens: AutoToken[], vars: AutoVars): AutoToken[] | "none" | undefined {
	const base = autoNormalizeBin(tokens[0]).text;
	if (base === "env") {
		let i = 1;
		for (; i < tokens.length;) { const token = tokens[i]; const t = token.text; if (t === "--") return tokens.slice(i + 1); if (token.startsUnquotedLit && splitAssignment(t) !== undefined) { i++; continue; } if (t === "-") { i++; continue; } if (t === "--split-string") return [...autoTokensFromEnvSplit(tokens[i + 1]?.text ?? "", vars), ...tokens.slice(i + 2)]; if (t.startsWith("--split-string=")) return [...autoTokensFromEnvSplit(t.slice("--split-string=".length), vars), ...tokens.slice(i + 1)]; if (t.startsWith("--")) { const eq = t.indexOf("="); const name = eq === -1 ? t : t.slice(0, eq); i += eq === -1 && (name === "--unset" || name === "--chdir") ? 2 : 1; continue; } if (t.startsWith("-")) { const cluster = t.slice(1); const sAt = cluster.indexOf("S"); if (sAt >= 0) { const rest = cluster.slice(sAt + 1); return rest !== "" ? [...autoTokensFromEnvSplit(rest, vars), ...tokens.slice(i + 1)] : [...autoTokensFromEnvSplit(tokens[i + 1]?.text ?? "", vars), ...tokens.slice(i + 2)]; } let skipNext = false; for (let j = 0; j < cluster.length; j++) if (cluster[j] === "u" || cluster[j] === "C") { skipNext = j === cluster.length - 1; break; } i += skipNext ? 2 : 1; continue; } break; }
		return tokens.slice(i);
	}
	if (base === "command") { let i = 1; for (; i < tokens.length; i++) { const t = tokens[i].text; if (t === "--") { i++; break; } if (!t.startsWith("-") || t === "-") break; const cluster = t.startsWith("--") ? "" : t.slice(1); if (cluster.includes("v") || cluster.includes("V")) return "none"; } return tokens.slice(i); }
	if (base === "nohup") return tokens.slice(tokens[1]?.text === "--" ? 2 : 1);
	const specs: Record<string, { short: string; long: string[] }> = { nice: { short: "n", long: ["--adjustment"] }, ionice: { short: "cnp", long: ["--class", "--classdata", "--pid"] }, time: { short: "of", long: ["--output", "--format"] }, stdbuf: { short: "ioe", long: ["--input", "--output", "--error"] }, timeout: { short: "ks", long: ["--signal", "--kill-after"] }, setsid: { short: "", long: [] }, taskset: { short: "c", long: ["--cpu-list"] }, xargs: { short: "IJLnPsEad", long: ["--arg-file", "--delimiter", "--eof", "--max-args", "--max-chars", "--max-lines", "--max-procs", "--replace"] } };
	const spec = specs[base]; if (spec === undefined) return undefined;
	let idx = autoFindAfterOptions(tokens, 1, spec.short, new Set(spec.long));
	if (base === "timeout" && idx < tokens.length) idx++;
	if (base === "taskset" && idx + 1 < tokens.length && /^[0-9a-fx,.-]+$/i.test(tokens[idx].text)) idx++;
	return tokens.slice(idx);
}

function autoDecodeEscapes(text: string): string { return text.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g, (whole, esc: string) => { if (esc.startsWith("x")) return String.fromCharCode(parseInt(esc.slice(1), 16)); if (/^[0-7]+$/.test(esc)) return String.fromCharCode(parseInt(esc, 8)); const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\" }; return map[esc] ?? whole; }); }
interface AutoPrev { tokens: AutoToken[]; segment: AutoSegment }
function autoEffectiveTokens(tokensIn: AutoToken[], vars: AutoVars): AutoToken[] {
	let toks = tokensIn;
	for (let guard = 0; guard < 24; guard++) {
		toks = autoStripLeadingAssignments(toks); if (toks.length === 0) return toks;
		const stripped = autoStripWrapper(toks, vars); if (stripped === "none") return []; if (stripped === undefined) return toks;
		toks = stripped;
	}
	return toks;
}
function autoProducerCodes(prev: AutoPrev | undefined, vars: AutoVars): string[] {
	if (prev === undefined) return [];
	const toks = autoEffectiveTokens(prev.tokens, vars); if (toks.length === 0) return [];
	const base = autoNormalizeBin(toks[0]).text; const args = toks.slice(1);
	if (base === "cat") return [...prev.segment.heredocs.map((h) => h.body), ...prev.segment.hereStrings.map((t) => autoRawTokenText(t, vars))];
	if (base === "echo") { let i = 0; while (i < args.length && /^-[neE]+$/.test(args[i].text)) i++; if (args[i]?.text === "--") i++; return [autoDecodeEscapes(args.slice(i).map((t) => t.text).join(" "))]; }
	if (base !== "printf") return [];
	let start = 0; if (args[start]?.text === "--") start++; if (args[start]?.text === "-v") return []; const format = args[start]?.text ?? ""; let argIdx = start + 1; let out = "";
	for (let pass = 0; pass < 10; pass++) { let specs = 0; for (let i = 0; i < format.length;) { const spec = /^%[-+ #0-9.*]*[A-Za-z%]/.exec(format.slice(i)); if (spec === null) { out += format[i]; i++; continue; } const kind = spec[0][spec[0].length - 1]; i += spec[0].length; if (kind === "%") { out += "%"; continue; } specs++; const value = args[argIdx++]?.text ?? ""; out += kind === "b" ? autoDecodeEscapes(value) : kind === "c" ? value.slice(0, 1) : value; } if (specs === 0 || argIdx >= args.length) break; }
	return [autoDecodeEscapes(out)];
}

function autoCanExpandToAutoFlag(token: AutoToken): boolean {
	if (AUTO_LITERAL_RE.test(token.text)) return true;
	if (token.hasUnquotedGlob && (token.text.startsWith("-") || token.firstCharGlob)) return true;
	if (token.hasDynamic && (token.text.startsWith("-") || token.startsWithDynamic)) return true;
	return false;
}

function autoCheckGh(tokens: AutoToken[], vars: AutoVars, depth: number): boolean {
	if (tokens.length === 0) return false;
	const bin = autoNormalizeBin(tokens[0]);
	if (!autoTokenCouldMatch(bin, "gh")) return false;
	// A quoted path with a variable whose last name is a literal other than gh (`"$DIR/tool"`) is not gh. An unquoted variable may split into
	// several words (DIR='gh pr merge --auto -b' makes `$DIR/tool $Y --auto` run gh), so such a word goes on to the sign test below.
	if (bin.hasDynamic && !bin.hasSplittable && bin.litParts.length === 1 && bin.litParts[0].toLowerCase() !== "gh") return false;
	// A command word that is only a variable, or whose literal text cannot fit gh (`$d,` ends in a comma), is a gh candidate only when a later word
	// spells what the checks below look at: pr, merge, the auto flag, the GraphQL mutation (`enablePullRequestAutoMerge`, which the `api` check needs),
	// or `alias set` with a word after it that holds merge or --au (the alias body; `$MC alias set local $URL $KEY` is no sign). A word that can be gh (`g$x`, `gh$x`, `$DIR/gh`) goes on to the checks as before.
	if (bin.pureDynamic || (bin.hasDynamic && !(autoDynamicCanBe(bin, "gh") || autoDynamicCanBe(bin, "gh.exe") || autoDynamicCanBe(bin, "gh.cmd") || autoDynamicCanBe(bin, "gh.bat")))) { const rest = tokens.slice(1); const hint = rest.some((t, i) => autoTokenCouldMatch(t, "pr", false) || autoTokenCouldMatch(t, "merge", false) || (autoTokenCouldMatch(t, "alias", false) && i + 1 < rest.length && autoTokenCouldMatch(rest[i + 1], "set") && rest.slice(i + 2).some((u) => /merge|--au/i.test(u.text))) || t.text.includes("enablePullRequestAutoMerge") || AUTO_LITERAL_RE.test(t.text)); if (!hint) return false; }
	const args = tokens.slice(1);
	const longValues = new Set(["--repo", "--hostname", "--body", "--body-file", "--subject", "--author-email", "--match-head-commit"]);
	const shortValues = "RbFtA";
	const consumed = new Set<number>(); const carriers = new Set<number>(); const pos: Array<{ token: AutoToken; index: number }> = []; let preEnd = args.length;
	for (let i = 0; i < args.length; i++) { if (consumed.has(i)) continue; const token = args[i]; const t = token.text; if (t === "--") { preEnd = i; break; } if (t.startsWith("--") && t.length > 2) { const eq = t.indexOf("="); const name = (eq === -1 ? t : t.slice(0, eq)).toLowerCase(); if (longValues.has(name)) { carriers.add(i); if (eq === -1 && i + 1 < args.length) consumed.add(i + 1); } continue; } if (t.startsWith("-") && t !== "-") { const rawCluster = t.slice(1); const cluster = rawCluster.split("=")[0] ?? ""; for (let j = 0; j < cluster.length; j++) if (shortValues.includes(cluster[j])) { carriers.add(i); if (j === cluster.length - 1 && !rawCluster.includes("=") && i + 1 < args.length) consumed.add(i + 1); break; } continue; } pos.push({ token, index: i }); }
	if (pos.length >= 1 && autoTokenCouldMatch(pos[0].token, "api") && args.some((t) => t.text.includes("enablePullRequestAutoMerge"))) return true;
	if (pos.length >= 1 && pos[0].token.text.toLowerCase() === "api" && !pos[0].token.hasDynamic && !pos[0].token.hasUnquotedGlob) return false;
	if (pos.length >= 2 && autoTokenCouldMatch(pos[0].token, "alias") && autoTokenCouldMatch(pos[1].token, "set")) { const expansion = pos.slice(3).map((p) => p.token.text).join(" "); const aliasBlocked = expansion.startsWith("!") ? autoScanCommand(expansion.slice(1), vars, depth + 1) : expansion !== "" && autoScanCommand(`gh ${expansion}`, vars, depth + 1); if (aliasBlocked) return true; if (pos[0].token.text.toLowerCase() === "alias" && pos[1].token.text.toLowerCase() === "set" && !pos[0].token.hasDynamic && !pos[1].token.hasDynamic && !pos[0].token.hasUnquotedGlob && !pos[1].token.hasUnquotedGlob) return false; }
	const condA = pos.length >= 2 && autoTokenCouldMatch(pos[0].token, "pr") && autoTokenCouldMatch(pos[1].token, "merge");
	const condB = pos.length >= 1 && pos[0].token.startsWithDynamic && pos[0].token.hasSplittable;
	if (!condA && !condB) return false;
	const slots = new Set<number>(condA ? [pos[0].index, pos[1].index] : []);
	for (let i = 0; i < preEnd; i++) { if (consumed.has(i)) continue; const token = args[i]; if (AUTO_LITERAL_RE.test(token.text)) return true; if (carriers.has(i)) continue; if (slots.has(i) && (token.hasDynamic || token.hasUnquotedGlob) && !token.pureSimpleVar) continue; if (autoCanExpandToAutoFlag(token)) return true; }
	return false;
}

/** Peels assignments, wrapper commands and nested-code keywords down to the tokens that run. */
function autoPeelSimple(tokensIn: AutoToken[], seg: AutoSegment, prev: AutoPrev | undefined, vars: AutoVars, depth: number, scan: (code: string, vars: AutoVars, depth: number) => boolean = autoScanCommand): { tokens: AutoToken[] } | { blocked: boolean } {
	let toks = tokensIn;
	const scanCodes = (codes: string[]): { blocked: boolean } => ({ blocked: codes.some((code) => code.trim() !== "" && scan(code, vars, depth + 1)) });
	for (let guard = 0; guard < 24; guard++) {
		toks = autoStripLeadingAssignments(toks); if (toks.length === 0) return { tokens: [] };
		if (new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "coproc"]).has(toks[0].text)) { toks = toks.slice(1); continue; }
		const base = autoNormalizeBin(toks[0]).text;
		if (base === "eval") return scanCodes([toks.slice(1).map((t) => t.text).join(" ")]);
		if (new Set(["bash", "sh", "zsh", "dash", "ksh", "ash"]).has(base)) {
			let code: string | undefined; let stdin = false; let script = false;
			for (let i = 1; i < toks.length;) { const t = toks[i].text; if (t === "--") { const next = toks[i + 1]?.text; if (next === undefined || next === "-") stdin = true; else script = true; break; } if (t === "-") { stdin = true; break; } if ((t.startsWith("-") || t.startsWith("+")) && t.length > 1) { if (t.startsWith("--")) { i++; continue; } const cluster = t.slice(1); let skipNext = false; let foundCode = false; for (let j = 0; j < cluster.length; j++) { const ch = cluster[j]; if (ch === "c" && t.startsWith("-")) { code = j === cluster.length - 1 ? toks[i + 1]?.text : cluster.slice(j + 1); foundCode = true; break; } if (ch === "o") { skipNext = j === cluster.length - 1; break; } if (ch === "s") stdin = true; } if (foundCode) break; i += skipNext ? 2 : 1; continue; } script = true; break; }
			if (code !== undefined) return scanCodes([code]);
			if (stdin || !script) return scanCodes([...seg.heredocs.map((h) => h.body), ...seg.hereStrings.map((t) => autoRawTokenText(t, vars)), ...(seg.pipeBefore ? autoProducerCodes(prev, vars) : [])]);
			return { tokens: [] };
		}
		if (base === "pwsh" || base === "powershell") { for (let i = 1; i < toks.length; i++) { const t = toks[i].text; const lower = t.toLowerCase(); if (lower === "-command" || lower === "-c" || lower === "-commandwithargs") return scanCodes([toks[i + 1]?.text ?? ""]); if (lower.startsWith("-command:")) return scanCodes([t.slice("-command:".length)]); if (lower === "-encodedcommand" || lower === "-enc") { try { return scanCodes([Buffer.from(toks[i + 1]?.text ?? "", "base64").toString("utf16le")]); } catch { return { blocked: false }; } } } return scanCodes([...seg.heredocs.map((h) => h.body), ...(seg.pipeBefore ? autoProducerCodes(prev, vars) : [])]); }
		if (base === "cmd") { const at = toks.findIndex((t) => { const lower = t.text.toLowerCase(); return lower === "/c" || lower === "-c"; }); return at >= 0 ? scanCodes([toks.slice(at + 1).map((t) => t.text).join(" ")]) : { tokens: [] }; }
		const stripped = autoStripWrapper(toks, vars); if (stripped === "none") return { tokens: [] }; if (stripped !== undefined) { toks = stripped; continue; }
		break;
	}
	return { tokens: toks };
}

function autoCheckSimple(tokensIn: AutoToken[], seg: AutoSegment, prev: AutoPrev | undefined, vars: AutoVars, depth: number): boolean {
	const peeled = autoPeelSimple(tokensIn, seg, prev, vars, depth);
	if ("blocked" in peeled) return peeled.blocked;
	return autoCheckGh(peeled.tokens, vars, depth);
}

function autoUpdateVars(tokensIn: AutoToken[], vars: AutoVars, conditional = false): void {
	let tokens = tokensIn; const kw = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "case", "select"]); while (tokens.length > 1 && kw.has(tokens[0].text)) { conditional = true; tokens = tokens.slice(1); }
	if (tokens.length === 0) return;
	const apply = (token: AutoToken): boolean => { if (!token.startsUnquotedLit) return false; const assignment = splitAssignment(token.text); if (assignment === undefined) return false; if (token.hasDynamic) { vars.set(assignment.name, "dynamic"); return true; } if (!conditional) { vars.set(assignment.name, new Set([assignment.value])); return true; } const prev = vars.get(assignment.name); if (prev === "dynamic") return true; const next = new Set(prev ?? [""]); next.add(assignment.value); vars.set(assignment.name, next.size > 8 ? "dynamic" : next); return true; };
	if (tokens.every((t) => t.startsUnquotedLit && splitAssignment(t.text) !== undefined)) { for (const token of tokens) apply(token); return; }
	if (new Set(["export", "local", "declare", "typeset", "readonly"]).has(autoNormalizeBin(tokens[0]).text)) for (const token of tokens.slice(1)) if (!token.text.startsWith("-")) apply(token);
}

function autoScanCommand(command: string, inherited: AutoVars, depth: number): boolean {
	if (typeof command !== "string") return false;
	if (depth > 8) return hasGhAndMergeFallback(command);
	const prepared = decodeAnsiCQuoting(autoJoinLineContinuations(command.replace(/\0/g, "")));
	let vars = new Map(inherited);
	const scopeStack: AutoVars[] = [];
	let activeScopePath = [0];
	let prev: AutoPrev | undefined; let controlDepth = 0;
	for (const seg of autoLex(prepared)) {
		let common = 0;
		while (common < activeScopePath.length && common < seg.scopePath.length && activeScopePath[common] === seg.scopePath[common]) common++;
		while (activeScopePath.length > common) { vars = scopeStack.pop() ?? vars; activeScopePath.pop(); }
		while (activeScopePath.length < seg.scopePath.length) { scopeStack.push(vars); vars = new Map(vars); activeScopePath.push(seg.scopePath[activeScopePath.length]); }
		const nested: string[] = [];
		for (const raw of [...seg.tokens, ...seg.extras, ...seg.hereStrings]) for (const part of raw.parts) if (part.type === "exp") nested.push(...part.nested);
		for (const heredoc of seg.heredocs) if (!heredoc.quoted) nested.push(...autoExtractNested(heredoc.body));
		for (const code of nested) if (autoScanCommand(code, vars, depth + 1)) return true;
		const variants = autoExpandSegment(seg, vars);
		for (const variant of variants) if (autoCheckSimple(variant, seg, prev, vars, depth)) return true;
		const firstKw = variants[0]?.[0]?.text ?? ""; let conditional = seg.pipeBefore || seg.opAfter === "|" || seg.opAfter === "|&" || seg.opAfter === "&" || !(seg.opBefore === "" || seg.opBefore === ";" || seg.opBefore === "\n") || controlDepth > 0; if (new Set(["if", "while", "until", "for", "case", "select"]).has(firstKw)) { conditional = true; controlDepth++; } else if (new Set(["fi", "done", "esac"]).has(firstKw)) { conditional = true; controlDepth = Math.max(0, controlDepth - 1); } else if (new Set(["then", "elif", "else", "do", "!"]).has(firstKw)) conditional = true; variants.forEach((variant, idx) => autoUpdateVars(variant, vars, conditional || idx > 0));
		prev = { tokens: variants[0] ?? [], segment: seg };
	}
	return false;
}

// ---------------------------------------------------------------------------
// Live-package bash write targets.
// ---------------------------------------------------------------------------

/** Commands whose operands are all write targets (mv counts: the source moves). */
/** Writers that delete or move what they are given: one aimed at a folder above a guarded root takes the root with it. */
const DELETING_WRITERS = new Set(["rm", "rmdir", "unlink", "shred", "mv"]);

/** `rm`, `RM`, `rm.exe`, `grm`, `/bin/rm` are all the deleting writer `rm` (Git Bash on Windows finds the program whatever the case); undefined for any other command. */
function deletingBase(raw: string): string | undefined {
	const b = baseName(raw).toLowerCase().replace(/\.exe$/, "");
	if (DELETING_WRITERS.has(b)) return b;
	return b.startsWith("g") && DELETING_WRITERS.has(b.slice(1)) ? b.slice(1) : undefined;
}

/** Commands that run the command that follows them (their own options and values come in between). */
const COMMAND_WRAPPERS = new Set([
	"sudo", "doas", "env", "command", "exec", "time", "nohup", "nice", "ionice", "timeout", "busybox", "stdbuf", "setsid", "chronic", "unbuffer", "flock", "taskset", "chroot", "builtin",
]);
const SHELL_NAMES = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash", "fish"]);
/** A deleting or moving command somewhere in a line of shell code (read as text: this errs toward asking). */
const SHELL_TEXT_DELETES_RE = /(?:^|[\s;&|(){}`'"=])(?:\S*[\\/])?g?(?:rm|rmdir|unlink|shred|mv)(?:\.exe)?(?=[\s;&|)'"]|$)|(?:^|\s)-delete(?:\s|$)/i;

/**
 * True when the command these words run deletes or moves what it is handed: `rm`, `mv`, `find -delete`, also behind a wrapper
 * (`sudo rm`, `env -i rm`, `busybox rm`, `timeout 5 rm`) and inside shell code (`sh -c 'rm -rf "$1"'`). `xargs`, `parallel` and `find -exec`
 * run it on the items the line hands them, so an item that is a folder above a guarded root takes the root with it.
 */
function commandDeletes(words: string[], depth = 0): boolean {
	if (depth > 4) return true;
	let i = 0;
	let wrapped = false;
	while (i < words.length && (COMMAND_WRAPPERS.has(baseName(words[i]).toLowerCase().replace(/\.exe$/, "")) || /^[A-Za-z_]\w*=/.test(words[i]))) {
		wrapped = true;
		i++;
		while (i < words.length && (words[i].startsWith("-") || /^[A-Za-z_]\w*=/.test(words[i]) || /^\d+(?:\.\d+)?[smhd]?$/.test(words[i]))) i++;
	}
	const head = words[i];
	if (head === undefined) return false;
	if (deletingBase(head) !== undefined) return true;
	const name = baseName(head).toLowerCase().replace(/\.exe$/, "");
	if (name === "find") {
		const found = findActions(words.slice(i + 1));
		return found !== undefined && found.coverStarts.length > 0;
	}
	if (SHELL_NAMES.has(name)) {
		const c = words.findIndex((w, k) => k > i && /^-[A-Za-z]*c[A-Za-z]*$/.test(w));
		return c !== -1 && words.slice(c + 1).some((w) => SHELL_TEXT_DELETES_RE.test(w));
	}
	// Behind a wrapper the real command may follow options that take a value (`sudo -u root rm`): any later word that is a deleting command counts.
	if (wrapped) return words.slice(i).some((w) => deletingBase(w) !== undefined);
	return false;
}

const ALL_OPERAND_WRITERS = new Set([
	"rm",
	"unlink",
	"rmdir",
	"touch",
	"mkdir",
	"truncate",
	"shred",
	"chmod",
	"chown",
	"tee",
	"sponge",
	"mv",
]);

/** Copy-like commands: only the last operand (destination) is written. */
const COPY_LIKE_WRITERS = new Set(["cp", "install", "rsync", "ln"]);

/** find primaries that write a file of their own: the word after them is a write target. */
const FIND_FILE_WRITERS = new Set(["-fprint", "-fprint0", "-fprintf", "-fls"]);
/** find primaries that run a command per found path (`-exec rm {} +`). */
const FIND_EXEC_PRIMARIES = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
/** Words one pipeline may name before the rest are only searched as text (hostile input cannot grow the list without bound). */
const MAX_PIPE_WORDS = 20000;
/** Deepest `find -exec xargs ... rm` the judgement follows; deeper is read as text (fail closed). */
const MAX_RUNNER_DEPTH = 4;
const COMPOUND_OPENERS = new Set(["if", "while", "until", "for", "case", "select", "{"]);
const COMPOUND_CLOSERS = new Set(["fi", "done", "esac", "}"]);
/** Readings of the commands a command runs, for one command line (a chain of `find -exec find -exec ...` would otherwise multiply). */
const RUNNER_BUDGET = 12;
/** The most time the commands a command runs may take to read (the guard hook has about 10 seconds); past it the rest is read as text. */
const RUNNER_TIME_MS = 600;

/**
 * Every position where `name` (`find`, `xargs`, `parallel`, `cp`) is a word of `words`, whatever stands in front of it: a wrapper with an
 * option value (`sudo -u root find`), a shell keyword (`! find`, `if find`), an assignment. A word that is only an argument adds a
 * harmless extra reading (fail closed). Bounded.
 */
function commandIndices(words: string[], name: string): number[] {
	const out: number[] = [];
	for (let i = 0; i < words.length && i < 64; i++) {
		const word = baseName(words[i]).toLowerCase();
		if (word === name || word === `g${name}`) out.push(i);
	}
	return out;
}

/** One argument as it is written on a line the read-only classifier reads: single quotes, or double quotes when the text holds a single quote. */
function classifierArg(w: string): string {
	if (!w.includes("'")) return `'${w}'`;
	if (!/["$`\\\n]/.test(w)) return `"${w}"`;
	return `'${w.replace(/'/g, "'\\''")}'`;
}

/**
 * A command run by `xargs`, `parallel` or `find -exec` as one line the read-only classifier takes: the command word bare
 * (its folder dropped, `/usr/bin/grep` is `grep`), the other words quoted. A command word that is not a plain name is not read-only.
 */
function commandWordsReadOnly(words: string[]): boolean {
	const [first, ...rest] = words;
	if (first === undefined) return false;
	const head = baseName(first);
	if (!/^[A-Za-z0-9_.+-]+$/.test(head)) return false;
	// A syntax check only reads: `node --check FILE`, `bash -n FILE`.
	if (rest.length >= 2 && rest.slice(1).every((a) => !a.startsWith("-")) && ((head === "node" && (rest[0] === "--check" || rest[0] === "-c")) || ((head === "bash" || head === "sh") && rest[0] === "-n"))) return true;
	const line = [head, ...rest.map(classifierArg)].join(" ");
	const known = readOnlyLineMemo?.get(line);
	if (known !== undefined) return known;
	const readOnly = isReadOnlyBash(line);
	readOnlyLineMemo?.set(line, readOnly);
	return readOnly;
}

/**
 * The answers of the read-only classifier by the line commandWordsReadOnly hands it, while a judgment runs (see
 * withJudgmentMemo); undefined outside one, and then nothing is kept.
 */
let readOnlyLineMemo: Map<string, boolean> | undefined;

/**
 * Recorded `walkSegments` visit sequences keyed by `(unknownStart, cwd, walkCommand)` while one judgment runs
 * (see withJudgmentMemo); undefined outside one. A throw during recording is not kept.
 */
let walkSegmentsMemo: Map<string, SegmentVisit[]> | undefined;

type PsRecordedEvent =
	| { k: "target"; text: string; dirs: string[]; deleting?: boolean }
	| { k: "native"; bashText: string; dirs: string[]; envTouched: boolean }
	| { k: "opaque"; rawText: string; expandedText: string; dirs: string[]; writeish: boolean; strict: boolean; viaStdin?: boolean; foldersFollowed?: boolean; gaveUp?: boolean };

/**
 * Recorded `scanPowerShell` hook events (with `[...dirs]` snapshots) for a completed, non-stopped, non-throwing
 * scan, keyed by `(envTouched, cwd, bashEnv, command)` while one judgment runs (see withJudgmentMemo).
 */
let psScanMemo: Map<string, PsRecordedEvent[]> | undefined;

/**
 * Monotonic counter incremented whenever a swallowed exception occurs inside `walkSegments` or a replay during a judgment,
 * so per-call miss memos (e.g. PowerShell native-command miss memo) never cache a miss produced by a transient throw.
 */
let judgmentThrowCount = 0;

/**
 * The read guard's answers (bashWriteViolation with the temp exemption off) by the segment text the bash reading hands it, while
 * a judgment runs (see withJudgmentMemo); undefined outside one. A long line repeats the same segments (`echo a | cat | cat ...`),
 * and the PowerShell reading hands the same commands to the bash reading again.
 */
let segmentViolationMemo: Map<string, string | undefined> | undefined;

/**
 * bashWriteViolation(text, { allowTemp: false }) for a segment of the bash reading, undefined when it throws. The answer is one
 * for the text alone: the call sets the top command to this text and turns the temp exemption off for its whole run, and what it
 * keeps (the parse and the exec-code answers) is for the text alone too. A throw is not kept, so a later call works it out again.
 */
function segmentWriteViolation(text: string): string | undefined {
	const memo = segmentViolationMemo;
	if (memo !== undefined && memo.has(text)) return memo.get(text);
	let violation: string | undefined;
	try {
		violation = bashWriteViolation(text, { allowTemp: false });
	} catch {
		judgmentThrowCount++;
		return undefined;
	}
	memo?.set(text, violation);
	return violation;
}

/**
 * Runs one judgment (findBashWriteTarget opens it, and multi-tree callers such as agyStateCommandReason may open
 * one outer scope across their trees) with what it works out more than once kept until it returns. Holds five
 * synchronous, call-scoped memos cleared in `finally` (and skipped on throw or early stop):
 * - `parseMemo` (via `withParseMemo` in core/shared/bash-parse.ts): keyed by `(bodiesToOpener, command)` (`plain` /
 *   `toOpener` maps); stores deep copies of `BashSegment[]` from `parseBash`.
 * - `readOnlyLineMemo`: keyed by normalized classifier command line (`head` + `classifierArg`-mapped words); stores
 *   `boolean` from `isReadOnlyBash(line)` (throws are not stored).
 * - `segmentViolationMemo` (via `segmentWriteViolation`): keyed by raw segment text (`v.segment.raw`); stores
 *   `string | undefined` from `bashWriteViolation(text, { allowTemp: false })` (throws are not stored).
 * - `walkSegmentsMemo`: keyed by `${walkUnknown}\0${cwd}\0${walkCommand}`; stores `SegmentVisit[]` from
 *   `walkSegments` (not stored if any segment visit throws).
 * - `psScanMemo`: keyed by `${envTouched}\0${cwd}\0${envKey}\0${command}`; stores `PsRecordedEvent[]` (`target`,
 *   `native`, `opaque`, each with a `[...dirs]` snapshot) when `scanPowerShell` completes without early stop or throw.
 * Within each `powershellWriteTarget` call, a local `nativeMiss` set also skips repeated `(envTouched, dir, bashText)`
 * misses while inside `budget.until`, only when no exception (including swallowed `walkSegments` exceptions counted by
 * `judgmentThrowCount`), budget/seen consumption, or alias expansion occurred.
 * All of these depend only on the command text, cwd, and initial bash env, so the judgment is unchanged.
 */
export function withJudgmentMemo<T>(fn: () => T): T {
	if (readOnlyLineMemo !== undefined) return fn();
	readOnlyLineMemo = new Map();
	segmentViolationMemo = new Map();
	walkSegmentsMemo = new Map();
	psScanMemo = new Map();
	try {
		return withParseMemo(fn);
	} finally {
		readOnlyLineMemo = undefined;
		segmentViolationMemo = undefined;
		walkSegmentsMemo = undefined;
		psScanMemo = undefined;
	}
}

/** Words as one bash line (a command the judgement reads again as a command): a plain word bare, so `env FOO=1 rm x` still has its wrapper and assignment, any other word single-quoted. */
function quotedCommandLine(words: string[]): string {
	return words.map((w) => (/^[A-Za-z0-9_./:@%+,=~-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`)).join(" ");
}

/** The text of a placeholder (`{}`, `%`) as a pattern. */
function placeholderPattern(mark: string): RegExp {
	return new RegExp(mark.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
}

/** Placeholders of find (`{}`) and GNU parallel (`{}`, `{.}`, `{/}`, `{//}`, `{/.}`, `{#}`, `{%}`, `{1}`). */
const FIND_PLACEHOLDER_RE = /\{\}/;
const PARALLEL_PLACEHOLDER_RE = /\{(?:\.|\/|\/\/|\/\.|#|%|[0-9]+)?\}/;

/** Long options of cp / install / ln that take their value as the next word (or after `=`). */
const COPY_VALUE_LONG_OPTIONS = new Set(["--suffix", "--target-directory", "--sparse", "--mode", "--owner", "--group", "--strip-program"]);
/** Short options of cp / install / ln that take a value (`-t DIR`, `-S SUFFIX`, `-m MODE`, `-o OWNER`, `-g GROUP`). */
const COPY_VALUE_SHORT_OPTIONS = "Stmog";
/** The same for mv: `-t DIR`, `-S SUFFIX` and their long spellings (a cp option such as `--strip-program` is none of its). */
const MV_VALUE_LONG_OPTIONS = new Set(["--suffix", "--target-directory"]);
const MV_VALUE_SHORT_OPTIONS = "St";
/** Long options of rsync that take a value (the next word, or after `=`) and short ones (`-e CMD`, `-f FILTER`, `-T DIR`, `-B SIZE`, `-M OPT`). */
const RSYNC_VALUE_LONG_OPTIONS = new Set([
	"--exclude", "--include", "--exclude-from", "--include-from", "--filter", "--rsh", "--rsync-path", "--port", "--bwlimit", "--timeout", "--contimeout",
	"--files-from", "--log-file", "--log-file-format", "--partial-dir", "--temp-dir", "--backup-dir", "--compare-dest", "--copy-dest", "--link-dest",
	"--max-size", "--min-size", "--chmod", "--chown", "--usermap", "--groupmap", "--block-size", "--modify-window", "--out-format", "--password-file",
	"--sockopts", "--address", "--suffix", "--info", "--debug", "--iconv", "--protocol", "--max-delete", "--read-batch", "--write-batch", "--only-write-batch",
	"--checksum-seed", "--checksum-choice", "--compress-level", "--compress-choice", "--skip-compress", "--stop-after", "--stop-at", "--outbuf", "--bwlimit",
]);
const RSYNC_VALUE_SHORT_OPTIONS = "efTBM";

/** The long option `name` stands for in `known`: exactly, or as the one option it begins (`--target` is `--target-directory`), or undefined. */
function resolveLongOption(name: string, known: ReadonlySet<string>): string | undefined {
	if (known.has(name)) return name;
	if (name.length < 3) return undefined;
	const matches = [...known].filter((o) => o.startsWith(name));
	return matches.length === 1 ? matches[0] : undefined;
}

/**
 * The destination folder (`-t DIR`, `-tDIR`, `-vtDIR`, `--target-directory[=]DIR`, also `--target=DIR`) and the plain operands of a `cp`,
 * `install`, `ln` or `rsync` command, options and their values left out. `rsync` has no such folder option (its `-t` is `--times`).
 */
function parseCopyArgs(base: string, args: string[]): { target: string | undefined; operands: string[] } {
	const rsync = base === "rsync";
	const mv = base === "mv";
	const valueLong = rsync ? RSYNC_VALUE_LONG_OPTIONS : mv ? MV_VALUE_LONG_OPTIONS : COPY_VALUE_LONG_OPTIONS;
	const valueShort = rsync ? RSYNC_VALUE_SHORT_OPTIONS : mv ? MV_VALUE_SHORT_OPTIONS : COPY_VALUE_SHORT_OPTIONS;
	const operands: string[] = [];
	let target: string | undefined;
	let dashes = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (dashes || a === "-" || !a.startsWith("-")) {
			operands.push(a);
			continue;
		}
		if (a === "--") {
			dashes = true;
			continue;
		}
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			const name = resolveLongOption(eq === -1 ? a : a.slice(0, eq), valueLong);
			if (name === undefined) continue;
			if (!rsync && name === "--target-directory") target = eq === -1 ? (args[++i] ?? "") : a.slice(eq + 1);
			else if (eq === -1) i++;
			continue;
		}
		for (let j = 1; j < a.length; j++) {
			if (!valueShort.includes(a[j])) continue;
			const rest = a.slice(j + 1);
			const value = rest !== "" ? rest : (args[++i] ?? "");
			if (!rsync && a[j] === "t") target = value;
			break;
		}
	}
	return { target, operands };
}

/**
 * True when the items a runner hands a command land where the command writes. A command that is not copy-like writes whatever
 * it is given. A copy (`cp`, `install`, `ln`, `rsync`) writes its destination only: `-t DIR` names it, else the last operand.
 * `mark` is the placeholder the runner replaces with each item (`{}`): the items are written when it stands in the destination;
 * undefined means the runner appends them after the last argument (plain `xargs`), where they are the destination unless `-t` names one.
 */
function commandWritesItems(command: string[], mark: RegExp | undefined): boolean {
	const base = baseName(command[0] ?? "");
	if (!COPY_LIKE_WRITERS.has(base)) return true;
	const { target, operands } = parseCopyArgs(base, command.slice(1));
	if (target !== undefined) return mark !== undefined && mark.test(target);
	if (mark === undefined) return true;
	const dest = operands[operands.length - 1];
	return dest !== undefined && mark.test(dest);
}

/** What a `find` does to files: the paths it writes, and the commands it runs (each is judged on its own words too). */
interface FindActions {
	paths: string[];
	commands: string[][];
	/** The start points of a find that deletes (`-delete`, `-exec rm`): a folder above a guarded root takes the root with it. */
	coverStarts: string[];
}

/**
 * The write targets of a `find`: its start points (the current folder when it names none) when it deletes or runs a
 * command that writes the found paths (`-delete`, `-exec rm {} +`), and the files its `-fprint` family writes; plus the
 * commands of `-exec`/`-execdir`/`-ok`/`-okdir`. A find that only reads (`-print`, `-name`, `-exec cat {} \;`) has none.
 */
function findActions(args: string[]): FindActions | undefined {
	let i = 0;
	while (i < args.length) {
		const a = args[i];
		if (a === "-H" || a === "-L" || a === "-P" || /^-O[0-9]?$/.test(a) || /^-D./.test(a)) i++;
		else if (a === "-D") i += 2;
		else break;
	}
	if (args[i] === "--") i++;
	const starts: string[] = [];
	while (i < args.length && !/^(?:-|!$|\(|\)|,$)/.test(args[i])) starts.push(args[i++]);
	let writesFound = false;
	let deletes = false;
	const files: string[] = [];
	const commands: string[][] = [];
	for (let k = i; k < args.length; k++) {
		const t = args[k];
		if (t === "-delete") {
			writesFound = true;
			deletes = true;
		}
		else if (FIND_FILE_WRITERS.has(t)) {
			if (args[k + 1] !== undefined) files.push(args[k + 1]);
		} else if (FIND_EXEC_PRIMARIES.has(t)) {
			// A `;` ends the command (also a lone backslash: the PowerShell reading splits `\;` at the `;`); a `+` only right after `{}` (anywhere else it is an argument).
			let end = k + 1;
			while (end < args.length && !/^\\?;$|^\\$/.test(args[end]) && !(args[end] === "+" && args[end - 1] === "{}")) end++;
			const command = args.slice(k + 1, end);
			commands.push(command);
			if (!commandWordsReadOnly(command) && commandWritesItems(command, FIND_PLACEHOLDER_RE)) writesFound = true;
			if (commandDeletes(command)) deletes = true;
			k = end;
		}
	}
	if (!writesFound && files.length === 0 && commands.length === 0) return undefined;
	return { paths: [...(writesFound ? (starts.length > 0 ? starts : ["."]) : []), ...files], commands, coverStarts: deletes ? (starts.length > 0 ? starts : ["."]) : [] };
}

/** Long xargs options that take the next word as their value. */
const XARGS_VALUE_LONG_OPTIONS = new Set(["--max-args", "--max-procs", "--max-chars", "--arg-file", "--delimiter", "--process-slot-var"]);
/** Long xargs options whose value is optional (GNU takes it only after `=`; another parsing may take the next word). */
const XARGS_OPTIONAL_LONG_OPTIONS = new Set(["--replace", "--max-lines", "--eof"]);

/**
 * Reads the options of an `xargs` (the words after it) in one pass: where the command it runs may start (two places when an option
 * with an optional value leaves it open), the string it replaces with each item (`-I{}`, `-0I {}`, `-I X`, `-i`, `--replace[=X]`; the last
 * one wins; a value such as the `-I` of `-E -I` is not an option), and whether it reads the items from a file (`-a FILE`, `--arg-file`).
 */
function xargsParse(args: string[]): { starts: number[]; mark: RegExp | undefined; readsFile: boolean } {
	let i = 0;
	let open = false;
	let mark: string | undefined;
	let readsFile = false;
	while (i < args.length) {
		const t = args[i];
		if (t === "--") {
			i++;
			break;
		}
		if (t.startsWith("--") && t.length > 2) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t : t.slice(0, eq);
			if (name === "--replace") {
				mark = (eq === -1 ? "" : t.slice(eq + 1)) || "{}";
				if (eq === -1) open = true;
			} else if (XARGS_OPTIONAL_LONG_OPTIONS.has(name)) {
				if (eq === -1) open = true;
			} else if (name === "--arg-file") readsFile = true;
			i += eq === -1 && XARGS_VALUE_LONG_OPTIONS.has(name) ? 2 : 1;
			continue;
		}
		if (t.length > 1 && t.startsWith("-")) {
			let takesNext = false;
			for (let j = 1; j < t.length; j++) {
				const flag = t[j];
				const rest = t.slice(j + 1);
				if ("IJLnPsEad".includes(flag)) {
					if (flag === "I" || flag === "J") mark = rest || (args[i + 1] ?? "{}");
					if (flag === "a") readsFile = true;
					takesNext = rest === "";
					break;
				}
				if (flag === "i") {
					mark = rest || "{}";
					break;
				}
				if (flag === "e") break;
				if (!/[A-Za-z0-9]/.test(flag)) break;
			}
			i += takesNext ? 2 : 1;
			continue;
		}
		break;
	}
	const starts = i >= args.length ? [] : open && i + 1 < args.length ? [i, i + 1] : [i];
	return { starts, mark: mark === undefined ? undefined : placeholderPattern(mark), readsFile };
}

/** GNU parallel options that take a value (the next word, or the rest of a short cluster). */
const PARALLEL_VALUE_LONG_OPTIONS = new Set(["--jobs", "--replace", "--max-args", "--max-replace-args", "--sshlogin", "--arg-file", "--colsep", "--delimiter", "--max-lines", "--results", "--joblog", "--tmpdir", "--workdir", "--eof", "--timeout", "--retries", "--delay", "--nice", "--halt"]);
const PARALLEL_VALUE_SHORT_OPTIONS = "jInNSadLlsEC";

/**
 * Reads a GNU parallel command line (the words after `parallel`): where its command starts, the command's end (before
 * `:::`), the items given after `:::`, and whether it reads its items from stdin (no `:::` / `::::` and no `-a FILE`).
 */
function parallelParse(args: string[]): { start: number | undefined; end: number; items: string[]; stdin: boolean } {
	let i = 0;
	let file = false;
	while (i < args.length) {
		const t = args[i];
		if (t === "--") {
			i++;
			break;
		}
		if (/^::::?\+?$/.test(t)) break;
		if (t.startsWith("--") && t.length > 2) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t : t.slice(0, eq);
			if (name === "--arg-file") file = true;
			i += eq === -1 && PARALLEL_VALUE_LONG_OPTIONS.has(name) ? 2 : 1;
			continue;
		}
		if (t.length > 1 && t.startsWith("-")) {
			let takesNext = false;
			for (let j = 1; j < t.length; j++) {
				if (PARALLEL_VALUE_SHORT_OPTIONS.includes(t[j])) {
					if (t[j] === "a") file = true;
					takesNext = t.slice(j + 1) === "";
					break;
				}
			}
			i += takesNext ? 2 : 1;
			continue;
		}
		break;
	}
	let sep = -1;
	for (let k = i; k < args.length; k++) {
		if (/^::::?\+?$/.test(args[k])) {
			sep = k;
			break;
		}
	}
	const items: string[] = [];
	let hasSep = false;
	if (sep !== -1) {
		let reading = true;
		for (let k = sep; k < args.length; k++) {
			if (/^:::\+?$/.test(args[k])) {
				reading = true;
				hasSep = true;
			} else if (/^::::\+?$/.test(args[k])) {
				reading = false;
				hasSep = true;
			} else if (reading) items.push(args[k]);
		}
	}
	const end = sep === -1 ? args.length : sep;
	return { start: i < end ? i : undefined, end, items, stdin: !hasSep && !file };
}

const INTERPRETERS = new Set(["python", "python3", "node", "ruby", "perl", "deno", "bun", "php"]);

/**
 * Interpreter code that starts a process: what that process does is not in the text, so a guarded path the code names may be its
 * target. A backtick runs a command in Perl, Ruby and PHP; in JavaScript only a tagged template does (`` $`rm x` `` in zx), so a plain
 * template literal run by a JavaScript runtime is no process. Python has no backtick syntax (in its strings they are Markdown).
 */
const PROCESS_START_RE = /exec|spawn|subprocess|child_process|popen|fork|passthru|proc_open|\bsystem\b|\bqx\b|%x[({[]|\bpty\b|Deno\.Command|Bun\.\$/i;
const JS_RUNTIMES = new Set(["node", "deno", "bun"]);
const PYTHON_RUNTIMES = new Set(["python", "python3"]);
function codeStartsProcess(body: string, runner: string): boolean {
	if (PROCESS_START_RE.test(body)) return true;
	if (PYTHON_RUNTIMES.has(runner)) return false;
	if (!JS_RUNTIMES.has(runner)) return body.includes("`");
	// A tag is a name or a call right before an opening backtick; backticks pair up in order (one inside `${...}` counts as a fresh pair).
	let opening = true;
	for (let at = body.indexOf("`"); at !== -1; at = body.indexOf("`", at + 1)) {
		if (at > 0 && body[at - 1] === "\\") continue;
		if (opening && at > 0 && /[\w$)\]]/.test(body[at - 1])) return true;
		opening = !opening;
	}
	return false;
}

/**
 * Code that lists or matches files by pattern, itself or through a module that expands patterns: only there (or in a command a started
 * process runs, where the shell expands it) a word with `*`, `?` or `[` is a path pattern and not, say, a regex.
 */
const LISTING_CALL_RE = /glob|fnmatch|readdir|listdir|scandir|walk|iterdir|opendir|minimatch|micromatch|picomatch|wildcard|shelljs|rimraf|copyfiles|["'`](?:del|cpy|cpx|trash|zx)["'`]|\bDir\s*\[|\bDir\.(?:children|entries|each_child|foreach)/i;

/** How a program body (a heredoc a shell, pwsh or an interpreter runs) is read: as shell commands, by the PowerShell reading, or as code. */
type ProgramLang = "shell" | "pwsh" | "code";

/**
 * A call in interpreter code that writes a file by name (Python, Node, Deno, Bun, Ruby, Perl, PHP). A method a string or a list also has
 * (`.replace(a, b)`, `.append(`, `.write(` on `sys.stdout`) is not one: a file handle writes only after an open this reader judges by its
 * mode. The ones that share a name with such a method are read apart (codeWrites): a one-argument `.replace(target)` is a path's, and a
 * bare `remove(`/`move(`/`copy(` is a write when the code imported it from `os` or `shutil`.
 */
const PROGRAM_WRITE_CALL_RE =
	/\b(?:write(?:File|FileSync|TextFile|TextFileSync|_text|_bytes)|append(?:File|FileSync)|createWriteStream|unlink(?:Sync)?|rm(?:Sync|dir|dirSync|tree)?|mkdir(?:Sync|s)?|makedirs|rename(?:Sync)?|copy(?:File|FileSync|file|tree|2)|cpSync|truncate(?:Sync)?|chmod(?:Sync)?|symlink(?:Sync|_to)?|hardlink_to|link_to|file_put_contents|removedirs|touch)\s*\(|\.cp\s*\(|\b(?:os|shutil)\.(?:remove|replace|move|copy|unlink)\s*\(|\b(?:File|IO|Dir|FileUtils|Deno|Bun)\.(?:write|delete|unlink|rename|rm|mv|cp|remove|create|truncate|mkdir|touch)\w*/;

/** What `os` and `shutil` export that writes: called by a bare name after `from os import remove` / `from shutil import move`, it writes. */
const OS_WRITE_NAMES = new Set(["remove", "unlink", "rename", "renames", "replace", "rmdir", "removedirs", "makedirs", "mkdir", "truncate", "chmod", "chown", "lchown", "symlink", "link", "utime", "mkfifo"]);
const SHUTIL_READ_NAMES = new Set(["which", "disk_usage", "get_terminal_size", "get_archive_formats", "get_unpack_formats", "Error", "SameFileError"]);

/**
 * True when the code calls a writer of `os` or `shutil` by a name it imported (`from os import remove`, `from shutil import move as mv`,
 * `from os import *`) or through a module alias (`import shutil as sh` then `sh.move(`).
 */
function importedWriterCalled(body: string): boolean {
	const names = new Set<string>();
	const writes = (mod: string, name: string): boolean => (mod === "os" ? OS_WRITE_NAMES.has(name) : !SHUTIL_READ_NAMES.has(name));
	for (const m of body.matchAll(/\bfrom\s+(os|shutil)\s+import\s+(\([^)]*\)|[^\n;#]+)/g)) {
		for (const part of m[2].replace(/[()\\]/g, " ").split(",")) {
			const im = /^\s*([A-Za-z_*]\w*|\*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part);
			if (im === null) continue;
			if (im[1] === "*") {
				for (const n of m[1] === "os" ? OS_WRITE_NAMES : ["move", "copy", "copy2", "copyfile", "copytree", "rmtree", "copymode", "copystat", "chown", "make_archive", "unpack_archive"]) names.add(n);
			} else if (writes(m[1], im[1])) names.add(im[2] ?? im[1]);
		}
	}
	// `import shutil as sh`, `import os as o, shutil as sh`
	for (const m of body.matchAll(/(?<![\w.])import\s+([^\n;#]+)/g)) {
		for (const part of m[1].split(",")) {
			const im = /^\s*(os|shutil)\s+as\s+([A-Za-z_]\w*)\s*$/.exec(part);
			if (im === null) continue;
			const writers = im[1] === "os" ? [...OS_WRITE_NAMES] : ["move", "copy", "copy2", "copyfile", "copytree", "rmtree"];
			if (new RegExp(String.raw`(?<![\w.])${im[2]}\.(?:${writers.join("|")})\s*\(`).test(body)) return true;
		}
	}
	// Node: `const { cp } = require("fs/promises")`, `import { cp as copy } from "node:fs"`
	for (const m of body.matchAll(/\{([^{}]*)\}\s*(?:=\s*require\(\s*|from\s+)['"](?:node:)?fs(?:\/promises)?['"]/g)) {
		for (const part of m[1].split(",")) {
			const im = /^\s*([A-Za-z_$][\w$]*)(?:\s*(?::|\bas\b)\s*([A-Za-z_$][\w$]*))?\s*$/.exec(part);
			if (im !== null && FS_WRITE_NAMES.has(im[1])) names.add(im[2] ?? im[1]);
		}
	}
	for (const n of names) if (new RegExp(String.raw`(?<![\w.$])${n.replace(/\$/g, "\\$")}\s*\(`).test(body)) return true;
	return false;
}

/** What Node's `fs` exports that writes, called by a name a destructuring import gave it. */
const FS_WRITE_NAMES = new Set(
	["cp", "rm", "rename", "unlink", "writeFile", "appendFile", "copyFile", "symlink", "link", "truncate", "mkdir", "rmdir", "utimes", "chmod", "chown", "lchown", "lutimes", "mkdtemp"].flatMap(
		(n) => [n, `${n}Sync`],
	),
);

/** The open call names (`open`, `io.open`, `fopen`, `fs.open(Sync)`, `File.open`, Perl `open`/`sysopen`) whose mode decides whether it writes. */
const PROGRAM_OPEN_CALL_RE = /\b(?:f|sys)?open(?:Sync)?\s*\(/g;

/**
 * The top-level arguments of the call whose `(` ends at `from`: quotes and nested brackets kept whole, cut at the closing `)`. A JavaScript
 * regular expression that starts an argument (`/'/g`, `/\)/g`, `/['"]/g`) is kept whole too; a comment (`# ...`, `// ...` or `/* ... *\/`
 * where an argument starts) is dropped, so a comma or quote inside it does not count.
 */
function codeCallArguments(text: string, from: number): string[] {
	const args: string[] = [];
	let cur = "";
	let depth = 0;
	for (let i = from; i < text.length && i < from + 4096; i++) {
		const ch = text[i];
		if (ch === "'" || ch === '"' || ch === "`") {
			// A quoted string ends at the first quote that no backslash escapes (`"a\"b"`).
			let stop = i + 1;
			while (stop < text.length && text[stop] !== ch) stop += text[stop] === "\\" ? 2 : 1;
			cur += text.slice(i, stop + 1);
			i = stop;
			continue;
		}
		// A Python comment (`this.#x` is a JavaScript private name, not one).
		if (ch === "#" && text[i - 1] !== "." && text[i - 1] !== "$") {
			const nl = text.indexOf("\n", i);
			i = (nl === -1 ? text.length : nl) - 1;
			continue;
		}
		if (ch === "/" && cur.trim() === "") {
			const next = text[i + 1];
			if (next === "/") {
				const nl = text.indexOf("\n", i);
				i = (nl === -1 ? text.length : nl) - 1;
				continue;
			}
			if (next === "*") {
				const end = text.indexOf("*/", i + 2);
				i = end === -1 ? text.length : end + 1;
				continue;
			}
			// A regular expression literal: to the `/` that no backslash escapes and no `[...]` class holds, then its flags.
			let stop = i + 1;
			let inClass = false;
			while (stop < text.length && text[stop] !== "\n" && (inClass || text[stop] !== "/")) {
				if (text[stop] === "\\") stop++;
				else if (text[stop] === "[") inClass = true;
				else if (text[stop] === "]") inClass = false;
				stop++;
			}
			while (stop + 1 < text.length && /[a-z]/.test(text[stop + 1])) stop++;
			cur += text.slice(i, stop + 1);
			i = stop;
			continue;
		}
		if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if (ch === ")" || ch === "]" || ch === "}") {
			if (depth === 0) break;
			depth--;
		} else if (ch === "," && depth === 0) {
			args.push(cur.trim());
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim() !== "") args.push(cur.trim());
	return args;
}

/**
 * Whether an open call's arguments make it write. The mode is the second argument (`open(p, "w")`, `fs.openSync(p, "a")`, Perl
 * `open(my $f, ">", p)`) or `mode=`, never the file name (`open("package.json")` reads). An object's open method (`Path(p).open("w")`)
 * takes the mode first, unless its first argument is a name (`zf.open("a.txt", "w")`). No mode reads. A mode that is not a literal
 * (`open(p, m)`, `Path(p).open(m)`) may write, unless it is a callback (`fs.open(p, cb)`) or only read flags (`os.O_RDONLY`).
 */
function openCallWrites(args: string[], kind: "call" | "method"): boolean {
	const modeWrites = (raw: string | undefined): boolean => {
		if (raw === undefined) return false;
		const text = raw.trim();
		const lit = /^(['"])(.*)\1$/s.exec(text);
		if (lit === null) {
			if (/=>|^(?:async\s+)?function\b|^lambda\b/.test(text) || /^(?:None|null|undefined|nil)$/.test(text)) return false;
			// Flags: a write flag anywhere writes (checked below for every argument); only literal read flags (`os.O_RDONLY | os.O_BINARY`)
			// read. A variable among them (`os.O_RDONLY | extra`) may hold a write flag.
			return !text.split("|").every((flag) => /^\s*(?:[A-Za-z_]\w*\.)*O_[A-Z_]+\s*$/.test(flag));
		}
		const mode = lit[2].trim();
		// Perl's two-argument form puts the mode in front of the name (`open(F, ">out.txt")`).
		if (/^\+?>/.test(mode) || mode.startsWith("+<")) return true;
		return /^[rwxabtsU+]{1,4}(?::\w*)?$/.test(mode) && /[wxa+]/.test(mode.split(":")[0]);
	};
	if (args.some((a) => /\bO_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)\b/.test(a))) return true;
	for (const a of args) {
		const kw = /^mode\s*=\s*([\s\S]+)$/.exec(a);
		if (kw !== null) return modeWrites(kw[1]);
	}
	const positional = args.filter((a) => !/^[A-Za-z_]\w*\s*=(?!=)/.test(a));
	if (kind === "call") return modeWrites(positional[1]);
	const first = positional[0]?.trim();
	const nameFirst = first !== undefined && /^(['"]).*\1$/s.test(first) && !/^(['"])[rwxabtsU+<>]{1,4}(?::\w*)?\1$/.test(first);
	return modeWrites(nameFirst ? positional[1] : positional[0]);
}

/** True when interpreter code writes a file by name: a write call, a path's `.replace(target)`, an imported `os`/`shutil` writer, or an open whose mode writes. */
function codeWrites(body: string): boolean {
	if (PROGRAM_WRITE_CALL_RE.test(body) || importedWriterCalled(body)) return true;
	if (pathReplaceCalled(body)) return true;
	for (const m of body.matchAll(PROGRAM_OPEN_CALL_RE)) {
		const at = m.index ?? 0;
		if (openCallWrites(codeCallArguments(body, at + m[0].length), openKind(body, at))) return true;
	}
	return false;
}

/**
 * True when Python code that uses pathlib calls a path's `.replace(target)`: one argument, a path (`"README.md"`, `str(q)`, `q`,
 * `Path.home() / ...`) or `target=`. `str.replace(old, new)` and JavaScript's take two; `datetime.replace(microsecond=0)` takes keywords,
 * `df.replace({1: 10})` a dict, and code without pathlib has no path to replace.
 */
function pathReplaceCalled(body: string): boolean {
	if (!/\bpathlib\b|\b(?:Pure)?(?:Posix|Windows)?Path\b/.test(body)) return false;
	for (const m of body.matchAll(/\.replace\s*\(/g)) {
		const args = codeCallArguments(body, (m.index ?? 0) + m[0].length);
		if (args.length !== 1) continue;
		const arg = args[0];
		if (/^[A-Za-z_]\w*\s*=(?!=)/.test(arg) && !/^target\s*=(?!=)/.test(arg)) continue;
		if (/^[{\d/-]/.test(arg)) continue;
		return true;
	}
	return false;
}

/** Modules whose `open` takes the file name first (`io.open(p, "w")`, `fs.open(p, "w")`, `File.open(p, "w")`). */
const OPEN_MODULES = new Set(["os", "io", "fs", "fsp", "fsPromises", "promises", "codecs", "gzip", "bz2", "lzma", "tarfile", "zipfile", "File", "IO", "Deno", "webbrowser"]);

/** How an open call takes its mode: `call` (a function or a module's: name first) or `method` (an object's: `Path(p).open("w")`, `p.open(m)`). */
function openKind(body: string, at: number): "call" | "method" {
	if (at === 0 || body[at - 1] !== ".") return "call";
	const before = body.slice(Math.max(0, at - 96), at - 1);
	// `require("fs").open(...)`, `require("node:fs/promises").open(...)` are the module's.
	if (/\brequire\(\s*['"][^'"]*['"]\s*\)(?:\.promises)?$/.test(before)) return "call";
	if (before.endsWith(")")) return "method";
	const word = /([A-Za-z_]\w*)$/.exec(before)?.[1];
	return word !== undefined && OPEN_MODULES.has(word) ? "call" : "method";
}

/** The ways interpreter code names the home folder: `os.path.expanduser("~")`, `os.homedir()`, `Path.home()`, `$HOME` read from the environment. */
const CODE_HOME_RE =
	/\bos\.path\.expanduser\(\s*['"]~['"]\s*\)|\b(?:require\(\s*['"](?:node:)?os['"]\s*\)\.|os\.)?homedir\(\s*\)|\b(?:pathlib\.)?Path\.home\(\s*\)|\bos\.environ(?:\[\s*['"](?:HOME|USERPROFILE)['"]\s*\]|\.get\(\s*['"](?:HOME|USERPROFILE)['"]\s*(?:,[^()\n]*)?\))|\bos\.getenv\(\s*['"](?:HOME|USERPROFILE)['"]\s*(?:,[^()\n]*)?\)|\bprocess\.env(?:\.(?:HOME|USERPROFILE)\b|\[\s*['"](?:HOME|USERPROFILE)['"]\s*\])|\b(?:pathlib\.)?Path\(\s*['"]~['"]\s*\)(?:\.expanduser\(\s*\))?|\bDir\.home\b|\bENV\[\s*['"](?:HOME|USERPROFILE)['"]\s*\]|\$ENV\{\s*['"]?(?:HOME|USERPROFILE)['"]?\s*\}|\bDeno\.env\.get\(\s*['"](?:HOME|USERPROFILE)['"]\s*(?:,[^()\n]*)?\)/g;

/**
 * Interpreter code with its home-built paths spelled as one `~/...` word, the way the spelling reader knows them: the home expression
 * (CODE_HOME_RE; with a fallback, `os.getenv("HOME", "")`, `process.env.HOME || process.env.USERPROFILE`; or a name it was assigned to,
 * `home = os.path.expanduser("~")`) joined with the strings after it by `os.path.join`/`path.join`/`path.resolve`/`File.join`, a
 * several-argument `Path(home, "a", "b")`, `/` (pathlib), `.joinpath(...)`, `+`, a JavaScript template `${...}` or a Python f-string `{...}`.
 * A `"~/x"` literal (`os.path.expanduser("~/x")`, `Path("~/x").expanduser()`) is already one.
 */
function codeHomeSpelled(body: string): string {
	let t = body;
	/**
	 * The home expressions, and a fallback (`process.env.HOME || process.env.USERPROFILE`, `HOME or ""`), become `"~"` until nothing changes:
	 * `Path(os.path.expanduser("~"))` is `Path("~")` after one pass and the home after the next.
	 */
	const homeExpressions = (): void => {
		for (let n = 0; n < 8; n++) {
			const next = t.replace(CODE_HOME_RE, '"~"').replace(/"~"\s*(?:\|\||\?\?|\bor\b)\s*(?:"~"|(['"])[^'"\n]*\1)/g, '"~"');
			if (next === t) break;
			t = next;
		}
	};
	homeExpressions();
	// A name the home was assigned to (`home = os.path.expanduser("~")  # comment`, `const home = require("os").homedir(), p = ...`) is the
	// home where it is read, and again after that (`home = Path(os.getenv("HOME") or ...)`, `Path(home) / ...` is `Path("~") / ...`).
	const homeNames = new Set<string>();
	for (let round = 0; round < 3; round++) {
		const before = homeNames.size;
		for (const m of t.matchAll(/(?<![\w.$])([A-Za-z_$][\w$]*)\s*(?::\s*[\w.[\]]+\s*)?=\s*"~"(?=\s*(?:[,;)\n#]|\/\/|$))/g)) {
			if (homeNames.size >= 8) break;
			homeNames.add(m[1]);
		}
		if (homeNames.size === before) break;
		for (const name of homeNames) t = t.replace(new RegExp(String.raw`(?<![\w.$'"/\\])${name.replace(/\$/g, "\\$")}(?![\w$])(?!\s*(?::\s*[\w.[\]]+\s*)?=(?!=))`, "g"), '"~"');
		homeExpressions();
	}
	// A template's or an f-string's home (`${os.homedir()}`, `f"{Path.home()}/..."`, `f"{home}/..."`) is the home.
	t = t.replace(/\$?\{[^{}\n]*"~"\s*\}/g, "~");
	const head = String.raw`(?<hq>['"])(?<h>~[^'"\n]*)\k<hq>`;
	const str = String.raw`(?<sq>['"])(?<s>[^'"\n]*)\k<sq>`;
	const join = (a: string, b: string): string => (b === "" ? a : `${a.replace(/[\\/]+$/, "")}/${b.replace(/^[\\/]+/, "")}`);
	const rules: Array<[RegExp, (g: Record<string, string>) => string]> = [
		// join(~, "a", ...), resolve(~, "a"), joinpath(~, "a"), Path(~, "a", ...)
		[new RegExp(String.raw`\b(?<fn>join|resolve|joinpath|(?:Pure)?(?:Posix|Windows)?Path)\(\s*${head}\s*,\s*${str}`), (g) => `${g.fn}("${join(g.h, g.s)}"`],
		// ~ / "a" (pathlib)
		[new RegExp(String.raw`${head}\s*\/\s*${str}`), (g) => `"${join(g.h, g.s)}"`],
		// ~.joinpath("a", ...)
		[new RegExp(String.raw`${head}\s*\.\s*joinpath\(\s*${str}\s*,?`), (g) => `"${join(g.h, g.s)}".joinpath(`],
		// ~ + "/a"
		[new RegExp(String.raw`${head}\s*\+\s*${str}`), (g) => `"${g.h}${g.s}"`],
	];
	for (let n = 0; n < 64; n++) {
		let changed = false;
		for (const [re, to] of rules) {
			const m = re.exec(t);
			if (m === null || m.groups === undefined) continue;
			t = t.slice(0, m.index) + to(m.groups) + t.slice(m.index + m[0].length);
			changed = true;
		}
		if (!changed) break;
	}
	return t;
}

/** How a script file run directly (`./s.sh`) is read: by its `#!` line, else its extension, else as a shell script. */
function scriptLang(body: string, name: string): ProgramLang {
	const first = body.split(/\r?\n/, 1)[0] ?? "";
	const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(first);
	let prog = "";
	if (shebang !== null) prog = baseName(/(?:^|\/)env$/.test(shebang[1]) ? (shebang[2] ?? "") : shebang[1]);
	if (prog === "") prog = /\.([A-Za-z0-9]+)$/.exec(name)?.[1] ?? "";
	if (/^(?:pwsh|powershell|ps1)$/i.test(prog)) return "pwsh";
	if (/^(?:python[\d.]*|py|node|js|mjs|cjs|ts|ruby|rb|perl|pl|php|deno|bun)$/i.test(prog)) return "code";
	return "shell";
}

/** True for a word that can be a plain operand (not a flag or assignment). */
function isOperandText(t: string): boolean {
	return t !== "" && t !== "-" && t !== "--" && !t.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t);
}

/** Non-flag operands after the command word (env assignments dropped). */
function operandTexts(commandWords: BashWord[]): string[] {
	return commandWords.slice(1).map((w) => w.text).filter(isOperandText);
}

/** Operands from the parsed words plus the raw-recovered words (Windows paths). */
function allOperandTexts(v: SegmentVisit): string[] {
	const rawWords = rawWordTexts(segmentHeadRaw(v.segment));
	// The command word is not always the first word: `xargs rm`, `sudo rm` have a wrapper in front of it.
	const at = rawWords.findIndex((w) => baseName(w) === v.base);
	const raw = rawWords.slice(at === -1 ? 1 : at + 1).filter(isOperandText);
	return [...new Set([...operandTexts(v.commandWords), ...raw])];
}

/** Options that name the project folder, by package manager. */
const INSTALL_DIR_OPTIONS: Record<string, string[]> = { npm: ["--prefix", "-C"], pnpm: ["--prefix", "--dir", "-C"], yarn: ["--prefix", "--cwd"] };

/** True for install-like package-manager invocations that write into their project dir. */
function isInstallLike(base: string, args: string[]): boolean {
	// `npm --prefix x install`: options may stand in front of the command.
	let at = 0;
	while (INSTALL_DIR_OPTIONS[base] !== undefined && args[at]?.startsWith("-")) {
		if (args[at] === "-g" || args[at] === "--global") return false;
		at += INSTALL_DIR_OPTIONS[base].includes(args[at]) ? 2 : 1;
	}
	const sub = args[at] ?? "";
	if (base === "npm" || base === "pnpm") {
		return ["install", "i", "ci", "add", "remove", "uninstall", "update", "upgrade"].includes(sub);
	}
	if (base === "yarn") {
		return args.length === 0 || ["install", "add", "remove", "upgrade"].includes(sub);
	}
	if (base === "pip" || base === "pip3") return sub === "install" || sub === "uninstall";
	if (base === "flutter" || base === "dart") {
		return sub === "pub" && ["get", "add", "remove", "upgrade", "downgrade"].includes(args[1] ?? "");
	}
	return false;
}

export type CandidateResolver = (raw: string, dir: string) => string;

/** What counts as a guarded write target for findBashWriteTarget. */
interface BashWriteMatcher {
	/** True when an absolute resolved path is a guarded target. */
	matchesAbs: (abs: string) => boolean;
	/** Display label when raw text the reader cannot follow names a guarded target. `gaveUp`: the reader stopped at a limit, so nothing else looks at the rest. */
	rawInterpreterHit: (rawNorm: string, gaveUp?: boolean) => string | undefined;
	/** A mention of the target in text is no hit by itself (`LiveTargetExtras.ignoreMentions`). */
	ignoreMentions?: boolean;
	/** Label for a relative target whose base directory is unknown (fail closed where the name alone decides). */
	matchesUnknownDir?: (raw: string) => string | undefined;
	/** True when an absolute PowerShell wildcard path (`/` separators) may name a guarded target. */
	matchesWildcard?: (pattern: string) => boolean;
	/** The last folder name of the guarded folder (lower case): a word that has it as a path component may name the folder. */
	guardedFolderName?: () => string;
	/** Like matchesAbs, by the text of the path only (no file system look-up): where a word resolves to when it is read from a folder. */
	matchesLexical?: (abs: string) => boolean;
	/**
	 * True when an absolute resolved path is the guarded root or a folder above it (deleting or moving it takes the root with it).
	 * Only the writers that delete or move (`rm`, `mv` source, `find -delete`, ...) ask; `touch`, `mkdir`, `cp` into a parent do not.
	 */
	coversRoot?: (abs: string) => boolean;
	/** Optional: a wildcard path (`/home/*`) may stand for a folder that is the guarded root or above it. */
	coversWildcard?: (pattern: string) => boolean;
	/** Optional: some absolute path in the raw text of a deleting command the reader could not follow is the guarded root or a folder above it. */
	rawCoversHit?: (rawNorm: string) => string | undefined;
	/**
	 * Judge git's own work-tree writes too (live checkout only, spec F16): a git
	 * invocation whose work tree or git dir is a guarded target counts as a
	 * write unless it is on the live allow list (see liveGitWriteTarget).
	 */
	gitWorkTree?: boolean;
}

/** How findBashWriteTarget was entered: from the PowerShell reader (no second PowerShell pass) or a git alias body. */
interface BashScanOptions {
	/** An environment change came earlier in the same command line (PowerShell `$env:`, ...). */
	envTouched?: boolean;
	/** Do not read the command as PowerShell as well (it already is a PowerShell reading, or a sh alias body). */
	noPowerShell?: boolean;
	/** The command starts in an unknown directory. */
	unknownStart?: boolean;
	/** How many commands deep this reading is (a command run by `xargs`, `parallel` or `find -exec` is read again). */
	depth?: number;
	/** Readings left for the commands a command runs (shared by all of one command's readings; spent, the rest is read as text). */
	budget?: { left: number; until: number };
	/** The command lines already read in a folder (shared like the budget). */
	seen?: Set<string>;
	/** Another program runs the command (a shell, `xargs`, `find -exec`, a `!` alias), or bash fills something into the PowerShell code it stands in: see SegmentVisit. */
	nested?: boolean;
	/** A second reading of a whole command (brace lists spelled out, no branch of a `case` taken): it starts no further one. */
	again?: boolean;
}

/** Variables that move git's work tree, git dir, index or object store. Always tracked across a line, whatever the cap. Names are upper-case: Windows reads environment names without case. */
const GIT_PATH_ENV_NAMES: ReadonlySet<string> = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]);

/** Words of a segment that only sets or unsets shell variables, and the ENV_CHANGE_WORDS that may do no more than that. */
const VARIABLE_ONLY_WORDS = new Set(["export", "declare", "typeset", "readonly", "local", "unset"]);

/**
 * True when a segment's words only set, export or unset shell variables that git never reads (issue #283): a bare
 * `E=<dir>` sets a variable no child process sees, and `export E=<dir>` one that git does not look at, so a later
 * `git -C <live> status > $E/x` stays a read. Every word must be a plain `NAME=value` or `NAME`: an option (`export -f`,
 * `declare -n`, `unset -f`) or any other word, and every name in GIT_REACHED_ENV_RE, still counts as an environment change.
 */
function setsOnlyShellVariables(words: string[]): boolean {
	if (words.length === 0) return false;
	for (const w of words) {
		const name = splitAssignment(w)?.name ?? (/^[A-Za-z_][A-Za-z0-9_]*$/.test(w) ? w : undefined);
		if (name === undefined || GIT_REACHED_ENV_RE.test(name)) return false;
	}
	return true;
}

/** `NAME+=value` at the start of a word: bash appends to a variable, and the shared parser only knows `NAME=value` as an assignment word. */
const APPEND_ASSIGNMENT_RE = /(^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)\+=/g;

/** Most assignments tracked across one line; hostile input cannot grow the map without bound. */
const MAX_LINE_ENV = 256;

/** Bash words that change the environment of later commands in the same line. */
const ENV_CHANGE_WORDS = new Set(["export", "declare", "typeset", "readonly", "local", "set", "unset", "source", ".", "setx"]);

/** The home-folder spellings a PowerShell script uses (`~`, `$HOME`, `$env:USERPROFILE`, `%USERPROFILE%`). */
const HOME_SPELLING_RE = /^(?:~|\$\{?home\}?|\$\{?env:(?:userprofile|home)\}?|%(?:userprofile|home)%)(?=$|[\\/])/i;

/** Most distinct words one text is split into, file system look-ups one scan spends on path words, and word-by-folder tests it spends on patterns. */
const MAX_SPELLING_WORDS = 20000;
const MAX_SPELLING_LOOKUPS = 150;
const MAX_SPELLING_PATTERN_TESTS = 10000;

/** A word of a script text that has the guarded folder's name as a whole path component: `word` is the label, `path` the word as a path (`FileSystem::` taken off). */
interface NameWord {
	word: string;
	path: string;
}

/** What reading a script text for the guarded folder found, independent of the folder PowerShell runs in. */
interface SpellingScan {
	/**
	 * Words with the folder's name that name it whatever folder the script is in: an absolute path (judged by where it is) and a path that
	 * reaches the name through `..` or a variable (`../x`, `$p/x`, `${env:X}/x`, `$(Get-Location)/x`), which starts at a folder only known when it runs.
	 */
	names: NameWord[];
	/** Words that start with the folder's name (`x`, `x/a`, `./x/a`): relative to the folder the script is in, so they name it only from its parent folder. */
	localNames: NameWord[];
	/** True when the text moves the folder it runs in (`cd`, `Set-Location`, `pushd`, `SetCurrentDirectory`, `-WorkingDirectory`): a word relative to it then counts by its name. */
	changesFolder: boolean;
	/** Words with a pattern character: a pattern may name the folder from where PowerShell is (`xiegent-a*`, `[x]iegent-agy`, `*`/x). */
	globWords: string[];
	/** The glob words that stand on their own at least once, not only glued to a group as in a regex (see gluedToGroup). */
	standingGlobs: Set<string>;
	/** Words that look like paths (a slash or `..`): each may be a link to the guarded folder, which only a file system look-up shows. */
	pathWords: string[];
}

/** What one scan of the guard keeps between the `| pwsh` words and unknown writes of one line. */
interface SpellingMemo {
	byText: Map<string, SpellingScan>;
	/** The answer for each text and (folders) already judged. By text first: the same long text comes again and again, and a key made from it would be read as a whole each time. */
	answers: Map<string, Map<string, string | undefined>>;
	/** A prefix resolved from a folder, once. */
	resolved: Map<string, string>;
	lookups: number;
	/** Look-ups spent on words that start with the folder's name (their own bound: past it the name decides). */
	nameLookups: number;
	patternTests: number;
}

function newSpellingMemo(): SpellingMemo {
	return { byText: new Map(), answers: new Map(), resolved: new Map(), lookups: 0, nameLookups: 0, patternTests: 0 };
}

/** A command that moves the folder a script runs in (or starts a program in another one), in either shell's spelling. */
const FOLDER_CHANGE_RE = /(?<![\w$.:/\\-])(?:cd|chdir|sl|set-location|pushd|push-location|popd|pop-location)(?![\w/\\-])|setcurrentdirectory|currentdirectory\s*=|(?<![\w-])-(?:workingdirectory|wd)(?![\w-])/i;

/**
 * How a relative word with the folder's name as a whole component (`/` separators, lower case) may reach the folder:
 * - "anywhere": a `..` or a variable (`$p`, `${env:X}`, `$(...)`, `%X%`, `~user`) comes before the name: it starts at a folder only known when it runs;
 * - "local": the name comes first (`x`, `x/a`, `./x/a`): relative to the folder the script runs in;
 * - undefined: a plain name comes first (`owner/x`, `https://host/owner/x`, `a/b/x`, the sed program `s#a/x/b#c#`): a repository slug, a URL,
 *   a longer relative path or program text, which names the folder only when it resolves into it (the path-word look-up decides).
 */
function nameWordReach(lowerPath: string, folderName: string): "anywhere" | "local" | undefined {
	const comps = lowerPath.split("/");
	const at = comps.indexOf(folderName);
	if (at === -1) return undefined;
	const before = comps.slice(0, at).filter((c) => c !== "" && c !== ".");
	if (before.includes("..")) return "anywhere";
	if (before.length === 0) return "local";
	return /^(?:[$%~]|@\()/.test(before[0]) ? "anywhere" : undefined;
}

/** Most `Join-Path` / `[IO.Path]::Combine` calls one text is read for, and most arguments one call is read with. */
const MAX_JOIN_CALLS = 200;
const MAX_JOIN_ARGS = 64;

/** One argument of a path-building call as a path part: a group, a substitution or a text with blanks is a folder only known when it runs (`$_`). */
function joinPart(arg: string): string {
	const a = arg.trim();
	return a === "" || /\s/.test(a) || /^[@$]?\(/.test(a) ? "$_" : a;
}

/**
 * The arguments of the call whose arguments start at `from` in `text` (quotes already taken out), and where they end: at a `;`, `|`, `&` or
 * line break outside parentheses, or at the `)` that closes a parenthesis opened before `from` (`(Join-Path a b)`, `Combine(a, b)`).
 * A parenthesised group is one argument. Blanks separate the arguments of `Join-Path`, commas those of `Combine`.
 */
function callArguments(text: string, from: number, byComma: boolean): string[] {
	const args: string[] = [];
	let cur = "";
	let depth = 0;
	const flush = (): void => {
		const a = cur.trim();
		if (a !== "") args.push(a);
		cur = "";
	};
	for (let i = from; i < text.length && args.length < MAX_JOIN_ARGS; i++) {
		const ch = text[i];
		if (ch === "(") depth++;
		else if (ch === ")") {
			if (depth === 0) break;
			depth--;
		} else if (depth === 0 && (ch === ";" || ch === "|" || ch === "&" || ch === "\n")) break;
		else if (depth === 0 && (byComma ? ch === "," : /\s/.test(ch))) {
			flush();
			continue;
		}
		cur += ch;
	}
	flush();
	return args;
}

/**
 * The paths a `Join-Path` call with these arguments builds: `-Path` (or the first positional argument; each of its comma items) joined with
 * `-ChildPath` (the second) and `-AdditionalChildPath` (the rest), the parameter names in any order and shortened (`-P`, `-C`, `-Ch`, `-Path:x`).
 */
function joinPathPaths(args: string[]): string[] {
	let base: string | undefined;
	let child: string | undefined;
	const more: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const named = /^-([A-Za-z]+)(?::(.*))?$/s.exec(args[i]);
		if (named !== null) {
			const n = named[1].toLowerCase();
			const value = (): string => (named[2] !== undefined ? named[2] : (args[++i] ?? ""));
			if ("path".startsWith(n) || (n.length >= 2 && "pspath".startsWith(n))) base = value();
			else if (n.length >= 2 && "credential".startsWith(n)) value();
			else if ("childpath".startsWith(n)) child = value();
			else if ("additionalchildpath".startsWith(n)) more.push(...value().split(","));
			// `-Resolve` and the common switches take no value.
			continue;
		}
		if (base === undefined) base = args[i];
		else if (child === undefined) child = args[i];
		else more.push(...args[i].split(","));
	}
	if (base === undefined) return [];
	const rest = [child ?? "", ...more].filter((p) => p.trim() !== "").map(joinPart);
	return base.split(",").map((b) => [joinPart(b), ...rest].join("/"));
}

/** The path `[IO.Path]::Combine(...)` / `::Join(...)` builds from its arguments: a rooted part starts the path over for `Combine`. */
function combinedPath(args: string[], combine: boolean): string | undefined {
	let parts: string[] = [];
	for (const a of args) {
		const p = joinPart(a);
		if (combine && isRootedPath(p.replace(/\\/g, "/"))) parts = [p];
		else parts.push(p);
	}
	return parts.length > 0 ? parts.join("/") : undefined;
}

/**
 * The paths that `Join-Path` and `[IO.Path]::Combine` / `::Join` calls in a text (quotes taken out) build, as one text of paths (`""` when
 * there is none): `Join-Path ${env:X} q xiegent-agy a` is `${env:X}/q/xiegent-agy/a`, whose start is only known when it runs. A call inside
 * another call's arguments is read too; a parenthesised argument stands for a folder known only when it runs.
 */
function joinedPathsRead(text: string): string {
	const re = /\bjoin-path\b|\bpath\]::(combine|join)\(/gi;
	const paths: string[] = [];
	let calls = 0;
	for (let m = re.exec(text); m !== null && calls < MAX_JOIN_CALLS; m = re.exec(text)) {
		calls++;
		const from = m.index + m[0].length;
		if (m[1] === undefined) paths.push(...joinPathPaths(callArguments(text, from, false)));
		else {
			const p = combinedPath(callArguments(text, from, true), m[1].toLowerCase() === "combine");
			if (p !== undefined) paths.push(p);
		}
	}
	return paths.join(" ");
}

/**
 * What the shell that starts the pwsh hands it: bash takes a backslash away from the character after it, and PowerShell takes out its own
 * escapes: a backtick, quotes, and a substitution that gives nothing (`$()`, `$('')`, `$(@())`, `${...}`, `@()`).
 */
function bashUnescaped(text: string): string {
	// A Windows drive path keeps its backslashes (they are separators here, and bash would only see them in text the guard had expanded).
	return text.replace(/(^|[^A-Za-z0-9_])([A-Za-z]:\\[^\s'"`;|&<>]*)/g, (_m, pre: string, p: string) => pre + p.replace(/\\/g, "/")).replace(/\\([\s\S])/g, "$1");
}
function powershellUnescaped(text: string): string {
	let t = text;
	for (let i = 0; i < 4; i++) {
		const next = t.replace(/\$\((?:[\s'"@()]*)\)|\$\{[^}]*\}|@\(\s*\)/g, "");
		if (next === t) break;
		t = next;
	}
	return t.replace(/[`'"]/g, "");
}

/** How far back gluedToGroup looks for the bracket that opens a group. */
const MAX_GROUP_CHARS = 400;

/**
 * True when the word at `at` is a `.*` right behind a bracket of a regex group: `(.*?)`, `(a|b).*`. The character in front of the opening
 * bracket tells a group from a path pattern: `=(` is an array, and `@(`, `!(`, `?(`, `*(` and `+(` are the extended globs of a shell (the last
 * three also follow a regex as quantifiers: those stay patterns). A group with a quote, an escaped bracket or a class (`[`, `]`) in it may
 * hide the right bracket, and one with no opening bracket in reach is none.
 */
function gluedToGroup(text: string, at: number): boolean {
	if (!text.startsWith(".*", at)) return false;
	let open = at - 1;
	if (text[open] === ")") {
		let depth = 0;
		for (const end = Math.max(0, at - MAX_GROUP_CHARS); open >= end; open--) {
			if (text[open] === ")") depth++;
			else if (text[open] === "(" && --depth === 0) break;
		}
		if (depth !== 0 || /["'`[\]]|\\[()]/.test(text.slice(open, at))) return false;
	}
	return text[open] === "(" && !/[=@!?*+\\]/.test(text[open - 1] ?? "");
}

/** The words of a script text. A word that holds the folder's name as a path component is kept whatever the limits on the other lists. */
function scanSpellings(text: string, folderName: string): SpellingScan {
	const home = homedir().replace(/\\/g, "/");
	const scan: SpellingScan = { names: [], localNames: [], changesFolder: false, globWords: [], standingGlobs: new Set(), pathWords: [] };
	const seen = new Set<string>();
	const unescaped = [powershellUnescaped(text), bashUnescaped(text), powershellUnescaped(bashUnescaped(text))];
	// The paths `Join-Path` and `Path.Combine` build are read too: `Join-Path $env:X xiegent-agy/a` is `$env:X/xiegent-agy/a`, whose start is only
	// known when it runs. Read from the unescaped texts and from the texts with only the quotes taken out, which keep a `${env:X}` variable.
	const quoteless = [text, bashUnescaped(text)].map((r) => r.replace(/[`'"]/g, ""));
	const joined = [...new Set([...unescaped, ...quoteless].map(joinedPathsRead))].filter((r) => r !== "");
	const readings = [text, ...unescaped, ...joined];
	scan.changesFolder = readings.some((r) => FOLDER_CHANGE_RE.test(r));
	// Each reading is split twice: at the syntax characters of PowerShell too, and only at spaces, quotes and operators (a variable or a
	// substitution stays in front of the name: `${env:X}/name`, `$(Get-Location)/name`, which is not an absolute path).
	const splits = (reading: string): RegExpExecArray[] => [...reading.matchAll(/[^\s'"`;|&(){}<>,=]+/g), ...reading.matchAll(/[^\s'"`;|&<>,=]+/g)];
	for (const reading of readings) {
		for (const { 0: piece, index } of splits(reading)) {
			// A syntax character in front of an absolute path (`(`, `@(`, `.Add(`, `-Path:`) is not part of the word: `Test-Path("C:/x/wt/a")` names an absolute path.
			const word = piece
				.replace(/\\/g, "/")
				.replace(/^(?:-[A-Za-z]+:)?(?:[^\s%~/]*[({[@])?(?=[A-Za-z]:\/|\/|~\/|\$\{?(?:home|env:(?:userprofile|home))\}?\/)/i, "")
				.replace(HOME_SPELLING_RE, home);
			if (/[*?[]/.test(word) && !gluedToGroup(reading, index)) scan.standingGlobs.add(word);
			if (seen.has(word)) continue;
			seen.add(word);
			// `FileSystem::name` is the same name; the name check is cheap and has no limit, the lists below do.
			const bare = word.replace(/^(?:microsoft\.powershell\.core\/)?filesystem::/i, "");
			if (folderName !== "" && bare.toLowerCase().split("/").includes(folderName)) {
				// An absolute path is judged by where it is; a relative one by how it reaches the name (a slug or program text does not).
				const reach = isRootedPath(bare) ? "anywhere" : nameWordReach(bare.toLowerCase(), folderName);
				if (reach === "anywhere") scan.names.push({ word, path: bare });
				else if (reach === "local") scan.localNames.push({ word, path: bare });
			}
			if (piece.length > 4096 || seen.size > MAX_SPELLING_WORDS) continue;
			if (/[*?[]/.test(word)) scan.globWords.push(word);
			else if (word.includes("/") || word === "..") scan.pathWords.push(word);
		}
	}
	return scan;
}

/**
 * The first word of `text` that names the guarded folder, or something in it, from any of `dirs` (where the pwsh runs; `[]` or `""` is a
 * folder that is not known): a spelling the raw-text match for absolute paths cannot see. For a script that reaches a PowerShell by stdin (the
 * line in front of the pipe), and for a write whose target the reader cannot name. Four things count, each read from every folder:
 * - a word with the folder's name as a path component: an absolute one when it is inside the folder (a worktree whose path holds the same
 *   name is not the folder); one that reaches the name through `..` or a variable whatever folder the script is in; one that starts with the
 *   name when it resolves into the folder from where the script runs, or by the name alone when that folder is not known or the script moves
 *   its folder itself (`Set-Location`). A plain name in front (`owner/name`, a URL, `s#a/name/b#c#`) is a slug or text: only a look-up counts;
 * - a pattern word that may name the folder (the test the direct form gets, with each prefix resolved once per folder);
 * - a path word that a file system look-up resolves into it (a link).
 * `foldersFollowed`: the reader followed the folder changes of this text (it parsed the line: an unknown write target, a write-ish call), so a
 * folder change spelled in it does not make the words that start with the name count by the name.
 * Every part is bounded (distinct words, look-ups, pattern tests), and the answer for the same folders and text is kept.
 */
function stdinSpellingHit(memo: SpellingMemo, text: string, dirs: string[], matcher: BashWriteMatcher, resolve: CandidateResolver, foldersFollowed = false, patterns: boolean | "standing" = true): string | undefined {
	const folders = [...new Set(dirs.length === 0 ? [""] : dirs)];
	const key = `${foldersFollowed ? "f" : "s"}${patterns === "standing" ? "g" : patterns ? "p" : ""}\u0001${folders.join("\0")}`;
	let answers = memo.answers.get(text);
	if (answers === undefined) memo.answers.set(text, (answers = new Map()));
	if (answers.has(key)) return answers.get(key);
	let scan = memo.byText.get(text);
	if (scan === undefined) {
		scan = scanSpellings(text, matcher.guardedFolderName?.() ?? "");
		memo.byText.set(text, scan);
	}
	const memoResolve: CandidateResolver = (raw, dir) => {
		const at = `${dir}\0${raw}`;
		let abs = memo.resolved.get(at);
		if (abs === undefined) {
			abs = resolve(raw, dir);
			memo.resolved.set(at, abs);
		}
		return abs;
	};
	const hit = ((): string | undefined => {
		for (const dir of folders) {
			for (const { word, path: p } of scan.names) {
				// An absolute path is judged by where it is (a worktree whose path holds the same name is not the folder), whatever folder the
				// script is in; a path through `..` or a variable counts whatever folder that is: a variable can hold the parent.
				if (!isRootedPath(p)) return word;
				const abs = resolveCandidatePath(p, dir);
				if (abs !== "" && (matcher.matchesLexical ?? matcher.matchesAbs)(abs)) return word;
			}
			// A word that starts with the name is relative to the folder the script is in. Not known, or moved by the script itself
			// (`Set-Location <parent>; Remove-Item xiegent-agy/x`): the name decides. Otherwise it names the folder only from its parent
			// folder (a name in a commit message or a `Write-Host` text run in a worktree does not). Past its look-up bound the name decides.
			const byName = dir === "" || (!foldersFollowed && scan.changesFolder);
			for (const { word, path: p } of scan.localNames) {
				if (byName || memo.nameLookups >= MAX_SPELLING_LOOKUPS) return word;
				memo.nameLookups++;
				const abs = memoResolve(p, dir);
				if (abs !== "" && matcher.matchesAbs(abs)) return word;
			}
			if (dir === "") continue;
			if (patterns) {
				if ((memo.patternTests += scan.globWords.length) > MAX_SPELLING_PATTERN_TESTS) return "(script too large to check: run it from a worktree)";
				for (const word of scan.globWords) {
					if (patterns === "standing" && !scan.standingGlobs.has(word)) continue;
					if (wildcardTargetOf(word, dir, matcher, memoResolve) !== undefined) return word;
				}
			}
			for (const word of scan.pathWords) {
				if (memo.lookups >= MAX_SPELLING_LOOKUPS) break;
				memo.lookups++;
				const abs = resolve(word, dir);
				if (abs !== "" && matcher.matchesAbs(abs)) return word;
			}
		}
		return undefined;
	})();
	answers.set(key, hit);
	return hit;
}

/** The folder a `pwsh -WorkingDirectory <dir>` starts in, resolved from `cwd`; none when the option is absent. */
function pwshWorkingDirs(args: string[], cwd: string, resolve: CandidateResolver): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const m = /^[-/]([A-Za-z]+)(?::(.*))?$/s.exec(args[i]);
		if (m === null) continue;
		const name = m[1].toLowerCase();
		if (name !== "wd" && !(name.length >= 2 && "workingdirectory".startsWith(name))) continue;
		const value = m[2] !== undefined ? m[2] : args[i + 1];
		if (value === undefined || value === "") continue;
		const abs = resolve(value, cwd);
		if (abs !== "") out.push(abs);
	}
	return out;
}

/** `$HOME/x`, `${HOME}/x`, `$USERPROFILE\x`, `%USERPROFILE%\x` and `$PWD` spelled the way the shell expands them (the PowerShell reading knows them; the bash one did not). */
function homeSpelled(raw: string): string {
	return raw.replace(/^(?:\$\{?(?:HOME|USERPROFILE)\}?|%USERPROFILE%)(?=$|[\\/])/i, "~").replace(/^\$\{?PWD\}?(?=$|[\\/])/, ".");
}

/** Words of a compound command that stand in front of a command and change nothing for it. */
const COMMAND_OPENERS = new Set(["do", "then", "else", "elif", "if", "while", "until", "{", "(", "!"]);
/** True with an assignment or a program like `sudo` and `env` in front of the command. */
function hasWrapper(v: SegmentVisit): boolean {
	return v.words.slice(0, v.words.length - v.commandWords.length).some((w) => !COMMAND_OPENERS.has(w.text));
}

/** `inside` of findBashWriteTarget: a guarded target named by a path word run in `dir`, or undefined. */
function guardedTargetOf(raw: string, dir: string, matcher: BashWriteMatcher, resolve: CandidateResolver): string | undefined {
	if (dir === "" && !isRootedPath(raw)) {
		// The base directory is unknown after an unreadable cd: only a
		// name that is a guarded target in any directory still counts.
		return matcher.matchesUnknownDir?.(raw);
	}
	const abs = resolve(raw, dir);
	if (abs !== "") return matcher.matchesAbs(abs) ? abs : undefined;
	// `rm "<guarded folder>/$f"`, `sed -i ... src/*.ts`: the folder in front of what is only known when it runs.
	const folder = /^([^$`*?{}[\]]*)[\\/][^\\/]*[$`*?{}[\]]/.exec(raw)?.[1];
	const inFolder = folder === undefined || folder === "" ? "" : resolve(folder, dir);
	if (inFolder !== "" && matcher.matchesAbs(inFolder)) return inFolder;
	// `"$X"/.git/config`: whatever folder that is, the name decides.
	return /^[$`]/.test(raw) ? matcher.matchesUnknownDir?.(raw) : undefined;
}

/**
 * The first guarded path a bash command writes to, or undefined. Write
 * targets come from the shared parser (output redirects), the read guard's
 * writer analysis (bashWriteViolation, for guarded source extensions),
 * and plain file/write commands (rm, cp destination, tee, install-like
 * package managers run in the guarded dir, dart format/fix operands,
 * in-place editors). Git invocations only count through redirects and
 * git's explicit file-writing options (--output, archive/format-patch
 * -o, bundle create <file>, config --file): git's own state changes
 * (commit, checkout, plain config) are git-owned and never count, but a
 * `git log --output=.git/xiegent-verify.json` must not forge records.
 * The one exception is a matcher with `gitWorkTree` (the live checkout):
 * there git's own writes count too, outside a short allow list.
 * `aliasResolver` lets the git scan expand `-c`/config aliases; without
 * one every alias subcommand stays unresolved (its own output options and
 * a `!` shell body are still judged).
 *
 * The command is also read as PowerShell (powershell.ts), since agy and the
 * Claude PowerShell tool run it there: write cmdlets, redirections,
 * `Set-Location`, `$env:` and programs run from PowerShell are judged with
 * the same matcher. Either reading finding a target is a hit.
 */
function findBashWriteTarget(
	command: string,
	cwd: string,
	matcher: BashWriteMatcher,
	resolve: CandidateResolver = (raw, dir) => resolveCandidatePath(raw, dir),
	aliasResolver?: GitAliasResolver,
	seenAliases: Set<string> = new Set(),
	scan: BashScanOptions = {},
): string | undefined {
	if (typeof command !== "string" || command.trim() === "") return undefined;
	if (scan.again !== true && scan.nested !== true && scan.depth === undefined) {
		const again = (text: string): string | undefined => findBashWriteTarget(text, cwd, matcher, resolve, aliasResolver, new Set(seenAliases), { ...scan, noPowerShell: true, again: true });
		// `touch <guarded folder>{/a,/b}`: each word the list stands for.
		const lists = spelledBraceLists(command);
		const inList = lists.text === command ? undefined : again(lists.text);
		if (inList !== undefined) return inList;
		const branches = caseBranchCount(command);
		// What is not read to its end is refused when the command names the guarded folder. When it does not, the line is judged as it stands.
		if (lists.over || branches > MAX_CASE_BRANCHES) {
			const named = matcher.rawInterpreterHit(slashedForSpelling(command), true);
			if (named !== undefined) return named;
		}
		// `case $x in a) cd b;; c) ls;; esac; rm d`: `rm` runs where the branch that matched left the shell, or where the `case` began.
		if (branches > 0) {
			const read = branches > MAX_CASE_BRANCHES ? 0 : branches;
			try {
				for (caseBranchTaken = -1; caseBranchTaken < read; caseBranchTaken++) {
					const hit = again(command);
					if (hit !== undefined) return hit;
				}
			} finally {
				caseBranchTaken = undefined;
			}
		}
	}
	// One judgment works each command line out once (the readings of the commands a command runs, the PowerShell reading and
	// the write checks below read the same lines again); the results are the same as working them out anew each time.
	if (readOnlyLineMemo === undefined) return withJudgmentMemo(() => findBashWriteTarget(command, cwd, matcher, resolve, aliasResolver, seenAliases, scan));
	const spellingCache = newSpellingMemo();
	const depth = scan.depth ?? 0;
	// A command run by a command run by a command ... is read as text from here on (fail closed when it names the root).
	if (depth > MAX_RUNNER_DEPTH) return matcher.rawInterpreterHit(slashedForSpelling(command), true);
	// `$HOME/x`, `${HOME}/x`, `$USERPROFILE\x` and `$PWD` are spelled the way the shell expands them (the PowerShell reading knows them; this one did not).
	// The guarded folder the last `cd` went to or below: of `cd "<guarded folder>/$f"` the walk does not know where that is, but it is inside.
	let cdInto: string | undefined;
	const inside = (raw: string, dir: string): string | undefined => guardedTargetOf(homeSpelled(raw), dir, matcher, resolve) ?? (cdInto !== undefined && dir === cdInto && /^[^$`\\/~]*[*?[{][^$`\\/]*$/.test(raw) ? cdInto : undefined);
	let found: string | undefined;
	// Set once an earlier segment may have changed the environment git runs with.
	let envTouched = scan.envTouched === true;
	// Files the heredocs of this line wrote, with their bodies, by the path they resolve to (see the visit below).
	const heredocFiles: Array<{ key: string; bodies: string[] }> = [];
	const heredocFileKey = (text: string, dir: string): string => {
		const raw = homeSpelled(text);
		// After a directory change the parser could not follow, a relative name is only known by its spelling.
		if (dir === "" && !path.isAbsolute(raw)) return `?${raw}`;
		let abs = "";
		try {
			abs = resolve(raw, dir);
		} catch {
			judgmentThrowCount++;
			abs = "";
		}
		return normalizePathForCompare(abs === "" ? path.resolve(dir === "" ? cwd : dir, raw) : abs);
	};
	// Values the earlier segments of this line assigned or exported (`export GIT_DIR=...; git ...`), which later segments inherit.
	const lineEnv = new Map<string, string>();
	// What the segments of the pipeline so far name (operands, a here-string, a heredoc, and the folder each runs in): the items a later
	// `xargs` or `parallel` of the same pipeline may be fed. A new pipeline (a `;`, `&&`, `||` or line break before) starts the list over.
	type StdinItem = { text: string; dir: string };
	// `bodies`: the heredoc bodies the segments of the pipeline so far took on stdin, which flow on through the pipe (`cat <<'EOF' | grep -v x | bash`).
	// `pending`: segments already pushed to the pipeline whose operands/stdin words are materialized lazily only when `xargs` or `parallel` consumes them.
	type PipeState = { words: StdinItem[]; pending: SegmentVisit[]; bodies: string[]; overflow: boolean; stack: boolean[]; inherit: boolean; started: boolean };
	const pipeStates = new WeakMap<object, PipeState>();
	const ownStdinOf = (sv: SegmentVisit): string[] => {
		if (sv.segment.redirects.length === 0 && sv.segment.heredocs.length === 0) return [];
		const out: string[] = [];
		for (const r of sv.segment.redirects) if (r.target !== "") out.push(r.target);
		for (const h of sv.segment.heredocs) {
			for (const piece of h.body.split(/\s+/)) if (piece !== "") out.push(piece);
		}
		return out;
	};
	const materializePipePrefix = (st: PipeState, count: number): void => {
		if (count <= 0) return;
		const batch = st.pending.splice(0, count);
		for (const pv of batch) {
			if (st.words.length >= MAX_PIPE_WORDS) {
				st.overflow = true;
				break;
			}
			const pStdin = ownStdinOf(pv);
			const pOps = allOperandTexts(pv);
			const list = pOps.length === 0 ? [".", ...pStdin] : [...pOps, ...pStdin];
			for (const text of list) {
				if (st.words.length >= MAX_PIPE_WORDS) {
					st.overflow = true;
					break;
				}
				st.words.push({ text, dir: pv.cwd });
			}
		}
	};
	const budget = scan.budget ?? { left: RUNNER_BUDGET, until: Date.now() + RUNNER_TIME_MS };
	const seenLines = scan.seen ?? new Set<string>();
	const recurseText = (text: string, v: SegmentVisit): string | undefined => {
		const key = `${v.cwd}\u0000${text}`;
		if (seenLines.has(key)) return undefined;
		seenLines.add(key);
		// Too many commands run by commands: the rest is read as text (fail closed when the root is named anywhere).
		if (budget.left-- <= 0 || Date.now() > budget.until) return matcher.rawInterpreterHit(slashedForSpelling(command), true);
		return findBashWriteTarget(text, v.cwd, matcher, resolve, aliasResolver, seenAliases, { envTouched, noPowerShell: true, unknownStart: v.cwd === "", depth: depth + 1, budget, seen: seenLines, nested: true });
	};
	/** A command run by `xargs`, `parallel` or `find -exec`, read again as a command line from each of its first words (the command follows wrappers and their options: `env -u X rm`). */
	const recurse = (words: string[], v: SegmentVisit): string | undefined => {
		// Plain words stand bare in the line, so a wrapper in front (`env FOO=1 rm`, `sudo -n rm`) is read by the parser; a word that needs quoting (`env "FOO=a b" rm`) is not, so then the command is also tried from each of the first words.
		const quoted = words.slice(0, 6).some((w) => !/^[A-Za-z0-9_./:@%+,=~-]+$/.test(w));
		for (let i = 0; i < words.length && i < (quoted ? 6 : 1); i++) {
			const hit = recurseText(quotedCommandLine(words.slice(i)), v);
			if (hit !== undefined) return hit;
		}
		return undefined;
	};
	/** `xargs` / `parallel`: the command they run is read as a command line, and, when it writes what it is handed, so are the items they are fed. */
	const runnerTarget = (runner: "xargs" | "parallel", args: string[], v: SegmentVisit, stdinItems: () => StdinItem[], earlierOverflow: boolean, noProducer: boolean): string | undefined => {
		let starts: number[];
		let end = args.length;
		let explicit: string[] = [];
		let stdin = true;
		let xargsMark: RegExp | undefined;
		if (runner === "xargs") {
			const parsed = xargsParse(args);
			starts = parsed.starts;
			stdin = !parsed.readsFile;
			xargsMark = parsed.mark;
		} else {
			const parsed = parallelParse(args);
			starts = parsed.start === undefined ? [] : [parsed.start];
			end = parsed.end;
			explicit = parsed.items;
			stdin = parsed.stdin;
		}
		for (const start of starts) {
			const words = args.slice(start, end);
			if (words.length === 0) continue;
			let mark: RegExp | undefined;
			if (runner === "parallel") {
				// GNU parallel joins its words into one line and runs it through the shell: `'echo a; rm {}'`, `echo a '>' {}` are shell code.
				const template = words.join(" ");
				const composite = /[;&|<>`]|\$\(/.test(template);
				const single = words.length === 1 ? words[0].split(/\s+/).filter((w) => w !== "") : words;
				if (!composite && commandWordsReadOnly(single)) continue;
				const own = recurseText(template, v);
				if (own !== undefined) return own;
				mark = PARALLEL_PLACEHOLDER_RE.test(template) ? PARALLEL_PLACEHOLDER_RE : undefined;
				if (!composite && !commandWritesItems(single, mark)) continue;
			} else {
				if (commandWordsReadOnly(words)) continue;
				const own = recurse(words, v);
				if (own !== undefined) return own;
				mark = xargsMark;
				// A copy writes only its destination: items that stand in a source position are read.
				if (!commandWritesItems(words, mark)) continue;
			}
			// What a deleting command is handed may be the folder above the root (`echo <parent> | xargs rm -rf`).
			const deleting = runner === "parallel" ? SHELL_TEXT_DELETES_RE.test(words.join(" ")) || commandDeletes(words) : commandDeletes(words);
			const itemHit = (text: string, dir: string): string | undefined => inside(text, dir) ?? (deleting ? coversBashWord(text, dir, matcher, resolve) : undefined);
			for (const item of explicit) {
				const hit = itemHit(item, v.cwd);
				if (hit !== undefined) return hit;
			}
			// Nothing named what it is fed (a file, a terminal): in a protected folder a relative item lands there.
			// (Not for a fragment: the PowerShell reading hands over one native command at a time, without the pipeline around it.)
			if ((!stdin || noProducer) && scan.noPowerShell !== true) {
				const hit = itemHit(".", v.cwd);
				if (hit !== undefined) return hit;
			}
			if (!stdin) continue;
			for (const w of stdinItems()) {
				const hit = itemHit(w.text, w.dir);
				if (hit !== undefined) return hit;
			}
			// More words came before than the list keeps: the root named anywhere in the line counts.
			if (earlierOverflow) {
				const label = matcher.rawInterpreterHit(slashedForSpelling(command), true);
				if (label !== undefined) return label;
			}
		}
		return undefined;
	};
	const isIndirectWord = (text: string): boolean => {
		if (text.length < 4) return false;
		const word = baseName(text).toLowerCase();
		return word === "find" || word === "gfind" || word === "xargs" || word === "gxargs" || word === "parallel" || word === "gparallel";
	};
	/** `find`, `xargs` and `parallel`, read from the whole word list (an option the shared parser misreads cannot hide the command) in both spellings of the words, at every position of the name. */
	const indirectTarget = (
		v: SegmentVisit,
		state: PipeState,
		pendingBefore: number,
		noProducer: boolean,
		getRawWords: () => string[],
	): string | undefined => {
		// Out of time for reading what commands run (a very long chain): a segment that names such a command is read as text, fail closed.
		if (Date.now() > budget.until) return /\b(?:find|xargs|parallel)\b/i.test(v.segment.raw) ? matcher.rawInterpreterHit(slashedForSpelling(command), true) : undefined;
		// commandIndices only inspects the first 64 words; avoid mapping/scanning thousands of trailing words when none of the first 64 can match.
		let hasParsedIndirect = false;
		const parsedLim = Math.min(v.words.length, 64);
		for (let i = 0; i < parsedLim; i++) {
			if (isIndirectWord(v.words[i].text)) {
				hasParsedIndirect = true;
				break;
			}
		}
		let hasRawIndirect = false;
		if (!hasParsedIndirect) {
			const headRaw = segmentHeadRaw(v.segment);
			if (headRaw.length < 4 || !/[fxpFXP]/.test(headRaw)) return undefined;
			const head64 = rawWordTexts(headRaw, 64);
			for (let i = 0; i < head64.length; i++) {
				if (isIndirectWord(head64[i])) {
					hasRawIndirect = true;
					break;
				}
			}
			if (!hasRawIndirect) return undefined;
		}
		const variants = [v.words.map((w) => w.text)];
		const raw = getRawWords();
		if (raw.length > 0 && raw.join("\u0000") !== variants[0].join("\u0000")) variants.push(raw);
		let pipePrepared = false;
		let earlierCount = 0;
		let earlierOverflow = false;
		let ownStdinCache: string[] | undefined;
		const preparePipe = (): void => {
			if (pipePrepared) return;
			pipePrepared = true;
			materializePipePrefix(state, pendingBefore);
			earlierCount = state.words.length;
			earlierOverflow = state.overflow;
		};
		const stdinItems = (): StdinItem[] => {
			preparePipe();
			ownStdinCache ??= ownStdinOf(v);
			const items: StdinItem[] = [];
			for (const w of [...state.words.slice(0, earlierCount), ...ownStdinCache.map((text) => ({ text, dir: v.cwd }))]) {
				items.push(w);
				// A text with blanks holds several items (`echo "a <path>" | xargs rm`).
				for (const piece of w.text.split(/\s+/)) if (piece !== "" && piece !== w.text) items.push({ text: piece, dir: w.dir });
			}
			return items;
		};
		for (const words of variants) {
			for (const fi of commandIndices(words, "find")) {
				// `find <path> -delete`, `-exec rm {} +`, `-fprint FILE`: the start points (or the folder it runs in) are written, and the command -exec runs names its own paths.
				const actions = findActions(words.slice(fi + 1));
				for (const op of actions?.paths ?? []) {
					const hit = inside(op, v.cwd);
					if (hit !== undefined) return hit;
				}
				for (const op of actions?.coverStarts ?? []) {
					const hit = coversBashWord(op, v.cwd, matcher, resolve, true);
					if (hit !== undefined) return hit;
				}
				for (const words2 of actions?.commands ?? []) {
					if (words2.length === 0 || commandWordsReadOnly(words2)) continue;
					const own = recurse(words2, v);
					if (own !== undefined) return own;
				}
			}
			for (const runner of ["xargs", "parallel"] as const) {
				for (const ri of commandIndices(words, runner)) {
					preparePipe();
					const hit = runnerTarget(runner, words.slice(ri + 1), v, stdinItems, earlierOverflow, noProducer);
					if (hit !== undefined) return hit;
				}
			}
		}
		return undefined;
	};
	// Read `NAME+=value` as the assignment it is, so `GIT_DIR+=x git ...` is a git command with an environment.
	const walkCommand = command.replace(/\\\r?\n/g, "").replace(APPEND_ASSIGNMENT_RE, "$1$2=");
	const walkUnknown = scan.unknownStart === true;
	const visitSegment = (visited: SegmentVisit): void => {
		if (found !== undefined) return;
		const v = visited.cwd === "" && cdInto !== undefined ? { ...visited, cwd: cdInto } : visited;
		if (v.base === "cd" || v.base === "pushd" || v.base === "chdir" || v.base === "popd") {
			const args = v.base === "popd" ? [] : (rawCdArgs(v.segment) ?? v.commandWords.slice(1).map((w) => w.text));
			const open = args.find((a) => /[$`*?{[]/.test(a));
			const to = args.length === 0 ? undefined : (cdTargetDir(args, v.cwd, undefined) ?? (open === undefined ? undefined : guardedTargetOf(homeSpelled(open), v.cwd, matcher, resolve)));
			cdInto = to !== undefined && matcher.matchesAbs(to) ? to : undefined;
		}
		// A new pipeline (a segment no pipe joins to the one before) starts the list of items over; a substitution inside a segment adds to the pipeline it is in,
		// so does a compound command (if/while/for/case/{ }/( )) that a pipe feeds, and shell code run by a segment a pipe feeds inherits what that pipeline named.
		let state = pipeStates.get(v.scope);
		const first = firstWordOf(v.segment.raw);
		if (state === undefined) {
			const scope = v.scope as { parent?: object; fed?: boolean };
			const parentState = scope.fed === true && scope.parent !== undefined ? pipeStates.get(scope.parent) : undefined;
			state = {
				words: parentState === undefined ? [] : [...parentState.words],
				pending: parentState === undefined ? [] : [...parentState.pending],
				bodies: parentState === undefined ? [] : [...parentState.bodies],
				overflow: parentState?.overflow ?? false,
				stack: [],
				inherit: parentState !== undefined,
				started: false,
			};
			pipeStates.set(v.scope, state);
		} else if (!v.pipeBefore && v.via !== "substitution" && !state.stack.some(Boolean) && !(state.inherit && !state.started)) {
			state.words = [];
			state.pending = [];
			// The bodies taken inside a group stay over its closing word, which a pipe may follow (`{ cat <<'EOF'; } | bash`).
			if (!COMPOUND_CLOSERS.has(first) && !first.startsWith(")")) state.bodies = [];
			state.overflow = false;
		}
		state.started = true;
		{
			// Compound commands: which are open, and whether a pipe fed them (segments inside them then stay in that pipeline).
			const segRaw = v.segment.raw;
			let delta = 0;
			if (COMPOUND_OPENERS.has(first)) delta++;
			else if (COMPOUND_CLOSERS.has(first)) delta--;
			if (first !== "{" && segRaw.includes("{") && /\s\{$/.test(segRaw.trimEnd())) delta++;
			if (segRaw.indexOf("(") !== -1 || segRaw.indexOf(")") !== -1) {
				for (let ci = 0; ci < segRaw.length; ci++) {
					const cc = segRaw.charCodeAt(ci);
					if (cc === 40) delta++;
					else if (cc === 41) delta--;
				}
			}
			for (; delta > 0; delta--) state.stack.push(v.pipeBefore);
			for (; delta < 0 && state.stack.length > 0; delta++) state.stack.pop();
		}
		const noProducer = state.words.length === 0 && state.pending.length === 0;
		const pendingBefore = state.pending.length;
		state.pending.push(v);
		// A heredoc body is the stdin of the segment that opened it (parseBash with bodiesToOpener), and through a pipe it
		// reaches every later segment of the pipeline: a shell there runs it as commands, pwsh or an interpreter as code.
		const earlierBodies = state.bodies.length === 0 ? [] : state.bodies.slice();
		for (const h of v.segment.heredocs) state.bodies.push(h.body);
		const isPwsh = /^(?:pwsh|powershell)$/i.test(v.base);
		const isShell = SHELLS.has(v.base) || v.base === "source" || v.base === ".";
		const runsCode = isShell || isPwsh || INTERPRETERS.has(v.base);
		const ownLang: ProgramLang = isShell ? "shell" : isPwsh ? "pwsh" : "code";
		const nested = scan.nested === true || v.nested === true;
		/**
		 * A program body judged the way the program that runs it reads it: commands for a shell, the PowerShell reading for pwsh (it
		 * knows `$HOME`, `~`, `$env:USERPROFILE` and the folder it runs in), and for an interpreter its raw text; code that writes a file
		 * (codeWrites) run inside the guarded tree (a relative path lands there), or naming the guarded folder from where it runs (`~/...`,
		 * `os.path.expanduser("~/...")`, `Path.home() / ...`, `os.homedir() + "/..."`, a name relative to that folder).
		 */
		const programHit = (body: string, lang: ProgramLang): string | undefined => {
			if (lang === "shell") return recurseText(body, v);
			if (lang === "pwsh") return powershellWriteTarget(body, v.cwd, matcher, resolve, aliasResolver, seenAliases, envTouched, undefined, { budget, seen: seenLines, nested: true }, true);
			const label = matcher.rawInterpreterHit(slashedForSpelling(body));
			if (label !== undefined || !codeWrites(body)) return label;
			if (v.cwd !== "" && matcher.matchesAbs(v.cwd)) return v.cwd;
			if (matcher.ignoreMentions === true) return undefined;
			// A word with `*`, `?` or `[` is a path pattern only in code that lists files or starts a process (and in Perl's `<.g*>`).
			const patterns = v.base === "perl" || LISTING_CALL_RE.test(body) || codeStartsProcess(body, v.base);
			// Python's listing calls know no groups, so a pattern glued to one is a regex there. Elsewhere a group may be a pattern (globs of JavaScript
			// modules, Ruby's `%w(.*)`), as in the shells with extended globs, and a `$(...)` in a command ends in the same bracket (`rm -rf $(echo).*`).
			// Other shells hold a plain pattern in brackets: csh's `set x = (.*)`, cmd's `for %i in (.*)`; fish's `(echo).*` is a substitution, and
			// `$SHELL` may be any of them.
			const regexGroups = PYTHON_RUNTIMES.has(v.base) && !/extglob|SHELL|(?:[ckz]|fi)sh\b|\$\(|%[^\s%]\s+[iI][nN]\s*\(/.test(body);
			return stdinSpellingHit(spellingCache, codeHomeSpelled(body), [v.cwd], matcher, resolve, false, patterns && regexGroups ? "standing" : patterns);
		};
		// An interpreter's own heredoc (`python - <<'EOF'`, `node <<'EOF' && echo ok`) is its program; the bodies a pipe brings a program are too.
		const programBodies =
			v.segment.heredocs.length === 0 && earlierBodies.length === 0
				? []
				: [...(INTERPRETERS.has(v.base) ? v.segment.heredocs.map((h) => h.body) : []), ...(v.pipeBefore && runsCode ? earlierBodies : [])];
		for (const body of programBodies) {
			const hit = programHit(body, ownLang);
			if (hit !== undefined) {
				found = hit;
				return;
			}
		}
		let rawWordsCache: string[] | undefined;
		const getRawWords = (): string[] => (rawWordsCache ??= rawWordTexts(segmentHeadRaw(v.segment)));
		// A file a heredoc of this line wrote (`cat > s.sh <<'EOF'`, `tee s.sh <<'EOF'`, `cat <<'EOF' | tee s.sh`) and a later segment runs
		// (`bash s.sh`, `bash < s.sh`, `python s.py`, `pwsh -File s.ps1`, `source ./s.sh`, `./s.sh`): the body is that program, judged as code
		// like a body fed on stdin. A file run directly is read by its first line (`#!...`) or its extension; without either it is a shell script.
		if (heredocFiles.length > 0) {
			const rawWords = getRawWords();
			const runs: Array<{ text: string; lang: ProgramLang | "direct" }> = [];
			if (v.commandWords.length > 0) runs.push({ text: v.commandWords[0].text, lang: "direct" });
			if (rawWords.length > 0 && v.commandWords.length > 0 && rawWords[0] !== v.commandWords[0].text) runs.push({ text: rawWords[0], lang: "direct" });
			if (runsCode) {
				for (const text of [...v.commandWords.slice(1).map((w) => w.text), ...rawWords.slice(1)]) if (!text.startsWith("-")) runs.push({ text, lang: ownLang });
				for (const r of v.segment.redirects) if (/^\d*<$/.test(r.op)) runs.push({ text: r.target, lang: ownLang });
			}
			for (const run of runs) {
				const key = heredocFileKey(run.text, v.cwd);
				for (const file of heredocFiles) {
					if (file.key !== key) continue;
					for (const body of file.bodies) {
						const hit = programHit(body, run.lang === "direct" ? scriptLang(body, run.text) : run.lang);
						if (hit !== undefined) {
							found = hit;
							return;
						}
					}
				}
			}
		}
		// A segment that reads such a file (`cat s.sh | bash`, `bash < s.sh` aside) sends its body on through the pipe.
		if (heredocFiles.length > 0) {
			const rawWords = getRawWords();
			const read = new Set([...v.commandWords.slice(1).map((w) => w.text), ...rawWords.slice(1), ...v.segment.redirects.filter((r) => /^\d*<$/.test(r.op)).map((r) => r.target)].filter((text) => !text.startsWith("-")).map((text) => heredocFileKey(text, v.cwd)));
			for (const file of heredocFiles) if (read.has(file.key)) state.bodies.push(...file.bodies);
		}
		// What this segment writes from a heredoc it opened or one a pipe brought it: its output redirections and tee's files.
		const bodiesIn =
			v.segment.heredocs.length === 0 && (!v.pipeBefore || earlierBodies.length === 0)
				? []
				: [...v.segment.heredocs.map((h) => h.body), ...(v.pipeBefore ? earlierBodies : [])];
		if (bodiesIn.length > 0) {
			const targets = v.segment.redirects.filter((r) => r.op.includes(">") && !r.op.endsWith("&") && r.target !== "/dev/null").map((r) => r.target);
			if (v.base === "tee") for (const text of [...v.commandWords.slice(1).map((w) => w.text), ...getRawWords().slice(1)]) if (!text.startsWith("-")) targets.push(text);
			for (const t of new Set(targets)) heredocFiles.push({ key: heredocFileKey(t, v.cwd), bodies: bodiesIn });
		}
		// Only earlier segments count for this one; its own prefix assignments are read by the git check.
		const envBefore = envTouched;
		const assignmentOnly = v.commandWords.length === 0 && (v.segment.assignments.length > 0 || v.words.length > 0);
		// A variable git never reads (`E=<dir>`, `export S=<dir>`) leaves git's environment as it was (issue #283).
		const shellVariablesOnly = assignmentOnly
			? setsOnlyShellVariables([...v.segment.assignments, ...v.words].map((w) => w.text))
			: VARIABLE_ONLY_WORDS.has(v.base) &&
				(v.segment.assignments.length === 0 || setsOnlyShellVariables(v.segment.assignments.map((w) => w.text))) &&
				setsOnlyShellVariables(v.commandWords.slice(1).map((w) => w.text));
		if (((assignmentOnly || ENV_CHANGE_WORDS.has(v.base)) && !shellVariablesOnly) || (v.segment.raw.includes(":") && /\benv:/i.test(v.segment.raw))) envTouched = true;
		const envSoFar = lineEnv.size === 0 ? undefined : new Map(lineEnv);
		if (assignmentOnly || ENV_CHANGE_WORDS.has(v.base)) {
			// Raw words keep a quoted Windows path's backslashes, which the parsed words lose. GIT_DIR and GIT_WORK_TREE are
			// recorded whatever the cap, so a long run of other assignments cannot push them out.
			const setFromRaw = (toks: string[]): void => {
				for (const t of toks) {
					const assignment = splitAssignment(t);
					if (assignment === undefined) continue;
					if (lineEnv.size < MAX_LINE_ENV || GIT_PATH_ENV_NAMES.has(assignment.name)) lineEnv.set(assignment.name, assignment.value);
				}
			};
			const rawToks = getRawWords();
			if (assignmentOnly) setFromRaw(rawToks);
			else {
				setFromRaw(rawToks);
				// `unset -f NAME` removes a function, not the variable.
				if (v.base === "unset" && !v.commandWords.some((w) => w.text === "-f")) for (const w of v.commandWords.slice(1)) lineEnv.delete(w.text.toUpperCase());
			}
		}
		for (const r of v.segment.redirects) {
			if (!r.op.includes(">")) continue;
			const t = r.target.trim();
			if (t === "" || t === "/dev/null" || t === "/dev/stdout" || t === "/dev/stderr") continue;
			if (r.op.endsWith("&") && /^(?:[0-9]+|-)$/.test(t)) continue;
			const hit = inside(t, v.cwd);
			if (hit !== undefined) {
				found = hit;
				return;
			}
		}
		{
			const indirect = indirectTarget(v, state, pendingBefore, noProducer, getRawWords);
			if (indirect !== undefined) {
				found = indirect;
				return;
			}
		}
		if (v.commandWords.length === 0) return;
		if (v.base === "git") {
			const hit = gitSegmentWriteTarget({ ...v, nested }, matcher, resolve, aliasResolver, seenAliases, envBefore, envSoFar);
			if (hit !== undefined) found = hit;
			return;
		}
		if (isPwsh) {
			// PowerShell started from bash (also inside `bash -c` or a sh alias body) runs its own syntax.
			// Words in front of it (`FOO=1`, `env`, `timeout 30`) are bash, not PowerShell, so it is read from the pwsh word on,
			// and anything in front that may change the environment (an earlier `export`, an assignment, a wrapper) reaches the git it runs.
			const envInFront = envBefore || segmentEnvMap(v).size > 0 || hasWrapper(v);
			// The words bash decoded (`"pwsh"`, `\"` inside a payload) are read as well as the raw text: the raw text keeps a quoted Windows
			// path's backslashes, the decoded words keep what bash really hands PowerShell.
			const pwshArgs = v.commandWords.slice(1).map((w) => w.text);
			const decodedTail = ["pwsh", ...pwshArgs.map(psSingleQuoted)].join(" ");
			// No command to run (or `-c -`): the script comes from stdin, and the line before the pipe is not part of this segment.
			if (pwshReadsStdin(pwshArgs) || pwshCodeReadsStdin(pwshArgs)) {
				// A script that arrives by stdin runs in the folder this segment runs in: inside live that is a write target.
				if (v.cwd !== "" && matcher.matchesAbs(v.cwd)) {
					found = v.cwd;
					return;
				}
				const label = matcher.rawInterpreterHit(slashedForSpelling(command));
				if (label !== undefined) {
					found = label;
					return;
				}
				// The script is written in front of the pipe: a spelling relative to this folder (`xiegent-agy/x`, `../xiegent-agy`,
				// `$HOME/...`) reaches the guarded folder as well, and no raw-text match for absolute paths sees it.
				const spelled = stdinSpellingHit(spellingCache, command, [v.cwd, ...pwshWorkingDirs(pwshArgs, v.cwd, resolve)], matcher, resolve);
				if (spelled !== undefined) {
					found = spelled;
					return;
				}
			}
			const headRaw = segmentHeadRaw(v.segment);
			// Where bash fills something in first, what this reading makes of a `$` or a backtick may not be the word git gets.
			const share = { budget, seen: seenLines, nested: nested || bashFillsIn(headRaw) };
			const env = new Map([...(envSoFar ?? []), ...segmentEnvMap(v)]);
			for (const tail of [...pwshInvocationTails(headRaw), decodedTail]) {
				const hit = inBothReadings(tail !== decodedTail && MISREAD_QUOTES_RE.test(tail), (lineOnly, spellings) => powershellWriteTarget(tail, v.cwd, matcher, resolve, aliasResolver, seenAliases, envInFront, env, { ...share, budget: lineOnly ? budget : { ...budget }, spellings }, false, lineOnly));
				if (hit !== undefined) {
					found = hit;
					return;
				}
			}
		}
		// `cmd /c pwsh` hands its stdin to the PowerShell it starts: the line in front of the pipe is that PowerShell's script.
		if (/^cmd(?:\.exe)?$/i.test(v.base) && v.commandWords.slice(1).some((w) => CMD_STARTS_PWSH_RE.test(w.text))) {
			if (v.cwd !== "" && matcher.matchesAbs(v.cwd)) {
				found = v.cwd;
				return;
			}
			const label = matcher.rawInterpreterHit(slashedForSpelling(command));
			if (label !== undefined) {
				found = label;
				return;
			}
			const spelled = stdinSpellingHit(spellingCache, command, [v.cwd], matcher, resolve);
			if (spelled !== undefined) {
				found = spelled;
				return;
			}
		}
		if (v.base === "cd" || v.base === "pushd" || v.base === "chdir" || v.base === "popd") return;
		let argsCache: string[] | undefined;
		const getArgs = (): string[] => (argsCache ??= v.commandWords.slice(1).map((w) => w.text));
		if (v.base === "dd") {
			for (const t of getArgs()) {
				if (!t.startsWith("of=")) continue;
				const hit = inside(t.slice(3), v.cwd);
				if (hit !== undefined) found = hit;
			}
			return;
		}
		if (
			(v.base === "npm" || v.base === "pnpm" || v.base === "yarn" || v.base === "pip" || v.base === "pip3" || v.base === "flutter" || v.base === "dart") &&
			isInstallLike(v.base, getArgs())
		) {
			let dir = v.cwd;
			// The last one counts, and what follows `--` is no option.
			const options = INSTALL_DIR_OPTIONS[v.base] ?? ["--prefix"];
			let prefix: string | undefined;
			const args = getArgs();
			for (let i = 0; i < args.length && args[i] !== "--"; i++) {
				if (options.includes(args[i])) prefix = args[++i];
				else if (options.some((name) => name !== "-C" && args[i].startsWith(`${name}=`))) prefix = args[i].slice(args[i].indexOf("=") + 1);
			}
			if (prefix !== undefined) {
				const resolved = resolve(prefix, v.cwd);
				if (resolved !== "") dir = resolved;
			}
			// An unknown directory leaves the install target unattributable.
			if (dir !== "" && matcher.matchesAbs(dir)) found = dir;
			return;
		}
		if ((v.base === "dart" || v.base === "flutter") && (v.commandWords[1]?.text === "format" || v.commandWords[1]?.text === "fix")) {
			// dart format --output=none/show only reads (the classifier says so).
			if (v.commandWords[1]?.text === "format" && isReadOnlyBash(v.segment.raw)) return;
			for (const op of operandTexts(v.commandWords).slice(1)) {
				const hit = inside(op, v.cwd);
				if (hit !== undefined) {
					found = hit;
					return;
				}
			}
			return;
		}
		if (ALL_OPERAND_WRITERS.has(v.base)) {
			// `mv --target-directory=DIR src`: the folder is an option's value, not an operand.
			const mvTarget = v.base === "mv" ? parseCopyArgs("mv", getArgs()).target : undefined;
			if (mvTarget !== undefined) {
				const hit = inside(mvTarget, v.cwd);
				if (hit !== undefined) {
					found = hit;
					return;
				}
			}
			for (const op of allOperandTexts(v)) {
				const hit = inside(op, v.cwd);
				if (hit !== undefined) {
					found = hit;
					return;
				}
			}
			// Deleting or moving a folder above the root takes the root along (`rm -rf <parent>`, `mv <parent> x`): the sources of `mv` (all but the
			// destination, which is `-t DIR` when given), every operand of the others. Creating, touching or copying into a parent is no such thing.
			if (DELETING_WRITERS.has(v.base)) {
				const sources = new Set<string>();
				if (v.base === "mv") {
					for (const words of [v.commandWords.map((w) => w.text), getRawWords()]) {
						for (const ci of commandIndices(words, "mv")) {
							const { target, operands } = parseCopyArgs("mv", words.slice(ci + 1));
							for (const op of target !== undefined ? operands : operands.slice(0, -1)) sources.add(op);
						}
					}
				} else for (const op of allOperandTexts(v)) sources.add(op);
				for (const op of sources) {
					const hit = coversBashWord(op, v.cwd, matcher, resolve);
					if (hit !== undefined) {
						found = hit;
						return;
					}
				}
			}
			return;
		}
		if (COPY_LIKE_WRITERS.has(v.base)) {
			// The destination is `-t DIR` when given, else the last operand (options and their values left out), read from the parsed words and from the raw words (a Windows path keeps its backslashes there).
			const dests = new Set<string | undefined>();
			for (const words of [v.commandWords.map((w) => w.text), getRawWords()]) {
				for (const ci of commandIndices(words, v.base)) {
					const { target, operands } = parseCopyArgs(v.base, words.slice(ci + 1));
					dests.add(target !== undefined ? target : operands[operands.length - 1]);
				}
			}
			for (const dest of dests) {
				if (dest === undefined || /^[^\s/:]{2,}:/.test(dest)) continue;
				const hit = inside(dest, v.cwd);
				if (hit !== undefined) {
					found = hit;
					break;
				}
			}
			return;
		}
		if (INTERPRETERS.has(v.base)) {
			const slashed = v.segment.raw.replace(/\\/g, "/");
			const rawNorm = process.platform === "win32" ? slashed.toLowerCase() : slashed;
			const label = matcher.rawInterpreterHit(rawNorm);
			if (label !== undefined) {
				if (!isReadOnlyBash(v.segment.raw)) found = label;
				return;
			}
		}
		// In-place editors write their file operands whatever the extension
		// (the read guard's table below only covers guarded source files).
		if (
			(v.base === "sed" || v.base === "perl" || v.base === "awk" || v.base === "gawk" || v.base === "ed" || v.base === "ex") &&
			getArgs().some((a) => a === "--in-place" || a.startsWith("--in-place=") || /^-[A-Za-z]*i/.test(a))
		) {
			for (const op of allOperandTexts(v)) {
				const hit = inside(op, v.cwd);
				if (hit !== undefined) {
					found = hit;
					return;
				}
			}
			return;
		}
		// The read guard's writer table covers sed -i, inline scripts with
		// write calls, archive extraction and friends for guarded source
		// extensions. Location comes from the guarded-extension operands.
		const violation = segmentWriteViolation(v.segment.raw);
		if (violation === undefined) return;
		const candidates = [...getArgs(), ...getRawWords(), ...v.segment.redirects.map((r) => r.target)];
		const guarded = candidates.filter((c) =>
			GUARDED_EXT.some((ext) => c.toLowerCase().endsWith(ext)),
		);
		for (const c of guarded) {
			const hit = inside(c, v.cwd);
			if (hit !== undefined) {
				found = hit;
				return;
			}
		}
		// No statically named guarded target: an unverifiable write that
		// runs inside the guarded tree still counts (fail closed here only).
		if (guarded.length === 0 && v.cwd !== "" && matcher.matchesAbs(v.cwd)) found = v.cwd;
	};
	const walkMemo = walkSegmentsMemo;
	const walkKey = walkMemo === undefined ? undefined : `${walkUnknown ? "1" : "0"}${caseBranchTaken === undefined ? "" : `c${caseBranchTaken}`}\u0000${cwd}\u0000${walkCommand}`;
	const cachedVisits = walkKey === undefined ? undefined : walkMemo?.get(walkKey);
	if (cachedVisits !== undefined) {
		for (let i = 0; i < cachedVisits.length; i++) {
			if (found !== undefined) break;
			try {
				visitSegment(cachedVisits[i]);
			} catch {
				judgmentThrowCount++;
				// The recorded walk had no throw, so its later visits do not show what walkSegments does after one (it skips the
				// segment's substitutions and re-read code, and a throwing cd leaves the folder as it was): walk the rest again.
				resumeWalkAfterThrow(walkCommand, cwd, walkUnknown, cachedVisits, i, visitSegment);
				break;
			}
		}
	} else if (walkKey !== undefined && walkMemo !== undefined) {
		const recorded: SegmentVisit[] = [];
		let threw = false;
		walkSegments(
			walkCommand,
			cwd,
			(v) => {
				recorded.push(v);
				if (found === undefined) {
					try {
						visitSegment(v);
					} catch (err) {
						threw = true;
						throw err;
					}
				}
			},
			0,
			walkUnknown,
			{},
			undefined,
			true,
		);
		if (!threw) walkMemo.set(walkKey, recorded);
	} else {
		walkSegments(walkCommand, cwd, visitSegment, 0, walkUnknown, {}, undefined, true);
	}
	if (found === undefined && scan.noPowerShell !== true) {
		const text = heredocBodiesBlanked(command);
		found = inBothReadings(MISREAD_QUOTES_RE.test(text), (lineOnly, spellings) => powershellWriteTarget(text, scan.unknownStart === true ? "" : cwd, matcher, resolve, aliasResolver, seenAliases, scan.envTouched === true, undefined, { budget: lineOnly ? budget : { ...budget }, seen: seenLines, spellings }, false, lineOnly));
	}
	return found;
}

/**
 * The rest of a walk whose replay (walkSegmentsMemo) met a throwing visit at `thrownAt`: the command is walked again without the
 * memo, so every later segment gets the folder walkSegments gives it. Visits before `thrownAt` were handed over already and are
 * passed by; the one at `thrownAt` is thrown again, so walkSegments skips its substitutions, its re-read code and (for a cd, pushd,
 * chdir or popd) its folder change, as it does after a throw. The walk up to there is the recorded one (it had no throw). Later visits
 * get the scope objects of the replay, since `visit` keeps each pipeline's state by scope object.
 */
function resumeWalkAfterThrow(command: string, cwd: string, unknownStart: boolean, replayed: SegmentVisit[], thrownAt: number, visit: (v: SegmentVisit) => void): void {
	const scopes = new Map<object, object>();
	const scopeOf = (scope: object): object => {
		let mapped = scopes.get(scope);
		if (mapped === undefined) {
			const nested = scope as { parent?: object; fed?: boolean };
			mapped = nested.parent === undefined ? scope : { parent: scopeOf(nested.parent), fed: nested.fed };
			scopes.set(scope, mapped);
		}
		return mapped;
	};
	let n = 0;
	walkSegments(
		command,
		cwd,
		(v) => {
			const k = n++;
			if (k <= thrownAt) {
				if (!scopes.has(v.scope)) scopes.set(v.scope, replayed[k].scope);
				if (k === thrownAt) throw new Error("replayed visit threw");
				return;
			}
			const scope = scopeOf(v.scope);
			visit(scope === v.scope ? v : { ...v, scope });
		},
		0,
		unknownStart,
	);
}

/**
 * A bash test `[ ... ]` or `[[ ... ]]` where a command starts, up to its first closing bracket, inside one command: the test never reaches over
 * a `;`, `|`, `&` or line break (a lone `[` is no test: `Write-Host [ a; gci <live> | % Delete; Write-Host b ]`). One with a `<` or `>` (a
 * redirection of `[`), a parenthesis or a backtick (a command it runs) stays.
 */
const BASH_TEST_GROUP_RE = /(^|[\s;&|(!{])\[\[?\s[^\n<>;|&()`]*?\s\]\]?(?=$|[\s;&|)}])/g;
/** A bash `test ...` command where a command starts, up to the end of the command. */
const BASH_TEST_COMMAND_RE = /(^|[;&|(!{\n]|\b(?:if|then|do|elif|while|until|else)(?=\s))\s*test\s[^;&|)<>\n]*/g;

/**
 * A text without its bash tests (`[ "$wt" = "<path>" ]`, `[[ -d <path> ]]`, `test "$x" != <path>`): a test only compares or looks, it
 * never writes. For the whole-line judgement of code the reader cannot follow (a write whose target it cannot name): a path that is
 * only compared there (`git worktree list | while read wt; do [ "$wt" = "<live>" ] && continue; ... >> "$OUT"; done`) is not a target.
 * PowerShell's comparisons stay in: a `Where-Object { $_.FullName -like '<live>/*' }` filter picks the very objects a write gets.
 */
function withoutBashTests(text: string): string {
	if (!text.includes("[") && !/\btest\s/.test(text)) return text;
	return text.replace(BASH_TEST_GROUP_RE, "$1 ").replace(BASH_TEST_COMMAND_RE, "$1 ");
}

/**
 * The command for the PowerShell reading, with the bodies the bash reading already judged blanked (agy #204).
 * A line with a bash here-document is not PowerShell (`<<` is a parse error there, so none of it runs). In bash a body is the stdin of
 * the command that opened it, and the bash reading above judges it there (parseBash with `bodiesToOpener`): a quoted body is data, an
 * unquoted body runs only its `$(...)` and backtick substitutions, a body a shell, pwsh or an interpreter takes (directly or through a
 * pipe) is read as code. Read as PowerShell, a body line such as `rm <path>` in a note written to a home file was a write.
 * findOpenerHeredocBodies leaves out (so they stay in the text, fail closed) a body with no closing line, a `$'...'`/`$"..."` delimiter,
 * and a body inside a substitution other than `$(cat <<'X' ... X)`. Blanking keeps every other offset and line of the command.
 */
function heredocBodiesBlanked(command: string): string {
	if (!command.includes("<<")) return command;
	const bodies = findOpenerHeredocBodies(command);
	if (bodies.length === 0) return command;
	const parts: string[] = [];
	let pos = 0;
	for (const body of bodies) {
		parts.push(command.slice(pos, body.start), command.slice(body.start, body.end).replace(/[^\r\n]/g, " "));
		pos = body.end;
	}
	parts.push(command.slice(pos));
	return parts.join("");
}

/**
 * The PowerShell reading of findBashWriteTarget: write cmdlet and
 * redirection targets go through the same matcher (wildcard paths through
 * `matchesWildcard`), programs run from PowerShell are judged by the bash
 * rules in every directory PowerShell may be in, and code the reader cannot
 * follow is judged on its raw text like an inline interpreter script.
 */
function powershellWriteTarget(
	command: string,
	cwd: string,
	matcher: BashWriteMatcher,
	resolve: CandidateResolver,
	aliasResolver: GitAliasResolver | undefined,
	seenAliases: Set<string>,
	envTouched = false,
	bashEnv?: Map<string, string>,
	share?: { budget: { left: number; until: number }; seen: Set<string>; nested?: boolean; spellings?: SpellingMemo },
	script = false,
	lineOnly = false,
): string | undefined {
	let found: string | undefined;
	const spellingCache = share?.spellings ?? newSpellingMemo();
	// Per-call miss memo for hooks.native: within one powershellWriteTarget call (fixed matcher/resolve/aliasResolver),
	// a repeated `(envTouched, dir, bashText)` that returned undefined without throwing or consuming budget/seen/aliases
	// produces the same undefined result while still inside budget.until. Never outlives this call.
	const nativeMiss = new Set<string>();
	// The same for the whole texts hooks.opaque reads.
	const cleanTexts = new Map<string, Set<string>>();
	const testless = new Map<string, string>();
	const withoutBashTestsOnce = (text: string): string => {
		let out = testless.get(text);
		if (out === undefined) testless.set(text, (out = withoutBashTests(text)));
		return out;
	};
	const bases = (dirs: string[]): string[] => (dirs.length > 0 ? dirs : [""]);
	const hooks = {
		target: (text: string, dirs: string[], deleting?: boolean): boolean => {
			for (const dir of bases(dirs)) {
				found = guardedTargetOf(text, dir, matcher, resolve) ?? wildcardTargetOf(text, dir, matcher, resolve) ?? (deleting === true ? coversBashWord(text, dir, matcher, resolve) : undefined);
				if (found !== undefined) return true;
			}
			return false;
		},
		native: (bashText: string, dirs: string[], envTouched: boolean): boolean => {
			for (const dir of bases(dirs)) {
				const budget = share?.budget;
				const seen = share?.seen;
				const withinTime = budget === undefined || Date.now() <= budget.until;
				const mKey = `${envTouched ? "1" : "0"}\u0000${dir}\u0000${bashText}`;
				if (withinTime && nativeMiss.has(mKey)) continue;
				const budgetBefore = budget?.left;
				const seenBefore = seen?.size;
				const aliasesBefore = seenAliases.size;
				const throwsBefore = judgmentThrowCount;
				let threw = false;
				try {
					found = findBashWriteTarget(bashText, dir, matcher, resolve, aliasResolver, seenAliases, {
						envTouched,
						noPowerShell: true,
						unknownStart: dir === "",
						// the readings of one command line share the budget for the commands it runs
						depth: 1,
						budget,
						seen,
						nested: share?.nested,
					});
				} catch (err) {
					threw = true;
					throw err;
				}
				if (found !== undefined) return true;
				if (
					!threw &&
					judgmentThrowCount === throwsBefore &&
					(budget === undefined || (budget.left === budgetBefore && Date.now() <= budget.until)) &&
					(seen === undefined || seen.size === seenBefore) &&
					seenAliases.size === aliasesBefore
				) {
					nativeMiss.add(mKey);
				}
			}
			return false;
		},
		opaque: (rawText: string, expandedText: string, dirs: string[], writeish: boolean, strict: boolean, viaStdin?: boolean, foldersFollowed?: boolean, gaveUp?: boolean): boolean => {
			// A .NET call whose method name only reads (`[IO.File]::ReadAllText`) may name the root.
			if (!strict && !writeish) return false;
			// A path that a bash test only compares is not where anything is written. A text already found clean is not read again: a script asks
			// about its whole text at every write to an unknown path.
			const raw = withoutBashTestsOnce(rawText);
			const expanded = withoutBashTestsOnce(expandedText);
			for (const text of [raw, expanded]) {
				const cleanKey = `${text === raw ? "raw" : "expanded"} ${gaveUp === true}`;
				const clean = cleanTexts.get(text) ?? new Set<string>();
				if (clean.has(cleanKey)) continue;
				const slashed = text.replace(/\\/g, "/");
				found = matcher.rawInterpreterHit(process.platform === "win32" ? slashed.toLowerCase() : slashed, gaveUp);
				if (found !== undefined) return true;
				// A deleting cmdlet or method whose target the reader could not work out (`Remove-Item -Path ('<folder>')`): a folder above the root named in the text counts.
				// Only what is written in the command itself (not the text with `$HOME` and the like filled in: `(Join-Path $HOME 'foo')` names a folder under the home, not the home),
				// and only for the cmdlets that delete: a destination (`Move-Item a 'C:\x'`) is not what the root is lost through.
				if (text === raw && matcher.rawCoversHit !== undefined && /(?<![\w$.-])(?:remove-item|ri|del|erase|rd|rmdir|rm|delete)(?![\w-])/i.test(text)) {
					found = matcher.rawCoversHit(process.platform === "win32" ? slashed.toLowerCase() : slashed);
					if (found !== undefined) return true;
				}
				cleanTexts.set(text, clean.add(cleanKey));
			}
			// A script that arrives by stdin: a spelling relative to the folder PowerShell is in reaches the guarded folder too.
			if (viaStdin === true) {
				for (const text of [raw, expanded]) {
					found = stdinSpellingHit(spellingCache, text, dirs, matcher, resolve, foldersFollowed === true);
					if (found !== undefined) return true;
				}
			}
			// A write-like call with relative paths runs where PowerShell is (fail closed there).
			// Code the reader cannot follow (`cmd /c del x`, `& $cmd`) or a write-like call with relative paths runs where PowerShell is (fail closed there).
			if (writeish || strict) found = dirs.find((d) => matcher.matchesAbs(d));
			return found !== undefined;
		},
	};
	const memo = psScanMemo;
	if (memo === undefined) {
		scanPowerShell(command, cwd, hooks, { envTouched, initialEnv: bashEnv, script, lineOnly });
		return found;
	}
	const envKey = bashEnv === undefined || bashEnv.size === 0 ? "" : JSON.stringify([...bashEnv.entries()]);
	const psKey = `${envTouched ? "1" : "0"}${script ? "s" : ""}${lineOnly ? "l" : ""}\u0000${cwd}\u0000${envKey}\u0000${command}`;
	const cached = memo.get(psKey);
	if (cached !== undefined) {
		try {
			for (const ev of cached) {
				const stop =
					ev.k === "target"
						? hooks.target(ev.text, ev.dirs, ev.deleting)
						: ev.k === "native"
							? hooks.native(ev.bashText, ev.dirs, ev.envTouched)
							: hooks.opaque(ev.rawText, ev.expandedText, ev.dirs, ev.writeish, ev.strict, ev.viaStdin, ev.foldersFollowed, ev.gaveUp);
				if (stop) break;
			}
		} catch {
			// Match scanPowerShell's fail-closed fallback when a hook throws during replay.
			const startDirs = cwd === "" ? [] : [path.resolve(cwd)];
			try {
				hooks.opaque(command, command, startDirs, true, true, false, false, true);
			} catch {
				// The caller's hook failed too: nothing more can be done here.
			}
		}
		return found;
	}
	const recorded: PsRecordedEvent[] = [];
	let stopped = false;
	let threw = false;
	const runHook = (fn: () => boolean): boolean => {
		try {
			if (fn()) {
				stopped = true;
				return true;
			}
			return false;
		} catch (err) {
			threw = true;
			throw err;
		}
	};
	scanPowerShell(
		command,
		cwd,
		{
			target: (text, dirs, deleting) => {
				const snap = [...dirs];
				recorded.push({ k: "target", text, dirs: snap, deleting });
				return runHook(() => hooks.target(text, snap, deleting));
			},
			native: (bashText, dirs, envTouched2) => {
				const snap = [...dirs];
				recorded.push({ k: "native", bashText, dirs: snap, envTouched: envTouched2 });
				return runHook(() => hooks.native(bashText, snap, envTouched2));
			},
			opaque: (rawText, expandedText, dirs, writeish, strict, viaStdin, foldersFollowed, gaveUp) => {
				const snap = [...dirs];
				recorded.push({ k: "opaque", rawText, expandedText, dirs: snap, writeish, strict, viaStdin, foldersFollowed, gaveUp });
				return runHook(() => hooks.opaque(rawText, expandedText, snap, writeish, strict, viaStdin, foldersFollowed, gaveUp));
			},
		},
		{ envTouched, initialEnv: bashEnv, script, lineOnly },
	);
	if (!stopped && !threw) memo.set(psKey, recorded);
	return found;
}

/** A word as a PowerShell single-quoted string: every single-quote character (the curly ones too) doubled. */
function psSingleQuoted(text: string): string {
	return `'${text.replace(/['‘’‚‛]/g, "$&$&")}'`;
}

/** A text with `\` turned into `/` and, on Windows, lower-cased, the way the root spellings are compared. */
function slashedForSpelling(text: string): string {
	const slashed = text.replace(/\\/g, "/");
	return process.platform === "win32" ? slashed.toLowerCase() : slashed;
}

/**
 * True when a PowerShell command line gives it no code to run (`-Command`, `-File`, `-EncodedCommand`, any
 * prefix of them, or `-` as the value), so it reads its script from stdin.
 */
function pwshReadsStdin(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		const m = /^[-/]([A-Za-z]+)(?::(.*))?$/s.exec(a);
		if (m === null) continue;
		const name = m[1].toLowerCase();
		if ("command".startsWith(name) || "file".startsWith(name) || "encodedcommand".startsWith(name)) {
			// `-Command:"…"` carries its value after the colon.
			const value = m[2] !== undefined ? m[2] : args[i + 1];
			// `-File -`, and the files that are stdin on macOS and Linux.
			return value === undefined || value === "" || value === "-" || (name !== "command" && /^(?:\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/.test(value));
		}
	}
	return true;
}

/** A word of a `cmd` line that starts a PowerShell (cmd passes its stdin on to it). */
const CMD_STARTS_PWSH_RE = /(?:^|[^A-Za-z0-9_])(?:pwsh|powershell)(?:\.exe)?(?![A-Za-z0-9_])/i;

/** True when the code a pwsh was given reads its own source from stdin or a prompt. */
function pwshCodeReadsStdin(args: string[]): boolean {
	return args.some((a) => STDIN_CODE_RE.test(a) || EXEC_CODE_RE.test(a));
}

/** Most `pwsh` words of one bash segment read as the start of a PowerShell run (the first few and the last few; a command word is never deep in the line). */
const MAX_PWSH_TAILS = 8;

/**
 * The text of a bash segment from each word that names `pwsh` or `powershell`
 * (quotes and a directory part removed, `.exe` and case ignored) to its end.
 * PowerShell started from bash is judged on that text: the bash words in front
 * of it (`FOO=1`, `env`, `timeout 30`) are not PowerShell. A `pwsh` word that is
 * only an argument elsewhere adds a harmless extra reading (fail closed).
 * Bounded and linear, so hostile input cannot slow the guard.
 */
function pwshInvocationTails(head: string): string[] {
	const starts: Array<{ name: string; end: number }> = [];
	let i = 0;
	while (i < head.length) {
		while (i < head.length && /\s/.test(head[i])) i++;
		if (i >= head.length) break;
		let text = "";
		let quote: string | undefined;
		while (i < head.length) {
			const c = head[i];
			if (quote === undefined && /\s/.test(c)) break;
			if (quote === undefined && (c === "'" || c === '"')) {
				quote = c;
				i++;
				continue;
			}
			if (quote !== undefined && c === quote) {
				quote = undefined;
				i++;
				continue;
			}
			// Outside quotes a backslash escapes any character; inside double quotes only `"`, `\`, `$` and a backtick.
			if (c === "\\" && quote !== "'" && i + 1 < head.length && (quote === undefined || '"\\$`'.includes(head[i + 1]))) {
				text += head[i + 1];
				i += 2;
				continue;
			}
			text += c;
			i++;
		}
		const name = baseName(text).toLowerCase().replace(/\.exe$/, "");
		if (name === "pwsh" || name === "powershell") starts.push({ name, end: i });
	}
	const chosen = starts.length <= MAX_PWSH_TAILS ? starts : [...starts.slice(0, MAX_PWSH_TAILS / 2), ...starts.slice(-MAX_PWSH_TAILS / 2)];
	// The tail starts with the bare name, so a quoted or escaped spelling (`"pwsh"`, `pw\sh`) reads as the command PowerShell is started by.
	return chosen.map(({ name, end }) => name + head.slice(end));
}

/**
 * A guarded target a PowerShell wildcard path (`/` separators) may expand
 * to: the literal part before the first wildcard segment is resolved like
 * any path, the rest is matched segment by segment (`matchesWildcard`), or,
 * without that, the literal part itself must be a guarded target.
 */
/** `coversRoot` of a path word run in `dir`: the guarded root itself or a folder above it (`rm -rf <parent>`), or undefined. */
function coversTargetOf(raw: string, dir: string, matcher: BashWriteMatcher, resolve: CandidateResolver): string | undefined {
	if (matcher.coversRoot === undefined) return undefined;
	// A bare drive (`C:`, also what `C:\` becomes once the shell drops the escaping backslash) stands for the drive's root, not for its current folder.
	const spelled = homeSpelled(/^[A-Za-z]:$/.test(raw) ? `${raw}/` : raw);
	// The home folder is known whatever the current folder is (`cd "$UNKNOWN"; rm -rf $HOME`).
	if (dir === "" && !isRootedPath(spelled) && !/^~(?:[\\/]|$)/.test(spelled)) return undefined;
	const abs = resolve(spelled, dir);
	return abs !== "" && matcher.coversRoot(abs) ? abs : undefined;
}

/** `coversTargetOf` for a word of the bash reading: a lone backslash is what is left of `find ... -exec rm {} \\;` after the PowerShell reading split it at the `;`, not the drive root. */
function coversBashWord(raw: string, dir: string, matcher: BashWriteMatcher, resolve: CandidateResolver, dotdot = false): string | undefined {
	if (raw === "\\") return undefined;
	const hit = coversTargetOf(raw, dir, matcher, resolve) ?? coversWildcardOf(raw, dir, matcher, resolve);
	if (hit !== undefined || !dotdot) return hit;
	// `find ~/.* -delete`: the pattern `.*` names `..` too, and find does not refuse it the way `rm` does, so the folder above the pattern's folder goes with it.
	const slashed = homeSpelled(raw).replace(/\\/g, "/");
	const cut = slashed.lastIndexOf("/");
	const last = slashed.slice(cut + 1);
	// (a pattern that does not start with a dot never matches a name that does)
	if (!last.startsWith(".") || !/[*?[]/.test(last) || !wildcardSegmentMatch(last, "..")) return undefined;
	const parent = cut === -1 ? "." : cut === 0 ? "/" : slashed.slice(0, cut);
	return coversTargetOf(`${parent}/..`, dir, matcher, resolve);
}

/** `coversWildcard` of a pattern word run in `dir` (`rm -rf ~/*`, `find * -delete` from the folder above the root): the pattern, or undefined. */
function coversWildcardOf(raw: string, dir: string, matcher: BashWriteMatcher, resolve: CandidateResolver): string | undefined {
	if (matcher.coversWildcard === undefined) return undefined;
	const text = homeSpelled(raw).replace(/\\/g, "/");
	const segs = text.split("/");
	const k = segs.findIndex((s) => /[*?[]/.test(s));
	if (k === -1) return undefined;
	let prefix = segs.slice(0, k).join("/");
	if (prefix === "" && text.startsWith("/")) prefix = "/";
	else if (prefix === "") prefix = ".";
	else if (/^[A-Za-z]:$/.test(prefix)) prefix += "/";
	if (dir === "" && !isRootedPath(prefix) && prefix !== "~") return undefined;
	const abs = resolve(prefix, dir);
	if (abs === "") return undefined;
	const pattern = `${abs.replace(/\\/g, "/").replace(/\/+$/, "")}/${segs.slice(k).join("/")}`;
	return matcher.coversWildcard(pattern) ? pattern : undefined;
}

function wildcardTargetOf(text: string, dir: string, matcher: BashWriteMatcher, resolve: CandidateResolver): string | undefined {
	const segs = text.split("/");
	const k = segs.findIndex((s) => /[*?[]/.test(s));
	if (k === -1) return undefined;
	let prefix = segs.slice(0, k).join("/");
	if (prefix === "" && text.startsWith("/")) prefix = "/";
	else if (prefix === "") prefix = ".";
	else if (/^[A-Za-z]:$/.test(prefix)) prefix += "/";
	if (dir === "" && !isRootedPath(prefix)) return undefined;
	const abs = resolve(prefix, dir);
	if (abs === "") return undefined;
	const pattern = `${abs.replace(/\\/g, "/").replace(/\/+$/, "")}/${segs.slice(k).join("/")}`;
	if (matcher.matchesWildcard !== undefined) return matcher.matchesWildcard(pattern) ? pattern : undefined;
	return matcher.matchesAbs(abs) ? abs : undefined;
}

function isNameContinuation(rawNorm: string, end: number): boolean {
	if (end >= rawNorm.length) return false;
	const ch = rawNorm[end];
	if (/[a-zA-Z0-9_-]/.test(ch)) return true;
	if (ch === ".") return end + 1 < rawNorm.length && /[a-zA-Z0-9_-]/.test(rawNorm[end + 1]);
	return false;
}

function matchesFrontBoundary(rawNorm: string, idx: number, s: string): boolean {
	if (process.platform === "win32" && /^[a-z]:\//.test(s)) return true;
	if (idx === 0) return true;
	if (/^[\s'",;:`()[\]{}<>=|&$!?+]$/.test(rawNorm[idx - 1])) return true;
	const before = rawNorm.slice(0, idx);
	if (/file:\/\/(?:localhost)?$/i.test(before)) return true;
	if (process.platform === "win32" && /\/{2,}[?.]\/(?:unc)?$/i.test(before)) return true;
	return false;
}

function matchesSpellingWithBoundary(rawNorm: string, allRoots: string[]): boolean {
	for (const s of allRoots) {
		let pos = 0;
		for (;;) {
			const idx = rawNorm.indexOf(s, pos);
			if (idx === -1) break;
			if (matchesFrontBoundary(rawNorm, idx, s) && (s === "/" || !isNameContinuation(rawNorm, idx + s.length))) {
				return true;
			}
			pos = idx + 1;
		}
	}
	return false;
}

/** Characters that end a path word in code text (a `$` stays in: it marks a variable part). */
const CODE_WORD_STOP_RE = /[\s'"`,;()[\]{}<>=|&+]/;

/**
 * True when the name at `idx` of `text` belongs to an absolute literal path without `..` whose folder is not called like the
 * guarded folder's parent (`parents`): a worktree under `.../workspaces/<name>/`. Such a path cannot lead back through a `..` written
 * elsewhere in the code; an absolute path into the guarded folder is found by its own spelling.
 */
function isPlainRootedPlace(text: string, idx: number, parents: ReadonlySet<string>): boolean {
	let start = idx;
	while (start > 0 && !CODE_WORD_STOP_RE.test(text[start - 1])) start--;
	let end = idx + 1;
	while (end < text.length && !CODE_WORD_STOP_RE.test(text[end])) end++;
	// A `..` after the name in the same word (`.../workspaces/<name>/../../..`) climbs back out of the place.
	if (text.slice(idx + 1, end).split("/").some((p) => /^\.+$/.test(p))) return false;
	const parts = text.slice(start, idx).split("/");
	if (!/^(?:[a-z]:)?$/i.test(parts[0]) || parts.length < 3) return false;
	return parts.slice(1).every((p) => /^[\w.@-]+$/.test(p) && !/^\.+$/.test(p)) && !parents.has(parts[parts.length - 1].toLowerCase());
}

function hasDotDotRootReentry(rawNorm: string, allRoots: string[]): boolean {
	if (!rawNorm.includes("/..") && !rawNorm.includes("../")) return false;
	const parents = new Set(allRoots.map((r) => (r.replace(/\/+$/, "").split("/").at(-2) ?? "").toLowerCase()));
	const rootBases = [
		...new Set(
			allRoots
				.map((r) => path.posix.basename(r))
				.filter((b) => b !== "" && b !== "/" && b !== "." && b !== ".."),
		),
	];
	for (const base of rootBases) {
		const needle = `/${base}`;
		let pos = 0;
		let exempted = false;
		for (;;) {
			const idx = rawNorm.indexOf(needle, pos);
			if (idx === -1) break;
			if (!isNameContinuation(rawNorm, idx + needle.length)) {
				if (!isPlainRootedPlace(rawNorm, idx, parents)) return true;
				exempted = true;
			}
			pos = idx + 1;
		}
		// A `..` elsewhere can climb from an exempted place up to the guarded folder's parent, where a relative `<name>/...` reaches it.
		if (exempted) {
			for (let at = rawNorm.indexOf(base); at !== -1; at = rawNorm.indexOf(base, at + 1)) {
				if ((at === 0 || CODE_WORD_STOP_RE.test(rawNorm[at - 1])) && !isNameContinuation(rawNorm, at + base.length)) return true;
			}
		}
	}
	return false;
}

function unwrapRawPathToken(token: string): string {
	let s = token.trim();
	if (/^file:\/\/localhost\//i.test(s)) {
		s = s.slice("file://localhost".length);
	} else if (/^file:\/\/\//i.test(s)) {
		s = s.slice("file://".length);
	} else if (/^file:\/\//i.test(s)) {
		const rest = s.slice("file://".length);
		s = process.platform === "win32" && !/^[a-z]:\//i.test(rest) && !rest.startsWith("/") ? `//${rest}` : rest;
	} else if (/^file:\//i.test(s)) {
		s = s.slice("file:".length);
	}
	if (process.platform === "win32") {
		if (/^\/{2,}[?.]\/unc\//i.test(s)) {
			s = s.replace(/^\/{2,}[?.]\/unc\//i, "//");
		} else {
			s = s.replace(/^\/{2,}[?.]\//, "");
		}
		s = s.replace(/^\/+([a-z]:\/)/i, "$1");
		const msys = /^\/(?:cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(s);
		if (msys) s = `${msys[1]}:/${msys[2] ?? ""}`;
	}
	return s;
}

function normalizeRawPreNorm(s: string): string {
	let collapsed: string;
	if (process.platform === "win32" && s.startsWith("//") && s.length > 2 && s[2] !== "/") {
		collapsed = "//" + s.slice(2).replace(/\/+/g, "/");
	} else {
		collapsed = s.replace(/\/+/g, "/");
	}
	if (process.platform === "win32") collapsed = collapsed.toLowerCase();
	if (collapsed.length > 1) collapsed = collapsed.replace(/\/+$/, "");
	return collapsed;
}

/**
 * Absolute path-shaped runs in raw text (an inline interpreter script
 * names its targets there): POSIX "/..." or Windows "C:\\..."/"C:/...".
 * `rawNorm` is the caller's normalized text ("\\" as "/", lowercase on
 * Windows), which still resolves on disk.
 */
function rawAbsolutePathTokens(rawNorm: string): string[] {
	const runRe =
		process.platform === "win32"
			? /(?:file:\/{1,2}(?:localhost)?|[a-z]:[\\/]|\/)[^\s'",;()[\]{}<>=|&$`]*/gi
			: /(?:file:\/{1,2}(?:localhost)?|\/)[^\s'",;()[\]{}<>=|&$`]*/gi;
	const absStart = process.platform === "win32" ? /^(?:[a-z]:\/|\/)/ : /^\//;
	const tokens = [...rawNorm.matchAll(runRe)].map((m) => m[0]);
	// Three independent quote scans prevent an outer "..." script body from
	// swallowing inner '...' or `...` operands that carry spaces or URI prefixes.
	for (const re of [/'([^']*)'/g, /"([^"]*)"/g, /`([^`]*)`/g]) {
		for (const m of rawNorm.matchAll(re)) {
			const quoted = (m[1] ?? "").trim();
			if (quoted === "") continue;
			if (absStart.test(quoted) || absStart.test(unwrapRawPathToken(quoted))) {
				tokens.push(quoted);
			}
		}
	}
	return [...new Set(tokens)].filter((t) => t.length > 1);
}

/**
 * More ways a write can reach the guarded target, for callers whose target is more than a folder (agy's configuration
 * and state folders). All are optional; without them the judgement is the folder match alone.
 * - `linkedInto(abs)`: true when the existing file at `abs` is another name for a file inside the target (a hard link, which
 *   no path resolution can see through).
 * - `unknownDirName(raw)`: true when a relative path `raw` names a file of the target. It is asked only after a directory
 *   change the parser could not resolve (`cd $x`), where a bare name could be anywhere, so the name decides (fail closed).
 */
export interface LiveTargetExtras {
	linkedInto?: (abs: string) => boolean;
	unknownDirName?: (raw: string) => boolean;
	/** Leave out what the guard finds only because text it cannot follow (code, a variable's value) names the root. Where it gave up reading (`gaveUp`), a mention still counts. */
	ignoreMentions?: boolean;
}

/**
 * The first live-root path a bash command writes to, or undefined.
 * `rootSpellings` are the spellings the caller knows the root by (the
 * path it was given and its real path): an inline interpreter script is
 * judged on raw text, which can carry either one. `canonical` realpaths a
 * directory or path token (`canonicalPathForCompare`'s filesystem half in
 * the wiring): a link chain gives one repo more spellings than any fixed
 * list can hold (macOS /var vs /private/var), so every candidate path -
 * cd and install directories included - is compared in canonical form.
 */
export function findLiveBashTarget(
	command: string,
	cwd: string,
	liveRoot: string,
	resolve: CandidateResolver = (raw, dir) => resolveCandidatePath(raw, dir),
	aliasResolver?: GitAliasResolver,
	rootSpellings: string[] = [liveRoot],
	canonical: (abs: string) => string = (abs) => abs,
	extras: LiveTargetExtras = {},
): string | undefined {
	if (liveRoot === "") return undefined;
	const canon = (p: string): string => {
		if (p === "") return "";
		try {
			const c = canonical(p);
			return c === "" ? p : c;
		} catch {
			// A swallowed throw is counted like the other ones, so no per-call miss memo stores an answer this throw shaped.
			judgmentThrowCount++;
			return p;
		}
	};
	const root = normalizePathForCompare(canon(liveRoot));
	const spellings = [...new Set([...rootSpellings, liveRoot].map((s) => normalizePathForCompare(canon(s))))];
	const allRoots = [...new Set([root, ...spellings])].filter((s) => s !== "");
	// The root itself may also be spelled both ways, so the raw text is
	// matched against the real path of everything the caller reported.
	return findBashWriteTarget(
		command,
		cwd,
		{
			matchesAbs: (abs) => isInsideOrEqual(canon(abs), root) || extras.linkedInto?.(abs) === true,
			ignoreMentions: extras.ignoreMentions,
			matchesUnknownDir: extras.unknownDirName === undefined ? undefined : (raw) => (extras.unknownDirName?.(raw) === true ? liveRoot : undefined),
			rawInterpreterHit: (rawNorm, gaveUp) => {
				if (extras.ignoreMentions === true && gaveUp !== true) return undefined;
				if (matchesSpellingWithBoundary(rawNorm, allRoots)) return liveRoot;
				if (hasDotDotRootReentry(rawNorm, allRoots)) return liveRoot;
				for (const token of rawAbsolutePathTokens(rawNorm)) {
					const preNorm = normalizeRawPreNorm(unwrapRawPathToken(token));
					if (preNorm === "") continue;
					if (allRoots.some((r) => preNorm === r || preNorm.startsWith(`${r}/`))) return liveRoot;
					if (!isRootedPath(preNorm)) continue;
					const normTok = normalizePathForCompare(preNorm);
					if (normTok === "") continue;
					const canonTok = canon(normTok);
					if (allRoots.some((r) => isInsideOrEqual(normTok, r) || (canonTok !== "" && isInsideOrEqual(canonTok, r)))) {
						return liveRoot;
					}
				}
				return undefined;
			},
			matchesWildcard: (pattern) => {
				const norm = normalizePathForCompare(pattern);
				return allRoots.some((r) => wildcardPathMayBeInside(norm, r));
			},
			guardedFolderName: () => path.basename(root).toLowerCase(),
			matchesLexical: (abs) => {
				const norm = normalizePathForCompare(abs);
				return allRoots.some((r) => isInsideOrEqual(norm, r));
			},
			coversRoot: (abs) => {
				const n = coversNorm(canon(abs));
				return n !== undefined && allRoots.some((r) => coversPrefix(r, n));
			},
			coversWildcard: (pattern) => {
				const norm = normalizePathForCompare(pattern);
				return allRoots.some((r) => wildcardPathMayCover(norm, r));
			},
			rawCoversHit: (rawNorm) => {
				for (const token of rawAbsolutePathTokens(rawNorm)) {
					const pre = normalizeRawPreNorm(unwrapRawPathToken(token));
					// The trailing slash is gone from `c:/`: a bare drive is the drive root, but only when the text names a drive (`C:\`, `C:/`, `C:`), not for the switch `/c` of `cmd /c ...`.
					// (the text itself: unwrapRawPathToken reads `/c` as `c:/`, the msys spelling)
					const namesDrive = /^[a-z]:[\\/]*$/i.test(token.trim());
					if (pre === "" || !(isRootedPath(pre) || (namesDrive && /^[a-z]:$/.test(pre)))) continue;
					for (const t of new Set([pre, canon(pre)])) {
						const n = coversNorm(t);
						if (n !== undefined && allRoots.some((r) => coversPrefix(r, n))) return liveRoot;
					}
				}
				return undefined;
			},
			gitWorkTree: true,
		},
		resolve,
		aliasResolver,
	);
}

/** Top-level folders of macOS and Linux. `/tmp` is left out: emptying it is an ordinary step. */
const SYSTEM_FOLDERS = [
	...["/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib64", "/mnt", "/opt", "/proc", "/root", "/sbin", "/srv", "/sys", "/usr", "/var"],
	...["/Applications", "/Library", "/System", "/Users", "/Volumes", "/private"],
];

/** Commands that remove or move what they are given; every other command is not looked at. */
const REMOVER_RE = /(?<![\w-])(?:g?(?:rm|rmdir|unlink|shred|mv)|del|erase|rd|ri|mi|remove-item|move-item)(?![\w-])|-delete\b|\]::(?:delete|move)\(/i;

/** A `find` with its arguments, up to the end of the command (a `\;` belongs to it). */
const FIND_RE = /(?<![\w-])g?find(?=\s)(?:[^;|&\n\\]|\\[\s\S]){0,4000}/g;

/** What an `-exec` runs, up to its `;`, or a `+` right after `{}`, also written `\{\}`, `"{}"` or on the line before (anywhere else a `+` is an argument, as in findActions). */
const FIND_EXEC_RE = /\s-(?:exec|execdir|ok|okdir)\s+([\s\S]*?)(?=\s(?:\\;|["'];["'])|\s\+(?<=\{\\?\}[\s\\"']+\+)(?:[\s\\>]|$)|$)/g;

/** A `find` test that picks entries by name: its value has a letter, a digit, `_` or `~` next to the wildcards (not `'*'` or `'*.*'`). A negated one picks everything else. */
const NAMING_TEST_RE = /(?<!(?:!|-not)["']?\s{1,4})-(?:(?:i?name|i?lname|i?path|i?wholename|i?regex|samefile|inum)\s+(?:"[^"]*[\p{L}\p{N}_~]|'[^']*[\p{L}\p{N}_~]|[^\s"']*[\p{L}\p{N}_~])|empty\b)/u;
/** A negated group: the tests in it pick everything else. */
const NEGATED_GROUP_RE = /(?:!|-not)["']?\s+["']?\\?\(/;
/** A whole negated group that removes and prints nothing itself and has no group in it: it only leaves entries out (`-not \( -path ~/Library -prune \)`). */
const LEFT_OUT_RE = /(?:!|-not)["']?\s+["']?\\?\((?:(?!\s["']?-(?:delete|f?print|f?ls))[^()]){0,1000}\)["']?/g;

/**
 * The command with every `find` that picks what it removes by name (`find ~ -name .DS_Store -delete`, `... | xargs rm`) taken out: it removes what
 * matches, not the folder. Each `-o` branch needs such a test, in front of what it does and of any negated group LEFT_OUT_RE keeps. The commands of `-exec` stay, judged by their own words. The
 * expression is read as text, not evaluated: a `find` it cannot place is judged by its start folder, and one that names a system folder in its test
 * (`find / -name usr`) is taken for a pick.
 */
function withoutPickingFinds(command: string, home: string): string {
	return command.replace(FIND_RE, (whole) => {
		const commands: string[] = [];
		const tests = whole
			.replace(FIND_EXEC_RE, (_all, run: string) => (commands.push(run), " -delete"))
			// `-path "$HOME/*"` names the home folder, not entries in it.
			.replace(/\$\{?HOME\}?|(?<![^\s"'])~(?![^\s"'/])/g, ".")
			.replaceAll(home || "\0", ".")
			.replace(LEFT_OUT_RE, "");
		const picks = tests.split(/\s-or?(?=\s)/).every((branch) => {
			const at = branch.search(NAMING_TEST_RE);
			const before = branch.slice(0, at);
			return at !== -1 && !/\s-delete\b/.test(before) && !NEGATED_GROUP_RE.test(before);
		});
		return picks ? ["true", ...commands].join("; ") : whole;
	});
}

/** Most characters the lists of one command are spelled out to: `{a,b}{a,b}...` doubles with each list. */
const MAX_BRACE_TEXT = 200_000;
/** `over`: a list was not spelled out to its end, so nobody knows what it names. */
interface BraceBudget {
	left: number;
	over: boolean;
}

/** The words a bash word with brace lists stands for: `~/{,b}` is `~/` and `~/b`. Quoted braces and `{a..z}` stay as they are. Undefined without a list. */
function braceWords(word: string, budget: BraceBudget): string[] | undefined {
	let open = -1;
	const parts: string[] = [];
	let from = 0;
	let depth = 0;
	for (let i = 0; i < word.length; i++) {
		const c = word[i];
		if (c === "\\") i++;
		else if (c === "'" || c === '"') i = skipData(word, i) - 1;
		else if (c === "$" && (word[i + 1] === "{" || word[i + 1] === "(")) {
			const end = word.indexOf(word[i + 1] === "{" ? "}" : ")", i);
			if (end === -1) return undefined;
			i = end;
		} else if (c === "{") {
			if (depth++ === 0) {
				open = i;
				from = i + 1;
				parts.length = 0;
			}
		} else if (depth === 1 && c === ",") {
			parts.push(word.slice(from, i));
			from = i + 1;
		} else if (c === "}" && depth > 0 && --depth === 0 && parts.length > 0) {
			parts.push(word.slice(from, i));
			const out: string[] = [];
			for (const part of parts) {
				const one = word.slice(0, open) + part + word.slice(i + 1);
				if ((budget.left -= one.length + 1) < 0) budget.over = true;
				// (Of a list that is cut the folder in front of it is one word: a part may be empty.)
				if (budget.over) return [word.slice(0, open), ...out];
				for (const spelled of braceWords(one, budget) ?? [one]) out.push(spelled);
			}
			return out;
		}
	}
	return undefined;
}

/** The words of a list as one text. `{,x}{,x}...` stands for few words many times: a repeated one says nothing new, but the last (the target of `cp a{,}`) stays the last. */
function joinedOnce(words: string[]): string {
	return [...new Set(words.slice(0, -1)), ...words.slice(-1)].join(" ");
}

/** A bash command with its brace lists spelled out, also in the code of `bash -c '...'` and `eval '...'`. */
function withoutBraceLists(command: string, budget: BraceBudget, depth = 0): string {
	const first = command.indexOf("{");
	if (first === -1 || !command.includes(",", first)) return command;
	const inner = depth > 3 ? command : command.replace(/((?:\s-\w*c|\beval)\s+)(?:'([^']*)'|"((?:[^"\\]|\\[\s\S])*)")/g, (_all, lead: string, single: string | undefined, double: string | undefined) => (single !== undefined ? `${lead}'${withoutBraceLists(single, budget, depth + 1)}'` : `${lead}"${withoutBraceLists(double ?? "", budget, depth + 1)}"`));
	return inner.replace(/(?:\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\$\([^()\n]*\)|[^\s;&|<>()'"\\])+/g, (word) => {
		const words = word.includes("{") && word.includes(",") ? braceWords(word, budget) : undefined;
		return words === undefined ? word : joinedOnce(words);
	});
}

/** {@link withoutBraceLists} of a whole command. `over`: a list that a shell reads was cut. */
function spelledBraceLists(command: string): { text: string; over: boolean } {
	const budget = { left: MAX_BRACE_TEXT, over: false };
	const text = withoutBraceLists(command, budget);
	if (!budget.over) return { text, over: false };
	// JSON on one line in a heredoc or in `python3 -c '...'` is no list: the line itself has some, and the code a shell runs (there any list counts now).
	const line = { left: MAX_BRACE_TEXT, over: false };
	let data = "";
	let pos = 0;
	for (const body of findOpenerHeredocBodies(command)) {
		data += command.slice(pos, body.start) + command.slice(body.start, body.end).replaceAll("{", " ");
		pos = body.end;
	}
	const withoutData = withoutBraceLists(data + command.slice(pos), line, MAX_WALK_DEPTH);
	const code = { left: 0, over: false };
	walkSegments(command, "", (v) => {
		if (v.depth > 0 && !code.over) withoutBraceLists(withoutHeredocTexts(v.segment.raw), code);
	}, 0, true, {}, undefined, true);
	return line.over || code.over ? { text, over: true } : { text: withoutData, over: false };
}

/**
 * The folder a bash command would remove or move that no task removes: the home folder, the disk, a top-level system folder, a folder that holds
 * one of them, or everything in one (`rm -rf ~/*`). Undefined for every other command. Reads the text of the command, not what a script does.
 */
export function findWipeTarget(
	command: string,
	cwd: string,
	home: string = homedir(),
	resolve: CandidateResolver = (raw, dir) => resolveCandidatePath(raw, dir),
	aliasResolver?: GitAliasResolver,
): string | undefined {
	if (!REMOVER_RE.test(command)) return undefined;
	const system = process.platform === "win32" ? [process.env.SystemRoot, process.env.ProgramFiles] : SYSTEM_FOLDERS;
	const roots = [home, ...system].flatMap((p) => (p === undefined || p === "" || p === "/" ? [] : [normalizePathForCompare(p)]));
	const judge = (text: string): string | undefined => findBashWriteTarget(
		withoutPickingFinds(text, home),
		cwd,
		{
			matchesAbs: () => false,
			rawInterpreterHit: () => undefined,
			coversRoot: (abs) => {
				const n = coversNorm(abs);
				return n !== undefined && roots.some((r) => coversPrefix(r, n));
			},
			// `=` stands for any name in the folder: a pattern that takes it takes everything, `~/Down*` does not.
			coversWildcard: (pattern) => {
				const norm = normalizePathForCompare(pattern);
				return roots.some((r) => wildcardPathMayCover(norm, r) || wildcardPathMayCover(norm, `${r}/=`));
			},
		},
		resolve,
		aliasResolver,
	);
	const found = judge(command);
	if (found !== undefined) return found;
	const lists = spelledBraceLists(command);
	if (lists.over) return "a brace list too long to read";
	return lists.text === command ? undefined : judge(lists.text);
}

/** Reason of a refused removal of the home folder or a system folder. */
export function buildWipeReason(target: string): string {
	return (
		`${GUARDRAILS_TAG} The command was not run: it removes or moves ${target}, which is or holds the home folder, the disk or a system folder. ` +
		"Name the folder inside it that should go. If the user really wants this, the user runs it in a terminal."
	);
}

/**
 * A path as the covering check compares it: slashes forward, no trailing slash, lower case on Windows, `..` folded. A drive root
 * (`c:`, never `path.resolve`d: that is the current folder of the drive) and the root `/` come out as `c:` and the empty string.
 */
function coversNorm(p: string): string | undefined {
	if (p === "") return undefined;
	if (/^(?:[A-Za-z]:)?[\\/]*$/.test(p)) {
		const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
		return process.platform === "win32" ? s.toLowerCase() : s;
	}
	return normalizePathForCompare(p);
}

/** True when `root` (normalized) is `above` (from coversNorm) or inside it. A string comparison: a drive root or `/` must not go through `path.resolve`. */
function coversPrefix(root: string, above: string): boolean {
	return root === above || root.startsWith(`${above}/`);
}

/** File name of the pre-push verification records inside a git dir. */
export const VERIFY_RECORD_FILENAME = "xiegent-verify.json";

/**
 * True when an absolute path is inside (or is) a `.git` directory, or is
 * a verify-record file anywhere. Direct writes there forge guardrails
 * state (a hand-written xiegent-verify.json would pass every later
 * push), so edit/write/bash writes to such paths are always blocked.
 */
export function isGitDirOrVerifyPath(absPath: string): boolean {
	const segs = normalizePathForCompare(absPath).split("/").filter((s) => s !== "");
	if (segs.length === 0) return false;
	if (segs[segs.length - 1] === VERIFY_RECORD_FILENAME) return true;
	return segs.includes(".git");
}

/**
 * True when a wildcard path segment carries enough literal text of the name it would match: for `.git`, two literal
 * characters (`.g?t`, `.git`, `.g*`) or a fixed four-character pattern with one (`.???`); for the record file, six
 * or more literal characters occurring in its name in order (`*verify*`, `xiegent-v*`, `xiege*verif*.json`).
 * A segment of only `*`/`?` or a short suffix such as `*.json` does not.
 */
function wildcardNamesLiterally(segment: string, name: string): boolean {
	// A class of one character (`[.]`, `[g]`) is that character; any other class stands for one unknown character, like `?`.
	const bare = segment.replace(/\[([^\]])\]/g, "$1").replace(/\[[^\]]*\]/g, "?");
	const literal = bare.replace(/[*?]/g, "");
	// `.git`: two literal characters, or a fixed four-character pattern with one (`.???`, `?g??`).
	if (name === ".git") return bare.startsWith(".") || literal.length >= 2 || (!bare.includes("*") && bare.length === 4 && literal.length >= 1);
	// The record file: six or more literal characters that occur in the name in the same order (`xiege*verif*.json`, `*verify*`).
	if (literal.length < 6) return false;
	const lowerName = name.toLowerCase();
	let at = 0;
	for (const ch of literal.toLowerCase()) {
		at = lowerName.indexOf(ch, at);
		if (at === -1) return false;
		at++;
	}
	return true;
}

/** The first git-dir / verify-record path a bash command writes to, or undefined. */
export function findGitDirBashTarget(
	command: string,
	cwd: string,
	resolve: CandidateResolver = (raw, dir) => resolveCandidatePath(raw, dir),
	aliasResolver?: GitAliasResolver,
	ignoreMentions = false,
): string | undefined {
	return findBashWriteTarget(
		command,
		cwd,
		{
			matchesAbs: (abs) => isGitDirOrVerifyPath(abs),
			ignoreMentions,
			rawInterpreterHit: (rawNorm, gaveUp) => {
				if (ignoreMentions && gaveUp !== true) return undefined;
				if (rawNorm.includes(VERIFY_RECORD_FILENAME)) return VERIFY_RECORD_FILENAME;
				return rawNorm.includes("/.git/") || rawNorm.endsWith("/.git") ? ".git" : undefined;
			},
			// A relative `.git/...` or record name is one in whatever
			// directory an unreadable cd landed in, so the name decides.
			matchesUnknownDir: (raw) => (isGitDirOrVerifyPath(path.resolve(path.sep, raw)) ? raw.trim() : undefined),
			matchesWildcard: (pattern) => {
				const segs = normalizePathForCompare(pattern).split("/").filter((s) => s !== "");
				const last = segs[segs.length - 1];
				// `dist/*`, `build/*.json` and `*` name no `.git` and no record: a segment counts only with enough literal text of the name it may match.
				return segs.some((s) => wildcardNamesLiterally(s, ".git") && wildcardSegmentMatch(s, ".git")) || (last !== undefined && wildcardNamesLiterally(last, VERIFY_RECORD_FILENAME) && wildcardSegmentMatch(last, VERIFY_RECORD_FILENAME));
			},
		},
		resolve,
		aliasResolver,
	);
}

/** Git-dir write block reason. */
export function buildGitDirWriteReason(target: string): string {
	return (
		`${GUARDRAILS_TAG} Blocked a write to ${target}: files inside the git directory ` +
		`(including ${VERIFY_RECORD_FILENAME}, the pre-push verification records) are ` +
		`guardrails/git-owned state, not editable files - a hand-written record would forge ` +
		`a verification that never ran. Records are written only when a verify command ` +
		`actually runs and exits 0; run the verify command instead, and use git itself ` +
		`(for example \`git config\`) for anything else under .git.`
	);
}

/** Live-edit block reason. */
export function buildLiveReason(target: string, root: string): string {
	return (
		`${GUARDRAILS_TAG} Blocked a change to the live xiegent checkout: ${target} is inside ${root}, ` +
		`${GUARD_TEXT.liveCheckout} Use \`git worktree add\` to create a separate worktree and work there instead. ` +
		`If this edit is deliberate, run /allow-live-edit on first.`
	);
}

// ---------------------------------------------------------------------------
// Pre-push verification: push detection, command matching, requirement shape.
// ---------------------------------------------------------------------------

/**
 * One git invocation that is (or may alias to) a push, and the directory
 * it runs against (-C / --work-tree applied). `alias` is set when the
 * subcommand word is not a known git builtin: the wiring resolves it
 * against git config (aliases cannot shadow builtins, so builtin names
 * never need the lookup).
 */
export interface GitPushInvocation {
	/** Directory the push runs in; "" when an earlier cd left it unknown and the invocation names no repo itself. */
	dir: string;
	alias?: string;
	/** Absolute --git-dir / GIT_DIR target, when one was given statically. */
	gitDir?: string;
	/** Absolute --work-tree / GIT_WORK_TREE target, when given statically. */
	workTree?: string;
}

/** Git builtin subcommands (porcelain + plumbing). An alias cannot shadow these. */
export const GIT_BUILTIN_SUBCOMMANDS = new Set([
	"add", "am", "annotate", "apply", "archive", "backfill", "bisect", "blame", "branch",
	"bugreport", "bundle", "cat-file", "check-attr", "check-ignore", "check-mailmap",
	"check-ref-format", "checkout", "checkout-index", "cherry", "cherry-pick", "clean",
	"clone", "column", "commit", "commit-graph", "commit-tree", "config", "count-objects",
	"credential", "credential-cache", "credential-store", "describe", "diagnose", "diff",
	"diff-files", "diff-index", "diff-tree", "difftool", "fast-export", "fast-import", "fetch",
	"fetch-pack", "filter-branch", "fmt-merge-msg", "for-each-ref", "for-each-repo",
	"format-patch", "fsck", "fsmonitor--daemon", "gc", "get-tar-commit-id", "grep",
	"hash-object", "help", "hook", "index-pack", "init", "init-db", "instaweb",
	"interpret-trailers", "log", "ls-files", "ls-remote", "ls-tree", "mailinfo", "mailsplit",
	"maintenance", "merge", "merge-base", "merge-file", "merge-index", "merge-one-file",
	"merge-tree", "mergetool", "mktag", "mktree", "multi-pack-index", "mv", "name-rev",
	"notes", "pack-objects", "pack-redundant", "pack-refs", "patch-id", "prune",
	"prune-packed", "pull", "push", "quiltimport", "range-diff", "read-tree", "rebase",
	"receive-pack", "reflog", "refs", "remote", "repack", "replace", "repo", "replay",
	"request-pull", "rerere", "reset", "restore", "rev-list", "rev-parse", "revert", "rm",
	"scalar", "send-email", "send-pack", "shortlog", "show", "show-branch", "show-index",
	"show-ref", "sparse-checkout", "stash", "status", "stripspace", "submodule", "switch",
	"symbolic-ref", "tag", "unpack-file", "unpack-objects", "update-index", "update-ref",
	"update-server-info", "upload-archive", "upload-pack", "var", "verify-commit",
	"verify-pack", "verify-tag", "version", "whatchanged", "worktree", "write-tree",
]);

/** Inline `-c alias.<name>=<value>` definitions (last one wins, as in git), keyed by lowercase name. */
function buildInlineAliasMap(globals: string[]): Map<string, string> {
	const map = new Map<string, string>();
	for (let i = 0; i < globals.length; i++) {
		const g = globals[i];
		let value: string | undefined;
		if (g === "-c") value = globals[i + 1];
		else if (g.startsWith("-c") && g.length > 2) value = g.slice(2);
		if (value === undefined) continue;
		const eq = value.indexOf("=");
		const key = eq === -1 ? value : value.slice(0, eq);
		const name = /^alias\.(.+)$/i.exec(key)?.[1];
		if (name !== undefined && name !== "") map.set(name.toLowerCase(), eq === -1 ? "" : value.slice(eq + 1));
	}
	return map;
}

/** What one git alias value provably expands to, judged without git config. */
export type GitAliasClassification =
	| { kind: "push" }
	| { kind: "not-push" }
	| { kind: "unknown" }
	| { kind: "alias"; names: string[] };

const ALIAS_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]*$/;
const PUSH_WORD_PATTERN = /(?:^|[^A-Za-z0-9_-])push(?:$|[^A-Za-z0-9_-])/;
const GIT_WORD_PATTERN = /(?:^|[^A-Za-z0-9_-])git(?:$|[^A-Za-z0-9_-])/;

/**
 * Classifies one alias value (config or `-c`) after stripping shell
 * quoting the way git's alias splitting does (`"'push'"` is push). A `!`
 * shell alias is a push when its body holds `push` as a word anywhere -
 * the body may hide the invocation inside a shell function
 * (`!f(){ git push "$@"; }; f`) that no segment walk can attribute -
 * or when a git invocation in it cannot be fully resolved; anything
 * ambiguous is "unknown", which callers treat as a push (fail closed).
 */
export function classifyGitAliasValue(value: string): GitAliasClassification {
	const trimmed = value.trim();
	if (trimmed === "") return { kind: "unknown" };
	if (trimmed.startsWith("!")) {
		const body = trimmed.slice(1);
		if (PUSH_WORD_PATTERN.test(body)) return { kind: "push" };
		let gitCount = 0;
		let unresolved = false;
		walkSegments(body, "", (v) => {
			if (v.base !== "git" || v.commandWords.length === 0) return;
			gitCount++;
			const parsed = parseGitInvocation(v.commandWords.slice(1).map((w) => w.text));
			const sub = parsed.subcommand;
			if (sub === undefined) {
				if (!parsed.globals.some((g) => g === "-v" || g === "--version" || g === "-h" || g === "--help")) unresolved = true;
			} else if (!GIT_BUILTIN_SUBCOMMANDS.has(sub) && !ALIAS_NAME_PATTERN.test(sub)) {
				unresolved = true;
			}
		});
		const inner = collectGitPushes(body, "");
		if (inner.some((p) => p.alias === undefined)) return { kind: "push" };
		const names = inner.map((p) => p.alias).filter((a): a is string => a !== undefined);
		if (unresolved) return { kind: "unknown" };
		if (names.length > 0) return { kind: "alias", names };
		if (gitCount === 0 && GIT_WORD_PATTERN.test(body)) return { kind: "unknown" };
		return { kind: "not-push" };
	}
	const words = rawWordTexts(trimmed);
	if (words.length === 0) return { kind: "unknown" };
	// An `!` hidden behind quoting (`"!git push"`) still runs as a shell alias.
	if (words[0].startsWith("!")) return classifyGitAliasValue(`!${trimmed.slice(trimmed.indexOf("!") + 1)}`);
	const [sub] = words;
	const subLower = sub.toLowerCase();
	if (subLower === "push") return { kind: "push" };
	// git word-splits the value and re-parses it as `git <words>`, so an
	// option in front (`-c alias.x=push x` runs a push, `-C <repo> push` and
	// `--no-pager push` are refused as environment changes, other spellings
	// report the alias) cannot be told apart here: fail closed.
	if (sub.startsWith("-")) return { kind: "unknown" };
	if (GIT_BUILTIN_SUBCOMMANDS.has(subLower)) return { kind: "not-push" };
	return ALIAS_NAME_PATTERN.test(sub) ? { kind: "alias", names: [sub] } : { kind: "unknown" };
}

type InlineAliasResolution = "push" | "not-push" | "unknown" | "missing";

/** Resolves an alias chain using only inline `-c` definitions (no git config). */
function resolveInlineAlias(name: string, map: Map<string, string>, seen: Set<string> = new Set(), depth = 0): InlineAliasResolution {
	if (depth > 8) return "unknown";
	const key = name.toLowerCase();
	if (seen.has(key)) return "unknown";
	const value = map.get(key);
	if (value === undefined) return "missing";
	const classified = classifyGitAliasValue(value);
	if (classified.kind !== "alias") return classified.kind;
	let sawUnknown = false;
	let sawMissing = false;
	for (const next of classified.names) {
		const resolved = resolveInlineAlias(next, map, new Set([...seen, key]), depth + 1);
		if (resolved === "push") return "push";
		if (resolved === "unknown") sawUnknown = true;
		if (resolved === "missing") sawMissing = true;
	}
	if (sawUnknown) return "unknown";
	return sawMissing ? "missing" : "not-push";
}

/** Splits one `NAME=value` word, or returns undefined. */
function splitAssignment(text: string): { name: string; value: string } | undefined {
	const matched = /^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/s.exec(text);
	// Windows reads environment names without case, so the git ones are kept upper-case (`Git_Dir=x` is `GIT_DIR=x`).
	return matched ? { name: /^git_/i.test(matched[1]) ? matched[1].toUpperCase() : matched[1], value: matched[2] } : undefined;
}

/**
 * Environment assignments in force for one segment: exported ones from
 * earlier segments, leading `NAME=value` prefixes and the ones in front
 * of wrappers (`env GIT_DIR=... git ...`). Raw words are read last so a
 * quoted Windows path value survives with its backslashes.
 */
function segmentEnvMap(v: SegmentVisit, exported?: Map<string, string>): Map<string, string> {
	const env = new Map(exported ?? []);
	const put = (text: string): void => {
		const assignment = splitAssignment(text);
		if (assignment) env.set(assignment.name, assignment.value);
	};
	for (const w of v.segment.assignments) put(w.text);
	const prefixLength = Math.max(0, v.words.length - v.commandWords.length);
	for (const w of v.words.slice(0, prefixLength)) put(w.text);
	const raw = rawWordTexts(segmentHeadRaw(v.segment));
	const gitIdx = raw.findIndex((t) => ["git", "pwsh", "powershell"].includes(baseName(t)));
	if (gitIdx > 0) for (const t of raw.slice(0, gitIdx)) put(t);
	return env;
}

/** Env names that can inject alias definitions, so plain config lookup cannot be trusted. */
const GIT_CONFIG_SUSPECT_ENV = new Set([
	"GIT_CONFIG",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_SYSTEM",
	"GIT_CONFIG_PARAMETERS",
]);

function isSuspectConfigEnvName(name: string): boolean {
	return GIT_CONFIG_SUSPECT_ENV.has(name) || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name);
}

/** The repo a git invocation aims at: cwd after -C, plus --git-dir/--work-tree (or the GIT_DIR/GIT_WORK_TREE env). */
interface GitInvocationTarget {
	dir: string;
	gitDir?: string;
	workTree?: string;
}

function gitInvocationTarget(v: SegmentVisit, globals: string[], env: Map<string, string>): GitInvocationTarget {
	const rawToks = rawWordTexts(segmentHeadRaw(v.segment));
	const rawCDirs = rawOptionValues(rawToks, "-C");
	const rawGitDirs = rawOptionValues(rawToks, "--git-dir", "git-dir");
	const rawWorkTrees = rawOptionValues(rawToks, "--work-tree", "work-tree");
	let cIdx = 0;
	let gIdx = 0;
	let wIdx = 0;
	let dir = v.cwd;
	let gitDir: string | undefined;
	let workTree: string | undefined;
	const take = (rawValue: string | undefined, parsedValue: string | undefined, base: string): string | undefined => {
		for (const candidate of [rawValue, parsedValue]) {
			if (candidate === undefined) continue;
			// A relative value means nothing against an unknown directory.
			if (base === "" && !isRootedPath(candidate)) continue;
			const resolved = resolveCandidatePath(candidate, base);
			if (resolved !== "") return resolved;
		}
		return undefined;
	};
	for (let i = 0; i < globals.length; i++) {
		const g = globals[i];
		if (g === "-C" && i + 1 < globals.length) {
			dir = take(rawCDirs[cIdx++], globals[i + 1], dir) ?? dir;
			i++;
		} else if (g === "--git-dir" && i + 1 < globals.length) {
			gitDir = take(rawGitDirs[gIdx++], globals[i + 1], dir) ?? gitDir;
			i++;
		} else if (g.startsWith("--git-dir=")) {
			gitDir = take(rawGitDirs[gIdx++], g.slice("--git-dir=".length), dir) ?? gitDir;
		} else if (g === "--work-tree" && i + 1 < globals.length) {
			workTree = take(rawWorkTrees[wIdx++], globals[i + 1], dir) ?? workTree;
			i++;
		} else if (g.startsWith("--work-tree=")) {
			workTree = take(rawWorkTrees[wIdx++], g.slice("--work-tree=".length), dir) ?? workTree;
		}
	}
	if (gitDir === undefined) {
		const envGitDir = env.get("GIT_DIR");
		if (envGitDir !== undefined) gitDir = take(envGitDir, undefined, dir);
	}
	if (workTree === undefined) {
		const envWorkTree = env.get("GIT_WORK_TREE");
		if (envWorkTree !== undefined) workTree = take(envWorkTree, undefined, dir);
	}
	const target: GitInvocationTarget = { dir };
	if (gitDir !== undefined) target.gitDir = gitDir;
	if (workTree !== undefined) target.workTree = workTree;
	return target;
}

const GIT_CONFIG_READ_OPS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool", "--list", "-l"]);
const GIT_CONFIG_WRITE_OPS = new Set(["--add", "--replace-all", "--unset", "--unset-all", "--rename-section", "--remove-section", "--edit", "-e"]);

/**
 * How one `alias.<name>` reads from git config in a directory: the value,
 * or `failed` when git could not answer (unreadable config), which is
 * unknown rather than an undefined alias.
 */
export type GitAliasResolver = (name: string, dir: string) => { value: string | undefined; failed: boolean };

/** Alias chain limit while expanding an invocation for the write scan. */
const MAX_ALIAS_DEPTH = 8;

/** One git command line a segment really runs, after alias expansion. */
interface GitExpansion {
	sub: string | undefined;
	rest: string[];
	/** Words to recover Windows paths from; empty means "use the segment's raw words". */
	rawWords: string[];
}

/** Values of a `--name value` / `--name=value` argument, in textual order. */
function longValues(toks: string[], names: string[]): string[] {
	const values: string[] = [];
	for (let i = 0; i < toks.length; i++) {
		if (names.includes(toks[i]) && i + 1 < toks.length) values.push(toks[i + 1]);
		for (const name of names) {
			if (toks[i].startsWith(`${name}=`)) values.push(toks[i].slice(name.length + 1));
		}
	}
	return values;
}

/** Values of a `-f value` / `-fvalue` short option, in textual order. */
function shortValues(toks: string[], flag: string): string[] {
	const values: string[] = [];
	for (let i = 0; i < toks.length; i++) {
		if (toks[i] === `-${flag}` && i + 1 < toks.length) values.push(toks[i + 1]);
		else if (toks[i].startsWith(`-${flag}`) && toks[i].length > 2 && !toks[i].startsWith("--")) values.push(toks[i].slice(2));
	}
	return values;
}

/** Output-path options of any invocation (`--output`, `--output-directory`, `-o`). */
function outputCandidates(toks: string[]): string[] {
	return [...longValues(toks, ["--output", "--output-directory"]), ...shortValues(toks, "o")];
}

/**
 * The value git uses for `alias.<name>`: the inline `-c` definition (the
 * last one wins, as in git) or git config. `none` is git's "not a git
 * command" (nothing runs), `unknown` is a definition the guard cannot
 * read - a directory it cannot inspect or a config git fails to parse.
 */
function aliasValueFor(
	name: string,
	dir: string,
	inline: Map<string, string>,
	aliasResolver: GitAliasResolver | undefined,
): { kind: "value"; value: string } | { kind: "none" } | { kind: "unknown" } {
	const defined = inline.get(name.toLowerCase());
	if (defined !== undefined) return { kind: "value", value: defined };
	if (aliasResolver === undefined || dir === "") return { kind: "unknown" };
	const read = aliasResolver(name, dir);
	if (read.failed) return { kind: "unknown" };
	return read.value === undefined ? { kind: "none" } : { kind: "value", value: read.value };
}

type GitExpansionResult =
	| { kind: "commands"; commands: GitExpansion[] }
	| { kind: "shell"; body: string }
	| { kind: "unknown" };

/**
 * The command lines `git <sub> <rest>` really runs, with alias names
 * expanded the way git expands them: the alias value's words replace the
 * name and the invocation's own arguments follow them, chains are
 * followed through inline `-c` and config definitions, and a `!` shell
 * body is handed back for a shell scan. An empty value or one starting
 * with an option runs nothing (git refuses both), and a value the guard
 * cannot read stays `unknown` so the caller can fail closed on the
 * output options it can still see.
 */
function expandGitSubcommand(
	sub: string,
	rest: string[],
	dir: string,
	inline: Map<string, string>,
	aliasResolver: GitAliasResolver | undefined,
	seen: Set<string>,
): GitExpansionResult {
	if (!ALIAS_NAME_PATTERN.test(sub)) return { kind: "unknown" };
	// A builtin can never be shadowed by an alias, so it is the real command.
	if (GIT_BUILTIN_SUBCOMMANDS.has(sub.toLowerCase())) {
		return { kind: "commands", commands: [{ sub: sub.toLowerCase(), rest, rawWords: [] }] };
	}
	const key = sub.toLowerCase();
	if (seen.has(key) || seen.size > MAX_ALIAS_DEPTH) return { kind: "unknown" };
	const alias = aliasValueFor(sub, dir, inline, aliasResolver);
	if (alias.kind === "none") return { kind: "commands", commands: [] };
	if (alias.kind === "unknown") return { kind: "unknown" };
	const trimmed = alias.value.trim();
	if (trimmed === "") return { kind: "commands", commands: [] };
	if (trimmed.startsWith("!")) return { kind: "shell", body: trimmed.slice(1) };
	const words = rawWordTexts(trimmed);
	if (words.length === 0 || words[0].startsWith("-")) return { kind: "commands", commands: [] };
	const nested = parseGitInvocation([...words, ...rest]);
	if (nested.subcommand === undefined) return { kind: "unknown" };
	// Inline -c definitions apply to the whole invocation, so the nested
	// lookup sees them plus any added by the alias value itself.
	const nestedInline = new Map(inline);
	for (const [name, value] of buildInlineAliasMap(nested.globals)) nestedInline.set(name, value);
	const result = expandGitSubcommand(
		nested.subcommand,
		nested.rest,
		dir,
		nestedInline,
		aliasResolver,
		new Set([...seen, key]),
	);
	if (result.kind !== "commands") return result;
	const rawWords = [...words, ...rest];
	return { kind: "commands", commands: result.commands.map((c) => ({ ...c, rawWords })) };
}

/**
 * The guarded path one (already alias-expanded) git command line writes to
 * through git's own file-writing options, or undefined. Only explicit
 * outputs count (--output/--output-directory on any subcommand, -o for
 * archive / format-patch, `bundle create <file>`, a config write through
 * --file/-f, format-patch's default output directory); git's own state
 * writes never do. Relative outputs are judged against the post-`-C`
 * directory and the shell cwd both (fail closed).
 */
function gitExpansionWriteTarget(
	exp: GitExpansion,
	rawToks: string[],
	bases: string[],
	matcher: BashWriteMatcher,
	resolve: CandidateResolver,
): string | undefined {
	const sub = exp.sub;
	const rest = exp.rest;
	const candidates: string[] = [
		...longValues(rest, ["--output", "--output-directory"]),
		...longValues(rawToks, ["--output", "--output-directory"]),
	];
	if (sub === "archive" || sub === "format-patch") {
		candidates.push(...shortValues(rest, "o"), ...shortValues(rawToks, "o"));
	}
	if (sub === "format-patch" && !rest.includes("--stdout") && candidates.length === 0) {
		for (const base of bases) if (base !== "" && matcher.matchesAbs(base)) return base;
	}
	if (sub === "bundle" && rest[0] === "create") {
		const file = rest.slice(1).find((t) => isOperandText(t));
		if (file !== undefined) candidates.push(file);
		const bundleIdx = rawToks.findIndex((t) => t === "bundle");
		if (bundleIdx >= 0 && rawToks[bundleIdx + 1] === "create") {
			const rawFile = rawToks.slice(bundleIdx + 2).find((t) => isOperandText(t));
			if (rawFile !== undefined) candidates.push(rawFile);
		}
	}
	if (sub === "config" && !rest.some((t) => GIT_CONFIG_READ_OPS.has(t))) {
		const files = [...longValues(rest, ["--file"]), ...longValues(rawToks, ["--file"]), ...shortValues(rest, "f"), ...shortValues(rawToks, "f")];
		const operands = rest.filter((t) => isOperandText(t) && !files.includes(t));
		if (files.length > 0 && (rest.some((t) => GIT_CONFIG_WRITE_OPS.has(t)) || operands.length >= 2)) candidates.push(...files);
	}
	for (const candidate of [...new Set(candidates)]) {
		for (const base of bases) {
			const abs = resolve(candidate, base);
			if (abs !== "" && matcher.matchesAbs(abs)) return abs;
		}
	}
	return undefined;
}

/**
 * The guarded path a git segment writes to through git's own
 * file-writing options, or undefined. Alias names are expanded first (see
 * expandGitSubcommand), so `git -c alias.dump="log --output=.git/x" dump`
 * is judged as the `git log` it runs; a `!` alias body is scanned as the
 * shell command it is; and an alias whose value cannot be read is judged
 * by the output options still visible on the command line.
 */
function gitSegmentWriteTarget(
	v: SegmentVisit,
	matcher: BashWriteMatcher,
	resolve: CandidateResolver,
	aliasResolver?: GitAliasResolver,
	seen: Set<string> = new Set(),
	envTouched = false,
	exported?: Map<string, string>,
): string | undefined {
	try {
		const parsed = parseGitInvocation(v.commandWords.slice(1).map((w) => w.text));
		const target = gitInvocationTarget(v, parsed.globals, segmentEnvMap(v, exported));
		const bases = [...new Set([target.dir, v.cwd])];
		const rawToks = rawWordTexts(segmentHeadRaw(v.segment));
		const sub = parsed.subcommand;
		const expanded: GitExpansionResult =
			sub === undefined
				? { kind: "commands", commands: [{ sub: undefined, rest: parsed.rest, rawWords: [] }] }
				: expandGitSubcommand(sub, parsed.rest, target.dir, buildInlineAliasMap(parsed.globals), aliasResolver, seen);
		const outputHit = (): string | undefined => {
			if (expanded.kind === "unknown") {
				// Nothing provable about the subcommand, so only the output options
				// still on the command line can name a guarded path.
				const candidates = [...outputCandidates(parsed.rest), ...outputCandidates(rawToks)];
				for (const candidate of [...new Set(candidates)]) {
					for (const base of bases) {
						const abs = resolve(candidate, base);
						if (abs !== "" && matcher.matchesAbs(abs)) return abs;
					}
				}
				return undefined;
			}
			if (expanded.kind === "shell") {
				// Git appends the call's own arguments to a shell alias body
				// (`!git log` + `--output=.git/x`), so they can name a guarded path too.
				const callCandidates = [...outputCandidates(parsed.rest), ...outputCandidates(rawToks)];
				for (const candidate of [...new Set(callCandidates)]) {
					for (const base of bases) {
						const abs = resolve(candidate, base);
						if (abs !== "" && matcher.matchesAbs(abs)) return abs;
					}
				}
				const aliasSeen = new Set([...seen, (sub ?? "").toLowerCase()]);
				for (const base of bases) {
					if (base === "") continue;
					// The body runs in sh, so it is not read as PowerShell too.
					const hit = findBashWriteTarget(expanded.body, base, matcher, resolve, aliasResolver, aliasSeen, { noPowerShell: true, nested: true });
					if (hit !== undefined) return hit;
				}
				return undefined;
			}
			for (const exp of expanded.commands) {
				const hit = gitExpansionWriteTarget(exp, exp.rawWords.length > 0 ? exp.rawWords : rawToks, bases, matcher, resolve);
				if (hit !== undefined) return hit;
			}
			return undefined;
		};
		// The explicit-output judgement comes first for every git command, the
		// live allow list included (re-review 6 finding 1).
		const hit = outputHit();
		if (hit !== undefined) return hit;
		if (matcher.gitWorkTree === true) {
			// An index, object store or common dir inside the live checkout is a write to it whatever folder git runs in.
			const pathEnv = segmentEnvMap(v, exported);
			for (const name of ["GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
				const value = pathEnv.get(name);
				if (value === undefined || value === "") continue;
				for (const base of bases) {
					const abs = resolve(value, base);
					if (abs !== "" && matcher.matchesAbs(abs)) return abs;
				}
			}
		}
		if (matcher.gitWorkTree === true) {
			return liveGitWriteTarget(v, parsed, target, expanded, bases, rawToks, matcher, resolve, envTouched);
		}
	} catch {
		// One unparsable git segment must not break the scan.
		judgmentThrowCount++;
	}
	return undefined;
}

/** A plain branch or ref name (`-b <name>`, a worktree start point such as `origin/main` or `HEAD~1`). */
const LIVE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*(?:[~^][0-9]*)*$/;

/**
 * The `-c` flags the agy non-interactive git hook (WP-B2 P5, `hooks/git-env.mjs`
 * `NONINTERACTIVE_GIT_CONFIGS`) puts right after `git`. The live allow list
 * reads a command the same with or without them, so its judgement does not
 * depend on whether that hook ran first: exact spelling only, in any order,
 * each at most once. Any other `-c`, another value for the same key, a second
 * copy or a case variant still fails closed.
 */
export const LIVE_GIT_NONINTERACTIVE_FLAGS: readonly string[] = Object.freeze(["-c core.editor=true", "-c sequence.editor=false", "-c core.pager=cat", "-c credential.interactive=never"]);

const LIVE_GIT_NONINTERACTIVE_PAIRS = new Set(LIVE_GIT_NONINTERACTIVE_FLAGS.map((flag) => flag.slice("-c ".length)));

/**
 * The git words (after `git`) without the first copy of each
 * LIVE_GIT_NONINTERACTIVE_FLAGS pair among the first `globalCount` words (the
 * global options `parseGitInvocation` consumed). A pair inside that range is
 * always the value of the `-c` right before it: a word that does not start
 * with `-` and is not an option's value is the subcommand, which lies outside
 * the range.
 */
function withoutNoninteractiveFlags(words: string[], globalCount: number): { words: string[]; globalCount: number } {
	const used = new Set<string>();
	const out: string[] = [];
	let kept = globalCount;
	for (let i = 0; i < words.length; i++) {
		const pair = words[i + 1];
		if (i + 1 < globalCount && words[i] === "-c" && LIVE_GIT_NONINTERACTIVE_PAIRS.has(pair) && !used.has(pair)) {
			used.add(pair);
			kept -= 2;
			i++;
			continue;
		}
		out.push(words[i]);
	}
	return { words: out, globalCount: kept };
}

/** git global options that set no config, path or program: only `-C <dir>`, `--no-pager` and `-P`. */
function gitGlobalsPlain(globals: string[]): boolean {
	for (let i = 0; i < globals.length; i++) {
		const g = globals[i];
		if (g === "-C") {
			const dir = globals[i + 1];
			if (dir === undefined || dir.startsWith("-")) return false;
			i++;
			continue;
		}
		if (g !== "--no-pager" && g !== "-P") return false;
	}
	return true;
}

/** A plain branch name for `fetch origin`: no refspec (`:`, `+`), no option, no `~`/`^` suffix. */
const LIVE_GIT_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** `fetch` with nothing, or with `origin`, plain branch names after it and one `-q`/`--quiet` before or after `origin`. */
function fetchArgsPlain(args: string[]): boolean {
	const quiet = args.findIndex((a) => a === "-q" || a === "--quiet");
	const [remote, ...branches] = args.filter((_, i) => i !== quiet);
	// `tag <name>` is a refspec of two words that writes a local tag.
	return args.length === 0 || (remote === "origin" && branches.every((b) => b !== "tag" && LIVE_GIT_BRANCH_RE.test(b)));
}

/**
 * True when the words the parser shows are the very words git gets. In nested code the program in front may add or fill in
 * words, so nothing there counts. Typed directly, the parser blanks a substitution before the words exist and drops an empty
 * word (`''`); a variable, arithmetic, a glob or a brace list still shows in its word, quoted or not, and an extended glob
 * (`@(x)`) only in the raw text.
 */
function gitWordsLiteral(v: SegmentVisit, rawToks: string[]): boolean {
	if (v.nested === true || v.segment.substitutions.length > 0 || rawToks.includes("")) return false;
	return !/[@+!]\(/.test(segmentHeadRaw(v.segment)) && !v.commandWords.some((w) => /[$`*?[\]{}]/.test(w.text));
}

/**
 * Git's words after its subcommand the way bash hands them on: the raw words, which keep the backslash the parser drops
 * inside double quotes (`"C:\wt"`, `"\origin"`), without the redirection targets among them. Undefined when they do not
 * line up with the parsed words.
 */
function rawGitArgs(v: SegmentVisit, rawToks: string[], sub: string, args: string[]): string[] | undefined {
	const bare = (w: string): string => w.replace(/\\/g, "");
	const out = rawToks.slice(rawToks.indexOf(sub) + 1);
	for (const { op, target } of v.segment.redirects) {
		// `2>&1` names no file, and the raw words leave it out already.
		if (op.endsWith("&") && /^[0-9-]+$/.test(target)) continue;
		const exact = out.indexOf(target);
		const at = exact === -1 ? out.findIndex((w) => bare(w) === bare(target)) : exact;
		if (at !== -1) out.splice(at, 1);
	}
	return out.length === args.length && out.every((w, i) => bare(w) === bare(args[i])) ? out : undefined;
}

/**
 * The words after `worktree add`, when they are exactly a new folder path,
 * optionally `-b <name>`, `-q` and `--detach` (before or after it) and one start point.
 */
function worktreeAddPath(words: string[]): string | undefined {
	let folder: string | undefined;
	let named = false;
	let startPoint = false;
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		if (w === "-b" && !named) {
			const name = words[i + 1];
			if (name === undefined || !LIVE_GIT_REF_RE.test(name)) return undefined;
			named = true;
			i++;
			continue;
		}
		if (w === "-q" || w === "--detach") continue;
		// resolveCandidatePath drops a leading `@` or blank and reads `~` as the home. Git keeps the first two as part of the name, and the `~` too unless the shell expanded it.
		if (/^(?:[-@~\s]|$)/.test(w)) return undefined;
		if (folder === undefined) folder = w;
		else if (!startPoint && LIVE_GIT_REF_RE.test(w)) startPoint = true;
		else return undefined;
	}
	return folder;
}

/**
 * The live allow list for a git invocation aimed at the live checkout (spec
 * F16, to-do 28). The aimed-at folder is the work tree `gitInvocationTarget`
 * resolves (`--work-tree`/`GIT_WORK_TREE`, else the directory after `-C` and
 * `cd`), and a `--git-dir`/`GIT_DIR` inside the root counts too. When it is
 * inside the root, git's own writes count and only three kinds pass:
 * - a read: the git words are read-only for `isReadOnlyBash` (redirections
 *   are judged apart), with no environment change before or in front of git;
 * - an update: exactly `fetch`, `fetch [-q|--quiet] origin [<branch>...]`
 *   or `pull --ff-only`;
 * - a new workspace: `worktree add <folder outside the root> [-b <name>]
 *   [-q] [--detach] [<start point>]`.
 * Updates and new workspaces also need literal words (gitWordsLiteral),
 * plain globals (no `-c`, `--config-env`, `--git-dir`, `--exec-path`, ...)
 * and no environment change, since config and environment can run programs
 * (core.hooksPath, core.fsmonitor, core.sshCommand). For all three kinds the
 * LIVE_GIT_NONINTERACTIVE_FLAGS pairs are read as absent. Subcommands are judged after alias
 * expansion; a shell alias or an alias the guard cannot read is a write.
 * Everything else returns the aimed-at folder (a write, fail closed).
 */
function liveGitWriteTarget(
	v: SegmentVisit,
	parsed: { subcommand: string | undefined; rest: string[]; globals: string[] },
	target: GitInvocationTarget,
	expanded: GitExpansionResult,
	bases: string[],
	rawToks: string[],
	matcher: BashWriteMatcher,
	resolve: CandidateResolver,
	envTouched: boolean,
): string | undefined {
	// With no explicit git dir, git finds it from the folder it runs in, even when `--work-tree` names another folder.
	const aimed = [target.workTree ?? target.dir, target.gitDir, target.workTree !== undefined && target.gitDir === undefined ? target.dir : undefined].find((d): d is string => d !== undefined && d !== "" && matcher.matchesAbs(d))
		// `git -C "<live checkout>/$f"`: the folder is known up to the variable.
		?? rawOptionValues(rawToks, "-C").filter((folder) => /[$`*?{[]/.test(folder)).map((folder) => guardedTargetOf(homeSpelled(folder), v.cwd, matcher, resolve)).find((hit) => hit !== undefined);
	if (aimed === undefined) return undefined;
	// Anything in front of git (assignments, env/sudo/timeout wrappers) may change its environment.
	const envSet = envTouched || segmentEnvMap(v).size > 0 || hasWrapper(v);
	// The P5 non-interactive flags are read as absent, for reads and for the other two kinds alike.
	const plain = withoutNoninteractiveFlags(
		v.commandWords.slice(1).map((w) => w.text),
		parsed.globals.length,
	);
	// The command word stays bare: the read-only classifier does not accept a quoted one.
	const gitLine = ["git", ...plain.words.map((w) => `'${w.replace(/'/g, "'\\''")}'`)].join(" ");
	if (!envSet && isReadOnlyBash(gitLine)) return undefined;
	// An empty expansion is a subcommand git resolves outside its builtins and aliases (`stage`, an external `git-lfs`, an empty alias): nothing proves it is a fetch, so it is a write.
	if (envSet || !gitGlobalsPlain(plain.words.slice(0, plain.globalCount)) || expanded.kind !== "commands" || expanded.commands.length === 0) return aimed;
	const typed = gitWordsLiteral(v, rawToks) ? rawGitArgs(v, rawToks, parsed.subcommand ?? "", parsed.rest) : undefined;
	for (const exp of expanded.commands) {
		if (exp.sub === "worktree" && exp.rest[0] === "list" && exp.rest.slice(1).every((a) => a === "--porcelain" || a === "-z" || a === "-v" || a === "--verbose")) continue;
		if (typed === undefined) return aimed;
		// An alias puts its own words in front of the ones typed.
		const args = [...exp.rest.slice(0, exp.rest.length - typed.length), ...typed];
		if (exp.sub === "fetch" && fetchArgsPlain(args)) continue;
		if (exp.sub === "pull" && args.length === 1 && args[0] === "--ff-only") continue;
		if (exp.sub === "worktree" && args[0] === "add") {
			const folder = worktreeAddPath(args.slice(1));
			if (folder !== undefined && bases.every((base) => {
				if (base === "" && !isRootedPath(folder)) return false;
				const abs = resolve(folder, base);
				return abs !== "" && !matcher.matchesAbs(abs);
			})) continue;
		}
		return aimed;
	}
	return undefined;
}

/** Values of a `git -C`/long option in textual order, recovered from raw words. */
function rawOptionValues(rawToks: string[], flag: string, longName?: string): string[] {
	const values: string[] = [];
	for (let i = 0; i < rawToks.length; i++) {
		const t = rawToks[i];
		if (t === flag && i + 1 < rawToks.length) values.push(rawToks[i + 1]);
		else if (longName !== undefined && t.startsWith(`--${longName}=`)) values.push(t.slice(longName.length + 3));
	}
	return values;
}

/**
 * Every git push in a command (wrappers, `git -C <dir>`, `cd` chains,
 * shells), plus alias candidates. The target repo comes from the
 * invocation itself (-C, --git-dir, --work-tree, GIT_DIR/GIT_WORK_TREE),
 * not just the shell cwd. Alias judgement:
 * - a builtin subcommand never runs an alias, so `git -c alias.pub=push
 *   status` is clean;
 * - a non-builtin under config the guard cannot see (GIT_CONFIG_COUNT,
 *   GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n, GIT_CONFIG_PARAMETERS,
 *   GIT_CONFIG, GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, --config-env, or a
 *   `-c alias.` set it cannot resolve inline)
 *   counts as a possible push outright (fail closed);
 * - the one exception is a `-c alias.*` set that resolves, inline
 *   alone, to a non-push builtin (`git -c alias.st=status st`);
 * - otherwise a non-builtin is returned as an alias candidate for the
 *   wiring to resolve against git config.
 *
 * A push whose directory cannot be determined (a cd into an unreadable
 * target) is returned with `dir: ""` unless its own -C/--git-dir/GIT_DIR
 * settles the repo; the wiring then fails closed.
 */
export function collectGitPushes(command: string, cwd: string): GitPushInvocation[] {
	const pushes: GitPushInvocation[] = [];
	const exported = new Map<string, string>();
	walkSegments(command, cwd, (v) => {
		if (v.base === "export") {
			for (const w of v.commandWords.slice(1)) {
				const assignment = splitAssignment(w.text);
				if (assignment) exported.set(assignment.name, assignment.value);
			}
		}
		if (v.base !== "git" || v.commandWords.length === 0) return;
		const parsed = parseGitInvocation(v.commandWords.slice(1).map((w) => w.text));
		const sub = parsed.subcommand;
		if (sub === undefined) return;
		const env = segmentEnvMap(v, exported);
		const target = gitInvocationTarget(v, parsed.globals, env);
		// An unknown directory only matters when nothing else names the repo.
		const unknownDir = target.dir === "" && target.gitDir === undefined;
		const invocation = (alias?: string): GitPushInvocation => {
			if (unknownDir) return { dir: "" };
			const inv: GitPushInvocation = { dir: target.dir };
			if (target.gitDir !== undefined) inv.gitDir = target.gitDir;
			if (target.workTree !== undefined) inv.workTree = target.workTree;
			if (alias !== undefined) inv.alias = alias;
			return inv;
		};
		if (sub === "push") {
			pushes.push(invocation());
			return;
		}
		if (GIT_BUILTIN_SUBCOMMANDS.has(sub)) return;
		const aliasCandidate = ALIAS_NAME_PATTERN.test(sub) ? sub : undefined;
		const inlineMap = buildInlineAliasMap(parsed.globals);
		const envSuspect = [...env.keys()].some((name) => isSuspectConfigEnvName(name));
		const configEnvSuspect = parsed.globals.some((g) => g === "--config-env" || g.startsWith("--config-env="));
		if (envSuspect || configEnvSuspect || inlineMap.size > 0) {
			if (
				!envSuspect &&
				!configEnvSuspect &&
				aliasCandidate !== undefined &&
				resolveInlineAlias(aliasCandidate, inlineMap) === "not-push"
			) {
				return;
			}
			pushes.push(invocation());
			return;
		}
		if (aliasCandidate !== undefined) pushes.push(invocation(aliasCandidate));
	});
	return pushes;
}

/** The last answer of windowsShellCommands: several judges ask about the same call. */
let lastWindowsShell: { command: string; cwd: string; env: string; found: string[]; withChanges: string[] } | undefined;
/** Stands for a change of files that no command in the list says. */
const CHANGES_FILES = "rm -r .";

/**
 * What the PowerShell (`pwsh -Command '...'`, a powershell call) and the `cmd /c` text in a bash command do, as bash commands for the
 * judges that read only bash: each program they run and each file they write (`: > <file>`), with the `cd` to where they do so. Empty
 * without either. Removals in PowerShell are left out: the judges of removals read it themselves (findBashWriteTarget). `changes` puts an
 * `rm` in the list for each of them, and for code that may change files the reader cannot name: for the judge that asks whether anything did.
 */
export function windowsShellCommands(command: string, cwd: string, changes = false): string[] {
	// Bash drops quotes and backslashes inside a word (`p''wsh`).
	if (!/pwsh|powershell|\bcmd\b/i.test(`${command}\n${command.replace(/['"\\]/g, "")}`)) return [];
	const env = JSON.stringify(process.env);
	if (lastWindowsShell?.command === command && lastWindowsShell.cwd === cwd && lastWindowsShell.env === env) return changes ? lastWindowsShell.withChanges : lastWindowsShell.found;
	// Each command once between two commits: the judges parse every entry, and a script may name the same files at each of its writes.
	const out: string[] = [];
	const withChanges: string[] = [];
	const since = new Set<string>();
	const changed = (): boolean => {
		if (withChanges.at(-1) !== CHANGES_FILES) withChanges.push(CHANGES_FILES);
		return false;
	};
	const add = (bash: string, dirs: string[]): boolean => {
		const places = dirs.length > 0 ? dirs.map((d) => bashQuote(d.replaceAll(path.sep, "/"))) : [UNRESOLVED_BASH];
		for (const one of places.map((place) => `cd ${place} && ${bash}`)) {
			if (since.has(one)) continue;
			if (/\bcommit\b/.test(bash)) since.clear();
			else since.add(one);
			out.push(one);
			withChanges.push(one);
		}
		return false;
	};
	const visit = (v: SegmentVisit): void => {
		for (const code of cmdStringCodes(v.segment, v.commandWords)) add(code, v.cwd === "" ? [] : [v.cwd]);
		if (v.commandWords.length === 0 || !/(?:pwsh|powershell)(?:\.exe)?$/i.test(v.commandWords[0].text)) return;
		const [program, ...args] = windowsWords(v.segment, v.commandWords);
		if (!/^(?:pwsh|powershell)(?:\.exe)?$/i.test(baseName(program))) return;
		// A call that a heredoc feeds: that it reads a script is no change of its own. Code among its words runs (`powershell 'git push' <<EOF`).
		const fed = v.segment.heredocs.length > 0 && pwshReadsStdin(args);
		const call = [/^powershell/i.test(baseName(program)) ? "powershell" : "pwsh", ...(fed ? args.filter((a) => a !== "-") : args).map(psSingleQuoted)].join(" ");
		const scripts = [{ text: call, script: false }, ...(fed ? v.segment.heredocs.map((h) => ({ text: h.body, script: true })) : [])];
		for (const { text: scriptText, script } of scripts) scanPowerShell(scriptText, v.cwd, {
			native: (bash, dirs) => {
				add(bash, dirs);
				if (/(?:^|\s)cmd\s/.test(bash)) for (const dir of dirs.length > 0 ? dirs : [""]) walkSegments(bash, dir, visit, 1, dir === "");
				return false;
			},
			target: (text, dirs, deleting, written) => (deleting === true ? changed() : add(written ?? `: > ${bashQuote(text)}`, dirs)),
			// (The text of a nested shell is told as a whole, and then what it runs.)
			opaque: (raw, _expanded, dirs, writeish, strict, viaStdin, _foldersFollowed, _gaveUp, written) =>
				written !== undefined ? add(written, dirs) : (writeish || (strict && viaStdin !== true)) && !(fed && !script && raw.trim() === call) && changed(),
		}, { initialEnv: segmentEnvMap(v), workedOutOnly: true, script });
	};
	walkSegments(command, cwd, visit);
	lastWindowsShell = { command, cwd, env, found: out, withChanges };
	return changes ? withChanges : out;
}

/** Whitespace-collapsed command text for verify matching. */
export function normalizeCommandText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * Word vector of one parsed segment (leading assignments first), with a
 * trailing `#` comment cut. Undefined when the segment cannot be taken
 * at face value as an executed command (substitutions/heredocs would
 * hide what really ran, an uncertain word cannot be compared exactly).
 */
function segmentWordVector(segment: BashSegment): string[] | undefined {
	if (segment.substitutions.length > 0 || segment.heredocs.length > 0) return undefined;
	if (segment.assignments.some((w) => w.uncertain) || segment.words.some((w) => w.uncertain)) return undefined;
	const words: string[] = [];
	for (const w of segment.words) {
		if (!w.quoted && w.text.startsWith("#")) break;
		words.push(w.text);
	}
	const vector = [...segment.assignments.map((w) => w.text), ...words].filter((t) => t !== "");
	return vector.length > 0 ? vector : undefined;
}

/** A bash command accepted as an actual verify run: its dir and each segment's words. */
export interface VerifyExecution {
	dir: string;
	commandWords: string[][];
}

/**
 * Parses a completed bash tool command into the verify-run shape, or
 * undefined when its exit status could be anything other than these
 * exact commands succeeding. Accepted shapes (after the shared parse,
 * so quoted/echoed/commented/heredoc text is never a command word): one
 * command, or an `&&`-chain of commands, optionally prefixed by a single
 * leading `cd <dir> &&`. Anything else - `||`, `;`, pipes, backgrounding
 * (`&`), negation or wrappers hiding the run - cannot record, so a text
 * search can never forge a verification (`echo "npm run typecheck"`,
 * `npm run typecheck || true`, `false && npm run typecheck; true`).
 */
export function parseVerifyExecution(command: string, cwd: string): VerifyExecution | undefined {
	if (typeof command !== "string" || command.trim() === "") return undefined;
	try {
		const decoded = decodeAnsiCQuoting(command);
		const segments = parseBash(decoded);
		if (segments.length === 0) return undefined;
		// Every separator between segments must be `&&`, with nothing but a
		// trailing `;` after the last segment (a trailing `&` backgrounds
		// the run and reports success immediately).
		let pos = 0;
		let prevEnd = -1;
		let lastEnd = 0;
		for (const segment of segments) {
			const at = segment.raw === "" ? -1 : decoded.indexOf(segment.raw, pos);
			if (at === -1) return undefined;
			if (prevEnd === -1) {
				if (decoded.slice(0, at).trim() !== "") return undefined;
			} else if (decoded.slice(prevEnd, at).trim() !== "&&") {
				return undefined;
			}
			prevEnd = at + segment.raw.length;
			lastEnd = prevEnd;
			pos = prevEnd;
		}
		const suffix = decoded.slice(lastEnd).trim();
		if (suffix !== "" && suffix !== ";") return undefined;
		const vectors: string[][] = [];
		for (const segment of segments) {
			const vector = segmentWordVector(segment);
			if (vector === undefined) return undefined;
			vectors.push(vector);
		}
		let dir = path.resolve(cwd || process.cwd());
		let commands = vectors;
		if (vectors[0][0] === "cd") {
			if (vectors.length < 2) return undefined;
			const args = rawCdArgs(segments[0]) ?? vectors[0].slice(1);
			const resolved = cdTargetDir(args, dir, undefined);
			if (resolved === undefined) return undefined;
			dir = resolved;
			commands = vectors.slice(1);
		}
		return commands.length > 0 ? { dir, commandWords: commands } : undefined;
	} catch {
		return undefined;
	}
}

/** Word vector of a required verify command from config/autodetect, or undefined. */
export function verifyCommandWords(required: string): string[] | undefined {
	try {
		const segments = parseBash(decodeAnsiCQuoting(required));
		if (segments.length !== 1) return undefined;
		return segmentWordVector(segments[0]);
	} catch {
		return undefined;
	}
}

/**
 * Required commands a parsed verify run actually executed, or undefined
 * unless EVERY segment's words exactly equal one required command (an
 * interleaved non-verify command means the run is not a pure verify run).
 */
export function matchVerifyExecution(execution: VerifyExecution, required: string[]): string[] | undefined {
	const reqWords = required
		.map((command) => ({ command, words: verifyCommandWords(command) }))
		.filter((r): r is { command: string; words: string[] } => r.words !== undefined);
	const matched: string[] = [];
	for (const words of execution.commandWords) {
		const hit = reqWords.find((r) => r.words.length === words.length && r.words.every((w, i) => w === words[i]));
		if (hit === undefined) return undefined;
		if (!matched.includes(hit.command)) matched.push(hit.command);
	}
	return matched.length > 0 ? matched : undefined;
}

/** Verify commands auto-detected for a Flutter/Dart repo. */
export const FLUTTER_VERIFY_COMMANDS = [
	"dart format --output=none --set-exit-if-changed .",
	"flutter analyze --no-fatal-infos",
];

/**
 * Parses a `.xiegent/verify.json` body. Returns the prePush string list
 * (possibly empty, which is an explicit "no requirement"), or undefined
 * when the body is not a usable config.
 */
export function parseVerifyConfig(text: string): string[] | undefined {
	try {
		const parsed: unknown = JSON.parse(text);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const prePush = (parsed as Record<string, unknown>).prePush;
		if (!Array.isArray(prePush)) return undefined;
		return prePush.filter((c): c is string => typeof c === "string" && c.trim() !== "").map((c) => c.trim());
	} catch {
		return undefined;
	}
}

/** True when a package.json body defines a non-empty typecheck script. */
export function hasTypecheckScript(packageJsonText: string): boolean {
	try {
		const parsed: unknown = JSON.parse(packageJsonText);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
		const scripts = (parsed as Record<string, unknown>).scripts;
		if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) return false;
		const typecheck = (scripts as Record<string, unknown>).typecheck;
		return typeof typecheck === "string" && typecheck.trim() !== "";
	} catch {
		return false;
	}
}

/**
 * Required pre-push commands from already-read repo files: an explicit
 * verify.json (when it parses to a list) wins; otherwise pubspec.yaml
 * means the Flutter pair, a typecheck script means `npm run typecheck`,
 * and anything else needs nothing.
 */
export function detectRequiredCommands(input: {
	verifyConfigText?: string;
	hasPubspec: boolean;
	packageJsonText?: string;
}): string[] {
	if (input.verifyConfigText !== undefined) {
		const parsed = parseVerifyConfig(input.verifyConfigText);
		if (parsed !== undefined) return parsed;
	}
	if (input.hasPubspec) return [...FLUTTER_VERIFY_COMMANDS];
	if (input.packageJsonText !== undefined && hasTypecheckScript(input.packageJsonText)) {
		return ["npm run typecheck"];
	}
	return [];
}

/** Pre-push block reason: the missing commands as one ready bash call in the repository root. */
export function buildPrePushReason(head: string, missing: string[], root: string): string {
	const dir = /^[\w@%+=:,./-]+$/.test(root) ? root : `'${root.replace(/'/g, "'\\''")}'`;
	return (
		`${GUARDRAILS_TAG} git push blocked: no successful pre-push verification recorded for HEAD ${head.slice(0, 12)}. ` +
		`Run this as one bash call. It must exit 0, with no pipe and no timeout argument, or it is not recorded:\n` +
		`cd ${[dir, ...missing].join(" && ")}\n` +
		`It may end with \`&& git push ...\`: the push then runs only after every check passed.\n` +
		`Or run /skip-verify-once to bypass the next push.`
	);
}

/**
 * Pre-push block reason for a push in a directory an earlier `cd` made
 * undeterminable (a variable, a command substitution, `cd -` with no
 * earlier cd): which repo needs verifying cannot be known, so the push is
 * blocked instead of being attributed to the wrong repo.
 */
export function buildUnknownPushTargetReason(): string {
	return (
		`${GUARDRAILS_TAG} git push blocked: the directory this push runs in could not be determined ` +
		`(the command changes directory to a path the guard cannot read statically - a variable, ` +
		`a command substitution, or \`cd -\` before any earlier cd). The repo's pre-push ` +
		`verification cannot be checked, so the push is refused. Run the push from a plain ` +
		`directory (\`cd <path> && git push\`, or \`git -C <path> push\`).`
	);
}

function numericExitCode(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

/**
 * True when a bash tool_result succeeded (exit 0): an explicit exit code
 * in details/structuredContent wins, otherwise `isError === false`.
 */
export function bashToolResultSucceeded(event: unknown): boolean {
	if (!event || typeof event !== "object" || Array.isArray(event)) return false;
	const rec = event as Record<string, unknown>;
	if (rec.isError === true) return false;
	const holders: unknown[] = [rec, rec.details, rec.structuredContent];
	for (const holder of holders) {
		if (!holder || typeof holder !== "object" || Array.isArray(holder)) continue;
		const h = holder as Record<string, unknown>;
		for (const key of ["exitCode", "exit_code"]) {
			const code = numericExitCode(h[key]);
			if (code !== undefined) return code === 0;
		}
	}
	return rec.isError === false;
}
