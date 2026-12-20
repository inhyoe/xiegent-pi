/**
 * Pure logic of the parallel-first gate (specs/2026-10-13-parallel-gate-design.md, G1).
 * No pi imports: node tests import this file directly. The extension wrapper in
 * index.ts keeps the mutable GateState and calls gateToolCall for the lead only.
 */
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
	closeBacktick,
	findHeredocBodySubstitutions,
	findHeredocMarkers,
	findHeredocRanges,
	findSubstitutions,
	matchCloseParen,
	parseBash,
	splitSegments,
	tokenizeWords,
} from "../../shared/bash-parse.ts";
import type { BashSegment, BashWord, WordToken } from "../../shared/bash-parse.ts";
import { parseGitInvocation } from "../../shared/git-invocation.ts";
import { baseName, commandIndex, isPipeBefore, reinterpCodes } from "../../shared/bash-analyze.ts";

/** Role of one plan part. */
export type PlanRole = "lead" | "backend" | "frontend" | "designer" | "devops" | "qa" | "reviewer" | "explore" | "librarian" | "security-reviewer" | "planner" | "debugger";

/** One unit of work: who does it, which files it touches, and what it waits for. */
export interface PlanPart {
	id: string;
	role: PlanRole;
	summary: string;
	files: string[];
	dependsOn: string[];
}

/** Validated plan plus the optional reason the work cannot be split. */
export interface ParallelPlan {
	parts: PlanPart[];
	serialReason?: string;
	createdAt: string;
}

/** Mutable gate memory: the current plan and the parts already dispatched. */
export interface GateState {
	plan: ParallelPlan | null;
	dispatched: string[];
}

/** Why a command is not read-only (docs/specs/2026-11-18-gate-block-reasons-design.md R1); wording only, never a second verdict. */
export type ReasonCode =
	| "line-continuation"
	| "shell-form-unproven"
	| "output-redirection"
	| "assign-expansion"
	| "substitution"
	| "non-static-arg"
	| "assignment"
	| "wrapper"
	| "printf-v"
	| "env-command"
	| "find-write"
	| "xargs"
	| "awk"
	| "sed-write"
	| "tool-subcommand"
	| "ssh-form"
	| "adb"
	| "git-list-form"
	| "not-listed";

/** The read-only verdict, with the reason code when the command is rejected. */
export type ReadOnlyVerdict = { readOnly: true } | { readOnly: false; reason: ReasonCode };

/** First rejection reason of the verdict now running. The judgment is synchronous and never awaits, and readOnlyVerdict saves and restores this around each run, so a nested verdict cannot leak into an outer one. */
let reasonSink: { reason?: ReasonCode } | null = null;

/** Records `reason` (the first one recorded wins) and returns false: the shape of every rejection point. */
function deny(reason: ReasonCode): false {
	if (reasonSink !== null && reasonSink.reason === undefined) reasonSink.reason = reason;
	return false;
}

/** Like deny, but replaces the recorded reason: a branch that recurses into a substitution body names the substitution, not the inner command. */
function denyAs(reason: ReasonCode): false {
	if (reasonSink !== null) reasonSink.reason = reason;
	return false;
}

/** Returns `ok`, recording `reason` (first one wins) when it is false. */
function checked(ok: boolean, reason: ReasonCode): boolean {
	return ok || deny(reason);
}

/** At most this many non-.md files may stay with lead parts; the rest must be delegated. */
export const LEAD_FILE_LIMIT = 3;

/** Reason a 4th distinct non-.md file is blocked in light mode (R3). */
export const LIGHT_LIMIT_REASON = "Light-mode limit exceeded (3 non-.md files): call parallel_plan first";

/** Roles that implement (write files) and therefore must be dispatched, not done by the lead. */
export const IMPLEMENTER_ROLES: PlanRole[] = ["backend", "frontend", "designer", "planner", "devops", "qa"];

/** Roles whose plan-free delegation is limited to one item; devops and qa items never need a plan. */
const PLAN_REQUIRING_ROLES: PlanRole[] = ["backend", "frontend", "designer", "planner"];

/** Roles that must name at least one file: devops and qa parts may only run commands or checks. */
const FILE_REQUIRING_ROLES: PlanRole[] = ["backend", "frontend", "designer", "planner"];

/** Part ids: 1-3 letters, digits, an optional trailing lowercase letter (P1, p1, R1, F2a). Compared case-insensitively. */
const PART_ID_PATTERN = /^[A-Za-z]{1,3}\d+[a-z]?$/;

/** Case-insensitive comparison key for part ids. */
function partKey(id: string): string {
	return id.toLowerCase();
}

const ALL_ROLES: PlanRole[] = ["lead", "backend", "frontend", "designer", "devops", "qa", "reviewer", "explore", "librarian", "security-reviewer", "planner", "debugger"];

/** Fresh gate memory with no plan and nothing dispatched. */
export function emptyGateState(): GateState {
	return { plan: null, dispatched: [] };
}

type ValidateOk = { ok: true; plan: ParallelPlan };
type ValidateErr = { ok: false; error: string };

/**
 * Validates a parallel_plan call. Normalizes the input (trims strings, defaults
 * files and dependsOn to []) and stamps createdAt from now. Every failure is one
 * English sentence naming the problem.
 */
export function validatePlan(input: unknown, now: Date): ValidateOk | ValidateErr {
	const fail = (error: string): ValidateErr => ({ ok: false, error });
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return fail("Plan must be an object with 1 to 8 parts.");
	}
	const rec = input as Record<string, unknown>;
	const partsInput = rec.parts;
	if (!Array.isArray(partsInput) || partsInput.length < 1 || partsInput.length > 8) {
		return fail("Plan must list 1 to 8 parts.");
	}
	const ids = new Set<string>();
	const parts: PlanPart[] = [];
	for (let i = 0; i < partsInput.length; i++) {
		const raw = partsInput[i];
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return fail(`Part ${i + 1} must be an object with id, role, and summary.`);
		}
		const r = raw as Record<string, unknown>;
		const id = typeof r.id === "string" ? r.id.trim() : "";
		if (!PART_ID_PATTERN.test(id)) {
			return fail(`Part ${i + 1} has an invalid id ${JSON.stringify(r.id) ?? "missing"}: ids must look like P1, R2, or F3a.`);
		}
		if (ids.has(partKey(id))) return fail(`Duplicate part id "${id}": each part id must be unique.`);
		ids.add(partKey(id));
		const role = typeof r.role === "string" ? r.role.trim() : "";
		if (!(ALL_ROLES as string[]).includes(role)) {
			return fail(`Part "${id}" has an unknown role ${JSON.stringify(r.role) ?? "missing"}.`);
		}
		const summary = typeof r.summary === "string" ? r.summary.trim() : "";
		if (summary === "") return fail(`Part "${id}" needs a non-empty summary.`);
		let files: string[];
		if (r.files === undefined) {
			files = [];
		} else if (!Array.isArray(r.files) || r.files.some((f) => typeof f !== "string")) {
			return fail(`Part "${id}" has files that must be a list of path strings.`);
		} else {
			files = (r.files as string[]).map((f) => f.trim()).filter((f) => f !== "");
		}
		let dependsOn: string[];
		if (r.dependsOn === undefined) {
			dependsOn = [];
		} else if (!Array.isArray(r.dependsOn) || r.dependsOn.some((d) => typeof d !== "string")) {
			return fail(`Part "${id}" has dependsOn that must be a list of part ids.`);
		} else {
			dependsOn = (r.dependsOn as string[]).map((d) => d.trim()).filter((d) => d !== "");
		}
		parts.push({ id, role: role as PlanRole, summary, files, dependsOn });
	}
	for (const p of parts) {
		if ((FILE_REQUIRING_ROLES as string[]).includes(p.role) && p.files.length === 0) {
			return fail(`Part "${p.id}" is a ${p.role} part and needs at least one file.`);
		}
		for (const dep of p.dependsOn) {
			if (partKey(dep) === partKey(p.id)) return fail(`Part "${p.id}" cannot depend on itself.`);
			if (!ids.has(partKey(dep))) return fail(`Part "${p.id}" depends on unknown part "${dep}".`);
		}
	}
	const displayId = new Map(parts.map((p) => [partKey(p.id), p.id]));
	const edges = new Map(parts.map((p) => [partKey(p.id), p.dependsOn.map(partKey)]));
	const color = new Map<string, number>();
	let cycleId = "";
	const visit = (id: string): boolean => {
		color.set(id, 1);
		for (const dep of edges.get(id) ?? []) {
			const c = color.get(dep) ?? 0;
			if (c === 1) {
				cycleId = dep;
				return true;
			}
			if (c === 0 && visit(dep)) return true;
		}
		color.set(id, 2);
		return false;
	};
	for (const p of parts) {
		if ((color.get(partKey(p.id)) ?? 0) === 0 && visit(partKey(p.id))) break;
	}
	if (cycleId !== "") return fail(`Plan has a dependency cycle involving "${displayId.get(cycleId) ?? cycleId}".`);
	const leadFiles = parts
		.filter((p) => p.role === "lead")
		.reduce((n, p) => n + p.files.filter((f) => !f.endsWith(".md")).length, 0);
	if (leadFiles > LEAD_FILE_LIMIT) {
		return fail(`Lead parts use ${leadFiles} non-doc files, above the limit of ${LEAD_FILE_LIMIT}: delegate the rest to implementer roles.`);
	}
	const sr = rec.serialReason;
	let serialReason = "";
	if (sr !== undefined && sr !== null) {
		if (typeof sr !== "string") return fail("Serial reason must be a string.");
		serialReason = sr.trim();
	}
	const plan: ParallelPlan = { parts, createdAt: now.toISOString() };
	if (serialReason !== "") {
		plan.serialReason = serialReason;
	}
	return { ok: true, plan };
}

/** Command words (basename) that never change files, whatever their arguments. sleep stays here: it never changes files, and polling detection belongs to another hook. */
const READONLY_WORDS = new Set([
	"ls", "cat", "head", "tail", "wc", "grep", "egrep",
	"stat", "du", "df", "pwd", "echo", "printf", "which", "type", "where",
	"whoami", "id", "uname", "cut",
	"tr", "column", "nl", "diff", "cmp", "comm", "jq", "basename",
	"dirname", "realpath", "readlink", "sha256sum", "sha1sum", "md5sum",
	"od", "strings", "base64", "test", "[", "true", "false",
	"sleep", "cd", "export", "free", "ps", "pgrep", "nproc", "uptime",
	"env", "printenv",
	// Plain query tools and shell builtins with no file-writing mode: VM
	// stats, DNS, number sequences, loop control, text merge and wrap,
	// logged-in users. (ffprobe, lsof, read and memory_pressure have
	// argument-dependent write/state effects and are judged by handlers.)
	"vm_stat", "dig", "seq",
	"break", "continue", "paste", "fold", "who",
]);

/** Command words that run another command (sudo, shells, eval, ...). Reason codes only: none is allowlisted, so the verdict is false either way; the set only decides wrapper vs not-listed. */
const WRAPPER_WORDS = new Set(["sudo", "doas", "su", "eval", "bash", "sh", "zsh", "dash", "ksh", "fish", "nohup", "timeout"]);

/** git subcommands that only read, with any arguments. */
const GIT_READONLY = new Set([
	"status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree",
	"blame", "grep", "describe", "shortlog", "cat-file", "merge-base",
	"name-rev", "count-objects", "check-ignore", "whatchanged",
	"rev-list", "for-each-ref",
]);

/** git subcommands allowed only in list/get forms. */
const GIT_LIST_ONLY = new Set(["branch", "tag", "remote", "stash", "worktree"]);

/** Arguments allowed after a list-only git subcommand. */
const GIT_LIST_FLAGS = new Set([
	"-a", "-r", "-v", "-l", "--list", "--show-current", "--contains",
	"--get", "--get-all", "list",
]);

/** find primaries that write. */
const FIND_WRITERS = new Set([
	"-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls",
]);

/** True when every unquoted output redirection in core targets a sink (/dev/null, /dev/stdout, /dev/stderr) or duplicates a file descriptor (operator ending in `&` with a numeric or `-` target, e.g. `2>&1`, `>&2`, `>&-`). Input redirection and heredoc markers are fine. Expansions are skipped so a `>` inside them never counts, but a redirect target containing `$` or a backtick (or left empty) cannot be proven safe and fails. A bare `&1`/`&2` filename target (even quoted or escaped) is not a sink and fails. */
function hasAllowedRedirectionsOnly(core: string): boolean {
	for (const seg of parseBash(core)) {
		// `>(...)` bodies are never recursed by the caller (findSubstitutions
		// covers only `$(...)`, backticks and `<(...)`); the old scan failed
		// them via the empty target of `>(`. Keep that fail-closed behavior.
		if (seg.substitutions.length > 0) return false;
		for (const r of seg.redirects) {
			if (!r.op.includes(">")) continue;
			const t = r.target;
			if (t === "") return false;
			if (r.op.endsWith("&") && /^(?:[0-9]+|-)$/.test(t)) continue;
			if (t.includes("$") || t.includes("`")) return false;
			if (t === "/dev/null" || t.startsWith("/dev/null/") || t === "/dev/stdout" || t === "/dev/stderr") {
				continue;
			}
			return false;
		}
	}
	return true;
}

/** True when find is called without a writing primary. */
function findArgsReadOnly(args: string[]): boolean {
	return !args.some((a) => FIND_WRITERS.has(a));
}

/**
 * `s` + delimiter + regex + delimiter + replacement + delimiter + flags ending in w/W/e. A backslash is
 * consumed only by the `\\[\s\S]` escape pair (the plain-char alternative excludes it), so every position
 * has one way to match and a failed match backtracks linearly; letting both alternatives take a backslash
 * made it exponential in the number of `\x` pairs (ReDoS).
 */
const SED_S_WRITE_RE = /s([\s\S])(?:\\[\s\S]|(?![\\]|\1)[\s\S])*?\1(?:\\[\s\S]|(?![\\]|\1)[\s\S])*?\1[0-9a-zA-Z]*[wWe]/;

/**
 * A w/W/e command after optional addresses at the start of a command position (script start, `;`, `{`,
 * newline, `}`). The address loop alternatives start with disjoint characters (digit, `$`, `/`, or
 * whitespace/`,~+!`), a `/re/` body takes a backslash only as an escape pair, and the loop already accepts
 * whitespace so no `\s*` follows it (that overlap multiplied the ways to split a whitespace run). A custom
 * delimiter address (`\%re%`) takes the rest of the line once, at the end, instead of inside the loop.
 * The address flags `I` and `M` may follow the closing slash (`/x/Iw out` is a write).
 */
const SED_ADDR_WRITE_RE = /(^|[;{\n}])(?:\d|\$|\/(?:\\[\s\S]|[^\/\n\\])*\/[IM]*|[\s,~+!])*?(?:\\[^\w\s][^\n]*)?[wWe](?:\s|$|;|\})/;

/** True when a sed script runs a w/W/e command or carries a w/W/e flag on s. */
function sedScriptWrites(script: string): boolean {
	return SED_S_WRITE_RE.test(script) || SED_ADDR_WRITE_RE.test(script);
}

/** True when sed has no --in-place, no option cluster containing i, no -f script file, and no w/W/e command or e flag in its script. */
function sedArgsReadOnly(rest: WordToken[]): boolean {
	const scripts: string[] = [];
	const positional: string[] = [];
	let sawExpr = false;
	for (let i = 0; i < rest.length; i++) {
		const t = rest[i].text;
		if (t === "--") {
			for (let j = i + 1; j < rest.length; j++) positional.push(rest[j].text);
			break;
		}
		if (t === "--in-place" || t.startsWith("--in-place=")) return false;
		if (t === "-e") {
			sawExpr = true;
			i++;
			if (i >= rest.length) return false;
			scripts.push(rest[i].text);
			continue;
		}
		if (t === "-f") return false;
		if (t === "--expression") {
			sawExpr = true;
			i++;
			if (i >= rest.length) return false;
			scripts.push(rest[i].text);
			continue;
		}
		if (t.startsWith("--expression=")) {
			sawExpr = true;
			scripts.push(t.slice("--expression=".length));
			continue;
		}
		if (t === "--file" || t.startsWith("--file")) return false;
		if (t.startsWith("--")) continue;
		if (t.startsWith("-") && t.length > 1) {
			const cluster = t.slice(1);
			if (cluster.includes("i")) return false;
			if (cluster.includes("f")) return false;
			const eIdx = cluster.indexOf("e");
			if (eIdx === 0) {
				sawExpr = true;
				scripts.push(cluster.slice(1));
			} else if (eIdx > 0) {
				sawExpr = true;
				i++;
				if (i >= rest.length) return false;
				scripts.push(rest[i].text);
			}
			continue;
		}
		positional.push(t);
	}
	const candidates = sawExpr ? scripts : positional.length > 0 ? [positional[0]] : [];
	return !candidates.some((s) => sedScriptWrites(s));
}

/** True when every inline awk program is visible and contains none of `>`, `|`, `@`, or the words `system`, `getline`, `close`, `fflush`. */
function awkArgsReadOnly(args: string[]): boolean {
	const progs: string[] = [];
	let sawSource = false;
	let i = 0;
	for (; i < args.length; i++) {
		const t = args[i];
		if (t === "--") {
			i++;
			break;
		}
		if (t === "-f" || t === "--file" || t.startsWith("--file=")) return false;
		if (t === "-E" || t.startsWith("-E") || t === "--exec" || t.startsWith("--exec=")) return false;
		if (t === "-i" || t.startsWith("-i") || t === "--include" || t.startsWith("--include=")) return false;
		if (t === "-F" || t === "-v" || t === "--field-separator" || t === "--assign") {
			if (i + 1 >= args.length) return false;
			i++;
			continue;
		}
		if (t.startsWith("--source=")) {
			sawSource = true;
			progs.push(t.slice("--source=".length));
			continue;
		}
		if (t === "--source") {
			if (i + 1 >= args.length) return false;
			sawSource = true;
			progs.push(args[++i]);
			continue;
		}
		if (t.startsWith("--field-separator=") || t.startsWith("--assign=")) continue;
		if (t.startsWith("-F") || t.startsWith("-v")) continue;
		if (t.startsWith("--") || (t.startsWith("-") && t.length > 1)) return false;
		if (t === "-") continue;
		break;
	}
	if (!sawSource) {
		if (i >= args.length) return false;
		progs.push(args[i]);
	}
	return progs.length > 0 && !progs.some((p) => awkProgramWrites(p));
}

/** True when an awk program contains `>`, `|`, `@`, or any of `system`, `getline`, `close`, `fflush` (whole word, case-sensitive), without parsing awk strings or regexes. */
function awkProgramWrites(prog: string): boolean {
	return prog.includes(">") || prog.includes("|") || prog.includes("@") || /\b(?:system|getline|close|fflush)\b/.test(prog);
}

/** The only xargs targets: programs with no local write/exec mode, to which runtime stdin only appends words (Requirement 11). */
const XARGS_TARGETS = new Set(["cat", "wc", "echo"]);

/** True when the command xargs runs can neither write nor execute (Requirement 11): bare `xargs` echoing stdin, or `[options] [target]` where every option is `-0`, `-r`, `-t`, a single-dash `0rt` cluster, or the `--` delimiter once, and the only target is a bare unquoted `cat`, `wc` or `echo`. Any value-taking option, replacement mode, wrapper or nested target fails, as does any fixed argument after the target — except after `wc`, whose fixed words may be count flags only (`-[lwcmL]+`, unquoted with no escape or substitution): wc has no write or exec mode, so they only choose what is counted. */
function xargsArgsReadOnly(rest: SpelledWord[]): boolean {
	let i = 0;
	while (i < rest.length) {
		const w = rest[i];
		if (w.quoted || w.raw !== w.text) return false;
		if (w.text === "--") {
			i++;
			break;
		}
		if (isShortBundle(w.text)) {
			if (!/^[0rt]+$/.test(w.text.slice(1))) return false;
			i++;
			continue;
		}
		break;
	}
	if (i === rest.length) return true;
	if (!commandWordIsBare(rest, i) || !XARGS_TARGETS.has(rest[i].text)) return false;
	if (i + 1 === rest.length) return true;
	if (rest[i].text !== "wc") return false;
	return rest.slice(i + 1).every((w) => !w.quoted && w.raw === w.text && /^-[lwcmL]+$/.test(w.text));
}

/**
 * Option part of a word before `=`, and true when it is a prefix of `full`
 * that is at least `minLength` characters long (Requirement 5, C6): GNU
 * abbreviation turns `--comp`/`--co` into the dangerous `--compress-program`.
 */
function isOptionPrefix(part: string, full: string, minLength: number): boolean {
	return part.length >= minLength && part.length <= full.length && full.startsWith(part);
}

/** True when a word is a single-dash short option bundle (`-x`, `-zs`); `-` alone and `--long` are not. */
function isShortBundle(t: string): boolean {
	return t.startsWith("-") && !t.startsWith("--") && t.length > 1;
}

/** Option part of a word, before any `=` (Requirement 5): `--compile=x` reads as `--compile`. */
function optionPart(t: string): string {
	const eq = t.indexOf("=");
	return eq === -1 ? t : t.slice(0, eq);
}

/**
 * True when sort writes nowhere: no -o/--output with a file target (- and
 * /dev/null stay read-only) and no --compress-program (C6), which runs a
 * program named in its argument, in full or by GNU abbreviation (`--co`).
 */
function sortArgsReadOnly(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (t === "--") continue;
		if (isOptionPrefix(optionPart(t), "--compress-program", 4)) return false;
		if (t === "-o" || t === "--output") {
			const v = args[i + 1];
			if (v !== "-" && v !== "/dev/null") return false;
			i++;
			continue;
		}
		if (t.startsWith("--output=")) {
			const v = t.slice("--output=".length);
			if (v !== "-" && v !== "/dev/null") return false;
			continue;
		}
		if (t.startsWith("-") && !t.startsWith("--") && t.length > 1 && t.includes("o")) {
			const idx = t.indexOf("o");
			let v: string | undefined;
			if (idx + 1 < t.length) {
				v = t.slice(idx + 1);
			} else {
				v = args[i + 1];
				if (v !== "-" && v !== "/dev/null") return false;
				i++;
				continue;
			}
			if (v !== "-" && v !== "/dev/null") return false;
			continue;
		}
	}
	return true;
}

/**
 * True when file only identifies files (Requirement 5, C6): `-C` compiles a
 * magic file and `--compile` does the same in long form (at least 4
 * characters of the prefix). `-C` is matched wherever it sits in a short
 * bundle, including an attached value such as `-zC`.
 */
function fileArgsReadOnly(args: string[]): boolean {
	for (const t of args) {
		if (isShortBundle(t) && t.includes("C")) return false;
		if (isOptionPrefix(optionPart(t), "--compile", 4)) return false;
	}
	return true;
}

/**
 * True when date only prints the time (Requirement 5, C6): `-s` and `--set`
 * change the system clock. A short bundle is judged in order, so `-us` sets the
 * clock while `-Iseconds` (`s` inside the value-taking `I` argument) and `-r f`
 * only read. `--set` is matched by a prefix of at least 3 characters.
 */
function dateArgsReadOnly(args: string[]): boolean {
	for (const t of args) {
		if (isShortBundle(t)) {
			const bundle = t.slice(1);
			const s = bundle.indexOf("s");
			// d, f, I and r take a value, so an `s` after one of them is that value.
			const valueLetter = bundle.search(/[dfIr]/);
			if (s !== -1 && (valueLetter === -1 || s < valueLetter)) return false;
		}
		if (isOptionPrefix(optionPart(t), "--set", 3)) return false;
	}
	return true;
}

/** True when hostname prints the name only (Requirement 5, C6): any argument sets it. */
function hostnameArgsReadOnly(args: string[]): boolean {
	return args.length === 0;
}

/**
 * True when rg searches without running a program (Requirement 5, C6): `--pre`
 * runs a command per file. `--pre=` is caught as a word starting `--pre=`;
 * `--pre-glob` stays read-only because it is not `--pre` itself.
 */
function rgArgsReadOnly(args: string[]): boolean {
	for (const t of args) {
		if (t === "--pre" || t.startsWith("--pre=")) return false;
	}
	return true;
}

/** True when tree writes nowhere: no -o with a file target (- and /dev/null stay read-only). */
function treeArgsReadOnly(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (t === "--") continue;
		if (t === "-o") {
			const v = args[i + 1];
			if (v !== "-" && v !== "/dev/null") return false;
			i++;
			continue;
		}
		if (t.startsWith("-") && !t.startsWith("--") && t.length > 1 && t.includes("o")) {
			const idx = t.indexOf("o");
			let v: string | undefined;
			if (idx + 1 < t.length) {
				v = t.slice(idx + 1);
			} else {
				v = args[i + 1];
				if (v !== "-" && v !== "/dev/null") return false;
				i++;
				continue;
			}
			if (v !== "-" && v !== "/dev/null") return false;
			continue;
		}
	}
	return true;
}

/** True when uniq is not given two positional files (the second would be written). -f/-s/-w take values. */
function uniqArgsReadOnly(args: string[]): boolean {
	let positionals = 0;
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (t === "--") {
			positionals += args.length - (i + 1);
			break;
		}
		if (t === "-f" || t === "-s" || t === "-w" || t === "--skip-fields" || t === "--skip-chars" || t === "--check-chars") {
			i++;
			continue;
		}
		if (t.startsWith("--skip-fields=") || t.startsWith("--skip-chars=") || t.startsWith("--check-chars=")) continue;
		if (t.startsWith("--")) continue;
		if (t.startsWith("-") && t.length > 1) continue;
		positionals++;
		if (positionals >= 2) return false;
	}
	return true;
}

/** True when xxd has no -r/--revert and fewer than two positional files. -c/-g/-l/-s/-n/-o take values. */
function xxdArgsReadOnly(args: string[]): boolean {
	const valueOpts = new Set(["-c", "-g", "-l", "-s", "-n", "-o"]);
	let positionals = 0;
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (t === "--") {
			positionals += args.length - (i + 1);
			break;
		}
		if (t === "-r" || t === "--revert" || t.startsWith("--revert=")) return false;
		if (t.startsWith("--")) continue;
		if (t.startsWith("-") && t.length > 1) {
			if (t.includes("r")) return false;
			if (valueOpts.has(t)) {
				i++;
				continue;
			}
			continue;
		}
		positionals++;
		if (positionals >= 2) return false;
	}
	return true;
}

/** True when yq has no -i/--inplace (in-place edit). */
function yqArgsReadOnly(args: string[]): boolean {
	for (const t of args) {
		if (t === "-i" || t === "--inplace" || t === "--in-place") return false;
		if (t.startsWith("--inplace=") || t.startsWith("--in-place=")) return false;
		if (t.startsWith("-") && !t.startsWith("--") && t.length > 1 && t.includes("i")) return false;
	}
	return true;
}

/** True when fd runs no subcommand: no -x/--exec/-X/--exec-batch. */
function fdArgsReadOnly(args: string[]): boolean {
	for (const t of args) {
		if (t === "-x" || t === "-X" || t === "--exec" || t === "--exec-batch") return false;
		if (t.startsWith("--exec=") || t.startsWith("--exec-batch=")) return false;
		if (t.startsWith("-") && !t.startsWith("--") && t.length > 1 && (t.includes("x") || t.includes("X"))) return false;
	}
	return true;
}

/** Index after timeout's options and duration, or -1 when the prefix has an unknown option. */
function skipTimeoutPrefix(words: WordToken[], idx: number): number {
	let i = idx + 1;
	while (i < words.length) {
		const w = words[i];
		if (w.quoted) break;
		const t = w.text;
		if (t === "--") {
			i++;
			break;
		}
		if (t === "-k" || t === "-s" || t === "--kill-after" || t === "--signal") {
			i += 2;
			continue;
		}
		if ((t.startsWith("-k") && t.length > 2) || (t.startsWith("-s") && t.length > 2)) {
			i++;
			continue;
		}
		if (t.startsWith("--kill-after=") || t.startsWith("--signal=")) {
			i++;
			continue;
		}
		if (t === "--preserve-status" || t === "--foreground" || t === "-f" || t === "-v" || t === "--verbose") {
			i++;
			continue;
		}
		if (t.startsWith("-") && t.length > 1) return -1;
		break;
	}
	if (i < words.length) i++;
	return i;
}

/** True when branch/tag/remote/worktree/config args are list/get forms: bare flags, values for --contains/--get/--get-all/--get-regexp, and an optional pattern for -l/--list. `-vv` is the same listing with upstream info and is accepted for branch only. `git config` is judged by its own read forms too, so a rejection here records no reason for it: the caller's code stands. */
function gitListOnlyReadOnly(rest: string[], sub: string): boolean {
	if (rest.length === 0) return true;
	const reject = (): false => (sub === "config" ? false : deny("git-list-form"));
	let j = 0;
	while (j < rest.length) {
		const a = rest[j];
		if (a === "-a" || a === "-r" || a === "-v" || (a === "-vv" && sub === "branch") || a === "--show-current" || a === "list") {
			j++;
			continue;
		}
		if (a === "-l" || a === "--list") {
			j++;
			if (j < rest.length && !rest[j].startsWith("-")) j++;
			continue;
		}
		if (a.startsWith("-l") && a.length > 2 && !a.startsWith("--")) {
			j++;
			continue;
		}
		if (a === "--contains" || a === "--get" || a === "--get-all" || a === "--get-regexp") {
			j++;
			if (j >= rest.length) return reject();
			j++;
			continue;
		}
		if (a.startsWith("--contains=") || a.startsWith("--get=") || a.startsWith("--get-all=") || a.startsWith("--get-regexp=")) {
			j++;
			continue;
		}
		return reject();
	}
	return true;
}

/** git global options that set no config, path or pager (C4): only `-C <dir>` with a value that is not option-shaped, `--no-pager` and `-P`. Every other global (`-c`, `--config-env=`, `--exec-path=`, `--git-dir`, `--work-tree`, `--namespace`, `--bare`, `-p`, `--paginate`, `--no-optional-locks`, `--literal-pathspecs`, `--list-cmds=`, ...) fails closed. */
function gitGlobalsReadOnly(globals: string[]): boolean {
	let i = 0;
	while (i < globals.length) {
		const g = globals[i];
		if (g === "-C") {
			const dir = globals[i + 1];
			if (dir === undefined || dir.startsWith("-")) return false;
			i += 2;
			continue;
		}
		if (g === "--no-pager" || g === "-P") {
			i++;
			continue;
		}
		return false;
	}
	return true;
}

/** Bare git invocations that only print where git keeps its files or which version it is (Requirement 4). */
const GIT_INFO_FORMS = new Set(["--version", "-v", "--exec-path", "--html-path", "--man-path", "--info-path"]);

/** True when a subcommand argument writes a file or runs a program (C5): a `--` prefix of `--output` or `--open-files-in-pager` of at least three characters, any single-dash `grep` argument containing `O` whatever pager value is attached, or the exact `-o`. */
function gitOptionWrites(sub: string, a: string): boolean {
	const head = a.split("=")[0];
	if (head.startsWith("--") && head.length >= 3 && ("--output".startsWith(head) || "--open-files-in-pager".startsWith(head))) return true;
	if (sub === "grep" && a.startsWith("-") && !a.startsWith("--") && a.includes("O")) return true;
	return a === "-o";
}

/** Scope flags that may precede a single positional `git config <key>` read. */
const GIT_CONFIG_SCOPE_FLAGS = new Set(["--global", "--local", "--system", "--worktree"]);

/** Positional config key (`section.key` or `section.sub.key`), never starting with `-` and never containing `=`. */
const GIT_CONFIG_KEY_RE = /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9_.-]+)+$/;

/** True when `git config` uses a list/get form or reads one positional key after optional scope flags. */
function gitConfigReadOnly(rest: string[]): boolean {
	if (gitListOnlyReadOnly(rest, "config")) return true;
	let i = 0;
	while (i < rest.length && GIT_CONFIG_SCOPE_FLAGS.has(rest[i])) i++;
	return i === rest.length - 1 && GIT_CONFIG_KEY_RE.test(rest[i]);
}

/** Allowed `git ls-remote` flag words; any other dash word (including `--upload-pack`, `--exec`, `-u`, `-o`, `-h`, `--`) can run a program or worse, so it fails closed. */
const GIT_LS_REMOTE_FLAGS = new Set(["--heads", "--branches", "-b", "--tags", "-t", "--refs", "-q", "--quiet", "--exit-code", "--get-url", "--symref"]);

/** True when the words after `git ls-remote` are only allowed flags, then at most one repository (a remote name or an https URL) and ref patterns. */
function gitLsRemoteReadOnly(rest: string[]): boolean {
	let seenRepo = false;
	for (const w of rest) {
		if (w.startsWith("-")) {
			if (GIT_LS_REMOTE_FLAGS.has(w) || /^--sort=-?[A-Za-z][A-Za-z:.-]*$/.test(w)) continue;
			return false;
		}
		if (!seenRepo) {
			if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(w) && !/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?\/[A-Za-z0-9._~\/-]+$/.test(w)) return false;
			seenRepo = true;
		} else if (!/^[A-Za-z0-9][A-Za-z0-9._\/*?-]*$/.test(w)) return false;
	}
	return true;
}

/** True when git is called with only allowed global options and a read-only subcommand. */
function gitArgsReadOnly(args: string[]): boolean {
	const { subcommand: sub, rest, globals } = parseGitInvocation(args);
	// No subcommand: the whole argument list must be one bare info form; trailing
	// words or any other global fail closed.
	if (sub === undefined) return rest.length === 0 && args.length === 1 && GIT_INFO_FORMS.has(args[0]);
	if (!gitGlobalsReadOnly(globals)) return false;
	for (const a of rest) {
		if (gitOptionWrites(sub, a)) return false;
	}
	if (sub === "ls-remote") return gitLsRemoteReadOnly(rest);
	if (GIT_READONLY.has(sub)) return true;
	if (sub === "reflog") return !rest.some((a) => a === "expire" || a === "delete");
	if (sub === "stash") {
		if (rest.length === 0) return false;
		if (rest[0] === "list" || rest[0] === "show") return true;
		return false;
	}
	// get-url only prints the remote URL.
	if (sub === "remote" && rest[0] === "get-url") return true;
	if (sub === "config") return gitConfigReadOnly(rest);
	if (GIT_LIST_ONLY.has(sub)) return gitListOnlyReadOnly(rest, sub);
	return false;
}

/** True when the words after `gh auth status` are only `--active`/`-a` and `--hostname H`/`-h H`/`--hostname=H` (H a plain host name); token-showing or output-shaping options fail closed. */
function ghAuthStatusReadOnly(rest: string[]): boolean {
	let i = 0;
	while (i < rest.length) {
		const t = rest[i];
		if (t === "--active" || t === "-a") {
			i++;
			continue;
		}
		if (t === "--hostname" || t === "-h") {
			const v = rest[i + 1];
			if (v === undefined || !/^[A-Za-z0-9.-]+$/.test(v)) return false;
			i += 2;
			continue;
		}
		if (t.startsWith("--hostname=")) {
			if (!/^[A-Za-z0-9.-]+$/.test(t.slice("--hostname=".length))) return false;
			i++;
			continue;
		}
		return false;
	}
	return true;
}

/** Read-only orca subcommands: value flags (take the next word or `=value`) and boolean flags. `--help` is allowed in each. */
const ORCA_READONLY: Record<string, { value: string[]; bool: string[] }> = {
	"orchestration check": {
		value: ["--terminal", "--run", "--types", "--timeout-ms"],
		bool: ["--unread", "--peek", "--all", "--format", "--wait", "--full", "--json"],
	},
	"orchestration brief": { value: ["--dispatch"], bool: ["--full", "--json"] },
	"orchestration worker-read": { value: ["--dispatch", "--source", "--cursor", "--limit"], bool: ["--full", "--json"] },
	"orchestration inbox": { value: ["--limit", "--terminal", "--run"], bool: ["--full", "--json"] },
	"terminal read": { value: ["--terminal", "--cursor", "--limit"], bool: ["--screen", "--json"] },
	"terminal list": { value: ["--worktree", "--limit"], bool: ["--include-visual-layouts", "--json"] },
	"terminal show": { value: ["--terminal"], bool: ["--json"] },
};

/** True when orca only reads: one ORCA_READONLY subcommand followed only by its listed flags. */
function orcaArgsReadOnly(args: string[]): boolean {
	const key = `${args[0]} ${args[1]}`;
	if (args.length < 2 || !Object.hasOwn(ORCA_READONLY, key)) return false;
	const spec = ORCA_READONLY[key];
	const flags = new Map<string, string | undefined>();
	for (let i = 2; i < args.length; i++) {
		const a = args[i];
		const eq = a.indexOf("=");
		const name = eq === -1 ? a : a.slice(0, eq);
		if (flags.has(name)) return false;
		if (a === "--help" || spec.bool.includes(a)) {
			flags.set(a, undefined);
			continue;
		}
		if (!spec.value.includes(name)) return false;
		const value = eq === -1 ? args[++i] : a.slice(eq + 1);
		if (!value || value.startsWith("-")) return false;
		flags.set(name, value);
	}
	if (key !== "orchestration check") return true;
	if (flags.has("--wait") && !flags.has("--timeout-ms")) return false;
	if (flags.has("--help") || flags.has("--peek") || flags.has("--all")) return true;
	// A consuming check marks the returned batch handled, so only the caller's own mailbox reads.
	const term = flags.get("--terminal");
	return !!orcaOwnTerminal && !flags.has("--run") && (term === undefined || term === orcaOwnTerminal);
}

/** True when gh only reads: fixed verb sets, or api without a writing option. */
function ghArgsReadOnly(args: string[]): boolean {
	if (args.length === 0) return false;
	const verbs: Record<string, string[]> = {
		pr: ["view", "list", "checks", "diff", "status"],
		issue: ["view", "list", "status"],
		run: ["view", "list", "watch"],
		repo: ["view"],
		release: ["view", "list"],
		label: ["list"],
	};
	const area = args[0];
	if (area === "auth") return args[1] === "status" && ghAuthStatusReadOnly(args.slice(2));
	if (area in verbs) return verbs[area].includes(args[1]);
	if (area === "api") {
		for (let i = 1; i < args.length; i++) {
			const t = args[i];
			if (t === "-X" || t === "--method") {
				const v = args[i + 1];
				if (v === undefined || v.toUpperCase() !== "GET") return false;
				i++;
				continue;
			}
			if (t.startsWith("--method=")) {
				if (t.slice("--method=".length).toUpperCase() !== "GET") return false;
				continue;
			}
			if (t.startsWith("-X") && t.length > 2) {
				if (t.slice(2).toUpperCase() !== "GET") return false;
				continue;
			}
			if (t === "-f" || t === "-F" || t === "--field" || t === "--raw-field" || t === "--input") return false;
			if (t.startsWith("--field=") || t.startsWith("--raw-field=") || t.startsWith("--input=")) return false;
			if ((t.startsWith("-F") || t.startsWith("-f")) && t.length > 2) return false;
		}
		return true;
	}
	return false;
}

/** True when flutter only runs a read-only subcommand. */
function flutterArgsReadOnly(args: string[]): boolean {
	if (args.length === 0) return false;
	const sub = args[0];
	if (sub === "test" || sub === "analyze" || sub === "doctor" || sub === "devices") return true;
	if (sub === "--version") return true;
	if (sub === "pub" && (args[1] === "deps" || args[1] === "outdated")) return true;
	return false;
}

/** True when dart only runs a read-only subcommand; format needs --output=none/show. */
function dartArgsReadOnly(args: string[]): boolean {
	if (args.length === 0) return false;
	const sub = args[0];
	if (sub === "analyze" || sub === "test" || sub === "--version") return true;
	if (sub === "format") {
		return args.slice(1).some((a) => a === "--output=none" || a === "--output=show");
	}
	return false;
}

/** A path with repeated slashes collapsed and `.` / `..` segments folded the way a POSIX system reads it; a relative path keeps the `..` it cannot fold. */
function foldPosixPath(p: string): string {
	const rooted = p.startsWith("/");
	const out: string[] = [];
	for (const seg of p.split("/")) {
		if (seg === "" || seg === ".") continue;
		if (seg === ".." && out.length > 0 && out[out.length - 1] !== "..") out.pop();
		else if (seg === ".." && rooted) continue;
		else out.push(seg);
	}
	return (rooted ? "/" : "") + out.join("/");
}

/** `--test-reporter` values that only print: the built-in reporters. Any other value is a module path or package that node loads and runs. */
const NODE_TEST_BUILTIN_REPORTERS: ReadonlySet<string> = new Set(["spec", "tap", "dot", "junit", "lcov"]);

/** `--test-reporter-destination` values that do not write a file. */
const NODE_TEST_STD_DESTINATIONS: ReadonlySet<string> = new Set(["stdout", "stderr"]);

/** `--test-*` flags that take no value and neither write nor load code. */
const NODE_TEST_PLAIN_FLAGS: ReadonlySet<string> = new Set(["--test-only", "--test-force-exit"]);

/** `--test-*` flags that take a value (`--flag=value` or `--flag value`), each with the check that value must pass. Everything else under `--test-*` (`--test-update-snapshots` writes, `--test-global-setup` runs a module, `--test-isolation`, coverage) stays gated. */
const NODE_TEST_VALUE_FLAGS: ReadonlyMap<string, (value: string) => boolean> = new Map([
	["--test-name-pattern", (v) => v.length > 0 && !v.startsWith("-")],
	["--test-skip-pattern", (v) => v.length > 0 && !v.startsWith("-")],
	["--test-concurrency", (v) => /^[0-9]{1,6}$/.test(v)],
	["--test-timeout", (v) => /^[0-9]{1,9}$/.test(v)],
	["--test-shard", (v) => /^[0-9]{1,6}\/[0-9]{1,6}$/.test(v)],
	["--test-reporter", (v) => NODE_TEST_BUILTIN_REPORTERS.has(v)],
	["--test-reporter-destination", (v) => NODE_TEST_STD_DESTINATIONS.has(v)],
]);

/**
 * True when node only inspects: exactly `--version`; `--check <one file>`; or `--test` with
 * an allow-listed set of `--test-*` flags and any test paths. Judged like node itself reads
 * the line: options end at the first plain word, and everything after it is that script's own
 * arguments (`node harmless.mjs --test` runs harmless.mjs). So a dash word after the first
 * plain word, an unknown flag, or two modes together fails closed. `node --test <file>` still
 * runs the named file as a test, which is the form this gate has always allowed.
 */
function nodeArgsReadOnly(args: string[]): boolean {
	let mode: "test" | "check" | "version" | undefined;
	let testFlags = false;
	let flagCount = 0;
	let i = 0;
	const setMode = (next: "test" | "check" | "version"): boolean => {
		if (mode !== undefined && mode !== next) return false;
		mode = next;
		return true;
	};
	for (; i < args.length; i++) {
		const a = args[i];
		if (!a.startsWith("-")) break;
		flagCount++;
		if (a === "--test") {
			if (!setMode("test")) return false;
			continue;
		}
		if (a === "--check") {
			if (!setMode("check")) return false;
			continue;
		}
		if (a === "--version") {
			if (!setMode("version")) return false;
			continue;
		}
		if (NODE_TEST_PLAIN_FLAGS.has(a)) {
			testFlags = true;
			continue;
		}
		const eq = a.indexOf("=");
		const name = eq === -1 ? a : a.slice(0, eq);
		const accepts = NODE_TEST_VALUE_FLAGS.get(name);
		if (accepts === undefined) return false;
		testFlags = true;
		if (eq !== -1) {
			if (!accepts(a.slice(eq + 1))) return false;
			continue;
		}
		const value = args[i + 1];
		if (value === undefined || !accepts(value)) return false;
		i++;
	}
	const positionals = args.slice(i);
	if (positionals.some((p) => p === "" || p.startsWith("-"))) return false;
	// A path that is no file on disk but a stream (`/dev/stdin`, `/proc/self/fd/0`) is code the command line itself supplies.
	// Judged on the path as the system reads it: repeated slashes, `.` and `..` folded, case ignored (`///dev/stdin`, `/./dev/stdin`, `/tmp/../dev/stdin`, `/DEV/stdin`), and a relative path that climbs out first.
	if (positionals.some((p) => /^(?:\/|(?:\.\.\/)+)(?:dev|proc)(?:\/|$)/i.test(foldPosixPath(p)))) return false;
	// A URL-like word (`file:///dev/stdin`, `node:test`) is no plain path: a scheme of two or more letters (a one-letter `C:` is a drive).
	if (positionals.some((p) => /^[A-Za-z][A-Za-z0-9+.-]+:/.test(p))) return false;
	if (mode === "version") return flagCount === 1 && positionals.length === 0;
	if (mode === "check") return !testFlags && positionals.length === 1 && flagCount === 1;
	return mode === "test";
}

/** True when python only prints the version or runs a read-only module (json.tool without an output file, pytest). */
function pythonArgsReadOnly(args: string[]): boolean {
	if (args.length === 0) return false;
	if (args[0] === "--version") return true;
	if (args.length >= 2 && args[0] === "-m" && args[1] === "pytest") return true;
	if (args.length >= 2 && args[0] === "-m" && args[1] === "json.tool") {
		const rest = args.slice(2);
		const positionals = rest.filter((a) => !a.startsWith("-"));
		return positionals.length < 2;
	}
	return false;
}

/** True when the JS package manager only reads. */
function pkgArgsReadOnly(args: string[]): boolean {
	if (args.length === 0) return false;
	const sub = args[0];
	return sub === "ls" || sub === "list" || sub === "view" || sub === "outdated" || sub === "--version" || sub === "test";
}

/** Plain search word for `pi --list-models`: alphanumerics plus `._/:@+-`; anything with `$`, a backtick, `$(`, `<(`, `>(`, a glob or other shell syntax is not plain. */
const PI_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@+-]*$/;

/** True when pi only reads: --list-models with an optional plain search word, --version/--help alone, `pi list`, or `pi mcp list [--json]`. `pi config` opens an interactive TUI (no list subcommand exists in docs/cli.md), so it and every other pi invocation stay gated. Judged on the parseBash segment, whose words have syntactically identified redirections (and their targets) already removed, so every remaining word is a real positional argument; any substitution or heredoc attached to the invocation is not a plain argument and fails closed. */
function piArgsReadOnly(segment: BashSegment): boolean {
	if (segment.substitutions.length > 0 || segment.heredocs.length > 0) return false;
	const words = segment.words;
	let idx = 0;
	for (;;) {
		if (idx >= words.length) return false;
		const w = words[idx];
		if (!w.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.text)) {
			idx++;
			continue;
		}
		if (!w.quoted && w.text === "timeout") {
			const next = skipTimeoutPrefix(words, idx);
			if (next === -1) return false;
			idx = next;
			continue;
		}
		if (!w.quoted && w.text === "time") {
			idx++;
			if (idx < words.length && (words[idx].text === "-p" || words[idx].text === "--portability")) idx++;
			continue;
		}
		break;
	}
	if (idx >= words.length) return false;
	const base = words[idx].text.split("/").pop() ?? "";
	if (base !== "pi") return false;
	const args = words.slice(idx + 1).map((w) => w.text);
	if (args.length === 0) return false;
	if (args[0] === "--list-models") {
		return args.length === 1 || (args.length === 2 && PI_MODEL_PATTERN.test(args[1]));
	}
	if (args[0] === "--version" || args[0] === "-v" || args[0] === "--help" || args[0] === "-h") {
		return args.length === 1;
	}
	if (args[0] === "list") return args.length === 1;
	if (args[0] === "mcp" && args[1] === "list") {
		return args.length === 2 || (args.length === 3 && args[2] === "--json");
	}
	return false;
}

/** True when pip only reads. */
function pipArgsReadOnly(args: string[]): boolean {
	if (args.length === 0) return false;
	return args[0] === "list" || args[0] === "show" || args[0] === "--version";
}

/** True when docker only inspects; compose config with -o/--output to a file writes. */
function dockerArgsReadOnly(args: string[]): boolean {
	if (args.length === 0) return false;
	const sub = args[0];
	if (sub === "ps" || sub === "images" || sub === "logs" || sub === "inspect" || sub === "version" || sub === "info") {
		return true;
	}
	if (sub === "compose" && (args[1] === "ps" || args[1] === "logs" || args[1] === "config")) {
		if (args[1] !== "config") return true;
		const rest = args.slice(2);
		for (let i = 0; i < rest.length; i++) {
			const t = rest[i];
			if (t === "-o" || t === "--output") {
				const v = rest[i + 1];
				if (v !== "-" && v !== "/dev/null") return false;
				i++;
				continue;
			}
			if (t.startsWith("--output=")) {
				const v = t.slice("--output=".length);
				if (v !== "-" && v !== "/dev/null") return false;
				continue;
			}
			if (t.startsWith("-o") && t.length > 2 && !t.startsWith("--")) {
				const v = t.slice(2);
				if (v !== "-" && v !== "/dev/null") return false;
				continue;
			}
			if (t.startsWith("-") && !t.startsWith("--") && t.length > 1 && t.includes("o")) return false;
		}
		return true;
	}
	return false;
}

/** True when curl writes nowhere except stdout (- or /dev/null): -D/--dump-header, -c/--cookie-jar, --trace, --trace-ascii, --libcurl, --stderr, --etag-save, --hsts, --alt-svc, -o/--output with a file target all write, as does any -O/--remote-name/--remote-name-all/-T/--upload-file/-K/--config/--output-dir. Combined shorts (-sLo f) are parsed; any file target wins. */
function curlArgsReadOnly(args: string[]): boolean {
	const isSink = (v: string | undefined): boolean => v === "-" || v === "/dev/null";
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (t === "--") continue;
		if (t === "-O" || t === "--remote-name" || t === "--remote-name-all") return false;
		if (t === "-T" || t === "--upload-file" || t === "-K" || t === "--config" || t === "--output-dir") return false;
		if (t.startsWith("--remote-name") || t.startsWith("--upload-file") || t.startsWith("--config") || t.startsWith("--output-dir")) return false;
		if (t === "-D" || t === "--dump-header" || t === "-c" || t === "--cookie-jar" || t === "--trace" || t === "--trace-ascii" || t === "--libcurl" || t === "--stderr" || t === "--etag-save" || t === "--hsts" || t === "--alt-svc" || t === "-o" || t === "--output") {
			const v = args[i + 1];
			if (!isSink(v)) return false;
			i++;
			continue;
		}
		if (t.startsWith("--dump-header=") || t.startsWith("--cookie-jar=") || t.startsWith("--trace=") || t.startsWith("--trace-ascii=") || t.startsWith("--libcurl=") || t.startsWith("--stderr=") || t.startsWith("--etag-save=") || t.startsWith("--hsts=") || t.startsWith("--alt-svc=") || t.startsWith("--output=")) {
			const v = t.slice(t.indexOf("=") + 1);
			if (!isSink(v)) return false;
			continue;
		}
		if (t.startsWith("-") && !t.startsWith("--") && t.length > 1) {
			const cluster = t.slice(1);
			let k = 0;
			while (k < cluster.length) {
				const ch = cluster[k];
				if (ch === "O" || ch === "T" || ch === "K") return false;
				if (ch === "D" || ch === "c" || ch === "o") {
					let v: string | undefined;
					if (k + 1 < cluster.length) {
						v = cluster.slice(k + 1);
					} else {
						v = args[i + 1];
						if (!isSink(v)) return false;
						i++;
						break;
					}
					if (!isSink(v)) return false;
					break;
				}
				k++;
			}
			continue;
		}
	}
	return true;
}

/** True when wget writes nothing: no -o/-a/-P/-N/-c/-r/-m, and either --spider or every -O target is stdout (-). Any -O file target fails. */
function wgetArgsReadOnly(args: string[]): boolean {
	let spider = false;
	const oTargets: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (t === "--") continue;
		if (t === "--spider") {
			spider = true;
			continue;
		}
		if (t === "-N" || t === "--timestamping" || t === "-c" || t === "--continue" || t === "-r" || t === "--recursive" || t === "-m" || t === "--mirror") return false;
		if (t === "-o" || t === "--output-file" || t === "-a" || t === "--append-output" || t === "-P" || t === "--directory-prefix") return false;
		if (t.startsWith("--output-file=") || t.startsWith("--append-output=") || t.startsWith("--directory-prefix=")) return false;
		if (t === "-O" || t === "--output-document") {
			const v = args[i + 1];
			if (v !== "-") return false;
			oTargets.push(v);
			i++;
			continue;
		}
		if (t.startsWith("--output-document=")) {
			const v = t.slice("--output-document=".length);
			if (v !== "-") return false;
			oTargets.push(v);
			continue;
		}
		if (t === "-O-") {
			oTargets.push("-");
			continue;
		}
		if (t.startsWith("-") && !t.startsWith("--") && t.length > 1) {
			const cluster = t.slice(1);
			let k = 0;
			while (k < cluster.length) {
				const ch = cluster[k];
				if (ch === "N" || ch === "c" || ch === "r" || ch === "m") return false;
				if (ch === "o" || ch === "a" || ch === "P") return false;
				if (ch === "O") {
					if (k + 1 < cluster.length) {
						const v = cluster.slice(k + 1);
						if (v !== "-") return false;
						oTargets.push(v);
					} else {
						const nxt = args[i + 1];
						if (nxt !== "-") return false;
						oTargets.push(nxt);
						i++;
					}
					break;
				}
				k++;
			}
			continue;
		}
	}
	if (spider) return true;
	if (oTargets.length > 0) return true;
	return false;
}

/** True when a PlistBuddy -c command only prints: a leading Print verb and no `;`/newline chaining. */
function isPlistPrint(cmd: string): boolean {
	if (cmd.includes(";") || cmd.includes("\n")) return false;
	return /^\s*print(?=[\s:]|$)/i.test(cmd);
}

/** True when PlistBuddy only prints: at least one -c, every -c command a Print, only -x/-h beside paths. */
function plistBuddyArgsReadOnly(args: string[]): boolean {
	let sawC = false;
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (t === "-c") {
			const cmd = args[i + 1];
			if (cmd === undefined || !isPlistPrint(cmd)) return false;
			sawC = true;
			i++;
			continue;
		}
		if (t.startsWith("-c") && t.length > 2 && !t.startsWith("--")) {
			if (!isPlistPrint(t.slice(2))) return false;
			sawC = true;
			continue;
		}
		if (t === "-x" || t === "-h") continue;
		if (t === "--" || (t.startsWith("-") && t.length > 1)) return false;
	}
	return sawC;
}

/** ffprobe flags taking no value (inspection only). */
const FFPROBE_FLAGS = new Set([
	"-hide_banner",
	"-show_format", "-show_streams", "-show_frames", "-show_packets",
	"-count_frames", "-count_packets",
	"-pretty", "-sexagesimal", "-unit", "-prefix", "-byte_binary_prefix",
	"-show_error", "-show_chapters", "-show_programs", "-show_data",
	"-show_private_data", "-show_program_version", "-show_library_versions",
	"-show_versions", "-bitexact",
]);

/** ffprobe options taking a separate value (or `opt=value`). */
const FFPROBE_VALUE_OPTS = new Set([
	"-v", "-loglevel", "-show_entries", "-select_streams",
	"-of", "-print_format", "-i", "-read_intervals",
	"-probesize", "-analyzeduration",
]);

/** True when s carries filter-graph or file-writing syntax: lavfi inputs, movie/amovie sources, metadata/ametadata filters with file= sinks, filter options (-vf/-af/-filter/-lavfi), report outputs, or FFREPORT config. `-o` is not a substring here so `-of` stays allowed; it is rejected as an unknown option by the allowlist below. */
function ffprobeHasForbiddenSyntax(s: string): boolean {
	const l = s.toLowerCase();
	if (l.includes("lavfi")) return true;
	if (l.includes("movie=")) return true;
	if (l.includes("amovie=")) return true;
	if (l.includes("metadata=")) return true;
	if (l.includes("file=")) return true;
	if (l.includes("ametadata")) return true;
	if (l.includes("-vf")) return true;
	if (l.includes("-af")) return true;
	if (l.includes("-filter")) return true;
	if (l.includes("-filter_complex")) return true;
	if (l.includes("-lavfi")) return true;
	if (l.includes("-report")) return true;
	if (l.includes("-dump_attachment")) return true;
	if (l.includes("ffreport")) return true;
	return false;
}

/** True when p is a plain input path: no filter/file-writing syntax and no `:` protocol prefix other than `file:`. `-` (stdin) stays allowed. */
function ffprobeInputPathSafe(p: string): boolean {
	if (p === "-") return true;
	if (p === "") return false;
	if (ffprobeHasForbiddenSyntax(p)) return false;
	if (p.includes(":") && !p.startsWith("file:")) return false;
	return true;
}

/** True when ffprobe only inspects: every argument is an allowlisted read-only option (flags above, value options with a safe value, `-i` with a plain input path) or a plain input path. Anything else - including -f/-vf/-af/-filter/-report/-o/-dump_attachment and any lavfi/movie/metadata/file= syntax - fails closed, as does an FFREPORT= env assignment. ffprobe accepts a double dash on long options (--help is documented), so `--opt` normalizes to `-opt` before the allowlist check. */
function ffprobeArgsReadOnly(words: WordToken[], idx: number): boolean {
	for (let i = 0; i < idx; i++) {
		const w = words[i];
		if (!w.quoted && w.text.startsWith("FFREPORT=")) return false;
	}
	const args = words.slice(idx + 1);
	let i = 0;
	while (i < args.length) {
		const t = args[i].text;
		if (ffprobeHasForbiddenSyntax(t)) return false;
		if (t === "--") return false;
		if (t === "-") {
			i++;
			continue;
		}
		const u = t.startsWith("--") ? `-${t.slice(2)}` : t;
		let name = u;
		let inline: string | null = null;
		const eq = u.indexOf("=");
		if (eq !== -1) {
			name = u.slice(0, eq);
			inline = u.slice(eq + 1);
			if (inline === "") return false;
			if (ffprobeHasForbiddenSyntax(inline)) return false;
		}
		if (FFPROBE_FLAGS.has(name)) {
			if (inline !== null) return false;
			i++;
			continue;
		}
		if (FFPROBE_VALUE_OPTS.has(name)) {
			let v: string;
			if (inline !== null) {
				v = inline;
				i++;
			} else {
				if (i + 1 >= args.length) return false;
				v = args[i + 1].text;
				if (ffprobeHasForbiddenSyntax(v)) return false;
				i += 2;
			}
			if (name === "-i") {
				if (!ffprobeInputPathSafe(v)) return false;
			} else if (v === "" || v.startsWith("-")) {
				return false;
			}
			continue;
		}
		if (t.startsWith("-")) return false;
		if (!ffprobeInputPathSafe(t)) return false;
		i++;
	}
	return true;
}

/** True when lsof builds no device-cache file: rejects any -D option, attached (`-Db/path`) or separate (`-D b/path`), including inside single-dash clusters. Lowercase -d (FD selection) and +D (directory search) stay allowed. */
function lsofArgsReadOnly(args: string[]): boolean {
	for (const t of args) {
		if (t.startsWith("--")) continue;
		if (t.startsWith("-") && t.length > 1 && t.includes("D")) return false;
	}
	return true;
}

/**
 * A name a line may assign, read or loop over (Requirement 3, C3): lowercase
 * letters and digits only, not `histchars`. Lowercase with no underscore keeps
 * out every bash special variable (all uppercase) and the lowercase environment
 * variables that change programs (`http_proxy`, `no_proxy`, `npm_config_*`);
 * `histchars` is lowercase and still changes how later lines are parsed. A
 * subscript (`a[1]`) fails, so `read 'a[$(touch p)]'` cannot reach an index bash
 * evaluates as code.
 */
const SAFE_SHELL_NAME = /^[a-z][a-z0-9]{0,31}$/;

/** True when `name` may be assigned, read or used as a loop variable (see SAFE_SHELL_NAME). */
function isSafeShellName(name: string): boolean {
	return SAFE_SHELL_NAME.test(name) && name !== "histchars";
}

/** The name part of a leading `NAME=value` word, or the whole word when it has no `=` (so a non-assignment word fails the safe-name test instead of passing it). */
function assignmentName(word: string): string {
	const eq = word.indexOf("=");
	return eq === -1 ? word : word.slice(0, eq);
}

/**
 * True when the segment contains a parameter-assignment expansion `${name:=word}`
 * or `${name=word}`, which assigns a value the line did not set with a safe name
 * (Requirement 3, C3). Judged on the raw segment text so a spelling inside
 * quotes also fails closed.
 */
function hasParameterAssignment(seg: string): boolean {
	return /\$\{[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?:?=/.test(seg);
}

/**
 * True when the line contains an actual name-evaluating expansion (Requirement
 * 8, C8): `${!...}` indirection or a `${name@op}` transformation, both of
 * which evaluate a value as a variable name or prompt string. Quote-aware:
 * the same spelling inside single quotes is literal data, and a backslash-
 * escaped `$` starts no expansion. Expansions inside double quotes are real.
 */
function hasNameEvaluatingExpansion(command: string): boolean {
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (c === "\\") {
			i++;
			continue;
		}
		if (quote === '"') {
			if (c === '"') quote = null;
		} else if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c !== "$" || command[i + 1] !== "{") continue;
		const afterBrace = command.slice(i + 2);
		if (afterBrace.startsWith("!")) return true;
		if (/^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|.)(?:\[[^\]]*\])?@[^}]/s.test(afterBrace)) return true;
	}
	return false;
}

/** True when the read builtin only fills plain variables: flags -r/-s/-e, counts for -n/-t, any delimiter for -d, any prompt for -p, a numeric fd for -u, a plain array name for -a, and every other operand a plain identifier. */
function readArgsReadOnly(rest: WordToken[]): boolean {
	const operands: string[] = [];
	let i = 0;
	while (i < rest.length) {
		const w = rest[i];
		const t = w.text;
		if (!w.quoted && t === "--") {
			for (let j = i + 1; j < rest.length; j++) operands.push(rest[j].text);
			break;
		}
		if (!w.quoted && t.startsWith("-") && t.length > 1) {
			let k = 1;
			let done = false;
			while (k < t.length && !done) {
				const ch = t[k];
				if (ch === "r" || ch === "s" || ch === "e") {
					k++;
					continue;
				}
				if (ch === "n" || ch === "t" || ch === "d" || ch === "p" || ch === "u" || ch === "a") {
					let v: string;
					if (k + 1 < t.length) {
						v = t.slice(k + 1);
					} else {
						i++;
						if (i >= rest.length) return false;
						v = rest[i].text;
					}
					if (ch === "a") {
						if (!isSafeShellName(v)) return false;
					} else if (ch === "u") {
						if (!/^[0-9]+$/.test(v)) return false;
					} else if (ch === "n" || ch === "t") {
						if (!/^[0-9]+(\.[0-9]+)?$/.test(v)) return false;
						}
					done = true;
				} else {
					return false;
				}
			}
			i++;
			continue;
		}
		operands.push(t);
		i++;
	}
	return operands.every((o) => isSafeShellName(o));
}

/** True when memory_pressure changes no system state: bare or -Q (quiet) only. -l/-p allocate real memory, -S fakes the system pressure level, -w waits on a threshold and a positional page count allocates (memory_pressure(1)). */
function memoryPressureArgsReadOnly(args: string[]): boolean {
	if (args.length === 0) return true;
	return args.length === 1 && args[0] === "-Q";
}

/** A leading `NAME=value` word: NAME plus `=` with no quotes in the name (C2). */
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Variables a line may set in front of a command word (C2): locale, terminal width, colour and time zone. Every other name (`PATH`, `IFS` outside `read`, `GIT_PAGER`, `NODE_OPTIONS`, `npm_config_*`, `COMSPEC`, `TMPDIR`, ...) changes what the command runs or loads. */
const ALLOWED_VAR_PREFIXES = new Set([
	"LC_ALL", "LANG", "LANGUAGE", "LC_CTYPE", "LC_COLLATE", "LC_MESSAGES", "LC_NUMERIC", "LC_TIME", "TZ", "NO_COLOR", "COLUMNS",
]);

/** The only value shape an allowed prefix may hold: a plain literal after quote removal (C2), so `LC_ALL=$X` and `TZ=Asia/Seoul` fail. */
const PREFIX_VALUE = /^[A-Za-z0-9_.@:+-]*$/;

/**
 * True when a leading assignment word is an allowed prefix (Requirement 2,
 * C2), judged from its raw spelling `text` and the command word that follows
 * it. Only locale/terminal names with a plain literal value are accepted, and
 * `IFS` only for the `read` builtin with a value that cannot expand. The
 * command word is the final one (bare name), so a later allowed prefix after
 * `IFS` (`IFS= read ...`) is judged by the command, not by the next word.
 */
function assignmentPrefixReadOnly(text: string, command: string | undefined): boolean {
	const eq = text.indexOf("=");
	const name = text.slice(0, eq);
	const value = text.slice(eq + 1);
	if (name === "IFS") {
		return command === "read" && !/[$`\\]/.test(value);
	}
	return ALLOWED_VAR_PREFIXES.has(name) && PREFIX_VALUE.test(value);
}

/** One word in reading order with both its decoded text (as tokenizeWords sees it) and its raw spelling (quotes and escapes kept, as rawWordSpellings sees it). */
interface SpelledWord {
	text: string;
	quoted: boolean;
	raw: string;
}

/**
 * Pair each tokenized word with its raw spelling, or null when the two views
 * disagree on the word count: an unaligned pair would judge one word by another
 * word's spelling, so the caller fails closed instead.
 */
function spelledWords(raw: string, words: WordToken[], commandIndex = -1): SpelledWord[] | null {
	const spans = rawWordSpellings(raw, commandIndex);
	if (spans === null || spans.length !== words.length) return null;
	return words.map((w, i) => ({ text: w.text, quoted: w.quoted, raw: spans[i] }));
}

/**
 * Commands whose argument words must be static (Requirement 11, option
 * injection): every handled `switch` case in wordsAreReadOnly, plus `printf`,
 * `export`, `read`, `[`, `test`, `[[` and the `time`/`timeout` wrappers. A
 * run-time-built word (`date "$x"`, `git grep -O*`) could otherwise expand
 * into a write/exec option after substitutions are blanked for the ordinary
 * checks. Commands that stay in READONLY_WORDS keep ordinary expansion.
 */
const STATIC_ARG_COMMANDS = new Set([
	"sort", "file", "date", "hostname", "rg", "tree", "uniq", "xxd", "yq", "fd",
	"find", "sed", "awk", "gawk", "mawk", "nawk", "xargs", "git", "gh", "flutter",
	"dart", "node", "python", "python3", "npm", "pnpm", "yarn", "pip", "pip3",
	"docker", "pi", "adb", "curl", "wget", "PlistBuddy", "ffprobe", "lsof",
	"memory_pressure", "printf", "export", "read", "[", "test", "[[", "time", "timeout", "ssh", "orca",
]);

/** Bare literal git revision (`HEAD~1`, `main~2~1`): the one approved spelling of an unquoted `~` in a static git argument (Requirement 11). */
const GIT_REVISION = /^[A-Za-z0-9][A-Za-z0-9._/-]*(?:~[0-9]+)+$/;

/**
 * True when one original argument word is static (Requirement 11): no `$` or
 * backtick outside single quotes (or unescaped inside double quotes), no
 * backslash outside single quotes except inside double quotes where `\"`, `\\`,
 * `\$`, `` \` `` escape that character and `\<other>` (not newline) is a
 * literal backslash, and no unquoted glob or brace character. An unquoted `~`
 * fails unless `gitRevision` is set and the whole raw word is a bare literal
 * git revision. Judged on the raw spelling, before any substitution is blanked.
 */
function wordIsStatic(w: SpelledWord, gitRevision: boolean): boolean {
	const raw = w.raw;
	let quote: "'" | '"' | null = null;
	let tilde = false;
	for (let i = 0; i < raw.length; i++) {
		const c = raw[i];
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (c === '"') {
				quote = null;
				continue;
			}
			if (c === "$" || c === "`") return false;
			if (c === "\\") {
				const next = raw[i + 1];
				if (next === undefined || next === "\n" || (next === "\r" && raw[i + 2] === "\n")) return false;
				i++;
			}
			continue;
		}
		if (c === "\\" || c === "$" || c === "`") return false;
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === "*" || c === "?" || c === "[" || c === "]" || c === "{" || c === "}") return false;
		if (c === "~") tilde = true;
	}
	if (quote !== null) return false;
	if (tilde) return gitRevision && GIT_REVISION.test(raw);
	return true;
}

/**
 * True when every original argument word a static-argument command (or a
 * `time`/`timeout` wrapper in front of any command) receives in one segment
 * is static (Requirement 11). Runs on the segment text before substitutions
 * are blanked, so `date $(echo -s)` and `date "$OPTION"` fail here even
 * though the blanked line would pass the literal option checks. For `printf`
 * only the option/format prefix is static-checked; data words after the
 * format keep the existing expansion checks. The closing `]`/`]]` of `[`/`[[`
 * is syntax, not an argument word.
 */
function segmentStaticArgsReadOnly(core: string): boolean {
	const words = tokenizeWords(core);
	if (words.length === 0) return true;
	const end = finalCommandIndex(words);
	if (end === -1) return true;
	const base = words[end].text;
	let hasWrapper = false;
	for (let i = 0; i < end; i++) {
		if (!words[i].quoted && (words[i].text === "time" || words[i].text === "timeout")) hasWrapper = true;
	}
	const sensitive = STATIC_ARG_COMMANDS.has(base);
	if (!sensitive && !hasWrapper) return true;
	const spelled = spelledWords(core, words);
	if (spelled === null) return false;
	if (hasWrapper) {
		for (let i = 0; i < end; i++) {
			const w = spelled[i];
			if (!w.quoted && ASSIGNMENT_WORD.test(w.text)) continue;
			if (!wordIsStatic(w, false)) return false;
		}
	}
	if (!sensitive) return true;
	let args = spelled.slice(end + 1);
	if (base === "[") {
		if (args.length > 0 && args[args.length - 1].text === "]") args = args.slice(0, -1);
	} else if (base === "[[") {
		if (args.length > 0 && args[args.length - 1].text === "]]") args = args.slice(0, -1);
	} else if (base === "printf") {
		const prefix: SpelledWord[] = [];
		for (const w of args) {
			prefix.push(w);
			// Quote removal happens before argv, so a quoted `--` is the same
			// end-of-options word as a bare one.
			if (w.text === "--") continue;
			break;
		}
		args = prefix;
	}
	return args.every((w) => wordIsStatic(w, base === "git"));
}

/** One `printf` conversion in the approved grammar (Requirement 11); `%n` and every other specifier are outside it. */
const PRINTF_CONVERSION = /^%[-+ #0]*[0-9]*(\.[0-9]+)?[bqscdiouxXeEfFgGaA]/;

/**
 * True when a `printf` format is only literal text, `%%` and approved
 * conversions (Requirement 11). `%n` assigns a variable, so a format outside
 * this grammar fails closed instead of being guessed at.
 */
function printfFormatReadOnly(format: string): boolean {
	for (let i = 0; i < format.length; i++) {
		if (format[i] !== "%") continue;
		if (format[i + 1] === "%") {
			i++;
			continue;
		}
		const m = PRINTF_CONVERSION.exec(format.slice(i));
		if (m === null) return false;
		i += m[0].length - 1;
	}
	return true;
}

/**
 * Index of the command word in a parsed segment's words after allowed
 * assignment/timeout/time prefixes are skipped, or -1 when a prefix is not
 * allowed. The final command word is found first, so every prefix is judged
 * against it: `IFS= read -r l` accepts the `IFS` prefix because the command is
 * `read`, not the word that follows the prefix. A segment of only assignments
 * reports -1 here; such a segment is judged by Requirement 3, so the caller
 * keeps the existing stand-alone-assignment behavior.
 */
function skipSegmentPrefix(words: WordToken[]): number {
	const end = finalCommandIndex(words);
	if (end === -1) return -1;
	let idx = 0;
	while (idx < end) {
		const w = words[idx];
		if (!w.quoted && ASSIGNMENT_WORD.test(w.text)) {
			if (!assignmentPrefixReadOnly(w.text, words[end].text)) return -1;
			idx++;
			continue;
		}
		if (!w.quoted && w.text === "timeout") {
			const next = skipTimeoutPrefix(words, idx);
			if (next === -1 || next > end) return -1;
			idx = next;
			continue;
		}
		if (!w.quoted && w.text === "time") {
			idx++;
			if (idx < end && (words[idx].text === "-p" || words[idx].text === "--portability")) idx++;
			continue;
		}
		return -1;
	}
	return idx;
}

/**
 * Index of the final command word of a word list, walking the prefixes
 * (assignments, `timeout`, `time`) forward without judging them so the
 * command word is known before any prefix is checked, or -1 when no command
 * word follows the prefixes (a standalone assignment segment).
 */
function finalCommandIndex(words: WordToken[]): number {
	let idx = 0;
	while (idx < words.length) {
		const w = words[idx];
		if (!w.quoted && ASSIGNMENT_WORD.test(w.text)) {
			idx++;
			continue;
		}
		if (!w.quoted && w.text === "timeout") {
			const next = skipTimeoutPrefix(words, idx);
			// An unknown timeout option leaves `timeout` in command position, where
			// the allowlist rejects it: never let it read as "no command word".
			if (next === -1) return idx;
			idx = next;
			continue;
		}
		if (!w.quoted && w.text === "time") {
			idx++;
			if (idx < words.length && (words[idx].text === "-p" || words[idx].text === "--portability")) idx++;
			continue;
		}
		return idx;
	}
	return -1;
}

/**
 * Raw spellings of one segment's words, quotes and escapes kept (Requirement 1,
 * C1). `WordToken.text` has already lost the quotes and escapes, so `l\s` and
 * `$'ls'` both read as `ls` there; only the raw spelling shows what bash runs.
 * Split on the same characters as tokenizeWords so index `i` here is word `i`
 * of `tokenizeWords(segment)`.
 */
function rawWordSpellings(raw: string, commandIndex: number): string[] | null {
	const out: string[] = [];
	let buf = "";
	let quote: "'" | '"' | "$'" | null = null;
	let escaped = false;
	const push = (): void => {
		// An empty word (only quote delimiters, `''` / `""` / `$''`) is no word in
		// tokenizeWords either; dropping it here keeps the two word lists aligned.
		if (buf !== "" && !/^(?:''|""|\$'')+$/.test(buf)) out.push(buf);
		buf = "";
	};
	for (let i = 0; i < raw.length; i++) {
		const c = raw[i];
		if (escaped) {
			buf += c;
			escaped = false;
			continue;
		}
		if (quote !== null) {
			buf += c;
			if (c === "\\" && quote !== "'") {
				if (i + 1 < raw.length) buf += raw[++i];
				continue;
			}
			if (c === (quote === "$'" ? "'" : quote)) quote = null;
			continue;
		}
		if (c === "\\") {
			buf += c;
			escaped = true;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			buf += c;
			continue;
		}
		if (c === "$" && raw[i + 1] === "'") {
			quote = "$'";
			buf += "$'";
			i++;
			continue;
		}
		if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === ">" || c === "<") {
			push();
			// A redirect target can spell the very same word as the command (`<ls ls`).
			if ((c === ">" || c === "<") && out.length <= commandIndex) return null;
			continue;
		}
		buf += c;
	}
	push();
	return out;
}

/**
 * True when word `idx` of one segment is a bare command name (Requirement 1,
 * C1): its raw spelling must equal the decoded text (so nothing was quoted,
 * escaped or ANSI-C decoded) and hold no `/`, `\` or `$`. A path, quote,
 * backslash or ANSI-C spelling (`/tmp/x/ls`, `./ls`, `'ls'`, `l\s`, `$'ls'`)
 * therefore never reaches the allowlist by its base name.
 */
function commandWordIsBare(spelled: SpelledWord[], idx: number): boolean {
	const w = spelled[idx];
	if (w === undefined || w.raw !== w.text) return false;
	return !/[/\\$]/.test(w.raw);
}

/** True when the command word of one parsed segment is the bare name `name`, so the read/memory_pressure handlers accept exactly the same spellings as wordsAreReadOnly. The raw spelling is paired with `tokenizeWords(segment.raw)`, not with `segment.words`: the parser drops leading assignments and redirects from `words`, so indexing `words` by a raw spelling position compares two different words (`IFS= read -r line` read as the prefix `IFS=` and lost the `read` command). */
function segmentCommandIs(segment: BashSegment, name: string): boolean {
	const spelled = spelledWords(segment.raw, tokenizeWords(segment.raw));
	if (spelled === null) return false;
	const idx = skipSegmentPrefix(spelled);
	if (idx === -1 || idx >= spelled.length) return false;
	return commandWordIsBare(spelled, idx) && spelled[idx].text === name;
}

/** True when the read builtin in one parsed segment only fills plain variables. Judged on the segment's words, where redirect operators/targets (and the fd fragments `2>&1` leaves in a plain token split) are already removed, so `read x < data.txt` stays allowed. */
function readSegmentReadOnly(segment: BashSegment): boolean {
	if (!segmentCommandIs(segment, "read")) return false;
	const idx = skipSegmentPrefix(segment.words);
	return readArgsReadOnly(segment.words.slice(idx + 1));
}

/** True when memory_pressure in one parsed segment changes no system state: bare or -Q only (see memoryPressureArgsReadOnly). Judged on the segment's words so redirections like `2>&1` never count as arguments. */
function memoryPressureSegmentReadOnly(segment: BashSegment): boolean {
	if (!segmentCommandIs(segment, "memory_pressure")) return false;
	const idx = skipSegmentPrefix(segment.words);
	return memoryPressureArgsReadOnly(segment.words.slice(idx + 1).map((w) => w.text));
}

/** The parsed segment's argument words after the command word (redirects and leading assignments already removed by parseBash), or null when no command word follows an allowed prefix. */
function segmentArgWords(segment: BashSegment): BashWord[] | null {
	const idx = skipSegmentPrefix(segment.words);
	return idx === -1 ? null : segment.words.slice(idx + 1);
}

/**
 * True when one ssh segment is exactly `ssh [-o BatchMode=yes|no|ConnectTimeout=N | -p PORT]* host 'C'`:
 * unquoted option/host words, exactly one single-quote pair in the raw segment holding C, no heredocs,
 * and C (1-1000 printable-ASCII chars, no shell-divergent characters) itself read-only under a fresh
 * ctx. Every failure is named `ssh-form`, overwriting any reason the inner judgment recorded.
 */
function sshSegmentReadOnly(segment: BashSegment): boolean {
	if (!segmentCommandIs(segment, "ssh")) return denyAs("ssh-form");
	if (segment.heredocs.length !== 0) return denyAs("ssh-form");
	const args = segmentArgWords(segment);
	if (args === null) return denyAs("ssh-form");
	let i = 0;
	while (i < args.length && !args[i].quoted && (args[i].text === "-o" || args[i].text === "-p")) {
		const val = args[i + 1];
		if (val === undefined || val.quoted) return denyAs("ssh-form");
		const ok = args[i].text === "-o"
			? /^(?:BatchMode=(?:yes|no)|ConnectTimeout=[1-9][0-9]{0,3})$/.test(val.text)
			: /^[1-9][0-9]{0,4}$/.test(val.text);
		if (!ok) return denyAs("ssh-form");
		i += 2;
	}
	if (args.length - i !== 2) return denyAs("ssh-form");
	const host = args[i];
	const remote = args[i + 1];
	if (host.quoted || !/^(?:[A-Za-z0-9_][A-Za-z0-9._-]{0,63}@)?[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(host.text)) return denyAs("ssh-form");
	if (!remote.quoted) return denyAs("ssh-form");
	const raw = segment.raw;
	if (raw.includes('"') || raw.split("'").length - 1 !== 2) return denyAs("ssh-form");
	const first = raw.indexOf("'");
	if (raw.slice(first + 1, raw.lastIndexOf("'")) !== remote.text) return denyAs("ssh-form");
	const c = remote.text;
	if (c.length < 1 || c.length > 1000) return denyAs("ssh-form");
	if (!/^[\x20-\x7E]*$/.test(c)) return denyAs("ssh-form");
	if (/[`$\\(){}<>!#]/.test(c)) return denyAs("ssh-form");
	if (c.replaceAll("&&", "").includes("&")) return denyAs("ssh-form");
	if (c.split(" ").some((p) => p.startsWith("="))) return denyAs("ssh-form");
	// orca on the remote host is never read-only (fail closed on any `orca` word).
	if (/\borca\b/.test(c)) return denyAs("ssh-form");
	const ctx = buildReadOnlyCtx(c);
	if (ctx === null) return denyAs("ssh-form");
	const innerReadOnly = readOnlyCommandLine(c, false, ctx);
	if (!innerReadOnly) return denyAs("ssh-form");
	return true;
}

/** True when tokenized words form a read-only call: allowed assignment/timeout/time prefixes skipped, then a bare allowlisted command word with argument rules. No other wrapper (sudo, env with a command, nohup, bash -c, eval, ...) is allowed. `raw` is the segment text the words came from, used to judge each word by its raw spelling. */
function wordsAreReadOnly(words: WordToken[], raw: string, segment?: BashSegment): boolean {
	// An ANSI-C word whose escapes cannot be decoded with certainty has
	// an unknown real value: fail closed.
	if (words.some((w) => w.uncertain)) return deny("shell-form-unproven");
	if (segment !== undefined && (segment.words.some((w) => w.uncertain) || segment.assignments.some((w) => w.uncertain))) {
		return deny("shell-form-unproven");
	}
	// The command word is found before any prefix is judged (Requirement 2): a
	// segment of only assignments has no command word, so it is judged by
	// Requirement 3's safe-name rule rather than by the prefix allowlist.
	const end = finalCommandIndex(words);
	if (segment === undefined) return deny("shell-form-unproven");
	const parsedCommand = segment.words[finalCommandIndex(segment.words)];
	if (parsedCommand?.text !== words[end]?.text) return deny("shell-form-unproven");
	const spelled = spelledWords(raw, words, end === -1 ? words.length : end);
	if (spelled === null) return deny("shell-form-unproven");
	// A segment of only assignments sets shell state, so every assigned name must
	// be safe (Requirement 3): `PATH=/tmp/x; ls` changes what the next segment
	// runs. `+=` and array forms never reach here (ASSIGNMENT_WORD does not match
	// them), so they fall through to the command-word allowlist and fail.
	if (end === -1) return checked(words.every((w) => !(ASSIGNMENT_WORD.test(w.text)) || isSafeShellName(assignmentName(w.text))), "assignment");
	let idx = 0;
	while (idx < end) {
		const w = words[idx];
		if (!w.quoted && ASSIGNMENT_WORD.test(w.text)) {
			if (!assignmentPrefixReadOnly(w.text, words[end].text)) return deny("assignment");
			idx++;
			continue;
		}
		if (!w.quoted && w.text === "timeout") {
			const next = skipTimeoutPrefix(words, idx);
			if (next === -1 || next > end) return deny("wrapper");
			idx = next;
			continue;
		}
		if (!w.quoted && w.text === "time") {
			idx++;
			if (idx < end && (words[idx].text === "-p" || words[idx].text === "--portability")) idx++;
			continue;
		}
		return deny("wrapper");
	}
	if (idx !== end) return deny("shell-form-unproven");
	if (!commandWordIsBare(spelled, end)) return deny("shell-form-unproven");
	const base = parsedCommand.text;
	const rest = spelled.slice(end + 1);
	const args = rest.map((w) => w.text);
	// The `-v`/`-R` unaries of `[`, `test` and `[[` evaluate their operand as a
	// variable name or nameref (Requirement 8, C8).
	if ((base === "[" || base === "test" || base === "[[") && args.some((a) => a === "-v" || a === "-R")) {
		return deny("shell-form-unproven");
	}
	// `export` without arguments only lists; `-p` lists explicitly. Any operand
	// (including `-n`, `-f`) exports a name or function that changes later
	// segments (Requirement 3, C3).
	if (base === "export") {
		return checked(rest.length === 0 || (rest.length === 1 && !rest[0].quoted && rest[0].text === "-p"), "assignment");
	}
	// For `printf`, only a `-v` option assigns a variable, and it assigns before
	// the format operand runs (Requirement 3, C3). The format itself must stay
	// inside the approved conversion grammar, since `%n` also assigns a
	// variable (Requirement 11). Data words after the format operand are data
	// and stay untouched here.
	if (base === "printf") {
		for (const w of rest) {
			// Quote removal happens before argv, so a quoted `--` also ends options.
			if (w.text === "--") continue;
			if (w.text.startsWith("-v")) return deny("printf-v");
			return checked(printfFormatReadOnly(w.text), "printf-v");
		}
		return true;
	}
	if (READONLY_WORDS.has(base)) {
		if (base === "env") return checked(rest.length === 0, "env-command");
		return true;
	}
	// Count empty quoted positional words (`""`, `''`) for positional-sensitive handlers.
	const fullArgs = (): string[] | null => {
		const full = tokenizeWords(raw, true);
		const at = finalCommandIndex(full);
		return at !== -1 && full[at].text === base ? full.slice(at + 1).map((w) => w.text) : null;
	};
	switch (base) {
		case "sort":
			return checked(sortArgsReadOnly(args), "tool-subcommand");
		case "file":
			return checked(fileArgsReadOnly(args), "tool-subcommand");
		case "date":
			return checked(dateArgsReadOnly(args), "tool-subcommand");
		case "hostname":
			return checked(hostnameArgsReadOnly(args), "tool-subcommand");
		case "rg":
			return checked(rgArgsReadOnly(args), "tool-subcommand");
		case "tree":
			return checked(treeArgsReadOnly(args), "tool-subcommand");
		case "uniq":
			return checked(uniqArgsReadOnly(args), "tool-subcommand");
		case "xxd":
			return checked(xxdArgsReadOnly(args), "tool-subcommand");
		case "yq":
			return checked(yqArgsReadOnly(args), "tool-subcommand");
		case "fd":
			return checked(fdArgsReadOnly(args), "tool-subcommand");
		case "find":
			return checked(findArgsReadOnly(args), "find-write");
		case "sed":
			return checked(sedArgsReadOnly(rest), "sed-write");
		case "awk":
		case "gawk":
		case "mawk":
		case "nawk": {
			const a = fullArgs();
			return checked(a !== null && awkArgsReadOnly(a), "awk");
		}
		case "xargs":
			return checked(xargsArgsReadOnly(rest), "xargs");
		case "git": {
			if (parseGitInvocation(args).subcommand === "ls-remote") {
				const segArgs = segment === undefined ? null : segmentArgWords(segment);
				return checked(segArgs !== null && segment !== undefined && !/''|""/.test(segment.raw) && gitArgsReadOnly(segArgs.map((w) => w.text)), "tool-subcommand");
			}
			const a = fullArgs();
			return checked(a !== null && gitArgsReadOnly(a), "tool-subcommand");
		}
		case "gh": {
			if (args[0] === "auth" && args[1] === "status") {
				const segArgs = segment === undefined ? null : segmentArgWords(segment);
				return checked(segArgs !== null && segment !== undefined && !/''|""/.test(segment.raw) && ghArgsReadOnly(segArgs.map((w) => w.text)), "tool-subcommand");
			}
			return checked(ghArgsReadOnly(args), "tool-subcommand");
		}
		case "ssh":
			return segment !== undefined ? sshSegmentReadOnly(segment) : denyAs("ssh-form");
		case "tasklist": {
			const segArgs = segment === undefined ? null : segmentArgWords(segment);
			return checked(segArgs !== null && segment !== undefined && !/''|""/.test(segment.raw) && segArgs.length === 0, "tool-subcommand");
		}
		case "flutter":
			return checked(flutterArgsReadOnly(args), "tool-subcommand");
		case "dart":
			return checked(dartArgsReadOnly(args), "tool-subcommand");
		case "orca":
		case "node": {
			if (base === "orca") {
				if (!segmentCommandIs(segment, "orca")) return deny("tool-subcommand");
				if (words.slice(0, end).some((w) => !w.quoted && ASSIGNMENT_WORD.test(w.text))) return deny("assignment");
			}
			// Judge the parsed segment's words, the ones the shell hands to the command: `args` still holds redirection operands
			// (`<<< spec`) and loses empty quoted words (`node '' --test` runs stdin as the script). An input redirection
			// (here-string, here-document, `< file`, `<(...)`; the here-document body is cut before the parse, so its `<<` is read from the raw text) can feed node code or option values, so only `< /dev/null` stays.
			const segArgs = segmentArgWords(segment);
			const feedsInput =
				segment.heredocs.length > 0 || /<<|[<>]\(/.test(segment.raw) ||
				segment.redirects.some((r) => r.op.includes("<") && (r.target !== "/dev/null" || (base === "orca" && r.op !== "<")));
			// The parser reads digits right after a closing quote (`'spec'1>/dev/null`) as a file descriptor and drops them, while the shell
			// keeps them in the word (`spec1`). Digits followed by a redirection that do not start a word are refused rather than guessed.
			const gluedDescriptor = /[^\s;|&()<>0-9][0-9]+[<>]/.test(segment.raw);
			// A `#` that starts a word begins a shell comment: the following words never reach the command.
			const comment = /(?:^|\s)#/.test(segment.raw);
			const checkArgs = base === "orca" ? orcaArgsReadOnly : nodeArgsReadOnly;
			return checked(segArgs !== null && !feedsInput && !gluedDescriptor && !comment && !/''|""/.test(segment.raw) && checkArgs(segArgs.map((w) => w.text)), "tool-subcommand");
		}
		case "python":
		case "python3":
			return checked(pythonArgsReadOnly(args), "tool-subcommand");
		case "npm":
		case "pnpm":
		case "yarn":
			return checked(pkgArgsReadOnly(args), "tool-subcommand");
		case "pip":
		case "pip3":
			return checked(pipArgsReadOnly(args), "tool-subcommand");
		case "docker":
			return checked(dockerArgsReadOnly(args), "tool-subcommand");
		case "pi":
			return checked(segment !== undefined && piArgsReadOnly(segment), "tool-subcommand");
		case "adb":
			return checked(args.length >= 1 && args[0] === "devices", "adb");
		case "curl":
			return checked(curlArgsReadOnly(args), "tool-subcommand");
		case "wget":
			return checked(wgetArgsReadOnly(args), "tool-subcommand");
		case "PlistBuddy":
			return checked(plistBuddyArgsReadOnly(args), "tool-subcommand");
		case "ffprobe":
			return checked(ffprobeArgsReadOnly(words, idx), "tool-subcommand");
		case "lsof":
			return checked(lsofArgsReadOnly(args), "tool-subcommand");
		case "read":
			return checked(segment !== undefined && readSegmentReadOnly(segment), "tool-subcommand");
		case "memory_pressure":
			return checked(segment !== undefined && memoryPressureSegmentReadOnly(segment), "tool-subcommand");
		default:
			return deny(WRAPPER_WORDS.has(base) ? "wrapper" : "not-listed");
	}
}

/** True when one segment is read-only: quoted heredoc bodies are data, unquoted heredoc bodies run $(...)/backtick substitutions (checked as further segments, plain text stays data), and $(...)/backtick/<(...) bodies are checked as further segments. */
function segmentIsReadOnly(seg: string, ctx: ReadOnlyCtx): boolean {
	// `${name:=word}` / `${name=word}` assign shell state from inside an expansion
	// (Requirement 3, C3), so they are rejected before any word judgement.
	if (hasParameterAssignment(seg)) return deny("assign-expansion");
	let core = seg;
	const docs = findHeredocRanges(seg);
	for (const d of docs.bodies) {
		if (!d.quoted) {
			for (const body of findHeredocBodySubstitutions(seg.slice(d.start, d.end))) {
				if (!readOnlyCommandLine(body, false, ctx)) {
					return denyAs("substitution");
				}
			}
		}
	}
	if (docs.strip.length > 0) {
		let out = "";
		let pos = 0;
		for (const [s, e] of docs.strip) {
			out += seg.slice(pos, s);
			pos = e;
		}
		out += seg.slice(pos);
		core = out;
	}
	// Parsed before substitutions are blanked below, so the pi check sees
	// the segment's real positional words (redirections removed by the
	// parser) and any substitution attached to the invocation.
	// Arithmetic contexts of this segment under the line-wide ctx (Requirement 7), judged on the heredoc-stripped text before substitutions are blanked.
	if (!segmentArithmeticReadOnly(core, ctx)) return deny("shell-form-unproven");
	const parsedSegments = parseBash(core);
	// Static-argument contract (Requirement 11) on the original words, before
	// substitutions are blanked below and their spellings lost.
	if (!segmentStaticArgsReadOnly(core)) return deny("non-static-arg");
	const subs = findSubstitutions(core);
	for (const sub of subs) {
		if (!readOnlyCommandLine(sub.body, false, ctx)) {
			return denyAs("substitution");
		}
	}
	// A substitution must land in a standalone assignment value or after the command word, never build the command bash runs.
	for (const sub of subs) {
		let probe = "";
		let pos = 0;
		for (const r of [...subs].sort((a, b) => a.start - b.start)) {
			// Other substitutions must not split the same assignment word (`n=$(ls)$(date)`).
			probe += core.slice(pos, r.start) + (r === sub ? "\u0001" : "\u0002");
			pos = r.end;
		}
		const words = tokenizeWords(probe + core.slice(pos));
		const si = words.findIndex((w) => w.text.includes("\u0001"));
		const end = finalCommandIndex(words);
		if (end === -1 && si !== -1 && !words[si].quoted && ASSIGNMENT_WORD.test(words[si].text)) continue;
		if (si === -1 || end === -1 || si <= end) return deny("substitution");
	}
	if (subs.length > 0) {
		let out = "";
		let pos = 0;
		for (const r of [...subs].sort((a, b) => a.start - b.start)) {
			out += core.slice(pos, r.start);
			out += " ";
			pos = r.end;
		}
		out += core.slice(pos);
		core = out;
	}
	if (!hasAllowedRedirectionsOnly(core)) return deny("output-redirection");
	return wordsAreReadOnly(tokenizeWords(core), core, parsedSegments.length === 1 ? parsedSegments[0] : undefined);
}

/** Compound frames opened by `(`, `{`, for/while/until, or if across segments. */
type CompoundFrame = "paren" | "brace" | "loop" | "if";

/** Text after `kw` when s is exactly kw or starts with kw plus a word boundary (whitespace, `)`, or `}` so `done)` still counts), else null. */
function matchKeyword(s: string, kw: string): string | null {
	if (s === kw) return "";
	if (s.startsWith(kw) && /[\s)}]/.test(s[kw.length])) return s.slice(kw.length).trim();
	return null;
}

/** True when rest is empty or only allowed redirections (judged on a dummy `true` command, which must stay the only word). */
function redirectOnlyIsReadOnly(rest: string, ctx: ReadOnlyCtx): boolean {
	const t = rest.trim();
	if (t === "") return true;
	if (!/^(\d*\s*[<>]|&>)/.test(t)) return deny("shell-form-unproven");
	// A group or loop redirection fed by a read-only process substitution (`done < <(ls)`) stays read-only: vet each body like any other substitution, then judge the rest as plain redirections.
	for (const sub of findSubstitutions(t)) {
		if (!readOnlyCommandLine(sub.body, false, ctx)) {
			return denyAs("substitution");
		}
	}
	let blanked = t;
	for (const r of [...findSubstitutions(t)].sort((a, b) => b.start - a.start)) {
		blanked = blanked.slice(0, r.start) + " x " + blanked.slice(r.end);
	}
	const probe = `true ${blanked}`;
	const segs = parseBash(probe);
	if (segs.length !== 1 || segs[0].words.length !== 1 || segs[0].words[0].text !== "true") return deny("shell-form-unproven");
	return checked(hasAllowedRedirectionsOnly(probe), "output-redirection");
}

/** Index of the first `)` in s that closes a paren opened before s (local `(`, `$(`, `<(` etc. balance out first), quote- and backtick-aware; -1 when there is none. */
function findOuterClose(s: string): number {
	let depth = 0;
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
				const close = closeBacktick(s, i);
				if (close === -1) return -1;
				i = close;
				continue;
			}
			if (quote === '"' && c === "$" && s[i + 1] === "(") {
				depth++;
				i++;
			}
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
		if (c === "`") {
			const close = closeBacktick(s, i);
			if (close === -1) return -1;
			i = close;
			continue;
		}
		if (c === "(") depth++;
		else if (c === ")") {
			if (depth === 0) return i;
			depth--;
		}
	}
	return -1;
}

/** True when a `for NAME [in words]` header runs nothing but read-only substitutions and carries no redirection. findSubstitutions covers only $(...), backticks and <(...); any substitution parseBash still reports after those are blanked (a >(…) process substitution, whose body runs while the header expands) fails closed, matching how plain segments treat >(…). */
function forHeaderIsReadOnly(header: string, ctx: ReadOnlyCtx): boolean {
	const rest = matchKeyword(header, "for");
	if (rest === null || rest.startsWith("((")) return deny("shell-form-unproven");
	const m = /^(\S+)(\s+in(\s+[\s\S]*)?)?$/.exec(rest);
	// The loop variable is set by the header, so only a safe name may receive it
	// (Requirement 3): `for PATH in /tmp; do ls; done` changes what the body runs.
	if (m === null) return deny("shell-form-unproven");
	if (!isSafeShellName(m[1])) return deny("assignment");
	const subs = findSubstitutions(header);
	for (const sub of subs) {
		if (!readOnlyCommandLine(sub.body, false, ctx)) {
			return denyAs("substitution");
		}
	}
	let blanked = header;
	for (const r of [...subs].sort((a, b) => b.start - a.start)) {
		blanked = blanked.slice(0, r.start) + " x " + blanked.slice(r.end);
	}
	const parsed = parseBash(blanked);
	return checked(parsed.length === 1 && parsed[0].redirects.length === 0 && parsed[0].substitutions.length === 0, "shell-form-unproven");
}

/** Index of the `)` matching the `(` at openIdx, quote- and substitution-aware; -1 when unbalanced. `$(...)`, backticks and `<(...)`/`>(...)` spans are skipped whole (their bodies are vetted separately as substitutions). */
function matchBalancedClose(s: string, openIdx: number): number {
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
			if (c === (quote === '"' ? '"' : "'")) {
				quote = null;
				continue;
			}
			if (quote === '"' && c === "`") {
				const close = closeBacktick(s, i);
				if (close === -1) return -1;
				i = close;
				continue;
			}
			if (quote === '"' && c === "$" && s[i + 1] === "(") {
				const close = matchCloseParen(s, i + 1);
				if (close === -1) return -1;
				i = close;
			}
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
		if (c === "`") {
			const close = closeBacktick(s, i);
			if (close === -1) return -1;
			i = close;
			continue;
		}
		if ((c === "$" || c === "<" || c === ">") && s[i + 1] === "(") {
			const close = matchCloseParen(s, i + 1);
			if (close === -1) return -1;
			i = close;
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

/** Judgment context computed once from the outermost line (Requirement 6/7): `valueSet` says the line itself puts a non-decimal value into a variable, so every arithmetic context on the line, nested bodies included, must stay literal-only. Passed unchanged into every re-entry; never recomputed inside one. */
interface ReadOnlyCtx {
	valueSet: boolean;
}

/** One arithmetic context (Requirement 7): the blankable raw span [start, end) and the interior text the rule judges. A `cfor` span's interior keeps its `;` separators and is judged part by part. */
interface ArithmeticSpan {
	start: number;
	end: number;
	inner: string;
	cfor: boolean;
}

/** True when parentheses balance in arithmetic text that already passed its character allowlist. */
function parensBalanced(t: string): boolean {
	let depth = 0;
	for (const ch of t) {
		if (ch === "(") depth++;
		else if (ch === ")") {
			depth--;
			if (depth < 0) return false;
		}
	}
	return depth === 0;
}

/**
 * True when one arithmetic interior is read-only (Requirement 7, C7/C9).
 * Any `$`, backtick, quote or backslash fails first, so no executable body or
 * nested expansion can hide inside a span. When the line set a value
 * (`valueSet`), only digits and operators may remain: a name would make bash
 * evaluate the value the line stored (`x='a[$(touch p)]'` read by `$((x))`).
 * Otherwise names may be read (their values come from the trusted
 * environment or decimal literals), but a subscript fails and every
 * assignment target (`=`, `+=`, ..., `++`, `--`) must be a safe name, so
 * `$((PATH=0))` cannot change what a later segment runs.
 */
function arithmeticTextReadOnly(t: string, valueSet: boolean): boolean {
	if (/[$`'"\\]/.test(t)) return false;
	if (valueSet) {
		return /^[0-9\s+\-*/%<>=!&|^~?:,()]*$/.test(t) && !/[0-9)]\s+[0-9(]/.test(t) && parensBalanced(t);
	}
	if (t.includes("[") || t.includes("]")) return false;
	if (!/^[A-Za-z0-9_\s+\-*/%<>=!&|^~?:,()]*$/.test(t)) return false;
	if (/[A-Za-z0-9_)]\s+[A-Za-z0-9_(]/.test(t)) return false;
	if (!parensBalanced(t)) return false;
	for (const m of t.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*(?:<<=|>>=|\+=|-=|\*=|\/=|%=|&=|\^=|\|=|\+\+|--|=(?!=))/g)) {
		if (!isSafeShellName(m[1])) return false;
	}
	for (const m of t.matchAll(/(?:\+\+|--)\s*([A-Za-z_][A-Za-z0-9_]*)/g)) {
		if (!isSafeShellName(m[1])) return false;
	}
	return true;
}

/** True when one collected arithmetic span is read-only under `valueSet`; a C-style for header is judged as its three `;`-separated parts. */
function arithmeticSpanReadOnly(span: ArithmeticSpan, valueSet: boolean): boolean {
	if (!span.cfor) return arithmeticTextReadOnly(span.inner, valueSet);
	const parts = span.inner.split(";");
	return parts.length === 3 && parts.every((p) => arithmeticTextReadOnly(p, valueSet));
}

/** The arithmetic interiors of one `${...}` body (Requirement 7): the offset and length of `${name:off[:len]}` (not `:-`, `:=`, `:?`, `:+`) and a subscript other than `@`/`*`; null when the body is unclassifiable, so the caller fails closed. `base` is the body's offset in the scanned string. */
function parameterArithmeticSpans(body: string, base: number): ArithmeticSpan[] | null {
	const out: ArithmeticSpan[] = [];
	const name = /^#?([A-Za-z_][A-Za-z0-9_]*|[@*#?$!0-9-])/.exec(body);
	if (name === null) return body === "" ? null : out;
	let rest = body.slice(name[0].length);
	let at = base + name[0].length;
	if (rest.startsWith("[")) {
		let depth = 0;
		let close = -1;
		for (let k = 0; k < rest.length; k++) {
			if (rest[k] === "[") depth++;
			else if (rest[k] === "]") {
				depth--;
				if (depth === 0) {
					close = k;
					break;
				}
			}
		}
		if (close === -1) return null;
		const sub = rest.slice(1, close);
		if (sub !== "@" && sub !== "*") out.push({ start: at + 1, end: at + close, inner: sub, cfor: false });
		rest = rest.slice(close + 1);
		at += close + 1;
	}
	if (rest.startsWith(":") && rest.length > 1 && !"-=?+".includes(rest[1])) {
		const off = rest.slice(1);
		const sep = off.indexOf(":");
		if (sep === -1) {
			out.push({ start: at + 1, end: at + rest.length, inner: off, cfor: false });
		} else {
			out.push({ start: at + 1, end: at + 1 + sep, inner: off.slice(0, sep), cfor: false });
			out.push({ start: at + 2 + sep, end: at + rest.length, inner: off.slice(sep + 1), cfor: false });
		}
	}
	return out;
}

/**
 * Every arithmetic context of `s` (Requirement 7), or null when one is
 * unbalanced or unclassifiable (fail closed). The scan is quote-aware:
 * single-quoted data holds no expansion, double-quoted text still expands.
 * `standalone` also collects provably arithmetic `((...))` spans (strict
 * text only; anything else starting with `((` stays nested subshells for
 * the structural judge) and C-style `for ((...))` headers. `[[ ]]` numeric
 * operands are normalized to the name or digits they read (`$x`, `"$x"`,
 * `${x}` all read `x`); any richer spelling keeps its `$` and fails the
 * inert-interior rule.
 */
function collectArithmeticSpans(s: string, standalone: boolean): ArithmeticSpan[] | null {
	const out: ArithmeticSpan[] = [];
	const headers = standalone ? findCStyleForHeaders(s) : [];
	if (headers === null) return null;
	let quote: "'" | '"' | null = null;
	let escaped = false;
	let paramDepth = 0;
	for (let i = 0; i < s.length; i++) {
		const header = headers.find((h) => h.head === i);
		if (header !== undefined && quote === null) {
			out.push({ start: header.head, end: header.end + 1, inner: s.slice(header.head + 2, header.end - 1), cfor: true });
			i = header.end;
			continue;
		}
		const c = s[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			continue;
		}
		if (c === "'" && quote === null) {
			quote = "'";
			continue;
		}
		if (c === '"') {
			quote = quote === '"' ? null : '"';
			continue;
		}
		if (c === "$" && s[i + 1] === "(" && s[i + 2] === "(") {
			const close = matchCloseParen(s, i + 1);
			if (close === -1 || s[close - 1] !== ")") return null;
			out.push({ start: i, end: close + 1, inner: s.slice(i + 3, close - 1), cfor: false });
			i = close;
			continue;
		}
		if (c === "$" && s[i + 1] === "[") {
			let depth = 0;
			let close = -1;
			for (let k = i + 1; k < s.length; k++) {
				if (s[k] === "[") depth++;
				else if (s[k] === "]") {
					depth--;
					if (depth === 0) {
						close = k;
						break;
					}
				}
			}
			if (close === -1) return null;
			out.push({ start: i, end: close + 1, inner: s.slice(i + 2, close), cfor: false });
			i = close;
			continue;
		}
		if (c === "}" && paramDepth > 0) paramDepth--;
		if (c === "$" && s[i + 1] === "{") {
			if (++paramDepth > 32) return null;
			let depth = 0;
			let close = -1;
			for (let k = i + 1; k < s.length; k++) {
				if (s[k] === "{") depth++;
				else if (s[k] === "}") {
					depth--;
					if (depth === 0) {
						close = k;
						break;
					}
				}
			}
			if (close === -1) return null;
			const spans = parameterArithmeticSpans(s.slice(i + 2, close), i + 2);
			if (spans === null) return null;
			out.push(...spans);
			// Do not skip to `close`: the body (default, pattern, replacement)
			// is expanded too, so keep scanning it in place; the nested spans
			// keep their offsets in `s` and the current quote state applies.
			continue;
		}
		if (quote === null && c === "[" && s[i + 1] === "[" && (i === 0 || /[\s;|&()]/.test(s[i - 1]))) {
			const close = s.indexOf("]]", i + 2);
			if (close === -1) return null;
			const body = s.slice(i + 2, close);
			for (const m of body.matchAll(/(\S+)\s+-(?:eq|ne|lt|le|gt|ge)\s+(\S+)/g)) {
				const at = i + 2 + (m.index ?? 0);
				for (const [raw, start] of [[m[1], at], [m[2], at + m[0].length - m[2].length]] as Array<[string, number]>) {
					const plain = raw.replace(/^["']|["']$/g, "");
					const named = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(plain);
					out.push({ start, end: start + raw.length, inner: named === null ? plain : named[1], cfor: false });
				}
			}
			i = close + 1;
			continue;
		}
		if (standalone && quote === null && c === "(" && s[i + 1] === "(" && (i === 0 || /[\s;|&]/.test(s[i - 1]))) {
			const close = matchBalancedClose(s, i);
			if (close === -1) return null;
			const span = s.slice(i, close + 1);
			if (span.endsWith("))") && isStrictArithmeticText(span.slice(2, -2))) {
				out.push({ start: i, end: close + 1, inner: span.slice(2, -2), cfor: false });
				i = close;
			}
			continue;
		}
	}
	return out;
}

/** Words that put a run-time value into a variable wherever they appear on the remaining raw line (Requirement 7). Counted even as data: over-counting only forces literal arithmetic. */
const VALUE_SETTER_WORDS = new Set(["read", "select", "getopts", "mapfile", "readarray", "declare", "typeset", "local", "let"]);

/**
 * True when the blanked text sets a value bash could later evaluate in
 * arithmetic (Requirement 7): an assignment word whose complete value after
 * quote removal is not a decimal literal, `for NAME in` or the implicit
 * `for NAME;` form, a value-setting builtin word, a `printf` `-v` word, or
 * `${NAME:=`/`${NAME=`. Applied to the line and to every nested executable
 * body by scanValueSet; ambiguity only ever yields true.
 */
function scanValueSetText(s: string): boolean {
	if (hasParameterAssignment(s)) return true;
	// `for NAME in ...` sets NAME from the word list and the implicit `for NAME;`
	// form sets it from the positional parameters; both feed arithmetic (C7).
	// A C-style `for ((...))` header is blanked before this scan, so it never
	// reaches this rule as a named iteration.
	if (/\bfor\s+[A-Za-z_][A-Za-z0-9_]*\s*(?:in\b|[;\n\r]|$)/.test(s)) return true;
	if (/\bprintf\b[^;|&\n]*\s-v/.test(s)) return true;
	for (const w of tokenizeWords(s)) {
		if (VALUE_SETTER_WORDS.has(w.text)) return true;
		const m = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=(.*)$/s.exec(w.text);
		if (m !== null && !/^-?[0-9]+$/.test(m[1])) return true;
	}
	return false;
}

/**
 * Bodies of the executable spans the line re-enters (Requirement 6/7, C10):
 * command substitutions `$(...)`, backticks and process substitutions
 * `<(...)`, plus the substitutions of an unquoted heredoc body. A body is a
 * command line of its own, so a setter inside it runs before the outer
 * arithmetic reads the variable, even when the substitution sits inside double
 * quotes and reaches tokenizeWords as part of one argument word.
 */
function nestedExecutableBodies(s: string): string[] {
	const out: string[] = findSubstitutions(s).map((sub) => sub.body);
	for (const body of findHeredocRanges(s).bodies) {
		if (body.quoted) continue;
		out.push(...findHeredocBodySubstitutions(s.slice(body.start, body.end)));
	}
	return out;
}

/** How many substitution levels scanValueSet descends before it fails closed. */
const VALUE_SET_SCAN_DEPTH = 8;

/**
 * True when the text, or any executable body nested in it, sets a value
 * (Requirement 7): the scan recurses into every command substitution body
 * because tokenizing the raw line alone merges such a body into one argument
 * and drops its setters. Single-quoted data starts no body, so only real
 * executable text is counted; nesting past VALUE_SET_SCAN_DEPTH yields true.
 */
function scanValueSet(s: string): boolean {
	if (scanValueSetText(s)) return true;
	for (const body of nestedExecutableBodies(s)) {
		if (scanValueSetNested(body, 1)) return true;
	}
	return false;
}

/** One recursion step of scanValueSet; `depth` is the number of bodies entered so far. */
function scanValueSetNested(s: string, depth: number): boolean {
	if (scanValueSetText(s)) return true;
	for (const body of nestedExecutableBodies(s)) {
		if (depth >= VALUE_SET_SCAN_DEPTH) return true;
		if (scanValueSetNested(body, depth + 1)) return true;
	}
	return false;
}

/**
 * The one ctx for a whole line, built by the exported entry (Requirement
 * 6/7): collect the arithmetic contexts of the original raw line, reject
 * any that is not inert under the name-reading rule, blank only those
 * validated spans, then scan what remains for value-setting. Null means an
 * arithmetic context already fails outright, whatever `valueSet` would be.
 */
function buildReadOnlyCtx(command: string): ReadOnlyCtx | null {
	const spans = collectArithmeticSpans(command, true);
	if (spans === null) return null;
	for (const span of spans) {
		if (!arithmeticSpanReadOnly(span, false)) return null;
	}
	let blanked = command;
	for (const span of [...spans].sort((a, b) => b.start - a.start)) {
		blanked = blanked.slice(0, span.start) + " ".repeat(span.end - span.start) + blanked.slice(span.end);
	}
	return { valueSet: scanValueSet(blanked) };
}

/** True when every arithmetic context inside one segment satisfies the line-wide ctx (Requirement 7); standalone `((...))` and C-style headers are judged by their own validators under the same ctx. */
function segmentArithmeticReadOnly(seg: string, ctx: ReadOnlyCtx): boolean {
	const spans = collectArithmeticSpans(seg, false);
	if (spans === null) return false;
	return spans.every((span) => arithmeticSpanReadOnly(span, ctx.valueSet));
}

/** True when text holds only arithmetic-safe characters: identifiers, digits, spaces, the operators + - * / % < > = ! & | ^ ~ ? : and comma, with balanced parens inside, and with no two operands juxtaposed (an identifier/number/`)` directly followed by whitespace and another identifier/number/`(` is a command like `rm a`, not arithmetic). Anything else (`$`, backticks, quotes, `;`, newlines, `<(`/`>(` process substitutions) means the span is not provably arithmetic and must be parsed as nested subshells instead. */
function isStrictArithmeticText(t: string): boolean {
	if (t.includes("\n") || t.includes("\r")) return false;
	if (t.includes(">(") || t.includes("<(")) return false;
	if (!/^[A-Za-z0-9\s+\-*/%<>=!&|^~?:,()]*$/.test(t)) return false;
	if (/[A-Za-z0-9_)]\s+[A-Za-z0-9_(]/.test(t)) return false;
	let depth = 0;
	for (const ch of t) {
		if (ch === "(") depth++;
		else if (ch === ")") {
			depth--;
			if (depth < 0) return false;
		}
	}
	return depth === 0;
}

/** When rest begins a balanced `((...))` span, vets it and returns what follows; null when malformed or mutating; undefined when rest does not start with `((`. A span is arithmetic only under the strict rule (exact `))` close plus strict inner text, which holds no expansions and touches only shell variables); anything else starting with `((` is nested subshells vetted as ordinary commands. */
function splitArithmeticCondition(rest: string, ctx: ReadOnlyCtx): string | null | undefined {
	if (!rest.startsWith("((")) return undefined;
	const close = matchBalancedClose(rest, 0);
	if (close === -1) return null;
	const span = rest.slice(0, close + 1);
	if (!span.endsWith("))") || !isStrictArithmeticText(span.slice(2, -2))) {
		if (!readOnlyCommandLine(span, false, ctx)) return null;
	} else if (!arithmeticTextReadOnly(span.slice(2, -2), ctx.valueSet)) {
		deny("shell-form-unproven");
		return null;
	}
	return rest.slice(close + 1).trim();
}

/** True when s is exactly one balanced `((...))` span that is read-only: provably arithmetic spans (strict `))` close plus strict inner text) touch only shell variables, while anything else starting with `((` is nested subshells vetted as ordinary commands, so `((ls) )` may pass and `((rm x) )` is blocked. */
function doubleParenIsReadOnly(s: string, ctx: ReadOnlyCtx): boolean {
	const close = matchBalancedClose(s, 0);
	if (close === -1 || close !== s.length - 1) return deny("shell-form-unproven");
	const span = s.slice(0, close + 1);
	if (span.endsWith("))") && isStrictArithmeticText(span.slice(2, -2))) return checked(arithmeticTextReadOnly(span.slice(2, -2), ctx.valueSet), "shell-form-unproven");
	return readOnlyCommandLine(span.slice(1, -1), false, ctx);
}

/** True when a C-style `for ((init; cond; step))` header span closes with exactly `))`, every substitution body is read-only, and the remaining text is three `;`-separated strict-arithmetic parts. Anything else fails closed. */
function cStyleHeaderIsReadOnly(span: string, ctx: ReadOnlyCtx): boolean {
	if (!span.endsWith("))")) return false;
	// The header is an arithmetic context (Requirement 7): a `$`, backtick,
	// quote or backslash inside fails even when the nested body would be
	// read-only, and each part must satisfy the line-wide ctx, so the loop
	// variable is a safe name and, once the line set a value, literal-only.
	const inner = span.slice(2, -2);
	if (/[$`'"\\]/.test(inner)) return false;
	const parts = inner.split(";");
	return parts.length === 3 && parts.every((p) => arithmeticTextReadOnly(p, ctx.valueSet));
}

/** Spans of `((...))` arithmetic headers of C-style `for ((init; cond; step))` loops: [start] right after the `for` keyword, [head] at the first `(`, [end] at its match. splitSegments cuts these headers at their inner `;`, so [start..end] is blanked to ` x` before structural parsing (each header is vetted read-only first). Returns null when a header is unbalanced. Quoted spans, substitutions, heredoc bodies and `#` comments never start a header. */
function findCStyleForHeaders(command: string): Array<{ start: number; head: number; end: number }> | null {
	const out: Array<{ start: number; head: number; end: number }> = [];
	const strips = findHeredocRanges(command).strip;
	const n = command.length;
	let i = 0;
	while (i < n) {
		if (strips.some(([s, e]) => i >= s && i < e)) {
			i++;
			continue;
		}
		const c = command[i];
		if (c === "\\") {
			i += 2;
			continue;
		}
		if (c === "'") {
			const close = command.indexOf("'", i + 1);
			if (close === -1) return out;
			i = close + 1;
			continue;
		}
		if (c === '"') {
			let j = i + 1;
			while (j < n) {
				const d = command[j];
				if (d === "\\") {
					j += 2;
					continue;
				}
				if (d === "`") {
					const close = closeBacktick(command, j);
					if (close === -1) break;
					j = close + 1;
					continue;
				}
				if (d === "$" && command[j + 1] === "(") {
					const close = matchCloseParen(command, j + 1);
					if (close === -1) break;
					j = close + 1;
					continue;
				}
				if (d === '"') {
					j++;
					break;
				}
				j++;
			}
			i = j;
			continue;
		}
		if (c === "$" && command[i + 1] === "'") {
			let j = i + 2;
			while (j < n) {
				if (command[j] === "\\") {
					j += 2;
					continue;
				}
				if (command[j] === "'") {
					j++;
					break;
				}
				j++;
			}
			i = j;
			continue;
		}
		if (c === "`") {
			const close = closeBacktick(command, i);
			if (close === -1) return out;
			i = close + 1;
			continue;
		}
		if ((c === "$" || c === "<" || c === ">") && command[i + 1] === "(") {
			const close = matchCloseParen(command, i + 1);
			if (close === -1) return out;
			i = close + 1;
			continue;
		}
		if (c === "#") {
			const nl = command.indexOf("\n", i);
			i = nl === -1 ? n : nl + 1;
			continue;
		}
		const atWordStart = i === 0 || /[\s;|&(){}\n]/.test(command[i - 1]);
		if (atWordStart && command.startsWith("for", i) && (i + 3 >= n || /[\s(]/.test(command[i + 3]))) {
			let j = i + 3;
			while (j < n && /\s/.test(command[j])) j++;
			if (command[j] === "(" && command[j + 1] === "(") {
				const close = matchBalancedClose(command, j);
				if (close === -1) return null;
				out.push({ start: i + 3, head: j, end: close });
				i = close + 1;
				continue;
			}
		}
		i++;
	}
	return out;
}

/**
 * True when one split segment is read-only once compound structure is
 * accounted for. splitSegments already cuts loops, ifs, subshells and brace
 * groups at their inner separators, so each segment is a plain command plus
 * leading/trailing structural markers (`for ...`, `do`, `done`, `(`, `)`,
 * `{`, `}`, ...). Markers move frames on the shared stack; the plain part is
 * judged by segmentIsReadOnly. Anything malformed fails closed.
 */
function structuredSegmentIsReadOnly(seg: string, stack: CompoundFrame[], ctx: ReadOnlyCtx): boolean {
	let s = seg.trim();
	for (;;) {
		// A `((...))` span is arithmetic only under the strict rule; anything else starting with `((` is nested subshells vetted as ordinary commands, never a pass-through.
		if (s.startsWith("((")) return doubleParenIsReadOnly(s, ctx);
		if (s.startsWith("(")) {
			stack.push("paren");
			s = s.slice(1).trim();
			continue;
		}
		if (s.startsWith("{") && (s.length === 1 || /\s/.test(s[1]))) {
			stack.push("brace");
			s = s.slice(1).trim();
			continue;
		}
		if (s.startsWith("}") || s.startsWith(")")) {
			const want: CompoundFrame = s.startsWith("}") ? "brace" : "paren";
			if (stack[stack.length - 1] !== want) return deny("shell-form-unproven");
			stack.pop();
			s = s.slice(1).trim();
			if (s === "") return true;
			if (s.startsWith("}") || s.startsWith(")")) continue;
			return redirectOnlyIsReadOnly(s, ctx);
		}
		const forRest = matchKeyword(s, "for");
		if (forRest !== null) {
			if (!forHeaderIsReadOnly(s, ctx)) return false;
			stack.push("loop");
			return true;
		}
		const loopRest = matchKeyword(s, "while") ?? matchKeyword(s, "until");
		if (loopRest !== null) {
			const afterArith = splitArithmeticCondition(loopRest, ctx);
			if (afterArith === null) return deny("shell-form-unproven");
			stack.push("loop");
			if (afterArith !== undefined) {
				if (afterArith === "") return true;
				s = afterArith;
				continue;
			}
			if (loopRest === "") return true;
			s = loopRest;
			continue;
		}
		const ifRest = matchKeyword(s, "if");
		if (ifRest !== null) {
			const afterArith = splitArithmeticCondition(ifRest, ctx);
			if (afterArith === null) return deny("shell-form-unproven");
			stack.push("if");
			if (afterArith !== undefined) {
				if (afterArith === "") return true;
				s = afterArith;
				continue;
			}
			if (ifRest === "") return true;
			s = ifRest;
			continue;
		}
		const elifRest = matchKeyword(s, "elif");
		if (elifRest !== null) {
			if (stack[stack.length - 1] !== "if") return deny("shell-form-unproven");
			if (elifRest === "") return true;
			s = elifRest;
			continue;
		}
		const thenRest = matchKeyword(s, "then") ?? matchKeyword(s, "else");
		if (thenRest !== null) {
			if (stack[stack.length - 1] !== "if") return deny("shell-form-unproven");
			if (thenRest === "") return true;
			s = thenRest;
			continue;
		}
		const doRest = matchKeyword(s, "do");
		if (doRest !== null) {
			if (stack[stack.length - 1] !== "loop") return deny("shell-form-unproven");
			if (doRest === "") return true;
			s = doRest;
			continue;
		}
		const doneRest = matchKeyword(s, "done");
		if (doneRest !== null) {
			if (stack[stack.length - 1] !== "loop") return deny("shell-form-unproven");
			stack.pop();
			if (doneRest === "") return true;
			if (doneRest.startsWith("}") || doneRest.startsWith(")")) {
				s = doneRest;
				continue;
			}
			return redirectOnlyIsReadOnly(doneRest, ctx);
		}
		const fiRest = matchKeyword(s, "fi");
		if (fiRest !== null) {
			if (stack[stack.length - 1] !== "if") return deny("shell-form-unproven");
			stack.pop();
			if (fiRest === "") return true;
			if (fiRest.startsWith("}") || fiRest.startsWith(")")) {
				s = fiRest;
				continue;
			}
			return redirectOnlyIsReadOnly(fiRest, ctx);
		}
		break;
	}
	if (s === "") return true;
	const outer = findOuterClose(s);
	if (outer !== -1) {
		if (stack[stack.length - 1] !== "paren") return deny("shell-form-unproven");
		stack.pop();
		const right = s.slice(outer + 1);
		if (!redirectOnlyIsReadOnly(right, ctx)) return false;
		s = s.slice(0, outer).trim();
		if (s === "") return true;
	}
	if (s.endsWith(" }") && stack[stack.length - 1] === "brace") {
		stack.pop();
		s = s.slice(0, -2).trim();
		if (s === "") return true;
	}
	return segmentIsReadOnly(s, ctx);
}

// The two new form lines of docs/specs/2026-11-09-parallel-gate-readonly-fp-design.md
// ("Whole-line grammar"), written from that grammar: SP is one or more spaces or
// tabs and the ENTIRE command line must match, so no separator, expansion,
// redirection or nesting character can appear anywhere on it.
// REF = ALNUM *( ALNUM | "." | "_" | "/" | "-" ) ; never starts with "-".
const FORM_REF = "[A-Za-z0-9][A-Za-z0-9._/-]*";
// PATTERN = "'" PSTART *( ALNUM | "." | "_" | "/" | "-" | "*" | "?" ) "'" ; PSTART = ALNUM | "*" | "?".
const FORM_PATTERN = "'[A-Za-z0-9*?][A-Za-z0-9._/?*-]*'";
// NPM_LINE = [SP] PM SP "run" SP "typecheck" [SP "2>&1"] [SP] ; PM = "npm" | "pnpm" | "yarn".
const NPM_LINE = /^[ \t]*(?:npm|pnpm|yarn)[ \t]+run[ \t]+typecheck(?:[ \t]+2>&1)?[ \t]*$/;
// ITEM = MERGED | "-a" | "-r" | LIST, with MERGED = ("--merged" | "--no-merged") [ "=" REF | SP REF ]
// and LIST = "--list" [ SP PATTERN ] ("-l" is not accepted).
const GIT_ITEM = `(?:--merged|--no-merged)(?:=${FORM_REF}|[ \\t]+${FORM_REF})?|-a|-r|--list(?:[ \\t]+${FORM_PATTERN})?`;
// GIT_LINE = [SP] "git" SP "branch" 1*(SP ITEM) [SP "2>&1"] [SP], items captured for the MERGED check.
const GIT_LINE = new RegExp(`^[ \\t]*git[ \\t]+branch((?:[ \\t]+(?:${GIT_ITEM}))+)(?:[ \\t]+2>&1)?[ \\t]*$`);
// One MERGED item: "--merged"/"--no-merged" alone or followed by its =/space value.
const MERGED_ITEM = /(?:^|[ \t])--(?:no-)?merged(?:$|[ \t=])/;

/**
 * True when the whole command line is one of the two new form lines:
 * `npm|pnpm|yarn run typecheck`, or `git branch` with at least one
 * `--merged`/`--no-merged` item. Only the outermost judgment may accept one.
 */
export function isNewFormLine(command: string): boolean {
	if (NPM_LINE.test(command)) return true;
	const items = GIT_LINE.exec(command);
	return items !== null && MERGED_ITEM.test(items[1]);
}

/**
 * True only when every segment (split on &&, ||, ;, |, |&, newline, with
 * $(...), backtick and <(...) bodies checked as further segments) is read-only:
 * output redirection only to /dev/null, /dev/stdout, /dev/stderr, or a file-descriptor
 * duplicate (operator ending in `&`, e.g. 2>&1),
 * VAR=/timeout/time prefixes skipped, an allowlisted command word, and the
 * per-command argument rules from the spec. Compound commands (for/while/
 * until loops, if/then/elif/else, (...) subshells and { ...; } groups) are
 * read-only only when their conditions and every inner command are, and an
 * unclosed compound fails. Fail-closed: anything not explicitly allowed is
 * not read-only. Empty commands are read-only. Heredoc bodies and input
 * redirection never count. A command line that is entirely a new form line
 * (`npm run typecheck`, `git branch --merged ...`) is also read-only, but only
 * for this outermost judgment: nested command lines are judged without it.
 */
export function isReadOnlyBash(command: string, opts?: ReadOnlyOptions): boolean {
	return readOnlyVerdict(command, opts).readOnly;
}

/** `orcaOwnTerminal`: the caller's own Orca terminal handle; a consuming `orca orchestration check` is read-only only for that mailbox. */
export type ReadOnlyOptions = { orcaOwnTerminal?: string };

/** The caller's own Orca terminal handle during one readOnlyVerdict call (see ReadOnlyOptions). */
let orcaOwnTerminal: string | undefined;

/**
 * The verdict of isReadOnlyBash with the reason it was rejected.
 * The judgment itself is unchanged: each rejection point records its
 * reason code through deny/checked (the first one wins, except a
 * recursive substitution branch, which names the substitution), and a
 * rejection that recorded nothing reads as "not-listed".
 */
export function readOnlyVerdict(command: string, opts?: ReadOnlyOptions): ReadOnlyVerdict {
	const outer = reasonSink;
	const outerOrca = orcaOwnTerminal;
	const sink: { reason?: ReasonCode } = {};
	reasonSink = sink;
	orcaOwnTerminal = opts?.orcaOwnTerminal;
	try {
		return judgeReadOnly(command) ? { readOnly: true } : { readOnly: false, reason: sink.reason ?? "not-listed" };
	} finally {
		reasonSink = outer;
		orcaOwnTerminal = outerOrca;
	}
}

/** The judgment behind readOnlyVerdict/isReadOnlyBash; see isReadOnlyBash. */
function judgeReadOnly(command: string): boolean {
	// A raw backslash-LF/CRLF continuation joins word halves differently in
	// different token paths, so reject it before parsing or the whole-line
	// special forms (Requirement 11).
	if (typeof command === "string" && /\\(?:\r\n|\n)/.test(command)) return deny("line-continuation");
	// Bash keeps CR in a word; the splitter can mistake a following # for a comment.
	if (typeof command !== "string" || command.includes("\r")) return deny("shell-form-unproven");
	// The arithmetic ctx is computed once, here, from the original raw line
	// (Requirement 6/7) and passed unchanged into every nested re-entry.
	const ctx = buildReadOnlyCtx(command);
	if (ctx === null) return deny("shell-form-unproven");
	return readOnlyCommandLine(command, true, ctx);
}

/** The body of isReadOnlyBash; `allowNewForms` is true only for the outermost judgment, so a nested command line (C9) never becomes a new form line. */
function readOnlyCommandLine(command: string, allowNewForms: boolean, ctx: ReadOnlyCtx): boolean {
	if (typeof command !== "string") return deny("shell-form-unproven");
	if (hasNameEvaluatingExpansion(command)) return deny("shell-form-unproven");
	if (allowNewForms && isNewFormLine(command)) return true;
	if (command.trim() === "") return true;
	// A heredoc delimiter written as $'...' or $"..." is decoded (ANSI-C)
	// or locale-translated by bash, so the delimiter this parser computes
	// may never match the line bash ends the body on and a later mutating
	// line could be swallowed as body text (or the reverse). Fail closed.
	if (findHeredocMarkers(command).some((m) => m.uncertain)) return deny("shell-form-unproven");
	// C-style `for ((init; cond; step))` headers hold inner `;` that splitSegments would cut, so blank each header to `for x` before structural parsing (every header is vetted read-only first; an unbalanced header fails closed).
	const forHeaders = findCStyleForHeaders(command);
	if (forHeaders === null) return deny("shell-form-unproven");
	let core = command;
	if (forHeaders.length > 0) {
		for (const h of forHeaders) {
			if (!cStyleHeaderIsReadOnly(command.slice(h.head, h.end + 1), ctx)) return deny("shell-form-unproven");
		}
		for (const h of [...forHeaders].sort((a, b) => b.start - a.start)) {
			core = core.slice(0, h.start) + " x" + core.slice(h.end + 1);
		}
	}
	const segments = splitSegments(core);
	if (segments.length === 0) return true;
	const stack: CompoundFrame[] = [];
	for (const seg of segments) {
		if (!structuredSegmentIsReadOnly(seg, stack, ctx)) return deny("shell-form-unproven");
	}
	return checked(stack.length === 0, "shell-form-unproven");
}

/**
 * Kept for compatibility: the negation of isReadOnlyBash.
 */
export function isMutatingBash(command: string): boolean {
	return !isReadOnlyBash(command);
}

/** Parts that must be dispatched before the lead edits: non-lead, undispatched, no dependencies. */
export function readyParts(state: GateState): PlanPart[] {
	if (!state.plan) return [];
	const done = new Set(state.dispatched);
	return state.plan.parts.filter((p) => p.role !== "lead" && !done.has(p.id) && p.dependsOn.length === 0);
}

/**
 * Records the parts a task call dispatches: a part is dispatched when any task
 * description contains [<id>]. Returns a new state; unknown shapes return the state unchanged.
 */
export function markDispatched(state: GateState, taskInput: unknown): GateState {
	if (!taskInput || typeof taskInput !== "object") return state;
	const rec = taskInput as Record<string, unknown>;
	if (typeof rec.description !== "string" && !Array.isArray(rec.tasks)) return state;
	const descs: string[] = [];
	if (typeof rec.description === "string") descs.push(rec.description);
	if (Array.isArray(rec.tasks)) {
		for (const t of rec.tasks) {
			if (t && typeof t === "object" && typeof (t as Record<string, unknown>).description === "string") {
				descs.push((t as Record<string, unknown>).description as string);
			}
		}
	}
	const ids = new Map((state.plan?.parts ?? []).map((p) => [partKey(p.id), p.id]));
	const found: string[] = [];
	for (const d of descs) {
		const re = /\[([A-Za-z]{1,3}\d+[a-z]?)\]/gi;
		let m: RegExpExecArray | null;
		while ((m = re.exec(d)) !== null) {
			const canonical = ids.get(partKey(m[1]));
			if (canonical !== undefined && !state.dispatched.includes(canonical) && !found.includes(canonical)) found.push(canonical);
		}
	}
	return { plan: state.plan, dispatched: [...state.dispatched, ...found] };
}

/**
 * True when a plan-free task call needs parallel_plan: two or more items are a
 * backend/frontend/designer/planner role or use category. A single such item, and any
 * number of devops or qa items, never need a plan.
 */
function taskNeedsPlan(input: Record<string, unknown>): boolean {
	const items: unknown[] = Array.isArray(input.tasks) && (input.tasks as unknown[]).length > 0
		? (input.tasks as unknown[])
		: [input];
	let implementers = 0;
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const usesCategory = typeof rec.category === "string" && rec.category.trim() !== "";
		const role = typeof rec.subagent_type === "string" ? rec.subagent_type.trim() : "";
		if (!usesCategory && !(PLAN_REQUIRING_ROLES as string[]).includes(role)) continue;
		implementers += 1;
		if (implementers > 1) return true;
	}
	return false;
}

/**
 * Git push/commit forms that are never exempt from the plan rule, whatever the
 * plan: a force push (any spelling), a refspec that force-updates with `+`,
 * deleting a remote branch, mirroring, and amending a commit.
 */
const GIT_FORCE_PUSH_LONG_FLAGS = ["--force", "--force-with-lease", "--force-if-includes", "--delete", "--mirror", "--prune"];

/** Short flag clusters that force a push (`-f`, `-fu`, `-vf`) or delete a branch (`-d`). */
const GIT_FORCE_PUSH_CLUSTER_RE = /^-[A-Za-z0-9]*[fd][A-Za-z0-9]*$/;

/** True when a long option (before any `=`) is a forbidden push flag or an abbreviation git would expand to one (`--forc`, `--del`, `--mir`). */
function isForcedPushLongFlag(arg: string): boolean {
	if (!arg.startsWith("--") || arg === "--") return false;
	const eq = arg.indexOf("=");
	const name = eq > 0 ? arg.slice(0, eq) : arg;
	if (name.length < 3) return false;
	return GIT_FORCE_PUSH_LONG_FLAGS.some((f) => f.startsWith(name));
}

/** True for `--amend` or an abbreviation git expands to it (`--am`, `--amen`), with or without `=`. */
function isAmendFlag(arg: string): boolean {
	if (!arg.startsWith("--")) return false;
	const eq = arg.indexOf("=");
	const name = eq > 0 ? arg.slice(0, eq) : arg;
	return name.length >= 4 && "--amend".startsWith(name);
}

/** `git add` arguments: paths, `--`, and only the staging flags `-A`/`--all`/`-u`/`--update` (`-p`/`-i`/`-e` would start an editor or interactive loop). A path that starts with `-` needs `--` first. */
const GIT_ADD_FLAGS = new Set(["-A", "--all", "-u", "--update"]);

function isPlainGitAdd(args: string[]): boolean {
	if (args.length === 0) return false;
	let afterDoubleDash = false;
	let paths = 0;
	let stagesAll = false;
	for (const a of args) {
		if (afterDoubleDash) {
			paths += 1;
			continue;
		}
		if (a === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (a.startsWith("-")) {
			if (!GIT_ADD_FLAGS.has(a)) return false;
			stagesAll = true;
			continue;
		}
		paths += 1;
	}
	return paths > 0 || stagesAll;
}

/** `git commit -m <msg>` / `-F <file>` without --amend. Any other argument (`-a`, `--no-edit`, a bare commit) is not the plain form and fails closed. */
function isPlainGitCommit(args: string[]): boolean {
	if (args.some(isAmendFlag)) return false;
	let hasMessage = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "-m" || a === "--message" || a === "-F" || a === "--file") {
			if (i + 1 >= args.length) return false;
			hasMessage = true;
			i += 1;
			continue;
		}
		if (a.startsWith("--message=") || a.startsWith("--file=")) {
			hasMessage = true;
			continue;
		}
		return false;
	}
	return hasMessage;
}

/**
 * `git push [remote] [branch]` with no option at all: the remote must be a
 * plain remote name (no URL, so no `ext::`/remote-helper transport) and the
 * branch a plain ref name (no `:` refspec, no `+`).
 */
function isPlainGitPush(args: string[]): boolean {
	if (gitPushIsForced(args)) return false;
	if (args.length > 2) return false;
	if (args.some((a) => a.startsWith("-"))) return false;
	if (args.length >= 1 && !/^[A-Za-z0-9._-]+$/.test(args[0])) return false;
	if (args.length === 2 && !/^[A-Za-z0-9._/-]+$/.test(args[1])) return false;
	return true;
}

/**
 * True when a `git push` argument list forces, deletes, or mirrors. Any spelling
 * that cannot be proven plain fails closed.
 */
function gitPushIsForced(args: string[]): boolean {
	let afterDoubleDash = false;
	for (const a of args) {
		// A `+src:dst` refspec force-updates; a `:dst` refspec deletes dst.
		const positional = afterDoubleDash || !a.startsWith("-");
		if (positional) {
			if (a.startsWith("+") || a.startsWith(":")) return true;
			continue;
		}
		if (a === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (isForcedPushLongFlag(a)) return true;
		if (GIT_FORCE_PUSH_CLUSTER_RE.test(a)) return true;
	}
	return false;
}

/**
 * Number of `&&` joins when the command, outside quotes, holds only the
 * characters of plain words (letters, digits, `._/@%+=:,-`), spaces/tabs,
 * quotes and `&&`; undefined otherwise. That rejects every other separator
 * (`;`, `|`, `&`, `||`, newline), redirection, subshell/grouping, comment,
 * glob (`*?[`), brace, tilde and history characters before any parsing.
 * Quoted text may hold anything except `$`, backtick and backslash, which the
 * caller rejects up front.
 */
function andJoinCount(command: string): number | undefined {
	let quote: string | undefined;
	let joins = 0;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (quote !== undefined) {
			if (c === quote) quote = undefined;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === " " || c === "\t") continue;
		if (c === "&" && command[i + 1] === "&" && command[i + 2] !== "&") {
			joins += 1;
			i += 1;
			continue;
		}
		if (!/[A-Za-z0-9._/@%+=:,-]/.test(c)) return undefined;
	}
	return quote === undefined ? joins : undefined;
}

/**
 * True when every `git ...` invocation of the command is a plain staging or
 * version-control step: `git [(-C <dir>)] add <paths>`, `git [(-C <dir>)] commit
 * -m/-F <msg>` without --amend, or `git [(-C <dir>)] push [remote] [branch]`
 * without a force/delete/mirror form. Every segment must be one of those and
 * segments may only be joined by `&&` (no `;`, `|`, `&`, newline, substitution,
 * redirection, leading env assignment, `git -c`, or alias: any of those fails
 * closed). Force push, amend and branch deletion are never exempt.
 */
function isGitStagingOnly(command: string): boolean {
	if (typeof command !== "string" || command.trim() === "") return false;
	if (/\$|`|\\/.test(command)) return false;
	const joins = andJoinCount(command);
	if (joins === undefined) return false;
	const parsed = parseBash(command);
	if (parsed.length !== joins + 1) return false;
	for (const seg of parsed) {
		if (seg.assignments.length > 0 || seg.redirects.length > 0 || seg.substitutions.length > 0) return false;
		if (seg.heredocs.length > 0) return false;
		const words = seg.words;
		if (words.length === 0) return false;
		if (words[0].quoted || words[0].text !== "git") return false;
		let i = 1;
		// Only `-C <dir>` globals are allowed: -c would run config/alias hooks.
		while (i + 1 < words.length && words[i].text === "-C") {
			if (words[i].quoted || words[i + 1].quoted || words[i + 1].text.startsWith("-")) return false;
			i += 2;
		}
		if (i >= words.length) return false;
		const sub = words[i];
		if (sub.quoted) return false;
		const args = words.slice(i + 1);
		if (args.some((a) => a.uncertain)) return false;
		if (sub.text === "add") {
			if (!isPlainGitAdd(args.map((a) => a.text))) return false;
		} else if (sub.text === "commit") {
			if (!isPlainGitCommit(args.map((a) => a.text))) return false;
		} else if (sub.text === "push") {
			if (!isPlainGitPush(args.map((a) => a.text))) return false;
		} else {
			return false;
		}
	}
	return true;
}

/** Reason for a force push, amend, or branch deletion, which no plan lifts. */
export const FORCED_GIT_REASON = "force push, amend, and branch deletion are blocked: fix with a new commit";

const GIT_FORCE_MAX_DEPTH = 8;

// `git --list-cmds=builtins`: aliases cannot shadow these. Importing guardrails/gate here would create a cycle.
const GIT_BUILTINS = new Set(`add am annotate apply archive backfill bisect blame branch bugreport bundle cat-file
	check-attr check-ignore check-mailmap checkout checkout-index checkout--worker check-ref-format cherry cherry-pick
	clean clone column commit commit-graph commit-tree config count-objects credential credential-cache credential-cache--daemon
	credential-store describe diagnose diff diff-files diff-index diff-pairs difftool diff-tree fast-export fast-import fetch
	fetch-pack fmt-merge-msg for-each-ref for-each-repo format-patch format-rev fsck fsck-objects fsmonitor--daemon gc
	get-tar-commit-id grep hash-object help history hook index-pack init init-db interpret-trailers last-modified log ls-files
	ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base merge-file merge-index merge-ours merge-recursive
	merge-recursive-ours merge-recursive-theirs merge-subtree merge-tree mktag mktree multi-pack-index mv name-rev notes
	pack-objects pack-redundant pack-refs patch-id pickaxe prune prune-packed pull push range-diff read-tree rebase receive-pack
	reflog refs remote remote-ext remote-fd repack replace replay repo rerere reset restore revert rev-list rev-parse rm send-pack
	shortlog show show-branch show-index show-ref sparse-checkout stage stash status stripspace submodule--helper survey switch
	symbolic-ref tag unpack-file unpack-objects update-index update-ref update-server-info upload-archive upload-archive--writer
	upload-pack url-parse var verify-commit verify-pack verify-tag version whatchanged worktree write-tree`.split(/\s+/));

function gitArgsForceOrAmend(args: string[], depth: number, seen: string[] = []): boolean {
	const { subcommand, rest, globals } = parseGitInvocation(args);
	if (subcommand === "push") return gitPushIsForced(rest);
	if (subcommand === "commit") return rest.some(isAmendFlag);
	if (!subcommand || GIT_BUILTINS.has(subcommand)) return false;

	// Git takes the last definition of the invoked alias. Other config is not executable code.
	const prefix = `alias.${subcommand.toLowerCase()}=`;
	let value: string | undefined;
	for (let i = 0; i < globals.length; i++) {
		const g = globals[i];
		if (!g.startsWith("-c")) continue;
		const config = g === "-c" ? globals[++i] : g.slice(2);
		if (config?.slice(0, prefix.length).toLowerCase() === prefix) value = config.slice(prefix.length);
	}
	// Git rejects alias cycles; a fresh alias beyond the limit could still force a push.
	if (!value || seen.includes(subcommand)) return false;
	if (depth >= GIT_FORCE_MAX_DEPTH) return true;
	if (value.startsWith("!")) {
		// Git appends the arguments as "$@", not as more shell syntax.
		const quoted = rest.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`);
		return gitForcesOrAmends([value.slice(1), ...quoted].join(" "), depth + 1);
	}
	const expanded = tokenizeWords(value).map((w) => w.text);
	return gitArgsForceOrAmend([...globals, ...expanded, ...rest], depth + 1, [...seen, subcommand]);
}

/**
 * True when the command runs a `git push` that forces/deletes/mirrors or a
 * `git commit --amend`, directly, via an inline alias or in re-parsed shell code.
 * Such a call is blocked even with a plan.
 */
export function gitForcesOrAmends(command: string, depth = 0): boolean {
	if (depth > GIT_FORCE_MAX_DEPTH) return /\bgit\b/i.test(command);
	const segments = parseBash(command, { bodiesToOpener: true });
	for (const [i, seg] of segments.entries()) {
		// Look past wrappers (sudo/env/command/timeout ...) and a path or .exe spelling of git.
		const at = commandIndex(seg.words);
		if (at < seg.words.length && baseName(seg.words[at].text) === "git") {
			if (gitArgsForceOrAmend(seg.words.slice(at + 1).map((w) => w.text), depth)) return true;
		}
		const layers = new Set(seg.substitutions);
		const piped = isPipeBefore(command, segments, i);
		for (const code of reinterpCodes(seg, segments[i - 1], piped, command)) layers.add(code);
		for (const code of layers) if (code.trim() && gitForcesOrAmends(code, depth + 1)) return true;
	}
	return false;
}

/** One `git commit`/`merge`/`cherry-pick` step the end-review gate judges (design §4.3-1). */
export interface EndReviewGitStep {
	/** Directories to apply in order from the session cwd: the `cd X` before the step, then each `git -C X`. Relative entries are relative to what came before. */
	dirs: string[];
	/** True when a directory could not be read from the text (variable, substitution, bare `cd`): the target repository is unknown. */
	unknown: boolean;
}

/** Subcommand flags that only stop or skip an operation in progress and create no commit. */
const END_REVIEW_EXEMPT_FLAGS = new Set(["--abort", "--quit", "--skip"]);

/**
 * Every `git commit`, `git merge` and `git cherry-pick` step of a bash command (also inside substitutions),
 * found with the gate's shell split, so text inside quotes (`echo 'git commit'`) is not a step.
 * `merge`/`cherry-pick` with only `--abort`/`--quit`/`--skip` are left out. Each step carries its target
 * directories (`cd X &&` before it, `git -C X`) for the caller to resolve to a repository.
 */
export function endReviewGitSteps(command: string, depth = 0): EndReviewGitStep[] {
	const steps: EndReviewGitStep[] = [];
	if (depth > 8) return steps;
	let cd: string | undefined;
	let cdUnknown = false;
	for (const seg of parseBash(command)) {
		const at = commandIndex(seg.words);
		if (at < seg.words.length) {
			const head = baseName(seg.words[at].text);
			if (head === "cd") {
				const arg = seg.words[at + 1];
				if (arg && !arg.uncertain && arg.text !== "-" && !arg.text.startsWith("-") && seg.substitutions.length === 0) {
					cd = arg.text;
					cdUnknown = false;
				} else {
					cd = undefined;
					cdUnknown = true;
				}
			} else if (head === "git") {
				const words = seg.words.slice(at + 1);
				const inv = parseGitInvocation(words.map((w) => w.text));
				const sub = inv.subcommand;
				const exempt = inv.rest.length > 0 && inv.rest.every((a) => END_REVIEW_EXEMPT_FLAGS.has(a));
				if (sub === "commit" || ((sub === "merge" || sub === "cherry-pick") && !exempt)) {
					const dirs = cd === undefined ? [] : [cd];
					const unknown = cdUnknown || words.slice(0, inv.globals.length).some((w) => w.uncertain);
					for (let i = 0; i + 1 < inv.globals.length; i++) {
						if (inv.globals[i] !== "-C") continue;
						dirs.push(inv.globals[i + 1]);
						i += 1;
					}
					steps.push({ dirs, unknown });
				}
			}
		}
		for (const sub of seg.substitutions) steps.push(...endReviewGitSteps(sub, depth + 1));
	}
	return steps;
}

/** Strips a leading "@" used by some tools to mark paths. */
function stripAt(p: string): string {
	const s = p.trim();
	return s.startsWith("@") ? s.slice(1) : s;
}

/** Resolves a gate path the way the tool layer does: strips "@", expands "~/", resolves against cwd. */
export function resolveGatePath(p: string, cwd: string): string {
	const s = stripAt(p);
	if (s === "~") return homedir();
	if (s.startsWith("~/")) return resolve(homedir(), s.slice(2));
	return resolve(cwd, s);
}

/** True when a plan file entry covers the target; an entry ending in "/" covers everything below it. */
function entryCovers(entry: string, target: string, cwd: string): boolean {
	if (typeof entry !== "string") return false;
	const resolved = resolveGatePath(entry, cwd);
	if (stripAt(entry).endsWith("/")) {
		const dir = resolved.endsWith(sep) ? resolved.slice(0, -sep.length) : resolved;
		return target === dir || target.startsWith(dir + sep);
	}
	return target === resolved;
}

/** Candidates for OS temp dirs: os.tmpdir plus TMPDIR/TEMP/TMP and /tmp. */
function tempDirCandidates(cwd: string): string[] {
	const out: string[] = [];
	for (const c of [tmpdir(), process.env.TMPDIR, process.env.TEMP, process.env.TMP, "/tmp"]) {
		if (typeof c === "string" && c !== "") out.push(resolve(cwd, c));
	}
	return out;
}

/** Normalizes a path for temp-dir comparison: forward slashes, and lowercase on Windows (whose filesystem and MSYS spellings vary in case). */
function normTempPath(p: string): string {
	const n = p.replace(/\\/g, "/");
	return process.platform === "win32" ? n.toLowerCase() : n;
}

/** True when the resolved target sits inside an OS temp dir. resolve() already collapses `..`, so a `..` that escapes temp is not exempt. */
export function isInTempDir(target: string, cwd: string): boolean {
	const t = normTempPath(target);
	return tempDirCandidates(cwd).some((d) => {
		const n = normTempPath(d);
		return t === n || t.startsWith(n.endsWith("/") ? n : `${n}/`);
	});
}

function isAbsentPathError(e: unknown): boolean {
	if (e === null || (typeof e !== "object" && typeof e !== "function")) return false;
	const code = (e as { code?: unknown }).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Counting key for light mode (R3): the `realpath` of the closest existing
 * ancestor of the already-resolved target (the file itself first), with the
 * remaining path fragments appended, lowercased on win32/darwin. A new file
 * whose parents do not exist yet is normal input (the write tool creates
 * them): only ENOENT/ENOTDIR walks up to the parent. Any other realpath
 * failure, or no existing ancestor at all, throws — the caller must then
 * fail closed and not allow the call in light mode.
 */
export function lightFileKey(resolved: string, opts?: { platform?: string; realpath?: (p: string) => string }): string {
	if (typeof resolved !== "string" || resolved === "" || resolved.includes("\0")) throw new Error("light file key: invalid path");
	const platform = opts?.platform ?? process.platform;
	const rpFn = opts?.realpath ?? ((p: string) => realpathSync.native(p));
	let cur = resolved;
	const rest: string[] = [];
	for (;;) {
		let rp: string;
		try {
			rp = rpFn(cur);
		} catch (e) {
			if (!isAbsentPathError(e)) throw e;
			const parent = dirname(cur);
			if (parent === cur) throw e;
			rest.unshift(basename(cur));
			cur = parent;
			continue;
		}
		if (typeof rp !== "string" || rp === "") throw new Error("light file key: empty realpath");
		const joined = rest.length > 0 ? join(rp, ...rest) : rp;
		return platform === "win32" || platform === "darwin" ? joined.toLowerCase() : joined;
	}
}

/**
 * True when a light counting key (already realpath-canonical by lightFileKey) sits
 * inside the canonical OS temp root: the realpath of os.tmpdir(), made into a key
 * with the same case folding. Comparing real paths on both sides is what stops an
 * alias inside temp (a symlink or junction pointing at the working tree) from
 * smuggling real files past the light limit — their keys resolve outside temp and
 * are counted — while a temp file spelled through an alias of the temp root (the
 * macOS /var vs /private/var spellings) still lands inside it. If the temp root's
 * key cannot be made, the file is not temp and is counted (the heavier side).
 */
export function isTempLightKey(key: string, cwd: string, opts?: { platform?: string; realpath?: (p: string) => string }): boolean {
	const norm = (p: string): string => p.replace(/\\/g, "/");
	const k = norm(key);
	let root: string;
	try {
		root = norm(lightFileKey(resolve(cwd, tmpdir()), opts));
	} catch {
		return false;
	}
	return k === root || k.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/**
 * Names the parts of a bash command that keep it from counting as read-only,
 * for the no-plan block message only. This never changes a gate decision: it
 * is a plain scan over the unquoted text, a false name only affects wording,
 * and any failure yields "" (the plain reason). The command itself is never
 * echoed; only the fixed part names below appear.
 */
export function bashChangeHint(command: unknown): string {
	try {
		if (typeof command !== "string" || command === "") return "";
		// Blank quoted spans and backslash escapes so a quoted `*` (or an escaped
		// one) is not seen as a glob; quotes become spaces, so a quoted separator
		// cannot look like a segment boundary either.
		let bare = "";
		let quote = "";
		for (let i = 0; i < command.length; i++) {
			const ch = command[i] ?? "";
			if (quote !== "") {
				if (ch === quote) quote = "";
				bare += " ";
			} else if (ch === "'" || ch === '"') {
				quote = ch;
				bare += " ";
			} else if (ch === "\\") {
				bare += "  ";
				i++;
			} else {
				bare += ch;
			}
		}
		const found: string[] = [];
		if (/(?:^|;|&&|\|\||\|)\s*[A-Za-z_][A-Za-z0-9_]*=/.test(bare)) found.push("variable assignment");
		if (/\bxargs\b/.test(bare)) found.push("xargs");
		if (/\bawk\b/.test(bare)) found.push("awk");
		if (/[*?[]/.test(bare)) found.push("glob pattern");
		if (/\bgit\s+(?:fetch|pull)\b/.test(bare)) found.push("git fetch/pull");
		if (/\badb\b/.test(bare)) found.push("adb");
		if (found.length === 0) return "";
		return ` This command counts as a change because of: ${found.join(", ")}. If it only reads, run each read as its own command without those parts, or use ctx_execute.`;
	} catch {
		return "";
	}
}

/**
 * The "Gate check:" sentence text per reason code (R2 table in the design;
 * these strings are the only definition). `oldName` is the bashChangeHint
 * name for the same part: when the hint already carries it, the sentence
 * would only repeat it and is not appended. Codes absent here
 * (tool-subcommand, not-listed) never get a sentence.
 */
const GATE_CHECK_TEXT: Partial<Record<ReasonCode, { label: string; alternative: string; oldName?: string }>> = {
	"line-continuation": { label: "a backslash-newline line continuation", alternative: "put the command on one line" },
	"shell-form-unproven": { label: "a shell form the read-only check cannot prove", alternative: "split it into plain commands, or use ctx_execute" },
	"output-redirection": { label: "an output redirection into a file", alternative: "drop the redirection and read the output directly" },
	"assign-expansion": { label: "a ${name:=value} style assignment expansion", alternative: "use plain ${name}" },
	substitution: { label: "a command or process substitution that is not read-only", alternative: "run the inner command on its own first" },
	wrapper: { label: "a wrapper such as sudo, eval, or bash -c", alternative: "run the inner command directly" },
	"printf-v": { label: "printf -v or a %n format", alternative: "print to stdout instead" },
	"env-command": { label: "env with a command", alternative: "run the command without env" },
	"find-write": { label: "find with a primary that writes or runs commands (such as -exec, -delete, or -fprint)", alternative: "use find ... -print, or pipe it into xargs wc, cat, or echo" },
	"sed-write": { label: "sed with an option or command that can write files or run commands (such as -i, w, or e)", alternative: "use sed -n with p only, or the read tool with offset and limit" },
	"non-static-arg": { label: "a $, backtick, glob, brace (such as {}), or ~ in an argument of a command whose options can write or run code", alternative: "write the argument as a literal value; quotes help only for glob and brace characters", oldName: "glob pattern" },
	assignment: { label: "a variable assignment or export", alternative: "drop the assignment, or call parallel_plan first if the command needs it", oldName: "variable assignment" },
	xargs: { label: "xargs with a target other than cat, wc, or echo, or with extra arguments", alternative: "pipe into xargs cat, xargs echo, or xargs wc with only -l, -w, -c, -m, or -L", oldName: "xargs" },
	awk: { label: "an awk program or option that can write or run commands (such as >, system, or -f)", alternative: "use an inline awk program without >, |, system, getline, close, or fflush", oldName: "awk" },
	adb: { label: "adb other than adb devices", alternative: "call parallel_plan first", oldName: "adb" },
	"ssh-form": { label: "ssh outside the read-only form", alternative: "use ssh [-o BatchMode=yes] [-o ConnectTimeout=N] [-p PORT] host 'command' with one single-quoted read-only remote command" },
	"git-list-form": { label: "git branch, tag, remote, or worktree outside its list form", alternative: "use -a, -r, -v, --list PATTERN, --show-current, --contains COMMIT, or worktree list (git branch also takes -vv); a change needs the gate step first" },
};

/**
 * One sentence naming the actual reason readOnlyVerdict rejected the
 * command, without the old-hint dedupe (R2). Empty when the command is not
 * a string, is read-only, or its code has no sentence. The command itself
 * is never echoed; only the fixed table strings appear.
 */
export function readOnlyBlockSentence(command: unknown): string {
	if (typeof command !== "string") return "";
	const verdict = readOnlyVerdict(command);
	if (verdict.readOnly) return "";
	const text = GATE_CHECK_TEXT[verdict.reason];
	if (text === undefined) return "";
	return ` Gate check: ${text.label}. Instead: ${text.alternative}.`;
}

/**
 * The no-plan bash block sentence: readOnlyBlockSentence, skipped when the
 * old hint already names the same part.
 */
function gateCheckSentence(command: unknown, hint: string): string {
	if (typeof command !== "string") return "";
	const verdict = readOnlyVerdict(command);
	if (verdict.readOnly) return "";
	const text = GATE_CHECK_TEXT[verdict.reason];
	if (text === undefined) return "";
	if (text.oldName !== undefined && hint.includes(text.oldName)) return "";
	return readOnlyBlockSentence(command);
}

/**
 * Decides whether a lead tool call is blocked. Only edit, write, bash, and task
 * can be blocked; a bash call is subject to the gate exactly when it is not
 * read-only (isReadOnlyBash), except plain git staging/commit/push, and .md edits
 * are always allowed. Force push, commit --amend and branch deletion are blocked
 * whatever the plan. Without a plan, edits and mutating bash are blocked, and a
 * task call is blocked only when two or more items are a backend/frontend/
 * designer/planner role or use category; with a plan, task calls are allowed, edits wait
 * for ready parts to be dispatched, and edit paths must belong to the plan.
 */
export function gateToolCall(
	toolName: string,
	input: Record<string, unknown>,
	state: GateState,
	cwd: string,
	opts?: ReadOnlyOptions,
): { block: true; reason: string } | undefined {
	if (toolName !== "edit" && toolName !== "write" && toolName !== "bash" && toolName !== "task") return undefined;
	if (toolName === "bash") {
		const command = input.command;
		if (typeof command !== "string" || isReadOnlyBash(command, opts)) return undefined;
		if (gitForcesOrAmends(command)) return { block: true, reason: FORCED_GIT_REASON };
		// Plain git staging/commit/push needs no plan.
		if (isGitStagingOnly(command)) return undefined;
	} else if (toolName === "edit" || toolName === "write") {
		if (typeof input.path === "string" && resolveGatePath(input.path, cwd).endsWith(".md")) return undefined;
	}
	if (!state.plan) {
		if (toolName === "task" && !taskNeedsPlan(input)) return undefined;
		let suffix = "";
		if (toolName === "bash") {
			const hint = bashChangeHint(input.command);
			suffix = hint + gateCheckSentence(input.command, hint);
		}
		return {
			block: true,
			reason:
				"Call parallel_plan first: list the parts of this work, the role and files of each, and which can run at the same time. Read-only analysis needs no plan: use read/grep/find, or ctx_execute (language javascript) when available; a heredoc piped into node or python, or a redirect into a file, counts as a change." +
				suffix,
		};
	}
	if (toolName === "task") return undefined;
	// Only edit, write, and mutating bash wait for dispatch; read-only bash already returned above.
	const ready = readyParts(state);
	if (ready.length > 0) {
		const names = ready.map((p) => `${p.id} (${p.role})`).join(", ");
		const tags = ready.map((p) => `[${p.id}]`).join(" and ");
		const descriptions = ready.length === 1 ? "description" : "descriptions";
		return {
			block: true,
			reason: `Dispatch ${names} in one task call with ${tags} in the ${descriptions} before editing.`,
		};
	}
	if (toolName === "bash") return undefined;
	const rawPath = input.path;
	const display = typeof rawPath === "string" ? rawPath : String(rawPath);
	const target = typeof rawPath === "string" ? resolveGatePath(rawPath, cwd) : "";
	const parts = state.plan.parts;
	if (parts.some((p) => p.role === "lead" && p.files.some((f) => entryCovers(f, target, cwd)))) return undefined;
	const owners = parts.filter((p) => p.role !== "lead" && p.files.some((f) => entryCovers(f, target, cwd)));
	if (owners.length === 0) {
		// Throwaway files under an OS temp dir never belong to a plan.
		if (target !== "" && isInTempDir(target, cwd)) return undefined;
		return { block: true, reason: `${display} is not in the plan: call parallel_plan again and include it.` };
	}
	const pending = owners.find((p) => !state.dispatched.includes(p.id));
	if (pending) {
		return { block: true, reason: `${display} belongs to ${pending.id} (${pending.role}): delegate it or call parallel_plan again.` };
	}
	return undefined;
}

/**
 * Renders the plan as a table: one line per part with status (lead, dispatched,
 * ready, or waits Pn), then a serial line when set, then a dispatch line when
 * any part is ready.
 */
export function formatPlan(plan: ParallelPlan, dispatched: string[]): string {
	const done = new Set(dispatched);
	const lines = plan.parts.map((p) => {
		let status: string;
		if (done.has(p.id)) status = "dispatched";
		else if (p.role === "lead") status = "lead";
		else if (p.dependsOn.length > 0) status = `waits ${p.dependsOn.join(",")}`;
		else status = "ready";
		const files = p.files.length > 0 ? `  (${p.files.join(", ")})` : "";
		return `${p.id.padEnd(4)}${p.role.padEnd(10)}${status.padEnd(13)}${p.summary}${files}`;
	});
	if (plan.serialReason) lines.push(`serial: ${plan.serialReason}`);
	const ready = plan.parts.filter((p) => p.role !== "lead" && !done.has(p.id) && p.dependsOn.length === 0);
	if (ready.length > 0) lines.push(`Dispatch now: ${ready.map((p) => p.id).join(", ")}`);
	return lines.join("\n");
}
