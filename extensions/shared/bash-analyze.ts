/**
 * Shared bash command analysis — bash 해석 (GLOSSARY.md) 위의 의미 층:
 * wrapper peeling, code-runner detection and extraction of the code a
 * command makes a shell re-parse. Extracted verbatim from
 * extensions/xiegent-guard/reads/bash-guard.ts (pure move, no behaviour
 * change) so other guards can reuse the most complete bash semantics.
 *
 * Public interface:
 * - `scanCommandWords` / `commandIndex`: index of the effective command
 *   word after skipping keywords and wrappers (sudo/env/timeout/...).
 * - `expandEnvSplitWords`: words with every `env -S` in the wrapper
 *   chain expanded in place.
 * - `isCodeRunnerInvocation`: true when an invocation re-interprets one
 *   of its words as code (shells, `node -e`, `env -S`, awk, ...).
 * - `reinterpCodes`: the code strings a segment makes a shell re-parse
 *   (eval, `sh -c`, heredoc/pipe into a shell, find -exec, ...).
 * - `isPipeBefore`: true when segment `idx` is fed by a `|` / `|&` pipe
 *   from the previous segment.
 * - Supporting exports used by the guards: `baseName`, `SHELLS`,
 *   `COMMAND_*` / `WRAPPER_*` tables,
 *   `shellInvocation`, `findExecCodes`, `findEnvSplit`, `producerCodes`,
 *   `decodeAnsiCEscapes`, `decodeAnsiCQuoting`.
 *
 * No pi imports: node tests import this file directly.
 */

import { decodeAnsiCEscapes, findHeredocRanges, parseBash, skipData, withoutHeredocTexts } from "./bash-parse.ts";

export { decodeAnsiCEscapes };
import type { BashSegment, BashWord } from "./bash-parse.ts";


/** Shells whose -c / stdin input is re-parsed as shell commands. */
export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/** Shell long options taking the next word as their argument. */
const SHELL_LONG_ARG_OPTIONS = new Set(["--rcfile", "--init-file", "--emulate"]);

/** Leading keywords that precede the real command word in a segment. */
export const COMMAND_KEYWORDS = new Set(["!", "{", "}", "if", "elif", "while", "until", "then", "else", "do", "coproc"]);

/** Wrappers preceding the real command; the value lists short options taking a separate argument. */
export const COMMAND_WRAPPERS: Record<string, string> = {
	command: "",
	builtin: "",
	exec: "a",
	eval: "",
	env: "uCS",
	sudo: "ughpCc",
	doas: "u",
	nice: "n",
	nohup: "",
	setsid: "",
	chroot: "",
	stdbuf: "ioe",
	timeout: "ks",
	xargs: "IJLnPsEad",
	time: "of",
};

/** Long wrapper options that take the next word as their argument. */
export const WRAPPER_LONG_ARG_OPTIONS = new Set([
	"--user",
	"--group",
	"--host",
	"--prompt",
	"--chdir",
	"--unset",
	"--split-string",
	"--signal",
	"--kill-after",
	"--adjustment",
	"--input",
	"--output",
	"--error",
	"--replace",
	"--max-lines",
	"--max-args",
	"--max-procs",
	"--max-chars",
	"--eof",
	"--arg-file",
	"--delimiter",
	"--format",
	"--userspec",
	"--groups",
]);

/**
 * The single code-runner set (I3's fail-closed list): invocations that
 * re-interpret one of their words as a fresh command line. A bare base
 * name (`node`) is not enough: some names only take code under an
 * inline-code option (`-e`, `-c`, `-r`, ...), while shells, the
 * command-string runners and awk always take a program (`eval` and
 * `sudo -s`/`-i` are judged by their chain scanners at the call site).
 */
const CODE_RUNNER_BASES = new Set([...SHELLS, "fish", "script", "su", "flock", "watch", "parallel", "awk", "gawk", "mawk", "nawk"]);

/** True when the invocation sees (part of) one of its words as code. */
export function isCodeRunnerInvocation(cmdWords: BashWord[]): boolean {
	if (cmdWords.length === 0) return false;
	const base = baseName(cmdWords[0].text);
	if (CODE_RUNNER_BASES.has(base)) return true;
	const args = cmdWords.slice(1).map((w) => w.text);
	const hasShortCluster = (letters: string): boolean =>
		args.some((t) => /^-[A-Za-z]+$/.test(t) && [...t.slice(1)].some((c) => letters.includes(c)));
	if (base === "node" || base === "deno" || base === "bun") {
		return args.some((t) => t === "--eval" || t.startsWith("--eval=")) || hasShortCluster("ep");
	}
	if (base === "python" || base === "python3") return hasShortCluster("c");
	if (base === "perl") return hasShortCluster("eE");
	if (base === "ruby" || base === "osascript") return hasShortCluster("e");
	if (base === "php") return hasShortCluster("r");
	if (base === "env") {
		return args.some((t) => t === "--split-string" || t.startsWith("--split-string=") || /^-[A-Za-z]*S/.test(t));
	}
	return false;
}

/** Windows executable suffixes that name the same command as the bare word (`git.exe`, `GIT.EXE`, `npm.cmd`, `x.bat`, `git.com`). */
const WINDOWS_EXEC_SUFFIX = /\.(?:exe|cmd|bat|com)$/i;

/** A word spelled as a Windows path (`C:\dir\x.exe`, `C:/dir/x.exe`, `\\host\share\x.exe`, `.\x.exe`): backslash separates directories there. A POSIX word keeps `\` as an ordinary filename character. */
const WINDOWS_PATH_WORD = /^(?:[A-Za-z]:[\\/]|\\\\|\.{1,2}\\)/;

/**
 * Command name of a command word, for comparing against names like `git`, `sed` or `sudo`. Directories are
 * dropped (`/` always; `\` too when the word is spelled as a Windows path), then a trailing `.exe`/`.cmd`/`.bat`
 * is removed case-insensitively and the name lowercased, so on Windows `git.exe`, `GIT.EXE` and
 * `"C:/Program Files/Git/cmd/git.exe"` all compare as `git`. The suffix is the only trigger for the folding:
 * a word without one is returned untouched (a POSIX `Git` or `Cat` keeps its case, nothing is lowercased by
 * platform), so normal POSIX commands compare exactly as before. Every caller compares command names to
 * decide what to scan or block, so a wider match here only makes the guards look at more commands.
 */
export function baseName(word: string): string {
	const w = word.length >= 2 && word.charCodeAt(0) === 46 && word.charCodeAt(1) === 47 ? word.slice(2) : word;
	let sep = w.lastIndexOf("/");
	if (w.indexOf("\\") !== -1 && WINDOWS_PATH_WORD.test(w)) {
		const bslash = w.lastIndexOf("\\");
		if (bslash > sep) sep = bslash;
	}
	const base = sep >= 0 ? w.slice(sep + 1) : w;
	if (base.length <= 4 || base.charCodeAt(base.length - 4) !== 46) return base;
	const bare = base.replace(WINDOWS_EXEC_SUFFIX, "");
	return bare === base ? base : bare.toLowerCase();
}

/**
 * Index of the effective command word: skips leading shell keywords and
 * wrapper commands (sudo/env/timeout/... with their options, assignments
 * and, for timeout, its duration) so `sudo sed -i ...` is judged as sed
 * instead of looking at the first word only.
 */
export function scanCommandWords(words: BashWord[]): { index: number; evalIndex: number } {
	let i = 0;
	let evalIndex = -1;
	while (i < words.length) {
		const w0 = words[i];
		if (COMMAND_KEYWORDS.has(w0.text)) {
			i++;
			continue;
		}
		// An assignment word in command position names no command. parseBash
		// already splits a segment's leading assignments off, but word lists
		// rebuilt by expansions (or assignments a parser kept in `words`)
		// can still land here; a segment of only keywords and assignments
		// then correctly reports index == words.length.
		if (!w0.quoted && w0.text.includes("=") && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w0.text)) {
			i++;
			continue;
		}
		const base = baseName(w0.text);
		const argOpts = COMMAND_WRAPPERS[base];
		if (argOpts === undefined) break;
		if (base === "eval" && evalIndex === -1) evalIndex = i;
		i++;
		let sawDuration = false;
		while (i < words.length) {
			const w = words[i];
			if (!w.quoted && w.text.includes("=") && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.text)) {
				i++;
				continue;
			}
			if (w.text === "--") {
				i++;
				break;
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
				// chroot's first operand is NEWROOT; the command follows it.
				sawDuration = true;
				i++;
				continue;
			}
			break;
		}
	}
	return { index: i, evalIndex };
}

export function commandIndex(words: BashWord[]): number {
	return scanCommandWords(words).index;
}

/**
 * GNU env `-S` / `--split-string` value split into argv (coreutils):
 * unquoted spaces and tabs separate words, single and double quotes
 * group, the table escapes (`\n`, `\t`, `\#`, `\$`, `\'`/`\"`/`\\`
 * and friends) expand, `\_` is a separator outside quotes (a space
 * inside double quotes), `\c` ends the string, a new word starting
 * with `#` comments out the rest, and `${VAR}` is kept literal (the
 * value is unknowable here). Inside single quotes only `\'` and `\\`
 * are escapes.
 */
function splitEnvString(value: string): string[] {
	const escapes: Record<string, string> = {
		f: String.fromCharCode(12),
		n: String.fromCharCode(10),
		r: String.fromCharCode(13),
		t: String.fromCharCode(9),
		v: String.fromCharCode(11),
		"#": "#",
		$: "$",
		"'": "'",
		'"': '"',
		"\\": "\\",
	};
	const tokens: string[] = [];
	let cur = "";
	let has = false;
	let quote: string | null = null;
	const flush = (): void => {
		if (has) tokens.push(cur);
		cur = "";
		has = false;
	};
	for (let i = 0; i < value.length; ) {
		const c = value[i];
		const next = value[i + 1];
		if (quote === "'") {
			if (c === "\\" && (next === "'" || next === "\\")) {
				cur += next;
				i += 2;
				continue;
			}
			if (c === "'") {
				quote = null;
				i++;
				continue;
			}
			cur += c;
			i++;
			continue;
		}
		if (quote === '"') {
			if (c === '"') {
				quote = null;
				i++;
				continue;
			}
			if (c === "\\") {
				if (next === undefined) {
					cur += c;
					break;
				}
				if (next === "c") {
					flush();
					return tokens;
				}
				cur += next === "_" ? " " : (escapes[next] ?? next);
				i += 2;
				continue;
			}
			if (c === "$" && next === "{") {
				const end = value.indexOf("}", i + 2);
				if (end >= 0) {
					cur += value.slice(i, end + 1);
					i = end + 1;
					continue;
				}
			}
			cur += c;
			i++;
			continue;
		}
		if (c === " " || c === "\t") {
			flush();
			i++;
			continue;
		}
		if (c === "#" && !has) return tokens;
		if (c === "'" || c === '"') {
			quote = c;
			has = true;
			i++;
			continue;
		}
		if (c === "\\") {
			if (next === undefined) {
				cur += c;
				has = true;
				break;
			}
			if (next === "c") {
				flush();
				return tokens;
			}
			if (next === "_") {
				flush();
				i += 2;
				continue;
			}
			cur += escapes[next] ?? next;
			has = true;
			i += 2;
			continue;
		}
		if (c === "$" && next === "{") {
			const end = value.indexOf("}", i + 2);
			if (end >= 0) {
				cur += value.slice(i, end + 1);
				has = true;
				i = end + 1;
				continue;
			}
		}
		cur += c;
		has = true;
		i++;
	}
	flush();
	return tokens;
}

/** The `-S` value of the env invocation at `envPos`, with the index of the first word after it. */
export function findEnvSplit(words: BashWord[], envPos: number): { value: string; restIndex: number } | undefined {
	let i = envPos + 1;
	while (i < words.length) {
		const w = words[i];
		const t = w.text;
		if (t === "--") return undefined;
		if (!w.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
			i++;
			continue;
		}
		if (t === "--split-string") {
			return i + 1 < words.length ? { value: words[i + 1].text, restIndex: i + 2 } : undefined;
		}
		if (t.startsWith("--split-string=")) return { value: t.slice("--split-string=".length), restIndex: i + 1 };
		if (t.startsWith("--")) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t : t.slice(0, eq);
			i += eq === -1 && (name === "--unset" || name === "--chdir") ? 2 : 1;
			continue;
		}
		if (t.startsWith("-") && t !== "-") {
			let consumedNext = false;
			for (let j = 1; j < t.length; j++) {
				const flag = t[j];
				if (flag === "S") {
					const rest = t.slice(j + 1);
					if (rest !== "") return { value: rest, restIndex: i + 1 };
					return i + 1 < words.length ? { value: words[i + 1].text, restIndex: i + 2 } : undefined;
				}
				if (flag === "u" || flag === "C") {
					consumedNext = t.slice(j + 1) === "";
					break;
				}
			}
			i += consumedNext ? 2 : 1;
			continue;
		}
		if (t === "-") {
			i++;
			continue;
		}
		return undefined;
	}
	return undefined;
}

/**
 * Words with every env `-S` in the wrapper chain expanded in place:
 * `env -S 'sh -c "..."'` becomes the words of `env sh -c ...`, so the
 * normal wrapper scan and shell detection judge the command env will
 * actually run. Words after the `-S` argument stay appended after the
 * split tokens, as env appends them. Bounded; a split token that
 * itself opens another `env -S` is expanded on the next pass.
 */
export function expandEnvSplitWords(input: BashWord[]): BashWord[] {
	if (input.length === 0) return input;
	let words = input;
	for (let pass = 0; pass < 8; pass++) {
		const limit = scanCommandWords(words).index;
		if (limit === 0) break;
		let expanded = false;
		for (let envPos = 0; envPos < limit; envPos++) {
			if (baseName(words[envPos].text) !== "env") continue;
			const split = findEnvSplit(words, envPos);
			if (split === undefined) continue;
			const tokenWords = splitEnvString(split.value).map((text) => ({
				text,
				quoted: text === "" || /[\s'"`$\\;|&<>()]/.test(text),
			}));
			words = [...words.slice(0, envPos + 1), ...tokenWords, ...words.slice(split.restIndex)];
			expanded = true;
			break;
		}
		if (!expanded) break;
	}
	return words;
}

/** How a shell invocation obtains the commands it runs. */
export interface ShellInvocation {
	code?: string;
	stdin: boolean;
	script?: string;
}

/**
 * Shell option scan: a short-option cluster containing `c` takes the next
 * word as the command string (`-c`, `-lc`, `-ec`, ...), `-o` consumes the
 * rest of its cluster or the next word, a cluster containing `s` reads
 * commands from stdin, and the first non-option word is a script file.
 */
export function shellInvocation(cmdWords: BashWord[]): ShellInvocation {
	let stdinFlag = false;
	for (let i = 1; i < cmdWords.length; ) {
		const t = cmdWords[i].text;
		if (t === "--") {
			if (stdinFlag) return { stdin: true };
			const next = cmdWords[i + 1]?.text;
			return { stdin: next === undefined || next === "-", script: next === "-" ? undefined : next };
		}
		if (t.startsWith("--") && t.length > 2) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t : t.slice(0, eq);
			i += eq === -1 && SHELL_LONG_ARG_OPTIONS.has(name) ? 2 : 1;
			continue;
		}
		if (/^[-+][A-Za-z]+$/.test(t)) {
			const cluster = t.slice(1);
			let skipNext = false;
			for (let j = 0; j < cluster.length; j++) {
				const flag = cluster[j];
				if (flag === "c") return { code: cmdWords[i + 1]?.text ?? "", stdin: false };
				if (flag === "s") stdinFlag = true;
				if (flag === "o") {
					skipNext = j === cluster.length - 1;
					break;
				}
			}
			i += skipNext ? 2 : 1;
			continue;
		}
		if (t === "-") return { stdin: true };
		return { stdin: stdinFlag, script: stdinFlag ? undefined : t };
	}
	return { stdin: true };
}

/** printf format escapes (`\n` and friends) decoded the way printf emits them. */
function decodePrintfEscapes(text: string): string {
	const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"' };
	return text.replace(/\\(.)/g, (match: string, c: string) => escapes[c] ?? match);
}

/** printf output approximation: format escapes decoded, `%` directives filled from the arguments. */
function renderPrintf(format: string, args: string[]): string {
	let next = 0;
	return decodePrintfEscapes(format).replace(/%(%|[-+ #0-9.]*[A-Za-z])/g, (_match: string, spec: string) =>
		spec === "%" ? "%" : (args[next++] ?? ""),
	);
}

/** One argv word as shell text: plain when safe, single-quoted otherwise. */
function shellQuoteWord(text: string): string {
	if (text === "") return "''";
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
	return "'" + text.replace(/'/g, "'\\''") + "'";
}

/** An argv (words or bare strings) rendered as one command line to re-check. */
function argvToCode(argv: Array<BashWord | string>): string {
	return argv.map((w) => shellQuoteWord(typeof w === "string" ? w : w.text)).join(" ");
}

/** find primaries that run a command argv up to a `;` / `{} +` terminator. */
const FIND_EXEC_PRIMARIES = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** Command lines of every `-exec`/`-execdir`/`-ok`/`-okdir` primary of a find invocation. */
export function findExecCodes(cmdWords: BashWord[]): string[] {
	const codes: string[] = [];
	for (let i = 1; i < cmdWords.length; i++) {
		if (!FIND_EXEC_PRIMARIES.has(cmdWords[i].text)) continue;
		const argv: BashWord[] = [];
		let j = i + 1;
		for (; j < cmdWords.length; j++) {
			const t = cmdWords[j].text;
			if (t === ";") break;
			if (t === "+" && argv.length > 0 && argv[argv.length - 1].text === "{}") break;
			argv.push(cmdWords[j]);
		}
		if (argv.length > 0) codes.push(argvToCode(argv));
		i = j;
	}
	return codes;
}

/**
 * The command string in the `-c` / `--command` slot of a command-string
 * runner (script, su, flock), when it is written in the command: a
 * separated argument, `--command=STR`, or the rest of the cluster
 * after `c` (`-qcSTR`, `-cSTR`). Other options taking an argument skip
 * theirs so an argument value is never read as `-c`.
 */
function dashCCode(cmdWords: BashWord[], argShorts: string, codeLongs: string[], argLongs: string[]): string | undefined {
	let positionals = 0;
	for (let i = 1; i < cmdWords.length; i++) {
		const t = cmdWords[i].text;
		if (t === "--") return undefined;
		if (codeLongs.includes(t)) return cmdWords[i + 1]?.text;
		for (const name of codeLongs) {
			if (t.startsWith(`${name}=`)) return t.slice(name.length + 1);
		}
		if (t.startsWith("--")) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t : t.slice(0, eq);
			if (eq === -1 && argLongs.includes(name)) i++;
			continue;
		}
		if (t.length > 1 && t.startsWith("-") && /[A-Za-z]/.test(t[1])) {
			let skipNext = false;
			for (let j = 1; j < t.length && /[A-Za-z]/.test(t[j]); j++) {
				const flag = t[j];
				if (flag === "c") {
					const rest = t.slice(j + 1);
					return rest !== "" ? rest : cmdWords[i + 1]?.text;
				}
				if (argShorts.includes(flag)) {
					skipNext = t.slice(j + 1) === "";
					break;
				}
			}
			if (skipNext) i++;
			continue;
		}
		if (t !== "-") {
			// One positional (su's user, flock's file, script's typescript)
			// may precede the runner's own `-c`. A second one starts an argv
			// command, whose own `-c` belongs to that command, not the runner.
			positionals++;
			if (positionals > 1) return undefined;
		}
	}
	return undefined;
}

/**
 * watch's command: without `-x`/`--exec` the words joined by spaces go
 * to `sh -c`; with it they are an argv. `-n` takes its interval.
 */
function watchCodes(cmdWords: BashWord[]): string[] {
	let exec = false;
	let i = 1;
	while (i < cmdWords.length) {
		const t = cmdWords[i].text;
		if (t === "--") {
			i++;
			break;
		}
		if (t === "--exec") {
			exec = true;
			i++;
			continue;
		}
		if (t.startsWith("--")) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t : t.slice(0, eq);
			i += eq === -1 && name === "--interval" ? 2 : 1;
			continue;
		}
		if (t.length > 1 && t.startsWith("-") && /[A-Za-z]/.test(t[1])) {
			let skipNext = false;
			for (let j = 1; j < t.length && /[A-Za-z]/.test(t[j]); j++) {
				const flag = t[j];
				if (flag === "x") exec = true;
				else if (flag === "n") {
					skipNext = t.slice(j + 1) === "";
					break;
				}
			}
			i += skipNext ? 2 : 1;
			continue;
		}
		break;
	}
	const command = cmdWords.slice(i);
	if (command.length === 0) return [];
	const code = exec ? argvToCode(command) : command.map((w) => w.text).join(" ");
	return code.trim() === "" ? [] : [code];
}

/**
 * The action stored by `trap ACTION SIGNAL...`: options are skipped,
 * and a first operand that is not a signal designator (a number, an
 * uppercase name, or the `-` reset) is the deferred code the shell
 * runs when the signal arrives. Queries (`trap -p`) and resets
 * carry no code.
 */
function trapCodes(cmdWords: BashWord[]): string[] {
	let i = 1;
	for (; i < cmdWords.length; i++) {
		const t = cmdWords[i].text;
		if (t === "--") {
			i++;
			break;
		}
		if (t.startsWith("-") && t !== "-") continue;
		break;
	}
	const action = cmdWords[i];
	if (action === undefined) return [];
	const t = action.text;
	if (t === "" || t === "-") return [];
	if (/^[0-9]+$/.test(t) || /^(?:SIG)?[A-Z][A-Z0-9_]*$/.test(t)) return [];
	return [t];
}

/** GNU parallel options taking the next word as their argument (common ones). */
const PARALLEL_ARG_OPTIONS = new Set([
	"-j",
	"--jobs",
	"-n",
	"--max-args",
	"-N",
	"-P",
	"--max-procs",
	"-s",
	"--max-chars",
	"-a",
	"--arg-file",
	"--delay",
	"--timeout",
	"--results",
	"--joblog",
	"--tagstring",
	"--workdir",
	"--tmpdir",
	"--retries",
	"--load",
	"--memfree",
	"--sshlogin",
	"-S",
]);

/**
 * GNU parallel's command template (the words before the first `:::`
 * input marker) as code. With no template, the `:::` inputs themselves
 * are the command lines parallel runs.
 */
function parallelCodes(cmdWords: BashWord[]): string[] {
	let i = 1;
	while (i < cmdWords.length) {
		const t = cmdWords[i].text;
		if (t === "--") {
			i++;
			break;
		}
		if (t.startsWith("-") && t !== "-") {
			i += PARALLEL_ARG_OPTIONS.has(t) ? 2 : 1;
			continue;
		}
		break;
	}
	if (i >= cmdWords.length) return [];
	if (cmdWords[i].text.startsWith(":::")) {
		return cmdWords
			.slice(i + 1)
			.map((w) => w.text)
			.filter((t) => !t.startsWith(":::") && t.trim() !== "");
	}
	const template: BashWord[] = [];
	for (; i < cmdWords.length; i++) {
		if (cmdWords[i].text.startsWith(":::")) break;
		template.push(cmdWords[i]);
	}
	if (template.length === 0) return [];
	const code = template.map((w) => w.text).join(" ");
	return code.trim() === "" ? [] : [code];
}

/**
 * `sudo -s` / `sudo -i` (also `--shell` / `--login`) with a command:
 * sudo passes the remaining words to a shell's `-c`, so they are a
 * command string. Plain `sudo CMD...` stays an argv for the wrapper scan.
 */
function sudoShellCodes(words: BashWord[], limit: number): string[] {
	let sudoPos = -1;
	for (let i = 0; i < limit; i++) {
		if (baseName(words[i].text) === "sudo") {
			sudoPos = i;
			break;
		}
	}
	if (sudoPos === -1) return [];
	let shellMode = false;
	let i = sudoPos + 1;
	while (i < words.length) {
		const w = words[i];
		const t = w.text;
		if (t === "--") {
			i++;
			break;
		}
		if (!w.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
			i++;
			continue;
		}
		if (t.startsWith("--")) {
			const eq = t.indexOf("=");
			const name = eq === -1 ? t : t.slice(0, eq);
			if (name === "--shell" || name === "--login") shellMode = true;
			i += eq === -1 && WRAPPER_LONG_ARG_OPTIONS.has(name) ? 2 : 1;
			continue;
		}
		if (t.length > 1 && t.startsWith("-") && /[A-Za-z]/.test(t[1])) {
			let skipNext = false;
			for (let j = 1; j < t.length && /[A-Za-z]/.test(t[j]); j++) {
				const flag = t[j];
				if (flag === "s" || flag === "i") shellMode = true;
				else if ("ughpCcDRTU".includes(flag)) {
					skipNext = t.slice(j + 1) === "";
					break;
				}
			}
			i += skipNext ? 2 : 1;
			continue;
		}
		break;
	}
	if (!shellMode || i >= words.length) return [];
	const code = words.slice(i).map((w) => w.text).join(" ");
	return code.trim() === "" ? [] : [code];
}

/**
 * Literal code a pipeline producer sends into a shell: echo/printf output
 * and `cat` heredoc / here-string input. Other producers' output is not
 * literal text in the command, so they yield nothing.
 */
export function producerCodes(prevSeg: BashSegment, shellSeg: BashSegment, command: string): string[] {
	const words = expandEnvSplitWords(prevSeg.words.filter((w) => w.text.trim() !== ""));
	if (words.length === 0) return [];
	const cmdWords = words.slice(commandIndex(words));
	if (cmdWords.length === 0) return [];
	const base = baseName(cmdWords[0].text);
	if (base === "echo") {
		let start = 1;
		let decodeEscapes = false;
		while (start < cmdWords.length && !cmdWords[start].quoted && /^-[neE]+$/.test(cmdWords[start].text)) {
			if (cmdWords[start].text.includes("e")) decodeEscapes = true;
			start++;
		}
		const code = cmdWords.slice(start).map((w) => w.text).join(" ");
		if (code.trim() === "") return [];
		return decodeEscapes ? [...new Set([code, decodeAnsiCEscapes(code)])] : [code];
	}
	if (base === "printf") {
		const start = cmdWords[1]?.text === "--" ? 2 : 1;
		const args = cmdWords.slice(start).map((w) => w.text);
		if (args.length === 0) return [];
		const codes = new Set<string>();
		for (const arg of args) {
			codes.add(arg);
			codes.add(decodePrintfEscapes(arg));
			codes.add(decodeAnsiCEscapes(arg));
		}
		codes.add(args.join(" "));
		codes.add(renderPrintf(args[0], args.slice(1)));
		return [...codes].filter((c) => c.trim() !== "");
	}
	if (base === "cat") {
		const codes = prevSeg.heredocs.map((h) => h.body).filter((c) => c.trim() !== "");
		for (const r of prevSeg.redirects) {
			if (r.op.endsWith("<<<") && r.target.trim() !== "") codes.push(r.target);
		}
		if (codes.length === 0 && prevSeg.raw.includes("<<")) {
			// parseBash attaches a piped heredoc body to the last segment of
			// the opener line; for `cat <<EOF | bash` that is the shell itself.
			const nl = shellSeg.raw.indexOf("\n");
			if (nl >= 0 && shellSeg.raw.slice(nl + 1).trim() !== "") codes.push(shellSeg.raw.slice(nl + 1));
		}
		if (codes.length === 0 && prevSeg.raw.includes("<<")) {
			for (const range of findHeredocRanges(command).bodies) {
				const body = command.slice(range.start, range.end);
				if (body.trim() !== "") codes.push(body);
			}
		}
		return codes;
	}
	return [];
}

/** Where each segment of one parse starts in its command, and the whole-command pipe-to-shell answer, computed once per (segments, command). */
interface PipeOffsets {
	command: string;
	count: number;
	offsets: number[];
	/** How much of the command each segment covers from its offset (its raw text, or only its first line, see isPipeBefore). */
	lengths: number[];
	shellFallback: boolean | undefined;
}
const PIPE_OFFSET_CACHE = new WeakMap<readonly BashSegment[], PipeOffsets>();

/**
 * True when segment `idx` is fed by a `|` / `|&` pipe from the previous segment.
 * The callers ask for every segment of one parse in turn; the segment offsets are
 * computed once per parse and kept (a fresh scan per call made a command of many
 * segments quadratic in its length).
 */
export function isPipeBefore(command: string, segments: readonly BashSegment[], idx: number): boolean {
	if (idx <= 0) return false;
	const between = separatorBefore(command, segments, idx);
	if (between !== undefined) return between === "|" || between === "|&";
	const entry = pipeOffsets(command, segments);
	entry.shellFallback ??= /\|[^;|&\n]*\b(?:sh|bash|zsh|dash|ksh)\b/.test(command);
	return entry.shellFallback;
}

/**
 * The operator between segment `idx - 1` and segment `idx` (`;` for a line break), undefined when the text of one of them is not found
 * in the command in order.
 */
export function separatorBefore(command: string, segments: readonly BashSegment[], idx: number): string | undefined {
	const entry = pipeOffsets(command, segments);
	const prevAt = entry.offsets[idx - 1];
	const at = entry.offsets[idx];
	if (!(prevAt >= 0 && at >= 0)) return undefined;
	const between = command.slice(prevAt + entry.lengths[idx - 1], at);
	return between.trim() || (between.includes("\n") ? ";" : "");
}

/** How many brackets of a text close one that was opened before it, and how many it leaves open (`for ((i=0`, `x=(`). */
function openBrackets(text: string): { closed: number; left: number } {
	let closed = 0;
	let left = 0;
	let escaped = -1;
	for (let i = 0; i < text.length; i++) {
		const behind = skipData(text, i);
		if (behind > i) {
			i = behind - 1;
			escaped = i;
		} else if (text[i] === "#" && (i === 0 || (/\s/.test(text[i - 1]) && escaped !== i - 1))) i = (text.indexOf("\n", i) + 1 || text.length + 1) - 1;
		else if (text[i] === "(") left++;
		else if (text[i] === ")") {
			if (left > 0) left--;
			else closed++;
		}
	}
	return { closed, left };
}

/** What may stand in front of a command: a bracket or keyword that opens a compound command or goes on in one, or the head of a function. */
const COMMAND_HEAD_RE = /^(?:(\()(?!\()|(\{|if|while|until|then|else|elif|do|time\s+-p|time|coproc|!)(?=[\s(]|$)|(for|select)\s|(?:function\s+)?[\w.:+-]+\s*\(\s*\)|function\s+[\w.:+-]+)\s*/;
const COMPOUND_ENDS: Record<string, string> = { "}": "{", fi: "if", done: "do", esac: "case" };

interface ShellFolder {
	cur: string;
	prev: string | undefined;
}

/**
 * The folder a shell is in while the segments of one command line are read in order. A `cd` in a subshell, in a part of a pipeline or in a
 * list run in the background moves only that part: what comes after it is where the shell was before.
 */
export class ShellFolders {
	cur: string;
	/** OLDPWD: the folder before the last `cd`. */
	prev: string | undefined;
	#command: string;
	#segments: readonly BashSegment[];
	/** The folder where the list (`a && b`) that is read began. */
	#list: ShellFolder;
	/** `data`: a bracket that is no subshell, as in `for ((i=0`. */
	#open: Array<ShellFolder & { kind: string; piped: boolean; list: ShellFolder; data?: boolean; branch?: number; taken?: ShellFolder }> = [];
	/** How many branches of a `case` were read. */
	#branches = 0;
	#taken: number | undefined;

	/** `taken`: the branch of a `case` (counted over the line) whose `cd` holds behind `esac`; -1 for none. Without it the last one of each. */
	constructor(command: string, segments: readonly BashSegment[], cur: string, taken?: number) {
		this.#taken = taken;
		this.#command = command;
		this.#segments = segments;
		this.cur = cur;
		this.#list = { cur, prev: undefined };
	}

	#separator(idx: number): string {
		return idx <= 0 || idx >= this.#segments.length ? "" : (separatorBefore(this.#command, this.#segments, idx) ?? "");
	}

	/** Before segment `idx` is read. */
	enter(idx: number): void {
		const before = this.#separator(idx);
		// Only one branch of a `case` runs: the next one starts where the `case` did. (`;&` goes on from the branch before.)
		const around = this.#open.at(-1);
		if (around?.kind === "case" && /^;[;&]/.test(before) && !/^esac(?![\w-])/.test(this.#segments[idx].raw)) this.#nextBranch(around, before);
		if (!/^(?:&&|\|\|?|\|&)$/.test(before)) this.#list = { cur: this.cur, prev: this.prev };
		let piped = before === "|" || before === "|&";
		const segment = this.#segments[idx];
		let text = segment.raw.includes("<<") ? withoutHeredocTexts(segment.raw) : segment.raw;
		const open = (kind: string): void => {
			this.#open.push({ kind, piped, cur: this.cur, prev: this.prev, list: this.#list, ...(kind === "case" ? { branch: this.#branches++ } : {}) });
			this.#list = { cur: this.cur, prev: this.prev };
			piped = false;
		};
		// The pattern of a branch is a segment of its own (parseBash): its bracket opens and closes nothing.
		const inCase = this.#open.at(-1)?.kind === "case";
		if (inCase && text.endsWith(")") && !/^esac(?![\w-])/.test(text) && (/^;[;&]/.test(before) || /(?:^|[\s({!])case\s[\s\S]*\sin$/.test(this.#segments[idx - 1].raw))) text = "";
		for (;;) {
			if (/^case\s/.test(text)) {
				open("case");
				text = "";
			}
			// `((a; b) | c)`: two subshells; arithmetic closes both brackets in one segment.
			if (text.startsWith("((") && !text.includes("))")) {
				open("(");
				text = text.slice(1);
			}
			const m = COMMAND_HEAD_RE.exec(text);
			if (m === null) break;
			const word = m[1] ?? m[2] ?? m[3];
			if (word === "(" || word === "{" || word === "if") open(word);
			else if (word === "while" || word === "until" || word === "for" || word === "select") open("do");
			text = text.slice(m[0].length);
			if (word === "for" || word === "select") break;
		}
		this.#rest = text;
		this.#piped = piped;
	}

	#rest = "";
	#piped = false;

	/** After a `cd` in segment `idx`; `""` is a folder that is not known. */
	move(idx: number, to: string): void {
		const after = /[)}]\s*$/.test(this.#rest) ? "" : this.#separator(idx + 1);
		if (this.#piped || after === "|" || after === "|&") return;
		this.prev = this.cur;
		this.cur = to;
	}

	/** After segment `idx` was read. */
	leave(idx: number): void {
		const after = this.#separator(idx + 1);
		const end = COMPOUND_ENDS[/^(?:\}|fi|done|esac)(?=[\s)<>\d]|$)/.exec(this.#rest)?.[0] ?? ""];
		if (end !== undefined) this.#close(end, after);
		const { closed, left } = openBrackets(this.#rest);
		for (let n = closed; n > 0; n--) this.#close("(", after);
		for (let n = left; n > 0; n--) this.#open.push({ kind: "(", data: true, piped: false, cur: this.cur, prev: this.prev, list: this.#list });
		if (after === "&") ({ cur: this.cur, prev: this.prev } = this.#list);
	}

	/** One branch of `around` ends and the next begins. */
	#nextBranch(around: ShellFolder & { branch?: number; taken?: ShellFolder }, separator: string): void {
		const ran = around.branch === this.#taken;
		if (ran) around.taken = { cur: this.cur, prev: this.prev };
		around.branch = this.#branches++;
		const goesOn = separator !== ";;" && (ran || this.#taken === undefined);
		if (!goesOn) ({ cur: this.cur, prev: this.prev } = around);
		else if (ran) this.#taken = around.branch;
	}

	#close(kind: string, after: string): void {
		let at = this.#open.length - 1;
		// A bracket inside a `case` that opened none is that of a pattern.
		while (at >= 0 && this.#open[at].kind !== kind) at = kind === "(" && this.#open[at].kind === "case" ? -1 : at - 1;
		if (at < 0) return;
		const from = this.#open[at];
		this.#open.length = at;
		const piped = from.piped || after === "|" || after === "|&";
		if (kind === "case" && this.#taken !== undefined && !piped) {
			const held = from.branch === this.#taken ? { cur: this.cur, prev: this.prev } : from.taken;
			({ cur: this.cur, prev: this.prev } = held ?? from);
			// (The branch around this `case` ran as well then.)
			let outer = this.#open.length - 1;
			while (outer >= 0 && this.#open[outer].kind !== "case") outer--;
			if (held !== undefined && outer >= 0) this.#taken = this.#open[outer].branch;
		} else if (from.data !== true && (kind === "(" || piped)) ({ cur: this.cur, prev: this.prev } = from);
		this.#list = from.list;
	}
}

function pipeOffsets(command: string, segments: readonly BashSegment[]): PipeOffsets {
	let entry = PIPE_OFFSET_CACHE.get(segments);
	if (entry === undefined || entry.command !== command || entry.count !== segments.length) {
		let pos = 0;
		const offsets: number[] = [];
		// A segment text that is not in the command from `pos` on is not there from any later `pos` either: asking again
		// for the same text (lines joined by a backslash-newline leave many) would scan to the end every time.
		const missing = new Set<string>();
		const lengths: number[] = [];
		for (const seg of segments) {
			// A segment that carries a heredoc body opened on its line (parseBash with bodiesToOpener) is not one run of the
			// command: its first line is, and the separator to the next segment follows that line.
			const nl = seg.heredocs.length > 0 ? seg.raw.indexOf("\n") : -1;
			const text = nl > 0 && command.indexOf(seg.raw, pos) < 0 ? seg.raw.slice(0, nl) : seg.raw;
			const at = text === "" || missing.has(text) ? -1 : command.indexOf(text, pos);
			if (at < 0 && text !== "") missing.add(text);
			offsets.push(at);
			lengths.push(text.length);
			if (at >= 0) pos = at + text.length;
		}
		entry = { command, count: segments.length, offsets, lengths, shellFallback: undefined };
		PIPE_OFFSET_CACHE.set(segments, entry);
	}
	return entry;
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
 * Code strings a segment makes a shell re-parse: eval's joined arguments,
 * a shell's -c string, or (for a shell reading commands from stdin) its
 * heredoc bodies, here-strings and literal pipeline input. The same
 * treatment covers find's exec primaries,
 * `sudo -s/-i` shell commands, and the command-string / template runners
 * (script, su, flock, watch, parallel). Word texts already have quotes
 * removed and backslash escapes resolved by parseBash (and ANSI-C words
 * decoded by decodeAnsiCQuoting), i.e. they are the values the shell
 * itself would re-parse.
 */
export function reinterpCodes(
	seg: BashSegment,
	prevSeg: BashSegment | undefined,
	piped: boolean,
	command: string,
	precomputed?: { words: BashWord[]; scan: { index: number; evalIndex: number } },
): string[] {
	const words = precomputed?.words ?? expandEnvSplitWords(nonBlankWords(seg.words));
	if (words.length === 0) return [];
	const scan = precomputed?.scan ?? scanCommandWords(words);
	if (scan.evalIndex >= 0) {
		const code = words.slice(scan.evalIndex + 1).map((w) => w.text).join(" ");
		return code.trim() === "" ? [] : [code];
	}
	let effectiveWords = words;
	if (piped && prevSeg !== undefined && prevSeg.raw.includes("<<") && seg.heredocs.length === 0) {
		// A piped heredoc body rides in this segment's raw text after the
		// opener line; only that first line holds the shell's own words.
		const nl = seg.raw.indexOf("\n");
		if (nl >= 0) {
			const head = parseBash(seg.raw.slice(0, nl));
			if (head.length === 1) effectiveWords = expandEnvSplitWords(head[0].words.filter((w) => w.text.trim() !== ""));
		}
	}
	const codes: string[] = [];
	const cmdIndex = effectiveWords === words ? scan.index : commandIndex(effectiveWords);
	if (cmdIndex > 0) codes.push(...sudoShellCodes(effectiveWords, cmdIndex));
	if (cmdIndex >= effectiveWords.length) return codes.length === 0 ? [] : [...new Set(codes)].filter((c) => c.trim() !== "");
	const cmdWords = effectiveWords.slice(cmdIndex);
	const base = baseName(cmdWords[0].text);
	if (base === "find") {
		codes.push(...findExecCodes(cmdWords));
	} else if (base === "script") {
		const code = dashCCode(cmdWords, "BEIOTmo", ["--command"], ["--log-io", "--log-in", "--log-out", "--log-timing", "--logging-format", "--output-limit", "--echo"]);
		if (code !== undefined) codes.push(code);
	} else if (base === "su") {
		const code = dashCCode(cmdWords, "gGs", ["--command", "--session-command"], ["--group", "--supp-group", "--shell"]);
		if (code !== undefined) codes.push(code);
	} else if (base === "flock") {
		const code = dashCCode(cmdWords, "wE", ["--command", "--cmd"], ["--timeout", "--wait", "--conflict-exit-code"]);
		if (code !== undefined) codes.push(code);
	} else if (base === "watch") {
		codes.push(...watchCodes(cmdWords));
	} else if (base === "parallel") {
		codes.push(...parallelCodes(cmdWords));
	} else if (base === "trap") {
		codes.push(...trapCodes(cmdWords));
	}
	if (SHELLS.has(base)) {
		const invocation = shellInvocation(cmdWords);
		if (invocation.code !== undefined) {
			codes.push(invocation.code);
		} else if (invocation.stdin) {
			for (const h of seg.heredocs) codes.push(h.body);
			for (const r of seg.redirects) {
				if (r.op.endsWith("<<<")) codes.push(r.target);
			}
			if (piped && prevSeg !== undefined) codes.push(...producerCodes(prevSeg, seg, command));
		}
	}
	return codes.length === 0 ? [] : [...new Set(codes)].filter((c) => c.trim() !== "");
}

/** A decoded `$'...'` value re-encoded as one double-quoted shell word. */
function encodeDecodedAnsiWord(text: string): string {
	return '"' + text.replace(/(["$`\\])/g, "\\$1") + '"';
}

/**
 * A `$'...'` span inside a double-quoted word, rewritten so parseBash
 * keeps its backslashes. At this level the span is literal text for a
 * later shell (a `-c` / eval string), and real double quotes keep a
 * backslash before a non-special character; parseBash's tokenizer drops
 * it, which would erase the ANSI-C escapes before that later shell is
 * re-parsed. Doubling those backslashes (but not the ones escaping
 * `$`, backtick, `"` or another backslash, which both readings drop)
 * makes the extracted word carry the span exactly as the next shell
 * receives it, so the next recursion level can decode it. Undefined
 * when the span does not close inside this double-quoted word.
 */
function preserveNestedAnsiSpan(text: string, start: number): { text: string; end: number } | undefined {
	let out = "$'";
	let escapedInSpan = false;
	for (let i = start + 2; i < text.length; ) {
		const c = text[i];
		if (c === '"') return undefined;
		let extracted: string;
		let encoded: string;
		let next = i + 1;
		if (c === "\\") {
			const n = text[i + 1];
			if (n === undefined) return undefined;
			next = i + 2;
			if (n === "\n") {
				extracted = "";
				encoded = c + n;
			} else if (n === "$" || n === "`" || n === '"' || n === "\\") {
				extracted = n;
				encoded = c + n;
			} else {
				extracted = c + n;
				encoded = c + c + n;
			}
		} else {
			extracted = c;
			encoded = c;
		}
		let closed = false;
		for (const ch of extracted) {
			if (ch === "'" && !escapedInSpan) {
				closed = true;
				break;
			}
			escapedInSpan = !escapedInSpan && ch === "\\";
		}
		out += encoded;
		if (closed) return { text: out, end: next };
		i = next;
	}
	return undefined;
}

/**
 * Every `$'...'` span outside quotes and heredoc bodies replaced by a
 * double-quoted word holding the decoded value. parseBash's tokenizer
 * drops the backslash of an ANSI-C escape and keeps only the next
 * character (`\x3e` becomes `x3e`), so without this normalization the
 * value a shell would re-parse through `-c` / eval is invisible. The
 * replacement stays a single quoted word at this level (decoded text is
 * literal here); only when that word becomes a `-c` / eval string is it
 * re-parsed as code, by the existing recursion.
 */
export function decodeAnsiCQuoting(text: string): string {
	if (!text.includes("$'")) return text;
	const bodies = findHeredocRanges(text).bodies;
	const inBody = (pos: number): boolean => bodies.some((b) => pos >= b.start && pos < b.end);
	let out = "";
	let quote: string | null = null;
	let escaped = false;
	for (let i = 0; i < text.length; ) {
		if (inBody(i)) {
			out += text[i];
			i++;
			continue;
		}
		const c = text[i];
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
		if (quote === '"') {
			if (c === "$" && text[i + 1] === "'") {
				const nested = preserveNestedAnsiSpan(text, i);
				if (nested !== undefined) {
					out += nested.text;
					i = nested.end;
					continue;
				}
			}
			out += c;
			if (c === "\\") escaped = true;
			else if (c === '"') quote = null;
			i++;
			continue;
		}
		if (c === "\\") {
			out += c;
			escaped = true;
			i++;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			out += c;
			i++;
			continue;
		}
		if (c === "$" && text[i + 1] === "'") {
			let content = "";
			let j = i + 2;
			let closed = false;
			while (j < text.length) {
				if (text[j] === "\\" && j + 1 < text.length) {
					content += text.slice(j, j + 2);
					j += 2;
					continue;
				}
				if (text[j] === "'") {
					closed = true;
					break;
				}
				content += text[j];
				j++;
			}
			if (!closed) return out + text.slice(i);
			out += encodeDecodedAnsiWord(decodeAnsiCEscapes(content));
			i = j + 1;
			continue;
		}
		out += c;
		i++;
	}
	return out;
}
