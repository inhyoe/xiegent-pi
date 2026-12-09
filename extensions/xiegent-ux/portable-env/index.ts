/**
 * portable-env startup wiring (docs/specs/2026-11-23-portable-env-design.md, R1-R4, R6, R7.6).
 *
 * One `session_start` handler runs, in the background and in this fixed order (R3):
 * 1. pull the private memory repo, 1b. apply the private overlay (R1 preflight first),
 * 2. align versions through `overlay/env-lock.json`, then resolve the tracked startup so
 * env-sync's drift check (step 3) can proceed, and 4. show the missing-login notice once.
 * The handler itself returns at once and never throws: pi awaits each session_start handler
 * in turn, so awaiting here would stall every other extension. After a memory commit the
 * store calls `getPortableEnvState().afterMemoryCommit`, which pushes in the background
 * (one running push plus at most one coalesced re-run). Silent when everything is in sync.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { checkRemote as checkRemoteReal } from "../../xiegent-memory/remote-guard.ts";
import { isSecretPath } from "../../xiegent-memory/secret-paths.ts";
import { memoryHome } from "../../xiegent-memory/store.ts";
import { pullAndMerge as pullAndMergeReal, pullMemory as pullMemoryReal, type PullMemoryOptions } from "../../xiegent-memory/sync-pull.ts";
import { createCommitOverlayPath as createCommitOverlayPathReal, pushMemory as pushMemoryReal } from "../../xiegent-memory/sync-push.ts";
import {
	type CommitOverlayPath,
	type PackageEntry,
	type PlatformContext,
	beginStartup,
	existingOverlayDir,
	getPortableEnvState,
	noteOnce,
	packageEntrySpec,
	packageId,
	platformContext,
	resolvePrivateDir,
} from "../../shared/portable-env.ts";
import { checkMcpEnvLiterals, checkSymlinkEscape, formatBlockReason, scanFile } from "../../shared/secret-scan.ts";
import { isChild } from "../../shared/task-env.ts";
import { applyEnvSync as applyEnvSyncReal, resolveEffectiveManifest, resolveEnvSyncOpts } from "../env-sync/sync.ts";
import { mergeLockThreeWay, runLockSync as runLockSyncReal } from "./lock.ts";
import { MISSING_LOGIN_FALLBACK_NOTICE, formatMissingLoginNotice, missingLogins, readTaskConfig, requiredProviders } from "./login-notice.ts";
import { applyOverlay as applyOverlayReal } from "./overlay.ts";
import { requestAutoReload } from "../auto-reload/index.ts";

const DEFAULT_REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RELOAD_NOTICE = "xiegent: private overlay applied — run /reload";
/** 자동 다시 로드에 연결됐을 때의 문구(첫 답이 끝나면 자동으로 다시 로드된다). */
const AUTO_RELOAD_NOTICE = "xiegent: 비공개 설정을 적용했습니다 — 첫 답이 끝나면 자동으로 다시 로드합니다";

/** Once per session after the lock step's package apply changed packages: new package code loads only on a full restart. */
export function packagesRestartNotice(count: number, runtime: "pi-bolt" | "pi"): string {
	return `xiegent: 패키지 ${count}개를 lock 버전으로 갱신했습니다 — ${runtime === "pi" ? "pi" : "pi-bolt"}를 다시 시작해야 적용됩니다`;
}

/** In-flight startup/push promises, kept for tests and /reload bookkeeping. */
export interface PortableEnvRuntimeState {
	pending?: Promise<void>;
	pushPending?: Promise<void>;
}

export interface PortableEnvExtensionOptions {
	env?: Record<string, string | undefined>;
	homedir?: string;
	/** Memory home (default: memoryHome() from the memory store). */
	home?: string;
	privateDir?: string;
	repoDir?: string;
	agentDir?: string;
	platform?: PlatformContext;
	now?: () => Date;
	piBoltTxtPaths?: readonly string[];
	state?: PortableEnvRuntimeState;
	pullMemory?: typeof pullMemoryReal;
	pullAndMerge?: typeof pullAndMergeReal;
	applyOverlay?: typeof applyOverlayReal;
	runLockSync?: typeof runLockSyncReal;
	pushMemory?: typeof pushMemoryReal;
	checkRemote?: PullMemoryOptions["checkRemote"];
	preflight?: (absPaths: string[]) => string[];
	loginNotice?: (args: { agentDir: string; env: Record<string, string | undefined>; sessionKey: string }) => string | undefined | Promise<string | undefined>;
	/** Returns how many packages it changed (void or 0: none, so no restart notice). */
	applyPackages?: (versions: Record<string, string>) => Promise<number | void>;
	applyEnvSync?: typeof applyEnvSyncReal;
	commitOverlayPath?: CommitOverlayPath;
}

function sessionIdOf(ctx: unknown): string | undefined {
	try {
		if (!ctx || typeof ctx !== "object") return undefined;
		const sm = (ctx as { sessionManager?: unknown }).sessionManager;
		if (!sm || typeof sm !== "object") return undefined;
		const fn = (sm as { getSessionId?: unknown }).getSessionId;
		if (typeof fn !== "function") return undefined;
		const val: unknown = (fn as () => unknown).call(sm);
		return typeof val === "string" && val.length > 0 ? val : undefined;
	} catch {
		return undefined;
	}
}

function safeNotify(ctx: unknown, text: string, level: "info" | "warning"): void {
	try {
		(ctx as { ui?: { notify?: (msg: string, lvl: string) => void } } | null)?.ui?.notify?.(text, level);
	} catch {
		/* notifications never break a session */
	}
}

function safeRealpath(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

function oneLine(s: string): string {
	return s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function readJson(file: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
	} catch {
		return undefined;
	}
}

export function portableEnvExtension(opts: PortableEnvExtensionOptions = {}) {
	return (pi: ExtensionAPI): void => {
		const env = opts.env ?? process.env;
		if (isChild(env)) return;

		const homedir = opts.homedir?.trim() || env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
		const home =
			opts.home ??
			(opts.env !== undefined || opts.homedir !== undefined
				? env.XIEGENT_MEMORY_HOME?.trim() || path.join(homedir, ".xiegent", "memory")
				: memoryHome());
		const privateDir = opts.privateDir ?? resolvePrivateDir(env, homedir);
		const agentDir = opts.agentDir ?? (env.PI_CODING_AGENT_DIR?.trim() || path.join(homedir, ".pi", "agent"));
		const repoDir = opts.repoDir ?? DEFAULT_REPO_DIR;
		const platform = opts.platform ?? platformContext({ homedir, env });
		const runtimeState: PortableEnvRuntimeState = opts.state ?? {};

		const pullStep = opts.pullMemory ?? pullMemoryReal;
		const pullAndMergeStep = opts.pullAndMerge ?? pullAndMergeReal;
		const overlayStep = opts.applyOverlay ?? applyOverlayReal;
		const lockStep = opts.runLockSync ?? runLockSyncReal;
		const pushStep = opts.pushMemory ?? pushMemoryReal;
		const checkRemoteFn: PullMemoryOptions["checkRemote"] =
			opts.checkRemote ??
			((h, op) =>
				fs.existsSync(path.join(h, ".git"))
					? checkRemoteReal(h, { agentDir, op })
					: Promise.resolve({ ok: false as const, localOnly: true as const, reason: "no memory repo" }));

		const pullOpts = (sessionKey: string): PullMemoryOptions => ({
			sessionKey,
			checkRemote: checkRemoteFn,
			mergeLock: mergeLockThreeWay,
			now: opts.now,
		});

		// R1/R8 preflight over the whole overlay file list before anything is written:
		// secret file names, a full-text secret scan, literal mcp env values and symlink escapes.
		// Reasons carry path and rule only, never file text.
		const preflightFn =
			opts.preflight ??
			((absPaths: string[]): string[] => {
				const privateReal = safeRealpath(privateDir);
				const rels = absPaths.map((abs) => path.relative(privateReal, safeRealpath(abs)).split(path.sep).join("/"));
				let escaping = new Set<string>();
				try {
					escaping = new Set(checkSymlinkEscape(privateDir, rels.filter((r) => !r.startsWith(".."))));
				} catch {
					escaping = new Set(rels);
				}
				const reasons: string[] = [];
				for (let i = 0; i < absPaths.length; i++) {
					const rel = rels[i];
					const abs = absPaths[i];
					if (rel === ".." || rel.startsWith("../") || escaping.has(rel)) {
						reasons.push(formatBlockReason(rel, "symlink-escape"));
						continue;
					}
					const pathRule = isSecretPath(rel);
					if (pathRule !== undefined) reasons.push(formatBlockReason(rel, pathRule));
					let isFile = false;
					try {
						isFile = fs.statSync(abs).isFile();
					} catch {
						isFile = false;
					}
					if (!isFile) continue;
					const scan = scanFile(abs);
					if (scan.found) reasons.push(formatBlockReason(rel, scan.rules[0] ?? "secret"));
					if (rel.toLowerCase() === "overlay/mcp.json") {
						try {
							if (!checkMcpEnvLiterals(fs.readFileSync(abs, "utf8")).ok) {
								reasons.push(formatBlockReason(rel, "mcp-env-literal"));
							}
						} catch {
							reasons.push(formatBlockReason(rel, "scan-error"));
						}
					}
				}
				return [...new Set(reasons)];
			});

		const applyPackagesFn =
			opts.applyPackages ??
			(async (versions: Record<string, string>): Promise<number> => {
				const base = resolveEffectiveManifest({
					publicManifestPath: path.join(repoDir, "config", "packages.json"),
					privateDir,
					platform,
				});
				// Only the versions runLockSync chose may be applied: `when`-skipped ids stay out
				// (R4.2), and packages omitted from `versions` (S4/S5 holds) keep their local pin
				// even though the layered manifest carries the remote lock pin for them.
				const skippedIds = new Set(base.skipped.map((s) => s.id));
				const baseById = new Map(base.packages.map((entry) => [packageId(packageEntrySpec(entry)), entry] as const));
				const packages: PackageEntry[] = [];
				for (const [id, version] of Object.entries(versions)) {
					if (skippedIds.has(id)) continue;
					const entry = baseById.get(id);
					const pinned = `${id}@${version}`;
					packages.push(entry !== undefined && typeof entry !== "string" ? { ...entry, source: pinned } : pinned);
				}
				if (packages.length === 0) return 0;
				const res = await (opts.applyEnvSync ?? applyEnvSyncReal)(
					resolveEnvSyncOpts({ agentDir, repoDir, env, manifestOverride: { ...base, packages } }),
				);
				if (res.level === "error") throw new Error(res.message);
				return typeof res.changed === "number" && Number.isFinite(res.changed) && res.changed > 0 ? res.changed : 0;
			});

		const commitOverlayPathFor = (sessionKey: string): CommitOverlayPath =>
			opts.commitOverlayPath ??
			createCommitOverlayPathReal({
				home: privateDir,
				agentDir,
				sessionKey,
				pullAndMerge: (h) => pullAndMergeStep(h, pullOpts(sessionKey)),
			});

		const loginStep =
			opts.loginNotice ??
			((): string | undefined => {
				const providers = requiredProviders(
					readJson(path.join(agentDir, "settings.json")),
					readTaskConfig(agentDir, path.join(repoDir, "config", "xiegent-task.json")),
				);
				if (providers.length === 0) return undefined;
				const res = missingLogins({ agentDir, env, providers });
				if ("unverifiable" in res) return MISSING_LOGIN_FALLBACK_NOTICE;
				if (res.missing.length === 0) return undefined;
				return formatMissingLoginNotice(res.missing) || undefined;
			});

		let lastCtx: unknown;
		let lastSessionKey: string | undefined;
		let untrackedSeq = 0;
		let pushRunning = false;
		let pushAgain = false;
		let queuedPushHome: string | undefined;

		const notifyOnceLine = (
			ctx: unknown,
			sessionKey: string,
			msg: string | undefined,
			level: "info" | "warning" = "warning",
			kind?: string,
		): void => {
			if (!msg) return;
			if (!noteOnce(sessionKey, kind ?? `notify:${msg}`)) return;
			safeNotify(ctx, msg, level);
		};

		const schedulePush = (pushHome: string): void => {
			try {
				if (pushRunning) {
					pushAgain = true;
					queuedPushHome = pushHome;
					return;
				}
				pushRunning = true;
				const run = (async (): Promise<void> => {
					try {
						let currentHome = pushHome;
						for (;;) {
							pushAgain = false;
							queuedPushHome = undefined;
							const sessionKey = lastSessionKey ?? "portable-env";
							try {
								const res = await pushStep(currentHome, {
									agentDir,
									sessionKey,
									pullAndMerge: (h) => pullAndMergeStep(h, pullOpts(sessionKey)),
								});
								if (res?.notice && lastCtx !== undefined) notifyOnceLine(lastCtx, sessionKey, res.notice);
							} catch {
								/* a failed push keeps the local commits; the next commit retries */
							}
							if (!pushAgain) break;
							currentHome = queuedPushHome ?? currentHome;
						}
					} finally {
						pushRunning = false;
					}
				})();
				runtimeState.pushPending = run;
				Object.assign(getPortableEnvState(), { pushPending: run });
				void run.catch(() => {});
			} catch {
				pushRunning = false;
			}
		};
		getPortableEnvState().afterMemoryCommit = schedulePush;

		pi.on("session_start", (_event: any, ctx: any) => {
			try {
				const sid = sessionIdOf(ctx);
				const run = (async (): Promise<void> => {
					const sessionKey = sid ?? `portable-env-untracked-${++untrackedSeq}`;
					lastCtx = ctx;
					if (sid !== undefined) lastSessionKey = sid;
					let finishStartup: (() => void) | undefined;
					let pullFailed = false;
					let pullStatus: string | undefined;
					let packagesChanged = 0;
					try {
						if (sid !== undefined) finishStartup = beginStartup(sid);

						try {
							const res = await pullStep(home, pullOpts(sessionKey));
							if (res) {
								pullStatus = res.status;
								if (res.status === "blocked" || res.status === "offline") pullFailed = true;
								notifyOnceLine(ctx, sessionKey, res.notice);
							}
						} catch {
							pullFailed = true;
						}

						try {
							const res = await overlayStep({ repoDir, privateDir, agentDir, homedir, ctx: platform, sessionKey, preflight: preflightFn });
							if (res) {
								notifyOnceLine(ctx, sessionKey, res.notice, "warning", "notify:overlay-skipped");
								const changed = res.changed === true || res.linked.length > 0 || res.written.length > 0;
								if (changed) {
									// 자동 다시 로드 핸들러가 이 프로세스에 있으면 요청만 남기고, 첫 답이 끝난 settle에 다시 로드된다.
									const notice = requestAutoReload() ? AUTO_RELOAD_NOTICE : RELOAD_NOTICE;
									notifyOnceLine(ctx, sessionKey, notice, "info", "notify:overlay-reload");
								}
							}
						} catch (err) {
							const msg = err instanceof Error ? err.message : "";
							if (msg.startsWith("overlay preflight blocked:")) {
								notifyOnceLine(ctx, sessionKey, `xiegent: ${oneLine(msg)}`, "warning", "notify:overlay-preflight");
							} else if (msg.startsWith("Refusing symlink escaping private directory")) {
								notifyOnceLine(ctx, sessionKey, "xiegent: overlay blocked (symlink-escape)", "warning", "notify:overlay-preflight");
							}
						}

						// Public-only / local-only (R1, Scenario 2-6): no remote and no overlay/ means
						// there is no lock to align - bootstrapping one would write into the local repo.
						const skipLock = pullStatus === "local-only" && existingOverlayDir(privateDir) === undefined;
						try {
							const res = skipLock
								? undefined
								: await lockStep({
								agentDir,
								privateDir,
								runtime: platform.runtime,
								sessionKey,
								pullFailed,
								piBoltTxtPaths: opts.piBoltTxtPaths,
								now: opts.now ? () => opts.now!().toISOString() : undefined,
								commitOverlayPath: commitOverlayPathFor(sessionKey),
								applyPackages: async (versions: Record<string, string>): Promise<void> => {
									const changed = await applyPackagesFn(versions);
									if (typeof changed === "number" && changed > 0) packagesChanged += changed;
								},
								});
							for (const notice of res?.notices ?? []) notifyOnceLine(ctx, sessionKey, notice);
						} catch {
							/* lock trouble never breaks the session */
						}
						// Packages the lock step changed load only after a full restart (/reload keeps the old modules).
						if (packagesChanged > 0) {
							notifyOnceLine(ctx, sessionKey, packagesRestartNotice(packagesChanged, platform.runtime), "warning", "notify:packages-restart");
						}
					} catch {
						/* startup steps never break the session */
					} finally {
						try {
							finishStartup?.();
						} catch {
							/* already resolved */
						}
					}

					// Let startup-ready observers (env-sync, step 3) run before the login notice (step 4).
					await Promise.resolve();
					try {
						notifyOnceLine(ctx, sessionKey, await loginStep({ agentDir, env, sessionKey }), "warning", "notify:missing-login");
					} catch {
						/* login notice never breaks the session */
					}
				})();
				runtimeState.pending = run;
				Object.assign(getPortableEnvState(), { pending: run });
				void run.catch(() => {});
			} catch {
				/* the handler never throws */
			}
			return undefined;
		});
	};
}

export default portableEnvExtension();
