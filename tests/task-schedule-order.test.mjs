// Generated state/event orders for scheduled tasks (`task.schedule`): ticks, a slow start released late, child
// completion, task_cancel and session_shutdown in many orders, driven through the registered tools and handlers of
// the real extension factory. Only the boundaries are fake: the clock, the child process, and the external answer a
// firing waits for (the barrier). The expected counts come from the small model in `world`, not from the scheduler.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { AUTO_REVIEW_STATE_KEY } from "../extensions/xiegent-task/auto-review.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

const MIN = 60_000;
tmpHome("xg-order-home-");
const root = tmpDir("xg-order-");
const stub = (name, code) => {
	const dir = path.join(root, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(root, "extensions"), { recursive: true });
const agentDir = path.join(root, "agent");
fs.mkdirSync(agentDir);
fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ agents: { backend: { model: "p/m" } }, retries: 0, parallelGuard: false, splitGuard: false }));
process.env.PI_CODING_AGENT_DIR = agentDir;
for (const name of ["PI_TASK_DEPTH", "XIEGENT_DIFFICULTY", "XIEGENT_TASK_SCHEDULE"]) delete process.env[name];
process.env.XIEGENT_AUTO_REVIEW = "on"; // the fingerprint barrier is part of it; the routing worlds turn it off (autoReview: false)
const { default: factory } = await import(pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href);

const turn = () => new Promise((r) => setImmediate(r));
const deferred = () => {
	let resolve;
	const promise = new Promise((r) => (resolve = r));
	return { promise, resolve };
};
/** mulberry32: the same seed always generates the same sequence. */
const random = (seed) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

function fakeClock() {
	let at = new Date(2026, 2, 5, 10, 0, 0).getTime();
	const timers = new Set();
	return {
		now: () => at,
		setTimer: (fn, ms) => {
			const h = { fn, due: at + ms };
			timers.add(h);
			return h;
		},
		clearTimer: (h) => timers.delete(h),
		advance(ms) {
			const end = at + ms;
			for (;;) {
				const next = [...timers].filter((h) => h.due <= end).sort((a, b) => a.due - b.due)[0];
				if (!next) break;
				timers.delete(next);
				at = Math.max(at, next.due);
				next.fn();
			}
			at = end;
		},
	};
}

/** A fake `pi --mode rpc` child that runs until finish() (one assistant turn, then settled) or a kill. */
function fakeChild(onPrompt) {
	const proc = Object.assign(new EventEmitter(), { pid: 70_000, exitCode: null });
	for (const name of ["stdout", "stderr"]) proc[name] = Object.assign(new EventEmitter(), { setEncoding() {} });
	const exit = (code) => {
		if (proc.exitCode !== null) return;
		proc.exitCode = code;
		queueMicrotask(() => {
			proc.emit("exit", code);
			proc.emit("close", code);
		});
	};
	proc.kill = () => (exit(143), true);
	proc.stdin = Object.assign(new EventEmitter(), {
		write: (chunk) => {
			for (const line of String(chunk).split("\n").filter(Boolean)) {
				const msg = JSON.parse(line);
				if (msg.type === "prompt") onPrompt(String(msg.message));
			}
			return true;
		},
		end: () => exit(0),
	});
	proc.finish = () => {
		const message = { role: "assistant", content: [{ type: "text", text: "Done: x\nVerified: x\nOpen: none" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };
		for (const event of [{ type: "message_end", message }, { type: "agent_settled" }]) proc.stdout.emit("data", `${JSON.stringify(event)}\n`);
	};
	return proc;
}

let worlds = 0;
/**
 * One lead session plus the model of what it must do. Each job: `phase` idle → starting (its firing waits at the
 * barrier) → running (its child works) → idle. `barrier` picks which real await holds a firing: "routing" (the
 * difficulty answer) or "fingerprint" (the auto-review start fingerprint, the last await before a child starts).
 */
async function world(barrier) {
	for (const key of ["xiegent.task.handoff", "xiegent-task.owner", "xiegent.checks.v1", "xiegent.task-slots.v1"]) delete globalThis[Symbol.for(key)];
	delete globalThis[AUTO_REVIEW_STATE_KEY];
	const base = path.join(root, `world-${++worlds}`);
	const clock = fakeClock();
	const handlers = {};
	const tools = {};
	const jobs = [];
	const procs = [];
	const seen = { launched: 0, droppedByCancel: 0, droppedByShutdown: 0, skippedStarting: 0, skippedRunning: 0, relaunched: 0 };
	const trace = [];
	let minute = 0;
	let ended = false;

	const jobOf = (text) => jobs.find((j) => text.includes(j.tag));
	/** The barrier: a firing of `job` that reached it waits here until release(). */
	const hold = (job) => {
		const gate = deferred();
		job.gates.push(gate);
		job.entered.resolve();
		return gate.promise;
	};
	factory(
		{
			on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
			registerTool: (t) => (tools[t.name] = t),
			registerCommand() {},
			registerMessageRenderer() {},
			sendMessage: async () => {},
		},
		{
			...clock,
			sessionRoot: path.join(base, "sessions"),
			codegraphOpts: { pathDirs: [], log() {} },
			runGitSummary: async () => "## main\n",
			gitStatus: async () => "## main\n",
			classifyJev: async () => ({ answers: {} }),
			autoReview: barrier === "fingerprint",
			classifyDifficulty: async (text) => (barrier === "routing" ? hold(jobOf(text)) : null),
			computeTreeFingerprint: async (cwd) => (await hold(jobOf(cwd)), "tree"),
			spawnFn: () => {
				const proc = fakeChild((message) => {
					const job = jobOf(message);
					job.spawns++;
					job.proc = proc;
					job.spawned.resolve();
				});
				procs.push(proc);
				return proc;
			},
		},
	);
	const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd: root, modelRegistry: { find: () => ({}) } };
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx)));
	const call = (name, params) => tools[name].execute("call", params, undefined, undefined, ctx);
	await fire("session_start", { reason: "startup" });
	// A firing re-enters the registered task tool under the call id "schedule": record each one and how it settled.
	const execute = tools.task.execute;
	tools.task.execute = (id, params, ...rest) => {
		const result = execute(id, params, ...rest);
		if (id === "schedule") {
			jobOf(params.prompt).firings.push(result.then((r) => r.details.background, (e) => ({ error: e.message })));
		}
		return result;
	};

	const w = {
		jobs,
		seen,
		trace,
		live: () => jobs.filter((j) => j.live),
		inPhase: (phase) => jobs.filter((j) => j.phase === phase),
		async add(everyMinutes, schedule) {
			const tag = `job-${jobs.length + 1}-end`;
			trace.push(`add ${tag} ${schedule}`);
			const cwd = path.join(base, tag);
			fs.mkdirSync(cwd, { recursive: true });
			const job = { tag, cwd, everyMinutes, once: schedule.startsWith("+"), at: minute, live: true, phase: "idle", runs: 0, skipped: 0, launches: 0, spawns: 0, gates: [], firings: [] };
			jobs.push(job);
			const res = await call("task", { description: tag, prompt: `work on ${tag}`, subagent_type: "backend", cwd, schedule });
			job.id = /Scheduled job (j\d+)/.exec(res.content[0].text)[1];
			return job;
		},
		async tick() {
			trace.push("tick");
			minute++;
			const started = [];
			for (const job of ended ? [] : w.live()) {
				const age = minute - job.at;
				if (job.once ? age !== job.everyMinutes : age % job.everyMinutes !== 0) continue;
				if (job.phase === "idle") {
					if (job.launches > 0) seen.relaunched++;
					Object.assign(job, { phase: "starting", runs: job.runs + 1, skipped: 0, entered: deferred() });
					started.push(job);
				} else {
					job.skipped++;
					seen[job.phase === "starting" ? "skippedStarting" : "skippedRunning"]++;
				}
			}
			clock.advance(MIN);
			w.checkDispatches();
			await Promise.all(started.map((job) => job.entered.promise));
		},
		/** The barrier opens: a firing of a live job starts one child, any other firing starts none. */
		async release(job) {
			trace.push(`release ${job.tag}`);
			const mayStart = job.live && !ended;
			job.spawned = deferred();
			job.gates.shift().resolve(null);
			const outcome = await job.firings.at(-1);
			if (mayStart) {
				assert.equal(outcome.length, 1, w.say(`${job.tag} starts one task`));
				job.taskId = outcome[0];
				job.launches++;
				job.phase = "running";
				seen.launched++;
				await job.spawned.promise;
			} else {
				assert.match(String(outcome.error), ended && job.live ? /The session ended before this batch started/ : /The schedule job was cancelled before this batch started/, w.say(`${job.tag} starts nothing`));
				job.phase = "dropped";
				seen[job.live ? "droppedByShutdown" : "droppedByCancel"]++;
			}
		},
		async finish(job) {
			trace.push(`finish ${job.tag}`);
			job.proc.finish();
			for (let i = 0; ; i++) {
				if (/completed/.test((await call("task_output", { task_id: job.taskId })).content[0].text)) break;
				assert.ok(i < 1000, w.say(`${job.taskId} completes`));
				await turn();
			}
			job.phase = "idle";
		},
		async cancel(target) {
			const gone = target === "all" ? w.live() : [target];
			trace.push(`cancel ${target === "all" ? "all" : target.tag}`);
			const res = await call("task_cancel", { task_id: target === "all" ? "all" : target.id });
			assert.ok(res.content[0].text.endsWith(`Cancelled schedule job(s): ${gone.map((j) => j.id).join(", ")}`), w.say(res.content[0].text));
			for (const job of gone) job.live = false;
			// "all" stops the running children too; cancelling one job id keeps the children it already started.
			if (target === "all") for (const job of w.inPhase("running")) job.phase = "stopped";
		},
		async shutdown(reason) {
			trace.push(`shutdown ${reason}`);
			ended = true;
			await fire("session_shutdown", { reason });
		},
		say: (what) => `${what}\n[${barrier}] ${trace.join(" > ")}`,
		checkDispatches() {
			for (const job of jobs) assert.equal(job.firings.length, job.runs, w.say(`${job.tag} dispatched ${job.runs} time(s)`));
		},
		async check() {
			await turn();
			w.checkDispatches();
			for (const job of jobs) {
				assert.equal(job.spawns, job.launches, w.say(`${job.tag} spawned ${job.launches} child(ren)`));
				if (job.live && !ended) {
					const text = (await call("task_output", { task_id: job.id })).content[0].text;
					const line = `runs: ${job.runs}${job.skipped ? `, skipped ${job.skipped} firing(s) while the previous run was still running` : ""}`;
					assert.ok(text.split("\n").includes(line), w.say(`expected "${line}" in ${text}`));
				} else await assert.rejects(call("task_output", { task_id: job.id }), /No schedule job/, w.say(`${job.tag} is gone`));
			}
			assert.equal(procs.length, jobs.reduce((n, j) => n + j.launches, 0), w.say("no other child process"));
		},
		/** Ends the session, then opens every barrier still closed and lets more time pass: nothing may come back. */
		async end(reason = "quit") {
			if (!ended) await w.shutdown(reason);
			for (const job of w.inPhase("starting")) await w.release(job);
			for (let i = 0; i < 3; i++) await w.tick();
			await w.check();
			for (const proc of procs) proc.kill();
		},
	};
	return w;
}

const permutations = (list) => (list.length < 2 ? [list] : list.flatMap((x, i) => permutations(list.toSpliced(i, 1)).map((rest) => [x, ...rest])));
const quiet = (t) => t.mock.method(console, "error", () => {}); // one line per skipped or dropped firing
const STOPS = ["cancel", "cancel all", "quit", "reload"];

for (const barrier of ["routing", "fingerprint"]) {
	test(`schedule order (${barrier} pending): every order of repeated ticks, release and stop launches only before the stop`, { timeout: 60_000 }, async (t) => {
		quiet(t);
		for (const stop of STOPS) {
			for (const order of permutations(["tick", "release", "stop"])) {
				const w = await world(barrier);
				const job = await w.add(1, "1m");
				await w.tick();
				for (const step of order) {
					if (step === "tick") await w.tick();
					else if (step === "release") await w.release(job);
					else if (stop.startsWith("cancel")) await w.cancel(stop === "cancel" ? job : "all");
					else await w.shutdown(stop);
					await w.check();
				}
				// The one pending firing starts its child exactly when the barrier opens before the stop.
				assert.equal(job.spawns, order.indexOf("release") < order.indexOf("stop") ? 1 : 0, w.say("release before stop launches, after it does not"));
				await w.end();
			}
		}
	});

	test(`schedule order (${barrier} pending): seeded sequences over several jobs keep the launch rules`, { timeout: 60_000 }, async (t) => {
		quiet(t);
		const total = {};
		for (let seed = 1; seed <= 40; seed++) {
			const next = random(seed);
			const pick = (list) => list[Math.floor(next() * list.length)];
			const w = await world(barrier);
			w.trace.push(`seed ${seed}`);
			const add = () => w.add(...pick([[1, "1m"], [1, "1m"], [2, "2m"], [1, "+1m"]]));
			await add();
			for (let step = 0; step < 14; step++) {
				const starting = w.inPhase("starting");
				// A finished fingerprint-barrier child would enter the auto-review loop, which is not under test here.
				const running = barrier === "routing" ? w.inPhase("running") : [];
				const live = w.live();
				await pick([
					w.tick,
					w.tick,
					w.tick,
					...(starting.length ? [() => w.release(pick(starting)), () => w.release(pick(starting))] : []),
					...(running.length ? [() => w.finish(pick(running)), () => w.finish(pick(running))] : []),
					...(live.length ? [() => w.cancel(next() < 0.2 ? "all" : pick(live))] : []),
					...(w.jobs.length < 4 ? [add] : []),
				])();
				await w.check();
			}
			await w.end(pick(["quit", "reload"]));
			for (const [k, n] of Object.entries(w.seen)) total[k] = (total[k] ?? 0) + n;
		}
		// The seeds must keep reaching every window, or the invariants above would hold for nothing.
		if (barrier === "fingerprint") delete total.relaunched;
		for (const [window, n] of Object.entries(total)) assert.ok(n >= 5, `the seeds reach ${window}: ${JSON.stringify(total)}`);
		t.diagnostic(JSON.stringify(total));
	});
}
