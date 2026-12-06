// Waits removed from the user's path at session start and per prompt:
// - extensions/xiegent-memory/sync-pull.ts: the memory repo's network `git fetch` runs without blocking the
//   event loop (it froze the whole UI for the round trip at every session start).
// - extensions/xiegent-ux/git-lifecycle/index.ts: once the drift block went in, a prompt no longer waits up to
//   500 ms for a rescan in flight.
// Real git repositories, a real bare remote and the real extension factory; the slow remote is an
// `uploadpack` program that sleeps before serving.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, test } from "node:test";
import { PORTABLE_ENV_STATE_KEY } from "../extensions/shared/portable-env.ts";
import { acquireLock, applyBatch, ensureRepo, markPullHoldingLock, releaseLock } from "../extensions/xiegent-memory/store.ts";
import { pullMemory } from "../extensions/xiegent-memory/sync-pull.ts";
import { gitLifecycleExtension } from "../extensions/xiegent-ux/git-lifecycle/index.ts";
import { tmpDir } from "./tmp.mjs";

const clearPortableState = () => delete globalThis[PORTABLE_ENV_STATE_KEY];
beforeEach(clearPortableState);
afterEach(clearPortableState);

function git(cwd, ...args) {
	return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

/** pcA pushes a new note; pcB's fetch goes through an upload-pack that sleeps `seconds` first. */
async function slowRemote(seconds) {
	const bare = tmpDir("xpull-async-bare-");
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "--bare", "-q"], { cwd: bare, stdio: ["ignore", "pipe", "pipe"] });
	const pcA = tmpDir("xpull-async-a-");
	ensureRepo(pcA);
	git(pcA, "remote", "add", "origin", bare);
	git(pcA, "push", "-qu", "origin", "main");
	const pcB = tmpDir("xpull-async-b-");
	execFileSync("git", ["clone", "-q", "-b", "main", bare, pcB], { stdio: ["ignore", "pipe", "pipe"] });
	await applyBatch(pcA, [{ scope: "global", target: "notes/from-a.md", action: "add", text: "From A\nbody", cwd: tmpDir("xpull-async-cwd-") }]);
	git(pcA, "push", "-q", "origin", "main");
	git(pcB, "config", "remote.origin.uploadpack", `sleep ${seconds}; git-upload-pack`);
	return { pcA, pcB };
}

/** Counts event-loop ticks while `run` is pending. */
async function ticksDuring(run) {
	let ticks = 0;
	const iv = setInterval(() => ticks++, 10);
	const t0 = Date.now();
	try {
		const result = await run();
		return { result, ticks, ms: Date.now() - t0 };
	} finally {
		clearInterval(iv);
	}
}

test("pullMemory keeps the event loop running while the network fetch waits", async () => {
	const { pcA, pcB } = await slowRemote(2);
	const { result, ticks, ms } = await ticksDuring(() => pullMemory(pcB, { sessionKey: "s-async", checkRemote: async () => ({ ok: true }) }));
	assert.equal(result.status, "fast-forward", JSON.stringify(result));
	assert.equal(git(pcB, "rev-parse", "HEAD"), git(pcA, "rev-parse", "HEAD"));
	assert.ok(ms >= 1800, `the fetch went through the sleeping upload-pack (${ms} ms)`);
	// A synchronous fetch lets no timer fire during the 2 s sleep; 60 ticks is about 1 s even at Windows' 15.6 ms timer.
	assert.ok(ticks >= 60, `the event loop ticked only ${ticks} times in ${ms} ms`);
});

test("pullMemory ends a fetch at its timeout as offline, at once, and releases the store lock", async () => {
	const { pcB } = await slowRemote(6);
	const t0 = Date.now();
	const res = await pullMemory(pcB, { sessionKey: "s-timeout", timeoutMs: 500, checkRemote: async () => ({ ok: true }) });
	const ms = Date.now() - t0;
	assert.equal(res.status, "offline", JSON.stringify(res));
	assert.ok(ms < 4000, `the timed-out fetch returned after ${ms} ms`);
	const lock = await acquireLock(pcB, 0);
	assert.equal(releaseLock(pcB, lock.token), true);
});

test("a memory write started during a slow fetch waits for the pull, then succeeds (the lock wait is not spent on it)", async () => {
	// 6 s fetch: longer than a write's 5 s lock wait, shorter than the 10 s fetch timeout.
	const { pcA, pcB } = await slowRemote(6);
	const pull = pullMemory(pcB, { sessionKey: "s-write", checkRemote: async () => ({ ok: true }) });
	await new Promise((r) => setTimeout(r, 300));
	const write = applyBatch(pcB, [{ scope: "global", target: "notes/during-pull.md", action: "add", text: "During\nthe pull", cwd: tmpDir("xpull-async-cwd-") }]);
	const [pulled, written] = await Promise.all([pull, write]);
	assert.equal(pulled.status, "fast-forward", JSON.stringify(pulled));
	assert.deepEqual(written.files, ["global/notes/during-pull.md"]);
	// The write came after the pull: its commit sits on top of A's pushed note.
	assert.equal(git(pcB, "rev-parse", "HEAD~1"), git(pcA, "rev-parse", "HEAD"));
});

test("a memory write started in the same tick as the pull also waits for it (no gap before the pull is marked)", async () => {
	const { pcA, pcB } = await slowRemote(6);
	const pull = pullMemory(pcB, { sessionKey: "s-write-0", checkRemote: async () => ({ ok: true }) });
	const write = applyBatch(pcB, [{ scope: "global", target: "notes/same-tick.md", action: "add", text: "Same\ntick", cwd: tmpDir("xpull-async-cwd-") }]);
	const [pulled, written] = await Promise.all([pull, write]);
	assert.equal(pulled.status, "fast-forward", JSON.stringify(pulled));
	assert.deepEqual(written.files, ["global/notes/same-tick.md"]);
	assert.equal(git(pcB, "rev-parse", "HEAD~1"), git(pcA, "rev-parse", "HEAD"));
});

test("a second pull that gets skipped-locked does not hide the first: a write after it still waits for the first", async () => {
	const { pcA, pcB } = await slowRemote(6);
	const first = pullMemory(pcB, { sessionKey: "s-two-a", checkRemote: async () => ({ ok: true }) });
	await new Promise((r) => setTimeout(r, 300));
	const second = await pullMemory(pcB, { sessionKey: "s-two-b", checkRemote: async () => ({ ok: true }) });
	assert.equal(second.status, "skipped-locked", JSON.stringify(second));
	const write = applyBatch(pcB, [{ scope: "global", target: "notes/after-second.md", action: "add", text: "After\nthe second pull", cwd: tmpDir("xpull-async-cwd-") }]);
	const [pulled, written] = await Promise.all([first, write]);
	assert.equal(pulled.status, "fast-forward", JSON.stringify(pulled));
	assert.deepEqual(written.files, ["global/notes/after-second.md"]);
	assert.equal(git(pcB, "rev-parse", "HEAD~1"), git(pcA, "rev-parse", "HEAD"));
});

test("a write waits for a pull that never ends only up to pullWaitMs, then takes the free lock", async () => {
	const home = tmpDir("xpull-async-cap-");
	ensureRepo(home);
	markPullHoldingLock(home, new Promise(() => {}));
	const t0 = Date.now();
	const lock = await acquireLock(home, 200, { pullWaitMs: 300 });
	const ms = Date.now() - t0;
	assert.equal(releaseLock(home, lock.token), true);
	assert.ok(ms >= 250 && ms < 3000, `the write waited ${ms} ms`);
});

test("pullMemory with timeoutMs 0 has no timeout, as spawnSync had", async () => {
	const { pcA, pcB } = await slowRemote(1);
	const res = await pullMemory(pcB, { sessionKey: "s-zero", timeoutMs: 0, checkRemote: async () => ({ ok: true }) });
	assert.equal(res.status, "fast-forward", JSON.stringify(res));
	assert.equal(git(pcB, "rev-parse", "HEAD"), git(pcA, "rev-parse", "HEAD"));
});

const ELIGIBLE =
	"설정 화면이 처음 열릴 때 2초 넘게 걸리는 렌더링 지연을 없애줘. 대상 파일은 src/settings.ts이고, 공개 API는 바꾸지 말고, npm test로 확인해줘.";

function wireLifecycle(state) {
	const handlers = {};
	gitLifecycleExtension({ state })({ on: (name, handler) => ((handlers[name] ??= []).push(handler), () => {}) });
	return handlers;
}

test("git-lifecycle: after the drift block went in, a prompt does not wait for a rescan in flight", async () => {
	const handlers = wireLifecycle({ driftInjected: true, inFlight: new Promise(() => {}) });
	const t0 = Date.now();
	assert.equal(await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, { cwd: process.cwd() }), undefined);
	const ms = Date.now() - t0;
	assert.ok(ms < 200, `the prompt waited ${ms} ms`);
});

test("git-lifecycle: before the drift block went in, the first prompt still waits briefly for the scan", async () => {
	const handlers = wireLifecycle({ driftInjected: false, inFlight: new Promise(() => {}) });
	const t0 = Date.now();
	assert.equal(await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, { cwd: process.cwd() }), undefined);
	const ms = Date.now() - t0;
	assert.ok(ms >= 400, `the first prompt waited only ${ms} ms`);
});
