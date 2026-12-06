// docs/specs/2026-12-05-quality-first-model-mapping-design.md, Requirement 1 (role table) and Requirement 3 (mode B uses
// the role table too). Each scenario runs the real extension factory and the real `task` tool with a fake pi executable
// that records the --model each child got. The mode comes in as an argument (testDeps.roleRouting.env), and every
// ORCA_* variable of this process is removed first, so the Orca window the tests run in never changes the result.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { BRIEF_COMMON_FIELDS, BRIEF_ROLE_FIELDS } from "../extensions/xiegent-task/pre-guards.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // no Jev routing: these tests read the child's model only
for (const k of Object.keys(process.env)) if (k.startsWith("ORCA_") || k === "XIEGENT_ORCA_WORKER") delete process.env[k];
delete process.env.PI_TASK_DEPTH;

const OPUS = "anthropic/claude-opus-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const SOL = "openai/gpt-6.2-sol";
const TERRA = "openai/gpt-6.1-terra";
const ASTRA = "openai/gpt-6.2-astra";
const FABLE = "anthropic/claude-fable-5-2";
const TURN = Symbol.for("xiegent.hardTurn.v1");
/** Presets the Opus:Astra turn value the next new hard child takes (Requirement 2). */
const presetTurn = (next) => (globalThis[TURN] = { next });

tmpHome("xg-quality-home-");
const tmp = tmpDir("xg-quality-");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text {}\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

const CONFIG_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "config");
/** The shipped table names no pi model for OpenAI (an owner's ~/.pi/agent/role-model-table.json can): these tests route them as `openai/<id>`. */
const withOpenaiRefs = (t) => {
	for (const [id, m] of Object.entries(t.models)) if (m.company === "openai") m.pi = { ref: `openai/${id}`, canEdit: true };
	return t;
};
const TABLE_PATH = path.join(tmp, "role-model-table.json");
fs.writeFileSync(TABLE_PATH, JSON.stringify(withOpenaiRefs(JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, "role-model-table.json"), "utf8")))));
const SHIPPED_PATH = path.join(CONFIG_DIR, "xiegent-task.json");
const SHIPPED = JSON.parse(fs.readFileSync(SHIPPED_PATH, "utf8"));
const callsFile = path.join(tmp, "calls.txt");
const failFile = path.join(tmp, "fail-models.txt");
const editFile = path.join(tmp, "edit-models.txt");
// Finding 7: a model in failOnceFile answers FAIL the first time only (failMarker records it); after that a model in
// limitAfterFailFile answers 429, so the implementer's fix round hands over to another model.
const failOnceFile = path.join(tmp, "fail-once-models.txt");
const failMarker = path.join(tmp, "failed-once.marker");
const limitAfterFailFile = path.join(tmp, "limit-after-fail-models.txt");
// A model in errorFile fails with a plain error (no limit, so it does not rest).
const errorFile = path.join(tmp, "error-models.txt");
// Fake child: records the --model it got, answers 429 for a model listed in failFile and edits app.ts for one in editFile.
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	`import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";\n` +
		`import { join } from "node:path";\n` +
		`const args = process.argv;\n` +
		`const arg = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };\n` +
		`const model = arg("--model") ?? "(none)";\n` +
		`const sdir = arg("--session-dir"), sid = arg("--session-id");\n` +
		`if (sdir && sid) { mkdirSync(sdir, { recursive: true }); const sf = join(sdir, "2026-12-05_" + sid + ".jsonl"); if (!existsSync(sf)) writeFileSync(sf, JSON.stringify({ type: "session", id: sid }) + "\\n"); }\n` +
		`appendFileSync(${JSON.stringify(callsFile)}, model + "\\n");\n` +
		`const listed = (f) => existsSync(f) && readFileSync(f, "utf8").split("\\n").includes(model);\n` +
		`const fail = listed(${JSON.stringify(failFile)}) || (existsSync(${JSON.stringify(failMarker)}) && listed(${JSON.stringify(limitAfterFailFile)}));\n` +
		`const plainError = !fail && listed(${JSON.stringify(errorFile)});\n` +
		`const failVerdict = !fail && !plainError && listed(${JSON.stringify(failOnceFile)}) && !existsSync(${JSON.stringify(failMarker)});\n` +
		`if (failVerdict) writeFileSync(${JSON.stringify(failMarker)}, model);\n` +
		`if (existsSync(${JSON.stringify(editFile)}) && readFileSync(${JSON.stringify(editFile)}, "utf8").split("\\n").includes(model)) writeFileSync(join(process.cwd(), "app.ts"), Array.from({ length: 40 }, (_, i) => "export const v" + i + " = " + i + ";").join("\\n") + "\\n");\n` +
		`const slash = model.indexOf("/");\n` +
		`const message = { role: "assistant", content: [{ type: "text", text: (failVerdict ? "FAIL\\napp.ts:1 the value is wrong; fix it" : "PASS\\nsrc/a.ts:1") + " model:" + model }], stopReason: fail || plainError ? "error" : "stop", ...(fail ? { errorMessage: "429 rate_limit_error" } : plainError ? { errorMessage: "internal server error" } : {}), provider: model.slice(0, slash), model: model.slice(slash + 1), usage: { input: 1, output: 1 } };\n` +
		`process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n", () => process.exit(fail || plainError ? 1 : 0));\n`,
);
process.argv[1] = child;
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

/** pi's model registry: every model of these providers (and of `logins`) exists except `unknownIds`; `logins` have a subscription login. */
const fakeRegistry = (logins = ["anthropic", "openai", "commandcode"], unknownIds = []) => ({
	find: (provider, id) => (["anthropic", "openai", "commandcode", ...logins].includes(provider) && id && !unknownIds.includes(id) ? { provider, id } : undefined),
	hasConfiguredAuth: (m) => logins.includes(m.provider),
	isUsingOAuth: (m) => logins.includes(m.provider),
});

/** A fresh extension instance. `env` is the whole env the mode is judged from; `agents` is the user's xiegent-task.json agents. */
async function instance({ env = {}, registry = fakeRegistry(), agents = SHIPPED.agents, autoReview = false, cwd = tmp } = {}) {
	const agentDir = tmpDir("xg-quality-agent-");
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ ...SHIPPED, agents }));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	if (autoReview) {
		delete process.env.XIEGENT_AUTO_REVIEW;
		delete globalThis[Symbol.for("xiegent.auto-review.v1")];
	}
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	const logs = [];
	const messages = [];
	factory(
		{
			on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
			registerTool: (t) => (tools[t.name] = t),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: async (m) => void messages.push(m),
		},
		{
			sessionRoot: tmpDir("xg-quality-sess-"),
			...(autoReview ? {} : { autoReview: false }),
			roleRouting: { env, tablePath: TABLE_PATH, shippedConfigPath: SHIPPED_PATH, log: (l) => logs.push(l) },
		},
	);
	const ctx = { hasUI: autoReview, mode: autoReview ? "tui" : "print", ui: { notify() {}, setWidget() {} }, cwd, modelRegistry: registry, sessionManager: { getSessionId: () => `parent-${copies}` } };
	await Promise.all((handlers.session_start ?? []).map((h) => h({ reason: "startup" }, ctx)));
	return { tools, ctx, logs, messages, shutdown: () => Promise.all((handlers.session_shutdown ?? []).map((h) => h({ reason: "quit" }, ctx))) };
}
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
/** A git repository with a committed app.ts: the implementer edits it and the auto review loop reviews the change. */
const makeRepo = () => {
	const dir = tmpDir("xg-quality-repo-");
	fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 1;\n");
	git(dir, "init", "-q");
	git(dir, "add", "app.ts");
	git(dir, "commit", "-q", "-m", "base");
	return dir;
};
const calls = () => (fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").split("\n").filter(Boolean) : []);
/**
 * Runs one implementer task of `role` that edits app.ts with auto review on, and returns the --model of every child from
 * the implementer `impl` on, once `n` ran (a late child of an earlier loop in the same instance is left out).
 */
async function reviewed(t, role, extra, n, impl) {
	fs.rmSync(callsFile, { force: true });
	const tail = () => {
		const c = calls();
		const i = c.indexOf(impl);
		return i < 0 ? [] : c.slice(i, i + n);
	};
	await t.tools.task.execute("call", { description: "edit app", prompt: brief(role), subagent_type: role, files: ["app.ts"], single_reason: "one small edit that cannot be split further", ...extra }, undefined, undefined, t.ctx);
	for (const end = Date.now() + 20000; tail().length < n; ) {
		if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(calls())}`);
		await new Promise((r) => setTimeout(r, 40));
	}
	await new Promise((r) => setTimeout(r, 400));
	return tail();
}
const brief = (role) => [...BRIEF_COMMON_FIELDS, ...(BRIEF_ROLE_FIELDS[role] ?? [])].map((f) => `[${f}] look around the fixture`).join("\n");
/** Runs one task of `role` and returns its child state and the --model of every child it started. */
async function started(t, role, extra = {}) {
	fs.rmSync(callsFile, { force: true });
	const res = await t.tools.task.execute("call", { description: "look", prompt: brief(role), subagent_type: role, single_reason: "one small lookup that cannot be split further", ...extra }, undefined, undefined, t.ctx);
	return { calls: calls(), state: res.details?.children?.[0] };
}
/** Runs one task of `role` and returns the --model of every child it started, in order. */
async function spawned(t, role, extra = {}) {
	fs.rmSync(callsFile, { force: true });
	await t.tools.task.execute("call", { description: "look", prompt: brief(role), subagent_type: role, single_reason: "one small lookup that cannot be split further", ...extra }, undefined, undefined, t.ctx);
	return fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").split("\n").filter(Boolean) : [];
}

// ---------------------------------------------------------------- Requirement 1: the role table

test("Scenario 1-1: mode A backend without hard starts on Sonnet; while Sonnet rests on a limit the next backend starts on Sol", async () => {
	fs.rmSync(failFile, { force: true });
	const t = await instance();
	assert.deepEqual(await spawned(t, "backend"), [SONNET]);
	fs.writeFileSync(failFile, `${SONNET}\n`);
	try {
		assert.equal((await spawned(t, "backend"))[0], SONNET, "the 429 that puts Sonnet to rest");
		assert.deepEqual(await spawned(t, "backend"), [SOL], "Sonnet rests: Sol is the next candidate");
	} finally {
		fs.rmSync(failFile, { force: true });
	}
	assert.match(t.logs[0], /^role-model backend \(other\): anthropic\/claude-sonnet-5-5$/);
});

test("Scenario 1-2: frontend hard has Sonnet as its only candidate", async () => {
	const t = await instance();
	assert.deepEqual(await spawned(t, "frontend", { hard: true }), [SONNET]);
	assert.deepEqual(t.logs, ["role-model frontend (hard): anthropic/claude-sonnet-5-5"]);
	// Without an anthropic login the table has nothing else to offer: the one skipped candidate is Sonnet.
	const noAnthropic = await instance({ registry: fakeRegistry(["openai", "commandcode"]) });
	await spawned(noAnthropic, "frontend", { hard: true });
	assert.deepEqual(noAnthropic.logs, ["role-model frontend (hard): no usable candidate; skipped claude-sonnet-5-5: no-login; using the xiegent-task.json mapping"]);
});

test("Scenario 1-3: devops starts on the Codex account's gpt-6.1-terra; without an openai login it is Sonnet", async () => {
	const t = await instance();
	assert.deepEqual(await spawned(t, "devops"), [TERRA]);
	assert.match(t.logs[0], /^role-model devops \(other\): openai\/gpt-6\.1-terra$/);
	const noOpenai = await instance({ registry: fakeRegistry(["anthropic", "commandcode"]) });
	assert.deepEqual(await spawned(noOpenai, "devops", { hard: true }), [SONNET]);
});

// ---------------------------------------------------------------- Requirement 3: mode B routes through the table too

test("Scenario 3-1: mode B (ORCA_PANE_KEY only, no overlay) starts backend without hard on Sonnet and logs one route line", async () => {
	const t = await instance({ env: { ORCA_PANE_KEY: "pane-1" } });
	assert.deepEqual(await spawned(t, "backend"), [SONNET]);
	assert.deepEqual(t.logs, ["role-model backend (other): anthropic/claude-sonnet-5-5"]);
});

test("Scenario 3-2: a worker signal in the pane (mode C) or a bot token (mode D) keeps the xiegent-task.json mapping", async () => {
	for (const env of [{ ORCA_PANE_KEY: "pane-1", ORCA_DISPATCH_ID: "ctx_1" }, { ORCA_BOT_TOOLS_TOKEN: "t" }, { ORCA_PANE_KEY: "pane-1", ORCA_BOT_TOOLS_TOKEN: "t" }]) {
		const t = await instance({ env });
		assert.deepEqual(await spawned(t, "backend"), [OPUS], JSON.stringify(env));
		assert.deepEqual(t.logs, [], `${JSON.stringify(env)} logs no route line`);
	}
});

test("Scenario 3-3: mode B with the user's overlay setting backend's model uses the overlay's model", async () => {
	const agents = { ...SHIPPED.agents, backend: { ...SHIPPED.agents.backend, model: SOL } };
	const t = await instance({ env: { ORCA_PANE_KEY: "pane-1" }, agents });
	assert.deepEqual(await spawned(t, "backend"), [SOL]);
	assert.match(t.logs.join("\n"), /role-model backend: your xiegent-task\.json sets this role's model; using it/);
});

// ---------------------------------------------------------------- Requirement 2: Opus:Astra 4:1 turn

test("Scenario 2-1: from turn 0, five mixed planner/backend/debugger hard children start Opus x4, then Astra", async () => {
	presetTurn(0);
	const t = await instance();
	const firsts = [];
	for (const role of ["planner", "backend", "debugger", "backend", "planner"]) firsts.push((await spawned(t, role, { hard: true }))[0]);
	assert.deepEqual(firsts, [OPUS, OPUS, OPUS, OPUS, ASTRA]);
	assert.equal(globalThis[TURN].next, 5, "one turn per new hard child");
	assert.deepEqual(await spawned(t, "backend"), [SONNET], "a child without hard takes no turn");
	assert.equal(globalThis[TURN].next, 5);
});

test("Scenario 2-2: on Astra's turn while Astra rests on every Codex account, the child starts on Opus and the turn moves one step", async () => {
	presetTurn(4);
	const t = await instance();
	fs.writeFileSync(failFile, `${ASTRA}\n`);
	try {
		assert.deepEqual(await spawned(t, "backend", { hard: true }), [ASTRA, OPUS], "the 429 that puts Astra to rest");
	} finally {
		fs.rmSync(failFile, { force: true });
	}
	presetTurn(9);
	assert.deepEqual(await spawned(t, "debugger", { hard: true }), [OPUS]);
	assert.equal(globalThis[TURN].next, 10);
	assert.match(t.logs.join("\n"), /gpt-6\.2-astra: limit-rest/);
});

// ---------------------------------------------------------------- Requirement 4: the reviewer is an upper model of another company

test("Scenario 4-1: mode B, Opus implementation, the auto reviewer is Astra on the Codex account (never Sonnet)", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${OPUS}\n`);
	const t = await instance({ env: { ORCA_PANE_KEY: "pane-1" }, autoReview: true, cwd: makeRepo() });
	try {
		assert.deepEqual(await reviewed(t, "backend", { hard: true }, 2, OPUS), [OPUS, ASTRA]);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
	}
});

test("Scenario 4-3: Astra implementation, the auto reviewer is Opus", async () => {
	presetTurn(4);
	fs.writeFileSync(editFile, `${ASTRA}\n`);
	const t = await instance({ autoReview: true, cwd: makeRepo() });
	try {
		assert.deepEqual(await reviewed(t, "backend", { hard: true }, 2, ASTRA), [ASTRA, OPUS]);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
	}
});

test("Scenario 4-4 and 4-2: a 429 on the auto reviewer moves to the next upper model (not Sonnet); with Astra resting a Sonnet implementation gets Opus, 독립성 낮음", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${OPUS}\n${SONNET}\n`);
	fs.writeFileSync(failFile, `${ASTRA}\n`);
	const t = await instance({ autoReview: true, cwd: makeRepo() });
	try {
		// 4-4: Opus implementation -> Astra (429) -> Fable: Neon cannot read the repository and Opus is the implementation's model.
		assert.deepEqual(await reviewed(t, "backend", { hard: true }, 3, OPUS), [OPUS, ASTRA, FABLE]);
		// 4-2: Astra now rests on its only Codex account. Loop 1 settles first; app.ts goes back to its base text so Sonnet's edit is a change.
		await new Promise((r) => setTimeout(r, 2500));
		fs.writeFileSync(path.join(t.ctx.cwd, "app.ts"), "export const x = 1;\n");
		assert.deepEqual(await reviewed(t, "frontend", {}, 2, SONNET), [SONNET, OPUS]);
		assert.match(t.logs.join("\n"), /role-model reviewer \(other\): anthropic\/claude-opus-5-5; implementation anthropic -> reviewer anthropic; 독립성 낮음/);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
		fs.rmSync(failFile, { force: true });
	}
});

// ---------------------------------------------------------------- review findings (cross review of 443901f)


test("Finding 5: no usable upper model for the auto review: DeepSeek as the last resort (독립성 낮음), never Sonnet", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${OPUS}\n`);
	// Only anthropic is logged in and Fable is unknown: Astra and DeepSeek have no login, Neon cannot read the repository.
	const t = await instance({ autoReview: true, cwd: makeRepo(), registry: fakeRegistry(["anthropic"], ["claude-fable-5-2"]) });
	try {
		const got = await reviewed(t, "backend", { hard: true }, 2, OPUS);
		assert.deepEqual(got, [OPUS, "commandcode/deepseek/deepseek-v4.1-flash-fast"]);
		assert.match(t.logs.join("\n"), /role-model reviewer \(other\): commandcode\/deepseek\/deepseek-v4\.1-flash-fast; 독립성 낮음: no usable upper model/);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
	}
});

// ---------------------------------------------------------------- review findings (cross review of the branch, 9e1382a)

const DEEPSEEK = "commandcode/deepseek/deepseek-v4.1-flash-fast";

test("Branch finding 1: a hard session that moved off Astra on an error resumes on the model it last ran on (Astra is not resting)", async () => {
	presetTurn(4);
	const t = await instance();
	fs.writeFileSync(errorFile, `${ASTRA}\n`);
	let first;
	try {
		first = await started(t, "backend", { hard: true });
		assert.deepEqual(first.calls, [ASTRA, OPUS]);
	} finally {
		fs.rmSync(errorFile, { force: true });
	}
	const again = await started(t, "backend", { hard: true, resume: first.state.resumeKey });
	assert.deepEqual(again.calls, [OPUS]);
});

test("Branch finding 2: a hard planner session on Opus resumed without hard hands a 429 over to Astra (one account each)", async () => {
	presetTurn(0);
	const t = await instance();
	const first = await started(t, "planner", { hard: true });
	assert.deepEqual(first.calls, [OPUS]);
	fs.writeFileSync(failFile, `${OPUS}\n`);
	try {
		const again = await started(t, "planner", { resume: first.state.resumeKey });
		assert.deepEqual(again.calls, [OPUS, ASTRA]);
	} finally {
		fs.rmSync(failFile, { force: true });
	}
});

test("Branch finding 3: a recorded Opus without a login now is not forced on resume: the hard session resumes on Astra and says why", async () => {
	presetTurn(0);
	const logins = ["anthropic", "openai", "commandcode"];
	const t = await instance({ registry: fakeRegistry(logins) });
	const first = await started(t, "backend", { hard: true });
	assert.deepEqual(first.calls, [OPUS]);
	logins.splice(logins.indexOf("anthropic"), 1);
	const again = await started(t, "backend", { hard: true, resume: first.state.resumeKey });
	assert.deepEqual(again.calls, [ASTRA]);
	assert.match(t.logs.join("\n"), /role-model backend \(resume\): recorded model anthropic\/claude-opus-5-5 is not usable now/);
});

test("Branch finding 4: registering a scheduled hard child takes no Opus:Astra turn (only the firing does)", async () => {
	presetTurn(4);
	const t = await instance();
	Object.assign(t.ctx, { hasUI: true, mode: "tui" }); // a schedule needs an interactive session
	try {
		await t.tools.task.execute("call", { description: "later", prompt: brief("backend"), subagent_type: "backend", hard: true, single_reason: "one small change that cannot be split further", schedule: "+10m" }, undefined, undefined, t.ctx);
		assert.equal(globalThis[TURN].next, 4);
	} finally {
		await t.shutdown();
	}
});

test("Route shown: the auto reviewer of a Sonnet implementation that falls to Opus says why on its route (Astra skipped, 독립성 낮음)", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${SONNET}\n`);
	// Mode B as in the Orca pane; Astra has no login and the auto review leaves agy out, so the same company's Opus reviews
	// (Requirement 4, step 2). Before the fix the reason reached stderr only (2026-12-05: the real auto reviewer ran on Opus).
	const t = await instance({ env: { ORCA_PANE_KEY: "pane-1" }, registry: fakeRegistry(["anthropic", "commandcode"]), autoReview: true, cwd: makeRepo() });
	try {
		const got = await reviewed(t, "backend", {}, 2, SONNET);
		assert.deepEqual(got, [SONNET, OPUS]);
		let route = "";
		for (let n = 1; n <= 300 && !route; n++) {
			const r = await t.tools.task_output.execute("call", { task_id: `t${n}` }).catch(() => undefined);
			const text = r?.content?.[0]?.text ?? "";
			if (/auto-review: edit app/.test(text) && /route:/.test(text)) route = text;
		}
		assert.match(route, /독립성 낮음/);
		assert.match(route, /skipped gpt-6\.2-astra: no-login/);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
	}
});

test("Route shown only on a detour: a Sonnet implementation reviewed by Astra as usual adds no route line", async () => {
	presetTurn(0);
	const t = await instance({ env: { ORCA_PANE_KEY: "pane-1" } });
	try {
		const got = await started(t, "reviewer", { impl_model: SONNET });
		assert.deepEqual(got.calls, [ASTRA]);
		assert.doesNotMatch(got.state.route ?? "", /role-model/);
	} finally {
		await t.shutdown();
	}
});

test("Branch finding 5: a reviewer session recorded on the implementation's own model resumes on another company's upper model", async () => {
	presetTurn(0);
	const t = await instance();
	const first = await started(t, "reviewer", { impl_model: ASTRA });
	assert.deepEqual(first.calls, [OPUS]);
	const again = await started(t, "reviewer", { impl_model: OPUS, resume: first.state.resumeKey });
	assert.deepEqual(again.calls, [ASTRA]);
});

test("#164-1: a reviewer session on Opus resumed for a Sonnet implementation moves to Astra (another company) while Astra can run", async () => {
	presetTurn(0);
	const t = await instance();
	const first = await started(t, "reviewer", { impl_model: ASTRA });
	assert.deepEqual(first.calls, [OPUS]);
	// Opus is only a same-company stand-in for a Sonnet implementation (독립성 낮음): the recorded model is not kept.
	const again = await started(t, "reviewer", { impl_model: SONNET, resume: first.state.resumeKey });
	assert.deepEqual(again.calls, [ASTRA]);
});

test("#164-1 review: a resumed reviewer never moves to agy (no session there): the recorded Opus stays, or the first model that can continue starts", async () => {
	presetTurn(0);
	// A fake agy that only records that it ran and fails: a resumed reviewer must not reach it (agy gets no session).
	const fakeAgy = path.join(tmp, "fake-agy.mjs");
	fs.writeFileSync(fakeAgy, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(callsFile)}, "agy\\n");\nprocess.exit(1);\n`);
	const savedAgy = process.env.XIEGENT_AGY_BIN;
	process.env.XIEGENT_AGY_BIN = fakeAgy;
	try {
		const t = await instance();
		const opusSession = await started(t, "reviewer", { impl_model: ASTRA });
		assert.deepEqual(opusSession.calls, [OPUS]);
		// Astra rests after a 429 (as in Scenario 2-2): Neon (agy) is the only other company's upper model left.
		presetTurn(4);
		fs.writeFileSync(failFile, `${ASTRA}\n`);
		try {
			assert.deepEqual(await spawned(t, "backend", { hard: true }), [ASTRA, OPUS]);
		} finally {
			fs.rmSync(failFile, { force: true });
		}
		// Sonnet implementation: the recorded Opus (a same-company stand-in) is kept rather than a session agy cannot continue.
		const keep = await started(t, "reviewer", { impl_model: SONNET, resume: opusSession.state.resumeKey });
		assert.deepEqual(keep.calls, [OPUS]);
		// Opus implementation: the recorded Opus is the implementation's own model; the reviewer starts on Fable, not on Neon.
		const moved = await started(t, "reviewer", { impl_model: OPUS, resume: opusSession.state.resumeKey });
		assert.deepEqual(moved.calls, [FABLE]);
		assert.match(t.logs.join("\n"), /role-model reviewer \(resume\): recorded model anthropic\/claude-opus-5-5 is not usable now; starting on anthropic\/claude-fable-5-2/);
		// Only DeepSeek (the last resort, a pi child that keeps the session) and Neon can run: the reviewer goes on DeepSeek.
		const lastResort = await started({ ...t, ctx: { ...t.ctx, modelRegistry: fakeRegistry(["commandcode"]) } }, "reviewer", { impl_model: SONNET, resume: opusSession.state.resumeKey });
		assert.deepEqual(lastResort.calls, [DEEPSEEK]);
		assert.match(t.logs.join("\n"), /role-model reviewer \(resume\): recorded model \S+ is not usable now; starting on commandcode\/deepseek\/deepseek-v4\.1-flash-fast/);
		// Only Neon can run (no login at all): the resume is refused with the reason, and agy never starts.
		fs.rmSync(callsFile, { force: true });
		const onlyAgy = { ...t.ctx, modelRegistry: fakeRegistry([]) };
		await assert.rejects(
			() => t.tools.task.execute("call", { description: "look", prompt: brief("reviewer"), subagent_type: "reviewer", impl_model: SONNET, resume: opusSession.state.resumeKey }, undefined, undefined, onlyAgy),
			/cannot continue its conversation: the only reviewer model that can run now is agy\/gemini-4-neon-xhigh/,
		);
		assert.deepEqual(calls(), [], "no child started, agy least of all");
	} finally {
		if (savedAgy === undefined) delete process.env.XIEGENT_AGY_BIN;
		else process.env.XIEGENT_AGY_BIN = savedAgy;
	}
});

test("#164-2: the fix round's implementer moved DeepSeek -> Astra; the kept Opus reviewer's 429 never hands round 2 to Astra", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${DEEPSEEK}\n${ASTRA}\n`);
	fs.writeFileSync(failOnceFile, `${OPUS}\n`);
	fs.writeFileSync(limitAfterFailFile, `${DEEPSEEK}\n${OPUS}\n`);
	fs.rmSync(failMarker, { force: true });
	// The user's overlay: backend on DeepSeek with Astra as its fallback, so a 429 in the fix round moves the implementation to Astra.
	const agents = { ...SHIPPED.agents, backend: { model: DEEPSEEK, fallback: [ASTRA], thinking: "low" } };
	const t = await instance({ agents, autoReview: true, cwd: makeRepo() });
	try {
		// DeepSeek edits, Opus reviews FAIL, the fix round's DeepSeek hits 429 and Astra edits, round 2's Opus (kept: no clash with
		// Astra) hits 429 and the review moves on. The reviewer's candidates were made for DeepSeek (Opus, Astra, Fable).
		const got = await reviewed(t, "backend", {}, 6, DEEPSEEK);
		assert.deepEqual(got.slice(0, 5), [DEEPSEEK, OPUS, DEEPSEEK, ASTRA, OPUS], JSON.stringify(got));
		assert.notEqual(got[5], ASTRA, `Astra reviewed its own fix: ${JSON.stringify(got)}`);
		assert.equal(got[5], FABLE, JSON.stringify(got));
	} finally {
		await t.shutdown();
		for (const f of [editFile, failOnceFile, limitAfterFailFile, failMarker]) fs.rmSync(f, { force: true });
	}
});

/** Runs `fn` with a fake agy (XIEGENT_AGY_BIN) that only records "agy" in the calls and fails: no real agy ever starts. */
async function withFakeAgy(fn) {
	const fakeAgy = path.join(tmp, "fake-agy-record.mjs");
	fs.writeFileSync(fakeAgy, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(callsFile)}, "agy\\n");\nprocess.exit(1);\n`);
	const saved = process.env.XIEGENT_AGY_BIN;
	process.env.XIEGENT_AGY_BIN = fakeAgy;
	try {
		return await fn();
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_AGY_BIN;
		else process.env.XIEGENT_AGY_BIN = saved;
	}
}

test("#164 medium 1: a hard planner session that started on Astra (its turn) resumed without hard hands Astra's 429 over to Opus", async () => {
	presetTurn(4);
	const t = await instance();
	const first = await started(t, "planner", { hard: true });
	assert.deepEqual(first.calls, [ASTRA]);
	fs.writeFileSync(failFile, `${ASTRA}\n`);
	try {
		const again = await started(t, "planner", { resume: first.state.resumeKey });
		assert.deepEqual(again.calls, [ASTRA, OPUS]);
	} finally {
		fs.rmSync(failFile, { force: true });
	}
});


test("#164 low 1: a reviewer resumed without impl_model keeps its recorded model and its route says 독립성 낮음", async () => {
	presetTurn(0);
	const t = await instance();
	const first = await started(t, "reviewer", { impl_model: ASTRA });
	assert.deepEqual(first.calls, [OPUS]);
	const again = await started(t, "reviewer", { resume: first.state.resumeKey });
	assert.deepEqual(again.calls, [OPUS]);
	assert.match(t.logs.join("\n"), /role-model reviewer \(resume\): recorded model anthropic\/claude-opus-5-5 kept \(독립성 낮음: 구현 모델 모름\)/);
});

test("#164 low 2: a resumed reviewer's 429 is never handed over to agy (it keeps no session)", async () => {
	presetTurn(0);
	await withFakeAgy(async () => {
		const t = await instance();
		// Opus implementation: Astra reviews; its limit candidates are Astra, Neon (agy), then Fable and DeepSeek (독립성 낮음).
		const first = await started(t, "reviewer", { impl_model: OPUS });
		assert.deepEqual(first.calls, [ASTRA]);
		fs.writeFileSync(failFile, `${ASTRA}\n`);
		try {
			const again = await started(t, "reviewer", { impl_model: OPUS, resume: first.state.resumeKey });
			assert.deepEqual(again.calls, [ASTRA, FABLE]);
		} finally {
			fs.rmSync(failFile, { force: true });
		}
	});
});

test("Branch finding 6: an auto review of a DeepSeek implementation with no usable upper model starts no reviewer (never Sonnet)", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${DEEPSEEK}\n`);
	// The user's overlay puts backend on DeepSeek; Opus and Fable are unknown, Astra has no login, Neon cannot read the repository.
	const agents = { ...SHIPPED.agents, backend: { model: DEEPSEEK, thinking: "low" } };
	const t = await instance({ agents, autoReview: true, cwd: makeRepo(), registry: fakeRegistry(["anthropic", "commandcode"], ["claude-opus-5-5", "claude-fable-5-2"]) });
	try {
		assert.deepEqual(await reviewed(t, "backend", {}, 1, DEEPSEEK), [DEEPSEEK]);
		await new Promise((r) => setTimeout(r, 2500));
		assert.deepEqual(calls(), [DEEPSEEK], "no reviewer child starts, Sonnet least of all");
		assert.match(t.logs.join("\n"), /auto-review: No usable reviewer/);
		// Regression 1 (review of afa937a): the loop ends at once with the reason instead of holding the result for 45 minutes.
		assert.match(JSON.stringify(t.messages), /ESCALATED \(no usable reviewer/);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
	}
});


test("Regression 7: mode D still resumes on the planned model, not the last one (only the table modes changed)", async () => {
	presetTurn(0);
	const t = await instance({ env: { ORCA_BOT_TOOLS_TOKEN: "bot-token" } });
	fs.writeFileSync(errorFile, `${OPUS}\n`);
	let first;
	try {
		first = await started(t, "backend");
		assert.deepEqual(first.calls, [OPUS, SONNET]);
	} finally {
		fs.rmSync(errorFile, { force: true });
	}
	const again = await started(t, "backend", { resume: first.state.resumeKey });
	assert.deepEqual(again.calls, [OPUS]);
});

test("Regression 4b: mode D, an implementer account the user names (anthropic-work) stays on a fix round restored from disk", async () => {
	presetTurn(0);
	const A2 = "anthropic-work/claude-opus-5-5";
	fs.writeFileSync(editFile, `${A2}\n`);
	// Mode D keeps the configured reviewer (only the table modes pick another company's upper model): it answers FAIL once.
	fs.writeFileSync(failOnceFile, `${ASTRA}\n${SONNET}\n`);
	fs.rmSync(failMarker, { force: true });
	// No isUsingOAuth (no rotation); both Anthropic accounts and the reviewer's company are logged in.
	const logins = ["anthropic", "anthropic-work", "openai", "commandcode"];
	const registry = {
		find: (p, id) => (logins.includes(p) && id ? { provider: p, id } : undefined),
		hasConfiguredAuth: (m) => logins.includes(m.provider),
	};
	const agents = { ...SHIPPED.agents, backend: { model: A2, thinking: "low" } };
	const t = await instance({ env: { ORCA_BOT_TOOLS_TOKEN: "bot-token" }, agents, autoReview: true, cwd: makeRepo(), registry });
	try {
		const got = await reviewed(t, "backend", {}, 3, A2);
		assert.deepEqual([got[0], got[2]], [A2, A2], JSON.stringify(got));
	} finally {
		await t.shutdown();
		for (const f of [editFile, failOnceFile, failMarker]) fs.rmSync(f, { force: true });
	}
});

test("Regression 7b: mode B with the user's overlay, a session that ended on the named fallback account resumes there", async () => {
	presetTurn(0);
	const A2 = "anthropic-work/claude-opus-5-5";
	const agents = { ...SHIPPED.agents, backend: { model: ASTRA, fallback: [A2] } };
	const t = await instance({ env: { ORCA_PANE_KEY: "pane-1" }, agents, registry: fakeRegistry(["anthropic", "anthropic-work", "openai", "commandcode"]) });
	fs.writeFileSync(errorFile, `${ASTRA}\n`);
	let first;
	try {
		first = await started(t, "backend");
		assert.equal(first.calls.at(-1), A2, JSON.stringify(first.calls));
	} finally {
		fs.rmSync(errorFile, { force: true });
	}
	const again = await started(t, "backend", { resume: first.state.resumeKey });
	assert.deepEqual(again.calls, [A2]);
});

test("Branch finding 7: the fix round's implementer moved onto Astra, so round 2 is reviewed by another model than Astra", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${OPUS}\n${ASTRA}\n`);
	fs.writeFileSync(failOnceFile, `${ASTRA}\n`);
	fs.writeFileSync(limitAfterFailFile, `${OPUS}\n`);
	fs.rmSync(failMarker, { force: true });
	const t = await instance({ autoReview: true, cwd: makeRepo() });
	try {
		// Opus edits, Astra reviews FAIL, the fix round's Opus hits 429 and Astra takes over, then round 2 needs a new reviewer.
		const got = await reviewed(t, "backend", { hard: true }, 5, OPUS);
		assert.deepEqual(got.slice(0, 4), [OPUS, ASTRA, OPUS, ASTRA], JSON.stringify(got));
		assert.notEqual(got[4], ASTRA, JSON.stringify(got));
		assert.equal(got[4], FABLE, "Opus rests after its 429; Fable is the next upper model of another company");
	} finally {
		await t.shutdown();
		for (const f of [editFile, failOnceFile, limitAfterFailFile, failMarker]) fs.rmSync(f, { force: true });
	}
});
