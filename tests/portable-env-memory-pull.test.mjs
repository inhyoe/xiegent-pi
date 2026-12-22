// Portable-env memory pull tests (extensions/xiegent-memory/sync-pull.ts):
// R2 items 2-4, 6; §5.2 boundaries; Rows 1-5; Scenarios 2-1, 2-2, 2-3, 2-5, 2-6.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { PORTABLE_ENV_STATE_KEY } from "../extensions/shared/portable-env.ts";
import {
	acquireLock,
	applyBatch,
	ensureRepo,
	parseRules,
	readNote,
	readRules,
	releaseLock,
	SCOPE_CAP,
} from "../extensions/xiegent-memory/store.ts";
import { pullAndMerge, pullMemory } from "../extensions/xiegent-memory/sync-pull.ts";
import { pathToFileURL } from "node:url";
import { tmpDir } from "./tmp.mjs";

function clearPortableState() {
	delete globalThis[PORTABLE_ENV_STATE_KEY];
}

beforeEach(clearPortableState);
afterEach(clearPortableState);

function git(cwd, ...args) {
	return execFileSync(
		"git",
		["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args],
		{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

function initLocalOnlyRepo() {
	const home = tmpDir("xpull-local-");
	ensureRepo(home);
	return home;
}

function initRemoteRepo() {
	const bare = tmpDir("xpull-bare-");
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "--bare", "-q"], {
		cwd: bare,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const pcA = tmpDir("xpull-a-");
	ensureRepo(pcA);
	git(pcA, "remote", "add", "origin", bare);
	git(pcA, "push", "-qu", "origin", "main");
	const pcB = tmpDir("xpull-b-");
	execFileSync("git", ["clone", "-q", "-b", "main", bare, pcB], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	return { bare, pcA, pcB };
}

test("Row 5 & Scenario 2-6: localOnly returns local-only silently with zero fetch and local commits work", async () => {
	const home = initLocalOnlyRepo();
	const cwd = tmpDir("xpull-work-");
	const res = await pullMemory(home, {
		sessionKey: "s-local",
		checkRemote: async () => ({ ok: false, reason: "no origin remote", localOnly: true }),
	});
	assert.deepEqual(res, { status: "local-only", keptCopies: [] });
	assert.equal(res.notice, undefined);

	const pushed = await pullAndMerge(home, {
		sessionKey: "s-local",
		checkRemote: async () => ({ ok: false, reason: "no origin remote", localOnly: true }),
	});
	assert.equal(pushed, false);

	const writeRes = await applyBatch(home, [
		{ scope: "global", target: "notes/local.md", action: "add", text: "Local\nworks without remote", cwd },
	]);
	assert.deepEqual(writeRes.files, ["global/notes/local.md"]);
});

test("Row 5: checkRemote blocked stops before fetch and emits notice once per session", async () => {
	const { pcA, bare } = initRemoteRepo();
	const pcB = tmpDir("xpull-b-blocked-");
	execFileSync("git", ["clone", "-q", "-b", "main", bare, pcB], { stdio: ["ignore", "pipe", "pipe"] });
	const cwd = tmpDir("xpull-work-");
	await applyBatch(pcA, [
		{ scope: "global", target: "notes/remote-only.md", action: "add", text: "Remote\nshould not be fetched", cwd },
	]);
	git(pcA, "push", "-q", "origin", "main");
	const headBefore = git(pcB, "rev-parse", "HEAD");

	const checkRemote = async () => ({ ok: false, reason: "public repo github.com/inhyoe/xiegent is forbidden" });
	const first = await pullMemory(pcB, { sessionKey: "s-blocked", checkRemote });
	assert.equal(first.status, "blocked");
	assert.deepEqual(first.keptCopies, []);
	assert.equal(typeof first.notice, "string");
	assert.match(first.notice, /blocked/i);
	assert.match(first.notice, /github\.com\/inhyoe\/xiegent/);

	// Verify zero fetch occurred: origin/main was not updated locally.
	assert.equal(git(pcB, "rev-parse", "HEAD"), headBefore);
	assert.equal(git(pcB, "rev-parse", "origin/main"), headBefore);

	const second = await pullMemory(pcB, { sessionKey: "s-blocked", checkRemote });
	assert.equal(second.status, "blocked");
	assert.equal(second.notice, undefined);

	const merged = await pullAndMerge(pcB, { sessionKey: "s-blocked", checkRemote });
	assert.equal(merged, false);
});

test("Row 5: held store lock returns skipped-locked immediately without waiting or breaking foreign lock", async () => {
	const { pcA, pcB } = initRemoteRepo();
	// The remote moves on, so this pull has something to merge: only then does it need the lock.
	git(pcB, "commit", "-q", "--allow-empty", "-m", "from B");
	git(pcB, "push", "-q", "origin", "main");
	const lock = await acquireLock(pcA, 0);
	try {
		const t0 = Date.now();
		const res = await pullMemory(pcA, {
			sessionKey: "s-lock",
			checkRemote: async () => ({ ok: true }),
		});
		const elapsed = Date.now() - t0;
		assert.deepEqual(res, { status: "skipped-locked", keptCopies: [] });
		assert.equal(res.notice, undefined);
		assert.ok(elapsed < 1000, `expected non-blocking lock check, took ${elapsed}ms`);

		const ok = await pullAndMerge(pcA, {
			sessionKey: "s-lock",
			checkRemote: async () => ({ ok: true }),
		});
		assert.equal(ok, false);
	} finally {
		assert.equal(releaseLock(pcA, lock.token), true);
	}
});

test("Scenario 2-1 (pull half): fast-forward pulls remote commit, then up-to-date, releasing lock", async () => {
	const { pcA, pcB } = initRemoteRepo();
	const cwd = tmpDir("xpull-work-");

	await applyBatch(pcA, [
		{ scope: "global", target: "notes/from-a.md", action: "add", text: "From PC-A\nsynced note body", cwd },
	]);
	git(pcA, "push", "-q", "origin", "main");
	const remoteHead = git(pcA, "rev-parse", "HEAD");

	const ff = await pullMemory(pcB, {
		sessionKey: "s-2-1",
		checkRemote: async () => ({ ok: true }),
	});
	assert.deepEqual(ff, { status: "fast-forward", keptCopies: [] });
	assert.equal(ff.notice, undefined);
	assert.equal(git(pcB, "rev-parse", "HEAD"), remoteHead);
	assert.match(readNote(pcB, "global", cwd, "from-a.md"), /synced note body/);

	const upToDate = await pullMemory(pcB, {
		sessionKey: "s-2-1",
		checkRemote: async () => ({ ok: true }),
	});
	assert.deepEqual(upToDate, { status: "up-to-date", keptCopies: [] });
	assert.equal(await pullAndMerge(pcB, { sessionKey: "s-2-1", checkRemote: async () => ({ ok: true }) }), true);

	// Lock was released cleanly.
	const lock = await acquireLock(pcB, 0);
	releaseLock(pcB, lock.token);
});

test("Row 4 & Scenario 2-2 (pull half): missing remote returns offline with one notice, leaves HEAD unchanged, and fast-forwards once restored", async () => {
	const { bare, pcA, pcB } = initRemoteRepo();
	const cwd = tmpDir("xpull-work-");

	await applyBatch(pcA, [
		{ scope: "global", target: "notes/pending-remote.md", action: "add", text: "Pending\nrestored remote body", cwd },
	]);
	git(pcA, "push", "-q", "origin", "main");
	const headB = git(pcB, "rev-parse", "HEAD");

	// Break remote path temporarily.
	const movedBare = `${bare}-offline`;
	fs.renameSync(bare, movedBare);
	try {
		const first = await pullMemory(pcB, {
			sessionKey: "s-offline",
			checkRemote: async () => ({ ok: true }),
		});
		assert.equal(first.status, "offline");
		assert.deepEqual(first.keptCopies, []);
		assert.equal(typeof first.notice, "string");
		assert.match(first.notice, /offline/i);
		assert.equal(git(pcB, "rev-parse", "HEAD"), headB);

		const second = await pullMemory(pcB, {
			sessionKey: "s-offline",
			checkRemote: async () => ({ ok: true }),
		});
		assert.equal(second.status, "offline");
		assert.equal(second.notice, undefined);

		assert.equal(
			await pullAndMerge(pcB, { sessionKey: "s-offline", checkRemote: async () => ({ ok: true }) }),
			false,
		);
	} finally {
		fs.renameSync(movedBare, bare);
	}

	// Restore remote -> next pull fast-forwards.
	const recovered = await pullMemory(pcB, {
		sessionKey: "s-offline",
		checkRemote: async () => ({ ok: true }),
	});
	assert.deepEqual(recovered, { status: "fast-forward", keptCopies: [] });
	assert.match(readNote(pcB, "global", cwd, "pending-remote.md"), /restored remote body/);
});

test("Row 4 & Scenario 2-5: ?copy=1 and ?copy=2 loader copies share globalThis state so offline notice fires once", async () => {
	const { bare, pcB } = initRemoteRepo();
	const modUrl = pathToFileURL(path.resolve("extensions/xiegent-memory/sync-pull.ts")).href;
	const copy1 = await import(`${modUrl}?copy=1`);
	const copy2 = await import(`${modUrl}?copy=2`);

	const movedBare = `${bare}-offline-copies`;
	fs.renameSync(bare, movedBare);
	try {
		const r1 = await copy1.pullMemory(pcB, {
			sessionKey: "s-copies",
			checkRemote: async () => ({ ok: true }),
		});
		const r2 = await copy2.pullMemory(pcB, {
			sessionKey: "s-copies",
			checkRemote: async () => ({ ok: true }),
		});
		assert.equal(r1.status, "offline");
		assert.equal(r2.status, "offline");
		assert.equal(typeof r1.notice, "string");
		assert.equal(r2.notice, undefined);
	} finally {
		fs.renameSync(movedBare, bare);
	}
});

test("empty bare remote (no origin/main ref yet) returns up-to-date without offline error", async () => {
	const bare = tmpDir("xpull-empty-bare-");
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "--bare", "-q"], {
		cwd: bare,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const pcA = initLocalOnlyRepo();
	git(pcA, "remote", "add", "origin", bare);

	const res = await pullMemory(pcA, {
		sessionKey: "s-empty-remote",
		checkRemote: async () => ({ ok: true }),
	});
	// Local commits wait for their first push.
	assert.deepEqual(res, { status: "up-to-date", keptCopies: [], ahead: true });
	assert.equal(res.notice, undefined);
});

test("skipped-dirty: uncommitted changes colliding with fast-forward or diverged merge skip cleanly with one notice and keep local edits", async () => {
	const { pcA, pcB } = initRemoteRepo();
	const cwd = tmpDir("xpull-work-");

	await applyBatch(pcA, [
		{ scope: "global", target: "notes/shared.md", action: "add", text: "Shared\nv1", cwd },
	]);
	git(pcA, "push", "-q", "origin", "main");
	assert.equal((await pullMemory(pcB, { sessionKey: "s-init-dirty", checkRemote: async () => ({ ok: true }) })).status, "fast-forward");

	// PC-A advances shared.md
	await applyBatch(pcA, [
		{ scope: "global", target: "notes/shared.md", action: "replace", old: "v1", text: "v2-from-a", cwd },
	]);
	git(pcA, "push", "-q", "origin", "main");

	// Case A: PC-B has dirty local edit on shared.md blocking fast-forward
	const sharedB = path.join(pcB, "global", "notes", "shared.md");
	fs.writeFileSync(sharedB, "---\ndescription: Shared\n---\nlocal-dirty-edit\n");

	const dirtyFf = await pullMemory(pcB, { sessionKey: "s-dirty-ff", checkRemote: async () => ({ ok: true }) });
	assert.equal(dirtyFf.status, "skipped-dirty");
	assert.deepEqual(dirtyFf.keptCopies, []);
	assert.equal(typeof dirtyFf.notice, "string");
	assert.match(dirtyFf.notice, /skipped|dirty|uncommitted/i);
	assert.equal(fs.readFileSync(sharedB, "utf8"), "---\ndescription: Shared\n---\nlocal-dirty-edit\n");
	assert.equal(fs.existsSync(path.join(pcB, ".git", "MERGE_HEAD")), false);

	const dirtyFf2 = await pullMemory(pcB, { sessionKey: "s-dirty-ff", checkRemote: async () => ({ ok: true }) });
	assert.equal(dirtyFf2.status, "skipped-dirty");
	assert.equal(dirtyFf2.notice, undefined);

	// Case B: diverged commit on PC-B + dirty staged overlay file blocking 3-way merge
	fs.writeFileSync(sharedB, "---\ndescription: Shared\n---\nv1\n");
	await applyBatch(pcB, [
		{ scope: "global", target: "notes/local-only-b.md", action: "add", text: "LocalB\nb commit", cwd },
	]);
	fs.mkdirSync(path.join(pcB, "overlay"), { recursive: true });
	fs.writeFileSync(path.join(pcB, "overlay", "staged.json"), '{"dirty":true}\n');
	git(pcB, "add", "--", "overlay/staged.json");

	const dirtyMerge = await pullMemory(pcB, { sessionKey: "s-dirty-merge", checkRemote: async () => ({ ok: true }) });
	assert.equal(dirtyMerge.status, "skipped-dirty");
	assert.deepEqual(dirtyMerge.keptCopies, []);
	assert.equal(typeof dirtyMerge.notice, "string");
	assert.equal(git(pcB, "diff", "--cached", "--name-only"), "overlay/staged.json");
	assert.equal(fs.existsSync(path.join(pcB, ".git", "MERGE_HEAD")), false);
	assert.equal(
		await pullAndMerge(pcB, { sessionKey: "s-dirty-merge", checkRemote: async () => ({ ok: true }) }),
		false,
	);
});

test("Row 1: rules.md union merges both PCs, drops exact duplicate '- ' lines within one section keeping first, and preserves cross-section matches", async () => {
	const { pcA, pcB } = initRemoteRepo();
	const cwd = tmpDir("xpull-work-");

	// Seed a base line so both PCs edit adjacent lines in the same hunk and trigger union concat.
	await applyBatch(pcA, [
		{ scope: "global", target: "rules:all", action: "add", text: "base-all-rule", cwd },
	]);
	git(pcA, "push", "-q", "origin", "main");
	assert.equal((await pullMemory(pcB, { sessionKey: "s-r1-init", checkRemote: async () => ({ ok: true }) })).status, "fast-forward");

	// PC-A adds rules and pushes.
	await applyBatch(pcA, [
		{ scope: "global", target: "rules:all", action: "add", text: "shared-dup\nfrom-a-unique", cwd },
		{ scope: "global", target: "rules:review", action: "add", text: "cross-section-rule", cwd },
	]);
	git(pcA, "push", "-q", "origin", "main");

	// PC-B offline adds shared-dup (different order) + its own unique rule + same rule in coding section.
	await applyBatch(pcB, [
		{ scope: "global", target: "rules:all", action: "add", text: "from-b-unique\nshared-dup", cwd },
		{ scope: "global", target: "rules:coding", action: "add", text: "cross-section-rule", cwd },
	]);

	const res = await pullMemory(pcB, { sessionKey: "s-r1-merge", checkRemote: async () => ({ ok: true }) });
	assert.deepEqual(res, { status: "merged", keptCopies: [], ahead: true });
	assert.equal(res.notice, undefined);
	assert.equal(git(pcB, "status", "--porcelain"), "");

	const raw = fs.readFileSync(path.join(pcB, "global", "rules.md"), "utf8");
	const doc = parseRules(raw);
	assert.deepEqual(doc.all, ["base-all-rule", "from-b-unique", "shared-dup", "from-a-unique"]);
	assert.deepEqual(doc.coding, ["cross-section-rule"]);
	assert.deepEqual(doc.review, ["cross-section-rule"]);
});

test("Row 1: merged rules.md exceeding SCOPE_CAP preserves everything without truncation and emits notice once per session", async () => {
	const { pcA, pcB } = initRemoteRepo();
	const cwd = tmpDir("xpull-work-");

	const ruleA = `A-${"a".repeat(8498)}`;
	const ruleB = `B-${"b".repeat(8498)}`;
	assert.ok(ruleA.length === 8500 && ruleB.length === 8500);
	assert.ok(Buffer.byteLength(ruleA, "utf8") + Buffer.byteLength(ruleB, "utf8") > SCOPE_CAP);

	await applyBatch(pcA, [
		{ scope: "global", target: "rules:all", action: "add", text: ruleA, cwd },
	]);
	git(pcA, "push", "-q", "origin", "main");

	await applyBatch(pcB, [
		{ scope: "global", target: "rules:all", action: "add", text: ruleB, cwd },
	]);

	const first = await pullMemory(pcB, { sessionKey: "s-overcap", checkRemote: async () => ({ ok: true }) });
	assert.equal(first.status, "merged");
	assert.deepEqual(first.keptCopies, []);
	assert.equal(typeof first.notice, "string");
	assert.match(first.notice, /16000/);
	// The next rules write tidies automatically (#270), so the notice must not ask the user to clean up.
	// The exact wording the user approved (preview 2026-11-24).
	assert.equal(first.notice, "xiegent: 기억 규칙이 16000바이트를 넘었습니다(global) — 줄은 모두 남았고, 다음 규칙 저장 때 자동 정리가 먼저 돕니다");
	assert.doesNotMatch(first.notice, /clean up/);
	assert.equal(git(pcB, "status", "--porcelain"), "");

	const mergedDoc = parseRules(readRules(pcB, "global", cwd));
	assert.deepEqual(mergedDoc.all, [ruleB, ruleA]);
	assert.equal(Buffer.byteLength(mergedDoc.all.join("\n"), "utf8"), 17001);

	// Second call in same session: no repeat notice.
	const second = await pullMemory(pcB, { sessionKey: "s-overcap", checkRemote: async () => ({ ok: true }) });
	assert.equal(second.status, "up-to-date");
	assert.equal(second.notice, undefined);

	// Push merged over-cap rules to bare and verify PC-A sees one notice on fast-forward in a fresh session.
	git(pcB, "push", "-q", "origin", "main");
	const onA = await pullMemory(pcA, { sessionKey: "s-overcap-a", checkRemote: async () => ({ ok: true }) });
	assert.equal(onA.status, "fast-forward");
	assert.equal(typeof onA.notice, "string");
	assert.match(onA.notice, /16000/);
	assert.deepEqual(parseRules(readRules(pcA, "global", cwd)).all, [ruleB, ruleA]);
});

test("Row 1 UTF-8 boundary: merged Korean rules under 16,000 chars but over 16,000 UTF-8 bytes emit notice", async () => {
	const { pcA, pcB } = initRemoteRepo();
	const cwd = tmpDir("xpull-work-");

	const ruleA = "가".repeat(3000); // 9,000 bytes
	const ruleB = "나".repeat(3000); // 9,000 bytes
	await applyBatch(pcA, [{ scope: "global", target: "rules:all", action: "add", text: ruleA, cwd }]);
	git(pcA, "push", "-q", "origin", "main");
	await applyBatch(pcB, [{ scope: "global", target: "rules:all", action: "add", text: ruleB, cwd }]);

	const res = await pullMemory(pcB, { sessionKey: "s-overcap-ko", checkRemote: async () => ({ ok: true }) });
	assert.equal(res.status, "merged");
	assert.equal(res.notice, "xiegent: 기억 규칙이 16000바이트를 넘었습니다(global) — 줄은 모두 남았고, 다음 규칙 저장 때 자동 정리가 먼저 돕니다");
});

test("Row 2 & Scenario 2-3: rules.md union-merges while conflicting note keeps remote at path, saves local stage-2 bytes as conflict copy with safeHost, leaves clean worktree, and allows later writes", async () => {
	const { pcA, pcB } = initRemoteRepo();
	const cwd = tmpDir("xpull-work-");

	// Seed shared base note projects/demo/notes/spec.md
	fs.mkdirSync(path.join(pcA, "projects", "demo", "notes"), { recursive: true });
	fs.writeFileSync(
		path.join(pcA, "projects", "demo", "notes", "spec.md"),
		"---\ndescription: Spec note\n---\nbase line\n",
	);
	git(pcA, "add", "--", "projects/demo/notes/spec.md");
	git(pcA, "commit", "-qm", "seed spec");
	git(pcA, "push", "-q", "origin", "main");
	assert.equal((await pullMemory(pcB, { sessionKey: "s-2-3-init", checkRemote: async () => ({ ok: true }) })).status, "fast-forward");

	// PC-A modifies global/rules.md and spec.md, pushes to bare.
	await applyBatch(pcA, [
		{ scope: "global", target: "rules:all", action: "add", text: "rule-from-pc-a", cwd },
	]);
	fs.writeFileSync(
		path.join(pcA, "projects", "demo", "notes", "spec.md"),
		"---\ndescription: Spec note\n---\nremote body from A\n",
	);
	git(pcA, "add", "--", "projects/demo/notes/spec.md");
	git(pcA, "commit", "-qm", "pc-a edit spec");
	git(pcA, "push", "-q", "origin", "main");

	// PC-B offline modifies global/rules.md and spec.md differently.
	await applyBatch(pcB, [
		{ scope: "global", target: "rules:all", action: "add", text: "rule-from-pc-b", cwd },
	]);
	const localSpecBytes = Buffer.from("---\ndescription: Spec note\n---\nlocal body from B\n", "utf8");
	fs.writeFileSync(path.join(pcB, "projects", "demo", "notes", "spec.md"), localSpecBytes);
	git(pcB, "add", "--", "projects/demo/notes/spec.md");
	git(pcB, "commit", "-qm", "pc-b edit spec");

	const res = await pullMemory(pcB, {
		sessionKey: "s-2-3",
		checkRemote: async () => ({ ok: true }),
		hostname: () => "PC/A: 한글 host",
		now: () => new Date("2026-11-23T01:02:03.456Z"),
	});
	const expectedCopy = "projects/demo/notes/spec.conflict-PC-A-host-20261123T010203Z.md";
	assert.equal(res.status, "merged");
	assert.deepEqual(res.keptCopies, [expectedCopy]);
	assert.equal(typeof res.notice, "string");
	assert.match(res.notice, /conflict/i);

	// rules.md kept both rules
	const mergedRules = parseRules(readRules(pcB, "global", cwd));
	assert.deepEqual(mergedRules.all, ["rule-from-pc-b", "rule-from-pc-a"]);

	// spec.md holds remote body; conflict copy holds exact local stage-2 bytes
	assert.equal(
		fs.readFileSync(path.join(pcB, "projects", "demo", "notes", "spec.md"), "utf8"),
		"---\ndescription: Spec note\n---\nremote body from A\n",
	);
	assert.deepEqual(fs.readFileSync(path.join(pcB, expectedCopy)), localSpecBytes);
	assert.equal(git(pcB, "log", "-1", "--format=%s"), "xiegent-memory: resolve sync conflict (kept local copies)");
	assert.equal(git(pcB, "status", "--porcelain"), "");

	// Subsequent memory write succeeds cleanly (not blocked by writeInProgress)
	const after = await applyBatch(pcB, [
		{ scope: "global", target: "notes/after-conflict.md", action: "add", text: "After\nwrite works", cwd },
	]);
	assert.deepEqual(after.files, ["global/notes/after-conflict.md"]);

	// Second conflict in the same session suppresses repeat conflict notice
	fs.writeFileSync(path.join(pcA, "projects", "demo", "notes", "spec.md"), "remote-again\n");
	git(pcA, "add", "--", "projects/demo/notes/spec.md");
	git(pcA, "commit", "-qm", "pc-a edit again");
	git(pcA, "push", "-q", "origin", "main");

	fs.writeFileSync(path.join(pcB, "projects", "demo", "notes", "spec.md"), "local-again\n");
	git(pcB, "add", "--", "projects/demo/notes/spec.md");
	git(pcB, "commit", "-qm", "pc-b edit again");

	const res2 = await pullMemory(pcB, {
		sessionKey: "s-2-3",
		checkRemote: async () => ({ ok: true }),
		hostname: () => "pc-b",
		now: () => new Date("2026-11-23T01:05:00.000Z"),
	});
	assert.equal(res2.status, "merged");
	assert.deepEqual(res2.keptCopies, ["projects/demo/notes/spec.conflict-pc-b-20261123T010500Z.md"]);
	assert.equal(res2.notice, undefined);
});

test("Row 2: conflict copy appends -2 on name clash, sanitizes all-non-ASCII host to 'host', and handles literal [ab].md", async () => {
	const { pcA, pcB } = initRemoteRepo();
	const cwd = tmpDir("xpull-work-");

	await applyBatch(pcA, [
		{ scope: "global", target: "notes/a.md", action: "add", text: "Note A\nkeep-a-untouched", cwd },
		{ scope: "global", target: "notes/[ab].md", action: "add", text: "Bracket\nbase bracket", cwd },
	]);
	fs.mkdirSync(path.join(pcA, "projects", "demo", "notes"), { recursive: true });
	fs.writeFileSync(path.join(pcA, "projects", "demo", "notes", "spec.md"), "base\n");
	git(pcA, "add", "--", "projects/demo/notes/spec.md");
	git(pcA, "commit", "-qm", "seed clash");
	git(pcA, "push", "-q", "origin", "main");
	assert.equal((await pullMemory(pcB, { sessionKey: "s-clash-init", checkRemote: async () => ({ ok: true }) })).status, "fast-forward");

	// Pre-create clash file matching first conflict copy name for host="host"
	fs.writeFileSync(
		path.join(pcB, "projects", "demo", "notes", "spec.conflict-host-20261123T010203Z.md"),
		"earlier conflict\n",
	);
	git(pcB, "add", "--", "projects/demo/notes/spec.conflict-host-20261123T010203Z.md");
	git(pcB, "commit", "-qm", "earlier conflict copy");
	git(pcB, "push", "-q", "origin", "main");
	assert.equal((await pullMemory(pcA, { sessionKey: "s-clash-init-a", checkRemote: async () => ({ ok: true }) })).status, "fast-forward");

	// Now both diverge on spec.md and [ab].md
	fs.writeFileSync(path.join(pcA, "projects", "demo", "notes", "spec.md"), "remote-v2\n");
	fs.writeFileSync(path.join(pcA, "global", "notes", "[ab].md"), "---\ndescription: Bracket\n---\nremote bracket\n");
	git(pcA, "add", "--", "projects/demo/notes/spec.md", "global/notes/[ab].md");
	git(pcA, "commit", "-qm", "pc-a diverge");
	git(pcA, "push", "-q", "origin", "main");

	fs.writeFileSync(path.join(pcB, "projects", "demo", "notes", "spec.md"), "local-v2\n");
	fs.writeFileSync(path.join(pcB, "global", "notes", "[ab].md"), "---\ndescription: Bracket\n---\nlocal bracket\n");
	git(pcB, "add", "--", "projects/demo/notes/spec.md", "global/notes/[ab].md");
	git(pcB, "commit", "-qm", "pc-b diverge");

	const res = await pullMemory(pcB, {
		sessionKey: "s-clash",
		checkRemote: async () => ({ ok: true }),
		hostname: () => "한글/:",
		now: () => new Date("2026-11-23T01:02:03.000Z"),
	});
	assert.equal(res.status, "merged");
	assert.deepEqual(res.keptCopies.slice().sort(), [
		"global/notes/[ab].conflict-host-20261123T010203Z.md",
		"projects/demo/notes/spec.conflict-host-20261123T010203Z-2.md",
	]);
	assert.equal(fs.readFileSync(path.join(pcB, "projects", "demo", "notes", "spec.conflict-host-20261123T010203Z.md"), "utf8"), "earlier conflict\n");
	assert.equal(fs.readFileSync(path.join(pcB, "projects", "demo", "notes", "spec.conflict-host-20261123T010203Z-2.md"), "utf8"), "local-v2\n");
	assert.equal(fs.readFileSync(path.join(pcB, "projects", "demo", "notes", "spec.md"), "utf8"), "remote-v2\n");
	assert.equal(fs.readFileSync(path.join(pcB, "global", "notes", "[ab].conflict-host-20261123T010203Z.md"), "utf8"), "---\ndescription: Bracket\n---\nlocal bracket\n");
	assert.equal(fs.readFileSync(path.join(pcB, "global", "notes", "[ab].md"), "utf8"), "---\ndescription: Bracket\n---\nremote bracket\n");
	assert.match(readNote(pcB, "global", cwd, "a.md"), /keep-a-untouched/);
	assert.equal(git(pcB, "status", "--porcelain"), "");
});

test("Row 3: overlay/env-lock.json conflict uses injected mergeLock on :1/:2/:3, and falls back to general rule when mergeLock fails or is absent", async () => {
	// Case 1: mergeLock returns { ok: true, text }
	{
		const { pcA, pcB } = initRemoteRepo();
		const baseLock = '{"schemaVersion":1,"packages":{"a":"1.0.0","b":"1.0.0"}}\n';
		const remoteLock = '{"schemaVersion":1,"packages":{"a":"2.0.0","b":"1.0.0"}}\n';
		const localLock = '{"schemaVersion":1,"packages":{"a":"1.0.0","b":"2.0.0"}}\n';
		const mergedLock = '{"schemaVersion":1,"packages":{"a":"2.0.0","b":"2.0.0"}}\n';

		fs.mkdirSync(path.join(pcA, "overlay"), { recursive: true });
		fs.writeFileSync(path.join(pcA, "overlay", "env-lock.json"), baseLock);
		git(pcA, "add", "--", "overlay/env-lock.json");
		git(pcA, "commit", "-qm", "base lock");
		git(pcA, "push", "-q", "origin", "main");
		assert.equal((await pullMemory(pcB, { sessionKey: "s-lock-ok-init", checkRemote: async () => ({ ok: true }) })).status, "fast-forward");

		fs.writeFileSync(path.join(pcA, "overlay", "env-lock.json"), remoteLock);
		git(pcA, "add", "--", "overlay/env-lock.json");
		git(pcA, "commit", "-qm", "remote lock");
		git(pcA, "push", "-q", "origin", "main");

		fs.writeFileSync(path.join(pcB, "overlay", "env-lock.json"), localLock);
		git(pcB, "add", "--", "overlay/env-lock.json");
		git(pcB, "commit", "-qm", "local lock");

		const seen = [];
		const ok = await pullAndMerge(pcB, {
			sessionKey: "s-lock-ok",
			checkRemote: async () => ({ ok: true }),
			mergeLock: (b, o, t) => {
				seen.push({ b, o, t });
				return { ok: true, text: mergedLock };
			},
		});
		assert.equal(ok, true);
		assert.deepEqual(seen, [{ b: baseLock, o: localLock, t: remoteLock }]);
		assert.equal(fs.readFileSync(path.join(pcB, "overlay", "env-lock.json"), "utf8"), mergedLock);
		assert.equal(git(pcB, "status", "--porcelain"), "");
		assert.deepEqual(fs.readdirSync(path.join(pcB, "overlay")), ["env-lock.json"]);
	}

	// Case 2: mergeLock returns { ok: false } -> general conflict rule
	{
		const { pcA, pcB } = initRemoteRepo();
		fs.mkdirSync(path.join(pcA, "overlay"), { recursive: true });
		fs.writeFileSync(path.join(pcA, "overlay", "env-lock.json"), '{"v":1}\n');
		git(pcA, "add", "--", "overlay/env-lock.json");
		git(pcA, "commit", "-qm", "base lock");
		git(pcA, "push", "-q", "origin", "main");
		assert.equal((await pullMemory(pcB, { sessionKey: "s-lock-fail-init", checkRemote: async () => ({ ok: true }) })).status, "fast-forward");

		fs.writeFileSync(path.join(pcA, "overlay", "env-lock.json"), '{"v":2,"from":"remote"}\n');
		git(pcA, "add", "--", "overlay/env-lock.json");
		git(pcA, "commit", "-qm", "remote lock");
		git(pcA, "push", "-q", "origin", "main");

		fs.writeFileSync(path.join(pcB, "overlay", "env-lock.json"), "{broken-local\n");
		git(pcB, "add", "--", "overlay/env-lock.json");
		git(pcB, "commit", "-qm", "local lock");

		const res = await pullMemory(pcB, {
			sessionKey: "s-lock-fail",
			checkRemote: async () => ({ ok: true }),
			mergeLock: () => ({ ok: false }),
			hostname: () => "pc-b",
			now: () => new Date("2026-11-23T02:03:04.000Z"),
		});
		assert.equal(res.status, "merged");
		assert.deepEqual(res.keptCopies, ["overlay/env-lock.conflict-pc-b-20261123T020304Z.json"]);
		assert.equal(fs.readFileSync(path.join(pcB, "overlay", "env-lock.json"), "utf8"), '{"v":2,"from":"remote"}\n');
		assert.equal(
			fs.readFileSync(path.join(pcB, "overlay", "env-lock.conflict-pc-b-20261123T020304Z.json"), "utf8"),
			"{broken-local\n",
		);
		assert.equal(git(pcB, "status", "--porcelain"), "");
	}

	// Case 3: mergeLock absent -> general conflict rule
	{
		const { pcA, pcB } = initRemoteRepo();
		fs.mkdirSync(path.join(pcA, "overlay"), { recursive: true });
		fs.writeFileSync(path.join(pcA, "overlay", "env-lock.json"), '{"v":1}\n');
		git(pcA, "add", "--", "overlay/env-lock.json");
		git(pcA, "commit", "-qm", "base lock");
		git(pcA, "push", "-q", "origin", "main");
		assert.equal((await pullMemory(pcB, { sessionKey: "s-lock-none-init", checkRemote: async () => ({ ok: true }) })).status, "fast-forward");

		fs.writeFileSync(path.join(pcA, "overlay", "env-lock.json"), '{"v":2}\n');
		git(pcA, "add", "--", "overlay/env-lock.json");
		git(pcA, "commit", "-qm", "remote lock");
		git(pcA, "push", "-q", "origin", "main");

		fs.writeFileSync(path.join(pcB, "overlay", "env-lock.json"), '{"v":3}\n');
		git(pcB, "add", "--", "overlay/env-lock.json");
		git(pcB, "commit", "-qm", "local lock");

		const res = await pullMemory(pcB, {
			sessionKey: "s-lock-none",
			checkRemote: async () => ({ ok: true }),
			hostname: () => "pc-b",
			now: () => new Date("2026-11-23T03:04:05.000Z"),
		});
		assert.equal(res.status, "merged");
		assert.deepEqual(res.keptCopies, ["overlay/env-lock.conflict-pc-b-20261123T030405Z.json"]);
		assert.equal(fs.readFileSync(path.join(pcB, "overlay", "env-lock.json"), "utf8"), '{"v":2}\n');
		assert.equal(fs.readFileSync(path.join(pcB, "overlay", "env-lock.conflict-pc-b-20261123T030405Z.json"), "utf8"), '{"v":3}\n');
		assert.equal(git(pcB, "status", "--porcelain"), "");
	}
});

test("pullAndMerge resolves non-fast-forward divergence so subsequent push succeeds", async () => {
	const { pcA, pcB } = initRemoteRepo();
	const cwd = tmpDir("xpull-work-");

	await applyBatch(pcA, [
		{ scope: "global", target: "notes/from-a.md", action: "add", text: "Note A\nbody a", cwd },
	]);
	git(pcA, "push", "-q", "origin", "main");

	await applyBatch(pcB, [
		{ scope: "global", target: "notes/from-b.md", action: "add", text: "Note B\nbody b", cwd },
	]);

	// Push before pull fails non-fast-forward
	assert.throws(() => git(pcB, "push", "-q", "origin", "main"));

	const ready = await pullAndMerge(pcB, {
		sessionKey: "s-push-retry",
		checkRemote: async () => ({ ok: true }),
	});
	assert.equal(ready, true);
	// Now push succeeds
	git(pcB, "push", "-q", "origin", "main");
	assert.equal(git(pcB, "rev-parse", "HEAD"), git(pcB, "rev-parse", "origin/main"));
});

test("Finding 1: rules.md merge with secret aborts before commit (both without and with duplicate line removal), keeps HEAD unchanged and worktree clean", async () => {
	const fakeSk = "s" + "k-" + "Q".repeat(40);

	// Case A: no duplicate lines (deduped.changed === false)
	{
		const { pcA, pcB } = initRemoteRepo();
		const cwd = tmpDir("xpull-work-");

		await applyBatch(pcA, [{ scope: "global", target: "rules:all", action: "add", text: "seed-rule", cwd }]);
		git(pcA, "push", "-q", "origin", "main");
		assert.equal((await pullMemory(pcB, { sessionKey: "s-sec-init", checkRemote: async () => ({ ok: true }) })).status, "fast-forward");

		// Simulate secret-bearing remote rules.md committed directly
		fs.writeFileSync(
			path.join(pcA, "global", "rules.md"),
			`---\ndescription: Global memory rules\n---\n## all\n- seed-rule\n- key=${fakeSk}\n## coding\n## review\n`,
		);
		git(pcA, "add", "--", "global/rules.md");
		git(pcA, "commit", "-qm", "remote secret rule");
		git(pcA, "push", "-q", "origin", "main");

		await applyBatch(pcB, [{ scope: "global", target: "rules:all", action: "add", text: "distinct-local-rule", cwd }]);
		const headBefore = git(pcB, "rev-parse", "HEAD");

		const res = await pullMemory(pcB, { sessionKey: "s-sec-nodup", checkRemote: async () => ({ ok: true }) });
		assert.equal(res.status, "blocked");
		assert.deepEqual(res.keptCopies, []);
		assert.equal(typeof res.notice, "string");
		assert.match(res.notice, /global\/rules\.md/);
		assert.match(res.notice, /api-key/);
		assert.equal(res.notice.includes(fakeSk), false);
		assert.equal(git(pcB, "rev-parse", "HEAD"), headBefore);
		assert.equal(fs.existsSync(path.join(pcB, ".git", "MERGE_HEAD")), false);
		assert.equal(git(pcB, "status", "--porcelain"), "");
	}

	// Case B: duplicate line removed (deduped.changed === true) + secret present
	{
		const { pcA, pcB } = initRemoteRepo();
		const cwd = tmpDir("xpull-work-");

		await applyBatch(pcA, [{ scope: "global", target: "rules:all", action: "add", text: "seed-rule", cwd }]);
		git(pcA, "push", "-q", "origin", "main");
		assert.equal((await pullMemory(pcB, { sessionKey: "s-sec2-init", checkRemote: async () => ({ ok: true }) })).status, "fast-forward");

		fs.writeFileSync(
			path.join(pcA, "global", "rules.md"),
			`---\ndescription: Global memory rules\n---\n## all\n- seed-rule\n- dup-rule\n- key=${fakeSk}\n## coding\n## review\n`,
		);
		git(pcA, "add", "--", "global/rules.md");
		git(pcA, "commit", "-qm", "remote dup+secret rule");
		git(pcA, "push", "-q", "origin", "main");

		await applyBatch(pcB, [{ scope: "global", target: "rules:all", action: "add", text: "local-only\ndup-rule", cwd }]);
		const headBefore = git(pcB, "rev-parse", "HEAD");

		const ok = await pullAndMerge(pcB, { sessionKey: "s-sec-dup", checkRemote: async () => ({ ok: true }) });
		assert.equal(ok, false);
		assert.equal(git(pcB, "rev-parse", "HEAD"), headBefore);
		assert.equal(fs.existsSync(path.join(pcB, ".git", "MERGE_HEAD")), false);
		assert.equal(git(pcB, "status", "--porcelain"), "");
	}
});

test("Finding 2: unparseable merged rules.md falls back to general conflict rule keeping local HEAD copy and adopting remote", async () => {
	// Case A: missing section headers
	{
		const { pcA, pcB } = initRemoteRepo();
		const remoteRaw = "plain corrupted remote rules without headers\n";
		const localRaw = "plain local rules without headers\n";

		fs.writeFileSync(path.join(pcA, "global", "rules.md"), remoteRaw);
		git(pcA, "add", "--", "global/rules.md");
		git(pcA, "commit", "-qm", "corrupt remote rules");
		git(pcA, "push", "-q", "origin", "main");

		fs.writeFileSync(path.join(pcB, "global", "rules.md"), localRaw);
		git(pcB, "add", "--", "global/rules.md");
		git(pcB, "commit", "-qm", "corrupt local rules");

		const res = await pullMemory(pcB, {
			sessionKey: "s-unparseable-headers",
			checkRemote: async () => ({ ok: true }),
			hostname: () => "pc-b",
			now: () => new Date("2026-11-23T04:05:06.000Z"),
		});
		const expectedCopy = "global/rules.conflict-pc-b-20261123T040506Z.md";
		assert.equal(res.status, "merged");
		assert.deepEqual(res.keptCopies, [expectedCopy]);
		assert.equal(typeof res.notice, "string");
		assert.match(res.notice, /conflict/i);
		assert.equal(fs.readFileSync(path.join(pcB, "global", "rules.md"), "utf8"), remoteRaw);
		assert.equal(fs.readFileSync(path.join(pcB, expectedCopy), "utf8"), localRaw);
		assert.equal(git(pcB, "log", "-1", "--format=%s"), "xiegent-memory: resolve sync conflict (kept local copies)");
		assert.equal(git(pcB, "status", "--porcelain"), "");
	}

	// Case B: unclosed frontmatter
	{
		const { pcA, pcB } = initRemoteRepo();
		const remoteRaw = "---\ndescription: broken unclosed frontmatter\n## all\n- remote\n";
		const localRaw = "---\ndescription: Global memory rules\n---\n## all\n- local\n## coding\n## review\n";

		fs.writeFileSync(path.join(pcA, "global", "rules.md"), remoteRaw);
		git(pcA, "add", "--", "global/rules.md");
		git(pcA, "commit", "-qm", "unclosed fm remote");
		git(pcA, "push", "-q", "origin", "main");

		fs.writeFileSync(path.join(pcB, "global", "rules.md"), localRaw);
		git(pcB, "add", "--", "global/rules.md");
		git(pcB, "commit", "-qm", "valid local");

		const res = await pullMemory(pcB, {
			sessionKey: "s-unparseable-fm",
			checkRemote: async () => ({ ok: true }),
			hostname: () => "pc-b",
			now: () => new Date("2026-11-23T04:06:07.000Z"),
		});
		const expectedCopy = "global/rules.conflict-pc-b-20261123T040607Z.md";
		assert.equal(res.status, "merged");
		assert.deepEqual(res.keptCopies, [expectedCopy]);
		assert.equal(fs.readFileSync(path.join(pcB, "global", "rules.md"), "utf8"), remoteRaw);
		assert.equal(fs.readFileSync(path.join(pcB, expectedCopy), "utf8"), localRaw);
		assert.equal(git(pcB, "status", "--porcelain"), "");
	}
});

test("Finding 4: aborted conflict resolution removes already-written .conflict-* files and returns blocked without throwing", async () => {
	const { pcA, pcB } = initRemoteRepo();
	const fakeSk = "s" + "k-" + "Z".repeat(40);

	fs.mkdirSync(path.join(pcA, "global", "notes"), { recursive: true });
	fs.mkdirSync(path.join(pcA, "overlay"), { recursive: true });
	fs.writeFileSync(path.join(pcA, "global", "notes", "a.md"), "base a\n");
	fs.writeFileSync(path.join(pcA, "overlay", "env-lock.json"), '{"v":1}\n');
	git(pcA, "add", "--", "global/notes/a.md", "overlay/env-lock.json");
	git(pcA, "commit", "-qm", "seed abort test");
	git(pcA, "push", "-q", "origin", "main");
	assert.equal((await pullMemory(pcB, { sessionKey: "s-abort-init", checkRemote: async () => ({ ok: true }) })).status, "fast-forward");

	// Remote changes both global/notes/a.md and overlay/env-lock.json
	fs.writeFileSync(path.join(pcA, "global", "notes", "a.md"), "remote a\n");
	fs.writeFileSync(path.join(pcA, "overlay", "env-lock.json"), '{"v":2}\n');
	git(pcA, "add", "--", "global/notes/a.md", "overlay/env-lock.json");
	git(pcA, "commit", "-qm", "remote diverge");
	git(pcA, "push", "-q", "origin", "main");

	// Local changes both differently (a.md sorts before overlay/env-lock.json)
	fs.writeFileSync(path.join(pcB, "global", "notes", "a.md"), "local a\n");
	fs.writeFileSync(path.join(pcB, "overlay", "env-lock.json"), '{"v":3}\n');
	git(pcB, "add", "--", "global/notes/a.md", "overlay/env-lock.json");
	git(pcB, "commit", "-qm", "local diverge");
	const headBefore = git(pcB, "rev-parse", "HEAD");

	const res = await pullMemory(pcB, {
		sessionKey: "s-abort-cleanup",
		checkRemote: async () => ({ ok: true }),
		mergeLock: () => ({ ok: true, text: JSON.stringify({ secret: fakeSk }) }),
		hostname: () => "pc-b",
		now: () => new Date("2026-11-23T05:06:07.000Z"),
	});
	assert.equal(res.status, "blocked");
	assert.deepEqual(res.keptCopies, []);
	assert.equal(typeof res.notice, "string");
	assert.match(res.notice, /overlay\/env-lock\.json/);
	assert.equal(res.notice.includes(fakeSk), false);
	assert.equal(git(pcB, "rev-parse", "HEAD"), headBefore);
	assert.equal(fs.existsSync(path.join(pcB, ".git", "MERGE_HEAD")), false);
	assert.equal(fs.readFileSync(path.join(pcB, "global", "notes", "a.md"), "utf8"), "local a\n");
	assert.deepEqual(fs.readdirSync(path.join(pcB, "global", "notes")), ["a.md"]);
	assert.equal(git(pcB, "status", "--porcelain"), "");
});

test("Notes 1 & 2: delete/modify conflict omits env-lock commit message, and notice property is omitted when undefined", async () => {
	const { pcA, pcB } = initRemoteRepo();

	fs.mkdirSync(path.join(pcA, "global", "notes"), { recursive: true });
	fs.writeFileSync(path.join(pcA, "global", "notes", "gone.md"), "base\n");
	git(pcA, "add", "--", "global/notes/gone.md");
	git(pcA, "commit", "-qm", "seed gone");
	git(pcA, "push", "-q", "origin", "main");
	assert.equal((await pullMemory(pcB, { sessionKey: "s-notes-init", checkRemote: async () => ({ ok: true }) })).status, "fast-forward");

	// Remote modifies gone.md; local deletes gone.md
	fs.writeFileSync(path.join(pcA, "global", "notes", "gone.md"), "remote-modified\n");
	git(pcA, "add", "--", "global/notes/gone.md");
	git(pcA, "commit", "-qm", "remote modify");
	git(pcA, "push", "-q", "origin", "main");

	git(pcB, "rm", "-q", "--", "global/notes/gone.md");
	git(pcB, "commit", "-qm", "local delete");

	const res = await pullMemory(pcB, {
		sessionKey: "s-del-mod",
		checkRemote: async () => ({ ok: true }),
	});
	assert.equal(res.status, "merged");
	assert.deepEqual(res.keptCopies, []);
	assert.equal("notice" in res, false);
	assert.equal(fs.readFileSync(path.join(pcB, "global", "notes", "gone.md"), "utf8"), "remote-modified\n");
	assert.equal(git(pcB, "log", "-1", "--format=%s"), "xiegent-memory: resolve sync conflict");
	assert.equal(git(pcB, "status", "--porcelain"), "");

	// Verify notice property is also omitted on second blocked call
	const checkBlocked = async () => ({ ok: false, reason: "forbidden" });
	await pullMemory(pcB, { sessionKey: "s-omit", checkRemote: checkBlocked });
	const secondBlocked = await pullMemory(pcB, { sessionKey: "s-omit", checkRemote: checkBlocked });
	assert.deepEqual(secondBlocked, { status: "blocked", keptCopies: [] });
	assert.equal("notice" in secondBlocked, false);
});
