import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { redactText } from "../shared/redact.ts";
import { isProtectedPath } from "../xiegent-guard/design-gate/gate.ts";
import { isSecretPath } from "../xiegent-memory/secret-paths.ts";
import { ADOPT_IDENTITY, applyAgyReviewChanges, checkAfterAgy, reportPaths, runControlledGit, snapshotForAgy, validAgyTaskId, type ReviewApplyOptions, type ReviewApplyResult, type RunGit } from "./agy-acceptance.ts";
import { isAgyModel, runAgyChild, type AgyRunOpts } from "./agy-child.ts";
import { prepareAgyClone } from "./agy-clone.ts";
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
	const lines = [r.ok ? (r.paths.length ? `agy 리뷰 수정 반영: 리뷰 worktree에 커밋 없이 ${r.paths.length}개 파일을 반영했다.` : "agy 리뷰 수정 없음: 반영할 변경이 없다.") : (r.reason === "rollback incomplete" ? `agy 리뷰 수정 복구 실패: ${r.reason}` : `agy 리뷰 수정 반영 0건: ${r.reason}`)];
	if (r.paths?.length) lines.push(`${r.ok ? "변경 파일" : "관련 경로"}: ${reportPaths(r.paths.map(p => redactText(p)))}`);
	lines.push(`격리 사본 정리: ${cleanup}`);
	return redactText(lines.join("\n"));
}

export async function runAgyReviewerFix(spec: ChildSpec, state: ChildState, maxConcurrent: number, signal: AbortSignal | undefined, onChange: () => void, opts: AgyRunOpts | undefined, target: Target, runReadOnly: (reason: string) => Promise<ChildState>, runAgy = runAgyChild): Promise<ChildState> {
	let clone: Extract<Awaited<ReturnType<typeof prepareAgyClone>>, { ok: true }> | undefined;
	let snap: Awaited<ReturnType<typeof snapshotForAgy>>, startTree: string;
	try {
		const base = await makeReviewBase(target);
		startTree = base.startTree;
		try {
			const made = await prepareAgyClone({ ...target, source: target.top, baseOid: base.baseOid, fetchRef: base.fetchRef });
			if (!made.ok) throw new Error(made.reason);
			clone = made;
		} finally { await base.release(); }
		snap = await snapshotForAgy({ cloneDir: clone.dir, sourceRepo: target.top, runGit: target.runGit });
		if (snap.baseOid !== base.baseOid || snap.gitPaths.size) throw new Error("clone differs from review base");
	} catch (e) {
		clone?.release();
		return runReadOnly(message(e) + (clone ? `\n격리 사본 정리: ${clone.cleanupCommand}` : ""));
	}
	try {
		const info = { repoRoot: target.top, path: clone.dir };
		const turn: ChildState = { ...state, items: [...state.items] };
		await runAgy({ ...spec, prompt: remapText(spec.prompt, info), systemPrompt: remapText(spec.systemPrompt, info) }, turn, maxConcurrent, signal, () => {
			if (turn.status === "completed" || turn.status === "error") return;
			Object.assign(state, turn, { items: [...turn.items] }); onChange();
		}, { ...opts, write: { cloneDir: clone.dir } });
		let report: string;
		if (turn.status === "completed") {
			let result: ReviewApplyResult;
			try {
				const check = await checkAfterAgy(snap, { scope: { kind: "repo", denied: reviewerDeniedPath }, runGit: target.runGit });
				result = !check.ok ? check : check.changed.length ? await applyAgyReviewChanges(snap, check, { ...target, startTree }) : { ok: true, paths: [] };
			} catch (e) { result = { ok: false, reason: message(e) }; }
			if (!result.ok) turn.reviewFixDiscarded = true;
			report = agyReviewFixReport(result, clone.cleanupCommand);
		} else {
			report = redactText(`agy 변경 인수 0건: 쓰기 턴이 성공하지 않음\n격리 사본 정리: ${clone.cleanupCommand}`);
		}
		Object.assign(state, turn, { output: `${turn.output}\n\n${report}` });
		state.items.push({ type: "text", text: report });
		onChange();
		return state;
	} finally { clone.release(); }
}
