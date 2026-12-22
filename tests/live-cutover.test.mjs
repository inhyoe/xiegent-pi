// node --test --import ./tests/hermetic-env.mjs tests/live-cutover.test.mjs
// scripts/live-cutover.mjs (spec 2026-11-29-agy-pi-split 12.2-4, D12, D27, task 15): backup -> a simulated
// cutover -> restore, only in fake HOMEs under os.tmpdir(). Every run of the tool is a child process whose
// HOME, USERPROFILE, APPDATA, LOCALAPPDATA, XDG_CONFIG_HOME and git config (GIT_CONFIG_GLOBAL inside the fake
// root, GIT_CONFIG_NOSYSTEM=1) point into the fake root, and so is every git call of the test itself, so
// nothing here reads or writes the real ~/.pi, ~/.gemini, ~/.claude, ~/.claude.json, Orca profiles,
// ~/.xiegent or the real git config. A case that needs a failing helper runs a small driver file as a child
// the same way. Windows-only cases (a junction, a locked file, the read-only rename error) are skipped
// elsewhere; the rest runs on Linux too.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.join(HERE, "..", "scripts", "live-cutover.mjs");
const WIN = process.platform === "win32";
const MARKER = "[xiegent-split-2026-11-29]";
const OLD_PKG = "..\\..\\xiegent";
const NEW_PKG = "..\\..\\xiegent-pi";
const LINKS = ["xiegent-task.json", "APPEND_SYSTEM.md", "xiegent-clarify.json"];
// Never printed by the tool: it stands for tokens and account data in .claude.json and settings files.
const SECRET = `sk-test-SECRET-${crypto.randomBytes(6).toString("hex")}`;
// Windows: libuv opens a file with share mode 0 when this flag is set (UV_FS_O_EXLOCK), so another process
// can neither rename over it nor write it. Node does not export the constant.
const UV_FS_O_EXLOCK = 0x10000000;
const REAL_HOMES = [os.homedir(), process.env.XIEGENT_TEST_REAL_HOME].filter(Boolean);
const roots = [];

after(() => {
	for (const r of roots) {
		try {
			fs.rmSync(r, { recursive: true, force: true });
		} catch {
			/* a read-only leftover on Windows: the temp root is fine to leave */
		}
	}
});

const lower = (p) => (WIN ? path.resolve(p).toLowerCase() : path.resolve(p));
const isInside = (child, parent) => lower(child) === lower(parent) || lower(child).startsWith(lower(parent) + path.sep);

function appdataFor(home) {
	if (WIN) return path.join(home, "AppData", "Roaming");
	if (process.platform === "darwin") return path.join(home, "Library", "Application Support");
	return path.join(home, ".config");
}

function writeJson(file, obj, { bom = false } = {}) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${bom ? "\uFEFF" : ""}${JSON.stringify(obj, null, 2)}\n`);
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
function writeFile(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

/** A fake HOME (a space in its name) with all three scopes, two Orca profiles and a memory repo. */
function makeHome({ homeName = "fake home", linkAsFile = [], packages = true, bom = false } = {}) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "live-cutover-")));
	roots.push(root);
	const home = path.join(root, homeName);
	for (const real of REAL_HOMES) assert.ok(!isInside(home, real) || isInside(home, os.tmpdir()), "the fake HOME is under the temp folder");
	const appdata = appdataFor(home);
	const gitconfig = path.join(root, "gitconfig");
	fs.writeFileSync(gitconfig, "[init]\n\tdefaultBranch = main\n[user]\n\tname = test\n\temail = test@example.invalid\n");
	const env = {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		APPDATA: path.join(home, "AppData", "Roaming"),
		LOCALAPPDATA: path.join(home, "AppData", "Local"),
		XDG_CONFIG_HOME: path.join(home, ".config"),
		GIT_CONFIG_GLOBAL: gitconfig,
		GIT_CONFIG_NOSYSTEM: "1",
	};
	for (const k of ["XIEGENT_MEMORY_HOME", "PI_CODING_AGENT_DIR", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"]) delete env[k];

	// pi
	const agent = path.join(home, ".pi", "agent");
	fs.mkdirSync(agent, { recursive: true });
	for (const repo of ["xiegent", "xiegent-pi"]) for (const n of LINKS) writeFile(path.join(home, repo, "config", n), `${repo}/${n}\n`);
	const settings = {
		defaultProvider: "anthropic",
		defaultModel: "claude-opus-5-5",
		...(packages
			? { packages: [OLD_PKG, { source: "npm:pi-mcp-adapter", extensions: ["./index.ts"] }, "npm:@earendil-works/pi-bolt", { source: `git:https://${SECRET}@example.invalid/pi-thing`, skills: [] }] }
			: {}),
		apiKey: SECRET,
		theme: "dark",
	};
	writeJson(path.join(agent, "settings.json"), settings, { bom });
	writeJson(path.join(agent, "xiegent-memory.json"), { reflection: true, tidy: "weekly", token: SECRET });
	for (const n of LINKS) {
		const target = path.join(home, "xiegent", "config", n);
		if (linkAsFile.includes(n)) fs.copyFileSync(target, path.join(agent, n));
		else fs.symlinkSync(target, path.join(agent, n), "file");
	}

	// agy
	const gem = path.join(home, ".gemini");
	writeJson(path.join(gem, "antigravity-cli", "settings.json"), { model: "gemini", hooks: { a: 1 } });
	writeJson(path.join(gem, "config", "config.json"), {});
	writeJson(path.join(gem, "config", "import_manifest.json"), { imported: ["x"] });
	writeJson(path.join(gem, "config", "mcp_config.json"), { mcpServers: { m: { env: { KEY: SECRET } } } });
	const plugin = path.join(gem, "config", "plugins", "xiegent");
	writeJson(path.join(plugin, "plugin.json"), { name: "xiegent", version: "1.0.0" });
	writeFile(path.join(plugin, "hooks", "claude-guard.mjs"), "import './lib/a.mjs';\n");
	writeFile(path.join(plugin, "hooks", "lib", "a.mjs"), "export const a = 1;\n");
	writeFile(path.join(plugin, "core", "x.ts"), "export const x = 1;\n");
	writeFile(path.join(plugin, "docs", "readme.md"), "old readme\n");

	// claude
	const cl = path.join(home, ".claude");
	writeJson(path.join(cl, "settings.json"), { model: "opus", env: { TOKEN: SECRET } });
	writeFile(path.join(cl, "CLAUDE.md"), "# rules\n");
	writeFile(path.join(cl, "agents", "reviewer.md"), "reviewer\n");
	writeFile(path.join(cl, "skills", "s1", "SKILL.md"), "s1\n");
	writeFile(path.join(cl, "skills", "s2", "SKILL.md"), "s2\n");
	writeFile(path.join(cl, "skills", "s2", "ref", "a.md"), "a\n");
	fs.mkdirSync(path.join(cl, "skills", "empty-one"), { recursive: true });
	writeJson(path.join(home, ".claude.json"), {
		numStartups: 3,
		oauthAccount: { emailAddress: `${SECRET}@example.invalid` },
		mcpServers: { a: { command: "node", args: ["a.mjs"], env: { TOKEN: SECRET } } },
		projects: { p: { allowedTools: [] } },
	});
	const p1 = path.join(appdata, "orca", "claude-profiles", "p1", "home");
	writeJson(path.join(p1, "settings.json"), { hooks: { PreToolUse: ["guard"] } });
	writeJson(path.join(p1, ".claude.json"), { numStartups: 1, mcpServers: { a: { command: "node" } }, userID: SECRET });
	fs.mkdirSync(path.join(appdata, "orca", "claude-profiles", "p2"), { recursive: true });

	// memory: two commits, the split's before-copy HEAD, then the split copy and another session's commit
	const repo = path.join(home, ".xiegent", "memory");
	fs.mkdirSync(repo, { recursive: true });
	git(env, repo, "init", "-q");
	commitFile(env, repo, "global/rules.md", "rule 1\n", "first");
	commitFile(env, repo, "global/notes/a.md", "a\n", "second");
	writeFile(path.join(home, ".xiegent", "backups", "split-memory-head.txt"), `${git(env, repo, "rev-parse", "HEAD")}\n`);
	commitFile(env, repo, "projects/xiegent-pi-11111111/rules.md", "copied rules\n", `${MARKER} xiegent-memory: copy project memory`);
	commitFile(env, repo, "global/notes/other-session.md", "kept\n", "xiegent-memory: other session note");
	return { root, home, appdata, agent, gem, plugin, cl, p1, repo, env, gitconfig, dest: path.join(root, "backups", "cutover x") };
}

/** git as a child process with the fake HOME's environment: it never reads the real global git config. */
function git(env, repo, ...args) {
	return execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commitFile(env, repo, rel, text, msg) {
	writeFile(path.join(repo, rel), text);
	git(env, repo, "add", "-A");
	git(env, repo, "commit", "-q", "-m", msg);
	return git(env, repo, "rev-parse", "HEAD");
}

/** Runs the tool (or a driver) as a child; no output may hold the secret. */
function run(h, args, script = TOOL, env = h.env) {
	const r = spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
	const res = { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
	// also its first 10 characters: a JSON.parse message quotes about that much of the text around the error
	const leaks = (s) => s.includes(SECRET) || s.includes(SECRET.slice(0, 10));
	assert.ok(!leaks(res.out) && !leaks(res.err), `no output holds a secret value (${args.join(" ")})`);
	return res;
}
const backup = (h, extra = []) => run(h, ["backup", "--home", h.home, "--dest", h.dest, ...extra]);
const restoreTool = (h) => path.join(h.dest, "live-cutover.mjs");
const restore = (h, extra = []) => run(h, ["restore", "--home", h.home, ...extra], restoreTool(h));

/** A driver that runs the backup's copy of the tool with failing helpers; a child with the fake environment. */
function driver(h, name, body, toolPath = restoreTool(h)) {
	const file = path.join(h.root, "drivers", `${name}.mjs`);
	writeFile(
		file,
		[
			'import { execFileSync } from "node:child_process";',
			'import fs from "node:fs";',
			`import { main } from ${JSON.stringify(pathToFileURL(toolPath).href)};`,
			'const realGit = (repo, args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });',
			"void realGit; void fs;",
			body,
			"process.exitCode = main(process.argv.slice(2), deps);",
			"",
		].join("\n"),
	);
	return file;
}

const settingsOf = (h) => readJson(path.join(h.agent, "settings.json"));
function linkState(h) {
	return Object.fromEntries(
		LINKS.map((n) => {
			const p = path.join(h.agent, n);
			const st = fs.lstatSync(p);
			return [n, st.isSymbolicLink() ? `link:${fs.readlinkSync(p)}` : `file:${fs.readFileSync(p, "utf8")}`];
		}),
	);
}

/**
 * Every entry under `dir`: type, content hash or link target; with `mtime` a file's size and mtime too, and with
 * `dirMtime` a folder's mtime (it changes when a temp or lock file came and went).
 */
function snapshot(dir, { mtime = true, dirMtime = false } = {}) {
	const out = {};
	if (!fs.existsSync(dir)) return out;
	const walk = (d) => {
		for (const name of fs.readdirSync(d).sort()) {
			const p = path.join(d, name);
			const st = fs.lstatSync(p);
			const rel = path.relative(dir, p).split(path.sep).join("/");
			const t = mtime ? ` ${st.mtimeMs}` : "";
			if (st.isSymbolicLink()) out[rel] = `link ${fs.readlinkSync(p)}${t}`;
			else if (st.isDirectory()) {
				out[rel] = `dir${dirMtime ? ` ${st.mtimeMs}` : ""}`;
				walk(p);
			} else out[rel] = `file ${crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")}${mtime ? ` ${st.size}${t}` : ""}`;
		}
	};
	walk(dir);
	return out;
}
const leftovers = (dir) => Object.keys(snapshot(dir, { mtime: false })).filter((k) => /\.restore-/.test(k));

/** The cutover in every scope: 12.2-5 for pi, an agy install and `sync:claude` for the rest. */
function cutover(h) {
	const s = settingsOf(h);
	s.packages = s.packages.map((p) => (p === OLD_PKG ? NEW_PKG : p));
	writeJson(path.join(h.agent, "settings.json"), s);
	const clar = path.join(h.agent, "xiegent-clarify.json");
	fs.rmSync(clar);
	fs.symlinkSync(path.join(h.home, "xiegent-pi", "config", "xiegent-clarify.json"), clar, "file");
	// agy
	writeJson(path.join(h.gem, "antigravity-cli", "settings.json"), { model: "gemini", hooks: { a: 2, b: 3 } });
	writeJson(path.join(h.gem, "config", "config.json"), { changed: true });
	fs.rmSync(path.join(h.gem, "config", "import_manifest.json"));
	writeJson(path.join(h.plugin, "plugin.json"), { name: "xiegent", version: "2.0.0" });
	writeFile(path.join(h.plugin, "hooks", "claude-guard.mjs"), "import './lib/b.mjs';\n");
	writeFile(path.join(h.plugin, "hooks", "lib", "b.mjs"), "export const b = 1;\n");
	fs.rmSync(path.join(h.plugin, "hooks", "lib", "a.mjs"));
	fs.rmSync(path.join(h.plugin, "core", "x.ts"));
	writeFile(path.join(h.plugin, "extra", "deep", "f.txt"), "new\n");
	writeFile(path.join(h.plugin, "docs", "readme.md"), "new readme\n");
	// claude
	writeJson(path.join(h.cl, "settings.json"), { model: "sonnet" });
	writeFile(path.join(h.cl, "CLAUDE.md"), "# new rules\n");
	writeFile(path.join(h.cl, "agents", "new-agent.md"), "new\n");
	fs.rmSync(path.join(h.cl, "skills", "s1"), { recursive: true });
	writeFile(path.join(h.cl, "skills", "s2", "ref", "a.md"), "changed\n");
	writeFile(path.join(h.cl, "skills", "s3", "SKILL.md"), "s3\n");
	const cj = readJson(path.join(h.home, ".claude.json"));
	cj.mcpServers = { a: { command: "node", args: ["new.mjs"] }, b: { command: "x" } };
	cj.numStartups = 9;
	cj.tipsHistory = { t: 1 };
	writeJson(path.join(h.home, ".claude.json"), cj);
	writeJson(path.join(h.p1, "settings.json"), { hooks: { PreToolUse: ["guard", "new"] } });
	const pj = readJson(path.join(h.p1, ".claude.json"));
	pj.mcpServers = {};
	pj.numStartups = 5;
	writeJson(path.join(h.p1, ".claude.json"), pj);
}

/** What the replace-whole targets look like (contents, not times). */
function wholeTargets(h) {
	return {
		gemini: snapshot(h.gem, { mtime: false }),
		claude: snapshot(h.cl, { mtime: false }),
		p1settings: fs.readFileSync(path.join(h.p1, "settings.json"), "utf8"),
	};
}

// ---------------------------------------------------------------- isolation

test("isolation: fake HOME, APPDATA, LOCALAPPDATA and git config, never the real ones", () => {
	const h = makeHome();
	// makeHome resolves its folder, so compare with the resolved temp folder (macOS: /var is a link to /private/var).
	const tmp = fs.realpathSync(os.tmpdir());
	for (const real of REAL_HOMES) assert.ok(!isInside(h.home, real) || isInside(h.home, tmp));
	assert.ok(isInside(h.home, tmp));
	for (const k of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"]) assert.ok(isInside(h.env[k], h.root), `${k} is inside the fake root`);
	assert.equal(h.env.GIT_CONFIG_NOSYSTEM, "1");
	// the child sees the fake home as os.homedir()
	const probe = path.join(h.root, "probe.mjs");
	writeFile(probe, 'import os from "node:os"; console.log(os.homedir());\n');
	assert.equal(run(h, [], probe).out.trim(), h.home);
});

// ---------------------------------------------------------------- main path (12.2-4, task 15)

test("12.2-4 round trip, all scopes: backup -> cutover -> restore gives back the files, folders and links", () => {
	const h = makeHome();
	const before = { packages: settingsOf(h).packages, links: linkState(h), whole: wholeTargets(h) };
	const b = backup(h);
	assert.equal(b.code, 0, b.err);
	const m = readJson(path.join(h.dest, "manifest.json"));
	assert.equal(m.home, h.home);
	assert.deepEqual(m.scopes, ["pi", "agy", "claude"]);
	assert.ok(fs.existsSync(restoreTool(h)), "the tool is copied into the backup");
	assert.equal(fs.readFileSync(path.join(h.dest, "pi", "memory-head.txt"), "utf8").trim(), git(h.env, h.repo, "rev-parse", "HEAD"));
	assert.equal(fs.readFileSync(path.join(h.dest, "pi", "memory-head-before-copy.txt"), "utf8"), fs.readFileSync(path.join(h.home, ".xiegent", "backups", "split-memory-head.txt"), "utf8"));
	const clar = m.entries.find((e) => e.rel === ".pi/agent/xiegent-clarify.json");
	assert.equal(clar.kind, "symlink");
	assert.equal(clar.target, path.join(h.home, "xiegent", "config", "xiegent-clarify.json"));
	assert.equal(m.entries.find((e) => e.rel === ".pi/agent/xiegent-memory.json").linkTarget, undefined, "a regular file has no link target");
	assert.equal(m.memory.marker, MARKER);

	cutover(h);
	assert.equal(settingsOf(h).packages[0], NEW_PKG);
	assert.notDeepEqual(wholeTargets(h), before.whole);
	const r = restore(h);
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(settingsOf(h).packages, before.packages);
	assert.deepEqual(linkState(h), before.links);
	for (const n of LINKS) assert.ok(fs.lstatSync(path.join(h.agent, n)).isSymbolicLink(), `${n} is a native link`);
	assert.deepEqual(wholeTargets(h), before.whole, "~/.gemini, ~/.claude and the profile settings.json are as before, folders included");
	assert.ok(!fs.existsSync(path.join(h.plugin, "extra")), "a folder the backup does not have is removed");
	assert.ok(fs.existsSync(path.join(h.cl, "skills", "empty-one")), "an empty folder of the backup is back");
	assert.match(r.out, /열린 pi 창을 \/reload가 아니라 완전히 닫고 다시 여세요/);
	assert.match(r.out, /restore finished\.$/m);
	assert.deepEqual(leftovers(h.home), [], "no temp file left");
	// the plugin's entry files are written after the modules they import
	const lines = r.out.split("\n");
	const at = (re) => lines.findIndex((l) => re.test(l));
	assert.ok(at(/created +\S.*hooks[\\/]lib[\\/]a\.mjs/) < at(/replaced +\S.*hooks[\\/]claude-guard\.mjs/));
	assert.ok(at(/replaced +\S.*hooks[\\/]claude-guard\.mjs/) < at(/replaced +\S.*xiegent[\\/]plugin\.json/));
	assert.ok(at(/replaced +\S.*xiegent[\\/]plugin\.json/) < at(/removed +\S.*hooks[\\/]lib[\\/]b\.mjs/));
});

test("12.2-4 .claude.json (home and Orca profile): only mcpServers goes back, the other keys keep the value from just before the restore", () => {
	const h = makeHome();
	const mcpBefore = readJson(path.join(h.home, ".claude.json")).mcpServers;
	const p1Before = readJson(path.join(h.p1, ".claude.json")).mcpServers;
	assert.equal(backup(h).code, 0);
	cutover(h);
	const cjPre = readJson(path.join(h.home, ".claude.json"));
	const pjPre = readJson(path.join(h.p1, ".claude.json"));
	const r = restore(h);
	assert.equal(r.code, 0, r.err);
	const cj = readJson(path.join(h.home, ".claude.json"));
	assert.deepEqual(cj.mcpServers, mcpBefore, "mcpServers is the backup value");
	assert.deepEqual({ ...cj, mcpServers: undefined }, { ...cjPre, mcpServers: undefined }, "every other key is the value from just before");
	assert.deepEqual(Object.keys(cj), Object.keys(cjPre), "key order kept");
	const pj = readJson(path.join(h.p1, ".claude.json"));
	assert.deepEqual(pj.mcpServers, p1Before);
	assert.equal(pj.numStartups, 5);
	assert.equal(pj.userID, pjPre.userID);
	assert.match(r.out, /set key +\S.*\.claude\.json +\(set "mcpServers" from the backup; other keys kept\)/);
	// a backup without mcpServers removes the key, and keeps the rest
	const h2 = makeHome();
	const cj2 = readJson(path.join(h2.home, ".claude.json"));
	delete cj2.mcpServers;
	writeJson(path.join(h2.home, ".claude.json"), cj2);
	assert.equal(backup(h2, ["--scope", "claude"]).code, 0);
	writeJson(path.join(h2.home, ".claude.json"), { ...cj2, mcpServers: { added: {} }, numStartups: 7 });
	assert.equal(restore(h2).code, 0);
	assert.deepEqual(readJson(path.join(h2.home, ".claude.json")), { ...cj2, numStartups: 7 });
	// a .claude.json gone since the backup comes back whole
	fs.rmSync(path.join(h2.home, ".claude.json"));
	assert.equal(restore(h2).code, 0);
	assert.deepEqual(readJson(path.join(h2.home, ".claude.json")), cj2);
});

test("D27: both Orca profile files, home/settings.json and home/.claude.json, are in the backup and the restore list", () => {
	const h = makeHome();
	const b = backup(h);
	assert.equal(b.code, 0, b.err);
	const m = readJson(path.join(h.dest, "manifest.json"));
	const p1 = m.entries.filter((e) => e.root === "appdata" && e.rel.startsWith("orca/claude-profiles/p1/home/"));
	assert.deepEqual(p1.map((e) => [e.rel.split("/").pop(), e.kind, e.mode]).sort(), [
		[".claude.json", "file", "json-key"],
		["settings.json", "file", "replace"],
	]);
	const p2 = m.entries.filter((e) => e.rel.startsWith("orca/claude-profiles/p2/home/"));
	assert.deepEqual(p2.map((e) => [e.rel.split("/").pop(), e.kind]).sort(), [
		[".claude.json", "missing"],
		["settings.json", "missing"],
	]);
	for (const f of ["settings.json", ".claude.json"]) {
		assert.ok(b.out.includes(path.join(h.p1, f)), `backup output lists the profile ${f}`);
		assert.ok(fs.existsSync(path.join(h.dest, "claude", "appdata", "orca", "claude-profiles", "p1", "home", f)));
	}
	cutover(h);
	const d = restore(h, ["--dry-run"]);
	assert.equal(d.code, 0, d.err);
	assert.ok(d.out.split("\n").some((l) => /would replace/.test(l) && l.includes(path.join(h.p1, "settings.json"))), "dry-run lists the profile settings.json");
	assert.ok(d.out.split("\n").some((l) => /would set key/.test(l) && l.includes(path.join(h.p1, ".claude.json"))), "dry-run lists the profile .claude.json");
	const r = restore(h);
	assert.equal(r.code, 0, r.err);
	assert.ok(r.out.split("\n").some((l) => /replaced/.test(l) && l.includes(path.join(h.p1, "settings.json"))));
	assert.ok(r.out.split("\n").some((l) => /set key/.test(l) && l.includes(path.join(h.p1, ".claude.json"))));
	assert.deepEqual(readJson(path.join(h.p1, "settings.json")), { hooks: { PreToolUse: ["guard"] } });
});

test("--dry-run (backup and restore) writes nothing: tree hashes and mtimes match before and after; only paths are printed", () => {
	const h = makeHome();
	const home0 = snapshot(h.root, { dirMtime: true });
	const bd = backup(h, ["--dry-run"]);
	assert.equal(bd.code, 0, bd.err);
	assert.match(bd.out, /nothing was written/);
	assert.ok(!fs.existsSync(h.dest), "no backup folder");
	assert.deepEqual(snapshot(h.root, { dirMtime: true }), home0, "backup --dry-run wrote nothing");
	for (const p of [path.join(h.agent, "settings.json"), path.join(h.home, ".claude.json"), path.join(h.p1, ".claude.json"), h.plugin]) assert.ok(bd.out.includes(p), `lists ${p}`);
	assert.doesNotMatch(bd.out, /packages|mcpServers|claude-opus/, "no contents or values");

	assert.equal(backup(h).code, 0);
	cutover(h);
	writeJson(path.join(h.agent, "xiegent-memory.json"), { reflection: false, token: SECRET });
	const live0 = snapshot(h.root, { dirMtime: true });
	for (const extra of [["--dry-run"], ["--dry-run", "--revert-split-commits"]]) {
		const r = restore(h, extra);
		assert.equal(r.code, 0, r.err);
		assert.match(r.out, /would set key +.*settings\.json/);
		assert.match(r.out, /would relink +.*xiegent-clarify\.json/);
		assert.match(r.out, /would remove +.*extra[\\/]deep[\\/]f\.txt/);
		assert.match(r.out, /would create +.*import_manifest\.json/);
		assert.match(r.out, /xiegent-memory\.json: differs from backup; not overwritten \(keys that differ: reflection, tidy\)/);
		assert.match(r.out, /\[dry-run\] nothing was written\./);
		assert.doesNotMatch(r.out, /claude-opus|npm:pi-mcp-adapter|"command"/, "no values");
		assert.deepEqual(snapshot(h.root, { dirMtime: true }), live0, `${extra.join(" ")} wrote nothing (backup folder, memory repo and lock included)`);
	}
});

test("restoring twice gives the same result, and the second run writes nothing", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	cutover(h);
	assert.equal(restore(h, ["--revert-split-commits"]).code, 0);
	const once = snapshot(h.home);
	const r2 = restore(h, ["--revert-split-commits"]);
	assert.equal(r2.code, 0, r2.err);
	assert.match(r2.out, /settings\.json: "packages" already equals the backup; unchanged/);
	for (const n of LINKS) assert.match(r2.out, new RegExp(`link ${n.replace(".", "\\.")}: unchanged`));
	assert.match(r2.out, /nothing needed to change/);
	assert.deepEqual(snapshot(h.home), once, "byte and mtime identical");
});

test("keys pi wrote after the cutover survive the restore; the file's layout is kept", () => {
	const h = makeHome();
	const before = settingsOf(h);
	assert.equal(backup(h).code, 0);
	cutover(h);
	const s = settingsOf(h);
	s.lastChangelogVersion = "1.6.0";
	s.theme = "light";
	writeJson(path.join(h.agent, "settings.json"), s);
	assert.equal(restore(h).code, 0);
	const now = settingsOf(h);
	assert.deepEqual(now.packages, before.packages);
	assert.equal(now.lastChangelogVersion, "1.6.0");
	assert.equal(now.theme, "light");
	assert.deepEqual(Object.keys(now), Object.keys(s), "key order kept");
	assert.match(fs.readFileSync(path.join(h.agent, "settings.json"), "utf8"), /^\{\n {2}"defaultProvider"/, "2-space format kept");
});

// ---------------------------------------------------------------- memory (D12)

test("12.2-4 memory: --revert-split-commits reverts only marked commits, newest first; unmarked ones are only listed", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	cutover(h);
	commitFile(h.env, h.repo, "projects/xiegent-pi-11111111/notes/n.md", "split note\n", `xiegent-memory: copy notes\n\n${MARKER}`);
	commitFile(h.env, h.repo, "global/notes/later-session.md", "kept too\n", "xiegent-memory: later session note");
	const head0 = git(h.env, h.repo, "rev-parse", "HEAD");
	const r0 = restore(h);
	assert.equal(r0.code, 0, r0.err);
	assert.equal(git(h.env, h.repo, "rev-parse", "HEAD"), head0, "the default run changes no commit");
	assert.match(r0.out, /4 commit\(s\) after/);
	assert.match(r0.out, /split .* copy notes/);
	assert.match(r0.out, /keep .* later session note/);
	assert.match(r0.out, /only with --revert-split-commits/);
	const r1 = restore(h, ["--revert-split-commits"]);
	assert.equal(r1.code, 0, r1.err);
	const subjects = git(h.env, h.repo, "log", "--format=%s", `${head0}..HEAD`).split("\n");
	assert.equal(subjects.length, 2);
	assert.match(subjects[1], /^Revert "xiegent-memory: copy notes"/, "newest split commit reverted first");
	assert.match(subjects[0], /^Revert "\[xiegent-split-2026-11-29\] xiegent-memory: copy project memory"/);
	assert.ok(!fs.existsSync(path.join(h.repo, "projects", "xiegent-pi-11111111")), "split files gone");
	assert.ok(fs.existsSync(path.join(h.repo, "global", "notes", "other-session.md")), "another session's commit kept");
	assert.ok(fs.existsSync(path.join(h.repo, "global", "notes", "later-session.md")));
	assert.ok(!fs.existsSync(path.join(h.repo, ".git", "xiegent-memory.lock")), "lock released");
	const head1 = git(h.env, h.repo, "rev-parse", "HEAD");
	assert.equal(restore(h, ["--revert-split-commits"]).code, 0);
	assert.equal(git(h.env, h.repo, "rev-parse", "HEAD"), head1, "a second run reverts nothing again");
});

test("memory: the marker is one constant, recorded in the backup, and --marker picks another for the next cutover", () => {
	const h = makeHome();
	assert.equal(backup(h, ["--marker", "[xiegent-next-cutover]"]).code, 0);
	assert.equal(readJson(path.join(h.dest, "manifest.json")).memory.marker, "[xiegent-next-cutover]");
	commitFile(h.env, h.repo, "projects/next/rules.md", "next\n", "[xiegent-next-cutover] copy");
	const r = restore(h, ["--revert-split-commits"]);
	assert.equal(r.code, 0, r.err);
	assert.ok(!fs.existsSync(path.join(h.repo, "projects", "next")), "the recorded marker's commit is reverted");
	assert.ok(fs.existsSync(path.join(h.repo, "projects", "xiegent-pi-11111111")), "the default marker's commit is not");
	// --marker on restore overrides the recorded one
	const r2 = restore(h, ["--revert-split-commits", "--marker", MARKER]);
	assert.equal(r2.code, 0, r2.err);
	assert.ok(!fs.existsSync(path.join(h.repo, "projects", "xiegent-pi-11111111")));
	assert.equal(run(h, ["restore", "--marker", ""], restoreTool(h)).code, 2, "an empty marker is bad usage");
});

test("memory: a marked commit whose change is already gone is skipped (empty revert), the rest still reverts", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	const extra = commitFile(h.env, h.repo, "projects/x/n.md", "n\n", `${MARKER} add n`);
	git(h.env, h.repo, "rm", "-q", "projects/x/n.md");
	git(h.env, h.repo, "commit", "-q", "-m", "remove n by hand");
	const r = restore(h, ["--revert-split-commits"]);
	assert.equal(r.code, 0, r.err);
	assert.match(r.out, new RegExp(`skipped ${extra.slice(0, 12)} .*the revert would be empty`));
	assert.ok(!fs.existsSync(path.join(h.repo, "projects", "xiegent-pi-11111111")), "the other marked commit is reverted");
	assert.equal(git(h.env, h.repo, "status", "--porcelain"), "");
	assert.ok(!fs.existsSync(path.join(h.repo, ".git", "MERGE_MSG")), "no half-started revert left");
	assert.equal(restore(h, ["--revert-split-commits"]).code, 0, "a rerun is not trapped");
});

test("memory: a revert conflict is aborted clean, reported, and the lock is released", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	cutover(h);
	commitFile(h.env, h.repo, "projects/xiegent-pi-11111111/rules.md", "edited by a later session\n", "xiegent-memory: later edit");
	const head0 = git(h.env, h.repo, "rev-parse", "HEAD");
	const r = restore(h, ["--revert-split-commits"]);
	assert.equal(r.code, 1);
	assert.match(r.err, /put back to [0-9a-f]{12} \(git revert --abort\); the working tree and index are clean/);
	assert.equal(git(h.env, h.repo, "rev-parse", "HEAD"), head0);
	assert.equal(git(h.env, h.repo, "status", "--porcelain"), "");
	assert.ok(!fs.existsSync(path.join(h.repo, ".git", "REVERT_HEAD")));
	assert.ok(!fs.existsSync(path.join(h.repo, ".git", "xiegent-memory.lock")));
	assert.equal(settingsOf(h).packages[0], OLD_PKG, "links and settings.json are still restored");
	assert.match(r.err.trim().split("\n").pop(), /^restore did NOT finish: 1 problem/, "the last line is the failure, not the reopen hint");
});

test("memory: commit.gpgsign=true in the repository's own config or the global one does not break the reverts", () => {
	for (const where of ["repo", "global"]) {
		const h = makeHome();
		assert.equal(backup(h).code, 0);
		const cfg = "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = nonexistent-gpg-binary-for-test\n";
		if (where === "repo") fs.appendFileSync(path.join(h.repo, ".git", "config"), cfg);
		else fs.appendFileSync(h.gitconfig, cfg);
		const r = restore(h, ["--revert-split-commits"]);
		assert.equal(r.code, 0, `${where}: ${r.err}`);
		assert.ok(!fs.existsSync(path.join(h.repo, "projects", "xiegent-pi-11111111", "rules.md")), `${where}: reverted`);
		assert.equal(git(h.env, h.repo, "status", "--porcelain"), "");
	}
});

/** A failing prepare-commit-msg hook: git revert stages the change, then fails with no REVERT_HEAD. */
function failingHook(h) {
	const hooks = path.join(h.root, "hooks");
	writeFile(path.join(hooks, "prepare-commit-msg"), "#!/bin/sh\necho 'hook says no' >&2\nexit 1\n");
	fs.chmodSync(path.join(hooks, "prepare-commit-msg"), 0o755);
	const plain = fs.readFileSync(h.gitconfig, "utf8");
	fs.writeFileSync(h.gitconfig, `${plain}[core]\n\thooksPath = ${hooks.split(path.sep).join("/")}\n`);
	return () => fs.writeFileSync(h.gitconfig, plain);
}

test("memory: a revert that fails at the commit step is put back clean, says so, and a rerun is not trapped", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	cutover(h);
	const unhook = failingHook(h);
	const head0 = git(h.env, h.repo, "rev-parse", "HEAD");
	const r1 = restore(h, ["--revert-split-commits"]);
	assert.equal(r1.code, 1);
	assert.match(r1.err, /hook says no/);
	assert.match(r1.err, /put back to [0-9a-f]{12} \(git reset --merge\); the working tree and index are clean/);
	assert.match(r1.err, /No split commit was reverted\. Not reverted: [0-9a-f]{12} \[xiegent-split-2026-11-29\]/);
	assert.equal(git(h.env, h.repo, "rev-parse", "HEAD"), head0, "no commit");
	assert.equal(git(h.env, h.repo, "status", "--porcelain"), "", "working tree and index clean");
	assert.ok(fs.existsSync(path.join(h.repo, "projects", "xiegent-pi-11111111", "rules.md")), "nothing half-reverted");
	assert.ok(!fs.existsSync(path.join(h.repo, ".git", "xiegent-memory.lock")), "lock released");
	assert.equal(settingsOf(h).packages[0], OLD_PKG);
	assert.doesNotMatch(r1.out.trim().split("\n").pop(), /열린 pi 창|agy와 Claude 창/, "stdout does not end on a reopen hint");
	assert.match(r1.out.trim().split("\n").pop(), /^restore did NOT finish: 1 problem/, "stdout ends on the failure summary too");
	// also when running --scope pi alone (changedOther is false, so REOPEN_AGY is absent)
	const rPi = restore(h, ["--scope", "pi", "--revert-split-commits"]);
	assert.equal(rPi.code, 1);
	assert.doesNotMatch(rPi.out.trim().split("\n").pop(), /열린 pi 창/, "pi-only failure stdout does not end on the reopen hint");
	assert.match(rPi.out.trim().split("\n").pop(), /^restore did NOT finish: 1 problem/);
	assert.match(rPi.err.trim().split("\n").pop(), /^restore did NOT finish: 1 problem/);
	unhook();
	const r2 = restore(h, ["--revert-split-commits"]);
	assert.equal(r2.code, 0, r2.err);
	assert.doesNotMatch(r2.err, /uncommitted changes/);
	assert.ok(!fs.existsSync(path.join(h.repo, "projects", "xiegent-pi-11111111", "rules.md")));
});

test("memory: when reset --merge fails the last step reset --hard cleans up; when that fails too the run says it did NOT finish", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	const unhook = failingHook(h);
	const pre = git(h.env, h.repo, "rev-parse", "HEAD");
	const failMerge = driver(
		h,
		"fail-reset-merge",
		'const deps = { git: (repo, args) => { if (args[0] === "reset" && args[1] === "--merge") throw Object.assign(new Error("x"), { stderr: "injected reset --merge failure" }); return realGit(repo, args); } };',
	);
	const r1 = run(h, ["restore", "--home", h.home, "--revert-split-commits", "--scope", "pi"], failMerge);
	assert.equal(r1.code, 1);
	assert.match(r1.err, new RegExp(`put back to ${pre.slice(0, 12)} \\(git reset --merge failed: injected reset --merge failure; git reset --hard ${pre.slice(0, 12)}\\); the working tree and index are clean`));
	assert.equal(git(h.env, h.repo, "status", "--porcelain"), "");
	const failBoth = driver(
		h,
		"fail-reset-both",
		'const deps = { git: (repo, args) => { if (args[0] === "reset") throw Object.assign(new Error("x"), { stderr: `injected ${args[1]} failure` }); return realGit(repo, args); } };',
	);
	const r2 = run(h, ["restore", "--home", h.home, "--revert-split-commits", "--scope", "pi"], failBoth);
	assert.equal(r2.code, 1);
	assert.match(r2.err, /did NOT finish \(git reset --merge failed: injected --merge failure; git reset --hard [0-9a-f]{12} failed: injected --hard failure\)/);
	assert.match(r2.err, /reset --merge\) before the next run/);
	assert.match(r2.err.trim().split("\n").pop(), /^restore did NOT finish/);
	assert.ok(!fs.existsSync(path.join(h.repo, ".git", "xiegent-memory.lock")), "lock released");
	unhook();
	const r3 = restore(h, ["--revert-split-commits"]);
	assert.equal(r3.code, 1, "the left-over staged change is refused, not reverted over");
	assert.match(r3.err, /REFUSED \(nothing was written\): the memory repository has uncommitted changes/);
});

test("memory: an exception while the lock is held still releases it, and nothing after it is written", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	cutover(h);
	const settings0 = fs.readFileSync(path.join(h.agent, "settings.json"), "utf8");
	const d = driver(h, "throw-in-lock", 'const deps = { git: (repo, args) => { if (args[1] === "status") throw new TypeError("injected bug"); return realGit(repo, args); } };');
	const r = run(h, ["restore", "--home", h.home, "--revert-split-commits"], d);
	assert.equal(r.code, 1);
	assert.match(r.err, /injected bug/);
	assert.ok(!fs.existsSync(path.join(h.repo, ".git", "xiegent-memory.lock")), "no lock left behind");
	assert.equal(fs.readFileSync(path.join(h.agent, "settings.json"), "utf8"), settings0, "nothing restored past the exception");
	// xiegent-memory.json turned into a folder is only reported
	fs.rmSync(path.join(h.agent, "xiegent-memory.json"));
	fs.mkdirSync(path.join(h.agent, "xiegent-memory.json"));
	const r2 = restore(h, ["--revert-split-commits"]);
	assert.equal(r2.code, 0, r2.err);
	assert.match(r2.out, /xiegent-memory\.json: is a folder now; not restored, compare by hand/);
});

test("memory: the lock held by another process refuses before any write; a dead owner gets the remove hint", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	cutover(h);
	const lock = path.join(h.repo, ".git", "xiegent-memory.lock");
	fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, hostname: os.hostname(), token: "t", platform: process.platform }));
	const live = snapshot(h.home);
	const r = restore(h, ["--revert-split-commits"]);
	assert.equal(r.code, 1);
	assert.match(r.err, /REFUSED \(nothing was written\): the memory store is locked by pid \d+/);
	assert.match(r.err, /remove the file only if its owner is gone/);
	assert.deepEqual(snapshot(h.home), live);
	const dead = spawnSync(process.execPath, ["--version"]).pid;
	fs.writeFileSync(lock, JSON.stringify({ pid: dead, hostname: os.hostname(), token: "t", platform: process.platform }));
	const r2 = restore(h, ["--revert-split-commits"]);
	assert.equal(r2.code, 1);
	assert.match(r2.err, /Its owner process is gone: remove the stale lock file/);
	assert.ok(fs.existsSync(lock), "a lock is never removed by the tool");
});

test("memory: --revert-split-commits refuses before any write without the memory repo or a recorded HEAD", () => {
	const a = makeHome();
	assert.equal(backup(a).code, 0);
	cutover(a);
	fs.rmSync(path.join(a.repo, ".git"), { recursive: true, force: true });
	let live = snapshot(a.home);
	for (const extra of [["--revert-split-commits"], ["--revert-split-commits", "--dry-run"]]) {
		const r = restore(a, extra);
		assert.equal(r.code, 1, extra.join(" "));
		assert.match(r.err, /REFUSED \(nothing was written\): --revert-split-commits needs the memory repository .* not a git repository now/);
		assert.deepEqual(snapshot(a.home), live, "links and settings.json untouched");
	}
	const ok = restore(a);
	assert.equal(ok.code, 0, ok.err);
	assert.equal(settingsOf(a).packages[0], OLD_PKG);
	const b = makeHome();
	fs.rmSync(path.join(b.home, ".xiegent"), { recursive: true, force: true });
	assert.equal(backup(b).code, 0);
	cutover(b);
	live = snapshot(b.home);
	const r = restore(b, ["--revert-split-commits"]);
	assert.equal(r.code, 1);
	assert.match(r.err, /needs a memory HEAD recorded in the backup .* the backup has none/);
	assert.deepEqual(snapshot(b.home), live);
	assert.equal(restore(b, ["--revert-split-commits", "--scope", "agy"]).code, 1, "the flag without the pi scope is refused");
});

// ---------------------------------------------------------------- refusals before the first write

test("a missing backup file, a wrong hash or a broken manifest refuses before any write, without printing contents", () => {
	const editManifest = (fn) => (h) => {
		const p = path.join(h.dest, "manifest.json");
		const m = readJson(p);
		fn(m);
		fs.writeFileSync(p, JSON.stringify(m));
	};
	const cases = [
		["settings.json deleted", (h) => fs.rmSync(path.join(h.dest, "pi", "home", ".pi", "agent", "settings.json"))],
		["memory-head-before-copy.txt deleted", (h) => fs.rmSync(path.join(h.dest, "pi", "memory-head-before-copy.txt"))],
		["xiegent-memory.json deleted", (h) => fs.rmSync(path.join(h.dest, "pi", "home", ".pi", "agent", "xiegent-memory.json"))],
		["a plugin file deleted", (h) => fs.rmSync(path.join(h.dest, "agy", "home", ".gemini", "config", "plugins", "xiegent", "plugin.json"))],
		["manifest.json deleted", (h) => fs.rmSync(path.join(h.dest, "manifest.json"))],
		["manifest hash changed", editManifest((m) => (m.entries.find((e) => e.rel === ".pi/agent/settings.json").sha256 = "0".repeat(64)))],
		["backup content changed", (h) => fs.appendFileSync(path.join(h.dest, "pi", "memory-head.txt"), "x")],
		// unquoted, so that V8's message would quote the text around it
		["manifest not JSON (holding a secret)", (h) => fs.writeFileSync(path.join(h.dest, "manifest.json"), `{"home": ${SECRET}}`)],
		["manifest of another tool", editManifest((m) => (m.tool = "other"))],
		["manifest path leaves the backup", editManifest((m) => (m.entries.find((e) => e.kind === "file").backup = "../outside.json"))],
		["manifest entry path absolute", editManifest((m) => (m.entries[0].rel = "/etc/passwd"))],
		["manifest folder item with ..", editManifest((m) => (m.entries.find((e) => e.kind === "dir").items["../x"] = { type: "dir" }))],
		["manifest folder item without its folder", editManifest((m) => delete m.entries.find((e) => e.rel === ".claude/skills").items.s2)],
	];
	for (const [label, damage] of cases) {
		const h = makeHome();
		assert.equal(backup(h).code, 0);
		cutover(h);
		damage(h);
		const live = snapshot(h.home);
		const r = restore(h, ["--revert-split-commits"]);
		assert.notEqual(r.code, 0, label);
		assert.match(r.err, /REFUSED \(nothing was written\)/, label);
		assert.deepEqual(snapshot(h.home), live, `${label}: live side unchanged`);
	}
});

test("a non-empty destination refuses the backup and keeps what is there; an empty one is fine", () => {
	const h = makeHome();
	writeFile(path.join(h.dest, "keep.txt"), "mine");
	const b = backup(h);
	assert.equal(b.code, 1);
	assert.match(b.err, /is not empty/);
	assert.deepEqual(fs.readdirSync(h.dest), ["keep.txt"]);
	assert.equal(backup(h, ["--dry-run"]).code, 1, "--dry-run says the same");
	const h2 = makeHome();
	fs.mkdirSync(h2.dest, { recursive: true });
	assert.equal(backup(h2).code, 0);
	const h3 = makeHome();
	const inside = run(h3, ["backup", "--home", h3.home, "--dest", path.join(h3.cl, "skills", "bk")]);
	assert.equal(inside.code, 1);
	assert.match(inside.err, /is inside .*skills.*a restore would rewrite or remove the backup itself/);
});

test("settings.json without packages, or missing, refuses the backup and says how to leave pi out", () => {
	const h = makeHome({ packages: false });
	const b = backup(h);
	assert.equal(b.code, 1);
	assert.match(b.err, /no "packages" key/);
	assert.ok(!fs.existsSync(h.dest), "nothing created");
	const h2 = makeHome();
	fs.rmSync(path.join(h2.agent, "settings.json"));
	const b2 = backup(h2);
	assert.equal(b2.code, 1);
	assert.match(b2.err, /cannot be read .*--scope agy,claude/);
	assert.ok(!fs.existsSync(h2.dest));
	assert.equal(backup(h2, ["--scope", "agy,claude"]).code, 0, "without pi the same PC backs up");
	// a .claude.json that is not JSON refuses the backup, and the message quotes none of it
	const h3 = makeHome();
	fs.writeFileSync(path.join(h3.home, ".claude.json"), `{"oauthAccount": ${SECRET}}`);
	const b3 = backup(h3);
	assert.equal(b3.code, 1);
	assert.match(b3.err, /\.claude\.json is not valid JSON( \(error at character \d+\))?; a restore could not put "mcpServers" back into it/);
	assert.ok(!fs.existsSync(h3.dest));
});

test("a folder where the backup has a file or a link, or the other way round, refuses before any write (no temp left)", () => {
	const cases = [
		["pi link is a folder", (h) => (fs.rmSync(path.join(h.agent, "xiegent-task.json")), fs.mkdirSync(path.join(h.agent, "xiegent-task.json")))],
		["agy file is a folder", (h) => (fs.rmSync(path.join(h.gem, "config", "config.json")), fs.mkdirSync(path.join(h.gem, "config", "config.json")))],
		["plugin folder is a file", (h) => (fs.rmSync(h.plugin, { recursive: true }), writeFile(h.plugin, "x"))],
		["a plugin file is a folder", (h) => (fs.rmSync(path.join(h.plugin, "plugin.json")), fs.mkdirSync(path.join(h.plugin, "plugin.json")))],
		["settings.json is a folder", (h) => (fs.rmSync(path.join(h.agent, "settings.json")), fs.mkdirSync(path.join(h.agent, "settings.json")))],
		["current .claude.json is not JSON", (h) => fs.writeFileSync(path.join(h.home, ".claude.json"), `{"k": ${SECRET}}`)],
	];
	for (const [label, change] of cases) {
		const h = makeHome();
		assert.equal(backup(h).code, 0);
		cutover(h);
		change(h);
		const live = snapshot(h.home);
		const r = restore(h);
		assert.equal(r.code, 1, label);
		assert.match(r.err, /REFUSED \(nothing was written\)/, label);
		assert.deepEqual(snapshot(h.home), live, `${label}: nothing written`);
		assert.deepEqual(leftovers(h.home), [], `${label}: no temp entry`);
	}
});

test("--home that differs from the backup's HOME refuses; bad usage and scope typos exit 2", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	const other = makeHome();
	const live = snapshot(other.home);
	const r = run(other, ["restore", "--home", other.home], restoreTool(h));
	assert.equal(r.code, 1);
	assert.match(r.err, /is not the HOME this backup was made from/);
	assert.deepEqual(snapshot(other.home), live);
	for (const args of [
		["restore", "--bogus"],
		["restore", "--scope", "pii"],
		["restore", "--scope", "pi,pi"],
		["restore", "--scope", ""],
		["restore", "--scop", "pi"],
		["backup", "--home", h.home],
		["backup", "--dest", path.join(h.root, "x"), "--scope", "agy,claud"],
		["backup", "--dest", path.join(h.root, "x"), "--revert-split-commits"],
		["frobnicate"],
		[],
	]) {
		const u = run(h, args, restoreTool(h));
		assert.equal(u.code, 2, args.join(" "));
		assert.match(u.err, /usage: node live-cutover\.mjs/);
	}
	assert.match(run(h, ["restore", "--scope", "pii"], restoreTool(h)).err, /unknown scope "pii" in --scope \(pick from pi, agy, claude/);
	assert.ok(!fs.existsSync(path.join(h.root, "x")));
});

test("M4: without --home the HOME in the manifest is compared with os.homedir(); a different one refuses with the reason", () => {
	const h = makeHome();
	const before = settingsOf(h).packages;
	const b = run(h, ["backup", "--dest", h.dest]);
	assert.equal(b.code, 0, b.err);
	assert.equal(readJson(path.join(h.dest, "manifest.json")).home, h.home, "the default HOME is os.homedir() of the child");
	cutover(h);
	const r = run(h, ["restore"], restoreTool(h));
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(settingsOf(h).packages, before);
	// the same backup run by another user (another os.homedir()) without --home
	const other = makeHome();
	cutover(h);
	const liveA = snapshot(h.home);
	const liveB = snapshot(other.home);
	const r2 = run(other, ["restore"], restoreTool(h));
	assert.equal(r2.code, 1);
	assert.match(r2.err, /REFUSED \(nothing was written\): the current home .* is not the HOME this backup was made from .*pass --home/);
	assert.deepEqual(snapshot(h.home), liveA, "the backup's HOME is not written");
	assert.deepEqual(snapshot(other.home), liveB);
	// an Orca folder other than the recorded one refuses too
	const env = { ...h.env, APPDATA: path.join(h.root, "elsewhere"), XDG_CONFIG_HOME: path.join(h.root, "elsewhere") };
	if (process.platform !== "darwin") {
		const r3 = run(h, ["restore"], restoreTool(h), env);
		assert.equal(r3.code, 1);
		assert.match(r3.err, /the Orca app data folder .* is not the one this backup was made from/);
	}
});

// ---------------------------------------------------------------- scopes

test("--scope agy restores only ~/.gemini (the old --agy-only); claude and pi stay as they are", () => {
	const h = makeHome();
	const gem0 = snapshot(h.gem, { mtime: false });
	assert.equal(backup(h).code, 0);
	cutover(h);
	const cl = snapshot(h.cl);
	const cj = fs.readFileSync(path.join(h.home, ".claude.json"), "utf8");
	const agent = snapshot(h.agent);
	const repoHead = git(h.env, h.repo, "rev-parse", "HEAD");
	const r = restore(h, ["--scope", "agy"]);
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(snapshot(h.gem, { mtime: false }), gem0);
	assert.deepEqual(snapshot(h.cl), cl);
	assert.equal(fs.readFileSync(path.join(h.home, ".claude.json"), "utf8"), cj);
	assert.deepEqual(snapshot(h.agent), agent);
	assert.equal(git(h.env, h.repo, "rev-parse", "HEAD"), repoHead);
	assert.doesNotMatch(r.out, /열린 pi 창/, "no pi hint for an agy-only restore");
	// a scope the backup lacks is refused
	const h2 = makeHome();
	assert.equal(backup(h2, ["--scope", "pi"]).code, 0);
	const r2 = restore(h2, ["--scope", "claude"]);
	assert.equal(r2.code, 1);
	assert.match(r2.err, /the backup has no claude scope/);
});

test("a folder link inside ~/.claude/skills is recorded, not followed; one added later is kept; a removed or moved one comes back", () => {
	const h = makeHome();
	const shared = path.join(h.home, "shared-skills");
	writeFile(path.join(shared, "linked", "SKILL.md"), "linked\n");
	writeFile(path.join(shared, "other", "SKILL.md"), "other\n");
	const type = WIN ? "junction" : "dir";
	const skills = path.join(h.cl, "skills");
	fs.symlinkSync(path.join(shared, "linked"), path.join(skills, "linked-skill"), type);
	fs.symlinkSync(path.join(shared, "linked"), path.join(skills, "moved-skill"), type);
	const b = backup(h, ["--scope", "claude"]);
	assert.equal(b.code, 0, b.err);
	assert.match(b.out, /folder +claude +.*skills \(3 files, 2 links recorded, not followed\)/);
	const m = readJson(path.join(h.dest, "manifest.json"));
	const items = m.entries.find((e) => e.rel === ".claude/skills").items;
	assert.equal(items["linked-skill"].type, "symlink");
	assert.equal(items["linked-skill"].linkType, "dir");
	assert.ok(!Object.keys(items).some((k) => k.startsWith("linked-skill/")), "not followed");
	assert.ok(!fs.existsSync(path.join(h.dest, "claude", "home", ".claude", "skills", "linked-skill")), "nothing copied through it");
	const shared0 = snapshot(shared);
	// after the backup: one link removed, one pointed elsewhere, Orca adds one, a new folder holds another
	fs.rmSync(path.join(skills, "linked-skill"));
	fs.rmSync(path.join(skills, "moved-skill"));
	fs.symlinkSync(path.join(shared, "other"), path.join(skills, "moved-skill"), type);
	fs.symlinkSync(path.join(shared, "other"), path.join(skills, "orca-added"), type);
	fs.mkdirSync(path.join(skills, "newdir"));
	fs.symlinkSync(path.join(shared, "other"), path.join(skills, "newdir", "inner"), type);
	writeFile(path.join(skills, "newdir", "extra.md"), "extra\n");
	const r = restore(h);
	assert.equal(r.code, 0, r.err);
	for (const n of ["linked-skill", "moved-skill"]) {
		assert.ok(fs.lstatSync(path.join(skills, n)).isSymbolicLink(), `${n} is a link again`);
		assert.equal(fs.realpathSync(path.join(skills, n)), path.join(shared, "linked"), `${n} points where it did`);
	}
	assert.ok(fs.lstatSync(path.join(skills, "orca-added")).isSymbolicLink(), "a folder link the backup does not have is kept");
	assert.match(r.out, /left as it is \(a folder link the backup does not have, -> .*other\): .*orca-added/);
	assert.ok(fs.lstatSync(path.join(skills, "newdir", "inner")).isSymbolicLink());
	assert.ok(!fs.existsSync(path.join(skills, "newdir", "extra.md")), "a file the backup does not have goes");
	assert.match(r.out, /left as it is \(a folder the backup does not have, holding something kept\): .*newdir/);
	assert.deepEqual(snapshot(shared), shared0, "nothing behind a link was written or removed");
	assert.deepEqual(leftovers(h.home), []);
});

// ---------------------------------------------------------------- pi links

test("a link that is a regular file at backup time is copied and restored as a file; an edited file is saved aside", () => {
	const h = makeHome({ linkAsFile: ["APPEND_SYSTEM.md"] });
	assert.equal(backup(h).code, 0);
	const m = readJson(path.join(h.dest, "manifest.json"));
	assert.equal(m.entries.find((e) => e.rel === ".pi/agent/APPEND_SYSTEM.md").kind, "file");
	const links = linkState(h);
	cutover(h);
	fs.writeFileSync(path.join(h.agent, "APPEND_SYSTEM.md"), "edited by hand\n");
	assert.equal(restore(h).code, 0);
	assert.deepEqual(linkState(h), links);
	const bak = fs.readdirSync(h.agent).filter((f) => f.startsWith("APPEND_SYSTEM.md.bak."));
	assert.equal(bak.length, 1, "the edited file was saved aside once");
	assert.equal(fs.readFileSync(path.join(h.agent, bak[0]), "utf8"), "edited by hand\n");
});

test("a link replaced by a regular file after the backup becomes a link again; the file is saved aside", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	const links = linkState(h);
	cutover(h);
	const p = path.join(h.agent, "xiegent-task.json");
	fs.rmSync(p);
	fs.writeFileSync(p, "a copy someone made\n");
	const r = restore(h);
	assert.equal(r.code, 0, r.err);
	assert.ok(fs.lstatSync(p).isSymbolicLink());
	assert.deepEqual(linkState(h), links);
	const bak = fs.readdirSync(h.agent).find((f) => f.startsWith("xiegent-task.json.bak."));
	assert.ok(bak);
	assert.equal(fs.readFileSync(path.join(h.agent, bak), "utf8"), "a copy someone made\n");
});

test("a link that cannot be created prints the Developer Mode hint, exits 1, uses no copy, leaves settings.json and no .bak", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	cutover(h);
	const p = path.join(h.agent, "xiegent-task.json");
	fs.rmSync(p);
	fs.writeFileSync(p, "a copy someone made\n");
	const settingsBefore = fs.readFileSync(path.join(h.agent, "settings.json"), "utf8");
	const clarBefore = fs.readlinkSync(path.join(h.agent, "xiegent-clarify.json"));
	const d = driver(h, "no-symlink", 'const deps = { symlink: () => { throw Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" }); } };');
	for (let i = 0; i < 2; i++) {
		const r = run(h, ["restore", "--home", h.home], d);
		assert.equal(r.code, 1);
		assert.match(r.err, /Developer Mode/);
		assert.match(r.err, /settings\.json was not changed/);
	}
	assert.equal(fs.readFileSync(path.join(h.agent, "settings.json"), "utf8"), settingsBefore, "settings.json untouched");
	assert.equal(fs.readlinkSync(path.join(h.agent, "xiegent-clarify.json")), clarBefore, "no copy put in place of the link");
	assert.equal(fs.readFileSync(p, "utf8"), "a copy someone made\n");
	assert.deepEqual(leftovers(h.home), [], "no temp entry left");
	assert.deepEqual(fs.readdirSync(h.agent).filter((f) => f.includes(".bak.")), [], "failed runs pile up no .bak files");
});

test("M3: a read-only target is reported (Windows) or replaced (elsewhere), never leaving a temp file", () => {
	const h = makeHome({ linkAsFile: ["APPEND_SYSTEM.md"] });
	assert.equal(backup(h).code, 0);
	cutover(h);
	const ro = [path.join(h.agent, "APPEND_SYSTEM.md"), path.join(h.gem, "config", "config.json")];
	fs.writeFileSync(ro[0], "edited\n");
	for (const p of ro) fs.chmodSync(p, 0o444);
	const r = restore(h);
	assert.deepEqual(leftovers(h.home), [], "no temp entry left");
	if (WIN) {
		assert.equal(r.code, 1);
		for (const p of ro) assert.ok(r.err.includes(`could not replace ${p} (EPERM, the file is read-only)`), p);
		assert.match(r.err, /settings\.json was not changed/);
		assert.deepEqual(fs.readdirSync(h.agent).filter((f) => f.includes(".bak.")), [], "the failed write leaves no .bak");
		for (const p of ro) fs.chmodSync(p, 0o666);
		const r2 = restore(h);
		assert.equal(r2.code, 0, r2.err);
	} else assert.equal(r.code, 0, r.err);
	assert.equal(fs.readFileSync(ro[0], "utf8"), "xiegent/APPEND_SYSTEM.md\n");
	assert.deepEqual(readJson(ro[1]), {});
	assert.equal(settingsOf(h).packages[0], OLD_PKG);
});

test("Low 2: a settings.json that cannot be written is reported after the links it changed, and the run says it did NOT finish", { skip: !WIN && "a read-only file can be replaced elsewhere" }, () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	cutover(h);
	const settings = path.join(h.agent, "settings.json");
	fs.chmodSync(settings, 0o444);
	const r = restore(h, ["--scope", "pi"]);
	fs.chmodSync(settings, 0o666);
	assert.equal(r.code, 1);
	assert.match(r.out, /relinked +.*xiegent-clarify\.json/, "the link change is printed");
	assert.ok(r.err.includes(`could not set key ${settings} (EPERM, the file is read-only)`), r.err);
	assert.match(r.err.trim().split("\n").pop(), /^restore did NOT finish: 1 problem\(s\), see the lines above\. What was put back stays/);
	assert.deepEqual(leftovers(h.home), []);
	const r2 = restore(h, ["--scope", "pi"]);
	assert.equal(r2.code, 0, r2.err);
	assert.match(r2.out, /link xiegent-clarify\.json: unchanged/, "the rerun skips what was done");
	assert.equal(settingsOf(h).packages[0], OLD_PKG);
});

test("M3 (Windows): a locked file is reported and the rest restored; a file only open is written in place", { skip: !WIN && "Windows file locks" }, () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	cutover(h);
	const locked = path.join(h.gem, "config", "config.json");
	const open = path.join(h.cl, "CLAUDE.md");
	const fdLock = fs.openSync(locked, fs.constants.O_RDONLY | UV_FS_O_EXLOCK);
	const fdOpen = fs.openSync(open, "r");
	let r;
	try {
		r = restore(h);
	} finally {
		fs.closeSync(fdLock);
		fs.closeSync(fdOpen);
	}
	assert.equal(r.code, 1);
	assert.ok(r.err.includes(`could not replace ${locked} (EBUSY)`), r.err);
	assert.match(r.out, /CLAUDE\.md +\(changed file => file from backup; written in place, not atomically/);
	assert.equal(fs.readFileSync(open, "utf8"), "# rules\n");
	assert.equal(settingsOf(h).packages[0], OLD_PKG, "the rest is restored");
	assert.deepEqual(leftovers(h.home), []);
	assert.match(r.err.trim().split("\n").pop(), /^restore did NOT finish: 1 problem/);
	const r2 = restore(h);
	assert.equal(r2.code, 0, r2.err);
	assert.deepEqual(readJson(locked), {});
});

// ---------------------------------------------------------------- M6, M8, Low fixes

test("M6: the restore run through a junction or a link to the backup folder still runs", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	cutover(h);
	const via = path.join(h.root, "via link");
	fs.symlinkSync(h.dest, via, WIN ? "junction" : "dir");
	const r = run(h, ["restore", "--home", h.home], path.join(via, "live-cutover.mjs"));
	assert.equal(r.code, 0, r.err);
	assert.match(r.out, /restore finished/);
	assert.equal(settingsOf(h).packages[0], OLD_PKG);
	const viaTool = path.join(h.root, "tool link");
	fs.symlinkSync(path.dirname(TOOL), viaTool, WIN ? "junction" : "dir");
	const d = run(h, ["backup", "--home", h.home, "--dest", path.join(h.root, "b2"), "--dry-run"], path.join(viaTool, "live-cutover.mjs"));
	assert.equal(d.code, 0, d.err);
	assert.match(d.out, /nothing was written/);
});

test("M8: a UTF-8 byte order mark is dropped before parsing and kept when the file is written back", () => {
	const h = makeHome({ bom: true });
	const before = settingsOf(h).packages;
	const cjPath = path.join(h.home, ".claude.json");
	fs.writeFileSync(cjPath, `\uFEFF${fs.readFileSync(cjPath, "utf8")}`);
	const b = backup(h);
	assert.equal(b.code, 0, b.err);
	const mPath = path.join(h.dest, "manifest.json");
	fs.writeFileSync(mPath, `\uFEFF${fs.readFileSync(mPath, "utf8")}`);
	cutover(h);
	const s = fs.readFileSync(path.join(h.agent, "settings.json"), "utf8");
	fs.writeFileSync(path.join(h.agent, "settings.json"), `\uFEFF${s}`);
	const cj = readJson(cjPath);
	cj.mcpServers = {};
	fs.writeFileSync(cjPath, `\uFEFF${JSON.stringify(cj)}`);
	const r = restore(h);
	assert.equal(r.code, 0, r.err);
	const out = fs.readFileSync(path.join(h.agent, "settings.json"), "utf8");
	assert.ok(out.startsWith("\uFEFF{\n"), "BOM and layout kept");
	assert.deepEqual(settingsOf(h).packages, before);
	const cjText = fs.readFileSync(cjPath, "utf8");
	assert.ok(cjText.startsWith('\uFEFF{"'), "a one-line file stays one line, with its BOM");
	assert.ok(!cjText.includes("\n"));
	assert.equal(readJson(cjPath).numStartups, 9);
	// a file without a BOM gets none
	const h2 = makeHome();
	assert.equal(backup(h2).code, 0);
	cutover(h2);
	assert.equal(restore(h2).code, 0);
	assert.ok(!fs.readFileSync(path.join(h2.agent, "settings.json"), "utf8").startsWith("\uFEFF"));
});

test("a settings.json that is a link is backed up through it and restored into its file, the link kept", () => {
	const h = makeHome();
	const real = path.join(h.home, "dotfiles", "pi-settings.json");
	writeFile(real, fs.readFileSync(path.join(h.agent, "settings.json"), "utf8"));
	fs.rmSync(path.join(h.agent, "settings.json"));
	fs.symlinkSync(real, path.join(h.agent, "settings.json"), "file");
	const before = settingsOf(h).packages;
	assert.equal(backup(h).code, 0);
	assert.equal(readJson(path.join(h.dest, "manifest.json")).entries.find((e) => e.rel === ".pi/agent/settings.json").linkTarget, real);
	const s = readJson(real);
	s.packages = [NEW_PKG];
	writeJson(real, s);
	const r = restore(h);
	assert.equal(r.code, 0, r.err);
	assert.ok(fs.lstatSync(path.join(h.agent, "settings.json")).isSymbolicLink(), "still a link");
	assert.deepEqual(readJson(real).packages, before);
	assert.deepEqual(leftovers(h.home), []);
});

test("a HOME path with spaces works end to end", () => {
	const h = makeHome({ homeName: "my fake home with  spaces" });
	assert.match(h.home, / {2}/);
	const packages = settingsOf(h).packages;
	const links = linkState(h);
	assert.equal(backup(h).code, 0);
	cutover(h);
	assert.equal(restore(h).code, 0);
	assert.deepEqual(settingsOf(h).packages, packages);
	assert.deepEqual(linkState(h), links);
});

test("M7: a file that cannot be copied refuses the backup instead of reporting it done; xiegent-memory.json is only recorded missing", () => {
	const h = makeHome();
	const failSettings = driver(
		h,
		"fail-copy-settings",
		'const deps = { copyFile: (src, dst) => { if (src.endsWith("settings.json") && src.includes(".pi")) throw Object.assign(new Error("EBUSY: resource busy or locked, copyfile"), { code: "EBUSY" }); fs.copyFileSync(src, dst); } };',
		TOOL,
	);
	const r = run(h, ["backup", "--home", h.home, "--dest", h.dest], failSettings);
	assert.equal(r.code, 1);
	assert.match(r.err, /REFUSED: .*settings\.json could not be copied .*EBUSY.* incomplete \(no manifest\.json\)/);
	assert.doesNotMatch(r.out, /backup done/);
	assert.ok(!fs.existsSync(path.join(h.dest, "manifest.json")), "no manifest, so restore refuses this folder");
	assert.ok(!fs.existsSync(path.join(h.dest, "live-cutover.mjs")));
	const h2 = makeHome();
	const failMem = driver(
		h2,
		"fail-copy-memjson",
		'const deps = { copyFile: (src, dst) => { if (src.endsWith("xiegent-memory.json")) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); fs.copyFileSync(src, dst); } };',
		TOOL,
	);
	const r2 = run(h2, ["backup", "--home", h2.home, "--dest", h2.dest], failMem);
	assert.equal(r2.code, 0, r2.err);
	assert.equal(readJson(path.join(h2.dest, "manifest.json")).entries.find((e) => e.rel === ".pi/agent/xiegent-memory.json").kind, "missing");
	// a plugin file that cannot be copied refuses too
	const h3 = makeHome();
	const failPlugin = driver(
		h3,
		"fail-copy-plugin",
		'const deps = { copyFile: (src, dst) => { if (src.endsWith("claude-guard.mjs")) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); fs.copyFileSync(src, dst); } };',
		TOOL,
	);
	const r3 = run(h3, ["backup", "--home", h3.home, "--dest", h3.dest], failPlugin);
	assert.equal(r3.code, 1);
	assert.match(r3.err, /claude-guard\.mjs could not be copied/);
});

test("review-fix: a parent folder turned into a regular file refuses before any write (ENOTDIR / Windows ENOENT)", () => {
	const h = makeHome();
	assert.equal(backup(h).code, 0);
	cutover(h);
	// replace ~/.gemini/config with a regular file: earlier targets like antigravity-cli/settings.json must stay untouched
	fs.rmSync(path.join(h.gem, "config"), { recursive: true });
	writeFile(path.join(h.gem, "config"), "not a folder\n");
	const live = snapshot(h.home);
	const r = restore(h);
	assert.equal(r.code, 1);
	assert.match(r.err, /REFUSED \(nothing was written\): .*\.gemini[\\/]config is a regular file now, blocking/);
	assert.deepEqual(snapshot(h.home), live, "nothing written before refusal");
	assert.deepEqual(leftovers(h.home), []);
});

test("review-fix: a dangling link of unknown type is warned and recorded as unknown on backup, and preserved (never removed or guessed) on restore", () => {
	const linkKind = WIN ? "junction" : "dir";
	// 1. Dangling folder link NOT in backup (P2c): preserved and reported, not deleted
	const h1 = makeHome();
	assert.equal(backup(h1, ["--scope", "claude"]).code, 0);
	const ghost1 = path.join(h1.root, "ghost-not-in-backup");
	fs.mkdirSync(ghost1, { recursive: true });
	const dangling1 = path.join(h1.cl, "skills", "orca-dangling");
	fs.symlinkSync(ghost1, dangling1, linkKind);
	fs.rmdirSync(ghost1);
	const r1 = restore(h1, ["--scope", "claude"]);
	assert.equal(r1.code, 0, r1.err);
	assert.ok(fs.lstatSync(dangling1).isSymbolicLink(), "dangling link not in backup is kept");
	assert.match(r1.out, /left as it is \(a dangling link of unknown type the backup does not have, -> .*ghost-not-in-backup\): .*orca-dangling/);
	assert.equal(r1.out.trim().split(/\r?\n/).pop(), "restore finished; 1 link of unknown type left as it is (see above).");

	// 2. Dangling folder link PRESENT at backup time (P2d): warned, recorded as linkType "unknown", not guessed as file link on restore
	const h2 = makeHome();
	const ghost2 = path.join(h2.root, "ghost-at-backup");
	fs.mkdirSync(ghost2, { recursive: true });
	const dangling2 = path.join(h2.cl, "skills", "dangling-at-backup");
	fs.symlinkSync(ghost2, dangling2, linkKind);
	fs.rmdirSync(ghost2);
	const b2 = backup(h2, ["--scope", "claude"]);
	assert.equal(b2.code, 0, b2.err);
	assert.match(b2.out, /warn +claude +.*dangling-at-backup.*link type unknown, recorded as unknown/);
	const m2 = readJson(path.join(h2.dest, "manifest.json"));
	const rec = m2.entries.find((e) => e.rel === ".claude/skills").items["dangling-at-backup"];
	assert.equal(rec.type, "symlink");
	assert.equal(rec.linkType, "unknown");
	// still present with same target -> unchanged
	const r2a = restore(h2, ["--scope", "claude"]);
	assert.equal(r2a.code, 0, r2a.err);
	assert.ok(fs.lstatSync(dangling2).isSymbolicLink());
	assert.equal(r2a.out.trim().split(/\r?\n/).pop(), "restore finished: nothing needed to change.");
	// replaced by a regular file -> preserved and reported in summary line, not overwritten with a guessed link type
	fs.rmSync(dangling2);
	writeFile(dangling2, "kept user file\n");
	const r2b = restore(h2, ["--scope", "claude"]);
	assert.equal(r2b.code, 0, r2b.err);
	assert.equal(fs.readFileSync(dangling2, "utf8"), "kept user file\n");
	assert.match(r2b.out, /left as it is \(backup link dangling-at-backup -> .*had unknown type; not replaced with a different link type\)/);
	assert.equal(r2b.out.trim().split(/\r?\n/).pop(), "restore finished; 1 link of unknown type left as it is (see above).");
	// removed -> skipped and reported in summary line, not recreated as a guessed file link
	fs.rmSync(dangling2);
	const r2c = restore(h2, ["--scope", "claude"]);
	assert.equal(r2c.code, 0, r2c.err);
	assert.ok(!fs.existsSync(dangling2), "not recreated as a guessed file link");
	assert.match(r2c.out, /skipped \(backup link dangling-at-backup -> .*had unknown type; not recreated as a guessed link type\)/);
	assert.equal(r2c.out.trim().split(/\r?\n/).pop(), "restore finished; 1 link of unknown type left as it is (see above).");
	// replaced by a real folder (N2f): refused before any write so user files inside survive
	writeFile(path.join(dangling2, "SKILL.md"), "# reinstalled by user\n");
	writeFile(path.join(dangling2, "scripts", "run.mjs"), "// user script\n");
	const r2d = restore(h2, ["--scope", "claude"]);
	assert.equal(r2d.code, 1);
	assert.match(r2d.err, /REFUSED \(nothing was written\): .*dangling-at-backup is a folder now, where the backup has a link/);
	assert.equal(fs.readFileSync(path.join(dangling2, "SKILL.md"), "utf8"), "# reinstalled by user\n");
	assert.equal(fs.readFileSync(path.join(dangling2, "scripts", "run.mjs"), "utf8"), "// user script\n");

	// 3. A pi link (PI_LINKS) dangling at backup time (N2a): relinked as a file link to the backup target (never mixed with settings.json)
	const h3 = makeHome();
	const oldTarget = path.join(h3.home, "xiegent", "config", "xiegent-task.json");
	fs.rmSync(oldTarget);
	const b3 = backup(h3, ["--scope", "pi"]);
	assert.equal(b3.code, 0, b3.err);
	assert.equal(readJson(path.join(h3.dest, "manifest.json")).entries.find((e) => e.rel === ".pi/agent/xiegent-task.json").linkType, "unknown");
	cutover(h3);
	const taskLink = path.join(h3.agent, "xiegent-task.json");
	fs.rmSync(taskLink);
	fs.symlinkSync(path.join(h3.home, "xiegent-pi", "config", "xiegent-task.json"), taskLink, "file");
	const r3 = restore(h3, ["--scope", "pi"]);
	assert.equal(r3.code, 0, r3.err);
	assert.equal(fs.readlinkSync(taskLink), oldTarget, "PI_LINKS is restored to its backup target as a file link");
	assert.equal(settingsOf(h3).packages[0], OLD_PKG);
	assert.equal(r3.out.trim().split(/\r?\n/).pop(), "restore finished.");
});

// Exercise the copy shipped in a backup. Injected EPERM, not a real Windows lock.
function restoreOverLink(h, inject) {
	const d = driver(h, "fail-rename-link", `const dst = ${JSON.stringify(path.join(h.plugin, "plugin.json"))};
const origRename = fs.renameSync;
fs.symlinkSync = () => { throw new Error("do not reconstruct the link"); };
let attempts = 0;
const busy = () => { throw Object.assign(new Error("injected busy file"), { code: "EPERM" }); };
fs.renameSync = (a, b) => {
  if (b === dst) {
    attempts++;
    ${inject}
  }
  return origRename(a, b);
};
const deps = {};`);
	return run(h, ["restore", "--home", h.home, "--scope", "agy"], d);
}

function brokenPluginLink(kind) {
	const h = makeHome();
	assert.equal(backup(h, ["--scope", "agy"]).code, 0);
	const dst = path.join(h.plugin, "plugin.json");
	const ghost = path.join(h.root, "gone");
	fs.rmSync(dst);
	fs.symlinkSync(ghost, dst, kind);
	return { h, dst, target: fs.readlinkSync(dst), ino: fs.lstatSync(dst, { bigint: true }).ino };
}

for (const kind of ["file", WIN ? "junction" : "dir"]) {
	test(`two failed replacements put the original dangling ${kind} link back, without guessing its type`, () => {
		const { h, dst, target, ino } = brokenPluginLink(kind);
		const r = restoreOverLink(h, "if (attempts <= 2) busy();");
		assert.equal(r.code, 1);
		assert.match(r.err, /could not replace .*plugin\.json \(EPERM\); it was left as it was\./);
		assert.equal(fs.readlinkSync(dst), target);
		assert.equal(fs.lstatSync(dst, { bigint: true }).ino, ino, "the same link, not a reconstruction");
		assert.deepEqual(leftovers(h.home), []);
	});
}

test("a successful retry installs the replacement and leaves no parked link", () => {
	const { h, dst } = brokenPluginLink(WIN ? "junction" : "dir");
	const r = restoreOverLink(h, "if (attempts === 1) busy();");
	assert.equal(r.code, 0, r.err);
	assert.equal(fs.lstatSync(dst).isFile(), true);
	assert.equal(readJson(dst).name, "xiegent");
	assert.deepEqual(leftovers(h.home), []);
});

test("if rollback also fails, report where the original link still exists", () => {
	const { h, dst, target, ino } = brokenPluginLink("file");
	const r = restoreOverLink(h, "busy();");
	assert.equal(r.code, 1);
	assert.match(r.err, /could not replace .*plugin\.json \(EPERM\); .*original link.*saved at/);
	assert.doesNotMatch(r.err, /plugin\.json.*it was left as it was/);
	assert.equal(fs.lstatSync(dst, { throwIfNoEntry: false }), undefined);
	const saved = leftovers(h.home);
	assert.equal(saved.length, 1);
	const from = path.join(h.home, saved[0]);
	assert.ok(r.err.includes(from));
	assert.equal(fs.readlinkSync(from), target);
	assert.equal(fs.lstatSync(from, { bigint: true }).ino, ino);
	// A second restore after interruption must not silently prune even a now-live file link.
	writeFile(target, "external");
	const again = restore(h, ["--scope", "agy"]);
	assert.equal(again.code, 1);
	assert.match(again.err, /REFUSED .*interrupted restore/);
	assert.ok(again.err.includes(from));
	assert.equal(fs.readlinkSync(from), target);
	assert.equal(fs.readFileSync(target, "utf8"), "external");
});

test("a newly occupied destination is not overwritten during rollback or in-place fallback", () => {
	const { h, dst, target } = brokenPluginLink("file");
	const r = restoreOverLink(h, 'if (attempts === 2) fs.writeFileSync(dst, "new"); busy();');
	assert.equal(r.code, 1);
	assert.equal(fs.readFileSync(dst, "utf8"), "new");
	const saved = leftovers(h.home);
	assert.equal(saved.length, 1);
	assert.equal(fs.readlinkSync(path.join(h.home, saved[0])), target);
});

test("the backup reports cleanup failure without writing through the original link", () => {
	const { h, dst, target } = brokenPluginLink("file");
	writeFile(target, "external");
	const r = restoreOverLink(h, 'if (attempts === 1) busy(); if (attempts === 2) fs.unlinkSync = busy;');
	assert.equal(r.code, 1);
	assert.match(r.err, /replacement installed; .*original link saved at/);
	assert.equal(readJson(dst).name, "xiegent");
	assert.equal(fs.readFileSync(target, "utf8"), "external");
	const saved = leftovers(h.home);
	assert.equal(saved.length, 1);
	assert.equal(fs.readlinkSync(path.join(h.home, saved[0])), target);
});

test("a cutover interrupted at a top-level link preserves the parked link on rerun", () => {
	const h = makeHome();
	assert.equal(backup(h, ["--scope", "claude"]).code, 0);
	const dst = path.join(h.cl, "CLAUDE.md");
	const saved = `${dst}.restore-link`;
	fs.rmSync(dst);
	fs.symlinkSync(path.join(h.root, "ghost"), saved, "file");
	const before = snapshot(h.home);
	const r = restore(h, ["--scope", "claude"]);
	assert.equal(r.code, 1);
	assert.match(r.err, /REFUSED .*interrupted restore/);
	assert.ok(r.err.includes(saved));
	assert.deepEqual(snapshot(h.home), before);
});
