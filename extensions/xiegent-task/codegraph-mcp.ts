/**
 * Local `codegraph` MCP server integration and background repository indexing (`init -y`).
 *
 * Defensive purpose:
 * - Only `explore`, `debugger`, `planner`, and `reviewer` children receive `mcp__codegraph__*` tools and
 *   `XIEGENT_TASK_CODEGRAPH=1`; every other child role is unconditionally isolated with
 *   `--exclude-tools mcp__codegraph__*` and `XIEGENT_TASK_CODEGRAPH=""`.
 * - Every `codegraph` process registered or spawned by xiegent receives
 *   `CODEGRAPH_TELEMETRY=0`, `DO_NOT_TRACK=1`, and `CODEGRAPH_NO_DOWNLOAD=1`.
 * - Never executes `codegraph uninit` or deletes/rewrites repository files (only normalizes
 *   `.codegraph/` in `git rev-parse --git-path info/exclude` and records a non-destructive
 *   `xiegent-init-failed.json` marker inside an already-existing `.codegraph/` on failure).
 *
 * No pi package imports: tests import this module directly with plain option seams.
 */
import { ChildProcess, execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TASK_CODEGRAPH_ENV, isChild } from "../shared/task-env.ts";

export const CODEGRAPH_STATE_KEY = Symbol.for("xiegent.codegraph.v1");
export const CODEGRAPH_SERVER_NAME = "codegraph";
export const CODEGRAPH_TOOL_GLOB = "mcp__codegraph__*";
export const CODEGRAPH_DESCRIPTION = "Explore local repository symbol definitions, callers, callees, and call flow";
export const CODEGRAPH_REQUEST_TIMEOUT_SEC = 30;
export const CODEGRAPH_INIT_TIMEOUT_MS = 600_000;
export const CODEGRAPH_STDERR_TAIL_BYTES = 4096;
export const CODEGRAPH_FAILURE_MARKER = "xiegent-init-failed.json";
export const CODEGRAPH_ENV_OVERRIDES = {
	CODEGRAPH_TELEMETRY: "0",
	DO_NOT_TRACK: "1",
	CODEGRAPH_NO_DOWNLOAD: "1",
} as const;
export const CODEGRAPH_ROLES = new Set(["explore", "debugger", "planner", "reviewer"]);

export interface CodegraphLauncher {
	command: string;
	argsPrefix: string[];
}

export interface CodegraphRunningInit {
	child?: ChildProcess;
	startedAt: number;
	rootReal: string;
	killForShutdown: () => Promise<void>;
}

export interface CodegraphSharedSlot {
	runningInits: Map<string, CodegraphRunningInit>;
	excludeFailedRoots: Set<string>;
	initFailedRoots: Set<string>;
	loggedFailedRoots: Set<string>;
	loggedMcpSkipFiles: Set<string>;
	loggedMissingNode: boolean;
	stopped: boolean;
}

export interface ResolveCodegraphOpts {
	baseEnv?: Record<string, string | undefined>;
	pathDirs?: readonly string[];
	platform?: NodeJS.Platform;
	pathext?: string;
	execPath?: string;
	log?: (line: string) => void;
}

export interface RegisterCodegraphMcpOpts extends ResolveCodegraphOpts {
	agentDir?: string;
	cwd?: string;
	homeDir?: string;
	log?: (line: string) => void;
}

export interface InitCodegraphOpts extends ResolveCodegraphOpts {
	cwd?: string;
	homeDir?: string;
	initTimeoutMs?: number;
	log?: (line: string) => void;
	setTimer?: typeof setTimeout;
	clearTimer?: typeof clearTimeout;
	spawnFn?: typeof spawn;
}

export interface ShutdownCodegraphOpts {
	log?: (line: string) => void;
}

export type CodegraphInitRunResult =
	| { ok: true; exitCode: 0 }
	| {
			ok: false;
			reason: "nonzero-exit" | "timeout" | "shutdown-killed" | "spawn-error" | "locked-by-other";
			detail: string;
			markerWritten: boolean;
	  };

export type CodegraphInitOutcome =
	| { kind: "started"; root: string; result: CodegraphInitRunResult }
	| { kind: "already-running"; root: string }
	| { kind: "already-indexed"; root: string }
	| { kind: "failed-earlier"; root: string }
	| { kind: "exclude-failed"; root: string; detail: string }
	| { kind: "not-installed" | "child" | "not-git" | "home-dir" | "stopped" };

export interface CodegraphMcpPi {
	registerMcpServer?: (name: string, config: Record<string, unknown>) => unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	if (!isRecord(v)) return false;
	const proto = Object.getPrototypeOf(v);
	return proto === Object.prototype || proto === null;
}

function errorCode(e: unknown): string {
	return isRecord(e) && typeof e.code === "string" ? e.code : "";
}

function errorMessage(e: unknown): string {
	if (e instanceof Error) return e.message;
	return String(e);
}

function safeLog(log: (line: string) => void, line: string): void {
	try {
		log(line);
	} catch {
		/* a broken logger never alters control flow */
	}
}

function realpathNativeAsync(p: string): Promise<string> {
	return new Promise((resolve, reject) => {
		fs.realpath.native(p, (err, resolved) => {
			if (err) reject(err);
			else resolve(resolved);
		});
	});
}

function normalizePathKey(p: string, platform: NodeJS.Platform): string {
	return platform === "win32" || platform === "darwin" ? p.toLowerCase() : p;
}

/** PATHEXT entries plus their lower-case forms, so npm's lower-case `codegraph.cmd` is found on a case-sensitive file system too. */
function pathextWithLowerCase(raw: string): string[] {
	const exts = raw
		.split(";")
		.map((e) => e.trim())
		.filter(Boolean);
	return [...new Set(exts.flatMap((e) => [e, e.toLowerCase()]))];
}

export function normalizeCodegraphRole(roleOrTarget: string | undefined): string {
	if (typeof roleOrTarget !== "string") return "";
	const trimmed = roleOrTarget.trim();
	if (trimmed.startsWith("agent:")) return trimmed.slice("agent:".length).trim().toLowerCase();
	if (trimmed.startsWith("category:")) return "";
	return trimmed.toLowerCase();
}

export function getCodegraphSlot(): CodegraphSharedSlot {
	const g = globalThis as unknown as Record<symbol, unknown>;
	const current = g[CODEGRAPH_STATE_KEY];
	if (isRecord(current)) {
		const s = current as {
			runningInits?: unknown;
			excludeFailedRoots?: unknown;
			initFailedRoots?: unknown;
			loggedFailedRoots?: unknown;
			loggedMcpSkipFiles?: unknown;
			loggedMissingNode?: unknown;
			stopped?: unknown;
		};
		if (!(s.runningInits instanceof Map)) s.runningInits = new Map<string, CodegraphRunningInit>();
		if (!(s.excludeFailedRoots instanceof Set)) s.excludeFailedRoots = new Set<string>();
		if (!(s.initFailedRoots instanceof Set)) s.initFailedRoots = new Set<string>();
		if (!(s.loggedFailedRoots instanceof Set)) s.loggedFailedRoots = new Set<string>();
		if (!(s.loggedMcpSkipFiles instanceof Set)) s.loggedMcpSkipFiles = new Set<string>();
		if (typeof s.loggedMissingNode !== "boolean") s.loggedMissingNode = false;
		if (typeof s.stopped !== "boolean") s.stopped = Boolean(s.stopped);
		return s as CodegraphSharedSlot;
	}
	const fresh: CodegraphSharedSlot = {
		runningInits: new Map<string, CodegraphRunningInit>(),
		excludeFailedRoots: new Set<string>(),
		initFailedRoots: new Set<string>(),
		loggedFailedRoots: new Set<string>(),
		loggedMcpSkipFiles: new Set<string>(),
		loggedMissingNode: false,
		stopped: false,
	};
	g[CODEGRAPH_STATE_KEY] = fresh;
	return fresh;
}

function resolveJsRuntime(
	opts: ResolveCodegraphOpts | undefined,
	baseEnv: Record<string, string | undefined>,
	platform: NodeJS.Platform,
): { command: string; missingNode: boolean } {
	const execPath = opts?.execPath ?? process.execPath;
	if (/^(node|bun)(\.exe)?$/i.test(path.win32.basename(execPath))) {
		return { command: execPath, missingNode: false };
	}

	const rawPath = baseEnv.PATH ?? baseEnv.Path ?? "";
	const dirs = rawPath
		.split(path.delimiter)
		.map((d) => d.trim())
		.filter((d) => d !== "" && d !== ".");

	if (platform === "win32") {
		const pathextRaw = opts?.pathext ?? baseEnv.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
		const exts = pathextRaw
			.split(";")
			.map((e) => e.trim())
			.filter((e) => Boolean(e) && !/^\.(bat|cmd)$/i.test(e));
		for (const dir of dirs) {
			for (const ext of exts) {
				const variants = ext.toLowerCase() !== ext ? [ext, ext.toLowerCase()] : [ext];
				for (const variant of variants) {
					const candidate = path.join(dir, `node${variant}`);
					try {
						if (fs.statSync(candidate).isFile()) {
							return { command: fs.realpathSync.native(candidate), missingNode: false };
						}
					} catch {
						/* try next extension */
					}
				}
			}
		}
	} else {
		for (const dir of dirs) {
			const candidate = path.join(dir, "node");
			try {
				fs.accessSync(candidate, fs.constants.X_OK);
				if (!fs.statSync(candidate).isFile()) continue;
				return { command: fs.realpathSync.native(candidate), missingNode: false };
			} catch {
				/* try next PATH dir */
			}
		}
	}

	const slot = getCodegraphSlot();
	if (!slot.loggedMissingNode) {
		slot.loggedMissingNode = true;
		const log = opts?.log ?? ((line: string) => console.error(line));
		safeLog(log, "[xiegent-task] codegraph skipped: node not found on PATH (this pi runs as a compiled binary)");
	}
	return { command: "", missingNode: true };
}

interface ResolveLauncherResult {
	launcher: CodegraphLauncher | undefined;
	missingNode: boolean;
}

async function resolveCodegraphLauncherInternal(opts?: ResolveCodegraphOpts): Promise<ResolveLauncherResult> {
	const baseEnv = opts?.baseEnv ?? process.env;
	const platform = opts?.platform ?? process.platform;
	const rawDirs =
		opts?.pathDirs !== undefined
			? opts.pathDirs
			: (baseEnv.PATH ?? baseEnv.Path ?? "").split(path.delimiter);
	const dirs = rawDirs.map((d) => d.trim()).filter((d) => d !== "" && d !== ".");

	if (platform === "win32") {
		const pathextRaw = opts?.pathext ?? baseEnv.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
		const exts = pathextWithLowerCase(pathextRaw);
		for (const dir of dirs) {
			let foundDir: string | undefined;
			for (const ext of exts) {
				const shimPath = path.join(dir, `codegraph${ext}`);
				try {
					const st = await fsPromises.stat(shimPath);
					if (st.isFile()) {
						foundDir = dir;
						break;
					}
				} catch {
					/* try next extension */
				}
			}
			if (!foundDir) continue;
			const pkgDir = path.join(foundDir, "node_modules", "@colbymchenry", "codegraph");
			const pkgPath = path.join(pkgDir, "package.json");
			try {
				const rawPkg = await fsPromises.readFile(pkgPath, "utf8");
				const parsed: unknown = JSON.parse(rawPkg);
				if (!isPlainObject(parsed)) return { launcher: undefined, missingNode: false };
				const bin = parsed.bin;
				const binRel =
					typeof bin === "string"
						? bin
						: isPlainObject(bin) && typeof bin.codegraph === "string"
							? bin.codegraph
							: undefined;
				if (!binRel) return { launcher: undefined, missingNode: false };
				const entryPath = path.resolve(pkgDir, binRel);
				const entryStat = await fsPromises.stat(entryPath);
				if (!entryStat.isFile()) return { launcher: undefined, missingNode: false };
				const realEntry = await realpathNativeAsync(entryPath);
				const runtime = resolveJsRuntime(opts, baseEnv, platform);
				if (!runtime.command) return { launcher: undefined, missingNode: runtime.missingNode };
				return { launcher: { command: runtime.command, argsPrefix: [realEntry] }, missingNode: false };
			} catch {
				return { launcher: undefined, missingNode: false };
			}
		}
		return { launcher: undefined, missingNode: false };
	}

	for (const dir of dirs) {
		const candidate = path.join(dir, "codegraph");
		try {
			await fsPromises.access(candidate, fs.constants.X_OK);
			const st = await fsPromises.stat(candidate);
			if (!st.isFile()) continue;
			const realEntry = await realpathNativeAsync(candidate);
			const runtime = resolveJsRuntime(opts, baseEnv, platform);
			if (!runtime.command) return { launcher: undefined, missingNode: runtime.missingNode };
			return { launcher: { command: runtime.command, argsPrefix: [realEntry] }, missingNode: false };
		} catch {
			/* try next PATH dir */
		}
	}
	return { launcher: undefined, missingNode: false };
}

export async function resolveCodegraphLauncher(opts?: ResolveCodegraphOpts): Promise<CodegraphLauncher | undefined> {
	return (await resolveCodegraphLauncherInternal(opts)).launcher;
}

type McpJsonProbe =
	| { kind: "clear" }
	| { kind: "has-enabled-codegraph" }
	| { kind: "has-disabled-codegraph"; file: string }
	| { kind: "conflict"; file: string };

async function inspectMcpJsonFiles(opts?: RegisterCodegraphMcpOpts): Promise<McpJsonProbe> {
	const baseEnv = opts?.baseEnv ?? process.env;
	const homeDir = opts?.homeDir ?? os.homedir();
	const agentDir = opts?.agentDir ?? (baseEnv.PI_CODING_AGENT_DIR?.trim() || path.join(homeDir, ".pi", "agent"));
	const cwd = opts?.cwd ?? process.cwd();
	let hasEnabled = false;
	for (const file of [path.join(agentDir, "mcp.json"), path.join(cwd, ".pi", "mcp.json")]) {
		let st: fs.Stats;
		try {
			st = await fsPromises.lstat(file);
		} catch (e) {
			if (errorCode(e) === "ENOENT") continue;
			return { kind: "conflict", file };
		}
		if (st.isDirectory()) return { kind: "conflict", file };
		let parsed: unknown;
		try {
			let raw = await fsPromises.readFile(file, "utf8");
			if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
			parsed = JSON.parse(raw);
		} catch {
			return { kind: "conflict", file };
		}
		if (!isPlainObject(parsed)) return { kind: "conflict", file };
		const servers = parsed.mcpServers;
		if (servers !== undefined && !isPlainObject(servers)) return { kind: "conflict", file };
		if (isPlainObject(servers) && Object.hasOwn(servers, CODEGRAPH_SERVER_NAME)) {
			const entry = servers[CODEGRAPH_SERVER_NAME];
			if (isPlainObject(entry) && entry.enabled !== false) {
				hasEnabled = true;
				return { kind: "has-enabled-codegraph" };
			}
			return { kind: "has-disabled-codegraph", file };
		}
	}
	return hasEnabled ? { kind: "has-enabled-codegraph" } : { kind: "clear" };
}

async function findExistingCodegraphInMcpJson(opts?: RegisterCodegraphMcpOpts): Promise<{ skip: boolean; file?: string; enabledEntry: boolean }> {
	const baseEnv = opts?.baseEnv ?? process.env;
	const homeDir = opts?.homeDir ?? os.homedir();
	const agentDir = opts?.agentDir ?? (baseEnv.PI_CODING_AGENT_DIR?.trim() || path.join(homeDir, ".pi", "agent"));
	const cwd = opts?.cwd ?? process.cwd();
	let enabledEntry = false;
	for (const file of [path.join(agentDir, "mcp.json"), path.join(cwd, ".pi", "mcp.json")]) {
		let st: fs.Stats;
		try {
			st = await fsPromises.lstat(file);
		} catch (e) {
			if (errorCode(e) === "ENOENT") continue;
			return { skip: true, file, enabledEntry: false };
		}
		if (st.isDirectory()) return { skip: true, file, enabledEntry: false };
		let parsed: unknown;
		try {
			let raw = await fsPromises.readFile(file, "utf8");
			if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
			parsed = JSON.parse(raw);
		} catch {
			return { skip: true, file, enabledEntry: false };
		}
		if (!isPlainObject(parsed)) return { skip: true, file, enabledEntry: false };
		const servers = parsed.mcpServers;
		if (servers !== undefined && !isPlainObject(servers)) return { skip: true, file, enabledEntry: false };
		if (isPlainObject(servers) && Object.hasOwn(servers, CODEGRAPH_SERVER_NAME)) {
			const entry = servers[CODEGRAPH_SERVER_NAME];
			enabledEntry = isPlainObject(entry) && entry.enabled !== false;
			return { skip: true, file, enabledEntry };
		}
	}
	return { skip: false, enabledEntry: false };
}

export async function registerCodegraphMcp(pi: CodegraphMcpPi, opts?: RegisterCodegraphMcpOpts): Promise<boolean> {
	const log = opts?.log ?? ((line: string) => console.error(line));
	try {
		const baseEnv = opts?.baseEnv ?? process.env;
		if (isChild(baseEnv) && baseEnv[TASK_CODEGRAPH_ENV] !== "1") return false;
		if (typeof pi?.registerMcpServer !== "function") return false;

		const existing = await findExistingCodegraphInMcpJson(opts);
		if (existing.skip) {
			const slot = getCodegraphSlot();
			const fileKey = normalizePathKey(existing.file ?? "", opts?.platform ?? process.platform);
			if (!slot.loggedMcpSkipFiles.has(fileKey)) {
				slot.loggedMcpSkipFiles.add(fileKey);
				safeLog(log, `[xiegent-task] skipping codegraph MCP registration due to existing or unreadable ${existing.file}`);
			}
			return false;
		}

		const { launcher, missingNode } = await resolveCodegraphLauncherInternal(opts);
		if (!launcher) {
			if (!missingNode) {
				safeLog(log, "[xiegent-task] codegraph not found on PATH; skipping MCP registration");
			}
			return false;
		}

		pi.registerMcpServer(CODEGRAPH_SERVER_NAME, {
			command: launcher.command,
			args: [...launcher.argsPrefix, "serve", "--mcp"],
			env: { ...CODEGRAPH_ENV_OVERRIDES },
			exposure: "hidden",
			toolExposure: { codegraph_explore: "deferred" },
			timeout: CODEGRAPH_REQUEST_TIMEOUT_SEC,
			description: CODEGRAPH_DESCRIPTION,
		});
		return true;
	} catch (err) {
		safeLog(log, `[xiegent-task] codegraph MCP registration failed: ${errorMessage(err)}`);
		return false;
	}
}

export function codegraphMcpExcludeEntries(roleOrTarget: string | undefined, opts?: RegisterCodegraphMcpOpts): string[] {
	if (!CODEGRAPH_ROLES.has(normalizeCodegraphRole(roleOrTarget))) return [CODEGRAPH_TOOL_GLOB];
	if (opts === undefined || hasCodegraphInMcpJsonSync(opts)) return [CODEGRAPH_TOOL_GLOB];
	return [];
}

export async function codegraphMcpToolEntries(roleOrTarget: string | undefined, opts?: RegisterCodegraphMcpOpts): Promise<string[]> {
	if (!CODEGRAPH_ROLES.has(normalizeCodegraphRole(roleOrTarget))) return [];
	const probe = await inspectMcpJsonFiles(opts);
	if (probe.kind !== "clear") return [];
	if ((await resolveCodegraphLauncher(opts)) !== undefined) {
		return ["tool_search", CODEGRAPH_TOOL_GLOB];
	}
	return [];
}

export function resolveCodegraphLauncherSync(opts?: ResolveCodegraphOpts): CodegraphLauncher | undefined {
	const baseEnv = opts?.baseEnv ?? process.env;
	const platform = opts?.platform ?? process.platform;
	const rawDirs =
		opts?.pathDirs !== undefined
			? opts.pathDirs
			: (baseEnv.PATH ?? baseEnv.Path ?? "").split(path.delimiter);
	const dirs = rawDirs.map((d) => d.trim()).filter((d) => d !== "" && d !== ".");

	if (platform === "win32") {
		const pathextRaw = opts?.pathext ?? baseEnv.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
		const exts = pathextWithLowerCase(pathextRaw);
		for (const dir of dirs) {
			let foundDir: string | undefined;
			for (const ext of exts) {
				const shimPath = path.join(dir, `codegraph${ext}`);
				try {
					if (fs.statSync(shimPath).isFile()) {
						foundDir = dir;
						break;
					}
				} catch {
					/* try next extension */
				}
			}
			if (!foundDir) continue;
			const pkgDir = path.join(foundDir, "node_modules", "@colbymchenry", "codegraph");
			const pkgPath = path.join(pkgDir, "package.json");
			try {
				const parsed: unknown = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
				if (!isPlainObject(parsed)) return undefined;
				const bin = parsed.bin;
				const binRel =
					typeof bin === "string"
						? bin
						: isPlainObject(bin) && typeof bin.codegraph === "string"
							? bin.codegraph
							: undefined;
				if (!binRel) return undefined;
				const entryPath = path.resolve(pkgDir, binRel);
				if (!fs.statSync(entryPath).isFile()) return undefined;
				const realEntry = fs.realpathSync.native(entryPath);
				const runtime = resolveJsRuntime(opts, baseEnv, platform);
				if (!runtime.command) return undefined;
				return { command: runtime.command, argsPrefix: [realEntry] };
			} catch {
				return undefined;
			}
		}
		return undefined;
	}

	for (const dir of dirs) {
		const candidate = path.join(dir, "codegraph");
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			if (!fs.statSync(candidate).isFile()) continue;
			const realEntry = fs.realpathSync.native(candidate);
			const runtime = resolveJsRuntime(opts, baseEnv, platform);
			if (!runtime.command) return undefined;
			return { command: runtime.command, argsPrefix: [realEntry] };
		} catch {
			/* try next PATH dir */
		}
	}
	return undefined;
}

function hasCodegraphInMcpJsonSync(opts?: RegisterCodegraphMcpOpts): boolean {
	const baseEnv = opts?.baseEnv ?? process.env;
	const homeDir = opts?.homeDir ?? os.homedir();
	const agentDir = opts?.agentDir ?? (baseEnv.PI_CODING_AGENT_DIR?.trim() || path.join(homeDir, ".pi", "agent"));
	const cwd = opts?.cwd ?? process.cwd();
	for (const file of [path.join(agentDir, "mcp.json"), path.join(cwd, ".pi", "mcp.json")]) {
		let st: fs.Stats;
		try {
			st = fs.lstatSync(file);
		} catch (e) {
			if (errorCode(e) === "ENOENT") continue;
			return true;
		}
		if (st.isDirectory()) return true;
		let parsed: unknown;
		try {
			let raw = fs.readFileSync(file, "utf8");
			if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
			parsed = JSON.parse(raw);
		} catch {
			return true;
		}
		if (!isPlainObject(parsed)) return true;
		const servers = parsed.mcpServers;
		if (servers !== undefined && !isPlainObject(servers)) return true;
		if (isPlainObject(servers) && Object.hasOwn(servers, CODEGRAPH_SERVER_NAME)) {
			return true;
		}
	}
	return false;
}

export function resolveCodegraphForChildSync(
	roleOrTarget: string | undefined,
	opts?: RegisterCodegraphMcpOpts,
): { tools: string[]; allowTaskEnv: boolean } {
	if (!CODEGRAPH_ROLES.has(normalizeCodegraphRole(roleOrTarget))) {
		return { tools: [], allowTaskEnv: false };
	}
	if (hasCodegraphInMcpJsonSync(opts)) {
		return { tools: [], allowTaskEnv: false };
	}
	if (resolveCodegraphLauncherSync(opts) !== undefined) {
		return { tools: ["tool_search", CODEGRAPH_TOOL_GLOB], allowTaskEnv: true };
	}
	return { tools: [], allowTaskEnv: false };
}

function execGitAsync(args: string[], cwd: string, timeoutMs = 5000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		try {
			execFile("git", args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
				if (err) {
					resolve({ ok: false, stdout: String(stdout ?? ""), stderr: String(stderr ?? errorMessage(err)) });
				} else {
					resolve({ ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
				}
			});
		} catch (e) {
			resolve({ ok: false, stdout: "", stderr: errorMessage(e) });
		}
	});
}

function normalizeExcludeContent(raw: string): { next: string; changed: boolean } {
	const eol = raw.includes("\r\n") ? "\r\n" : "\n";
	if (raw === "") {
		return { next: `.codegraph/${eol}`, changed: true };
	}
	const endsWithNewline = raw.endsWith("\n");
	const rawLines = raw.split("\n");
	if (endsWithNewline) rawLines.pop();
	let seenCodegraph = false;
	const outLines: string[] = [];
	for (const line of rawLines) {
		const stripped = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (stripped === ".codegraph/") {
			if (!seenCodegraph) {
				seenCodegraph = true;
				outLines.push(line);
			}
		} else {
			outLines.push(line);
		}
	}
	if (!seenCodegraph) {
		if (!endsWithNewline && eol === "\r\n" && outLines.length > 0 && !outLines[outLines.length - 1].endsWith("\r")) {
			outLines[outLines.length - 1] += "\r";
		}
		outLines.push(eol === "\r\n" ? ".codegraph/\r" : ".codegraph/");
	}
	const trailingNewline = endsWithNewline || !seenCodegraph;
	const next = outLines.join("\n") + (trailingNewline ? "\n" : "");
	return { next, changed: next !== raw };
}

/**
 * True when `pid` was handed out by the OS for this child. With an injected spawnFn only a real
 * ChildProcess counts: a stand-in's made-up pid belongs to nobody, or to an unrelated process.
 */
function hasOsPid(child: unknown, opts: InitCodegraphOpts | undefined): boolean {
	return !opts?.spawnFn || child instanceof ChildProcess;
}

function killInitTree(pid: number | undefined, platform: NodeJS.Platform, child: ChildProcess, osPid: boolean): void {
	if (!osPid) {
		try {
			child.kill("SIGKILL");
		} catch {
			/* gone */
		}
		return;
	}
	if (platform === "win32") {
		if (pid && Number.isFinite(pid) && pid > 0) {
			try {
				execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {
					if (child.exitCode === null) {
						try {
							child.kill("SIGKILL");
						} catch {
							/* gone */
						}
					}
				});
			} catch {
				try {
					child.kill("SIGKILL");
				} catch {
					/* gone */
				}
			}
		} else {
			try {
				child.kill("SIGKILL");
			} catch {
				/* gone */
			}
		}
		return;
	}
	if (pid && Number.isFinite(pid) && pid > 0) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				child.kill("SIGKILL");
			} catch {
				/* gone */
			}
		}
	} else {
		try {
			child.kill("SIGKILL");
		} catch {
			/* gone */
		}
	}
}

export async function maybeInitCodegraphIndex(opts?: InitCodegraphOpts): Promise<CodegraphInitOutcome> {
	const baseEnv = opts?.baseEnv ?? process.env;
	if (isChild(baseEnv)) return { kind: "child" };

	const slot = getCodegraphSlot();
	if (slot.stopped) return { kind: "stopped" };

	const platform = opts?.platform ?? process.platform;
	const log = opts?.log ?? ((line: string) => console.error(line));
	const cwd = opts?.cwd ?? process.cwd();
	const homeDir = opts?.homeDir ?? os.homedir();
	const initTimeoutMs = opts?.initTimeoutMs ?? CODEGRAPH_INIT_TIMEOUT_MS;
	const setTimerFn = opts?.setTimer ?? setTimeout;
	const clearTimerFn = opts?.clearTimer ?? clearTimeout;
	const spawnFn = opts?.spawnFn ?? spawn;

	const launcher = await resolveCodegraphLauncher(opts);
	if (slot.stopped) return { kind: "stopped" };
	if (!launcher) return { kind: "not-installed" };

	const inside = await execGitAsync(["rev-parse", "--is-inside-work-tree"], cwd, 5000);
	if (slot.stopped) return { kind: "stopped" };
	if (!inside.ok || inside.stdout.trim() !== "true") return { kind: "not-git" };

	const top = await execGitAsync(["rev-parse", "--show-toplevel"], cwd, 5000);
	if (slot.stopped) return { kind: "stopped" };
	const rawRoot = top.stdout.replace(/\r?\n$/, "");
	if (!top.ok || !rawRoot) return { kind: "not-git" };

	let rootReal: string;
	try {
		rootReal = await realpathNativeAsync(rawRoot);
	} catch {
		rootReal = path.resolve(rawRoot);
	}
	if (slot.stopped) return { kind: "stopped" };

	let homeReal: string;
	try {
		homeReal = await realpathNativeAsync(homeDir);
	} catch {
		homeReal = path.resolve(homeDir);
	}
	if (slot.stopped) return { kind: "stopped" };

	const rootKey = normalizePathKey(rootReal, platform);
	const homeKey = normalizePathKey(homeReal, platform);
	if (rootKey === homeKey || path.parse(rootReal).root === rootReal) {
		return { kind: "home-dir" };
	}

	if (slot.runningInits.has(rootKey)) {
		return { kind: "already-running", root: rootReal };
	}

	const cgDir = path.join(rootReal, ".codegraph");
	let cgExists = false;
	try {
		await fsPromises.lstat(cgDir);
		cgExists = true;
	} catch {
		cgExists = false;
	}
	if (slot.stopped) return { kind: "stopped" };

	if (cgExists) {
		const markerPath = path.join(cgDir, CODEGRAPH_FAILURE_MARKER);
		let hasMarker = false;
		try {
			await fsPromises.lstat(markerPath);
			hasMarker = true;
		} catch {
			hasMarker = false;
		}
		if (slot.stopped) return { kind: "stopped" };
		if (hasMarker) {
			if (!slot.loggedFailedRoots.has(rootKey)) {
				slot.loggedFailedRoots.add(rootKey);
				safeLog(
					log,
					`[xiegent-task] codegraph index in ${rootReal} failed earlier; recover manually with: codegraph uninit -f ${rootReal} && codegraph init -y ${rootReal}`,
				);
			}
			return { kind: "failed-earlier", root: rootReal };
		}
		return { kind: "already-indexed", root: rootReal };
	}

	if (slot.initFailedRoots.has(rootKey)) {
		return { kind: "failed-earlier", root: rootReal };
	}

	if (slot.excludeFailedRoots.has(rootKey)) {
		return { kind: "exclude-failed", root: rootReal, detail: "cached" };
	}

	const entry: CodegraphRunningInit = {
		startedAt: Date.now(),
		rootReal,
		killForShutdown: async () => {},
	};
	slot.runningInits.set(rootKey, entry);

	try {
		const gitExclude = await execGitAsync(["rev-parse", "--git-path", "info/exclude"], rootReal, 5000);
		if (slot.stopped) return { kind: "stopped" };
		const relExclude = gitExclude.stdout.replace(/\r?\n$/, "");
		if (!gitExclude.ok || !relExclude) {
			const detail = gitExclude.stderr.trim() || "git rev-parse --git-path info/exclude failed";
			slot.excludeFailedRoots.add(rootKey);
			safeLog(log, `[xiegent-task] codegraph exclude update failed for ${rootReal}: ${detail}`);
			return { kind: "exclude-failed", root: rootReal, detail };
		}
		const excludePath = path.resolve(rootReal, relExclude);

		let rawExclude = "";
		let excludeExisted = true;
		try {
			rawExclude = await fsPromises.readFile(excludePath, "utf8");
		} catch (e) {
			if (errorCode(e) === "ENOENT") {
				rawExclude = "";
				excludeExisted = false;
			} else {
				const detail = errorMessage(e);
				slot.excludeFailedRoots.add(rootKey);
				safeLog(log, `[xiegent-task] codegraph exclude update failed for ${rootReal}: ${detail}`);
				return { kind: "exclude-failed", root: rootReal, detail };
			}
		}
		if (slot.stopped) return { kind: "stopped" };

		const { next, changed } = normalizeExcludeContent(rawExclude);
		if (changed || !excludeExisted) {
			try {
				await fsPromises.mkdir(path.dirname(excludePath), { recursive: true });
				await fsPromises.writeFile(excludePath, next, "utf8");
			} catch (e) {
				const detail = errorMessage(e);
				slot.excludeFailedRoots.add(rootKey);
				safeLog(log, `[xiegent-task] codegraph exclude update failed for ${rootReal}: ${detail}`);
				return { kind: "exclude-failed", root: rootReal, detail };
			}
		}
		if (slot.stopped) return { kind: "stopped" };

		let child: ChildProcess;
		try {
			child = spawnFn(launcher.command, [...launcher.argsPrefix, "init", "-y", rootReal], {
				cwd: rootReal,
				shell: false,
				stdio: ["ignore", "ignore", "pipe"],
				detached: platform !== "win32",
				windowsHide: true,
				env: { ...baseEnv, ...CODEGRAPH_ENV_OVERRIDES },
			});
		} catch (e) {
			const detail = errorMessage(e);
			safeLog(log, `[xiegent-task] codegraph init failed for ${rootReal} (spawn-error): ${detail}`);
			return {
				kind: "started",
				root: rootReal,
				result: { ok: false, reason: "spawn-error", detail, markerWritten: false },
			};
		}

		entry.child = child;
		const osPid = hasOsPid(child, opts);
		try {
			child.unref?.();
		} catch {
			/* ignore */
		}

		let stderrTail: Buffer = Buffer.alloc(0);
		child.stderr?.on("data", (chunk: Buffer | string) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			const combined = stderrTail.length > 0 ? Buffer.concat([stderrTail, buf]) : buf;
			stderrTail =
				combined.length > CODEGRAPH_STDERR_TAIL_BYTES
					? combined.subarray(combined.length - CODEGRAPH_STDERR_TAIL_BYTES)
					: combined;
		});

		let killReason: "timeout" | "shutdown-killed" | undefined;
		let settled = false;
		let timerHandle: ReturnType<typeof setTimeout> | undefined;

		const finalizeExit = async (exitCode: number | null, spawnErr: unknown): Promise<CodegraphInitRunResult> => {
			if (spawnErr === undefined && killReason === undefined && exitCode === 0) {
				safeLog(log, `[xiegent-task] codegraph init completed for ${rootReal}`);
				return { ok: true, exitCode: 0 };
			}
			const stderrText = stderrTail.toString("utf8");
			if (killReason === undefined && stderrText.includes("locked by another process")) {
				safeLog(log, `[xiegent-task] codegraph init skipped for ${rootReal}: database locked by another process`);
				return {
					ok: false,
					reason: "locked-by-other",
					detail: "locked by another process",
					markerWritten: false,
				};
			}
			const reason: "nonzero-exit" | "timeout" | "shutdown-killed" | "spawn-error" =
				killReason ?? (spawnErr !== undefined ? "spawn-error" : "nonzero-exit");
			const detail =
				spawnErr !== undefined ? errorMessage(spawnErr) : killReason ?? `exit code ${exitCode ?? "null"}`;
			let markerWritten = false;
			try {
				const st = await fsPromises.stat(cgDir);
				if (st.isDirectory()) {
					await fsPromises.writeFile(
						path.join(cgDir, CODEGRAPH_FAILURE_MARKER),
						JSON.stringify({ at: new Date().toISOString(), reason }),
						"utf8",
					);
					markerWritten = true;
				}
			} catch {
				/* .codegraph does not exist; leave no marker and delete nothing */
			}
			if (!markerWritten && reason !== "spawn-error") {
				slot.initFailedRoots.add(rootKey);
			}
			safeLog(log, `[xiegent-task] codegraph init failed for ${rootReal} (${reason}): ${detail}`);
			return { ok: false, reason, detail, markerWritten };
		};

		const donePromise = new Promise<CodegraphInitRunResult>((resolve) => {
			const settle = (exitCode: number | null, spawnErr: unknown) => {
				if (settled) return;
				settled = true;
				if (timerHandle !== undefined) {
					try {
						clearTimerFn(timerHandle);
					} catch {
						/* ignore */
					}
					timerHandle = undefined;
				}
				void finalizeExit(exitCode, spawnErr).then(resolve);
			};

			timerHandle = setTimerFn(() => {
				if (settled) return;
				killReason ??= "timeout";
				killInitTree(child.pid, platform, child, osPid);
			}, Math.max(0, initTimeoutMs));
			(timerHandle as { unref?: () => void } | undefined)?.unref?.();

			child.once("error", (err) => {
				settle(null, err);
			});
			child.once("close", (code) => {
				settle(code, undefined);
			});
		});

		entry.killForShutdown = async () => {
			if (!settled) {
				killReason ??= "shutdown-killed";
				killInitTree(child.pid, platform, child, osPid);
			}
			await donePromise;
		};

		const result = await donePromise;
		return { kind: "started", root: rootReal, result };
	} finally {
		if (slot.runningInits.get(rootKey) === entry) {
			slot.runningInits.delete(rootKey);
		}
	}
}

export async function shutdownCodegraphInits(reason: string | undefined, _opts?: ShutdownCodegraphOpts): Promise<void> {
	if (reason === "reload") return;
	const slot = getCodegraphSlot();
	slot.stopped = true;
	const entries = [...slot.runningInits.values()];
	await Promise.allSettled(entries.map((entry) => entry.killForShutdown()));
}
