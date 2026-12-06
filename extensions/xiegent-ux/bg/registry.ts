/**
 * Background job registry: the pure part of xiegent-bg (no child_process, no pi imports).
 *
 * Ids are b1, b2, ... in start order. A job stays "running" until exactly one terminal state is
 * recorded, and `finish` is idempotent: when a timeout races a natural exit, or bg_stop races both,
 * the first caller gets the job back and every other caller gets undefined. That is what makes a
 * job deliver exactly one completion notification.
 *
 * No pi imports: tests import this module directly.
 */

/** Concurrent jobs a lead may run (spec: 8). */
export const MAX_RUNNING = 8;

export type JobStatus = "starting" | "running" | "exit" | "timeout" | "stopped" | "spawn-error";
export type TerminalStatus = "exit" | "timeout" | "stopped" | "spawn-error";

export interface BgJob {
	id: string;
	label: string;
	command: string;
	cwd: string;
	logPath: string;
	/** Hard limit in seconds; the tree is killed and the job reported as timeout when it passes. */
	timeoutSec: number;
	status: JobStatus;
	/** Exit code of a natural exit (absent when a signal, a timeout or a stop ended the job). */
	exitCode?: number;
	/** pid of the bash process, set once it spawned; killTree uses it. */
	pid?: number;
	/** `<log>.pid`: the MSYS pid the wrapper wrote, used to kill the MSYS tree on win32. */
	pidFile?: string;
	startedAt: number;
	endedAt?: number;
}

export interface NewJob {
	label: string;
	command: string;
	cwd: string;
	timeoutSec: number;
}

export interface JobRegistry {
	/** Registers a job in state "starting" and names its log through `logPath(id)`, so the id is in the file name. */
	start(job: NewJob, logPath: (id: string) => string, now?: number): BgJob;
	/** starting -> running once the process exists (and the session is not shutting down). */
	markRunning(id: string): void;
	get(id: string): BgJob | undefined;
	list(): BgJob[];
	/** Jobs still starting or running, in start order. */
	running(): BgJob[];
	/** starting|running -> terminal, once. Returns the job only to the caller that made the transition. */
	finish(id: string, status: TerminalStatus, now?: number, exitCode?: number): BgJob | undefined;
	/** Drops a job that never became a process (spawn failed): nothing was started, so nothing is listed. */
	discard(id: string): void;
	/** The number of the last id handed out (b<n>), so a /reload handoff can continue the sequence. */
	lastSeq(): number;
	/**
	 * /reload handoff: takes over the still starting or running jobs of the previous copy (the same objects,
	 * so a state change made through either copy is seen by both) and continues ids after `atLeastSeq` and
	 * after every adopted id. Ended jobs are not taken.
	 */
	adopt(parked: readonly BgJob[], atLeastSeq: number): void;
}

const isLive = (job: BgJob): boolean => job.status === "starting" || job.status === "running";

export function createJobRegistry(): JobRegistry {
	let seq = 0;
	const jobs = new Map<string, BgJob>();
	return {
		start(job, logPath, now = Date.now()) {
			const id = `b${++seq}`;
			const full: BgJob = { id, ...job, logPath: logPath(id), status: "starting", startedAt: now };
			jobs.set(id, full);
			return full;
		},
		markRunning(id) {
			const job = jobs.get(id);
			if (job?.status === "starting") job.status = "running";
		},
		get: (id) => jobs.get(id),
		list: () => [...jobs.values()],
		running: () => [...jobs.values()].filter(isLive),
		finish(id, status, now = Date.now(), exitCode) {
			const job = jobs.get(id);
			if (!job || (job.status !== "starting" && job.status !== "running")) return undefined;
			job.status = status;
			job.endedAt = now;
			if (exitCode !== undefined) job.exitCode = exitCode;
			return job;
		},
		discard: (id) => {
			jobs.delete(id);
		},
		lastSeq: () => seq,
		adopt(parked, atLeastSeq) {
			if (Number.isSafeInteger(atLeastSeq) && atLeastSeq > seq) seq = atLeastSeq;
			for (const job of parked) {
				if (!job || typeof job.id !== "string" || !isLive(job)) continue;
				jobs.set(job.id, job);
				const n = /^b(\d{1,9})$/.exec(job.id);
				if (n && Number(n[1]) > seq) seq = Number(n[1]);
			}
		},
	};
}
