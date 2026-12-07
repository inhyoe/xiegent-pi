// Balanced spec 2026-12-06, Requirement 5: the /usage check before an agy candidate (extensions/xiegent-task/agy-usage.ts).
// A fake agy (a JavaScript file run by node, as XIEGENT_AGY_BIN would) answers /usage; no real account is used.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { tmpDir } from "./tmp.mjs";
import { AGY_SETTINGS_JSON, agyChildEnv, resolveAgyBin } from "../extensions/xiegent-task/agy-child.ts";
import { agyUsageGroup, judgeAgyUsage, probeAgyUsage } from "../extensions/xiegent-task/agy-usage.ts";

const usage = (gemini, claude = [0.9, 0.9]) =>
	JSON.stringify({
		command: {
			data: {
				groups: [
					{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: gemini[1], reset_time: "x" }, { id: "gemini-5h", window: "5h", remaining_fraction: gemini[0], reset_time: "x" }] },
					{ name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: claude[1], reset_time: "x" }, { id: "3p-5h", window: "5h", remaining_fraction: claude[0], reset_time: "x" }] },
				],
			},
		},
	});

test("U1: groups: Neon and Hydrogen read Gemini Models, agy Opus and Sonnet read Claude and GPT models", () => {
	assert.equal(agyUsageGroup("gemini-4-neon-xhigh"), "Gemini Models");
	assert.equal(agyUsageGroup("gemini-4-hydrogen-medium"), "Gemini Models");
	assert.equal(agyUsageGroup("claude-opus-5-5-high"), "Claude and GPT models");
	assert.equal(agyUsageGroup("claude-sonnet-5-5-high"), "Claude and GPT models");
	assert.equal(agyUsageGroup("carbon-x"), undefined);
});

test("U2 (Scenario 5-1): (0.249, 0.80) and (0.80, 0.249) skip; (0.25, 0.25) runs", () => {
	assert.match(judgeAgyUsage(usage([0.249, 0.8]), "Gemini Models"), /^agy-usage-low: .*5h/);
	assert.match(judgeAgyUsage(usage([0.8, 0.249]), "Gemini Models"), /^agy-usage-low: .*weekly/);
	assert.equal(judgeAgyUsage(usage([0.25, 0.25]), "Gemini Models"), undefined);
});

test("U3 (Scenario 5-2): only the Gemini group short -> Gemini models skip, agy Claude models do not", () => {
	const text = usage([0.1, 0.1], [0.9, 0.9]);
	assert.match(judgeAgyUsage(text, "Gemini Models"), /agy-usage-low/);
	assert.equal(judgeAgyUsage(text, "Claude and GPT models"), undefined);
});

test("U4 (Scenario 5-3): an answer that cannot be read is agy-usage-unavailable, never a pass", () => {
	const bucket = (window, f) => ({ id: window, window, remaining_fraction: f, reset_time: "x" });
	const one = (buckets, name = "Gemini Models") => JSON.stringify({ command: { data: { groups: [{ name, buckets }] } } });
	for (const [what, text] of [
		["not JSON", "Gemini Models remaining 90%"],
		["no command.data", JSON.stringify({ command: { text: "5h: 90% left" } })],
		["model text instead of data", JSON.stringify({ response: '{"command":{"data":{}}}' })],
		["unknown group", one([bucket("5h", 0.9), bucket("weekly", 0.9)], "Other Models")],
		["NaN as a string", one([bucket("5h", "NaN"), bucket("weekly", 0.9)])],
		["negative", one([bucket("5h", -0.1), bucket("weekly", 0.9)])],
		["above 1", one([bucket("5h", 0.9), bucket("weekly", 1.01)])],
		["string number", one([bucket("5h", "0.9"), bucket("weekly", 0.9)])],
		["null", one([bucket("5h", null), bucket("weekly", 0.9)])],
		["weekly missing", one([bucket("5h", 0.9)])],
		["unknown window", one([bucket("5h", 0.9), bucket("weekly", 0.9), bucket("monthly", 0.9)])],
		["buckets not a list", JSON.stringify({ command: { data: { groups: [{ name: "Gemini Models", buckets: {} }] } } })],
	]) {
		assert.match(judgeAgyUsage(text, "Gemini Models") ?? "", /^agy-usage-unavailable: /, what);
	}
});

// ---------------------------------------------------------------- the probe process

const dir = tmpDir("xg-agy-usage-");
const fake = path.join(dir, "fake-agy.mjs");
const modeFile = path.join(dir, "mode.txt");
const logFile = path.join(dir, "probe.log");
fs.writeFileSync(
	fake,
	[
		'import fs from "node:fs";',
		'import path from "node:path";',
		'import { fileURLToPath } from "node:url";',
		"const here = path.dirname(fileURLToPath(import.meta.url));",
		'const mode = fs.readFileSync(path.join(here, "mode.txt"), "utf8").trim();',
		'fs.appendFileSync(path.join(here, "probe.log"), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), entries: fs.readdirSync(process.cwd()), env: process.env }) + "\\n");',
		'if (mode === "exit3") process.exit(3);',
		'if (mode === "hang") setTimeout(() => {}, 60000);',
		'else process.stdout.write(mode === "nodata" ? JSON.stringify({ command: { text: "ok" } }) : fs.readFileSync(path.join(here, "usage.json"), "utf8"));',
	].join("\n"),
);
const inv = resolveAgyBin({ env: { XIEGENT_AGY_BIN: fake, PATH: process.env.PATH ?? process.env.Path } });
// A user-injected PATH entry and temp folder of the parent: neither may reach the probe.
const userBin = path.join(dir, "user-bin");
const userTmp = path.join(dir, "user-tmp");
const parentEnv = { ...process.env, XG_SECRET_TOKEN: "s3cr3t", NODE_OPTIONS: "--inspect", GIT_DIR: path.join(dir, "g"), PATH: `${userBin}${path.delimiter}${process.env.PATH ?? process.env.Path ?? ""}`, TMP: userTmp, TEMP: userTmp, TMPDIR: userTmp };
delete parentEnv.Path;
const probe = (mode, gemini = [0.9, 0.9], timeoutMs) => {
	fs.writeFileSync(modeFile, mode);
	fs.writeFileSync(path.join(dir, "usage.json"), usage(gemini));
	return probeAgyUsage({ command: inv.command, prefix: inv.prefix, bin: inv.bin, modelName: "gemini-4-neon-xhigh", settingsJson: AGY_SETTINGS_JSON, env: parentEnv, depth: 1, ...(timeoutMs ? { timeoutMs } : {}) });
};
const lastProbe = () => JSON.parse(fs.readFileSync(logFile, "utf8").trim().split("\n").at(-1));

test("U5: the probe runs /usage in a fresh empty folder with the read-only deny settings only, allowed env keys only, and removes the folder", async () => {
	assert.ok(inv, "fake agy resolves");
	assert.equal(await probe("ok"), undefined);
	const p = lastProbe();
	assert.deepEqual(p.argv.slice(-6), ["-p", "/usage", "--output-format", "json", "--settings", AGY_SETTINGS_JSON]);
	assert.match(p.argv.at(-1), /"write_file\(\*\)","command\(\*\)"/);
	assert.ok(!p.argv.includes("--model") && !p.argv.includes("--conversation") && !p.argv.includes("--dangerously-skip-permissions"));
	assert.deepEqual(p.entries, []);
	assert.equal(fs.existsSync(p.cwd), false, "the probe folder is removed afterwards");
	const envKeys = Object.keys(p.env).map((k) => k.toUpperCase());
	for (const k of ["XG_SECRET_TOKEN", "NODE_OPTIONS", "GIT_DIR"]) assert.ok(!envKeys.includes(k), k);
	assert.equal(p.env.PI_TASK_DEPTH, "2");
	// agy's own updater (`--bg-updater` and a hung `--version`) outlived every probe and held its folder (2026-12-07: 19 pairs,
	// ~300 MB each); the documented switch is this exact lowercase value (antigravity.google/docs/cli/troubleshooting.md).
	assert.equal(p.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
	// PATH values: only the folders of the resolved executable (node and the fake) and the OS folders, never the user's entry.
	const pathValue = Object.entries(p.env).find(([k]) => k.toUpperCase() === "PATH")[1];
	const entries = pathValue.split(path.delimiter);
	assert.ok(!entries.includes(userBin), pathValue);
	assert.ok(entries.includes(path.dirname(inv.command)) && entries.includes(path.dirname(fake)), pathValue);
	const sys = process.platform === "win32" ? [path.join(parentEnv.SystemRoot ?? parentEnv.SYSTEMROOT ?? "", "System32"), parentEnv.SystemRoot ?? parentEnv.SYSTEMROOT] : ["/usr/bin", "/bin"];
	const allowed = new Set([path.dirname(inv.command), path.dirname(fake), ...sys.filter(Boolean)]);
	assert.deepEqual(entries.filter((e) => !allowed.has(e)), [], pathValue);
	// TMP, TEMP, TMPDIR: the probe's own temp folder beside its empty cwd, never the parent's.
	for (const k of ["TMP", "TEMP", "TMPDIR"]) {
		assert.notEqual(p.env[k], userTmp, k);
		assert.equal(p.env[k], path.join(path.dirname(p.cwd), "tmp"), k);
	}
});

test("U5b: an agy child never starts agy's updater: AGY_CLI_DISABLE_AUTO_UPDATE is exactly true, whatever the parent set", () => {
	for (const parent of [{}, { AGY_CLI_DISABLE_AUTO_UPDATE: "false" }, { agy_cli_disable_auto_update: "0" }]) {
		const env = agyChildEnv({ ...parent, PATH: "/usr/bin" }, 0);
		const keys = Object.keys(env).filter((k) => k.toUpperCase() === "AGY_CLI_DISABLE_AUTO_UPDATE");
		assert.deepEqual(keys, ["AGY_CLI_DISABLE_AUTO_UPDATE"], JSON.stringify(parent));
		assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true", JSON.stringify(parent));
	}
});

test("U6: probe outcomes: low group, no command.data, non-zero exit and timeout are skip reasons", async () => {
	assert.match(await probe("ok", [0.249, 0.8]), /^agy-usage-low/);
	assert.equal(await probe("ok", [0.25, 0.25]), undefined);
	assert.match(await probe("nodata"), /^agy-usage-unavailable: no command\.data/);
	assert.match(await probe("exit3"), /^agy-usage-unavailable: \/usage exited with 3/);
	assert.match(await probe("hang", [0.9, 0.9], 500), /^agy-usage-unavailable: \/usage timed out/);
});
