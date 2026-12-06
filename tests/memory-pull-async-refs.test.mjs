// pullMemory at session start (extensions/xiegent-memory/sync-pull.ts): after the asynchronous fetch, the usual
// "already up to date" path asked git three more times synchronously (`rev-parse --verify` for origin/main and HEAD,
// `merge-base --is-ancestor`), about 0.1 s each on Windows, freezing the UI right after start. Those three now run
// without blocking the event loop. Real git repositories and a real bare remote; synchronous git spawns are counted.
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { applyBatch, ensureRepo } from "../extensions/xiegent-memory/store.ts";
import { pullMemory } from "../extensions/xiegent-memory/sync-pull.ts";
import { tmpDir } from "./tmp.mjs";

function git(cwd, ...args) {
	return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

/** A memory repo pushed to a bare remote, and a second clone of it. */
function pair() {
	const bare = tmpDir("xpull-refs-bare-");
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "--bare", "-q"], { cwd: bare, stdio: ["ignore", "pipe", "pipe"] });
	const pcA = tmpDir("xpull-refs-a-");
	ensureRepo(pcA);
	git(pcA, "remote", "add", "origin", bare);
	git(pcA, "push", "-qu", "origin", "main");
	const pcB = tmpDir("xpull-refs-b-");
	execFileSync("git", ["clone", "-q", "-b", "main", bare, pcB], { stdio: ["ignore", "pipe", "pipe"] });
	return { bare, pcA, pcB };
}

/** Runs fn and returns its result with the synchronous git calls it made (their argument lists). */
async function syncGitDuring(fn) {
	const real = childProcess.spawnSync;
	const calls = [];
	childProcess.spawnSync = function (...args) {
		if (typeof args[0] === "string" && /(^|[\\/])git(\.exe)?$/i.test(args[0]) && Array.isArray(args[1])) calls.push(args[1].join(" "));
		return real.apply(this, args);
	};
	syncBuiltinESMExports();
	try {
		return { result: await fn(), calls };
	} finally {
		childProcess.spawnSync = real;
		syncBuiltinESMExports();
	}
}

const opts = (key) => ({ sessionKey: key, checkRemote: async () => ({ ok: true }) });
const refProbes = (calls) => calls.filter((c) => / rev-parse --verify --quiet | merge-base --is-ancestor /.test(` ${c} `));

test("an up-to-date pull asks for origin/main, HEAD and the ancestry without synchronous git", async () => {
	const { pcB } = pair();
	const { result, calls } = await syncGitDuring(() => pullMemory(pcB, opts("s-uptodate")));
	assert.equal(result.status, "up-to-date");
	assert.deepEqual(refProbes(calls), [], calls.join("\n"));
});

test("a remote without main is still up-to-date, without synchronous git for the probe", async () => {
	const bare = tmpDir("xpull-refs-empty-bare-");
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "--bare", "-q"], { cwd: bare, stdio: ["ignore", "pipe", "pipe"] });
	const pc = tmpDir("xpull-refs-empty-pc-");
	ensureRepo(pc);
	git(pc, "remote", "add", "origin", bare);
	const { result, calls } = await syncGitDuring(() => pullMemory(pc, opts("s-nomain")));
	assert.equal(result.status, "up-to-date");
	assert.deepEqual(refProbes(calls), [], calls.join("\n"));
});

test("a remote ahead is still pulled: the asynchronous probes give the same answers as before", async () => {
	const { pcA, pcB } = pair();
	await applyBatch(pcA, [{ scope: "global", target: "notes/from-a.md", action: "add", text: "From A\nbody", cwd: tmpDir("xpull-refs-cwd-") }]);
	git(pcA, "push", "-q", "origin", "main");
	const result = await pullMemory(pcB, opts("s-ahead"));
	assert.equal(result.status, "fast-forward");
	assert.equal(git(pcB, "rev-parse", "HEAD"), git(pcA, "rev-parse", "HEAD"));
});
