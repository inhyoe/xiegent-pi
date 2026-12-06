/**
 * Idle-child closer policy for background child agents (task mailbox).
 *
 * Pure policy module: no pi imports, no I/O. The owner calls the returned
 * hooks from the task wiring; all side effects go through `opts.close`.
 *
 * Enforcement:
 * (a) a child whose completion notification was delivered to the lead
 *     (`notified`) is closed at the end of the lead turn (`leadTurnEnded`)
 *     only after the lead model has completed a full turn with the
 *     notification in context: `leadTurnStarted` then `leadTurnFinished`
 *     arm it, and `leadTurnEnded` closes armed children only — unless the
 *     lead used it (`used`) or it started running again (`running`) in
 *     the meantime;
 * (b) a child idle longer than `keepAliveMs` is closed by its idle timer,
 *     (re)started by every `settled` and stopped by `running`/`closed`;
 * (c) the lead can close explicitly any time via `closeAll(reason)`.
 *
 * Closing is idempotent: the `close` callback fires at most once per id.
 * A running child is never closed by (a): `notified` only marks idle
 * children, and `running` clears any mark.
 */

export interface IdleCloserOptions {
	close: (id: string, reason: string) => void;
	keepAliveMs?: number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (h: unknown) => void;
}

export interface IdleCloser {
	/** Child finished a run and is idle: (re)start its idle timer. */
	settled: (id: string) => void;
	/** Child started a new run: stop its idle timer, clear any awaiting mark. */
	running: (id: string) => void;
	/** Completion notifications queued to the lead: mark idle ones 'delivered' (not yet seen). */
	notified: (ids: string[]) => void;
	/** Lead sent the child something: clear its mark. */
	used: (id: string) => void;
	/** A lead turn started: every 'delivered' id becomes 'seen-start'. */
	leadTurnStarted: () => void;
	/** A lead turn finished: every 'seen-start' id becomes 'armed'. */
	leadTurnFinished: () => void;
	/** End of the lead run: close only 'armed' children; earlier marks survive. */
	leadTurnEnded: () => string[];
	/** Child was closed elsewhere: forget it (cancel timer, marks). Never calls `close`. */
	closed: (id: string) => void;
	/** Close every tracked child with `reason`. */
	closeAll: (reason: string) => string[];
	/** Ids of children currently idle (settled, not running, not closed). */
	idleIds: () => string[];
	/** Hold every idle/lead-turn close for this id (auto-review loop); closeAll/closed still act at once. */
	pause: (id: string) => void;
	/** Release the hold: an idle child's keep-alive timer is re-armed from now. */
	resume: (id: string) => void;
	/** Whether this id's closes are currently held by pause(). */
	isPaused: (id: string) => boolean;
}

type Mark = "delivered" | "seen-start" | "armed";

interface Entry {
	running: boolean;
	mark: Mark | undefined;
	timer: unknown;
	paused?: boolean;
}

export function createIdleCloser(opts: IdleCloserOptions): IdleCloser {
	const keepAliveMs = opts.keepAliveMs ?? 600_000;
	const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => {
		// unref: an idle-close timer must never keep the lead's process alive on its own.
		const h = setTimeout(fn, ms);
		(h as { unref?: () => void }).unref?.();
		return h;
	});
	const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
	const state = new Map<string, Entry>();
	const done = new Set<string>(); // ids already closed: close callback fires once per id

	function stopTimer(ent: Entry): void {
		if (ent.timer !== undefined) {
			clearTimer(ent.timer);
			ent.timer = undefined;
		}
	}

	function doClose(id: string, reason: string): boolean {
		if (done.has(id)) return false;
		done.add(id);
		const ent = state.get(id);
		if (ent) stopTimer(ent);
		state.delete(id);
		opts.close(id, reason);
		return true;
	}

	function onTimeout(id: string): void {
		const ent = state.get(id);
		if (!ent || ent.running || ent.paused) return;
		ent.timer = undefined;
		doClose(id, "idle timeout");
	}

	return {
		settled(id: string): void {
			if (done.has(id)) return;
			let ent = state.get(id);
			if (!ent) state.set(id, (ent = { running: false, mark: undefined, timer: undefined }));
			ent.running = false;
			stopTimer(ent);
			if (!ent.paused) ent.timer = setTimer(() => onTimeout(id), keepAliveMs);
		},

			running(id: string): void {
			if (done.has(id)) return;
			let ent = state.get(id);
			if (!ent) state.set(id, (ent = { running: false, mark: undefined, timer: undefined }));
			ent.running = true;
			ent.mark = undefined;
			stopTimer(ent);
		},

		notified(ids: string[]): void {
			for (const id of ids) {
				if (done.has(id)) continue;
				const ent = state.get(id);
				if (ent?.running) continue;
				if (ent) ent.mark = "delivered";
				else state.set(id, { running: false, mark: "delivered", timer: undefined });
			}
		},

		used(id: string): void {
			const ent = state.get(id);
			if (ent) ent.mark = undefined;
		},

		leadTurnStarted(): void {
			for (const ent of state.values()) {
				if (ent.mark === "delivered") ent.mark = "seen-start";
			}
		},

		leadTurnFinished(): void {
			for (const ent of state.values()) {
				if (ent.mark === "seen-start") ent.mark = "armed";
			}
		},

		leadTurnEnded(): string[] {
			const ids: string[] = [];
			for (const [id, ent] of state) {
				if (ent.mark === "armed" && !ent.running && !ent.paused && !done.has(id)) ids.push(id);
			}
			return ids.filter((id) => doClose(id, "not used after the lead read its result"));
		},

		closed(id: string): void {
			const ent = state.get(id);
			if (ent) stopTimer(ent);
			state.delete(id);
			done.add(id);
		},

		closeAll(reason: string): string[] {
			return [...state.keys()].filter((id) => doClose(id, reason));
		},

		pause(id: string): void {
			if (done.has(id)) return;
			let ent = state.get(id);
			if (!ent) state.set(id, (ent = { running: false, mark: undefined, timer: undefined }));
			ent.paused = true;
			stopTimer(ent);
		},

		resume(id: string): void {
			const ent = state.get(id);
			if (!ent) return;
			ent.paused = false;
			if (!ent.running && !done.has(id)) {
				stopTimer(ent);
				ent.timer = setTimer(() => onTimeout(id), keepAliveMs);
			}
		},

		isPaused(id: string): boolean {
			return state.get(id)?.paused === true;
		},

		idleIds(): string[] {
			const ids: string[] = [];
			for (const [id, ent] of state) {
				if (!ent.running) ids.push(id);
			}
			return ids;
		},
	};
}
