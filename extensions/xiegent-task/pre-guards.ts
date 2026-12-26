/**
 * Pre-dispatch guards for xiegent-task (see GLOSSARY.md: 사전 가드).
 *
 * Rules applied in the parent process before a child is spawned: the thinking cap and per-task override,
 * the brief fields and the notes on missing ones, the files a follow-up adds, and the <scope> block built for
 * parallel editors. No pi/tui imports and no process-level side effects, so tests import this directly.
 * The pi.on wiring and the execute() call sites stay in index.ts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isUnreachableNetworkPath } from "../shared/network.ts";
import { type PiPathOptions, piToolTarget, withoutMention } from "../shared/pi-path.ts";
import { findRepoRoot, isInsidePath } from "./checks.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** GPT models (sol included) and Claude Sonnet top out at xhigh ("max" becomes xhigh); Gemini tops out at high ("max"/"xhigh" become high, antigravity routing only goes up to high). */
const XHIGH_CAP_MODEL_RE = /^openai\/|\/gpt-|sonnet|mythos/i;
const GEMINI_MODEL_RE = /gemini/i;
export function capThinking(model: string | undefined, thinking: string | undefined): string | undefined {
	if (model !== undefined && GEMINI_MODEL_RE.test(model) && (thinking === "max" || thinking === "xhigh")) return "high";
	return thinking === "max" && model !== undefined && XHIGH_CAP_MODEL_RE.test(model) ? "xhigh" : thinking;
}

/** Per-task effort: replaces the role's thinking level, keeps model and fallback. */
export function applyThinkingOverride<T extends { thinking?: string }>(m: T, override?: string): T {
	if (override === undefined) return m;
	if (!THINKING_LEVELS.includes(override)) throw new Error(`Unknown thinking "${override}". Use one of: ${THINKING_LEVELS.join(", ")}`);
	return { ...m, thinking: override };
}

/** Brief guard: required delegation fields per role (skills/delegation-brief/SKILL.md). */
export const BRIEF_COMMON_FIELDS = ["Purpose", "Scope", "Stop conditions", "Output contract"];
export const BRIEF_ROLE_FIELDS: Record<string, string[]> = {
	backend: ["Requirements"],
	frontend: ["Requirements"],
	planner: ["Requirements"],
	designer: ["Requirements"],
	reviewer: ["Acceptance criteria"],
	"security-reviewer": ["Acceptance criteria"],
};
export const BRIEF_FIX_FIELDS = ["Finding", "Reproduction", "Fix scope", "Completion criteria"];
export const BRIEF_FOLLOWUP_FIELDS = ["Purpose", "Scope", "Stop conditions"];
export function briefRequiredFields(item: { subagent_type?: string; category?: string }): string[] {
	return item.subagent_type ? [...BRIEF_COMMON_FIELDS, ...(BRIEF_ROLE_FIELDS[item.subagent_type] ?? [])] : [...BRIEF_COMMON_FIELDS];
}
/** The Agent tool's own type names map onto the task role forms (R8): Plan uses document, everything else uses common. */
export function agentToolBriefFields(subagentType?: string): string[] {
	if (subagentType === "Plan") return briefRequiredFields({ subagent_type: "planner" });
	return [...BRIEF_COMMON_FIELDS];
}
// Only labels are aliases. Preserve field bodies (including quoted requirements and paths).
// The English side is every field name there ever was: one no form requires any more still starts a field.
const LEGACY_LABELS = new Map([
	["목적", "Purpose"],
	["확인된 사실", "Verified facts"],
	["범위", "Scope"],
	["예산", "Budget"],
	["종료 조건", "Stop conditions"],
	["출력 계약", "Output contract"],
	["요구사항 원문", "Requirements"],
	["시험", "Tests"],
	["깨질 입력", "Edge cases"],
	["실행 환경", "Environment"],
	["증거 조건", "Evidence criteria"],
	["정해진 구조", "Fixed structure"],
	["승인 기준", "Acceptance criteria"],
	["Finding 원문", "Finding"],
	["재현 프로브", "Reproduction"],
	["고칠 범위", "Fix scope"],
	["완료 조건", "Completion criteria"],
]);
const BRIEF_KNOWN_FIELDS = new Set(LEGACY_LABELS.values());
export interface BriefViolation { description: string; role: string; missing: string[]; }
/** `[Purpose]`, or `Purpose:` at the start of a line; only a known field name starts a field. */
const BRIEF_LABEL_RE = /^\s*(?:[-*]\s+|#{1,6}\s+)?(?:\[([^\]\r\n]+)\]:?|([^[\]:\r\n]+):)\s*(.*)$/;
const BRIEF_PLACEHOLDERS = new Set(["-", "…", "...", "?", "TODO", "TBD"]);
function briefContentIsEmpty(lines: string[]): boolean {
	const tokens: string[] = [];
	for (const line of lines) {
		const t = line.trim();
		if (t.startsWith("```")) continue;
		for (const tok of t.replace(/^[-*+](?:\s+|$)/, "").split(/\s+/)) if (tok) tokens.push(tok);
	}
	if (!tokens.length) return true;
	return tokens.every((tok) => BRIEF_PLACEHOLDERS.has(tok) || BRIEF_PLACEHOLDERS.has(tok.toUpperCase()) || /^\.+$/.test(tok) || /^\?+$/.test(tok));
}
/** Lines of each field in one prompt. Only a known field name starts a field: any other `[...]` line (e.g. `[1] ...`, `[Effective Requirement Contract]`) is content of the field above it. */
function briefFieldBodies(prompt: string) {
	const raw = new Map<string, string[]>();
	let current: string | undefined;
	let content: string[] = [];
	const flush = () => { if (current !== undefined) raw.set(current, [...(raw.get(current) ?? []), ...content]); };
	for (const line of String(prompt ?? "").split(/\r\n|\n|\r/)) {
		const m = line.match(BRIEF_LABEL_RE);
		const label = (m?.[1] ?? m?.[2])?.trim();
		if (m && label && (BRIEF_KNOWN_FIELDS.has(label) || LEGACY_LABELS.has(label))) {
			flush();
			current = label;
			content = [m[3]];
		} else if (current !== undefined) {
			// A blank quoted label at the end of a relayed report has no body; the
			// harness footer must not make it a conflicting second instruction.
			if (/^<\/(?:implementer-report|reviewer-findings|checks-failure|git-summary|reviewer-evidence) nonce="[^"]+">$/.test(line) && content.every(l => !l.trim())) {
				current = undefined;
			} else content.push(line);
		}
	}
	flush();
	const bodies = new Map<string, string[]>(), conflicts: string[] = [];
	for (const [label, lines] of raw) {
		const field = LEGACY_LABELS.get(label) ?? label;
		const prior = bodies.get(field);
		// Repeated same-language labels are additive as before. Never choose between two
		// different translations of a populated field, even if another form is complete.
		if (prior && !briefContentIsEmpty(prior) && !briefContentIsEmpty(lines) && prior.join("\n").trim() !== lines.join("\n").trim()) {
			conflicts.push(`Conflicting values for ${field}; clarify and submit one value (a quoted line that starts with a field label must be prefixed with \`>\` or moved to a mustRead file)`);
		}
		bodies.set(field, prior ? [...prior, ...lines] : lines);
	}
	return { bodies, conflicts };
}
function filledBriefFields(prompt: string) {
	const { bodies, conflicts } = briefFieldBodies(prompt);
	const filled = new Set([...bodies].filter(([, lines]) => !briefContentIsEmpty(lines)).map(([name]) => name));
	return { filled, conflicts };
}
const BRIEF_ADB_RE = /(?:^|[^\w.-])adb(?:\.exe)?(?:\s+(?:-[de]|-[stHP]\s+\S+))*\s+(?:shell|logcat|devices|install|exec-out|pull|push)\b/m;
/** The content check on a filled first-send brief: one fix-it line, or none. */
function briefContentProblems(prompt: string, role: string | undefined): string[] {
	return role === "debugger" && BRIEF_ADB_RE.test(prompt) ? ["debugger cannot run adb. Split device reads into a qa task"] : [];
}
export function briefMissingFields(prompt: string, fields: string[]): string[] {
	const { filled, conflicts } = filledBriefFields(prompt);
	if (conflicts.length) return conflicts;
	return fields.filter((f) => !filled.has(LEGACY_LABELS.get(f) ?? f));
}
/** R7: a follow-up satisfies the fix form or the follow-up form in full. Returns [] when one form is complete, else every field still missing from either form. */
export function briefFollowupMissing(prompt: string): string[] {
	const { filled, conflicts } = filledBriefFields(prompt);
	if (conflicts.length) return conflicts;
	const fixMissing = BRIEF_FIX_FIELDS.filter((f) => !filled.has(f));
	const followMissing = BRIEF_FOLLOWUP_FIELDS.filter((f) => !filled.has(f));
	if (!fixMissing.length || !followMissing.length) return [];
	return [...fixMissing, ...followMissing];
}
const SCOPE_NEGATION_RE = /건드리지|바꾸지\s*않|고치지\s*않|하지\s*않|말고|제외|읽기만|읽기\s*전용|그대로/;
// Briefs are written in English now, so the same exclusions must read as exclusions there too. English names the write
// and the exclusion in one sentence more often ("Edit b.ts instead of a.ts"), so only the part an exclusion governs is skipped.
const EN_EDIT = "(?:touch|chang|edit|modif|writ|alter|updat|delet|remov|rewr|refactor|mov|renam|creat|add|includ)\\w*";
const EN_NEGATION = "(?:do(?:es)?\\s+not|don't|doesn't|never|must\\s+not|mustn't|should\\s+not|shouldn't)";
/** A leading exclusion must end immediately before its object. */
const SCOPE_EXCLUDES_AFTER_EN_RE = new RegExp(`\\b(?:(?:${EN_NEGATION}|without)\\s+${EN_EDIT}|except(?:\\s+for)?|exclud(?:e|es|ing)|other\\s+than|(?:rather\\s+than|instead\\s+of)(?:\\s+${EN_EDIT})?|only\\s+read)\\b\\s*\\(?\\s*$`, "i");
/** Require a predicate adjacent to its subject, not an adjective in "the read-only flag". */
const SCOPE_EXCLUDES_BEFORE_EN_RE = /^\s*\(?\s*(?:(?:is|are|stays?|remains?|(?:must|should|will|shall|(?:needs|has|have)\s+to)\s+(?:stay|remain|be))\s+)?(?:read[\s-]?only|unchanged|untouched|as[\s-]is|(?:out\s+of|not\s+in)\s+scope|off[\s-]limits|excluded)(?=\s*(?:$|[,.!?:;()—–])|\s+(?:and|or|but|while|then)\b)/i;
const EN_MODAL_CHANGE = "(?:(?:must|should|will)\\s+not|cannot)\\s+(?:change|be\\s+(?:changed|modified|touched))";
const SCOPE_PASSIVE_EN_RE = new RegExp(`^\\s+(?:${EN_NEGATION}\\s+be\\s+${EN_EDIT}|${EN_MODAL_CHANGE})\\b`, "i");
const SCOPE_PRONOUN_MODAL_EN_RE = new RegExp(`\\bit\\s+${EN_MODAL_CHANGE}\\s*$`, "i");
const SCOPE_WRITE_VERB_EN_RE = new RegExp(`\\b(?:${EN_EDIT}|(?:fix|implement|replac|patch|extend|adjust)\\w*)\\s*$`, "i");
const SCOPE_LIST_JOIN_EN_RE = /^\s*(?:,(?:\s*(?:and|or|nor))?|and|or|nor|&)\s*$/i;

/** Only consecutive paths joined by list punctuation/conjunctions share an exclusion.
 * In particular, ", only X" starts a new object even without another write verb. */
function englishScopeExclusions(sentence: string, paths: readonly { tok: string; at: number }[]): [number, number][] {
	const ranges: [number, number][] = [];
	let previousEnd = 0;
	for (let i = 0; i < paths.length; i++) {
		const start = paths[i].at;
		const prefix = sentence.slice(previousEnd, start);
		let end = start + paths[i].tok.length;
		while (i + 1 < paths.length && SCOPE_LIST_JOIN_EN_RE.test(sentence.slice(end, paths[i + 1].at))) {
			i++;
			end = paths[i].at + paths[i].tok.length;
		}
		const suffix = sentence.slice(end, paths[i + 1]?.at);
		// In "Edit X; it must not change Y", the predicate belongs to "it", not to either path.
		// Don't reuse it as a leading command on Y.
		previousEnd = SCOPE_PRONOUN_MODAL_EN_RE.test(suffix) ? end + suffix.length : end;
		if (SCOPE_EXCLUDES_AFTER_EN_RE.test(prefix)) {
			ranges.push([start, end]);
		} else if (SCOPE_EXCLUDES_BEFORE_EN_RE.test(suffix) || SCOPE_PASSIVE_EN_RE.test(suffix) ||
			(/\bleav(?:e|ing)\s*$/i.test(prefix) && /^\s+alone\b/i.test(suffix))) {
			// "Edit X, Y unchanged" must still check the explicit write to X.
			if (!SCOPE_WRITE_VERB_EN_RE.test(prefix)) ranges.push([start, end]);
			else if (paths[i].at !== start) ranges.push([paths[i].at, end]);
		}
	}
	return ranges;
}
/**
 * Follow-up scope: the paths in its [Scope]/[Fix scope] outside the first task's `files` (task_send names them in a note, a
 * resume adds them through followupFileExtension). Only extension-bearing ASCII tokens with a directory part, outside backticks, URLs and exclusions count as paths;
 * a `files` entry ending in / or \ allows its folder. No files means nothing to check.
 * A Korean sentence that negates or excludes (SCOPE_NEGATION_RE) is skipped whole. In English only the part the exclusion governs is
 * skipped (englishScopeExclusions), so a write named in the same sentence is still judged.
 * Returns the paths outside.
 * shortcut: a bare file name (`index.ts`) is never judged, and a Korean sentence mixing a write with a negation is skipped whole; upgrade if a wrong write slips through in practice.
 */
export function followupScopeViolations(prompt: string, files: readonly string[] | undefined, cwd: string, platform: string = process.platform): string[] {
	if (!files?.length) return [];
	const norm = (p: string): string => {
		const r = resolveScopePath(cwd, p.replace(/\\/g, "/")).replace(/\\/g, "/");
		return platform === "win32" ? r.toLowerCase() : r;
	};
	const allowed = files.map((f) => ({ p: norm(f), dir: /[\\/]$/.test(f) }));
	const { bodies } = briefFieldBodies(prompt);
	const outside = new Set<string>();
	for (const name of ["Scope", "Fix scope"]) {
		let fenced = false;
		for (const line of bodies.get(name) ?? []) {
			if (fenced ? /^\s*```\s*$/.test(line) : /^\s*```[^`]*$/.test(line)) { fenced = !fenced; continue; }
			if (fenced) continue;
			const text = line.replace(/(`+)(?:(?!\1)[^])*?\1/g, " ").replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ");
			for (const sentence of text.split(/(?<=\.)\s+|。/)) {
				if (SCOPE_NEGATION_RE.test(sentence)) continue;
				const found: { tok: string; at: number }[] = [];
				// Mask path text without shifting offsets: neither "unchanged.ts" nor "except/" is a directive.
				const prose = sentence.replace(/(?:[A-Za-z]:)?[\w.\-/\\@~]+/g, (token, at: number) => {
					if (!/[\\/]/.test(token)) return token;
					const tok = token.replace(/\.+$/, "");
					if (/[^/\\]\.[A-Za-z][A-Za-z0-9]+$/.test(tok)) found.push({ tok, at });
					return "_".repeat(token.length);
				});
				if (!found.length) continue;
				const excluded = englishScopeExclusions(prose, found);
				for (const { tok, at } of found) {
					if (excluded.some(([a, b]) => at >= a && at < b)) continue;
					const n = norm(tok);
					if (!allowed.some((a) => n === a.p || (a.dir && n.startsWith(a.p.endsWith("/") ? a.p : `${a.p}/`)))) outside.add(tok);
				}
			}
		}
	}
	return [...outside];
}
/** The real path of `p`, or of its nearest existing ancestor with the missing tail appended. undefined: a link whose target is missing. */
function realNearest(p: string): string | undefined {
	const tail: string[] = [];
	for (let cur = path.resolve(p); ; cur = path.dirname(cur)) {
		try {
			return path.join(fs.realpathSync.native(cur), ...tail);
		} catch {
			if (fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
			if (path.dirname(cur) === cur) return path.join(cur, ...tail);
			tail.unshift(path.basename(cur));
		}
	}
}
/**
 * The paths a follow-up's [Scope] names outside the child's `files`: `added` are absolute and resolve (links followed) inside the
 * repository or worktree that holds `cwd`; `refused` are the ones outside it or in a .git directory, as written.
 */
export function followupFileExtension(prompt: string, files: readonly string[] | undefined, cwd: string): { added: { raw: string; file: string }[]; refused: string[] } {
	const out: { added: { raw: string; file: string }[]; refused: string[] } = { added: [], refused: [] };
	const outside = followupScopeViolations(prompt, files, cwd);
	if (!outside.length) return out;
	const home = realNearest(cwd) ?? path.resolve(cwd);
	const root = findRepoRoot(home) ?? home;
	for (const raw of outside) {
		const file = resolveScopePath(cwd, raw.replace(/\\/g, "/"));
		const real = isUnreachableNetworkPath(file) ? undefined : realNearest(file);
		const inGit = [file, real ?? ""].some((p) => p.split(/[\\/]/).some((seg) => seg.toLowerCase() === ".git"));
		if (real && !inGit && isInsidePath(real, root)) out.added.push({ raw, file });
		else out.refused.push(raw);
	}
	return out;
}
export function briefGuardViolations(items: { description: string; prompt: string; subagent_type?: string; category?: string; resume?: string }[], cfg?: false): BriefViolation[] {
	if (cfg === false) return [];
	const found: BriefViolation[] = [];
	for (const it of items) {
		const missing = it.resume ? briefFollowupMissing(it.prompt) : briefMissingFields(it.prompt, briefRequiredFields(it));
		const problems = missing.length || it.resume ? missing : briefContentProblems(it.prompt, it.subagent_type);
		if (problems.length) found.push({ description: it.description, role: it.subagent_type ?? it.category ?? "", missing: problems });
	}
	return found;
}
/** `missing or empty: [Scope], ...`; a conflict or content problem is a sentence and stays as it is. */
export function briefMissingText(missing: string[]): string {
	const fields = missing.filter((f) => BRIEF_KNOWN_FIELDS.has(f)).map((f) => `[${f}]`);
	return [...(fields.length ? [`missing or empty: ${fields.join(", ")}`] : []), ...missing.filter((f) => !BRIEF_KNOWN_FIELDS.has(f))].join("; ");
}
/** R8: the brief check for the other extension's delegation tools. Returns the note for the lead, else undefined. SubagentWorkflow builds its prompts inside that extension, so there is nothing to check. */
export function delegationToolBriefViolation(toolName: string, input: unknown): string | undefined {
	const args = (input && typeof input === "object" ? input : {}) as { prompt?: unknown; message?: unknown; subagent_type?: unknown; resume?: unknown };
	if (toolName !== "Agent" && toolName !== "steer_subagent") return undefined;
	const raw = toolName === "Agent" ? args.prompt : args.message;
	const text = typeof raw === "string" ? raw : "";
	const missing = toolName === "Agent" && !args.resume
		? briefMissingFields(text, agentToolBriefFields(typeof args.subagent_type === "string" ? args.subagent_type : undefined))
		: briefFollowupMissing(text);
	return missing.length ? `brief: ${briefMissingText(missing)}` : undefined;
}

/** The task fields withScopes reads. Structural: index.ts passes its own Item. */
export interface ScopeItem {
	description: string;
	prompt: string;
	subagent_type?: string;
	category?: string;
	files?: string[];
	scope?: string;
	worktree?: boolean;
}

/** The spec fields withScopes reads and writes. Structural: index.ts passes its own ChildSpec. */
export interface ScopeSpec {
	tools: string[];
	cwd: string;
	prompt: string;
	ownPrompt?: string;
	files?: string[];
	routeText?: string;
}

/** The place a `files` entry or a path in the lead's prose names: a mention without its "@", then the file pi's `edit` opens for it, which child-guards compares. */
function resolveScopePath(cwd: string, p: unknown, opts?: PiPathOptions): string {
	return piToolTarget("edit", withoutMention(String(p ?? ""), cwd, opts), cwd, opts);
}

/**
 * The first of a call's `files` and `mustRead` entries on a network host that does not answer. Many later steps open these files (the
 * required reads, an agy copy, the write scope), and each would hold pi for many seconds, so such a call is refused before any of them.
 */
export function unreachableFile(entries: readonly string[], cwd: string, platform?: NodeJS.Platform): string | undefined {
	return entries.find((p) => isUnreachableNetworkPath(resolveScopePath(cwd, p, { platform }), undefined, platform));
}

const editsFiles = (spec: ScopeSpec) => spec.tools.includes("edit") || spec.tools.includes("write");

/** True when two absolute entries are one path, or one is a folder around the other. */
const pathsMeet = (a: string, b: string): boolean => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);

/**
 * Descriptions of the parallel editing items that may reach another one's files without saying their part: no files
 * named, or a file that another item names too and no scope. An item in a worktree of its own reaches nobody's files.
 */
export function unscopedParallelItems(items: ScopeItem[], specsPerItem: ScopeSpec[][]): string[] {
	const editing = items
		.map((it, i) => ({ it, files: (it.files ?? []).map((f) => resolveScopePath(specsPerItem[i][0].cwd, f)), edits: !it.worktree && specsPerItem[i].some(editsFiles) }))
		.filter((e) => e.edits);
	if (editing.length < 2) return [];
	const shares = (e: (typeof editing)[number]) => editing.some((o) => o !== e && o.files.some((q) => e.files.some((p) => pathsMeet(p, q))));
	return editing.filter((e) => e.files.length === 0 || (!e.it.scope?.trim() && shares(e))).map((e) => e.it.description);
}

/**
 * Parallel editing by scope: the lead splits one change into parts, possibly inside the same file, and gives each
 * editing child its files and scope. Each child sees the other children's scopes; inside the child, edits outside
 * its files and write over existing files are blocked, and edits to one file are serialized by a lock.
 * A parallel editing child without files is told that others edit the repository and which files they named; one with files
 * gets the block instead, which lists the peers itself.
 */
export function withScopes<S extends ScopeSpec>(items: ScopeItem[], specsPerItem: S[][]): S[][] {
	const editing = items.map((_, i) => specsPerItem[i].some(editsFiles));
	const parallel = editing.filter(Boolean).length >= 2;
	const scoped = items.map((it, i) => (editing[i] && it.files?.length ? i : -1)).filter((i) => i >= 0);
	return specsPerItem.map((specs, i) => {
		const it = items[i];
		if (parallel && editing[i] && !scoped.includes(i)) {
			const named = [...new Set(scoped.filter((j) => j !== i).flatMap((j) => items[j].files!))];
			const line = `Other tasks edit the same repository at the same time. Files they named: ${named.join(", ") || "none"}.`;
			specs = specs.map((s) => ({ ...s, prompt: `${s.prompt}\n\n${line}`, ownPrompt: s.prompt, routeText: it.prompt }));
		}
		if (!scoped.includes(i)) return specs;
		const files = it.files!.map((f) => (f.endsWith("/") ? `${resolveScopePath(specs[0].cwd, f)}/` : resolveScopePath(specs[0].cwd, f)));
		const peers = scoped.filter((j) => j !== i).map((j) => `- ${items[j].subagent_type ?? items[j].category}: ${items[j].scope ?? items[j].files!.join(", ")}`);
		const block = [
			"<scope>",
			...(it.scope?.trim() ? [`Your part: ${it.scope}`] : []),
			`Files you may edit: ${files.join(", ")}. Edits to other files are blocked.`,
			...(peers.length ? [`Other workers are changing these parts at the same time:`, ...peers] : []),
			"Change only your part. Use the edit tool on existing files (write over an existing file is blocked: it would erase the others' edits). Do not run formatters or other commands that rewrite whole files. If a build or test fails because of code outside your part, report it instead of fixing it.",
			"</scope>",
		].join("\n");
		// ownPrompt keeps the prompt as it was before the block was appended, so required reads come from the lead's
		// own text: the block names peers' files and scopes, which are not instructions to read anything.
		return specs.map((s) => ({ ...s, files, prompt: `${s.prompt}\n\n${block}`, ownPrompt: s.ownPrompt ?? s.prompt, routeText: it.scope ? `${it.prompt}\n\nScope: ${it.scope}` : it.prompt }));
	});
}
