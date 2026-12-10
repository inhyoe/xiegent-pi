// Optional account hooks (extensions/xiegent-task/account-hooks.ts): a private extension may register an object at
// globalThis[Symbol.for("xiegent.task.accountHooks.v1")] that moves a child onto another account. Without hooks, or with
// hooks of the wrong shape or that throw, a child runs the model its role is configured with. The role table is read from
// ~/.pi/agent/role-model-table.json when that is a usable table, else from the package's config/role-model-table.json.
// Drives the real extension factory with a fake child that logs its `--model`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off";
process.env.XIEGENT_BRIEF_GUARD = "off"; // the brief guard is not under test here
tmpHome("xg-account-hooks-home-");

const HOOKS_KEY = Symbol.for("xiegent.task.accountHooks.v1");
const REPO = new URL("..", import.meta.url);
const tmp = tmpDir("xg-account-hooks-");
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

const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawnRecords = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const spawns = () => spawnRecords().map((r) => r.model);
/** The system prompt the last spawned child read at start (empty when it got none): the rest of the child spec survived the hook. */
const lastSystemPrompt = () => spawnRecords().at(-1)?.sys ?? "";
const fakeChild = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	fakeChild,
	[
		'import fs from "node:fs";',
		"const argv = process.argv;",
		"const at = (flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1]; };",
		'fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ model: at("--model"), sys: at("--append-system-prompt") && fs.existsSync(at("--append-system-prompt")) ? fs.readFileSync(at("--append-system-prompt"), "utf8").slice(0, 4000) : "" }) + "\\n");',
		'const failed = process.env.XG_FAIL_MODEL && at("--model") === process.env.XG_FAIL_MODEL;',
		'const message = { role: "assistant", content: [{ type: "text", text: failed ? "" : "ok" }], stopReason: failed ? "error" : "stop", errorMessage: failed ? "boom" : undefined, provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"",
	].join("\n"),
);

const SHIPPED_CONFIG = fs.readFileSync(new URL("config/xiegent-task.json", REPO), "utf8");
// Fixed pre-2026-12-11 role table fixture: these tests pin account-hook and user-table override mechanics, not shipped role orders.
const SHIPPED_TABLE = fs.readFileSync(new URL("tests/fixtures/role-model-table.before-2026-12-11.json", REPO), "utf8");
const OPUS = "anthropic/claude-opus-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const MOVED = "anthropic-work/claude-opus-5-5";
const LOGINS = ["anthropic", "anthropic-work", "commandcode", "p"];
const registry = {
	find: (provider, id) => (LOGINS.includes(provider) && id ? { provider, id } : undefined),
	hasConfiguredAuth: (m) => LOGINS.includes(m.provider),
	isUsingOAuth: (m) => LOGINS.includes(m.provider),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let seq = 0;
/**
 * One backend hard task (mode A: the table picks Opus with every login) in a fresh copy of the extension. The table comes
 * from the default paths: the package's config/role-model-table.json and the agent dir's role-model-table.json
 * (`userTable`: its text, absent for no file). Returns the --model of the spawned child.
 */
async function spawnedModel({ userTable, role, failModel } = {}) {
	const root = path.join(tmp, `root-${++seq}`);
	fs.cpSync(new URL("extensions/", REPO), path.join(root, "extensions"), { recursive: true });
	fs.cpSync(path.join(tmp, "node_modules"), path.join(root, "node_modules"), { recursive: true });
	fs.mkdirSync(path.join(root, "config"), { recursive: true });
	fs.writeFileSync(path.join(root, "config", "xiegent-task.json"), SHIPPED_CONFIG);
	fs.writeFileSync(path.join(root, "config", "role-model-table.json"), SHIPPED_TABLE);
	const agentDir = path.join(tmp, `agent-${seq}`);
	fs.mkdirSync(agentDir, { recursive: true });
	const shipped = JSON.parse(SHIPPED_CONFIG);
	const config = role ? JSON.stringify({ ...shipped, retries: 1, agents: { ...shipped.agents, explore: role } }) : SHIPPED_CONFIG;
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), config);
	if (failModel) process.env.XG_FAIL_MODEL = failModel;
	if (userTable !== undefined) fs.writeFileSync(path.join(agentDir, "role-model-table.json"), userTable);
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevArgv1 = process.argv[1];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.argv[1] = fakeChild;
	try {
		globalThis[Symbol.for("xiegent.hardTurn.v1")] = { next: 0 };
		const { default: factory } = await import(pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href);
		const handlers = {};
		const tools = {};
		factory(
			{ on: (e, h) => ((handlers[e] ??= []).push(h), () => {}), registerTool: (t) => (tools[t.name] = t), registerCommand: () => {}, registerMessageRenderer: () => {}, sendMessage: async () => {} },
			{ autoReview: false, roleRouting: { env: {}, shippedConfigPath: path.join(root, "config", "xiegent-task.json"), log: () => {} } },
		);
		const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd: tmp, modelRegistry: registry };
		await Promise.all((handlers.session_start ?? []).map((h) => h({ reason: "startup" }, ctx)));
		const before = spawns().length;
		await tools.task.execute(
			"call",
			{ description: "backend work", prompt: "look", subagent_type: role ? "explore" : "backend", hard: !role, single_reason: "one prompt check of one task; nothing to split" },
			undefined,
			undefined,
			ctx,
		);
		for (const end = Date.now() + 20000; spawns().length < before + (role ? 2 : 1); ) {
			if (Date.now() > end) throw new Error("timed out waiting for the spawn");
			await sleep(20);
		}
		await Promise.all((handlers.session_shutdown ?? []).map((h) => h({ reason: "quit" }, ctx)));
		return role ? spawns().slice(before) : spawns()[before];
	} finally {
		delete process.env.XG_FAIL_MODEL;
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		process.argv[1] = prevArgv1;
		await sleep(200);
	}
}

const withHooks = async (hooks, fn) => {
	globalThis[HOOKS_KEY] = hooks;
	try {
		return await fn();
	} finally {
		delete globalThis[HOOKS_KEY];
	}
};
/** A hook that moves the child's first model onto another account. */
const moveHooks = () => ({ spreadChain: (spec) => ({ ...spec, model: spec.model?.replace(/^anthropic\//, "anthropic-work/") }) });

test("(a) no hooks: the child runs the model the table picks (one account)", async () => {
	delete globalThis[HOOKS_KEY];
	assert.equal(await spawnedModel(), OPUS);
});

test("(b) a registered hook decides the child's model; a second module copy (a /reload) sees the same hook", async () => {
	await withHooks(moveHooks(), async () => {
		assert.equal(await spawnedModel(), MOVED);
		assert.equal(await spawnedModel(), MOVED, "another copy of index.ts reads the same Symbol.for registry");
	});
});

test("(b) a hook result holding only a model moves the model and keeps the rest of the child spec (system prompt)", async () => {
	await withHooks({ spreadChain: () => ({ model: MOVED }) }, async () => {
		assert.equal(await spawnedModel(), MOVED);
		assert.match(lastSystemPrompt(), /<team_rules>/);
	});
});

test("(b) XIEGENT_TASK_FOLLOW_SUBS=off turns the hooks off", async () => {
	process.env.XIEGENT_TASK_FOLLOW_SUBS = "off";
	try {
		await withHooks(moveHooks(), async () => assert.equal(await spawnedModel(), OPUS));
	} finally {
		delete process.env.XIEGENT_TASK_FOLLOW_SUBS;
	}
});

test("(c) a hook that throws, a hook of the wrong shape and a non-object hook value keep the configured model", async () => {
	const bad = [
		{ spreadChain: () => { throw new Error("hook broke"); } },
		{ spreadChain: () => "anthropic-work/claude-opus-5-5" },
		{ spreadChain: () => null },
		{ spreadChain: () => ({ model: "" }) },
		{ spreadChain: () => ({ model: MOVED, fallback: "not a list" }) },
		{ spreadChain: () => ({ model: MOVED, limitRoute: { candidates: [{}] } }) },
		{
			get spreadChain() {
				throw new Error("bad hook");
			},
		},
		{ spreadChain: "not a function" },
		null,
		42,
		() => ({}),
	];
	for (const hooks of bad) {
		await withHooks(hooks, async () => {
			assert.equal(await spawnedModel(), OPUS, String(hooks));
			assert.match(lastSystemPrompt(), /<team_rules>/, "the child spec keeps its system prompt");
		});
	}
});

test("(e) no hook: a chain that repeats a model is deduplicated in first-seen order, so the one retry goes to the next model", async () => {
	const role = { model: "p/a", fallback: ["p/a", "p/b"] };
	assert.deepEqual(await spawnedModel({ role, failModel: "p/a" }), ["p/a", "p/b"]);
});

test("(e) a hook that edits its input and then throws changes neither the child's model chain nor the original spec", async () => {
	const role = { model: "p/a", fallback: ["p/b"] };
	await withHooks({ spreadChain(s) { s.model = "p/other"; s.fallback?.push("p/x"); throw new Error("bad"); } }, async () => {
		assert.deepEqual(await spawnedModel({ role, failModel: "p/a" }), ["p/a", "p/b"]);
	});
	const m = await import(new URL("extensions/xiegent-task/account-hooks.ts", REPO).href);
	const spec = { model: "p/a", fallback: ["p/b"], limitRoute: { candidates: [{ model: "p/a" }, { model: "p/a" }] } };
	await withHooks({ spreadChain(s) { s.model = "p/other"; s.fallback.push("p/x"); s.limitRoute.candidates.pop(); throw new Error("bad"); } }, async () => {
		const got = m.spreadChain(spec, { accounts: undefined, usable: () => true });
		assert.deepEqual(spec, { model: "p/a", fallback: ["p/b"], limitRoute: { candidates: [{ model: "p/a" }, { model: "p/a" }] } });
		assert.deepEqual(got, { model: "p/a", fallback: ["p/b"], limitRoute: { candidates: [{ model: "p/a" }] } });
	});
});

test("(e) a hook result with a sparse list or a throwing getter keeps the spec's deduplicated chain instead of throwing", async () => {
	const m = await import(new URL("extensions/xiegent-task/account-hooks.ts", REPO).href);
	const want = { model: "p/a", fallback: ["p/b"] };
	const results = [
		{ limitRoute: { candidates: [, { model: "p/b" }] } },
		{ fallback: [, "p/b"] },
		{ get model() { throw new Error("bad"); } },
		{ get fallback() { throw new Error("bad"); } },
		{ get limitRoute() { throw new Error("bad"); } },
	];
	for (const r of results) {
		await withHooks({ spreadChain: () => r }, async () => {
			const got = m.spreadChain({ model: "p/a", fallback: ["p/a", "p/b"] }, { accounts: undefined, usable: () => true });
			assert.deepEqual(got, want);
		});
	}
});

test("(d) ~/.pi/agent/role-model-table.json overrides the package table; an empty, broken or array file falls back to it", async () => {
	const table = JSON.parse(SHIPPED_TABLE);
	table.roles.backend.hard = ["claude-sonnet-5-5", ...table.roles.backend.hard.filter((id) => id !== "claude-sonnet-5-5")];
	assert.equal(await spawnedModel({ userTable: JSON.stringify(table) }), SONNET);
	for (const userTable of ["", "{ \"version\": 1, ", "[]", JSON.stringify({ version: 2, models: {}, roles: {} })]) {
		assert.equal(await spawnedModel({ userTable }), OPUS, JSON.stringify(userTable));
	}
});

// ---- the wrappers themselves (public interface of account-hooks.ts) ----

const href = pathToFileURL(path.join(fileDir(), "..", "extensions", "xiegent-task", "account-hooks.ts")).href;
function fileDir() {
	return path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
}

test("wrappers fall back to the identity for a missing, wrong-shaped or throwing hook, and two module copies share the hooks", async () => {
	const a = await import(`${href}?copy=1`);
	const b = await import(`${href}?copy=2`);
	const spec = { model: OPUS, fallback: [SONNET] };
	const identity = (m) => {
		assert.equal(m.readAccounts(), undefined);
		assert.deepEqual(m.accountsOf("anthropic", undefined), ["anthropic"]);
		assert.equal(m.accountGroupOf(MOVED, undefined), undefined);
		assert.equal(m.followLeadAccount(OPUS, { leadProvider: "anthropic-work", accounts: undefined }), OPUS);
		assert.equal(m.spreadChain(spec, { accounts: undefined, usable: () => true }), spec);
		assert.equal(m.subscriptionOnly("anthropic"), false);
		m.pinSession("key", OPUS);
	};
	const throwing = () => {
		throw new Error("boom");
	};
	const getterThrows = Object.defineProperty({}, "readAccounts", { get: throwing });
	for (const name of ["accountsOf", "accountGroupOf", "followLeadAccount", "spreadChain", "pinSession", "subscriptionOnly"]) Object.defineProperty(getterThrows, name, { get: throwing });
	for (const hooks of [undefined, null, 7, "hooks", { readAccounts: 1, accountsOf: "x" }, getterThrows, { spreadChain: () => ({ model: "" }) }]) {
		globalThis[HOOKS_KEY] = hooks;
		identity(a);
		identity(b);
	}
	globalThis[HOOKS_KEY] = { readAccounts: throwing, accountsOf: throwing, accountGroupOf: throwing, followLeadAccount: throwing, spreadChain: throwing, pinSession: throwing, subscriptionOnly: throwing };
	identity(a);
	globalThis[HOOKS_KEY] = { readAccounts: () => ({ get: () => "anthropic" }), accountsOf: () => [], accountGroupOf: () => 5, followLeadAccount: () => "", subscriptionOnly: () => "yes" };
	identity(b);
	const accounts = new Map([["anthropic-work", "anthropic"]]);
	globalThis[HOOKS_KEY] = { readAccounts: () => accounts, accountsOf: (base) => [base, `${base}-work`], subscriptionOnly: (p) => p === "anthropic" };
	for (const m of [a, b]) {
		assert.equal(m.readAccounts(), accounts);
		assert.deepEqual(m.accountsOf("anthropic", accounts), ["anthropic", "anthropic-work"]);
		assert.equal(m.subscriptionOnly("anthropic"), true);
	}
	delete globalThis[HOOKS_KEY];
});
