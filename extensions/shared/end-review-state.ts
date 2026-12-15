/**
 * End review state (design docs/specs/2026-12-09-end-review-design.md §4.2-§4.3).
 *
 * Per-repository "pending" marks shared through globalThis by xiegent-task (records a mark when an
 * implementer changed a repository, clears it when a later whole-change reviewer passes on the same snapshot) and the xiegent-guard
 * gate (blocks commit, merge, cherry-pick and devops delegation while a mark is open). globalThis
 * keeps the marks across /reload; nothing is written to disk, so a new session starts empty.
 * A mark is keyed by the repository's git common dir, so every worktree of one repository shares it.
 * No pi imports.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isOff } from "./flags.ts";

export const END_REVIEW_KEY = Symbol.for("xiegent.end-review.v1");

/** One repository's open mark. */
export interface EndReviewPending {
	/** Time (ms) of the latest implementer completion or agy adoption that set or extended the mark. */
	since: number;
	/** Task ids that changed the repository since the last passing review, oldest first. */
	taskIds: string[];
	/** agy refs (`refs/xiegent/agy/<id>`) adopted since the last passing review, oldest first. */
	agyRefs: string[];
	/** Linked worktree roots that contributed pending changes; older in-memory marks may omit it. */
	worktreeRoots?: string[];
	/** Repository top-level path, shown in messages. */
	label: string;
}

/** A repository as the marks see it: `key` is the canonical common dir, `top` the top-level path. */
export interface RepoId {
	key: string;
	top: string;
}

/** Runs `git -C cwd ...args` and returns stdout; throws on any failure. The test seam. */
export type GitRunSync = (cwd: string, args: string[]) => string;

/** What the gate needs to judge a `task_send` (§4.3-3): the task's target (e.g. `agent:devops`) and cwd. */
export interface EndReviewTaskInfo {
	target: string;
	cwd: string;
}

interface EndReviewStore {
	pending: Map<string, EndReviewPending>;
	tasks: Map<string, EndReviewTaskInfo>;
}

const defaultRun: GitRunSync = (cwd, args) =>
	execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });

/** On unless `XIEGENT_END_REVIEW` is off; off disables both the marks and the gate (§4.3). */
export function isEndReviewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isOff("XIEGENT_END_REVIEW", env);
}

/** The shared store, created on first use. */
export function endReviewStore(): EndReviewStore {
	const g = globalThis as Record<symbol, unknown>;
	const s = g[END_REVIEW_KEY] as EndReviewStore | undefined;
	if (s && s.pending instanceof Map) {
		if (!(s.tasks instanceof Map)) s.tasks = new Map();
		return s;
	}
	const fresh: EndReviewStore = { pending: new Map(), tasks: new Map() };
	g[END_REVIEW_KEY] = fresh;
	return fresh;
}

/** Test helper: drops every mark. */
export function resetEndReviewStore(): void {
	const s = endReviewStore();
	s.pending.clear();
	s.tasks.clear();
}

/** xiegent-task records every task it starts, so the gate can tell whether a `task_send` reaches a devops task. */
export function rememberTask(taskId: string, info: EndReviewTaskInfo): void {
	endReviewStore().tasks.set(taskId, { target: info.target, cwd: info.cwd });
}

/** The recorded target and cwd of a task, or undefined for an id xiegent-task never recorded. */
export function taskInfoFor(taskId: string): EndReviewTaskInfo | undefined {
	return endReviewStore().tasks.get(taskId);
}

function canon(p: string): string {
	let r: string;
	try {
		r = fs.realpathSync.native(p);
	} catch {
		r = path.resolve(p);
	}
	return process.platform === "win32" ? r.replace(/\\/g, "/").toLowerCase() : r;
}

/**
 * The repository `cwd` belongs to, or undefined when `cwd` is not inside a work tree (§4.2: then no
 * mark is made, so no mark can exist that no reviewer could clear).
 */
export function resolveRepo(cwd: string, run: GitRunSync = defaultRun): RepoId | undefined {
	try {
		const lines = run(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"])
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter(Boolean);
		if (lines.length < 2) return undefined;
		return { key: canon(lines[0]), top: path.resolve(lines[1]) };
	} catch {
		return undefined;
	}
}

/** Opens or extends the mark of `repo` (§4.2 rows 1, 2 and 4). */
export function markPending(repo: RepoId, info: { at: number; taskId: string; agyRef?: string }): void {
	const s = endReviewStore();
	const cur = s.pending.get(repo.key);
	// Replace rather than mutate: a concurrent mark, even in the same millisecond,
	// must invalidate the snapshot held by an in-flight final reviewer.
	s.pending.set(repo.key, {
		since: Math.max(cur?.since ?? info.at, info.at),
		taskIds: [...new Set([...(cur?.taskIds ?? []), info.taskId])],
		agyRefs: [...new Set([...(cur?.agyRefs ?? []), ...(info.agyRef ? [info.agyRef] : [])])],
		worktreeRoots: [...new Set([...(cur?.worktreeRoots ?? (cur ? [cur.label] : [])), canon(repo.top)])],
		label: cur?.label ?? repo.top,
	});
}

/** Clear only the exact pending mark captured for an unchanged whole-change review. */
export function clearOnReviewerPass(repo: RepoId, expected: EndReviewPending, reviewerStartedAt: number): boolean {
	const s = endReviewStore();
	if (s.pending.get(repo.key) !== expected || !(reviewerStartedAt > expected.since)) return false;
	s.pending.delete(repo.key);
	return true;
}

/** The open mark of one repository. */
export function pendingFor(repo: RepoId): EndReviewPending | undefined {
	return endReviewStore().pending.get(repo.key);
}

/**
 * The gate's decision for one target (§4.3): the mark that blocks it, or undefined. When the target
 * repository is unknown, any open mark blocks.
 */
export function blockingPending(repo: RepoId | undefined): EndReviewPending | undefined {
	const s = endReviewStore();
	if (repo) return s.pending.get(repo.key);
	for (const entry of s.pending.values()) return entry;
	return undefined;
}

/** The gate's block reason (§4.3), in English like the other model-facing gate texts. */
export function endReviewBlockReason(entry: EndReviewPending): string {
	const refs = entry.agyRefs.length ? ` (include pending agy refs: ${entry.agyRefs.join(", ")})` : "";
	return (
		`[end-review] ${entry.label} has implementer changes with no final review since ${new Date(entry.since).toISOString()} ` +
		`(tasks: ${entry.taskIds.join(", ")}). Run one reviewer task over the whole diff${refs}, using final_review: true, then commit. ` +
		"XIEGENT_END_REVIEW=off disables this gate."
	);
}

/** The line appended to the completion notice of an implementer that opened or extended a mark (§4.4). */
export function endReviewPendingNote(entry: EndReviewPending): string {
	return `end-review: pending for ${entry.label} — when all implementation is done, run one reviewer with final_review: true over the whole diff before committing.`;
}
