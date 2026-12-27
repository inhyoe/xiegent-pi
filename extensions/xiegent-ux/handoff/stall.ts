/**
 * Whether making room keeps a run from getting on. A step that needs more than what is kept reads A, which drops B, then
 * reads B, which drops A, and never ends ("self-induced livelock", arXiv 2612.29384). Read from the session branch, so it
 * holds after a restart and after /tree. No pi imports.
 */
import { nestedCallsOf } from "../../shared/nested-calls.ts";
import { SHIELD_NOTE_START } from "../../shared/shield-note.ts";

/** The message xiegent-ux/evict adds for each eviction. */
export const EVICTED_TYPE = "xiegent-evict:index";
/** The message that says why a run was stopped. */
export const STOPPED_TYPE = "xiegent-handoff:stopped";
/** Bound repeated recovery even when the estimate is low or keepRecentTokens is zero. */
export const MAX_STALLED = 8;
/** Leave two more rounds for a prompt that does change something. */
const RESUME_CAP = MAX_STALLED - 2;
/** An output is new when unseen pieces (lines, or the fields of JSON on one line) hold this share of the characters of its different ones. One line that differs every time must not hide a loop. */
const NEW_MIN_SHARE = 0.1;
/** Clock and counter changes alone aren't evidence of progress. Keep numbers in paths and other data. */
const CLOCK = /(?<!\d)(?:\d{4}-\d\d-\d\dT)?\d{1,2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?(?!\d)/g;
const COUNTER = /^(?:ok\s+|\{?"?(?:count|counter|elapsed|timestamp|pid|duration_ms)"?\s*[:=]\s*"?)\d+(?:\.\d+)?"?\}?$/i;
const PID = /\bpid[=:]\d+\b/gi;

type Block = { type?: string; text?: string; id?: string; name?: string; arguments?: unknown };
export type BranchEntry = { type?: string; customType?: string; content?: unknown; message?: { role?: string; toolName?: string; content?: unknown; toolCallId?: string; isError?: boolean; stopReason?: string } };

const blocksOf = (content: unknown): Block[] => (Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : []);

/** Check just this step: a later step can reuse the call id. */
function failed(branch: readonly BranchEntry[], at: number, id: string | undefined): boolean {
	for (let i = at + 1; i < branch.length; i++) {
		const message = branch[i].message;
		if (message?.role === "assistant" || message?.role === "user") break;
		if (message?.role === "toolResult" && message.toolCallId === id) return message.isError === true;
	}
	return false;
}

/** File changes, including a codemode script's own ones. A rejected edit changed nothing. */
function writesOf(message: NonNullable<BranchEntry["message"]>, branch: readonly BranchEntry[], at: number): string[] {
	const calls = message.role === "assistant"
		? blocksOf(message.content).filter((block) => block.type === "toolCall" && !failed(branch, at, block.id)).map(({ name, arguments: args }) => ({ name, args }))
		: nestedCallsOf(message);
	return calls.filter(({ name }) => name === "write" || name === "edit").map(({ name, args }) => `${name} ${JSON.stringify(args)}`);
}

/** True when the entry has something the session did not have before. Records what it has either way. */
function addsNew(branch: readonly BranchEntry[], at: number, seen: Set<string>): boolean {
	const { type, content, message } = branch[at];
	if (message?.role === "user") return true;
	const writes = message ? writesOf(message, branch, at).filter((write) => !seen.has(write)) : [];
	for (const write of writes) seen.add(write);
	// What an extension adds (the result of a child task) is read like an output.
	const output = message?.role === "toolResult" ? message.content : type === "custom_message" ? content : undefined;
	// The guard appends its note as a later text block on a bash result (and recall_output replays those blocks).
	const mayHaveShieldNote = message?.role === "toolResult" && (message.toolName === undefined || message.toolName === "bash" || message.toolName === "recall_output");
	const pieces = new Set<string>();
	const blocks = blocksOf(output);
	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i];
		if (mayHaveShieldNote && i > 0 && block.type === "text" && typeof block.text === "string" && block.text.startsWith(SHIELD_NOTE_START)) continue;
		for (const piece of block.type === "text" ? (block.text ?? "").split(/[\n,]/) : [JSON.stringify(block)]) {
			const text = piece.replace(CLOCK, "").trim();
			if (text && !COUNTER.test(text)) pieces.add(text.replace(PID, "pid"));
		}
	}
	// Each different piece counts once: a new file with many identical rows is new, however few its different rows are.
	let all = 0;
	let fresh = 0;
	for (const text of pieces) {
		all += text.length;
		if (seen.has(text)) continue;
		seen.add(text);
		fresh += text.length;
	}
	return writes.length > 0 || (fresh > 0 && fresh >= all * NEW_MIN_SHARE);
}

const madeRoom = (entry: BranchEntry): boolean => entry.type === "compaction" || (entry.type === "custom_message" && entry.customType === EVICTED_TYPE);

/**
 * How many times in a row room was made since the branch last got anything new: an output, a file change, a user message.
 * The prompt after a stop is not new by itself. "Go on" would repeat the whole loop, so the run gets room once and then
 * keeps as much as before the stop.
 */
export function stalledRounds(branch: readonly BranchEntry[], minimum = 1): number {
	// Below the line, don't scan any output text unless there have been enough recoveries to stop.
	let count = 0;
	let prompted = false;
	for (let i = branch.length - 1; i >= 0 && count < minimum; i--) {
		const { message, customType } = branch[i];
		if (customType === STOPPED_TYPE) {
			if (count === 0 || count + RESUME_CAP < minimum) return 0;
			prompted = false;
		} else if (prompted && (message?.role === "toolResult" || message?.role === "user")) break;
		else if (message?.role === "user") prompted = true;
		if (madeRoom(branch[i])) count++;
	}
	if (count < minimum) return 0;
	const seen = new Set<string>();
	let rounds = 0;
	let progress = true;
	let resuming: "stopped" | "prompt" | undefined;
	for (let i = 0; i < branch.length; i++) {
		const { message, customType } = branch[i];
		if (customType === STOPPED_TYPE) {
			rounds = Math.min(rounds, RESUME_CAP);
			progress = true;
			resuming = "stopped";
		} else if (madeRoom(branch[i])) {
			rounds++;
			progress = false;
		} else {
			// Only the first prompt after the stop and what extensions add to it. A completion notice can resume the run without a
			// prompt: the reply ends that too, but not the aborted response that Pi records right after the stop.
			const role = message?.role;
			const replied = role === "assistant" && message?.stopReason !== "aborted";
			if (role === "toolResult" || replied || (resuming === "prompt" && role === "user")) resuming = undefined;
			else if (resuming && role !== "assistant") {
				if (role === "user") resuming = "prompt";
				continue;
			}
			if (addsNew(branch, i, seen)) {
				rounds = 0;
				progress = true;
			}
		}
	}
	return progress ? 0 : rounds;
}
