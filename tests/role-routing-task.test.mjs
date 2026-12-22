// Mode A role routing through the real `task` tool (orca-xiegent spec 2026-12-04, section 4-A).
// Drives the real extension factory with a fake child that logs `--model` and `--thinking`, a fake model registry
// (find + hasConfiguredAuth) and the repository's real config files. The mode, the table path and the log sink are
// arguments (testDeps.roleRouting), not environment variables.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { tmpDir, tmpHome } from "./tmp.mjs";
import { usageStart, USAGE_END } from "./fake-agy-usage.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // no Jev routing: these tests read the child's model and effort only
tmpHome("xg-role-routing-home-");

const tmp = tmpDir("xg-role-routing-");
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
const spawns = () =>
	fs.existsSync(spawnLog)
		? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
		: [];
const fakeChild = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	fakeChild,
	[
		'import fs from "node:fs";',
		"const argv = process.argv;",
		"const at = (flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1]; };",
		'const sdir = at("--session-dir"); const sid = at("--session-id");',
		'if (sdir && sid) { fs.mkdirSync(sdir, { recursive: true }); fs.writeFileSync(sdir + "/" + sid + ".jsonl", "{}"); }',
		'fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ model: at("--model"), thinking: at("--thinking") }) + "\\n");',
		'const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"",
	].join("\n"),
);
const agyLog = path.join(tmp, "agy-spawns.log");
/** While this file exists the fake agy exits 1 after logging, so the chain moves on to its next model. */
const agyFailFlag = path.join(tmp, "fake-agy-fail");
// An agy child gets an allow-listed environment (design R2 ‘환경 경계’): the fake carries its log path as a literal.
const agySpawns = () =>
	fs.existsSync(agyLog)
		? fs.readFileSync(agyLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
		: [];
const fakeAgy = path.join(tmp, "fake-agy.mjs");
fs.writeFileSync(
	fakeAgy,
	[
		'import fs from "node:fs";',
		usageStart(path.join(tmp, "usage.json")),
		"const argv = process.argv;",
		"const at = (flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1]; };",
		`fs.appendFileSync(${JSON.stringify(agyLog)}, JSON.stringify({ model: at("--model") }) + "\\n");`,
		`if (fs.existsSync(${JSON.stringify(agyFailFlag)})) process.exit(1);`,
		'process.stdout.write(JSON.stringify({ event: "init", conversation_id: "c1", init: { cwd: process.cwd(), tools: ["view_file"], permission_mode: "request-review" } }) + "\\n");',
		'process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "fake agy ok", duration_seconds: 1, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }) + "\\n");',
		USAGE_END,
		"",
	].join("\n"),
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 20000, what = "condition") => {
	for (const end = Date.now() + ms; ; ) {
		if (await cond()) return;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
};

const REPO = new URL("..", import.meta.url);
/** The shipped table names no pi model for OpenAI (an owner's ~/.pi/agent/role-model-table.json can): these tests route them as `openai/<id>`. */
const withOpenaiRefs = (t) => {
	for (const [id, m] of Object.entries(t.models)) if (m.company === "openai") m.pi = { ref: `openai/${id}`, canEdit: true };
	return t;
};
const TABLE_PATH = path.join(tmpDir("xg-role-table-"), "role-model-table.json");
// The table before the 2026-12-09 owner decision (review = Opus or Fable): the company-pair behavior these tests are about.
fs.writeFileSync(TABLE_PATH, JSON.stringify(withOpenaiRefs(JSON.parse(fs.readFileSync(new URL("tests/fixtures/role-model-table.before-opus-fable.json", REPO), "utf8")))));
const SHIPPED_CONFIG = fs.readFileSync(new URL("config/xiegent-task.json", REPO), "utf8");

/** A registry that knows every catalog model below and has a login for the listed providers only. */
const registryFor = (providers, opts = {}) => ({
	find: (provider, id) =>
		opts.find
			? opts.find(provider, id)
			: ["anthropic", "openai", "commandcode", ...(opts.extraKnown ?? [])].includes(provider) && id
				? { provider, id }
				: undefined,
	hasConfiguredAuth: (model) => providers.includes(model.provider),
	...(opts.noOAuthApi ? {} : { isUsingOAuth: (model) => (opts.oauth ?? providers).includes(model.provider) }),
});
const WITH_OPENAI = ["anthropic", "openai", "commandcode"];
const NO_OPENAI = ["anthropic", "commandcode"];
const NO_ANTHROPIC = ["openai", "commandcode"];

let seq = 0;
/**
 * Starts one task per `{ role, hard }` in a fresh extension instance and returns `{ spawned: [{model, thinking}], logs }`.
 * `config` is the xiegent-task.json text the user has (the shipped one by default).
 */
async function run(args) {
	const { jobs, providers, env = {}, config = SHIPPED_CONFIG, tablePath = TABLE_PATH, agentFiles, lead, sessionId, difficulty, defaultLog } = args;
	const registry = "registry" in args ? args.registry : registryFor(providers ?? WITH_OPENAI);
	const root = path.join(tmp, `root-${++seq}`);
	fs.cpSync(new URL("extensions/", REPO), path.join(root, "extensions"), { recursive: true });
	fs.cpSync(path.join(tmp, "node_modules"), path.join(root, "node_modules"), { recursive: true });
	fs.mkdirSync(path.join(root, "config"), { recursive: true });
	fs.writeFileSync(path.join(root, "config", "xiegent-task.json"), SHIPPED_CONFIG);
	const agentDir = path.join(tmp, `agent-${seq}`);
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), config);
	for (const [name, text] of Object.entries(agentFiles ?? {})) fs.writeFileSync(path.join(agentDir, name), text);

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevArgv1 = process.argv[1];
	const prevAgyBin = process.env.XIEGENT_AGY_BIN;
	const prevResume = process.env.XIEGENT_TASK_RESUME;
	const prevDifficulty = process.env.XIEGENT_DIFFICULTY;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.XIEGENT_AGY_BIN = fakeAgy;
	if (sessionId) process.env.XIEGENT_TASK_RESUME = "on";
	if (difficulty) delete process.env.XIEGENT_DIFFICULTY;
	process.argv[1] = fakeChild;
	const logs = [];
	try {
		const href = pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href;
		const { default: factory } = await import(href);
		const handlers = {};
		const tools = {};
		factory(
			{
				on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
				registerTool: (t) => (tools[t.name] = t),
				registerCommand: () => {},
				registerMessageRenderer: () => {},
				sendMessage: async () => {},
			},
			{
				autoReview: false,
				...(difficulty ? { classifyDifficulty: difficulty } : {}),
				roleRouting: {
					env,
					tablePath: tablePath instanceof URL ? new URL(tablePath).pathname.replace(/^\/([A-Za-z]:)/, "$1") : tablePath,
					shippedConfigPath: path.join(root, "config", "xiegent-task.json"),
					// defaultLog: no sink, so the extension's own route log (a file, never stderr) is what runs.
					...(defaultLog ? {} : { log: (l) => logs.push(l) }),
				},
			},
		);
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: { notify() {}, setWidget() {} },
			cwd: tmp,
			modelRegistry: registry,
			...(lead ? { model: lead } : {}),
			...(sessionId ? { sessionManager: { getSessionId: () => sessionId } } : {}),
		};
		await Promise.all((handlers.session_start ?? []).map((h) => h({ reason: "startup" }, ctx)));
		const before = spawns().length;
		const beforeAgy = agySpawns().length;
		const totalBefore = before + beforeAgy;
		for (const [i, job] of jobs.entries()) {
			if (job.beforeJob) await job.beforeJob();
			await tools.task.execute(
				"call",
				{
					description: `${job.role ?? job.category} work`,
					prompt: "look",
					...(job.role ? { subagent_type: job.role } : { category: job.category }),
					...(job.hard !== undefined ? { hard: job.hard } : {}),
					...(job.thinking !== undefined ? { thinking: job.thinking } : {}),
					...(job.impl_model !== undefined ? { impl_model: job.impl_model } : {}),
					...(job.reviewer_model !== undefined ? { reviewer_model: job.reviewer_model } : {}),
					...(job.resume !== undefined ? { resume: job.resume } : {}),
					...(job.worktree ? { worktree: true, cwd: job.cwd } : {}),
					single_reason: "one prompt check of one task; nothing to split",
				},
				undefined,
				undefined,
				ctx,
			);
			await until(() => spawns().length + agySpawns().length > totalBefore + i, 20000, `a spawn of ${job.role ?? job.category}`);
			if (job.waitSettleMs) await sleep(job.waitSettleMs);
			// A job whose first attempt is agy and fails: wait for the pi child the chain moves on to.
			if (job.waitPiSpawn) await until(() => spawns().length > before, 20000, `a pi spawn after the agy attempt of ${job.role}`);
		}
		await Promise.all((handlers.session_shutdown ?? []).map((h) => h({ reason: "quit" }, ctx)));
		return { spawned: spawns().slice(before), agySpawned: agySpawns().slice(beforeAgy), logs };
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevAgyBin === undefined) delete process.env.XIEGENT_AGY_BIN;
		else process.env.XIEGENT_AGY_BIN = prevAgyBin;
		if (prevResume === undefined) delete process.env.XIEGENT_TASK_RESUME;
		else process.env.XIEGENT_TASK_RESUME = prevResume;
		if (prevDifficulty === undefined) delete process.env.XIEGENT_DIFFICULTY;
		else process.env.XIEGENT_DIFFICULTY = prevDifficulty;
		process.argv[1] = prevArgv1;
		await sleep(300);
	}
}

const OPUS = "anthropic/claude-opus-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
// The frozen fixture table above routes 5.5; the shipped config/role-model-table.json and xiegent-task.json mapping use 5.6.
const CURRENT_OPUS = "anthropic/claude-opus-5-6";
const CURRENT_SONNET = "anthropic/claude-sonnet-5-6";
const FABLE = "anthropic/claude-fable-5-2";
const ASTRA = "openai/gpt-6.2-astra";
const SOL = "openai/gpt-6.2-sol";
const TERRA = "openai/gpt-6.1-terra";
const DEEPSEEK = "commandcode/deepseek/deepseek-v4.1-flash-fast";

test("coding task turns: a resumed backend stays on its model without taking the next backend's turn", async () => {
	const tablePath = path.join(tmp, "coding-table.json");
	fs.writeFileSync(tablePath, JSON.stringify(withOpenaiRefs(JSON.parse(fs.readFileSync(new URL("config/role-model-table.json", REPO), "utf8")))));
	const key = Symbol.for("xiegent.roleTurn.v1");
	globalThis[key] = { backend: 0 };
	const indexFile = path.join(process.env.HOME, ".xiegent", "task-sessions", "index.json");
	const sid = "coding-turn-parent";
	const resumeKey = `t1@${sid.slice(0, 8)}`;
	// Like T13: the first child must have finished and be in the index, or resume is refused as still running (CI is slower).
	const waitIndex = () => until(() => fs.existsSync(indexFile) && Boolean(JSON.parse(fs.readFileSync(indexFile, "utf8"))[resumeKey]), 10000, `index ${resumeKey}`);
	const { spawned } = await run({
		tablePath,
		sessionId: sid,
		registry: registryFor([...WITH_OPENAI, "google-ai-ultra"], { extraKnown: ["google-ai-ultra"] }),
		jobs: [
			{ role: "backend", hard: true, waitSettleMs: 350 },
			{ role: "backend", resume: "t1", beforeJob: waitIndex, waitSettleMs: 300 },
			{ role: "backend" },
		],
	});
	assert.deepEqual(spawned.map(s => s.model), [SOL, SOL, "google-ai-ultra/gemini-4-neon"]);
	assert.equal(globalThis[key].backend, 2);
});

// ---------------------------------------------------------------- mode A scenarios (pre-2026-12-09 fixture)

test("T1: mode A, backend hard without an anthropic login starts the child on Astra (the first hard candidate, nothing skipped); the config's xhigh thinking stays", async () => {
	const { spawned, logs } = await run({ jobs: [{ role: "backend", hard: true }], providers: NO_ANTHROPIC });
	assert.deepEqual(spawned, [{ model: ASTRA, thinking: "xhigh" }]);
	assert.deepEqual(logs, ["role-model backend (hard): openai/gpt-6.2-astra"]);
});

test("T2: mode A, backend hard with every login starts Astra and skips nothing (balanced spec R1)", async () => {
	const { spawned, logs } = await run({ jobs: [{ role: "backend", hard: true }], providers: WITH_OPENAI });
	assert.deepEqual(spawned, [{ model: ASTRA, thinking: "xhigh" }]);
	assert.deepEqual(logs, ["role-model backend (hard): openai/gpt-6.2-astra"]);
});

test("T3: mode A, backend without `hard`: Sonnet with anthropic, Sol without", async () => {
	const plain = await run({ jobs: [{ role: "backend" }], providers: WITH_OPENAI });
	assert.deepEqual(plain.spawned.map((s) => s.model), [SONNET]);
	assert.match(plain.logs.join("\n"), /skipped [^;]*gemini-4-neon[^;]*: agy-no-write-scope/);
	assert.deepEqual((await run({ jobs: [{ role: "backend" }], providers: NO_ANTHROPIC })).spawned.map((s) => s.model), [SOL]);
});

test("T4: mode A, every role of the shipped config gets the table's model (openai logged in, hard where the table differs)", async () => {
	const jobs = [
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
	const { spawned } = await run({ jobs, providers: WITH_OPENAI });
	assert.deepEqual(
		spawned.map((s) => s.model),
		[SONNET, ASTRA, ASTRA, OPUS, FABLE, SONNET, SONNET, DEEPSEEK, DEEPSEEK, TERRA, DEEPSEEK],
	);
	// reviewer is a company-pair role: it keeps the config mapping (Opus xhigh)
	assert.equal(spawned[3].thinking, "xhigh");
	// planner and security-reviewer: effort fixed by the table; jev roles keep the config's thinking
	assert.equal(spawned[0].thinking, "xhigh");
	assert.equal(spawned[4].thinking, "xhigh");
	assert.deepEqual(spawned.slice(7).map((s) => s.thinking), ["high", "high", "xhigh", "low"]);
});

test("T5: an explicit per-task `thinking` still beats the table's fixed effort", async () => {
	const { spawned } = await run({ jobs: [{ role: "planner", thinking: "low" }, { role: "backend", hard: true, thinking: "medium" }], providers: WITH_OPENAI });
	assert.deepEqual(spawned, [{ model: SONNET, thinking: "low" }, { model: ASTRA, thinking: "medium" }]);
});

// ---------------------------------------------------------------- the current mapping stays

test("T6: modes C and D (as the mode function reads the env) keep the config mapping for every role (mode B routes: quality-first-mapping.test.mjs)", async () => {
	const modes = {
		C: { ORCA_DISPATCH_ID: "ctx_1" },
		"C with a pane": { ORCA_PANE_KEY: "pane-1", ORCA_DISPATCH_ID: "ctx_1" },
		D: { ORCA_BOT_TOOLS_TOKEN: "t" },
		"A env with only the bot token is D": { ORCA_BOT_TOOLS_TOKEN: "t" },
	};
	const mapping = JSON.parse(SHIPPED_CONFIG).agents;
	const roles = Object.keys(mapping);
	for (const [name, env] of Object.entries(modes)) {
		const { spawned, logs } = await run({ jobs: roles.map((role) => ({ role, hard: true })), providers: WITH_OPENAI, env });
		assert.deepEqual(
			spawned.map((s) => [s.model, s.thinking]),
			roles.map((r) => [mapping[r].model, mapping[r].thinking]),
			`mode ${name}`,
		);
		assert.deepEqual(logs, [], `mode ${name} logs nothing`);
	}
});

test("T7: no registry auth API (older pi, test stub) keeps the mapping and logs nothing", async () => {
	const { spawned, logs } = await run({ jobs: [{ role: "backend", hard: true }], registry: { find: () => ({}) } });
	assert.equal(spawned[0].model, CURRENT_OPUS);
	assert.deepEqual(logs, []);
	const none = await run({ jobs: [{ role: "backend", hard: true }], registry: undefined });
	assert.equal(none.spawned[0].model, CURRENT_OPUS);
	assert.deepEqual(none.logs, []);
});

test("T8: a missing table, broken JSON and an unknown version keep the mapping and warn exactly once", async () => {
	const bad = path.join(tmp, "bad-table.json");
	for (const [name, tablePath, body] of [
		["missing", path.join(tmp, "no-such-table.json")],
		["broken", bad, "{ nope"],
		["version", bad, '{"version":9,"models":{},"roles":{}}'],
	]) {
		if (body !== undefined) fs.writeFileSync(bad, body);
		const { spawned, logs } = await run({ jobs: [{ role: "backend", hard: true }, { role: "planner" }], providers: WITH_OPENAI, tablePath });
		assert.deepEqual(spawned.map((s) => s.model), [CURRENT_OPUS, CURRENT_OPUS], name);
		assert.equal(logs.length, 1, `${name}: one warning for two tasks`);
		assert.match(logs[0], /role-model-table/, name);
	}
});

test("T9: a role missing from the table keeps its mapping, the others still route", async () => {
	const t = JSON.parse(fs.readFileSync(TABLE_PATH, "utf8"));
	delete t.roles.backend;
	const p = path.join(tmp, "no-backend-table.json");
	fs.writeFileSync(p, JSON.stringify(t));
	const { spawned, logs } = await run({ jobs: [{ role: "backend", hard: true }, { role: "frontend" }], providers: WITH_OPENAI, tablePath: p });
	assert.deepEqual(spawned.map((s) => s.model), [CURRENT_OPUS, SONNET]);
	assert.match(logs[0], /backend \(hard\): role not in the table/);
});

test("T10: the owner's own xiegent-task.json for a role wins over the table; other roles still route", async () => {
	const cfg = JSON.parse(SHIPPED_CONFIG);
	cfg.agents.backend = { model: "anthropic/claude-sonnet-5-5", thinking: "medium" };
	const { spawned, logs } = await run({ jobs: [{ role: "backend", hard: true }, { role: "debugger" }], providers: WITH_OPENAI, config: JSON.stringify(cfg) });
	assert.deepEqual(spawned, [{ model: SONNET, thinking: "medium" }, { model: SONNET, thinking: "xhigh" }]);
	assert.match(logs[0], /backend: your xiegent-task\.json sets this role/);
});

test("T11: every candidate skipped (no logins at all) keeps the mapping", async () => {
	const { spawned, logs } = await run({ jobs: [{ role: "backend", hard: true }], providers: [] });
	assert.equal(spawned[0].model, CURRENT_OPUS);
	assert.match(logs[0], /no usable candidate/);
});

test("T12: the cross-review and multimodal categories are not routed by the table (only multimodal starts on agy)", async () => {
	const src = fs.readFileSync(new URL("extensions/xiegent-task/index.ts", REPO), "utf8");
	// routeRole is called from the subagent_type branch and for a resumed role child's limit candidates (attachSession, limitRoute only)
	assert.equal((src.match(/routeRole\(/g) ?? []).length, 2, "two calls");
	assert.match(src, /plan\.model && item\.hard !== true && lr\?\.role \? routeRole\(lr\.role, true, false\)/, "the resume call needs a role child's limitRoute");
	assert.equal((src.match(/const routeRole = /g) ?? []).length, 1, "one definition");
	const cfg = JSON.parse(SHIPPED_CONFIG);
	assert.equal(cfg.categories["cross-review"].model, "google-ai-ultra/gemini-4-neon");
	assert.equal(cfg.categories["cross-review"].thinking, "xhigh");
	assert.deepEqual(cfg.categories["cross-review"].fallback, ["agy/gemini-4-neon-xhigh", DEEPSEEK]);
	assert.equal(cfg.categories.multimodal.model, "agy/gemini-4-hydrogen-medium");
	return (async () => {
		const { spawned, agySpawned, logs } = await run({ jobs: [{ category: "cross-review" }, { category: "multimodal" }], registry: registryFor(["google-ai-ultra"], { extraKnown: ["google-ai-ultra"] }) });
		assert.deepEqual(spawned.map((s) => s.model), ["google-ai-ultra/gemini-4-neon"], "only cross-review runs via pi");
		assert.deepEqual(
			agySpawned.map((s) => s.model),
			["gemini-4-hydrogen-medium"],
		);
		assert.deepEqual(logs, [], "categories emit no role-model routing log");
	})();
});

// ---------------------------------------------------------------- review-fix regressions

test("T19: resuming on a recorded Gemini model the role allows re-caps thinking max to high (the role's default model is Opus)", async () => {
	const indexFile = path.join(process.env.HOME, ".xiegent", "task-sessions", "index.json");
	const sid = "gemres-12345678";
	const key = `t1@${sid.slice(0, 8)}`;
	const GEMINI = "google/gemini-3.1-pro";
	const cfg = JSON.parse(SHIPPED_CONFIG);
	cfg.agents.backend = { model: OPUS, thinking: "xhigh", fallback: [GEMINI] };
	const recordGemini = async () => {
		await until(() => fs.existsSync(indexFile) && Boolean(JSON.parse(fs.readFileSync(indexFile, "utf8"))[key]), 10000, `index ${key}`);
		const idx = JSON.parse(fs.readFileSync(indexFile, "utf8"));
		idx[key].model = GEMINI;
		fs.writeFileSync(indexFile, JSON.stringify(idx));
	};
	const { spawned } = await run({
		sessionId: sid,
		registry: registryFor([...WITH_OPENAI, "google"], { extraKnown: ["google"] }),
		config: JSON.stringify(cfg),
		jobs: [
			{ role: "backend", waitSettleMs: 350 },
			{ role: "backend", resume: "t1", thinking: "max", beforeJob: recordGemini, waitSettleMs: 300 },
		],
	});
	assert.deepEqual(spawned, [{ model: OPUS, thinking: "xhigh" }, { model: GEMINI, thinking: "high" }]);
});

test("T13: mode A resume keeps the initial table model (even without repeating hard) and rejects arbitrary or unauthorized models", async () => {
	const indexFile = path.join(process.env.HOME, ".xiegent", "task-sessions", "index.json");
	const sid = "parent-res-12345678";
	const key = `t1@${sid.slice(0, 8)}`;
	const waitIndex = () => until(() => fs.existsSync(indexFile) && Boolean(JSON.parse(fs.readFileSync(indexFile, "utf8"))[key]), 10000, `index ${key}`);
	const { spawned } = await run({
		sessionId: sid,
		providers: NO_ANTHROPIC,
		jobs: [
			{ role: "backend", hard: true, waitSettleMs: 350 },
			{ role: "backend", resume: "t1", beforeJob: waitIndex, waitSettleMs: 300 },
		],
	});
	assert.deepEqual(spawned.map((s) => s.model), [ASTRA, ASTRA]);

	// Arbitrary or agy-only recorded models must never be honoured on resume.
	for (const badModel of ["openai/not-in-table", "agy/gemini-4-neon"]) {
		const idx = JSON.parse(fs.readFileSync(indexFile, "utf8"));
		idx[key].model = badModel;
		fs.writeFileSync(indexFile, JSON.stringify(idx));
		const res = await run({
			sessionId: "parent-res-other-99",
			providers: WITH_OPENAI,
			jobs: [{ role: "backend", hard: true, resume: key, waitSettleMs: 250 }],
		});
		assert.equal(res.spawned[0].model, ASTRA, `recorded ${badModel} must be rejected`);
	}

	// Without OpenAI OAuth subscription, resuming a previously-Astra session must fall back to Opus (not bill an API key).
	const idx = JSON.parse(fs.readFileSync(indexFile, "utf8"));
	idx[key].model = ASTRA;
	fs.writeFileSync(indexFile, JSON.stringify(idx));
	const noSub = await run({
		sessionId: "parent-res-nosub-88",
		registry: registryFor(WITH_OPENAI, { oauth: NO_OPENAI }),
		jobs: [{ role: "backend", hard: true, resume: key, waitSettleMs: 250 }],
	});
	assert.equal(noSub.spawned[0].model, OPUS);
});

test("T14: openai table candidates require isUsingOAuth (API-key-only and registries without isUsingOAuth skip openai while keeping other providers)", async () => {
	// API key only: hasConfiguredAuth true, isUsingOAuth false
	const apiKeyOnly = await run({
		jobs: [{ role: "backend", hard: true }, { role: "backend" }, { role: "debugger", hard: true }],
		registry: registryFor(NO_ANTHROPIC, { oauth: ["commandcode"] }),
	});
	assert.deepEqual(apiKeyOnly.spawned.map((s) => s.model), [CURRENT_OPUS, CURRENT_OPUS, CURRENT_OPUS]);
	assert.match(apiKeyOnly.logs.join("\n"), /gpt-6\.2-astra: no-subscription/);
	assert.match(apiKeyOnly.logs.join("\n"), /gpt-6\.2-sol: no-subscription/);

	// Older pi / test stub without isUsingOAuth: skip openai safely, keep Anthropic and CommandCode routing
	const noApi = await run({
		jobs: [{ role: "backend", hard: true }, { role: "backend" }, { role: "frontend" }, { role: "explore" }, { role: "devops" }],
		registry: registryFor(WITH_OPENAI, { noOAuthApi: true }),
	});
	assert.deepEqual(noApi.spawned.map((s) => s.model), [OPUS, SONNET, SONNET, DEEPSEEK, SONNET]);
	assert.match(noApi.logs.join("\n"), /gpt-6\.1-terra: no-subscription/);
});

test("T14b (share-env R5.4): the shipped table's official openai-codex refs run only with a subscription (OAuth) login, never an API key alone", async () => {
	const shippedTable = path.join(tmpDir("xg-role-table-shipped-"), "role-model-table.json");
	fs.writeFileSync(shippedTable, fs.readFileSync(new URL("config/role-model-table.json", REPO), "utf8"));
	const providers = ["anthropic", "openai-codex", "commandcode"];
	const keyOnly = await run({
		jobs: [{ role: "backend", hard: true }],
		tablePath: shippedTable,
		registry: registryFor(providers, { extraKnown: ["openai-codex"], oauth: ["anthropic", "commandcode"] }),
	});
	assert.deepEqual(keyOnly.spawned.map((s) => s.model), [CURRENT_SONNET]);
	assert.match(keyOnly.logs.join("\n"), /gpt-6\.2-sol: no-subscription/);

	const oauth = await run({
		jobs: [{ role: "backend", hard: true }],
		tablePath: shippedTable,
		registry: registryFor(providers, { extraKnown: ["openai-codex"] }),
	});
	assert.deepEqual(oauth.spawned.map((s) => s.model), ["openai-codex/gpt-6.2-sol"]);
});


test("T16: Jev difficulty routing does not overwrite table-fixed effort, while explicit thinking and jev roles still apply", async () => {
	const mockLow = async () => ({
		thinking: "low",
		tier: "mechanical",
		confidence: 0.9,
		risky: false,
		tierProbs: { mechanical: 0.9, ordinary: 0.1, hard: 0 },
		hardReported: true,
		log: "jev: mock -> low",
	});
	const { spawned } = await run({
		providers: WITH_OPENAI,
		difficulty: mockLow,
		jobs: [
			{ role: "planner" },
			{ role: "security-reviewer" },
			{ role: "reviewer", impl_model: SONNET },
			{ role: "reviewer", impl_model: SONNET, thinking: "medium" },
			// verifier (reviewer_model given): OpenAI implementation + Google reviewer -> the third company, Opus
			{ role: "reviewer", impl_model: ASTRA, reviewer_model: "agy/gemini-4-neon-xhigh" },
			// verifier without impl_model: the table cannot route it, so the config mapping runs, and Jev still does not lower it
			{ role: "reviewer", reviewer_model: OPUS },
			{ role: "planner", thinking: "low" },
			{ role: "backend", hard: true },
		],
	});
	assert.deepEqual(spawned, [
		{ model: SONNET, thinking: "xhigh" },
		{ model: FABLE, thinking: "xhigh" },
		{ model: ASTRA, thinking: "xhigh" },
		{ model: ASTRA, thinking: "medium" },
		{ model: OPUS, thinking: "xhigh" },
		{ model: CURRENT_OPUS, thinking: "xhigh" },
		{ model: SONNET, thinking: "low" },
		{ model: ASTRA, thinking: "low" },
	]);
});

/** A Jev answer with the level `thinking`; `calls` collects the texts it was asked about. */
const jevSays = (thinking, { risky = false, calls = [] } = {}) => async (text) => {
	calls.push(text);
	const hard = thinking === "max" ? 0.9 : 0;
	return { thinking, tier: hard ? "hard" : "mechanical", confidence: 0.9, risky, tierProbs: { mechanical: 1 - hard, ordinary: 0, hard }, hardReported: true, log: `jev: mock -> ${thinking}` };
};

test("T16c: a level in the role config is a ceiling: Jev lowers it, never raises it, and is not asked when there is nothing to lower", async () => {
	const jobs = [{ role: "explore" }, { role: "qa" }];
	for (const [level, thinking] of [["low", ["low", "low"]], ["medium", ["medium", "low"]], ["max", ["high", "low"]]]) {
		const calls = [];
		const { spawned } = await run({ providers: WITH_OPENAI, difficulty: jevSays(level, { calls }), jobs });
		assert.deepEqual(spawned.map((s) => s.thinking), thinking, `explore is configured high and qa low; Jev says ${level}`);
		assert.equal(calls.length, 1, "qa is at low already");
	}
	const { thinking: _unset, ...backend } = JSON.parse(SHIPPED_CONFIG).agents.backend;
	const free = await run({ providers: WITH_OPENAI, difficulty: jevSays("low"), config: JSON.stringify({ agents: { backend } }), jobs: [{ role: "backend" }] });
	assert.equal(free.spawned[0].thinking, "low", "a role with no configured level takes Jev's");
	// A task in its own worktree runs from a copy of its item, which must carry the ceiling.
	const repo = path.join(tmp, "ceiling-repo");
	fs.mkdirSync(repo);
	fs.writeFileSync(path.join(repo, "a.txt"), "x\n");
	for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "a"]]) execFileSync("git", args, { cwd: repo });
	const inTree = await run({ providers: WITH_OPENAI, difficulty: jevSays("max"), config: JSON.stringify({ agents: { backend: { ...backend, thinking: "medium" } } }), jobs: [{ role: "backend" }, { role: "backend", worktree: true, cwd: repo }] });
	assert.deepEqual(inTree.spawned.map((s) => s.thinking), ["medium", "medium"], "with and without a worktree");
});

test("T16d: a config that names Opus: hard work runs at high, risky work at the configured xhigh; planner keeps its level", async () => {
	const agents = Object.fromEntries(["backend", "planner"].map((r) => [r, { model: OPUS, thinking: "xhigh", fallback: [SONNET] }]));
	const levels = async (difficulty) => (await run({ providers: WITH_OPENAI, difficulty, config: JSON.stringify({ agents }), jobs: [{ role: "backend" }, { role: "planner" }] })).spawned;
	assert.deepEqual(await levels(jevSays("max")), [{ model: OPUS, thinking: "high" }, { model: OPUS, thinking: "xhigh" }]);
	assert.deepEqual(await levels(jevSays("max", { risky: true })), [{ model: OPUS, thinking: "xhigh" }, { model: OPUS, thinking: "xhigh" }]);
	assert.deepEqual(await levels(jevSays("medium")), [{ model: OPUS, thinking: "medium" }, { model: OPUS, thinking: "xhigh" }]);
	assert.deepEqual(await levels(async () => null), [{ model: OPUS, thinking: "xhigh" }, { model: OPUS, thinking: "xhigh" }], "no answer from Jev leaves the configured level");
	const sonnet = await run({ providers: WITH_OPENAI, difficulty: jevSays("max"), config: JSON.stringify({ agents: { backend: { model: SONNET, thinking: "xhigh" } } }), jobs: [{ role: "backend" }] });
	assert.deepEqual(sonnet.spawned, [{ model: SONNET, thinking: "xhigh" }], "only Opus has the lower level for hard work");
});

test("T16b: a reviewer whose first model is agy (Gemini) and fails moves to Opus at xhigh, not at the Gemini cap (high)", async () => {
	const mockLow = async () => ({ thinking: "low", tier: "mechanical", confidence: 0.9, risky: false, tierProbs: { mechanical: 0.9, ordinary: 0.1, hard: 0 }, hardReported: true, log: "jev: mock -> low" });
	fs.writeFileSync(agyFailFlag, "fail\n");
	try {
		const { spawned, agySpawned } = await run({ providers: WITH_OPENAI, difficulty: mockLow, jobs: [{ role: "reviewer", impl_model: ASTRA, waitPiSpawn: true }] });
		assert.deepEqual(agySpawned.map((s) => s.model), ["gemini-4-neon-xhigh"], "the OpenAI implementation's reviewer starts on agy Neon");
		assert.deepEqual(spawned, [{ model: OPUS, thinking: "xhigh" }], "after agy fails, Opus runs at the fixed reviewer effort");
	} finally {
		fs.rmSync(agyFailFlag, { force: true });
	}
});

test("T17: capThinking caps thinking: max to xhigh on OpenAI table models (Astra and Sol)", async () => {
	const { spawned } = await run({
		providers: NO_ANTHROPIC,
		jobs: [
			{ role: "backend", hard: true, thinking: "max" },
			{ role: "backend", thinking: "max" },
		],
	});
	assert.deepEqual(spawned, [
		{ model: ASTRA, thinking: "xhigh" },
		{ model: SOL, thinking: "xhigh" },
	]);
});

test("T18: unknown gpt-6.2 catalog ids fall back via unknown-model and docs/role-model-table.md documents both OAuth and catalog prerequisites", async () => {
	const builtinOnly = await run({
		jobs: [{ role: "backend", hard: true }, { role: "backend" }],
		registry: registryFor(NO_ANTHROPIC, {
			find: (provider, id) => (provider === "openai" && id.startsWith("gpt-6.2-") ? undefined : { provider, id }),
		}),
	});
	assert.deepEqual(builtinOnly.spawned.map((s) => s.model), [CURRENT_OPUS, CURRENT_OPUS]);
	assert.match(builtinOnly.logs.join("\n"), /gpt-6\.2-astra: unknown-model/);
	assert.match(builtinOnly.logs.join("\n"), /gpt-6\.2-sol: unknown-model/);

	const doc = fs.readFileSync(new URL("docs/role-model-table.md", REPO), "utf8");
	assert.match(doc, /isUsingOAuth/);
	assert.match(doc, /no-subscription/);
	assert.match(doc, /unknown-model/);
});

// ---------------------------------------------------------------- route log destination (2026-12-06 user report)

/** Runs fn with XIEGENT_ROUTE_LOG_FILE and XIEGENT_ROUTE_LOG set, restoring both, and returns what reached stderr. */
async function withRouteLogEnv(file, off, fn) {
	const prevFile = process.env.XIEGENT_ROUTE_LOG_FILE;
	const prevOff = process.env.XIEGENT_ROUTE_LOG;
	process.env.XIEGENT_ROUTE_LOG_FILE = file;
	if (off === undefined) delete process.env.XIEGENT_ROUTE_LOG;
	else process.env.XIEGENT_ROUTE_LOG = off;
	const realError = console.error;
	const realWrite = process.stderr.write;
	const stderr = [];
	console.error = (...a) => void stderr.push(a.join(" "));
	process.stderr.write = function (chunk, ...rest) {
		stderr.push(String(chunk));
		return realWrite.call(this, chunk, ...rest);
	};
	try {
		await fn();
	} finally {
		console.error = realError;
		process.stderr.write = realWrite;
		if (prevFile === undefined) delete process.env.XIEGENT_ROUTE_LOG_FILE;
		else process.env.XIEGENT_ROUTE_LOG_FILE = prevFile;
		if (prevOff === undefined) delete process.env.XIEGENT_ROUTE_LOG;
		else process.env.XIEGENT_ROUTE_LOG = prevOff;
	}
	return stderr;
}

test("the route log goes to a file, never to stderr (the TUI painted it red over the footer)", async () => {
	const file = path.join(tmpDir("xg-route-log-file-"), "route-log.jsonl");
	const stderr = await withRouteLogEnv(file, undefined, () =>
		run({ jobs: [{ role: "backend", hard: true }], providers: NO_ANTHROPIC, defaultLog: true }),
	);
	const routeOnStderr = stderr.filter((s) => /backend \(hard\)|skipped |^account /m.test(s));
	assert.deepEqual(routeOnStderr, [], "no route line reaches stderr");
	const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
	assert.match(lines.map((l) => l.line).join("\n"), /backend \(hard\): openai\/gpt-6\.2-astra/);
	for (const l of lines) assert.match(l.t, /^\d{4}-\d{2}-\d{2}T/);
});

test("account rotation: four children over three accounts log four account lines, the fourth repeating the first", async () => {
	// The account rotation design wants one line per spread; a session-wide dedupe once dropped the fourth. The account hooks (extensions/xiegent-task/account-hooks.ts) are a fixed-order stand-in for the
	// private overlay's: the first spread starts on `anthropic`, every next one a step later.
	const accounts = ["anthropic-2", "anthropic-3"];
	let turn = 0;
	globalThis[Symbol.for("xiegent.task.accountHooks.v1")] = {
		readAccounts: () => new Map(accounts.map((a) => [a, "anthropic"])),
		accountsOf: (base) => (base === "anthropic" ? ["anthropic", ...accounts] : [base]),
		spreadChain(spec, o) {
			let start;
			const variants = (ref) => {
				const id = ref.slice(ref.indexOf("/") + 1);
				const list = ref.startsWith("anthropic/") ? ["anthropic", ...accounts].filter((a) => o.usable(`${a}/${id}`)) : [];
				if (list.length < 2) return [ref];
				if (start === undefined) {
					start = turn++ % list.length;
					o.note?.(`account ${ref}: ${list[start]} (${start + 1}/${list.length}, new)`);
				}
				return [...list.slice(start), ...list.slice(0, start)].map((a) => `${a}/${id}`);
			};
			const chain = [...new Set([spec.model, ...(spec.fallback ?? [])].filter(Boolean).flatMap(variants))];
			return { model: chain[0], fallback: chain.slice(1) };
		},
	};
	try {
		const { spawned, logs } = await run({
			jobs: [1, 2, 3, 4].map(() => ({ role: "backend" })),
			registry: registryFor([...WITH_OPENAI, ...accounts], { extraKnown: accounts }),
		});
		const accountLines = logs.filter((l) => l.startsWith("account "));
		assert.equal(accountLines.length, 4, accountLines.join("\n"));
		for (const l of accountLines) assert.match(l, /^account anthropic\/claude-sonnet-5-5: anthropic(-[23])? \([123]\/3, new\)$/);
		assert.equal(accountLines[3], accountLines[0], "the rotation came round");
		assert.equal(new Set(spawned.slice(0, 3).map((s) => s.model)).size, 3, "three children on three accounts");
	} finally {
		delete globalThis[Symbol.for("xiegent.task.accountHooks.v1")];
	}
});

test("account skip reason: a candidate whose every subscription account is unusable names each account's reason; one usable account runs it", async () => {
	// A route log once showed a candidate skipped as plain `unknown-model`, which hid the account check that failed.
	// Fixture: the bare `openai` provider is unknown to pi, openai-3 has no login, openai-4 lacks the model, and
	// openai-5 has an API key rather than a subscription.
	const KEY = Symbol.for("xiegent.task.accountHooks.v1");
	const accounts = ["openai-3", "openai-4", "openai-5"];
	const registry = (fourUsable) => ({
		find: (provider, id) =>
			id && ["anthropic", "commandcode", "openai-3", "openai-5", ...(fourUsable ? ["openai-4"] : [])].includes(provider) ? { provider, id } : undefined,
		hasConfiguredAuth: (m) => m.provider !== "openai-3",
		isUsingOAuth: (m) => m.provider !== "openai-5",
	});
	globalThis[KEY] = {
		readAccounts: () => new Map(accounts.map((a) => [a, "openai"])),
		accountsOf: (base) => (base === "openai" ? ["openai", ...accounts] : [base]),
		// The private overlay moves each ref onto a usable account (index.ts followLead passes `move`); no rotation here.
		spreadChain: (spec, o) => ({ model: o.move(spec.model), fallback: (spec.fallback ?? []).map((m) => o.move(m)) }),
	};
	try {
		const none = await run({ jobs: [{ role: "backend", hard: true }], registry: registry(false) });
		assert.deepEqual(none.spawned.map((s) => s.model), [OPUS], "the assignment is unchanged: Astra is skipped, Max Opus runs");
		assert.match(
			none.logs.join("\n"),
			/skipped gpt-6\.2-astra: unknown-model \(no usable account: openai unknown-model, openai-3 no-login, openai-4 unknown-model, openai-5 no-subscription\)/,
		);

		const four = await run({ jobs: [{ role: "backend", hard: true }], registry: registry(true) });
		assert.match(four.logs.join("\n"), /^role-model backend \(hard\): openai\/gpt-6\.2-astra$/m, "the table check passes Astra on its usable account");
		assert.deepEqual(four.spawned.map((s) => s.model), ["openai-4/gpt-6.2-astra"], `the one usable account runs Astra\n${four.logs.join("\n")}`);
	} finally {
		delete globalThis[KEY];
	}
});

test("account skip reason: a company registered with one OAuth account that is not its base still runs Astra on it (2026-12-07 codex review skipped)", async () => {
	// accountsOf names only openai-codex-3 (no base entry): a one-item list once skipped the account check, and the bare
	// `openai` provider, unknown to pi, made Astra `unknown-model` although the account was usable.
	const KEY = Symbol.for("xiegent.task.accountHooks.v1");
	const registry = (oauth) => ({
		find: (provider, id) => (id && ["anthropic", "commandcode", "openai-codex-3"].includes(provider) ? { provider, id } : undefined),
		hasConfiguredAuth: () => true,
		isUsingOAuth: () => oauth,
	});
	globalThis[KEY] = {
		readAccounts: () => new Map([["openai-codex-3", "openai"]]),
		accountsOf: (base) => (base === "openai" ? ["openai-codex-3"] : [base]),
		spreadChain: (spec, o) => ({ model: o.move(spec.model), fallback: (spec.fallback ?? []).map((m) => o.move(m)) }),
	};
	try {
		const ok = await run({ jobs: [{ role: "backend", hard: true }], registry: registry(true) });
		assert.deepEqual(ok.spawned.map((s) => s.model), ["openai-codex-3/gpt-6.2-astra"], ok.logs.join("\n"));
		const keyOnly = await run({ jobs: [{ role: "backend", hard: true }], registry: registry(false) });
		assert.deepEqual(keyOnly.spawned.map((s) => s.model), [OPUS], "an API key account stays out");
		assert.match(keyOnly.logs.join("\n"), /skipped gpt-6\.2-astra: unknown-model \(no usable account: openai-codex-3 no-subscription\)/);
	} finally {
		delete globalThis[KEY];
	}
});

test("XIEGENT_ROUTE_LOG=0 writes no route log file and nothing to stderr", async () => {
	const file = path.join(tmpDir("xg-route-log-off-"), "route-log.jsonl");
	const stderr = await withRouteLogEnv(file, "0", () =>
		run({ jobs: [{ role: "backend", hard: true }], providers: NO_ANTHROPIC, defaultLog: true }),
	);
	assert.equal(fs.existsSync(file), false);
	assert.deepEqual(stderr.filter((s) => /backend \(hard\)/.test(s)), []);
});
