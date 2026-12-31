/**
 * What an eviction takes out of the context: the tool calls before the cut with their outputs and the thinking around
 * them. The words of the user and the lead stay as they are, and a list of ids tells how to get each output back.
 */
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { nestedCallsOf } from "../../shared/nested-calls.ts";
import { sanitizeStateText } from "../handoff/handoff.ts";
import { type BranchEntry, EVICTED_TYPE, stalledRounds } from "../handoff/stall.ts";

export const RECALL_TOOL = "recall_output";
const CALL_MAX_CP = 100;
/** An eviction in place of a compaction must bring the context down to this share of the line. Less, and the next one would come too soon to pay for the prompt cache it drops. */
export const TARGET_SHARE = 0.5;
/**
 * Every response reads the whole context again, so most of what a long session costs is old outputs read hundreds of times.
 * From this size on they leave early, long before a compaction. The values come from replaying 126 recorded lead sessions.
 */
const EARLY_AT = 150_000;
const EARLY_MIN = 20_000;
/** An early eviction must free this share of its line, or it costs more in dropped prompt cache than it saves. */
export const EARLY_FREED_SHARE = 0.45;
/**
 * Responses between two early evictions. The one after an eviction writes what is left to the prompt cache again, which
 * takes about this many cheaper responses to pay back. It also bounds what a run costs that keeps getting outputs back.
 */
const EARLY_GAP = 30;
/** Recent conversation an early eviction leaves alone, in Pi's estimate (about half of the real size). */
const EARLY_KEEP_TOKENS = 10_000;

const INDEX_HEAD =
	`Older tool calls and their outputs were taken out of the context to make room. The user's messages and your replies are unchanged. When you need one of the outputs below, call ${RECALL_TOOL} with its id; do not guess what it said. A file may have changed since, so read it again before you edit it.\nid | call | tokens`;

type Block = { type: string; text?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
type Message = { role: string; content: string | Block[]; toolCallId?: string; toolName?: string; details?: unknown; isError?: boolean; stopReason?: string; nestedCalls?: { complete: boolean; calls: { name: string; status: string }[] } };
export type ProjectedEntry = { sourceEntry: { type: string; id: string }; messages: Message[] };
export type Draft =
	| { type: "context_edit"; targetId: string; replacement: { content: Block[] } | null }
	| { type: "custom_message"; customType: string; content: string; display: boolean };

export function evictionOn(env: NodeJS.ProcessEnv = process.env): boolean {
	return (env.XIEGENT_EVICT ?? "").trim().toLowerCase() === "on" && !isOff("XIEGENT_HANDOFF", env);
}

/** Where outputs leave early: XIEGENT_EVICT_AT, else EARLY_AT. Undefined with `off` or 0: then only a compaction line evicts. */
export function earlyEvictionAt(env: NodeJS.ProcessEnv = process.env): number | undefined {
	if (!evictionOn(env) || isOff("XIEGENT_EVICT_AT", env)) return undefined;
	const raw = (env.XIEGENT_EVICT_AT ?? "").trim().replace(/[_,]/g, "");
	const at = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
	if (!Number.isSafeInteger(at)) return EARLY_AT;
	return at === 0 ? undefined : Math.max(at, EARLY_MIN);
}

/** False while the last eviction of the branch has not paid for itself, or the run only got back what left: it needs that all at once, and there is room up to the line. */
export function earlyEvictionDue(branch: readonly BranchEntry[]): boolean {
	let responses = 0;
	for (let i = branch.length - 1; i >= 0 && responses < EARLY_GAP; i--) {
		if (branch[i].customType === EVICTED_TYPE) return false;
		if (branch[i].message?.role === "assistant") responses++;
	}
	return stalledRounds(branch) === 0;
}

export interface Eviction {
	entries: Draft[];
	/** How many outputs left the context. */
	outputs: number;
	/** Tokens left, scaled to `tokens`. */
	after: number;
}

// One compaction entry can project both a system checkpoint and a summary.
const sizeOf = ({ messages }: ProjectedEntry): number => messages.reduce((sum, message) => sum + estimateTokens(message), 0);

/** Where the recent conversation of an early eviction starts. Pi's own cut keeps less than asked, and could take a file the model read one step ago. */
export function earlyCut(entries: readonly ProjectedEntry[]): number {
	let at = entries.length;
	for (let kept = 0; at > 0 && kept < EARLY_KEEP_TOKENS; ) kept += sizeOf(entries[--at]);
	return at;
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

/** Whether Pi is sure to send this reply: it leaves out failed and aborted ones, and may leave out one with only reasoning. */
function isSentReply({ role, content, stopReason }: Message): boolean {
	if (role !== "assistant" || stopReason === "error" || stopReason === "aborted" || !Array.isArray(content)) return false;
	return content.some((block) => block.type === "toolCall" || (block.type === "text" && !!block.text?.trim()));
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
 * The eviction of everything before `cut` in what the model gets now, or undefined when more than `most` tokens would be
 * left. `tokens` is the size Pi counts: its per-message estimate only gives the shares, since it can be half of the real size.
 */
export function planEviction(entries: readonly ProjectedEntry[], cut: number, tokens: number, most: number): Eviction | undefined {
	const sizes = entries.map(sizeOf);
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
		// A step that reaches past the cut stays whole.
		if ((step.outputs.at(-1)?.at ?? step.at) >= cut || i === lastTodo || i === lastSaved || uses(step, "ask_user")) return;
		// Pi drops calls past its recording limit. An incomplete record cannot rule out an answer
		// or a todo. Failed protected calls are still steps, but don't supersede the last saved list.
		if (step.outputs.some(({ at }) => {
			const nested = entries[at].messages[0].nestedCalls;
			return nested && (!nested.complete || nested.calls.some(({ name, status }) => status !== "ok" && (name === "ask_user" || name === "todo")));
		})) return;
		// Tools a step loaded come in a system message behind its outputs, which can't be edited. Anthropic rejects
		// every later request of the session once that message follows a reply instead of an output. What else is
		// between them doesn't count: Pi leaves out empty messages and failed replies when it sends the request.
		const next = entries.findIndex(({ messages: [later] }, at) => at > step.at && later !== undefined && isSentReply(later));
		if (entries.slice(step.at + 1, next < 0 ? undefined : next).some(({ messages }) => messages.some(({ role }) => role === "system"))) return;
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
	if (after > most) return undefined;
	return { entries: [...edits, { type: "custom_message", customType: EVICTED_TYPE, content, display: false }], outputs: listed.length, after };
}
