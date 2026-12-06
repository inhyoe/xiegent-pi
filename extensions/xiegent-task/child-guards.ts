/**
 * In-child guards for xiegent-task (see GLOSSARY.md "자식 가드 / child guard").
 *
 * These run inside a child task process (`PI_TASK_DEPTH>0`) and limit what that worker's own tool
 * calls may do: a default bash timeout, the role's bash allowlist, git writes reserved for devops,
 * edits scoped to the assigned files (serialized by a cross-process lock, never overwriting an
 * existing file with write), and the role's final-format / required-reads report check.
 *
 * The parent passes its per-child values through the environment (see runChild in index.ts); every
 * guard here reads them from the given `env` object instead of process.env directly, so tests can
 * drive the guards with a plain object. Besides registerChildGuards it exports gitWriteSubcommand (tests)
 * and matchesFormat, MAX_FORMAT_CORRECTIONS, toolPath (also used on the lead side in index.ts).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { missingReports } from "../shared/reads.ts";
import { parseBash, findHeredocMarkers, decodeAnsiC } from "../shared/bash-parse.ts";
import { baseName, decodeAnsiCQuoting, expandEnvSplitWords, isPipeBefore, reinterpCodes, scanCommandWords } from "../shared/bash-analyze.ts";
import { parseGitInvocation } from "../shared/git-invocation.ts";
import { readTaskEnv } from "../shared/task-env.ts";
import { isOff } from "../shared/flags.ts";
import { fullSuiteCommand, readTestScript, repoRunsTestsInCi, scopedTestSuggestion } from "./checks.ts";

/** The surface of pi's ExtensionAPI the in-child guards use: registering handlers. Kept local (instead of importing the pi package) so tests can import this module directly. */
type GuardPi = {
	on(event: string, handler: (event: any, ctx?: any) => unknown): unknown;
};

/**
 * Git subcommands only the devops role may run. Workers share one working tree, so a commit, reset,
 * stash, or checkout by one worker can capture or erase another worker's changes, and a push cannot be undone.
 */
const GIT_WRITE_SUBCOMMANDS = new Set(["push", "commit", "reset", "checkout", "switch", "restore", "stash", "clean", "rebase", "merge", "pull", "cherry-pick", "revert", "am", "apply", "rm", "mv"]);

/** First non-option word after `git` (global `-C`/`-c`/`--git-dir`/`--work-tree` take an arg). */
function gitSubcommandFromArgs(args: string[]): string | undefined {
	let i = 0;
	while (i < args.length) {
		const a = args[i];
		if (a === "-C" || a === "-c" || a === "--work-tree" || a === "--git-dir") {
			i += 2;
			continue;
		}
		if (a.startsWith("-")) {
			i += 1;
			continue;
		}
		return GIT_WRITE_SUBCOMMANDS.has(a) ? a : undefined;
	}
	return undefined;
}

/** Maximum recursion depth into $(...)/backtick/<(...) substitutions and `sh -c` code. */
const GIT_SUBST_DEPTH = 8;

/**
 * Sentinel returned by gitWriteSubcommand when a scan reaches GIT_SUBST_DEPTH with code
 * still unscanned (a substitution or reinterpreted code it may not descend into). The
 * command might hide a git write below the limit the scans cannot see (e.g. behind a
 * quote-split `/usr/bin/g'it' p'ush'` the raw-text floor misses), so it fails closed:
 * the bash guard blocks it instead of letting the unscanned remainder through.
 */
export const GIT_WRITE_TOO_DEEP = "nested";

/** Shells whose -c/-lc argument is itself a command to scan (`bash -c 'git push'`). */
const SHELL_C_SUBCOMMANDS = new Set(["sh", "bash", "zsh", "dash"]);

/**
 * Floor (a): HEAD bba9a48's naive scan, kept verbatim below as findGitWriteNaive. It looks at
 * every word of each segment and parses the words after a `git` word with the small
 * gitSubcommandFromArgs above, recursing only into `sh|bash|zsh|dash -c/-lc` code and
 * substitutions. Kept so the shared-module scan can only ever add detections.
 */
function findGitWriteNaive(cmd: string, depth: number): string | undefined {
	if (depth > GIT_SUBST_DEPTH) return cmd.trim() === "" ? undefined : GIT_WRITE_TOO_DEEP;
	for (const seg of parseBash(cmd)) {
		const words = seg.words.filter((w) => w.text.trim() !== "");
		for (let i = 0; i < words.length; i++) {
			// Wrappers (`env`, `sudo`, `nice -n 5`, `command`, `xargs`, `time`) and shell keywords
			// (`then`, `do`) precede the real command, so any word may be git, not just the first.
			if (baseName(words[i].text) === "git") {
				const sub = gitSubcommandFromArgs(words.slice(i + 1).map((w) => w.text));
				if (sub !== undefined) return sub;
			}
			// `sh|bash|zsh|dash -c/-lc 'code'`: the code argument is itself a command; scan it too.
			if (SHELL_C_SUBCOMMANDS.has(baseName(words[i].text))) {
				const flag = words[i + 1]?.text;
			const code = words[i + 2]?.text;
				if ((flag === "-c" || flag === "-lc") && code !== undefined) {
					const found = findGitWriteNaive(code, depth + 1);
					if (found !== undefined) return found;
				}
			}
		}
		for (const inner of seg.substitutions) {
			const found = findGitWriteNaive(inner, depth + 1);
			if (found !== undefined) return found;
		}
	}
	return undefined;
}

/**
 * Shared-module scan, mirroring bash-guard's checkDepth: ANSI-C quoting is decoded once per
 * level first, the effective command word is found by peeling keywords and wrappers
 * (sudo/env -S/timeout/nice/nohup/stdbuf/xargs/command/exec/...) off the env-split-expanded
 * words, and a `git` there is parsed with the one git global-option parser — an undefined
 * subcommand from it is no detection here (the floors below still apply). Code a segment makes
 * a shell re-parse (sh/bash -c incl. -lc/-ec, eval, env -S, find -exec, heredoc/pipe into a
 * shell, trap, sudo -s, watch, script -c, flock -c, parallel) and substitutions are recursed
 * into under the same depth budget bash-guard uses (GIT_SUBST_DEPTH = 8).
 */
function findGitWrite(cmd: string, depth: number): string | undefined {
	if (depth > GIT_SUBST_DEPTH) return cmd.trim() === "" ? undefined : GIT_WRITE_TOO_DEEP;
	const decoded = decodeAnsiCQuoting(cmd);
	const segments = parseBash(decoded);
	for (const [idx, seg] of segments.entries()) {
		const words = expandEnvSplitWords(seg.words.filter((w) => w.text.trim() !== ""));
		const cmdIdx = scanCommandWords(words).index;
		if (cmdIdx < words.length && baseName(words[cmdIdx].text) === "git") {
			const inv = parseGitInvocation(words.slice(cmdIdx + 1).map((w) => w.text));
			if (inv.subcommand !== undefined && GIT_WRITE_SUBCOMMANDS.has(inv.subcommand)) return inv.subcommand;
		}
		for (const inner of seg.substitutions) {
			const found = findGitWrite(inner, depth + 1);
			if (found !== undefined) return found;
		}
		const piped = isPipeBefore(decoded, segments, idx);
		for (const code of reinterpCodes(seg, idx > 0 ? segments[idx - 1] : undefined, piped, decoded)) {
			const found = findGitWrite(code, depth + 1);
			if (found !== undefined) return found;
		}
	}
	return undefined;
}

/**
 * Floor: main's original raw-text scan, copied from `git show main:extensions/xiegent-task/child-guards.ts`
 * (the pattern below is main's verbatim, with the leading separator class widened from `[\s;&|(`]` to
 * `[\s;&|(`"']`, so quoted `"git <subcommand>"` text is flagged too — a strict superset, so every
 * command main flagged is still flagged). Also scanned with backslash-newline continuations joined,
 * which the shell does before parsing. The floor is intentionally conservative: quoted text that merely
 * mentions `git push` blocks just like a real invocation would.
 */
function gitWriteSubcommandFloor(cmd: string): string | undefined {
	const joined = cmd.replace(/\\\r?\n/g, " ");
	for (const text of joined === cmd ? [cmd] : [cmd, joined]) {
		for (const m of text.matchAll(/(?:^|[\s;&|(`"'])git(?:\s+(?:-[Cc]\s+\S+|--?\S+))*\s+([a-z][a-z-]*)/g)) {
			if (GIT_WRITE_SUBCOMMANDS.has(m[1])) return m[1];
		}
	}
	return undefined;
}

export function gitWriteSubcommand(cmd: string): string | undefined {
	if (typeof cmd !== "string" || cmd === "") return undefined;
	// New shared-module scan first, then both HEAD mechanisms as floors: the naive word scan
	// and the raw-text regex. The result can only ever detect more than HEAD did, never less.
	return findGitWrite(cmd, 0) ?? findGitWriteNaive(cmd, 0) ?? gitWriteSubcommandFloor(cmd);
}

export const MAX_FORMAT_CORRECTIONS = 2;

export function matchesFormat(pattern: string, text: string): boolean {
	try {
		return new RegExp(pattern).test(text.trim());
	} catch {
		return true; // a broken pattern in an agent file must not block the agent
	}
}

/**
 * Enforces the role's output format and the required-reads report in the child: when the run is about to
 * settle and the final message does not match the format, or does not name every skill it was told to read,
 * ask the model to rewrite it (at most MAX_FORMAT_CORRECTIONS times for both checks together).
 */
function registerFinalFormatGuard(pi: GuardPi, env: Record<string, string | undefined>): void {
	const t = readTaskEnv(env);
	const pattern = t.finalFormat;
	const hint = t.finalHint;
	const reportNames = t.mustReport;
	if (!pattern && reportNames.length === 0) return;
	// Per-run correction count: the child process stays alive across follow-up runs
	// (runChild reuses the same process), so a new run must lift the block below
	// and restart the MAX_FORMAT_CORRECTIONS budget for that run. Only before_agent_start
	// marks a new run: a follow-up reaches the child as an RPC "prompt" command
	// (child-run.ts startRun), which pi turns into session.prompt() -> before_agent_start,
	// while a format correction continues via agent.continue(), which emits agent_start
	// again but not before_agent_start — resetting on agent_start would lift the tool
	// block and refund the budget on every correction.
	let corrections = 0;
	pi.on("before_agent_start", () => {
		corrections = 0;
	});
	// A correction is a rewrite of the final message from what the child already knows; tool calls
	// after it only re-run the investigation (seen in testing despite the instruction), so block them.
	pi.on("tool_call", () => (corrections > 0 ? { block: true, reason: "Only rewrite your final message in the required format now; tools are disabled for this step." } : undefined));
	pi.on("agent_before_settle", (event) => {
		if (event.outcome !== "completed" || corrections >= MAX_FORMAT_CORRECTIONS) return;
		const last = [...event.context.contextMessages].reverse().find((m: any) => m.role === "assistant") as any;
		const text = (last?.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
		const formatOk = !pattern || matchesFormat(pattern, text);
		let missing: string[] = [];
		try {
			missing = reportNames.length ? missingReports(text, reportNames) : [];
		} catch {
			missing = [];
		}
		if (formatOk && missing.length === 0) return;
		corrections++;
		const parts: string[] = [];
		if (!formatOk) parts.push(`Your final message does not follow the required output format${hint ? ` (${hint})` : ""}. The lead reads only your final message, so write the complete final message again in that format. Do not call tools.`);
		if (missing.length) parts.push(`Your final report must name each skill you were told to read, with one rule you applied from it and the file:line where, or why it did not apply. Missing: ${missing.join(", ")}.`);
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message" as const,
					customType: "xiegent-task:format",
					display: false,
					content: parts.join(" "),
				},
			],
			continue: true,
		};
	});
}

/**
 * Cross-process lock for one file, held for the few milliseconds of one edit so parallel workers editing the same
 * file cannot lose each other's changes (pi's edit reads, changes, and writes the whole file). A lock older than
 * EDIT_LOCK_STALE_MS can only belong to a dead or stuck holder and is removed.
 */
const EDIT_LOCK_DIR = path.join(os.tmpdir(), "xiegent-edit-locks");
const EDIT_LOCK_STALE_MS = 30_000;
const EDIT_LOCK_WAIT_MS = 15_000;
async function lockFile(file: string): Promise<() => void> {
	fs.mkdirSync(EDIT_LOCK_DIR, { recursive: true });
	const dir = path.join(EDIT_LOCK_DIR, createHash("sha256").update(file).digest("hex").slice(0, 24));
	for (const end = Date.now() + EDIT_LOCK_WAIT_MS; ; ) {
		try {
			fs.mkdirSync(dir);
			let released = false;
			return () => {
				if (released) return;
				released = true;
				fs.rmSync(dir, { recursive: true, force: true });
			};
		} catch (e: any) {
			if (e?.code !== "EEXIST") throw e;
			try {
				if (Date.now() - fs.statSync(dir).mtimeMs > EDIT_LOCK_STALE_MS) fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				/* removed meanwhile */
			}
			if (Date.now() > end) throw new Error(`timed out waiting for the edit lock on ${file}`);
			await new Promise((r) => setTimeout(r, 20));
		}
	}
}

/** Resolves a tool's path argument the way pi's file tools do (leading "@", "~/", relative to cwd). */
export function toolPath(cwd: string, p: unknown): string {
	let s = String(p ?? "").replace(/^@/, "");
	if (s === "~" || s.startsWith("~/")) s = path.join(os.homedir(), s.slice(1));
	return path.resolve(cwd, s);
}

/** Languages a limited-edit child may touch, by lowercase file extension (R6.4). */
type LimitedLang = "js" | "py" | "dart";

function limitedLangOf(fileNameLower: string): LimitedLang | undefined {
	const ext = fileNameLower.slice(fileNameLower.lastIndexOf("."));
	if ([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"].includes(ext)) return "js";
	if (ext === ".py") return "py";
	if (ext === ".dart") return "dart";
	return undefined;
}

/** Path segments (lowercase) that are never editable by a limited-edit child (R6.4). */
const LIMITED_EXCLUDED_SEGMENTS = new Set([".git", "node_modules", "fixtures", "__fixtures__", "snapshots", "__snapshots__", "golden", "goldens"]);

function isLimitedTestFile(segmentsLower: string[], fileNameLower: string): boolean {
	if (segmentsLower.slice(0, -1).some((s) => s === "test" || s === "tests" || s === "__tests__")) return true;
	return /\.(test|spec)\.[^.]+$/.test(fileNameLower) || /_test\.[^.]+$/.test(fileNameLower) || /^test_[^/]*\.py$/.test(fileNameLower);
}

/** Identifier-shaped literal values the fixed lexer discards (R6.5 rule 6). */
const LIMITED_VALUE_WORDS = new Set(["true", "false", "null", "undefined", "None", "True", "False"]);

/**
 * The fixed lexer of R6.5: returns the code tokens of one edit fragment, or undefined on a lexer
 * error (unterminated block comment or string, or an LF inside a single-line string). Whitespace,
 * comments, numbers, dollar-free non-f strings, and value keywords are discarded; everything else
 * (identifiers, keywords, single symbols, strings containing `$` or with an f prefix, kept whole)
 * is a code token.
 */
function limitedCodeTokens(text: string, lang: LimitedLang): string[] | undefined {
	const tokens: string[] = [];
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		// 1. whitespace
		if (/\s/.test(c)) {
			i += 1;
			continue;
		}
		// 2. line comment
		if (lang === "py" ? c === "#" : text.startsWith("//", i)) {
			const nl = text.indexOf("\n", i);
			i = nl === -1 ? text.length : nl;
			continue;
		}
		// 3. block comment (not py, no nesting)
		if (lang !== "py" && text.startsWith("/*", i)) {
			const end = text.indexOf("*/", i + 2);
			if (end === -1) return undefined;
			i = end + 2;
			continue;
		}
		// 4. string: an optional prefix only counts directly before the opening quote.
		let prefix = "";
		let q = i;
		if (lang === "py") {
			for (const len of [2, 1]) {
				const cand = text.slice(i, i + len);
				if (/^[rRbBuUfF]+$/.test(cand) && (text[i + len] === "'" || text[i + len] === '"')) {
					prefix = cand;
					q = i + len;
					break;
				}
			}
		} else if (lang === "dart" && c === "r" && (text[i + 1] === "'" || text[i + 1] === '"')) {
			prefix = "r";
			q = i + 1;
		}
		let quote: string | undefined;
		if (lang === "js") {
			if (text[q] === "'" || text[q] === '"' || text[q] === "`") quote = text[q];
		} else if (text.startsWith("'''", q) || text.startsWith('"""', q)) {
			quote = text.slice(q, q + 3);
		} else if (text[q] === "'" || text[q] === '"') {
			quote = text[q];
		}
		if (quote !== undefined) {
			const isRaw = /[rR]/.test(prefix);
			const multi = quote.length === 3 || quote === "`";
			let j = q + quote.length;
			let closed = false;
			while (j < text.length) {
				if (!isRaw && text[j] === "\\") {
					j += 2;
					continue;
				}
				if (!multi && text[j] === "\n") return undefined;
				if (text.startsWith(quote, j)) {
					const end = j + quote.length;
					const raw = text.slice(i, end);
					if (raw.includes("$") || /[fF]/.test(prefix)) tokens.push(raw);
					i = end;
					closed = true;
					break;
				}
				j += 1;
			}
			if (!closed) return undefined;
			continue;
		}
		// 5. number
		if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(text[i + 1] ?? ""))) {
			let j = i;
			while (j < text.length && /[0-9A-Za-z_.]/.test(text[j])) j += 1;
			i = j;
			continue;
		}
		// 6. identifier / keyword / value word
		const ident = (lang === "py" ? /^[A-Za-z_][A-Za-z0-9_]*/ : /^[A-Za-z_$][A-Za-z0-9_$]*/).exec(text.slice(i));
		if (ident) {
			if (!LIMITED_VALUE_WORDS.has(ident[0])) tokens.push(ident[0]);
			i += ident[0].length;
			continue;
		}
		// 7. any other single character
		tokens.push(c);
		i += 1;
	}
	return tokens;
}

function sameTokenMultiset(a: string[], b: string[]): boolean {
	if (a.length !== b.length) return false;
	const counts = new Map<string, number>();
	for (const t of a) counts.set(t, (counts.get(t) ?? 0) + 1);
	for (const t of b) {
		const n = counts.get(t);
		if (!n) return false;
		counts.set(t, n - 1);
	}
	return true;
}

const limitedLineCount = (s: string): number => s.replace(/\r\n/g, "\n").split("\n").length;

/**
 * Limited-edit child (`PI_TASK_EDIT_LIMIT=small`, R6): write is always blocked, and edit may only make a
 * small, code-token-preserving change to an existing JS/TS, Python, or Dart test file inside the cwd.
 * Budget state lives in this closure, so each registered guard (one per child process) has its own.
 */
function registerLimitedEditGuard(pi: GuardPi, env: Record<string, string | undefined>): void {
	const t = readTaskEnv(env);
	if (t.editLimit !== "small") return;
	let spent = 0;
	const filesSeen = new Set<string>();
	const held = new Map<string, () => void>();
	const block = (why: string) => ({ block: true, reason: `${why}: describe the fix in your report instead` });
	pi.on("tool_call", async (event: any, ctx: any) => {
		// 1. write is always blocked.
		if (event.toolName === "write") return block("write is not allowed for a limited-edit child; only small edits to existing test files are");
		if (event.toolName !== "edit") return;
		// 2. input shape
		const p = event.input?.path;
		const edits = event.input?.edits;
		if (typeof p !== "string" || p === "" || !Array.isArray(edits) || edits.length === 0 || edits.some((e: any) => typeof e?.oldText !== "string" || typeof e?.newText !== "string")) {
			return block("edit input must have a non-empty string path and an edits array of {oldText, newText} strings");
		}
		// 3. path, in the fixed order
		const cwd = ctx?.cwd ?? process.cwd();
		let cwdReal: string;
		try {
			cwdReal = fs.realpathSync.native(cwd);
		} catch {
			return block(`cannot resolve the working directory ${cwd}`);
		}
		let real: string;
		try {
			real = fs.realpathSync.native(toolPath(cwd, p));
		} catch {
			return block(`${p} does not resolve to an existing file`);
		}
		const fold = process.platform === "win32" || process.platform === "darwin";
		const rel = path.relative(fold ? cwdReal.toLowerCase() : cwdReal, fold ? real.toLowerCase() : real);
		if (rel === "" || path.isAbsolute(rel) || rel.split(path.sep)[0] === "..") {
			return block(`${p} is outside the working directory`);
		}
		// 4. file kind
		const segments = rel.split(/[\\/]/).map((s: string) => s.toLowerCase());
		if (segments.some((s: string) => LIMITED_EXCLUDED_SEGMENTS.has(s))) {
			return block(`${p} is in a directory a limited-edit child may not edit`);
		}
		const fileName = segments[segments.length - 1];
		const lang = limitedLangOf(fileName);
		if (lang === undefined || !isLimitedTestFile(segments, fileName)) {
			return block(`${p} is not an existing JS/TS, Python, or Dart test file`);
		}
		// 5. code-token multiset invariance, lexed per edit item and compared across the whole call
		const oldTokens: string[] = [];
		const newTokens: string[] = [];
		for (const e of edits) {
			const o = limitedCodeTokens(e.oldText, lang);
			const n = limitedCodeTokens(e.newText, lang);
			if (o === undefined || n === undefined) return block("the edit text cannot be lexed (unterminated comment or string)");
			oldTokens.push(...o);
			newTokens.push(...n);
		}
		if (!sameTokenMultiset(oldTokens, newTokens)) {
			return block("the edit adds or removes code tokens; only literals and comments may change");
		}
		// 6. size budget
		const cost = edits.reduce((sum: number, e: any) => sum + Math.max(limitedLineCount(e.oldText), limitedLineCount(e.newText)), 0);
		if (cost > 10) return block(`the edit costs ${cost} lines, over the 10-line per-call limit`);
		if (spent + cost > 20) return block(`the edit costs ${cost} lines, over the 20-line total limit (${spent} already used)`);
		if (!filesSeen.has(real) && filesSeen.size + 1 > 3) return block("a limited-edit child may edit at most 3 files");
		// 7. file lock when the scope guard will not take it
		if (t.files.length === 0) {
			let release: () => void;
			try {
				release = await lockFile(real);
			} catch (e: any) {
				return block(String(e?.message ?? e));
			}
			held.set(event.toolCallId, release);
		}
		spent += cost;
		filesSeen.add(real);
	});
	pi.on("tool_result", (event: any) => {
		held.get(event.toolCallId)?.();
		held.delete(event.toolCallId);
	});
	// A call blocked by a later extension's tool_call handler gets no tool_result, only tool_execution_end.
	pi.on("tool_execution_end", (event: any) => {
		held.get(event.toolCallId)?.();
		held.delete(event.toolCallId);
	});
}

/**
 * Scoped child (the lead gave `files`): edit and write only inside those files, never overwrite an existing file
 * with write (another worker may be editing it), and take the file's lock around each edit.
 */
function registerScopeGuard(pi: GuardPi, env: Record<string, string | undefined>): void {
	const files = readTaskEnv(env).files;
	if (files.length === 0) return;
	// A directory entry ends in "/" (pre-guards appends it even on Windows, where resolved paths use "\"),
	// so compare against the resolved directory plus the platform separator.
	const isDir = (f: string) => f.endsWith("/") || f.endsWith(path.sep);
	const inScope = (p: string) => files.some((f) => (isDir(f) ? p.startsWith(path.resolve(f) + path.sep) : p === path.resolve(f)));
	const held = new Map<string, () => void>();
	pi.on("tool_call", async (event: any, ctx: any) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		const p = toolPath(ctx?.cwd ?? process.cwd(), event.input?.path);
		if (!inScope(p)) {
			return { block: true, reason: `${p} is outside the files assigned to you (${files.join(", ")}). Other workers own other files; mention needed changes in your report instead.` };
		}
		let release: () => void;
		try {
			release = await lockFile(p);
		} catch (e: any) {
			return { block: true, reason: String(e?.message ?? e) };
		}
		// Checked under the lock: another worker may have created the file while this call waited.
		if (event.toolName === "write" && fs.existsSync(p)) {
			release();
			return { block: true, reason: "write replaces the whole file and would erase other workers' parallel edits. Use the edit tool on existing files." };
		}
		held.set(event.toolCallId, release);
	});
	pi.on("tool_result", (event: any) => {
		held.get(event.toolCallId)?.();
		held.delete(event.toolCallId);
	});
	// A call blocked by a later extension's tool_call handler gets no tool_result, only tool_execution_end.
	pi.on("tool_execution_end", (event: any) => {
		held.get(event.toolCallId)?.();
		held.delete(event.toolCallId);
	});
}

/** Default bash timeout (seconds) inside children when the model sets none: one stuck command (e.g. `find /` over a WSL Windows mount) once used 24 of a task's 30 minutes. */
const CHILD_BASH_TIMEOUT_S = 120;

/**
 * Splits a command into words the way the shell would: single/double quotes group words and are
 * removed, backslash escapes the next character. Shell operators are already rejected before this
 * runs, so one flat word list is enough. A quoted option (`"--update-goldens"`) therefore comes
 * out as the same word as the unquoted form and cannot evade the check below.
 */
function shellWords(cmd: string): string[] {
	const words: string[] = [];
	let cur = "";
	let quote: string | null = null;
	let started = false;
	const push = () => {
		if (started || cur) words.push(cur);
		cur = "";
		started = false;
	};
	for (let i = 0; i < cmd.length; i++) {
		const c = cmd[i];
		if (quote) {
			if (c === "\\" && quote === '"' && i + 1 < cmd.length) {
				cur += cmd[++i];
				continue;
		}
			if (c === quote) {
				quote = null;
				continue;
		}
			cur += c;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			started = true;
			continue;
		}
		if (c === "\\" && i + 1 < cmd.length) {
			cur += cmd[++i];
			started = true;
			continue;
		}
		if (c === " " || c === "\t") {
			push();
			continue;
		}
		cur += c;
		started = true;
	}
	push();
	return words;
}

/** True when the word is the flag alone or the flag with an `=value` attached. */
const flagOrValued = (word: string, flag: string): boolean => word === flag || word.startsWith(`${flag}=`);

/**
 * The offending write option when a read-only Flutter/Dart check command (`flutter test`,
 * `flutter analyze`, `dart analyze`, `dart test`, `dart format`) would write files, if any. The
 * allowlist is prefix-based, so options that rewrite goldens, log/protocol files, coverage, or
 * formatted sources would otherwise pass; this blocks them regardless of which allowlist entries
 * (defaults or config/xiegent-task.json overrides) let the command through. Returns the offending
 * option as written (with its value when space-separated) for the block reason.
 */
function flutterDartWriteOption(cmd: string): string | undefined {
	const words = shellWords(cmd);
	if (words.length < 2) return undefined;
	const [tool, sub] = words;
	const isFlutterCheck = tool === "flutter" && (sub === "test" || sub === "analyze");
	const isDartCheck = tool === "dart" && (sub === "analyze" || sub === "test" || sub === "format");
	if (!isFlutterCheck && !isDartCheck) return undefined;
	const rawArgs = words.slice(2);
	// `--` 뒤는 위치 인자이므로 옵션 검사를 제외한다 (`flutter test -- --coverage`).
	const sep = rawArgs.indexOf("--");
	const args = sep === -1 ? rawArgs : rawArgs.slice(0, sep);
	const isFormat = tool === "dart" && sub === "format";
	// -o with its value in the next word (`-o write`, `--output write`); the lone flag at the end
	// of the command is also blocked since its value cannot be proven to be none.
	const spacedValue = (i: number): string | undefined => (i + 1 < args.length ? ` ${args[i + 1]}` : "");
	let noneOutputs = 0;
	let duplicateNone = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (flagOrValued(a, "--update-goldens")) return a;
		if (flagOrValued(a, "--write")) return a;
		if (flagOrValued(a, "--file-reporter")) return a;
		if (flagOrValued(a, "--coverage") || flagOrValued(a, "--coverage-path") || flagOrValued(a, "--merge-coverage") || flagOrValued(a, "--branch-coverage")) return a;
		if (flagOrValued(a, "--fix") || flagOrValued(a, "--apply")) return a;
		if (tool === "flutter" && sub === "analyze" && (flagOrValued(a, "--benchmark") || flagOrValued(a, "--protocol-traffic-log"))) return a;
		if (a === "--output=none") {
			if (isFormat) {
				if (noneOutputs > 0) duplicateNone = true;
				if (!duplicateNone) noneOutputs++;
			}
		continue; // the one output form that never writes
		}
		if (a === "--output" || a.startsWith("--output=")) {
			if (isFormat) {
				if (a === "--output" && args[i + 1] === "none") {
					if (noneOutputs > 0) duplicateNone = true;
					else noneOutputs++;
				i++;
					continue;
				}
				return `${a}${a === "--output" ? spacedValue(i) : ""}`;
			}
			return `${a}${a === "--output" ? spacedValue(i) : ""}`;
		}
		if (a === "-o" || (a.startsWith("-o") && !a.startsWith("--"))) {
			if (isFormat) {
				const v = a === "-o" ? args[i + 1] : a.slice(2).replace(/^=/, "");
				if (v === "none") {
					if (noneOutputs > 0) duplicateNone = true;
					else noneOutputs++;
					if (a === "-o") i++;
					continue;
				}
				return `${a}${a === "-o" ? spacedValue(i) : ""}`;
			}
			return `${a}${a === "-o" ? spacedValue(i) : ""}`;
		}
	}
	if (isFormat) {
		// dart format without --output=none writes files in place; a repeated output option would
		// override the first, so exactly one none-valued output option is required.
		if (noneOutputs !== 1 || duplicateNone) return duplicateNone ? "--output=none (중복)" : "--output=none 없음";
	}
	return undefined;
}

/**
 * Raw shell words: like shellWords, but each word keeps its source text (quotes and backslashes
 * included), so a check can insist on a plain literal where the decoded word would hide a quote
 * or an expansion. Grouping mirrors shellWords, so the two word lists of one command line up.
 */
function shellRawWords(cmd: string): string[] {
	const words: string[] = [];
	let cur = "";
	let quote: string | null = null;
	let started = false;
	const push = () => {
		if (started || cur) words.push(cur);
		cur = "";
		started = false;
	};
	for (let i = 0; i < cmd.length; i++) {
		const c = cmd[i];
		if (quote) {
			cur += c;
			if (c === "\\" && quote === '"' && i + 1 < cmd.length) {
				cur += cmd[++i];
				continue;
			}
			if (c === quote) quote = null;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			cur += c;
			started = true;
			continue;
		}
		if (c === "\\" && i + 1 < cmd.length) {
			cur += c + cmd[++i];
			started = true;
			continue;
		}
		if (c === " " || c === "\t") {
			push();
			continue;
		}
		cur += c;
		started = true;
	}
	push();
	return words;
}

/**
 * A `git -C` directory word is a plain literal only: path characters plus a drive colon, no quotes,
 * expansions, or globs. A backslash is not a separator here: bash treats it as an escape and removes
 * it (`sub\nested` reaches git as `subnested`, `.\.` as `..`), so Windows paths use forward slashes.
 */
const GIT_DASHC_DIR = /^[A-Za-z0-9._\/:-]+$/;

/**
 * True when the raw `-C` directory resolves to the child's cwd or a subdirectory of it. Windows
 * forms (drive letter, backslashes) resolve with win32 rules, and both sides go through realpath,
 * so a symlink inside cwd that points out of it counts as outside; any error fails closed.
 */
function isInsideCwd(cwd: string, rawDir: string): boolean {
	try {
		// A colon is only a drive separator ("C:/..."); drive-relative ("C:sub") and other colon forms fail closed.
		if (rawDir.includes(":") && !/^[A-Za-z]:[/\\][^:]*$/.test(rawDir)) return false;
		const win = /^[A-Za-z]:/.test(rawDir) || rawDir.includes("\\") || /^[A-Za-z]:/.test(cwd) || cwd.includes("\\");
		const P = win ? path.win32 : path;
		const resolvedCwd = P.resolve(cwd);
		const base = P.resolve(fs.realpathSync(resolvedCwd));
		const target = P.resolve(fs.realpathSync(P.resolve(resolvedCwd, rawDir)));
		const b = win ? base.toLowerCase() : base;
		const t = win ? target.toLowerCase() : target;
		if (t === b) return true;
		const rel = P.relative(b, t);
		return rel !== "" && rel !== ".." && !rel.startsWith(`..${P.sep}`) && !P.isAbsolute(rel);
	} catch {
		return false;
	}
}

/**
 * The one git global form a read-only (allowlisted) child may use: exactly `git -C <dir> <subcommand>
 * ...`, with <dir> a plain literal inside the child's cwd. Returns the equivalent plain command
 * ("git <subcommand> ...") so the caller can check it against the allowlist prefixes, or undefined.
 * `git -C <dir>` runs <dir>'s repository config (e.g. core.fsmonitor), so a dir outside cwd would
 * widen a read-only role's exposure beyond the repository it already works in; every other global
 * (-c, --git-dir, --work-tree, --exec-path, --namespace, --config-env, a second -C) stays rejected.
 */
function scopedGitDashCCanonical(cmd: string, cwd: string | undefined): string | undefined {
	const raw = shellRawWords(cmd);
	const words = shellWords(cmd);
	if (words.length < 4 || raw.length !== words.length || raw[0] !== "git" || raw[1] !== "-C") return undefined;
	// The directory is judged as the word bash passes to git (words), and the raw form must be that
	// same plain literal, so no quote or escape can make the checked path differ from the run path.
	if (!GIT_DASHC_DIR.test(raw[2]) || words[2] !== raw[2]) return undefined;
	const sub = words[3];
	if (!sub || sub.startsWith("-")) return undefined; // a further global option, not the subcommand
	if (cwd === undefined || !isInsideCwd(cwd, words[2])) return undefined;
	return ["git", ...words.slice(3)].join(" ");
}

/** Subcommands whose `-o` writes to a file or directory (in the default read list, `-o` is ls-files' --others and stays allowed). */
const GIT_SHORT_O_OUTPUT_SUBCOMMANDS = new Set(["archive", "format-patch"]);

/**
 * The offending write option when a read-only git command would write a file, if any: `--output`
 * (diff, log, show, blame, archive) and `--output-directory`, plus `-o` for the subcommands where
 * git reads it as output. Quotes and ANSI-C quoting are decoded first (`git show "--output=x"`),
 * and scanning stops at `--`, where an option-shaped word is a pathspec. `--output-indicator-*`
 * takes a marker character, not a file, and is not matched.
 */
function gitReadOnlyWriteOption(cmd: string): string | undefined {
	const words = shellWords(decodeAnsiCQuoting(cmd));
	if (words[0] !== "git") return undefined;
	const inv = parseGitInvocation(words.slice(1));
	if (inv.subcommand === undefined) return undefined;
	const sep = inv.rest.indexOf("--");
	const args = sep === -1 ? inv.rest : inv.rest.slice(0, sep);
	const spacedValue = (i: number): string => (i + 1 < args.length ? ` ${args[i + 1]}` : "");
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (flagOrValued(a, "--output") || flagOrValued(a, "--output-directory")) return `${a}${a.includes("=") ? "" : spacedValue(i)}`;
		if (GIT_SHORT_O_OUTPUT_SUBCOMMANDS.has(inv.subcommand) && (a === "-o" || (a.startsWith("-o") && !a.startsWith("--")))) return `${a}${a === "-o" ? spacedValue(i) : ""}`;
	}
	return undefined;
}

/**
 * True when one raw word holds a character bash would transform before git receives the word, in a
 * position where bash performs that transform: an unquoted backslash escape, brace, glob (`*?[ ]`),
 * parenthesis (subshell/extglob syntax), `$` (parameter/command/arithmetic/ANSI-C expansion), backtick,
 * `!` (history), or a `~` at the start of the word or right after `=`/`:` (tilde expansion, so `HEAD~1`
 * stays literal and allowed). Inside double quotes `$`, backtick, `!` and backslash still act, so they
 * count there too; inside single quotes bash transforms nothing. Quotes themselves are allowed because
 * shellWords decodes them and the checks above judge the decoded words git actually gets (`--format='%h
 * %s'`, `"--output=x"`), while the transforms listed here are exactly the ones that decoder does not
 * perform (brace/glob/tilde/parameter expansion), so a word using one can never be judged soundly. An
 * unterminated quote also fails closed.
 */
function wordHasShellExpansion(raw: string): boolean {
	let quote: string | null = null;
	for (let i = 0; i < raw.length; i++) {
		const c = raw[i];
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (c === '"') quote = null;
			else if (c === "$" || c === "`" || c === "\\" || c === "!") return true;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === "~" && (i === 0 || raw[i - 1] === "=" || raw[i - 1] === ":")) return true;
		if ("\\{}$`!*?[]()".includes(c)) return true;
	}
	return quote !== null;
}

/** The first raw word of the command that bash would expand, if any (see wordHasShellExpansion). */
function gitShellExpansion(cmd: string): string | undefined {
	return shellRawWords(cmd).find(wordHasShellExpansion);
}

/**
 * True when a newline sits outside single quotes, or a quote is left open at the end of the command:
 * the lexical parse cannot see past either (an unterminated quote swallows the rest of the command),
 * so the old raw-string check decides and the command is blocked. A backslash-newline line
 * continuation counts too, because bash joins the lines before running them.
 */
function rawQuoteBlocks(cmd: string): boolean {
	let quote: string | null = null;
	for (let i = 0; i < cmd.length; i++) {
		const c = cmd[i];
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (c === "\n") return true;
		if (c === "\\") {
			if (cmd[i + 1] === "\n") return true;
			i++; // an escaped character is literal, inside double quotes too
			continue;
		}
		if (c === '"') quote = quote === '"' ? null : '"';
		else if (c === "'") quote = "'";
	}
	return quote !== null;
}

/**
 * The command with every `$'...'` span (outside single quotes) replaced by its decoded text, so escapes that
 * decode to a shell operator are judged the way bash would see them after decoding. An unterminated span
 * is left as it is (the parse then decides).
 */
function decodeAnsiCSpans(cmd: string): string {
	let out = "";
	let quote: string | null = null;
	for (let i = 0; i < cmd.length; ) {
		const c = cmd[i];
		if (quote === "'") {
			out += c;
			if (c === "'") quote = null;
			i++;
			continue;
		}
		if (c === "\\") {
			out += cmd.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			out += c;
			i++;
			continue;
		}
		if (c === "$" && cmd[i + 1] === "'") {
			let j = i + 2;
			let raw = "";
			while (j < cmd.length && cmd[j] !== "'") {
				if (cmd[j] === "\\" && j + 1 < cmd.length) {
					raw += cmd.slice(j, j + 2);
					j += 2;
					continue;
				}
				raw += cmd[j++];
			}
			if (j < cmd.length) {
				out += decodeAnsiC(raw).text;
				i = j + 1;
				continue;
			}
		}
		out += c;
		i++;
	}
	return out;
}

/**
 * True when the lexical parse finds anything but one plain command: more than one segment (unquoted
 * `;`, `&&`, `||`, `|`, `|&`, `&`, newline), a redirection, a heredoc marker, or a command/process
 * substitution or backtick (bash runs `$(...)` and backticks inside double quotes too). Characters
 * `; & | > <` inside single or double quotes are plain text for bash and do not count. A parse that
 * throws, or an uncertain word / heredoc delimiter (undecodable ANSI-C escape), is blocked (fail
 * closed). Callers judge the ANSI-C decoded form as well (see shellOperatorIn).
 */
function shellOperatorParsed(cmd: string): boolean {
	try {
		if (rawQuoteBlocks(cmd)) return true;
		// splitSegments drops empty segments, so a trailing `&` (background job) or `;` would still parse as
		// one command: block a command that ends with either, escaped or not (fail closed).
		if (/[&;]\s*$/.test(cmd)) return true;
		const markers = findHeredocMarkers(cmd);
		if (markers.length > 0) return true; // a heredoc marker always blocks, quoted or not
		const segs = parseBash(cmd);
		if (segs.length !== 1) return true;
		const seg = segs[0];
		if (seg.redirects.length > 0 || seg.heredocs.length > 0 || seg.substitutions.length > 0) return true;
		if ([...seg.words, ...seg.assignments].some((w) => w.uncertain === true)) return true;
		return false;
	} catch {
		return true; // the parse cannot judge the command: block as the raw-string check did
	}
}

/**
 * True when the command is not one plain command (see shellOperatorParsed). The ANSI-C (`$'...'`)
 * decoded form is judged too, because bash decodes those escapes before it runs the command: the old
 * raw-string check blocked `grep $'a\x3brm' f`, and it must stay blocked even though the raw text holds
 * no operator.
 */
function shellOperatorIn(cmd: string): boolean {
	if (shellOperatorParsed(cmd)) return true;
	const decoded = decodeAnsiCSpans(cmd);
	return decoded !== cmd && shellOperatorParsed(decoded);
}

/**
 * The gh lookups a read-only role may run, as allowlist prefixes: REVIEW_BASH_ALLOW (index.ts) carries
 * the same six strings. A command let through by these entries alone must also be one of the exact
 * forms below (see ghReadViolation); a broader entry such as `gh` keeps a role's gh use as it was.
 */
export const GH_READ_PREFIXES: readonly string[] = ["gh pr view", "gh pr diff", "gh pr checks", "gh run view", "gh run list", "gh issue view"];

const GH_NUMBER = /^[0-9]{1,20}$/;
const GH_JSON_FIELDS = /^[A-Za-z]+(,[A-Za-z]+)*$/;
const GH_LIMIT = /^([1-9][0-9]?|100)$/;
const GH_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const GH_STATUS = /^[a-z_]{1,30}$/;

interface GhReadForm {
	/** How many positional arguments (numbers only) the form takes at most. */
	positionals: number;
	/** Options without a value. */
	flags: ReadonlySet<string>;
	/** Options with a value, and the pattern the whole value must match. */
	valued: ReadonlyMap<string, RegExp>;
}
const ghForm = (positionals: number, flags: string[], valued: Array<[string, RegExp]>): GhReadForm => ({ positionals, flags: new Set(flags), valued: new Map(valued) });

/**
 * Every gh form a read-only role may run, by `<area> <verb>`. Anything not listed here is refused:
 * that keeps out --web (opens a browser), --watch (waits), --repo (another repository), --jq and
 * --template (expressions), and every option a later gh version adds.
 */
const GH_READ_FORMS: ReadonlyMap<string, GhReadForm> = new Map([
	["pr view", ghForm(1, ["--comments", "-c"], [["--json", GH_JSON_FIELDS]])],
	["pr diff", ghForm(1, ["--name-only", "--patch"], [])],
	["pr checks", ghForm(1, ["--required"], [["--json", GH_JSON_FIELDS]])],
	["run view", ghForm(1, ["--log", "--log-failed", "--verbose", "-v"], [["--json", GH_JSON_FIELDS], ["--job", GH_NUMBER], ["-j", GH_NUMBER], ["--attempt", GH_NUMBER], ["-a", GH_NUMBER]])],
	["run list", ghForm(0, [], [["--json", GH_JSON_FIELDS], ["--limit", GH_LIMIT], ["-L", GH_LIMIT], ["--branch", GH_BRANCH], ["-b", GH_BRANCH], ["--status", GH_STATUS], ["-s", GH_STATUS]])],
	["issue view", ghForm(1, ["--comments", "-c"], [["--json", GH_JSON_FIELDS]])],
]);

const GH_READ_ALLOWED =
	"Allowed: gh pr view [n] [--comments] [--json fields], gh pr diff [n] [--name-only|--patch], gh pr checks [n] [--required] [--json fields], gh run view [id] [--log-failed] [--job id] [--log (only with --job)] [--attempt n] [--verbose] [--json fields], gh run list [--limit n] [--branch b] [--status s] [--json fields], gh issue view [n] [--comments] [--json fields].";

/** A word as it goes into a block reason (text the child model reads): control characters become `?`, cut at 80 characters. */
function reasonWord(word: string): string {
	return Array.from(word.slice(0, 160).replace(/[\u0000-\u001F\u007F-\u009F]/g, "?")).slice(0, 80).join("");
}

/**
 * The block reason when a gh command is not one of the read-only forms, undefined when it is one.
 * The raw words must hold nothing bash would rewrite (the judged words then are the words gh gets),
 * and every decoded word after `gh <area> <verb>` must be a listed option, a value its option
 * accepts in full, or a number in a positional slot. Anything that cannot be judged is refused.
 */
export function ghReadViolation(cmd: string): string | undefined {
	const refuse = (why: string): string => `gh is read-only for this agent: ${why}. ${GH_READ_ALLOWED}`;
	try {
		if (typeof cmd !== "string") return refuse("unparseable command");
		const expansion = shellRawWords(cmd).find(wordHasShellExpansion);
		if (expansion !== undefined) return refuse(`shell expansion in ${reasonWord(expansion)}`);
		const words = shellWords(decodeAnsiCQuoting(cmd));
		const form = words[0] === "gh" ? GH_READ_FORMS.get(`${words[1]} ${words[2]}`) : undefined;
		if (!form) return refuse(`subcommand ${reasonWord(words.slice(1, 3).join(" "))}`);
		let positionals = 0;
		for (let i = 3; i < words.length; i++) {
			const word = words[i];
			if (form.flags.has(word)) continue;
			// Only a long option may carry its value after `=`; a short one takes it as the next word.
			const eq = word.startsWith("--") ? word.indexOf("=") : -1;
			const name = eq === -1 ? word : word.slice(0, eq);
			const pattern = form.valued.get(name);
			if (pattern) {
				const value = eq === -1 ? words[++i] : word.slice(eq + 1);
				if (value === undefined || !pattern.test(value)) return refuse(`value for ${name}`);
				continue;
			}
			if (word.startsWith("-")) return refuse(`option ${reasonWord(word)}`);
			if (!GH_NUMBER.test(word) || ++positionals > form.positionals) return refuse(`argument ${reasonWord(word)}`);
		}
		// `--log` prints a whole run, every job of it: with pipes blocked the child cannot narrow it, so
		// it must name the job (`--job`/`-j`, whose value is already checked above). `--log-failed` already
		// prints only the failed steps and stays allowed on its own.
		if (words[1] === "run" && words[2] === "view" && words.includes("--log")) {
			const namesJob = words.some((word, i) => i > 2 && (word === "--job" || word === "-j" || word.startsWith("--job=")));
			if (!namesJob) return refuse("option --log without --job");
		}
		return undefined;
	} catch {
		return refuse("unparseable command");
	}
}

/**
 * The allowlist entry for Node's test runner: REVIEW_BASH_ALLOW (index.ts) carries it. A command let
 * through by this entry alone must also be a form nodeTestViolation accepts; a broader or longer
 * entry (a configured `node`, `node --test --import tsx`) keeps a role's use as it was.
 */
export const NODE_TEST_PREFIX = "node --test";

/**
 * The options a read-only role may give the test runner. Anything not listed is refused: that keeps
 * out code from the command line or from outside the working directory (--import data:..., --require,
 * --loader, -e, a custom --test-reporter, --test-global-setup), file writes (--test-reporter-destination,
 * --test-update-snapshots, --cpu-prof), --watch and --inspect, the underscore spellings node also
 * accepts, and every option a later node version adds.
 */
const NODE_TEST_FLAGS: ReadonlySet<string> = new Set(["--test-only", "--test-force-exit", "--experimental-strip-types", "--no-warnings"]);
/** Free text for a name pattern: 1 to 200 characters, no control character, and no leading dash. */
const NODE_TEST_TEXT = /^(?!-)[^\u0000-\u001F\u007F-\u009F]{1,200}$/u;
/** A path made of plain characters, relative, with no `..` part. */
const nodeTestInside = (value: string, chars: RegExp): boolean => value.length <= 200 && chars.test(value) && !value.startsWith("/") && !value.split("/").includes("..");
const NODE_TEST_VALUED: ReadonlyMap<string, (value: string) => boolean> = new Map<string, (value: string) => boolean>([
	// A preload file under the working directory: `./` keeps node from looking the name up as a package.
	["--import", (v) => nodeTestInside(v, /^\.\/[A-Za-z0-9._/-]+$/)],
	["--test-name-pattern", (v) => NODE_TEST_TEXT.test(v)],
	["--test-skip-pattern", (v) => NODE_TEST_TEXT.test(v)],
	["--test-concurrency", (v) => /^[1-9][0-9]?$/.test(v)],
	["--test-timeout", (v) => /^[1-9][0-9]{0,6}$/.test(v)],
	["--test-reporter", (v) => /^(spec|tap|dot|junit)$/.test(v)],
]);
/**
 * A word that can only be read as a path: it holds a `/` or ends in a file extension. node reads its
 * first plain word as a subcommand (`node --test inspect x.mjs` starts the debugger), so no plain word
 * is taken, not even a folder name (node 24 cannot run a folder given to --test anyway): `tests/` is.
 * The same rule as PATH_SHAPED in checks.ts, which validateCheck applies to `checks` entries.
 */
const NODE_TEST_PATH_SHAPED = /\/|[^./]\.[A-Za-z0-9]+$/;
/**
 * A test path or glob under the working directory, shaped like a path (NODE_TEST_PATH_SHAPED). Of the
 * glob characters only `*` and `?` are taken, and not in a part that starts with a dot: node expands a
 * quoted glob itself, and `{..,a}` or `[.][.]` expand to `..` or to an absolute path.
 */
function nodeTestPathOk(word: string): boolean {
	if (!nodeTestInside(word, /^[A-Za-z0-9._/*?-]+$/) || !NODE_TEST_PATH_SHAPED.test(word)) return false;
	return word.split("/").every((part) => !(part.startsWith(".") && /[*?]/.test(part)));
}

const NODE_TEST_ALLOWED =
	"Allowed: node --test [--import ./file] [--test-name-pattern text] [--test-skip-pattern text] [--test-only] [--test-concurrency n] [--test-timeout ms] [--test-reporter spec|tap|dot|junit] [--test-force-exit] [--experimental-strip-types] [--no-warnings] [test paths inside the working directory, globs in quotes].";

/**
 * The block reason when a `node --test` command is not one of the forms above, undefined when it is
 * one. As for gh, the raw words must hold nothing bash would rewrite, so the judged words are the
 * words node gets. Options come before the first path only: node reads every word after the first
 * path as a test path, so `tests/a.mjs --test-name-pattern /tmp/x.mjs` would run /tmp/x.mjs. Anything
 * that cannot be judged is refused.
 */
export function nodeTestViolation(cmd: string): string | undefined {
	const refuse = (why: string): string => `node --test is limited for this agent: ${why}. ${NODE_TEST_ALLOWED}`;
	try {
		if (typeof cmd !== "string") return refuse("unparseable command");
		const expansion = shellRawWords(cmd).find(wordHasShellExpansion);
		if (expansion !== undefined) return refuse(`shell expansion in ${reasonWord(expansion)} (put a glob in quotes so node expands it). Where CI runs every test before merge, list the test files instead of a glob`);
		const words = shellWords(decodeAnsiCQuoting(cmd));
		if (words[0] !== "node" || words[1] !== "--test") return refuse("unparseable command");
		let pathSeen = false;
		for (let i = 2; i < words.length; i++) {
			const word = words[i];
			if (!word.startsWith("-")) {
				if (!nodeTestPathOk(word)) return refuse(`path ${reasonWord(word)}`);
				pathSeen = true;
				continue;
			}
			if (pathSeen) return refuse(`option ${reasonWord(word)}`);
			if (NODE_TEST_FLAGS.has(word)) continue;
			const eq = word.indexOf("=");
			const name = eq === -1 ? word : word.slice(0, eq);
			const accepts = NODE_TEST_VALUED.get(name);
			if (!accepts) return refuse(`option ${reasonWord(word)}`);
			const value = eq === -1 ? words[++i] : word.slice(eq + 1);
			if (value === undefined || !accepts(value)) return refuse(`value for ${name}`);
		}
		return undefined;
	} catch {
		return refuse("unparseable command");
	}
}

/**
 * Check commands a read-only role may run in a fixed form only. REVIEW_BASH_ALLOW (index.ts) carries
 * these thirty-five entries; a command let through by them alone must also fit the form of its entry
 * (see checkFormViolation). A broader or longer entry (a configured `npm`, `pytest --cov`) keeps a
 * role's use as it was. Each form was checked against the real tool: issue #310 lists what the tools
 * did with the options refused here (npm --node-options ran code from the command line, bun and
 * pytest ran files outside the working directory, ruff --fix and tsc without --noEmit wrote files,
 * mypy --python-executable ran the named program, eslint -c and vitest --config ran an outside
 * config file). cargo, go and make could not be run where this was written: their entries take no
 * option at all, and what their plain words mean is taken from their manuals. issue #321 lists what
 * flutter and dart did (a test file outside the working directory ran, flutter test
 * --frontend-server-starter-path and flutter analyze --dart-sdk ran the named program, dart test
 * --configuration, an option missing from its --help, ran an outside test, dart analyze --cache made
 * a folder outside).
 */
type CheckFormName =
	| "paths"
	| "existing-paths"
	| "pnpm-run"
	| "pytest"
	| "ruff"
	| "tsc"
	| "vitest"
	| "names"
	| "nothing"
	| "go"
	| "flutter-test"
	| "flutter-analyze"
	| "dart-analyze"
	| "dart-test"
	| "dart-format";
const CHECK_FORM_OF: ReadonlyMap<string, CheckFormName> = new Map<string, CheckFormName>([
	["npm test", "existing-paths"], ["npm run test", "existing-paths"], ["npm run lint", "existing-paths"], ["npm run typecheck", "existing-paths"], ["npm run build", "existing-paths"],
	["pnpm test", "existing-paths"], ["yarn test", "existing-paths"], ["bun test", "paths"],
	["pnpm run", "pnpm-run"],
	["pytest", "pytest"], ["python -m pytest", "pytest"], ["python3 -m pytest", "pytest"],
	["uv run pytest", "pytest"], ["uv run python -m pytest", "pytest"], ["uv run python3 -m pytest", "pytest"],
	["ruff check", "ruff"], ["uv run ruff check", "ruff"],
	["npx tsc", "tsc"],
	["npx jest", "paths"], ["npx eslint", "paths"], ["mypy", "paths"], ["uv run mypy", "paths"],
	["npx vitest", "vitest"],
	["cargo test", "names"],
	["cargo check", "nothing"], ["cargo clippy", "nothing"], ["make test", "nothing"], ["make check", "nothing"],
	["go test", "go"], ["go vet", "go"],
	["flutter test", "flutter-test"], ["flutter analyze", "flutter-analyze"], ["dart analyze", "dart-analyze"], ["dart test", "dart-test"],
	["dart format --output=none", "dart-format"],
]);
export const CHECK_FORM_ENTRIES: readonly string[] = [...CHECK_FORM_OF.keys()];

interface CheckForm {
	/** The first word after the entry, when the tool reads it as something else than the rest: the words taken there, and what to call it in a block reason. */
	first?: { values: ReadonlySet<string>; noun: string };
	/** Options without a value. */
	flags: ReadonlySet<string>;
	/** Other spellings of an option without a value (pytest's `-qx`, `-rA`). */
	flagLike?: (word: string) => boolean;
	/** Options with a value, and whether the whole value is accepted. */
	valued: ReadonlyMap<string, (value: string) => boolean>;
	/** Whether a long option may carry its value after `=` (tsc takes a value as the next word only). */
	equals: boolean;
	/** Whether one `--` is taken: a script runner hands the words after it to the script. */
	dashDash: boolean;
	/**
	 * When set, one `--` is taken and every word after it (one that starts with `-` and a second `--`
	 * too) is judged by this rule only, as the tool reads all of them as paths: what it accepts, and
	 * what to call a refused word in a block reason.
	 */
	afterDashDash?: { accepts: (word: string) => boolean; noun: string };
	/** Whether a word that is not an option is accepted. */
	positional: (word: string) => boolean;
	/**
	 * Whether such a word must also name a file or folder that exists under the working directory and
	 * not be `true`/`false`: a script runner hands the word to the script's command, which could read
	 * a missing name as a subcommand or `false` as the value of a boolean option (`tsc --noEmit false` writes).
	 */
	existing?: boolean;
	/** What to call such a word in a block reason (default `path`). */
	noun?: string;
	/** A flag that must be there. */
	required?: string;
	/** The line of the block reason that says what is allowed. */
	allowed: (entry: string) => string;
}

/** A relative path of plain characters with no `..` part, and not a word a tool could read as an option. */
const checkInsidePath = (word: string): boolean => !word.startsWith("-") && nodeTestInside(word, /^[A-Za-z0-9._/-]+$/);
/**
 * Free text for an expression: 1 to 200 characters, no control character, and no leading `-` (an
 * option), `@` (the tools expand it as an arguments file, in a value position too) or `#` (bash drops
 * the rest of the line as a comment, so the tool would get fewer words than were judged).
 */
const CHECK_TEXT = /^(?![-@#])[^\u0000-\u001F\u007F-\u009F]{1,200}$/u;
const checkOneOf = (...values: string[]): ((value: string) => boolean) => {
	const set = new Set(values);
	return (value) => set.has(value);
};
const checkMatches = (pattern: RegExp): ((value: string) => boolean) => (value) => pattern.test(value);
const NO_VALUED: ReadonlyMap<string, (value: string) => boolean> = new Map();

/** A path, or a node id `path::Class::test[param]`: pytest looks the part after `::` up inside that file only. */
function pytestTargetOk(word: string): boolean {
	const at = word.indexOf("::");
	if (at === -1) return checkInsidePath(word);
	return checkInsidePath(word.slice(0, at)) && /^[^\u0000-\u001F\u007F-\u009F]{1,200}$/u.test(word.slice(at + 2));
}
const RUFF_CODES = checkMatches(/^[A-Z][A-Z0-9]{0,9}(,[A-Z][A-Z0-9]{0,9}){0,49}$/);

/**
 * Text for a test name or a tag expression handed to flutter or dart. On Windows both hand their
 * arguments to a .bat file, so cmd.exe reads them again: only characters cmd.exe gives no meaning to,
 * and a letter, digit or `_` first (no option, `@` arguments file or `#` comment).
 */
const FLUTTER_DART_TEXT = checkMatches(/^[A-Za-z0-9_][A-Za-z0-9 _.:/=-]{0,199}$/);
const FLUTTER_DART_TEXT_HINT = " Text values: letters, digits, spaces and _ . : / = - only.";
/** The values both test runners share: what selects the tests and how the results look. */
const FLUTTER_DART_TEST_VALUED: ReadonlyArray<[string, (value: string) => boolean]> = [
	["--name", FLUTTER_DART_TEXT],
	["--plain-name", FLUTTER_DART_TEXT],
	["-t", FLUTTER_DART_TEXT],
	["--tags", FLUTTER_DART_TEXT],
	["-x", FLUTTER_DART_TEXT],
	["--exclude-tags", FLUTTER_DART_TEXT],
	["-j", checkMatches(/^[1-9][0-9]?$/)],
	["--concurrency", checkMatches(/^[1-9][0-9]?$/)],
	["-r", checkOneOf("compact", "expanded", "failures-only", "github", "json", "silent")],
	["--reporter", checkOneOf("compact", "expanded", "failures-only", "github", "json", "silent")],
	["--timeout", checkMatches(/^([1-9][0-9]{0,5}[sx]|none)$/)],
	["--test-randomize-ordering-seed", checkMatches(/^([0-9]{1,10}|random)$/)],
	["--total-shards", checkMatches(/^[1-9][0-9]{0,3}$/)],
	["--shard-index", checkMatches(/^(0|[1-9][0-9]{0,3})$/)],
];
const PNPM_RUN_SCRIPTS: ReadonlySet<string> = new Set(["test", "lint", "typecheck", "build"]);

/** No option at all: the runner's own options and the options handed on to the script both run other code. */
const CHECK_PATHS_FORM: CheckForm = {
	flags: new Set(),
	valued: NO_VALUED,
	equals: false,
	dashDash: true,
	positional: checkInsidePath,
	allowed: (entry) => `Allowed: ${entry} [--] [paths inside the working directory], no options.`,
};
const CHECK_FORMS: Record<CheckFormName, CheckForm> = {
	paths: CHECK_PATHS_FORM,
	"existing-paths": {
		...CHECK_PATHS_FORM,
		existing: true,
		allowed: (entry) => `Allowed: ${entry} [--] [paths that exist inside the working directory], no options.`,
	},
	"pnpm-run": {
		...CHECK_PATHS_FORM,
		existing: true,
		// `pnpm run <anything>` would run any script of the package: only the four names npm run is listed with.
		first: { values: PNPM_RUN_SCRIPTS, noun: "script" },
		allowed: () => "Allowed: pnpm run test|lint|typecheck|build [--] [paths that exist inside the working directory], no options.",
	},
	vitest: {
		...CHECK_PATHS_FORM,
		// vitest reads its first word as a subcommand (init <project>, watch, bench): after `run` every word is a filter.
		first: { values: new Set(["run"]), noun: "subcommand" },
		allowed: () => "Allowed: npx vitest run [--] [paths inside the working directory], no options.",
	},
	// `cargo test [options] [testname] [-- test-options]`: the name only filters the tests of the package.
	names: {
		...CHECK_PATHS_FORM,
		dashDash: false,
		positional: checkMatches(/^[A-Za-z0-9_][A-Za-z0-9_:]{0,199}$/),
		noun: "test name",
		allowed: () => "Allowed: cargo test [test name filter], no options.",
	},
	// make reads a plain word as another goal and NAME=value as a variable (SHELL=... names the program that
	// runs the recipes); cargo check and cargo clippy take no word.
	nothing: {
		...CHECK_PATHS_FORM,
		dashDash: false,
		positional: () => false,
		noun: "argument",
		allowed: (entry) => `Allowed: ${entry}, with nothing after it.`,
	},
	// go reads any other word as an import path or a reserved name (all, std): only packages in or under the working directory.
	go: {
		...CHECK_PATHS_FORM,
		dashDash: false,
		positional: (word) => word === "." || (word.startsWith("./") && checkInsidePath(word)),
		noun: "package",
		allowed: (entry) => `Allowed: ${entry} [packages as . or ./paths inside the working directory, such as ./...], no options.`,
	},
	pytest: {
		flags: new Set(["--lf", "--ff", "--last-failed", "--failed-first", "--co", "--collect-only", "--no-header", "--no-summary", "--exitfirst", "--showlocals", "--strict-markers", "--quiet", "--verbose"]),
		// A cluster of the flags q v x s l, or -r with its report characters attached. No cluster holds an option that takes a value.
		flagLike: (word) => /^-[qvxsl]{1,6}$/.test(word) || /^-r[A-Za-z]{1,12}$/.test(word),
		valued: new Map<string, (value: string) => boolean>([
			["-k", checkMatches(CHECK_TEXT)],
			["-m", checkMatches(CHECK_TEXT)],
			["-r", checkMatches(/^[A-Za-z]{1,12}$/)],
			["--tb", checkOneOf("auto", "long", "short", "line", "native", "no")],
			["--maxfail", checkMatches(/^[1-9][0-9]{0,3}$/)],
			["--durations", checkMatches(/^(0|[1-9][0-9]{0,3})$/)],
			["--color", checkOneOf("yes", "no", "auto")],
			// Only to turn a plugin off: `-p name` imports that module.
			["-p", checkMatches(/^no:[A-Za-z0-9_.-]{1,60}$/)],
		]),
		equals: true,
		dashDash: false,
		positional: pytestTargetOk,
		allowed: (entry) =>
			`Allowed: ${entry} [-q -v -x -s -l] [--lf] [--ff] [--co] [--no-header] [--no-summary] [--strict-markers] [-rA] [-k expr] [-m expr] [--tb=style] [--maxfail=n] [--durations=n] [--color=yes|no|auto] [-p no:plugin] [paths or node ids inside the working directory].`,
	},
	ruff: {
		flags: new Set(["--no-fix", "--no-cache", "--statistics", "--exit-zero", "--quiet", "-q", "--verbose", "-v", "--preview", "--no-preview"]),
		valued: new Map<string, (value: string) => boolean>([
			["--select", RUFF_CODES],
			["--ignore", RUFF_CODES],
			["--extend-select", RUFF_CODES],
			["--output-format", checkOneOf("concise", "full", "json", "json-lines", "junit", "grouped", "github", "gitlab", "pylint", "rdjson", "azure", "sarif")],
			["--target-version", checkMatches(/^py3[0-9]{1,2}$/)],
			["--line-length", checkMatches(/^([1-9][0-9]?|[12][0-9]{2}|3[01][0-9]|320)$/)],
		]),
		equals: true,
		dashDash: false,
		positional: checkInsidePath,
		allowed: (entry) =>
			`Allowed: ${entry} [--no-fix] [--no-cache] [--statistics] [--exit-zero] [-q] [-v] [--preview] [--select codes] [--ignore codes] [--extend-select codes] [--output-format name] [--target-version py3xx] [--line-length n] [paths inside the working directory].`,
	},
	tsc: {
		flags: new Set(["--noEmit", "--pretty"]),
		valued: new Map<string, (value: string) => boolean>([
			["-p", checkInsidePath],
			["--project", checkInsidePath],
		]),
		equals: false,
		dashDash: false,
		// A source file only: tsc reads `false` or `true` after a boolean option as its value (`--noEmit false` writes files).
		positional: (word) => checkInsidePath(word) && /\.(ts|tsx|mts|cts)$/.test(word),
		// Without it tsc writes a .js file next to every source file.
		required: "--noEmit",
		allowed: () => "Allowed: npx tsc --noEmit [--pretty] [-p path] [source files inside the working directory].",
	},
	// No option whose value is a file, a folder, a program, a port or a device: those ran outside code or wrote outside (issue #321).
	"flutter-test": {
		flags: new Set(["--no-pub", "--fail-fast", "--no-fail-fast", "--run-skipped", "--ignore-timeouts", "--no-test-assets"]),
		valued: new Map<string, (value: string) => boolean>([
			...FLUTTER_DART_TEST_VALUED,
			// A compile-time constant as NAME=text; --dart-define-from-file, which reads a file, is not taken.
			["--dart-define", checkMatches(/^[A-Za-z_][A-Za-z0-9_.]{0,63}=[A-Za-z0-9 _.:/=-]{0,200}$/)],
		]),
		equals: true,
		dashDash: false,
		// flutter test reads every word after -- as a path under the working directory (`-- --coverage` writes nothing).
		afterDashDash: { accepts: (word) => nodeTestInside(word, /^[A-Za-z0-9._/-]+$/), noun: "path" },
		positional: checkInsidePath,
		allowed: () =>
			`Allowed: flutter test [--no-pub] [--name text] [--plain-name text] [-t tags] [-x tags] [-j n] [-r reporter] [--timeout 30s|2x|none] [--fail-fast] [--no-fail-fast] [--run-skipped] [--ignore-timeouts] [--no-test-assets] [--test-randomize-ordering-seed n|random] [--total-shards n] [--shard-index n] [--dart-define KEY=value] [paths inside the working directory] [-- paths].${FLUTTER_DART_TEXT_HINT}`,
	},
	"flutter-analyze": {
		flags: new Set(["--no-pub", "--fatal-infos", "--no-fatal-infos", "--fatal-warnings", "--no-fatal-warnings", "--no-congratulate", "--no-preamble"]),
		valued: NO_VALUED,
		equals: true,
		dashDash: false,
		positional: checkInsidePath,
		allowed: () =>
			"Allowed: flutter analyze [--no-pub] [--fatal-infos] [--no-fatal-infos] [--fatal-warnings] [--no-fatal-warnings] [--no-congratulate] [--no-preamble] [paths inside the working directory].",
	},
	"dart-analyze": {
		flags: new Set(["--fatal-infos", "--fatal-warnings", "--no-fatal-warnings"]),
		valued: new Map<string, (value: string) => boolean>([["--format", checkOneOf("default", "json", "machine")]]),
		equals: true,
		dashDash: false,
		positional: checkInsidePath,
		allowed: () => "Allowed: dart analyze [--fatal-infos] [--fatal-warnings] [--no-fatal-warnings] [--format default|json|machine] [paths inside the working directory].",
	},
	"dart-test": {
		flags: new Set(["--fail-fast", "--run-skipped", "--no-retry", "--chain-stack-traces", "--ignore-timeouts", "--no-color"]),
		valued: new Map<string, (value: string) => boolean>([["-n", FLUTTER_DART_TEXT], ["-N", FLUTTER_DART_TEXT], ...FLUTTER_DART_TEST_VALUED]),
		equals: true,
		dashDash: false,
		positional: checkInsidePath,
		allowed: () =>
			`Allowed: dart test [-n text] [-N text] [-t tags] [-x tags] [-j n] [-r reporter] [--timeout 30s|2x|none] [--fail-fast] [--run-skipped] [--no-retry] [--chain-stack-traces] [--ignore-timeouts] [--no-color] [--test-randomize-ordering-seed n|random] [--total-shards n] [--shard-index n] [paths inside the working directory].${FLUTTER_DART_TEXT_HINT}`,
	},
	// The entry holds --output=none: a second output option is the write-option check's (flutterDartWriteOption).
	"dart-format": {
		flags: new Set(["--set-exit-if-changed"]),
		valued: new Map<string, (value: string) => boolean>([
			["--show", checkOneOf("all", "changed", "none")],
			["--summary", checkOneOf("line", "profile", "none")],
			["--page-width", checkMatches(/^[1-9][0-9]{1,2}$/)],
		]),
		equals: true,
		dashDash: false,
		positional: checkInsidePath,
		allowed: () =>
			"Allowed: dart format --output=none [--set-exit-if-changed] [--show all|changed|none] [--summary line|profile|none] [--page-width n] [paths inside the working directory].",
	},
};

/**
 * The block reason when a command does not fit the form of the allowlist entry it passed on, undefined
 * when it does. As for gh and node --test, the raw words must hold nothing bash would rewrite, so the
 * judged words are the words the tool gets. Every word after the entry is judged, wherever it stands:
 * these tools read an option after a path as an option. Anything that cannot be judged is refused.
 */
export function checkFormViolation(cmd: string, entry: string, exists?: (word: string) => boolean): string | undefined {
	const formName = typeof entry === "string" ? CHECK_FORM_OF.get(entry) : undefined;
	if (formName === undefined) return `${typeof entry === "string" && entry !== "" ? reasonWord(entry) : "command"} is limited for this agent: unparseable command.`;
	const form = CHECK_FORMS[formName];
	const refuse = (why: string): string => `${entry} is limited for this agent: ${why}. ${form.allowed(entry)}`;
	// A failed existence check (the given function throwing included) reads as "not there", not as unjudgeable.
	const wordExists = (word: string): boolean => {
		try {
			return exists !== undefined ? exists(word) : fs.existsSync(path.join(process.cwd(), word));
		} catch {
			return false;
		}
	};
	try {
		if (typeof cmd !== "string") return refuse("unparseable command");
		const expansion = shellRawWords(cmd).find(wordHasShellExpansion);
		if (expansion !== undefined) return refuse(`shell expansion in ${reasonWord(expansion)}`);
		const words = shellWords(decodeAnsiCQuoting(cmd));
		const prefix = entry.split(" ");
		if (prefix.some((word, i) => words[i] !== word)) return refuse("unparseable command");
		let args = words.slice(prefix.length);
		if (form.first !== undefined) {
			const firstWord = args[0];
			if (firstWord === undefined) return refuse(`${form.first.noun} name is missing`);
			if (!form.first.values.has(firstWord)) return refuse(`${form.first.noun} ${reasonWord(firstWord)}`);
			args = args.slice(1);
		}
		let dashes = 0;
		let requiredSeen = form.required === undefined;
		for (let i = 0; i < args.length; i++) {
			const word = args[i];
			if (!word.startsWith("-")) {
				if (!form.positional(word) || (form.existing === true && (word.toLowerCase() === "true" || word.toLowerCase() === "false" || !wordExists(word)))) return refuse(`${form.noun ?? "path"} ${reasonWord(word)}`);
				continue;
			}
			if (word === "--" && form.afterDashDash !== undefined) {
				const rule = form.afterDashDash;
				const refused = args.slice(i + 1).find((rest) => !rule.accepts(rest));
				if (refused !== undefined) return refuse(`${rule.noun} ${reasonWord(refused)}`);
				break;
			}
			if (word === "--" && form.dashDash && dashes++ === 0) continue;
			if (form.flags.has(word) || form.flagLike?.(word) === true) {
				if (word === form.required) requiredSeen = true;
				continue;
			}
			// Only a long option may carry its value after `=`; a short one takes it as the next word.
			const eq = form.equals && word.startsWith("--") ? word.indexOf("=") : -1;
			const name = eq === -1 ? word : word.slice(0, eq);
			const accepts = form.valued.get(name);
			if (!accepts) return refuse(`option ${reasonWord(word)}`);
			const value = eq === -1 ? args[++i] : word.slice(eq + 1);
			if (value === undefined || !accepts(value)) return refuse(`value for ${name}`);
		}
		if (!requiredSeen) return refuse(`${form.required} is required`);
		return undefined;
	} catch {
		return refuse("unparseable command");
	}
}

/** Guards inside a child: a default bash timeout, the role's bash allowlist, and git writes reserved for the devops role. */
function registerBashGuard(pi: GuardPi, env: Record<string, string | undefined>): void {
	const t = readTaskEnv(env);
	const allow = t.bashAllow;
	const gitWrite = t.gitWrite;
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "bash") return;
		const input = event.input as { command?: unknown; timeout?: unknown };
		if (input.timeout === undefined || input.timeout === null) input.timeout = CHILD_BASH_TIMEOUT_S;
		const cmd = String(input.command ?? "").trim();
		if (allow.length) {
			const shellOperator = shellOperatorIn(cmd);
			const words = shellWords(decodeAnsiCQuoting(cmd));
			// A git command with global options gets no prefix credit: only the scoped -C form
			// (scopedGitDashCCanonical) may pass, checked via its plain equivalent. Env-assignment
			// prefixes (GIT_DIR=...) never start with an allowed prefix and stay rejected as before.
			const gitGlobals = words[0] === "git" && words[1]?.startsWith("-") === true;
			let allowed = allow.some((p) => cmd === p || cmd.startsWith(`${p} `));
			if (gitGlobals) {
				let cwd: string | undefined;
				try {
					cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
				} catch {
					cwd = undefined; // no cwd to resolve -C against: fail closed
				}
				const canonical = scopedGitDashCCanonical(cmd, cwd);
				allowed = canonical !== undefined && allow.some((p) => canonical === p || canonical.startsWith(`${p} `));
			}
			if (!allowed || shellOperator) {
				return {
					block: true,
					reason: gitGlobals && !shellOperator ? "git global options are not allowed for this agent, except a single -C <dir> inside the working directory before an allowed read-only git subcommand" : `bash is limited to single commands starting with: ${allow.join(", ")} (no shell operators) for this agent`,
				};
			}
			// A raw word that starts with # begins a shell comment: bash drops it and the rest of the line, so
			// the command that would run is not the one judged here. Quoted or mid-word # is not a comment.
			if (shellRawWords(cmd).some((word) => word.startsWith("#"))) {
				return { block: true, reason: "a word that starts with # begins a shell comment: bash drops it and the rest of the line, so the command that runs is not the one that was checked. Quote the word or remove it." };
			}
			// A command that passed on the gh read prefixes alone gets no credit beyond their exact forms.
			// When a broader entry matches too (librarian's `gh`, a configured `gh pr`), the role keeps what it had.
			const matched = allow.filter((p) => cmd === p || cmd.startsWith(`${p} `));
			if (matched.length > 0 && matched.every((p) => GH_READ_PREFIXES.includes(p))) {
				const ghReason = ghReadViolation(cmd);
				if (ghReason !== undefined) return { block: true, reason: ghReason };
			}
			// The same for the test runner: a command that passed on `node --test` alone may use only the listed
			// options, a preload file and test paths under the working directory.
			if (matched.length > 0 && matched.every((p) => p === NODE_TEST_PREFIX)) {
				const nodeReason = nodeTestViolation(cmd);
				if (nodeReason !== undefined) return { block: true, reason: nodeReason };
			}
			// And for the check commands with a fixed form (npm scripts, bun test, pytest, ruff, tsc, flutter, dart):
			// no entry of these starts with another one, so a command passes on one of them at most. A flutter or
			// dart command with a write option is left to the write-option check below, which blocks it with its own reason.
			if (matched.length > 0 && matched.every((p) => CHECK_FORM_OF.has(p)) && flutterDartWriteOption(cmd) === undefined) {
				const formCwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
				for (const entry of matched) {
					const formReason = checkFormViolation(cmd, entry, (word) => fs.existsSync(path.join(formCwd, word)));
					if (formReason !== undefined) return { block: true, reason: formReason };
				}
			}
		}
		const writeOpt = allow.length > 0 ? (flutterDartWriteOption(cmd) ?? gitReadOnlyWriteOption(cmd)) : undefined;
		if (writeOpt) {
			return { block: true, reason: `읽기 전용 역할은 파일을 쓰는 옵션을 쓸 수 없다(${writeOpt})` };
		}
		// After the write-option check (so a quoted `--output` keeps its specific reason), a read-only
		// git command must not contain a word bash would rewrite first: the checks judge decoded words,
		// so a brace/glob/parameter/tilde/backslash expansion could turn a judged word into another one.
		const expansion = allow.length > 0 && shellWords(decodeAnsiCQuoting(cmd))[0] === "git" ? gitShellExpansion(cmd) : undefined;
		if (expansion !== undefined) {
			return { block: true, reason: `read-only git commands cannot contain shell expansions, because bash would rewrite the word before git runs: ${expansion}` };
		}
		const sub = gitWrite ? undefined : gitWriteSubcommand(cmd);
		if (sub === GIT_WRITE_TOO_DEEP) {
			return { block: true, reason: "git write check: command nests too deeply to check" };
		}
		if (sub) {
			return { block: true, reason: `git ${sub} is reserved for the devops role: workers share one working tree, so it could capture or erase other workers' changes, and a push cannot be undone. Mention needed version-control steps in your report instead.` };
		}
		if (!gitWrite && !isOff("XIEGENT_FULL_TEST_GUARD", env)) {
			try {
				const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
				if (repoRunsTestsInCi(cwd)) {
					const testScript = readTestScript(cwd);
					if (fullSuiteCommand(cmd, { testScript }) !== undefined) {
						return { block: true, reason: `full test suite blocked: CI runs every test before merge; run only the test files for this change, e.g. "${scopedTestSuggestion(testScript)}"` };
					}
				}
			} catch { /* time-saving guard only: anything unjudgeable is allowed */ }
		}
	});
}

/**
 * Registers every guard that runs inside a child task process: the bash timeout/allowlist/git-write
 * guard first, the final-format/required-reads guard second, and the scope/edit-lock guard last (a call
 * blocked by an earlier guard never takes a file lock). `env` carries the child's PI_TASK_* values.
 */
export function registerChildGuards(pi: GuardPi, env: Record<string, string | undefined> = process.env): void {
	registerBashGuard(pi, env);
	registerFinalFormatGuard(pi, env);
	registerLimitedEditGuard(pi, env);
	registerScopeGuard(pi, env); // last: a call blocked by an earlier guard never takes a file lock
}
