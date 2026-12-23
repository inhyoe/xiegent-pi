/**
 * Keeps a run without a UI (`pi -p`, `--mode json`) open while background work is unfinished.
 *
 * pi exits when such a run settles, and background tasks and jobs die with it. So `agent_end` waits here until a task
 * or job reports. Its message is already queued in the run by then, and pi continues the same run with it, the way a
 * completion wakes an idle interactive session. `agent_end` is used because `ctx.signal` is still live there: SIGTERM
 * ends the wait. At `agent_before_settle` it is gone.
 *
 * Tasks always end and their result is wanted, so the hold just waits for them. A job may be a server that never ends:
 * the lead is told once per job that it still runs, and ending the turn again means "wait for it".
 */
import { readSharedSnapshots } from "./handoff-state.ts";
import { redactText } from "./redact.ts";
import { pendingBySource, wakesQueued } from "./wake-state.ts";

export const HEADLESS_JOBS_CUSTOM_TYPE = "xiegent-headless:jobs";
const POLL_MS = 100;

interface HoldPi {
	on(event: string, handler: (event: any, ctx: any) => unknown): void;
	sendMessage(message: { customType: string; content: string; display: boolean }, options: { deliverAs: "steer" }): unknown;
}

export function registerHeadlessHold(pi: HoldPi, sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms))): void {
	let ended = false;
	/** wakesQueued() at the last `turn_end`: pi reads its queue right after it, so only a later message is still unread at `agent_end`. */
	let read = 0;
	const told = new Set<string>();

	pi.on("turn_end", () => {
		read = wakesQueued();
	});
	pi.on("session_shutdown", () => {
		ended = true;
	});
	pi.on("agent_end", async (event, ctx) => {
		if (ctx?.hasUI !== false) return;
		// pi retries a failed request after this event, and an aborted run must end.
		const last = event?.messages?.at?.(-1);
		if (last?.role !== "assistant" || last.stopReason === "error" || last.stopReason === "aborted") return;
		const signal: AbortSignal | undefined = ctx.signal;
		while (!ended && !signal?.aborted && wakesQueued() === read) {
			const pending = pendingBySource();
			if (pending.task === 0) {
				if (pending.bg === 0) return;
				const jobs = readSharedSnapshots().bg ?? [];
				if (jobs.some((job) => !told.has(job.id))) {
					for (const job of jobs) told.add(job.id);
					pi.sendMessage({ customType: HEADLESS_JOBS_CUSTOM_TYPE, content: jobsNotice(jobs), display: true }, { deliverAs: "steer" });
					return;
				}
			}
			await sleep(POLL_MS);
		}
	});
}

export function jobsNotice(jobs: readonly { id: string; label: string }[]): string {
	const names = jobs.map((job) => `${job.id} "${redactText(job.label).replace(/\s+/g, " ").trim()}"`).join(", ");
	return [
		"<background-jobs>",
		`You ended your turn while ${jobs.length === 1 ? "this job is" : "these jobs are"} still running: ${names}. This session has no UI: it stays open while a job runs, and closes when your turn ends with no job left.`,
		"- You need the result: reply with one short line. The run continues when a job ends.",
		"- You do not need it (a server, a watcher): stop it with bg_stop, then write your complete final answer again, because only your last message is shown.",
		"</background-jobs>",
	].join("\n");
}
