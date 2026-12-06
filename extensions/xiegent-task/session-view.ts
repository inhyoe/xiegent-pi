/**
 * Pure helpers for reviewer visibility (widget / `/tasks` rows) and the read-only child session
 * viewer (Requirements 1-4 of docs/specs/2026-11-15-reviewer-row-session-view-design.md).
 *
 * Defensive purpose: child session transcripts are untrusted text drawn to the terminal, so
 * sanitizeTerminalText() strips ANSI/OSC/CSI escape sequences, C0 (except \n/\t), C1 (including
 * single-byte CSI \x9b), and DEL across the whole raw string BEFORE line splitting or truncation,
 * reads at most the trailing 512 KiB of a session file, drops any truncated first line and
 * malformed JSON lines, and caps rendered lines at 2,000.
 *
 * The full-screen agent view's record area draws the same entries with pi's own chat components
 * (Requirements 5-7 of docs/specs/2026-11-15-agent-view-native-render-design.md, createNativeRecord below);
 * transcriptToLines/loadSessionViewLines stay as the plain-text form for the /tasks dialog and for a host
 * that does not export those components.
 *
 * No @earendil-works/* imports: index.ts passes truncateToWidth and the pi module in, and tests import directly.
 */
import * as fs from "node:fs";
import { type ChildState, type DisplayItem, isDone } from "./child-run.ts";
import { type Fg, elapsed, idleFor, statusIcon, tps, usageLine } from "./render.ts";

export const MAX_TAIL_BYTES = 512 * 1024;
export const MAX_VIEW_LINES = 2000;
export const MAX_USER_LINES = 20;
export const MAX_TOOL_RESULT_LINES = 10;
export const MAX_TOOL_ARG_CHARS = 160;
export const WIDGET_SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export const MSG_NO_SESSION = "세션 기록이 없습니다";
export const MSG_READ_ERROR = "세션 기록을 읽지 못했습니다";

/**
 * Strips ANSI/OSC/CSI/DCS/ESC sequences, C0 controls (except \n and \t), DEL (0x7F),
 * and all C1 controls (U+0080..U+009F, including single-byte CSI \x9b). Replaces \t with 2 spaces.
 * Must be applied to the whole raw text BEFORE any line splitting or length truncation.
 */
export function sanitizeTerminalText(raw: unknown): string {
	let s = typeof raw === "string" ? raw : raw == null ? "" : String(raw);
	s = s.replace(/\r\n/g, "\n");
	// 7-bit OSC (ESC ] ... BEL | ESC \ | 0x9C) and 8-bit OSC (0x9D ...)
	s = s.replace(/\x1b\][^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?/g, "");
	s = s.replace(/\x9d[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?/g, "");
	// DCS / SOS / PM / APC sequences (7-bit and 8-bit)
	s = s.replace(/\x1b[PX^_][^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?/g, "");
	s = s.replace(/[\x90\x98\x9e\x9f][^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?/g, "");
	// CSI: 7-bit (ESC [ ...) and 8-bit single-byte CSI (\x9b ...)
	s = s.replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, "");
	s = s.replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*$/g, "");
	s = s.replace(/\x9b[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, "");
	// Other ESC sequences and stray ESC
	s = s.replace(/\x1b[\x20-\x2f]*[\x30-\x7e]/g, "");
	s = s.replace(/\x1b/g, "");
	// Remaining C0 (except \n=0x0A, \t=0x09), DEL (0x7F), and all C1 (0x80..0x9F)
	s = s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
	// Tabs -> 2 spaces
	s = s.replace(/\t/g, "  ");
	return s;
}

export type SessionTailResult =
	| { status: "ok"; text: string; truncated: boolean }
	| { status: "missing" }
	| { status: "error"; error: string };

/**
 * Reads at most the last `maxBytes` (default 512 KiB) of a JSONL session file.
 * When the file is larger than `maxBytes`, drops the potentially cut first line.
 */
export function readSessionTail(filePath: string | undefined, maxBytes = MAX_TAIL_BYTES): SessionTailResult {
	if (!filePath) return { status: "missing" };
	let fd: number | undefined;
	try {
		fd = fs.openSync(filePath, "r");
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) return { status: "error", error: "not a regular file" };
		const size = stat.size;
		if (size <= 0) return { status: "ok", text: "", truncated: false };
		const toRead = Math.min(size, maxBytes);
		const offset = size - toRead;
		const buf = Buffer.allocUnsafe(toRead);
		let totalRead = 0;
		while (totalRead < toRead) {
			const n = fs.readSync(fd, buf, totalRead, toRead - totalRead, offset + totalRead);
			if (n <= 0) break;
			totalRead += n;
		}
		let text = buf.subarray(0, totalRead).toString("utf8");
		const truncated = offset > 0;
		if (truncated) {
			const nl = text.indexOf("\n");
			text = nl >= 0 ? text.slice(nl + 1) : "";
		}
		return { status: "ok", text, truncated };
	} catch (e) {
		const code = (e as NodeJS.ErrnoException | null)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
		return { status: "error", error: e instanceof Error ? e.message : String(e) };
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch { /* ignore */ }
		}
	}
}

function extractTextContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string") {
			parts.push((block as { text: string }).text);
		}
	}
	return parts.join("\n");
}

function sanitizeJsonValue(v: unknown): unknown {
	if (typeof v === "string") return sanitizeTerminalText(v);
	if (Array.isArray(v)) return v.map(sanitizeJsonValue);
	if (v && typeof v === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
			out[sanitizeTerminalText(k)] = sanitizeJsonValue(val);
		}
		return out;
	}
	return v;
}

function summarizeToolArgs(rawArgs: unknown): string {
	if (rawArgs === undefined || rawArgs === null) return "";
	let serialized: string;
	try {
		serialized = typeof rawArgs === "string" ? sanitizeTerminalText(rawArgs) : JSON.stringify(sanitizeJsonValue(rawArgs));
	} catch {
		serialized = sanitizeTerminalText(rawArgs);
	}
	const single = sanitizeTerminalText(serialized).replace(/\s+/g, " ").trim();
	if (!single || single === "{}") return "";
	return single.length > MAX_TOOL_ARG_CHARS ? `${single.slice(0, MAX_TOOL_ARG_CHARS)}...` : single;
}

/**
 * Parses JSONL session lines into display lines (user up to 20 lines, assistant text,
 * tool call name + 1-line args summary, toolResult up to 10 lines + omitted count).
 * Sanitizes each whole string BEFORE splitting or truncating, skips malformed JSON lines,
 * and caps the returned array at `maxLines` (default 2,000) with a leading omission line.
 */
export function transcriptToLines(rawJsonl: string, maxLines = MAX_VIEW_LINES): string[] {
	const out: string[] = [];
	for (const rawLine of rawJsonl.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const rec = entry as { type?: unknown; message?: unknown };
		if (rec.type !== "message" || !rec.message || typeof rec.message !== "object" || Array.isArray(rec.message)) continue;
		const msg = rec.message as { role?: unknown; content?: unknown; toolName?: unknown; isError?: unknown };
		const role = msg.role;

		if (role === "user") {
			const clean = sanitizeTerminalText(extractTextContent(msg.content));
			if (!clean.trim()) continue;
			const lines = clean.split("\n");
			const kept = lines.slice(0, MAX_USER_LINES);
			out.push("[user]");
			for (const l of kept) out.push(`  ${l}`);
			if (lines.length > kept.length) out.push(`  … ${lines.length - kept.length}줄 더`);
			continue;
		}

		if (role === "assistant") {
			if (typeof msg.content === "string") {
				const clean = sanitizeTerminalText(msg.content);
				if (clean.trim()) {
					out.push("[assistant]");
					for (const l of clean.split("\n")) out.push(`  ${l}`);
				}
				continue;
			}
			if (!Array.isArray(msg.content)) continue;
			let headerEmitted = false;
			for (const block of msg.content) {
				if (!block || typeof block !== "object") continue;
				const b = block as { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown; args?: unknown };
				if (b.type === "text" && typeof b.text === "string") {
					const clean = sanitizeTerminalText(b.text);
					if (!clean.trim()) continue;
					if (!headerEmitted) {
						out.push("[assistant]");
						headerEmitted = true;
					}
					for (const l of clean.split("\n")) out.push(`  ${l}`);
				} else if (b.type === "toolCall" && typeof b.name === "string") {
					const toolName = sanitizeTerminalText(b.name).replace(/\n/g, " ").trim() || "tool";
					const argSummary = summarizeToolArgs(b.arguments ?? b.args);
					if (!headerEmitted) {
						out.push("[assistant]");
						headerEmitted = true;
					}
					out.push(argSummary ? `  → ${toolName} ${argSummary}` : `  → ${toolName}`);
				}
			}
			continue;
		}

		if (role === "toolResult") {
			const toolName = typeof msg.toolName === "string" && msg.toolName ? sanitizeTerminalText(msg.toolName).replace(/\n/g, " ").trim() : "";
			const errTag = msg.isError ? " (error)" : "";
			const head = toolName ? `[toolResult: ${toolName}${errTag}]` : `[toolResult${errTag}]`;
			const clean = sanitizeTerminalText(extractTextContent(msg.content));
			const lines = clean ? clean.split("\n") : [];
			const kept = lines.slice(0, MAX_TOOL_RESULT_LINES);
			out.push(head);
			for (const l of kept) out.push(`  ${l}`);
			if (lines.length > kept.length) out.push(`  … ${lines.length - kept.length}줄 더`);
		}
	}

	if (out.length > maxLines && maxLines >= 2) {
		const kept = out.slice(-(maxLines - 1));
		const omitted = out.length - kept.length;
		return [`… 이전 ${omitted}줄 생략`, ...kept];
	}
	return out;
}

export type SessionViewLoadResult =
	| { status: "ok"; lines: string[] }
	| { status: "missing"; lines: string[] }
	| { status: "error"; lines: string[] };

export function loadSessionViewLines(filePath: string | undefined, opts?: { maxBytes?: number; maxLines?: number }): SessionViewLoadResult {
	const tail = readSessionTail(filePath, opts?.maxBytes ?? MAX_TAIL_BYTES);
	if (tail.status === "missing") return { status: "missing", lines: [MSG_NO_SESSION] };
	if (tail.status === "error") return { status: "error", lines: [MSG_READ_ERROR] };
	return { status: "ok", lines: transcriptToLines(tail.text, opts?.maxLines ?? MAX_VIEW_LINES) };
}

// ---------------------------------------------------------------------------------------------
// Native record area: session entries drawn with pi's chat components.
// ---------------------------------------------------------------------------------------------

export interface NativePart {
	render(width: number): string[];
}
type NativeBlock =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id: string; name: string; arguments: unknown };
interface NativeAssistantMessage {
	role: "assistant";
	content: NativeBlock[];
	api: string;
	provider: string;
	model: string;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } };
	stopReason: string;
	errorMessage?: string;
	timestamp: number;
}
interface NativeAssistantPart extends NativePart {
	updateContent(message: NativeAssistantMessage, isStreaming?: boolean): void;
}
interface NativeToolPart extends NativePart {
	updateResult(result: { content: Array<{ type: "text"; text: string }>; isError: boolean }): void;
}
interface NativeBashPart extends NativePart {
	appendOutput(chunk: string): void;
	setComplete(exitCode: number | undefined, cancelled: boolean, truncationResult?: { truncated: boolean }, fullOutputPath?: string): void;
}
interface NativeCustomMessage {
	role: "custom";
	customType: string;
	content: string;
	display: boolean;
	timestamp: number;
}

/** The pi chat components (exports of @earendil-works/pi-coding-agent) the record area needs. */
export interface PiChatModule {
	UserMessageComponent: new (text: string, markdownTheme: unknown, outputPad: number) => NativePart;
	AssistantMessageComponent: new (message: undefined, hideThinkingBlock: boolean, markdownTheme: unknown, hiddenThinkingLabel: undefined, outputPad: number) => NativeAssistantPart;
	ToolExecutionComponent: new (toolName: string, toolCallId: string, args: unknown, options: { outputPad: number }, toolDefinition: unknown, ui: unknown, cwd: string) => NativeToolPart;
	BashExecutionComponent: new (command: string, ui: unknown, excludeFromContext: boolean, outputPad: number) => NativeBashPart;
	CustomMessageComponent: new (message: NativeCustomMessage, customRenderer: undefined, markdownTheme: unknown, outputPad: number) => NativePart;
	/** Optional: pi's tool definitions (renderers) for the built-in tools; older hosts lack them. */
	createReadToolDefinition?: (cwd: string) => unknown;
	createBashToolDefinition?: (cwd: string) => unknown;
	createWriteToolDefinition?: (cwd: string) => unknown;
	createEditToolDefinition?: (cwd: string) => unknown;
	createGrepToolDefinition?: (cwd: string) => unknown;
	createFindToolDefinition?: (cwd: string) => unknown;
	createLsToolDefinition?: (cwd: string) => unknown;
}

const BUILTIN_TOOL_FACTORIES: Record<string, string> = {
	read: "createReadToolDefinition",
	bash: "createBashToolDefinition",
	write: "createWriteToolDefinition",
	edit: "createEditToolDefinition",
	grep: "createGrepToolDefinition",
	find: "createFindToolDefinition",
	ls: "createLsToolDefinition",
};

const PI_CHAT_PARTS = ["UserMessageComponent", "AssistantMessageComponent", "ToolExecutionComponent", "BashExecutionComponent", "CustomMessageComponent"];

/** True when the host exports every chat component the record area needs (older hosts and the test stubs do not). */
export function hasPiChatParts(m: unknown): m is PiChatModule {
	if (!m || typeof m !== "object") return false;
	const exports = m as Record<string, unknown>;
	return PI_CHAT_PARTS.every((name) => typeof exports[name] === "function");
}

export interface NativeViewOptions {
	pi: PiChatModule;
	/** The TUI the ctx.ui.custom callback received: the components request renders through it. */
	ui: unknown;
	markdownTheme: unknown;
	hideThinkingBlock: boolean;
	outputPad: number;
	sessionFile: (agentId: string) => string | undefined;
}

export interface LeadRenderSettings {
	hideThinkingBlock: boolean;
	outputPad: number;
	codeBlockIndent: string;
}

/** The lead chat's thinking-hide, padding and code-indent settings out of pi's effective settings (global + project + overrides); pi's defaults for what is absent. */
export function readLeadRenderSettings(effectiveSettings: unknown): LeadRenderSettings {
	const out: LeadRenderSettings = { hideThinkingBlock: false, outputPad: 1, codeBlockIndent: "  " };
	if (!isRecord(effectiveSettings)) return out;
	if (typeof effectiveSettings.hideThinkingBlock === "boolean") out.hideThinkingBlock = effectiveSettings.hideThinkingBlock;
	if (effectiveSettings.outputPad === 0) out.outputPad = 0;
	const markdown = effectiveSettings.markdown;
	if (isRecord(markdown) && typeof markdown.codeBlockIndent === "string") out.codeBlockIndent = markdown.codeBlockIndent;
	return out;
}

interface NativeCall {
	id: string;
	name: string;
	args: unknown;
}
type NativeEntry =
	| { kind: "user"; text: string }
	| { kind: "assistant"; message: NativeAssistantMessage; calls: NativeCall[] }
	| { kind: "toolResult"; callId: string; content: Array<{ type: "text"; text: string }>; isError: boolean }
	| { kind: "bash"; command: string; output: string; exitCode: number | undefined; cancelled: boolean; truncated: boolean; fullOutputPath: string | undefined; excludeFromContext: boolean }
	| { kind: "custom"; customType: string; content: string };
type PartEntry = Exclude<NativeEntry, { kind: "toolResult" }>;
interface ParsedNativeEntry {
	id: string | undefined;
	entry: NativeEntry;
}

const ASSISTANT_DEFAULTS = {
	api: "",
	provider: "",
	model: "",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	timestamp: 0,
};
const STOP_REASONS = new Set(["stop", "length", "toolUse", "error", "aborted"]);
/** Harness progress lines that ChildState.items carries next to the child's own output (retry.ts); the session file never has them. */
const HARNESS_PROGRESS = /^(?:attempt \d+ failed\b|model .+ is not known to pi; skipped to the next model$)/;
/** pi marks user and assistant blocks with OSC 133 terminal-prompt zones; their BEL byte has no place in a record area that must hold no control bytes. */
const PROMPT_ZONE_MARKS = /\x1b\]133;[^\x07\x1b]*(?:\x07|\x1b\\)/g;

function isRecord(v: unknown): v is Record<string, unknown> {
	return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function userText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((b) => (isRecord(b) && b.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
}

function oneLine(raw: unknown): string {
	return sanitizeTerminalText(raw).replace(/\s+/g, " ").trim();
}

function customEntry(rec: Record<string, unknown>): NativeEntry | null {
	if (!rec.display || typeof rec.customType !== "string") return null;
	return { kind: "custom", customType: oneLine(rec.customType), content: sanitizeTerminalText(extractTextContent(rec.content)) };
}

/** Session JSONL line -> sanitized entry; null for lines the record area skips (broken JSON, other entry types). */
function parseNativeEntry(line: string): ParsedNativeEntry | null {
	try {
		const rec: unknown = JSON.parse(line);
		if (!isRecord(rec)) return null;
		const id = typeof rec.id === "string" && rec.id ? rec.id : undefined;
		if (rec.type === "custom_message") {
			const entry = customEntry(rec);
			return entry ? { id, entry } : null;
		}
		if (rec.type !== "message" || !isRecord(rec.message)) return null;
		const msg = rec.message;
		if (msg.role === "user") {
			const text = sanitizeTerminalText(userText(msg.content));
			return text.trim() ? { id, entry: { kind: "user", text } } : null;
		}
		if (msg.role === "assistant") {
			const blocks: unknown[] = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : Array.isArray(msg.content) ? msg.content : [];
			const content: NativeBlock[] = [];
			const calls: NativeCall[] = [];
			for (const b of blocks) {
				if (!isRecord(b)) continue;
				if (b.type === "text" && typeof b.text === "string") {
					content.push({ type: "text", text: sanitizeTerminalText(b.text) });
				} else if (b.type === "thinking" && typeof b.thinking === "string") {
					content.push({ type: "thinking", thinking: sanitizeTerminalText(b.thinking) });
				} else if (b.type === "toolCall" && typeof b.name === "string") {
					const call = { id: typeof b.id === "string" && b.id ? sanitizeTerminalText(b.id) : `call#${calls.length}`, name: oneLine(b.name) || "tool", args: sanitizeJsonValue(b.arguments ?? b.args ?? {}) };
					calls.push(call);
					content.push({ type: "toolCall", id: call.id, name: call.name, arguments: call.args });
				}
			}
			const stopReason = typeof msg.stopReason === "string" && STOP_REASONS.has(msg.stopReason) ? msg.stopReason : "stop";
			const message: NativeAssistantMessage = { role: "assistant", content, ...ASSISTANT_DEFAULTS, stopReason };
			if (typeof msg.errorMessage === "string") message.errorMessage = sanitizeTerminalText(msg.errorMessage);
			return { id, entry: { kind: "assistant", message, calls } };
		}
		if (msg.role === "toolResult") {
			const callId = typeof msg.toolCallId === "string" ? sanitizeTerminalText(msg.toolCallId) : "";
			if (!callId) return null;
			const content: Array<{ type: "text"; text: string }> = [];
			if (Array.isArray(msg.content)) {
				for (const b of msg.content) {
					if (isRecord(b) && b.type === "text" && typeof b.text === "string") content.push({ type: "text", text: sanitizeTerminalText(b.text) });
				}
			}
			return { id, entry: { kind: "toolResult", callId, content, isError: msg.isError === true } };
		}
		if (msg.role === "bashExecution") {
			if (typeof msg.command !== "string") return null;
			return {
				id,
				entry: {
					kind: "bash",
					command: sanitizeTerminalText(msg.command),
					output: typeof msg.output === "string" ? sanitizeTerminalText(msg.output) : "",
					exitCode: typeof msg.exitCode === "number" ? msg.exitCode : undefined,
					cancelled: msg.cancelled === true,
					truncated: msg.truncated === true,
					fullOutputPath: typeof msg.fullOutputPath === "string" ? oneLine(msg.fullOutputPath) : undefined,
					excludeFromContext: msg.excludeFromContext === true,
				},
			};
		}
		if (msg.role === "custom") {
			const entry = customEntry(msg);
			return entry ? { id, entry } : null;
		}
	} catch { /* a line that cannot be parsed or sanitized is skipped like a broken one */ }
	return null;
}

function toolSignature(name: string, args: unknown): string {
	return `${name}\0${JSON.stringify(args)}`;
}

/** The assistant message ChildState.items holds beyond what the session file already shows: everything after the newest reflected item. */
function liveAssistantEntry(items: readonly DisplayItem[], fileTexts: Set<string>, fileTools: Set<string>): Extract<NativeEntry, { kind: "assistant" }> | undefined {
	let reflected = -1;
	for (let i = items.length - 1; i >= 0 && reflected < 0; i--) {
		const item = items[i]!;
		if (item.type === "text") {
			if (!HARNESS_PROGRESS.test(oneLine(item.text)) && fileTexts.has(sanitizeTerminalText(item.text).trim())) reflected = i;
		} else if (fileTools.has(toolSignature(oneLine(item.name) || "tool", sanitizeJsonValue(item.args)))) {
			reflected = i;
		}
	}
	const content: NativeBlock[] = [];
	const calls: NativeCall[] = [];
	for (const item of items.slice(reflected + 1)) {
		if (item.type === "text") {
			const text = sanitizeTerminalText(item.text);
			if (text.trim() && !HARNESS_PROGRESS.test(oneLine(text))) content.push({ type: "text", text });
		} else {
			const call = { id: `live:${calls.length}`, name: oneLine(item.name) || "tool", args: sanitizeJsonValue(item.args) };
			calls.push(call);
			content.push({ type: "toolCall", id: call.id, name: call.name, arguments: call.args });
		}
	}
	if (content.length === 0) return undefined;
	return { kind: "assistant", message: { role: "assistant", content, ...ASSISTANT_DEFAULTS, stopReason: "stop" }, calls };
}

function harnessProgressLines(items: readonly DisplayItem[]): string[] {
	const out: string[] = [];
	for (const item of items) {
		if (item.type !== "text") continue;
		const line = oneLine(item.text);
		if (HARNESS_PROGRESS.test(line)) out.push(line);
	}
	return out;
}

interface ToolSlot {
	callId: string;
	argsSig: string;
	comp: NativeToolPart;
	resultSig?: string;
}
interface RecordPart {
	key: string;
	sig: string;
	main: NativePart;
	assistant?: NativeAssistantPart;
	slots: ToolSlot[];
}

export interface NativeRecord {
	/** Re-reads the session file and brings the components up to date: new entries get new components, known ones are kept. */
	refresh(state: ChildState | undefined): void;
	/** The record area's lines at `width`: the components' lines in order, then the harness progress lines. Cached until something changes. */
	lines(width: number): string[];
}

export function createNativeRecord(native: NativeViewOptions, opts: { sessionFile: () => string | undefined; dim: (text: string) => string }): NativeRecord {
	const { pi, ui, markdownTheme, hideThinkingBlock, outputPad } = native;
	let status: SessionViewLoadResult["status"] = "ok";
	let parts: RecordPart[] = [];
	let live: RecordPart | undefined;
	let progress: string[] = [];
	let parsedLines = new Map<string, ParsedNativeEntry | null>();
	let version = 0;
	let cache: { width: number; version: number; lines: string[] } | undefined;

	const toolDefinitions = new Map<string, unknown>();
	/** pi's own definition for a built-in tool (used only for rendering), or undefined for other tools or when the host cannot make one. */
	const toolDefinition = (name: string, cwd: string): unknown => {
		const factoryName = Object.hasOwn(BUILTIN_TOOL_FACTORIES, name) ? BUILTIN_TOOL_FACTORIES[name] : undefined;
		if (!factoryName) return undefined;
		const cacheKey = `${name}\0${cwd}`;
		if (toolDefinitions.has(cacheKey)) return toolDefinitions.get(cacheKey);
		let def: unknown;
		try {
			const factory = (pi as unknown as Record<string, unknown>)[factoryName];
			def = typeof factory === "function" ? (factory as (dir: string) => unknown)(cwd) : undefined;
		} catch {
			def = undefined;
		}
		toolDefinitions.set(cacheKey, def);
		return def;
	};

	const syncAssistant = (part: RecordPart, assistant: NativeAssistantPart, sig: string, e: Extract<NativeEntry, { kind: "assistant" }>, streaming: boolean, cwd: string): RecordPart => {
		assistant.updateContent(e.message, streaming);
		const known = new Map(part.slots.map((s) => [s.callId, s]));
		const slots: ToolSlot[] = [];
		for (const c of e.calls) {
			if (slots.some((s) => s.callId === c.id)) continue;
			const argsSig = JSON.stringify(c.args);
			const old = known.get(c.id);
			slots.push(old && old.argsSig === argsSig ? old : { callId: c.id, argsSig, comp: new pi.ToolExecutionComponent(c.name, c.id, c.args, { outputPad }, toolDefinition(c.name, cwd), ui, cwd) });
		}
		part.slots = slots;
		part.sig = sig;
		return part;
	};

	/** A new part for `e`, or the known assistant part updated in place; undefined when a component cannot take the entry. */
	const buildPart = (key: string, sig: string, e: PartEntry, cwd: string, known?: RecordPart, streaming = false): RecordPart | undefined => {
		try {
			if (e.kind === "assistant") {
				if (known?.assistant) return syncAssistant(known, known.assistant, sig, e, streaming, cwd);
				const assistant = new pi.AssistantMessageComponent(undefined, hideThinkingBlock, markdownTheme, undefined, outputPad);
				return syncAssistant({ key, sig, main: assistant, assistant, slots: [] }, assistant, sig, e, streaming, cwd);
			}
			if (e.kind === "user") return { key, sig, main: new pi.UserMessageComponent(e.text, markdownTheme, outputPad), slots: [] };
			if (e.kind === "custom") {
				const message: NativeCustomMessage = { role: "custom", customType: e.customType, content: e.content, display: true, timestamp: 0 };
				return { key, sig, main: new pi.CustomMessageComponent(message, undefined, markdownTheme, outputPad), slots: [] };
			}
			const bash = new pi.BashExecutionComponent(e.command, ui, e.excludeFromContext, outputPad);
			if (e.output) bash.appendOutput(e.output);
			bash.setComplete(e.exitCode, e.cancelled, e.truncated ? { truncated: true } : undefined, e.fullOutputPath);
			return { key, sig, main: bash, slots: [] };
		} catch {
			return undefined;
		}
	};

	return {
		refresh(state) {
			let changed = false;
			const tail = readSessionTail(opts.sessionFile());
			if (tail.status !== status) {
				status = tail.status;
				changed = true;
			}
			const cwd = state?.cwd || process.cwd();
			const fileTexts = new Set<string>();
			const fileTools = new Set<string>();
			const nextParts: RecordPart[] = [];
			const seenLines = new Map<string, ParsedNativeEntry | null>();

			if (tail.status === "ok") {
				const knownParts = new Map(parts.map((p) => [p.key, p]));
				const slotsByCall = new Map<string, ToolSlot>();
				const results: Array<{ sig: string; entry: Extract<NativeEntry, { kind: "toolResult" }> }> = [];
				const usedKeys = new Set<string>();
				let ordinal = 0;
				for (const raw of tail.text.split("\n")) {
					const sig = raw.trim();
					if (!sig) continue;
					let parsed = seenLines.get(sig);
					if (parsed === undefined) {
						parsed = parsedLines.get(sig);
						if (parsed === undefined) parsed = parseNativeEntry(sig);
						seenLines.set(sig, parsed);
					}
					if (!parsed) continue;
					ordinal++;
					const entry = parsed.entry;
					if (entry.kind === "toolResult") {
						results.push({ sig, entry });
						continue;
					}
					if (entry.kind === "assistant") {
						for (const block of entry.message.content) {
							if (block.type === "text") fileTexts.add(block.text.trim());
						}
						for (const call of entry.calls) fileTools.add(toolSignature(call.name, call.args));
					}
					// The entry id when it has one, else its position among the kept entries.
					let key = parsed.id !== undefined ? `id:${parsed.id}` : `#${ordinal}`;
					while (usedKeys.has(key)) key += "'";
					usedKeys.add(key);
					let part = knownParts.get(key);
					if (!part || part.sig !== sig) {
						part = buildPart(key, sig, entry, cwd, part);
						changed = true;
					}
					if (!part) continue;
					nextParts.push(part);
					for (const slot of part.slots) slotsByCall.set(slot.callId, slot);
				}
				for (const { sig, entry } of results) {
					const slot = slotsByCall.get(entry.callId);
					if (!slot || slot.resultSig === sig) continue;
					slot.resultSig = sig;
					changed = true;
					try {
						slot.comp.updateResult({ content: entry.content, isError: entry.isError });
					} catch { /* a result the component cannot show leaves the call pending */ }
				}
			}
			if (nextParts.length !== parts.length || nextParts.some((p, i) => p !== parts[i])) changed = true;
			parts = nextParts;
			parsedLines = seenLines;

			const liveEntry = state && !isDone(state) && tail.status === "ok" ? liveAssistantEntry(state.items, fileTexts, fileTools) : undefined;
			if (!liveEntry) {
				if (live) changed = true;
				live = undefined;
			} else {
				const liveSig = JSON.stringify(liveEntry.message.content);
				if (live?.sig !== liveSig) {
					live = buildPart("live", liveSig, liveEntry, cwd, live, true);
					changed = true;
				}
			}

			const nextProgress = state ? harnessProgressLines(state.items) : [];
			if (nextProgress.join("\n") !== progress.join("\n")) {
				progress = nextProgress;
				changed = true;
			}
			if (changed) version++;
		},

		lines(width) {
			const w = Math.max(1, width);
			if (cache && cache.width === w && cache.version === version) return cache.lines;
			const out: string[] = [];
			if (status === "missing") out.push(MSG_NO_SESSION);
			else if (status === "error") out.push(MSG_READ_ERROR);
			else {
				for (const part of live ? [...parts, live] : parts) {
					for (const comp of [part.main, ...part.slots.map((s) => s.comp)]) {
						try {
							for (const line of comp.render(w)) out.push(line.replace(PROMPT_ZONE_MARKS, ""));
						} catch { /* a component that cannot draw this entry draws nothing */ }
					}
				}
			}
			for (const line of progress) out.push(opts.dim(line));
			cache = { width: w, version, lines: out };
			return out;
		},
	};
}

/**
 * Formats the indented reviewer row directly under the implementer row in the bottom widget:
 * ` ↳ <spinner> reviewer · agent:reviewer(<model>:<thinking>) · <revId> · r<round>/<max> · <N tools> · <tok/s> · <elapsed>`
 * While the loop is still active but the reviewer's own turn has ended (`waiting`), the status reads
 * `waiting r<round>/<max>` (muted, ○ icon) instead of `done`.
 */
export function formatReviewerWidgetRow(
	s: ChildState,
	round: number | undefined,
	maxRounds: number,
	fg: Fg,
	frame: number,
	now = Date.now(),
	waiting = false,
): string {
	const icon = waiting ? fg("muted", "○") : isDone(s) ? statusIcon(s, fg) : fg("accent", WIDGET_SPINNER[frame % WIDGET_SPINNER.length]);
	const model = s.model ? `(${s.model}${s.thinking ? `:${s.thinking}` : ""})` : "";
	const parts: string[] = [fg("text", "reviewer"), fg("muted", `${s.target}${model}`)];
	if (s.id) parts.push(fg("muted", s.id));
	if (round !== undefined && !waiting) parts.push(fg("accent", `r${round}/${maxRounds}`));
	if (s.route) parts.push(fg("muted", `route:${s.route}`));
	if (!isDone(s)) {
		if (s.status === "queued") {
			if (s.failures > 0) parts.push(fg("warning", `failed ${s.failures}`), fg("warning", "retrying"));
			else parts.push(fg("muted", "queued"));
		} else {
			if (s.usage.toolCalls > 0) parts.push(fg("muted", `${s.usage.toolCalls} tools`));
			if (s.failures > 0) parts.push(fg("muted", `retried ${s.failures}`));
		}
		const idle = idleFor(s, now);
		if (idle) parts.push(fg("warning", idle));
	} else if (waiting) {
		parts.push(fg("muted", round !== undefined ? `waiting r${round}/${maxRounds}` : "waiting"));
	} else {
		parts.push(s.status === "completed" ? fg("success", "done") : fg(s.status === "cancelled" ? "muted" : "error", s.status));
	}
	const rate = tps(s.usage);
	if (rate) parts.push(fg("muted", rate));
	const e = elapsed(s, now);
	if (e) parts.push(fg("muted", e));
	return ` ↳ ${icon} ${parts.join(fg("muted", " · "))}`;
}

/**
 * Formats the indented reviewer row for `/tasks` text output (and `ctx.ui.select` options):
 * `  ↳ <revId> <status> agent:reviewer ...`
 */
export function formatReviewerTaskRow(rev: { id: string; state: ChildState }, leadTextFn: (s: string) => string): string {
	const usage = usageLine(rev.state);
	return leadTextFn(`  ↳ ${rev.id} ${rev.state.status.padEnd(9)} ${rev.state.target}${usage ? ` ${usage}` : ""}`);
}
