/**
 * Xiegent write guard: blocks a `write` that would replace an existing file
 * this session has not read (`read`), created (`write`), or changed
 * (`edit`) yet, unless an earlier tool result, or a command the model wrote
 * itself, holds the complete current text. The basename must be a whole path
 * component in that result or call, ignoring case on Windows and macOS.
 * New files pass and `edit` is never blocked here. Nested `write` calls
 * are checked too, but only top-level results count as having read a file
 * (a nested read's content never reached the model). Reads in the same
 * assistant response as the write do not count either (registry.ts batch
 * isolation). `XIEGENT_WRITE_GUARD=off` disables it, evaluated per event.
 *
 * Failure direction: malformed tool input and malformed `file://` URLs pass
 * (the write tool itself fails on them); every other failure inside the
 * write check — an unreadable target, an unexpected exception — blocks.
 * The reason is a fixed string: it echoes no path or content.
 */
import * as fs from "node:fs";
import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { MalformedFileUrlError, classifyTarget, resolvePiReadPath, resolvePiToolPath } from "./identity.ts";
import { batchOf, isKnown, isSessionOverflowed, markKnown, recordAssistantMessage } from "./registry.ts";

export const WRITE_GUARD_REASON =
	"The file you are writing already exists and has not been read in this session, so write would replace content you have not seen. Read it with the read tool first, or change it with the edit tool.";

export interface WriteGuardOptions {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	home?: string;
	realpath?: (p: string) => string;
	stat?: (p: string) => fs.Stats;
}

function sessionKeyOf(ctx: any): string {
	try {
		const id = ctx?.sessionManager?.getSessionId?.();
		return typeof id === "string" && id !== "" ? id : "(no-session)";
	} catch {
		return "(no-session)";
	}
}

function cwdOf(ctx: any): string {
	try {
		const cwd = ctx?.cwd;
		return typeof cwd === "string" && cwd !== "" ? cwd : process.cwd();
	} catch {
		return process.cwd();
	}
}

/**
 * The top-level call id a tool_call belongs to: a nested call (e.g. codemode)
 * carries `parentToolCallId: "tc2"` and `toolCallId: "tc2/1"`, while only
 * `"tc2"` appears in the assistant message — so the batch lookup must use
 * the parent id (or the part before the first `/`).
 */
function rootCallId(event: any): string | undefined {
	try {
		const parent = event?.parentToolCallId;
		const raw = typeof parent === "string" && parent !== "" ? parent : event?.toolCallId;
		if (typeof raw !== "string" || raw === "") return undefined;
		const root = raw.split("/", 1)[0];
		return root === "" ? undefined : root;
	} catch {
		return undefined;
	}
}

function namesFile(value: unknown, name: RegExp): boolean {
	if (typeof value === "string") return name.test(value);
	return value !== null && typeof value === "object" && Object.values(value).some((item) => namesFile(item, name));
}

/**
 * True when the model has the file's whole present text in front of it: an earlier result showed it (`cat`), or the model wrote it itself in an
 * earlier call (`cat > notes.md <<'EOF'`), and that call or result names the file.
 */
function shownBeforeCall(
	ctx: { sessionManager: { getBranch(): unknown } },
	resolved: string,
	callId: string | undefined,
	platform = process.platform,
): boolean {
	if (!callId) return false;
	const maxBytes = 256 * 1024;
	if (fs.statSync(resolved).size > maxBytes) return false;
	const bytes = fs.readFileSync(resolved);
	if (bytes.length > maxBytes) return false;
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).replaceAll("\r\n", "\n");
	if (!/\S(?:\s*\S){15}/u.test(text)) return false;
	let end = text.length;
	while (text[end - 1] === "\n") end--;
	const lines = `\n${text.slice(0, end)}\n`;

	const branch = ctx.sessionManager.getBranch();
	if (!Array.isArray(branch)) return false;
	const literal = basename(resolved).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const flags = platform === "win32" || platform === "darwin" ? "iu" : "u";
	const name = new RegExp(String.raw`(?<![\p{L}\p{Nd}._-])${literal}(?![\p{L}\p{Nd}._-])`, flags);
	const matchingResults = new Set<string>();
	const holdsText = (value: unknown): boolean =>
		typeof value === "string"
			? `\n${value.replaceAll("\r\n", "\n")}\n`.includes(lines)
			: value !== null && typeof value === "object" && Object.values(value).some(holdsText);
	// Sibling results can already be on the branch, but the model has not seen them yet.
	let beforeCall = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "compaction") break;
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (!Array.isArray(message.content)) continue;
		if (!beforeCall && message.role === "assistant") {
			beforeCall = message.content.some((part) => part.type === "toolCall" && part.id === callId);
		} else if (beforeCall && message.role === "toolResult") {
			if (!message.content.some((part) => part.type === "text" && `\n${part.text.replaceAll("\r\n", "\n")}\n`.includes(lines))) continue;
			if (message.content.some((part) => part.type === "text" && name.test(part.text))) return true;
			if (typeof message.toolCallId === "string" && message.toolCallId) matchingResults.add(message.toolCallId);
		} else if (beforeCall && message.role === "assistant") {
			for (const part of message.content) {
				if (part.type === "toolCall" && (matchingResults.has(part.id) || holdsText(part.arguments)) && namesFile(part.arguments, name)) return true;
			}
			matchingResults.clear();
		}
	}
	return false;
}

export default function xiegentWriteGuard(pi: ExtensionAPI, opts?: WriteGuardOptions): void {
	const env = opts?.env ?? process.env;
	const off = (): boolean => isOff("XIEGENT_WRITE_GUARD", env);
	const resolveOpts = { platform: opts?.platform, home: opts?.home };
	const classifyOpts = { platform: opts?.platform, realpath: opts?.realpath, stat: opts?.stat };

	pi.on("message_end", (event: any, ctx: any) => {
		try {
			if (off()) return undefined;
			if (event?.message?.role !== "assistant") return undefined;
			recordAssistantMessage(sessionKeyOf(ctx), event.message);
		} catch {
			// Bookkeeping only: never throw into the session.
		}
		return undefined;
	});

	pi.on("tool_call", (event: any, ctx: any) => {
		let isWrite = false;
		try {
			if (off()) return undefined;
			if (event?.toolName !== "write") return undefined;
			isWrite = true;
			const input = event?.input;
			if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
			const rawPath = (input as { path?: unknown }).path;
			if (typeof rawPath !== "string" || rawPath === "") return undefined;
			let resolved: string;
			try {
				resolved = resolvePiToolPath(rawPath, cwdOf(ctx), resolveOpts);
			} catch (e) {
				// A malformed file:// URL fails in the write tool itself with the
				// same throw, so it passes; anything else fails closed below.
				if (e instanceof MalformedFileUrlError) return undefined;
				throw e;
			}
			const res = classifyTarget(resolved, { mode: "check", ...classifyOpts });
			if (res.kind === "unreadable") return { block: true, reason: WRITE_GUARD_REASON };
			if (res.kind !== "file") return undefined;
			const sessionKey = sessionKeyOf(ctx);
			const callId = rootCallId(event);
			if (!isKnown(sessionKey, res.key, batchOf(sessionKey, callId)) && !shownBeforeCall(ctx, resolved, callId, opts?.platform)) {
				return { block: true, reason: WRITE_GUARD_REASON };
			}
			return undefined;
		} catch {
			return isWrite ? { block: true, reason: WRITE_GUARD_REASON } : undefined;
		}
	});

	pi.on("tool_result", (event: any, ctx: any) => {
		try {
			if (off()) return undefined;
			if (event?.parentToolCallId) return undefined;
			if (event?.isError) return undefined;
			const toolName = event?.toolName;
			if (toolName !== "read" && toolName !== "edit" && toolName !== "write") return undefined;
			const rawPath = event?.input?.path;
			if (typeof rawPath !== "string" || rawPath === "") return undefined;
			const sessionKey = sessionKeyOf(ctx);
			if (isSessionOverflowed(sessionKey)) return undefined;
			// `read` and `edit` may have opened another spelling.
			const resolved = (toolName === "write" ? resolvePiToolPath : resolvePiReadPath)(rawPath, cwdOf(ctx), resolveOpts);
			const res = classifyTarget(resolved, { mode: "fill", ...classifyOpts });
			if (res.kind === "file") markKnown(sessionKey, res.key, batchOf(sessionKey, event?.toolCallId));
		} catch {
			// Recording a read must never break the tool it followed.
		}
		return undefined;
	});
}
