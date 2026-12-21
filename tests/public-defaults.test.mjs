import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applyPublicDefaults } from "../extensions/shared/public-defaults.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(HERE, "..");
const APPLY_SCRIPT = path.join(REPO_DIR, "scripts", "public-defaults-apply.mjs");
const INSTALL_SH = path.join(REPO_DIR, "install.sh");

function makeTmpEnv(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-public-defaults-"));
	const homedir = path.join(root, "home");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(homedir, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return { root, homedir, agentDir };
}

function trySymlink(target, linkPath, type = "file") {
	try {
		fs.symlinkSync(target, linkPath, type);
		return true;
	} catch (err) {
		if (err && (err.code === "EPERM" || err.code === "EACCES")) return false;
		throw err;
	}
}

function backdateFile(filePath) {
	const past = new Date(Date.now() - 10_000);
	fs.utimesSync(filePath, past, past);
	return fs.lstatSync(filePath).mtimeMs;
}

test("R3.1: empty home copies config/CLAUDE.md exclusively and second run writes nothing", (t) => {
	const { homedir, agentDir } = makeTmpEnv(t);
	const shippedClaude = fs.readFileSync(path.join(REPO_DIR, "config", "CLAUDE.md"), "utf8");
	assert.doesNotMatch(shippedClaude, /^##\s+claude-harness sessions/m);

	const res1 = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
	const dst = path.join(homedir, "CLAUDE.md");
	assert.ok(res1.created.includes(dst));
	assert.equal(res1.warnings.length, 0);
	const st = fs.lstatSync(dst);
	assert.equal(st.isFile(), true);
	assert.equal(st.isSymbolicLink(), false);
	assert.equal(fs.readFileSync(dst, "utf8"), shippedClaude);

	const mtimeBefore = backdateFile(dst);
	const res2 = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
	assert.ok(res2.kept.includes(dst));
	assert.equal(res2.created.length, 0);
	assert.equal(res2.updated.length, 0);
	assert.equal(fs.lstatSync(dst).mtimeMs, mtimeBefore);
});

test("R3.1: existing CLAUDE.md regular file, directory, symlink, or broken symlink is never overwritten", (t) => {
	// Regular file
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const dst = path.join(homedir, "CLAUDE.md");
		fs.writeFileSync(dst, "# custom user instructions\n", "utf8");
		const mtimeBefore = backdateFile(dst);

		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res.kept.includes(dst));
		assert.equal(fs.readFileSync(dst, "utf8"), "# custom user instructions\n");
		assert.equal(fs.lstatSync(dst).mtimeMs, mtimeBefore);
	}

	// Directory
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const dst = path.join(homedir, "CLAUDE.md");
		fs.mkdirSync(dst);
		fs.writeFileSync(path.join(dst, "keep.txt"), "ok", "utf8");

		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res.kept.includes(dst));
		assert.equal(fs.lstatSync(dst).isDirectory(), true);
		assert.equal(fs.readFileSync(path.join(dst, "keep.txt"), "utf8"), "ok");
	}

	// Valid symlink
	{
		const { root, homedir, agentDir } = makeTmpEnv(t);
		const target = path.join(root, "elsewhere-claude.md");
		fs.writeFileSync(target, "# linked user claude\n", "utf8");
		const dst = path.join(homedir, "CLAUDE.md");
		if (trySymlink(target, dst, "file")) {
			const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
			assert.ok(res.kept.includes(dst));
			assert.equal(fs.lstatSync(dst).isSymbolicLink(), true);
			assert.equal(fs.readlinkSync(dst), target);
			assert.equal(fs.readFileSync(target, "utf8"), "# linked user claude\n");
		}
	}

	// Broken symlink
	{
		const { root, homedir, agentDir } = makeTmpEnv(t);
		const missingTarget = path.join(root, "does-not-exist.md");
		const dst = path.join(homedir, "CLAUDE.md");
		if (trySymlink(missingTarget, dst, "file")) {
			const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
			assert.ok(res.kept.includes(dst));
			assert.equal(fs.lstatSync(dst).isSymbolicLink(), true);
			assert.equal(fs.readlinkSync(dst), missingTarget);
			assert.equal(fs.existsSync(missingTarget), false);
		}
	}
});

test("R3.2: empty home creates mcp.json with context-mode only, 0600 on POSIX, no csearch or fixed drive path, idempotent on second run", (t) => {
	const { homedir, agentDir } = makeTmpEnv(t);
	const res1 = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
	const mcpPath = path.join(agentDir, "mcp.json");
	assert.ok(res1.created.includes(mcpPath));

	const raw = fs.readFileSync(mcpPath, "utf8");
	const parsed = JSON.parse(raw);
	assert.deepEqual(Object.keys(parsed.mcpServers), ["context-mode"]);
	assert.equal(parsed.mcpServers["context-mode"].command, "~/.pi/agent/npm/node_modules/.bin/context-mode");
	assert.deepEqual(parsed.mcpServers["context-mode"].args, ["server", "--agent", "gemini"]);
	assert.equal("csearch" in parsed.mcpServers, false);
	const winDrivePattern = new RegExp(["[A-Za-z]", ":", "[/\\\\]"].join(""));
	assert.equal(winDrivePattern.test(raw), false);

	if (process.platform !== "win32") {
		assert.equal(fs.lstatSync(mcpPath).mode & 0o777, 0o600);
	}

	const mtimeBefore = backdateFile(mcpPath);
	const res2 = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
	assert.ok(res2.kept.includes(mcpPath));
	assert.equal(res2.created.length, 0);
	assert.equal(res2.updated.length, 0);
	assert.equal(fs.lstatSync(mcpPath).mtimeMs, mtimeBefore);
});

function contextModeCommand(agentDir) {
	return JSON.parse(fs.readFileSync(path.join(agentDir, "mcp.json"), "utf8")).mcpServers["context-mode"].command;
}

test("R3.2: PI_CODING_AGENT_DIR outside home points context-mode at that folder with POSIX slashes", (t) => {
	const { homedir, agentDir } = makeTmpEnv(t);
	applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir, env: { PI_CODING_AGENT_DIR: agentDir } });
	const expected = `${agentDir.split(path.sep).join("/")}/npm/node_modules/.bin/context-mode`;
	assert.equal(contextModeCommand(agentDir), expected);
	assert.equal(contextModeCommand(agentDir).includes("\\"), false);
});

test("R3.2: PI_CODING_AGENT_DIR under home gives a ~/ relative context-mode command", (t) => {
	const { homedir } = makeTmpEnv(t);
	const agentDir = path.join(homedir, "custom", "pi-agent");
	fs.mkdirSync(agentDir, { recursive: true });
	applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir, env: { PI_CODING_AGENT_DIR: agentDir } });
	assert.equal(contextModeCommand(agentDir), "~/custom/pi-agent/npm/node_modules/.bin/context-mode");
});

test("R3.2: a missing, blank or default PI_CODING_AGENT_DIR keeps the shipped context-mode command", (t) => {
	const shipped = "~/.pi/agent/npm/node_modules/.bin/context-mode";
	const blank = makeTmpEnv(t);
	applyPublicDefaults({ repoDir: REPO_DIR, agentDir: blank.agentDir, homedir: blank.homedir, env: { PI_CODING_AGENT_DIR: "   " } });
	assert.equal(contextModeCommand(blank.agentDir), shipped);

	const unset = makeTmpEnv(t);
	applyPublicDefaults({ repoDir: REPO_DIR, agentDir: unset.agentDir, homedir: unset.homedir, env: {} });
	assert.equal(contextModeCommand(unset.agentDir), shipped);

	const dflt = makeTmpEnv(t);
	const agentDir = path.join(dflt.homedir, ".pi", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir: dflt.homedir, env: { PI_CODING_AGENT_DIR: agentDir } });
	assert.equal(contextModeCommand(agentDir), shipped);
});

test("R3.2: a relative PI_CODING_AGENT_DIR resolves to an absolute context-mode command", (t) => {
	const { homedir, agentDir } = makeTmpEnv(t);
	const rel = path.relative(process.cwd(), agentDir);
	if (path.isAbsolute(rel)) return t.skip("no relative path from cwd to the temp folder (different drive)");
	applyPublicDefaults({ repoDir: REPO_DIR, agentDir: rel, homedir, env: { PI_CODING_AGENT_DIR: rel } });
	assert.equal(contextModeCommand(agentDir), `${agentDir.split(path.sep).join("/")}/npm/node_modules/.bin/context-mode`);
});

test("R3.2: a custom PI_CODING_AGENT_DIR never overwrites an existing context-mode entry", (t) => {
	const { homedir, agentDir } = makeTmpEnv(t);
	const mcpPath = path.join(agentDir, "mcp.json");
	const original = JSON.stringify({ mcpServers: { "context-mode": { command: "custom-cm" } } }, null, 2);
	fs.writeFileSync(mcpPath, original, "utf8");
	const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir, env: { PI_CODING_AGENT_DIR: agentDir } });
	assert.ok(res.kept.includes(mcpPath));
	assert.equal(fs.readFileSync(mcpPath, "utf8"), original);
});

test("R3.2: preserves existing user MCP servers and existing context-mode value", (t) => {
	// Existing other server + extra top-level key -> adds context-mode only
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const mcpPath = path.join(agentDir, "mcp.json");
		fs.writeFileSync(
			mcpPath,
			JSON.stringify({
				customFlag: true,
				mcpServers: {
					"user-server": { command: "npx", args: ["-y", "example-mcp"] },
				},
			}),
			"utf8",
		);
		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res.updated.includes(mcpPath));
		const parsed = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
		assert.equal(parsed.customFlag, true);
		assert.deepEqual(parsed.mcpServers["user-server"], { command: "npx", args: ["-y", "example-mcp"] });
		assert.equal(parsed.mcpServers["context-mode"].command, "~/.pi/agent/npm/node_modules/.bin/context-mode");
		if (process.platform !== "win32") {
			assert.equal(fs.lstatSync(mcpPath).mode & 0o777, 0o600);
		}
	}

	// Existing context-mode -> untouched
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const mcpPath = path.join(agentDir, "mcp.json");
		const original = JSON.stringify(
			{
				mcpServers: {
					"context-mode": { command: "custom-cm", args: ["--mine"] },
				},
			},
			null,
			2,
		);
		fs.writeFileSync(mcpPath, original, "utf8");
		const mtimeBefore = backdateFile(mcpPath);

		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res.kept.includes(mcpPath));
		assert.equal(fs.readFileSync(mcpPath, "utf8"), original);
		assert.equal(fs.lstatSync(mcpPath).mtimeMs, mtimeBefore);
	}
});

test("R3.2: invalid JSON, non-object mcpServers, or symlink mcp.json warns and leaves original bytes intact", (t) => {
	// Invalid JSON
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const mcpPath = path.join(agentDir, "mcp.json");
		fs.writeFileSync(mcpPath, "{ broken json", "utf8");
		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res.warnings.some((w) => w.includes("mcp.json")));
		assert.equal(fs.readFileSync(mcpPath, "utf8"), "{ broken json");
	}

	// Non-object mcpServers
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const mcpPath = path.join(agentDir, "mcp.json");
		const raw = '{"mcpServers":["not","an","object"]}';
		fs.writeFileSync(mcpPath, raw, "utf8");
		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res.warnings.some((w) => w.includes("mcp.json")));
		assert.equal(fs.readFileSync(mcpPath, "utf8"), raw);
	}

	// Symlink
	{
		const { root, homedir, agentDir } = makeTmpEnv(t);
		const target = path.join(root, "real-mcp.json");
		fs.writeFileSync(target, '{"mcpServers":{}}', "utf8");
		const mcpPath = path.join(agentDir, "mcp.json");
		if (trySymlink(target, mcpPath, "file")) {
			const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
			assert.ok(res.warnings.some((w) => w.includes("mcp.json")));
			assert.equal(fs.lstatSync(mcpPath).isSymbolicLink(), true);
			assert.equal(fs.readFileSync(target, "utf8"), '{"mcpServers":{}}');
		}
	}
});

test("R3.3: settings.json fills only missing keys, preserves existing values and other keys, never writes provider/model defaults", (t) => {
	// Empty home
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const settingsPath = path.join(agentDir, "settings.json");
		const res1 = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res1.created.includes(settingsPath));
		const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
		assert.deepEqual(parsed, {
			defaultThinkingLevel: "high",
			compaction: { thresholdPercent: 60 },
			retry: { maxRetries: 8 },
		});
		assert.equal("defaultProvider" in parsed, false);
		assert.equal("defaultModel" in parsed, false);
		assert.equal("enabledModels" in parsed, false);
		assert.equal("skills" in parsed, false);

		const mtimeBefore = backdateFile(settingsPath);
		const res2 = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res2.kept.includes(settingsPath));
		assert.equal(fs.lstatSync(settingsPath).mtimeMs, mtimeBefore);
	}

	// Only one key present + existing compaction sibling & user keys
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const settingsPath = path.join(agentDir, "settings.json");
		fs.writeFileSync(
			settingsPath,
			JSON.stringify({
				defaultThinkingLevel: "low",
				defaultProvider: "anthropic",
				defaultModel: "claude-sonnet-5-5",
				enabledModels: ["anthropic/claude-sonnet-5-5"],
				modelOverrides: { "anthropic/claude-sonnet-5-5": { reasoning: true } },
				skills: ["+custom/SKILL.md"],
				compaction: { reserveTokens: 16384 },
			}),
			"utf8",
		);
		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res.updated.includes(settingsPath));
		const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
		assert.equal(parsed.defaultThinkingLevel, "low");
		assert.equal(parsed.defaultProvider, "anthropic");
		assert.equal(parsed.defaultModel, "claude-sonnet-5-5");
		assert.deepEqual(parsed.enabledModels, ["anthropic/claude-sonnet-5-5"]);
		assert.deepEqual(parsed.modelOverrides, { "anthropic/claude-sonnet-5-5": { reasoning: true } });
		assert.deepEqual(parsed.skills, ["+custom/SKILL.md"]);
		assert.deepEqual(parsed.compaction, { reserveTokens: 16384, thresholdPercent: 60 });
		assert.deepEqual(parsed.retry, { maxRetries: 8 });
	}

	// Both keys already present -> untouched
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const settingsPath = path.join(agentDir, "settings.json");
		const original = '{"defaultThinkingLevel":"medium","compaction":{"thresholdPercent":75,"reserveTokens":4096},"retry":{"maxRetries":3}}';
		fs.writeFileSync(settingsPath, original, "utf8");
		const mtimeBefore = backdateFile(settingsPath);

		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res.kept.includes(settingsPath));
		assert.equal(fs.readFileSync(settingsPath, "utf8"), original);
		assert.equal(fs.lstatSync(settingsPath).mtimeMs, mtimeBefore);
	}
});

test("settings.json retry.maxRetries 8 is filled only when missing and never overrides user retry values", (t) => {
	const run = (original) => {
		const { homedir, agentDir } = makeTmpEnv(t);
		const settingsPath = path.join(agentDir, "settings.json");
		fs.writeFileSync(settingsPath, original, "utf8");
		const mtimeBefore = backdateFile(settingsPath);
		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		const raw = fs.readFileSync(settingsPath, "utf8");
		return { res, settingsPath, raw, parsed: JSON.parse(raw), mtimeChanged: fs.lstatSync(settingsPath).mtimeMs !== mtimeBefore };
	};
	const base = '"defaultThinkingLevel":"high","compaction":{"thresholdPercent":60}';

	// No retry key -> retry: { maxRetries: 8 }
	{
		const r = run(`{${base}}`);
		assert.ok(r.res.updated.includes(r.settingsPath));
		assert.deepEqual(r.parsed.retry, { maxRetries: 8 });
	}

	// retry.enabled false is kept, maxRetries added; other retry keys kept
	{
		const r = run(`{${base},"retry":{"enabled":false,"baseDelayMs":500}}`);
		assert.ok(r.res.updated.includes(r.settingsPath));
		assert.deepEqual(r.parsed.retry, { enabled: false, baseDelayMs: 500, maxRetries: 8 });
	}

	// User maxRetries 0 is kept and file not rewritten
	{
		const original = `{${base},"retry":{"maxRetries":0}}`;
		const r = run(original);
		assert.ok(r.res.kept.includes(r.settingsPath));
		assert.equal(r.raw, original);
		assert.equal(r.mtimeChanged, false);
	}

	// Non-object retry (string, array, null) -> untouched, no throw
	for (const value of ['"off"', "[1,2]", "null"]) {
		const original = `{${base},"retry":${value}}`;
		const r = run(original);
		assert.equal(r.raw, original);
		assert.equal(r.mtimeChanged, false);
		assert.ok(r.res.warnings.some((w) => w.includes("settings.json") && w.includes("retry")));
	}
});

test("R3.3: broken settings.json, symlink, non-object compaction, and explicit null leaves preserve original values", (t) => {
	// Explicit null leaves -> kept without overwriting
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const settingsPath = path.join(agentDir, "settings.json");
		const original = '{"defaultThinkingLevel":null,"compaction":{"thresholdPercent":null},"retry":{"maxRetries":null}}';
		fs.writeFileSync(settingsPath, original, "utf8");
		const mtimeBefore = backdateFile(settingsPath);

		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res.kept.includes(settingsPath));
		assert.equal(fs.readFileSync(settingsPath, "utf8"), original);
		assert.equal(fs.lstatSync(settingsPath).mtimeMs, mtimeBefore);
	}

	// Non-object compaction with existing defaultThinkingLevel -> untouched + warning
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const settingsPath = path.join(agentDir, "settings.json");
		const original = '{"defaultThinkingLevel":"xhigh","compaction":"disabled","retry":{"maxRetries":5}}';
		fs.writeFileSync(settingsPath, original, "utf8");
		const mtimeBefore = backdateFile(settingsPath);

		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res.warnings.some((w) => w.includes("settings.json") && w.includes("compaction")));
		assert.equal(fs.readFileSync(settingsPath, "utf8"), original);
		assert.equal(fs.lstatSync(settingsPath).mtimeMs, mtimeBefore);
	}

	// Non-object compaction (null) without defaultThinkingLevel -> fills defaultThinkingLevel only, keeps compaction + warns
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const settingsPath = path.join(agentDir, "settings.json");
		fs.writeFileSync(settingsPath, '{"compaction":null}', "utf8");

		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res.warnings.some((w) => w.includes("settings.json") && w.includes("compaction")));
		const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
		assert.equal(parsed.defaultThinkingLevel, "high");
		assert.equal(parsed.compaction, null);
	}

	// Invalid JSON
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const settingsPath = path.join(agentDir, "settings.json");
		fs.writeFileSync(settingsPath, "{ invalid", "utf8");
		const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
		assert.ok(res.warnings.some((w) => w.includes("settings.json")));
		assert.equal(fs.readFileSync(settingsPath, "utf8"), "{ invalid");
	}

	// Symlink
	{
		const { root, homedir, agentDir } = makeTmpEnv(t);
		const target = path.join(root, "real-settings.json");
		fs.writeFileSync(target, "{}", "utf8");
		const settingsPath = path.join(agentDir, "settings.json");
		if (trySymlink(target, settingsPath, "file")) {
			const res = applyPublicDefaults({ repoDir: REPO_DIR, agentDir, homedir });
			assert.ok(res.warnings.some((w) => w.includes("settings.json")));
			assert.equal(fs.lstatSync(settingsPath).isSymbolicLink(), true);
			assert.equal(fs.readFileSync(target, "utf8"), "{}");
		}
	}
});

test("R3.4: shipped config/xiegent-task.json includes categories.writing and preserves existing categories and limits", () => {
	const task = JSON.parse(fs.readFileSync(path.join(REPO_DIR, "config", "xiegent-task.json"), "utf8"));
	assert.equal(task.categories.writing.model, "anthropic/claude-sonnet-5-6");
	assert.equal(task.categories.writing.thinking, "high");
	assert.deepEqual(task.categories.writing.tools, ["read", "grep", "find", "ls", "write"]);
	assert.equal(typeof task.categories.writing.description, "string");
	assert.equal(typeof task.categories.writing.prompt_append, "string");
	assert.ok(task.categories.multimodal);
	assert.ok(task.categories["cross-review"]);
	assert.equal(task.maxEffortTimeoutMinutes, 30);
	assert.equal("providerPackages" in task, false);
});

test("CLI scripts/public-defaults-apply.mjs applies defaults to isolated home and is idempotent on second run", (t) => {
	const { homedir, agentDir } = makeTmpEnv(t);
	const env = {
		...process.env,
		HOME: homedir,
		USERPROFILE: homedir,
		PI_CODING_AGENT_DIR: agentDir,
	};

	const out1 = execFileSync(process.execPath, [APPLY_SCRIPT], {
		cwd: REPO_DIR,
		env,
		encoding: "utf8",
		windowsHide: true,
	});
	assert.match(out1, /created .*CLAUDE\.md/);
	assert.match(out1, /created .*mcp\.json/);
	assert.match(out1, /created .*settings\.json/);

	const mtimes1 = [
		backdateFile(path.join(homedir, "CLAUDE.md")),
		backdateFile(path.join(agentDir, "mcp.json")),
		backdateFile(path.join(agentDir, "settings.json")),
	];

	const out2 = execFileSync(process.execPath, [APPLY_SCRIPT], {
		cwd: REPO_DIR,
		env,
		encoding: "utf8",
		windowsHide: true,
	});
	assert.doesNotMatch(out2, /^(created|updated) /m);
	assert.match(out2, /kept    .*CLAUDE\.md/);
	assert.match(out2, /kept    .*mcp\.json/);
	assert.match(out2, /kept    .*settings\.json/);

	const mtimes2 = [
		fs.lstatSync(path.join(homedir, "CLAUDE.md")).mtimeMs,
		fs.lstatSync(path.join(agentDir, "mcp.json")).mtimeMs,
		fs.lstatSync(path.join(agentDir, "settings.json")).mtimeMs,
	];
	assert.deepEqual(mtimes2, mtimes1);
});

test("CLI scripts/public-defaults-apply.mjs treats a blank PI_CODING_AGENT_DIR as unset and uses ~/.pi/agent", (t) => {
	const { root, homedir } = makeTmpEnv(t);
	const run = (agentDirValue) =>
		execFileSync(process.execPath, [APPLY_SCRIPT], {
			cwd: root,
			env: { ...process.env, HOME: homedir, USERPROFILE: homedir, PI_CODING_AGENT_DIR: agentDirValue },
			encoding: "utf8",
			windowsHide: true,
		});
	run("   ");
	assert.ok(fs.existsSync(path.join(homedir, ".pi", "agent", "settings.json")), "blank value falls back to the default agent folder");
	assert.deepEqual(fs.readdirSync(root).sort(), ["agent", "home"], "no folder named by the blank value appears in the working directory");
	// positive control: a real value is used as given
	const custom = path.join(root, "custom");
	run(custom);
	assert.ok(fs.existsSync(path.join(custom, "settings.json")), "a non-blank value is used");
});

test("install.sh invokes public-defaults-apply.mjs after portable-env-apply.mjs and before pi install", () => {
	const sh = fs.readFileSync(INSTALL_SH, "utf8");
	const overlayIdx = sh.indexOf("portable-env-apply.mjs");
	const publicIdx = sh.indexOf("public-defaults-apply.mjs");
	const piInstallIdx = sh.indexOf('"$PI" install "$REPO"');
	assert.ok(overlayIdx > 0);
	assert.ok(publicIdx > overlayIdx, "public-defaults-apply.mjs must run after portable-env-apply.mjs");
	assert.ok(piInstallIdx > publicIdx, "public-defaults-apply.mjs must run before pi install");
});

test("보안 Notes 3: 설치 중 settings.json이 rename 직전 바뀌면 쓰지 않고 경고하며 바뀐 내용을 보존하고 임시 파일을 남기지 않는다", (t) => {
	// 양성 대조군: 변경이 없으면 같은 폴더 crypto 무작위 이름 임시 파일(wx)을 거쳐 정상 업데이트
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const settingsPath = path.join(agentDir, "settings.json");
		fs.writeFileSync(settingsPath, '{"customKey":1}\n', "utf8");
		const createdTmps = [];
		const res = applyPublicDefaults({
			repoDir: REPO_DIR,
			agentDir,
			homedir,
			fsOps: {
				writeExclusive(tmpPath, content, mode) {
					createdTmps.push(tmpPath);
					fs.writeFileSync(
						tmpPath,
						content,
						mode !== undefined ? { encoding: "utf8", flag: "wx", mode } : { encoding: "utf8", flag: "wx" },
					);
				},
			},
		});
		assert.ok(res.updated.includes(settingsPath));
		assert.equal(res.warnings.length, 0);
		assert.equal(createdTmps.length, 1);
		assert.equal(path.dirname(createdTmps[0]), agentDir);
		assert.match(path.basename(createdTmps[0]), /^\.settings\.json\.\d+\.[0-9a-f]{12}\.tmp$/);
		const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
		assert.equal(parsed.customKey, 1);
		assert.equal(parsed.defaultThinkingLevel, "high");
		assert.equal(parsed.compaction.thresholdPercent, 60);
		assert.equal(
			fs.readdirSync(agentDir).some((name) => name.endsWith(".tmp")),
			false,
		);
	}

	// 깨질 입력 4: settings.json이 임시 파일 생성 뒤 rename 직전에 바뀜 -> 쓰지 않고 경고, 바뀐 내용 보존
	{
		const { homedir, agentDir } = makeTmpEnv(t);
		const settingsPath = path.join(agentDir, "settings.json");
		fs.writeFileSync(settingsPath, '{"customKey":1}\n', "utf8");
		const concurrentPayload = '{"customKey":2,"piChanged":true}\n';
		let renameCalls = 0;

		const res = applyPublicDefaults({
			repoDir: REPO_DIR,
			agentDir,
			homedir,
			fsOps: {
				writeExclusive(tmpPath, content, mode) {
					fs.writeFileSync(
						tmpPath,
						content,
						mode !== undefined ? { encoding: "utf8", flag: "wx", mode } : { encoding: "utf8", flag: "wx" },
					);
					if (path.basename(tmpPath).startsWith(".settings.json.")) {
						fs.writeFileSync(settingsPath, concurrentPayload, "utf8");
					}
				},
				renameSync(from, to) {
					renameCalls += 1;
					fs.renameSync(from, to);
				},
			},
		});

		assert.equal(res.updated.includes(settingsPath), false, "must not mark changed settings.json as updated");
		assert.ok(
			res.warnings.some((w) => w.includes("settings.json")),
			"must emit a warning when settings.json changed before rename",
		);
		assert.equal(renameCalls, 0, "must not rename over concurrently changed settings.json");
		assert.equal(fs.readFileSync(settingsPath, "utf8"), concurrentPayload, "concurrent settings.json content preserved");
		assert.equal(
			fs.readdirSync(agentDir).some((name) => name.endsWith(".tmp")),
			false,
			"temp file cleaned up on race abort",
		);
	}
});
