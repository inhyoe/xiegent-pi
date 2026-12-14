/**
 * xiegent-skill-dedupe: pi keeps the first skill of a name and prints a collision warning at every start. When a
 * skill of this package also exists in the user's skill folders (`<home>/.agents/skills/<name>/SKILL.md`,
 * `<agentDir>/skills/<name>/SKILL.md`) with the same content (CRLF/LF aside), session_start force-excludes the
 * package copy (`-skills/<name>` in this package's entry of `<agentDir>/settings.json`, pi docs packages.md
 * "Package filtering"); a differing copy is only announced if the package copy is not already excluded. Nothing is
 * written unless settings.json is a valid object with a `packages` array holding an entry for this package.
 * Off: XIEGENT_SKILL_DEDUPE=off.
 *
 * shortcut: only a local-path entry (`..\..\xiegent-pi`, absolute or `~/`) is recognised as this package, and the
 * user copy is looked up by the skill's name as folder name; upgrade when npm/git installs or renamed folders matter.
 */
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isUtf8 } from "node:buffer";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isOff } from "../../shared/flags.ts";
import { isChild } from "../../shared/task-env.ts";

const OFF_FLAG = "XIEGENT_SKILL_DEDUPE";
const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
/** Conflict notices already shown by this process (a /new or /resume repeats session_start). */
const announced = new Set<string>();

export interface SkillDedupeOptions {
	env?: Record<string, string | undefined>;
	homedir?: string;
	agentDir?: string;
	packageRoot?: string;
	/** Test seam: runs right before the settings lock is taken (a window in which another pi may save settings). */
	beforeSettingsLock?: () => void;
}

/** A package skill whose identical user copies were enabled when last looked at. */
interface Candidate {
	rel: string;
	copies: { file: string; base: string }[];
}

interface PackageSkill {
	name: string;
	/** Folder relative to the package root, posix: the exact pattern pi matches a SKILL.md against. */
	rel: string;
	file: string;
	text: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** latin1 keeps every byte distinct: a BOM or any other byte difference counts as a content difference. */
function readRaw(file: string): string | undefined {
	try {
		return fs.statSync(file).isFile() ? fs.readFileSync(file, "latin1") : undefined;
	} catch {
		return undefined;
	}
}

function skillName(text: string): string | undefined {
	const front = /^(?:\xEF\xBB\xBF)?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
	const name = front === undefined ? undefined : /^name:[ \t]*(.*?)[ \t]*$/m.exec(front)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");
	return name || undefined;
}

function packageSkills(root: string): PackageSkill[] {
	let listed: unknown;
	try {
		listed = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))?.pi?.skills;
	} catch {
		return [];
	}
	const skills: PackageSkill[] = [];
	for (const entry of Array.isArray(listed) ? listed : []) {
		const rel = typeof entry === "string" ? entry.replace(/^\.\//, "") : "";
		if (!rel.endsWith("/SKILL.md")) continue;
		const file = path.join(root, rel);
		const text = readRaw(file);
		const name = text === undefined ? undefined : skillName(text);
		if (text !== undefined && name !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) skills.push({ name, rel: rel.slice(0, -"/SKILL.md".length), file, text });
	}
	return skills;
}

/** pi's own rule for a package source: trim, `~` is the home folder, relative paths are relative to the settings folder. */
function resolveSource(source: string, baseDir: string, homedir: string): string | undefined {
	const s = source.trim();
	// Do not let path.resolve erase a remote source prefix via '..'. Keep absolute Windows drive paths.
	if (!s || (!path.isAbsolute(s) && /^[^/\\]+:/.test(s))) return undefined;
	return path.resolve(baseDir, /^~(?=$|[\\/])/.test(s) ? path.join(homedir, s.slice(1)) : s);
}

function canonical(p: string): string {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return path.resolve(p);
	}
}

function packageIndex(packages: unknown[], agentDir: string, homedir: string, root: string): number {
	const rootKey = canonical(root);
	return packages.findIndex((entry) => {
		const source = isRecord(entry) ? entry.source : entry;
		const local = typeof source === "string" ? resolveSource(source, agentDir, homedir) : undefined;
		return local !== undefined && canonical(local) === rootKey;
	});
}

/** `{ value: undefined }` when settings.json is absent; undefined when it exists but cannot be read or parsed. */
function readSettings(agentDir: string): { value: unknown } | undefined {
	const file = path.join(agentDir, "settings.json");
	if (!fs.existsSync(file)) return { value: undefined };
	try {
		return { value: JSON.parse(fs.readFileSync(file, "utf8")) };
	} catch {
		return undefined;
	}
}

/** Top-level `skills` overrides for auto-discovered user copies; undefined for an invalid override. */
function topLevelSkills(settings: unknown): unknown[] | undefined {
	const skills = isRecord(settings) ? settings.skills : undefined;
	return skills === undefined ? [] : Array.isArray(skills) ? skills : undefined;
}

const posix = (p: string) => p.replace(/\\/g, "/").toLowerCase();

/**
 * pi's normalizeExactPattern (package-manager.js) for a `+`/`-` entry: a leading `./` is dropped and the separators
 * become `/`. undefined when pi would also rewrite it (`~`, `file://`, a Git Bash `/c/...` path on Windows).
 */
function exactPattern(entry: string): string | undefined {
	const body = entry.slice(1).replace(/^\.[\\/]/, "");
	if (/^(~|file:\/\/)/.test(body) || (process.platform === "win32" && body.startsWith("/"))) return undefined;
	return body.split(path.sep).join("/");
}

/**
 * Whether a top-level `skills` override may switch this user copy off (a plain entry only adds paths). `baseDir` is the
 * folder pi matches against: the agent dir, or `<home>/.agents`. Judged in pi's order (isEnabledByOverrides): `-` wins
 * over `+`, `+` over `!`; `+`/`-` match exactly (case-sensitive), `!` is a glob.
 * shortcut: a `-` that cannot be normalized here counts as disabled, a `+` as no match, and any `!` glob or `~` counts as
 * "may", so an exotic pattern can only suppress a dedupe, never cause one; upgrade to a real glob match if that costs
 * users a needed dedupe.
 */
function mayBeDisabled(overrides: unknown[] | undefined, file: string, baseDir: string): boolean {
	if (overrides === undefined || overrides.some((entry) => typeof entry !== "string")) return true;
	const entries = overrides as string[];
	const dir = path.dirname(file);
	// A case-insensitive read can succeed with the skill name even when pi discovers a differently cased folder.
	if (entries.length > 0) {
		try {
			if (!fs.readdirSync(path.dirname(dir)).includes(path.basename(dir))) return true;
		} catch {
			// The folder's spelling is unknown. Keep this package copy and continue checking the others.
			return true;
		}
	}
	const piExact = [path.relative(baseDir, file), file, path.relative(baseDir, dir), dir].map((p) => p.split(path.sep).join("/"));
	const exactly = (entry: string) => {
		const pattern = exactPattern(entry);
		return pattern !== undefined && piExact.includes(pattern);
	};
	if (entries.some((entry) => entry.startsWith("-") && (exactPattern(entry) === undefined || exactly(entry)))) return true;
	if (entries.some((entry) => entry.startsWith("+") && exactly(entry))) return false;
	const globbed = [dir, file, path.relative(baseDir, dir), path.relative(baseDir, file), path.basename(dir), "SKILL.md"].map(posix);
	return entries.some((entry) => {
		if (!entry.startsWith("!")) return false;
		const raw = entry.slice(1);
		const body = posix(raw.trim().replace(/^\.[\\/]/, ""));
		// minimatch folds repeated separators and accepts escapes on POSIX; pi also rewrites /c/... on Windows.
		if (body.includes("//") || (process.platform === "win32" ? body.startsWith("/") : raw.includes("\\"))) return true;
		return /[*?[\]{}()!~]/.test(body) || globbed.includes(body);
	});
}

/**
 * Adds `-<rel>` to this package's entry. Returns the rels added; [] when nothing was (or could safely be) written.
 * Holds pi's settings lock (proper-lockfile's `<settings.json>.lock` directory, settings-manager.js acquireLockSyncWithRetry)
 * from the read to the rename, so a pi save in between is never overwritten. A lock someone else holds is left alone and
 * nothing is written; the next start tries again. Whether a user copy is still enabled is judged again on the settings
 * read under the lock, so a candidate another pi just switched off (top-level `skills`) is not excluded.
 */
function excludeInSettings(agentDir: string, homedir: string, root: string, candidates: Candidate[], beforeLock?: () => void): string[] {
	const settingsFile = path.join(agentDir, "settings.json");
	if (candidates.length === 0 || !fs.existsSync(settingsFile)) return [];
	beforeLock?.();
	const lock = `${settingsFile}.lock`;
	try {
		fs.mkdirSync(lock);
	} catch {
		return [];
	}
	try {
		return rewriteSettings(agentDir, homedir, root, candidates);
	} finally {
		try {
			fs.rmdirSync(lock);
		} catch {
			/* nothing else can be done about a lock we cannot remove */
		}
	}
}

function rewriteSettings(agentDir: string, homedir: string, root: string, candidates: Candidate[]): string[] {
	let real: string;
	let original: Buffer;
	let mode: number;
	let settings: unknown;
	try {
		real = fs.realpathSync(path.join(agentDir, "settings.json"));
		const stat = fs.statSync(real);
		mode = stat.mode;
		if (!stat.isFile() || (mode & 0o222) === 0) return [];
		fs.accessSync(real, fs.constants.W_OK);
		original = fs.readFileSync(real);
		if (!isUtf8(original)) return [];
		// Keep numeric literals verbatim: a round trip through Number can silently change IDs in unrelated settings.
		settings = JSON.parse(original.toString("utf8"), (_key, value: unknown, context?: { source?: string }) => {
			if (typeof value !== "number") return value;
			if (!context?.source || !("rawJSON" in JSON) || typeof JSON.rawJSON !== "function") throw new Error("Cannot preserve JSON numbers");
			return JSON.rawJSON(context.source);
		});
	} catch {
		return [];
	}
	if (!isRecord(settings) || !Array.isArray(settings.packages)) return [];
	const overrides = topLevelSkills(settings);
	const rels = candidates.filter((c) => c.copies.some(({ file, base }) => !mayBeDisabled(overrides, file, base))).map((c) => c.rel);
	if (rels.length === 0) return [];
	const index = packageIndex(settings.packages, agentDir, homedir, root);
	if (index < 0) return [];
	const entry: unknown = settings.packages[index];
	const current = isRecord(entry) ? entry.skills : undefined;
	// `skills: []` disables every skill of the package; one `-` filter in its place would enable all the others.
	if (current !== undefined && (!Array.isArray(current) || current.length === 0)) return [];
	const have: unknown[] = current ?? [];
	const added = rels.filter((rel) => !have.includes(`-${rel}`));
	if (added.length === 0) return [];
	const next = { ...(isRecord(entry) ? entry : { source: entry }), skills: [...have, ...added.map((rel) => `-${rel}`)] };
	const packages = settings.packages.map((e: unknown, i: number) => (i === index ? next : e));
	const tmp = `${real}.${process.pid}.tmp`;
	let ownTemp = false;
	try {
		const fd = fs.openSync(tmp, "wx", 0o600);
		ownTemp = true;
		try {
			fs.writeFileSync(fd, `${JSON.stringify({ ...settings, packages }, null, 2)}\n`, "utf8");
			// Creation mode alone is masked by umask. Windows only supports the read-only bit.
			if (process.platform !== "win32") fs.fchmodSync(fd, mode & 0o777);
		} finally {
			fs.closeSync(fd);
		}
		if (fs.statSync(real).mode !== mode || !original.equals(fs.readFileSync(real))) return [];
		fs.renameSync(tmp, real);
		ownTemp = false;
		return added;
	} catch {
		return [];
	} finally {
		if (ownTemp) {
			try {
				fs.rmSync(tmp, { force: true });
			} catch {
				/* a temp file we could not remove is harmless */
			}
		}
	}
}

export function skillDedupeExtension(opts: SkillDedupeOptions = {}) {
	return (pi: ExtensionAPI) => {
		// Children register nothing: child-entry.ts must match the full package's handlers there (child-extensions test).
		const env = opts.env ?? process.env;
		if (isChild(env)) return;
		pi.on("session_start", (_event, ctx) => {
			try {
				if (isOff(OFF_FLAG, env)) return;
				const homedir = opts.homedir ?? os.homedir();
				const agentDir = opts.agentDir ?? getAgentDir();
				const root = opts.packageRoot ?? PACKAGE_DIR;
				const read = readSettings(agentDir);
				const settings = read?.value;
				const entry: unknown = isRecord(settings) && Array.isArray(settings.packages)
					? settings.packages[packageIndex(settings.packages, agentDir, homedir, root)]
					: undefined;
				const filters = isRecord(entry) ? entry.skills : undefined;
				const hasFilters = Array.isArray(filters) && filters.every((filter) => typeof filter === "string");
				if (hasFilters && filters.length === 0) return;
				// pi matches top-level `skills` overrides against these base folders.
				const userBases = [path.join(homedir, ".agents"), agentDir];
				// An unreadable or broken settings.json cannot be judged: every user copy may be disabled (HEAD behaviour).
				const overrides = read === undefined ? undefined : topLevelSkills(settings);
				const identical: { skill: PackageSkill; copies: Candidate["copies"] }[] = [];
				const differing: string[] = [];
				for (const skill of packageSkills(root)) {
					if (hasFilters && filters.includes(`-${skill.rel}`)) continue;
					const copies: Candidate["copies"] = [];
					const others: string[] = [];
					for (const base of userBases) {
						const file = path.join(base, "skills", skill.name, "SKILL.md");
						const text = readRaw(file);
						if (text === undefined || skillName(text) !== skill.name) continue;
						// A disabled user copy loads nowhere: it is no duplicate (excluding the package copy too would drop the skill).
						if (mayBeDisabled(overrides, file, base)) continue;
						if (text.replace(/\r\n/g, "\n") === skill.text.replace(/\r\n/g, "\n")) copies.push({ file, base });
						else others.push(file);
					}
					if (others.length > 0) differing.push(`${skill.name}: ${skill.file} ↔ ${others.join(", ")}`);
					else if (copies.length > 0) identical.push({ skill, copies });
				}
				const added = new Set(excludeInSettings(agentDir, homedir, root, identical.map(({ skill, copies }) => ({ rel: skill.rel, copies })), opts.beforeSettingsLock));
				const names = identical.filter(({ skill }) => added.has(skill.rel)).map(({ skill }) => skill.name);
				if (names.length > 0) ctx.ui.notify(`xiegent: 사용자 폴더에 같은 스킬이 있어 패키지 쪽 ${names.length}개를 settings.json에서 제외했습니다(${names.join(", ")}) — 다음 시작부터 적용됩니다. 끄기: ${OFF_FLAG}=off`, "info");
				const warning = differing.length > 0 ? `xiegent: 이름이 같지만 내용이 다른 스킬이 있어 자동 제외하지 않았습니다 — 하나를 지우거나 합치세요\n${differing.join("\n")}` : "";
				if (warning && !announced.has(warning)) {
					announced.add(warning);
					ctx.ui.notify(warning, "warning");
				}
			} catch {
				/* a notice or a settings tidy-up never breaks a session */
			}
		});
	};
}

export default skillDedupeExtension();
