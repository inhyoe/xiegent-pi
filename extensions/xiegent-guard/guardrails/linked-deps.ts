/**
 * Linked node_modules install guard (R2 / #140).
 * Protects worktrees whose node_modules is a symlink or Windows junction from
 * unintended npm reinstall/mutation commands before tool execution.
 * Reuses the shared bash parser/analyzer and walkSegments; never caches lstat
 * results across calls and fails closed on internal/filesystem errors.
 * No pi imports: node tests import this file directly.
 */
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import {
	baseName,
	COMMAND_KEYWORDS,
	COMMAND_WRAPPERS,
	decodeAnsiCQuoting,
	expandEnvSplitWords,
	reinterpCodes,
	WRAPPER_LONG_ARG_OPTIONS,
} from "../../shared/bash-analyze.ts";
import { decodeAnsiC, parseBash } from "../../shared/bash-parse.ts";
import type { BashSegment, BashWord } from "../../shared/bash-parse.ts";
import { cmdStringCodes, GUARDRAILS_TAG, resolveCandidatePath, walkSegments, type GuardBlock, type SegmentVisit } from "./gate.ts";
import { networkRootToProbe } from "../../shared/network.ts";

export interface LinkedDepsFs {
	lstatSync: (p: string) => fs.Stats;
	realpathSync: (p: string) => string;
	readFileSync?: (p: string, encoding: BufferEncoding) => string;
	readdirSync?: (p: string) => string[];
}

export interface LinkedDepsOptions {
	fs?: LinkedDepsFs;
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
}

const DEFAULT_FS: LinkedDepsFs = {
	lstatSync: (p) => fs.lstatSync(p),
	realpathSync: (p) => fs.realpathSync(p),
	readFileSync: (p, encoding) => fs.readFileSync(p, encoding),
	readdirSync: (p) => fs.readdirSync(p),
};

const WALK_MAX_DEPTH = 4;
const MAX_OUTER_CONTINUATIONS = 3; // total depth up to 4 * (3 + 1) = 16
const MAX_ANCESTOR_STEPS = 64;

const NPM_ENTRY_NAMES = new Set(["npm", "npm.cmd", "npm.exe", "npm.bat", "npm.ps1", "npm-cli.js"]);
const NODE_RUNTIME_NAMES = new Set(["node", "node.exe", "nodejs", "bun", "bun.exe", "deno", "deno.exe"]);

/** npm subcommands (and official aliases/typos) that mutate node_modules. */
const NPM_MUTATING_SUBCOMMANDS = new Set([
	"ci",
	"clean-install",
	"ic",
	"install-clean",
	"isntall-clean",
	"ci-test",
	"cit",
	"install-ci-test",
	"clean-install-test",
	"install",
	"i",
	"in",
	"ins",
	"inst",
	"insta",
	"instal",
	"isnt",
	"isnta",
	"isntal",
	"isntall",
	"add",
	"install-test",
	"it",
	"in-test",
	"ins-test",
	"inst-test",
	"insta-test",
	"instal-test",
	"isnt-test",
	"isnta-test",
	"isntal-test",
	"isntall-test",
	"uninstall",
	"un",
	"unlink",
	"remove",
	"rm",
	"r",
	"update",
	"up",
	"upgrade",
	"udpate",
	"dedupe",
	"ddp",
	"prune",
	"rebuild",
	"rb",
	"link",
	"ln",
]);

/** Clearly non-install npm subcommands allowed even when node_modules is linked. */
const NPM_SAFE_SUBCOMMANDS = new Set([
	"test",
	"t",
	"tst",
	"run",
	"run-script",
	"rum",
	"urn",
	"start",
	"stop",
	"restart",
	"exec",
	"version",
	"help",
	"help-search",
	"ls",
	"list",
	"ll",
	"la",
	"view",
	"info",
	"v",
	"show",
	"outdated",
	"root",
	"prefix",
	"bin",
	"whoami",
	"ping",
	"config",
	"c",
	"get",
	"explain",
	"why",
	"search",
	"s",
	"se",
	"find",
	"pack",
	"diff",
	"query",
	"sbom",
	"fund",
	"doctor",
	"docs",
	"home",
	"bugs",
	"repo",
	"dist-tag",
	"publish",
	"owner",
	"access",
	"team",
	"token",
	"profile",
	"stars",
	"star",
	"unstar",
	"deprecate",
	"unpublish",
	"completion",
	"explore",
	"cache",
	"init",
	"create",
	"pkg",
]);

/** Known npm options that consume the immediately following argument as their value. */
const NPM_VALUE_OPTIONS = new Set([
	"--prefix",
	"-C",
	"--workspace",
	"-w",
	"--tag",
	"--registry",
	"--cache",
	"--userconfig",
	"--globalconfig",
	"--loglevel",
	"--only",
	"--omit",
	"--include",
	"--location",
	"--os",
	"--cpu",
	"--libc",
	"--otp",
	"--scope",
	"--script-shell",
	"--shell",
	"--depth",
	"--before",
	"--install-strategy",
	"--node-options",
	"--cafile",
	"--ca",
	"--cert",
	"--key",
	"--proxy",
	"--https-proxy",
	"--noproxy",
	"--maxsockets",
	"--fetch-retries",
	"--fetch-retry-mintimeout",
	"--fetch-retry-maxtimeout",
	"--fetch-timeout",
	"--audit-level",
	"--format",
	"--min-release-age",
	"--expect-result-count",
]);

/** Known npm boolean options (do not consume the next argument). */
const NPM_BOOL_OPTIONS = new Set([
	"-v",
	"--version",
	"-h",
	"--help",
	"-?",
	"-s",
	"--silent",
	"-q",
	"--quiet",
	"-d",
	"-dd",
	"-ddd",
	"--verbose",
	"--json",
	"-g",
	"--global",
	"-f",
	"--force",
	"--dry-run",
	"--timing",
	"--offline",
	"--prefer-offline",
	"--prefer-online",
	"--ignore-scripts",
	"--legacy-peer-deps",
	"--strict-peer-deps",
	"-y",
	"--yes",
	"-D",
	"--save-dev",
	"-P",
	"--save-prod",
	"-O",
	"--save-optional",
	"-E",
	"--save-exact",
	"-B",
	"--save-bundle",
	"--save",
	"--audit",
	"--fund",
	"--package-lock",
	"--package-lock-only",
	"--production",
	"--color",
	"--install-links",
	"--workspaces-update",
	"-l",
	"--long",
	"-p",
	"--parseable",
	"-a",
	"--all",
	"-ws",
	"--workspaces",
	"--global-style",
	"--legacy-bundling",
	"--omit-lockfile",
	"--foreground-scripts",
	"--progress",
	"--unicode",
	"--usage",
	"--include-staged",
	"--include-workspace-root",
	"--engine-strict",
]);

const NPM_SHORT_BOOL_CHARS = new Set(["v", "h", "s", "q", "d", "g", "f", "y", "D", "P", "O", "E", "B", "l", "p", "a"]);

/** Node runtime options that consume the next argument as a value. */
const NODE_VALUE_OPTIONS = new Set([
	"-r",
	"--require",
	"--import",
	"-C",
	"--conditions",
	"--loader",
	"--experimental-loader",
	"--env-file",
	"--env-file-if-exists",
	"--max-old-space-size",
	"--redirect-warnings",
	"--diagnostic-dir",
	"--title",
]);

/** Read-only / benign commands that do not create links or mutate the target tree before npm install. */
const BENIGN_PRECEDING_BASES = new Set([
	"cd",
	"pushd",
	"chdir",
	"export",
	"unset",
	"local",
	"declare",
	"typeset",
	"readonly",
	"set",
	"echo",
	"printf",
	"pwd",
	"ls",
	"dir",
	"cat",
	"head",
	"tail",
	"true",
	"false",
	":",
	"test",
	"[",
	"[[",
	"which",
	"where",
	"type",
	"whoami",
	"id",
	"date",
	"df",
	"du",
	"uptime",
	"uname",
	"hostname",
	"printenv",
	"env",
	"sleep",
	"grep",
	"rg",
	"wc",
	"sort",
	"uniq",
	"cut",
	"tr",
]);

const NONLINEAR_FLOW_KEYWORDS = new Set(["if", "elif", "else", "fi", "case", "esac", "for", "select", "while", "until"]);

const GUIDANCE =
	"The command was not run. Work in a separate worktree with its own dedicated node_modules directory (or run a standalone install in a directory without linked node_modules).";

/** Which rule blocked an install: each one has a fixed sentence, so the reason never carries argv or paths. */
export type LinkedDepsRule = "earlier" | "dir" | "linked";
const RULE_TEXT: Record<LinkedDepsRule, string> = {
	earlier: "A program that ran earlier in this call could change node_modules before npm: run the install as its own bash call.",
	dir: "The directory npm would install in cannot be determined.",
	linked: "Linked node_modules were found at the install target.",
};

export function buildLinkedDepsErrorReason(rule?: LinkedDepsRule): string {
	// Never echo user-supplied argv, environment values or filesystem paths.
	return rule === undefined ? `${GUARDRAILS_TAG} ${GUIDANCE}` : `${GUARDRAILS_TAG} ${RULE_TEXT[rule]} ${GUIDANCE}`;
}

// ---------------------------------------------------------------------------
// Remote path detection (never probes the network or calls lstat on UNC/remote)
// ---------------------------------------------------------------------------

function isRemotePath(raw: string, platform: NodeJS.Platform): boolean {
	if (typeof raw !== "string" || raw.length === 0) return false;
	const s = raw.trim();
	if (/^(?:smb|cifs|nfs|ftp|sftp|ssh|http|https|dav|davs):\/\//i.test(s)) return true;
	if (/^file:\/\/(?!\/|localhost(?:\/|$))/i.test(s)) return true;
	// Double slash UNC spelling: //host/share (///path is local).
	if (/^\/\/(?![/?])[^/]+/.test(s)) return true;
	// Double backslash Windows UNC & extended UNC namespaces.
	if (s.startsWith("\\\\")) {
		if (/^\\\\[?.]\\(?:UNC|GLOBALROOT\\(?:Device\\(?:Mup|LanmanRedirector)|GLOBAL\?\?\\UNC))\\/i.test(s)) {
			return true;
		}
		if (/^\\\\[?.]\\(?:[A-Za-z]:\\|Volume\{|HarddiskVolume|PhysicalDrive)/i.test(s)) {
			return false;
		}
		return /^\\\\[^\\/?]+/.test(s);
	}
	return networkRootToProbe(s, platform) !== undefined;
}

// ---------------------------------------------------------------------------
// Raw segment tokenizer preserving empty quoted args & Windows backslashes
// ---------------------------------------------------------------------------

interface RawWord {
	text: string;
	quoted: boolean;
	hasExpansion: boolean;
	hasGlob: boolean;
	uncertain: boolean;
}

interface ParsedRawSegment {
	words: RawWord[];
	assignments: RawWord[];
	openSubshells: number;
	closeSubshells: number;
	hasNonlinearKeyword: boolean;
	definedFunctionName: string | undefined;
	parseUncertain: boolean;
}

function segmentHeadRaw(segment: BashSegment): string {
	if (segment.heredocs.length === 0) return segment.raw;
	const nl = segment.raw.indexOf("\n");
	return nl === -1 ? segment.raw : segment.raw.slice(0, nl);
}

function hasBraceExpansionUnquoted(rawChunk: string): boolean {
	const open = rawChunk.indexOf("{");
	if (open === -1) return false;
	const close = rawChunk.indexOf("}", open + 1);
	if (close === -1) return false;
	const inner = rawChunk.slice(open + 1, close);
	return inner.includes(",") || inner.includes("..");
}

function parseRawSegment(rawInput: string): ParsedRawSegment {
	const raw = rawInput.trim();
	const tokens: RawWord[] = [];
	let openSubshells = 0;
	let closeSubshells = 0;
	let parseUncertain = false;

	// Detect function definition forms at head: `npm() { ...` or `function npm ...`
	let definedFunctionName: string | undefined;
	const fnParen = /^(?:function\s+)?([A-Za-z0-9_.+-]+)\s*\(\s*\)/.exec(raw);
	if (fnParen !== null) {
		definedFunctionName = fnParen[1];
	} else {
		const fnKw = /^function\s+([A-Za-z0-9_.+-]+)(?:\s|\{|$)/.exec(raw);
		if (fnKw !== null) definedFunctionName = fnKw[1];
	}

	let i = 0;
	let buf = "";
	let has = false;
	let quoted = false;
	let quoteInName = false;
	let hasAssignEq = false;
	let hasExpansion = false;
	let hasGlob = false;
	let uncertain = false;
	let plainDigits = true;
	let wordStart = 0;
	let unquotedChunk = "";
	let skipNextAsRedirectTarget = false;

	const resetWord = () => {
		buf = "";
		has = false;
		quoted = false;
		quoteInName = false;
		hasAssignEq = false;
		hasExpansion = false;
		hasGlob = false;
		uncertain = false;
		plainDigits = true;
		unquotedChunk = "";
	};

	const flushWord = () => {
		if (!has) return;
		if (!hasGlob && hasBraceExpansionUnquoted(unquotedChunk)) hasGlob = true;
		if (skipNextAsRedirectTarget) {
			skipNextAsRedirectTarget = false;
			resetWord();
			return;
		}
		const isAssign = hasAssignEq && /^[A-Za-z_][A-Za-z0-9_]*=/.test(buf);
		tokens.push({
			text: buf,
			quoted: isAssign ? quoteInName : quoted,
			hasExpansion,
			hasGlob,
			uncertain,
		});
		resetWord();
	};

	const startWord = (pos: number) => {
		if (!has) {
			has = true;
			wordStart = pos;
		}
	};

	while (i < raw.length) {
		const c = raw[i];

		// Line continuation outside quotes
		if (c === "\\" && (raw[i + 1] === "\n" || (raw[i + 1] === "\r" && raw[i + 2] === "\n"))) {
			i += raw[i + 1] === "\r" ? 3 : 2;
			continue;
		}

		// Comment at word boundary
		if (c === "#" && !has) {
			while (i < raw.length && raw[i] !== "\n") i++;
			continue;
		}

		// Whitespace
		if (c === " " || c === "\t" || c === "\r" || c === "\n") {
			flushWord();
			i++;
			continue;
		}

		// Subshell parens outside quotes (skip `((` arithmetic command opener/closer cleanly)
		if (c === "(" && !has) {
			if (raw[i + 1] === "(") {
				i += 2;
				let depth = 1;
				while (i < raw.length && depth > 0) {
					if (raw[i] === "(" && raw[i + 1] === "(") {
						depth++;
						i += 2;
					} else if (raw[i] === ")" && raw[i + 1] === ")") {
						depth--;
						i += 2;
					} else {
						i++;
					}
				}
				continue;
			}
			openSubshells++;
			i++;
			continue;
		}
		if (c === ")") {
			flushWord();
			closeSubshells++;
			i++;
			continue;
		}

		// Process substitution `<(` or `>(` — keep as expansion word so it's not misread as redirect
		if ((c === "<" || c === ">") && raw[i + 1] === "(") {
			startWord(i);
			hasExpansion = true;
			plainDigits = false;
			let depth = 1;
			buf += c + "(";
			i += 2;
			while (i < raw.length && depth > 0) {
				const d = raw[i];
				buf += d;
				if (d === "(") depth++;
				else if (d === ")") depth--;
				i++;
			}
			continue;
		}

		// Redirection operators
		if (c === "<" || c === ">" || (c === "&" && raw[i + 1] === ">")) {
			const isFd = has && plainDigits && /^[0-9]+$/.test(buf) && (wordStart === 0 || " \t\r\n;|&({".includes(raw[wordStart - 1]));
			if (isFd) {
				resetWord();
			} else {
				flushWord();
			}
			let opLen = 1;
			let dupNoTarget = false;
			if (c === "&" && raw[i + 1] === ">") {
				opLen = raw[i + 2] === ">" ? 3 : 2;
			} else if (c === "<") {
				if (raw[i + 1] === "<" && raw[i + 2] === "<") opLen = 3;
				else if (raw[i + 1] === "<" && raw[i + 2] === "-") opLen = 3;
				else if (raw[i + 1] === "<" || raw[i + 1] === ">") opLen = 2;
				else if (raw[i + 1] === "&") {
					const m = /^<&[0-9-]+/.exec(raw.slice(i));
					if (m) {
						opLen = m[0].length;
						dupNoTarget = true;
					} else {
						opLen = 2;
					}
				}
			} else if (c === ">") {
				if (raw[i + 1] === ">" || raw[i + 1] === "|") opLen = 2;
				else if (raw[i + 1] === "&") {
					const m = /^>&[0-9-]+/.exec(raw.slice(i));
					if (m) {
						opLen = m[0].length;
						dupNoTarget = true;
					} else {
						opLen = 2;
					}
				}
			}
			i += opLen;
			if (!dupNoTarget) skipNextAsRedirectTarget = true;
			continue;
		}

		// Single quotes
		if (c === "'") {
			startWord(i);
			quoted = true;
			if (!hasAssignEq) quoteInName = true;
			plainDigits = false;
			i++;
			const close = raw.indexOf("'", i);
			if (close === -1) {
				buf += raw.slice(i);
				parseUncertain = true;
				i = raw.length;
			} else {
				buf += raw.slice(i, close);
				i = close + 1;
			}
			continue;
		}

		// ANSI-C quoting $'...'
		if (c === "$" && raw[i + 1] === "'") {
			startWord(i);
			quoted = true;
			if (!hasAssignEq) quoteInName = true;
			plainDigits = false;
			i += 2;
			let ansiRaw = "";
			let closed = false;
			while (i < raw.length) {
				if (raw[i] === "'") {
					closed = true;
					i++;
					break;
				}
				if (raw[i] === "\\" && i + 1 < raw.length) {
					ansiRaw += raw[i] + raw[i + 1];
					i += 2;
				} else {
					ansiRaw += raw[i];
					i++;
				}
			}
			const decoded = decodeAnsiC(ansiRaw);
			buf += decoded.text;
			if (decoded.uncertain || !closed) {
				uncertain = true;
				parseUncertain = true;
			}
			continue;
		}

		// Double quotes (bash rule: keep backslash unless escaping $, `, ", \, newline)
		if (c === '"') {
			startWord(i);
			quoted = true;
			if (!hasAssignEq) quoteInName = true;
			plainDigits = false;
			i++;
			let closed = false;
			while (i < raw.length) {
				const d = raw[i];
				if (d === '"') {
					closed = true;
					i++;
					break;
				}
				if (d === "\\") {
					const n = raw[i + 1];
					if (n === "\n") {
						i += 2;
						continue;
					}
					if (n === "\r" && raw[i + 2] === "\n") {
						i += 3;
						continue;
					}
					if (n === "$" || n === "`" || n === '"' || n === "\\") {
						buf += n;
						i += 2;
						continue;
					}
					buf += "\\";
					i++;
					continue;
				}
				if (d === "`") {
					hasExpansion = true;
					buf += d;
					i++;
					continue;
				}
				if (d === "$") {
					const n = raw[i + 1];
					if (n !== undefined && n !== '"' && n !== " " && n !== "\t") {
						hasExpansion = true;
					}
					buf += d;
					i++;
					continue;
				}
				buf += d;
				i++;
			}
			if (!closed) parseUncertain = true;
			continue;
		}

		// Backslash escape outside quotes
		if (c === "\\") {
			startWord(i);
			quoted = true;
			if (!hasAssignEq) quoteInName = true;
			plainDigits = false;
			if (i + 1 < raw.length) {
				buf += raw[i + 1];
				i += 2;
			} else {
				buf += "\\";
				i++;
			}
			continue;
		}

		// Backtick or $() / ${} / $VAR outside quotes
		if (c === "`") {
			startWord(i);
			hasExpansion = true;
			plainDigits = false;
			buf += c;
			i++;
			while (i < raw.length && raw[i] !== "`") {
				buf += raw[i];
				i++;
			}
			if (i < raw.length) {
				buf += "`";
				i++;
			}
			continue;
		}
		if (c === "$") {
			startWord(i);
			plainDigits = false;
			const n = raw[i + 1];
			if (n === "(") {
				hasExpansion = true;
				let depth = 1;
				buf += "$(";
				i += 2;
				while (i < raw.length && depth > 0) {
					const d = raw[i];
					buf += d;
					if (d === "(") depth++;
					else if (d === ")") depth--;
					i++;
				}
				continue;
			}
			if (n === "{") {
				hasExpansion = true;
				let depth = 1;
				buf += "${";
				i += 2;
				while (i < raw.length && depth > 0) {
					const d = raw[i];
					buf += d;
					if (d === "{") depth++;
					else if (d === "}") depth--;
					i++;
				}
				continue;
			}
			if (n !== undefined && /[A-Za-z0-9_@#?*!$-]/.test(n)) {
				hasExpansion = true;
			}
			buf += c;
			unquotedChunk += c;
			i++;
			continue;
		}

		// Unquoted character
		startWord(i);
		if (c === "=" && !hasAssignEq && buf.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(buf)) {
			hasAssignEq = true;
		}
		if (c === "*" || c === "?" || c === "[") hasGlob = true;
		if (c < "0" || c > "9") plainDigits = false;
		buf += c;
		unquotedChunk += c;
		i++;
	}
	flushWord();

	// Separate leading keywords / assignments while tracking nonlinear flow keywords
	let hasNonlinearKeyword = false;
	const assignments: RawWord[] = [];
	const words: RawWord[] = [];
	let leading = true;
	for (const tok of tokens) {
		if (leading) {
			if (!tok.quoted && NONLINEAR_FLOW_KEYWORDS.has(tok.text)) {
				hasNonlinearKeyword = true;
				continue;
			}
			if (!tok.quoted && COMMAND_KEYWORDS.has(tok.text)) {
				continue;
			}
			if (!tok.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.text)) {
				assignments.push(tok);
				continue;
			}
			leading = false;
		}
		words.push(tok);
	}

	return {
		words,
		assignments,
		openSubshells,
		closeSubshells,
		hasNonlinearKeyword,
		definedFunctionName,
		parseUncertain,
	};
}

// ---------------------------------------------------------------------------
// Command-line separator lookup (detects `||` fallback before a segment)
// ---------------------------------------------------------------------------

function findSeparatorBefore(command: string, rawSeg: string, fromIdx: number): { sep: string; nextIdx: number } {
	const needle = rawSeg.trim();
	if (needle === "") return { sep: "", nextIdx: fromIdx };
	const idx = command.indexOf(needle, fromIdx);
	if (idx === -1) return { sep: "", nextIdx: fromIdx };
	const between = command.slice(fromIdx, idx).trim();
	return { sep: between, nextIdx: idx + needle.length };
}

// ---------------------------------------------------------------------------
// File-name & entrypoint classification
// ---------------------------------------------------------------------------

function extractFileNameLower(word: string): string {
	const trimmed = word.trim();
	let sep = trimmed.lastIndexOf("/");
	const bslash = trimmed.lastIndexOf("\\");
	if (bslash > sep) sep = bslash;
	const name = sep >= 0 ? trimmed.slice(sep + 1) : trimmed;
	return name.toLowerCase();
}

/** Only bare commands can be shell builtins. A local ./cd.exe cannot change its parent's cwd. */
function normalizeCommandBase(word: string): string {
	const name = word.toLowerCase();
	if (/[/\\]/.test(name) || /^(?:cd|pushd|chdir|popd|export|unset)\./.test(name)) return name;
	return name.replace(/\.exe$/, "");
}

function isNpmEntryName(word: string): boolean {
	return NPM_ENTRY_NAMES.has(extractFileNameLower(word));
}

function isNpmShadowTarget(name: string): boolean {
	return NPM_ENTRY_NAMES.has(extractFileNameLower(name));
}

function isDynamicWord(w: RawWord): boolean {
	return w.hasExpansion || w.hasGlob || w.uncertain;
}

// ---------------------------------------------------------------------------
// npm config / wrapper extraction
// ---------------------------------------------------------------------------

interface EnvConfigState {
	prefix?: { value: string; dynamic: boolean };
	workspaces: Array<{ value: string; dynamic: boolean }>;
	hasWorkspacesFlag: boolean;
}

function cloneEnvConfig(src: EnvConfigState): EnvConfigState {
	return {
		prefix: src.prefix ? { ...src.prefix } : undefined,
		workspaces: src.workspaces.map((w) => ({ ...w })),
		hasWorkspacesFlag: src.hasWorkspacesFlag,
	};
}

function applyNpmConfigAssign(cfg: EnvConfigState, name: string, value: string, dynamic: boolean): void {
	const key = name.toLowerCase();
	if (key === "npm_config_prefix") {
		cfg.prefix = { value, dynamic };
	} else if (key === "npm_config_workspace") {
		cfg.workspaces.push({ value, dynamic });
	} else if (key === "npm_config_workspaces") {
		if (dynamic) {
			cfg.workspaces.push({ value, dynamic: true });
		} else if (value.toLowerCase() === "true" || value === "1") {
			cfg.hasWorkspacesFlag = true;
		}
	}
}

function parseAssignment(word: RawWord, argv = false): { name: string; value: string; dynamic: boolean } | undefined {
	// env and export receive dequoted argv, unlike shell assignment syntax.
	if (!argv && word.quoted) return undefined;
	const eq = word.text.indexOf("=");
	if (eq <= 0) return undefined;
	const name = word.text.slice(0, eq);
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
	return { name, value: word.text.slice(eq + 1), dynamic: isDynamicWord(word) };
}

interface UnwrappedCommand {
	words: RawWord[];
	cwdOverride?: string;
	cwdUnknown: boolean;
	viaXargs: boolean;
	xargsReplaceStr?: string;
	envConfig: EnvConfigState;
}

function unwrapWrappers(
	rawWords: RawWord[],
	segWords: BashWord[],
	baseEnvConfig: EnvConfigState,
	currentCwd: string,
	platform: NodeJS.Platform,
): UnwrappedCommand {
	let words = rawWords;

	// If `env -S` / `--split-string` is present, expand with shared expandEnvSplitWords
	if (
		words.length >= 2 &&
		extractFileNameLower(words[0].text) === "env" &&
		words.some((w) => w.text === "-S" || w.text === "--split-string" || w.text.startsWith("--split-string=") || w.text.startsWith("-S"))
	) {
		const expanded = expandEnvSplitWords(segWords);
		words = expanded.map((bw) => ({
			text: bw.text,
			quoted: bw.quoted,
			hasExpansion: /[$`]/.test(bw.text) && !bw.quoted,
			hasGlob: /[*?[]/.test(bw.text) && !bw.quoted,
			uncertain: bw.uncertain === true,
		}));
	}

	const envConfig = cloneEnvConfig(baseEnvConfig);
	let cwdOverride: string | undefined;
	let cwdUnknown = false;
	let viaXargs = false;
	let xargsReplaceStr: string | undefined;

	let i = 0;
	while (i < words.length) {
		const w0 = words[i];
		if (!w0.quoted && COMMAND_KEYWORDS.has(w0.text)) {
			i++;
			continue;
		}
		const assign = parseAssignment(w0);
		if (assign !== undefined) {
			applyNpmConfigAssign(envConfig, assign.name, assign.value, assign.dynamic);
			i++;
			continue;
		}
		const b = baseName(w0.text).toLowerCase();
		const argOpts = COMMAND_WRAPPERS[b];
		if (argOpts === undefined) break;

		if (b === "xargs") viaXargs = true;
		if (b === "chroot") cwdUnknown = true;
		i++;

		let sawDuration = false;
		while (i < words.length) {
			const w = words[i];
			const innerAssign = parseAssignment(w, b === "env");
			if (innerAssign !== undefined) {
				applyNpmConfigAssign(envConfig, innerAssign.name, innerAssign.value, innerAssign.dynamic);
				i++;
				continue;
			}
			if (w.text === "--") {
				i++;
				break;
			}
			if (w.text.startsWith("-") && w.text !== "-") {
				if (b === "env") {
					if (w.text === "-i" || w.text === "--ignore-environment") {
						envConfig.prefix = undefined;
						envConfig.workspaces = [];
						envConfig.hasWorkspacesFlag = false;
						i++;
						continue;
					}
					if (w.text === "-C" || w.text === "--chdir") {
						const val = words[i + 1];
						if (!val || isDynamicWord(val) || isRemotePath(val.text, platform)) {
							cwdUnknown = true;
						} else {
							const resolved = resolveCandidatePath(val.text, currentCwd);
							if (resolved === "") cwdUnknown = true;
							else cwdOverride = resolved;
						}
						i += val ? 2 : 1;
						continue;
					}
					if (w.text.startsWith("--chdir=") || (w.text.startsWith("-C") && w.text.length > 2)) {
						const dirRaw = w.text.startsWith("--chdir=") ? w.text.slice("--chdir=".length) : w.text.slice(2);
						if (isDynamicWord(w) || dirRaw === "" || isRemotePath(dirRaw, platform)) {
							cwdUnknown = true;
						} else {
							const resolved = resolveCandidatePath(dirRaw, currentCwd);
							if (resolved === "") cwdUnknown = true;
							else cwdOverride = resolved;
						}
						i++;
						continue;
					}
					if (w.text === "-u" || w.text === "--unset") {
						const u = words[i + 1]?.text.toLowerCase();
						if (u === "npm_config_prefix") envConfig.prefix = undefined;
						i += words[i + 1] ? 2 : 1;
						continue;
					}
					if (w.text.startsWith("--unset=")) {
						if (w.text.slice("--unset=".length).toLowerCase() === "npm_config_prefix") envConfig.prefix = undefined;
						i++;
						continue;
					}
				}
				if (b === "xargs") {
					if (w.text === "-I" && words[i + 1]) {
						xargsReplaceStr = words[i + 1].text;
						i += 2;
						continue;
					}
					if (w.text.startsWith("-I") && w.text.length > 2) {
						xargsReplaceStr = w.text.slice(2);
						i++;
						continue;
					}
					if (w.text.startsWith("--replace=")) {
						xargsReplaceStr = w.text.slice("--replace=".length) || "{}";
						i++;
						continue;
					}
					if (w.text === "-i" || w.text === "--replace") {
						xargsReplaceStr = "{}";
						i++;
						continue;
					}
				}
				const takesArg =
					(/^[A-Za-z]$/.test(w.text.slice(1)) && argOpts.includes(w.text[1])) ||
					WRAPPER_LONG_ARG_OPTIONS.has(w.text);
				i++;
				if (takesArg && i < words.length) i++;
				continue;
			}
			if (b === "env" && w.text === "-") {
				envConfig.prefix = undefined;
				envConfig.workspaces = [];
				envConfig.hasWorkspacesFlag = false;
				i++;
				continue;
			}
			if (b === "timeout" && !sawDuration && /^[0-9]+(?:\.[0-9]+)?[smhd]?$/.test(w.text)) {
				sawDuration = true;
				i++;
				continue;
			}
			if (b === "chroot" && !sawDuration) {
				sawDuration = true;
				i++;
				continue;
			}
			break;
		}
	}

	return {
		words: words.slice(i),
		cwdOverride,
		cwdUnknown,
		viaXargs,
		xargsReplaceStr,
		envConfig,
	};
}

/** Extracts npm args if `words` invokes npm directly or `node ... npm-cli.js ...`. */
function extractNpmArgs(
	words: RawWord[],
	shellVars: Map<string, string>,
): { isNpm: true; args: RawWord[] } | { isNpm: false } {
	if (words.length === 0) return { isNpm: false };
	const head = words[0];

	if (isNpmEntryName(head.text)) {
		return { isNpm: true, args: words.slice(1) };
	}

	// Simple static variable substitution in command position: `BIN=npm; $BIN ci`
	const varMatch = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/.exec(head.text);
	if (varMatch !== null) {
		const varName = varMatch[1] ?? varMatch[2];
		const resolved = shellVars.get(varName);
		if (resolved !== undefined && isNpmEntryName(resolved)) {
			return { isNpm: true, args: words.slice(1) };
		}
	}

	// Node/bun/deno executing npm-cli.js directly
	const headBase = extractFileNameLower(head.text);
	if (NODE_RUNTIME_NAMES.has(headBase)) {
		let idx = 1;
		while (idx < words.length) {
			const w = words[idx];
			if (w.text === "--") {
				idx++;
				break;
			}
			if (
				w.text === "-e" ||
				w.text === "--eval" ||
				w.text === "-p" ||
				w.text === "--print" ||
				w.text.startsWith("--eval=") ||
				w.text.startsWith("--print=")
			) {
				return { isNpm: false };
			}
			if (w.text.startsWith("-") && w.text !== "-") {
				if (NODE_VALUE_OPTIONS.has(w.text)) {
					idx += 2;
				} else {
					idx++;
				}
				continue;
			}
			break;
		}
		if (idx < words.length && extractFileNameLower(words[idx].text) === "npm-cli.js") {
			return { isNpm: true, args: words.slice(idx + 1) };
		}
	}

	return { isNpm: false };
}

// ---------------------------------------------------------------------------
// npm argument classifier
// ---------------------------------------------------------------------------

type NpmClassification =
	| { kind: "safe" }
	| { kind: "ambiguous"; detail: string }
	| { kind: "exec-call"; code: string; prefixes: string[]; workspaces: string[]; hasWorkspacesFlag: boolean }
	| { kind: "mutating"; subcommand: string; prefixes: string[]; workspaces: string[]; hasWorkspacesFlag: boolean };

function isShortBoolCluster(text: string): boolean {
	if (!text.startsWith("-") || text.startsWith("--") || text.length < 2) return false;
	for (let i = 1; i < text.length; i++) {
		if (!NPM_SHORT_BOOL_CHARS.has(text[i])) return false;
	}
	return true;
}

function classifyNpmInvocation(
	args: RawWord[],
	envConfig: EnvConfigState,
	viaXargs: boolean,
	xargsReplaceStr: string | undefined,
	shellVars?: Map<string, string>,
	execDepth = 0,
): NpmClassification {
	const prefixes: string[] = [];
	const workspaces: string[] = [];
	let hasWorkspacesFlag = envConfig.hasWorkspacesFlag;
	let envDynamicRisk = false;

	if (envConfig.prefix !== undefined) {
		if (envConfig.prefix.dynamic) envDynamicRisk = true;
	}
	for (const ws of envConfig.workspaces) {
		if (ws.dynamic) envDynamicRisk = true;
		else if (ws.value.trim() !== "") workspaces.push(ws.value);
	}

	let sub: string | undefined;
	let subIndex = -1;
	let sawInfoFlag = false;
	let callCode: string | undefined;
	let i = 0;

	// Phase 1: parse options before the subcommand
	while (i < args.length) {
		const w = args[i];
		const t = w.text;

		if (isDynamicWord(w)) {
			return { kind: "ambiguous", detail: "dynamic npm subcommand or option cannot be verified statically" };
		}
		if (viaXargs && xargsReplaceStr && t.includes(xargsReplaceStr)) {
			return { kind: "ambiguous", detail: "xargs placeholder in npm arguments cannot be verified statically" };
		}

		if (t === "--") {
			i++;
			if (i < args.length) {
				const cand = args[i];
				if (isDynamicWord(cand)) {
					return { kind: "ambiguous", detail: "dynamic npm subcommand cannot be verified statically" };
				}
				sub = cand.text.toLowerCase();
				subIndex = i;
				i++;
			}
			break;
		}

		if (t.startsWith("-") && t !== "-") {
			if (t === "-v" || t === "--version" || t === "-h" || t === "--help" || t === "-?") {
				sawInfoFlag = true;
				i++;
				continue;
			}
			if (t === "--prefix" || t === "-C") {
				const next = args[i + 1];
				if (!next || isDynamicWord(next)) return { kind: "ambiguous", detail: "unresolved --prefix" };
				// Keep the empty value until we know whether this is an install.
				prefixes.push(next.text);
				i += 2;
				continue;
			}
			if (t.startsWith("--prefix=")) {
				prefixes.push(t.slice("--prefix=".length));
				i++;
				continue;
			}
			if (t.startsWith("-C") && t.length > 2) {
				const val = t.slice(2);
				if (val.trim() === "") {
					return { kind: "ambiguous", detail: "empty -C target" };
				}
				prefixes.push(val);
				i++;
				continue;
			}
			if (t === "--workspace" || t === "-w") {
				const next = args[i + 1];
				if (!next || isDynamicWord(next)) {
					return { kind: "ambiguous", detail: "dynamic or missing --workspace target" };
				}
				if (next.text.trim() !== "") workspaces.push(next.text);
				i += 2;
				continue;
			}
			if (t.startsWith("--workspace=")) {
				const val = t.slice("--workspace=".length);
				if (val.trim() !== "") workspaces.push(val);
				i++;
				continue;
			}
			if (t === "-ws" || t === "--workspaces") {
				hasWorkspacesFlag = true;
				i++;
				continue;
			}
			if (t.startsWith("-w") && t.length > 2) {
				const val = t.slice(2);
				if (val.trim() !== "") workspaces.push(val);
				i++;
				continue;
			}
			if (NPM_VALUE_OPTIONS.has(t)) {
				const next = args[i + 1];
				if (!next) {
					return { kind: "ambiguous", detail: `missing value for npm option ${t}` };
				}
				if (isDynamicWord(next)) {
					return { kind: "ambiguous", detail: `dynamic value for npm option ${t}` };
				}
				// Crucially, even an empty quoted string `''` is consumed here as the option's value!
				i += 2;
				continue;
			}
			if (t.startsWith("--call=") || t.startsWith("-c=")) {
				callCode = t.slice(t.indexOf("=") + 1);
				i++;
				continue;
			}
			if (t.startsWith("--") && t.includes("=")) {
				i++;
				continue;
			}
			if (t.startsWith("--no-") || NPM_BOOL_OPTIONS.has(t) || isShortBoolCluster(t)) {
				const value = args[i + 1]?.text;
				i += value === "true" || value === "false" ? 2 : 1;
				continue;
			}
			return { kind: "ambiguous", detail: `unknown npm option '${t}' before subcommand` };
		}

		if (t === "") {
			return { kind: "ambiguous", detail: "empty npm subcommand argument" };
		}
		sub = t.toLowerCase();
		subIndex = i;
		i++;
		break;
	}

	if (sub === undefined) {
		if (viaXargs) {
			return { kind: "ambiguous", detail: "xargs supplies npm subcommand via stdin" };
		}
		if (sawInfoFlag || args.length === 0) return { kind: "safe" };
		return { kind: "ambiguous", detail: "npm invocation without a deterministic subcommand" };
	}

	if (sub === "exec") {
		if (viaXargs) {
			return { kind: "ambiguous", detail: "xargs supplies arguments to npm exec" };
		}
		if (execDepth >= 3) {
			return { kind: "ambiguous", detail: "nested npm exec depth exceeded" };
		}
		const execArgs = args.slice(subIndex + 1);
		let nestedStart = -1;
		for (let j = 0; j < execArgs.length; j++) {
			const w = execArgs[j];
			const t = w.text;
			if (t === "--") {
				nestedStart = j + 1;
				break;
			}
			if (t.startsWith("-") && t !== "-") {
				if (isDynamicWord(w)) {
					return { kind: "ambiguous", detail: "dynamic option in npm exec" };
				}
				if (t === "-c" || t === "--call") {
					const next = execArgs[j + 1];
					if (!next || isDynamicWord(next)) {
						return { kind: "ambiguous", detail: "dynamic or missing npm exec -c command" };
					}
					callCode = next.text;
					j++;
					continue;
				}
				if (t.startsWith("--call=") || t.startsWith("-c=")) {
					callCode = t.slice(t.indexOf("=") + 1);
					continue;
				}
				if (t === "--prefix" || t === "-C") {
					const next = execArgs[j + 1];
					if (!next || isDynamicWord(next) || next.text.trim() === "") {
						return { kind: "ambiguous", detail: "dynamic, missing, or empty --prefix target" };
					}
					prefixes.push(next.text);
					j++;
					continue;
				}
				if (t.startsWith("--prefix=")) {
					const val = t.slice("--prefix=".length);
					if (val.trim() === "") return { kind: "ambiguous", detail: "empty --prefix target" };
					prefixes.push(val);
					continue;
				}
				if (t.startsWith("-C") && t.length > 2) {
					const val = t.slice(2);
					if (val.trim() === "") return { kind: "ambiguous", detail: "empty -C target" };
					prefixes.push(val);
					continue;
				}
				if (t === "--workspace" || t === "-w") {
					const next = execArgs[j + 1];
					if (!next || isDynamicWord(next)) {
						return { kind: "ambiguous", detail: "dynamic or missing --workspace target" };
					}
					if (next.text.trim() !== "") workspaces.push(next.text);
					j++;
					continue;
				}
				if (t.startsWith("--workspace=")) {
					const val = t.slice("--workspace=".length);
					if (val.trim() !== "") workspaces.push(val);
					continue;
				}
				if (t === "-ws" || t === "--workspaces") {
					hasWorkspacesFlag = true;
					continue;
				}
				if (t.startsWith("-w") && t.length > 2) {
					const val = t.slice(2);
					if (val.trim() !== "") workspaces.push(val);
					continue;
				}
				if (t === "-p" || t === "--package" || NPM_VALUE_OPTIONS.has(t)) {
					j++;
					continue;
				}
				continue;
			}
			nestedStart = j;
			break;
		}
		if (callCode !== undefined) return { kind: "exec-call", code: callCode, prefixes, workspaces, hasWorkspacesFlag };
		if (nestedStart === -1 || nestedStart >= execArgs.length) {
			return { kind: "safe" };
		}
		const nestedWords = execArgs.slice(nestedStart);
		if (isDynamicWord(nestedWords[0])) {
			return { kind: "ambiguous", detail: "dynamic nested command in npm exec" };
		}
		const nestedNpm = extractNpmArgs(nestedWords, shellVars ?? new Map<string, string>());
		const head = baseName(nestedWords[0].text).toLowerCase();
		const wrapped = Object.hasOwn(COMMAND_WRAPPERS, head) || /^(?:ba|da|z|k)?sh$/.test(head);
		if (!nestedNpm.isNpm && !wrapped) return { kind: "safe" };
		const nestedCls = nestedNpm.isNpm
			? classifyNpmInvocation(nestedNpm.args, envConfig, false, undefined, shellVars, execDepth + 1)
			: undefined;
		if (nestedCls?.kind === "safe" || nestedCls?.kind === "ambiguous") return nestedCls;
		// Keep the outer prefix as a cwd, not a sibling of a nested relative
		// prefix. Re-enter the bounded shell walker with literal argv only.
		if (!nestedCls || prefixes.length > 0) {
			if (nestedWords.some(isDynamicWord)) return { kind: "ambiguous", detail: "dynamic exec argv" };
			const code = nestedWords.map(w => "'" + w.text.replaceAll("'", "'\\''") + "'").join(" ");
			return { kind: "exec-call", code, prefixes, workspaces, hasWorkspacesFlag };
		}
		return {
			...nestedCls,
			workspaces: [...workspaces, ...nestedCls.workspaces],
			hasWorkspacesFlag: hasWorkspacesFlag || nestedCls.hasWorkspacesFlag,
		};
	} else if (sub === "audit") {
		if (viaXargs) {
			return { kind: "ambiguous", detail: "xargs supplies arguments to npm audit (may invoke audit fix)" };
		}
		let isFix = false;
		for (let j = subIndex + 1; j < args.length; j++) {
			const w = args[j];
			if (isDynamicWord(w)) {
				return { kind: "ambiguous", detail: "dynamic argument to npm audit" };
			}
			if (w.text === "fix") isFix = true;
		}
		if (!isFix) return { kind: "safe" };
		sub = "audit fix";
	} else if (NPM_SAFE_SUBCOMMANDS.has(sub)) {
		return { kind: "safe" };
	} else if (!NPM_MUTATING_SUBCOMMANDS.has(sub)) {
		return { kind: "ambiguous", detail: `unrecognized npm subcommand '${sub}'` };
	}

	if (viaXargs) {
		return { kind: "ambiguous", detail: `xargs feeding arguments to mutating npm ${sub}` };
	}
	if (envDynamicRisk || prefixes.some(p => !p.trim())) {
		return { kind: "ambiguous", detail: "dynamic npm config or empty prefix" };
	}

	// Phase 2: scan post-subcommand options for --prefix / -C / --workspace / dynamic injections
	let pastDoubleDash = false;
	for (let j = subIndex + 1; j < args.length; j++) {
		const w = args[j];
		const t = w.text;
		if (isDynamicWord(w)) {
			return { kind: "ambiguous", detail: `dynamic argument in npm ${sub}` };
		}
		if (pastDoubleDash) continue;
		if (t === "--") {
			pastDoubleDash = true;
			continue;
		}
		if (t === "--prefix" || t === "-C") {
			const next = args[j + 1];
			if (!next || isDynamicWord(next) || next.text.trim() === "") {
				return { kind: "ambiguous", detail: "dynamic, missing, or empty --prefix target" };
			}
			prefixes.push(next.text);
			j++;
			continue;
		}
		if (t.startsWith("--prefix=")) {
			const val = t.slice("--prefix=".length);
			if (val.trim() === "") {
				return { kind: "ambiguous", detail: "empty --prefix target" };
			}
			prefixes.push(val);
			continue;
		}
		if (t.startsWith("-C") && t.length > 2) {
			const val = t.slice(2);
			if (val.trim() === "") {
				return { kind: "ambiguous", detail: "empty -C target" };
			}
			prefixes.push(val);
			continue;
		}
		if (t === "--workspace" || t === "-w") {
			const next = args[j + 1];
			if (!next || isDynamicWord(next)) {
				return { kind: "ambiguous", detail: "dynamic or missing --workspace target" };
			}
			if (next.text.trim() !== "") workspaces.push(next.text);
			j++;
			continue;
		}
		if (t.startsWith("--workspace=")) {
			const val = t.slice("--workspace=".length);
			if (val.trim() !== "") workspaces.push(val);
			continue;
		}
		if (t === "-ws" || t === "--workspaces") {
			hasWorkspacesFlag = true;
			continue;
		}
		if (t.startsWith("-w") && t.length > 2) {
			const val = t.slice(2);
			if (val.trim() !== "") workspaces.push(val);
			continue;
		}
	}

	// An environment prefix can affect global installs but does not replace the
	// local project for npm ci. Only a CLI prefix can select a different cwd.
	if (prefixes.length === 0 && envConfig.prefix?.value.trim()) prefixes.push(envConfig.prefix.value, ".");
	return { kind: "mutating", subcommand: sub, prefixes, workspaces, hasWorkspacesFlag };
}

// ---------------------------------------------------------------------------
// Filesystem lstat verification (no caching, never follows node_modules link)
// ---------------------------------------------------------------------------

function errorCode(err: unknown): string | undefined {
	if (err && typeof err === "object" && "code" in err) {
		const code = (err as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

function resolvePathForCheck(raw: string, baseCwd: string, platform: NodeJS.Platform): string {
	const s = raw.trim();
	if (s === "" || s.includes("\0")) return "";
	if (isRemotePath(s, platform)) return "";
	const resolved = resolveCandidatePath(s, baseCwd);
	if (resolved === "" || isRemotePath(resolved, platform)) return "";
	return resolved;
}

function checkAncestorsForLinkedNodeModules(
	startDir: string,
	fsOps: LinkedDepsFs,
	platform: NodeJS.Platform,
	visited: Set<string>,
): string | undefined {
	let cur = startDir;
	for (let step = 0; step < MAX_ANCESTOR_STEPS; step++) {
		if (isRemotePath(cur, platform)) {
			return "refused remote target path without probing";
		}
		const key = platform === "win32" ? cur.toLowerCase() : cur;
		if (visited.has(key)) return undefined;
		visited.add(key);

		const nmPath = path.join(cur, "node_modules");
		try {
			const st = fsOps.lstatSync(nmPath);
			if (st.isSymbolicLink()) {
				return `linked node_modules detected at ${nmPath}`;
			}
			if (!st.isDirectory()) {
				return `unexpected non-directory node_modules at ${nmPath}`;
			}
		} catch (err) {
			const code = errorCode(err);
			if (code !== "ENOENT" && code !== "ENOTDIR") {
				return `failed to lstat ${nmPath} (${code ?? "error"})`;
			}
		}

		// A nested .git by itself does not stop npm looking for a project above it.
		try {
			fsOps.lstatSync(path.join(cur, ".git"));
			fsOps.lstatSync(path.join(cur, "package.json"));
			return undefined;
		} catch (err) {
			if (errorCode(err) !== "ENOENT" && errorCode(err) !== "ENOTDIR") return "unverifiable project root";
		}
		const parent = path.dirname(cur);
		if (parent === cur) return undefined;
		cur = parent;
	}
	return "project ancestor depth exceeded";
}

function resolvePhysicalPath(
	targetDir: string,
	fsOps: LinkedDepsFs,
): { physical: string; error?: string } {
	let cur = targetDir;
	const tail: string[] = [];
	for (let step = 0; step < MAX_ANCESTOR_STEPS; step++) {
		try {
			const st = fsOps.lstatSync(cur);
			if (st.isSymbolicLink() || st.isDirectory()) {
				try {
					const real = fsOps.realpathSync(cur);
					return { physical: tail.length > 0 ? path.join(real, ...tail.reverse()) : real };
				} catch (realErr) {
					const code = errorCode(realErr);
					return { physical: "", error: `unresolvable symlink or directory at ${cur} (${code ?? "error"})` };
				}
			}
			return { physical: "", error: `target ancestor is not a directory: ${cur}` };
		} catch (err) {
			const code = errorCode(err);
			if (code === "ENOENT" || code === "ENOTDIR") {
				const parent = path.dirname(cur);
				if (parent === cur) return { physical: targetDir };
				tail.push(path.basename(cur));
				cur = parent;
				continue;
			}
			return { physical: "", error: `failed to inspect target path ${cur} (${code ?? "error"})` };
		}
	}
	return { physical: "", error: "target directory depth exceeded" };
}

function collectWorkspaceDirs(
	targetDir: string,
	explicitWorkspaces: string[],
	hasWorkspacesFlag: boolean,
	fsOps: LinkedDepsFs,
	platform: NodeJS.Platform,
): { dirs: string[]; error?: string } {
	const dirs: string[] = [];
	for (const ws of explicitWorkspaces) {
		if (isRemotePath(ws, platform)) {
			return { dirs: [], error: "refused remote workspace path" };
		}
		const candidate = resolvePathForCheck(ws, targetDir, platform);
		if (candidate === "") return { dirs: [], error: "unresolved workspace path" };
		dirs.push(candidate);
	}

	// npm ci enumerates all declared workspaces regardless of -w/--workspaces flags.
	void hasWorkspacesFlag;

	let cur = targetDir;
	for (let step = 0; step < MAX_ANCESTOR_STEPS; step++) {
		const pkgPath = path.join(cur, "package.json");
		let text: string | undefined;
		try {
			text = fsOps.readFileSync?.(pkgPath, "utf8");
		} catch (err) {
			const code = errorCode(err);
			if (code !== "ENOENT" && code !== "ENOTDIR") {
				return { dirs: [], error: `failed to read ${pkgPath} (${code ?? "error"})` };
			}
		}
		if (text !== undefined) {
			try {
				const parsed = JSON.parse(text) as { workspaces?: unknown };
				const rawList = Array.isArray(parsed.workspaces)
					? parsed.workspaces
					: parsed.workspaces && typeof parsed.workspaces === "object" && Array.isArray((parsed.workspaces as { packages?: unknown }).packages)
						? (parsed.workspaces as { packages: unknown[] }).packages
						: [];
				for (const item of rawList) {
					if (typeof item !== "string" || item.trim() === "") return { dirs: [], error: "invalid workspace pattern" };
					if (item.startsWith("!")) continue;
					// Check the original spelling before path.resolve can erase a UNC prefix.
					const pattern = item.replace(/\\/g, "/").replace(/\/+$/, "");
					if (isRemotePath(item, platform) || isRemotePath(pattern, platform)) {
						return { dirs: [], error: "refused remote workspace path" };
					}
					const glob = pattern.endsWith("/*");
					const literal = glob ? pattern.slice(0, -2) : pattern;
					if (!literal || /[*?[\]{}]|[+@!]\(/.test(literal)) return { dirs: [], error: "unresolved workspace glob" };
					const parentAbs = path.resolve(cur, literal);
					if (isRemotePath(parentAbs, platform)) return { dirs: [], error: "refused remote workspace path" };
					if (glob) {
						if (!fsOps.readdirSync) return { dirs: [], error: "cannot enumerate workspaces" };
						try {
							const entries = fsOps.readdirSync(parentAbs);
							for (const entry of entries) {
								const candidate = path.join(parentAbs, entry);
								try {
									const st = fsOps.lstatSync(candidate);
									// Skip regular files (e.g. packages/README.md); inspect directories and symlinks.
									if (st.isDirectory() || st.isSymbolicLink()) {
										dirs.push(candidate);
									}
								} catch (entryErr) {
									const entryCode = errorCode(entryErr);
									if (entryCode === "ENOENT") continue;
									return { dirs: [], error: `failed to inspect workspace entry ${candidate} (${entryCode ?? "error"})` };
								}
							}
						} catch (err) {
							const code = errorCode(err);
							if (code !== "ENOENT" && code !== "ENOTDIR") {
								return { dirs: [], error: `failed to inspect workspace root ${parentAbs}` };
							}
						}
					} else {
						dirs.push(parentAbs);
					}
				}
				if (rawList.length > 0) break;
			} catch {
				return { dirs: [], error: "could not verify workspace metadata" };
			}
		}
		let isGitRoot = false;
		try {
			fsOps.lstatSync(path.join(cur, ".git"));
			isGitRoot = true;
		} catch {
			// continue
		}
		// Match the ancestor check: .git alone does not identify an npm project.
		if (isGitRoot && text !== undefined) break;
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return { dirs };
}

function checkTargetDirectory(
	rawTarget: string,
	baseCwd: string,
	workspaces: string[],
	hasWorkspacesFlag: boolean,
	fsOps: LinkedDepsFs,
	platform: NodeJS.Platform,
): string | undefined {
	if (rawTarget === "" || baseCwd === "") {
		return "install target directory could not be determined";
	}
	if (isRemotePath(rawTarget, platform) || isRemotePath(baseCwd, platform)) {
		return "refused remote target path without probing";
	}
	const resolved = resolvePathForCheck(rawTarget, baseCwd, platform);
	if (resolved === "") {
		return "install target path could not be resolved";
	}

	const visited = new Set<string>();
	const logicalHit = checkAncestorsForLinkedNodeModules(resolved, fsOps, platform, visited);
	if (logicalHit !== undefined) return logicalHit;

	const phys = resolvePhysicalPath(resolved, fsOps);
	if (phys.error !== undefined) return phys.error;
	if (phys.physical !== "") {
		const physicalHit = checkAncestorsForLinkedNodeModules(phys.physical, fsOps, platform, visited);
		if (physicalHit !== undefined) return physicalHit;
	}

	const wsDirs = collectWorkspaceDirs(
		phys.physical || resolved,
		workspaces,
		hasWorkspacesFlag,
		fsOps,
		platform,
	);
	if (wsDirs.error !== undefined) return wsDirs.error;
	for (const wsDir of wsDirs.dirs) {
		const wsHit = checkAncestorsForLinkedNodeModules(wsDir, fsOps, platform, visited);
		if (wsHit !== undefined) return wsHit;
		const wsPhys = resolvePhysicalPath(wsDir, fsOps);
		if (wsPhys.error !== undefined) return wsPhys.error;
		if (wsPhys.physical !== "") {
			const wsPhysHit = checkAncestorsForLinkedNodeModules(wsPhys.physical, fsOps, platform, visited);
			if (wsPhysHit !== undefined) return wsPhysHit;
		}
	}

	return undefined;
}

// ---------------------------------------------------------------------------
// cd target resolution (mirrors gate.ts cdTargetDir using raw words)
// ---------------------------------------------------------------------------

const CD_OPTION_LETTERS = new Set(["L", "P", "e", "@"]);

function computeCdTarget(args: RawWord[], curDir: string, prevDir: string | undefined, platform: NodeJS.Platform): string | undefined {
	let i = 0;
	if (args[0] && args[0].text.toLowerCase() === "/d" && args.slice(1).some((w) => w.text !== "")) {
		i = 1;
	}
	for (; i < args.length; i++) {
		const w = args[i];
		if (isDynamicWord(w)) return undefined;
		if (w.text === "--") {
			i++;
			break;
		}
		if (!w.text.startsWith("-") || w.text === "-") break;
		for (const ch of w.text.slice(1)) {
			if (!CD_OPTION_LETTERS.has(ch)) return curDir;
		}
	}
	const operand = args.slice(i).find((w) => w.text !== "");
	if (operand === undefined) return homedir();
	if (isDynamicWord(operand)) return undefined;
	if (operand.text === "-") return prevDir;
	if (isRemotePath(operand.text, platform)) return undefined;
	const isRooted = path.isAbsolute(operand.text) || /^[A-Za-z]:[\\/]/.test(operand.text);
	if (curDir === "" && !isRooted) return undefined;
	const normalized = /^[A-Za-z]:$/.test(operand.text) ? `${operand.text}/` : operand.text;
	const resolved = resolveCandidatePath(normalized, curDir);
	return resolved === "" ? undefined : resolved;
}

// ---------------------------------------------------------------------------
// Scope state & command walk
// ---------------------------------------------------------------------------

interface ScopeState {
	curDir: string;
	/** Where the shell may be instead of curDir: the folders before the cds that a `;`, line break, pipe or `||` did not make succeed. */
	altDirs: string[];
	prevDir: string | undefined;
	/** The folder before each cd of the current && chain ("" when not known): a failed cd skips the rest of its chain and stays there. */
	failDirs: string[];
	/** The state outside each open subshell: a cd inside one moves nothing after its `)`. */
	subshellStack: Array<{ curDir: string; altDirs: string[]; failDirs: string[]; prevDir: string | undefined }>;
	envConfig: EnvConfigState;
	shellVars: Map<string, string>;
	precedingRisk: string | undefined;
	lastSeg: BashSegment | undefined;
	sourceText: string;
	cursor: number;
}

function initialEnvConfig(env: NodeJS.ProcessEnv = process.env): EnvConfigState {
	const cfg: EnvConfigState = { workspaces: [], hasWorkspacesFlag: false };
	for (const name of ["npm_config_prefix", "npm_config_workspace", "npm_config_workspaces"]) {
		const value = env[name] ?? env[name.toUpperCase()];
		if (value !== undefined) applyNpmConfigAssign(cfg, name, value, false);
	}
	return cfg;
}

/**
 * Checks whether a bash command may invoke an npm install/mutation targeting a
 * linked `node_modules` directory (or an ambiguous/unverifiable npm install).
 * Returns `{ reason }` to block, or `undefined` to allow. Never fails open on error.
 * `inScript`: the commands of the PowerShell and `cmd /c` text in it (windowsShellCommands), in their order. Each is a line of its own,
 * and a program in front of an install counts as it does in bash.
 */
export function findLinkedDepsBlock(
	command: string,
	cwd: string,
	opts: LinkedDepsOptions = {},
	inScript: string[] = [],
): GuardBlock | undefined {
	try {
		if (typeof command !== "string" || command.trim() === "") return undefined;
		// Whole, literal argv only: no shell operators, quoting, expansions,
		// wrappers or interpreters. All other inputs still go through walkSegments.
		if (command.length <= 131072 && /^(?:echo|printf|pwd|ls|cat|grep|rg|git (?:status|diff|log|show|blame|grep))(?:[ \t][\w \t./:=@+-]*)?$/.test(command)) {
			return undefined;
		}
		const fsOps = opts.fs ?? DEFAULT_FS;
		const platform = opts.platform ?? process.platform;
		const baseEnv = initialEnvConfig(opts.env);

		let blocked: GuardBlock | undefined;
		const block = (rule?: LinkedDepsRule): void => { blocked = { reason: buildLinkedDepsErrorReason(rule) }; };
		let npmShadowed = false;
		let sawAnyNpmCall = false;
		let nestedTargetUncertain = false;
		let beforeScript: string | undefined;
		let startsShell = false;
		/** The first program of the command itself that may change node_modules. Its Windows shells do not count: what they run is in `inScript`. */
		let ranBefore: string | undefined;
		/** The last such program while the commands in its own text are read: `bash -c "pwsh ..."` starts the shell, it did not run before it. */
		let running: { level: number; risk: string } | undefined;
		let outerCommand = true;

		const runWalk = (
			cmdText: string,
			startCwd: string,
			outerLevel: number,
			unknownStart: boolean,
			inheritedEnv: EnvConfigState,
			before?: string,
		): string | undefined => {
			if (blocked !== undefined) return;
			let precedingRisk = before;
			const decoded = decodeAnsiCQuoting(cmdText);
			const topSegments = parseBash(decoded, { bodiesToOpener: true });
			let visitedTopCount = 0;
			const scopes = new WeakMap<object, ScopeState>();
			// walkSegments visits each parent's children depth-first. A grandchild must
			// never consume a pending sibling's source (and therefore its separators).
			const childrenByDepth: Array<{ code: string[]; cmd: string[] }> = [];

			const getScope = (v: SegmentVisit): ScopeState => {
				let st = scopes.get(v.scope);
				if (st === undefined) {
					let sourceText = "";
					if (v.depth === 0) {
						sourceText = decoded;
					} else if (v.via !== "substitution") {
						const siblings = childrenByDepth[v.depth - 1]?.[v.via ?? "cmd"];
						sourceText = siblings?.pop() ?? "";
					}
					st = {
						curDir: unknownStart ? "" : v.cwd,
						altDirs: [],
						prevDir: undefined,
						failDirs: [],
						subshellStack: [],
						envConfig: cloneEnvConfig(inheritedEnv),
						shellVars: new Map<string, string>(),
						precedingRisk: before,
						lastSeg: undefined,
						sourceText,
						cursor: 0,
					};
					scopes.set(v.scope, st);
				}
				return st;
			};

			walkSegments(
				cmdText,
				startCwd,
				(v: SegmentVisit) => {
					if (blocked !== undefined) return;
					try {
					if (v.depth === 0 && v.via === undefined) visitedTopCount++;
					const st = getScope(v);
					let risk: string | undefined;
					const level = outerLevel * (WALK_MAX_DEPTH + 1) + v.depth;
					if (running !== undefined && level <= running.level) ranBefore ??= running.risk;

					// Determine separator before this segment in its shell body (top-level or nested)
					let sepBefore = "";
					if (v.via !== "substitution" && st.sourceText !== "") {
						const sepInfo = findSeparatorBefore(st.sourceText, v.segment.raw, st.cursor);
						sepBefore = sepInfo.sep;
						st.cursor = sepInfo.nextIdx;
					}

					const headRaw = segmentHeadRaw(v.segment);
					const parsed = parseRawSegment(headRaw);

					// A failed cd keeps the shell where it was and skips the rest of its && chain, so after ';', a newline, a
					// pipeline or '||' npm may run in every folder the chain passed through. One folder not known makes all unknown.
					if (st.failDirs.length > 0 && sepBefore !== "&&") {
						const dirs = [...st.altDirs, ...st.failDirs];
						if (st.curDir === "" || dirs.includes("")) {
							st.curDir = "";
							st.altDirs = [];
						} else st.altDirs = [...new Set(dirs)].filter((d) => d !== st.curDir);
						st.failDirs = [];
					}

					// Push subshell scope(s) before evaluating this segment
					for (let s = 0; s < parsed.openSubshells; s++) {
						st.subshellStack.push({ curDir: st.curDir, altDirs: [...st.altDirs], failDirs: [...st.failDirs], prevDir: st.prevDir });
					}
					const effectiveDir = sepBefore.includes("||") ? "" : st.curDir;

					// Record function shadowing of npm (e.g. `npm() { ... }`, `function npm { ... }`)
					if (parsed.definedFunctionName !== undefined && isNpmShadowTarget(parsed.definedFunctionName)) {
						npmShadowed = true;
					}

					// Apply segment-level leading assignments (`npm_config_prefix=... npm ci` or `CMD=ci`)
					const segEnv = cloneEnvConfig(st.envConfig);
					for (const aWord of parsed.assignments) {
						const a = parseAssignment(aWord);
						if (a !== undefined) {
							applyNpmConfigAssign(segEnv, a.name, a.value, a.dynamic);
							if (parsed.words.length === 0) {
								if (a.dynamic) st.shellVars.delete(a.name);
								else st.shellVars.set(a.name, a.value);
								applyNpmConfigAssign(st.envConfig, a.name, a.value, a.dynamic);
							}
						}
					}

					// Unwrap wrappers (env, command, xargs, timeout, ...)
					const unwrapped = unwrapWrappers(parsed.words, v.words, segEnv, effectiveDir, platform);
					// A reinterpreted string has its own scope. Do not lose the outer
					// command's cwd override, prefix assignment or preceding link creation.
					if (st.precedingRisk || unwrapped.cwdOverride || unwrapped.cwdUnknown || !effectiveDir || st.altDirs.length > 0 ||
						unwrapped.envConfig.prefix?.value !== inheritedEnv.prefix?.value ||
						unwrapped.envConfig.workspaces.length !== inheritedEnv.workspaces.length ||
						unwrapped.envConfig.hasWorkspacesFlag !== inheritedEnv.hasWorkspacesFlag) nestedTargetUncertain = true;
					const cmdWords = unwrapped.words;
					const firstBase = cmdWords.length > 0 ? normalizeCommandBase(cmdWords[0].text) : "";
					const isShell = cmdWords.length > 0 && /^(?:pwsh|powershell|cmd)(?:\.exe)?$/.test(extractFileNameLower(cmdWords[0].text));
					if (isShell && v.depth === 0) startsShell = true;
					if (isShell && outerCommand) beforeScript ??= ranBefore;

					// Track `alias npm=...` and `hash -p ... npm` shadowing
					if (firstBase === "alias") {
						for (const arg of cmdWords.slice(1)) {
							const eq = arg.text.indexOf("=");
							const lhs = eq >= 0 ? arg.text.slice(0, eq) : arg.text;
							if (isNpmShadowTarget(lhs)) npmShadowed = true;
						}
					} else if (firstBase === "hash") {
						const hasPathOpt = cmdWords.slice(1).some((w) => w.text === "-p" || w.text.startsWith("-p"));
						if (hasPathOpt && cmdWords.slice(1).some((w) => isNpmShadowTarget(w.text))) {
							npmShadowed = true;
						}
					}

					// Track `export npm_config_prefix=...` and `unset npm_config_prefix`
					if (firstBase === "export") {
						for (const arg of cmdWords.slice(1)) {
							const a = parseAssignment(arg, true);
							if (a !== undefined) {
								applyNpmConfigAssign(st.envConfig, a.name, a.value, a.dynamic);
								if (a.dynamic) st.shellVars.delete(a.name);
								else st.shellVars.set(a.name, a.value);
							}
						}
					} else if (firstBase === "unset") {
						for (const arg of cmdWords.slice(1)) {
							if (arg.text.toLowerCase() === "npm_config_prefix") st.envConfig.prefix = undefined;
							st.shellVars.delete(arg.text);
						}
					}

					// Detect npm invocation
					const npmCheck = extractNpmArgs(cmdWords, st.shellVars);
					let isCurrentMutatingNpm = false;
					let isCurrentNpmLink = false;

					if (npmCheck.isNpm) {
						sawAnyNpmCall = true;
						if (npmShadowed) return block("earlier");
						if (parsed.parseUncertain) return block();

						const cls = classifyNpmInvocation(
							npmCheck.args,
							unwrapped.envConfig,
							unwrapped.viaXargs,
							unwrapped.xargsReplaceStr,
							st.shellVars,
						);

						if (cls.kind === "ambiguous") return block();

						if (cls.kind === "exec-call") {
							if (outerLevel >= MAX_OUTER_CONTINUATIONS) return block();
							const runDir = unwrapped.cwdOverride ?? effectiveDir;
							const execDir = cls.prefixes.length > 0 ? resolvePathForCheck(cls.prefixes[cls.prefixes.length - 1], runDir, platform) : runDir;
							const execEnv: EnvConfigState = {
								...unwrapped.envConfig,
								workspaces: cls.workspaces.map(value => ({ value, dynamic: false })),
								hasWorkspacesFlag: cls.hasWorkspacesFlag,
							};
							const inner = runWalk(cls.code, execDir || startCwd, outerLevel + 1, execDir === "", execEnv);
							if (inner) st.precedingRisk = inner;
							if (blocked !== undefined) return;
						}

						if (cls.kind === "mutating") {
							isCurrentMutatingNpm = true;
							isCurrentNpmLink = cls.subcommand === "link" || cls.subcommand === "ln";

							if (st.precedingRisk !== undefined || parsed.hasNonlinearKeyword) return block("earlier");
							if (unwrapped.cwdUnknown) return block("dir");
							if ((v.depth > 0 || outerLevel > 0) && nestedTargetUncertain) return block("dir");

							// A folder of its own (`--prefix`, `env -C`) is read from the folder the shell is in; with two candidates that is not known.
							const ownDir = unwrapped.cwdOverride !== undefined || cls.prefixes.length > 0;
							if (ownDir && st.altDirs.length > 0 && effectiveDir !== "") return block("dir");
							const runDirs = unwrapped.cwdOverride !== undefined || effectiveDir === "" ? [unwrapped.cwdOverride ?? effectiveDir] : [effectiveDir, ...st.altDirs];
							for (const runDir of runDirs) {
								const targets = cls.prefixes.length > 0 ? cls.prefixes : [runDir];
								for (const target of targets) {
									const hit = checkTargetDirectory(
										target,
										runDir,
										cls.workspaces,
										cls.hasWorkspacesFlag,
										fsOps,
										platform,
									);
									if (hit !== undefined) return block(hit.startsWith("linked node_modules") ? "linked" : "dir");
								}
							}
						}
					}

					if (npmShadowed && sawAnyNpmCall) return block("earlier");

					// Handle nested code sources: queue decoded bodies for depth < WALK_MAX_DEPTH so
					// nested scopes can inspect real `&&` vs `;` separators, and continue past depth 4.
					if (v.depth < WALK_MAX_DEPTH) {
						const childReinterp = reinterpCodes(v.segment, st.lastSeg, v.pipeBefore, st.sourceText || decoded);
						const codes = childReinterp.map(decodeAnsiCQuoting);
						// Bodies with no segments produce no callback and cannot own a scope.
						childrenByDepth[v.depth] = {
							code: codes.length > 1 ? codes.filter(code => parseBash(code, { bodiesToOpener: true }).length > 0).reverse() : codes,
							cmd: cmdStringCodes(v.segment, v.commandWords).map(decodeAnsiCQuoting).reverse(),
						};
					} else if (v.depth === WALK_MAX_DEPTH) {
						const nextCodes: string[] = [...v.segment.substitutions];
						const reinterp = reinterpCodes(v.segment, st.lastSeg, v.pipeBefore, st.sourceText || decoded);
						nextCodes.push(...reinterp);
						nextCodes.push(...cmdStringCodes(v.segment, v.commandWords));
						if (nextCodes.length > 0) {
							if (outerLevel >= MAX_OUTER_CONTINUATIONS) return block();
							for (const code of nextCodes) {
								runWalk(code, effectiveDir || startCwd, outerLevel + 1, effectiveDir === "", st.envConfig);
								if (blocked !== undefined) return;
							}
						}
					}

					// Update cd/pushd/popd tracking for this scope
					if (firstBase === "cd" || firstBase === "pushd" || firstBase === "chdir") {
						// A cd from one of two candidate folders lands in a folder that is not known, and so does one after a
						// pipe (it runs in its own subshell) or after '||' (it may be skipped).
						const next = st.altDirs.length > 0 || sepBefore.includes("|") ? undefined : computeCdTarget(cmdWords.slice(1), effectiveDir, st.prevDir, platform);
						st.failDirs.push(st.altDirs.length > 0 ? "" : effectiveDir);
						st.prevDir = effectiveDir;
						st.curDir = next ?? "";
						st.altDirs = [];
					} else if (firstBase === "popd") {
						st.prevDir = effectiveDir;
						st.curDir = "";
						st.altDirs = [];
					} else if (parsed.hasNonlinearKeyword) {
						risk = "conditional or loop control flow";
					} else if (cmdWords.length > 0) {
						if (firstBase === "ln" || firstBase === "mklink" || firstBase === "junction" || isCurrentNpmLink) {
							risk = `preceding link command '${firstBase}'`;
						} else if (!isCurrentMutatingNpm && !npmCheck.isNpm && !BENIGN_PRECEDING_BASES.has(firstBase)) {
							risk = `preceding command '${firstBase}'`;
						}
					}
					if (risk !== undefined) {
						st.precedingRisk = risk;
						if (outerCommand && !isShell) running = { level, risk };
					}

					// Pop subshell scope(s) at segment end, restoring outer directory!
					for (let s = 0; s < parsed.closeSubshells; s++) {
						const outer = st.subshellStack.pop();
						if (outer !== undefined) {
							st.curDir = outer.curDir;
							st.altDirs = outer.altDirs;
							st.failDirs = outer.failDirs;
							st.prevDir = outer.prevDir;
						}
					}

					if (st.precedingRisk) precedingRisk = st.precedingRisk;
					st.lastSeg = v.segment;
					} catch {
						block();
					}
				},
				0,
				unknownStart,
			);
			if (blocked === undefined && visitedTopCount < topSegments.length) {
				block();
			}
			return precedingRisk;
		};

		const initialCwd =
			typeof cwd === "string" && cwd.trim() !== ""
				? isRemotePath(cwd, platform)
					? cwd
					: path.resolve(cwd)
				: process.cwd();

		runWalk(command, initialCwd, 0, false, baseEnv);
		outerCommand = false;
		for (const one of inScript) {
			nestedTargetUncertain = false;
			startsShell = false;
			const risk = runWalk(one, initialCwd, 0, false, baseEnv, beforeScript);
			// What a `cmd /c` runs is told in the entries behind it.
			if (!startsShell) beforeScript = risk;
		}

		return blocked;
	} catch {
		return { reason: buildLinkedDepsErrorReason() };
	}
}
