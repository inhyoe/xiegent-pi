import { redactText } from "../shared/redact.ts";
import { checkAfterAgy, snapshotForAgy, type AgySnapshot, type CheckResult, type ReviewApplyResult, type RunGit } from "./agy-acceptance.ts";
import { prepareAgyClone, reopenAgyClone } from "./agy-clone.ts";
import type { AgyRunOpts, runAgyChild } from "./agy-child.ts";
import type { ChildSpec, ChildState } from "./child-run.ts";

type Clone = Extract<Awaited<ReturnType<typeof prepareAgyClone>>, { ok: true }> & { snapshot?: AgySnapshot };
type Round = {
	source: string; taskId: string; root?: string; baseOid: string; runGit?: RunGit;
	state: ChildState; notify(): void;
	spec: ChildSpec | ((dir: string) => ChildSpec); maxConcurrent: number; signal?: AbortSignal;
	childOpts?: AgyRunOpts; runAgy: typeof runAgyChild;
};
type Write = Round & {
	kind: "write"; reopen: boolean; files: readonly string[]; platform?: string;
	fail(reason: string, line?: string): ChildState;
	adopt(snap: AgySnapshot, check: CheckResult, clone: Clone, turn: ChildState): Promise<ChildState>;
};
type Review = Round & {
	kind: "review"; base: { fetchRef: string; release(): Promise<void> }; denied(rel: string): boolean;
	apply(snap: AgySnapshot, check: Extract<CheckResult, { ok: true }>): Promise<ReviewApplyResult>;
	report(result: ReviewApplyResult, cleanup: string): string;
};
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/** A review preparation failure returns its read-only fallback reason after the clone lock is released. */
export function runAgyCloneRound(opts: Write): Promise<ChildState>;
export function runAgyCloneRound(opts: Review): Promise<ChildState | string>;
export async function runAgyCloneRound(opts: Write | Review): Promise<ChildState | string> {
	const { source, taskId, root, baseOid, runGit } = opts;
	const where = { source, taskId, root };
	let clone: Clone | undefined;
	try {
		let snap: AgySnapshot;
		try {
			try {
				const opened = opts.kind === "write" && opts.reopen ? await reopenAgyClone({ ...where, headOid: baseOid, runGit })
					: await prepareAgyClone({ ...where, baseOid, ...(opts.kind === "review" ? { fetchRef: opts.base.fetchRef, runGit } : {}) });
				if (!opened.ok) {
					if (opts.kind === "review") return redactText(opened.reason);
					return opts.fail(opened.reason === "busy" ? `agy 쓰기 거절: 같은 task의 클론이 사용 중 (${taskId})` : `agy 쓰기 준비 실패: ${opened.reason}`);
				}
				clone = opened;
			} finally { if (opts.kind === "review") await opts.base.release(); }
			snap = clone.snapshot ?? await snapshotForAgy({ cloneDir: clone.dir, sourceRepo: source, runGit });
			if (snap.baseOid !== baseOid || (opts.kind === "review" && snap.gitPaths.size)) {
				if (opts.kind === "review") throw new Error("clone differs from review base");
				return opts.fail("agy 쓰기 준비 실패: 클론 HEAD가 고정한 OID와 다름", `격리 사본 정리: ${clone.cleanupCommand}`);
			}
		} catch (e) {
			const cleanup = clone ? `격리 사본 정리: ${clone.cleanupCommand}` : undefined;
			if (opts.kind === "review") return redactText(message(e)) + (cleanup ? `\n${cleanup}` : "");
			if (!clone) throw e;
			return opts.fail(`agy 쓰기 준비 실패: 스냅샷 (${message(e).split("\n")[0]})`, cleanup);
		}
		try { return await runCheckedTurn(opts, clone, snap); }
		catch (e) {
			if (opts.kind === "review") throw e;
			return opts.fail(`agy 쓰기 인수 실패: ${message(e).split("\n")[0]}`, `격리 사본 정리: ${clone.cleanupCommand}`);
		}
	} finally { clone?.release(); }
}

async function runCheckedTurn(opts: Write | Review, clone: Clone, snap: AgySnapshot): Promise<ChildState> {
	const { state, notify, runGit } = opts;
	const cleanup = `격리 사본 정리: ${clone.cleanupCommand}`;
	// Only the host may publish completion, after it has checked and accepted the turn.
	const turn: ChildState = { ...state, items: [...state.items] };
	const spec = typeof opts.spec === "function" ? opts.spec(clone.dir) : opts.spec;
	await opts.runAgy(spec, turn, opts.maxConcurrent, opts.signal, () => {
		if (turn.status === "completed" || (opts.kind === "review" && turn.status === "error")) return;
		Object.assign(state, turn, { items: [...turn.items] });
		notify();
	}, { ...opts.childOpts, write: { cloneDir: clone.dir } });
	if (opts.kind === "write") {
		state.runStartedAt = turn.runStartedAt;
		state.runDeadlineAt = turn.runDeadlineAt;
	}
	let report: string;
	if (turn.status !== "completed") {
		report = redactText(`agy 변경 인수 0건: 쓰기 턴이 성공하지 않음\n${cleanup}`);
		Object.assign(state, turn);
		if (opts.kind === "review") state.output = `${turn.output}\n\n${report}`;
	} else {
		const checked = checkAfterAgy(snap, opts.kind === "write" ? { files: opts.files, platform: opts.platform, runGit }
			: { scope: { kind: "repo", denied: opts.denied }, runGit });
		if (opts.kind === "write") return opts.adopt(snap, await checked, clone, turn);
		let result: ReviewApplyResult;
		try {
			const check = await checked;
			result = !check.ok ? check : check.changed.length ? await opts.apply(snap, check) : { ok: true, paths: [] };
		} catch (e) { result = { ok: false, reason: redactText(message(e)) }; }
		if (!result.ok) turn.reviewFixDiscarded = true;
		report = opts.report(result, clone.cleanupCommand);
		Object.assign(state, turn, { output: `${turn.output}\n\n${report}` });
	}
	state.items.push({ type: "text", text: report });
	notify();
	return state;
}
