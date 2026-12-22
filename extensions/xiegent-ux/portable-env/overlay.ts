/**
 * Private overlay application, deterministic settings.json merge, mcp.json rendering,
 * OS-independent path token expansion, and platform condition (`when`) skipping.
 *
 * No pi imports: usable both from install scripts and future session_start hooks.
 */
import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import type { UiLanguage } from "../../shared/ui-language.ts";
import { startupMessages } from "./notices.ts";
import {
	evalWhen,
	existingOverlayDir,
	noteOnce,
	packageEntrySpec,
	packageId,
} from "../../shared/portable-env.ts";
import type { PackageEntry, PlatformCondition, PlatformContext, SkillEntry } from "../../shared/portable-env.ts";

const execFileAsync = promisify(execFile);

export interface PathTokens {
	homedir: string;
	repoDir: string;
	privateDir: string;
}

const MAX_PATH_LENGTH = 32_767;
const MAX_CONFIG_BYTES = 1_048_576;
const TOKEN_RE = /\$\{XIEGENT_REPO\}|\$\{XIEGENT_PRIVATE\}|(^|[+\-!=])~(?=[/\\]|$)/g;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const OVERLAY_CONFIG_FILES = new Set([
	"APPEND_SYSTEM.md",
	"xiegent-task.json",
	"xiegent-memory.json",
	"xiegent-clarify.json",
	"role-model-table.json",
]);
const MCP_HASH_FILE = ".xiegent-mcp-render.sha256";
const GIT_SKILLS_STATE_FILE = ".xiegent-git-skills.json";

function normBase(p: string): string {
	if (p.includes("\u0000")) {
		throw new Error("Path token base contains NUL byte");
	}
	const s = p.replace(/\\/g, "/");
	if (s === "/" || /^[A-Za-z]:\/$/.test(s)) return s;
	return s.replace(/\/+$/, "");
}

function joinBase(base: string, hasSep: boolean): string {
	if (!hasSep) return base;
	return base.endsWith("/") ? base : `${base}/`;
}

/** R4.1: expands `~/`, `${XIEGENT_REPO}`, `${XIEGENT_PRIVATE}` with `/` separators. */
export function expandPathTokens(s: string, t: PathTokens): string {
	if (s.includes("\u0000")) {
		throw new Error("Path contains NUL byte");
	}
	if (s.length > MAX_PATH_LENGTH) {
		throw new Error(`Path exceeds maximum length (${MAX_PATH_LENGTH})`);
	}

	const homeBase = normBase(t.homedir);
	const repoBase = normBase(t.repoDir);
	const privBase = normBase(t.privateDir);

	let matched = false;
	let out = "";
	let lastIndex = 0;

	TOKEN_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = TOKEN_RE.exec(s)) !== null) {
		matched = true;
		out += s.slice(lastIndex, m.index);
		const token = m[0];
		if (token === "${XIEGENT_REPO}") {
			const nextChar = s[m.index + token.length];
			const eatSep = repoBase.endsWith("/") && (nextChar === "/" || nextChar === "\\");
			out += repoBase;
			lastIndex = m.index + token.length + (eatSep ? 1 : 0);
		} else if (token === "${XIEGENT_PRIVATE}") {
			const nextChar = s[m.index + token.length];
			const eatSep = privBase.endsWith("/") && (nextChar === "/" || nextChar === "\\");
			out += privBase;
			lastIndex = m.index + token.length + (eatSep ? 1 : 0);
		} else {
			const prefix = m[1] ?? "";
			const afterIdx = m.index + token.length;
			const nextChar = s[afterIdx];
			const hasSep = nextChar === "/" || nextChar === "\\";
			out += prefix + joinBase(homeBase, hasSep);
			lastIndex = afterIdx + (hasSep ? 1 : 0);
		}
	}
	out += s.slice(lastIndex);

	const result = matched ? out.replace(/\\/g, "/") : out;
	if (result.length > MAX_PATH_LENGTH) {
		throw new Error(`Expanded path exceeds maximum length (${MAX_PATH_LENGTH})`);
	}
	return result;
}

export interface SkippedItem {
	id: string;
	reason: string;
}

const GLOBAL_SKILLS_EXCLUDE = "!**/.agents/skills/**";

function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

function describeWhenFailure(cond: unknown, ctx: PlatformContext): string {
	if (cond === null || typeof cond !== "object" || Array.isArray(cond)) {
		return "invalid when condition";
	}
	const c = cond as PlatformCondition;
	if (c.os !== undefined && (!Array.isArray(c.os) || !c.os.includes(ctx.os))) {
		return `unsupported os (${ctx.os})`;
	}
	if (c.runtime !== undefined && (!Array.isArray(c.runtime) || !c.runtime.includes(ctx.runtime))) {
		return `unsupported runtime (${ctx.runtime})`;
	}
	if (c.env !== undefined) {
		return "required env unset";
	}
	if (c.bin !== undefined) {
		return "required binary missing";
	}
	return `unsupported on ${ctx.os}`;
}

/**
 * `when: { os: [] }` runs nowhere: an extension the owner removed. Its manifest entry stays so that every PC unlinks its copy
 * (a deleted overlay file would leave a dangling link that pi reports at every start), but it is no news to anyone.
 */
function isRetired(cond: PlatformCondition | undefined): boolean {
	return isRecord(cond) && Array.isArray(cond.os) && cond.os.length === 0;
}

function cleanPackageEntry(entry: PackageEntry, tokens: PathTokens): PackageEntry {
	if (typeof entry === "string") {
		return expandPathTokens(entry, tokens);
	}
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(entry)) {
		if (k === "when") continue;
		if (k === "source" && typeof v === "string") {
			out[k] = expandPathTokens(v, tokens);
		} else {
			out[k] = structuredClone(v);
		}
	}
	if (Object.keys(out).length === 1 && typeof out.source === "string") {
		return out.source;
	}
	return out as unknown as PackageEntry;
}

function isValidPackageEntry(v: unknown): v is PackageEntry {
	if (typeof v === "string") return v.length > 0;
	return isRecord(v) && typeof v.source === "string" && v.source.length > 0;
}

function keepLocalPin(next: PackageEntry, localPin: string | undefined): PackageEntry {
	if (localPin === undefined) return next;
	return typeof next === "string" ? localPin : { ...next, source: localPin };
}

function mergePackageLists(
	lists: unknown[],
	preserveMinusDirective: boolean,
	ctx: PlatformContext,
	tokens: PathTokens,
	skipped: SkippedItem[],
): PackageEntry[] {
	const merged: PackageEntry[] = [];
	const ids: string[] = [];

	const localPins = new Map<string, string>();
	for (const [listIndex, list] of lists.entries()) {
		if (!Array.isArray(list)) continue;
		if (!preserveMinusDirective && listIndex === 1) {
			// Snapshot the effective local pins before overlay entries can replace them.
			for (const [i, id] of ids.entries()) {
				const spec = packageEntrySpec(merged[i]);
				if (spec !== id) localPins.set(id, spec);
			}
		}
		for (const raw of list) {
			if (!isValidPackageEntry(raw)) continue;
			const hasWhen = isRecord(raw) && "when" in raw && raw.when !== undefined;
			const rawSpec = packageEntrySpec(raw);
			if (hasWhen && !evalWhen((raw as { when?: PlatformCondition }).when, ctx)) {
				skipped.push({
					id: packageId(rawSpec),
					reason: describeWhenFailure((raw as { when?: PlatformCondition }).when, ctx),
				});
				continue;
			}
			const clean = cleanPackageEntry(raw, tokens);
			const spec = packageEntrySpec(clean);
			const id = packageId(spec);
			if (!preserveMinusDirective && spec.startsWith("-")) {
				localPins.delete(id);
				for (let i = ids.length - 1; i >= 0; i--) {
					if (ids[i] === id) {
						merged.splice(i, 1);
						ids.splice(i, 1);
					}
				}
				continue;
			}
			const idx = ids.indexOf(id);
			if (idx !== -1) {
				merged[idx] = keepLocalPin(clean, spec === id ? localPins.get(id) : undefined);
			} else {
				ids.push(id);
				merged.push(clean);
			}
		}
	}
	return merged;
}

/** R1 rules 1-6 + R4 `when` filtering and path expansion; strips `when` keys on output. */
export function mergeSettings(input: {
	local: Record<string, unknown>;
	overlay: Record<string, unknown> | undefined;
	ctx: PlatformContext;
	tokens: PathTokens;
}): { settings: Record<string, unknown>; skipped: SkippedItem[] } {
	const result = structuredClone(input.local);
	const skipped: SkippedItem[] = [];
	const overlay = input.overlay;
	if (!overlay) {
		return { settings: result, skipped };
	}

	// Rule 1: top-level scalars & compaction
	for (const key of ["defaultProvider", "defaultModel", "defaultThinkingLevel", "compaction"] as const) {
		if (overlay[key] !== undefined) {
			result[key] = structuredClone(overlay[key]);
		}
	}

	// Rule 2: enabledModels replaced when overlay defines an array
	if (Array.isArray(overlay.enabledModels)) {
		result.enabledModels = structuredClone(overlay.enabledModels);
	}

	// Rule 3: top-level packages (removes `-<spec>`, strips `when`)
	if (input.local.packages !== undefined || overlay.packages !== undefined) {
		result.packages = mergePackageLists(
			[input.local.packages, overlay.packages],
			false,
			input.ctx,
			input.tokens,
			skipped,
		);
	}

	// Rule 3 + Rule 4: piBolt.packages (keeps `-<spec>`) & piBolt.packagesOverlay
	const localPiBolt = isRecord(input.local.piBolt) ? input.local.piBolt : undefined;
	const overlayPiBolt = isRecord(overlay.piBolt) ? overlay.piBolt : undefined;
	if (localPiBolt !== undefined || overlayPiBolt !== undefined) {
		const mergedPiBoltPkgs = mergePackageLists(
			[localPiBolt?.packages, overlayPiBolt?.packages],
			true,
			input.ctx,
			input.tokens,
			skipped,
		);
		let packagesOverlay: boolean | undefined;
		if (typeof overlayPiBolt?.packagesOverlay === "boolean") {
			packagesOverlay = overlayPiBolt.packagesOverlay;
		} else if (typeof localPiBolt?.packagesOverlay === "boolean") {
			packagesOverlay = localPiBolt.packagesOverlay;
		} else if (mergedPiBoltPkgs.length > 0) {
			packagesOverlay = true;
		}

		const otherPiBoltKeys: Record<string, unknown> = {};
		if (localPiBolt) {
			for (const [k, v] of Object.entries(localPiBolt)) {
				if (k !== "packages" && k !== "packagesOverlay") {
					otherPiBoltKeys[k] = structuredClone(v);
				}
			}
		}

		if (packagesOverlay === undefined && mergedPiBoltPkgs.length === 0 && Object.keys(otherPiBoltKeys).length === 0) {
			delete result.piBolt;
		} else {
			const nextPiBolt: Record<string, unknown> = { ...otherPiBoltKeys };
			if (mergedPiBoltPkgs.length > 0 || packagesOverlay !== undefined) {
				nextPiBolt.packages = mergedPiBoltPkgs;
			}
			if (packagesOverlay !== undefined) {
				nextPiBolt.packagesOverlay = packagesOverlay;
			}
			result.piBolt = nextPiBolt;
		}
	}

	// Rule 5: skills filtered by `when`, global exclude first, tokens expanded, deduplicated
	if (input.local.skills !== undefined || overlay.skills !== undefined) {
		const rawSkills: unknown[] = [
			...(Array.isArray(input.local.skills) ? input.local.skills : []),
			...(Array.isArray(overlay.skills) ? overlay.skills : []),
		];
		const expanded: string[] = [];
		let hasGlobalExclude = false;
		const seen = new Set<string>();

		for (const item of rawSkills) {
			let pattern: string | undefined;
			if (typeof item === "string") {
				pattern = item;
			} else if (isRecord(item) && typeof item.pattern === "string") {
				if ("when" in item && item.when !== undefined && !evalWhen(item.when as PlatformCondition, input.ctx)) {
					skipped.push({
						id: item.pattern,
						reason: describeWhenFailure(item.when, input.ctx),
					});
					continue;
				}
				pattern = item.pattern;
			}
			if (!pattern) continue;
			const resolved = expandPathTokens(pattern, input.tokens);
			if (resolved === GLOBAL_SKILLS_EXCLUDE) {
				hasGlobalExclude = true;
				continue;
			}
			if (!seen.has(resolved)) {
				seen.add(resolved);
				expanded.push(resolved);
			}
		}
		result.skills = hasGlobalExclude ? [GLOBAL_SKILLS_EXCLUDE, ...expanded] : expanded;
	}

	return { settings: result, skipped };
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
	if (Buffer.byteLength(text, "utf8") > MAX_CONFIG_BYTES) {
		throw new Error(`${label} exceeds 1 MB limit (${MAX_CONFIG_BYTES} bytes)`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		throw new Error(`${label} is invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!isRecord(parsed)) {
		throw new Error(`${label} must be a JSON object`);
	}
	return parsed;
}

function deepMergeObjects(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(base)) {
		if (UNSAFE_KEYS.has(k)) continue;
		out[k] = structuredClone(v);
	}
	for (const [k, v] of Object.entries(over)) {
		if (UNSAFE_KEYS.has(k)) continue;
		const existing = out[k];
		if (isRecord(existing) && isRecord(v)) {
			out[k] = deepMergeObjects(existing, v);
		} else {
			out[k] = structuredClone(v);
		}
	}
	return out;
}

function expandTokensInValue(value: unknown, tokens: PathTokens): unknown {
	if (typeof value === "string") {
		return expandPathTokens(value, tokens);
	}
	if (Array.isArray(value)) {
		return value.map((item) => expandTokensInValue(item, tokens));
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (UNSAFE_KEYS.has(k)) continue;
			out[k] = expandTokensInValue(v, tokens);
		}
		return out;
	}
	return value;
}

/** R1 + R4.1: renders mcp.json by server-key deep merging mcp.local.json and expanding path tokens. */
export function renderMcp(overlayText: string, localText: string | undefined, tokens: PathTokens): string {
	const overlayObj = parseJsonObject(overlayText, "overlay/mcp.json");
	const merged =
		localText !== undefined
			? deepMergeObjects(overlayObj, parseJsonObject(localText, "mcp.local.json"))
			: deepMergeObjects(overlayObj, {});
	const expanded = expandTokensInValue(merged, tokens);
	return `${JSON.stringify(expanded, null, 2)}\n`;
}

export interface ApplyOverlayOptions {
	language?: UiLanguage;
	repoDir: string;
	privateDir: string;
	agentDir: string;
	homedir: string;
	ctx: PlatformContext;
	force?: boolean;
	sessionKey?: string;
	preflight?: (absPaths: string[]) => string[];
	gitClone?: (url: string, ref: string, dest: string) => Promise<boolean>;
}

export interface ApplyOverlayResult {
	linked: string[];
	written: string[];
	skipped: SkippedItem[];
	warnings: string[];
	notice?: string;
	/** Present and true only when the apply changed settings, links or fetched skills (absent = unchanged). */
	changed?: boolean;
}

interface SkillManifestEntry {
	name: string;
	source: "local" | "git";
	url?: string;
	ref?: string;
	subdir?: string;
	when?: PlatformCondition;
}

function safeRealpath(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

function isWithinDir(childReal: string, rootReal: string): boolean {
	const rel = path.relative(rootReal, childReal);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function assertInsidePrivate(targetPath: string, privateReal: string, label: string): void {
	let resolved: string;
	try {
		resolved = fs.realpathSync(targetPath);
	} catch {
		try {
			const st = fs.lstatSync(targetPath);
			resolved = st.isSymbolicLink()
				? path.resolve(path.dirname(targetPath), fs.readlinkSync(targetPath))
				: path.resolve(targetPath);
		} catch {
			resolved = path.resolve(targetPath);
		}
	}
	if (!isWithinDir(resolved, privateReal)) {
		throw new Error(`Refusing symlink escaping private directory (${label}): ${targetPath}`);
	}
}

function assertSafeEntryName(name: string, label: string): void {
	if (
		typeof name !== "string" ||
		name.length === 0 ||
		name === "." ||
		name === ".." ||
		name.includes("/") ||
		name.includes("\\") ||
		/[\x00-\x1f\x7f]/.test(name)
	) {
		throw new Error(`Invalid entry name in ${label}: ${String(name)}`);
	}
}

/**
 * Skill names may be nested one or two levels (`ui-design/frontend-design`), matching
 * `~/.agents/skills/<group>/<name>/SKILL.md`. Each `/`-separated segment passes assertSafeEntryName,
 * so `..`, empty segments, a leading or trailing `/`, backslashes and control characters stay refused.
 */
function assertSafeSkillName(name: string, label: string): void {
	if (typeof name !== "string" || name.length === 0 || name.includes("\\")) {
		throw new Error(`Invalid entry name in ${label}: ${String(name)}`);
	}
	const segments = name.split("/");
	if (segments.length > 3) throw new Error(`Invalid entry name in ${label}: ${name}`);
	for (const segment of segments) assertSafeEntryName(segment, label);
}

function checkCaseCollisions(names: string[], label: string): void {
	const seen = new Map<string, string>();
	for (const name of names) {
		const lower = name.toLowerCase();
		const prev = seen.get(lower);
		if (prev !== undefined) {
			throw new Error(`Case collision in ${label}: "${prev}" and "${name}"`);
		}
		seen.set(lower, name);
	}
}

function listDirChecked(dirPath: string, label: string): string[] {
	if (!fs.existsSync(dirPath)) return [];
	const st = fs.lstatSync(dirPath);
	if (!st.isDirectory()) return [];
	const entries = fs.readdirSync(dirPath);
	checkCaseCollisions(entries, label);
	return entries;
}

function readFileUnderLimit(filePath: string, label: string): string {
	const st = fs.statSync(filePath);
	if (st.size > MAX_CONFIG_BYTES) {
		throw new Error(`${label} exceeds 1 MB limit (${MAX_CONFIG_BYTES} bytes)`);
	}
	const text = fs.readFileSync(filePath, "utf8");
	if (Buffer.byteLength(text, "utf8") > MAX_CONFIG_BYTES) {
		throw new Error(`${label} exceeds 1 MB limit (${MAX_CONFIG_BYTES} bytes)`);
	}
	return text;
}

function sha256Hex(text: string): string {
	return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function writeFileAtomic(filePath: string, content: string, mode?: number): void {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = path.join(
		dir,
		`.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`,
	);
	fs.writeFileSync(tmp, content, mode !== undefined ? { encoding: "utf8", mode } : { encoding: "utf8" });
	if (mode !== undefined && process.platform !== "win32") {
		fs.chmodSync(tmp, mode);
	}
	try {
		fs.renameSync(tmp, filePath);
		if (mode !== undefined && process.platform !== "win32") {
			fs.chmodSync(filePath, mode);
		}
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// cleanup best effort
		}
		throw err;
	}
}

function backupExisting(dst: string): string {
	let bak = `${dst}.bak.${Math.floor(Date.now() / 1000)}`;
	if (fs.existsSync(bak)) {
		let n = 1;
		while (fs.existsSync(`${bak}.${n}`)) n += 1;
		bak = `${bak}.${n}`;
	}
	fs.renameSync(dst, bak);
	return bak;
}

function sameTextIgnoringCr(aPath: string, bPath: string): boolean {
	try {
		const a = fs.readFileSync(aPath, "utf8").replace(/\r/g, "");
		const b = fs.readFileSync(bPath, "utf8").replace(/\r/g, "");
		return a === b;
	} catch {
		return false;
	}
}

function ensureSymlink(
	src: string,
	dst: string,
	isDir: boolean,
	publicSrc: string | undefined,
	force: boolean,
	linked: string[],
	warnings: string[],
): void {
	const srcReal = safeRealpath(src);
	let exists = true;
	let st: fs.Stats | undefined;
	try {
		st = fs.lstatSync(dst);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			exists = false;
		} else {
			throw err;
		}
	}

	if (exists && st) {
		if (st.isSymbolicLink()) {
			const rawTarget = fs.readlinkSync(dst);
			const absTarget = path.resolve(path.dirname(dst), rawTarget);
			if (safeRealpath(absTarget) === srcReal) {
				return;
			}
			// Replace symlink without creating backup; POSIX dir symlinks use unlink, never rm -rf.
			fs.unlinkSync(dst);
		} else if (!isDir && st.isFile()) {
			const sameAsSrc = sameTextIgnoringCr(dst, srcReal);
			const sameAsPublic = publicSrc !== undefined && fs.existsSync(publicSrc) && sameTextIgnoringCr(dst, publicSrc);
			if (sameAsSrc || sameAsPublic) {
				fs.unlinkSync(dst);
			} else if (!force) {
				warnings.push(`kept changed regular file ${dst}; rerun with force to back up and link`);
				return;
			} else {
				backupExisting(dst);
			}
		} else {
			if (!force) {
				warnings.push(`kept existing path ${dst}; rerun with force to back up and link`);
				return;
			}
			backupExisting(dst);
		}
	}

	fs.mkdirSync(path.dirname(dst), { recursive: true });
	fs.symlinkSync(srcReal, dst, isDir ? "dir" : "file");
	linked.push(dst);
}

function isSafeGitArg(v: string): boolean {
	return v.length > 0 && !v.startsWith("-") && !/[\x00-\x1f\x7f]/.test(v);
}

function isSafeSubdir(subdir: string): boolean {
	if (subdir.length === 0 || path.isAbsolute(subdir) || /[\x00-\x1f\x7f]/.test(subdir)) return false;
	const parts = subdir.replace(/\\/g, "/").split("/");
	return parts.every((p) => p !== "" && p !== "." && p !== "..");
}

function lstatExists(p: string): boolean {
	try {
		fs.lstatSync(p);
		return true;
	} catch {
		return false;
	}
}

async function defaultGitClone(url: string, ref: string, dest: string, env: Record<string, string | undefined>): Promise<boolean> {
	if (!isSafeGitArg(url)) return false;
	if (ref !== "" && !isSafeGitArg(ref)) return false;
	const existed = lstatExists(dest);
	const spawnEnv =
		env.PATH !== undefined || env.Path !== undefined
			? { ...process.env, ...env }
			: process.env;
	try {
		await execFileAsync("git", ["clone", "--", url, dest], {
			timeout: 30_000,
			env: spawnEnv as NodeJS.ProcessEnv,
		});
		if (ref !== "") {
			await execFileAsync("git", ["-C", dest, "checkout", ref, "--"], {
				timeout: 15_000,
				env: spawnEnv as NodeJS.ProcessEnv,
			});
		}
		return true;
	} catch {
		if (!existed && lstatExists(dest)) {
			try {
				const st = fs.lstatSync(dest);
				if (st.isSymbolicLink()) fs.unlinkSync(dest);
				else fs.rmSync(dest, { recursive: true, force: true });
			} catch {
				// cleanup best effort
			}
		}
		return false;
	}
}

async function isGitRepoAtRef(repoDir: string, ref: string): Promise<boolean> {
	try {
		if (fs.lstatSync(repoDir).isSymbolicLink()) return false;
	} catch {
		return false;
	}
	if (!fs.existsSync(path.join(repoDir, ".git"))) return false;
	if (ref === "") return true;
	try {
		const { stdout } = await execFileAsync("git", ["-C", repoDir, "rev-parse", "HEAD"], { timeout: 5_000 });
		const head = stdout.trim();
		return head === ref || (ref.length >= 4 && head.startsWith(ref));
	} catch {
		return false;
	}
}

function readGitSkillsState(agentDir: string): Record<string, string> {
	const file = path.join(agentDir, GIT_SKILLS_STATE_FILE);
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (isRecord(parsed)) {
			const out: Record<string, string> = {};
			for (const [k, v] of Object.entries(parsed)) {
				if (typeof v === "string") out[k] = v;
			}
			return out;
		}
	} catch {
		// missing or unreadable
	}
	return {};
}

function formatSkipNotice(skipped: SkippedItem[], osName: PlatformContext["os"], language: UiLanguage): string | undefined {
	if (skipped.length === 0) return undefined;
	const names: string[] = [];
	const seen = new Set<string>();
	for (const s of skipped) {
		if (!seen.has(s.id)) {
			seen.add(s.id);
			names.push(s.id);
		}
	}
	const copy = startupMessages[language];
	const rest = names.length - 5;
	const shown = names.slice(0, 5).join(", ") + (rest > 0 ? copy.remaining({ count: rest }) : "");
	return copy.skipped({ count: names.length, os: osName, names: shown });
}

function collectFilesRecursive(dir: string, privateReal: string, out: string[]): void {
	for (const entry of fs.readdirSync(dir)) {
		const full = path.join(dir, entry);
		assertInsidePrivate(full, privateReal, entry);
		const st = fs.lstatSync(full);
		if (st.isDirectory()) {
			collectFilesRecursive(full, privateReal, out);
		} else {
			out.push(safeRealpath(full));
		}
	}
}

/** R1 + R4: applies the private overlay on top of the public install. */
export async function applyOverlay(opts: ApplyOverlayOptions): Promise<ApplyOverlayResult> {
	const overlayDir = existingOverlayDir(opts.privateDir);
	if (!overlayDir) {
		return { linked: [], written: [], skipped: [], warnings: [] };
	}

	const force = opts.force === true;
	const repoReal = safeRealpath(opts.repoDir);
	const privateReal = safeRealpath(opts.privateDir);
	const tokens: PathTokens = {
		homedir: opts.homedir,
		repoDir: repoReal,
		privateDir: privateReal,
	};

	const linked: string[] = [];
	const written: string[] = [];
	let removedStaleLink = false;
	const skipped: SkippedItem[] = [];
	const warnings: string[] = [];
	const preflightPaths = new Set<string>();

	const addPreflight = (p: string): void => {
		assertInsidePrivate(p, privateReal, path.basename(p));
		if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
			const files: string[] = [];
			collectFilesRecursive(p, privateReal, files);
			if (files.length === 0) preflightPaths.add(safeRealpath(p));
			else for (const f of files) preflightPaths.add(f);
			return;
		}
		preflightPaths.add(safeRealpath(p));
	};

	// 1. Validate & plan overlay/config/
	const overlayConfigDir = path.join(overlayDir, "config");
	const configFilesToLink: { name: string; src: string; dst: string; publicSrc: string }[] = [];
	for (const entry of listDirChecked(overlayConfigDir, "overlay/config")) {
		if (!OVERLAY_CONFIG_FILES.has(entry)) continue;
		const src = path.join(overlayConfigDir, entry);
		addPreflight(src);
		if (fs.statSync(src).isFile()) {
			configFilesToLink.push({
				name: entry,
				src,
				dst: path.join(opts.agentDir, entry),
				publicSrc: path.join(opts.repoDir, "config", entry),
			});
		}
	}

	// 2. Validate & plan overlay/settings.overlay.json -> $AGENT/settings.json
	const overlaySettingsPath = path.join(overlayDir, "settings.overlay.json");
	const agentSettingsPath = path.join(opts.agentDir, "settings.json");
	let nextSettingsText: string | undefined;
	let settingsChanged = false;
	if (fs.existsSync(overlaySettingsPath)) {
		addPreflight(overlaySettingsPath);
		const overlayRaw = readFileUnderLimit(overlaySettingsPath, "overlay/settings.overlay.json");
		const overlayObj = parseJsonObject(overlayRaw, "overlay/settings.overlay.json");

		let localObj: Record<string, unknown> = {};
		let localRaw: string | undefined;
		if (fs.existsSync(agentSettingsPath)) {
			localRaw = readFileUnderLimit(agentSettingsPath, "settings.json");
			localObj = parseJsonObject(localRaw, "settings.json");
		}
		const merged = mergeSettings({ local: localObj, overlay: overlayObj, ctx: opts.ctx, tokens });
		for (const item of merged.skipped) skipped.push(item);
		nextSettingsText = `${JSON.stringify(merged.settings, null, 2)}\n`;
		// pi saves settings.json without a final newline: line endings and trailing whitespace are not a
		// change, or every start after a pi save would rewrite the file and ask for a reload.
		const layout = (text: string): string => text.replace(/[ \t]*\r?\n/g, "\n").trimEnd();
		settingsChanged = localRaw === undefined || layout(localRaw) !== layout(nextSettingsText);
	}

	// 3. Validate & plan overlay/mcp.json + $AGENT/mcp.local.json -> $AGENT/mcp.json
	const overlayMcpPath = path.join(overlayDir, "mcp.json");
	const localMcpPath = path.join(opts.agentDir, "mcp.local.json");
	const agentMcpPath = path.join(opts.agentDir, "mcp.json");
	let renderedMcpText: string | undefined;
	if (fs.existsSync(overlayMcpPath)) {
		addPreflight(overlayMcpPath);
		const overlayMcpRaw = readFileUnderLimit(overlayMcpPath, "overlay/mcp.json");
		const localMcpRaw = fs.existsSync(localMcpPath)
			? readFileUnderLimit(localMcpPath, "mcp.local.json")
			: undefined;
		renderedMcpText = renderMcp(overlayMcpRaw, localMcpRaw, tokens);
	}

	// 4. Validate & plan overlay/extensions/
	const overlayExtDir = path.join(overlayDir, "extensions");
	const extFilesOnDisk = listDirChecked(overlayExtDir, "overlay/extensions");
	const extManifestPath = path.join(overlayExtDir, "manifest.json");
	const extPlans: { name: string; active: boolean; src?: string; when?: PlatformCondition }[] = [];
	if (fs.existsSync(extManifestPath)) {
		addPreflight(extManifestPath);
		const manifestObj = parseJsonObject(
			readFileUnderLimit(extManifestPath, "overlay/extensions/manifest.json"),
			"overlay/extensions/manifest.json",
		);
		const manifestKeys = Object.keys(manifestObj);
		checkCaseCollisions(manifestKeys, "overlay/extensions/manifest.json");
		const seenExt = new Set<string>();
		for (const key of manifestKeys) {
			assertSafeEntryName(key, "overlay/extensions/manifest.json");
			seenExt.add(key);
			const meta = manifestObj[key];
			const hasWhen = isRecord(meta) && "when" in meta && meta.when !== undefined;
			const whenCond = isRecord(meta) ? (meta.when as PlatformCondition | undefined) : undefined;
			if (!isRecord(meta) && meta !== undefined) {
				skipped.push({ id: key, reason: "invalid extension manifest entry" });
				extPlans.push({ name: key, active: false });
				continue;
			}
			if (hasWhen && !evalWhen(whenCond, opts.ctx)) {
				if (!isRetired(whenCond)) skipped.push({ id: key, reason: describeWhenFailure(whenCond, opts.ctx) });
				extPlans.push({ name: key, active: false });
				continue;
			}
			const src = path.join(overlayExtDir, key);
			if (fs.existsSync(src)) addPreflight(src);
			extPlans.push({ name: key, active: true, src });
		}
		for (const f of extFilesOnDisk) {
			if (f === "manifest.json" || f.startsWith(".") || seenExt.has(f)) continue;
			assertSafeEntryName(f, "overlay/extensions");
			const src = path.join(overlayExtDir, f);
			addPreflight(src);
			extPlans.push({ name: f, active: true, src });
		}
	} else {
		for (const f of extFilesOnDisk) {
			if (f.startsWith(".")) continue;
			assertSafeEntryName(f, "overlay/extensions");
			const src = path.join(overlayExtDir, f);
			addPreflight(src);
			extPlans.push({ name: f, active: true, src });
		}
	}

	// 5. Validate & plan overlay/skills/
	const overlaySkillsDir = path.join(overlayDir, "skills");
	listDirChecked(overlaySkillsDir, "overlay/skills");
	const skillsManifestPath = path.join(overlaySkillsDir, "manifest.json");
	const skillPlans: SkillManifestEntry[] = [];
	if (fs.existsSync(skillsManifestPath)) {
		addPreflight(skillsManifestPath);
		const manifestObj = parseJsonObject(
			readFileUnderLimit(skillsManifestPath, "overlay/skills/manifest.json"),
			"overlay/skills/manifest.json",
		);
		if (manifestObj.schemaVersion !== 1 || !Array.isArray(manifestObj.skills)) {
			throw new Error("overlay/skills/manifest.json must have schemaVersion: 1 and a skills array");
		}
		const skillNames: string[] = [];
		for (const rawSkill of manifestObj.skills) {
			if (!isRecord(rawSkill) || typeof rawSkill.name !== "string") {
				throw new Error("Invalid skill entry in overlay/skills/manifest.json");
			}
			assertSafeSkillName(rawSkill.name, "overlay/skills/manifest.json");
			skillNames.push(rawSkill.name);
		}
		checkCaseCollisions(skillNames, "overlay/skills/manifest.json");

		for (const rawSkill of manifestObj.skills as Record<string, unknown>[]) {
			const name = rawSkill.name as string;
			const sourceType = rawSkill.source;
			if (sourceType !== "local" && sourceType !== "git") {
				throw new Error(`Invalid skill source for ${name}: ${String(sourceType)}`);
			}
			const hasWhen = "when" in rawSkill && rawSkill.when !== undefined;
			if (hasWhen && !evalWhen(rawSkill.when as PlatformCondition, opts.ctx)) {
				skipped.push({ id: name, reason: describeWhenFailure(rawSkill.when, opts.ctx) });
				continue;
			}
			if (sourceType === "local") {
				const skillSrc = path.join(overlaySkillsDir, name);
				if (lstatExists(skillSrc)) {
					assertInsidePrivate(skillSrc, privateReal, name);
					if (fs.existsSync(skillSrc) && fs.statSync(skillSrc).isDirectory()) {
						const files: string[] = [];
						collectFilesRecursive(skillSrc, privateReal, files);
						for (const f of files) preflightPaths.add(f);
					}
				}
				skillPlans.push({ name, source: "local" });
			} else {
				const url = typeof rawSkill.url === "string" ? rawSkill.url : "";
				const ref = typeof rawSkill.ref === "string" ? rawSkill.ref : "";
				const subdir = typeof rawSkill.subdir === "string" ? rawSkill.subdir : undefined;
				skillPlans.push({ name, source: "git", url, ref, subdir });
			}
		}
	}

	// 6. Validate & plan overlay/CLAUDE.md
	const overlayClaudePath = path.join(overlayDir, "CLAUDE.md");
	const homeClaudePath = path.join(opts.homedir, "CLAUDE.md");
	const hasClaudeOverlay = fs.existsSync(overlayClaudePath) && fs.statSync(overlayClaudePath).isFile();
	if (hasClaudeOverlay) {
		addPreflight(overlayClaudePath);
	}

	// Run preflight before ANY filesystem writes/links/clones
	if (opts.preflight) {
		const reasons = opts.preflight([...preflightPaths]);
		if (reasons.length > 0) {
			throw new Error(`overlay preflight blocked: ${reasons.join("; ")}`);
		}
	}

	// Apply 1: config symlinks
	for (const cfg of configFilesToLink) {
		ensureSymlink(cfg.src, cfg.dst, false, cfg.publicSrc, force, linked, warnings);
	}

	// Apply 2: settings.json
	if (nextSettingsText !== undefined && settingsChanged) {
		writeFileAtomic(agentSettingsPath, nextSettingsText);
		written.push(agentSettingsPath);
	}

	// Apply 3: mcp.json (atomic 0600 regular file with rendered-hash protection)
	if (renderedMcpText !== undefined) {
		const mcpHashPath = path.join(opts.agentDir, MCP_HASH_FILE);
		const prevHash = fs.existsSync(mcpHashPath) ? fs.readFileSync(mcpHashPath, "utf8").trim() : undefined;
		const nextHash = sha256Hex(renderedMcpText);

		let writeMcp = true;
		let mcpExists = true;
		let mcpStat: fs.Stats | undefined;
		try {
			mcpStat = fs.lstatSync(agentMcpPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") mcpExists = false;
			else throw err;
		}

		if (mcpExists && mcpStat) {
			if (mcpStat.isSymbolicLink()) {
				fs.unlinkSync(agentMcpPath);
			} else if (mcpStat.isFile()) {
				const curText = fs.readFileSync(agentMcpPath, "utf8");
				const curNorm = curText.replace(/\r\n/g, "\n");
				const curHash = sha256Hex(curNorm);
				if (curNorm === renderedMcpText) {
					writeMcp = false;
					if (process.platform !== "win32" && (mcpStat.mode & 0o777) !== 0o600) {
						fs.chmodSync(agentMcpPath, 0o600);
					}
					if (prevHash !== nextHash) writeFileAtomic(mcpHashPath, `${nextHash}\n`, 0o600);
				} else if (prevHash !== undefined && curHash === prevHash) {
					// Unmodified since previous render -> safe to update with new rendered output
					writeMcp = true;
				} else if (!force) {
					warnings.push(`kept changed regular file ${agentMcpPath}; rerun with force to back up and replace`);
					writeMcp = false;
				} else {
					backupExisting(agentMcpPath);
				}
			} else {
				if (!force) {
					warnings.push(`kept existing path ${agentMcpPath}; rerun with force to back up and replace`);
					writeMcp = false;
				} else {
					backupExisting(agentMcpPath);
				}
			}
		}

		if (writeMcp) {
			writeFileAtomic(agentMcpPath, renderedMcpText, 0o600);
			writeFileAtomic(mcpHashPath, `${nextHash}\n`, 0o600);
			written.push(agentMcpPath);
		}
	}

	// Apply 4: extensions symlinks
	for (const ext of extPlans) {
		const dst = path.join(opts.agentDir, "extensions", ext.name);
		if (!ext.active) {
			try {
				const st = fs.lstatSync(dst);
				if (st.isSymbolicLink()) {
					const absTarget = path.resolve(path.dirname(dst), fs.readlinkSync(dst));
					if (isWithinDir(safeRealpath(absTarget), path.join(privateReal, "overlay", "extensions"))) {
						fs.unlinkSync(dst);
						removedStaleLink = true;
					}
				}
			} catch {
				// not present
			}
			continue;
		}
		if (!ext.src || !fs.existsSync(ext.src)) {
			warnings.push(`extension source missing: ${ext.name}`);
			continue;
		}
		const isDir = fs.statSync(ext.src).isDirectory();
		ensureSymlink(ext.src, dst, isDir, undefined, force, linked, warnings);
	}

	// Apply 5: skills (~/.agents/skills/<name>)
	const skillsTargetRoot = path.join(opts.homedir, ".agents", "skills");
	const gitSkillState = readGitSkillsState(opts.agentDir);
	let gitStateDirty = false;
	const cloneFn =
		opts.gitClone ??
		((url: string, ref: string, dest: string) => defaultGitClone(url, ref, dest, opts.ctx.env));

	for (const skill of skillPlans) {
		const dst = path.join(skillsTargetRoot, skill.name);
		if (skill.source === "local") {
			const src = path.join(overlaySkillsDir, skill.name);
			if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
				warnings.push(`local skill directory missing: ${skill.name}`);
				continue;
			}
			ensureSymlink(src, dst, true, undefined, force, linked, warnings);
			continue;
		}

		// source === "git"
		const url = skill.url ?? "";
		const ref = skill.ref ?? "";
		if (!isSafeGitArg(url) || (ref !== "" && !isSafeGitArg(ref))) {
			warnings.push(`skipped git skill ${skill.name} (invalid url or ref)`);
			continue;
		}
		if (skill.subdir !== undefined && !isSafeSubdir(skill.subdir)) {
			warnings.push(`skipped git skill ${skill.name} (invalid subdir)`);
			continue;
		}

		const repoDest = skill.subdir
			? path.join(opts.homedir, ".agents", ".repos", skill.name)
			: dst;

		const atRef =
			lstatExists(repoDest) &&
			((await isGitRepoAtRef(repoDest, ref)) ||
				(!fs.lstatSync(repoDest).isSymbolicLink() && gitSkillState[skill.name] === ref));

		if (!atRef) {
			let ok = false;
			if (!lstatExists(repoDest)) {
				fs.mkdirSync(path.dirname(repoDest), { recursive: true });
				try {
					ok = await cloneFn(url, ref, repoDest);
				} catch {
					ok = false;
				}
			} else {
				const tmpDest = `${repoDest}.tmp.${process.pid}.${Date.now()}`;
				try {
					ok = await cloneFn(url, ref, tmpDest);
				} catch {
					ok = false;
				}
				if (ok && fs.existsSync(tmpDest)) {
					const st = fs.lstatSync(repoDest);
					if (st.isSymbolicLink()) fs.unlinkSync(repoDest);
					else fs.rmSync(repoDest, { recursive: true, force: true });
					fs.renameSync(tmpDest, repoDest);
				} else if (lstatExists(tmpDest)) {
					fs.rmSync(tmpDest, { recursive: true, force: true });
				}
			}
			if (!ok) {
				warnings.push(`skipped git skill ${skill.name} (clone/checkout failed)`);
				continue;
			}
			gitSkillState[skill.name] = ref;
			gitStateDirty = true;
			if (!skill.subdir) {
				written.push(repoDest);
			}
		}

		if (skill.subdir) {
			const subTarget = path.join(repoDest, skill.subdir);
			if (!fs.existsSync(subTarget) || !isWithinDir(safeRealpath(subTarget), safeRealpath(repoDest))) {
				warnings.push(`skipped git skill ${skill.name} (subdir missing or invalid)`);
				continue;
			}
			ensureSymlink(subTarget, dst, true, undefined, force, linked, warnings);
		}
	}

	if (gitStateDirty) {
		writeFileAtomic(
			path.join(opts.agentDir, GIT_SKILLS_STATE_FILE),
			`${JSON.stringify(gitSkillState, null, 2)}\n`,
			0o600,
		);
	}

	// Apply 6: CLAUDE.md
	if (hasClaudeOverlay) {
		ensureSymlink(overlayClaudePath, homeClaudePath, false, undefined, force, linked, warnings);
	}

	// Build deduplicated skipped list and one-line summary notice
	const dedupedSkipped: SkippedItem[] = [];
	const seenSkippedIds = new Set<string>();
	for (const s of skipped) {
		if (!seenSkippedIds.has(s.id)) {
			seenSkippedIds.add(s.id);
			dedupedSkipped.push(s);
		}
	}

	let notice = formatSkipNotice(dedupedSkipped, opts.ctx.os, opts.language ?? "en");
	if (notice !== undefined && opts.sessionKey !== undefined) {
		if (!noteOnce(opts.sessionKey, "overlay-skipped")) {
			notice = undefined;
		}
	}

	const changed = linked.length > 0 || written.length > 0 || removedStaleLink || gitStateDirty;
	return {
		linked,
		written,
		skipped: dedupedSkipped,
		warnings,
		...(notice !== undefined ? { notice } : {}),
		...(changed ? { changed } : {}),
	};
}

export type { PackageEntry, PlatformCondition, PlatformContext, SkillEntry };
