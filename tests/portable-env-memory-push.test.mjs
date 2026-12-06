// Portable-env memory push tests: R2 remote-guard, sync-push, overlay commit, store commit hooks,
// and R8 pre-push secret / path / symlink / mcp.json checks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { getPortableEnvState, readEnvLocalState, updateEnvLocalState } from "../extensions/shared/portable-env.ts";
import { checkRemote } from "../extensions/xiegent-memory/remote-guard.ts";
import { createCommitOverlayPath, pushMemory } from "../extensions/xiegent-memory/sync-push.ts";
import {
	applyBatch,
	ensureRepo,
	mergeLegacyProjectByName,
	migrateProvenLegacyProjects,
	projectId,
	updateLedger,
} from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

function git(cwd, ...args) {
	return execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
		{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

function makeBareRemote() {
	const dir = tmpDir("xmem-bare-");
	git(dir, "init", "--bare", "--initial-branch=main");
	return dir;
}

function makeLocalStore(originUrl) {
	const home = tmpDir("xmem-push-");
	ensureRepo(home);
	if (originUrl !== undefined) {
		git(home, "remote", "add", "origin", "--", originUrl);
	}
	return home;
}

test("Row 7 (Scenario 2-6): checkRemote returns localOnly: true silently when origin is absent", async () => {
	const home = makeLocalStore(undefined);
	const agentDir = tmpDir("xmem-agent-");
	let ghCalls = 0;
	const res = await checkRemote(home, {
		agentDir,
		op: "push",
		ghIsPrivate: async () => {
			ghCalls++;
			return true;
		},
	});
	assert.equal(res.ok, false);
	assert.equal(res.localOnly, true);
	assert.equal(ghCalls, 0);
});

test("Row 1: checkRemote and pushMemory block public inhyoe/xiegent in any URL form or case for both pull and push", async () => {
	const agentDir = tmpDir("xmem-agent-");
	const cwd = tmpDir("xmem-cwd-");
	const publicUrls = [
		"https://github.com/inhyoe/xiegent.git",
		"git@github.com:inhyoe/xiegent.git",
		"https://GitHub.com/Inhyoe/Xiegent",
	];
	for (const url of publicUrls) {
		const home = makeLocalStore(url);
		await applyBatch(home, [{ scope: "global", target: "notes/r1.md", action: "add", text: "r1\nbody", cwd }]);
		for (const op of ["pull", "push"]) {
			let ghCalls = 0;
			const res = await checkRemote(home, {
				agentDir,
				op,
				ghIsPrivate: async () => {
					ghCalls++;
					return true;
				},
			});
			assert.equal(res.ok, false, `expected ${op} on ${url} to be blocked`);
			assert.equal(res.localOnly, undefined);
			assert.equal(ghCalls, 0, `ghIsPrivate must not run for blocked ${url}`);
		}
		const pushRes = await pushMemory(home, {
			agentDir,
			sessionKey: `s-row1-${url}`,
			ghIsPrivate: async () => true,
		});
		assert.equal(pushRes.status, "blocked");
	}
});

test("Row 2: checkRemote and pushMemory block push when push URL differs from fetch URL or when multiple push URLs exist", async () => {
	const agentDir = tmpDir("xmem-agent-");
	const cwd = tmpDir("xmem-cwd-");
	const bare = makeBareRemote();
	const swappedBare = makeBareRemote();

	// Swapped push URL -> public
	const home1 = makeLocalStore(bare);
	git(home1, "remote", "set-url", "--push", "origin", "https://github.com/inhyoe/xiegent.git");
	let ghCalls = 0;
	const r1 = await checkRemote(home1, {
		agentDir,
		op: "push",
		ghIsPrivate: async () => {
			ghCalls++;
			return true;
		},
	});
	assert.equal(r1.ok, false);
	assert.equal(ghCalls, 0);

	// Swapped push URL -> another bare remote (proves push-vs-fetch mismatch independently of public-repo check)
	const home1b = makeLocalStore(bare);
	git(home1b, "remote", "set-url", "--push", "origin", swappedBare);
	await applyBatch(home1b, [{ scope: "global", target: "notes/r2.md", action: "add", text: "r2\nbody", cwd }]);
	const p1b = await pushMemory(home1b, {
		agentDir,
		sessionKey: "s-row2-swap",
		ghIsPrivate: async () => true,
	});
	assert.equal(p1b.status, "blocked");
	assert.equal(bareHead(bare), null);
	assert.equal(bareHead(swappedBare), null);

	// Two push URLs (one matching fetch, one extra)
	const home2 = makeLocalStore(bare);
	const extraBare = makeBareRemote();
	git(home2, "remote", "set-url", "--add", "--push", "origin", bare);
	git(home2, "remote", "set-url", "--add", "--push", "origin", extraBare);
	await applyBatch(home2, [{ scope: "global", target: "notes/r2b.md", action: "add", text: "r2b\nbody", cwd }]);
	const r2 = await checkRemote(home2, {
		agentDir,
		op: "push",
		ghIsPrivate: async () => {
			ghCalls++;
			return true;
		},
	});
	assert.equal(r2.ok, false);
	assert.equal(ghCalls, 0);
	const p2 = await pushMemory(home2, {
		agentDir,
		sessionKey: "s-row2-multi",
		ghIsPrivate: async () => true,
	});
	assert.equal(p2.status, "blocked");
	assert.equal(bareHead(bare), null);
	assert.equal(bareHead(extraBare), null);
});

test("Row 3: checkRemote and pushMemory expand insteadOf via git remote get-url and block public target", async () => {
	const agentDir = tmpDir("xmem-agent-");
	const cwd = tmpDir("xmem-cwd-");
	const home = makeLocalStore("priv:xiegent.git");
	git(home, "config", "url.https://github.com/inhyoe/.insteadOf", "priv:");
	await applyBatch(home, [{ scope: "global", target: "notes/r3.md", action: "add", text: "r3\nbody", cwd }]);
	let ghCalls = 0;
	const pullRes = await checkRemote(home, {
		agentDir,
		op: "pull",
		ghIsPrivate: async () => {
			ghCalls++;
			return true;
		},
	});
	const pushRes = await checkRemote(home, {
		agentDir,
		op: "push",
		ghIsPrivate: async () => {
			ghCalls++;
			return true;
		},
	});
	assert.equal(pullRes.ok, false);
	assert.equal(pushRes.ok, false);
	const pushMemRes = await pushMemory(home, {
		agentDir,
		sessionKey: "s-row3",
		ghIsPrivate: async () => {
			ghCalls++;
			return true;
		},
	});
	assert.equal(pushMemRes.status, "blocked");
	assert.ok(pushMemRes.notice && pushMemRes.notice.includes("inhyoe/xiegent"));
	assert.equal(ghCalls, 0);
});

test("Row 4: checkRemote and pushMemory block leading '-', --upload-pack, ext::/fd:: transports, and control chars before fetch/push", async () => {
	const agentDir = tmpDir("xmem-agent-");
	const cwd = tmpDir("xmem-cwd-");
	const badUrls = [
		"-evil",
		"--upload-pack=x",
		"https://example.com/repo --upload-pack=x",
		"ext::sh -c x",
		"fd::1,2",
		"https://example.com/bad\u0007url",
	];
	for (const bad of badUrls) {
		const home = makeLocalStore(bad);
		await applyBatch(home, [{ scope: "global", target: "notes/r4.md", action: "add", text: "r4\nbody", cwd }]);
		for (const op of ["pull", "push"]) {
			let ghCalls = 0;
			const res = await checkRemote(home, {
				agentDir,
				op,
				ghIsPrivate: async () => {
					ghCalls++;
					return true;
				},
			});
			assert.equal(res.ok, false, `expected ${op} on ${JSON.stringify(bad)} to be blocked`);
			assert.equal(res.localOnly, undefined);
			assert.equal(ghCalls, 0);
		}
		let pushGhCalls = 0;
		const pushRes = await pushMemory(home, {
			agentDir,
			sessionKey: `s-row4-${bad}`,
			ghIsPrivate: async () => {
				pushGhCalls++;
				return true;
			},
		});
		assert.equal(pushRes.status, "blocked");
		assert.ok(pushRes.notice && pushRes.notice.length > 0);
		assert.equal(pushGhCalls, 0);
	}
});

test("Row 5: checkRemote and pushMemory enforce pinnedPrivateRemote, ghIsPrivate proof, 24h TTL, future timestamp invalidation, and offline verified fallback", async () => {
	const bare1 = makeBareRemote();
	const bare2 = makeBareRemote();
	const home1 = makeLocalStore(bare1);
	const home2 = makeLocalStore(bare2);
	const cwd = tmpDir("xmem-cwd-");
	await applyBatch(home1, [{ scope: "global", target: "notes/r5a.md", action: "add", text: "r5a\nbody", cwd }]);
	await applyBatch(home2, [{ scope: "global", target: "notes/r5b.md", action: "add", text: "r5b\nbody", cwd }]);

	// First connect with ghIsPrivate -> undefined: blocked (pushMemory leaves bare1 untouched)
	const agentA = tmpDir("xmem-agent-");
	const unverified = await checkRemote(home1, {
		agentDir: agentA,
		op: "push",
		ghIsPrivate: async () => undefined,
	});
	assert.equal(unverified.ok, false);
	const unverifiedPush = await pushMemory(home1, {
		agentDir: agentA,
		sessionKey: "s-row5-unverified",
		ghIsPrivate: async () => undefined,
	});
	assert.equal(unverifiedPush.status, "blocked");
	assert.ok(unverifiedPush.notice && unverifiedPush.notice.length > 0);
	assert.equal(bareHead(bare1), null);

	// First connect with ghIsPrivate -> false: blocked, does not pin, leaves bare1 untouched
	const pub = await checkRemote(home1, {
		agentDir: agentA,
		op: "push",
		ghIsPrivate: async () => false,
	});
	assert.equal(pub.ok, false);
	const pubPush = await pushMemory(home1, {
		agentDir: agentA,
		sessionKey: "s-row5-public",
		ghIsPrivate: async () => false,
	});
	assert.equal(pubPush.status, "blocked");
	assert.ok(pubPush.notice && pubPush.notice.length > 0);
	assert.equal(bareHead(bare1), null);
	assert.equal(readEnvLocalState(agentA).state.pinnedPrivateRemote, undefined);

	// First connect with ghIsPrivate -> true: pins and caches verifiedPrivateAt
	const t0 = Date.UTC(2026, 10, 23, 12, 0, 0);
	let ghCalls = 0;
	const okFirst = await checkRemote(home1, {
		agentDir: agentA,
		op: "push",
		now: () => t0,
		ghIsPrivate: async () => {
			ghCalls++;
			return true;
		},
	});
	assert.equal(okFirst.ok, true);
	assert.equal(ghCalls, 1);
	const saved = readEnvLocalState(agentA).state;
	assert.equal(saved.verifiedPrivate, true);
	assert.equal(saved.pinnedPrivateRemote, okFirst.remote);

	// Within 24h: uses cache without calling ghIsPrivate
	const okCached = await checkRemote(home1, {
		agentDir: agentA,
		op: "push",
		now: () => t0 + 23 * 3600 * 1000,
		ghIsPrivate: async () => {
			ghCalls++;
			return false;
		},
	});
	assert.equal(okCached.ok, true);
	assert.equal(ghCalls, 1);

	// Pinned remote mismatch: blocks pull and push (pushMemory leaves bare2 untouched)
	const mismatchPull = await checkRemote(home2, { agentDir: agentA, op: "pull" });
	const mismatchPush = await checkRemote(home2, {
		agentDir: agentA,
		op: "push",
		ghIsPrivate: async () => true,
	});
	assert.equal(mismatchPull.ok, false);
	assert.equal(mismatchPush.ok, false);
	const mismatchPushMem = await pushMemory(home2, {
		agentDir: agentA,
		sessionKey: "s-row5-mismatch",
		ghIsPrivate: async () => true,
	});
	assert.equal(mismatchPushMem.status, "blocked");
	assert.ok(mismatchPushMem.notice && mismatchPushMem.notice.includes("pinnedPrivateRemote"));
	assert.equal(bareHead(bare2), null);

	// Expired (> 24h) + ghIsPrivate -> undefined (offline): allowed because previously verified pinned remote
	const okOffline = await checkRemote(home1, {
		agentDir: agentA,
		op: "push",
		now: () => t0 + 25 * 3600 * 1000,
		ghIsPrivate: async () => {
			ghCalls++;
			return undefined;
		},
	});
	assert.equal(okOffline.ok, true);
	assert.equal(ghCalls, 2);

	// pushMemory with ghIsPrivate -> undefined on previously verified pinned remote (expire cache first) pushes cleanly
	updateEnvLocalState(agentA, {
		verifiedPrivateAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString(),
	});
	const okOfflinePush = await pushMemory(home1, {
		agentDir: agentA,
		sessionKey: "s-row5-verified-offline",
		ghIsPrivate: async () => undefined,
	});
	assert.equal(okOfflinePush.status, "pushed");
	assert.equal(bareHead(bare1), git(home1, "rev-parse", "HEAD"));

	// Expired (> 24h) + ghIsPrivate -> false (repo became public): blocked
	// The push above ran on the real clock and left verifiedPrivateAt at Date.now() - 25h; put the proof back
	// on t0's clock, or from 2026-11-24 15:00 UTC on t0 + 26h falls inside its 24h cache and nothing is queried.
	updateEnvLocalState(agentA, { verifiedPrivateAt: new Date(t0).toISOString() });
	const turnedPublic = await checkRemote(home1, {
		agentDir: agentA,
		op: "push",
		now: () => t0 + 26 * 3600 * 1000,
		ghIsPrivate: async () => false,
	});
	assert.equal(turnedPublic.ok, false);

	// Future verifiedPrivateAt invalidates cache (must re-query ghIsPrivate)
	const agentB = tmpDir("xmem-agent-");
	const pin = okFirst.remote;
	updateEnvLocalState(agentB, {
		pinnedPrivateRemote: pin,
		verifiedPrivate: true,
		verifiedPrivateAt: new Date(t0 + 3600 * 1000).toISOString(),
	});
	let futureCalls = 0;
	const futureBlocked = await checkRemote(home1, {
		agentDir: agentB,
		op: "push",
		now: () => t0,
		ghIsPrivate: async () => {
			futureCalls++;
			return false;
		},
	});
	assert.equal(futureCalls, 1);
	assert.equal(futureBlocked.ok, false);
});

function bareHead(bareDir) {
	try {
		return git(bareDir, "rev-parse", "refs/heads/main");
	} catch {
		return null;
	}
}

test("Row 7 (Scenario 2-6): pushMemory is silent local-only with zero gh/push calls when no origin exists", async () => {
	const home = makeLocalStore(undefined);
	const agentDir = tmpDir("xmem-agent-");
	let ghCalls = 0;
	const res = await pushMemory(home, {
		agentDir,
		sessionKey: "s-row7",
		ghIsPrivate: async () => {
			ghCalls++;
			return true;
		},
	});
	assert.equal(res.status, "local-only");
	assert.equal(res.notice, undefined);
	assert.equal(ghCalls, 0);
});

test("Row 6: pushMemory blocks committed auth.json and runtime-built sk- secret without leaking secret text", async () => {
	// 1. Committed auth.json (bypassing store.ts secret-paths guard via direct git)
	const bare1 = makeBareRemote();
	const home1 = makeLocalStore(bare1);
	const agent1 = tmpDir("xmem-agent-");
	fs.writeFileSync(path.join(home1, "auth.json"), '{"token":"none"}\n');
	git(home1, "add", "--", "auth.json");
	git(home1, "commit", "-qm", "bad auth");
	const r1 = await pushMemory(home1, {
		agentDir: agent1,
		sessionKey: "s-row6-auth",
		ghIsPrivate: async () => true,
	});
	assert.equal(r1.status, "blocked");
	assert.ok(r1.notice && r1.notice.includes("auth.json"));
	assert.equal(bareHead(bare1), null);

	// 2. Committed note with runtime-built fake sk- key
	const bare2 = makeBareRemote();
	const home2 = makeLocalStore(bare2);
	const agent2 = tmpDir("xmem-agent-");
	const fakeKey = ["sk", "ant", "testkey1234567890abcdefghij"].join("-");
	fs.mkdirSync(path.join(home2, "global", "notes"), { recursive: true });
	fs.writeFileSync(path.join(home2, "global", "notes", "leaked.md"), `---\ndescription: d\n---\n${fakeKey}\n`);
	git(home2, "add", "--", "global/notes/leaked.md");
	git(home2, "commit", "-qm", "leaked note");
	const r2 = await pushMemory(home2, {
		agentDir: agent2,
		sessionKey: "s-row6-sk",
		ghIsPrivate: async () => true,
	});
	assert.equal(r2.status, "blocked");
	assert.ok(r2.notice && r2.notice.includes("global/notes/leaked.md") && r2.notice.includes("api-key"));
	assert.equal(r2.notice.includes(fakeKey), false);
	assert.equal(bareHead(bare2), null);
});

test("Scenario 2-4: pushMemory blocks public xiegent origin, pinnedPrivateRemote mismatch, and isPrivate: false with 0 remote commits added", async () => {
	const cwd = tmpDir("xmem-cwd-");

	// 1. origin changed from private bare repo to public github.com/inhyoe/xiegent
	const bare1 = makeBareRemote();
	const home1 = makeLocalStore(bare1);
	const agent1 = tmpDir("xmem-agent1-");
	await pushMemory(home1, { agentDir: agent1, sessionKey: "s-2-4-seed1", ghIsPrivate: async () => true });
	const beforeRef1 = bareHead(bare1);

	git(home1, "remote", "set-url", "origin", "https://github.com/inhyoe/xiegent.git");
	await applyBatch(home1, [{ scope: "global", target: "notes/n1.md", action: "add", text: "desc\nbody", cwd }]);
	let ghCalls1 = 0;
	const res1 = await pushMemory(home1, {
		agentDir: agent1,
		sessionKey: "s-2-4-pub",
		ghIsPrivate: async () => {
			ghCalls1++;
			return true;
		},
	});
	assert.equal(res1.status, "blocked");
	assert.ok(res1.notice && !res1.notice.includes("\n") && res1.notice.includes("inhyoe/xiegent"));
	assert.equal(ghCalls1, 0);
	assert.equal(bareHead(bare1), beforeRef1);

	// 2. origin differs from pinnedPrivateRemote
	const bare2 = makeBareRemote();
	const home2 = makeLocalStore(bare2);
	const agent2 = tmpDir("xmem-agent2-");
	await pushMemory(home2, { agentDir: agent2, sessionKey: "s-2-4-seed2", ghIsPrivate: async () => true });
	const beforeRef2 = bareHead(bare2);

	const otherBare = makeBareRemote();
	updateEnvLocalState(agent2, { pinnedPrivateRemote: otherBare.replace(/\\/g, "/") });
	await applyBatch(home2, [{ scope: "global", target: "notes/n2.md", action: "add", text: "desc2\nbody2", cwd }]);
	const res2 = await pushMemory(home2, {
		agentDir: agent2,
		sessionKey: "s-2-4-pin",
		ghIsPrivate: async () => true,
	});
	assert.equal(res2.status, "blocked");
	assert.ok(res2.notice && !res2.notice.includes("\n") && res2.notice.includes("pinnedPrivateRemote"));
	assert.equal(bareHead(bare2), beforeRef2);

	// 3. ghIsPrivate returns false (e.g., private repo turned public)
	const bare3 = makeBareRemote();
	const home3 = makeLocalStore(bare3);
	const agent3 = tmpDir("xmem-agent3-");
	await pushMemory(home3, { agentDir: agent3, sessionKey: "s-2-4-seed3", ghIsPrivate: async () => true });
	const beforeRef3 = bareHead(bare3);

	// Invalidate 24h cache so ghIsPrivate is re-queried on push
	updateEnvLocalState(agent3, {
		verifiedPrivateAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString(),
	});
	await applyBatch(home3, [{ scope: "global", target: "notes/n3.md", action: "add", text: "desc3\nbody3", cwd }]);
	const res3 = await pushMemory(home3, {
		agentDir: agent3,
		sessionKey: "s-2-4-ispub",
		ghIsPrivate: async () => false,
	});
	assert.equal(res3.status, "blocked");
	assert.ok(res3.notice && !res3.notice.includes("\n") && res3.notice.includes("not private"));
	assert.equal(bareHead(bare3), beforeRef3);
});

test("Scenario 2-2 (push half) & Scenario 2-5: offline remote keeps local commits, notifies once across ?copy=1/?copy=2, and carries over on restore", async () => {
	const bare = makeBareRemote();
	const home = makeLocalStore(bare);
	const agentDir = tmpDir("xmem-agent-");
	const cwd = tmpDir("xmem-cwd-");

	// Initial push succeeds and caches verifiedPrivate
	const first = await pushMemory(home, {
		agentDir,
		sessionKey: "s-2-2",
		ghIsPrivate: async () => true,
	});
	assert.equal(first.status, "pushed");

	// Remove bare repo to simulate offline / unreachable remote
	fs.rmSync(bare, { recursive: true, force: true });

	await applyBatch(home, [{ scope: "global", target: "notes/off1.md", action: "add", text: "one\nbody1", cwd }]);
	const mod1 = await import(`../extensions/xiegent-memory/sync-push.ts?copy=1`);
	const off1 = await mod1.pushMemory(home, {
		agentDir,
		sessionKey: "s-2-2-off",
		ghIsPrivate: async () => true,
	});
	assert.equal(off1.status, "offline");
	assert.ok(typeof off1.notice === "string" && off1.notice.length > 0);

	// Second offline commit + second module copy in the same session: notice suppressed
	await applyBatch(home, [{ scope: "global", target: "notes/off2.md", action: "add", text: "two\nbody2", cwd }]);
	const mod2 = await import(`../extensions/xiegent-memory/sync-push.ts?copy=2`);
	const off2 = await mod2.pushMemory(home, {
		agentDir,
		sessionKey: "s-2-2-off",
		ghIsPrivate: async () => true,
	});
	assert.equal(off2.status, "offline");
	assert.equal(off2.notice, undefined);

	// Restore bare remote at the exact same path, seeded with origin/main commit
	fs.mkdirSync(bare, { recursive: true });
	git(bare, "init", "--bare", "--initial-branch=main");
	const origBase = git(home, "rev-parse", "refs/remotes/origin/main");
	git(home, "push", "--", "origin", `${origBase}:refs/heads/main`);

	// Next pushMemory sends both earlier offline commits
	const localHead = git(home, "rev-parse", "HEAD");
	const carry = await pushMemory(home, {
		agentDir,
		sessionKey: "s-2-2-off",
		ghIsPrivate: async () => true,
	});
	assert.equal(carry.status, "pushed");
	assert.equal(bareHead(bare), localHead);
});

test("pushMemory handles non-fast-forward via one pullAndMerge call and one retry", async () => {
	const bare = makeBareRemote();
	const homeA = makeLocalStore(bare);
	const homeB = makeLocalStore(bare);
	const agentA = tmpDir("xmem-agentA-");
	const agentB = tmpDir("xmem-agentB-");
	const cwd = tmpDir("xmem-cwd-");

	// Seed bare via A, pull into B
	await pushMemory(homeA, { agentDir: agentA, sessionKey: "s-nff-init", ghIsPrivate: async () => true });
	git(homeB, "fetch", "--", "origin");
	git(homeB, "reset", "--hard", "origin/main");

	// B pushes a note first
	await applyBatch(homeB, [{ scope: "global", target: "notes/from-b.md", action: "add", text: "b\nfrom b", cwd }]);
	const resB = await pushMemory(homeB, { agentDir: agentB, sessionKey: "s-nff-b", ghIsPrivate: async () => true });
	assert.equal(resB.status, "pushed");

	// A commits locally and hits non-fast-forward; injected pullAndMerge resolves and retries once
	await applyBatch(homeA, [{ scope: "global", target: "notes/from-a.md", action: "add", text: "a\nfrom a", cwd }]);
	let pullCalls = 0;
	const resA = await pushMemory(homeA, {
		agentDir: agentA,
		sessionKey: "s-nff-a",
		ghIsPrivate: async () => true,
		pullAndMerge: async (h) => {
			pullCalls++;
			git(h, "fetch", "--", "origin");
			git(h, "merge", "--no-edit", "--", "origin/main");
			return true;
		},
	});
	assert.equal(pullCalls, 1);
	assert.equal(resA.status, "pushed");
	assert.equal(bareHead(bare), git(homeA, "rev-parse", "HEAD"));
});

test("createCommitOverlayPath & Scenario 8-4: validates path, checks mcp.json/secrets/symlinks, commits only target path, and blocks public remote push", async () => {
	const bare = makeBareRemote();
	const home = makeLocalStore(bare);
	const agentDir = tmpDir("xmem-agent-");
	const cwd = tmpDir("xmem-cwd-");

	const commitOverlayPath = createCommitOverlayPath({
		home,
		agentDir,
		sessionKey: "s-ov-1",
		ghIsPrivate: async () => true,
	});

	// Invalid path forms rejected before touching git
	const bad1 = await commitOverlayPath("global/rules.md", "bad scope");
	const bad2 = await commitOverlayPath("overlay/../auth.json", "traversal");
	const bad3 = await commitOverlayPath("-overlay/x.json", "dash");
	assert.equal(bad1.committed, false);
	assert.equal(bad2.committed, false);
	assert.equal(bad3.committed, false);

	// overlay/mcp.json literal secret blocked; ${ENV_VAR} allowed
	fs.mkdirSync(path.join(home, "overlay"), { recursive: true });
	const literalVal = ["tok", "secret", "literalvalue12345"].join("_");
	fs.writeFileSync(
		path.join(home, "overlay", "mcp.json"),
		JSON.stringify({ mcpServers: { plane: { command: "npx", env: { PLANE_API_KEY: literalVal } } } }),
	);
	const mcpBad = await commitOverlayPath("overlay/mcp.json", "overlay: mcp literal");
	assert.equal(mcpBad.committed, false);
	assert.equal(mcpBad.pushed, false);
	assert.ok(mcpBad.reason && !mcpBad.reason.includes(literalVal));

	fs.writeFileSync(
		path.join(home, "overlay", "mcp.json"),
		JSON.stringify({ mcpServers: { plane: { command: "npx", env: { PLANE_API_KEY: "${PLANE_API_KEY}" } } } }),
	);
	// Pre-stage an unrelated file to prove commit -- overlay/<rel> does not absorb it
	fs.mkdirSync(path.join(home, "global", "notes"), { recursive: true });
	fs.writeFileSync(path.join(home, "global", "notes", "staged.md"), "---\ndescription: s\n---\nbody\n");
	git(home, "add", "--", "global/notes/staged.md");

	const mcpOk = await commitOverlayPath("overlay/mcp.json", "overlay: update mcp");
	assert.equal(mcpOk.committed, true);
	assert.equal(mcpOk.pushed, true);
	const committedFiles = git(home, "show", "--name-only", "--format=", "HEAD").split(/\r?\n/).filter(Boolean);
	assert.deepEqual(committedFiles, ["overlay/mcp.json"]);
	assert.equal(git(home, "diff", "--cached", "--name-only"), "global/notes/staged.md");
	git(home, "reset", "-q", "HEAD", "--", "global/notes/staged.md");
	fs.rmSync(path.join(home, "global", "notes", "staged.md"));

	// Symlink escape blocked
	const outside = tmpDir("xmem-outside-");
	const outsideFile = path.join(outside, "secret.txt");
	fs.writeFileSync(outsideFile, "outside\n");
	const linkPath = path.join(home, "overlay", "link.txt");
	let symlinkMade = false;
	try {
		fs.symlinkSync(outsideFile, linkPath);
		symlinkMade = true;
	} catch {
		symlinkMade = false;
	}
	if (symlinkMade) {
		const symRes = await commitOverlayPath("overlay/link.txt", "overlay: link");
		assert.equal(symRes.committed, false);
		assert.equal(symRes.pushed, false);
		fs.unlinkSync(linkPath);
	}

	// Scenario 8-4: public origin refuses committing and pushing overlay/env-lock.json (R8.7)
	const beforePublic = bareHead(bare);
	const headBeforePublic = git(home, "rev-parse", "HEAD");
	git(home, "remote", "set-url", "origin", "git@github.com:inhyoe/xiegent.git");
	fs.writeFileSync(path.join(home, "overlay", "env-lock.json"), '{"schemaVersion":1}\n');
	const pubLock = await commitOverlayPath("overlay/env-lock.json", "overlay: lock");
	assert.equal(pubLock.committed, false);
	assert.equal(pubLock.pushed, false);
	assert.ok(pubLock.reason && pubLock.reason.includes("inhyoe/xiegent"));
	assert.equal(git(home, "rev-parse", "HEAD"), headBeforePublic);
	assert.equal(bareHead(bare), beforePublic);

	// Note: applyBatch deletion commits also pass pushMemory cleanly
	git(home, "remote", "set-url", "origin", bare);
	git(home, "reset", "--hard", beforePublic);
	await applyBatch(home, [{ scope: "global", target: "notes/temp.md", action: "add", text: "t\nbody", cwd }]);
	await applyBatch(home, [{ scope: "global", target: "notes/temp.md", action: "remove", old: "body", cwd }]);
	const delPush = await pushMemory(home, {
		agentDir,
		sessionKey: "s-del",
		ghIsPrivate: async () => true,
	});
	assert.equal(delPush.status, "pushed");
});

test("Scenario 2-1 (push half) & store.ts hooks: all 4 entry points fire afterMemoryCommit once per transaction, never inside migrateLegacyProjects, and never throw", async () => {
	const state = getPortableEnvState();
	const prevHook = state.afterMemoryCommit;
	try {
		// 1. applyBatch with wired pushMemory pushes commit automatically to bare remote
		const bare = makeBareRemote();
		const home = makeLocalStore(bare);
		const agentDir = tmpDir("xmem-agent-");
		const repoWork = tmpDir("xmem-repo-");
		git(repoWork, "init");
		git(repoWork, "remote", "add", "origin", "https://github.com/example/proj-hook.git");

		// Seed a proven legacy dir so applyBatch triggers internal prepareProject -> migrateLegacyProjects
		const pid = projectId(repoWork);
		const slug = pid.replace(/-[0-9a-f]{8}$/, "");
		const legacyName = `${slug}-11112222`;
		const legacyDir = path.join(home, "projects", legacyName);
		fs.mkdirSync(path.join(legacyDir, "notes"), { recursive: true });
		fs.writeFileSync(
			path.join(legacyDir, "meta.json"),
			JSON.stringify({ remote: "github.com/example/proj-hook", created: "2026-11-23T00:00:00Z" }),
		);
		fs.writeFileSync(path.join(legacyDir, "notes", "legacy.md"), "---\ndescription: leg\n---\nlegacy body\n");
		git(home, "add", "--", `projects/${legacyName}`);
		git(home, "commit", "-qm", "seed legacy");

		const calls = [];
		const pendingPushes = [];
		state.afterMemoryCommit = (h) => {
			calls.push(h);
			pendingPushes.push(
				pushMemory(h, {
					agentDir,
					sessionKey: "s-2-1",
					ghIsPrivate: async () => true,
				}),
			);
		};

		const batchRes = await applyBatch(home, [
			{ scope: "project", target: "notes/first.md", action: "add", text: "first\nbody", cwd: repoWork },
		]);
		assert.equal(calls.length, 1, "applyBatch must invoke afterMemoryCommit exactly once (never duplicate inside migrateLegacyProjects)");
		assert.equal(calls[0], home);
		const pushResults = await Promise.all(pendingPushes);
		assert.equal(pushResults[0].status, "pushed");
		assert.equal(bareHead(bare), batchRes.commit);

		// 2. updateLedger triggers afterMemoryCommit
		calls.length = 0;
		await updateLedger(home, "global", repoWork, () => ({ next: '{"schema":1}\n', result: "ok" }));
		assert.equal(calls.length, 1);

		// 3. mergeLegacyProjectByName triggers afterMemoryCommit
		const manualLegacy = `${slug}-33334444`;
		const manualDir = path.join(home, "projects", manualLegacy);
		fs.mkdirSync(path.join(manualDir, "notes"), { recursive: true });
		fs.writeFileSync(path.join(manualDir, "notes", "m.md"), "---\ndescription: m\n---\nmanual\n");
		git(home, "add", "--", `projects/${manualLegacy}`);
		git(home, "commit", "-qm", "seed manual legacy");
		calls.length = 0;
		await mergeLegacyProjectByName(home, repoWork, manualLegacy);
		assert.equal(calls.length, 1);

		// 4. migrateProvenLegacyProjects triggers afterMemoryCommit
		const provenLegacy = `${slug}-55556666`;
		const provenDir = path.join(home, "projects", provenLegacy);
		fs.mkdirSync(path.join(provenDir, "notes"), { recursive: true });
		fs.writeFileSync(
			path.join(provenDir, "meta.json"),
			JSON.stringify({ remote: "github.com/example/proj-hook", created: "2026-11-23T00:00:00Z" }),
		);
		fs.writeFileSync(path.join(provenDir, "notes", "p.md"), "---\ndescription: p\n---\nproven\n");
		git(home, "add", "--", `projects/${provenLegacy}`);
		git(home, "commit", "-qm", "seed proven legacy");
		calls.length = 0;
		const didMigrate = migrateProvenLegacyProjects(home, repoWork);
		assert.equal(didMigrate, true);
		assert.equal(calls.length, 1);

		// 5. Sync throw and async rejection in afterMemoryCommit never propagate out of store.ts
		state.afterMemoryCommit = () => {
			throw new Error("boom sync");
		};
		await applyBatch(home, [{ scope: "global", target: "notes/after-throw.md", action: "add", text: "t\nb", cwd: repoWork }]);

		state.afterMemoryCommit = async () => {
			throw new Error("boom async");
		};
		await updateLedger(home, "global", repoWork, () => ({ next: '{"schema":2}\n', result: "ok2" }));
	} finally {
		state.afterMemoryCommit = prevHook;
	}
});

test("Scenario 8-1 (push half): secret files placed in repo never push to remote and leak no contents", async () => {
	const bare = makeBareRemote();
	const home = makeLocalStore(bare);
	const agentDir = tmpDir("xmem-agent-");
	const cwd = tmpDir("xmem-cwd-");

	// Seed clean remote baseline
	await pushMemory(home, { agentDir, sessionKey: "s-8-1-seed", ghIsPrivate: async () => true });
	const beforeRef = bareHead(bare);

	// Directly stage/commit secret files in git to verify pushMemory's pre-push gate catches all four
	const secretVal = ["ghp", "1234567890abcdefghijklmnopqrstuv"].join("_");
	for (const rel of ["auth.json", ".env", ".xiegent-env-state.json", "mcp.local.json"]) {
		const subHome = makeLocalStore(bare);
		git(subHome, "fetch", "--", "origin");
		git(subHome, "reset", "--hard", "origin/main");
		fs.writeFileSync(path.join(subHome, rel), `SECRET=${secretVal}\n`);
		git(subHome, "add", "--", rel);
		git(subHome, "commit", "-qm", `add ${rel}`);
		const res = await pushMemory(subHome, {
			agentDir,
			sessionKey: `s-8-1-${rel}`,
			ghIsPrivate: async () => true,
		});
		assert.equal(res.status, "blocked", `expected ${rel} to be blocked on push`);
		assert.ok(res.notice && res.notice.includes(rel) && !res.notice.includes(secretVal));
		assert.equal(bareHead(bare), beforeRef);
	}

	// Normal applyBatch also refuses when secret files sit untracked in worktree
	fs.writeFileSync(path.join(home, "auth.json"), "x\n");
	await assert.rejects(
		() => applyBatch(home, [{ scope: "global", target: "notes/ok.md", action: "add", text: "ok\nbody", cwd }]),
		/refusing to commit secret path/,
	);
	assert.equal(bareHead(bare), beforeRef);
});

test("checkRemote default ghIsPrivate returns undefined when gh is absent from PATH (blocks first push)", async () => {
	const home = makeLocalStore("https://github.com/test-owner/test-private-repo.git");
	const agentDir = tmpDir("xmem-agent-");
	const prevPath = process.env.PATH;
	const prevPathWin = process.env.Path;
	const emptyBin = tmpDir("xmem-empty-bin-");
	const cmd = process.platform === "win32" ? "where" : "which";
	const gitPath = execFileSync(cmd, ["git"], { encoding: "utf8" }).split(/\r?\n/)[0]?.trim() ?? "";
	assert.ok(gitPath.length > 0, "git executable must exist for test");
	const gitDir = path.dirname(gitPath);
	try {
		if (process.platform === "win32") {
			if (fs.existsSync(path.join(gitDir, "gh.exe"))) {
				fs.copyFileSync(gitPath, path.join(emptyBin, "git.exe"));
				process.env.PATH = emptyBin;
			} else {
				process.env.PATH = `${emptyBin}${path.delimiter}${gitDir}`;
			}
		} else {
			fs.symlinkSync(gitPath, path.join(emptyBin, "git"));
			process.env.PATH = emptyBin;
		}
		if (prevPathWin !== undefined) process.env.Path = process.env.PATH;
		const res = await checkRemote(home, { agentDir, op: "push" });
		assert.equal(res.ok, false);
	} finally {
		process.env.PATH = prevPath;
		if (prevPathWin !== undefined) process.env.Path = prevPathWin;
	}
});

test("remote-guard and pushMemory pin C locale so non-English LANG/LANGUAGE does not break stderr classification", async () => {
	const prevLang = process.env.LANG;
	const prevLanguage = process.env.LANGUAGE;
	const prevLcAll = process.env.LC_ALL;
	try {
		process.env.LANG = "ko_KR.UTF-8";
		process.env.LANGUAGE = "ko_KR:ko";
		process.env.LC_ALL = "ko_KR.UTF-8";

		const localOnlyHome = makeLocalStore(undefined);
		const agentDir = tmpDir("xmem-agent-loc-");
		const lo = await pushMemory(localOnlyHome, { agentDir, sessionKey: "s-loc-1" });
		assert.equal(lo.status, "local-only");

		const bare = makeBareRemote();
		const home = makeLocalStore(bare);
		const cwd = tmpDir("xmem-cwd-loc-");
		await pushMemory(home, { agentDir, sessionKey: "s-loc-2", ghIsPrivate: async () => true });
		fs.rmSync(bare, { recursive: true, force: true });
		await applyBatch(home, [{ scope: "global", target: "notes/loc.md", action: "add", text: "loc\nbody", cwd }]);
		const off = await pushMemory(home, { agentDir, sessionKey: "s-loc-2", ghIsPrivate: async () => true });
		assert.equal(off.status, "offline");
	} finally {
		if (prevLang === undefined) delete process.env.LANG;
		else process.env.LANG = prevLang;
		if (prevLanguage === undefined) delete process.env.LANGUAGE;
		else process.env.LANGUAGE = prevLanguage;
		if (prevLcAll === undefined) delete process.env.LC_ALL;
		else process.env.LC_ALL = prevLcAll;
	}
});
