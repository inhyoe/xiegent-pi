/**
 * recall-carry: hands recalled memory lines to the model without a request of
 * their own.
 *
 * Recall used to send each line as a message (sendMessage, steer while busy).
 * Landing right after the final reply, that made pi run one more model request
 * (4 of 109 recalls in the 11-17~18 session logs). Now the memory extension only
 * queues the lines (queueRecall) and shows them on screen; this sub puts them on
 * a model request that already happens: the end of the next tool result, else
 * the next run's start.
 *
 * A sub of its own, not part of ./index.ts, because the memory extension records
 * consent evidence and must never listen to tool_result (13-5: tool results are
 * never evidence; pinned by memory-consent 5-1). This sub only appends text and
 * reads nothing from the results it touches.
 *
 * The queue lives on globalThis: pi loads extensions through a jiti loader with
 * moduleCache off, so ./index.ts and this file may each see their own copy of
 * any module variable.
 *
 * On screen (showRecall) a line is a custom entry linked to the run's latest
 * top-level tool call (data.parentToolCallId), so pi-stereo-view shows it in
 * Activity under that call, not in Conversation as a ctx.ui.notify line. A
 * line recalled before the run's first call waits for that call; a run that
 * ends with no call gets it unlinked. Custom entries never reach the model.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { taskDepth } from "../shared/task-env.ts";

const QUEUE_KEY = Symbol.for("xiegent.memory.recall-queue.v1");
const VIEW_KEY = Symbol.for("xiegent.memory.recall-view.v1");
/** customType of the on-screen recall entry. */
export const RECALL_ENTRY = "xiegent-memory:recall";

interface RecallView {
	/** Lines recalled in a run before its first top-level tool call. */
	held: string[];
	/** The latest top-level tool call of the current (or last) run. */
	callId?: string;
	running: boolean;
	/** Set by the loaded recall-carry factory; undefined when pi has no appendEntry. False when the entry could not be written. */
	append?: (lines: string[], parentToolCallId?: string) => boolean;
	/** The latest shown batch has no entry, so /memory feedback must not rate an older one. Memory only; cleared by a recorded batch or session end. */
	unrecorded?: boolean;
}

function recallView(): RecallView {
	const g = globalThis as unknown as Record<symbol, RecallView | undefined>;
	let v = g[VIEW_KEY];
	if (!v || !Array.isArray(v.held)) {
		v = { held: [], running: false };
		g[VIEW_KEY] = v;
	}
	return v;
}

/**
 * Shows recalled lines in the transcript as a custom entry. Returns false when
 * no entry can be written (no factory loaded, pi lacks appendEntry, or
 * appendEntry threw), so the caller can fall back to a notify line.
 */
export function showRecall(lines: readonly string[]): boolean {
	const v = recallView();
	if (lines.length === 0) return false;
	if (!v.append) return recorded(v, false);
	if (v.callId !== undefined) return recorded(v, v.append([...lines], v.callId));
	if (v.running) {
		v.held.push(...lines);
		return true; // written when the run's first top-level call arrives
	}
	return recorded(v, v.append([...lines]));
}

function recorded(v: RecallView, ok: boolean): boolean {
	v.unrecorded = !ok;
	return ok;
}

/** Whether the latest shown recall batch failed to become an entry (feedback refuses then). */
export function latestRecallUnrecorded(): boolean {
	return recallView().unrecorded === true;
}

interface RecallQueue {
	lines: string[];
}

function recallQueue(): RecallQueue {
	const g = globalThis as unknown as Record<symbol, RecallQueue | undefined>;
	let q = g[QUEUE_KEY];
	if (!q || !Array.isArray(q.lines)) {
		q = { lines: [] };
		g[QUEUE_KEY] = q;
	}
	return q;
}

/** Queues recalled lines for the next model request that already happens. */
export function queueRecall(lines: readonly string[]): void {
	recallQueue().lines.push(...lines);
}

/** Drops lines no request carried (session end). */
export function clearRecall(): void {
	recallQueue().lines.length = 0;
}

function takeRecall(): string | undefined {
	const q = recallQueue();
	if (q.lines.length === 0) return undefined;
	const text = q.lines.join("\n");
	q.lines.length = 0;
	return text;
}

/** C0 (U+0000~U+001F), DEL (U+007F) and C1 (U+0080~U+009F): a raw one starts a terminal sequence. */
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;

/** Cells a code point may take: ASCII 1, anything else 2. An over-estimate, so a wrapped line never exceeds the width. */
function cells(ch: string): number {
	return (ch.codePointAt(0) ?? 0) < 0x80 ? 1 : 2;
}

/**
 * Wraps plain text to `width` cells, breaking at a space when the line has one. Control characters (ESC included)
 * and the C1 range U+0080~U+009F (ESC's 8-bit twin, U+009B, starts a terminal sequence) become spaces, so a note's
 * text cannot inject terminal sequences. No pi-tui import: the memory group loads with
 * only pi-coding-agent and typebox (tests stage it that way).
 */
export function wrapCells(text: string, width: number): string[] {
	const w = Math.max(2, Math.floor(Number.isFinite(width) ? width : 2));
	const out: string[] = [];
	for (const raw of text.split("\n")) {
		let line: string[] = [];
		let used = 0;
		let lastSpace = -1;
		for (const ch of Array.from(raw)) {
			const c = CONTROL_CHARS.test(ch) ? " " : ch;
			const n = cells(c);
			if (used + n > w && line.length > 0) {
				// A break at a space past index 0 drops at least 2 cells, so the rest plus this char still fits.
				if (lastSpace > 0) {
					out.push(line.slice(0, lastSpace).join(""));
					line = line.slice(lastSpace + 1);
				} else {
					out.push(line.join(""));
					line = [];
				}
				used = line.reduce((sum, x) => sum + cells(x), 0);
				lastSpace = line.lastIndexOf(" ");
			}
			line.push(c);
			used += n;
			if (c === " ") lastSpace = line.length - 1;
		}
		out.push(line.join(""));
	}
	return out;
}

/**
 * pi's custom-entry API (docs/extensions.md: appendEntry, registerEntryRenderer). Optional here: the typecheck
 * stub does not declare it, and a host without it gets the notify line instead.
 */
interface EntryHost {
	appendEntry?: (customType: string, data?: unknown) => void;
	registerEntryRenderer?: (
		customType: string,
		renderer: (entry: { data?: { lines?: unknown } }, options: unknown, theme: { fg(color: string, text: string): string }) => unknown,
	) => void;
}

export default function recallCarry(pi: ExtensionAPI): void {
	if (taskDepth() >= 1) return; // the memory extension registers nothing in a child either
	const view = recallView();
	const host: EntryHost = pi as ExtensionAPI & EntryHost;
	const { appendEntry, registerEntryRenderer } = host;
	if (typeof appendEntry === "function" && typeof registerEntryRenderer === "function") {
		registerEntryRenderer.call(pi, RECALL_ENTRY, (entry, _options, theme) => {
			const raw = entry.data?.lines;
			const lines = Array.isArray(raw) ? raw.filter((l): l is string => typeof l === "string") : [];
			if (lines.length === 0) return undefined;
			// A pi-tui Component: render(width) lines, each within width once ANSI is stripped.
			return { render: (width: number) => wrapCells(lines.join("\n"), width).map((l) => theme.fg("dim", l)), invalidate: () => {} };
		});
		view.append = (lines, parentToolCallId) => {
			try {
				appendEntry.call(pi, RECALL_ENTRY, parentToolCallId === undefined ? { lines } : { lines, parentToolCallId });
				return true;
			} catch {
				return false; // the caller shows a notify line instead; the model still gets the lines
			}
		};
	} else view.append = undefined;
	/** The notify fallback for the held lines, on the ctx the flushing handler got. */
	const notifyHeld = (ctx: unknown, lines: readonly string[]) => {
		try {
			const ui = (ctx as { ui?: { notify?: (text: string, level: string) => void } } | undefined)?.ui;
			ui?.notify?.(lines.join("\n"), "info");
		} catch {
			/* a handler must not throw; the model still gets the lines */
		}
	};
	const flushHeld = (ctx: unknown, parentToolCallId?: string) => {
		if (view.held.length === 0) return;
		const lines = view.held.splice(0);
		const ok = view.append?.(lines, parentToolCallId);
		if (ok !== undefined) recorded(view, ok);
		if (ok === false) notifyHeld(ctx, lines);
	};
	// A nested call (codemode script) is drawn under its top-level caller, so only top-level ids link.
	pi.on("tool_call", (event, ctx) => {
		if ((event as { parentToolCallId?: unknown }).parentToolCallId) return undefined;
		if (typeof event.toolCallId !== "string" || event.toolCallId === "") return undefined;
		view.callId = event.toolCallId;
		flushHeld(ctx, view.callId);
		return undefined;
	});
	pi.on("agent_end", (_event, ctx) => {
		view.running = false;
		flushHeld(ctx, view.callId);
	});
	pi.on("tool_result", (event) => {
		// A nested call's result reaches only the calling tool (a codemode script), not the model.
		if ((event as { parentToolCallId?: unknown }).parentToolCallId) return undefined;
		const text = takeRecall();
		if (text === undefined) return undefined;
		const content = Array.isArray(event.content) ? event.content : [];
		return {
			content: [...content, { type: "text" as const, text: `\n[xiegent-memory:recall]\n${text}` }],
			structuredContent: event.structuredContent,
		};
	});
	// Lines no tool result carried (the run ended first) go with the next run's
	// own start, hidden: they were shown on screen when recalled.
	pi.on("before_agent_start", () => {
		// A new run: its prompt's recall waits for this run's first call.
		view.running = true;
		view.callId = undefined;
		const text = takeRecall();
		if (text === undefined) return undefined;
		return { message: { customType: "xiegent-memory:recall", content: text, display: false } };
	});
	pi.on("session_shutdown", () => {
		clearRecall();
		view.held.length = 0;
		view.callId = undefined;
		view.running = false;
		view.unrecorded = false;
		// append stays: on /reload the next factory may already have replaced it.
	});
}
