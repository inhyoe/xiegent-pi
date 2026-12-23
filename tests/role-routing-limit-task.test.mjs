// Mode A, usage limit (429) in a running child and company pairs for reviewer and verifier, through the real `task` tool
// (orca-xiegent spec 2026-12-04, sections 1-3, 2-1, 4-A). Fake children end with a 429 or make a git commit on a plan
// given in a file; no model is called. The mode, the table path and the log sink are arguments, not environment variables.
// Drives the real extension factory with a fake child that logs `--model` and `--thinking`, a fake model registry
// (find + hasConfiguredAuth) and the repository's real config files. The mode, the table path and the log sink are
// arguments (testDeps.roleRouting), not environment variables.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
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
		'import cp from "node:child_process";',
		'const plan = (process.env.XG_PLAN && fs.existsSync(process.env.XG_PLAN) ? JSON.parse(fs.readFileSync(process.env.XG_PLAN, "utf8")) : {})[at("--model")] ?? {};',
		'if (plan.commit) cp.execFileSync("git", ["commit", "--allow-empty", "-q", "-m", "child work"], { cwd: process.cwd() });',
		// A real child reports the provider and model it ran on; `reportModel` in the plan makes this one do so too.
		'const [provider, ...id] = (plan.reportModel ? at("--model") : "p/m").split("/"); const ran = { provider, model: id.join("/") };',
		'const message = plan.error ? { role: "assistant", content: [], stopReason: "error", errorMessage: plan.error, ...ran, usage: { input: 1, output: 1 } } : { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", ...ran, usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"",
	].join("\n"),
);
const agyLog = path.join(tmp, "agy-spawns.log");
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
		'process.stdout.write(JSON.stringify({ event: "init", conversation_id: "c1", init: { cwd: process.cwd(), tools: ["view_file"], permission_mode: "request-review" } }) + "\\n");',
		// A reviewer's answer opens with its verdict: agy reviews without one fail over to the next reviewer (agy-child.ts).
		'process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "PASS\\nfake agy ok", duration_seconds: 1, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }) + "\\n");',
		USAGE_END,
		"",
	].join("\n"),
);

const planFile = path.join(tmp, "plan.json");
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
let repoSeq = 0;
/** A fresh git repository with one commit: the working directory of the child. */
const makeRepo = () => {
	const dir = path.join(tmp, `repo-${++repoSeq}`);
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q");
	git(dir, "commit", "--allow-empty", "-q", "-m", "base");
	return dir;
};
const commitCount = (dir) => Number(git(dir, "rev-list", "--count", "HEAD").trim());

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
const TABLE_PATH = path.join(tmp, "role-model-table.json");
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

let seq = 0;
/**
 * Starts one task per `{ role, hard }` in a fresh extension instance and returns `{ spawned: [{model, thinking}], logs }`.
 * `config` is the xiegent-task.json text the user has (the shipped one by default).
 */
async function run(args) {
	const { jobs, providers, env = {}, config = SHIPPED_CONFIG, tablePath = TABLE_PATH, agentFiles, lead, sessionId, difficulty, plan = {}, repo = true } = args;
	fs.writeFileSync(planFile, JSON.stringify(plan));
	process.env.XG_PLAN = planFile;
	const cwd = repo ? makeRepo() : tmp;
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
				roleRouting: { env, tablePath: tablePath instanceof URL ? new URL(tablePath).pathname.replace(/^\/([A-Za-z]:)/, "$1") : tablePath, shippedConfigPath: path.join(root, "config", "xiegent-task.json"), log: (l) => logs.push(l) },
			},
		);
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: { notify() {}, setWidget() {} },
			cwd,
			modelRegistry: registry,
			...(lead ? { model: lead } : {}),
			...(sessionId ? { sessionManager: { getSessionId: () => sessionId } } : {}),
		};
		await Promise.all((handlers.session_start ?? []).map((h) => h({ reason: "startup" }, ctx)));
		const before = spawns().length;
		const beforeAgy = agySpawns().length;
		const totalBefore = before + beforeAgy;
		let expected = 0;
		const results = [];
		for (const job of jobs) {
			if (job.beforeJob) await job.beforeJob();
			results.push(await tools.task.execute(
				"call",
				{
					description: `${job.role ?? job.category} work`,
					prompt: "look",
					...(job.role ? { subagent_type: job.role } : { category: job.category }),
					...(job.hard !== undefined ? { hard: job.hard } : {}),
					...(job.thinking !== undefined ? { thinking: job.thinking } : {}),
					...(job.resume !== undefined ? { resume: job.resume } : {}),
					...(job.impl_model !== undefined ? { impl_model: job.impl_model } : {}),
					...(job.reviewer_model !== undefined ? { reviewer_model: job.reviewer_model } : {}),
					single_reason: "one prompt check of one task; nothing to split",
				},
				undefined,
				undefined,
				ctx,
			));
			expected += job.expect ?? 1;
			await until(() => spawns().length + agySpawns().length >= totalBefore + expected, 20000, `${expected} spawn(s) of ${job.role ?? job.category}`);
			await sleep(job.waitSettleMs ?? 700); // a stop must stay a stop: no extra spawn may show up after the expected ones
		}
		if (args.settleLog) await until(() => logs.some((l) => args.settleLog.test(l)), 20000, `a log line ${args.settleLog}`);
		await Promise.all((handlers.session_shutdown ?? []).map((h) => h({ reason: "quit" }, ctx)));
		return { spawned: spawns().slice(before), agySpawned: agySpawns().slice(beforeAgy), logs, results, cwd };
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
// The test's own table routes 5.5; the shipped config/xiegent-task.json mapping and fallbacks use 5.6.
const CURRENT_OPUS = "anthropic/claude-opus-5-6";
const CURRENT_SONNET = "anthropic/claude-sonnet-5-6";
const ASTRA = "openai/gpt-6.2-astra";
const SOL = "openai/gpt-6.2-sol";
const NEON = "agy/gemini-4-neon-xhigh";
const E429 = "429 Too Many Requests";
const models = (r) => r.spawned.map((s) => s.model);
const text = (r) => JSON.stringify(r.results);

/** A copy of the shipped table whose backend hard order has a second Anthropic model before Astra (to see a same-company handover). */
const tableWithSecondAnthropic = () => {
	const table = JSON.parse(fs.readFileSync(TABLE_PATH, "utf8"));
	table.roles.backend.hard = ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.2-astra"];
	const p = path.join(tmp, "table-two-anthropic.json");
	fs.writeFileSync(p, JSON.stringify(table));
	return p;
};

// ---------------------------------------------------------------- 429 in a running child (mode A)

test("X1: 429 before any commit hands over to the next role-table candidate, with a one-line reason", async () => {
	const r = await run({ jobs: [{ role: "backend", hard: true, expect: 2 }], providers: WITH_OPENAI, plan: { [ASTRA]: { error: E429 } } });
	assert.deepEqual(models(r), [ASTRA, OPUS], "Astra hit the limit, the table's next candidate is Opus (not the config fallback Sonnet)");
	// A bare 429 (no limit wording) is not reported as a confirmed quota (retro 2026-11-15 429-called-quota-exhausted).
	const reasons = r.logs.filter((l) => /server rejected \(429\), not a confirmed quota on /.test(l));
	assert.equal(reasons.length, 1, r.logs.join("\n"));
	assert.equal(r.logs.filter((l) => /usage limit/.test(l)).length, 0, r.logs.join("\n"));
	assert.match(reasons[0], /before any commit/);
	assert.match(reasons[0], /anthropic\/claude-opus-5-5/);
	assert.equal(commitCount(r.cwd), 1, "the fake child made no commit");
});

test("X1b: 429 wording variants all hand over", async () => {
	for (const e of ["HTTP 429", "RATE LIMIT reached", "Rate-limited", "error 429: try later", "too many requests", "You have hit your usage limit"]) {
		const r = await run({ jobs: [{ role: "backend", hard: true, expect: 2 }], providers: WITH_OPENAI, plan: { [ASTRA]: { error: e } } });
		assert.deepEqual(models(r), [ASTRA, OPUS], e);
	}
});

test("X2: 429 after the child made a commit: the company stays; no same-company candidate -> stop and tell a human (decided from spec 1-3)", async () => {
	const stop = await run({ jobs: [{ role: "backend", hard: true }], providers: WITH_OPENAI, plan: { [ASTRA]: { commit: true, error: E429 } }, settleLog: /already made a commit/ });
	assert.deepEqual(models(stop), [ASTRA], "Opus is another company: not started after a commit");
	assert.equal(commitCount(stop.cwd), 2, "the commit exists");
	assert.match(stop.logs.join("\n"), /already made a commit/);
	assert.match(text(stop), /human/);
	const same = await run({ jobs: [{ role: "backend", hard: true, expect: 2 }], providers: WITH_OPENAI, tablePath: tableWithSecondAnthropic(), plan: { [OPUS]: { commit: true, error: E429 } } });
	assert.deepEqual(models(same), [OPUS, SONNET], "a same-company candidate (Sonnet) takes over after a commit");
	assert.match(same.logs.join("\n"), /company stays anthropic/);
	const both = await run({ jobs: [{ role: "backend", hard: true, expect: 2 }], providers: WITH_OPENAI, tablePath: tableWithSecondAnthropic(), plan: { [OPUS]: { commit: true, error: E429 }, [SONNET]: { error: E429 } } });
	assert.deepEqual(models(both), [OPUS, SONNET], "Sonnet limited too: Astra still not started");
});

test("X3: every candidate (table + configured fallback) at its limit: each is tried once, then stop; no loop", async () => {
	const r = await run({ jobs: [{ role: "backend", hard: true, expect: 3 }], providers: WITH_OPENAI, plan: { [ASTRA]: { error: E429 }, [OPUS]: { error: E429 }, [CURRENT_SONNET]: { error: E429 } }, waitSettleMs: 1800 });
	assert.deepEqual(models(r), [ASTRA, OPUS, CURRENT_SONNET]);
});

test("X4: single-candidate role (planner hard without an openai login) falls back to config before commit, stops after commit; frontend (no fallback) stops", async () => {
	const beforeCommit = await run({ jobs: [{ role: "planner", hard: true, expect: 2 }], providers: NO_OPENAI, plan: { [OPUS]: { error: E429 } }, waitSettleMs: 1200 });
	assert.deepEqual(models(beforeCommit), [OPUS, CURRENT_SONNET], "before commit, a single-candidate role hands over to its configured fallback with a reason line");
	assert.match(beforeCommit.logs.join("\n"), /configured fallback/);
	const afterCommit = await run({ jobs: [{ role: "planner", hard: true }], providers: NO_OPENAI, plan: { [OPUS]: { commit: true, error: E429 } }, waitSettleMs: 1200 });
	assert.deepEqual(models(afterCommit), [OPUS], "after a commit, configured fallback is never used: stops and notifies a human");
	const noFallback = await run({ jobs: [{ role: "frontend" }], providers: WITH_OPENAI, plan: { [SONNET]: { error: E429 } }, waitSettleMs: 1200 });
	assert.deepEqual(models(noFallback), [SONNET], "a role with no configured fallback stops on 429");
});

test("X5: hard backend retries a non-limit Astra failure on Opus before its configured fallback", async () => {
	const r = await run({ jobs: [{ role: "backend", hard: true, expect: 2 }], providers: WITH_OPENAI, plan: { [ASTRA]: { error: "boom: backend exploded" } }, waitSettleMs: 2200 });
	assert.deepEqual(models(r), [ASTRA, OPUS]);
});

test("X6: modes C and D keep the old 429 behavior (next config fallback, no table)", async () => {
	for (const env of [{ ORCA_PANE_KEY: "pane-1", ORCA_DISPATCH_ID: "ctx_1" }, { ORCA_DISPATCH_ID: "ctx_1" }, { ORCA_BOT_TOOLS_TOKEN: "t" }]) {
		const r = await run({ jobs: [{ role: "backend", hard: true, expect: 2 }], providers: WITH_OPENAI, env, plan: { [CURRENT_OPUS]: { error: E429, commit: true } } });
		assert.deepEqual(models(r), [CURRENT_OPUS, CURRENT_SONNET], JSON.stringify(env));
		assert.deepEqual(r.logs, [], "no table line outside modes A and B");
	}
});

// ---------------------------------------------------------------- reviewer and verifier pairs (mode A)

const review = (extra) => ({ role: "reviewer", hard: true, ...extra });

test("Y1: reviewer for an implementation on another company: spec 2-1 pairs", async () => {
	assert.deepEqual(models(await run({ jobs: [review({ impl_model: OPUS })], providers: WITH_OPENAI })), [ASTRA], "Anthropic implementation -> OpenAI reviewer");
	const openai = await run({ jobs: [review({ impl_model: ASTRA })], providers: WITH_OPENAI });
	assert.deepEqual(openai.spawned, [], "OpenAI implementation: no pi child, Neon (agy, read-only) comes before Opus");
	assert.deepEqual(openai.agySpawned.map((s) => s.model), ["gemini-4-neon-xhigh"], "OpenAI implementation -> Neon");
	assert.deepEqual(models(await run({ jobs: [review({ impl_model: "anthropic/claude-sonnet-5-5" })], providers: WITH_OPENAI })), [ASTRA], "frontend (Sonnet) -> Astra");
	const google = await run({ jobs: [review({ impl_model: "agy/gemini-4-neon-xhigh" })], providers: WITH_OPENAI });
	assert.deepEqual(models(google), [ASTRA], "Google implementation -> Astra");
});

test("Y2: verifier is the third company: OpenAI implementation + Opus reviewer -> Neon (agy headless, read-only)", async () => {
	const r = await run({ jobs: [review({ impl_model: ASTRA, reviewer_model: OPUS })], providers: WITH_OPENAI });
	assert.deepEqual(r.spawned, [], "no pi child");
	assert.deepEqual(r.agySpawned.map((s) => s.model), ["gemini-4-neon-xhigh"]);
	const google = await run({ jobs: [review({ impl_model: "agy/gemini-4-neon-xhigh", reviewer_model: OPUS })], providers: WITH_OPENAI });
	assert.deepEqual(models(google), [ASTRA], "Google implementation + Opus reviewer -> Astra for a hard task");
	const easy = await run({ jobs: [{ role: "reviewer", impl_model: "agy/gemini-4-neon-xhigh", reviewer_model: OPUS }], providers: WITH_OPENAI });
	assert.deepEqual(models(easy), [SOL], "not hard -> Sol");
});

test("Y3: no impl_model: the reviewer routes Opus (Max, then agy) -> Astra -> Fable and logs 구현 모델 모름 (quality-first Requirement 4)", async () => {
	const r = await run({ jobs: [review({})], providers: WITH_OPENAI });
	assert.deepEqual(models(r), [OPUS]);
	assert.deepEqual(r.logs, ["role-model reviewer (hard): anthropic/claude-opus-5-5; reviewer anthropic; implementation model unknown: implementation model not given; thinking xhigh"]);
	const blank = await run({ jobs: [review({ impl_model: "   " })], providers: WITH_OPENAI });
	assert.deepEqual(models(blank), [OPUS]);
	const unknown = await run({ jobs: [review({ impl_model: "mystery/model-1" })], providers: NO_OPENAI.filter((p) => p !== "anthropic").concat("openai") });
	assert.deepEqual(unknown.spawned, [], "unknown implementation model, no Max login: the Opus slot's second path (agy Opus) comes before Astra");
	assert.deepEqual(unknown.agySpawned.map((s) => s.model), ["claude-opus-5-5-high"]);
	assert.match(unknown.logs.join("\n"), /implementation model unknown: implementation model mystery\/model-1 is not in the table/);
});

test("Y3a: no impl_model: the lead's model is the assumed implementation, so another company reviews; an explicit impl_model wins", async () => {
	const lead = { provider: "anthropic", id: "claude-opus-5-5" };
	const r = await run({ jobs: [review({})], providers: WITH_OPENAI, lead });
	assert.deepEqual(models(r), [ASTRA], "an Anthropic lead wrote it: OpenAI reviews");
	assert.match(r.logs.join("\n"), /implementation anthropic -> reviewer openai.*; impl_model not given: assumed anthropic\/claude-opus-5-5 \(the lead\)/);
	assert.match(r.results[0].details.children[0].route ?? "", /impl_model not given: assumed anthropic\/claude-opus-5-5 \(the lead\)/);
	const explicit = await run({ jobs: [review({ impl_model: "agy/gemini-4-neon-xhigh" })], providers: WITH_OPENAI, lead });
	assert.doesNotMatch(explicit.logs.join("\n"), /impl_model not given/);
	const unknown = await run({ jobs: [review({ impl_model: "mystery/model-1" })], providers: WITH_OPENAI, lead });
	assert.match(unknown.logs.join("\n"), /implementation model mystery\/model-1 is not in the table/, "a given but unknown model is not replaced by the lead");
});

test("Y3b: no impl_model after an implementer child in the same folder: that child's model, not the lead's, is the assumed implementation", async () => {
	const lead = { provider: "anthropic", id: "claude-opus-5-5" };
	const r = await run({ jobs: [{ role: "backend", hard: true }, review({})], providers: WITH_OPENAI, lead, plan: { [ASTRA]: { reportModel: true } } });
	assert.deepEqual(models(r), [ASTRA], "Astra implemented and no OpenAI model reviews it (assuming the lead would pick Astra again)");
	assert.deepEqual(r.agySpawned.map((s) => s.model), ["gemini-4-neon-xhigh"]);
	assert.match(r.logs.join("\n"), /implementation openai -> reviewer google.*; impl_model not given: assumed openai\/gpt-6\.2-astra \(t\d+ agent:backend\)/);
	const failed = await run({ jobs: [{ role: "frontend", waitSettleMs: 1200 }, review({})], providers: WITH_OPENAI, lead: { provider: "openai", id: "gpt-6.2-astra" }, plan: { [SONNET]: { error: E429, reportModel: true } } });
	assert.equal(failed.results[0].details.children[0].status, "error");
	assert.equal(failed.results[0].details.children[0].model, SONNET);
	assert.deepEqual(failed.agySpawned.map((s) => s.model), ["gemini-4-neon-xhigh"], "a child that failed is not the assumed implementer");
	assert.doesNotMatch(failed.logs.join("\n"), /assumed .*agent:frontend/, "a child that failed is not the assumed implementer");
	assert.match(failed.logs.join("\n"), /assumed openai\/gpt-6\.2-astra \(the lead\)/);
});

test("Y3c: no impl_model and no other company to review: the pick stays the one without the assumption", async () => {
	const lead = { provider: "anthropic", id: "claude-opus-5-5" };
	// Only Anthropic is logged in and agy is not in the table's reviewer list: assuming the lead would leave the last resort only.
	const table = JSON.parse(fs.readFileSync(TABLE_PATH, "utf8"));
	for (const k of ["hard", "other"]) table.roles.reviewer[k] = ["claude-opus-5-5", "gpt-6.2-astra", "deepseek-v4.1-flash-fast"];
	const tablePath = path.join(tmp, "table-no-google-reviewer.json");
	fs.writeFileSync(tablePath, JSON.stringify(table));
	const r = await run({ jobs: [review({})], providers: NO_OPENAI, tablePath, lead });
	assert.deepEqual(models(r), [OPUS]);
	assert.match(r.logs.join("\n"), /implementation model unknown: implementation model not given/);
	assert.doesNotMatch(r.logs.join("\n"), /assumed/);
});

test("Y4: no OpenAI login: reviewer takes the other independent company; the verifier is flagged 독립성 낮음 with the reason", async () => {
	const r = await run({ jobs: [review({ impl_model: OPUS })], providers: NO_OPENAI });
	assert.deepEqual(r.agySpawned.map((s) => s.model), ["gemini-4-neon-xhigh"], "Anthropic implementation, no OpenAI: Neon reviews");
	assert.doesNotMatch(r.logs.join("\n"), /low independence/);
	// Unit B3 (2026-12-09): the verifier is neither the implementation's model (Opus) nor the reviewer's (Neon), so with OpenAI not
	// logged in nothing is left: the call is refused (NO_REVIEWER) instead of running Opus, the implementation's own company.
	await assert.rejects(run({ jobs: [review({ impl_model: OPUS, reviewer_model: NEON })], providers: NO_OPENAI }), /^Error: No usable reviewer for implementation model/);
});

test("Y5: a 429 on the reviewer hands over inside the independent upper models first (never the implementation's company first, never Sol)", async () => {
	const r = await run({ jobs: [review({ impl_model: OPUS, expect: 2 })], providers: WITH_OPENAI, plan: { [ASTRA]: { error: E429 }, [SOL]: { error: E429 } } });
	assert.deepEqual(models(r), [ASTRA]);
	assert.deepEqual(r.agySpawned.map((s) => s.model), ["gemini-4-neon-xhigh"], "after OpenAI, Neon: still another company than Anthropic");
	const g = await run({ jobs: [review({ impl_model: "agy/gemini-4-neon-xhigh", expect: 2 })], providers: WITH_OPENAI, plan: { [ASTRA]: { error: E429 } } });
	assert.deepEqual(models(g), [ASTRA, OPUS], "Google implementation: Astra limited -> Max Opus (balanced spec R1 pair)");
});

test("Y6: the owner's own reviewer setting wins over the pair", async () => {
	const config = JSON.stringify({ ...JSON.parse(SHIPPED_CONFIG), agents: { ...JSON.parse(SHIPPED_CONFIG).agents, reviewer: { model: SONNET, thinking: "low" } } });
	const r = await run({ jobs: [review({ impl_model: OPUS })], providers: WITH_OPENAI, config });
	assert.deepEqual(models(r), [SONNET]);
	assert.match(r.logs.join("\n"), /overlay wins/);
});
