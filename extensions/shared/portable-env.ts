/**
 * Shared contract for the portable env feature (docs/specs/2026-11-23-portable-env-design.md).
 *
 * Several modules (memory sync, overlay apply, version lock, env-sync, login notice) meet here:
 * the per-process state on globalThis, the private repo lookup, the per-PC local state file,
 * platform conditions (`when`), package ids, and the overlay commit hook type.
 *
 * Each extension loads through its own jiti loader (moduleCache: false), so a module variable is not
 * shared: the state lives on globalThis under a Symbol.for key and is updated in place, never replaced.
 *
 * No pi imports: tests import this module directly.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** globalThis key of the shared state (spec §3, R2.6, R3, R6.3). */
export const PORTABLE_ENV_STATE_KEY = Symbol.for("xiegent.portable-env.v1");

/** Per-process portable env state, shared by every jiti copy of this module. */
export interface PortableEnvState {
	/** Notice keys already shown, `${sessionKey}\u0000${kind}` (R2.6: one notice per kind per session). */
	noticesShown: Set<string>;
	/** Session whose startup steps 1-2 (pull, overlay, lock) are tracked by startupReadyPromise. */
	startupSessionKey?: string;
	/** Resolves when startup steps 1-2 end for startupSessionKey; never rejects (R3 order, R7.4). */
	startupReadyPromise?: Promise<void>;
	/** Hook invoked without awaiting after a successful memory commit to trigger async push (R2). */
	afterMemoryCommit?: (home: string) => void;
}

function slot(): Record<symbol, unknown> {
	return globalThis as unknown as Record<symbol, unknown>;
}

/** The shared state: created once, then the same object is returned and updated in place. */
export function getPortableEnvState(): PortableEnvState {
	const g = slot();
	const current = g[PORTABLE_ENV_STATE_KEY];
	if (current !== null && typeof current === "object" && (current as PortableEnvState).noticesShown instanceof Set) {
		return current as PortableEnvState;
	}
	const fresh: PortableEnvState = { noticesShown: new Set<string>() };
	g[PORTABLE_ENV_STATE_KEY] = fresh;
	return fresh;
}

/** True the first time `kind` is noted for `sessionKey` in this process, false afterwards. */
export function noteOnce(sessionKey: string, kind: string): boolean {
	const state = getPortableEnvState();
	const key = `${sessionKey}\u0000${kind}`;
	if (state.noticesShown.has(key)) return false;
	state.noticesShown.add(key);
	return true;
}

/** Marks the start of startup steps 1-2 for a session and returns the function that marks their end. */
export function beginStartup(sessionKey: string): () => void {
	const state = getPortableEnvState();
	let done!: () => void;
	const promise = new Promise<void>((resolve) => {
		done = resolve;
	});
	state.startupSessionKey = sessionKey;
	state.startupReadyPromise = promise;
	return () => done();
}

/**
 * Waits for startup steps 1-2 of `sessionKey`, at most `timeoutMs` (R7.4: 15 s fallback).
 * Returns at once when no startup is tracked or a different session is tracked. Never rejects.
 */
export async function awaitStartupReady(sessionKey: string, timeoutMs = 15_000): Promise<void> {
	const state = getPortableEnvState();
	const promise = state.startupReadyPromise;
	if (promise === undefined || state.startupSessionKey !== sessionKey) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, Math.max(0, timeoutMs));
	});
	try {
		await Promise.race([promise, timeout]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/** Name of the overlay directory at the private repo root (R1). */
export const OVERLAY_DIR = "overlay";

/** R1: private repo root = XIEGENT_PRIVATE_DIR, else XIEGENT_MEMORY_HOME, else ~/.xiegent/memory (store.ts:109). Empty values count as unset. */
export function resolvePrivateDir(env: Record<string, string | undefined> = process.env, homedir: string = os.homedir()): string {
	const explicit = env.XIEGENT_PRIVATE_DIR;
	if (typeof explicit === "string" && explicit !== "") return explicit;
	const memoryHome = env.XIEGENT_MEMORY_HOME;
	if (typeof memoryHome === "string" && memoryHome !== "") return memoryHome;
	return path.join(homedir, ".xiegent", "memory");
}

/** The overlay directory when it exists as a real directory (not a symlink), else undefined (public defaults only, R1). */
export function existingOverlayDir(privateDir: string): string | undefined {
	const dir = path.join(privateDir, OVERLAY_DIR);
	try {
		const st = fs.lstatSync(dir);
		return st.isDirectory() ? dir : undefined;
	} catch {
		return undefined;
	}
}

/** Per-PC local state file name under the agent dir; never committed or synced (R3, R8.2). */
export const ENV_STATE_FILE = ".xiegent-env-state.json";

/** Per-PC local state (R3 data format). */
export interface EnvLocalState {
	schemaVersion: 1;
	pinnedPrivateRemote?: string;
	verifiedPrivate?: boolean;
	verifiedPrivateAt?: string;
	lastSyncedLockHash?: string;
	lastSeenVersions?: {
		piBolt?: string | null;
		packages?: Record<string, string>;
		piBoltPackages?: Record<string, string | null>;
	};
}

/** Result of reading the local state: `corrupt` is true when the file exists but is not a valid state object. */
export interface EnvLocalStateRead {
	state: EnvLocalState;
	exists: boolean;
	corrupt: boolean;
}

/** Reads `<agentDir>/.xiegent-env-state.json`. A missing file gives an empty state; an unreadable or invalid one gives an empty state with corrupt=true. Never throws. */
export function readEnvLocalState(agentDir: string): EnvLocalStateRead {
	const file = path.join(agentDir, ENV_STATE_FILE);
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (e) {
		const missing = (e as NodeJS.ErrnoException)?.code === "ENOENT";
		return { state: { schemaVersion: 1 }, exists: !missing, corrupt: !missing };
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as { schemaVersion?: unknown }).schemaVersion === 1) {
			return { state: parsed as EnvLocalState, exists: true, corrupt: false };
		}
	} catch {
		// falls through to corrupt
	}
	return { state: { schemaVersion: 1 }, exists: true, corrupt: true };
}

/**
 * Merges `patch` into the local state and writes it atomically (tmp + rename, mode 0600).
 * A corrupt file is replaced by the patch on an empty state. Returns the written state.
 */
export function updateEnvLocalState(agentDir: string, patch: Partial<Omit<EnvLocalState, "schemaVersion">>): EnvLocalState {
	const current = readEnvLocalState(agentDir).state;
	const next: EnvLocalState = { ...current, ...patch, schemaVersion: 1 };
	fs.mkdirSync(agentDir, { recursive: true });
	const file = path.join(agentDir, ENV_STATE_FILE);
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
	try {
		fs.renameSync(tmp, file);
	} catch (e) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// tmp already gone
		}
		throw e;
	}
	return next;
}

/** R1 platform condition: keys AND together, values inside one array OR together. */
export interface PlatformCondition {
	os?: ("win32" | "darwin" | "linux")[];
	runtime?: ("pi-bolt" | "pi")[];
	env?: string[];
	bin?: string[];
}

/** R1 package entry: a spec string (`npm:x`, `git:host/o/r@ref`, `-npm:x`) or an object with a source. */
export type PackageEntry =
	| string
	| {
			source: string;
			extensions?: string[];
			skills?: string[];
			when?: PlatformCondition;
	  };

/** R1 skill entry: a pattern string or an object with a pattern and a condition. */
export type SkillEntry = string | { pattern: string; when?: PlatformCondition };

/** R7 platform context used to evaluate `when`. */
export interface PlatformContext {
	os: "win32" | "darwin" | "linux";
	arch: string;
	runtime: "pi-bolt" | "pi";
	homedir: string;
	env: Record<string, string | undefined>;
	hasBin: (name: string) => boolean;
}

/** R7 effective manifest after layering the public list, the private overlay and the lock. */
export interface EffectiveManifest {
	minPiVersion?: string;
	/** `when` already evaluated, lock versions applied, `when` keys removed. */
	packages: PackageEntry[];
	/** Consumed by syncPiBoltPackages (R3) when runtime is pi-bolt. */
	piBoltPackages?: Record<string, string | null>;
	skipped: { id: string; reason: string }[];
}

/** R4.4: Pi-Bolt is a bundled binary whose argv[1] starts with `/$bunfs/`; anything else is plain pi. */
export function detectRuntime(argv1: string | undefined = process.argv[1]): "pi-bolt" | "pi" {
	return typeof argv1 === "string" && argv1.startsWith("/$bunfs/") ? "pi-bolt" : "pi";
}

/** True when an executable named `name` is on PATH (PATHEXT is tried on win32). Names with a path separator are rejected. */
export function hasBinOnPath(name: string, env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): boolean {
	if (name === "" || name.includes("/") || name.includes("\\") || name.includes("\u0000")) return false;
	const pathVar = env.PATH ?? env.Path ?? "";
	const dirs = pathVar.split(platform === "win32" ? ";" : ":").filter((d) => d !== "");
	const exts = platform === "win32" ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((x) => x !== "")] : [""];
	for (const dir of dirs) {
		for (const ext of exts) {
			try {
				if (fs.statSync(path.join(dir, name + ext)).isFile()) return true;
			} catch {
				// not here
			}
		}
	}
	return false;
}

/** The platform context of this process; every field can be overridden (tests inject other OSes). */
export function platformContext(overrides: Partial<PlatformContext> = {}): PlatformContext {
	const p = process.platform;
	const osName: PlatformContext["os"] = p === "win32" || p === "darwin" ? p : "linux";
	const env = overrides.env ?? process.env;
	return {
		os: overrides.os ?? osName,
		arch: overrides.arch ?? process.arch,
		runtime: overrides.runtime ?? detectRuntime(),
		homedir: overrides.homedir ?? os.homedir(),
		env,
		hasBin: overrides.hasBin ?? ((name: string) => hasBinOnPath(name, env)),
	};
}

/**
 * R4.2: true when `cond` holds in `ctx`. No condition holds. A present key with an empty array fails
 * (nothing can match it). `env` holds when the variable is set and not empty; `bin` uses ctx.hasBin.
 */
export function evalWhen(cond: PlatformCondition | undefined, ctx: PlatformContext): boolean {
	if (cond === undefined || cond === null) return true;
	if (typeof cond !== "object" || Array.isArray(cond)) return false;
	if (cond.os !== undefined && (!Array.isArray(cond.os) || !cond.os.includes(ctx.os))) return false;
	if (cond.runtime !== undefined && (!Array.isArray(cond.runtime) || !cond.runtime.includes(ctx.runtime))) return false;
	if (cond.env !== undefined) {
		if (!Array.isArray(cond.env) || !cond.env.some((name) => typeof name === "string" && (ctx.env[name] ?? "") !== "")) return false;
	}
	if (cond.bin !== undefined) {
		if (!Array.isArray(cond.bin) || !cond.bin.some((name) => typeof name === "string" && ctx.hasBin(name))) return false;
	}
	return true;
}

/**
 * Normalized package id (R1.3, R3 lock keys): drops a leading `-`, the npm `@version`
 * (keeping a scope's leading `@`) and the git `@ref`. `npm:@s/n@1.2.3` -> `npm:@s/n`,
 * `git:github.com/o/r@abc` -> `git:github.com/o/r`. Other strings are returned without the `-`.
 */
export function packageId(spec: string): string {
	const s = spec.startsWith("-") ? spec.slice(1) : spec;
	if (s.startsWith("npm:")) {
		const name = s.slice(4);
		const at = name.indexOf("@", name.startsWith("@") ? 1 : 0);
		return `npm:${at === -1 ? name : name.slice(0, at)}`;
	}
	if (s.startsWith("git:")) {
		const rest = s.slice(4);
		const at = rest.lastIndexOf("@");
		return `git:${at === -1 ? rest : rest.slice(0, at)}`;
	}
	return s;
}

/** The source spec of a package entry. */
export function packageEntrySpec(entry: PackageEntry): string {
	return typeof entry === "string" ? entry : entry.source;
}

/**
 * Commits one path under overlay/ in the private repo and pushes it, after the R2 remote checks and
 * R8 secret checks (implemented by the memory sync module; other modules receive it injected).
 * `relPath` is relative to the private repo root and must start with `overlay/`.
 */
export type CommitOverlayPath = (relPath: string, message: string) => Promise<{ committed: boolean; pushed: boolean; reason?: string }>;
