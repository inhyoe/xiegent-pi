/**
 * Background-task lifecycle for xiegent-task (see ./index.ts).
 *
 * Owns the background task map and id sequence, the rest-map handoff across /reload, completion
 * batching, the settle/verify ordering, and the task_output / task_cancel / /tasks text building.
 * Everything environment-specific (pi.sendMessage, the reviewer Jev check, the TUI widget) comes
 * through hooks, so this module has no @earendil-works runtime imports and tests can drive it
 * directly with fake hooks.
 */
import { type ChildState, cap, isDone } from "./child-run.ts";
import { annotateQaOutput } from "./qa-evidence.ts";
import { redactText } from "../shared/redact.ts";
import { idleFor, timingLines, usageLine } from "./render.ts";
import { type WorktreeInfo, type WorktreeReport, worktreeNote } from "./worktree.ts";
import { CHECK_KEY, type ChecksResult, abortChecksFor, checksAttrValue, formatChecksFailureBlock, formatChecksSummary, getCheckSemaphore, harnessErrorResult, isCheckTarget, leadText, runTaskChecks } from "./checks.ts";
import { autoReviewPhaseLabel, getAutoReviewState, sanitizeRelay } from "./auto-review.ts";
import { formatReviewerTaskRow } from "./session-view.ts";

export interface BgTask {
	id: string;
	state: ChildState;
	controller: AbortController;
	done: Promise<void>;
	finish: () => void;
	/** Result already handed to the model via task_output or a notification. */
	delivered: boolean;
	/** task_output calls currently waiting on this task. */
	awaited: number;
	/** onSettled already ran (finish called, queued for delivery). */
	settled?: boolean;
	/** Reviewer Jev check in flight / finished; at most one check runs per task, even across /reload. */
	verifying?: boolean;
	verified?: boolean;
	/** Formatted working-tree block for the completion notification (implementer roles only). */
	gitStatusBlock?: string;
	/** Worktree line for the completion notification (tasks started with `worktree: true`). */
	worktreeBlock?: string;
	/** Run generation whose worktree report was collected into worktreeBlock. */
	worktreeCollected?: number;
	/** Run generation; bumped on reopen so a stale verify/collect settles nothing. */
	run?: number;
	/** Hard time limit of one run (spec.timeoutMs); the pre-timeout grace steer is timed from it. */
	timeoutMs?: number;
	/** Deterministic check commands stored verbatim; re-run on every run of this task. */
	checks?: string[];
	checksResult?: ChecksResult;
	/** Run generation whose checks were collected (the run gate for pending vs harness error). */
	checksCollected?: number;
	/** Repository roots captured at call time; revalidation never re-reads the git worktree list. */
	checksRoots?: string[];
	checksExtraRoots?: string[];
	/** Abort handle of the in-flight check stage (also registered in the globalThis semaphore state). */
	checksAbort?: AbortController;
	checksCancelRequested?: boolean;
	/** Hidden paired reviewer of an auto-review loop: no /tasks row, no statusBlock line, no own notification. */
	hidden?: boolean;
	/** Verbatim auto-review <task-notification> built by the loop (already sanitizeRelay-wrapped inside). */
	customNotification?: string;
	/** Auto-review loop still owns this task: task_output must not mark it delivered. */
	holdDelivery?: boolean;
	/** Raw git summary kept for the loop's final notification (before formatGitStatusBlock's line cap). */
	gitStatusRaw?: string;
	/** Run generation whose completion notification was already queued (at most once per run). */
	queuedRun?: number;
	/** Persisted session id for the active run (kept on BgTask across /reload for read-only viewing). */
	sessionId?: string;
	/** Lease-barrier entries of a cwd-only task that re-entered a linked worktree (no state.worktree): snapshot-protected while active, released when the task closes. */
	leaseEntries?: { paths: string[]; branches: string[] };
}

/**
 * Background tasks survive /reload. pi invalidates the old extension instance's `pi` and `ctx` on reload,
 * so the retiring instance parks its tasks here instead of aborting them, and the next instance adopts them
 * in session_start. Children keep running in the old instance's closures; only settlement moves over.
 */
export const HANDOFF_KEY = Symbol.for("xiegent.task.handoff");
export interface Handoff {
	tasks: BgTask[];
	seq: number;
	/** The retiring instance's model rest map; the adopter shares the same object. */
	unavailable: Map<string, number>;
	/** Set by the adopting instance; a task that finishes before adoption is settled by the adopter. */
	settle?: (t: BgTask) => void;
}

export interface RegistryHooks {
	/** Delivers one batched completion message (pi.sendMessage in the extension). */
	send: (msg: { content: string; tasks: ChildState[]; quiet?: boolean }) => void;
	/** Advisory reviewer Jev check; runs before settle, at most once per task. Never throws. */
	verifyReviewer?: (t: BgTask) => Promise<void>;
	/**
	 * Runs `git status --short --branch` in a finished implementer child's cwd; the output is appended
	 * to its completion notification. Fail-open: an undefined result, a throw, or a timeout appends
	 * nothing. Absent: no block is appended.
	 */
	gitStatus?: (cwd: string) => Promise<string | undefined>;
	/** How long the git runner may take before the completion is delivered without it (default 3000). */
	gitStatusTimeoutMs?: number;
	/**
	 * End of a worktree task: count its changes and name it in the notification. Nothing is removed here —
	 * the RPC child stays alive-idle (a follow-up task_send needs its files) and a panel shares one
	 * worktree between its children — so removal stays the manual command the line spells out.
	 * Fail-open: a throw reports "changes unknown". Absent: no such line.
	 */
	worktreeReport?: (info: WorktreeInfo) => Promise<WorktreeReport>;
	/** Runs the deterministic checks of one finished run. Default: runTaskChecks (checks.ts). Never needs to handle stale runs: the registry drops them. */
	runChecks?: (t: BgTask, run: number, signal: AbortSignal) => Promise<ChecksResult>;
	/** Called when a task settles (widget refresh). */
	onChange?: () => void;
	/** Called with the state of a started or adopted running child (widget tracking). */
	track?: (s: ChildState) => void;
	/** True when the task's child process is still alive and idle (kept open after its run). */
	isOpen?: (id: string) => boolean;
	/** Called after each flush with the ids whose completion notifications were delivered. */
	onDelivered?: (ids: string[]) => void;
	/** Auto-review: true keeps this settle away from the normal verify/checks/notify path; onLoopSettle drives it. */
	interceptSettle?: (t: BgTask) => boolean;
	onLoopSettle?: (t: BgTask) => void;
	/** Auto-review: a task is being cancelled / dropped without /reload (cancel, stash, non-reload adopt). */
	onTaskGone?: (t: BgTask) => void;
	/** Auto-review phase label for statusBlock/output; default reads the shared loop state. */
	loopPhaseLabel?: (id: string) => string | undefined;
	/** Auto-review paired reviewer task id for `/tasks`; default reads the shared loop state. */
	loopReviewerId?: (implId: string) => string | undefined;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (h: unknown) => void;
}

export interface TaskRegistry {
	get(id: string): BgTask | undefined;
	list(): BgTask[];
	ids(): string[];
	/**
	 * Reserves the next task id. A task that must be prepared before it starts (a worktree is named
	 * after its id) reserves the id first and passes it to register.
	 */
	nextId(): string;
	/** Registers one started background child: assigns the id (or keeps a reserved one), stamps state.id, and tracks it. */
	register(parts: { state: ChildState; controller: AbortController; done: Promise<void>; finish: () => void; id?: string; timeoutMs?: number; checks?: string[]; checksRoots?: string[]; checksExtraRoots?: string[]; hidden?: boolean; sessionId?: string }): BgTask;
	/** Settles a finished task here, or in the instance that adopted it after /reload. */
	settle(t: BgTask): void;
	/**
	 * Starts another run on a settled task (follow-up): status back to running, delivered=false,
	 * so the next settle produces a fresh completion notification (verified again for reviewers).
	 * Returns false for unknown/cancelled ids.
	 */
	reopen(id: string): boolean;
	/** Queues a child question notification in the shared batch; false for unknown/cancelled ids. `target` overrides the shown sender role (a hidden reviewer's question rides its implementer's id). */
	notifyQuestion(id: string, msg: { questionId: string; question: string }, opts?: { target?: string }): boolean;
	/** Queues a child progress-report notification in the shared batch; false for unknown/cancelled ids. */
	notifyReport(id: string, text: string, opts?: { target?: string; quiet?: boolean }): boolean;
	/** Auto-review driver seams: run only the deterministic checks stage of the task's current run. */
	runChecksStage(t: BgTask): Promise<void>;
	/** Auto-review driver seams: collect git status + worktree blocks of the current run. `isValid` guards shared writes against stale owners/cancellation. */
	collectMeta(t: BgTask, isValid?: () => boolean): Promise<void>;
	/** Auto-review driver seams: deliver the (custom) final notification through the normal queue. Returns true when handled/queued, false when skipped (cancelled/closed/retired). */
	finishDelivery(t: BgTask): boolean;
	/** Auto-review driver seams: abort the in-flight checks stage (and any queued waiter) of this task. */
	abortChecksStage(t: BgTask): void;
	/**
	 * Adopts a parked handoff in session_start. A non-reload start aborts the parked children instead.
	 * Returns the adopted rest map (the caller rebuilds its retrier around it) when one was handed over.
	 */
	adopt(reason: string): { rests?: Map<string, number> };
	/** session_shutdown: on /reload parks the tasks and joins the rest map to the handoff; otherwise aborts running children. */
	stash(reason: string, rests: Map<string, number>): void;
	/** The task_output result text; throws for an unknown id, like the tool did. */
	output(id: string): string;
	/** The task_cancel result: found=false when no task matched, else the cancelled ids. */
	cancel(id: string): { found: boolean; cancelled: string[] };
	/** The /tasks rows. */
	tasksText(): string[];
	/**
	 * Short live status block for the lead (injected at before_agent_start): one line per task with
	 * id, label, status (running with elapsed minutes / completed / failed / cancelled, plus
	 * idle-open when the child process is still open) and whether its result was delivered yet.
	 * At most 15 lines; undefined when there are no tasks.
	 */
	statusBlock(nowMs?: number): string | undefined;
}

/** Grace lead time is this share of the run's hard limit... */
export const GRACE_LEAD_RATIO = 0.1;
/** ...clamped to this range: a short run still gets a minute, a long one never more than three. */
export const GRACE_LEAD_MIN_MS = 60_000;
export const GRACE_LEAD_MAX_MS = 180_000;
/** Runs shorter than this get no grace steer: half the run would be the grace turn. */
export const GRACE_MIN_TIMEOUT_MS = 180_000;
export const GRACE_MESSAGE =
	"Time is almost up: stop starting new work and report what you have now — what you changed (files), test results, and what is left — in the required final format.";

/**
 * How long before a run's hard time limit the child is steered to stop and report (item H1 grace turn):
 * 10% of the limit clamped to GRACE_LEAD_MIN_MS..GRACE_LEAD_MAX_MS, and never more than half the run
 * (a limit under 2x the lead gets timeoutMs / 2, so the steer still lands mid-run).
 */
export function graceLeadMs(timeoutMs: number): number {
	const lead = Math.min(GRACE_LEAD_MAX_MS, Math.max(GRACE_LEAD_MIN_MS, Math.round(timeoutMs * GRACE_LEAD_RATIO)));
	return Math.min(lead, Math.round(timeoutMs / 2));
}

/** Delay from a run's start until its grace steer, or undefined when the limit gets no grace steer. */
export function graceDelayMs(timeoutMs: number): number | undefined {
	if (!Number.isFinite(timeoutMs) || timeoutMs < GRACE_MIN_TIMEOUT_MS) return undefined;
	return timeoutMs - graceLeadMs(timeoutMs);
}

export interface GraceScheduler {
	/** (Re)arm one run's grace steer. `startedAt` (epoch ms) times it from the run's real start (e.g. after /reload adoption) and identifies the run for fired-once tracking; without it, timed from now with no fired tracking. When the grace moment already passed (adoption inside the last grace lead), the steer fires immediately (delay 0) so the run still gets its one turn. Re-arming a run whose grace already fired is a no-op. */
	arm(id: string, timeoutMs: number, startedAt?: number): void;
	/** Ends one run's grace tracking: clears its pending timer and forgets its fired record. */
	disarm(id: string): void;
	/** Clears pending timers only: fired records survive so a /reload re-arm still skips already-fired runs. */
	disarmAll(): void;
}

/** One armed grace timer. The creating scheduler's clearTimer travels with its handle. */
export interface GraceTimer {
	handle: unknown;
	clearTimer: (handle: unknown) => void;
}
/** Grace timers keyed by task id; pass one shared store across /reload so any instance can disarm. */
export type GraceTimerStore = Map<string, GraceTimer>;
/**
 * Runs whose grace steer already fired, keyed by task id to the firing run's `startedAt`.
 * Pass one shared store across /reload (alongside the timer store) so the adopting instance
 * re-arms only runs that have not fired yet. Entries are forgotten when the run ends
 * (disarm) and replaced when a new run arms; disarmAll keeps them because the runs continue.
 */
export type GraceFiredStore = Map<string, number>;

/**
 * One steer per run, graceLeadMs(timeoutMs) before the hard limit kills the child, so a worker
 * that would be cut off mid-investigation gets one chance to stop starting work and report what it has. Timers and the
 * clock come through deps so tests drive it with fake timers; `steer` returning false (child not
 * running) is fine — the steer is simply lost.
 */
export function createGraceScheduler(deps: {
	steer: (id: string, text: string) => boolean;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (h: unknown) => void;
	now?: () => number;
	/** Shared across extension instances on /reload; timers stay keyed by task id. */
	timers?: GraceTimerStore;
	/** Shared across extension instances on /reload; fired runs stay keyed by task id. */
	fired?: GraceFiredStore;
}): GraceScheduler {
	const setTimer =
		deps.setTimer ??
		((fn: () => void, ms: number) => {
			const h = setTimeout(fn, ms);
			(h as { unref?: () => void }).unref?.();
			return h;
		});
	const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
	const now = deps.now ?? (() => Date.now());
	const timers = deps.timers ?? new Map<string, GraceTimer>();
	const fired = deps.fired ?? new Map<string, number>();
	const clearTimerOnly = (id: string): void => {
		const timer = timers.get(id);
		if (timer !== undefined) {
			timer.clearTimer(timer.handle);
			timers.delete(id);
		}
	};
	const disarm = (id: string): void => {
		clearTimerOnly(id);
		fired.delete(id); // the run ended: its fired record must not block the next run
	};
	return {
		arm(id, timeoutMs, startedAt) {
			// A run whose grace already fired never steers twice, even when /reload re-arms it.
			if (startedAt !== undefined && fired.get(id) === startedAt) return;
			clearTimerOnly(id);
			if (startedAt !== undefined && fired.has(id)) fired.delete(id); // stale record of an older run
			const base = graceDelayMs(timeoutMs);
			if (base === undefined) return;
			const delay = startedAt === undefined ? base : Math.max(0, startedAt + base - now());
			const timer: GraceTimer = { handle: undefined, clearTimer };
			timer.handle = setTimer(() => {
				if (timers.get(id) === timer) timers.delete(id);
				if (startedAt !== undefined) fired.set(id, startedAt);
				try {
					deps.steer(id, GRACE_MESSAGE);
				} catch { /* a throwing steer loses the grace turn, never the run */ }
			}, delay);
			timers.set(id, timer);
		},
		disarm,
		disarmAll() {
			for (const id of [...timers.keys()]) clearTimerOnly(id);
		},
	};
}

export const GIT_STATUS_LABEL = "Working tree at completion (may include other workers' changes):";
export const GIT_STATUS_MAX_LINES = 30;
/** Roles whose completion notification carries the real working-tree state: the ones that change files. */
const IMPLEMENTER_TARGETS = new Set(["agent:backend", "agent:frontend", "agent:devops", "agent:planner"]);

/** Formats raw `git status --short --branch` output as the completion block, capped at GIT_STATUS_MAX_LINES lines. */
export function formatGitStatusBlock(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const text = redactText(raw).replace(/\r\n?/g, "\n").replace(/\n+$/, "");
	if (!text.trim()) return undefined;
	const lines = text.split("\n");
	const kept = lines.slice(0, GIT_STATUS_MAX_LINES);
	const note = lines.length > kept.length ? `\n... truncated (${lines.length - kept.length} more lines)` : "";
	return `${GIT_STATUS_LABEL}\n${kept.join("\n")}${note}`;
}

/** Head/tail bytes kept in a completion notification whose body exceeds NOTIFY_BODY_MAX_BYTES. */
export const NOTIFY_HEAD_BYTES = 1024;
export const NOTIFY_TAIL_BYTES = 3072;

/** Body size above which the notification keeps only its head and tail. */
export const NOTIFY_BODY_MAX_BYTES = 4096;

/** How far a cut may move to reach a line boundary; keeps both ends within their byte budget. */
const NOTIFY_SNAP_BYTES = 200;

/**
 * The completion-notification body: the whole text up to NOTIFY_BODY_MAX_BYTES, else its first
 * NOTIFY_HEAD_BYTES and last NOTIFY_TAIL_BYTES around one omission line. The lead reads the full text with
 * task_output, and reports end with Done:/Verified:/Open:, so the tail is what the notification must keep.
 * Cuts never split a UTF-16 surrogate pair or a multi-byte character (they count UTF-8 bytes per code
 * point), and back off to a line boundary when one is within NOTIFY_SNAP_BYTES of the cut.
 */
export function trimNotificationBody(text: string, id: string): string {
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes <= NOTIFY_BODY_MAX_BYTES) return text;
	const omittedKb = Math.max(1, Math.round((bytes - NOTIFY_HEAD_BYTES - NOTIFY_TAIL_BYTES) / 1024));
	const marker = `[… 중간 ${omittedKb} KB 생략 — 전체는 task_output("${id}")]`;
	return `${cutBytes(text, NOTIFY_HEAD_BYTES, true)}\n${marker}\n${cutBytes(text, bytes - NOTIFY_TAIL_BYTES, false)}`;
}

/** The first `max` bytes of `text` (fromStart) or its last ones, moved back to a line boundary when one is close. */
function cutBytes(text: string, max: number, fromStart: boolean): string {
	const chars = Array.from(text); // code points: never splits a surrogate pair
	const sizes = chars.map((c) => Buffer.byteLength(c, "utf8"));
	const total = sizes.reduce((a, b) => a + b, 0);
	if (fromStart) {
		let used = 0;
		let end = 0;
		while (end < chars.length && used + sizes[end] <= max) used += sizes[end++];
		let back = 0;
		for (let at = end; at > 0 && back + sizes[at - 1] <= NOTIFY_SNAP_BYTES; ) {
			const c = chars[at - 1];
			back += sizes[at - 1];
			at--;
			if (c === "\n") return chars.slice(0, at).join("");
		}
		return chars.slice(0, end).join("");
	}
	let used = 0;
	let start = chars.length;
	while (start > 0 && used + sizes[start - 1] <= total - max) used += sizes[--start];
	let fwd = 0;
	for (let at = start; at < chars.length && fwd + sizes[at] <= NOTIFY_SNAP_BYTES; ) {
		const c = chars[at];
		fwd += sizes[at];
		at++;
		if (c === "\n") return chars.slice(at).join("");
	}
	return chars.slice(start).join("");
}

/** Tasks that will still wake the lead: queued/running, or finished (not cancelled) with their completion undelivered. */
export function pendingWakeCount(tasks: readonly BgTask[]): number {
	let n = 0;
	for (const t of tasks) {
		if (t.hidden) continue;
		if (!isDone(t.state)) n++;
		else if (t.state.status !== "cancelled" && !t.delivered) n++;
	}
	return n;
}

export function createTaskRegistry(hooks: RegistryHooks): TaskRegistry {
	const bg = new Map<string, BgTask>();
	let seq = 0;
	let retired: Handoff | undefined; // set when this instance hands its tasks to the next one on /reload
	let closed = false; // set on every session_shutdown: this instance's pi and ctx are stale from then on

	const setTimer = hooks.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
	const clearTimer = hooks.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
	const now = hooks.now ?? (() => Date.now());
	const gitTimeoutMs =
		hooks.gitStatusTimeoutMs !== undefined && Number.isFinite(hooks.gitStatusTimeoutMs) && hooks.gitStatusTimeoutMs > 0 ? hooks.gitStatusTimeoutMs : 3000;

	// ---- notification delivery: batch everything that arrives within 500 ms into one message.
	// Completions, child questions and child reports share one queue so a single flush carries
	// them together; onDelivered reports only the completion ids (index feeds idle-closer.notified).
	type PendingEntry =
		| { kind: "completion"; task: BgTask }
		| { kind: "question"; task: BgTask; questionId: string; question: string; target?: string }
		| { kind: "report"; task: BgTask; text: string; target?: string; quiet?: boolean };
	let pending: PendingEntry[] = [];
	let flushTimer: unknown;
	const OPEN_LINE =
		"This task is still open: task_send(task_id, message) continues it with its context; task_close(task_id) ends it. It closes automatically when this turn ends without either.";
	const checksOf = (t: BgTask) => {
		const target = isCheckTarget(t.state.target);
		const has = Boolean(t.checks?.length);
		// A cancelled run never runs its checks (cancelled child) or had them cancelled: either way
		// the verdict is FAIL (cancelled), never an eternal pending. A stored result wins.
		const result = has && t.state.status === "cancelled" && t.checksResult === undefined
			? { status: "fail" as const, commands: [], reason: "cancelled" }
			: t.checksResult;
		const collected = result !== t.checksResult || t.checksCollected === (t.run ?? 0);
		return { target, has, collected, result };
	};
	const renderNotification = (t: BgTask) => {
		if (t.customNotification) return t.customNotification;
		const s = t.state;
		// Trim only the notification: the redacted (and QA-annotated) output itself stays whole for task_output.
		const raw = annotateQaOutput(s.target, s.output);
		const body = leadText(s.status === "completed" ? trimNotificationBody(raw, t.id) : `ERROR: ${s.error}\n\n${trimNotificationBody(raw, t.id)}`);
		const { target, has, collected, result } = checksOf(t);
		const attr = target ? ` checks="${checksAttrValue(result, has, collected)}"` : "";
		const summary = target ? `${formatChecksSummary(result, has, collected)}\n` : "";
		const failBlock = target && collected ? formatChecksFailureBlock(result) : undefined;
		const checksSeg = failBlock ? `\n\n${failBlock}` : "";
		const git = t.gitStatusBlock ? `\n\n${leadText(t.gitStatusBlock)}` : "";
		const wt = t.worktreeBlock ? `\n${leadText(t.worktreeBlock)}` : "";
		const open = hooks.isOpen?.(t.id) ? `\n${OPEN_LINE}` : "";
		const resume = s.resumeKey ? `\nresume: ${s.resumeKey} (task with resume: "${s.resumeKey}")` : "";
		const timing = timingLines(s);
		// Structural backstop (per-field leadText above stays): the FINAL inner string between the
		// harness-written tags is neutralized once, so any child-derived fragment that reaches the
		// inner text by another route (e.g. a slow tool's JSON-stringified args inside timingLines)
		// still cannot forge a tag boundary. Harness content holds no "<task-", and it is idempotent.
		const inner = `${leadText(s.label)}\n${usageLine(s)}\n${timing ? `${timing}\n` : ""}${summary}\n${body}${resume}${checksSeg}${git}${wt}${open}`;
		return `<task-notification task_id="${t.id}" status="${s.status}" target="${s.target}"${attr}>\n${leadText(inner)}\n</task-notification>`;
	};
	/** Only harness-shaped ids (randomUUID) may appear in an opening-tag attribute. */
	const QUESTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
	const renderQuestion = (t: BgTask, questionId: string, question: string, target?: string) =>
		`<task-question task_id="${t.id}" question_id="${questionId}" target="${target ?? t.state.target}">\n${leadText(`${sanitizeRelay(question, "ask-lead").wrapped}\n\nAnswer with task_send(task_id, message). The child is waiting (up to its timeout).`)}\n</task-question>`;
	const renderReport = (t: BgTask, text: string, target?: string) =>
		`<task-report task_id="${t.id}" target="${target ?? t.state.target}">\n${leadText(sanitizeRelay(text, "report-lead").wrapped)}\n</task-report>`;
	const flush = () => {
		flushTimer = undefined;
		if (closed) return; // this instance's pi is stale after shutdown
		const due = pending.filter((e) => e.kind !== "completion" || !e.task.delivered);
		pending = [];
		if (due.length === 0) return;
		const loudParts: string[] = [];
		const loudStates: ChildState[] = [];
		const quietParts: string[] = [];
		const quietStates: ChildState[] = [];
		const completedTasks: BgTask[] = [];
		const quietDue: PendingEntry[] = [];
		for (const e of due) {
			if (e.kind === "completion") {
				completedTasks.push(e.task);
				loudParts.push(renderNotification(e.task));
				loudStates.push(e.task.state);
			} else if (e.kind === "question") {
				loudParts.push(renderQuestion(e.task, e.questionId, e.question, e.target));
				loudStates.push(e.task.state);
			} else if (e.quiet) {
				quietParts.push(renderReport(e.task, e.text, e.target));
				quietStates.push(e.task.state);
				quietDue.push(e);
			} else {
				loudParts.push(renderReport(e.task, e.text, e.target));
				loudStates.push(e.task.state);
			}
		}
		if (loudParts.length > 0) {
			try {
				hooks.send({ content: loudParts.join("\n\n"), tasks: loudStates });
			} catch (err) {
				for (const t of completedTasks) {
					if (t.queuedRun === (t.run ?? 0)) t.queuedRun = undefined;
				}
				pending = [...due, ...pending];
				throw err;
			}
			const completedIds: string[] = [];
			for (const t of completedTasks) {
				t.delivered = true;
				completedIds.push(t.id);
			}
			if (completedIds.length > 0) {
				try { hooks.onDelivered?.(completedIds); } catch { /* closer/presentation error must not unmark delivered */ }
			}
		}
		if (quietParts.length > 0) {
			try {
				hooks.send({ content: quietParts.join("\n\n"), tasks: quietStates, quiet: true });
			} catch (err) {
				pending = [...quietDue, ...pending];
				throw err;
			}
		}
	};
	const enqueue = (e: PendingEntry): boolean => {
		if (closed) return false;
		if (flushTimer === undefined) {
			try {
				flushTimer = setTimer(flush, 500);
			} catch {
				flushTimer = undefined;
				return false;
			}
			if (flushTimer === undefined) return false;
		}
		if (e.kind === "completion" && pending.some((p) => p.kind === "completion" && p.task === e.task)) {
			return true;
		}
		pending.push(e);
		return true;
	};
	const queue = (t: BgTask): boolean => enqueue({ kind: "completion", task: t });

	/**
	 * Implementer completion git status: at most gitTimeoutMs, and fail-open (a throw, a timeout,
	 * or a non-repository appends nothing), so it never blocks or breaks delivery.
	 * Tied to a run generation: a reopen bumps t.run, and a stale collection writes nothing.
	 */
	const collectGitStatus = async (t: BgTask, run: number, isValid?: () => boolean): Promise<void> => {
		const valid = (): boolean => (t.run ?? 0) === run && (!isValid || isValid());
		if (!valid()) return; // stale: a reopen or owner/loop transition superseded this run
		try {
			const runner = hooks.gitStatus;
			if (!runner || !(IMPLEMENTER_TARGETS.has(t.state.target) || t.state.editLimit === "small") || t.state.status === "cancelled" || !t.state.cwd) {
				if (valid()) {
					t.gitStatusBlock = undefined;
					t.worktreeBlock = undefined;
				}
				return;
			}
			const cwd = t.state.cwd;
			const raw = await new Promise<string | undefined>((resolve) => {
				let settled = false;
				let timer: ReturnType<typeof setTimeout> | undefined;
				const done = (v: string | undefined): void => {
					if (!settled) {
						settled = true;
						if (timer !== undefined) clearTimeout(timer);
						resolve(v);
					}
				};
				timer = setTimeout(() => done(undefined), gitTimeoutMs);
				timer.unref?.();
				// Route through a promise so a synchronously throwing runner lands in done too.
				void Promise.resolve()
					.then(() => runner(cwd))
					.then(done, () => done(undefined));
			});
			if (!valid()) return; // stale: leave the newer run/owner's block alone
			const block = formatGitStatusBlock(raw);
			if (!valid()) return;
			t.gitStatusRaw = raw;
			t.gitStatusBlock = block;
		} catch {
			if (valid()) {
				t.gitStatusRaw = undefined;
				t.gitStatusBlock = undefined; // fail-open: the completion goes out without the block
			}
		}
	};
	/**
	 * Worktree report at completion: how many files and commits the child left, and the manual removal
	 * command. Cancelled tasks get no notification; timeout and error report the worktree too, because
	 * the child may have been stopped mid-edit and its files must not be lost. Fail-open, run-tied.
	 */
	const collectWorktree = async (t: BgTask, run: number, isValid?: () => boolean): Promise<void> => {
		const valid = (): boolean => (t.run ?? 0) === run && (!isValid || isValid());
		if (!valid()) return;
		const info = t.state.worktree;
		if (!info) return;
		if (t.state.status === "cancelled") return; // cancelled: no notification (task_cancel names it instead)
		const runner = hooks.worktreeReport;
		if (!runner) {
			const note = `worktree: ${info.path} branch: ${info.branch} (kept)`;
			if (!valid()) return;
			t.worktreeBlock = note;
			t.worktreeCollected = run;
			return;
		}
		let report: WorktreeReport;
		try {
			report = await runner(info);
		} catch (e) {
			report = { ok: false, reason: e instanceof Error ? e.message : String(e) }; // fail-open: nothing is deleted on a git error
		}
		const note = worktreeNote(info, report);
		if (!valid()) return; // stale: the new run/owner's worktree is not this one
		t.worktreeBlock = note;
		t.worktreeCollected = run;
	};
	/** Aborts the in-flight check stage of one run: registry controller, the globalThis semaphore handle and any waiter. Usable by a /reload-adopting registry because handles live on BgTask + globalThis. */
	const abortChecks = (t: BgTask, cancelResult = false): void => {
		if (cancelResult) t.checksCancelRequested = true;
		try { t.checksAbort?.abort(); } catch { /* gone */ }
		abortChecksFor(CHECK_KEY(t.id, t.run ?? 0));
	};
	/** Deterministic checks stage: after verifyReviewer, before git status (checks may change files). Never rejects. */
	const collectChecks = async (t: BgTask, run: number): Promise<void> => {
		try {
			if ((t.run ?? 0) !== run) return;
			if (!isCheckTarget(t.state.target)) return;
			if (!t.checks?.length) { t.checksCollected = run; t.checksResult = undefined; return; }
			if (t.state.status === "cancelled") { t.checksCollected = run; return; }
			if (t.state.status !== "completed" && t.state.status !== "error") return;
			const controller = new AbortController();
			t.checksAbort = controller;
			t.checksCancelRequested = false;
			getCheckSemaphore().handles.set(CHECK_KEY(t.id, run), { abort: () => controller.abort() });
			let result: ChecksResult;
			try {
				if (hooks.runChecks) result = await hooks.runChecks(t, run, controller.signal);
				else result = await runTaskChecks({
					checks: [...t.checks], cwd: t.state.cwd, taskId: t.id, run,
					roots: t.checksRoots, extraRoots: t.checksExtraRoots ?? [],
					isStale: () => (t.run ?? 0) !== run,
				});
			} catch {
				result = t.checksCancelRequested || controller.signal.aborted ? { status: "fail", commands: [], reason: "cancelled" } : harnessErrorResult();
			}
			if ((t.run ?? 0) !== run) return; // stale: reopened; drop the old run's result
			if (t.checksCancelRequested) result = { status: "fail", commands: result.commands ?? [], reason: "cancelled" };
			t.checksResult = result && (result.status === "pass" || result.status === "fail") ? result : harnessErrorResult();
			t.checksCollected = run;
		} catch {
			try { if ((t.run ?? 0) === run) { t.checksResult = harnessErrorResult(); t.checksCollected = run; } } catch { /* never reject */ }
		} finally {
			if ((t.run ?? 0) === run && t.checksAbort !== undefined && t.checksCollected === run) t.checksAbort = undefined;
		}
	};
	/** Background settle path: Jev mark first (reviewer only, once per task), then checks, then the git block, then the usual delivery. A reopen during the await drops the stale result silently; the follow-up settles on its own. */
	const verifyThenSettle = (t: BgTask) => {
		if (hooks.interceptSettle?.(t)) { hooks.onLoopSettle?.(t); return; }
		if (t.hidden) { t.verifying = false; t.verified = true; t.settled = true; t.finish(); try { hooks.onChange?.(); } catch { /* isolated */ } return; }
		if (t.verified) return onSettled(t);
		if (t.verifying) return; // the check in flight settles the task when it ends, through whichever instance owns it then
		t.verifying = true;
		const run = t.run ?? 0;
		const collect = (): Promise<void> => {
			if ((t.run ?? 0) !== run || !isDone(t.state)) return Promise.resolve();
			return collectChecks(t, run).then(() => collectGitStatus(t, run)).then(() => collectWorktree(t, run));
		};
		void Promise.resolve(hooks.verifyReviewer?.(t))
			.then(collect, collect)
			.finally(() => {
				if ((t.run ?? 0) !== run) return; // stale: leave the flags for the new run
				if (!isDone(t.state)) {
					t.verifying = false;
					return;
				}
				t.verifying = false;
				t.verified = true;
				settle(t);
			});
	};
	/** Called once when a background task settles. A task someone is waiting on is delivered by task_output instead. */
	const onSettled = (t: BgTask): boolean => {
		if (t.settled) return true;
		if (retired) { retired.settle?.(t); return true; } // after /reload only the adopting instance delivers
		if (closed) return false; // session ended (quit, new, resume, fork): nothing to deliver to
		t.settled = true;
		t.finish();
		try { hooks.onChange?.(); } catch { /* presentation hook must never block delivery */ }
		if (t.hidden) return true;
		if (t.awaited > 0 || t.state.status === "cancelled") return true;
		const run = t.run ?? 0;
		if (t.delivered || t.queuedRun === run) return true;
		if (!queue(t)) return false;
		t.queuedRun = run;
		return true;
	};
	/** Settles a finished task here, or in the instance that adopted it after /reload. */
	const settle = (t: BgTask) => {
		if (retired) retired.settle?.(t);
		else if (!closed) verifyThenSettle(t);
	};

	return {
		get: (id) => bg.get(id),
		list: () => [...bg.values()],
		ids: () => [...bg.keys()],

		nextId: () => `t${++seq}`,

		register: (parts) => {
			const { id: reserved, ...rest } = parts;
			const t: BgTask = { id: reserved ?? `t${++seq}`, ...rest, delivered: false, awaited: 0 };
			t.state.id = t.id;
			bg.set(t.id, t);
			hooks.track?.(t.state);
			return t;
		},

		settle,

		reopen: (id) => {
			const t = bg.get(id);
			if (!t || t.state.status === "cancelled") return false;
			abortChecks(t);
			t.checksAbort = undefined;
			t.checksResult = undefined;
			t.checksCollected = undefined;
			t.checksCancelRequested = false;
			t.state.status = "running";
			t.state.error = undefined;
			t.state.limit = undefined;
			t.state.endedAt = undefined;
			t.state.output = "";
			t.settled = false;
			t.delivered = false;
			t.verifying = false;
			t.verified = false;
			t.gitStatusBlock = undefined;
			t.gitStatusRaw = undefined;
			t.customNotification = undefined;
			t.worktreeBlock = undefined;
			t.worktreeCollected = undefined;
			t.queuedRun = undefined;
			t.run = (t.run ?? 0) + 1;
			return true;
		},

		notifyQuestion: (id, msg, opts) => {
			const t = bg.get(id);
			if (!t || t.hidden || t.state.status === "cancelled" || closed) return false;
			if (!QUESTION_ID_RE.test(String(msg.questionId ?? ""))) return false; // never render a child-forged attribute value
			return enqueue({ kind: "question", task: t, questionId: msg.questionId, question: msg.question, target: opts?.target });
		},

		notifyReport: (id, text, opts) => {
			const t = bg.get(id);
			if (!t || t.hidden || t.state.status === "cancelled" || closed) return false;
			return enqueue({ kind: "report", task: t, text, target: opts?.target, quiet: opts?.quiet });
		},

		runChecksStage: (t) => collectChecks(t, t.run ?? 0),

		collectMeta: async (t, isValid) => {
			const run = t.run ?? 0;
			await collectGitStatus(t, run, isValid);
			if (isValid && !isValid()) return;
			await collectWorktree(t, run, isValid);
		},

		finishDelivery: (t) => {
			if (t.state.status === "cancelled" || retired || closed) return false;
			const prevHold = t.holdDelivery;
			t.holdDelivery = false;
			t.verifying = false;
			t.verified = true;
			t.settled = false;
			const ok = onSettled(t);
			if (!ok) {
				t.holdDelivery = prevHold;
				t.settled = false;
			}
			return ok;
		},

		abortChecksStage: (t) => {
			abortChecks(t, true);
		},

		adopt: (reason) => {
			const h: Handoff | undefined = (globalThis as any)[HANDOFF_KEY];
			if (!h) return {};
			delete (globalThis as any)[HANDOFF_KEY];
			if (reason !== "reload") {
				for (const t of h.tasks) {
					try { hooks.onTaskGone?.(t); } catch { /* isolated */ }
					abortChecks(t);
					if (!isDone(t.state)) t.controller.abort();
				}
				return {};
			}
			seq = Math.max(seq, h.seq);
			for (const t of h.tasks) {
				bg.set(t.id, t);
				if (!isDone(t.state)) hooks.track?.(t.state);
				else if (!t.settled) verifyThenSettle(t);
				else if (!t.hidden && !t.delivered && !t.holdDelivery && t.state.status !== "cancelled") queue(t);
			}
			h.settle = settle;
			return h.unavailable ? { rests: h.unavailable } : {};
		},

		stash: (reason, rests) => {
			closed = true;
			if (reason === "reload") {
				retired = { tasks: [...bg.values()], seq, unavailable: rests };
				(globalThis as any)[HANDOFF_KEY] = retired;
			} else {
				for (const t of bg.values()) {
					try { hooks.onTaskGone?.(t); } catch { /* isolated */ }
					abortChecks(t);
					if (!isDone(t.state)) t.controller.abort();
				}
			}
			if (flushTimer !== undefined) clearTimer(flushTimer);
			flushTimer = undefined;
			pending = [];
		},

		/**
		 * The worktree line for a task_output result: only once this run's report is collected. The task is
		 * not marked delivered until then, because the batched completion notification is the only other
		 * carrier of that line and the flush drops a delivery that is already marked delivered.
		 */
		output: (id) => {
			const t = bg.get(id);
			if (!t) throw new Error(`No background task ${id}. Known: ${[...bg.keys()].join(", ") || "none"}`);
			const s = t.state;
			const phase = (hooks.loopPhaseLabel ?? autoReviewPhaseLabel)(t.id);
			const head = `${t.id} ${s.target} "${leadText(s.label)}" status=${s.status}${phase ? `\n${phase}` : ""}${s.resumeKey ? `\nresume: ${s.resumeKey}` : ""}`;
			const timing = timingLines(s);
			const timingLine = timing ? `\n${timing}` : "";
			const { target, has, collected, result } = checksOf(t);
			const summaryLine = target ? `\n${formatChecksSummary(result, has, collected)}` : "";
			const failBlock = target && collected ? formatChecksFailureBlock(result) : undefined;
			const body = () => leadText(cap(annotateQaOutput(s.target, s.output)));
			const err = () => (s.error ? `ERROR: ${leadText(s.error)}\n` : "");
			if (!isDone(s)) {
				const last = [...s.items].reverse().find((i) => i.type === "tool");
				const idle = idleFor(s);
				// Final-string neutralization (in addition to per-field): timingLine can carry a slow
				// tool's child-chosen args, and this whole result goes to the lead as one string.
				return leadText(`${head}\n${usageLine(s)}${timingLine}${summaryLine}${last?.type === "tool" ? `\nlast tool: ${leadText(last.name)}` : ""}${idle ? `\n${idle} (no output from the child since then)` : ""}`);
			}
			const wt = s.worktree && t.worktreeCollected === (t.run ?? 0) && t.worktreeBlock ? `\n${leadText(t.worktreeBlock)}` : "";
			const checksPending = target && has && !collected && s.status !== "cancelled";
			if ((s.worktree && !wt && s.status !== "cancelled") || checksPending || t.holdDelivery || Boolean(phase)) {
				// Not collected yet (or still owned by an active auto-review loop): the notification still owes
				// delivery, so leave delivered alone.
				return leadText(`${head}\n${usageLine(s)}${timingLine}${summaryLine}\n${err()}\n${body()}`);
			}
			t.delivered = true;
			return leadText(`${head}\n${usageLine(s)}${timingLine}${summaryLine}\n${err()}\n${body()}${failBlock ? `\n\n${failBlock}` : ""}${wt}`);
		},

		cancel: (id) => {
			const targets = id === "all" ? [...bg.values()] : [bg.get(id)].filter((t): t is BgTask => Boolean(t));
			if (targets.length === 0) return { found: false, cancelled: [] };
			const cancelled: string[] = [];
			for (const t of targets) {
				const phase = (hooks.loopPhaseLabel ?? autoReviewPhaseLabel)(t.id);
				const loopActive = Boolean(phase || t.holdDelivery);
				if (isDone(t.state)) {
					if (loopActive) {
						try { hooks.onTaskGone?.(t); } catch { /* isolated */ }
						Object.assign(t.state, { status: "cancelled", error: "cancelled", endedAt: t.state.endedAt ?? now() });
						t.holdDelivery = false;
						onSettled(t);
						if (!t.hidden) cancelled.push(t.id);
						continue;
					}
					// Child finished but its checks may still run: cancel them, result FAIL (cancelled).
					if (t.checks?.length && t.checksCollected !== (t.run ?? 0) && t.checksAbort) {
						abortChecks(t, true);
						t.checksResult = { status: "fail", commands: [], reason: "cancelled" };
						t.checksCollected = t.run ?? 0;
						if (!t.hidden) cancelled.push(t.id);
					}
					continue;
				}
				abortChecks(t, true);
				Object.assign(t.state, { status: "cancelled", error: "cancelled", endedAt: now() });
				t.controller.abort();
				t.holdDelivery = false;
				try { hooks.onTaskGone?.(t); } catch { /* isolated */ }
				onSettled(t);
				if (!t.hidden) cancelled.push(t.id);
			}
			return { found: true, cancelled };
		},

		tasksText: () => {
			const out: string[] = [];
			for (const t of bg.values()) {
				if (t.hidden) continue;
				const phase = (hooks.loopPhaseLabel ?? autoReviewPhaseLabel)(t.id);
				out.push(leadText(`${t.id} ${t.state.status.padEnd(9)} ${t.state.target} "${leadText(t.state.label)}" ${usageLine(t.state)}${phase ? ` (${phase})` : ""}`));
				const revId = hooks.loopReviewerId ? hooks.loopReviewerId(t.id) : getAutoReviewState().loops.get(t.id)?.revId;
				const rev = revId ? bg.get(revId) : undefined;
				if (rev) out.push(formatReviewerTaskRow(rev, leadText));
			}
			return out;
		},

		statusBlock: (nowMs) => {
			const all = [...bg.values()].filter((t) => !t.hidden);
			if (all.length === 0) return undefined;
			const at = nowMs ?? now();
			// Finished tasks whose result already reached the lead need no line of their own:
			// they fold into one count line (idle-open and in-loop tasks stay listed).
			const listed: BgTask[] = [];
			let folded = 0;
			for (const t of all) {
				const phase = (hooks.loopPhaseLabel ?? autoReviewPhaseLabel)(t.id);
				if (isDone(t.state) && t.delivered && !phase && !hooks.isOpen?.(t.id)) folded++;
				else listed.push(t);
			}
			if (listed.length === 0) return undefined;
			const shown = listed.slice(-12); // newest tasks; older ones fold into the count line below
			const lines = [`Background tasks (${all.length}) — live status:`];
			for (const t of shown) {
				const s = t.state;
				const phase = (hooks.loopPhaseLabel ?? autoReviewPhaseLabel)(t.id);
				let status: string;
				if (phase) {
					status = phase;
				} else if (!isDone(s)) {
					const mins = s.startedAt === undefined ? 0 : Math.max(0, Math.floor((at - s.startedAt) / 60_000));
					status = s.status === "queued" ? "queued" : `running ${mins}m`;
				} else {
					status = s.status === "error" ? "failed" : s.status;
					if (hooks.isOpen?.(t.id)) status += " idle-open";
				}
				const delivered = !isDone(s) || Boolean(phase) ? "result pending" : t.delivered ? "result delivered" : "result NOT delivered yet";
				const label = leadText(s.label.replace(/\s+/g, " ").slice(0, 60));
				lines.push(`- ${t.id} "${label}" [${s.target}] ${status}, ${delivered}`);
			}
			if (folded > 0) lines.push(`- +${folded} finished task(s) with results delivered (not listed)`);
			if (listed.length > shown.length) lines.push(`- … +${listed.length - shown.length} earlier task(s) not shown`);
			lines.push("A task listed completed/failed has finished even if its <task-notification> has not reached you yet; check with task_output instead of assuming it still runs.");
			return leadText(lines.join("\n"));
		},
	};
}
