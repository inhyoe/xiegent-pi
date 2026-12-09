// Auto-review tier scenarios drive the xiegentTask factory and its registered task tool.
// The injected difficulty classifier returns light for implementation routing. The fingerprint
// returns a mutable "tree" value that the fake implementer / checks flip to model repo changes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir } from "./tmp.mjs";
import { publishReadOnly, READONLY_STATE_KEY } from "../extensions/shared/readonly-state.ts";

import { AUTO_REVIEW_STATE_KEY, computeTreeFingerprint, copiedIndexTimeSeconds } from "../extensions/xiegent-task/auto-review.ts";

process.env.XIEGENT_BRIEF_GUARD ??= "off"; // brief guard is not under test here (mirrors tests/hermetic-env.mjs when run without --import)
const tmpRoot = tmpDir("xg-autoreview-tier-");
const stubRoot = path.join(tmpRoot, "stubs");
fs.mkdirSync(stubRoot, { recursive: true });
const writeStub = (pkg, code) => {
	const dir = path.join(stubRoot, "node_modules", ...pkg.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: pkg, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
writeStub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
writeStub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
writeStub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

fs.cpSync(new URL("../extensions/", import.meta.url), path.join(stubRoot, "extensions"), { recursive: true });
const agentDir = path.join(tmpRoot, "agent");
fs.mkdirSync(agentDir, { recursive: true });
fs.writeFileSync(
	path.join(agentDir, "xiegent-task.json"),
	JSON.stringify({
		agents: {
			backend: { model: "p/m" },
			frontend: { model: "p/m" },
			planner: { model: "p/m" },
			reviewer: { model: "p/m" },
		},
		retries: 0,
		parallelGuard: false,
		splitGuard: false,
	}),
);
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.XIEGENT_ROUTE_LOG = "0";
// Difficulty routing stays ON, so Scenario 2-3 can show the review stage itself never asks Jev:
// task routing's own Jev call is the only classifier call.
delete process.env.XIEGENT_DIFFICULTY;
delete process.env.PI_TASK_DEPTH;
process.env.XIEGENT_AUTO_REVIEW = "on";
delete process.env.XIEGENT_TASK_RESUME;
delete process.env.XIEGENT_TASK_KEEP_ALIVE_MS;

const indexHref = pathToFileURL(path.join(stubRoot, "extensions", "xiegent-task", "index.ts")).href;
let copySeq = 0;

function resetSharedGlobals() {
	delete globalThis[Symbol.for("xiegent.task.handoff")];
	delete globalThis[Symbol.for("xiegent-task.owner")];
	delete globalThis[AUTO_REVIEW_STATE_KEY];
	delete globalThis[Symbol.for("xiegent.checks.v1")];
	delete globalThis[Symbol.for("xiegent.task-slots.v1")];
}

function createFakeClock(startMs = 1_000_000_000) {
	let current = startMs;
	let nextId = 1;
	const timers = new Map();
	return {
		now: () => current,
		setTimer: (fn, ms) => {
			const id = nextId++;
			timers.set(id, { id, at: current + Math.max(0, ms), fn });
			return id;
		},
		clearTimer: (h) => {
			timers.delete(h);
		},
		async advance(ms) {
			const target = current + ms;
			for (;;) {
				await flushMicrotasks(8);
				let earliest = null;
				for (const t of timers.values()) {
					if (t.at <= target && (!earliest || t.at < earliest.at)) earliest = t;
				}
				if (!earliest) break;
				timers.delete(earliest.id);
				if (earliest.at > current) current = earliest.at;
				earliest.fn();
				await flushMicrotasks(8);
			}
			current = target;
			await flushMicrotasks(8);
		},
	};
}

async function flushMicrotasks(rounds = 30) {
	for (let i = 0; i < rounds; i++) await Promise.resolve();
	await new Promise((r) => setImmediate(r));
	for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function assistantMsg(text, usage = {}) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		provider: "p",
		model: "m",
		usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 }, ...usage },
	};
}

function createMockStream() {
	const em = new EventEmitter();
	em.setEncoding = () => {};
	em.push = (chunk) => {
		if (chunk === null) { queueMicrotask(() => em.emit("end")); return; }
		queueMicrotask(() => em.emit("data", String(chunk)));
	};
	em.end = () => { queueMicrotask(() => em.emit("end")); };
	return em;
}

function createFakeSpawn(onPrompt, opts = {}) {
	let pidSeq = 50_000;
	const spawns = [];
	const spawnFn = (command, args, spawnOpts) => {
		const pid = ++pidSeq;
		const proc = new EventEmitter();
		proc.pid = pid;
		proc.exitCode = null;
		proc.killed = false;
		const stdout = createMockStream();
		const stderr = createMockStream();
		const stdin = new EventEmitter();
		stdin.destroyed = false;
		stdin.writableEnded = false;
		let stdinBuf = "";

		const flag = (name) => {
			const i = args.indexOf(name);
			return i >= 0 ? args[i + 1] : undefined;
		};
		const sessDir = flag("--session-dir");
		const sessId = flag("--session-id");
		const resumeFile = flag("--session");
		let sessionFile = resumeFile ?? null;
		if (sessDir && sessId) {
			fs.mkdirSync(sessDir, { recursive: true });
			const stamp = new Date().toISOString().replace(/[:.]/g, "-");
			sessionFile = path.join(sessDir, `${stamp}_${sessId}.jsonl`);
			fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: sessId, cwd: spawnOpts.cwd }) + "\n");
		} else if (resumeFile && fs.existsSync(resumeFile)) {
			fs.appendFileSync(resumeFile, JSON.stringify({ type: "message", role: "user" }) + "\n");
		}

		const rec = {
			pid,
			command,
			args: [...args],
			cwd: spawnOpts.cwd,
			sessionFile,
			prompts: [],
			steers: [],
			killedSignals: [],
			closed: false,
			emitLine: (obj) => {
				if (proc.exitCode !== null) return;
				stdout.push(JSON.stringify(obj) + "\n");
			},
			emitTextAndSettle: (text, usage) => {
				rec.emitLine({ type: "turn_start" });
				rec.emitLine({ type: "message_end", message: assistantMsg(text, usage) });
				rec.emitLine({ type: "agent_end" });
				rec.emitLine({ type: "agent_settled" });
			},
			exitNow: (code = 0) => {
				if (proc.exitCode !== null) return;
				proc.exitCode = code;
				stdout.end();
				stderr.end();
				queueMicrotask(() => {
					proc.emit("exit", code);
					proc.emit("close", code);
				});
			},
			emitStderr: (s) => stderr.push(s),
		};

		proc.kill = (sig = "SIGTERM") => {
			rec.killedSignals.push(sig);
			proc.killed = true;
			if (proc.exitCode === null) rec.exitNow(sig === "SIGKILL" ? 137 : 143);
			return true;
		};
		stdin.write = (chunk) => {
			stdinBuf += String(chunk);
			let nl;
			while ((nl = stdinBuf.indexOf("\n")) !== -1) {
				const line = stdinBuf.slice(0, nl);
				stdinBuf = stdinBuf.slice(nl + 1);
				if (!line.trim()) continue;
				let msg;
				try { msg = JSON.parse(line); } catch { continue; }
				if (msg.type === "steer") {
					rec.steers.push(String(msg.message ?? ""));
				} else if (msg.type === "prompt") {
					const text = String(msg.message ?? "");
					rec.prompts.push(text);
					void onPrompt?.({ type: "prompt", message: text, runIndex: rec.prompts.length, rec, args, env: spawnOpts.env, cwd: spawnOpts.cwd });
				}
			}
			return true;
		};
		stdin.end = () => {
			stdin.writableEnded = true;
			rec.closed = true;
			if (proc.exitCode === null && !opts.ignoreStdinEnd) rec.exitNow(0);
		};

		proc.stdin = stdin;
		proc.stdout = stdout;
		proc.stderr = stderr;
		spawns.push(rec);
		return proc;
	};
	return { spawnFn, spawns };
}

async function createInstance(deps = {}) {
	const { default: factory } = await import(`${indexHref}?copy=${++copySeq}`);
	const handlers = {};
	const tools = {};
	const sent = [];
	factory(
		{
			on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
			registerTool: (t) => (tools[t.name] = t),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: async (m, sendOpts) => sent.push({ ...m, sendOpts }),
		},
		{
			sessionRoot: path.join(tmpRoot, `sessions-${copySeq}`),
			runGitSummary: async () => "## main\n M src/a.ts\n",
			gitStatus: async () => "## main\n M src/a.ts\n",
			classifyJev: async () => ({
				answers: {
					verdict: { choice: "pass_with_evidence", confidence: 0.95 },
					grounded: { probability: 0.95 },
				},
			}),
			...deps,
		},
	);
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify: () => {},
			setWidget: () => {},
		},
		cwd: tmpRoot,
		modelRegistry: {
			findOfType: () => undefined,
			find: (provider, id) => ({ provider, id }),
			classify: async () => ({ answers: {}, stopReason: "stop" }),
		},
		sessionManager: { getSessionId: () => "1a2b3c4d-0000-4000-8000-000000000000" },
	};
	const fire = async (e, event = {}) => {
		const res = [];
		for (const h of handlers[e] ?? []) res.push(await h(event, ctx));
		return res;
	};
	await fire("session_start", { reason: "startup" });
	return { tools, sent, ctx, fire };
}

const FP_A = "a".repeat(40);
const FP_B = "b".repeat(40);
const FP_C = "c".repeat(40);
/** A light Jev decision in RouteDecision shape (hard 0.1 reported, not risky -> isLightDecision true). */
const lightDecision = () => ({
	thinking: "low",
	tier: "mechanical",
	confidence: 0.9,
	risky: false,
	tierProbs: { mechanical: 0.7, ordinary: 0.2, hard: 0.1 },
	hardReported: true,
	log: "jev: fake light",
});
const CHECKS_PASS = { status: "pass", commands: [{ command: "npm test", ok: true, reason: "exit 0" }] };

/**
 * One scenario instance: the fake implementer flips `state.tree` from FP_A to FP_B (its repo
 * change), the fake fingerprint returns `state.tree`, and git/classifier fakes record their
 * calls. `opts.onImpl`/`onChecks` may override the tree flip / checks result per scenario.
 */
async function startScenario(opts = {}) {
	resetSharedGlobals();
	const clock = createFakeClock();
	const state = {
		tree: FP_A,
		events: [],
		fingerprintCalls: [],
		checksRuns: 0,
		classifierCalls: [],
		implPrompts: [],
	};
	const { spawnFn, spawns } = createFakeSpawn(({ rec, message }) => {
		if (message.includes("[Effective Requirement Contract]")) {
			state.events.push("reviewer-prompt");
			rec.emitTextAndSettle("PASS\nVerified src/a.ts:1");
			return;
		}
		state.events.push("impl-prompt");
		state.implPrompts.push(message);
		if (opts.onImpl) opts.onImpl(state, message, rec);
		else state.tree = FP_B;
		rec.emitTextAndSettle("Done: impl\nVerified: ok\nOpen: none");
	});
	const inst = await createInstance({
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		spawnFn,
		computeTreeFingerprint: async () => {
			const fp = opts.fingerprint ? opts.fingerprint(state, state.fingerprintCalls.length) : state.tree;
			state.fingerprintCalls.push(fp);
			state.events.push(`fingerprint:${fp}`);
			return fp;
		},
		// Keep the original small diff as input: restoring the old decision must fail Scenario 2-3.
		diffTreeNames: async () => "src/a.ts\n",
		diffTreeNumstat: async () => "6\t4\tsrc/a.ts\n",
		classifyDifficulty: async (_text, deps) => {
			state.classifierCalls.push(deps?.timeoutMs);
			return lightDecision();
		},
		runTaskChecks: async () => {
			state.checksRuns++;
			return opts.onChecks ? opts.onChecks(state) : CHECKS_PASS;
		},
		loadCheckRoots: async (cwd) => ({ ok: true, roots: [fs.realpathSync.native(cwd)] }),
	});
	const reviewerSpawns = () => spawns.filter((s) => s.prompts[0]?.includes("[Effective Requirement Contract]"));
	return {
		inst,
		clock,
		state,
		spawns,
		reviewerSpawns,
		noteFor: (id) => inst.sent.find((m) => m.content.includes(`task_id="${id}"`)),
		run: async (params, advanceMs = 1500) => {
			const res = await inst.tools.task.execute("call", params, undefined, undefined, inst.ctx);
			await clock.advance(advanceMs);
			return res;
		},
		shutdown: () => inst.fire("session_shutdown", { reason: "exit" }),
	};
}

/** A backend item with an explicit thinking level, so difficulty routing makes no Jev call of its own. */
const backendTask = (extra = {}) => ({
	description: "tier task",
	prompt: "fix src/a.ts",
	subagent_type: "backend",
	thinking: "low",
	checks: ["npm test"],
	...extra,
});

test("Scenario 2-1: backend writes only outside the repo -> SKIPPED, no checks, no reviewer session", async () => {
	const outsideFile = path.join(tmpRoot, "outside-2-1", "pages", "report.html");
	fs.mkdirSync(path.dirname(outsideFile), { recursive: true });
	const sc = await startScenario({
		onImpl: (state) => {
			fs.writeFileSync(outsideFile, "<html>report</html>\n"); // outside the repo: the tree does not change
			state.tree = FP_A;
		},
	});
	try {
		const res = await sc.run(backendTask());
		const id = res.details.background[0];
		const note = sc.noteFor(id);
		assert.ok(note, "notification sent");
		assert.ok(fs.existsSync(outsideFile), "implementer wrote its out-of-repo page");
		assert.ok(note.content.includes("auto-review: SKIPPED (no repo changes)"), note.content);
		assert.equal(sc.state.checksRuns, 0, "checks did not run");
		assert.equal(sc.reviewerSpawns().length, 0, "no reviewer session was created");
		assert.equal(sc.state.classifierCalls.length, 0, "tier 0 needs no Jev call");
	} finally {
		await sc.shutdown();
	}
});

// Regression guard: a task_send follow-up to a finished task is a plain follow-up run, not a
// new auto-review loop, so even after a tier-0 SKIPPED result its checks run as they do today.
test("follow-up after tier 0: task_send runs checks again without a new auto-review loop", async () => {
	const sc = await startScenario({
		onImpl: (state) => {
			state.tree = FP_A;
		},
	});
	try {
		const res = await sc.run(backendTask());
		const id = res.details.background[0];
		const first = sc.noteFor(id);
		assert.ok(first);
		assert.ok(first.content.includes("auto-review: SKIPPED (no repo changes)"), first.content);
		assert.equal(sc.state.checksRuns, 0, "tier 0 skipped the first checks run");

		const sent = await sc.inst.tools.task_send.execute("send", { task_id: id, message: "follow up please" });
		assert.match(sent.content[0].text, /Follow-up started/);
		await sc.clock.advance(1500);

		assert.equal(sc.state.checksRuns, 1, "the plain follow-up run runs checks");
		const notes = sc.inst.sent.filter((m) => m.content.includes(`task_id="${id}"`));
		assert.equal(notes.length, 2, "the follow-up sends a second notification");
		assert.ok(notes[1].content.includes("checks: PASS (1/1)"), notes[1].content);
		assert.equal(sc.reviewerSpawns().length, 0, "no new auto-review loop or reviewer was opened");
	} finally {
		await sc.shutdown();
	}
});

// Regression guard: pins today's tier-2 behavior (the full reviewer flow) for unknown fingerprints.
test("Scenario 2-2: unknown start or end fingerprint -> tier 2 (reviewer runs)", async () => {
	// Start fingerprint stays unknown across the one recompute (calls #0 and #1).
	{
		const sc = await startScenario({ fingerprint: (state, idx) => (idx < 2 ? "unknown" : state.tree) });
		try {
			const res = await sc.run(backendTask());
			const note = sc.noteFor(res.details.background[0]);
			assert.ok(note);
			// 2026-12-07 user decision: one review round, so the denominator is 1 (every "round 1/1" below).
			assert.match(note.content, /auto-review: PASS \(round 1\/1\)/, "reviewer flow, not SKIPPED");
			assert.equal(sc.reviewerSpawns().length, 1, "reviewer ran");
		} finally {
			await sc.shutdown();
		}
	}
	// End fingerprint (the decision-time capture, calls #1 and its recompute #2) stays unknown;
	// later captures are the changed tree.
	{
		const sc = await startScenario({ fingerprint: (state, idx) => (idx === 1 || idx === 2 ? "unknown" : state.tree) });
		try {
			const res = await sc.run(backendTask());
			const note = sc.noteFor(res.details.background[0]);
			assert.ok(note);
			assert.match(note.content, /auto-review: PASS \(round 1\/1\)/, "reviewer flow, not SKIPPED");
			assert.equal(sc.reviewerSpawns().length, 1, "reviewer ran");
			assert.equal(sc.state.classifierCalls.length, 0, "reviewing unknown trees does not classify difficulty");
		} finally {
			await sc.shutdown();
		}
	}
});

test("Scenario 2-3: one file, 10 lines, passing checks and light Jev still get a reviewer", async () => {
	for (const thinking of ["low", undefined]) {
		const sc = await startScenario();
		try {
			const res = await sc.run(backendTask({ thinking }));
			assert.equal(sc.state.checksRuns, 1);
			assert.equal(sc.reviewerSpawns().length, 1, "the reviewer session ran");
			assert.match(sc.noteFor(res.details.background[0]).content, /auto-review: PASS \(round 1\/1\)/);
			assert.deepEqual(sc.state.classifierCalls, thinking ? [] : [5000], "only implementation routing may classify");
		} finally {
			await sc.shutdown();
		}
	}
});

test("Scenario 2-7: implementer writes in its first turn -> start fingerprint predates it, not tier 0", async () => {
	const sc = await startScenario({
		onImpl: (state) => {
			state.tree = FP_B; // the write happens while handling the very first prompt
		},
	});
	try {
		const res = await sc.run(backendTask());
		const note = sc.noteFor(res.details.background[0]);
		assert.ok(note);
		assert.equal(sc.state.fingerprintCalls[0], FP_A, "the first fingerprint is the pre-write tree");
		const firstFp = sc.state.events.indexOf(`fingerprint:${FP_A}`);
		const firstImplPrompt = sc.state.events.indexOf("impl-prompt");
		assert.ok(firstFp >= 0 && firstImplPrompt > firstFp, `start fingerprint was captured before the implementer was started: ${sc.state.events.join(",")}`);
		assert.equal(note.content.includes("SKIPPED"), false, "the first-turn write is not mistaken for no changes");
		assert.match(note.content, /auto-review: PASS \(round 1\/1\)/);
		assert.equal(sc.state.checksRuns, 1, "checks ran (tier 0 would have skipped them)");
	} finally {
		await sc.shutdown();
	}
});

test("Scenario 2-8: checks fail -> sent back to implementer, no re-decision, reviewer runs next", async () => {
	const sc = await startScenario({
		onChecks: (state) =>
			state.checksRuns === 1
				? { status: "fail", commands: [{ command: "npm test", ok: false, reason: "exit 1", code: 1, output: "boom" }] }
				: CHECKS_PASS,
	});
	try {
		const res = await sc.run(backendTask());
		const note = sc.noteFor(res.details.background[0]);
		assert.ok(note);
		assert.equal(sc.state.implPrompts.length, 2, "the failure was sent back to the implementer");
		assert.ok(sc.state.implPrompts[1].includes("checks-failure"), "second implementer prompt carries the checks failure");
		assert.match(note.content, /auto-review: PASS \(round 1\/1\)/, "same round number, but now through the reviewer");
		assert.equal(sc.reviewerSpawns().length, 1, "reviewer ran on the next run");
		assert.equal(sc.state.classifierCalls.length, 0, "retrying checks does not classify difficulty");
	} finally {
		await sc.shutdown();
	}
});

test("Scenario 2-9: checks rewrite a tracked fixture (post-checks fingerprint differs) -> tier 2", async () => {
	const sc = await startScenario({
		onChecks: (state) => {
			state.tree = FP_C; // checks regenerated a tracked fixture
			return CHECKS_PASS;
		},
	});
	try {
		const res = await sc.run(backendTask());
		const note = sc.noteFor(res.details.background[0]);
		assert.ok(note);
		assert.match(note.content, /auto-review: PASS \(round 1\/1\)/);
		assert.equal(sc.reviewerSpawns().length, 1, "reviewer ran");
	} finally {
		await sc.shutdown();
	}
});

// Regression guard: pins today's tier-2 behavior for same-cwd batches.
test("Scenario 2-10: both changed same-cwd batch members get reviewed", async () => {
	const sc = await startScenario();
	try {
		const res = await sc.run(
			{
				tasks: [
					{ description: "part-a", prompt: "fix src/a.ts", subagent_type: "backend", thinking: "low", files: ["src/a.ts"], scope: "a part", checks: ["npm test"] },
					{ description: "part-b", prompt: "fix src/b.ts", subagent_type: "frontend", thinking: "low", files: ["src/b.ts"], scope: "b part", checks: ["npm test"] },
				],
			},
			3000,
		);
		const [t1, t2] = res.details.background;
		for (const id of [t1, t2]) {
			const note = sc.noteFor(id);
			assert.ok(note, `notification for ${id}`);
			assert.match(note.content, /auto-review: PASS \(round 1\/1\)/);
		}
		assert.equal(sc.reviewerSpawns().length, 2, "both loops ran their reviewer");
		assert.equal(sc.state.classifierCalls.length, 0, "reviewing a batch does not classify difficulty");
	} finally {
		await sc.shutdown();
	}
});

test("copiedIndexTimeSeconds: converted back it is never later than the input and within 5 microseconds", () => {
	for (const ns of [1700000000123456789n, 1700000000123456788n, 1700000000123456790n, 1700000000123456000n, 1700000000123456999n, 1700000000123000000n]) {
		const back = BigInt(Math.round(copiedIndexTimeSeconds(ns) * 1_000_000_000));
		assert.ok(back <= ns, `${ns}: converted back ${back} must not be later than the input`);
		assert.ok(ns - back <= 5_000n, `${ns}: converted back ${back} must be within 5 microseconds`);
	}
});

test("fingerprint: racily-clean same-size edit changes the fingerprint when the copied index keeps its timestamp (real git)", async () => {
	// Git treats an index entry whose mtime is >= the index file's mtime as racily clean and
	// compares its content. A copied temp index with a fresh mtime defeats that check: the
	// racily-clean entry below then looks clean by stat alone and `git add` keeps the stale
	// pre-edit content. Preserving the real index file's timestamp on the copy makes the
	// check behave exactly as it does for the real index, without rehashing every file.
	const root = path.join(tmpDir("xg-fingerprint-"), "repo");
	fs.mkdirSync(root, { recursive: true });
	const repo = fs.realpathSync.native(root);
	const git = (args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
	git(["init", "-b", "main"]);
	git(["config", "user.name", "xiegent-test"]);
	git(["config", "user.email", "test@example.invalid"]);
	const file = path.join(repo, "f.txt");
	// A fractional-second instant: whole-second timestamps would not exercise the precision
	// loss between nanosecond stats and utimesSync's double seconds.
	const fixedSeconds = Number(1577934245123456789n) / 1_000_000_000;
	fs.writeFileSync(file, "1234567\n"); // 8 bytes
	fs.utimesSync(file, fixedSeconds, fixedSeconds); // the mtime the real index records at add time
	git(["add", "."]);
	git(["commit", "-m", "init"]);
	const realIndex = path.resolve(repo, git(["rev-parse", "--git-path", "index"]).trim());
	const preEditStat = fs.statSync(file, { bigint: true });
	assert.notEqual(preEditStat.mtimeNs % 1_000_000_000n, 0n, "the recorded mtime is a non-integer second");

	// Make the entry racily clean: the real index file's mtime is the file's recorded mtime.
	fs.utimesSync(realIndex, fixedSeconds, fixedSeconds);
	let indexBytes = fs.readFileSync(realIndex);
	let indexMtimeNs = fs.statSync(realIndex, { bigint: true }).mtimeNs;
	const before = await computeTreeFingerprint(repo);
	assert.equal(Buffer.compare(indexBytes, fs.readFileSync(realIndex)), 0, "real .git/index bytes are unchanged by computeTreeFingerprint");
	assert.equal(fs.statSync(realIndex, { bigint: true }).mtimeNs, indexMtimeNs, "real .git/index mtime is unchanged by computeTreeFingerprint");

	fs.writeFileSync(file, "7654321\n"); // different content, same 8 bytes
	fs.utimesSync(file, Number(preEditStat.atimeNs) / 1_000_000_000, Number(preEditStat.mtimeNs) / 1_000_000_000);
	fs.utimesSync(realIndex, Number(preEditStat.atimeNs) / 1_000_000_000, Number(preEditStat.mtimeNs) / 1_000_000_000);
	indexBytes = fs.readFileSync(realIndex);
	indexMtimeNs = fs.statSync(realIndex, { bigint: true }).mtimeNs;
	const after = await computeTreeFingerprint(repo);

	assert.notEqual(before, "unknown", "pre-edit fingerprint is known");
	assert.notEqual(after, "unknown", "post-edit fingerprint is known");
	assert.notEqual(after, before, "a racily-clean same-size edit still changes the fingerprint");
	assert.equal(Buffer.compare(indexBytes, fs.readFileSync(realIndex)), 0, "real .git/index bytes are unchanged by computeTreeFingerprint");
	assert.equal(fs.statSync(realIndex, { bigint: true }).mtimeNs, indexMtimeNs, "real .git/index mtime is unchanged by computeTreeFingerprint");
});

test("fingerprint H1: one unknown at the post-relook compare is recomputed once -> PASS, not ESCALATED", async t => {
	resetSharedGlobals();
	publishReadOnly(false);
	t.after(() => delete globalThis[READONLY_STATE_KEY]);
	const clock = createFakeClock();
	// The judge sees A; only the repair changes it to B. Narrow's first read is unknown.
	const script = [FP_C, FP_A, FP_A, FP_A, FP_B, "unknown", FP_B];
	const fingerprintCalls = [];
	let revPrompts = 0;
	const { spawnFn } = createFakeSpawn(({ rec, message }) => {
		if (message.includes("[Repair blocking findings]")) {
			rec.emitTextAndSettle("PASS\nFixed src/a.ts:1");
			return;
		}
		if (message.includes("[Effective Requirement Contract]") || message.includes("Narrow read-only")) {
			revPrompts++;
			rec.emitTextAndSettle(message.includes("Narrow read-only") ? "PASS\nVerified src/a.ts:1" : "FAIL\n[막음] src/a.ts:1 wrong value");
			return;
		}
		rec.emitTextAndSettle("Done: impl\nVerified: ok\nOpen: none");
	});
	const inst = await createInstance({
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		spawnFn,
		computeTreeFingerprint: async () => {
			const fp = script[fingerprintCalls.length] ?? FP_B;
			fingerprintCalls.push(fp);
			return fp;
		},
		diffTreeNames: async () => "src/a.ts\n",
	});
	try {
		const res = await inst.tools.task.execute(
			"call",
			{ description: "h1-unknown-retry", prompt: "fix src/a.ts", subagent_type: "backend", thinking: "low" },
			undefined,
			undefined,
			inst.ctx,
		);
		const id = res.details.background[0];
		const notified = () => inst.sent.find((m) => m.content.includes(`task_id="${id}"`));
		for (const end = Date.now() + 15000; !notified() && Date.now() < end;) await clock.advance(100);
		const note = notified();
		assert.ok(note, "notification sent");
		assert.match(note.content, /auto-review: PASS \(round 1\/1\)/);
		assert.equal(note.content.includes("ESCALATED"), false, "one transient unknown must not escalate as a tree change");
		assert.equal(revPrompts, 2, "the original judgment and the post-repair narrow re-check both ran");
		assert.deepEqual(fingerprintCalls, script);
	} finally {
		await inst.fire("session_shutdown", { reason: "exit" });
	}
});
