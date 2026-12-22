// Waits removed from the user's path at session start and per prompt:
// - extensions/xiegent-memory/sync-pull.ts: the memory repo's network `git fetch` runs without blocking the
//   event loop (it froze the whole UI for the round trip at every session start).
// - extensions/xiegent-ux/git-lifecycle/index.ts: once the drift block went in, a prompt no longer waits up to
//   500 ms for a rescan in flight.
// Real git repositories, a real bare remote and the real extension factory; the slow remote is an
// `uploadpack` program that sleeps before serving.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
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

test("a memory write started during a slow fetch does not wait for it; the pull then merges under the lock", async () => {
	const { pcA, pcB } = await slowRemote(4);
	const pull = pullMemory(pcB, { sessionKey: "s-write", checkRemote: async () => ({ ok: true }) });
	await new Promise((r) => setTimeout(r, 300));
	const t0 = Date.now();
	const written = await applyBatch(pcB, [{ scope: "global", target: "notes/during-pull.md", action: "add", text: "During\nthe pull", cwd: tmpDir("xpull-async-cwd-") }]);
	const writeMs = Date.now() - t0;
	assert.deepEqual(written.files, ["global/notes/during-pull.md"]);
	assert.ok(writeMs < 1500, `the write waited for the 4 s fetch (${writeMs} ms)`);
	const pulled = await pull;
	// HEAD moved after the fetch, so the check under the lock sees a merge, not a fast-forward.
	assert.equal(pulled.status, "merged", JSON.stringify(pulled));
	assert.equal(pulled.ahead, true, "the merge commit and the write are not on the remote yet");
	git(pcB, "merge-base", "--is-ancestor", git(pcA, "rev-parse", "HEAD"), "HEAD");
	assert.equal(git(pcB, "ls-tree", "--name-only", "-r", "HEAD", "--", "global/notes").split("\n").sort().join(","), "global/notes/during-pull.md,global/notes/from-a.md");
});

test("the store lock stays free while a fetch waits on an unreachable remote", async (t) => {
	const { pcB } = await slowRemote(6);
	const pull = pullMemory(pcB, { sessionKey: "s-unreachable", timeoutMs: 2000, checkRemote: async () => ({ ok: true }) });
	await new Promise((r) => setTimeout(r, 300));
	const t0 = performance.now();
	const lock = await acquireLock(pcB);
	const ms = performance.now() - t0;
	assert.equal(releaseLock(pcB, lock.token), true);
	t.diagnostic(`lock wait during the fetch: ${ms.toFixed(1)} ms`);
	assert.ok(ms < 100, `a write waited ${ms.toFixed(1)} ms for the fetch`);
	assert.equal((await pull).status, "offline");
});

test("a ref lock held by another fetch of the same home is skipped silently, not reported offline", async () => {
	const { pcA, pcB } = await slowRemote(0);
	const refLock = path.join(pcB, ".git", "refs", "remotes", "origin", "main.lock");
	fs.writeFileSync(refLock, "");
	const held = await pullMemory(pcB, { sessionKey: "s-reflock", checkRemote: async () => ({ ok: true }) });
	assert.deepEqual(held, { status: "skipped-locked", keptCopies: [] });
	// Older than 10 minutes: a crashed git's leftover, named once per session so the user can remove it.
	const old = new Date(Date.now() - 11 * 60_000);
	fs.utimesSync(refLock, old, old);
	const stale = await pullMemory(pcB, { sessionKey: "s-reflock", checkRemote: async () => ({ ok: true }) });
	assert.equal(stale.status, "skipped-locked", JSON.stringify(stale));
	assert.match(stale.notice ?? "", /refs[\\/]remotes[\\/]origin[\\/]main\.lock; remove that file/);
	const again = await pullMemory(pcB, { sessionKey: "s-reflock", checkRemote: async () => ({ ok: true }) });
	assert.deepEqual(again, { status: "skipped-locked", keptCopies: [] });
	fs.rmSync(refLock);
	const free = await pullMemory(pcB, { sessionKey: "s-reflock", checkRemote: async () => ({ ok: true }) });
	assert.equal(free.status, "fast-forward", JSON.stringify(free));
	assert.equal(free.ahead, undefined);
	assert.equal(git(pcB, "rev-parse", "HEAD"), git(pcA, "rev-parse", "HEAD"));

	git(pcB, "config", "remote.origin.uploadpack", "sleep 3; git-upload-pack");
	const offline = await pullMemory(pcB, { sessionKey: "s-reflock-off", timeoutMs: 500, checkRemote: async () => ({ ok: true }) });
	assert.equal(offline.status, "offline", JSON.stringify(offline));
	assert.ok(offline.notice, "an unreachable remote still notifies");
});

test("a lock file named by the remote's text is never offered for removal unless it lies in the git folder", async () => {
	const { pcB } = await slowRemote(0);
	const old = new Date(Date.now() - 11 * 60_000);
	const outside = path.join(tmpDir("xpull-async-lockfile-"), "yarn.lock");
	const inside = path.join(pcB, ".git", "packed-refs.lock");
	for (const f of [outside, inside]) {
		fs.writeFileSync(f, "");
		fs.utimesSync(f, old, old);
	}
	const pullSaying = (file, sessionKey) => {
		git(pcB, "config", "remote.origin.uploadpack", `echo "error: cannot lock ref: Unable to create '${file}': File exists." >&2; false`);
		return pullMemory(pcB, { sessionKey, checkRemote: async () => ({ ok: true }) });
	};
	assert.deepEqual(await pullSaying(outside, "s-lock-out"), { status: "skipped-locked", keptCopies: [] });
	const res = await pullSaying(inside, "s-lock-in");
	assert.equal(res.status, "skipped-locked");
	assert.match(res.notice ?? "", /packed-refs\.lock; remove that file/);
});

test("an up-to-date pull reports ahead only while local commits are missing from the remote", async () => {
	const { pcB } = await slowRemote(0);
	const pull = () => pullMemory(pcB, { sessionKey: "s-ahead", checkRemote: async () => ({ ok: true }) });
	assert.equal((await pull()).status, "fast-forward");
	assert.deepEqual(await pull(), { status: "up-to-date", keptCopies: [] });
	await applyBatch(pcB, [{ scope: "global", target: "notes/local.md", action: "add", text: "Local\nonly", cwd: tmpDir("xpull-async-cwd-") }]);
	assert.deepEqual(await pull(), { status: "up-to-date", keptCopies: [], ahead: true });
	git(pcB, "push", "-q", "origin", "HEAD:main");
	assert.deepEqual(await pull(), { status: "up-to-date", keptCopies: [] });
});

test("two pulls of one home at the same time: neither reports offline, and HEAD ends at the remote", async () => {
	const { pcA, pcB } = await slowRemote(1);
	const opts = (sessionKey) => ({ sessionKey, checkRemote: async () => ({ ok: true }) });
	const results = await Promise.all([pullMemory(pcB, opts("s-two-a")), pullMemory(pcB, opts("s-two-b"))]);
	for (const r of results) {
		assert.ok(["fast-forward", "up-to-date", "skipped-locked"].includes(r.status), JSON.stringify(r));
		assert.equal(r.notice, undefined);
	}
	assert.equal(git(pcB, "rev-parse", "HEAD"), git(pcA, "rev-parse", "HEAD"));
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

test("git-lifecycle: the first prompt does not wait for the scan either", async () => {
	const handlers = wireLifecycle({ driftInjected: false, inFlight: new Promise(() => {}) });
	const t0 = Date.now();
	assert.equal(await handlers.before_agent_start[0]({ prompt: ELIGIBLE, messageType: "user" }, { cwd: process.cwd() }), undefined);
	const ms = Date.now() - t0;
	assert.ok(ms < 200, `the first prompt waited ${ms} ms`);
});
