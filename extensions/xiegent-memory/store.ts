/**
 * Xiegent memory store: one git repo holding global and per-project rules and notes.
 *
 * Layout (XIEGENT_MEMORY_HOME, default ~/.xiegent/memory):
 *   global/rules.md, global/notes/*.md
 *   projects/<repo>-<sha8>/rules.md, projects/<repo>-<sha8>/notes/*.md,
 *   projects/<repo>-<sha8>/meta.json ({remote, commonDir, created}); legacy
 *   per-checkout dirs merged into it move to projects/_merged/<old-name>.
 *   A legacy dir auto-merges only when proven to be this repo (same-remote
 *   meta.json, or its sha8 is the old path hash of this repo's toplevel, a
 *   worktree path, or a WSL/Windows twin of one); unproven same-slug dirs
 *   are surfaced for a manual `/memory-merge`, never merged on their own.
 * The project id comes from repo identity (normalized origin remote, else the
 * git common dir, else the cwd path), so clones and worktrees of one repo
 * share one dir.
 * rules.md has a frontmatter description and `## all` / `## coding` / `## review`
 * sections with one `- ` line per item (16,000 UTF-8 bytes per scope).
 *
 * Every write is one transaction: lock -> commit pending changes -> read ->
 * validate -> secret-screen -> write -> git add -> commit -> release. A lock is
 * reclaimed only when its owner is proven dead on this host; see acquireLock.
 */
import { spawn, spawnSync, type ChildProcess, type ExecFileSyncOptions } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getSystemErrorMap } from "node:util";
import {
	clearStaleIndexLock,
	GIT_CALL_MARKER_ENV,
	newGitCallMarker,
	reapGitGroupPosix,
	reapTimedOutGitWin32,
	removeOwnIndexLock,
} from "../shared/git-timeout-cleanup.ts";
import { getPortableEnvState } from "../shared/portable-env.ts";
import { canonicalRemote } from "./remote-guard.ts";
import { maskMemory, screenBatchTexts, screenMemory } from "./screen.ts";
import { isSecretPath } from "./secret-paths.ts";
import {
	buildWikiIndex,
	formatLogLine,
	lintWikiScope,
	parseRawTarget,
	parseWikiLog,
	parseWikiPageLoose,
	parseWikiTarget,
	pendingRawNamesFromLog,
	RAW_MAX_BYTES,
	validateWikiPage,
	WIKI_FOLDERS,
	WIKI_MAX_PUTS_PER_RUN,
	type WikiFolder,
	type WikiIndexEntry,
	type WikiLintPage,
	type WikiLintResult,
	type WikiTrigger,
	type WikiTrust,
	type WikiType,
} from "./wiki.ts";

function notifyAfterCommit(home: string): void {
	try {
		const res: unknown = getPortableEnvState().afterMemoryCommit?.(home);
		if (res !== null && typeof res === "object" && typeof (res as PromiseLike<unknown>).then === "function") {
			Promise.resolve(res).catch(() => {});
		}
	} catch {
		/* non-blocking push hook must never throw */
	}
}

export const SCOPE_CAP = 16000;
export const NEAR_CAP_BYTES = Math.floor(SCOPE_CAP * 0.8);

const CAP_ERROR_BRAND = Symbol.for("xiegent.memory.capError.v1");

/** A scope's rules are over SCOPE_CAP. Recognise it with isCapError, never by its message. */
export class CapError extends Error {
	readonly bytes: number;
	readonly cap: number;
	readonly [CAP_ERROR_BRAND] = true;
	constructor(bytes: number, cap: number) {
		super(`xiegent-memory: rules for this scope are ${bytes} bytes (cap ${cap}); clean them up first`);
		this.name = "CapError";
		this.bytes = bytes;
		this.cap = cap;
	}
}

/** Brand check (not instanceof) so a /reload'ed second module copy's CapError still matches. */
export function isCapError(e: unknown): e is CapError {
	return typeof e === "object" && e !== null && (e as Record<symbol, unknown>)[CAP_ERROR_BRAND] === true;
}
/**
 * How long a write waits for a live owner's lock: one whole write of another process on a slow machine (up to 9 git
 * starts at up to 1.6 s each on Git for Windows). A proven-dead owner's lock is taken over at once and costs no wait.
 */
export const LOCK_WAIT_MS = 15_000;
/**
 * A rules line carrying this marker records a user instruction or decision.
 * Automatic batches (Reflection, tidy) may not remove or change such a line;
 * see the protectRules option of applyBatch.
 */
export const PROTECTED_RULES_LINE = /사용자\s*(지시|결정)/;
/**
 * Refusal for a rules write whose hidden/format characters would make the
 * write-time parser and the injection-time parser (parseRules over
 * maskMemory) see different items, and for a line folding cannot settle.
 */
export const RULES_WRITE_REJECTED =
	"rules write rejected: hidden or format characters change which lines are rule items; remove them and write again.";
/** Rewrites one new/changed rules item, or returns undefined to keep it as written. Pure, no IO. */
export type ConsentReviewer = (item: string) => string | undefined;
const LOCK_FILE = "xiegent-memory.lock";
const GIT_NAME = "xiegent-memory";
const GIT_EMAIL = "xiegent-memory@localhost";

export type Scope = "global" | "project";
export type RulesSectionName = "all" | "coding" | "review";
export type Action = "add" | "replace" | "remove" | "archive" | "put";

/** One change proposed by the Reflection child. Same meaning as the memory tool's add/replace/remove. */
export interface Proposal {
	scope: Scope;
	/** rules:all | rules:coding | rules:review | notes/<name>.md */
	target: string;
	action: Action;
	text?: string;
	old?: string;
	reason?: string;
}

/** sha256 hex of a file's bytes, keyed by memory-repo-relative path; null means the file does not exist. */
export type Hashes = Record<string, string | null>;

export interface BatchResult {
	commit: string;
	/** memory-repo-relative paths written or removed */
	files: string[];
	/** True when this batch created a new git commit under the lock; false when staged output matched HEAD. */
	committed?: boolean;
}

export interface RulesDoc {
	description: string;
	all: string[];
	coding: string[];
	review: string[];
}

/** Sections combined across scopes for one role. Items carry no `- ` prefix. */
export interface RoleSections {
	all: string[];
	coding: string[];
	review: string[];
}

const bullet = (item: string) => (item.startsWith("- ") ? item : `- ${item}`);

/**
 * Pure role selection for the xiegent-task bridge: reviewer and security-reviewer see
 * their own section only (review), explore and librarian see nothing, every other role or category
 * sees its own section only (coding). The `all` section reaches the lead session
 * alone: a child never gets a line from it. Returns a `<memory>...</memory>` block or "".
 */
export function memoryForRole(role: string, sections: RoleSections): string {
	const r = (role ?? "").toLowerCase();
	if (r === "explore" || r === "librarian") return "";
	const own = r === "reviewer" || r === "security-reviewer" ? sections.review : sections.coding;
	const items = own.map(bullet);
	if (items.length === 0) return "";
	return `<memory>\n${items.join("\n")}\n</memory>`;
}

// ---------------------------------------------------------------- paths & identity

export function memoryHome(): string {
	return process.env.XIEGENT_MEMORY_HOME ?? path.join(os.homedir(), ".xiegent", "memory");
}

// projectId spawns `git rev-parse` synchronously (tens of ms each on Windows) and is
// called on many hot paths, so the checkout facts it needs (toplevel, common dir) are
// memoized per resolved cwd. Only git successes are cached: a "not a git checkout"
// answer is recomputed every time, so a `git init` run mid-session is picked up on the
// next call. A cached hit is re-validated with plain fs stats (the cached toplevel still
// has `.git`, and nothing between cwd and it does), so a `git init` inside the cached
// checkout also triggers a recompute. The origin remote is reused only while the repo's git config keeps its
// stat (originCache below), so `git remote set-url` takes effect at once (the id follows the remote).
interface CheckoutFacts {
	top?: string;
	commonDirRaw?: string;
	/** The toplevel's `.git` entry when the facts were read: the text of a `.git` file (a linked worktree), or "dir". */
	gitEntry?: string;
}

/**
 * The self-checking caches of this file, shared by every copy of the module. pi loads each extension with its own
 * module loader and no module cache, so module-level Maps started empty after every /reload (an auto-reload follows
 * each merge), and the first prompt asked git again and reread every note. Every entry is still checked before use
 * (stat, `.git` walk, config text), so a stale one is never returned.
 */
interface StoreCaches {
	checkout: Map<string, CheckoutFacts>;
	notCheckout: Set<string>;
	origin: Map<string, { stamp: string; url: string }>;
	system: { path?: string | null };
	description: Map<string, { stamp: string; description: string; trusted: boolean }>;
	ignoreCase: Map<string, { stamp: string; value: boolean }>;
	wikiPages: Map<string, Map<string, CachedWikiPage>>;
}
const STORE_CACHES_KEY = Symbol.for("xiegent.memory.storeCaches.v1");

function storeCaches(): StoreCaches {
	const g = globalThis as Record<symbol, unknown>;
	const cur = g[STORE_CACHES_KEY] as Partial<StoreCaches> | undefined;
	if (
		cur &&
		cur.checkout instanceof Map &&
		cur.notCheckout instanceof Set &&
		cur.origin instanceof Map &&
		cur.description instanceof Map &&
		cur.ignoreCase instanceof Map &&
		cur.wikiPages instanceof Map &&
		typeof cur.system === "object" &&
		cur.system !== null
	) {
		return cur as StoreCaches;
	}
	const fresh: StoreCaches = {
		checkout: new Map(),
		notCheckout: new Set(),
		origin: new Map(),
		system: {},
		description: new Map(),
		ignoreCase: new Map(),
		wikiPages: new Map(),
	};
	g[STORE_CACHES_KEY] = fresh;
	return fresh;
}
const caches = storeCaches();
const checkoutCache = caches.checkout;

/** The `.git` entry of `dir`: the text of a `.git` file, "dir" for a directory, undefined when absent or unreadable. */
function gitEntryStamp(dir: string): string | undefined {
	const entry = path.join(dir, ".git");
	try {
		if (fs.statSync(entry).isDirectory()) return "dir";
		return `file:${fs.readFileSync(entry, "utf8")}`;
	} catch {
		return undefined;
	}
}

/** True when `dir` itself holds a `.git` entry (a dir, or a file for worktrees/submodules). */
function hasGitEntry(dir: string): boolean {
	try {
		fs.statSync(path.join(dir, ".git"));
		return true;
	} catch {
		return false;
	}
}

/**
 * Cheap staleness check for a cached hit, without spawning git: the cached toplevel must still
 * have its `.git` entry, and no directory between cwd and that toplevel may hold one (a nested
 * `git init` lower down makes the cached toplevel wrong). No git call, so this stays O(depth).
 */
function cacheStillValid(key: string, top: string, gitEntry: string | undefined): boolean {
	const topAbs = path.resolve(top);
	// The same `.git` entry: a linked worktree removed and recreated at this path for another repo has a `.git` file
	// that points elsewhere, and its common dir (the identity of a repo without origin) changes with it (#187 review).
	if (gitEntry === undefined || gitEntryStamp(topAbs) !== gitEntry) return false;
	const same = process.platform === "win32" ? (a: string) => a.toLowerCase() : (a: string) => a;
	const topKey = same(topAbs);
	for (let dir = key; ; dir = path.dirname(dir)) {
		if (same(dir) === topKey) return true;
		if (hasGitEntry(dir)) return false;
		if (path.dirname(dir) === dir) return false; // cached top is not above cwd: recompute
	}
}

/**
 * Resolved cwds where git found no checkout. recall resolves the identity on every prompt and every edit, write and
 * bash call, so a pi session outside any repo (the home folder) used to spawn `rev-parse` each time. The answer is
 * reused while no `.git` entry exists from the cwd up to the root, and only when git finds checkouts from the cwd's
 * parents (no GIT_DIR, GIT_WORK_TREE or GIT_COMMON_DIR). A failure with a `.git` entry on the way (a timeout, a
 * dubious-ownership refusal) is never kept, so it is asked again as before.
 */
const notCheckout = caches.notCheckout;

/**
 * No `.git` entry in `key` or in any of its parents, along the path as given and along its real path (git walks the
 * real parents of a linked folder). A path whose real path cannot be read is not vouched for. O(depth) stats, no git.
 */
function noGitEntryUp(key: string): boolean {
	const noneAlong = (start: string): boolean => {
		for (let dir = start; ; dir = path.dirname(dir)) {
			if (hasGitEntry(dir)) return false;
			if (path.dirname(dir) === dir) return true;
		}
	};
	if (!noneAlong(key)) return false;
	let real: string;
	try {
		real = fs.realpathSync.native(key);
	} catch {
		return false;
	}
	return real === key || noneAlong(real);
}

/** Git takes the repo from the environment, not from the cwd's parents. */
function checkoutFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.GIT_DIR || env.GIT_WORK_TREE || env.GIT_COMMON_DIR);
}

/**
 * The still-valid cached facts for a resolved cwd, dropping a stale entry. `{}` is a still-valid "not a checkout".
 * Nothing is reused while the environment picks the repo (GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR): git then ignores
 * the cwd's parents, which is all the checks below look at (#187 review).
 */
function cachedCheckoutFacts(key: string, env: NodeJS.ProcessEnv = process.env): CheckoutFacts | undefined {
	if (checkoutFromEnv(env) || checkoutFromEnv()) return undefined;
	const cached = checkoutCache.get(key);
	if (cached) {
		if (cached.top && cacheStillValid(key, cached.top, cached.gitEntry)) return cached;
		checkoutCache.delete(key);
	}
	if (notCheckout.has(key)) {
		if (!checkoutFromEnv() && noGitEntryUp(key)) return {};
		notCheckout.delete(key);
	}
	return undefined;
}

/** Keeps a "not a checkout" answer when nothing on the way up could make git find one. */
function rememberNotCheckout(key: string, envAtStart = false): void {
	if (envAtStart || checkoutFromEnv() || !noGitEntryUp(key)) return;
	if (notCheckout.size >= 256) notCheckout.clear();
	notCheckout.add(key);
}

/** Memoized `rev-parse --show-toplevel` / `--git-common-dir` for one cwd; only a git hit is cached. */
function checkoutFacts(cwd: string): CheckoutFacts {
	const key = path.resolve(cwd);
	const cached = cachedCheckoutFacts(key);
	if (cached) return cached;
	// One rev-parse for both answers. A failure means no checkout, as before; an answer that is not two lines (a path
	// holding a newline) falls back to the two separate calls.
	const both = gitInCwd(cwd, ["rev-parse", "--show-toplevel", "--git-common-dir"]);
	const lines = both?.split(/\r?\n/);
	const top = both === undefined ? undefined : lines?.length === 2 ? lines[0] : gitInCwd(cwd, ["rev-parse", "--show-toplevel"]);
	if (!top) {
		rememberNotCheckout(key);
		return {};
	}
	const commonDirRaw = lines?.length === 2 ? lines[1] || undefined : gitInCwd(cwd, ["rev-parse", "--git-common-dir"]);
	return rememberCheckout(key, { top, commonDirRaw });
}

/**
 * Keeps a git answer with its `.git` stamp; not without a readable stamp, and not when the environment picked the repo
 * either when git started (`envAtStart`: an async lookup can outlive an env change, #187 re-review) or now.
 */
function rememberCheckout(key: string, facts: CheckoutFacts, envAtStart = false): CheckoutFacts {
	if (envAtStart || checkoutFromEnv() || !facts.top) return facts;
	const gitEntry = gitEntryStamp(path.resolve(facts.top));
	if (gitEntry === undefined) return facts;
	if (checkoutCache.size >= 256) checkoutCache.clear();
	checkoutCache.set(key, { ...facts, gitEntry });
	return facts;
}

/** checkoutFacts() without blocking the event loop; the same cache. */
async function checkoutFactsAsync(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<CheckoutFacts> {
	const key = path.resolve(cwd);
	const cached = cachedCheckoutFacts(key, env);
	if (cached) return cached;
	const envAtStart = checkoutFromEnv(env); // git runs with this env; the answer is stored after the await
	const both = await gitInCwdAsync(cwd, ["rev-parse", "--show-toplevel", "--git-common-dir"], env);
	const lines = both?.split(/\r?\n/);
	const top = both === undefined ? undefined : lines?.length === 2 ? lines[0] : await gitInCwdAsync(cwd, ["rev-parse", "--show-toplevel"], env);
	if (!top) {
		rememberNotCheckout(key, envAtStart);
		return {};
	}
	const commonDirRaw = lines?.length === 2 ? lines[1] || undefined : await gitInCwdAsync(cwd, ["rev-parse", "--git-common-dir"], env);
	return rememberCheckout(key, { top, commonDirRaw }, envAtStart);
}

/**
 * The origin url of one cwd, reused while the text of every git config file it can come from is unchanged: the
 * repo's `config` in the common dir (which `git remote set-url` rewrites), the global configs and the system
 * configs, whose `insteadOf` can rewrite the url. projectIdentity runs on every recall query (each edit, write and
 * bash call), and the `git remote get-url` spawn was most of its time; reading these small files costs far less.
 * Not cached when git's effective config cannot be pinned this way: an `include` or `includeIf` in any of those
 * files, any `worktreeConfig` line (per-worktree config may hold the origin), config given through the environment,
 * or a system config whose place git does not report (`git var GIT_CONFIG_SYSTEM`, asked once per process).
 * Only a url that was read is kept: an unreadable answer (no origin, or a timed-out git) is asked
 * again next time, so a transient failure never pins the fallback identity. When those files can pin the answer and
 * none of them holds the word `origin`, no remote of that name can exist, so the answer is "none" without git: a repo
 * without an origin no longer spawns `remote get-url` on every recall query.
 */
const originCache = caches.origin;

const INCLUDE_SECTION = /^\s*\[\s*include(?:if)?\b/im;
/** Any worktreeConfig line, whatever its value or trailing comment: per-worktree config may then hold the origin. */
const WORKTREE_CONFIG_LINE = /^\s*worktreeconfig\b/im;

/** A config file's text: "" when it does not exist, undefined when it cannot be read. */
function configText(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (e) {
		return (e as NodeJS.ErrnoException)?.code === "ENOENT" || (e as NodeJS.ErrnoException)?.code === "ENOTDIR" ? "" : undefined;
	}
}

/** The installed git's system config path (`git var GIT_CONFIG_SYSTEM`, git 2.42+), asked once per process; null when unknown. */
function gitSystemConfigPath(): string | null {
	if (caches.system.path === undefined) caches.system.path = gitInCwd(os.homedir(), ["var", "GIT_CONFIG_SYSTEM"]) || null;
	return caches.system.path;
}

/** The system config files git reads, or undefined when their place cannot be known (the origin is then not cached). */
function systemConfigFiles(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
	if (env.GIT_CONFIG_NOSYSTEM && !/^(0|false|no|off)$/i.test(env.GIT_CONFIG_NOSYSTEM)) return [];
	if (env.GIT_CONFIG_SYSTEM) return [env.GIT_CONFIG_SYSTEM];
	const main = gitSystemConfigPath();
	if (main === null) return undefined;
	// Git for Windows also reads the machine-wide ProgramData config.
	return process.platform === "win32" ? [main, path.join(env.ProgramData || "C:\\ProgramData", "Git", "config")] : [main];
}

/** The texts of the config files behind `remote get-url origin`, or undefined when they cannot pin its answer. */
function originStamp(cwd: string, commonDirRaw: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (!commonDirRaw) return undefined;
	if (env.GIT_CONFIG_PARAMETERS || env.GIT_CONFIG_COUNT || env.GIT_DIR || env.GIT_COMMON_DIR) return undefined;
	// A relative config path is read by git from the repo's cwd, not from this process's cwd: not pinned.
	for (const v of [env.GIT_CONFIG_GLOBAL, env.GIT_CONFIG_SYSTEM, env.XDG_CONFIG_HOME, env.HOME]) {
		if (v && !path.isAbsolute(v)) return undefined;
	}
	const common = path.resolve(cwd, commonDirRaw);
	// git still reads a legacy remotes/origin or branches/origin file as the remote; its text is not in the stamp, so a
	// repo with one is never pinned (no cached url, no "none" without git) and follows every change to that file.
	if (fs.existsSync(path.join(common, "remotes", "origin")) || fs.existsSync(path.join(common, "branches", "origin"))) return undefined;
	const repo = configText(path.join(common, "config"));
	if (!repo || WORKTREE_CONFIG_LINE.test(repo)) return undefined;
	const system = systemConfigFiles(env);
	if (system === undefined) return undefined;
	const home = os.homedir();
	// git takes the global config from HOME, which can differ from os.homedir() (USERPROFILE on Windows): read both.
	const homes = env.HOME && path.resolve(env.HOME) !== path.resolve(home) ? [home, env.HOME] : [home];
	const others = [
		...(env.GIT_CONFIG_GLOBAL ? [env.GIT_CONFIG_GLOBAL] : homes.map((h) => path.join(h, ".gitconfig"))),
		...(env.XDG_CONFIG_HOME ? [path.join(env.XDG_CONFIG_HOME, "git", "config")] : homes.map((h) => path.join(h, ".config", "git", "config"))),
		...system,
	];
	const texts = [repo];
	for (const file of others) {
		const text = configText(file);
		if (text === undefined) return undefined;
		texts.push(`${file}\n${text}`);
	}
	if (texts.some((t) => INCLUDE_SECTION.test(t))) return undefined;
	return texts.join("\0");
}

function cachedOrigin(key: string, stamp: string | undefined): string | undefined {
	if (stamp === undefined) return undefined;
	const hit = originCache.get(key);
	return hit && hit.stamp === stamp ? hit.url : undefined;
}

/**
 * No remote named origin can exist: the config files behind the stamp do not hold the word (backslashes dropped first,
 * since git drops them inside a quoted subsection name: `[remote "ori\gin"]` is origin), and the common dir has no
 * legacy `remotes/origin` or `branches/origin` file, which git still reads as a remote (originStamp gives no stamp then).
 */
function originAbsent(stamp: string | undefined): boolean {
	return stamp !== undefined && !/origin/i.test(stamp.replace(/\\/g, ""));
}

function rememberOrigin(key: string, stamp: string | undefined, url: string | undefined): void {
	if (stamp === undefined || !url) return;
	if (originCache.size >= 256) originCache.clear();
	originCache.set(key, { stamp, url });
}

function originUrl(cwd: string, facts: CheckoutFacts): string | undefined {
	const key = path.resolve(cwd);
	const stamp = originStamp(cwd, facts.commonDirRaw);
	const hit = cachedOrigin(key, stamp);
	if (hit !== undefined) return hit;
	if (originAbsent(stamp)) return undefined;
	const url = gitInCwd(cwd, ["remote", "get-url", "origin"]);
	rememberOrigin(key, stamp, url);
	return url;
}

async function originUrlAsync(cwd: string, facts: CheckoutFacts, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
	const key = path.resolve(cwd);
	const stamp = originStamp(cwd, facts.commonDirRaw, env);
	const hit = cachedOrigin(key, stamp);
	if (hit !== undefined) return hit;
	if (originAbsent(stamp)) return undefined;
	const url = await gitInCwdAsync(cwd, ["remote", "get-url", "origin"], env);
	rememberOrigin(key, stamp, url);
	return url;
}

/** Local read-only git probe in an arbitrary workspace (rev-parse, worktree list, remote get-url). */
export const GIT_CWD_TIMEOUT_MS = 2_500;
/** Local read-only git command in the memory repository (ls-files, status, cat-file, show, etc.). */
export const GIT_READ_TIMEOUT_MS = 5_000;
/** Local mutating git command in the memory repository (init, add, commit, reset, update-index, etc.). */
export const GIT_WRITE_TIMEOUT_MS = 15_000;
// A surviving Git no longer has a parent enforcing its normal command timeout.
const SURVIVING_COMMIT_WAIT_MS = 5 * 60_000;

export type GitExecFileSyncFn = (file: string, args: readonly string[], options: ExecFileSyncOptions) => string | Buffer;

export interface GitSyncOptions {
	execFileSyncFn?: GitExecFileSyncFn;
	timeoutMs?: number;
}

const VALUE_GLOBAL_GIT_FLAGS = new Set([
	"-c",
	"-C",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--config-env",
	"--exec-path",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
	"rev-parse",
	"rev-list",
	"ls-files",
	"ls-tree",
	"status",
	"diff",
	"diff-tree",
	"cat-file",
	"show",
	"log",
	"merge-base",
	"remote",
	"worktree",
	"config",
	"for-each-ref",
]);

/** First git subcommand token in `args`, skipping global options such as `-c k=v` and `-C dir`. */
function gitSubcommand(args: readonly string[]): string {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--") return "";
		if (VALUE_GLOBAL_GIT_FLAGS.has(a)) {
			i++;
			continue;
		}
		if (a.startsWith("-")) continue;
		return a;
	}
	return "";
}

/** Timeout chosen by git subcommand kind: shorter for local reads, longer for local writes. */
export function gitTimeoutForArgs(args: readonly string[]): number {
	return READ_ONLY_GIT_SUBCOMMANDS.has(gitSubcommand(args)) ? GIT_READ_TIMEOUT_MS : GIT_WRITE_TIMEOUT_MS;
}

/**
 * Windows timeout cleanups still running (see afterGitTimeout). They never block the event loop;
 * a rollback or the next write awaits them through settleGitTimeoutCleanups.
 */
const pendingGitCleanups = new Set<Promise<void>>();
/** Those of pendingGitCleanups that end by removing an index lock or releasing the memory lock: an exit waits for them (waitForMemoryWrites). */
const pendingLockCleanups = new Set<Promise<void>>();

/**
 * Waits (up to `capMs`) for the Windows cleanups of timed-out git calls, so their processes are
 * gone and a lock they provably left is removed before the caller touches the index again.
 */
export async function settleGitTimeoutCleanups(capMs = 30_000): Promise<void> {
	if (pendingGitCleanups.size === 0) return;
	let timer: NodeJS.Timeout | undefined;
	const cap = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, capMs);
		timer.unref?.();
	});
	try {
		await Promise.race([Promise.allSettled(pendingGitCleanups).then(() => undefined), cap]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** What one memory git call needs before and after its spawn. */
interface GitRunPlan {
	env: NodeJS.ProcessEnv;
	startedAt: number;
	marker?: string;
	/** The index lock this call may leave (index-writing calls only). */
	indexLock?: string;
	lockAbsentBefore: boolean;
}

function planGitRun(args: readonly string[], options: { env?: NodeJS.ProcessEnv; indexLock?: string }): GitRunPlan {
	const readOnly = READ_ONLY_GIT_SUBCOMMANDS.has(gitSubcommand(args));
	const env: NodeJS.ProcessEnv = { ...(options.env ?? { ...process.env, GIT_TERMINAL_PROMPT: "0" }) };
	// A read that is killed must not leave a lock: no optional index refresh (status, diff) for reads.
	if (readOnly) env.GIT_OPTIONAL_LOCKS = "0";
	let marker: string | undefined;
	if (process.platform === "win32") {
		marker = newGitCallMarker();
		env[GIT_CALL_MARKER_ENV] = marker;
	}
	const indexLock = !readOnly ? options.indexLock : undefined;
	return { env, startedAt: Date.now(), marker, indexLock, lockAbsentBefore: indexLock !== undefined && !fs.existsSync(indexLock) };
}

/**
 * After spawnSync killed git on its timeout: kill what it started, then remove the index lock only
 * when this call provably made it and nothing it started is left (removeOwnIndexLock). POSIX does
 * this synchronously in milliseconds; Windows runs the process lookup asynchronously (seconds of
 * PowerShell/MSYS work that must not freeze the session) and registers it for settling.
 */
function afterGitTimeout(pid: number, plan: GitRunPlan): void {
	const killedAt = Date.now();
	const lockOpts = { startedAt: plan.startedAt, killedAt, absentBefore: plan.lockAbsentBefore };
	if (process.platform !== "win32") {
		const gone = reapGitGroupPosix(pid);
		if (plan.indexLock) removeOwnIndexLock(plan.indexLock, { ...lockOpts, gone });
		return;
	}
	if (!plan.marker) return;
	const lock = plan.indexLock;
	const job: Promise<void> = reapTimedOutGitWin32({ pid, marker: plan.marker, startedAt: plan.startedAt, killedAt })
		.then((gone) => {
			if (lock) removeOwnIndexLock(lock, { ...lockOpts, gone });
		})
		.catch(() => {
			/* best effort: an unconfirmed cleanup keeps the lock */
		})
		.finally(() => {
			pendingGitCleanups.delete(job);
			pendingLockCleanups.delete(job);
		});
	pendingGitCleanups.add(job);
	if (lock) pendingLockCleanups.add(job);
}

interface GitCommandError extends Error {
	code?: string;
	status?: number | null;
	signal?: NodeJS.Signals | null;
	stdout?: string | Buffer;
	stderr?: string | Buffer;
	pid?: number;
}

function makeGitCommandError(
	args: readonly string[],
	res: { error?: Error; status: number | null; signal: NodeJS.Signals | null; stdout: string | Buffer | null; stderr: string | Buffer | null; pid: number },
): GitCommandError {
	if (res.error) {
		const err = res.error as GitCommandError;
		if (err.stdout === undefined && res.stdout !== null) err.stdout = res.stdout;
		if (err.stderr === undefined && res.stderr !== null) err.stderr = res.stderr;
		if (err.status === undefined) err.status = res.status;
		if (err.signal === undefined) err.signal = res.signal;
		if (err.pid === undefined) err.pid = res.pid;
		return err;
	}
	const stderrText = typeof res.stderr === "string" ? res.stderr.trim() : Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8").trim() : "";
	const err = new Error(stderrText || `git ${args[0] ?? ""} failed with status ${res.status ?? res.signal ?? "unknown"}`) as GitCommandError;
	err.status = res.status;
	err.signal = res.signal;
	err.stdout = res.stdout ?? "";
	err.stderr = res.stderr ?? "";
	err.pid = res.pid;
	return err;
}

export interface RunGitSyncTextOptions {
	cwd: string;
	timeout: number;
	env?: NodeJS.ProcessEnv;
	maxBuffer?: number;
	stdio?: ExecFileSyncOptions["stdio"];
	/** `.git/index.lock` of the repo, for index-writing calls: removed after a timeout only when this call made it. */
	indexLock?: string;
}

/** Runs synchronous git expecting UTF-8 stdout, with windowsHide, timeout, and timed-out grandchild cleanup. */
export function runGitSyncText(args: readonly string[], options: RunGitSyncTextOptions, execFileSyncFn?: GitExecFileSyncFn): string {
	const plan = planGitRun(args, options);
	const fullOpts: ExecFileSyncOptions = {
		cwd: options.cwd,
		encoding: "utf8",
		stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
		timeout: options.timeout,
		windowsHide: true,
		env: plan.env,
		...(options.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}),
	};
	if (execFileSyncFn) {
		const out = execFileSyncFn("git", args, fullOpts);
		return typeof out === "string" ? out : out.toString("utf8");
	}
	const res = spawnSync("git", args, {
		cwd: options.cwd,
		encoding: "utf8",
		stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
		timeout: options.timeout,
		windowsHide: true,
		killSignal: "SIGKILL",
		env: plan.env,
		...(options.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}),
		...(process.platform !== "win32" ? { detached: true } : {}),
	});
	if (res.error || res.status !== 0) {
		const code = (res.error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ETIMEDOUT" && typeof res.pid === "number" && res.pid > 0) afterGitTimeout(res.pid, plan);
		throw makeGitCommandError(args, res);
	}
	return typeof res.stdout === "string" ? res.stdout : "";
}

export interface RunGitSyncBufferOptions {
	cwd: string;
	timeout: number;
	env?: NodeJS.ProcessEnv;
	input?: string | Buffer;
	maxBuffer?: number;
	stdio?: ExecFileSyncOptions["stdio"];
	/** `.git/index.lock` of the repo, for index-writing calls: removed after a timeout only when this call made it. */
	indexLock?: string;
}

/** Runs synchronous git expecting raw Buffer stdout, with windowsHide, timeout, and timed-out grandchild cleanup. */
export function runGitSyncBuffer(args: readonly string[], options: RunGitSyncBufferOptions, execFileSyncFn?: GitExecFileSyncFn): Buffer {
	const plan = planGitRun(args, options);
	const fullOpts: ExecFileSyncOptions = {
		cwd: options.cwd,
		stdio: options.stdio ?? [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
		timeout: options.timeout,
		windowsHide: true,
		env: plan.env,
		...(options.input !== undefined ? { input: options.input } : {}),
		...(options.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}),
	};
	if (execFileSyncFn) {
		const out = execFileSyncFn("git", args, fullOpts);
		return Buffer.isBuffer(out) ? out : Buffer.from(out, "utf8");
	}
	const res = spawnSync("git", args, {
		cwd: options.cwd,
		stdio: options.stdio ?? [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
		timeout: options.timeout,
		windowsHide: true,
		killSignal: "SIGKILL",
		env: plan.env,
		...(options.input !== undefined ? { input: options.input } : {}),
		...(options.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}),
		...(process.platform !== "win32" ? { detached: true } : {}),
	});
	if (res.error || res.status !== 0) {
		const code = (res.error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ETIMEDOUT" && typeof res.pid === "number" && res.pid > 0) afterGitTimeout(res.pid, plan);
		throw makeGitCommandError(args, res);
	}
	return Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? "");
}

/** spawnSync's default maxBuffer, kept for the asynchronous runner so a call fails where it failed before. */
const SPAWN_SYNC_MAX_BUFFER = 1024 * 1024;

/** The error spawnSync reports for `code` (ETIMEDOUT, ENOBUFS, a spawn failure such as ENOENT), message included. */
function spawnSyncStyleError(file: string, args: readonly string[], code: string): GitCommandError {
	const err = new Error(`spawnSync ${file} ${code}`) as GitCommandError & { errno?: number; syscall?: string; path?: string; spawnargs?: string[] };
	for (const [errno, [name]] of getSystemErrorMap()) {
		if (name === code) {
			err.errno = errno;
			break;
		}
	}
	err.code = code;
	err.syscall = `spawnSync ${file}`;
	err.path = file;
	err.spawnargs = [...args];
	return err;
}

export interface RunGitAsyncOptions {
	cwd: string;
	timeout: number;
	env?: NodeJS.ProcessEnv;
	input?: string | Buffer;
	maxBuffer?: number;
	stdio?: ExecFileSyncOptions["stdio"];
	/** `.git/index.lock` of the repo, for index-writing calls: removed after a timeout only when this call made it. */
	indexLock?: string;
}

/**
 * The asynchronous sibling of runGitSyncText/runGitSyncBuffer (#122): the same environment, timeout, SIGKILL, process
 * group and timeout cleanup (afterGitTimeout), and the same result or error (message included: a failure reads
 * exactly as the synchronous call's did), but the event loop keeps running while git does. Like spawnSync, a call
 * whose pipes a leftover grandchild keeps open after git exits ends at its timeout, as a timeout.
 */
/** runGitSyncText() without blocking the event loop: runGitAsync as text (sync-pull's network fetch). */
export function runGitAsyncText(args: readonly string[], options: RunGitAsyncOptions): Promise<string> {
	return runGitAsync(args, options, "utf8");
}

function runGitAsync(args: readonly string[], options: RunGitAsyncOptions, encoding: "utf8"): Promise<string>;
function runGitAsync(args: readonly string[], options: RunGitAsyncOptions, encoding: "buffer"): Promise<Buffer>;
function runGitAsync(args: readonly string[], options: RunGitAsyncOptions, encoding: "utf8" | "buffer"): Promise<string | Buffer> {
	const file = "git";
	const plan = planGitRun(args, options);
	const maxBuffer = options.maxBuffer ?? SPAWN_SYNC_MAX_BUFFER;
	return new Promise<string | Buffer>((resolve, reject) => {
		let child: ChildProcess;
		try {
			child = spawn(file, args, {
				cwd: options.cwd,
				stdio: options.stdio ?? [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
				// Node kills the child at the timeout (child.killed tells it apart from any other end).
				timeout: options.timeout,
				killSignal: "SIGKILL",
				windowsHide: true,
				env: plan.env,
				...(process.platform !== "win32" ? { detached: true } : {}),
			});
		} catch (e: unknown) {
			const code = (e as NodeJS.ErrnoException).code;
			reject(code ? spawnSyncStyleError(file, args, code) : e);
			return;
		}
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let outputBytes = 0;
		let failure: GitCommandError | undefined;
		let ownKill = false;
		let pipesHeld = false;
		let done = false;
		const stop = (): void => {
			ownKill = true;
			try {
				child.kill("SIGKILL");
			} catch {
				/* already gone */
			}
		};
		const collect = (into: Buffer[]) => (chunk: Buffer) => {
			outputBytes += chunk.length;
			if (outputBytes > maxBuffer) {
				failure ??= spawnSyncStyleError(file, args, "ENOBUFS");
				stop();
				return;
			}
			into.push(chunk);
		};
		child.stdout?.on("data", collect(stdout));
		child.stderr?.on("data", collect(stderr));
		const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
			if (done) return;
			done = true;
			clearTimeout(backstop);
			child.stdout?.destroy();
			child.stderr?.destroy();
			const timedOut = pipesHeld || (child.killed && !ownKill);
			if (timedOut) failure = spawnSyncStyleError(file, args, "ETIMEDOUT");
			const out = Buffer.concat(stdout);
			const errOut = Buffer.concat(stderr);
			if (!failure && code === 0) {
				resolve(encoding === "utf8" ? out.toString("utf8") : out);
				return;
			}
			const pid = child.pid ?? 0;
			if (timedOut && pid > 0) afterGitTimeout(pid, plan);
			reject(
				makeGitCommandError(args, {
					error: failure,
					status: code,
					signal,
					stdout: encoding === "utf8" ? out.toString("utf8") : out,
					stderr: encoding === "utf8" ? errOut.toString("utf8") : errOut,
					pid,
				}),
			);
		};
		// spawnSync closes the pipes at its timeout even when git itself has exited (a hook's background child
		// holding them): the same deadline here, so such a call cannot hang the write.
		// A zero timeout means none, as it does for spawnSync.
		const backstop =
			options.timeout > 0
				? setTimeout(() => {
						pipesHeld = true;
						stop();
						finish(null, "SIGKILL");
					}, options.timeout)
				: undefined;
		child.on("error", (e: NodeJS.ErrnoException) => {
			failure ??= e.code ? spawnSyncStyleError(file, args, e.code) : (e as GitCommandError);
			finish(null, null);
		});
		child.on("exit", (code, signal) => {
			// Killed at the timeout: done now, without waiting for pipes a hook's child may still hold.
			if (child.killed && !ownKill) finish(code, signal);
		});
		child.on("close", (code, signal) => finish(code, signal));
		if (options.input !== undefined && child.stdin) {
			child.stdin.on("error", () => {
				/* git exited before reading all of stdin: its status tells */
			});
			child.stdin.end(options.input);
		}
	});
}

/** The memory repo's `.git/index.lock`. */
function memoryIndexLock(home: string): string {
	return path.join(home, ".git", "index.lock");
}

export function gitInCwd(cwd: string, args: string[], opts?: GitSyncOptions): string | undefined {
	try {
		const out = runGitSyncText(
			args,
			{
				cwd,
				timeout: opts?.timeoutMs ?? GIT_CWD_TIMEOUT_MS,
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
			},
			opts?.execFileSyncFn,
		);
		const s = typeof out === "string" ? out.trim() : "";
		return s ? s : undefined;
	} catch {
		return undefined;
	}
}

/** gitInCwd() without blocking the event loop. */
async function gitInCwdAsync(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
	try {
		const out = await runGitAsync(
			args,
			{ cwd, timeout: GIT_CWD_TIMEOUT_MS, env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } },
			"utf8",
		);
		const s = out.trim();
		return s ? s : undefined;
	} catch {
		return undefined;
	}
}

function stripRemoteSuffix(s: string): string {
	let out = s;
	for (;;) {
		if (out.endsWith("/")) out = out.slice(0, -1);
		else if (out.endsWith(".git")) out = out.slice(0, -4);
		else return out;
	}
}

/**
 * Canonical origin: scheme, userinfo and port stripped, host lowercased,
 * trailing "/" and ".git" stripped, so `git@github.com:o/r`,
 * `ssh://git@github.com/o/r` and `https://github.com/o/r.git` all give
 * `github.com/o/r`. A local-path remote keeps its (slash-normalized) path.
 */
export function normalizeRemote(raw: string | null | undefined): string | null {
	if (!raw?.trim()) return null;
	const s0 = raw.trim();
	const scheme = s0.match(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/(.*)$/);
	if (!scheme && /^(?:\/|\.\/|\.\.\/|~\/)/.test(s0)) return stripRemoteSuffix(s0) || null;
	if (!scheme && (/^[A-Za-z]:[\\/]/.test(s0) || s0.includes("\\"))) return stripRemoteSuffix(s0.replace(/\\/g, "/")) || null;
	const rest0 = scheme ? scheme[1] : s0;
	let host: string;
	let pathPart: string;
	const scp = scheme ? null : rest0.match(/^([^/@\s]+@)?([^/:\s]+):(.+)$/);
	if (scp && !/^[A-Za-z]$/.test(scp[2])) {
		host = scp[2];
		pathPart = scp[3];
	} else {
		let rest = rest0;
		const firstSlash = rest.indexOf("/");
		const at = firstSlash < 0 ? rest.lastIndexOf("@") : rest.lastIndexOf("@", firstSlash);
		if (at >= 0) rest = rest.slice(at + 1);
		const slash = rest.indexOf("/");
		host = (slash < 0 ? rest : rest.slice(0, slash)).split(":")[0];
		pathPart = slash < 0 ? "" : rest.slice(slash + 1);
	}
	host = host.toLowerCase();
	pathPart = stripRemoteSuffix(pathPart.replace(/^\/+/, ""));
	if (!host) return pathPart || null;
	return pathPart ? `${host}/${pathPart}` : host;
}

/** Repo name for a git common dir: the main worktree's dir name (the parent of `.git`), so linked worktrees share the slug. */
function repoNameFromCommonDir(commonDir: string): string {
	const source = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
	return path.basename(source).replace(/\.git$/, "");
}

export interface ProjectIdentity {
	id: string;
	slug: string;
	/** normalized origin remote (see normalizeRemote), null when the repo has no origin or cwd is not a git repo */
	remote: string | null;
	/** realpath of `git rev-parse --git-common-dir`, null outside a git repo */
	commonDir: string | null;
}

/**
 * True when `s` is a single safe path component under `projects/`: non-empty, not `.` or `..`,
 * no `/` or `\` separators, no Windows `:`, and no control characters. Leading dots (`.github`,
 * `.dotfiles`) and internal `..` (`foo..bar`) are allowed.
 */
function isSafePathComponent(s: string): boolean {
	if (s === "" || s === "." || s === "..") return false;
	for (const ch of s) {
		const code = ch.charCodeAt(0);
		if (code < 0x20 || code === 0x7f || ch === "/" || ch === "\\" || ch === ":") return false;
	}
	return true;
}

/** Normalizes a project slug to one safe path component so project ids can never leave `projects/`. */
function sanitizeSlug(raw: string): string {
	let out = "";
	for (const ch of raw) {
		const code = ch.charCodeAt(0);
		if (code < 0x20 || code === 0x7f || ch === "/" || ch === "\\" || ch === ":") {
			out += "_";
		} else {
			out += ch;
		}
	}
	return isSafePathComponent(out) ? out : "project";
}

/**
 * Project identity from the repo, not the checkout path: the normalized
 * origin remote when there is one, else the realpath of the git common dir
 * (shared by every worktree), else (not a git repo) the cwd path, as before.
 */
export function projectIdentity(cwd: string): ProjectIdentity {
	const facts = checkoutFacts(cwd);
	return identityFromFacts(cwd, facts, facts.top ? originUrl(cwd, facts) : undefined);
}

/** projectIdentity() without blocking the event loop: the same git probes, run asynchronously. */
export async function projectIdentityAsync(cwd: string): Promise<ProjectIdentity> {
	// One environment for the whole lookup: the checkout and the origin come from the same repo even when the process
	// env changes while git runs (#187 review).
	const env = { ...process.env };
	const facts = await checkoutFactsAsync(cwd, env);
	return identityFromFacts(cwd, facts, facts.top ? await originUrlAsync(cwd, facts, env) : undefined);
}

/** The identity from the checkout facts and the raw origin url (read only inside a checkout). No git. */
function identityFromFacts(cwd: string, { top, commonDirRaw }: CheckoutFacts, originUrl: string | undefined): ProjectIdentity {
	let rawSlug: string;
	let hashInput: string;
	let remote: string | null = null;
	let commonDir: string | null = null;
	if (!top) {
		const resolved = path.resolve(cwd);
		rawSlug = path.basename(resolved) || "root";
		hashInput = resolved;
	} else {
		remote = normalizeRemote(originUrl);
		if (commonDirRaw) {
			const abs = path.resolve(cwd, commonDirRaw);
			try {
				commonDir = fs.realpathSync(abs);
			} catch {
				commonDir = abs;
			}
		}
		if (remote) {
			hashInput = remote;
			rawSlug = remote.split("/").filter(Boolean).pop() || path.basename(top) || "root";
		} else if (commonDir) {
			hashInput = commonDir;
			rawSlug = repoNameFromCommonDir(commonDir) || path.basename(top) || "root";
		} else {
			hashInput = top;
			rawSlug = path.basename(top) || "root";
		}
	}
	const slug = sanitizeSlug(rawSlug);
	const sha8 = crypto.createHash("sha256").update(hashInput).digest("hex").slice(0, 8);
	const id = `${slug}-${sha8}`;
	if (!isSafePathComponent(id)) {
		throw new Error(`xiegent-memory: invalid project id ${JSON.stringify(id)}`);
	}
	return { id, slug, remote, commonDir };
}

/** Project id (`<repo>-<sha8>`) from the repo identity of cwd. */
export function projectId(cwd: string): string {
	return projectIdentity(cwd).id;
}

export function scopeDir(home: string, scope: Scope, cwd: string): string {
	return scope === "global" ? path.join(home, "global") : path.join(home, "projects", projectId(cwd));
}

export function rulesPath(home: string, scope: Scope, cwd: string): string {
	return path.join(scopeDir(home, scope, cwd), "rules.md");
}

export function notesDir(home: string, scope: Scope, cwd: string): string {
	return path.join(scopeDir(home, scope, cwd), "notes");
}

export function wikiDir(home: string, scope: Scope, cwd: string): string {
	return path.join(scopeDir(home, scope, cwd), "wiki");
}

export function rawDir(home: string, scope: Scope, cwd: string): string {
	return path.join(scopeDir(home, scope, cwd), "raw");
}

export function wikiLogPath(home: string, scope: Scope, cwd: string): string {
	return path.join(wikiDir(home, scope, cwd), "log.md");
}

export function wikiIndexPath(home: string, scope: Scope, cwd: string): string {
	return path.join(wikiDir(home, scope, cwd), "index.md");
}

export function lockPath(home: string): string {
	return path.join(home, ".git", LOCK_FILE);
}

// ---------------------------------------------------------------- git

/** Every git call carries its own identity and disables signing, so the user's global config cannot break it. */
export function git(home: string, args: string[], opts?: GitSyncOptions): string {
	return runGitSyncText(
		[...GIT_IDENTITY, ...args],
		{
			cwd: home,
			timeout: opts?.timeoutMs ?? gitTimeoutForArgs(args),
			// Literal pathspecs: a note named [ab].md must never match a.md.
			env: { ...process.env, GIT_LITERAL_PATHSPECS: "1", GIT_TERMINAL_PROMPT: "0" },
			indexLock: memoryIndexLock(home),
		},
		opts?.execFileSyncFn,
	).trim();
}

const MEMORY_SCOPE_PATHSPEC = ["--", ".", ":(exclude,icase)overlay", ":(exclude,icase).obsidian", ":(exclude,icase).trash"] as const;

/** Pathspec-magic sibling of git(): enables :(exclude,icase) for overlay/.obsidian/.trash; never pass user note paths here. */
function gitPathspecRaw(home: string, args: string[]): string {
	return runGitSyncText([...GIT_IDENTITY, ...args], {
		cwd: home,
		timeout: gitTimeoutForArgs(args),
		env: { ...process.env, GIT_LITERAL_PATHSPECS: "0", GIT_TERMINAL_PROMPT: "0" },
		indexLock: memoryIndexLock(home),
	});
}

function gitPathspec(home: string, args: string[]): string {
	return gitPathspecRaw(home, args).trim();
}

/** git() that leaves the event loop running while git does (#122): same arguments, environment, timeout and result. */
export async function gitAsync(home: string, args: string[]): Promise<string> {
	const out = await runGitAsync(
		[...GIT_IDENTITY, ...args],
		{
			cwd: home,
			timeout: gitTimeoutForArgs(args),
			env: { ...process.env, GIT_LITERAL_PATHSPECS: "1", GIT_TERMINAL_PROMPT: "0" },
			indexLock: memoryIndexLock(home),
		},
		"utf8",
	);
	return out.trim();
}

/** gitPathspecRaw() without blocking the event loop. */
function gitPathspecRawAsync(home: string, args: string[]): Promise<string> {
	return runGitAsync(
		[...GIT_IDENTITY, ...args],
		{
			cwd: home,
			timeout: gitTimeoutForArgs(args),
			env: { ...process.env, GIT_LITERAL_PATHSPECS: "0", GIT_TERMINAL_PROMPT: "0" },
			indexLock: memoryIndexLock(home),
		},
		"utf8",
	);
}

async function gitPathspecAsync(home: string, args: string[]): Promise<string> {
	return (await gitPathspecRawAsync(home, args)).trim();
}

// ---------------------------------------------------------------- rules files

/** The section a `## <name>` header line opens; the one header judgment parseRules and the parser-agreement check share. */
export function rulesHeaderName(line: string): RulesSectionName | undefined {
	const h = line.match(/^##\s+(all|coding|review)\s*$/);
	return h ? (h[1] as RulesSectionName) : undefined;
}

/** One rules item line as the single scanner sees it. */
export interface RuleLine {
	section: RulesSectionName;
	item: string;
	/** Index into the lines of the CRLF-normalized text. */
	line: number;
	/** Bullet prefix of that line (`\s*[-*]\s+`), kept when the item is rewritten. */
	prefix: string;
}

export interface RulesScan {
	description: string;
	headers: RulesSectionName[];
	lines: RuleLine[];
}

/**
 * The one rules scanner (§14.9): CRLF normalization and the frontmatter
 * fence included, it yields (section, item, line position). parseRules,
 * the parser-agreement check, and the consent line rewriting all read
 * only this, so no second line-splitting or frontmatter skipping exists.
 */
export function scanRules(text: string): RulesScan {
	let body = text.replace(/\r\n/g, "\n");
	let description = "";
	let startLine = 0;
	const fm = body.match(/^---\n([\s\S]*?)\n---\n?/);
	if (fm) {
		const d = fm[1].match(/^description:\s*(.*)$/m);
		if (d) description = d[1].trim().replace(/^["']|["']$/g, "");
		startLine = fm[0].split("\n").length - 1;
		body = body.slice(fm[0].length);
	}
	const scan: RulesScan = { description, headers: [], lines: [] };
	let cur: RulesSectionName | undefined;
	const bodyLines = body.split("\n");
	for (let i = 0; i < bodyLines.length; i++) {
		const line = bodyLines[i];
		const h = rulesHeaderName(line);
		if (h) {
			cur = h;
			scan.headers.push(h);
			continue;
		}
		if (!cur) continue;
		const m = line.match(/^(\s*[-*]\s+)(.*)$/);
		if (m && m[2].trim()) scan.lines.push({ section: cur, item: m[2].trim(), line: startLine + i, prefix: m[1] });
	}
	return scan;
}

export function parseRules(text: string): RulesDoc {
	const scan = scanRules(text);
	const doc: RulesDoc = { description: scan.description, all: [], coding: [], review: [] };
	for (const l of scan.lines) doc[l.section].push(l.item);
	return doc;
}

export function serializeRules(doc: RulesDoc): string {
	const sections: RulesSectionName[] = ["all", "coding", "review"];
	return (
		`---\ndescription: ${doc.description || "memory rules"}\n---\n` +
		sections.map((n) => `## ${n}\n${doc[n].map((i) => `- ${i}`).join("\n")}`).join("\n") +
		"\n"
	);
}

/** UTF-8 byte length of a scope's rules across all non-empty sections joined by "\n". */
export function rulesScopeBytes(doc: RulesDoc): number {
	const joined = (["all", "coding", "review"] as RulesSectionName[])
		.map((s) => doc[s].join("\n"))
		.filter((s) => s.length > 0)
		.join("\n");
	return Buffer.byteLength(joined, "utf8");
}

/** UTF-8 byte length of parsed rules text using the same measurement as checkCap. */
export function rulesTextBytes(text: string): number {
	return rulesScopeBytes(parseRules(text));
}

/** The cap applies to a scope's rules as a whole (all three sections together). */
function checkCap(doc: RulesDoc): void {
	const bytes = rulesScopeBytes(doc);
	if (bytes > SCOPE_CAP) {
		throw new CapError(bytes, SCOPE_CAP);
	}
}

const GITATTRIBUTES = "* text=auto eol=lf\n**/rules.md merge=union\n";

function needsEolMigration(home: string): boolean {
	try {
		return !fs.readFileSync(path.join(home, ".gitattributes"), "utf8").includes("eol=lf");
	} catch {
		return true;
	}
}

/**
 * core.ignorecase by store, reused while every config file git reads keeps its text: originStamp pins the same files
 * this answer comes from, and gives no stamp (no reuse) when it cannot. Every write asks, so git runs once per process.
 */
const ignoreCaseCache = caches.ignoreCase;

function cachedIgnoreCase(home: string, stamp: string | undefined): boolean | undefined {
	if (stamp === undefined) return undefined;
	const hit = ignoreCaseCache.get(path.resolve(home));
	return hit && hit.stamp === stamp ? hit.value : undefined;
}

/** True when this repo's filesystem treats notes/CASE.md and notes/case.md as one file (Windows, macOS defaults). */
function ignoresCase(home: string): boolean {
	const stamp = originStamp(home, ".git");
	const hit = cachedIgnoreCase(home, stamp);
	if (hit !== undefined) return hit;
	let cfg = "";
	try {
		cfg = git(home, ["config", "--get", "core.ignorecase"]);
	} catch {
		cfg = "";
	}
	return ignoresCaseFrom(home, cfg, stamp);
}

/** ignoresCase() without blocking the event loop. */
async function ignoresCaseAsync(home: string): Promise<boolean> {
	const stamp = originStamp(home, ".git");
	const hit = cachedIgnoreCase(home, stamp);
	if (hit !== undefined) return hit;
	let cfg = "";
	try {
		cfg = await gitAsync(home, ["config", "--get", "core.ignorecase"]);
	} catch {
		cfg = "";
	}
	return ignoresCaseFrom(home, cfg, stamp);
}

function ignoresCaseFrom(home: string, cfg: string, stamp: string | undefined): boolean {
	const value = cfg === "true" ? true : cfg === "false" ? false : fs.existsSync(path.join(home, ".GIT"));
	if (stamp !== undefined) {
		if (ignoreCaseCache.size >= 256) ignoreCaseCache.clear();
		ignoreCaseCache.set(path.resolve(home), { stamp, value });
	}
	return value;
}

/** Pure key for one note in `dir`, folding case only when the repo ignores case. */
export function noteKeyFor(dir: string, name: string, ignoreCase: boolean): string {
	return `${dir}\0${ignoreCase ? name.toLowerCase() : name}`;
}

/** Key for one note in `home`, combining `notesDir` with `ignoresCase`. */
export function noteKey(home: string, scope: Scope, cwd: string, name: string): string {
	return noteKeyFor(notesDir(home, scope, cwd), name, ignoresCase(home));
}

/**
 * The spelling the index actually tracks for each path. On a case-insensitive filesystem a target
 * like notes/CASE.md names the tracked notes/case.md, and only the tracked spelling is in HEAD.
 */
async function trackedSpellings(home: string, rels: string[]): Promise<string[]> {
	if (rels.length === 0 || !(await ignoresCaseAsync(home))) return rels;
	const byLower = new Map<string, string>();
	// Only the index entries that match a path case-insensitively; :(icase,literal) keeps every other character literal.
	// Git folds ASCII letters only, so a name with another cased letter (É) is looked up in the whole index.
	const otherCase = rels.some((rel) => /[^\0-\x7f]/.test(rel) && [...rel].some((c) => c > "\x7f" && c.toLowerCase() !== c.toUpperCase()));
	const listed = otherCase
		? await gitPathspecRawAsync(home, ["ls-files", "-z"])
		: await gitPathspecRawAsync(home, ["ls-files", "-z", "--", ...rels.map((rel) => `:(icase,literal)${rel}`)]);
	for (const rel of listed.split("\0").filter(Boolean)) {
		if (!byLower.has(rel.toLowerCase())) byLower.set(rel.toLowerCase(), rel);
	}
	return rels.map((rel) => byLower.get(rel.toLowerCase()) ?? rel);
}

/** The subset of `rels` whose path HEAD holds (unlike a checkout, ls-tree never fails on the others). */
async function pathsInHead(home: string, rels: string[]): Promise<string[]> {
	if (rels.length === 0) return [];
	const listed = new Set((await gitAsync(home, ["ls-tree", "-r", "--name-only", "-z", "HEAD", "--", ...rels])).split("\0").filter(Boolean));
	return rels.filter((rel) => listed.has(rel));
}

/** The flags git() prepends, kept apart from it: the raw calls below need stdin and byte-exact output. */
export const GIT_IDENTITY = ["-c", `user.name=${GIT_NAME}`, "-c", `user.email=${GIT_EMAIL}`, "-c", "commit.gpgsign=false"];
const ZERO_SHA = "0".repeat(40);
const CAT_FILE_MAX_BUFFER = 64 * 1024 * 1024;

/** One index (stage 0) or HEAD entry. */
interface GitEntry {
	mode: string;
	sha: string;
}

// Startup reads and explicit synchronous callers share migration and rollback logic with
// asynchronous writers. Each yielded git command runs to completion before the next file operation.
interface MigrationCommand {
	args: string[];
	options: RunGitAsyncOptions;
}
type Migration<T> = Generator<MigrationCommand, T, Buffer>;

function runMigrationSync<T>(steps: Migration<T>): T {
	let step = steps.next();
	while (!step.done) {
		let out: Buffer;
		try {
			out = runGitSyncBuffer(step.value.args, step.value.options);
		} catch (err) {
			step = steps.throw(err);
			continue;
		}
		step = steps.next(out);
	}
	return step.value;
}

async function runMigration<T>(steps: Migration<T>): Promise<T> {
	let step = steps.next();
	while (!step.done) {
		let out: Buffer;
		try {
			out = await runGitAsync(step.value.args, step.value.options, "buffer");
		} catch (err) {
			await settleGitTimeoutCleanups();
			step = steps.throw(err);
			continue;
		}
		step = steps.next(out);
	}
	return step.value;
}

function* migrationGit(home: string, args: string[], literal = true): Migration<string> {
	const bytes = yield {
		args: [...GIT_IDENTITY, ...args],
		options: {
			cwd: home,
			timeout: gitTimeoutForArgs(args),
			env: { ...process.env, GIT_LITERAL_PATHSPECS: literal ? "1" : "0", GIT_TERMINAL_PROMPT: "0" },
			indexLock: memoryIndexLock(home),
		},
	};
	return bytes.toString("utf8").trim();
}

function* gitBytes(home: string, args: string[], input: string | Buffer, maxBuffer = 8 * 1024 * 1024): Migration<Buffer> {
	return yield {
		args: [...GIT_IDENTITY, ...args],
		options: {
			cwd: home,
			input,
			timeout: gitTimeoutForArgs(args),
			stdio: ["pipe", "pipe", "pipe"],
			maxBuffer,
			indexLock: memoryIndexLock(home),
		},
	};
}

function readBytes(abs: string): Buffer | undefined {
	try {
		return fs.readFileSync(abs);
	} catch {
		return undefined;
	}
}

/** Byte-wise CRLF -> LF: every other byte untouched. */
function withoutCr(b: Buffer): Buffer {
	return Buffer.from(b.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
}

/** True when the two blobs differ at most by a CR before a line feed: the only change a line-ending migration makes. */
function eolOnly(a: Buffer, b: Buffer): boolean {
	return a.equals(b) || a.equals(withoutCr(b)) || withoutCr(a).equals(b);
}

/** Blob bytes for `shas` through ONE `git cat-file --batch` fed on stdin: one process for the whole tree. */
function* readBlobs(home: string, shas: string[]): Migration<Map<string, Buffer>> {
	const blobs = new Map<string, Buffer>();
	if (shas.length === 0) return blobs;
	const out = yield* gitBytes(home, ["cat-file", "--batch"], `${shas.join("\n")}\n`, CAT_FILE_MAX_BUFFER);
	let at = 0;
	for (const sha of shas) {
		const nl = out.indexOf(0x0a, at);
		if (nl < 0) throw new Error("xiegent-memory: git cat-file --batch ended early");
		const header = out.subarray(at, nl).toString("latin1");
		at = nl + 1;
		const m = /^[0-9a-f]+ blob (\d+)$/.exec(header);
		if (!m) throw new Error(`xiegent-memory: git cat-file --batch: unexpected ${JSON.stringify(header)}`);
		const size = Number(m[1]);
		blobs.set(sha, out.subarray(at, at + size));
		at += size + 1; // the batch protocol puts one newline after each object's data
	}
	return blobs;
}

/** The index's stage-0 entries. Paths come from git's `-z` output, never from argv. */
function* indexEntries(home: string): Migration<Map<string, GitEntry>> {
	const map = new Map<string, GitEntry>();
	for (const rec of (yield* migrationGit(home, ["ls-files", "-s", "-z"])).split("\0")) {
		const tab = rec.indexOf("\t");
		if (tab < 0) continue;
		const [mode, sha, stage] = rec.slice(0, tab).split(" ");
		if (stage === "0") map.set(rec.slice(tab + 1), { mode, sha });
	}
	return map;
}

/** HEAD's blobs, with the mode a restored index entry needs. */
function* headEntries(home: string): Migration<Map<string, GitEntry>> {
	const map = new Map<string, GitEntry>();
	for (const rec of (yield* migrationGit(home, ["ls-tree", "-r", "-z", "HEAD"])).split("\0")) {
		const tab = rec.indexOf("\t");
		if (tab < 0) continue;
		const [mode, type, sha] = rec.slice(0, tab).split(" ");
		if (type === "blob") map.set(rec.slice(tab + 1), { mode, sha });
	}
	return map;
}

/** `update-index --index-info` records: put `rels` back to what HEAD holds, or drop them from the index when HEAD has none. */
function restoreRecords(rels: string[], head: Map<string, GitEntry>): string {
	return rels
		.map((rel) => {
			const entry = head.get(rel);
			return entry ? `${entry.mode} ${entry.sha}\t${rel}\0` : `0 ${ZERO_SHA}\t${rel}\0`;
		})
		.join("");
}

/**
 * Re-checkout LF after the migration commit. `git add --renormalize` moves the index to LF and
 * leaves the worktree alone, so a file an autocrlf checkout wrote as CRLF stays CRLF until the
 * next checkout: rewrite the ones whose bytes are exactly their HEAD blob with CRLF removed.
 * A file with any other difference is someone's edit and keeps its bytes.
 */
function* checkoutLfWorktree(home: string): Migration<void> {
	const head = yield* headEntries(home);
	const tracked = (yield* migrationGit(home, ["ls-files", "-z", ...MEMORY_SCOPE_PATHSPEC], false))
		.split("\0")
		.filter((rel) => head.has(rel));
	const blobs = yield* readBlobs(home, [...new Set(tracked.map((rel) => head.get(rel)!.sha))]);
	const rewritten: string[] = [];
	for (const rel of tracked) {
		const blob = blobs.get(head.get(rel)!.sha)!;
		const now = readBytes(path.join(home, rel));
		if (!now || now.equals(blob) || !withoutCr(now).equals(blob)) continue;
		fs.writeFileSync(path.join(home, rel), blob);
		rewritten.push(rel);
	}
	// A file rewritten within the same second as its index entry stays "racily clean" to git, and
	// `update-index --refresh` alone leaves it reported as modified. Re-registering the entry (same
	// mode and sha: these bytes ARE the HEAD blob) clears the stat cache so git re-hashes the file.
	if (rewritten.length > 0) yield* gitBytes(home, ["update-index", "-z", "--index-info"], restoreRecords(rewritten, head));
	yield* migrationGit(home, ["update-index", "-q", "--refresh"]);
}

export interface EolMigrationHooks {
	/** Runs once the new `.gitattributes` and the renormalization are staged, before the ownership filter and the commit: tests land an external change or a failure there. */
	afterStage?: (home: string) => void;
	/** Runs once the index holds only this migration's changes, just before the commit: tests fail the migration there. */
	beforeCommit?: (home: string) => void;
}

/**
 * Brings a repo created before eol=lf up to date, in one commit. The caller must hold the
 * lock. A dirty tree defers the migration to a later call instead of touching uncommitted
 * work; an already-migrated repo is a no-op.
 * Neither staging nor reading puts a path list into argv: `git add --renormalize .` covers the
 * tree, and every other path arrives on stdin or in git's output, so a store with thousands of
 * notes cannot hit an argv length limit.
 * Only a path whose staged bytes are its HEAD bytes with CRLF removed is ours to commit. A
 * content change staged beside us (another process, a tool) is put back to its HEAD entry and
 * keeps its worktree bytes. Any failure restores the index and `.gitattributes`, so the next
 * call retries the migration instead of finding the eol marker without its commit.
 */
const EOL_MIGRATION_FOREIGN_PATHSPEC = [":(icase)overlay", ":(icase).obsidian", ":(icase).trash"] as const;

function* migrateLineEndings(home: string, hooks?: EolMigrationHooks): Migration<void> {
	if (!needsEolMigration(home)) return;
	if (yield* migrationGit(home, ["status", "--porcelain", ...MEMORY_SCOPE_PATHSPEC], false)) return;
	// overlay/, .obsidian/ and .trash/ sit outside MEMORY_SCOPE_PATHSPEC, so the scope status above
	// cannot see them; the pathspec-less commit below would otherwise carry them (R1).
	if (yield* migrationGit(home, ["diff", "--cached", "--name-only", "-z", "--", ...EOL_MIGRATION_FOREIGN_PATHSPEC], false)) return;
	const attrsAbs = path.join(home, ".gitattributes");
	const originalAttrs = readBytes(attrsAbs);
	const wroteAttrs = Buffer.from(GITATTRIBUTES);
	try {
		fs.writeFileSync(attrsAbs, GITATTRIBUTES);
		yield* migrationGit(home, ["add", "--", ".gitattributes"]);
		yield* migrationGit(home, ["add", "--renormalize", ...MEMORY_SCOPE_PATHSPEC], false); // index only: no worktree file is rewritten here
		hooks?.afterStage?.(home);
		const index = yield* indexEntries(home);
		const head = yield* headEntries(home);
		// --no-renames: a rename is reported only as its destination otherwise, so the source
		// deletion (someone else's change) would slip into this commit.
		const staged = (yield* migrationGit(home, ["diff", "--cached", "--name-only", "-z", "--no-renames", "HEAD", ...MEMORY_SCOPE_PATHSPEC], false))
			.split("\0")
			.filter(Boolean);
		const shas = [...new Set(staged.flatMap((rel) => [index.get(rel)?.sha, head.get(rel)?.sha]))].filter((sha): sha is string => !!sha);
		const blobs = yield* readBlobs(home, shas);
		const foreign = staged.filter((rel) => {
			// The attributes file is ours by construction: no HEAD entry holds the bytes just written.
			if (rel === ".gitattributes") return false;
			const now = index.get(rel);
			const was = head.get(rel);
			return !now || !was || !eolOnly(blobs.get(was.sha)!, blobs.get(now.sha)!);
		});
		// Someone else's staged change: back to HEAD, or out of the index if HEAD has no such path.
		if (foreign.length > 0) yield* gitBytes(home, ["update-index", "-z", "--index-info"], restoreRecords(foreign, head));
		hooks?.beforeCommit?.(home);
		if (yield* migrationGit(home, ["diff", "--cached", "--name-only", "-z", "--", ...EOL_MIGRATION_FOREIGN_PATHSPEC], false)) {
			throw new Error("xiegent-memory: overlay/.obsidian/.trash staged during eol migration");
		}
		if (yield* migrationGit(home, ["diff", "--cached", "--name-only", "-z", "--no-renames", "HEAD", ...MEMORY_SCOPE_PATHSPEC], false)) {
			yield* migrationGit(home, ["commit", "-qm", "memory: normalize line endings"]);
		}
	} catch (e: unknown) {
		try {
			// The tree was clean at start, so nothing but this migration is staged: put every staged
			// path back to HEAD (that is exactly what it held before) and restore the attributes file.
			const staged = (yield* migrationGit(home, ["diff", "--cached", "--name-only", "-z", "--no-renames", "HEAD", ...MEMORY_SCOPE_PATHSPEC], false))
				.split("\0")
				.filter(Boolean);
			if (staged.length > 0) yield* gitBytes(home, ["update-index", "-z", "--index-info"], restoreRecords(staged, yield* headEntries(home)));
			if (readBytes(attrsAbs)?.equals(wroteAttrs)) {
				if (originalAttrs === undefined) fs.rmSync(attrsAbs, { force: true });
				else fs.writeFileSync(attrsAbs, originalAttrs);
			}
		} catch {
			/* keep the original error */
		}
		throw e;
	}
	// Post-commit and best-effort: HEAD and the index already hold LF, so a failure here only leaves
	// worktree bytes for the next checkout to normalize and must not fail the caller's write.
	try {
		yield* checkoutLfWorktree(home);
	} catch {
		/* eol=lf pins every later checkout, and HEAD and the index already hold LF */
	}
}

/** Baseline commit first: afterwards HEAD always exists, so even the first write has something to roll back to. */
export function ensureRepo(home: string, hooks?: EolMigrationHooks): void {
	if (fs.existsSync(path.join(home, ".git"))) {
		// Repos predating eol=lf migrate opportunistically here and, failing that,
		// under the lock in applyBatch. Never migrate without the lock: if another
		// process (or this one, via fileHashes inside a batch) holds it, defer.
		if (needsEolMigration(home)) {
			const lock = tryAcquireLockSync(home);
			if (lock) {
				try {
					runMigrationSync(migrateLineEndings(home, hooks));
				} catch {
					/* deferred: the next write retries under its lock */
				} finally {
					releaseLock(home, lock.token);
				}
			}
		}
		return;
	}
	runMigrationSync(initializeRepo(home));
}

function* initializeRepo(home: string): Migration<void> {
	fs.mkdirSync(path.join(home, "global"), { recursive: true });
	yield* migrationGit(home, ["-c", "init.defaultBranch=main", "init", "-q"]);
	fs.writeFileSync(
		path.join(home, "global", "rules.md"),
		serializeRules({ description: "Global memory rules", all: [], coding: [], review: [] }),
	);
	// eol=lf pins worktree bytes to LF even when the user's core.autocrlf=true (the Git for
	// Windows default): serializeRules emits LF and fileHashes hashes raw bytes, so a checkout
	// or rollback (reset --hard) flipping files to CRLF would change hashes and dirty the tree.
	fs.writeFileSync(path.join(home, ".gitattributes"), GITATTRIBUTES);
	fs.writeFileSync(path.join(home, ".gitignore"), ".obsidian/\n.trash/\n");
	yield* migrationGit(home, ["add", "--", "global/rules.md", ".gitattributes", ".gitignore"]);
	yield* migrationGit(home, ["commit", "-qm", "xiegent-memory: init"]);
}

// ---------------------------------------------------------------- project meta & legacy migration

export interface ProjectMeta {
	remote: string | null;
	commonDir: string | null;
	created: string;
}

function readProjectMeta(dir: string): ProjectMeta | undefined {
	try {
		const v = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")) as Partial<ProjectMeta>;
		if (!v || typeof v !== "object") return undefined;
		return {
			remote: typeof v.remote === "string" ? v.remote : null,
			commonDir: typeof v.commonDir === "string" ? v.commonDir : null,
			created: typeof v.created === "string" ? v.created : "",
		};
	} catch {
		return undefined;
	}
}

function projectMetaText(identity: ProjectIdentity, created: string): string {
	const meta: ProjectMeta = { remote: identity.remote, commonDir: identity.commonDir, created };
	return `${JSON.stringify(meta, null, 2)}\n`;
}

interface LegacyProject {
	name: string;
	dir: string;
	sha8: string;
	age: number;
	meta?: ProjectMeta;
}

/** The old (pre-identity) hash: first 8 hex of sha256 of the exact path string the old projectId hashed (`git rev-parse --show-toplevel` output, else `path.resolve(cwd)`). */
export function legacySha8(p: string): string {
	return crypto.createHash("sha256").update(p).digest("hex").slice(0, 8);
}

/**
 * Every string under which the old scheme could have hashed this same checkout
 * path: as given, slash-normalized both ways, and its WSL/Windows twin
 * (`C:\\x\\y` / `C:/x/y` <-> `/mnt/c/x/y`), with either drive-letter case.
 */
export function pathVariants(p: string): string[] {
	const out = new Set<string>([p]);
	const fwd = p.replace(/\\/g, "/");
	out.add(fwd);
	const win = fwd.match(/^([A-Za-z]):\/(.*)$/);
	if (win) {
		for (const d of [win[1].toUpperCase(), win[1].toLowerCase()]) {
			out.add(`${d}:/${win[2]}`);
			out.add(`${d}:\\${win[2].replace(/\//g, "\\")}`);
		}
		out.add(`/mnt/${win[1].toLowerCase()}/${win[2]}`);
	}
	const mnt = fwd.match(/^\/mnt\/([A-Za-z])\/(.*)$/);
	if (mnt) {
		for (const d of [mnt[1].toUpperCase(), mnt[1].toLowerCase()]) {
			out.add(`${d}:/${mnt[2]}`);
			out.add(`${d}:\\${mnt[2].replace(/\//g, "\\")}`);
		}
	}
	return [...out];
}

/** Every worktree path of the repo at cwd (the main worktree first), from `git worktree list --porcelain`. */
function worktreePaths(porcelain: string | undefined): string[] {
	if (!porcelain) return [];
	return porcelain
		.split("\n")
		.filter((l) => l.startsWith("worktree "))
		.map((l) => l.slice("worktree ".length).trim())
		.filter(Boolean);
}

/**
 * Old-scheme hashes of every path tied to this repo: the current toplevel
 * (else, outside git, the resolved cwd the old code hashed), every worktree
 * path of this repo, and the WSL/Windows twin of each.
 */
function provenLegacyHashes(cwd: string): Set<string> {
	const top = gitInCwd(cwd, ["rev-parse", "--show-toplevel"]);
	return legacyHashesFor(cwd, top, gitInCwd(cwd, ["worktree", "list", "--porcelain"]));
}

/** provenLegacyHashes() without blocking the event loop. */
async function provenLegacyHashesAsync(cwd: string): Promise<Set<string>> {
	const top = await gitInCwdAsync(cwd, ["rev-parse", "--show-toplevel"]);
	return legacyHashesFor(cwd, top, await gitInCwdAsync(cwd, ["worktree", "list", "--porcelain"]));
}

function legacyHashesFor(cwd: string, top: string | undefined, worktreeList: string | undefined): Set<string> {
	const paths = new Set<string>();
	paths.add(top ?? path.resolve(cwd));
	for (const p of worktreePaths(worktreeList)) paths.add(p);
	const hashes = new Set<string>();
	for (const p of paths) for (const v of pathVariants(p)) hashes.add(legacySha8(v));
	return hashes;
}

/** Same-slug dirs from the old per-checkout-path ids, oldest first. Provenance is decided by classifyLegacyProjects. */
function sameSlugLegacyProjects(home: string, identity: ProjectIdentity): LegacyProject[] {
	const projectsDir = path.join(home, "projects");
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(projectsDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: LegacyProject[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name === "_merged" || entry.name === identity.id) continue;
		const m = entry.name.match(/^(.*)-([0-9a-f]{8})$/);
		if (!m || m[1] !== identity.slug) continue;
		const dir = path.join(projectsDir, entry.name);
		const meta = readProjectMeta(dir);
		let age = meta?.created ? Date.parse(meta.created) : Number.NaN;
		if (Number.isNaN(age)) {
			try {
				age = fs.statSync(dir).mtimeMs;
			} catch {
				age = 0;
			}
		}
		out.push({ name: entry.name, dir, sha8: m[2], age, meta });
	}
	return out.sort((a, b) => a.age - b.age || a.name.localeCompare(b.name));
}

/**
 * Splits same-slug legacy dirs by provenance. Proven: meta.json names the same
 * normalized remote, or the dir's sha8 is the old path hash of a path tied to
 * this repo (provenLegacyHashes). A dir whose meta.json names a *different*
 * remote is proven to be another repo: it is neither merged nor reported.
 * Everything else is unproven: never auto-merged, only surfaced for
 * `/memory-merge`.
 */
function classifyLegacyProjects(home: string, identity: ProjectIdentity, cwd: string): { proven: LegacyProject[]; unproven: LegacyProject[] } {
	// The readdir is cheap; provenLegacyHashes spawns git, so it runs only when a same-slug dir exists.
	const legacies = sameSlugLegacyProjects(home, identity);
	if (legacies.length === 0) return { proven: [], unproven: [] };
	return classifyLegacyProjectsBy(legacies, identity, provenLegacyHashes(cwd));
}

function classifyLegacyProjectsBy(
	legacies: LegacyProject[],
	identity: ProjectIdentity,
	hashes: Set<string>,
): { proven: LegacyProject[]; unproven: LegacyProject[] } {
	const proven: LegacyProject[] = [];
	const unproven: LegacyProject[] = [];
	for (const legacy of legacies) {
		const metaRemote = legacy.meta ? normalizeRemote(legacy.meta.remote) : null;
		if (metaRemote && identity.remote && metaRemote !== identity.remote) continue;
		const byMeta = metaRemote !== null && metaRemote === identity.remote;
		if (byMeta || hashes.has(legacy.sha8)) proven.push(legacy);
		else unproven.push(legacy);
	}
	return { proven, unproven };
}

/** Names of same-slug legacy dirs that are not proven to be the repo at cwd (never auto-merged; see classifyLegacyProjects). */
export function unmergedLegacyProjects(home: string, cwd: string): string[] {
	return classifyLegacyProjects(home, projectIdentity(cwd), cwd).unproven.map((l) => l.name);
}

/** The one-time per-session line naming unproven legacy dirs for the repo at cwd, or undefined when there are none. */
export function unmergedLegacyNotice(home: string, cwd: string): string | undefined {
	const names = unmergedLegacyProjects(home, cwd);
	if (names.length === 0) return undefined;
	return `xiegent-memory: ${names.length} unmerged legacy dirs look like this project: ${names.join(", ")}. If they are the same repo, run /memory-merge <name>`;
}

/** Lowercased note names: on a case-insensitive FS (Windows, default macOS) `x.md` and `X.md` are one file. */
function existingNoteNames(dir: string): Set<string> {
	try {
		return new Set(fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.toLowerCase()));
	} catch {
		return new Set();
	}
}

interface NoteCopy {
	from: string;
	to: string;
}

/** One file mergeLegacyProjects writes: the bytes it wrote, and the bytes (or nothing) that were there before. */
interface MergeWrite {
	/** memory-repo-relative path, as git sees it */
	rel: string;
	abs: string;
	bytes: Buffer;
	original: Buffer | undefined;
	/** False until the write finishes, so a mid-write failure (ENOSPC) is still undone. */
	completed: boolean;
}

/** One `fs.renameSync` of a legacy dir under projects/_merged/. */
interface MergeRename {
	from: string;
	to: string;
}

/**
 * Plans copies of one notes dir; a name clash keeps both, the incoming one suffixed `-from-<oldsha8>`.
 * Only regular files are copied: a symlink is skipped, never followed, so a link planted in the
 * store cannot pull a file from outside it into a commit.
 */
function planNoteCopies(fromDir: string, toDir: string, sha8: string, taken: Set<string>, plan: NoteCopy[]): void {
	let files: string[];
	try {
		files = fs.readdirSync(fromDir).filter((f) => f.endsWith(".md")).sort();
	} catch {
		return;
	}
	for (const file of files) {
		const from = path.join(fromDir, file);
		try {
			if (!fs.lstatSync(from).isFile()) continue;
		} catch {
			continue;
		}
		let dest = file;
		// Compared lowercased on every FS: on a case-sensitive one the suffix is merely harmless.
		if (taken.has(dest.toLowerCase())) {
			const base = file.slice(0, -3);
			dest = `${base}-from-${sha8}.md`;
			let n = 2;
			while (taken.has(dest.toLowerCase())) {
				dest = `${base}-from-${sha8}-${n}.md`;
				n++;
			}
		}
		taken.add(dest.toLowerCase());
		plan.push({ from, to: path.join(toDir, dest) });
	}
}

/**
 * What a renamed-repo copy writes, read from the source under the store lock
 * (copyRenamedProject): the source rules.md bytes, if any, and each regular
 * note's bytes with the name it gets in this project.
 */
interface CopyPlan {
	rules?: Buffer;
	notes: { to: string; bytes: Buffer }[];
}

/**
 * Merges the given legacy per-checkout dirs into the identity dir in ONE
 * commit: rules merged per section (oldest first, exact duplicates dropped,
 * the existing identity dir's lines last), notes copied (clashes keep both),
 * meta.json written, old dirs moved under projects/_merged/. The caller must
 * hold the lock on a clean tree. Returns false when there was nothing to
 * merge; idempotent because merged dirs no longer sit directly under
 * projects/.
 *
 * With `copy` (the renamed-repo copy, mergeLegacyProjectByName's
 * copyFromRenamed) the one old dir stays where it is and is not read again:
 * the plan's bytes are written as they are, each rules.md or note with an
 * exclusive create, so a file that exists by then fails the copy and rolls it
 * back instead of being overwritten; this project's own rules.md is never read
 * or written. `marker` (already validated) leads the commit message.
 */
type MergeLegacyOutcome =
	| { ok: true; merged: boolean }
	| { ok: false; error: unknown; staged: string[]; undoWorktree: () => { leftAlone: string[]; rollbackFailed: string[] } };

function* mergeLegacyProjectsCore(
	home: string,
	identity: ProjectIdentity,
	legacies: LegacyProject[],
	opts: { copy?: CopyPlan; marker?: string; fsOps?: MergeLegacyFsOps } = {},
): Migration<MergeLegacyOutcome> {
	if (legacies.length === 0) return { ok: true, merged: false };
	const copyPlan = opts.copy;
	const keepSources = copyPlan !== undefined;
	if (keepSources && legacies.length !== 1) throw new Error("xiegent-memory: a copy takes exactly one source dir");
	assertSafeTargetTree(home, identity.id);
	const projectsDir = path.join(home, "projects");
	const newDir = path.join(projectsDir, identity.id);
	let anyRules = false;
	const readDoc = (dir: string): RulesDoc | undefined => {
		try {
			const doc = parseRules(fs.readFileSync(path.join(dir, "rules.md"), "utf8"));
			anyRules = true;
			return doc;
		} catch {
			return undefined;
		}
	};
	const docs: RulesDoc[] = [];
	if (copyPlan) {
		// Parsed only for the cap: the bytes themselves are written unchanged.
		if (copyPlan.rules) docs.push(parseRules(copyPlan.rules.toString("utf8")));
	} else {
		for (const legacy of legacies) {
			const doc = readDoc(legacy.dir);
			if (doc) docs.push(doc);
		}
	}
	// A copy never rewrites this project's own rules.md, so only the source counts (also for the cap).
	const existing = keepSources ? undefined : readDoc(newDir);
	if (existing) docs.push(existing);
	const merged: RulesDoc = {
		description: existing?.description || docs.find((d) => d.description)?.description || "Project memory rules",
		all: [],
		coding: [],
		review: [],
	};
	for (const section of ["all", "coding", "review"] as RulesSectionName[]) {
		const seen = new Set<string>();
		for (const doc of docs) {
			for (const item of doc[section]) {
				if (seen.has(item)) continue;
				seen.add(item);
				merged[section].push(item);
			}
		}
	}
	checkCap(merged);
	const copies: NoteCopy[] = [];
	if (!copyPlan) {
		const taken = existingNoteNames(path.join(newDir, "notes"));
		const takenArchive = existingNoteNames(path.join(newDir, "notes", "archive"));
		for (const legacy of legacies) {
			planNoteCopies(path.join(legacy.dir, "notes"), path.join(newDir, "notes"), legacy.sha8, taken, copies);
			planNoteCopies(path.join(legacy.dir, "notes", "archive"), path.join(newDir, "notes", "archive"), legacy.sha8, takenArchive, copies);
		}
	}
	const existingMeta = readProjectMeta(newDir);
	const mergedDir = path.join(projectsDir, "_merged");
	const repoRel = (abs: string): string => path.relative(home, abs).split(path.sep).join("/");
	// Everything this merge changes, recorded before it changes it, so the rollback can undo
	// exactly this and nothing else: edits landing outside the merge (hand edits, other tools)
	// are never touched, whenever they land.
	const written: MergeWrite[] = [];
	const renames: MergeRename[] = [];
	const createdDirs: string[] = []; // undo removes them deepest first
	const staged: string[] = []; // only this merge's own paths
	const makeDirs = (dir: string): string => makeSafeDirs(home, dir, createdDirs);
	const createFile = opts.fsOps?.createFileSync ?? ((abs: string, bytes: Buffer) => fs.writeFileSync(abs, bytes, { flag: "wx" }));
	const undoRead = opts.fsOps?.readFileSync ?? ((abs: string) => fs.readFileSync(abs));
	const undoRm = opts.fsOps?.rmSync ?? ((abs: string) => fs.rmSync(abs, { force: true }));
	const undoWrite = opts.fsOps?.writeFileSync ?? ((abs: string, bytes: Buffer) => fs.writeFileSync(abs, bytes));
	/** Writes via a same-directory temp file opened with wx then renameSync: never follows links or hardlinks. */
	const write = (abs: string, bytes: Buffer): void => {
		const existing = readRegularFile(abs);
		if (existing.kind === "other") {
			throw new Error(`xiegent-memory: refusing to write: ${repoRel(abs)} is not a regular file`);
		}
		const rel = repoRel(abs);
		const original = existing.kind === "file" ? existing.bytes : undefined;
		const dir = path.dirname(abs);
		makeDirs(dir);
		const tmp = path.join(dir, `.${path.basename(abs)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
		fs.writeFileSync(tmp, bytes, { flag: "wx" });
		const entry: MergeWrite = { rel, abs, bytes, original, completed: false };
		try {
			const pre = lstatIdIfAny(abs);
			if (pre && (pre.isSymbolicLink() || !pre.isFile())) {
				throw new Error(`xiegent-memory: refusing to write: ${repoRel(abs)} is not a regular file`);
			}
			written.push(entry);
			staged.push(rel);
			fs.renameSync(tmp, abs);
			entry.completed = true;
		} catch (err) {
			try {
				fs.rmSync(tmp, { force: true });
			} catch {
				/* best effort temp cleanup */
			}
			throw err;
		}
	};
	/** Creates a new file; one that exists already (EEXIST) is never touched and fails the whole copy. */
	const create = (abs: string, bytes: Buffer): void => {
		const rel = repoRel(abs);
		makeDirs(path.dirname(abs));
		const entry: MergeWrite = { rel, abs, bytes, original: undefined, completed: false };
		written.push(entry);
		staged.push(rel);
		try {
			createFile(abs, bytes);
			entry.completed = true;
		} catch (err: unknown) {
			if ((err as NodeJS.ErrnoException).code === "EEXIST") {
				// File already existed before we touched it: never undo someone else's file.
				written.pop();
				staged.pop();
			}
			throw err;
		}
	};
	/** Undoes only worktree changes (index reset runs separately after any timeout cleanup settles). */
	const undoWorktree = (): { leftAlone: string[]; rollbackFailed: string[] } => {
		const leftAlone: string[] = [];
		const rollbackFailed: string[] = [];
		for (const r of [...renames].reverse()) {
			try {
				if (fs.existsSync(r.to) && !fs.existsSync(r.from)) fs.renameSync(r.to, r.from);
			} catch {
				/* best effort: the original error is what gets reported */
			}
		}
		for (const w of written) {
			try {
				let st: fs.BigIntStats | undefined;
				try {
					st = fs.lstatSync(w.abs, { bigint: true });
				} catch (statErr: unknown) {
					const code = (statErr as NodeJS.ErrnoException).code;
					if (code === "ENOENT" || code === "ENOTDIR") st = undefined;
					else throw statErr;
				}
				if (!st) {
					if (w.original !== undefined) leftAlone.push(w.rel);
					continue;
				}
				if (st.isSymbolicLink() || !st.isFile()) {
					leftAlone.push(w.rel);
					continue;
				}
				if (!w.completed) {
					// Write failed midway (e.g. ENOSPC): undo the partial file directly.
					if (w.original === undefined) undoRm(w.abs);
					else undoWrite(w.abs, w.original);
					continue;
				}
				let current: Buffer | undefined;
				try {
					current = undoRead(w.abs);
				} catch (readErr: unknown) {
					const code = (readErr as NodeJS.ErrnoException).code;
					if (code === "ENOENT" || code === "ENOTDIR") current = undefined;
					else throw readErr;
				}
				if (current === undefined) {
					if (w.original !== undefined) leftAlone.push(w.rel);
					continue;
				}
				if (current.equals(w.bytes)) {
					// Still exactly what the merge wrote: put back what was there before it.
					if (w.original === undefined) undoRm(w.abs);
					else undoWrite(w.abs, w.original);
					continue;
				}
				// Changed since the merge wrote it: someone else's, so leave it.
				leftAlone.push(w.rel);
			} catch {
				rollbackFailed.push(w.rel);
			}
		}
		// Deepest first across every makeDirs call: notes/archive (made after notes/) must go before notes/.
		for (const dir of [...createdDirs].sort((a, b) => b.length - a.length)) {
			try {
				fs.rmdirSync(dir);
			} catch {
				/* not empty (someone else's files) or already gone */
			}
		}
		return { leftAlone, rollbackFailed };
	};
	try {
		makeDirs(path.join(newDir, "notes"));
		if (copyPlan) {
			// Byte for byte, as read under the lock; the create fails if this project has a rules.md by now.
			if (copyPlan.rules) create(path.join(newDir, "rules.md"), copyPlan.rules);
			for (const note of copyPlan.notes) {
				makeDirs(path.dirname(note.to));
				create(note.to, note.bytes);
			}
		} else if (anyRules) {
			write(path.join(newDir, "rules.md"), Buffer.from(serializeRules(merged), "utf8"));
		}
		for (const copy of copies) {
			makeDirs(path.dirname(copy.to));
			write(copy.to, fs.readFileSync(copy.from));
		}
		write(path.join(newDir, "meta.json"), Buffer.from(projectMetaText(identity, existingMeta?.created || new Date().toISOString()), "utf8"));
		if (!keepSources) {
			makeDirs(mergedDir);
			for (const legacy of legacies) {
				let dest = path.join(mergedDir, legacy.name);
				let n = 2;
				while (fs.existsSync(dest)) {
					dest = path.join(mergedDir, `${legacy.name}-${n}`);
					n++;
				}
				fs.renameSync(legacy.dir, dest);
				renames.push({ from: legacy.dir, to: dest });
				staged.push(repoRel(legacy.dir), repoRel(dest));
			}
		}
		// A renamed legacy dir is gone from the worktree; git still needs its path to record the
		// deletion, but only accepts it when the index knows the path, so ask once.
		const gone = staged.filter((rel) => !fs.existsSync(path.join(home, rel)));
		const listed = gone.length > 0 ? (yield* migrationGit(home, ["ls-files", "-z", "--", ...gone])).split("\0").filter(Boolean) : [];
		const toAdd = staged.filter((rel) => fs.existsSync(path.join(home, rel)) || listed.some((f) => f === rel || f.startsWith(`${rel}/`)));
		if (toAdd.length > 0) yield* migrationGit(home, ["add", "-A", "--", ...toAdd]);
		// Explicit paths again: an index entry someone else staged is not part of this merge commit.
		const own = [...new Set([...toAdd, ...gone])];
		if (own.length > 0 && (yield* migrationGit(home, ["status", "--porcelain", "--", ...own]))) {
			const message = keepSources
				? `xiegent-memory: copy project memory from ${legacies.map((l) => l.name).join(", ")} into ${identity.id} (renamed repo; source kept)`
				: `xiegent-memory: merge legacy project memory into ${identity.id}`;
			yield* migrationGit(home, ["commit", "-qm", opts.marker ? `${opts.marker} ${message}` : message, "--", ...own]);
		}
	} catch (e: unknown) {
		return { ok: false, error: e, staged: [...staged], undoWorktree };
	}
	return { ok: true, merged: true };
}

function* finishMergeLegacyRollback(home: string, outcome: Extract<MergeLegacyOutcome, { ok: false }>, skipIndexReset: boolean): Migration<never> {
	if (!skipIndexReset && outcome.staged.length > 0 && fs.existsSync(path.join(home, ".git"))) {
		try {
			yield* migrationGit(home, ["reset", "-q", "--", ...outcome.staged]); // index only: never touches the worktree
		} catch {
			/* keep undoing: restoring the worktree matters more than a clean index */
		}
	}
	const { leftAlone, rollbackFailed } = outcome.undoWorktree();
	const notes: string[] = [];
	if (leftAlone.length > 0) notes.push(`left as is (changed outside the merge): ${leftAlone.join(", ")}`);
	if (rollbackFailed.length > 0) notes.push(`rollback failed: ${rollbackFailed.join(", ")}`);
	if (notes.length > 0) {
		const msg = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
		throw new Error(`${msg}; ${notes.join("; ")}`, { cause: outcome.error });
	}
	throw outcome.error;
}

async function mergeLegacyProjectsAsync(
	home: string,
	identity: ProjectIdentity,
	legacies: LegacyProject[],
	opts: { copy?: CopyPlan; marker?: string; fsOps?: MergeLegacyFsOps } = {},
): Promise<boolean> {
	const steps = mergeLegacyProjectsCore(home, identity, legacies, opts);
	const outcome = await runMigration(steps);
	if (outcome.ok) return outcome.merged;
	await settleGitTimeoutCleanups();
	return runMigration(finishMergeLegacyRollback(home, outcome, false));
}

function mergeLegacyProjectsSync(
	home: string,
	identity: ProjectIdentity,
	legacies: LegacyProject[],
	onDeferredReset?: (staged: string[]) => void,
): boolean {
	const outcome = runMigrationSync(mergeLegacyProjectsCore(home, identity, legacies));
	if (outcome.ok) return outcome.merged;
	const deferReset = pendingGitCleanups.size > 0 && onDeferredReset !== undefined;
	if (deferReset) onDeferredReset(outcome.staged);
	return runMigrationSync(finishMergeLegacyRollback(home, outcome, deferReset));
}

/** Auto-migration merges only legacy dirs proven to be this repo; unproven ones stay for `/memory-merge`. */
async function migrateLegacyProjectsAsync(home: string, identity: ProjectIdentity, cwd: string): Promise<boolean> {
	const legacies = sameSlugLegacyProjects(home, identity);
	if (legacies.length === 0) return false;
	return mergeLegacyProjectsAsync(home, identity, classifyLegacyProjectsBy(legacies, identity, await provenLegacyHashesAsync(cwd)).proven);
}

function migrateLegacyProjectsSync(
	home: string,
	identity: ProjectIdentity,
	cwd: string,
	onDeferredReset?: (staged: string[]) => void,
): boolean {
	return mergeLegacyProjectsSync(home, identity, classifyLegacyProjects(home, identity, cwd).proven, onDeferredReset);
}

export interface MergeLegacyResult {
	merged: string;
	into: string;
	commit: string;
	/** "merge": the dir moved under projects/_merged/. "copy" (copyFromRenamed): copied, the dir left in place. */
	mode: "merge" | "copy";
}

export interface MergeLegacyFsOps {
	readFileSync?: (abs: string) => Buffer;
	rmSync?: (abs: string) => void;
	writeFileSync?: (abs: string, data: Buffer) => void;
	createFileSync?: (abs: string, data: Buffer) => void;
}

export interface MergeLegacyOptions {
	/**
	 * The repo's old name (its slug) when the repo was renamed, e.g. "xiegent" for xiegent -> xiegent-pi.
	 * Switches to copy mode (copyRenamedProject): the old `<copyFromRenamed>-<sha8>` dir is copied, not moved.
	 */
	copyFromRenamed?: string;
	/** A `[tag]` (letters, digits, `.`, `_`, `-`) put at the front of the commit message, so the commit can be found later. */
	marker?: string;
	/** Test seam for rollback and write I/O failures. */
	fsOps?: MergeLegacyFsOps;
}

const COMMIT_MARKER = /^\[[A-Za-z0-9._-]{1,60}\]$/;

/**
 * Merges ONE legacy dir into the project at cwd on explicit user request
 * (`/memory-merge <dirname>`), proven or not. Refuses unless the name is a
 * `<slug>-<sha8>` dir directly under projects/ whose slug is this project's.
 * One commit, under the store lock, like every other write. With
 * `copyFromRenamed` it copies instead (copyRenamedProject).
 */
export async function mergeLegacyProjectByName(home: string, cwd: string, dirname: string, opts: MergeLegacyOptions = {}): Promise<MergeLegacyResult> {
	if (opts.marker !== undefined && !COMMIT_MARKER.test(opts.marker)) {
		throw new Error(`xiegent-memory: refusing to write: the marker ${JSON.stringify(opts.marker)} must look like [tag] (letters, digits, . _ -)`);
	}
	if (opts.copyFromRenamed !== undefined) return copyRenamedProject(home, cwd, dirname, opts.copyFromRenamed, opts.marker, opts.fsOps);
	ensureRepo(home);
	const identity = projectIdentity(cwd);
	const name = dirname.trim();
	const m = name.match(/^(.*)-([0-9a-f]{8})$/);
	if (!m || name.includes("/") || name.includes("\\") || name === identity.id || m[1] !== identity.slug) {
		throw new Error(
			`xiegent-memory: refusing to merge ${JSON.stringify(dirname)} into ${identity.id}: the name must be a ${identity.slug}-<sha8> legacy dir of this project`,
		);
	}
	const { lock, endTurn } = await acquireWriteLock(home);
	let headBefore = "";
	let committedHead: string | undefined;
	try {
		headBefore = git(home, ["rev-parse", "HEAD"]);
		assertSafeTargetTree(home, identity.id);
		await runMigration(migrateLineEndings(home));
		await commitPendingChanges(home);
		const dir = path.join(home, "projects", name);
		let stat: fs.Stats;
		try {
			stat = fs.statSync(dir);
		} catch {
			const hint = fs.existsSync(path.join(home, "projects", "_merged", name)) ? " (already merged)" : "";
			throw new Error(`xiegent-memory: refusing to merge ${JSON.stringify(dirname)}: no such legacy dir under projects/${hint}`);
		}
		if (!stat.isDirectory()) {
			throw new Error(`xiegent-memory: refusing to merge ${JSON.stringify(dirname)}: not a directory`);
		}
		const legacy: LegacyProject = { name, dir, sha8: m[2], age: stat.mtimeMs, meta: readProjectMeta(dir) };
		if (!(await mergeLegacyProjectsAsync(home, identity, [legacy], { marker: opts.marker, fsOps: opts.fsOps }))) {
			throw new Error(`xiegent-memory: refusing to merge ${JSON.stringify(dirname)}: nothing to merge`);
		}
		committedHead = git(home, ["rev-parse", "HEAD"]);
		return { merged: name, into: identity.id, commit: committedHead, mode: "merge" };
	} finally {
		await settleGitTimeoutCleanups();
		releaseLock(home, lock.token);
		endTurn();
		if (committedHead !== undefined && committedHead !== headBefore) notifyAfterCommit(home);
	}
}

/** lstat without throwing: undefined when the path does not exist. */
function lstatIfAny(abs: string): fs.Stats | undefined {
	try {
		return fs.lstatSync(abs);
	} catch {
		return undefined;
	}
}

/** lstat with 64-bit ids (exact file identity on Windows too); undefined when the path does not exist. */
function lstatIdIfAny(abs: string): fs.BigIntStats | undefined {
	try {
		return fs.lstatSync(abs, { bigint: true });
	} catch {
		return undefined;
	}
}

const sameFile = (a: fs.BigIntStats | undefined, b: fs.BigIntStats | undefined): boolean =>
	a !== undefined && b !== undefined && a.ino === b.ino && a.dev === b.dev;

// Never follow a link at open where the OS can say so (POSIX), and never block on a FIFO.
const OPEN_READ_NO_FOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/**
 * Reads a file only when it is a regular file, never through a link: "missing",
 * "other" (a link, a folder, anything else), or its bytes. The open file is
 * checked to be the very file the lstat saw, so a swap between the two fails
 * instead of reading what a link points at.
 */
function readRegularFile(abs: string): { kind: "missing" } | { kind: "other" } | { kind: "file"; bytes: Buffer } {
	const before = lstatIdIfAny(abs);
	if (!before) return { kind: "missing" };
	if (!before.isFile()) return { kind: "other" };
	const fd = fs.openSync(abs, OPEN_READ_NO_FOLLOW);
	try {
		const opened = fs.fstatSync(fd, { bigint: true });
		if (!opened.isFile() || !sameFile(opened, before)) throw new ChangedWhileReading();
		return { kind: "file", bytes: fs.readFileSync(fd) };
	} finally {
		fs.closeSync(fd);
	}
}

class ChangedWhileReading extends Error {}

/** A dir name or slug that cannot leave projects/: no separators, `..`, leading dot, or control characters. */
function plainName(s: string): boolean {
	return s !== "" && !s.includes("/") && !s.includes("\\") && !s.includes("..") && !s.startsWith(".") && ![...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
}

function isInsideRealDir(parentReal: string, childReal: string): boolean {
	const rel = path.relative(parentReal, childReal);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function assertPlainTargetDir(abs: string, insideReal: string, label: string): string | undefined {
	const st = lstatIdIfAny(abs);
	if (!st) return undefined;
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new Error(`xiegent-memory: refusing to write: ${label} is not a plain directory`);
	}
	const real = fs.realpathSync(abs);
	if (!isInsideRealDir(insideReal, real)) {
		throw new Error(`xiegent-memory: refusing to write: ${label} resolves outside the store`);
	}
	return real;
}

/**
 * Shared step-by-step directory creator used by copy, merge, applyBatch, and updateLedger.
 * Verifies every existing component with lstat and realpath inside the store before creating or descending.
 */
function makeSafeDirs(home: string, dir: string, createdDirs?: string[]): string {
	const homeReal = fs.realpathSync(home);
	const rel = path.relative(home, dir);
	if (rel === "") return homeReal;
	if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
		throw new Error(`xiegent-memory: refusing to write: target directory ${JSON.stringify(rel)} leaves the store`);
	}
	const parts = rel.split(path.sep).filter(Boolean);
	let cur = home;
	let parentReal = homeReal;
	for (const part of parts) {
		if (!isSafePathComponent(part)) {
			throw new Error(`xiegent-memory: refusing to write: path component ${JSON.stringify(part)} is not safe`);
		}
		cur = path.join(cur, part);
		const st = lstatIdIfAny(cur);
		if (!st) {
			fs.mkdirSync(cur);
			createdDirs?.push(cur);
		} else if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new Error(`xiegent-memory: refusing to write: ${path.relative(home, cur).split(path.sep).join("/")} is not a plain directory`);
		}
		const curReal = fs.realpathSync(cur);
		if (!isInsideRealDir(parentReal, curReal)) {
			throw new Error(`xiegent-memory: refusing to write: ${path.relative(home, cur).split(path.sep).join("/")} resolves outside the store`);
		}
		parentReal = curReal;
	}
	return parentReal;
}

/** Ensures every existing parent dir and file along a store-relative path is real and stays inside the store. */
function assertSafeScopeRel(home: string, rel: string, opts: { allowNonDirParentFile?: boolean } = {}): void {
	const parts = rel.split("/");
	if (parts.length === 0 || parts.some((p) => !isSafePathComponent(p))) {
		throw new Error(`xiegent-memory: refusing to write: path ${JSON.stringify(rel)} leaves the store`);
	}
	let cur = home;
	let parentReal = fs.realpathSync(home);
	for (let i = 0; i < parts.length - 1; i++) {
		cur = path.join(cur, parts[i]);
		const st = lstatIdIfAny(cur);
		if (!st) return;
		if (st.isSymbolicLink()) {
			throw new Error(`xiegent-memory: refusing to write: ${parts.slice(0, i + 1).join("/")} is not a plain directory`);
		}
		if (!st.isDirectory()) {
			// A plain non-link file where a dir is expected is not a link escape; in applyBatch pre-check,
			// defer to makeSafeDirs inside the write try/catch so multi-file batches roll back cleanly.
			if (opts.allowNonDirParentFile && st.isFile()) return;
			throw new Error(`xiegent-memory: refusing to write: ${parts.slice(0, i + 1).join("/")} is not a plain directory`);
		}
		const nextReal = fs.realpathSync(cur);
		if (!isInsideRealDir(parentReal, nextReal)) {
			throw new Error(`xiegent-memory: refusing to write: ${parts.slice(0, i + 1).join("/")} resolves outside the store`);
		}
		parentReal = nextReal;
	}
	const fileAbs = path.join(cur, parts[parts.length - 1]);
	const st = lstatIdIfAny(fileAbs);
	if (st && (st.isSymbolicLink() || !st.isFile())) {
		throw new Error(`xiegent-memory: refusing to write: ${rel} is not a regular file`);
	}
}

interface AtomicWriteOpts {
	mode?: number;
	fsOps?: {
		writeFileSync?: (abs: string, data: string) => void;
		renameSync?: (from: string, to: string) => void;
	};
}

/** Atomically writes a regular file inside `home` via same-directory wx temp file + renameSync. */
function writeAtomicRegularFile(home: string, abs: string, bytes: Buffer, opts?: AtomicWriteOpts): void {
	const rel = path.relative(home, abs).split(path.sep).join("/");
	makeSafeDirs(home, path.dirname(abs));
	const existing = lstatIdIfAny(abs);
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
		throw new Error(`xiegent-memory: refusing to write: ${rel} is not a regular file`);
	}
	const dir = path.dirname(abs);
	const tmp = path.join(dir, `.${path.basename(abs)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
	try {
		if (opts?.fsOps?.writeFileSync) {
			opts.fsOps.writeFileSync(tmp, bytes.toString("utf8"));
		} else {
			fs.writeFileSync(tmp, bytes, { flag: "wx", ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) });
		}
		const pre = lstatIdIfAny(abs);
		if (pre && (pre.isSymbolicLink() || !pre.isFile())) {
			throw new Error(`xiegent-memory: refusing to write: ${rel} is not a regular file`);
		}
		const rename = opts?.fsOps?.renameSync ?? ((from: string, to: string) => fs.renameSync(from, to));
		rename(tmp, abs);
	} catch (err) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* best effort temp cleanup */
		}
		throw err;
	}
}

/** Ensures identity.id is a single safe path component and no existing target dir or key file is a link or escapes the store. */
function assertSafeTargetTree(home: string, id: string): void {
	if (!isSafePathComponent(id)) {
		throw new Error(`xiegent-memory: refusing to write: project id ${JSON.stringify(id)} is not a safe path component`);
	}
	const homeReal = fs.realpathSync(home);
	const projectsDir = path.join(home, "projects");
	const projectsReal = assertPlainTargetDir(projectsDir, homeReal, "projects/");
	if (!projectsReal) return;
	const target = path.join(projectsDir, id);
	const targetReal = assertPlainTargetDir(target, projectsReal, `projects/${id}`);
	if (!targetReal) return;
	for (const fileName of ["meta.json", "rules.md", "agreements.json"]) {
		const st = lstatIdIfAny(path.join(target, fileName));
		if (st && (st.isSymbolicLink() || !st.isFile())) {
			throw new Error(`xiegent-memory: refusing to write: projects/${id}/${fileName} is not a regular file`);
		}
	}
	const notesDir = path.join(target, "notes");
	const notesReal = assertPlainTargetDir(notesDir, targetReal, `projects/${id}/notes`);
	if (notesReal) {
		assertPlainTargetDir(path.join(notesDir, "archive"), notesReal, `projects/${id}/notes/archive`);
	}
	assertPlainTargetDir(path.join(target, "worklog"), targetReal, `projects/${id}/worklog`);
	assertPlainTargetDir(path.join(target, "raw"), targetReal, `projects/${id}/raw`);
	const wikiReal = assertPlainTargetDir(path.join(target, "wiki"), targetReal, `projects/${id}/wiki`);
	if (wikiReal) {
		for (const folder of WIKI_FOLDERS) {
			assertPlainTargetDir(path.join(target, "wiki", folder), wikiReal, `projects/${id}/wiki/${folder}`);
		}
	}
}

/**
 * mergeLegacyProjectByName's copy mode for a renamed repo. A repo published
 * under a new name (xiegent -> xiegent-pi) gets a new identity, so its rules
 * and notes stay under the old `<oldslug>-<sha8>` dir, which a merge refuses
 * (its slug differs) and would move away from the checkouts that still use
 * the old repo. This copies the dir's rules.md and notes/ (with
 * notes/archive) into the project at cwd, writes the project's meta.json, and
 * leaves the source dir as it was: one commit under the store lock.
 *
 * Refuses without copying anything: an old name that is not plain or is
 * this project's own name (that is a merge); a dir name that is not
 * `<copyFromRenamed>-<sha8>` or is not plain (separators, `..`, a leading
 * dot, control characters); a cwd without an origin remote (the new name is
 * known only from it); a missing source, a source whose meta.json names this
 * same remote (a merge), and a linked source dir, rules.md or notes dir; a
 * source with nothing to copy; a source that changes while it is being read;
 * and any file the copy would overwrite (this project's rules.md, or a note of
 * the same name): nothing is overwritten or merged, so a second run is
 * refused too.
 *
 * Everything about the source is read under the store lock, into one plan
 * that both the overwrite check and the writes use: a source changed while
 * the copy waited for the lock is seen as it is now, never as it was.
 */
async function copyRenamedProject(
	home: string,
	cwd: string,
	dirname: string,
	fromSlug: string,
	marker: string | undefined,
	fsOps?: MergeLegacyFsOps,
): Promise<MergeLegacyResult> {
	ensureRepo(home);
	const identity = projectIdentity(cwd);
	const name = dirname.trim();
	const oldSlug = fromSlug.trim();
	const refuse = (why: string): Error =>
		new Error(`xiegent-memory: refusing to copy ${JSON.stringify(dirname)} into ${identity.id}: ${why}`);
	if (!plainName(oldSlug)) throw refuse(`the old repo name ${JSON.stringify(fromSlug)} is not a plain name`);
	if (oldSlug === identity.slug) throw refuse(`the old repo name is this project's own name (${identity.slug}); use /memory-merge for a dir of the same repo`);
	const m = name.match(/^(.+)-([0-9a-f]{8})$/);
	if (!m || !plainName(name) || m[1] !== oldSlug) throw refuse(`the name must be a ${oldSlug}-<sha8> project dir directly under projects/`);
	if (!identity.remote) throw refuse("this checkout has no origin remote, so it is not a renamed repo");
	const dir = path.join(home, "projects", name);
	const target = path.join(home, "projects", identity.id);
	/** Checks and reads the source in one go: no await and no git call between a check and the read it guards. */
	const readSource = () => {
		const dirStat = lstatIdIfAny(dir);
		if (!dirStat) throw refuse("no such project dir under projects/");
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw refuse("not a plain directory");
		const meta = readProjectMeta(dir);
		const metaRemote = meta ? normalizeRemote(meta.remote) : null;
		const metaCanon = metaRemote ? canonicalRemote(metaRemote) : null;
		const idCanon = identity.remote ? canonicalRemote(identity.remote) : null;
		if (metaCanon !== null && idCanon !== null && metaCanon.toLowerCase() === idCanon.toLowerCase()) {
			throw refuse("its meta.json names this same remote; use /memory-merge");
		}
		const plan: CopyPlan = { notes: [] };
		const noteDirs: { sub: string; stat: fs.BigIntStats }[] = [];
		const noteNames: string[] = []; // relative to the project dir, for the overwrite check
		try {
			const rules = readRegularFile(path.join(dir, "rules.md"));
			if (rules.kind === "other") throw refuse("its rules.md is not a regular file");
			if (rules.kind === "file") plan.rules = rules.bytes;
			for (const sub of ["notes", path.join("notes", "archive")]) {
				const shown = sub.split(path.sep).join("/");
				const abs = path.join(dir, sub);
				const stat = lstatIdIfAny(abs);
				if (!stat) continue;
				if (stat.isSymbolicLink() || !stat.isDirectory()) throw refuse(`its ${shown} is not a plain directory`);
				noteDirs.push({ sub, stat });
				for (const file of fs.readdirSync(abs).filter((f) => f.endsWith(".md")).sort()) {
					const note = readRegularFile(path.join(abs, file));
					if (note.kind !== "file") continue; // a linked note is skipped, never followed
					plan.notes.push({ to: path.join(target, sub, file), bytes: note.bytes });
					noteNames.push(`${shown}/${file}`);
				}
			}
			// A dir swapped for a link while its files were read would have been read through the link.
			if (!sameFile(lstatIdIfAny(dir), dirStat) || noteDirs.some((d) => !sameFile(lstatIdIfAny(path.join(dir, d.sub)), d.stat))) {
				throw new ChangedWhileReading();
			}
		} catch (e: unknown) {
			if (e instanceof ChangedWhileReading) throw refuse("it changed while it was being read; run the copy again");
			throw e;
		}
		if (!plan.rules && plan.notes.length === 0) throw refuse("it has no rules.md and no notes to copy");
		return { dirStat, meta, plan, noteNames };
	};
	const { lock, endTurn } = await acquireWriteLock(home);
	let headBefore = "";
	let committedHead: string | undefined;
	try {
		headBefore = git(home, ["rev-parse", "HEAD"]);
		// Once before pending changes are committed, so a refused source or target link (a planted link
		// git would walk into) never reaches a commit; then again after, and that read is the one used.
		assertSafeTargetTree(home, identity.id);
		readSource();
		await runMigration(migrateLineEndings(home));
		await commitPendingChanges(home);
		assertSafeTargetTree(home, identity.id);
		const { dirStat, meta, plan, noteNames } = readSource();

		// Nothing the copy writes may already exist (the writes create exclusively, too).
		const clashes: string[] = [];
		if (plan.rules && lstatIfAny(path.join(target, "rules.md"))) clashes.push("rules.md");
		const taken = new Map<string, Set<string>>();
		for (const shownName of noteNames) {
			const cut = shownName.lastIndexOf("/");
			const sub = shownName.slice(0, cut);
			if (!taken.has(sub)) taken.set(sub, existingNoteNames(path.join(target, ...sub.split("/"))));
			if (taken.get(sub)?.has(shownName.slice(cut + 1).toLowerCase())) clashes.push(shownName);
		}
		if (clashes.length > 0) {
			const shown = clashes.slice(0, 5).join(", ") + (clashes.length > 5 ? `, and ${clashes.length - 5} more` : "");
			throw refuse(`${identity.id} already has ${shown}; nothing is overwritten`);
		}
		const headBeforeCopy = git(home, ["rev-parse", "HEAD"]);
		const legacy: LegacyProject = { name, dir, sha8: m[2], age: Number(dirStat.mtimeMs), meta };
		await mergeLegacyProjectsAsync(home, identity, [legacy], { copy: plan, marker, fsOps });
		committedHead = git(home, ["rev-parse", "HEAD"]);
		if (committedHead === headBeforeCopy) throw refuse("nothing to copy");
		return { merged: name, into: identity.id, commit: committedHead, mode: "copy" };
	} finally {
		await settleGitTimeoutCleanups();
		releaseLock(home, lock.token);
		endTurn();
		if (committedHead !== undefined && committedHead !== headBefore) notifyAfterCommit(home);
	}
}

/**
 * Session-start migration: merges the legacy per-checkout dirs proven to be
 * this repo before the session's first read, so their rules and notes are in
 * the very first <memory> block instead of appearing only after the first
 * write (prepareProject). Best-effort by design: no store yet, uncommitted
 * changes, a pending line-ending migration, or a lock held by another process
 * skip the migration and leave it to the next write. Never waits and never throws.
 */
export function migrateProvenLegacyProjects(home: string, cwd: string): boolean {
	try {
		const identity = projectIdentity(cwd);
		if (classifyLegacyProjects(home, identity, cwd).proven.length === 0) return false;
		if (!fs.existsSync(path.join(home, ".git"))) return false; // no store to migrate into yet
		// A pre-eol=lf repo must not migrate here: migrateLineEndings rewrites the whole tree and,
		// when its commit fails, its reset --hard discards hand edits. That migration is the write
		// path's job (ensureRepo/applyBatch); a session start leaves both to the next write.
		if (needsEolMigration(home)) return false;
		if (gitPathspec(home, ["status", "--porcelain", ...MEMORY_SCOPE_PATHSPEC])) return false; // dirty: the next write commits it and migrates
		const lock = tryAcquireLockSync(home); // non-blocking: a session start never waits on another process
		if (!lock) return false;
		let migrated = false;
		let headBefore = "";
		let headAfter = "";
		let deferredReset: string[] | undefined;
		const cleanupsBefore = new Set(pendingGitCleanups);
		try {
			// Re-check under the lock: an edit that landed between the check above and the lock makes the
			// tree dirty again, so the merge (which stages and commits projects/) is not run over it.
			if (gitPathspec(home, ["status", "--porcelain", ...MEMORY_SCOPE_PATHSPEC])) return false;
			headBefore = git(home, ["rev-parse", "HEAD"]);
			migrated = migrateLegacyProjectsSync(home, identity, cwd, (s) => {
				deferredReset = s;
			});
			if (migrated) headAfter = git(home, ["rev-parse", "HEAD"]);
			return migrated;
		} finally {
			const ownCleanups = [...pendingGitCleanups].filter((p) => !cleanupsBefore.has(p));
			if (ownCleanups.length > 0) {
				const toReset = deferredReset;
				const releaseJob: Promise<void> = Promise.allSettled(ownCleanups)
					.then(async () => {
						if (toReset && toReset.length > 0 && fs.existsSync(path.join(home, ".git"))) {
							try {
								// Asynchronous: an exit waits for this job, and its time limit needs the event loop (waitForMemoryWrites).
								await gitAsync(home, ["reset", "-q", "--", ...toReset]);
							} catch {
								/* best effort */
							}
						}
					})
					.finally(() => {
						releaseLock(home, lock.token);
						pendingGitCleanups.delete(releaseJob);
						pendingLockCleanups.delete(releaseJob);
					});
				pendingGitCleanups.add(releaseJob);
				pendingLockCleanups.add(releaseJob);
			} else {
				releaseLock(home, lock.token);
			}
			if (migrated && headAfter !== headBefore) notifyAfterCommit(home);
		}
	} catch {
		return false; // best-effort: reads keep today's behavior and the next write retries
	}
}

/**
 * Runs the legacy migration for one project. When no migration ran and the
 * project dir has no readable meta.json yet, returns the meta file to fold
 * into the caller's own write commit; otherwise undefined.
 */
async function prepareProject(home: string, identity: ProjectIdentity, cwd: string): Promise<{ rel: string; text: string } | undefined> {
	if (await migrateLegacyProjectsAsync(home, identity, cwd)) return undefined;
	const dir = path.join(home, "projects", identity.id);
	if (readProjectMeta(dir)) return undefined;
	return { rel: `projects/${identity.id}/meta.json`, text: projectMetaText(identity, new Date().toISOString()) };
}

// ---------------------------------------------------------------- pending changes

function uncommittedRefusal(home: string, dirty: string): Error {
	return new Error(
		`xiegent-memory: refusing to write; the memory store has uncommitted changes:\n${dirty || "(merge/rebase in progress)"}\nCommit or revert them first (git -C ${home} status)`,
	);
}

/** A merge or rebase is under way. The git dir is `<home>/.git`: every write holds the lock file inside that folder. */
function mergeOrRebaseInProgress(home: string): boolean {
	return ["MERGE_HEAD", "rebase-merge", "rebase-apply"].some((f) => fs.existsSync(path.join(home, ".git", f)));
}

/**
 * Uncommitted changes inside the store no longer refuse a write: they are
 * committed first (one commit, so the write itself stays a single clean
 * transaction). A merge/rebase in progress, unmerged paths, or a pending
 * line-ending migration (which rewrites the tree) still refuse. The caller
 * must hold the lock.
 */
interface PorcelainEntry {
	x: string;
	y: string;
	rel: string;
	origRel?: string;
}

/** The status codes of an unmerged path: DD, AU, UD, UA, DU, AA, UU. */
const isUnmerged = (e: PorcelainEntry): boolean => e.x === "U" || e.y === "U" || (e.x === e.y && (e.x === "A" || e.x === "D"));

const describePorcelain = (entries: PorcelainEntry[]): string =>
	entries.map((e) => `${e.x}${e.y} ${e.rel}${e.origRel ? ` -> ${e.origRel}` : ""}`).join("\n");

function parsePorcelainZ(raw: string): PorcelainEntry[] {
	const out: PorcelainEntry[] = [];
	const parts = raw.split("\0");
	for (let i = 0; i < parts.length; i++) {
		const rec = parts[i];
		if (rec.length < 4) continue;
		const x = rec[0];
		const y = rec[1];
		const rel = rec.slice(3);
		const origRel = x === "R" || x === "C" ? parts[++i] : undefined;
		out.push({ x, y, rel, origRel });
	}
	return out;
}

const OBSIDIAN_IGNORE_LINES = [".obsidian/", ".trash/"] as const;

/**
 * Ensures `.gitignore` ignores `.obsidian/` and `.trash/`; true when it rewrote the file.
 * Caller must hold the store lock (called by commitPendingChanges once no merge or rebase is under way).
 */
function ensureMemoryGitignore(home: string): boolean {
	assertSafeScopeRel(home, ".gitignore");
	const gitignoreAbs = path.join(home, ".gitignore");
	const existing = readRegularFile(gitignoreAbs);
	if (existing.kind === "other") {
		throw new Error("xiegent-memory: refusing to write: .gitignore is not a regular file");
	}
	const current = existing.kind === "file" ? existing.bytes.toString("utf8") : "";
	const lineSet = new Set(current.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()));
	const missing = OBSIDIAN_IGNORE_LINES.filter((entry) => !lineSet.has(entry));
	if (missing.length > 0) {
		const normalized = current.replace(/\r\n/g, "\n");
		const sep = normalized.length === 0 || normalized.endsWith("\n") ? "" : "\n";
		const next = `${normalized}${sep}${missing.join("\n")}\n`;
		writeAtomicRegularFile(home, gitignoreAbs, Buffer.from(next, "utf8"));
		return true;
	}
	return false;
}

/** True when it made the pending-changes commit. */
async function commitPendingChanges(home: string): Promise<boolean> {
	const scopeStatus = async (): Promise<PorcelainEntry[]> =>
		parsePorcelainZ(await gitPathspecRawAsync(home, ["status", "--porcelain", "-z", "-uall", ...MEMORY_SCOPE_PATHSPEC]));
	// One status serves the refusals, the secret-path screen and the staging. Every refusal comes before
	// ensureMemoryGitignore, so a merge, a rebase or a pending line-ending migration finds the tree as it was.
	// The scope status leaves out overlay/, .obsidian/ and .trash/; an unmerged path there (MERGE_HEAD gone) still
	// refuses, because `git commit -- <paths>` only warns "needs merge" and commits. Run alongside the status.
	const [scoped, unmergedAnywhere] = await Promise.all([
		scopeStatus(),
		gitAsync(home, ["ls-files", "-u"]).then((out) => out !== "", () => false),
	]);
	let entries = scoped;
	if (mergeOrRebaseInProgress(home) || unmergedAnywhere || entries.some(isUnmerged)) throw uncommittedRefusal(home, describePorcelain(entries));
	if (entries.length > 0 && needsEolMigration(home)) throw uncommittedRefusal(home, describePorcelain(entries));
	if (ensureMemoryGitignore(home)) entries = await scopeStatus();
	if (entries.length === 0) return false;
	if (needsEolMigration(home)) throw uncommittedRefusal(home, describePorcelain(entries));

	const blocked: Array<{ rel: string; rule: string }> = [];
	const stagedBlocked: string[] = [];
	for (const e of entries) {
		if ((e.x === "D" && e.y === " ") || (e.x === " " && e.y === "D")) continue;
		const rule = isSecretPath(e.rel);
		if (!rule) continue;
		blocked.push({ rel: e.rel, rule });
		if ((e.x !== " " && e.x !== "?") || e.y === "A") {
			stagedBlocked.push(e.rel);
			if (e.origRel) stagedBlocked.push(e.origRel);
		}
	}
	if (blocked.length > 0) {
		if (stagedBlocked.length > 0) {
			try {
				await gitAsync(home, ["reset", "-q", "HEAD", "--", ...stagedBlocked]);
			} catch {
				/* ignore if HEAD does not hold the staged path */
			}
		}
		const details = blocked.map((b) => `${b.rel.replace(/[\u0000-\u001F\u007F]/g, "?")} (${b.rule})`).join(", ");
		throw new Error(`xiegent-memory: refusing to commit secret path(s): ${details}`);
	}

	// Stage only worktree-dirty entries from the already-filtered memory-scope status
	// using literal NUL-delimited stdin pathspecs; passing literal `:(exclude)` entries
	// for gitignored `.obsidian`/`.trash` directly to `git add -A` causes Git to exit 1
	// with "paths are ignored by one of your .gitignore files".
	const toStage = [...new Set(entries.filter((e) => e.y !== " ").map((e) => e.rel))];
	if (toStage.length > 0) {
		await runGitAsync(
			[...GIT_IDENTITY, "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
			{
				cwd: home,
				timeout: gitTimeoutForArgs(["add"]),
				env: { ...process.env, GIT_LITERAL_PATHSPECS: "1", GIT_TERMINAL_PROMPT: "0" },
				input: `${toStage.join("\0")}\0`,
				indexLock: memoryIndexLock(home),
			},
			"utf8",
		);
	}
	if (await gitPathspecAsync(home, ["status", "--porcelain", ...MEMORY_SCOPE_PATHSPEC])) {
		await gitPathspecAsync(home, ["commit", "-qm", "xiegent-memory: commit pending changes before write", ...MEMORY_SCOPE_PATHSPEC]);
		return true;
	}
	return false;
}

// ---------------------------------------------------------------- lock

export interface LockInfo {
	pid: number;
	hostname: string;
	token: string;
	/** The owner's process.platform. A lock without it (written by older code) is never proven dead. */
	platform?: string;
	/** os.uptime() when the lock was written; absent in locks of older code. */
	uptime?: number;
}

/** Test seam for the reclaim path; nothing outside tests passes it. */
export interface LockHooks {
	/** Runs while the reclaim marker is held, before the lock file is read again. */
	beforeReclaimCheck?: (lockFile: string) => void;
	/** How long a waiting acquireLock waits for this process's pull before its own lock wait (default PULL_WAIT_MS). */
	pullWaitMs?: number;
}

export function readLock(home: string): LockInfo | undefined {
	try {
		const v = JSON.parse(fs.readFileSync(lockPath(home), "utf8")) as Partial<LockInfo>;
		if (typeof v.pid === "number" && typeof v.hostname === "string" && typeof v.token === "string") {
			return v as LockInfo;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function lockRefused(home: string): Error {
	const file = lockPath(home);
	const info = readLock(home);
	let msg = "xiegent-memory: the memory store is locked";
	if (info) msg += ` by pid ${info.pid} on ${info.hostname}`;
	msg += "; refusing to write (a lock is never reclaimed automatically unless its owner is proven dead)";
	if (info && ownerProvenDead(info)) {
		msg += `. The owner process is gone; remove the stale lock with: rm ${file}`;
	} else if (info && info.hostname === os.hostname() && info.platform === process.platform) {
		msg += `. Pid ${info.pid} is running: try again later. Only when that process is not pi (its pid was reused), remove the lock with: rm ${file}`;
	} else {
		msg += `. If no memory write is still running${info ? ` on ${info.hostname}` : ""}, remove the lock with: rm ${file}`;
	}
	return new Error(msg);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The only place a lock file is created: exclusive create, a fresh token per call, and the
 * returned info is exactly what the file holds. Throws whatever the create throws.
 */
function writeLockFile(home: string): LockInfo {
	const info: LockInfo = {
		pid: process.pid,
		hostname: os.hostname(),
		token: `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`,
		platform: process.platform,
		uptime: os.uptime(),
	};
	fs.writeFileSync(lockPath(home), JSON.stringify(info), { flag: "wx", mode: 0o600 });
	return info;
}

/**
 * True only when the lock's owner is proven gone: same host, same platform (a pid means nothing across WSL and
 * Windows), a positive integer pid, and then either this machine was started again after the lock was written
 * (whoever holds that pid now, it is not the writer) or signal 0 answered ESRCH. Everything else (the signal went
 * through, EPERM, any other error, a lock without a platform) is not proof.
 * shortcut: a pid reused within one boot still holds the lock until the next boot or the rm in lockRefused; telling
 * it apart needs the owner's process start time, which no portable call gives without spawning.
 */
function ownerProvenDead(info: LockInfo): boolean {
	if (info.hostname !== os.hostname()) return false;
	if (typeof info.platform !== "string" || info.platform !== process.platform) return false;
	if (!Number.isInteger(info.pid) || info.pid <= 0) return false;
	// The machine's uptime only falls when it starts again, whatever happens to the wall clock. The minute of room is for
	// systems that compute it from a boot time in whole seconds.
	if (typeof info.uptime === "number" && os.uptime() + 60 < info.uptime) return true;
	try {
		process.kill(info.pid, 0);
		return false;
	} catch (e: unknown) {
		return (e as { code?: string }).code === "ESRCH";
	}
}

/** The marker a reclaimer holds while it removes the lock with this token; the name carries a hash, never the token. */
export function reclaimMarkerPath(home: string, token: string): string {
	return `${lockPath(home)}.reclaim-${crypto.createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
}

/**
 * Removes the dead owner's lock, and only that one: under an exclusive marker named after its
 * token, the lock is read again and unlinked only while it still holds that token. A lock with
 * token T is removed by its owner's release or by the holder of marker(T), and a dead owner never
 * releases, so the file cannot change between the re-read and the unlink. Every failure (marker
 * taken or left behind, token changed, unlink refused) removes nothing. True when it removed the lock.
 */
function reclaimDeadLock(home: string, dead: LockInfo, hooks?: LockHooks): boolean {
	const marker = reclaimMarkerPath(home, dead.token);
	try {
		fs.writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
	} catch {
		return false;
	}
	try {
		hooks?.beforeReclaimCheck?.(lockPath(home));
		const cur = readLock(home);
		if (!cur || cur.token !== dead.token) return false;
		fs.unlinkSync(lockPath(home));
		return true;
	} catch {
		return false;
	} finally {
		try {
			fs.unlinkSync(marker);
		} catch {
			/* a marker left behind only keeps this one dead lock from being reclaimed */
		}
	}
}

/** Non-blocking lock attempt for ensureRepo's opportunistic migration; undefined means defer. Never reclaims. */
export function tryAcquireLockSync(home: string): LockInfo | undefined {
	try {
		return writeLockFile(home);
	} catch {
		return undefined;
	}
}

/**
 * Right after the memory lock is taken, before any git write: wait for the cleanup of an earlier
 * timed-out git call (it may still be removing the index lock that call left), then drop an orphan
 * `.git/index.lock` that is old enough while no git process runs (clearStaleIndexLock). Never throws.
 */
async function clearGitIndexLeftovers(home: string): Promise<void> {
	try {
		await settleGitTimeoutCleanups();
		await clearStaleIndexLock(memoryIndexLock(home));
	} catch {
		/* a lock that stays makes the write fail with git's own message, as before */
	}
}

/** A git the dead owner had just spawned holds no index.lock yet; starting one takes up to 1.6 s on Windows. */
const DEAD_OWNER_SETTLE_MS = process.platform === "win32" ? 2_000 : 200;

/** A dead host may leave a live commit hook. Keep the dead owner's memory lock in
 * place until the index is available, so concurrent reclaimers all wait before writing.
 * If there is no live Git, the ordinary orphan check can reclaim an aged index. */
async function waitForSurvivingCommit(home: string, dead: LockInfo): Promise<void> {
	await sleep(DEAD_OWNER_SETTLE_MS);
	const index = memoryIndexLock(home);
	const deadline = performance.now() + SURVIVING_COMMIT_WAIT_MS;
	let nextOrphanCheck = 0;
	while (fs.existsSync(index) && readLock(home)?.token === dead.token) {
		if (performance.now() >= nextOrphanCheck) {
			if (await clearStaleIndexLock(index)) return;
			nextOrphanCheck = performance.now() + 5_000;
		}
		if (performance.now() >= deadline) {
			throw new Error("xiegent-memory: the previous Git transaction still holds the index; retry after it finishes");
		}
		await sleep(100);
	}
}

/**
 * Pulls this process runs while holding the store lock, by real home path. The pull's network fetch no longer
 * blocks the event loop, so a write of this process could start during it and spend its whole lock wait on that
 * pull. Before, the synchronous fetch held every write back until the pull had released the lock; a waiting
 * acquireLock now lets the pull finish first, the same order. Shared by every copy of this module (the memory and
 * portable-env extensions each load one).
 */
const PULLS_IN_FLIGHT_KEY = Symbol.for("xiegent.memory.pullsInFlight.v2");
/** The longest a write waits for this process's pull: the default 10 s fetch timeout plus the merge, with room. */
export const PULL_WAIT_MS = 30_000;

/** Every pull marked for a home: a second pull that fails to get the lock must not hide the one that holds it. */
function pullsInFlight(): Map<string, Set<Promise<void>>> {
	const g = globalThis as unknown as Record<symbol, Map<string, Set<Promise<void>>> | undefined>;
	return (g[PULLS_IN_FLIGHT_KEY] ??= new Map());
}

function realHomeKey(home: string): string | undefined {
	try {
		return fs.realpathSync.native(home);
	} catch {
		return undefined;
	}
}

/** Marks a pull that holds the lock of `home` until `done` settles; call it right after taking the lock. */
export function markPullHoldingLock(home: string, done: Promise<unknown>): void {
	const key = realHomeKey(home);
	if (key === undefined) return;
	const settled = done.then(
		() => undefined,
		() => undefined,
	);
	const map = pullsInFlight();
	let set = map.get(key);
	if (!set) map.set(key, (set = new Set()));
	set.add(settled);
	void settled.then(() => {
		const now = pullsInFlight().get(key);
		if (!now) return;
		now.delete(settled);
		if (now.size === 0) pullsInFlight().delete(key);
	});
}

/**
 * Exclusive create; waits up to waitMs on the monotonic clock, so a wall-clock jump neither cuts the wait short nor
 * stretches it. A live or unjudgeable owner's lock is never reclaimed. A lock whose owner is proven dead is reclaimed
 * without waiting waitMs out, in one attempt per lock token: the whole wait stays within waitMs plus that attempt
 * (the wait for the dead owner's last git), and a failed attempt (a marker left behind) adds nothing to the deadline.
 */
export async function acquireLock(home: string, waitMs: number = LOCK_WAIT_MS, hooks?: LockHooks): Promise<LockInfo> {
	// A waiting caller lets this process's pull finish first, once, for at most pullWaitMs (a pull whose fetch has
	// no timeout must not hold a write forever); then it waits for the lock with its whole lock wait.
	let pullWaited = false;
	const waitForPull = async (): Promise<boolean> => {
		if (waitMs <= 0 || pullWaited) return false;
		const key = realHomeKey(home);
		const marked = key === undefined ? undefined : pullsInFlight().get(key);
		if (!marked || marked.size === 0) return false;
		const pull = Promise.all([...marked]);
		pullWaited = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([pull, new Promise<void>((r) => (timer = setTimeout(r, hooks?.pullWaitMs ?? PULL_WAIT_MS)))]);
		clearTimeout(timer);
		return true;
	};
	await waitForPull();
	if (waitMs > 0 && pendingGitCleanups.size > 0) await settleGitTimeoutCleanups();
	let deadline = performance.now() + waitMs;
	const attempted = new Set<string>();
	for (;;) {
		try {
			const info = writeLockFile(home);
			await clearGitIndexLeftovers(home);
			return info;
		} catch (e: unknown) {
			if ((e as { code?: string }).code !== "EEXIST") throw e;
			// The lock may be a pull of this process that registered after the check above.
			if (await waitForPull()) {
				deadline = performance.now() + waitMs;
				continue;
			}
			const seen = readLock(home);
			if (seen && !attempted.has(seen.token) && ownerProvenDead(seen)) {
				attempted.add(seen.token);
				await waitForSurvivingCommit(home, seen);
				// False when another waiter removed it first, it changed hands, or a marker is left: the wait goes on.
				if (reclaimDeadLock(home, seen, hooks)) continue;
			}
			if (performance.now() < deadline) {
				await sleep(50);
				continue;
			}
			throw lockRefused(home);
		}
	}
}

/**
 * Memory writes started in this process run one after another (#122). With synchronous git a write ran from its lock
 * to its release in one event-loop turn, so a second write in the same process tried the lock again only once the
 * first had finished, and its lock wait never ran out on that first write. Now that the write's git is asynchronous,
 * a write first queues here behind the writes this process started before it, and only then waits for the lock (held
 * by other processes) with its whole lock wait. acquireLock itself is unchanged: a caller holding the lock still makes
 * another caller's acquireLock wait or refuse exactly as before.
 */
const writeQueues = new Map<string, Promise<void>>();

/** Waits for this process's earlier writes to `home`; the returned function ends this write's turn (idempotent). */
export async function waitForWriteTurn(home: string): Promise<() => void> {
	const key = fs.realpathSync.native(home);
	const before = writeQueues.get(key) ?? Promise.resolve();
	let finish!: () => void;
	const turn = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const tail = before.then(() => turn);
	writeQueues.set(key, tail);
	await before;
	let ended = false;
	return () => {
		if (ended) return;
		ended = true;
		finish();
		if (writeQueues.get(key) === tail) writeQueues.delete(key);
	};
}

// A fallback worklog is scheduled before it can enter the store queue.
const scheduledWrites = new Set<Promise<void>>();

export function scheduleMemoryWrite(run: () => Promise<void>): void {
	const job = new Promise<void>(resolve => setImmediate(resolve)).then(run);
	scheduledWrites.add(job);
	void job.then(() => scheduledWrites.delete(job), () => scheduledWrites.delete(job));
}

/** How long session_shutdown waits at most for this process's memory writes (waitForMemoryWrites, #122). */
export const SHUTDOWN_WRITE_WAIT_MS = 10_000;

/**
 * Waits until no memory write this process started is queued or running, for at most `timeoutMs` (#122). With
 * synchronous git a write ran from its lock to its release in one event-loop turn, so the process could not exit in
 * the middle of one; now pi's shutdown awaits the session_shutdown handler that calls this before process.exit, so a
 * write in progress still commits and releases its lock. Writes queued while waiting are waited for too (the loop
 * re-reads the queues). Resolves true when every write ended, false when the bound ran out first: the process may
 * then exit mid-write, leaving the lock to the dead-owner reclaim and the write uncommitted, as a kill does.
 *
 * A Windows cleanup that still has to remove a timed-out write's index lock counts as a running write, inside the same
 * bound: an exit before it ends leaves the lock and the hook's processes, and the next session's write fails (#20). A
 * cleanup after a read holds no lock and is not waited for.
 */
export async function waitForMemoryWrites(timeoutMs: number = SHUTDOWN_WRITE_WAIT_MS): Promise<boolean> {
	const deadline = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0);
	while (writeQueues.size > 0 || scheduledWrites.size > 0 || pendingLockCleanups.size > 0) {
		const left = deadline - Date.now();
		if (left <= 0) return false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const ended = await Promise.race([
				Promise.allSettled([...writeQueues.values(), ...scheduledWrites, ...pendingLockCleanups]).then(() => true),
				new Promise<false>((resolve) => {
					timer = setTimeout(() => resolve(false), left);
					timer.unref?.();
				}),
			]);
			if (!ended) return false;
		} finally {
			clearTimeout(timer);
		}
	}
	return true;
}

/** waitForWriteTurn, then acquireLock; a refused lock ends the turn. */
async function acquireWriteLock(home: string, waitMs?: number): Promise<{ lock: LockInfo; endTurn: () => void }> {
	fs.mkdirSync(home, { recursive: true });
	const endTurn = await waitForWriteTurn(home);
	try {
		// The store lock lives inside .git. Create that directory first so concurrent
		// initial writes can serialize git init and the baseline commit under the same lock.
		fs.mkdirSync(path.join(home, ".git"), { recursive: true });
		const lock = await acquireLock(home, waitMs);
		try {
			const bootstrap = path.join(home, ".git", "xiegent-memory.initializing");
			if (!fs.existsSync(path.join(home, ".git", "HEAD"))) fs.writeFileSync(bootstrap, "");
			if (fs.existsSync(bootstrap)) {
				// git init creates HEAD before the baseline commit. A quit or failed hook
				// between those commands must allow the next write to retry the initialization.
				let committed = false;
				try {
					await gitAsync(home, ["rev-parse", "--verify", "HEAD"]);
					committed = true;
				} catch {
					/* no baseline commit yet */
				}
				if (!committed) await runMigration(initializeRepo(home));
				fs.unlinkSync(bootstrap);
			}
			return { lock, endTurn };
		} catch (err) {
			releaseLock(home, lock.token);
			throw err;
		}
	} catch (e: unknown) {
		endTurn();
		throw e;
	}
}

/** Releases only when the token matches; a foreign lock is left alone. */
export function releaseLock(home: string, token: string): boolean {
	const cur = readLock(home);
	if (!cur || cur.token !== token) return false;
	try {
		fs.unlinkSync(lockPath(home));
		return true;
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------- transactions

export interface WriteRequest {
	scope: Scope;
	target: string;
	action: Action;
	text?: string;
	old?: string;
	cwd: string;
	message?: string;
	/** Clock for a worklog add (its month file and heading); tests pass it in, never an env var. */
	now?: Date;
}

export interface WriteResult {
	file: string;
	commit: string;
}

export const WORKLOG_TARGET_ERROR =
	"xiegent-memory: worklog takes add (target worklog), read and replace (target worklog/<YYYY-MM>.md) in project scope only";

export type ParsedTarget =
	| { kind: "rules"; section: RulesSectionName }
	| { kind: "notes"; name: string }
	| { kind: "worklog" }
	| { kind: "worklog-month"; month: string }
	| { kind: "wiki"; folder: WikiFolder; type: WikiType; slug: string; fileName: string }
	| { kind: "wiki-index" }
	| { kind: "raw"; name: string; stem: string };

export function parseTarget(target: string): ParsedTarget {
	if (target === "worklog") return { kind: "worklog" };
	const wm = target.match(/^worklog\/(\d{4}-(?:0[1-9]|1[0-2]))\.md$/);
	if (wm) return { kind: "worklog-month", month: wm[1] };
	if (/^worklog(?:\/|$)/i.test(target)) throw new Error(WORKLOG_TARGET_ERROR);
	const rm = target.match(/^rules:(all|coding|review)$/);
	if (rm) return { kind: "rules", section: rm[1] as RulesSectionName };
	const nm = target.match(/^notes\/(.+)$/);
	if (nm && nm[1].endsWith(".md") && nm[1] !== ".md" && !nm[1].startsWith(".") && !nm[1].includes("/") && !nm[1].includes("\\")) {
		return { kind: "notes", name: nm[1] };
	}
	if (target === "wiki/index.md") return { kind: "wiki-index" };
	if (/^wiki[\\/]/i.test(target)) {
		const w = parseWikiTarget(target);
		if (w) return { kind: "wiki", ...w };
		throw new Error("xiegent-memory: bad wiki target");
	}
	if (/^raw[\\/]/i.test(target)) {
		const r = parseRawTarget(target);
		if (r) return { kind: "raw", ...r };
		throw new Error("xiegent-memory: bad raw target");
	}
	throw new Error(`xiegent-memory: bad target ${JSON.stringify(target)} (want rules:all|rules:coding|rules:review or notes/<name>.md)`);
}

function countOccurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

function exactlyOnce(current: string, old: string, what: string): void {
	if (!old) throw new Error(`xiegent-memory: ${what} needs "old"`);
	const n = countOccurrences(current, old);
	if (n !== 1) throw new Error(`xiegent-memory: "old" occurs ${n} times in ${what}, want exactly once`);
}

/**
 * Refuses a change that keeps fewer copies of some protected line than the content
 * it started from (a line multiset, so a line rewritten character by character
 * does not count as kept). Proposals are untrusted input, so this compares the
 * actual before/after text instead of the `old` / `text` they carry.
 */
function assertProtectedLinesKept(marker: RegExp, before: string, after: string): void {
	const spare = new Map<string, number>();
	for (const line of after.split("\n")) {
		if (!marker.test(line)) continue;
		spare.set(line, (spare.get(line) ?? 0) + 1);
	}
	for (const line of before.split("\n")) {
		if (!marker.test(line)) continue;
		const n = spare.get(line) ?? 0;
		if (n === 0) {
			throw new Error(
				`xiegent-memory: refusing to change a protected rules line ${JSON.stringify(line)}; a rules line marked as a user instruction or decision may only be changed by hand`,
			);
		}
		spare.set(line, n - 1);
	}
}

/**
 * Replaces the single occurrence of `old` (callers check exactlyOnce first) with
 * `text` taken literally. String.prototype.replace would expand `$&`, `$$`, `$'`
 * and `` $` `` inside the replacement, corrupting user/model text that contains them.
 */
export function replaceOnce(current: string, old: string, text: string): string {
	const at = current.indexOf(old);
	return current.slice(0, at) + text + current.slice(at + old.length);
}

/** (section, item) and (header, name) elements of one whole-file scan, as a multiset. */
function ruleElements(text: string): Map<string, number> {
	const map = new Map<string, number>();
	const add = (k: string) => map.set(k, (map.get(k) ?? 0) + 1);
	const scan = scanRules(text);
	for (const l of scan.lines) add(`item\0${l.section}\0${l.item}`);
	for (const h of scan.headers) add(`header\0${h}`);
	return map;
}

/** Side-marked multiset difference between parseRules(x) and parseRules(maskMemory(x)) over the whole file. */
function parserDiff(text: string): Map<string, number> {
	const a = ruleElements(text);
	const b = ruleElements(maskMemory(text));
	const d = new Map<string, number>();
	for (const k of new Set([...a.keys(), ...b.keys()])) {
		const na = a.get(k) ?? 0;
		const nb = b.get(k) ?? 0;
		if (na > nb) d.set(`raw\0${k}`, na - nb);
		if (nb > na) d.set(`masked\0${k}`, nb - na);
	}
	return d;
}

/**
 * The injection path reads parseRules(maskMemory(t)); a write may not make
 * that view disagree with the raw view more than the file already does, or
 * a line could be checked as one item and injected as another. Runs for
 * every rules write, consent switch or not.
 */
function assertParserAgreementNotWorse(before: string, next: string): void {
	const dBefore = parserDiff(before);
	for (const [k, n] of parserDiff(next)) {
		if (n > (dBefore.get(k) ?? 0)) throw new Error(RULES_WRITE_REJECTED);
	}
}

/** (section, item) pairs scanRules(after) holds more copies of than scanRules(before), keyed `section\0item`. */
function surplusItems(before: string, after: string): Map<string, number> {
	const spare = new Map<string, number>();
	for (const l of scanRules(before).lines) {
		const k = `${l.section}\0${l.item}`;
		spare.set(k, (spare.get(k) ?? 0) + 1);
	}
	const surplus = new Map<string, number>();
	for (const l of scanRules(after).lines) {
		const k = `${l.section}\0${l.item}`;
		const n = spare.get(k) ?? 0;
		if (n > 0) spare.set(k, n - 1);
		else surplus.set(k, (surplus.get(k) ?? 0) + 1);
	}
	return surplus;
}

/**
 * Runs the consent reviewer over the items a replace added or changed and
 * rewrites their lines in `next` at the positions scanRules reports
 * (bullet prefix kept, the last k lines of a (section, item) that gained
 * k copies), so no replacement-string pattern ($&, $') can expand and
 * untouched lines stay byte-identical. Closed side (§14.9-2): if fewer
 * lines were rewritten than the reviewer rewrote items, or a rescan does
 * not read back the rewritten text — or still reads a protected marker
 * there — the batch is refused whole.
 */
function reviewReplacedItems(before: string, next: string, consent: ConsentReviewer): string {
	const surplus = surplusItems(before, next);
	if (surplus.size === 0) return next;
	const replacements = new Map<string, string>();
	for (const key of surplus.keys()) {
		const item = key.slice(key.indexOf("\0") + 1);
		const r = consent(item);
		if (r !== undefined && r !== item) replacements.set(key, r);
	}
	if (replacements.size === 0) return next;
	const normalized = next.replace(/\r\n/g, "\n");
	const scan = scanRules(normalized);
	const lines = normalized.split("\n");
	let expected = 0;
	const rewrittenAt = new Map<number, string>();
	for (const [key, r] of replacements) {
		const k = surplus.get(key) ?? 0;
		expected += k;
		const mine = scan.lines.filter((l) => `${l.section}\0${l.item}` === key).slice(-k);
		for (const l of mine) {
			lines[l.line] = l.prefix + r;
			rewrittenAt.set(l.line, r);
		}
	}
	if (rewrittenAt.size !== expected) throw new Error(RULES_WRITE_REJECTED);
	const out = lines.join("\n");
	const back = scanRules(out);
	for (const [line, r] of rewrittenAt) {
		const seen = back.lines.find((l) => l.line === line);
		if (!seen || seen.item !== r || PROTECTED_RULES_LINE.test(seen.item)) throw new Error(RULES_WRITE_REJECTED);
	}
	return out;
}

const stripBullet = (line: string) => line.replace(/^\s*[-*]\s+/, "").trim();

const pad2 = (n: number): string => String(n).padStart(2, "0");
/** Local `YYYY-MM` of a Date: the worklog month file a write at that moment belongs to. */
export function worklogMonth(d: Date): string {
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

export function worklogRelPath(cwd: string, month: string): string {
	return `projects/${projectId(cwd)}/worklog/${month}.md`;
}

/** The repo-relative worklog path for one request, enforcing R1.3 (project scope; add takes `worklog`, replace takes the month file). */
function worklogRelFor(req: WriteRequest, t: ParsedTarget): string {
	if (req.scope !== "project") throw new Error(WORKLOG_TARGET_ERROR);
	if (t.kind === "worklog") {
		if (req.action !== "add") throw new Error(WORKLOG_TARGET_ERROR);
		return worklogRelPath(req.cwd, worklogMonth(req.now ?? new Date()));
	}
	if (t.kind === "worklog-month") {
		if (req.action !== "replace") throw new Error(WORKLOG_TARGET_ERROR);
		return worklogRelPath(req.cwd, t.month);
	}
	throw new Error(WORKLOG_TARGET_ERROR);
}

/** R1.5 cleanup: strip control chars (keeping \n and \t), trim, defuse heading lines, cut at 1,500 code points. */
export function cleanWorklogText(text: string): string {
	const stripped = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim();
	if (!stripped) throw new Error("xiegent-memory: worklog text is empty");
	const defused = stripped
		.split("\n")
		.map((l) => (l.startsWith("#") ? ` ${l}` : l))
		.join("\n");
	const cps = [...defused];
	return cps.length > 1500 ? `${cps.slice(0, 1500).join("")}…(truncated)` : defused;
}

/** Replacement text for a worklog correction: strip control chars; a `#` line not already in `old` is defused, so a correction can rewrite an entry (heading included) but cannot add a new heading. */
export function cleanWorklogReplacement(old: string, text: string): string {
	const kept = new Set(old.split("\n"));
	return text
		.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
		.split("\n")
		.map((l) => (l.startsWith("#") && !kept.has(l) ? ` ${l}` : l))
		.join("\n");
}

function worklogHeading(d: Date): string {
	const off = -d.getTimezoneOffset();
	const sign = off < 0 ? "-" : "+";
	const abs = Math.abs(off);
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())} (${sign}${pad2(Math.trunc(abs / 60))}:${pad2(abs % 60)})`;
}

export function relPath(scope: Scope, target: string, cwd: string): string {
	const t = parseTarget(target);
	if (t.kind === "worklog" || t.kind === "worklog-month") {
		if (scope !== "project") throw new Error(WORKLOG_TARGET_ERROR);
		return worklogRelPath(cwd, t.kind === "worklog-month" ? t.month : worklogMonth(new Date()));
	}
	const prefix = scope === "global" ? "global" : `projects/${projectId(cwd)}`;
	if (t.kind === "rules") return `${prefix}/rules.md`;
	if (t.kind === "notes") return `${prefix}/notes/${t.name}`;
	if (t.kind === "wiki") return `${prefix}/wiki/${t.folder}/${t.fileName}`;
	if (t.kind === "wiki-index") return `${prefix}/wiki/index.md`;
	return `${prefix}/raw/${t.name}`;
}

export function fileHashes(home: string, rels: string[]): Hashes {
	// Initialize first: the baseline commit creates global/rules.md, and hashing before it would make the first batch look stale.
	ensureRepo(home);
	const out: Hashes = {};
	for (const rel of rels) {
		try {
			out[rel] = crypto.createHash("sha256").update(fs.readFileSync(path.join(home, rel))).digest("hex");
		} catch {
			out[rel] = null;
		}
	}
	return out;
}

export async function applyBatch(
	home: string,
	reqs: WriteRequest[],
	opts?: {
		expect?: Hashes;
		message?: string;
		lockWaitMs?: number;
		fsOps?: { rmSync: (abs: string) => void; readFileSync: (abs: string) => Buffer };
		/** When set, a rules request may not remove or change a line this marker matches (R5). */
		protectRules?: RegExp;
		/** Rewrites new/changed rules items (add, replace) before the cap and screen checks. */
		consent?: ConsentReviewer;
	},
): Promise<BatchResult> {
	// The original texts are screened whole, before anything splits them (rules items, a note's description
	// and body, worklog lines, batch items), and before the repo or the lock is touched. The screen on the
	// resulting file below stays: it also covers the content the text lands in.
	const wholeText = screenBatchTexts(reqs.map((r) => r.text ?? ""));
	if (!wholeText.ok) throw new Error(`xiegent-memory: refusing to write; text rejected by the secret screen (${wholeText.reason})`);
	const { lock, endTurn } = await acquireWriteLock(home, opts?.lockWaitMs);
	let committedHead: string | undefined;
	let committed = false;
	// The push hook runs only when this write made a commit. The pending-changes commit and the batch commit say so
	// themselves; a line-ending migration or a legacy merge commits on its own and rarely runs, so HEAD is read
	// before them only when one can run.
	let pendingCommitted = false;
	let headBefore: string | undefined;
	try {
		// Filled asynchronously by preCheckTargets' first pass, the first place a project identity is needed.
		const identityByCwd = new Map<string, ProjectIdentity>();
		const identityFor = (cwd: string): ProjectIdentity => {
			let id = identityByCwd.get(cwd);
			if (!id) {
				id = projectIdentity(cwd);
				identityByCwd.set(cwd, id);
			}
			return id;
		};
		const relFor = (r: WriteRequest): string => {
			const t = parseTarget(r.target);
			if (t.kind === "worklog" || t.kind === "worklog-month") {
				if (r.scope !== "project") throw new Error(WORKLOG_TARGET_ERROR);
				const month = t.kind === "worklog-month" ? t.month : worklogMonth(r.now ?? new Date());
				return `projects/${identityFor(r.cwd).id}/worklog/${month}.md`;
			}
			const prefix = r.scope === "global" ? "global" : `projects/${identityFor(r.cwd).id}`;
			if (t.kind === "rules") return `${prefix}/rules.md`;
			if (t.kind === "notes") return `${prefix}/notes/${t.name}`;
			if (t.kind === "wiki") return `${prefix}/wiki/${t.folder}/${t.fileName}`;
			if (t.kind === "wiki-index") return `${prefix}/wiki/index.md`;
			return `${prefix}/raw/${t.name}`;
		};
		const logRelFor = (r: WriteRequest): string =>
			r.scope === "global" ? "global/wiki/log.md" : `projects/${identityFor(r.cwd).id}/wiki/log.md`;
		// Validate target trees and paths before commitPendingChanges so a planted link never reaches a commit.
		const preCheckTargets = async (): Promise<void> => {
			const checkedProjects = new Set<string>();
			for (const req of reqs) {
				if (req.scope === "project") {
					if (!identityByCwd.has(req.cwd)) identityByCwd.set(req.cwd, await projectIdentityAsync(req.cwd));
					const id = identityFor(req.cwd).id;
					if (!checkedProjects.has(id)) {
						checkedProjects.add(id);
						assertSafeTargetTree(home, id);
					}
				}
				const t = parseTarget(req.target);
				if (t.kind === "wiki" || t.kind === "wiki-index") {
					throw new Error("xiegent-memory: wiki targets can only be written by wiki ingest");
				}
				assertSafeScopeRel(home, relFor(req), { allowNonDirParentFile: true });
				if (t.kind === "raw") {
					assertSafeScopeRel(home, logRelFor(req), { allowNonDirParentFile: true });
				}
				if (req.action === "archive" && t.kind === "notes") {
					const dest = req.scope === "global" ? `global/notes/archive/${t.name}` : `projects/${identityFor(req.cwd).id}/notes/archive/${t.name}`;
					assertSafeScopeRel(home, dest, { allowNonDirParentFile: true });
				}
			}
		};
		await preCheckTargets();
		if (needsEolMigration(home) || reqs.some((r) => r.scope === "project" && sameSlugLegacyProjects(home, identityFor(r.cwd)).length > 0)) {
			headBefore = await gitAsync(home, ["rev-parse", "HEAD"]);
		}
		await runMigration(migrateLineEndings(home));
		pendingCommitted = await commitPendingChanges(home);
		await preCheckTargets();
		// On a case-insensitive filesystem notes/CASE.md names the tracked notes/case.md, so the
		// whole batch (reads, writes, git add/rm, archive, rollback) plans on the tracked spelling.
		// A path with no tracked match keeps the requested spelling.
		const rels = await trackedSpellings(
			home,
			reqs.map((r) => relFor(r)),
		);
		// Project dirs keyed by repo identity: merge any legacy per-checkout
		// dirs (own commit) and stage a first meta.json into this write's
		// commit, all before hashes and originals are read below.
		const pendingMeta = new Map<string, string>();
		const seenProjects = new Set<string>();
		for (const req of reqs) {
			if (req.scope !== "project") continue;
			const identity = identityFor(req.cwd);
			if (seenProjects.has(identity.id)) continue;
			seenProjects.add(identity.id);
			const pending = await prepareProject(home, identity, req.cwd);
			if (pending) pendingMeta.set(pending.rel, pending.text);
		}
		const touched: string[] = [...new Set(rels)];
		for (const rel of pendingMeta.keys()) if (!touched.includes(rel)) touched.push(rel);
		// Raw additions also append a `raw | <stem>` line to `<scope>/wiki/log.md` in the same commit (R7).
		const rawLogRels = new Map<number, string>();
		for (let i = 0; i < reqs.length; i++) {
			const t = parseTarget(reqs[i].target);
			if (t.kind !== "raw") continue;
			const logRel = logRelFor(reqs[i]);
			rawLogRels.set(i, logRel);
			if (!touched.includes(logRel)) touched.push(logRel);
		}
		// Archive destinations join the touched set so the expect-hash check
		// and the rollback below cover them too.
		const archiveDest = new Map<string, string>();
		for (let i = 0; i < reqs.length; i++) {
			if (reqs[i].action !== "archive") continue;
			const t = parseTarget(reqs[i].target);
			if (t.kind !== "notes") continue; // the validation loop below rejects non-notes archive targets
			const dest = reqs[i].scope === "global" ? `global/notes/archive/${t.name}` : `projects/${identityFor(reqs[i].cwd).id}/notes/archive/${t.name}`;
			archiveDest.set(rels[i], dest);
			if (!touched.includes(dest)) touched.push(dest);
		}
		const archiveMoves: { src: string; dest: string }[] = [];
		if (opts?.expect) {
			const actual = fileHashes(home, touched);
			for (const rel of touched) {
				const expected = rel in opts.expect ? opts.expect[rel] : null;
				if (actual[rel] !== expected) {
					throw new Error(`xiegent-memory: stale memory snapshot; ${rel} changed since hashing, refusing batch`);
				}
			}
		}
		const originalExisted = new Map<string, boolean>();
		const originalRaw = new Map<string, string | undefined>();
		for (const rel of touched) {
			const abs = path.join(home, rel);
			const ex = fs.existsSync(abs);
			originalExisted.set(rel, ex);
			originalRaw.set(rel, ex ? fs.readFileSync(abs, "utf8") : undefined);
		}
		const virtual = new Map<string, string | undefined>();
		for (const [rel, text] of pendingMeta) virtual.set(rel, text);
		for (let i = 0; i < reqs.length; i++) {
			const req = reqs[i];
			const rel = rels[i];
			const target = parseTarget(req.target);
			if (target.kind === "wiki" || target.kind === "wiki-index") {
				throw new Error("xiegent-memory: wiki targets can only be written by wiki ingest");
			}
			if (req.action === "put") {
				throw new Error("xiegent-memory: put action is only allowed for wiki ingest");
			}
			if (req.action === "archive" && target.kind !== "notes") {
				throw new Error(`xiegent-memory: archive needs notes/<name>.md, got ${JSON.stringify(req.target)}`);
			}
			const text = req.text ?? "";
			const old = req.old ?? "";
			const raw = virtual.has(rel) ? virtual.get(rel) : originalRaw.get(rel);
			let current: string | undefined;
			let existed: boolean;
			if (target.kind === "rules") {
				current =
					raw === undefined
						? serializeRules({ description: req.scope === "global" ? "Global memory rules" : "Project memory rules", all: [], coding: [], review: [] })
						: raw;
				existed = raw !== undefined;
			} else {
				current = raw;
				existed = current !== undefined;
			}
			let next: string | undefined;
			if (target.kind === "rules") {
				if (req.action === "add") {
					const doc = parseRules(current as string);
					let items = text
						.split("\n")
						.map(stripBullet)
						.filter((l) => l);
					if (items.length === 0) throw new Error("xiegent-memory: nothing to add");
					if (opts?.consent) {
						const consent = opts.consent;
						items = items.map((it) => consent(it) ?? it);
					}
					doc[target.section].push(...items);
					checkCap(doc);
					next = serializeRules(doc);
				} else if (req.action === "replace") {
					exactlyOnce(current as string, old, req.target);
					next = replaceOnce(current as string, old, text);
					if (opts?.consent) next = reviewReplacedItems(current as string, next, opts.consent);
					checkCap(parseRules(next));
				} else {
					// remove deletes every rules line that `old` touches; only "- " item lines can be removed.
					const cur = current as string;
					exactlyOnce(cur, old, req.target);
					const at = cur.indexOf(old);
					const from = cur.lastIndexOf("\n", at - 1) + 1;
					const endNl = cur.indexOf("\n", at + old.length);
					const to = endNl < 0 ? cur.length : endNl + 1;
					if (!cur.slice(from, to).split("\n").filter((l) => l !== "").every((l) => /^\s*-\s/.test(l))) {
						throw new Error("xiegent-memory: remove deletes whole rules lines; old must lie inside \"- \" item lines");
					}
					next = cur.slice(0, from) + cur.slice(to);
				}
			} else if (target.kind === "worklog") {
				const now = req.now ?? new Date();
				const entry = `\n## ${worklogHeading(now)}\n${cleanWorklogText(text)}\n`;
				next = current === undefined ? `# 작업 기록 ${worklogMonth(now)}\n${entry}` : current + entry;
			} else if (target.kind === "worklog-month") {
				if (current === undefined) throw new Error(`xiegent-memory: no such worklog ${target.month}`);
				exactlyOnce(current, old, req.target);
				next = replaceOnce(current, old, cleanWorklogReplacement(old, text));
			} else if (target.kind === "raw") {
				if (req.action !== "add") {
					throw new Error(`xiegent-memory: raw/${target.name} only allows add`);
				}
				if (existed) {
					throw new Error(`xiegent-memory: raw/${target.name} already exists`);
				}
				if (text.trim() === "") {
					throw new Error(`xiegent-memory: raw/${target.name} is empty`);
				}
				if (Buffer.byteLength(text, "utf8") > RAW_MAX_BYTES) {
					throw new Error(`xiegent-memory: raw/${target.name} exceeds 32 KB: split into ${target.stem}-1.md, ${target.stem}-2.md`);
				}
				const normalizedRaw = text.replace(/\r\n/g, "\n");
				next = normalizedRaw.endsWith("\n") ? normalizedRaw : `${normalizedRaw}\n`;
				const logRel = rawLogRels.get(i)!;
				const curLog = (virtual.has(logRel) ? virtual.get(logRel) : originalRaw.get(logRel)) ?? "";
				const logLine = formatLogLine({ kind: "raw", time: req.now ?? new Date(), name: target.stem });
				const normLog = curLog.replace(/\r\n/g, "\n");
				const sep = normLog.length === 0 || normLog.endsWith("\n") ? "" : "\n";
				virtual.set(logRel, `${normLog}${sep}${logLine}\n`);
			} else if (req.action === "add") {
				if (existed) throw new Error(`xiegent-memory: note ${target.name} already exists`);
				const lines = text.split("\n");
				const di = lines.findIndex((l) => l.trim());
				if (di < 0) throw new Error("xiegent-memory: a note needs a description line");
				const description = lines[di].trim();
				const body = lines.slice(di + 1).join("\n").trim();
				next = `---\ndescription: ${description}\n---\n${body ? `${body}\n` : ""}`;
			} else if (req.action === "replace") {
				if (current === undefined) throw new Error(`xiegent-memory: no such note ${target.name}`);
				exactlyOnce(current, old, req.target);
				next = replaceOnce(current, old, text);
			} else if (req.action === "archive") {
				if (text !== "" || old !== "") throw new Error(`xiegent-memory: archive takes no "text" or "old"`);
				if (current === undefined) throw new Error(`xiegent-memory: no such note ${target.name}`);
				const dest = archiveDest.get(rel);
				if (dest === undefined) throw new Error(`xiegent-memory: cannot archive ${JSON.stringify(req.target)}`);
				const destCurrent = virtual.has(dest) ? virtual.get(dest) : originalRaw.get(dest);
				if (destCurrent !== undefined) throw new Error(`xiegent-memory: note ${target.name} is already archived`);
				virtual.set(dest, current);
				archiveMoves.push({ src: rel, dest });
				next = undefined;
			} else {
				if (current === undefined) throw new Error(`xiegent-memory: no such note ${target.name}`);
				// remove deletes the whole note; `old` (exactly once) proves the caller saw its current content.
				exactlyOnce(current, old, req.target);
				next = undefined;
			}
			const fileName =
				target.kind === "notes"
					? target.name
					: target.kind === "raw"
						? target.name
						: target.kind === "worklog-month"
							? `${target.month}.md`
							: target.kind === "worklog"
								? "worklog.md"
								: "rules.md";
			const nameCheck = screenMemory(fileName);
			if (!nameCheck.ok) throw new Error(`xiegent-memory: refusing to write; file name rejected by the secret screen (${nameCheck.reason})`);
			if (next !== undefined) {
				const bodyCheck = screenMemory(next);
				if (!bodyCheck.ok) throw new Error(`xiegent-memory: refusing to write; result rejected by the secret screen (${bodyCheck.reason})`);
				// Checked after exactlyOnce, the cap and the secret screen, so those errors win;
				// before virtual.set, so a rejected batch leaves every path untouched.
				if (target.kind === "rules" && opts?.protectRules) assertProtectedLinesKept(opts.protectRules, current as string, next);
				if (target.kind === "rules") assertParserAgreementNotWorse(current as string, next);
			} else if (req.action === "archive") {
				// Archive records the virtual final bytes (which may include
				// earlier add/replace work in the same batch), so screen them
				// like any other write. The apply step below must write these
				// same bytes to the destination.
				const bodyCheck = screenMemory(current as string);
				if (!bodyCheck.ok) throw new Error(`xiegent-memory: refusing to write; result rejected by the secret screen (${bodyCheck.reason})`);
			}
			virtual.set(rel, next);
		}
		if (reqs.length === 0) {
			committedHead = await gitAsync(home, ["rev-parse", "HEAD"]);
			return { commit: committedHead, files: [] };
		}
		const message = opts?.message ?? `memory: ${reqs.length} changes`;
		// Every mutation (writes, removals, staging, commit) is covered by one rollback: whole batch or nothing.
		const moved = new Set<string>();
		for (const m of archiveMoves) {
			moved.add(m.src);
			moved.add(m.dest);
		}
		// What the batch itself left on disk per path: the rollback reverts a path only while it still
		// holds these bytes, so an edit that landed outside the write survives the rollback.
		const batchLeft = new Map<string, Buffer | "deleted">();
		const storeKey = fs.realpathSync.native(home);
		if (reqs.length > 1) {
			const notes = new Map<string, OriginalNote | undefined>();
			for (const [rel, text] of originalRaw) {
				if (!rel.includes("/notes/")) continue;
				notes.set(rel, text === undefined ? undefined : { text, stat: fs.statSync(path.join(home, rel)) });
			}
			batchOriginals.set(storeKey, notes);
		}
		try {
			for (const rel of touched) {
				if (moved.has(rel)) continue;
				const next = virtual.get(rel);
				const abs = path.join(home, rel);
				if (next === undefined) {
					const st = lstatIdIfAny(abs);
					if (st && (st.isSymbolicLink() || !st.isFile())) {
						throw new Error(`xiegent-memory: refusing to write: ${rel} is not a regular file`);
					}
					fs.rmSync(abs, { force: true });
					batchLeft.set(rel, "deleted");
					if (originalExisted.get(rel)) await gitAsync(home, ["rm", "-q", "--", rel]);
				} else {
					const bytes = Buffer.from(next, "utf8");
					writeAtomicRegularFile(home, abs, bytes);
					batchLeft.set(rel, bytes);
					await gitAsync(home, ["add", "--", rel]);
				}
			}
			// Archive destinations must receive the screened virtual final bytes, not the
				// pre-batch on-disk bytes: the same batch may have modified the note
				// (add/replace) before archiving. When the note is unchanged the virtual
				// final bytes equal the on-disk bytes, so git mv keeps the move as a rename
				// and both sides join the same commit. Otherwise write the virtual final
				// bytes to the destination and remove the source in the same commit.
				for (const m of archiveMoves) {
					const finalDest = virtual.get(m.dest);
					const finalSrc = virtual.get(m.src);
					const destAbs = path.join(home, m.dest);
					const srcAbs = path.join(home, m.src);
					const pristine =
						finalSrc === undefined &&
						finalDest !== undefined &&
						finalDest === originalRaw.get(m.src) &&
						originalExisted.get(m.src) &&
						!originalExisted.get(m.dest);
					if (pristine) {
						makeSafeDirs(home, path.dirname(destAbs));
						assertSafeScopeRel(home, m.dest);
						await gitAsync(home, ["mv", "--", m.src, m.dest]);
						// Both sides are the batch's: it emptied the source and put these exact bytes
						// at the destination, so the rollback only reverts them while they still hold.
						batchLeft.set(m.src, "deleted");
						batchLeft.set(m.dest, fs.readFileSync(destAbs));
						continue;
					}
					if (finalDest === undefined) {
						const st = lstatIdIfAny(destAbs);
						if (st && (st.isSymbolicLink() || !st.isFile())) {
							throw new Error(`xiegent-memory: refusing to write: ${m.dest} is not a regular file`);
						}
						fs.rmSync(destAbs, { force: true });
						batchLeft.set(m.dest, "deleted");
						if (originalExisted.get(m.dest)) await gitAsync(home, ["rm", "-q", "--", m.dest]);
					} else {
						const bytes = Buffer.from(finalDest, "utf8");
						writeAtomicRegularFile(home, destAbs, bytes);
						batchLeft.set(m.dest, bytes);
						await gitAsync(home, ["add", "--", m.dest]);
					}
					if (finalSrc === undefined) {
						const st = lstatIdIfAny(srcAbs);
						if (st && (st.isSymbolicLink() || !st.isFile())) {
							throw new Error(`xiegent-memory: refusing to write: ${m.src} is not a regular file`);
						}
						fs.rmSync(srcAbs, { force: true });
						batchLeft.set(m.src, "deleted");
						if (originalExisted.get(m.src)) await gitAsync(home, ["rm", "-q", "--", m.src]);
					} else {
						const bytes = Buffer.from(finalSrc, "utf8");
						writeAtomicRegularFile(home, srcAbs, bytes);
						batchLeft.set(m.src, bytes);
						await gitAsync(home, ["add", "--", m.src]);
					}
				}
			// A batch whose staged result equals HEAD (for example a consent
			// rewrite that turns a flipped label back into the saved line)
			// has nothing to commit: the write succeeded, HEAD is the result.
			const commitPaths = (await gitAsync(home, ["diff", "--cached", "--name-only", "-z", "--no-renames", "--", ...touched]))
				.split("\0")
				.filter(Boolean);
			if (commitPaths.length > 0) {
				await gitAsync(home, ["commit", "-qm", message, "--", ...commitPaths]);
				committed = true;
			}
		} catch (e: unknown) {
			// Roll back only what this batch wrote: a whole-tree reset would also discard an edit
			// that landed beside the batch (hand edit, another tool) after commitPendingChanges.
			// Index and worktree restore are separate steps so an index error cannot skip the files.
			const rollbackErrors: string[] = [];
			// A timed-out commit may have left its index lock: let its cleanup remove it first.
			await settleGitTimeoutCleanups();
			try {
				await gitAsync(home, ["reset", "-q", "HEAD", "--", ...touched]); // index only: never touches the worktree
			} catch (resetErr: unknown) {
				rollbackErrors.push(`index: ${(resetErr as Error).message}`);
			}
			// Revert a path only while it still holds what this batch left there: a file someone
			// else edited (or a new file someone else changed) is theirs, not the batch's to undo.
			// Each path is restored on its own so one failure cannot skip the rest.
			const keptAsIs: string[] = [];
			const rm = opts?.fsOps?.rmSync ?? ((abs: string) => fs.rmSync(abs, { force: true }));
			const read = opts?.fsOps?.readFileSync ?? ((abs: string) => fs.readFileSync(abs));
			try {
				// The tracked spelling, so a case-flipped target still counts as in HEAD and checks out.
				const trackedTouched = await trackedSpellings(home, touched);
				const inHead = await pathsInHead(home, trackedTouched);
				const revert: string[] = [];
				for (const [i, rel] of touched.entries()) {
					const left = batchLeft.get(rel);
					const abs = path.join(home, rel);
					// A path with no record (a step that failed before it left anything) skips only
					// the ownership comparison; it is still restored below like before.
					if (left !== undefined) {
						let current: Buffer | undefined;
						try {
							current = read(abs);
						} catch (readErr: unknown) {
							const code = (readErr as NodeJS.ErrnoException).code;
							if (code !== "ENOENT" && code !== "ENOTDIR") {
								rollbackErrors.push(`read ${rel}: ${(readErr as Error).message}`);
								continue;
							}
							current = undefined; // ENOENT/ENOTDIR: absent
						}
						// A path someone deleted carries no outside content, so restoring it loses nothing;
						// differing bytes (or a new file someone filled in) are theirs to keep.
						const same = left === "deleted" ? current === undefined : current === undefined || current.equals(left);
						if (!same) {
							keptAsIs.push(rel);
							continue;
						}
					}
					revert.push(rel);
					const trackedRel = trackedTouched[i];
					try {
						if (!originalExisted.get(rel) && !inHead.includes(trackedRel)) rm(abs);
					} catch (rmErr: unknown) {
						// ENOTDIR: the path's parent is a file, so nothing of the batch is there either.
						const code = (rmErr as NodeJS.ErrnoException).code;
						if (code !== "ENOENT" && code !== "ENOTDIR") rollbackErrors.push(`remove ${rel}: ${(rmErr as Error).message}`);
					}
					if (inHead.includes(trackedRel)) {
						try {
							await gitAsync(home, ["checkout", "-q", "-f", "HEAD", "--", trackedRel]);
						} catch (coErr: unknown) {
							rollbackErrors.push(`restore ${rel}: ${(coErr as Error).message}`);
						}
					}
				}
			} catch (restoreErr: unknown) {
				rollbackErrors.push(`files: ${(restoreErr as Error).message}`);
			}
			const rollbackNote = rollbackErrors.length > 0 ? `; rollback errors: ${rollbackErrors.join("; ")}` : "";
			const keptNote = keptAsIs.length > 0 ? `; left as is (changed outside the write): ${keptAsIs.join(", ")}` : "";
			throw new Error(`xiegent-memory: write failed, rolled back (${(e as Error).message})${rollbackNote}${keptNote}`);
		} finally {
			batchOriginals.delete(storeKey);
		}
		committedHead = await gitAsync(home, ["rev-parse", "HEAD"]);
		const batchResult: BatchResult = { commit: committedHead, files: touched };
		// Keep `committed` non-enumerable so callers asserting deepEqual on `{ commit, files }` stay unchanged (#125).
		Object.defineProperty(batchResult, "committed", { value: committed, enumerable: false, configurable: true });
		return batchResult;
	} finally {
		await settleGitTimeoutCleanups();
		releaseLock(home, lock.token);
		endTurn();
		if (committedHead !== undefined && (committed || pendingCommitted || (headBefore !== undefined && committedHead !== headBefore))) {
			notifyAfterCommit(home);
		}
	}
}

/**
 * Append one finished-work entry to this project's `worklog/<YYYY-MM>.md`
 * (R1.1/R1.4/R1.5: cleanup, then applyWrite's lock, secret screen and commit).
 * The memory tool's add-worklog and the R3 fallback writer both call this.
 */
export async function appendWorklog(home: string, cwd: string, text: string, now: Date = new Date()): Promise<{ commit: string; rel: string }> {
	const res = await applyWrite(home, { scope: "project", target: "worklog", action: "add", text, cwd, now, message: "memory: add project worklog" });
	return { commit: res.commit, rel: res.file };
}

/** Whole month file for a worklog read; `(no entries)` when that month has none yet (R1.2). */
export function readWorklog(home: string, cwd: string, month: string): string {
	if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error(WORKLOG_TARGET_ERROR);
	try {
		return fs.readFileSync(path.join(home, worklogRelPath(cwd, month)), "utf8");
	} catch {
		return "(no entries)";
	}
}

export async function applyWrite(home: string, req: WriteRequest, lockWaitMs?: number, consent?: ConsentReviewer): Promise<WriteResult> {
	const target = parseTarget(req.target);
	if ((target.kind === "worklog" || target.kind === "worklog-month") && req.scope !== "project") throw new Error(WORKLOG_TARGET_ERROR);
	const result = await applyBatch(home, [req], { message: req.message ?? `memory: ${req.action} ${req.scope} ${req.target}`, lockWaitMs, consent });
	return { file: result.files[0], commit: result.commit };
}

/** Full HEAD commit of the memory repo, or "" when there is none yet. */
export function headCommit(home: string): string {
	try {
		return git(home, ["rev-parse", "HEAD"]);
	} catch {
		return "";
	}
}

export interface LedgerMutation<T> {
	/** The new ledger text, or undefined to write nothing. */
	next: string | undefined;
	result: T;
	/** Renames inside the repo (a corrupt ledger moved aside), committed with the write. */
	moves?: { fromRel: string; toRel: string }[];
}

/**
 * One ledger transaction on applyBatch's skeleton (ensureRepo, the same
 * lock, pending-changes commit): read, mutate, screen, write through a
 * temp file plus rename, commit "agreements: +1". A failure restores each
 * touched path's original bytes in its own try, so one restore failing
 * cannot skip the others, and the index reset is separate again.
 */
export async function updateLedger<T>(
	home: string,
	scope: Scope,
	cwd: string,
	mutate: (text: string | undefined, rel: string) => LedgerMutation<T>,
	opts?: {
		lockWaitMs?: number;
		fsOps?: {
			writeFileSync?: (abs: string, data: string) => void;
			renameSync?: (from: string, to: string) => void;
		};
	},
): Promise<T> {
	const { lock, endTurn } = await acquireWriteLock(home, opts?.lockWaitMs);
	let headBefore = "";
	let headAfter: string | undefined;
	try {
		headBefore = await gitAsync(home, ["rev-parse", "HEAD"]);
		const identity = scope === "project" ? await projectIdentityAsync(cwd) : undefined;
		const rel = scope === "global" ? "global/agreements.json" : `projects/${identity!.id}/agreements.json`;
		const preCheckLedger = (): void => {
			if (identity) assertSafeTargetTree(home, identity.id);
			assertSafeScopeRel(home, rel);
		};
		preCheckLedger();
		await runMigration(migrateLineEndings(home));
		await commitPendingChanges(home);
		preCheckLedger();
		const abs = path.join(home, rel);
		const before = readBytes(abs);
		const { next, result, moves } = mutate(before?.toString("utf8"), rel);
		const moveList = moves ?? [];
		if (next === undefined && moveList.length === 0) {
			headAfter = await gitAsync(home, ["rev-parse", "HEAD"]);
			return result;
		}
		for (const m of moveList) {
			assertSafeScopeRel(home, m.fromRel);
			assertSafeScopeRel(home, m.toRel);
		}
		if (next !== undefined) {
			const bodyCheck = screenMemory(next);
			if (!bodyCheck.ok) {
				throw new Error(`xiegent-memory: refusing to write; result rejected by the secret screen (${bodyCheck.reason})`);
			}
		}
		const touched = [...new Set([rel, ...moveList.flatMap((m) => [m.fromRel, m.toRel])])];
		const originals = new Map<string, Buffer | undefined>(touched.map((r) => [r, r === rel ? before : readBytes(path.join(home, r))]));
		const rename = opts?.fsOps?.renameSync ?? ((a: string, b: string) => fs.renameSync(a, b));
		try {
			for (const m of moveList) {
				assertSafeScopeRel(home, m.fromRel);
				assertSafeScopeRel(home, m.toRel);
				const fromAbs = path.join(home, m.fromRel);
				const toAbs = path.join(home, m.toRel);
				makeSafeDirs(home, path.dirname(toAbs));
				rename(fromAbs, toAbs);
				await gitAsync(home, ["add", "--", m.toRel]);
				try {
					await gitAsync(home, ["add", "-A", "--", m.fromRel]);
				} catch {
					/* an untracked source stages nothing for its old path */
				}
			}
			if (next !== undefined) {
				writeAtomicRegularFile(home, abs, Buffer.from(next, "utf8"), { mode: 0o600, fsOps: opts?.fsOps });
				await gitAsync(home, ["add", "--", rel]);
			}
			const commitPaths = (await gitAsync(home, ["diff", "--cached", "--name-only", "-z", "--no-renames", "--", ...touched]))
				.split("\0")
				.filter(Boolean);
			if (commitPaths.length > 0) await gitAsync(home, ["commit", "-qm", "agreements: +1", "--", ...commitPaths]);
		} catch (e: unknown) {
			await settleGitTimeoutCleanups(); // a timed-out commit's index lock goes first
			try {
				await gitAsync(home, ["reset", "-q", "HEAD", "--", ...touched]);
			} catch {
				/* the file restores below still run */
			}
			for (const r of touched) {
				try {
					const orig = originals.get(r);
					const p = path.join(home, r);
					const st = lstatIdIfAny(p);
					if (orig === undefined) {
						if (st && !st.isSymbolicLink() && st.isFile()) fs.rmSync(p, { force: true });
					} else {
						if (st && (st.isSymbolicLink() || !st.isFile())) continue;
						writeAtomicRegularFile(home, p, orig);
					}
				} catch {
					/* one path's restore failing must not skip the rest */
				}
			}
			throw e;
		}
		headAfter = await gitAsync(home, ["rev-parse", "HEAD"]);
		return result;
	} finally {
		await settleGitTimeoutCleanups();
		releaseLock(home, lock.token);
		endTurn();
		if (headAfter !== undefined && headAfter !== headBefore) notifyAfterCommit(home);
	}
}

// ---------------------------------------------------------------- reads & search

export function readRules(home: string, scope: Scope, cwd: string, project?: ProjectIdentity): string {
	try {
		const file = scope === "project" && project ? path.join(home, "projects", project.id, "rules.md") : rulesPath(home, scope, cwd);
		return fs.readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

const NOTE_BODY_CACHE_MAX = 2000;

export function createNoteBodyCache(): { get(absPath: string): string } {
	const entries = new Map<string, { mtimeMs: number; size: number; body: string }>();
	return {
		get(absPath: string): string {
			try {
				const st = fs.statSync(absPath);
				const hit = entries.get(absPath);
				if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.body;
				const body = fs.readFileSync(absPath, "utf8");
				if (entries.size >= NOTE_BODY_CACHE_MAX) entries.clear();
				entries.set(absPath, { mtimeMs: st.mtimeMs, size: st.size, body });
				return body;
			} catch (err) {
				entries.delete(absPath);
				throw err;
			}
		},
	};
}

export function readNote(home: string, scope: Scope, cwd: string, name: string): string {
	const t = parseTarget(`notes/${name}`);
	if (t.kind !== "notes") throw new Error(`xiegent-memory: bad note name ${JSON.stringify(name)}`);
	return fs.readFileSync(path.join(notesDir(home, scope, cwd), t.name), "utf8");
}

export interface NoteEntry {
	name: string;
	description: string;
}

export interface NoteStat {
	name: string;
	description: string;
	bytes: number;
	mtimeMs: number;
}

// Same-process listings use the original note contents until commit or rollback.
type OriginalNote = { text: string; stat: fs.Stats };
const batchOriginals = new Map<string, Map<string, OriginalNote | undefined>>();

function noteOriginals(home: string) {
	if (batchOriginals.size === 0) return undefined;
	try {
		return batchOriginals.get(fs.realpathSync.native(home));
	} catch {
		return undefined; // a listing may refer to a store that does not exist yet
	}
}

export function listNotes(home: string, scope: Scope, cwd: string): NoteEntry[] {
	let dir: string;
	let files: string[];
	try {
		dir = notesDir(home, scope, cwd);
		files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
	} catch {
		return [];
	}
	const originals = noteOriginals(home);
	const prefix = path.relative(home, dir).split(path.sep).join("/") + "/";
	if (originals) {
		const names = new Set(files);
		for (const [rel, before] of originals) {
			if (path.posix.dirname(rel) + "/" !== prefix || !rel.endsWith(".md")) continue;
			const name = path.posix.basename(rel);
			if (before === undefined) names.delete(name);
			else names.add(name);
		}
		files = [...names].sort();
	}
	return files.map((f) => {
		try {
			const original = originals?.get(prefix + f)?.text;
			if (original !== undefined) return { name: f, description: parseRules(original).description };
			return { name: f, description: noteDescription(path.join(dir, f)) };
		} catch {
			return { name: f, description: "" };
		}
	});
}

/**
 * Note descriptions by file, reused while the file keeps its stat (mtime, size, inode): recall lists
 * every note on each query (each edit, write and bash call), and reading and parsing them all was
 * most of that time. A changed file has a new stat, so the next listing reads it again.
 */
const descriptionCache = caches.description;

/**
 * A file changed this close to the read may change again within the same timestamp tick, with the same size, and
 * keep its stat (git's "racily clean" entries): such an entry is read again until it is older than this.
 * The change time (ctime) is in the stamp too, so restoring the mtime after a write does not hide it.
 */
const RACY_MS = 2_000;

function noteDescription(file: string): string {
	const st = fs.statSync(file);
	const stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
	const hit = descriptionCache.get(file);
	if (hit && hit.trusted && hit.stamp === stamp) return hit.description;
	const readAt = Date.now();
	const description = parseRules(fs.readFileSync(file, "utf8")).description;
	if (descriptionCache.size >= 4096) descriptionCache.clear();
	descriptionCache.set(file, { stamp, description, trusted: readAt - Math.max(st.mtimeMs, st.ctimeMs) >= RACY_MS });
	return description;
}

/** listNotes plus file size and mtime. The notes/archive/ subfolder is never included (listNotes is not recursive). */
export function statNotes(home: string, scope: Scope, cwd: string): NoteStat[] {
	const dir = notesDir(home, scope, cwd);
	const originals = noteOriginals(home);
	const out: NoteStat[] = [];
	for (const n of listNotes(home, scope, cwd)) {
		try {
			const abs = path.join(dir, n.name);
			const st = originals?.get(path.relative(home, abs).split(path.sep).join("/"))?.stat ?? fs.statSync(abs);
			if (!st.isFile()) continue;
			out.push({ name: n.name, description: n.description, bytes: st.size, mtimeMs: st.mtimeMs });
		} catch {
			continue;
		}
	}
	return out;
}

export function recentCommits(home: string, n: number = 5): string[] {
	try {
		return git(home, ["log", `--max-count=${n}`, "--format=%h %s"]).split("\n").filter(Boolean);
	} catch {
		return [];
	}
}

export interface SearchHit {
	scope: Scope;
	name: string;
	description: string;
	excerpt: string;
}

/** Phase 1 search: case-insensitive substring over note descriptions and bodies. */
export function searchNotes(home: string, query: string, cwd?: string, scopes?: Scope[]): SearchHit[] {
	const q = query.toLowerCase();
	const list: Scope[] = scopes ?? ["global", "project"];
	const originals = noteOriginals(home);
	const out: SearchHit[] = [];
	for (const scope of list) {
		if (cwd === undefined) {
			if (scope === "project") continue;
		}
		const dir = notesDir(home, scope, cwd ?? "");
		for (const n of listNotes(home, scope, cwd ?? "")) {
			let body = "";
			try {
				const abs = path.join(dir, n.name);
				body = originals?.get(path.relative(home, abs).split(path.sep).join("/"))?.text ?? fs.readFileSync(abs, "utf8");
			} catch {
				continue;
			}
			if (!`${n.description}\n${body}`.toLowerCase().includes(q)) continue;
			const line = `${n.description}\n${body}`.split("\n").find((l) => l.toLowerCase().includes(q)) ?? n.description;
			out.push({ scope, name: n.name, description: n.description, excerpt: line.trim().slice(0, 200) });
		}
	}
	return out;
}

// ---------------------------------------------------------------- wiki & raw store (ai-docs)

export interface WikiProposal {
	scope: Scope;
	target: string;
	action: "put";
	text: string;
	reason?: string;
	/** The name was cut to fit (shortenWikiTarget): it is a new page, so it must not land on one that exists. */
	shortened?: true;
}

export interface WikiBatchResult {
	commit: string;
	committed: boolean;
	added: number;
	updated: number;
	applied: number;
	targets: string[];
	dropped: string[];
	lintByScope: Partial<Record<Scope, WikiLintResult>>;
	lintFindings: string[];
}

export class MissingExistingPageError extends Error {
	readonly missingExistingPath: string;
	readonly scope: Scope;
	readonly target: string;
	constructor(rel: string, scope: Scope, target: string) {
		super(`xiegent-memory: existing wiki page ${scope}/${target} was not in ingest input`);
		this.name = "MissingExistingPageError";
		this.missingExistingPath = rel;
		this.scope = scope;
		this.target = target;
	}
}

export interface StoredWikiPage {
	scope: Scope;
	folder: WikiFolder;
	slug: string;
	target: string;
	relPath: string;
	title: string;
	updated: string;
	summary: string;
	sources: string[];
	trust: WikiTrust;
	body: string;
	rawText: string;
	sha256: string;
}

function sha256Hex(bytes: Buffer): string {
	return crypto.createHash("sha256").update(bytes).digest("hex");
}

function listRegularMdNames(dir: string): Set<string> {
	const out = new Set<string>();
	let entries: string[];
	try {
		const st = lstatIdIfAny(dir);
		if (!st || st.isSymbolicLink() || !st.isDirectory()) return out;
		entries = fs.readdirSync(dir);
	} catch {
		return out;
	}
	for (const name of entries) {
		if (!name.endsWith(".md")) continue;
		const st = lstatIdIfAny(path.join(dir, name));
		if (st && !st.isSymbolicLink() && st.isFile()) out.add(name);
	}
	return out;
}

function readRegularUtf8(abs: string): string | undefined {
	try {
		const r = readRegularFile(abs);
		return r.kind === "file" ? r.bytes.toString("utf8") : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Parsed wiki pages by folder and file name, reused while the file keeps its lstat identity (device,
 * inode, size, mtime and ctime in ns). Recall lists every page on each prompt and each throttled
 * edit, write and bash call, and opening, hashing and parsing all of them blocked the session for
 * about a second at 800 pages. Every listing still lstats each file, so a link or a non-file is
 * skipped as before. A page changed less than RACY_MS before it was read is not kept (see RACY_MS):
 * the later of mtime and ctime counts, so a writer that restores the mtime cannot make it look settled.
 * Kept in storeCaches() so it survives /reload. A copy loaded by /reload brings its own wiki parser, so a page
 * parsed by another copy's parser is parsed again from its kept text: the file is not read again.
 */
const WIKI_CACHE_DIRS_MAX = 64;
type CachedWikiPage = {
	id: string;
	rawText: string;
	sha256: string;
	parse: typeof parseWikiPageLoose;
	parsed: ReturnType<typeof parseWikiPageLoose>;
};
const wikiPageCache = caches.wikiPages;
const wikiStatId = (st: fs.BigIntStats): string => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;

/** Lists all regular wiki pages in `scope`, skipping symlinks (R1, 10절 Note 1). */
export function listWikiPages(home: string, scope: Scope, cwd: string): StoredWikiPage[] {
	const base = wikiDir(home, scope, cwd);
	const baseStat = lstatIdIfAny(base);
	if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) return [];
	const prefix = scope === "global" ? "global" : `projects/${projectId(cwd)}`;
	const out: StoredWikiPage[] = [];
	for (const folder of WIKI_FOLDERS) {
		const dir = path.join(base, folder);
		const dirStat = lstatIdIfAny(dir);
		if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
		let files: string[];
		try {
			files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
		} catch {
			continue;
		}
		const cached = wikiPageCache.get(dir);
		const kept = new Map<string, CachedWikiPage>();
		for (const file of files) {
			const target = `wiki/${folder}/${file}`;
			const parsedTarget = parseWikiTarget(target);
			if (!parsedTarget) continue;
			const abs = path.join(dir, file);
			const st = lstatIdIfAny(abs);
			if (!st || !st.isFile()) continue;
			const id = wikiStatId(st);
			let page = cached?.get(file);
			if (page?.id === id) {
				if (page.parse !== parseWikiPageLoose) {
					page = { ...page, parse: parseWikiPageLoose, parsed: parseWikiPageLoose(page.rawText, parsedTarget.slug) };
				}
				kept.set(file, page);
			} else {
				const readAt = Date.now();
				let read: ReturnType<typeof readRegularFile>;
				try {
					read = readRegularFile(abs);
				} catch {
					continue;
				}
				if (read.kind !== "file") continue;
				const text = read.bytes.toString("utf8");
				page = { id, rawText: text, sha256: sha256Hex(read.bytes), parse: parseWikiPageLoose, parsed: parseWikiPageLoose(text, parsedTarget.slug) };
				if (readAt - Number(st.mtimeMs > st.ctimeMs ? st.mtimeMs : st.ctimeMs) >= RACY_MS) kept.set(file, page);
			}
			const { parsed, rawText } = page;
			out.push({
				scope,
				folder,
				slug: parsedTarget.slug,
				target,
				relPath: `${prefix}/${target}`,
				title: parsed.title,
				updated: parsed.updated,
				summary: parsed.summary,
				sources: [...parsed.sources],
				trust: parsed.trust,
				body: parsed.body,
				rawText,
				sha256: page.sha256,
			});
		}
		if (kept.size === 0) wikiPageCache.delete(dir);
		else {
			if (!wikiPageCache.has(dir) && wikiPageCache.size >= WIKI_CACHE_DIRS_MAX) wikiPageCache.clear();
			wikiPageCache.set(dir, kept);
		}
	}
	return out;
}

export function readWikiLog(home: string, scope: Scope, cwd: string): string {
	return readRegularUtf8(wikiLogPath(home, scope, cwd)) ?? "";
}

/** Reads `wiki/index.md` or `wiki/<folder>/<slug>.md` (never following symlinks). */
export function readWikiFile(home: string, scope: Scope, cwd: string, target: string): { text: string; relPath: string; external: boolean } {
	const parsed = parseTarget(target);
	const prefix = scope === "global" ? "global" : `projects/${projectId(cwd)}`;
	if (parsed.kind === "wiki-index") {
		const abs = wikiIndexPath(home, scope, cwd);
		const r = readRegularFile(abs);
		if (r.kind === "other") throw new Error("xiegent-memory: wiki/index.md is not a regular file");
		const text = r.kind === "file" ? r.bytes.toString("utf8") : "(empty)";
		const pages = listWikiPages(home, scope, cwd);
		const external = pages.some((p) => p.trust === "external");
		return { text, relPath: `${prefix}/wiki/index.md`, external };
	}
	if (parsed.kind !== "wiki") throw new Error("xiegent-memory: bad wiki target");
	const abs = path.join(wikiDir(home, scope, cwd), parsed.folder, parsed.fileName);
	const r = readRegularFile(abs);
	if (r.kind === "missing") throw new Error(`xiegent-memory: no such wiki page ${target}`);
	if (r.kind === "other") throw new Error(`xiegent-memory: ${target} is not a regular file`);
	const text = r.bytes.toString("utf8");
	const info = parseWikiPageLoose(text, parsed.slug);
	return { text, relPath: `${prefix}/${target}`, external: info.trust === "external" };
}

/** Reads `raw/<name>.md` (never following symlinks; always marked external). */
export function readRawFile(home: string, scope: Scope, cwd: string, target: string): { text: string; relPath: string; external: true } {
	const parsed = parseTarget(target);
	if (parsed.kind !== "raw") throw new Error("xiegent-memory: bad raw target");
	const prefix = scope === "global" ? "global" : `projects/${projectId(cwd)}`;
	const abs = path.join(rawDir(home, scope, cwd), parsed.name);
	const r = readRegularFile(abs);
	if (r.kind === "missing") throw new Error(`xiegent-memory: no such raw file ${target}`);
	if (r.kind === "other") throw new Error(`xiegent-memory: ${target} is not a regular file`);
	return { text: r.bytes.toString("utf8"), relPath: `${prefix}/raw/${parsed.name}`, external: true };
}

export interface PendingRawFile {
	scope: Scope;
	stem: string;
	name: string;
	relPath: string;
	bytes: number;
	text: string;
	addedAt: string;
	order: number;
}

/**
 * Unprocessed raw files across both scopes in oldest-first order (R6, R11).
 * Skips symlinks and missing files.
 */
export function listPendingRaw(home: string, cwd: string): PendingRawFile[] {
	const out: PendingRawFile[] = [];
	let order = 0;
	for (const scope of ["global", "project"] as Scope[]) {
		const logText = readWikiLog(home, scope, cwd);
		if (!logText) continue;
		const parsed = parseWikiLog(logText);
		const timeByStem = new Map<string, string>();
		for (const a of parsed.rawAdds) {
			if (!timeByStem.has(a.name)) timeByStem.set(a.name, a.time);
		}
		const pending = pendingRawNamesFromLog(logText);
		const dir = rawDir(home, scope, cwd);
		const prefix = scope === "global" ? "global" : `projects/${projectId(cwd)}`;
		for (const stem of pending) {
			const name = `${stem}.md`;
			const abs = path.join(dir, name);
			let r: ReturnType<typeof readRegularFile>;
			try {
				r = readRegularFile(abs);
			} catch {
				continue;
			}
			if (r.kind !== "file") continue;
			const text = r.bytes.toString("utf8");
			out.push({
				scope,
				stem,
				name,
				relPath: `${prefix}/raw/${name}`,
				bytes: r.bytes.length,
				text,
				addedAt: timeByStem.get(stem) ?? "",
				order: order++,
			});
		}
	}
	out.sort((a, b) => a.addedAt.localeCompare(b.addedAt) || a.order - b.order);
	return out;
}

export interface WikiIndexLineItem {
	id: string;
	scope: Scope;
	line: string;
}

export function listWikiIndexLines(home: string, cwd: string): WikiIndexLineItem[] {
	const out: WikiIndexLineItem[] = [];
	for (const scope of ["global", "project"] as Scope[]) {
		const text = readRegularUtf8(wikiIndexPath(home, scope, cwd));
		if (!text) continue;
		let idx = 0;
		for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
			const trimmed = rawLine.trim();
			if (!trimmed.startsWith("- [[")) continue;
			out.push({ id: `${scope}:${idx++}`, scope, line: `${scope}: ${trimmed}` });
		}
	}
	return out;
}

export interface WikiSearchHit {
	kind: "wiki" | "raw";
	scope: Scope;
	relPath: string;
	title: string;
	/** The page's one-line description; empty for a raw file. */
	summary: string;
	excerpt: string;
	external: boolean;
}

export function searchWikiAndRaw(home: string, query: string, cwd?: string, scopes?: Scope[]): WikiSearchHit[] {
	const q = query.toLowerCase();
	const list: Scope[] = scopes ?? ["global", "project"];
	const out: WikiSearchHit[] = [];
	for (const scope of list) {
		if (cwd === undefined && scope === "project") continue;
		const effectiveCwd = cwd ?? "";
		for (const p of listWikiPages(home, scope, effectiveCwd)) {
			// Mask whole text before searching or slicing so secrets straddling
			// the 200-char excerpt boundary can never leak a partial prefix (R8).
			const maskedTitle = maskMemory(p.title);
			const maskedSummary = maskMemory(p.summary);
			const maskedBody = maskMemory(p.body);
			const haystack = `${maskedTitle}\n${maskedSummary}\n${maskedBody}`;
			if (!haystack.toLowerCase().includes(q)) continue;
			const line = haystack.split("\n").find((l) => l.toLowerCase().includes(q)) ?? maskedSummary;
			out.push({
				kind: "wiki",
				scope,
				relPath: p.relPath,
				title: maskedTitle,
				summary: maskedSummary,
				excerpt: line.trim().slice(0, 200),
				external: p.trust === "external",
			});
		}
		const dir = rawDir(home, scope, effectiveCwd);
		const dirStat = lstatIdIfAny(dir);
		if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
		const prefix = scope === "global" ? "global" : `projects/${projectId(effectiveCwd)}`;
		let files: string[];
		try {
			files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
		} catch {
			continue;
		}
		for (const file of files) {
			if (!parseRawTarget(`raw/${file}`)) continue;
			let r: ReturnType<typeof readRegularFile>;
			try {
				r = readRegularFile(path.join(dir, file));
			} catch {
				continue;
			}
			if (r.kind !== "file") continue;
			// Mask whole file before searching or slicing (R8).
			const text = maskMemory(r.bytes.toString("utf8"));
			const haystack = `${file}\n${text}`;
			if (!haystack.toLowerCase().includes(q)) continue;
			const line = haystack.split("\n").find((l) => l.toLowerCase().includes(q)) ?? file;
			out.push({
				kind: "raw",
				scope,
				relPath: `${prefix}/raw/${file}`,
				title: file,
				summary: "",
				excerpt: line.trim().slice(0, 200),
				external: true,
			});
		}
	}
	return out;
}

function appendLogLines(existing: string | undefined, lines: readonly string[]): string {
	const base = (existing ?? "").replace(/\r\n/g, "\n");
	const sep = base.length === 0 || base.endsWith("\n") ? "" : "\n";
	return `${base}${sep}${lines.join("\n")}\n`;
}

function collectScopeLintAndIndex(
	home: string,
	scope: Scope,
	cwd: string,
	virtualPages: ReadonlyMap<string, string>,
	rawFailedCount: number,
): { indexText: string; pageCount: number; lint: WikiLintResult } {
	const prefix = scope === "global" ? "global" : `projects/${projectId(cwd)}`;
	const existing = listWikiPages(home, scope, cwd);
	const byKey = new Map<string, { folder: WikiFolder; slug: string; title: string; summary: string; updated: string; sources: string[]; body: string }>();
	for (const p of existing) {
		byKey.set(`${p.folder}/${p.slug}`, {
			folder: p.folder,
			slug: p.slug,
			title: p.title,
			summary: p.summary,
			updated: p.updated,
			sources: p.sources,
			body: p.body,
		});
	}
	const wikiPrefix = `${prefix}/wiki/`;
	for (const [rel, text] of virtualPages) {
		if (!rel.startsWith(wikiPrefix)) continue;
		const subTarget = `wiki/${rel.slice(wikiPrefix.length)}`;
		const pt = parseWikiTarget(subTarget);
		if (!pt) continue;
		const parsed = parseWikiPageLoose(text, pt.slug);
		byKey.set(`${pt.folder}/${pt.slug}`, {
			folder: pt.folder,
			slug: pt.slug,
			title: parsed.title,
			summary: parsed.summary,
			updated: parsed.updated,
			sources: parsed.sources,
			body: parsed.body,
		});
	}
	const indexEntries: WikiIndexEntry[] = [];
	const lintPages: WikiLintPage[] = [];
	for (const p of byKey.values()) {
		indexEntries.push({ folder: p.folder, slug: p.slug, title: p.title, summary: p.summary, updated: p.updated });
		lintPages.push({ folder: p.folder, slug: p.slug, sources: p.sources, body: p.body });
	}
	const rawFiles = listRegularMdNames(rawDir(home, scope, cwd));
	const noteFiles = listRegularMdNames(notesDir(home, scope, cwd));
	const lint = lintWikiScope({ pages: lintPages, rawFiles, noteFiles, rawFailedCount });
	return { indexText: buildWikiIndex(indexEntries), pageCount: byKey.size, lint };
}

async function writeAndCommitTouched(
	home: string,
	touched: readonly string[],
	virtual: ReadonlyMap<string, string>,
	originalExisted: ReadonlyMap<string, boolean>,
	message: string,
): Promise<boolean> {
	const batchLeft = new Map<string, Buffer>();
	try {
		for (const rel of touched) {
			const next = virtual.get(rel);
			if (next === undefined) continue;
			const abs = path.join(home, rel);
			const bytes = Buffer.from(next, "utf8");
			writeAtomicRegularFile(home, abs, bytes);
			batchLeft.set(rel, bytes);
			await gitAsync(home, ["add", "--", rel]);
		}
		const commitPaths = (await gitAsync(home, ["diff", "--cached", "--name-only", "-z", "--no-renames", "--", ...touched]))
			.split("\0")
			.filter(Boolean);
		if (commitPaths.length > 0) {
			await gitAsync(home, ["commit", "-qm", message, "--", ...commitPaths]);
			return true;
		}
		return false;
	} catch (e: unknown) {
		await settleGitTimeoutCleanups();
		try {
			await gitAsync(home, ["reset", "-q", "HEAD", "--", ...touched]);
		} catch {
			/* continue restoring files */
		}
		try {
			const trackedTouched = await trackedSpellings(home, [...touched]);
			const inHead = await pathsInHead(home, trackedTouched);
			for (const [i, rel] of touched.entries()) {
				const left = batchLeft.get(rel);
				const abs = path.join(home, rel);
				if (left !== undefined) {
					let cur: Buffer | undefined;
					try {
						cur = fs.readFileSync(abs);
					} catch (readErr: unknown) {
						const code = (readErr as NodeJS.ErrnoException).code;
						if (code !== "ENOENT" && code !== "ENOTDIR") continue;
					}
					if (cur !== undefined && !cur.equals(left)) continue;
				}
				const trackedRel = trackedTouched[i];
				if (!originalExisted.get(rel) && !inHead.includes(trackedRel)) {
					try {
						fs.rmSync(abs, { force: true });
					} catch {
						/* best-effort rollback */
					}
				}
				if (inHead.includes(trackedRel)) {
					try {
						await gitAsync(home, ["checkout", "-q", "-f", "HEAD", "--", trackedRel]);
					} catch {
						/* best-effort rollback */
					}
				}
			}
		} catch {
			/* best-effort rollback */
		}
		throw new Error(`xiegent-memory: wiki write failed, rolled back (${(e as Error).message})`);
	}
}

export interface ApplyWikiBatchOpts {
	cwd: string;
	trigger: WikiTrigger;
	proposals: readonly unknown[];
	expect: Hashes;
	raw?: { scope: Scope; stem: string };
	now?: Date;
	lockWaitMs?: number;
}

/**
 * Validates and commits one wiki ingest batch atomically (R1, R2, R5, R6, R9).
 * Validates ALL proposals first before capping to 8; never quotes model values in errors.
 */
export async function applyWikiBatch(home: string, opts: ApplyWikiBatchOpts): Promise<WikiBatchResult> {
	const hasRawInRun = Boolean(opts.raw);
	const validated: { scope: Scope; target: string; text: string; shortened: boolean }[] = [];
	for (let i = 0; i < opts.proposals.length; i++) {
		const rawItem = opts.proposals[i];
		if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
			throw new Error(`xiegent-memory: wiki proposal ${i}: invalid proposal shape`);
		}
		const rec = rawItem as Record<string, unknown>;
		if (rec.scope !== "global" && rec.scope !== "project") {
			throw new Error(`xiegent-memory: wiki proposal ${i}: invalid scope`);
		}
		if (rec.action !== "put") {
			throw new Error(`xiegent-memory: wiki proposal ${i}: invalid action`);
		}
		if (typeof rec.target !== "string" || !parseWikiTarget(rec.target)) {
			throw new Error(`xiegent-memory: wiki proposal ${i}: invalid target`);
		}
		if (typeof rec.text !== "string") {
			throw new Error(`xiegent-memory: wiki proposal ${i}: missing text`);
		}
		const check = validateWikiPage(rec.target, rec.text, { hasRawInRun });
		if (!check.ok) {
			throw new Error(`xiegent-memory: ${check.error}`);
		}
		validated.push({ scope: rec.scope, target: rec.target, text: rec.text, shortened: rec.shortened === true });
	}

	const accepted = validated.slice(0, WIKI_MAX_PUTS_PER_RUN);
	const droppedItems = validated.slice(WIKI_MAX_PUTS_PER_RUN);
	if (accepted.length === 0 && !opts.raw) {
		return {
			commit: headCommit(home),
			committed: false,
			added: 0,
			updated: 0,
			applied: 0,
			targets: [],
			dropped: [],
			lintByScope: {},
			lintFindings: [],
		};
	}

	const { lock, endTurn } = await acquireWriteLock(home, opts.lockWaitMs);
	let headBefore = "";
	let committedHead: string | undefined;
	try {
		headBefore = await gitAsync(home, ["rev-parse", "HEAD"]);
		const affectedScopes = new Set<Scope>();
		for (const item of accepted) affectedScopes.add(item.scope);
		for (const item of droppedItems) affectedScopes.add(item.scope);
		if (opts.raw) affectedScopes.add(opts.raw.scope);

		let identity: ProjectIdentity | undefined;
		if (affectedScopes.has("project")) {
			identity = await projectIdentityAsync(opts.cwd);
			assertSafeTargetTree(home, identity.id);
		}
		const scopePrefix = (scope: Scope): string => (scope === "global" ? "global" : `projects/${identity!.id}`);

		const preCheckPaths = (): void => {
			if (identity) assertSafeTargetTree(home, identity.id);
			for (const item of accepted) {
				assertSafeScopeRel(home, `${scopePrefix(item.scope)}/${item.target}`, { allowNonDirParentFile: true });
			}
			for (const scope of affectedScopes) {
				assertSafeScopeRel(home, `${scopePrefix(scope)}/wiki/index.md`, { allowNonDirParentFile: true });
				assertSafeScopeRel(home, `${scopePrefix(scope)}/wiki/log.md`, { allowNonDirParentFile: true });
			}
		};

		preCheckPaths();
		await runMigration(migrateLineEndings(home));
		await commitPendingChanges(home);
		preCheckPaths();

		const pendingMeta = new Map<string, string>();
		if (identity) {
			const pending = await prepareProject(home, identity, opts.cwd);
			if (pending) pendingMeta.set(pending.rel, pending.text);
		}

		const virtual = new Map<string, string>();
		for (const [rel, text] of pendingMeta) virtual.set(rel, text);
		const touchedSet = new Set<string>(pendingMeta.keys());
		const originalExisted = new Map<string, boolean>();
		const existingBefore = new Map<string, boolean>();
		const trustByRel = new Map<string, WikiTrust>();
		const scopeAdded = new Map<Scope, Set<string>>();
		const scopeUpdated = new Map<Scope, Set<string>>();
		for (const scope of affectedScopes) {
			scopeAdded.set(scope, new Set());
			scopeUpdated.set(scope, new Set());
		}

		for (const item of accepted) {
			const rel = `${scopePrefix(item.scope)}/${item.target}`;
			const abs = path.join(home, rel);
			if (!existingBefore.has(rel)) {
				const r = readRegularFile(abs);
				if (r.kind === "other") {
					throw new Error(`xiegent-memory: refusing to write: ${rel} is not a regular file`);
				}
				if (r.kind === "file") {
					if (item.shortened) {
						throw new Error("xiegent-memory: a wiki page name was too long, and cut to fit another page has that name; choose one of at most 64 characters");
					}
					const actualSha = sha256Hex(r.bytes);
					const expected = rel in opts.expect ? opts.expect[rel] : undefined;
					if (expected === undefined || expected === null) {
						throw new MissingExistingPageError(rel, item.scope, item.target);
					}
					if (expected !== actualSha) {
						throw new Error(`xiegent-memory: stale wiki snapshot for ${item.scope}/${item.target}`);
					}
					existingBefore.set(rel, true);
					originalExisted.set(rel, true);
					trustByRel.set(rel, parseWikiPageLoose(r.bytes.toString("utf8")).trust);
				} else {
					if (rel in opts.expect && opts.expect[rel] !== null) {
						throw new Error(`xiegent-memory: stale wiki snapshot for ${item.scope}/${item.target}`);
					}
					existingBefore.set(rel, false);
					originalExisted.set(rel, false);
				}
			}

			const headTrust = trustByRel.get(rel);
			const check = validateWikiPage(item.target, item.text, { hasRawInRun, headTrust });
			if (!check.ok) {
				throw new Error(`xiegent-memory: ${check.error}`);
			}
			trustByRel.set(rel, check.trust);
			virtual.set(rel, check.finalText);
			touchedSet.add(rel);
			if (existingBefore.get(rel)) scopeUpdated.get(item.scope)!.add(rel);
			else scopeAdded.get(item.scope)!.add(rel);
		}

		const now = opts.now ?? new Date();
		const lintByScope: Partial<Record<Scope, WikiLintResult>> = {};
		const lintFindings: string[] = [];

		for (const scope of affectedScopes) {
			const pfx = scopePrefix(scope);
			const logRel = `${pfx}/wiki/log.md`;
			const idxRel = `${pfx}/wiki/index.md`;
			const logAbs = path.join(home, logRel);
			const idxAbs = path.join(home, idxRel);
			const logRead = readRegularFile(logAbs);
			if (logRead.kind === "other") throw new Error(`xiegent-memory: refusing to write: ${logRel} is not a regular file`);
			const idxRead = readRegularFile(idxAbs);
			if (idxRead.kind === "other") throw new Error(`xiegent-memory: refusing to write: ${idxRel} is not a regular file`);
			const curLogText = logRead.kind === "file" ? logRead.bytes.toString("utf8") : undefined;
			originalExisted.set(logRel, logRead.kind === "file");
			originalExisted.set(idxRel, idxRead.kind === "file");

			const parsedLog = parseWikiLog(curLogText ?? "");
			const { indexText, pageCount, lint } = collectScopeLintAndIndex(home, scope, opts.cwd, virtual, parsedLog.rawFailed.length);
			lintByScope[scope] = lint;
			for (const f of lint.findings) {
				if (lintFindings.length < 20) lintFindings.push(`${scope}: ${f}`);
			}

			if (pageCount > 0 || idxRead.kind === "file") {
				virtual.set(idxRel, indexText);
				touchedSet.add(idxRel);
			}

			const scopeDropped = droppedItems.filter((d) => d.scope === scope).map((d) => d.target);
			const scopeRaw = opts.raw && opts.raw.scope === scope ? [opts.raw.stem] : [];
			const newLines: string[] = [
				formatLogLine({
					kind: "ingest",
					time: now,
					trigger: opts.trigger,
					added: scopeAdded.get(scope)!.size,
					updated: scopeUpdated.get(scope)!.size,
					rawNames: scopeRaw,
				}),
			];
			if (scopeDropped.length > 0) {
				newLines.push(formatLogLine({ kind: "dropped", paths: scopeDropped }));
			}
			newLines.push(
				formatLogLine({
					kind: "lint",
					orphan: lint.orphan,
					broken: lint.broken,
					unsourced: lint.unsourced,
					rawFailed: lint.rawFailed,
				}),
			);
			virtual.set(logRel, appendLogLines(curLogText, newLines));
			touchedSet.add(logRel);
		}

		const touched = [...touchedSet];
		for (const rel of pendingMeta.keys()) {
			originalExisted.set(rel, fs.existsSync(path.join(home, rel)));
		}
		const totalAdded = [...scopeAdded.values()].reduce((n, s) => n + s.size, 0);
		const totalUpdated = [...scopeUpdated.values()].reduce((n, s) => n + s.size, 0);
		const rawTag = opts.raw ? ` (raw: ${opts.raw.stem})` : "";
		const commitMsg = `wiki ingest (${opts.trigger}): +${totalAdded} ~${totalUpdated}${rawTag}`;
		const committed = await writeAndCommitTouched(home, touched, virtual, originalExisted, commitMsg);
		committedHead = await gitAsync(home, ["rev-parse", "HEAD"]);
		return {
			commit: committedHead,
			committed,
			added: totalAdded,
			updated: totalUpdated,
			applied: totalAdded + totalUpdated,
			targets: [...new Set(accepted.map((a) => `${a.scope}/${a.target}`))],
			dropped: droppedItems.map((d) => `${d.scope}/${d.target}`),
			lintByScope,
			lintFindings,
		};
	} finally {
		await settleGitTimeoutCleanups();
		releaseLock(home, lock.token);
		endTurn();
		if (committedHead !== undefined && committedHead !== headBefore) notifyAfterCommit(home);
	}
}

export interface CommitRawFailedOpts {
	scope: Scope;
	cwd: string;
	rawStem: string;
	reason: string;
	now?: Date;
	lockWaitMs?: number;
}

/**
 * Records a `raw-failed | <stem> | <reason>` entry (plus updated `lint:` counts)
 * in `<scope>/wiki/log.md` in one commit without deleting the raw file (R11).
 */
export async function commitRawFailed(home: string, opts: CommitRawFailedOpts): Promise<{ commit: string; lint: WikiLintResult }> {
	const { lock, endTurn } = await acquireWriteLock(home, opts.lockWaitMs);
	let headBefore = "";
	let committedHead: string | undefined;
	try {
		headBefore = await gitAsync(home, ["rev-parse", "HEAD"]);
		const identity = opts.scope === "project" ? await projectIdentityAsync(opts.cwd) : undefined;
		const pfx = opts.scope === "global" ? "global" : `projects/${identity!.id}`;
		const logRel = `${pfx}/wiki/log.md`;

		const preCheck = (): void => {
			if (identity) assertSafeTargetTree(home, identity.id);
			assertSafeScopeRel(home, logRel, { allowNonDirParentFile: true });
		};
		preCheck();
		await runMigration(migrateLineEndings(home));
		await commitPendingChanges(home);
		preCheck();

		const virtual = new Map<string, string>();
		const originalExisted = new Map<string, boolean>();
		if (identity) {
			const pending = await prepareProject(home, identity, opts.cwd);
			if (pending) {
				virtual.set(pending.rel, pending.text);
				originalExisted.set(pending.rel, fs.existsSync(path.join(home, pending.rel)));
			}
		}

		const logAbs = path.join(home, logRel);
		const logRead = readRegularFile(logAbs);
		if (logRead.kind === "other") throw new Error(`xiegent-memory: refusing to write: ${logRel} is not a regular file`);
		const curLogText = logRead.kind === "file" ? logRead.bytes.toString("utf8") : undefined;
		originalExisted.set(logRel, logRead.kind === "file");

		const failLine = formatLogLine({
			kind: "raw-failed",
			time: opts.now ?? new Date(),
			name: opts.rawStem,
			reason: opts.reason,
		});
		const afterFailLog = appendLogLines(curLogText, [failLine]);
		const parsedAfter = parseWikiLog(afterFailLog);
		const { lint } = collectScopeLintAndIndex(home, opts.scope, opts.cwd, new Map(), parsedAfter.rawFailed.length);
		const lintLine = formatLogLine({
			kind: "lint",
			orphan: lint.orphan,
			broken: lint.broken,
			unsourced: lint.unsourced,
			rawFailed: lint.rawFailed,
		});
		virtual.set(logRel, appendLogLines(curLogText, [failLine, lintLine]));
		const touched = [...virtual.keys()];
		await writeAndCommitTouched(home, touched, virtual, originalExisted, `wiki: raw-failed ${opts.rawStem}`);
		committedHead = await gitAsync(home, ["rev-parse", "HEAD"]);
		return { commit: committedHead, lint };
	} finally {
		await settleGitTimeoutCleanups();
		releaseLock(home, lock.token);
		endTurn();
		if (committedHead !== undefined && committedHead !== headBefore) notifyAfterCommit(home);
	}
}
