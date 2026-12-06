/**
 * Pure logic of the parallel-first gate (specs/2026-10-13-parallel-gate-design.md, G1).
 * No pi imports: node tests import this file directly. The extension wrapper in
 * index.ts keeps the mutable GateState and calls gateToolCall for the lead only.
 */
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import {
	closeBacktick,
	findHeredocBodySubstitutions,
	findHeredocRanges,
	findSubstitutions,
	matchCloseParen,
	splitSegments,
	tokenizeWords,
} from "./bash-parse.ts";
import type { WordToken } from "./bash-parse.ts";

/** Role of one plan part. */
export type PlanRole = "lead" | "backend" | "frontend" | "designer" | "devops" | "qa" | "reviewer" | "explore" | "librarian";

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

/** At most this many non-.md files may stay with lead parts; the rest must be delegated. */
export const LEAD_FILE_LIMIT = 3;

/** Roles that implement (write files) and therefore must be dispatched, not done by the lead. */
export const IMPLEMENTER_ROLES: PlanRole[] = ["backend", "frontend", "designer", "devops", "qa"];

const ALL_ROLES: PlanRole[] = ["lead", "backend", "frontend", "designer", "devops", "qa", "reviewer", "explore", "librarian"];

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
		if (!/^P\d+$/.test(id)) {
			return fail(`Part ${i + 1} has an invalid id ${JSON.stringify(r.id) ?? "missing"}: ids must look like P1.`);
		}
		if (ids.has(id)) return fail(`Duplicate part id "${id}": each part id must be unique.`);
		ids.add(id);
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
		if ((IMPLEMENTER_ROLES as string[]).includes(p.role) && p.files.length === 0) {
			return fail(`Part "${p.id}" is a ${p.role} part and needs at least one file.`);
		}
		for (const dep of p.dependsOn) {
			if (dep === p.id) return fail(`Part "${p.id}" cannot depend on itself.`);
			if (!ids.has(dep)) return fail(`Part "${p.id}" depends on unknown part "${dep}".`);
		}
	}
	const edges = new Map(parts.map((p) => [p.id, p.dependsOn]));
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
		if ((color.get(p.id) ?? 0) === 0 && visit(p.id)) break;
	}
	if (cycleId !== "") return fail(`Plan has a dependency cycle involving "${cycleId}".`);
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
	if (parts.length === 1 && serialReason === "") {
		return fail("A single-part plan needs a serialReason explaining why the work cannot be split.");
	}
	const plan: ParallelPlan = { parts, createdAt: now.toISOString() };
	if (serialReason !== "") plan.serialReason = serialReason;
	return { ok: true, plan };
}

/** Command words (basename) that never change files, whatever their arguments. */
const READONLY_WORDS = new Set([
	"ls", "cat", "head", "tail", "wc", "grep", "egrep", "rg",
	"stat", "file", "du", "df", "pwd", "echo", "printf", "which", "type",
	"whoami", "id", "uname", "date", "hostname", "cut",
	"tr", "column", "nl", "diff", "cmp", "comm", "jq", "basename",
	"dirname", "realpath", "readlink", "sha256sum", "sha1sum", "md5sum",
	"od", "strings", "base64", "test", "[", "true", "false",
	"sleep", "cd", "export", "free", "ps", "pgrep", "nproc", "uptime",
	"env", "printenv",
]);

/** git subcommands that only read, with any arguments. */
const GIT_READONLY = new Set([
	"status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree",
	"blame", "grep", "describe", "shortlog", "cat-file", "merge-base",
	"name-rev", "count-objects", "check-ignore", "whatchanged",
]);

/** git subcommands allowed only in list/get forms. */
const GIT_LIST_ONLY = new Set(["branch", "tag", "remote", "stash", "worktree", "config"]);

/** Arguments allowed after a list-only git subcommand. */
const GIT_LIST_FLAGS = new Set([
	"-a", "-r", "-v", "-l", "--list", "--show-current", "--contains",
	"--get", "--get-all", "list",
]);

/** find primaries that write. */
const FIND_WRITERS = new Set([
	"-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf", "-fls",
]);

/** True when every unquoted output redirection in core targets a sink (/dev/null, /dev/stdout, /dev/stderr, &1, &2). Input redirection and heredoc markers are fine. Expansions are skipped so a `>` inside them never counts, but a redirect target containing `$` or a backtick (or left empty) cannot be proven safe and fails. */
function hasAllowedRedirectionsOnly(core: string): boolean {
	let quote: string | null = null;
	let escaped = false;
	for (let i = 0; i < core.length; i++) {
		const c = core[i];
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
		if (c === "$" && core[i + 1] === "'") {
			quote = "$'";
			i++;
			continue;
		}
		if (c === "$" && core[i + 1] === "(") {
			const close = matchCloseParen(core, i + 1);
			if (close === -1) return false;
			i = close;
			continue;
		}
		if (c === "$" && core[i + 1] === "{") {
			let depth = 0;
			let q2: string | null = null;
			let esc2 = false;
			let j = i + 1;
			let found = false;
			for (; j < core.length; j++) {
				const d = core[j];
				if (esc2) {
					esc2 = false;
					continue;
				}
				if (q2 === "'") {
					if (d === "'") q2 = null;
					continue;
				}
				if (q2 === '"') {
					if (d === "\\") esc2 = true;
					else if (d === '"') q2 = null;
					continue;
				}
				if (d === "\\") {
					esc2 = true;
					continue;
				}
				if (d === "'" || d === '"') {
					q2 = d;
					continue;
				}
				if (d === "{") depth++;
				else if (d === "}") {
					depth--;
					if (depth === 0) {
						found = true;
						break;
					}
				}
			}
			if (!found) return false;
			i = j;
			continue;
		}
		if (c === "`") {
			const close = closeBacktick(core, i);
			if (close === -1) return false;
			i = close;
			continue;
		}
		if (c === "<" && core[i + 1] === "(") {
			const close = matchCloseParen(core, i + 1);
			if (close === -1) return false;
			i = close;
			continue;
		}
		if (c === "<") continue;
		if (c !== ">") continue;
		let j = i + 1;
		if (core[j] === ">" || core[j] === "|") j++;
		while (core[j] === " " || core[j] === "\t") j++;
		if (j >= core.length) return false;
		let target = "";
		if (core[j] === "'" || core[j] === '"') {
			const q = core[j];
			j++;
			const start = j;
			while (j < core.length && core[j] !== q) {
				if (q === '"' && core[j] === "\\") j++;
				j++;
			}
			target = core.slice(start, j);
			if (core[j] === q) j++;
			i = j - 1;
		} else if (core[j] === "$" && core[j + 1] === "'") {
			j += 2;
			const start = j;
			while (j < core.length && core[j] !== "'") {
				if (core[j] === "\\") j++;
				j++;
			}
			target = core.slice(start, j);
			if (core[j] === "'") j++;
			i = j - 1;
		} else {
			const start = j;
			let k = j;
			while (k < core.length) {
				const ch = core[k];
				if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ";" || ch === "|" || ch === ">" || ch === "<" || ch === "(" || ch === ")") break;
				if (ch === "&" && k !== start) break;
				k++;
			}
			target = core.slice(start, k);
			i = k - 1;
		}
		if (target === "") return false;
		if (target.includes("$") || target.includes("`")) return false;
		if (target === "/dev/null" || target.startsWith("/dev/null/") || target === "/dev/stdout" || target === "/dev/stderr" || target === "&1" || target === "&2") {
			continue;
		}
		return false;
	}
	return true;
}

/** True when find is called without a writing primary. */
function findArgsReadOnly(args: string[]): boolean {
	return !args.some((a) => FIND_WRITERS.has(a));
}

/** True when a sed script runs a w/W/e command or carries a w/W/e flag on s. */
function sedScriptWrites(script: string): boolean {
	if (/s([\s\S])(?:\\[\s\S]|(?!\1)[\s\S])*?\1(?:\\[\s\S]|(?!\1)[\s\S])*?\1[0-9a-zA-Z]*[wWe]/.test(script)) return true;
	const addr = "(?:\\d+|\\$|\\/(?:\\\\[\\s\\S]|[^\\/\\n])*\\/|\\\\[^\\w\\s][^\\n]*|[\\s,~+!])*?";
	return new RegExp("(^|[;{\\n}])" + addr + "\\s*[wWe](?:\\s|$|;|\\})").test(script);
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

/** True when the awk program is visible inline and neither runs commands (system, pipe) nor writes files (print redirection, >>). Plain `>` comparisons are fine. */
function awkArgsReadOnly(args: string[]): boolean {
	let prog: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (t === "--") {
			prog = args[i + 1];
			break;
		}
		if (t === "-f" || t === "--file" || t.startsWith("--file=")) return false;
		if (t === "-E" || t.startsWith("-E") || t === "--exec" || t.startsWith("--exec=")) return false;
		if (t === "-i" || t.startsWith("-i") || t === "--include" || t.startsWith("--include=")) return false;
		if (t === "-F" || t === "-v" || t === "--field-separator" || t === "--assign") {
			i++;
			continue;
		}
		if (t.startsWith("--source=")) {
			prog = t.slice("--source=".length);
			break;
		}
		if (t === "--source") {
			prog = args[i + 1];
			break;
		}
		if (t.startsWith("--field-separator=") || t.startsWith("--assign=")) continue;
		if (t.startsWith("-F") || t.startsWith("-v")) continue;
		if (t.startsWith("--") || (t.startsWith("-") && t.length > 1)) return false;
		if (t === "-") continue;
		prog = t;
		break;
	}
	if (prog === undefined) return false;
	return !awkProgramWrites(prog);
}

/** True when an awk program runs a command or writes a file: any `system`, `| getline`, a print/printf pipe or `>`/`>>` redirection, `>>` anywhere, or `fflush(`. */
function awkProgramWrites(prog: string): boolean {
	let s = "";
	let inStr = false;
	let esc = false;
	for (let i = 0; i < prog.length; i++) {
		const c = prog[i];
		if (inStr) {
			if (esc) esc = false;
			else if (c === "\\") esc = true;
			else if (c === '"') inStr = false;
			s += " ";
			continue;
		}
		if (c === '"') {
			inStr = true;
			s += " ";
			continue;
		}
		s += c;
	}
	if (/\bsystem\b/.test(s)) return true;
	if (/\bfflush\s*\(/.test(s)) return true;
	if (/(^|[^|!])\|(?!\|)\s*getline\b/.test(s)) return true;
	if (s.includes(">>")) return true;
	const re = /\b(print|printf)\b/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(s)) !== null) {
		let j = m.index + m[0].length;
		let depth = 0;
		while (j < s.length) {
			const c = s[j];
			if (c === "(") {
				depth++;
				j++;
				continue;
			}
			if (c === ")") {
				if (depth > 0) depth--;
				j++;
				continue;
			}
			if (c === ";" || c === "\n" || c === "{" || c === "}") break;
			if (depth === 0) {
				if (c === ">") {
					if (s[j + 1] === ">") return true;
					if (s[j + 1] === "=") {
						j += 2;
						continue;
					}
					return true;
				}
				if (c === "|") {
					if (s[j + 1] === "|") {
						j += 2;
						continue;
					}
					return true;
				}
			}
			j++;
		}
	}
	return false;
}

/** Short xargs options taking a separate value. */
const XARGS_VALUE_OPTS = new Set(["-n", "-L", "-P", "-I", "-d", "-s", "-E", "-a"]);

/** Long xargs options taking a separate value. */
const XARGS_LONG_VALUE_OPTS = new Set([
	"--max-args", "--max-lines", "--max-procs", "--replace", "--delimiter",
	"--max-chars", "--eof", "--arg-file",
]);

/** Long xargs options taking no value. */
const XARGS_FLAG_OPTS = new Set([
	"--null", "--no-run-if-empty", "--verbose", "--exit", "--show-limits",
	"--help", "--version",
]);

/** True when the command xargs runs (or bare xargs echoing stdin) is itself read-only. */
function xargsArgsReadOnly(rest: WordToken[]): boolean {
	const args = rest.map((w) => w.text);
	let i = 0;
	while (i < args.length) {
		const t = args[i];
		if (t === "--") {
			i++;
			break;
		}
		if (t === "-0" || t === "-r" || t === "-t") {
			i++;
			continue;
		}
		if (XARGS_VALUE_OPTS.has(t) || XARGS_LONG_VALUE_OPTS.has(t)) {
			i += 2;
			continue;
		}
		if (XARGS_FLAG_OPTS.has(t)) {
			i++;
			continue;
		}
		if (t.startsWith("--") && t.includes("=")) {
			i++;
			continue;
		}
		if (t.startsWith("--")) return false;
		if (t.startsWith("-") && t.length > 1) {
			const cluster = t.slice(1);
			if (/^[0rt]+$/.test(cluster)) {
				i++;
				continue;
			}
			if (/^[nLPIEdsEa]/.test(cluster)) {
				i++;
				continue;
			}
			return false;
		}
		break;
	}
	const inner = rest.slice(i);
	if (inner.length === 0) return true;
	const cmd = inner
		.map((w) => (w.quoted ? `"${w.text.replace(/(["\\$`])/g, "\\$1")}"` : w.text))
		.join(" ");
	return isReadOnlyBash(cmd);
}

/** True when sort writes nowhere: no -o/--output with a file target (- and /dev/null stay read-only). */
function sortArgsReadOnly(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (t === "--") continue;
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

/** True when branch/tag/remote/worktree/config args are list/get forms: bare flags, values for --contains/--get/--get-all, and an optional pattern for -l/--list. */
function gitListOnlyReadOnly(rest: string[]): boolean {
	if (rest.length === 0) return true;
	let j = 0;
	while (j < rest.length) {
		const a = rest[j];
		if (a === "-a" || a === "-r" || a === "-v" || a === "--show-current" || a === "list") {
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
		if (a === "--contains" || a === "--get" || a === "--get-all") {
			j++;
			if (j >= rest.length) return false;
			j++;
			continue;
		}
		if (a.startsWith("--contains=") || a.startsWith("--get=") || a.startsWith("--get-all=")) {
			j++;
			continue;
		}
		return false;
	}
	return true;
}

/** True when git is called with global options skipped and a read-only subcommand. */
function gitArgsReadOnly(args: string[]): boolean {
	let i = 0;
	while (i < args.length) {
		const t = args[i];
		if (t === "-C" || t === "-c") {
			i += 2;
			continue;
		}
		if (t.startsWith("-c") && t.length > 2) {
			i++;
			continue;
		}
		if (t.startsWith("--git-dir") || t.startsWith("--work-tree")) {
			i += t.includes("=") ? 1 : 2;
			continue;
		}
		if (t === "--no-pager") {
			i++;
			continue;
		}
		break;
	}
	if (i >= args.length) return true;
	const sub = args[i];
	const rest = args.slice(i + 1);
	for (const a of rest) {
		if (a === "--output" || a.startsWith("--output=") || a === "-o") return false;
	}
	if (GIT_READONLY.has(sub)) return true;
	if (sub === "reflog") return !rest.some((a) => a === "expire" || a === "delete");
	if (sub === "stash") {
		if (rest.length === 0) return false;
		if (rest[0] === "list" || rest[0] === "show") return true;
		return false;
	}
	if (GIT_LIST_ONLY.has(sub)) return gitListOnlyReadOnly(rest);
	return false;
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
	};
	const area = args[0];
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

/** True when node only inspects (--test with optional --test-* flags, --version, --check); running a file can write. */
function nodeArgsReadOnly(args: string[]): boolean {
	if (args.length === 0) return false;
	const sawTest = args.includes("--test");
	let saw = false;
	for (const a of args) {
		if (a === "--test" || a === "--version" || a === "--check") {
			saw = true;
			continue;
		}
		if (a.startsWith("--test-")) {
			if (!sawTest) return false;
			continue;
		}
		if (a.startsWith("-")) return false;
	}
	return saw;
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

/** True when tokenized words form a read-only call: VAR=/timeout/time prefixes skipped, then an allowlisted command word with argument rules. No other wrapper (sudo, env with a command, nohup, bash -c, eval, ...) is allowed. */
function wordsAreReadOnly(words: WordToken[]): boolean {
	let idx = 0;
	for (;;) {
		if (idx >= words.length) return true;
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
	if (idx >= words.length) return true;
	const base = words[idx].text.split("/").pop() ?? "";
	if (base === "") return false;
	const rest = words.slice(idx + 1);
	const args = rest.map((w) => w.text);
	if (READONLY_WORDS.has(base)) {
		if (base === "env") return rest.length === 0;
		return true;
	}
	switch (base) {
		case "sort":
			return sortArgsReadOnly(args);
		case "tree":
			return treeArgsReadOnly(args);
		case "uniq":
			return uniqArgsReadOnly(args);
		case "xxd":
			return xxdArgsReadOnly(args);
		case "yq":
			return yqArgsReadOnly(args);
		case "fd":
			return fdArgsReadOnly(args);
		case "find":
			return findArgsReadOnly(args);
		case "sed":
			return sedArgsReadOnly(rest);
		case "awk":
		case "gawk":
		case "mawk":
		case "nawk":
			return awkArgsReadOnly(args);
		case "xargs":
			return xargsArgsReadOnly(rest);
		case "git":
			return gitArgsReadOnly(args);
		case "gh":
			return ghArgsReadOnly(args);
		case "flutter":
			return flutterArgsReadOnly(args);
		case "dart":
			return dartArgsReadOnly(args);
		case "node":
			return nodeArgsReadOnly(args);
		case "python":
		case "python3":
			return pythonArgsReadOnly(args);
		case "npm":
		case "pnpm":
		case "yarn":
			return pkgArgsReadOnly(args);
		case "pip":
		case "pip3":
			return pipArgsReadOnly(args);
		case "docker":
			return dockerArgsReadOnly(args);
		case "adb":
			return args.length >= 1 && args[0] === "devices";
		case "curl":
			return curlArgsReadOnly(args);
		case "wget":
			return wgetArgsReadOnly(args);
		default:
			return false;
	}
}

/** True when one segment is read-only: quoted heredoc bodies are data, unquoted heredoc bodies run $(...)/backtick substitutions (checked as further segments, plain text stays data), and $(...)/backtick/<(...) bodies are checked as further segments. */
function segmentIsReadOnly(seg: string): boolean {
	let core = seg;
	const docs = findHeredocRanges(seg);
	for (const d of docs.bodies) {
		if (!d.quoted) {
			for (const body of findHeredocBodySubstitutions(seg.slice(d.start, d.end))) {
				if (!isReadOnlyBash(body)) return false;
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
	const subs = findSubstitutions(core);
	for (const sub of subs) {
		if (!isReadOnlyBash(sub.body)) return false;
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
	if (!hasAllowedRedirectionsOnly(core)) return false;
	return wordsAreReadOnly(tokenizeWords(core));
}

/**
 * True only when every segment (split on &&, ||, ;, |, |&, newline, with
 * $(...), backtick and <(...) bodies checked as further segments) is read-only:
 * output redirection only to /dev/null, /dev/stdout, /dev/stderr, &1 or &2,
 * VAR=/timeout/time prefixes skipped, an allowlisted command word, and the
 * per-command argument rules from the spec. Fail-closed: anything not
 * explicitly allowed is not read-only. Empty commands are read-only.
 * Heredoc bodies and input redirection never count.
 */
export function isReadOnlyBash(command: string): boolean {
	if (typeof command !== "string") return false;
	if (command.trim() === "") return true;
	const segments = splitSegments(command);
	if (segments.length === 0) return true;
	return segments.every((seg) => segmentIsReadOnly(seg));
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
	const ids = new Set((state.plan?.parts ?? []).map((p) => p.id));
	const found: string[] = [];
	for (const d of descs) {
		const re = /\[P\d+\]/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(d)) !== null) {
			const id = m[0].slice(1, -1);
			if (ids.has(id) && !state.dispatched.includes(id) && !found.includes(id)) found.push(id);
		}
	}
	return { plan: state.plan, dispatched: [...state.dispatched, ...found] };
}

/** True when a task call (single or batched) targets an implementer role or uses category. */
function taskTargetsImplementer(input: Record<string, unknown>): boolean {
	const items: unknown[] = Array.isArray(input.tasks) && (input.tasks as unknown[]).length > 0
		? (input.tasks as unknown[])
		: [input];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.category === "string" && rec.category.trim() !== "") return true;
		if (typeof rec.subagent_type === "string" && (IMPLEMENTER_ROLES as string[]).includes(rec.subagent_type.trim())) {
			return true;
		}
	}
	return false;
}

/** Strips a leading "@" used by some tools to mark paths. */
function stripAt(p: string): string {
	const s = p.trim();
	return s.startsWith("@") ? s.slice(1) : s;
}

/** Resolves a gate path the way the tool layer does: strips "@", expands "~/", resolves against cwd. */
function resolveGatePath(p: string, cwd: string): string {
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

/**
 * Decides whether a lead tool call is blocked. Only edit, write, bash, and task
 * can be blocked; a bash call is subject to the gate exactly when it is not
 * read-only (isReadOnlyBash) and .md edits are
 * always allowed. Without a plan, edits, mutating bash, and implementer task calls
 * are blocked; with a plan, task calls are allowed, edits wait for ready parts to
 * be dispatched, and edit paths must belong to the plan.
 */
export function gateToolCall(
	toolName: string,
	input: Record<string, unknown>,
	state: GateState,
	cwd: string,
): { block: true; reason: string } | undefined {
	if (toolName !== "edit" && toolName !== "write" && toolName !== "bash" && toolName !== "task") return undefined;
	if (toolName === "bash") {
		if (typeof input.command !== "string" || isReadOnlyBash(input.command)) return undefined;
	} else if (toolName === "edit" || toolName === "write") {
		if (typeof input.path === "string" && resolveGatePath(input.path, cwd).endsWith(".md")) return undefined;
	}
	if (!state.plan) {
		if (toolName === "task" && !taskTargetsImplementer(input)) return undefined;
		return {
			block: true,
			reason: "Call parallel_plan first: list the parts of this work, the role and files of each, and which can run at the same time.",
		};
	}
	if (toolName === "task") return undefined;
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
