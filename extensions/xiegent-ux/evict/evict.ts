/**
 * What an eviction takes out of the context: the tool calls before the cut with their outputs and the thinking around
 * them. The words of the user and the lead stay as they are, and a list of ids tells how to get each output back.
 */
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { nestedCallsOf } from "../../shared/nested-calls.ts";
import { sanitizeStateText } from "../handoff/handoff.ts";
import { EVICTED_TYPE } from "../handoff/stall.ts";

export const RECALL_TOOL = "recall_output";
const CALL_MAX_CP = 100;
/** An eviction must bring the context down to this share of the line. Less, and the next one would come too soon to pay for the prompt cache it drops. */
const TARGET_SHARE = 0.5;

const INDEX_HEAD =
	`Older tool calls and their outputs were taken out of the context to make room. The user's messages and your replies are unchanged. When you need one of the outputs below, call ${RECALL_TOOL} with its id; do not guess what it said. A file may have changed since, so read it again before you edit it.\nid | call | tokens`;

type Block = { type: string; text?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
type Message = { role: string; content: string | Block[]; toolCallId?: string; toolName?: string; details?: unknown; isError?: boolean; nestedCalls?: { complete: boolean; calls: { name: string; status: string }[] } };
export type ProjectedEntry = { sourceEntry: { type: string; id: string }; messages: Message[] };
export type Draft =
	| { type: "context_edit"; targetId: string; replacement: { content: Block[] } | null }
	| { type: "custom_message"; customType: string; content: string; display: boolean };

export function evictionOn(env: NodeJS.ProcessEnv = process.env): boolean {
	return (env.XIEGENT_EVICT ?? "").trim().toLowerCase() === "on" && !isOff("XIEGENT_HANDOFF", env);
}

export interface Eviction {
	entries: Draft[];
	/** How many outputs left the context. */
	outputs: number;
	/** Tokens left, scaled to `tokens`. */
	after: number;
}

/** A message of the lead that calls tools, and the outputs of those calls, by their place in the context. */
interface Step {
	at: number;
	calls: Block[];
	outputs: { at: number; call: Block }[];
}

function stepsOf(entries: readonly ProjectedEntry[]): Step[] {
	const steps: Step[] = [];
	entries.forEach(({ messages: [message] }, at) => {
		if (message?.role === "assistant" && Array.isArray(message.content)) {
			steps.push({ at, calls: message.content.filter((block) => block.type === "toolCall"), outputs: [] });
		} else if (message?.role === "toolResult") {
			const step = steps.at(-1);
			const call = step?.calls.find(({ id }) => id === message.toolCallId);
			if (step && call) step.outputs.push({ at, call });
		}
	});
	return steps.filter(({ calls }) => calls.length > 0);
}

/** One line for a call: its path or command, else its arguments. */
function callText({ name, arguments: args = {} }: Block): string {
	const main = [args.path, args.command].find((value) => typeof value === "string") ?? JSON.stringify(args);
	return sanitizeStateText(`${name} ${main}`, CALL_MAX_CP);
}

/** How many ids a compaction carries over: the newest ones. */
const CARRIED_MAX = 50;

/** The rows of every list on the branch, each id once: a compaction drops the lists, and recall_output needs the ids. */
export function removedOutputs(branch: readonly { type?: string; customType?: string; content?: unknown }[]): string[] {
	const rows = new Map<string, string>();
	for (const { type, customType, content } of branch) {
		if (type !== "custom_message" || customType !== EVICTED_TYPE || typeof content !== "string") continue;
		for (const row of content.split("\n")) {
			const id = /^(\S+) \| .* \| \d+$/.exec(row)?.[1];
			if (id === undefined) continue;
			// Listed again after a recall: it counts as new, but only the first row names the call that made it.
			const first = rows.get(id) ?? row;
			rows.delete(id);
			rows.set(id, first);
		}
	}
	return [...rows.values()].slice(-CARRIED_MAX);
}

/** The entry whose output a recall_output result repeats, so the list always names the original. */
export function recalledId({ toolName, details }: { toolName?: string; details?: unknown }): string | undefined {
	return toolName === RECALL_TOOL ? (details as { recalled?: string } | undefined)?.recalled : undefined;
}

/**
 * The eviction of everything before `cut` in what the model gets now, or undefined when it frees too little. `tokens` is
 * the size Pi counts: its per-message estimate only gives the shares, since it can be half of the real size.
 */
export function planEviction(entries: readonly ProjectedEntry[], cut: number, tokens: number, line: number): Eviction | undefined {
	// One compaction entry can project both a system checkpoint and a summary.
	const sizes = entries.map(({ messages }) => messages.reduce((sum, message) => sum + estimateTokens(message), 0));
	const steps = stepsOf(entries);
	// A codemode script's own calls are only on record in its result.
	const uses = ({ calls, outputs }: Step, tool: string) => [...calls, ...outputs.flatMap(({ at }) => nestedCallsOf(entries[at].messages[0]))].some(({ name }) => name === tool);
	// The user's answers are tool outputs, and the todo list is only in its last one.
	const lastTodo = steps.map((step) => uses(step, "todo")).lastIndexOf(true);
	const lastSaved = steps.map(({ outputs }) => outputs.some(({ at, call }) => {
		const result = entries[at].messages[0];
		return (call.name === "todo" && !result.isError) || nestedCallsOf(result).some(({ name }) => name === "todo");
	})).lastIndexOf(true);
	const edits: Draft[] = [];
	const listed: string[] = [];
	let freed = 0;
	steps.forEach((step, i) => {
		if (step.at >= cut || i === lastTodo || i === lastSaved || uses(step, "ask_user")) return;
		// Pi drops calls past its recording limit. An incomplete record cannot rule out an answer
		// or a todo. Failed protected calls are still steps, but don't supersede the last saved list.
		if (step.outputs.some(({ at }) => {
			const nested = entries[at].messages[0].nestedCalls;
			return nested && (!nested.complete || nested.calls.some(({ name, status }) => status !== "ok" && (name === "ask_user" || name === "todo")));
		})) return;
		const { sourceEntry, messages: [message] } = entries[step.at];
		// Only the text itself: a signature on it refers to the reasoning that goes.
		const content = (message.content as Block[]).filter((block) => block.type === "text" && block.text?.trim()).map(({ text }) => ({ type: "text", text }));
		edits.push({ type: "context_edit", targetId: sourceEntry.id, replacement: content.length > 0 ? { content } : null });
		freed += sizes[step.at] - (content.length > 0 ? estimateTokens({ ...message, content }) : 0);
		for (const { at, call } of step.outputs) {
			const { sourceEntry: source, messages: [output] } = entries[at];
			edits.push({ type: "context_edit", targetId: source.id, replacement: null });
			freed += sizes[at];
			listed.push(`${recalledId(output) ?? source.id} | ${callText(call)} | ${sizes[at]}`);
		}
	});
	if (edits.length === 0) return undefined;
	const content = [INDEX_HEAD, ...listed].join("\n");
	const total = sizes.reduce((sum, size) => sum + size, 0);
	const after = Math.round((tokens * (total - freed + content.length / 4)) / total);
	if (after > line * TARGET_SHARE) return undefined;
	return { entries: [...edits, { type: "custom_message", customType: EVICTED_TYPE, content, display: false }], outputs: listed.length, after };
}
