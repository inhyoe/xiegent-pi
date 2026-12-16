/**
 * Pre-dispatch guards for xiegent-task (see GLOSSARY.md: 사전 가드).
 *
 * Pure rules checked in the parent process before a child is spawned: the thinking cap and
 * per-task override, the split/parallel/skill guards, and the <scope> block built for parallel
 * editors. No pi/tui imports and no process-level side effects, so tests import this directly.
 * The pi.on wiring (registerSkillGuard) and the execute() call sites stay in index.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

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

/**
 * Split guard. One worker given several changes plus their tests runs 20-30 minutes, and a batch takes as long as its
 * slowest task. An implementation task for a guarded role that lists more files or has a longer prompt than the limits
 * is refused, so the lead splits it into parts of similar size sent together in `tasks`. A task that truly cannot be
 * split passes with `unsplittable` set to the reason. Returns one line per refused task; empty means all pass.
 */
export const SPLIT_GUARD_DEFAULTS = { roles: ["backend", "frontend"], maxFiles: 4, maxPromptChars: 5000 };
export const MIN_UNSPLITTABLE_CHARS = 20;
export function splitGuardViolations(
	items: { description: string; prompt: string; subagent_type?: string; files?: string[]; unsplittable?: string }[],
	cfg?: { roles?: string[]; maxFiles?: number; maxPromptChars?: number } | false,
): string[] {
	if (cfg === false) return [];
	const roles = cfg?.roles ?? SPLIT_GUARD_DEFAULTS.roles;
	const maxFiles = cfg?.maxFiles ?? SPLIT_GUARD_DEFAULTS.maxFiles;
	const maxChars = cfg?.maxPromptChars ?? SPLIT_GUARD_DEFAULTS.maxPromptChars;
	const refused: string[] = [];
	for (const it of items) {
		if (!it.subagent_type || !roles.includes(it.subagent_type)) continue;
		if ((it.unsplittable?.trim().length ?? 0) >= MIN_UNSPLITTABLE_CHARS) continue;
		const over: string[] = [];
		const files = it.files?.length ?? 0;
		const chars = it.prompt?.length ?? 0;
		if (files > maxFiles) over.push(`${files} files (limit ${maxFiles})`);
		if (chars > maxChars) over.push(`${chars} prompt characters (limit ${maxChars})`);
		if (over.length) refused.push(`"${it.description}" (${it.subagent_type}): ${over.join(", ")}`);
	}
	return refused;
}

/**
 * Parallel guard. A single delegated task should first be considered as parallel parts: the lead may be sending one
 * long job where two shorter ones would finish sooner. A lone task is refused unless its role is exempt or it carries
 * a `single_reason` of at least MIN_SINGLE_REASON_CHARS characters saying why it cannot be split. Returns the refusal
 * message, else undefined.
 */
export const PARALLEL_GUARD_DEFAULTS = { exemptRoles: ["devops"] };
export const MIN_SINGLE_REASON_CHARS = 20;
export function parallelGuardViolation(
	items: { description: string; subagent_type?: string; category?: string; single_reason?: string }[],
	cfg?: { exemptRoles?: string[] } | false,
): string | undefined {
	if (cfg === false) return undefined;
	if (items.length >= 2) return undefined;
	const it = items[0];
	if (!it) return undefined;
	if (it.subagent_type && (cfg?.exemptRoles ?? PARALLEL_GUARD_DEFAULTS.exemptRoles).includes(it.subagent_type)) return undefined;
	if ((it.single_reason?.trim().length ?? 0) >= MIN_SINGLE_REASON_CHARS) return undefined;
	return `Parallel guard: "${it.description}" was sent as a single task. First check whether it splits into independent parts that share no decisions or files (e.g. one librarian per source, unrelated changes A and B) and send them together in \`tasks\`. One feature with its tests is one part for one implementer: then set \`single_reason\` to say so (at least ${MIN_SINGLE_REASON_CHARS} characters).`;
}

/** Brief guard: required delegation fields per role (skills/delegation-brief/SKILL.md). */
export const BRIEF_COMMON_FIELDS = ["Purpose", "Verified facts", "Scope", "Budget", "Stop conditions", "Output contract"];
export const BRIEF_ROLE_FIELDS: Record<string, string[]> = {
	backend: ["Requirements", "Tests", "Edge cases", "Environment"],
	frontend: ["Requirements", "Tests", "Edge cases", "Environment"],
	explore: ["Evidence criteria"],
	librarian: ["Evidence criteria"],
	planner: ["Requirements", "Fixed structure"],
	designer: ["Requirements", "Fixed structure"],
	reviewer: ["Acceptance criteria"],
	"security-reviewer": ["Acceptance criteria"],
};
export const BRIEF_FIX_FIELDS = ["Finding", "Reproduction", "Fix scope", "Completion criteria"];
export const BRIEF_FOLLOWUP_FIELDS = ["Purpose", "Scope", "Stop conditions", "Output contract"];
export function briefRequiredFields(item: { subagent_type?: string; category?: string }): string[] {
	return item.subagent_type ? [...BRIEF_COMMON_FIELDS, ...(BRIEF_ROLE_FIELDS[item.subagent_type] ?? [])] : [...BRIEF_COMMON_FIELDS];
}
/** The Agent tool's own type names map onto the task role forms (R8): Explore uses research, Plan uses document, everything else uses common. */
export function agentToolBriefFields(subagentType?: string): string[] {
	if (subagentType === "Explore") return briefRequiredFields({ subagent_type: "explore" });
	if (subagentType === "Plan") return briefRequiredFields({ subagent_type: "planner" });
	return [...BRIEF_COMMON_FIELDS];
}
// Only labels are aliases. Preserve field bodies (including quoted requirements and paths).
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
const BRIEF_KNOWN_FIELDS = new Set([...BRIEF_COMMON_FIELDS, ...Object.values(BRIEF_ROLE_FIELDS).flat(), ...BRIEF_FIX_FIELDS, ...BRIEF_FOLLOWUP_FIELDS]);
export interface BriefViolation { description: string; role: string; missing: string[]; fields: string[]; }
const BRIEF_LABEL_RE = /^\s*(?:[-*]\s+|#{1,6}\s+)?\[([^\]\r\n]+)\]:?\s*(.*)$/;
const BRIEF_PLACEHOLDERS = new Set(["-", "…", "...", "?", "TODO", "TBD"]);
function briefContentIsEmpty(lines: string[]): boolean {
	const tokens: string[] = [];
	for (const line of lines) {
		const t = line.trim();
		if (/^```/.test(t)) continue;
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
		const label = m?.[1].trim();
		if (m && label && (BRIEF_KNOWN_FIELDS.has(label) || LEGACY_LABELS.has(label))) {
			flush();
			current = label;
			content = [m[2]];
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
export const BRIEF_BUDGET_MAX_MINUTES = 15;
const BRIEF_RESEARCH_RE = /grep\s+-n\S*\s*새로\s*확인|직접\s*찾아|다시\s*찾아|\b(?:search again|look it up yourself|find it yourself|recheck with grep -n)\b/i;
const BRIEF_ADB_RE = /(?:^|[^\w.-])adb(?:\.exe)?(?:\s+(?:-[de]|-[stHP]\s+\S+))*\s+(?:shell|logcat|devices|install|exec-out|pull|push)\b/m;
/** Content checks on a filled first-send brief. Returns one fix-it line per problem. */
function briefContentProblems(prompt: string, role: string | undefined): string[] {
	const problems: string[] = [];
	const budget = (briefFieldBodies(prompt).bodies.get("Budget") ?? []).join("\n");
	const firstMinutes = budget.match(/(\d+(?:\.\d+)?)\s*(?:분|min(?:ute)?s?\b)/i);
	const over = firstMinutes && Number(firstMinutes[1]) > BRIEF_BUDGET_MAX_MINUTES ? Number(firstMinutes[1]) : undefined;
	if (over !== undefined) problems.push(`[Budget] ${over} minutes exceeds the limit of ${BRIEF_BUDGET_MAX_MINUTES} minutes. Keep it at 14 minutes or less (70% of the 20-minute harness limit) and split the work into staged tasks`);
	if ((role === "planner" || role === "designer") && BRIEF_RESEARCH_RE.test(prompt)) problems.push("Document role brief contains a re-search phrase (e.g. 'search again', 'find it yourself'). Put path:line in [Verified facts] and remove that phrase");
	if (role === "debugger" && BRIEF_ADB_RE.test(prompt)) problems.push("debugger cannot run adb. Split device reads into a qa task");
	return problems;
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
/** The excluded path follows the phrase: "do not touch X", "instead of X", "except X". */
const SCOPE_EXCLUDES_AFTER_EN_RE = new RegExp(`\\b(?:(?:do(?:es)?\\s+not|don't|doesn't|never|must\\s+not|mustn't|should\\s+not|shouldn't)\\s+(?:be\\s+)?${EN_EDIT}|without\\s+${EN_EDIT}|except(?:\\s+for)?|exclud(?:e|es|ing)|other\\s+than|rather\\s+than|instead\\s+of|only\\s+read)\\b`, "gi");
/** The excluded path precedes the phrase: "X unchanged", "X is out of scope". */
const SCOPE_EXCLUDES_BEFORE_EN_RE = /\b(?:read[\s-]?only|unchanged|untouched|as[\s-]is|(?:out\s+of|not\s+in)\s+scope|off[\s-]limits|excluded)\b/gi;
const SCOPE_LEAVE_ALONE_EN_RE = /\bleav(?:e|ing)\b[^;]*?\balone\b/gi;
const SCOPE_WRITE_VERB_EN = "(?:edit|updat|rewr|modif|chang|fix|add|creat|writ|delet|remov|refactor|implement|mov|renam|replac|patch|extend|adjust)\\w*";
const SCOPE_WRITE_VERB_EN_RE = new RegExp(`\\b${SCOPE_WRITE_VERB_EN}`, "i");
const SCOPE_NEXT_WRITE_EN_RE = new RegExp(`(?:,|\\band\\b)\\s*(?:then\\s+|also\\s+)*${SCOPE_WRITE_VERB_EN}`, "i");
/**
 * The [start, end) parts of one sentence that an English exclusion governs. `paths` holds where its path tokens start.
 * A clause ends at `;` or "but". An exclusion covers the paths on its usual side (the other side when none is there),
 * and stops where a write begins: backwards at "keep"/"leave", or at a join (`,` or "and") that follows a write verb;
 * forwards at a join that a write verb follows.
 */
function englishScopeExclusions(sentence: string, paths: readonly number[]): [number, number][] {
	const ranges: [number, number][] = [];
	const ends = [...sentence.matchAll(/;|\bbut\b/gi)].map((m) => [m.index, m.index + m[0].length]);
	ends.push([sentence.length, sentence.length]);
	let off = 0;
	for (const [end, next] of ends) {
		const clause = sentence.slice(off, end);
		const base = off;
		const pathIn = (a: number, b: number): boolean => paths.some((p) => p >= base + a && p < base + b);
		const backStart = (at: number): number => {
			const kept = [...clause.slice(0, at).matchAll(/\b(?:keep|leav)(?:e|ing|s)?\b/gi)].pop();
			if (kept) return kept.index;
			let start = 0;
			for (const join of clause.matchAll(/,|\band\b/gi)) {
				if (join.index >= at) break;
				if (SCOPE_WRITE_VERB_EN_RE.test(clause.slice(start, join.index))) start = join.index + join[0].length;
			}
			return start;
		};
		const forwardEnd = (from: number): number => {
			const write = SCOPE_NEXT_WRITE_EN_RE.exec(clause.slice(from));
			return write ? from + write.index : clause.length;
		};
		const cover = (at: number, to: number, after: boolean): void => {
			const before: [number, number] = [backStart(at), to], behind: [number, number] = [at, forwardEnd(to)];
			const [first, second] = after ? [behind, before] : [before, behind];
			const [a, b] = pathIn(after ? to : first[0], after ? first[1] : at) ? first : second;
			ranges.push([base + a, base + b]);
		};
		for (const m of clause.matchAll(SCOPE_EXCLUDES_AFTER_EN_RE)) cover(m.index, m.index + m[0].length, true);
		for (const m of clause.matchAll(SCOPE_EXCLUDES_BEFORE_EN_RE)) cover(m.index, m.index + m[0].length, false);
		for (const m of clause.matchAll(SCOPE_LEAVE_ALONE_EN_RE)) ranges.push([base + m.index, base + m.index + m[0].length]);
		off = next;
	}
	return ranges;
}
/**
 * Follow-up scope guard: a task_send/resume follow-up keeps the first task's `files`, so a path in its [Scope]/[Fix scope] outside them
 * must go to a new task. Only extension-bearing ASCII tokens with a directory part, outside backticks, URLs and exclusions count as paths;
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
				for (const m of sentence.matchAll(/(?:[A-Za-z]:)?[\w.\-/\\@~]+/g)) {
					const tok = m[0].replace(/\.+$/, "");
					if (/[^/\\]\.[A-Za-z][A-Za-z0-9]+$/.test(tok) && /[\\/]/.test(tok)) found.push({ tok, at: m.index });
				}
				if (!found.length) continue;
				const excluded = englishScopeExclusions(sentence, found.map((f) => f.at));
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
export function briefGuardViolations(items: { description: string; prompt: string; subagent_type?: string; category?: string; resume?: string }[], cfg?: false): BriefViolation[] {
	if (cfg === false) return [];
	const refused: BriefViolation[] = [];
	for (const it of items) {
		if (it.resume) {
			const missing = briefFollowupMissing(it.prompt);
			if (missing.length) refused.push({ description: it.description, role: it.subagent_type ?? it.category ?? "", missing, fields: [...BRIEF_FIX_FIELDS, ...BRIEF_FOLLOWUP_FIELDS] });
			continue;
		}
		const fields = briefRequiredFields(it);
		const missing = briefMissingFields(it.prompt, fields);
		if (missing.length) { refused.push({ description: it.description, role: it.subagent_type ?? it.category ?? "", missing, fields }); continue; }
		const problems = briefContentProblems(it.prompt, it.subagent_type);
		if (problems.length) refused.push({ description: it.description, role: it.subagent_type ?? it.category ?? "", missing: problems, fields });
	}
	return refused;
}
const briefTemplate = (fields: string[]): string => fields.map((f) => `[${f}]`).join("\n");
/** R8: the brief check for the other extension's delegation tools. Returns the block reason, else undefined. */
export function delegationToolBriefViolation(toolName: string, input: unknown): string | undefined {
	const args = (input && typeof input === "object" ? input : {}) as { prompt?: unknown; message?: unknown; subagent_type?: unknown; resume?: unknown };
	if (toolName === "SubagentWorkflow") {
		return "Brief guard: SubagentWorkflow builds its inner agent prompts inside the extension, so they cannot be checked. Split the work and send it with the task tool (`tasks`) instead. To turn this guard off: XIEGENT_BRIEF_GUARD=off or briefGuard: false. See skills/delegation-brief/SKILL.md.";
	}
	if (toolName === "Agent" && !args.resume) {
		const fields = agentToolBriefFields(typeof args.subagent_type === "string" ? args.subagent_type : undefined);
		const missing = briefMissingFields(typeof args.prompt === "string" ? args.prompt : "", fields);
		if (!missing.length) return undefined;
		return `Brief guard: missing or empty required field(s): ${missing.map((f) => `[${f}]`).join(", ")}. Fill every field and call again. See skills/delegation-brief/SKILL.md.\n${briefTemplate(fields)}`;
	}
	if (toolName === "Agent" || toolName === "steer_subagent") {
		const text = toolName === "Agent" ? args.prompt : args.message;
		const missing = briefFollowupMissing(typeof text === "string" ? text : "");
		if (!missing.length) return undefined;
		return `Brief guard: a follow-up must fill one form in full (missing or empty: ${missing.map((f) => `[${f}]`).join(", ")}). See skills/delegation-brief/SKILL.md.\n${briefTemplate(BRIEF_FIX_FIELDS)}\n${briefTemplate(BRIEF_FOLLOWUP_FIELDS)}`;
	}
	return undefined;
}

/**
 * Skill-order guard. A skill folder under `skills/` is only useful once its notes are there: writing
 * `skills/<name>/SKILL.md` needs `research.md` and `usage.md` in the same folder, `skills/<name>/usage.md` needs
 * the `research.md`, and `skills/<name>/demo.html` needs the `SKILL.md`. Pure and filesystem-injected so tests can
 * drive it; registerSkillGuard supplies the environment switch and the real filesystem. Returns the reason for the
 * first missing file, else undefined.
 */
export function skillGuardViolations(toolName: string, filePath: string, opts?: { exists?: (p: string) => boolean }): string | undefined {
	if (toolName !== "write" && toolName !== "edit") return undefined;
	const exists = opts?.exists ?? fs.existsSync;
	const p = String(filePath ?? "").replace(/\\/g, "/");
	const i = p.lastIndexOf("/skills/");
	const start = i >= 0 ? i : p.startsWith("skills/") ? -1 : -2;
	if (start === -2) return undefined;
	const m = p.slice(start + 1).match(/^skills\/([^/]+)\/(SKILL\.md|usage\.md|demo\.html)$/);
	if (!m) return undefined;
	const base = `${p.slice(0, start + 1)}skills/${m[1]}`;
	const need = m[2] === "SKILL.md" ? ["research.md", "usage.md"] : m[2] === "usage.md" ? ["research.md"] : ["SKILL.md"];
	for (const f of need) {
		if (!exists(`${base}/${f}`)) return `Skill guard: write ${base}/${f} first`;
	}
	return undefined;
}

/** The task fields withScopes reads. Structural: index.ts passes its own Item. */
export interface ScopeItem {
	description: string;
	prompt: string;
	subagent_type?: string;
	category?: string;
	files?: string[];
	scope?: string;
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

/** Resolves a scope entry the way pi's file tools do (leading "@", "~/", relative to cwd). */
function resolveScopePath(cwd: string, p: unknown): string {
	let s = String(p ?? "").replace(/^@/, "");
	if (s === "~" || s.startsWith("~/")) s = path.join(os.homedir(), s.slice(1));
	return path.resolve(cwd, s);
}

const editsFiles = (spec: ScopeSpec) => spec.tools.includes("edit") || spec.tools.includes("write");

/**
 * Parallel editing by scope: the lead splits one change into parts, possibly inside the same file, and gives each
 * editing child its files and scope. Each child sees the other children's scopes; inside the child, edits outside
 * its files and write over existing files are blocked, and edits to one file are serialized by a lock.
 */
export function withScopes<S extends ScopeSpec>(items: ScopeItem[], specsPerItem: S[][]): S[][] {
	const editing = items.map((_, i) => specsPerItem[i].some(editsFiles));
	if (editing.filter(Boolean).length >= 2) {
		const missing = items.filter((it, i) => editing[i] && !(it.files?.length && it.scope?.trim())).map((it) => `"${it.description}"`);
		if (missing.length) throw new Error(`Parallel editing tasks need files and scope each, so they do not overwrite each other. Missing in: ${missing.join(", ")}.`);
	}
	const scoped = items.map((it, i) => (editing[i] && it.files?.length ? i : -1)).filter((i) => i >= 0);
	return specsPerItem.map((specs, i) => {
		const it = items[i];
		if (!scoped.includes(i)) return specs;
		const files = it.files!.map((f) => (f.endsWith("/") ? `${resolveScopePath(specs[0].cwd, f)}/` : resolveScopePath(specs[0].cwd, f)));
		const peers = scoped.filter((j) => j !== i).map((j) => `- ${items[j].subagent_type ?? items[j].category}: ${items[j].scope}`);
		const block = [
			"<scope>",
			`Your part: ${it.scope ?? "(see the task)"}`,
			`Files you may edit: ${files.join(", ")}. Edits to other files are blocked.`,
			...(peers.length ? [`Other workers are changing these parts at the same time:`, ...peers] : []),
			"Change only your part. Use the edit tool on existing files (write over an existing file is blocked: it would erase the others' edits). Do not run formatters or other commands that rewrite whole files. If a build or test fails because of code outside your part, report it instead of fixing it.",
			"</scope>",
		].join("\n");
		// ownPrompt keeps the prompt as it was before the block was appended, so required reads come from the lead's
		// own text: the block names peers' files and scopes, which are not instructions to read anything.
		return specs.map((s) => ({ ...s, files, prompt: `${s.prompt}\n\n${block}`, ownPrompt: s.prompt, routeText: it.scope ? `${it.prompt}\n\nScope: ${it.scope}` : it.prompt }));
	});
}
