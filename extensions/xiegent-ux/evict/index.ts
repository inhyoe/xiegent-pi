/**
 * xiegent-evict: make room by taking old tool outputs out of the context instead of summarizing it (off unless
 * XIEGENT_EVICT=on). xiegent-ux/handoff decides when and falls back to its structured compaction; evict.ts decides what.
 * This file gives the model the way back: `recall_output` returns an output from the session file by its id.
 *
 * Lead only (PI_TASK_DEPTH 0), and nothing without the handoff (XIEGENT_HANDOFF=off).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { taskDepth } from "../../shared/task-env.ts";
import { evictionOn, RECALL_TOOL, recalledId } from "./evict.ts";

type Block = { type: string; text?: string; id?: string };
type Entry = { id: string; type: string; message?: { role: string; content: Block[]; toolCallId?: string; toolName?: string; details?: unknown } };

export default function xiegentEvict(pi: ExtensionAPI): void {
	if (taskDepth() !== 0 || !evictionOn()) return;
	pi.registerTool({
		name: RECALL_TOOL,
		label: "Recall output",
		description: "Return the full output of an earlier tool call that was taken out of the context. Takes the id from the list of removed outputs.",
		parameters: Type.Object({ id: Type.String({ description: "Id from the list." }) }),
		async execute(_callId: string, params: { id: string }, _signal: unknown, _onUpdate: unknown, ctx: { sessionManager: { getBranch(): Entry[] } }) {
			const branch = ctx.sessionManager.getBranch();
			const at = branch.findIndex((entry) => entry.id === params.id && entry.type === "message");
			const message = branch[at]?.message;
			if (message?.role !== "toolResult") throw new Error(`No tool output with the id ${params.id} in this conversation. Use an id from the list of removed outputs.`);
			// Providers can reuse call ids across steps. Only the preceding assistant made this call.
			const assistant = branch.slice(0, at).reverse().find((entry) => entry.type === "message" && entry.message?.role === "assistant");
			const call = assistant?.message?.content.find((block) => block.type === "toolCall" && block.id === message.toolCallId);
			const recalled = recalledId(message) ?? params.id;
			return { content: [{ type: "text", text: `Output of ${JSON.stringify({ ...call, type: undefined, id: undefined })}:` }, ...message.content], details: { recalled } };
		},
	});
}
