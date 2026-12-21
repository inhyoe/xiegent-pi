/** A whole-change review binds a passing report to a known, unchanged repository snapshot. */
import { createHash } from "node:crypto";
import { pendingFor, resolveRepo, type EndReviewPending, type RepoId } from "../shared/end-review-state.ts";
import { runControlledGit, validAgyTaskId } from "./agy-acceptance.ts";
import { computeTreeFingerprint } from "./auto-review.ts";

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const AGY_REF_PREFIX = "refs/xiegent/agy/";
const REPORT_LABEL = "Reviewed change snapshot:";

interface ReviewSnapshot {
	worktrees: { root: string; head: string; stage: string; tree: string }[];
	refs: { ref: string; parent: string; commit: string }[];
}

export interface EndReviewScope {
	repo: RepoId;
	mark: EndReviewPending;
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

async function snapshot(repo: RepoId, mark: EndReviewPending): Promise<ReviewSnapshot> {
	const roots = [...new Set([repo.top, ...(mark.worktreeRoots ?? [mark.label])])].sort();
	const worktrees = await Promise.all(roots.map(async (root) => {
		const current = resolveRepo(root);
		if (!current) throw new Error("worktree root no longer resolves");
		if (current.key !== repo.key) throw new Error("worktree no longer belongs to the pending repository");
		const [head, stage, tree] = await Promise.all([
			oid(root, "HEAD^{commit}"),
			computeTreeFingerprint(root, 15_000, { quiet: true, stagedOnly: true }),
			computeTreeFingerprint(root, 15_000, { quiet: true }),
		]);
		if (!OID.test(head)) throw new Error("worktree HEAD could not be resolved");
		if (!OID.test(stage)) throw new Error("staged Git tree could not be fingerprinted");
		if (!OID.test(tree)) throw new Error("working Git tree could not be fingerprinted");
		return { root, head, stage, tree };
	}));
	const refs = await Promise.all([...mark.agyRefs].sort().map(async (ref) => {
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
	const mark = pendingFor(repo);
	if (!mark) return { kind: "no-mark", repo };
	try {
		const value = await snapshot(repo, mark);
		if (pendingFor(repo) !== mark) return { kind: "mark-changed" };
		const id = snapshotId(value);
		return { kind: "ready", scope: { repo, mark, id, instructions: scopeInstructions(id, value) } };
	} catch (error) {
		return { kind: "snapshot-error", reason: error instanceof Error ? error.message : "Git snapshot unavailable" };
	}
}

export function reportsWholeChange(scope: EndReviewScope, report: string): boolean {
	return report.split(/\r?\n/).some((line) => line.trim() === REPORT_LABEL + " " + scope.id);
}

export async function sameEndReviewSnapshot(scope: EndReviewScope, cwd: string): Promise<boolean> {
	const repo = resolveRepo(cwd);
	if (!repo || repo.key !== scope.repo.key || repo.top !== scope.repo.top || pendingFor(repo) !== scope.mark) return false;
	try {
		const value = await snapshot(repo, scope.mark);
		return snapshotId(value) === scope.id && pendingFor(repo) === scope.mark;
	} catch {
		return false;
	}
}
