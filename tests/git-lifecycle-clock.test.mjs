import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { acquireLifecycleLock, RECLAIM_GATE_MAX_AGE_MS, STALE_LOCK_MIN_AGE_MS, writeSessionLease } from "../extensions/shared/git-lifecycle.ts";
import { tmpDir } from "./tmp.mjs";

const epoch = 1_700_000_000_000;
const writeRecord = (file, token, role, createdAt) =>
	fs.writeFileSync(file, JSON.stringify({ v: 1, pid: 12345, token, role, createdAt }));

test("lease wait survives a forward wall-clock adjustment while its owner releases", async (t) => {
	const dir = tmpDir("xiegent-lease-clock-");
	const lock = path.join(dir, "xiegent-lifecycle.lock");
	writeRecord(lock, "live", "reaper", epoch);
	let wall = epoch;
	t.mock.method(Date, "now", () => wall);
	let release;
	try {
		const result = await writeSessionLease({
			cwd: dir, commonGitDir: dir, paths: [], branches: [], env: {}, sessionToken: "lease-clock",
			now: () => wall, lockTimeoutMs: 1000, lockPollMs: 2,
			pidAlive: () => {
				if (!release) {
					wall += 60_000;
					release = setImmediate(() => fs.unlinkSync(lock));
				}
				return true;
			},
		});
		assert.equal(result.ok, true, JSON.stringify(result));
	} finally {
		if (release) clearImmediate(release);
	}
});

test("retaking a gate after stale nested-gate cleanup stamps the new publication", () => {
	const dir = tmpDir("xiegent-gate-clock-");
	const lock = path.join(dir, "xiegent-lifecycle.lock");
	const gate = lock + ".reclaim.old";
	writeRecord(lock, "old", "reaper", epoch - STALE_LOCK_MIN_AGE_MS - 1);
	writeRecord(gate, "abandoned", "reclaim", epoch - RECLAIM_GATE_MAX_AGE_MS - 1);
	let wall = epoch;
	let observed;
	const handle = acquireLifecycleLock({
		commonGitDir: dir, role: "activate", now: () => wall, pidAlive: () => false,
		fsOps: { unlinkSync(file) {
			if (file === lock) observed = JSON.parse(fs.readFileSync(gate, "utf8")).createdAt;
			fs.unlinkSync(file);
			if (file === gate && observed === undefined) wall += RECLAIM_GATE_MAX_AGE_MS + 1;
		} },
	});
	try {
		assert.ok(handle);
		assert.equal(observed, epoch + RECLAIM_GATE_MAX_AGE_MS + 1);
	} finally {
		handle?.release();
	}
});
