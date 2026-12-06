/**
 * Observe-only duplicate counter for sub-agent tool results (plans/tool-optimization.md, D1).
 * The parent feeds it the child's tool_execution_start/end events; it never changes results or blocks calls.
 */
import { createHash } from "node:crypto";

const DUP_TOOLS = new Set(["read", "grep", "find", "ls"]);

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** JSON with object keys sorted, so the same arguments in a different order give the same key. */
function stableJson(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
	if (v && typeof v === "object") {
		const o = v as Record<string, unknown>;
		return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(",")}}`;
	}
	return JSON.stringify(v) ?? "null";
}

/**
 * Counts results that repeat the output of an earlier identical call (same tool, same arguments) within
 * one child attempt. Only hashes of the call and of its output are kept, in memory, so arguments such as a
 * grep pattern containing a secret are not retained. Error results and results with non-text parts
 * (images) are never counted.
 */
export class DupCounter {
	private keys = new Map<string, string>(); // toolCallId -> hash of the call
	private seen = new Map<string, Set<string>>(); // hash of the call -> output hashes
	count = 0;

	start(toolCallId: string, toolName: string, args: unknown): void {
		if (DUP_TOOLS.has(toolName)) this.keys.set(toolCallId, sha256(`${toolName}\n${stableJson(args ?? {})}`));
	}

	/** Returns true when this result duplicates an earlier one. */
	end(toolCallId: string, content: unknown, isError: boolean): boolean {
		const key = this.keys.get(toolCallId);
		this.keys.delete(toolCallId);
		if (!key || isError || !Array.isArray(content)) return false;
		if (content.some((p) => p?.type !== "text")) return false;
		const hash = sha256(content.map((p) => String(p.text ?? "")).join("\n"));
		let hashes = this.seen.get(key);
		if (!hashes) this.seen.set(key, (hashes = new Set()));
		if (hashes.has(hash)) {
			this.count++;
			return true;
		}
		hashes.add(hash);
		return false;
	}
}
