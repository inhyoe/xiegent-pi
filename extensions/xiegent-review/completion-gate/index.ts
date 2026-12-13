/**
 * Xiegent completion gate for the pi lead (docs/specs/2026-11-29-agy-pi-split.md P1, U3, D10).
 *
 * `completion-gate.ts` and `config/completion-gate.md` are byte copies of Xiegent-Agy's
 * `core/review/completion-gate/completion-gate.ts` and `config/completion-gate.md` (parity `same`):
 * the verdict, the `[xiegent-completion-gate]` header and the rewind text all come from them. This file
 * only wires them into pi, as agy's `hooks/ux.mjs` Stop handler does there:
 *
 * - `before_agent_start`: the rule text goes into the `<completion_gate>` system-prompt section (stable
 *   across turns, re-read only when the file's mtime or size changes, like model-notes).
 * - `agent_before_settle`: the turn's final assistant prose is judged; a failing report gets one visible
 *   `custom_message` holding `completionGateFollowup(reasons)` and `continue: true`.
 *
 * The turn is everything after the last `user` message, read from the session branch
 * (`ctx.sessionManager.getBranch()`, the source replycheck and continue read): a threshold compaction in
 * the middle of a turn drops the turn's user message from `event.context.contextMessages`, never from the
 * branch. The context messages are the fallback when the branch cannot be read. Custom messages (this
 * gate's own rewind, other extensions' notes) are not user messages, so a rewind does not start a new turn:
 * the work done before it still counts, as agy's transcript turn does. The final text is the turn's last
 * non-empty assistant prose (agy `readTurn`; "non-empty" is the verdict module's `hasNormalizedProse`, so a
 * message of invisible characters, an empty fence or struck-out text does not hide an earlier claim either).
 * `didWork` is true when the turn called a tool that is not read-only: only the exact built-in names in
 * READ_ONLY_TOOL and MCP tools whose server annotates them `readOnlyHint: true` (`pi.getAllTools()`) read;
 * every other tool, unknown ones included, is work (the direction that keeps the gate on).
 *
 * At most MAX_GATE_CONTINUES rewinds per user turn. The count starts over when the turn's opening user
 * message changes (a new prompt, a queued steer or follow-up, an extension's `sendUserMessage`) and when a
 * run starts from a user message; a run started by a custom message (`messageType: "custom"`, a
 * task-completion notice) continues the same turn and keeps the count.
 *
 * Skipped: task children (they have their own final-format gate), Orca workers (they report through
 * `worker_done`; a worker known only from its first prompt's preamble is synced here), telegram turns (the
 * opening or the anchor user message is a `[telegram]` one: a continuation after agent_end is delivered to
 * the bridge's default target instead of the original chat; see replycheck.ts decideFollowup), aborted or
 * errored runs, and a final message cut at the token limit (`stopReason: "length"`, as agy skips `max_`).
 * `event.context.canContinue` is not consulted: it previews the context without this handler's entry, so
 * it is false whenever the turn ends on an assistant message (pi 1.4.0 `_buildBoundaryContext`: the final
 * LLM role must not be `assistant`); pi checks again after the user-role `custom_message` is committed.
 * Off switch: XIEGENT_COMPLETION_GATE=off (both the section and the gate).
 * Failure direction: fail-open; a handler never throws.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { isOff } from "../../shared/flags.ts";
import { isOrcaAvailable } from "../../shared/orca-install.ts";
import { isOrcaWorker, syncOrcaWorkerFromPrompt } from "../../shared/orca-worker.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { anchorUserText } from "../continue/continue.ts";
import { branchMessages, isTelegramPrompt } from "../replycheck/replycheck.ts";
import { checkCompletionReport, completionGateFollowup, hasNormalizedProse } from "./completion-gate.ts";

/** Re-prompts per turn, the same cap as agy's `MAX_GATE_CONTINUES` in hooks/ux.mjs. */
export const MAX_GATE_CONTINUES = 2;
export const COMPLETION_GATE_CUSTOM_TYPE = "xiegent-completion-gate";
/** Tag name of the system-prompt section (pi wraps `sections` entries in XML tags named by the key). */
export const COMPLETION_GATE_SECTION = "completion_gate";
/** Extra screen-observation guidance injected only when both an Orca session and the `orca` binary are available. */
export const ORCA_SCREEN_READ_LINE =
	"- For a TUI running in an Orca window, read the screen with `orca terminal read --terminal <ORCA_TERMINAL_HANDLE value> --screen`.";
/** Shared per-process counter state surviving `/reload` across module reloads. */
export const COMPLETION_GATE_STATE_KEY = Symbol.for("xiegent.completionGate.v1");

interface CompletionGateState {
	continues: number;
	countedTurn: string | undefined;
}

function getGateState(): CompletionGateState {
	const g = globalThis as Record<symbol, unknown>;
	const existing = g[COMPLETION_GATE_STATE_KEY];
	if (
		existing &&
		typeof existing === "object" &&
		!Array.isArray(existing) &&
		typeof (existing as CompletionGateState).continues === "number"
	) {
		return existing as CompletionGateState;
	}
	const fresh: CompletionGateState = { continues: 0, countedTurn: undefined };
	g[COMPLETION_GATE_STATE_KEY] = fresh;
	return fresh;
}

const DEFAULT_RULE_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "config", "completion-gate.md");

/** Built-in and xiegent tools that only read, by exact name: they are not work. */
const READ_ONLY_TOOL =
	/^(?:read|grep|find|ls|tool_search|ask_user|session_search|keenable_search|exa_search|brightdata_fetch|web_?fetch|web_?search|html_preview|show_html_page|codegraph_explore|clarify_verdict)$/i;
const NO_TOOLS: ReadonlySet<string> = new Set();

export interface GateTurn {
	/** Text of the user message that opened the turn ("" when there is none). */
	userPrompt: string;
	/** The last user message not starting with a harness marker (continue.ts findUserAnchor), "" when none. */
	anchorPrompt: string;
	/** Identity of the opening user message (its timestamp and text); "" when there is none. */
	key: string;
	/** The turn's last non-empty assistant prose ("" when there is none). */
	finalText: string;
	/** Assistant prose of the turn in order, final text included. */
	texts: string[];
	didWork: boolean;
	/** The last assistant message stopped at the token limit. */
	truncated: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Text parts of a message joined by newlines; a string content is returned as is. Thinking and tool calls are not text. */
function textOf(message: Record<string, unknown>): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => record(part))
		.filter((part) => part?.type === "text" && typeof part.text === "string")
		.map((part) => part?.text as string)
		.join("\n");
}

/**
 * Names of the MCP tools (`mcp__<server>__<tool>`) whose server annotations mark them read-only
 * (`readOnlyHint: true`), from `pi.getAllTools()` (pi copies the MCP hints into `annotations`). A missing,
 * false or unreadable hint leaves the tool out, so it counts as work. Tool names are never guessed from words.
 */
export function readOnlyMcpTools(tools: unknown): Set<string> {
	const names = new Set<string>();
	// A name listed twice is read-only only if every entry says so: one entry without the hint makes it work.
	const work = new Set<string>();
	if (!Array.isArray(tools)) return names;
	for (const raw of tools) {
		try {
			const tool = record(raw);
			const name = tool?.name;
			if (typeof name !== "string" || !name.startsWith("mcp__")) continue;
			if (record(tool?.annotations)?.readOnlyHint === true) names.add(name);
			else work.add(name);
		} catch {
			/* an unreadable entry is work, but it has no readable name to mark */
		}
	}
	for (const name of work) names.delete(name);
	return names;
}

function isWorkCall(name: unknown, readOnlyMcp: ReadonlySet<string>): boolean {
	if (typeof name !== "string" || name === "") return true;
	if (READ_ONLY_TOOL.test(name)) return false;
	return !readOnlyMcp.has(name);
}

/**
 * The current turn of a message list (session branch messages, or agent_before_settle context messages).
 * `readOnlyMcp` holds the MCP tools annotated read-only (readOnlyMcpTools); any other MCP call is work.
 */
export function gateTurn(messages: unknown, readOnlyMcp: ReadonlySet<string> = NO_TOOLS): GateTurn {
	const empty: GateTurn = { userPrompt: "", anchorPrompt: "", key: "", finalText: "", texts: [], didWork: false, truncated: false };
	if (!Array.isArray(messages)) return empty;
	let start = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (record(messages[i])?.role === "user") {
			start = i;
			break;
		}
	}
	const opening = start >= 0 ? (record(messages[start]) ?? {}) : undefined;
	const userPrompt = opening ? textOf(opening) : "";
	const stamp = opening && (typeof opening.timestamp === "number" || typeof opening.timestamp === "string") ? String(opening.timestamp) : "";
	let anchorPrompt = "";
	try {
		anchorPrompt = anchorUserText(messages) ?? "";
	} catch {
		anchorPrompt = "";
	}
	const turn: GateTurn = { ...empty, userPrompt, anchorPrompt, key: opening ? `${stamp}\u0000${userPrompt}` : "" };
	for (const raw of messages.slice(start + 1)) {
		const message = record(raw);
		if (message?.role !== "assistant") continue;
		const text = textOf(message);
		if (hasNormalizedProse(text)) turn.texts.push(text);
		turn.truncated = message.stopReason === "length";
		const calls = Array.isArray(message.content) ? message.content.map((part) => record(part)).filter((part) => part?.type === "toolCall") : [];
		if (calls.some((call) => isWorkCall(call?.name, readOnlyMcp))) turn.didWork = true;
	}
	turn.finalText = turn.texts.at(-1) ?? "";
	return turn;
}

/** Messages of the session branch, or undefined when the branch cannot be read or holds none. */
function branchOf(ctx: unknown): unknown[] | undefined {
	try {
		const manager = record(record(ctx)?.sessionManager);
		if (typeof manager?.getBranch !== "function") return undefined;
		const messages = branchMessages((manager.getBranch as () => unknown).call(manager));
		return messages.length > 0 ? messages : undefined;
	} catch {
		return undefined;
	}
}

export interface CompletionGateOptions {
	env?: NodeJS.ProcessEnv;
	/** The rule file (default: <repo>/config/completion-gate.md). */
	ruleFile?: string;
	/** Override for whether the `orca` executable is installed (default: isOrcaInstalled(env)). */
	orcaInstalled?: () => boolean;
}

interface PiLike {
	on(event: string, handler: (event: any, ctx: any) => unknown): unknown;
	getAllTools?(): unknown;
}

/** Registers the section and the gate on the lead; does nothing in task children. */
export function registerCompletionGate(pi: PiLike, opts: CompletionGateOptions = {}): void {
	const env = opts.env ?? process.env;
	if (taskDepth(env) >= 1) return;
	const ruleFile = opts.ruleFile ?? DEFAULT_RULE_FILE;
	let cache: { key: string; text: string } | undefined;
	const ruleText = (): string => {
		try {
			const st = fs.statSync(ruleFile);
			const key = `${st.mtimeMs}:${st.size}`;
			if (cache?.key !== key) cache = { key, text: fs.readFileSync(ruleFile, "utf8").replace(/\r\n/g, "\n").trim() };
			return cache.text;
		} catch {
			cache = undefined;
			return "";
		}
	};
	// An env dispatch id or Orca's structured worker handle (ORCA_TERMINAL_HANDLE=structworker_<id>) always marks an Orca
	// worker (mode C), even with XIEGENT_ORCA_WORKER=off; XIEGENT_ORCA_WORKER=on marks one too. isOrcaWorker asks the
	// four-mode A/B/C/D classifier (shared/orca-worker.ts classifyExecutionMode, through resolveExecutionMode) for mode C.
	const skipped = (): boolean => isOff("XIEGENT_COMPLETION_GATE", env) || isOrcaWorker(env);

	pi.on("before_agent_start", (event) => {
		try {
			// A run started by a custom message (a task-completion notice sent with triggerTurn) continues the
			// user's turn and keeps its count; any other run starts from a user message.
			if (event?.messageType !== "custom") getGateState().continues = 0;
			// An Orca worker known only from its first prompt's preamble: sync here, whatever the load order of
			// the extensions that also sync it, so its first run gets no rule section either.
			if (typeof event?.prompt === "string") syncOrcaWorkerFromPrompt(event.prompt, env);
			const sections = event?.systemPromptOptions?.sections;
			if (!sections || typeof sections !== "object") return;
			const baseText = skipped() ? "" : ruleText();
			const text = baseText
				? isOrcaAvailable(env, opts.orcaInstalled ? { orcaInstalled: opts.orcaInstalled } : undefined)
					? `${baseText}\n\n${ORCA_SCREEN_READ_LINE}`
					: baseText
				: "";
			if (text) sections[COMPLETION_GATE_SECTION] = text;
			else delete sections[COMPLETION_GATE_SECTION];
		} catch {
			/* the rule is guidance: a failure here never stops the run */
		}
	});

	pi.on("agent_before_settle", (event, ctx) => {
		try {
			if (skipped()) return undefined;
			if (event?.outcome !== "completed") return undefined;
			let readOnlyMcp: ReadonlySet<string> = NO_TOOLS;
			try {
				readOnlyMcp = readOnlyMcpTools(pi.getAllTools?.());
			} catch {
				/* no tool list: every MCP call counts as work */
			}
			const turn = gateTurn(branchOf(ctx) ?? event?.context?.contextMessages, readOnlyMcp);
			// A new opening user message (a queued steer or follow-up enters the same run with no
			// before_agent_start) is a new turn with a fresh count.
			const state = getGateState();
			if (turn.key !== state.countedTurn) {
				state.countedTurn = turn.key;
				state.continues = 0;
			}
			if (state.continues >= MAX_GATE_CONTINUES) return undefined;
			if (!hasNormalizedProse(turn.finalText) || turn.truncated) return undefined;
			if (isTelegramPrompt(turn.userPrompt) || isTelegramPrompt(turn.anchorPrompt)) return undefined;
			const verdict = checkCompletionReport({ finalText: turn.finalText, turnTexts: turn.texts, didWork: turn.didWork });
			const content = completionGateFollowup(verdict.reasons);
			if (!content) return undefined;
			state.continues += 1;
			const entries = Array.isArray(event?.entries) ? event.entries : [];
			return {
				entries: [...entries, { type: "custom_message" as const, customType: COMPLETION_GATE_CUSTOM_TYPE, content, display: true }],
				continue: true,
			};
		} catch {
			return undefined;
		}
	});
}

/**
 * Screen text of a rewind message: its content as is, so the first line on screen is the
 * `[xiegent-completion-gate] ...` line agy shows (pi's default renderer adds a `[customType]` line above).
 * The first line takes the theme's warning colour when a theme is given.
 */
export function gateMessageText(message: { content?: unknown } | undefined, fg?: (color: "warning", text: string) => string): string {
	const text = textOf(record(message) ?? {});
	const newline = text.indexOf("\n");
	const first = newline < 0 ? text : text.slice(0, newline);
	return (fg ? fg("warning", first) : first) + (newline < 0 ? "" : text.slice(newline));
}

/** xiegent-review group entry. */
export default function completionGate(pi: ExtensionAPI): void {
	registerCompletionGate(pi);
	if (taskDepth() >= 1) return;
	pi.registerMessageRenderer(COMPLETION_GATE_CUSTOM_TYPE, (message, options, theme) => new Text(gateMessageText(message, (color, text) => theme.fg(color, text)), options.outputPad, 0));
}
