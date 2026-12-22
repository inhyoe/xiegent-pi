/**
 * Child-process run layer for xiegent-task: the child state/spec types and `runChild`, which spawns one
 * child `pi` process in RPC mode, folds its streamed events into the child's (masked) state, and settles
 * that state at `agent_settled` (or process exit). Split out of index.ts so tests can import it directly: nothing here
 * imports the @earendil-works/* packages (the only pi-shaped input is the child's JSON event stream).
 */
import { ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { TASK_CODEGRAPH_ENV, taskDepth } from "../shared/task-env.ts";
import { createMailbox, markTimeUp } from "../shared/task-mailbox.ts";
import { redactDeep, redactText } from "../shared/redact.ts";
import { utf8Prefix } from "./utf8.ts";
import { armChildFullLoad, childExtensionArgs, UNKNOWN_BUILTIN_STDERR } from "./child-extensions.ts";
import { MAX_FORMAT_CORRECTIONS, matchesFormat } from "./child-guards.ts";
import {
	type RegisterCodegraphMcpOpts,
	codegraphMcpExcludeEntries,
	resolveCodegraphForChildSync,
} from "./codegraph-mcp.ts";
import {
	csearchMcpExcludeEntries,
	csearchMcpToolEntries,
} from "./csearch-mcp.ts";
import { DupCounter } from "./dup.ts";
import { GRACE_MIN_TIMEOUT_MS, WRAP_UP_MESSAGE, WRAP_UP_MS } from "./task-notify.ts";
import { NARRATION_COPY_SIGNATURE, assistantReportText } from "./narration.ts";
import { capThinking as capSharedThinking } from "./pre-guards.ts";

const NATIVE_GEMINI_XHIGH = /^(google(?:-ai-ultra|-vertex)?)\/gemini-4-(?:neon|hydrogen)$/i;
let runningPiNeedsGoogleHigh: boolean | undefined;

// The Google and Vertex converters first accepted xhigh in Pi 1.6.1.
function piNeedsGoogleHigh(script: string | undefined): boolean {
	if (!script) return false;
	try {
		const cli = fs.realpathSync(script);
		if (path.basename(cli) !== "cli.js") return false;
		const dir = path.dirname(cli);
		const dist = path.basename(dir) === "bundle" ? path.dirname(dir) : dir;
		if (path.basename(dist) !== "dist") return false;
		const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(dist), "package.json"), "utf8"));
		if (pkg?.name !== "@earendil-works/pi-coding-agent" || typeof pkg.version !== "string") return false;
		const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(pkg.version);
		if (!version) return false;
		const [major, minor, patch] = version.slice(1).map(Number);
		return major < 1 || (major === 1 && (minor < 6 || (minor === 6 && patch === 0)));
	} catch {
		return false;
	}
}

/** Never send max to a child, and never raise a lower request. */
export function capThinking(model: string | undefined, thinking: string | undefined, piScript?: string): string | undefined {
	if ((thinking === "xhigh" || thinking === "max") && model) {
		const provider = NATIVE_GEMINI_XHIGH.exec(model)?.[1]?.toLowerCase();
		if (provider === "google-ai-ultra") return "xhigh";
		if (provider) {
			const needsHigh = piScript === undefined
				? (runningPiNeedsGoogleHigh ??= piNeedsGoogleHigh(process.argv[1]))
				: piNeedsGoogleHigh(piScript);
			return needsHigh ? "high" : "xhigh";
		}
	}
	const capped = capSharedThinking(model, thinking);
	return capped === "max" ? "xhigh" : capped;
}
import { childEnv, limitKind, startupStderrLimitKind } from "./retry.ts";
import {
	DEFAULT_MANAGED_READY_TIMEOUT_MS,
	type ManagedChildFailureReason,
	type ManagedTerminalState,
	createPrepareMessage,
	isManagedChildModel,
	issueManagedRunId,
	parseManagedIpcMessage,
} from "./managed-child.ts";
import { docsMcpForRole, docsMcpToolEntries } from "./docs-mcp.ts";
import type { VerifyMark } from "./verify.ts";
import type { WorktreeInfo } from "./worktree.ts";

const DEPTH = taskDepth();

export const OUTPUT_CAP = 50 * 1024;
export const MAX_ITEMS_KEPT = 60; // tool calls / texts kept per child for rendering

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
	toolCalls: number;
	/**
	 * Model time per turn: from turn_start (request sent) to the assistant message_end, summed. Includes time
	 * to first token, which also covers thinking that providers do not stream; excludes tool execution.
	 */
	genMs: number;
	/** read/grep/find/ls results identical to an earlier identical call's result (observe only, see dup.ts). */
	dups: number;
	/** Jev advisory mark for reviewer children (see verify.ts). Set only; never blocks or rewrites output. */
	verify?: VerifyMark;
}
export type DisplayItem = { type: "text"; text: string } | { type: "tool"; name: string; args: Record<string, unknown> };
export type ChildStatus = "queued" | "running" | "completed" | "error" | "cancelled";

/** Everything the renderers need about one child. Plain data: it is stored in tool-result details. */
export interface ChildState {
	id?: string; // background task id
	label: string;
	target: string; // "agent:explore" | "category:quick"
	prompt: string;
	/**
	 * The child's effective working directory (spec.cwd); the completion git status runs here.
	 * With `worktree` this is the subdirectory inside the worktree.
	 */
	cwd: string;
	/** Set when the task runs in its own git worktree (`worktree: true`): where it lives and its branch. */
	worktree?: WorktreeInfo;
	/** The repository had uncommitted changes when the worktree was made; they are not in it. */
	worktreeDirty?: boolean;
	/** Non-fatal worktree setup problems (e.g. node_modules could not be linked). */
	worktreeWarnings?: string[];
	status: ChildStatus;
	items: DisplayItem[];
	/** Per-tool call counts/totals and the slowest calls over the task's run(s), like usage: never trimmed. */
	toolTiming?: ToolTiming;
	output: string;
	model?: string;
	/** The last ended attempt's model, before the retrier can display a queued fallback. */
	lastRunModel?: string;
	thinking?: string;
	usage: Usage;
	error?: string;
	/** Failed attempts so far; non-zero while queued/running means a retry is in progress. */
	failures: number;
	/** Difficulty routing result, e.g. "simple 0.82" or "complex 0.64". */
	route?: string;
	/** Memory commit (7 chars) of the rules the child's prompt carries; absent when none were attached. */
	memVersion?: string;
	/** The failed attempt hit a usage limit, a refused key, or a transient access denial (from the provider's error only). */
	limit?: "quota" | "refused" | "denied";
	/** Set when an opt-in managed child stopped with a non-retryable terminal/control failure. */
	managedTerminal?: ManagedTerminalState;
	/** Arrival time of the child's latest JSON event; a long gap while running means it is stuck (e.g. a hanging command). */
	lastEventAt?: number;
	startedAt?: number;
	/** When the active run's hard timeout started, after its semaphore slot was acquired; cleared when that run ends. */
	runStartedAt?: number;
	/** Hard deadline of the active run (`runStartedAt + spec.timeoutMs`); cleared with it. */
	runDeadlineAt?: number;
	endedAt?: number;
	/** Mailbox directory shared with the child (`<tmpDir>/mailbox`); removed with tmpDir on close. */
	mailbox?: string;
	/** Stable key printed to the lead (`t3@1a2b3c4d`) to resume this child's session later; absent when resume is off. */
	resumeKey?: string;
	/** The agy conversation id its init event reported (validated, agy-child.ts); a resume passes it as `--conversation`. */
	agyConversation?: string;
	/**
	 * The host's adoption of this child's last successful agy write round (agy-write-task.ts): the source repository, the
	 * round's base, the commit it ended at (`baseOid` when nothing changed) and, for a change, its `refs/xiegent/agy/<task>`.
	 * The auto review reviews `headOid` in a worktree of `source` (balanced spec R4-b).
	 */
	reviewFixDiscarded?: true;
	agyAdopted?: { source: string; baseOid: string; headOid: string; changed: boolean; ref?: string };
	/** `small`: this child may edit files in a limited way, so task_send must not reach it while RO mode is on (spec §R4). Absent means no edit. */
	editLimit?: "small";
	/** Auto-review FAIL rounds an escalated loop recorded on its implementer (review-rounds.ts sums it per part). */
	autoReviewFailCount?: number;
	/** An ask_lead tool call of the current run started and has not ended yet (stream-derived, not mailbox-derived). */
	askLeadActive?: boolean;
}

export interface ChildSpec {
	label: string;
	target: string;
	prompt: string;
	/** Task-local queue shared across attempts until a child receives the prompt. */
	pendingSteers?: string[];
	/** Set by the retrier for one attempt: true when a usage limit can go to another account or model, so pi's own retry on this one is ended. */
	handoverOnLimit?: () => boolean;
	ownPrompt?: string; // the prompt before withScopes appended its <scope> block; required reads come from this one
	systemPrompt: string;
	tools: string[];
	model?: string;
	thinking?: string;
	cwd: string;
	timeoutMs: number;
	bashAllow?: string; // comma-separated command prefixes, e.g. "gh,curl" — enforced inside the child
	gitWrite?: boolean; // may run git commands that change history or the working tree
	retries?: number; // overrides the configured retry count (panel members: 0)
	finalFormat?: string; // regex the final message must match
	finalHint?: string;
	fallback?: string[];
	/** Mode A role children whose model came from config/role-model-table.json: the models a usage limit (429) hands the child over to (retry.ts, role-routing.ts). Absent everywhere else. */
	limitRoute?: {
		role?: string;
		candidates: Array<{ model: string; company?: string; low?: boolean }>;
		fallback?: Array<{ model: string; company?: string; low?: boolean }>;
	};
	/**
	 * The role-table decision line when the model left its usual order (a candidate skipped, low independence, implementation model unknown), shown on
	 * the child's route so the lead and the user see why (it otherwise only reached stderr). Absent when the usual first model ran.
	 */
	modelRoute?: string;
	memVersion?: string; // memory commit of the rules in systemPrompt; runRouted copies it to ChildState.memVersion
	routeSimple?: string[]; // model chain for prompts Jev rates simple
	routeThreshold?: number;
	routeText?: string; // what Jev rates (the lead's prompt and scope, without the scope rules boilerplate)
	files?: string[]; // absolute paths (a trailing "/" covers a directory) the child may edit; enforced inside the child
	piInlineReads?: string; // validated before the task starts; only a pi attempt sends this block
	mustRead?: string[]; // absolute paths the child must read in full before its first edit
	mustReport?: string[]; // skill names the final report must mention
	/** Where this child's pi session is kept, or undefined for --no-session (XIEGENT_TASK_RESUME=off). */
	session?: ChildSessionSpec;
	reviewFix?: true;
	/** `small`: the child runs under the limited-edit guard and may not be continued while RO mode is on (spec §R3/R4). */
	editLimit?: "small";
}

/** Persisted child session: `dir` is the `--session-dir` root; a first run passes `id`, a resume the exact `resume` file. */
export interface ChildSessionSpec {
	dir: string;
	id?: string;
	/** Absolute path of the session file to continue (`--session <file>`). Wins over `id`. */
	resume?: string;
}

export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, toolCalls: 0, genMs: 0, dups: 0 });
/** Display copy of a model reference (ChildState holds only masked text; spawn arguments use the spec). */
export const maskModel = (m: string | undefined): string | undefined => (m ? redactText(m) : m);
/** Raw child stderr is kept whole up to this size. Past it, stderr is dropped rather than cut, so no cut can split a secret. */
export const STDERR_MAX = 1_000_000;
export function appendStderr(buf: string | undefined, chunk: string): string | undefined {
	if (buf === undefined) return undefined; // already over the limit
	const next = buf + chunk;
	return next.length > STDERR_MAX ? undefined : next;
}
/** Error text from child stderr: masked first, then cut to the last 4,000 characters. */
export function stderrExcerpt(buf: string | undefined): string {
	if (buf === undefined) return `(stderr over ${STDERR_MAX} characters; not shown)`;
	return redactText(buf.trim()).slice(-4000);
}
/** The memory commit (7 chars) of the rules the xiegent-memory bridge attaches for `role`; "" when none, no bridge, an old bridge without the method, or it throws. */
export function memVersionFromBridge(role: string): string {
	try {
		const bridge = (globalThis as Record<symbol, unknown>)[Symbol.for("xiegent.memory")] as { versionForRole?: unknown } | undefined;
		const v = typeof bridge?.versionForRole === "function" ? (bridge.versionForRole as (r: string) => unknown)(role) : "";
		return typeof v === "string" ? v : "";
	} catch {
		return "";
	}
}

export const createChildState = (spec: ChildSpec): ChildState => ({
	label: redactText(spec.label),
	target: spec.target,
	prompt: redactText(spec.prompt), // display copy; the child receives spec.prompt
	cwd: spec.cwd,
	status: "queued",
	items: [],
	output: "",
	model: maskModel(spec.model),
	thinking: spec.thinking,
	...(spec.editLimit ? { editLimit: spec.editLimit } : {}),
	usage: emptyUsage(),
	failures: 0,
});
export const isDone = (s: ChildState) => s.status !== "queued" && s.status !== "running";

/**
 * `git status --short --branch` in `cwd`, for the completion notification. Fail-open: resolves
 * undefined when git is missing, the directory is not a repository, git exits non-zero, or the
 * call times out; it never rejects, so it can never block or break a completion.
 */
export function runGitStatus(cwd: string, timeoutMs = 3000): Promise<string | undefined> {
	return new Promise((resolve) => {
		try {
			execFile("git", ["status", "--short", "--branch"], { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 }, (error, stdout) => {
				resolve(error ? undefined : String(stdout));
			});
		} catch {
			resolve(undefined);
		}
	});
}

/**
 * Argument vector of one child `pi` process. With `spec.session` the child is a normal pi session
 * (`--session-dir`, plus `--session-id` for a first run or `--session <file>` for a resume), so its
 * conversation survives the process; without it the child runs `--no-session` as before.
 * Every child also runs `--no-skills` (the discovered skill list is large and no role needs it).
 * `extensionArgs` (childExtensionArgs: `--no-extensions` plus `-e` entries, or none) go last.
 */
export function childSpawnArgs(spec: ChildSpec, promptFile: string, tools: string[], thinking = spec.thinking, codegraphOpts?: RegisterCodegraphMcpOpts, extensionArgs: string[] = []): string[] {
	const args = ["--mode", "rpc"];
	const ses = spec.session;
	if (!ses?.dir) args.push("--no-session");
	else {
		args.push("--session-dir", ses.dir);
		if (ses.resume) args.push("--session", ses.resume);
		else if (ses.id) args.push("--session-id", ses.id);
	}
	args.push("--no-skills", "--tools", tools.join(","), "--append-system-prompt", promptFile);
	const excludeTools = [
		...new Set([
			...codegraphMcpExcludeEntries(spec.target, codegraphOpts),
			...csearchMcpExcludeEntries(spec.target),
		]),
	];
	if (excludeTools.length > 0) args.push("--exclude-tools", excludeTools.join(","));
	// --models replaces the settings' enabledModels scope, so the child does not warn about entries this PC has no login for.
	if (spec.model) args.push("--model", spec.model, "--models", spec.model);
	if (thinking) args.push("--thinking", thinking);
	args.push(...extensionArgs);
	return args;
}

export function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	if (script && !script.startsWith("/$bunfs/") && fs.existsSync(script)) {
		return { command: process.execPath, args: [script, ...args] };
	}
	const exe = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(exe)) return { command: process.execPath, args };
	return { command: "pi", args };
}

/**
 * A task time limit as the timeout error states it: whole minutes from 1 min up, rounded-up seconds (at least 1) below
 * (#143). A role or category `timeoutMinutes` may be any positive number (spec.ts), so a limit can be under 30 s, which
 * whole minutes alone would print as "0 min". The pi child here and the agy child (agy-child.ts) both use it.
 */
export function timeoutText(ms: number): string {
	return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.ceil(ms / 1000))} s`;
}

export function cap(text: string, limit = OUTPUT_CAP): string {
	const cut = utf8Prefix(text, limit);
	if (cut === text) return text;
	return `${cut}\n\n[truncated: output exceeded ${limit} bytes]`;
}

/**
 * One model rule from the config (xiegent-task.json `modelRules`): children whose model id contains `match`
 * (case-insensitive) may run at most `maxConcurrent` at a time, and use `thinking` when one is set.
 */
export interface ModelRule {
	match: string;
	maxConcurrent: number;
	thinking?: string;
}

/** Ownership token of one admitted child: the rule it was admitted under, or undefined for the global limit only. */
export interface Slot {
	/** The `match` key of the rule it was admitted under (undefined: global limit only). Running counts are kept per key. */
	readonly match?: string;
	/** The rule in force when the slot was granted (display only: accounting uses `match`). */
	readonly rule?: ModelRule;
}
/** New limits for an existing controller: rules replace the old ones in place; omitted fields are left alone. */
export interface SlotLimits {
	maxConcurrent?: number;
	rules?: ModelRule[];
}

/**
 * Admission control over child processes. `acquire(model)` resolves with an ownership token once the global limit
 * (maxConcurrent) and the rule matching `model` both allow another child; `release(token)` frees that slot exactly
 * once. Waiters queue in arrival order: a waiter blocked by a full rule does not hold back waiters for other rules,
 * while waiters for the same rule are served in order. A queued waiter holds no slot. `update` changes the limits
 * of the same controller, so its waiters, its running counts, and its outstanding tokens all stay valid.
 */
export interface Slots {
	/** The rules in force now. */
	readonly rules: readonly ModelRule[];
	readonly maxConcurrent: number;
	/** Resolves with the slot's token; rejects when `signal` aborts while the waiter is still queued. */
	acquire(model: string | undefined, signal?: AbortSignal): Promise<Slot>;
	/** Idempotent per token: exactly one decrement, however often it is called (or after an abort). */
	release(slot: Slot): void;
	/**
	 * Replaces the limits in place, then re-scans the queue with the same direct hand-off. A raised limit admits
	 * waiting children at once (FIFO); a lowered limit never preempts a running child, it only delays new grants.
	 */
	update(limits: SlotLimits): void;
}

/** The first rule whose `match` is a case-insensitive substring of `model`, or undefined when none does. */
export function ruleFor(rules: readonly ModelRule[], model: string | undefined): ModelRule | undefined {
	if (!model || rules.length === 0) return undefined;
	const id = model.toLowerCase();
	return rules.find((r) => id.includes(r.match.toLowerCase()));
}

interface Waiter {
	/** The model id the waiter was queued for: its rule is looked up again on every scan, so an update applies to it. */
	model?: string;
	grant: (slot: Slot) => void;
}

/** A fresh admission controller (tests get their own instead of sharing the process-wide one runChild uses). */
export function createSlots(opts: { maxConcurrent: number; rules?: ModelRule[] }): Slots {
	let max = opts.maxConcurrent;
	let rules = opts.rules ?? [];
	let running = 0;
	/** Running children per rule `match` key, so a token stays counted across an update that replaces the rule. */
	const perMatch = new Map<string, number>();
	const waiters: Waiter[] = [];
	const released = new WeakSet<Slot>();
	const countOf = (match: string): number => perMatch.get(match) ?? 0;
	const ruleOf = (w: Waiter): ModelRule | undefined => ruleFor(rules, w.model);
	/** Both limits allow one more child of this waiter's kind. */
	const fits = (w: Waiter): boolean => {
		if (running >= max) return false;
		const rule = ruleOf(w);
		return !rule || countOf(rule.match) < rule.maxConcurrent;
	};
	/** Counters go up before the waiter is resolved, so a later acquirer can never take this slot (direct hand-off). */
	const grant = (w: Waiter): void => {
		const rule = ruleOf(w);
		running++;
		if (rule) perMatch.set(rule.match, countOf(rule.match) + 1);
		w.grant({ match: rule?.match, rule });
	};
	/** Grants every queued waiter that fits now, in arrival order; a blocked waiter stays queued for a later release. */
	const drain = (): void => {
		for (let i = 0; i < waiters.length; ) {
			const w = waiters[i];
			if (!fits(w)) {
				i++;
				continue;
			}
			waiters.splice(i, 1);
			grant(w);
		}
	};
	return {
		get rules() { return rules; },
		get maxConcurrent() { return max; },
		acquire(model, signal) {
			if (signal?.aborted) return Promise.reject(new Error("aborted"));
			return new Promise<Slot>((resolve, reject) => {
				const onAbort = (): void => {
					const i = waiters.indexOf(w);
					if (i < 0) return; // already granted: the token holder releases it
					waiters.splice(i, 1);
					reject(new Error("aborted"));
				};
				const w: Waiter = {
					model,
					grant: (slot) => {
						signal?.removeEventListener("abort", onAbort);
						resolve(slot);
					},
				};
				waiters.push(w);
				signal?.addEventListener("abort", onAbort, { once: true });
				drain(); // a new acquirer takes its place in the queue, never ahead of an equal waiter
			});
		},
		release(slot) {
			if (released.has(slot)) return;
			released.add(slot);
			running--;
			if (slot.match !== undefined) {
				const n = countOf(slot.match) - 1;
				if (n > 0) perMatch.set(slot.match, n);
				else perMatch.delete(slot.match);
			}
			drain();
		},
		update(limits) {
			if (limits.maxConcurrent !== undefined) max = limits.maxConcurrent;
			if (limits.rules !== undefined) rules = limits.rules;
			drain();
		},
	};
}

const SLOTS_KEY = Symbol.for("xiegent.task.slots.v1");
/**
 * The one admission controller of this process. It lives on globalThis because the SDK loads extensions with
 * separate jiti loaders (moduleCache: false) and /reload builds a new module instance: a module-level variable
 * would give each copy its own pool of slots, and a child admitted by one copy would not count against another.
 */
export function sharedSlots(): Slots {
	const g = globalThis as unknown as Record<symbol, Slots | undefined>;
	return (g[SLOTS_KEY] ??= createSlots({ maxConcurrent: 1 }));
}
/**
 * The controller for one run: the injected one, else the process-wide one whose limits are updated in place (never
 * rebuilt: a replaced controller would hand out a second set of slots and let a late child overtake a queued one).
 */
export function resolveSlots(opts: RunChildOpts | undefined, maxConcurrent: number): Slots {
	if (opts?.slots) return opts.slots;
	const controller = sharedSlots();
	controller.update({ maxConcurrent, rules: opts?.modelRules });
	return controller;
}

/**
 * Secret-shaped strings masked (xiegent-redact rules) in a child's tool arguments. The child's state (output,
 * display items with tool arguments) is stored in tool-result and message details, which pi writes to the
 * session file without passing them through xiegent-redact.
 */
export const maskSecrets = redactDeep;

/** Slowest tool calls kept per run for the timing line (top-5). */
export const TOOL_SLOWEST_KEPT = 5;
/** Longest argument summary kept for one slow tool call (masked first, then cut). */
export const TOOL_ARG_SUMMARY_MAX = 120;
/** Distinct tool names kept in ToolTiming.byTool; later new names are summed under TOOL_OTHER so state stays bounded. */
export const TOOL_NAMES_KEPT = 50;
/** Longest tool name kept as a byTool key. */
export const TOOL_NAME_MAX = 64;
export const TOOL_OTHER = "(other)";
/** Arguments that identify a call best; the bash command wins, so its first 120 chars are what is kept. */
const TOOL_ARG_KEYS = ["command", "cmd", "path", "file_path", "pattern", "query", "url"];

export interface ToolSlowCall {
	name: string;
	/** Masked, one-line, at most TOOL_ARG_SUMMARY_MAX characters. */
	arg: string;
	ms: number;
}
/**
 * Per-tool wall time for a child, kept outside state.items (trimmed to MAX_ITEMS_KEPT): which tool was
 * called how often and cost how much over the task's runs, and the slowest individual calls.
 */
export interface ToolTiming {
	byTool: Record<string, { count: number; totalMs: number }>;
	slowest: ToolSlowCall[];
}

export const emptyToolTiming = (): ToolTiming => ({ byTool: {}, slowest: [] });

/** Short identifier of one tool call: its first recognizable argument (masked before cutting), else its JSON. */
export function toolArgSummary(args: unknown): string {
	const a = (args ?? {}) as Record<string, unknown>;
	let text = "";
	for (const key of TOOL_ARG_KEYS) {
		const v = a[key];
		if (typeof v === "string" && v.trim()) {
			text = v;
			break;
		}
	}
	if (!text) {
		try {
			text = JSON.stringify(args ?? {});
		} catch {
			text = "";
		}
	}
	const masked = redactText(text.replace(/\s+/g, " ").trim());
	return masked.length > TOOL_ARG_SUMMARY_MAX ? `${masked.slice(0, TOOL_ARG_SUMMARY_MAX - 3)}...` : masked;
}

/** byTool key for a tool name: masked and cut to TOOL_NAME_MAX; a new name past TOOL_NAMES_KEPT distinct names becomes TOOL_OTHER. */
function toolKey(timing: ToolTiming, name: string): string {
	const masked = redactText(String(name ?? "")).replace(/\s+/g, " ").trim() || TOOL_OTHER;
	const key = masked.length > TOOL_NAME_MAX ? `${masked.slice(0, TOOL_NAME_MAX - 3)}...` : masked;
	if (Object.prototype.hasOwnProperty.call(timing.byTool, key)) return key;
	return Object.keys(timing.byTool).filter((k) => k !== TOOL_OTHER).length >= TOOL_NAMES_KEPT ? TOOL_OTHER : key;
}

/** Folds one finished tool call into the run's timing: counts, totals, and the running top-5 slowest. */
export function recordToolTiming(timing: ToolTiming, name: string, args: unknown, ms: number): void {
	const safeName = toolKey(timing, name);
	// defineProperty, not assignment: a name like "__proto__" must become an own key, never the object's prototype.
	if (!Object.prototype.hasOwnProperty.call(timing.byTool, safeName)) {
		Object.defineProperty(timing.byTool, safeName, { value: { count: 0, totalMs: 0 }, enumerable: true, writable: true, configurable: true });
	}
	const entry = timing.byTool[safeName];
	entry.count++;
	entry.totalMs += Math.max(0, ms);
	timing.slowest.push({ name: safeName, arg: toolArgSummary(args), ms: Math.max(0, ms) });
	if (timing.slowest.length > TOOL_SLOWEST_KEPT) {
		timing.slowest.sort((a, b) => b.ms - a.ms);
		timing.slowest.length = TOOL_SLOWEST_KEPT;
	}
}

/** Tail of a child's thinking for the empty-answer diagnostic. Masked before cutting, so a cut cannot split a secret's marker. */
export function thinkingExcerpt(thinking: string): string {
	return redactText(thinking).slice(-8000);
}

export const RPC_GROUPS_KEY = Symbol.for("xiegent.task-rpc-groups.v1");
interface RpcGroupsState { pids: Set<number>; hooksInstalled?: boolean; }
/** Pids of every live detached RPC child group in this process, shared across module copies. */
export function rpcGroupPids(): Set<number> {
	const g = globalThis as unknown as Record<symbol, RpcGroupsState | undefined>;
	let s = g[RPC_GROUPS_KEY];
	if (!s || !(s.pids instanceof Set)) { s = { pids: new Set() }; g[RPC_GROUPS_KEY] = s; }
	return s.pids;
}
function rpcGroupsState(): RpcGroupsState {
	rpcGroupPids();
	return (globalThis as unknown as Record<symbol, RpcGroupsState>)[RPC_GROUPS_KEY];
}
/** The win32 tree-kill argv (fixed; only the pid is data). */
export function taskkillArgs(pid: number): string[] { return ["/PID", String(pid), "/T", "/F"]; }

export interface TreeKillDeps {
	platform?: string;
	kill?: (pid: number, signal: string) => void;
	execFileFn?: typeof execFile;
	setTimer?: (fn: () => void, ms: number) => unknown;
	/**
	 * False when the pid was not handed out by the OS for a child this process spawned (see hasOsPid).
	 * Then nothing reaches the OS: only an injected kill / execFileFn is called. Default true.
	 */
	osPid?: boolean;
}
/**
 * True when `child` got its pid from the OS. Without an injected spawnFn that is every child, so
 * nothing changes outside tests whatever class the runtime's spawn returns. Under an injected
 * spawnFn only a real ChildProcess counts: a stand-in's made-up pid belongs to nobody, or to an
 * unrelated process that a signal or taskkill would end.
 */
export function hasOsPid(child: unknown, opts: { spawnFn?: unknown } | undefined): boolean {
	return !opts?.spawnFn || child instanceof ChildProcess;
}
/**
 * Kill-first tree kill of one RPC child: while the leader may still be alive, POSIX signals the
 * whole detached group (SIGTERM now, SIGKILL in 3 s with no leader-exit guard), win32 runs
 * `taskkill /PID <pid> /T /F` at once. Never throws.
 */
export function killRpcTree(pid: number | undefined, deps: TreeKillDeps = {}): void {
	if (!pid || !Number.isFinite(pid) || pid <= 0) return;
	const platform = deps.platform ?? process.platform;
	const osPid = deps.osPid ?? true;
	if (platform === "win32") {
		if (deps.execFileFn) {
			try { deps.execFileFn("taskkill", taskkillArgs(pid), { windowsHide: true }, () => {}); } catch { /* gone */ }
		} else if (osPid) {
			try { execFileSync("taskkill", taskkillArgs(pid), { windowsHide: true, stdio: "ignore" }); } catch { /* gone */ }
		}
		return;
	}
	const kill = deps.kill ?? (osPid ? (p: number, sig: string) => { process.kill(p, sig as NodeJS.Signals); } : undefined);
	if (!kill) return; // a made-up pid and no injected kill: there is nothing of ours to signal
	try { kill(-pid, "SIGTERM"); } catch { try { kill(pid, "SIGTERM"); } catch { /* gone */ } }
	const setT = deps.setTimer ?? ((fn: () => void, ms: number) => { const h = setTimeout(fn, ms); (h as { unref?: () => void }).unref?.(); return h; });
	try { setT(() => { try { kill(-pid, "SIGKILL"); } catch { /* group gone */ } }, 3000); } catch { /* no timer */ }
}
function killAllRpcGroupsSync(): void {
	for (const pid of rpcGroupPids()) {
		if (process.platform === "win32") { try { execFileSync("taskkill", taskkillArgs(pid), { windowsHide: true, stdio: "ignore" }); } catch { /* gone */ } }
		else { try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } }
	}
}
/** Detached groups receive no terminal SIGHUP/SIGINT: the lead forwards its own exit/signals to them, once per process. */
export function ensureRpcGroupHooks(): void {
	const state = rpcGroupsState();
	if (state.hooksInstalled) return;
	state.hooksInstalled = true;
	try {
		process.on("exit", killAllRpcGroupsSync);
		for (const sig of ["SIGHUP", "SIGINT"] as const) {
			const handler = (): void => {
				killAllRpcGroupsSync();
				try { process.removeListener(sig, handler); } catch { /* ignore */ }
				try { process.kill(process.pid, sig); } catch { /* ignore */ }
			};
			process.on(sig, handler);
		}
	} catch { /* no hooks */ }
}

/** Live handle to a spawned RPC child. Given to `opts.onSession` right after spawn. */
export interface ChildSession {
	/** Writes {type:'steer',message} while a run is active. False when not running/closed. */
	steer(text: string): boolean;
	/** True after followUp() is accepted while its prompt still waits for a semaphore slot. */
	readonly pending: boolean;
	/** When idle: re-acquire the semaphore, set state running, send a new prompt, resolve at the next settle. Rejects if closed. */
	followUp(text: string): Promise<ChildState>;
	/** Close stdin, SIGTERM after 5 s if still alive, SIGKILL after 10 s. tmpDir is removed once the process closes (or after an 11 s fallback timer if it never does); when the process is already gone, tmpDir is removed at once. Idempotent. */
	close(reason?: string): void;
	/** Stop (and suppress re-arming of) this session's own keepAliveMs idle timer (auto-review loop). */
	holdIdle(): void;
	/** Release holdIdle: re-arm the idle timer at once when the session is alive and idle. */
	releaseIdle(): void;
	/** Kill-first: tree-kill the whole RPC process group now, then run the normal close path. */
	killTree(): void;
	/** Abort only the active run (the process is tree-killed; its disk session survives for --session restore). */
	abortRun(): void;
	readonly alive: boolean;
	readonly idle: boolean;
	readonly pid: number | undefined;
	/** An ask_lead tool call started on this session's stream and has not ended yet. */
	readonly askLeadActive: boolean;
}

export interface RunChildOpts {
	/** >0 keeps the process idle after a settle (hard cap: auto-close after this much idleness). 0/undefined closes right after the first settle. */
	keepAliveMs?: number;
	/** Admission controller for every attempt and follow-up of this run (default: this module's shared controller). */
	slots?: Slots;
	/** Model rules for the shared controller, so that every attempt is admitted under the rule of its own model. */
	modelRules?: ModelRule[];
	/** For an agy-first chain, prepare its required reads only when a pi attempt actually runs. */
	piFallbackReads?: (attempt: ChildSpec) => string;
	onSession?: (s: ChildSession) => void;
	/** Called synchronously when an active run's hard timeout starts, after its slot is acquired. */
	onRunStart?: (startedAt: number, timeoutMs: number) => void;
	/** Called once when that active run ends, is killed, or its session closes. */
	onRunEnd?: () => void;
	/** Called once, just before this run's tmpDir is removed, with this run's mailbox dir (retries get a fresh one per attempt). */
	onBeforeCleanup?: (mailboxDir: string | undefined) => void;
	/** Test seams (arguments only, never env): fake clock/timers/spawn for the runner's own timers. */
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (h: unknown) => void;
	/** Ready-handshake timeout for opt-in managed children (default: min(spec.timeoutMs, DEFAULT_MANAGED_READY_TIMEOUT_MS)). */
	managedReadyTimeoutMs?: number;
	spawnFn?: typeof spawn;
	platform?: string;
	execFileFn?: typeof execFile;
	killFn?: (pid: number, signal: string) => void;
	codegraphOpts?: RegisterCodegraphMcpOpts;
}

/** Runs one child to completion, mutating `state` and calling onChange on every visible change. */
export async function runChild(spec: ChildSpec, state: ChildState, maxConcurrent: number, signal: AbortSignal | undefined, onChange: () => void, opts?: RunChildOpts): Promise<ChildState> {
	const controller = resolveSlots(opts, maxConcurrent);
	// A matching model rule overrides the spec's thinking level (the spawn arguments use this one); the rule is capped like
	// every other source, so no child runs at max (quality-first spec, Requirement 5).
	const thinking = capThinking(spec.model, ruleFor(controller.rules, spec.model)?.thinking ?? spec.thinking);
	if (state.thinking !== thinking) state.thinking = thinking;
	/** Aborted by closeSession: a waiter still queued for a slot leaves the queue here. */
	const closeController = new AbortController();
	const waitSignal = signal ? AbortSignal.any([signal, closeController.signal]) : closeController.signal;
	let slot: Slot | undefined;
	try {
		slot = await controller.acquire(spec.model, waitSignal);
	} catch {
		// Aborted while queued: no token was granted, so nothing is released.
		if (!isDone(state)) {
			Object.assign(state, { status: "cancelled", error: "aborted", endedAt: Date.now() });
			onChange();
		}
		return state;
	}
	const releaseOnce = (): void => {
		if (slot === undefined) return;
		const held = slot;
		slot = undefined;
		controller.release(held);
	};
	let tmpDir: string | undefined;
	let mailboxDir: string | undefined;
	let tmpRemoved = false;
	const keepAliveMs = opts?.keepAliveMs ?? 0;
	let proc: ReturnType<typeof spawn> | undefined;
	let closed = false;
	let exited = false;
	let exitCode = 0;
	let active = false;
	let promptSeq = 0;
	let settleResolve: (() => void) | undefined;
	const nowFn = opts?.now ?? (() => Date.now());
	const setT = opts?.setTimer ?? ((fn: () => void, ms: number) => { const h = setTimeout(fn, ms); (h as { unref?: () => void }).unref?.(); return h; });
	const clearT = opts?.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
	let idleTimer: unknown;
	let runTimer: unknown;
	let idleHeld = false;
	let askLeadDepth = 0;
	let stopReason: string | undefined;
	let errorMessage: string | undefined;
	/** Per attempt: the child got past startup into the agent loop (a turn, a tool execution, or any assistant message event). Reset in startRun. */
	let hadActivity = false;
	let lastThinking = "";
	let genStart: number | undefined;
	let rawOutput = "";
	let dups = new DupCounter();
	/** Tool calls seen starting but not yet ended, by toolCallId: the clock for the per-tool timing. */
	const toolStarts = new Map<string, { name: string; args: unknown; at: number }>();
	let stderr: string | undefined = "";
	let killedBy: "abort" | "timeout" | undefined;
	/** The run hit its time limit: its step is being stopped, then it writes its report (see onRunLimit). */
	let wrapUp: "stopping" | "reporting" | undefined;
	let promptFailed = false;
	/** The one full-load restart of this task is pending: runChild spawns once more, with [] extension args. */
	let pendingFullLoadRestart = false;
	/** The extension arguments of the attempt that just ended: non-empty means a reduced list (`--no-extensions`). */
	let attemptExtensionArgs: string[] = [];
	/** The one full-load restart allowed per task: set once a child died on an unknown built-in name. */
	let restartedFullLoad = false;
	let pendingFollowUps = 0;
	const bufferedSteers = spec.pendingSteers ?? [];
	const managed = isManagedChildModel(spec.model);
	let activeRunId: string | undefined;
	let readyReceived = false;
	let pendingPromptText: string | undefined;
	let readyTimer: unknown;
	let managedTerminal: ManagedTerminalState | undefined;
	let managedErrorMessage: string | undefined;
	let ipcDisconnected = false;
	const clearReadyTimer = (): void => {
		if (readyTimer !== undefined) clearT(readyTimer);
		readyTimer = undefined;
	};
	const writeCmd = (obj: Record<string, unknown>): boolean => {
		if (!proc?.stdin || proc.stdin.destroyed || proc.stdin.writableEnded) return false;
		try {
			proc.stdin.write(`${JSON.stringify(obj)}\n`);
			return true;
		} catch {
			return false;
		}
	};
	const scheduleIdle = (): void => {
		if (idleTimer !== undefined) clearT(idleTimer);
		idleTimer = undefined;
		if (!idleHeld && keepAliveMs > 0) idleTimer = setT(() => closeSession(), keepAliveMs);
	};
	const onAbort = (): void => {
		if (active) killRun("abort");
		else closeSession();
	};
	function notifyRunEnd(): void {
		if (state.runStartedAt === undefined) return;
		state.runStartedAt = undefined;
		state.runDeadlineAt = undefined;
		try { opts?.onRunEnd?.(); } catch { /* ignore */ }
	}
	function rmTmpDir(): void {
		if (tmpRemoved) return;
		tmpRemoved = true;
		if (tmpDir === undefined) return;
		try { opts?.onBeforeCleanup?.(mailboxDir); } catch { /* ignore */ }
		try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
	}
	function closeSession(): void {
		if (closed) return;
		closed = true;
		// A follow-up still queued for a slot leaves the queue here (its acquire rejects).
		closeController.abort();
		notifyRunEnd();
		if (!managedTerminal?.promptNotSent) bufferedSteers.length = 0;
		clearReadyTimer();
		pendingPromptText = undefined;
		if (idleTimer !== undefined) clearT(idleTimer);
		idleTimer = undefined;
		if (signal) { try { signal.removeEventListener("abort", onAbort); } catch { /* ignore */ } }
		try { proc?.stdin?.end(); } catch { /* ignore */ }
		if (proc && !exited && proc.exitCode === null) {
			const p = proc;
			setT(() => { if (p.exitCode === null) { try { p.kill("SIGTERM"); } catch { /* ignore */ } } }, 5000);
			setT(() => { if (p.exitCode === null) { try { p.kill("SIGKILL"); } catch { /* ignore */ } } }, 10000);
			// The child may still write to the mailbox/context-mode store inside tmpDir while it
			// shuts down, so removal waits for the process to close (11 s fallback, after SIGKILL).
			p.once("close", () => rmTmpDir());
			setT(() => rmTmpDir(), 11000);
		} else {
			rmTmpDir();
		}
	}
	function killRun(why: "abort" | "timeout"): void {
		killedBy ??= why;
		clearReadyTimer();
		pendingPromptText = undefined;
		notifyRunEnd();
		if (!proc) return;
		// Kill-first tree kill while the leader is (probably) alive: grandchildren must not survive.
		killRpcTree(proc.pid, { platform: opts?.platform, kill: opts?.killFn, execFileFn: opts?.execFileFn, setTimer: setT, osPid: hasOsPid(proc, opts) });
		if (!proc.pid || opts?.spawnFn) { try { proc.kill("SIGTERM"); } catch { /* ignore */ } }
		const p = proc;
		setT(() => { if (p.exitCode === null) { try { p.kill("SIGKILL"); } catch { /* ignore */ } } }, 5000);
	}
	/**
	 * The run's time limit. A working child loses its current step, not its work: the step is stopped and the child gets
	 * one last turn, without tools, to write its report. It is killed at once when it has done nothing to report, when pi
	 * takes no commands, and when it is a managed child (its prompts need the IPC handshake).
	 */
	function onRunLimit(): void {
		if (managed || !hadActivity || spec.timeoutMs < GRACE_MIN_TIMEOUT_MS || !writeCmd({ type: "abort" })) {
			killRun("timeout");
			return;
		}
		wrapUp = "stopping";
		state.runDeadlineAt = nowFn() + WRAP_UP_MS;
		runTimer = setT(() => killRun("timeout"), WRAP_UP_MS);
	}
	function failManagedRun(reason: ManagedChildFailureReason, message: string): void {
		if (!active) return;
		clearReadyTimer();
		pendingPromptText = undefined;
		managedTerminal ??= {
			version: 1,
			runId: activeRunId ?? "",
			retryable: false,
			reason,
			confirmed: false,
			promptNotSent: !readyReceived,
		};
		managedErrorMessage ??= message;
		if (proc && !exited) {
			killRpcTree(proc.pid, { platform: opts?.platform, kill: opts?.killFn, execFileFn: opts?.execFileFn, setTimer: setT, osPid: hasOsPid(proc, opts) });
			if (!proc.pid || opts?.spawnFn) { try { proc.kill("SIGTERM"); } catch { /* ignore */ } }
			const p = proc;
			setT(() => { if (p.exitCode === null) { try { p.kill("SIGKILL"); } catch { /* ignore */ } } }, 5000);
		}
		finishRun(1);
	}
	function onManagedMessage(raw: unknown): void {
		if (!active || !activeRunId || closed || exited || killedBy !== undefined) return;
		const msg = parseManagedIpcMessage(raw);
		if (!msg || msg.runId !== activeRunId) return;
		state.lastEventAt = nowFn();
		if ("type" in msg) {
			if (readyReceived) return;
			if (ipcDisconnected || proc?.connected === false) {
				failManagedRun("channel_unavailable", "managed child disconnected before ready");
				return;
			}
			readyReceived = true;
			clearReadyTimer();
			const promptText = pendingPromptText;
			pendingPromptText = undefined;
			if (promptText === undefined) return;
			if (!writeCmd({ id: `p${++promptSeq}`, type: "prompt", message: promptText })) {
				failManagedRun("channel_unavailable", "managed child stdin unavailable after ready");
				return;
			}
			const buffered = bufferedSteers.splice(0);
			for (const message of buffered) {
				if (!writeCmd({ type: "steer", message })) {
					failManagedRun("channel_unavailable", "managed child stdin unavailable during steering");
					return;
				}
			}
			return;
		}
		managedTerminal ??= {
			version: 1,
			runId: msg.runId,
			retryable: false,
			reason: msg.reason,
			confirmed: true,
			promptNotSent: !readyReceived,
		};
		// A confirmed terminal is final even if the child never writes another stdout event.
		failManagedRun(msg.reason, `managed child stopped (${msg.reason})`);
	}
	function onManagedDisconnect(): void {
		ipcDisconnected = true;
		if (!active) { closeSession(); return; }
		if (!activeRunId || killedBy !== undefined) return;
		if (readyReceived) failManagedRun("lost_terminal", "managed child IPC channel disconnected during prompt");
		else failManagedRun("channel_unavailable", "managed child IPC channel disconnected before ready");
	}
	function finishRun(code: number): void {
		if (!active) return;
		active = false;
		clearReadyTimer();
		pendingPromptText = undefined;
		const runId = activeRunId;
		activeRunId = undefined;
		// Tool calls still open ended without an event (the hard timeout or abort killed them): count them at the
		// time they actually ran, so a call cut off at the limit is the slowest call, not an invisible one.
		for (const [id, started] of toolStarts) {
			toolStarts.delete(id);
			recordToolTiming((state.toolTiming ??= emptyToolTiming()), started.name, started.args, nowFn() - started.at);
		}
		askLeadDepth = 0;
		state.askLeadActive = false;
		if (runTimer !== undefined) clearT(runTimer);
		runTimer = undefined;
		notifyRunEnd();
		if (state.status === "running") {
			// A run that ends while its step is being stopped (the child exits before it settles) was cut off too.
			const timedOut = killedBy === "timeout" || wrapUp === "reporting" || (wrapUp === "stopping" && stopReason !== "stop");
			const failed = code !== 0 || killedBy !== undefined || timedOut || promptFailed || stopReason === "error" || stopReason === "aborted" || managedTerminal !== undefined;
			if (failed && unknownBuiltinStartup()) {
				// A startup failure on a built-in name the pi lacks is not the visible end of the task: no
				// endedAt, no onChange (a subscriber must never see this attempt as "error") and no model
				// rest. runChild spawns the same task once more with every extension loaded.
				pendingFullLoadRestart = true;
			} else {
				state.endedAt = nowFn();
				if (killedBy === "abort") {
					state.status = "cancelled";
					state.error = "aborted";
				} else if (failed) {
					state.status = "error";
					state.error = timedOut
						? `timed out after ${timeoutText(spec.timeoutMs)}${wrapUp === "reporting" && stopReason === "stop" ? "; it was stopped and then wrote this report" : ""}`
						: redactText(managedErrorMessage || errorMessage || stderrExcerpt(stderr) || (managedTerminal ? `managed child stopped (${managedTerminal.reason})` : `exit code ${code}`));
					if (managed) {
						state.managedTerminal = managedTerminal ?? {
							version: 1,
							runId: runId ?? "",
							retryable: false,
							reason: "lost_terminal",
							confirmed: false,
							promptNotSent: !readyReceived,
						};
					}
					// The provider error on an assistant message is classified as before. Stderr is only
					// consulted for a startup failure (hadActivity still false: no turn, tool execution or
					// assistant message this attempt), and only through the anchored startup classifier,
					// so stderr/tool text mentioning e.g. "model not found" can never rest a healthy model.
					if (killedBy === undefined && !timedOut)
						state.limit =
							limitKind(errorMessage) ??
							(hadActivity ? undefined : (startupStderrLimitKind(stderr) ?? (stderr !== undefined && /^No API key found for /m.test(stderr) ? "refused" : undefined)));
				} else if (!state.output) {
					state.status = "error";
					state.error = "finished without a text answer";
					if (managed) {
						state.managedTerminal = managedTerminal ?? {
							version: 1,
							runId: runId ?? "",
							retryable: false,
							reason: "lost_terminal",
							confirmed: false,
							promptNotSent: !readyReceived,
						};
					}
					if (lastThinking) state.output = `(no text answer; last thinking follows)\n\n${thinkingExcerpt(lastThinking)}`;
				} else {
					state.status = "completed";
					if (spec.finalFormat && !matchesFormat(spec.finalFormat, rawOutput)) {
						state.output = `${redactText(`[format check failed after ${MAX_FORMAT_CORRECTIONS} correction requests: expected ${spec.finalHint ?? spec.finalFormat}]`)}\n\n${state.output}`;
					}
				}
				if (!state.output) state.output = "(no output)";
				onChange();
			}
		}
		if (pendingFullLoadRestart) {
			// The slot, the tmpDir (prompt file, mailbox) and the state stay: only the process is replaced.
			armChildFullLoad();
			restartedFullLoad = true;
			Object.assign(state, { status: "running", error: undefined, limit: undefined, endedAt: undefined, output: "" });
		} else {
			releaseOnce();
			const ipcAlive = !managed || (((proc as { connected?: boolean } | undefined)?.connected !== false) && !ipcDisconnected);
			const canKeep = keepAliveMs > 0 && !closed && !exited && !!proc && proc.exitCode === null && killedBy === undefined && state.status === "completed" && ipcAlive;
			if (canKeep) scheduleIdle();
			else closeSession();
		}
		const resolve = settleResolve;
		settleResolve = undefined;
		resolve?.();
	}
	/**
	 * A child that died at startup because the extension list named a built-in its pi lacks ("Unknown
	 * built-in extension: usage", e.g. a newer Pi-Bolt): load every extension once and run the task again.
	 * Only for the first run of this child (a follow-up cannot restart: runChild has already returned),
	 * only for a reduced list, before any activity, without an abort/timeout and with readable stderr.
	 */
	function unknownBuiltinStartup(): boolean {
		return (
			!managed &&
			!restartedFullLoad &&
			promptSeq === 1 &&
			!hadActivity &&
			killedBy === undefined &&
			attemptExtensionArgs.length > 0 &&
			typeof stderr === "string" &&
			stderr.includes(UNKNOWN_BUILTIN_STDERR)
		);
	}
	function startRun(text: string): Promise<void> {
		active = true;
		stopReason = undefined;
		errorMessage = undefined;
		hadActivity = false;
		lastThinking = "";
		genStart = undefined;
		rawOutput = "";
		dups = new DupCounter();
		toolStarts.clear();
		stderr = "";
		promptFailed = false;
		wrapUp = undefined;
		askLeadDepth = 0;
		state.askLeadActive = false;
		activeRunId = undefined;
		readyReceived = false;
		pendingPromptText = undefined;
		managedTerminal = undefined;
		managedErrorMessage = undefined;
		clearReadyTimer();
		state.managedTerminal = undefined;
		if (idleTimer !== undefined) clearT(idleTimer);
		idleTimer = undefined;
		const startedAt = nowFn();
		state.runStartedAt = startedAt;
		state.runDeadlineAt = startedAt + spec.timeoutMs;
		runTimer = setT(onRunLimit, spec.timeoutMs);
		const settled = new Promise<void>((r) => { settleResolve = r; });
		try { opts?.onRunStart?.(startedAt, spec.timeoutMs); } catch { /* ignore */ }
		if (!managed) {
			writeCmd({ id: `p${++promptSeq}`, type: "prompt", message: text });
			for (const message of bufferedSteers.splice(0)) writeCmd({ type: "steer", message });
			if (signal?.aborted) killRun("abort");
			return settled;
		}
		const runId = issueManagedRunId();
		activeRunId = runId;
		pendingPromptText = text;
		if (signal?.aborted) {
			killRun("abort");
			return settled;
		}
		const ipcProc = proc as { send?: (msg: unknown, cb?: (err: Error | null) => void) => boolean; connected?: boolean } | undefined;
		if (typeof ipcProc?.send !== "function" || ipcProc.connected === false || ipcDisconnected) {
			failManagedRun("channel_unavailable", "managed child IPC channel unavailable");
			return settled;
		}
		const readyTimeoutMs = Math.min(spec.timeoutMs, Math.max(1, opts?.managedReadyTimeoutMs ?? DEFAULT_MANAGED_READY_TIMEOUT_MS));
		readyTimer = setT(() => {
			if (!active || activeRunId !== runId || readyReceived) return;
			failManagedRun("ready_timeout", `managed child did not send ready within ${timeoutText(readyTimeoutMs)}`);
		}, readyTimeoutMs);
		let sent: boolean | undefined;
		try {
			sent = ipcProc.send(createPrepareMessage(runId), (err) => {
				if (err && active && activeRunId === runId && !readyReceived) {
					failManagedRun("channel_unavailable", `managed child IPC send failed: ${err.message}`);
				}
			});
		} catch (e) {
			failManagedRun("channel_unavailable", `managed child IPC send failed: ${e instanceof Error ? e.message : String(e)}`);
			return settled;
		}
		if (sent === false) {
			failManagedRun("channel_unavailable", "managed child IPC channel rejected prepare");
			return settled;
		}
		return settled;
	}
	const session: ChildSession = {
		steer(text: string): boolean {
			if (closed || exited || !proc) return false;
			if (managed && (killedBy !== undefined || managedTerminal || ipcDisconnected)) return false;
			if (managed && !active && state.status === "running") {
				bufferedSteers.push(text);
				return true;
			}
			if (active) {
				if (managed && !readyReceived) {
					bufferedSteers.push(text);
					return true;
				}
				return writeCmd({ type: "steer", message: text });
			}
			if (pendingFollowUps > 0) {
				bufferedSteers.push(text);
				return true;
			}
			return false;
		},
		get pending(): boolean { return pendingFollowUps > 0; },
		async followUp(text: string): Promise<ChildState> {
			if (closed || exited || !proc) throw new Error("child session closed");
			if (active) throw new Error("child is running");
			if (idleTimer !== undefined) clearT(idleTimer);
			idleTimer = undefined;
			pendingFollowUps++;
			let counted = true;
			const uncount = (): void => {
				if (counted) {
					counted = false;
					pendingFollowUps--;
				}
			};
			const before = state.status;
			try {
				state.status = "queued";
				onChange();
				try {
					slot = await controller.acquire(spec.model, waitSignal);
				} catch {
					// Closed (or aborted) while queued: no token was granted.
					state.status = before;
					throw new Error(closed ? "child session closed" : "child run aborted");
				}
				if (closed || exited || !proc) { releaseOnce(); throw new Error("child session closed"); }
				if (active) { releaseOnce(); throw new Error("child is running"); }
				state.status = "running";
				state.error = undefined;
				state.limit = undefined;
				state.managedTerminal = undefined;
				state.endedAt = undefined;
				state.output = "";
				state.lastEventAt = nowFn();
				onChange();
				const settled = startRun(text);
				uncount();
				await settled;
				return state;
			} catch (e) {
				uncount();
				throw e;
			}
		},
		close(): void { closeSession(); },
		holdIdle(): void {
			idleHeld = true;
			if (idleTimer !== undefined) clearT(idleTimer);
			idleTimer = undefined;
		},
		releaseIdle(): void {
			idleHeld = false;
			if (!closed && !exited && !active && proc?.exitCode === null && keepAliveMs > 0) scheduleIdle();
		},
		killTree(): void {
			killRpcTree(proc?.pid, { platform: opts?.platform, kill: opts?.killFn, execFileFn: opts?.execFileFn, setTimer: setT, osPid: hasOsPid(proc, opts) });
			closeSession();
		},
		abortRun(): void { if (active) killRun("abort"); else closeSession(); },
		get alive(): boolean { return !!proc && !exited && proc.exitCode === null; },
		get idle(): boolean { return !!proc && !exited && !closed && !active; },
		get pid(): number | undefined { return proc?.pid; },
		get askLeadActive(): boolean { return askLeadDepth > 0; },
	};
	try {
		if (signal?.aborted || isDone(state)) {
			if (!isDone(state)) Object.assign(state, { status: "cancelled", error: "aborted", endedAt: nowFn() });
			releaseOnce();
			return state;
		}
		state.status = "running";
		state.startedAt ??= nowFn();
		state.lastEventAt = nowFn();
		onChange();
	const baseEnv = opts?.codegraphOpts?.baseEnv ?? process.env;
	const codegraphPlatform =
		opts?.codegraphOpts?.platform ??
		(opts?.platform === "win32" || opts?.platform === "darwin" || opts?.platform === "linux" ? opts.platform : undefined);
	const codegraphOpts: RegisterCodegraphMcpOpts = {
		...opts?.codegraphOpts,
		baseEnv,
		cwd: opts?.codegraphOpts?.cwd ?? spec.cwd,
		...(codegraphPlatform ? { platform: codegraphPlatform } : {}),
	};
	const { tools: codegraphTools, allowTaskEnv: allowCodegraphTask } = resolveCodegraphForChildSync(spec.target, codegraphOpts);
	const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-task-"));
	tmpDir = runDir;
	const mailbox = path.join(runDir, "mailbox");
	mailboxDir = mailbox;
	createMailbox(mailbox);
	state.mailbox = mailbox;
	const promptFile = path.join(runDir, "system.md");
	// context-mode keeps one SQLite DB per project; children creating it at once fail with "database is locked"
	// (context-mode 1.0.169, upstream issue #985). Each child gets its own store inside tmpDir, removed with it.
	fs.writeFileSync(promptFile, spec.systemPrompt, { mode: 0o600 });
	const docsLog = opts?.codegraphOpts?.log ?? ((line: string) => console.error(line));
	const tools = [
		...new Set([
			...spec.tools,
			"ask_lead",
			"report_lead",
			"codemode", // every role may script its allowed tools via codemode (supersedes docs-mcp design: no codemode for read-only roles)
			...(docsMcpForRole(spec.target) ? docsMcpToolEntries({ env: baseEnv, cwd: codegraphOpts.cwd, agentDir: codegraphOpts.agentDir, log: docsLog }) : []),
			...codegraphTools,
			...csearchMcpToolEntries(spec.target, codegraphOpts),
		]),
	];
	// Only the extensions a child uses (and its model's provider) load; [] keeps the full set.
	const spawnFn = opts?.spawnFn ?? spawn;
	const depth = opts?.codegraphOpts?.baseEnv ? taskDepth(baseEnv) : DEPTH;
	const spawnAttempt = (extensionArgs: string[]): ReturnType<typeof spawn> => {
		attemptExtensionArgs = extensionArgs;
		const args = childSpawnArgs(spec, promptFile, tools, thinking, codegraphOpts, extensionArgs);
		const inv = piInvocation(args);
		return spawnFn(inv.command, inv.args, {
			cwd: spec.cwd,
			shell: false,
			stdio: managed ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"],
			windowsHide: true,
			detached: (opts?.platform ?? process.platform) !== "win32",
			env: {
				...childEnv({ tmpDir: runDir, spec, depth, env: baseEnv, mailbox }),
				[TASK_CODEGRAPH_ENV]: allowCodegraphTask ? "1" : "",
			},
		});
	};
	/** Runs one attempt to its settle (again, with every extension, after a full-load restart). */
	function spawnProc(extensionArgs: string[]): Promise<void> {
		exited = false;
		ipcDisconnected = false;
		const thisProc = spawnAttempt(extensionArgs);
		proc = thisProc;
		// Only a pid the OS gave us goes on the exit-time kill list: killAllRpcGroupsSync signals every entry.
		if (thisProc.pid && hasOsPid(thisProc, opts)) { rpcGroupPids().add(thisProc.pid); ensureRpcGroupHooks(); }
		thisProc.stdin!.on("error", () => {});
		if (signal) {
			if (signal.aborted) queueMicrotask(onAbort);
			else signal.addEventListener("abort", onAbort);
		}
		// A replaced attempt's listeners must not touch the state of the new one.
		const current = (): boolean => proc === thisProc;
		if (managed) {
			thisProc.stdin?.on("error", () => {
				if (!current()) return;
				if (active) failManagedRun("channel_unavailable", "managed child stdin closed");
				else closeSession();
			});
			thisProc.on("message", (raw) => {
				if (!current()) return;
				onManagedMessage(raw);
			});
			thisProc.on("disconnect", () => {
				if (!current()) return;
				onManagedDisconnect();
			});
		}
		let buf = "";
		const stdoutDecoder = new StringDecoder("utf8");
		const stderrDecoder = new StringDecoder("utf8");
			const onLine = (line: string) => {
				if (managed && (!active || !readyReceived || killedBy !== undefined)) return;
				if (!line.trim()) return;
				let ev: any;
				try {
					ev = JSON.parse(line);
				} catch {
					return;
				}
				state.lastEventAt = Date.now();
				if (ev.type === "tool_execution_start") {
					hadActivity = true;
					const wasAskLead = askLeadDepth > 0;
					if (String(ev.toolName) === "ask_lead") { askLeadDepth++; state.askLeadActive = true; }
					dups.start(ev.toolCallId, ev.toolName, ev.args);
					toolStarts.set(String(ev.toolCallId), { name: String(ev.toolName), args: ev.args, at: nowFn() });
					if (!wasAskLead && state.askLeadActive) onChange();
					return;
				}
				if (ev.type === "tool_execution_end") {
					hadActivity = true;
					const wasAskLead = askLeadDepth > 0;
					if (toolStarts.get(String(ev.toolCallId))?.name === "ask_lead") { askLeadDepth = Math.max(0, askLeadDepth - 1); state.askLeadActive = askLeadDepth > 0; }
					if (dups.end(ev.toolCallId, ev.result?.content, Boolean(ev.isError))) state.usage.dups = (state.usage.dups ?? 0) + 1;
					const started = toolStarts.get(String(ev.toolCallId));
					if (started) {
						toolStarts.delete(String(ev.toolCallId));
						const ms = typeof ev.durationMs === "number" ? ev.durationMs : nowFn() - started.at;
						recordToolTiming((state.toolTiming ??= emptyToolTiming()), started.name, started.args, ms);
					}
					if (wasAskLead && !state.askLeadActive) onChange();
					return;
				}
				if (ev.type === "turn_start") {
					hadActivity = true;
					genStart = nowFn();
					return;
				}
				if (ev.type === "response") {
					if (ev.command === "prompt" && ev.success === false) {
						promptFailed = true;
						errorMessage = typeof ev.error === "string" ? ev.error : "prompt failed";
						finishRun(exited ? exitCode : 0);
					}
					return;
				}
				if (ev.type === "agent_settled") {
					// stopReason "stop": the run ended by itself before the stop reached it, and its report is complete.
					if (wrapUp === "stopping" && stopReason !== "stop" && !exited) {
						wrapUp = "reporting";
						try { markTimeUp(mailbox); } catch { /* the prompt still asks for the report; only the tool block is missing */ }
						stopReason = undefined;
						errorMessage = undefined;
						if (writeCmd({ id: `p${++promptSeq}`, type: "prompt", message: WRAP_UP_MESSAGE })) return;
					}
					finishRun(exited ? exitCode : 0);
					return;
				}
				if (ev.type === "auto_retry_start") {
					// pi retries a rate limit on the same account for up to minutes. A retry must go to another account, so the
					// retry ends here and the run settles on the limit error the retrier hands over.
					if (limitKind(ev.errorMessage) === "quota" && spec.handoverOnLimit?.()) writeCmd({ type: "abort_retry" });
					return;
				}
				if (ev.message?.role !== "assistant") return;
				hadActivity = true;
				if (ev.type === "message_start") genStart ??= nowFn();
				if (ev.type !== "message_end") return;
				const msg = ev.message;
				const u = state.usage;
				u.turns++;
				if (genStart !== undefined) u.genMs = (u.genMs ?? 0) + (nowFn() - genStart);
				genStart = undefined;
				if (msg.usage) {
					u.input += msg.usage.input || 0;
					u.output += msg.usage.output || 0;
					u.cacheRead += msg.usage.cacheRead || 0;
					u.cacheWrite += msg.usage.cacheWrite || 0;
					u.cost += msg.usage.cost?.total || 0;
				}
				if (msg.model) state.model = redactText(`${msg.provider ? `${msg.provider}/` : ""}${msg.model}`);
				stopReason = msg.stopReason;
				errorMessage = msg.errorMessage;
				const thinking = (msg.content ?? []).filter((p: any) => p.type === "thinking").map((p: any) => p.thinking ?? "").join("\n").trim();
				if (thinking) lastThinking = thinking;
				const parts = msg.content ?? [];
				const report = assistantReportText(parts);
				if (report) {
					rawOutput = report;
					state.output = redactText(report);
				}
				let showedReport = false;
				for (const part of parts) {
					if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
						if (part.textSignature === NARRATION_COPY_SIGNATURE) {
							// Display progress, but never use it as the verdict or final report.
							state.items.push({ type: "text", text: redactText(part.text) });
						} else if (!showedReport) {
							state.items.push({ type: "text", text: state.output });
							showedReport = true;
						}
					} else if (part.type === "toolCall") {
						u.toolCalls++;
						state.items.push({ type: "tool", name: redactText(String(part.name)), args: maskSecrets(part.arguments ?? {}) as Record<string, unknown> });
					}
				}
				if (state.items.length > MAX_ITEMS_KEPT) state.items.splice(0, state.items.length - MAX_ITEMS_KEPT);
				onChange();
			};
			thisProc.stdout!.on("data", (d) => {
				if (!current()) return;
				buf += typeof d === "string" ? d : stdoutDecoder.write(d);
				const lines = buf.split("\n");
				buf = lines.pop() ?? "";
				for (const l of lines) onLine(l);
			});
			thisProc.stderr!.on("data", (d) => {
				if (!current()) return;
				stderr = appendStderr(stderr, typeof d === "string" ? d : stderrDecoder.write(d));
			});
		thisProc.on("error", (e) => {
			if (!current()) return;
			stderr = appendStderr(stderr, String(e));
			exited = true;
			exitCode = 1;
			if (active) finishRun(1);
			else closeSession();
		});
		thisProc.on("close", (c) => {
			if (!current()) return;
			exited = true;
			exitCode = c ?? 1;
			if (proc?.pid) rpcGroupPids().delete(proc.pid);
			if (runTimer !== undefined) clearT(runTimer);
			runTimer = undefined;
			buf += stdoutDecoder.end();
			stderr = appendStderr(stderr, stderrDecoder.end());
			if (buf.trim()) onLine(buf);
			// EOF is not agent_settled: an intermediate tool turn may already have produced text.
			if (active) finishRun(managed ? 1 : exitCode);
			else closeSession();
		});
		opts?.onSession?.(session);
		const reads = spec.piInlineReads || opts?.piFallbackReads?.(spec);
		return startRun(reads ? `${reads}\n\n${spec.prompt}` : spec.prompt);
	}
	await spawnProc(childExtensionArgs({ model: spec.model, cwd: spec.cwd, agentDir: codegraphOpts.agentDir, env: baseEnv }));
	// A child that stopped at startup on an unknown built-in name gets one full-load restart (see finishRun).
	if (pendingFullLoadRestart) {
		pendingFullLoadRestart = false;
		// Closed or aborted in the gap since the failed attempt: the tmpDir is gone, spawn nothing.
		if (closed || signal?.aborted) {
			if (!isDone(state)) Object.assign(state, { status: "cancelled", error: "aborted", endedAt: nowFn() });
			releaseOnce(); // finishRun skipped it for the restart
			closeSession();
			onChange();
			return state;
		}
		await spawnProc([]);
	}
	return state;
	} catch (e) {
		releaseOnce();
		if (proc && !exited) { try { proc.kill("SIGTERM"); } catch { /* ignore */ } }
		closeSession();
		throw e;
	}
}
