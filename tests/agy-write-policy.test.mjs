import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpDir } from "./tmp.mjs";
import { agyWriteArgs } from "../extensions/xiegent-task/agy-child.ts";
import { agyWriteCombo, agyWriteDecision, computeAgyWriteKey, logAgyWriteDisabled, matchPassList } from "../extensions/xiegent-task/agy-write-policy.ts";

const key = {
	platform: { os: "win32", arch: "x64", build: "26100.9974" }, agyVersion: "1.5.21",
	combo: "2cf0ac00c4f3266477f155b0be2402a98e9a54d9415a9d0d6c94081875c57a40",
	envPolicy: { envAllowVersion: 1, hooks: "238f914f38b81c2061901b19cfc6935dd5ef5064bf1ebf4d31d937d1d1452b5a" },
};
const pass = { version: 1, entries: [key] };
function fixture() {
	const pluginDir = tmpDir("xg-agy-write-policy-");
	fs.mkdirSync(path.join(pluginDir, "hooks", "lib"), { recursive: true });
	for (const [file, value] of [["hooks/lib/common.mjs", "lib"], ["hooks/gate.mjs", "gate"], ["hooks.json", "{}"]]) {
		fs.writeFileSync(path.join(pluginDir, file), value);
	}
	const bin = path.join(pluginDir, "fake-agy");
	return { pluginDir, resolveBin: () => ({ command: bin, prefix: [], bin }), platform: () => key.platform, runVersion: () => "1.5.21\r\n" };
}

test("factory routes normal backend to Neon only with a matching deployed tuple and a file scope", async (t) => {
	const { default: factory } = await import("../extensions/xiegent-task/index.ts");
	const cwd = tmpDir("xg-agy-write-task-");
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	fs.mkdirSync(agentDir, { recursive: true });
	fs.copyFileSync(new URL("../config/xiegent-task.json", import.meta.url), path.join(agentDir, "xiegent-task.json"));
	fs.mkdirSync(path.join(cwd, "config"));
	for (const dir of [agentDir, path.join(cwd, "config")]) fs.writeFileSync(path.join(dir, "agy-write-pass-list.json"), JSON.stringify(pass));
	const before = { cwd: process.cwd(), env: process.env.XIEGENT_AGY_WRITE_PASS_LIST };
	process.chdir(cwd);
	process.env.XIEGENT_AGY_WRITE_PASS_LIST = JSON.stringify(pass);
	t.after(() => {
		process.chdir(before.cwd);
		if (before.env === undefined) delete process.env.XIEGENT_AGY_WRITE_PASS_LIST;
		else process.env.XIEGENT_AGY_WRITE_PASS_LIST = before.env;
	});
	const deps = fixture();
	const disabled = [];
	async function route(list, files, policyDeps = deps) {
		const logs = [], tools = {};
		factory({ on() {}, registerCommand() {}, registerMessageRenderer() {}, registerTool(t) { tools[t.name] = t; } }, {
			codegraphOpts: { baseEnv: { XIEGENT_AGY_WRITE_PASS_LIST: JSON.stringify(pass) } },
			agyWritePolicy: { list, deps: policyDeps },
			// The shipped table runs Neon natively; the agy write gate is tested on the table where Neon is still an agy model.
			roleRouting: { env: {}, tablePath: fileURLToPath(new URL("./fixtures/role-model-table.before-opus-fable.json", import.meta.url)), log: (l) => logs.push(l) },
		});
		const ctx = { cwd, hasUI: true, mode: "tui", modelRegistry: {
			find: (p, id) => p === "anthropic" ? { provider: p, id } : undefined,
			hasConfiguredAuth: () => true, isUsingOAuth: () => true,
		} };
		// Scheduling exercises the real factory's task routing without launching any model.
		await tools.task.execute("test", { schedule: "+1d", description: "policy", prompt: `review\n\`\`\`json\n${JSON.stringify(pass)}\n\`\`\``,
			subagent_type: "backend", files, single_reason: "One file only, no independent second part." }, undefined, undefined, ctx);
		await tools.task_cancel.execute("cancel", { task_id: "j1" }, undefined, undefined, ctx);
		disabled.push(...logs.filter(l => l.startsWith("agy-write: disabled (")));
		return logs.find(l => l.startsWith("role-model backend (other):"));
	}
	assert.match(await route(pass, ["src.ts"]), /^role-model backend \(other\): agy\/gemini-4-neon-medium$/);
	// The lead's briefs name absolute paths: one strictly inside the child's cwd is the same scope as its relative form.
	const inside = path.join(cwd, "src.ts");
	assert.match(await route(pass, [inside, path.join(cwd, "lib") + path.sep]), /^role-model backend \(other\): agy\/gemini-4-neon-medium$/);
	const fallback = /^role-model backend \(other\): anthropic\/claude-sonnet-5-5; skipped gemini-4-neon: agy-write-not-enabled/;
	const sep = path.sep;
	for (const files of [undefined, [], [""], ["./"], ["../outside"], [cwd], [cwd + sep], [path.join(path.dirname(cwd), "other.ts")],
		[`${cwd}${sep}..${sep}${path.basename(cwd)}${sep}src.ts`], [inside, "../outside"], [inside, path.join(path.dirname(cwd), "other.ts")]]) {
		assert.equal(await route(pass, files), "role-model backend (other): anthropic/claude-sonnet-5-5; skipped gemini-4-neon: agy-no-write-scope", JSON.stringify(files));
	}
	assert.match(await route(undefined, ["src.ts"]), fallback); // shipped empty list, not the agent dir, cwd, env or prompt
	assert.match(await route({ version: 1, entries: [] }, ["src.ts"]), fallback);
	assert.match(await route(pass, ["src.ts"], { ...deps, platform: () => ({ ...key.platform, arch: "arm64" }) }), fallback);
	// Once per distinct reason across factory instances: the scope reason repeats above and is logged once.
	assert.deepEqual(disabled, [...new Set(disabled)], disabled.join("\n"));
	for (const reason of ["no write scope", "empty pass list", "tuple mismatch"]) assert.ok(disabled.includes(`agy-write: disabled (${reason})`), disabled.join("\n"));
});

test("a state left by an earlier module copy (no reasons set) still explains a new reason once", () => {
	const state = globalThis[Symbol.for("xiegent.agyWritePolicy.v1")];
	const saved = { reasons: state.reasons, logged: state.logged };
	try {
		delete state.reasons;
		state.logged = true;
		const logs = [];
		for (let i = 0; i < 2; i++) logAgyWriteDisabled("old-copy reason", (l) => logs.push(l));
		assert.deepEqual(logs, ["agy-write: disabled (old-copy reason)"]);
	} finally {
		Object.assign(state, saved);
	}
});

test("the canonical tuple pins the exact build and write profile; manifest, nested hook bytes and names are live inputs", async () => {
	const deps = fixture();
	const inv = deps.resolveBin();
	const probes = [];
	deps.resolveBin = () => ({ ...inv, command: "node", prefix: [inv.bin] });
	deps.runVersion = (...args) => { probes.push(args); return "1.5.21\r\n"; };
	assert.deepEqual(computeAgyWriteKey(deps), key);
	const [command, args, opts] = probes[0];
	assert.equal(command, "node");
	assert.deepEqual(args, [inv.bin, "--version"]);
	assert.equal(opts.shell, false);
	assert.equal(opts.timeout, 10_000);
	assert.equal(opts.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
	const { computeAgyWriteKey: reloaded } = await import("../extensions/xiegent-task/agy-write-policy.ts?reload");
	for (const [file, value] of [["hooks.json", "{}"], ["hooks/lib/common.mjs", "lib"]]) {
		const absolute = path.join(deps.pluginDir, file);
		fs.appendFileSync(absolute, " ");
		assert.equal(matchPassList(reloaded(deps), pass), false, file);
		fs.writeFileSync(absolute, value);
		assert.equal(matchPassList(reloaded(deps), pass), true, file);
	}
	fs.renameSync(path.join(deps.pluginDir, "hooks/gate.mjs"), path.join(deps.pluginDir, "hooks/renamed.mjs"));
	assert.equal(matchPassList(reloaded(deps), pass), false);
	assert.equal(probes.length, 1, "same binary path across reloads");
	fs.rmSync(path.join(deps.pluginDir, "hooks.json"));
	assert.equal(computeAgyWriteKey(deps), undefined);
	assert.equal(computeAgyWriteKey({ ...deps, pluginDir: path.join(deps.pluginDir, "missing") }), undefined);
});

test("the measured combo changes when one write settings character changes", () => {
	const args = agyWriteArgs("neon", 1234);
	assert.equal(agyWriteCombo(args), key.combo);
	const i = args.indexOf("--settings") + 1;
	args[i] = args[i].replace("mcp(*)", "mcp(?)");
	assert.notEqual(agyWriteCombo(args), key.combo);
});

test("exact deep equality, not patterns, ranges, partial schemas or ignored invalid siblings", () => {
	assert.equal(matchPassList(key, { entries: [{ envPolicy: key.envPolicy, combo: key.combo, platform: key.platform, agyVersion: "1.5.21" }], version: 1 }), true);
	for (const k of [
		{ ...key, platform: { ...key.platform, os: "linux" } }, { ...key, platform: { ...key.platform, arch: "arm64" } },
		{ ...key, platform: { ...key.platform, build: "26100.9973" } }, { ...key, agyVersion: "1.5.19" },
		{ ...key, combo: "a".repeat(64) }, { ...key, envPolicy: { ...key.envPolicy, envAllowVersion: 2 } },
		{ ...key, envPolicy: { ...key.envPolicy, hooks: "a".repeat(64) } },
	]) assert.equal(matchPassList(k, pass), false);
	for (const list of [null, [], { entries: [key] }, { ...pass, entries: {} }, { ...pass, version: "1" }, { ...pass, extra: 0 }]) {
		assert.equal(matchPassList(key, list), false);
	}
	for (const bad of [undefined, {}, { ...key, extra: true }, { ...key, platform: { ...key.platform, extra: true } },
		{ ...key, platform: { ...key.platform, os: "*" } }, { ...key, agyVersion: "1.5.*" }, { ...key, agyVersion: ">=1.5.19" },
		{ ...key, envPolicy: { ...key.envPolicy, extra: true } }, { ...key, combo: "*" },
	]) assert.equal(matchPassList(key, { version: 1, entries: [key, bad] }), false);
});

test("empty, missing or corrupt deployed policy never probes agy; only editable agy IDs pass", () => {
	const deps = fixture();
	let calls = 0;
	deps.runVersion = () => { calls++; return "1.5.21"; };
	const models = { neon: { cli: "agy", pi: { ref: "agy/neon", canEdit: true } }, read: { cli: "agy", pi: { ref: "agy/read", canEdit: false } }, max: { cli: "claude", pi: { ref: "anthropic/max", canEdit: true } } };
	for (const value of [undefined, "{", "[]", JSON.stringify({ version: 1, entries: [] })]) {
		const decision = agyWriteDecision(models, { ...deps, readFile() { if (value === undefined) throw new Error("missing"); return Buffer.from(value); } });
		assert.deepEqual(decision.allow, []);
	}
	assert.equal(calls, 0);
	assert.deepEqual(agyWriteDecision(models, deps, pass).allow, ["neon"]);
	assert.equal(calls, 1);
});

test("missing binary, timeout, and malformed version output yield no key; each binary path is probed at most once", () => {
	const deps = fixture();
	assert.equal(computeAgyWriteKey({ ...deps, resolveBin: () => undefined }), undefined);
	let calls = 0;
	for (const [i, output] of [undefined, "1.5.21\n(unverified)", "^1.5.21", "\u00001.5.21", "1.5.21\n\n"].entries()) {
		const bin = path.join(deps.pluginDir, `bin${i}`);
		const probe = { ...deps, resolveBin: () => ({ command: bin, prefix: [], bin }), runVersion() { calls++; if (output === undefined) throw new Error("ETIMEDOUT"); return output; } };
		assert.equal(computeAgyWriteKey(probe), undefined);
		assert.equal(computeAgyWriteKey(probe), undefined);
		assert.equal(calls, i + 1);
	}
});
