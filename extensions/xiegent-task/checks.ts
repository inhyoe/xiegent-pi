/**
 * Deterministic completion checks for implementer tasks (spec R2/R3).
 * Pure validation/resolution/formatting plus the default shell-free runner.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { redactText } from "../shared/redact.ts";
import { killCheckTree } from "../shared/kill-tree.ts";
import { git } from "./worktree.ts";

export const CHECK_TARGETS = new Set(["agent:backend", "agent:frontend", "agent:devops"]);
export const CHECK_ROLES = new Set(["backend", "frontend", "devops"]);
export const isCheckTarget = (target: string): boolean => CHECK_TARGETS.has(target);

export type ValidateResult = { ok: true; argv: string[] } | { ok: false; reason: string };
const PREFIXES: string[][] = [
	["npm", "run", "typecheck"],
	["npm", "test"],
	["node", "--test"],
	["python", "-m", "pytest"],
	["python3", "-m", "pytest"],
	["pytest"],
	// Only discovery: unittest imports any other word as a module, from the standard library too, and calls what it names.
	["python", "-m", "unittest", "discover", "-s"],
	["python3", "-m", "unittest", "discover", "-s"],
];
const PYTEST_FLAGS = new Set(["-q", "-x", "-v", "-vv"]);
const UNITTEST_FLAGS = new Set(["-v", "-q", "-f", "-b"]);
/** A file-name pattern for unittest discovery, which imports every file it matches: no folder part, and `test` in the name. */
export const UNITTEST_PATTERN = /^(?=.{1,100}$)(?!-)[A-Za-z0-9_*?.-]*test[A-Za-z0-9_*?.-]*$/;
const ENTRY_RE = /^[A-Za-z0-9 ._/-]+$/;
/**
 * A word that can only be read as a path: it holds a `/` or ends in a file extension. node reads its
 * first plain word as a subcommand (`node --test inspect x.mjs` starts the debugger), and npm hands its
 * words to a test script that may be a bare `node --test`, so neither takes a plain word, not even a
 * folder name (node 24 cannot run a folder given to --test anyway): `tests/a.test.mjs` or `./x.mjs` is.
 */
const PATH_SHAPED = /\/|[^./]\.[A-Za-z0-9]+$/;

export function formatCheckEntry(entry: unknown): string {
	const s = typeof entry === "string" ? entry : String(entry ?? "");
	return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?").slice(0, 80);
}
/** The commands PREFIXES accepts, named in the `checks` help and in the note about a command that is not one of them. */
export const CHECK_COMMANDS = "npm test|run typecheck, node --test|pytest FILES, python3 -m unittest discover -s DIR";
/** The reason a checks entry was dropped, for the lead's note line. Masked before the entry is cut to its shown length. */
export function checkDropNote(entry: unknown, reason: string): string {
	const why = reason === "not allowed" ? `not allowed; accepted: ${CHECK_COMMANDS}` : reason;
	return `checks entry dropped (${why}): "${formatCheckEntry(typeof entry === "string" ? redactText(entry) : entry)}"`;
}

/** Room for a `node --test` call that names many test files. */
const CHECK_MAX_CHARS = 1000;
const CHECK_MAX_WORDS = 40;

export function validateCheck(entry: unknown): ValidateResult {
	if (typeof entry === "string" && entry.length > CHECK_MAX_CHARS) return { ok: false, reason: `over ${CHECK_MAX_CHARS} characters` };
	if (typeof entry !== "string" || entry.length < 1 || !ENTRY_RE.test(entry)) return { ok: false, reason: "characters" };
	const tokens = entry.split(" ");
	if (tokens.some((t) => t.length === 0)) return { ok: false, reason: "spacing" };
	if (tokens.length > CHECK_MAX_WORDS) return { ok: false, reason: `over ${CHECK_MAX_WORDS} words` };
	const prefix = PREFIXES.find((p) => p.length <= tokens.length && p.every((t, i) => tokens[i] === t));
	if (!prefix) return { ok: false, reason: "not allowed" };
	const rest = tokens.slice(prefix.length);
	const pathsOnly = prefix[0] === "node" || prefix[0] === "npm";
	const isPytest = prefix.at(-1) === "pytest";
	const isUnittest = prefix[2] === "unittest";
	if (isUnittest && rest.length === 0) return { ok: false, reason: "argument" };
	let dashes = 0;
	let imports = 0;
	for (let i = 0; i < rest.length; i++) {
		const tok = rest[i];
		// The one node option taken: --import, once, first, of a file under the cwd. Without `./`,
		// `pkg/sub.mjs` is a package name that node looks up in node_modules here and in every folder
		// above. --require and every other option stay refused by the dash rule below.
		if (prefix[0] === "node" && prefix[1] === "--test" && tok === "--import") {
			const val = rest[++i];
			if (imports++ > 0 || i !== 1 || val === undefined || !val.startsWith("./") || val.length < 3 || val.split("/").includes("..")) return { ok: false, reason: "argument" };
			continue;
		}
		if (tok === "--") {
			if (prefix[0] !== "npm" || ++dashes > 1) return { ok: false, reason: "argument" };
			continue;
		}
		// The word after `-s` is the folder, judged as a path below; after it come only the flags and `-p <file name>`.
		if (isUnittest && i > 0) {
			if (UNITTEST_FLAGS.has(tok) || (tok === "-p" && UNITTEST_PATTERN.test(rest[++i] ?? ""))) continue;
			return { ok: false, reason: "argument" };
		}
		if (isPytest && PYTEST_FLAGS.has(tok)) continue;
		if (tok.startsWith("-") || tok.startsWith("/")) return { ok: false, reason: "argument" };
		if (tok.split("/").includes("..")) return { ok: false, reason: "argument" };
		if (pathsOnly && !PATH_SHAPED.test(tok)) return { ok: false, reason: "argument" };
	}
	return { ok: true, argv: tokens };
}

// ------------------------------------------------------------------ full-suite guard
// Time-saving only, not a security boundary: anything unrecognised is allowed through.
const CI_TEST_RE = /\b(?:npm\s+(?:test|t|run\s+test)|node\s+--test|python3?\s+-m\s+pytest|pytest|flutter\s+test|dart\s+test|bun\s+test|vitest|jest)\b/;

export function findRepoRoot(cwd: string): string | undefined {
	try {
		let dir = path.resolve(cwd);
		for (;;) {
			if (fs.existsSync(path.join(dir, ".git"))) return dir;
			const parent = path.dirname(dir);
			if (parent === dir) return undefined;
			dir = parent;
		}
	} catch { return undefined; }
}

export function repoRunsTestsInCi(cwd: string): boolean {
	const root = findRepoRoot(cwd);
	if (!root) return false;
	let names: string[];
	try { names = fs.readdirSync(path.join(root, ".github", "workflows")); } catch { return false; }
	for (const name of names) {
		if (!/\.(?:yml|yaml)$/i.test(name)) continue;
		try { if (CI_TEST_RE.test(fs.readFileSync(path.join(root, ".github", "workflows", name), "utf8"))) return true; } catch { /* unreadable: keep looking */ }
	}
	return false;
}

export function readTestScript(cwd: string): string | undefined {
	try {
		let dir = path.resolve(cwd);
		for (;;) {
			const pkg = path.join(dir, "package.json");
			if (fs.existsSync(pkg)) {
				try {
					const data: unknown = JSON.parse(fs.readFileSync(pkg, "utf8"));
					const script = (data as { scripts?: { test?: unknown } } | null)?.scripts?.test;
					return typeof script === "string" ? script : undefined;
				} catch { return undefined; }
			}
			if (fs.existsSync(path.join(dir, ".git"))) return undefined;
			const parent = path.dirname(dir);
			if (parent === dir) return undefined;
			dir = parent;
		}
	} catch { return undefined; }
}

export function scopedTestSuggestion(testScript?: string): string {
	const script = testScript?.trim();
	if (!script) return "node --test <test files>";
	const tokens = script.split(/\s+/);
	if (!tokens.some((t) => t.includes("*"))) return `${script} <test files>`;
	const out: string[] = [];
	for (const t of tokens) {
		const v = t.includes("*") ? "<test files>" : t;
		if (v === "<test files>" && out[out.length - 1] === "<test files>") continue;
		out.push(v);
	}
	return out.join(" ");
}

function splitShellSegments(cmd: string): string[] {
	const segments: string[] = [];
	let cur = "";
	let quote: string | undefined;
	let escaped = false;
	/** The open parentheses, innermost last: true for a subshell, which opens where a command starts; false for `$(` or `f(`. */
	const open: boolean[] = [];
	const end = (): void => { const s = cur.trim(); if (s) segments.push(s); cur = ""; };
	for (let i = 0; i < cmd.length; i++) {
		const c = cmd[i];
		if (escaped) { cur += c; escaped = false; continue; }
		if (c === "\\" && quote !== "'") { cur += c; escaped = true; continue; }
		if (quote) { cur += c; if (c === quote) quote = undefined; continue; }
		if (c === "'" || c === '"') { quote = c; cur += c; continue; }
		if (c === "\n" || c === "\r" || c === ";") { end(); continue; }
		if (c === "&" || c === "|") { end(); if (cmd[i + 1] === c) i++; continue; }
		if (c === "(") { open.push(cur.trim() === ""); if (open[open.length - 1]) continue; }
		if (c === ")" && open.pop() === true) { end(); continue; }
		cur += c;
	}
	end();
	return segments;
}

function shellTokens(segment: string): string[] {
	const tokens: string[] = [];
	let cur = "";
	let has = false;
	let quote: string | undefined;
	let escaped = false;
	const end = (): void => { if (has) tokens.push(cur); cur = ""; has = false; };
	for (let i = 0; i < segment.length; i++) {
		const c = segment[i];
		if (escaped) { cur += c; has = true; escaped = false; continue; }
		if (c === "\\" && quote !== "'") { escaped = true; has = true; continue; }
		if (quote) { if (c === quote) quote = undefined; else cur += c; has = true; continue; }
		if (c === "'" || c === '"') { quote = c; has = true; continue; }
		if (c === " " || c === "\t") { end(); continue; }
		cur += c; has = true;
	}
	end();
	return tokens;
}

const NO_VALUE_OPTS = new Set<string>();
const NODE_VALUE_OPTS = new Set(["--import", "--require", "-r", "--loader", "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-skip-pattern", "--test-concurrency", "--test-timeout", "--env-file"]);
const PYTEST_VALUE_OPTS = new Set(["-k", "-m", "-p", "-c"]);
const FLUTTER_VALUE_OPTS = new Set(["--name", "--plain-name", "-n", "-t", "-x", "-r"]);
const JEST_VALUE_OPTS = new Set(["-t", "-c", "--config"]);

function fullSuitePaths(args: string[], valueOpts: Set<string>): boolean {
	const paths: string[] = [];
	let afterDash = false;
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (!afterDash && t === "--") { afterDash = true; continue; }
		if (!afterDash && valueOpts.has(t)) { i++; continue; }
		if (!afterDash && t.startsWith("-") && t.length > 1) continue;
		paths.push(t);
	}
	return paths.length === 0 || paths.some((p) => p.includes("*"));
}

/** Words in front of a command that leave it the same command: shell keywords and programs that only start it. */
const COMMAND_FRONT = new Set(["{", "!", "if", "then", "elif", "else", "do", "while", "until", "time", "env", "npx", "nohup", "exec", "command"]);

/** How many words stand in front of the command at the start of `tokens`; 0 when the command is the first word. */
function frontWords(tokens: string[]): number {
	const [first] = tokens;
	if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first) || COMMAND_FRONT.has(first)) return 1;
	if (first === "uv" && tokens[1] === "run") return 2;
	if (first !== "timeout" && first !== "gtimeout" && first !== "nice") return 0;
	let i = 1;
	while (tokens[i]?.startsWith("-")) i += /^(?:-[ksn]|--signal|--kill-after|--adjustment)$/.test(tokens[i]) ? 2 : 1;
	return first === "nice" ? i : i + 1; // timeout's duration
}

function isFullSuiteTokens(rawTokens: string[], testScript: string | undefined, depth: number): boolean {
	let tokens = rawTokens;
	for (let n = 1; tokens.length && n > 0; tokens = tokens.slice(n)) n = frontWords(tokens);
	if (!tokens.length) return false;
	const name = (tokens[0].split(/[\\/]/).pop() ?? "").replace(/\.(?:exe|cmd|bat)$/i, "");
	const args = tokens.slice(1);
	if (name === "bash" || name === "sh") {
		if (depth >= 4) return false;
		const idx = args.findIndex((a) => a === "-c" || a === "-lc");
		return idx >= 0 && args[idx + 1] !== undefined && fullSuiteInner(args[idx + 1], testScript, depth + 1) !== undefined;
	}
	const scriptFull = (rest: string[]): boolean => {
		const real = rest.filter((t) => t !== "--");
		return real.length === 0 || (testScript?.includes("*") ?? false);
	};
	if (name === "npm") {
		if (args[0] === "test" || args[0] === "t" || args[0] === "tst") return scriptFull(args.slice(1));
		if ((args[0] === "run" || args[0] === "run-script") && args[1] === "test") return scriptFull(args.slice(2));
		return false;
	}
	if (name === "pnpm" || name === "yarn") {
		if (args[0] === "test") return scriptFull(args.slice(1));
		if (args[0] === "run" && args[1] === "test") return scriptFull(args.slice(2));
		return false;
	}
	if (name === "node") return args.includes("--test") && fullSuitePaths(args, NODE_VALUE_OPTS);
	if (name === "bun") return args[0] === "test" && fullSuitePaths(args.slice(1), NO_VALUE_OPTS);
	if (name === "flutter" || name === "dart") return args[0] === "test" && fullSuitePaths(args.slice(1), FLUTTER_VALUE_OPTS);
	if (name === "vitest") return fullSuitePaths(args[0] === "run" ? args.slice(1) : args, JEST_VALUE_OPTS);
	if (name === "jest") return fullSuitePaths(args, JEST_VALUE_OPTS);
	if (name === "pytest") return fullSuitePaths(args, PYTEST_VALUE_OPTS);
	if ((name === "python" || name === "python3" || name === "py") && args[0] === "-m" && args[1] === "pytest") return fullSuitePaths(args.slice(2), PYTEST_VALUE_OPTS);
	return false;
}

function fullSuiteInner(cmd: string, testScript: string | undefined, depth: number): string | undefined {
	for (const segment of splitShellSegments(cmd)) {
		if (isFullSuiteTokens(shellTokens(segment), testScript, depth)) return segment;
	}
	return undefined;
}

export function fullSuiteCommand(cmd: string, opts: { testScript?: string } = {}): string | undefined {
	return fullSuiteInner(String(cmd ?? ""), opts.testScript, 0);
}

/** The one neutralizer for every child-derived text that reaches the lead. */
export function neutralizeTaskTags(text: string): string {
	return String(text ?? "").replace(/<(?=\s*\/?\s*task-)/gi, "&lt;");
}
/**
 * The single accessor for putting child-derived text (child output/error/label, a tool name the
 * child chose, mailbox question/report text, git/worktree text that can carry stderr) into any
 * lead-facing string. Every such interpolation goes through here, so a new lead-facing surface
 * cannot accidentally forward a raw `<task-…` boundary.
 */
export const leadText = (text: unknown): string => neutralizeTaskTags(String(text ?? ""));

// ------------------------------------------------------------------ roots / inside
export interface PathDeps {
	platform?: string;
	realpathNative?: (p: string) => string;
}
function hostPathApi(platform?: string): typeof path.posix {
	if (platform !== undefined) return (platform === "win32" ? path.win32 : path.posix) as unknown as typeof path.posix;
	return (process.platform === "win32" ? path.win32 : path.posix) as unknown as typeof path.posix;
}
export function isInsidePath(child: string, parent: string, platform?: string): boolean {
	const plat = platform ?? process.platform;
	const api = hostPathApi(platform);
	const fold = plat === "win32" || plat === "darwin";
	const c = fold ? child.toLowerCase() : child;
	const p = fold ? parent.toLowerCase() : parent;
	const rel = api.relative(p, c);
	if (rel === "") return true;
	const sep = plat === "win32" ? "\\" : "/";
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !api.isAbsolute(rel);
}
function tryReal(real: (p: string) => string, p: string): string | undefined {
	try { return real(p); } catch { return undefined; }
}
export function isInsideRoots(cwd: string, roots: string[], deps: PathDeps = {}): boolean {
	const real = deps.realpathNative ?? ((p: string) => fs.realpathSync.native(p));
	const rc = tryReal(real, cwd);
	if (rc === undefined) return false;
	return roots.some((r) => isInsidePath(rc, r, deps.platform));
}

export type LoadRootsResult = { ok: true; roots: string[] } | { ok: false; reason: "not-in-work-tree" | "worktree-list-failed" };
export async function loadCheckRoots(
	cwd: string,
	deps: { gitFn?: typeof git; realpathNative?: (p: string) => string } = {},
): Promise<LoadRootsResult> {
	const gitFn = deps.gitFn ?? git;
	const real = deps.realpathNative ?? ((p: string) => fs.realpathSync.native(p));
	const cwdReal = tryReal(real, cwd);
	if (cwdReal === undefined) return { ok: false, reason: "not-in-work-tree" };
	let failure: "not-in-work-tree" | "worktree-list-failed" = "not-in-work-tree";
	try {
		const top = await gitFn(cwdReal, ["rev-parse", "--show-toplevel"], 3000);
		if (top.code !== 0 || !top.stdout.trim()) return { ok: false, reason: failure };
		const topPath = top.stdout.split(/\r?\n/)[0].trim();
		const topReal = tryReal(real, path.resolve(topPath));
		if (topReal === undefined) return { ok: false, reason: failure };
		failure = "worktree-list-failed";
		const list = await gitFn(cwdReal, ["worktree", "list", "--porcelain", "-z"], 3000);
		if (list.code !== 0) return { ok: false, reason: failure };
		const roots = new Set<string>([topReal]);
		for (const tok of list.stdout.split("\0")) {
			for (const line of tok.split(/\r?\n/)) {
				if (line.startsWith("worktree ")) {
					const r = tryReal(real, path.resolve(line.slice("worktree ".length).trim()));
					if (r !== undefined) roots.add(r);
				}
			}
		}
		return { ok: true, roots: [...roots] };
	} catch {
		return { ok: false, reason: failure };
	}
}

// ------------------------------------------------------------------ resolver
export interface ResolveDeps {
	platform?: string;
	pathEnv?: string;
	exists?: (p: string) => boolean;
	realpathNative?: (p: string) => string;
	execPath?: string;
}
export type ResolveResult =
	| { ok: true; exe: string; args: string[]; filteredPathDirs: string[] }
	| { ok: false; reason: string; filteredPathDirs: string[] };

export function filteredPathDirs(cwd: string, deps: ResolveDeps = {}): string[] {
	const plat = deps.platform ?? process.platform;
	const api = hostPathApi(deps.platform);
	const real = deps.realpathNative ?? ((p: string) => fs.realpathSync.native(p));
	const raw = deps.pathEnv ?? process.env.PATH ?? "";
	const delim = plat === "win32" ? ";" : ":";
	const cwdReal = tryReal(real, cwd) ?? cwd;
	const out: string[] = [];
	for (const entry of raw.split(delim)) {
		if (!entry || !api.isAbsolute(entry)) continue;
		const r = tryReal(real, entry);
		if (r === undefined) continue;
		if (isInsidePath(r, cwdReal, deps.platform)) continue;
		out.push(entry);
	}
	return out;
}

function resolveExe(name: string, cwd: string, dirs: string[], deps: ResolveDeps): { ok: true; exe: string } | { ok: false; reason: string } {
	const plat = deps.platform ?? process.platform;
	const api = hostPathApi(deps.platform);
	const exists = deps.exists ?? ((p: string) => fs.existsSync(p));
	const real = deps.realpathNative ?? ((p: string) => fs.realpathSync.native(p));
	const cwdReal = tryReal(real, cwd) ?? cwd;
	if (plat === "win32") {
		for (const dir of dirs) {
			const exe = api.join(dir, `${name}.exe`);
			if (exists(exe)) {
				const r = tryReal(real, exe);
				if (r !== undefined && !isInsidePath(r, cwdReal, deps.platform)) return { ok: true, exe };
				continue;
			}
			if (exists(api.join(dir, `${name}.cmd`)) || exists(api.join(dir, `${name}.bat`))) return { ok: false, reason: "cannot run .cmd/.bat without a shell" };
		}
		return { ok: false, reason: "not found on PATH" };
	}
	for (const dir of dirs) {
		const exe = api.join(dir, name);
		if (exists(exe)) {
			const r = tryReal(real, exe);
			if (r !== undefined && !isInsidePath(r, cwdReal, deps.platform)) return { ok: true, exe };
		}
	}
	return { ok: false, reason: "not found on PATH" };
}

export function resolveCheckCommand(argv: string[], cwd: string, deps: ResolveDeps = {}): ResolveResult {
	const plat = deps.platform ?? process.platform;
	const api = hostPathApi(deps.platform);
	const exists = deps.exists ?? ((p: string) => fs.existsSync(p));
	const real = deps.realpathNative ?? ((p: string) => fs.realpathSync.native(p));
	const dirs = filteredPathDirs(cwd, deps);
	const name = argv[0];
	const rest = argv.slice(1);
	if (plat === "win32" && name === "npm") {
		const node = resolveExe("node", cwd, dirs, deps);
		if (!node.ok) return { ok: false, reason: node.reason, filteredPathDirs: dirs };
		const cli = api.join(api.dirname(node.exe), "node_modules", "npm", "bin", "npm-cli.js");
		if (!exists(cli)) return { ok: false, reason: "npm-cli.js not found next to node", filteredPathDirs: dirs };
		const cwdReal = tryReal(real, cwd) ?? cwd;
		const cliReal = tryReal(real, cli);
		if (cliReal === undefined || isInsidePath(cliReal, cwdReal, deps.platform)) return { ok: false, reason: "not found on PATH", filteredPathDirs: dirs };
		return { ok: true, exe: node.exe, args: [cli, ...rest], filteredPathDirs: dirs };
	}
	const found = resolveExe(name, cwd, dirs, deps);
	if (!found.ok) return { ok: false, reason: found.reason, filteredPathDirs: dirs };
	let args = rest;
	if (name === "node" && rest[0] === "--test" && !rest.includes("--import")) {
		const cwdReal = tryReal(real, cwd) ?? cwd;
		const preloadCandidate = api.join(cwdReal, "tests", "hermetic-env.mjs");
		if (exists(preloadCandidate)) {
			const preloadReal = tryReal(real, preloadCandidate);
			if (preloadReal !== undefined && isInsidePath(preloadReal, cwdReal, deps.platform)) {
				let isFile = true;
				if (deps.exists === undefined) {
					try { isFile = fs.statSync(preloadReal).isFile(); } catch { isFile = false; }
				}
				if (isFile) args = ["--test", "--import", "./tests/hermetic-env.mjs", ...rest.slice(1)];
			}
		}
	}
	return { ok: true, exe: found.exe, args, filteredPathDirs: dirs };
}

const ENV_ALLOW = ["PATHEXT", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG", "LC_ALL"];
export function buildCheckEnv(source: NodeJS.ProcessEnv, dirs: string[], platform?: string): NodeJS.ProcessEnv {
	const plat = platform ?? process.platform;
	const api = hostPathApi(platform);
	const env: NodeJS.ProcessEnv = {};
	for (const k of ENV_ALLOW) if (source[k] !== undefined) env[k] = source[k];
	env.PATH = dirs.join(plat === "win32" ? ";" : ":");
	env.CI = "1"; env.NO_COLOR = "1"; env.FORCE_COLOR = "0";
	if (plat === "win32") {
		env.NoDefaultCurrentDirectoryInExePath = "1";
		const root = source.SystemRoot ?? source.SYSTEMROOT ?? "C:\\Windows";
		env.ComSpec = api.join(root, "System32", "cmd.exe");
	}
	return env;
}

// ------------------------------------------------------------------ output pipeline
export function normalizeCheckOutput(raw: string): string {
	let s = String(raw ?? "");
	s = s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
	s = s.replace(/\x1b\][^\x07\x1b]*$/g, "");
	// Full ECMA-48 CSI: parameter bytes 0x30-0x3F (digits ; : < = > ?), intermediate bytes
	// 0x20-0x2F, final byte 0x40-0x7E — a narrower class leaves e.g. "[38:2:255:0:0m" behind
	// and a secret split by that sequence never rejoins for the redactor.
	s = s.replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, "");
	// Any remaining ESC sequence (charset selects etc.): ESC, intermediates, one final byte.
	s = s.replace(/\x1b[\x20-\x2f]*[\x30-\x7e]/g, "");
	s = s.replace(/\r\n?/g, "\n");
	s = s.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\ufeff\u202a-\u202e\u2066-\u2069]/g, "");
	return s;
}
export function escapeCheckText(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
export function sanitizeCheckOutput(raw: string, redact: (s: string) => string = redactText): { text: string; truncated: boolean } {
	const redacted = redact(normalizeCheckOutput(raw));
	let truncated = false;
	let lines = redacted.split("\n");
	if (lines.length && lines[lines.length - 1] === "") lines = lines.slice(0, -1);
	if (lines.length > 40) { lines = lines.slice(-40); truncated = true; }
	let text = lines.join("\n");
	if (text.length > 4000) { text = text.slice(-4000); truncated = true; }
	return { text: escapeCheckText(text), truncated };
}

// ------------------------------------------------------------------ results / formatting
export interface CheckCommandResult {
	command: string;
	ok: boolean;
	reason: string;
	output?: string;
	/** Exit code when the command ran (null when killed); undefined when it never ran. */
	code?: number | null;
	/** Streams whose head bytes were dropped by the capture cap before any masking: never relay their text. */
	headDropped?: Array<"stdout" | "stderr">;
	/** Per-stream captured text (the combined `output` stays for existing renderers). */
	streams?: { stdout: string; stderr: string };
}
export interface ChecksResult {
	status: "pass" | "fail";
	commands: CheckCommandResult[];
	reason?: string;
	waitedSec?: number;
}
export const harnessErrorResult = (waitedSec?: number): ChecksResult => ({ status: "fail", commands: [], reason: "harness error", waitedSec });

export function checksAttrValue(result: ChecksResult | undefined, hasChecks: boolean, collected: boolean): "pass" | "fail" | "pending" | "none" {
	if (!hasChecks) return "none";
	if (!collected) return "pending";
	if (!result) return "fail";
	return result.status === "pass" ? "pass" : "fail";
}
export function formatChecksSummary(result: ChecksResult | undefined, hasChecks: boolean, collected: boolean): string {
	if (!hasChecks) return "checks: none";
	if (!collected) return "checks: pending";
	if (!result) return "checks: FAIL (harness error)";
	const waited = result.waitedSec ? ` · waited ${result.waitedSec}s` : "";
	if (result.reason) return `checks: FAIL (${result.reason})${waited}`;
	const n = result.commands.length;
	if (result.status === "pass") return `checks: PASS (${n}/${n})${waited}`;
	const k = result.commands.filter((c) => !c.ok).length;
	return `checks: FAIL (${k}/${n} failed)${waited}`;
}

export function formatChecksFailureBlock(result: ChecksResult | undefined, redact: (s: string) => string = redactText): string | undefined {
	if (!result || result.status !== "fail") return undefined;
	const cmds = result.commands;
	if (cmds.length === 0) return undefined;
	interface Prepared { header: string; body: string }
	const prepared: Prepared[] = cmds.map((c) => {
		const header = `- ${c.command}: ${c.reason}`;
		if (c.ok || !c.output) return { header, body: "" };
		const { text, truncated } = sanitizeCheckOutput(c.output, redact);
		const lines = text ? text.split("\n") : [];
		const indented = lines.map((l) => `  ${l}`);
		if (truncated) indented.unshift("  … truncated");
		return { header, body: indented.join("\n") };
	});
	const title = "Checks failed:";
	const LIMIT = 12000;
	const parts: string[] = [title];
	let used = title.length;
	for (let i = 0; i < prepared.length; i++) {
		const p = prepared[i];
		let reserve = 0;
		for (let j = i + 1; j < prepared.length; j++) reserve += 1 + prepared[j].header.length + (prepared[j].body ? 1 + "  … truncated".length : 0);
		const headerCost = 1 + p.header.length;
		let body = p.body;
		if (body && used + headerCost + 1 + body.length + reserve > LIMIT) body = "  … truncated";
		parts.push(p.header);
		used += headerCost;
		if (body) { parts.push(body); used += 1 + body.length; }
	}
	const out = parts.join("\n");
	return out.length <= LIMIT ? out : out.slice(0, LIMIT);
}

// ------------------------------------------------------------------ semaphore (globalThis)
interface CheckWaiter {
	key: string;
	settled: boolean;
	resolve: (waitedMs: number) => void;
	reject: (e: Error) => void;
	enqueuedAt: number;
	timer?: unknown;
	clearTimer?: (h: unknown) => void;
}
interface CheckSemaphoreState {
	active: number;
	queue: CheckWaiter[];
	handles: Map<string, { abort: () => void }>;
	nextExternalId?: number;
	/** On the shared object (not a module variable) so /reload module copies do not stack exit listeners. */
	exitHookInstalled?: boolean;
	exitListener?: () => void;
}
const SEM_KEY = Symbol.for("xiegent.task-checks.v1");
export function getCheckSemaphore(): CheckSemaphoreState {
	const g = globalThis as unknown as Record<symbol, CheckSemaphoreState | undefined>;
	let s = g[SEM_KEY];
	if (!s || typeof s.active !== "number" || !Array.isArray(s.queue) || !(s.handles instanceof Map)) {
		s = { active: 0, queue: [], handles: new Map() };
		g[SEM_KEY] = s;
	}
	return s;
}
export const CHECK_KEY = (id: string, run: number): string => `${id}:${run}`;

function grantNext(state: CheckSemaphoreState, now: () => number): void {
	while (state.active < 2 && state.queue.length) {
		const w = state.queue.shift()!;
		if (w.settled) continue;
		w.settled = true;
		if (w.timer !== undefined) w.clearTimer?.(w.timer);
		state.active++;
		w.resolve(now() - w.enqueuedAt);
	}
}
export interface AcquireOpts {
	waitCapMs?: number;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (h: unknown) => void;
}
export function acquireCheckPermit(key: string, opts: AcquireOpts = {}): Promise<{ release: () => void; waitedMs: number }> {
	const state = getCheckSemaphore();
	const now = opts.now ?? (() => Date.now());
	const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => { const h = setTimeout(fn, ms); (h as unknown as { unref?: () => void }).unref?.(); return h; });
	const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
	const waitCap = opts.waitCapMs ?? 610_000;
	return new Promise((resolveOuter, rejectOuter) => {
		let released = false;
		const wrap = (waitedMs: number) => resolveOuter({
			waitedMs,
			release: () => {
				if (released) return;
				released = true;
				state.active = Math.max(0, state.active - 1);
				grantNext(state, now);
			},
		});
		if (state.active < 2 && state.queue.length === 0) {
			state.active++;
			wrap(0);
			return;
		}
		const w: CheckWaiter = { key, settled: false, resolve: wrap, reject: rejectOuter, enqueuedAt: now(), clearTimer };
		w.timer = setTimer(() => {
			if (w.settled) return;
			w.settled = true;
			const i = state.queue.indexOf(w);
			if (i >= 0) state.queue.splice(i, 1);
			rejectOuter(new Error("semaphore timeout"));
		}, waitCap);
		state.queue.push(w);
	});
}
export function registerCheckAbort(abort: () => void): () => void {
	const state = getCheckSemaphore();
	state.nextExternalId = (state.nextExternalId ?? 0) + 1;
	// Task keys contain a colon; external keys never match a task prefix.
	const key = `external-${state.nextExternalId}`;
	state.handles.set(key, { abort });
	return () => { state.handles.delete(key); };
}
export function abortChecksFor(key: string): void {
	const state = getCheckSemaphore();
	for (const w of [...state.queue]) {
		if (w.key === key && !w.settled) {
			w.settled = true;
			if (w.timer !== undefined) w.clearTimer?.(w.timer);
			state.queue.splice(state.queue.indexOf(w), 1);
			w.reject(new Error("cancelled"));
		}
	}
	const h = state.handles.get(key);
	if (h) { try { h.abort(); } catch { /* gone */ } }
}
export function abortChecksForTask(id: string): void {
	const state = getCheckSemaphore();
	const keys = new Set<string>();
	for (const w of state.queue) if (w.key.startsWith(`${id}:`)) keys.add(w.key);
	for (const k of state.handles.keys()) if (k.startsWith(`${id}:`)) keys.add(k);
	for (const k of keys) abortChecksFor(k);
}
export function abortAllChecks(): void {
	const state = getCheckSemaphore();
	const keys = new Set<string>([...state.queue.map((w) => w.key), ...state.handles.keys()]);
	for (const k of keys) abortChecksFor(k);
}
const EXIT_HOLDER_KEY = Symbol.for("xiegent.task-checks.exit-listener.v1");
function ensureExitHook(): void {
	const state = getCheckSemaphore();
	// The listener function itself lives in its own globalThis holder (separate from the
	// semaphore object, which tests and reloads may reset): if that exact function is already
	// registered, reuse it — never stack another 'exit' listener.
	const g = globalThis as unknown as Record<symbol, { fn?: () => void } | undefined>;
	const holder = (g[EXIT_HOLDER_KEY] ??= {});
	try {
		if (holder.fn && process.listeners("exit").includes(holder.fn)) {
			state.exitHookInstalled = true;
			state.exitListener = holder.fn;
			return;
		}
		if (holder.fn) process.removeListener("exit", holder.fn);
		const fn = (): void => abortAllChecks();
		holder.fn = fn;
		state.exitHookInstalled = true;
		state.exitListener = fn;
		process.on("exit", fn);
	} catch { /* no hooks */ }
}

// ------------------------------------------------------------------ runner
export interface RunTaskChecksArgs {
	checks: string[];
	cwd: string;
	taskId: string;
	run: number;
	/** External abort (tool signal, session shutdown): wired to this run's controller and its semaphore waiter. */
	signal?: AbortSignal;
	roots?: string[];
	extraRoots?: string[];
	isStale?: () => boolean;
	/** Only inferred commands depend on the project's continued approval. */
	isAuthorized?: () => boolean;
	resolveDeps?: ResolveDeps;
	env?: NodeJS.ProcessEnv;
	spawnFn?: typeof spawn;
	killTree?: (child: ChildProcess) => Promise<void>;
	perCommandMs?: number;
	totalMs?: number;
	execCapMs?: number;
	waitCapMs?: number;
	pipeWaitMs?: number;
	killSettleMs?: number;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (h: unknown) => void;
	acquire?: typeof acquireCheckPermit;
	executeOverride?: () => Promise<ChecksResult>;
	/** Per-stream capture budget in bytes (default 1 MiB); a test seam for the cap. */
	captureCapBytes?: number;
}

interface TimerFns { setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (h: unknown) => void }
const timersOf = (args: RunTaskChecksArgs): TimerFns => ({
	setTimer: args.setTimer ?? ((fn: () => void, ms: number) => { const h = setTimeout(fn, ms); (h as unknown as { unref?: () => void }).unref?.(); return h; }),
	clearTimer: args.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)),
});
function settleWithin(p: Promise<unknown>, ms: number, timers?: TimerFns): Promise<void> {
	const setT = timers?.setTimer ?? ((fn: () => void, m: number) => { const h = setTimeout(fn, m); (h as unknown as { unref?: () => void }).unref?.(); return h; });
	const clearT = timers?.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
	return new Promise((resolve) => {
		const t = setT(resolve, ms);
		void Promise.resolve(p).then(() => { clearT(t); resolve(); }, () => { clearT(t); resolve(); });
	});
}

async function boundedKill(child: ChildProcess, args: RunTaskChecksArgs): Promise<void> {
	const kill = args.killTree ?? ((c: ChildProcess) => killCheckTree(c));
	// Start the kill synchronously: from a process 'exit' listener only synchronous work runs,
	// so deferring through a microtask would never kill anything. killCheckTree spawns taskkill
	// / signals the group synchronously and only its waiting is async.
	let p: Promise<void>;
	try { p = Promise.resolve(kill(child)); } catch { return; }
	await settleWithin(p, args.killSettleMs ?? 2000, timersOf(args));
}

interface OneResult { reason: string; ok: boolean; output: string; code?: number | null; headDropped?: Array<"stdout" | "stderr">; streams?: { stdout: string; stderr: string } }

function runOne(exe: string, argv: string[], cwd: string, timeoutMs: number, args: RunTaskChecksArgs, signal: AbortSignal, filteredDirs: string[]): Promise<OneResult> {
	const plat = args.resolveDeps?.platform ?? process.platform;
	const env = buildCheckEnv(args.env ?? process.env, filteredDirs, args.resolveDeps?.platform);
	const spawnFn = args.spawnFn ?? spawn;
	const pipeWait = args.pipeWaitMs ?? 2000;
	const timers = timersOf(args);
	return new Promise((resolve) => {
		let child: ChildProcess;
		try {
			child = spawnFn(exe, argv, {
				shell: false, cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
				detached: plat !== "win32",
			});
		} catch (e) {
			const code = (e as { code?: unknown })?.code;
			resolve({ ok: false, reason: `spawn failed (${typeof code === "string" ? code : "error"})`, output: "" });
			return;
		}
		// Per-stream capture budget in BYTES (spec: 1 MiB per stream), segments kept in arrival
		// order across both streams. Overflow drops the front of that stream only.
		const capBytes = args.captureCapBytes ?? 1024 * 1024;
		interface Seg { stream: "o" | "e"; text: string; bytes: number }
		const segs: Seg[] = [];
		const streamBytes: Record<"o" | "e", number> = { o: 0, e: 0 };
		const dropFrontBytes = (text: string, n: number): string => {
			let buf: Buffer = Buffer.from(text, "utf8").subarray(n);
			while (buf.length && buf[0] >= 0x80 && buf[0] < 0xc0) buf = buf.subarray(1); // never split a multibyte char
			return buf.toString("utf8");
		};
		const dropped = new Set<"o" | "e">();
		const appendTo = (stream: "o" | "e") => (chunk: unknown): void => {
			const text = typeof chunk === "string" ? chunk : String(chunk);
			if (!text) return;
			const bytes = Buffer.byteLength(text, "utf8");
			segs.push({ stream, text, bytes });
			streamBytes[stream] += bytes;
			while (streamBytes[stream] > capBytes) {
				dropped.add(stream);
				const idx = segs.findIndex((s) => s.stream === stream);
				if (idx < 0) break;
				const seg = segs[idx];
				const excess = streamBytes[stream] - capBytes;
				if (seg.bytes <= excess) { streamBytes[stream] -= seg.bytes; segs.splice(idx, 1); }
				else { seg.text = dropFrontBytes(seg.text, excess); const kept = Buffer.byteLength(seg.text, "utf8"); streamBytes[stream] -= seg.bytes - kept; seg.bytes = kept; }
			}
		};
		const outputText = (): string => segs.map((s) => s.text).join("");
		const extras = (): Pick<OneResult, "headDropped" | "streams"> => ({
			headDropped: [...dropped].map((s) => (s === "o" ? "stdout" : "stderr")),
			streams: { stdout: segs.filter((s) => s.stream === "o").map((s) => s.text).join(""), stderr: segs.filter((s) => s.stream === "e").map((s) => s.text).join("") },
		});
		const so = child.stdout as unknown as { setEncoding?: (e: string) => void; on?: (ev: string, fn: (c: unknown) => void) => void } | null;
		const se = child.stderr as unknown as typeof so;
		try { so?.setEncoding?.("utf8"); } catch { /* fake */ }
		try { se?.setEncoding?.("utf8"); } catch { /* fake */ }
		so?.on?.("data", appendTo("o"));
		se?.on?.("data", appendTo("e"));

		let settled = false;
		let exitSeen = false;
		let pipeTimer: unknown;
		let timeoutTimer: unknown;
		const finish = (r: OneResult, killAfter: boolean): void => {
			if (settled) return;
			settled = true;
			if (pipeTimer !== undefined) timers.clearTimer(pipeTimer);
			if (timeoutTimer !== undefined) timers.clearTimer(timeoutTimer);
			signal.removeEventListener?.("abort", onAbort);
			if (killAfter) void boundedKill(child, args).then(() => resolve(r));
			else resolve(r);
		};
		const finishFromExit = (code: number | null): void => {
			const output = outputText();
			const r: OneResult = code === 0 ? { ok: true, reason: "exit 0", output, code, ...extras() } : code === null ? { ok: false, reason: "killed", output, code, ...extras() } : { ok: false, reason: `exit ${code}`, output, code, ...extras() };
			finish(r, plat !== "win32");
		};
		const onAbort = (): void => finish({ ok: false, reason: "cancelled", output: outputText(), ...extras() }, true);
		if (signal.aborted) { onAbort(); return; }
		signal.addEventListener?.("abort", onAbort);
		timeoutTimer = timers.setTimer(() => finish({ ok: false, reason: "timed out", output: outputText(), ...extras() }, true), timeoutMs);
		child.on("error", (e: Error & { code?: unknown }) => {
			finish({ ok: false, reason: `spawn failed (${typeof e?.code === "string" ? e.code : "error"})`, output: outputText(), ...extras() }, false);
		});
		child.on("exit", (code: number | null) => {
			if (exitSeen) return;
			exitSeen = true;
			pipeTimer = timers.setTimer(() => finishFromExit(code), pipeWait);
			child.on("close", () => finishFromExit(code));
		});
	});
}

function manifestOk(argv0: string, argv: string[], cwd: string): boolean {
	const isPytest = argv0 === "pytest" || ((argv0 === "python" || argv0 === "python3") && argv[1] === "-m" && argv[2] === "pytest");
	if (argv0 === "npm") return fs.existsSync(path.join(cwd, "package.json"));
	if (isPytest) return ["pytest.ini", "pyproject.toml", "setup.cfg", "tox.ini"].some((f) => fs.existsSync(path.join(cwd, f)));
	return true;
}

async function executeCommands(args: RunTaskChecksArgs, signal: AbortSignal): Promise<ChecksResult> {
	const now = args.now ?? (() => Date.now());
	const perCommand = args.perCommandMs ?? 300_000;
	const total = args.totalMs ?? 600_000;
	const deadline = now() + total;
	const commands: CheckCommandResult[] = [];
	const realFn = args.resolveDeps?.realpathNative ?? ((p: string) => fs.realpathSync.native(p));
	// Roots/extraRoots are native realpaths computed ONCE at call time / worktree creation and
	// stored (loadCheckRoots, the registration in index). They are compared as stored strings
	// here — re-realpathing them at execution would let a child that replaces its worktree
	// directory with a link to an outside directory move the boundary with it. Only the cwd is
	// realpath'd at execution (once per command, reused for boundary/manifest/resolution/spawn).
	const roots = [...(args.roots ?? []), ...(args.extraRoots ?? [])];
	let totalExceeded = false;
	for (const raw of args.checks) {
		if (signal.aborted || args.isStale?.()) return { status: "fail", commands, reason: "cancelled" };
		if (totalExceeded || now() >= deadline) {
			totalExceeded = true;
			commands.push({ command: raw, ok: false, reason: "not run (total time limit)" });
			continue;
		}
		const v = validateCheck(raw);
		if (!v.ok) { commands.push({ command: raw, ok: false, reason: v.reason }); continue; }
		// Existence/type first: a deleted cwd (or a file, ENOTDIR) is "cwd missing", never a
		// boundary verdict — realpath of a gone directory would fail the inside test instead.
		let isDir = false;
		try { isDir = fs.statSync(args.cwd).isDirectory(); } catch { isDir = false; }
		if (!isDir) { commands.push({ command: raw, ok: false, reason: "cwd missing" }); continue; }
		const cwdReal = tryReal(realFn, args.cwd);
		if (cwdReal === undefined) { commands.push({ command: raw, ok: false, reason: "cwd missing" }); continue; }
		if ((args.roots !== undefined || args.extraRoots !== undefined) && !roots.some((r) => isInsidePath(cwdReal, r, args.resolveDeps?.platform))) {
			commands.push({ command: raw, ok: false, reason: "cwd outside the repository" });
			continue;
		}
		if (!manifestOk(v.argv[0], v.argv, cwdReal)) {
			commands.push({ command: raw, ok: false, reason: "no manifest in cwd" });
			continue;
		}
		if (v.argv[1] === "-m" && v.argv[2] === "unittest") {
			// unittest reads a missing folder as the name of a module to import.
			const folder = tryReal(realFn, path.join(cwdReal, v.argv[5]));
			if (folder === undefined || !isInsidePath(folder, cwdReal, args.resolveDeps?.platform) || fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true) {
				commands.push({ command: raw, ok: false, reason: "test folder not found in cwd" });
				continue;
			}
		}
		const res = resolveCheckCommand(v.argv, cwdReal, args.resolveDeps ?? {});
		if (!res.ok) { commands.push({ command: raw, ok: false, reason: res.reason }); continue; }
		const remaining = deadline - now();
		if (remaining <= 0) { totalExceeded = true; commands.push({ command: raw, ok: false, reason: "not run (total time limit)" }); continue; }
		// Includes time spent waiting for a permit or a previous check. A cancellation is
		// terminal for auto-review: it must not ask the child to fix a permissions decision.
		if (args.isAuthorized && !args.isAuthorized()) {
			commands.push({ command: raw, ok: false, reason: "not run (project trust revoked)" });
			return { status: "fail", commands, reason: "cancelled" };
		}
		const one = await runOne(res.exe, res.args, cwdReal, Math.min(perCommand, remaining), args, signal, res.filteredPathDirs);
		if (signal.aborted || args.isStale?.()) {
			commands.push({ command: raw, ok: false, reason: one.reason === "cancelled" ? "cancelled" : one.reason, output: one.output, code: one.code, headDropped: one.headDropped, streams: one.streams });
			return { status: "fail", commands, reason: "cancelled" };
		}
		commands.push({ command: raw, ok: one.ok, reason: one.reason, output: one.output, code: one.code, headDropped: one.headDropped, streams: one.streams });
	}
	const pass = commands.length > 0 && commands.every((c) => c.ok);
	return { status: pass ? "pass" : "fail", commands };
}

export async function runTaskChecks(args: RunTaskChecksArgs): Promise<ChecksResult> {
	ensureExitHook();
	// Already aborted: cancelled at once, without touching the semaphore queue or handles.
	if (args.signal?.aborted) return { status: "fail", commands: [], reason: "cancelled" };
	const key = CHECK_KEY(args.taskId, args.run);
	const controller = new AbortController();
	const state = getCheckSemaphore();
	state.handles.set(key, { abort: () => controller.abort() });
	// An external signal (tool abort, session shutdown) removes this run's waiter and aborts
	// its running process through the same handle path as reopen/cancel.
	const onExternalAbort = (): void => abortChecksFor(key);
	if (args.signal?.aborted) controller.abort();
	else args.signal?.addEventListener?.("abort", onExternalAbort, { once: true });
	const acquire = args.acquire ?? acquireCheckPermit;
	let permit: { release: () => void; waitedMs: number };
	try {
		permit = await acquire(key, { waitCapMs: args.waitCapMs ?? 610_000, now: args.now, setTimer: args.setTimer, clearTimer: args.clearTimer });
	} catch (e) {
		args.signal?.removeEventListener?.("abort", onExternalAbort);
		state.handles.delete(key);
		if (e instanceof Error && e.message === "semaphore timeout") return { status: "fail", commands: [], reason: "semaphore timeout" };
		return { status: "fail", commands: [], reason: "cancelled" };
	}
	const waitedSec = permit.waitedMs > 0 ? Math.round(permit.waitedMs / 1000) : 0;
	const execCap = args.execCapMs ?? 610_000;
	const timers = timersOf(args);
	let watchdog: unknown;
	try {
		const work = args.executeOverride ? args.executeOverride() : executeCommands(args, controller.signal);
		const capped = new Promise<ChecksResult>((resolve) => {
			watchdog = timers.setTimer(() => { controller.abort(); resolve(harnessErrorResult()); }, execCap);
			void Promise.resolve(work).then(resolve, () => resolve(harnessErrorResult()));
		});
		const result = await capped;
		if (result.reason === "cancelled") return { ...result, waitedSec: waitedSec || undefined };
		return waitedSec ? { ...result, waitedSec } : result;
	} catch {
		return harnessErrorResult(waitedSec || undefined);
	} finally {
		if (watchdog !== undefined) timers.clearTimer(watchdog);
		args.signal?.removeEventListener?.("abort", onExternalAbort);
		state.handles.delete(key);
		permit.release();
	}
}

export const checksPromptBlock = (checks: string[]): string =>
	`<checks>\nWhen you finish, the harness runs these commands in your working directory and reports the result to the lead:\n${checks.map((c) => `- ${c}`).join("\n")}\nRun them yourself before you report.\n</checks>`;
