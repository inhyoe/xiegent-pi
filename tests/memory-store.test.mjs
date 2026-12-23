// Phase 1 memory tests: storage, screen, concurrency, lock, rollback,
// precondition, role selection, and registration. Temp repos only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mock, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { SLOW } from "./slow.mjs";
import { maskMemory, normalizeForScreen, screenMemory } from "../extensions/xiegent-memory/screen.ts";
import {
	acquireLock,
	applyBatch,
	applyWrite,
	createNoteBodyCache,
	ensureRepo,
	listNotes,
	listWikiPages,
	LOCK_WAIT_MS,
	lockPath,
	memoryForRole,
	memoryHome,
	parseRules,
	parseTarget,
	projectId,
	readLock,
	readNote,
	readRules,
	recentCommits,
	reclaimMarkerPath,
	releaseLock,
	rulesTextBytes,
	searchNotes,
	serializeRules,
	tryAcquireLockSync,
} from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const BRIDGE_KEY = Symbol.for("xiegent.memory");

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

function freshHome() {
	const d = tmpDir("xmem-home-");
	process.env.XIEGENT_MEMORY_HOME = d;
	ensureRepo(memoryHome());
	return memoryHome();
}
const freshWork = () => tmpDir("xmem-work-");

test("project id derives from the git top level, else from the cwd", () => {
	const work = freshWork();
	const inner = path.join(work, "inner");
	fs.mkdirSync(inner);
	const bare = projectId(inner);
	assert.match(bare, new RegExp(`^inner-[0-9a-f]{8}$`));
	execFileSync("git", ["init", "-q"], { cwd: work });
	assert.equal(projectId(inner), projectId(work));
	assert.notEqual(projectId(inner), bare);
	const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: inner, encoding: "utf8" }).trim();
	assert.ok(projectId(work).startsWith(`${path.basename(top)}-`));
});

test("ensureRepo pins LF endings so an autocrlf checkout cannot flip file bytes", () => {
	const home = freshHome();
	assert.equal(fs.readFileSync(path.join(home, ".gitattributes"), "utf8"), "* text=auto eol=lf\n**/rules.md merge=union\n");
	const rules = path.join(home, "global", "rules.md");
	const before = fs.readFileSync(rules, "utf8");
	// Re-check out under core.autocrlf=true (the Git for Windows default), as a rollback's
	// reset --hard does: the bytes fileHashes hashes must come back identical, not CRLF.
	fs.rmSync(rules);
	execFileSync("git", ["-c", "core.autocrlf=true", "checkout", "--", "global/rules.md"], { cwd: home, stdio: ["ignore", "pipe", "pipe"] });
	assert.equal(fs.readFileSync(rules, "utf8"), before);
	assert.equal(status(home), "");
});

/** A repo as created before eol=lf, checked out under core.autocrlf=true so its files are CRLF. */
function oldAttrsHome() {
	const home = freshHome();
	fs.writeFileSync(path.join(home, ".gitattributes"), "* text=auto\n");
	git(home, "config", "core.autocrlf", "true");
	git(home, "add", "--", ".gitattributes");
	git(home, "commit", "-qm", "old attrs");
	const rules = path.join(home, "global", "rules.md");
	fs.rmSync(rules);
	execFileSync("git", ["checkout", "--", "global/rules.md"], { cwd: home, stdio: ["ignore", "pipe", "pipe"] });
	assert.ok(fs.readFileSync(rules, "utf8").includes("\r\n"), "precondition: rules checked out as CRLF");
	assert.equal(status(home), "");
	return home;
}
const normalizeCommits = (home) =>
	git(home, "log", "--format=%s")
		.split("\n")
		.filter((s) => s === "memory: normalize line endings").length;
/** Blob bytes with no trimming: the test git() above trims, which would hide a trailing newline. */
const blobAt = (home, spec) =>
	execFileSync("git", ["cat-file", "blob", spec], { cwd: home, encoding: "utf8" });

test("a pre-eol=lf repo migrates once: attributes, one commit, LF bytes stable across reset --hard", async () => {
	const home = oldAttrsHome();
	const cwd = freshWork();
	const rules = path.join(home, "global", "rules.md");
	const before = logCount(home);
	ensureRepo(home);
	assert.equal(fs.readFileSync(path.join(home, ".gitattributes"), "utf8"), "* text=auto eol=lf\n**/rules.md merge=union\n");
	assert.equal(logCount(home), before + 1);
	assert.equal(normalizeCommits(home), 1);
	assert.equal(status(home), "");
	const bytes = fs.readFileSync(rules, "utf8");
	assert.ok(!bytes.includes("\r\n"), "migration re-checks out the tree as LF");
	// A rollback-style reset --hard under the repo's core.autocrlf=true must return identical bytes.
	git(home, "reset", "--hard", "HEAD");
	assert.equal(fs.readFileSync(rules, "utf8"), bytes);
	assert.equal(status(home), "");
	// Idempotent: a second ensureRepo adds nothing, and the first write adds only its own commit.
	ensureRepo(home);
	assert.equal(logCount(home), before + 1);
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "after migration", cwd });
	assert.equal(logCount(home), before + 2);
	assert.equal(normalizeCommits(home), 1);
	const written = fs.readFileSync(rules, "utf8");
	git(home, "reset", "--hard", "HEAD");
	assert.equal(fs.readFileSync(rules, "utf8"), written);
});

test("the eol migration never commits a staged .obsidian/ or .trash/ entry (R1)", async () => {
	const home = oldAttrsHome();
	const cwd = freshWork();
	for (const rel of [".obsidian/workspace.json", ".trash/old.md"]) {
		fs.mkdirSync(path.join(home, path.dirname(rel)), { recursive: true });
		fs.writeFileSync(path.join(home, rel), "{}\n");
		git(home, "add", "-f", "--", rel);
	}
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "beside staged obsidian", cwd });
	assert.equal(git(home, "log", "--format=", "--name-only", "--", ".obsidian", ".trash"), "");
	assert.equal(git(home, "diff", "--cached", "--name-only", "--", ".obsidian", ".trash"), ".obsidian/workspace.json\n.trash/old.md");
});

test("a file edited beside the eol migration survives its failed commit", async () => {
	const home = oldAttrsHome();
	// A tracked file the migration leaves alone (its bytes already normalize to the same blob).
	const other = path.join(home, "global", "notes", "other.md");
	fs.mkdirSync(path.dirname(other), { recursive: true });
	fs.writeFileSync(other, "---\ndescription: other\n---\nother body\n");
	git(home, "add", "--", "global/notes/other.md");
	git(home, "commit", "-qm", "other note");
	const before = fs.readFileSync(other, "utf8");
	const h0 = head(home);
	// The hook stands in for another process: it edits that file while the migration's commit runs, then fails it.
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(hook, "#!/bin/sh\nprintf 'hand edit append\\n' >> global/notes/other.md\nexit 1\n");
	try {
		try {
			fs.chmodSync(hook, 0o755);
		} catch {
			/* Windows: git runs hooks by shebang, the exec bit is not needed */
		}
		ensureRepo(home); // the migration runs, its commit fails, and its rollback must not reach the edit
	} finally {
		fs.rmSync(hook);
	}
	assert.equal(head(home), h0);
	assert.equal(fs.readFileSync(other, "utf8"), `${before}hand edit append\n`);
	// Only the migration's own paths were restored, so the repo is still pre-eol=lf and still dirty.
	assert.equal(fs.readFileSync(path.join(home, ".gitattributes"), "utf8"), "* text=auto\n");
	assert.equal(git(home, "status", "--porcelain", "-uall").includes("global/notes/other.md"), true);
	assert.equal(git(home, "diff", "--cached"), "");
});

test("eol migration turns a mixed CRLF/LF file into pure LF in HEAD and worktree", () => {
	const home = oldAttrsHome();
	// Mixed endings committed as-is before eol=lf: the old attributes left the CRLF lines alone.
	const mixed = path.join(home, "global", "notes", "mixed.md");
	fs.mkdirSync(path.dirname(mixed), { recursive: true });
	const bytes = "one\r\ntwo\nthree\r\n";
	const sha = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: home, input: bytes, encoding: "utf8" }).trim();
	git(home, "update-index", "--add", "--cacheinfo", `100644,${sha},global/notes/mixed.md`);
	git(home, "commit", "-qm", "mixed note");
	fs.writeFileSync(mixed, bytes);
	assert.equal(status(home), "");
	ensureRepo(home); // migrates
	assert.equal(blobAt(home, "HEAD:global/notes/mixed.md"), "one\ntwo\nthree\n");
	assert.equal(fs.readFileSync(mixed, "utf8"), "one\ntwo\nthree\n");
	assert.equal(status(home), "");
});

test("a content change staged during the eol migration is not committed and survives", () => {
	const home = oldAttrsHome();
	const other = path.join(home, "global", "notes", "other.md");
	fs.mkdirSync(path.dirname(other), { recursive: true });
	fs.writeFileSync(other, "---\ndescription: other\n---\nother body\n");
	git(home, "add", "--", "global/notes/other.md");
	git(home, "commit", "-qm", "other note");
	const normalized = blobAt(home, "HEAD:global/notes/other.md");
	// afterStage stands in for another process: it edits the file's content and stages it.
	const edited = `${normalized}hand edit\n`;
	ensureRepo(home, {
		afterStage: () => {
			fs.writeFileSync(other, edited);
			git(home, "add", "--", "global/notes/other.md");
		},
	});
	assert.equal(blobAt(home, "HEAD:global/notes/other.md"), normalized);
	assert.equal(normalizeCommits(home), 1);
	// The edit was neither committed nor discarded: it is still the worktree bytes.
	assert.equal(fs.readFileSync(other, "utf8"), edited);
	// And the migration left the index on HEAD instead of keeping a foreign entry staged.
	assert.equal(git(home, "diff", "--cached", "--name-only"), "");
});

test("a rename staged during the eol migration is neither committed nor half-applied", () => {
	const home = oldAttrsHome();
	const before = path.join(home, "global", "notes", "before.md");
	fs.mkdirSync(path.dirname(before), { recursive: true });
	fs.writeFileSync(before, "---\ndescription: before\n---\nbefore body\n");
	git(home, "add", "--", "global/notes/before.md");
	git(home, "commit", "-qm", "before note");
	const after = path.join(home, "global", "notes", "after.md");
	let moved;
	ensureRepo(home, {
		afterStage: () => {
			git(home, "mv", "global/notes/before.md", "global/notes/after.md");
			moved = fs.readFileSync(after, "utf8");
		},
	});
	// The rename belongs to whoever made it: HEAD keeps before.md and never learns about after.md.
	assert.equal(blobAt(home, "HEAD:global/notes/before.md"), "---\ndescription: before\n---\nbefore body\n");
	assert.throws(() => git(home, "rev-parse", "--verify", "HEAD:global/notes/after.md"), /./);
	assert.equal(normalizeCommits(home), 1);
	// The move survives in the worktree, uncommitted: after.md is there with its bytes.
	assert.equal(fs.readFileSync(after, "utf8"), moved);
	assert.equal(fs.existsSync(before), false);
});

test("eol migration of 500 long-named CRLF notes never puts the path list in argv", SLOW, () => {
	const home = oldAttrsHome();
	const dir = path.join(home, "global", "notes");
	fs.mkdirSync(dir, { recursive: true });
	const names = [];
	for (let i = 0; i < 500; i++) {
		// ~100 characters each: a pathspec list of these is well past the Windows argv limit.
		const name = `${String(i).padStart(3, "0")}-${"n".repeat(90)}.md`;
		names.push(name);
		fs.writeFileSync(path.join(dir, name), `---\r\ndescription: note ${i}\r\n---\r\nbody ${i}\r\n`);
	}
	git(home, "add", "-A"); // one call: the setup must not spawn git 500 times
	git(home, "commit", "-qm", "500 notes");
	assert.equal(status(home), "");
	ensureRepo(home); // migrates; a path list in argv would fail here with ENAMETOOLONG
	assert.equal(normalizeCommits(home), 1);
	assert.equal(git(home, "cat-file", "blob", `HEAD:global/notes/${names[499]}`), `---\ndescription: note 499\n---\nbody 499`);
	assert.ok(!fs.readFileSync(path.join(dir, names[499]), "utf8").includes("\r\n"), "worktree is LF too");
	assert.equal(status(home), "");
});

test("a failed eol migration restores the attributes file and the index, then retries", SLOW, () => {
	const home = oldAttrsHome();
	const other = path.join(home, "global", "notes", "other.md");
	fs.mkdirSync(path.dirname(other), { recursive: true });
	fs.writeFileSync(other, "---\ndescription: other\n---\nother body\n");
	git(home, "add", "--", "global/notes/other.md");
	git(home, "commit", "-qm", "other note");
	const rulesBefore = fs.readFileSync(path.join(home, "global", "rules.md"));
	const otherBefore = fs.readFileSync(other);
	const h0 = head(home);
	// ensureRepo defers on a failed migration (the next write retries), so this call does not throw.
	ensureRepo(home, {
		beforeCommit: () => {
			throw new Error("injected failure before the migration commit");
		},
	});
	assert.equal(fs.readFileSync(path.join(home, ".gitattributes"), "utf8"), "* text=auto\n");
	assert.equal(head(home), h0);
	assert.equal(git(home, "diff", "--cached", "--name-only"), "");
	assert.equal(status(home), "");
	assert.equal(fs.readFileSync(path.join(home, "global", "rules.md")).equals(rulesBefore), true);
	assert.equal(fs.readFileSync(other).equals(otherBefore), true);
	// The eol marker is not left behind: a later call without the hook migrates.
	ensureRepo(home);
	assert.equal(fs.readFileSync(path.join(home, ".gitattributes"), "utf8"), "* text=auto eol=lf\n**/rules.md merge=union\n");
	assert.equal(normalizeCommits(home), 1);
	assert.equal(status(home), "");
});

test("eol migration leaves a binary file byte-identical in HEAD and worktree", () => {
	const home = oldAttrsHome();
	const bin = path.join(home, "global", "notes", "blob.bin");
	fs.mkdirSync(path.dirname(bin), { recursive: true });
	// CRLF plus a NUL byte: git treats this as binary, so no normalization may touch it.
	const bytes = Buffer.from([0x41, 0x0d, 0x0a, 0x00, 0x42, 0x0d, 0x0a, 0xff]);
	fs.writeFileSync(bin, bytes);
	git(home, "add", "--", "global/notes/blob.bin");
	git(home, "commit", "-qm", "binary note");
	assert.equal(status(home), "");
	ensureRepo(home);
	const inHead = execFileSync("git", ["cat-file", "blob", "HEAD:global/notes/blob.bin"], { cwd: home, stdio: ["ignore", "pipe", "pipe"] });
	assert.equal(inHead.equals(bytes), true, "HEAD blob equals the original bytes");
	assert.equal(fs.readFileSync(bin).equals(bytes), true, "worktree bytes untouched");
	assert.equal(status(home), "");
});

test("eol migration defers on a dirty repo and runs on the next clean write", SLOW, async () => {
	const home = oldAttrsHome();
	const cwd = freshWork();
	const rules = path.join(home, "global", "rules.md");
	const before = logCount(home);
	fs.appendFileSync(rules, "- uncommitted\n");
	ensureRepo(home);
	assert.equal(fs.readFileSync(path.join(home, ".gitattributes"), "utf8"), "* text=auto\n");
	assert.equal(logCount(home), before);
	await assert.rejects(
		applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "blocked", cwd }),
		/uncommitted changes/,
	);
	assert.equal(fs.readFileSync(path.join(home, ".gitattributes"), "utf8"), "* text=auto\n");
	assert.equal(logCount(home), before);
	// Once the tree is clean again, the deferred migration runs ahead of the write.
	git(home, "checkout", "--", "global/rules.md");
	assert.equal(status(home), "");
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "deferred", cwd });
	assert.equal(fs.readFileSync(path.join(home, ".gitattributes"), "utf8"), "* text=auto eol=lf\n**/rules.md merge=union\n");
	assert.equal(normalizeCommits(home), 1);
	assert.equal(logCount(home), before + 2);
});

test("rules parse/serialize round-trips; bad targets are rejected", () => {
	const doc = parseRules("---\ndescription: Hi\n---\n## all\n- a\n## coding\n## review\n- r\n");
	assert.deepEqual(doc, { description: "Hi", all: ["a"], coding: [], review: ["r"] });
	assert.deepEqual(parseRules(serializeRules(doc)), doc);
	assert.throws(() => parseTarget("rules:oops"), /bad target/);
	assert.throws(() => parseTarget("notes/../evil.md"), /bad target/);
	assert.throws(() => parseTarget("notes/x.txt"), /bad target/);
});

test("rules add appends; replace/remove need old exactly once", SLOW, async () => {
	const home = freshHome();
	const cwd = freshWork();
	assert.equal(readRules(home, "project", cwd), "");
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "Reply in Korean", cwd });
	assert.match(readRules(home, "global", cwd), /^- Reply in Korean$/m);
	await applyWrite(home, { scope: "global", target: "rules:all", action: "replace", old: "Reply in Korean", text: "Reply in English", cwd });
	assert.match(readRules(home, "global", cwd), /Reply in English/);
	assert.doesNotMatch(readRules(home, "global", cwd), /Reply in Korean/);
	await assert.rejects(
		applyWrite(home, { scope: "global", target: "rules:all", action: "replace", old: "missing", text: "x", cwd }),
		/exactly once/,
	);
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "dup line", cwd });
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "dup line", cwd });
	await assert.rejects(
		applyWrite(home, { scope: "global", target: "rules:all", action: "replace", old: "dup line", text: "x", cwd }),
		/2 times/,
	);
	await applyWrite(home, { scope: "global", target: "rules:all", action: "remove", old: "Reply in English", cwd });
	assert.doesNotMatch(readRules(home, "global", cwd), /Reply in English/);
	await assert.rejects(
		applyWrite(home, { scope: "global", target: "rules:all", action: "remove", old: "missing", cwd }),
		/exactly once/,
	);
});

test("rules are capped at 16,000 UTF-8 bytes per scope, across all sections", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "x".repeat(9000), cwd });
	await assert.rejects(
		applyWrite(home, { scope: "global", target: "rules:coding", action: "add", text: "y".repeat(9000), cwd }),
		/18001 bytes \(cap 16000\)/,
	);
	// The other scope has its own budget.
	await applyWrite(home, { scope: "project", target: "rules:coding", action: "add", text: "z".repeat(9000), cwd });
});

test("rules cap counts UTF-8 bytes at exact Korean and ASCII boundaries", async () => {
	const cwd = freshWork();
	{
		const home = freshHome();
		await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "가".repeat(5333), cwd });
		const raw = readRules(home, "global", cwd);
		assert.equal(parseRules(raw).all[0].length, 5333);
		assert.equal(rulesTextBytes(raw), 15999);
	}
	{
		const home = freshHome();
		await assert.rejects(
			applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "가".repeat(5334), cwd }),
			/16002 bytes \(cap 16000\)/,
		);
	}
	{
		const home = freshHome();
		await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "a".repeat(16000), cwd });
		const raw = readRules(home, "global", cwd);
		assert.equal(parseRules(raw).all[0].length, 16000);
		assert.equal(rulesTextBytes(raw), 16000);
	}
	{
		const home = freshHome();
		await assert.rejects(
			applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "a".repeat(16001), cwd }),
			/16001 bytes \(cap 16000\)/,
		);
	}
});

test("notes add refuses an existing name; search matches description and body", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "project", target: "notes/x.md", action: "add", text: "Fix for flaky test\nUsed the --retry flag.", cwd });
	assert.match(readNote(home, "project", cwd, "x.md"), /description: Fix for flaky test/);
	await assert.rejects(
		applyWrite(home, { scope: "project", target: "notes/x.md", action: "add", text: "Other\ndesc", cwd }),
		/already exists/,
	);
	assert.equal(listNotes(home, "project", cwd).length, 1);
	assert.equal(searchNotes(home, "flaky", cwd).length, 1);
	assert.equal(searchNotes(home, "RETRY", cwd)[0].name, "x.md");
	assert.equal(searchNotes(home, "nothing-here", cwd).length, 0);
	assert.equal(searchNotes(home, "flaky", cwd, ["global"]).length, 0);
	// remove deletes the whole note, and only when `old` occurs exactly once in it.
	await assert.rejects(applyWrite(home, { scope: "project", target: "notes/x.md", action: "remove", cwd }), /needs "old"/);
	await assert.rejects(applyWrite(home, { scope: "project", target: "notes/x.md", action: "remove", old: "not in the note", cwd }), /exactly once/);
	assert.equal(listNotes(home, "project", cwd).length, 1);
	await applyWrite(home, { scope: "project", target: "notes/x.md", action: "remove", old: "--retry flag", cwd });
	assert.equal(listNotes(home, "project", cwd).length, 0);
});

test("screenMemory: normalization, redact shapes, assignments", () => {
	assert.equal(normalizeForScreen("a\u2060b\u00A0c"), "ab c");
	assert.equal(screenMemory("hello world").ok, true);
	assert.equal(screenMemory("token: abc").ok, true);
	assert.equal(screenMemory("password=CorrectHorseBatteryStaple").ok, false);
	assert.equal(screenMemory('"token": "abcd1234efgh"').ok, false);
	assert.equal(screenMemory("api\u2060_key = hunter2!!").ok, false);
	assert.equal(screenMemory("api_key = sk 12abcdefgh").ok, false);
	assert.equal(screenMemory("deploy with AKIAIOSFODNN7EXAMPLE inside").ok, false);
	assert.equal(screenMemory("PASSWORD: hunter22hunter").ok, false);
	assert.equal(screenMemory("the secret: hunter22").ok, false);
	// Every assignment is inspected: a short first one must not hide a later credential.
	assert.equal(screenMemory("token: abc\npassword=CorrectHorseBatteryStaple").ok, false);
});

test("maskMemory masks every credential assignment and redact() shapes, and keeps ordinary text", () => {
	const out = maskMemory("Reply in Korean.\ntoken: abc\npassword=CorrectHorseBatteryStaple\nkey AKIA" + "ABCDEFGHIJKLMNOP");
	assert.equal(out.includes("CorrectHorseBatteryStaple"), false);
	assert.equal(out.includes("AKIA" + "ABCDEFGHIJKLMNOP"), false);
	assert.match(out, /Reply in Korean\.\ntoken: abc\npassword=\[REDACTED:assignment\]/);
});

test("rejected writes change no file and no git state", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const before = readRules(home, "global", cwd);
	const h0 = head(home);
	const bad = [
		"- token: abc\n- password=CorrectHorseBatteryStaple",
		"- password=CorrectHorseBatteryStaple",
		'- "token": "abcd1234efgh"',
		"- api\u2060_key = hunter2!!",
		"- api_key = sk 12abcdefgh",
		"- deploy with AKIAIOSFODNN7EXAMPLE",
	];
	for (const line of bad) {
		await assert.rejects(
			applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: line, cwd }),
			/secret screen/,
			line,
		);
	}
	assert.equal(readRules(home, "global", cwd), before);
	assert.equal(status(home), "");
	assert.equal(head(home), h0);
	await assert.rejects(
		applyWrite(home, { scope: "global", target: "notes/sk-ant-abcdefghij1234567890.md", action: "add", text: "Some note\nbody", cwd }),
		/secret screen/,
	);
	assert.equal(status(home), "");
	assert.equal(head(home), h0);
});

test("concurrent writes both commit without overwriting", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const n0 = logCount(home);
	await Promise.all([
		applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "alpha", cwd }),
		applyWrite(home, { scope: "global", target: "rules:coding", action: "add", text: "beta", cwd }),
	]);
	assert.equal(logCount(home), n0 + 2);
	const all = readRules(home, "global", cwd);
	assert.match(all, /alpha/);
	assert.match(all, /beta/);
});

test("the lock file does not disturb git status", async () => {
	const home = freshHome();
	const lock = await acquireLock(home);
	try {
		assert.equal(status(home), "");
		assert.equal(readLock(home).token, lock.token);
	} finally {
		assert.equal(releaseLock(home, lock.token), true);
	}
	assert.equal(fs.existsSync(lockPath(home)), false);
});

test("the default lock wait is 15000ms", () => {
	assert.equal(LOCK_WAIT_MS, 15_000);
});

test("a foreign live lock is never reclaimed; writes refuse after the lock wait timeout", async () => {
	const home = freshHome();
	const cwd = freshWork();
	fs.writeFileSync(lockPath(home), JSON.stringify({ pid: process.pid, hostname: os.hostname(), token: "foreign" }));
	const t0 = Date.now();
	await assert.rejects(
		applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "x", cwd }, 200),
		/never reclaimed/,
	);
	const elapsed = Date.now() - t0;
	assert.ok(elapsed >= 150, `refused after only ${elapsed}ms`);
	assert.ok(elapsed < 2000, `took too long: ${elapsed}ms`);
	fs.rmSync(lockPath(home));
});

test("W3-b: an empty or truncated lock is never reclaimed; the write is refused and the file kept", async () => {
	for (const body of ["", "{"]) {
		const home = freshHome();
		const cwd = freshWork();
		fs.writeFileSync(lockPath(home), body);
		const t0 = Date.now();
		await assert.rejects(applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "x", cwd }, 200), /the memory store is locked/);
		const elapsed = Date.now() - t0;
		assert.ok(elapsed >= 150, `refused after only ${elapsed}ms`);
		assert.ok(elapsed < 2000, `took too long: ${elapsed}ms`);
		assert.equal(fs.readFileSync(lockPath(home), "utf8"), body);
		fs.rmSync(lockPath(home));
	}
});

test("a lock without a platform names the rm recovery command and is still kept, though its pid is gone", async () => {
	const home = freshHome();
	const cwd = freshWork();
	let pid = 1 << 22;
	for (;;) {
		try {
			process.kill(pid, 0);
			pid++;
		} catch (e) {
			if (e.code === "ESRCH") break;
			pid++;
		}
	}
	fs.writeFileSync(lockPath(home), JSON.stringify({ pid, hostname: os.hostname(), token: "dead" }));
	const t0 = Date.now();
	await assert.rejects(
		applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "x", cwd }, 200),
		(err) => err.message.includes("rm ") && err.message.includes(lockPath(home)),
	);
	const elapsed = Date.now() - t0;
	assert.ok(elapsed >= 150, `refused after only ${elapsed}ms`);
	assert.ok(elapsed < 2000, `took too long: ${elapsed}ms`);
	assert.ok(fs.existsSync(lockPath(home)));
	fs.rmSync(lockPath(home));
});

test("release with a foreign token leaves the lock alone", async () => {
	const home = freshHome();
	fs.writeFileSync(lockPath(home), JSON.stringify({ pid: 1, hostname: "other", token: "theirs" }));
	assert.equal(releaseLock(home, "mine"), false);
	assert.ok(fs.existsSync(lockPath(home)));
	fs.rmSync(lockPath(home));
});

// ---- reclaiming a dead owner's lock (docs/specs/2026-11-24-memory-lock-reclaim-design.md) ----

/** A pid no process holds right now: only ESRCH proves that, so it is searched for, not assumed. */
function deadPid() {
	for (let pid = 1 << 22; ; pid++) {
		try {
			process.kill(pid, 0);
		} catch (e) {
			if (e.code === "ESRCH") return pid;
		}
	}
}

/** Writes a lock in the current format (it carries the platform) owned by a dead pid on this host, unless `fields` says otherwise. */
function writeLock(home, fields) {
	const info = { pid: deadPid(), hostname: os.hostname(), token: "dead-owner", platform: process.platform, ...fields };
	fs.writeFileSync(lockPath(home), JSON.stringify(info));
	return info;
}

const reclaimMarkers = (home) => fs.readdirSync(path.join(home, ".git")).filter((name) => name.includes(".reclaim-"));
const addRule = (home, cwd, text, waitMs) => applyWrite(home, { scope: "global", target: "rules:all", action: "add", text, cwd }, waitMs);

/** The write is refused and the lock file still holds the same token. */
async function assertRefusedAndKept(home, lock, waitMs = 200) {
	await assert.rejects(addRule(home, freshWork(), "x", waitMs), /the memory store is locked/);
	assert.equal(readLock(home)?.token, lock.token, "the lock was removed or replaced");
	assert.deepEqual(reclaimMarkers(home), [], "a reclaim marker was left behind");
	fs.rmSync(lockPath(home));
}

test("S1: a lock whose owner is proven dead is reclaimed and the write lands", async () => {
	const home = freshHome();
	const cwd = freshWork();
	writeLock(home);
	const before = logCount(home);
	await addRule(home, cwd, "written after a reclaim", 200);
	assert.ok(readRules(home, "global", cwd).includes("- written after a reclaim"));
	assert.equal(logCount(home), before + 1);
	assert.equal(fs.existsSync(lockPath(home)), false, "the lock was left behind");
	assert.deepEqual(reclaimMarkers(home), [], "a reclaim marker was left behind");
});

test("S1-t: a dead owner's lock is taken over at once, without waiting out the lock wait", async () => {
	const home = freshHome();
	writeLock(home);
	const t0 = Date.now();
	const lock = await acquireLock(home, 5_000);
	const elapsed = Date.now() - t0;
	assert.equal(releaseLock(home, lock.token), true);
	assert.ok(elapsed < 4500, `took over after ${elapsed}ms: the lock wait ran out first`);
});

test("S3: a live owner's lock in the current format is refused after one wait, not two", async () => {
	const home = freshHome();
	const lock = writeLock(home, { pid: process.pid, token: "live-owner" });
	const t0 = Date.now();
	await assert.rejects(addRule(home, freshWork(), "x", 2000), /never reclaimed/);
	const elapsed = Date.now() - t0;
	assert.ok(elapsed >= 1950, `refused after only ${elapsed}ms`);
	assert.ok(elapsed < 3800, `waited ${elapsed}ms: the wait was extended for a live owner`);
	assert.equal(readLock(home)?.token, lock.token);
	fs.rmSync(lockPath(home));
});

test("S4: a dead pid recorded by another host is not reclaimed", async () => {
	const home = freshHome();
	await assertRefusedAndKept(home, writeLock(home, { hostname: `${os.hostname()}-other` }));
});

test("S5: a dead pid recorded on another platform is not reclaimed", async () => {
	const home = freshHome();
	await assertRefusedAndKept(home, writeLock(home, { platform: process.platform === "win32" ? "linux" : "win32" }));
});

test("S6: a pid that is zero, negative or fractional is not reclaimed", async () => {
	for (const pid of [0, -1, 1.5]) {
		const home = freshHome();
		await assertRefusedAndKept(home, writeLock(home, { pid, token: `pid-${pid}` }));
	}
});

test("S7: a reclaim marker already there keeps the dead lock, and the refusal names the rm command", async () => {
	const home = freshHome();
	const lock = writeLock(home);
	const marker = reclaimMarkerPath(home, lock.token);
	fs.writeFileSync(marker, "");
	const t0 = Date.now();
	await assert.rejects(
		addRule(home, freshWork(), "x", 200),
		(err) => err.message.includes("rm ") && err.message.includes(lockPath(home)),
	);
	const elapsed = Date.now() - t0;
	assert.ok(elapsed >= 150, `refused after only ${elapsed}ms: the lock wait did not run`);
	assert.equal(readLock(home)?.token, lock.token);
	assert.ok(fs.existsSync(marker), "someone else's marker was removed");
	fs.rmSync(marker);
	fs.rmSync(lockPath(home));
});

test("S8: a lock retaken by a live owner while it is being reclaimed is left alone", async () => {
	const home = freshHome();
	const dead = writeLock(home);
	const live = { pid: process.pid, hostname: os.hostname(), token: "live", platform: process.platform };
	const seen = [];
	await assert.rejects(
		acquireLock(home, 0, {
			beforeReclaimCheck: (lockFile) => {
				seen.push(lockFile);
				fs.writeFileSync(lockFile, JSON.stringify(live));
			},
		}),
		/the memory store is locked/,
	);
	assert.deepEqual(seen, [lockPath(home)], "the reclaim was not attempted exactly once");
	assert.equal(readLock(home)?.token, "live", "the live owner's lock was removed");
	assert.equal(fs.existsSync(reclaimMarkerPath(home, dead.token)), false, "the reclaim marker was left behind");
	fs.rmSync(lockPath(home));
});

test("S10: the lock taken after a reclaim records the platform, in the file and in the returned info", async () => {
	const home = freshHome();
	writeLock(home);
	const lock = await acquireLock(home, 0);
	try {
		assert.equal(lock.platform, process.platform);
		assert.deepEqual(readLock(home), lock);
	} finally {
		assert.equal(releaseLock(home, lock.token), true);
	}
	assert.deepEqual(reclaimMarkers(home), []);
});

test("S11: an owner the signal may not reach (EPERM) is not proven dead", async (t) => {
	const pid = process.platform === "win32" ? 4 : 1;
	let code = "none";
	try {
		process.kill(pid, 0);
	} catch (e) {
		code = e.code;
	}
	if (code !== "EPERM") {
		t.skip(`pid ${pid} answers ${code} here, not EPERM`);
		return;
	}
	const home = freshHome();
	await assertRefusedAndKept(home, writeLock(home, { pid, token: "eperm-owner" }));
});

test("S12: the non-blocking lock attempt writes the platform too", () => {
	const home = freshHome();
	const lock = tryAcquireLockSync(home);
	assert.ok(lock, "a free store was not locked");
	try {
		assert.equal(readLock(home)?.platform, process.platform);
		assert.deepEqual(readLock(home), lock);
		assert.equal(tryAcquireLockSync(home), undefined, "a held lock was taken a second time");
	} finally {
		assert.equal(releaseLock(home, lock.token), true);
	}
});

test("a failed commit rolls back worktree, index, and new files", async () => {
	const home = freshHome();
	const cwd = freshWork();
	const h0 = head(home);
	const beforeRules = readRules(home, "global", cwd);
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n");
	fs.chmodSync(hook, 0o755);
	await assert.rejects(
		applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "first line", cwd }),
		/rolled back/,
	);
	assert.equal(head(home), h0);
	assert.equal(git(home, "diff", "--cached"), "");
	assert.equal(readRules(home, "global", cwd), beforeRules);
	assert.equal(status(home), "");
	await assert.rejects(
		applyWrite(home, { scope: "global", target: "notes/gone.md", action: "add", text: "Gone note\nbody", cwd }),
		/rolled back/,
	);
	assert.equal(fs.existsSync(path.join(home, "global", "notes", "gone.md")), false);
	assert.equal(status(home), "");
	fs.rmSync(hook);
	const res = await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "after hook", cwd });
	assert.match(res.commit, /^[0-9a-f]{40}$/);
	assert.match(readRules(home, "global", cwd), /after hook/);
});

test("uncommitted changes are committed first and the write then succeeds, keeping the hand edit", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "clean line", cwd });
	const n1 = logCount(home);
	fs.appendFileSync(path.join(home, "global", "rules.md"), "- hand edit\n");
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "other", cwd });
	assert.equal(logCount(home), n1 + 2); // pending-changes commit, then the write
	assert.equal(git(home, "log", "--format=%s").split("\n")[1], "xiegent-memory: commit pending changes before write");
	assert.match(git(home, "show", "HEAD~1:global/rules.md"), /- hand edit/); // the hand edit itself was committed
	const rules = fs.readFileSync(path.join(home, "global", "rules.md"), "utf8");
	assert.match(rules, /- hand edit/);
	assert.match(rules, /- other/);
	assert.equal(git(home, "status", "--porcelain"), "");
});

test("a write during a merge, or over unmerged paths a merge left behind, is refused before anything is written", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "global", target: "notes/conflict.md", action: "add", text: "Conflict note\nbase line", cwd });
	// A .gitignore without the .trash line: a write that got past the refusal would rewrite it.
	const gitignore = path.join(home, ".gitignore");
	fs.writeFileSync(gitignore, ".obsidian/\n");
	git(home, "commit", "-qam", "drop the trash line");
	const noteFile = path.join(home, "global", "notes", "conflict.md");
	git(home, "checkout", "-q", "-b", "side");
	fs.writeFileSync(noteFile, fs.readFileSync(noteFile, "utf8").replace("base line", "side line"));
	git(home, "commit", "-qam", "side");
	git(home, "checkout", "-q", "main");
	fs.writeFileSync(noteFile, fs.readFileSync(noteFile, "utf8").replace("base line", "main line"));
	git(home, "commit", "-qam", "main");
	assert.throws(() => git(home, "merge", "side")); // conflicts on global/notes/conflict.md
	const h0 = head(home);
	const assertRefused = async () => {
		await assert.rejects(
			applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "during merge", cwd }),
			/uncommitted changes:\nUU global\/notes\/conflict\.md\n/,
		);
		assert.equal(head(home), h0);
		assert.equal(fs.readFileSync(gitignore, "utf8"), ".obsidian/\n");
		assert.doesNotMatch(readRules(home, "global", cwd), /during merge/);
	};
	await assertRefused();
	// Unmerged paths left without MERGE_HEAD (as a conflicted stash pop leaves them) still refuse.
	fs.rmSync(path.join(home, ".git", "MERGE_HEAD"));
	assert.notEqual(git(home, "ls-files", "-u"), "");
	await assertRefused();
	// Resolved: the write lands, after the pending-changes commit that puts the .trash line back.
	git(home, "checkout", "-q", "HEAD", "--", "global/notes/conflict.md");
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "after the merge", cwd });
	assert.match(readRules(home, "global", cwd), /- after the merge/);
	assert.match(fs.readFileSync(gitignore, "utf8"), /^\.trash\/$/m);
	assert.equal(status(home), "");
});

test("memoryForRole selects sections per role", () => {
	const sections = { all: ["a"], coding: ["c"], review: ["r"] };
	for (const role of ["backend", "frontend", "designer", "devops", "quick", "BACKEND"]) {
		const b = memoryForRole(role, sections);
		assert.match(b, /^<memory>\n/);
		assert.match(b, /- c/);
		assert.doesNotMatch(b, /- a/);
		assert.doesNotMatch(b, /- r/);
	}
	const rv = memoryForRole("reviewer", sections);
	assert.match(rv, /- r/);
	assert.doesNotMatch(rv, /- a/);
	assert.doesNotMatch(rv, /- c/);
	assert.equal(memoryForRole("explore", sections), "");
	assert.equal(memoryForRole("librarian", sections), "");
	assert.equal(memoryForRole("backend", { all: [], coding: [], review: [] }), "");
	assert.equal(memoryForRole("backend", { all: ["a"], coding: [], review: [] }), "");
});

test("without the bridge, readers fall back to an empty string", () => {
	const saved = globalThis[BRIDGE_KEY];
	delete globalThis[BRIDGE_KEY];
	try {
		const forRole = globalThis[BRIDGE_KEY]?.forRole ?? (() => "");
		assert.equal(forRole("backend"), "");
	} finally {
		if (saved !== undefined) globalThis[BRIDGE_KEY] = saved;
	}
});

test("registration: depth>=1 silent, disabled bridges '', enabled registers", async () => {
	// index.ts imports bare specifiers, so stage a copy with stub node_modules.
	const tmp = tmpDir("xmem-ext-");
	fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
	const agentPkg = path.join(tmp, "node_modules", "@earendil-works", "pi-coding-agent");
	fs.mkdirSync(agentPkg, { recursive: true });
	fs.writeFileSync(
		path.join(agentPkg, "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.0.0", type: "module", main: "index.js" }),
	);
	fs.writeFileSync(
		path.join(agentPkg, "index.js"),
		"import os from 'node:os';\nimport path from 'node:path';\nexport function getAgentDir() { return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'); }\n",
	);
	const tb = path.join(tmp, "node_modules", "typebox");
	fs.mkdirSync(tb, { recursive: true });
	fs.writeFileSync(path.join(tb, "package.json"), JSON.stringify({ name: "typebox", version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(tb, "index.js"), "export const Type = new Proxy({}, { get: (_t, p) => (...a) => ({ kind: p, args: a }) });\n");
	const mod = await import(pathToFileURL(path.join(tmp, "extensions", "xiegent-memory", "index.ts")).href);

	const fakePi = () => {
		const calls = { on: [], tools: [], commands: [], handlers: {} };
		const pi = {
			on: (e, h) => {
				calls.on.push(e);
				calls.handlers[e] = h;
				return () => {};
			},
			registerTool: (t) => calls.tools.push(t.name),
			registerCommand: (n) => calls.commands.push(n),
			sendMessage: () => {},
			sendUserMessage: () => {},
		};
		return { calls, pi };
	};

	const savedBridge = globalThis[BRIDGE_KEY];
	const oldDepth = process.env.PI_TASK_DEPTH;
	const oldAgent = process.env.PI_CODING_AGENT_DIR;
	const oldMem = process.env.XIEGENT_MEMORY_HOME;
	const oldCwd = process.cwd();
	try {
		delete globalThis[BRIDGE_KEY];
		process.env.PI_TASK_DEPTH = "1";
		let f = fakePi();
		mod.default(f.pi);
		assert.deepEqual({ on: f.calls.on, tools: f.calls.tools, commands: f.calls.commands }, { on: [], tools: [], commands: [] });
		assert.equal(globalThis[BRIDGE_KEY], undefined);

		process.env.PI_TASK_DEPTH = "0";
		const agentDir = tmpDir("xmem-agent-");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: false }));
		f = fakePi();
		mod.default(f.pi);
		assert.deepEqual([f.calls.on.length, f.calls.tools.length, f.calls.commands.length], [0, 0, 0]);
		assert.equal(globalThis[BRIDGE_KEY].forRole("backend"), "");
		assert.equal(globalThis[BRIDGE_KEY].forRole("reviewer"), "");

		fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));
		const memHome = tmpDir("xmem-idx-");
		process.env.XIEGENT_MEMORY_HOME = memHome;
		const work = tmpDir("xmem-idxwork-");
		await applyWrite(memHome, { scope: "global", target: "rules:all", action: "add", text: "Global line", cwd: work });
		await applyWrite(memHome, { scope: "project", target: "rules:coding", action: "add", text: "Code line", cwd: work });
		await applyWrite(memHome, { scope: "project", target: "rules:review", action: "add", text: "Review line", cwd: work });
		f = fakePi();
		mod.default(f.pi);
		assert.deepEqual(f.calls.tools, ["memory", "session_search"]);
		assert.ok(f.calls.commands.includes("remember") && f.calls.commands.includes("memory"));
		assert.ok(f.calls.on.includes("before_agent_start") && f.calls.on.includes("session_compact"));

		process.chdir(work); // forRole builds lazily for the process cwd, as in production
		const bridge = globalThis[BRIDGE_KEY];
		assert.match(bridge.forRole("backend"), /Code line/);
		assert.doesNotMatch(bridge.forRole("backend"), /Review line/);
		assert.match(bridge.forRole("reviewer"), /Review line/);
		assert.doesNotMatch(bridge.forRole("reviewer"), /Code line/);
		assert.equal(bridge.forRole("explore"), "");

		const before = f.calls.handlers.before_agent_start;
		const e1 = { systemPromptOptions: { sections: {} } };
		before(e1, { cwd: work });
		const first = e1.systemPromptOptions.sections.memory;
		assert.match(first, /Global line/);
		assert.match(first, /Code line/);
		const e2 = { systemPromptOptions: { sections: {} } };
		before(e2, { cwd: work });
		assert.equal(e2.systemPromptOptions.sections.memory, first);
		await applyWrite(memHome, { scope: "global", target: "rules:all", action: "add", text: "Another line", cwd: work });
		const e3 = { systemPromptOptions: { sections: {} } };
		before(e3, { cwd: work });
		assert.equal(e3.systemPromptOptions.sections.memory, first); // cache holds after writes
		f.calls.handlers.session_compact({});
		const e4 = { systemPromptOptions: { sections: {} } };
		before(e4, { cwd: work });
		assert.match(e4.systemPromptOptions.sections.memory, /Another line/); // rebuilt after compact
		assert.ok(recentCommits(memHome, 5).length >= 5);

		// A resumed session in another project: children get that session's project rules, not process.cwd()'s.
		const workB = tmpDir("xmem-idxworkB-");
		await applyWrite(memHome, { scope: "project", target: "rules:coding", action: "add", text: "B_ONLY", cwd: workB });
		f.calls.handlers.session_start({ reason: "resume" }, { cwd: workB });
		assert.match(bridge.forRole("backend"), /B_ONLY/);
		assert.doesNotMatch(bridge.forRole("backend"), /Code line/);
		const e5 = { systemPromptOptions: { sections: {} } };
		before(e5, { cwd: workB });
		assert.match(e5.systemPromptOptions.sections.memory, /B_ONLY/);
	} finally {
		process.chdir(oldCwd);
		if (oldDepth === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = oldDepth;
		if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgent;
		if (oldMem === undefined) delete process.env.XIEGENT_MEMORY_HOME;
		else process.env.XIEGENT_MEMORY_HOME = oldMem;
		delete globalThis[BRIDGE_KEY];
		if (savedBridge !== undefined) globalThis[BRIDGE_KEY] = savedBridge;
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("rules remove deletes the whole line that old touches, and only item lines", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "Reply in Korean\nKeep answers short", cwd });
	await applyWrite(home, { scope: "global", target: "rules:all", action: "remove", old: "Korean", cwd });
	const after = readRules(home, "global", cwd);
	assert.doesNotMatch(after, /Reply in/);
	assert.match(after, /- Keep answers short/);
	assert.match(after, /## all\n- Keep answers short\n## coding/);
	await assert.rejects(applyWrite(home, { scope: "global", target: "rules:all", action: "remove", old: "## coding", cwd }), /item lines/);
});

test("archive refuses a note that trips the secret screen and leaves it in place", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "global", target: "notes/leaky.md", action: "add", text: "Deploy notes\nplain body for now", cwd });
	// A secret-shaped line lands in the note outside the screened writes (older data, hand edit), then gets committed.
	const rel = path.join(home, "global", "notes", "leaky.md");
	fs.appendFileSync(rel, "password=CorrectHorseBatteryStaple\n");
	git(home, "add", "--", "global/notes/leaky.md");
	git(home, "commit", "-qm", "plant secret note");
	const h1 = head(home);
	const n1 = logCount(home);
	await assert.rejects(
		applyBatch(home, [{ scope: "global", target: "notes/leaky.md", action: "archive", cwd }], { message: "tidy: 1 changes" }),
		/secret screen/,
	);
	assert.equal(fs.existsSync(rel), true);
	assert.equal(fs.existsSync(path.join(home, "global", "notes", "archive", "leaky.md")), false);
	assert.match(fs.readFileSync(rel, "utf8"), /password=CorrectHorseBatteryStaple/);
	assert.equal(head(home), h1);
	assert.equal(logCount(home), n1);
	assert.equal(status(home), "");
	// A clean note still archives fine.
	await applyWrite(home, { scope: "global", target: "notes/clean.md", action: "add", text: "Clean note\nordinary body", cwd });
	const res = await applyBatch(home, [{ scope: "global", target: "notes/clean.md", action: "archive", cwd }], {
		message: "tidy: 1 changes",
	});
	assert.match(res.commit, /^[0-9a-f]{40}$/);
	assert.equal(fs.existsSync(path.join(home, "global", "notes", "clean.md")), false);
	assert.equal(fs.existsSync(path.join(home, "global", "notes", "archive", "clean.md")), true);
});

test("same-batch replace then archive stores the replaced final bytes", async () => {
	// Port of /tmp/repro-review.test.mjs repro1: a secret-shaped line lands
	// outside the screened writes, then one batch replaces it with clean text
	// and archives. The archive must hold the replaced bytes, not the secret.
	const home = freshHome();
	const cwd = freshWork();
	ensureRepo(home);
	const noteDir = path.join(home, "global", "notes");
	fs.mkdirSync(noteDir, { recursive: true });
	const secret = "password=hunter2hunter2";
	fs.writeFileSync(path.join(noteDir, "planted.md"), `---\ndescription: planted note\n---\nbody ${secret} tail\n`);
	git(home, "add", "-A");
	git(home, "commit", "-qm", "plant");
	await applyBatch(home, [
		{ scope: "global", target: "notes/planted.md", action: "replace", old: secret, text: "clean", cwd },
		{ scope: "global", target: "notes/planted.md", action: "archive", cwd },
	]);
	const archived = fs.readFileSync(path.join(noteDir, "archive", "planted.md"), "utf8");
	assert.match(archived, /clean/);
	assert.doesNotMatch(archived, /hunter2hunter2/);
	assert.equal(fs.existsSync(path.join(noteDir, "planted.md")), false);
});

test("same-batch replace introducing a secret then archive is refused", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "global", target: "notes/ok.md", action: "add", text: "Clean note\nordinary body", cwd });
	const h1 = head(home);
	await assert.rejects(
		applyBatch(home, [
			{ scope: "global", target: "notes/ok.md", action: "replace", old: "ordinary body", text: "body password=CorrectHorseBatteryStaple tail", cwd },
			{ scope: "global", target: "notes/ok.md", action: "archive", cwd },
		]),
		/secret screen/,
	);
	// Whole batch or nothing: the note is still in place and unarchived.
	assert.equal(fs.existsSync(path.join(home, "global", "notes", "ok.md")), true);
	assert.equal(fs.existsSync(path.join(home, "global", "notes", "archive", "ok.md")), false);
	assert.equal(head(home), h1);
	assert.equal(status(home), "");
});

test("note body cache: same path returns same content", () => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "notecache-"));
	const f = path.join(d, "a.md");
	fs.writeFileSync(f, "hello");
	const c = createNoteBodyCache();
	assert.equal(c.get(f), "hello");
	assert.equal(c.get(f), "hello");
});

test("note body cache: changed mtime returns new content", () => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "notecache-"));
	const f = path.join(d, "a.md");
	fs.writeFileSync(f, "one");
	const c = createNoteBodyCache();
	assert.equal(c.get(f), "one");
	fs.writeFileSync(f, "two");
	const t = new Date(Date.now() + 60000);
	fs.utimesSync(f, t, t);
	assert.equal(c.get(f), "two");
});

test("note body cache: missing file throws", () => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "notecache-"));
	const c = createNoteBodyCache();
	assert.throws(() => c.get(path.join(d, "none.md")));
});

test("a module copy loaded by /reload serves the wiki pages the first copy read, without opening them again", async () => {
	const home = tmpDir("xmem-wiki-reload-");
	const topics = path.join(home, "global", "wiki", "topics");
	fs.mkdirSync(topics, { recursive: true });
	fs.writeFileSync(path.join(topics, "alpha.md"), "alpha body");
	fs.writeFileSync(path.join(topics, "beta.md"), "beta body");
	await sleep(2300); // a page is kept only once its last change is 2 s old (RACY_MS)
	const opensUnder = (fn) => {
		const opened = [];
		const real = fs.openSync;
		const spy = mock.method(fs, "openSync", (p, ...rest) => {
			if (String(p).startsWith(home)) opened.push(path.basename(String(p)));
			return real(p, ...rest);
		});
		try {
			syncBuiltinESMExports();
			fn();
		} finally {
			spy.mock.restore();
			syncBuiltinESMExports();
		}
		return opened.sort();
	};
	let first;
	assert.deepEqual(opensUnder(() => (first = listWikiPages(home, "global", home))), ["alpha.md", "beta.md"]);
	const copy = await import(`../extensions/xiegent-memory/store.ts?reload=${Date.now()}`);
	let second;
	assert.deepEqual(opensUnder(() => (second = copy.listWikiPages(home, "global", home))), []);
	assert.deepEqual(
		second.map((p) => `${p.slug}=${p.body}=${p.sha256}`),
		first.map((p) => `${p.slug}=${p.body}=${p.sha256}`),
	);
});
