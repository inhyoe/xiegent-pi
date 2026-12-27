import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { windowsShellCommands } from "../guardrails/gate.ts";
import { commitsWhatIsThere, type EndReviewGitStep, endReviewGitSteps, FORCED_GIT_REASON, gitForcesOrAmends } from "./gate.ts";
import {
	isOrcaWorker,
	isOrcaWorkerDelegationBlocked,
	ORCA_WORKER_DELEGATION_BLOCK_REASON,
	syncOrcaWorkerFromPrompt,
} from "../../shared/orca-worker.ts";
import { findOrcaDelegation, isOrcaRedelegationAllowed, orcaDelegationReason } from "../../shared/orca-delegation.ts";
import { asShellToolCall } from "../../shared/shell-call.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { blockingPending, endReviewBlockReason, isEndReviewEnabled, isOwnMark, resetEndReviewStore, resolveRepo, taskInfoFor, type RepoId } from "../../shared/end-review-state.ts";

/**
 * The folder a step runs in, or undefined when it cannot be told; a `cd` to a folder that is not there leaves bash where it was.
 * `cd link/..` goes back by name, `git -C` goes on from the folder the link leads to.
 */
function stepFolder(step: EndReviewGitStep, cwd: string, expand: (d: string) => string): string | undefined {
	if (step.unknown) return undefined;
	try {
		let dir = cwd;
		for (const d of step.dirs) if (!fs.statSync((dir = path.resolve(dir, expand(d)))).isDirectory()) return undefined;
		for (const d of step.gitDirs) dir = path.resolve(fs.realpathSync.native(dir), expand(d));
		return dir;
	} catch {
		return undefined;
	}
}

/**
 * End review gate (design §4.3): the block reason when this call would commit, merge, cherry-pick or hand
 * work to devops in a repository with an open end-review mark; a commit answers only to the mark of its own
 * worktree, a repository-wide one, and one whose changes its worktree holds unreviewed (blockingPending). bg_run reaches here as bash (asShellToolCall)
 * and codemode's nested bash calls arrive as their own tool_call events, so both need no case of their own.
 * Git runs only when some mark is open; a target that cannot be resolved is blocked by any open mark.
 */
function endReviewBlock(toolName: string, input: Record<string, unknown>, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
	if (!isEndReviewEnabled(env) || !blockingPending(undefined)) return undefined;
	const blocked = (repo: RepoId | undefined, commit = false): string | undefined => {
		const entry = blockingPending(repo, commit);
		return entry ? endReviewBlockReason(entry, commit && repo && entry.root !== undefined && !isOwnMark(repo, entry) ? repo.top : undefined) : undefined;
	};
	const repoAt = (dir: string): RepoId | undefined => resolveRepo(dir);
	const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
	if (toolName === "bash") {
		const command = input.command;
		if (typeof command !== "string") return undefined;
		// A commit carries only the worktree it runs in, and that worktree is judged as it is now: only a call that changes no file
		// before its last commit is read that way. Any other one answers to every mark of the repository, as a merge does.
		const inScript = windowsShellCommands(command, cwd);
		const alone = commitsWhatIsThere(command, 0, windowsShellCommands(command, cwd, true));
		// Bash expands a leading `~` and `$HOME` (`cd ~/B`, `git -C "$HOME/B"`) before the directory is used. It is this session's home
		// only in such a call; any other one may set HOME first, and its `~/B` stays a folder nobody can read. In Git Bash `/c/B` is `C:\B`.
		const home = alone ? env.HOME || os.homedir() : "";
		const expand = (d: string): string => {
			const p = home ? d.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home) : d;
			return process.platform === "win32" ? p.replace(/^\/(?:cygdrive\/)?([a-z])(?=\/|$)/i, "$1:/") : p;
		};
		for (const step of [command, ...inScript].flatMap((one) => endReviewGitSteps(one))) {
			// A CDPATH the session inherited sends `cd name` elsewhere; bash skips it for a rooted name or one that starts with `.`.
			const viaCdpath = !!env.CDPATH && step.dirs.some((d) => !/^(?:[\\/.~]|\$|[A-Za-z]:[\\/])/.test(d));
			const dir = viaCdpath ? undefined : stepFolder(step, cwd, expand);
			const repo = dir === undefined ? undefined : repoAt(dir);
			const commit = step.sub === "commit";
			const reason = blocked(repo, commit && alone);
			if (reason) return commit && !alone && repo && !blocked(repo, true) ? `${reason} Or run plain git add and git commit in a bash call of their own: then only what this worktree holds counts.` : reason;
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

const FORCED_GIT_GUIDELINE = "A force push, commit --amend, or deleting a remote branch is always blocked: fix it with a new commit.";

export interface GateOptions {
	/** Process env override for tests; defaults to reading `process.env` on each call. */
	env?: NodeJS.ProcessEnv;
}

/** gitForcesOrAmends, also for the git calls of the PowerShell and `cmd /c` text in the command. */
const forcesOrAmends = (command: string, cwd: string): boolean => [command, ...windowsShellCommands(command, cwd)].some((one) => gitForcesOrAmends(one));

type BlockResult = { block: true; reason: string };

/** An Orca worker's tool_call answer: no delegation, no forced git, no Orca hand-off; everything else passes. */
function orcaWorkerToolCall(toolName: string, input: Record<string, unknown>, cwd: string, env: NodeJS.ProcessEnv): BlockResult | undefined {
	if (isOrcaWorkerDelegationBlocked(toolName, env)) {
		return { block: true, reason: ORCA_WORKER_DELEGATION_BLOCK_REASON };
	}
	const call = asShellToolCall(toolName, input, cwd);
	if (call.toolName === "bash") {
		const command = (call.input as Record<string, unknown>)?.command;
		if (typeof command === "string" && forcesOrAmends(command, call.cwd ?? cwd)) {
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

	// End-review marks belong to one conversation: they go away when another one starts (/new, /resume), and stay on /reload and /fork, which go on with it.
	pi.on("session_start", (event) => {
		if (event.reason !== "reload" && event.reason !== "fork") resetEndReviewStore();
	});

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
			if (call.toolName === "bash" && typeof input.command === "string" && forcesOrAmends(input.command, call.cwd ?? ctx.cwd)) {
				return { block: true, reason: `[parallel-gate] ${FORCED_GIT_REASON}` };
			}
			return undefined;
		} catch (e) {
			console.error("[parallel-gate] tool_call failed:", e);
			return undefined;
		}
	});
}
