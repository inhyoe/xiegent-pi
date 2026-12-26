/**
 * Xiegent redact: masks high-confidence secrets in tool output before it reaches the model
 * (and the session file), and stops the model from writing a mask placeholder back into a file.
 *
 * The secret patterns and masking functions live in ../shared/redact.ts (the single place
 * for them); this file only wires them into pi hooks. `redact` is re-exported so existing
 * importers of this entry file keep working.
 */
import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isUnreachableNetworkPath } from "../../shared/network.ts";
import { piToolTarget } from "../../shared/pi-path.ts";
import { redact } from "../../shared/redact.ts";

export { redact };

export default function xiegentRedact(pi: ExtensionAPI) {
	pi.on("tool_result", (event) => {
		let total = 0;
		const content = event.content.map((part) => {
			if (part.type !== "text") return part;
			const r = redact(part.text);
			total += r.count;
			return r.count ? { ...part, text: r.text } : part;
		});
		if (!total) return;
		const note = { type: "text" as const, text: `\n[xiegent-redact: ${total} secret value(s) masked. Do not copy [REDACTED:*] placeholders into files.]` };
		return { content: [...content, note] };
	});

	// A placeholder written back would silently destroy the real secret in that file. Block only when
	// the change ADDS placeholders, so files that legitimately contain the marker stay editable.
	const marks = (s: unknown) => (typeof s === "string" ? s.split("[REDACTED:").length - 1 : 0);
	pi.on("tool_call", (event, ctx) => {
		const input = (event.input ?? {}) as Record<string, any>;
		let added = 0;
		if (event.toolName === "edit") {
			const edits: any[] = Array.isArray(input.edits) ? input.edits : [input];
			for (const e of edits) added += marks(e?.newText) - marks(e?.oldText);
		} else if (event.toolName === "write") {
			let before = 0;
			try {
				const file = piToolTarget(event.toolName, String(input.path ?? ""), ctx.cwd);
				if (marks(input.content) > 0 && !isUnreachableNetworkPath(file)) before = marks(fs.readFileSync(file, "utf8"));
			} catch {}
			added = marks(input.content) - before;
		} else return;
		if (added <= 0) return;
		return {
			block: true,
			reason: "The content contains a [REDACTED:*] placeholder from masked tool output. Writing it would overwrite the real secret. Edit around the secret instead, or ask the user.",
		};
	});
}
