// Thinking override (extensions/xiegent-task/pre-guards.ts): a per-task `thinking` replaces the
// role's level and keeps the model and fallback.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { THINKING_LEVELS, applyThinkingOverride } from "../extensions/xiegent-task/pre-guards.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-thinking-override-home-"); // the extension's session store resolves ~ through os.homedir()

// The plumbing cases at the bottom drive the real extension factory with stub pi packages and a fake child
// (the harness from tests/reload.test.mjs) and read the level back from the fake child's recorded argv and
// the returned child state, instead of matching call sites in the index.ts text.

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const role = () => ({ model: "anthropic/claude-sonnet-4", thinking: "high", fallback: ["openai/gpt-5", "google/gemini-2.5-pro"] });

test("no override returns the same object unchanged", () => {
	const m = role();
	assert.equal(applyThinkingOverride(m), m);
	assert.equal(applyThinkingOverride(m, undefined), m);
	assert.deepEqual(applyThinkingOverride(m), { model: "anthropic/claude-sonnet-4", thinking: "high", fallback: ["openai/gpt-5", "google/gemini-2.5-pro"] });
});

test("low replaces thinking and keeps the model and fallback", () => {
	const m = role();
	const out = applyThinkingOverride(m, "low");
	assert.equal(out.thinking, "low");
	assert.equal(out.model, "anthropic/claude-sonnet-4");
	assert.equal(out.fallback, m.fallback);
	// The source object is not mutated.
	assert.equal(m.thinking, "high");
});

test("medium sets thinking on an inherited object where it is undefined", () => {
	const inherited = { model: "anthropic/claude-opus-4", thinking: undefined, fallback: [] };
	const out = applyThinkingOverride(inherited, "medium");
	assert.equal(out.thinking, "medium");
	assert.equal(out.model, "anthropic/claude-opus-4");
	assert.deepEqual(out.fallback, []);
});

test("unknown override throws and lists every allowed level", () => {
	assert.throws(() => applyThinkingOverride(role(), "ultra"), (e) => {
		assert.match(e.message, /Unknown thinking "ultra"\./);
		assert.match(e.message, /Use one of:/);
		for (const level of LEVELS) assert.ok(e.message.includes(level), `message does not list ${level}`);
		return true;
	});
});

test("an empty-string override throws like any other invalid level", () => {
	assert.throws(() => applyThinkingOverride(role(), ""), (e) => {
		assert.match(e.message, /Unknown thinking ""\./);
		assert.match(e.message, /Use one of:/);
		return true;
	});
});

test("the levels list is the documented set", () => {
	assert.deepEqual(THINKING_LEVELS, LEVELS);
});

// ---- wiring: per-task thinking on every path to a spawned child ----

process.env.XIEGENT_DIFFICULTY = "off"; // thinking routing must not replace the levels under test

const tmp = tmpDir("xg-thinking-override-");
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
const BASE_CONFIG = {
	agents: { backend: { model: "p/m", thinking: "high" } },
	categories: { quick: { description: "quick work", model: "p/m", thinking: "high" } },
	retries: 0,
};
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

/** One extension instance over `config`; headless ctx unless ctxOver says otherwise. */
async function instance(config = BASE_CONFIG, ctxOver = {}) {
	writeConfig(config);
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	factory({
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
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
		modelRegistry: { findOfType: () => undefined, classify: async () => ({ answers: {}, stopReason: "stop" }) },
		...ctxOver,
	};
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx)));
	const run = (params) => tools.task.execute("call", params, undefined, undefined, ctx);
	return { run, tools, ctx, fire };
}

const oneTask = (over = {}) => ({ description: "override check", prompt: "do the work", subagent_type: "backend", single_reason: "one small change that cannot be split further", ...over });

test("agent path: per-task thinking replaces the role level and keeps the role model", async () => {
	const t = await instance();
	let before = spawns().length;
	let res = await t.run(oneTask({ thinking: "low" }));
	assert.equal(res.details.children[0].thinking, "low");
	assert.deepEqual(spawns().slice(before), [{ model: "p/m", thinking: "low" }]);
	before = spawns().length;
	res = await t.run(oneTask());
	assert.equal(res.details.children[0].thinking, "high", "without an override the role level stays");
	assert.deepEqual(spawns().slice(before), [{ model: "p/m", thinking: "high" }]);
});

test("category path: per-task thinking replaces the category level", async () => {
	const t = await instance();
	const before = spawns().length;
	const res = await t.run(oneTask({ subagent_type: undefined, category: "quick", thinking: "medium" }));
	assert.equal(res.details.children[0].thinking, "medium");
	assert.deepEqual(spawns().slice(before), [{ model: "p/m", thinking: "medium" }]);
});

test("panel path: per-task thinking applies to every panel child", async () => {
	const t = await instance({ agents: { backend: { panel: [{ model: "p/a", thinking: "high" }, { model: "p/b", thinking: "high" }] } }, retries: 0 });
	const before = spawns().length;
	const res = await t.run(oneTask({ thinking: "low" }));
	assert.deepEqual(res.details.children.map((c) => c.thinking), ["low", "low"]);
	const got = Object.fromEntries(spawns().slice(before).map((s) => [s.model, s.thinking]));
	assert.deepEqual(got, { "p/a": "low", "p/b": "low" });
});

test("inherited path: per-task thinking sets a level the session did not provide", async () => {
	const t = await instance({ agents: {}, retries: 0 }, { model: { provider: "p", id: "m" } });
	const before = spawns().length;
	const res = await t.run(oneTask({ subagent_type: "librarian", thinking: "medium" }));
	assert.equal(res.details.children[0].thinking, "medium");
	assert.deepEqual(spawns().slice(before), [{ model: "p/m", thinking: "medium" }]);
});

test("the tool schema documents thinking, with every level, on the single-task fields and on batch items", async () => {
	const t = await instance();
	const json = JSON.stringify(t.tools.task.parameters);
	assert.ok(json.split("Reasoning effort for this task only").length - 1 >= 2, `thinking must be documented twice (single fields + batch items): ${json.slice(0, 400)}`);
	assert.ok(json.includes("off, minimal, low, medium, high, xhigh, max"), "the schema must list every level");
});

// execute must build every spec (validating the thinking level of every item) before starting any
// background child, so an invalid level in the second item of a batch stops the whole batch instead of
// starting the first child and throwing afterwards. Checked behaviourally: the error is thrown, the
// spawn log is unchanged, and task_output knows no background task.
test("an invalid thinking in the second batch item errors before any background task is registered", async () => {
	const t = await instance(BASE_CONFIG, { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} } });
	await t.fire("session_start", { reason: "startup" });
	try {
		const before = spawns().length;
		await assert.rejects(
			t.run({
				tasks: [
					{ description: "look", prompt: "look around", subagent_type: "librarian" },
					{ description: "build", prompt: "do the work", subagent_type: "backend", thinking: "ultra" },
				],
			}),
			(e) => {
				assert.match(e.message, /Unknown thinking "ultra"\./);
				assert.match(e.message, /Use one of: off, minimal, low, medium, high, xhigh, max/);
				return true;
			},
		);
		assert.equal(spawns().length, before, "the valid first item must not have been spawned either");
		await assert.rejects(t.tools.task_output.execute("call", { task_id: "t1" }, undefined, undefined, t.ctx), /No background task t1/);
	} finally {
		await t.fire("session_shutdown", { reason: "quit" });
	}
});
