/**
 * Stall notice for background children (Requirement 4): a running background task with no JSON
 * event for STALL_AFTER_MS is reported to the lead once per stall episode. Notice only: no
 * automatic cancel, retry or steer. Child output (items / output) is never included; only the
 * lead-written label and the target, both through neutralizeText.
 *
 * No pi imports: tests import this module directly. Episode records and the owner token live on
 * globalThis[STALL_KEY] and are updated in place: the SDK loads each extension with its own
 * loader, so a module variable would not be shared across copies or /reload.
 */
import { stripInvisible } from "../shared/invisible.ts";
import { redactText } from "../shared/redact.ts";
import { graceDelayMs } from "./task-registry.ts";

export const STALL_AFTER_MS = 300_000;
export const STALL_SCAN_MS = 30_000;
export const STALL_LABEL_MAX = 60;
export const STALL_TARGET_MAX = 40;
export const SLOW_AFTER_MS = 180_000;
export const SLOW_TOKS_PER_SEC = 15;
export const STALL_KEY = Symbol.for("xiegent.stall.v1");

export interface StallRow {
	id: string;
	label: string;
	target: string;
	idleMinutes: number;
}

export interface SlowRow {
	id: string;
	label: string;
	target: string;
	tokPerSec: number;
	runMinutes: number;
}

export interface StallTaskLike {
	id: string;
	timeoutMs?: number;
	state: {
		status: string;
		runStartedAt?: number;
		lastEventAt?: number;
		usage?: { output?: number; genMs?: number };
		label: string;
		target: string;
		mailbox?: string;
	};
}

export interface StallDeps {
	list: () => StallTaskLike[];
	send: (content: string) => void;
	hasOpenQuestion?: (t: StallTaskLike) => boolean;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (h: unknown) => void;
	stallAfterMs?: number;
	scanMs?: number;
	enabled?: boolean;
}

export interface StallWatcher {
	start(): void;
	stop(): void;
	scan(): string[];
}

interface StallShared {
	notified: Map<string, number>;
	slowNotified: Set<string>;
	owner: symbol | undefined;
	/** Clears the live repeating timer of whichever watcher copy opened it, so a new start() retires the previous copy's timer too. */
	stop?: () => void;
}

function sharedState(): StallShared {
	const g = globalThis as unknown as Record<symbol, unknown>;
	const current = g[STALL_KEY];
	if (current !== null && typeof current === "object" && !Array.isArray(current)) {
		const s = current as { notified?: unknown; slowNotified?: unknown; owner?: unknown; stop?: unknown };
		if (!(s.notified instanceof Map)) s.notified = new Map<string, number>();
		if (!(s.slowNotified instanceof Set)) s.slowNotified = new Set<string>();
		if (typeof s.owner !== "symbol" && s.owner !== undefined) s.owner = undefined;
		if (typeof s.stop !== "function") delete s.stop;
		return s as StallShared;
	}
	const fresh: StallShared = { notified: new Map<string, number>(), slowNotified: new Set<string>(), owner: undefined };
	g[STALL_KEY] = fresh;
	return fresh;
}

export function neutralizeText(text: string, maxCodePoints: number): string {
	const joined = redactText(stripInvisible(text.normalize("NFKC")));
	const flat = joined.replace(/\s+/g, " ").replace(/"/g, "'").trim();
	const cut = Array.from(flat).slice(0, maxCodePoints).join("").trimEnd();
	return cut.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const OPEN = "<task-stall>";
const CLOSE = "</task-stall>";
const TAIL =
	"A long model or command call looks the same. task_output(task_id) shows its last tool and idle time; task_send(task_id, message) steers a running task after its current step; task_cancel(task_id) stops it. This notice comes once per stall: do not poll, and do not cancel on this notice alone.";

export function renderStallNotice(rows: StallRow[], stallAfterMs: number = STALL_AFTER_MS, slow: SlowRow[] = []): string {
	if (rows.length === 0 && slow.length === 0) return "";
	const n = Math.max(1, Math.floor(stallAfterMs / 60000));
	const idle =
		rows.length === 0
			? []
			: [`No output from these running tasks for ${n} min or more:`, ...rows.map((r) => `- ${r.id} "${r.label}" [${r.target}] idle ${r.idleMinutes}m`)];
	const slowLines =
		slow.length === 0
			? []
			: [
					`Slow generation (under ${SLOW_TOKS_PER_SEC} tok/s after ${SLOW_AFTER_MS / 60000} min of running):`,
					...slow.map((r) => `- ${r.id} "${r.label}" [${r.target}] ${r.tokPerSec.toFixed(1)} tok/s, running ${r.runMinutes}m`),
				];
	return [OPEN, ...idle, ...slowLines, TAIL, CLOSE].join("\n");
}

/** One warning line when a new task's model already ended a task of this session (since `sinceMs`) in error or timeout; undefined otherwise. Notice only. */
export function redispatchWarning(
	model: string | undefined,
	tasks: Array<{ id: string; state: { status: string; model?: string; error?: string; endedAt?: number } }>,
	sinceMs: number,
	now: number,
): string | undefined {
	if (!model) return undefined;
	let last: (typeof tasks)[number] | undefined;
	for (const t of tasks) {
		const s = t.state;
		if (s.status !== "error" || s.model !== model) continue;
		if (typeof s.endedAt !== "number" || !Number.isFinite(s.endedAt) || s.endedAt < sinceMs) continue;
		if (!last || s.endedAt >= (last.state.endedAt as number)) last = t;
	}
	if (!last) return undefined;
	const err = last.state.error ?? "";
	const reason = /timed out/i.test(err) ? "timeout" : `error: ${neutralizeText(err, 80)}`;
	const ago = Math.max(0, Math.floor((now - (last.state.endedAt as number)) / 60000));
	return `warning: ${neutralizeText(model, 60)} ended ${last.id} ${ago}m ago (${reason}); this task may fail the same way. Consider another model.`;
}

export function createStallWatcher(deps: StallDeps): StallWatcher {
	const token = Symbol();
	const enabled = deps.enabled ?? true;
	const stallAfterMs = deps.stallAfterMs ?? STALL_AFTER_MS;
	const scanMs = deps.scanMs ?? STALL_SCAN_MS;
	const nowFn = deps.now ?? (() => Date.now());
	const setTimer =
		deps.setTimer ??
		((fn: () => void, ms: number) => {
			const h = setInterval(fn, ms);
			h.unref?.();
			return h;
		});
	const clearTimer = deps.clearTimer ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
	let timer: unknown;
	let timerSet = false;

	const clearOwnTimer = (): void => {
		if (timerSet) {
			clearTimer(timer);
			timer = undefined;
			timerSet = false;
		}
	};

	const watcher: StallWatcher = {
		start(): void {
			if (!enabled) return;
			const shared = sharedState();
			if (typeof shared.stop === "function") {
				try {
					shared.stop();
				} catch {
					/* a previous copy's timer cleanup must not block this start */
				}
			}
			shared.owner = token;
			clearOwnTimer();
			timer = setTimer(() => {
				try {
					watcher.scan();
				} catch {
					/* a failed scan records nothing and never becomes an uncaught timer exception */
				}
			}, scanMs);
			timerSet = true;
			(timer as { unref?: () => void } | undefined)?.unref?.();
			shared.stop = clearOwnTimer;
		},
		stop(): void {
			clearOwnTimer();
			const shared = sharedState();
			if (shared.owner === token) shared.owner = undefined;
			if (shared.stop === clearOwnTimer) shared.stop = undefined;
		},
		scan(): string[] {
			if (!enabled) return [];
			const shared = sharedState();
			if (shared.owner !== token) return [];
			const now = nowFn();
			const tasks = deps.list();
			const byId = new Map(tasks.map((t) => [t.id, t]));
			for (const id of [...shared.slowNotified]) if (byId.get(id)?.state.status !== "running") shared.slowNotified.delete(id);
			for (const [id, key] of [...shared.notified]) {
				const t = byId.get(id);
				if (!t || t.state.status !== "running" || t.state.lastEventAt !== key) shared.notified.delete(id);
			}
			const candidates: StallTaskLike[] = [];
			for (const t of tasks) {
				if (!/^t\d+$/.test(t.id)) continue;
				const s = t.state;
				if (s.status !== "running") continue;
				if (typeof s.runStartedAt !== "number" || !Number.isFinite(s.runStartedAt)) continue;
				if (typeof s.lastEventAt !== "number" || !Number.isFinite(s.lastEventAt)) continue;
				if (now - s.lastEventAt < stallAfterMs) continue;
				if (shared.notified.get(t.id) === s.lastEventAt) continue;
				if (typeof t.timeoutMs === "number" && Number.isFinite(t.timeoutMs)) {
					const g = graceDelayMs(t.timeoutMs);
					if (g !== undefined && now >= s.runStartedAt + g) continue;
				}
				let open = false;
				try {
					open = deps.hasOpenQuestion?.(t) === true;
				} catch {
					open = false;
				}
				if (open) continue;
				candidates.push(t);
			}
			const slowTasks: Array<{ t: StallTaskLike; tokPerSec: number }> = [];
			for (const t of tasks) {
				const s = t.state;
				if (!/^t\d+$/.test(t.id) || s.status !== "running" || shared.slowNotified.has(t.id)) continue;
				if (typeof s.runStartedAt !== "number" || !Number.isFinite(s.runStartedAt) || now - s.runStartedAt < SLOW_AFTER_MS) continue;
				const out = s.usage?.output;
				const gen = s.usage?.genMs;
				if (!out || !gen || !Number.isFinite(out) || !Number.isFinite(gen)) continue;
				const tokPerSec = out / (gen / 1000);
				if (tokPerSec < SLOW_TOKS_PER_SEC) slowTasks.push({ t, tokPerSec });
			}
			if (candidates.length === 0 && slowTasks.length === 0) return [];
			const rows: StallRow[] = candidates.map((t) => ({
				id: t.id,
				label: neutralizeText(t.state.label, STALL_LABEL_MAX),
				target: neutralizeText(t.state.target, STALL_TARGET_MAX),
				idleMinutes: Math.floor((now - (t.state.lastEventAt as number)) / 60000),
			}));
			const slowRows: SlowRow[] = slowTasks.map(({ t, tokPerSec }) => ({
				id: t.id,
				label: neutralizeText(t.state.label, STALL_LABEL_MAX),
				target: neutralizeText(t.state.target, STALL_TARGET_MAX),
				tokPerSec,
				runMinutes: Math.floor((now - (t.state.runStartedAt as number)) / 60000),
			}));
			const content = renderStallNotice(rows, stallAfterMs, slowRows);
			try {
				deps.send(content);
			} catch {
				return [];
			}
			for (const t of candidates) shared.notified.set(t.id, t.state.lastEventAt as number);
			for (const { t } of slowTasks) shared.slowNotified.add(t.id);
			return [...new Set([...candidates, ...slowTasks.map((x) => x.t)].map((t) => t.id))];
		},
	};
	return watcher;
}
