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
	return (await runControlledGit(cwd, ["rev-parse", "--verify", revision])).trim();
}

async function snapshot(repo: RepoId, mark: EndReviewPending): Promise<ReviewSnapshot | undefined> {
	try {
		const roots = [...new Set([repo.top, ...(mark.worktreeRoots ?? [mark.label])])].sort();
		const worktrees = await Promise.all(roots.map(async (root) => {
			if (resolveRepo(root)?.key !== repo.key) throw new Error("worktree no longer belongs to the pending repository");
			const [head, stage, tree] = await Promise.all([
				oid(root, "HEAD^{commit}"),
				computeTreeFingerprint(root, 15_000, { quiet: true, stagedOnly: true }),
				computeTreeFingerprint(root, 15_000, { quiet: true }),
			]);
			if (![head, stage, tree].every((value) => OID.test(value))) throw new Error("worktree snapshot unavailable");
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
	} catch {
		return undefined;
	}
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

export async function prepareEndReview(cwd: string): Promise<EndReviewScope | undefined> {
	const repo = resolveRepo(cwd);
	const mark = repo && pendingFor(repo);
	if (!repo || !mark) return undefined;
	const value = await snapshot(repo, mark);
	if (!value || pendingFor(repo) !== mark) return undefined;
	const id = snapshotId(value);
	return { repo, mark, id, instructions: scopeInstructions(id, value) };
}

export function reportsWholeChange(scope: EndReviewScope, report: string): boolean {
	return report.split(/\r?\n/).some((line) => line.trim() === REPORT_LABEL + " " + scope.id);
}

export async function sameEndReviewSnapshot(scope: EndReviewScope, cwd: string): Promise<boolean> {
	const repo = resolveRepo(cwd);
	if (!repo || repo.key !== scope.repo.key || repo.top !== scope.repo.top || pendingFor(repo) !== scope.mark) return false;
	const value = await snapshot(repo, scope.mark);
	return !!value && snapshotId(value) === scope.id && pendingFor(repo) === scope.mark;
}
