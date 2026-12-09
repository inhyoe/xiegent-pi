/**
 * One agy write attempt in a clone pi owns (balanced spec 2026-12-06, Requirement 2 "실행 계약" and "검사·인수 순서").
 *
 * Order, all on the host: pin the source's starting HEAD OID once → take the task's exclusive lock and make a fresh clone
 * at that OID (prepareAgyClone) → snapshot the clone and the source git surfaces (snapshotForAgy) → run agy in the clone in
 * write mode (runAgyChild with `write`) → after its process tree ended, check the changes against `files` (checkAfterAgy)
 * → commit and fetch them into `refs/xiegent/agy/<taskId>` (adoptAgyChanges) → release the lock. The lock is held from
 * the clone's creation to the end of adoption, on every path. The clone is never removed: the report carries its cleanup
 * command, like worktree.ts.
 *
 * A failed agy turn keeps its own error and limit (timeout, agy not found, 429), so the retrier still stops on a timeout
 * and rests a limited model; it is never adopted. A completed turn whose check or adoption fails becomes an error with no
 * adopted change, and the retrier moves to its next candidate. Nothing here retries without isolation.
 */
import { isEndReviewEnabled, markPending, resolveRepo } from "../shared/end-review-state.ts";
import { redactText } from "../shared/redact.ts";
import { type RunGit, adoptAgyChanges, agyAdoptionReport, checkAfterAgy, normalizeFilesEntry, runControlledGit, snapshotForAgy, validAgyTaskId } from "./agy-acceptance.ts";
import { type AgyRunOpts, resolveAgyBin, runAgyChild } from "./agy-child.ts";
import { type AgyWriteDeps, agyWriteDecision } from "./agy-write-policy.ts";
import { prepareAgyClone, reopenAgyClone } from "./agy-clone.ts";
import type { ChildSpec, ChildState } from "./child-run.ts";

export interface AgyWriteTarget {
	/** The trusted source repository the task runs in; its HEAD is pinned once as the clone's base. */
	source: string;
	/** The task's `files`: the only paths a change may touch. */
	files: readonly string[];
	/** The clone folder and `refs/xiegent/agy/<taskId>`: a fresh id makes a new clone; with `continueFrom` it names the clone to reopen. */
	taskId: string;
	/**
	 * Continue the task's own clone (balanced spec R3: the next round of its conversation, under the same lock and clone):
	 * `headOid` is the host's last adopted commit (or the pinned base when nothing was adopted) and becomes this round's base.
	 * The clone must still be at it with a clean work tree; nothing is copied into a new clone instead.
	 */
	continueFrom?: { headOid: string };
	/** Called once after a successful round with the clone's new head: the base of the next round. */
	onResult?: (r: { taskId: string; headOid: string }) => void;
	/** Clone management root; prepareAgyClone's default (~/.xiegent/agy-clones) when missing. */
	root?: string;
	runGit?: RunGit;
	platform?: string;
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const firstLine = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0];

/** Runs one write attempt for `spec` in a fresh clone and adopts its checked changes. Never throws for a child failure. */
export async function runAgyWriteTask(
	spec: ChildSpec,
	state: ChildState,
	maxConcurrent: number,
	signal: AbortSignal | undefined,
	onChange: () => void,
	opts: (AgyRunOpts & { writePolicy?: { deps?: Omit<AgyWriteDeps, "resolveBin">; list?: unknown } }) | undefined,
	target: AgyWriteTarget,
	runAgy: typeof runAgyChild = runAgyChild,
): Promise<ChildState> {
	const nowFn = opts?.now ?? (() => Date.now());
	const runGit = target.runGit ?? runControlledGit;
	const notify = (): void => {
		try { onChange(); } catch { /* A display callback cannot undo a published ref or turn it into a failed adoption. */ }
	};
	const fail = (error: string, line?: string): ChildState => {
		Object.assign(state, { status: "error", error: redactText(error), limit: undefined, endedAt: nowFn() });
		if (line) state.items.push({ type: "text", text: redactText(line) });
		state.output = redactText(line ? `${error}\n${line}` : error);
		notify();
		return state;
	};
	if (!validAgyTaskId(target.taskId)) return fail("agy 쓰기 준비 실패: 잘못된 task id");
	if (!Array.isArray(target.files) || target.files.length === 0) return fail("agy 쓰기 준비 실패: files가 비어 있음");
	const files = [...target.files];
	if (files.some(f => !normalizeFilesEntry(f, target.platform))) return fail("agy 쓰기 준비 실패: 잘못된 files 경로");
	const { writePolicy, ...childOpts } = opts ?? {};
	// Routing selects the model. Recheck the deployed tuple for this attempt, using the child's binary selection.
	const decision = agyWriteDecision(undefined, {
		...writePolicy?.deps,
		resolveBin: () => resolveAgyBin({ env: childOpts.codegraphOpts?.baseEnv ?? process.env, platform: childOpts.platform }),
	}, writePolicy?.list);
	if (decision.reason) return fail(`agy 쓰기 준비 실패: ${decision.reason}`);
	let baseOid: string;
	if (target.continueFrom) {
		// The next round's base is the host's own record, never the clone's or the source's current HEAD.
		baseOid = String(target.continueFrom.headOid ?? "").toLowerCase();
		if (!OID.test(baseOid)) return fail("agy 쓰기 준비 실패: 이어 갈 기준 커밋이 잘못됨");
	} else {
		try {
			baseOid = (await runGit(target.source, ["rev-parse", "--verify", "HEAD^{commit}"])).trim().toLowerCase();
		} catch (e) {
			return fail(`agy 쓰기 준비 실패: 시작 HEAD를 읽지 못함 (${firstLine(e)})`);
		}
		if (!OID.test(baseOid)) return fail("agy 쓰기 준비 실패: 시작 HEAD를 읽지 못함");
	}
	const where = { source: target.source, taskId: target.taskId, ...(target.root ? { root: target.root } : {}) };
	const reopened = target.continueFrom ? await reopenAgyClone({ ...where, headOid: baseOid, runGit }) : undefined;
	const clone = reopened ?? await prepareAgyClone({ ...where, baseOid });
	if (!clone.ok) {
		return fail(clone.reason === "busy" ? `agy 쓰기 거절: 같은 task의 클론이 사용 중 (${target.taskId})` : `agy 쓰기 준비 실패: ${clone.reason}`);
	}
	const cleanup = `격리 사본 정리: ${clone.cleanupCommand}`;
	try {
		let snap: Awaited<ReturnType<typeof snapshotForAgy>>;
		try {
			snap = reopened?.ok ? reopened.snapshot : await snapshotForAgy({ cloneDir: clone.dir, sourceRepo: target.source, runGit });
		} catch (e) {
			return fail(`agy 쓰기 준비 실패: 스냅샷 (${firstLine(e)})`, cleanup);
		}
		if (snap.baseOid !== baseOid) return fail("agy 쓰기 준비 실패: 클론 HEAD가 고정한 OID와 다름", cleanup);
		// A successful child response is provisional until the host publishes the ref. Keep it out of live progress too.
		const turn: ChildState = { ...state, items: [...state.items] };
		await runAgy(spec, turn, maxConcurrent, signal, () => {
			if (turn.status === "completed") return;
			Object.assign(state, turn, { items: [...turn.items] });
			notify();
		}, { ...childOpts, write: { cloneDir: clone.dir } });
		state.runStartedAt = turn.runStartedAt;
		state.runDeadlineAt = turn.runDeadlineAt;
		if (turn.status !== "completed") {
			Object.assign(state, turn);
			// The turn's own error and limit stay as they are: the retrier acts on them.
			state.items.push({ type: "text", text: redactText(`agy 변경 인수 0건: 쓰기 턴이 성공하지 않음\n${cleanup}`) });
			notify();
			return state;
		}
		const check = await checkAfterAgy(snap, { files, runGit, ...(target.platform ? { platform: target.platform } : {}) });
		const adopt = await adoptAgyChanges(snap, check, { taskId: target.taskId, runGit });
		const report = agyAdoptionReport(adopt, clone.cleanupCommand);
		if (!adopt.ok) return fail(`agy 쓰기 인수 실패: ${adopt.reason}`, report);
		// Only a verified, adopted round vouches for the clone's .git; the next reopen compares it before any git runs.
		try { clone.recordVerified(); } catch { /* no record: the next reopen refuses, which fails closed */ }
		Object.assign(state, turn, { endedAt: nowFn() });
		state.agyAdopted = adopt.changed
			? { source: target.source, baseOid, headOid: adopt.oid, changed: true, ref: adopt.ref }
			: { source: target.source, baseOid, headOid: baseOid, changed: false };
		state.output = redactText(`${turn.output}\n\n${report}`);
		state.items.push({ type: "text", text: redactText(report) });
		// The change lives only in refs/xiegent/agy/<id>, which no work-tree fingerprint sees: mark the source repository pending here (end-review design §4.2).
		if (adopt.changed && isEndReviewEnabled()) {
			try {
				const repo = resolveRepo(target.source);
				if (repo) markPending(repo, { at: nowFn(), taskId: target.taskId, agyRef: adopt.ref });
			} catch { /* a bookkeeping failure cannot undo a published ref */ }
		}
		try {
			await target.onResult?.({ taskId: target.taskId, headOid: adopt.changed ? adopt.oid : baseOid });
		} catch { /* a recording callback cannot undo a published ref */ }
		notify();
		return state;
	} catch (e) {
		return fail(`agy 쓰기 인수 실패: ${firstLine(e)}`, cleanup);
	} finally {
		clone.release();
	}
}
