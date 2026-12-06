/**
 * Child-only single entry point for xiegent (`PI_TASK_DEPTH >= 1`).
 *
 * Loads only the task-child registration and the sub-extensions that are active in child
 * processes, in `package.json` order, skipping lead-only modules (`xiegent-task` lead
 * orchestration/TUI/worktree/schedule/checks, `xiegent-memory`, and lead-only subs of
 * review/ux/guard). No-ops in a lead session (`PI_TASK_DEPTH < 1`).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runGroup } from "./shared/group.ts";
import { taskDepth } from "./shared/task-env.ts";
import xiegentCheckpoint from "./xiegent-checkpoint/index.ts";
import designGate from "./xiegent-guard/design-gate/index.ts";
import guardrails from "./xiegent-guard/guardrails/index.ts";
import noninteractive from "./xiegent-guard/noninteractive/index.ts";
import reads from "./xiegent-guard/reads/index.ts";
import writeGuard from "./xiegent-guard/write-guard/index.ts";
import jev from "./xiegent-review/jev/index.ts";
import redact from "./xiegent-review/redact/index.ts";
import warden from "./xiegent-review/warden/index.ts";
import { registerTaskChild } from "./xiegent-task/child-entry.ts";
import modelNotes from "./xiegent-ux/model-notes/index.ts";
import thinkingPin from "./xiegent-ux/thinking-pin/index.ts";
import visual from "./xiegent-ux/visual/index.ts";

export default async function xiegentChildEntry(pi: ExtensionAPI): Promise<void> {
	if (taskDepth() < 1) return;
	registerTaskChild(pi);
	await runGroup(pi, "xiegent-review", [
		["redact", redact],
		["jev", jev],
		["warden", warden],
	]);
	// xiegent-memory registers nothing when PI_TASK_DEPTH >= 1.
	await runGroup(pi, "xiegent-ux", [
		["visual", visual],
		["thinking-pin", thinkingPin],
		["model-notes", modelNotes],
	]);
	await runGroup(pi, "xiegent-guard", [
		["noninteractive", noninteractive],
		["reads", reads],
		["design-gate", designGate],
		["guardrails", guardrails],
		["write-guard", writeGuard],
	]);
	await runGroup(pi, "xiegent-checkpoint", [["checkpoint", xiegentCheckpoint]]);
}
