/**
 * xiegent-ux agy-spec: keeps an antigravity (agy) worker's pasted brief under 4,000 UTF-16 units (issue #102).
 *
 * On a lead's bash (or bg_run) call that runs `orca orchestration worker-start --agent antigravity`, a long
 * `--spec-file` in the temp folder or with the spec marker is turned into a short spec that points at the full
 * text (kept byte for byte beside it); anything it cannot change with certainty (another long file, a link, an
 * unreadable path, a relative path after `cd`, a long inline `--spec`) is blocked with the limit and the file
 * method. Rules and measurements: limit.ts.
 *
 * Order (issue #105): pi runs tool_call handlers extension by extension in package.json order and stops at the
 * first block, and xiegent-ux loads before xiegent-guard. So the part here (registerAgySpecCheck, this file's
 * default export) only judges: it blocks what must be blocked and writes nothing. The rewrite is done by
 * registerAgySpec, which xiegent-checkpoint (the last package.json entry, after the guard) registers, so a call
 * the guard blocks (`/readonly on`, a worker-start before parallel_plan) leaves the lead's spec as written. pi
 * has no awaited hook after all tool_call handlers and before the tool runs (`tool_execution_start` comes
 * before `beforeToolCall`), and moving agy-spec into the protected xiegent-guard group index or reordering
 * package.json (every ux handler and prompt section would move) were the other ways.
 *
 * - Lead only: task children never load the xiegent-ux group index (extensions/child-entry.ts) and both parts
 *   return when PI_TASK_DEPTH >= 1; in an Orca worker the handlers do nothing (a worker cannot start workers:
 *   xiegent-guard/gate blocks that call).
 * - Other agents (claude, pi, ...) are never touched.
 * - `XIEGENT_AGY_SPEC=off` registers nothing, in either part.
 * - A failure inside a handler passes the call (the guard only helps a long spec through).
 */
import os from "node:os";
import { isOff } from "../../shared/flags.ts";
import { isOrcaInstalled } from "../../shared/orca-install.ts";
import { orcaWorkerState, resolveExecutionMode } from "../../shared/orca-worker.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { asShellToolCall } from "../../shared/shell-call.ts";
import { checkAgyWorkerStart, judgeAgyWorkerStart } from "./limit.ts";

interface PiLike {
	on(event: string, handler: (event: any, ctx: any) => unknown): unknown;
}

export interface AgySpecOptions {
	env?: NodeJS.ProcessEnv;
	home?: string;
	platform?: NodeJS.Platform;
	orcaInstalled?: () => boolean;
}

/** The lead's bash command and its cwd, or undefined when this call is not one the guard reads. */
function leadBash(
	event: any,
	ctx: any,
	env: NodeJS.ProcessEnv,
	orcaInstalled: () => boolean,
): { command: string; cwd: string } | undefined {
	const call = asShellToolCall(event?.toolName, event?.input ?? {}, ctx?.cwd);
	if (call.toolName !== "bash") return undefined;
	if (resolveExecutionMode({ env, firstMessageWorker: () => orcaWorkerState().active === true }) !== "B" || !orcaInstalled()) {
		return undefined;
	}
	const command = (call.input as Record<string, unknown>)?.command;
	if (typeof command !== "string") return undefined;
	return { command, cwd: call.cwd ?? ctx?.cwd ?? process.cwd() };
}

function setup(
	opts: AgySpecOptions,
): { env: NodeJS.ProcessEnv; home: string; platform: NodeJS.Platform; orcaInstalled: () => boolean } | undefined {
	const env = opts.env ?? process.env;
	if (isOff("XIEGENT_AGY_SPEC", env) || taskDepth(env) >= 1) return undefined;
	const platform = opts.platform ?? process.platform;
	const orcaInstalled = opts.orcaInstalled ?? (() => isOrcaInstalled(env, platform));
	return { env, home: opts.home ?? os.homedir(), platform, orcaInstalled };
}

/** The judge-only part (issue #105): blocks a start that must be blocked, writes nothing. Registered by xiegent-ux. */
function registerAgySpecCheck(pi: PiLike, opts: AgySpecOptions = {}): void {
	const s = setup(opts);
	if (s === undefined) return;
	pi.on("tool_call", (event, ctx) => {
		try {
			const bash = leadBash(event, ctx, s.env, s.orcaInstalled);
			if (bash === undefined) return undefined;
			const verdict = judgeAgyWorkerStart(bash.command, { cwd: bash.cwd, home: s.home, env: s.env, platform: s.platform });
			return verdict.action === "block" ? { block: true, reason: verdict.reason } : undefined;
		} catch (e) {
			console.error("[xiegent-agy-spec] tool_call check failed:", e);
			return undefined;
		}
	});
}

/** Judges and rewrites a long spec. Registered by xiegent-checkpoint, after xiegent-guard (issue #105). */
export function registerAgySpec(pi: PiLike, opts: AgySpecOptions = {}): void {
	const s = setup(opts);
	if (s === undefined) return;
	pi.on("tool_call", (event, ctx) => {
		try {
			const bash = leadBash(event, ctx, s.env, s.orcaInstalled);
			if (bash === undefined) return undefined;
			const verdict = checkAgyWorkerStart(bash.command, { cwd: bash.cwd, home: s.home, env: s.env, platform: s.platform });
			if (verdict.action === "block") return { block: true, reason: verdict.reason };
			if (verdict.action === "rewrote") {
				try {
					for (const r of verdict.rewrites) {
						ctx?.ui?.notify?.(`[xiegent-agy-spec] agy 지시서가 ${r.units} UTF-16 단위라 짧은 지시서로 바꿨다. 전문: ${r.fullPath}`, "info");
					}
				} catch {
					/* notice only */
				}
			}
			return undefined;
		} catch (e) {
			console.error("[xiegent-agy-spec] tool_call failed:", e);
			return undefined;
		}
	});
}

export default function agySpec(pi: PiLike): void {
	registerAgySpecCheck(pi);
}
