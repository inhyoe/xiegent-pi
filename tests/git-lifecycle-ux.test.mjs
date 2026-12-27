// UX wiring for the git lifecycle (extensions/xiegent-ux/git-lifecycle/index.ts) driven through the
// real extension factory handlers against real temp git repositories: session_start lease barrier +
// supplemental reap, the tool_call hold gate for a linked worktree whose lease is not confirmed,
// drift badge + one-shot hidden context, session switch /reload generation isolation, corrupt-index
// unknownWt output, untrusted branch sanitization, and shared-state across module copies.
// Isolation uses factory options (exec/fsOps/now/lock timeouts/pidAlive/state) only — no env seams.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { SLOW } from "./slow.mjs";
import { pathToFileURL } from "node:url";
import {
	DRIFT_STATUS_KEY,
	GIT_LIFECYCLE_KEY,
	MAX_DRIFT_BLOCK_BYTES,
	defaultExecRunner,
	detectGitDrift,
	getGitLifecycleState,
	sanitizeDriftField,
} from "../extensions/shared/git-lifecycle.ts";
import xiegentGitLifecycle, { gitLifecycleExtension } from "../extensions/xiegent-ux/git-lifecycle/index.ts";
import { createWorktree } from "../extensions/xiegent-task/worktree.ts";
import { tmpDir } from "./tmp.mjs";
import { ageWorktrees } from "./worktree-idle.mjs";

const tmp = tmpDir("xg-git-lifecycle-ux-");
let seq = 0;
const HANDOFF = Symbol.for("xiegent.task.handoff");
const ELIGIBLE =
	"설정 화면이 처음 열릴 때 2초 넘게 걸리는 렌더링 지연을 없애줘. 대상 파일은 src/settings.ts이고, 공개 API는 바꾸지 말고, npm test로 확인해줘.";

function resetShared() {
	const st = getGitLifecycleState();
	Object.assign(st, {
		taskProvider: undefined,
		mergedPrCache: undefined,
		sessionId: undefined,
		leasedCwd: undefined,
		cwdLeaseConfirmed: false,
		cwdLeasePromise: undefined,
		cwdLeaseBlockReason: undefined,
		cwdLeaseLockPath: undefined,
		scanGen: 0,
		drift: undefined,
		driftInjected: false,
		sessionReaped: false,
		inFlight: undefined,
		onBgJobSucceeded: undefined,
	});
	delete globalThis[HANDOFF];
	return st;
}

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}

function makeRepo() {
	const dir = path.join(tmp, `repo${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	const root = fs.realpathSync.native(dir);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "t@example.com");
	git(root, "config", "user.name", "t");
	git(root, "config", "commit.gpgsign", "false");
	fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
	fs.writeFileSync(path.join(root, "readme.txt"), "base\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "base");
	return { root, baseSha: git(root, "rev-parse", "HEAD") };
}

function addWt(repo, name, branch, start = "HEAD") {
	const wt = path.join(tmp, `wt${++seq}-${name}`);
	git(repo.root, "worktree", "add", "-q", "-b", branch, wt, start);
	return fs.realpathSync.native(wt);
}

/** Fake exec: gh serves merged head oids (function or list); git delegates to the real runner. */
function fakeExec({ merged = () => [] } = {}) {
	return async (bin, args, opts) => {
		if (bin === "gh") {
			const oids = typeof merged === "function" ? merged() : merged;
			return { code: 0, stdout: JSON.stringify(oids.map((h, i) => ({ number: i + 1, headRefOid: h }))), stderr: "" };
		}
		return defaultExecRunner(bin, args, opts);
	};
}

function wire(opts = {}) {
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
	};
	gitLifecycleExtension(opts)(pi);
	return handlers;
}

function makeCtx(cwd, sessionId) {
	const status = [];
	const ctx = {
		cwd,
		sessionManager: { getSessionId: () => sessionId },
		ui: { setStatus: (key, value) => status.push([key, value]) },
	};
	return { ctx, status };
}

async function startSession(handlers, ctx, event = { reason: "startup" }) {
	assert.equal(handlers.session_start?.length, 1, "one session_start handler");
	await handlers.session_start[0](event, ctx);
}

function placeLock(repoRoot, pid, createdAt = 1) {
	const lockPath = path.join(repoRoot, ".git", "xiegent-lifecycle.lock");
	fs.writeFileSync(lockPath, JSON.stringify({ v: 1, pid, token: "foreign", role: "reaper", createdAt }));
	return lockPath;
}

test("lead/off guard: child depth or XIEGENT_GIT_LIFECYCLE=off registers no hooks", () => {
	const savedDepth = process.env.PI_TASK_DEPTH;
	const savedFlag = process.env.XIEGENT_GIT_LIFECYCLE;
	const wireDefault = () => {
		const handlers = {};
		xiegentGitLifecycle({ on: (name, handler) => ((handlers[name] ??= []).push(handler), () => {}) });
		return handlers;
	};
	try {
		process.env.PI_TASK_DEPTH = "1";
		assert.deepEqual(Object.keys(wireDefault()), []);
		delete process.env.PI_TASK_DEPTH;
		process.env.XIEGENT_GIT_LIFECYCLE = "off";
		assert.deepEqual(Object.keys(wireDefault()), []);
	} finally {
		if (savedDepth === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = savedDepth;
		if (savedFlag === undefined) delete process.env.XIEGENT_GIT_LIFECYCLE;
		else process.env.XIEGENT_GIT_LIFECYCLE = savedFlag;
	}
});

test("R3-1 + R1-8: clean main session_start is silent and reaps a merged orphan in the background", async () => {
	const st = resetShared();
	const repo = makeRepo();
	git(repo.root, "update-ref", "refs/remotes/origin/main", repo.baseSha);
	const wt = addWt(repo, "merged", "feat/merged");
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	const handlers = wire({ exec: fakeExec({ merged: [repo.baseSha] }) });
	assert.deepEqual(Object.keys(handlers).sort(), ["before_agent_start", "session_start", "tool_call", "tool_result"]);
	const { ctx, status } = makeCtx(repo.root, "S-clean");
	await startSession(handlers, ctx);
	await st.inFlight;
	assert.equal(fs.existsSync(wt), false, "supplemental reap removed the merged worktree");
	assert.deepEqual(status.at(-1), [DRIFT_STATUS_KEY, undefined]);
	const injected = await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, ctx);
	assert.equal(injected, undefined, "zero drift injects nothing");
});

test("R3-2: behind + unpushed worktree sets the badge and injects the hidden block once, on the first eligible turn", SLOW, async () => {
	const st = resetShared();
	const repo = makeRepo();
	const wtFeat = addWt(repo, "feat", "feat/login");
	fs.writeFileSync(path.join(wtFeat, "feat.txt"), "f\n");
	git(wtFeat, "add", "-A");
	git(wtFeat, "commit", "-q", "-m", "feat work");
	fs.writeFileSync(path.join(repo.root, "second.txt"), "2\n");
	git(repo.root, "add", "-A");
	git(repo.root, "commit", "-q", "-m", "second");
	const main2 = git(repo.root, "rev-parse", "HEAD");
	git(repo.root, "update-ref", "refs/remotes/origin/main", main2);
	git(repo.root, "reset", "-q", "--hard", repo.baseSha);

	const handlers = wire({ exec: fakeExec() });
	const { ctx, status } = makeCtx(repo.root, "S-drift");
	await startSession(handlers, ctx);
	await st.inFlight;
	const badge = status.at(-1)?.[1];
	assert.equal(badge, "git: main ↓1 · 미푸시 wt 1");
	assert.ok(badge.length <= 48);
	// A slash command does not consume the one-shot injection.
	assert.equal(await handlers.before_agent_start[0]({ prompt: "/help", messageType: "user" }, ctx), undefined);
	const first = await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, ctx);
	assert.ok(first?.message, JSON.stringify(first));
	assert.equal(first.message.customType, "xiegent-git-drift");
	assert.equal(first.message.display, false);
	assert.ok(first.message.content.startsWith("<xiegent-git-drift>"));
	assert.ok(first.message.content.endsWith("</xiegent-git-drift>"));
	assert.ok(Buffer.byteLength(first.message.content, "utf8") <= MAX_DRIFT_BLOCK_BYTES);
	assert.ok(first.message.content.includes("(feat/login): 1 unpushed commit"), first.message.content);
	assert.equal(await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, ctx), undefined, "second eligible turn gets nothing");
	// A prompt already carrying the block is never injected again.
	assert.equal(
		await handlers.before_agent_start[0]({ prompt: `<xiegent-git-drift>old</xiegent-git-drift>\n${ELIGIBLE}`, messageType: "user" }, ctx),
		undefined,
	);
});

test("R1-8: tool_result reaps only after a successful real `gh pr merge` bash result", SLOW, async () => {
	const st = resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "mergehook", "feat/mergehook");
	let merged = [];
	const handlers = wire({ exec: fakeExec({ merged: () => merged }) });
	const { ctx } = makeCtx(repo.root, "S-merge");
	await startSession(handlers, ctx);
	await st.inFlight;
	assert.equal(fs.existsSync(wt), true, "not merged yet: session_start kept it");

	merged = [repo.baseSha];
	await handlers.tool_result[0]({ toolName: "bash", input: { command: 'echo "gh pr merge 42"' }, isError: false, details: { exitCode: 0 } }, ctx);
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(fs.existsSync(wt), true, "an echo mentioning gh pr merge is not an execution");
	await handlers.tool_result[0]({ toolName: "bash", input: { command: "gh pr merge 42 --squash" }, isError: true, details: { exitCode: 1 } }, ctx);
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(fs.existsSync(wt), true, "a failed merge triggers nothing");

	// #95: aged only now, after the session_start scan (whose drift `git status` may refresh the index).
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	for (const command of ["$text = 'gh pr merge 42'; $text", "$later = { gh pr merge 42 }", "function Merge { gh pr merge 42 }", "function Merge($n) {\n  if ($n) { gh pr merge $n }\n}", "$later = {\n  gh pr merge 42\n}\ngh pr view 42"]) {
		const scan = st.inFlight;
		await handlers.tool_result[0]({ toolName: "powershell", input: { command }, isError: false, details: { exitCode: 0 } }, ctx);
		assert.equal(st.inFlight, scan, `runs no merge: ${command}`);
	}
	await handlers.tool_result[0]({ toolName: "powershell", input: { command: "if ($ok) { $r = gh pr merge 42 --squash --delete-branch }; $r" }, isError: false, details: { exitCode: 0 } }, ctx);
	await st.inFlight;
	assert.equal(fs.existsSync(wt), false, "successful merge invalidates the PR cache and reaps immediately");
});

test("#95: a successful `gh pr merge` does not reap a merged worktree that was active within the last day", async () => {
	const st = resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "justmerged", "feat/justmerged");
	fs.writeFileSync(path.join(wt, "work.txt"), "w\n");
	git(wt, "add", "-A");
	git(wt, "commit", "-q", "-m", "worker commit");
	const tip = git(wt, "rev-parse", "HEAD");
	const handlers = wire({ exec: fakeExec({ merged: [tip] }) });
	const { ctx } = makeCtx(repo.root, "S-justmerged");
	await startSession(handlers, ctx);
	await st.inFlight;
	await handlers.tool_result[0]({ toolName: "bash", input: { command: "gh pr merge 7 --squash" }, isError: false, details: { exitCode: 0 } }, ctx);
	await st.inFlight;
	assert.equal(fs.existsSync(wt), true, "the worker that just finished may still be in its folder");
	assert.equal(git(repo.root, "rev-parse", "--verify", "refs/heads/feat/justmerged"), tip);
});

test("R1-9 lead gate: unconfirmed linked-worktree lease blocks mutating tools until the lock frees and the retry confirms", async () => {
	const st = resetShared();
	const repo = makeRepo();
	const wtRace = addWt(repo, "race", "feat/race");
	const lockPath = placeLock(repo.root, process.pid, Date.now());
	const handlers = wire({ exec: fakeExec(), lockTimeoutMs: 60, lockPollMs: 5 });
	const { ctx } = makeCtx(wtRace, "S-race");
	await startSession(handlers, ctx);
	await st.inFlight;
	assert.equal(st.cwdLeaseConfirmed, false);
	assert.equal(st.sessionReaped, false, "no supplemental reap before the cwd lease is confirmed");
	for (const toolName of ["edit", "write", "bash", "bg_run", "powershell", "task"]) {
		const res = await handlers.tool_call[0]({ toolName, input: {} }, ctx);
		assert.equal(res?.block, true, `${toolName} must be held while the lease is unconfirmed: ${JSON.stringify(res)}`);
		for (const part of ["lifecycle-lock-busy", lockPath, "XIEGENT_GIT_LIFECYCLE=off"])
			assert.ok(String(res.reason).includes(part), `held notice names ${part}: ${res.reason}`);
	}
	assert.equal(await handlers.tool_call[0]({ toolName: "read", input: {} }, ctx), undefined, "read-only tools are not held");

	fs.unlinkSync(lockPath);
	const released = await handlers.tool_call[0]({ toolName: "edit", input: {} }, ctx);
	assert.equal(released, undefined, "retry after the lock frees confirms the lease and releases the gate");
	assert.equal(st.cwdLeaseConfirmed, true);
	await st.inFlight;
	assert.equal(fs.existsSync(wtRace), true, "the leased cwd worktree is never reaped");
});

test("R1-9 lead gate: a tool_call arriving while session_start's probe is still in flight is held, not passed", async () => {
	const st = resetShared();
	const repo = makeRepo();
	const wtEarly = addWt(repo, "early", "feat/early");
	const lockPath = placeLock(repo.root, process.pid, Date.now());
	let releaseGate;
	const gate = new Promise((r) => {
		releaseGate = r;
	});
	const exec = async (bin, args, opts) => {
		if (bin === "gh") return { code: 0, stdout: "[]", stderr: "" };
		if (args.includes("--show-toplevel") && args.includes("--git-dir")) await gate;
		return defaultExecRunner(bin, args, opts);
	};
	const handlers = wire({ exec, lockTimeoutMs: 50, lockPollMs: 5 });
	const { ctx } = makeCtx(wtEarly, "S-early");
	const startP = handlers.session_start[0]({ reason: "startup" }, ctx);
	let settled = false;
	const toolP = handlers.tool_call[0]({ toolName: "edit", input: {} }, ctx).then((v) => {
		settled = true;
		return v;
	});
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(settled, false, "tool_call must wait for the in-flight session_start probe, not pass through");
	assert.equal(st.cwdLeaseConfirmed, false);
	releaseGate();
	const res = await toolP;
	await startP;
	assert.equal(res?.block, true, JSON.stringify(res));
	fs.unlinkSync(lockPath);
});

test("R1-9 lead gate: a worktree deleted while the lease was held stays blocked as worktree-reaped", async () => {
	const st = resetShared();
	const repo = makeRepo();
	const wtGone = addWt(repo, "gone", "feat/gone");
	const lockPath = placeLock(repo.root, process.pid, Date.now());
	const handlers = wire({ exec: fakeExec(), lockTimeoutMs: 50, lockPollMs: 5 });
	const { ctx } = makeCtx(wtGone, "S-gone");
	await startSession(handlers, ctx);
	assert.equal(st.cwdLeaseConfirmed, false);

	git(repo.root, "worktree", "remove", wtGone);
	fs.unlinkSync(lockPath);
	const first = await handlers.tool_call[0]({ toolName: "bash", input: { command: "ls" } }, ctx);
	assert.equal(first?.block, true, JSON.stringify(first));
	assert.ok(String(first.reason).includes("worktree-reaped"), String(first.reason));
	const second = await handlers.tool_call[0]({ toolName: "write", input: {} }, ctx);
	assert.equal(second?.block, true, "worktree-reaped keeps blocking for the rest of the session");
	assert.ok(String(second.reason).includes("worktree-reaped"), String(second.reason));
	assert.equal(st.cwdLeaseBlockReason, "worktree-reaped");
});

// Design change (#83): a confirmed-dead lock older than STALE_LOCK_MIN_AGE_MS (createdAt:1) is
// reclaimed instead of held forever; the held path stays covered by the fresh-lock test below.
test("R1-9 lead gate (#83): a confirmed-dead lock with createdAt:1 is reclaimed and the tools run", async () => {
	const st = resetShared();
	const repo = makeRepo();
	const wtStale = addWt(repo, "stale", "feat/stale");
	const lockPath = placeLock(repo.root, 999999);
	const handlers = wire({ exec: fakeExec(), lockTimeoutMs: 40, lockPollMs: 5, pidAlive: (p) => p !== 999999 });
	const { ctx } = makeCtx(wtStale, "S-stale");
	await startSession(handlers, ctx);
	await st.inFlight;
	assert.equal(st.cwdLeaseConfirmed, true, `lease confirmed after reclaim: ${st.cwdLeaseBlockReason}`);
	assert.equal(await handlers.tool_call[0]({ toolName: "edit", input: {} }, ctx), undefined);
	await st.inFlight;
	assert.equal(fs.existsSync(lockPath), false, "the dead owner's lock was reclaimed");
	assert.deepEqual(fs.readdirSync(path.dirname(lockPath)).filter((n) => n.startsWith("xiegent-lifecycle.lock.")), []);
});

test("R1-9 lead gate: a fresh confirmed-dead lock blocks with stale-lifecycle-lock, names the lockPath and the off switch", async () => {
	resetShared();
	const repo = makeRepo();
	const wtStale = addWt(repo, "stalefresh", "feat/stalefresh");
	const NOW = 1_800_000_000_000;
	const lockPath = placeLock(repo.root, 999999, NOW - 60_000);
	const before = fs.readFileSync(lockPath, "utf8");
	const handlers = wire({ exec: fakeExec(), lockTimeoutMs: 40, lockPollMs: 5, pidAlive: () => false, now: () => NOW });
	const { ctx } = makeCtx(wtStale, "S-stalefresh");
	await startSession(handlers, ctx);
	const res = await handlers.tool_call[0]({ toolName: "edit", input: {} }, ctx);
	assert.equal(res?.block, true, JSON.stringify(res));
	assert.ok(String(res.reason).includes("stale-lifecycle-lock"), String(res.reason));
	assert.ok(String(res.reason).includes(lockPath), `reason must name the lock: ${res.reason}`);
	assert.ok(String(res.reason).includes("owner pid dead, lock older than 5 minutes"), `reason states the reclaim conditions: ${res.reason}`);
	assert.ok(String(res.reason).includes("XIEGENT_GIT_LIFECYCLE=off"), `reason names the bypass: ${res.reason}`);
	assert.equal(fs.readFileSync(lockPath, "utf8"), before, "a young lock is never moved");
	fs.unlinkSync(lockPath);
});

test("session_start and the first eligible prompt never wait for the lease or the scan; the drift block goes with the first prompt after a scan result", async () => {
	const st = resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "slow", "feat/slow");
	fs.writeFileSync(path.join(wt, "dirty.txt"), "x\n");
	let releaseGit;
	const gate = new Promise((r) => (releaseGit = r));
	const inner = fakeExec();
	const handlers = wire({ exec: async (bin, args, opts) => (await gate, inner(bin, args, opts)) });
	const { ctx } = makeCtx(wt, "S-nowait");
	const race = (p) => Promise.race([p.then(() => "done"), new Promise((r) => setTimeout(() => r("waited"), 200))]);
	assert.equal(await race(handlers.session_start[0]({ reason: "startup" }, ctx)), "done", "session_start does not wait for git");
	const first = handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, ctx);
	assert.equal(await race(first), "done", "the first prompt does not wait for the scan");
	assert.equal(await first, undefined, "no scan result yet: nothing injected");
	releaseGit();
	await st.inFlight;
	assert.ok(st.drift?.contextBlock, "the scan found the dirty worktree");
	const second = await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, ctx);
	assert.equal(second?.message?.content, st.drift.contextBlock, "the next eligible prompt gets the block");
	assert.equal(await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, ctx), undefined, "once per session");
});

test("held tool_calls: parallel calls share the session_start attempt, later calls retry without a lock wait, and the first call after release runs", async () => {
	const st = resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "held", "feat/held");
	const lockPath = placeLock(repo.root, process.pid, Date.now());
	const handlers = wire({ exec: fakeExec(), lockTimeoutMs: 400, lockPollMs: 5 });
	const { ctx } = makeCtx(wt, "S-held");
	await startSession(handlers, ctx);
	const round = async () => {
		const t = performance.now();
		const rs = await Promise.all([0, 1, 2].map(() => handlers.tool_call[0]({ toolName: "bash", input: {} }, ctx)));
		for (const r of rs) assert.equal(r?.block, true, JSON.stringify(r));
		return performance.now() - t;
	};
	const firstMs = await round();
	assert.ok(firstMs < 1000, `three parallel calls share one 400 ms wait, took ${firstMs} ms`);
	const secondMs = await round();
	assert.ok(secondMs < 200, `no lock wait once the session_start attempt failed, took ${secondMs} ms`);
	assert.equal(st.cwdLeaseConfirmed, false);
	fs.unlinkSync(lockPath);
	assert.equal(await handlers.tool_call[0]({ toolName: "bash", input: {} }, ctx), undefined, "heals on the next call");
	await st.inFlight;
});

test("#88 lead gate: invalid createdAt (0, string) advises manual deletion instead of 'not old enough'", async () => {
	const NOW = 1_800_000_000_000;
	for (const [label, badCreatedAt] of [
		["zero", 0],
		["string", "1"],
	]) {
		resetShared();
		const repo = makeRepo();
		const wt = addWt(repo, `bad-${label}`, `feat/bad-${label}`);
		const lockPath = placeLock(repo.root, 999999, badCreatedAt);
		const handlers = wire({ exec: fakeExec(), lockTimeoutMs: 40, lockPollMs: 5, pidAlive: () => false, now: () => NOW });
		const { ctx } = makeCtx(wt, `S-bad-${label}`);
		await startSession(handlers, ctx);
		const res = await handlers.tool_call[0]({ toolName: "edit", input: {} }, ctx);
		assert.equal(res?.block, true, `${label}: ${JSON.stringify(res)}`);
		const reason = String(res.reason);
		assert.ok(reason.includes("stale-lifecycle-lock"), `${label}: ${reason}`);
		assert.ok(reason.includes(lockPath), `${label}: must name lockPath: ${reason}`);
		assert.ok(!reason.includes("not old enough"), `${label}: must NOT say 'not old enough': ${reason}`);
		assert.match(reason, /invalid createdAt/i, `${label}: must explain invalid createdAt: ${reason}`);
		assert.match(reason, /delete it manually/i, `${label}: must advise manual deletion: ${reason}`);
		fs.unlinkSync(lockPath);
	}
});

test("#88 lead gate: EPERM/EBUSY when removing an old dead lock reports the locked file and path instead of 'not old enough'", async () => {
	const NOW = 1_800_000_000_000;
	for (const code of ["EPERM", "EBUSY"]) {
		resetShared();
		const repo = makeRepo();
		const wt = addWt(repo, `locked-${code}`, `feat/locked-${code}`);
		const lockPath = placeLock(repo.root, 999999, NOW - 10 * 60_000);
		const fsOps = {
			unlinkSync: (p) => {
				if (String(p) === lockPath) {
					const err = Object.assign(new Error(`${code}: file locked`), { code });
					throw err;
				}
				return fs.unlinkSync(p);
			},
		};
		const handlers = wire({ exec: fakeExec(), fsOps, lockTimeoutMs: 40, lockPollMs: 5, pidAlive: () => false, now: () => NOW });
		const { ctx } = makeCtx(wt, `S-locked-${code}`);
		await startSession(handlers, ctx);
		const res = await handlers.tool_call[0]({ toolName: "edit", input: {} }, ctx);
		assert.equal(res?.block, true, `${code}: ${JSON.stringify(res)}`);
		const reason = String(res.reason);
		assert.ok(reason.includes("stale-lifecycle-lock"), `${code}: ${reason}`);
		assert.ok(reason.includes(lockPath), `${code}: must name lockPath: ${reason}`);
		assert.ok(!reason.includes("not old enough"), `${code}: must NOT say 'not old enough': ${reason}`);
		assert.ok(reason.includes(code), `${code}: must mention error code ${code}: ${reason}`);
		fs.unlinkSync(lockPath);
	}
});

test("#5 lead gate: an old dead lock behind a live reclaim gate is not called 'not old enough', and the lock path is named once", async () => {
	const NOW = 1_800_000_000_000;
	resetShared();
	const repo = makeRepo();
	const wt = addWt(repo, "gated", "feat/gated");
	const lockPath = placeLock(repo.root, 999999, NOW - 10 * 60_000);
	const gate = `${lockPath}.reclaim.foreign`;
	fs.writeFileSync(gate, JSON.stringify({ v: 1, pid: process.pid, token: "gate-tok", role: "reclaim", createdAt: NOW }));
	const handlers = wire({ exec: fakeExec(), lockTimeoutMs: 40, lockPollMs: 5, pidAlive: (pid) => pid === process.pid, now: () => NOW });
	const { ctx } = makeCtx(wt, "S-gated");
	await startSession(handlers, ctx);
	const held = async () => String((await handlers.tool_call[0]({ toolName: "edit", input: {} }, ctx))?.reason);
	const reason = await held();
	assert.ok(!reason.includes("not old enough"), reason);
	assert.match(reason, /could not be reclaimed: another session is reclaiming it/);
	assert.equal(reason.split(lockPath).length - 1, 1, `the lock path appears once: ${reason}`);
	fs.unlinkSync(gate);
	// Control: a lock that is only too young keeps the old wording.
	placeLock(repo.root, 999999, NOW - 60_000);
	const young = await held();
	assert.match(young, /not old enough to reclaim yet/);
	assert.equal(young.split(lockPath).length - 1, 1, young);
	fs.unlinkSync(lockPath);
});

test("#4: switching the lifecycle off and /reload drops the old background-merge handler", () => {
	const st = resetShared();
	const saved = process.env.XIEGENT_GIT_LIFECYCLE;
	const pi = { on: () => () => {}, registerCommand: () => {} };
	try {
		delete process.env.XIEGENT_GIT_LIFECYCLE;
		xiegentGitLifecycle(pi, { exec: fakeExec() });
		assert.equal(typeof st.onBgJobSucceeded, "function", "control: on installs it");
		process.env.XIEGENT_GIT_LIFECYCLE = "off";
		xiegentGitLifecycle(pi, { exec: fakeExec() });
		assert.equal(st.onBgJobSucceeded, undefined);
	} finally {
		st.onBgJobSucceeded = undefined;
		if (saved === undefined) delete process.env.XIEGENT_GIT_LIFECYCLE;
		else process.env.XIEGENT_GIT_LIFECYCLE = saved;
	}
});

test("R3-4: /reload keeps the session state and reapplies the badge; a new session resets and re-injects", SLOW, async () => {
	const st = resetShared();
	const repo = makeRepo();
	fs.writeFileSync(path.join(repo.root, "dirty.txt"), "d\n");
	const handlers = wire({ exec: fakeExec() });
	const s1 = makeCtx(repo.root, "S1");
	await startSession(handlers, s1.ctx);
	await st.inFlight;
	assert.ok((await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, s1.ctx))?.message);
	const badge = st.drift?.badgeText;
	assert.ok(badge?.includes("미커밋 wt 1"), badge);

	// Same session, /reload: no reset, badge reapplied first, then a fresh reap+scan replaces it.
	fs.rmSync(path.join(repo.root, "dirty.txt"));
	const genBefore = st.scanGen;
	const s1Reload = makeCtx(repo.root, "S1");
	await startSession(handlers, s1Reload.ctx, { reason: "reload" });
	assert.equal(st.sessionReaped, true);
	assert.equal(st.driftInjected, true);
	assert.ok(st.scanGen > genBefore, "reload starts a new scan generation");
	assert.deepEqual(s1Reload.status[0], [DRIFT_STATUS_KEY, badge], "old badge reapplied first");
	await st.inFlight;
	assert.deepEqual(s1Reload.status.at(-1), [DRIFT_STATUS_KEY, st.drift?.badgeText], "badge refreshed to the new state");
	assert.ok(!String(st.drift?.badgeText).includes("미커밋"), st.drift?.badgeText);
	assert.notEqual(st.drift?.badgeText, badge);
	assert.equal(st.driftInjected, true);
	assert.equal(await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, s1Reload.ctx), undefined);

	// New session in the same process: state resets and the whole cycle runs again.
	fs.writeFileSync(path.join(repo.root, "dirty.txt"), "d\n");
	const s2 = makeCtx(repo.root, "S2");
	await startSession(handlers, s2.ctx);
	assert.deepEqual(s2.status[0], [DRIFT_STATUS_KEY, undefined], "previous badge is cleared first");
	await st.inFlight;
	assert.equal(st.sessionId, "S2");
	assert.ok((await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, s2.ctx))?.message, "S2 injects its own first-turn block");
});

test("R3-4: a slow S1 scan finishing after S2 started is discarded by scanGen and never touches S2's badge", async () => {
	const st = resetShared();
	const repo = makeRepo();
	git(repo.root, "update-ref", "refs/remotes/origin/main", repo.baseSha);
	fs.writeFileSync(path.join(repo.root, "dirty.txt"), "d\n");
	let releaseGate;
	const gate = new Promise((r) => {
		releaseGate = r;
	});
	let gateOn = true;
	const exec = async (bin, args, opts) => {
		if (bin === "gh") {
			if (gateOn) await gate;
			return { code: 0, stdout: "[]", stderr: "" };
		}
		return defaultExecRunner(bin, args, opts);
	};
	const handlers = wire({ exec });
	const s1 = makeCtx(repo.root, "S1-slow");
	await startSession(handlers, s1.ctx);
	const p1 = st.inFlight;
	assert.ok(p1, "S1 scan is in flight");
	const s2 = makeCtx(repo.root, "S2-fast");
	await startSession(handlers, s2.ctx);
	const p2 = st.inFlight;
	assert.ok(p2 && p2 !== p1, "S2 started its own scan generation");
	gateOn = false;
	releaseGate();
	await Promise.all([p1, p2]);
	assert.deepEqual(s1.status, [[DRIFT_STATUS_KEY, undefined]], "the late S1 result must not write any badge");
	assert.deepEqual(s2.status.at(-1), [DRIFT_STATUS_KEY, "git: 미커밋 wt 1"]);
	assert.equal(st.sessionId, "S2-fast");
	assert.equal(st.drift?.dirtyWt, 1);
});

test("bg slot: non-merge commands keep cache/scanGen, a real merge rescans once", async () => {
	const st = resetShared();
	try {
		const repo = makeRepo();
		const handlers = wire({ exec: fakeExec() });
		const { ctx } = makeCtx(repo.root, "S-bg");
		await startSession(handlers, ctx);
		await st.inFlight;
		assert.equal(typeof st.onBgJobSucceeded, "function");
		const cache = { at: 1, repoKey: "x", headOids: new Set(["a"]) };
		st.mergedPrCache = cache;
		const gen = st.scanGen;
		st.onBgJobSucceeded('echo "gh pr merge 1"');
		st.onBgJobSucceeded("gh pr view 1");
		assert.equal(st.scanGen, gen, "no scan for non-merge bg commands");
		assert.equal(st.mergedPrCache, cache, "cache kept");
		st.onBgJobSucceeded("gh pr merge 1 --squash --delete-branch");
		assert.equal(st.scanGen, gen + 1, "real merge starts one scan");
		assert.equal(st.mergedPrCache, undefined, "cache invalidated");
		await st.inFlight;
	} finally {
		st.onBgJobSucceeded = undefined;
		getGitLifecycleState().onBgJobSucceeded = undefined;
	}
});

test("bg slot: wired twice with same shared state triggers exactly one scan", SLOW, async () => {
	const st = resetShared();
	try {
		const repo = makeRepo();
		const h1 = wire({ exec: fakeExec() });
		const s1 = makeCtx(repo.root, "S-twice");
		await startSession(h1, s1.ctx);
		await st.inFlight;
		const h2 = wire({ exec: fakeExec() });
		const s1b = makeCtx(repo.root, "S-twice");
		await startSession(h2, s1b.ctx, { reason: "reload" });
		await st.inFlight;
		const gen = st.scanGen;
		st.onBgJobSucceeded("gh pr merge 2 --squash");
		assert.equal(st.scanGen, gen + 1, "one bg merge = one scan after re-wire");
		await st.inFlight;
	} finally {
		st.onBgJobSucceeded = undefined;
		getGitLifecycleState().onBgJobSucceeded = undefined;
	}
});

test("R3-5: corrupt .git/index surfaces as unknownWt in badge and block while a dirty worktree still counts", SLOW, async () => {
	const st = resetShared();
	const repo = makeRepo();
	git(repo.root, "update-ref", "refs/remotes/origin/main", repo.baseSha);
	const wtBroken = addWt(repo, "broken", "feat/corrupt");
	const idxRel = git(wtBroken, "rev-parse", "--git-path", "index");
	fs.writeFileSync(path.resolve(wtBroken, idxRel), "this is not a git index\n");
	const wtDirty = addWt(repo, "okdirty", "feat/ok");
	fs.writeFileSync(path.join(wtDirty, "x.txt"), "dirty\n");
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides

	const handlers = wire({ exec: fakeExec() });
	const { ctx, status } = makeCtx(repo.root, "S-broken");
	await startSession(handlers, ctx);
	await st.inFlight;
	assert.equal(st.drift?.unknownWt, 1, JSON.stringify(st.drift));
	assert.equal(st.drift?.dirtyWt, 1, JSON.stringify(st.drift));
	assert.equal(status.at(-1)?.[1], "git: 미커밋 wt 1 · 확인실패 wt 1");
	const injected = await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, ctx);
	const content = injected?.message?.content ?? "";
	assert.ok(content.includes("1 check-failed worktree"), content);
	assert.ok(content.includes("(feat/corrupt): status check failed"), content);
	assert.ok(content.includes("(feat/ok): 1 uncommitted file"), content);
	assert.equal(fs.existsSync(wtBroken), true, "a worktree whose status cannot be read is preserved");
});

test("R3-6: a real node_modules in the main worktree is silent (no drift badge or injection)", async () => {
	const st = resetShared();
	const repo = makeRepo();
	git(repo.root, "update-ref", "refs/remotes/origin/main", repo.baseSha);
	fs.mkdirSync(path.join(repo.root, "node_modules", "pkg"), { recursive: true });
	fs.writeFileSync(path.join(repo.root, "node_modules", "pkg", "index.js"), "module.exports = {};\n");
	assert.equal(fs.lstatSync(path.join(repo.root, "node_modules")).isSymbolicLink(), false);

	const direct = await detectGitDrift({ cwd: repo.root, exec: fakeExec() });
	assert.deepEqual(
		{ hasDrift: direct.hasDrift, behind: direct.behind, unpushedWt: direct.unpushedWt, dirtyWt: direct.dirtyWt, unknownWt: direct.unknownWt },
		{ hasDrift: false, behind: 0, unpushedWt: 0, dirtyWt: 0, unknownWt: 0 },
		JSON.stringify(direct),
	);

	resetShared();
	const handlers = wire({ exec: fakeExec() });
	const { ctx, status } = makeCtx(repo.root, "S-nm-silent");
	await startSession(handlers, ctx);
	await st.inFlight;
	assert.ok(status.length > 0 && status.every(([key, value]) => key === DRIFT_STATUS_KEY && value === undefined), JSON.stringify(status));
	assert.equal(await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, ctx), undefined);
});

test("R3-6 drift ignores every node_modules status entry but still counts real changes and lookalike paths", SLOW, async () => {
	resetShared();
	const repo = makeRepo();
	// No .gitignore coverage: status -uall reports each file under node_modules/.
	fs.writeFileSync(path.join(repo.root, ".gitignore"), "");
	git(repo.root, "add", "-A");
	git(repo.root, "commit", "-q", "-m", "drop gitignore");
	git(repo.root, "update-ref", "refs/remotes/origin/main", git(repo.root, "rev-parse", "HEAD"));
	fs.mkdirSync(path.join(repo.root, "node_modules", "pkg"), { recursive: true });
	fs.writeFileSync(path.join(repo.root, "node_modules", "pkg", "index.js"), "x\n");
	fs.writeFileSync(path.join(repo.root, "node_modules", "other.js"), "x\n");

	let drift = await detectGitDrift({ cwd: repo.root, exec: fakeExec() });
	assert.deepEqual(
		{ hasDrift: drift.hasDrift, behind: drift.behind, unpushedWt: drift.unpushedWt, dirtyWt: drift.dirtyWt, unknownWt: drift.unknownWt },
		{ hasDrift: false, behind: 0, unpushedWt: 0, dirtyWt: 0, unknownWt: 0 },
		JSON.stringify(drift),
	);

	fs.writeFileSync(path.join(repo.root, "notes.txt"), "real change\n");
	drift = await detectGitDrift({ cwd: repo.root, exec: fakeExec() });
	assert.equal(drift.dirtyWt, 1, JSON.stringify(drift));
	assert.ok(drift.contextBlock?.includes("1 uncommitted file"), drift.contextBlock);

	fs.unlinkSync(path.join(repo.root, "notes.txt"));
	fs.mkdirSync(path.join(repo.root, "node_modules_backup"), { recursive: true });
	fs.writeFileSync(path.join(repo.root, "node_modules_backup", "x.txt"), "x\n");
	fs.mkdirSync(path.join(repo.root, "src", "node_modules"), { recursive: true });
	fs.writeFileSync(path.join(repo.root, "src", "node_modules", "x.js"), "x\n");
	drift = await detectGitDrift({ cwd: repo.root, exec: fakeExec() });
	assert.equal(drift.dirtyWt, 1, JSON.stringify(drift));
	assert.ok(drift.contextBlock?.includes("2 uncommitted files"), drift.contextBlock);
});

test("R3-3: untrusted branch names (straddling secret, control chars, markup, 40k chars, 25 worktrees) stay inside a sealed 600-byte block", async () => {
	const st = resetShared();
	const mainDir = path.join(tmp, `fakemain${++seq}`);
	const common = path.join(mainDir, ".git");
	fs.mkdirSync(common, { recursive: true });
	const secret = `ghp_${"A".repeat(40)}`;
	const evilBranch = `feat/<script>&-${"a".repeat(14)}-${secret}-${"y".repeat(40_000)}`;
	const toks = [`worktree ${mainDir}`, `HEAD ${"a".repeat(40)}`, "branch refs/heads/main", ""];
	for (let i = 1; i <= 25; i++) toks.push(`worktree ${path.join(tmp, `fakewt${i}`)}`, `HEAD ${"b".repeat(40)}`, `branch refs/heads/${evilBranch}`, "");
	const porcelain = toks.join("\0");
	const exec = async (bin, args, opts) => {
		if (bin === "gh") return { code: 0, stdout: "[]", stderr: "" };
		const a = args.join(" ");
		if (args[0] === "worktree") return { code: 0, stdout: porcelain, stderr: "" };
		if (a.includes("status")) return { code: 0, stdout: opts.cwd === mainDir ? "" : "?? x\0", stderr: "" };
		if (a.includes("@{upstream}")) return { code: 1, stdout: "", stderr: "no upstream" };
		if (args[0] === "rev-list") return { code: 0, stdout: a.includes("HEAD..") ? "0\n" : "1\n", stderr: "" };
		if (a.includes("--show-toplevel") && a.includes("--git-dir")) return { code: 0, stdout: `${common}\n${common}\n${mainDir}\n`, stderr: "" };
		if (a.includes("--show-toplevel")) return { code: 0, stdout: `${common}\n${mainDir}\n`, stderr: "" };
		if (a.includes("--git-dir") && a.includes("--git-common-dir")) return { code: 0, stdout: `${common}\n${common}\n`, stderr: "" };
		if (a.includes("--git-common-dir")) return { code: 0, stdout: `${common}\n`, stderr: "" };
		if (a.includes("--git-dir")) return { code: 0, stdout: `${common}\n`, stderr: "" };
		if (a.includes("--abbrev-ref")) return { code: 0, stdout: "main\n", stderr: "" };
		if (a.includes("for-each-ref")) return { code: 0, stdout: "", stderr: "" };
		return { code: 1, stdout: "", stderr: "unhandled" };
	};
	const handlers = wire({ exec });
	const { ctx } = makeCtx(mainDir, "S-evil");
	await startSession(handlers, ctx);
	await st.inFlight;
	const injected = await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, ctx);
	const block = injected?.message?.content ?? "";
	assert.ok(block.startsWith("<xiegent-git-drift>"), block.slice(0, 80));
	assert.ok(block.endsWith("</xiegent-git-drift>"), block.slice(-80));
	assert.ok(block.endsWith("Archive stale ones with the user command /worktrees archive <name>.\n</xiegent-git-drift>"), block);
	assert.ok(Buffer.byteLength(block, "utf8") <= MAX_DRIFT_BLOCK_BYTES, `bytes=${Buffer.byteLength(block, "utf8")}`);
	assert.ok(block.includes("&lt;script&gt;&amp;"), block);
	assert.match(block, /^- \d+ more worktrees?$/m, block);
	assert.equal(block.includes(""), false, "control chars stripped");
	assert.equal(block.includes("\0"), false, "NUL stripped");
	assert.equal(block.includes("ghp_"), false, "the secret is redacted on the whole raw string before truncation");
	assert.equal(block.includes("AAAAAAAA"), false, "no secret tail leaks across the truncation boundary");
	assert.ok(block.includes("REDACTED"), `the porcelain-carried secret reached the redactor: ${block}`);
	// NUL cannot survive NUL-delimited porcelain, so the complete raw fixture (NUL + straddling secret +
	// 40k tail) is asserted directly against the sanitizer the block builder uses.
	const clean = sanitizeDriftField(`feat/<script>&\x07\0-${"a".repeat(14)}-${secret}-${"y".repeat(40_000)}`, 40);
	assert.ok(clean.includes("&lt;script&gt;&amp;"), clean);
	assert.equal(clean.includes("\0"), false, "NUL stripped from the raw fixture");
	assert.equal(clean.includes("\x07"), false, "control chars stripped from the raw fixture");
	assert.equal(clean.includes("ghp_"), false, "no secret front fragment: redaction runs on the whole raw string before truncation");
	assert.equal(clean.includes("AAAAAAAA"), false, "no secret tail leaks across the truncation boundary");
	assert.ok(clean.includes("REDACTED"), clean);
	assert.ok(clean.endsWith("…"), clean);
});

test("drift item lines suggest the archive command only for uncommitted, non-main worktrees whose name survives sanitizing unchanged", async () => {
	resetShared();
	const mainDir = path.join(tmp, `fakemain${++seq}`);
	const common = path.join(mainDir, ".git");
	fs.mkdirSync(common, { recursive: true });
	const shortName = `short${seq}`;
	const longName = `long-${"n".repeat(30)}${seq}`;
	const pushOnly = `pushonly${seq}`;
	const dirty = new Set([mainDir, path.join(tmp, shortName), path.join(tmp, longName)]);
	const toks = [`worktree ${mainDir}`, `HEAD ${"a".repeat(40)}`, "branch refs/heads/main", ""];
	for (const name of [shortName, longName, pushOnly]) toks.push(`worktree ${path.join(tmp, name)}`, `HEAD ${"b".repeat(40)}`, `branch refs/heads/feat-x`, "");
	let porcelain = toks.join("\0");
	const exec = async (bin, args, opts) => {
		if (bin === "gh") return { code: 0, stdout: "[]", stderr: "" };
		const a = args.join(" ");
		if (args[0] === "worktree") return { code: 0, stdout: porcelain, stderr: "" };
		if (a.includes("status")) return { code: 0, stdout: dirty.has(opts.cwd) ? "?? x\0" : "", stderr: "" };
		if (a.includes("@{upstream}")) return { code: 1, stdout: "", stderr: "no upstream" };
		if (args[0] === "rev-list") return { code: 0, stdout: a.includes("HEAD..") ? "0\n" : opts.cwd === mainDir ? "0\n" : "1\n", stderr: "" };
		if (a.includes("--show-toplevel") && a.includes("--git-dir")) return { code: 0, stdout: `${common}\n${common}\n${mainDir}\n`, stderr: "" };
		if (a.includes("--show-toplevel")) return { code: 0, stdout: `${common}\n${mainDir}\n`, stderr: "" };
		if (a.includes("--git-dir") && a.includes("--git-common-dir")) return { code: 0, stdout: `${common}\n${common}\n`, stderr: "" };
		if (a.includes("--git-common-dir")) return { code: 0, stdout: `${common}\n`, stderr: "" };
		if (a.includes("--git-dir")) return { code: 0, stdout: `${common}\n`, stderr: "" };
		if (a.includes("--abbrev-ref")) return { code: 0, stdout: "main\n", stderr: "" };
		if (a.includes("for-each-ref")) return { code: 0, stdout: "", stderr: "" };
		return { code: 1, stdout: "", stderr: "unhandled" };
	};
	const block = (await detectGitDrift({ cwd: mainDir, exec })).contextBlock ?? "";
	const lines = block.split("\n");
	const lineFor = (prefix) => lines.find((l) => l.startsWith(prefix)) ?? assert.fail(`no line for ${prefix}: ${block}`);
	assert.equal(lineFor(`- ${shortName} `), `- ${shortName} (feat-x): 1 unpushed commit, 1 uncommitted file → /worktrees archive ${shortName}`);
	assert.equal(lineFor(`- ${longName.slice(0, 31)}`), `- ${longName.slice(0, 31)}… (feat-x): 1 unpushed commit, 1 uncommitted file`, "a name cut by sanitizing is not a usable archive name");
	assert.equal(lineFor(`- ${pushOnly} `), `- ${pushOnly} (feat-x): 1 unpushed commit`, "unpushed-only has nothing to archive");
	assert.equal(lineFor(`- fakemain${seq} `), `- fakemain${seq} (main): 1 uncommitted file`, "archive refuses the main worktree");
	assert.equal(lines.filter((l) => l.includes("→ /worktrees archive ")).length, 1, block);
	assert.ok(block.endsWith("Archive stale ones with the user command /worktrees archive <name>.\n</xiegent-git-drift>"), block);
	assert.ok(Buffer.byteLength(block, "utf8") <= MAX_DRIFT_BLOCK_BYTES, `bytes=${Buffer.byteLength(block, "utf8")}`);

	toks.push(`worktree ${path.join(tmp, "other", shortName)}`, `HEAD ${"c".repeat(40)}`, "branch refs/heads/other", "");
	porcelain = toks.join("\0");
	const ambiguous = (await detectGitDrift({ cwd: mainDir, exec })).contextBlock ?? "";
	assert.ok(ambiguous.includes(`- ${shortName} (feat-x): 1 unpushed commit, 1 uncommitted file\n`), ambiguous);
	assert.ok(!ambiguous.includes(`→ /worktrees archive ${shortName}`), ambiguous);
});

test("module copies share one state object; an idle-open worktree registered via copy 1 survives copy 2's reaper", async () => {
	const st = resetShared();
	const copy1 = await import(new URL("../extensions/shared/git-lifecycle.ts?instance=1", import.meta.url).href);
	const copy2 = await import(new URL("../extensions/shared/git-lifecycle.ts?instance=2", import.meta.url).href);
	assert.equal(copy1.GIT_LIFECYCLE_KEY, GIT_LIFECYCLE_KEY);
	assert.ok(Object.is(copy1.getGitLifecycleState(), st));
	assert.ok(Object.is(copy2.getGitLifecycleState(), copy1.getGitLifecycleState()));
	const repo = makeRepo();
	const wt = addWt(repo, "idleopen", "feat/idleopen");
	copy1.getGitLifecycleState().taskProvider = { snapshot: () => ({ paths: [wt], branches: ["feat/idleopen"] }) };
	ageWorktrees(repo.root); // #95: past both idle limits, so only the rule under test decides
	const exec2 = async (bin, args, opts) =>
		bin === "gh"
			? { code: 0, stdout: JSON.stringify([{ number: 1, headRefOid: repo.baseSha }]), stderr: "" }
			: copy2.defaultExecRunner(bin, args, opts);
	const report = await copy2.runSafeReaper({ cwd: repo.root, exec: exec2 });
	assert.equal(fs.existsSync(wt), true, JSON.stringify(report));
	resetShared();
});

test("createWorktree lease barrier: a held lifecycle lock refuses creation and cleans up; a free lock confirms the lease", async () => {
	resetShared();
	const repo = makeRepo();
	// A dead owner's lock younger than STALE_LOCK_MIN_AGE_MS is still held (#83 reclaims only older ones).
	const lockPath = placeLock(repo.root, 999999, Date.now());
	const held = await createWorktree({ cwd: repo.root, taskId: "leaseheld", lockTimeoutMs: 50, lockPollMs: 5, pidAlive: () => false });
	assert.equal(held.ok, false);
	assert.ok(held.error.includes("stale-lifecycle-lock"), held.error);
	assert.equal(held.error.split(lockPath).length - 1, 1, `the lock file is named once: ${held.error}`);
	assert.ok(held.error.includes("XIEGENT_GIT_LIFECYCLE=off"), held.error);
	const wtPath = path.join(path.dirname(repo.root), ".xiegent-worktrees", path.basename(repo.root), "leaseheld");
	assert.equal(fs.existsSync(wtPath), false, "a worktree created before the refused barrier is cleaned up");
	assert.equal(git(repo.root, "branch", "--format=%(refname:short)").includes("xiegent/task-leaseheld"), false);

	fs.unlinkSync(lockPath);
	const ok = await createWorktree({ cwd: repo.root, taskId: "leaseok", lockTimeoutMs: 1000, lockPollMs: 5 });
	assert.equal(ok.ok, true, JSON.stringify(ok));
	const leases = fs.readdirSync(path.join(repo.root, ".git", "xiegent-leases"));
	assert.ok(leases.some((n) => n.endsWith(".json")), `a confirmed lease file exists: ${leases.join(",")}`);
});

test("xiegent-task registers its active-worktree provider on the shared state at init", async () => {
	const st = resetShared();
	const root = path.join(tmp, "taskcopy");
	fs.cpSync(new URL("../extensions/", import.meta.url), path.join(root, "extensions"), { recursive: true });
	const stub = (name, code) => {
		const dir = path.join(root, "node_modules", ...name.split("/"));
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
		fs.writeFileSync(path.join(dir, "index.js"), code);
	};
	stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
	stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
	stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ retries: 0 }));
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedDepth = process.env.PI_TASK_DEPTH;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_TASK_DEPTH;
	try {
		const { default: factory } = await import(`${pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href}?copy=ux1`);
		const handlers = {};
		factory(
			{
				on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
				registerTool: () => {},
				registerCommand: () => {},
				registerMessageRenderer: () => {},
				sendMessage: async () => {},
			},
			{ sessionRoot: path.join(root, "sessions"), autoReview: false },
		);
		assert.equal(typeof st.taskProvider?.snapshot, "function", "the provider is assigned in place on the shared state");
		assert.deepEqual(st.taskProvider.snapshot(), { paths: [], branches: [] });
		const ctx = { hasUI: false, cwd: root, ui: { notify() {}, setWidget() {} } };
		await Promise.all((handlers.session_shutdown ?? []).map((fn) => fn({ reason: "quit" }, ctx)));
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedDepth === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = savedDepth;
		resetShared();
	}
});
