import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyMigration, planMigration } from "../extensions/xiegent-ux/portable-env/migrate.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
// Fake secret built at runtime only; never a literal in this file.
const FAKE = ["sk", "ant", "x".repeat(24)].join("-");

function write(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}
function fwd(p) {
	return p.replace(/\\/g, "/");
}
function listFiles(root, acc = []) {
	if (!fs.existsSync(root)) return acc;
	for (const e of fs.readdirSync(root, { withFileTypes: true })) {
		const p = path.join(root, e.name);
		if (e.isDirectory()) listFiles(p, acc);
		else if (e.isFile()) acc.push(p);
	}
	return acc;
}
function snapshot(root) {
	const out = {};
	for (const f of listFiles(root)) out[path.relative(root, f)] = fs.readFileSync(f);
	return out;
}
function tryLink(target, link) {
	fs.mkdirSync(path.dirname(link), { recursive: true });
	try {
		fs.symlinkSync(target, link);
	} catch {
		fs.copyFileSync(target, link);
	}
}

function fixture() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-mig-")));
	const homedir = path.join(root, "home");
	const agentDir = path.join(root, "agent");
	const repoDir = path.join(root, "repo");
	const privateDir = path.join(root, "private");
	const backupRoot = path.join(root, "backups");
	write(
		path.join(repoDir, "config", "packages.json"),
		JSON.stringify({
			minPiVersion: "1.4.0",
			packages: ["npm:public-pkg", "git:github.com/inhyoe/pi-stereo-view@2aae6fe", "npm:opensec-pi-todo"],
		}),
	);
	write(path.join(repoDir, "config", "APPEND_SYSTEM.md"), "personal append\n");
	write(path.join(repoDir, "config", "xiegent-task.json"), '{\n  "roles": {}\n}\n');
	tryLink(path.join(repoDir, "config", "APPEND_SYSTEM.md"), path.join(agentDir, "APPEND_SYSTEM.md"));
	tryLink(path.join(repoDir, "config", "xiegent-task.json"), path.join(agentDir, "xiegent-task.json"));
	write(
		path.join(agentDir, "settings.json"),
		JSON.stringify(
			{
				deviceId: "do-not-copy",
				defaultProvider: "anthropic",
				defaultModel: "m1",
				defaultThinkingLevel: "xhigh",
				enabledModels: ["anthropic/m1"],
				compaction: { enabled: true },
				packages: [
					"..\\..\\xiegent",
					"npm:public-pkg",
					"npm:@llblab/pi-telegram",
					"git:github.com/inhyoe/pi-stereo-view@2aae6fe",
					"npm:opensec-pi-todo@1.0.0",
					"npm:personal-pkg@2.0.0",
				],
				piBolt: { packages: ["-npm:pi-web-access", "npm:opensec-pi-todo@2.13.1"], packagesOverlay: true },
				skills: [
					"!**/.agents/skills/**",
					`+${fwd(homedir)}/.agents/skills/foo/SKILL.md`,
					`+${fwd(homedir)}/.agents/skills/ui-design/bar/SKILL.md`,
				],
			},
			null,
			2,
		),
	);
	write(
		path.join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				plane: { url: "https://example.invalid" },
				csearch: {
					command: `${fwd(homedir)}/bin/csearch`,
					args: [`${fwd(repoDir)}/tools/x`, `${fwd(privateDir)}/data`],
					env: { PYTHONUTF8: "1" },
				},
			},
		}),
	);
	write(path.join(agentDir, "extensions", "orca-a.ts"), "export {};\n");
	write(path.join(agentDir, "extensions", "telegram.ts"), "export {};\n");
	write(path.join(agentDir, "extensions", "todo.ts.disabled"), "export {};\n");
	write(path.join(homedir, "CLAUDE.md"), "personal claude\n");
	write(path.join(homedir, ".agents", "skills", "foo", "SKILL.md"), "# foo\n");
	write(path.join(homedir, ".agents", "skills", "foo", "ref.md"), "ref\n");
	write(path.join(homedir, ".agents", "skills", "ui-design", "bar", "SKILL.md"), "# bar\n");
	write(path.join(agentDir, "auth.json"), JSON.stringify({ key: FAKE }));
	write(path.join(agentDir, ".env"), `TOKEN=${FAKE}\n`);
	fs.mkdirSync(privateDir, { recursive: true });
	return { root, homedir, agentDir, repoDir, privateDir, backupRoot };
}
const planOf = (f) => planMigration({ agentDir: f.agentDir, homedir: f.homedir, repoDir: f.repoDir, privateDir: f.privateDir });
const fileOf = (plan, rel) => plan.files.find((x) => x.relPath === rel);

test("row1 win32 home skill paths rewritten and no absolute home remains", () => {
	const f = fixture();
	write(
		path.join(f.agentDir, "settings.json"),
		JSON.stringify({
			skills: [
				"!**/.agents/skills/**",
				"+C:/Users/fake-win-user/.agents/skills/foo/SKILL.md",
				"+C:\\Users\\FAKE-WIN-USER\\.agents\\skills\\ui-design\\bar\\SKILL.md",
			],
		}),
	);
	write(path.join(f.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { plane: { url: "https://example.invalid" } } }));
	const plan = planMigration({
		agentDir: f.agentDir,
		homedir: "C:\\Users\\fake-win-user",
		repoDir: f.repoDir,
		privateDir: f.privateDir,
		platform: "win32",
	});
	assert.deepEqual(plan.blocking, []);
	assert.deepEqual(JSON.parse(fileOf(plan, "overlay/settings.overlay.json").text), {
		skills: ["!**/.agents/skills/**", "+~/.agents/skills/foo/SKILL.md", "+~/.agents/skills/ui-design/bar/SKILL.md"],
	});
	for (const file of plan.files) assert.doesNotMatch(file.text, /[A-Za-z]:[\\/]Users[\\/]|fake-win-user|\/home\//i, file.relPath);
	// A home path of a different user cannot be rewritten: only the remaining-home check catches it.
	write(path.join(f.agentDir, "extensions", "orca-a.ts"), "// see C:/Users/other/notes\n");
	const blocked = planMigration({ agentDir: f.agentDir, homedir: "C:\\Users\\fake-win-user", repoDir: f.repoDir, privateDir: f.privateDir, platform: "win32" });
	assert.ok(blocked.blocking.some((b) => b.includes("absolute-home-path")), JSON.stringify(blocked.blocking));
});

test("win32 drive-less home path (/Users/<name>, Git Bash form) becomes ~ and a drive-letter path is not cut", () => {
	const f = fixture();
	write(
		path.join(f.agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				"context-mode": { command: "/Users/fake-win-user/.pi/agent/npm/node_modules/.bin/context-mode" },
				csearch: { command: "C:/Users/fake-win-user/bin/csearch", args: ["/users/FAKE-WIN-USER/data"] },
			},
		}),
	);
	const plan = planMigration({ agentDir: f.agentDir, homedir: "C:\\Users\\fake-win-user", repoDir: f.repoDir, privateDir: f.privateDir, platform: "win32" });
	assert.deepEqual(plan.blocking.filter((b) => b.includes("mcp.json")), []);
	assert.deepEqual(JSON.parse(fileOf(plan, "overlay/mcp.json").text).mcpServers, {
		"context-mode": { command: "~/.pi/agent/npm/node_modules/.bin/context-mode" },
		csearch: { command: "~/bin/csearch", args: ["~/data"] },
	});
	// MSYS and WSL forms of the same home also become ~; a path start is required, so URLs, `~/…`, other
	// drives and other users are never cut (review t26 finding 4).
	write(
		path.join(f.agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				msys: { command: "/c/Users/fake-win-user/bin/a", args: ["/mnt/c/Users/fake-win-user/bin/b"] },
				keep: { url: "https://example.invalid/Users/fake-win-user/x", args: ["~/Users/fake-win-user/y", "/mnt/c/xiegent"] },
			},
		}),
	);
	const forms = planMigration({ agentDir: f.agentDir, homedir: "C:\\Users\\fake-win-user", repoDir: f.repoDir, privateDir: f.privateDir, platform: "win32" });
	assert.deepEqual(forms.blocking.filter((b) => b.includes("mcp.json")), []);
	assert.deepEqual(JSON.parse(fileOf(forms, "overlay/mcp.json").text).mcpServers, {
		msys: { command: "~/bin/a", args: ["~/bin/b"] },
		keep: { url: "https://example.invalid/Users/fake-win-user/x", args: ["~/Users/fake-win-user/y", "/mnt/c/xiegent"] },
	});
	// win32 is case-insensitive: lowercase and mixed-case drive-less forms of other homes are blocked too (re-review t27).
	for (const other of [
		"D:/Users/fake-win-user/x",
		"/c/Users/other/x",
		"/mnt/d/Users/other/x",
		"/c/users/other/x",
		"/mnt/d/users/other/x",
		"/MNT/d/Users/other/x",
		"/d/users/fake-win-user/x",
		"/users/other/x",
	]) {
		write(path.join(f.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { s: { command: other } } }));
		const p = planMigration({ agentDir: f.agentDir, homedir: "C:\\Users\\fake-win-user", repoDir: f.repoDir, privateDir: f.privateDir, platform: "win32" });
		assert.ok(p.blocking.some((b) => b.includes("overlay/mcp.json") && b.includes("absolute-home-path")), `${other}: ${JSON.stringify(p.blocking)}`);
	}
	// A skill entry prefix (+, -, !) is a path start: the user's own lowercase home is rewritten, not leaked.
	write(
		path.join(f.agentDir, "settings.json"),
		JSON.stringify({ skills: ["!**/.agents/skills/**", "-/users/fake-win-user/.agents/skills/foo/SKILL.md"] }),
	);
	write(path.join(f.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { s: { url: "https://example.invalid" } } }));
	const skills = planMigration({ agentDir: f.agentDir, homedir: "C:\\Users\\fake-win-user", repoDir: f.repoDir, privateDir: f.privateDir, platform: "win32" });
	assert.deepEqual(skills.blocking, []);
	assert.deepEqual(JSON.parse(fileOf(skills, "overlay/settings.overlay.json").text).skills, [
		"!**/.agents/skills/**",
		"-~/.agents/skills/foo/SKILL.md",
	]);
	fs.rmSync(path.join(f.agentDir, "settings.json"));
	write(
		path.join(f.agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { "context-mode": { command: "/Users/fake-win-user/.pi/agent/npm/node_modules/.bin/context-mode" } } }),
	);
	// The drive-less form is a win32 rule only: on darwin /Users/<name> is a different user's home.
	const posix = planMigration({ agentDir: f.agentDir, homedir: "/Users/someone-else", repoDir: f.repoDir, privateDir: f.privateDir, platform: "darwin" });
	assert.ok(posix.blocking.some((b) => b.includes("overlay/mcp.json") && b.includes("absolute-home-path")), JSON.stringify(posix.blocking));
});

test("a skill data file over 1 MB but under the 10 MB file cap is copied (spec R8 limit)", () => {
	const f = fixture();
	fs.writeFileSync(path.join(f.homedir, ".agents", "skills", "foo", "font-index.json"), `[${"0,".repeat(600_000)}0]`);
	const plan = planOf(f);
	assert.deepEqual(plan.blocking.filter((b) => b.includes("font-index.json")), []);
	assert.ok(plan.files.some((x) => x.relPath === "overlay/skills/foo/font-index.json"), "copied");
});

test("row2/9-1 secret files never copied; memory history and dirs untouched", () => {
	const f = fixture();
	const git = (args) => execFileSync("git", args, { cwd: f.privateDir, encoding: "utf8" });
	git(["init", "-q", "-b", "main"]);
	for (let i = 1; i <= 3; i++) {
		write(path.join(f.privateDir, "global", "rules.md"), `# r${i}\n`);
		write(path.join(f.privateDir, "projects", "demo", "note.md"), `n${i}\n`);
		git(["add", "-A"]);
		git(["commit", "-qm", `c${i}`]);
	}
	const beforeLog = git(["log", "--format=%s"]);
	const plan = planOf(f);
	assert.deepEqual(plan.blocking, []);
	// packages: local path and public dropped; forced-personal kept even though publicly listed
	const settings = JSON.parse(fileOf(plan, "overlay/settings.overlay.json").text);
	assert.deepEqual(settings.packages, [
		"npm:@llblab/pi-telegram",
		"git:github.com/inhyoe/pi-stereo-view@2aae6fe",
		"npm:opensec-pi-todo@1.0.0",
		"npm:personal-pkg@2.0.0",
	]);
	assert.equal("deviceId" in settings, false);
	assert.deepEqual(JSON.parse(fileOf(plan, "overlay/extensions/manifest.json").text), { "orca-a.ts": {}, "telegram.ts": {} });
	assert.deepEqual(JSON.parse(fileOf(plan, "overlay/skills/manifest.json").text), {
		schemaVersion: 1,
		skills: [
			{ name: "foo", source: "local" },
			{ name: "ui-design/bar", source: "local" },
		],
	});
	const mcp = fileOf(plan, "overlay/mcp.json").text;
	assert.match(mcp, /~\/bin\/csearch/);
	assert.match(mcp, /\$\{XIEGENT_REPO\}\/tools\/x/);
	assert.match(mcp, /\$\{XIEGENT_PRIVATE\}\/data/);
	const res = applyMigration(plan, { backupRoot: f.backupRoot });
	assert.ok(res.written.length > 0);
	assert.equal(git(["log", "--format=%s"]), beforeLog);
	assert.equal(fs.readFileSync(path.join(f.privateDir, "global", "rules.md"), "utf8"), "# r3\n");
	assert.equal(
		JSON.parse(fs.readFileSync(path.join(f.privateDir, "overlay", "settings.overlay.json"), "utf8")).skills[1],
		"+~/.agents/skills/foo/SKILL.md",
	);
	for (const dir of [f.privateDir, f.backupRoot]) {
		for (const file of listFiles(dir)) assert.equal(fs.readFileSync(file).includes(Buffer.from(FAKE)), false, file);
	}
	assert.equal(listFiles(f.privateDir).some((p) => /auth|\.env/i.test(path.basename(p)) && !p.endsWith(".gitignore")), false);
	const ignore = fs.readFileSync(path.join(f.privateDir, ".gitignore"), "utf8");
	for (const pat of ["*auth*.json", ".env", ".xiegent-env-state.json", "mcp.local.json", "*.pem"]) assert.ok(ignore.includes(pat), pat);
});

test("row3/9-2 mcp env literal blocks, nothing written, originals byte-identical", () => {
	const f = fixture();
	write(
		path.join(f.agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { plane: { command: "x", env: { PLANE_API_KEY: FAKE } } } }),
	);
	const beforeAgent = snapshot(f.agentDir);
	const beforePrivate = snapshot(f.privateDir);
	const plan = planOf(f);
	assert.ok(plan.blocking.length > 0);
	assert.ok(plan.blocking.some((b) => b.includes("overlay/mcp.json")));
	for (const b of plan.blocking) assert.equal(b.includes(FAKE), false);
	assert.throws(() => applyMigration(plan, { backupRoot: f.backupRoot }));
	assert.deepEqual(snapshot(f.agentDir), beforeAgent);
	assert.deepEqual(snapshot(f.privateDir), beforePrivate);
	assert.equal(fs.existsSync(f.backupRoot), false);
	// A non-secret-shaped literal is caught only by the mcp env check, not by the secret scan.
	write(path.join(f.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { plane: { command: "x", env: { PLANE_API_KEY: "plain-value" } } } }));
	const plan2 = planOf(f);
	assert.ok(plan2.blocking.some((b) => b.includes("mcp-env-literal")), JSON.stringify(plan2.blocking));
});

test("row4 skill symlink escape blocks", () => {
	const f = fixture();
	const outside = path.join(f.root, "outside.txt");
	write(outside, "outside\n");
	fs.symlinkSync(outside, path.join(f.homedir, ".agents", "skills", "foo", "evil.txt"));
	const plan = planOf(f);
	assert.ok(plan.blocking.some((b) => b.includes("overlay/skills/foo")), JSON.stringify(plan.blocking));
});

test("row4 oversized skill blocks: a 6 MB file trips the 5 MB skill cap, an 11 MB file also trips the 10 MB file cap", () => {
	const f = fixture();
	const big = path.join(f.homedir, ".agents", "skills", "foo", "big.bin");
	fs.writeFileSync(big, Buffer.alloc(6 * 1024 * 1024, 65));
	const plan = planOf(f);
	assert.ok(plan.blocking.includes("blocked overlay/skills/foo: skill-too-large"), JSON.stringify(plan.blocking));
	assert.equal(plan.files.some((x) => x.relPath === "overlay/skills/foo/big.bin"), false, "not copied");
	fs.writeFileSync(big, Buffer.alloc(11 * 1024 * 1024, 65));
	const plan2 = planOf(f);
	assert.ok(plan2.blocking.includes("blocked overlay/skills/foo: skill-too-large"), JSON.stringify(plan2.blocking));
	assert.ok(plan2.blocking.some((b) => b.includes("big.bin") && b.includes("too-large")), JSON.stringify(plan2.blocking));
});

test("row5 second apply rewrites nothing; existing overlay backed up before changing apply", () => {
	const f = fixture();
	applyMigration(planOf(f), { backupRoot: f.backupRoot });
	const targets = listFiles(path.join(f.privateDir, "overlay"));
	const mtimes = new Map(targets.map((p) => [p, fs.statSync(p).mtimeMs]));
	const res2 = applyMigration(planOf(f), { backupRoot: f.backupRoot });
	assert.deepEqual(res2.written, []);
	for (const [p, m] of mtimes) assert.equal(fs.statSync(p).mtimeMs, m, p);
	write(path.join(f.homedir, "CLAUDE.md"), "personal claude v2\n");
	const res3 = applyMigration(planOf(f), { backupRoot: f.backupRoot });
	assert.deepEqual(res3.written, ["overlay/CLAUDE.md"]);
	const backed = listFiles(f.backupRoot).filter((p) => p.includes("existing-overlay") && p.endsWith("CLAUDE.md"));
	assert.ok(backed.some((p) => fs.readFileSync(p, "utf8") === "personal claude\n"));
});

test("posix (darwin) skill copy, row4 gates, escaped and +-prefixed home paths block", () => {
	const f = fixture();
	const darwin = { agentDir: f.agentDir, homedir: f.homedir, repoDir: f.repoDir, privateDir: f.privateDir, platform: "darwin" };
	const plan = planMigration(darwin);
	assert.deepEqual(plan.blocking, []);
	assert.deepEqual(JSON.parse(fileOf(plan, "overlay/skills/manifest.json").text).skills, [
		{ name: "foo", source: "local" },
		{ name: "ui-design/bar", source: "local" },
	]);
	assert.ok(fileOf(plan, "overlay/skills/foo/SKILL.md"));
	// row4 gates reachable on POSIX: symlink escape inside a skill blocks
	const outside = path.join(f.root, "outside.txt");
	write(outside, "outside\n");
	fs.symlinkSync(outside, path.join(f.homedir, ".agents", "skills", "foo", "evil.txt"));
	assert.ok(planMigration(darwin).blocking.some((b) => b.includes("symlink-escape")));
	fs.unlinkSync(path.join(f.homedir, ".agents", "skills", "foo", "evil.txt"));
	// JSON/TS-escaped windows home path (double backslash in raw text) blocks
	write(path.join(f.agentDir, "extensions", "orca-a.ts"), 'const p = "C:\\\\Users\\\\other\\\\bin.exe";\n');
	assert.ok(planMigration(darwin).blocking.some((b) => b.includes("absolute-home-path")));
	write(path.join(f.agentDir, "extensions", "orca-a.ts"), "export {};\n");
	// unrewritten +-prefixed POSIX home skill path blocks
	const s = JSON.parse(fs.readFileSync(path.join(f.agentDir, "settings.json"), "utf8"));
	s.skills.push("+/Users/other/.agents/skills/foo/SKILL.md");
	write(path.join(f.agentDir, "settings.json"), JSON.stringify(s));
	assert.ok(planMigration(darwin).blocking.some((b) => b.includes("absolute-home-path")));
	// a -<homedir> excluded skill entry is not copied
	s.skills = ["!**/.agents/skills/**", `-${fwd(f.homedir)}/.agents/skills/foo/SKILL.md`];
	write(path.join(f.agentDir, "settings.json"), JSON.stringify(s));
	assert.equal(fileOf(planMigration(darwin), "overlay/skills/manifest.json"), undefined);
});

test("cli dry run prints status lines, apply writes, blocking exits 1 without leaking", () => {
	const f = fixture();
	const env = {
		...process.env,
		HOME: f.homedir,
		USERPROFILE: f.homedir,
		PI_CODING_AGENT_DIR: f.agentDir,
		XIEGENT_PRIVATE_DIR: f.privateDir,
		XIEGENT_REPO_DIR: f.repoDir,
		XIEGENT_BACKUP_ROOT: f.backupRoot,
	};
	const script = path.join(repoRoot, "scripts", "portable-env-migrate.mjs");
	const dry = spawnSync(process.execPath, [script], { env, encoding: "utf8" });
	assert.equal(dry.status, 0, dry.stderr);
	assert.match(dry.stdout, /new\s+overlay\/settings\.overlay\.json\s+\d+/);
	const mcpPath = path.join(f.agentDir, "mcp.json");
	const goodMcp = fs.readFileSync(mcpPath);
	write(mcpPath, JSON.stringify({ mcpServers: { p: { env: { API_KEY: FAKE } } } }));
	const bad = spawnSync(process.execPath, [script], { env, encoding: "utf8" });
	assert.equal(bad.status, 1);
	assert.equal((bad.stdout + bad.stderr).includes(FAKE), false);
	fs.writeFileSync(mcpPath, goodMcp);
	const applied = spawnSync(process.execPath, [script, "--apply"], { env, encoding: "utf8" });
	assert.equal(applied.status, 0, applied.stderr);
	const overlayPath = path.join(f.privateDir, "overlay", "settings.overlay.json");
	assert.ok(fs.existsSync(overlayPath));
	// Once the overlay settings exist (here, or pulled from another PC) the migration refuses, dry run or not.
	const owner = fs.readFileSync(overlayPath);
	for (const args of [[script], [script, "--apply"]]) {
		const again = spawnSync(process.execPath, args, { env, encoding: "utf8" });
		assert.equal(again.status, 1, args.join(" "));
		assert.match(again.stderr, /refused: .*settings\.overlay\.json already exists/);
		assert.doesNotMatch(again.stdout, /^(new|changed|unchanged|written)\s/m);
	}
	assert.deepEqual(fs.readFileSync(overlayPath), owner);
});

test("Telegram is not forced into the personal overlay: a publicly listed copy is dropped like any public package", () => {
	const f = fixture();
	const publicPath = path.join(f.repoDir, "config", "packages.json");
	const pub = JSON.parse(fs.readFileSync(publicPath, "utf8"));
	pub.packages.push("npm:@llblab/pi-telegram");
	write(publicPath, JSON.stringify(pub));
	const packages = JSON.parse(fileOf(planOf(f), "overlay/settings.overlay.json").text).packages;
	assert.equal(packages.includes("npm:@llblab/pi-telegram"), false, JSON.stringify(packages));
	assert.ok(packages.includes("git:github.com/inhyoe/pi-stereo-view@2aae6fe"), "a forced-personal package is still kept");
});
