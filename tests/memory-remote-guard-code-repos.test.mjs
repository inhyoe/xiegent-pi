// remote-guard (extensions/xiegent-memory/remote-guard.ts): the memory store must never pull from or
// push to a xiegent code repo. Since the split, that is the original repo and the two repos split from
// it (xiegent-pi, xiegent-agy), in any URL form or case. Names that only start the same way (the real
// private memory repo, xiegent-pix) are not code repos and still pass to the later checks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import * as remoteGuard from "../extensions/xiegent-memory/remote-guard.ts";
import { ensureRepo, normalizeRemote } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const { checkRemote } = remoteGuard;

function storeWithOrigin(url) {
	const home = tmpDir("xmem-guard-");
	ensureRepo(home);
	execFileSync("git", ["remote", "add", "origin", "--", url], { cwd: home, stdio: ["ignore", "pipe", "pipe"] });
	return home;
}

const CODE_REPOS = [
	"https://github.com/inhyoe/xiegent-pi.git",
	"git@github.com:inhyoe/xiegent-pi.git",
	"ssh://git@github.com/inhyoe/xiegent-pi",
	"https://GitHub.com/Inhyoe/Xiegent-Pi/",
	"https://github.com/inhyoe/xiegent-agy.git",
	"git@github.com:Inhyoe/XIEGENT-AGY",
	"https://github.com/inhyoe/xiegent.git",
];

test("pull and push to a xiegent code repo (xiegent, xiegent-pi, xiegent-agy) are blocked before any privacy check", async () => {
	for (const url of CODE_REPOS) {
		const home = storeWithOrigin(url);
		for (const op of ["pull", "push"]) {
			let ghCalls = 0;
			const res = await checkRemote(home, {
				agentDir: tmpDir("xmem-guard-agent-"),
				op,
				ghIsPrivate: async () => {
					ghCalls++;
					return true; // even a private code repo is not a memory store
				},
			});
			assert.equal(res.ok, false, `${op} to ${url} must be blocked`);
			assert.match(res.reason, /^blocked remote: public repository github\.com\/inhyoe\/xiegent(-pi|-agy)? is forbidden$/, `${op} ${url}: ${res.reason}`);
			assert.equal(res.localOnly, undefined);
			assert.equal(ghCalls, 0, `ghIsPrivate must not run for ${url}`);
		}
	}
});

test("look-alike names are not code repos: the private memory repo and xiegent-pix still pass", async () => {
	for (const url of [
		"https://github.com/inhyoe/xiegent-private.git",
		"https://github.com/inhyoe/xiegent-pix.git",
		"https://github.com/other/xiegent-pi.git",
	]) {
		const home = storeWithOrigin(url);
		const pull = await checkRemote(home, { agentDir: tmpDir("xmem-guard-agent-"), op: "pull" });
		assert.equal(pull.ok, true, `pull from ${url} must pass: ${pull.ok ? "" : pull.reason}`);
		const push = await checkRemote(home, { agentDir: tmpDir("xmem-guard-agent-"), op: "push", ghIsPrivate: async () => true });
		assert.equal(push.ok, true, `push to private ${url} must pass: ${push.ok ? "" : push.reason}`);
	}
});

// ---- F1: canonical remote spelling & bypass resistance ----

const BLOCKED_REASON = /^blocked remote: public repository github\.com\/inhyoe\/xiegent(-pi|-agy)? is forbidden$/;

async function expectBlocked(home, label) {
	for (const op of ["pull", "push"]) {
		let ghCalls = 0;
		const res = await checkRemote(home, {
			agentDir: tmpDir("xmem-guard-agent-"),
			op,
			ghIsPrivate: async () => {
				ghCalls++;
				return true;
			},
		});
		assert.equal(res.ok, false, `${op} to ${label} must be blocked`);
		assert.match(res.reason, BLOCKED_REASON, `${op} ${label}: ${res.reason}`);
		assert.equal(res.localOnly, undefined);
		assert.equal(ghCalls, 0, `ghIsPrivate must not run for ${label}`);
	}
}

async function expectRejected(url, reason) {
	const home = storeWithOrigin(url);
	for (const op of ["pull", "push"]) {
		let ghCalls = 0;
		const res = await checkRemote(home, {
			agentDir: tmpDir("xmem-guard-agent-"),
			op,
			ghIsPrivate: async () => {
				ghCalls++;
				return true;
			},
		});
		assert.equal(res.ok, false, `${op} ${url} must be rejected`);
		assert.match(res.reason, reason, `${op} ${url}: ${res.reason}`);
		assert.equal(ghCalls, 0, `ghIsPrivate must not run for ${url}`);
	}
}

test("extra code-repo URL forms and xiegent-pi-memory look-alike behave correctly", async () => {
	for (const url of [
		"https://github.com/inhyoe/xiegent-pi",
		"https://github.com/inhyoe/xiegent-pi.git/",
		"ssh://git@github.com:22/inhyoe/xiegent-pi.git",
		"https://user@GitHub.com/Inhyoe/Xiegent-Pi/",
	]) {
		await expectBlocked(storeWithOrigin(url), url);
	}
	const home = storeWithOrigin("https://github.com/inhyoe/xiegent-pi-memory.git");
	const pull = await checkRemote(home, { agentDir: tmpDir("xmem-guard-agent-"), op: "pull" });
	assert.equal(pull.ok, true);
	const push = await checkRemote(home, { agentDir: tmpDir("xmem-guard-agent-"), op: "push", ghIsPrivate: async () => true });
	assert.equal(push.ok, true);
});

test("a git insteadOf rewrite that lands on xiegent-pi is blocked: the guard judges the URL git will use", async () => {
	const home = storeWithOrigin("mem:inhyoe/xiegent-pi");
	execFileSync("git", ["config", "url.https://github.com/.insteadOf", "mem:"], { cwd: home, stdio: ["ignore", "pipe", "pipe"] });
	await expectBlocked(home, "mem:inhyoe/xiegent-pi (insteadOf -> github.com/inhyoe/xiegent-pi)");
});

test("a push URL pointing at xiegent-pi behind a private fetch URL is blocked", async () => {
	const home = storeWithOrigin("https://github.com/inhyoe/xiegent-private.git");
	execFileSync("git", ["remote", "set-url", "--push", "origin", "https://github.com/inhyoe/xiegent-pi.git"], {
		cwd: home,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let ghCalls = 0;
	const res = await checkRemote(home, {
		agentDir: tmpDir("xmem-guard-agent-"),
		op: "push",
		ghIsPrivate: async () => {
			ghCalls++;
			return true;
		},
	});
	assert.equal(res.ok, false);
	assert.match(res.reason, /^blocked remote: push URL \(github\.com\/inhyoe\/xiegent-pi\) does not match fetch URL/);
	assert.equal(ghCalls, 0);
});

const CODE_REPO_SPELLINGS = [
	"https://github.com/inhyoe/./xiegent-pi.git",
	"https://github.com/inhyoe/xiegent%2Dpi.git",
	"https://github.com/inhyoe//xiegent-pi.git",
	"https://github.com/inhyoe/xiegent-pi/.",
	"https://github.com/x/../inhyoe/xiegent-pi.git",
	"https://www.github.com/inhyoe/xiegent-pi.git",
	"https://github.com./inhyoe/xiegent-pi.git",
	"ssh://git@ssh.github.com:443/inhyoe/xiegent-pi.git",
	"https://github.com/inhyoe/XIEGENT-PI.GIT",
	"https://github.com/inhyoe/xiegent%2dagy",
	"https://github.com/%69nhyoe/xiegent",
	"git@www.github.com:inhyoe/./xiegent-agy.git",
	"https://github.com/inhyoe/xiegent-pi.git/./",
	"https://github.com/inhyoe/xiegent-pi?foo=1",
	"https://github.com/inhyoe/xiegent-pi#frag",
	"https://github.com/inhyoe/xiegent-pi.git?foo=1#frag",
	"https://github.com/inhyoe/xiegent-agy?ref=main",
	"https://github.com/inhyoe/xiegent#section",
	"https://github.com/a/../inhyoe/xiegent-pi.git",
];

test("F1: every spelling git and GitHub resolve to a code repo is blocked for pull and push with no pin, before any privacy lookup", async () => {
	for (const url of CODE_REPO_SPELLINGS) await expectBlocked(storeWithOrigin(url), url);
});

test("F1: canonicalRemote folds host aliases, dots, empty and dot segments, escapes and .git, and keeps local paths", () => {
	assert.equal(typeof remoteGuard.canonicalRemote, "function", "canonicalRemote must be exported");
	const { canonicalRemote } = remoteGuard;
	const cases = [
		["github.com/inhyoe/xiegent-pi", "github.com/inhyoe/xiegent-pi"],
		["github.com/inhyoe/./xiegent-pi", "github.com/inhyoe/xiegent-pi"],
		["github.com/inhyoe//xiegent-pi", "github.com/inhyoe/xiegent-pi"],
		["github.com/inhyoe/xiegent-pi/.", "github.com/inhyoe/xiegent-pi"],
		["github.com/x/../inhyoe/xiegent-pi", "github.com/inhyoe/xiegent-pi"],
		["github.com/inhyoe/xiegent%2Dpi", "github.com/inhyoe/xiegent-pi"],
		["www.github.com/inhyoe/xiegent-pi", "github.com/inhyoe/xiegent-pi"],
		["ssh.github.com/inhyoe/xiegent-pi", "github.com/inhyoe/xiegent-pi"],
		["github.com./inhyoe/xiegent-pi", "github.com/inhyoe/xiegent-pi"],
		["github.com/inhyoe/xiegent-pi?foo=1", "github.com/inhyoe/xiegent-pi"],
		["github.com/inhyoe/xiegent-pi#frag", "github.com/inhyoe/xiegent-pi"],
		["github.com/inhyoe/xiegent-pi.git?foo=1#frag", "github.com/inhyoe/xiegent-pi"],
		["GitHub.com/Inhyoe/Memory.GIT", "github.com/Inhyoe/Memory"],
		["github.com/inhyoe/mem.git.git", "github.com/inhyoe/mem"],
		["gitlab.com/group/sub/mem", "gitlab.com/group/sub/mem"],
		["my_ssh-alias/inhyoe/mem", "my_ssh-alias/inhyoe/mem"],
		["/srv/git/mem", "/srv/git/mem"],
		["C:/Users/u/mem", "C:/Users/u/mem"],
		["./mem", "./mem"],
		["../mem", "../mem"],
		["~/mem", "~/mem"],
	];
	for (const [input, want] of cases) assert.equal(canonicalRemote(input), want, input);
	for (const bad of [
		"github.com/inhyoe/xiegent%2Fpi",
		"github.com/inhyoe/xiegent%5Cpi",
		"github.com/inhyoe/xiegent%252Dpi",
		"github.com/inhyoe/xiegent%3Fpi",
		"github.com/inhyoe/xiegent%23pi",
		"github.com/inhyoe/xiegent%00pi",
		"github.com/inhyoe/xiegent%0Api",
		"github.com/inhyoe/xiegent%zzpi",
		"github.com/../inhyoe/xiegent-pi",
		"github.com/.git",
		"github.com",
		"github.com/",
		"git%68ub.com/inhyoe/xiegent-pi",
		"[::1]/inhyoe/mem",
		"gíthub.com/inhyoe/xiegent-pi",
		"mem",
	]) {
		assert.equal(canonicalRemote(bad), null, bad);
	}
	assert.equal(canonicalRemote(normalizeRemote("ssh://git@ssh.github.com:443/inhyoe/xiegent-pi.git")), "github.com/inhyoe/xiegent-pi");
	assert.equal(canonicalRemote(normalizeRemote("git@github.com:inhyoe/xiegent-private.git")), "github.com/inhyoe/xiegent-private");
});

test("F1: a non-canonical spelling of any other repo fails closed for pull and push", async () => {
	const NOT_CANONICAL = /^blocked remote: origin URL is not in canonical form \(/;
	for (const url of [
		"https://github.com/inhyoe/./xiegent-private.git",
		"https://www.github.com/inhyoe/xiegent-private.git",
		"https://github.com./inhyoe/xiegent-private.git",
		"https://github.com/inhyoe//xiegent-private.git",
		"https://github.com/a/../inhyoe/xiegent-private.git",
		"https://github.com/inhyoe/xiegent-private.git/./",
		"https://github.com/inhyoe/xiegent%2Dprivate.git",
		"https://github.com/inhyoe/Memory.GIT",
		"https://github.com/inhyoe/xiegent%2Fpi.git",
		"https://github.com/../inhyoe/xiegent-private.git",
		"https://github.com/inhyoe/xiegent-private?foo=1",
		"https://github.com/inhyoe/xiegent-private#frag",
		"https://github.com/inhyoe/xiegent-private%3Ffoo=1",
		"https://github.com/inhyoe/xiegent-private%23frag",
	]) {
		await expectRejected(url, NOT_CANONICAL);
	}
});

test("F1: canonicalRemote strips long trailing host-dot runs in linear time (100k dots + letter)", () => {
	assert.equal(typeof remoteGuard.canonicalRemote, "function", "canonicalRemote must be exported");
	const { canonicalRemote } = remoteGuard;
	const t0 = performance.now();
	assert.equal(canonicalRemote(`${".".repeat(100_000)}a/inhyoe/xiegent-pi`), null);
	assert.equal(canonicalRemote(`github.com${".".repeat(100_000)}/inhyoe/xiegent-pi`), "github.com/inhyoe/xiegent-pi");
	const elapsed = performance.now() - t0;
	assert.ok(elapsed < 200, `canonicalRemote took ${elapsed.toFixed(1)}ms on 100k dots; expected linear time (<200ms)`);
});

test("F1: a github.com origin that is not exactly owner/repo fails closed", async () => {
	for (const url of ["https://github.com/inhyoe/xiegent-private/extra.git", "https://github.com/inhyoe.git", "https://github.com/a/b/c/d"]) {
		await expectRejected(url, /^blocked remote: a github\.com origin must be owner\/repo \(/);
	}
});

test("F1: canonical remotes off github.com keep passing: a gitlab subgroup and a local bare repo", async () => {
	const bare = tmpDir("xmem-guard-bare-");
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q", "--bare"], { cwd: bare, stdio: ["ignore", "pipe", "pipe"] });
	for (const url of ["https://gitlab.com/group/sub/mem.git", bare]) {
		const home = storeWithOrigin(url);
		const pull = await checkRemote(home, { agentDir: tmpDir("xmem-guard-agent-"), op: "pull" });
		assert.equal(pull.ok, true, `pull from ${url} must pass: ${pull.ok ? "" : pull.reason}`);
		const push = await checkRemote(home, { agentDir: tmpDir("xmem-guard-agent-"), op: "push", ghIsPrivate: async () => true });
		assert.equal(push.ok, true, `push to private ${url} must pass: ${push.ok ? "" : push.reason}`);
	}
});

test("F1: Korean and space paths in store and local bare repo pass canonical checks and still block code repo spellings", async () => {
	const root = tmpDir("xmem-guard-kr- ");
	const bare = `${root}/한글 베어 공백`;
	const store = `${root}/한글 스토어 공백`;
	const blockedStore = `${root}/한글 차단 공백`;
	const agentDir = `${root}/한글 에이전트 공백`;
	const { mkdirSync } = await import("node:fs");
	mkdirSync(bare, { recursive: true });
	mkdirSync(store, { recursive: true });
	mkdirSync(blockedStore, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q", "--bare"], { cwd: bare, stdio: ["ignore", "pipe", "pipe"] });
	ensureRepo(store);
	execFileSync("git", ["remote", "add", "origin", "--", bare], { cwd: store, stdio: ["ignore", "pipe", "pipe"] });
	const pull = await checkRemote(store, { agentDir, op: "pull" });
	assert.equal(pull.ok, true, `pull failed: ${pull.ok ? "" : pull.reason}`);
	const push = await checkRemote(store, { agentDir, op: "push", ghIsPrivate: async () => true });
	assert.equal(push.ok, true, `push failed: ${push.ok ? "" : push.reason}`);

	ensureRepo(blockedStore);
	execFileSync("git", ["remote", "add", "origin", "--", "https://github.com./inhyoe/XIEGENT-PI.GIT?foo=1"], {
		cwd: blockedStore,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const blocked = await checkRemote(blockedStore, { agentDir, op: "pull" });
	assert.equal(blocked.ok, false);
	assert.match(blocked.reason, BLOCKED_REASON);
});

test("#3: an SSH host alias that leads to github.com is blocked for a code repo, and passes for another repo or host", async () => {
	const hosts = { "GitHub-Work": "github.com", "gh443": "ssh.github.com", mirror: "git.example.com" };
	const check = (url, op) =>
		checkRemote(storeWithOrigin(url), {
			agentDir: tmpDir("xmem-guard-agent-"),
			op,
			ghIsPrivate: async () => true,
			sshHostName: async (host) => hosts[host],
		});
	for (const op of ["pull", "push"]) {
		for (const url of ["git@GitHub-Work:inhyoe/xiegent-pi.git", "gh443:Inhyoe/xiegent", "ssh://git@gh443:443/inhyoe/xiegent-agy.git"]) {
			const res = await check(url, op);
			assert.equal(res.ok, false, `${op} ${url}`);
			assert.match(res.reason, BLOCKED_REASON);
		}
		for (const url of ["git@GitHub-Work:inhyoe/xiegent-private.git", "git@mirror:inhyoe/xiegent-pi.git", "git@unknown:inhyoe/xiegent-pi.git"]) {
			assert.equal((await check(url, op)).ok, true, `${op} ${url}`);
		}
	}
});

test("#3: without an injected lookup the alias is resolved by `ssh -G`", { skip: process.platform === "win32" }, async () => {
	const bin = tmpDir("xmem-guard-bin-");
	writeFileSync(join(bin, "ssh"), '#!/bin/sh\n[ "$1 $2 $3" = "-G -- work" ] && echo "user git" && echo "hostname github.com"\n', { mode: 0o755 });
	const home = storeWithOrigin("git@work:inhyoe/xiegent-pi.git");
	const savedPath = process.env.PATH;
	process.env.PATH = `${bin}${delimiter}${savedPath}`;
	try {
		const res = await checkRemote(home, { agentDir: tmpDir("xmem-guard-agent-"), op: "pull" });
		assert.equal(res.ok, false);
		assert.match(res.reason, BLOCKED_REASON);
	} finally {
		process.env.PATH = savedPath;
	}
});
