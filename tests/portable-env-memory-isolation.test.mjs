// Portable-env memory isolation tests: R2 overlay/ isolation & GIT_LITERAL_PATHSPECS split,
// R2 GITATTRIBUTES merge=union, and R8 path deny list (secret-paths.ts & commitPendingChanges).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { isSecretPath } from "../extensions/xiegent-memory/secret-paths.ts";
import {
	applyBatch,
	applyWrite,
	ensureRepo,
	memoryHome,
	migrateProvenLegacyProjects,
	readNote,
	updateLedger,
} from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

test("isSecretPath blocks fixed secret/local-state patterns and credential filenames while allowing plain memory notes", () => {
	const blockedFixed = [
		"auth.json",
		"global/auth.json",
		"projects/demo-12345678/auth-profiles.json",
		"AUTH.JSON",
		".xiegent-env-state.json",
		"global/.xiegent-env-state.json",
		"mcp.local.json",
		"global/mcp.local.json",
		".env",
		"global/.env",
		".env.local",
		"global/.env.production",
		"cert.pem",
		"private.key",
		"keystore.p12",
		"identity.pfx",
		"id_rsa",
		"id_rsa.pub",
		"id_ed25519",
		"global/id_ed25519_work",
		"secrets.kdbx",
		"global\\auth.json",
	];
	for (const rel of blockedFixed) {
		const rule = isSecretPath(rel);
		assert.ok(rule && rule.length > 0, `expected ${rel} to be blocked`);
	}

	const blockedCreds = [
		"oauth.yaml",
		"global/token.json",
		"projects/demo-12345678/credentials.toml",
		"secret.ini",
		"global/api_token.txt",
		"oauth_config.yml",
		"my-secret.env",
		"token",
		"global/oauth-secret",
		"global/notes/token-budget.txt",
	];
	for (const rel of blockedCreds) {
		const rule = isSecretPath(rel);
		assert.ok(rule && rule.length > 0, `expected credential file ${rel} to be blocked`);
	}

	// Control characters / NUL rejected fail-closed
	assert.ok(isSecretPath("global/notes/bad\u0000.md"));
	assert.ok(isSecretPath("global/\u0007.md"));

	const allowed = [
		"global/notes/oauth-flow.md",
		"projects/demo/notes/token-budget.md",
		"global/notes/credential-rotation.md",
		"global/notes/secret-sharing.md",
		"global/notes/[ab].md",
		"global/rules.md",
		"projects/demo-12345678/meta.json",
		"global/agreements.json",
		"memory-meta.json",
		".gitattributes",
	];
	for (const rel of allowed) {
		assert.equal(isSecretPath(rel), undefined, `expected ${rel} to be allowed`);
	}
});

function git(home, ...args) {
	return execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
		{ cwd: home, encoding: "utf8" },
	).trim();
}

function freshRepo() {
	const home = tmpDir("xmem-iso-");
	process.env.XIEGENT_MEMORY_HOME = home;
	ensureRepo(memoryHome());
	return home;
}

function oldAttrsRepo() {
	const home = freshRepo();
	fs.writeFileSync(path.join(home, ".gitattributes"), "* text=auto\n");
	git(home, "config", "core.autocrlf", "true");
	git(home, "add", "--", ".gitattributes");
	git(home, "commit", "-qm", "old attrs");
	const rules = path.join(home, "global", "rules.md");
	fs.rmSync(rules);
	execFileSync("git", ["checkout", "--", "global/rules.md"], { cwd: home, stdio: ["ignore", "pipe", "pipe"] });
	return home;
}

function commitFiles(home, rev = "HEAD") {
	return git(home, "show", "--name-only", "--format=", rev)
		.split(/\r?\n/)
		.filter(Boolean);
}

test("ensureRepo writes two-line .gitattributes with merge=union for rules.md", () => {
	const home = freshRepo();
	assert.equal(fs.readFileSync(path.join(home, ".gitattributes"), "utf8"), "* text=auto eol=lf\n**/rules.md merge=union\n");
});

test("Row 1 & Scenario 2-7(a): overlay/ modified, untracked, case-variant, and pre-staged files are excluded from applyBatch and updateLedger", async () => {
	const home = freshRepo();
	const cwd = tmpDir("xmem-work-");

	fs.mkdirSync(path.join(home, "overlay"), { recursive: true });
	fs.writeFileSync(path.join(home, "overlay", "settings.overlay.json"), '{"v":1}\n');
	git(home, "add", "--", "overlay/settings.overlay.json");
	git(home, "commit", "-qm", "seed overlay");

	// Dirty tracked overlay file, untracked overlay file, case-variant dir, and pre-staged overlay file.
	fs.writeFileSync(path.join(home, "overlay", "settings.overlay.json"), '{"v":2}\n');
	fs.writeFileSync(path.join(home, "overlay", "new.txt"), "new\n");
	fs.mkdirSync(path.join(home, "Overlay"), { recursive: true });
	fs.writeFileSync(path.join(home, "Overlay", "tmp.txt"), "tmp\n");
	fs.writeFileSync(path.join(home, "overlay", "x.json"), '{"x":1}\n');
	git(home, "add", "--", "overlay/x.json");

	// Dirty memory-scope file alongside pre-staged overlay/x.json exercises commitPendingChanges (`add -A` + `commit -- ...MEMORY_SCOPE_PATHSPEC`).
	fs.mkdirSync(path.join(home, "global", "notes"), { recursive: true });
	fs.writeFileSync(path.join(home, "global", "notes", "pending.md"), "---\ndescription: pending\n---\npending body\n");

	const res = await applyBatch(
		home,
		[{ scope: "global", target: "notes/hello.md", action: "add", text: "Hello\nworld body", cwd }],
		{ message: "memory: add hello" },
	);
	assert.deepEqual(res.files, ["global/notes/hello.md"]);
	const pendingFiles = commitFiles(home, "HEAD~1");
	assert.deepEqual(pendingFiles, ["global/notes/pending.md"]);
	const batchFiles = commitFiles(home, res.commit);
	assert.deepEqual(batchFiles, ["global/notes/hello.md"]);
	assert.equal(batchFiles.some((f) => f.toLowerCase().startsWith("overlay/")), false);
	assert.equal(git(home, "diff", "--cached", "--name-only"), "overlay/x.json");
	assert.equal(fs.readFileSync(path.join(home, "overlay", "settings.overlay.json"), "utf8"), '{"v":2}\n');
	assert.equal(fs.readFileSync(path.join(home, "overlay", "new.txt"), "utf8"), "new\n");
	assert.equal(fs.readFileSync(path.join(home, "Overlay", "tmp.txt"), "utf8"), "tmp\n");

	// updateLedger also commits only its touched files without absorbing pre-staged overlay/x.json.
	const ledgerResult = await updateLedger(home, "global", cwd, () => ({
		next: '{"schema":1}\n',
		result: "written",
	}));
	assert.equal(ledgerResult, "written");
	assert.equal(git(home, "log", "-1", "--format=%s"), "agreements: +1");
	assert.deepEqual(commitFiles(home, "HEAD"), ["global/agreements.json"]);
	assert.equal(git(home, "diff", "--cached", "--name-only"), "overlay/x.json");
});

test("Row 1 (case-insensitive FS): standalone Overlay/ (capital O) is excluded by icase pathspec", async () => {
	const home = freshRepo();
	const cwd = tmpDir("xmem-work-");

	fs.mkdirSync(path.join(home, "Overlay"), { recursive: true });
	fs.writeFileSync(path.join(home, "Overlay", "settings.overlay.json"), '{"v":1}\n');
	git(home, "add", "--", "Overlay/settings.overlay.json");
	git(home, "commit", "-qm", "seed Overlay");

	fs.writeFileSync(path.join(home, "Overlay", "settings.overlay.json"), '{"v":2}\n');
	fs.writeFileSync(path.join(home, "Overlay", "new.txt"), "new\n");
	fs.writeFileSync(path.join(home, "Overlay", "x.json"), '{"x":1}\n');
	git(home, "add", "--", "Overlay/x.json");

	const res = await applyWrite(home, { scope: "global", target: "notes/icase.md", action: "add", text: "Case\nbody", cwd });
	assert.deepEqual(commitFiles(home, res.commit), ["global/notes/icase.md"]);
	assert.equal(git(home, "diff", "--cached", "--name-only"), "Overlay/x.json");
});

test("Row 2 & Scenario 2-7(b): only overlay/ dirty allows writes, migrateLineEndings skips overlay/ and defers when overlay/ is pre-staged, and migrateProvenLegacyProjects ignores overlay/", async () => {
	// (i) Only overlay/ dirty -> write succeeds without uncommittedRefusal
	const home1 = freshRepo();
	const cwd1 = tmpDir("xmem-work-");
	fs.mkdirSync(path.join(home1, "overlay"), { recursive: true });
	fs.writeFileSync(path.join(home1, "overlay", "dirty.txt"), "dirty\n");
	const w1 = await applyWrite(home1, { scope: "global", target: "notes/clean.md", action: "add", text: "Clean\nbody", cwd: cwd1 });
	assert.deepEqual(commitFiles(home1, w1.commit), ["global/notes/clean.md"]);

	// (ii) Pre-eol=lf repo with dirty untracked/modified overlay/ -> migrateLineEndings commits only memory scope
	const home2 = oldAttrsRepo();
	fs.mkdirSync(path.join(home2, "overlay"), { recursive: true });
	fs.writeFileSync(path.join(home2, "overlay", "tracked.txt"), "one\r\n");
	git(home2, "add", "--", "overlay/tracked.txt");
	git(home2, "commit", "-qm", "overlay tracked");
	fs.writeFileSync(path.join(home2, "overlay", "tracked.txt"), "edited\r\n");
	fs.writeFileSync(path.join(home2, "overlay", "untracked.txt"), "untracked\n");
	ensureRepo(home2);
	assert.equal(fs.readFileSync(path.join(home2, ".gitattributes"), "utf8"), "* text=auto eol=lf\n**/rules.md merge=union\n");
	assert.equal(git(home2, "log", "-1", "--format=%s"), "memory: normalize line endings");
	const eolFiles = commitFiles(home2, "HEAD");
	assert.equal(eolFiles.includes(".gitattributes"), true);
	assert.equal(eolFiles.some((f) => f.toLowerCase().startsWith("overlay/")), false);
	assert.equal(fs.readFileSync(path.join(home2, "overlay", "tracked.txt"), "utf8"), "edited\r\n");
	assert.equal(fs.readFileSync(path.join(home2, "overlay", "untracked.txt"), "utf8"), "untracked\n");

	// (iii) Pre-eol=lf repo with pre-staged overlay/x.json -> migrateLineEndings defers instead of committing it
	const home3 = oldAttrsRepo();
	const cwd3 = tmpDir("xmem-work-");
	const commitsBefore = Number(git(home3, "rev-list", "--count", "HEAD"));
	fs.mkdirSync(path.join(home3, "overlay"), { recursive: true });
	fs.writeFileSync(path.join(home3, "overlay", "x.json"), '{"x":1}\n');
	git(home3, "add", "--", "overlay/x.json");
	ensureRepo(home3);
	assert.equal(fs.readFileSync(path.join(home3, ".gitattributes"), "utf8"), "* text=auto\n");
	assert.equal(Number(git(home3, "rev-list", "--count", "HEAD")), commitsBefore);
	assert.equal(git(home3, "diff", "--cached", "--name-only"), "overlay/x.json");
	// A write still succeeds without uncommittedRefusal and leaves overlay/x.json staged.
	const w3 = await applyWrite(home3, { scope: "global", target: "notes/while-staged.md", action: "add", text: "Staged\nbody", cwd: cwd3 });
	assert.deepEqual(commitFiles(home3, w3.commit), ["global/notes/while-staged.md"]);
	assert.equal(git(home3, "diff", "--cached", "--name-only"), "overlay/x.json");

	// Same deferral check with capital-O Overlay/x.json (covers case-sensitive and case-insensitive FS)
	const home3Cap = oldAttrsRepo();
	const capBefore = Number(git(home3Cap, "rev-list", "--count", "HEAD"));
	fs.mkdirSync(path.join(home3Cap, "Overlay"), { recursive: true });
	fs.writeFileSync(path.join(home3Cap, "Overlay", "x.json"), '{"x":1}\n');
	git(home3Cap, "add", "--", "Overlay/x.json");
	ensureRepo(home3Cap);
	assert.equal(fs.readFileSync(path.join(home3Cap, ".gitattributes"), "utf8"), "* text=auto\n");
	assert.equal(Number(git(home3Cap, "rev-list", "--count", "HEAD")), capBefore);
	assert.equal(git(home3Cap, "diff", "--cached", "--name-only"), "Overlay/x.json");

	// (iv) migrateProvenLegacyProjects proceeds when only overlay/ is dirty
	const home4 = freshRepo();
	const repoDir = tmpDir("xmem-legacy-repo-");
	git(repoDir, "-c", "init.defaultBranch=main", "init", "-q");
	git(repoDir, "remote", "add", "origin", "https://github.com/example/legacy-demo.git");
	const legacyName = "legacy-demo-11112222";
	const legacyPath = path.join(home4, "projects", legacyName);
	fs.mkdirSync(path.join(legacyPath, "notes"), { recursive: true });
	fs.writeFileSync(path.join(legacyPath, "rules.md"), "---\ndescription: Legacy\n---\n## all\n- legacy rule\n## coding\n## review\n");
	fs.writeFileSync(
		path.join(legacyPath, "meta.json"),
		JSON.stringify({ remote: "github.com/example/legacy-demo", commonDir: null, created: "2026-01-01T00:00:00Z" }),
	);
	git(home4, "add", "-A");
	git(home4, "commit", "-qm", "seed legacy");
	fs.mkdirSync(path.join(home4, "overlay"), { recursive: true });
	fs.writeFileSync(path.join(home4, "overlay", "dirty.json"), "{}\n");
	assert.equal(migrateProvenLegacyProjects(home4, repoDir), true);
	assert.equal(commitFiles(home4, "HEAD").some((f) => f.toLowerCase().startsWith("overlay/")), false);
	assert.equal(fs.existsSync(path.join(home4, "projects", "_merged", legacyName)), true);
});

test("Row 3 & Scenario 2-7(c): [ab].md is committed literally with a.md present, and top-level memory-meta.json is committed by commitPendingChanges", async () => {
	const home = freshRepo();
	const cwd = tmpDir("xmem-work-");

	await applyWrite(home, { scope: "global", target: "notes/a.md", action: "add", text: "Note A\nbody a", cwd });
	const res = await applyWrite(home, { scope: "global", target: "notes/[ab].md", action: "add", text: "Bracket\nliteral bracket body", cwd });
	assert.equal(res.file, "global/notes/[ab].md");
	assert.deepEqual(commitFiles(home, res.commit), ["global/notes/[ab].md"]);
	assert.match(readNote(home, "global", cwd, "[ab].md"), /literal bracket body/);
	assert.doesNotMatch(readNote(home, "global", cwd, "a.md"), /literal bracket body/);

	// Archiving [ab].md also preserves literal path handling
	const arch = await applyBatch(home, [{ scope: "global", target: "notes/[ab].md", action: "archive", cwd }], {
		message: "memory: archive bracket",
	});
	assert.deepEqual(commitFiles(home, arch.commit), ["global/notes/archive/[ab].md"]);

	// Top-level memory file outside global/ and projects/ is committed by commitPendingChanges
	fs.writeFileSync(path.join(home, "memory-meta.json"), '{"format":1}\n');
	const res2 = await applyWrite(home, { scope: "global", target: "notes/after-meta.md", action: "add", text: "After meta\nbody", cwd });
	assert.deepEqual(commitFiles(home, res2.commit), ["global/notes/after-meta.md"]);
	assert.deepEqual(commitFiles(home, "HEAD~1"), ["memory-meta.json"]);
	assert.equal(git(home, "log", "-1", "--skip=1", "--format=%s"), "xiegent-memory: commit pending changes before write");
	assert.equal(git(home, "ls-files", "--", "memory-meta.json"), "memory-meta.json");
});

test("Row 4 & Scenario 8-1: secret files at root and under global/ are never staged or committed and error names rules without content", async () => {
	// Root secret files + clean pending file to verify git add -A does not run over them
	const homeRoot = freshRepo();
	const cwd = tmpDir("xmem-work-");
	const rootCanary = "CANARY_SECRET_ROOT_987654";
	const rootFiles = [
		["auth.json", "*auth*.json"],
		[".env", ".env"],
		[".xiegent-env-state.json", ".xiegent-env-state.json"],
		["mcp.local.json", "mcp.local.json"],
	];
	for (const [name] of rootFiles) {
		fs.writeFileSync(path.join(homeRoot, name), `TOKEN=${rootCanary}\n`);
	}
	fs.mkdirSync(path.join(homeRoot, "global", "notes"), { recursive: true });
	fs.writeFileSync(path.join(homeRoot, "global", "notes", "hand.md"), "---\ndescription: hand\n---\nhand\n");

	let rootErr;
	await assert.rejects(
		async () => {
			try {
				await applyBatch(homeRoot, [{ scope: "global", target: "notes/next.md", action: "add", text: "Next\nbody", cwd }]);
			} catch (e) {
				rootErr = e;
				throw e;
			}
		},
		/secret/i,
	);
	assert.ok(rootErr instanceof Error);
	assert.doesNotMatch(rootErr.message, /CANARY_SECRET_ROOT_987654/);
	for (const [name, rule] of rootFiles) {
		assert.ok(rootErr.message.includes(name), `error should name ${name}`);
		assert.ok(rootErr.message.includes(rule), `error should name rule ${rule}`);
		assert.equal(git(homeRoot, "ls-files", "--", name), "");
		assert.equal(fs.existsSync(path.join(homeRoot, name)), true);
	}
	assert.equal(git(homeRoot, "diff", "--cached", "--name-only"), "");

	// Under global/ + nested untracked dir + pre-staged global/auth.json
	const homeGlobal = freshRepo();
	const globalCanary = "CANARY_SECRET_GLOBAL_543210";
	const globalFiles = [
		["global/auth.json", "*auth*.json"],
		["global/.env", ".env"],
		["global/.xiegent-env-state.json", ".xiegent-env-state.json"],
		["global/mcp.local.json", "mcp.local.json"],
		["global/secrets/.env", ".env"],
	];
	fs.mkdirSync(path.join(homeGlobal, "global", "secrets"), { recursive: true });
	for (const [rel] of globalFiles) {
		fs.writeFileSync(path.join(homeGlobal, rel), `SECRET=${globalCanary}\n`);
	}
	git(homeGlobal, "add", "--", "global/auth.json");
	git(homeGlobal, "add", "-N", "--", "global/.env");

	let globalErr;
	await assert.rejects(
		async () => {
			try {
				await applyBatch(homeGlobal, [{ scope: "global", target: "notes/next.md", action: "add", text: "Next\nbody", cwd }]);
			} catch (e) {
				globalErr = e;
				throw e;
			}
		},
		/secret/i,
	);
	assert.ok(globalErr instanceof Error);
	assert.doesNotMatch(globalErr.message, /CANARY_SECRET_GLOBAL_543210/);
	for (const [rel, rule] of globalFiles) {
		assert.ok(globalErr.message.includes(rel), `error should name ${rel}`);
		assert.ok(globalErr.message.includes(rule), `error should name rule ${rule}`);
		assert.equal(git(homeGlobal, "ls-files", "--", rel), "");
	}
	assert.equal(git(homeGlobal, "diff", "--cached", "--name-only"), "");
});

test("Row 5: plain notes global/notes/oauth-flow.md and projects/demo/notes/token-budget.md commit normally", async () => {
	const home = freshRepo();
	const demoCwd = tmpDir("demo");
	git(demoCwd, "-c", "init.defaultBranch=main", "init", "-q");
	git(demoCwd, "remote", "add", "origin", "https://github.com/example/demo.git");

	const r1 = await applyBatch(home, [
		{ scope: "global", target: "notes/oauth-flow.md", action: "add", text: "OAuth flow\nUses PKCE without storing tokens.", cwd: demoCwd },
		{ scope: "project", target: "notes/token-budget.md", action: "add", text: "Token budget\nKeep context below 8k.", cwd: demoCwd },
	]);
	assert.deepEqual(commitFiles(home, r1.commit).sort(), [
		"global/notes/oauth-flow.md",
		"projects/demo-1491b3f0/meta.json",
		"projects/demo-1491b3f0/notes/token-budget.md",
	]);

	// Also verify literal projects/demo/notes/token-budget.md via commitPendingChanges
	fs.mkdirSync(path.join(home, "projects", "demo", "notes"), { recursive: true });
	fs.writeFileSync(path.join(home, "projects", "demo", "notes", "token-budget.md"), "---\ndescription: budget\n---\n4k per turn\n");
	await applyWrite(home, { scope: "global", target: "notes/after-plain.md", action: "add", text: "After\nplain", cwd: demoCwd });
	assert.deepEqual(commitFiles(home, "HEAD~1"), ["projects/demo/notes/token-budget.md"]);
});

