// Auto-review loop driver: round progression, tier decision, review handling, /reload
// adoption, lead intervention and controller install (the createLoopDriver interface of
// auto-review.ts), driven entirely with fake tasks/sessions/git/classifiers.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	AUTO_REVIEW_STATE_KEY,
	createLoopDriver,
	createLoopLifecycle,
	createTreeFingerprintRetry,
	getAutoReviewState,
	groupBatch,
	openLoop,
	resolveRunWaiters,
	renderAutoReviewNotification,
} from "../extensions/xiegent-task/auto-review.ts";

const reset = () => {
	delete globalThis[AUTO_REVIEW_STATE_KEY];
};
const flush = async () => {
	for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
const FP_A = "a".repeat(40);
const FP_B = "b".repeat(40);
const usage = (tok = 10, cost = 0.01) => ({ input: tok, output: 0, cacheRead: 0, cacheWrite: 0, cost, turns: 1, toolCalls: 0, genMs: 0, dups: 0 });
const fields = (implId) => ({
	implId,
	implTarget: "agent:backend",
	cwd: "/repo",
	cwdReal: "/repo",
	worktree: undefined,
	effectiveContract: "contract",
	allowedFiles: ["a.ts"],
	scope: undefined,
	checks: undefined,
	startFingerprint: FP_A,
	implResumeKey: `${implId}@12345678`,
	implSpec: undefined,
});

function makeWorld(opts = {}) {
	reset();
	const now = 1_000_000;
	const timers = [];
	const setTimer = (fn, ms) => {
		const t = { fn, ms, cleared: false };
		timers.push(t);
		return t;
	};
	const clearTimer = (h) => {
		if (h && typeof h === "object") h.cleared = true;
	};

	const taskMap = new Map();
	const makeTask = (id, over = {}) => {
		const t = {
			id,
			state: {
				label: `task ${id}`,
				target: "agent:backend",
				status: "completed",
				output: "impl output",
				usage: usage(),
				cwd: "/repo",
				...over.state,
			},
			controller: new AbortController(),
			finish() {},
			delivered: false,
			run: 0,
			checksCollected: 0,
			checksResult: { status: "pass", commands: [] },
			...over.task,
		};
		taskMap.set(id, t);
		return t;
	};
	const calls = { checks: 0, abortChecks: [], impl: [], rev: [], revSends: [], jev: 0, fingerprint: 0 };
	const tasks = {
		get: (id) => taskMap.get(id),
		abortChecksStage: (t) => {
			calls.abortChecks.push(t.id);
		},
		collectMeta: async () => {},
		finishDelivery: () => true,
		runChecksStage: async (t) => {
			calls.checks += 1;
			if (opts.onRunChecks) opts.onRunChecks(t, calls.checks);
			else t.checksResult = { status: "pass", commands: [] };
		},
	};
	const sessions = new Map();
	const makeSession = (id, over = {}) => {
		const s = {
			askLeadActive: false,
			alive: true,
			idle: true,
			aborted: 0,
			abortRun() {
				this.aborted += 1;
			},
			close() {},
			killTree() {},
			releaseIdle() {},
			...over,
		};
		sessions.set(id, s);
		return s;
	};
	const idleCloser = { closed() {}, resume() {} };
	const lifecycle = createLoopLifecycle({ tasks, sessions: () => sessions, idleCloser, now: () => now, setTimer, clearTimer });
	lifecycle.claimOwnership();

	const revOutputs = [...(opts.revOutputs ?? [])];
	const jevChoices = [...(opts.jevChoices ?? [])];
	const driver = createLoopDriver({
		lifecycle,
		tasks,
		sessions: () => sessions,
		now: () => now,
		sendToImplementer: async (loop, prompt) => {
			calls.impl.push(prompt);
			if (opts.onSendImpl) return opts.onSendImpl(loop, prompt, taskMap);
			// End the drive loop at its next iteration instead of running another round.
			const t = taskMap.get(loop.implId);
			if (t) t.state.status = "cancelled";
			return "ok";
		},
		sendToReviewer: async (loop, prompt, g, options) => {
			if (opts.sendReviewer) return opts.sendReviewer({ loop, prompt, options, makeTask, taskMap });
			if (options?.peer) return false;
			calls.rev.push(prompt);
			// 2026-12-07 user decision: one review round, the reviewer fixes it itself. A retired reviewer's task stays in the
			// map (closed), so the second reviewer gets a fresh task id.
			if (!loop.revId) loop.revId = taskMap.has("t-rev") ? `t-rev-${calls.rev.length}` : "t-rev";
			calls.revSends.push({ revId: loop.revId, recheckOf: loop.recheckOf });
			const rev = taskMap.get(loop.revId) ?? makeTask(loop.revId);
			rev.state.status = "completed";
			rev.state.output = revOutputs.length ? revOutputs.shift() : "PASS\na.ts:1 evidence";
			rev.state.usage = usage();
			return true;
		},
		git: {
			computeTreeFingerprintRetry:
				opts.fingerprint ??
				(async () => {
					calls.fingerprint += 1;
					return FP_A;
				}),
			runGitSummary: async () => "## main",
			diffTreeNames: opts.diffTreeNames ?? (async () => "a.ts\n"),
		},
		classifiers: {
			classifyJev: async () => {
				calls.jev += 1;
				const choice = jevChoices.length ? jevChoices.shift() : "pass_with_evidence";
				return { answers: { verdict: { choice, confidence: 1 }, grounded: { probability: 1 } } };
			},
			hasTestClassifyJev: true,
			getRegistry: () => ({}),
		},
	});
	return { driver, lifecycle, tasks, taskMap, makeTask, sessions, makeSession, calls, now };
}

for (const scenario of ["pass", "nit", "merged", "twice", "solo"]) {
	test(`parallel review starts both before either settles: ${scenario}`, { timeout: 5000 }, async () => {
		const stages = [], a = "[막음] a.ts:2 missing check", b = "[막음] b.ts:8 incorrect result", nit = "[Nit] c.ts:1 rename only";
		const blocking = scenario === "merged" || scenario === "twice";
		let tree = FP_A;
		const w = makeWorld({ fingerprint: async () => tree, sendReviewer({ loop, prompt, options, makeTask, taskMap }) {
			const slot = options?.peer ?? loop, peer = !!options?.peer;
			stages.push({ peer, prompt });
			if (peer && scenario === "solo") return false;
			slot.revId ??= peer ? "review-B" : "review-A";
			const task = taskMap.get(slot.revId) ?? makeTask(slot.revId);
			task.state.model = peer ? "company-b/B" : "company-a/A";
			task.state.status = stages.length <= 2 ? "running" : "completed";
			if (stages.length > 2) {
				if (!peer) tree = FP_B;
				task.state.output = scenario === "twice" && peer ? `FAIL\n${b}` : "PASS\na.ts:2 confirmed";
			}
			return true;
		} });
		w.makeTask("t1", { task: { checks: ["npm test"] } });
		const loop = openLoop(fields("t1"), w.now);
		loop.tierDecided = true;
		const drive = w.driver.drive(loop, loop.gen, "after-checks");
		await flush();
		assert.deepEqual(stages.map(s => s.peer), [false, true], "start A and B before waiting for a verdict");
		for (const [id, finding] of [["review-A", a], ["review-B", b]]) {
			const task = w.tasks.get(id);
			if (!task) continue;
			task.state.status = "completed";
			task.state.output = blocking ? `FAIL\n${finding}\n${nit}` : `PASS\na.ts:2 verified${scenario === "nit" ? "\n" + nit : ""}`;
			resolveRunWaiters(id);
		}
		await drive;
		assert.equal(loop.outcome.status, scenario === "twice" ? "escalated" : "pass");
		const note = renderAutoReviewNotification({ loop, outcome: loop.outcome, implId: "t1", label: "panel", implOutput: "impl" });
		if (scenario === "nit") { assert.ok(note.includes("Nit (non-blocking)")); assert.ok(note.includes(nit)); }
		if (scenario === "solo") assert.ok(note.includes("by A alone"));
		if (scenario === "twice") assert.match(note, /recheck-max.*2\/2/);
		assert.equal(w.calls.impl.length, 0);
		assert.equal(stages.length, blocking ? (scenario === "twice" ? 6 : 4) : 2);
		assert.equal(w.calls.checks, blocking ? (scenario === "twice" ? 3 : 2) : 1);
		if (blocking) {
			assert.equal(stages[2].peer, false);
			assert.ok(stages[2].prompt.includes(a) && stages[2].prompt.includes(b));
			assert.ok(!stages[2].prompt.includes(nit));
			assert.equal(stages[3].peer, true);
			assert.ok(stages[3].prompt.includes(a) && stages[3].prompt.includes(b));
			assert.ok(!stages[3].prompt.includes("[Effective Requirement Contract]"));
		}
	});
}

for (const [label, finding] of [["English blocking", "[Blocking] src/a.ts:10 crash"], ["numbered bold", "1. **[막음]** src/a.ts:10 crash"], ["numbered", "1. [막음] src/a.ts:10 crash"], ["D3 fullwidth", "［막음］ src/a.ts:10 crash"], ["D3 quote", "> [막음] src/a.ts:10 crash"], ["D3 colon", "[막음]: src/a.ts:10 crash"], ["untagged", "- src/a.ts:10 crash"]]) {
	test(`F2: a FAIL with a Nit never passes (${label})`, async () => {
		const report = `FAIL\n${finding}\n\`\`\`\n[막음] not a finding\n\`\`\`\n- [Nit] src/b.ts:3 rename`;
		const w = makeWorld({ revOutputs: label === "untagged" ? [report, report] : [report, "PASS\nsrc/a.ts:10 repaired", report, "PASS\nsrc/a.ts:10 repaired", report] });
		w.makeTask("t1");
		const loop = openLoop(fields("t1"), w.now);
		loop.tierDecided = true;
		await w.driver.drive(loop, loop.gen, "after-checks");
		if (label === "untagged") {
			assert.equal(w.calls.rev.length, 2, "one format retry before taking a new verdict");
			assert.ok(w.calls.rev[1].includes("previous response"));
			assert.equal(loop.outcome.reason, "invalid-verdict");
		} else {
			assert.ok(w.calls.rev[1].includes(finding.normalize("NFKC")), "the full finding reached the fixer");
			assert.ok(w.calls.rev[1].includes("```\n[막음] not a finding\n```"), "code examples remain fenced evidence, not extracted blockers");
		}
		if (label !== "untagged") assert.equal(loop.outcome.reason, "recheck-max");
	});
}

test("createTreeFingerprintRetry: one retry recovers, a second failure resolves unknown", async () => {
	let n = 0;
	const flaky = createTreeFingerprintRetry(async () => {
		n += 1;
		if (n === 1) throw new Error("git boom");
		return FP_A;
	});
	assert.equal(await flaky("/repo"), FP_A);
	assert.equal(n, 2, "a throw is retried exactly once");

	n = 0;
	const unknownFirst = createTreeFingerprintRetry(async () => {
		n += 1;
		return n === 1 ? "unknown" : FP_B;
	});
	assert.equal(await unknownFirst("/repo"), FP_B);
	assert.equal(n, 2, "an unknown result is retried exactly once");

	n = 0;
	const alwaysBad = createTreeFingerprintRetry(async () => {
		n += 1;
		if (n === 1) return "unknown";
		throw new Error("still boom");
	});
	assert.equal(await alwaysBad("/repo"), "unknown", "never rejects");
	assert.equal(n, 2, "no third attempt");

	n = 0;
	const good = createTreeFingerprintRetry(async () => {
		n += 1;
		return FP_A;
	});
	assert.equal(await good("/repo"), FP_A);
	assert.equal(n, 1, "a known fingerprint is not recomputed");
});

test("tier decision: a generation change during the fingerprint await stops the drive", async () => {
	let loop;
	const w = makeWorld({
		fingerprint: async () => {
			loop.gen += 1; // an intervention lands while the tier decision waits
			return FP_B;
		},
	});
	w.makeTask("t1", { task: { checks: ["npm test"] } });
	loop = openLoop(fields("t1"), w.now);
	await w.driver.drive(loop, loop.gen, "after-checks");
	assert.equal(loop.tierDecided, true, "tierDecided is set before the first await");
	assert.equal(loop.outcome, undefined, "no finalize after going stale");
	assert.equal(w.calls.checks, 0, "checks never run");
	assert.equal(w.calls.rev.length, 0, "the reviewer is never sent");
});

// 2026-12-07 user decision: one review round, the reviewer fixes defects itself. A tree change after the reviewer's PASS
// is the reviewer's own fix: checks re-run, a fresh read-only second reviewer re-checks once.
function reviewedWorld(opts = {}) {
	const w = makeWorld(opts);
	w.makeTask("t1", { task: { checks: ["npm test"] } });
	w.makeTask("t-rev", { state: { output: "PASS\na.ts:1 evidence", model: "openai/first-model" } });
	const loop = openLoop(fields("t1"), w.now);
	loop.tierDecided = true;
	loop.phase = "reviewing";
	loop.revId = "t-rev";
	loop.treeFingerprint = FP_A;
	return { w, loop };
}

test("D1: an untagged solo PASS cannot approve a tree changed during judgment", async () => {
	const { w, loop } = reviewedWorld({ fingerprint: async () => FP_B });
	loop.panelStage = "judging";
	await w.driver.drive(loop, loop.gen, "after-review");
	assert.equal(loop.outcome.reason, "tree-changed");
	assert.equal(w.calls.rev.length, 0);
});

test("D2: intervention during a solo narrow review never gives judgment back to the editor", async () => {
	const { w, loop } = reviewedWorld({ onSendImpl() { return "ok"; } });
	loop.panelStage = "narrow";
	loop.recheckOf = "company/A";
	loop.parkedFixer = { revId: "editor", revSpec: { reviewFix: true } };
	w.makeTask("editor"); w.makeSession("editor");
	assert.ok(w.driver.intervene(loop.implId, "new requirement"));
	await flush();
	assert.equal(loop.outcome.status, "pass");
	assert.notEqual(w.calls.revSends[0].revId, "editor");
	assert.equal(w.tasks.get("editor").controller.signal.aborted, true);
});

test("D3: all non-Nit FAIL evidence reaches both repair and narrow review", async () => {
	const lines = ["[막음] a.ts:1", "［막음］ b.ts:2", "> [막음] c.ts:3", "[막음]: d.ts:4", "1. **[막음]** e.ts:5", "```[막음] inline example```", "[Nit] rename only", "continuation: validate boundary", "```", "[막음] after open fence"];
	const w = makeWorld({ revOutputs: [["FAIL", ...lines].join("\r\n"), "PASS\na.ts:1 repaired", "PASS\na.ts:1 verified"] });
	w.makeTask("t1"); const loop = openLoop(fields("t1"), w.now); loop.tierDecided = true;
	await w.driver.drive(loop, loop.gen, "after-checks");
	for (const prompt of w.calls.rev.slice(1)) {
		for (const line of lines.filter(l => !l.includes("[Nit]"))) assert.ok(prompt.includes(line.normalize("NFKC")), line);
		assert.ok(!prompt.includes("rename only"));
	}
	assert.equal(w.calls.rev.length, 3);
	assert.deepEqual(loop.nits, ["[Nit] rename only"]);
});

test("D5: adopting during peer selection completes with A alone", async () => {
	const waiting = Promise.withResolvers();
	const w = makeWorld({ sendReviewer: async ({ loop, options, makeTask }) => {
		if (options?.peer) return await waiting.promise;
		loop.revId = "A"; makeTask("A", { state: {output:"PASS\n[Nit] style"} }); return true;
	} });
	w.makeTask("t1"); const loop = openLoop(fields("t1"), w.now); loop.tierDecided = true;
	const old = w.driver.drive(loop, loop.gen, "after-checks");
	await flush(); ++loop.gen;
	await w.driver.resumeAdopted(loop); waiting.resolve(false); await old;
	assert.equal(loop.outcome?.status, "pass");
	assert.match(loop.soloNote, /by A alone/);
});

for (const scenario of ["usage", "context", "second output"]) test("D7: panel retry " + scenario, async () => {
	const calls = [];
	const w = makeWorld({ sendReviewer({ loop, options, prompt, taskMap, makeTask }) {
		const slot = options?.peer ?? loop;
		slot.revId ??= options?.peer ? "B" : "A";
		const task = taskMap.get(slot.revId) ?? makeTask(slot.revId);
		calls.push({prompt, options});
		task.state.output = loop.panelStage === "judging" ? (options?.peer ? "PASS\na.ts:1 ok" : "FAIL\n[막음] a.ts:1 broken") :
			loop.panelStage === "fixing" ? "PASS\na.ts:1 repaired here" : calls.length === 4 ? "bad verdict one" : "bad verdict two";
		if (scenario === "usage" && calls.length === 4) Object.assign(task.state, { status:"error", error:"agy model skipped before it ran: agy-usage-low" });
		return true;
	} });
	w.makeTask("t1"); const loop = openLoop(fields("t1"), w.now); loop.tierDecided = true;
	await w.driver.drive(loop, loop.gen, "after-checks");
	if (scenario === "usage") { assert.equal(loop.outcome.reason, "no-reviewer"); assert.equal(calls.length, 4); }
	else if (scenario === "context") { assert.ok(calls[4].prompt.includes(calls[3].prompt)); assert.ok(calls[4].options.isFullRoundPrompt); }
	else { assert.equal(loop.revOutput, "bad verdict two"); assert.equal(loop.outcome.reason, "invalid-verdict"); }
});

test("tree changed after PASS: checks re-run, the first reviewer is closed, a fresh second reviewer re-checks on the first model", async () => {
	const fps = [FP_B, FP_B];
	const { w, loop } = reviewedWorld({ fingerprint: async () => fps.shift() ?? FP_B, revOutputs: ["PASS\na.ts:2 still fine"] });
	await w.driver.drive(loop, loop.gen, "after-review");
	assert.equal(w.calls.checks, 1, "checks re-run before the second reviewer");
	assert.equal(w.calls.rev.length, 1);
	assert.match(w.calls.rev[0], /Second reviewer re-check/);
	assert.match(w.calls.rev[0], /read-only/);
	assert.equal(w.calls.revSends[0].recheckOf, "openai/first-model", "the second reviewer is asked for the first reviewer's model");
	assert.notEqual(w.calls.revSends[0].revId, "t-rev", "a new reviewer task, not the old session");
	assert.equal(w.taskMap.get("t-rev").controller.signal.aborted, true, "the first reviewer task is closed");
	assert.equal(w.taskMap.get("t-rev").settled, true);
	assert.equal(w.calls.impl.length, 0, "no implementer round");
	assert.equal(loop.treeFingerprint, FP_B);
	assert.equal(loop.outcome.status, "pass");
});

for (const last of ["PASS", "FAIL"]) {
	test(`recheck FAIL returns findings to the fixer; a fresh recheck decides ${last}`, async () => {
		const findings = "FAIL\na.ts:2 still broken";
		const dispute = "PASS\nDisputed findings: a.ts:2 — npm test: passed";
		const { w, loop } = reviewedWorld({ fingerprint: async () => FP_B, revOutputs: [findings, dispute, `${last}\na.ts:2 checked`] });
		w.makeSession("t-rev");
		await w.driver.drive(loop, loop.gen, "after-review");
		assert.equal(loop.outcome.status, last === "PASS" ? "pass" : "escalated");
		if (last === "FAIL") assert.equal(loop.outcome.reason, "recheck-max");
		assert.equal(w.calls.checks, 2, "even a disputed finding with no diff must be checked again");
		assert.equal(w.calls.rev.length, 3);
		assert.ok(w.calls.rev[1].includes(findings));
		assert.ok(w.calls.rev[1].includes("Disputed findings"));
		assert.deepEqual(w.calls.revSends[1], { revId: "t-rev", recheckOf: undefined });
		assert.ok(w.calls.rev[2].includes(dispute));
		assert.notEqual(w.calls.revSends[2].revId, w.calls.revSends[0].revId);
		assert.equal(w.calls.revSends[2].recheckOf, "openai/first-model");
		assert.equal(w.calls.impl.length, 0);
	});
}

test("tree changed after PASS: the tree changing again during the second review escalates tree-changed", async () => {
	const FP_C = "c".repeat(40);
	const fps = [FP_B, FP_C];
	const { w, loop } = reviewedWorld({ fingerprint: async () => fps.shift() ?? FP_C, revOutputs: ["PASS\na.ts:2 still fine"] });
	await w.driver.drive(loop, loop.gen, "after-review");
	assert.deepEqual([loop.outcome.status, loop.outcome.reason], ["escalated", "tree-changed"]);
	assert.equal(w.calls.rev.length, 1, "no third reviewer");
	assert.equal(w.calls.impl.length, 0);
});

test("tree changed after PASS: checks failing after the reviewer's fix end checks-failed, no reviewer, no implementer", async () => {
	const { w, loop } = reviewedWorld({
		fingerprint: async () => FP_B,
		onRunChecks: (t) => {
			t.checksResult = { status: "fail", commands: [{ cmd: "npm test", exit: 1, output: "boom" }] };
		},
	});
	await w.driver.drive(loop, loop.gen, "after-review");
	assert.equal(loop.outcome.status, "checks-failed");
	assert.equal(w.calls.checks, 1);
	assert.equal(w.calls.rev.length, 0, "no second reviewer after failing checks");
	assert.equal(w.calls.impl.length, 0, "the failure goes to the lead, not the implementer");
});

test("reviewer FAIL at round 1 escalates max-rounds without a followUp to the implementer", async () => {
	const w = makeWorld();
	w.makeTask("t1");
	w.makeTask("t-rev", { state: { output: "FAIL\na.ts:1 broken" } });
	const loop = openLoop(fields("t1"), w.now);
	loop.tierDecided = true;
	loop.phase = "reviewing";
	loop.revId = "t-rev";
	loop.treeFingerprint = FP_A;
	await w.driver.drive(loop, loop.gen, "after-review");
	assert.deepEqual([loop.outcome.status, loop.outcome.reason, loop.outcome.round], ["escalated", "max-rounds", 1]);
	assert.equal(w.calls.impl.length, 0);
});

test("tree changed with the second reviewer already running escalates tree-changed (unknown fingerprint)", async () => {
	const w2 = makeWorld({ fingerprint: async () => "unknown" });
	w2.makeTask("t1");
	w2.makeTask("t-rev", { state: { output: "PASS\na.ts:1 evidence" } });
	const loop2 = openLoop(fields("t1"), w2.now);
	loop2.tierDecided = true;
	loop2.phase = "reviewing";
	loop2.revId = "t-rev";
	loop2.treeFingerprint = FP_A;
	loop2.recheckOf = "openai/first-model";
	await w2.driver.drive(loop2, loop2.gen, "after-review");
	assert.deepEqual([loop2.outcome.status, loop2.outcome.reason], ["escalated", "tree-changed"]);
	assert.equal(w2.calls.rev.length, 0, "no further reviewer is sent");
});

test("invalid verdict: one format retry, then invalid-verdict escalation", async () => {
	const w = makeWorld({ revOutputs: ["still not a verdict"] });
	w.makeTask("t1");
	w.makeTask("t-rev", { state: { output: "no verdict here" } });
	const loop = openLoop(fields("t1"), w.now);
	loop.tierDecided = true;
	loop.phase = "reviewing";
	loop.revId = "t-rev";
	await w.driver.drive(loop, loop.gen, "after-review");
	assert.equal(loop.verdictRetryUsed, true);
	assert.equal(w.calls.rev.length, 1, "exactly one retry is sent");
	assert.match(w.calls.rev[0], /did not start with PASS or FAIL/);
	assert.deepEqual([loop.outcome.status, loop.outcome.reason], ["escalated", "invalid-verdict"]);
});

for (const choice of ["pass_no_evidence", "fail"]) {
	test(`F3: an agy fixer unable to answer the Jev ${choice} retry finalizes`, async () => {
		const sends = [];
		const { w, loop } = reviewedWorld({ jevChoices: [choice], sendReviewer({ prompt }) { sends.push(prompt); return false; } });
		w.tasks.get(loop.revId).state.model = "agy/gemini-4-neon-xhigh";
		loop.panelStage = "fixing";
		loop.recheckFix = { findings: "[막음] a.ts:1 crash", fresh: true };
		await w.driver.drive(loop, loop.gen, "after-review");
		assert.equal(sends.length, 1);
		assert.equal(loop.phase, "done");
		assert.equal(loop.outcome.reason, "invalid-verdict");
	});
}

test("Jev fail on a PASS verdict counts as invalid and takes the retry path", async () => {
	const w = makeWorld({ jevChoices: ["fail", "pass_with_evidence"], revOutputs: ["PASS\na.ts:9 evidence"] });
	w.makeTask("t1");
	w.makeTask("t-rev", { state: { output: "PASS\na.ts:1 evidence" } });
	const loop = openLoop(fields("t1"), w.now);
	loop.tierDecided = true;
	loop.phase = "reviewing";
	loop.revId = "t-rev";
	loop.treeFingerprint = FP_A; // the fake fingerprint returns FP_A: the tree did not move
	await w.driver.drive(loop, loop.gen, "after-review");
	assert.equal(loop.verdictRetryUsed, true);
	assert.match(w.calls.rev[0], /did not start with PASS or FAIL/);
	assert.equal(loop.outcome.status, "pass", "the retried PASS with Jev evidence passes");
});

test("intervene: a batched loop waiting its turn stores the (remapped) prompt and aborts checks + reviewer", async () => {
	const repoRoot = process.platform === "win32" ? "C:/repo" : "/repo";
	const wtPath = process.platform === "win32" ? "C:/wt/t1" : "/wt/t1";
	const w = makeWorld();
	w.driver.installController();
	assert.equal(typeof getAutoReviewState().controller.intervene, "function", "installController wires the shared controller");
	w.makeTask("t1");
	w.makeTask("t2");
	w.makeTask("t-rev", { state: { status: "running" } });
	const revSess = w.makeSession("t-rev");
	const first = openLoop(fields("t2"), w.now);
	const loop = openLoop({ ...fields("t1"), worktree: { repoRoot, path: wtPath, branch: "b", base: "x", cwd: wtPath } }, w.now);
	loop.revId = "t-rev";
	groupBatch([first, loop]);
	const batch = getAutoReviewState().batches.get(loop.batchId);
	batch.activeImplId = "t2";
	batch.barrierLifted = true;
	first.batchArrived = true;

	assert.equal(w.driver.intervene("t1", `look at ${repoRoot}/a.ts again`), true);
	assert.equal(w.calls.impl.length, 0, "not its turn: nothing is sent to the implementer yet");
	assert.equal(loop.phase, "waiting-batch");
	assert.match(loop.intervenedPrompt, new RegExp(wtPath.replace(/\//g, "[/\\\\]")), "the prompt is remapped into the worktree");
	assert.ok(!loop.intervenedPrompt.includes(`${repoRoot}/a.ts`), "the shared-tree path is gone");
	assert.deepEqual(w.calls.abortChecks, ["t1"], "running checks are aborted");
	assert.equal(revSess.aborted, 1, "the hidden reviewer run is aborted");

	// Finishing the active member releases the batch turn to this loop.
	await w.lifecycle.finalize(first, { status: "blocked", round: 1 });
	await flush();
	assert.equal(w.calls.impl.length, 1, "the stored prompt is sent once its turn comes");
	assert.equal(w.calls.impl[0], loop.leadAdditions[0]);
});

test("resumeAdopted: finalizing loops resume finalization to done", async () => {
	const w = makeWorld();
	w.makeTask("t1");
	const loop = openLoop(fields("t1"), w.now);
	loop.gen += 1;
	loop.phase = "finalizing";
	loop.finalizing = { outcome: { status: "blocked", round: 1 }, retryCount: 0, retryPending: false };
	await w.driver.resumeAdopted(loop);
	assert.equal(loop.phase, "done");
});

test("resumeAdopted: checks loops continue through review to PASS", async () => {
	const w = makeWorld();
	w.makeTask("t1");
	w.makeTask("t-rev");
	const loop = openLoop(fields("t1"), w.now);
	loop.tierDecided = true;
	loop.checksOnly = { files: 1, lines: 10, endFingerprint: FP_A }; // persisted by a pre-reload driver
	loop.phase = "checks";
	loop.revId = "t-rev";
	await w.driver.resumeAdopted(loop);
	assert.equal(w.calls.rev.length, 1, "a fresh review stage starts");
	assert.equal(loop.outcome.status, "pass");
	assert.equal(loop.phase, "done");
});

test("resumeAdopted: reviewing loops handle the finished review without resending it", async () => {
	const w = makeWorld();
	w.makeTask("t1");
	w.makeTask("t-rev", { state: { output: "PASS\na.ts:1 evidence" } });
	const loop = openLoop(fields("t1"), w.now);
	loop.tierDecided = true;
	loop.phase = "reviewing";
	loop.revId = "t-rev";
	loop.treeFingerprint = FP_A;
	await w.driver.resumeAdopted(loop);
	assert.equal(w.calls.rev.length, 0, "the running review is adopted, not restarted");
	assert.equal(loop.outcome.status, "pass");
});

test("resumeAdopted: waiting-batch loops take their turn, then review", async () => {
	const w = makeWorld();
	w.makeTask("t1");
	w.makeTask("t2");
	w.makeTask("t-rev");
	const doneFirst = openLoop(fields("t2"), w.now);
	const loop = openLoop(fields("t1"), w.now);
	groupBatch([doneFirst, loop]);
	doneFirst.phase = "done";
	loop.tierDecided = true;
	loop.phase = "waiting-batch";
	loop.batchArrived = true;
	loop.revId = "t-rev";
	loop.treeFingerprint = FP_A;
	await w.driver.resumeAdopted(loop);
	// Proceeding past the batch wait at all proves the turn was taken; finalization
	// releases it again, so activeImplId is clear by the time resumeAdopted returns.
	assert.equal(w.calls.rev.length, 1);
	assert.equal(loop.outcome.status, "pass");
});

test("resumeAdopted: a waiting-batch loop with a stored intervention sends it first", async () => {
	const w = makeWorld();
	w.makeTask("t1");
	w.makeTask("t2");
	const doneFirst = openLoop(fields("t2"), w.now);
	const loop = openLoop(fields("t1"), w.now);
	groupBatch([doneFirst, loop]);
	doneFirst.phase = "done";
	loop.phase = "waiting-batch";
	loop.batchArrived = true;
	loop.intervenedPrompt = "lead says redo it";
	await w.driver.resumeAdopted(loop);
	assert.deepEqual(w.calls.impl, ["lead says redo it"]);
	assert.equal(loop.intervenedPrompt, undefined, "the stored prompt is consumed");
});
