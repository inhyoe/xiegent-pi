/**
 * Lead-only git lifecycle wiring: on `session_start` a linked-worktree cwd is lease-confirmed in
 * the background (until then the `tool_call` hold gate blocks mutating/executing tools, so a
 * session that started inside a worktree another process is reaping never writes into it; the
 * first held call waits for that attempt), then a background Safe Reaper pass + drift scan
 * refreshes the status badge. A successful `gh pr merge` bash result re-runs the same pass at
 * once, and the drift block is injected as hidden context on the first eligible user turn after
 * a scan result is known. All state lives on the shared
 * `globalThis[Symbol.for("xiegent.git-lifecycle.v1")]` object (see shared/git-lifecycle.ts);
 * test seams are factory options, never environment variables.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import {
	DRIFT_STATUS_KEY,
	type ExecRunner,
	type ExecRunnerResult,
	type GitLifecycleFsOps,
	type GitLifecycleSharedState,
	type LeaseAcquireResult,
	type ProcessStartTimeReader,
	canonicalPathForCompare,
	containsGhPrMergeExecution,
	defaultExecRunner,
	detectGitDrift,
	getGitLifecycleState,
	lifecycleLockHint,
	pruneSessionLease,
	readProcessStartTime,
	runSafeReaper,
	writeSessionLease,
} from "../../shared/git-lifecycle.ts";
import { POWERSHELL_TOOL } from "../../shared/shell-call.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { isEligiblePrompt } from "../clarify/index.ts";
import { registerWorktrees } from "./worktrees.ts";

export interface GitLifecycleUxOptions {
	home?: string;
	exec?: ExecRunner;
	fsOps?: GitLifecycleFsOps;
	now?: () => number;
	lockTimeoutMs?: number;
	lockPollMs?: number;
	pidAlive?: (pid: number) => boolean;
	processStartTime?: ProcessStartTimeReader;
	state?: GitLifecycleSharedState;
}

const HELD_TOOLS = new Set(["edit", "write", "bash", "bg_run", POWERSHELL_TOOL, "task"]);

/** How long a lock owner's start time (also an unreadable one) is reused: reading it starts PowerShell on Windows (seconds). */
const OWNER_START_REUSE_MS = 60_000;

function numericExitCode(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

/**
 * Same judgement as guardrails' `bashToolResultSucceeded` (duplicated to keep this sub from
 * loading the guardrails gate): an explicit exit code in details/structuredContent wins,
 * otherwise `isError === false`.
 */
function bashToolResultSucceeded(event: unknown): boolean {
	if (!event || typeof event !== "object" || Array.isArray(event)) return false;
	const rec = event as Record<string, unknown>;
	if (rec.isError === true) return false;
	for (const holder of [rec, rec.details, rec.structuredContent]) {
		if (!holder || typeof holder !== "object" || Array.isArray(holder)) continue;
		const h = holder as Record<string, unknown>;
		for (const key of ["exitCode", "exit_code"]) {
			const code = numericExitCode(h[key]);
			if (code !== undefined) return code === 0;
		}
	}
	return rec.isError === false;
}

type CwdProbe =
	| { kind: "non-repo" }
	| { kind: "main" }
	| { kind: "linked"; wtRoot: string; branch?: string; commonGitDir: string };

interface PendingLease {
	sessionId?: string;
	cwd: string;
	wtRoot: string;
	branch?: string;
	commonGitDir: string;
}

/** A block that is only stored (`$later = {`, `function Merge($n) {`), or any brace. */
const PS_STORED_OR_BRACE_RE = /(?:\$[\w:]+\s*=|\b(?:function|filter)\s+[\w:-]+(?:\s*\([^(){}]*\))?)\s*\{|[{}]/gi;

/** A PowerShell script for the bash reader of merges: `$r = gh pr merge 5` and `if ($?) { gh pr merge 5 }` run it, a stored block does not. */
function whatPowerShellRuns(script: string): string {
	let out = "";
	let from = 0;
	let depth = 0;
	for (const { 0: mark, index } of script.matchAll(PS_STORED_OR_BRACE_RE)) {
		if (depth > 0) {
			depth += mark === "}" ? -1 : 1;
			if (depth === 0) from = index + 1;
		} else if (mark.length > 1) {
			out += `${script.slice(from, index)};`;
			depth = 1;
		}
	}
	if (depth === 0) out += script.slice(from);
	return out.replace(/\$[\w:]+\s*\+?=(?!=)|[{}]/g, ";");
}

/** Factory maker (the clarify pattern): the lead/off guard lives in the default export, tests wire this directly. */
export function gitLifecycleExtension(opts: GitLifecycleUxOptions = {}) {
	return (pi: ExtensionAPI): void => {

		const state = opts.state ?? getGitLifecycleState();
		state.cwdLeaseConfirmed ??= false;
		state.scanGen ??= 0;
		state.driftInjected ??= false;
		state.sessionReaped ??= false;
		state.inFlightMutatingGit ??= 0;
		const exec = opts.exec ?? defaultExecRunner;
		const F: typeof fs = opts.fsOps ? ({ ...fs, ...opts.fsOps } as typeof fs) : fs;
		const canonical = (p: string): string => canonicalPathForCompare(p, process.platform, F);
		let pendingLease: PendingLease | undefined;
		let confirmPromise: Promise<void> | undefined;
		let latestCtx: unknown;

		// Every held tool_call tries the lock again, and an old lock with a live owner pid asks for its start time each
		// time (#8). An outdated value can only hold the lock longer: a pid never gets an earlier start time later on.
		const readStart = opts.processStartTime ?? readProcessStartTime;
		const nowFn = opts.now ?? Date.now;
		const ownerStarts = new Map<number, { at: number; started: number | null }>();
		const processStartTime: ProcessStartTimeReader = async (pid) => {
			const known = ownerStarts.get(pid);
			if (known && Math.abs(nowFn() - known.at) < OWNER_START_REUSE_MS) return known.started;
			let started: number | null = null;
			try {
				started = await readStart(pid);
			} catch {
				/* unreadable: null holds the lock */
			}
			ownerStarts.set(pid, { at: nowFn(), started });
			return started;
		};

		const runExec = async (args: readonly string[], cwd: string, timeoutMs: number): Promise<ExecRunnerResult> => {
			try {
				const r = await exec("git", args, { cwd, timeoutMs });
				return { code: typeof r?.code === "number" ? r.code : 1, stdout: r?.stdout ?? "", stderr: r?.stderr ?? "" };
			} catch (e) {
				return { code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) };
			}
		};

		const setStatus = (ctx: unknown, text: string | undefined): void => {
			try {
				(ctx as { ui?: { setStatus?: (k: string, v: string | undefined) => void } } | null)?.ui?.setStatus?.(DRIFT_STATUS_KEY, text);
			} catch {
				/* the badge never breaks a turn */
			}
		};

		const resolveSessionKey = (ctx: unknown, event: unknown): string => {
			try {
				const v = (ctx as { sessionManager?: { getSessionId?: () => unknown } } | null)?.sessionManager?.getSessionId?.();
				if (typeof v === "string" && v.length > 0) return v;
			} catch {
				/* fall through to the reload/random rule */
			}
			return (event as { reason?: unknown } | null)?.reason === "reload" && state.sessionId
				? state.sessionId
				: randomBytes(8).toString("hex");
		};

		const probeCwd = async (cwd: string): Promise<CwdProbe> => {
			const r = await runExec(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"], cwd, 5000);
			if (r.code !== 0) return { kind: "non-repo" };
			const lines = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
			if (lines.length < 3) return { kind: "non-repo" };
			const abs = (p: string): string => (path.isAbsolute(p) ? p : path.resolve(cwd, p));
			const commonGitDir = abs(lines[1]);
			if (canonical(abs(lines[0])) === canonical(commonGitDir)) return { kind: "main" };
			const br = await runExec(["rev-parse", "--abbrev-ref", "HEAD"], cwd, 3000);
			const b = br.code === 0 ? br.stdout.trim() : "";
			return { kind: "linked", wtRoot: abs(lines[2]), branch: b && b !== "HEAD" ? b : undefined, commonGitDir };
		};

		const startScan = (ctx: unknown, cwd: string, reap = true): Promise<void> => {
			const mySessionId = state.sessionId;
			const myGen = ++state.scanGen;
			const scanOpts = { cwd, exec: opts.exec, fsOps: opts.fsOps, now: opts.now, pidAlive: opts.pidAlive, processStartTime };
			state.inFlight = (async () => {
				try {
					if (reap) {
						await pruneSessionLease(scanOpts);
						await runSafeReaper(scanOpts);
					}
					const drift = await detectGitDrift(scanOpts);
					if (state.sessionId === mySessionId && state.scanGen === myGen) {
						state.drift = drift;
						setStatus(ctx, drift.badgeText);
					}
				} catch {
					/* a background scan never breaks the session */
				}
			})();
			return state.inFlight;
		};
		registerWorktrees(pi, opts, state, (ctx, cwd) => startScan(ctx, cwd, false));

		const onMergeSucceeded = (ctx: unknown, command: string): void => {
			if (!command || !containsGhPrMergeExecution(command)) return;
			state.mergedPrCache = undefined;
			getGitLifecycleState().mergedPrCache = undefined;
			const cwd = typeof (ctx as { cwd?: unknown } | null)?.cwd === "string" && (ctx as { cwd: string }).cwd ? (ctx as { cwd: string }).cwd : process.cwd();
			startScan(ctx, cwd);
		};

		// Overwrite (never append): a re-wired instance after /reload replaces the old handler.
		const bgSlot = (command: string): void => {
			try {
				onMergeSucceeded(latestCtx, command);
			} catch {}
		};
		state.onBgJobSucceeded = bgSlot;
		getGitLifecycleState().onBgJobSucceeded = bgSlot;

		const startSupplemental = (ctx: unknown, cwd: string): void => {
			if (!state.cwdLeaseConfirmed || state.sessionReaped) return;
			state.sessionReaped = true;
			startScan(ctx, cwd);
		};

		const leaseCall = (pending: PendingLease, lockTimeoutMs = opts.lockTimeoutMs): Promise<LeaseAcquireResult> =>
			writeSessionLease({
				cwd: pending.cwd,
				paths: [pending.wtRoot],
				branches: pending.branch ? [pending.branch] : [],
				mustExistPaths: [pending.wtRoot, pending.cwd],
				commonGitDir: pending.commonGitDir,
				exec: opts.exec,
				fsOps: opts.fsOps,
				now: opts.now,
				lockTimeoutMs,
				lockPollMs: opts.lockPollMs,
				pidAlive: opts.pidAlive,
				processStartTime,
			});

		/** Applies one lease outcome to the shared state; stale (previous-session) outcomes are dropped. */
		const applyLease = (res: LeaseAcquireResult, pending: PendingLease, ctx: unknown): boolean => {
			if (pending.sessionId !== undefined && state.sessionId !== pending.sessionId) return false;
			if (res.ok) {
				state.cwdLeaseConfirmed = true;
				state.leasedCwd = canonical(pending.cwd);
				state.cwdLeaseBlockReason = undefined;
				state.cwdLeaseStaleDetail = undefined;
				state.cwdLeaseReclaimErrorCode = undefined;
				state.cwdLeaseLockPath = undefined;
				startSupplemental(ctx, pending.cwd);
				return true;
			}
			state.cwdLeaseConfirmed = false;
			state.cwdLeaseBlockReason = res.reason;
			state.cwdLeaseStaleDetail = res.staleDetail;
			state.cwdLeaseReclaimErrorCode = res.reclaimErrorCode;
			state.cwdLeaseLockPath = res.lockPath;
			return false;
		};

		const confirmLease = async (ctx: unknown, cwd: string, sessionId: string): Promise<void> => {
			const probe = await probeCwd(cwd);
			if (state.sessionId !== sessionId) return;
			if (probe.kind !== "linked") {
				// A non-repo or the main worktree can never be reaped: confirmed immediately.
				pendingLease = undefined;
				state.cwdLeaseConfirmed = true;
				state.leasedCwd = canonical(cwd);
				state.cwdLeaseBlockReason = undefined;
				state.cwdLeaseStaleDetail = undefined;
				state.cwdLeaseReclaimErrorCode = undefined;
				state.cwdLeaseLockPath = undefined;
				state.cwdLeasePromise = undefined;
				startSupplemental(ctx, cwd);
				return;
			}
			const pending: PendingLease = { sessionId, cwd, wtRoot: probe.wtRoot, branch: probe.branch, commonGitDir: probe.commonGitDir };
			pendingLease = pending;
			state.cwdLeaseConfirmed = false;
			let res: LeaseAcquireResult;
			try {
				res = await leaseCall(pending);
			} catch {
				res = { ok: false, reason: "lifecycle-lock-busy" };
			}
			applyLease(res, pending, ctx);
		};

		const blockReason = (): string => {
			const hint = lifecycleLockHint(state.cwdLeaseLockPath);
			switch (state.cwdLeaseBlockReason) {
				case "worktree-reaped":
					return "[xiegent-git-lifecycle] Held (worktree-reaped): this session's linked worktree was reaped or is being deleted, so mutating/executing tools stay blocked for this session. Switch to a valid worktree and start a new session there.";
				case "owner-start-unknown":
					return `[xiegent-git-lifecycle] Held (owner-start-unknown): the git lifecycle lock could not be acquired; it is older than the reclaim age and its owner pid answers, but that process's start time could not be read, so a reused pid cannot be told from a live owner and the lock is kept. This linked worktree is not lease-confirmed and mutating/executing tools are held. ${hint}`;
				case "stale-lifecycle-lock": {
					if (state.cwdLeaseStaleDetail === "bad-created-at") {
						return `[xiegent-git-lifecycle] Held (stale-lifecycle-lock): the git lifecycle lock could not be acquired; its owner process is gone, but the lock record has an invalid createdAt timestamp so it will not be reclaimed automatically — delete it manually once no git worktree operation is running. This linked worktree is not lease-confirmed and mutating/executing tools are held. ${hint}`;
					}
					if (state.cwdLeaseStaleDetail === "reclaim-failed") {
						const codeNote = state.cwdLeaseReclaimErrorCode ? ` (${state.cwdLeaseReclaimErrorCode})` : "";
						return `[xiegent-git-lifecycle] Held (stale-lifecycle-lock): the git lifecycle lock could not be acquired; its owner process is gone, but removing the lock file failed${codeNote} because the file is locked or cannot be removed. Release the process holding that file or delete it manually. This linked worktree is not lease-confirmed and mutating/executing tools are held. ${hint}`;
					}
					if (state.cwdLeaseStaleDetail === "reclaim-held") {
						return `[xiegent-git-lifecycle] Held (stale-lifecycle-lock): the git lifecycle lock could not be acquired; its owner process is gone, but the lock could not be reclaimed: another session is reclaiming it, a reclaim gate file (\`<lock file>.reclaim.*\`) was left behind, or the lock record is not one pi writes. Retry; if it stays, delete the lock file and its gate files by hand once no git worktree operation is running. This linked worktree is not lease-confirmed and mutating/executing tools are held. ${hint}`;
					}
					return `[xiegent-git-lifecycle] Held (stale-lifecycle-lock): the git lifecycle lock could not be acquired; its owner process is gone but the lock is not old enough to reclaim yet, so this linked worktree is not lease-confirmed and mutating/executing tools are held. Retry later. ${hint}`;
				}
				default:
					return `[xiegent-git-lifecycle] Held (lifecycle-lock-busy): the git lifecycle lock could not be acquired, so this linked worktree is not lease-confirmed yet and mutating/executing tools are held. Retry once the other session's git operation finishes. ${hint}`;
			}
		};

		pi.on("session_start", async (event, ctx) => {
			try {
				latestCtx = ctx;
				const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
				const sessionKey = resolveSessionKey(ctx, event);
				if (sessionKey !== state.sessionId) {
					state.sessionId = sessionKey;
					state.scanGen += 1;
					state.cwdLeaseConfirmed = false;
					state.cwdLeasePromise = undefined;
					state.cwdLeaseBlockReason = undefined;
					state.cwdLeaseStaleDetail = undefined;
					state.cwdLeaseReclaimErrorCode = undefined;
					state.cwdLeaseLockPath = undefined;
					state.leasedCwd = undefined;
					state.sessionReaped = false;
					state.driftInjected = false;
					state.drift = undefined;
					state.inFlight = undefined;
					pendingLease = undefined;
					confirmPromise = undefined;
					setStatus(ctx, undefined);
				} else if (state.cwdLeaseConfirmed && state.leasedCwd !== undefined && canonical(cwd) === state.leasedCwd) {
					// Same-session /reload: reapply the cached badge, then rescan/reap (no second injection).
					setStatus(ctx, state.drift?.badgeText);
					state.mergedPrCache = undefined;
					getGitLifecycleState().mergedPrCache = undefined;
					startScan(ctx, cwd);
					return;
				}
				// One bounded lock wait, in the background: the first request never waits for it, the
				// first held tool_call does. `state.inFlight` covers this attempt and the scan it starts.
				state.cwdLeaseConfirmed = false;
				const confirming = confirmLease(ctx, cwd, sessionKey);
				confirmPromise = confirming;
				const pass: Promise<void> = confirming
					.catch(() => undefined)
					.then(() => (state.inFlight === pass ? undefined : state.inFlight));
				state.inFlight = pass;
			} catch {
				/* session_start wiring never breaks the session; the tool_call gate stays fail-closed */
			}
		});

		pi.on("tool_call", async (event, ctx) => {
			const toolName = (event as { toolName?: unknown } | null)?.toolName;
			if (typeof toolName !== "string" || !HELD_TOOLS.has(toolName)) return undefined;
			try {
				if (state.cwdLeaseConfirmed) return undefined;
				const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
				if (confirmPromise) {
					try {
						await confirmPromise;
					} catch {
						/* confirmLease applies its outcome to the shared state itself */
					}
					if (state.cwdLeaseConfirmed) return undefined;
				}
				if (state.cwdLeaseBlockReason === "worktree-reaped") return { block: true, reason: blockReason() };
				if (!pendingLease) {
					const probe = await probeCwd(cwd);
					if (probe.kind !== "linked") {
						state.cwdLeaseConfirmed = true;
						state.leasedCwd = canonical(cwd);
						state.cwdLeaseBlockReason = undefined;
						state.cwdLeaseStaleDetail = undefined;
						state.cwdLeaseReclaimErrorCode = undefined;
						state.cwdLeaseLockPath = undefined;
						startSupplemental(ctx, cwd);
						return undefined;
					}
					pendingLease = { sessionId: state.sessionId, cwd, wtRoot: probe.wtRoot, branch: probe.branch, commonGitDir: probe.commonGitDir };
				}
				// One lock attempt without a wait, shared by every call that arrives while it runs: a held
				// lock blocks each call at once instead of queueing a lock wait per call, and the first call
				// after the lock frees (or becomes reclaimable) confirms the lease.
				const pending = pendingLease;
				const p = (state.cwdLeasePromise ??= leaseCall(pending, 0));
				let res: LeaseAcquireResult;
				try {
					res = await p;
				} catch {
					res = { ok: false, reason: "lifecycle-lock-busy" };
				}
				if (state.cwdLeasePromise === p) state.cwdLeasePromise = undefined;
				if (applyLease(res, pending, ctx)) return undefined;
				return { block: true, reason: blockReason() };
			} catch {
				return state.cwdLeaseConfirmed ? undefined : { block: true, reason: blockReason() };
			}
		});

		pi.on("before_agent_start", async (event) => {
			try {
				const messageType = (event as { messageType?: unknown }).messageType;
				const prompt = "prompt" in event && typeof event.prompt === "string" ? event.prompt : "";
				if (!isEligiblePrompt(prompt, typeof messageType === "string" ? messageType : undefined)) return undefined;
				if (prompt.includes("<xiegent-git-drift>")) return undefined;
				// The drift block goes in once per session, with the first eligible prompt that finds a scan
				// result (the latest one, so a drift that already ended is not reported). A prompt never
				// waits for a scan.
				if (!state.driftInjected && state.drift?.contextBlock) {
					state.driftInjected = true;
					return { message: { customType: "xiegent-git-drift", content: state.drift.contextBlock, display: false } };
				}
				return undefined;
			} catch {
				return undefined;
			}
		});

		pi.on("tool_result", (event, ctx) => {
			try {
				const toolName = (event as { toolName?: unknown } | null)?.toolName;
				if (toolName !== "bash" && toolName !== POWERSHELL_TOOL) return undefined;
				if (!bashToolResultSucceeded(event)) return undefined;
				const input = (event as { input?: unknown }).input;
				const command =
					input != null && typeof input === "object" && typeof (input as { command?: unknown }).command === "string"
						? (input as { command: string }).command
						: "";
				onMergeSucceeded(ctx, toolName === POWERSHELL_TOOL ? whatPowerShellRuns(command) : command);
				return undefined;
			} catch {
				return undefined;
			}
		});
	};
}

export default function xiegentGitLifecycle(pi: ExtensionAPI, opts: GitLifecycleUxOptions = {}): void {
	if (taskDepth() >= 1) return;
	if (isOff("XIEGENT_GIT_LIFECYCLE")) {
		// Switched off and /reload in one process: the instance before left its handler on the shared state.
		getGitLifecycleState().onBgJobSucceeded = undefined;
		return;
	}
	gitLifecycleExtension(opts)(pi);
}
