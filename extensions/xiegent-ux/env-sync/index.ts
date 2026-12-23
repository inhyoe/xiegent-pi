/**
 * xiegent-env-sync: multi-PC standard package and minimum pi version sync (lead-only).
 *
 * - `session_start`: checks `config/packages.json` vs `settings.json` and `pi --version` in the
 *   background (`pi --version` runs once per process) and shows a single-line localized notification
 *   when drifted, once per session (none again across `/reload`). Silent when in sync; errors never
 *   break a turn.
 * - `/xiegent-sync [--check | --export]`: diagnoses drift (`--check`), installs missing/pin-mismatched
 *   packages via `execFile(..., { shell: false })` and atomically aligns option entries like
 *   `context-mode` after backing up `settings.json` (preserving user/local packages), or exports
 *   candidate `npm:`/`git:` packages missing from `config/packages.json` (`--export`).
 */
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	awaitStartupReady,
	existingOverlayDir,
	getPortableEnvState,
	platformContext,
	resolvePrivateDir,
} from "../../shared/portable-env.ts";
import { isChild } from "../../shared/task-env.ts";
import { getUiLanguage } from "../../shared/ui-language.ts";
import { syncText } from "./messages.ts";
import {
	type DriftReport,
	type EnvSyncOptions,
	type EnvSyncState,
	applyEnvSync,
	buildExportCandidates,
	checkEnvDrift,
	formatCheckSummary,
	formatSessionStartNotice,
	readPiVersion,
	resolveEffectiveManifest,
	resolveEnvSyncOpts,
} from "./sync.ts";

export type { EnvSyncOptions, EnvSyncState };

const ENV_SYNC_STATE_SYMBOL = Symbol.for("xiegent.env-sync.v1");
const MAX_TRACKED_SESSIONS = 64;

function getGlobalState(): EnvSyncState {
	const g = globalThis as Record<symbol, unknown>;
	const existing = g[ENV_SYNC_STATE_SYMBOL];
	if (existing && typeof existing === "object" && "notifiedKeys" in existing && existing.notifiedKeys instanceof Set) {
		return existing as EnvSyncState;
	}
	const created: EnvSyncState = { notifiedKeys: new Set<string>() };
	g[ENV_SYNC_STATE_SYMBOL] = created;
	return created;
}

function rememberNotified(set: Set<string>, key: string): void {
	if (set.size >= MAX_TRACKED_SESSIONS) {
		const oldest = set.values().next().value;
		if (oldest !== undefined) set.delete(oldest);
	}
	set.add(key);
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

function safeNotify(ctx: unknown, text: string, level: "info" | "warning" | "error"): void {
	try {
		(ctx as { ui?: { notify?: (msg: string, lvl: string) => void } } | null)?.ui?.notify?.(text, level);
	} catch {
		/* notifications never break a session */
	}
}

function isPromiseLike<T>(v: unknown): v is PromiseLike<T> {
	return (typeof v === "object" || typeof v === "function") && v !== null && "then" in v && typeof (v as { then?: unknown }).then === "function";
}

export function envSyncExtension(opts: EnvSyncOptions = {}) {
	return (pi: ExtensionAPI): void => {
		const resolved = resolveEnvSyncOpts(opts);
		if (isChild(resolved.env)) return;

		const sharedState = opts.state ?? getGlobalState();
		let factoryNotified = false;

		// R7: with a private overlay connected, drift/sync run against the layered manifest
		// (public + overlay + lock); without one the resolved opts are used exactly as before.
		const layeredOpts = (): typeof resolved => {
			if (resolved.manifestOverride !== undefined) return resolved;
			try {
				const privateDir = resolvePrivateDir(resolved.env);
				if (existingOverlayDir(privateDir) === undefined) return resolved;
				const manifestOverride = resolveEffectiveManifest({
					publicManifestPath: path.join(resolved.repoDir, "config", "packages.json"),
					privateDir,
					lockPath: path.join(privateDir, "overlay", "env-lock.json"),
					platform: platformContext({ env: resolved.env }),
				});
				return { ...resolved, manifestOverride };
			} catch {
				return resolved;
			}
		};

		pi.on("session_start", (event: any, ctx: any) => {
			try {
				const reason = event && typeof event === "object" ? (event as { reason?: unknown }).reason : undefined;
				const sid = sessionIdOf(ctx);
				if (!sid && reason === "new" && !opts.state) {
					factoryNotified = false;
				}
				const sessionKey = sid ? `${sid}\0${resolved.agentDir}\0${resolved.repoDir}` : opts.state ? `default\0${resolved.agentDir}\0${resolved.repoDir}` : undefined;

				const alreadyNotified = (): boolean => {
					if (sessionKey) return sharedState.notifiedKeys.has(sessionKey);
					return factoryNotified;
				};
				if (alreadyNotified()) return;

				const language = getUiLanguage(resolved.agentDir);
				const finish = (report: DriftReport): void => {
					if (alreadyNotified()) return;
					const notice = formatSessionStartNotice(report, language);
					if (!notice) return;
					factoryNotified = true;
					if (sessionKey) rememberNotified(sharedState.notifiedKeys, sessionKey);
					safeNotify(ctx, notice, "warning");
				};
				// The installed pi is asked once per process; later session starts reuse the answer. A version or runner
				// given in the options belongs to that factory, so only the real `pi --version` is kept.
				const piVersion = (): ReturnType<typeof readPiVersion> | undefined =>
					resolved.piVersion !== undefined || resolved.execFile !== undefined
						? undefined
						: (sharedState.piVersion ??= readPiVersion(resolved, language));

				// pi awaits each session_start handler in turn, so the check runs in the background and this handler
				// returns at once: no session start (/new, /resume, fork included) waits for `pi --version`.
				// R7.4: step 3 of the session_start order runs after the portable-env startup steps 1-2, so
				// auto-aligned or OS-skipped packages are not reported, and other extensions' session_start is
				// never held for up to startupTimeoutMs.
				const portable = getPortableEnvState();
				if (sid && portable.startupSessionKey === sid && portable.startupReadyPromise !== undefined) {
					const run = async (): Promise<void> => {
						try {
							await awaitStartupReady(sid, resolved.startupTimeoutMs);
							finish(await checkEnvDrift(layeredOpts(), language, piVersion()));
						} catch {
							/* drift notice never breaks a turn */
						}
					};
					sharedState.pending = run();
					return undefined;
				}

				const result = checkEnvDrift(layeredOpts(), language, piVersion());
				if (isPromiseLike<DriftReport>(result)) {
					// Nobody awaits this promise, so a throw in finish must not escape as an unhandled rejection.
					sharedState.pending = Promise.resolve(result).then(finish).catch(() => {
						/* never break a turn */
					});
					return undefined;
				}
				finish(result);
			} catch {
				/* drift notice never breaks a turn */
			}
			return undefined;
		});

		pi.registerCommand("xiegent-sync", {
			get description() {
				return syncText(getUiLanguage(resolved.agentDir))("description");
			},
			handler: async (args: string, ctx: any) => {
				const language = getUiLanguage(resolved.agentDir);
				const t = syncText(language);
				try {
					const trimmed = (args ?? "").trim();
					if (trimmed === "--check") {
						const report = await checkEnvDrift(layeredOpts(), language);
						safeNotify(ctx, formatCheckSummary(report, language), report.hasDrift ? "warning" : "info");
						return;
					}
					if (trimmed === "--export") {
						const layered = layeredOpts();
						const res =
							layered === resolved || layered.manifestOverride === undefined
								? buildExportCandidates(resolved.agentDir, resolved.repoDir)
								: buildExportCandidates(resolved.agentDir, resolved.repoDir, {
										privateOverlay: { packages: layered.manifestOverride.packages },
									});
						if (!res.ok) {
							safeNotify(ctx, `[xiegent-sync] ${t("exportFailed", { reason: res.error })}`, "error");
							return;
						}
						if (res.candidates.length === 0) {
							safeNotify(ctx, `[xiegent-sync] ${t("exportEmpty")}`, "info");
							return;
						}
						safeNotify(
							ctx,
							`[xiegent-sync] ${t("exportList", { count: res.candidates.length })}\n${JSON.stringify(res.candidates, null, 2)}`,
							"info",
						);
						return;
					}
					if (trimmed === "") {
						const outcome = await applyEnvSync(layeredOpts());
						safeNotify(ctx, outcome.message, outcome.level);
						return;
					}
					safeNotify(ctx, `[xiegent-sync] ${t("usage")}`, "warning");
				} catch (err) {
					safeNotify(ctx, `[xiegent-sync] ${t("error")}: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
			},
		});
	};
}

export default envSyncExtension();
