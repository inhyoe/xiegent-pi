/**
 * Progress updates shown as body text (issue #193).
 *
 * Claude Opus 5.5 and other recent Claude models write a short note for the user right before a
 * tool call (a "progress update"). The API returns it as its own `thinking` block, so pi draws it
 * in the grey thinking area and every xiegent check that reads `type: "text"` (replycheck, the
 * session view, notifications) sees no answer at all. In 1,157 such blocks from 2026-11-14 to
 * 11-18 sessions, every one sat right before a tool call and its message had no text block.
 *
 * Thinking blocks must go back to the API complete and unmodified (platform.claude.com, Thinking >
 * Preserving thinking blocks), so this module never touches them. Instead:
 * - `message_end`: after each progress-update block it inserts a text copy marked with
 *   `textSignature: NARRATION_COPY_SIGNATURE`. pi replaces the message in place, so the screen,
 *   the session file and later `message_end` handlers all see the copy as body text.
 * - `context`: before every model request it drops those marked copies, so the provider gets the
 *   assistant turn exactly as the model wrote it.
 *
 * A progress update is told apart by its signature: the first bytes of the decoded signature carry
 * the block kind ("narration" vs "thinking"). The signature is opaque to the API contract, so a
 * miss only means the old behaviour (no copy); it never changes what is sent.
 *
 * Off switch: XIEGENT_NARRATION=off. No pi runtime imports, so tests import this module directly.
 */
import { isOff } from "../shared/flags.ts";

export const NARRATION_COPY_SIGNATURE = "xiegent:narration-copy:v1";

/** Base64 characters decoded to find the block kind; the kind sits within the first ~40 bytes. */
const SIGNATURE_HEAD_CHARS = 64;

type Block = { type?: unknown; [key: string]: unknown };
type MessageLike = { role?: unknown; content?: unknown; [key: string]: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** True for a non-empty, non-redacted thinking block whose signature names it a narration block. */
export function isProgressUpdate(block: unknown): boolean {
	if (!isRecord(block) || block.type !== "thinking" || block.redacted === true) return false;
	if (typeof block.thinking !== "string" || block.thinking.trim() === "") return false;
	const signature = block.thinkingSignature;
	if (typeof signature !== "string" || signature.length < 16) return false;
	try {
		return Buffer.from(signature.slice(0, SIGNATURE_HEAD_CHARS), "base64").toString("latin1").includes("narration");
	} catch {
		return false;
	}
}

function isCopy(block: unknown): boolean {
	return isRecord(block) && block.type === "text" && block.textSignature === NARRATION_COPY_SIGNATURE;
}

/** Final report text is shared by the child's format guard and the lead's RPC result. */
export function assistantReportText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && !isCopy(block) && typeof block.text === "string" && block.text.trim()) {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

/**
 * The assistant message with a marked text copy after each progress-update block, or undefined
 * when nothing changes (not an assistant message, no progress update, or copies already there).
 * A progress update whose text already appears as an unmarked text block in the same message is
 * not copied again. Never mutates the input.
 */
export function withNarrationCopies<M extends MessageLike>(message: M): M | undefined {
	if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
	const content: unknown[] = message.content;
	const bodyTexts = new Set<string>();
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && !isCopy(block) && typeof block.text === "string") bodyTexts.add(block.text.trim());
	}
	const next: unknown[] = [];
	let added = 0;
	for (let i = 0; i < content.length; i++) {
		const block = content[i];
		next.push(block);
		if (!isProgressUpdate(block) || isCopy(content[i + 1])) continue;
		const text = String((block as Block).thinking).trim();
		if (bodyTexts.has(text)) continue;
		next.push({ type: "text", text, textSignature: NARRATION_COPY_SIGNATURE });
		added++;
	}
	return added === 0 ? undefined : { ...message, content: next };
}

/**
 * The message list without marked copies, or undefined when no message carries one. Only the
 * affected assistant messages are copied; every other message object is passed through as is.
 */
export function stripNarrationCopies<M extends MessageLike>(messages: readonly M[]): M[] | undefined {
	let changed = false;
	const out = messages.map((message) => {
		if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return message;
		const content: unknown[] = message.content;
		if (!content.some(isCopy)) return message;
		changed = true;
		return { ...message, content: content.filter((block) => !isCopy(block)) };
	});
	return changed ? out : undefined;
}

type NarrationApi = {
	on(event: "message_end", handler: (event: { message: MessageLike }) => { message: MessageLike } | undefined): unknown;
	on(event: "context", handler: (event: { messages: MessageLike[] }) => { messages: MessageLike[] } | undefined): unknown;
};

export function registerNarration(pi: NarrationApi, env: NodeJS.ProcessEnv = process.env): void {
	if (isOff("XIEGENT_NARRATION", env)) return;
	pi.on("message_end", (event) => {
		try {
			const message = withNarrationCopies(event.message);
			return message ? { message } : undefined;
		} catch {
			return undefined;
		}
	});
	// Always register context stripping when narration is on: even an assistant turn saved in an
	// earlier session gets its marked copies removed before the next model request.
	pi.on("context", (event) => {
		try {
			const messages = stripNarrationCopies(event.messages);
			return messages ? { messages } : undefined;
		} catch {
			return undefined;
		}
	});
}
