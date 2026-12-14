import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { gitLifecycleExtension } from "../extensions/xiegent-ux/git-lifecycle/index.ts";
import { tmpDir } from "./tmp.mjs";

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8", stdio: "pipe" }).trim();
}

function fixture() {
	const root = tmpDir("xg-archive-");
	const repo = path.join(root, "main");
	const home = path.join(root, "home");
	const branch = process.platform === "win32" ? "topic/stale&" : "topic/<stale>&";
	const name = process.platform === "win32" ? "stale & old" : "stale <old>&'";
	const wt = path.join(home, "orca", "workspaces", "repo", name);
	const backup = path.join(home, ".xiegent", "backups", "worktrees");
	fs.mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.email", "test@example.invalid");
	git(repo, "config", "user.name", "test");
	git(repo, "config", "commit.gpgsign", "false");
	git(repo, "config", "core.autocrlf", "false");
	fs.writeFileSync(path.join(repo, "tracked.txt"), "before\n");
	fs.writeFileSync(path.join(repo, ".gitignore"), "local.notes\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "base");
	git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
	git(repo, "worktree", "add", "-qb", branch, wt);
	git(wt, "commit", "--allow-empty", "-qm", "local commit");
	fs.writeFileSync(path.join(wt, "tracked.txt"), "after\n");
	const binary = Buffer.from([0, 255, 1, 128]);
	fs.writeFileSync(path.join(wt, "new.bin"), binary);
	const deps = path.join(root, "deps");
	fs.mkdirSync(deps);
	fs.writeFileSync(path.join(deps, "keep"), "not part of the worktree");
	const link = path.join(wt, "node_modules");
	fs.symlinkSync(deps, link, process.platform === "win32" ? "junction" : "dir");
	return { root, repo, home, branch, name, wt, backup, deps, link, binary };
}

function wire(fx, { cwd = fx.repo, hasUI = true, confirm = () => true, opts = {} } = {}) {
	const commands = new Map();
	gitLifecycleExtension({ home: fx.home, ...opts })({ on() {}, registerCommand: (name, command) => commands.set(name, command) });
	assert.ok(commands.has("worktrees"), "/worktrees is registered");
	const notices = [], confirmations = [];
	const ctx = { cwd, hasUI, ui: {
		notify: (message) => notices.push(message),
		confirm: async (...args) => { confirmations.push(args.join("\n")); return confirm(...args); },
	} };
	const run = (args = "") => commands.get("worktrees").handler(args, ctx);
	return { notices, confirmations, run, archive: () => run(`archive ${fx.name}`) };
}

test("/worktrees lists both worktrees and their local changes without writing the index", async () => {
	const fx = fixture();
	const index = git(fx.wt, "rev-parse", "--path-format=absolute", "--git-path", "index");
	const before = fs.statSync(index);
	const ui = wire(fx);
	await ui.run();
	const listing = ui.notices.join("\n");
	assert.match(listing, /main.*0 uncommitted.*0 unpushed/);
	const entry = listing.split("\n").find((line) => line.includes(fx.name));
	assert.ok(entry?.includes(fx.branch), listing);
	assert.match(entry, /2 uncommitted.*1 unpushed/);
	assert.equal(fs.statSync(index).mtimeMs, before.mtimeMs);
	assert.ok(!fs.existsSync(fx.backup));
});

test("/worktrees archive saves a restorable binary patch and only removes the confirmed worktree", async () => {
	const fx = fixture();
	git(fx.wt, "add", "tracked.txt");
	fs.writeFileSync(path.join(fx.wt, "local.notes"), "ignored but not disposable\n");
	const index = git(fx.wt, "rev-parse", "--path-format=absolute", "--git-path", "index");
	const before = fs.readFileSync(index);
	const ui = wire(fx, { confirm: () => {
		assert.deepEqual(fs.readFileSync(index), before);
		assert.ok(fs.lstatSync(fx.link).isSymbolicLink());
		assert.equal(fs.readdirSync(fx.backup).length, 1);
		return true;
	} });
	await ui.archive();
	assert.equal(ui.confirmations.length, 1, ui.notices.join("\n"));
	const [file] = fs.readdirSync(fx.backup);
	assert.ok(file.startsWith(`${fx.name}-`));
	assert.match(file, /-\d{8}-\d{6}\.patch$/);
	const patch = path.join(fx.backup, file);
	const content = fs.readFileSync(patch, "utf8");
	assert.match(content, /GIT binary patch/);
	assert.doesNotMatch(content, /node_modules/);
	assert.ok(ui.confirmations[0].includes(patch));
	assert.match(ui.confirmations[0], /3 (?:uncommitted )?files/);
	assert.ok(!fs.existsSync(fx.wt), ui.notices.join("\n"));
	assert.equal(fs.readFileSync(path.join(fx.deps, "keep"), "utf8"), "not part of the worktree");
	assert.match(ui.notices.join("\n"), /git worktree add.*\ngit .*apply --index.*\n.*Orca/);
	git(fx.repo, "worktree", "add", "--", fx.wt, fx.branch);
	git(fx.wt, "apply", "--index", "--", patch);
	assert.equal(fs.readFileSync(path.join(fx.wt, "tracked.txt"), "utf8"), "after\n");
	assert.deepEqual(fs.readFileSync(path.join(fx.wt, "new.bin")), fx.binary);
	assert.equal(fs.readFileSync(path.join(fx.wt, "local.notes"), "utf8"), "ignored but not disposable\n");
});

test("archive rejects missing, ambiguous and path-like names and protects main, cwd and live leases", async () => {
	const fx = fixture();
	const ui = wire(fx);
	for (const input of ["missing", "../stale", "a/b", "a\\b", "a..b", "main"]) await ui.run(`archive ${input}`);
	assert.match(ui.notices[0], /not found/i);
	for (const notice of ui.notices.slice(1, 5)) assert.match(notice, /not a path/i);
	assert.match(ui.notices[5], /main worktree/i);
	const nested = path.join(fx.wt, "subdir");
	fs.mkdirSync(nested);
	const current = wire(fx, { cwd: nested });
	await current.archive();
	assert.match(current.notices[0], /current worktree/i);
	const leases = path.join(fx.repo, ".git", "xiegent-leases");
	fs.mkdirSync(leases);
	fs.writeFileSync(path.join(leases, "live.json"), JSON.stringify({ v: 1, pid: process.pid, cwd: nested, paths: [], branches: [] }));
	await ui.archive();
	assert.match(ui.notices.at(-1), /active/i);
	const duplicate = path.join(fx.root, fx.name);
	git(fx.repo, "worktree", "add", "-qb", "duplicate", duplicate);
	await ui.archive();
	assert.match(ui.notices.at(-1), /ambiguous/i);
	assert.equal(ui.confirmations.length + current.confirmations.length, 0);
	assert.ok(!fs.existsSync(fx.backup));
	assert.ok(fs.existsSync(fx.wt) && fs.existsSync(duplicate));
});

test("no UI, backup I/O failure, and declined confirmation preserve the worktree and link", async () => {
	const fx = fixture();
	const noUI = wire(fx, { hasUI: false });
	await noUI.archive();
	assert.match(noUI.notices[0], /requires.*confirmation/i);
	assert.equal(noUI.confirmations.length, 0);
	assert.ok(!fs.existsSync(fx.backup));
	fs.mkdirSync(path.dirname(fx.backup), { recursive: true });
	fs.writeFileSync(fx.backup, "not a directory");
	const failed = wire(fx);
	await failed.archive();
	assert.match(failed.notices[0], /EEXIST|ENOTDIR/);
	assert.equal(failed.confirmations.length, 0);
	fs.rmSync(fx.backup);
	const declined = wire(fx, { confirm: () => false });
	await declined.archive();
	assert.equal(declined.confirmations.length, 1);
	assert.match(declined.notices[0], /cancelled/i);
	assert.ok(fs.lstatSync(fx.link).isSymbolicLink());
});

test("a failed or ineffective node_modules unlink never permits worktree removal", async () => {
	const fx = fixture();
	const method = process.platform === "win32" ? "rmdirSync" : "unlinkSync";
	for (const [i, fail] of [true, false].entries()) {
		const ui = wire(fx, { opts: { now: () => 1700000000000 + i * 1000, fsOps: {
			[method](p, ...args) {
				if (path.resolve(p) !== fx.link) return fs[method](p, ...args);
				if (fail) throw new Error("simulated unlink failure");
			},
		} } });
		await ui.archive();
		assert.equal(ui.confirmations.length, 1, ui.notices.join("\n"));
		assert.match(ui.notices[0], /unlink/i);
		assert.ok(fs.lstatSync(fx.link).isSymbolicLink());
		assert.ok(fs.readdirSync(fx.backup).length > i);
	}
});

test("archive does not remove a worktree if its saved patch no longer matches", async () => {
	const fx = fixture();
	const ui = wire(fx, { confirm: () => {
		const [file] = fs.readdirSync(fx.backup);
		fs.truncateSync(path.join(fx.backup, file));
		return true;
	} });
	await ui.archive();
	assert.match(ui.notices[0], /patch verification failed/i);
	assert.ok(fs.lstatSync(fx.link).isSymbolicLink());
});

test("changes made while confirmation is open are not removed using an older patch", async () => {
	const fx = fixture();
	const ui = wire(fx, { confirm: () => {
		fs.writeFileSync(path.join(fx.wt, "tracked.txt"), "changed during confirmation\n");
		return true;
	} });
	await ui.archive();
	assert.match(ui.notices[0], /changed during confirmation/i);
	assert.ok(fs.lstatSync(fx.link).isSymbolicLink());
	assert.equal(fs.readFileSync(path.join(fx.wt, "tracked.txt"), "utf8"), "changed during confirmation\n");
});
