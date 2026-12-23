/**
 * Finds a shell command that starts or hands off Orca work, for the worker-mode guard: an Orca
 * worker does not delegate again (spec 2026-11-29-agy-pi-split.md 3.3 D4, "워커는 재위임 못 함").
 *
 * What counts as delegation, read from the installed Orca CLI (`orca orchestration --help`,
 * `orca orchestration send --help`, its argument parser):
 * - `orca orchestration worker-start ...` (every flag, `--help` included),
 * - `orca orchestration dispatch ...` (hands a task to a terminal),
 * - `orca orchestration send ... --type handoff` (and `--type dispatch`).
 * Everything else stays open: `ask`, `reply`, `send --type worker_done|status|question|escalation`,
 * `worker-read`, `worker-list`, `check`, ...
 *
 * The Orca CLI reads only long flags: `--flag value` or `--flag=value`, no short flags, no prefix
 * abbreviations. A token that does not start with `--` is a command-path word wherever it stands, and a
 * repeated flag keeps its last value, so every `--type` is judged. This module reads the command the way
 * the shell hands it to Orca (quotes stripped), then applies those rules, so `orca.exe`, a path, an env
 * prefix, `--type=handoff`, `"worker-start"` and `o''rca` all reach the same answer.
 *
 * Where it looks: every segment, `$(...)`/backtick/`<(...)` substitution, `bash|sh -c` code, `eval`,
 * `cmd /c`, `pwsh -Command|-EncodedCommand`, a heredoc or here-string fed to a shell, and the text an
 * `echo`/`printf`/`cat` pipes into a shell. A word that is only data (`echo "orca orchestration
 * worker-start"`, a heredoc fed to `cat`, a commit message) is not a command and passes. Anything that
 * decides the verdict but cannot be read (`orca orchestration $SUB`, `--type "$T"`) is refused
 * (`unresolved`), because it may expand to a delegation.
 *
 * Limits (lexical only): the text of a script file the worker wrote and then runs, a command built from
 * pieces at run time (`"$a$b"` with unknown values), text a pipeline rewrites before a shell reads it
 * (`echo ... | sed ... | bash`), the body of a heredoc fed to python/node (a search for the words would also refuse
 * documents that merely mention them), and a program that spawns Orca by code other than the `-c`/`-e` string
 * forms are not seen. A word that expands or is a pattern where the answer is decided (`$x`, `{a,b}`, `*`, `?`, `[x]`,
 * `^`, `!x!`, `%x%`, `('a'+'b')`, `@splat`) is refused as `unresolved`. Repeated `--type` flags are all judged, though the
 * CLI uses the last one (a conservative reading). The guard stops a worker that delegates by mistake or by habit; it is
 * not a sandbox.
 *
 * No pi imports: node tests import this file directly. It is shared byte-for-byte with Xiegent-Agy.
 */

import { decodeAnsiCEscapes, isCodeRunnerInvocation, isPipeBefore, scanCommandWords } from "./bash-analyze.ts";
import { findHeredocBodySubstitutions, findSubstitutions, parseBash } from "./bash-parse.ts";
import type { BashSegment, BashWord } from "./bash-parse.ts";
import { isOrcaWorkerDelegationSwitchOn } from "./orca-worker.ts";

export type OrcaDelegationKind = "worker-start" | "dispatch" | "handoff" | "unresolved";

export interface OrcaDelegation {
	kind: OrcaDelegationKind;
}

/** Tells a refused worker what to do instead (both platforms show this line). */
const INSTEAD =
	"For extra work, ask the coordinator with `orca orchestration ask` or report remaining items in `worker_done` (`orchestration reply`, `send --type worker_done|status|question`, and `worker-read` remain allowed). When mentioning command text in a report body, wrap it in single quotes or pass `--body-file` (backticks execute in bash).";

const REASONS: Readonly<Record<OrcaDelegationKind, string>> = {
	"worker-start": `[xiegent-orca-worker] An Orca worker cannot start another worker (\`orca orchestration worker-start\` is blocked). ${INSTEAD}`,
	dispatch: `[xiegent-orca-worker] An Orca worker cannot dispatch work to another terminal (\`orca orchestration dispatch\` is blocked). ${INSTEAD}`,
	handoff: `[xiegent-orca-worker] An Orca worker cannot hand off work (\`orca orchestration send --type handoff|dispatch\` is blocked). ${INSTEAD}`,
	unresolved: `[xiegent-orca-worker] Cannot read the \`orca orchestration\` subcommand or \`--type\` value (variable, substitution, or glob), so it cannot be confirmed safe from starting or handing off work. Write the subcommand and --type literally. ${INSTEAD}`,
};

/** The refusal text for one finding. */
export function orcaDelegationReason(kind: OrcaDelegationKind): string {
	return REASONS[kind];
}

/**
 * True when `XIEGENT_ORCA_WORKER_ALLOW_DELEGATION` (the same switch the `task`/`Agent` block honors) opens delegation; whether
 * the switch is honored at all is the shared policy's (orca-worker.ts `EXECUTION_MODE_POLICY`).
 */
export function isOrcaRedelegationAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
	return isOrcaWorkerDelegationSwitchOn(env);
}

const MAX_DEPTH = 8;
// Nested scans (substitutions, -c strings, heredocs, producers, probes) one command may cost. A command that
// needs more is judged by its text alone (`exhausted`), so a deep nest cannot slow the guard down or hide a call.
const MAX_SCANS = 4096;
const MAX_PROBES = 256;
// A variable expansion longer than this is left as it is (and so reads as unresolved): `a=$a$a` doubled 30 times is not a command.
const MAX_EXPANDED = 65536;

/** Flags of the Orca CLI that never take a value (`CLI_BOOLEAN_FLAGS` of the installed CLI): they must not eat the next word. */
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
	"accept-changed-state", "activate", "agent-wait", "all", "allow-failed-archive-hook", "allow-public", "allow-system-shortcut",
	"annotate", "attachments", "check", "children", "comments", "compact", "connect", "current", "current-json", "current-sqlite",
	"debug", "delete-branch", "delta", "dry-run", "enter", "focus", "grant-desktop-control", "force", "fresh", "full", "full-tree",
	"help", "if-changed", "inject", "include-archived", "include-remote", "include-visual-layouts", "index-status", "interactive",
	"interrupt", "join", "keep-open", "json", "latest-json", "local", "messages", "me", "mobile", "mobile-pairing", "no-pairing",
	"screen", "parent-current", "provision", "ready", "recipe-json", "refuse-public", "reclaim-stale-lock", "references", "relations",
	"relay", "remove", "removed", "reinstall", "restore-window", "return-preamble", "rotate", "run-hooks", "run-setup", "show-profile",
	"staged", "supervise", "switch", "tab", "takeover-legacy", "tasks", "text-stdin", "unread", "urls", "value-stdin", "wait", "yes",
]);

const SHELL_STEMS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish", "csh", "tcsh", "rbash", "mksh", "pdksh", "yash", "xonsh", "nu"]);
const SHELL_LONG_ARG_OPTIONS: ReadonlySet<string> = new Set(["--rcfile", "--init-file", "--emulate"]);
const PWSH_STEMS: ReadonlySet<string> = new Set(["pwsh", "powershell"]);
const EVAL_STEMS: ReadonlySet<string> = new Set(["iex", "invoke-expression"]);
const PRODUCER_STEMS: ReadonlySet<string> = new Set(["echo", "printf", "cat", "write-output", "write-host"]);
const START_STEMS: ReadonlySet<string> = new Set(["start", "start-process", "saps"]);
// Commands that read their commands from stdin when no command is given on their line.
const STDIN_RUNNER_STEMS: ReadonlySet<string> = new Set(["ssh", "at", "batch"]);
// Commands that carry a command line in their words without being a shell. Their words are searched as text.
const LAUNCHER_STEMS: ReadonlySet<string> = new Set(["ssh", "wsl", "runas", "invoke-command", "icm", "busybox", ...START_STEMS]);
// Commands whose words may name Orca's command group after something that is not Orca itself (`node cli.js orchestration worker-start`).
const RUNNER_STEMS: ReadonlySet<string> = new Set([
	...LAUNCHER_STEMS, "node", "npx", "pnpm", "yarn", "npm", "bun", "bunx", "deno", "python", "python3", "py", "ruby", "perl", "php",
	"java", "dotnet", "uv", "uvx", "pipx", "cmd",
]);
// Names a drive path can end with after the tokenizer dropped its backslashes, longest first (`...cmd`, not `...sh`).
const MANGLED_PATH_NAMES: readonly string[] = ["powershell", "python3", "python", "pwsh", "bash", "dash", "zsh", "ksh", "cmd", "ssh", "wsl", "node", "sh"];
// Commands that only print, search or list their words, so `orchestration worker-start` among them is data.
// Only the fallbacks in judgeWords look at this set; a command that is itself orca or a shell is always judged.
const NON_EXEC_STEMS: ReadonlySet<string> = new Set([
	"echo", "printf", "cat", "grep", "egrep", "fgrep", "rg", "ag", "ffgrep", "fffind", "head", "tail", "wc", "ls", "dir", "git", "gh",
	"which", "where", "whereis", "type", "diff", "cmp", "jq", "sort", "uniq", "tr", "cut", "tee", "less", "more", "file", "stat",
	"write-output", "write-host", "select-string", "get-content",
]);

type Vars = Map<string, string>;

interface Scan {
	budget: number;
}

// `$`/backtick expand in bash and PowerShell; a leading `@name` is PowerShell splatting; `%NAME%` is a cmd variable.
const isDynamic = (w: BashWord): boolean => w.uncertain === true || /[$`]/.test(w.text) || /^@[A-Za-z_]/.test(w.text) || /%[A-Za-z_][A-Za-z0-9_]*%/.test(w.text);
// A word the shell or cmd or PowerShell rewrites before the program sees it: brace and glob patterns, cmd `^`/`!x!`/`%i`, PowerShell
// `('a'+'b')` and `-f`. Such a word where the answer is decided cannot be read.
const isWild = (w: BashWord): boolean => /[{}*?[\]^!()+%]/.test(w.text);

/** Command name of a word, lowercase, directory and a Windows launcher suffix removed (`C:/x/ORCA.EXE` -> `orca`). */
function stemOf(text: string): string {
	const slash = text.replace(/\\/g, "/");
	const base = slash.slice(slash.lastIndexOf("/") + 1).toLowerCase();
	// Windows drops trailing dots and spaces from a name (`orca.exe.` opens orca.exe).
	const stem = base.replace(/[. ]+$/, "").replace(/\.(?:exe|cmd|bat|com|ps1)$/, "");
	// A drive path whose backslashes the shared tokenizer dropped (`"C:\Windows\System32\cmd.exe"` -> `C:WindowsSystem32cmd.exe`)
	// has no separator left: it names the known command it ends with.
	if (/^[a-z]:/.test(stem) && !slash.includes("/")) {
		for (const name of MANGLED_PATH_NAMES) if (stem.endsWith(name)) return name;
	}
	return stem;
}

/**
 * True for a word that names the Orca CLI. The suffix test (not the whole name) is on purpose: the shared
 * tokenizer drops a backslash even inside double quotes, so `"C:\Users\x\orca.exe"` reaches here as
 * `C:Usersxorca.exe`. A wider match only makes the guard look at more commands, and it still refuses only
 * when the words after it are a delegation.
 */
function isOrcaWord(text: string): boolean {
	return stemOf(text).endsWith("orca");
}

const TOO_BIG = new Error("variable expansion too long");

/** `text` with the variables this command set filled in, three levels deep; text that would grow past MAX_EXPANDED is returned as it came (it then reads as unresolved). The size is counted before the string is built. */
function expandVars(text: string, vars: Vars): string {
	let out = text;
	try {
		for (let pass = 0; pass < 3 && out.includes("$"); pass++) {
			let size = out.length;
			const next = out.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (m, a?: string, b?: string) => {
				const v = vars.get((a ?? b) as string);
				if (v === undefined) return m;
				size += v.length - m.length;
				if (size > MAX_EXPANDED) throw TOO_BIG;
				return v;
			});
			if (next === out) break;
			out = next;
		}
	} catch (e) {
		if (e === TOO_BIG) return text;
		throw e;
	}
	return out;
}

/** Words with the variables this command already set filled in; an unquoted word splits at whitespace the way the shell does. */
function expandWords(words: BashWord[], vars: Vars): BashWord[] {
	if (vars.size === 0) return words;
	const out: BashWord[] = [];
	for (const w of words) {
		if (!w.text.includes("$")) {
			out.push(w);
			continue;
		}
		const text = expandVars(w.text, vars);
		if (text === w.text) {
			out.push(w);
		} else if (w.quoted) {
			out.push({ ...w, text });
		} else {
			for (const part of text.split(/\s+/)) if (part !== "") out.push({ text: part, quoted: false, ...(w.uncertain ? { uncertain: true } : {}) });
		}
	}
	return out;
}

function recordAssignments(seg: BashSegment, words: BashWord[], vars: Vars): void {
	const set = (word: BashWord): void => {
		const eq = word.text.indexOf("=");
		if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word.text.slice(0, eq))) vars.set(word.text.slice(0, eq), expandVars(word.text.slice(eq + 1), vars));
	};
	if (words.length === 0) {
		for (const a of seg.assignments) set(a);
		return;
	}
	if (/^(?:export|declare|typeset|local|readonly)$/.test(words[0].text)) for (const w of words.slice(1)) set(w);
}

interface OrcaFlag {
	name: string;
	value: string | true;
	/** The value cannot be read (it expands, or is a pattern). */
	dynamic: boolean;
	/** The flag name itself cannot be read: it may be `--type`. */
	dynamicName: boolean;
}

const unreadable = (text: string): boolean => isDynamic({ text, quoted: false }) || isWild({ text, quoted: false });

/**
 * Splits the words after `orca` into flags and command-path words the way the CLI's parser does: `--flag=value`;
 * `--flag value` unless the flag is boolean; a value never starts with `--`. `eatCommand` says whether a flag may eat the
 * word `orchestration` that follows it: the CLI keeps it as the command when the flag stands before the command path
 * (`orca --verbose orchestration worker-start`) and eats it otherwise (`orca --environment orchestration orchestration ...`),
 * and which one applies depends on a command-path table this module does not carry, so both readings are judged.
 */
function splitOrcaArgs(args: BashWord[], eatCommand: boolean): { flags: OrcaFlag[]; positional: BashWord[] } {
	const flags: OrcaFlag[] = [];
	const positional: BashWord[] = [];
	for (let i = 0; i < args.length; i++) {
		const w = args[i];
		if (!w.text.startsWith("--")) {
			positional.push(w);
			continue;
		}
		const body = w.text.slice(2);
		const eq = body.indexOf("=");
		if (eq !== -1) {
			const name = body.slice(0, eq);
			const value = body.slice(eq + 1);
			flags.push({ name, value, dynamic: unreadable(value), dynamicName: unreadable(name) });
			continue;
		}
		const next = args[i + 1];
		if (!BOOLEAN_FLAGS.has(body) && next !== undefined && !next.text.startsWith("--") && (eatCommand || next.text.toLowerCase() !== "orchestration")) {
			flags.push({ name: body, value: next.text, dynamic: unreadable(next.text), dynamicName: unreadable(body) });
			i++;
		} else {
			flags.push({ name: body, value: true, dynamic: false, dynamicName: unreadable(body) });
		}
	}
	return { flags, positional };
}

/** Judges `orca ...` arguments. `args` are the words after the Orca word, or from `orchestration` on. `viaXargs`: more words arrive on stdin. */
function judgeOrcaArgs(args: BashWord[], viaXargs = false): OrcaDelegation | undefined {
	for (const eatCommand of [false, true]) {
		const r = judgeSplit(splitOrcaArgs(args, eatCommand), viaXargs);
		if (r) return r;
	}
	return undefined;
}

function judgeSplit({ flags, positional }: { flags: OrcaFlag[]; positional: BashWord[] }, viaXargs: boolean): OrcaDelegation | undefined {
	const [top, sub] = positional;
	if (top === undefined) return viaXargs ? { kind: "unresolved" } : undefined;
	if (isDynamic(top) || isWild(top)) return { kind: "unresolved" };
	if (top.text.toLowerCase() !== "orchestration") return undefined;
	if (sub === undefined) return viaXargs ? { kind: "unresolved" } : undefined;
	if (isDynamic(sub) || isWild(sub)) return { kind: "unresolved" };
	switch (sub.text.toLowerCase()) {
		case "worker-start":
			return { kind: "worker-start" };
		case "dispatch":
			return { kind: "dispatch" };
		case "send": {
			// A word after the subcommand that expands, or a flag name that does, may be `--type` or its value.
			if (positional.slice(2).some((w) => isDynamic(w) || isWild(w)) || flags.some((f) => f.dynamicName)) return { kind: "unresolved" };
			for (const f of flags) {
				if (f.name.toLowerCase() !== "type") continue;
				// `xargs orca orchestration send --type`: the value arrives on stdin.
				if (f.value === true) {
					if (viaXargs) return { kind: "unresolved" };
					continue;
				}
				if (f.dynamic) return { kind: "unresolved" };
				const type = f.value.toLowerCase();
				if (type === "handoff" || type === "dispatch") return { kind: "handoff" };
			}
			return undefined;
		}
		default:
			return undefined;
	}
}

/**
 * Text fallback for code that carries a command line as a string (`node -e`, `python -c`, `ssh host "..."`):
 * `orchestration` followed by `worker-start`, `dispatch`, or `send ... --type handoff`, separated by
 * spaces, quotes or commas (a JSON/Python argument list).
 */
// Up to three flags (each with at most one value) may stand between `orchestration` and the subcommand (`orchestration --json worker-start`).
const TEXT_GAP = String.raw`(?:[\s'",]+--[\w-]+(?:=[^\s'",]*)?(?:[\s'",]+(?!--)[^\s'",]+)?){0,3}[\s'",)\]]+`;
const TEXT_WORKER_START_RE = new RegExp(String.raw`orchestration${TEXT_GAP}worker-start(?![\w-])`);
const TEXT_DISPATCH_RE = new RegExp(String.raw`orchestration${TEXT_GAP}dispatch(?![\w-])`);
const TEXT_SEND_RE = new RegExp(String.raw`orchestration${TEXT_GAP}send(?![\w-])`);

function textDelegation(text: string): OrcaDelegation | undefined {
	const t = text.toLowerCase();
	if (!t.includes("orchestration")) return undefined;
	if (TEXT_WORKER_START_RE.test(t)) return { kind: "worker-start" };
	if (TEXT_DISPATCH_RE.test(t)) return { kind: "dispatch" };
	if (TEXT_SEND_RE.test(t) && /--type[\s='",:]+(?:handoff|dispatch)(?![\w-])/.test(t)) return { kind: "handoff" };
	return undefined;
}

/** Reads a `/dev/stdin`-like operand: a script that is the shell's own stdin. */
const STDIN_OPERAND_RE = /^(?:\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+)$/;

/** Options of a shell command line: its `-c` code, or `stdin` when it reads commands from stdin (no operand, `-s`, `-`, `/dev/stdin`), or neither when it runs a script file. */
function shellInput(rest: BashWord[]): { code?: string; stdin: boolean } {
	let hasC = false;
	let hasS = false;
	let i = 0;
	for (; i < rest.length; i++) {
		const t = rest[i].text;
		if (t === "--") {
			i++;
			break;
		}
		if (t === "-") return { stdin: true };
		if (t.startsWith("--")) {
			if (SHELL_LONG_ARG_OPTIONS.has(t)) i++;
			continue;
		}
		if ((t.startsWith("-") || t.startsWith("+")) && t.length > 1) {
			const cluster = t.slice(1);
			if (t[0] === "-" && cluster.includes("c")) hasC = true;
			if (t[0] === "-" && cluster.includes("s")) hasS = true;
			if (/[oO]$/.test(cluster)) i++;
			continue;
		}
		break;
	}
	if (hasC) return { code: rest[i]?.text, stdin: false };
	if (hasS || rest[i] === undefined || rest[i].text === "-" || STDIN_OPERAND_RE.test(rest[i].text)) return { stdin: true };
	return { stdin: false };
}

/**
 * The command line `pwsh`/`powershell` runs: the words after `-Command` (joined), a decoded `-EncodedCommand`, or the first
 * plain word. Options may be written with `/` (Windows PowerShell), shortened (`-c`, `-Comm`, `-e`, `-ec`, `-Enc`) or with a
 * colon value (`-c:"..."`, `-EncodedCommand:...`). `-File` runs a script (the words after it are its arguments); `-` is stdin.
 */
function pwshCode(rest: BashWord[]): string | undefined {
	for (let i = 0; i < rest.length; i++) {
		const raw = rest[i].text.replace(/^\//, "-");
		const colon = raw.indexOf(":");
		const lower = (colon > 0 ? raw.slice(0, colon) : raw).toLowerCase();
		const attached = colon > 0 ? raw.slice(colon + 1) : undefined;
		if (/^-c(?:o(?:m(?:m(?:a(?:n(?:d(?:withargs)?)?)?)?)?)?)?$/.test(lower)) {
			return attached !== undefined ? attached : rest.slice(i + 1).map((w) => w.text).join(" ");
		}
		if (lower === "-ec" || (lower.length >= 2 && "-encodedcommand".startsWith(lower))) {
			const b64 = attached ?? rest[i + 1]?.text ?? "";
			try {
				return Buffer.from(b64, "base64").toString("utf16le");
			} catch {
				return undefined;
			}
		}
		if (lower === "-f" || (lower.length >= 2 && "-file".startsWith(lower))) return (attached ?? rest[i + 1]?.text) === "-" ? "-" : undefined;
		if (!lower.startsWith("-")) return rest.slice(i).map((w) => w.text).join(" ");
		// A value-taking option: its value is not code.
		if (attached === undefined && /^-(?:ex\w*|ep|workingdirectory|wd|inputformat|outputformat|configurationname|version|windowstyle|w|settingsfile|psconsolefile)$/.test(lower)) i++;
	}
	return undefined;
}

/** `text` without the characters a shell removes while it reads quotes, escapes and `$'..'` (`o''rca` -> `orca`). */
const unquoted = (text: string): string => text.replace(/['"\\$`]/g, "");

/**
 * The verdict when the scan budget, the nesting depth or an error ended the scan: a text that names Orca's orchestration group
 * (quotes undone) cannot be cleared, and neither can one that still expands (`${o}rca ${o}rchestration worker-${s}tart`),
 * because what it expands to is not known.
 */
function exhausted(text: string): OrcaDelegation | undefined {
	const t = unquoted(text);
	// An encoded command (`pwsh -ec <base64>`) names nothing in the clear.
	return (/orca/i.test(t) && /orchestration/i.test(t)) || /[$`]/.test(text) || /(?:^|\s)[-/]e(?:c|nc\w*)?\s+[A-Za-z0-9+/=]{16,}/i.test(text) ? { kind: "unresolved" } : undefined;
}

/** PowerShell and cmd do not treat `\` as an escape: read it as a path separator, so `.\orca.exe` and `C:\x\orca.cmd` keep their name. */
const winText = (code: string): string => code.replace(/\\/g, "/");

/** `command` with every top-level `$(...)` and backtick span replaced by `$__S__` (process substitutions `<(...)` stay). */
function maskSubstitutions(command: string): string {
	const spans = findSubstitutions(command)
		.filter((r) => command[r.start] !== "<" && command[r.start] !== ">")
		.sort((a, b) => a.start - b.start);
	if (spans.length === 0) return command;
	let out = "";
	let at = 0;
	for (const r of spans) {
		if (r.start < at) continue;
		out += command.slice(at, r.start) + "$__S__";
		at = r.end;
	}
	return out + command.slice(at);
}

/**
 * What the shell reads, without what it skips: a PowerShell single-quoted here-string `@'...'@` is one literal word
 * (an apostrophe in its text must not open a quote), and a line that starts with `#` is a comment (a backtick or quote in it
 * must not swallow the lines after it).
 */
function prepare(command: string): string {
	return command.replace(/@'[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*'@/g, "'ps-here-string'").replace(/^[ \t]*#.*$/gm, "");
}

// A heredoc marker that ends a segment without its body: `cat <<'EOF'`, `... <<-EOF`, with redirections after it (`cat <<'EOF' 2>/dev/null`).
const OPEN_HEREDOC_RE = /<<-?[ \t]*(?:'[^'\n]*'|"[^"\n]*"|\\?[\w-]+)(?:[ \t]+[0-9]*[<>&][^\n]*)?[ \t]*$/;

/**
 * parseBash keeps the body of `cat <<'EOF' | sh && echo done` on the segment that follows the heredoc marker's line, as that
 * segment's own words (`echo done body EOF`), whatever stands between: a pipe, `&&`, `;`, `||`. The body belongs to the segment
 * that holds the marker (`cat`, or `sh` itself in `sh <<EOF && echo ok`). So when a segment ended with a heredoc marker and
 * none has taken the body yet, the first segment after it that has a newline is read up to the newline only, and the rest
 * becomes a heredoc of the marker's segment: a shell reading that segment's stdin (directly or through the pipe) runs it.
 */
function withGluedHeredocs(segments: BashSegment[]): BashSegment[] {
	const out = segments.slice();
	let markerAt = -1;
	for (let i = 0; i < out.length; i++) {
		const seg = out[i];
		const nl = seg.raw.indexOf("\n");
		if (markerAt >= 0 && nl !== -1 && seg.heredocs.length === 0) {
			const head = parseBash(seg.raw.slice(0, nl))[0];
			if (head !== undefined) {
				const marker = out[markerAt];
				out[markerAt] = { ...marker, heredocs: [...marker.heredocs, { delim: "", quoted: /<<-?[ \t]*['"\\]/.test(marker.raw), body: seg.raw.slice(nl + 1) }] };
				out[i] = head;
				markerAt = -1;
			}
		}
		if (markerAt < 0 && OPEN_HEREDOC_RE.test(out[i].raw)) markerAt = i;
	}
	return out;
}

/** What a producer command (`echo ...`, `printf ...`, `cat <<EOF`, `cat <<< ...`) prints, as text to scan: its words after the command name, escapes decoded (`echo -e 'worker\x2dstart'`). */
function producerOutput(command: string): string {
	const out: string[] = [];
	for (const seg of parseBash(command)) {
		const at = scanCommandWords(seg.words).index;
		if (at >= seg.words.length || !PRODUCER_STEMS.has(stemOf(seg.words[at].text))) continue;
		out.push(...segmentText(seg, seg.words.slice(at + 1)));
	}
	return decodeAnsiCEscapes(out.join(" "));
}

/** The text a pipeline member hands on: its words, heredoc bodies and here-strings (`0<<<` and `<<<` alike). */
function segmentText(seg: BashSegment, words: BashWord[]): string[] {
	return [
		...words.filter((w) => !/^-[neE]+$/.test(w.text)).map((w) => w.text),
		...seg.heredocs.map((h) => h.body),
		...seg.redirects.filter((r) => r.op.endsWith("<<<")).map((r) => r.target),
	];
}

interface Ctx {
	depth: number;
	scan: Scan;
	vars: Vars;
	/** What the command's own `$(...)` substitutions print (producers only): the code of `eval "$(echo ...)"`. */
	subTexts: string[];
	/** Index of the segment being judged, and the indices of segments that read their commands from stdin. */
	idx: number;
	stdinAt: number[];
}

function scanText(command: string, depth: number, scan: Scan, inherited: Vars): OrcaDelegation | undefined {
	if (depth > MAX_DEPTH || scan.budget <= 0) return textDelegation(unquoted(command)) ?? exhausted(command);
	scan.budget--;
	return scanOne(prepare(command), depth, scan, inherited);
}

function scanOne(command: string, depth: number, scan: Scan, inherited: Vars): OrcaDelegation | undefined {
	const vars: Vars = new Map(inherited);
	const parsed = parseBash(command);
	const subTexts: string[] = [];
	// Substitutions are read from the segments with each heredoc body moved to its marker (the parser leaves a body after
	// `; echo x` on the next segment and would read a backtick in a quoted body as a substitution); only an unquoted body expands.
	for (const seg of withGluedHeredocs(parsed)) {
		const subs = [...seg.substitutions, ...seg.heredocs.filter((h) => h.delim === "" && !h.quoted).flatMap((h) => findHeredocBodySubstitutions(h.body))];
		for (const sub of subs) {
			const r = scanText(sub, depth + 1, scan, vars);
			if (r) return r;
			const printed = producerOutput(sub);
			if (printed !== "") subTexts.push(printed);
		}
	}
	// The words come from a copy where each `$(...)` and backtick span is one `$__S__` word part: the shared parser blanks
	// a substitution out of its word, which would hide `orca orchestration "$(cat sub)"` and `--type "$(echo handoff)"`.
	const masked = maskSubstitutions(command);
	const segments = withGluedHeredocs(masked === command ? parsed : parseBash(masked));
	const ctx: Ctx = { depth, scan, vars, subTexts, idx: 0, stdinAt: [] };
	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i];
		ctx.idx = i;
		const words = expandWords(seg.words, vars);
		const r = judgeWords(seg, words, ctx, true);
		if (r) return r;
		recordAssignments(seg, words, vars);
	}
	// A shell reads its code from stdin: what the segments piped into it print is code (`echo "orca ..." | bash`). Only the
	// run of segments joined to it by `|` counts; an `echo` before a `;` or `&&` is data.
	for (const shellAt of ctx.stdinAt) {
		for (let j = shellAt - 1; j >= 0 && isPipeBefore(masked, segments, j + 1); j--) {
			const seg = segments[j];
			const words = expandWords(seg.words, vars);
			const at = scanCommandWords(words).index;
			const stem = at < words.length ? stemOf(words[at].text) : "";
			// A lone PowerShell string (`'orca ...' | iex`), echo/printf/cat words, or the heredoc / here-string of any member (`tee`, `sed`).
			const text = words.length === 1 && words[0].quoted ? [words[0].text] : segmentText(seg, PRODUCER_STEMS.has(stem) ? words.slice(at + 1) : []);
			const r = scanText(decodeAnsiCEscapes(text.join(" ")), depth + 1, scan, vars);
			if (r) return r;
		}
	}
	return undefined;
}

/** A shell-like command with no code on its line reads it from stdin: the heredoc, here-string or `<(...)` of this segment is that code, and so is what the pipe into it carries. */
function stdinCode(seg: BashSegment, ctx: Ctx, primary: boolean): OrcaDelegation | undefined {
	if (!primary) return undefined;
	ctx.stdinAt.push(ctx.idx);
	for (const text of segmentText(seg, [])) {
		const r = scanText(text, ctx.depth + 1, ctx.scan, ctx.vars);
		if (r) return r;
	}
	// `bash <(echo "...")`, `source <(echo "...")`: the substitution is the script, so its printed text is code.
	if (seg.raw.includes("<(")) {
		for (const sub of seg.substitutions) {
			const r = scanText(producerOutput(sub), ctx.depth + 1, ctx.scan, ctx.vars);
			if (r) return r;
		}
	}
	return undefined;
}

/**
 * Code that is, or contains, a `$(...)` of this command (`eval "$(echo ...)"`, `sh -c "$(printf ...)"`): what those substitutions print is
 * the code. Code with an ANSI-C quote (`$'..'`) inside was already unquoted once by the shared tokenizer, which drops the backslashes of
 * `"...\x2d..."`, so it cannot be read faithfully: it is refused when, decoded, it names Orca, its orchestration group or a delegating
 * subcommand, or when an escape whose backslash may be gone (`x6f`, `u6f`, `157`) could still spell a letter of those names.
 */
function codeFrom(code: string, ctx: Ctx): OrcaDelegation | undefined {
	const quoteAt = code.search(/\$['"]/);
	if (quoteAt !== -1) {
		// Bash ends an ANSI-C quote at a NUL (`or$'\\0'ca` is `orca`), whatever is left of its escape here.
		const whole = code.replace(/\$'\\*(?:0{1,3}|x0{1,2}|u0{1,4}|U0{1,8}|c@)[^']*'/g, "");
		const names = /orca|orchestration|worker|dispatch|handoff/i;
		if ([code, whole].some((c) => names.test(unquoted(decodeAnsiCEscapes(c)))) || /[xu]0*[4-7][0-9a-f]|1[0-7]{2}/i.test(code.slice(quoteAt))) return { kind: "unresolved" };
	}
	const direct = scanText(code, ctx.depth + 1, ctx.scan, ctx.vars);
	if (direct) return direct;
	if (!code.includes("$__S__")) return undefined;
	for (const printed of ctx.subTexts) {
		const r = scanText(printed, ctx.depth + 1, ctx.scan, ctx.vars);
		if (r) return r;
	}
	return undefined;
}

/** Strings a `git` command line runs: `rebase -x/--exec`, `submodule foreach`, `bisect run`, `filter-branch`, `-c alias.x=!...`. Other subcommands (`git grep -x`) run nothing. */
function gitExecStrings(rest: BashWord[]): string[] {
	const texts = rest.map((w) => w.text);
	const out: string[] = [];
	const alias = (t: string): void => {
		const m = /^(?:-c)?alias\.[^=]+=!(.*)$/.exec(t);
		if (m) out.push(m[1]);
	};
	let sub = "";
	let subAt = -1;
	for (let i = 0; i < texts.length; i++) {
		const t = texts[i];
		if (t === "-c" || t === "-C") {
			if (t === "-c" && texts[i + 1] !== undefined) alias(texts[i + 1]);
			i++;
			continue;
		}
		alias(t);
		if (!t.startsWith("-")) {
			sub = t;
			subAt = i;
			break;
		}
	}
	const after = subAt >= 0 ? texts.slice(subAt + 1) : [];
	const plain = (list: string[]): string[] => list.filter((t) => !t.startsWith("-"));
	if (sub === "rebase") {
		for (let i = 0; i < after.length; i++) {
			const t = after[i];
			if ((t === "-x" || t === "--exec") && after[i + 1] !== undefined) out.push(after[i + 1]);
			else if (t.startsWith("--exec=")) out.push(t.slice(7));
			else if (/^-x.+/.test(t)) out.push(t.slice(2));
		}
	} else if (sub === "submodule" && after.includes("foreach")) {
		const run = plain(after.slice(after.indexOf("foreach") + 1));
		out.push(...run, run.join(" "));
	} else if (sub === "bisect" && after[0] === "run") {
		const run = plain(after.slice(1));
		out.push(...run, run.join(" "));
	} else if (sub === "filter-branch") {
		const run = plain(after);
		out.push(...run, run.join(" "));
	}
	return out;
}

/** The words of `tail` from the command-group word at `j` on, with the flags before it (and their values) that belong to the same `orca` call. */
function argsAround(tail: BashWord[], j: number): BashWord[] {
	const before: BashWord[] = [];
	for (let i = 0; i < j; i++) {
		const w = tail[i];
		if (w.text.startsWith("--") || (before.length > 0 && before[before.length - 1].text.startsWith("--") && !before[before.length - 1].text.includes("="))) before.push(w);
	}
	return [...before, ...tail.slice(j)];
}

// awk-family programs run commands only through system(), a `|` to a command or getline; a plain pattern is a search.
const AWK_STEMS: ReadonlySet<string> = new Set(["awk", "gawk", "mawk", "nawk"]);
const AWK_EXEC_RE = /system\s*\(|\|\s*"|\|&|getline/;

function judgeWords(seg: BashSegment, words: BashWord[], ctx: Ctx, primary: boolean): OrcaDelegation | undefined {
	if (words.length === 0) return undefined;
	const { scan } = ctx;
	const { index: at, evalIndex } = scanCommandWords(words);
	if (evalIndex !== -1) {
		const r = codeFrom(words.slice(evalIndex + 1).map((w) => w.text).join(" "), ctx);
		if (r) return r;
	}
	// `env -S "orca ..."` and `env --split-string=...`: the wrapper skipper steps over the string, so read it here. `sudo -s "..."` /
	// `sudo -i "..."` run their words as one shell command line.
	let sudoShell = false;
	for (let i = 0; i <= at && i < words.length; i++) {
		const t = words[i].text;
		const value = t === "-S" || t === "--split-string" ? words[i + 1]?.text : t.startsWith("--split-string=") ? t.slice(15) : /^-S.+/.test(t) ? t.slice(2) : undefined;
		if (value !== undefined) {
			const r = scanText(value, ctx.depth + 1, scan, ctx.vars);
			if (r) return r;
		}
		if (/^(?:sudo|doas)$/.test(stemOf(t))) sudoShell = words.slice(i + 1, at).some((o) => /^-[A-Za-z]*[si][A-Za-z]*$/.test(o.text) || o.text === "--shell" || o.text === "--login");
	}
	if (at >= words.length) return undefined;
	const viaXargs = words.slice(0, at).some((w) => stemOf(w.text) === "xargs");
	const cmd = words[at];
	const rest = words.slice(at + 1);
	const stem = stemOf(cmd.text);
	const cmdDynamic = isDynamic(cmd) || isWild(cmd);
	if (sudoShell) {
		const r = scanText(words.slice(at).map((w) => w.text).join(" "), ctx.depth + 1, scan, ctx.vars);
		if (r) return r;
	}

	if (!cmdDynamic) {
		if (isOrcaWord(cmd.text)) return judgeOrcaArgs(rest, viaXargs);
		// A command line that starts at Orca's command group (`Start-Process orca -ArgumentList 'orchestration --json worker-start'`).
		if (stem === "orchestration") return judgeOrcaArgs(words.slice(at), viaXargs);
		if (SHELL_STEMS.has(stem)) {
			const input = shellInput(rest);
			if (input.code !== undefined) {
				if (viaXargs && primary) ctx.stdinAt.push(ctx.idx);
				return codeFrom(input.code, ctx);
			}
			// `bash <(echo ...) arg`: the process substitution is the script, whatever follows.
			return input.stdin || seg.raw.includes("<(") ? stdinCode(seg, ctx, primary) : undefined;
		}
		if (stem === "source" || cmd.text === ".") {
			const operand = rest[0];
			return operand === undefined || STDIN_OPERAND_RE.test(operand.text) || seg.raw.includes("<(") ? stdinCode(seg, ctx, primary) : undefined;
		}
		if (stem === "trap") return rest[0] === undefined ? undefined : scanText(rest[0].text, ctx.depth + 1, scan, ctx.vars);
		if (stem === "cmd") {
			// `/c`, `/k`, `/r`, also joined to the command (`/corca ...`, `/c"..."`); cmd drops `^` and does not escape with `\`.
			const k = rest.findIndex((w) => /^\/[ckr]/i.test(w.text));
			if (k < 0) return stdinCode(seg, ctx, primary);
			const attached = rest[k].text.slice(2);
			const code = [attached, ...rest.slice(k + 1).map((w) => w.text)].filter((t) => t !== "").join(" ");
			return codeFrom(winText(code).replace(/\^/g, ""), ctx);
		}
		if (PWSH_STEMS.has(stem)) {
			const code = pwshCode(rest);
			if (code === undefined || code.trim() === "-") return stdinCode(seg, ctx, primary);
			return codeFrom(winText(code), ctx);
		}
		if (EVAL_STEMS.has(stem)) {
			return rest.length === 0 ? stdinCode(seg, ctx, primary) : codeFrom(winText(rest.map((w) => w.text).join(" ")), ctx);
		}
		if (STDIN_RUNNER_STEMS.has(stem) && primary) ctx.stdinAt.push(ctx.idx);
		if (stem === "git") {
			for (const text of gitExecStrings(rest)) {
				const r = scanText(text, ctx.depth + 1, scan, ctx.vars);
				if (r) return r;
			}
		}
	}

	// The command is something else (a launcher, a runner, an unknown or dynamic word): look for Orca or a shell among its
	// words, and for Orca's command group after a runner, unless the command only prints or searches its words.
	if (!cmdDynamic && NON_EXEC_STEMS.has(stem)) return undefined;
	let tail = rest;
	if (START_STEMS.has(stem)) {
		// PowerShell `Start-Process orca -ArgumentList 'orchestration','worker-start'`: drop its parameters, split the list.
		tail = rest.filter((w) => !/^-[A-Za-z]/.test(w.text)).flatMap((w) => w.text.split(",").map((text) => ({ ...w, text })));
	}
	const groupToo = cmdDynamic || RUNNER_STEMS.has(stem);
	let probes = 0;
	for (let j = 0; j < tail.length; j++) {
		const w = tail[j];
		if (isDynamic(w)) continue;
		const s = stemOf(w.text);
		const isStart = isOrcaWord(w.text) || SHELL_STEMS.has(s) || s === "cmd" || PWSH_STEMS.has(s);
		const isGroup = groupToo && w.text.toLowerCase() === "orchestration";
		if (!isStart && !isGroup) continue;
		// Each probe reads the rest of the words, so probes are budgeted: a command of many shell-named words stays linear.
		// At most MAX_PROBES per command word: a hook has seconds, and thousands of shell-named words are not a command line.
		if (scan.budget <= 0 || ++probes > MAX_PROBES) return exhausted(seg.raw);
		scan.budget--;
		const r = isStart ? judgeWords(seg, tail.slice(j), ctx, false) : judgeOrcaArgs(argsAround(tail, j), viaXargs);
		if (r) return r;
	}
	// A launcher carries a command line in a word of its own (`ssh host "orca ..."`): read it as one.
	// An unknown command is read the same way when a word of its own holds both `orca` and `orchestration`
	// (`schtasks /tr "orca orchestration worker-start"`, `runuser -c "..."`).
	if (LAUNCHER_STEMS.has(stem) || (!NON_EXEC_STEMS.has(stem) && !SHELL_STEMS.has(stem))) {
		for (const w of rest) {
			if (!/\s/.test(w.text)) continue;
			if (!LAUNCHER_STEMS.has(stem) && !(/orca/i.test(w.text) && /orchestration/i.test(w.text))) continue;
			if (scan.budget <= 0) return exhausted(seg.raw);
			const r = scanText(winText(w.text), ctx.depth + 1, scan, ctx.vars);
			if (r) return r;
		}
	}
	if (LAUNCHER_STEMS.has(stem) || (isCodeRunnerInvocation(words.slice(at)) && !(AWK_STEMS.has(stem) && !rest.some((w) => AWK_EXEC_RE.test(w.text))))) {
		for (const w of rest) {
			const r = textDelegation(w.text);
			if (r) return r;
		}
	}
	return undefined;
}

/**
 * The delegation a command line starts or hands off, or undefined when it has none (or only reads data that
 * looks like one). `unresolved` means a part that decides the answer cannot be read and may be a delegation.
 */
export function findOrcaDelegation(command: string): OrcaDelegation | undefined {
	if (typeof command !== "string") return undefined;
	// A NUL is not part of any word the shell reads (it drops it or stops there); `worker-sta<NUL>rt` is read both ways.
	const text = command.replaceAll("\0", "");
	if (text === "") return undefined;
	try {
		return scanText(text, 0, { budget: MAX_SCANS }, new Map());
	} catch {
		// An error must not open the guard: a text that names Orca's orchestration group is refused as unreadable.
		return exhausted(text);
	}
}
