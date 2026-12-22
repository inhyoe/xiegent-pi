/**
 * GPU 상태 줄 (design §4.2, Requirement 2): when a csearch-managed `colab_session.json` exists,
 * poll `GET /health` once at `session_start` and every 30s (1500ms timeout, one request in
 * flight, never blocking a turn) and show `GPU: A100 켜짐 · 유휴 반납까지 N분` (the kind is the session file's `gpu`,
 * `GPU 켜짐` without it; other live sessions in `sessions/` are appended after `켜짐`, e.g. ` + A100(evalgpu)`) or
 * `GPU 연결 안 됨 · 판정 Jev, 검색 로컬` (or `GPU 연결 막힘 · colab down 후 up 필요` when csearch
 * recorded Colab's stale-ssh 429 as `tunnel_error`). No session file and no csearch install, no badge and
 * no request. `csearch down` deletes the session file, so an installed csearch (`install.json` in the csearch
 * home) without one is an off GPU: the off line and the button show, and the poll sends no request (the
 * health check ends at the missing file), so the GPU can be turned on again from here.
 *
 * Turning Colab on stays manual (the user's decision): `csearch up` runs only from a mouse click
 * on the below-editor button, or from the `/colab-gpu` command, followed by a confirm dialog;
 * there is no auto-retry or auto-start.
 *
 * `/colab-gpu` (lead only; the same name as Xiegent-Agy's skill, spec 2.6 / U5) checks health once
 * at the user's request, updates the badge with the result and reports it: no session file, `up`
 * already running (pid and log), on (remaining minutes), blocked (the 429 fix), or off. Off asks the
 * same confirm dialog as the button; `/colab-gpu status` only reports. The command's check is its
 * own request, outside the poll's in-flight guard: it is one request per user command.
 *
 * Every GPU line (the status badge and the command's reports) comes from the shared
 * `colabStatusLine(status, { platform: "pi" })` in colab-client.ts (spec U1, D19), the function Xiegent-Agy's
 * status line calls with `platform: "agy"`. While `csearch up` runs the badge shows its `starting` line
 * (with the pid). `stopping` stays unused until pi gets a down command (P24). Kept pi-only on purpose:
 * no "Colab " prefix or icon on the badge (pi's line has read "GPU ..." since the design §4.2, and the
 * footer shows it beside the other statuses), and the below-editor button's own texts ("▶ GPU 켜기 (클릭)",
 * the running log path, "다시 클릭"), since agy has no clickable button.
 * `lastOk` and the running-`up` marker live in the `xiegent.colab-status.v1` globalThis store so
 * they survive `/reload` (each load is a fresh jiti module copy). Each status change is published on the shared `onColabOnline` bus so the
 * session index and the daily batch can run on the `off -> on` transition only.
 *
 * All seams are factory options (fetch/csearchHome/now/bus/interval/store/spawn/logPath/
 * csearchScript/upTimeoutMs), never environment variables.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import {
	COLAB_HEALTH_TIMEOUT_MS,
	COLAB_STATUS_KEY,
	type ColabHealthResult,
	type ColabLineStatus,
	type ColabOnlineBus,
	type ColabOnlineEvent,
	type ColabOtherSession,
	type ColabStatusStore,
	checkHealth,
	checkOtherColabSessions,
	colabFailureStatus,
	colabSessionFileExists,
	colabSessionPath,
	getColabOnlineBus,
	colabStatusLine,
	getColabStatusStore,
	loadColabSession,
	normalizeColabStatusStore,
	publishColabStatus,
	resolveCsearchHome,
} from "../../shared/colab-client.ts";
import { CSEARCH_INSTALL_FILE, resolveCsearchScriptPath } from "../../shared/csearch-script.ts";
import { isChild } from "../../shared/task-env.ts";
import { getUiLanguage, type UiLanguage } from "../../shared/ui-language.ts";

export const COLAB_STATUS_INTERVAL_MS = 30_000;
export const COLAB_UP_WIDGET_KEY = "colab-gpu-up";
// Longer than every step limit of `csearch up --web-fallback` added up (about 75 min: one CLI try, the web step, three
// more CLI tries, the server start). Killing uv at the limit leaves the real `up` running, so it must have ended by then.
export const COLAB_UP_TIMEOUT_MS = 4_800_000;
/** A start from this UI asks for L4 first (the user's decision, 2026-12-22), with browser fallback before the other CLI GPU types. */
const COLAB_UP_FIRST_GPU = "L4";
const COLAB_UI = {
	ko: {
		start: "▶ GPU 켜기 (클릭)", log: "로그",
		failed: "GPU 켜기 실패", retry: "다시 클릭", canceled: "GPU를 켜지 않았습니다",
		confirmTitle: "GPU 켜기", confirmBody: "Colab GPU를 켤까요? 거절되면 브라우저에서 이어서 켭니다. (Colab CU 사용)",
		usage: "사용법: /colab-gpu (상태 확인, 꺼져 있으면 켤지 물음) · /colab-gpu status (상태만)",
		description: "Colab GPU 상태 확인, 꺼져 있으면 확인 뒤 켜기 (status: 상태만)",
		unconfigured: (file: string) => `Colab 미설정 (${file} 없음) · Colab GPU를 쓸 수 없습니다`,
		error: "GPU 상태 확인 중 오류가 났습니다. 다시 시도하세요.",
	},
	en: {
		start: "▶ Start GPU (click)", log: "Log",
		failed: "GPU start failed", retry: "click to retry", canceled: "GPU was not started",
		confirmTitle: "Start GPU", confirmBody: "Start the Colab GPU? If Colab refuses, it continues in your browser. This uses Colab compute units (CU).",
		usage: "Usage: /colab-gpu (check and ask before starting) · /colab-gpu status (check only)",
		description: "Check the Colab GPU and ask before starting it (status: check only)",
		unconfigured: (file: string) => `Colab is not configured (missing ${file}) · Colab GPU unavailable`,
		error: "Could not check the GPU status. Try again.",
	},
} satisfies Record<UiLanguage, Record<string, string | ((file: string) => string)>>;
export const COLAB_UP_TEXT = COLAB_UI.ko.start;
export const COLAB_GPU_COMMAND = "colab-gpu";

/**
 * The session file path the unconfigured notice names: the very path `colabSessionFileExists` checked
 * (csearchHome option, then CSEARCH_HOME, then ~/.csearch), shortened to `~/...` with forward slashes
 * when it lies under the home folder (as xiegent-guard reads' displayPath does), absolute otherwise (#92).
 */
export function colabSessionDisplayPath(csearchHome?: string, home: string = os.homedir()): string {
	const abs = colabSessionPath(csearchHome);
	const rel = path.relative(home, abs);
	if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) return `~/${rel.split(path.sep).join("/")}`;
	return abs;
}

/** The warning `/colab-gpu` shows when the session file is missing (#92: where it was looked for, and what that means). */
export function colabUnconfiguredNotice(csearchHome?: string, home?: string, language: UiLanguage = "ko"): string {
	return COLAB_UI[language].unconfigured(colabSessionDisplayPath(csearchHome, home));
}
export const COLAB_GPU_USAGE = COLAB_UI.ko.usage;
export type ColabUpSpawn = (cmd: string, args: string[], opts: Record<string, unknown>) => ChildProcess;

export interface ColabStatusOptions {
	csearchHome?: string;
	fetch?: typeof fetch;
	now?: () => number;
	bus?: ColabOnlineBus;
	intervalMs?: number;
	timeoutMs?: number;
	env?: Record<string, string | undefined>;
	/** Shared lastOk/up store (default: the globalThis slot); a plain object is normalized in place. */
	store?: ColabStatusStore;
	spawn?: ColabUpSpawn;
	logPath?: string;
	csearchScript?: string;
	upTimeoutMs?: number;
}

/** Factory maker (the git-lifecycle pattern): tests wire this directly with a fake pi/ctx. */
export function colabStatusExtension(opts: ColabStatusOptions = {}) {
	return (pi: ExtensionAPI): void => {
		const env = opts.env ?? process.env;
		const language = () => getUiLanguage(env.PI_CODING_AGENT_DIR?.trim() || undefined);
		const labels = () => COLAB_UI[language()];
		const intervalMs = opts.intervalMs ?? COLAB_STATUS_INTERVAL_MS;
		const timeoutMs = opts.timeoutMs ?? COLAB_HEALTH_TIMEOUT_MS;
		const bus = opts.bus ?? getColabOnlineBus();
		const store: ColabStatusStore = opts.store ? normalizeColabStatusStore(opts.store) : getColabStatusStore();
		const spawnUp: ColabUpSpawn = opts.spawn ?? ((cmd, args, o) => nodeSpawn(cmd, args, o));
		const upTimeoutMs = opts.upTimeoutMs ?? COLAB_UP_TIMEOUT_MS;
		let timer: ReturnType<typeof setInterval> | undefined;
		let inFlight = false;
		let generation = 0;
		let lastCtx: any;
		let tuiRef: { requestRender?: () => void } | undefined;
		let widgetShown = false;
		/** Every GPU line comes from the shared function, always with a plain status object (U1). */
		const lineOf = (status: ColabLineStatus): string => colabStatusLine(status, { platform: "pi", language: language() });
		const upPid = (): number | undefined => {
			const pid = (store.upChild as { pid?: unknown } | undefined)?.pid;
			return typeof pid === "number" ? pid : undefined;
		};
		const startingStatus = (): ColabLineStatus => {
			const pid = upPid();
			return pid === undefined ? { state: "starting" } : { state: "starting", pid };
		};
		// While `up` runs, a failed check is the start in progress, not an off GPU. Otherwise the session
		// file and the last successful health (shared store) decide off, blocked or released (R8).
		const failureStatus = (): ColabLineStatus =>
			store.upState === "running" ? startingStatus() : colabFailureStatus(opts.csearchHome, store.lastOk, (opts.now ?? Date.now)());
		const upLogPath = (): string => opts.logPath ?? path.join(os.tmpdir(), "xiegent-csearch-up.log");
		/**
		 * Colab is set up when the session file exists, or when csearch is installed (its `install.json`): `csearch down`
		 * deletes the session file, and the button must stay to turn the GPU on again (it hid for good before).
		 */
		const colabConfigured = (): boolean => {
			if (colabSessionFileExists(opts.csearchHome)) return true;
			try {
				return fs.statSync(path.join(resolveCsearchHome(opts.csearchHome), CSEARCH_INSTALL_FILE), { throwIfNoEntry: false })?.isFile() === true;
			} catch {
				return false;
			}
		};
		const widgetText = (): string => {
			const text = labels();
			return store.upState === "running"
				? `${lineOf({ state: "starting" })} (${text.log}: ${store.upLogPath ?? upLogPath()})`
				: store.upState === "failed"
					? `${text.failed} · ${text.retry} (${text.log}: ${store.upLogPath ?? upLogPath()})`
					: text.start;
		};

		let badgeVersion = 0;
		const setStatus = (ctx: unknown, text: string | undefined): void => {
			badgeVersion += 1;
			try {
				(ctx as { ui?: { setStatus?: (k: string, v: string | undefined) => void } } | null)?.ui?.setStatus?.(COLAB_STATUS_KEY, text);
			} catch {
				/* the badge never breaks a turn */
			}
		};

		// After /reload pi invalidates the old runner and its ctx getters throw, so every ctx/ui
		// read here stays inside a try: a stale ctx must never escape a child-process listener.
		const uiEligible = (ctx: any): boolean => {
			try {
				return ctx?.hasUI === true && typeof ctx?.ui?.setWidget === "function";
			} catch {
				return false;
			}
		};

		const hideWidget = (ctx: any): void => {
			try {
				ctx?.ui?.setWidget?.(COLAB_UP_WIDGET_KEY, undefined);
			} catch {}
			widgetShown = false;
		};

		const showWidget = (ctx: any): void => {
			try {
				if (!uiEligible(ctx)) return;
				if (widgetShown) {
					try {
						tuiRef?.requestRender?.();
					} catch {}
					return;
				}
				ctx.ui.setWidget(
					COLAB_UP_WIDGET_KEY,
					(tui: { requestRender?: () => void }) => {
						tuiRef = tui;
						return {
							render: (width: number) => [truncateToWidth(widgetText(), Math.max(0, width || 0))],
							handleInput: () => {},
							handleMouse: (event: { type?: string; button?: string }) => {
								if (event?.button === "left" && event?.type === "click") {
									void onUpClick();
									return { handled: true, render: true };
								}
								return undefined;
							},
							invalidate: () => {},
							dispose: () => {},
						};
					},
					{ placement: "belowEditor" },
				);
				widgetShown = true;
			} catch {}
		};

		const settleUp = (ok: boolean): void => {
			const t = store.upTimer as ReturnType<typeof setTimeout> | undefined;
			if (t) clearTimeout(t);
			store.upTimer = undefined;
			store.upChild = undefined;
			store.upState = ok ? "idle" : "failed";
			if (lastCtx) showWidget(lastCtx);
			// A failed start puts the badge back on the failure line now, not at the next poll.
			if (!ok && lastCtx) setStatus(lastCtx, lineOf(failureStatus()));
			try {
				tuiRef?.requestRender?.();
			} catch {}
			if (ok && lastCtx) void refresh(lastCtx, generation);
		};

		const startUp = (): void => {
			const logPath = upLogPath();
			store.upState = "running";
			store.upLogPath = logPath;
			if (lastCtx) showWidget(lastCtx);
			try {
				tuiRef?.requestRender?.();
			} catch {}
			let child: ChildProcess;
			try {
				fs.mkdirSync(path.dirname(logPath), { recursive: true });
				const fd = fs.openSync(logPath, "a");
				const script = resolveCsearchScriptPath({ csearchScript: opts.csearchScript, csearchHome: opts.csearchHome, env });
				child = spawnUp("uv", ["run", "--script", script, "up", "--gpu-first", COLAB_UP_FIRST_GPU, "--web-fallback"], { shell: false, windowsHide: true, stdio: ["ignore", fd, fd] });
				try {
					fs.closeSync(fd);
				} catch {}
			} catch {
				settleUp(false);
				return;
			}
			store.upChild = child;
			if (lastCtx) setStatus(lastCtx, lineOf(startingStatus()));
			let settled = false;
			const done = (ok: boolean): void => {
				if (settled) return;
				settled = true;
				settleUp(ok);
			};
			const timeout = setTimeout(() => {
				try {
					child.kill();
				} catch {}
				done(false);
			}, upTimeoutMs);
			timeout.unref?.();
			store.upTimer = timeout;
			child.on("error", () => done(false));
			child.on("close", (code: number | null) => done(code === 0));
		};

		const upRunning = (): boolean => store.upState === "running";

		/** The one confirm-then-spawn path, shared by the button click and `/colab-gpu`. True when `up` started. */
		const confirmAndStart = async (ctx: any): Promise<boolean> => {
			if (upRunning() || store.confirming) return false;
			const gen = generation;
			try {
				if (!ctx || typeof ctx.ui?.confirm !== "function") return false;
			} catch {
				return false;
			}
			store.confirming = true;
			let ok = false;
			try {
				const { confirmTitle, confirmBody } = labels();
				ok = (await ctx.ui.confirm(confirmTitle, confirmBody)) === true;
			} catch {
				ok = false;
			} finally {
				store.confirming = false;
			}
			// A shutdown/reload during the confirm dialog must not spawn from the stale copy.
			if (!ok || upRunning() || gen !== generation) return false;
			startUp();
			return true;
		};

		const onUpClick = async (): Promise<void> => {
			await confirmAndStart(lastCtx);
		};

		const stop = (): void => {
			generation += 1;
			badgeVersion += 1;
			if (timer) clearInterval(timer);
			timer = undefined;
			inFlight = false;
			// Drop the ctx/tui refs: after shutdown pi invalidates them and their getters throw,
			// while a running `csearch up` child may still settle into this copy's listeners.
			lastCtx = undefined;
			tuiRef = undefined;
			widgetShown = false;
			store.confirming = false;
		};

		/**
		 * Shows the failure (or starting) line and the turn-on button, for blocked too: `csearch up` retries a tunnel that hit
		 * Colab's stale-ssh 429 once with `colab ssh --force`, and a runtime that is gone is simply started again, so the
		 * button is a way out of every failure state (2026-12-08: a 36-hour-old 429 kept the button hidden). Returns the status shown.
		 */
		const showFailure = (ctx: unknown, forced?: ColabLineStatus): ColabLineStatus => {
			const status = forced ?? failureStatus();
			setStatus(ctx, lineOf(status));
			showWidget(ctx);
			publishColabStatus(false, undefined, bus);
			return status;
		};

		type BadgeHealth = ColabHealthResult & { pendingOthers?: Promise<ColabOtherSession[]> };
		const checkNow = async (): Promise<BadgeHealth> => {
			const clientOpts = { csearchHome: opts.csearchHome, fetch: opts.fetch, now: opts.now, timeoutMs };
			// A stale CLI event must not be replayable while a browser check is in flight.
			// Reuse a validated loopback snapshot so the session cannot change between this guard and dispatch.
			const prior = bus.isOnline ? loadColabSession({ csearchHome: opts.csearchHome }) : undefined;
			if (prior && (!prior.ok || prior.session.browser)) publishColabStatus(false, undefined, bus);
			const main = checkHealth({ ...clientOpts, allowBrowserTunnel: true, session: prior?.ok ? prior.session : undefined });
			const pendingOthers = checkOtherColabSessions(clientOpts);
			const health = await main;
			if (!health.ok || "browser" in health) return health;
			// Coalesce immediate answers, but never hold the main badge or command for a slow tunnel.
			const others = await Promise.race([pendingOthers, new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined)))]);
			return others ? { ...health, others } : { ...health, pendingOthers };
		};

		/** Shows one health result on the badge and the bus; returns the status it showed. */
		const applyHealth = (ctx: unknown, health: BadgeHealth): ColabLineStatus => {
			// Browser runtimes never turn the bus on, and only their own watchdog health can imply release.
			if (!health.ok && health.browser) {
				const lastOk = store.lastOk;
				if (lastOk?.browser && lastOk.idleStopMin === health.idleStopMin) {
					return showFailure(ctx, colabFailureStatus(opts.csearchHome, lastOk, (opts.now ?? Date.now)()));
				}
				if (lastOk?.browser) store.lastOk = undefined;
				return showFailure(ctx, { state: "off" });
			}
			if (!health.ok) return showFailure(ctx);
			if ("browser" in health) {
				if (health.idle) {
					const { idleSeconds, idleStopMin } = health.idle;
					store.lastOk = { atMs: health.atMs, idleSeconds, idleStopMin, browser: true };
				} else if (store.lastOk?.browser) {
					store.lastOk = undefined;
				}
				hideWidget(ctx);
				const status: ColabLineStatus = { ...health, state: "on-browser", nowMs: health.atMs, remainingMin: health.idle?.remainingMin };
				setStatus(ctx, lineOf(status));
				publishColabStatus(false, undefined, bus);
				return status;
			}
			// A late loopback answer cannot establish the status of a replacement browser or remote session.
			const current = loadColabSession({ csearchHome: opts.csearchHome });
			if (current.ok ? current.session.browser : current.reason === "non-loopback-host") return showFailure(ctx, { state: "off" });
			const event: ColabOnlineEvent = {
				atMs: health.atMs,
				idleSeconds: health.idleSeconds,
				idleStopMin: health.idleStopMin,
				remainingMin: health.remainingMin,
			};
			store.lastOk = { atMs: health.atMs, idleSeconds: health.idleSeconds, idleStopMin: health.idleStopMin };
			if (store.upState === "failed") store.upState = "idle";
			hideWidget(ctx);
			const status: ColabLineStatus = {
				state: "on",
				remainingMin: health.remainingMin,
				nowMs: health.atMs,
				...(typeof health.gpu === "string" ? { gpu: health.gpu } : {}),
				...(health.others ? { others: health.others } : {}),
				...(typeof health.cuBalance === "number" ? { cuBalance: health.cuBalance } : {}),
				...(typeof health.cuRatePerHour === "number" ? { cuRatePerHour: health.cuRatePerHour } : {}),
				...(typeof health.cuCheckedAt === "string" ? { cuCheckedAt: health.cuCheckedAt } : {}),
			};
			setStatus(ctx, lineOf(status));
			if (health.pendingOthers) {
				// A late response may enrich only this exact badge, never a later poll or a replaced session.
				const version = badgeVersion;
				void health.pendingOthers.then((others) => {
					if (others.length && badgeVersion === version) setStatus(ctx, lineOf({ ...status, others }));
				});
			}
			publishColabStatus(true, event, bus);
			return status;
		};

		const refresh = async (ctx: unknown, gen: number): Promise<void> => {
			if (inFlight) return;
			inFlight = true;
			lastCtx = ctx;
			try {
				const health = await checkNow();
				if (gen !== generation) return;
				applyHealth(ctx, health);
			} catch {
				if (gen === generation) showFailure(ctx);
			} finally {
				// Only the current generation may release the guard: a stale check finishing after a
				// `session_start` restart must not unlock the new generation's request.
				if (gen === generation) inFlight = false;
			}
		};

		pi.on("session_start", (_event: any, ctx: any) => {
			try {
				stop();
				// Child sessions run no timers, no badge and no listeners at all.
				if (isChild(env)) return;
				// No session file and no csearch install: nothing to show and no request (R2.1).
				if (!colabConfigured()) {
					setStatus(ctx, undefined);
					hideWidget(ctx);
					return;
				}
				lastCtx = ctx;
				if (store.upState === "running") showWidget(ctx);
				const myGen = generation;
				void refresh(ctx, myGen);
				timer = setInterval(() => void refresh(ctx, myGen), intervalMs);
				timer.unref?.();
			} catch {
				/* status wiring never breaks a session */
			}
		});

		pi.on("session_shutdown", () => {
			try {
				stop();
			} catch {
				/* shutdown never throws */
			}
		});

		const notify = (ctx: any, text: string, type: "info" | "warning" | "error" = "info"): void => {
			try {
				ctx?.ui?.notify?.(text, type);
			} catch {
				/* a stale ctx never breaks the command */
			}
		};
		const runningText = (): string => `${lineOf(startingStatus())} · ${labels().log}: ${store.upLogPath ?? upLogPath()}`;

		/** `/colab-gpu [status]`: one health check now, the badge updated, the result reported. */
		const colabGpuCommand = async (args: unknown, ctx: any): Promise<void> => {
			const mode = typeof args === "string" ? args.trim().toLowerCase() : "";
			if (mode !== "" && mode !== "status") {
				notify(ctx, labels().usage, "warning");
				return;
			}
			if (!colabConfigured()) {
				notify(ctx, colabUnconfiguredNotice(opts.csearchHome, undefined, language()), "warning");
				return;
			}
			lastCtx = ctx;
			if (upRunning()) {
				showWidget(ctx);
				notify(ctx, runningText());
				return;
			}
			const gen = generation;
			let health: BadgeHealth;
			try {
				health = await checkNow();
			} catch {
				health = { ok: false, reason: "network" };
			}
			// A session replaced while the check ran: the new session's poll owns the badge.
			if (gen !== generation) return;
			const status = applyHealth(ctx, health);
			const line = lineOf(status);
			if (health.ok) {
				notify(ctx, line);
				return;
			}
			// Blocked is reported as a warning, then offered the same dialog as off: `csearch up` clears the 429 itself.
			const level = status.state === "blocked" ? "warning" : "info";
			let interactive = false;
			try {
				interactive = ctx?.hasUI === true;
			} catch {}
			if (mode === "status" || !interactive) {
				notify(ctx, line, level);
				return;
			}
			const started = await confirmAndStart(ctx);
			if (!started) notify(ctx, `${labels().canceled} · ${line}`);
			// startUp settles at once when the log file or the spawn fails before a process exists.
			else if (upRunning()) notify(ctx, runningText());
			else notify(ctx, `${labels().failed} · ${labels().log}: ${store.upLogPath ?? upLogPath()}`, "warning");
		};

		// Child sessions get no command, like no badge (the user drives the GPU from the lead). Plain pi without csearch
		// (no session file, no install.json) does not see `/colab-gpu` at all.
		if (!isChild(env) && colabConfigured()) {
			pi.registerCommand(COLAB_GPU_COMMAND, {
				get description() { return labels().description; },
				getArgumentCompletions: (prefix: string) => ("status".startsWith(prefix.trim().toLowerCase()) ? [{ value: "status", label: "status" }] : null),
				handler: async (args, ctx) => {
					try {
						await colabGpuCommand(args, ctx);
					} catch {
						notify(ctx, labels().error, "error");
					}
				},
			});
		}
	};
}

export default colabStatusExtension();
