/**
 * Xiegent parallel-gate: the lead assesses parallelism before working.
 *
 * - Lead only (`PI_TASK_DEPTH` 0); `XIEGENT_PARALLEL_GATE=off` drops only the plan rules (no parallel_plan,
 *   hint or plan guidelines) and keeps the forced-git, end-review and Orca worker blocks below.
 * - `parallel_plan` records the parts of the work (role, files, dependencies).
 * - `tool_call` blocks the lead's first file change, or a task call with two or
 *   more parallel implementer items, until a plan exists; blocks edits while
 *   ready parts are undispatched; and blocks edits to files outside the plan.
 *   Reading, research, devops/qa tasks, and plain git add/commit/push are never blocked;
 *   force push, commit --amend and branch deletion are always blocked.
 * - Light path (R3): a request Jev judges clearly light may skip the plan for up to 3
 *   non-.md edit/write files. Bash and task keep the rules above, and every missing,
 *   late, or failed verdict falls back to the blocking above.
 * - Assignment (구현 담당): the lead decides who implements and never asks the user; a guideline says how.
 * - Pure logic lives in gate.ts and light-verdict.ts (no pi imports); this file only wires it to pi.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { Type } from "typebox";
import {
	emptyGateState,
	endReviewGitSteps,
	FORCED_GIT_REASON,
	formatPlan,
	gateToolCall,
	gitForcesOrAmends,
	isTempLightKey,
	LEAD_FILE_LIMIT,
	lightFileKey,
	LIGHT_LIMIT_REASON,
	markDispatched,
	resolveGatePath,
	validatePlan,
	type GateState,
} from "./gate.ts";
import { classifyDifficulty, isLightDecision, type RouteDecision } from "../../xiegent-review/jev/difficulty.ts";
import { classifyJev } from "../../shared/jev-fallback.ts";
import { redactText } from "../../shared/redact.ts";
import { readTodoState } from "../../xiegent-review/continue/continue.ts";
import { branchMessages } from "../../xiegent-review/replycheck/replycheck.ts";
import { emptyLightMemory, judgeLightMessage, checkpointData, keepRecent, keptMessage, seedLightMemoryFromBranch, type LightDeps, type LightMemory } from "./light-verdict.ts";
import { isOff } from "../../shared/flags.ts";
import {
	isOrcaWorker,
	isOrcaWorkerDelegationBlocked,
	ORCA_WORKER_DELEGATION_BLOCK_REASON,
	syncOrcaWorkerFromPrompt,
} from "../../shared/orca-worker.ts";
import { findOrcaDelegation, isOrcaRedelegationAllowed, orcaDelegationReason } from "../../shared/orca-delegation.ts";
import { asShellToolCall } from "../../shared/shell-call.ts";
import { isPlanApproval, promptKind } from "./prompt-kind.ts";
import { isShortAnswer } from "../../shared/short-answer.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { blockingPending, endReviewBlockReason, isEndReviewEnabled, resolveRepo, taskInfoFor, type RepoId } from "../../shared/end-review-state.ts";

/**
 * End review gate (design §4.3): the block reason when this call would commit, merge, cherry-pick or hand
 * work to devops in a repository with an open end-review mark. bg_run reaches here as bash (asShellToolCall)
 * and codemode's nested bash calls arrive as their own tool_call events, so both need no case of their own.
 * Git runs only when some mark is open; a target that cannot be resolved is blocked by any open mark.
 */
function endReviewBlock(toolName: string, input: Record<string, unknown>, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
	if (!isEndReviewEnabled(env) || !blockingPending(undefined)) return undefined;
	const blocked = (repo: RepoId | undefined): string | undefined => {
		const entry = blockingPending(repo);
		return entry ? endReviewBlockReason(entry) : undefined;
	};
	const repoAt = (dir: string): RepoId | undefined => resolveRepo(dir);
	const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
	if (toolName === "bash") {
		const command = input.command;
		if (typeof command !== "string") return undefined;
		for (const step of endReviewGitSteps(command)) {
			const dir = step.dirs.reduce((base, d) => path.resolve(base, d), cwd);
			const reason = blocked(step.unknown ? undefined : repoAt(dir));
			if (reason) return reason;
		}
		return undefined;
	}
	if (toolName === "task") {
		const items: unknown[] = Array.isArray(input.tasks) && input.tasks.length > 0 ? input.tasks : [input];
		for (const item of items) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			if (str(rec.subagent_type) !== "devops") continue;
			const reason = blocked(repoAt(path.resolve(cwd, str(rec.cwd) ?? str(input.cwd) ?? ".")));
			if (reason) return reason;
		}
		return undefined;
	}
	if (toolName === "task_send") {
		const info = taskInfoFor(String(input.task_id ?? ""));
		if (info?.target !== "agent:devops") return undefined;
		return blocked(repoAt(info.cwd));
	}
	return undefined;
}

const TOOL_DESCRIPTION = [
	"Call this before the first file change (edit, write, mutating bash) or a task call that sends two or more backend/frontend/designer/planner items in one batch in each request; reading, research, one implementer task, and devops/qa tasks never need it.",
	"List the independent parts of the work with the role, files, and dependencies of each, keeping at most 3 non-.md files for the lead and delegating the rest. Parts that share decisions or files are one part for one implementer: do not split one feature across implementers.",
	"Dispatch every ready part in one task call with [Pn] in each description before editing anything yourself.",
	"A single-part plan is normal when the work is one feature; serialReason is optional.",
].join(" ");

/**
 * Bash forms named in the gate-forms hint. tests/gate-forms-hint.test.mjs checks every pass
 * example is read-only and every blocked example is a change under isReadOnlyBash, so the
 * hint cannot drift from the checker that parallel-gate, clarify-gate and retro-gate share.
 */
export const GATE_HINT_PASS_EXAMPLES: readonly string[] = [
	"rg -n foo docs -g '*.md'",
	"timeout 60 rg -n foo src",
	"for f in a b; do echo $f; done",
	"git status --short | head -20",
	"tasklist",
	"date +%H:%M",
];
export const GATE_HINT_BLOCKED_EXAMPLES: readonly string[] = [
	"pi-bolt --version",
	"node -e 'console.log(1)'",
	'tasklist //FI "IMAGENAME eq pi-bolt.exe"',
	"git fetch",
	"X=1 rg foo .",
	"find . -name '*.ts' | xargs rg foo",
	"rg foo docs/*.md",
	"rg foo ~/.pi",
	'for s in a b; do rg -l "$s" .; done',
	"git diff --stat $(git rev-list -1 HEAD) HEAD",
];

const quoteAll = (cmds: readonly string[]): string => cmds.map((c) => `\`${c}\``).join(", ");

/**
 * Static system-prompt rule naming the bash forms the gates block (2026-11-22 experiment:
 * 14 blocks in 8 runs with no hint, 10 in 24 with this rule, 5 in 24 with this rule plus
 * GATE_HINT_MESSAGE on each request).
 */
export const GATE_FORMS_GUIDELINE = [
	"Until you call parallel_plan, submit the clarify verdict, or save a pending retro, the gates run a bash command only when the read-only checker accepts every part of it.",
	`Plain reads pass, also inside pipes, \`;\`, \`&&\`, \`for\` loops, \`cd X &&\`, \`2>/dev/null\`, and after \`timeout N\`, for example: ${quoteAll(GATE_HINT_PASS_EXAMPLES)}.`,
	"These count as a change and are blocked: a program the checker does not know (pi-bolt, aside.exe, firebase, `node -e`, `python -c`, tasklist with options); git fetch, pull, or checkout; a variable assignment in front of a command; xargs with a target other than cat, wc, or echo; and `~`, `$`, a backtick, or a glob in an argument of rg, find, sed, awk, or git, loop variables included.",
	`Blocked examples: ${quoteAll(GATE_HINT_BLOCKED_EXAMPLES)}.`,
	"Write such reads with literal values (`-g '*.md'`, absolute paths), count or aggregate many files with ctx_execute (language javascript) when available, and when the work needs a blocked form, do the gate step first instead of retrying variants.",
].join(" ");

/** Short reminder attached to each new user request, right before the first tool call. */
export const GATE_HINT_MESSAGE =
	"[gate-hint] Before a gate step (parallel_plan, verdict, saving a retro), bash runs only when every part is a known read. Blocked: unknown programs (pi-bolt, node -e, python -c, tasklist with options), git fetch/pull/checkout, X=1 assignment before a command, xargs other than cat/wc/echo, and ~, $, backticks, or globs in rg/find/sed/awk/git arguments (including loop variable \"$s\"). Use -g '*.md' and absolute paths instead.";
export const GATE_HINT_CUSTOM_TYPE = "xiegent-gate-hint";

const FORCED_GIT_GUIDELINE = "A force push, commit --amend, or branch deletion is always blocked: fix it with a new commit.";

const GUIDELINES = [
	"Before the first file change (edit, write, mutating bash) or a task call with two or more backend/frontend/designer/planner items in this request, call parallel_plan: list the parts with the role, files, and dependencies of each (one part is normal when the work is one feature). Reading, research, a single implementer task, devops/qa tasks, and plain git add/commit/push are never blocked.",
	"When a request is judged light, you may edit up to 3 non-.md files without a plan. However, if the masked text exceeds 8000 characters or the text judged with prior conversation exceeds 2000 characters, the middle was not checked, so a plan is required even when judged light.",
	"For small tasks (at most 3 non-.md files; not guards, secrets, or auth), fix them directly as the lead without research subtasks, a design doc, or a reviewer. Run only typecheck and tests that use the changed module before submitting (CI runs full verification).",
	"After the plan, dispatch every ready part (no dependency, another role) in one task call with [Pn] in each description before editing anything.",
	"Edit only files of your own lead parts (at most 3 non-.md files in total) or of parts already dispatched; anything else needs a new parallel_plan call.",
	FORCED_GIT_GUIDELINE,
	"Read-only data analysis (counting, filtering, or aggregating logs, JSON, or session JSONL files) needs no parallel_plan: use read, grep, or find, or ctx_execute with language javascript when that tool is available. Do not write scripts to temp files or pipe heredocs into node or python through bash for this: the gates count those as file changes and block them.",
	GATE_FORMS_GUIDELINE,
	...(process.platform === "win32" ? ["On Windows, do not use ctx_execute with language shell or ctx_batch_execute: their shell processes hang."] : []),
	"Decide implementation ownership (lead directly vs. delegating) without asking the user: do it directly as the lead if it is one feature and at most 3 non-.md files, or delegate to implementer roles if it exceeds that or can be split in parallel. If the user specifies who should implement it, follow that.",
];

/** Test seams for the light path (R3). The real extension loading passes none of these. */
export interface GateOptions {
	/** Process env override for tests; defaults to reading `process.env` on each call. */
	env?: NodeJS.ProcessEnv;
	classify?: (text: string) => Promise<RouteDecision | null>;
	/** The two yes/no questions of the follow-up judging ("asks for new work", "separate task"); absent means Jev through the registry. */
	classifyContext?: LightDeps["ask"];
	now?: () => number;
	platform?: NodeJS.Platform;
	realpath?: (p: string) => string;
	setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * Added to a parallel_plan result with two or more parts when no todo is open (retro 2026-12-08: the third time the
 * lead tracked a multi-step request with the plan and prose only, so the user saw no progress list). The plan does not
 * show progress; the todo list does.
 */
export const TODO_HINT = "[todo-hint] 0 open todos: create a todo for each part of this plan and each remaining step, and mark each step completed as it finishes.";

/** True when the session's last todo snapshot has no pending or in_progress item; false when the session cannot be read. */
function noOpenTodo(ctx: unknown): boolean {
	try {
		const manager = (ctx as { sessionManager?: { getBranch?: unknown } } | null | undefined)?.sessionManager;
		if (!manager || typeof manager.getBranch !== "function") return false;
		const messages = branchMessages((manager.getBranch as () => unknown).call(manager));
		return readTodoState(messages, messages.length - 1).open.length === 0;
	} catch {
		return false;
	}
}

/** A verdict is awaited at most until 3 s after its prompt arrived. */
const LIGHT_WAIT_MS = 3000;
const PLAN_STATUS_KEY = "parallel-gate";

type BlockResult = { block: true; reason: string };

/** An Orca worker's tool_call answer: no delegation, no forced git, no Orca hand-off; everything else passes. */
function orcaWorkerToolCall(toolName: string, input: Record<string, unknown>, cwd: string, env: NodeJS.ProcessEnv): BlockResult | undefined {
	if (isOrcaWorkerDelegationBlocked(toolName, env)) {
		return { block: true, reason: ORCA_WORKER_DELEGATION_BLOCK_REASON };
	}
	const call = asShellToolCall(toolName, input, cwd);
	if (call.toolName === "bash") {
		const command = (call.input as Record<string, unknown>)?.command;
		if (typeof command === "string" && gitForcesOrAmends(command)) {
			return { block: true, reason: `[parallel-gate] ${FORCED_GIT_REASON}` };
		}
		// A worker does not start or hand off Orca work (spec 3.3 D4); the same switch as the task/Agent block opens it.
		if (typeof command === "string" && !isOrcaRedelegationAllowed(env)) {
			const delegation = findOrcaDelegation(command);
			if (delegation) return { block: true, reason: orcaDelegationReason(delegation.kind) };
		}
	}
	return undefined;
}

/** XIEGENT_PARALLEL_GATE=off: the plan rules are gone, the safety blocks and their one guideline stay. */
function registerSafetyOnly(pi: ExtensionAPI, currentEnv: () => NodeJS.ProcessEnv): void {
	pi.on("before_agent_start", (event) => {
		try {
			if (syncOrcaWorkerFromPrompt(typeof event.prompt === "string" ? event.prompt : "", currentEnv())) return undefined;
			const options = event.systemPromptOptions as { promptGuidelines?: string[] } | undefined;
			if (Array.isArray(options?.promptGuidelines)) options.promptGuidelines.push(FORCED_GIT_GUIDELINE);
		} catch (e) {
			console.error("[parallel-gate] before_agent_start failed:", e);
		}
		return undefined;
	});

	pi.on("tool_call", (event, ctx) => {
		try {
			if (isOrcaWorker(currentEnv())) return orcaWorkerToolCall(event.toolName, event.input ?? {}, ctx.cwd, currentEnv());
			const call = asShellToolCall(event.toolName, event.input ?? {}, ctx.cwd);
			const input = (call.input ?? {}) as Record<string, unknown>;
			const endReview = endReviewBlock(call.toolName, input, call.cwd ?? ctx.cwd, currentEnv());
			if (endReview) return { block: true, reason: endReview };
			if (call.toolName === "bash" && typeof input.command === "string" && gitForcesOrAmends(input.command)) {
				return { block: true, reason: `[parallel-gate] ${FORCED_GIT_REASON}` };
			}
			return undefined;
		} catch (e) {
			console.error("[parallel-gate] tool_call failed:", e);
			return undefined;
		}
	});
}

export default function xiegentGate(pi: ExtensionAPI, opts?: GateOptions): void {
	const currentEnv = (): NodeJS.ProcessEnv => opts?.env ?? process.env;
	if (taskDepth(currentEnv()) !== 0) return;
	if (isOff("XIEGENT_PARALLEL_GATE", currentEnv())) {
		registerSafetyOnly(pi, currentEnv);
		return;
	}

	const classifyOpt = opts?.classify;
	const nowFn = opts?.now ?? (() => Date.now());
	const platformOpt = opts?.platform;
	const realpathOpt = opts?.realpath;
	const setTimer = opts?.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
	const clearTimer = opts?.clearTimeout ?? ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));

	let state: GateState = emptyGateState();
	// Light-mode memory (R3): one verdict per request generation, plus the distinct
	// non-.md files it has allowed. The count resets only when a message starts a task (startLightVerdict).
	let registry: unknown;
	let statusCtx: unknown;
	let requestGen = 0;
	let promptAt = 0;
	let lightDecision: RouteDecision | null | undefined;
	let lightPending: Promise<RouteDecision | null> | null = null;
	let lightEnded = false;
	// What the follow-up judging remembers: the task under way, its rating and the messages since (issue #49).
	let lightMemory: LightMemory = emptyLightMemory();
	let lightSeeded = false;
	let lastLightEntry: string | undefined;
	const lightFiles = new Set<string>();

	function captureCtx(ctx: unknown): void {
		try {
			const ui = (ctx as { ui?: { setStatus?: unknown } } | null | undefined)?.ui;
			if (ui && typeof ui.setStatus === "function") statusCtx = ctx;
			registry = (ctx as { modelRegistry?: unknown } | null | undefined)?.modelRegistry ?? registry;
		} catch {
			// A ctx without a registry or UI just leaves the light path off.
		}
	}

	function setPlanStatus(text: string | undefined): void {
		try {
			const ui = (statusCtx as { ui?: { setStatus?: unknown } } | null | undefined)?.ui;
			if (ui && typeof ui.setStatus === "function") {
				(ui.setStatus as (key: string, value: string | undefined) => void).call(ui, PLAN_STATUS_KEY, text);
			}
		} catch {
			// Display only: never fail a turn over the status line.
		}
	}

	/** Restore only a heavy checkpoint; otherwise seed from the branch's unrated user messages. */
	function seedLightMemory(ctx: unknown): void {
		if (lightSeeded) return;
		try {
			const branch = (ctx as { sessionManager?: { getBranch?: () => unknown } } | null | undefined)?.sessionManager?.getBranch?.();
			if (!Array.isArray(branch)) return;
			const seeded = seedLightMemoryFromBranch(branch, lightMemory);
			lightMemory = seeded.memory;
			if (seeded.lastEntry !== undefined) lastLightEntry = seeded.lastEntry;
			lightSeeded = true;
		} catch {
			// Keep local memory and retry the branch on the next prompt.
		}
	}

	function commitLightMemory(): void {
		if (!("appendEntry" in pi) || typeof pi.appendEntry !== "function") return;
		const data = checkpointData(lightMemory);
		const serialized = JSON.stringify(data);
		if (serialized === lastLightEntry) return;
		try {
			pi.appendEntry("xiegent-light", data);
			lastLightEntry = serialized;
		} catch {
			// A host that cannot save memory must not change this turn's verdict.
		}
	}

	function recordLightMessage(prompt: string): void {
		requestGen += 1;
		promptAt = nowFn();
		lightDecision = null;
		lightPending = null;
		setPlanStatus(undefined);
		// The message is remembered (masked, then cut) whether or not it can be rated now: a later follow-up is rated with it.
		try {
			const kept = keptMessage(prompt);
			// (A seeded session may already end with this message.)
			if (lightMemory.recent.at(-1) !== kept) lightMemory = { ...lightMemory, recent: keepRecent([...lightMemory.recent, kept], lightMemory.anchor === "") };
		} catch {
			// Memory only: the verdict below still fails closed.
		}
	}

	/** Starts one Jev verdict for this prompt without waiting for it; a late answer for an older generation is dropped. */
	function startLightVerdict(prompt: string): void {
		recordLightMessage(prompt);
		const gen = requestGen;
		const startedAt = promptAt;
		lightDecision = undefined;
		// No injected classifier and no registry: classifyDifficulty could only answer
		// null, so settle synchronously and keep today's blocking (and sync handlers).
		if (classifyOpt === undefined && !registry) {
			lightDecision = null;
			return;
		}
		let withheld: RouteDecision | null = null;
		let heavySettled = false;
		let p: Promise<RouteDecision | null>;
		try {
			// The prompt goes to an external classifier: it is masked over the whole text first, then cut (inside judgeLightMessage).
			const deps: LightDeps = {
				difficulty: (text, timeoutMs) => {
					if (classifyOpt) return Promise.resolve(classifyOpt(text));
					if (isOff("XIEGENT_DIFFICULTY", currentEnv())) return Promise.resolve(null);
					return classifyDifficulty(text, { registry, timeoutMs, ignoreOff: true });
				},
				ask: (context, timeoutMs) => {
					if (opts?.classifyContext) return opts.classifyContext(context, timeoutMs);
					if (classifyOpt !== undefined || isOff("XIEGENT_DIFFICULTY", currentEnv()) || !registry) return Promise.resolve(null);
					return classifyJev(registry as never, context, { maxRetries: 0, timeoutMs, signal: AbortSignal.timeout(timeoutMs) });
				},
				now: nowFn,
			};
			p = judgeLightMessage(prompt, lightMemory, deps, startedAt, LIGHT_WAIT_MS).then((outcome) => {
				// A rating that is late, or for an older request, changes nothing: neither the memory nor the file count.
				if (gen === requestGen && nowFn() <= startedAt + LIGHT_WAIT_MS) {
					withheld = outcome.withheld;
					heavySettled = outcome.settledHeavy;
					lightMemory = outcome.next;
					if (lightSeeded) commitLightMemory();
					// A new task ends the file count of the task before it; a follow-up goes on with it.
					if (outcome.newTask) lightFiles.clear();
					return outcome.decision;
				}
				return null;
			});
		} catch {
			lightDecision = null;
			return;
		}
		lightPending = p;
		void p.then(
			(d) => {
				if (gen !== requestGen) return;
				lightDecision = d ?? null;
				if (lightPending === p) lightPending = null;
				if (!lightEnded) {
					const rated = withheld ?? d;
					if (rated && isLightDecision(rated)) {
						const hard = rated.tierProbs?.hard;
						const score = typeof hard === "number" && Number.isFinite(hard) ? (1 - hard).toFixed(2) : "0.00";
						setPlanStatus(withheld ? `plan: 필요(길이 초과, Jev ${score})` : `plan: 생략(Jev ${score})`);
					} else if (d || heavySettled) {
						setPlanStatus("plan: 필요");
					}
				}
			},
			() => {
				if (gen !== requestGen) return;
				lightDecision = null;
				if (lightPending === p) lightPending = null;
			},
		);
	}

	/**
	 * Light-mode answer for an edit/write that today's gate would block for want of a
	 * plan. Anything but a light verdict keeps the original block, and every failure
	 * inside the light calculation fails closed right here instead of reaching the
	 * allow-on-exception wrapper in the tool_call handler.
	 */
	function lightResult(input: Record<string, unknown>, cwd: string, decision: RouteDecision | null, original: BlockResult): BlockResult | undefined {
		const originalBlock: BlockResult = { block: true, reason: `[parallel-gate] ${original.reason}` };
		try {
			if (!isLightDecision(decision)) return originalBlock;
			const rawPath = input.path;
			if (typeof rawPath !== "string" || rawPath === "") return originalBlock;
			const resolved = resolveGatePath(rawPath, cwd);
			const key = lightFileKey(resolved, { platform: platformOpt, realpath: realpathOpt });
			// .md already passed inside gateToolCall. OS temp files pass here without
			// counting, judged on the realpath-canonical key (isTempLightKey) so a
			// symlink inside temp pointing back at the tree is counted, not exempted.
			if (isTempLightKey(key, cwd, { platform: platformOpt, realpath: realpathOpt })) return undefined;
			if (lightFiles.has(key)) return undefined;
			if (lightFiles.size >= LEAD_FILE_LIMIT) return { block: true, reason: `[parallel-gate] ${LIGHT_LIMIT_REASON}` };
			// Count at the moment of allowing, before the tool runs: a failed edit stays counted.
			lightFiles.add(key);
			return undefined;
		} catch {
			return originalBlock;
		}
	}

	/** Waits for the pending verdict, at most until LIGHT_WAIT_MS after its prompt; never rejects. */
	function lightResultAfterWait(input: Record<string, unknown>, cwd: string, original: BlockResult): Promise<BlockResult | undefined> {
		const originalBlock: BlockResult = { block: true, reason: `[parallel-gate] ${original.reason}` };
		const pending = lightPending;
		const gen = requestGen;
		const startedAt = promptAt;
		if (!pending) return Promise.resolve(lightResult(input, cwd, lightDecision ?? null, original));
		const remaining = startedAt + LIGHT_WAIT_MS - nowFn();
		if (!(remaining > 0)) return Promise.resolve(originalBlock);
		return new Promise<BlockResult | undefined>((resolve) => {
			let done = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (d: RouteDecision | null): void => {
				if (done) return;
				done = true;
				try {
					if (timer !== undefined) clearTimer(timer);
				} catch {
					// The verdict answer below stands either way.
				}
				const inTime = nowFn() <= startedAt + LIGHT_WAIT_MS;
				resolve(gen === requestGen ? lightResult(input, cwd, inTime ? d : null, original) : originalBlock);
			};
			try {
				timer = setTimer(() => finish(null), remaining);
			} catch {
				finish(null);
				return;
			}
			void pending.then(
				(d) => finish(d ?? null),
				() => finish(null),
			);
		}).catch(() => originalBlock);
	}
	// Task calls whose tool_call was allowed, by toolCallId: a part counts as dispatched only
	// once the tool_result arrives without an error (a rejected call starts no child).
	const pendingTasks = new Map<string, unknown>();

	pi.registerTool<any, unknown>({
		name: "parallel_plan",
		label: "Parallel plan",
		description: TOOL_DESCRIPTION,
		parameters: Type.Object({
			parts: Type.Array(
				Type.Object({
					id: Type.String(),
					role: Type.Union([
						Type.Literal("lead"),
						Type.Literal("backend"),
						Type.Literal("frontend"),
						Type.Literal("designer"),
						Type.Literal("devops"),
						Type.Literal("qa"),
						Type.Literal("reviewer"),
						Type.Literal("explore"),
						Type.Literal("librarian"),
						Type.Literal("security-reviewer"),
						Type.Literal("planner"),
						Type.Literal("debugger"),
					]),
					summary: Type.String(),
					files: Type.Optional(Type.Array(Type.String())),
					dependsOn: Type.Optional(Type.Array(Type.String())),
				}),
			),
			serialReason: Type.Optional(Type.String()),
		}),

		async execute(_id, params, _signal, _onUpdate, ctx) {
			captureCtx(ctx);
			const res = validatePlan(params, new Date());
			if (!res.ok) throw new Error(res.error);
			state = { plan: res.plan, dispatched: [] };
			// Calling the plan ends light mode: today's plan rules take over.
			lightEnded = true;
			setPlanStatus(undefined);
			const text = formatPlan(res.plan, []);
			const hint = res.plan.parts.length >= 2 && !isOrcaWorker(currentEnv()) && noOpenTodo(ctx) ? `\n\n${TODO_HINT}` : "";
			return { content: [{ type: "text", text: text + hint }], details: undefined };
		},
	});

	pi.on("before_agent_start", (event, ctx) => {
		let hint: { message: { customType: string; content: string; display: false } } | undefined;
		try {
			captureCtx(ctx);
			const prompt = typeof event.prompt === "string" ? event.prompt : "";
			if (syncOrcaWorkerFromPrompt(prompt, currentEnv())) {
				requestGen += 1;
				state = emptyGateState();
				pendingTasks.clear();
				lightFiles.clear();
				lightMemory = emptyLightMemory();
				lightPending = null;
				lightDecision = null;
				setPlanStatus(undefined);
				return undefined;
			}
			const kind = promptKind(prompt, (event as { messageType?: unknown }).messageType);
			const keepsPlan = kind === "injected" || isShortAnswer(prompt) || isPlanApproval(prompt);
			if (prompt && !keepsPlan) {
				state = emptyGateState();
				pendingTasks.clear();
				// The light file count does NOT reset here: a message that is only a follow-up ("ok go ahead") is not a new
				// task and must not hand back the 3-file allowance. It resets when the follow-up judging says the message
				// starts a task (startLightVerdict).
			}
			const options = event.systemPromptOptions as { promptGuidelines?: string[] } | undefined;
			if (Array.isArray(options?.promptGuidelines)) {
				options.promptGuidelines.push(...GUIDELINES);
			}
			if (prompt.trim() !== "" && kind !== "injected") {
				lightEnded = state.plan !== null;
				seedLightMemory(ctx);
				const maskedPrompt = redactText(prompt);
				if (kind === "tagged-unparsed" || lightEnded) recordLightMessage(maskedPrompt);
				else startLightVerdict(maskedPrompt);
				if (kind === "user") hint = { message: { customType: GATE_HINT_CUSTOM_TYPE, content: GATE_HINT_MESSAGE, display: false } };
			}
		} catch (e) {
			console.error("[parallel-gate] before_agent_start failed:", e);
		}
		return hint;
	});

	pi.on("tool_call", (event, ctx) => {
		try {
			captureCtx(ctx);
			if (isOrcaWorker(currentEnv())) return orcaWorkerToolCall(event.toolName, event.input ?? {}, ctx.cwd, currentEnv());
			const call = asShellToolCall(event.toolName, event.input ?? {}, ctx.cwd);
			const cwd = call.cwd ?? ctx.cwd;
			const endReview = endReviewBlock(call.toolName, (call.input ?? {}) as Record<string, unknown>, cwd, currentEnv());
			if (endReview) return { block: true, reason: endReview };
			const v = gateToolCall(call.toolName, call.input as Record<string, unknown>, state, cwd, { orcaOwnTerminal: currentEnv().ORCA_TERMINAL_HANDLE?.trim() });
			if (!v) {
				if (event.toolName === "task") pendingTasks.set(event.toolCallId, event.input ?? {});
				return undefined;
			}
			// Light mode is consulted only where the missing plan would block an
			// edit/write today. Bash and task keep today's answer whatever the verdict.
			const isEditWrite = call.toolName === "edit" || call.toolName === "write";
			if (!isEditWrite || state.plan || lightEnded) return { block: true, reason: `[parallel-gate] ${v.reason}` };
			if (lightDecision !== undefined || !lightPending) {
				return lightResult(call.input as Record<string, unknown>, cwd, lightDecision ?? null, v);
			}
			if (!(promptAt + LIGHT_WAIT_MS - nowFn() > 0)) return { block: true, reason: `[parallel-gate] ${v.reason}` };
			// pi awaits tool_call handlers, so this promise holds the call at most
			// until the prompt's 3-second deadline (lightResultAfterWait never rejects).
			return lightResultAfterWait(call.input as Record<string, unknown>, cwd, v);
		} catch (e) {
			console.error("[parallel-gate] tool_call failed:", e);
			return undefined;
		}
	});

	pi.on("tool_result", (event) => {
		try {
			const input = pendingTasks.get(event.toolCallId);
			if (input === undefined) return undefined;
			pendingTasks.delete(event.toolCallId);
			if (!event.isError) state = markDispatched(state, input);
			return undefined;
		} catch (e) {
			console.error("[parallel-gate] tool_result failed:", e);
			return undefined;
		}
	});
}
