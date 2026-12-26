/**
 * Xiegent skilldraft: a draft store for reusable skills.
 *
 * The agent writes drafts into ~/.xiegent/skill-drafts/<name>/SKILL.md; only the user can
 * install one (see index.ts `/skill-drafts approve`). Drafts are linted before they are
 * written and again before they are installed, so a hand edit cannot install a bad skill.
 *
 * Roots are function arguments, not constants, so tests use temp directories.
 * No pi imports: tests import this module directly.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { screenWholeText } from "../screen.ts";

export const SKILL_FILE = "SKILL.md";
/** Agent Skills name rule, tightened to 2..40 characters. */
export const NAME_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
/** Windows reserved device names, refused case-insensitively on every platform. */
export const RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
export const RESERVED_PROBLEM = "name must not be a Windows reserved device name (con, prn, aux, nul, com1-com9, lpt1-lpt9)";
export const MIN_DESCRIPTION = 20;
export const MAX_DESCRIPTION = 1024;
export const MAX_BODY = 20_000;

export interface DraftFields {
	name: string;
	description: string;
	body: string;
}

/** ~/.xiegent/skill-drafts */
export function defaultDraftRoot(home: string = os.homedir()): string {
	return path.join(home, ".xiegent", "skill-drafts");
}

export function draftDir(root: string, name: string): string {
	return path.join(root, name);
}

export function draftPath(root: string, name: string): string {
	return path.join(root, name, SKILL_FILE);
}

/** The user skills directory pi loads (`<agent dir>/skills`, docs/skills.md). */
export function userSkillsRoot(agentDir: string): string {
	return path.join(agentDir, "skills");
}

/**
 * SKILL.md text for the fields, frontmatter first.
 * Values are YAML double-quoted: JSON.stringify output is valid YAML and escapes `:`, `#`,
 * quotes and backslashes, so a description stays one scalar instead of breaking the block.
 */
export function renderDraft(f: DraftFields): string {
	return `---\nname: ${JSON.stringify(f.name)}\ndescription: ${JSON.stringify(f.description)}\n---\n\n${f.body}\n`;
}

/** A frontmatter value: a JSON/YAML double-quoted scalar is decoded, anything else is taken as written. */
function scalarValue(raw: string): string {
	const v = raw.trim();
	if (!v.startsWith('"')) return v;
	try {
		const parsed: unknown = JSON.parse(v);
		if (typeof parsed === "string") return parsed;
	} catch {
		// Not a JSON-compatible quoted scalar (an escaped YAML form): keep the text as written.
	}
	return v;
}

/** Parses SKILL.md text; fields are trimmed, and a missing frontmatter yields empty fields. */
export function parseDraft(text: string): DraftFields {
	const nl = text.startsWith("---") ? text.indexOf("\n") : -1;
	if (nl < 0) return { name: "", description: "", body: text.trim() };
	const rest = text.slice(nl + 1);
	const end = rest.search(/^---[ \t]*\r?$/m);
	if (end < 0) return { name: "", description: "", body: text.trim() };
	const head = rest.slice(0, end);
	const body = rest.slice(end).replace(/^---[ \t]*\r?\n?/, "");
	const fields: DraftFields = { name: "", description: "", body: body.trim() };
	for (const line of head.split(/\r?\n/)) {
		const m = /^([A-Za-z_-]+):[ \t]*(.*)$/.exec(line);
		if (!m) continue;
		if (m[1] === "name") fields.name = scalarValue(m[2]);
		else if (m[1] === "description") fields.description = scalarValue(m[2]);
	}
	return fields;
}

/** True when `p` is a proper descendant of `root` (no `..` escape). */
function within(root: string, p: string): boolean {
	const rel = path.relative(path.resolve(root), path.resolve(p));
	return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** A frontmatter block of its own inside the body: a `---` line, key lines, then `---`. */
function hasFrontmatter(body: string): boolean {
	const trimmed = body.replace(/^\s+/, "");
	if (/^---[ \t]*(\r?\n|$)/.test(trimmed)) return true;
	return /\n---[ \t]*\r?\n[ \t]*[A-Za-z_-]+:[^\n]*\r?\n---[ \t]*(\r?\n|$)/.test(body);
}

/** Every reason the draft is not installable, in one list. An empty list means it is fine. */
export function lintDraft(f: DraftFields, root?: string): string[] {
	const problems: string[] = [];
	if (!NAME_RE.test(f.name)) problems.push(`name must match ${NAME_RE} (2-40 chars, lowercase letters, digits and hyphens)`);
	if (/[\\/]/.test(f.name) || f.name.includes("..")) problems.push("name must not contain a path separator or '..' (no path traversal)");
	// Windows reserved device names break a directory on Windows and are confusing everywhere.
	if (RESERVED_NAME_RE.test(f.name)) problems.push(RESERVED_PROBLEM);
	if (root !== undefined && !within(root, draftDir(root, f.name))) problems.push("name must not resolve outside the drafts directory");
	const d = f.description;
	if (d.length < MIN_DESCRIPTION || d.length > MAX_DESCRIPTION) {
		problems.push(`description must be ${MIN_DESCRIPTION}..${MAX_DESCRIPTION} characters (got ${d.length})`);
	}
	if (/[\r\n]/.test(d)) problems.push("description must be a single line");
	const b = f.body;
	if (b.trim().length === 0) problems.push("body must not be empty");
	if (b.length > MAX_BODY) problems.push(`body must be at most ${MAX_BODY} characters (got ${b.length})`);
	if (hasFrontmatter(b)) problems.push("body must not contain its own frontmatter block");
	// Secrets: the memory screen's rules (redact() shapes plus credential assignments).
	const secrets: string[] = [];
	for (const [label, text] of [["description", d], ["body", b]] as const) {
		const screen = screenWholeText(text);
		if (!screen.ok) secrets.push(`${label} must not contain a secret (${screen.reason})`);
	}
	if (secrets.length === 0) {
		// A secret split between the two is in neither one alone.
		const screen = screenWholeText(`${d}\n${b}`);
		if (!screen.ok) secrets.push(`description and body together must not contain a secret (${screen.reason})`);
	}
	problems.push(...secrets);
	return problems;
}

export function readDraft(root: string, name: string): DraftFields | undefined {
	if (!NAME_RE.test(name)) return undefined;
	try {
		return parseDraft(fs.readFileSync(draftPath(root, name), "utf8"));
	} catch {
		return undefined;
	}
}

export function existsDraft(root: string, name: string): boolean {
	if (!NAME_RE.test(name)) return false;
	return fs.existsSync(draftDir(root, name));
}

export interface DraftEntry {
	name: string;
	description: string;
	path: string;
}

/** Every draft directory, name-sorted; unreadable entries are skipped. */
export function listDrafts(root: string): DraftEntry[] {
	let names: string[];
	try {
		names = fs.readdirSync(root);
	} catch {
		return [];
	}
	const out: DraftEntry[] = [];
	for (const name of names.sort()) {
		if (!NAME_RE.test(name)) continue;
		const f = readDraft(root, name);
		if (!f) continue;
		out.push({ name, description: f.description, path: draftPath(root, name) });
	}
	return out;
}

export type DraftResult = { ok: true; path: string; fields: DraftFields; problems: string[] } | { ok: false; problems: string[] };

/** Writes a new draft; refuses to overwrite an existing one. */
export function createDraft(root: string, fields: DraftFields): DraftResult {
	const problems = lintDraft(fields, root);
	if (problems.length > 0) return { ok: false, problems };
	if (existsDraft(root, fields.name)) return { ok: false, problems: [`a draft named "${fields.name}" already exists`] };
	const file = draftPath(root, fields.name);
	fs.mkdirSync(draftDir(root, fields.name), { recursive: true });
	fs.writeFileSync(file, renderDraft(fields), "utf8");
	return { ok: true, path: file, fields, problems: [] };
}

/** Literal replacement inside the body: `old` must occur exactly once, and `next` is used verbatim. */
export function patchDraft(root: string, name: string, old: string, next: string): DraftResult {
	const current = readDraft(root, name);
	if (!current) return { ok: false, problems: [`no draft named "${name}"`] };
	if (old.length === 0) return { ok: false, problems: ["old must not be empty"] };
	const parts = current.body.split(old);
	if (parts.length === 1) return { ok: false, problems: [`old text does not occur in the draft body: ${JSON.stringify(old.slice(0, 60))}`] };
	if (parts.length > 2) return { ok: false, problems: [`old text occurs ${parts.length - 1} times in the draft body; it must occur exactly once`] };
	const fields: DraftFields = { ...current, body: parts.join(next) };
	const problems = lintDraft(fields, root);
	if (problems.length > 0) return { ok: false, problems };
	fs.writeFileSync(draftPath(root, name), renderDraft(fields), "utf8");
	return { ok: true, path: draftPath(root, name), fields, problems: [] };
}

export interface InstallPlan {
	problems: string[];
	from: string;
	to: string;
}

/** Re-lints the draft and reports where it would go; also checks the target for a name clash. */
export function installPlan(root: string, skillsRoot: string, name: string): InstallPlan {
	const from = draftPath(root, name);
	const to = draftPath(skillsRoot, name);
	const current = readDraft(root, name);
	if (!current) return { problems: [`no draft named "${name}"`], from, to };
	const problems = lintDraft(current, root);
	if (problems.length > 0) return { problems, from, to };
	if (!within(skillsRoot, draftDir(skillsRoot, name))) return { problems: ["name must not resolve outside the skills directory"], from, to };
	if (fs.existsSync(draftDir(skillsRoot, name)) || fs.existsSync(to)) {
		return { problems: [`a skill named "${name}" already exists at ${to}`], from, to };
	}
	return { problems: [], from, to };
}

export type InstallResult = { ok: true; to: string } | { ok: false; problems: string[] };

/** The two filesystem operations an install needs; tests inject failing ones. */
export interface InstallFs {
	rename?: (from: string, to: string) => void;
	copyFile?: (from: string, to: string) => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const errorCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;

/**
 * The result for a failed move or copy. The target is never deleted here: a rename makes the
 * target ours only when it returns, so an existing one belongs to another session that installed
 * the skill first. The draft stays untouched either way.
 */
function installFailure(plan: InstallPlan, name: string, to: string, verb: string, err: unknown): InstallResult {
	if (fs.existsSync(to)) {
		return { ok: false, problems: [`a skill named "${name}" already exists at ${plan.to}: another session installed it first, so the draft is unchanged`] };
	}
	return { ok: false, problems: [`could not ${verb} ${plan.to}: ${errorText(err)}; the draft is unchanged, retry the install`] };
}

/**
 * Moves a draft into the user skills directory. The caller owns the user's confirmation.
 * Only a cross-device rename (EXDEV) falls back to copying; the copy goes into a hidden temp
 * sibling that pi does not load as a skill and is renamed into place afterwards, so a failed
 * copy leaves no half-installed target to block the next approve. Ownership rule: our rename
 * returning is what makes the target ours, so a failure only ever deletes our own temp; if the
 * target exists it is someone else's install and the error says the skill already exists.
 * The draft stays on every failure, and the error says so.
 */
export function installDraft(root: string, skillsRoot: string, name: string, ops: InstallFs = {}): InstallResult {
	const plan = installPlan(root, skillsRoot, name);
	if (plan.problems.length > 0) return { ok: false, problems: plan.problems };
	const rename = ops.rename ?? fs.renameSync;
	const copyFile = ops.copyFile ?? fs.copyFileSync;
	const from = draftDir(root, name);
	const to = draftDir(skillsRoot, name);
	try {
		fs.mkdirSync(skillsRoot, { recursive: true });
		rename(from, to);
		return { ok: true, to: plan.to };
	} catch (err) {
		if (errorCode(err) !== "EXDEV") return installFailure(plan, name, to, "move the draft", err);
	}
	const temp = path.join(skillsRoot, `.${name}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
	// Until our rename into place returns, only `temp` is ours to delete.
	let ownTarget = false;
	try {
		fs.mkdirSync(temp);
		copyFile(plan.from, path.join(temp, SKILL_FILE));
		rename(temp, to);
		ownTarget = true;
		fs.rmSync(from, { recursive: true, force: true });
		return { ok: true, to: plan.to };
	} catch (err) {
		fs.rmSync(temp, { recursive: true, force: true });
		// Only our own rename made this target ours, so rolling it back removes our install, not another session's.
		if (ownTarget) fs.rmSync(to, { recursive: true, force: true });
		return installFailure(plan, name, to, "copy the draft", err);
	}
}

/** Deletes a draft directory. */
export function discardDraft(root: string, name: string): { ok: boolean; problems: string[] } {
	if (!existsDraft(root, name)) return { ok: false, problems: [`no draft named "${name}"`] };
	fs.rmSync(draftDir(root, name), { recursive: true, force: true });
	return { ok: true, problems: [] };
}
