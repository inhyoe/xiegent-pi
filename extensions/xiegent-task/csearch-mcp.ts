/**
 * `csearch` MCP tool isolation for child agents and lead session-start background workspace indexing.
 *
 * Defensive purpose:
 * - Only `explore`, `debugger`, `planner`, and `reviewer` children may receive `mcp__csearch__semantic_search`
 *   (and only when a valid `mcpServers.csearch` entry exists in `mcp.json`); every other child role (and
 *   missing/empty roles) is unconditionally isolated with `--exclude-tools mcp__csearch__*` (fail-closed).
 * - Lead `session_start` checks Colab health + git repository and runs `uv run --script <csearch.py> index
 *   --workspace <cwd> --require-online` at most once per session in the background with `shell: false`.
 *
 * No pi package imports: tests import this module directly with plain option seams.
 */
import { ChildProcess, execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type ColabClientOptions, type ColabHealthResult, checkHealth } from "../shared/colab-client.ts";
import { DEFAULT_CSEARCH_SCRIPT, resolveCsearchScriptPath as resolveSharedCsearchScriptPath } from "../shared/csearch-script.ts";
import { redactText } from "../shared/redact.ts";
import { isChild } from "../shared/task-env.ts";

export const CSEARCH_STATE_KEY = Symbol.for("xiegent.csearch.v1");
export const CSEARCH_SERVER_NAME = "csearch";
export const CSEARCH_SEMANTIC_SEARCH_TOOL = "mcp__csearch__semantic_search";
export const CSEARCH_TOOL_GLOB = "mcp__csearch__*";
export const CSEARCH_DEFAULT_SCRIPT = DEFAULT_CSEARCH_SCRIPT;
/** Idle limit: the index child is killed after this long without any stderr output (progress lines re-arm it). */
export const CSEARCH_INDEX_TIMEOUT_MS = 120_000;
/** Hard cap on one index run, however steadily it keeps printing progress. */
export const CSEARCH_INDEX_MAX_MS = 1_800_000;
const CSEARCH_LAST_OUTPUT_MAX_LINES = 3;
const CSEARCH_LAST_OUTPUT_MAX_CHARS = 300;
export const CSEARCH_STDERR_TAIL_BYTES = 4096;
export const CSEARCH_ROLES = new Set(["explore", "debugger", "planner", "reviewer"]);

export interface CsearchMcpToolOpts {
	agentDir?: string;
	cwd?: string;
	homeDir?: string;
	baseEnv?: Record<string, string | undefined>;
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

/** Matches `normalizeCodegraphRole`: strips `agent:` prefix, rejects `category:`, lowercases and trims. */
export function normalizeCsearchRole(roleOrTarget: string | undefined): string {
	if (typeof roleOrTarget !== "string") return "";
	const trimmed = roleOrTarget.trim();
	if (trimmed.startsWith("agent:")) return trimmed.slice("agent:".length).trim().toLowerCase();
	if (trimmed.startsWith("category:")) return "";
	return trimmed.toLowerCase();
}

type CsearchEntryProbe =
	| { kind: "found"; enabled: boolean }
	| { kind: "absent" }
	| { kind: "invalid" };

function probeCsearchEntryInMcpJson(file: string): CsearchEntryProbe {
	let st: fs.Stats;
	try {
		st = fs.lstatSync(file);
	} catch (e) {
		if (errorCode(e) === "ENOENT") return { kind: "absent" };
		return { kind: "invalid" };
	}
	if (st.isDirectory()) return { kind: "invalid" };
	let parsed: unknown;
	try {
		let raw = fs.readFileSync(file, "utf8");
		if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
		parsed = JSON.parse(raw);
	} catch {
		return { kind: "invalid" };
	}
	if (!isPlainObject(parsed)) return { kind: "invalid" };
	const servers = parsed.mcpServers;
	if (servers === undefined) return { kind: "absent" };
	if (!isPlainObject(servers)) return { kind: "invalid" };
	if (!Object.hasOwn(servers, CSEARCH_SERVER_NAME)) return { kind: "absent" };

	const entry = servers[CSEARCH_SERVER_NAME];
	if (!isPlainObject(entry)) return { kind: "invalid" };
	if (entry.enabled === false) return { kind: "found", enabled: false };
	if (entry.command !== undefined && (typeof entry.command !== "string" || entry.command.trim() === "")) {
		return { kind: "invalid" };
	}
	if (entry.url !== undefined && (typeof entry.url !== "string" || entry.url.trim() === "")) {
		return { kind: "invalid" };
	}
	return { kind: "found", enabled: true };
}

function hasValidCsearchInMcpJsonSync(opts: CsearchMcpToolOpts | undefined): boolean {
	if (!opts) return false;
	const hasAgentDir = typeof opts.agentDir === "string" && opts.agentDir.trim() !== "";
	const hasCwd = typeof opts.cwd === "string" && opts.cwd.trim() !== "";
	if (!hasAgentDir && !hasCwd && !opts.baseEnv && !opts.homeDir) return false;

	const files: string[] = [];
	if (hasAgentDir) {
		files.push(path.join(opts.agentDir!, "mcp.json"));
	} else if (hasCwd || opts.baseEnv || opts.homeDir) {
		const baseEnv = opts.baseEnv ?? process.env;
		const homeDir = opts.homeDir ?? os.homedir();
		const resolvedAgentDir = baseEnv.PI_CODING_AGENT_DIR?.trim() || path.join(homeDir, ".pi", "agent");
		files.push(path.join(resolvedAgentDir, "mcp.json"));
	}
	if (hasCwd) {
		files.push(path.join(opts.cwd!, ".pi", "mcp.json"));
	}

	let enabled = false;
	for (const file of files) {
		const probe = probeCsearchEntryInMcpJson(file);
		if (probe.kind === "invalid") return false;
		if (probe.kind === "found") enabled = probe.enabled;
	}
	return enabled;
}

export function csearchMcpToolEntries(roleOrTarget: string | undefined, opts?: CsearchMcpToolOpts): string[] {
	if (!CSEARCH_ROLES.has(normalizeCsearchRole(roleOrTarget))) return [];
	return hasValidCsearchInMcpJsonSync(opts) ? [CSEARCH_SEMANTIC_SEARCH_TOOL] : [];
}

export function csearchMcpExcludeEntries(roleOrTarget: string | undefined): string[] {
	return CSEARCH_ROLES.has(normalizeCsearchRole(roleOrTarget)) ? [] : [CSEARCH_TOOL_GLOB];
}

export interface CsearchLauncher {
	command: string;
	argsPrefix: string[];
}

export interface CsearchRunningIndex {
	child?: ChildProcess;
	startedAt: number;
	rootReal: string;
	killForShutdown: () => Promise<void>;
}

export interface CsearchSharedSlot {
	runningIndexes: Map<string, CsearchRunningIndex>;
	startedRoots: Set<string>;
	stopped: boolean;
}

export interface CsearchIndexOpts {
	cwd?: string;
	baseEnv?: Record<string, string | undefined>;
	pathDirs?: readonly string[];
	platform?: NodeJS.Platform;
	pathext?: string;
	uvCommand?: string;
	uvArgsPrefix?: readonly string[];
	csearchScript?: string;
	csearchHome?: string;
	checkHealthFn?: (opts?: ColabClientOptions) => Promise<ColabHealthResult>;
	fetch?: typeof fetch;
	indexTimeoutMs?: number;
	indexMaxMs?: number;
	spawnFn?: typeof spawn;
	setTimer?: typeof setTimeout;
	clearTimer?: typeof clearTimeout;
	log?: (line: string) => void;
}

export type CsearchIndexRunResult =
	| { ok: true; exitCode: 0 }
	| { ok: false; reason: "nonzero-exit" | "timeout" | "shutdown-killed" | "spawn-error"; detail: string };

export type CsearchIndexOutcome =
	| { kind: "started"; root: string; result: CsearchIndexRunResult }
	| { kind: "already-running"; root: string }
	| { kind: "already-started"; root: string }
	| { kind: "colab-offline"; reason: string }
	| { kind: "uv-not-found" | "child" | "not-git" | "stopped" };

export function getCsearchSlot(): CsearchSharedSlot {
	const g = globalThis as unknown as Record<symbol, unknown>;
	const current = g[CSEARCH_STATE_KEY];
	if (isRecord(current)) {
		const s = current as {
			runningIndexes?: unknown;
			startedRoots?: unknown;
			stopped?: unknown;
		};
		if (!(s.runningIndexes instanceof Map)) s.runningIndexes = new Map<string, CsearchRunningIndex>();
		if (!(s.startedRoots instanceof Set)) s.startedRoots = new Set<string>();
		if (typeof s.stopped !== "boolean") s.stopped = Boolean(s.stopped);
		return s as CsearchSharedSlot;
	}
	const fresh: CsearchSharedSlot = {
		runningIndexes: new Map<string, CsearchRunningIndex>(),
		startedRoots: new Set<string>(),
		stopped: false,
	};
	g[CSEARCH_STATE_KEY] = fresh;
	return fresh;
}

/** Shared resolution (design R7): arg -> `CSEARCH_SCRIPT` -> `install.json` -> default. */
export function resolveCsearchScriptPath(opts?: {
	csearchScript?: string;
	csearchHome?: string;
	baseEnv?: Record<string, string | undefined>;
	env?: Record<string, string | undefined>;
}): string {
	return resolveSharedCsearchScriptPath({
		csearchScript: opts?.csearchScript,
		csearchHome: opts?.csearchHome,
		baseEnv: opts?.baseEnv,
		env: opts?.env,
	});
}

function safeLog(log: (line: string) => void, line: string): void {
	try {
		log(line);
	} catch {
		/* a broken logger never alters control flow */
	}
}

function errorMessage(e: unknown): string {
	if (e instanceof Error) return e.message;
	return String(e);
}

function normalizePathKey(p: string, platform: NodeJS.Platform): string {
	return platform === "win32" || platform === "darwin" ? p.toLowerCase() : p;
}

function realpathNativeAsync(p: string): Promise<string> {
	return new Promise((resolve, reject) => {
		fs.realpath.native(p, (err, resolved) => {
			if (err) reject(err);
			else resolve(resolved);
		});
	});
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

async function resolveUvLauncher(opts?: CsearchIndexOpts): Promise<CsearchLauncher | undefined> {
	if (typeof opts?.uvCommand === "string" && opts.uvCommand.trim() !== "") {
		return {
			command: opts.uvCommand,
			argsPrefix: [...(opts.uvArgsPrefix ?? [])],
		};
	}

	const baseEnv = opts?.baseEnv ?? process.env;
	const platform = opts?.platform ?? process.platform;
	const rawDirs =
		opts?.pathDirs !== undefined
			? opts.pathDirs
			: (baseEnv.PATH ?? baseEnv.Path ?? "").split(path.delimiter);
	const dirs = rawDirs.map((d) => d.trim()).filter((d) => d !== "" && d !== ".");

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
					const candidate = path.join(dir, `uv${variant}`);
					try {
						const st = await fsPromises.stat(candidate);
						if (st.isFile()) {
							return { command: await realpathNativeAsync(candidate), argsPrefix: [] };
						}
					} catch {
						/* try next extension */
					}
				}
			}
		}
		return undefined;
	}

	for (const dir of dirs) {
		const candidate = path.join(dir, "uv");
		try {
			await fsPromises.access(candidate, fs.constants.X_OK);
			const st = await fsPromises.stat(candidate);
			if (!st.isFile()) continue;
			return { command: await realpathNativeAsync(candidate), argsPrefix: [] };
		} catch {
			/* try next PATH dir */
		}
	}
	return undefined;
}

/**
 * True when `pid` was handed out by the OS for this child. With an injected spawnFn only a real
 * ChildProcess counts: a stand-in's made-up pid belongs to nobody, or to an unrelated process.
 */
function hasOsPid(child: unknown, opts: CsearchIndexOpts | undefined): boolean {
	return !opts?.spawnFn || child instanceof ChildProcess;
}

function formatIndexDuration(ms: number): string {
	return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000}분` : `${Math.round(ms / 1000)}초`;
}

/** Cause plus the last non-empty stderr lines (secrets masked on the whole tail before cutting). */
function timeoutDetail(cause: "idle" | "max" | undefined, idleMs: number, maxMs: number, tail: Buffer): string {
	const lines = redactText(tail.toString("utf8"))
		.split(/\r\n|\r|\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.slice(-CSEARCH_LAST_OUTPUT_MAX_LINES);
	const last = lines.length > 0 ? lines.join(" / ").slice(-CSEARCH_LAST_OUTPUT_MAX_CHARS) : "없음";
	const head =
		cause === "max"
			? `전체 상한 ${formatIndexDuration(maxMs)} 넘김`
			: `진행 출력 없이 ${Math.round(idleMs / 1000)}초 지남`;
	return `${head} · 마지막 출력: ${last}`;
}

function killIndexTree(pid: number | undefined, platform: NodeJS.Platform, child: ChildProcess, osPid: boolean): void {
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

export async function maybeIndexCsearchWorkspace(opts?: CsearchIndexOpts): Promise<CsearchIndexOutcome> {
	const log = opts?.log ?? ((line: string) => console.error(line));
	try {
		const baseEnv = opts?.baseEnv ?? process.env;
		if (isChild(baseEnv)) return { kind: "child" };

		const slot = getCsearchSlot();
		if (slot.stopped) return { kind: "stopped" };

		const healthFn = opts?.checkHealthFn ?? checkHealth;
		let health: ColabHealthResult;
		try {
			health = await healthFn({
				...(opts?.csearchHome !== undefined ? { csearchHome: opts.csearchHome } : {}),
				...(opts?.fetch ? { fetch: opts.fetch } : {}),
			});
		} catch (e) {
			return { kind: "colab-offline", reason: errorMessage(e) };
		}
		if (slot.stopped) return { kind: "stopped" };
		if (!health.ok) return { kind: "colab-offline", reason: health.reason };

		const cwd = opts?.cwd ?? process.cwd();
		const inside = await execGitAsync(["rev-parse", "--is-inside-work-tree"], cwd, 5000);
		if (slot.stopped) return { kind: "stopped" };
		if (!inside.ok || inside.stdout.trim() !== "true") return { kind: "not-git" };

		const top = await execGitAsync(["rev-parse", "--show-toplevel"], cwd, 5000);
		if (slot.stopped) return { kind: "stopped" };
		const rawRoot = top.stdout.replace(/\r?\n$/, "") || cwd;
		let rootReal: string;
		try {
			rootReal = await realpathNativeAsync(rawRoot);
		} catch {
			rootReal = path.resolve(rawRoot);
		}
		if (slot.stopped) return { kind: "stopped" };

		const platform = opts?.platform ?? process.platform;
		const rootKey = normalizePathKey(rootReal, platform);
		if (slot.runningIndexes.has(rootKey)) return { kind: "already-running", root: rootReal };
		if (slot.startedRoots.has(rootKey)) return { kind: "already-started", root: rootReal };

		const launcher = await resolveUvLauncher(opts);
		if (slot.stopped) return { kind: "stopped" };
		if (!launcher) return { kind: "uv-not-found" };

		if (slot.runningIndexes.has(rootKey)) return { kind: "already-running", root: rootReal };
		if (slot.startedRoots.has(rootKey)) return { kind: "already-started", root: rootReal };

		const scriptPath = resolveCsearchScriptPath({ csearchScript: opts?.csearchScript, csearchHome: opts?.csearchHome, baseEnv });
		const indexTimeoutMs = opts?.indexTimeoutMs ?? CSEARCH_INDEX_TIMEOUT_MS;
		const indexMaxMs = opts?.indexMaxMs ?? CSEARCH_INDEX_MAX_MS;
		const setTimerFn = opts?.setTimer ?? setTimeout;
		const clearTimerFn = opts?.clearTimer ?? clearTimeout;
		const spawnFn = opts?.spawnFn ?? spawn;

		slot.startedRoots.add(rootKey);
		const entry: CsearchRunningIndex = {
			startedAt: Date.now(),
			rootReal,
			killForShutdown: async () => {},
		};
		slot.runningIndexes.set(rootKey, entry);

		try {
			const args = [
				...launcher.argsPrefix,
				"run",
				"--script",
				scriptPath,
				"index",
				"--workspace",
				cwd,
				"--require-online",
			];
			let child: ChildProcess;
			try {
				child = spawnFn(launcher.command, args, {
					cwd,
					shell: false,
					stdio: ["ignore", "ignore", "pipe"],
					detached: platform !== "win32",
					windowsHide: true,
					env: { ...baseEnv },
				});
			} catch (e) {
				const detail = errorMessage(e);
				safeLog(log, `[xiegent-task] csearch index failed for ${cwd} (spawn-error): ${detail}`);
				return { kind: "started", root: rootReal, result: { ok: false, reason: "spawn-error", detail } };
			}

			entry.child = child;
			const osPid = hasOsPid(child, opts);
			try {
				child.unref?.();
			} catch {
				/* ignore */
			}

			let stderrTail: Buffer = Buffer.alloc(0);
			let killReason: "timeout" | "shutdown-killed" | undefined;
			let timeoutCause: "idle" | "max" | undefined;
			let settled = false;
			let idleHandle: ReturnType<typeof setTimeout> | undefined;
			let maxHandle: ReturnType<typeof setTimeout> | undefined;

			const clearHandle = (handle: ReturnType<typeof setTimeout> | undefined) => {
				if (handle === undefined) return;
				try {
					clearTimerFn(handle);
				} catch {
					/* ignore */
				}
			};
			const armIdleTimer = () => {
				clearHandle(idleHandle);
				idleHandle = setTimerFn(() => {
					if (settled || killReason !== undefined) return;
					killReason = "timeout";
					timeoutCause = "idle";
					killIndexTree(child.pid, platform, child, osPid);
				}, Math.max(0, indexTimeoutMs));
				(idleHandle as { unref?: () => void } | undefined)?.unref?.();
			};

			child.stderr?.on("data", (chunk: Buffer | string) => {
				const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
				const combined = stderrTail.length > 0 ? Buffer.concat([stderrTail, buf]) : buf;
				stderrTail =
					combined.length > CSEARCH_STDERR_TAIL_BYTES
						? combined.subarray(combined.length - CSEARCH_STDERR_TAIL_BYTES)
						: combined;
				if (!settled && killReason === undefined) armIdleTimer();
			});

			const donePromise = new Promise<CsearchIndexRunResult>((resolve) => {
				const settle = (exitCode: number | null, spawnErr: unknown) => {
					if (settled) return;
					settled = true;
					clearHandle(idleHandle);
					clearHandle(maxHandle);
					idleHandle = undefined;
					maxHandle = undefined;
					if (spawnErr === undefined && killReason === undefined && exitCode === 0) {
						resolve({ ok: true, exitCode: 0 });
						return;
					}
					const reason: "nonzero-exit" | "timeout" | "shutdown-killed" | "spawn-error" =
						killReason ?? (spawnErr !== undefined ? "spawn-error" : "nonzero-exit");
					const stderrText = stderrTail.toString("utf8").trim();
					const detail =
						spawnErr !== undefined
							? errorMessage(spawnErr)
							: killReason === "timeout"
								? timeoutDetail(timeoutCause, indexTimeoutMs, indexMaxMs, stderrTail)
								: killReason ?? (stderrText || `exit code ${exitCode ?? "null"}`);
					safeLog(log, `[xiegent-task] csearch index failed for ${cwd} (${reason}): ${detail}`);
					resolve({ ok: false, reason, detail });
				};

				armIdleTimer();
				maxHandle = setTimerFn(() => {
					if (settled || killReason !== undefined) return;
					killReason = "timeout";
					timeoutCause = "max";
					killIndexTree(child.pid, platform, child, osPid);
				}, Math.max(0, indexMaxMs));
				(maxHandle as { unref?: () => void } | undefined)?.unref?.();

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
					killIndexTree(child.pid, platform, child, osPid);
				}
				await donePromise;
			};

			const result = await donePromise;
			return { kind: "started", root: rootReal, result };
		} finally {
			if (slot.runningIndexes.get(rootKey) === entry) {
				slot.runningIndexes.delete(rootKey);
			}
		}
	} catch (err) {
		safeLog(log, `[xiegent-task] csearch index unexpected error: ${errorMessage(err)}`);
		return { kind: "colab-offline", reason: errorMessage(err) };
	}
}

export async function shutdownCsearchInits(reason: string | undefined, _opts?: CsearchIndexOpts): Promise<void> {
	if (reason === "reload") return;
	const slot = getCsearchSlot();
	slot.stopped = true;
	const entries = [...slot.runningIndexes.values()];
	await Promise.allSettled(entries.map((entry) => entry.killForShutdown()));
}
