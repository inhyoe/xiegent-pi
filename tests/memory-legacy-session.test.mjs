// Session-start legacy migration (extensions/xiegent-memory): the lead's session_start merges the
// legacy per-checkout dirs proven to be this repo, so the very first <memory> block already holds
// their rules and notes instead of waiting for the first write (prepareProject).
// Every case drives the REAL extension factory on a fake pi against real temp git repos.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { SLOW } from "./slow.mjs";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import {
	applyWrite,
	ensureRepo,
	legacySha8,
	listNotes,
	lockPath,
	mergeLegacyProjectByName,
	projectId,
	readNote,
	readRules,
	serializeRules,
	unmergedLegacyNotice,
} from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

// store.ts binds `spawnSync` once at import time (agy #350), so patching the CommonJS module object and
// re-exporting it to ESM (syncBuiltinESMExports) is the only seam that reaches it. Only test A below
// uses this, and it restores both in a finally block.
const cjs = createRequire(import.meta.url)("node:child_process");

const savedEnv = {
	PI_TASK_DEPTH: process.env.PI_TASK_DEPTH,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	XIEGENT_MEMORY_HOME: process.env.XIEGENT_MEMORY_HOME,
};

afterEach(() => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

function git(dir, ...args) {
	return execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
		{ cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

/** A temp git repo with an origin remote (never contacted), one commit, realpath'd. */
function initRepo(remote) {
	const dir = path.join(tmpDir("xmem-legacy-repo-"), "Atlas");
	fs.mkdirSync(dir);
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
	git(dir, "remote", "add", "origin", remote);
	fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
	git(dir, "add", "--", "README.md");
	git(dir, "commit", "-qm", "init");
	return fs.realpathSync(dir); // macOS: /var -> /private/var, and `git rev-parse --show-toplevel` reports the real path
}

/** A memory home (its own git repo) plus an agent dir whose config keeps memory enabled. */
function freshStore() {
	const home = tmpDir("xmem-legacy-home-");
	ensureRepo(home);
	const agentDir = tmpDir("xmem-legacy-agent-");
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));
	process.env.XIEGENT_MEMORY_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = "0";
	return home;
}

/** The slug the identity scheme gives this repo (never recomputed here: the code owns it). */
const slugOf = (cwd) => projectId(cwd).replace(/-[0-9a-f]{8}$/, "");

/** A legacy per-checkout dir named the old way (`<slug>-<sha8>`), committed like any other store write. */
function legacyDir(home, name) {
	const dir = path.join(home, "projects", name);
	fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
	fs.writeFileSync(path.join(dir, "rules.md"), serializeRules({ description: "Atlas", all: ["legacy rule"], coding: [], review: [] }));
	fs.writeFileSync(path.join(dir, "notes", "x.md"), "---\ndescription: legacy note\n---\nlegacy body\n");
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "legacy per-checkout memory");
	return dir;
}

/** The old scheme's hash of the path it actually hashed: `git rev-parse --show-toplevel` (realpath'd on macOS). */
const legacyName = (cwd) => `${slugOf(cwd)}-${legacySha8(git(cwd, "rev-parse", "--show-toplevel"))}`;

/** Wires the real factory on a fake pi; `fire` runs the handlers for one event. */
function session() {
	const handlers = new Map();
	const pi = {
		on: (name, handler) => {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
			return () => {};
		},
		registerTool: () => {},
		registerCommand: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	xiegentMemory(pi);
	return {
		// Returns the handlers' return values in call order, so a test can read a returned message.
		fire: async (name, event, ctx) => {
			const results = [];
			for (const handler of handlers.get(name) ?? []) results.push(await handler({ type: name, ...event }, ctx));
			return results;
		},
		has: (name) => handlers.has(name),
	};
}

const ctxFor = (cwd) => ({ cwd, hasUI: true, ui: { notify: () => {}, confirm: async () => true }, sessionManager: { getBranch: () => [] } });
const promptEvent = () => ({ prompt: "hi", systemPromptOptions: { sections: {} } });

/** The reviewer's repro: a pre-commit hook that fails, so the merge's commit does too. */
function failingHook(home) {
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.mkdirSync(path.dirname(hook), { recursive: true });
	fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n");
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows: git runs hooks by shebang, the exec bit is not needed */
	}
}

const isPorcelain = (argv) => {
	const i = argv.indexOf("status");
	// The memory scope pathspec (store.ts MEMORY_SCOPE_PATHSPEC; ai-docs 2026-12-06 added the .obsidian and .trash excludes).
	return i >= 0 && argv[i + 1] === "--porcelain" && argv.slice(i + 2).join("\0") === "--\0.\0:(exclude,icase)overlay\0:(exclude,icase).obsidian\0:(exclude,icase).trash";
};
/** The Nth `status --porcelain`: 1 is migrateProvenLegacyProjects' pre-lock check, 2 its re-check under the lock. */
const nthPorcelain = (n) => {
	let seen = 0;
	return (argv) => isPorcelain(argv) && ++seen === n;
};
/** The merge's own `git add -A -- <explicit paths>` (nothing else passes -A with --). */
const isMergeAdd = (argv) => argv.includes("add") && argv.includes("-A") && argv.includes("--");

/**
 * Test A's seam: `inject` fires once, right after the first git call `match` accepts. Returns how
 * many injections happened plus every git argv seen, so a test can prove the merge reached its
 * commit and what it did.
 */
async function withGitPatch(match, inject, run) {
	const origSpawnSync = cjs.spawnSync;
	const origSpawn = cjs.spawn;
	const calls = [];
	let injections = 0;
	const record = (file, argv) => {
		if (file !== "git" || !Array.isArray(argv)) return;
		calls.push(argv.join(" "));
		if (injections || !match(argv)) return;
		return () => {
			if (injections) return;
			injections++;
			inject();
		};
	};
	cjs.spawnSync = function (...args) {
		const after = record(args[0], args[1]);
		const out = origSpawnSync.apply(this, args);
		after?.();
		return out;
	};
	cjs.spawn = function (...args) {
		const after = record(args[0], args[1]);
		const child = origSpawn.apply(this, args);
		if (after) child.once("close", after);
		return child;
	};
	syncBuiltinESMExports();
	try {
		await run();
	} finally {
		cjs.spawnSync = origSpawnSync;
		cjs.spawn = origSpawn;
		syncBuiltinESMExports();
	}
	return { injections, calls };
}

test("session_start merges a legacy dir proven by its old path hash, so the first prompt sees it", async () => {
	const home = freshStore();
	const repo = initRepo("https://github.com/Owner/Atlas.git");
	const name = legacyName(repo);
	assert.equal(name.startsWith(`${slugOf(repo)}-`), true);
	legacyDir(home, name);

	const s = session();
	await s.fire("session_start", { reason: "startup" }, ctxFor(repo));

	// Reads through the new identity dir now see the merged content.
	assert.match(readRules(home, "project", repo), /- legacy rule/);
	assert.match(readNote(home, "project", repo, "x.md"), /legacy body/);
	assert.equal(fs.existsSync(path.join(home, "projects", name)), false);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", name)), true);
	// One commit, and a clean tree afterwards: the successful merge is unchanged.
	assert.equal(git(home, "log", "-1", "--pretty=%s"), `xiegent-memory: merge legacy project memory into ${projectId(repo)}`);
	assert.equal(git(home, "status", "--porcelain"), "");

	// And the migration ran before the first <memory> block was built.
	const event = promptEvent();
	await s.fire("before_agent_start", event, ctxFor(repo));
	assert.match(event.systemPromptOptions.sections.memory, /- legacy rule/);
	assert.doesNotMatch(event.systemPromptOptions.sections.memory, /unmerged legacy/);
});

/** A store as created before eol=lf: no eol=lf in its .gitattributes, so needsEolMigration is true. */
function oldAttrsStore() {
	const home = freshStore();
	fs.writeFileSync(path.join(home, ".gitattributes"), "* text=auto\n");
	git(home, "add", "--", ".gitattributes");
	git(home, "commit", "-qm", "old attrs");
	return home;
}

test("session_start defers both the eol migration and the merge on a pre-eol=lf store; the first write runs them", SLOW, async () => {
	const home = oldAttrsStore();
	const repo = initRepo("https://github.com/Owner/Atlas.git");
	const name = legacyName(repo);
	legacyDir(home, name);
	const attrsBefore = fs.readFileSync(path.join(home, ".gitattributes"), "utf8");
	const headBefore = git(home, "rev-parse", "HEAD");

	const s = session();
	await s.fire("session_start", { reason: "startup" }, ctxFor(repo));

	// Neither migration ran: no tree rewrite (its rollback would reset --hard over hand edits),
	// so the legacy dir is still unmerged, the attributes are untouched and HEAD did not move.
	assert.equal(fs.readFileSync(path.join(home, ".gitattributes"), "utf8"), attrsBefore);
	assert.equal(git(home, "rev-parse", "HEAD"), headBefore);
	assert.equal(fs.existsSync(path.join(home, "projects", name)), true);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", name)), false);
	assert.equal(fs.existsSync(lockPath(home)), false);
	assert.equal(git(home, "status", "--porcelain"), "");

	// The next normal write does both, as before: eol migration and legacy merge.
	await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "after the migration", cwd: repo });

	assert.equal(fs.readFileSync(path.join(home, ".gitattributes"), "utf8"), "* text=auto eol=lf\n**/rules.md merge=union\n");
	assert.equal(fs.existsSync(path.join(home, "projects", name)), false);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", name)), true);
	const rules = readRules(home, "project", repo);
	assert.match(rules, /- legacy rule/);
	assert.match(rules, /- after the migration/);
	assert.equal(
		git(home, "log", "--format=%s").split("\n").filter((line) => line === "memory: normalize line endings").length,
		1,
	);
});

test("an unproven same-slug legacy dir is not merged and is still reported by the notice", async () => {
	const home = freshStore();
	const repo = initRepo("https://github.com/Owner/Atlas.git");
	const name = `${slugOf(repo)}-${legacySha8("/elsewhere/Atlas")}`; // a path that has nothing to do with this repo
	legacyDir(home, name);

	const s = session();
	await s.fire("session_start", { reason: "startup" }, ctxFor(repo));

	assert.equal(fs.existsSync(path.join(home, "projects", name)), true);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", name)), false);
	assert.equal(readRules(home, "project", repo), ""); // nothing was folded into the identity dir
	assert.throws(() => readNote(home, "project", repo, "x.md"), /ENOENT/);

	const event = promptEvent();
	const results = await s.fire("before_agent_start", event, ctxFor(repo));
	const noticeMsg = results.map((r) => r?.message).find((m) => m?.customType === "xiegent-memory:notice");
	assert.ok(noticeMsg, "the notice is returned as an xiegent-memory:notice message");
	assert.match(noticeMsg.content, new RegExp(`unmerged legacy dirs look like this project: ${name}`));
	assert.doesNotMatch(event.systemPromptOptions.sections.memory, /unmerged legacy/, "the notice is not in the memory section");
});

test("the unmerged-legacy notice starts no git while no same-slug dir exists, and still finds one that does", async () => {
	const home = freshStore();
	const repo = initRepo("https://github.com/Owner/Atlas.git");
	const name = `${slugOf(repo)}-${legacySha8("/elsewhere/Atlas")}`; // warms the identity, as the session's earlier hooks do
	const calls = [];
	const orig = cjs.spawnSync;
	cjs.spawnSync = function (file, argv, ...rest) {
		if (file === "git") calls.push(argv.join(" "));
		return orig.call(this, file, argv, ...rest);
	};
	syncBuiltinESMExports();
	try {
		assert.equal(unmergedLegacyNotice(home, repo), undefined);
		assert.deepEqual(calls, [], "git ran with no same-slug dir");
		legacyDir(home, name);
		assert.match(unmergedLegacyNotice(home, repo) ?? "", new RegExp(`look like this project: ${name}`));
		assert.ok(calls.length > 0, "a same-slug dir is judged with git");
	} finally {
		cjs.spawnSync = orig;
		syncBuiltinESMExports();
	}
});

test("a child session (PI_TASK_DEPTH >= 1) does not migrate", async () => {
	const home = freshStore();
	const repo = initRepo("https://github.com/Owner/Atlas.git");
	const name = legacyName(repo);
	legacyDir(home, name);
	process.env.PI_TASK_DEPTH = "1";

	const s = session();
	await s.fire("session_start", { reason: "startup" }, ctxFor(repo));

	assert.equal(s.has("session_start"), false); // the child registers nothing at all
	assert.equal(fs.existsSync(path.join(home, "projects", name)), true);
	assert.match(fs.readFileSync(path.join(home, "projects", name, "rules.md"), "utf8"), /- legacy rule/);
});

test("an edit landing between the pre-lock dirty check and the lock survives: the re-check under the lock skips", async () => {
	const home = freshStore();
	const repo = initRepo("https://github.com/Owner/Atlas.git");
	const name = legacyName(repo);
	legacyDir(home, name);

	// The merge commit fails (a pre-commit hook exiting 1 is the reviewer's repro). Without the
	// re-check under the lock, whatever landed after the pre-lock check is merged/committed over.
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.mkdirSync(path.dirname(hook), { recursive: true });
	fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n");
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows: git runs hooks by shebang, the exec bit is not needed */
	}

	// A hand edit: one tracked file modified and one untracked note added.
	const handRules = "---\ndescription: hand edited\n---\n## all\n- hand edit\n";
	const handNote = "hand written note\n";
	const handNotePath = path.join(home, "projects", projectId(repo), "notes", "hand.md");
	const inject = () => {
		fs.writeFileSync(path.join(home, "global", "rules.md"), handRules);
		fs.mkdirSync(path.dirname(handNotePath), { recursive: true });
		fs.writeFileSync(handNotePath, handNote);
	};

	const origSpawnSync = cjs.spawnSync;
	let injections = 0;
	cjs.spawnSync = function (...args) {
		const [file, argv] = args;
		// The pre-lock `git status --porcelain` of migrateProvenLegacyProjects; the edit lands right after the check returns clean.
		const preLockCheck = file === "git" && Array.isArray(argv) && isPorcelain(argv);
		const out = origSpawnSync.apply(this, args);
		if (preLockCheck && injections === 0) {
			injections++;
			inject();
		}
		return out;
	};
	syncBuiltinESMExports(); // push the patch through to store.ts's `import { spawnSync }`
	try {
		const s = session();
		await s.fire("session_start", { reason: "startup" }, ctxFor(repo));
	} finally {
		cjs.spawnSync = origSpawnSync;
		syncBuiltinESMExports();
	}

	assert.equal(injections, 1, "the hand edit must land after the pre-lock check");
	// Byte for byte: neither the merge nor its rollback may touch a hand edit.
	assert.equal(fs.readFileSync(path.join(home, "global", "rules.md"), "utf8"), handRules);
	assert.equal(fs.readFileSync(handNotePath, "utf8"), handNote);
	// Skipped, not failed: the legacy dir is untouched and the lock was released.
	assert.equal(fs.existsSync(path.join(home, "projects", name)), true);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", name)), false);
	assert.equal(fs.existsSync(lockPath(home)), false);
});

test("an identity note and a legacy note differing only by case keep both files", async () => {
	const home = freshStore();
	const repo = initRepo("https://github.com/Owner/Atlas.git");
	const name = legacyName(repo);
	const legacy = legacyDir(home, name); // notes/x.md

	// Identity note X.md: the same name up to case, a different body.
	const identityNote = "---\ndescription: identity note\n---\nidentity body\n";
	const identityNotes = path.join(home, "projects", projectId(repo), "notes");
	fs.mkdirSync(identityNotes, { recursive: true });
	fs.writeFileSync(path.join(identityNotes, "X.md"), identityNote);
	const legacyNote = "---\ndescription: legacy note\n---\nlegacy body\n";
	fs.writeFileSync(path.join(legacy, "notes", "x.md"), legacyNote);
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "identity note");

	const s = session();
	await s.fire("session_start", { reason: "startup" }, ctxFor(repo));

	// Asserted by content, so the test means the same thing on a case-sensitive FS.
	assert.equal(fs.readdirSync(identityNotes).filter((f) => f.endsWith(".md")).length, 2);
	assert.equal(readNote(home, "project", repo, "X.md"), identityNote);
	const suffixed = `x-from-${legacySha8(git(repo, "rev-parse", "--show-toplevel"))}.md`;
	assert.equal(readNote(home, "project", repo, suffixed), legacyNote);
	assert.deepEqual(new Set(listNotes(home, "project", repo).map((n) => n.name)), new Set(["X.md", suffixed]));
});

test("a held lock makes session_start skip without throwing or waiting", async () => {
	const home = freshStore();
	const repo = initRepo("https://github.com/Owner/Atlas.git");
	const name = legacyName(repo);
	legacyDir(home, name);
	fs.writeFileSync(lockPath(home), JSON.stringify({ pid: process.pid, hostname: os.hostname(), token: "foreign" }), { mode: 0o600 });

	const s = session();
	const started = Date.now();
	await s.fire("session_start", { reason: "startup" }, ctxFor(repo));
	const elapsed = Date.now() - started;

	assert.equal(elapsed < 2000, true);
	assert.equal(fs.existsSync(path.join(home, "projects", name)), true);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", name)), false);
});

// --- rollback scope: the merge undoes only its own changes, never what landed beside them ------

const LEGACY_NOTE = "---\ndescription: legacy note\n---\nlegacy body\n";

/** A hand edit made outside the merge: one tracked file modified, one untracked note added. */
function handEdit(home, repo) {
	const rulesPath = path.join(home, "global", "rules.md");
	const notePath = path.join(home, "projects", projectId(repo), "notes", "hand.md");
	const handRules = "---\ndescription: hand edited\n---\n## all\n- hand edit\n";
	const handNote = "hand written note\n";
	return {
		rulesPath,
		notePath,
		handRules,
		handNote,
		inject: () => {
			fs.writeFileSync(rulesPath, handRules);
			fs.mkdirSync(path.dirname(notePath), { recursive: true });
			fs.writeFileSync(notePath, handNote);
		},
	};
}

/** `git status --porcelain -uall`: -uall so an untracked hand note is named, not collapsed to its dir. */
const porcelain = (home) => git(home, "status", "--porcelain", "-uall").split("\n").filter(Boolean).sort();
/** Every path in a commit's tree. */
const treePaths = (home, rev) => git(home, "ls-tree", "-r", "--name-only", "-z", rev).split("\0").filter(Boolean);

/** The store a failed merge must leave: the hand edit intact, every change of the merge undone. */
function assertMergeRolledBack(home, repo, name, hand, calls) {
	assert.equal(fs.readFileSync(hand.rulesPath, "utf8"), hand.handRules);
	assert.equal(fs.readFileSync(hand.notePath, "utf8"), hand.handNote);

	const legacy = path.join(home, "projects", name);
	assert.deepEqual(fs.readdirSync(legacy).sort(), ["notes", "rules.md"]);
	assert.match(fs.readFileSync(path.join(legacy, "rules.md"), "utf8"), /- legacy rule/);
	assert.equal(fs.readFileSync(path.join(legacy, "notes", "x.md"), "utf8"), LEGACY_NOTE);

	// The rename is undone and the dir the merge created for it is gone again.
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", name)), false);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged")), false);

	// Files the merge wrote into the identity dir are back to their pre-merge state (absent here).
	const identity = path.join(home, "projects", projectId(repo));
	assert.equal(fs.existsSync(path.join(identity, "rules.md")), false);
	assert.equal(fs.existsSync(path.join(identity, "meta.json")), false);

	// Only the hand edit is left in the tree: nothing of the merge, staged or in the worktree.
	// (The leading space of a modified-but-unstaged entry is trimmed by the git helper here.)
	assert.deepEqual(porcelain(home), [`?? projects/${projectId(repo)}/notes/hand.md`, "M global/rules.md"]);

	// The merge did reach its commit (so the failing hook, not an earlier error, failed it), and it
	// staged explicit paths, never the whole projects dir.
	assert.equal(
		calls.some((c) => c.includes(" commit -qm xiegent-memory: merge legacy project memory")),
		true,
		"the merge must reach its commit",
	);
	assert.equal(calls.some((c) => c.endsWith(" add -A -- projects")), false);
}

test("a hand edit landing right after the in-lock re-check survives the failed merge", async () => {
	const home = freshStore();
	const repo = initRepo("https://github.com/Owner/Atlas.git");
	const name = legacyName(repo);
	legacyDir(home, name);
	failingHook(home);
	const hand = handEdit(home, repo);

	// The re-check under the lock is the second `status --porcelain`; the first one runs before it.
	const { injections, calls } = await withGitPatch(nthPorcelain(2), hand.inject, async () => {
		const s = session();
		await s.fire("session_start", { reason: "startup" }, ctxFor(repo));
	});

	assert.equal(injections, 1, "the hand edit must land right after the in-lock re-check");
	assertMergeRolledBack(home, repo, name, hand, calls);
	assert.equal(fs.existsSync(lockPath(home)), false);
});

test("a hand edit landing right after the merge's git add survives the failed merge", async () => {
	const home = freshStore();
	const repo = initRepo("https://github.com/Owner/Atlas.git");
	const name = legacyName(repo);
	legacyDir(home, name);
	failingHook(home);
	const hand = handEdit(home, repo);

	const { injections, calls } = await withGitPatch(isMergeAdd, hand.inject, async () => {
		const s = session();
		await s.fire("session_start", { reason: "startup" }, ctxFor(repo));
	});

	assert.equal(injections, 1, "the hand edit must land right after the merge's git add");
	assertMergeRolledBack(home, repo, name, hand, calls);
	assert.equal(fs.existsSync(lockPath(home)), false);
});

test("an edit to a file the merge wrote is kept, and the error names it", async () => {
	const home = freshStore();
	const repo = initRepo("https://github.com/Owner/Atlas.git");
	const name = legacyName(repo);
	legacyDir(home, name);
	failingHook(home);

	// Someone rewrites the identity rules.md the merge just wrote: the rollback must not put its
	// own bytes back over that, and must say which path it left alone.
	const identityRules = path.join(home, "projects", projectId(repo), "rules.md");
	const outside = "---\ndescription: outside edit\n---\n## all\n- outside\n";
	const { injections } = await withGitPatch(isMergeAdd, () => fs.writeFileSync(identityRules, outside), async () => {
		// session_start swallows errors, so go through the explicit merge that surfaces them.
		await assert.rejects(
			() => mergeLegacyProjectByName(home, repo, name),
			new RegExp(`left as is \\(changed outside the merge\\): projects/${projectId(repo)}/rules\\.md`),
		);
	});

	assert.equal(injections, 1);
	assert.equal(fs.readFileSync(identityRules, "utf8"), outside); // kept, not restored
	assert.equal(fs.existsSync(path.join(home, "projects", name, "rules.md")), true); // rename undone
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", name)), false);
	// The rest of the merge is still undone: only the outside edit is left in the tree (and, since
	// the merge had created that file, as an untracked one).
	assert.deepEqual(porcelain(home), [`?? projects/${projectId(repo)}/rules.md`]);
	assert.equal(fs.existsSync(lockPath(home)), false);
});

test("a file someone else staged mid-merge is neither committed by it nor unstaged", async () => {
	const home = freshStore();
	const repo = initRepo("https://github.com/Owner/Atlas.git");
	const name = legacyName(repo);
	legacyDir(home, name);

	// Someone stages an unrelated change while the merge runs: a tracked file edited and added.
	const foreignRel = "global/rules.md";
	const foreignBytes = "---\ndescription: staged elsewhere\n---\n## all\n- staged elsewhere\n";
	const foreignBefore = fs.readFileSync(path.join(home, foreignRel), "utf8");
	const { injections, calls } = await withGitPatch(
		isMergeAdd,
		() => {
			fs.writeFileSync(path.join(home, foreignRel), foreignBytes);
			git(home, "add", "--", foreignRel);
		},
		async () => {
			const s = session();
			await s.fire("session_start", { reason: "startup" }, ctxFor(repo));
		},
	);

	assert.equal(injections, 1, "the foreign stage must land right after the merge's git add");
	assert.equal(calls.some((c) => c.includes(" commit -qm xiegent-memory: merge legacy project memory")), true, "the merge must reach its commit");
	// Asserted on the commit's tree, not on --name-status: git's rename detection may pair the
	// legacy deletion with the new project's copy instead of the _merged one.
	const committed = treePaths(home, "HEAD");
	assert.equal(committed.some((p) => p === `projects/${name}` || p.startsWith(`projects/${name}/`)), false, `merge commit still holds the legacy dir: ${committed.join(" | ")}`);
	assert.equal(committed.includes(`projects/_merged/${name}/rules.md`), true, `the merged legacy dir is recorded: ${committed.join(" | ")}`);
	assert.equal(committed.includes(`projects/_merged/${name}/notes/x.md`), true, `the merged legacy note is recorded: ${committed.join(" | ")}`);
	// The path always exists, so compare its bytes: the staged foreign content did not get in.
	assert.equal(git(home, "show", `HEAD:${foreignRel}`), foreignBefore.trim(), "merge commit took an unrelated staged change");
	// And the foreign change is still staged, untouched, in the worktree and in the index.
	assert.equal(fs.readFileSync(path.join(home, foreignRel), "utf8"), foreignBytes);
	assert.deepEqual(porcelain(home), [`M  ${foreignRel}`]);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", name)), true);
});
