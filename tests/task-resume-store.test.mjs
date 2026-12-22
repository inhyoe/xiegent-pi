// The task session store on its own (extensions/xiegent-task/session-store.ts): the index.json lock
// that keeps two lead sessions' read-modify-write from dropping each other's entry, retention counted
// from the last use instead of only from creation, and `touch`. No pi and no extension factory here:
// the store is imported directly and driven through its public API, with the lock file itself used as
// the seam for the concurrent cases (a child process, so the lock really is cross-process).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SLOW } from "./slow.mjs";
import { fileURLToPath } from "node:url";
import { tmpDir } from "./tmp.mjs";

import { BREAK_NAME, LOCK_NAME, RETENTION_DAYS, createSessionStore, withIndexLock } from "../extensions/xiegent-task/session-store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
// fileURLToPath, not URL.pathname: on Windows a pathname keeps a leading slash before the drive letter.
const storePath = fileURLToPath(new URL("../extensions/xiegent-task/session-store.ts", import.meta.url));

// Lock waiting and stale breaking run in the store's own process, so a helper process that merely
// imports the store cannot show them; the lock file itself is the seam either way.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One record plus the session file `put` insists on, so the entry is indexable. */
function record(dir, sessionId, createdAt) {
	fs.writeFileSync(path.join(dir, `2026-01-01T00-00-00_${sessionId}.jsonl`), "{}\n");
	return {
		sessionId,
		target: "agent:backend",
		description: `task ${sessionId}`,
		cwd: dir,
		parentSessionId: "1a2b3c4d",
		createdAt,
	};
}

const indexOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
const indexFileOf = (dir) => path.join(dir, "index.json");
const lockFile = (dir) => path.join(dir, LOCK_NAME);
const breakFile = (dir) => path.join(dir, BREAK_NAME);
const setMtime = (p, ms) => fs.utimesSync(p, ms / 1000, ms / 1000);
/** Leftover copies of a lock that was moved aside for a break/release. */
const movedLocks = (dir) => fs.readdirSync(dir).filter((name) => name.endsWith(".breaking"));

/** A child process that imports the store, announces "started" and then calls put. */
function spawnPutter(dir, key, sessionId) {
	const script = path.join(dir, "putter.mjs");
	// Lines joined, not one template: a template keeps no `\n` inside its own body.
	const childSrc = [
		'import fs from "node:fs";',
		'import path from "node:path";',
		'import { pathToFileURL } from "node:url";',
		"const [mod, dir, key, sessionId] = process.argv.slice(2);",
		"const { createSessionStore } = await import(pathToFileURL(mod).href);",
		"const store = createSessionStore({ dir });",
		'fs.writeFileSync(path.join(dir, "2026-01-01T00-00-00_" + sessionId + ".jsonl"), JSON.stringify({}) + "\\n");',
		'console.log("started");',
		'const ok = store.put(key, { sessionId, target: "agent:child", description: "child put", cwd: dir, parentSessionId: "1a2b3c4d", createdAt: Date.now() });',
		"console.log(JSON.stringify({ ok }));",
	].join("\n");
	fs.writeFileSync(script, childSrc);
	const child = spawn(process.execPath, [script, storePath, dir, key, sessionId], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	const lines = [];
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		for (const line of chunk.split("\n")) if (line.trim()) lines.push(line);
	});
	child.stderr.setEncoding("utf8");
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
	return {
		lines,
		exited,
		get stderr() {
			return stderr;
		},
		waitForLine: async (predicate, timeoutMs = 5000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				const found = lines.find(predicate);
				if (found) return found;
				await sleep(20);
			}
			throw new Error(`no matching line within ${timeoutMs}ms; got ${JSON.stringify(lines)} ${stderr}`);
		},
	};
}

// ---- (a) the index lock ---------------------------------------------------------------------

test("a put that starts while the lock is held does not drop the other writer's entry", async () => {
	const dir = tmpDir("xg-store-lock-");
	const a = createSessionStore({ dir });
	const b = createSessionStore({ dir });
	// A finished a put; B is a second instance on the same dir (another lead session).
	assert.equal(a.put("t1@1a2b3c4d", record(dir, "task-a", Date.now())), true);
	assert.equal(fs.existsSync(lockFile(dir)), false, "a finished put leaves no lock file");
	assert.deepEqual(b.keys(), ["t1@1a2b3c4d"]);

	// The lock file is the seam: it is what a writer holds through its read-modify-write, so B's put
	// must not rename anything while it exists (that rename would write a snapshot taken before A).
	fs.writeFileSync(lockFile(dir), "");
	const child = spawnPutter(dir, "t2@1a2b3c4d", "task-b");
	await child.waitForLine((line) => line === "started");
	await sleep(200);
	assert.equal(child.lines.length, 1, "put must not write while the lock is held");
	assert.deepEqual(Object.keys(indexOf(dir)), ["t1@1a2b3c4d"]);

	fs.unlinkSync(lockFile(dir)); // A's write is done and it releases
	const result = JSON.parse(await child.waitForLine((line) => line.startsWith("{")));
	assert.equal(result.ok, true);
	assert.equal(await child.exited, 0);
	// B's put re-read the index under the lock, so A's entry is still there next to it.
	assert.deepEqual(Object.keys(indexOf(dir)).sort(), ["t1@1a2b3c4d", "t2@1a2b3c4d"]);
	assert.equal(fs.existsSync(lockFile(dir)), false);
});

test("a put blocked on the lock finishes once the holder releases it", async () => {
	const dir = tmpDir("xg-store-wait-");
	const store = createSessionStore({ dir });
	const rec = record(dir, "task-c", Date.now());
	fs.writeFileSync(lockFile(dir), "");
	// A child process drops the lock after a delay; it announces that the timer is armed, so the put
	// below is started only once the holder really exists.
	const releaser = path.join(dir, "releaser.mjs");
	fs.writeFileSync(
		releaser,
		[
			'import fs from "node:fs";',
			'console.log("armed");',
			"setTimeout(() => { try { fs.unlinkSync(process.argv[2]); } catch {} }, 300);",
		].join("\n"),
	);
	const child = spawn(process.execPath, [releaser, lockFile(dir)], { stdio: ["ignore", "pipe", "ignore"] });
	await new Promise((resolve) => child.stdout.once("data", resolve));
	const startedAt = Date.now();
	const ok = store.put("t3@1a2b3c4d", rec);
	const waited = Date.now() - startedAt;
	assert.equal(ok, true);
	assert.ok(waited >= 150, `put returned after ${waited}ms: it did not wait for the lock`);
	await new Promise((resolve) => child.on("exit", resolve));
	assert.deepEqual(Object.keys(indexOf(dir)), ["t3@1a2b3c4d"]);
	assert.equal(fs.existsSync(lockFile(dir)), false);
});

test("a lock file older than 10 s is broken instead of blocking the write", () => {
	const dir = tmpDir("xg-store-stale-");
	const warnings = [];
	const store = createSessionStore({ dir, warn: (m) => warnings.push(m) });
	fs.writeFileSync(lockFile(dir), "");
	setMtime(lockFile(dir), Date.now() - 11_000); // the holder died 11 s ago
	const startedAt = Date.now();
	const ok = store.put("t4@1a2b3c4d", record(dir, "task-d", Date.now()));
	const took = Date.now() - startedAt;
	assert.equal(ok, true);
	assert.ok(took < 1000, `a stale lock cost ${took}ms: it was waited on instead of broken`);
	assert.deepEqual(Object.keys(indexOf(dir)), ["t4@1a2b3c4d"]);
	assert.deepEqual(warnings, []);
});

test("a lock held past the wait budget makes put return false, warn, and leave index.json untouched", () => {
	const dir = tmpDir("xg-store-busy-");
	const warnings = [];
	const store = createSessionStore({ dir, warn: (m) => warnings.push(m) });
	assert.equal(store.put("t5@1a2b3c4d", record(dir, "task-e", Date.now())), true);
	const refused = record(dir, "task-f", Date.now()); // its session file exists; only the index write is refused
	const before = fs.readFileSync(path.join(dir, "index.json"), "utf8");
	const beforeFiles = fs.readdirSync(dir).sort();
	fs.writeFileSync(lockFile(dir), ""); // a live holder that never releases inside the budget
	const startedAt = Date.now();
	const ok = store.put("t6@1a2b3c4d", refused);
	const took = Date.now() - startedAt;
	assert.equal(ok, false);
	assert.ok(took >= 1900 && took < 5000, `gave up after ${took}ms instead of the ~2 s budget`);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /locked/);
	assert.equal(fs.readFileSync(path.join(dir, "index.json"), "utf8"), before, "index.json changed without the lock");
	// The holder's lock is not stolen and no temp file is left behind.
	assert.equal(fs.existsSync(lockFile(dir)), true);
	const leftovers = fs.readdirSync(dir).filter((n) => n.endsWith(".tmp"));
	assert.deepEqual(leftovers, []);
	assert.deepEqual(fs.readdirSync(dir).sort(), [...beforeFiles, LOCK_NAME].sort(), "the refused put wrote no index and left no temp file");
	fs.unlinkSync(lockFile(dir));
	assert.equal(store.remove("t6@1a2b3c4d"), false, "the refused put indexed nothing");
});

test("remove takes the same lock: it is refused while a live lock is held", () => {
	const dir = tmpDir("xg-store-remove-");
	const warnings = [];
	const store = createSessionStore({ dir, warn: (m) => warnings.push(m) });
	assert.equal(store.put("t7@1a2b3c4d", record(dir, "task-g", Date.now())), true);
	fs.writeFileSync(lockFile(dir), "");
	assert.equal(store.remove("t7@1a2b3c4d"), false);
	assert.deepEqual(Object.keys(indexOf(dir)), ["t7@1a2b3c4d"]);
	assert.match(warnings[0], /locked/);
	fs.unlinkSync(lockFile(dir));
	assert.equal(store.remove("t7@1a2b3c4d"), true);
	assert.deepEqual(Object.keys(indexOf(dir)), []);
});

/** Spawns a node script, collecting its stdout lines, for the lock cases that need a second process. */
function spawnNode(script, args) {
	const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
	const lines = [];
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		for (const line of chunk.split("\n")) if (line.trim()) lines.push(line);
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
	return {
		lines,
		exited,
		get stderr() {
			return stderr;
		},
		waitForLine: async (predicate, timeoutMs = 5000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				const found = lines.find(predicate);
				if (found) return found;
				await sleep(20);
			}
			throw new Error(`no matching line within ${timeoutMs}ms; got ${JSON.stringify(lines)} ${stderr}`);
		},
	};
}

test("release leaves a lock file that no longer holds its own token", () => {
	const dir = tmpDir("xg-store-own-");
	const warnings = [];
	let replaced = 0;
	// Another (broken) writer replaces the lock content while this holder is inside it. The hook does it at the
	// same point on every run, so the case no longer waits on a second process waking up in time (#272).
	const store = createSessionStore({
		dir,
		warn: (m) => warnings.push(m),
		lockHooks: {
			beforeCommit: (lock) => {
				fs.writeFileSync(lock, "foreign-token");
				replaced++;
			},
		},
	});
	// The lock it held is gone, so the write is refused: overwriting an index another writer now owns is
	// exactly the lost update the lock exists to prevent.
	assert.equal(store.put("te@1a2b3c4d", record(dir, "task-o", Date.now())), false);
	assert.ok(replaced >= 1, "the lock was never replaced: nothing was proved");
	assert.equal(store.get("te@1a2b3c4d"), undefined, "a refused write left its entry in the index");
	assert.match(warnings.join("\n"), /took .* before the index was written/, `warnings: ${JSON.stringify(warnings)}`);
	// The lock no longer named this holder, so it is not this holder's to delete.
	assert.equal(fs.readFileSync(lockFile(dir), "utf8"), "foreign-token");
});

test("a fresh foreign lock is never broken while it is replaced under the waiter", async () => {
	const dir = tmpDir("xg-store-fresh-");
	const warnings = [];
	const store = createSessionStore({ dir, warn: (m) => warnings.push(m) });
	const rec = record(dir, "task-p", Date.now());
	// A holder that keeps publishing a *fresh* lock file (a new token every few ms, each version
	// replacing the previous one): none of them is ever 10 s old, so none may be unlinked. The holder
	// publishes before it announces itself, keeps the file present the whole time (a rename, never a
	// delete) and reports any version of its own that went missing before it replaced it.
	const holder = path.join(dir, "holder.mjs");
	fs.writeFileSync(
		holder,
		`import fs from "node:fs";
const lock = process.argv[2];
const busy = (e) => ["EPERM", "EBUSY", "EACCES", "EEXIST"].includes(e.code);
// Replace the lock in one step, retrying while a reader has the old file open (Windows).
const publish = (token) => {
	const tmp = lock + "." + token + ".tmp";
	fs.writeFileSync(tmp, token);
	for (let attempt = 0; ; attempt++) {
		try {
			fs.renameSync(tmp, lock);
			return;
		} catch (e) {
			if (!busy(e) || attempt > 2000) throw e;
			const until = Date.now() + 2;
			while (Date.now() < until) {}
		}
	}
};
let previous;
let n = 0;
// Before replacing its own version, the holder checks that version is still there.
const step = () => {
	if (previous !== undefined) {
		let held;
		try {
			held = fs.readFileSync(lock, "utf8");
		} catch {
			held = undefined;
		}
		if (held !== previous) console.log(JSON.stringify({ stolen: previous, held }));
	}
	previous = "owner-" + n;
	publish(previous);
	n++;
};
step();
console.log("armed");
const deadline = Date.now() + 2600;
while (Date.now() < deadline) {
	const until = Date.now() + 15;
	while (Date.now() < until) {}
	step();
}
`,
	);
	const child = spawnNode(holder, [lockFile(dir)]);
	await child.waitForLine((line) => line === "armed");
	const startedAt = Date.now();
	const ok = store.put("tf@1a2b3c4d", rec);
	const took = Date.now() - startedAt;
	await child.exited;
	assert.equal(ok, false, "a lock that is always fresh must never be broken");
	assert.ok(took >= 1900, `put gave up after ${took}ms instead of waiting out its budget`);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /locked/);
	assert.deepEqual(child.lines.filter((line) => line.startsWith("{")), [], "the waiter deleted a fresh lock");
	assert.deepEqual(store.keys(), [], "nothing was written without the lock");
	assert.ok(fs.existsSync(lockFile(dir)), "the holder's lock file is still there");
});

test("a lock that disappears during the wait is retried, not broken as stale", async () => {	const dir = tmpDir("xg-store-gone-");
	const warnings = [];
	const store = createSessionStore({ dir, warn: (m) => warnings.push(m) });
	fs.writeFileSync(lockFile(dir), "another-writer");
	// It vanishes without being 10 s old, from another process because the retry loop blocks this one.
	// A missing lock is simply retried (the create is the whole recovery), so the put still lands.
	const deleter = path.join(dir, "deleter.mjs");
	fs.writeFileSync(
		deleter,
		[
			'import fs from "node:fs";',
			'console.log("armed");',
			"setTimeout(() => { try { fs.unlinkSync(process.argv[2]); } catch {} }, 150);",
		].join("\n"),
	);
	const child = spawnNode(deleter, [lockFile(dir)]);
	await child.waitForLine((line) => line === "armed");
	const startedAt = Date.now();
	assert.equal(store.put("tg@1a2b3c4d", record(dir, "task-q", Date.now())), true);
	const took = Date.now() - startedAt;
	await child.exited;
	assert.ok(took >= 100 && took < 1900, `the put returned after ${took}ms: it did not retry the vanished lock`);
	assert.deepEqual(warnings, []);
	assert.deepEqual(Object.keys(indexOf(dir)), ["tg@1a2b3c4d"]);
	assert.equal(fs.existsSync(lockFile(dir)), false);
});

// ---- (a2) the token check and the removal are one step: a lock retaken in that window survives --------

test("a stale lock retaken while it is being broken is restored, not deleted", () => {
	const dir = tmpDir("xg-store-race-break-");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(lockFile(dir), "dead-holder");
	setMtime(lockFile(dir), Date.now() - 11_000); // judged stale: the holder died 11 s ago
	const freshEntry = { sessionId: "task-r", target: "agent:child", description: "fresh", cwd: dir, parentSessionId: "1a2b3c4d", createdAt: Date.now() };
	let hookCalls = 0;
	const ran = withIndexLock(dir, undefined, () => "wrote", {
		// The window the race needs, made deterministic: the lock judged stale is released by its holder
		// and a new writer takes it, inside its own read-modify-write, before the judgement is acted on.
		beforeBreak: () => {
			hookCalls++;
			fs.unlinkSync(lockFile(dir));
			fs.writeFileSync(lockFile(dir), "fresh-writer");
			fs.writeFileSync(indexFileOf(dir), JSON.stringify({ "tb1@1a2b3c4d": freshEntry }));
		},
	});
	assert.equal(hookCalls, 1, "the stale lock was never judged: nothing was proved");
	assert.equal(fs.readFileSync(lockFile(dir), "utf8"), "fresh-writer", "the new holder's lock was deleted");
	assert.deepEqual(movedLocks(dir), [], "the moved copy of the lock was left behind");
	// The new holder still owns the lock, so this writer waited it out instead of writing inside it.
	assert.deepEqual(ran, { locked: false });
	assert.deepEqual(Object.keys(indexOf(dir)), ["tb1@1a2b3c4d"], "the new holder's entry was lost");
	// Once that holder releases, the retried writer's entry joins it instead of replacing it.
	fs.unlinkSync(lockFile(dir));
	const store = createSessionStore({ dir });
	assert.equal(store.put("tb2@1a2b3c4d", record(dir, "task-r2", Date.now())), true);
	assert.deepEqual(Object.keys(indexOf(dir)).sort(), ["tb1@1a2b3c4d", "tb2@1a2b3c4d"]);
	assert.equal(fs.existsSync(lockFile(dir)), false, "the last writer leaves no lock file");
});

test("a lock taken over while it is being released is not deleted by the old holder", () => {
	const dir = tmpDir("xg-store-race-release-");
	const store = createSessionStore({ dir });
	const recA = record(dir, "task-s", Date.now());
	const recB = record(dir, "task-t", Date.now());
	assert.equal(store.put("tc1@1a2b3c4d", recA), true);
	let hookCalls = 0;
	// The holder's write is done; the old holder's lock is broken as stale and retaken before it releases.
	const wrote = withIndexLock(
		dir,
		undefined,
		() => {
			const index = indexOf(dir);
			index["tc2@1a2b3c4d"] = recB;
			fs.writeFileSync(indexFileOf(dir), JSON.stringify(index));
			return true;
		},
		{
			beforeRelease: () => {
				hookCalls++;
				fs.unlinkSync(lockFile(dir));
				fs.writeFileSync(lockFile(dir), "fresh-writer");
			},
		},
	);
	assert.deepEqual(wrote, { locked: true, value: true });
	assert.equal(hookCalls, 1, "the release of the holder's own lock was never reached: nothing was proved");
	assert.equal(fs.readFileSync(lockFile(dir), "utf8"), "fresh-writer", "the new holder's lock was deleted by the old holder");
	assert.deepEqual(movedLocks(dir), [], "the moved copy of the lock was left behind");
	// Both writers' entries are on disk: the lock was never held by two writers at once.
	assert.deepEqual(Object.keys(indexOf(dir)).sort(), ["tc1@1a2b3c4d", "tc2@1a2b3c4d"]);
});

test("a commit under the removal mutex cannot be broken between its check and its rename", () => {
	const dir = tmpDir("xg-store-commit-atomic-");
	fs.mkdirSync(dir, { recursive: true });
	const entryOf = (name) => ({ sessionId: `task-${name}`, target: "agent:child", description: name, cwd: dir, parentSessionId: "1a2b3c4d", createdAt: 1 });
	const putEntry = (name) => {
		const index = fs.existsSync(indexFileOf(dir)) ? indexOf(dir) : {};
		index[name] = entryOf(name);
		fs.writeFileSync(indexFileOf(dir), JSON.stringify(index));
	};
	const warnings = { b: [], c: [] };
	let bCommitted = false;
	let cLanded = false;

	// B holds the lock and is already past the stale limit (a preempted process): a stale break is allowed to
	// take it. The attack runs in the window between B's ownership check and its rename, which is exactly
	// where the lost update lived: C breaks B's lock and writes its own entry.
	const b = withIndexLock(
		dir,
		(message) => warnings.b.push(message),
		(guard) => {
			guard.commit(() => {
				putEntry("b");
				bCommitted = true;
			});
			return "B wrote";
		},
		{
			afterCommitCheck: () => {
				setMtime(lockFile(dir), Date.now() - 11_000); // B's own lock is now stale by age
				// C is a second writer that judges B stale and breaks its lock, then writes.
				const c = withIndexLock(dir, undefined, () => {
					cLanded = true;
					putEntry("c");
					return "C wrote";
				});
				assert.deepEqual(c, { locked: false }, `C broke B's lock inside B's commit: ${JSON.stringify(c)}`);
				assert.equal(cLanded, false, "C wrote while B was committing");
				// B's lock is still in place after C's attempt: the mutex B's commit holds kept C out.
				assert.ok(fs.existsSync(lockFile(dir)), "C removed B's lock while B was committing");
			},
		},
	);
	assert.deepEqual(b, { locked: true, value: "B wrote" });
	assert.equal(bCommitted, true, "B never committed");
	assert.deepEqual(warnings.c, []);
	assert.deepEqual(warnings.b, []);
	// B's commit held the mutex, so C could not break the lock under it: B's write is the only one, and it
	// was not erased by a writer that broke the lock first.
	assert.deepEqual(Object.keys(indexOf(dir)), ["b"]);
	// Once B releases, C's retry lands on top of B's entry instead of replacing it.
	const retry = withIndexLock(dir, undefined, () => {
		putEntry("c");
		return "C wrote";
	});
	assert.deepEqual(retry, { locked: true, value: "C wrote" });
	assert.deepEqual(Object.keys(indexOf(dir)).sort(), ["b", "c"]);
	assert.equal(fs.existsSync(lockFile(dir)), false);
});

test("a writer whose lock was broken as stale before it committed writes nothing", () => {
	const dir = tmpDir("xg-store-stale-commit-");
	fs.mkdirSync(dir, { recursive: true });
	const otherEntry = { sessionId: "task-u", target: "agent:child", description: "the new holder's", cwd: dir, parentSessionId: "1a2b3c4d", createdAt: 1 };
	fs.writeFileSync(indexFileOf(dir), JSON.stringify({ "td0@1a2b3c4d": otherEntry }));
	const warnings = [];
	// A holder that was judged stale (it was slow) and whose lock is retaken while it is still between its
	// read and its write. Its write must not land: the new holder is the one allowed to rewrite the index.
	const ran = withIndexLock(
		dir,
		(message) => warnings.push(message),
		(guard) => {
			guard.assertOwned();
			return "committed";
		},
		{
			beforeCommit: () => {
				fs.unlinkSync(lockFile(dir));
				fs.writeFileSync(lockFile(dir), "fresh-writer");
			},
		},
	);
	assert.deepEqual(ran, { locked: false }, "a writer without the lock reported a committed write");
	assert.equal(warnings.length, 1, `expected one warning, got ${JSON.stringify(warnings)}`);
	assert.match(warnings[0], /nothing was written/);
	assert.equal(fs.readFileSync(lockFile(dir), "utf8"), "fresh-writer", "the new holder's lock was removed by the stale writer");
	assert.deepEqual(Object.keys(indexOf(dir)), ["td0@1a2b3c4d"], "the stale writer overwrote the new holder's index");
});

test("three writers: a stale break under a fresh lock never lets a second writer inside", () => {
	const dir = tmpDir("xg-store-three-");
	fs.mkdirSync(dir, { recursive: true });
	// Writer S died inside the lock 11 s ago: A will judge it stale.
	fs.writeFileSync(lockFile(dir), "S");
	setMtime(lockFile(dir), Date.now() - 11_000);
	const entryOf = (name) => ({ sessionId: `task-${name}`, target: "agent:child", description: name, cwd: dir, parentSessionId: "1a2b3c4d", createdAt: 1 });
	const putEntry = (name) => {
		const index = fs.existsSync(indexFileOf(dir)) ? indexOf(dir) : {};
		index[name] = entryOf(name);
		fs.writeFileSync(indexFileOf(dir), JSON.stringify(index));
	};
	// Every writer's fn bumps these, so "two inside at once" is visible instead of inferred from timing.
	const inside = { now: 0, max: 0 };
	const enter = () => {
		inside.now++;
		inside.max = Math.max(inside.max, inside.now);
	};
	const leave = () => inside.now--;
	const results = {};
	let aRan = false;
	let cRan = false;
	const warningsA = [];

	const a = withIndexLock(
		dir,
		(message) => warningsA.push(message),
		() => {
			aRan = true;
			return "A wrote";
		},
		{
			// A has judged S stale and has removed nothing yet. Here S's owner finishes and releases, writer B
			// takes the fresh lock and writes its entry, and writer C asks for the lock while B holds it. C must
			// not get in: with B's lock removed, C would write the index at the same time as B.
			beforeBreak: () => {
				fs.unlinkSync(lockFile(dir)); // S released its own lock
				fs.writeFileSync(lockFile(dir), "B"); // B acquired a fresh one
				putEntry("b"); // B is inside its read-modify-write
				runC();
			},
		},
	);
	function runC() {
		results.c = withIndexLock(dir, undefined, () => {
			cRan = true;
			enter();
			putEntry("c");
			leave();
			return "C wrote";
		});
	}

	// C was refused (B's lock is live), A never ran its fn: the break it judged was not its to apply.
	assert.deepEqual(results.c, { locked: false }, `C entered a lock B was holding: ${JSON.stringify(results.c)}`);
	assert.equal(cRan, false, "C wrote the index while B held the lock");
	assert.deepEqual(a, { locked: false }, `A wrote while B held the lock: ${JSON.stringify(a)}`);
	assert.equal(aRan, false, "A ran its write after losing the lock");
	assert.ok(warningsA.some((m) => /locked/.test(m)), `A never reported the lock: ${JSON.stringify(warningsA)}`);
	// A did not delete the lock B took.
	assert.equal(fs.readFileSync(lockFile(dir), "utf8"), "B", "A removed the fresh lock B was holding");
	assert.deepEqual(Object.keys(indexOf(dir)), ["b"], "C or A overwrote B's index");

	// B finishes its write and releases with its own token; then D writes on top of it.
	fs.unlinkSync(lockFile(dir));
	const d = withIndexLock(dir, undefined, () => {
		enter();
		putEntry("d");
		leave();
		return "D wrote";
	});
	assert.deepEqual(d, { locked: true, value: "D wrote" });
	// Every writer that reported a write is in the index, and none of them was ever inside with another.
	assert.deepEqual(Object.keys(indexOf(dir)).sort(), ["b", "d"]);
	assert.equal(inside.max, 1, "two writers were inside the lock at once");
	assert.equal(fs.existsSync(lockFile(dir)), false, "the last writer leaves no lock file");
});

test("a removal mutex whose owner is alive is never reclaimed, however old it is", () => {
	const dir = tmpDir("xg-store-break-live-");
	fs.mkdirSync(dir, { recursive: true });
	// A live writer inside its commit: its own pid on this host, and a mutex older than any age limit.
	fs.writeFileSync(breakFile(dir), JSON.stringify({ token: "live-owner", pid: process.pid, hostname: os.hostname() }));
	setMtime(breakFile(dir), Date.now() - 60 * 60 * 1000);
	fs.writeFileSync(lockFile(dir), "stale-holder");
	setMtime(lockFile(dir), Date.now() - 11_000);
	const warnings = [];
	// The writer needs the mutex to break the stale lock, and it must not get it: taking it would let this
	// writer in while the live owner is still inside its commit.
	const ran = withIndexLock(dir, (m) => warnings.push(m), () => "wrote");
	assert.deepEqual(ran, { locked: false }, "a live owner's mutex was reclaimed");
	assert.equal(fs.readFileSync(breakFile(dir), "utf8").includes("live-owner"), true, "the live owner's mutex was deleted");
	assert.equal(fs.readFileSync(lockFile(dir), "utf8"), "stale-holder", "the stale lock was broken under a live mutex");
	assert.equal(fs.existsSync(indexFileOf(dir)), false, "index.json was written without the mutex");
});

test("a removal mutex left by a dead process is reclaimed promptly", async () => {
	const dir = tmpDir("xg-store-break-dead-");
	fs.mkdirSync(dir, { recursive: true });
	// A short-lived child that exits without releasing anything: its pid is provably gone afterwards.
	const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
	const deadPid = child.pid;
	await new Promise((resolve) => child.on("exit", resolve));
	fs.writeFileSync(breakFile(dir), JSON.stringify({ token: "dead-owner", pid: deadPid, hostname: os.hostname() }));
	// No mtime fiddling: a dead owner is reclaimed at once, the mutex being microseconds old or hours old.
	fs.writeFileSync(lockFile(dir), "stale-holder");
	setMtime(lockFile(dir), Date.now() - 11_000);
	const ran = withIndexLock(dir, undefined, () => "wrote");
	assert.deepEqual(ran, { locked: true, value: "wrote" }, "a dead owner's mutex was not reclaimed");
	assert.equal(fs.existsSync(lockFile(dir)), false, "the stale lock was not broken by the reclaiming writer");
});

test("a corrupt or other-host removal mutex is reclaimed only after the long age", () => {
	const dir = tmpDir("xg-store-break-corrupt-");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(lockFile(dir), "stale-holder");
	setMtime(lockFile(dir), Date.now() - 11_000);
	// Another host's mutex (or an unreadable one) cannot be judged by liveness, so only its age counts.
	fs.writeFileSync(breakFile(dir), JSON.stringify({ token: "remote", pid: 1, hostname: "some-other-host" }));
	const young = tmpDir("xg-store-break-corrupt-young-");
	fs.mkdirSync(young, { recursive: true });
	fs.writeFileSync(lockFile(young), "stale-holder");
	setMtime(lockFile(young), Date.now() - 11_000);
	fs.writeFileSync(breakFile(young), "not json at all");
	// A minute is far past any liveness judgement but far under the ten-minute age limit.
	const minuteLater = () => Date.now() + 60_000;
	assert.deepEqual(withIndexLock(dir, undefined, () => "wrote", { nowMs: minuteLater }), { locked: false }, "another host's young mutex was reclaimed");
	assert.deepEqual(withIndexLock(young, undefined, () => "wrote", { nowMs: minuteLater }), { locked: false }, "a corrupt young mutex was reclaimed");
	// Past the long age both are reclaimable, and the writer gets in.
	const longAfter = () => Date.now() + 11 * 60_000;
	assert.deepEqual(withIndexLock(dir, undefined, () => "wrote", { nowMs: longAfter }), { locked: true, value: "wrote" }, "another host's old mutex was not reclaimed");
	assert.deepEqual(withIndexLock(young, undefined, () => "wrote", { nowMs: longAfter }), { locked: true, value: "wrote" }, "a corrupt old mutex was not reclaimed");
});

// ---- (b) the reviewer's repro: many processes, every acknowledged put must be on disk -------------
const STRESS_WORKERS = 8;
const STRESS_PUTS = 60;

test("stress: 8 processes x 60 puts keep every acknowledged entry", SLOW, async (t) => {
	const dir = tmpDir("xg-store-stress-");
	const worker = path.join(dir, "stress-worker.mjs");
	// Each worker imports the store from an absolute file URL (a Windows drive letter survives that, and
	// on darwin the path is already a realpath), then puts keys whose session files exist.
	fs.writeFileSync(
		worker,
		[
			'import fs from "node:fs";',
			'import path from "node:path";',
			'import { pathToFileURL } from "node:url";',
			"const [mod, dir, ackFile, worker, puts] = process.argv.slice(2);",
			"const { createSessionStore } = await import(pathToFileURL(mod).href);",
			"const store = createSessionStore({ dir });",
			"const acked = [];",
			"for (let i = 0; i < Number(puts); i++) {",
			"  const key = \"w\" + worker + \"k\" + i + \"@1a2b3c4d\";",
			"  const sessionId = \"task-w\" + worker + \"-\" + i;",
			'  fs.writeFileSync(path.join(dir, "2026-01-01T00-00-00_" + sessionId + ".jsonl"), JSON.stringify({}) + "\\n");',
			'  const put = store.put(key, { sessionId, target: "agent:child", description: "child " + key, cwd: dir, parentSessionId: "1a2b3c4d", createdAt: Date.now() });',
			"  if (put) acked.push(key);",
			"}",
			"fs.writeFileSync(ackFile, JSON.stringify(acked));",
		].join("\n"),
	);
	const startedAt = Date.now();
	const children = Array.from({ length: STRESS_WORKERS }, (_, i) => {
		const ackFile = path.join(dir, `ack-${i}.json`);
		const child = spawnNode(worker, [storePath, dir, ackFile, String(i), String(STRESS_PUTS)]);
		return { ...child, ackFile };
	});
	const codes = await Promise.all(children.map((child) => child.exited));
	assert.deepEqual(codes, children.map(() => 0), `a worker failed: ${children.map((c) => c.stderr).join(" | ")}`);
	const took = Date.now() - startedAt;
	const acked = children.flatMap((child) => JSON.parse(fs.readFileSync(child.ackFile, "utf8")));
	const indexed = new Set(Object.keys(indexOf(dir)));
	t.diagnostic(`${acked.length}/${STRESS_WORKERS * STRESS_PUTS} puts acknowledged, ${indexed.size} entries in index.json, ${took}ms`);
	assert.deepEqual(acked.filter((key) => !indexed.has(key)), [], `${acked.length} puts returned true but only ${indexed.size} are in index.json`);
	assert.ok(acked.length >= (STRESS_WORKERS * STRESS_PUTS) / 2, `only ${acked.length} puts landed: the run proved nothing`);
	assert.ok(took < 20_000, `the run took ${took}ms`);
	assert.equal(fs.existsSync(lockFile(dir)), false, "the last writer leaves no lock file");
});

// ---- (c) prune counts from last use, and never deletes a fresh session file -----------------

test("prune: an old entry resumed a minute ago is kept", () => {
	const dir = tmpDir("xg-store-usedat-");
	const at = Date.now();
	const store = createSessionStore({ dir });
	assert.equal(store.put("t8@1a2b3c4d", { ...record(dir, "task-h", at - 15 * DAY_MS), usedAt: at - 60_000 }), true);
	const file = store.fileFor("task-h");
	setMtime(file, at - 15 * DAY_MS); // the file is as old as the entry: only usedAt can keep it
	assert.deepEqual(store.prune(at), { entries: 0, files: 0 });
	assert.deepEqual(Object.keys(indexOf(dir)), ["t8@1a2b3c4d"]);
	assert.ok(fs.existsSync(file), "the resumed conversation file stays");
});

test("prune: an expired alias cannot delete the conversation of a recently used alias", () => {
	const dir = tmpDir("xg-store-retained-alias-");
	const at = Date.now(), old = at - 15 * DAY_MS;
	const store = createSessionStore({ dir });
	const rec = record(dir, "task-two-keys", old);
	const file = store.fileFor(rec.sessionId);
	setMtime(file, old);
	assert.equal(store.put("t1@11111111", rec), true);
	assert.equal(store.put("t2@22222222", rec), true);
	assert.equal(store.touch("t2@22222222", at - 60_000), true);
	assert.deepEqual(store.prune(at), { entries: 1, files: 0 });
	assert.equal(store.get("t1@11111111"), undefined);
	assert.equal(store.get("t2@22222222").sessionId, rec.sessionId);
	assert.equal(store.fileFor(rec.sessionId), file, "retained alias still resumes");
	assert.equal(fs.readFileSync(file, "utf8"), "{}\n");
});

test("prune: a conversation refreshed at the commit boundary stays indexed", () => {
	const dir = tmpDir("xg-store-fresh-at-prune-");
	const at = Date.now(), old = at - 15 * DAY_MS;
	const rec = record(dir, "task-active-at-sweep", old);
	const setup = createSessionStore({ dir });
	const file = setup.fileFor(rec.sessionId);
	setMtime(file, old);
	assert.equal(setup.put("old-key", rec), true);
	const store = createSessionStore({ dir, lockHooks: {
		afterCommitCheck: () => setMtime(file, at - 60_000),
	} });
	assert.deepEqual(store.prune(at), { entries: 0, files: 0 });
	assert.equal(setup.get("old-key").sessionId, rec.sessionId);
	assert.equal(setup.fileFor(rec.sessionId), file);
});

test("prune: a lost lock leaves entries and session files untouched", () => {
	const dir = tmpDir("xg-store-prune-lock-lost-");
	const at = Date.now(), old = at - 15 * DAY_MS;
	const rec = record(dir, "task-prune-lock", old);
	const setup = createSessionStore({ dir });
	const file = setup.fileFor(rec.sessionId);
	setMtime(file, old);
	assert.equal(setup.put("old-key", rec), true);
	const store = createSessionStore({ dir, lockHooks: {
		beforeCommit: () => fs.writeFileSync(lockFile(dir), "another writer owns the lock"),
	} });
	assert.deepEqual(store.prune(at), { entries: 0, files: 0 });
	assert.equal(setup.get("old-key").sessionId, rec.sessionId);
	assert.equal(setup.fileFor(rec.sessionId), file);
});

const corruptIndexes = (dir) => fs.readdirSync(dir).filter((name) => name.startsWith("index.json.corrupt-"));

test("prune: quarantines corrupt bytes without deleting transcripts, even after a new index is written", () => {
	const dir = tmpDir("xg-store-prune-corrupt-");
	const at = Date.now(), old = at - 15 * DAY_MS;
	const rec = record(dir, "task-prune-corrupt", old);
	const store = createSessionStore({ dir });
	const file = store.fileFor(rec.sessionId);
	setMtime(file, old);
	// JSON syntax looks valid after UTF-8 replacement, but the referenced id would be wrong.
	const index = Buffer.concat([Buffer.from('{"t1":{"sessionId":"task-prune-corrupt'), Buffer.of(0xff), Buffer.from('"}}')]);
	fs.writeFileSync(indexFileOf(dir), index);

	assert.deepEqual(store.prune(at), { entries: 0, files: 0 });
	assert.equal(fs.existsSync(indexFileOf(dir)), false);
	const [aside] = corruptIndexes(dir);
	assert.ok(aside, "the corrupt bytes have an on-disk recovery copy");
	assert.deepEqual(fs.readFileSync(path.join(dir, aside)), index);
	assert.equal(store.fileFor(rec.sessionId), file);
	assert.equal(store.put("new", record(dir, "task-new-after-corruption", at)), true);
	assert.deepEqual(store.prune(at), { entries: 0, files: 0 });
	assert.equal(store.fileFor(rec.sessionId), file, "a subsequent sweep cannot call it orphaned");
	assert.deepEqual(Object.keys(indexOf(dir)), ["new"]);
});

test("prune and put leave a partially valid index and its transcripts intact", () => {
	const dir = tmpDir("xg-store-prune-partial-");
	const at = Date.now(), old = at - 15 * DAY_MS;
	const store = createSessionStore({ dir });
	const known = record(dir, "task-known", old);
	const file = store.fileFor(known.sessionId);
	setMtime(file, old);
	const index = JSON.stringify({ known, unresolved: { description: "record without a session id" } });
	fs.writeFileSync(indexFileOf(dir), index);
	assert.deepEqual(store.get("known"), known, "good records are still usable");
	assert.deepEqual(store.prune(at), { entries: 0, files: 0 });
	assert.equal(store.put("new", record(dir, "task-write-refused", at)), false);
	assert.equal(fs.readFileSync(indexFileOf(dir), "utf8"), index);
	assert.equal(store.fileFor(known.sessionId), file);
	assert.deepEqual(corruptIndexes(dir), []);
});

test("corruption reads do not change the index, and lock-owned recovery never overwrites a backup", (t) => {
	const dir = tmpDir("xg-store-corrupt-backup-");
	const at = Date.now();
	t.mock.method(Date, "now", () => at);
	const store = createSessionStore({ dir });
	const backup = `index.json.corrupt-${at}`;
	fs.writeFileSync(path.join(dir, backup), "previous snapshot");
	fs.writeFileSync(indexFileOf(dir), "broken again");
	assert.deepEqual(store.keys(), []);
	assert.equal(fs.readFileSync(indexFileOf(dir), "utf8"), "broken again");
	assert.equal(store.put("new", record(dir, "task-new-with-existing-backup", at)), true);
	assert.equal(fs.readFileSync(path.join(dir, backup), "utf8"), "previous snapshot");
	assert.equal(fs.readFileSync(path.join(dir, `index.json.corrupt-${at + 1}`), "utf8"), "broken again");
	assert.deepEqual(Object.keys(indexOf(dir)), ["new"]);
});

test("prune cannot quarantine an index after losing ownership", () => {
	const dir = tmpDir("xg-store-corrupt-lock-lost-");
	fs.writeFileSync(indexFileOf(dir), "broken");
	const store = createSessionStore({ dir, lockHooks: {
		beforeCommit: (lock) => fs.writeFileSync(lock, "next owner"),
	} });
	assert.deepEqual(store.prune(), { entries: 0, files: 0 });
	assert.equal(fs.readFileSync(indexFileOf(dir), "utf8"), "broken");
	assert.deepEqual(corruptIndexes(dir), []);
});

test("prune: an old entry whose session file was written a minute ago is kept with its file", () => {
	const dir = tmpDir("xg-store-fresh-file-");
	const at = Date.now();
	const store = createSessionStore({ dir });
	assert.equal(store.put("t9@1a2b3c4d", record(dir, "task-i", at - 15 * DAY_MS)), true);
	const file = store.fileFor("task-i");
	setMtime(file, at - 60_000); // a running child keeps appending to it
	assert.deepEqual(store.prune(at), { entries: 0, files: 0 });
	assert.deepEqual(Object.keys(indexOf(dir)), ["t9@1a2b3c4d"]);
	assert.ok(fs.existsSync(file), "a fresh session file must not be deleted under the running child");
});

test("prune: an old entry with an old file is removed and the file deleted", () => {
	const dir = tmpDir("xg-store-old-");
	const at = Date.now();
	const store = createSessionStore({ dir });
	assert.equal(store.put("ta@1a2b3c4d", record(dir, "task-j", at - 15 * DAY_MS)), true);
	const file = store.fileFor("task-j");
	setMtime(file, at - 15 * DAY_MS);
	assert.deepEqual(store.prune(at), { entries: 1, files: 1 });
	assert.deepEqual(Object.keys(indexOf(dir)), []);
	assert.equal(fs.existsSync(file), false);
	assert.equal(fs.existsSync(lockFile(dir)), false);
});

test("prune: orphan sweep is unchanged (fresh orphan stays, old orphan goes)", () => {
	const dir = tmpDir("xg-store-orphan-");
	const at = Date.now();
	const store = createSessionStore({ dir });
	const fresh = path.join(dir, "2026-01-01T00-00-00_task-fresh.jsonl");
	const old = path.join(dir, "2026-01-01T00-00-00_task-old.jsonl");
	fs.writeFileSync(fresh, "{}\n");
	fs.writeFileSync(old, "{}\n");
	setMtime(fresh, at - 60_000);
	setMtime(old, at - 15 * DAY_MS);
	const swept = store.prune(at);
	assert.equal(swept.entries, 0);
	assert.equal(swept.files, 1);
	assert.equal(fs.existsSync(fresh), true);
	assert.equal(fs.existsSync(old), false);
});

test("prune: ids with underscores, bare names and two files for one id keep their record's fate", () => {
	const dir = tmpDir("xg-store-names-");
	const at = Date.now(), old = at - 15 * DAY_MS;
	const rec = (sessionId, createdAt) => ({ sessionId, target: "agent:backend", description: sessionId, cwd: dir, parentSessionId: "1a2b3c4d", createdAt });
	const file = (name, ms) => { fs.writeFileSync(path.join(dir, name), "{}\n"); setMtime(path.join(dir, name), ms); };
	fs.writeFileSync(indexFileOf(dir), JSON.stringify({ live: rec("a_b", at), twice: rec("two", at), dead: rec("c_d", old), saved: rec("half", old) }));
	for (const name of ["2026_a_b.jsonl", "two.jsonl", "2026_two.jsonl", "c_d.jsonl", "2026_c_d.jsonl", "2026_half.jsonl", "2026_xtwo.jsonl"]) file(name, old);
	file("half.jsonl", at); // one fresh file of two keeps the record, and the record keeps both files
	file("2026_nobody.jsonl", at);
	assert.deepEqual(createSessionStore({ dir }).prune(at), { entries: 1, files: 3 });
	assert.deepEqual(Object.keys(indexOf(dir)), ["live", "twice", "saved"]);
	assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort(), ["2026_a_b.jsonl", "2026_half.jsonl", "2026_nobody.jsonl", "2026_two.jsonl", "half.jsonl", "two.jsonl"]);
});

test("prune: 300 records and 300 files take a number of name comparisons that grows with the files, not with their product", (t) => {
	const dir = tmpDir("xg-store-many-");
	const at = Date.now(), old = at - 15 * DAY_MS;
	const index = {};
	for (let i = 0; i < 300; i++) {
		// A third each: used lately with an old file, expired with an old file, expired with a fresh file.
		index[`t${i}@1a2b3c4d`] = record(dir, `task-${i}`, i % 3 === 0 ? at : old);
		setMtime(path.join(dir, `2026-01-01T00-00-00_task-${i}.jsonl`), i % 3 === 2 ? at : old);
	}
	fs.writeFileSync(indexFileOf(dir), JSON.stringify(index));
	const store = createSessionStore({ dir });
	const endsWith = String.prototype.endsWith;
	let comparisons = 0;
	let result;
	String.prototype.endsWith = function (...a) { comparisons++; return endsWith.apply(this, a); };
	try {
		result = store.prune(at);
	} finally {
		String.prototype.endsWith = endsWith;
	}
	t.diagnostic(`${comparisons} name comparisons`);
	assert.deepEqual(result, { entries: 100, files: 100 });
	assert.equal(Object.keys(indexOf(dir)).length, 200);
	assert.ok(comparisons > 0 && comparisons <= 3000, `${comparisons} name comparisons for 300 records and 300 files`);
});

// ---- (d) touch ---------------------------------------------------------------------------

test("touch: an unknown key returns false and writes nothing", () => {
	const dir = tmpDir("xg-store-touch-miss-");
	const at = Date.now();
	const store = createSessionStore({ dir });
	assert.equal(store.put("tb@1a2b3c4d", record(dir, "task-k", at - 15 * DAY_MS)), true);
	const before = fs.readFileSync(path.join(dir, "index.json"), "utf8");
	assert.equal(store.touch("nope@1a2b3c4d", at), false);
	assert.equal(fs.readFileSync(path.join(dir, "index.json"), "utf8"), before);
	assert.equal(fs.existsSync(lockFile(dir)), false);
});

test("touch: a known key sets usedAt and keeps the rest of the record", () => {
	const dir = tmpDir("xg-store-touch-hit-");
	const at = Date.now();
	const store = createSessionStore({ dir });
	const rec = record(dir, "task-l", at - 15 * DAY_MS);
	assert.equal(store.put("tc@1a2b3c4d", rec), true);
	assert.equal(store.touch("tc@1a2b3c4d", at - 60_000), true);
	assert.deepEqual(store.get("tc@1a2b3c4d"), { ...rec, usedAt: at - 60_000 });
	// A touched entry then survives a prune that would have dropped it (its file is as old as it is).
	const file = store.fileFor("task-l");
	setMtime(file, at - 15 * DAY_MS);
	assert.deepEqual(store.prune(at), { entries: 0, files: 0 });
	assert.ok(fs.existsSync(file));
	// Without nowMs the store clock is used.
	assert.equal(store.touch("tc@1a2b3c4d"), true);
	assert.ok(store.get("tc@1a2b3c4d").usedAt > at - 60_000);
});

test("retention constant stays 14 days", () => {
	assert.equal(RETENTION_DAYS, 14);
});
