// Who owns the memory store lock (extensions/xiegent-memory/store.ts acquireLock). An owner is dead when its process
// is gone or when this machine was started again after the lock was written (its pid, alive or not, is someone else's
// now); a lock from older code, without a platform, is never proven dead; the wait runs on the monotonic clock; a
// refusal names the lock file and how to clear it. Temp stores only.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { test } from "node:test";
import { acquireLock, ensureRepo, lockPath, readLock, reclaimMarkerPath, releaseLock } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

function freshHome() {
	const home = tmpDir("xmem-owner-");
	ensureRepo(home);
	return home;
}

/** Writes a lock on this host owned by this process (a pid that is certainly alive), unless `fields` says otherwise. */
function writeLock(home, fields = {}) {
	const info = { pid: process.pid, hostname: os.hostname(), token: "owner", platform: process.platform, ...fields };
	fs.writeFileSync(lockPath(home), JSON.stringify(info));
	return info;
}

/** The uptime a lock holds when it was written an hour deeper into an earlier boot. */
const EARLIER_BOOT = os.uptime() + 3_600;

/** The lock is taken well inside a 5 s wait. */
async function takenAtOnce(home) {
	const t0 = performance.now();
	const lock = await acquireLock(home, 5_000);
	const elapsed = performance.now() - t0;
	assert.equal(releaseLock(home, lock.token), true);
	assert.ok(elapsed < 4500, `took over after ${elapsed} ms: the lock wait ran out first`);
}

/** The lock is refused after the wait and the file still holds the same token. */
async function refusedAndKept(home, info) {
	await assert.rejects(acquireLock(home, 200), /the memory store is locked/);
	assert.equal(readLock(home)?.token, info.token, "the lock was removed or replaced");
	fs.rmSync(lockPath(home));
}

test("a live pid in a lock written before the last boot is a reused pid: the lock is taken over at once", async () => {
	const home = freshHome();
	writeLock(home, { token: "reused", uptime: EARLIER_BOOT });
	await takenAtOnce(home);
});

test("the same live pid in a lock of this boot, or without an uptime, is still refused and kept", async () => {
	const home = freshHome();
	for (const fields of [{ uptime: os.uptime() }, { uptime: os.uptime() + 5 }, {}, { uptime: "9e9" }]) {
		await refusedAndKept(home, writeLock(home, { token: "live", ...fields }));
	}
});

test("a wall clock that jumps past the machine's whole uptime does not make a live owner's lock old", async () => {
	const home = freshHome();
	const lock = await acquireLock(home, 0);
	const realNow = Date.now;
	Date.now = () => realNow() + os.uptime() * 1000 + 3_600_000;
	try {
		await refusedAndKept(home, lock);
	} finally {
		Date.now = realNow;
	}
});

test("an old lock without a platform is never taken over: its pid may belong to another system on the same host name", async () => {
	const home = freshHome();
	let pid = 1 << 22;
	for (;;) {
		try {
			process.kill(pid, 0);
			pid += 7919;
		} catch (e) {
			if (e.code === "ESRCH") break;
			pid += 7919;
		}
	}
	for (const fields of [{ pid }, { pid: process.pid }, { pid, uptime: EARLIER_BOOT }]) {
		const info = writeLock(home, { token: "old", platform: undefined, ...fields });
		assert.equal(readLock(home)?.platform, undefined);
		await refusedAndKept(home, info);
	}
});

test("a dead owner's lock with a leftover takeover marker is tried once: the refusal comes within the wait plus one attempt", async () => {
	const home = freshHome();
	let pid = 1 << 22;
	for (;;) {
		try {
			process.kill(pid, 0);
			pid += 7919;
		} catch (e) {
			if (e.code === "ESRCH") break;
			pid += 7919;
		}
	}
	const info = writeLock(home, { token: "dead-marked", pid });
	// A reclaimer that crashed between creating its marker and removing it.
	fs.writeFileSync(reclaimMarkerPath(home, info.token), "");
	const waitMs = 1_000;
	// One attempt waits DEAD_OWNER_SETTLE_MS (store.ts) for the dead owner's last git.
	const attemptMs = process.platform === "win32" ? 2_000 : 200;
	const t0 = performance.now();
	await assert.rejects(acquireLock(home, waitMs), /the memory store is locked/);
	const elapsed = performance.now() - t0;
	assert.ok(elapsed >= waitMs - 50, `refused after only ${elapsed} ms`);
	assert.ok(elapsed < waitMs + attemptMs + 1_500, `waited ${elapsed} ms for a ${waitMs} ms wait`);
	assert.equal(readLock(home)?.token, info.token, "the lock was removed without its marker");
	fs.rmSync(reclaimMarkerPath(home, info.token));
	fs.rmSync(lockPath(home));
});

test("a lock from another platform or another host is never taken over, even from an earlier boot", async () => {
	for (const fields of [{ platform: process.platform === "win32" ? "linux" : "win32" }, { hostname: `${os.hostname()}-other` }]) {
		const home = freshHome();
		await refusedAndKept(home, writeLock(home, { token: "foreign", uptime: EARLIER_BOOT, ...fields }));
	}
});

for (const jump of [10_000, -10_000]) {
	test(`the lock wait runs on the monotonic clock: a wall clock jump of ${jump / 1000} s neither ends it early nor stretches it`, async () => {
		const home = freshHome();
		const info = writeLock(home, { token: "live" });
		const realNow = Date.now;
		let calls = 0;
		Date.now = () => realNow() + (++calls > 1 ? jump : 0);
		const t0 = performance.now();
		try {
			await assert.rejects(acquireLock(home, 400), /the memory store is locked/);
		} finally {
			Date.now = realNow;
		}
		const elapsed = performance.now() - t0;
		assert.ok(elapsed >= 350, `refused after only ${elapsed} ms`);
		assert.ok(elapsed < 3000, `waited ${elapsed} ms for a 400 ms wait`);
		assert.equal(readLock(home)?.token, info.token);
		fs.rmSync(lockPath(home));
	});
}

test("a refused lock says how to clear it: only after checking the pid of a live owner", async () => {
	const other = `${os.hostname()}-other`;
	for (const [write, ending] of [
		[(home) => writeLock(home, { token: "live" }), (file) => `Pid ${process.pid} is running: try again later. Only when that process is not pi (its pid was reused), remove the lock with: rm ${file}`],
		[(home) => writeLock(home, { token: "far", hostname: other }), (file) => `If no memory write is still running on ${other}, remove the lock with: rm ${file}`],
		[(home) => fs.writeFileSync(lockPath(home), ""), (file) => `If no memory write is still running, remove the lock with: rm ${file}`],
	]) {
		const home = freshHome();
		write(home);
		await assert.rejects(acquireLock(home, 100), (err) => {
			assert.ok(err.message.endsWith(`. ${ending(lockPath(home))}`), err.message);
			return true;
		});
		assert.ok(fs.existsSync(lockPath(home)), "the refused lock was removed");
		fs.rmSync(lockPath(home));
	}
});
