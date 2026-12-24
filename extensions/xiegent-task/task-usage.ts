import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BgTask } from "./task-registry.ts";
import type { Usage } from "./child-run.ts";

export interface TaskUsageCheckpoint {
	source: Usage;
	totals: Usage;
	run: number;
	failures: number;
}

type UsageHost = ExtensionAPI & {
	appendUsage?: (record: { kind: string; provider: string; model: string; usage: PiUsage; note: string }) => void;
};

export function appendTaskUsage(pi: UsageHost, task: Pick<BgTask, "id" | "state" | "run" | "usageCheckpoint">): void {
	if (typeof pi.appendUsage !== "function") return;
	const { state, id, run = 0 } = task;
	const { usage, failures } = state;
	// Follow-ups accumulate in place, but a restarted child has a fresh usage object.
	const previous = task.usageCheckpoint?.source === usage ? task.usageCheckpoint : undefined;
	if (previous?.run === run) return;
	const input = usage.input - (previous?.totals.input ?? 0);
	const output = usage.output - (previous?.totals.output ?? 0);
	const cacheRead = usage.cacheRead - (previous?.totals.cacheRead ?? 0);
	const cacheWrite = usage.cacheWrite - (previous?.totals.cacheWrite ?? 0);
	const total = usage.cost - (previous?.totals.cost ?? 0);
	task.usageCheckpoint = { source: usage, totals: { ...usage }, run, failures };
	if (!input && !output && !cacheRead && !cacheWrite && !total) return;
	const retries = failures > (previous?.failures ?? 0);
	const ref = (retries && state.status === "cancelled" ? state.lastRunModel : undefined) ?? state.model ?? "unknown";
	const slash = ref.indexOf("/");
	const provider = slash > 0 ? ref.slice(0, slash) : "unknown";
	const model = slash > 0 ? ref.slice(slash + 1) : ref;
	try {
		pi.appendUsage({
			kind: "subagent", provider, model,
			note: `${id} ${state.target}${retries ? " (all attempts attributed to the final model)" : ""}`,
			usage: { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } },
		});
	} catch { /* usage bookkeeping must not block task completion */ }
}
