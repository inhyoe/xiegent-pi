import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type EffectiveManifest,
	type PackageEntry,
	type PlatformContext,
	evalWhen,
	existingOverlayDir,
	packageEntrySpec,
	packageId,
} from "../../shared/portable-env.ts";
import { getUiLanguage, type UiLanguage } from "../../shared/ui-language.ts";
import { syncText, type SyncText } from "./messages.ts";

const DEFAULT_REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RESOURCE_FILTER_KEYS = ["extensions", "skills", "prompts", "themes"] as const;
const EXEC_TIMEOUT_MS = 5000;
const INSTALL_TIMEOUT_MS = 120_000;

const NPM_SPEC_RE =
	/^npm:(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._+-]*)?$/;
const GIT_SPEC_RE =
	/^git:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d+)?(?:\/[A-Za-z0-9._-]+){2,}(?:\.git)?(?:@[A-Za-z0-9][A-Za-z0-9._/-]*)?$/;
const CREDENTIAL_PATTERNS = [
	/:\/\/[^/\s]*@/,
	/(?:ghp_|github_pat_|gho_|ghu_|ghs_|glpat-|npm_|xox[baprs]-|AIza)[A-Za-z0-9_-]{8,}/,
	/(?:^|[?&#])(?:token|access_token|password|secret)=/i,
];

type ResourceFilterKey = (typeof RESOURCE_FILTER_KEYS)[number];
type PackageOptions = Partial<Record<ResourceFilterKey, string[]>>;

export interface ExecFileOptions {
	encoding: "utf8";
	timeout: number;
	shell: false;
}

type ExecFileOutput =
	| string
	| {
			stdout?: string;
			stderr?: string;
			status?: number | null;
	  };

type ExecFileFn = (
	file: string,
	args: readonly string[],
	options: ExecFileOptions,
) => ExecFileOutput | Promise<ExecFileOutput>;

export interface EnvSyncState {
	notifiedKeys: Set<string>;
	/** The drift check session_start started in the background (R7.4); tests await it. */
	pending?: Promise<void>;
	/** The first `pi --version` of this process; later session starts reuse it. */
	piVersion?: ReturnType<typeof readPiVersion>;
}

export interface EnvSyncOptions {
	agentDir?: string;
	repoDir?: string;
	execFile?: ExecFileFn;
	piVersion?: string;
	piBin?: string;
	env?: Record<string, string | undefined>;
	now?: () => number;
	state?: EnvSyncState;
	/** R3/R7: layered manifest; absent means the public `config/packages.json` of `repoDir` (old behavior). */
	manifestOverride?: EffectiveManifest;
	/** R7.4: how long session_start waits for the portable-env startup steps (default 15 s). */
	startupTimeoutMs?: number;
}

interface EnvSyncResolvedOpts {
	agentDir: string;
	repoDir: string;
	execFile?: ExecFileFn;
	piVersion?: string;
	piBin?: string;
	env: Record<string, string | undefined>;
	now: () => number;
	manifestOverride?: EffectiveManifest;
	startupTimeoutMs: number;
}

const STARTUP_READY_TIMEOUT_MS = 15_000;

export interface ParsedSemver {
	major: number;
	minor: number;
	patch: number;
	pre: string[];
	raw: string;
}

interface ManifestPackage {
	source: string;
	id: string;
	kind: "npm" | "git";
	ref?: string;
	label: string;
	options?: PackageOptions;
}

interface PiVersionInfo {
	status: "ok" | "outdated" | "unknown";
	raw?: string;
	parsed?: string;
	reason?: string;
}

export interface DriftReport {
	ok: boolean;
	manifestError?: string;
	settingsError?: string;
	settingsMissing: boolean;
	minPiVersion?: string;
	piVersion: PiVersionInfo;
	expectedPackages: ManifestPackage[];
	invalidSpecs: string[];
	missing: ManifestPackage[];
	pinMismatch: Array<{ expected: ManifestPackage; actualSource: string }>;
	optionMismatch: Array<{ expected: ManifestPackage; actualEntry: unknown }>;
	preservedCount: number;
	hasDrift: boolean;
}

interface ParsedIdentity {
	kind: "npm" | "git";
	id: string;
	ref?: string;
	label: string;
	repoOrPkgName: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isPromiseLike<T>(v: unknown): v is PromiseLike<T> {
	return (typeof v === "object" || typeof v === "function") && v !== null && "then" in v && typeof (v as { then?: unknown }).then === "function";
}

function hasControlChar(s: string): boolean {
	for (let i = 0; i < s.length; i++) {
		const code = s.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function hasControlOrTraversal(s: string): boolean {
	if (s.length === 0) return true;
	if (s.startsWith("-")) return true;
	if (hasControlChar(s) || /[\s\\]/.test(s)) return true;
	return s.split("/").some((seg) => seg === "." || seg === "..");
}

export function isValidPackageSpec(spec: unknown): spec is string {
	if (typeof spec !== "string") return false;
	if (hasControlOrTraversal(spec)) return false;
	return NPM_SPEC_RE.test(spec) || GIT_SPEC_RE.test(spec);
}

function isValidFilterList(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.every((item) => typeof item === "string" && !hasControlChar(item))
	);
}

function stringArraysEqual(a: unknown, b: readonly string[]): boolean {
	if (!Array.isArray(a) || a.length !== b.length) return false;
	return a.every((v, i) => v === b[i]);
}

function parsePackageIdentity(source: string): ParsedIdentity | null {
	const s = source.trim();
	if (s.startsWith("npm:")) {
		const rest = s.slice(4);
		if (!rest) return null;
		const slash = rest.indexOf("/");
		const at = rest.lastIndexOf("@");
		const hasVer = at > (slash >= 0 ? slash + 1 : 0);
		const name = hasVer ? rest.slice(0, at) : rest;
		const ref = hasVer ? rest.slice(at + 1) : undefined;
		const bare = slash >= 0 ? name.slice(slash + 1) : name;
		return { kind: "npm", id: `npm:${name}`, ref, label: name, repoOrPkgName: bare };
	}
	if (s.startsWith("git:")) {
		const rest = s.slice(4).replace(/^https?:\/\//i, "");
		if (!rest) return null;
		const at = rest.lastIndexOf("@");
		const hasRef = at > rest.indexOf("/");
		const repoRaw = (hasRef ? rest.slice(0, at) : rest).replace(/\.git$/i, "").replace(/\/+$/, "");
		const ref = hasRef ? rest.slice(at + 1) : undefined;
		const slash = repoRaw.indexOf("/");
		const host = slash >= 0 ? repoRaw.slice(0, slash).toLowerCase() : repoRaw.toLowerCase();
		const repoPath = slash >= 0 ? repoRaw.slice(slash) : "";
		const repoName = repoRaw.split("/").pop() ?? repoRaw;
		return { kind: "git", id: `git:${host}${repoPath}`, ref, label: repoName, repoOrPkgName: repoName };
	}
	return null;
}

export function parseSemver(raw: string): ParsedSemver | null {
	const m = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/.exec(String(raw ?? ""));
	if (!m) return null;
	const major = Number(m[1]);
	const minor = Number(m[2]);
	const patch = m[3] !== undefined ? Number(m[3]) : 0;
	const pre = m[4] ? m[4].split(".") : [];
	const ver = `${major}.${minor}.${patch}${m[4] ? `-${m[4]}` : ""}`;
	return { major, minor, patch, pre, raw: ver };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
	if (a.major !== b.major) return a.major - b.major;
	if (a.minor !== b.minor) return a.minor - b.minor;
	if (a.patch !== b.patch) return a.patch - b.patch;
	if (a.pre.length === 0 && b.pre.length === 0) return 0;
	if (a.pre.length === 0) return 1;
	if (b.pre.length === 0) return -1;
	const len = Math.max(a.pre.length, b.pre.length);
	for (let i = 0; i < len; i++) {
		const x = a.pre[i];
		const y = b.pre[i];
		if (x === undefined) return -1;
		if (y === undefined) return 1;
		const nx = /^\d+$/.test(x) ? Number(x) : null;
		const ny = /^\d+$/.test(y) ? Number(y) : null;
		if (nx !== null && ny !== null) {
			if (nx !== ny) return nx - ny;
		} else if (nx !== null) {
			return -1;
		} else if (ny !== null) {
			return 1;
		} else if (x !== y) {
			return x < y ? -1 : 1;
		}
	}
	return 0;
}

export function resolveEnvSyncOpts(opts: EnvSyncOptions = {}): EnvSyncResolvedOpts {
	const env = opts.env ?? process.env;
	const home = env.HOME || env.USERPROFILE || os.homedir();
	const agentDir = opts.agentDir ?? (env.PI_CODING_AGENT_DIR?.trim() || path.join(home, ".pi", "agent"));
	const repoDir = opts.repoDir ?? DEFAULT_REPO_DIR;
	return {
		agentDir,
		repoDir,
		execFile: opts.execFile,
		piVersion: opts.piVersion,
		piBin: opts.piBin,
		env,
		now: opts.now ?? Date.now,
		manifestOverride: opts.manifestOverride,
		startupTimeoutMs: opts.startupTimeoutMs ?? STARTUP_READY_TIMEOUT_MS,
	};
}

function whichBinary(cmd: string, env: Record<string, string | undefined>): string | null {
	if (cmd.includes("/") || cmd.includes("\\")) {
		try {
			fs.accessSync(cmd, fs.constants.X_OK);
			if (fs.statSync(cmd).isFile()) return cmd;
		} catch {
			return null;
		}
		return null;
	}
	const pathEnv = String(env.PATH ?? env.Path ?? "").split(path.delimiter);
	const pathext = String(env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean);
	const exts =
		process.platform === "win32"
			? path.extname(cmd)
				? ["", ...pathext]
				: pathext
			: [""];
	for (const dir of pathEnv) {
		if (!dir) continue;
		for (const ext of exts) {
			const full = path.join(dir, cmd + ext.toLowerCase());
			try {
				fs.accessSync(full, fs.constants.X_OK);
				if (fs.statSync(full).isFile()) return full;
			} catch {
				// continue search
			}
		}
	}
	return null;
}

function unwrapWindowsCmdJs(binPath: string): string | null {
	if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(binPath)) return null;
	const dir = path.dirname(binPath);
	const scopeRoot = path.basename(dir).toLowerCase() === ".bin" ? path.dirname(dir) : dir;
	try {
		const body = fs.readFileSync(binPath, "utf8").slice(0, 2048);
		const m = /"%(?:~dp0|dp0%)[\\/]?([^"%\r\n]+\.js)"/i.exec(body);
		if (m) {
			const candidate = path.resolve(dir, m[1]);
			const rel = path.relative(scopeRoot, candidate);
			if (!rel.startsWith("..") && !path.isAbsolute(rel) && fs.statSync(candidate).isFile()) {
				return candidate;
			}
		}
	} catch {
		// ignore
	}
	if (path.basename(binPath).toLowerCase() === "pi.cmd") {
		const launcher = path.join(dir, "pi-launcher.js");
		try {
			if (fs.statSync(launcher).isFile()) return launcher;
		} catch {
			// continue
		}
	}
	return null;
}

function resolvePiCommand(opts: EnvSyncResolvedOpts): { command: string; prefixArgs: string[] } {
	if (opts.piBin) return { command: opts.piBin, prefixArgs: [] };
	if (opts.execFile) {
		const fromEnv = opts.env.PI?.trim();
		return { command: fromEnv || "pi", prefixArgs: [] };
	}
	const envPi = opts.env.PI?.trim();
	if (envPi) {
		const found = whichBinary(envPi, opts.env);
		if (found) {
			const js = unwrapWindowsCmdJs(found);
			if (js) return { command: process.execPath, prefixArgs: [js] };
			return { command: found, prefixArgs: [] };
		}
		return { command: envPi, prefixArgs: [] };
	}
	const exeBase = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(exeBase)) {
		return { command: process.execPath, prefixArgs: [] };
	}
	const script = process.argv[1];
	if (
		script &&
		!script.startsWith("/$bunfs/") &&
		(/(?:^|[\\/])pi-launcher\.js$/i.test(script) || /@earendil-works[\\/]pi-coding-agent[\\/].*cli\.js$/i.test(script)) &&
		fs.existsSync(script)
	) {
		return { command: process.execPath, prefixArgs: [script] };
	}
	for (const candidate of ["pi", "pi-bolt"]) {
		const found = whichBinary(candidate, opts.env);
		if (found) {
			const js = unwrapWindowsCmdJs(found);
			if (js) return { command: process.execPath, prefixArgs: [js] };
			return { command: found, prefixArgs: [] };
		}
	}
	return { command: "pi", prefixArgs: [] };
}

function normalizeExecResult(res: ExecFileOutput, t: SyncText): { ok: true; stdout: string } | { ok: false; error: string } {
	if (typeof res === "string") return { ok: true, stdout: res };
	if (typeof res.status === "number" && res.status !== 0) {
		return { ok: false, error: (res.stderr ?? "").trim() || t("exitCode", { code: res.status }) };
	}
	return { ok: true, stdout: res.stdout ?? "" };
}

function runExec(
	opts: EnvSyncResolvedOpts,
	args: readonly string[],
	timeout: number,
	t: SyncText,
): { ok: true; stdout: string } | { ok: false; error: string } | Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
	const inv = resolvePiCommand(opts);
	const execOpts: ExecFileOptions = { encoding: "utf8", timeout, shell: false };
	if (opts.execFile) {
		try {
			const out = opts.execFile(inv.command, [...inv.prefixArgs, ...args], execOpts);
			if (isPromiseLike<ExecFileOutput>(out)) {
				return out.then(
					(val) => normalizeExecResult(val, t),
					(err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }),
				);
			}
			return normalizeExecResult(out, t);
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	}
	return runPiAsync(inv.command, [...inv.prefixArgs, ...args], timeout);
}

/** execFileSync's default output limit, which it applies to stdout and stderr together. */
const EXEC_MAX_BUFFER = 1024 * 1024;
/** How long a stopped pi gets after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5_000;

/**
 * Runs pi without blocking the event loop: `pi --version` at session start and each `pi install`
 * (up to 2 minutes) used to run with execFileSync and froze the whole UI until they ended. The result is
 * the one execFileSync gave, error text included (`piVersion.reason` shows it): `spawnSync <file> <code>`
 * for a spawn failure, the timeout (ETIMEDOUT) and more than 1 MiB of stdout and stderr together (ENOBUFS);
 * `Command failed: <file> <args>` plus `\n<stderr>` when stderr is not empty, for any other unsuccessful end.
 */
function runPiAsync(file: string, args: string[], timeout: number): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
	return new Promise((resolve) => {
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		let size = 0;
		let done = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (result: { ok: true; stdout: string } | { ok: false; error: string }): void => {
			if (done) return;
			done = true;
			if (timer) clearTimeout(timer);
			resolve(result);
		};
		const syncStyle = (code: string): { ok: false; error: string } => ({ ok: false, error: `spawnSync ${file} ${code}` });
		let child: ChildProcess;
		try {
			child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false });
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			finish(code ? syncStyle(code) : { ok: false, error: e instanceof Error ? e.message : String(e) });
			return;
		}
		// Stopped at the timeout or the output limit: the reason is fixed now, and the result is given once the
		// child has exited, as execFileSync returned only after it, so a next `pi install` never overlaps a dying
		// one. A child that ignores SIGTERM gets SIGKILL after KILL_GRACE_MS.
		let stopped: { ok: false; error: string } | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const stop = (code: string): void => {
			if (stopped || done) return;
			stopped = syncStyle(code);
			if (timer) clearTimeout(timer);
			try {
				child.kill("SIGTERM");
			} catch {
				/* already gone */
			}
			killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					/* already gone */
				}
			}, KILL_GRACE_MS);
		};
		const endStopped = (): void => {
			if (killTimer) clearTimeout(killTimer);
			if (stopped) finish(stopped);
		};
		timer = setTimeout(() => stop("ETIMEDOUT"), timeout);
		const take = (sink: Buffer[]) => (chunk: Buffer): void => {
			if (done || stopped) return;
			size += chunk.length;
			if (size > EXEC_MAX_BUFFER) stop("ENOBUFS");
			else sink.push(chunk);
		};
		child.stdout?.on("data", take(out));
		child.stderr?.on("data", take(err));
		child.on("error", (e: NodeJS.ErrnoException) => finish(e?.code ? syncStyle(e.code) : { ok: false, error: String(e?.message ?? e) }));
		// exit, not only close: a grandchild holding the pipes must not keep a stopped call waiting.
		child.on("exit", endStopped);
		child.on("close", (status: number | null) => {
			if (stopped) {
				endStopped();
				return;
			}
			if (status === 0) {
				finish({ ok: true, stdout: Buffer.concat(out).toString("utf8") });
				return;
			}
			const stderr = Buffer.concat(err).toString("utf8");
			finish({ ok: false, error: `Command failed: ${[file, ...args].join(" ")}${stderr.length > 0 ? `\n${stderr}` : ""}` });
		});
	});
}

interface LoadedManifest {
	ok: boolean;
	error?: string;
	minPiVersion?: string;
	minParsed?: ParsedSemver;
	packages: ManifestPackage[];
	invalidSpecs: string[];
}

function loadManifest(repoDir: string, t: SyncText): LoadedManifest {
	const manifestPath = path.join(repoDir, "config", "packages.json");
	let raw: string;
	try {
		raw = fs.readFileSync(manifestPath, "utf8");
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, error: t("readFailed", { file: "config/packages.json", reason: msg }), packages: [], invalidSpecs: [] };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, error: t("parseFailed", { file: "config/packages.json", reason: msg }), packages: [], invalidSpecs: [] };
	}
	if (!isRecord(parsed)) {
		return { ok: false, error: t("badManifest"), packages: [], invalidSpecs: [] };
	}
	return manifestFromParsed(parsed, t);
}

function manifestFromParsed(parsed: Record<string, unknown>, t: SyncText): LoadedManifest {
	const minRaw = typeof parsed.minPiVersion === "string" ? parsed.minPiVersion : undefined;
	const minParsed = minRaw ? parseSemver(minRaw) ?? undefined : undefined;
	if (!minParsed) {
		return {
			ok: false,
			error: t("badVersion", { value: String(parsed.minPiVersion) }),
			packages: [],
			invalidSpecs: [],
		};
	}
	if (!Array.isArray(parsed.packages)) {
		return { ok: false, error: t("badPackages", { file: "config/packages.json" }), packages: [], invalidSpecs: [] };
	}
	const packages: ManifestPackage[] = [];
	const invalidSpecs: string[] = [];
	for (const entry of parsed.packages) {
		const source = typeof entry === "string" ? entry : isRecord(entry) && typeof entry.source === "string" ? entry.source : null;
		if (!source || !isValidPackageSpec(source)) {
			invalidSpecs.push(String(source ?? entry));
			continue;
		}
		const idInfo = parsePackageIdentity(source);
		if (!idInfo) {
			invalidSpecs.push(source);
			continue;
		}
		let options: PackageOptions | undefined;
		if (isRecord(entry)) {
			const collected: PackageOptions = {};
			let anyOpt = false;
			let badOpt = false;
			for (const key of RESOURCE_FILTER_KEYS) {
				if (entry[key] !== undefined) {
					if (!isValidFilterList(entry[key])) {
						badOpt = true;
						break;
					}
					collected[key] = [...entry[key]];
					anyOpt = true;
				}
			}
			if (badOpt) {
				invalidSpecs.push(source);
				continue;
			}
			if (anyOpt) options = collected;
		}
		packages.push({
			source,
			id: idInfo.id,
			kind: idInfo.kind,
			ref: idInfo.ref,
			label: idInfo.label,
			...(options ? { options } : {}),
		});
	}
	return { ok: true, minPiVersion: minParsed.raw, minParsed, packages, invalidSpecs };
}

/**
 * The public list as the manifest used when no override is given: same entries, same validation.
 */
function packageEntryManifest(minPiVersion: string | undefined, packages: readonly PackageEntry[], t: SyncText = syncText("ko")): LoadedManifest {
	const raw = {
		...(minPiVersion === undefined ? {} : { minPiVersion }),
		packages: packages.map((entry) => (typeof entry === "string" ? entry : { ...entry })),
	};
	return manifestFromParsed(raw, t);
}

/** R7.3: an effective manifest replaces `config/packages.json`; without one the old load happens. */
function manifestFor(opts: EnvSyncResolvedOpts, t: SyncText): LoadedManifest {
	const override = opts.manifestOverride;
	if (override === undefined) return loadManifest(opts.repoDir, t);
	return packageEntryManifest(override.minPiVersion, override.packages, t);
}

function readJsonFile(file: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

/** R7.2: the serialized entry keeps its options but drops the `when` key (settings.json compatibility). */
function withoutWhen(entry: { source: string; extensions?: string[]; skills?: string[]; when?: unknown }): PackageEntry {
	const { when: _when, ...rest } = entry;
	return rest;
}

/**
 * R7.2: the public list, then (when a private overlay is connected) `settings.overlay.json` packages
 * and `env-lock.json` versions, with `when` evaluated against `opts.platform`. Key `when` keys are
 * dropped from the result, so the entries can be serialized back into settings.json.
 * Without `privateDir` or without an `overlay/` directory the public packages are returned unchanged.
 */
export function resolveEffectiveManifest(opts: {
	publicManifestPath: string;
	privateDir?: string;
	lockPath?: string;
	platform: PlatformContext;
}): EffectiveManifest {
	const publicParsed = readJsonFile(opts.publicManifestPath);
	const publicMin = isRecord(publicParsed) && typeof publicParsed.minPiVersion === "string" ? publicParsed.minPiVersion : undefined;
	const publicPackages: PackageEntry[] = isRecord(publicParsed) && Array.isArray(publicParsed.packages) ? publicParsed.packages : [];
	const publicManifest = packageEntryManifest(publicMin, publicPackages);

	const overlayDir = opts.privateDir === undefined ? undefined : existingOverlayDir(opts.privateDir);
	if (opts.privateDir === undefined || overlayDir === undefined) {
		return {
			...(publicMin === undefined ? {} : { minPiVersion: publicMin }),
			packages: publicManifest.packages.map((p) => (p.options ? { source: p.source, ...p.options } : p.source)),
			skipped: [],
		};
	}

	const overlayParsed = readJsonFile(path.join(overlayDir, "settings.overlay.json"));
	const overlayPackages =
		isRecord(overlayParsed) && Array.isArray(overlayParsed.packages) ? (overlayParsed.packages as PackageEntry[]) : [];
	const lockFile = opts.lockPath ?? path.join(overlayDir, "env-lock.json");
	const lockParsed = readJsonFile(lockFile);
	const locked = isRecord(lockParsed) && isRecord(lockParsed.packages) ? lockParsed.packages : {};

	const merged = new Map<string, PackageEntry>();
	const skipped: { id: string; reason: string }[] = [];
	const applyEntry = (entry: PackageEntry, layer: string): void => {
		const spec = packageEntrySpec(entry);
		const id = packageId(spec);
		if (typeof entry === "object" && entry !== null && !evalWhen(entry.when, opts.platform)) {
			skipped.push({ id, reason: `when not met (${layer})` });
			return;
		}
		if (spec.startsWith("-")) {
			merged.delete(id);
			return;
		}
		merged.set(id, isRecord(entry) ? withoutWhen({ ...entry, source: spec }) : spec);
	};

	for (const entry of publicManifest.packages) applyEntry(entry.options ? { source: entry.source, ...entry.options } : entry.source, "public");
	for (const entry of overlayPackages) applyEntry(entry, "overlay");

	// portable-env never applies the lock to an id skipped here by `when` (R4.2), so that id keeps its own spec:
	// expecting the lock pin would report a pin mismatch every session that /xiegent-sync must not "fix".
	const skippedIds = new Set(skipped.map((s) => s.id));
	const packages = [...merged].map(([id, entry]) => {
		const lock = locked[id];
		const lockVersion = isRecord(lock) ? lock.version ?? lock.ref : undefined;
		const lockedSpec = typeof lockVersion === "string" ? `${id}@${lockVersion}` : undefined;
		if (skippedIds.has(id) || lockedSpec === undefined || !isValidPackageSpec(lockedSpec)) return entry;
		return isRecord(entry) ? { ...entry, source: lockedSpec } : lockedSpec;
	});

	const result: EffectiveManifest = {
		...(publicMin === undefined ? {} : { minPiVersion: publicMin }),
		packages,
		skipped,
	};
	return result;
}

interface LoadedSettings {
	missing: boolean;
	error?: string;
	rawObj?: Record<string, unknown>;
	packages: unknown[];
}

function loadSettings(agentDir: string, t: SyncText): LoadedSettings {
	const settingsPath = path.join(agentDir, "settings.json");
	let raw: string;
	try {
		raw = fs.readFileSync(settingsPath, "utf8");
	} catch (err) {
		const code = (err as { code?: unknown } | null)?.code;
		if (code === "ENOENT") {
			return { missing: true, packages: [] };
		}
		const msg = err instanceof Error ? err.message : String(err);
		return { missing: false, error: t("readFailed", { file: "settings.json", reason: msg }), packages: [] };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { missing: false, error: t("parseFailed", { file: "settings.json", reason: msg }), packages: [] };
	}
	if (!isRecord(parsed)) {
		return { missing: false, error: t("badSettings"), packages: [] };
	}
	if (parsed.packages !== undefined && !Array.isArray(parsed.packages)) {
		return { missing: false, error: t("badPackages", { file: "settings.json" }), rawObj: parsed, packages: [] };
	}
	return { missing: false, rawObj: parsed, packages: Array.isArray(parsed.packages) ? parsed.packages : [] };
}

function interpretPiVersion(
	rawOutcome: { ok: true; stdout: string } | { ok: false; error: string },
	minParsed: ParsedSemver | undefined,
	t: SyncText,
): PiVersionInfo {
	if (!rawOutcome.ok) {
		return { status: "unknown", reason: rawOutcome.error };
	}
	const parsed = parseSemver(rawOutcome.stdout);
	if (!parsed) {
		return { status: "unknown", raw: rawOutcome.stdout.trim(), reason: t("versionFormat") };
	}
	if (!minParsed) {
		return { status: "ok", raw: parsed.raw, parsed: parsed.raw };
	}
	if (compareSemver(parsed, minParsed) < 0) {
		return { status: "outdated", raw: parsed.raw, parsed: parsed.raw };
	}
	return { status: "ok", raw: parsed.raw, parsed: parsed.raw };
}

function evaluateDrift(manifest: LoadedManifest, settings: LoadedSettings, piVersion: PiVersionInfo): DriftReport {
	if (!manifest.ok) {
		return {
			ok: false,
			manifestError: manifest.error,
			settingsError: settings.error,
			settingsMissing: settings.missing,
			piVersion,
			expectedPackages: [],
			invalidSpecs: manifest.invalidSpecs,
			missing: [],
			pinMismatch: [],
			optionMismatch: [],
			preservedCount: 0,
			hasDrift: true,
		};
	}

	const actualById = new Map<string, { entry: unknown; source: string; parsed: ParsedIdentity }>();
	let matchedCount = 0;
	for (const entry of settings.packages) {
		const src = typeof entry === "string" ? entry : isRecord(entry) && typeof entry.source === "string" ? entry.source : null;
		if (!src) continue;
		const parsed = parsePackageIdentity(src);
		if (parsed && !actualById.has(parsed.id)) {
			actualById.set(parsed.id, { entry, source: src, parsed });
		}
	}

	const missing: ManifestPackage[] = [];
	const pinMismatch: Array<{ expected: ManifestPackage; actualSource: string }> = [];
	const optionMismatch: Array<{ expected: ManifestPackage; actualEntry: unknown }> = [];

	for (const exp of manifest.packages) {
		const actual = actualById.get(exp.id);
		if (!actual) {
			missing.push(exp);
			continue;
		}
		matchedCount += 1;
		if (exp.ref !== undefined && actual.parsed.ref !== exp.ref) {
			pinMismatch.push({ expected: exp, actualSource: actual.source });
		}
		if (exp.options) {
			const obj = isRecord(actual.entry) ? actual.entry : null;
			const optOk =
				obj !== null &&
				(Object.entries(exp.options) as Array<[ResourceFilterKey, string[]]>).every(([k, arr]) =>
					stringArraysEqual(obj[k], arr),
				);
			if (!optOk) {
				optionMismatch.push({ expected: exp, actualEntry: actual.entry });
			}
		}
	}

	const preservedCount = Math.max(0, settings.packages.length - matchedCount);
	const hasDrift =
		Boolean(settings.error) ||
		manifest.invalidSpecs.length > 0 ||
		missing.length > 0 ||
		pinMismatch.length > 0 ||
		optionMismatch.length > 0 ||
		piVersion.status !== "ok";

	return {
		ok: true,
		settingsError: settings.error,
		settingsMissing: settings.missing,
		minPiVersion: manifest.minPiVersion,
		piVersion,
		expectedPackages: manifest.packages,
		invalidSpecs: manifest.invalidSpecs,
		missing,
		pinMismatch,
		optionMismatch,
		preservedCount,
		hasDrift,
	};
}

/** `pi --version`, or the version the options give. */
export function readPiVersion(
	opts: EnvSyncResolvedOpts,
	language = getUiLanguage(opts.agentDir),
): { ok: true; stdout: string } | { ok: false; error: string } | Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
	if (opts.piVersion !== undefined) return { ok: true, stdout: opts.piVersion };
	return runExec(opts, ["--version"], EXEC_TIMEOUT_MS, syncText(language));
}

export function checkEnvDrift(
	opts: EnvSyncResolvedOpts,
	language = getUiLanguage(opts.agentDir),
	version = readPiVersion(opts, language),
): DriftReport | Promise<DriftReport> {
	const t = syncText(language);
	const manifest = manifestFor(opts, t);
	const settings = loadSettings(opts.agentDir, t);
	if (isPromiseLike<{ ok: true; stdout: string } | { ok: false; error: string }>(version)) {
		return version.then((outcome) => evaluateDrift(manifest, settings, interpretPiVersion(outcome, manifest.minParsed, t)));
	}
	return evaluateDrift(manifest, settings, interpretPiVersion(version, manifest.minParsed, t));
}

function summarizeLabels(labels: readonly string[], t: SyncText): string {
	if (labels.length <= 3) return labels.join(", ");
	return t("more", { labels: labels.slice(0, 3).join(", "), count: labels.length - 3 });
}

function singleLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function formatSessionStartNotice(report: DriftReport, language: UiLanguage = "ko"): string | undefined {
	const t = syncText(language);
	if (!report.ok) {
		return `[xiegent-sync] ${t("checkHint", { reason: singleLine(report.manifestError ?? t("manifestError")) })}`;
	}
	const parts: string[] = [];
	if (report.settingsError) {
		parts.push(t("settingsWarning", { reason: singleLine(report.settingsError) }));
	}
	if (report.invalidSpecs.length > 0) {
		parts.push(t("invalid", { count: report.invalidSpecs.length }));
	}
	if (report.missing.length > 0) {
		parts.push(t("missing", { count: report.missing.length, labels: summarizeLabels(report.missing.map((m) => m.label), t) }));
	}
	if (report.pinMismatch.length > 0) {
		parts.push(t("pins", { count: report.pinMismatch.length, labels: summarizeLabels(report.pinMismatch.map((m) => m.expected.label), t) }));
	}
	if (report.optionMismatch.length > 0) {
		parts.push(t("options", { count: report.optionMismatch.length, labels: summarizeLabels(report.optionMismatch.map((m) => m.expected.label), t) }));
	}
	if (report.piVersion.status === "outdated") {
		parts.push(t("outdated", { version: report.piVersion.raw ?? "?", min: report.minPiVersion ?? "?" }));
	} else if (report.piVersion.status === "unknown") {
		parts.push(t("unknown", { reason: singleLine(report.piVersion.reason ?? t("error")) }));
	}
	if (parts.length === 0) return undefined;
	return `[xiegent-sync] ${t("syncHint", { details: parts.join(" · ") })}`;
}

export function formatCheckSummary(report: DriftReport, language: UiLanguage = "ko"): string {
	const t = syncText(language);
	if (!report.ok) {
		return `[xiegent-sync] ${t("checkFailed", { reason: report.manifestError ?? t("manifestError") })}`;
	}
	const lines: string[] = [];
	const piText =
		report.piVersion.status === "ok"
			? `${report.piVersion.raw} (>= ${report.minPiVersion})`
			: report.piVersion.status === "outdated"
				? t("checkOutdated", { version: report.piVersion.raw ?? "?", min: report.minPiVersion ?? "?" })
				: t("checkUnknown", { reason: report.piVersion.reason ?? t("error") });
	lines.push(`[xiegent-sync] ${t("check", { version: piText })}`);
	if (report.settingsError) lines.push(`- ${t("settingsError", { reason: report.settingsError })}`);
	if (report.settingsMissing) lines.push(`- ${t("settingsMissing")}`);
	const list = (key: "checkInvalid" | "checkMissing" | "checkPins" | "checkOptions", items: string[]) => {
		if (items.length > 0) lines.push(`- ${t(key, { count: items.length, items: items.join(", ") })}`);
	};
	list("checkInvalid", report.invalidSpecs);
	list("checkMissing", report.missing.map((m) => m.source));
	list("checkPins", report.pinMismatch.map((m) => `${m.actualSource} -> ${m.expected.source}`));
	list("checkOptions", report.optionMismatch.map((m) => m.expected.source));
	if (!report.hasDrift) {
		lines.push(`- ${t("checkOk", { count: report.expectedPackages.length, preserved: report.preservedCount })}`);
	}
	return lines.join("\n");
}

function nextBackupPath(agentDir: string, nowMs: number): string {
	const base = path.join(agentDir, `settings.json.bak.${nowMs}`);
	if (!fs.existsSync(base)) return base;
	let idx = 1;
	while (fs.existsSync(`${base}.${idx}`)) idx += 1;
	return `${base}.${idx}`;
}

function writeSettingsAtomically(agentDir: string, nextObj: Record<string, unknown>, nowMs: number): { backupPath?: string } {
	fs.mkdirSync(agentDir, { recursive: true });
	const settingsPath = path.join(agentDir, "settings.json");
	let backupPath: string | undefined;
	if (fs.existsSync(settingsPath)) {
		backupPath = nextBackupPath(agentDir, nowMs);
		fs.copyFileSync(settingsPath, backupPath);
	}
	const tmpPath = path.join(agentDir, `.settings.json.tmp.${process.pid}.${nowMs}.${Math.random().toString(36).slice(2, 8)}`);
	const payload = `${JSON.stringify(nextObj, null, 2)}\n`;
	try {
		fs.writeFileSync(tmpPath, payload, "utf8");
		fs.renameSync(tmpPath, settingsPath);
	} catch (err) {
		try {
			fs.rmSync(tmpPath, { force: true });
		} catch {
			// ignore cleanup error
		}
		throw err;
	}
	return { backupPath };
}

/** `changed`: packages this run installed or option-aligned, counted once per package id (absent on early errors). */
export async function applyEnvSync(
	opts: EnvSyncResolvedOpts,
): Promise<{ level: "info" | "warning" | "error"; message: string; changed?: number }> {
	const t = syncText(getUiLanguage(opts.agentDir));
	const manifest = manifestFor(opts, t);
	if (!manifest.ok) {
		return { level: "error", message: `[xiegent-sync] ${t("syncFailed", { reason: manifest.error ?? t("manifestError") })}` };
	}
	const initialSettings = loadSettings(opts.agentDir, t);
	if (initialSettings.error) {
		return {
			level: "error",
			message: `[xiegent-sync] ${t("stopped", { reason: initialSettings.error })}`,
		};
	}

	const rawPi =
		opts.piVersion !== undefined
			? { ok: true as const, stdout: opts.piVersion }
			: await runExec(opts, ["--version"], EXEC_TIMEOUT_MS, t);
	const piInfo = interpretPiVersion(rawPi, manifest.minParsed, t);
	const initialReport = evaluateDrift(manifest, initialSettings, piInfo);

	const installTargets: ManifestPackage[] = [
		...initialReport.missing,
		...initialReport.pinMismatch.map((p) => p.expected),
	];
	const installed: string[] = [];
	const failedInstalls: Array<{ spec: string; reason: string }> = [];

	for (const pkg of installTargets) {
		if (!isValidPackageSpec(pkg.source)) {
			failedInstalls.push({ spec: pkg.source, reason: t("rejected") });
			continue;
		}
		const res = await runExec(opts, ["install", pkg.source], INSTALL_TIMEOUT_MS, t);
		if (res.ok) installed.push(pkg.source);
		else failedInstalls.push({ spec: pkg.source, reason: res.error });
	}
	const failedSet = new Set(failedInstalls.map((f) => f.spec));

	const currentSettings = loadSettings(opts.agentDir, t);
	if (currentSettings.error) {
		return {
			level: "error",
			message: `[xiegent-sync] ${t("afterInstall", { reason: currentSettings.error })}`,
		};
	}

	const optionPackages = manifest.packages.filter((p) => p.options !== undefined);
	const aligned: string[] = [];
	let settingsChanged = false;
	let backupPath: string | undefined;

	if (optionPackages.length > 0) {
		const optionById = new Map(optionPackages.map((p) => [p.id, p]));
		const nextPackages = [...currentSettings.packages];
		const seenIds = new Set<string>();

		for (let i = 0; i < nextPackages.length; i++) {
			const entry = nextPackages[i];
			const src = typeof entry === "string" ? entry : isRecord(entry) && typeof entry.source === "string" ? entry.source : null;
			if (!src) continue;
			const parsed = parsePackageIdentity(src);
			if (!parsed) continue;
			seenIds.add(parsed.id);
			const exp = optionById.get(parsed.id);
			if (!exp?.options) continue;
			const existingObj = isRecord(entry) ? entry : null;
			const targetSource = exp.ref !== undefined ? exp.source : src;
			const matchesOptions =
				existingObj !== null &&
				existingObj.source === targetSource &&
				(Object.entries(exp.options) as Array<[ResourceFilterKey, string[]]>).every(([k, arr]) =>
					stringArraysEqual(existingObj[k], arr),
				);
			if (!matchesOptions) {
				nextPackages[i] = existingObj
					? { ...existingObj, source: targetSource, ...exp.options }
					: { source: targetSource, ...exp.options };
				settingsChanged = true;
				aligned.push(targetSource);
			}
		}

		for (const exp of optionPackages) {
			if (!seenIds.has(exp.id) && !failedSet.has(exp.source) && exp.options) {
				nextPackages.push({ source: exp.source, ...exp.options });
				settingsChanged = true;
				aligned.push(exp.source);
			}
		}

		if (settingsChanged) {
			const baseSettings = currentSettings.rawObj ? { ...currentSettings.rawObj } : {};
			const written = writeSettingsAtomically(opts.agentDir, { ...baseSettings, packages: nextPackages }, opts.now());
			backupPath = written.backupPath;
		}
	}

	const summary: string[] = [];
	if (installed.length > 0) summary.push(t("installed", { count: installed.length }));
	if (aligned.length > 0) {
		const backup = backupPath ? ` (${t("backup", { file: path.basename(backupPath) })})` : "";
		summary.push(t("aligned", { count: aligned.length }) + backup);
	}
	if (manifest.invalidSpecs.length > 0) summary.push(t("skipped", { count: manifest.invalidSpecs.length, items: manifest.invalidSpecs.join(", ") }));
	if (failedInstalls.length > 0) {
		const items = failedInstalls.map((f) => `${f.spec}: ${f.reason}`).join("; ");
		summary.push(t("failed", { count: failedInstalls.length, items }));
	}
	if (summary.length === 0) summary.push(t("inSync"));

	const hints: string[] = [];
	if (installed.length > 0 || settingsChanged) {
		hints.push(t("reload"));
	}
	if (piInfo.status === "outdated") {
		hints.push(t("update", { details: t("outdated", { version: piInfo.raw ?? "?", min: manifest.minPiVersion ?? "?" }) }));
	} else if (piInfo.status === "unknown") {
		hints.push(t("unknown", { reason: piInfo.reason ?? t("error") }));
	}

	const level: "info" | "warning" | "error" =
		failedInstalls.length > 0 ? "error" : manifest.invalidSpecs.length > 0 || piInfo.status !== "ok" ? "warning" : "info";
	const suffix = hints.length > 0 ? `\n${t("hints", { details: hints.join(" / ") })}` : "";
	const changed = new Set([...installed, ...aligned].map((spec) => parsePackageIdentity(spec)?.id ?? spec)).size;
	return { level, message: `[xiegent-sync] ${summary.join(" · ")}${suffix}`, changed };
}

function hasCredentialPattern(source: string): boolean {
	return CREDENTIAL_PATTERNS.some((re) => re.test(source));
}

function isXiegentPackage(idInfo: ParsedIdentity): boolean {
	return idInfo.repoOrPkgName.toLowerCase() === "xiegent";
}

export function buildExportCandidates(
	agentDir: string,
	repoDir: string,
	opts: { privateOverlay?: { packages: PackageEntry[] } } = {},
): { ok: true; candidates: string[]; routedCandidates?: Array<{ spec: string; target: "public" | "private" }> } | { ok: false; error: string } {
	const t = syncText(getUiLanguage(agentDir));
	const manifest = loadManifest(repoDir, t);
	if (!manifest.ok) {
		return { ok: false, error: manifest.error ?? t("manifestError") };
	}
	const settings = loadSettings(agentDir, t);
	if (settings.error) {
		return { ok: false, error: settings.error };
	}
	if (settings.missing) {
		return opts.privateOverlay === undefined ? { ok: true, candidates: [] } : { ok: true, candidates: [], routedCandidates: [] };
	}

	const overlay = opts.privateOverlay;
	const knownIds = new Set(manifest.packages.map((p) => p.id));
	if (overlay !== undefined) {
		for (const entry of overlay.packages) {
			const spec = packageEntrySpec(entry);
			const idInfo = typeof spec === "string" ? parsePackageIdentity(spec.startsWith("-") ? spec.slice(1) : spec) : null;
			if (idInfo) knownIds.add(idInfo.id);
		}
	}
	const candidates: string[] = [];
	const seen = new Set<string>();

	for (const entry of settings.packages) {
		const source = typeof entry === "string" ? entry : isRecord(entry) && typeof entry.source === "string" ? entry.source : null;
		if (!source) continue;
		if (!source.startsWith("npm:") && !source.startsWith("git:")) continue;
		if (!isValidPackageSpec(source)) continue;
		if (hasCredentialPattern(source)) continue;
		const idInfo = parsePackageIdentity(source);
		if (!idInfo) continue;
		if (isXiegentPackage(idInfo)) continue;
		if (knownIds.has(idInfo.id)) continue;
		if (seen.has(idInfo.id)) continue;
		seen.add(idInfo.id);
		candidates.push(source);
	}

	if (overlay === undefined) return { ok: true, candidates };
	return {
		ok: true,
		candidates,
		routedCandidates: candidates.map((spec) => ({ spec, target: "private" as const })),
	};
}
