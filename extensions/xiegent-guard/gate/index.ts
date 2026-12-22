import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { endReviewGitSteps, FORCED_GIT_REASON, gitForcesOrAmends } from "./gate.ts";
import {
	isOrcaWorker,
	isOrcaWorkerDelegationBlocked,
	ORCA_WORKER_DELEGATION_BLOCK_REASON,
	syncOrcaWorkerFromPrompt,
} from "../../shared/orca-worker.ts";
import { findOrcaDelegation, isOrcaRedelegationAllowed, orcaDelegationReason } from "../../shared/orca-delegation.ts";
import { asShellToolCall } from "../../shared/shell-call.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { blockingPending, endReviewBlockReason, isEndReviewEnabled, resolveRepo, taskInfoFor, type RepoId } from "../../shared/end-review-state.ts";

/**
 * End review gate (design §4.3): the block reason when this call would commit, merge, cherry-pick or hand
 * work to devops in a repository with an open end-review mark. bg_run reaches here as bash (asShellToolCall)
 * and codemode's nested bash calls arrive as their own tool_call events, so both need no case of their own.
 * Git runs only when some mark is open; a target that cannot be resolved is blocked by any open mark.
 */
function endReviewBlock(toolName: string, input: Record<string, unknown>, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
	if (!isEndReviewEnabled(env) || !blockingPending(undefined)) return undefined;
	const blocked = (repo: RepoId | undefined): string | undefined => {
		const entry = blockingPending(repo);
		return entry ? endReviewBlockReason(entry) : undefined;
	};
	const repoAt = (dir: string): RepoId | undefined => resolveRepo(dir);
	const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
	if (toolName === "bash") {
		const command = input.command;
		if (typeof command !== "string") return undefined;
		for (const step of endReviewGitSteps(command)) {
			const dir = step.dirs.reduce((base, d) => path.resolve(base, d), cwd);
			const reason = blocked(step.unknown ? undefined : repoAt(dir));
			if (reason) return reason;
		}
		return undefined;
	}
	if (toolName === "task") {
		const items: unknown[] = Array.isArray(input.tasks) && input.tasks.length > 0 ? input.tasks : [input];
		for (const item of items) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			if (str(rec.subagent_type) !== "devops") continue;
			const reason = blocked(repoAt(path.resolve(cwd, str(rec.cwd) ?? str(input.cwd) ?? ".")));
			if (reason) return reason;
		}
		return undefined;
	}
	if (toolName === "task_send") {
		const info = taskInfoFor(String(input.task_id ?? ""));
		if (info?.target !== "agent:devops") return undefined;
		return blocked(repoAt(info.cwd));
	}
	return undefined;
}

const FORCED_GIT_GUIDELINE = "A force push, commit --amend, or branch deletion is always blocked: fix it with a new commit.";

export interface GateOptions {
	/** Process env override for tests; defaults to reading `process.env` on each call. */
	env?: NodeJS.ProcessEnv;
}

type BlockResult = { block: true; reason: string };

/** An Orca worker's tool_call answer: no delegation, no forced git, no Orca hand-off; everything else passes. */
function orcaWorkerToolCall(toolName: string, input: Record<string, unknown>, cwd: string, env: NodeJS.ProcessEnv): BlockResult | undefined {
	if (isOrcaWorkerDelegationBlocked(toolName, env)) {
		return { block: true, reason: ORCA_WORKER_DELEGATION_BLOCK_REASON };
	}
	const call = asShellToolCall(toolName, input, cwd);
	if (call.toolName === "bash") {
		const command = (call.input as Record<string, unknown>)?.command;
		if (typeof command === "string" && gitForcesOrAmends(command)) {
			return { block: true, reason: `[parallel-gate] ${FORCED_GIT_REASON}` };
		}
		// A worker does not start or hand off Orca work (spec 3.3 D4); the same switch as the task/Agent block opens it.
		if (typeof command === "string" && !isOrcaRedelegationAllowed(env)) {
			const delegation = findOrcaDelegation(command);
			if (delegation) return { block: true, reason: orcaDelegationReason(delegation.kind) };
		}
	}
	return undefined;
}

export default function xiegentGate(pi: ExtensionAPI, opts?: GateOptions): void {
	const currentEnv = (): NodeJS.ProcessEnv => opts?.env ?? process.env;
	if (taskDepth(currentEnv()) !== 0) return;

	pi.on("before_agent_start", (event) => {
		try {
			if (syncOrcaWorkerFromPrompt(typeof event.prompt === "string" ? event.prompt : "", currentEnv())) return undefined;
			const options = event.systemPromptOptions as { promptGuidelines?: string[] } | undefined;
			if (Array.isArray(options?.promptGuidelines)) options.promptGuidelines.push(FORCED_GIT_GUIDELINE);
		} catch (e) {
			console.error("[parallel-gate] before_agent_start failed:", e);
		}
		return undefined;
	});

	pi.on("tool_call", (event, ctx) => {
		try {
			if (isOrcaWorker(currentEnv())) return orcaWorkerToolCall(event.toolName, event.input ?? {}, ctx.cwd, currentEnv());
			const call = asShellToolCall(event.toolName, event.input ?? {}, ctx.cwd);
			const input = (call.input ?? {}) as Record<string, unknown>;
			const endReview = endReviewBlock(call.toolName, input, call.cwd ?? ctx.cwd, currentEnv());
			if (endReview) return { block: true, reason: endReview };
			if (call.toolName === "bash" && typeof input.command === "string" && gitForcesOrAmends(input.command)) {
				return { block: true, reason: `[parallel-gate] ${FORCED_GIT_REASON}` };
			}
			return undefined;
		} catch (e) {
			console.error("[parallel-gate] tool_call failed:", e);
			return undefined;
		}
	});
}
