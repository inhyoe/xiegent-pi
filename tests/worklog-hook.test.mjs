// R3 fallback worklog hook + R6.2 warning: real xiegent-memory factory (and
// the continue factory where the Scenario needs both), temp memory home and a
// real git repo as cwd. Entries are read back from the worklog month file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import continueFactory from "../extensions/xiegent-review/continue/index.ts";
import { CONTINUE_MARKER } from "../extensions/xiegent-review/continue/continue.ts";
import { FOLLOWUP_CLAIM_KEY } from "../extensions/shared/followup-claim.ts";
import { WAKE_STATE_KEY, registerWakeSource } from "../extensions/shared/wake-state.ts";
import { CONSENT_STATE_KEY } from "../extensions/xiegent-memory/consent.ts";
import { ensureRepo, projectId, waitForMemoryWrites } from "../extensions/xiegent-memory/store.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-worklog-hook-home-");
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const WORKLOG_LEDGER = Symbol.for("xiegent.worklog.v1");

const ENV_KEYS = ["PI_TASK_DEPTH", "PI_CODING_AGENT_DIR", "XIEGENT_WORKLOG", "XIEGENT_CONTINUE", "XIEGENT_MEMORY_CONSENT"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	delete globalThis[WORKLOG_LEDGER];
	delete globalThis[FOLLOWUP_CLAIM_KEY];
	delete globalThis[WAKE_STATE_KEY];
	delete globalThis[CONSENT_STATE_KEY];
	delete globalThis[Symbol.for("xiegent.memory")];
});

// ---------- branch helpers ----------
const user = (content) => ({ role: "user", content });
const asst = (text, toolCalls) =>
	toolCalls ? { role: "assistant", content: [{ type: "text", text }, ...toolCalls] } : { role: "assistant", content: text };
const T = (id, subject, status) => ({ id, subject, status });
let snapSeq = 0;
const snap = (tasks, opts = {}) => ({
	role: "toolResult",
	toolCallId: `tc${++snapSeq}`,
	toolName: "todo",
	content: [{ type: "text", text: opts.text ?? "ok" }],
	details: opts.details !== undefined ? opts.details : { action: "update", params: {}, tasks, nextId: 100 },
	isError: false,
});
const memWrite = (isError = false) => [
	asst("기록합니다.", [
		{ type: "toolCall", id: "mem1", name: "memory", arguments: { action: "add", scope: "project", target: "worklog", text: "- 요청: x" } },
	]),
	{ role: "toolResult", toolCallId: "mem1", toolName: "memory", content: [{ type: "text", text: "Saved" }], isError },
];
const doneBranch = (n, request = "기능을 만들어줘", extra = []) => {
	const tasks = Array.from({ length: n }, (_, i) => T(i + 1, `작업${i + 1}`, "pending"));
	const done = tasks.map((t) => ({ ...t, status: "completed" }));
	return [user(request), snap(tasks), snap(done), ...extra, asst("모두 끝났습니다.")];
};

/** `memory` called from a codemode script: only the record on the codemode result names it. */
const nestedMemWrite = (status = "ok", target = "worklog") => [
	asst("기록합니다.", [{ type: "toolCall", id: "cm1", name: "codemode", arguments: { code: "await tools.memory(...)" } }]),
	{
		role: "toolResult", toolCallId: "cm1", toolName: "codemode", content: [{ type: "text", text: "Script completed" }], isError: false,
		nestedCalls: { calls: [{ id: "cm1/1", name: "memory", status, arguments: { action: "add", scope: "project", target, text: "- 요청: x" } }], complete: true },
	},
];

// ---------- harness ----------
function setup(env = {}) {
	delete globalThis[WORKLOG_LEDGER];
	delete globalThis[FOLLOWUP_CLAIM_KEY];
	delete globalThis[WAKE_STATE_KEY];
	delete globalThis[CONSENT_STATE_KEY];
	delete globalThis[Symbol.for("xiegent.memory")];

	const home = path.join(tmpDir("xworklog-hook-"), "memory");
	fs.mkdirSync(home, { recursive: true });
	ensureRepo(home);
	const cwd = tmpDir("xworklog-hook-cwd-");
	execFileSync("git", ["init", "-q", cwd]);
	execFileSync("git", ["-C", cwd, "remote", "add", "origin", "https://github.com/Owner/Repo.git"]);

	const agentDir = tmpDir("xworklog-hook-agent-");
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = env.PI_TASK_DEPTH ?? "0";
	delete process.env.XIEGENT_MEMORY_CONSENT;
	if (env.XIEGENT_WORKLOG === undefined) delete process.env.XIEGENT_WORKLOG;
	else process.env.XIEGENT_WORKLOG = env.XIEGENT_WORKLOG;
	if (env.XIEGENT_CONTINUE === undefined) delete process.env.XIEGENT_CONTINUE;
	else process.env.XIEGENT_CONTINUE = env.XIEGENT_CONTINUE;

	let wakes = 0;
	registerWakeSource("task", () => wakes);
	registerWakeSource("bg", () => 0);

	const handlers = {};
	const sent = [];
	const notices = [];
	let leaf = "leaf-1";
	let leafFn = () => leaf;
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerTool: () => {},
		registerCommand: () => {},
		sendMessage: () => {},
		sendUserMessage: (m) => sent.push(m),
	};
	const repoId = projectId(cwd);
	const monthFile = () => {
		const now = new Date();
		const mm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
		return path.join(home, "projects", repoId, "worklog", `${mm}.md`);
	};
	const readLog = () => (fs.existsSync(monthFile()) ? fs.readFileSync(monthFile(), "utf8") : "");
	const autoCount = () => readLog().split("(자동 기록)").length - 1;

	async function settle(branch, { event = {} } = {}) {
		const ctx = {
			cwd,
			hasUI: true,
			ui: { notify: (text, type) => notices.push({ text, type }), confirm: async () => true },
			sessionManager: {
				getBranch: () => branch,
				getSessionId: () => "s1",
				getSessionFile: () => path.join(cwd, "session.jsonl"),
				...(leafFn ? { getLeafId: leafFn } : {}),
			},
		};
		// pi awaits agent_settled handlers one by one (runner emit loop).
		for (const h of handlers.agent_settled ?? []) await h(event, ctx);
	}
	const tick = () => new Promise((r) => setImmediate(r));
	// The worklog write's git is asynchronous since #122, so this wall-clock bound now runs while the write does
	// (a few seconds on a loaded Windows host); with synchronous git it could not expire mid-write.
	async function waitFor(pred, ms = 30_000) {
		const start = Date.now();
		while (!pred()) {
			if (Date.now() - start > ms) throw new Error(`waitFor timed out; log so far:\n${readLog()}`);
			await tick();
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.ok(await waitForMemoryWrites(ms), "worklog write completed");
		const rel = path.relative(home, monthFile()).split(path.sep).join("/");
		assert.equal(execFileSync("git", ["-C", home, "show", "HEAD:" + rel], { encoding: "utf8" }), readLog());
	}
	/** Negative assertions: give a would-be write ample time to land. */
	async function settleAndWait(branch, opts) {
		await settle(branch, opts);
		await tick();
		await new Promise((r) => setTimeout(r, 300));
		await tick();
		assert.ok(await waitForMemoryWrites(30_000));
	}
	return {
		home, cwd, pi, handlers, sent, notices, settle, settleAndWait, waitFor, tick, readLog, autoCount,
		setWakes: (n) => { wakes = n; },
		setLeaf: (v) => { leaf = v; },
		setLeafFn: (fn) => { leafFn = fn; },
		getLeaf: () => leaf,
	};
}
const wireMemory = (s) => xiegentMemory(s.pi, { memoryHome: s.home, shutdownWriteWaitMs: 30_000 });

test("shutdown drains the fallback worklog already scheduled by agent_settled", async () => {
	const s = setup();
	wireMemory(s);
	await s.settle(doneBranch(1));
	for (const handler of s.handlers.session_shutdown) await handler({ type: "session_shutdown", reason: "quit" }, {});
	assert.equal(execFileSync("git", ["-C", s.home, "log", "-1", "--format=%s"], { encoding: "utf8" }).trim(), "memory: add project worklog");
});

test("R3-a: one finished todo writes one auto entry on that settle, no user message", async () => {
	const s = setup();
	wireMemory(s);
	await s.settle(doneBranch(1));
	await s.waitFor(() => s.autoCount() === 1);
	assert.equal(execFileSync("git", ["-C", s.home, "log", "-1", "--format=%s"], { encoding: "utf8" }).trim(), "memory: add project worklog");
	const log = s.readLog();
	assert.match(log, /- 요청: 기능을 만들어줘/);
	assert.match(log, /- 한 일: 작업1/);
	assert.match(log, /- 결과: -/);
	assert.match(log, /- 남은 일: -\n\(자동 기록\)/);
	assert.deepEqual(s.sent, []);
});

test("three finished todos write exactly one entry for the request without a follow-up", async () => {
	const s = setup();
	wireMemory(s);
	continueFactory(s.pi);
	const branch = doneBranch(3);
	await s.settleAndWait(branch);
	assert.equal(s.autoCount(), 1);
	assert.match(s.readLog(), /- 한 일: 작업1 · 작업2 · 작업3/);
	assert.deepEqual(s.sent, []);
	s.setLeaf("leaf-2");
	await s.settleAndWait(branch);
	assert.equal(s.autoCount(), 1);
	assert.deepEqual(s.sent, []);
});

test("a successful model worklog write suppresses the automatic entry", async () => {
	const s = setup();
	wireMemory(s);
	continueFactory(s.pi);
	await s.settleAndWait(doneBranch(3, "기능을 만들어줘", memWrite()));
	assert.equal(s.autoCount(), 0);
	assert.deepEqual(s.sent, []);
});

test("a failed model worklog write does not suppress the automatic entry", async () => {
	const s = setup();
	wireMemory(s);
	continueFactory(s.pi);
	await s.settle(doneBranch(3, "기능을 만들어줘", memWrite(true)));
	await s.waitFor(() => s.autoCount() === 1);
	assert.deepEqual(s.sent, []);
});

test("a worklog write from inside codemode suppresses the automatic entry; a failed one or a note does not", async () => {
	for (const [extra, entries] of [[nestedMemWrite(), 0], [nestedMemWrite("error"), 1], [nestedMemWrite("ok", "notes/x.md"), 1]]) {
		const s = setup();
		wireMemory(s);
		if (entries === 0) await s.settleAndWait(doneBranch(3, "기능을 만들어줘", extra));
		else {
			await s.settle(doneBranch(3, "기능을 만들어줘", extra));
			await s.waitFor(() => s.autoCount() === 1);
		}
		assert.equal(s.autoCount(), entries);
	}
});

test("one finished and one open todo trigger continuation but no worklog entry", async () => {
	const s = setup();
	wireMemory(s);
	continueFactory(s.pi);
	const branch = doneBranch(2);
	branch[2].details.tasks[1].status = "pending";
	await s.settleAndWait(branch);
	assert.deepEqual(s.sent.map((text) => text.startsWith(CONTINUE_MARKER)), [true]);
	assert.equal(s.autoCount(), 0);
});

test("aborted and errored runs do not trigger continuation or a worklog entry", async () => {
	const s = setup();
	wireMemory(s);
	continueFactory(s.pi);
	await s.settleAndWait(doneBranch(3), { event: { aborted: true } });
	const branch = doneBranch(3);
	for (const stopReason of ["aborted", "error"]) {
		branch.at(-1).stopReason = stopReason;
		await s.settleAndWait(branch);
	}
	assert.deepEqual(s.sent, []);
	assert.equal(s.autoCount(), 0);
});

test("todos finished before the current request do not write a worklog entry", async () => {
	const s = setup();
	wireMemory(s);
	await s.settleAndWait([...doneBranch(3), user("왜 그렇게 했어?"), asst("이유를 설명했습니다.")]);
	assert.equal(s.autoCount(), 0);
});

test("R3-e: XIEGENT_CONTINUE=off writes the fallback on the first settle", async () => {
	const s = setup({ XIEGENT_CONTINUE: "off" });
	wireMemory(s);
	continueFactory(s.pi);
	await s.settle(doneBranch(3));
	await s.waitFor(() => s.autoCount() === 1);
	assert.deepEqual(s.sent, []);
});

test("R3-f: pending wakeups postpone the fallback until a later settle", async () => {
	const s = setup();
	wireMemory(s);
	const branch = doneBranch(3);
	s.setWakes(1);
	await s.settleAndWait(branch);
	assert.equal(s.autoCount(), 0);
	s.setWakes(0);
	s.setLeaf("leaf-2");
	await s.settle(branch);
	await s.waitFor(() => s.autoCount() === 1);
});

test("R3-g: repeated settles for one anchor write exactly one entry", async () => {
	const s = setup();
	wireMemory(s);
	const b = doneBranch(1);
	await s.settle(b);
	await s.waitFor(() => s.autoCount() === 1);
	s.setLeaf("leaf-2");
	await s.settle(b);
	s.setLeaf("leaf-3");
	await s.settleAndWait(b);
	assert.equal(s.autoCount(), 1);
});

test("R3-h: a secret-shaped key in the request is stored masked only", async () => {
	const s = setup();
	wireMemory(s);
	const secret = `${"s"}${"k-"}${"AbCdEf1234567890".repeat(2)}`;
	await s.settle(doneBranch(1, `이 키로 작업해줘 ${secret}`));
	await s.waitFor(() => s.autoCount() === 1);
	const log = s.readLog();
	assert.ok(!log.includes(secret), "raw key must not be stored");
	assert.match(log, /REDACTED/);
});

test("R3-i: result lists only this repo's PR numbers, case-insensitively, deduped", async () => {
	const s = setup();
	wireMemory(s);
	const extra = [
		asst("다른 저장소 https://github.com/other/repo/pull/99 와 우리 https://github.com/owner/repo/pull/7"),
		{ role: "toolResult", toolCallId: "pr1", toolName: "bash", content: [{ type: "text", text: "https://github.com/OWNER/REPO/pull/7 그리고 https://github.com/Owner/Repo/pull/8" }], isError: false },
	];
	await s.settle(doneBranch(1, "PR 작업해줘", extra));
	await s.waitFor(() => s.autoCount() === 1);
	const log = s.readLog();
	assert.match(log, /- 결과: #7 · #8/);
	assert.ok(!log.includes("#99"));
});

test("R3-j: a child session registers nothing and writes nothing", async () => {
	const s = setup({ PI_TASK_DEPTH: "1" });
	wireMemory(s);
	assert.equal((s.handlers.agent_settled ?? []).length, 0);
	await s.settleAndWait(doneBranch(1));
	assert.equal(s.autoCount(), 0);
});

test("R3-l: a whitespace-only anchor records (요청 없음)", async () => {
	const s = setup();
	wireMemory(s);
	await s.settle(doneBranch(1, "  \n   "));
	await s.waitFor(() => s.autoCount() === 1);
	assert.match(s.readLog(), /- 요청: \(요청 없음\)/);
});

test("R3-m: a broken last snapshot falls back to the previous valid one", async () => {
	const s = setup();
	wireMemory(s);
	const b = doneBranch(1);
	b.splice(b.length - 1, 0, snap(null, { details: { tasks: "broken" } }));
	await s.settle(b);
	await s.waitFor(() => s.autoCount() === 1);
	assert.match(s.readLog(), /- 한 일: 작업1/);
});

test("the fallback writes without a settle leaf ID", async () => {
	const s = setup();
	s.setLeafFn(undefined);
	wireMemory(s);
	continueFactory(s.pi);
	await s.settle(doneBranch(3));
	await s.waitFor(() => s.autoCount() === 1);
	assert.deepEqual(s.sent, []);
});

test("R3.4/R6.1: XIEGENT_WORKLOG=off registers no fallback handler", async () => {
	const s = setup({ XIEGENT_WORKLOG: "off" });
	wireMemory(s);
	await s.settleAndWait(doneBranch(1));
	assert.equal(s.autoCount(), 0);
});

test("R6.2: a refused write warns once per session and never throws", async () => {
	const s = setup();
	wireMemory(s);
	// redactText leaves a lowercase credential assignment; the store screen refuses it.
	await s.settleAndWait(doneBranch(1, "password=CorrectHorseBatteryStaple 로 로그인 작업해줘"));
	assert.equal(s.autoCount(), 0);
	s.setLeaf("leaf-2");
	await s.settleAndWait(doneBranch(1, "password=AnotherLongSecret99 로 다른 작업해줘"));
	assert.equal(s.autoCount(), 0);
	const warnings = s.notices.filter((n) => n.type === "warning" && n.text.startsWith("xiegent: 작업 기록을 남기지 못했습니다 — "));
	assert.equal(warnings.length, 1, JSON.stringify(s.notices));
});

test("R2.7 ledger: two module copies share one ledger; two factory loads write one entry", async () => {
	const contA = await import(pathToFileURL(path.join(ROOT, "extensions/xiegent-review/continue/continue.ts")).href + "?copy=a");
	const contB = await import(pathToFileURL(path.join(ROOT, "extensions/xiegent-review/continue/continue.ts")).href + "?copy=b");
	delete globalThis[WORKLOG_LEDGER];
	const ledgerA = contA.worklogLedger();
	contA.rememberWorklogKey(ledgerA.written, "shared-key");
	assert.equal(contB.worklogLedger(), ledgerA, "same ledger object across copies");
	assert.ok(contB.worklogLedger().written.has("shared-key"));

	const s = setup();
	wireMemory(s);
	wireMemory(s); // /reload-style second registration on the same pi
	const b = doneBranch(1);
	await s.settle(b);
	await s.waitFor(() => s.autoCount() === 1);
	s.setLeaf("leaf-2");
	await s.settleAndWait(b);
	assert.equal(s.autoCount(), 1);
});
