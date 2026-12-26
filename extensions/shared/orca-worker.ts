/**
 * Runtime detection and shared state for Orca single-worker mode in pi/Pi-Bolt.
 *
 * When Orca launches pi as a supervised worker (`orca orchestration worker-start --agent pi`),
 * `PI_TASK_DEPTH` is still 0 (unlike xiegent's own `task` children), so lead-only extensions
 * load at startup. This zero-dependency module stores per-process worker state on `globalThis`
 * (surviving `/reload` and multi-copy imports) and flips into worker mode either via explicit
 * worker env vars or dynamically at `before_agent_start` from the Orca preamble / marker.
 *
 * Interactive Orca panes/tabs set `ORCA_PANE_KEY`, `ORCA_TAB_ID`, and `ORCA_WORKTREE_ID` even
 * for human-driven lead sessions, so those variables NEVER activate worker mode.
 * Orca gives a structured worker (a Claude or agy chat it dispatches) the terminal handle `structworker_<id>`
 * (`ORCA_TERMINAL_HANDLE`; Orca 1.4.x STRUCTURED_WORKER_HANDLE_PREFIX). A pane's handle is `term_<id>`, a bot
 * session has none, and `ORCA_STRUCTURED_SESSION` / `ORCA_BOT_TOOLS_TOKEN` are set for bots too: only that
 * handle, as the whole value, marks a worker. Orca can put its own note (`[Orca: Item N is In progress ...]`)
 * in front of such a worker's first message, which the strict prompt reading below calls a lead.
 *
 * Order (fail-safe, `classifyExecutionMode`): an Orca dispatch id, `XIEGENT_ORCA_WORKER=on` or the structured worker
 * handle in env always means worker, and neither `XIEGENT_ORCA_WORKER=off` nor `/lead-mode` can turn that off (#328).
 * Without them, `off` means lead and otherwise the prompt decides. Prompt detection is by position, not by a
 * character window: only the prompt's first non-empty line opens it (the marker, Orca's header
 * sentence, or a line holding only a task or dispatch id), and lines 2-3 are read only after that.
 * So a preamble of any length is read, while a worker prompt or report below a lead's own first line,
 * or a report in Orca's mail envelope (its line 1 is `──── From: ...`), does not flip the lead
 * (worker mode bypasses the lead's plan gate and review loops).
 *
 * Orca's real preamble (the first message every dispatched worker gets, whatever its agent kind) is read
 * strictly: its fixed first sentence "You are working inside Orca, a multi-agent IDE. You are a dispatched
 * worker." as the whole of line 1 (no indent, no prefix, nothing added), and a "Your task ID is: task_..."
 * line within its first 6 lines. When Orca sends a Claude worker's first brief, Claude Code wraps the
 * pasted block as `<pasted_content id="xxxx">...</pasted_content id="xxxx">` (a hex id, after `"\n\n"`
 * below the typed lead line); only that wrapper (0-2 space/tab blank lines between the lead line and
 * the open tag) with a matching id and no same-id tag inside the body unwraps to that same strict check.
 * The wrapper without the lead line is a brief a person pasted, not a worker's (#6). Only the session's first
 * user message can switch worker mode on from text (`syncOrcaWorkerFromPrompt`); a preamble pasted into a later
 * message, or after other text, changes nothing, and a resumed or forked session reads its own first user
 * message again (`resetOrcaWorker`).
 * Worker mode relaxes the lead-only gates (plan, light mode, assignment, clarify, retro, completion, continue,
 * reply check, memory consent and reflection, the 3-tier rule, worklog), so what switches it on has to be
 * Orca's message or the process env, never text a model or a relay wrote.
 */

export const ORCA_WORKER_KEY = Symbol.for("xiegent.orcaWorker.v1");
export const ORCA_WORKER_MARKER = "[xiegent-orca-worker]";
// Set once the session's first prompt was read. It sits on the state object as a non-enumerable property, so it is shared
// with every copy of this module, goes with the state when the state is dropped, and stays out of the state's snapshot.
const FIRST_PROMPT_PROP = "firstPromptSeen";

export const ORCA_WORKER_DELEGATION_BLOCK_REASON =
	"[xiegent-orca-worker] You are running as a single Orca worker: delegation (`task` / `Agent` / `SubagentWorkflow`) is blocked. Implement, inspect, and verify directly yourself, then finish by reporting via `orca orchestration send --type worker_done`. (Humans: `/lead-mode` is for prompt-only workers with no Orca dispatch id or other worker env signal. With `ORCA_TERMINAL_HANDLE=structworker_<id>`, neither `/lead-mode` nor `XIEGENT_ORCA_WORKER=off` exits worker mode. A human who intended to lead can start a new lead session outside the worker shell without `ORCA_TERMINAL_HANDLE` or other worker signals. Only the coordinator should set `XIEGENT_ORCA_WORKER_ALLOW_DELEGATION=on` for delegation.)";

export const ORCA_WORKER_DELEGATION_TOOLS: ReadonlySet<string> = new Set([
	"task",
	"subagent",
	"Agent",
	"SubagentWorkflow",
]);

export interface OrcaWorkerState {
	active: boolean;
	taskId?: string;
	dispatchId?: string;
	source?: "env" | "preamble" | "marker";
}

export type OrcaWorkerPreambleMatch =
	| { matched: true; source: "preamble" | "marker"; taskId?: string; dispatchId?: string }
	| { matched: false };

// Every pattern below is tested against ONE already-trimmed line and is anchored at its start, so
// a prompt of any size costs linear time (no scan of the whole text with `\s*` that spans lines).
// The marker is a word of its own: a space, a tab or the line end follows it ("[xiegent-orca-worker]가 뭐야" is a question).
const MARKER_LINE_RE = /^\[xiegent-orca-worker(?::[^\]\n]*)?\](?=$|[ \t])/;
// Orca's worker preamble opens with this fixed sentence pair as the whole of line 1 (checked on the raw line, so an
// indent, a quote mark, a fence or a character added anywhere is no header), and has the line "Your task ID is:
// task_<id>" among its first lines (line 3 in Orca's text).
const ORCA_HEADER_LINE_RE = /^You are working inside Orca, a multi-agent IDE\. You are a dispatched worker\.$/;
const ORCA_TASK_LINE_RE = /^Your task ID is: (task_[A-Za-z0-9_]+)$/;
const ORCA_HEADER_HEAD_LINES = 6;
// Claude Code wraps a Claude worker's pasted brief in `<pasted_content id="<hex>">...</pasted_content id="<hex>">`
// (4 lowercase hex digits today; a longer or uppercase id is read too, so a new length does not hide a worker, #6),
// after `"\n\n"` below this fixed Orca typed lead line (accepting 0-2 space/tab blank lines between them).
const ORCA_PASTE_LEAD_LINE = "Please carry out this task from my Orca coordinator by following the brief I pasted below.";
const PASTED_OPEN_TAG_RE = /^<pasted_content id="([0-9A-Fa-f]{4,64})">$/;
const ORCA_WRAPPER_MAX_BLANK_LINES = 2;

/** True when `text` contains NUL or any C0/DEL control character other than tab, LF, and CR (checked on wrapped shapes only). */
function hasControlChar(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) return true;
	}
	return false;
}
// A line holding only an id: "Task ID: x", "**Task ID**: `x`", "- task_id = x", and Orca's "Your task ID is: x".
const TASK_ID_LINE_RE = /^(?:[-*][ \t]*)?(?:\*\*)?(?:your[ \t]+)?task[ \t_-]*id(?:\*\*)?(?:[ \t]+is)?[ \t]*[:=][ \t]*`?([A-Za-z0-9._-]{3,})`?$/i;
const DISPATCH_ID_LINE_RE = /^(?:[-*][ \t]*)?(?:\*\*)?(?:your[ \t]+)?dispatch[ \t_-]*id(?:\*\*)?(?:[ \t]+is)?[ \t]*[:=][ \t]*`?([A-Za-z0-9._-]{3,})`?$/i;
// Orca's CLI lines carry the dispatch id as a flag; read only for state, never to decide worker mode.
const DISPATCH_FLAG_RE = /--dispatch-id[ \t]+([A-Za-z0-9][A-Za-z0-9._-]{2,})/;
const TASK_SECTION_LINE_RE = /^===[ \t]*TASK[ \t]*===$/;
// The head is the prompt's first 3 lines, read only once line 1 opened detection. Orca puts
// "Your task ID is:" on its 3rd line and grows its preamble below, so this bound does not depend on
// the preamble's length.
const HEAD_LINES = 3;
// CRLF, LF, and a lone CR all end a line.
const LINE_BREAK_RE = /\r\n|\r|\n/;
const LEAD_MODE_ESCAPE_RE = /^\s*\/lead-mode\b/i;
// Orca's structured worker handle as the whole of `ORCA_TERMINAL_HANDLE`: the lowercase prefix and an id of letters,
// digits, `_` and `-` that starts with a letter or digit, at most 128 characters (Orca mints a 36-character UUID).
// No blank, line break or other character around it, so a near miss or a value that only starts like one is no worker.
const STRUCTURED_WORKER_HANDLE_RE = /^structworker_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** `env[name]` as a string, or "" when it is not a string or reading it throws (a signal that cannot be read is no signal). */
function envValue(env: NodeJS.ProcessEnv | null | undefined, name: string): string {
	try {
		const v = env?.[name];
		return typeof v === "string" ? v : "";
	} catch {
		return "";
	}
}

/** True when `env[name]` holds something other than blanks (`""`, `"  "`, `"\t\n"` and undefined are absent). */
const envPresent = (env: NodeJS.ProcessEnv | null | undefined, name: string): boolean => envValue(env, name).trim() !== "";

function isEnvTrue(name: string, env: NodeJS.ProcessEnv | null | undefined): boolean {
	return /^(?:1|true|on)$/i.test(envValue(env, name).trim());
}

// --- execution mode (docs/specs/2026-12-03-agy-dual-mode-design.md Requirement 1) ---------------------------------------

/** A = a CLI lead outside Orca, B = a lead a person started in an Orca pane, C = an Orca worker, D = an Orca bot session. */
export type ExecutionMode = "A" | "B" | "C" | "D";
/** Which signal decided the mode. */
type ExecutionModeSource =
	| "dispatch-id"
	| "env-on"
	| "handle"
	| "preamble"
	| "partial-preamble"
	| "structured-session"
	| "bot-token"
	| "orca-pane"
	| "none";
/**
 * Who asks. Only the delegation guards (agy `invoke_subagent` and `worker-start`, Claude `Agent`/`Task`/`Workflow`) count a
 * first message that kept only the end of Orca's preamble (#238) as a worker's; the lead hooks read the strict answer only.
 */
type ExecutionModePurpose = "lead-hooks" | "delegation";

export interface ExecutionModePolicy {
	/**
	 * Scenario 1-10: a session with `ORCA_STRUCTURED_SESSION` and no worker signal, no bot tools token (an Orca chat a person
	 * opened). "hand-down" leaves it to B/A (branch 나, today's behavior), "worker" makes it C (branch 가).
	 */
	readonly structuredSessionOnly: "hand-down" | "worker";
	/** `XIEGENT_ORCA_WORKER_ALLOW_DELEGATION=on` opens a worker's delegation ("honor", today's behavior) or is ignored ("ignore"). */
	readonly allowDelegationSwitch: "honor" | "ignore";
}

/**
 * Policy defaults set by the owner on 2026-12-04 (review bot item 105, design spec #335): a session with
 * `ORCA_STRUCTURED_SESSION` alone is not C (branch 나, `"hand-down"`), and `XIEGENT_ORCA_WORKER_ALLOW_DELEGATION` is kept
 * for the coordinator only (`"honor"`). Change one value here and every hook follows.
 */
export const EXECUTION_MODE_POLICY: ExecutionModePolicy = Object.freeze({
	structuredSessionOnly: "hand-down",
	allowDelegationSwitch: "honor",
} as const);

export interface ExecutionModeInput {
	/** The env to read, on every call (no cache). Defaults to `process.env`. */
	env?: NodeJS.ProcessEnv | null;
	/** Defaults to "lead-hooks". */
	purpose?: ExecutionModePurpose;
	/**
	 * The strict reading of the conversation's first user message (`detectOrcaWorkerPreamble`): true for Orca's preamble or the
	 * marker, false or undefined otherwise. Called only when no env signal decided C and `XIEGENT_ORCA_WORKER` is not off.
	 */
	firstMessageWorker?: () => boolean | undefined;
	/** The #238 partial-preamble reading; called only for the "delegation" purpose, after `firstMessageWorker` said no. */
	firstMessagePartial?: () => boolean | undefined;
	policy?: ExecutionModePolicy;
}

export interface ExecutionModeVerdict {
	mode: ExecutionMode;
	source: ExecutionModeSource;
}

/** A first-message reader's answer, with a throw counted as "no". */
function asked(reader: (() => boolean | undefined) | undefined): boolean {
	if (reader === undefined) return false;
	try {
		return reader() === true;
	} catch {
		return false;
	}
}

const isEnvOffValue = (env: NodeJS.ProcessEnv | null | undefined): boolean => /^(?:off|0|false)$/i.test(envValue(env, "XIEGENT_ORCA_WORKER").trim());

/** Normalizes a policy argument, falling back per field to `EXECUTION_MODE_POLICY` when missing, non-object, invalid, or throwing. */
function resolvePolicy(policy: ExecutionModePolicy | null | undefined): ExecutionModePolicy {
	if (policy === EXECUTION_MODE_POLICY) return EXECUTION_MODE_POLICY;
	if (policy === null || policy === undefined || typeof policy !== "object") return EXECUTION_MODE_POLICY;
	try {
		const structuredSessionOnly =
			policy.structuredSessionOnly === "worker" || policy.structuredSessionOnly === "hand-down"
				? policy.structuredSessionOnly
				: EXECUTION_MODE_POLICY.structuredSessionOnly;
		const allowDelegationSwitch =
			policy.allowDelegationSwitch === "honor" || policy.allowDelegationSwitch === "ignore"
				? policy.allowDelegationSwitch
				: EXECUTION_MODE_POLICY.allowDelegationSwitch;
		return { structuredSessionOnly, allowDelegationSwitch };
	} catch {
		return EXECUTION_MODE_POLICY;
	}
}

/** The C signals env carries by itself, in order; undefined when there is none. */
function envWorkerSource(env: NodeJS.ProcessEnv | null | undefined, policy: ExecutionModePolicy | null | undefined): ExecutionModeSource | undefined {
	if (envPresent(env, "ORCA_DISPATCH_ID") || envPresent(env, "ORCA_WORKER_DISPATCH_ID")) return "dispatch-id";
	if (isEnvTrue("XIEGENT_ORCA_WORKER", env)) return "env-on";
	// The whole raw value: a blank or line break around the handle, or a value that only starts like one, is no handle.
	if (STRUCTURED_WORKER_HANDLE_RE.test(envValue(env, "ORCA_TERMINAL_HANDLE"))) return "handle";
	if (resolvePolicy(policy).structuredSessionOnly === "worker" && envPresent(env, "ORCA_STRUCTURED_SESSION") && !envPresent(env, "ORCA_BOT_TOOLS_TOKEN")) {
		return "structured-session";
	}
	return undefined;
}

/**
 * Where this process runs, by Requirement 1's order: C (Orca worker) > D (bot session) > B (Orca pane lead) > A (CLI outside
 * Orca). C first, so a misjudgment fails closed (a worker never gets delegation, #223).
 * - C: an Orca dispatch id; `XIEGENT_ORCA_WORKER=1|true|on`; `ORCA_TERMINAL_HANDLE` that is, as its whole raw value, Orca's
 *   structured worker handle; with `ORCA_STRUCTURED_SESSION` alone when the policy says so; then, unless
 *   `XIEGENT_ORCA_WORKER=off|0|false`, the first message (Orca's preamble or the marker, and for the delegation purpose the
 *   partial preamble). `off` never beats a dispatch id or the handle (#328): it only turns the first-message reading off.
 * - D: not C and `ORCA_BOT_TOOLS_TOKEN` (a worker started in the bot folder has the token too; its handle made it C).
 * - B: not C or D and `ORCA_PANE_KEY`, `ORCA_TAB_ID` or `ORCA_WORKTREE_ID` (a pane's `term_` handle is no worker signal).
 * - A: nothing of the above.
 * A value of blanks only is absent. Reads `env` on every call and never throws.
 */
export function classifyExecutionMode(input: ExecutionModeInput = {}): ExecutionModeVerdict {
	try {
		const { purpose = "lead-hooks", firstMessageWorker, firstMessagePartial, policy = EXECUTION_MODE_POLICY } = input ?? {};
		const env = input?.env === undefined ? process.env : input.env;
		const fromEnv = envWorkerSource(env, policy);
		if (fromEnv !== undefined) return { mode: "C", source: fromEnv };
		if (!isEnvOffValue(env)) {
			if (asked(firstMessageWorker)) return { mode: "C", source: "preamble" };
			if (purpose === "delegation" && asked(firstMessagePartial)) return { mode: "C", source: "partial-preamble" };
		}
		if (envPresent(env, "ORCA_BOT_TOOLS_TOKEN")) return { mode: "D", source: "bot-token" };
		if (envPresent(env, "ORCA_PANE_KEY") || envPresent(env, "ORCA_TAB_ID") || envPresent(env, "ORCA_WORKTREE_ID")) return { mode: "B", source: "orca-pane" };
		return { mode: "A", source: "none" };
	} catch {
		return { mode: "A", source: "none" };
	}
}

/** The mode alone (see classifyExecutionMode). */
export function resolveExecutionMode(input: ExecutionModeInput = {}): ExecutionMode {
	return classifyExecutionMode(input).mode;
}

/** True when `XIEGENT_ORCA_WORKER_ALLOW_DELEGATION=1|true|on` opens a worker's delegation and the policy honors that switch. */
export function isOrcaWorkerDelegationSwitchOn(env: NodeJS.ProcessEnv = process.env, policy: ExecutionModePolicy = EXECUTION_MODE_POLICY): boolean {
	return resolvePolicy(policy).allowDelegationSwitch === "honor" && isEnvTrue("XIEGENT_ORCA_WORKER_ALLOW_DELEGATION", env);
}

function getState(): OrcaWorkerState {
	const g = globalThis as Record<symbol, unknown>;
	const existing = g[ORCA_WORKER_KEY];
	if (existing && typeof existing === "object" && !Array.isArray(existing) && typeof (existing as OrcaWorkerState).active === "boolean") {
		return existing as OrcaWorkerState;
	}
	const fresh: OrcaWorkerState = { active: false };
	g[ORCA_WORKER_KEY] = fresh;
	return fresh;
}

function clearState(st: OrcaWorkerState): void {
	st.active = false;
	delete st.taskId;
	delete st.dispatchId;
	delete st.source;
}

/** The Orca dispatch id from env (`ORCA_DISPATCH_ID`, then `ORCA_WORKER_DISPATCH_ID`), or "" when neither is set. */
function envDispatchId(env: NodeJS.ProcessEnv): string {
	const primary = (env.ORCA_DISPATCH_ID ?? "").trim();
	return primary !== "" ? primary : (env.ORCA_WORKER_DISPATCH_ID ?? "").trim();
}

/**
 * True when `XIEGENT_ORCA_WORKER` disables worker mode (`off`, `0`, `false`) and env carries no worker signal of its
 * own: no Orca dispatch id and no structured worker handle (#328: a real worker has the handle and no dispatch id, so an
 * `off` that beat the handle would lift the worker's delegation block). What `off` still turns off is the reading of the
 * first message, for a person who starts a lead outside Orca or in an Orca pane.
 */
export function isOrcaWorkerEnvOff(env: NodeJS.ProcessEnv = process.env, policy: ExecutionModePolicy = EXECUTION_MODE_POLICY): boolean {
	return envWorkerSource(env, policy) === undefined && isEnvOffValue(env);
}

/**
 * True when env alone makes this process an Orca worker (mode C before any first-message reading): `ORCA_DISPATCH_ID` or
 * `ORCA_WORKER_DISPATCH_ID`, `XIEGENT_ORCA_WORKER=1|true|on`, or Orca's structured worker handle
 * `ORCA_TERMINAL_HANDLE=structworker_<id>` (whatever `XIEGENT_ORCA_WORKER` says, #328). `ORCA_STRUCTURED_SESSION` alone
 * counts only when the policy says so (Scenario 1-10). Ignores `ORCA_PANE_KEY`, `ORCA_TAB_ID`, `ORCA_WORKTREE_ID`, a
 * pane's `term_` handle and `ORCA_BOT_TOOLS_TOKEN`.
 */
export function isOrcaWorkerEnvOn(env: NodeJS.ProcessEnv = process.env, policy: ExecutionModePolicy = EXECUTION_MODE_POLICY): boolean {
	return resolveExecutionMode({ env, policy }) === "C";
}

function firstCapture(lines: readonly string[], re: RegExp): string | undefined {
	for (const line of lines) {
		const m = re.exec(line);
		if (m) return m[1];
	}
	return undefined;
}

/** `line` without a leading BOM. */
const stripBom = (line: string): string => (line.charCodeAt(0) === 0xfeff ? line.slice(1) : line);

/** `line` without its leading spaces and tabs, by a loop (so `\v`, `\f`, or NBSP is never treated as blank). */
function trimBlanksStart(line: string): string {
	let start = 0;
	while (start < line.length && (line[start] === " " || line[start] === "\t")) start++;
	return start === 0 ? line : line.slice(start);
}

/** `line` without its trailing spaces and tabs, by a loop: a regex like `[ \t]+$` backtracks quadratically on a long run of blanks that is followed by other text. */
function trimBlanksEnd(line: string): string {
	let end = line.length;
	while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
	return end === line.length ? line : line.slice(0, end);
}

const trimBlanks = (line: string): string => trimBlanksStart(trimBlanksEnd(line));

/** The task id of Orca's real preamble when raw line `start` is the fixed header sentence and a "Your task ID is: task_..." line follows within the first 6 lines before `endLimit`; else undefined. A BOM and trailing blanks are ignored, nothing else. */
function orcaHeaderTaskId(rawLines: readonly string[], start: number, endLimit: number): string | undefined {
	if (start >= endLimit) return undefined;
	if (!ORCA_HEADER_LINE_RE.test(trimBlanksEnd(stripBom(rawLines[start])))) return undefined;
	for (let i = start + 1; i < Math.min(endLimit, start + ORCA_HEADER_HEAD_LINES); i++) {
		const m = ORCA_TASK_LINE_RE.exec(trimBlanksEnd(rawLines[i]));
		if (m) return m[1];
	}
	return undefined;
}

interface WrappedPreambleSpan {
	bodyStart: number;
	closeIdx: number;
}

/**
 * Unwraps Claude Code's `<pasted_content id="xxxx">...</pasted_content id="xxxx">` envelope around a worker preamble.
 * Accepts only the fixed Orca lead line followed by 0-2 space/tab blank lines and the open tag. Returns
 * `{ bodyStart, closeIdx }` when valid, `null` when the lead line appeared but the rest failed the strict rules (must
 * fail closed), or `undefined` when line `start` is not the lead line.
 */
function detectWrappedPreambleSpan(rawLines: readonly string[], start: number): WrappedPreambleSpan | null | undefined {
	if (trimBlanksEnd(stripBom(rawLines[start])) !== ORCA_PASTE_LEAD_LINE) return undefined;
	let openIdx = start + 1;
	let blanks = 0;
	while (openIdx < rawLines.length && blanks < ORCA_WRAPPER_MAX_BLANK_LINES && trimBlanksEnd(rawLines[openIdx]) === "") {
		openIdx++;
		blanks++;
	}
	if (openIdx >= rawLines.length) return null;
	const m = PASTED_OPEN_TAG_RE.exec(trimBlanksEnd(rawLines[openIdx]));
	if (!m) return null;
	const pastedId = m[1];
	const bodyStart = openIdx + 1;

	const openTag = `<pasted_content id="${pastedId}">`;
	const closeTag = `</pasted_content id="${pastedId}">`;
	let closeIdx = rawLines.length - 1;
	while (closeIdx > bodyStart && trimBlanksEnd(rawLines[closeIdx]) === "") closeIdx--;
	if (closeIdx <= bodyStart || trimBlanksEnd(rawLines[closeIdx]) !== closeTag) return null;

	// Rejecting same-id tags inside the body matches Claude Code's generated boundary.
	for (let i = bodyStart; i < closeIdx; i++) {
		if (rawLines[i].includes(openTag) || rawLines[i].includes(closeTag)) return null;
	}
	return { bodyStart, closeIdx };
}

function matchOrcaHeaderPreamble(rawLines: readonly string[], headerStart: number, bodyEnd: number, headerTaskId: string): OrcaWorkerPreambleMatch {
	let end = headerStart;
	while (end < bodyEnd && end - headerStart < HEAD_LINES && trimBlanks(rawLines[end]) !== "") end++;
	const head = rawLines.slice(headerStart, end).map((line, idx) => trimBlanks(idx === 0 ? stripBom(line) : line));
	const headDispatchId = firstCapture(head, DISPATCH_ID_LINE_RE);
	const taskSection = rawLines.findIndex((line, i) => i >= end && i < bodyEnd && TASK_SECTION_LINE_RE.test(trimBlanks(line)));
	const preambleEnd = taskSection >= 0 ? taskSection : bodyEnd;
	const preambleLines = rawLines.slice(end, preambleEnd).map(trimBlanks);
	const dispatchId = headDispatchId ?? firstCapture(preambleLines, DISPATCH_FLAG_RE);
	return {
		matched: true,
		source: "preamble",
		taskId: headerTaskId,
		...(dispatchId ? { dispatchId } : {}),
	};
}

/**
 * Detects a worker prompt by position, for a prompt of any length. Only the first non-empty line
 * opens detection; anything else there (the user's own words, Orca's mail envelope header) means lead,
 * whatever follows. The "head" is that line and the lines after it up to the next blank line, at
 * most 3 lines, and it is read only once line 1 opened detection. Matches when line 1 is:
 * - `[xiegent-orca-worker]` or `[xiegent-orca-worker:<tag>]`, alone or before a space or tab (a spec
 *   given as the prompt), or
 * - Orca's worker header sentence with its "Your task ID is: task_..." line (Orca's real preamble, directly
 *   or inside Claude Code's `<pasted_content id="xxxx">` wrapper after Orca's lead line + 0-2 blank lines;
 *   the CLI help's `--dispatch-id` flag is read for state; the sentence alone, indented or
 *   quoted is no preamble), or
 * - a line holding only a task or dispatch id, and the head has both a task ID and a dispatch ID line.
 * A preamble whose header Orca reworded, or that has Orca's note or other text in front of it, is read as a lead:
 * its first line cannot be told apart from a user's own; env (`ORCA_DISPATCH_ID`, `XIEGENT_ORCA_WORKER=on`, the
 * structured worker handle) is the signal for that case.
 */
export function detectOrcaWorkerPreamble(prompt: unknown): OrcaWorkerPreambleMatch {
	if (typeof prompt !== "string" || prompt === "") return { matched: false };
	const rawLines = prompt.split(LINE_BREAK_RE);
	let wrappedStart = 0;
	while (wrappedStart < rawLines.length && trimBlanksEnd(rawLines[wrappedStart]) === "") wrappedStart++;
	if (wrappedStart === rawLines.length) return { matched: false };

	const wrapped = detectWrappedPreambleSpan(rawLines, wrappedStart);
	if (wrapped === null) return { matched: false };
	if (wrapped !== undefined) {
		if (hasControlChar(prompt)) return { matched: false };
		const headerTaskId = orcaHeaderTaskId(rawLines, wrapped.bodyStart, wrapped.closeIdx);
		if (headerTaskId === undefined) return { matched: false };
		return matchOrcaHeaderPreamble(rawLines, wrapped.bodyStart, wrapped.closeIdx, headerTaskId);
	}

	// Unwrapped path stays identical to main: control-char and ASCII-only blank checks above apply to wrapped shapes only.
	const lines = rawLines.map((line) => line.trim());
	let start = 0;
	while (start < lines.length && lines[start] === "") start++;
	if (start === lines.length) return { matched: false };
	const first = lines[start];
	const headerTaskId = orcaHeaderTaskId(rawLines, start, rawLines.length);
	// A marker or id line is the whole of an unindented first line (an indented one is a pasted code block or a list item of the user's own).
	const indented = /^[ \t]/.test(stripBom(rawLines[start]));
	const opener =
		!indented && MARKER_LINE_RE.test(first)
			? "marker"
			: headerTaskId !== undefined
				? "header"
				: !indented && (TASK_ID_LINE_RE.test(first) || DISPATCH_ID_LINE_RE.test(first))
					? "id"
					: undefined;
	if (opener === undefined) return { matched: false };

	let end = start;
	while (end < lines.length && end - start < HEAD_LINES && lines[end] !== "") end++;
	const head = lines.slice(start, end);
	const taskId = headerTaskId ?? firstCapture(head, TASK_ID_LINE_RE);
	const headDispatchId = firstCapture(head, DISPATCH_ID_LINE_RE);
	const ids = (dispatchId: string | undefined) => ({
		...(taskId ? { taskId } : {}),
		...(dispatchId ? { dispatchId } : {}),
	});

	if (opener === "marker") return { matched: true, source: "marker", ...ids(headDispatchId) };
	if (opener === "id") {
		return taskId && headDispatchId ? { matched: true, source: "preamble", taskId, dispatchId: headDispatchId } : { matched: false };
	}
	const taskSection = lines.findIndex((line, i) => i >= end && TASK_SECTION_LINE_RE.test(line));
	const preambleLines = taskSection >= 0 ? lines.slice(end, taskSection) : lines.slice(end);
	return { matched: true, source: "preamble", ...ids(headDispatchId ?? firstCapture(preambleLines, DISPATCH_FLAG_RE)) };
}

/**
 * Updates shared Orca worker state from env + incoming prompt. Preserves active mode across plain follow-ups.
 * `userMessage` says the prompt is a user message (`messageType: "user"`). A run started by an injected custom message
 * has no prompt text, so without the argument any non-blank text counts as one; pass true for a message with only an image.
 */
export function syncOrcaWorkerFromPrompt(
	prompt: unknown,
	env: NodeJS.ProcessEnv = process.env,
	userMessage: boolean = typeof prompt === "string" && prompt.trim() !== "",
): boolean {
	const st = getState();
	if (isOrcaWorkerEnvOn(env)) {
		st.active = true;
		st.source = "env";
		const envDispatch = envDispatchId(env);
		if (envDispatch) st.dispatchId = envDispatch;
		return true;
	}
	if (isOrcaWorkerEnvOff(env)) {
		clearState(st);
		return false;
	}
	if (typeof prompt === "string") {
		// Only the session's first user message can switch worker mode on from text, whatever it starts with (#2); every
		// extension asks with the same prompt in the same turn, so the first answer is the answer and is read once.
		// `/lead-mode` is a prompt too: typing it first does not leave the next message a first one.
		const firstPrompt = userMessage && (st as unknown as Record<string, unknown>)[FIRST_PROMPT_PROP] !== true;
		if (firstPrompt) Object.defineProperty(st, FIRST_PROMPT_PROP, { value: true, enumerable: false, configurable: true, writable: true });
		if (LEAD_MODE_ESCAPE_RE.test(prompt)) {
			clearState(st);
			return false;
		}
		const detected = firstPrompt ? detectOrcaWorkerPreamble(prompt) : ({ matched: false } as const);
		if (detected.matched) {
			st.active = true;
			st.source = detected.source;
			if (detected.taskId) st.taskId = detected.taskId;
			if (detected.dispatchId) st.dispatchId = detected.dispatchId;
			return true;
		}
	}
	return st.active === true;
}

/** True when Orca single-worker mode is currently active (mode C: env, or the captured preamble/marker). */
export function isOrcaWorker(env: NodeJS.ProcessEnv = process.env, policy: ExecutionModePolicy = EXECUTION_MODE_POLICY): boolean {
	return resolveExecutionMode({ env, policy, firstMessageWorker: () => getState().active === true }) === "C";
}

/** Returns a shallow snapshot of the shared Orca worker state (for diagnostics/tests). */
export function orcaWorkerState(): Readonly<OrcaWorkerState> {
	return { ...getState() };
}

/** The text of a user message: its string content, or its text parts. */
export function userMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((part: { text?: unknown } | null) => (typeof part?.text === "string" ? [part.text] : [])).join("\n");
}

/**
 * Custom session entry written right before a user message that an extension queued into a run, with that message's
 * timestamp: pi stores such a message like a typed one, without its source.
 */
export const EXTENSION_MESSAGE_ENTRY = "xiegent-extension-message";

/**
 * Clears captured prompt/session Orca worker state, then reads the user messages the session already has (`branch`,
 * root first), so a resumed or forked session keeps the answer of its first prompt (#2). A compaction with no user
 * message before it means the first prompt is gone: the session counts as a lead's, and no later paste can change that.
 * A message marked by `EXTENSION_MESSAGE_ENTRY` is no prompt. The timestamp has to match too: a fork from just before a
 * marked message keeps the mark, and what the person types there is a prompt. Sessions from before the mark have none.
 */
export function resetOrcaWorker(env: NodeJS.ProcessEnv = process.env, branch: readonly { type: string }[] = []): void {
	const st = getState();
	clearState(st);
	delete (st as unknown as Record<string, unknown>)[FIRST_PROMPT_PROP];
	let marked: unknown;
	for (const entry of branch) {
		if (entry.type === "compaction") syncOrcaWorkerFromPrompt("", env, true);
		const { customType, data } = entry as { customType?: unknown; data?: { timestamp?: unknown } };
		if (entry.type === "custom" && customType === EXTENSION_MESSAGE_ENTRY) marked = data?.timestamp;
		if (entry.type !== "message") continue;
		const message = (entry as { message?: { role?: unknown; content?: unknown; timestamp?: unknown } }).message;
		if (message?.role !== "user") continue;
		if (marked === undefined || message.timestamp !== marked) syncOrcaWorkerFromPrompt(userMessageText(message.content), env, true);
		marked = undefined;
	}
}

/** True when `toolName` is a delegation spawn tool and Orca single-worker mode blocks it. */
export function isOrcaWorkerDelegationBlocked(toolName: string, env: NodeJS.ProcessEnv = process.env, policy: ExecutionModePolicy = EXECUTION_MODE_POLICY): boolean {
	if (!isOrcaWorker(env, policy)) return false;
	if (isOrcaWorkerDelegationSwitchOn(env, policy)) return false;
	return ORCA_WORKER_DELEGATION_TOOLS.has(toolName);
}
