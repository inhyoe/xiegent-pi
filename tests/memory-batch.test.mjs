// Memory batch transaction tests (extensions/xiegent-memory/store.ts).
// One transaction for a whole batch: relPath, fileHashes, applyBatch.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SLOW } from "./slow.mjs";
import {
	applyBatch,
	applyWrite,
	ensureRepo,
	fileHashes,
	memoryHome,
	PROTECTED_RULES_LINE,
	projectId,
	readNote,
	readRules,
	relPath,
} from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

function git(home, ...args) {
	return execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
		{ cwd: home, encoding: "utf8" },
	).trim();
}
const head = (home) => git(home, "rev-parse", "HEAD");
const status = (home) => git(home, "status", "--porcelain");
const logCount = (home) => Number(git(home, "rev-list", "--count", "HEAD"));
const subject = (home) => git(home, "log", "-1", "--format=%s");

function freshHome() {
	const d = tmpDir("xmem-batch-home-");
	process.env.XIEGENT_MEMORY_HOME = d;
	ensureRepo(memoryHome());
	return memoryHome();
}
const freshWork = () => tmpDir("xmem-batch-work-");

/** True when this filesystem treats CASE.md and case.md as one file (macOS and Windows defaults). */
function caseInsensitiveFs() {
	const d = tmpDir("xmem-batch-case-");
	fs.writeFileSync(path.join(d, "case-probe.md"), "x");
	const same = fs.existsSync(path.join(d, "CASE-PROBE.md"));
	fs.rmSync(d, { recursive: true, force: true });
	return same;
}

test("relPath maps scope/target/cwd to repo-relative paths", async () => {
	const cwd = freshWork();
	assert.equal(relPath("global", "rules:all", cwd), "global/rules.md");
	assert.equal(relPath("global", "rules:review", cwd), "global/rules.md");
	assert.equal(relPath("global", "notes/foo.md", cwd), "global/notes/foo.md");
	const pid = projectId(cwd);
	assert.equal(relPath("project", "rules:all", cwd), `projects/${pid}/rules.md`);
	assert.equal(relPath("project", "notes/bar.md", cwd), `projects/${pid}/notes/bar.md`);
	assert.throws(() => relPath("global", "rules:oops", cwd), /bad target/);
	assert.throws(() => relPath("global", "notes/../evil.md", cwd), /bad target/);
	// applyWrite reports the same path.
	const home = freshHome();
	const res = await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "relpath check", cwd });
	assert.equal(res.file, relPath("global", "rules:all", cwd));
});

test("an unmerged overlay path without MERGE_HEAD refuses the write: git commit -- <paths> would only warn 'needs merge'", async () => {
	const cwd = freshWork();
	const home = freshHome();
	const before = head(home);
	const sha = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: home, input: "{}\n", encoding: "utf8" }).trim();
	// Conflict stages 1-3 for one overlay file, as a merge leaves them; no MERGE_HEAD (removed, or a stash pop).
	execFileSync("git", ["update-index", "--index-info"], {
		cwd: home,
		input: [1, 2, 3].map((stage) => `100644 ${sha} ${stage}\toverlay/settings.overlay.json\n`).join(""),
	});
	assert.equal(fs.existsSync(path.join(home, ".git", "MERGE_HEAD")), false);
	await assert.rejects(
		applyWrite(home, { scope: "global", target: "notes/unmerged.md", action: "add", text: "note while overlay is unmerged", cwd }),
		/refusing to write; the memory store has uncommitted changes/,
	);
	assert.equal(head(home), before, "nothing was committed");
});

test("fileHashes returns sha256 hex, null when missing", () => {
	const home = freshHome();
	const cwd = freshWork();
	const rel = relPath("global", "rules:all", cwd);
	const want = crypto.createHash("sha256").update(fs.readFileSync(path.join(home, rel))).digest("hex");
	assert.deepEqual(fileHashes(home, [rel]), { [rel]: want });
	assert.deepEqual(fileHashes(home, ["global/notes/nope-missing.md"]), { "global/notes/nope-missing.md": null });
	const both = fileHashes(home, [rel, "global/notes/nope-missing.md"]);
	assert.equal(both[rel], want);
	assert.equal(both["global/notes/nope-missing.md"], null);
});

test("a batch of 3 items over 2 files makes one commit", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const n0 = logCount(home);
	const res = await applyBatch(
		home,
		[
			{ scope: "global", target: "rules:all", action: "add", text: "batch line one", cwd },
			{ scope: "global", target: "rules:coding", action: "add", text: "batch line two", cwd },
			{ scope: "global", target: "notes/batch.md", action: "add", text: "Batch note\ndetails here", cwd },
		],
	);
	assert.match(res.commit, /^[0-9a-f]{40}$/);
	assert.equal(res.commit, head(home));
	assert.deepEqual(new Set(res.files), new Set(["global/rules.md", "global/notes/batch.md"]));
	assert.equal(logCount(home), n0 + 1);
	assert.equal(subject(home), "memory: 3 changes");
	const rules = readRules(home, "global", cwd);
	assert.match(rules, /batch line one/);
	assert.match(rules, /batch line two/);
	assert.match(fs.readFileSync(path.join(home, "global", "notes", "batch.md"), "utf8"), /Batch note/);

	const res2 = await applyBatch(
		home,
		[{ scope: "global", target: "rules:all", action: "add", text: "custom message line", cwd }],
		{ message: "memory: custom batch" },
	);
	assert.equal(subject(home), "memory: custom batch");
	assert.equal(res2.files.length, 1);
});

test("items in one batch see previous items on the same file", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const res = await applyBatch(home, [
		{ scope: "global", target: "rules:all", action: "add", text: "chained line", cwd },
		{ scope: "global", target: "rules:all", action: "replace", old: "chained line", text: "chained replaced", cwd },
	]);
	assert.equal(res.files.length, 1);
	const rules = readRules(home, "global", cwd);
	assert.match(rules, /chained replaced/);
	assert.doesNotMatch(rules, /chained line\n/);
});

test("an invalid item rejects the whole batch with no file or git change", async () => {
	// old missing
	{
		const home = freshHome();
		const cwd = freshWork();
		const h0 = head(home);
		const before = readRules(home, "global", cwd);
		await assert.rejects(
			applyBatch(home, [
				{ scope: "global", target: "rules:all", action: "add", text: "good line a", cwd },
				{ scope: "global", target: "notes/good-a.md", action: "add", text: "Good note\nbody", cwd },
				{ scope: "global", target: "rules:all", action: "replace", old: "does-not-exist-xyz", text: "x", cwd },
			]),
			/exactly once/,
		);
		assert.equal(head(home), h0);
		assert.equal(status(home), "");
		assert.equal(readRules(home, "global", cwd), before);
		assert.equal(fs.existsSync(path.join(home, "global", "notes", "good-a.md")), false);
	}
	// secret
	{
		const home = freshHome();
		const cwd = freshWork();
		const h0 = head(home);
		const before = readRules(home, "global", cwd);
		await assert.rejects(
			applyBatch(home, [
				{ scope: "global", target: "rules:all", action: "add", text: "good line b", cwd },
				{ scope: "global", target: "rules:all", action: "add", text: "password=CorrectHorseBatteryStaple", cwd },
			]),
			/secret screen/,
		);
		assert.equal(head(home), h0);
		assert.equal(status(home), "");
		assert.equal(readRules(home, "global", cwd), before);
	}
	// cap: two items that fit alone exceed the cap together
	{
		const home = freshHome();
		const cwd = freshWork();
		const h0 = head(home);
		await assert.rejects(
			applyBatch(home, [
				{ scope: "global", target: "rules:all", action: "add", text: "x".repeat(9000), cwd },
				{ scope: "global", target: "rules:coding", action: "add", text: "y".repeat(9000), cwd },
			]),
			/18001 bytes \(cap 16000\)/,
		);
		assert.equal(head(home), h0);
		assert.equal(status(home), "");
	}
	// UTF-8 byte boundary: 5,333 Korean chars (15,999 B) passes; 5,334 (16,002 B) rejects atomically
	{
		const home = freshHome();
		const cwd = freshWork();
		await applyBatch(home, [{ scope: "global", target: "rules:all", action: "add", text: "가".repeat(5333), cwd }]);
		const h0 = head(home);
		await assert.rejects(
			applyBatch(home, [{ scope: "global", target: "rules:all", action: "replace", old: "가".repeat(5333), text: "가".repeat(5334), cwd }]),
			/16002 bytes \(cap 16000\)/,
		);
		assert.equal(head(home), h0);
	}
});

test("expect mismatch rejects as stale even when old still occurs exactly once", SLOW, async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "stale base line", cwd });
	const staleHashes = fileHashes(home, ["global/rules.md"]);
	// Change the file after hashing, keeping old exactly once.
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "stale other line", cwd });
	const h1 = head(home);
	await assert.rejects(
		applyBatch(
			home,
			[{ scope: "global", target: "rules:all", action: "replace", old: "stale base line", text: "stale new line", cwd }],
			{ expect: staleHashes },
		),
		/stale/,
	);
	assert.equal(head(home), h1);
	assert.equal(status(home), "");
	const rules = readRules(home, "global", cwd);
	assert.match(rules, /stale base line/);
	assert.doesNotMatch(rules, /stale new line/);
	// Fresh hashes succeed.
	const fresh = fileHashes(home, ["global/rules.md"]);
	const res = await applyBatch(
		home,
		[{ scope: "global", target: "rules:all", action: "replace", old: "stale base line", text: "stale new line", cwd }],
		{ expect: fresh },
	);
	assert.match(res.commit, /^[0-9a-f]{40}$/);
	assert.match(readRules(home, "global", cwd), /stale new line/);
});

test("an add of a new note with expect lacking its path succeeds only if the note does not exist", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const rel = relPath("global", "notes/expect-new.md", cwd);
	// Missing path counts as expected null: succeeds when the note does not exist.
	const r1 = await applyBatch(
		home,
		[{ scope: "global", target: "notes/expect-new.md", action: "add", text: "Fresh note\nbody", cwd }],
		{ expect: {} },
	);
	assert.deepEqual(r1.files, [rel]);
	assert.ok(fs.existsSync(path.join(home, rel)));
	const before = fs.readFileSync(path.join(home, rel), "utf8");
	const h1 = head(home);
	// Same expect now mismatches (expected null, actual hash): stale, not already-exists.
	await assert.rejects(
		applyBatch(
			home,
			[{ scope: "global", target: "notes/expect-new.md", action: "add", text: "Other note\nbody", cwd }],
			{ expect: {} },
		),
		/stale/,
	);
	assert.equal(head(home), h1);
	assert.equal(fs.readFileSync(path.join(home, rel), "utf8"), before);
});

test("a failing pre-commit hook rolls back every file", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const h0 = head(home);
	const beforeRules = readRules(home, "global", cwd);
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n");
	fs.chmodSync(hook, 0o755);
	try {
		await assert.rejects(
			applyBatch(home, [
				{ scope: "global", target: "rules:all", action: "add", text: "hook batch line", cwd },
				{ scope: "global", target: "notes/hook-batch.md", action: "add", text: "Hook note\nbody", cwd },
			]),
			/rolled back/,
		);
		assert.equal(head(home), h0);
		assert.equal(git(home, "diff", "--cached"), "");
		assert.equal(readRules(home, "global", cwd), beforeRules);
		assert.equal(fs.existsSync(path.join(home, "global", "notes", "hook-batch.md")), false);
		assert.equal(status(home), "");
	} finally {
		fs.rmSync(hook);
	}
	const res = await applyBatch(home, [
		{ scope: "global", target: "rules:all", action: "add", text: "hook batch line", cwd },
		{ scope: "global", target: "notes/hook-batch.md", action: "add", text: "Hook note\nbody", cwd },
	]);
	assert.match(res.commit, /^[0-9a-f]{40}$/);
	assert.match(readRules(home, "global", cwd), /hook batch line/);
	assert.ok(fs.existsSync(path.join(home, "global", "notes", "hook-batch.md")));
});

test("a rollback restores only the batch's own paths: an edit landing during its commit survives", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "global", target: "notes/other.md", action: "add", text: "Other note\nother body", cwd });
	const otherPath = path.join(home, "global", "notes", "other.md");
	const before = fs.readFileSync(otherPath, "utf8");
	const hand = `${before}hand edit append\n`;
	const h0 = head(home);
	// The hook stands in for another process: it edits a file this batch never touches, then fails the commit.
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(hook, "#!/bin/sh\nprintf 'hand edit append\\n' >> global/notes/other.md\nexit 1\n");
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows: git runs hooks by shebang, the exec bit is not needed */
	}
	try {
		await assert.rejects(
			applyBatch(home, [
				{ scope: "global", target: "rules:all", action: "add", text: "rolled back line", cwd },
				{ scope: "global", target: "notes/rolled-back.md", action: "add", text: "Rolled back note\nbody", cwd },
			]),
			/rolled back/,
		);
	} finally {
		fs.rmSync(hook);
	}
	assert.equal(head(home), h0);
	// The edit that landed beside the batch is untouched, and still unstaged.
	assert.equal(fs.readFileSync(otherPath, "utf8"), hand);
	assert.equal(git(home, "status", "--porcelain", "-uall").includes("global/notes/other.md"), true);
	assert.equal(git(home, "diff", "--cached"), "");
	// The batch itself is gone.
	assert.doesNotMatch(readRules(home, "global", cwd), /rolled back line/);
	assert.equal(fs.existsSync(path.join(home, "global", "notes", "rolled-back.md")), false);
});

test("a rollback whose touched path is already gone still rolls back and reports the write error", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const h0 = head(home);
	const beforeRules = readRules(home, "global", cwd);
	// The batch's new note and its tracked target both vanish during the commit: the rollback's inputs
	// name a path that no longer exists and one that HEAD still holds.
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(hook, "#!/bin/sh\nrm -f global/notes/vanished.md global/rules.md\nexit 1\n");
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows: git runs hooks by shebang, the exec bit is not needed */
	}
	try {
		await assert.rejects(
			applyBatch(home, [
				{ scope: "global", target: "rules:all", action: "add", text: "vanished batch line", cwd },
				{ scope: "global", target: "notes/vanished.md", action: "add", text: "Vanished note\nbody", cwd },
			]),
			(error) => error.message.startsWith("xiegent-memory: write failed, rolled back"),
		);
	} finally {
		fs.rmSync(hook);
	}
	assert.equal(head(home), h0);
	// The tracked target is back from HEAD; the new note is still absent; nothing is left behind.
	assert.equal(readRules(home, "global", cwd), beforeRules);
	assert.equal(fs.existsSync(path.join(home, "global", "notes", "vanished.md")), false);
	assert.equal(status(home), "");
});

test("hashes taken before the store exists do not make the first batch stale", async () => {
	// Live failure: Reflection hashed global/rules.md while the store did not exist yet, then applyBatch created the baseline.
	const home = tmpDir("xmem-batch-nohome-");
	fs.rmSync(home, { recursive: true });
	const cwd = freshWork();
	const rels = [relPath("global", "rules:all", cwd), relPath("project", "rules:all", cwd)];
	const expect = fileHashes(home, rels);
	assert.notEqual(expect[rels[0]], null, "the baseline exists once hashing returns");
	assert.equal(expect[rels[1]], null);
	const res = await applyBatch(home, [{ scope: "global", target: "rules:coding", action: "add", text: "Prefer quality over speed", cwd }], { expect, message: "reflection: 1 changes" });
	assert.ok(res.commit);
	assert.match(readRules(home, "global", cwd), /Prefer quality over speed/);
});

test("an I/O failure while writing the second file rolls back the first: whole batch or nothing", async () => {
	const home = freshHome();
	const cwd = freshWork();
	// global/notes is a committed regular file, so creating global/notes/x.md fails after rules.md was written.
	fs.writeFileSync(path.join(home, "global", "notes"), "not a directory\n");
	git(home, "add", "global/notes");
	git(home, "commit", "-qm", "block notes dir");
	const before = readRules(home, "global", cwd);
	const h0 = head(home);
	await assert.rejects(
		applyBatch(home, [
			{ scope: "global", target: "rules:all", action: "add", text: "first item", cwd },
			{ scope: "global", target: "notes/x.md", action: "add", text: "desc\nbody", cwd },
		]),
		/rolled back/,
	);
	assert.equal(readRules(home, "global", cwd), before);
	assert.equal(head(home), h0);
	assert.equal(status(home), "");
});

test("a rollback of a note named [ab].md leaves an unrelated a.md edit alone, and nothing can stage beside the batch commit", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "global", target: "notes/a.md", action: "add", text: "A note\na body", cwd });
	// [ab].md must already be in HEAD: only then does the rollback run git checkout HEAD --
	// global/notes/[ab].md, the pathspec that would glob onto a.md without literal pathspecs.
	await applyWrite(home, { scope: "global", target: "notes/[ab].md", action: "add", text: "Glob note\nbody", cwd });
	const abPath = path.join(home, "global", "notes", "[ab].md");
	const beforeAb = fs.readFileSync(abPath, "utf8");
	const aPath = path.join(home, "global", "notes", "a.md");
	const edited = `${fs.readFileSync(aPath, "utf8")}hand edit\n`;
	// The hook stands in for another process: it edits a.md and tries to stage it, then fails the commit.
	// applyBatch commits `-- <touched paths>` (portable-env R2), and git holds .git/index.lock for the
	// whole pathspec commit, so a process that unsets the hook's temporary GIT_INDEX_FILE cannot stage
	// into the real index: the attempt fails (exit code written outside the repo) and no staged state can
	// land beside the batch.
	const exitFile = path.join(cwd, "hook-add-exit");
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(
		hook,
		`#!/bin/sh\nprintf 'hand edit\\n' >> global/notes/a.md\nunset GIT_INDEX_FILE\ngit add -- global/notes/a.md 2>/dev/null\necho $? > '${exitFile.replace(/\\/g, "/")}'\nexit 1\n`,
	);
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows: git runs hooks by shebang, the exec bit is not needed */
	}
	try {
		await assert.rejects(
			applyBatch(home, [{ scope: "global", target: "notes/[ab].md", action: "replace", old: "body", text: "batch body", cwd }]),
			/rolled back/,
		);
	} finally {
		fs.rmSync(hook);
	}
	// git reads [ab].md as a pathspec glob: without literal pathspecs the rollback could touch a.md.
	assert.equal(fs.readFileSync(aPath, "utf8"), edited);
	assert.notEqual(fs.readFileSync(exitFile, "utf8").trim(), "0", "the real index is locked during the batch commit");
	assert.equal(git(home, "diff", "--cached", "--name-only"), "");
	assert.equal(fs.readFileSync(abPath, "utf8"), beforeAb);
});

test("a rollback keeps a touched file that someone edited outside the write, and names it", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const rulesPath = path.join(home, "global", "rules.md");
	const before = readRules(home, "global", cwd);
	// The hook appends to a file this batch wrote, then fails: the batch no longer owns those bytes.
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(hook, "#!/bin/sh\nprintf 'external edit\\n' >> global/rules.md\nexit 1\n");
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows: git runs hooks by shebang, the exec bit is not needed */
	}
	let message = "";
	try {
		await assert.rejects(
			applyBatch(home, [{ scope: "global", target: "rules:all", action: "add", text: "owned line", cwd }]),
			(error) => {
				message = error.message;
				return error.message.startsWith("xiegent-memory: write failed, rolled back");
			},
		);
	} finally {
		fs.rmSync(hook);
	}
	assert.match(fs.readFileSync(rulesPath, "utf8"), /external edit/);
	assert.match(message, /left as is \(changed outside the write\): global\/rules\.md/);
	// Not restored to HEAD: both the batch's line and the external edit are still there.
	assert.notEqual(readRules(home, "global", cwd), before);
});

test("a rollback with no outside edit restores the touched file to HEAD", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const before = readRules(home, "global", cwd);
	const h0 = head(home);
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n");
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows: git runs hooks by shebang, the exec bit is not needed */
	}
	try {
		await assert.rejects(
			applyBatch(home, [{ scope: "global", target: "rules:all", action: "add", text: "owned line", cwd }]),
			(error) => error.message.startsWith("xiegent-memory: write failed, rolled back") && !error.message.includes("left as is"),
		);
	} finally {
		fs.rmSync(hook);
	}
	assert.equal(readRules(home, "global", cwd), before);
	assert.equal(head(home), h0);
	assert.equal(status(home), "");
});

test("a rollback keeps an archive destination that someone edited outside the write, and names it", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const srcPath = path.join(home, "global", "notes", "arch-out.md");
	const destPath = path.join(home, "global", "notes", "archive", "arch-out.md");
	await applyWrite(home, { scope: "global", target: "notes/arch-out.md", action: "add", text: "Arch note\nbody here", cwd });
	const before = fs.readFileSync(srcPath, "utf8");
	// The hook stands in for another process: it appends to the archive destination the move
	// just created, then fails the commit. Those bytes are no longer the batch's to undo.
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(hook, "#!/bin/sh\nprintf 'outside edit\\n' >> global/notes/archive/arch-out.md\nexit 1\n");
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows: git runs hooks by shebang, the exec bit is not needed */
	}
	let message = "";
	try {
		await assert.rejects(
			applyBatch(home, [{ scope: "global", target: "notes/arch-out.md", action: "archive", cwd }]),
			(error) => {
				message = error.message;
				return error.message.startsWith("xiegent-memory: write failed, rolled back");
			},
		);
	} finally {
		fs.rmSync(hook);
	}
	// The outside edit survives and the destination is named as kept.
	assert.equal(fs.readFileSync(destPath, "utf8"), `${before}outside edit\n`);
	assert.match(message, /left as is \(changed outside the write\): global\/notes\/archive\/arch-out\.md/);
	// The source was deleted by the batch and nobody else touched it, so it comes back from HEAD.
	assert.equal(fs.readFileSync(srcPath, "utf8"), before);
});

test("a rollback of a clean archive restores the source and removes the destination", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const srcPath = path.join(home, "global", "notes", "arch-clean.md");
	const destPath = path.join(home, "global", "notes", "archive", "arch-clean.md");
	await applyWrite(home, { scope: "global", target: "notes/arch-clean.md", action: "add", text: "Clean note\nbody here", cwd });
	const before = fs.readFileSync(srcPath, "utf8");
	const h0 = head(home);
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n");
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows: git runs hooks by shebang, the exec bit is not needed */
	}
	try {
		await assert.rejects(
			applyBatch(home, [{ scope: "global", target: "notes/arch-clean.md", action: "archive", cwd }]),
			(error) => error.message.startsWith("xiegent-memory: write failed, rolled back") && !error.message.includes("left as is"),
		);
	} finally {
		fs.rmSync(hook);
	}
	assert.equal(fs.readFileSync(srcPath, "utf8"), before);
	assert.equal(fs.existsSync(destPath), false);
	assert.equal(head(home), h0);
	assert.equal(status(home), "");
});

test("a rollback of a case-flipped target restores the tracked spelling", { skip: caseInsensitiveFs() ? false : "case-sensitive filesystem" }, async () => {
	const home = freshHome();
	const cwd = freshWork();
	const notePath = path.join(home, "global", "notes", "case.md");
	fs.mkdirSync(path.dirname(notePath), { recursive: true });
	fs.writeFileSync(notePath, "---\ndescription: base body\n---\n");
	git(home, "add", "--", "global/notes/case.md");
	git(home, "commit", "-qm", "track case.md");
	const h0 = head(home);
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n");
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows: git runs hooks by shebang, the exec bit is not needed */
	}
	try {
		await assert.rejects(
			applyBatch(home, [{ scope: "global", target: "notes/CASE.md", action: "replace", old: "base body", text: "batch body", cwd }]),
			/rolled back/,
		);
	} finally {
		fs.rmSync(hook);
	}
	assert.equal(head(home), h0);
	// CASE.md is not in HEAD under that spelling: unless it is mapped to case.md, the rollback keeps the batch body.
	assert.equal(fs.readFileSync(notePath, "utf8"), "---\ndescription: base body\n---\n");
	assert.equal(status(home), "");
});

test("a case-flipped target commits under the tracked spelling", { skip: caseInsensitiveFs() ? false : "case-sensitive filesystem" }, async () => {
	const home = freshHome();
	const cwd = freshWork();
	const notePath = path.join(home, "global", "notes", "case.md");
	fs.mkdirSync(path.dirname(notePath), { recursive: true });
	fs.writeFileSync(notePath, "---\ndescription: base body\n---\n");
	git(home, "add", "--", "global/notes/case.md");
	git(home, "commit", "-qm", "track case.md");
	const h0 = head(home);
	// add and replace through the flipped target both land on the tracked path.
	await applyWrite(home, { scope: "global", target: "notes/CASE.md", action: "replace", old: "base body", text: "flipped body", cwd });
	await applyWrite(home, { scope: "global", target: "notes/CASE.md", action: "replace", old: "flipped body", text: "final body", cwd });
	assert.match(fs.readFileSync(notePath, "utf8"), /final body/);
	// One commit, one changed path: the tracked spelling, with no second CASE.md entry in the index.
	assert.equal(git(home, "diff", "--name-only", h0, "HEAD"), "global/notes/case.md");
	assert.equal(
		git(home, "ls-files").split("\n").filter((f) => f.toLowerCase() === "global/notes/case.md").length,
		1,
	);
	assert.equal(status(home), "");
});

test("a flipped letter outside ASCII is mapped to the tracked spelling too: git's icase folds ASCII only", { skip: caseInsensitiveFs() ? false : "case-sensitive filesystem" }, async () => {
	const home = freshHome();
	const cwd = freshWork();
	const lower = "\u0436\u0443\u043a.md"; // Cyrillic, one code point per letter in every normalization form
	const upper = "\u0416\u0443\u043a.md";
	await applyWrite(home, { scope: "global", target: `notes/${lower}`, action: "add", text: "Beetle\nbase body", cwd });
	await applyWrite(home, { scope: "global", target: `notes/${upper}`, action: "replace", old: "base body", text: "flipped body", cwd });
	const tracked = git(home, "-c", "core.quotePath=false", "ls-files").split("\n").filter((f) => f.toLowerCase() === `global/notes/${lower}`);
	assert.deepEqual(tracked, [`global/notes/${lower}`]);
	assert.match(git(home, "show", `HEAD:global/notes/${lower}`), /flipped body/);
	assert.equal(status(home), "");
});

test("a new note keeps the spelling it was requested with", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const res = await applyWrite(home, { scope: "global", target: "notes/New.md", action: "add", text: "New note\nbody", cwd });
	assert.equal(res.file, "global/notes/New.md");
	assert.ok(fs.existsSync(path.join(home, "global", "notes", "New.md")));
	assert.match(git(home, "ls-files"), /^global\/notes\/New\.md$/m);
});

test("a rollback whose removal fails still restores the other touched paths", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const before = readRules(home, "global", cwd);
	// global/notes is a committed regular file, so the batch fails while writing global/notes/x.md.
	fs.writeFileSync(path.join(home, "global", "notes"), "not a directory\n");
	git(home, "add", "global/notes");
	git(home, "commit", "-qm", "block notes dir");
	// ENOTDIR is what macOS throws for a path under a regular file: the removal of x.md fails.
	const enotdir = () => Object.assign(new Error("ENOTDIR: not a directory, rm 'global/notes/x.md'"), { code: "ENOTDIR" });
	const underNotes = (abs) => abs.split(path.sep).join("/").endsWith("global/notes/x.md");
	const calls = { rm: 0, read: 0 };
	// Only the path under the regular file fails, as on macOS; every other path uses the real fs.
	const failingRm = (abs) => {
		if (underNotes(abs)) {
			calls.rm++;
			throw enotdir();
		}
		fs.rmSync(abs, { force: true });
	};
	const failingRead = (abs) => {
		if (underNotes(abs)) {
			calls.read++;
			throw enotdir();
		}
		return fs.readFileSync(abs);
	};
	await assert.rejects(
		applyBatch(
			home,
			[
				{ scope: "global", target: "rules:all", action: "add", text: "first item", cwd },
				{ scope: "global", target: "notes/x.md", action: "add", text: "desc\nbody", cwd },
			],
			{ fsOps: { rmSync: failingRm, readFileSync: failingRead } },
		),
		/rolled back/,
	);
	// The failing path must not skip rules.md, which the batch did write and must restore.
	assert.equal(readRules(home, "global", cwd), before);
	assert.ok(calls.rm + calls.read > 0, "the ENOTDIR path was exercised");
});

// ---------------------------------------------------------------- R5: protected rules lines
// Automatic batches (Reflection, tidy) pass protectRules; a rules request whose result keeps fewer
// copies of a line marked 사용자 지시 / 사용자 결정 rejects the whole batch.
const PROTECTED = "- 한국어로 답한다 (2026-11-09 사용자 지시).";
const PROTECTED_Q = "- 영어로 답한다 (2026-10-01 사용자 결정).";
const PLAIN = "- 일반 규칙 한 줄.";
const PROTECTED_ERROR = /refusing to change a protected rules line/;
const PROTECTED_MESSAGE = "xiegent-memory: refusing to change a protected rules line";

/** A memory home holding `items` in global/rules:all, written through the ordinary path. */
async function rulesHome(items) {
	const home = freshHome();
	const cwd = freshWork();
	await applyBatch(home, items.map((text) => ({ scope: "global", target: "rules:all", action: "add", text, cwd })));
	return { home, cwd };
}

test("protectRules: removing a line through a substring without the marker rejects the batch", async () => {
	const { home, cwd } = await rulesHome([PROTECTED, PLAIN]);
	const h0 = head(home);
	const before = readRules(home, "global", cwd);
	const err = await applyBatch(home, [{ scope: "global", target: "rules:all", action: "remove", old: "한국어로 답한다", cwd }], {
		protectRules: PROTECTED_RULES_LINE,
	}).then(
		() => null,
		(e) => e,
	);
	assert.ok(err instanceof Error, "the batch must fail");
	assert.ok(err.message.startsWith(PROTECTED_MESSAGE), err.message);
	assert.match(err.message, /한국어/);
	assert.equal(readRules(home, "global", cwd), before);
	assert.equal(head(home), h0);
	assert.equal(status(home), "");
});

test("protectRules: replacing only the marker word rejects the batch", async () => {
	const { home, cwd } = await rulesHome([PROTECTED, PLAIN]);
	const h0 = head(home);
	const before = readRules(home, "global", cwd);
	await assert.rejects(
		applyBatch(home, [{ scope: "global", target: "rules:all", action: "replace", old: "지시", text: "권고", cwd }], {
			protectRules: PROTECTED_RULES_LINE,
		}),
		PROTECTED_ERROR,
	);
	assert.equal(readRules(home, "global", cwd), before);
	assert.equal(head(home), h0);
});

test("protectRules: a multi-line replace that does not keep the protected line verbatim rejects the batch", async () => {
	const { home, cwd } = await rulesHome([PROTECTED, PLAIN]);
	const before = readRules(home, "global", cwd);
	await assert.rejects(
		applyBatch(
			home,
			[{ scope: "global", target: "rules:all", action: "replace", old: `${PROTECTED}\n${PLAIN}`, text: "- 한국어로 답한다.", cwd }],
			{ protectRules: PROTECTED_RULES_LINE },
		),
		PROTECTED_ERROR,
	);
	assert.equal(readRules(home, "global", cwd), before);
});

test("protectRules: a multi-line replace that keeps the protected line and edits only the plain line applies", async () => {
	const { home, cwd } = await rulesHome([PROTECTED, PLAIN]);
	const res = await applyBatch(
		home,
		[{ scope: "global", target: "rules:all", action: "replace", old: `${PROTECTED}\n${PLAIN}`, text: `${PROTECTED}\n- 일반 규칙 두 줄.`, cwd }],
		{ protectRules: PROTECTED_RULES_LINE },
	);
	assert.deepEqual(res.files, ["global/rules.md"]);
	const after = readRules(home, "global", cwd);
	assert.match(after, /한국어로 답한다 \(2026-11-09 사용자 지시\)/);
	assert.match(after, /일반 규칙 두 줄\./);
	assert.doesNotMatch(after, /일반 규칙 한 줄\./);
});

test("protectRules: merging two protected lines into one rejects the batch", async () => {
	const { home, cwd } = await rulesHome([PROTECTED, PROTECTED_Q]);
	const before = readRules(home, "global", cwd);
	await assert.rejects(
		applyBatch(
			home,
			[{ scope: "global", target: "rules:all", action: "replace", old: `${PROTECTED}\n${PROTECTED_Q}`, text: PROTECTED, cwd }],
			{ protectRules: PROTECTED_RULES_LINE },
		),
		PROTECTED_ERROR,
	);
	assert.equal(readRules(home, "global", cwd), before);
});

test("protectRules: a plain-line change before a protected remove in one batch rejects both", async () => {
	const { home, cwd } = await rulesHome([PROTECTED, PLAIN]);
	const h0 = head(home);
	const before = readRules(home, "global", cwd);
	await assert.rejects(
		applyBatch(
			home,
			[
				{ scope: "global", target: "rules:all", action: "replace", old: PLAIN, text: "- 일반 규칙 바뀐 줄.", cwd },
				{ scope: "global", target: "rules:all", action: "remove", old: PROTECTED, cwd },
			],
			{ protectRules: PROTECTED_RULES_LINE },
		),
		PROTECTED_ERROR,
	);
	assert.equal(readRules(home, "global", cwd), before);
	assert.equal(head(home), h0);
	assert.equal(status(home), "");
});

test("protectRules: a first request that duplicates the protected line makes the later remove reject", async () => {
	const { home, cwd } = await rulesHome([PROTECTED, PLAIN]);
	const before = readRules(home, "global", cwd);
	const OTHER = "- 다른 일반 줄.";
	// Request 1 turns the plain line into a second copy of the protected line (two protected
	// lines now), request 2 removes one of them together with the plain line that follows.
	await assert.rejects(
		applyBatch(
			home,
			[
				{ scope: "global", target: "rules:all", action: "replace", old: PLAIN, text: `${PROTECTED}\n${OTHER}`, cwd },
				{ scope: "global", target: "rules:all", action: "remove", old: `${PROTECTED}\n${OTHER}`, cwd },
			],
			{ protectRules: PROTECTED_RULES_LINE },
		),
		PROTECTED_ERROR,
	);
	assert.equal(readRules(home, "global", cwd), before);
});

test("protectRules: the marker without a space (사용자지시) and 사용자 결정 are protected too", async () => {
	for (const line of ["- 띄어쓰기 없이 적는다 (2026-10-02 사용자지시).", PROTECTED_Q]) {
		const { home, cwd } = await rulesHome([line]);
		const before = readRules(home, "global", cwd);
		await assert.rejects(
			applyBatch(home, [{ scope: "global", target: "rules:all", action: "remove", old: line, cwd }], {
				protectRules: PROTECTED_RULES_LINE,
			}),
			PROTECTED_ERROR,
			line,
		);
		assert.equal(readRules(home, "global", cwd), before);
	}
});

test("protectRules: add, replace and remove that leave protected lines alone all apply", async () => {
	const { home, cwd } = await rulesHome([PROTECTED, PLAIN]);
	const res = await applyBatch(
		home,
		[
			{ scope: "global", target: "rules:all", action: "add", text: "- 새로 더한 줄.", cwd },
			{ scope: "global", target: "rules:coding", action: "replace", old: "- 새로 더한 줄.", text: "- 바뀐 줄.", cwd },
			{ scope: "global", target: "rules:all", action: "remove", old: PLAIN, cwd },
		],
		{ protectRules: PROTECTED_RULES_LINE },
	);
	assert.deepEqual(res.files, ["global/rules.md"]);
	const after = readRules(home, "global", cwd);
	assert.match(after, /한국어로 답한다 \(2026-11-09 사용자 지시\)/);
	assert.match(after, /- 바뀐 줄\./);
	assert.doesNotMatch(after, /일반 규칙 한 줄\./);
});

test("protectRules: notes targets are never checked", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyBatch(home, [
		{ scope: "global", target: "notes/keep.md", action: "add", text: "설명\n한국어로 답한다 (2026-11-09 사용자 지시).", cwd },
	]);
	await applyBatch(home, [{ scope: "global", target: "notes/keep.md", action: "replace", old: "사용자 지시", text: "사용자 결정", cwd }], {
		protectRules: PROTECTED_RULES_LINE,
	});
	assert.match(readNote(home, "global", cwd, "keep.md"), /사용자 결정/);
	const res = await applyBatch(home, [{ scope: "global", target: "notes/keep.md", action: "remove", old: "사용자 결정", cwd }], {
		protectRules: PROTECTED_RULES_LINE,
	});
	assert.deepEqual(res.files, ["global/notes/keep.md"]);
	assert.equal(fs.existsSync(path.join(home, "global", "notes", "keep.md")), false);
});

test("without protectRules the same protected-line remove applies as today (the lead's memory tool)", async () => {
	const { home, cwd } = await rulesHome([PROTECTED, PLAIN]);
	const res = await applyBatch(home, [{ scope: "global", target: "rules:all", action: "remove", old: PROTECTED, cwd }]);
	assert.deepEqual(res.files, ["global/rules.md"]);
	const after = readRules(home, "global", cwd);
	assert.doesNotMatch(after, /한국어로 답한다/);
	assert.match(after, /일반 규칙 한 줄\./);
});

test("protectRules: the cap error wins over the protected-line error", async () => {
	const { home, cwd } = await rulesHome([PROTECTED, PLAIN]);
	const before = readRules(home, "global", cwd);
	const err = await applyBatch(home, [{ scope: "global", target: "rules:all", action: "replace", old: PROTECTED, text: `- ${"x".repeat(16001)}`, cwd }], {
		protectRules: PROTECTED_RULES_LINE,
	}).then(
		() => null,
		(e) => e,
	);
	assert.ok(err instanceof Error, "the batch must fail");
	assert.match(err.message, /bytes \(cap 16000\)/);
	assert.doesNotMatch(err.message, /refusing to change a protected rules line/);
	assert.equal(readRules(home, "global", cwd), before);
});

test("protectRules: the secret-screen error wins over the protected-line error", async () => {
	const { home, cwd } = await rulesHome([PROTECTED, PLAIN]);
	const before = readRules(home, "global", cwd);
	const err = await applyBatch(home, [{ scope: "global", target: "rules:all", action: "replace", old: PROTECTED, text: "- password=CorrectHorseBatteryStaple", cwd }], {
		protectRules: PROTECTED_RULES_LINE,
	}).then(
		() => null,
		(e) => e,
	);
	assert.ok(err instanceof Error, "the batch must fail");
	assert.match(err.message, /secret screen/);
	assert.doesNotMatch(err.message, /refusing to change a protected rules line/);
	assert.equal(readRules(home, "global", cwd), before);
});
