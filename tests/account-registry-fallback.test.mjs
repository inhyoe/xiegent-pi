// Account fallback without a private account-hook extension (extensions/xiegent-task/account-hooks.ts): a public install
// that logs in to several subscription accounts through pi-multi-pass has providers `<base>-<N>` in pi's model registry
// and no plain `<base>` login. accountsOf/accountGroupOf then read the siblings from the registry, so a table candidate
// `openai-codex/<id>` runs on a logged-in `openai-codex-<N>` account instead of being skipped as `no-login`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off";
process.env.XIEGENT_BRIEF_GUARD = "off";
tmpHome("xg-account-registry-home-");

const HOOKS_KEY = Symbol.for("xiegent.task.accountHooks.v1");
const REPO = new URL("..", import.meta.url);
const tmp = tmpDir("xg-account-registry-");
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
delete globalThis[HOOKS_KEY];

const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).model) : []);
const fakeChild = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	fakeChild,
	[
		'import fs from "node:fs";',
		"const argv = process.argv;",
		"const at = (flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1]; };",
		'const sdir = at("--session-dir"); const sid = at("--session-id");',
		'if (sdir && sid) { fs.mkdirSync(sdir, { recursive: true }); fs.writeFileSync(sdir + "/" + sid + ".jsonl", "{}"); }',
		'fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ model: at("--model") }) + "\\n");',
		'const limited = process.env.XG_LIMIT_PREFIX && (at("--model") ?? "").startsWith(process.env.XG_LIMIT_PREFIX);',
		'const message = { role: "assistant", content: [{ type: "text", text: limited ? "" : "ok" }], stopReason: limited ? "error" : "stop", errorMessage: limited ? "Usage limit reached; resets at 2099-01-01T00:00:00Z" : undefined, provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"",
	].join("\n"),
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The pre-2026-12-09 table routes backend hard to Astra first; its OpenAI models are pi refs `openai-codex/<id>` here.
const table = JSON.parse(fs.readFileSync(new URL("tests/fixtures/role-model-table.before-opus-fable.json", REPO), "utf8"));
for (const [id, m] of Object.entries(table.models)) if (m.company === "openai") m.pi = { ref: `openai-codex/${id}`, canEdit: true };
const TABLE_PATH = path.join(tmp, "role-model-table.json");
fs.writeFileSync(TABLE_PATH, JSON.stringify(table));
const SHIPPED_CONFIG = fs.readFileSync(new URL("config/xiegent-task.json", REPO), "utf8");
const OPUS = "anthropic/claude-opus-5-5";

/** pi's registry with the listed logged-in OAuth providers; getAll lists them plus look-alike providers with no login, and pi knows the built-in `openai-codex` provider. */
const registryFor = (logins, { getAll, authThrows = () => false } = {}) => {
	const all = [...logins, "openai-codex-x", "openai-codexx-3", "openai-codex-0", "openai-codex-03", "openai-3"];
	return {
		find: (provider, id) => (id && (all.includes(provider) || provider === "openai-codex") ? { provider, id } : undefined),
		hasConfiguredAuth: (m) => {
			if (authThrows(m)) throw new Error("auth store broke");
			return logins.includes(m.provider);
		},
		isUsingOAuth: (m) => logins.includes(m.provider),
		getAll: getAll ?? (() => all.flatMap((provider) => ["gpt-6.2-astra", "gpt-6.2-sol"].map((id) => ({ provider, id })))),
	};
};
const MULTI_PASS = ["anthropic", "commandcode", "openai-codex-4", "openai-codex-3"];

let seq = 0;
/**
 * Backend hard tasks (`jobs`, each optionally resuming a task id) in a fresh copy of the extension; returns the first spawned
 * child's --model, every spawned --model and the route log.
 */
async function run(registry, { tablePath = TABLE_PATH, jobs = [{}], sessionId } = {}) {
	const root = path.join(tmp, `root-${++seq}`);
	fs.cpSync(new URL("extensions/", REPO), path.join(root, "extensions"), { recursive: true });
	fs.cpSync(path.join(tmp, "node_modules"), path.join(root, "node_modules"), { recursive: true });
	fs.mkdirSync(path.join(root, "config"), { recursive: true });
	fs.writeFileSync(path.join(root, "config", "xiegent-task.json"), SHIPPED_CONFIG);
	const agentDir = path.join(tmp, `agent-${seq}`);
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), SHIPPED_CONFIG);
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevArgv1 = process.argv[1];
	const prevResume = process.env.XIEGENT_TASK_RESUME;
	if (sessionId) process.env.XIEGENT_TASK_RESUME = "on";
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.argv[1] = fakeChild;
	const logs = [];
	try {
		const { default: factory } = await import(pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href);
		const handlers = {};
		const tools = {};
		factory(
			{ on: (e, h) => ((handlers[e] ??= []).push(h), () => {}), registerTool: (t) => (tools[t.name] = t), registerCommand: () => {}, registerMessageRenderer: () => {}, sendMessage: async () => {} },
			{ autoReview: false, roleRouting: { env: {}, tablePath, shippedConfigPath: path.join(root, "config", "xiegent-task.json"), log: (l) => logs.push(l) } },
		);
		const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd: tmp, modelRegistry: registry, ...(sessionId ? { sessionManager: { getSessionId: () => sessionId } } : {}) };
		await Promise.all((handlers.session_start ?? []).map((h) => h({ reason: "startup" }, ctx)));
		const before = spawns().length;
		const errors = [];
		for (const [i, job] of jobs.entries()) {
			if (job.beforeJob) await job.beforeJob();
			const params = job.params ?? { subagent_type: "backend", hard: true };
			try {
				const res = await tools.task.execute(
					"call",
					{ description: "backend work", prompt: "look", ...params, ...(job.resume ? { resume: job.resume } : {}), single_reason: "one prompt check of one task; nothing to split" },
					undefined,
					undefined,
					ctx,
				);
				if (res?.isError) errors.push(JSON.stringify(res.content ?? res));
			} catch (e) {
				errors.push(String(e?.message ?? e));
			}
			if (job.noSpawn) continue;
			for (const end = Date.now() + 20000; spawns().length <= before + i; ) {
				if (Date.now() > end) throw new Error("timed out waiting for the spawn");
				await sleep(20);
			}
			await sleep(job.settleMs ?? 300);
		}
		await Promise.all((handlers.session_shutdown ?? []).map((h) => h({ reason: "quit" }, ctx)));
		return { model: spawns()[before], models: spawns().slice(before), log: logs.join("\n"), errors };
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevResume === undefined) delete process.env.XIEGENT_TASK_RESUME;
		else process.env.XIEGENT_TASK_RESUME = prevResume;
		process.argv[1] = prevArgv1;
		await sleep(200);
	}
}

test("no hooks, pi-multi-pass accounts openai-codex-3/-4 and no plain openai-codex login: Astra passes the table check and runs on openai-codex-3", async () => {
	const { model, log } = await run(registryFor(MULTI_PASS));
	assert.match(log, /^role-model backend \(hard\): openai-codex\/gpt-6\.2-astra$/m, log);
	assert.equal(model, "openai-codex-3/gpt-6.2-astra", log);
});

test("no hooks: with the base account itself logged in the child runs on the base account", async () => {
	const { model } = await run(registryFor([...MULTI_PASS, "openai-codex"]));
	assert.equal(model, "openai-codex/gpt-6.2-astra");
});

test("no hooks: only look-alike providers, a throwing getAll, or XIEGENT_TASK_FOLLOW_SUBS=off keep the old skip (Opus runs)", async () => {
	const lookAlikes = ["anthropic", "commandcode", "openai-codex-x", "openai-codexx-3", "openai-codex-0", "openai-codex-03", "openai-3"];
	const r1 = await run(registryFor(lookAlikes));
	assert.equal(r1.model, OPUS, r1.log);
	assert.match(r1.log, /skipped gpt-6\.2-astra: no-login/);
	const r2 = await run(registryFor(MULTI_PASS, { getAll: () => { throw new Error("registry broke"); } }));
	assert.equal(r2.model, OPUS, r2.log);
	process.env.XIEGENT_TASK_FOLLOW_SUBS = "off";
	try {
		const r3 = await run(registryFor(MULTI_PASS));
		assert.equal(r3.model, OPUS, r3.log);
	} finally {
		delete process.env.XIEGENT_TASK_FOLLOW_SUBS;
	}
});

test("any hook object (an identity spreadChain) with only openai-codex-3 logged in: Astra is skipped as no-login as before, never run on bare openai-codex", async () => {
	globalThis[HOOKS_KEY] = { spreadChain: (spec) => spec };
	try {
		const { models, log } = await run(registryFor(["anthropic", "commandcode", "openai-codex-3"]));
		assert.match(log, /skipped gpt-6\.2-astra: no-login/, log);
		assert.deepEqual(models, [OPUS], log);
	} finally {
		delete globalThis[HOOKS_KEY];
	}
});

test("no hooks, only openai-codex-3 logged in: a usage limit on every OpenAI account hands over to the configured fallback as before this branch (no login filter)", async () => {
	process.env.XG_LIMIT_PREFIX = "openai-codex-3/";
	try {
		const { models, log } = await run(registryFor(["openai-codex-3"]), { jobs: [{ settleMs: 1500 }] });
		assert.equal(models[0], "openai-codex-3/gpt-6.2-astra", log);
		assert.match(log, /usage limit on openai-codex-3\/gpt-6\.2-astra/, log);
		assert.match(log, /switching to configured fallback anthropic\/claude-sonnet-5-6/, log);
		assert.ok(models.includes("anthropic/claude-sonnet-5-6"), `the configured fallback runs\n${models.join("\n")}\n${log}`);
	} finally {
		delete process.env.XG_LIMIT_PREFIX;
	}
});

test("no hooks: hasConfiguredAuth throwing for bare openai-codex moves the child on to the logged-in openai-codex-3", async () => {
	const { model, log } = await run(registryFor(MULTI_PASS, { authThrows: (m) => m.provider === "openai-codex" }));
	assert.equal(model, "openai-codex-3/gpt-6.2-astra", log);
});

test("a registered spreadChain hook still gets the configured limit fallback and may move it onto a logged-in account", async () => {
	const mv = (r) => r.replace(/^anthropic\//, "anthropic-work/");
	globalThis[HOOKS_KEY] = {
		spreadChain: (spec) => ({
			...spec,
			...(spec.fallback ? { fallback: spec.fallback.map(mv) } : {}),
			...(spec.limitRoute ? { limitRoute: { ...spec.limitRoute, ...(spec.limitRoute.fallback ? { fallback: spec.limitRoute.fallback.map((c) => ({ ...c, model: mv(c.model) })) } : {}) } } : {}),
		}),
	};
	process.env.XG_LIMIT_PREFIX = "openai-codex/";
	try {
		const { models, log } = await run(registryFor(["openai-codex", "anthropic-work"]), { jobs: [{ settleMs: 1500 }] });
		assert.equal(models[0], "openai-codex/gpt-6.2-astra", log);
		assert.ok(models.includes("anthropic-work/claude-sonnet-5-6"), `the hook-moved configured fallback runs\n${models.join("\n")}\n${log}`);
	} finally {
		delete process.env.XG_LIMIT_PREFIX;
		delete globalThis[HOOKS_KEY];
	}
});

test("XIEGENT_TASK_FOLLOW_SUBS=off: a registry that throws only for the configured Sonnet fallback does not stop Astra from starting", async () => {
	process.env.XIEGENT_TASK_FOLLOW_SUBS = "off";
	try {
		const { model, log } = await run(registryFor(["openai-codex", "anthropic"], { authThrows: (m) => m.provider === "anthropic" && m.id === "claude-sonnet-5-6" }));
		assert.equal(model, "openai-codex/gpt-6.2-astra", log);
	} finally {
		delete process.env.XIEGENT_TASK_FOLLOW_SUBS;
	}
});

test("no hooks, only openai-codex-3 logged in: a verifier excludes the reviewer's Astra on its account (impl Opus, reviewer openai-codex-3/gpt-6.3-astra)", async () => {
	const shippedTable = new URL("config/role-model-table.json", REPO).pathname.replace(/^\/([A-Za-z]:)/, "$1");
	const { models, log, errors } = await run(registryFor(["anthropic", "openai-codex-3"]), {
		tablePath: shippedTable,
		jobs: [{ params: { subagent_type: "reviewer", impl_model: OPUS, reviewer_model: "openai-codex-3/gpt-6.3-astra" }, noSpawn: true, settleMs: 1500 }],
	});
	const detail = `${models.join("\n")}\n${log}\n${errors.join("\n")}`;
	assert.match(log, /^role-model verifier /m, detail);
	assert.doesNotMatch(log, /^role-model verifier \([a-z]+\): [^;\s]*(gpt-6\.3-astra|claude-opus-5-5)/m, detail);
	for (const model of models) assert.doesNotMatch(model, /gpt-6\.3-astra|claude-opus-5-5/, detail);
});

test("XIEGENT_TASK_FOLLOW_SUBS=off with a registered accountGroupOf hook: a resume normalizes openai-codex-3/<id> to openai-codex/<id> as before this branch", async () => {
	const offTable = structuredClone(table);
	for (const [id, mm] of Object.entries(offTable.models)) if (mm.company === "openai") mm.pi = { ref: `openai-codex-3/${id}`, canEdit: true };
	const tablePath = path.join(tmp, "off-hook-table.json");
	fs.writeFileSync(tablePath, JSON.stringify(offTable));
	const indexFile = path.join(process.env.HOME, ".xiegent", "task-sessions", "index.json");
	const sid = "offhk-12345678";
	const key = `t1@${sid.slice(0, 8)}`;
	const waitIndex = async () => {
		for (const end = Date.now() + 10000; !(fs.existsSync(indexFile) && JSON.parse(fs.readFileSync(indexFile, "utf8"))[key]); ) {
			if (Date.now() > end) throw new Error(`timed out waiting for index ${key}`);
			await sleep(20);
		}
	};
	globalThis[HOOKS_KEY] = { accountGroupOf: (ref) => (ref.startsWith("openai-codex-3/") ? `openai-codex/${ref.slice("openai-codex-3/".length)}` : undefined) };
	process.env.XIEGENT_TASK_FOLLOW_SUBS = "off";
	try {
		const { models, log } = await run(registryFor(MULTI_PASS), { tablePath, sessionId: sid, jobs: [{}, { resume: "t1", beforeJob: waitIndex }] });
		assert.deepEqual(models, ["openai-codex-3/gpt-6.2-astra", "openai-codex/gpt-6.2-astra"], log);
	} finally {
		delete process.env.XIEGENT_TASK_FOLLOW_SUBS;
		delete globalThis[HOOKS_KEY];
	}
});

// ---- the wrappers (public interface of account-hooks.ts) ----

const m = await import(new URL("extensions/xiegent-task/account-hooks.ts", REPO).href);
const providersRegistry = (providers) => ({ getAll: () => providers.map((provider) => ({ provider, id: "x" })) });

test("accountsOf/accountGroupOf read `<base>-<N>` siblings from the registry, sorted by N; look-alikes are rejected", () => {
	delete globalThis[HOOKS_KEY];
	m.setAccountRegistry(providersRegistry(["openai-codex-10", "openai-codex-3", "openai-codex-3", "openai-codex-x", "openai-codexx-3", "openai-codex-0", "openai-codex-03", "openai-3", "openai-codex-4"]));
	try {
		assert.deepEqual(m.accountsOf("openai-codex", undefined), ["openai-codex", "openai-codex-3", "openai-codex-4", "openai-codex-10"]);
		assert.equal(m.accountGroupOf("openai-codex-4/gpt-6.2-sol", undefined), "openai-codex/gpt-6.2-sol");
		assert.equal(m.accountGroupOf("openai-codex-03/gpt-6.2-sol", undefined), undefined);
		assert.equal(m.accountGroupOf("openai-codex/gpt-6.2-sol", undefined), undefined);
		assert.deepEqual(m.accountsOf("anthropic", undefined), ["anthropic"], "no siblings: unchanged");
		// Regex metacharacters in the base are literal.
		m.setAccountRegistry(providersRegistry(["a.b-2", "axb-2"]));
		assert.deepEqual(m.accountsOf("a.b", undefined), ["a.b", "a.b-2"]);
	} finally {
		m.setAccountRegistry(undefined);
	}
});

test("any registered hook object turns the registry fallback off, even for members it lacks (spy); a missing or throwing registry is the identity", () => {
	let calls = 0;
	m.setAccountRegistry({ getAll: () => (calls++, [{ provider: "openai-codex-3" }]) });
	try {
		globalThis[HOOKS_KEY] = { accountsOf: (base) => [base, `${base}-work`], accountGroupOf: () => "hook/x" };
		assert.deepEqual(m.accountsOf("openai-codex", undefined), ["openai-codex", "openai-codex-work"]);
		assert.equal(m.accountGroupOf("openai-codex-3/x", undefined), "hook/x");
		assert.equal(calls, 0, "the registry fallback is not consulted while the hook has the member");
		// Any registered hook object turns the registry fallback off, even for members it lacks (lead decision).
		globalThis[HOOKS_KEY] = { readAccounts: () => undefined };
		assert.deepEqual(m.accountsOf("openai-codex", undefined), ["openai-codex"]);
		assert.equal(m.accountGroupOf("openai-codex-3/x", undefined), undefined);
		assert.equal(calls, 0, "the registry is never read while a hook object is registered");
		delete globalThis[HOOKS_KEY];
		assert.deepEqual(m.accountsOf("openai-codex", undefined), ["openai-codex", "openai-codex-3"], "positive control: no hook object");
		assert.ok(calls > 0);
		m.setAccountRegistry({ getAll: () => { throw new Error("boom"); } });
		assert.deepEqual(m.accountsOf("openai-codex", undefined), ["openai-codex"]);
		assert.equal(m.accountGroupOf("openai-codex-3/x", undefined), undefined);
		m.setAccountRegistry({});
		assert.deepEqual(m.accountsOf("openai-codex", undefined), ["openai-codex"]);
	} finally {
		delete globalThis[HOOKS_KEY];
		m.setAccountRegistry(undefined);
	}
});

test("no hooks: a usage limit on the moved account hands over to the next table candidate, never to the bare base without a login", async () => {
	const { nextOnLimit } = await import(new URL("extensions/xiegent-task/role-routing.ts", REPO).href);
	delete globalThis[HOOKS_KEY];
	const ASTRA = "openai-codex/gpt-6.2-astra";
	const spec = { model: ASTRA, fallback: [OPUS], limitRoute: { candidates: [{ model: ASTRA, company: "openai" }, { model: OPUS, company: "anthropic" }], fallback: [{ model: ASTRA, company: "openai", low: true }] } };
	const out = m.spreadChain(spec, { accounts: undefined, usable: () => true, move: (r) => r.replace(/^openai-codex\//, "openai-codex-3/") });
	assert.equal(out.model, "openai-codex-3/gpt-6.2-astra");
	assert.deepEqual(out.limitRoute.candidates, [{ model: "openai-codex-3/gpt-6.2-astra", company: "openai" }, { model: OPUS, company: "anthropic" }], "metadata kept");
	assert.deepEqual(out.limitRoute.fallback, [{ model: "openai-codex-3/gpt-6.2-astra", company: "openai", low: true }]);
	const next = nextOnLimit({ candidates: out.limitRoute.candidates, fallback: out.limitRoute.fallback, current: out.model, committed: false, resting: () => false });
	assert.equal(next.model, OPUS, next.line);
});

test("a hook object with only followLeadAccount leaves the chain unchanged, as before the registry fallback", () => {
	const move = (r) => r.replace(/^p\//, "p-work/");
	globalThis[HOOKS_KEY] = { followLeadAccount: move };
	try {
		const spec = { model: "p/x", fallback: ["p/y"] };
		assert.equal(m.spreadChain(spec, { accounts: undefined, usable: () => true, move }), spec);
	} finally {
		delete globalThis[HOOKS_KEY];
	}
	// Positive control: with no hook object at all the move applies.
	assert.deepEqual(m.spreadChain({ model: "p/x" }, { accounts: undefined, usable: () => true, move }), { model: "p-work/x" });
});

test("a partial hook without spreadChain cannot admit a logged-out base via a registry sibling", async () => {
	globalThis[HOOKS_KEY] = { followLeadAccount: (ref) => ref };
	try {
		const { model, log } = await run(registryFor(MULTI_PASS));
		assert.equal(model, OPUS, log);
		assert.match(log, /skipped gpt-6\.2-astra: no-login/);
	} finally {
		delete globalThis[HOOKS_KEY];
	}
});

test("sibling suffixes beyond 2^53 sort by their exact integer value", () => {
	delete globalThis[HOOKS_KEY];
	m.setAccountRegistry(providersRegistry(["q-9007199254740993", "q-9007199254740992", "q-10", "q-9"]));
	try {
		assert.deepEqual(m.accountsOf("q", undefined), ["q", "q-9", "q-10", "q-9007199254740992", "q-9007199254740993"]);
	} finally {
		m.setAccountRegistry(undefined);
	}
});

test("XIEGENT_TASK_FOLLOW_SUBS=off: a resume recorded on a table account ref openai-codex-3/<id> keeps that ref", async () => {
	const offTable = structuredClone(table);
	for (const [id, mm] of Object.entries(offTable.models)) if (mm.company === "openai") mm.pi = { ref: `openai-codex-3/${id}`, canEdit: true };
	const tablePath = path.join(tmp, "off-table.json");
	fs.writeFileSync(tablePath, JSON.stringify(offTable));
	const indexFile = path.join(process.env.HOME, ".xiegent", "task-sessions", "index.json");
	const sid = "offres-12345678";
	const key = `t1@${sid.slice(0, 8)}`;
	const waitIndex = async () => {
		for (const end = Date.now() + 10000; !(fs.existsSync(indexFile) && JSON.parse(fs.readFileSync(indexFile, "utf8"))[key]); ) {
			if (Date.now() > end) throw new Error(`timed out waiting for index ${key}`);
			await sleep(20);
		}
	};
	process.env.XIEGENT_TASK_FOLLOW_SUBS = "off";
	try {
		const { models, log } = await run(registryFor(MULTI_PASS), { tablePath, sessionId: sid, jobs: [{}, { resume: "t1", beforeJob: waitIndex }] });
		assert.deepEqual(models, ["openai-codex-3/gpt-6.2-astra", "openai-codex-3/gpt-6.2-astra"], log);
	} finally {
		delete process.env.XIEGENT_TASK_FOLLOW_SUBS;
	}
});
