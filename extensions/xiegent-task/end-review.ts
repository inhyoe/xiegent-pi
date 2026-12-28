/** A whole-change review binds a passing report to a known, unchanged repository snapshot. */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isOwnMark, resolveRepo, reviewMarks, type EndReviewPending, type RepoId } from "../shared/end-review-state.ts";
import { runControlledGit, validAgyTaskId } from "./agy-acceptance.ts";
import { computeTreeFingerprint } from "./auto-review.ts";
import type { ChildState, DisplayItem } from "./child-run.ts";

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const AGY_REF_PREFIX = "refs/xiegent/agy/";
const REPORT_LABEL = "Reviewed change snapshot:";

interface ReviewSnapshot {
	/** `head` is the diff base: the HEAD commit, or the empty tree for an unborn branch. */
	worktrees: { root: string; head: string; stage: string; tree: string }[];
	refs: { ref: string; parent: string; commit: string }[];
}

export interface EndReviewScope {
	repo: RepoId;
	/** The marks this review covers (reviewMarks), each cleared on its own when its worktrees are unchanged. */
	marks: EndReviewPending[];
	value: ReviewSnapshot;
	id: string;
	instructions: string;
}

async function oid(cwd: string, revision: string): Promise<string> {
	try {
		return (await runControlledGit(cwd, ["rev-parse", "--verify", revision])).trim();
	} catch {
		return "";
	}
}

async function reviewBase(cwd: string): Promise<string> {
	try {
		// An exact lookup avoids treating a tag or branch named HEAD as the actual HEAD ref.
		const hasHead = await runControlledGit(cwd, ["show-ref", "--verify", "--quiet", "HEAD"]).then(() => true, (error: unknown) => {
			if (error instanceof Error && "code" in error && error.code === 1) return false;
			throw error;
		});
		if (hasHead) {
			const head = (await runControlledGit(cwd, ["show-ref", "--verify", "--hash", "HEAD"])).trim();
			return OID.test(head) && await oid(cwd, head + "^{commit}") === head ? head : "";
		}
		const ref = (await runControlledGit(cwd, ["symbolic-ref", "--quiet", "--no-recurse", "HEAD"])).replace(/\r?\n$/, "");
		if (!ref.startsWith("refs/heads/")) return "";
		await runControlledGit(cwd, ["check-ref-format", ref]);
		const missing = await runControlledGit(cwd, ["show-ref", "--exists", ref]).then(() => false, (error: unknown) =>
			error instanceof Error && "code" in error && error.code === 2);
		if (!missing) return "";
		const format = (await runControlledGit(cwd, ["rev-parse", "--show-object-format"])).trim();
		// Git recognizes its empty tree even when that object has not been written.
		return format === "sha1" || format === "sha256" ? createHash(format).update("tree 0\0").digest("hex") : "";
	} catch {
		return "";
	}
}

/**
 * The worktrees one mark's review is bound to: its own when the review runs there, else also the reviewer's, which may hold
 * the same changes and is where they get committed. A repository-wide mark names each worktree it recorded.
 */
const markRoots = (repo: RepoId, mark: EndReviewPending): string[] =>
	isOwnMark(repo, mark) ? [repo.top] : [repo.top, ...(mark.root !== undefined ? [mark.root] : (mark.worktreeRoots ?? [mark.label]))];

async function snapshot(repo: RepoId, marks: EndReviewPending[]): Promise<ReviewSnapshot> {
	const roots = [...new Set(marks.flatMap((mark) => markRoots(repo, mark)))].sort();
	const worktrees = await Promise.all(roots.map(async (root) => {
		const current = resolveRepo(root);
		if (!current) throw new Error("worktree root no longer resolves");
		if (current.key !== repo.key) throw new Error("worktree no longer belongs to the pending repository");
		const [head, stage, tree] = await Promise.all([
			reviewBase(root),
			computeTreeFingerprint(root, 15_000, { quiet: true, stagedOnly: true }),
			computeTreeFingerprint(root, 15_000, { quiet: true }),
		]);
		if (!OID.test(head)) throw new Error("worktree HEAD could not be resolved");
		if (!OID.test(stage)) throw new Error("staged Git tree could not be fingerprinted");
		if (!OID.test(tree)) throw new Error("working Git tree could not be fingerprinted");
		return { root, head, stage, tree };
	}));
	const refs = await Promise.all([...new Set(marks.flatMap((mark) => mark.agyRefs))].sort().map(async (ref) => {
		if (!ref.startsWith(AGY_REF_PREFIX) || !validAgyTaskId(ref.slice(AGY_REF_PREFIX.length))) throw new Error("unexpected adopted ref");
		const commit = await oid(repo.top, ref + "^{commit}");
		if (!OID.test(commit)) throw new Error("adopted commit unavailable");
		const parent = await oid(repo.top, commit + "^");
		if (!OID.test(parent)) throw new Error("adopted commit base unavailable");
		return { ref, commit, parent };
	}));
	return { worktrees, refs };
}

const snapshotId = (value: ReviewSnapshot): string =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");

function scopeInstructions(id: string, value: ReviewSnapshot): string {
	// IDs, not mutable checkout locations, make these ranges readable from any
	// linked worktree through the ordinary current-repository Git allowlist.
	const ranges = new Set<string>();
	const diff = "git diff --no-ext-diff --no-textconv ";
	for (const { head, stage, tree } of value.worktrees) {
		ranges.add(diff + head + " " + tree);
		if (stage !== tree) ranges.add(diff + head + " " + stage);
	}
	for (const { parent, commit } of value.refs) ranges.add(diff + parent + " " + commit);
	return [
		"<end_review_scope>",
		"Whole-change final review of the pending implementation, read-only. Use below pinned Git ranges in this repository; the scope is not a spec, plan, or file subset.",
		"Inspect all these ranges before returning PASS, including staged differences when listed. If a range is unavailable, explain and do not pass.",
		...ranges,
		"Keep PASS or FAIL on the first line. Only after checking all ranges, include this separate line in your PASS report:",
		REPORT_LABEL + " " + id,
		"This report does not authorize a commit, merge, push or deployment.",
		"</end_review_scope>",
	].join("\n");
}

type PrepareEndReviewResult =
	| { kind: "ready"; scope: EndReviewScope }
	| { kind: "no-mark"; repo: RepoId }
	| { kind: "not-in-repo" }
	| { kind: "snapshot-error"; reason: string }
	| { kind: "mark-changed" };

export async function prepareEndReview(cwd: string): Promise<PrepareEndReviewResult> {
	const repo = resolveRepo(cwd);
	if (!repo) return { kind: "not-in-repo" };
	const marks = reviewMarks(repo);
	if (!marks.length) return { kind: "no-mark", repo };
	try {
		const value = await snapshot(repo, marks);
		const now = reviewMarks(repo);
		if (now.length !== marks.length || now.some((mark, i) => mark !== marks[i])) return { kind: "mark-changed" };
		const id = snapshotId(value);
		return { kind: "ready", scope: { repo, marks, value, id, instructions: scopeInstructions(id, value) } };
	} catch (error) {
		return { kind: "snapshot-error", reason: error instanceof Error ? error.message : "Git snapshot unavailable" };
	}
}

export function reportsWholeChange(scope: EndReviewScope, report: string): boolean {
	return report.split(/\r?\n/).some((line) => line.trim() === REPORT_LABEL + " " + scope.id);
}

/** Path → blob id ("" for a deleted file) of everything one snapshotted worktree changed from its diff base. */
async function changedBlobs({ root, head, tree }: ReviewSnapshot["worktrees"][number]): Promise<Map<string, string>> {
	const raw = (await runControlledGit(root, ["diff", "--no-ext-diff", "--raw", "-z", "--no-abbrev", "--no-renames", head, tree])).split("\0");
	const files = new Map<string, string>();
	// Pairs of ":<old mode> <new mode> <old id> <new id> <status>" and the path.
	for (let i = 0; i + 1 < raw.length; i += 2) {
		const [, , , id, status] = raw[i].split(" ");
		files.set(raw[i + 1], status === "D" ? "" : id);
	}
	return files;
}

/**
 * What a passing report settles: the covered marks whose worktrees and agy refs are unchanged since the review's
 * snapshot, and the changes it saw in each unchanged worktree. A change in one covered worktree keeps only the marks
 * bound to it; the caller clears the rest with clearOnReviewerPass, which also refuses a mark replaced meanwhile.
 */
export async function passedReview(scope: EndReviewScope, cwd: string): Promise<{ marks: EndReviewPending[]; worktrees: { root: string; files: Map<string, string> }[] }> {
	const repo = resolveRepo(cwd);
	if (!repo || repo.key !== scope.repo.key || repo.top !== scope.repo.top) return { marks: [], worktrees: [] };
	try {
		const value = await snapshot(repo, scope.marks);
		const same = <T>(list: (v: ReviewSnapshot) => T[], pick: (x: T) => boolean): boolean =>
			JSON.stringify(list(value).find(pick)) === JSON.stringify(list(scope.value).find(pick));
		const marks = scope.marks.filter((mark) =>
			markRoots(repo, mark).every((root) => same((v) => v.worktrees, (w) => w.root === root)) &&
			mark.agyRefs.every((ref) => same((v) => v.refs, (r) => r.ref === ref)));
		const unchanged = value.worktrees.filter(({ root }) => same((v) => v.worktrees, (w) => w.root === root));
		return { marks, worktrees: await Promise.all(unchanged.map(async (w) => ({ root: w.root, files: await changedBlobs(w) }))) };
	} catch {
		return { marks: [], worktrees: [] };
	}
}

/** A worktree's tree fingerprint and HEAD when an implementer started; "unknown" or "" when unreadable. */
interface WorktreeAtStart {
	tree: string;
	head: string;
}

/**
 * What an implementer's end is compared with: every worktree of its repository at its start, and the places
 * its tool calls named. `seen` is undefined, or `seen.items` is not the child's list any more, when some call
 * may have been missed; then every worktree counts as named.
 */
export interface ImplementerStart {
	cwd: string;
	gitWrite: boolean;
	/** Canonical worktree root → its state at the start. */
	worktrees: Map<string, WorktreeAtStart>;
	seen?: { items: DisplayItem[]; count: number; written: string[]; named: Set<string> };
}

type Fingerprint = (cwd: string) => Promise<string>;
const known = (fp: string | undefined): fp is string => !!fp && fp !== "unknown";
const canon = (p: string): string => {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return path.resolve(p);
	}
};

async function worktreeState(root: string, fingerprint: Fingerprint): Promise<WorktreeAtStart> {
	const [tree, head] = await Promise.all([fingerprint(root), oid(root, "HEAD^{commit}")]);
	return { tree, head };
}

/** Every worktree of the repository at `cwd` (its own first), read before the implementer spawns. */
export async function captureImplementerStart(cwd: string, gitWrite: boolean, fingerprint: Fingerprint): Promise<ImplementerStart> {
	const start: ImplementerStart = { cwd, gitWrite, worktrees: new Map() };
	const repo = resolveRepo(cwd);
	if (!repo) return start;
	let roots = [repo.top];
	try {
		const list = (await runControlledGit(repo.top, ["worktree", "list", "--porcelain", "-z"])).split("\0\0").map((block) => block.split("\0"));
		// A prunable worktree has no directory and a bare entry no work tree: neither can be changed or committed in.
		const listed = list.filter((b) => b[0]?.startsWith("worktree ") && !b.some((l) => l === "bare" || l.startsWith("prunable"))).map((b) => b[0].slice(9));
		roots = [...new Set([repo.top, ...listed])];
	} catch { /* only the cwd's worktree is known */ }
	await Promise.all(roots.map(async (root) => start.worktrees.set(canon(root), await worktreeState(root, fingerprint))));
	return start;
}

const stringsOf = (v: unknown): string[] =>
	typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(stringsOf) : [];

/**
 * Records what every tool call of the child names. state.items keeps only the latest calls for display, so the
 * calls are taken as child-run pushes them. Edit and write paths count wherever they are; any other argument
 * counts when it names a worktree of the repository by its path or by the name of its folder (`cd .. && cd wt-b`).
 * Naming alone marks nothing: the worktree must also have changed during the run.
 */
export function watchToolCalls(start: ImplementerStart, items: DisplayItem[]): void {
	const seen = { items, count: 0, written: [] as string[], named: new Set<string>() };
	// The folder name is the end of every spelling: absolute, `~`, `$HOME`, relative, through a link to a parent, or typed after a cd.
	const names = [...start.worktrees.keys()].map((root) => ({ root, name: new RegExp(`(?<![\\w.-])${path.basename(root).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\w.-])`, "i") }));
	const push = items.push.bind(items);
	Object.defineProperty(items, "push", {
		configurable: true,
		writable: true,
		value: (...added: DisplayItem[]): number => {
			for (const item of added) {
				if (item.type !== "tool") continue;
				seen.count++;
				const target = item.args.path ?? item.args.file_path;
				if ((item.name === "edit" || item.name === "write") && typeof target === "string") seen.written.push(target);
				const text = stringsOf(item.args).join("\n");
				for (const { root, name } of names) if (!seen.named.has(root) && name.test(text)) seen.named.add(root);
			}
			return push(...added);
		},
	});
	start.seen = seen;
}

/** The absolute path a tool call means by `file`. */
const fromCwd = (cwd: string, file: string): string => path.resolve(cwd, file.replace(/^~(?=$|[\\/])/, os.homedir()));

/** The repository whose work tree holds `file`, read from its nearest existing folder. */
function repoHolding(cwd: string, file: string): RepoId | undefined {
	let dir = fromCwd(cwd, file);
	while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
	if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
	return resolveRepo(dir);
}

async function gitNames(cwd: string, from: string, to: string): Promise<Set<string>> {
	return new Set((await runControlledGit(cwd, ["diff", "--no-ext-diff", "--name-only", "-z", "--no-renames", from, to])).split("\0").filter(Boolean));
}

/**
 * True when every path the work tree changed during the run is what commits by someone else brought in:
 * HEAD moved, the path now equals the new HEAD, and the new commits changed it. A path the child edited or wrote
 * itself (`written`), a change on top of such a path, or any path the commits do not explain, is the child's.
 */
async function explainedByHead(root: string, before: WorktreeAtStart, after: WorktreeAtStart, changed: string[], written: Set<string>): Promise<boolean> {
	try {
		const [dirty, moved] = await Promise.all([gitNames(root, after.head, after.tree), gitNames(root, before.head, after.head)]);
		return changed.every((p) => !dirty.has(p) && moved.has(p) && !written.has(p));
	} catch {
		return false;
	}
}

/**
 * The worktrees an implementer changed (§4.2), each with its changed paths when git can tell them: its cwd's, every
 * one holding a path it edited or wrote, every worktree its other calls named (all of them when a call may have been
 * missed), each when its tree differs from the start or either state is unreadable. A difference that commits by
 * someone else explain is not the child's, unless the child itself may commit (gitWrite). A string start is the cwd's
 * tree fingerprint alone, taken before /reload by code that compared nothing else: it keeps that comparison.
 */
export async function changedWorktrees(given: ImplementerStart | string, state: ChildState, fingerprint: Fingerprint): Promise<{ repo: RepoId; paths?: string[] }[]> {
	const cwdRepo = resolveRepo(typeof given === "string" ? state.cwd : given.cwd);
	const start: ImplementerStart = typeof given !== "string" ? given
		: { cwd: state.cwd, gitWrite: true, worktrees: new Map(cwdRepo ? [[canon(cwdRepo.top), { tree: given, head: "" }]] : []) };
	const found = new Map<string, RepoId>();
	const add = (repo: RepoId | undefined): void => {
		if (repo) found.set(canon(repo.top), repo);
	};
	add(cwdRepo);
	const seen = start.seen;
	const complete = !!seen && seen.items === state.items && seen.count >= state.usage.toolCalls;
	for (const root of complete ? seen.named : start.worktrees.keys()) add(resolveRepo(root));
	for (const file of complete ? seen.written : []) add(repoHolding(start.cwd, file));
	const written = (seen?.written ?? []).map((file) => canon(fromCwd(start.cwd, file)));
	const changed = await Promise.all([...found].map(async ([root, repo]) => {
		const before = start.worktrees.get(root);
		const after = await worktreeState(repo.top, fingerprint);
		if (!before || !known(before.tree) || !known(after.tree)) return { repo }; // an unreadable state is marked: the safe side
		if (before.tree === after.tree) return undefined;
		const paths = await gitNames(repo.top, before.tree, after.tree).then((names) => [...names], () => undefined);
		if (!paths || start.gitWrite || !before.head || !after.head || before.head === after.head) return { repo, paths };
		const own = new Set(written.map((file) => path.relative(root, file).split(path.sep).join("/")));
		return (await explainedByHead(repo.top, before, after, paths, own)) ? undefined : { repo, paths };
	}));
	return changed.filter((entry) => entry !== undefined);
}
