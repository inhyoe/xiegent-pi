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
import { redactText } from "../shared/redact.ts";
import { type RunGit, adoptAgyChanges, agyAdoptionReport, checkAfterAgy, runControlledGit, snapshotForAgy, validAgyTaskId } from "./agy-acceptance.ts";
import { type AgyRunOpts, runAgyChild } from "./agy-child.ts";
import { prepareAgyClone } from "./agy-clone.ts";
import type { ChildSpec, ChildState } from "./child-run.ts";

export interface AgyWriteTarget {
	/** The trusted source repository the task runs in; its HEAD is pinned once as the clone's base. */
	source: string;
	/** The task's `files`: the only paths a change may touch. */
	files: readonly string[];
	/** Unique per write attempt (a clone is never reused): the clone folder and `refs/xiegent/agy/<taskId>`. */
	taskId: string;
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
	opts: AgyRunOpts | undefined,
	target: AgyWriteTarget,
	runAgy: typeof runAgyChild = runAgyChild,
): Promise<ChildState> {
	const nowFn = opts?.now ?? (() => Date.now());
	const runGit = target.runGit ?? runControlledGit;
	const fail = (error: string, line?: string): ChildState => {
		Object.assign(state, { status: "error", error: redactText(error), limit: undefined, endedAt: nowFn() });
		if (line) state.items.push({ type: "text", text: redactText(line) });
		if (!state.output) state.output = "(no output)";
		onChange();
		return state;
	};
	if (!validAgyTaskId(target.taskId)) return fail("agy 쓰기 준비 실패: 잘못된 task id");
	if (!Array.isArray(target.files) || target.files.length === 0) return fail("agy 쓰기 준비 실패: files가 비어 있음");
	let baseOid: string;
	try {
		baseOid = (await runGit(target.source, ["rev-parse", "--verify", "HEAD^{commit}"])).trim().toLowerCase();
	} catch (e) {
		return fail(`agy 쓰기 준비 실패: 시작 HEAD를 읽지 못함 (${firstLine(e)})`);
	}
	if (!OID.test(baseOid)) return fail("agy 쓰기 준비 실패: 시작 HEAD를 읽지 못함");
	const clone = await prepareAgyClone({ source: target.source, baseOid, taskId: target.taskId, ...(target.root ? { root: target.root } : {}) });
	if (!clone.ok) {
		return fail(clone.reason === "busy" ? `agy 쓰기 거절: 같은 task의 클론이 사용 중 (${target.taskId})` : `agy 쓰기 준비 실패: ${clone.reason}`);
	}
	const cleanup = `격리 사본 정리: ${clone.cleanupCommand}`;
	try {
		let snap: Awaited<ReturnType<typeof snapshotForAgy>>;
		try {
			snap = await snapshotForAgy({ cloneDir: clone.dir, sourceRepo: target.source, runGit });
		} catch (e) {
			return fail(`agy 쓰기 준비 실패: 스냅샷 (${firstLine(e)})`, cleanup);
		}
		if (snap.baseOid !== baseOid) return fail("agy 쓰기 준비 실패: 클론 HEAD가 고정한 OID와 다름", cleanup);
		await runAgy(spec, state, maxConcurrent, signal, onChange, { ...opts, write: { cloneDir: clone.dir } });
		if (state.status !== "completed") {
			// The turn's own error and limit stay as they are: the retrier acts on them.
			state.items.push({ type: "text", text: redactText(`agy 변경 인수 0건: 쓰기 턴이 성공하지 않음\n${cleanup}`) });
			onChange();
			return state;
		}
		const check = await checkAfterAgy(snap, { files: target.files, runGit, ...(target.platform ? { platform: target.platform } : {}) });
		const adopt = await adoptAgyChanges(snap, check, { taskId: target.taskId, runGit });
		const report = agyAdoptionReport(adopt, clone.cleanupCommand);
		if (!adopt.ok) return fail(`agy 쓰기 인수 실패: ${adopt.reason}`, report);
		state.output = redactText(`${state.output}\n\n${report}`);
		state.items.push({ type: "text", text: redactText(report) });
		onChange();
		return state;
	} catch (e) {
		return fail(`agy 쓰기 인수 실패: ${firstLine(e)}`, cleanup);
	} finally {
		clone.release();
	}
}
