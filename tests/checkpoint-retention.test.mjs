import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { cleanupStores, KEEP_DAYS } from "../extensions/xiegent-checkpoint/checkpoint.ts";

const DAY = 86_400_000;
const NOW = 20 * DAY;
const root = path.resolve("virtual-checkpoints");
const old = NOW - (KEEP_DAYS + 1) * DAY;
const recent = NOW - DAY;
const stats = (mtimeMs, isDir = false, ino = 10) => ({
	mtimeMs, dev: 1, ino,
	isDirectory: () => isDir,
	isFile: () => !isDir,
});
const err = (code) => Object.assign(new Error(code), { code });

function cleanupFixture(t, stores, logs = new Map()) {
	const removed = [];
	const stat = (file) => {
		const rel = path.relative(root, file);
		const entry = stores.get(rel) ?? logs.get(rel);
		if (entry === undefined) throw err("ENOENT");
		if (entry instanceof Error) throw entry;
		return typeof entry === "function" ? entry() : entry;
	};
	t.mock.method(fs, "readdirSync", (dir) => {
		assert.equal(dir, root);
		return [...stores.keys()];
	});
	t.mock.method(fs, "lstatSync", stat);
	t.mock.method(fs, "statSync", stat);
	t.mock.method(fs, "rmSync", (dir, opts) => {
		assert.ok(stores.has(path.relative(root, dir)));
		assert.deepEqual(opts, { recursive: true, force: true });
		removed.push(path.basename(dir)); // record intent only; never delete
	});
	syncBuiltinESMExports();
	try {
		return { count: cleanupStores(root, NOW), removed };
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
}

test("recent journal appends keep their checkpoint even with an old directory", (t) => {
	const stores = new Map(["turn-active", "backup-active", "result-active", "expired", "fresh-dir"].map((name) => [
		name, stats(name === "fresh-dir" ? recent : old, true),
	]));
	const logs = new Map([
		[path.join("turn-active", "turns.jsonl"), stats(recent)],
		[path.join("backup-active", "backups.jsonl"), stats(recent)],
		[path.join("result-active", "after.jsonl"), stats(recent)],
		[path.join("expired", "turns.jsonl"), stats(old)],
	]);
	assert.deepEqual(cleanupFixture(t, stores, logs), { count: 1, removed: ["expired"] });
});

test("legacy empty checkpoints can expire; uncertain activity is preserved", (t) => {
	const stores = new Map(["empty", "unreadable", "not-a-journal", "bad-clock"].map((name) => [name, stats(old, true)]));
	const logs = new Map([
		[path.join("unreadable", "turns.jsonl"), err("EACCES")],
		[path.join("not-a-journal", "backups.jsonl"), stats(old, true)],
		[path.join("bad-clock", "after.jsonl"), stats(NaN)],
	]);
	assert.deepEqual(cleanupFixture(t, stores, logs), { count: 1, removed: ["empty"] });
});

test("recheck keeps a newly active or replaced checkpoint; exact expiry is unchanged", (t) => {
	let calls = 0, replaced = 0;
	const stores = new Map([
		["became-active", stats(old, true)],
		["replaced", () => stats(old, true, ++replaced)],
		["expiry-boundary", stats(NOW - KEEP_DAYS * DAY, true)],
	]);
	const logs = new Map([[path.join("became-active", "after.jsonl"), () => stats(++calls === 1 ? old : recent)]]);
	assert.deepEqual(cleanupFixture(t, stores, logs), { count: 1, removed: ["expiry-boundary"] });
});
