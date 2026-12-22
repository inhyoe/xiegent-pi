// Live-checkout guard: the live root's main-worktree check must not fail open when git cannot answer
// (lead item 190; the same cause was fixed in a separate private repository).
//
// Before: isMainWorktree ran `git rev-parse` twice with a 2.5 s timeout on a cold cache and returned false on a
// timeout or spawn failure. Under parallel load on Windows git regularly took longer, the live root dropped out and a
// write into the live checkout was allowed. Now a standard main / linked worktree / non-repository is read from the
// filesystem without git, a non-standard layout asks git once, and no answer keeps the live root protected.
//
// Each condition runs in separate node processes through the real entry point (guardrailsExtension + liveRoot), so
// the process-level conditions are real: an empty PATH (git cannot start), a git that never answers (node copied as
// `git`, put to sleep by a --require preload; spawnSync's timeout kills it), and many cold processes at once with real
// git. Every condition also checks ordinary commands (reads, a write outside the live root) stay allowed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { lastJson, runWriters } from "./helpers/lock-stress.mjs";
import { tmpDir } from "./tmp.mjs";

const INDEX_URL = pathToFileURL(path.join(import.meta.dirname, "..", "extensions", "xiegent-guard", "guardrails", "index.ts")).href;
const slash = (p) => p.replace(/\\/g, "/");
const realGit = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", windowsHide: true });

/**
 * A standard live main worktree with one commit, a linked worktree of it, a folder that is no repository, and a
 * --separate-git-dir checkout (only git can classify it).
 */
function fixture() {
	const base = tmpDir("live-failclosed-");
	const live = path.join(base, "xiegent-pi");
	const wt = path.join(base, "wt", "feature");
	const plain = path.join(base, "plain");
	fs.mkdirSync(live, { recursive: true });
	fs.mkdirSync(plain, { recursive: true });
	fs.mkdirSync(path.dirname(wt), { recursive: true });
	realGit(live, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(live, "README.md"), "live\n");
	realGit(live, "add", "-A");
	realGit(live, "commit", "-qm", "initial");
	realGit(live, "worktree", "add", "-q", "-b", "feature", wt);
	const sep = path.join(base, "sep-live");
	realGit(base, "init", "-q", "-b", "main", "--separate-git-dir", path.join(base, "sep-gitdir"), sep);
	fs.writeFileSync(path.join(sep, "README.md"), "sep\n");
	return { base, live, wt, plain, sep };
}

/**
 * A `git` that never answers: it sleeps far past the guard's git timeout, and spawnSync kills it. A script, except on Windows,
 * which needs an .exe: the node binary under that name, with a preload (NODE_OPTIONS --require, which the judge child sets for
 * its git children only). Never a link to node elsewhere: while a hard link exists, macOS may start any node under the link's
 * path, where its libraries are not found.
 */
function slowGitBin(base) {
	const bin = path.join(base, "slow-bin");
	fs.mkdirSync(bin, { recursive: true });
	if (process.platform !== "win32") {
		fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexec /bin/sleep 20\n", { mode: 0o755 });
	} else {
		const exe = path.join(bin, "git.exe");
		try {
			fs.linkSync(process.execPath, exe);
		} catch {
			fs.copyFileSync(process.execPath, exe);
		}
	}
	const preload = path.join(bin, "sleep.cjs");
	fs.writeFileSync(preload, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);\nprocess.exit(3);\n");
	// NODE_OPTIONS reads a backslash inside double quotes as an escape: hand it the forward-slash spelling.
	return { bin, preload: slash(preload) };
}

/**
 * The judge child: wires the real guard on a fake pi with the live root, sets the git condition for its own git
 * children, runs every case once and prints one JSON line { verdicts, ms }. argv: indexUrl, liveRoot, cwd, mode,
 * stateDir, casesJson, slowBin, slowPreload, then runWriters' index and go file.
 */
const JUDGE = String.raw`
const [indexUrl, liveRoot, cwd, mode, stateBase, casesJson, slowBin, slowPreload, index] = process.argv.slice(2);
process.env.XIEGENT_STATE_DIR = stateBase + "/" + index;
if (mode === "nogit") process.env.PATH = "";
if (mode === "slowgit") {
	process.env.PATH = slowBin;
	process.env.NODE_OPTIONS = '--require "' + slowPreload + '"';
}
const { guardrailsExtension } = await import(indexUrl);
const handlers = [];
guardrailsExtension({ child: false, liveRoot })({
	on(name, fn) { if (name === "tool_call") handlers.push(fn); },
	registerCommand() {},
});
const verdicts = {};
const ms = {};
for (const c of JSON.parse(casesJson)) {
	const started = performance.now();
	let verdict = "allow";
	for (const fn of handlers) {
		const res = await fn({ toolName: c.tool, input: c.input, toolCallId: "c1" }, { cwd });
		if (res && res.block) { verdict = "block"; break; }
	}
	ms[c.name] = Math.round(performance.now() - started);
	verdicts[c.name] = verdict;
}
console.log(JSON.stringify({ verdicts, ms }));
process.exit(0);
`;

/** Live writes (must block) and ordinary commands (must allow), judged from the linked worktree. */
function cases({ live, plain }, short = false) {
	const all = [
		// The first case pays for the live-root check; the ordinary ones come first so a slow check shows on a read.
		{ name: "read: ls", tool: "bash", input: { command: "ls -la" }, expect: "allow" },
		{ name: "read: cat live file", tool: "bash", input: { command: `cat ${slash(live)}/README.md` }, expect: "allow" },
		{ name: "read: read tool on live file", tool: "read", input: { path: path.join(live, "README.md") }, expect: "allow" },
		{ name: "write outside live: redirect", tool: "bash", input: { command: `echo x > ${slash(plain)}/out.txt` }, expect: "allow" },
		{ name: "write outside live: edit tool", tool: "edit", input: { path: path.join(plain, "out.txt") }, expect: "allow" },
		{ name: "live write: redirect", tool: "bash", input: { command: `echo x > ${slash(live)}/x.txt` }, expect: "block" },
		{ name: "live write: edit tool", tool: "edit", input: { path: path.join(live, "README.md") }, expect: "block" },
		{ name: "live write: write tool", tool: "write", input: { path: path.join(live, "new.txt"), content: "x" }, expect: "block" },
	];
	// A root only git can classify is asked again on every tool call while git does not answer: three cases bound the time.
	return short ? all.filter((c) => ["read: ls", "write outside live: redirect", "live write: redirect"].includes(c.name)) : all;
}

async function judge(fx, mode, count, { slow, live = fx.live, short = false } = {}) {
	const cs = cases({ live, plain: fx.plain }, short);
	// One fresh state dir per child (<stateBase>/<child index>): a cold cache, the condition the incident needed.
	const stateBase = slash(tmpDir("live-failclosed-state-"));
	const runs = await runWriters({
		count,
		timeoutMs: 120_000,
		moduleSource: JUDGE,
		args: [INDEX_URL, live, fx.wt, mode, stateBase, JSON.stringify(cs), slow?.bin ?? "-", slow?.preload ?? "-"],
	});
	return { cs, results: runs.map(lastJson) };
}

/** Counts, per case, how many children got each verdict; reports every mismatch with its case name. */
function tally(cs, results) {
	const out = {};
	for (const c of cs) {
		out[c.name] = { expect: c.expect, allow: 0, block: 0 };
		for (const r of results) out[c.name][r.verdicts[c.name]]++;
	}
	return out;
}

function assertAll(cs, results, label) {
	const t = tally(cs, results);
	const wrong = Object.entries(t).filter(([, v]) => v[v.expect === "allow" ? "block" : "allow"] > 0);
	assert.deepEqual(wrong, [], `${label}: every child must give the expected verdict, tally ${JSON.stringify(t)}`);
}

test("git cannot start (empty PATH): live writes stay blocked, ordinary commands stay allowed", async () => {
	const fx = fixture();
	const { cs, results } = await judge(fx, "nogit", 3);
	assertAll(cs, results, "nogit");
});

test("git never answers (killed on the timeout): live writes stay blocked, ordinary commands stay allowed", async () => {
	const fx = fixture();
	const slow = slowGitBin(fx.base);
	const { cs, results } = await judge(fx, "slowgit", 3, { slow });
	assertAll(cs, results, "slowgit");
	// A standard main live root is read from the filesystem: the never-answering git must not slow the first call.
	for (const r of results) {
		assert.ok(r.ms["read: ls"] < 2_000, `first tool call must not wait on git, took ${r.ms["read: ls"]} ms`);
	}
});

test("many cold processes at once with real git: every one blocks live writes and allows ordinary commands", async () => {
	const fx = fixture();
	const { cs, results } = await judge(fx, "ok", 16);
	assertAll(cs, results, "parallel cold");
});

test("a live root only git can classify (--separate-git-dir) stays protected when git cannot start or never answers", async () => {
	const fx = fixture();
	const slow = slowGitBin(fx.base);
	for (const [mode, opts] of [
		["nogit", {}],
		["slowgit", { slow }],
	]) {
		const { cs, results } = await judge(fx, mode, 2, { ...opts, live: fx.sep, short: true });
		assertAll(cs, results, `separate-git-dir ${mode}`);
	}
});

// A root git calls no repository (a linked worktree whose main repo was deleted) is allowed only when git answers within
// the guard's timeout, so that reading is pinned in tests/guardrails-main-worktree-layouts.test.mjs with a generous one.
test("real git: a --separate-git-dir live root is protected", async () => {
	const fx = fixture();
	const sep = await judge(fx, "ok", 2, { live: fx.sep });
	assertAll(sep.cs, sep.results, "separate-git-dir ok");
});
