/**
 * End review state (design docs/specs/2026-12-09-end-review-design.md §4.2-§4.3).
 *
 * Per-worktree "pending" marks shared through globalThis by xiegent-task (records a mark when an
 * implementer changed a worktree, clears it when a later whole-change reviewer passes on the same snapshot) and the xiegent-guard
 * gate (blocks commit, merge, cherry-pick and devops delegation while a mark is open). globalThis
 * keeps the marks across /reload; the gate drops them when any other session starts, and nothing is written to disk.
 * A worktree mark is keyed by the repository's git common dir plus the worktree root; a mark keyed by the
 * common dir alone (an agy adoption, or a mark kept from before marks were per worktree) covers every worktree.
 * A worktree mark also holds a commit elsewhere that may carry its changes (carriedMark).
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
	/** Canonical root of the worktree whose files changed; absent on a mark that covers the whole repository. */
	root?: string;
	/** Repository-relative paths the implementers changed in `root`; absent when they could not be read. */
	paths?: string[];
	/** Worktree roots a repository-wide mark's review snapshots; older in-memory marks may omit it. */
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
	/** Worktree key → path → blob id ("" for a deleted file) of the changes a final review passed there. */
	reviewed: Map<string, Map<string, string>>;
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
		if (!(s.reviewed instanceof Map)) s.reviewed = new Map();
		return s;
	}
	const fresh: EndReviewStore = { pending: new Map(), tasks: new Map(), reviewed: new Map() };
	g[END_REVIEW_KEY] = fresh;
	return fresh;
}

/** Drops every mark and task record: the gate calls it when a new session starts. */
export function resetEndReviewStore(): void {
	const s = endReviewStore();
	s.pending.clear();
	s.tasks.clear();
	s.reviewed.clear();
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

const worktreeKey = (repo: RepoId): string => `${repo.key}\0${canon(repo.top)}`;

/** Every open mark of the repository: its worktree marks and its repository-wide mark, in insertion order. */
function repoMarks(repo: RepoId): [string, EndReviewPending][] {
	return [...endReviewStore().pending].filter(([k]) => k === repo.key || k.startsWith(`${repo.key}\0`));
}

/**
 * Opens or extends a mark (§4.2 rows 1, 2 and 4): the mark of the worktree `repo.top` for an implementer,
 * the repository-wide mark for an adopted agy ref, which lives in refs every worktree shares.
 */
export function markPending(repo: RepoId, info: { at: number; taskId: string; agyRef?: string; paths?: string[] }): void {
	const s = endReviewStore();
	const key = info.agyRef ? repo.key : worktreeKey(repo);
	const cur = s.pending.get(key);
	// Replace rather than mutate: a concurrent mark, even in the same millisecond,
	// must invalidate the snapshot held by an in-flight final reviewer.
	s.pending.set(key, {
		since: Math.max(cur?.since ?? info.at, info.at),
		taskIds: [...new Set([...(cur?.taskIds ?? []), info.taskId])],
		agyRefs: [...new Set([...(cur?.agyRefs ?? []), ...(info.agyRef ? [info.agyRef] : [])])],
		...(info.agyRef
			? { worktreeRoots: [...new Set([...(cur?.worktreeRoots ?? (cur ? [cur.label] : [])), canon(repo.top)])] }
			: { root: canon(repo.top), ...(info.paths && (!cur || cur.paths) ? { paths: [...new Set([...(cur?.paths ?? []), ...info.paths])] } : {}) }),
		label: cur?.label ?? repo.top,
	});
}

/** Clear only the exact pending mark captured for an unchanged whole-change review. */
export function clearOnReviewerPass(repo: RepoId, expected: EndReviewPending, reviewerStartedAt: number): boolean {
	const found = repoMarks(repo).find(([, entry]) => entry === expected);
	if (!found || !(reviewerStartedAt > expected.since)) return false;
	endReviewStore().pending.delete(found[0]);
	return true;
}

/** The mark a commit in the worktree `repo.top` answers to: its own mark, else the repository-wide one. */
export function pendingFor(repo: RepoId): EndReviewPending | undefined {
	const s = endReviewStore();
	return s.pending.get(worktreeKey(repo)) ?? s.pending.get(repo.key);
}

/** True for the mark of the worktree `repo.top` itself. */
export const isOwnMark = (repo: RepoId, mark: EndReviewPending): boolean => mark.root !== undefined && mark.root === canon(repo.top);

/** Remembers what a passed final review saw in the worktree `repo.top`: path → blob id, "" for a deleted file. */
export function recordReviewed(repo: RepoId, files: Map<string, string>): void {
	const { reviewed } = endReviewStore();
	const key = worktreeKey(repo);
	reviewed.set(key, new Map([...(reviewed.get(key) ?? []), ...files]));
}

/** The files among `changed` that do not hold what a final review of this worktree passed. */
function unreviewed(repo: RepoId, changed: string[], run: GitRunSync): string[] {
	const passed = endReviewStore().reviewed.get(worktreeKey(repo));
	if (!passed) return changed;
	const now = new Map<string, string>();
	const files: string[] = [];
	for (const p of changed) {
		const stat = fs.lstatSync(path.join(repo.top, p), { throwIfNoEntry: false });
		if (!stat) now.set(p, "");
		else if (stat.isFile() && passed.get(p)) files.push(p);
	}
	for (let i = 0; i < files.length; i += 100) {
		const part = files.slice(i, i + 100);
		const ids = run(repo.top, ["hash-object", "--", ...part]).split(/\r?\n/);
		part.forEach((p, k) => now.set(p, ids[k]));
	}
	return changed.filter((p) => !passed.has(p) || now.get(p) !== passed.get(p));
}

/**
 * Another worktree's mark that a commit here would slip past: this worktree holds a change to a file the implementers changed
 * there (copied, stashed, applied: the way does not matter), and no final review of this worktree passed it. A file moved to
 * another path on the way is not seen. When git cannot say what the worktree holds, any mark of the repository counts.
 */
function carriedMark(repo: RepoId, run: GitRunSync): EndReviewPending | undefined {
	const marks = repoMarks(repo).map(([, mark]) => ({ mark, paths: mark.paths && new Set(mark.paths) }));
	if (!marks.length) return undefined;
	try {
		const status = run(repo.top, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
		const changed = status.split("\0").filter(Boolean).map((entry) => entry.slice(3));
		const open = unreviewed(repo, changed.filter((p) => marks.some(({ paths }) => !paths || paths.has(p))), run);
		return marks.find(({ paths }) => open.some((p) => !paths || paths.has(p)))?.mark;
	} catch {
		return marks[0].mark;
	}
}

/**
 * The marks a final review started in the worktree `repo.top` covers: its own mark and the repository-wide one,
 * or every mark of the repository when the worktree has none of its own.
 */
export function reviewMarks(repo: RepoId): EndReviewPending[] {
	const s = endReviewStore();
	const own = s.pending.get(worktreeKey(repo));
	if (!own) return repoMarks(repo).map(([, entry]) => entry);
	const wide = s.pending.get(repo.key);
	return wide ? [own, wide] : [own];
}

/**
 * The gate's decision for one target (§4.3): the mark that blocks it, or undefined. A commit carries only its
 * own worktree, so `commit` asks for that worktree's mark, the repository-wide one, or one whose changes this
 * worktree holds unreviewed. Anything else (merge, cherry-pick, devops hand-off) can carry work between worktrees:
 * any mark of the repository blocks it. When the target repository is unknown, any open mark blocks.
 */
export function blockingPending(repo: RepoId | undefined, commit = false, run: GitRunSync = defaultRun): EndReviewPending | undefined {
	const s = endReviewStore();
	if (repo) return commit ? (pendingFor(repo) ?? carriedMark(repo, run)) : repoMarks(repo)[0]?.[1];
	for (const entry of s.pending.values()) return entry;
	return undefined;
}

/** The gate's block reason (§4.3), in English like the other model-facing gate texts. `carriedInto`: the worktree that holds the changes of another one (carriedMark). */
export function endReviewBlockReason(entry: EndReviewPending, carriedInto?: string): string {
	const refs = entry.agyRefs.length ? ` (include pending agy refs: ${entry.agyRefs.join(", ")})` : "";
	return (
		`[end-review] ${entry.label} has implementer changes with no final review since ${new Date(entry.since).toISOString()} ` +
		`(tasks: ${entry.taskIds.join(", ")}). Run one reviewer task over the whole diff${refs}, using final_review: true, then commit. ` +
		(carriedInto ? `${carriedInto} holds changes to the same files: start that review with cwd ${carriedInto}. ` : "") +
		"XIEGENT_END_REVIEW=off disables this gate."
	);
}

/** The line appended to the completion notice of an implementer that opened or extended a mark (§4.4). */
export function endReviewPendingNote(entry: EndReviewPending): string {
	return `end-review: pending for ${entry.label} — when all implementation is done, run one reviewer with final_review: true over the whole diff before committing.`;
}
