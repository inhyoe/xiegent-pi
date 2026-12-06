// Project identity (repo remote / git-common-dir), legacy per-checkout dir
// migration, and dirty-store auto-commit tests for extensions/xiegent-memory/store.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { SLOW } from "./slow.mjs";
import { pathToFileURL } from "node:url";
import {
	applyWrite,
	ensureRepo,
	legacySha8,
	listNotes,
	pathVariants,
	parseRules,
	projectId,
	readNote,
	readRules,
	serializeRules,
} from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

function git(dir, ...args) {
	return execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
		{ cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}
const head = (home) => git(home, "rev-parse", "HEAD");
const status = (home) => git(home, "status", "--porcelain");
const logCount = (home) => Number(git(home, "rev-list", "--count", "HEAD"));
const subjects = (home) => git(home, "log", "--format=%s").split("\n").filter(Boolean);

function freshHome() {
	const home = tmpDir("xmem-pid-home-");
	ensureRepo(home);
	return home;
}

/** A real git repo at parent/<name>, one commit, optional origin remote (never contacted). */
function initRepo(parent, name, remote) {
	const dir = path.join(parent, name);
	fs.mkdirSync(dir, { recursive: true });
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
	if (remote) git(dir, "remote", "add", "origin", remote);
	fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
	git(dir, "add", "--", "README.md");
	git(dir, "commit", "-qm", "init");
	return dir;
}

const metaOf = (home, id) => JSON.parse(fs.readFileSync(path.join(home, "projects", id, "meta.json"), "utf8"));

// The OLD (pre-identity) scheme from main: sha8 = first 8 hex of sha256(<git --show-toplevel>), slug = basename(top).
const oldSha8 = (p) => crypto.createHash("sha256").update(p).digest("hex").slice(0, 8);
const gitTop = (dir) => git(dir, "rev-parse", "--show-toplevel");
const oldNameFor = (dir) => {
	const top = gitTop(dir);
	return `${top.split("/").filter(Boolean).pop()}-${oldSha8(top)}`;
};
const wslTwin = (top) => {
	const m = top.match(/^([A-Za-z]):\/(.*)$/);
	return m ? `/mnt/${m[1].toLowerCase()}/${m[2]}` : undefined;
};

test("ssh and https origins of one repo give the same project id", () => {
	const a = initRepo(tmpDir("xmem-pid-a-"), "Atlas", "git@github.com:Owner/Atlas.git");
	const b = initRepo(tmpDir("xmem-pid-b-"), "Atlas", "https://github.com/Owner/Atlas.git");
	assert.match(projectId(a), /^Atlas-[0-9a-f]{8}$/);
	assert.equal(projectId(b), projectId(a));
	// Host case, a trailing slash, and the ssh:// form normalize to the same id too.
	git(b, "remote", "set-url", "origin", "https://GitHub.COM/Owner/Atlas/");
	assert.equal(projectId(b), projectId(a));
	git(b, "remote", "set-url", "origin", "ssh://git@github.com/Owner/Atlas");
	assert.equal(projectId(b), projectId(a));
	// A different origin repo is a different project.
	git(b, "remote", "set-url", "origin", "https://github.com/Owner/Other.git");
	assert.notEqual(projectId(b), projectId(a));
	assert.match(projectId(b), /^Other-[0-9a-f]{8}$/);
});

test("two worktrees of one repo share one project id", () => {
	const parent = tmpDir("xmem-pid-wt-");
	const main = initRepo(parent, "Atlas", "https://github.com/Owner/Atlas.git");
	const wt = path.join(parent, "wt-feature");
	git(main, "worktree", "add", wt, "-b", "feature");
	assert.equal(projectId(wt), projectId(main));
	const inner = path.join(wt, "sub", "dir");
	fs.mkdirSync(inner, { recursive: true });
	assert.equal(projectId(inner), projectId(main));
});

test("a repo without origin is identified by its git common dir, so worktrees share it", async () => {
	const parent = tmpDir("xmem-pid-local-");
	const main = initRepo(parent, "LocalRepo", undefined);
	const wt = path.join(parent, "wt-copy");
	git(main, "worktree", "add", wt, "-b", "copy");
	assert.equal(projectId(wt), projectId(main));
	// The slug is the main repo's name, not the worktree directory's.
	assert.match(projectId(wt), /^LocalRepo-[0-9a-f]{8}$/);
	const home = freshHome();
	await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "local rule", cwd: wt });
	const meta = metaOf(home, projectId(main));
	assert.equal(meta.remote, null);
	assert.equal(meta.commonDir, fs.realpathSync(path.join(main, ".git")));
	assert.ok(!Number.isNaN(Date.parse(meta.created)), `created should be a date, got ${meta.created}`);
	assert.match(readRules(home, "project", main), /local rule/);
	assert.equal(status(home), "");
});

test("a non-git directory keeps the old path-hash id, and writes meta.json", async () => {
	const dir = path.join(tmpDir("xmem-pid-plain-"), "plain-dir");
	fs.mkdirSync(dir, { recursive: true });
	const sha8 = crypto.createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 8);
	assert.equal(projectId(dir), `plain-dir-${sha8}`);
	const home = freshHome();
	await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "plain rule", cwd: dir });
	assert.deepEqual(Object.keys(metaOf(home, projectId(dir))).sort(), ["commonDir", "created", "remote"]);
	const meta = metaOf(home, projectId(dir));
	assert.equal(meta.remote, null);
	assert.equal(meta.commonDir, null);
	assert.equal(status(home), "");
});

/** One committed legacy project dir in the memory store, with a controlled mtime (oldest first wins). */
function seedLegacy(home, name, { rules, notes = {}, meta, mtime }) {
	const dir = path.join(home, "projects", name);
	fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
	if (rules) fs.writeFileSync(path.join(dir, "rules.md"), serializeRules({ description: "Legacy rules", all: [], coding: [], review: [], ...rules }));
	for (const [file, body] of Object.entries(notes)) {
		fs.writeFileSync(path.join(dir, "notes", file), `---\ndescription: ${file}\n---\n${body}\n`);
	}
	if (meta) fs.writeFileSync(path.join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
	const when = new Date(mtime);
	fs.utimesSync(dir, when, when);
	return dir;
}

function commitAll(home, message) {
	git(home, "add", "-A");
	git(home, "commit", "-qm", message);
}

test("migration merges same-slug legacy dirs: deduped rules, both clashing notes, old dirs moved, idempotent", SLOW, async () => {
	const home = freshHome();
	const repo = initRepo(tmpDir("xmem-pid-mig-"), "Atlas", "https://github.com/Owner/Atlas.git");
	const id = projectId(repo);
	// Oldest legacy checkout: no meta.json (pre-meta store), but its sha8 is the
	// old-scheme hash of this repo's toplevel, so its provenance is proven.
	const provenName = oldNameFor(repo);
	seedLegacy(home, provenName, {
		rules: { all: ["shared rule", "old one rule"], coding: ["code one"] },
		notes: { "clash.md": "from old one", "only1.md": "only in old one" },
		mtime: "2020-01-01T00:00:00Z",
	});
	// Newer legacy checkout: meta present, same remote in raw ssh form.
	seedLegacy(home, "Atlas-22222222", {
		rules: { all: ["shared rule", "old two rule"], coding: ["code two", "code one"] },
		notes: { "clash.md": "from old two" },
		meta: { remote: "git@github.com:Owner/Atlas.git", commonDir: "C:/elsewhere/.git", created: "2021-01-01T00:00:00.000Z" },
		mtime: "2021-01-01T00:00:00Z",
	});
	commitAll(home, "seed legacy projects");
	const n0 = logCount(home);

	await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "new rule", cwd: repo });

	const doc = parseRules(readRules(home, "project", repo));
	assert.deepEqual(doc.all, ["shared rule", "old one rule", "old two rule", "new rule"]);
	assert.deepEqual(doc.coding, ["code one", "code two"]);
	const names = listNotes(home, "project", repo).map((n) => n.name);
	assert.deepEqual(new Set(names), new Set(["clash.md", "clash-from-22222222.md", "only1.md"]));
	assert.match(readNote(home, "project", repo, "clash.md"), /from old one/);
	assert.match(readNote(home, "project", repo, "clash-from-22222222.md"), /from old two/);
	assert.equal(fs.existsSync(path.join(home, "projects", provenName)), false);
	assert.equal(fs.existsSync(path.join(home, "projects", "Atlas-22222222")), false);
	assert.match(fs.readFileSync(path.join(home, "projects", "_merged", provenName, "notes", "only1.md"), "utf8"), /only in old one/);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", "Atlas-22222222", "rules.md")), true);
	const meta = metaOf(home, id);
	assert.equal(meta.remote, "github.com/Owner/Atlas");
	assert.equal(meta.commonDir, fs.realpathSync(path.join(repo, ".git")));
	// The merge is exactly one commit, ahead of the triggering write's commit.
	assert.equal(subjects(home).filter((s) => s.includes("merge legacy")).length, 1);
	assert.equal(logCount(home), n0 + 2);
	assert.equal(status(home), "");

	// Idempotent: a second write adds only its own commit and merges nothing again.
	await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "another rule", cwd: repo });
	assert.equal(subjects(home).filter((s) => s.includes("merge legacy")).length, 1);
	assert.deepEqual(parseRules(readRules(home, "project", repo)).all, ["shared rule", "old one rule", "old two rule", "new rule", "another rule"]);
	assert.deepEqual(new Set(listNotes(home, "project", repo).map((n) => n.name)), new Set(["clash.md", "clash-from-22222222.md", "only1.md"]));
	assert.equal(status(home), "");
});

test("migration never merges a dir whose meta.json names a different remote", async () => {
	const home = freshHome();
	const repo = initRepo(tmpDir("xmem-pid-foreign-"), "Atlas", "https://github.com/Owner/Atlas.git");
	seedLegacy(home, "Atlas-33333333", {
		rules: { all: ["foreign rule"] },
		notes: { "foreign.md": "foreign body" },
		meta: { remote: "github.com/SomeoneElse/Atlas", commonDir: "C:/elsewhere/.git", created: "2020-01-01T00:00:00.000Z" },
		mtime: "2020-01-01T00:00:00Z",
	});
	commitAll(home, "seed foreign project");

	await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "own rule", cwd: repo });

	assert.deepEqual(parseRules(readRules(home, "project", repo)).all, ["own rule"]);
	assert.equal(listNotes(home, "project", repo).length, 0);
	assert.equal(fs.existsSync(path.join(home, "projects", "Atlas-33333333", "rules.md")), true);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", "Atlas-33333333")), false);
	assert.match(fs.readFileSync(path.join(home, "projects", "Atlas-33333333", "rules.md"), "utf8"), /foreign rule/);
	assert.equal(metaOf(home, projectId(repo)).remote, "github.com/Owner/Atlas");
	assert.equal(subjects(home).filter((s) => s.includes("merge legacy")).length, 0);
	assert.equal(status(home), "");
});

test("a dirty memory store is auto-committed first and the write then succeeds", async () => {
	const home = freshHome();
	const cwd = tmpDir("xmem-pid-dirty-");
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "clean line", cwd });
	fs.appendFileSync(path.join(home, "global", "rules.md"), "- hand rule\n");
	fs.mkdirSync(path.join(home, "global", "notes"), { recursive: true });
	fs.writeFileSync(path.join(home, "global", "notes", "hand.md"), "---\ndescription: hand note\n---\nhand body\n");
	const n0 = logCount(home);

	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "after dirty", cwd });

	assert.equal(status(home), "");
	assert.equal(logCount(home), n0 + 2);
	assert.equal(subjects(home)[1], "xiegent-memory: commit pending changes before write");
	assert.match(subjects(home)[0], /memory: add global rules:all/);
	const rules = readRules(home, "global", cwd);
	assert.match(rules, /hand rule/);
	assert.match(rules, /after dirty/);
	assert.match(readNote(home, "global", cwd, "hand.md"), /hand body/);
});

test("a merge in progress in the memory store still refuses the write", async () => {
	const home = freshHome();
	const cwd = tmpDir("xmem-pid-merge-");
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "base line", cwd });
	await applyWrite(home, { scope: "global", target: "notes/conflict.md", action: "add", text: "Conflict note\nbase line", cwd });
	const rulesFile = path.join(home, "global", "rules.md");
	// rules.md merges with merge=union (.gitattributes, portable-env R2), so the conflict is made on a note.
	const noteFile = path.join(home, "global", "notes", "conflict.md");
	git(home, "checkout", "-q", "-b", "side");
	fs.writeFileSync(noteFile, fs.readFileSync(noteFile, "utf8").replace("base line", "side line"));
	git(home, "commit", "-qam", "side");
	git(home, "checkout", "-q", "main");
	fs.writeFileSync(noteFile, fs.readFileSync(noteFile, "utf8").replace("base line", "main line"));
	git(home, "commit", "-qam", "main");
	assert.throws(() => git(home, "merge", "side")); // conflicts on global/notes/conflict.md
	assert.equal(fs.existsSync(path.join(home, ".git", "MERGE_HEAD")), true);
	const h0 = head(home);
	const n0 = logCount(home);

	await assert.rejects(
		applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "during merge", cwd }),
		/uncommitted changes/,
	);

	assert.equal(head(home), h0);
	assert.equal(logCount(home), n0);
	assert.equal(subjects(home).includes("xiegent-memory: commit pending changes before write"), false);
	assert.doesNotMatch(fs.readFileSync(rulesFile, "utf8"), /during merge/);
	assert.equal(fs.existsSync(path.join(home, ".git", "MERGE_HEAD")), true);
});

test("path variants cover the WSL/Windows twin in both directions", () => {
	const fromWin = pathVariants("C:\\dev\\private\\app");
	assert.ok(fromWin.includes("C:/dev/private/app"));
	assert.ok(fromWin.includes("/mnt/c/dev/private/app"));
	const fromWsl = pathVariants("/mnt/c/dev/private/app");
	assert.ok(fromWsl.includes("C:/dev/private/app"));
	assert.ok(fromWsl.includes("C:\\dev\\private\\app"));
	assert.equal(legacySha8("C:/dev/private/app"), oldSha8("C:/dev/private/app"));
});

test("two repos named app with different origins never cross-merge their legacy dirs", SLOW, async () => {
	const home = freshHome();
	const repoA = initRepo(tmpDir("xmem-pid-appa-"), "app", "https://github.com/OwnerA/app.git");
	const repoB = initRepo(tmpDir("xmem-pid-appb-"), "app", "https://github.com/OwnerB/app.git");
	assert.notEqual(projectId(repoA), projectId(repoB));
	// Each repo's old per-checkout dir, no meta.json on either.
	seedLegacy(home, oldNameFor(repoA), {
		rules: { all: ["A legacy rule"] },
		notes: { "a.md": "A legacy note" },
		mtime: "2020-01-01T00:00:00Z",
	});
	seedLegacy(home, oldNameFor(repoB), {
		rules: { all: ["B legacy rule"] },
		notes: { "b.md": "B legacy note" },
		mtime: "2020-06-01T00:00:00Z",
	});
	commitAll(home, "seed both app legacy projects");

	// First write in A merges ONLY A's legacy dir (proven: old hash of A's toplevel).
	await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "A new rule", cwd: repoA });
	assert.deepEqual(parseRules(readRules(home, "project", repoA)).all, ["A legacy rule", "A new rule"]);
	assert.deepEqual(listNotes(home, "project", repoA).map((n) => n.name), ["a.md"]);
	assert.equal(fs.existsSync(path.join(home, "projects", oldNameFor(repoB), "rules.md")), true, "B legacy dir must stay put");
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", oldNameFor(repoB))), false);
	assert.match(fs.readFileSync(path.join(home, "projects", oldNameFor(repoB), "rules.md"), "utf8"), /B legacy rule/);
	assert.equal(subjects(home).filter((s) => s.includes("merge legacy")).length, 1);
	assert.equal(status(home), "");

	// First write in B then merges B's own legacy dir, and only that one's content.
	await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "B new rule", cwd: repoB });
	assert.deepEqual(parseRules(readRules(home, "project", repoB)).all, ["B legacy rule", "B new rule"]);
	assert.deepEqual(listNotes(home, "project", repoB).map((n) => n.name), ["b.md"]);
	assert.deepEqual(parseRules(readRules(home, "project", repoA)).all, ["A legacy rule", "A new rule"]);
	assert.equal(status(home), "");
});

test("a legacy dir proven by the old hash of another worktree path merges; an unproven same-slug dir does not", async () => {
	const home = freshHome();
	const main = initRepo(tmpDir("xmem-pid-wtmain-"), "Atlas", "https://github.com/Owner/Atlas.git");
	const wt = path.join(tmpDir("xmem-pid-wtother-"), "Atlas");
	git(main, "worktree", "add", wt, "-b", "copy");
	seedLegacy(home, oldNameFor(wt), {
		rules: { all: ["worktree legacy rule"] },
		notes: { "wt.md": "from the other worktree" },
		mtime: "2020-01-01T00:00:00Z",
	});
	seedLegacy(home, "Atlas-deadbeef", {
		rules: { all: ["unproven rule"] },
		notes: { "decoy.md": "unproven note" },
		mtime: "2019-01-01T00:00:00Z",
	});
	commitAll(home, "seed worktree legacy and decoy");

	// Writing from the MAIN worktree: the wt dir is proven via `git worktree list`.
	await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "main rule", cwd: main });
	assert.deepEqual(parseRules(readRules(home, "project", main)).all, ["worktree legacy rule", "main rule"]);
	assert.deepEqual(listNotes(home, "project", main).map((n) => n.name), ["wt.md"]);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", oldNameFor(wt))), true);
	assert.equal(fs.existsSync(path.join(home, "projects", "Atlas-deadbeef", "rules.md")), true, "unproven dir must stay put");
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", "Atlas-deadbeef")), false);
	assert.equal(status(home), "");
});

test("a legacy dir proven by the WSL twin of the toplevel path merges; an unproven same-slug dir does not", async (t) => {
	const home = freshHome();
	const repo = initRepo(tmpDir("xmem-pid-wsl-"), "Atlas", "https://github.com/Owner/Atlas.git");
	const twin = wslTwin(gitTop(repo));
	if (!twin) {
		t.skip("needs a Windows-style toplevel to form the /mnt twin");
		return;
	}
	const twinName = `Atlas-${oldSha8(twin)}`;
	seedLegacy(home, twinName, { rules: { all: ["wsl legacy rule"] }, mtime: "2020-01-01T00:00:00Z" });
	seedLegacy(home, "Atlas-cafebabe", { rules: { all: ["unproven wsl-era rule"] }, mtime: "2019-01-01T00:00:00Z" });
	commitAll(home, "seed wsl twin legacy and decoy");

	await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "windows rule", cwd: repo });
	assert.deepEqual(parseRules(readRules(home, "project", repo)).all, ["wsl legacy rule", "windows rule"]);
	assert.equal(fs.existsSync(path.join(home, "projects", "_merged", twinName)), true);
	assert.equal(fs.existsSync(path.join(home, "projects", "Atlas-cafebabe", "rules.md")), true, "unproven dir must stay put");
	assert.equal(status(home), "");
});

test("the notice lists unmerged dirs once per session, and /memory-merge merges one only on request", SLOW, async () => {
	const home = freshHome();
	const repoA = initRepo(tmpDir("xmem-pid-noticea-"), "app", "https://github.com/OwnerA/app.git");
	const repoB = initRepo(tmpDir("xmem-pid-noticeb-"), "app", "https://github.com/OwnerB/app.git");
	// B's old dir: unproven for A (different repo, same slug). An unknown-path app
	// dir: unproven for anyone. A different-slug dir: /memory-merge must refuse it.
	const bName = oldNameFor(repoB);
	seedLegacy(home, bName, { rules: { all: ["B notice rule"] }, mtime: "2020-01-01T00:00:00Z" });
	const movedName = `app-${oldSha8("C:/old/checkouts/app")}`;
	seedLegacy(home, movedName, {
		rules: { all: ["moved repo rule"] },
		notes: { "moved.md": "note from the moved checkout" },
		mtime: "2019-01-01T00:00:00Z",
	});
	seedLegacy(home, "Other-1234abcd", { rules: { all: ["other slug rule"] }, mtime: "2019-06-01T00:00:00Z" });
	commitAll(home, "seed notice legacy projects");

	// Stage the extension with stub bare-specifier packages (as memory-store.test.mjs does).
	const tmp = tmpDir("xmem-pid-ext-");
	fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
	const agentPkg = path.join(tmp, "node_modules", "@earendil-works", "pi-coding-agent");
	fs.mkdirSync(agentPkg, { recursive: true });
	fs.writeFileSync(path.join(agentPkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(
		path.join(agentPkg, "index.js"),
		"import os from 'node:os';\nimport path from 'node:path';\nexport function getAgentDir() { return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'); }\n",
	);
	const tb = path.join(tmp, "node_modules", "typebox");
	fs.mkdirSync(tb, { recursive: true });
	fs.writeFileSync(path.join(tb, "package.json"), JSON.stringify({ name: "typebox", version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(tb, "index.js"), "export const Type = new Proxy({}, { get: (_t, p) => (...a) => ({ kind: p, args: a }) });\n");
	const mod = await import(pathToFileURL(path.join(tmp, "extensions", "xiegent-memory", "index.ts")).href);

	const BRIDGE_KEY = Symbol.for("xiegent.memory");
	const savedBridge = globalThis[BRIDGE_KEY];
	const oldDepth = process.env.PI_TASK_DEPTH;
	const oldAgent = process.env.PI_CODING_AGENT_DIR;
	const oldMem = process.env.XIEGENT_MEMORY_HOME;
	try {
		delete globalThis[BRIDGE_KEY];
		process.env.PI_TASK_DEPTH = "0";
		const agentDir = tmpDir("xmem-pid-agent-");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));
		process.env.XIEGENT_MEMORY_HOME = home;
		const handlers = {};
		const commands = {};
		mod.default({
			on: (e, h) => {
				handlers[e] = h;
				return () => {};
			},
			registerTool: () => {},
			registerCommand: (n, spec) => (commands[n] = spec),
			sendMessage: () => {},
			sendUserMessage: () => {},
		});
		assert.ok(commands["memory-merge"], "/memory-merge command must be registered");
		const notices = [];
		const ctx = { cwd: repoA, ui: { notify: (msg, level) => notices.push({ msg, level }) } };
		handlers.session_start({}, ctx);

		// First turn: the returned notice message carries the one-time notice, listing both
		// unproven app dirs (B's and the moved one) but not the Other-slug dir; the memory
		// section itself never carries it (reverting R4-1 fails the section assertions).
		const e1 = { prompt: "hi", systemPromptOptions: { sections: {} } };
		const r1 = handlers.before_agent_start(e1, ctx);
		const first = e1.systemPromptOptions.sections.memory;
		assert.equal(r1?.message?.customType, "xiegent-memory:notice");
		assert.equal(r1?.message?.display, false);
		const notice = r1?.message?.content ?? "";
		assert.ok(notice.includes(`xiegent-memory: 2 unmerged legacy dirs look like this project:`), `notice missing in: ${notice}`);
		assert.ok(notice.includes(bName) && notice.includes(movedName) && notice.includes("/memory-merge <name>"), `notice must list both dirs: ${notice}`);
		assert.ok(!notice.includes("Other-1234abcd"), `different-slug dir must not be listed: ${notice}`);
		assert.ok(!first.includes("unmerged legacy"), `notice must not be in the memory section: ${first}`);
		// Second turn: no notice again (once per session), and the sections are byte-identical.
		const e2 = { prompt: "hi again", systemPromptOptions: { sections: {} } };
		const r2 = handlers.before_agent_start(e2, ctx);
		assert.ok(!e2.systemPromptOptions.sections.memory.includes("unmerged legacy"), "notice must appear only once per session");
		assert.equal(r2?.message, undefined, "second turn returns no notice message");
		assert.equal(e2.systemPromptOptions.sections.memory, first, "memory section is byte-identical every turn");

		// /memory-merge refuses a different slug and an unknown dir, changing nothing.
		const n0 = logCount(home);
		await commands["memory-merge"].handler("Other-1234abcd", ctx);
		assert.ok(notices.some((n) => n.level === "error" && /Other-1234abcd/.test(n.msg)), `slug refusal must be reported: ${JSON.stringify(notices)}`);
		await commands["memory-merge"].handler("app-00000000", ctx);
		assert.equal(logCount(home), n0);
		assert.equal(fs.existsSync(path.join(home, "projects", "Other-1234abcd", "rules.md")), true);

		// Merging the unproven moved-checkout dir on request: one commit, dir moved, meta written.
		await commands["memory-merge"].handler(movedName, ctx);
		assert.deepEqual(parseRules(readRules(home, "project", repoA)).all, ["moved repo rule"]);
		assert.deepEqual(listNotes(home, "project", repoA).map((n) => n.name), ["moved.md"]);
		assert.equal(fs.existsSync(path.join(home, "projects", movedName)), false);
		assert.equal(fs.existsSync(path.join(home, "projects", "_merged", movedName, "rules.md")), true);
		assert.equal(metaOf(home, projectId(repoA)).remote, "github.com/OwnerA/app");
		assert.equal(logCount(home), n0 + 1, "manual merge must be exactly one commit");
		assert.ok(notices.some((n) => n.level !== "error" && n.msg.includes(movedName)), `success must be reported: ${JSON.stringify(notices)}`);
		// B's dir is still untouched by all of this.
		assert.equal(fs.existsSync(path.join(home, "projects", bName, "rules.md")), true);
		assert.equal(status(home), "");

		// Idempotent: merging the same name again refuses and duplicates nothing.
		await commands["memory-merge"].handler(movedName, ctx);
		assert.equal(logCount(home), n0 + 1);
		assert.deepEqual(parseRules(readRules(home, "project", repoA)).all, ["moved repo rule"]);
		assert.equal(status(home), "");
	} finally {
		if (oldDepth === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = oldDepth;
		if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgent;
		if (oldMem === undefined) delete process.env.XIEGENT_MEMORY_HOME;
		else process.env.XIEGENT_MEMORY_HOME = oldMem;
		delete globalThis[BRIDGE_KEY];
		if (savedBridge !== undefined) globalThis[BRIDGE_KEY] = savedBridge;
	}
});
