// Thinking cap (extensions/xiegent-task/pre-guards.ts): every child tops out at xhigh, so a "max" level is lowered
// to xhigh for any model (unknown included) on every path (role default, explicit per-task level, inherited level,
// and the difficulty router). Native Gemini 4 Neon and Hydrogen normally support xhigh; official Pi through 1.6.0
// keeps Google and Vertex at high, as do other Gemini models regardless of Pi version.
// User decision 2026-12-05: "thinking의 경우엔 절대 max이상을 쓰지 않도록 해".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
// The child cap (child-run.ts) every spawn path uses; the shared cap (pre-guards.ts, same file as Xiegent-Agy's) is pinned below as it is.
import { capThinking } from "../extensions/xiegent-task/child-run.ts";
import { capThinking as capSharedThinking } from "../extensions/xiegent-task/pre-guards.ts";
import { agyArgs } from "../extensions/xiegent-task/agy-child.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-thinking-cap-home-"); // the extension's session store resolves ~ through os.homedir()

// The call-site cases drive the real extension factory with stub pi packages and a fake child (the harness from
// tests/reload.test.mjs / tests/route-model.test.mjs) and read the capped level back from the fake child's
// recorded argv and the returned child state, instead of matching call sites in the index.ts text.

test("max is lowered to xhigh for sol, other GPT, Sonnet and Mythos models", () => {
	// Mythos runs the security reviewer; max is never used there because it is too expensive (user decision 2026-11-14).
	for (const model of ["openai/gpt-6.1-sol", "openai/o9", "lmuai/gpt-5.5", "anthropic/claude-sonnet-5-5", "proxy/claude-sonnet-4", "anthropic/claude-mythos-5-2", "proxy/Claude-Mythos-6"]) {
		assert.equal(capThinking(model, "max"), "xhigh", model);
	}
});

test("the shared cap (pre-guards.ts, parity with Xiegent-Agy) keeps its own rule: GPT, Sonnet, Mythos max -> xhigh, Gemini -> high, others untouched", () => {
	assert.equal(capSharedThinking("anthropic/claude-sonnet-5-5", "max"), "xhigh");
	assert.equal(capSharedThinking("agy/gemini-4-neon", "max"), "high");
	assert.equal(capSharedThinking("anthropic/claude-opus-5-5", "max"), "max", "the child cap (child-run.ts) lowers this one");
});

test("every other model and an unknown model get max lowered to xhigh, and levels below max are never changed", () => {
	for (const model of ["vendor-a/model-x", "anthropic/claude-opus-5", "dlab/deepseek-v4-1-flash", "anthropic/claude-opus-5-5", "anthropic-work/claude-fable-5-2", "commandcode/deepseek/deepseek-v4.1-flash-fast"]) {
		assert.equal(capThinking(model, "max"), "xhigh", model);
	}
	for (const level of ["off", "minimal", "low", "medium", "high", "xhigh"]) {
		assert.equal(capThinking("anthropic/claude-sonnet-5-5", level), level);
		assert.equal(capThinking("anthropic/claude-opus-5-5", level), level);
		assert.equal(capThinking(undefined, level), level);
	}
	assert.equal(capThinking(undefined, "max"), "xhigh");
	assert.equal(capThinking("agy/gemini-4-neon", "max"), "high");
	assert.equal(capThinking("agy/gemini-4-neon", "xhigh"), "high");
	assert.equal(capThinking("anthropic/claude-opus-5-5", undefined), undefined);
	assert.equal(capThinking("openai/gpt-6.1-sol", undefined), undefined);
});

// ---- wiring: every path to a spawned child goes through the cap ----
// The old "no capRouterThinking / GPT_MODEL_RE left in the source" check has no behavioural form (a leftover
// name changes nothing at runtime), so it is dropped; what matters is that each path below reaches the child capped.

process.env.XIEGENT_DIFFICULTY = "off"; // per-test: the router case turns it back on
process.env.XIEGENT_ROUTE_LOG = "0";

const tmp = tmpDir("xg-thinking-cap-");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir);
const writeConfig = (cfg) => fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify(cfg));
// Fake child: records the argv it was spawned with in XG_SPAWN_LOG (inherited through the child env), then passes.
const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	`import fs from "node:fs";
const args = process.argv;
const at = (f) => args[args.indexOf(f) + 1] ?? null;
fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ model: at("--model"), thinking: at("--thinking") }) + "\\n");
const ref = at("--model") ?? "p/m";
const cut = ref.indexOf("/");
const message = { role: "assistant", content: [{ type: "text", text: "Done: fake child ran\\nVerified: fake\\nOpen: none" }], stopReason: "stop", provider: ref.slice(0, cut), model: ref.slice(cut + 1), usage: { input: 1, output: 1 } };
process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");
`,
);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]
delete globalThis[Symbol.for("xiegent.task.handoff")];
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

/** Canned Jev result whose difficulty decision is "max" (hard tier), as in tests/route-model.test.mjs. */
const hardJev = {
	answers: {
		tier: { type: "choice", choice: "hard", probabilities: { mechanical: 0.05, ordinary: 0.15, hard: 0.8 }, confidence: 0.9 },
		effort: { type: "score", score: 2, confidence: 0.9 },
		risky: { type: "bool", probability: 0.05 },
	},
	stopReason: "stop",
};

/** One extension instance over `config`, headless; `jev` answers the difficulty router when it runs. */
async function instance(config, { ctxOver = {}, jev = { answers: {}, stopReason: "stop" } } = {}) {
	writeConfig(config);
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const tools = {};
	factory({
		on: () => () => {},
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async () => {},
	});
	const ctx = {
		hasUI: false,
		mode: "print",
		ui: undefined,
		cwd: tmp,
		modelRegistry: {
			findOfType: (_type, provider) => (provider === "commandcode" ? { provider } : undefined),
			classify: async () => jev,
		},
		...ctxOver,
	};
	const run = (params) => tools.task.execute("call", params, undefined, undefined, ctx);
	return { run, tools, ctx };
}

const SONNET = "anthropic/claude-sonnet-5-5";
const UNCAPPED = "vendor-a/model-x";
const oneTask = (over = {}) => ({ description: "cap check", prompt: "do the work", subagent_type: "backend", single_reason: "one small change that cannot be split further", ...over });
/** Spawns since `before`, as a model -> thinking map; execute is headless here, so children have finished. */
const spawnedThinking = (before) => Object.fromEntries(spawns().slice(before).map((s) => [s.model, s.thinking]));

test("role default: max reaches a Sonnet child and a non-GPT/Sonnet model as xhigh", async () => {
	const t = await instance({ agents: { backend: { model: SONNET, thinking: "max" }, frontend: { model: UNCAPPED, thinking: "max" } }, retries: 0 });
	let before = spawns().length;
	let res = await t.run(oneTask());
	assert.equal(res.details.children[0].thinking, "xhigh");
	assert.equal(spawnedThinking(before)[SONNET], "xhigh");
	before = spawns().length;
	res = await t.run(oneTask({ subagent_type: "frontend" }));
	assert.equal(res.details.children[0].thinking, "xhigh");
	assert.equal(spawnedThinking(before)[UNCAPPED], "xhigh");
});

test("explicit per-task max reaches an Opus child as --thinking xhigh", async () => {
	const OPUS = "anthropic/claude-opus-5-5";
	const t = await instance({ agents: { backend: { model: OPUS, thinking: "high" } }, retries: 0 });
	const before = spawns().length;
	const res = await t.run(oneTask({ thinking: "max" }));
	assert.equal(spawnedThinking(before)[OPUS], "xhigh");
	assert.equal(res.details.children[0].thinking, "xhigh");
});

test("a model rule with thinking max reaches an Opus child as --thinking xhigh (the rule is capped too)", async () => {
	const OPUS = "anthropic/claude-opus-5-5";
	const t = await instance({ agents: { backend: { model: OPUS, thinking: "high" } }, modelRules: [{ match: "opus", maxConcurrent: 1, thinking: "max" }], retries: 0 });
	const before = spawns().length;
	const res = await t.run(oneTask());
	assert.equal(spawnedThinking(before)[OPUS], "xhigh");
	assert.equal(res.details.children[0].thinking, "xhigh");
});

test("no thinking anywhere and pi's default thinking level max: the child gets --thinking xhigh; without that default no --thinking", async () => {
	const OPUS = "anthropic/claude-opus-5-5";
	const settings = path.join(agentDir, "settings.json");
	const t = await instance({ agents: { backend: { model: OPUS } }, retries: 0 });
	try {
		fs.writeFileSync(settings, JSON.stringify({ defaultThinkingLevel: "max" }));
		let before = spawns().length;
		await t.run(oneTask());
		assert.equal(spawnedThinking(before)[OPUS], "xhigh");
		fs.writeFileSync(settings, JSON.stringify({ defaultThinkingLevel: "high" }));
		before = spawns().length;
		await t.run(oneTask());
		// No --thinking flag: the fake child's at() then reads args[0] (the runtime path), never a thinking level.
		const got = spawnedThinking(before)[OPUS];
		assert.equal(["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(got), false, `a default below max is left to pi (got ${got})`);
	} finally {
		fs.rmSync(settings, { force: true });
	}
});

test("agy argv: a -max effort in the model name runs as -xhigh; other names pass unchanged", () => {
	const modelArg = (name) => { const a = agyArgs(name, 60_000); return a[a.indexOf("--model") + 1]; };
	assert.equal(modelArg("gemini-4-neon-max"), "gemini-4-neon-xhigh");
	assert.equal(modelArg("gemini-4-neon-MAX"), "gemini-4-neon-xhigh");
	for (const n of ["gemini-4-neon-xhigh", "gemini-4-hydrogen-medium", "max-model", "gemini-4-neon", "gemini-4-maximum"]) assert.equal(modelArg(n), n, n);
});

test("explicit per-task max is capped for a Sonnet role", async () => {
	const t = await instance({ agents: { backend: { model: SONNET, thinking: "high" } }, retries: 0 });
	const before = spawns().length;
	const res = await t.run(oneTask({ thinking: "max" }));
	assert.equal(res.details.children[0].thinking, "xhigh");
	assert.equal(spawnedThinking(before)[SONNET], "xhigh");
});

test("category default: max reaches a GPT child as xhigh", async () => {
	const t = await instance({ categories: { quick: { description: "quick work", model: "openai/gpt-5.5", thinking: "max" } }, retries: 0 });
	const before = spawns().length;
	const res = await t.run(oneTask({ subagent_type: undefined, category: "quick" }));
	assert.equal(res.details.children[0].thinking, "xhigh");
	assert.equal(spawnedThinking(before)["openai/gpt-5.5"], "xhigh");
});

test("inherited session level: max is capped for the inherited GPT model", async () => {
	const t = await instance({ agents: {}, retries: 0 }, { ctxOver: { model: { provider: "openai", id: "gpt-6.1-sol" }, thinkingLevel: "max" } });
	const before = spawns().length;
	const res = await t.run(oneTask({ subagent_type: "librarian" }));
	assert.equal(res.details.children[0].thinking, "xhigh");
	assert.equal(spawnedThinking(before)["openai/gpt-6.1-sol"], "xhigh");
});

test("panel roles: each panel child is capped by its own model", async () => {
	const t = await instance({ agents: { backend: { panel: [{ model: SONNET, thinking: "max" }, { model: UNCAPPED, thinking: "max" }] } }, retries: 0 });
	const before = spawns().length;
	const res = await t.run(oneTask());
	assert.deepEqual(spawnedThinking(before), { [SONNET]: "xhigh", [UNCAPPED]: "xhigh" });
	assert.deepEqual(res.details.children.map((c) => c.thinking), ["xhigh", "xhigh"]);
});

test("difficulty router: a max decision reaches a Sonnet child and a non-GPT/Sonnet model as xhigh", async () => {
	const saved = process.env.XIEGENT_DIFFICULTY;
	delete process.env.XIEGENT_DIFFICULTY; // router on: the level now comes from the Jev decision, not the config
	try {
		let t = await instance({ agents: { backend: { model: SONNET } }, retries: 0 }, { jev: hardJev });
		let before = spawns().length;
		let res = await t.run(oneTask({ prompt: "redesign auth across modules" }));
		assert.equal(res.details.children[0].thinking, "xhigh", "router max must be capped for Sonnet");
		assert.equal(spawnedThinking(before)[SONNET], "xhigh");
		t = await instance({ agents: { backend: { model: UNCAPPED } }, retries: 0 }, { jev: hardJev });
		before = spawns().length;
		res = await t.run(oneTask({ prompt: "redesign auth across modules" }));
		assert.equal(res.details.children[0].thinking, "xhigh", "router max must be capped for every model");
		assert.equal(spawnedThinking(before)[UNCAPPED], "xhigh");
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_DIFFICULTY;
		else process.env.XIEGENT_DIFFICULTY = saved;
	}
});

test("native Gemini 4 Neon and Hydrogen accept xhigh without raising lower requests", async () => {
	for (const id of ["gemini-4-neon", "gemini-4-hydrogen"]) {
		const model = `google-ai-ultra/${id}`;
		const t = await instance({ agents: { backend: { model, thinking: "xhigh" } } });
		for (const [requested, expected] of [[undefined, "xhigh"], ["max", "xhigh"], ["high", "high"], ["medium", "medium"]]) {
			const before = spawns().length;
			const res = await t.run(oneTask({ thinking: requested }));
			assert.deepEqual(spawns().slice(before), [{ model, thinking: expected }]);
			assert.equal(res.details.children[0].thinking, expected);
		}
		for (const provider of ["google", "google-vertex"]) {
			assert.equal(capThinking(`${provider}/${id}`, "xhigh"), "xhigh");
		}
	}
});

test("only official Pi through 1.6.0 caps native Google requests at high", () => {
	const root = tmpDir("xg-thinking-cap-pi-");
	const pi = "@earendil-works/pi-coding-agent";
	const cases = [
		["1.6.0", pi, ["dist", "cli.js"], "high"],
		["1.6.0", pi, ["dist", "bundle", "cli.js"], "high"],
		["1.5.0", pi, ["dist", "cli.js"], "high"],
		["1.6.1", pi, ["dist", "cli.js"], "xhigh"],
		["1.10.0", pi, ["dist", "bundle", "cli.js"], "xhigh"],
		["1.6.0", "other-agent", ["dist", "cli.js"], "xhigh"],
		["1.6.0", pi, ["dist", "other", "cli.js"], "xhigh"],
		["unknown", pi, ["dist", "cli.js"], "xhigh"],
	];
	for (const [i, [version, name, entry, expected]] of cases.entries()) {
		const pkgDir = path.join(root, String(i));
		const script = path.join(pkgDir, ...entry);
		fs.mkdirSync(path.dirname(script), { recursive: true });
		fs.writeFileSync(script, "");
		fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name, version }));
		for (const id of ["gemini-4-neon", "gemini-4-hydrogen"]) {
			for (const provider of ["google", "google-vertex", "google-ai-ultra"]) {
				const model = `${provider}/${id}`;
				const label = `${name} ${version} ${entry.join("/")}: ${model}`;
				for (const level of ["xhigh", "max"]) {
					assert.equal(capThinking(model, level, script), provider === "google-ai-ultra" ? "xhigh" : expected, `${label} ${level}`);
				}
				for (const level of ["off", "minimal", "low", "medium", "high"]) {
					assert.equal(capThinking(model, level, script), level, `${label} ${level}`);
				}
			}
		}
	}
});

test("other Gemini models and non-native paths keep the high cap", () => {
	for (const model of ["google-ai-ultra/gemini-4-carbon", "google-ai-ultra/gemini-3.5-flash-lite", "google/gemini-4-neon-preview", "agy/gemini-4-hydrogen"]) {
		assert.equal(capThinking(model, "xhigh"), "high", model);
		assert.equal(capThinking(model, "max"), "high", model);
	}
	assert.equal(capThinking("vendor-a/gemini-3.8-flash", "max"), "high");
	assert.equal(capThinking("vendor-a/gemini-3.8-flash", "xhigh"), "high");
	assert.equal(capThinking("vendor-a/gemini-3.8-flash", "high"), "high");
	assert.equal(capThinking("vendor-a/gemini-3.8-flash", "medium"), "medium");
	assert.equal(capThinking("vendor-a/gemini-3.8-flash", "low"), "low");
	assert.equal(capThinking("vendor-a/gemini-3.8-flash", "minimal"), "minimal");
	assert.equal(capThinking("vendor-a/gemini-3.8-flash", "off"), "off");
	assert.equal(capThinking("opencode/gemini-3.8-flash", "max"), "high");
	assert.equal(capThinking("Vendor-A/Gemini-3.8-Flash", "max"), "high");
});

test("gemini cap boundaries: undefined model is capped at xhigh, undefined thinking passes through", () => {
	assert.equal(capThinking(undefined, "max"), "xhigh");
	assert.equal(capThinking("vendor-a/gemini-3.8-flash", undefined), undefined);
});

test("difficulty router: a max decision reaches a gemini child as high", async () => {
	const saved = process.env.XIEGENT_DIFFICULTY;
	delete process.env.XIEGENT_DIFFICULTY; // router on: the level now comes from the Jev decision, not the config
	try {
		const GEMINI = "vendor-a/gemini-3.8-flash";
		const t = await instance({ agents: { backend: { model: GEMINI } }, retries: 0 }, { jev: hardJev });
		const before = spawns().length;
		const res = await t.run(oneTask({ prompt: "redesign auth across modules" }));
		assert.equal(res.details.children[0].thinking, "high", "router max must be capped to high for Gemini");
		assert.equal(spawnedThinking(before)[GEMINI], "high");
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_DIFFICULTY;
		else process.env.XIEGENT_DIFFICULTY = saved;
	}
});
