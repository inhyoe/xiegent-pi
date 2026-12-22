/**
 * Calls that a tool made to other tools while it ran (a codemode script). Pi keeps them only as the `nestedCalls` record on
 * the calling tool's result message: they are neither tool calls nor tool results of the transcript, so a reader that asks
 * what a session edited or saved has to look here too. The record has no results.
 * No pi imports: tests import this module directly.
 */
export interface NestedCall {
	name: string;
	args: Record<string, unknown>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** The nested calls of a tool result message that ended without an error, in the order they were made. */
export function nestedCallsOf(message: unknown): NestedCall[] {
	if (!isRecord(message) || message.role !== "toolResult" || !isRecord(message.nestedCalls)) return [];
	const { calls } = message.nestedCalls;
	if (!Array.isArray(calls)) return [];
	const out: NestedCall[] = [];
	for (const c of calls as unknown[]) {
		if (isRecord(c) && c.status === "ok" && typeof c.name === "string") out.push({ name: c.name, args: isRecord(c.arguments) ? c.arguments : {} });
	}
	return out;
}
