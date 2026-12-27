/**
 * Whether making room keeps a run from getting on. A step that needs more than what is kept reads A, which drops B, then
 * reads B, which drops A, and never ends ("self-induced livelock", arXiv 2612.29384). Read from the session branch, so it
 * holds after a restart and after /tree. No pi imports.
 */
import { nestedCallsOf } from "../../shared/nested-calls.ts";

/** The message xiegent-ux/evict adds for each eviction. */
export const EVICTED_TYPE = "xiegent-evict:index";
/** An output is new when unseen pieces (lines, or the fields of JSON on one line) hold this share of the characters of its different ones. One line that differs every time must not hide a loop. */
const NEW_MIN_SHARE = 0.1;
/** Clock and counter changes alone aren't evidence of progress. Keep numbers in paths and other data. */
const CLOCK = /(?<!\d)(?:\d{4}-\d\d-\d\dT)?\d{1,2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?(?!\d)/g;
const COUNTER = /^(?:ok\s+|\{?"?(?:count|counter|elapsed|timestamp|pid|duration_ms)"?\s*[:=]\s*"?)\d+(?:\.\d+)?"?\}?$/i;
const PID = /\bpid[=:]\d+\b/gi;

type Block = { type?: string; text?: string; id?: string; name?: string; arguments?: unknown };
export type BranchEntry = { type?: string; customType?: string; content?: unknown; message?: { role?: string; content?: unknown; toolCallId?: string; isError?: boolean } };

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
	const pieces = new Set<string>();
	for (const block of blocksOf(output)) {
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

/** How many times in a row room was made since the branch last got anything new: an output, a file change, a user message. */
export function stalledRounds(branch: readonly BranchEntry[], minimum = 1): number {
	// Below the line, don't scan any output text unless there have been enough recoveries to stop.
	let count = 0;
	for (let i = branch.length - 1; i >= 0 && count < minimum; i--) {
		if (branch[i].message?.role === "user") break;
		if (madeRoom(branch[i])) count++;
	}
	if (count < minimum) return 0;
	const seen = new Set<string>();
	let rounds = 0;
	let progress = true;
	for (let i = 0; i < branch.length; i++) {
		if (madeRoom(branch[i])) {
			rounds = progress ? 1 : rounds + 1;
			progress = false;
		} else if (addsNew(branch, i, seen)) progress = true;
	}
	return progress ? 0 : rounds;
}
