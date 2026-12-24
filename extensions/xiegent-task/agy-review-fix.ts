import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { redactText } from "../shared/redact.ts";
import { isProtectedPath } from "../xiegent-guard/design-gate/gate.ts";
import { isSecretPath } from "../xiegent-memory/secret-paths.ts";
import { ADOPT_IDENTITY, APPLY_LOCK_BUSY, applyAgyReviewChanges, reportPaths, runControlledGit, validAgyTaskId, type ReviewApplyOptions, type ReviewApplyResult, type RunGit } from "./agy-acceptance.ts";
import { isAgyModel, runAgyChild, type AgyRunOpts } from "./agy-child.ts";
import { runAgyCloneRound } from "./agy-clone-round.ts";
import { agyTableIdOf } from "./agy-write-route.ts";
import { computeTreeFingerprint } from "./auto-review.ts";
import { REVIEWER_DENIED_SEGMENTS } from "./child-guards.ts";
import type { ChildSpec, ChildState } from "./child-run.ts";
import { remapText } from "./worktree.ts";

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const namespace = "refs/xiegent/review-base/";
const quietFingerprint = (top: string) => computeTreeFingerprint(top, undefined, { quiet: true });
const message = (e: unknown) => redactText(e instanceof Error ? e.message : String(e));
type Target = Omit<ReviewApplyOptions, "startTree"> & { taskId: string; platform?: string; logRoute?: (line: string) => void };

export function reviewerDeniedPath(rel: string): boolean {
	const lower = rel.toLowerCase();
	return lower.split("/").some(s => REVIEWER_DENIED_SEGMENTS.has(s)) || isProtectedPath(lower) || lower === "extensions/xiegent-guard" || lower.startsWith("extensions/xiegent-guard/") || isSecretPath(rel) !== undefined || lower === ".gitmodules";
}

export function isAgyReviewerFixAttempt(spec: ChildSpec): boolean {
	return spec.target === "agent:reviewer" && spec.reviewFix === true && spec.limitRoute !== undefined && isAgyModel(spec.model);
}

export async function planAgyReviewerFix(opts: { spec: ChildSpec; taskId?: string; models: unknown; allow: readonly string[]; root?: string; runGit?: RunGit }): Promise<{ ok: true; target: Target } | { ok: false; reason: string }> {
	if (!isAgyReviewerFixAttempt(opts.spec) || !agyTableIdOf(opts.models, opts.allow, opts.spec.model ?? "")) return { ok: false, reason: "agy-write-not-enabled" };
	try {
		const top = fs.realpathSync.native((await (opts.runGit ?? runControlledGit)(opts.spec.cwd, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, ""));
		const id = validAgyTaskId(opts.taskId) && opts.taskId.length <= 100 ? opts.taskId : "review";
		return { ok: true, target: { top, taskId: `${id}-rv-${randomBytes(4).toString("hex")}`, root: opts.root, runGit: opts.runGit } };
	} catch (e) { return { ok: false, reason: message(e) }; }
}

export async function makeReviewBase({ top, taskId, runGit = runControlledGit, fingerprint = quietFingerprint, logRoute }: Target) {
	if (!validAgyTaskId(taskId)) throw new Error("invalid task id");
	const remove = async (ref: string, old: string) => {
		try { await runGit(top, ["update-ref", "--no-deref", "-d", ref, old]); }
		catch (e) { logRoute?.(`agy-review-fix: ref cleanup: ${message(e)}`); }
	};
	try {
		const refs = await runGit(top, ["for-each-ref", "--format=%(refname) %(objectname) %(committerdate:unix)", namespace]);
		for (const row of refs.trimEnd().split(/\r?\n/)) {
			const [ref, old, time] = row.split(" ");
			if (ref.startsWith(namespace) && oid.test(old) && /^\d+$/.test(time) && Number(time) * 1000 < Date.now() - 3600_000) await remove(ref, old);
		}
	} catch (e) { logRoute?.(`agy-review-fix: ref cleanup: ${message(e)}`); }
	const startTree = await fingerprint(top);
	if (!oid.test(startTree)) throw new Error("unknown review tree");
	const head = (await runGit(top, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
	if (!oid.test(head)) throw new Error("unknown review HEAD");
	const baseOid = (await runGit(top, [...ADOPT_IDENTITY, "commit-tree", startTree, "-p", head, "-m", "xiegent review base"])).trim();
	if (!oid.test(baseOid)) throw new Error("invalid review base");
	const fetchRef = namespace + taskId;
	await runGit(top, ["update-ref", "--no-deref", fetchRef, baseOid, "0".repeat(baseOid.length)]);
	return { startTree, baseOid, fetchRef, release: () => remove(fetchRef, baseOid) };
}

export function agyReviewFixReport(r: ReviewApplyResult, cleanup: string): string {
	const lines = [r.ok ? (r.paths.length ? `agy review fix applied: applied ${r.paths.length} ${r.paths.length === 1 ? "file" : "files"} to review worktree without committing.` : "no agy review fix: no changes to apply.") : (r.reason === "rollback incomplete" ? `agy review fix rollback failed: ${r.reason}` : `agy review fix applied 0 changes: ${r.reason}`)];
	if (r.paths?.length) lines.push(`${r.ok ? "Changed files" : "Related paths"}: ${reportPaths(r.paths.map(p => redactText(p)))}`);
	if (!r.ok && r.reason === APPLY_LOCK_BUSY) lines.push("That lock file holds the pid of the process that applies a review fix. A crash can leave it behind: delete it only when that process is gone.");
	lines.push(`Clone cleanup: ${cleanup}`);
	return redactText(lines.join("\n"));
}

export async function runAgyReviewerFix(spec: ChildSpec, state: ChildState, maxConcurrent: number, signal: AbortSignal | undefined, onChange: () => void, opts: AgyRunOpts | undefined, target: Target, runReadOnly: (reason: string) => Promise<ChildState>, runAgy = runAgyChild): Promise<ChildState> {
	let base: Awaited<ReturnType<typeof makeReviewBase>>;
	try { base = await makeReviewBase(target); }
	catch (e) { return runReadOnly(message(e)); }
	const result = await runAgyCloneRound({
		kind: "review", source: target.top, taskId: target.taskId, root: target.root, runGit: target.runGit,
		baseOid: base.baseOid, base, state, notify: onChange, denied: reviewerDeniedPath,
		maxConcurrent, signal, childOpts: opts, runAgy,
		spec(dir) {
			const info = { repoRoot: target.top, path: dir };
			return { ...spec, prompt: remapText(spec.prompt, info), systemPrompt: remapText(spec.systemPrompt, info) };
		},
		apply: (snap, check) => applyAgyReviewChanges(snap, check, { ...target, startTree: base.startTree }),
		report: agyReviewFixReport,
	});
	return typeof result === "string" ? runReadOnly(result) : result;
}
