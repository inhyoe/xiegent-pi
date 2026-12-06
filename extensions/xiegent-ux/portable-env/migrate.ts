/**
 * One-time migration of this PC's personal pi settings into the private repo's overlay/
 * (docs/specs/2026-11-23-portable-env-design.md R9 steps 3, 5 (.gitignore), 6, 8; R4, R8).
 *
 * planMigration only reads an allowlist of inputs and returns the exact texts it would write.
 * applyMigration backs up every read input and any existing overlay/ outside the private repo,
 * stages and re-checks all outputs, and only then moves them into place. It never runs git.
 * No pi imports: tests import this module directly.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { packageId } from "../../shared/portable-env.ts";
import { checkMcpEnvLiterals, checkSymlinkEscape, formatBlockReason, scanSecrets, validateSafeText } from "../../shared/secret-scan.ts";
import { isSecretPath } from "../../xiegent-memory/secret-paths.ts";

/** Spec R8 / §5.2: a single file over 10 MB is refused for commit. */
const PER_FILE_BYTES = 10 * 1024 * 1024;
const PER_SKILL_BYTES = 5 * 1024 * 1024;

/** R8.2 path patterns for the private repo root .gitignore. */
export const GITIGNORE_PATTERNS: string[] = [
	"*auth*.json",
	".xiegent-env-state.json",
	"mcp.local.json",
	".env",
	".env.*",
	"*.pem",
	"*.key",
	"*.p12",
	"*.pfx",
	"id_rsa*",
	"id_ed25519*",
	"*.kdbx",
	...["oauth", "token", "credential", "secret"].flatMap((n) =>
		["json", "yaml", "yml", "toml", "ini", "env", "txt"].map((ext) => `*${n}*.${ext}`),
	),
];

/** Personal packages kept in the overlay even when the (not yet narrowed) public list has them. */
function isForcedPersonal(id: string): boolean {
	return id === "npm:@llblab/pi-telegram" || id === "git:github.com/inhyoe/pi-stereo-view" || /^npm:(?:@[^/]+\/)?opensec-/.test(id);
}

export interface MigrationFile {
	/** Path relative to the private repo root, `/` separated. */
	relPath: string;
	text: string;
	sourcePath?: string;
}

export interface MigrationPlan {
	agentDir: string;
	homedir: string;
	repoDir: string;
	privateDir: string;
	platform: NodeJS.Platform;
	files: MigrationFile[];
	skipped: { path: string; reason: string }[];
	warnings: string[];
	blocking: string[];
	inputs: string[];
}

export interface MigrationResult {
	written: string[];
	unchanged: string[];
	backupDir: string;
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function slash(s: string): string {
	return s.replace(/\\/g, "/");
}

/** Regex matching `abs` written with either separator (incl. JSON/TS-escaped `\\`), at a path boundary. */
function absPattern(abs: string, platform: NodeJS.Platform): RegExp {
	const fwdForm = slash(abs).replace(/\/+$/, "");
	const backForm = fwdForm.replace(/\//g, "\\");
	const escapedForm = fwdForm.replace(/\//g, "\\\\");
	const flags = platform === "win32" ? "gi" : "g";
	return new RegExp(`(?:${escapeRe(escapedForm)}|${escapeRe(fwdForm)}|${escapeRe(backForm)})(?=$|[^A-Za-z0-9._-])`, flags);
}

interface Rewrite {
	pattern: RegExp;
	token: string;
}

/**
 * On win32 a home such as `C:\Users\u` is also written without its drive by POSIX-style tools:
 * `/mnt/c/Users/u` (WSL), `/c/Users/u` (MSYS) and `/Users/u` (Git Bash). Home only: the repo and
 * private dirs are never rewritten this way. None for other platforms, a drive root, or a non-drive
 * (UNC) home.
 */
function driveLessHomeForms(homedir: string, platform: NodeJS.Platform): string[] {
	if (platform !== "win32" || typeof homedir !== "string") return [];
	const m = /^([A-Za-z]):([\\/].*)$/.exec(homedir);
	if (!m) return [];
	const rest = slash(m[2]).replace(/\/+$/, "");
	if (rest === "") return [];
	const drive = m[1].toLowerCase();
	return [`/mnt/${drive}${rest}`, `/${drive}${rest}`, rest];
}

/**
 * A drive-less home form only where a path starts: never after a letter, digit, `.`, `_`, `:`, `/`, `\` or `~`.
 * A leading `+`, `-` or `!` (settings skill entries) still counts as a path start.
 */
function driveLessPattern(form: string): RegExp {
	return new RegExp(`(?<![A-Za-z0-9._:/\\\\~])${escapeRe(form)}(?=$|[^A-Za-z0-9._-])`, "gi");
}

function buildRewrites(opts: { homedir: string; repoDir: string; privateDir: string; platform: NodeJS.Platform }): Rewrite[] {
	const absolute: Array<[string, string]> = [
		[opts.privateDir, "${XIEGENT_PRIVATE}"],
		[opts.repoDir, "${XIEGENT_REPO}"],
		[opts.homedir, "~"],
	];
	const sized: Array<{ len: number; rewrite: Rewrite }> = absolute
		.filter(([abs]) => typeof abs === "string" && abs !== "")
		.map(([abs, token]) => ({ len: abs.length, rewrite: { pattern: absPattern(abs, opts.platform), token } }));
	for (const form of driveLessHomeForms(opts.homedir, opts.platform)) {
		sized.push({ len: form.length, rewrite: { pattern: driveLessPattern(form), token: "~" } });
	}
	// Longest first, so `/mnt/c/Users/u` is rewritten before `/c/Users/u` and `/Users/u` could see it.
	return sized.sort((a, b) => b.len - a.len).map((s) => s.rewrite);
}

function rewriteText(text: string, rewrites: Rewrite[]): string {
	let out = text;
	for (const r of rewrites) out = out.replace(r.pattern, r.token);
	return out;
}

/** Path-bearing JSON string: token rewrite, then `/` separators when a rewrite hit. */
function rewritePathString(text: string, rewrites: Rewrite[]): string {
	const out = rewriteText(text, rewrites);
	return out === text ? out : out.replace(/\\/g, "/");
}

function hasRemainingHomePath(text: string, homedir: string, platform: NodeJS.Platform): boolean {
	if (typeof homedir === "string" && homedir !== "" && absPattern(homedir, platform).test(text)) return true;
	if (/[A-Za-z]:(?:\\\\|[\\/])Users(?:\\\\|[\\/])/i.test(text)) return true;
	// win32 paths are case-insensitive, so `/c/users/x` and `/MNT/d/Users/x` are home paths there too; POSIX
	// keeps the exact case so a route such as `/users/123` in a URL path is not mistaken for a home.
	const flags = platform === "win32" ? "im" : "m";
	return new RegExp(String.raw`(^|[\s"'(=+\-!])\/(?:mnt\/[A-Za-z]\/|[A-Za-z]\/)?(?:Users|home)\/[^/\s"']+`, flags).test(text);
}

function isLocalSpec(spec: string): boolean {
	const s = spec.startsWith("-") ? spec.slice(1) : spec;
	return !s.startsWith("npm:") && !s.startsWith("git:");
}

function deepRewrite(value: unknown, rewrites: Rewrite[]): unknown {
	if (typeof value === "string") return rewritePathString(value, rewrites);
	if (Array.isArray(value)) return value.map((v) => deepRewrite(v, rewrites));
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = deepRewrite(v, rewrites);
		return out;
	}
	return value;
}

function jsonText(value: unknown): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

export function planMigration(opts: {
	agentDir: string;
	homedir: string;
	repoDir: string;
	privateDir: string;
	platform?: NodeJS.Platform;
}): MigrationPlan {
	const platform = opts.platform ?? process.platform;
	const rewrites = buildRewrites({ homedir: opts.homedir, repoDir: opts.repoDir, privateDir: opts.privateDir, platform });
	const files: MigrationFile[] = [];
	const skipped: MigrationPlan["skipped"] = [];
	const warnings: string[] = [];
	const blocking: string[] = [];
	const inputs: string[] = [];
	const block = (rel: string, rule: string) => blocking.push(formatBlockReason(rel, rule));

	// Reads one allowlisted input. Secret-path hits are never opened.
	const readInput = (abs: string, displayRel: string): string | undefined => {
		const rule = isSecretPath(displayRel) ?? isSecretPath(path.basename(abs));
		if (rule) {
			block(displayRel, rule);
			return undefined;
		}
		try {
			if (fs.statSync(abs).size > PER_FILE_BYTES) {
				block(displayRel, "too-large");
				return undefined;
			}
			const text = fs.readFileSync(abs, "utf8");
			inputs.push(abs);
			return text;
		} catch {
			block(displayRel, "read-error");
			return undefined;
		}
	};
	const exists = (abs: string) => {
		try {
			fs.lstatSync(abs);
			return true;
		} catch {
			return false;
		}
	};

	// --- public package list ---
	const publicIds = new Set<string>();
	const publicPath = path.join(opts.repoDir, "config", "packages.json");
	if (exists(publicPath)) {
		const text = readInput(publicPath, "config/packages.json");
		if (text !== undefined) {
			try {
				const parsed = JSON.parse(text) as { packages?: unknown };
				for (const entry of Array.isArray(parsed.packages) ? parsed.packages : []) {
					const spec = typeof entry === "string" ? entry : (entry as { source?: unknown })?.source;
					if (typeof spec === "string") publicIds.add(packageId(spec));
				}
			} catch {
				block("config/packages.json", "invalid-json");
			}
		}
	} else {
		warnings.push("config/packages.json not found; treating the public package list as empty");
	}

	// --- settings.json -> overlay/settings.overlay.json (+ skill rels) ---
	const skillRels: string[] = [];
	const settingsPath = path.join(opts.agentDir, "settings.json");
	if (!exists(settingsPath)) {
		block("overlay/settings.overlay.json", "missing-settings");
	} else {
		const text = readInput(settingsPath, "settings.json");
		if (text !== undefined) {
			let settings: Record<string, unknown> | undefined;
			try {
				const parsed: unknown = JSON.parse(text);
				if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed as Record<string, unknown>;
				else block("overlay/settings.overlay.json", "invalid-json");
			} catch {
				block("overlay/settings.overlay.json", "invalid-json");
			}
			if (settings) {
				const overlay: Record<string, unknown> = {};
				for (const key of ["defaultProvider", "defaultModel", "defaultThinkingLevel", "enabledModels", "compaction"]) {
					if (settings[key] !== undefined) overlay[key] = settings[key];
				}
				if (Array.isArray(settings.packages)) {
					const kept: unknown[] = [];
					for (const entry of settings.packages) {
						const spec = typeof entry === "string" ? entry : (entry as { source?: unknown })?.source;
						if (typeof spec !== "string") continue;
						if (isLocalSpec(spec)) {
							skipped.push({ path: `settings.packages:${spec}`, reason: "local path" });
							continue;
						}
						const id = packageId(spec);
						if (publicIds.has(id) && !isForcedPersonal(id)) continue;
						kept.push(entry);
					}
					overlay.packages = kept;
				}
				if (settings.piBolt !== undefined) overlay.piBolt = settings.piBolt;
				if (Array.isArray(settings.skills)) {
					overlay.skills = settings.skills.map((entry) => {
						if (typeof entry === "string") return rewritePathString(entry, rewrites);
						if (entry !== null && typeof entry === "object" && typeof (entry as { pattern?: unknown }).pattern === "string") {
							return { ...(entry as Record<string, unknown>), pattern: rewritePathString((entry as { pattern: string }).pattern, rewrites) };
						}
						return entry;
					});
					for (const entry of settings.skills) {
						const raw = typeof entry === "string" ? entry : (entry as { pattern?: unknown })?.pattern;
						if (typeof raw !== "string") continue;
						const rel = skillRelOf(raw, opts.homedir, platform);
						if (rel !== undefined && !skillRels.includes(rel)) skillRels.push(rel);
					}
				}
				files.push({ relPath: "overlay/settings.overlay.json", text: jsonText(overlay), sourcePath: settingsPath });
			}
		}
	}

	// --- config files behind $AGENT (may be symlinks into repoDir/config) ---
	for (const name of ["APPEND_SYSTEM.md", "xiegent-task.json"]) {
		const abs = path.join(opts.agentDir, name);
		if (!exists(abs)) {
			skipped.push({ path: abs, reason: "not present" });
			continue;
		}
		const text = readInput(abs, name);
		if (text !== undefined) files.push({ relPath: `overlay/config/${name}`, text: rewriteText(text, rewrites), sourcePath: abs });
	}

	// --- mcp.json -> overlay/mcp.json ---
	const mcpPath = path.join(opts.agentDir, "mcp.json");
	if (exists(mcpPath)) {
		const text = readInput(mcpPath, "mcp.json");
		if (text !== undefined) {
			try {
				const outText = jsonText(deepRewrite(JSON.parse(text), rewrites));
				const check = checkMcpEnvLiterals(outText);
				for (const v of check.violations) block("overlay/mcp.json", `mcp-env-literal:${v.server}:${v.key}`);
				files.push({ relPath: "overlay/mcp.json", text: outText, sourcePath: mcpPath });
			} catch {
				block("overlay/mcp.json", "invalid-json");
			}
		}
	} else {
		skipped.push({ path: mcpPath, reason: "not present" });
	}

	// --- personal extensions ---
	const extDir = path.join(opts.agentDir, "extensions");
	if (exists(extDir)) {
		const manifest: Record<string, Record<string, never>> = {};
		for (const name of fs.readdirSync(extDir).sort()) {
			const abs = path.join(extDir, name);
			if (name.endsWith(".disabled")) {
				skipped.push({ path: abs, reason: "disabled extension" });
				continue;
			}
			if (!name.endsWith(".ts")) continue;
			const st = fs.lstatSync(abs);
			if (st.isSymbolicLink() || !st.isFile()) {
				skipped.push({ path: abs, reason: "not a regular file" });
				continue;
			}
			const text = readInput(abs, `extensions/${name}`);
			if (text === undefined) continue;
			manifest[name] = {};
			files.push({ relPath: `overlay/extensions/${name}`, text: rewriteText(text, rewrites), sourcePath: abs });
		}
		if (Object.keys(manifest).length > 0) files.push({ relPath: "overlay/extensions/manifest.json", text: jsonText(manifest) });
	}

	// --- skills ---
	const copiedSkills: string[] = [];
	for (const rel of skillRels) {
		const skillDir = path.join(opts.homedir, ".agents", "skills", ...rel.split("/"));
		const display = `overlay/skills/${rel}`;
		if (!exists(skillDir)) {
			skipped.push({ path: skillDir, reason: "skill directory not present" });
			continue;
		}
		const entries: Array<{ abs: string; rel: string; size: number }> = [];
		const relPaths: string[] = [];
		let failed = false;
		const walk = (dir: string, prefix: string) => {
			for (const name of fs.readdirSync(dir).sort()) {
				const abs = path.join(dir, name);
				const r = prefix === "" ? name : `${prefix}/${name}`;
				const st = fs.lstatSync(abs);
				relPaths.push(r);
				if (st.isSymbolicLink()) {
					skipped.push({ path: abs, reason: "symlink in skill directory" });
				} else if (st.isDirectory()) walk(abs, r);
				else if (st.isFile()) entries.push({ abs, rel: r, size: st.size });
			}
		};
		walk(skillDir, "");
		for (const esc of checkSymlinkEscape(skillDir, relPaths)) {
			block(`${display}/${esc}`, "symlink-escape");
			failed = true;
		}
		const total = entries.reduce((sum, e) => sum + e.size, 0);
		if (total > PER_SKILL_BYTES) {
			block(display, "skill-too-large");
			failed = true;
		}
		const skillFiles: MigrationFile[] = [];
		for (const e of entries) {
			if (e.size > PER_FILE_BYTES) {
				block(`${display}/${e.rel}`, "too-large");
				failed = true;
				continue;
			}
			const text = readInput(e.abs, `${display}/${e.rel}`);
			if (text === undefined) {
				failed = true;
				continue;
			}
			skillFiles.push({ relPath: `${display}/${e.rel}`, text: rewriteText(text, rewrites), sourcePath: e.abs });
		}
		if (!failed && skillFiles.length > 0) {
			files.push(...skillFiles);
			copiedSkills.push(rel);
		}
	}
	if (copiedSkills.length > 0) {
		files.push({
			relPath: "overlay/skills/manifest.json",
			text: jsonText({ schemaVersion: 1, skills: copiedSkills.map((name) => ({ name, source: "local" })) }),
		});
	}

	// --- ~/CLAUDE.md (regular file only) ---
	const claudePath = path.join(opts.homedir, "CLAUDE.md");
	try {
		const st = fs.lstatSync(claudePath);
		if (st.isFile() && !st.isSymbolicLink()) {
			const text = readInput(claudePath, "CLAUDE.md");
			if (text !== undefined) files.push({ relPath: "overlay/CLAUDE.md", text: rewriteText(text, rewrites), sourcePath: claudePath });
		} else {
			skipped.push({ path: claudePath, reason: "not a regular file" });
		}
	} catch {
		skipped.push({ path: claudePath, reason: "not present" });
	}

	// --- private root .gitignore (merged, no duplicate lines) ---
	const ignorePath = path.join(opts.privateDir, ".gitignore");
	const ignoreLines: string[] = [];
	if (exists(ignorePath)) {
		const text = readInput(ignorePath, ".gitignore");
		if (text !== undefined) ignoreLines.push(...text.split(/\r?\n/).filter((l) => l !== ""));
	}
	for (const pat of GITIGNORE_PATTERNS) if (!ignoreLines.includes(pat)) ignoreLines.push(pat);
	files.push({ relPath: ".gitignore", text: `${ignoreLines.join("\n")}\n`, sourcePath: ignorePath });

	// --- final gate over every output (R4, R8) ---
	for (const file of files) {
		if (!validateSafeText(file.relPath)) block(file.relPath, "unsafe-path");
		const rule = isSecretPath(file.relPath);
		if (rule) block(file.relPath, rule);
		if (Buffer.byteLength(file.text, "utf8") > PER_FILE_BYTES) block(file.relPath, "too-large");
		for (const r of scanSecrets(file.text).rules) block(file.relPath, r);
		if (hasRemainingHomePath(file.text, opts.homedir, platform)) block(file.relPath, "absolute-home-path");
	}

	return {
		agentDir: opts.agentDir,
		homedir: opts.homedir,
		repoDir: opts.repoDir,
		privateDir: opts.privateDir,
		platform,
		files,
		skipped,
		warnings,
		blocking: [...new Set(blocking)],
		inputs,
	};
}

/** `<homedir>/.agents/skills/<rel>/SKILL.md` (either separator, win32 case-insensitive) -> `<rel>`. */
function skillRelOf(raw: string, homedir: string, platform: NodeJS.Platform): string | undefined {
	if (!raw.startsWith("+")) return undefined;
	const norm = slash(raw.slice(1));
	const prefix = `${slash(homedir).replace(/\/+$/, "")}/.agents/skills/`;
	const tildePrefix = "~/.agents/skills/";
	const cmp = (s: string) => (platform === "win32" ? s.toLowerCase() : s);
	let rest: string | undefined;
	if (cmp(norm).startsWith(cmp(prefix))) rest = norm.slice(prefix.length);
	else if (cmp(norm).startsWith(cmp(tildePrefix))) rest = norm.slice(tildePrefix.length);
	if (rest === undefined || !rest.toLowerCase().endsWith("/skill.md")) return undefined;
	const rel = rest.slice(0, -"/SKILL.md".length);
	if (rel === "" || rel.split("/").some((seg) => seg === "" || seg === "." || seg === "..") || !validateSafeText(rel)) return undefined;
	return rel;
}

export function applyMigration(plan: MigrationPlan, opts: { backupRoot: string; now?: Date | string }): MigrationResult {
	if (plan.blocking.length > 0) throw new Error(plan.blocking.join("\n"));
	const privateResolved = path.resolve(plan.privateDir);
	const backupResolved = path.resolve(opts.backupRoot);
	const relToPrivate = path.relative(privateResolved, backupResolved);
	if (relToPrivate === "" || (!relToPrivate.startsWith(`..${path.sep}`) && relToPrivate !== ".." && !path.isAbsolute(relToPrivate))) {
		throw new Error("backupRoot must be outside the private repo");
	}
	const date = opts.now instanceof Date ? opts.now : opts.now !== undefined ? new Date(opts.now) : new Date();
	const stamp = `portable-env-${date.toISOString().replace(/[:.]/g, "-")}`;
	let backupDir = path.join(opts.backupRoot, stamp);
	for (let n = 2; fs.existsSync(backupDir); n++) backupDir = path.join(opts.backupRoot, `${stamp}-${n}`);
	fs.mkdirSync(backupDir, { recursive: true });

	// 1. Back up every input the plan read and any existing overlay/.
	const inputsDir = path.join(backupDir, "inputs");
	fs.mkdirSync(inputsDir, { recursive: true });
	plan.inputs.forEach((abs, i) => {
		try {
			fs.copyFileSync(abs, path.join(inputsDir, `${String(i).padStart(3, "0")}-${path.basename(abs)}`));
		} catch {
			// input vanished after planning; the staged re-check below still gates the write
		}
	});
	const existingOverlay = path.join(plan.privateDir, "overlay");
	if (fs.existsSync(existingOverlay)) fs.cpSync(existingOverlay, path.join(backupDir, "existing-overlay"), { recursive: true });

	// 2. Stage all outputs and re-check them before anything moves into place.
	const staging = path.join(backupDir, "staging");
	const staged: Array<{ relPath: string; stagedPath: string; text: string }> = [];
	for (const file of plan.files) {
		const stagedPath = path.join(staging, ...file.relPath.split("/"));
		fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
		fs.writeFileSync(stagedPath, file.text, "utf8");
		staged.push({ relPath: file.relPath, stagedPath, text: file.text });
	}
	for (const s of staged) {
		const text = fs.readFileSync(s.stagedPath, "utf8");
		const rule = isSecretPath(s.relPath);
		const scan = scanSecrets(text);
		const mcpOk = s.relPath !== "overlay/mcp.json" || checkMcpEnvLiterals(text).ok;
		if (
			text !== s.text ||
			!validateSafeText(s.relPath) ||
			rule !== undefined ||
			scan.found ||
			!mcpOk ||
			hasRemainingHomePath(text, plan.homedir, plan.platform)
		) {
			throw new Error(formatBlockReason(s.relPath, rule ?? scan.rules[0] ?? "staging-recheck"));
		}
	}

	// 3. Move into place; unchanged files keep their mtime.
	const written: string[] = [];
	const unchanged: string[] = [];
	for (const file of plan.files) {
		const dest = path.join(plan.privateDir, ...file.relPath.split("/"));
		let same = false;
		try {
			same = fs.lstatSync(dest).isFile() && fs.readFileSync(dest, "utf8") === file.text;
		} catch {
			same = false;
		}
		if (same) {
			unchanged.push(file.relPath);
			continue;
		}
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		const tmp = `${dest}.tmp-${process.pid}`;
		fs.writeFileSync(tmp, file.text, "utf8");
		fs.renameSync(tmp, dest);
		written.push(file.relPath);
	}
	fs.rmSync(staging, { recursive: true, force: true });
	return { written, unchanged, backupDir };
}
