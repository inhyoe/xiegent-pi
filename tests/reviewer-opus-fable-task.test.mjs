// 2026-12-11 owner decision (2026-12-11-role-mapping-design.md): a reviewer or verifier is Opus, Neon or Astra, nothing else;
// the reviewer rotates 2:2:1 across independent candidates and thinking is Jev clamped to high..xhigh.
// Drives the real extension factory with the REAL repository table (config/role-model-table.json, a copy in the test's package
// root) and the owner's partial table (the OpenAI pi names only, merged over it: unit A). Fake children log `--model`; one ends
// with a 429 when a plan file says so. The mode, the shipped config path and the log sink are arguments, not environment variables.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { tmpDir, tmpHome } from "./tmp.mjs";
import { usageJson, usageStart, USAGE_END } from "./fake-agy-usage.mjs";

process.env.XIEGENT_DIFFICULTY = "off";
process.env.XIEGENT_BRIEF_GUARD = "off";
tmpHome("xg-reviewer-of-home-");

const tmp = tmpDir("xg-reviewer-of-");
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
const readLog = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const spawns = () => readLog(spawnLog);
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
		'const plan = (process.env.XG_PLAN && fs.existsSync(process.env.XG_PLAN) ? JSON.parse(fs.readFileSync(process.env.XG_PLAN, "utf8")) : {})[at("--model")] ?? {};',
		'const message = plan.error ? { role: "assistant", content: [], stopReason: "error", errorMessage: plan.error, provider: "p", model: "m", usage: { input: 1, output: 1 } } : { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"",
	].join("\n"),
);
const agyLog = path.join(tmp, "agy-spawns.log");
const fakeAgy = path.join(tmp, "fake-agy.mjs");
fs.writeFileSync(
	fakeAgy,
	[
		'import fs from "node:fs";',
		usageStart(path.join(tmp, "usage.json")),
		"const argv = process.argv;",
		"const at = (flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1]; };",
		`fs.appendFileSync(${JSON.stringify(agyLog)}, JSON.stringify({ model: at("--model") }) + "\\n");`,
		'process.stdout.write(JSON.stringify({ event: "init", conversation_id: "c1", init: { cwd: process.cwd(), tools: ["view_file"], permission_mode: "request-review" } }) + "\\n");',
		'process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "PASS\\nfake agy ok", duration_seconds: 1, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }) + "\\n");',
		USAGE_END,
		"",
	].join("\n"),
);
const planFile = path.join(tmp, "plan.json");
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
let repoSeq = 0;
const makeRepo = () => {
	const dir = path.join(tmp, `repo-${++repoSeq}`);
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q");
	git(dir, "commit", "--allow-empty", "-q", "-m", "base");
	return dir;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 20000, what = "condition") => {
	for (const end = Date.now() + ms; ; ) {
		if (await cond()) return;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
};

const REPO = new URL("..", import.meta.url);
const SHIPPED_CONFIG = fs.readFileSync(new URL("config/xiegent-task.json", REPO), "utf8");
const SHIPPED_TABLE = fs.readFileSync(new URL("config/role-model-table.json", REPO), "utf8");
/** What the owner's overlay keeps of the table: the OpenAI pi names. Merged over the shipped table (unit A). */
const OWNER_TABLE = JSON.stringify({
	models: {
		"gpt-6.3-astra": { pi: { ref: "openai/gpt-6.3-astra", canEdit: true } },
		"gpt-6.2-sol": { pi: { ref: "openai/gpt-6.2-sol", canEdit: true } },
		"gpt-6.1-terra": { pi: { ref: "openai/gpt-6.1-terra", canEdit: true } },
	},
});

const OPUS = "anthropic/claude-opus-5-6";
const SONNET = "anthropic/claude-sonnet-5-6";
const ASTRA = "openai/gpt-6.3-astra";
const NEON = "google-ai-ultra/gemini-4-neon";
const LIMIT = "429 usage_limit_reached: usage limit";

const registryFor = (providers) => ({
	find: (provider, id) => (["anthropic", "google-ai-ultra", "openai", "commandcode"].includes(provider) && id ? { provider, id } : undefined),
	hasConfiguredAuth: (model) => providers.includes(model.provider),
	isUsingOAuth: (model) => providers.includes(model.provider),
});
const ALL = ["anthropic", "google-ai-ultra", "openai", "commandcode"];
const NO_REVIEWER_PROVIDERS = ["commandcode"];
const NO_OPENAI = ["anthropic", "google-ai-ultra", "commandcode"];

let seq = 0;
/**
 * Runs the jobs `{ impl_model, reviewer_model?, resume?, expect?, beforeJob? }` as reviewer tasks in a fresh extension copy.
 * `plan` maps a model to `{ error }`: that child ends with the error. A job the call refuses puts its message in `errors`.
 */
async function run({ jobs, plan = {}, providers = ALL, sessionId, turn = 0, ownerTable = OWNER_TABLE }) {
	fs.writeFileSync(planFile, JSON.stringify(plan));
	process.env.XG_PLAN = planFile;
	const cwd = makeRepo();
	const root = path.join(tmp, `root-${++seq}`);
	fs.cpSync(new URL("extensions/", REPO), path.join(root, "extensions"), { recursive: true });
	fs.cpSync(path.join(tmp, "node_modules"), path.join(root, "node_modules"), { recursive: true });
	fs.mkdirSync(path.join(root, "config"), { recursive: true });
	fs.writeFileSync(path.join(root, "config", "xiegent-task.json"), SHIPPED_CONFIG);
	fs.writeFileSync(path.join(root, "config", "role-model-table.json"), SHIPPED_TABLE);
	const agentDir = path.join(tmp, `agent-${seq}`);
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), SHIPPED_CONFIG);
	if (ownerTable !== null) fs.writeFileSync(path.join(agentDir, "role-model-table.json"), ownerTable);

	const prev = { agentDir: process.env.PI_CODING_AGENT_DIR, argv1: process.argv[1], agy: process.env.XIEGENT_AGY_BIN, resume: process.env.XIEGENT_TASK_RESUME };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.XIEGENT_AGY_BIN = fakeAgy;
	if (sessionId) process.env.XIEGENT_TASK_RESUME = "on";
	process.argv[1] = fakeChild;
	const logs = [];
	const errors = [];
	try {
		globalThis[Symbol.for("xiegent.reviewerTurn.v1")] = { next: turn };
		const { default: factory } = await import(pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href);
		const handlers = {};
		const tools = {};
		factory(
			{ on: (e, h) => ((handlers[e] ??= []).push(h), () => {}), registerTool: (t) => (tools[t.name] = t), registerCommand: () => {}, registerMessageRenderer: () => {}, sendMessage: async () => {} },
			{ autoReview: false, roleRouting: { env: {}, shippedConfigPath: path.join(root, "config", "xiegent-task.json"), log: (l) => logs.push(l) } },
		);
		const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd, modelRegistry: registryFor(providers), ...(sessionId ? { sessionManager: { getSessionId: () => sessionId } } : {}) };
		await Promise.all((handlers.session_start ?? []).map((h) => h({ reason: "startup" }, ctx)));
		const before = spawns().length;
		const beforeAgy = readLog(agyLog).length;
		let expected = 0;
		for (const job of jobs) {
			if (job.beforeJob) await job.beforeJob();
			try {
				await tools.task.execute(
					"call",
					{
						description: "review work",
						prompt: "look",
						subagent_type: "reviewer",
						impl_model: job.impl_model,
						...(job.reviewer_model !== undefined ? { reviewer_model: job.reviewer_model } : {}),
						...(job.resume !== undefined ? { resume: job.resume } : {}),
						single_reason: "one prompt check of one task; nothing to split",
					},
					undefined,
					undefined,
					ctx,
				);
			} catch (e) {
				errors.push(e instanceof Error ? e.message : String(e));
				continue;
			}
			expected += job.expect ?? 1;
			await until(() => spawns().length + readLog(agyLog).length >= before + beforeAgy + expected, 20000, `${expected} spawn(s)`);
			await sleep(job.settleMs ?? 700); // a stop must stay a stop: no extra spawn may show up after the expected ones
		}
		await Promise.all((handlers.session_shutdown ?? []).map((h) => h({ reason: "quit" }, ctx)));
		return { spawned: spawns().slice(before).map((s) => s.model), agySpawned: readLog(agyLog).slice(beforeAgy), logs, errors };
	} finally {
		if (prev.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev.agentDir;
		if (prev.agy === undefined) delete process.env.XIEGENT_AGY_BIN;
		else process.env.XIEGENT_AGY_BIN = prev.agy;
		if (prev.resume === undefined) delete process.env.XIEGENT_TASK_RESUME;
		else process.env.XIEGENT_TASK_RESUME = prev.resume;
		process.argv[1] = prev.argv1;
		await sleep(300);
	}
}

/** `run` while the Gemini group of agy is low, so Neon's agy twin is skipped by its /usage check. */
const runGeminiLow = async (args) => {
	const usage = path.join(tmp, "usage.json");
	fs.writeFileSync(usage, usageJson([0.1, 0.9]));
	try {
		return await run(args);
	} finally {
		fs.rmSync(usage);
	}
};
const AGY_NEON = [{ model: "gemini-4-neon-xhigh" }];

// ---------------------------------------------------------------- criteria 1-3: the reviewer

test("BT1: a Sonnet implementation starts on Astra (turn 0); Astra at its limit hands over to Neon, then agy Neon, then low-independence Opus", async () => {
	const plain = await run({ jobs: [{ impl_model: SONNET }] });
	assert.deepEqual(plain.spawned, [ASTRA]);
	const limited = await run({ jobs: [{ impl_model: SONNET, expect: 2 }], plan: { [ASTRA]: { error: LIMIT } } });
	assert.deepEqual(limited.spawned, [ASTRA, NEON]);
	const plan = { [NEON]: { error: LIMIT }, [ASTRA]: { error: LIMIT } };
	const agy = await run({ jobs: [{ impl_model: SONNET, expect: 3 }], plan });
	assert.deepEqual([agy.spawned, agy.agySpawned], [[ASTRA, NEON], AGY_NEON]);
	const bothIndepLimited = await runGeminiLow({ jobs: [{ impl_model: SONNET, expect: 3 }], plan });
	assert.deepEqual([bothIndepLimited.spawned, bothIndepLimited.agySpawned], [[ASTRA, NEON, OPUS], []]);
});

test("BT2: an Opus implementation is reviewed by Astra then Neon, and both at their limit leave only agy Neon", async () => {
	const plain = await run({ jobs: [{ impl_model: OPUS }] });
	assert.deepEqual(plain.spawned, [ASTRA]);
	const scene = (expect) => ({ jobs: [{ impl_model: OPUS, expect }], plan: { [NEON]: { error: LIMIT }, [ASTRA]: { error: LIMIT } } });
	const agy = await run(scene(3));
	assert.deepEqual([agy.spawned, agy.agySpawned], [[ASTRA, NEON], AGY_NEON]);
	const limited = await runGeminiLow(scene(2));
	assert.deepEqual(limited.spawned, [ASTRA, NEON], "no Opus itself, Sonnet, Fable or DeepSeek takes over");
	assert.deepEqual(limited.agySpawned, []);
});

test("BT3: an Astra or Neon implementation is reviewed by Opus (turn 0), then the other independent company on a usage limit", async () => {
	for (const [impl, second] of [[ASTRA, NEON], [NEON, ASTRA]]) {
		const plain = await run({ jobs: [{ impl_model: impl }] });
		assert.deepEqual(plain.spawned, [OPUS], impl);
		assert.deepEqual(plain.agySpawned, [], impl);
		const limited = await run({ jobs: [{ impl_model: impl, expect: 2 }], plan: { [OPUS]: { error: LIMIT } } });
		assert.deepEqual(limited.spawned, [OPUS, second], impl);
	}
});

// ---------------------------------------------------------------- criterion 4: no other reviewer, an error instead

test("BT4: Opus, Neon and Astra all unusable is a NO_REVIEWER error, with no Sonnet, agy, Fable or DeepSeek child started", async () => {
	for (const impl of [SONNET, OPUS, ASTRA, NEON]) {
		const r = await run({ jobs: [{ impl_model: impl }], providers: NO_REVIEWER_PROVIDERS });
		assert.equal(r.errors.length, 1, impl);
		assert.match(r.errors[0], /^No usable reviewer for implementation model/, impl);
		assert.deepEqual(r.spawned, [], impl);
		assert.deepEqual(r.agySpawned, [], impl);
	}
});

test("BT4b: all three reviewer models ending on a usage limit, with agy Neon low too, stop the review there: three children, none of another model", async () => {
	const r = await runGeminiLow({ jobs: [{ impl_model: SONNET, expect: 3 }], plan: { [NEON]: { error: LIMIT }, [ASTRA]: { error: LIMIT }, [OPUS]: { error: LIMIT } } });
	assert.deepEqual(r.spawned, [ASTRA, NEON, OPUS]);
	assert.deepEqual(r.agySpawned, []);
});

// ---------------------------------------------------------------- criterion 5: the verifier through the lead's call

test("BT5: a lead's reviewer_model call picks the third company from Opus, Neon and Astra, never the reviewer or the implementation", async () => {
	assert.deepEqual((await run({ jobs: [{ impl_model: SONNET, reviewer_model: NEON }] })).spawned, [ASTRA]);
	assert.deepEqual((await run({ jobs: [{ impl_model: SONNET, reviewer_model: ASTRA }] })).spawned, [NEON]);
	assert.deepEqual((await run({ jobs: [{ impl_model: ASTRA, reviewer_model: OPUS }] })).spawned, [NEON]);
	assert.deepEqual((await run({ jobs: [{ impl_model: NEON, reviewer_model: OPUS }] })).spawned, [ASTRA]);
});

test("BT5b: an Opus implementation with a Neon reviewer and no Astra (shipped table alone) has no verifier: refused with NO_REVIEWER, not run on Sonnet", async () => {
	const r = await run({ jobs: [{ impl_model: OPUS, reviewer_model: NEON }], ownerTable: null });
	assert.equal(r.errors.length, 1);
	assert.match(r.errors[0], /^No usable reviewer for implementation model/);
	assert.deepEqual(r.spawned, [], "the silent configured-mapping stand-in (Opus, Sonnet fallback) does not start");
	assert.deepEqual(r.agySpawned, []);
	assert.equal(r.logs.some((l) => /role-model verifier/.test(l) && /no usable candidate/.test(l)), true, r.logs.join("\n"));
});

test("BT5c: a verifier request that cannot be routed for another reason (an implementation model the table does not know) keeps the mapping, as before", async () => {
	const r = await run({ jobs: [{ impl_model: "local/custom-model", reviewer_model: OPUS }] });
	assert.deepEqual(r.errors, []);
	assert.equal(r.spawned.length, 1);
	assert.ok(r.logs.some((l) => /role-model verifier/.test(l) && /is not in the table/.test(l)), r.logs.join("\n"));
});

// ---------------------------------------------------------------- resume

test("BT6: resuming a reviewer as a verifier that has no candidate ends in the clean NO_REVIEWER refusal, never a crash", async () => {
	const indexFile = path.join(process.env.HOME, ".xiegent", "task-sessions", "index.json");
	const sid = "revres-12345678";
	const key = `t1@${sid.slice(0, 8)}`;
	const waitIndex = () => until(() => fs.existsSync(indexFile) && Boolean(JSON.parse(fs.readFileSync(indexFile, "utf8"))[key]), 10000, `index ${key}`);
	const r = await run({
		sessionId: sid,
		providers: NO_OPENAI,
		jobs: [
			{ impl_model: SONNET, settleMs: 350 },
			{ impl_model: OPUS, reviewer_model: NEON, resume: "t1", beforeJob: waitIndex },
			{ impl_model: SONNET, reviewer_model: NEON, resume: "t1", beforeJob: waitIndex, settleMs: 300 },
		],
	});
	assert.equal(r.errors.length, 1, JSON.stringify(r.errors));
	assert.match(r.errors[0], /^No usable reviewer for implementation model/);
	assert.doesNotMatch(r.errors[0], /TypeError|Cannot read/);
	// the first job ran on Neon; the refused resume started nothing; the resume that has a verifier candidate (Opus) went on
	assert.equal(r.spawned[0], NEON);
	assert.equal(r.spawned.length, 2, JSON.stringify(r.spawned));
});
