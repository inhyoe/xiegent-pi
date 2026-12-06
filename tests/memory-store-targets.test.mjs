// Round-2 security regression tests (extensions/xiegent-memory/store.ts):
// Ported from the security re-review probes (probe-store-targets, probe-rollback-ebusy) plus
// fsOps rollback seams for cross-platform (Windows + Linux CI) determinism.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { bumpAgreement } from "../extensions/xiegent-memory/agreements.ts";
import {
	applyWrite,
	ensureRepo,
	lockPath,
	mergeLegacyProjectByName,
	projectId,
	serializeRules,
	updateLedger,
} from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

function git(dir, ...args) {
	return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
		cwd: dir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function initRepo(remote, parent = tmpDir("xmem-sec2-repo-"), name = "xiegent-pi") {
	const dir = path.join(parent, name);
	fs.mkdirSync(dir, { recursive: true });
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
	if (remote) git(dir, "remote", "add", "origin", remote);
	fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
	git(dir, "add", "--", "README.md");
	git(dir, "commit", "-qm", "init");
	return fs.realpathSync(dir);
}

function freshStore(parent) {
	const home = parent ? fs.realpathSync(fs.mkdtempSync(path.join(parent, "home-"))) : tmpDir("xmem-sec2-home-");
	ensureRepo(home);
	fs.mkdirSync(path.join(home, "projects"), { recursive: true });
	return home;
}

const RULES = serializeRules({ description: "old rules", all: ["old all rule"], coding: [], review: [] });
const OLD = "xiegent-8fdbce76";
const COPY = { copyFromRenamed: "xiegent" };
const NEW_REMOTE = "https://github.com/inhyoe/xiegent-pi.git";

function seedOld(home, name = OLD, meta = { remote: "github.com/inhyoe/xiegent" }) {
	const dir = path.join(home, "projects", name);
	fs.mkdirSync(path.join(dir, "notes", "archive"), { recursive: true });
	fs.writeFileSync(path.join(dir, "rules.md"), RULES);
	fs.writeFileSync(path.join(dir, "notes", "a.md"), "---\ndescription: a\n---\nbody a\n");
	fs.writeFileSync(path.join(dir, "notes", "b.md"), "---\ndescription: b\n---\nbody b\n");
	fs.writeFileSync(path.join(dir, "notes", "archive", "old.md"), "---\ndescription: old\n---\nold\n");
	if (meta) {
		fs.writeFileSync(
			path.join(dir, "meta.json"),
			`${JSON.stringify({ ...meta, commonDir: null, created: "2026-11-06T06:06:08.337Z" }, null, 2)}\n`,
		);
	}
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "seed");
	return dir;
}

function seedLegacy(home, repo, remoteNorm) {
	const id = projectId(repo);
	const name = `${id.replace(/-[0-9a-f]{8}$/, "")}-12345678`;
	const dir = path.join(home, "projects", name);
	fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
	fs.writeFileSync(path.join(dir, "rules.md"), RULES);
	fs.writeFileSync(path.join(dir, "notes", "m.md"), "---\ndescription: m\n---\nm\n");
	if (remoteNorm) {
		fs.writeFileSync(
			path.join(dir, "meta.json"),
			`${JSON.stringify({ remote: remoteNorm, commonDir: null, created: "2026-01-01T00:00:00.000Z" }, null, 2)}\n`,
		);
	}
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "seed legacy");
	return name;
}

const head = (home) => git(home, "rev-parse", "HEAD");
const removeLink = (link) => {
	try {
		fs.unlinkSync(link);
	} catch {
		fs.rmdirSync(link);
	}
};
function trySymlink(target, link, type) {
	try {
		fs.symlinkSync(target, link, type);
		return true;
	} catch {
		return false;
	}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Issue 1: identity boundary & dot-named / internal-dot / Korean repos ----------

test("Issue 1: dot-named (.github), double-dot (foo..bar), and Korean+space repos succeed in merge, copy, and normal write", async () => {
	// .github: /memory-merge and normal write with proven legacy dir
	{
		const home = freshStore();
		const repo = initRepo("https://github.com/inhyoe/.github.git", tmpDir("xmem-sec2-dot-"), ".github");
		assert.match(projectId(repo), /^\.github-[0-9a-f]{8}$/);
		const legacy = seedLegacy(home, repo, null);
		const r = await mergeLegacyProjectByName(home, repo, legacy);
		assert.equal(r.mode, "merge");
	}
	{
		const home = freshStore();
		const repo = initRepo("https://github.com/inhyoe/.github.git", tmpDir("xmem-sec2-dot2-"), ".github");
		seedLegacy(home, repo, "github.com/inhyoe/.github");
		const r = await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "- probe rule", cwd: repo });
		assert.ok(r.commit);
	}
	// foo..bar: normal write and copy
	{
		const home = freshStore();
		const repo = initRepo("https://github.com/inhyoe/foo..bar.git", tmpDir("xmem-sec2-ddot-"), "foo..bar");
		assert.match(projectId(repo), /^foo\.\.bar-[0-9a-f]{8}$/);
		seedOld(home);
		const copied = await mergeLegacyProjectByName(home, repo, OLD, COPY);
		assert.equal(copied.mode, "copy");
		const w = await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "- ddot rule", cwd: repo });
		assert.ok(w.commit);
	}
	// Korean + space repo name
	{
		const home = freshStore(tmpDir("xmem-sec2-한글 공백-"));
		const bareDir = path.join(tmpDir("xmem-sec2-bare-"), "한글 저장소 공백");
		fs.mkdirSync(bareDir, { recursive: true });
		execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q", "--bare"], { cwd: bareDir, stdio: ["ignore", "pipe", "pipe"] });
		const repo = initRepo(fs.realpathSync(bareDir).split(path.sep).join("/"), tmpDir("xmem-sec2-kr-"), "한글 저장소 공백");
		assert.match(projectId(repo), /^한글 저장소 공백-[0-9a-f]{8}$/);
		const w = await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "- korean rule", cwd: repo });
		assert.ok(w.commit);
	}
});

test("Issue 1 & 3A: traversal-like origin remotes are normalized at projectIdentity so parent is projects/ and nothing leaks outside store", async () => {
	for (const remote of [
		"https://github.com/inhyoe/foo\\..\\..\\x.git",
		"https://github.com/x/foo\\..\\..\\..\\escaped-probe",
		"https://github.com/inhyoe/C:evil.git",
	]) {
		const root = tmpDir("xmem-sec2-trav-");
		const sub = path.join(root, "a");
		fs.mkdirSync(sub);
		const home = freshStore(sub);
		const repo = initRepo(remote);
		const id = projectId(repo);
		const projectsDir = path.join(home, "projects");
		const full = path.join(projectsDir, id);
		assert.equal(path.dirname(full), projectsDir, `id ${JSON.stringify(id)} must stay directly under projects/`);
		assert.equal(id.includes("/") || id.includes("\\") || id.includes(":"), false, `id ${JSON.stringify(id)} must have no separators or colons`);
		const w = await applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "- safe rule", cwd: repo });
		assert.ok(w.commit);
		assert.equal(fs.existsSync(path.join(full, "rules.md")), true);
		assert.equal(fs.existsSync(path.join(sub, `escaped-probe-${id.slice(-8)}`)), false);
	}
});

// ---------- Issue 2: Rollback EBUSY, fsOps read failure, and mid-write partial file ----------

test("Issue 2: copy rollback with one written file held open exclusively (Windows EBUSY) reports rollback failed, preserves hook cause, and cleans remaining files", { skip: process.platform !== "win32" }, async () => {
	const home = freshStore();
	const repo = initRepo(NEW_REMOTE);
	const old = seedOld(home);
	const headBefore = head(home);
	const id = projectId(repo);
	const target = path.join(home, "projects", id);
	const held = path.join(target, "notes", "a.md");
	const marker = path.join(tmpDir("xmem-sec2-mark-"), "held");
	const holder = path.join(path.dirname(marker), "holder.ps1");
	fs.writeFileSync(
		holder,
		`$f=[System.IO.File]::Open('${held}','Open','Read','None')\r\nNew-Item -ItemType File '${marker}' | Out-Null\r\nStart-Sleep -Seconds 6\r\n$f.Close()\r\n`,
	);
	const fwd = (p) => p.split(path.sep).join("/");
	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(
		hook,
		[
			"#!/bin/sh",
			`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '${fwd(holder)}' >/dev/null 2>&1 </dev/null &`,
			"i=0",
			`while [ ! -f "${fwd(marker)}" ] && [ $i -lt 150 ]; do sleep 0.1; i=$((i+1)); done`,
			"echo HOOK_FAIL_MARKER >&2",
			"exit 1",
			"",
		].join("\n"),
	);

	let err;
	try {
		await mergeLegacyProjectByName(home, repo, OLD, COPY);
	} catch (e) {
		err = e;
	}
	try {
		assert.ok(fs.existsSync(marker), "PowerShell holder must acquire the exclusive handle");
		assert.ok(err instanceof Error, "copy must fail");
		assert.match(err.message, /HOOK_FAIL_MARKER/);
		assert.match(err.message, new RegExp(`rollback failed: projects/${id}/notes/a\\.md`));
		assert.ok(err.cause instanceof Error && err.cause.message.includes("HOOK_FAIL_MARKER"), "original hook error must be kept as cause");
		const left = fs.existsSync(target) ? fs.readdirSync(target, { recursive: true }).map((p) => p.split(path.sep).join("/")).sort() : [];
		assert.deepEqual(left, ["notes", "notes/a.md"], "only the held file and its parent dir may remain");
		assert.equal(head(home), headBefore);
		assert.equal(fs.existsSync(lockPath(home)), false);
		assert.ok(fs.existsSync(path.join(old, "notes", "a.md")));
	} finally {
		await sleep(6500);
	}
});

test("Issue 2: rollback records rollbackFailed and preserves cause when fsOps readFileSync throws EBUSY/EPERM", async () => {
	const home = freshStore();
	const repo = initRepo(NEW_REMOTE);
	seedOld(home);
	const headBefore = head(home);
	const id = projectId(repo);
	const target = path.join(home, "projects", id);
	const blockedFile = path.join(target, "notes", "a.md");

	const hook = path.join(home, ".git", "hooks", "pre-commit");
	fs.writeFileSync(hook, "#!/bin/sh\necho HOOK_FAIL_SEAM >&2\nexit 1\n");
	try {
		fs.chmodSync(hook, 0o755);
	} catch {
		/* Windows */
	}

	await assert.rejects(
		() =>
			mergeLegacyProjectByName(home, repo, OLD, {
				...COPY,
				fsOps: {
					readFileSync: (abs) => {
						if (path.resolve(abs) === path.resolve(blockedFile)) {
							throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
						}
						return fs.readFileSync(abs);
					},
				},
			}),
		(err) => {
			assert.match(err.message, /HOOK_FAIL_SEAM/);
			assert.match(err.message, new RegExp(`rollback failed: projects/${id}/notes/a\\.md`));
			assert.ok(err.cause instanceof Error && err.cause.message.includes("HOOK_FAIL_SEAM"));
			return true;
		},
	);
	// Every other written file must still be cleaned up.
	assert.equal(fs.existsSync(path.join(target, "rules.md")), false);
	assert.equal(fs.existsSync(path.join(target, "notes", "b.md")), false);
	assert.equal(fs.existsSync(path.join(target, "notes", "archive", "old.md")), false);
	assert.equal(fs.existsSync(path.join(target, "meta.json")), false);
	assert.equal(fs.existsSync(blockedFile), true, "the unread file is left alone and reported");
	assert.equal(head(home), headBefore);
	assert.equal(fs.existsSync(lockPath(home)), false);
});

test("Issue 2: a file whose create() fails midway (ENOSPC partial write) is still removed by rollback", async () => {
	const home = freshStore();
	const repo = initRepo(NEW_REMOTE);
	seedOld(home);
	const headBefore = head(home);
	const id = projectId(repo);
	const target = path.join(home, "projects", id);
	const partialFile = path.join(target, "notes", "b.md");

	await assert.rejects(
		() =>
			mergeLegacyProjectByName(home, repo, OLD, {
				...COPY,
				fsOps: {
					createFileSync: (abs, data) => {
						if (path.resolve(abs) === path.resolve(partialFile)) {
							fs.writeFileSync(abs, data.subarray(0, 5), { flag: "wx" });
							throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
						}
						fs.writeFileSync(abs, data, { flag: "wx" });
					},
				},
			}),
		/ENOSPC/,
	);
	assert.equal(fs.existsSync(partialFile), false, "partially written file must be undone");
	assert.equal(fs.existsSync(target), false, "all created dirs must be undone");
	assert.equal(head(home), headBefore);
	assert.equal(fs.existsSync(lockPath(home)), false);
});

// ---------- Issue 3B: normal write path (applyWrite) rejects target links ----------

test("Issue 3B: normal write refuses projects/<id> and <id>/notes junctions (including Korean+space paths) and writes nothing outside", async (t) => {
	// projects/<id> junction
	{
		const outside = tmpDir("xmem-sec2-out-");
		const home = freshStore(tmpDir("xmem-sec2-한글 스토어-"));
		const repo = initRepo(NEW_REMOTE, tmpDir("xmem-sec2-한글 리포-"));
		const target = path.join(home, "projects", projectId(repo));
		const headBefore = head(home);
		if (!trySymlink(outside, target, "junction")) {
			t.skip("OS refuses directory junctions here");
			return;
		}
		try {
			await assert.rejects(
				() => applyWrite(home, { scope: "project", target: "notes/probe.md", action: "add", text: "p\nprobe\n", cwd: repo }),
				/not a plain directory/,
			);
			assert.deepEqual(fs.readdirSync(outside), [], "nothing may be written through the junction");
			assert.equal(head(home), headBefore);
			assert.equal(fs.existsSync(lockPath(home)), false);
		} finally {
			removeLink(target);
		}
	}
	// <id>/notes junction
	{
		const outside = tmpDir("xmem-sec2-outnotes-");
		const home = freshStore();
		const repo = initRepo(NEW_REMOTE);
		const target = path.join(home, "projects", projectId(repo));
		fs.mkdirSync(target, { recursive: true });
		const notesLink = path.join(target, "notes");
		assert.ok(trySymlink(outside, notesLink, "junction"));
		const headBefore = head(home);
		try {
			await assert.rejects(
				() => applyWrite(home, { scope: "project", target: "notes/probe.md", action: "add", text: "p\nprobe\n", cwd: repo }),
				/not a plain directory/,
			);
			assert.deepEqual(fs.readdirSync(outside), []);
			assert.equal(head(home), headBefore);
		} finally {
			removeLink(notesLink);
		}
	}
	// <id>/rules.md file symlink (where OS permits file symlinks)
	{
		const outside = tmpDir("xmem-sec2-outrules-");
		const victim = path.join(outside, "victim.md");
		fs.writeFileSync(victim, "KEEP-VICTIM\n");
		const home = freshStore();
		const repo = initRepo(NEW_REMOTE);
		const target = path.join(home, "projects", projectId(repo));
		fs.mkdirSync(target, { recursive: true });
		const rulesLink = path.join(target, "rules.md");
		if (trySymlink(victim, rulesLink, "file")) {
			const headBefore = head(home);
			try {
				await assert.rejects(
					() => applyWrite(home, { scope: "project", target: "rules:all", action: "add", text: "- rule", cwd: repo }),
					/not a regular file/,
				);
				assert.equal(fs.readFileSync(victim, "utf8"), "KEEP-VICTIM\n");
				assert.equal(head(home), headBefore);
			} finally {
				removeLink(rulesLink);
			}
		}
	}
});

// ---------- Issue 4: merge mode atomic wx + rename (hardlink & symlink protection) ----------

test("Issue 4: merge into an existing hardlinked target rules.md leaves the outside hardlink target unchanged", async () => {
	const outside = tmpDir("xmem-sec2-hl-");
	const victim = path.join(outside, "victim.md");
	fs.writeFileSync(victim, serializeRules({ description: "victim", all: ["victim line"], coding: [], review: [] }));
	const victimBefore = fs.readFileSync(victim, "utf8");
	const home = freshStore();
	const repo = initRepo(NEW_REMOTE);
	const legacy = seedLegacy(home, repo, null);
	const target = path.join(home, "projects", projectId(repo));
	fs.mkdirSync(target, { recursive: true });
	fs.linkSync(victim, path.join(target, "rules.md"));
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "hardlinked rules");

	await mergeLegacyProjectByName(home, repo, legacy);
	assert.equal(fs.readFileSync(victim, "utf8"), victimBefore, "outside file must not be modified through hardlink");
	assert.match(fs.readFileSync(path.join(target, "rules.md"), "utf8"), /old all rule/);
});

test("Issue 4: merge refuses an existing symlinked target rules.md before pending commit, leaving victim and HEAD unchanged", async (t) => {
	const outside = tmpDir("xmem-sec2-sym-");
	const victim = path.join(outside, "victim.md");
	fs.writeFileSync(victim, "SECRET-OUTSIDE-TEXT\n");
	const home = freshStore();
	const repo = initRepo(NEW_REMOTE);
	const legacy = seedLegacy(home, repo, null);
	const target = path.join(home, "projects", projectId(repo));
	fs.mkdirSync(target, { recursive: true });
	const rulesLink = path.join(target, "rules.md");
	if (!trySymlink(victim, rulesLink, "file")) {
		t.skip("OS refuses file symlinks here");
		return;
	}
	const before = head(home);
	try {
		await assert.rejects(() => mergeLegacyProjectByName(home, repo, legacy), /not a regular file/);
		assert.equal(fs.readFileSync(victim, "utf8"), "SECRET-OUTSIDE-TEXT\n");
		assert.equal(head(home), before);
		assert.equal(git(home, "log", "--all", "-p").includes("SECRET-OUTSIDE-TEXT"), false);
	} finally {
		removeLink(rulesLink);
	}
});

test("Regression: store reached via junctioned parent dir and copy into existing honest Korean+space project dir keep working", async (t) => {
	// Store under junctioned parent dir
	{
		const real = tmpDir("xmem-sec2-real-");
		const linkParent = tmpDir("xmem-sec2-linkp-");
		const home = freshStore(real);
		const via = path.join(linkParent, "memory-link");
		if (!trySymlink(real, via, "junction")) {
			t.skip("OS refuses junctions here");
			return;
		}
		try {
			const homeVia = path.join(via, path.basename(home));
			const repo = initRepo(NEW_REMOTE);
			seedOld(homeVia);
			const r = await mergeLegacyProjectByName(homeVia, repo, OLD, COPY);
			assert.equal(r.mode, "copy");
			assert.ok(fs.existsSync(path.join(home, "projects", projectId(repo), "rules.md")));
		} finally {
			removeLink(via);
		}
	}
	// Existing honest project dir under Korean+space path
	{
		const parent = tmpDir("xmem-sec2-기존 프로젝트-");
		const home = freshStore(parent);
		const repo = initRepo(NEW_REMOTE, tmpDir("xmem-sec2-한글 repo-"));
		seedOld(home);
		const target = path.join(home, "projects", projectId(repo));
		fs.mkdirSync(path.join(target, "notes", "archive"), { recursive: true });
		fs.writeFileSync(path.join(target, "notes", "own.md"), "---\ndescription: own\n---\nown\n");
		fs.writeFileSync(
			path.join(target, "meta.json"),
			`${JSON.stringify({ remote: "github.com/inhyoe/xiegent-pi", commonDir: null, created: "2026-11-01T00:00:00.000Z" }, null, 2)}\n`,
		);
		git(home, "add", "-A", "--", "projects");
		git(home, "commit", "-qm", "existing project");
		const r = await mergeLegacyProjectByName(home, repo, OLD, COPY);
		assert.equal(r.mode, "copy");
		assert.ok(fs.existsSync(path.join(target, "notes", "a.md")));
		assert.ok(fs.existsSync(path.join(target, "notes", "own.md")));
		assert.match(fs.readFileSync(path.join(target, "meta.json"), "utf8"), /"created": "2026-11-01T00:00:00.000Z"/);
	}
});

// ---------- Round 3: updateLedger (bumpAgreement) link, moves, hardlink, and rollback guards ----------

test("Round 3: updateLedger (bumpAgreement) refuses projects/<id> junction (including Korean+space path) and leaves outside agreements.json untouched", async (t) => {
	const outside = tmpDir("xmem-r3-out-");
	const victim = path.join(outside, "agreements.json");
	fs.writeFileSync(victim, "VICTIM\n");
	const home = freshStore(tmpDir("xmem-r3-한글 공백-"));
	const repo = initRepo(NEW_REMOTE, tmpDir("xmem-r3-리포 공백-"));
	const link = path.join(home, "projects", projectId(repo));
	const headBefore = head(home);
	if (!trySymlink(outside, link, "junction")) {
		t.skip("OS refuses directory junctions here");
		return;
	}
	try {
		await assert.rejects(() => bumpAgreement(home, "project", repo, "- some rule", "msg-1"), /not a plain directory/);
		assert.equal(fs.readFileSync(victim, "utf8"), "VICTIM\n", "outside agreements.json must not be overwritten");
		assert.deepEqual(fs.readdirSync(outside).sort(), ["agreements.json"], "no extra files may be created outside");
		assert.equal(head(home), headBefore);
		assert.equal(fs.existsSync(lockPath(home)), false);
	} finally {
		removeLink(link);
	}
});

test("Round 3: updateLedger refuses junction + corrupt-move path (moves) and creates nothing outside", async (t) => {
	const outside = tmpDir("xmem-r3-corrupt-");
	const victim = path.join(outside, "agreements.json");
	fs.writeFileSync(victim, "{not json");
	const home = freshStore();
	const repo = initRepo(NEW_REMOTE);
	const link = path.join(home, "projects", projectId(repo));
	const headBefore = head(home);
	if (!trySymlink(outside, link, "junction")) {
		t.skip("OS refuses directory junctions here");
		return;
	}
	try {
		await assert.rejects(() => bumpAgreement(home, "project", repo, "- some rule", "msg-1"), /not a plain directory/);
		assert.deepEqual(fs.readdirSync(outside).sort(), ["agreements.json"], "corrupt ledger must not be moved aside outside the store");
		assert.equal(fs.readFileSync(victim, "utf8"), "{not json");
		assert.equal(head(home), headBefore);
		assert.equal(fs.existsSync(lockPath(home)), false);
	} finally {
		removeLink(link);
	}
});

test("Round 3: updateLedger into hardlinked agreements.json leaves outside hardlink target unchanged", async () => {
	const outside = tmpDir("xmem-r3-hl-");
	const victim = path.join(outside, "victim.json");
	const initial = `${JSON.stringify({ version: 1, entries: [] }, null, 2)}\n`;
	fs.writeFileSync(victim, initial);
	const home = freshStore();
	const repo = initRepo(NEW_REMOTE);
	const target = path.join(home, "projects", projectId(repo));
	fs.mkdirSync(target, { recursive: true });
	const ledgerFile = path.join(target, "agreements.json");
	fs.linkSync(victim, ledgerFile);
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "hardlinked agreements");

	await bumpAgreement(home, "project", repo, "- hardlink rule", "msg-hl-1");
	assert.equal(fs.readFileSync(victim, "utf8"), initial, "outside hardlink target must remain unchanged");
	assert.match(fs.readFileSync(ledgerFile, "utf8"), /hardlink rule/);
});

test("Round 3: updateLedger refuses symlinked agreements.json and rejects traversal moves before writing", async (t) => {
	// Rejects moves targeting outside the store via traversal or link
	{
		const home = freshStore();
		const repo = initRepo(NEW_REMOTE);
		const headBefore = head(home);
		await assert.rejects(
			() =>
				updateLedger(home, "project", repo, () => ({
					next: '{"version":1,"entries":[]}\n',
					result: "bad",
					moves: [{ fromRel: `projects/${projectId(repo)}/agreements.json`, toRel: "../escaped.json" }],
				})),
			/leaves the store/,
		);
		assert.equal(head(home), headBefore);
	}
	// Refuses symlinked agreements.json before commitPendingChanges (where OS allows file symlinks)
	{
		const outside = tmpDir("xmem-r3-sym-");
		const victim = path.join(outside, "victim.json");
		fs.writeFileSync(victim, "KEEP-LEDGER\n");
		const home = freshStore();
		const repo = initRepo(NEW_REMOTE);
		const target = path.join(home, "projects", projectId(repo));
		fs.mkdirSync(target, { recursive: true });
		const link = path.join(target, "agreements.json");
		if (!trySymlink(victim, link, "file")) {
			t.skip("OS refuses file symlinks here");
			return;
		}
		const headBefore = head(home);
		try {
			await assert.rejects(() => bumpAgreement(home, "project", repo, "- sym rule", "msg-sym-1"), /not a regular file/);
			assert.equal(fs.readFileSync(victim, "utf8"), "KEEP-LEDGER\n");
			assert.equal(head(home), headBefore);
		} finally {
			removeLink(link);
		}
	}
});

