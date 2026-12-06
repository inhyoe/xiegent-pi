// Cross-process stress on the memory store lock (extensions/xiegent-memory/store.ts): 6 processes
// x 5 applyWrite through one shared home. Every write takes the store lock, commits, and releases
// it, so a lost lock update shows up as a missing rules line, a missing commit, or a dirty tree.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SLOW } from "./slow.mjs";
import { fileURLToPath } from "node:url";
import { ensureRepo, lockPath, memoryHome, readRules } from "../extensions/xiegent-memory/store.ts";
import { lastJson, runWriters } from "./helpers/lock-stress.mjs";
import { tmpDir } from "./tmp.mjs";

const CHILDREN = 6;
const WRITES_PER_CHILD = 5;
// One write holds the lock for a git commit (~0.2 s here), so 30 serialized writes queue far past the
// store's default 5 s wait budget: the writer asks for a long wait and still retries a refusal.
const LOCK_WAIT_MS = 60_000;
const WRITE_ATTEMPTS = 3;
const storePath = fileURLToPath(new URL("../extensions/xiegent-memory/store.ts", import.meta.url));

function git(home, ...args) {
	return execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
		{ cwd: home, encoding: "utf8" },
	).trim();
}

// The writer: index comes from the helper's argv tail; each write adds one distinct rules line.
const WRITER = `
import { pathToFileURL } from "node:url";
const args = process.argv.slice(2);
const index = Number(args.at(-2));
const [mod, home] = args;
const store = await import(pathToFileURL(mod).href);
let written = 0;
let retries = 0;
const errors = [];
for (let i = 0; i < ${WRITES_PER_CHILD}; i++) {
	const text = "lock stress w" + index + "-" + i;
	let lastError;
	for (let attempt = 0; attempt < ${WRITE_ATTEMPTS}; attempt++) {
		if (attempt > 0) retries++;
		try {
			await store.applyWrite(home, { scope: "global", target: "rules:all", action: "add", text, cwd: home }, ${LOCK_WAIT_MS});
			written++;
			lastError = undefined;
			break;
		} catch (e) {
			lastError = text + ": " + (e && e.message ? e.message : String(e));
		}
	}
	if (lastError) errors.push(lastError);
}
console.log(JSON.stringify({ index, written, retries, errors }));
process.exit(errors.length > 0 ? 1 : 0);
`;

test("stress: 6 processes x 5 applyWrite add all 30 rules lines and 30 commits", { timeout: 120_000, ...SLOW }, async (t) => {
	const home = tmpDir("xmem-lock-stress-");
	process.env.XIEGENT_MEMORY_HOME = home;
	ensureRepo(memoryHome());
	const commitsBefore = Number(git(home, "rev-list", "--count", "HEAD"));

	const startedAt = Date.now();
	// Kill backstop only: measured 11 s alone but 25-27 s under full-suite load (30 serialized git commits), so 30 s killed a writer still legitimately queueing within its 60 s lock wait; 90 s stays under the 120 s test timeout and lets the took < 60 s assert below judge slowness.
	const results = await runWriters({ count: CHILDREN, moduleSource: WRITER, args: [storePath, home], timeoutMs: 90_000 });
	const took = Date.now() - startedAt;

	const codes = results.map((r) => r.code);
	assert.deepEqual(
		codes,
		results.map(() => 0),
		`a writer failed: ${results.map((r) => `#${r.index} code ${r.code} timedOut ${r.timedOut} ${r.stderr}`).join(" | ")}`,
	);
	const reports = results.map(lastJson);
	const retries = reports.reduce((n, r) => n + r.retries, 0);
	t.diagnostic(`${reports.reduce((n, r) => n + r.written, 0)}/${CHILDREN * WRITES_PER_CHILD} writes succeeded, ${retries} retr${retries === 1 ? "y" : "ies"}, ${took}ms`);
	assert.deepEqual(
		reports.map((r) => r.written),
		reports.map(() => WRITES_PER_CHILD),
		`a writer's write did not land: ${JSON.stringify(reports)}`,
	);

	// Every added line is in the file: a dropped lock update loses lines, silently.
	const rules = readRules(home, "global", home);
	const expected = Array.from({ length: CHILDREN }, (_, w) =>
		Array.from({ length: WRITES_PER_CHILD }, (_, i) => `lock stress w${w}-${i}`),
	).flat();
	const missing = expected.filter((line) => !rules.includes(`- ${line}`));
	assert.deepEqual(missing, [], `rules.md is missing ${missing.length} of ${expected.length} lines`);

	// One commit per successful write, and nothing left uncommitted.
	const successful = reports.reduce((n, r) => n + r.written, 0);
	assert.equal(successful, CHILDREN * WRITES_PER_CHILD);
	assert.equal(Number(git(home, "rev-list", "--count", "HEAD")) - commitsBefore, successful, "commit count did not grow by one per write");
	assert.equal(git(home, "status", "--porcelain"), "", "the store left uncommitted changes behind");
	assert.equal(fs.existsSync(lockPath(home)), false, "a writer left the store lock behind");
	assert.ok(took < 60_000, `the run took ${took}ms`);
});

// ---- S9: every writer meets one dead owner's lock (docs/specs/2026-11-24-memory-lock-reclaim-design.md) ----

const RECLAIM_WAIT_MS = 1000;
// Far more attempts than a quiet run needs (it took 8-9 retries in total): under full-suite load one
// write holds the lock for about a second, and the last writer in line must not run out of attempts.
const RECLAIM_ATTEMPTS = 30;

// One write per child. Each waits out the dead lock, then they all try to reclaim it at once: only the
// marker holder may remove it, and a writer refused by the next live holder simply tries again.
const RECLAIM_WRITER = `
import { pathToFileURL } from "node:url";
const args = process.argv.slice(2);
const index = Number(args.at(-2));
const [mod, home] = args;
const store = await import(pathToFileURL(mod).href);
const text = "reclaim stress w" + index;
let written = 0;
let retries = 0;
let lastError;
for (let attempt = 0; attempt < ${RECLAIM_ATTEMPTS}; attempt++) {
	if (attempt > 0) retries++;
	try {
		await store.applyWrite(home, { scope: "global", target: "rules:all", action: "add", text, cwd: home }, ${RECLAIM_WAIT_MS});
		written++;
		lastError = undefined;
		break;
	} catch (e) {
		lastError = text + ": " + (e && e.message ? e.message : String(e));
	}
}
console.log(JSON.stringify({ index, written, retries, errors: lastError ? [lastError] : [] }));
process.exit(lastError ? 1 : 0);
`;

test("S9: 6 processes meeting one dead owner's lock all write, and no live lock is removed", { timeout: 120_000, ...SLOW }, async (t) => {
	const home = tmpDir("xmem-lock-reclaim-");
	ensureRepo(home);
	const commitsBefore = Number(git(home, "rev-list", "--count", "HEAD"));
	let deadPid = 1 << 22;
	while (stillRuns(deadPid)) deadPid++;
	fs.writeFileSync(lockPath(home), JSON.stringify({ pid: deadPid, hostname: os.hostname(), token: "dead-owner", platform: process.platform }));

	const startedAt = Date.now();
	const results = await runWriters({ count: CHILDREN, moduleSource: RECLAIM_WRITER, args: [storePath, home], timeoutMs: 90_000 });
	const took = Date.now() - startedAt;

	assert.deepEqual(
		results.map((r) => r.code),
		results.map(() => 0),
		`a writer failed: ${results.map((r) => `#${r.index} code ${r.code} timedOut ${r.timedOut} ${r.stdout} ${r.stderr}`).join(" | ")}`,
	);
	const reports = results.map(lastJson);
	t.diagnostic(`${reports.reduce((n, r) => n + r.written, 0)}/${CHILDREN} writes succeeded, ${reports.reduce((n, r) => n + r.retries, 0)} retries, ${took}ms`);

	// A live lock removed by a late reclaimer would let two writers into one transaction: a lost line,
	// a missing commit or a dirty tree is how that shows.
	const rules = readRules(home, "global", home);
	const missing = Array.from({ length: CHILDREN }, (_, w) => `reclaim stress w${w}`).filter((line) => !rules.includes(`- ${line}`));
	assert.deepEqual(missing, [], `rules.md is missing ${missing.length} of ${CHILDREN} lines`);
	assert.equal(Number(git(home, "rev-list", "--count", "HEAD")) - commitsBefore, CHILDREN, "commit count did not grow by one per write");
	assert.equal(git(home, "status", "--porcelain"), "", "the store left uncommitted changes behind");
	assert.equal(fs.existsSync(lockPath(home)), false, "a store lock was left behind");
	assert.deepEqual(
		fs.readdirSync(path.join(home, ".git")).filter((name) => name.includes(".reclaim-")),
		[],
		"a reclaim marker was left behind",
	);
});

// ---- the helper's own failure path (runWriters in tests/helpers/lock-stress.mjs) ----------------

/** True while `pid` can still be signalled; only ESRCH proves the process is gone. */
function stillRuns(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code !== "ESRCH";
	}
}

/** The pids that are still alive, polled until they are gone or `timeoutMs` runs out. */
async function survivors(pids, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	let live = pids.filter(stillRuns);
	while (live.length > 0 && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 50));
		live = live.filter(stillRuns);
	}
	return live;
}

test("runWriters kills every spawned child when the go-file write fails, then rethrows", { timeout: 60_000 }, async () => {
	// The children never exit on their own, so a rejection that skipped cleanup would leave them running.
	let pids = [];
	await assert.rejects(
		runWriters({
			count: 2,
			moduleSource: "setInterval(() => {}, 1000);",
			timeoutMs: 30_000,
			writeGo: (_goFile, spawned) => {
				pids = spawned;
				throw Object.assign(new Error("injected go-file failure"), { code: "ENOSPC" });
			},
		}),
		/injected go-file failure/,
	);
	assert.equal(pids.length, 2, "writeGo must see the pids of every spawned child");
	assert.deepEqual(await survivors(pids), [], "a child outlived the rejected run");
});
