// Tests for portable-env overlay (extensions/xiegent-ux/portable-env/overlay.ts),
// scripts/portable-env-apply.mjs, and install.sh guard.
// Covers Scenarios 1-1, 1-2, 1-3, 4-1, 4-2, 4-4 and §5.2 rows R1, R4.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const OVERLAY_MODULE = path.join(REPO_ROOT, "extensions", "xiegent-ux", "portable-env", "overlay.ts");
const SHARED_MODULE = path.join(REPO_ROOT, "extensions", "shared", "portable-env.ts");
const APPLY_SCRIPT = path.join(REPO_ROOT, "scripts", "portable-env-apply.mjs");
const INSTALL_SH = path.join(REPO_ROOT, "install.sh");
const overlay = await import(pathToFileURL(OVERLAY_MODULE).href);
const shared = await import(pathToFileURL(SHARED_MODULE).href);

const tempDirs = [];
function makeTmp(prefix = "pe-ov-") {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	delete globalThis[shared.PORTABLE_ENV_STATE_KEY];
	for (const dir of tempDirs.splice(0)) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// best-effort cleanup
		}
	}
});

function canSymlink(dir) {
	const src = path.join(dir, ".sym-probe-src");
	const dst = path.join(dir, ".sym-probe-dst");
	fs.writeFileSync(src, "x");
	try {
		fs.symlinkSync(src, dst, "file");
		fs.unlinkSync(dst);
		fs.unlinkSync(src);
		return true;
	} catch (err) {
		try {
			fs.unlinkSync(src);
		} catch {}
		if (err && err.code === "EPERM") return false;
		throw err;
	}
}

test("Scenario 4-1: expandPathTokens expands ~/, ${XIEGENT_REPO}, ${XIEGENT_PRIVATE} with / separators across Windows, macOS, Ubuntu", () => {
	const envs = [
		{
			name: "windows",
			tokens: {
				homedir: "C:\\Users\\alice",
				repoDir: "C:\\Users\\alice\\xiegent",
				privateDir: "C:\\Users\\alice\\.xiegent\\memory",
			},
			homePrefix: "C:/Users/alice",
			repoPrefix: "C:/Users/alice/xiegent",
			privatePrefix: "C:/Users/alice/.xiegent/memory",
		},
		{
			name: "darwin",
			tokens: {
				homedir: "/Users/alice",
				repoDir: "/Users/alice/xiegent",
				privateDir: "/Users/alice/.xiegent/memory",
			},
			homePrefix: "/Users/alice",
			repoPrefix: "/Users/alice/xiegent",
			privatePrefix: "/Users/alice/.xiegent/memory",
		},
		{
			name: "linux",
			tokens: {
				homedir: "/home/alice",
				repoDir: "/home/alice/xiegent",
				privateDir: "/home/alice/.xiegent/memory",
			},
			homePrefix: "/home/alice",
			repoPrefix: "/home/alice/xiegent",
			privatePrefix: "/home/alice/.xiegent/memory",
		},
	];

	for (const e of envs) {
		assert.equal(overlay.expandPathTokens("~/x", e.tokens), `${e.homePrefix}/x`, `${e.name}: ~/x`);
		assert.equal(overlay.expandPathTokens("~", e.tokens), e.homePrefix, `${e.name}: ~`);
		assert.equal(
			overlay.expandPathTokens("+~/.agents/skills/brainstorming/SKILL.md", e.tokens),
			`+${e.homePrefix}/.agents/skills/brainstorming/SKILL.md`,
			`${e.name}: +~/...`,
		);
		assert.equal(
			overlay.expandPathTokens("${XIEGENT_REPO}/tools", e.tokens),
			`${e.repoPrefix}/tools`,
			`${e.name}: repo`,
		);
		assert.equal(
			overlay.expandPathTokens("${XIEGENT_PRIVATE}/overlay", e.tokens),
			`${e.privatePrefix}/overlay`,
			`${e.name}: private`,
		);
	}

	const sample = { homedir: "C:\\Users\\alice", repoDir: "C:\\repo", privateDir: "C:\\priv" };
	assert.equal(overlay.expandPathTokens("~bob/x", sample), "~bob/x", "other user tilde untouched");
	assert.equal(overlay.expandPathTokens("${PLANE_API_KEY}", sample), "${PLANE_API_KEY}", "other env vars untouched");
	assert.equal(overlay.expandPathTokens("!**/.agents/skills/**", sample), "!**/.agents/skills/**", "glob untouched");
});

test("R4 §5.2: expandPathTokens rejects NUL bytes and paths over 32,767 chars", () => {
	const tokens = { homedir: "/home/alice", repoDir: "/home/alice/repo", privateDir: "/home/alice/priv" };
	assert.throws(() => overlay.expandPathTokens("~/bad\u0000path", tokens), /NUL|control/i);
	assert.throws(
		() => overlay.expandPathTokens("~/" + "a".repeat(32_766), tokens),
		/32,?767|length/i,
	);
});

function mkCtx(overrides = {}) {
	return {
		os: "linux",
		arch: "x64",
		runtime: "pi",
		homedir: "/home/alice",
		env: {},
		hasBin: () => false,
		...overrides,
	};
}

const pinTokens = { homedir: "/home/alice", repoDir: "/home/alice/repo", privateDir: "/home/alice/priv" };

test("mergeSettings: unpinned overlay package keeps the local pin (scoped npm, git ref, object options)", () => {
	const res = overlay.mergeSettings({
		local: {
			packages: [
				"npm:@llblab/pi-telegram@0.59.2",
				"git:github.com/inhyoe/pi-stereo-view@2aae6fe",
				"npm:context-mode@2.2.1",
				"npm:foo@1.0.0",
			],
		},
		overlay: {
			packages: [
				"npm:@llblab/pi-telegram",
				"git:github.com/inhyoe/pi-stereo-view",
				{ source: "npm:context-mode", extensions: [], skills: ["skills/context-mode"] },
				"npm:foo@2.0.0",
			],
		},
		ctx: mkCtx(),
		tokens: pinTokens,
	});
	assert.deepEqual(res.settings.packages, [
		"npm:@llblab/pi-telegram@0.59.2",
		"git:github.com/inhyoe/pi-stereo-view@2aae6fe",
		{ source: "npm:context-mode@2.2.1", extensions: [], skills: ["skills/context-mode"] },
		"npm:foo@2.0.0",
	]);
});

test("mergeSettings: same-list duplicates remain last-wins without a local pin to inherit", () => {
	const res = overlay.mergeSettings({
		local: { packages: ["npm:foo@1.0.0", "npm:foo"] },
		overlay: { packages: ["npm:bar@2.0.0", "npm:bar"] },
		ctx: mkCtx(),
		tokens: pinTokens,
	});
	assert.deepEqual(res.settings.packages, ["npm:foo", "npm:bar"]);
});

test("mergeSettings: overlay -npm:x removes a pinned local entry; piBolt.packages merge unchanged", () => {
	const res = overlay.mergeSettings({
		local: { packages: ["npm:foo@1.0.0"], piBolt: { packages: ["npm:bar@1.0.0"] } },
		overlay: { packages: ["-npm:foo"], piBolt: { packages: ["npm:bar"] } },
		ctx: mkCtx({ runtime: "pi-bolt" }),
		tokens: pinTokens,
	});
	assert.deepEqual(res.settings.packages, []);
	assert.deepEqual(res.settings.piBolt.packages, ["npm:bar"]);
});

test("mergeSettings: preserves unmanaged keys, merges rules 1-6, preserves piBolt - directive, removes top-level -npm:x, strips when", () => {
	const local = {
		lastChangelogVersion: "1.5.2",
		deviceId: "dev-xyz-999",
		extensionChangelogVersions: { "xiegent-ux": "1.0.0" },
		defaultProvider: "google",
		defaultModel: "gemini-2.5",
		defaultThinkingLevel: "medium",
		compaction: { enabled: true, keepRecentTokens: 1000 },
		enabledModels: ["google/gemini-2.5"],
		packages: [
			"npm:x",
			"npm:pi-ask-user",
			{ source: "npm:context-mode", extensions: [], skills: ["skills/context-mode"] },
		],
		piBolt: {
			packages: ["-npm:pi-web-access", "npm:opensec-pi-todo@2.13.1"],
			packagesOverlay: true,
		},
	};

	const ov = {
		defaultProvider: "anthropic",
		defaultModel: "claude-opus-5-5",
		compaction: { enabled: true, reserveTokens: 16384 },
		enabledModels: ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-4"],
		packages: [
			"-npm:x",
			{ source: "npm:pi-ask-user@1.2.0", when: { os: ["linux", "darwin"] } },
			{ source: "npm:win-only-tool", when: { os: ["win32"] } },
			{ source: "npm:@llblab/pi-telegram", when: { env: ["TELEGRAM_ENABLED"] } },
		],
		piBolt: {
			packages: [
				{ source: "npm:opensec-pi-todo@2.14.0", when: { runtime: ["pi-bolt"] } },
				{ source: "npm:opensec-pi-fff@0.11.2", when: { runtime: ["pi-bolt"] } },
			],
		},
		skills: [
			"+~/.agents/skills/brainstorming/SKILL.md",
			"!**/.agents/skills/**",
			{ pattern: "+~/.agents/skills/win-helper/SKILL.md", when: { os: ["win32"] } },
			"+~/.agents/skills/brainstorming/SKILL.md",
		],
	};

	const tokens = { homedir: "/home/alice", repoDir: "/home/alice/xiegent", privateDir: "/home/alice/.xiegent/memory" };
	const res = overlay.mergeSettings({
		local,
		overlay: ov,
		ctx: mkCtx({ os: "linux", runtime: "pi-bolt", env: { TELEGRAM_ENABLED: "1" } }),
		tokens,
	});

	assert.equal(res.settings.lastChangelogVersion, "1.5.2");
	assert.equal(res.settings.deviceId, "dev-xyz-999");
	assert.deepEqual(res.settings.extensionChangelogVersions, { "xiegent-ux": "1.0.0" });

	assert.equal(res.settings.defaultProvider, "anthropic");
	assert.equal(res.settings.defaultModel, "claude-opus-5-5");
	assert.equal(res.settings.defaultThinkingLevel, "medium", "kept from local when omitted in overlay");
	assert.deepEqual(res.settings.compaction, { enabled: true, reserveTokens: 16384 });
	assert.deepEqual(res.settings.enabledModels, ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-4"]);

	assert.deepEqual(res.settings.packages, [
		"npm:pi-ask-user@1.2.0",
		{ source: "npm:context-mode", extensions: [], skills: ["skills/context-mode"] },
		"npm:@llblab/pi-telegram",
	]);
	assert.deepEqual(res.settings.piBolt, {
		packages: [
			"-npm:pi-web-access",
			"npm:opensec-pi-todo@2.14.0",
			"npm:opensec-pi-fff@0.11.2",
		],
		packagesOverlay: true,
	});
	assert.deepEqual(res.settings.skills, [
		"!**/.agents/skills/**",
		"+/home/alice/.agents/skills/brainstorming/SKILL.md",
	]);
	assert.equal(JSON.stringify(res.settings).includes('"when"'), false, "no when key in output");
	assert.deepEqual(
		res.skipped.map((s) => s.id),
		["npm:win-only-tool", "+~/.agents/skills/win-helper/SKILL.md"],
	);
});

test("mergeSettings: omits piBolt when empty and no packagesOverlay; skips piBolt.packages on runtime pi", () => {
	const res = overlay.mergeSettings({
		local: { packages: ["npm:public-a"] },
		overlay: {
			packages: [{ source: "npm:win-only", when: { os: ["win32"] } }],
			piBolt: {
				packages: [
					{ source: "npm:opensec-pi-todo@2.13.1", when: { runtime: ["pi-bolt"] } },
					{ source: "npm:opensec-pi-fff@0.11.2", when: { runtime: ["pi-bolt"] } },
				],
			},
		},
		ctx: mkCtx({ os: "linux", runtime: "pi" }),
		tokens: { homedir: "/home/alice", repoDir: "/home/alice/repo", privateDir: "/home/alice/priv" },
	});

	assert.deepEqual(res.settings.packages, ["npm:public-a"]);
	assert.equal("piBolt" in res.settings, false, "piBolt omitted when empty and packagesOverlay unset");
	assert.deepEqual(
		res.skipped.map((s) => s.id),
		["npm:win-only", "npm:opensec-pi-todo", "npm:opensec-pi-fff"],
	);
});

test("mergeSettings: undefined overlay preserves local unchanged with no skipped items", () => {
	const local = { deviceId: "d1", packages: ["npm:a"] };
	const res = overlay.mergeSettings({
		local,
		overlay: undefined,
		ctx: mkCtx(),
		tokens: { homedir: "/home/alice", repoDir: "/home/alice/repo", privateDir: "/home/alice/priv" },
	});
	assert.deepEqual(res.settings, local);
	assert.notEqual(res.settings, local);
	assert.deepEqual(res.skipped, []);
});

test("mergeSettings: collapses single-key {source, when} to string, keeps {source, extensions, when} object, and deduplicates/removes path-token packages across reruns", () => {
	const tokens = { homedir: "/home/alice", repoDir: "/home/alice/repo", privateDir: "/home/alice/priv" };
	const ov = {
		packages: [
			{ source: "~/local-pkg", when: { os: ["linux"] } },
			{ source: "${XIEGENT_REPO}/ext-pkg", extensions: ["index.ts"], when: { os: ["linux"] } },
		],
		piBolt: {
			packages: [
				{ source: "-npm:pi-web-access", when: { runtime: ["pi-bolt"] } },
				{ source: "npm:opensec-pi-todo@2.13.1", when: { runtime: ["pi-bolt"] } },
			],
		},
	};
	const ctx = mkCtx({ os: "linux", runtime: "pi-bolt" });

	const run1 = overlay.mergeSettings({ local: {}, overlay: ov, ctx, tokens });
	assert.deepEqual(run1.settings.packages, [
		"/home/alice/local-pkg",
		{ source: "/home/alice/repo/ext-pkg", extensions: ["index.ts"] },
	]);
	assert.deepEqual(run1.settings.piBolt, {
		packages: ["-npm:pi-web-access", "npm:opensec-pi-todo@2.13.1"],
		packagesOverlay: true,
	});

	// Run 2 (idempotent rerun with Run 1 output as local): must NOT duplicate path-token packages
	const run2 = overlay.mergeSettings({ local: run1.settings, overlay: ov, ctx, tokens });
	assert.deepEqual(run2.settings.packages, run1.settings.packages);
	assert.deepEqual(run2.settings.piBolt, run1.settings.piBolt);

	// Removal via `-~/local-pkg` removes the expanded `/home/alice/local-pkg`
	const runRemove = overlay.mergeSettings({
		local: run2.settings,
		overlay: { packages: ["-~/local-pkg"] },
		ctx,
		tokens,
	});
	assert.deepEqual(runRemove.settings.packages, [
		{ source: "/home/alice/repo/ext-pkg", extensions: ["index.ts"] },
	]);
});

test("renderMcp: deep-merges server keys with mcp.local.json, expands tokens, leaves env vars untouched", () => {
	const tokens = {
		homedir: "C:\\Users\\alice",
		repoDir: "C:\\Users\\alice\\xiegent",
		privateDir: "C:\\Users\\alice\\.xiegent\\memory",
	};
	const overlayText = JSON.stringify({
		mcpServers: {
			plane: {
				command: "npx",
				args: ["-y", "plane-mcp", "~/cache"],
				env: {
					PLANE_API_KEY: "${PLANE_API_KEY}",
					MODE: "prod",
				},
			},
			csearch: {
				command: "node",
				cwd: "${XIEGENT_REPO}",
				args: ["${XIEGENT_PRIVATE}/overlay", "~/data"],
			},
		},
	});
	const localText = JSON.stringify({
		mcpServers: {
			plane: {
				env: {
					MODE: "dev",
					EXTRA: "local-only",
				},
			},
			localOnly: {
				command: "python",
				args: ["~/scripts/run.py"],
			},
		},
	});

	const rendered = JSON.parse(overlay.renderMcp(overlayText, localText, tokens));
	assert.deepEqual(rendered, {
		mcpServers: {
			plane: {
				command: "npx",
				args: ["-y", "plane-mcp", "C:/Users/alice/cache"],
				env: {
					PLANE_API_KEY: "${PLANE_API_KEY}",
					MODE: "dev",
					EXTRA: "local-only",
				},
			},
			csearch: {
				command: "node",
				cwd: "C:/Users/alice/xiegent",
				args: ["C:/Users/alice/.xiegent/memory/overlay", "C:/Users/alice/data"],
			},
			localOnly: {
				command: "python",
				args: ["C:/Users/alice/scripts/run.py"],
			},
		},
	});
});

test("renderMcp: refuses inputs over 1 MB and invalid JSON", () => {
	const tokens = { homedir: "/home/alice", repoDir: "/home/alice/repo", privateDir: "/home/alice/priv" };
	const over1MB = `{"mcpServers":{"x":{"arg":"${"a".repeat(1_048_577)}"}}}`;
	assert.throws(() => overlay.renderMcp(over1MB, undefined, tokens), /1\s*MB|size|limit/i);
	assert.throws(() => overlay.renderMcp('{"mcpServers":{}}', over1MB, tokens), /1\s*MB|size|limit/i);
	assert.throws(() => overlay.renderMcp("[]", undefined, tokens), /object|json/i);
	assert.throws(() => overlay.renderMcp("{broken", undefined, tokens), /json/i);
});

function setupBaseDirs() {
	const root = makeTmp("pe-apply-");
	const homedir = path.join(root, "home");
	const repoDir = path.join(root, "repo");
	const privateDir = path.join(root, "private");
	const agentDir = path.join(homedir, ".pi", "agent");
	fs.mkdirSync(path.join(repoDir, "config"), { recursive: true });
	fs.mkdirSync(privateDir, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });

	for (const name of ["APPEND_SYSTEM.md", "xiegent-task.json", "xiegent-memory.json", "xiegent-clarify.json"]) {
		fs.writeFileSync(path.join(repoDir, "config", name), `public-${name}`);
	}
	return { root, homedir, repoDir, privateDir, agentDir };
}

test("Scenario 1-1: no overlay/ (missing, regular file, or symlink) leaves public only and never writes settings.json", async () => {
	const { homedir, repoDir, privateDir, agentDir } = setupBaseDirs();
	const settingsPath = path.join(agentDir, "settings.json");

	// 1. Missing overlay/
	const r1 = await overlay.applyOverlay({
		repoDir,
		privateDir,
		agentDir,
		homedir,
		ctx: mkCtx({ homedir }),
	});
	assert.deepEqual(r1, { linked: [], written: [], skipped: [], warnings: [] });
	assert.equal(fs.existsSync(settingsPath), false, "settings.json must not be created");

	// 2. overlay as a regular file
	fs.writeFileSync(path.join(privateDir, "overlay"), "not-a-dir");
	const r2 = await overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }) });
	assert.deepEqual(r2, { linked: [], written: [], skipped: [], warnings: [] });
	assert.equal(fs.existsSync(settingsPath), false);
	fs.unlinkSync(path.join(privateDir, "overlay"));

	// 3. overlay as a symlink (only if OS allows symlinks)
	if (canSymlink(privateDir)) {
		const target = path.join(privateDir, "real-dir");
		fs.mkdirSync(target);
		fs.symlinkSync(target, path.join(privateDir, "overlay"), "dir");
		const r3 = await overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }) });
		assert.deepEqual(r3, { linked: [], written: [], skipped: [], warnings: [] });
		assert.equal(fs.existsSync(settingsPath), false);
	}
});

test("nested local skill names (ui-design/bar) link under ~/.agents/skills/<group>/<name>; unsafe nested names are refused", async (t) => {
	const { root, homedir, repoDir, privateDir, agentDir } = setupBaseDirs();
	if (!canSymlink(root)) {
		t.skip("symlink requires Developer Mode on Windows");
		return;
	}
	const ovDir = path.join(privateDir, "overlay");
	fs.mkdirSync(path.join(ovDir, "skills", "ui-design", "bar"), { recursive: true });
	fs.writeFileSync(path.join(ovDir, "skills", "ui-design", "bar", "SKILL.md"), "# Bar\n");
	const manifestPath = path.join(ovDir, "skills", "manifest.json");
	fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, skills: [{ name: "ui-design/bar", source: "local" }] }));

	const r = await overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }) });
	const dst = path.join(homedir, ".agents", "skills", "ui-design", "bar");
	assert.equal(fs.lstatSync(dst).isSymbolicLink(), true, "the nested skill is a link");
	assert.equal(fs.realpathSync(dst), fs.realpathSync(path.join(ovDir, "skills", "ui-design", "bar")));
	assert.equal(fs.readFileSync(path.join(dst, "SKILL.md"), "utf8"), "# Bar\n");
	assert.ok(r.linked.includes(dst), "reported as linked");

	for (const bad of ["ui-design/..", "../escape", "a//b", "/abs", "trail/", "a\\b", "a/b/c/d"]) {
		fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, skills: [{ name: bad, source: "local" }] }));
		await assert.rejects(
			overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }) }),
			/Invalid entry name/,
			`must refuse ${JSON.stringify(bad)}`,
		);
	}
});

test("Scenario 1-2 & 1-3: applies overlay links, settings, 0600 mcp.json, local skills, CLAUDE.md; idempotent & safe dir retarget", async (t) => {
	const { root, homedir, repoDir, privateDir, agentDir } = setupBaseDirs();
	if (!canSymlink(root)) {
		t.skip("symlink requires Developer Mode on Windows");
		return;
	}

	// Simulate install.sh public config links
	for (const name of ["APPEND_SYSTEM.md", "xiegent-task.json", "xiegent-memory.json", "xiegent-clarify.json"]) {
		fs.symlinkSync(path.join(repoDir, "config", name), path.join(agentDir, name), "file");
	}

	const ovDir = path.join(privateDir, "overlay");
	fs.mkdirSync(path.join(ovDir, "config"), { recursive: true });
	fs.mkdirSync(path.join(ovDir, "extensions"), { recursive: true });
	fs.mkdirSync(path.join(ovDir, "skills", "brainstorming"), { recursive: true });

	fs.writeFileSync(path.join(ovDir, "config", "APPEND_SYSTEM.md"), "private-adhd-style");
	fs.writeFileSync(path.join(ovDir, "config", "xiegent-task.json"), '{"explore":{"model":"custom"}}');
	fs.writeFileSync(path.join(ovDir, "CLAUDE.md"), "# Personal Rules\n");
	fs.writeFileSync(path.join(ovDir, "extensions", "my-ext.ts"), "export default function() {}\n");
	fs.writeFileSync(path.join(ovDir, "extensions", "manifest.json"), JSON.stringify({ "my-ext.ts": {} }));
	fs.writeFileSync(path.join(ovDir, "skills", "brainstorming", "SKILL.md"), "# Brainstorming\n");
	fs.writeFileSync(
		path.join(ovDir, "skills", "manifest.json"),
		JSON.stringify({
			schemaVersion: 1,
			skills: [
				{ name: "brainstorming", source: "local", when: { os: ["win32", "darwin", "linux"] } },
			],
		}),
	);

	const settingsOverlayRaw = JSON.stringify(
		{
			defaultProvider: "anthropic",
			packages: [{ source: "npm:my-pkg", when: { os: ["win32", "darwin", "linux"] } }],
			piBolt: {
				packages: [{ source: "npm:opensec-pi-todo@2.13.1", when: { runtime: ["pi-bolt"] } }],
				packagesOverlay: true,
			},
			skills: ["!**/.agents/skills/**", "+~/.agents/skills/brainstorming/SKILL.md"],
		},
		null,
		2,
	);
	fs.writeFileSync(path.join(ovDir, "settings.overlay.json"), settingsOverlayRaw);

	const mcpOverlayRaw = JSON.stringify(
		{
			mcpServers: {
				csearch: { command: "node", args: ["~/tools/csearch.js", "${XIEGENT_REPO}/tools", "${XIEGENT_PRIVATE}/overlay"] },
				plane: { command: "npx", env: { PLANE_API_KEY: "${PLANE_API_KEY}" } },
			},
		},
		null,
		2,
	);
	fs.writeFileSync(path.join(ovDir, "mcp.json"), mcpOverlayRaw);
	fs.writeFileSync(
		path.join(agentDir, "mcp.local.json"),
		JSON.stringify({ mcpServers: { plane: { env: { EXTRA: "local" } } } }),
	);
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ deviceId: "keep-me", packages: ["npm:pub"] }));

	const ctx = mkCtx({ os: "linux", runtime: "pi-bolt", homedir });
	const res1 = await overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx });

	assert.equal(res1.warnings.length, 0);
	assert.equal(
		fs.realpathSync(path.join(agentDir, "APPEND_SYSTEM.md")),
		fs.realpathSync(path.join(ovDir, "config", "APPEND_SYSTEM.md")),
	);
	assert.equal(
		fs.realpathSync(path.join(agentDir, "xiegent-task.json")),
		fs.realpathSync(path.join(ovDir, "config", "xiegent-task.json")),
	);
	assert.equal(
		fs.realpathSync(path.join(agentDir, "xiegent-clarify.json")),
		fs.realpathSync(path.join(repoDir, "config", "xiegent-clarify.json")),
		"non-overlaid config keeps public link",
	);
	assert.equal(
		fs.realpathSync(path.join(homedir, "CLAUDE.md")),
		fs.realpathSync(path.join(ovDir, "CLAUDE.md")),
	);
	assert.equal(
		fs.realpathSync(path.join(agentDir, "extensions", "my-ext.ts")),
		fs.realpathSync(path.join(ovDir, "extensions", "my-ext.ts")),
	);
	assert.equal(
		fs.realpathSync(path.join(homedir, ".agents", "skills", "brainstorming")),
		fs.realpathSync(path.join(ovDir, "skills", "brainstorming")),
	);

	// Check settings.json & source immutability
	const writtenSettings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
	assert.equal(writtenSettings.deviceId, "keep-me");
	assert.equal(writtenSettings.piBolt.packagesOverlay, true);
	assert.equal(JSON.stringify(writtenSettings).includes('"when"'), false);
	const homeSlash = homedir.replace(/\\/g, "/");
	assert.deepEqual(writtenSettings.skills, ["!**/.agents/skills/**", `+${homeSlash}/.agents/skills/brainstorming/SKILL.md`]);
	assert.equal(fs.readFileSync(path.join(ovDir, "settings.overlay.json"), "utf8"), settingsOverlayRaw);

	// Check mcp.json is a regular file, 0600, merged & expanded, source untouched
	const mcpDst = path.join(agentDir, "mcp.json");
	const mcpStat = fs.lstatSync(mcpDst);
	assert.equal(mcpStat.isSymbolicLink(), false);
	assert.equal(mcpStat.isFile(), true);
	if (process.platform !== "win32") {
		assert.equal(mcpStat.mode & 0o777, 0o600);
	}
	const mcpRendered = JSON.parse(fs.readFileSync(mcpDst, "utf8"));
	assert.equal(mcpRendered.mcpServers.plane.env.PLANE_API_KEY, "${PLANE_API_KEY}");
	assert.equal(mcpRendered.mcpServers.plane.env.EXTRA, "local");
	assert.deepEqual(mcpRendered.mcpServers.csearch.args, [
		`${homeSlash}/tools/csearch.js`,
		`${repoDir.replace(/\\/g, "/")}/tools`,
		`${privateDir.replace(/\\/g, "/")}/overlay`,
	]);
	assert.equal(fs.readFileSync(path.join(ovDir, "mcp.json"), "utf8"), mcpOverlayRaw);

	// Scenario 1-3: Idempotent rerun produces zero .bak files
	const res2 = await overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx });
	assert.deepEqual(res2.linked, []);
	assert.deepEqual(res2.written, []);
	assert.deepEqual(fs.readdirSync(agentDir).filter((f) => f.includes(".bak.")), []);
	assert.deepEqual(fs.readdirSync(homedir).filter((f) => f.includes(".bak.")), []);

	// Scenario 1-3: Retargeting skills dir symlink unlinks without touching old target's files
	const skillDst = path.join(homedir, ".agents", "skills", "brainstorming");
	const oldTarget = path.join(root, "old-skill-dir");
	fs.mkdirSync(oldTarget, { recursive: true });
	const keepFile = path.join(oldTarget, "precious.md");
	fs.writeFileSync(keepFile, "do not delete");
	fs.unlinkSync(skillDst);
	fs.symlinkSync(oldTarget, skillDst, "dir");

	const res3 = await overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx });
	assert.ok(res3.linked.includes(skillDst));
	assert.equal(fs.realpathSync(skillDst), fs.realpathSync(path.join(ovDir, "skills", "brainstorming")));
	assert.equal(fs.readFileSync(keepFile, "utf8"), "do not delete", "old target files must remain intact");
	assert.deepEqual(fs.readdirSync(path.dirname(skillDst)).filter((f) => f.includes(".bak.")), []);
});

test("applyOverlay protection: changed regular file kept unless force (.bak.<ts>); preflight blocks all writes; git skill fallback; >1MB refused", async (t) => {
	const { root, homedir, repoDir, privateDir, agentDir } = setupBaseDirs();
	if (!canSymlink(root)) {
		t.skip("symlink requires Developer Mode on Windows");
		return;
	}

	const ovDir = path.join(privateDir, "overlay");
	fs.mkdirSync(path.join(ovDir, "config"), { recursive: true });
	fs.mkdirSync(path.join(ovDir, "skills"), { recursive: true });
	fs.writeFileSync(path.join(ovDir, "config", "APPEND_SYSTEM.md"), "private-append");
	fs.writeFileSync(path.join(ovDir, "mcp.json"), JSON.stringify({ mcpServers: { a: { command: "x" } } }));
	fs.writeFileSync(
		path.join(ovDir, "skills", "manifest.json"),
		JSON.stringify({
			schemaVersion: 1,
			skills: [
				{ name: "remote-skill", source: "git", url: "https://example.invalid/repo.git", ref: "abc1234" },
			],
		}),
	);

	// 1. Preflight blocks everything before writing
	await assert.rejects(
		() =>
			overlay.applyOverlay({
				repoDir,
				privateDir,
				agentDir,
				homedir,
				ctx: mkCtx({ homedir }),
				preflight: (paths) => (paths.length > 0 ? ["secret detected in overlay"] : []),
			}),
		/secret detected/,
	);
	assert.equal(fs.existsSync(path.join(agentDir, "mcp.json")), false, "nothing written when preflight blocks");
	assert.equal(fs.existsSync(path.join(agentDir, "APPEND_SYSTEM.md")), false);

	// 2. Changed regular file at APPEND_SYSTEM.md + failing gitClone
	const appendDst = path.join(agentDir, "APPEND_SYSTEM.md");
	fs.writeFileSync(appendDst, "user-local-edits");
	const resNoForce = await overlay.applyOverlay({
		repoDir,
		privateDir,
		agentDir,
		homedir,
		ctx: mkCtx({ homedir }),
		gitClone: async () => false,
	});
	assert.equal(fs.lstatSync(appendDst).isSymbolicLink(), false, "regular file kept without force");
	assert.equal(fs.readFileSync(appendDst, "utf8"), "user-local-edits");
	assert.ok(resNoForce.warnings.some((w) => w.includes("APPEND_SYSTEM.md")));
	assert.ok(resNoForce.warnings.some((w) => w.includes("remote-skill")));

	// 3. Manually edited mcp.json kept without force; replaced with .bak.<ts> when force=true
	const mcpDst = path.join(agentDir, "mcp.json");
	fs.writeFileSync(mcpDst, '{"mcpServers":{"manual":{}}}\n');
	const resMcpWarn = await overlay.applyOverlay({
		repoDir,
		privateDir,
		agentDir,
		homedir,
		ctx: mkCtx({ homedir }),
		gitClone: async () => true,
	});
	assert.ok(resMcpWarn.warnings.some((w) => w.includes("mcp.json")));
	assert.equal(JSON.parse(fs.readFileSync(mcpDst, "utf8")).mcpServers.manual !== undefined, true);

	// With force=true, both APPEND_SYSTEM.md and mcp.json get backed up as .bak.<ts> and replaced
	const resForce = await overlay.applyOverlay({
		repoDir,
		privateDir,
		agentDir,
		homedir,
		ctx: mkCtx({ homedir }),
		force: true,
		gitClone: async () => true,
	});
	assert.equal(resForce.warnings.length, 0);
	assert.equal(fs.lstatSync(appendDst).isSymbolicLink(), true);
	const baks = fs.readdirSync(agentDir);
	assert.ok(baks.some((f) => /^APPEND_SYSTEM\.md\.bak\.\d+/.test(f)), "APPEND_SYSTEM.md backup created");
	assert.ok(baks.some((f) => /^mcp\.json\.bak\.\d+/.test(f)), "mcp.json backup created");
	assert.equal(JSON.parse(fs.readFileSync(mcpDst, "utf8")).mcpServers.a.command, "x");

	// 4. Updating overlay/mcp.json when local mcp.json was NOT manually edited overwrites cleanly without warning/bak
	fs.writeFileSync(path.join(ovDir, "mcp.json"), JSON.stringify({ mcpServers: { b: { command: "y" } } }));
	const resUpdate = await overlay.applyOverlay({
		repoDir,
		privateDir,
		agentDir,
		homedir,
		ctx: mkCtx({ homedir }),
		gitClone: async () => true,
	});
	assert.equal(resUpdate.warnings.length, 0);
	assert.equal(JSON.parse(fs.readFileSync(mcpDst, "utf8")).mcpServers.b.command, "y");

	// 5. settings.overlay.json over 1 MB refused; local settings.json over 1 MB refused
	fs.writeFileSync(path.join(ovDir, "settings.overlay.json"), JSON.stringify({ pad: "x".repeat(1_048_577) }));
	await assert.rejects(
		() => overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }) }),
		/1\s*MB|limit/i,
	);
	fs.writeFileSync(path.join(ovDir, "settings.overlay.json"), JSON.stringify({ defaultProvider: "anthropic" }));
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ pad: "x".repeat(1_048_577) }));
	await assert.rejects(
		() => overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }) }),
		/1\s*MB|limit/i,
	);
	fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n");

	// 6. Symlink escaping privateDir inside overlay/ refused without touching files
	const outside = path.join(root, "outside-secret.txt");
	fs.writeFileSync(outside, "top-secret");
	fs.unlinkSync(path.join(ovDir, "config", "APPEND_SYSTEM.md"));
	fs.symlinkSync(outside, path.join(ovDir, "config", "APPEND_SYSTEM.md"), "file");
	await assert.rejects(
		() => overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }) }),
		/escaping private/i,
	);
	fs.unlinkSync(path.join(ovDir, "config", "APPEND_SYSTEM.md"));
	fs.writeFileSync(path.join(ovDir, "config", "APPEND_SYSTEM.md"), "private-append");

	// 7. Empty directory symlink escaping privateDir in overlay/skills/<name> refused
	const emptyOutsideDir = path.join(root, "outside-empty-dir");
	fs.mkdirSync(emptyOutsideDir);
	fs.mkdirSync(path.join(ovDir, "skills"), { recursive: true });
	fs.symlinkSync(emptyOutsideDir, path.join(ovDir, "skills", "escape-skill"), "dir");
	fs.writeFileSync(
		path.join(ovDir, "skills", "manifest.json"),
		JSON.stringify({
			schemaVersion: 1,
			skills: [{ name: "escape-skill", source: "local" }],
		}),
	);
	await assert.rejects(
		() => overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }) }),
		/escaping private/i,
	);
});

test("applyOverlay with relative privateDir creates non-dangling symlinks, and directory extensions feed files to preflight", async (t) => {
	const { root, homedir, repoDir, privateDir, agentDir } = setupBaseDirs();
	if (!canSymlink(root)) {
		t.skip("symlink requires Developer Mode on Windows");
		return;
	}

	const ovDir = path.join(privateDir, "overlay");
	fs.mkdirSync(path.join(ovDir, "config"), { recursive: true });
	fs.mkdirSync(path.join(ovDir, "extensions", "my-pkg-ext"), { recursive: true });
	fs.writeFileSync(path.join(ovDir, "config", "APPEND_SYSTEM.md"), "relative-priv");
	const extEntryFile = path.join(ovDir, "extensions", "my-pkg-ext", "index.ts");
	fs.writeFileSync(extEntryFile, "export default function() {}\n");

	const relPrivateDir = path.relative(process.cwd(), privateDir);
	const seenPreflight = [];
	const res = await overlay.applyOverlay({
		repoDir,
		privateDir: relPrivateDir,
		agentDir,
		homedir,
		ctx: mkCtx({ homedir }),
		preflight: (paths) => {
			seenPreflight.push(...paths);
			return [];
		},
	});

	assert.ok(seenPreflight.includes(fs.realpathSync(extEntryFile)), "directory extension files must reach preflight");
	assert.ok(res.linked.includes(path.join(agentDir, "APPEND_SYSTEM.md")));
	assert.equal(fs.readFileSync(path.join(agentDir, "APPEND_SYSTEM.md"), "utf8"), "relative-priv");
	assert.equal(
		fs.realpathSync(path.join(agentDir, "APPEND_SYSTEM.md")),
		fs.realpathSync(path.join(ovDir, "config", "APPEND_SYSTEM.md")),
	);
});

test("Scenario 4-2: skips unsupported OS/runtime items and emits one-line summary (max 5 names then 외 N개)", async (t) => {
	const { root, homedir, repoDir, privateDir, agentDir } = setupBaseDirs();
	if (!canSymlink(root)) {
		t.skip("symlink requires Developer Mode on Windows");
		return;
	}

	const ovDir = path.join(privateDir, "overlay");
	fs.mkdirSync(path.join(ovDir, "extensions"), { recursive: true });
	fs.writeFileSync(path.join(ovDir, "extensions", "keep.ts"), "export default function() {}\n");
	fs.writeFileSync(
		path.join(ovDir, "extensions", "manifest.json"),
		JSON.stringify({
			"keep.ts": {},
			"orca-agent-status.ts": { when: { os: ["win32", "darwin"] } },
			"orca-prefill.ts": { when: { env: ["ORCA_ENV"] } },
			"orca-titlebar-spinner.ts": { when: { os: ["win32"] } },
		}),
	);
	fs.writeFileSync(
		path.join(ovDir, "settings.overlay.json"),
		JSON.stringify({
			packages: [{ source: "npm:win-only-pkg", when: { os: ["win32"] } }],
			piBolt: {
				packages: [
					{ source: "npm:opensec-pi-todo@2.13.1", when: { runtime: ["pi-bolt"] } },
					{ source: "npm:opensec-pi-subagents@0.20.9", when: { runtime: ["pi-bolt"] } },
					{ source: "npm:opensec-pi-fff@0.11.2", when: { runtime: ["pi-bolt"] } },
				],
			},
		}),
	);

	const res7 = await overlay.applyOverlay({
		repoDir,
		privateDir,
		agentDir,
		homedir,
		ctx: mkCtx({ os: "linux", runtime: "pi", homedir }),
		sessionKey: "sess-1",
	});
	assert.equal(fs.existsSync(path.join(agentDir, "extensions", "keep.ts")), true);
	assert.equal(fs.existsSync(path.join(agentDir, "extensions", "orca-agent-status.ts")), false);
	const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
	assert.deepEqual(settings.packages, []);
	assert.equal("piBolt" in settings, false);
	assert.equal(res7.skipped.length, 7);
	assert.equal(res7.notice?.includes("\n"), false, "summary must be a single line");
	assert.match(res7.notice ?? "", /^xiegent: skipped 7 unsupported items on linux \(.+ and 2 more\)$/);
	const ko = await overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ os: "linux", runtime: "pi", homedir }), language: "ko" });
	assert.match(ko.notice ?? "", /^xiegent: linux에서 지원하지 않는 항목 7개를 건너뜁니다 \(.+ 외 2개\)$/);

	// With the same sessionKey, noteOnce suppresses a duplicate notice
	const res7Again = await overlay.applyOverlay({
		repoDir,
		privateDir,
		agentDir,
		homedir,
		ctx: mkCtx({ os: "linux", runtime: "pi", homedir }),
		sessionKey: "sess-1",
	});
	assert.equal(res7Again.notice, undefined);

	// With 3 skipped items only, lists all 3 without 외 N개
	fs.unlinkSync(path.join(ovDir, "settings.overlay.json"));
	const res3 = await overlay.applyOverlay({
		repoDir,
		privateDir,
		agentDir,
		homedir,
		ctx: mkCtx({ os: "linux", runtime: "pi", homedir }),
	});
	assert.equal(
		res3.notice,
		"xiegent: skipped 3 unsupported items on linux (orca-agent-status.ts, orca-prefill.ts, orca-titlebar-spinner.ts)",
	);
});

test("an extension retired with when.os [] is unlinked on every PC without a skip notice", async (t) => {
	const { root, homedir, repoDir, privateDir, agentDir } = setupBaseDirs();
	if (!canSymlink(root)) {
		t.skip("symlink requires Developer Mode on Windows");
		return;
	}
	const extDir = path.join(privateDir, "overlay", "extensions");
	fs.mkdirSync(extDir, { recursive: true });
	const manifest = (when) => fs.writeFileSync(path.join(extDir, "manifest.json"), JSON.stringify({ "old-menu.ts": when === undefined ? {} : { when } }));
	const link = path.join(agentDir, "extensions", "old-menu.ts");
	const linked = () => fs.lstatSync(link, { throwIfNoEntry: false }) !== undefined;
	const apply = (os) => overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ os, runtime: "pi", homedir }) });

	for (const os of ["win32", "linux", "darwin"]) {
		fs.writeFileSync(path.join(extDir, "old-menu.ts"), "export default function() {}\n");
		manifest(undefined);
		await apply(os);
		assert.equal(linked(), true, `${os}: linked while it is in use`);

		fs.unlinkSync(path.join(extDir, "old-menu.ts"));
		manifest({ os: [] });
		const res = await apply(os);
		assert.equal(linked(), false, `${os}: the dangling link is gone`);
		assert.equal(res.changed, true);
		assert.equal(res.notice, undefined, `${os}: no notice for a retired extension`);
		assert.deepEqual(res.skipped, []);
	}

	manifest({ os: ["win32"] });
	assert.match((await apply("linux")).notice ?? "", /old-menu\.ts/, "an extension for another OS is still named");
});

test("settings.json that differs only in line endings or trailing whitespace is not rewritten; a changed value still is", async () => {
	const { homedir, repoDir, privateDir, agentDir } = setupBaseDirs();
	fs.mkdirSync(path.join(privateDir, "overlay"), { recursive: true });
	fs.writeFileSync(path.join(privateDir, "overlay", "settings.overlay.json"), JSON.stringify({ defaultProvider: "anthropic" }));
	const settingsPath = path.join(agentDir, "settings.json");
	const apply = () => overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }) });
	await apply();
	const steady = fs.readFileSync(settingsPath, "utf8");

	// What pi's own save writes (no final newline), and a CRLF copy with trailing spaces.
	for (const text of [steady.trimEnd(), steady.replace(/\n/g, "  \r\n")]) {
		fs.writeFileSync(settingsPath, text);
		const res = await apply();
		assert.deepEqual(res.written, [], JSON.stringify(text));
		assert.equal(res.changed, undefined);
		assert.equal(fs.readFileSync(settingsPath, "utf8"), text, "file left byte-identical");
	}

	fs.writeFileSync(settingsPath, steady.trimEnd().replace('"anthropic"', '"openai"'));
	const res = await apply();
	assert.deepEqual(res.written, [settingsPath]);
	assert.equal(res.changed, true);
	assert.equal(fs.readFileSync(settingsPath, "utf8"), steady);
});

test("Scenario 4-4: realpath comparison through symlinked temp dir & case-collision refusal in extensions manifest", async (t) => {
	const { root, homedir, repoDir, privateDir, agentDir } = setupBaseDirs();
	if (!canSymlink(root)) {
		t.skip("symlink requires Developer Mode on Windows");
		return;
	}

	const symPrivate = path.join(root, "var-link-private");
	fs.symlinkSync(privateDir, symPrivate, "dir");

	const ovDir = path.join(privateDir, "overlay");
	fs.mkdirSync(path.join(ovDir, "config"), { recursive: true });
	fs.writeFileSync(path.join(ovDir, "config", "APPEND_SYSTEM.md"), "private-text");
	fs.writeFileSync(
		path.join(ovDir, "mcp.json"),
		JSON.stringify({ mcpServers: { s: { command: "node", cwd: "${XIEGENT_PRIVATE}/overlay" } } }),
	);

	// First apply via real path, second apply via symlinked path -> realpath matches, idempotent!
	await overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }) });
	const resSym = await overlay.applyOverlay({ repoDir, privateDir: symPrivate, agentDir, homedir, ctx: mkCtx({ homedir }) });
	assert.deepEqual(resSym.linked, []);
	const mcp = JSON.parse(fs.readFileSync(path.join(agentDir, "mcp.json"), "utf8"));
	assert.equal(mcp.mcpServers.s.cwd, `${privateDir.replace(/\\/g, "/")}/overlay`);

	// Case collision in overlay/extensions/manifest.json refused
	fs.mkdirSync(path.join(ovDir, "extensions"), { recursive: true });
	fs.writeFileSync(
		path.join(ovDir, "extensions", "manifest.json"),
		JSON.stringify({ "Foo.ts": {}, "foo.ts": {} }),
	);
	await assert.rejects(
		() => overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }) }),
		/case collision/i,
	);
});

test("applyOverlay default gitClone: clones local repo at ref and warns+skips on failure", async () => {
	const { root, homedir, repoDir, privateDir, agentDir } = setupBaseDirs();
	const srcRepo = path.join(root, "src-skill-repo");
	fs.mkdirSync(srcRepo, { recursive: true });
	execFileSync("git", ["init", "-q", srcRepo]);
	fs.writeFileSync(path.join(srcRepo, "SKILL.md"), "# Git Skill v1\n");
	execFileSync("git", ["-C", srcRepo, "add", "SKILL.md"]);
	execFileSync("git", ["-C", srcRepo, "commit", "-qm", "init"]);
	const rev = execFileSync("git", ["-C", srcRepo, "rev-parse", "--short=7", "HEAD"], { encoding: "utf8" }).trim();

	const ovDir = path.join(privateDir, "overlay");
	fs.mkdirSync(path.join(ovDir, "skills"), { recursive: true });
	fs.writeFileSync(
		path.join(ovDir, "skills", "manifest.json"),
		JSON.stringify({
			schemaVersion: 1,
			skills: [
				{ name: "cloned-skill", source: "git", url: srcRepo, ref: rev },
				{ name: "bad-skill", source: "git", url: path.join(root, "missing-repo.git"), ref: "main" },
			],
		}),
	);

	const res = await overlay.applyOverlay({
		repoDir,
		privateDir,
		agentDir,
		homedir,
		ctx: mkCtx({ homedir }),
	});
	assert.equal(
		fs.readFileSync(path.join(homedir, ".agents", "skills", "cloned-skill", "SKILL.md"), "utf8"),
		"# Git Skill v1\n",
	);
	assert.equal(fs.existsSync(path.join(homedir, ".agents", "skills", "bad-skill")), false);
	assert.ok(res.warnings.some((w) => w.includes("bad-skill")));
});

test("applyOverlay git skill with subdir: clones once, links subdir, and skips clone on idempotent rerun", async (t) => {
	const { root, homedir, repoDir, privateDir, agentDir } = setupBaseDirs();
	if (!canSymlink(root)) {
		t.skip("symlink requires Developer Mode on Windows");
		return;
	}

	const ovDir = path.join(privateDir, "overlay");
	fs.mkdirSync(path.join(ovDir, "skills"), { recursive: true });
	fs.writeFileSync(
		path.join(ovDir, "skills", "manifest.json"),
		JSON.stringify({
			schemaVersion: 1,
			skills: [
				{
					name: "sub-skill",
					source: "git",
					url: "https://example.invalid/skills.git",
					ref: "2aae6fe",
					subdir: "skills/sub-skill",
				},
			],
		}),
	);

	let cloneCalls = 0;
	const gitClone = async (_url, _ref, dest) => {
		cloneCalls += 1;
		fs.mkdirSync(path.join(dest, "skills", "sub-skill"), { recursive: true });
		fs.writeFileSync(path.join(dest, "skills", "sub-skill", "SKILL.md"), "# Sub Skill\n");
		return true;
	};

	const r1 = await overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }), gitClone });
	assert.equal(cloneCalls, 1);
	assert.equal(r1.warnings.length, 0);
	assert.equal(
		fs.readFileSync(path.join(homedir, ".agents", "skills", "sub-skill", "SKILL.md"), "utf8"),
		"# Sub Skill\n",
	);

	const r2 = await overlay.applyOverlay({ repoDir, privateDir, agentDir, homedir, ctx: mkCtx({ homedir }), gitClone });
	assert.equal(cloneCalls, 1, "idempotent rerun does not re-clone matching ref");
	assert.deepEqual(r2.linked, []);
});

test("scripts/portable-env-apply.mjs: exits 0 with no overlay, prints one line per result with overlay", (t) => {
	const root = makeTmp("pe-cli-");
	const homedir = path.join(root, "home");
	const privateDir = path.join(root, "private");
	const agentDir = path.join(homedir, ".pi", "agent");
	fs.mkdirSync(privateDir, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });

	const nodeBin = process.argv[1]?.startsWith("/$bunfs/") ? "node" : process.execPath;
	const env = {
		...process.env,
		HOME: homedir,
		USERPROFILE: homedir,
		PI_CODING_AGENT_DIR: agentDir,
		XIEGENT_PRIVATE_DIR: privateDir,
	};

	const outEmpty = execFileSync(nodeBin, [APPLY_SCRIPT], { env, encoding: "utf8" });
	assert.equal(outEmpty.trim(), "");
	assert.equal(fs.existsSync(path.join(agentDir, "settings.json")), false);

	if (!canSymlink(root)) {
		t.skip("symlink requires Developer Mode on Windows");
		return;
	}

	const ovDir = path.join(privateDir, "overlay");
	fs.mkdirSync(path.join(ovDir, "config"), { recursive: true });
	fs.writeFileSync(path.join(ovDir, "config", "APPEND_SYSTEM.md"), "cli-private-append");
	fs.writeFileSync(
		path.join(ovDir, "settings.overlay.json"),
		JSON.stringify({
			defaultProvider: "anthropic",
			packages: [{ source: "npm:win-only", when: { os: [process.platform === "win32" ? "linux" : "win32"] } }],
		}),
	);

	const outApplied = execFileSync(nodeBin, [APPLY_SCRIPT], { env, encoding: "utf8" });
	const lines = outApplied.trim().split(/\r?\n/);
	assert.ok(lines.some((l) => l.startsWith("linked  ") && l.includes("APPEND_SYSTEM.md")));
	assert.ok(lines.some((l) => l.startsWith("written ") && l.includes("settings.json")));
	assert.ok(lines.some((l) => l.startsWith("xiegent: skipped 1 unsupported item")));
	assert.equal(
		fs.realpathSync(path.join(agentDir, "APPEND_SYSTEM.md")),
		fs.realpathSync(path.join(ovDir, "config", "APPEND_SYSTEM.md")),
	);
});

test("install.sh: guards portable-env-apply.mjs with command -v node after links and before pi install, and passes bash -n", () => {
	const sh = fs.readFileSync(INSTALL_SH, "utf8");
	const lastLinkIdx = sh.indexOf("link xiegent-clarify.json");
	const guardIdx = sh.indexOf("portable-env-apply.mjs");
	const piInstallIdx = sh.indexOf('"$PI" install "$REPO"');
	assert.ok(lastLinkIdx > 0);
	assert.ok(guardIdx > lastLinkIdx, "portable-env-apply.mjs must run after config link calls");
	assert.ok(piInstallIdx > guardIdx, "portable-env-apply.mjs must run before pi install lines");
	// xg_check_node stops the install when node is missing or older than 22.19, so no node-missing branch may follow it.
	const checkIdx = sh.search(/^xg_check_node$/m);
	assert.ok(checkIdx > 0 && checkIdx < guardIdx, "xg_check_node must run before portable-env-apply.mjs");
	assert.doesNotMatch(sh, /node not found/i);
	assert.match("note    node not found; skipped", /node not found/i, "positive control: the pattern catches the removed branch");

	try {
		execFileSync("bash", ["-n"], { input: sh.replace(/\r\n/g, "\n"), encoding: "utf8" });
	} catch (err) {
		if (!err || err.code !== "ENOENT") throw err;
	}
});
