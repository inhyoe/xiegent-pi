// The shared node_modules cache helper (#155, docs/specs/2026-12-14-shared-node-modules-design.md R1-R4) in temp homes
// with real git worktrees and links. Trusted platform capabilities are injected through runSharedNodeModules; the CLI
// in this checkout has none, so it never links the cache or starts npm. No test installs anything or writes outside its temp dirs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { offlineNpmInstaller, runSharedNodeModules, sha256, windowsPublication } from "../scripts/shared-node-modules.mjs";
import { linkSharedNodeModules } from "../extensions/xiegent-task/worktree.ts";
import { tmpDir } from "./tmp.mjs";

const tmp = tmpDir("xg-shared-nm-");
const script = fileURLToPath(new URL("../scripts/shared-node-modules.mjs", import.meta.url));
const win = process.platform === "win32";
const JSON_LF = '{\n  "name": "x"\n}\n';
const LOCK_LF = '{\n  "lockfileVersion": 3\n}\n';
const crlf = (s) => s.replace(/\n/g, "\r\n");
let seq = 0;

/** A live checkout `<home>/xiegent-pi` with both manifests committed, and a helper adding worktrees of it. */
function fixture(home = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "home-"))), { json = JSON_LF, lock = LOCK_LF } = {}) {
	const live = path.join(home, "xiegent-pi");
	fs.mkdirSync(live, { recursive: true });
	const g = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString();
	g(live, "init", "-q", "-b", "main");
	for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "t"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) g(live, "config", k, v);
	fs.writeFileSync(path.join(live, "package.json"), json);
	fs.writeFileSync(path.join(live, "package-lock.json"), lock);
	g(live, "add", "-A");
	g(live, "commit", "-q", "-m", "base");
	const add = (name, files) => {
		const wt = path.join(home, ".xiegent-worktrees", "xiegent-pi", `${name}${++seq}`);
		g(live, "worktree", "add", "-q", "-b", `b${seq}`, wt);
		for (const [f, bytes] of Object.entries(files ?? {})) fs.writeFileSync(path.join(wt, f), bytes);
		return wt;
	};
	const root = path.join(home, ".xiegent-worktrees", ".node_modules");
	return { home, live, add, root, hash: sha256(Buffer.from(lock)), base: { packageJson: Buffer.from(json), packageLock: Buffer.from(lock) } };
}

/** A fake verified installer: records each launch and fills `<cwd>/node_modules`; `hold` keeps it running until released. */
function installer({ code = 0, hold = false } = {}) {
	const calls = [];
	let release = () => {};
	const done = hold ? new Promise((r) => (release = () => r(code))) : Promise.resolve(code);
	return {
		calls,
		release: () => release(),
		launch(opts) {
			calls.push(opts);
			fs.mkdirSync(path.join(opts.cwd, "node_modules", "pkg"), { recursive: true });
			fs.writeFileSync(path.join(opts.cwd, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
			return { pid: 4242, exit: done };
		},
	};
}

const trusted = (fx, over = {}) => ({
	home: fx.home,
	baseline: () => fx.base,
	policy: { crlf: false },
	protection: { verifyEntry: () => true, verifyRoot: () => true, protect: () => true },
	network: { isolated: true, env: {} },
	startId: (pid) => `start-${pid}`,
	pidAlive: () => true,
	installer: installer(),
	...over,
});
const real = (p) => fs.realpathSync.native(p);
const isLink = (p) => {
	try {
		return fs.lstatSync(p).isSymbolicLink();
	} catch {
		return false;
	}
};
const leftovers = (wt) => fs.readdirSync(wt).filter((n) => /^node_modules\.(next|prev)-/.test(n));

test("populate rejects a malformed or mismatched hash before any lock or staging path exists, and never starts npm", async () => {
	const fx = fixture();
	const wt = fx.add("bogus");
	const deps = trusted(fx);
	for (const hash of ["abc", fx.hash.toUpperCase(), `${fx.hash.slice(0, 63)}/`, `${fx.hash}\n`, `..${path.sep}${fx.hash.slice(3)}`, "0".repeat(64)]) {
		assert.deepEqual(await runSharedNodeModules("populate", wt, hash, deps), { code: 12, hash: "" }, JSON.stringify(hash));
	}
	assert.equal(fs.existsSync(fx.root), false, "no shared root, lock or staging was written");
	assert.equal(deps.installer.calls.length, 0);
});

test("two workers on one hash: one npm call in a staging folder under the shared root; link is 10 before publication and 0 after", async () => {
	const fx = fixture();
	const wt = fx.add("pop");
	const npm = installer({ hold: true });
	const deps = trusted(fx, { installer: npm });
	const first = runSharedNodeModules("populate", wt, fx.hash, deps);
	assert.equal(npm.calls.length, 1, "the first worker launched npm and waits for it");
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, deps)).code, 10, "the second worker sees the live owner");
	assert.deepEqual(await runSharedNodeModules("link", wt, undefined, deps), { code: 10, hash: fx.hash }, "an unpublished staging folder is not linkable");
	assert.equal(fs.existsSync(path.join(wt, "node_modules")), false);
	npm.release();
	assert.equal((await first).code, 0);
	const call = npm.calls[0];
	assert.ok(call.cwd.startsWith(path.join(fx.root, `${fx.hash}.tmp-`)), call.cwd);
	assert.deepEqual(call.args, ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
	assert.equal(call.windowsHide, true);
	assert.equal(fs.existsSync(call.cwd), false, "the staging folder was renamed into place");
	assert.equal(fs.existsSync(path.join(fx.root, `${fx.hash}.lock`)), false, "the lock is released");
	const nm = path.join(fx.root, fx.hash, "node_modules");
	assert.deepEqual(await runSharedNodeModules("link", wt, undefined, deps), { code: 0, hash: fx.hash });
	assert.ok(isLink(path.join(wt, "node_modules")));
	assert.equal(real(path.join(wt, "node_modules")), real(nm));
	assert.equal((await runSharedNodeModules("link", wt, undefined, deps)).code, 0, "a verified identical link is kept as is");
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, deps)).code, 0);
	assert.equal(npm.calls.length, 1, "a verified entry needs no npm call");
	assert.equal(fs.readFileSync(path.join(fx.live, "package-lock.json"), "utf8"), LOCK_LF, "the live checkout is unchanged");
});

test("populate fails closed without each trusted capability, on an unapproved pair, and when npm fails", async () => {
	const fx = fixture();
	const wt = fx.add("closed");
	const cases = {
		baseline: { baseline: () => undefined },
		installer: { installer: undefined },
		network: { network: { isolated: false } },
		protection: { protection: undefined },
		root: { protection: { verifyEntry: () => true, verifyRoot: () => false, protect: () => true } },
		startId: { startId: () => undefined },
		pair: { baseline: () => ({ packageJson: Buffer.from('{"name":"y"}\n'), packageLock: fx.base.packageLock }) },
	};
	for (const [name, over] of Object.entries(cases)) {
		const npm = installer();
		assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx, { installer: npm, ...over }))).code, 12, name);
		assert.equal(npm.calls.length, 0, `${name}: no npm call`);
		assert.equal(fs.existsSync(path.join(fx.root, fx.hash)), false, `${name}: nothing published`);
	}
	const failing = installer({ code: 1 });
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx, { installer: failing }))).code, 12);
	assert.equal(failing.calls.length, 1);
	assert.equal(fs.existsSync(path.join(fx.root, fx.hash)), false, "a failed install is not published");
	assert.equal(fs.existsSync(path.join(fx.root, `${fx.hash}.lock`)), false);
	assert.deepEqual(await runSharedNodeModules("link", wt, undefined, trusted(fx)), { code: 10, hash: fx.hash });
});

test("link refuses an unprotected, lock-only or redirected entry and never overwrites an existing node_modules", async () => {
	const fx = fixture();
	const wt = fx.add("refuse");
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx))).code, 0);
	const dest = path.join(wt, "node_modules");
	assert.equal((await runSharedNodeModules("link", wt, undefined, trusted(fx, { protection: { verifyEntry: () => false } }))).code, 10, "writable entry");
	assert.equal((await runSharedNodeModules("link", wt, undefined, trusted(fx, { protection: undefined }))).code, 10, "unknown protection");
	assert.equal((await runSharedNodeModules("link", wt, undefined, trusted(fx, { baseline: () => undefined }))).code, 10, "no baseline");
	const entryJson = path.join(fx.root, fx.hash, "package.json");
	fs.writeFileSync(entryJson, '{"name":"lock-only"}\n');
	assert.equal((await runSharedNodeModules("link", wt, undefined, trusted(fx))).code, 10, "lock-only clone");
	fs.writeFileSync(entryJson, JSON_LF);
	assert.equal(fs.existsSync(dest), false);
	fs.mkdirSync(path.join(dest, "own"), { recursive: true });
	assert.equal((await runSharedNodeModules("link", wt, "--replace-legacy", trusted(fx))).code, 12, "a real directory is kept");
	assert.ok(fs.existsSync(path.join(dest, "own")) && !isLink(dest));
	// A redirected shared root: the real cache moved away and a link put in its place.
	const fx2 = fixture();
	const wt2 = fx2.add("redirect");
	assert.equal((await runSharedNodeModules("populate", wt2, fx2.hash, trusted(fx2))).code, 0);
	const moved = path.join(fx2.home, "elsewhere");
	fs.renameSync(fx2.root, moved);
	fs.symlinkSync(moved, fx2.root, win ? "junction" : "dir");
	assert.equal((await runSharedNodeModules("link", wt2, undefined, trusted(fx2))).code, 10);
	assert.equal(fs.existsSync(path.join(wt2, "node_modules")), false);
});

test("a stale lock is reclaimed only for an owner known dead for five minutes; live, unknown, fresh or launching owners keep it", async () => {
	const now = Date.UTC(2026, 11, 19);
	const owner = (phase, ageMs) => ({ pid: 999, startId: "start-999", acquiredAtMs: now - ageMs, phase, installer: phase === "running" ? { pid: 998, startId: "start-998" } : null });
	const cases = [
		["alive", owner("prepared", 6 * 60_000), () => true, 10],
		["unknown", owner("prepared", 6 * 60_000), () => undefined, 10],
		["fresh", owner("prepared", 60_000), () => false, 10],
		["under", owner("prepared", 299_999), () => false, 10],
		["at", owner("prepared", 300_000), () => false, 0],
		["over", owner("prepared", 300_001), () => false, 0],
		["pid-mismatch", { ...owner("prepared", 300_001), pid: 997 }, () => false, 10],
		["invalid-token", owner("prepared", 300_001), () => false, 10],
		["running-live", owner("running", 300_001), (pid) => pid === 998, 10],
		["launching", owner("launching", 6 * 60_000), () => false, 10],
		["dead", owner("prepared", 6 * 60_000), () => false, 0],
		["running-dead", owner("running", 6 * 60_000), (pid) => pid === process.pid, 0],
	];
	for (const [name, data, alive, code] of cases) {
		const fx = fixture();
		const wt = fx.add(name);
		const lock = path.join(fx.root, `${fx.hash}.lock`);
		fs.mkdirSync(lock, { recursive: true });
		const file = path.join(lock, `owner-999-${name === "invalid-token" ? "-".repeat(36) : crypto.randomUUID()}`);
		fs.writeFileSync(file, JSON.stringify(data));
		const npm = installer();
		const deps = trusted(fx, { installer: npm, now: () => now, pid: process.pid, pidAlive: alive });
		assert.equal((await runSharedNodeModules("populate", wt, fx.hash, deps)).code, code, name);
		assert.equal(npm.calls.length, code === 0 ? 1 : 0, name);
		assert.equal(fs.existsSync(file), code !== 0, `${name}: the owner file is ${code === 0 ? "reclaimed" : "kept"}`);
	}
});

test("an approved full CRLF pair installs from CRLF staging under the disk lock hash; an unapproved or mixed pair starts nothing", async () => {
	const fx = fixture();
	const crlfHash = sha256(Buffer.from(crlf(LOCK_LF)));
	const wt = fx.add("crlf", { "package.json": crlf(JSON_LF), "package-lock.json": crlf(LOCK_LF) });
	const npm = installer();
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx, { installer: npm, policy: { crlf: true } }))).code, 12, "the LF blob hash is not the key");
	assert.equal((await runSharedNodeModules("populate", wt, crlfHash, trusted(fx, { installer: npm, policy: { crlf: false } }))).code, 12, "CRLF not approved");
	assert.equal(npm.calls.length, 0);
	assert.equal((await runSharedNodeModules("populate", wt, crlfHash, trusted(fx, { installer: npm, policy: { crlf: true } }))).code, 0);
	assert.equal(npm.calls.length, 1);
	assert.equal(fs.readFileSync(path.join(fx.root, crlfHash, "package-lock.json"), "utf8"), crlf(LOCK_LF));
	assert.notEqual(crlfHash, fx.hash);
	assert.deepEqual(await runSharedNodeModules("link", wt, undefined, trusted(fx, { policy: { crlf: true } })), { code: 0, hash: crlfHash });
	const mixed = fx.add("mixed", { "package.json": crlf(JSON_LF) });
	assert.equal((await runSharedNodeModules("populate", mixed, fx.hash, trusted(fx, { installer: npm, policy: { crlf: true } }))).code, 12);
	assert.equal(npm.calls.length, 1, "a mixed pair starts no npm");
});

test("--replace-legacy swaps only a same-lock legacy link, restores it on a failed rename and refuses a raced link", async () => {
	const fx = fixture();
	const src = fx.add("src");
	fs.mkdirSync(path.join(src, "node_modules", "pkg"), { recursive: true });
	fs.writeFileSync(path.join(src, "node_modules", "sentinel.txt"), "legacy\n");
	const consumer = (name) => {
		const wt = fx.add(name);
		fs.symlinkSync(path.join(src, "node_modules"), path.join(wt, "node_modules"), win ? "junction" : "dir");
		return wt;
	};
	const a = consumer("a");
	assert.equal((await runSharedNodeModules("populate", a, fx.hash, trusted(fx))).code, 0);
	assert.equal((await runSharedNodeModules("link", a, undefined, trusted(fx))).code, 12, "without the option the legacy link stays");
	assert.equal(real(path.join(a, "node_modules")), real(path.join(src, "node_modules")));
	// A failed rename of the new link into place restores the original link.
	let renames = 0;
	const failing = { rename: (from, to) => (++renames === 2 ? (() => { throw new Error("injected"); })() : fs.renameSync(from, to)) };
	assert.equal((await runSharedNodeModules("link", a, "--replace-legacy", trusted(fx, { fsOps: failing }))).code, 12);
	assert.equal(real(path.join(a, "node_modules")), real(path.join(src, "node_modules")), "the original link is restored");
	assert.deepEqual(leftovers(a), []);
	// The link changes between inspection and the swap: nothing is replaced.
	const other = path.join(fx.home, "other-nm");
	fs.mkdirSync(other);
	const racing = {
		symlink: (target, p, type) => {
			fs.symlinkSync(target, p, type);
			if (p.includes(".next-")) {
				fs.rmSync(path.join(a, "node_modules"), { recursive: false, force: true });
				fs.symlinkSync(other, path.join(a, "node_modules"), win ? "junction" : "dir");
			}
		},
	};
	assert.equal((await runSharedNodeModules("link", a, "--replace-legacy", trusted(fx, { fsOps: racing }))).code, 12);
	assert.equal(real(path.join(a, "node_modules")), real(other), "the raced link is left alone");
	assert.deepEqual(leftovers(a), []);
	// The eligible swap: the shared entry replaces the legacy link and the legacy source survives.
	const b = consumer("b");
	assert.equal((await runSharedNodeModules("link", b, "--replace-legacy", trusted(fx))).code, 0);
	assert.equal(real(path.join(b, "node_modules")), real(path.join(fx.root, fx.hash, "node_modules")));
	assert.ok(fs.existsSync(path.join(b, "node_modules", "pkg", "index.js")), "a representative package reads through the new link");
	assert.deepEqual(leftovers(b), []);
	assert.ok(fs.existsSync(path.join(src, "node_modules", "sentinel.txt")), "the legacy source is not deleted");
	const broken = consumer("broken");
	fs.unlinkSync(path.join(fx.root, fx.hash, "node_modules", "pkg", "index.js"));
	assert.equal((await runSharedNodeModules("link", broken, "--replace-legacy", trusted(fx))).code, 12);
	assert.equal(real(path.join(broken, "node_modules")), real(path.join(src, "node_modules")));
	assert.deepEqual(leftovers(broken), []);
	fs.writeFileSync(path.join(fx.root, fx.hash, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
	// A different-lock legacy source is never replaced.
	fs.writeFileSync(path.join(src, "package-lock.json"), '{"lockfileVersion":2}\n');
	const c = consumer("c");
	assert.equal((await runSharedNodeModules("link", c, "--replace-legacy", trusted(fx))).code, 12);
	assert.equal(real(path.join(c, "node_modules")), real(path.join(src, "node_modules")));
});

/** Links whose store install vanishes right after the new link is made; `after` may race another object in first. */
function vanishing(fx, only) {
	const nm = path.join(fx.root, fx.hash, "node_modules");
	const away = path.join(fx.home, `away-${++seq}`);
	const fsOps = (after) => ({
		symlink: (target, p, type) => {
			fs.symlinkSync(target, p, type);
			if (!p.includes(only)) return;
			after?.(p);
			fs.renameSync(nm, away);
		},
	});
	return async (wt, opt, after) => {
		const { code } = await runSharedNodeModules("link", wt, opt, trusted(fx, { fsOps: fsOps(after) }));
		if (fs.existsSync(away)) fs.renameSync(away, nm);
		return code;
	};
}
const dropLink = (p) => (win ? fs.rmdirSync(p) : fs.unlinkSync(p));
const linkType = win ? "junction" : "dir";

test("link removes only its own new link when the install vanishes after linking; raced-in objects stay", async () => {
	const fx = fixture();
	const wt = fx.add("vanish");
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx))).code, 0);
	const dest = path.join(wt, "node_modules");
	const other = path.join(fx.home, "other-nm");
	fs.mkdirSync(other);
	const run = vanishing(fx, "node_modules");
	assert.equal(await run(wt), 12);
	assert.equal(isLink(dest) || fs.existsSync(dest), false, "no owned dangling link is left");
	assert.equal(await run(wt, undefined, (p) => (dropLink(p), fs.symlinkSync(other, p, linkType))), 12);
	assert.equal(real(dest), real(other), "a raced-in link is left alone");
	dropLink(dest);
	assert.equal(await run(wt, undefined, (p) => (dropLink(p), fs.mkdirSync(path.join(p, "own"), { recursive: true }))), 12);
	assert.ok(fs.existsSync(path.join(dest, "own")) && !isLink(dest), "a raced-in directory is left alone");
	fs.rmSync(dest, { recursive: true });
	assert.equal(await run(wt, undefined, (p) => dropLink(p)), 12, "ENOENT after linking");
	assert.equal(isLink(dest) || fs.existsSync(dest), false);
	assert.equal((await runSharedNodeModules("link", wt, undefined, trusted(fx))).code, 0, "positive control");
});

test("--replace-legacy removes its own .next- link when the install vanishes, keeps a raced-in one and the legacy link", async () => {
	const fx = fixture();
	const src = fx.add("src");
	fs.mkdirSync(path.join(src, "node_modules", "pkg"), { recursive: true });
	const wt = fx.add("swapvanish");
	const dest = path.join(wt, "node_modules");
	fs.symlinkSync(path.join(src, "node_modules"), dest, linkType);
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx))).code, 0);
	const other = path.join(fx.home, "other-nm");
	fs.mkdirSync(other);
	const run = vanishing(fx, ".next-");
	assert.equal(await run(wt, "--replace-legacy"), 12);
	assert.deepEqual(leftovers(wt), [], "the owned .next- link is removed");
	assert.equal(real(dest), real(path.join(src, "node_modules")), "the legacy link stays");
	assert.equal(await run(wt, "--replace-legacy", (p) => (dropLink(p), fs.symlinkSync(other, p, linkType))), 12);
	const [raced] = leftovers(wt);
	assert.equal(real(path.join(wt, raced)), real(other), "a raced-in .next- link is left alone");
	dropLink(path.join(wt, raced));
	assert.equal(real(dest), real(path.join(src, "node_modules")));
	assert.equal((await runSharedNodeModules("link", wt, "--replace-legacy", trusted(fx))).code, 0, "positive control");
	assert.deepEqual(leftovers(wt), []);
});

/** A CRLF publication and a worktree with the same pair. The pair is a fixture, so a dependency update here cannot break these tests. */
function published() {
	const json = crlf(JSON_LF), lock = crlf(LOCK_LF);
	const fx = fixture(undefined, { json, lock });
	const wt = fx.add("published");
	const root = path.join(fx.home, "Xiegent", "SharedDeps");
	const entry = path.join(root, fx.hash);
	const modules = path.join(entry, "node_modules");
	fs.mkdirSync(path.join(modules, "pkg"), { recursive: true });
	fs.writeFileSync(path.join(modules, "pkg", "index.js"), "module.exports = 1;");
	fs.writeFileSync(path.join(entry, "package.json"), json);
	fs.writeFileSync(path.join(entry, "package-lock.json"), lock);
	return { fx, wt, root, entry, modules, json, lock, receipt: path.join(root, "publication.sha256"), approved: { json: sha256(json), lock: sha256(lock) } };
}

test("R6: only the protected CRLF publication and exact receipt authorize a Windows link", async () => {
	const { fx, wt, root, entry, modules, json, lock, receipt, approved } = published();
	const deps = { home: fx.home, ...windowsPublication(root, () => true, approved) };
	const link = async (capabilities = deps) => (await runSharedNodeModules("link", wt, undefined, capabilities)).code;
	assert.equal(await link(), 10, "no receipt");
	for (const text of ["A".repeat(64) + "\n", "1".repeat(64) + "\r\n", "1".repeat(64)]) {
		fs.writeFileSync(receipt, text);
		assert.equal(await link(), 10);
	}
	fs.writeFileSync(receipt, "a".repeat(64) + "\n");
	if (win) assert.equal(await link({ home: fx.home, ...windowsPublication(root, undefined, approved) }), 10, "real Windows ACL rejects a user-owned copy");
	for (const dir of [wt, entry]) fs.writeFileSync(path.join(dir, "package.json"), json + " ");
	assert.equal(await link(), 10, "matching but not pinned");
	for (const dir of [wt, entry]) fs.writeFileSync(path.join(dir, "package.json"), json);
	fs.writeFileSync(path.join(wt, "package-lock.json"), lock.replaceAll("\r\n", "\n"));
	assert.equal(await link(), 10, "an LF lock is not approved");
	fs.writeFileSync(path.join(wt, "package-lock.json"), lock);
	const alias = path.join(fx.home, "redirected");
	fs.renameSync(root, alias);
	junction(alias, root);
	assert.equal(await link(), 10, "redirected publication");
	if (win) fs.rmdirSync(root);
	else fs.unlinkSync(root);
	fs.renameSync(alias, root);
	assert.equal(fs.existsSync(path.join(wt, "node_modules")), false);
	const source = path.join(fx.add("legacy"), "node_modules");
	fs.mkdirSync(source);
	junction(source, path.join(wt, "node_modules"));
	assert.equal(await link(), 12, "ordinary creation cannot move a legacy link");
	assert.equal(real(path.join(wt, "node_modules")), real(source));
	assert.equal((await runSharedNodeModules("link", wt, "--replace-legacy", deps)).code, 0, "explicit migration");
	assert.equal(await link(), 0);
	assert.equal(real(path.join(wt, "node_modules")), real(modules));
	assert.ok(fs.statSync(source).isDirectory());
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, deps)).code, 12);
});

test("R6: without handed-in hashes, as the command line calls it, a pair other than the pinned one is refused", async () => {
	const { fx, wt, root, modules, receipt, approved } = published();
	fs.writeFileSync(receipt, "a".repeat(64) + "\n");
	const link = async (publication) => (await runSharedNodeModules("link", wt, undefined, { home: fx.home, ...publication })).code;
	assert.equal(await link(windowsPublication(root, () => true)), 10);
	assert.equal(fs.existsSync(path.join(wt, "node_modules")), false);
	assert.equal(await link(windowsPublication(root, () => true, approved)), 0, "the same files link once their hashes are the approved ones");
	assert.equal(real(path.join(wt, "node_modules")), real(modules));
});

test("the CLI holds no trusted capabilities outside the publication: a hook-equivalent caller gets 10 and the hash, keeps its legacy lookup and starts no populate or npm", () => {
	const fx = fixture();
	const wt = fx.add("cli");
	const cli = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: fx.home, env: { ...process.env, HOME: fx.home, USERPROFILE: fx.home }, windowsHide: true, encoding: "utf8" });
	/** What the private post-checkout does: link first, legacy lookup on 10 or 12, nothing on 11; it never runs populate or npm. */
	const hook = (target) => {
		const r = cli("link", target);
		return { code: r.status, stdout: r.stdout, legacy: r.status === 10 || r.status === 12 };
	};
	assert.deepEqual(hook(wt), { code: 10, stdout: `${fx.hash}\n`, legacy: true });
	assert.equal(cli("link", path.join(tmp, "not-a-repo")).status, 11);
	assert.equal(cli("link", path.join(tmp, "not-a-repo")).stdout, "");
	assert.equal(cli("populate", wt, fx.hash).status, 12, "no trusted baseline or installer: npm never starts");
	assert.equal(cli("link", "relative/path").status, 12);
	assert.equal(cli("link", wt, "--unknown").status, 12);
	fs.unlinkSync(path.join(wt, "package-lock.json"));
	fs.unlinkSync(path.join(wt, "package.json"));
	assert.deepEqual(hook(wt), { code: 11, stdout: "", legacy: false });
	assert.equal(fs.existsSync(fx.root), false, "the CLI wrote no shared root, lock or staging");
	assert.equal(fs.existsSync(path.join(wt, "node_modules")), false);
});

const junction = (target, p) => fs.symlinkSync(target, p, win ? "junction" : "dir");

test("a missing policy or an existing invalid entry starts no npm and overwrites nothing", async () => {
	const fx = fixture();
	const wt = fx.add("policy");
	const npm = installer();
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx, { installer: npm, policy: undefined }))).code, 12, "no policy");
	fs.mkdirSync(path.join(fx.root, fx.hash, "node_modules"), { recursive: true });
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx, { installer: npm }))).code, 12, "invalid existing entry");
	assert.equal(npm.calls.length, 0);
	assert.deepEqual(fs.readdirSync(path.join(fx.root, fx.hash)), ["node_modules"], "the invalid entry is left as it was");
	const ok = fixture();
	const wt2 = ok.add("policy-link");
	assert.equal((await runSharedNodeModules("populate", wt2, ok.hash, trusted(ok))).code, 0);
	assert.equal((await runSharedNodeModules("link", wt2, undefined, trusted(ok, { policy: undefined }))).code, 10, "no policy, no link");
	assert.equal((await runSharedNodeModules("link", wt2, undefined, trusted(ok))).code, 0, "the same entry with the policy links");
});

test("the lock stays while a launched installer may run; a changed target or an unknown installer identity publishes nothing", async () => {
	const fx = fixture();
	const wt = fx.add("change");
	const npm = installer({ hold: true });
	const run = runSharedNodeModules("populate", wt, fx.hash, trusted(fx, { installer: npm }));
	fs.writeFileSync(path.join(wt, "package.json"), '{"name":"changed"}\n');
	npm.release();
	assert.equal((await run).code, 12);
	assert.equal(fs.existsSync(path.join(fx.root, fx.hash)), false, "a target changed during npm is not published");
	const fx2 = fixture();
	const wt2 = fx2.add("ident");
	const npm2 = installer({ hold: true });
	const run2 = runSharedNodeModules("populate", wt2, fx2.hash, trusted(fx2, { installer: npm2, startId: (pid) => (pid === 4242 ? undefined : `start-${pid}`) }));
	await new Promise((r) => setTimeout(r, 50));
	const lock = path.join(fx2.root, `${fx2.hash}.lock`);
	assert.equal(fs.readdirSync(lock).length, 1, "the lock is kept while the installer may still run");
	npm2.release();
	assert.equal((await run2).code, 12);
	assert.equal(fs.existsSync(lock), false);
	assert.equal(fs.existsSync(path.join(fx2.root, fx2.hash)), false);
});

test("a malformed owner identity, a redirected lock directory or a redirected shared parent is never trusted or reclaimed", async () => {
	const now = Date.UTC(2026, 11, 19);
	const stale = { pid: 999, startId: "start-999", acquiredAtMs: now - 6 * 60_000, phase: "prepared", installer: null };
	for (const [name, data] of [["empty-start", { ...stale, startId: "" }], ["installer-no-start", { ...stale, phase: "running", installer: { pid: 998 } }], ["prepared-installer", { ...stale, installer: { pid: 998, startId: "s" } }]]) {
		const fx = fixture();
		const wt = fx.add(name);
		const lock = path.join(fx.root, `${fx.hash}.lock`);
		fs.mkdirSync(lock, { recursive: true });
		const file = path.join(lock, `owner-999-${crypto.randomUUID()}`);
		fs.writeFileSync(file, JSON.stringify(data));
		const npm = installer();
		assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx, { installer: npm, now: () => now, pidAlive: () => false }))).code, 10, name);
		assert.ok(fs.existsSync(file) && npm.calls.length === 0, name);
	}
	const fx = fixture();
	const wt = fx.add("lock-redirect");
	const elsewhere = path.join(fx.home, "elsewhere-lock");
	fs.mkdirSync(elsewhere);
	const sentinel = path.join(elsewhere, `owner-999-${crypto.randomUUID()}`);
	fs.writeFileSync(sentinel, JSON.stringify(stale));
	fs.mkdirSync(fx.root, { recursive: true });
	junction(elsewhere, path.join(fx.root, `${fx.hash}.lock`));
	const npm = installer();
	assert.notEqual((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx, { installer: npm, now: () => now, pidAlive: () => false }))).code, 0);
	assert.ok(fs.existsSync(sentinel), "nothing behind a redirected lock is removed");
	assert.equal(npm.calls.length, 0);
	// A shared root reached through a redirected parent folder is not trusted, although its entry is valid.
	const real2 = fixture();
	const wt2 = real2.add("parent");
	assert.equal((await runSharedNodeModules("populate", wt2, real2.hash, trusted(real2))).code, 0);
	const alias = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "alias-")));
	junction(real2.live, path.join(alias, "xiegent-pi"));
	junction(path.join(real2.home, ".xiegent-worktrees"), path.join(alias, ".xiegent-worktrees"));
	const wt3 = real2.add("through");
	assert.equal((await runSharedNodeModules("link", wt3, undefined, trusted(real2, { home: alias }))).code, 10);
	assert.equal(fs.existsSync(path.join(wt3, "node_modules")), false);
});

test("neither live nor a nested directory is a target; dangling links are preserved", async () => {
	const fx = fixture();
	const wt = fx.add("target");
	const deps = trusted(fx);
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, deps)).code, 0);
	const nested = path.join(wt, "nested");
	fs.mkdirSync(nested);
	for (const file of ["package.json", "package-lock.json"]) fs.copyFileSync(path.join(wt, file), path.join(nested, file));
	for (const p of [nested, fx.live]) {
		assert.equal((await runSharedNodeModules("link", p, undefined, deps)).code, 11);
		assert.ok(!isLink(path.join(p, "node_modules")));
	}
	const dest = path.join(wt, "node_modules");
	junction(path.join(wt, "missing"), dest);
	assert.equal((await runSharedNodeModules("link", wt, "--replace-legacy", deps)).code, 12);
	assert.ok(isLink(dest));
});

test("uncertain exit or launch leaves the owner lock and cannot admit a second worker", async () => {
	for (const launch of [() => ({ pid: 4242 }), () => ({ pid: 4242, exit: Promise.resolve(undefined) }), () => { throw new Error("no launch acknowledgement"); }, () => ({ pid: 4242, exit: Promise.reject(new Error("lost exit")) })]) {
		const fx = fixture();
		const wt = fx.add("uncertain");
		assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx, { installer: { launch } }))).code, 12);
		assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx))).code, 10);
		assert.equal(fs.existsSync(path.join(fx.root, fx.hash)), false);
	}
});

test("a redirected staging folder or replaced owner during npm is never published", async () => {
	for (const race of ["staging", "owner"]) {
		const fx = fixture();
		const wt = fx.add(race);
		const npm = installer({ hold: true });
		const result = runSharedNodeModules("populate", wt, fx.hash, trusted(fx, { installer: npm }));
		const lock = path.join(fx.root, `${fx.hash}.lock`);
		const owner = path.join(lock, fs.readdirSync(lock)[0]);
		if (race === "staging") {
			const dir = npm.calls[0].cwd;
			const moved = path.join(fx.home, "moved");
			fs.renameSync(dir, moved);
			junction(moved, dir);
		} else fs.writeFileSync(owner, "changed");
		npm.release();
		assert.equal((await result).code, 12);
		assert.equal(fs.lstatSync(path.join(fx.root, fx.hash), { throwIfNoEntry: false }), undefined, race);
		if (race === "owner") assert.equal(fs.readFileSync(owner, "utf8"), "changed");
	}
});

test("a shared target disappearing after rename restores the legacy link even though the new link dangles", async () => {
	const fx = fixture();
	const src = fx.add("src");
	const wt = fx.add("consumer");
	const dest = path.join(wt, "node_modules");
	fs.mkdirSync(path.join(src, "node_modules"));
	junction(path.join(src, "node_modules"), dest);
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx))).code, 0);
	const fsOps = { rename(from, to) {
		fs.renameSync(from, to);
		if (to === dest) fs.renameSync(path.join(fx.root, fx.hash), path.join(fx.root, "moved"));
	} };
	assert.equal((await runSharedNodeModules("link", wt, "--replace-legacy", trusted(fx, { fsOps }))).code, 12);
	assert.equal(real(dest), real(path.join(src, "node_modules")));
	assert.deepEqual(leftovers(wt), []);
});

test("a swap rollback never removes or overwrites a third-party item that raced into node_modules", async () => {
	const fx = fixture();
	const src = fx.add("src");
	fs.mkdirSync(path.join(src, "node_modules", "pkg"), { recursive: true });
	const a = fx.add("a");
	junction(path.join(src, "node_modules"), path.join(a, "node_modules"));
	assert.equal((await runSharedNodeModules("populate", a, fx.hash, trusted(fx))).code, 0);
	const third = path.join(fx.home, "third");
	fs.mkdirSync(third);
	let renames = 0;
	const racing = {
		rename: (from, to) => {
			fs.renameSync(from, to);
			if (++renames !== 2) return;
			unlinkLinkForTest(to);
			junction(third, to);
			throw new Error("injected after a third party replaced the link");
		},
	};
	assert.equal((await runSharedNodeModules("link", a, "--replace-legacy", trusted(fx, { fsOps: racing }))).code, 12);
	assert.equal(real(path.join(a, "node_modules")), real(third), "the third-party link is kept");
	assert.equal(leftovers(a).filter((n) => n.includes(".prev-")).length, 1, "the original link stays at its backup name instead of overwriting");
	assert.ok(fs.existsSync(path.join(src, "node_modules", "pkg")));
});
const unlinkLinkForTest = (p) => (win ? fs.rmdirSync(p) : fs.unlinkSync(p));

test("two creation paths link two worktrees to the same verified entry; legacy source and live checkout are unchanged", async () => {
	const fx = fixture();
	const src = fx.add("legacy");
	fs.mkdirSync(path.join(src, "node_modules", "pkg"), { recursive: true });
	const deps = trusted(fx);
	const first = fx.add("create");
	assert.equal((await runSharedNodeModules("populate", first, fx.hash, deps)).code, 0);
	const warnings = [];
	await linkSharedNodeModules(first, warnings, { link: (w) => runSharedNodeModules("link", w, undefined, deps) });
	const second = fx.add("hook");
	assert.equal((await runSharedNodeModules("link", second, undefined, deps)).code, 0);
	const nm = real(path.join(fx.root, fx.hash, "node_modules"));
	assert.deepEqual(warnings, []);
	for (const wt of [first, second]) {
		assert.ok(isLink(path.join(wt, "node_modules")));
		assert.equal(real(path.join(wt, "node_modules")), nm);
	}
	assert.ok(!isLink(path.join(src, "node_modules")) && fs.existsSync(path.join(src, "node_modules", "pkg")));
	assert.equal(fs.existsSync(path.join(fx.live, "node_modules")), false);
});

test("the offline adapter runs the real npm CLI on a zero-dependency lock with private configs and no lifecycle scripts", async (t) => {
	const node = fs.realpathSync(process.execPath);
	const npmCli = path.join(path.dirname(node), "node_modules", "npm", "bin", "npm-cli.js");
	if (!fs.existsSync(npmCli)) return t.skip(`no npm CLI next to ${node} on this host`);
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "real-npm-")));
	const cache = path.join(dir, "cache");
	const staging = path.join(dir, "staging");
	fs.mkdirSync(cache);
	fs.mkdirSync(staging);
	fs.writeFileSync(path.join(staging, "package.json"), `${JSON.stringify({ name: "x", version: "1.0.0", scripts: { postinstall: "echo ran> lifecycle-ran" } })}\n`);
	fs.writeFileSync(path.join(staging, "package-lock.json"), `${JSON.stringify({ name: "x", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "x", version: "1.0.0" } } })}\n`);
	const installer = offlineNpmInstaller({ node, npmCli, cache });
	const run = installer.launch({ cwd: staging, args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund"] });
	assert.equal(await run.exit, 0);
	assert.equal(fs.existsSync(path.join(staging, "lifecycle-ran")), false, "no lifecycle script ran");
	assert.equal(fs.readdirSync(cache).some((n) => n.startsWith(".xg-npm-config-")), false, "the private configs are gone");
});

/** A fake npm CLI run by the real node binary: records argv, cwd and environment names, then fills node_modules. */
function fakeNpm(dir) {
	const record = path.join(dir, "npm-record.jsonl");
	const cli = path.join(dir, "fake-npm-cli.mjs");
	fs.writeFileSync(cli, `import fs from "node:fs";\nconst cfg = process.argv.filter((a) => /^--(user|global)config=/.test(a)).map((a) => { const f = a.slice(a.indexOf("=") + 1); return { f, size: fs.lstatSync(f).isFile() ? fs.statSync(f).size : -1 }; });\nfs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, cfg }) + "\\n");\nfs.mkdirSync("node_modules/pkg", { recursive: true });\n`);
	const calls = () => (fs.existsSync(record) ? fs.readFileSync(record, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
	return { cli, calls };
}
const INTEGRITY = `sha512-${"A".repeat(86)}==`;
const lockWith = (entry) => `${JSON.stringify({ name: "x", lockfileVersion: 3, requires: true, packages: { "": { name: "x" }, "node_modules/pkg": entry } }, null, 2)}\n`;

test("a definite offline pre-launch failure releases its lock for a same-hash retry; a successful child still publishes", async () => {
	const good = { version: "1.0.0", resolved: "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz", integrity: INTEGRITY };
	const fx = fixture(undefined, { lock: lockWith(good) });
	const wt = fx.add("retry");
	const cache = path.join(fx.home, "cache");
	fs.mkdirSync(cache);
	const npm = fakeNpm(fx.home);
	const installer = offlineNpmInstaller({ node: fs.realpathSync(process.execPath), npmCli: npm.cli, cache });
	const deps = trusted(fx, { installer });
	const moved = `${cache}-moved`;
	fs.renameSync(cache, moved);
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, deps)).code, 12);
	assert.equal(npm.calls().length, 0, "the cache check failed before spawning");
	assert.deepEqual(fs.readdirSync(moved), [], "no private config leaked");
	assert.equal(fs.lstatSync(path.join(fx.root, `${fx.hash}.lock`), { throwIfNoEntry: false }), undefined);
	fs.renameSync(moved, cache);
	assert.equal((await runSharedNodeModules("populate", wt, fx.hash, deps)).code, 0);
	assert.equal(npm.calls().length, 1);
	assert.deepEqual(fs.readdirSync(cache), []);
});

test("the offline npm adapter: fixed binaries, no inherited or branch config, registry tarballs with sha512 only (Scenario 3.4)", async () => {
	const node = fs.realpathSync(process.execPath);
	const good = { version: "1.0.0", resolved: "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz", integrity: INTEGRITY };
	const json = `${JSON.stringify({ name: "x", scripts: { postinstall: "node -e \"require('fs').writeFileSync('lifecycle-ran','')\"" } })}\n`;
	const fx = fixture(undefined, { json, lock: lockWith(good) });
	const cache = path.join(fx.home, "verified-cache");
	fs.mkdirSync(cache);
	const npm = fakeNpm(fx.home);
	const wt = fx.add("offline");
	fs.writeFileSync(path.join(wt, ".npmrc"), "registry=https://evil.example/\n");
	fs.mkdirSync(path.join(wt, "node_modules", ".bin"), { recursive: true });
	const branchNpm = path.join(wt, "branch-npm-ran");
	fs.writeFileSync(path.join(wt, "node_modules", ".bin", "npm"), `#!/bin/sh\ntouch ${JSON.stringify(branchNpm)}\n`);
	const saved = process.env.npm_config__auth;
	process.env.npm_config__auth = ["fake", "inherited", "credential"].join("-");
	try {
		const installer = offlineNpmInstaller({ node, npmCli: npm.cli, cache });
		assert.ok(installer, "fixed absolute regular files make an adapter");
		assert.equal((await runSharedNodeModules("populate", wt, fx.hash, trusted(fx, { installer }))).code, 0);
	} finally {
		if (saved === undefined) delete process.env.npm_config__auth;
		else process.env.npm_config__auth = saved;
	}
	const [call, ...more] = npm.calls();
	assert.equal(more.length, 0);
	assert.ok(call.cwd.startsWith(path.join(fx.root, `${fx.hash}.tmp-`)), call.cwd);
	for (const arg of ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", `--cache=${cache}`]) assert.ok(call.argv.includes(arg), `${arg} in ${call.argv}`);
	assert.equal(JSON.stringify(call).includes("credential"), false, "no inherited credential reaches npm");
	assert.equal(JSON.stringify(call).includes("evil.example"), false, "no branch .npmrc reaches npm");
	assert.equal(call.cfg.length, 2, "user and global config are both given");
	assert.notEqual(call.cfg[0].f, call.cfg[1].f, "npm refuses one file loaded as both user and global config");
	for (const { f, size } of call.cfg) {
		assert.equal(size, 0, `${f} is a private empty regular file`);
		assert.ok(path.dirname(path.dirname(f)) === cache, `${f} sits in a private child of the trusted cache`);
		assert.equal(fs.existsSync(f), false, `${f} is removed after npm exits`);
	}
	assert.deepEqual(fs.readdirSync(cache), [], "the private config folder is removed too");
	assert.equal(fs.existsSync(branchNpm), false);
	assert.equal(fs.existsSync(path.join(fx.root, fx.hash, "lifecycle-ran")), false, "no lifecycle script ran");
	// Locks naming anything but a sha512 registry.npmjs.org tarball start no npm.
	const bad = {
		destination: { ...good, resolved: "https://evil.example/pkg/-/pkg-1.0.0.tgz" },
		plainHttp: { ...good, resolved: "http://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz" },
		git: { ...good, resolved: "git+ssh://git@github.com/x/pkg.git" },
		noIntegrity: { version: "1.0.0", resolved: good.resolved },
		sha1: { ...good, integrity: "sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
		linked: { link: true, resolved: "../pkg" },
	};
	for (const [name, entry] of Object.entries(bad)) {
		const f = fixture(undefined, { lock: lockWith(entry) });
		const n = fakeNpm(f.home);
		const inst = offlineNpmInstaller({ node, npmCli: n.cli, cache });
		assert.equal((await runSharedNodeModules("populate", f.add(name), f.hash, trusted(f, { installer: inst }))).code, 12, name);
		assert.equal(n.calls().length, 0, `${name}: the fake npm never ran`);
		assert.equal(fs.lstatSync(path.join(f.root, `${f.hash}.lock`), { throwIfNoEntry: false }), undefined, `${name}: preflight refusal does not leave a launching lock`);
		assert.equal(fs.existsSync(path.join(f.root, f.hash)), false, name);
	}
	const fixed = offlineNpmInstaller({ node, npmCli: npm.cli, cache });
	fs.renameSync(npm.cli, `${npm.cli}.previous`);
	fs.writeFileSync(npm.cli, "throw new Error('changed launcher');");
	const staging = path.join(fx.home, "test-staging");
	fs.mkdirSync(staging);
	for (const name of ["package.json", "package-lock.json"]) fs.copyFileSync(path.join(wt, name), path.join(staging, name));
	assert.throws(() => fixed.launch({ cwd: staging, args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund"] }), /installer paths changed/);
	assert.equal(offlineNpmInstaller({ node: "node", npmCli: npm.cli, cache }), undefined, "a PATH-resolved node is refused");
	assert.equal(offlineNpmInstaller({ node, npmCli: path.join(wt, "missing.js"), cache }), undefined);
	assert.equal(offlineNpmInstaller({ node, npmCli: npm.cli, cache: path.join(fx.home, "no-cache") }), undefined);
});
