// End review, task side (design docs/specs/2026-12-09-end-review-design.md §4.2, §4.4 first bullet, §5 task rows):
// a backend/frontend task that changed a repository marks it pending, a later reviewer PASS clears it.
// Every scenario drives the real xiegentTask factory, the registered task/task_cancel tools and real git repos in
// temp folders; the agy row drives runAgyWriteTask. The marks are read back through the shared state module.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { AUTO_REVIEW_STATE_KEY } from "../extensions/xiegent-task/auto-review.ts";
import { runControlledGit } from "../extensions/xiegent-task/agy-acceptance.ts";
import { computeAgyWriteKey } from "../extensions/xiegent-task/agy-write-policy.ts";
import { resolveAgyBin } from "../extensions/xiegent-task/agy-child.ts";
import { runAgyWriteTask } from "../extensions/xiegent-task/agy-write-task.ts";
import { registerChildGuards } from "../extensions/xiegent-task/child-guards.ts";
import { createChildState } from "../extensions/xiegent-task/child-run.ts";
import { blockingPending, endReviewStore, pendingFor, resetEndReviewStore, resolveRepo, taskInfoFor } from "../extensions/shared/end-review-state.ts";
import { makeFakeAgyWrite } from "./fake-agy-write.mjs";
import { tmpDir } from "./tmp.mjs";

process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
const git = (cwd, ...args) =>
	execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const tmpRoot = tmpDir("xg-endreview-task-");
const stubRoot = path.join(tmpRoot, "stubs");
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
	JSON.stringify({ agents: { backend: { model: "p/m" }, frontend: { model: "p/m" }, reviewer: { model: "p/m" } }, retries: 0, parallelGuard: false, splitGuard: false }),
);
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.XIEGENT_BRIEF_GUARD ??= "off";
process.env.XIEGENT_DIFFICULTY = "off";
process.env.XIEGENT_AUTO_REVIEW = "off"; // the per-task loop is not under test: end review must work without it
// tests/hermetic-env.mjs defaults end review to off; every test here needs it on. Each test file is its own process, so restoring at exit is enough.
const endReviewBefore = process.env.XIEGENT_END_REVIEW;
process.env.XIEGENT_END_REVIEW = "on";
process.on("exit", () => {
	if (endReviewBefore === undefined) delete process.env.XIEGENT_END_REVIEW;
	else process.env.XIEGENT_END_REVIEW = endReviewBefore;
});
delete process.env.PI_TASK_DEPTH;
delete process.env.XIEGENT_TASK_RESUME;

const indexHref = pathToFileURL(path.join(stubRoot, "extensions", "xiegent-task", "index.ts")).href;
let copySeq = 0;
let repoSeq = 0;

function resetGlobals() {
	delete globalThis[Symbol.for("xiegent.task.handoff")];
	delete globalThis[Symbol.for("xiegent-task.owner")];
	delete globalThis[AUTO_REVIEW_STATE_KEY];
	delete globalThis[Symbol.for("xiegent.checks.v1")];
	delete globalThis[Symbol.for("xiegent.task-slots.v1")];
	resetEndReviewStore();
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
		clearTimer: (h) => timers.delete(h),
		async advance(ms) {
			const target = current + ms;
			for (;;) {
				await settleMicrotasks();
				let earliest = null;
				for (const t of timers.values()) if (t.at <= target && (!earliest || t.at < earliest.at)) earliest = t;
				if (!earliest) break;
				timers.delete(earliest.id);
				if (earliest.at > current) current = earliest.at;
				earliest.fn();
				await settleMicrotasks();
			}
			current = target;
			await settleMicrotasks();
		},
	};
}
async function settleMicrotasks() {
	for (let i = 0; i < 30; i++) await Promise.resolve();
	await new Promise((r) => setImmediate(r));
}
async function until(cond, what, ms = 8000) {
	const end = Date.now() + ms;
	for (;;) {
		if (await cond()) return;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

const assistantMsg = (text) => ({
	role: "assistant",
	content: [{ type: "text", text }],
	stopReason: "stop",
	provider: "p",
	model: "m",
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
});
const mockStream = () => {
	const em = new EventEmitter();
	em.setEncoding = () => {};
	em.push = (chunk) => { if (chunk !== null) queueMicrotask(() => em.emit("data", String(chunk))); else queueMicrotask(() => em.emit("end")); };
	em.end = () => queueMicrotask(() => em.emit("end"));
	return em;
};
/** A fake `pi --mode rpc` child: `onPrompt({ message, cwd, rec })` decides what each prompt does. */
function createFakeSpawn(onPrompt) {
	let pid = 70_000;
	const spawnFn = (command, args, spawnOpts) => {
		const systemAt = args.indexOf("--append-system-prompt");
		const systemText = systemAt === -1 ? "" : fs.readFileSync(args[systemAt + 1], "utf8");
		const proc = new EventEmitter();
		proc.pid = ++pid;
		proc.exitCode = null;
		const stdout = mockStream();
		const stderr = mockStream();
		const stdin = new EventEmitter();
		stdin.destroyed = false;
		const rec = {
			systemText,
			bashAllow: spawnOpts.env.PI_TASK_BASH_ALLOW,
			scopeLine: /^Reviewed change snapshot: [0-9a-f]{64}$/m.exec(systemText)?.[0],
			tools: args[args.indexOf("--tools") + 1]?.split(",") ?? [],
			emitLine: (obj) => { if (proc.exitCode === null) stdout.push(`${JSON.stringify(obj)}\n`); },
			emitToolCall: (name, args) => {
				rec.emitLine({ type: "message_end", message: { ...assistantMsg(""), content: [{ type: "toolCall", id: "c1", name, arguments: args }], stopReason: "toolUse" } });
			},
			emitTextAndSettle: (text) => {
				rec.emitLine({ type: "turn_start" });
				rec.emitLine({ type: "message_end", message: assistantMsg(text) });
				rec.emitLine({ type: "agent_end" });
				rec.emitLine({ type: "agent_settled" });
			},
			exitNow: (code = 0) => {
				if (proc.exitCode !== null) return;
				proc.exitCode = code;
				stdout.end();
				stderr.end();
				queueMicrotask(() => { proc.emit("exit", code); proc.emit("close", code); });
			},
		};
		proc.kill = (sig = "SIGTERM") => { rec.exitNow(sig === "SIGKILL" ? 137 : 143); return true; };
		let buf = "";
		stdin.write = (chunk) => {
			buf += String(chunk);
			let nl;
			while ((nl = buf.indexOf("\n")) !== -1) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				let msg;
				try { msg = JSON.parse(line); } catch { continue; }
				if (msg.type === "prompt") void onPrompt({ message: String(msg.message ?? ""), cwd: spawnOpts.cwd, rec });
			}
			return true;
		};
		stdin.end = () => rec.exitNow(0);
		proc.stdin = stdin;
		proc.stdout = stdout;
		proc.stderr = stderr;
		return proc;
	};
	return { spawnFn };
}

async function createInstance(clock, spawnFn, opts = {}) {
	const { default: factory } = await import(`${indexHref}?copy=${++copySeq}`);
	const handlers = {};
	const tools = {};
	const sent = [];
	const deps = {
		sessionRoot: path.join(tmpRoot, `sessions-${copySeq}`),
		codegraphOpts: { pathDirs: [], log: () => {} },
		runGitSummary: async () => "## main\n",
		gitStatus: async () => "## main\n",
		classifyJev: async () => ({ answers: {} }),
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		spawnFn,
		...opts.deps,
	};
	factory(
		{
			on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
			registerTool: (t) => (tools[t.name] = t),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: async (m) => sent.push(m),
		},
		deps,
	);
	const ctx = {
		hasUI: opts.hasUI ?? true,
		mode: "tui",
		ui: { notify: () => {}, setWidget: () => {} },
		cwd: opts.cwd ?? tmpRoot,
		modelRegistry: { findOfType: () => undefined, find: (provider, id) => ({ provider, id }), classify: async () => ({ answers: {}, stopReason: "stop" }) },
		sessionManager: { getSessionId: () => "1a2b3c4d-0000-4000-8000-000000000000" },
	};
	for (const h of handlers.session_start ?? []) await h({ reason: opts.startReason ?? "startup" }, ctx);
	return {
		tools,
		sent,
		ctx,
		shutdown: async (reason = "exit") => { for (const h of handlers.session_shutdown ?? []) await h({ reason }, ctx); },
	};
}

function makeUnbornRepo(objectFormat = "sha1") {
	const dir = path.join(tmpRoot, `repo-${++repoSeq}`);
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main", `--object-format=${objectFormat}`);
	return fs.realpathSync(dir);
}

function makeRepo() {
	const dir = makeUnbornRepo();
	fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
	git(dir, "add", "-A");
	git(dir, "commit", "-q", "-m", "init");
	return dir;
}

/** The fake child writes a unique line into README.md of its cwd when the prompt holds WRITE; HOLD keeps it running; the reviewer text follows VERDICT:. */
function reviewPass(rec) {
	return "PASS\nVerified README.md:1" + (rec.scopeLine ? "\n" + rec.scopeLine : "");
}
function childBehaviour(held = []) {
	let n = 0;
	return createFakeSpawn(({ message, cwd, rec }) => {
		// WRITE_TO:<file> writes there and reports a write call; CD_TO:<file> reports a bash call that names only the folder;
		// SILENT_TO:<file> writes there unreported (as another actor would).
		const to = /\b(WRITE|CD|SILENT)_TO:(\S+)/.exec(message);
		if (to) fs.appendFileSync(to[2], `change ${++n}\n`);
		if (to?.[1] === "WRITE") rec.emitToolCall("write", { path: to[2], content: "x" });
		else if (to?.[1] === "CD") rec.emitToolCall("bash", { command: `cd .. && cd ${path.basename(path.dirname(to[2]))} && echo change >> README.md` });
		else if (message.includes("WRITE")) fs.appendFileSync(path.join(cwd, "README.md"), `change ${++n}\n`);
		if (message.includes("HOLD")) { held.push(rec); return; }
		const verdict = /VERDICT:(PASS|FAIL|MAYBE)/.exec(message)?.[1];
		if (verdict === "PASS") rec.emitTextAndSettle(message.includes("OMIT_SCOPE") ? "PASS\nVerified README.md:1" : reviewPass(rec));
		else if (verdict === "FAIL") rec.emitTextAndSettle("FAIL\nREADME.md:1 is wrong");
		else if (verdict === "MAYBE") rec.emitTextAndSettle("It looks fine to me, no verdict line.");
		else rec.emitTextAndSettle("Done: finished\nVerified: ok\nOpen: none");
	});
}

async function startTask(inst, role, prompt, cwd, opts = {}) {
	const res = await inst.tools.task.execute("call", { description: `${role} job`, prompt, subagent_type: role, cwd, ...opts }, undefined, undefined, inst.ctx);
	return res.details.background[0];
}
const noteOf = (inst, id) => inst.sent.find((m) => m.content.includes(`<task-notification task_id="${id}"`))?.content;
async function finish(inst, clock, id) {
	await until(async () => { await clock.advance(600); return noteOf(inst, id) !== undefined; }, `completion notification of ${id}`);
	return noteOf(inst, id);
}
const repoOf = (cwd) => resolveRepo(cwd);
const pendingAt = (cwd) => pendingFor(repoOf(cwd));

test("devops work is refused while an end review is pending: a resume without a role, a batch that holds one, and a scheduled firing", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const { spawnFn } = childBehaviour();
	let spawned = 0;
	const inst = await createInstance(clock, (command, args, opts) => {
		spawned++;
		const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
		if (flag("--session-id")) {
			fs.mkdirSync(flag("--session-dir"), { recursive: true });
			fs.writeFileSync(path.join(flag("--session-dir"), `2026-01-01T00-00-00-000Z_${flag("--session-id")}.jsonl`), "{}\n");
		}
		return spawnFn(command, args, opts);
	});
	const [repo, other] = [makeRepo(), makeRepo()];
	const ids = {};
	for (const [name, role, cwd] of [["devops", "devops", repo], ["elsewhere", "devops", other], ["reviewer", "reviewer", repo]]) {
		ids[name] = await startTask(inst, role, "look VERDICT:PASS", cwd);
		await finish(inst, clock, ids[name]);
		await inst.tools.task_close.execute("c", { task_id: ids[name] });
	}
	const run = (params) => inst.tools.task.execute("call", params, undefined, undefined, inst.ctx);
	await run({ description: "later", prompt: "commit", subagent_type: "devops", cwd: repo, schedule: "+1h" });
	await finish(inst, clock, await startTask(inst, "backend", "WRITE part one", repo));
	assert.ok(pendingAt(repo));
	const before = spawned;
	const resume = (id) => ({ description: "go on", prompt: "commit", resume: id });
	await assert.rejects(run(resume(ids.devops)), /^Error: \[end-review\] .*has implementer changes with no final review/);
	await assert.rejects(run({ tasks: [{ description: "fresh", prompt: "look", subagent_type: "explore", cwd: other }, resume(ids.devops)] }), /\[end-review\]/);
	await clock.advance(3_600_000);
	assert.equal(spawned, before, "nothing started, in the batch and at the scheduled time neither");
	// A resumed reviewer in the same repository and a resumed devops task in a clean one still start.
	await run(resume(ids.reviewer));
	await run(resume(ids.elsewhere));
	await until(async () => { await clock.advance(600); return spawned === before + 2; }, "the two allowed resumes");
	await inst.shutdown();
});

test("a backend task that changed the repository marks it pending, two tasks record both ids, and the notification carries the end-review line", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const inst = await createInstance(clock, childBehaviour().spawnFn);
	const repo = makeRepo();
	const a = await startTask(inst, "backend", "WRITE part one", repo);
	const b = await startTask(inst, "frontend", "WRITE part two", repo);
	const noteA = await finish(inst, clock, a);
	await finish(inst, clock, b);
	const pending = pendingAt(repo);
	assert.deepEqual(pending?.taskIds.sort(), [a, b].sort());
	assert.match(noteA, new RegExp(`\\nend-review: pending for ${repo.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")} — when all implementation is done, run one reviewer with final_review: true over the whole diff before committing\\.\\n</task-notification>`));
	assert.deepEqual(taskInfoFor(a), { target: "agent:backend", cwd: repo }, "the gate can tell which task a task_send reaches");
	await inst.shutdown();
});

test("a task that changed nothing leaves no mark and no line (positive control: the same task with a change marks)", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const inst = await createInstance(clock, childBehaviour().spawnFn);
	const repo = makeRepo();
	const idle = await startTask(inst, "backend", "just look around", repo);
	const note = await finish(inst, clock, idle);
	assert.equal(pendingAt(repo), undefined);
	assert.doesNotMatch(note, /end-review:/);
	const changed = await startTask(inst, "backend", "WRITE something", repo);
	await finish(inst, clock, changed);
	assert.deepEqual(pendingAt(repo)?.taskIds, [changed]);
	await inst.shutdown();
});

test("an unreadable fingerprint with a known repository stays pending", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const inst = await createInstance(clock, childBehaviour().spawnFn, { deps: { computeTreeFingerprint: async () => "unknown" } });
	const repo = makeRepo();
	const id = await startTask(inst, "backend", "just look around", repo);
	await finish(inst, clock, id);
	assert.deepEqual(pendingAt(repo)?.taskIds, [id]);
	await inst.shutdown();
});

test("a task whose cwd is outside any repository makes no mark, and a later task in a repository still does", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const inst = await createInstance(clock, childBehaviour().spawnFn);
	const outside = path.join(tmpRoot, "not-a-repo");
	fs.mkdirSync(outside, { recursive: true });
	process.env.GIT_CEILING_DIRECTORIES = tmpRoot; // never find a repository above the temp folder
	try {
		const id = await startTask(inst, "backend", "WRITE in a plain folder", outside);
		const note = await finish(inst, clock, id);
		assert.doesNotMatch(note, /end-review:/);
		assert.equal(resolveRepo(outside), undefined);
		const repo = makeRepo();
		const second = await startTask(inst, "backend", "WRITE in a repository", repo);
		await finish(inst, clock, second);
		assert.deepEqual(pendingAt(repo)?.taskIds, [second]);
	} finally {
		delete process.env.GIT_CEILING_DIRECTORIES;
	}
	await inst.shutdown();
});

test("a cancelled task that already changed files marks the repository", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const held = [];
	const inst = await createInstance(clock, childBehaviour(held).spawnFn);
	const repo = makeRepo();
	const id = await startTask(inst, "backend", "WRITE then HOLD", repo);
	await until(() => held.length > 0, "the child to start");
	await inst.tools.task_cancel.execute("cancel", { task_id: id });
	await until(async () => { await clock.advance(600); return pendingAt(repo) !== undefined; }, "the cancelled task's mark");
	assert.deepEqual(pendingAt(repo).taskIds, [id]);
	await inst.shutdown();
});

test("an ordinary spec or plan PASS does not clear pending implementation review", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const inst = await createInstance(clock, childBehaviour().spawnFn);
	const cwd = makeRepo();
	const impl = await startTask(inst, "backend", "WRITE toy implementation", cwd);
	await finish(inst, clock, impl);
	for (const area of ["design specification", "test plan"]) {
		await clock.advance(1000);
		const id = await startTask(inst, "reviewer", `Review only the ${area}. VERDICT:PASS`, cwd);
		assert.match(await finish(inst, clock, id), /PASS/);
		assert.deepEqual(pendingAt(cwd)?.taskIds, [impl]);
	}
	await inst.shutdown();
});

const reviewerKey = ["AK", "IA", "A1".repeat(8)].join("");
const reviewerKeyMark = ["[", "REDACTED", ":aws-key]"].join("");
const reviewPrefix = "PASS\nVerified README.md:1\n";
const boundaryPrefix = reviewPrefix.padEnd(5980, ".") + " ";
for (const [name, output, expected] of [
	["short", reviewPrefix + reviewerKey, [reviewPrefix + reviewerKeyMark]],
	["across the 6000-char cap", boundaryPrefix + reviewerKey + " end", [boundaryPrefix + reviewerKeyMark + " "]],
	["empty", "", []],
]) {
	test(`reviewer Jev receives only redacted state (${name})`, async (t) => {
		resetGlobals();
		const clock = createFakeClock();
		const held = [];
		const { spawnFn } = childBehaviour(held);
		const first = await createInstance(clock, spawnFn);
		const id = await startTask(first, "reviewer", "Review HOLD", tmpRoot);
		await until(() => held.length > 0, "the reviewer to start");
		await first.shutdown("reload");
		t.after(() => held[0].exitNow());
		// Exercise the verdict boundary with raw output: the normal child parser already masks its reports.
		const handoffTask = globalThis[Symbol.for("xiegent.task.handoff")].tasks.find((task) => task.id === id);
		Object.assign(handoffTask.state, { output, status: "completed", endedAt: clock.now() });
		const states = [];
		const second = await createInstance(clock, spawnFn, { startReason: "reload", deps: {
			classifyJev: async (_registry, context) => { states.push(context.state); return { answers: {} }; },
		} });
		t.after(() => second.shutdown());
		await finish(second, clock, id);
		assert.equal(states.length, expected.length);
		assert.ok(states.every((state, i) => state === expected[i]), "Jev must receive the masked state, cut only after masking");
	});
}

test("a reviewer PASS that started after the change clears the mark; FAIL, a missing verdict and an earlier start do not; a new task marks again", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const held = [];
	const inst = await createInstance(clock, childBehaviour(held).spawnFn);
	const repo = makeRepo();
	const impl = await startTask(inst, "backend", "WRITE feature", repo);
	await finish(inst, clock, impl);
	assert.ok(pendingAt(repo));

	for (const verdict of ["FAIL", "MAYBE"]) {
		await clock.advance(1000);
		const r = await startTask(inst, "reviewer", "review the whole diff VERDICT:" + verdict, repo, { final_review: true });
		await finish(inst, clock, r);
		assert.ok(pendingAt(repo), `${verdict} keeps the mark`);
	}

	// A reviewer that started before the last implementer finished does not count, even with PASS.
	await clock.advance(1000);
	const early = await startTask(inst, "reviewer", "review early HOLD", repo, { final_review: true });
	await until(() => held.length > 0, "the early reviewer to start");
	await clock.advance(1000);
	const late = await startTask(inst, "backend", "WRITE late change", repo);
	await finish(inst, clock, late);
	assert.deepEqual(pendingAt(repo).taskIds.sort(), [impl, late].sort());
	await clock.advance(1000);
	held[0].emitTextAndSettle(reviewPass(held[0]));
	await finish(inst, clock, early);
	assert.deepEqual(pendingAt(repo)?.taskIds.sort(), [impl, late].sort(), "the early reviewer's PASS left the mark");
	await clock.advance(1000);
	const stale = await startTask(inst, "reviewer", "review again VERDICT:PASS", repo, { final_review: true });
	await finish(inst, clock, stale);
	assert.equal(pendingAt(repo), undefined, "a PASS started after the last change clears it");

	await clock.advance(1000);
	const again = await startTask(inst, "backend", "WRITE after the review", repo);
	await finish(inst, clock, again);
	assert.deepEqual(pendingAt(repo)?.taskIds, [again], "a new implementer after the PASS marks again, with only its own id");
	await inst.shutdown();
});

test("a worktree implementer marks its worktree only; a PASS from the unmarked main checkout clears it; /reload keeps it", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const first = await createInstance(clock, childBehaviour().spawnFn);
	const repo = makeRepo();
	const wt = path.join(tmpRoot, `wt-${repoSeq}`);
	git(repo, "worktree", "add", "-q", "-b", "side", wt);
	const impl = await startTask(first, "backend", "WRITE in the worktree", wt);
	await finish(first, clock, impl);
	assert.deepEqual(pendingAt(wt)?.taskIds, [impl], "the worktree that changed holds the mark");
	assert.equal(pendingAt(repo), undefined, "the main checkout has no mark of its own");
	assert.equal(blockingPending(repoOf(repo)), pendingAt(wt), "a merge in the main checkout still answers to it");

	// /reload: a new factory instance in the same process; the mark lives on globalThis.
	await first.shutdown();
	const second = await createInstance(clock, childBehaviour().spawnFn);
	assert.deepEqual(pendingAt(wt)?.taskIds, [impl], "the mark survives the reload");
	await clock.advance(1000);
	const reviewer = await startTask(second, "reviewer", "review everything VERDICT:PASS", repo, { final_review: true });
	await finish(second, clock, reviewer);
	assert.equal(pendingAt(wt), undefined, "a PASS in the main checkout clears the worktree's mark");
	await second.shutdown();
});

function makeWorktrees() {
	const a = makeRepo();
	const b = path.join(tmpRoot, `wtb-${repoSeq}`);
	git(a, "worktree", "add", "-q", "-b", `side-${repoSeq}`, b);
	return [a, fs.realpathSync(b)];
}

test("a child in worktree A that writes into worktree B by an absolute path marks B; an unreported change in B does not", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const inst = await createInstance(clock, childBehaviour().spawnFn);
	const [a, b] = makeWorktrees();
	const silent = await startTask(inst, "backend", `SILENT_TO:${path.join(b, "README.md")}`, a);
	await finish(inst, clock, silent);
	assert.equal(pendingAt(b), undefined, "B changed, but no call of the child named it");
	assert.equal(pendingAt(a), undefined, "A did not change");
	const writer = await startTask(inst, "backend", `WRITE_TO:${path.join(b, "README.md")}`, a);
	const note = await finish(inst, clock, writer);
	assert.deepEqual(pendingAt(b)?.taskIds, [writer]);
	assert.equal(pendingAt(a), undefined, "A, its cwd, did not change");
	assert.match(note, new RegExp(`end-review: pending for ${b.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")} `));
	const walker = await startTask(inst, "backend", `CD_TO:${path.join(b, "README.md")}`, a);
	await finish(inst, clock, walker);
	assert.deepEqual(pendingAt(b)?.taskIds, [writer, walker], "`cd .. && cd <folder>` names B too");
	await inst.shutdown();
});

test("one final review in the worktree that collects another one's changes settles both; a commit there waits for it", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const held = [];
	const inst = await createInstance(clock, childBehaviour(held).spawnFn);
	const [a, b] = makeWorktrees();
	const collect = () => fs.copyFileSync(path.join(b, "README.md"), path.join(a, "README.md"));
	const holdsBack = () => blockingPending(repoOf(a), true);
	await finish(inst, clock, await startTask(inst, "backend", "WRITE in B", b));
	assert.deepEqual(pendingAt(b)?.paths, ["README.md"]);
	assert.equal(holdsBack(), undefined, "A holds nothing of B yet");
	collect();
	assert.equal(holdsBack(), pendingAt(b), "the collected change is unreviewed");

	await clock.advance(1000);
	const review = await startTask(inst, "reviewer", "review HOLD", a, { final_review: true });
	await until(() => held.length === 1, "the review starts");
	assert.equal(held[0].systemText.match(/^git diff --no-ext-diff /gm)?.length, 2, "it reads what A holds and what B holds");
	held[0].emitTextAndSettle(reviewPass(held[0]));
	assert.doesNotMatch(await finish(inst, clock, review), /still pending/);
	assert.equal(blockingPending(repoOf(a)), undefined, "one review settles both");

	await finish(inst, clock, await startTask(inst, "backend", "WRITE more in B", b));
	assert.ok(pendingAt(b));
	assert.equal(holdsBack(), undefined, "A still holds what the review passed");
	collect();
	assert.equal(holdsBack(), pendingAt(b), "the new change is not reviewed");

	// A change in A after the snapshot voids the review for A as well as for B.
	await clock.advance(1000);
	const late = await startTask(inst, "reviewer", "review HOLD", a, { final_review: true });
	await until(() => held.length === 2, "the second review starts");
	fs.appendFileSync(path.join(a, "README.md"), "lead edit\n");
	held[1].emitTextAndSettle(reviewPass(held[1]));
	assert.match(await finish(inst, clock, late), /end-review: still pending/);
	assert.equal(holdsBack(), pendingAt(b));
	await inst.shutdown();
});

test("a final review of worktree A stays valid when a child finishes in B, and is void when A changes", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const held = [];
	const inst = await createInstance(clock, childBehaviour(held).spawnFn);
	const [a, b] = makeWorktrees();
	await finish(inst, clock, await startTask(inst, "backend", "WRITE in A", a));
	await clock.advance(1000);
	const review = await startTask(inst, "reviewer", "Review A HOLD", a, { final_review: true });
	await until(() => held.length === 1, "the review of A starts");
	const inB = await startTask(inst, "backend", "WRITE in B", b);
	await finish(inst, clock, inB);
	assert.deepEqual(pendingAt(b)?.taskIds, [inB]);
	await clock.advance(1000);
	held[0].emitTextAndSettle(reviewPass(held[0]));
	assert.doesNotMatch(await finish(inst, clock, review), /still pending/);
	assert.equal(pendingAt(a), undefined, "A's mark is cleared");
	assert.deepEqual(pendingAt(b)?.taskIds, [inB], "B's mark stays");

	const inA = await startTask(inst, "backend", "WRITE in A again", a);
	await finish(inst, clock, inA);
	await clock.advance(1000);
	const again = await startTask(inst, "reviewer", "Review A HOLD", a, { final_review: true });
	await until(() => held.length === 2, "the second review of A starts");
	fs.appendFileSync(path.join(a, "README.md"), "lead edit\n");
	held[1].emitTextAndSettle(reviewPass(held[1]));
	assert.match(await finish(inst, clock, again), /end-review: still pending/);
	assert.deepEqual(pendingAt(a)?.taskIds, [inA], "a change in A after the snapshot keeps A's mark");
	await inst.shutdown();
});

test("a commit by another actor during the run makes no mark; the child's own edit plus that commit does", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const held = [];
	const inst = await createInstance(clock, childBehaviour(held).spawnFn);
	const repo = makeRepo();
	const commitOther = (name) => {
		fs.writeFileSync(path.join(repo, name), "other\n");
		git(repo, "add", name);
		git(repo, "commit", "-q", "-m", name);
	};
	const idle = await startTask(inst, "backend", "look around HOLD", repo);
	await until(() => held.length === 1, "the idle child starts");
	commitOther("other.txt");
	held[0].emitTextAndSettle("Done: nothing\nVerified: ok\nOpen: none");
	assert.doesNotMatch(await finish(inst, clock, idle), /end-review:/);
	assert.equal(pendingAt(repo), undefined);
	const editing = await startTask(inst, "backend", "WRITE then HOLD", repo);
	await until(() => held.length === 2, "the editing child starts");
	commitOther("other2.txt");
	held[1].emitTextAndSettle("Done: finished\nVerified: ok\nOpen: none");
	await finish(inst, clock, editing);
	assert.deepEqual(pendingAt(repo)?.taskIds, [editing]);

	// The child's own edit stays the child's when somebody commits it during the run.
	resetEndReviewStore();
	const committed = await startTask(inst, "backend", `WRITE_TO:${path.join(repo, "README.md")} HOLD`, repo);
	await until(() => held.length === 3, "the third child starts");
	git(repo, "commit", "-q", "-am", "takes the child's edit along");
	held[2].emitTextAndSettle("Done: finished\nVerified: ok\nOpen: none");
	await finish(inst, clock, committed);
	assert.deepEqual(pendingAt(repo)?.taskIds, [committed]);
	await inst.shutdown();
});

test("a mark kept in the old shape across /reload still blocks a commit and a final review clears it", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const inst = await createInstance(clock, childBehaviour().spawnFn);
	const [a, b] = makeWorktrees();
	const repo = repoOf(a);
	const old = { since: clock.now(), taskIds: ["t1"], agyRefs: [], worktreeRoots: [b], label: b };
	endReviewStore().pending.set(repo.key, old);
	assert.equal(blockingPending(repo, true), old, "a commit in A answers to it");
	await clock.advance(1000);
	const review = await startTask(inst, "reviewer", "review VERDICT:PASS", a, { final_review: true });
	assert.doesNotMatch(await finish(inst, clock, review), /still pending|nothing to clear/);
	assert.equal(blockingPending(repo), undefined);
	await inst.shutdown();
});

test("final review is explicit, read-only, and needs an attested unchanged scope", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const held = [];
	const inst = await createInstance(clock, childBehaviour(held).spawnFn);
	const repo = makeRepo();
	const impl = await startTask(inst, "backend", "WRITE feature", repo);
	await finish(inst, clock, impl);

	await assert.rejects(startTask(inst, "reviewer", "review part", repo, { final_review: true, files: ["README.md"] }), /whole repository change/);
	await assert.rejects(startTask(inst, "planner", "write a plan", repo, { final_review: true }), /one fresh reviewer/);
	for (const review_mode of ["spec", "plan"]) await assert.rejects(startTask(inst, "reviewer", "review the spec", repo, { final_review: true, review_mode }), /set review_mode to change/);
	await clock.advance(1000);
	const unconfirmed = await startTask(inst, "reviewer", "OMIT_SCOPE VERDICT:PASS", repo, { final_review: true });
	assert.match(await finish(inst, clock, unconfirmed), /end-review: still pending/);
	assert.ok(pendingAt(repo));

	const reviewing = await startTask(inst, "reviewer", "Review the whole change HOLD", repo, { final_review: true });
	await until(() => held.length === 1, "final review starts");
	assert.ok(held[0].scopeLine, "snapshot evidence comes from the harness, not the brief");
	assert.match(held[0].systemText, /<change_review>/);
	assert.doesNotMatch(held[0].systemText, /<(spec|plan)_review>/, "final_review implies change even without review_mode");
	assert.ok(held[0].tools.includes("bash"));
	assert.ok(!held[0].tools.includes("edit") && !held[0].tools.includes("write"));
	// Alter the staging state without adding to the worktree; it must also be pinned.
	git(repo, "add", "--", "README.md");
	held[0].emitTextAndSettle(reviewPass(held[0]));
	assert.match(await finish(inst, clock, reviewing), /end-review: still pending/);
	assert.deepEqual(pendingAt(repo)?.taskIds, [impl]);

	const fresh = await startTask(inst, "reviewer", "review updated changes VERDICT:PASS", repo, { final_review: true });
	await finish(inst, clock, fresh);
	assert.equal(pendingAt(repo), undefined);
	await inst.shutdown();
});

for (const format of ["sha1", "sha256"]) {
	test(`a final review covers all first-commit files and allows the commit (${format})`, async (t) => {
		resetGlobals();
		const clock = createFakeClock();
		const held = [];
		const inst = await createInstance(clock, childBehaviour(held).spawnFn);
		t.after(() => inst.shutdown());
		const cwd = makeUnbornRepo(format);
		fs.writeFileSync(path.join(cwd, "first.txt"), "staged\n");
		git(cwd, "add", "first.txt");
		await finish(inst, clock, await startTask(inst, "backend", "look without editing", cwd));
		assert.equal(pendingAt(cwd), undefined, "an unchanged unborn worktree does not mark");
		const impl = await startTask(inst, "backend", "WRITE a new README", cwd);
		const note = await finish(inst, clock, impl);
		assert.equal(note.match(/end-review: pending/g)?.length, 1);
		assert.deepEqual(pendingAt(cwd)?.paths, ["README.md"]);
		assert.deepEqual(blockingPending(repoOf(cwd), true)?.taskIds, [impl]);

		await clock.advance(1000);
		const review = await startTask(inst, "reviewer", "review HOLD", cwd, { final_review: true });
		await until(() => held.length === 1, "the final review starts");
		const rec = held[0];
		const ranges = rec.systemText.match(/^git diff --no-ext-diff --no-textconv .+$/gm) ?? [];
		assert.equal(ranges.length, 2, "working and staged changes are both pinned");
		const emptyTree = git(cwd, "hash-object", "-t", "tree", "--stdin");
		assert.ok(rec.bashAllow?.split(",").includes("git diff"));
		const handlers = [];
		registerChildGuards({ on: (event, fn) => { if (event === "tool_call") handlers.push(fn); } }, { PI_TASK_BASH_ALLOW: rec.bashAllow });
		const files = [];
		for (const command of ranges) {
			for (const handler of handlers) {
				assert.equal((await handler({ toolName: "bash", toolCallId: "diff", input: { command } }, { cwd }))?.block, undefined, command);
			}
			const args = command.split(" ").slice(1);
			assert.equal(args[3], emptyTree);
			files.push(git(cwd, ...args, "--name-only").split("\n"));
		}
		assert.deepEqual(files, [["README.md", "first.txt"], ["first.txt"]]);
		rec.emitTextAndSettle(reviewPass(rec));
		assert.doesNotMatch(await finish(inst, clock, review), /still pending/);
		assert.equal(blockingPending(repoOf(cwd), true), undefined, "the first commit is no longer gated");
		git(cwd, "add", "README.md");
		git(cwd, "commit", "-qm", "first");
	});
}

for (const change of ["file edit", "first commit"]) {
	test(`a ${change} after an unborn snapshot leaves the mark pending`, async (t) => {
		resetGlobals();
		const clock = createFakeClock();
		const held = [];
		const inst = await createInstance(clock, childBehaviour(held).spawnFn);
		t.after(() => inst.shutdown());
		const cwd = makeUnbornRepo();
		const impl = await startTask(inst, "backend", "WRITE a new README", cwd);
		await finish(inst, clock, impl);
		git(cwd, "add", "README.md");
		await clock.advance(1000);
		const review = await startTask(inst, "reviewer", "review HOLD", cwd, { final_review: true });
		await until(() => held.length === 1, "the final review starts");
		// The first commit leaves both the staged and working trees exactly as reviewed.
		if (change === "first commit") git(cwd, "commit", "-qm", "first");
		else fs.appendFileSync(path.join(cwd, "README.md"), "unreviewed edit\n");
		held[0].emitTextAndSettle(reviewPass(held[0]));
		assert.match(await finish(inst, clock, review), /end-review: still pending/);
		assert.deepEqual(blockingPending(repoOf(cwd), true)?.taskIds, [impl]);
	});
}

test("broken branch refs and invalid HEAD targets still prevent final review", async (t) => {
	resetGlobals();
	const clock = createFakeClock();
	const inst = await createInstance(clock, childBehaviour().spawnFn);
	t.after(() => inst.shutdown());
	const cwd = makeUnbornRepo();
	const impl = await startTask(inst, "backend", "WRITE a new README", cwd);
	await finish(inst, clock, impl);
	await clock.advance(1000);
	const review = () => startTask(inst, "reviewer", "review VERDICT:PASS", cwd, { final_review: true });
	const expected = /final_review snapshot could not be read: worktree HEAD could not be resolved/;
	const ref = path.join(cwd, ".git", "refs", "heads", "main");
	const head = path.join(cwd, ".git", "HEAD");
	git(cwd, "add", "README.md");
	const nonCommit = git(cwd, "write-tree");
	for (const [name, value] of [["missing object", "1".repeat(40)], ["non-commit object", nonCommit], ["malformed ref", "broken"], ["dangling symref", "ref: refs/heads/other"]]) {
		fs.writeFileSync(ref, `${value}\n`);
		await assert.rejects(review(), expected, name);
	}
	fs.unlinkSync(ref);
	fs.writeFileSync(head, "ref: refs/heads/invalid..branch\n");
	await assert.rejects(review(), expected, "invalid branch name");
	assert.deepEqual(blockingPending(repoOf(cwd), true)?.taskIds, [impl]);
});

test("a backend task started before /reload and finished after it marks the repository", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const held = [];
	const behaviour = childBehaviour(held);
	const first = await createInstance(clock, behaviour.spawnFn);
	const repo = makeRepo();
	const id = await startTask(first, "backend", "WRITE then HOLD", repo);
	await until(() => held.length > 0, "the child to start");
	// /reload: the retiring instance hands the running task to the next one, which settles it.
	await first.shutdown("reload");
	const second = await createInstance(clock, behaviour.spawnFn, { startReason: "reload" });
	assert.equal(pendingAt(repo), undefined, "nothing is marked while the task runs");
	held[0].emitTextAndSettle("Done: finished\nVerified: ok\nOpen: none");
	await finish(second, clock, id);
	assert.deepEqual(pendingAt(repo)?.taskIds, [id], "the adopting instance marks the change made before the reload");
	await second.shutdown();
});

test("XIEGENT_END_REVIEW=off records nothing; print mode records nothing", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const repo = makeRepo();
	process.env.XIEGENT_END_REVIEW = "off";
	try {
		const inst = await createInstance(clock, childBehaviour().spawnFn);
		const id = await startTask(inst, "backend", "WRITE while off", repo);
		const note = await finish(inst, clock, id);
		assert.doesNotMatch(note, /end-review:/);
		assert.equal(pendingAt(repo), undefined);
		await inst.shutdown();
	} finally {
		process.env.XIEGENT_END_REVIEW = "on";
	}
	// Print mode: the call waits for the child; the session is not a lead session, so no mark.
	const printInst = await createInstance(clock, childBehaviour().spawnFn, { hasUI: false });
	await printInst.tools.task.execute("call", { description: "print job", prompt: "WRITE in print mode", subagent_type: "backend", cwd: repo }, undefined, undefined, printInst.ctx);
	assert.equal(pendingAt(repo), undefined);
	// Positive control: the same call in a UI session marks.
	const uiInst = await createInstance(clock, childBehaviour().spawnFn);
	const id = await startTask(uiInst, "backend", "WRITE in a ui session", repo);
	await finish(uiInst, clock, id);
	assert.deepEqual(pendingAt(repo)?.taskIds, [id]);
	await printInst.shutdown();
	await uiInst.shutdown();
});

function agyFixture(taskId) {
	const base = tmpDir("xg-endreview-agy-");
	const source = path.join(base, "src");
	fs.mkdirSync(source);
	git(source, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(source, "a.txt"), "old\n");
	fs.writeFileSync(path.join(source, "b.txt"), "keep\n");
	git(source, "add", "-A");
	git(source, "commit", "-q", "-m", "base");
	const fake = makeFakeAgyWrite(path.join(base, "fake"));
	const spec = { label: "write", target: "agent:backend", prompt: "edit a.txt", model: "agy/gemini-4-neon-medium", cwd: source, timeoutMs: 15_001 };
	const deps = { pluginDir: path.join(base, "plugin"), platform: () => ({ os: process.platform, arch: process.arch, build: "123" }), runVersion: () => "1.5.21" };
	fs.mkdirSync(path.join(deps.pluginDir, "hooks"), { recursive: true });
	fs.writeFileSync(path.join(deps.pluginDir, "hooks.json"), "{}");
	const baseEnv = { ...process.env, XIEGENT_AGY_BIN: fake.bin };
	const key = computeAgyWriteKey({ ...deps, resolveBin: () => resolveAgyBin({ env: baseEnv }) });
	const run = () =>
		runAgyWriteTask(spec, createChildState(spec), 1, undefined, () => {}, { codegraphOpts: { baseEnv }, writePolicy: { deps, list: { version: 1, entries: [key] } } },
			{ source, files: ["a.txt"], taskId, root: path.join(base, "clones"), runGit: runControlledGit });
	return { source, fake, run };
}

test("an adopted agy change marks the source repository with its ref; a rejected adoption does not", async () => {
	resetGlobals();
	const ok = agyFixture("t7-a1");
	ok.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }], response: "edited a.txt" });
	const state = await ok.run();
	assert.equal(state.status, "completed", state.error);
	const pending = pendingFor(resolveRepo(ok.source));
	assert.deepEqual(pending?.taskIds, ["t7-a1"]);
	assert.deepEqual(pending?.agyRefs, ["refs/xiegent/agy/t7-a1"]);

	const bad = agyFixture("t8-a1");
	bad.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }, { write: { path: "b.txt", content: "changed\n" } }], response: "claims success" });
	assert.equal((await bad.run()).status, "error");
	assert.equal(pendingFor(resolveRepo(bad.source)), undefined, "nothing was adopted, so nothing is pending");
});
