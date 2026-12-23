// The owner's installed xiegent-task.json and role-model-table.json hold their differences over the shipped files
// (plans/2026-12-09-adversarial-fixes.md, unit A). Drives the real extension factory with a fake child that logs `--model` and
// `--thinking`, a fake model registry, a copy of the repository's extensions with its own config/ folder (the shipped files) and
// an agent dir (the owner's files). The tables are read from the DEFAULT paths (the copy's config/ and the agent dir), not from a
// test path, so the owner's table really is merged over the shipped one.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // no Jev routing: these tests read the child's model and effort only
process.env.XIEGENT_BRIEF_GUARD = "off";
tmpHome("xg-config-overlay-home-");

const tmp = tmpDir("xg-config-overlay-");
const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];

const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const fakeChild = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	fakeChild,
	[
		'import fs from "node:fs";',
		"const argv = process.argv;",
		"const at = (flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1]; };",
		'fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ model: at("--model"), thinking: at("--thinking") }) + "\\n");',
		'const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"",
	].join("\n"),
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REPO = new URL("..", import.meta.url);
const SHIPPED_CONFIG = fs.readFileSync(new URL("config/xiegent-task.json", REPO), "utf8");
// Fixed pre-2026-12-11 role table fixture: these tests pin overlay merging mechanics (package table + user table), not shipped role orders.
const SHIPPED_TABLE = fs.readFileSync(new URL("tests/fixtures/role-model-table.before-2026-12-11.json", REPO), "utf8");
const MAPPING = JSON.parse(SHIPPED_CONFIG).agents;

const OPUS = "anthropic/claude-opus-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const FABLE = "anthropic/claude-fable-5-2";
const ASTRA = "openai/gpt-6.2-astra";
const TERRA = "openai/gpt-6.1-terra";
const DEEPSEEK = "commandcode/deepseek/deepseek-v4.1-flash-fast";
/** What the owner's overlay keeps of the role table: the OpenAI pi names, and nothing else. */
const OPENAI_NAMES_ONLY = JSON.stringify({
	models: {
		"gpt-6.2-astra": { pi: { ref: "openai/gpt-6.2-astra", canEdit: true } },
		"gpt-6.2-sol": { pi: { ref: "openai/gpt-6.2-sol", canEdit: true } },
		"gpt-6.1-terra": { pi: { ref: "openai/gpt-6.1-terra", canEdit: true } },
	},
});
const MODE_C = { ORCA_DISPATCH_ID: "ctx_1" };

const registryFor = (providers) => ({
	find: (provider, id) => (["anthropic", "openai", "commandcode", "google-ai-ultra"].includes(provider) && id ? { provider, id } : undefined),
	hasConfiguredAuth: (model) => providers.includes(model.provider),
	isUsingOAuth: (model) => providers.includes(model.provider),
});
const WITH_OPENAI = ["anthropic", "openai", "commandcode"];
const NO_ANTHROPIC = ["openai", "commandcode"];

let seq = 0;
/**
 * Starts one task per `{ role, hard }` in a fresh copy of the extension and returns `{ spawned, logs, notes, agentDir }`.
 * `userConfig` and `userTable` are the text of the owner's files in the agent dir (undefined: no such file); the shipped
 * files are the copy's config/ folder (`noShippedConfig`: no shipped xiegent-task.json, as when only extensions/ is copied).
 * `agentDir`: the agent dir of an earlier run, for a second start on the same PC.
 */
async function run({ jobs, userConfig, userTable, shippedConfig = SHIPPED_CONFIG, noShippedConfig = false, env = {}, providers = WITH_OPENAI, agentDir = path.join(tmp, `agent-${seq + 1}`) }) {
	const root = path.join(tmp, `root-${++seq}`);
	fs.cpSync(new URL("extensions/", REPO), path.join(root, "extensions"), { recursive: true });
	fs.cpSync(path.join(tmp, "node_modules"), path.join(root, "node_modules"), { recursive: true });
	fs.mkdirSync(path.join(root, "config"), { recursive: true });
	if (!noShippedConfig) fs.writeFileSync(path.join(root, "config", "xiegent-task.json"), shippedConfig);
	fs.writeFileSync(path.join(root, "config", "role-model-table.json"), SHIPPED_TABLE);
	fs.mkdirSync(agentDir, { recursive: true });
	if (userConfig !== undefined) fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), userConfig);
	if (userTable !== undefined) fs.writeFileSync(path.join(agentDir, "role-model-table.json"), userTable);

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevArgv1 = process.argv[1];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.argv[1] = fakeChild;
	const logs = [];
	const notes = [];
	try {
		const { default: factory } = await import(pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href);
		const handlers = {};
		const tools = {};
		factory(
			{ on: (e, h) => ((handlers[e] ??= []).push(h), () => {}), registerTool: (t) => (tools[t.name] = t), registerCommand: () => {}, registerMessageRenderer: () => {}, sendMessage: async () => {} },
			{ autoReview: false, roleRouting: { env, shippedConfigPath: path.join(root, "config", "xiegent-task.json"), log: (l) => logs.push(l) } },
		);
		const ctx = { hasUI: true, mode: "tui", ui: { notify: (msg, level) => notes.push({ msg, level }), setWidget() {} }, cwd: tmp, modelRegistry: registryFor(providers) };
		await Promise.all((handlers.session_start ?? []).map((h) => h({ reason: "startup" }, ctx)));
		const before = spawns().length;
		for (const [i, job] of jobs.entries()) {
			await tools.task.execute(
				"call",
				{
					description: `${job.role} work`,
					prompt: "look",
					subagent_type: job.role,
					...(job.hard !== undefined ? { hard: job.hard } : {}),
					single_reason: "one prompt check of one task; nothing to split",
				},
				undefined,
				undefined,
				ctx,
			);
			for (const end = Date.now() + 20000; spawns().length <= before + i; ) {
				if (Date.now() > end) throw new Error(`timed out waiting for the spawn of ${job.role}`);
				await sleep(20);
			}
		}
		await Promise.all((handlers.session_shutdown ?? []).map((h) => h({ reason: "quit" }, ctx)));
		return { spawned: spawns().slice(before), logs, notes, agentDir };
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		process.argv[1] = prevArgv1;
		await sleep(200);
	}
}

const ALL_ROLES = [
	{ role: "planner" },
	{ role: "backend", hard: true },
	{ role: "debugger", hard: true },
	{ role: "reviewer" },
	{ role: "security-reviewer" },
	{ role: "frontend" },
	{ role: "designer" },
	{ role: "explore" },
	{ role: "librarian" },
	{ role: "devops" },
	{ role: "qa" },
];
const configNotes = (notes) => notes.filter((n) => n.msg.startsWith("Xiegent task config"));

// ---------------------------------------------------------------- the role table

test("O1: a user role table with only the models.*.pi names still routes OpenAI models, and the shipped roles stay (the table is no longer all or nothing)", async () => {
	// Without the merge a table with no version and no roles is refused, the shipped table (no OpenAI pi names) is used, and
	// Astra is skipped as not-in-table: the backend child would fall back to the config mapping (Opus).
	const { spawned, logs } = await run({ jobs: [{ role: "backend", hard: true }], userTable: OPENAI_NAMES_ONLY, providers: NO_ANTHROPIC, userConfig: SHIPPED_CONFIG });
	assert.deepEqual(spawned, [{ model: ASTRA, thinking: "xhigh" }]);
	assert.deepEqual(logs, ["role-model backend (hard): openai/gpt-6.2-astra"]);
});

test("O2: with a providerPackages-only xiegent-task.json every role is routed by the table, as with a full copy of the shipped file", async () => {
	const onlyPackages = JSON.stringify({ providerPackages: { "pi-antigravity": ["antigravity"] } });
	const partial = await run({ jobs: ALL_ROLES, userTable: OPENAI_NAMES_ONLY, userConfig: onlyPackages });
	assert.deepEqual(
		partial.spawned.map((s) => s.model),
		[SONNET, ASTRA, ASTRA, OPUS, FABLE, SONNET, SONNET, DEEPSEEK, DEEPSEEK, TERRA, DEEPSEEK],
	);
	assert.equal(partial.logs.some((l) => /sets this role's model/.test(l)), false, "no role is read as the owner's decision");
	const full = await run({ jobs: ALL_ROLES, userTable: OPENAI_NAMES_ONLY, userConfig: SHIPPED_CONFIG });
	assert.deepEqual(partial.spawned, full.spawned);
	assert.deepEqual(partial.logs, full.logs);
});

test("O3: with a providerPackages-only xiegent-task.json a child the table does not route (mode C) gets the shipped mapping instead of inheriting the parent's model", async () => {
	const { spawned, logs } = await run({ jobs: ALL_ROLES.map((j) => ({ ...j, hard: true })), userConfig: JSON.stringify({ providerPackages: { p: ["x"] } }), env: MODE_C });
	assert.deepEqual(
		spawned.map((s) => [s.model, s.thinking]),
		ALL_ROLES.map((j) => [MAPPING[j.role].model, MAPPING[j.role].thinking]),
	);
	assert.deepEqual(logs, []);
});

test("O4: a role the owner's xiegent-task.json sets differently stays the owner's decision, with no shipped thinking or fallback mixed in; the other roles route", async () => {
	const userConfig = JSON.stringify({ agents: { backend: { model: SONNET, thinking: "medium" } } });
	const { spawned, logs } = await run({ jobs: [{ role: "backend", hard: true }, { role: "debugger" }], userConfig, userTable: OPENAI_NAMES_ONLY });
	assert.deepEqual(spawned, [{ model: SONNET, thinking: "medium" }, { model: SONNET, thinking: "xhigh" }]);
	assert.match(logs[0], /backend: your xiegent-task\.json sets this role/);
	assert.equal(logs.some((l) => /debugger: your xiegent-task\.json/.test(l)), false);
	// the same decision in mode C reaches the child too
	const modeC = await run({ jobs: [{ role: "backend" }, { role: "debugger" }], userConfig, env: MODE_C });
	assert.deepEqual(modeC.spawned, [{ model: SONNET, thinking: "medium" }, { model: MAPPING.debugger.model, thinking: MAPPING.debugger.thinking }]);
});

test("O5: a user role table that is broken, empty or of the wrong version falls back to the shipped table without a warning (as before)", async () => {
	for (const userTable of ["", "{ nope", "[]", JSON.stringify({ version: 2, models: {}, roles: {} })]) {
		const { spawned, notes } = await run({ jobs: [{ role: "backend", hard: true }], userTable, userConfig: SHIPPED_CONFIG });
		assert.deepEqual(spawned.map((s) => s.model), [OPUS], JSON.stringify(userTable));
		assert.deepEqual(notes, [], JSON.stringify(userTable));
	}
});

// ---------------------------------------------------------------- the task config files

test("O6: the warning names the shipped values the owner's file overrode, once, and nothing else", async () => {
	const userConfig = JSON.stringify({ maxConcurrent: 4, agents: { backend: { model: SONNET } }, providerPackages: { p: ["x"] } });
	const { notes } = await run({ jobs: [{ role: "explore" }], userConfig });
	const warning = configNotes(notes).map((n) => n.msg).join("\n");
	const lines = warning.split("; ").filter((l) => l.includes("overrides shipped values"));
	assert.equal(lines.length, 1, warning);
	assert.match(lines[0], /xiegent-task\.json overrides shipped values: (agents\.backend, maxConcurrent|maxConcurrent, agents\.backend)$/);
	assert.doesNotMatch(lines[0], /providerPackages|agents\.explore/);
	assert.equal(configNotes(notes).every((n) => n.level === "warning"), true);
});

test("O6b: the override line comes once per PC, and again when the overridden values change", async () => {
	const overrides = async (config, agentDir) => {
		const r = await run({ jobs: [], userConfig: JSON.stringify(config), agentDir });
		return { agentDir: r.agentDir, lines: r.notes.map((n) => n.msg).filter((m) => m.includes("overrides shipped values")) };
	};
	const first = await overrides({ maxConcurrent: 4 });
	assert.equal(first.lines.length, 1);
	assert.deepEqual((await overrides({ maxConcurrent: 4 }, first.agentDir)).lines, [], "the same start again");
	const changed = await overrides({ maxConcurrent: 4, timeoutMinutes: 7 }, first.agentDir);
	assert.equal(changed.lines.length, 1);
	assert.match(changed.lines[0], /timeoutMinutes/);
	const other = await run({ jobs: [], userConfig: JSON.stringify({ maxConcurrent: "many", timeoutMinutes: 7 }), agentDir: first.agentDir });
	assert.equal(configNotes(other.notes).length, 1, "a warning about a broken value is not held back");
});

test("O7: a user file equal to the shipped one, or one that only adds keys, names no override", async () => {
	for (const userConfig of [SHIPPED_CONFIG, "{}", JSON.stringify({ categories: { translation: { model: SONNET, description: "d" } } })]) {
		const { notes } = await run({ jobs: [{ role: "explore" }], userConfig });
		assert.equal(notes.some((n) => /overrides shipped values/.test(n.msg)), false, userConfig.slice(0, 40));
	}
});

test("O8: a broken user file gives the same error as before and the defaults: no shipped mapping, no override line", async () => {
	const { spawned, notes, agentDir } = await run({ jobs: [{ role: "backend" }], userConfig: "{ nope", env: MODE_C });
	assert.deepEqual(spawned, [{ model: null, thinking: null }], "the child inherits: nothing from the shipped file");
	const errors = notes.filter((n) => n.msg.startsWith("Xiegent task config error: "));
	assert.equal(errors.length, 1);
	assert.ok(errors[0].msg.includes(path.join(agentDir, "xiegent-task.json")), errors[0].msg);
	assert.match(errors[0].msg, /JSON/);
	assert.equal(notes.some((n) => /overrides shipped values|Xiegent task config warning/.test(n.msg)), false);
});

test("O9: no user file gives the defaults as before: nothing from the shipped file, no warning", async () => {
	const { spawned, notes } = await run({ jobs: [{ role: "backend" }], env: MODE_C });
	assert.deepEqual(spawned, [{ model: null, thinking: null }]);
	assert.deepEqual(configNotes(notes), []);
});

test("O10: no shipped xiegent-task.json (only extensions/ copied) reads the user file alone, silently; a broken shipped file does so with one warning", async () => {
	const userConfig = JSON.stringify({ agents: { backend: { model: SONNET, thinking: "low" } } });
	const missing = await run({ jobs: [{ role: "backend" }, { role: "debugger" }], userConfig, env: MODE_C, noShippedConfig: true });
	assert.deepEqual(missing.spawned, [{ model: SONNET, thinking: "low" }, { model: null, thinking: null }]);
	assert.deepEqual(configNotes(missing.notes), []);
	const broken = await run({ jobs: [{ role: "backend" }], userConfig, env: MODE_C, shippedConfig: "{ nope" });
	assert.deepEqual(broken.spawned, [{ model: SONNET, thinking: "low" }]);
	const warnings = configNotes(broken.notes);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0].msg, /config\/xiegent-task\.json not usable/);
	assert.equal(warnings[0].msg.includes(tmp), false, "no local path in the warning");
});

test("O11b: providerPackages is a known key (0 warnings) while a truly unknown key still warns", async () => {
	const known = await run({ jobs: [{ role: "backend" }], userConfig: '{"providerPackages": []}', env: MODE_C });
	assert.deepEqual(configNotes(known.notes), []);
	const unknown = await run({ jobs: [{ role: "backend" }], userConfig: '{"providerPackages": [], "bogusKey": 1}', env: MODE_C });
	const msgs = configNotes(unknown.notes).map((n) => n.msg);
	assert.equal(msgs.length, 1, JSON.stringify(msgs));
	assert.match(msgs[0], /unknown key "bogusKey"/);
});

test("O11: a __proto__ key in the user file is only an unknown key warning and pollutes nothing", async () => {
	const userConfig = '{"__proto__": {"polluted": 1, "agents": {"backend": {"model": "anthropic/claude-sonnet-5-5"}}}}';
	const { notes, spawned } = await run({ jobs: [{ role: "backend" }], userConfig, env: MODE_C });
	assert.equal({}.polluted, undefined);
	assert.equal({}.agents, undefined);
	assert.deepEqual(spawned, [{ model: MAPPING.backend.model, thinking: MAPPING.backend.thinking }]);
	assert.match(configNotes(notes).map((n) => n.msg).join("\n"), /unknown key "__proto__"/);
});
