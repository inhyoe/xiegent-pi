// Regression tests for personal role-table lock recovery, ownership protection through commit/cleanup,
// and cleanup error isolation in extensions/xiegent-task/role-mapping-store.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { tmpDir } from "./tmp.mjs";
import { readPersonal, savePersonal } from "../extensions/xiegent-task/role-mapping-store.ts";

function setup(content = { roles: {} }) {
	const root = tmpDir("xg-role-lock-");
	const dir = path.join(root, "agent");
	const home = path.join(root, "home");
	fs.mkdirSync(dir, { recursive: true });
	fs.mkdirSync(home, { recursive: true });
	const file = path.join(dir, "role-model-table.json");
	fs.writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
	return { root, dir, home, file, lock: `${file}.lock`, reclaim: `${file}.lock.reclaim` };
}

function getDeadPid() {
	const child = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true });
	if (typeof child.pid === "number" && child.pid > 0) {
		try {
			process.kill(child.pid, 0);
		} catch (e) {
			if (e && e.code === "ESRCH") return child.pid;
		}
	}
	return 2147483640;
}

const makeOld = (filePath, msAgo = 3600_000) => {
	const t = new Date(Date.now() - msAgo);
	fs.utimesSync(filePath, t, t);
};

const putBackend = (tag) => (json) => ({
	...json,
	roles: { ...(json.roles && typeof json.roles === "object" ? json.roles : {}), backend: { hard: [tag], other: [tag] } },
});

test("finding #2: interrupted reclaim left by a dead process or expired empty/corrupt reclaim is recovered, while a live reclaimer is protected", () => {
	const deadPid = getDeadPid();

	// 1) Dead reclaimer left both stale .lock and .lock.reclaim behind -> recovered even when reclaim mtime is fresh
	const s1 = setup();
	fs.writeFileSync(s1.lock, JSON.stringify({ token: "dead-lock", pid: deadPid, hostname: os.hostname() }));
	makeOld(s1.lock);
	fs.writeFileSync(s1.reclaim, JSON.stringify({ token: "dead-reclaim", pid: deadPid, hostname: os.hostname() }));
	const snap1 = readPersonal(s1.dir, s1.home);
	assert.equal(snap1.ok, true);
	assert.deepEqual(savePersonal(snap1.snap, putBackend("m-dead-reclaim"), () => true), { ok: true });
	assert.deepEqual(JSON.parse(fs.readFileSync(s1.file, "utf8")).roles.backend.hard, ["m-dead-reclaim"]);
	assert.deepEqual(fs.readdirSync(s1.dir), ["role-model-table.json"]);

	// 2) Reclaimer killed before writing owner JSON (stale empty .lock.reclaim) and corrupt stale .lock.reclaim -> recovered
	for (const payload of ["", "{ corrupt"]) {
		const s2 = setup();
		fs.writeFileSync(s2.lock, "");
		makeOld(s2.lock);
		fs.writeFileSync(s2.reclaim, payload);
		makeOld(s2.reclaim);
		const snap2 = readPersonal(s2.dir, s2.home);
		assert.equal(snap2.ok, true);
		assert.deepEqual(savePersonal(snap2.snap, putBackend("m-stale-reclaim"), () => true), { ok: true });
		assert.deepEqual(JSON.parse(fs.readFileSync(s2.file, "utf8")).roles.backend.hard, ["m-stale-reclaim"]);
		assert.deepEqual(fs.readdirSync(s2.dir), ["role-model-table.json"]);
	}

	// 3) Positive control: live reclaimer holding .lock.reclaim (even if old) is never evicted; stale .lock stays untouched
	const s3 = setup();
	fs.writeFileSync(s3.lock, "");
	makeOld(s3.lock);
	const liveReclaim = JSON.stringify({ token: "live-reclaim", pid: process.pid, hostname: os.hostname() });
	fs.writeFileSync(s3.reclaim, liveReclaim);
	makeOld(s3.reclaim);
	const snap3 = readPersonal(s3.dir, s3.home);
	assert.equal(snap3.ok, true);
	assert.deepEqual(savePersonal(snap3.snap, putBackend("m-blocked"), () => true), { ok: false, error: "busy" });
	assert.equal(fs.existsSync(s3.lock), true, "stale lock stays untouched while a live reclaimer holds the mutex");
	assert.equal(fs.readFileSync(s3.reclaim, "utf8"), liveReclaim, "live reclaimer mutex is preserved");
});

test("finding #3: live writer's lock is never stolen even when old; corrupt and dead-pid locks behave safely", () => {
	const deadPid = getDeadPid();

	// 1) Active writer A pauses past STALE_LOCK_MS -> writer B must not steal A's live lock
	const s1 = setup();
	const snapA = readPersonal(s1.dir, s1.home);
	const snapB = readPersonal(s1.dir, s1.home);
	assert.equal(snapA.ok && snapB.ok, true);
	let resB;
	const resA = savePersonal(snapA.snap, putBackend("from-A"), () => {
		makeOld(s1.lock);
		resB = savePersonal(snapB.snap, putBackend("from-B"), () => true);
		return true;
	});
	assert.deepEqual(resB, { ok: false, error: "busy" }, "second writer must not steal a live writer's lock");
	assert.deepEqual(resA, { ok: true });
	assert.deepEqual(JSON.parse(fs.readFileSync(s1.file, "utf8")).roles.backend.hard, ["from-A"]);
	assert.deepEqual(fs.readdirSync(s1.dir), ["role-model-table.json"]);

	// 2) Corrupt lock: fresh -> busy, stale -> recovered
	const s2 = setup();
	fs.writeFileSync(s2.lock, "{ not-json");
	assert.deepEqual(savePersonal(readPersonal(s2.dir, s2.home).snap, putBackend("m-corrupt"), () => true), { ok: false, error: "busy" });
	makeOld(s2.lock);
	assert.deepEqual(savePersonal(readPersonal(s2.dir, s2.home).snap, putBackend("m-corrupt"), () => true), { ok: true });
	assert.deepEqual(JSON.parse(fs.readFileSync(s2.file, "utf8")).roles.backend.hard, ["m-corrupt"]);

	// 3) Dead-PID lock (even with fresh mtime) -> recovered immediately
	const s3 = setup();
	fs.writeFileSync(s3.lock, JSON.stringify({ token: "dead-holder", pid: deadPid, hostname: os.hostname() }));
	assert.deepEqual(savePersonal(readPersonal(s3.dir, s3.home).snap, putBackend("m-dead"), () => true), { ok: true });
	assert.deepEqual(JSON.parse(fs.readFileSync(s3.file, "utf8")).roles.backend.hard, ["m-dead"]);
	assert.deepEqual(fs.readdirSync(s3.dir), ["role-model-table.json"]);
});

test("finding #3: old writer that lost its lock refuses to rename and never deletes the new holder's lock", () => {
	// Case A: B took over and already committed before A resumed -> A must not overwrite B's file
	const s1 = setup();
	const snapA = readPersonal(s1.dir, s1.home);
	const snapB = readPersonal(s1.dir, s1.home);
	assert.equal(snapA.ok && snapB.ok, true);
	let resB;
	const resA = savePersonal(snapA.snap, putBackend("stale-A"), () => {
		fs.unlinkSync(s1.lock);
		resB = savePersonal(snapB.snap, putBackend("winner-B"), () => true);
		return true;
	});
	assert.deepEqual(resB, { ok: true });
	assert.deepEqual(resA, { ok: false, error: "conflict" });
	assert.deepEqual(JSON.parse(fs.readFileSync(s1.file, "utf8")).roles.backend.hard, ["winner-B"]);
	assert.deepEqual(fs.readdirSync(s1.dir), ["role-model-table.json"], "stale writer's temp file is cleaned up");

	// Case B: B currently holds a new lock when A resumes -> A must not overwrite file or unlink B's lock
	const s2 = setup({ roles: { backend: { hard: ["orig"], other: ["orig"] } } });
	const snap2 = readPersonal(s2.dir, s2.home);
	assert.equal(snap2.ok, true);
	const newLockContent = JSON.stringify({ token: "holder-B", pid: process.pid, hostname: os.hostname() });
	const res2 = savePersonal(snap2.snap, putBackend("stale-A"), () => {
		fs.writeFileSync(s2.lock, newLockContent);
		return true;
	});
	assert.deepEqual(res2, { ok: false, error: "conflict" });
	assert.deepEqual(JSON.parse(fs.readFileSync(s2.file, "utf8")).roles.backend.hard, ["orig"]);
	assert.equal(fs.readFileSync(s2.lock, "utf8"), newLockContent, "new holder's lock must stay intact");
	assert.deepEqual(fs.readdirSync(s2.dir).sort(), ["role-model-table.json", "role-model-table.json.lock"]);

	// Case C: live reclaim mutex held during commit -> A cannot prove ownership under mutex, does not rename
	const s3 = setup({ roles: { backend: { hard: ["orig"], other: ["orig"] } } });
	const snap3 = readPersonal(s3.dir, s3.home);
	assert.equal(snap3.ok, true);
	const liveReclaim = JSON.stringify({ token: "other-reclaim", pid: process.pid, hostname: os.hostname() });
	const res3 = savePersonal(snap3.snap, putBackend("blocked-A"), () => {
		fs.writeFileSync(s3.reclaim, liveReclaim);
		return true;
	});
	assert.deepEqual(res3, { ok: false, error: "busy" });
	assert.deepEqual(JSON.parse(fs.readFileSync(s3.file, "utf8")).roles.backend.hard, ["orig"]);
	assert.equal(fs.readFileSync(s3.reclaim, "utf8"), liveReclaim, "other holder's reclaim mutex stays intact");
});

test("a change during verification survives the final rename check", () => {
	const s = setup();
	const before = readPersonal(s.dir, s.home).snap;
	const result = savePersonal(before, putBackend("stale"), () => {
		fs.writeFileSync(s.file, '{"keep":"external"}');
		return true;
	});
	assert.deepEqual(result, { ok: false, error: "conflict" });
	assert.equal(fs.readFileSync(s.file, "utf8"), '{"keep":"external"}');
	assert.deepEqual(fs.readdirSync(s.dir), ["role-model-table.json"]);
});

test("exclusive temp creation failure does not delete another writer's file", (t) => {
	const s = setup();
	const open = fs.openSync;
	let collision;
	t.mock.method(fs, "openSync", (file, flags, ...rest) => {
		if (flags === "wx" && String(file).endsWith(".tmp")) {
			collision = file;
			fs.writeFileSync(file, "someone else's temp");
		}
		return open(file, flags, ...rest);
	});
	assert.deepEqual(savePersonal(readPersonal(s.dir, s.home).snap, putBackend("new"), () => true), { ok: false, error: "write-failed" });
	assert.equal(fs.readFileSync(collision, "utf8"), "someone else's temp");
	assert.equal(fs.existsSync(s.lock), false);
});

test("finding #4: cleanup failure after successful rename never masks { ok: true }", (t) => {
	const s = setup({ roles: { backend: { hard: ["before"], other: ["before"] } } });
	const snap = readPersonal(s.dir, s.home);
	assert.equal(snap.ok, true);

	const origUnlink = fs.unlinkSync;
	t.mock.method(fs, "unlinkSync", (target) => {
		if (target === s.lock) {
			const err = Object.assign(new Error("simulated lock cleanup error"), { code: "ERR_FS_EISDIR" });
			throw err;
		}
		return origUnlink(target);
	});

	const res = savePersonal(snap.snap, putBackend("after-rename"), () => true);
	assert.deepEqual(res, { ok: true }, "committed save must still return { ok: true } when lock cleanup throws");
	assert.deepEqual(JSON.parse(fs.readFileSync(s.file, "utf8")).roles.backend.hard, ["after-rename"]);
	assert.equal(fs.existsSync(s.reclaim), false, "reclaim mutex is still cleaned up");
});

test("finding #4: temp cleanup failure never masks failure result and still releases the lock", () => {
	const s = setup({ roles: { backend: { hard: ["before"], other: ["before"] } } });
	const snap = readPersonal(s.dir, s.home);
	assert.equal(snap.ok, true);

	let tmpPath;
	const res = savePersonal(snap.snap, putBackend("rejected"), () => {
		const tmpName = fs.readdirSync(s.dir).find((name) => name.endsWith(".tmp"));
		assert.ok(tmpName, "expected exclusive temp file before verify");
		tmpPath = path.join(s.dir, tmpName);
		fs.unlinkSync(tmpPath);
		fs.mkdirSync(tmpPath); // force non-recursive temp removal to throw EISDIR / ERR_FS_EISDIR
		return false;
	});
	assert.deepEqual(res, { ok: false, error: "verify-failed" }, "temp cleanup failure must not override verify-failed");
	assert.deepEqual(JSON.parse(fs.readFileSync(s.file, "utf8")).roles.backend.hard, ["before"]);
	assert.equal(fs.existsSync(s.lock), false, "lock must still be released even when temp cleanup fails");
	assert.equal(fs.existsSync(s.reclaim), false, "reclaim mutex must not remain");
	if (tmpPath && fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { recursive: true, force: true });
});
