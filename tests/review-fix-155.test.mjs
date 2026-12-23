// Regression tests for PR #155 review findings 1..7 (verified in _review/verify.md).
// No real model, agent, or paid resource is called: fake children and fake registries only.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import { tmpDir, tmpHome } from "./tmp.mjs";
import { usageJson, usageStart, USAGE_END } from "./fake-agy-usage.mjs";
import { nextOnLimit, tableRoleModels } from "../extensions/xiegent-task/role-routing.ts";
import * as retryMod from "../extensions/xiegent-task/retry.ts";
import { createRetrier } from "../extensions/xiegent-task/retry.ts";
import { runAgyChild } from "../extensions/xiegent-task/agy-child.ts";

process.env.XIEGENT_DIFFICULTY = "off";
tmpHome("xg-rf155-home-");

const tmp = tmpDir("xg-rf155-");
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

const REPO = new URL("..", import.meta.url);
/** The shipped table names no pi model for OpenAI (an owner's ~/.pi/agent/role-model-table.json can): these tests route them as `openai/<id>`. */
const withOpenaiRefs = (t) => {
	for (const [id, m] of Object.entries(t.models)) if (m.company === "openai") m.pi = { ref: `openai/${id}`, canEdit: true };
	return t;
};
// The table before the 2026-12-09 owner decision (review = Opus or Fable): the company-pair behavior these tests are about.
const TABLE = withOpenaiRefs(JSON.parse(fs.readFileSync(new URL("tests/fixtures/role-model-table.before-opus-fable.json", REPO), "utf8")));
const TABLE_PATH = path.join(tmp, "role-model-table.json");
fs.writeFileSync(TABLE_PATH, JSON.stringify(TABLE));
const SHIPPED_CONFIG = fs.readFileSync(new URL("config/xiegent-task.json", REPO), "utf8");

const OPUS = "anthropic/claude-opus-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
// The shipped config/xiegent-task.json fallbacks name Sonnet 5.6; the test's own table still routes 5.5.
const CURRENT_SONNET = "anthropic/claude-sonnet-5-6";
const ASTRA = "openai/gpt-6.2-astra";
const SOL = "openai/gpt-6.2-sol";
const NEON = "agy/gemini-4-neon-xhigh";
const DEEPSEEK = "commandcode/deepseek/deepseek-v4.1-flash-fast";
const E429 = "429 Too Many Requests";

const spawnLog = path.join(tmp, "spawns.log");
const agyLog = path.join(tmp, "agy-spawns.log");
const planFile = path.join(tmp, "plan.json");
const fakePi = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	fakePi,
	[
		'import fs from "node:fs";',
		'import path from "node:path";',
		'import cp from "node:child_process";',
		"const argv = process.argv;",
		"const at = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };",
		'const model = at("--model");',
		'const sdir = at("--session-dir"); const sid = at("--session-id");',
		'if (sdir && sid) { fs.mkdirSync(sdir, { recursive: true }); fs.writeFileSync(sdir + "/" + sid + ".jsonl", "{}"); }',
		'fs.appendFileSync(process.env.XG_RF_SPAWN_LOG, JSON.stringify({ kind: "pi", model, cwd: process.cwd(), session: at("--session") ? "resumed" : "fresh" }) + "\\n");',
		'const plan = (process.env.XG_RF_PLAN && fs.existsSync(process.env.XG_RF_PLAN) ? JSON.parse(fs.readFileSync(process.env.XG_RF_PLAN, "utf8")) : {})[model] ?? {};',
		'if (plan.editApp) { const lines = Array.from({ length: 40 }, (_, i) => `export const v${i} = ${i};`).join("\\n") + "\\n"; fs.writeFileSync(path.join(process.cwd(), "app.ts"), lines); }',
		'if (plan.commit) cp.execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-q", "-m", "child"], { cwd: process.cwd() });',
		'const text = plan.text ?? "ok";',
		'const slash = (model ?? "").indexOf("/"); const prov = slash > 0 ? model.slice(0, slash) : "p"; const mid = slash > 0 ? model.slice(slash + 1) : "m";',
		'const message = plan.error ? { role: "assistant", content: [], stopReason: "error", errorMessage: plan.error, provider: prov, model: mid, usage: { input: 1, output: 1 } } : { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: prov, model: mid, usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
	].join("\n"),
);

const fakeAgy = path.join(tmp, "fake-agy.mjs");
fs.writeFileSync(
	fakeAgy,
	[
		'import fs from "node:fs";',
		usageStart(path.join(tmp, "usage.json")),
		"const argv = process.argv;",
		"const at = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };",
		'const model = "agy/" + at("--model");',
		// An agy child gets an allow-listed environment (design R2 ‘환경 경계’): the log and plan paths are literals.
		`fs.appendFileSync(${JSON.stringify(agyLog)}, JSON.stringify({ kind: "agy", model, cwd: process.cwd(), entries: fs.readdirSync(process.cwd()), argv: argv.slice(2) }) + "\\n");`,
		`const plan = (fs.existsSync(${JSON.stringify(planFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(planFile)}, "utf8")) : {})[model] ?? {};`,
		'const result = plan.error ? { status: "ERROR", error: plan.error, duration_seconds: 1, num_turns: 1 } : { status: "SUCCESS", response: plan.text ?? "ok", duration_seconds: 1, num_turns: 1 };',
		'process.stdout.write(JSON.stringify({ event: "result", result }) + "\\n");',
		USAGE_END,
	].join("\n"),
);
const usageFile = path.join(tmp, "usage.json");

const readSpawns = () =>
	fs.existsSync(spawnLog)
		? fs.readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
		: [];
const readAgySpawns = () =>
	fs.existsSync(agyLog)
		? fs.readFileSync(agyLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
		: [];

const git = (cwd, ...a) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});

let repoSeq = 0;
const makeRepo = () => {
	const dir = path.join(tmp, `repo-${++repoSeq}`);
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q");
	git(dir, "commit", "--allow-empty", "-q", "-m", "base");
	return dir;
};

let extSeq = 0;
async function makeExt({ providers = ["anthropic", "openai", "commandcode"], sessionId, config = SHIPPED_CONFIG, repo = true, autoReview = false, hasUI = false } = {}) {
	const cwd = repo ? makeRepo() : tmp;
	const root = path.join(tmp, `root-${++extSeq}`);
	fs.cpSync(new URL("extensions/", REPO), path.join(root, "extensions"), { recursive: true });
	fs.cpSync(path.join(tmp, "node_modules"), path.join(root, "node_modules"), { recursive: true });
	fs.mkdirSync(path.join(root, "config"), { recursive: true });
	fs.writeFileSync(path.join(root, "config", "xiegent-task.json"), SHIPPED_CONFIG);
	const agentDir = path.join(tmp, `agent-${extSeq}`);
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), config);

	const prev = {
		agentDir: process.env.PI_CODING_AGENT_DIR,
		argv1: process.argv[1],
		agyBin: process.env.XIEGENT_AGY_BIN,
		resume: process.env.XIEGENT_TASK_RESUME,
		autoRev: process.env.XIEGENT_AUTO_REVIEW,
		spawnLog: process.env.XG_RF_SPAWN_LOG,
		agyLog: process.env.XG_RF_AGY_LOG,
		plan: process.env.XG_RF_PLAN,
	};
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.XIEGENT_AGY_BIN = fakeAgy;
	process.env.XG_RF_SPAWN_LOG = spawnLog;
	process.env.XG_RF_AGY_LOG = agyLog;
	process.env.XG_RF_PLAN = planFile;
	if (sessionId) process.env.XIEGENT_TASK_RESUME = "on";
	if (autoReview) process.env.XIEGENT_AUTO_REVIEW = "on";
	delete globalThis[Symbol.for("xiegent.auto-review.v1")];
	process.argv[1] = fakePi;

	let activeProviders = [...providers];
	const registry = {
		find: (provider, id) => (["anthropic", "openai", "commandcode"].includes(provider) && id ? { provider, id } : undefined),
		hasConfiguredAuth: (m) => activeProviders.includes(m.provider),
		isUsingOAuth: (m) => activeProviders.includes(m.provider),
	};
	const { default: factory } = await import(pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href);
	const handlers = {};
	const tools = {};
	const logs = [];
	const notices = [];
	factory(
		{
			on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
			registerTool: (t) => (tools[t.name] = t),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: async (m) => notices.push(m),
		},
		{
			...(autoReview ? {} : { autoReview: false }),
			roleRouting: {
				env: {},
				tablePath: TABLE_PATH,
				shippedConfigPath: path.join(root, "config", "xiegent-task.json"),
				log: (l) => logs.push(l),
			},
		},
	);
	const ctx = {
		hasUI,
		mode: hasUI ? "tui" : "print",
		ui: { notify() {}, setWidget() {} },
		cwd,
		modelRegistry: registry,
		...(sessionId ? { sessionManager: { getSessionId: () => sessionId } } : {}),
	};
	await Promise.all((handlers.session_start ?? []).map((h) => h({ reason: "startup" }, ctx)));
	return {
		tools,
		ctx,
		logs,
		notices,
		cwd,
		setProviders: (next) => { activeProviders = [...next]; },
		setPlan: (plan) => fs.writeFileSync(planFile, JSON.stringify(plan)),
		cleanup: async () => {
			await Promise.all((handlers.session_shutdown ?? []).map((h) => h({ reason: "quit" }, ctx)));
			if (prev.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prev.agentDir;
			if (prev.agyBin === undefined) delete process.env.XIEGENT_AGY_BIN;
			else process.env.XIEGENT_AGY_BIN = prev.agyBin;
			if (prev.resume === undefined) delete process.env.XIEGENT_TASK_RESUME;
			else process.env.XIEGENT_TASK_RESUME = prev.resume;
			if (prev.autoRev === undefined) delete process.env.XIEGENT_AUTO_REVIEW;
			else process.env.XIEGENT_AUTO_REVIEW = prev.autoRev;
			if (prev.spawnLog === undefined) delete process.env.XG_RF_SPAWN_LOG;
			else process.env.XG_RF_SPAWN_LOG = prev.spawnLog;
			if (prev.agyLog === undefined) delete process.env.XG_RF_AGY_LOG;
			else process.env.XG_RF_AGY_LOG = prev.agyLog;
			if (prev.plan === undefined) delete process.env.XG_RF_PLAN;
			else process.env.XG_RF_PLAN = prev.plan;
			process.argv[1] = prev.argv1;
		},
	};
}

// ---------------------------------------------------------------- Finding 1: rests respected by routeRole & runWithRetry

test("RF1a: runWithRetry picks the next role-table candidate (not config fallback) when spec.model is already resting", async () => {
	const calls = [];
	const notes = [];
	const rests = new Map([[ASTRA, Date.now() + 60_000]]);
	const { runWithRetry } = createRetrier({
		runChild: async (spec, state) => {
			calls.push(spec.model);
			Object.assign(state, { status: "completed", output: "ok" });
			return state;
		},
		rests,
		maskModel: (x) => x,
		note: (l) => notes.push(l),
	});
	const spec = {
		model: ASTRA,
		fallback: [SONNET],
		tools: ["read", "edit", "bash"],
		prompt: "work",
		cwd: "/work",
		limitRoute: {
			role: "backend",
			candidates: [{ model: ASTRA, company: "openai" }, { model: OPUS, company: "anthropic" }],
			fallback: [{ model: SONNET, company: "anthropic" }],
		},
	};
	const state = { status: "queued", items: [], output: "", usage: { toolCalls: 0 }, failures: 0 };
	await runWithRetry(spec, state, 1, 0, undefined, () => {});
	assert.deepEqual(calls, [OPUS], "must start on the next table candidate Opus, not config fallback Sonnet");
	assert.equal(state.status, "completed");
});

// This pre-2026-12-11 fixture hands hard backend work from Astra to Max Opus, then agy Opus.
test("RF1b: 2nd mode A backend hard task after Astra 429 picks table next candidate Opus, not config fallback Sonnet", async () => {
	const ext = await makeExt();
	try {
		ext.setPlan({ [ASTRA]: { error: E429 } });
		const b0 = readSpawns().length;
		await ext.tools.task.execute("c1", { description: "b1", prompt: "t1", subagent_type: "backend", hard: true, single_reason: "single task for RF1b" }, undefined, undefined, ext.ctx);
		assert.deepEqual(readSpawns().slice(b0).map((s) => s.model), [ASTRA, OPUS]);

		const b1 = readSpawns().length;
		await ext.tools.task.execute("c2", { description: "b2", prompt: "t2", subagent_type: "backend", hard: true, single_reason: "single task for RF1b" }, undefined, undefined, ext.ctx);
		assert.deepEqual(readSpawns().slice(b1).map((s) => s.model), [OPUS], "2nd task must pick Opus from the role table while Astra rests");
		assert.match(ext.logs.join("\n"), /gpt-6\.2-astra: limit-rest/);
		assert.doesNotMatch(readSpawns().slice(b0).map((s) => s.model).join(","), /claude-sonnet/, "never the configured fallback Sonnet");
	} finally {
		await ext.cleanup();
	}
});

// ---------------------------------------------------------------- Finding 4: reviewer resume preserves paired model

test("RF4a: tableRoleModels keeps [] for company-pair by default and returns editable pair refs with includeCompanyPair", () => {
	assert.deepEqual(tableRoleModels(TABLE, "reviewer"), [], "default behavior preserved for existing R17");
	const pairModels = tableRoleModels(TABLE, "reviewer", { includeCompanyPair: true });
	assert.ok(pairModels.includes(ASTRA));
	assert.ok(pairModels.includes(SOL));
	assert.ok(pairModels.includes(OPUS));
	assert.ok(!pairModels.some((m) => m.startsWith("agy/")), "agy models stay excluded (not pi sessions)");
});

test("RF4b: resuming a mode A paired reviewer keeps its OpenAI model and logs 독립성 낮음 if auth is later lost", async () => {
	const ext = await makeExt({ sessionId: "rf4-sess" });
	try {
		ext.setPlan({});
		const b0 = readSpawns().length;
		const r1 = await ext.tools.task.execute("r1", {
			description: "review 1",
			prompt: "review patch",
			subagent_type: "reviewer",
			hard: true,
			impl_model: OPUS,
			single_reason: "single reviewer for RF4b",
		}, undefined, undefined, ext.ctx);
		assert.deepEqual(readSpawns().slice(b0).map((s) => ({ model: s.model, session: s.session })), [{ model: ASTRA, session: "fresh" }]);

		const keyMatch = JSON.stringify(r1).match(/t\d+@[A-Za-z0-9_-]+/);
		assert.ok(keyMatch, "resume key emitted in tool result");
		const key = keyMatch[0];

		const b1 = readSpawns().length;
		await ext.tools.task.execute("r2", {
			description: "review 2",
			prompt: "follow up",
			subagent_type: "reviewer",
			hard: true,
			impl_model: OPUS,
			resume: key,
			single_reason: "single reviewer resume for RF4b",
		}, undefined, undefined, ext.ctx);
		assert.deepEqual(readSpawns().slice(b1).map((s) => ({ model: s.model, session: s.session })), [{ model: ASTRA, session: "resumed" }], "paired reviewer model must stay Astra on resume");

		// Now lose OpenAI auth -> resume must fall back and log 독립성 낮음
		ext.setProviders(["anthropic", "commandcode"]);
		const b2 = readSpawns().length;
		await ext.tools.task.execute("r3", {
			description: "review 3",
			prompt: "follow up without openai",
			subagent_type: "reviewer",
			resume: key,
			single_reason: "single reviewer resume without auth for RF4b",
		}, undefined, undefined, ext.ctx);
		assert.deepEqual(readSpawns().slice(b2).map((s) => ({ model: s.model, session: s.session })), [{ model: OPUS, session: "resumed" }]);
		assert.match(ext.logs.join("\n"), /low independence/);
	} finally {
		await ext.cleanup();
	}
});

// ---------------------------------------------------------------- Finding 7: pre-commit fallback after table exhaustion

test("RF7a: nextOnLimit uses configured fallback before commit with reason/company change/독립성 낮음, never after commit", () => {
	// Before commit: single-candidate DeepSeek -> config fallback Sonnet (company changed)
	const fb = nextOnLimit({
		candidates: [{ model: DEEPSEEK, company: "deepseek" }],
		fallback: [{ model: SONNET, company: "anthropic" }],
		current: DEEPSEEK,
		committed: false,
		resting: () => false,
	});
	assert.equal(fb.ok, true);
	assert.equal(fb.model, SONNET);
	assert.match(fb.line, /fallback/i);
	assert.match(fb.line, /deepseek/);
	assert.match(fb.line, /anthropic/);

	// Once on fallback model and it also hits 429: never loop back to candidates
	const done = nextOnLimit({
		candidates: [{ model: DEEPSEEK, company: "deepseek" }],
		fallback: [{ model: SONNET, company: "anthropic" }],
		current: SONNET,
		committed: false,
		resting: () => false,
	});
	assert.equal(done.ok, false);
	assert.equal(done.reason, "all-limited");

	// After commit: never switch to configured fallback even if same or different company
	const afterCommit = nextOnLimit({
		candidates: [{ model: OPUS, company: "anthropic" }],
		fallback: [{ model: SONNET, company: "anthropic" }],
		current: OPUS,
		committed: true,
		resting: () => false,
	});
	assert.equal(afterCommit.ok, false);

	// Reviewer/verifier fallback matching implementation company flags 독립성 낮음
	const lowFb = nextOnLimit({
		candidates: [{ model: ASTRA, company: "openai" }],
		fallback: [{ model: SONNET, company: "anthropic", low: true }],
		current: ASTRA,
		committed: false,
		resting: () => false,
	});
	assert.equal(lowFb.ok, true);
	assert.equal(lowFb.low, true);
	assert.match(lowFb.line, /low independence/);
});

test("RF7b: single-candidate roles (planner hard without openai, explore without anthropic) fall back before commit (-> Sonnet), stop after commit, and stop if no fallback (frontend)", async () => {
	// 1. planner before commit -> Sonnet
	{
		const ext = await makeExt({ providers: ["anthropic", "commandcode"] });
		try {
			ext.setPlan({ [OPUS]: { error: E429 } });
			const b = readSpawns().length;
			await ext.tools.task.execute("p1", { description: "planner", prompt: "plan", subagent_type: "planner", hard: true, single_reason: "RF7b planner before commit" }, undefined, undefined, ext.ctx);
			assert.deepEqual(readSpawns().slice(b).map((s) => s.model), [OPUS, CURRENT_SONNET]);
			assert.match(ext.logs.join("\n"), /fallback/i);
		} finally {
			await ext.cleanup();
		}
	}
	// 2. explore before commit -> Sonnet with company change noted
	{
		const ext = await makeExt({ providers: ["openai", "commandcode"] });
		try {
			ext.setPlan({ [DEEPSEEK]: { error: E429 } });
			const b = readSpawns().length;
			await ext.tools.task.execute("e1", { description: "explore", prompt: "find", subagent_type: "explore", single_reason: "RF7b explore before commit" }, undefined, undefined, ext.ctx);
			assert.deepEqual(readSpawns().slice(b).map((s) => s.model), [DEEPSEEK, CURRENT_SONNET]);
			assert.match(ext.logs.join("\n"), /deepseek.*anthropic|company changed/i);
		} finally {
			await ext.cleanup();
		}
	}
	// 3. planner after commit -> stops (never uses config fallback after commit)
	{
		const ext = await makeExt({ providers: ["anthropic", "commandcode"] });
		try {
			ext.setPlan({ [OPUS]: { commit: true, error: E429 } });
			const b = readSpawns().length;
			await ext.tools.task.execute("p2", { description: "planner commit", prompt: "plan", subagent_type: "planner", hard: true, single_reason: "RF7b planner after commit" }, undefined, undefined, ext.ctx);
			assert.deepEqual(readSpawns().slice(b).map((s) => s.model), [OPUS]);
			assert.match(ext.logs.join("\n"), /already made a commit/);
		} finally {
			await ext.cleanup();
		}
	}
	// 4. frontend has no configured fallback -> stops on 429
	{
		const ext = await makeExt();
		try {
			ext.setPlan({ [SONNET]: { error: E429 } });
			const b = readSpawns().length;
			await ext.tools.task.execute("f1", { description: "frontend", prompt: "ui", subagent_type: "frontend", single_reason: "RF7b frontend no fallback" }, undefined, undefined, ext.ctx);
			assert.deepEqual(readSpawns().slice(b).map((s) => s.model), [SONNET]);
		} finally {
			await ext.cleanup();
		}
	}
});

// ---------------------------------------------------------------- Finding 2: agy 429 -> limit, rests, nextOnLimit, 독립성 낮음

test("RF2a: runAgyChild sets state.limit on 429 error and leaves it undefined on non-limit errors", async () => {
	const prevAgyBin = process.env.XIEGENT_AGY_BIN;
	const prevAgyLog = process.env.XG_RF_AGY_LOG;
	const prevPlan = process.env.XG_RF_PLAN;
	process.env.XIEGENT_AGY_BIN = fakeAgy;
	process.env.XG_RF_AGY_LOG = agyLog;
	process.env.XG_RF_PLAN = planFile;
	try {
		const spec = { label: "agy", target: "agent:reviewer", prompt: "check", systemPrompt: "", tools: ["read"], model: NEON, cwd: tmp, timeoutMs: 30_000 };
		fs.writeFileSync(planFile, JSON.stringify({ [NEON]: { error: E429 } }));
		const s429 = { label: "agy", target: "agent:reviewer", prompt: "check", cwd: tmp, status: "queued", items: [], output: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, toolCalls: 0, genMs: 0, dups: 0 }, failures: 0 };
		await runAgyChild(spec, s429, 1, undefined, () => {});
		assert.equal(s429.status, "error");
		assert.equal(s429.limit, "quota", "agy 429 result must set state.limit = quota");

		fs.writeFileSync(planFile, JSON.stringify({ [NEON]: { error: "internal failure" } }));
		const sErr = { label: "agy", target: "agent:reviewer", prompt: "check", cwd: tmp, status: "queued", items: [], output: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, toolCalls: 0, genMs: 0, dups: 0 }, failures: 0 };
		await runAgyChild(spec, sErr, 1, undefined, () => {});
		assert.equal(sErr.status, "error");
		assert.equal(sErr.limit, undefined, "non-limit agy error must not set state.limit");
	} finally {
		if (prevAgyBin === undefined) delete process.env.XIEGENT_AGY_BIN; else process.env.XIEGENT_AGY_BIN = prevAgyBin;
		if (prevAgyLog === undefined) delete process.env.XG_RF_AGY_LOG; else process.env.XG_RF_AGY_LOG = prevAgyLog;
		if (prevPlan === undefined) delete process.env.XG_RF_PLAN; else process.env.XG_RF_PLAN = prevPlan;
	}
});

test("RF2b: agy 429 as head or handover target rests Neon, runs nextOnLimit, and logs 독립성 낮음", async () => {
	// Case A: verifier Neon hits 429 -> falls to Opus with 독립성 낮음, and 2nd verifier skips resting Neon
	{
		const ext = await makeExt({ repo: false });
		try {
			ext.setPlan({ [NEON]: { error: E429 } });
			const p0 = readSpawns().length;
			const a0 = readAgySpawns().length;
			await ext.tools.task.execute("v1", {
				description: "v1",
				prompt: "verify 1",
				subagent_type: "reviewer",
				hard: true,
				impl_model: ASTRA,
				reviewer_model: OPUS,
				single_reason: "RF2b verifier 1",
			}, undefined, undefined, ext.ctx);
			assert.deepEqual(readAgySpawns().slice(a0).map((s) => s.model), [NEON]);
			// Unit B3 (2026-12-09): the verifier never hands over to the reviewer's own model (Opus): it goes to the next candidate, Sol.
			assert.deepEqual(readSpawns().slice(p0).map((s) => s.model), [SOL]);
			assert.match(ext.logs.join("\n"), /low independence/, "handover from Neon to the next candidate must log low independence");

			const p1 = readSpawns().length;
			const a1 = readAgySpawns().length;
			await ext.tools.task.execute("v2", {
				description: "v2",
				prompt: "verify 2",
				subagent_type: "reviewer",
				hard: true,
				impl_model: ASTRA,
				reviewer_model: OPUS,
				single_reason: "RF2b verifier 2",
			}, undefined, undefined, ext.ctx);
			assert.deepEqual(readAgySpawns().slice(a1), [], "resting Neon must be skipped on the 2nd call");
			assert.deepEqual(readSpawns().slice(p1).map((s) => s.model), [SOL], "unit B3: Sol, not the reviewer's Opus");
			assert.match(ext.logs.join("\n"), /gemini-4-neon: limit-rest/);
		} finally {
			await ext.cleanup();
		}
	}
	// Case B: reviewer Astra 429 -> Neon 429 -> Fable (another Anthropic upper model; Sol is no reviewer, Opus is the implementation's) with 독립성 낮음
	{
		const ext = await makeExt({ repo: false });
		try {
			ext.setPlan({ [ASTRA]: { error: E429 }, [SOL]: { error: E429 }, [NEON]: { error: E429 } });
			const p0 = readSpawns().length;
			const a0 = readAgySpawns().length;
			await ext.tools.task.execute("rv1", {
				description: "rv1",
				prompt: "review",
				subagent_type: "reviewer",
				hard: true,
				impl_model: OPUS,
				single_reason: "RF2b reviewer chain",
			}, undefined, undefined, ext.ctx);
			assert.deepEqual(readAgySpawns().slice(a0).map((s) => s.model), [NEON]);
			assert.deepEqual(readSpawns().slice(p0).map((s) => s.model), [ASTRA, "anthropic/claude-fable-5-2"]);
			assert.match(ext.logs.join("\n"), /server rejected \(429\), not a confirmed quota on agy\/gemini-4-neon-xhigh.*low independence/);
		} finally {
			await ext.cleanup();
		}
	}
});

// ---------------------------------------------------------------- Finding 3: auto-review uses repo-capable pi reviewer (never blind agy)

// Balanced spec 2026-12-06 R4: an agy reviewer reads the repository it reviews (cwd = repo, read-only deny), never an empty folder.
test("RF3: auto-review loop runs agy Neon in the repo cwd read-only when Astra cannot run; uses cross-company pi Astra when available", async () => {
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const waitUntil = async (fn, ms = 15000) => {
		const end = Date.now() + ms;
		while (!fn()) {
			if (Date.now() > end) throw new Error("timeout waiting for auto-review reviewer");
			await sleep(40);
		}
	};

	// Without OpenAI login: frontend (Sonnet) -> Astra has no login, so the next independent reviewer, agy Neon, reviews in the repo cwd
	{
		const ext = await makeExt({ providers: ["anthropic", "commandcode"], autoReview: true, hasUI: true });
		try {
			fs.writeFileSync(path.join(ext.cwd, "app.ts"), "export const x = 1;\n");
			git(ext.cwd, "add", "app.ts");
			git(ext.cwd, "commit", "-q", "-m", "add app");
			ext.setPlan({
				[SONNET]: { editApp: true, text: "Updated app.ts." },
				[NEON]: { text: "PASS\napp.ts:1 verified" },
			});
			const p0 = readSpawns().length;
			const a0 = readAgySpawns().length;
			const before = fs.readFileSync(path.join(ext.cwd, "app.ts"), "utf8");
			await ext.tools.task.execute("ar1", {
				description: "frontend edit",
				prompt: "Edit app.ts",
				subagent_type: "frontend",
				files: ["app.ts"],
				single_reason: "RF3 auto-review without openai",
			}, undefined, undefined, ext.ctx);
			await waitUntil(() => ext.notices.some(n => n.content.includes('<task-notification')));
			assert.match(ext.notices.find(n => n.content.includes('<task-notification')).content, /auto_review="pass"/);
			const spawned = readSpawns().slice(p0);
			const agy = readAgySpawns().slice(a0);
			assert.deepEqual(spawned.map((s) => s.model), [SONNET], "only the implementer is a pi child; no Opus or Sonnet reviewer");
			assert.equal(agy.length, 1);
			assert.equal(agy[0].model, NEON);
			assert.equal(fs.realpathSync(agy[0].cwd), fs.realpathSync(ext.cwd), "agy reviewer runs in the real repo cwd, not an empty folder");
			assert.ok(agy[0].entries.includes("app.ts"), "the reviewer sees the file it reviews");
			const settings = agy[0].argv[agy[0].argv.indexOf("--settings") + 1];
			assert.match(settings, /"write_file\(\*\)"/);
			assert.match(settings, /"command\(\*\)"/);
			assert.ok(!agy[0].argv.includes("--dangerously-skip-permissions"));
			assert.ok(!agy[0].argv.includes("--mode"), "no accept-edits for a reviewer");
			assert.equal(fs.readFileSync(path.join(ext.cwd, "app.ts"), "utf8") === before, false, "the implementer edited app.ts");
			assert.doesNotMatch(ext.logs.join("\n"), /agy-no-repo-access/);
			assert.doesNotMatch(ext.logs.join("\n"), /low independence/, "Neon is an independent company for a Sonnet implementation");
		} finally {
			await ext.cleanup();
		}
	}

	// With OpenAI login: frontend (Sonnet) -> auto-review picks cross-company pi reviewer (Astra) in repo cwd
	{
		const ext = await makeExt({ providers: ["anthropic", "openai", "commandcode"], autoReview: true, hasUI: true });
		try {
			fs.writeFileSync(path.join(ext.cwd, "app.ts"), "export const x = 1;\n");
			git(ext.cwd, "add", "app.ts");
			git(ext.cwd, "commit", "-q", "-m", "add app");
			ext.setPlan({
				[SONNET]: { editApp: true, text: "Updated app.ts." },
				[ASTRA]: { text: "PASS\napp.ts:1 verified" },
				[NEON]: { text: "PASS\napp.ts:1 verified" },
			});
			const p0 = readSpawns().length;
			const a0 = readAgySpawns().length;
			await ext.tools.task.execute("ar2", {
				description: "frontend edit 2",
				prompt: "Edit app.ts",
				subagent_type: "frontend",
				files: ["app.ts"],
				single_reason: "RF3 auto-review with openai",
			}, undefined, undefined, ext.ctx);
			await waitUntil(() => ext.notices.some(n => n.content.includes('<task-notification')));
			assert.match(ext.notices.find(n => n.content.includes('<task-notification')).content, /auto_review="pass"/);
			const spawned = readSpawns().slice(p0);
			const peer = readAgySpawns().slice(a0);
			assert.deepEqual(spawned.map(s => s.model), [SONNET, ASTRA]);
			assert.deepEqual(peer.map(s => s.model), [NEON], "Neon runs only as the independent verifier");
			assert.match(ext.logs.join("\n"), /role-model verifier \(other\): agy\/gemini-4-neon-xhigh/);
			assert.equal(fs.realpathSync(peer[0].cwd), fs.realpathSync(ext.cwd));
			assert.ok(!peer[0].argv.includes("--mode") && !peer[0].argv.includes("--dangerously-skip-permissions"));
			assert.equal(path.resolve(spawned[1].cwd), path.resolve(ext.cwd));
			assert.doesNotMatch(ext.logs.join("\n"), /low independence/);
		} finally {
			await ext.cleanup();
		}
	}
});

// Balanced spec 2026-12-06 R1 (Scenario 1-7) before R2: a personal `writing` category edits files, so its agy fallback is a write
// child. With no host write pass-list yet it never starts; the route log says why.
test("RF3b: a writing category's agy fallback is skipped as agy-write-not-enabled before R2; Max Sonnet's 429 starts no agy", async () => {
	const AGY_SONNET = "agy/claude-sonnet-5-5-high";
	const writing = { description: "User-facing copy.", model: SONNET, fallback: [AGY_SONNET], tools: ["read", "grep", "find", "ls", "write"] };
	// makeExt writes `config` as the user's xiegent-task.json text (SHIPPED_CONFIG is that text).
	const shipped = JSON.parse(SHIPPED_CONFIG);
	const config = JSON.stringify({ ...shipped, categories: { ...(shipped.categories ?? {}), writing } });
	const ext = await makeExt({ config });
	try {
		ext.setPlan({ [SONNET]: { error: E429 } });
		const p0 = readSpawns().length;
		const a0 = readAgySpawns().length;
		await ext.tools.task.execute("w1", { description: "copy", prompt: "write notes", category: "writing" }, undefined, undefined, ext.ctx).catch(() => undefined);
		assert.deepEqual(readSpawns().slice(p0).map((s) => s.model), [SONNET]);
		assert.equal(readAgySpawns().slice(a0).length, 0, "no agy write child before R2");
		assert.match(ext.logs.join("\n"), /category:writing: skipped agy\/claude-sonnet-5-5-high: agy-write-not-enabled/);
	} finally {
		await ext.cleanup();
	}
});

// ---------------------------------------------------------------- Finding 5: QUOTA_RE provider error codes without "429"

test("RF5: limitKind classifies numeric-less provider quota/rate-limit codes while keeping non-limit errors undefined", () => {
	for (const text of [
		"rate_limit_exceeded",
		"Error: rate_limit_exceeded (retry after 30s)",
		"rate_limit_reached",
		"usage_limit_reached",
		"usage_limit_exceeded",
		"usageLimitReached",
		"usageLimitExceeded",
		"RESOURCE_EXHAUSTED: quota for model",
		"RESOURCE_EXHAUSTED",
		"quota_exceeded",
	]) {
		assert.equal(retryMod.limitKind(text), "quota", text);
	}
	for (const text of [
		"exit code 1",
		"timed out after 20 min",
		"Error 4290",
		"request 1429 failed",
		"TypeError: x is not a function",
		"finished without a text answer",
	]) {
		assert.equal(retryMod.limitKind(text), undefined, text);
	}
});

// ---------------------------------------------------------------- Finding 6: async git HEAD check, retry once + unknown stop, rev-list for branch switch

test("RF6a: transient HEAD read failure retries once; if still unreadable stops with 커밋 여부 확인 불가 (never claims committed)", async () => {
	const baseSpec = {
		model: ASTRA,
		fallback: [SONNET],
		tools: ["read", "edit", "bash"],
		prompt: "work",
		cwd: "/work",
		limitRoute: { role: "backend", candidates: [{ model: ASTRA, company: "openai" }, { model: OPUS, company: "anthropic" }] },
	};
	const sha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

	// 1) Fails once after attempt, succeeds on re-check with same SHA -> not committed -> hands over to Opus
	{
		const heads = [sha, undefined, sha, sha];
		let i = 0;
		const calls = [];
		const { runWithRetry } = createRetrier({
			runChild: async (spec, state) => {
				calls.push(spec.model);
				Object.assign(state, calls.length === 1 ? { status: "error", error: E429, limit: "quota" } : { status: "completed", output: "done" });
				return state;
			},
			rests: new Map(),
			maskModel: (x) => x,
			headOf: async () => heads[i++],
		});
		const state = { status: "queued", items: [], output: "", usage: { toolCalls: 0 }, failures: 0 };
		await runWithRetry(baseSpec, state, 1, 0, undefined, () => {});
		assert.deepEqual(calls, [ASTRA, OPUS], "single transient failure recovered on retry must allow handover");
		assert.equal(state.status, "completed");
		assert.equal(i, 4, "headOf called before attempt 1 + after + 1 retry + before attempt 2");
	}

	// 2) Fails twice after attempt -> stop with 커밋 여부 확인 불가, never claiming a commit was made
	{
		const heads = [sha, undefined, undefined];
		let i = 0;
		const calls = [];
		const notes = [];
		const { runWithRetry } = createRetrier({
			runChild: async (spec, state) => {
				calls.push(spec.model);
				Object.assign(state, { status: "error", error: E429, limit: "quota" });
				return state;
			},
			rests: new Map(),
			maskModel: (x) => x,
			headOf: async () => heads[i++],
			note: (l) => notes.push(l),
		});
		const state = { status: "queued", items: [], output: "", usage: { toolCalls: 0 }, failures: 0 };
		await runWithRetry(baseSpec, state, 1, 0, undefined, () => {});
		assert.deepEqual(calls, [ASTRA], "unknown commit state must stop instead of switching company");
		assert.equal(state.status, "error");
		assert.match(state.error, /unable to verify commit status/);
		assert.doesNotMatch(state.error, /already made a commit/);
		assert.match(notes.join("\n"), /unable to verify commit status/);
	}
});

test("RF6b: branch switch without new commits hands over; a real new commit stops via git rev-list before..after", async () => {
	assert.equal(typeof retryMod.gitHasNewCommits, "function", "gitHasNewCommits must be exported");
	const makeBranchRepo = () => {
		const dir = makeRepo();
		git(dir, "branch", "other");
		git(dir, "commit", "--allow-empty", "-q", "-m", "c2");
		return dir;
	};

	// Branch switch to ancestor branch (no new commits) -> hands over to Opus
	{
		const repo = makeBranchRepo();
		const calls = [];
		const { runWithRetry } = createRetrier({
			runChild: async (spec, state) => {
				calls.push(spec.model);
				if (calls.length === 1) {
					git(repo, "checkout", "-q", "other");
					Object.assign(state, { status: "error", error: E429, limit: "quota" });
				} else {
					Object.assign(state, { status: "completed", output: "done" });
				}
				return state;
			},
			rests: new Map(),
			maskModel: (x) => x,
			headOf: retryMod.gitHeadOf,
			hasNewCommits: retryMod.gitHasNewCommits,
		});
		const spec = {
			model: ASTRA,
			fallback: [SONNET],
			tools: ["read", "edit", "bash"],
			prompt: "work",
			cwd: repo,
			limitRoute: { role: "backend", candidates: [{ model: ASTRA, company: "openai" }, { model: OPUS, company: "anthropic" }] },
		};
		const state = { status: "queued", items: [], output: "", usage: { toolCalls: 0 }, failures: 0 };
		await runWithRetry(spec, state, 1, 0, undefined, () => {});
		assert.deepEqual(calls, [ASTRA, OPUS], "branch switch with empty rev-list must not block handover");
		assert.equal(state.status, "completed");
	}

	// Real new commit -> stops (company stays fixed)
	{
		const repo = makeBranchRepo();
		const calls = [];
		const { runWithRetry } = createRetrier({
			runChild: async (spec, state) => {
				calls.push(spec.model);
				if (calls.length === 1) git(repo, "commit", "--allow-empty", "-q", "-m", "child commit");
				Object.assign(state, { status: "error", error: E429, limit: "quota" });
				return state;
			},
			rests: new Map(),
			maskModel: (x) => x,
			headOf: retryMod.gitHeadOf,
			hasNewCommits: retryMod.gitHasNewCommits,
		});
		const spec = {
			model: ASTRA,
			fallback: [SONNET],
			tools: ["read", "edit", "bash"],
			prompt: "work",
			cwd: repo,
			limitRoute: { role: "backend", candidates: [{ model: ASTRA, company: "openai" }, { model: OPUS, company: "anthropic" }] },
		};
		const state = { status: "queued", items: [], output: "", usage: { toolCalls: 0 }, failures: 0 };
		await runWithRetry(spec, state, 1, 0, undefined, () => {});
		assert.deepEqual(calls, [ASTRA], "real new commit must keep company fixed and stop");
		assert.equal(state.status, "error");
		assert.match(state.error, /already made a commit/);
	}
});

test("RF6c: gitHeadOf and gitHasNewCommits are asynchronous (return Promises) so they never block the event loop", async () => {
	const repo = makeRepo();
	const p1 = retryMod.gitHeadOf(repo);
	assert.equal(typeof p1?.then, "function", "gitHeadOf must return a Promise");
	const h1 = await p1;
	assert.match(h1, /^[0-9a-f]{7,64}$/i);
	git(repo, "commit", "--allow-empty", "-q", "-m", "second");
	const h2 = await retryMod.gitHeadOf(repo);
	assert.notEqual(h1, h2);
	assert.equal(typeof retryMod.gitHasNewCommits, "function");
	const pNew = retryMod.gitHasNewCommits(repo, h1, h2);
	assert.equal(typeof pNew?.then, "function", "gitHasNewCommits must return a Promise");
	assert.equal(await pNew, true);
	assert.equal(await retryMod.gitHasNewCommits(repo, h2, h1), false);
});
