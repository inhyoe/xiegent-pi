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
import { usageJson, usageStart, USAGE_END } from "./fake-agy-usage.mjs";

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
// The table before the 2026-12-11 role-mapping change: the tests of Opus:Astra 4:1 hard turns and hard-session resume
// handoff mechanics read it, because the shipped table no longer puts Opus or Astra on coding/planning roles.
const BEFORE_2026_12_11_TABLE = path.join(tmp, "role-model-table.before-2026-12-11.json");
fs.writeFileSync(BEFORE_2026_12_11_TABLE, JSON.stringify(withOpenaiRefs(JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, "..", "tests", "fixtures", "role-model-table.before-2026-12-11.json"), "utf8")))));
// The table before the 2026-12-09 owner decision (review = Opus or Fable): the tests of the multi-company reviewer chain (Astra, Neon,
// DeepSeek) read it; they are about that behavior of role-routing.ts, which the shipped table no longer reaches.
const REVIEW_TABLE = path.join(tmp, "role-model-table.review-chain.json");
fs.writeFileSync(REVIEW_TABLE, JSON.stringify(withOpenaiRefs(JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, "..", "tests", "fixtures", "role-model-table.before-opus-fable.json"), "utf8")))));
const SOLO_TABLE = path.join(tmp, "solo-review-table.json");
const soloTable = JSON.parse(fs.readFileSync(REVIEW_TABLE, "utf8"));
soloTable.roles.verifier.other = [];
fs.writeFileSync(SOLO_TABLE, JSON.stringify(soloTable));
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
// A model in reviewFixFile writes fix.ts (a new file), so a reviewer's own fixes change the tree even after the implementer's app.ts edit.
const reviewFixFile = path.join(tmp, "review-fix-models.txt");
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
		`if (listed(${JSON.stringify(reviewFixFile)})) writeFileSync(join(process.cwd(), "fix.ts"), "export const fixedBy = " + JSON.stringify(model) + ";\\n");\n` +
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
async function instance({ env = {}, registry = fakeRegistry(), agents = SHIPPED.agents, autoReview = false, cwd = tmp, tablePath = TABLE_PATH } = {}) {
	const agentDir = tmpDir("xg-quality-agent-");
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ ...SHIPPED, agents }));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	if (autoReview) {
		process.env.XIEGENT_AUTO_REVIEW = "on";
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
			roleRouting: { env, tablePath, shippedConfigPath: SHIPPED_PATH, log: (l) => logs.push(l) },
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
 * the implementer `impl` on, once `n` ran (or the notification arrives when `n` is null).
 */
async function reviewed(t, role, extra, n, impl) {
	fs.rmSync(callsFile, { force: true });
	const tail = () => {
		const c = calls();
		const i = c.indexOf(impl);
		return i < 0 ? [] : c.slice(i, n === null ? undefined : i + n);
	};
	const started = await t.tools.task.execute("call", { description: "edit app", prompt: brief(role), subagent_type: role, files: ["app.ts"], single_reason: "one small edit that cannot be split further", ...extra }, undefined, undefined, t.ctx);
	const notified = () => t.messages.some(m => m.content.includes(`<task-notification task_id="${started.details.background[0]}"`));
	for (const end = Date.now() + 60000; n === null ? !notified() : tail().length < n; ) {
		if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(calls())}`);
		await new Promise((r) => setTimeout(r, 40));
	}
	await new Promise((r) => setTimeout(r, 400));
	return tail();
}
const brief = (role) => [...BRIEF_COMMON_FIELDS, ...(BRIEF_ROLE_FIELDS[role] ?? [])].map((f) => `[${f}] look around the fixture`).join("\n");
const HOOKS_KEY = Symbol.for("xiegent.task.accountHooks.v1");
/**
 * `<base>` and `<base>-2` for each base, through the account hooks a private overlay registers (extensions/xiegent-task/account-hooks.ts).
 * A fixed-order stand-in, not the overlay's algorithm: a new child takes the next account (the first one first), a continued session
 * starts on the account it last ran on (else the first usable one after it). `next` is the rotation per base (preset it), `restore` removes the hooks.
 */
const twoAccounts = (...bases) => {
	const accounts = new Map(bases.map((b) => [`${b}-2`, b]));
	const next = new Map(bases.map((b) => [b, 0]));
	const pinned = new Map();
	const split = (ref) => (ref.indexOf("/") > 0 && ref.indexOf("/") < ref.length - 1 ? [ref.slice(0, ref.indexOf("/")), ref.slice(ref.indexOf("/") + 1)] : undefined);
	const baseOf = (p) => accounts.get(p) ?? (bases.includes(p) ? p : undefined);
	const accountsOf = (base) => [base, ...[...accounts].filter(([, b]) => b === base).map(([name]) => name)];
	globalThis[HOOKS_KEY] = {
		readAccounts: () => accounts,
		accountsOf,
		accountGroupOf: (ref) => {
			const r = split(ref);
			const b = r && baseOf(r[0]);
			return b ? `${b}/${r[1]}` : undefined;
		},
		pinSession: (key, model) => void pinned.set(key, model.slice(0, model.indexOf("/"))),
		spreadChain(spec, o) {
			const taken = new Map();
			const move = o.move ?? ((m) => m);
			const variants = (ref) => {
				const r = split(ref);
				if (!r || r[0] === "agy" || !o.accounts) return [move(ref)];
				if (accounts.has(r[0])) return [ref];
				const all = accountsOf(r[0]);
				const list = all.length < 2 ? [] : all.filter((a) => o.usable(`${a}/${r[1]}`));
				if (list.length < 2) return [move(ref)];
				const pin = o.resumed ? pinned.get(o.resumed) : undefined;
				const continued = pin !== undefined && baseOf(pin) === r[0];
				let k = 0;
				if (continued) {
					for (let s = 0; s < all.length; s++) {
						const at = list.indexOf(all[(all.indexOf(pin) + s) % all.length]);
						if (at >= 0) { k = at; break; }
					}
				} else {
					if (!taken.has(r[0])) { taken.set(r[0], next.get(r[0]) ?? 0); next.set(r[0], taken.get(r[0]) + 1); }
					k = taken.get(r[0]) % list.length;
				}
				const ordered = [...list.slice(k), ...list.slice(0, k)];
				o.note?.(`account ${r[0]}/${r[1]}: ${ordered[0]} (${k + 1}/${list.length}, ${continued ? "continued" : "new"})`);
				return ordered.map((a) => `${a}/${r[1]}`);
			};
			const chain = [...new Set([spec.model, ...(spec.fallback ?? [])].filter((m) => typeof m === "string" && m !== "").flatMap(variants))];
			const spreadList = (list) => list.flatMap((c) => variants(c.model).map((m) => ({ ...c, model: m }))).filter((c, i, all) => all.findIndex((x) => x.model === c.model) === i);
			const route = spec.limitRoute;
			return {
				...(spec.model !== undefined || chain.length > 0 ? { model: chain[0] } : {}),
				...(spec.fallback !== undefined || chain.length > 1 ? { fallback: chain.slice(1) } : {}),
				...(route ? { limitRoute: { ...route, candidates: spreadList(route.candidates), ...(route.fallback ? { fallback: spreadList(route.fallback) } : {}) } } : {}),
			};
		},
	};
	return { next, restore: () => void delete globalThis[HOOKS_KEY] };
};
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

test("native Neon runs a writing role without an agy write grant or an effort suffix", async () => {
	const t = await instance({ registry: fakeRegistry(["google-ai-ultra", "anthropic"]) });
	for (const role of ["backend", "debugger"]) assert.deepEqual(await spawned(t, role), ["google-ai-ultra/gemini-4-neon"]);
});

test("Scenario 1-1: mode A backend without hard starts on Sol; while Sol rests on a limit the next backend starts on Sonnet", async () => {
	fs.rmSync(failFile, { force: true });
	const t = await instance();
	assert.deepEqual(await spawned(t, "backend"), [SOL]);
	fs.writeFileSync(failFile, `${SOL}\n`);
	try {
		assert.equal((await spawned(t, "backend"))[0], SOL, "the 429 that puts Sol to rest");
		assert.deepEqual(await spawned(t, "backend"), [SONNET], "Sol rests and Neon is unavailable: Sonnet is the next candidate");
		assert.match(t.logs.filter((line) => line.startsWith("role-model backend ")).at(-1), /skipped gpt-6\.2-sol: limit-rest, gemini-4-neon: unknown-model$/, "Sol rests and Neon is skipped before Sonnet");
	} finally {
		fs.rmSync(failFile, { force: true });
	}
	assert.match(t.logs[0], /^role-model backend \(other\): openai\/gpt-6\.2-sol$/);
});

test("Scenario 1-2: frontend hard prefers Sonnet and falls back to Neon; without either login it falls back to xiegent-task.json", async () => {
	const t = await instance();
	assert.deepEqual(await spawned(t, "frontend", { hard: true }), [SONNET]);
	assert.deepEqual(t.logs, ["role-model frontend (hard): anthropic/claude-sonnet-5-5"]);
	// Without anthropic, Neon is the second candidate when google-ai-ultra is logged in.
	const onlyGoogle = await instance({ registry: fakeRegistry(["google-ai-ultra"]) });
	assert.deepEqual(await spawned(onlyGoogle, "frontend", { hard: true }), ["google-ai-ultra/gemini-4-neon"]);
	// Without anthropic or google-ai-ultra the table has nothing else to offer.
	const noAnthropic = await instance({ registry: fakeRegistry(["openai", "commandcode"]) });
	await spawned(noAnthropic, "frontend", { hard: true });
	assert.deepEqual(noAnthropic.logs, ["role-model frontend (hard): no usable candidate; skipped claude-sonnet-5-5: no-login, gemini-4-neon: unknown-model; using the xiegent-task.json mapping"]);
});

test("Scenario 1-3: devops starts on the Codex account's gpt-6.1-terra; without an openai login it is Sonnet", async () => {
	const t = await instance();
	assert.deepEqual(await spawned(t, "devops"), [TERRA]);
	assert.match(t.logs[0], /^role-model devops \(other\): openai\/gpt-6\.1-terra$/);
	const noOpenai = await instance({ registry: fakeRegistry(["anthropic", "commandcode"]) });
	assert.deepEqual(await spawned(noOpenai, "devops", { hard: true }), [SONNET]);
});

// ---------------------------------------------------------------- Requirement 3: mode B routes through the table too

test("Scenario 3-1: mode B (ORCA_PANE_KEY only, no overlay) starts backend without hard on Sol and logs one route line", async () => {
	const t = await instance({ env: { ORCA_PANE_KEY: "pane-1" } });
	assert.deepEqual(await spawned(t, "backend"), [SOL]);
	assert.deepEqual(t.logs, ["role-model backend (other): openai/gpt-6.2-sol"]);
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

test("Scenario 2-1: from turn 0, five mixed planner/backend/debugger hard children: backend and debugger start on Astra, only planners take the Opus x4 : Astra turn", async () => {
	presetTurn(0);
	const t = await instance({ tablePath: BEFORE_2026_12_11_TABLE });
	const firsts = [];
	for (const role of ["planner", "backend", "debugger", "backend", "planner"]) firsts.push((await spawned(t, role, { hard: true }))[0]);
	assert.deepEqual(firsts, [OPUS, ASTRA, ASTRA, ASTRA, OPUS]);
	assert.equal(globalThis[TURN].next, 2, "one turn per new hard planner, none for backend/debugger");
	assert.deepEqual(await spawned(t, "backend"), [SONNET], "a child without hard takes no turn");
	assert.equal(globalThis[TURN].next, 2);
	presetTurn(0);
	const planners = [];
	for (let i = 0; i < 5; i++) planners.push((await spawned(t, "planner", { hard: true }))[0]);
	assert.deepEqual(planners, [OPUS, OPUS, OPUS, OPUS, ASTRA]);
});

test("Scenario 2-2: on Astra's turn while Astra rests on every Codex account, the child starts on Opus and the turn moves one step", async () => {
	presetTurn(4);
	const t = await instance({ tablePath: BEFORE_2026_12_11_TABLE });
	fs.writeFileSync(failFile, `${ASTRA}\n`);
	try {
		assert.deepEqual(await spawned(t, "planner", { hard: true }), [ASTRA, OPUS], "the 429 that puts Astra to rest");
	} finally {
		fs.rmSync(failFile, { force: true });
	}
	presetTurn(9);
	assert.deepEqual(await spawned(t, "planner", { hard: true }), [OPUS]);
	assert.equal(globalThis[TURN].next, 10);
	assert.match(t.logs.join("\n"), /gpt-6\.2-astra: limit-rest/);
});

// ---------------------------------------------------------------- Requirement 4: the reviewer is an upper model of another company

// A hard backend now starts on Astra (balanced spec R1), so an Opus implementation comes from the user's overlay.
const OPUS_BACKEND = { ...SHIPPED.agents, backend: { model: OPUS, thinking: "low" } };

test("Scenario 4-1: mode B, Opus implementation, the auto reviewer is Astra on the Codex account (never Sonnet)", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${OPUS}\n`);
	const t = await instance({ tablePath: REVIEW_TABLE, env: { ORCA_PANE_KEY: "pane-1" }, agents: OPUS_BACKEND, autoReview: true, cwd: makeRepo() });
	try {
		assert.deepEqual(await reviewed(t, "backend", {}, 2, OPUS), [OPUS, ASTRA]);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
	}
});

test("Scenario 4-3: Astra implementation, the auto reviewer is read-only Neon (agy, /usage checked) and independent Opus verifies", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${ASTRA}\n`);
	const t = await instance({ tablePath: REVIEW_TABLE, autoReview: true, cwd: makeRepo() });
	try {
		// A is Neon and B is Opus; either read-only judgment may start first.
		const got = await withFakeAgy(() => reviewed(t, "backend", { hard: true }, null, ASTRA), { status: "SUCCESS", response: "PASS\napp.ts:1 verified" });
		assert.equal(got[0], ASTRA);
		assert.deepEqual(got.slice(1).sort(), [NEON, OPUS].sort());
		assert.match(t.logs.join("\n"), /role-model reviewer \(other\): agy\/gemini-4-neon-xhigh/);
		assert.match(t.logs.join("\n"), /role-model verifier \(other\): anthropic\/claude-opus-5-5/);
		// Neon ran read-only in the implementation's repository: deny keeps write_file/command, no permission bypass.
		const run = JSON.parse(fs.readFileSync(agyLog, "utf8").split("\n")[0]);
		assert.equal(fs.realpathSync(run.cwd), fs.realpathSync(t.ctx.cwd));
		assert.match(run.argv.join(" "), /write_file\(\*\)/);
		assert.match(run.argv.join(" "), /command\(\*\)/);
		assert.equal(run.argv.includes("--dangerously-skip-permissions"), false);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
	}
});

test("Scenario 4-4 and 4-2: a 429 on the auto reviewer moves to the next upper model (not Sonnet); with Astra resting a Sonnet implementation gets Opus, 독립성 낮음", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${OPUS}\n${SONNET}\n`);
	fs.writeFileSync(failFile, `${ASTRA}\n`);
	const t = await instance({ tablePath: REVIEW_TABLE, agents: OPUS_BACKEND, autoReview: true, cwd: makeRepo() });
	try {
		// B owns Neon. Unlike a quota, B's plain error doesn't rest Neon, so duplicate attempts stay observable.
		const got = await withFakeAgy(() => reviewed(t, "backend", {}, null, OPUS));
		assert.equal(got[0], OPUS);
		assert.deepEqual(got.slice(1).sort(), [ASTRA, NEON, FABLE].sort());
		assert.ok(got.indexOf(ASTRA) < got.indexOf(FABLE));
		assert.match(t.logs.join("\n"), /usage limit on openai\/gpt-6\.2-astra.*switching to.*claude-fable-5-2/);
		// 4-2: Astra rests, and the Gemini group is low. Reset app.ts so Sonnet's edit is a change.
		fs.writeFileSync(path.join(t.ctx.cwd, "app.ts"), "export const x = 1;\n");
		// A (Opus) and B (the verifier panel seat) start back to back, so either may log first: compare as a set.
		await withGeminiUsage([0.1, 0.9], async () => {
			const panel = await reviewed(t, "frontend", {}, null, SONNET);
			assert.equal(panel[0], SONNET);
			assert.deepEqual(panel.slice(1).sort(), [OPUS, SOL].sort());
		});
		assert.match(t.logs.join("\n"), /role-model reviewer \(other\): anthropic\/claude-opus-5-5; implementation anthropic -> reviewer anthropic; low independence/);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
		fs.rmSync(failFile, { force: true });
	}
});

for (const impl of [ASTRA, OPUS]) test(`solo reviewer of ${impl}: non-final Neon 429 hands over once to the next upper model`, async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, impl + "\n");
	if (impl === OPUS) fs.writeFileSync(failFile, ASTRA + "\n");
	const t = await instance({ agents: impl === OPUS ? OPUS_BACKEND : SHIPPED.agents, autoReview: true, cwd: makeRepo(), tablePath: SOLO_TABLE });
	try {
		const got = await withFakeAgy(() => reviewed(t, "backend", { hard: impl === ASTRA }, null, impl), { status: "ERROR", error: "429 Too Many Requests" });
		assert.deepEqual(got, impl === ASTRA ? [ASTRA, NEON, OPUS] : [OPUS, ASTRA, NEON, FABLE]);
		assert.match(t.logs.join("\n"), /429.*agy\/gemini-4-neon-xhigh.*switching to the next role-table candidate/);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
		fs.rmSync(failFile, { force: true });
	}
});

// ---------------------------------------------------------------- review findings (cross review of 443901f)

const ANTHROPIC_ACCTS = ["anthropic", "anthropic-2", "openai", "openai-2", "commandcode"];

test("Finding 1: mode B, a hard planner session resumed without hard hands a 429 over to Opus on the other Anthropic account", async () => {
	presetTurn(0);
	const accts = twoAccounts("anthropic");
	const t = await instance({ tablePath: BEFORE_2026_12_11_TABLE, env: { ORCA_PANE_KEY: "pane-1" }, registry: fakeRegistry(ANTHROPIC_ACCTS) });
	try {
		const first = await started(t, "planner", { hard: true });
		assert.deepEqual(first.calls, [OPUS]);
		fs.writeFileSync(failFile, `${OPUS}\n`);
		const again = await started(t, "planner", { resume: first.state.resumeKey });
		assert.deepEqual(again.calls, [OPUS, "anthropic-2/claude-opus-5-5"]);
	} finally {
		fs.rmSync(failFile, { force: true });
		accts.restore();
	}
});

test("Finding 2: mode B, Opus implementation, Astra 429 on both Codex accounts: the auto review never retries on Opus", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${OPUS}\nanthropic-2/claude-opus-5-5\n`);
	fs.writeFileSync(failFile, `${ASTRA}\nopenai-2/gpt-6.2-astra\n${SOL}\nopenai-2/gpt-6.2-sol\n`);
	const accts = twoAccounts("anthropic", "openai");
	const t = await instance({ tablePath: REVIEW_TABLE, env: { ORCA_PANE_KEY: "pane-1" }, agents: OPUS_BACKEND, autoReview: true, cwd: makeRepo(), registry: fakeRegistry(ANTHROPIC_ACCTS) });
	try {
		// A rotates through both Codex accounts while B judges on Neon independently.
		const got = await withFakeAgy(() => reviewed(t, "backend", {}, null, OPUS));
		assert.equal(got[0], OPUS);
		assert.equal(got.filter(m => m === NEON).length, 1, JSON.stringify(got));
		assert.deepEqual(got.filter(m => m.endsWith("/gpt-6.2-astra")), [ASTRA, "openai-2/gpt-6.2-astra"], "Astra on both Codex accounts, in rotation order");
		assert.equal(got.slice(1).some((m) => m.endsWith("/claude-opus-5-5")), false, JSON.stringify(got));
	} finally {
		await t.shutdown();
		accts.restore();
		fs.rmSync(editFile, { force: true });
		fs.rmSync(failFile, { force: true });
	}
});

test("Finding 5: no usable upper model for the auto review: DeepSeek as the last resort (독립성 낮음), never Sonnet", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${OPUS}\n`);
	// Only anthropic is logged in and Fable is unknown: Astra and DeepSeek have no login, Neon cannot read the repository.
	const t = await instance({ tablePath: REVIEW_TABLE, agents: OPUS_BACKEND, autoReview: true, cwd: makeRepo(), registry: fakeRegistry(["anthropic"], ["claude-fable-5-2"]) });
	try {
		// The Gemini group is low, so Neon is skipped (agy-usage-low) and DeepSeek stays the last resort.
		const got = await withGeminiUsage([0.1, 0.9], () => reviewed(t, "backend", {}, 2, OPUS));
		assert.deepEqual(got, [OPUS, "commandcode/deepseek/deepseek-v4.1-flash-fast"]);
		assert.match(t.logs.join("\n"), /role-model reviewer \(other\): commandcode\/deepseek\/deepseek-v4\.1-flash-fast; low independence: no usable upper model/);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
	}
});

// ---------------------------------------------------------------- review findings (cross review of the branch, 9e1382a)

const DEEPSEEK = "commandcode/deepseek/deepseek-v4.1-flash-fast";

test("Branch finding 1: a hard session that moved off Astra on an error resumes on the model it last ran on (Astra is not resting)", async () => {
	presetTurn(4);
	const t = await instance({ tablePath: BEFORE_2026_12_11_TABLE });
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
	const t = await instance({ tablePath: BEFORE_2026_12_11_TABLE });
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
	const t = await instance({ tablePath: BEFORE_2026_12_11_TABLE, registry: fakeRegistry(logins) });
	const first = await started(t, "planner", { hard: true });
	assert.deepEqual(first.calls, [OPUS]);
	logins.splice(logins.indexOf("anthropic"), 1);
	const again = await started(t, "planner", { hard: true, resume: first.state.resumeKey });
	assert.deepEqual(again.calls, [ASTRA]);
	assert.match(t.logs.join("\n"), /role-model planner \(resume\): recorded model anthropic\/claude-opus-5-5 is not usable now/);
});

test("Branch finding 4: registering a scheduled hard child takes no Opus:Astra turn (only the firing does)", async () => {
	presetTurn(4);
	const t = await instance({ tablePath: BEFORE_2026_12_11_TABLE });
	Object.assign(t.ctx, { hasUI: true, mode: "tui" }); // a schedule needs an interactive session
	try {
		await t.tools.task.execute("call", { description: "later", prompt: brief("planner"), subagent_type: "planner", hard: true, single_reason: "one small change that cannot be split further", schedule: "+10m" }, undefined, undefined, t.ctx);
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
	const t = await instance({ tablePath: REVIEW_TABLE, env: { ORCA_PANE_KEY: "pane-1" }, registry: fakeRegistry(["anthropic", "commandcode"]), autoReview: true, cwd: makeRepo() });
	try {
		const got = await withGeminiUsage([0.1, 0.9], () => reviewed(t, "backend", {}, 2, SONNET));
		assert.deepEqual(got, [SONNET, OPUS]);
		let route = "";
		for (let n = 1; n <= 300 && !route; n++) {
			const r = await t.tools.task_output.execute("call", { task_id: `t${n}` }).catch(() => undefined);
			const text = r?.content?.[0]?.text ?? "";
			if (/auto-review: edit app/.test(text) && /route:/.test(text)) route = text;
		}
		assert.match(route, /low independence/);
		assert.match(route, /skipped gpt-6\.2-astra: no-login/);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
	}
});

test("Route shown only on a detour: a Sonnet implementation reviewed by Astra as usual adds no route line", async () => {
	presetTurn(0);
	const t = await instance({ tablePath: REVIEW_TABLE, env: { ORCA_PANE_KEY: "pane-1" } });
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
	const t = await instance({ tablePath: REVIEW_TABLE });
	// Astra's reviewer is Neon first (R1); the Gemini group is low here, so Max Opus runs.
	const first = await withGeminiUsage([0.1, 0.9], () => started(t, "reviewer", { impl_model: ASTRA }));
	assert.deepEqual(first.calls, [OPUS]);
	const again = await started(t, "reviewer", { impl_model: OPUS, resume: first.state.resumeKey });
	assert.deepEqual(again.calls, [ASTRA]);
});

test("#164-1: a reviewer session on Opus resumed for a Sonnet implementation moves to Astra (another company) while Astra can run", async () => {
	presetTurn(0);
	const t = await instance({ tablePath: REVIEW_TABLE });
	const first = await withGeminiUsage([0.1, 0.9], () => started(t, "reviewer", { impl_model: ASTRA }));
	assert.deepEqual(first.calls, [OPUS]);
	// Opus is only a same-company stand-in for a Sonnet implementation (독립성 낮음): the recorded model is not kept.
	const again = await started(t, "reviewer", { impl_model: SONNET, resume: first.state.resumeKey });
	assert.deepEqual(again.calls, [ASTRA]);
});

test("#164-1 review: a resumed reviewer never moves to agy (no session there): the recorded Opus stays, or the first model that can continue starts", async () => {
	presetTurn(0);
	// A fake agy that only records that it ran and fails: a resumed reviewer must not reach it (agy gets no session).
	const fakeAgy = path.join(tmp, "fake-agy.mjs");
	fs.writeFileSync(fakeAgy, `import { appendFileSync } from "node:fs";\n${usageStart(path.join(tmp, "usage.json"))}\nappendFileSync(${JSON.stringify(callsFile)}, "agy\\n");\nprocess.exit(1);\n${USAGE_END}\n`);
	const savedAgy = process.env.XIEGENT_AGY_BIN;
	process.env.XIEGENT_AGY_BIN = fakeAgy;
	try {
		const t = await instance({ tablePath: REVIEW_TABLE });
		const usageFile = path.join(tmp, "usage.json");
		fs.writeFileSync(usageFile, usageJson([0.1, 0.9])); // Neon (first for an Astra implementation) is skipped for low usage
		const opusSession = await started(t, "reviewer", { impl_model: ASTRA });
		fs.rmSync(usageFile, { force: true });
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

// #164-2 ("the kept reviewer's 429 never hands round 2 to the fix author") tested the implementer fix round, which the
// 2026-12-07 user decision (review in one round, the reviewer fixes what it finds) removed. Its rule, that a model never
// reviews its own fix, now applies to the re-check after the reviewer's fixes: see "Branch finding 7 (one round)" below.

/** Runs `fn` with the fake agy's /usage answering `gemini` (5h, weekly) remaining fractions for the Gemini group. */
async function withGeminiUsage(gemini, fn, claude = [0.9, 0.9]) {
	const usageFile = path.join(tmp, "usage.json");
	fs.writeFileSync(usageFile, usageJson(gemini, claude));
	try {
		return await withFakeAgy(fn);
	} finally {
		fs.rmSync(usageFile, { force: true });
	}
}

const agyLog = path.join(tmp, "agy-runs.jsonl");
const NEON = "agy:gemini-4-neon-xhigh";
/** Runs `fn` with a fake agy (XIEGENT_AGY_BIN) that records `agy:<--model>` in the calls (and argv and cwd in agyLog) and fails: no real agy ever starts. */
async function withFakeAgy(fn, result) {
	const fakeAgy = path.join(tmp, "fake-agy-record.mjs");
	fs.writeFileSync(fakeAgy, `import { appendFileSync } from "node:fs";\n${usageStart(path.join(tmp, "usage.json"))}\nconst __m = process.argv[process.argv.indexOf("--model") + 1];\nappendFileSync(${JSON.stringify(callsFile)}, "agy:" + __m + "\\n");\nappendFileSync(${JSON.stringify(agyLog)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\\n");\n${result ? `process.stdout.write(${JSON.stringify(JSON.stringify({ event: "result", result }) + "\n")});` : "process.exit(1);"} \n${USAGE_END}\n`);
	fs.rmSync(agyLog, { force: true });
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
	const t = await instance({ tablePath: BEFORE_2026_12_11_TABLE });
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

test("#164 medium 2: no lead model and only the second Anthropic account logged in: a hard backend Opus session resumed without hard stays on Opus", async () => {
	presetTurn(0);
	const accts = twoAccounts("anthropic");
	const t = await instance({ tablePath: BEFORE_2026_12_11_TABLE, registry: fakeRegistry(ANTHROPIC_ACCTS) });
	try {
		const first = await started(t, "planner", { hard: true });
		assert.deepEqual(first.calls, [OPUS]);
		const onlySecond = { ...t, ctx: { ...t.ctx, modelRegistry: fakeRegistry(["anthropic-2", "openai", "commandcode"]) } };
		const again = await started(onlySecond, "planner", { resume: first.state.resumeKey });
		assert.deepEqual(again.calls, ["anthropic-2/claude-opus-5-5"]);
	} finally {
		accts.restore();
	}
});

test("#164 low 1: a reviewer resumed without impl_model keeps its recorded model and its route says 독립성 낮음", async () => {
	presetTurn(0);
	const t = await instance();
	const first = await withGeminiUsage([0.1, 0.9], () => started(t, "reviewer", { impl_model: ASTRA }));
	assert.deepEqual(first.calls, [OPUS]);
	const again = await started(t, "reviewer", { resume: first.state.resumeKey });
	assert.deepEqual(again.calls, [OPUS]);
	assert.match(t.logs.join("\n"), /role-model reviewer \(resume\): recorded model anthropic\/claude-opus-5-5 kept \(low independence: implementation model unknown\)/);
});

test("#164 low 2: a resumed reviewer's 429 is never handed over to agy (it keeps no session)", async () => {
	presetTurn(0);
	await withFakeAgy(async () => {
		const t = await instance({ tablePath: REVIEW_TABLE });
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
	const t = await instance({ tablePath: REVIEW_TABLE, agents, autoReview: true, cwd: makeRepo(), registry: fakeRegistry(["anthropic", "commandcode"], ["claude-opus-5-5", "claude-fable-5-2"]) });
	try {
		// Neon would be the reviewer (it reads the repository now); the Gemini group is low, so it is skipped.
		await withGeminiUsage([0.1, 0.9], async () => {
			assert.deepEqual(await reviewed(t, "backend", {}, 1, DEEPSEEK), [DEEPSEEK]);
			await new Promise((r) => setTimeout(r, 2500));
			// The loop checks agy /usage in the background: wait for its end while both groups are still low. Waiting after this
			// block restored the usage file and XIEGENT_AGY_BIN, so a slow full-file run checked agy Opus after the restore.
			for (const end = Date.now() + 10000; !/auto-review: No usable reviewer/.test(t.logs.join("\n")) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
			// The log comes before the loop's closing message: wait for the message itself, still with both groups low.
			for (const end = Date.now() + 10000; !/ESCALATED \(no usable reviewer/.test(JSON.stringify(t.messages)) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
			assert.deepEqual(calls(), [DEEPSEEK], "no reviewer child starts, Sonnet least of all");
		}, [0.1, 0.9]); // both agy groups low: neither Neon nor agy Opus can run
		assert.match(t.logs.join("\n"), /auto-review: No usable reviewer/);
		assert.match(t.logs.join("\n"), /agy-usage-low/, "the agy reviewer is skipped for its low usage, not for a restored environment");
		// Regression 1 (review of afa937a): the loop ends at once with the reason instead of holding the result for 45 minutes.
		assert.match(JSON.stringify(t.messages), /ESCALATED \(no usable reviewer/);
	} finally {
		await t.shutdown();
		fs.rmSync(editFile, { force: true });
	}
});

// Regression 4 (a fix round restored from disk leaves a logged-out account: the implementer moves to the other Opus
// account) tested the implementer fix round after a reviewer FAIL, which the 2026-12-07 user decision (review in one
// round, a reviewer FAIL goes to the lead) removed; Regression 4b (one round) below pins that no fix round starts.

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

// 2026-12-07 user decision (review in one round, a reviewer FAIL goes to the lead): there is no implementer fix round any more,
// so this test, which pinned the named account on that round, now pins that the FAIL escalates without running the implementer again.
test("Regression 4b (one round): mode D, a reviewer FAIL on the user's named implementer account escalates without a fix round", async () => {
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
		const got = await reviewed(t, "backend", {}, 2, A2);
		assert.equal(got[0], A2, JSON.stringify(got));
		await new Promise((r) => setTimeout(r, 1500));
		assert.deepEqual(calls().filter((m) => m === A2), [A2], `the implementer is not run again: ${JSON.stringify(calls())}`);
		assert.match(JSON.stringify(t.messages), /ESCALATED/);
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

// 2026-12-07 user decision (review in one round, the reviewer fixes what it finds, another reviewer re-checks once): the
// implementer fix round is gone, so Branch finding 7 and #164-2 (a model never reviews its own fix) apply to the re-check.
test("Branch finding 7 (one round): the re-check after the reviewer's own fixes never runs on the first reviewer's model", async () => {
	presetTurn(0);
	fs.writeFileSync(editFile, `${OPUS}\n`);
	fs.writeFileSync(reviewFixFile, `${ASTRA}\n`);
	// The overlay puts backend on Opus (a hard backend itself starts on Astra now); the reviewer stays table-routed. Sol is
	// unknown, so after Neon the verifier's next model of the reviewer's company would be Astra itself (Sol comes first otherwise).
	const agents = { ...SHIPPED.agents, backend: { model: OPUS, thinking: "low" } };
	const t = await instance({ tablePath: REVIEW_TABLE, agents, autoReview: true, cwd: makeRepo(), registry: fakeRegistry(undefined, ["gpt-6.2-sol"]) });
	try {
		// Opus edits app.ts, Astra reviews, writes fix.ts and answers PASS. The verifier's chain is the third company's Neon (agy;
		// the fake fails it), then the reviewer's company, where Astra would come next: the fixer leaves the chain, so another
		// model re-checks and Astra runs exactly once.
		const got = await withFakeAgy(async () => {
			const first = await reviewed(t, "backend", {}, 3, OPUS);
			for (let last = -1, quiet = 0; quiet < 4; ) {
				await new Promise((r) => setTimeout(r, 500));
				const n = calls().length;
				quiet = n === last ? quiet + 1 : 0;
				last = n;
			}
			return [...first, ...calls().slice(calls().indexOf(OPUS) + first.length)];
		});
		assert.deepEqual(got.slice(0, 2), [OPUS, ASTRA], JSON.stringify(got));
		assert.ok(got.length >= 3, `a re-check reviewer started: ${JSON.stringify(got)}`);
		assert.equal(got.filter((m) => m === ASTRA).length, 1, `Astra re-checked its own fixes: ${JSON.stringify(got)}`);
		assert.equal(got.filter((m) => m === OPUS).length, 1, `the implementation's model re-checked: ${JSON.stringify(got)}`);
	} finally {
		await t.shutdown();
		for (const f of [editFile, reviewFixFile]) fs.rmSync(f, { force: true });
	}
});
