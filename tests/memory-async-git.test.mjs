// Memory writes run their git asynchronously (#122): while applyBatch waits for git, the session's event loop keeps
// turning, and the lock, commit order, rollback and results stay what they were with synchronous git. Every case
// drives real git in a temp repo under the hermetic HOME. A slow, failing or hanging git is a fake git program (a
// node script this file writes to a temp dir) that the child_process patch puts where store.ts names "git"; the
// script's path and its config file reach it as arguments, never through an environment variable (the same seam
// memory-git-timeout-cleanup.test.mjs uses). Processes are ended only through the handles this file spawned.
import assert from "node:assert/strict";
import { spawn as spawnChild } from "node:child_process";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { applyBatch, applyWrite, git, lockPath, readLock } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const cjs = createRequire(import.meta.url)("node:child_process");
/** How long the fake git sleeps before every call: far longer than any event-loop stall the async write may cause. */
const SLOW_MS = 400;
const TICK_MS = 10;
const SHORT_MS = 1_500;

const FAKE_GIT = `// Fake git: node <this> <config.json> <git args...>. Sleeps, fails or hangs as the config says, else runs real git.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
const [cfgPath, ...args] = process.argv.slice(2);
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const hit = (tok) => typeof tok === "string" && args.includes(tok);
if (cfg.sleepMs) pause(cfg.sleepMs);
if (hit(cfg.hangOn) && cfg.hangUntil) {
	// Marks that it got here, hangs until the test creates the stop file (30 s at most), then fails without running git.
	if (cfg.hangMarker) fs.writeFileSync(cfg.hangMarker, "");
	for (const end = Date.now() + 30_000; !fs.existsSync(cfg.hangUntil) && Date.now() < end; ) pause(25);
	process.exit(1);
}
if (hit(cfg.hangOn)) pause(60_000);
if (hit(cfg.failOn)) {
	process.stderr.write(cfg.failStderr ?? "fake git: refused\\n");
	process.exit(cfg.failStatus ?? 1);
}
const r = spawnSync("git", args, { stdio: "inherit", windowsHide: true });
process.exit(r.status ?? 1);
`;

function fakeGit(config) {
	const dir = tmpDir("xmem-fakegit-");
	const script = path.join(dir, "fake-git.mjs");
	const configPath = path.join(dir, "config.json");
	fs.writeFileSync(script, FAKE_GIT);
	fs.writeFileSync(configPath, JSON.stringify(config));
	return { script, configPath };
}

/**
 * Runs `run` with every spawnSync/spawn of "git" redirected to the fake git (node <script> <config> ...argv), and the
 * timeout of every call `shortTimeout` accepts set to SHORT_MS. Records each git call: sync or async, its argv, and the
 * memory lock token held when it started (`home`'s lock file), so a test can tell whose transaction ran it.
 */
async function withFakeGit(fake, run, { home, shortTimeout } = {}) {
	const origSync = cjs.spawnSync;
	const origSpawn = cjs.spawn;
	const calls = [];
	const redirect = (kind, file, argv, options) => {
		if (file !== "git" || !Array.isArray(argv)) return [file, argv, options];
		calls.push({ kind, argv: [...argv], lock: home ? readLock(home)?.token : undefined });
		const opts = shortTimeout?.(argv) ? { ...options, timeout: SHORT_MS } : options;
		return [process.execPath, [fake.script, fake.configPath, ...argv], opts];
	};
	cjs.spawnSync = function (file, argv, options, ...rest) {
		return origSync.call(this, ...redirect("sync", file, argv, options), ...rest);
	};
	cjs.spawn = function (file, argv, options, ...rest) {
		return origSpawn.call(this, ...redirect("async", file, argv, options), ...rest);
	};
	syncBuiltinESMExports();
	try {
		return { result: await run(), calls };
	} finally {
		cjs.spawnSync = origSync;
		cjs.spawn = origSpawn;
		syncBuiltinESMExports();
	}
}

/** Counts TICK_MS timer ticks while `run` is pending, and the longest gap between two of them (the longest stall). */
async function ticking(run) {
	let last = performance.now();
	let max = 0;
	let ticks = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		max = Math.max(max, now - last);
		last = now;
		ticks++;
	}, TICK_MS);
	const t0 = performance.now();
	try {
		const out = await run();
		const end = performance.now();
		return { out, max: Math.max(max, end - last), ticks, elapsed: end - t0 };
	} finally {
		clearInterval(timer);
	}
}

const note = (name, text, cwd, scope = "global") => ({ scope, target: `notes/${name}`, action: "add", text, cwd });
const log = (home) => git(home, ["log", "--format=%s", "--name-only"]);
const commitCount = (home) => Number(git(home, ["rev-list", "--count", "HEAD"]));

/** A seeded memory repo (real git) and a plain cwd. */
async function seeded(prefix) {
	const home = tmpDir(`xmem-${prefix}-home-`);
	const cwd = tmpDir(`xmem-${prefix}-cwd-`);
	await applyWrite(home, note("seed.md", "seed\nbody", cwd));
	return { home, cwd };
}

function gitRepoCwd(prefix) {
	const cwd = tmpDir(`xmem-${prefix}-repo-`);
	git(cwd, ["init", "-q", "-b", "main"]);
	git(cwd, ["remote", "add", "origin", "https://example.invalid/acme/async-proj.git"]);
	return cwd;
}

test("scenario 1: while one note is written, every git call is asynchronous and the event loop keeps turning", async (t) => {
	const { home, cwd } = await seeded("s1");
	const fake = fakeGit({ sleepMs: SLOW_MS });
	const projectCwd = gitRepoCwd("s1");
	const cases = [
		["global note through applyWrite (the memory tool's path)", () => applyWrite(home, note("g.md", "global note\nbody", cwd))],
		["project note through applyBatch", () => applyBatch(home, [note("p.md", "project note\nbody", projectCwd, "project")], { message: "memory: add project notes/p.md" })],
	];
	for (const [label, write] of cases) {
		const { result, calls } = await withFakeGit(fake, () => ticking(write), { home });
		const { max, ticks, elapsed } = result;
		t.diagnostic(`${label}: ${calls.length} git calls (${calls.filter((c) => c.kind === "sync").length} sync), ${Math.round(elapsed)} ms, longest stall ${Math.round(max)} ms, ${ticks} ticks`);
		assert.ok(calls.length >= 5, `${label}: the write ran git through the fake (${calls.length} calls)`);
		assert.deepEqual(calls.filter((c) => c.kind === "sync").map((c) => c.argv.join(" ")), [], `${label}: no git call blocks the event loop`);
		// What is left is starting each process (spawn is synchronous: about 10 ms, hundreds on a host at full CPU load);
		// with synchronous git the calls before the first await alone block for several SLOW_MS back to back (7.5 s on main).
		assert.ok(max < 3 * SLOW_MS, `${label}: longest stall ${Math.round(max)} ms is not bound to the ${SLOW_MS} ms git calls`);
		assert.ok(ticks >= elapsed / TICK_MS / 4, `${label}: ${ticks} ticks in ${Math.round(elapsed)} ms`);
	}
	assert.match(log(home), /^memory: add project notes\/p\.md\n+projects\/async-proj-[0-9a-f]{8}\/meta\.json\nprojects\/async-proj-[0-9a-f]{8}\/notes\/p\.md\nmemory: add global notes\/g\.md\n+global\/notes\/g\.md\n/);
	assert.equal(git(home, ["status", "--porcelain"]), "");
});

test("scenario 2 / breaking input 1: two writes started together both land, in call order, and never interleave their git", async () => {
	const { home, cwd } = await seeded("s2");
	const before = commitCount(home);
	const fake = fakeGit({ sleepMs: 60 });
	const { result, calls } = await withFakeGit(
		fake,
		() => Promise.all([applyWrite(home, note("a.md", "note a\nbody a", cwd)), applyWrite(home, note("b.md", "note b\nbody b", cwd))]),
		{ home },
	);
	const [ra, rb] = result;
	assert.equal(commitCount(home), before + 2);
	assert.equal(ra.file, "global/notes/a.md");
	assert.equal(rb.file, "global/notes/b.md");
	assert.equal(git(home, ["rev-parse", `${rb.commit}^`]), ra.commit, "b's commit sits on a's");
	assert.equal(git(home, ["rev-parse", "HEAD"]), rb.commit);
	assert.equal(git(home, ["log", "-2", "--format=%s"]), "memory: add global notes/b.md\nmemory: add global notes/a.md");
	assert.equal(git(home, ["show", "--name-only", "--format=", ra.commit]), "global/notes/a.md");
	assert.equal(git(home, ["show", "--name-only", "--format=", rb.commit]), "global/notes/b.md");
	assert.equal(fs.readFileSync(path.join(home, "global/notes/a.md"), "utf8"), "---\ndescription: note a\n---\nbody a\n");
	assert.equal(fs.readFileSync(path.join(home, "global/notes/b.md"), "utf8"), "---\ndescription: note b\n---\nbody b\n");
	// Every git call ran under a held lock, and the lock changed hands exactly once: a's calls, then b's.
	const tokens = calls.map((c) => c.lock);
	assert.ok(tokens.every((tok) => typeof tok === "string"), "every git call runs while a write holds the lock");
	const runs = tokens.filter((tok, i) => i === 0 || tok !== tokens[i - 1]);
	assert.equal(runs.length, 2, "the two writes' git calls do not interleave");
	assert.equal(readLock(home), undefined);
	assert.equal(fs.existsSync(lockPath(home)), false);
});

test("scenario 2: a second write in the same process waits for the first however long it takes, then has its own lock wait", async () => {
	const { home, cwd } = await seeded("s2q");
	// Each fake git call takes 150 ms, so the first write holds the lock far longer than the second's 300 ms lock wait.
	const fake = fakeGit({ sleepMs: 150 });
	const { result } = await withFakeGit(fake, () =>
		Promise.allSettled([applyWrite(home, note("q1.md", "note q1", cwd), 300), applyWrite(home, note("q2.md", "note q2", cwd), 300)]),
	);
	assert.deepEqual(
		result.map((r) => (r.status === "fulfilled" ? r.value.file : r.reason.message)),
		["global/notes/q1.md", "global/notes/q2.md"],
	);
	assert.equal(git(home, ["log", "-2", "--format=%s"]), "memory: add global notes/q2.md\nmemory: add global notes/q1.md");
	assert.equal(readLock(home), undefined);
});

test("scenario 3 / breaking input 3: a lock another process holds makes the write wait, then refuse with the same error", async (t) => {
	const { home, cwd } = await seeded("s3");
	const headBefore = git(home, ["rev-parse", "HEAD"]);
	const holder = spawnChild(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
	try {
		await new Promise((resolve, reject) => {
			holder.once("spawn", resolve);
			holder.once("error", reject);
		});
		const info = { pid: holder.pid, hostname: os.hostname(), token: `${holder.pid}-held-by-test`, platform: process.platform };
		fs.writeFileSync(lockPath(home), JSON.stringify(info));
		const fake = fakeGit({});
		const t0 = Date.now();
		const { result: err, calls } = await withFakeGit(fake, () => applyWrite(home, note("c.md", "note c", cwd), 300).then(() => null, (e) => e), { home });
		const waited = Date.now() - t0;
		t.diagnostic(`refused after ${waited} ms`);
		assert.ok(err instanceof Error);
		assert.equal(
			err.message,
			`xiegent-memory: the memory store is locked by pid ${holder.pid} on ${os.hostname()}; refusing to write (a lock is never reclaimed automatically unless its owner is proven dead). Pid ${holder.pid} is running: try again later. Only when that process is not pi (its pid was reused), remove the lock with: rm ${lockPath(home)}`,
		);
		assert.ok(waited >= 300, `waited ${waited} ms for the lock`);
		assert.deepEqual(calls, [], "no git runs without the lock");
		assert.deepEqual(readLock(home), info, "the other process's lock is left as it was");
		assert.equal(git(home, ["rev-parse", "HEAD"]), headBefore);
		assert.equal(fs.existsSync(path.join(home, "global/notes/c.md")), false);
		// Released while the write waits: the write takes the lock and lands.
		const pending = applyWrite(home, note("d.md", "note d", cwd), 5_000);
		setTimeout(() => fs.rmSync(lockPath(home), { force: true }), 300);
		const res = await pending;
		assert.equal(res.file, "global/notes/d.md");
		assert.equal(git(home, ["rev-parse", "HEAD"]), res.commit);
		assert.equal(readLock(home), undefined);
	} finally {
		holder.kill();
	}
});

// 7 and 10: the whole-repo `ls-files -u` refusal of b6380d5 (an unmerged overlay path) runs alongside the status.
test("one write starts at most 7 git processes on a clean store, and 10 when it commits pending changes first", async () => {
	const { home, cwd } = await seeded("spawns");
	const fake = fakeGit({});
	const listed = (calls) => calls.map((c) => c.argv.filter((a) => !a.startsWith("user.") && a !== "-c" && a !== "commit.gpgsign=false").join(" ")).join(" | ");
	const clean = await withFakeGit(fake, () => applyWrite(home, note("clean.md", "note clean", cwd)), { home });
	assert.ok(clean.calls.length <= 7, `${clean.calls.length} git processes: ${listed(clean.calls)}`);
	fs.writeFileSync(path.join(home, "global/notes/seed.md"), "---\ndescription: seed\n---\nhand edit\n");
	const dirty = await withFakeGit(fake, () => applyWrite(home, note("dirty.md", "note dirty", cwd)), { home });
	assert.ok(dirty.calls.length <= 10, `${dirty.calls.length} git processes: ${listed(dirty.calls)}`);
	assert.equal(git(home, ["log", "-2", "--format=%s"]), "memory: add global notes/dirty.md\nxiegent-memory: commit pending changes before write");
	assert.ok([...clean.calls, ...dirty.calls].every((c) => typeof c.lock === "string"), "every git call runs while the write holds the lock");
});

test("scenario 4 / breaking input 2: a failing git rolls the write back and releases the lock", async () => {
	const { home, cwd } = await seeded("s4");
	const headBefore = git(home, ["rev-parse", "HEAD"]);
	const fake = fakeGit({ failOn: "commit", failStderr: "fake git: commit refused\n" });
	const { result: err } = await withFakeGit(fake, () => applyWrite(home, note("e.md", "note e\nbody", cwd)).then(() => null, (e) => e), { home });
	assert.ok(err instanceof Error);
	assert.equal(err.message, "xiegent-memory: write failed, rolled back (fake git: commit refused)");
	assert.equal(readLock(home), undefined, "the lock is released");
	assert.equal(git(home, ["rev-parse", "HEAD"]), headBefore, "no commit");
	assert.equal(git(home, ["status", "--porcelain"]), "", "nothing staged or half written");
	assert.equal(fs.existsSync(path.join(home, "global/notes/e.md")), false);
	assert.equal(fs.existsSync(path.join(home, ".git", "index.lock")), false);
	const next = await applyWrite(home, note("e.md", "note e\nbody", cwd));
	assert.equal(next.file, "global/notes/e.md");
});

test("scenario 4 / breaking input 2: a git that times out rolls the write back and releases the lock", async (t) => {
	const { home, cwd } = await seeded("s4t");
	const headBefore = git(home, ["rev-parse", "HEAD"]);
	const fake = fakeGit({ hangOn: "commit" });
	const t0 = Date.now();
	const { result: err } = await withFakeGit(fake, () => applyWrite(home, note("f.md", "note f\nbody", cwd)).then(() => null, (e) => e), {
		home,
		shortTimeout: (argv) => argv.includes("commit"),
	});
	t.diagnostic(`timed-out write returned after ${Date.now() - t0} ms (timeout ${SHORT_MS} ms)`);
	assert.ok(err instanceof Error);
	assert.match(err.message, /^xiegent-memory: write failed, rolled back \(spawnSync .+ ETIMEDOUT\)$/);
	assert.equal(readLock(home), undefined, "the lock is released");
	assert.equal(git(home, ["rev-parse", "HEAD"]), headBefore, "no commit");
	assert.equal(git(home, ["status", "--porcelain"]), "", "nothing staged or half written");
	assert.equal(fs.existsSync(path.join(home, "global/notes/f.md")), false);
	assert.equal(fs.existsSync(path.join(home, ".git", "index.lock")), false);
	const next = await applyWrite(home, note("f.md", "note f\nbody", cwd));
	assert.equal(next.file, "global/notes/f.md");
});

test("scenario 5: results and refusals come back as before", async () => {
	const { home, cwd } = await seeded("s5");
	const res = await applyBatch(home, [note("r.md", "note r", cwd)], { message: "memory: batch r" });
	assert.deepEqual(res, { commit: git(home, ["rev-parse", "HEAD"]), files: ["global/notes/r.md"] });
	const empty = await applyBatch(home, [], {});
	assert.deepEqual(empty, { commit: res.commit, files: [] });
	await assert.rejects(applyWrite(home, note("r.md", "again", cwd)), { message: "xiegent-memory: note r.md already exists" });
	await assert.rejects(applyWrite(home, { scope: "global", target: "notes/x.md", action: "replace", old: "zzz", text: "y", cwd }), {
		message: "xiegent-memory: no such note x.md",
	});
	await assert.rejects(applyWrite(home, note("bad\nname.md", "x", cwd)), { message: 'xiegent-memory: bad target "notes/bad\\nname.md" (want rules:all|rules:coding|rules:review or notes/<name>.md)' });
	assert.equal(readLock(home), undefined);
	assert.equal(git(home, ["rev-parse", "HEAD"]), res.commit, "refusals commit nothing");
	assert.equal(git(home, ["status", "--porcelain"]), "");
});

test("scenario 6 / breaking input 4: names and texts with spaces, Korean, quotes and newlines reach git as arguments", async () => {
	const { home, cwd } = await seeded("s6");
	const before = commitCount(home);
	const name = "한글 노트 it's $(echo x) `y` %PATH%.md";
	const text = 'description: "따옴표" & | ; > <\nline two $(whoami)\n\tthree `id`';
	const message = 'memory: "한글" $(echo no) `no` %PATH%\n\nbody line';
	const res = await applyBatch(home, [note(name, text, cwd)], { message });
	assert.deepEqual(res.files, [`global/notes/${name}`]);
	assert.equal(commitCount(home), before + 1);
	assert.equal(git(home, ["log", "-1", "--format=%B"]), message);
	assert.equal(git(home, ["show", "--name-only", "--format=", "-z", "HEAD"]).replace(/\0$/, ""), `global/notes/${name}`);
	assert.equal(
		fs.readFileSync(path.join(home, "global", "notes", name), "utf8"),
		'---\ndescription: description: "따옴표" & | ; > <\n---\nline two $(whoami)\n\tthree `id`\n',
	);
	assert.equal(lockPath(home), path.join(home, ".git", "xiegent-memory.lock"));
	assert.equal(fs.existsSync(lockPath(home)), false);
	assert.equal(git(home, ["status", "--porcelain"]), "");
});

// A pi stand-in for the quit tests: node --import <hermetic-env> <this> <args.json>. Loads the memory extension with a
// fake pi, redirects "git" to the fake git as withFakeGit does, starts one note write, and at exitAtMs quits the way
// pi's interactive shutdown does (pi 1.5.0 dist/modes/interactive/interactive-mode.js shutdown: runtimeHost.dispose()
// awaits every session_shutdown handler in turn, a throwing one is reported and skipped, then process.exit(0)). The quit
// comes at exitAtMs, or once the quitWhen file exists. What it saw goes to the report file, written before the exit.
const QUIT_CHILD = `import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
const a = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const cjs = createRequire(import.meta.url)("node:child_process");
const origSync = cjs.spawnSync;
const origSpawn = cjs.spawn;
const redirect = (file, argv, options) =>
	file === "git" && Array.isArray(argv) ? [process.execPath, [a.fakeScript, a.fakeConfig, ...argv], options] : [file, argv, options];
cjs.spawnSync = function (file, argv, options, ...rest) {
	return origSync.call(this, ...redirect(file, argv, options), ...rest);
};
cjs.spawn = function (file, argv, options, ...rest) {
	return origSpawn.call(this, ...redirect(file, argv, options), ...rest);
};
syncBuiltinESMExports();
const { applyWrite } = await import(a.storeUrl);
const { default: xiegentMemory } = await import(a.indexUrl);
const handlers = new Map();
const pi = {
	on: (name, handler) => {
		handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		return () => {};
	},
	registerTool: () => {},
	registerCommand: () => {},
	sendMessage: () => {},
	sendUserMessage: () => {},
};
const opts = { memoryHome: a.home, env: { ...process.env, PI_TASK_DEPTH: "0" } };
if (a.shutdownWriteWaitMs !== undefined) opts.shutdownWriteWaitMs = a.shutdownWriteWaitMs;
xiegentMemory(pi, opts);
const ctx = { cwd: a.cwd, hasUI: false, ui: { notify: () => {}, confirm: async () => true }, sessionManager: { getBranch: () => [], getSessionId: () => "s1" } };
const t0 = Date.now();
let outcome = null;
applyWrite(a.home, { scope: "global", target: "notes/" + a.name, action: "add", text: a.text, cwd: a.cwd }).then(
	(r) => (outcome = { commit: r.commit, file: r.file, at: Date.now() - t0 }),
	(e) => (outcome = { error: e.message, at: Date.now() - t0 }),
);
const quit = async () => {
	const quitAt = Date.now() - t0;
	const errors = [];
	for (const handler of handlers.get("session_shutdown") ?? []) {
		try {
			await handler({ type: "session_shutdown", reason: "quit" }, ctx);
		} catch (e) {
			errors.push(String(e?.message ?? e));
		}
	}
	fs.writeFileSync(a.report, JSON.stringify({ quitAt, exitAt: Date.now() - t0, outcome, errors }));
	process.exit(0);
};
if (a.quitWhen) {
	const poll = setInterval(() => {
		if (!fs.existsSync(a.quitWhen)) return;
		clearInterval(poll);
		void quit();
	}, 10);
} else setTimeout(quit, a.exitAtMs);
`;

const HERMETIC = pathToFileURL(path.join(import.meta.dirname, "hermetic-env.mjs")).href;
const STORE_URL = pathToFileURL(path.join(import.meta.dirname, "..", "extensions", "xiegent-memory", "store.ts")).href;
const INDEX_URL = pathToFileURL(path.join(import.meta.dirname, "..", "extensions", "xiegent-memory", "index.ts")).href;

/** Runs QUIT_CHILD on `home` and resolves once that process has exited, with its exit code, pid and report. */
async function quitDuringWrite({ home, cwd, fake, name, text, exitAtMs, quitWhen, shutdownWriteWaitMs }) {
	const dir = tmpDir("xmem-quit-");
	const script = path.join(dir, "quit-child.mjs");
	const argsFile = path.join(dir, "args.json");
	const report = path.join(dir, "report.json");
	fs.writeFileSync(script, QUIT_CHILD);
	const args = { home, cwd, name, text, exitAtMs, quitWhen, shutdownWriteWaitMs, report, fakeScript: fake.script, fakeConfig: fake.configPath, storeUrl: STORE_URL, indexUrl: INDEX_URL };
	fs.writeFileSync(argsFile, JSON.stringify(args));
	const child = spawnChild(process.execPath, ["--import", HERMETIC, script, argsFile], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
	let stderr = "";
	child.stderr.on("data", (d) => (stderr += d));
	const code = await new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (c) => resolve(c));
	});
	return { code, pid: child.pid, stderr, report: fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, "utf8")) : undefined };
}

test("decision A: pi quitting during a note write waits for it: the note is committed and no lock is left, as on main", async (t) => {
	const { home, cwd } = await seeded("quit");
	const headBefore = git(home, ["rev-parse", "HEAD"]);
	// Every git call takes SLOW_MS, so the write (at least 5 calls) is still running when the quit comes at 500 ms. The
	// wait bound is raised from its 10 s default so a loaded host cannot cut the write off (the next test does that).
	const fake = fakeGit({ sleepMs: SLOW_MS });
	const r = await quitDuringWrite({ home, cwd, fake, name: "quit.md", text: "note quit\nbody", exitAtMs: 500, shutdownWriteWaitMs: 120_000 });
	t.diagnostic(`quit asked at ${r.report?.quitAt} ms, write ended at ${r.report?.outcome?.at} ms, exit at ${r.report?.exitAt} ms`);
	assert.equal(r.code, 0, r.stderr);
	assert.deepEqual(r.report.errors, []);
	assert.equal(r.report.outcome?.file, "global/notes/quit.md", `the write ended before the exit: ${JSON.stringify(r.report)}`);
	assert.ok(r.report.outcome.at <= r.report.exitAt);
	assert.equal(fs.existsSync(lockPath(home)), false, "no lock is left");
	assert.equal(git(home, ["rev-parse", "HEAD"]), r.report.outcome.commit);
	assert.equal(git(home, ["rev-parse", "HEAD^"]), headBefore);
	assert.equal(git(home, ["log", "-1", "--format=%s"]), "memory: add global notes/quit.md");
	assert.equal(fs.readFileSync(path.join(home, "global/notes/quit.md"), "utf8"), "---\ndescription: note quit\n---\nbody\n");
	assert.equal(git(home, ["status", "--porcelain"]), "");
	assert.equal(fs.existsSync(path.join(home, ".git", "index.lock")), false);
});

test("decision A: past the shutdown wait bound the quit goes ahead: the dead pid's lock stays, nothing is committed, the next write reclaims it", async (t) => {
	const { home, cwd } = await seeded("quitb");
	const headBefore = git(home, ["rev-parse", "HEAD"]);
	const dir = tmpDir("xmem-quit-stop-");
	const stop = path.join(dir, "stop");
	const atCommit = path.join(dir, "at-commit");
	// The write's commit hangs until the stop file appears; the quit comes once that commit has started (the note is
	// written and staged by then), and the shutdown wait is bounded to 1 s here (10 s by default).
	const fake = fakeGit({ hangOn: "commit", hangUntil: stop, hangMarker: atCommit });
	let r;
	try {
		r = await quitDuringWrite({ home, cwd, fake, name: "late.md", text: "note late\nbody", quitWhen: atCommit, shutdownWriteWaitMs: 1_000 });
	} finally {
		fs.writeFileSync(stop, "");
	}
	const waited = r.report ? r.report.exitAt - r.report.quitAt : undefined;
	t.diagnostic(`quit asked at ${r.report?.quitAt} ms, exit at ${r.report?.exitAt} ms (waited ${waited} ms)`);
	assert.equal(r.code, 0, r.stderr);
	assert.equal(r.report.outcome, null, "the write had not ended at the exit");
	assert.ok(waited >= 900 && waited < 5_000, `the quit waited about the 1 s bound (${waited} ms)`);
	assert.equal(readLock(home)?.pid, r.pid, "the exited process's lock is left behind");
	assert.equal(git(home, ["rev-parse", "HEAD"]), headBefore, "nothing is committed");
	const left = git(home, ["status", "--porcelain"]);
	t.diagnostic(`left in the store: ${JSON.stringify(left)}`);
	assert.equal(left, "A  global/notes/late.md", "the note is staged but not committed");
	// The next write waits out its lock wait, proves the owner dead and reclaims the lock. It then commits what the
	// cut-off write left staged as the store's usual "pending changes" commit (as for a killed writer, #153), and
	// lands its own note on top: the cut-off note survives, under that message instead of its own.
	const t0 = Date.now();
	const next = await applyWrite(home, note("after.md", "note after\nbody", cwd), 300);
	t.diagnostic(`next write landed after ${Date.now() - t0} ms`);
	assert.equal(next.file, "global/notes/after.md");
	assert.equal(git(home, ["rev-parse", "HEAD"]), next.commit);
	assert.equal(git(home, ["rev-parse", "HEAD~2"]), headBefore);
	assert.equal(
		git(home, ["log", "-2", "--format=%s", "--name-only"]),
		"memory: add global notes/after.md\n\nglobal/notes/after.md\nxiegent-memory: commit pending changes before write\n\nglobal/notes/late.md",
	);
	assert.equal(fs.readFileSync(path.join(home, "global/notes/late.md"), "utf8"), "---\ndescription: note late\n---\nbody\n");
	assert.equal(git(home, ["status", "--porcelain"]), "");
	assert.equal(readLock(home), undefined);
});
