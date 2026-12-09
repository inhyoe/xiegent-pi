// Renamed-repo copy (extensions/xiegent-memory/store.ts, mergeLegacyProjectByName with copyFromRenamed,
// and scripts/memory-copy-renamed.mjs): a repo published under a new name (xiegent -> xiegent-pi) gets a
// new memory identity. The copy brings the old project's rules.md and notes/ into the new project in ONE
// commit under the store lock, overwrites nothing, and leaves the old dir exactly as it was (the old
// checkouts still read it). Spec: docs/specs/2026-11-29-agy-pi-split.md D12, to-do 20.
// Every case runs the real store against real temp git repos and a temp memory home passed by argument;
// the live memory store is never touched.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { getPortableEnvState } from "../extensions/shared/portable-env.ts";
import {
	ensureRepo,
	lockPath,
	mergeLegacyProjectByName,
	parseRules,
	projectId,
	readRules,
	releaseLock,
	serializeRules,
	SCOPE_CAP,
	tryAcquireLockSync,
} from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OLD = "xiegent-8fdbce76";
const COPY = { copyFromRenamed: "xiegent" };
const NEW_REMOTE = "https://github.com/inhyoe/xiegent-pi.git";

function git(dir, ...args) {
	return execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
		{ cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

/** A temp code repo (origin never contacted), one commit, realpath'd. `remote` null: no origin. */
function initRepo(remote = NEW_REMOTE) {
	const dir = path.join(tmpDir("xmem-copy-repo-"), "xiegent-pi");
	fs.mkdirSync(dir);
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
	if (remote) git(dir, "remote", "add", "origin", remote);
	fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
	git(dir, "add", "--", "README.md");
	git(dir, "commit", "-qm", "init");
	return fs.realpathSync(dir);
}

function freshStore() {
	const home = tmpDir("xmem-copy-home-");
	ensureRepo(home);
	fs.mkdirSync(path.join(home, "projects"), { recursive: true });
	return home;
}

const RULES = serializeRules({
	description: "xiegent project rules",
	all: ["old all rule"],
	coding: ["old coding rule"],
	review: ["old review rule"],
});

/** The old repo's project dir as the live store holds it: rules, notes, an archived note, meta.json, a worklog. */
function seedOld(home, name = OLD, { rules = RULES, meta = { remote: "github.com/inhyoe/xiegent" } } = {}) {
	const dir = path.join(home, "projects", name);
	fs.mkdirSync(path.join(dir, "notes", "archive"), { recursive: true });
	fs.mkdirSync(path.join(dir, "worklog"), { recursive: true });
	if (rules !== null) fs.writeFileSync(path.join(dir, "rules.md"), rules);
	fs.writeFileSync(path.join(dir, "notes", "a.md"), "---\ndescription: note a\n---\nbody a\n");
	fs.writeFileSync(path.join(dir, "notes", "b.md"), "---\ndescription: note b\n---\nbody b\n");
	fs.writeFileSync(path.join(dir, "notes", "archive", "old.md"), "---\ndescription: archived\n---\nold body\n");
	fs.writeFileSync(path.join(dir, "worklog", "2026-11.md"), "## 2026-11-29\n- did things\n");
	if (meta) fs.writeFileSync(path.join(dir, "meta.json"), `${JSON.stringify({ ...meta, commonDir: null, created: "2026-11-06T06:06:08.337Z" }, null, 2)}\n`);
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "seed old project");
	return dir;
}

/** Every file under dir (relative, forward slashes) with its bytes as hex: a byte-exact snapshot. */
function snapshot(dir) {
	const out = {};
	const walk = (d) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const abs = path.join(d, e.name);
			if (e.isDirectory()) walk(abs);
			else out[path.relative(dir, abs).split(path.sep).join("/")] = fs.readFileSync(abs).toString("hex");
		}
	};
	walk(dir);
	return out;
}

const head = (home) => git(home, "rev-parse", "HEAD");
// Not through git(): its trim() would eat the leading status column of the first line.
const porcelain = (home) =>
	execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: home, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
		.split("\n")
		.filter(Boolean);
const changedIn = (home, rev) => git(home, "diff-tree", "--no-commit-id", "--name-only", "-r", rev).split("\n").filter(Boolean).sort();

/** Asserts the store did not change at all: same HEAD, clean tree, lock released. */
function assertUnchanged(home, headBefore, label) {
	assert.equal(head(home), headBefore, `${label}: committed`);
	assert.deepEqual(porcelain(home), [], `${label}: left changes`);
	assert.equal(fs.existsSync(lockPath(home)), false, `${label}: kept the lock`);
}

/** Creates a symlink, or returns false where the OS refuses (Windows without the privilege). */
function trySymlink(target, link, type) {
	try {
		fs.symlinkSync(target, link, type);
		return true;
	} catch {
		return false;
	}
}

test("main path: rules and notes are copied in one marked commit, meta names the new remote, the old dir is byte-for-byte untouched", async () => {
	const home = freshStore();
	const repo = initRepo();
	const oldDir = seedOld(home);
	const before = snapshot(oldDir);
	const headBefore = head(home);

	const res = await mergeLegacyProjectByName(home, repo, OLD, { ...COPY, marker: "[xiegent-split-2026-11-29]" });

	const id = projectId(repo);
	assert.match(id, /^xiegent-pi-[0-9a-f]{8}$/);
	assert.deepEqual(res, { merged: OLD, into: id, commit: head(home), mode: "copy" });
	// Exactly one commit, marked, holding only the new project's files.
	assert.equal(git(home, "rev-list", "--count", `${headBefore}..HEAD`), "1");
	assert.equal(git(home, "log", "-1", "--format=%s"), `[xiegent-split-2026-11-29] xiegent-memory: copy project memory from ${OLD} into ${id} (renamed repo; source kept)`);
	assert.deepEqual(changedIn(home, "HEAD"), [
		`projects/${id}/meta.json`,
		`projects/${id}/notes/a.md`,
		`projects/${id}/notes/archive/old.md`,
		`projects/${id}/notes/b.md`,
		`projects/${id}/rules.md`,
	]);
	// The rules reach the new project through the normal read path.
	const doc = parseRules(readRules(home, "project", repo));
	assert.deepEqual([doc.all, doc.coding, doc.review], [["old all rule"], ["old coding rule"], ["old review rule"]]);
	// Notes are copied byte for byte; the worklog (history of the old repo) is not.
	const newDir = path.join(home, "projects", id);
	for (const rel of ["notes/a.md", "notes/b.md", "notes/archive/old.md"]) {
		assert.equal(fs.readFileSync(path.join(newDir, rel), "utf8"), fs.readFileSync(path.join(oldDir, rel), "utf8"), rel);
	}
	assert.equal(fs.existsSync(path.join(newDir, "worklog")), false);
	assert.equal(JSON.parse(fs.readFileSync(path.join(newDir, "meta.json"), "utf8")).remote, "github.com/inhyoe/xiegent-pi");
	// The source: same bytes on disk, still tracked in HEAD, nothing moved to _merged.
	assert.deepEqual(snapshot(oldDir), before);
	assert.equal(git(home, "ls-tree", "-r", "--name-only", "HEAD", "--", `projects/${OLD}`).split("\n").length, Object.keys(before).length);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged")), false);
	assert.deepEqual(porcelain(home), []);
	assert.equal(fs.existsSync(lockPath(home)), false);
});

test("without a marker the commit message has none; with one, a plain merge carries it too", async () => {
	const home = freshStore();
	const repo = initRepo();
	seedOld(home);
	await mergeLegacyProjectByName(home, repo, OLD, COPY);
	assert.match(git(home, "log", "-1", "--format=%s"), /^xiegent-memory: copy project memory from /);

	// The marker is a general option: the same-repo merge (no copyFromRenamed) puts it in front as well.
	const legacy = `${projectId(repo).replace(/-[0-9a-f]{8}$/, "")}-12345678`;
	fs.mkdirSync(path.join(home, "projects", legacy, "notes"), { recursive: true });
	fs.writeFileSync(path.join(home, "projects", legacy, "notes", "m.md"), "---\ndescription: m\n---\nm\n");
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "same-repo legacy");
	const res = await mergeLegacyProjectByName(home, repo, legacy, { marker: "[t-1]" });
	assert.equal(res.mode, "merge");
	assert.match(git(home, "log", "-1", "--format=%s"), /^\[t-1\] xiegent-memory: merge legacy project memory into /);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", legacy)), true, "a merge still moves its dir");
});

test("nothing is overwritten: a second copy, an existing rules.md, or a same-named note refuses and changes nothing", async () => {
	// A second run: this project now has rules.md and the notes.
	{
		const home = freshStore();
		const repo = initRepo();
		seedOld(home);
		await mergeLegacyProjectByName(home, repo, OLD, COPY);
		const headAfterFirst = head(home);
		await assert.rejects(() => mergeLegacyProjectByName(home, repo, OLD, COPY), /refusing to copy .*already has rules\.md, notes\/a\.md, notes\/b\.md, notes\/archive\/old\.md; nothing is overwritten/);
		assertUnchanged(home, headAfterFirst, "second run");
	}
	// The new project already has its own rules.md: kept as is.
	{
		const home = freshStore();
		const repo = initRepo();
		seedOld(home);
		const own = path.join(home, "projects", projectId(repo));
		fs.mkdirSync(own, { recursive: true });
		const ownRules = serializeRules({ description: "own", all: ["own rule"], coding: [], review: [] });
		fs.writeFileSync(path.join(own, "rules.md"), ownRules);
		git(home, "add", "-A", "--", "projects");
		git(home, "commit", "-qm", "own rules");
		const headBefore = head(home);
		await assert.rejects(() => mergeLegacyProjectByName(home, repo, OLD, COPY), /already has rules\.md; nothing is overwritten/);
		assertUnchanged(home, headBefore, "own rules.md");
		assert.equal(fs.readFileSync(path.join(own, "rules.md"), "utf8"), ownRules);
	}
	// A note of the same name, in any case (one file on Windows and macOS).
	{
		const home = freshStore();
		const repo = initRepo();
		seedOld(home);
		const own = path.join(home, "projects", projectId(repo), "notes");
		fs.mkdirSync(own, { recursive: true });
		fs.writeFileSync(path.join(own, "A.md"), "---\ndescription: own\n---\nown\n");
		git(home, "add", "-A", "--", "projects");
		git(home, "commit", "-qm", "own note");
		const headBefore = head(home);
		await assert.rejects(() => mergeLegacyProjectByName(home, repo, OLD, COPY), /already has notes\/a\.md; nothing is overwritten/);
		assertUnchanged(home, headBefore, "same-named note");
	}
});

// Text the rules parser does not keep: a title, an intro line, a section of another name, a wrapped line.
const ODD_RULES = "---\ndescription: odd\n---\n# Title\nintro line\n## all\n- kept rule\n  wrapped continuation\n## Custom section\n- keep me\n";

test("rules.md is copied byte for byte, including text the rules parser would drop", async () => {
	const home = freshStore();
	const repo = initRepo();
	const oldDir = seedOld(home, OLD, { rules: ODD_RULES });

	await mergeLegacyProjectByName(home, repo, OLD, COPY);

	assert.equal(fs.readFileSync(path.join(home, "projects", projectId(repo), "rules.md"), "utf8"), ODD_RULES);
	assert.equal(fs.readFileSync(path.join(oldDir, "rules.md"), "utf8"), ODD_RULES);
});

test("a source with notes but no rules.md never touches this project's own rules.md", async () => {
	const home = freshStore();
	const repo = initRepo();
	seedOld(home, OLD, { rules: null });
	const own = path.join(home, "projects", projectId(repo));
	fs.mkdirSync(own, { recursive: true });
	fs.writeFileSync(path.join(own, "rules.md"), ODD_RULES);
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "own odd rules");

	await mergeLegacyProjectByName(home, repo, OLD, COPY);

	assert.equal(fs.readFileSync(path.join(own, "rules.md"), "utf8"), ODD_RULES, "own rules.md unchanged, byte for byte");
	assert.deepEqual(changedIn(home, "HEAD"), [
		`projects/${projectId(repo)}/meta.json`,
		`projects/${projectId(repo)}/notes/a.md`,
		`projects/${projectId(repo)}/notes/archive/old.md`,
		`projects/${projectId(repo)}/notes/b.md`,
	]);
});

test("notes of other names already in the new project stay, and the copy adds beside them", async () => {
	const home = freshStore();
	const repo = initRepo();
	seedOld(home);
	const own = path.join(home, "projects", projectId(repo), "notes");
	fs.mkdirSync(own, { recursive: true });
	fs.writeFileSync(path.join(own, "own.md"), "---\ndescription: own\n---\nown\n");
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "own note");

	await mergeLegacyProjectByName(home, repo, OLD, COPY);

	assert.deepEqual(fs.readdirSync(own).sort(), ["a.md", "archive", "b.md", "own.md"]);
	assert.equal(fs.readFileSync(path.join(own, "own.md"), "utf8"), "---\ndescription: own\n---\nown\n");
});

test("uncommitted overlay edits stay uncommitted and out of the copy commit", async () => {
	const home = freshStore();
	const repo = initRepo();
	seedOld(home);
	// The live store keeps a personal overlay whose files are often dirty: never part of a memory commit.
	fs.mkdirSync(path.join(home, "overlay", "config"), { recursive: true });
	fs.writeFileSync(path.join(home, "overlay", "config", "x.json"), "{}\n");
	git(home, "add", "--", "overlay");
	git(home, "commit", "-qm", "overlay");
	fs.writeFileSync(path.join(home, "overlay", "config", "x.json"), '{"dirty":true}\n');

	await mergeLegacyProjectByName(home, repo, OLD, COPY);

	assert.equal(changedIn(home, "HEAD").some((p) => p.startsWith("overlay/")), false);
	assert.deepEqual(porcelain(home), [" M overlay/config/x.json"]);
});

test("refusals change nothing: names, the old-name option, the marker, the source, the checkout", async () => {
	const home = freshStore();
	const repo = initRepo();
	const oldDir = seedOld(home);
	const id = projectId(repo);
	// A same-remote dir under the old name, a plain file and an empty project with old-name-like names.
	seedOld(home, "xiegent-12345678", { meta: { remote: "github.com/inhyoe/xiegent-pi" } });
	fs.writeFileSync(path.join(home, "projects", "xiegent-aaaaaaaa"), "not a dir\n");
	fs.mkdirSync(path.join(home, "projects", "xiegent-bbbbbbbb", "notes"), { recursive: true });
	fs.writeFileSync(path.join(home, "projects", "xiegent-bbbbbbbb", "meta.json"), '{"remote":"github.com/inhyoe/xiegent"}\n');
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "refusal fixtures");
	const before = snapshot(path.join(home, "projects"));
	const headBefore = head(home);

	const badName = /must be a xiegent-<sha8> project dir directly under projects\//;
	const cases = [
		["", COPY, badName],
		["   ", COPY, badName],
		["xiegent", COPY, badName],
		["xiegent-8fdbce7", COPY, badName],
		["xiegent-8FDBCE76", COPY, badName],
		[`../projects/${OLD}`, COPY, badName],
		[`projects/${OLD}`, COPY, badName],
		[`x\\${OLD}`, COPY, badName],
		["xie..gent-8fdbce76", COPY, badName],
		[`xie\ngent-8fdbce76`, COPY, badName],
		[`xie\u0000gent-8fdbce76`, COPY, badName],
		[`xie\u007Fgent-8fdbce76`, COPY, badName],
		[".xiegent-8fdbce76", COPY, badName],
		["_merged", COPY, badName],
		// The dir's slug must be the old name the caller gave.
		["other-8fdbce76", COPY, badName],
		[OLD, { copyFromRenamed: "other" }, /must be a other-<sha8> project dir/],
		// The old name itself: this project's own name is a merge, and it must stay a plain name.
		[`xiegent-pi-12345678`, { copyFromRenamed: "xiegent-pi" }, /the old repo name is this project's own name \(xiegent-pi\); use \/memory-merge/],
		[id, { copyFromRenamed: "xiegent-pi" }, /this project's own name/],
		[OLD, { copyFromRenamed: "" }, /the old repo name "" is not a plain name/],
		[OLD, { copyFromRenamed: "../xiegent" }, /is not a plain name/],
		[OLD, { copyFromRenamed: "xie/gent" }, /is not a plain name/],
		[OLD, { copyFromRenamed: ".." }, /is not a plain name/],
		// A bad marker is refused before anything else.
		[OLD, { ...COPY, marker: "xiegent-split" }, /the marker "xiegent-split" must look like \[tag\]/],
		[OLD, { ...COPY, marker: "[a]\nInjected: line" }, /must look like \[tag\]/],
		[OLD, { ...COPY, marker: "[a b]" }, /must look like \[tag\]/],
		[OLD, { ...COPY, marker: `[${"x".repeat(61)}]` }, /must look like \[tag\]/],
		// The source.
		["xiegent-12345678", COPY, /meta\.json names this same remote; use \/memory-merge/],
		["xiegent-00000000", COPY, /no such project dir under projects\//],
		["xiegent-aaaaaaaa", COPY, /not a plain directory/],
		["xiegent-bbbbbbbb", COPY, /no rules\.md and no notes to copy/],
	];
	for (const [name, opts, why] of cases) {
		const label = `${JSON.stringify(name)} ${JSON.stringify(opts)}`;
		await assert.rejects(() => mergeLegacyProjectByName(home, repo, name, opts), (e) => {
			assert.match(e.message, /^xiegent-memory: refusing to /, label);
			assert.match(e.message, why, `${label}: ${e.message}`);
			return true;
		});
		assertUnchanged(home, headBefore, label);
	}
	// A checkout without an origin remote, and a cwd outside any git repo, are not renamed repos.
	for (const cwd of [initRepo(null), tmpDir("xmem-copy-nogit-")]) {
		await assert.rejects(() => mergeLegacyProjectByName(home, cwd, OLD, COPY), /has no origin remote, so it is not a renamed repo/);
	}
	assertUnchanged(home, headBefore, "no origin");
	assert.deepEqual(snapshot(path.join(home, "projects")), before);
	assert.equal(fs.existsSync(path.join(home, "projects", id)), false, "no new project dir after refusals");
	assert.ok(fs.existsSync(oldDir));
});

test("rules over the scope cap are refused before anything is written", async () => {
	const home = freshStore();
	const repo = initRepo();
	const long = Array.from({ length: Math.ceil(SCOPE_CAP / 100) + 5 }, (_, i) => `rule ${i} ${"x".repeat(90)}`);
	const oldDir = seedOld(home, OLD, { rules: serializeRules({ description: "big", all: long, coding: [], review: [] }) });
	const before = snapshot(oldDir);
	const headBefore = head(home);

	await assert.rejects(() => mergeLegacyProjectByName(home, repo, OLD, COPY), new RegExp(`bytes \\(cap ${SCOPE_CAP}\\)`));

	assertUnchanged(home, headBefore, "cap");
	assert.deepEqual(snapshot(oldDir), before);
	assert.equal(fs.existsSync(path.join(home, "projects", projectId(repo))), false);
});

test("a failed commit rolls the copy back, removes the dirs it made, and leaves the source untouched", async () => {
	const home = freshStore();
	const repo = initRepo();
	const oldDir = seedOld(home);
	const before = snapshot(oldDir);
	const headBefore = head(home);
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.mkdirSync(path.dirname(hook), { recursive: true });
	fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n");
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows: git runs hooks by shebang */
	}

	await assert.rejects(() => mergeLegacyProjectByName(home, repo, OLD, COPY));

	assertUnchanged(home, headBefore, "rollback");
	assert.deepEqual(snapshot(oldDir), before);
	// notes/archive is made after notes/: the rollback must still remove both and the project dir.
	assert.equal(fs.existsSync(path.join(home, "projects", projectId(repo))), false);
});

test("the push hook fires once for a copy commit and never for a refusal", async () => {
	const state = getPortableEnvState();
	const prev = state.afterMemoryCommit;
	const calls = [];
	state.afterMemoryCommit = (h) => {
		calls.push(h);
	};
	try {
		const home = freshStore();
		const repo = initRepo();
		seedOld(home);
		await assert.rejects(() => mergeLegacyProjectByName(home, repo, "xiegent-00000000", COPY));
		assert.equal(calls.length, 0);
		await mergeLegacyProjectByName(home, repo, OLD, COPY);
		assert.deepEqual(calls, [home]);
		await assert.rejects(() => mergeLegacyProjectByName(home, repo, OLD, COPY), /nothing is overwritten/);
		assert.equal(calls.length, 1);
	} finally {
		state.afterMemoryCommit = prev;
	}
});

test("symlinks are never followed: a linked source dir, notes dir or rules.md is refused, a linked note is skipped", async (t) => {
	const home = freshStore();
	const repo = initRepo();
	const outside = tmpDir("xmem-copy-outside-");
	fs.writeFileSync(path.join(outside, "secret.md"), "---\ndescription: outside\n---\nOUTSIDE-SECRET\n");
	fs.writeFileSync(path.join(outside, "rules.md"), RULES);
	fs.mkdirSync(path.join(outside, "notes"));
	const outsideProject = tmpDir("xmem-copy-outproj-");
	fs.mkdirSync(path.join(outsideProject, "notes"));
	fs.writeFileSync(path.join(outsideProject, "rules.md"), RULES);
	/** Removes a link itself (a junction is a directory to rmdir on Windows), never what it points at. */
	const unlink = (link) => {
		try {
			fs.unlinkSync(link);
		} catch {
			fs.rmdirSync(link);
		}
	};
	const headBefore = head(home);

	const dirLink = path.join(home, "projects", "xiegent-11111111");
	if (!trySymlink(outsideProject, dirLink, "junction")) {
		t.skip("this OS refuses to create links here");
		return;
	}
	await assert.rejects(() => mergeLegacyProjectByName(home, repo, "xiegent-11111111", COPY), /not a plain directory/);
	unlink(dirLink);

	const notesLinked = path.join(home, "projects", "xiegent-22222222");
	fs.mkdirSync(notesLinked, { recursive: true });
	fs.writeFileSync(path.join(notesLinked, "rules.md"), RULES);
	assert.ok(trySymlink(path.join(outside, "notes"), path.join(notesLinked, "notes"), "junction"));
	await assert.rejects(() => mergeLegacyProjectByName(home, repo, "xiegent-22222222", COPY), /its notes is not a plain directory/);
	unlink(path.join(notesLinked, "notes"));
	fs.rmSync(notesLinked, { recursive: true, force: true });

	// File links need a privilege on Windows: those two steps run where the OS allows them.
	const rulesLinked = path.join(home, "projects", "xiegent-33333333");
	fs.mkdirSync(path.join(rulesLinked, "notes"), { recursive: true });
	fs.writeFileSync(path.join(rulesLinked, "notes", "n.md"), "---\ndescription: n\n---\nn\n");
	if (trySymlink(path.join(outside, "rules.md"), path.join(rulesLinked, "rules.md"), "file")) {
		await assert.rejects(() => mergeLegacyProjectByName(home, repo, "xiegent-33333333", COPY), /its rules\.md is not a regular file/);
		unlink(path.join(rulesLinked, "rules.md"));
	}
	fs.rmSync(rulesLinked, { recursive: true, force: true });
	assertUnchanged(home, headBefore, "refused links");

	// A file link inside notes/: skipped, never followed, so the outside bytes never reach a commit.
	const oldDir = seedOld(home);
	if (trySymlink(path.join(outside, "secret.md"), path.join(oldDir, "notes", "linked.md"), "file")) {
		git(home, "add", "--", `projects/${OLD}/notes/linked.md`);
		git(home, "commit", "-qm", "a planted link");
		await mergeLegacyProjectByName(home, repo, OLD, COPY);
		const newNotes = path.join(home, "projects", projectId(repo), "notes");
		assert.equal(fs.existsSync(path.join(newNotes, "linked.md")), false, "a linked note must not be copied");
		assert.equal(fs.existsSync(path.join(newNotes, "a.md")), true, "the regular notes are still copied");
		assert.throws(() => git(home, "grep", "-q", "OUTSIDE-SECRET", "HEAD", "--", "projects"), "outside bytes reached a commit");
	}
});

/**
 * Starts a copy while the test holds the store lock, runs `change` (another writer, or a local
 * process) while the copy waits for the lock, then releases it. Resolves once `change` has run,
 * to `{ copy }` (wrapped, so the copy's own promise is not adopted and awaited here).
 */
async function copyWhileWaiting(home, repo, change) {
	const held = tryAcquireLockSync(home);
	assert.ok(held, "the test holds the store lock");
	const copy = mergeLegacyProjectByName(home, repo, OLD, COPY);
	copy.catch(() => {}); // settled by the caller; avoids an unhandled rejection while change() runs
	try {
		await new Promise((r) => setTimeout(r, 100)); // the copy is now waiting for the lock
		change();
	} finally {
		releaseLock(home, held.token);
	}
	return { copy };
}

test("a source that changes while the copy waits for the lock is read as it is then: nothing is overwritten (security review, P2a/P2b)", async () => {
	const OWN = serializeRules({ description: "pi rules", all: ["own rule"], coding: [], review: [] });
	const ownNote = "---\ndescription: own late\n---\nown late body\n";
	const seedTarget = (home, repo) => {
		const target = path.join(home, "projects", projectId(repo));
		fs.mkdirSync(path.join(target, "notes"), { recursive: true });
		fs.writeFileSync(path.join(target, "rules.md"), OWN);
		fs.writeFileSync(path.join(target, "notes", "late.md"), ownNote);
		git(home, "add", "-A", "--", "projects");
		git(home, "commit", "-qm", "this project's own memory");
		return target;
	};

	// P2a: no source rules.md when the copy starts; another writer adds one (under the lock) meanwhile.
	{
		const home = freshStore();
		const repo = initRepo();
		const oldDir = seedOld(home, OLD, { rules: null });
		const target = seedTarget(home, repo);
		fs.rmSync(path.join(target, "notes", "late.md")); // only the rules.md clash here
		git(home, "add", "-A", "--", "projects");
		git(home, "commit", "-qm", "drop own late.md");
		let writerHead = "";
		const { copy } = await copyWhileWaiting(home, repo, () => {
			fs.writeFileSync(path.join(oldDir, "rules.md"), RULES);
			git(home, "add", "--", `projects/${OLD}/rules.md`);
			git(home, "commit", "-qm", "another writer adds the old rules");
			writerHead = head(home);
		});
		await assert.rejects(copy, /already has rules\.md; nothing is overwritten/);
		assert.equal(fs.readFileSync(path.join(target, "rules.md"), "utf8"), OWN, "this project's rules.md is untouched");
		assertUnchanged(home, writerHead, "P2a refusal");
	}

	// P2b: a note named like one of this project's appears in the source meanwhile.
	{
		const home = freshStore();
		const repo = initRepo();
		const oldDir = seedOld(home);
		const target = seedTarget(home, repo);
		fs.rmSync(path.join(target, "rules.md")); // only the note clash here
		git(home, "add", "-A", "--", "projects");
		git(home, "commit", "-qm", "drop own rules.md");
		const { copy } = await copyWhileWaiting(home, repo, () => {
			fs.writeFileSync(path.join(oldDir, "notes", "late.md"), "---\ndescription: old late\n---\nold late body\n");
			git(home, "add", "--", `projects/${OLD}/notes/late.md`);
			git(home, "commit", "-qm", "another writer adds a note");
		});
		await assert.rejects(copy, /already has notes\/late\.md; nothing is overwritten/);
		assert.equal(fs.readFileSync(path.join(target, "notes", "late.md"), "utf8"), ownNote);
		assert.equal(fs.existsSync(path.join(target, "notes", "late-from-8fdbce76.md")), false, "no renamed copy either");
		assert.equal(fs.existsSync(path.join(target, "notes", "a.md")), false, "nothing was copied");
	}
});

test("a source swapped for a link while the copy waits is refused before anything is committed (security review, N1/P2c)", async (t) => {
	const outside = tmpDir("xmem-copy-race-outside-");
	fs.writeFileSync(path.join(outside, "rules.md"), "OUTSIDE-SECRET line one\nnot a rule item\n");
	fs.writeFileSync(path.join(outside, "secret.md"), "---\ndescription: outside\n---\nOUTSIDE-SECRET\n");
	const removeLink = (link) => {
		try {
			fs.unlinkSync(link);
		} catch {
			fs.rmdirSync(link);
		}
	};

	// P2c: the notes dir becomes a junction (a directory link; no privilege needed on Windows).
	const home = freshStore();
	const repo = initRepo();
	const oldDir = seedOld(home);
	const headBefore = head(home);
	let linked = false;
	const { copy } = await copyWhileWaiting(home, repo, () => {
		fs.rmSync(path.join(oldDir, "notes"), { recursive: true, force: true });
		linked = trySymlink(outside, path.join(oldDir, "notes"), "junction");
	});
	if (!linked) {
		await copy.catch(() => {});
		t.skip("this OS refuses to create links here");
		return;
	}
	await assert.rejects(copy, /its notes is not a plain directory/);
	assert.equal(head(home), headBefore, "nothing was committed, not even the pending changes");
	assert.throws(() => git(home, "grep", "-q", "OUTSIDE-SECRET", "HEAD", "--", "projects"), "outside bytes reached a commit");
	assert.equal(fs.existsSync(path.join(home, "projects", projectId(repo))), false);
	assert.equal(fs.existsSync(lockPath(home)), false);
	removeLink(path.join(oldDir, "notes"));

	// N1: rules.md becomes a file link to a file outside the store (needs a privilege on Windows).
	const home2 = freshStore();
	const oldDir2 = seedOld(home2);
	const headBefore2 = head(home2);
	let fileLinked = false;
	const { copy: copy2 } = await copyWhileWaiting(home2, repo, () => {
		fs.rmSync(path.join(oldDir2, "rules.md"));
		fileLinked = trySymlink(path.join(outside, "rules.md"), path.join(oldDir2, "rules.md"), "file");
	});
	if (!fileLinked) {
		await copy2.catch(() => {});
		return; // the junction step above already ran
	}
	await assert.rejects(copy2, /its rules\.md is not a regular file/);
	assert.equal(head(home2), headBefore2);
	assert.throws(() => git(home2, "grep", "-q", "OUTSIDE-SECRET", "HEAD", "--", "projects"), "outside bytes reached a commit");
	assert.equal(fs.existsSync(path.join(home2, "projects", projectId(repo), "rules.md")), false);
});

/** Runs the script as the user would, every value as its own argv element (no shell). */
function runScript(cwd, ...args) {
	return spawnSync(process.execPath, [path.join(repoRoot, "scripts", "memory-copy-renamed.mjs"), ...args], { cwd, encoding: "utf8" });
}

test("scripts/memory-copy-renamed.mjs copies once with the split marker, then refuses; bad usage exits 2", async () => {
	const home = freshStore();
	const repo = initRepo();
	const oldDir = seedOld(home);
	const before = snapshot(oldDir);

	const first = runScript(repo, "--from", OLD, "--home", home);
	assert.equal(first.status, 0, first.stderr);
	assert.match(first.stdout, new RegExp(`this checkout: ${projectId(repo)} \\(origin github\\.com/inhyoe/xiegent-pi\\)`));
	assert.match(first.stdout, new RegExp(`copied projects/${OLD} into projects/${projectId(repo)} \\(commit [0-9a-f]{40}\\); the source dir is unchanged`));
	assert.match(git(home, "log", "-1", "--format=%s"), /^\[xiegent-split-2026-11-29\] xiegent-memory: copy project memory from xiegent-8fdbce76 into xiegent-pi-[0-9a-f]{8} \(renamed repo; source kept\)$/);
	assert.deepEqual(snapshot(oldDir), before);
	const headAfter = head(home);

	const second = runScript(repo, "--from", OLD, "--home", home);
	assert.equal(second.status, 1);
	assert.match(second.stderr, /already has rules\.md, .*nothing is overwritten/);
	assertUnchanged(home, headAfter, "script second run");

	for (const argv of [[], ["--from"], ["--from", OLD, "--bogus", "x"], ["--from", OLD, "--from", OLD], ["--home", home]]) {
		const r = runScript(repo, ...argv);
		assert.equal(r.status, 2, `argv ${JSON.stringify(argv)}`);
		assert.match(r.stderr, /^usage: node scripts\/memory-copy-renamed\.mjs --from/);
	}
	const wrongOld = runScript(repo, "--from", OLD, "--old-name", "other", "--home", home);
	assert.equal(wrongOld.status, 1);
	assert.match(wrongOld.stderr, /must be a other-<sha8> project dir/);
	assertUnchanged(home, headAfter, "script refusals");
});

function removeLink(link) {
	try {
		fs.unlinkSync(link);
	} catch {
		fs.rmdirSync(link);
	}
}

test("Finding 1a: refuses target links (projects/, projects/<id>, <id>/notes, <id>/notes/archive, <id>/meta.json) in copy mode", async (t) => {
	const outside = tmpDir("xmem-copy-target-outside-");
	fs.mkdirSync(path.join(outside, "notes", "archive"), { recursive: true });
	const outsideMeta = path.join(outside, "meta.json");
	fs.writeFileSync(outsideMeta, '{"remote":"outside"}\n');
	const outsideSentinel = path.join(outside, "notes", "sentinel.md");
	fs.writeFileSync(outsideSentinel, "KEEP\n");

	// 1) projects/ is a junction (seed OLD inside outside so an unchecked implementation would read and write through the link)
	{
		const outsideWithOld = tmpDir("xmem-copy-projlink-outside-");
		fs.mkdirSync(path.join(outsideWithOld, OLD, "notes"), { recursive: true });
		fs.writeFileSync(path.join(outsideWithOld, OLD, "rules.md"), RULES);
		const home = tmpDir("xmem-copy-home-projlink-");
		ensureRepo(home);
		const repo = initRepo();
		if (!trySymlink(outsideWithOld, path.join(home, "projects"), "junction")) {
			t.skip("this OS refuses to create links here");
			return;
		}
		try {
			await assert.rejects(() => mergeLegacyProjectByName(home, repo, OLD, COPY), /not a plain directory/);
			assert.equal(fs.existsSync(path.join(outsideWithOld, projectId(repo))), false);
		} finally {
			removeLink(path.join(home, "projects"));
		}
	}

	// 2) projects/<id> is a junction
	{
		const home = freshStore();
		const repo = initRepo();
		seedOld(home);
		const headBefore = head(home);
		const target = path.join(home, "projects", projectId(repo));
		assert.ok(trySymlink(outside, target, "junction"));
		try {
			await assert.rejects(() => mergeLegacyProjectByName(home, repo, OLD, COPY), /not a plain directory/);
			assert.equal(fs.existsSync(path.join(outside, "rules.md")), false);
			assert.equal(head(home), headBefore);
			assert.equal(fs.existsSync(lockPath(home)), false);
		} finally {
			removeLink(target);
		}
	}

	// 3) <id>/notes is a junction
	{
		const home = freshStore();
		const repo = initRepo();
		seedOld(home);
		const headBefore = head(home);
		const target = path.join(home, "projects", projectId(repo));
		fs.mkdirSync(target, { recursive: true });
		const notesLink = path.join(target, "notes");
		assert.ok(trySymlink(path.join(outside, "notes"), notesLink, "junction"));
		try {
			await assert.rejects(() => mergeLegacyProjectByName(home, repo, OLD, COPY), /not a plain directory/);
			assert.equal(fs.existsSync(path.join(outside, "notes", "a.md")), false);
			assert.equal(fs.existsSync(path.join(target, "rules.md")), false);
			assert.equal(head(home), headBefore);
			assert.equal(fs.existsSync(lockPath(home)), false);
		} finally {
			removeLink(notesLink);
		}
	}

	// 4) <id>/notes/archive is a junction
	{
		const home = freshStore();
		const repo = initRepo();
		seedOld(home);
		const headBefore = head(home);
		const target = path.join(home, "projects", projectId(repo));
		fs.mkdirSync(path.join(target, "notes"), { recursive: true });
		const archiveLink = path.join(target, "notes", "archive");
		assert.ok(trySymlink(path.join(outside, "notes", "archive"), archiveLink, "junction"));
		try {
			await assert.rejects(() => mergeLegacyProjectByName(home, repo, OLD, COPY), /not a plain directory/);
			assert.equal(fs.existsSync(path.join(outside, "notes", "archive", "old.md")), false);
			assert.equal(fs.existsSync(path.join(target, "rules.md")), false);
			assert.equal(head(home), headBefore);
			assert.equal(fs.existsSync(lockPath(home)), false);
		} finally {
			removeLink(archiveLink);
		}
	}

	// 5) <id>/meta.json is a file symlink (runs where OS allows file symlinks)
	{
		const home = freshStore();
		const repo = initRepo();
		seedOld(home);
		const headBefore = head(home);
		const target = path.join(home, "projects", projectId(repo));
		fs.mkdirSync(path.join(target, "notes"), { recursive: true });
		const metaLink = path.join(target, "meta.json");
		if (trySymlink(outsideMeta, metaLink, "file")) {
			try {
				await assert.rejects(() => mergeLegacyProjectByName(home, repo, OLD, COPY), /not a regular file/);
				assert.equal(fs.readFileSync(outsideMeta, "utf8"), '{"remote":"outside"}\n');
				assert.equal(fs.existsSync(path.join(target, "rules.md")), false);
				assert.equal(head(home), headBefore);
				assert.equal(fs.existsSync(lockPath(home)), false);
			} finally {
				removeLink(metaLink);
			}
		}
	}
	assert.equal(fs.readFileSync(outsideSentinel, "utf8"), "KEEP\n");
});

test("Finding 1b: refuses target links in merge mode as well", async (t) => {
	const outside = tmpDir("xmem-merge-target-outside-");
	fs.mkdirSync(path.join(outside, "notes", "archive"), { recursive: true });
	const outsideMeta = path.join(outside, "meta.json");
	fs.writeFileSync(outsideMeta, '{"remote":"outside"}\n');

	const seedLegacy = (home, repo) => {
		const legacyName = `${projectId(repo).replace(/-[0-9a-f]{8}$/, "")}-12345678`;
		const legacyDir = path.join(home, "projects", legacyName);
		fs.mkdirSync(path.join(legacyDir, "notes", "archive"), { recursive: true });
		fs.writeFileSync(path.join(legacyDir, "rules.md"), RULES);
		fs.writeFileSync(path.join(legacyDir, "notes", "m.md"), "---\ndescription: m\n---\nm\n");
		fs.writeFileSync(path.join(legacyDir, "notes", "archive", "old.md"), "---\ndescription: old\n---\nold\n");
		git(home, "add", "-A", "--", "projects");
		git(home, "commit", "-qm", "seed legacy");
		return legacyName;
	};

	// <id>/notes/archive junction in merge mode
	{
		const home = freshStore();
		const repo = initRepo();
		const legacyName = seedLegacy(home, repo);
		const headBefore = head(home);
		const target = path.join(home, "projects", projectId(repo));
		fs.mkdirSync(path.join(target, "notes"), { recursive: true });
		const archiveLink = path.join(target, "notes", "archive");
		if (!trySymlink(path.join(outside, "notes", "archive"), archiveLink, "junction")) {
			t.skip("this OS refuses to create links here");
			return;
		}
		try {
			await assert.rejects(() => mergeLegacyProjectByName(home, repo, legacyName), /not a plain directory/);
			assert.equal(fs.existsSync(path.join(outside, "notes", "archive", "old.md")), false);
			assert.equal(fs.existsSync(path.join(home, "projects", legacyName)), true);
			assert.equal(head(home), headBefore);
		} finally {
			removeLink(archiveLink);
		}
	}

	// <id>/meta.json file symlink in merge mode
	{
		const home = freshStore();
		const repo = initRepo();
		const legacyName = seedLegacy(home, repo);
		const headBefore = head(home);
		const target = path.join(home, "projects", projectId(repo));
		fs.mkdirSync(path.join(target, "notes"), { recursive: true });
		const metaLink = path.join(target, "meta.json");
		if (trySymlink(outsideMeta, metaLink, "file")) {
			try {
				await assert.rejects(() => mergeLegacyProjectByName(home, repo, legacyName), /not a regular file/);
				assert.equal(fs.readFileSync(outsideMeta, "utf8"), '{"remote":"outside"}\n');
				assert.equal(fs.existsSync(path.join(home, "projects", legacyName)), true);
				assert.equal(head(home), headBefore);
			} finally {
				removeLink(metaLink);
			}
		}
	}
});

test("Finding 1c: traversal-like origin remote is normalized at projectIdentity boundary while dot-named repos still work", async () => {
	// Traversal-like remote must produce a single safe component under projects/ and never escape.
	{
		const home = freshStore();
		const repo = initRepo("https://github.com/inhyoe/foo\\..\\..\\escaped.git");
		seedOld(home);
		const id = projectId(repo);
		const projectsDir = path.join(home, "projects");
		assert.equal(path.dirname(path.join(projectsDir, id)), projectsDir);
		const res = await mergeLegacyProjectByName(home, repo, OLD, COPY);
		assert.equal(res.into, id);
		assert.equal(fs.existsSync(path.join(home, "escaped-" + id.slice(-8))), false);
		assert.equal(fs.existsSync(path.join(projectsDir, id, "rules.md")), true);
	}
	// Legitimate dot-named and internal-dot repos must remain writable in copy mode.
	for (const validRemote of [
		"https://github.com/inhyoe/.github.git",
		"https://github.com/inhyoe/foo..bar.git",
	]) {
		const home = freshStore();
		const repo = initRepo(validRemote);
		seedOld(home);
		const res = await mergeLegacyProjectByName(home, repo, OLD, COPY);
		assert.equal(res.mode, "copy");
		assert.equal(fs.existsSync(path.join(home, "projects", res.into, "rules.md")), true);
	}
});

test("Finding 3: rollback continues cleaning remaining written files and created dirs when first written file fails with EPERM/EACCES, preserving original error", async (t) => {
	if (process.getuid?.() === 0) {
		t.skip("root ignores 0o444 permissions");
		return;
	}
	const home = freshStore();
	const repo = initRepo();
	const id = projectId(repo);
	const legacyName = `${id.replace(/-[0-9a-f]{8}$/, "")}-12345678`;
	const legacyDir = path.join(home, "projects", legacyName);
	fs.mkdirSync(path.join(legacyDir, "notes", "archive"), { recursive: true });
	fs.writeFileSync(path.join(legacyDir, "rules.md"), RULES);
	fs.writeFileSync(path.join(legacyDir, "notes", "a.md"), "---\ndescription: a\n---\na\n");
	fs.writeFileSync(path.join(legacyDir, "notes", "archive", "old.md"), "---\ndescription: old\n---\nold\n");

	// Seed an existing target rules.md so undo() restores it via writeFileSync (fails on 0o444 on both Windows and Linux non-root).
	const targetDir = path.join(home, "projects", id);
	fs.mkdirSync(targetDir, { recursive: true });
	const ownRules = serializeRules({ description: "own", all: ["own rule"], coding: [], review: [] });
	const targetRules = path.join(targetDir, "rules.md");
	fs.writeFileSync(targetRules, ownRules);
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "seed rollback test");
	const headBefore = head(home);

	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.mkdirSync(path.dirname(hook), { recursive: true });
	const nodeBin = process.execPath.split(path.sep).join("/");
	const relRules = `projects/${id}/rules.md`;
	fs.writeFileSync(
		hook,
		`#!/bin/sh\n"${nodeBin}" -e 'require("node:fs").chmodSync(process.argv[1], 0o444)' "${relRules}"\necho "HOOK_FAIL_MARKER" >&2\nexit 1\n`,
	);
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows */
	}

	try {
		await assert.rejects(
			() => mergeLegacyProjectByName(home, repo, legacyName),
			(err) => {
				assert.match(err.message, /HOOK_FAIL_MARKER/);
				assert.match(err.message, new RegExp(`projects/${id}/rules\\.md`));
				assert.ok(err.cause instanceof Error, "original error should be preserved in err.cause");
				return true;
			},
		);
		// Remaining files and dirs must be rolled back despite the first written file failing to restore.
		assert.equal(fs.existsSync(path.join(targetDir, "notes")), false, "notes dir and archive should be cleaned up");
		assert.equal(fs.existsSync(path.join(targetDir, "meta.json")), false, "meta.json should be rolled back");
		assert.equal(fs.existsSync(legacyDir), true, "legacy dir rename should be rolled back");
		assert.equal(fs.existsSync(path.join(home, "projects", "_merged", legacyName)), false);
		assert.equal(head(home), headBefore);
		assert.equal(fs.existsSync(lockPath(home)), false);
	} finally {
		try {
			fs.chmodSync(targetRules, 0o644);
		} catch {
			/* ignore */
		}
	}
});

test("Note 1: refuses copy when source meta.json names the same remote in non-canonical spelling or different case", async () => {
	for (const remoteSpelling of [
		"https://www.github.com/inhyoe/xiegent-pi.GIT",
		"https://github.com./INHYOE/./xiegent-pi?foo=1#frag",
		"GitHub.com/inhyoe/xiegent-pi",
		"https://github.com/a/../inhyoe/xiegent-pi",
	]) {
		const home = freshStore();
		const repo = initRepo("https://github.com/Inhyoe/Xiegent-Pi.git");
		seedOld(home, "xiegent-12345678", { meta: { remote: remoteSpelling } });
		const headBefore = head(home);
		await assert.rejects(
			() => mergeLegacyProjectByName(home, repo, "xiegent-12345678", COPY),
			/meta\.json names this same remote; use \/memory-merge/,
			`spelling: ${remoteSpelling}`,
		);
		assertUnchanged(home, headBefore, remoteSpelling);
	}
});

test("Korean and space paths: copy works end-to-end when store home, checkout path, and remote slug contain Korean and spaces", async () => {
	const root = tmpDir("xmem-copy-kr- ");
	const home = path.join(root, "한글 스토어 공백");
	ensureRepo(home);
	fs.mkdirSync(path.join(home, "projects"), { recursive: true });
	const repoParent = path.join(root, "한글 리포 공백");
	const repo = path.join(repoParent, "xiegent-pi");
	fs.mkdirSync(repo, { recursive: true });
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
	git(repo, "remote", "add", "origin", NEW_REMOTE);
	fs.writeFileSync(path.join(repo, "README.md"), "# kr\n");
	git(repo, "add", "--", "README.md");
	git(repo, "commit", "-qm", "init");

	seedOld(home);
	const res = await mergeLegacyProjectByName(home, repo, OLD, COPY);
	const id = projectId(repo);
	assert.equal(res.into, id);
	const doc = parseRules(readRules(home, "project", repo));
	assert.deepEqual(doc.all, ["old all rule"]);
	assert.equal(fs.existsSync(path.join(home, "projects", id, "notes", "archive", "old.md")), true);
	assert.deepEqual(porcelain(home), []);
	assert.equal(fs.existsSync(lockPath(home)), false);

	// Local bare path with Korean and spaces also yields a valid plain identity.id containing Korean and spaces.
	const bareKrDir = path.join(root, "한글 베어 공백");
	fs.mkdirSync(bareKrDir, { recursive: true });
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q", "--bare"], { cwd: bareKrDir, stdio: ["ignore", "pipe", "pipe"] });
	const bareKr = fs.realpathSync(bareKrDir).split(path.sep).join("/");
	const repoKr = path.join(root, "체크아웃 한글 공백");
	fs.mkdirSync(repoKr, { recursive: true });
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: repoKr, stdio: ["ignore", "pipe", "pipe"] });
	git(repoKr, "remote", "add", "origin", bareKr);
	fs.writeFileSync(path.join(repoKr, "README.md"), "# kr2\n");
	git(repoKr, "add", "--", "README.md");
	git(repoKr, "commit", "-qm", "init");
	const idKr = projectId(repoKr);
	assert.match(idKr, /^한글 베어 공백-[0-9a-f]{8}$/);
	const resKr = await mergeLegacyProjectByName(home, repoKr, OLD, COPY);
	assert.equal(resKr.into, idKr);
	const docKr = parseRules(readRules(home, "project", repoKr));
	assert.deepEqual(docKr.all, ["old all rule"]);
	assert.equal(fs.existsSync(path.join(home, "projects", idKr, "meta.json")), true);
	assert.deepEqual(porcelain(home), []);
});
