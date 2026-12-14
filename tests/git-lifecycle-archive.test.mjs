import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { gitLifecycleExtension } from "../extensions/xiegent-ux/git-lifecycle/index.ts";
import { defaultExecRunner } from "../extensions/shared/git-lifecycle.ts";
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
	const commands = new Map(), handlers = new Map();
	const exec = (bin, args, options) => bin === "gh"
		? Promise.resolve({ code: 0, stdout: "[]", stderr: "" }) : defaultExecRunner(bin, args, options);
	gitLifecycleExtension({ home: fx.home, exec, ...opts })({
		on: (name, handler) => handlers.set(name, handler), registerCommand: (name, command) => commands.set(name, command),
	});
	assert.ok(commands.has("worktrees"), "/worktrees is registered");
	const notices = [], confirmations = [], badges = [];
	const ctx = { cwd, hasUI, ui: {
		notify: (message) => notices.push(message),
		confirm: async (...args) => { confirmations.push(args.join("\n")); return confirm(...args); },
		setStatus: (_key, badge) => badges.push(badge),
	} };
	const run = (args = "") => commands.get("worktrees").handler(args, ctx);
	return { notices, confirmations, badges, run, archive: () => run(`archive ${fx.name}`),
		start: () => handlers.get("session_start")({ reason: "startup" }, ctx),
		prompt: () => handlers.get("before_agent_start")({ messageType: "user", prompt:
			"설정 화면의 렌더링 지연을 없애줘. 대상은 src/settings.ts이고 공개 API는 바꾸지 말고 npm test로 확인해줘." }, ctx),
	};
}

function archivedFolder(fx) {
	const name = fs.readdirSync(fx.backup, { withFileTypes: true }).find((entry) => entry.isDirectory())?.name;
	assert.ok(name, "the original worktree must exist in the backup folder");
	assert.match(name, /-\d{8}-\d{6}$/);
	return path.join(fx.backup, name);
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
	assert.ok(entry.endsWith(` → /worktrees archive ${fx.name}`), entry);
	assert.equal(fs.statSync(index).mtimeMs, before.mtimeMs);
	assert.ok(!fs.existsSync(fx.backup));
});

test("/worktrees list suggests archive only for uncommitted linked rows whose name archive accepts", async () => {
	const fx = fixture();
	const clean = path.join(fx.root, "clean-wt");
	const dotted = path.join(fx.root, "dotted..wt");
	git(fx.repo, "worktree", "add", "-qb", "clean-topic", clean);
	git(fx.repo, "worktree", "add", "-qb", "dotted-topic", dotted);
	fs.writeFileSync(path.join(dotted, "x.txt"), "x\n");
	fs.writeFileSync(path.join(fx.repo, "main-change.txt"), "x\n");
	const ui = wire(fx);
	await ui.run();
	const rows = ui.notices.join("\n").split("\n");
	const row = (name) => rows.find((line) => line.startsWith(`${name} (`)) ?? assert.fail(`no row for ${name}: ${rows.join("\n")}`);
	assert.match(row(fx.name), /2 uncommitted files, 1 unpushed commits → \/worktrees archive /);
	assert.match(row("clean-wt"), /0 uncommitted files, 0 unpushed commits$/);
	assert.match(row("dotted..wt"), /1 uncommitted files, 0 unpushed commits$/, "archive rejects names containing ..");
	assert.match(row("main"), /1 uncommitted files, 0 unpushed commits$/, "archive refuses the main worktree");
	assert.equal(rows.filter((line) => line.includes("→ /worktrees archive ")).length, 1, rows.join("\n"));

	git(fx.repo, "worktree", "add", "-qb", "duplicate", path.join(fx.root, fx.name));
	await ui.run();
	const ambiguous = ui.notices.at(-1);
	assert.ok(ambiguous.includes(`${fx.name} (${fx.branch}): 2 uncommitted files, 1 unpushed commits`), ambiguous);
	assert.ok(!ambiguous.includes(`→ /worktrees archive ${fx.name}`), ambiguous);
});

test("/worktrees archive saves a restorable binary patch and only removes the confirmed worktree", async () => {
	const fx = fixture();
	git(fx.wt, "add", "tracked.txt");
	fs.writeFileSync(path.join(fx.wt, "local.notes"), "ignored but not disposable\n");
	const index = git(fx.wt, "rev-parse", "--path-format=absolute", "--git-path", "index");
	const before = fs.readFileSync(index);
	const gitDir = path.dirname(index);
	const peer = path.join(fx.root, "peer");
	git(fx.repo, "worktree", "add", "-qb", "peer", peer);
	const peerStatus = git(peer, "status", "--porcelain");
	const missing = path.join(fx.root, "missing");
	git(fx.repo, "worktree", "add", "-qb", "missing", missing);
	fs.renameSync(missing, `${missing}-moved`);
	const ui = wire(fx, { confirm: () => {
		assert.deepEqual(fs.readFileSync(index), before);
		assert.ok(fs.lstatSync(fx.link).isSymbolicLink());
		assert.equal(fs.readdirSync(fx.backup).length, 1);
		return true;
	} });
	await ui.archive();
	assert.equal(ui.confirmations.length, 1, ui.notices.join("\n"));
	const file = fs.readdirSync(fx.backup).find((name) => name.endsWith(".patch"));
	assert.ok(file?.startsWith(`${fx.name}-`));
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
	const folder = archivedFolder(fx);
	assert.ok(!fs.lstatSync(path.join(folder, "node_modules"), { throwIfNoEntry: false }));
	assert.ok(ui.notices[0].includes(folder));
	const registered = git(fx.repo, "worktree", "list", "--porcelain");
	assert.ok(!registered.split("\n").includes(`branch refs/heads/${fx.branch}`));
	assert.match(registered, /branch refs\/heads\/peer/);
	assert.match(registered, /branch refs\/heads\/missing/);
	assert.equal(git(peer, "status", "--porcelain"), peerStatus);
	const patchRestore = path.join(fx.root, "patch-restore");
	git(fx.repo, "worktree", "add", "--detach", "--", patchRestore, fx.branch);
	git(patchRestore, "apply", "--index", "--", patch);
	assert.equal(fs.readFileSync(path.join(patchRestore, "tracked.txt"), "utf8"), "after\n");
	assert.deepEqual(fs.readFileSync(path.join(patchRestore, "new.bin")), fx.binary);
	assert.equal(fs.readFileSync(path.join(patchRestore, "local.notes"), "utf8"), "ignored but not disposable\n");

	// Move back the original folder and its Git registration, not just the convenience patch.
	const metadata = path.join(fx.repo, ".git", "xiegent-archived-worktrees");
	const [savedRegistration] = fs.readdirSync(metadata);
	fs.renameSync(folder, fx.wt);
	fs.renameSync(path.join(metadata, savedRegistration), gitDir);
	assert.deepEqual(fs.readFileSync(index), before);
	assert.equal(git(fx.wt, "branch", "--show-current"), fx.branch);
	assert.deepEqual(fs.readFileSync(path.join(fx.wt, "new.bin")), fx.binary);
});

test("archive restores the staged version separately from the working file after Git GC", async () => {
	const fx = fixture();
	const file = path.join(fx.wt, "tracked.txt");
	fs.unlinkSync(path.join(fx.wt, "new.bin"));
	fs.writeFileSync(file, "staged A\n");
	git(fx.wt, "add", "tracked.txt");
	// The worktree matches HEAD; only the staged version differs.
	fs.writeFileSync(file, "before\n");
	const blob = git(fx.wt, "rev-parse", ":tracked.txt");
	const head = git(fx.wt, "rev-parse", "HEAD");
	const ui = wire(fx);
	await ui.archive();
	const notice = ui.notices.join("\n");
	assert.ok(!fs.existsSync(fx.wt), notice);

	const gitDir = path.join(fx.repo, ".git");
	const past = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
	fs.utimesSync(path.join(gitDir, "objects", blob.slice(0, 2), blob.slice(2)), past, past);
	git(fx.repo, "gc", "--prune=now");
	const registrations = path.join(gitDir, "worktrees");
	// Some Git versions leave the empty registration parent behind.
	if (fs.existsSync(registrations)) fs.rmdirSync(registrations);

	const restore = [...notice.matchAll(/^(mv --|mkdir -p --) (.*)$/gm)];
	assert.deepEqual(restore.map(([, cmd]) => cmd), ["mv --", "mkdir -p --", "mv --"], notice);
	for (const [, cmd, args] of restore) {
		const [from, to] = [...args.matchAll(/'((?:[^']|'\\'')*)'/g)].map(([, value]) => value.replaceAll("'\\''", "'"));
		if (cmd === "mkdir -p --") fs.mkdirSync(from, { recursive: true });
		else fs.renameSync(from, to);
	}
	assert.ok(git(fx.wt, "write-tree"));
	assert.equal(git(fx.wt, "show", ":tracked.txt"), "staged A");
	assert.equal(fs.readFileSync(file, "utf8"), "before\n");
	const ref = notice.match(/^Index archive ref: (refs\/xiegent-archive\/.+)$/m)?.[1];
	assert.ok(ref, notice);
	assert.equal(git(fx.wt, "rev-parse", `${ref}^`), head);
	assert.match(notice, /git -C .* read-tree /);
	git(fx.wt, "reset", "--mixed", "HEAD");
	git(fx.wt, "read-tree", ref);
	assert.equal(git(fx.wt, "show", ":tracked.txt"), "staged A");
});

test("archive blocks external staging after copying the index and saves the same tree", async () => {
	const fx = fixture();
	const file = path.join(fx.wt, "tracked.txt");
	const index = git(fx.wt, "rev-parse", "--path-format=absolute", "--git-path", "index");
	fs.unlinkSync(path.join(fx.wt, "new.bin"));
	fs.writeFileSync(file, "staged A\n");
	git(fx.wt, "add", "tracked.txt");
	fs.writeFileSync(file, "before\n");
	let confirmed = false;
	let stagingError = "";
	const ui = wire(fx, { confirm: () => (confirmed = true), opts: { fsOps: {
		copyFileSync(from, to, mode) {
			fs.copyFileSync(from, to, mode);
			if (!confirmed || path.resolve(from) !== path.resolve(index)) return;
			fs.writeFileSync(file, "staged B\n");
			try {
				git(fx.wt, "add", "tracked.txt");
			} catch (e) {
				stagingError = e.stderr;
			} finally {
				fs.writeFileSync(file, "before\n");
			}
		},
	} } });
	await ui.archive();
	const notice = ui.notices.join("\n");
	const registration = notice.match(/^Git registration backup: (.+)$/m)?.[1];
	const ref = notice.match(/^Index archive ref: (refs\/xiegent-archive\/.+)$/m)?.[1];
	assert.ok(registration && ref, notice);
	assert.ok(!fs.existsSync(`${index}.lock`));
	assert.ok(!fs.existsSync(path.join(registration, "index.lock")));
	fs.renameSync(archivedFolder(fx), fx.wt);
	fs.renameSync(registration, path.dirname(index));
	assert.equal(git(fx.wt, "write-tree"), git(fx.wt, "rev-parse", `${ref}^{tree}`));
	assert.equal(git(fx.wt, "show", ":tracked.txt"), "staged A");
	assert.match(stagingError, /index\.lock.*File exists/i);
});

test("archive refuses to move a worktree with an existing Git index lock", async () => {
	const fx = fixture();
	const indexLock = `${git(fx.wt, "rev-parse", "--path-format=absolute", "--git-path", "index")}.lock`;
	const registered = git(fx.repo, "worktree", "list", "--porcelain");
	fs.writeFileSync(indexLock, "another Git operation", { flag: "wx" });
	const ui = wire(fx);
	await ui.archive();
	assert.match(ui.notices[0], /EEXIST.*index\.lock/);
	assert.equal(fs.readFileSync(indexLock, "utf8"), "another Git operation");
	assert.ok(fs.lstatSync(fx.link).isSymbolicLink());
	assert.equal(git(fx.repo, "worktree", "list", "--porcelain"), registered);
});

test("archive leaves the worktree and registration in place if the index becomes unmerged", async () => {
	const fx = fixture();
	git(fx.wt, "commit", "-qam", "linked edit");
	fs.writeFileSync(path.join(fx.repo, "tracked.txt"), "main edit\n");
	git(fx.repo, "commit", "-qam", "main edit");
	const registered = git(fx.repo, "worktree", "list", "--porcelain");
	const ui = wire(fx, { confirm: () => {
		assert.throws(() => git(fx.wt, "merge", "--no-edit", "main"));
		assert.ok(git(fx.wt, "ls-files", "--unmerged"));
		return true;
	} });
	await ui.archive();
	assert.equal(ui.confirmations.length, 1);
	assert.match(ui.notices[0], /unmerged/i);
	assert.ok(fs.lstatSync(fx.link).isSymbolicLink());
	assert.equal(git(fx.repo, "worktree", "list", "--porcelain"), registered);
	assert.ok(git(fx.wt, "ls-files", "--unmerged"));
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

test("a refused directory or registration move restores the worktree and dependency link", async () => {
	const fx = fixture();
	const gitDir = git(fx.wt, "rev-parse", "--path-format=absolute", "--git-dir");
	const indexLock = path.join(gitDir, "index.lock");
	const registered = git(fx.repo, "worktree", "list", "--porcelain");
	for (const [i, denied] of [fx.wt, gitDir].entries()) {
		const ui = wire(fx, { opts: { now: () => 1700000000000 + i * 1000, fsOps: { renameSync(from, to) {
			if (path.resolve(from) === path.resolve(denied)) {
				assert.ok(!fs.existsSync(fx.link), "unlink must precede the move");
				assert.ok(fs.existsSync(indexLock), "the index must stay locked through both moves");
				throw Object.assign(new Error("EXDEV: cross-device move"), { code: "EXDEV" });
			}
			return fs.renameSync(from, to);
		} } } });
		await ui.archive();
		assert.match(ui.notices[0], /EXDEV/);
		assert.ok(!fs.existsSync(indexLock));
		assert.equal(fs.realpathSync(fx.link), fs.realpathSync(fx.deps));
		assert.equal(fs.readFileSync(path.join(fx.wt, "tracked.txt"), "utf8"), "after\n");
		assert.equal(git(fx.repo, "worktree", "list", "--porcelain"), registered);
		assert.ok(!fs.readdirSync(fx.backup, { withFileTypes: true }).some((entry) => entry.isDirectory()));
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

test("archive preserves bytes discarded by a Git clean filter", async () => {
	const fx = fixture();
	fs.writeFileSync(path.join(fx.wt, ".gitattributes"), "*.txt filter=drop\n");
	git(fx.repo, "config", "filter.drop.clean", "sed '/^LOCAL_ONLY=/d'");
	git(fx.repo, "config", "filter.drop.required", "true");
	const original = "before\nLOCAL_ONLY=keep-me\nnew-line\n";
	fs.writeFileSync(path.join(fx.wt, "tracked.txt"), original);
	const ui = wire(fx);
	await ui.archive();
	assert.ok(!fs.existsSync(fx.wt), ui.notices.join("\n"));
	const patch = fs.readdirSync(fx.backup).find((name) => name.endsWith(".patch"));
	assert.doesNotMatch(fs.readFileSync(path.join(fx.backup, patch), "utf8"), /LOCAL_ONLY/);
	assert.equal(fs.readFileSync(path.join(archivedFolder(fx), "tracked.txt"), "utf8"), original);
});

test("archive preserves writes made during confirmation and immediately before the move", async () => {
	const fx = fixture();
	const ui = wire(fx, { confirm: () => {
		fs.writeFileSync(path.join(fx.wt, "tracked.txt"), "changed during confirmation\n");
		return true;
	}, opts: { fsOps: { renameSync(from, to) {
		if (path.resolve(from) === fx.wt) fs.writeFileSync(path.join(from, "new.bin"), "last edit\n");
		fs.renameSync(from, to);
	} } } });
	await ui.archive();
	assert.ok(!fs.existsSync(fx.wt), ui.notices.join("\n"));
	const folder = archivedFolder(fx);
	assert.ok(!fs.existsSync(path.join(folder, "node_modules")));
	assert.equal(fs.readFileSync(path.join(folder, "tracked.txt"), "utf8"), "changed during confirmation\n");
	assert.equal(fs.readFileSync(path.join(folder, "new.bin"), "utf8"), "last edit\n");
});

test("archive refreshes stale drift before the next prompt", async () => {
	const fx = fixture();
	const state = {};
	const ui = wire(fx, { opts: { state } });
	await ui.start();
	await state.inFlight;
	assert.match(ui.badges.at(-1), /미커밋 wt 1/);
	await ui.archive();
	assert.ok(!fs.existsSync(fx.wt), ui.notices.join("\n"));
	assert.equal(await ui.prompt(), undefined, "the removed worktree must not appear in drift");
	assert.equal(ui.badges.at(-1), undefined);
});
