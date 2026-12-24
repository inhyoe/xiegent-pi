// Requirement A1 and A2 of docs/specs/2026-11-12-team-specialization-design.md: the three new role
// definition files (tools, final-format) and their model entries in config/xiegent-task.json.
// A1-1 drives the real entry point (tests/role-prompt-blocks.test.mjs): a copied extension tree with
// stub pi packages, the task tool run against a fake `pi --mode rpc` child that logs its --tools.
// A1-2 reads the final-format value from each definition file and matches it with matchesFormat, the
// same function the child uses (extensions/xiegent-task/child-run.ts:645).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { matchesFormat } from "../extensions/xiegent-task/child-guards.ts";
import { ruleFor } from "../extensions/xiegent-task/child-run.ts";
import { configuredModelIds } from "../extensions/xiegent-task/retry.ts";
import { parseTaskConfig } from "../extensions/xiegent-task/spec.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // no Jev routing: these tests cover the definitions and the config
delete process.env.XIEGENT_DOCS_MCP; // Scenario 2-1: docs-mcp entries are expected below
tmpHome("xg-team-roles-home-"); // the extension's session store resolves ~ through os.homedir()

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const agentsDir = path.join(repoRoot, "extensions", "xiegent-task", "agents");

const tmp = tmpDir("xg-team-roles-");
const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

const root = path.join(tmp, "root");
fs.cpSync(path.join(repoRoot, "extensions"), path.join(root, "extensions"), { recursive: true });
fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
fs.cpSync(path.join(tmp, "node_modules"), path.join(root, "node_modules"), { recursive: true });
const extensionHref = pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href;

// The agent dir: the task config only, so every role definition comes from the copied built-in tree.
const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir, { recursive: true });
fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ retries: 0 }));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];

// ---- fake child: one assistant turn, then agent_settled, logging its --tools value

const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawns = () =>
	fs.existsSync(spawnLog)
		? fs
				.readFileSync(spawnLog, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l))
		: [];
const fakeChild = path.join(tmp, "fake-pi-oneshot.mjs");
fs.writeFileSync(
	fakeChild,
	[
		'import fs from "node:fs";',
		"const argv = process.argv;",
		'const log = (obj) => { try { fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify(obj) + "\\n"); } catch {} };',
		'log({ event: "spawn", tools: argv[argv.indexOf("--tools") + 1] ?? "" });',
		'const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
	].join("\n"),
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 20000, what = "condition") => {
	for (const end = performance.now() + ms; ; ) {
		if (await cond()) return;
		if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
};
let copies = 0;

/** One extension instance, then one task call for `role`; returns the tool list the child was spawned with. */
async function childTools(role) {
	const { default: factory } = await import(`${extensionHref}?copy=${++copies}`);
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
		{ codegraphOpts: { pathDirs: [] } },
	);
	const ctx = { hasUI: false, mode: "print", cwd: tmp, modelRegistry: { findOfType: () => undefined, classify: async () => undefined } };
	process.argv[1] = fakeChild;
	const before = spawns().length;
	await tools.task.execute("call", { description: role, prompt: "work", subagent_type: role, single_reason: "one prompt check of one task; nothing to split" }, undefined, undefined, ctx);
	await until(() => spawns().length > before, 20000, `a spawn of ${role}`);
	return String(spawns()[before].tools ?? "")
		.split(",")
		.filter(Boolean);
}

/** The frontmatter lines of a role definition file, keyed by their key (parseAgentFile's split rules). */
function frontmatter(role) {
	const raw = fs.readFileSync(path.join(agentsDir, `${role}.md`), "utf8").replace(/\r\n/g, "\n");
	const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
	assert.ok(m, `${role}.md has a frontmatter block`);
	const fm = {};
	for (const line of m[1].split("\n")) {
		const i = line.indexOf(":");
		if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, "");
	}
	return fm;
}

// ---------------------------------------------------------------- A1-1

const ROLE_TOOLS = {
	"security-reviewer": ["read", "grep", "find", "ls", "bash"],
	planner: ["read", "grep", "find", "ls", "write", "edit"],
	debugger: ["read", "grep", "find", "ls", "bash"],
};

test("A1-1: each new role is loaded by name and its child gets exactly the specified tools", async () => {
	// Catches: a file whose frontmatter name differs from its file name (then subagent_type is unknown),
	// an edit-limit key (it strips write/edit from planner), or a tool outside the table.
	for (const [role, expected] of Object.entries(ROLE_TOOLS)) {
		const tools = await childTools(role);
		// child-run adds the two reporting tools and the docs-mcp entries to every child.
		assert.deepEqual(tools, [...expected, "ask_lead", "report_lead", "codemode", "tool_search", "mcp__context7__*", "mcp__grep_app__*"], `${role} --tools`);
		const fm = frontmatter(role);
		assert.equal(fm.name, role, `${role}.md frontmatter name`);
		assert.ok(!("edit-limit" in fm), `${role}.md has no edit-limit key`);
	}
});

// ---------------------------------------------------------------- A1-2

test("A1-2: the new roles' final-format patterns accept and reject the specified first lines", () => {
	// Catches: a pattern written differently from the spec table (an optional colon, a case-insensitive
	// flag, a missing end anchor), which would let a wrong first line through the child's format check.
	const cases = {
		"security-reviewer": {
			accept: ["PASS\nBypass checklist", "FAIL\n- a row that got through"],
			reject: ["Looks good", "FAILED\n- a row", "pass\nBypass checklist"],
		},
		planner: {
			accept: ["WROTE\n- docs/specs/x-design.md", "BLOCKED"],
			reject: ["Done", "WROTE: docs/specs/x-design.md", "wrote"],
		},
		debugger: {
			accept: ["CAUSE: probable\n- h1", "CAUSE: confirmed\n- h1", "CAUSE: unknown\n"],
			reject: ["CAUSE: maybe", "cause: confirmed", "CAUSE: probable cause"],
		},
	};
	for (const [role, { accept, reject }] of Object.entries(cases)) {
		const pattern = frontmatter(role)["final-format"];
		assert.ok(pattern, `${role}.md has a final-format`);
		assert.ok(frontmatter(role)["final-format-hint"], `${role}.md has a final-format-hint`);
		for (const text of accept) assert.ok(matchesFormat(pattern, text), `${role} accepts ${JSON.stringify(text)}`);
		for (const text of reject) assert.ok(!matchesFormat(pattern, text), `${role} rejects ${JSON.stringify(text)}`);
	}
});

// ---------------------------------------------------------------- A2-1

// Decision D6 of docs/specs/2026-11-29-agy-pi-split.md (Xiegent-Pi split, 2026-11-29): the shipped mapping
// is the live overlay's of 2026-11-27, Anthropic plus Command Code DeepSeek only. Other provider models
// left it: the live pi has no such provider package.
const OPUS = "anthropic/claude-opus-5-6";
const SONNET = "anthropic/claude-sonnet-5-6";
const DEEPSEEK = "commandcode/deepseek/deepseek-v4.1-flash-fast";
const MODELS = {
	"security-reviewer": { model: "anthropic/claude-fable-5-2", thinking: "xhigh", fallback: [OPUS] },
	reviewer: { model: OPUS, thinking: "xhigh", fallback: [SONNET] },
	backend: { model: OPUS, thinking: "xhigh", fallback: [SONNET] },
	planner: { model: OPUS, thinking: "xhigh", fallback: [SONNET] },
	debugger: { model: OPUS, thinking: "xhigh", fallback: [SONNET] },
	frontend: { model: SONNET, thinking: "xhigh", fallback: undefined },
	designer: { model: SONNET, thinking: "xhigh", fallback: undefined },
	explore: { model: DEEPSEEK, thinking: "high", fallback: [SONNET] },
	librarian: { model: DEEPSEEK, thinking: "high", fallback: [SONNET] },
	devops: { model: DEEPSEEK, thinking: "xhigh", fallback: [SONNET] },
	qa: { model: DEEPSEEK, thinking: "low", fallback: [SONNET] },
};

test("A2-1: the shipped config parses cleanly and maps every role to the specified model", () => {
	// Catches: a missing entry (the role inherits the parent model), a thinking level the parser rejects,
	// a fallback pointing at the role's own model, or a role added without a decision here.
	const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xiegent-task.json"), "utf8"));
	assert.deepEqual(Object.keys(raw.agents).sort(), Object.keys(MODELS).sort(), "the config maps exactly these roles");
	const { config, warnings } = parseTaskConfig(raw);
	assert.deepEqual(warnings, [], "the shipped config parses without warnings");
	for (const [role, expected] of Object.entries(MODELS)) {
		const parsed = config.agents[role];
		assert.ok(parsed, `agents.${role} is in the config`);
		assert.equal(parsed.model, expected.model, `agents.${role}.model`);
		assert.equal(parsed.thinking, expected.thinking, `agents.${role}.thinking`);
		assert.deepEqual(parsed.fallback, expected.fallback, `agents.${role}.fallback`);
	}
});

test("A2-1: backend has no difficulty route, so every backend task runs on its configured model", () => {
	// Catches: a route.simple list reintroduced on backend, which would send simple work to another model.
	const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xiegent-task.json"), "utf8"));
	const { config } = parseTaskConfig(raw);
	assert.equal(config.agents.backend.route, undefined, "agents.backend.route is absent");
});

test("A2-1: the shipped config has no modelRules, so every role and fallback keeps the role's own thinking and slots", () => {
	// Catches: a rule left behind for a model no role uses (the gemini-4-* and gemini rules matched nothing
	// after 2026-11-24), or a broad rule that would change a role's thinking or slots. ruleFor is the lookup
	// runChild uses for the spawn's --thinking and its slot (child-run.ts runChild).
	const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xiegent-task.json"), "utf8"));
	const { config } = parseTaskConfig(raw);
	assert.deepEqual(raw.modelRules, [], "the shipped config ships no modelRules");
	for (const [role, entry] of Object.entries(config.agents)) {
		for (const model of [entry.model, ...(entry.fallback ?? [])]) {
			assert.equal(ruleFor(config.modelRules, model), undefined, `${role} ${model} keeps the role's own thinking`);
		}
	}
});

test("A2-1: the shipped config uses native Neon for cross-review with agy Neon as its first fallback, and agy otherwise only for multimodal", () => {
	// Catches: a provider the live pi does not have reintroduced anywhere in agents or categories (model,
	// fallback, route.simple, panel): a child would fail on it, or wait out a 30-minute rest after a 403.
	const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xiegent-task.json"), "utf8"));
	const { config } = parseTaskConfig(raw);
	// `agy/` ids are not pi provider ids: they start the installed agy CLI headless and move to the fallback once on
	// failure (extensions/xiegent-task/agy-child.ts), so D6's reasons do not apply. Only multimodal starts
	// on agy, and cross-review falls back to agy Neon (owner request 2026-12-22); every other id, both categories'
	// last fallbacks included, stays under the pi provider assertions below.
	const ids = configuredModelIds(config).filter((id) => !id.startsWith("agy/"));
	const agyIds = configuredModelIds(config).filter((id) => id.startsWith("agy/"));
	const agyModels = Object.entries(config.categories ?? {}).filter(([, c]) => c.model?.startsWith("agy/")).map(([name, c]) => `${name}=${c.model}`).sort();
	assert.deepEqual(agyModels, ["multimodal=agy/gemini-4-hydrogen-medium"], "agy/ ids are only the model of the multimodal category");
	assert.deepEqual(agyIds.sort(), ["agy/gemini-4-hydrogen-medium", "agy/gemini-4-neon-xhigh"], "no other agy/ id in agents, fallback, route.simple or panel");
	assert.deepEqual(config.categories["cross-review"].fallback, ["agy/gemini-4-neon-xhigh", "commandcode/deepseek/deepseek-v4.1-flash-fast"]);
	assert.ok(ids.includes(config.categories.multimodal.fallback[0]) && ids.includes(config.categories["cross-review"].fallback[1]), "the two categories' last fallbacks stay under the pi provider assertions");
	assert.equal(config.categories["cross-review"].model, "google-ai-ultra/gemini-4-neon");
	assert.deepEqual(ids.filter((id) => id.startsWith("google-ai-ultra/")), ["google-ai-ultra/gemini-4-neon"]);
	for (const id of ids.filter((id) => id !== "google-ai-ultra/gemini-4-neon")) {
		const provider = id.split("/")[0];
		assert.ok(!["antigravity", "google", "muse-sdk"].includes(provider), `${id} uses no antigravity, google or muse-sdk provider`);
		assert.ok(!/gemini|muse/i.test(id), `${id} is no Gemini or Muse model`);
		assert.ok(["anthropic", "commandcode"].includes(provider), `${id} is an Anthropic or Command Code model`);
	}
	const text = fs.readFileSync(path.join(repoRoot, "config", "xiegent-task.json"), "utf8");
	assert.ok(!/antigravity\/|google\/|muse-sdk\//.test(text), "the config file text names no antigravity/, google/ or muse-sdk/ id");
});

test("A2-1: memory reflection and tidy run on the cheap-tier DeepSeek, in the shipped config and as the code default (D6)", () => {
	// Catches: config/xiegent-memory.json, or the default the memory extension uses when the config names no
	// model, still pointing at a removed provider's model, which has
	// no provider package in the live pi, so every Reflection and tidy run would fail.
	const memory = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xiegent-memory.json"), "utf8"));
	assert.equal(memory.reflection.model, DEEPSEEK, "config/xiegent-memory.json reflection model");
	const source = fs.readFileSync(path.join(repoRoot, "extensions", "xiegent-memory", "index.ts"), "utf8");
	assert.match(source, new RegExp(`const DEFAULT_REFLECTION_MODEL = "${DEEPSEEK.replace(/[.]/g, "\\.")}";`), "the code default is the same DeepSeek id");
	assert.ok(!/reflCfg\.model \?\? "/.test(source), "reflection and tidy take the default from DEFAULT_REFLECTION_MODEL, not an inline id");
	for (const file of [path.join("config", "xiegent-memory.json"), path.join("config", "packages.json")]) {
		const text = fs.readFileSync(path.join(repoRoot, file), "utf8");
		assert.ok(!/antigravity|muse-sdk|pi-muse|google\//.test(text), `${file} names no Antigravity, Muse or Google provider or package`);
	}
});

test("A2-1: the shipped config names no GPT or OpenAI model", () => {
	// Catches: a GPT/OpenAI id reintroduced anywhere in agents (model, fallback, route.simple, panel).
	// User decision 2026-11-19: xiegent no longer uses GPT models.
	const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xiegent-task.json"), "utf8"));
	const { config } = parseTaskConfig(raw);
	const ids = configuredModelIds(config);
	assert.ok(ids.length > 0, "the shipped config names models");
	for (const id of ids) {
		const [provider, ...rest] = id.split("/");
		assert.ok(!/gpt/i.test(id), `${id} names no GPT model`);
		assert.ok(!/^openai(-codex.*)?$/.test(provider), `${id} uses no OpenAI provider`);
	}
});

test("README.ko.md provider table lists exactly the providers the role mapping uses, and its fallback claim matches the config (D6)", () => {
	// Catches: a dropped provider row coming back, a provider the config needs
	// with no row, or the anthropic row claiming a fallback for roles that have none (frontend, designer).
	const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xiegent-task.json"), "utf8"));
	const { config } = parseTaskConfig(raw);
	const used = new Set();
	for (const entry of Object.values(config.agents)) {
		for (const id of [entry.model, ...(entry.fallback ?? [])]) if (id) used.add(id.split("/")[0]);
	}
	const lines = fs.readFileSync(path.join(repoRoot, "README.ko.md"), "utf8").split(/\r?\n/);
	const start = lines.findIndex((line) => line.startsWith("| 공급자 | 쓰는 곳 |"));
	assert.ok(start >= 0, "README.ko.md has the provider table (header row | 공급자 | 쓰는 곳 |)");
	const rows = [];
	for (const line of lines.slice(start + 2)) {
		if (!line.startsWith("|")) break;
		rows.push(line.split("|").slice(1, -1).map((cell) => cell.trim()));
	}
	assert.deepEqual(rows.map(([provider]) => provider.replace(/`/g, "")).sort(), [...used].sort());

	const noFallback = Object.keys(config.agents).filter((role) => !(config.agents[role].fallback ?? []).length);
	assert.deepEqual(noFallback.sort(), ["designer", "frontend"], "the README sentence below names exactly these roles");
	assert.equal(Object.keys(config.agents).length - noFallback.length, 9, "the README sentence below says 아홉");
	const anthropic = rows.find(([provider]) => provider === "`anthropic`");
	assert.ok(anthropic, "README.ko.md has an anthropic row");
	assert.ok(!anthropic[1].includes("모든 역할"), "no fallback claim for every role");
	assert.ok(anthropic[1].includes("frontend·designer를 뺀 아홉 역할의 대체"), anthropic[1]);
});

test("README.md (English) provider table lists exactly the providers the role mapping uses, and its fallback claim matches the config", () => {
	const { config } = parseTaskConfig(JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xiegent-task.json"), "utf8")));
	const used = new Set();
	for (const entry of Object.values(config.agents)) {
		for (const id of [entry.model, ...(entry.fallback ?? [])]) if (id) used.add(id.split("/")[0]);
	}
	const lines = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8").split(/\r?\n/);
	const start = lines.findIndex((line) => line.startsWith("| Provider | Used for |"));
	assert.ok(start >= 0, "README.md has the provider table (header row | Provider | Used for |)");
	const rows = [];
	for (const line of lines.slice(start + 2)) {
		if (!line.startsWith("|")) break;
		rows.push(line.split("|").slice(1, -1).map((cell) => cell.trim()));
	}
	assert.deepEqual(rows.map(([provider]) => provider.replace(/`/g, "")).sort(), [...used].sort());
	const noFallback = Object.keys(config.agents).filter((role) => !(config.agents[role].fallback ?? []).length);
	assert.equal(Object.keys(config.agents).length - noFallback.length, 9, "the README sentence below says nine");
	const anthropic = rows.find(([provider]) => provider === "`anthropic`");
	assert.ok(anthropic, "README.md has an anthropic row");
	assert.ok(!/all roles|every role/.test(anthropic[1]), "no fallback claim for every role");
	assert.ok(anthropic[1].includes("fallback for the nine roles other than frontend·designer"), anthropic[1]);
});

test("the setup skill and the models.json template name only the providers the role mapping uses (D6)", () => {
	// Catches: the setup skill's provider sentence drifting from the config (it listed more providers than
	// the mapping uses), or the models.json template configuring a
	// provider the mapping dropped (it kept an override under `meta`).
	const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xiegent-task.json"), "utf8"));
	const { config } = parseTaskConfig(raw);
	const used = new Set();
	for (const entry of Object.values(config.agents)) {
		for (const id of [entry.model, ...(entry.fallback ?? [])]) if (id) used.add(id.split("/")[0]);
	}

	const skill = fs.readFileSync(path.join(repoRoot, "skills", "xiegent-setup", "SKILL.md"), "utf8");
	const line = skill.split(/\r?\n/).find((l) => l.startsWith("The providers used by "));
	assert.ok(line, "SKILL.md has the provider sentence");
	const from = line.indexOf(" are:");
	assert.ok(from >= 0, line);
	const list = line.slice(from, line.indexOf(".", from));
	assert.deepEqual([...list.matchAll(/`([^`]+)`/g)].map((m) => m[1]).sort(), [...used].sort());
	// The official provider name `openai-codex` is allowed (R5/R7); only numbered accounts stay out.
	const numbered = /openai-codex-\d+|anthropic-\d+/;
	assert.match(["openai-codex", "2"].join("-"), numbered, "the narrowed pattern still catches a numbered Codex account");
	assert.match(["anthropic", "3"].join("-"), numbered, "the narrowed pattern still catches a numbered Anthropic account");
	assert.match(skill, /\/login openai-codex(?![-\w])/, "SKILL.md names the official Codex login");
	assert.doesNotMatch(skill, /antigravity|muse-sdk|google\//);
	assert.doesNotMatch(skill, numbered);

	const exampleText = fs.readFileSync(path.join(repoRoot, "config", "models.example.json"), "utf8");
	const example = JSON.parse(exampleText);
	assert.ok(example.providers && typeof example.providers === "object" && !Array.isArray(example.providers), "providers is an object");
	for (const provider of Object.keys(example.providers)) assert.ok(used.has(provider), `models.example.json configures ${provider}, which no role uses`);
	assert.doesNotMatch(exampleText, /muse|antigravity|gemini|google|openai/i);
});

// The docs' role table and the shipped config drift apart quietly (2026-11-24: reviewer moved to Opus,
// backend stopped routing to DeepSeek, the Gemini providers left the roles). Each role named in
// config.agents must be the primary role of exactly one row, and that row's model name must match the id.
const MODEL_NAMES = {
	"claude-opus-5-6": "Claude Opus 5.6",
	"claude-sonnet-5-6": "Claude Sonnet 5.6",
	"claude-fable-5-2": "Claude Fable 5.2",
	"deepseek-v4.1-flash": "DeepSeek V4.1 Flash",
};

const modelTableRows = (file, header = "| 모델 | 맡는 역할 |") => {
	const lines = fs.readFileSync(path.join(repoRoot, file), "utf8").split(/\r?\n/);
	const start = lines.findIndex((line) => line.startsWith(header));
	assert.ok(start >= 0, `${file} has the model table (header row ${header})`);
	const rows = [];
	for (const line of lines.slice(start + 2)) {
		if (!line.startsWith("|")) break;
		rows.push(
			line
				.split("|")
				.slice(1, -1)
				.map((cell) => cell.trim()),
		);
	}
	assert.ok(rows.length > 0, `${file} has model rows`);
	return rows;
};

// The primary roles are the part before the first "("; a bare "... 대체" cell is a fallback-only row.
const primaryRoles = (cell, fallbackOnly = /대체$/) => {
	const cut = cell.indexOf("(");
	if (cut < 0 && fallbackOnly.test(cell)) return null;
	return (cut < 0 ? cell : cell.slice(0, cut))
		.split("·")
		.map((role) => role.trim())
		.filter(Boolean);
};

test("README.md (English) model table names each role's configured model", () => {
	const { config } = parseTaskConfig(JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xiegent-task.json"), "utf8")));
	const rows = modelTableRows("README.md", "| Model | Roles |");
	for (const [role, entry] of Object.entries(config.agents)) {
		const model = entry.model ?? "";
		const fragment = Object.keys(MODEL_NAMES).find((id) => model.includes(id));
		assert.ok(fragment, `no model name in this test's mapping matches ${role}'s configured model "${model}"`);
		const found = rows.filter(([, roles]) => (primaryRoles(roles, /fallback$/) ?? []).includes(role));
		assert.equal(found.length, 1, `README.md: exactly one row lists ${role} as a primary role, found ${found.length}`);
		assert.ok(found[0][0].startsWith(MODEL_NAMES[fragment]), `README.md: ${role} runs on ${model}, so its row must start with ${MODEL_NAMES[fragment]} (row says ${found[0][0]})`);
	}
});

test("README.ko.md and docs/models.md model tables name each role's configured model", () => {
	const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xiegent-task.json"), "utf8"));
	const { config } = parseTaskConfig(raw);
	for (const file of ["README.ko.md", path.join("docs", "models.md")]) {
		const rows = modelTableRows(file);
		for (const [role, entry] of Object.entries(config.agents)) {
			const model = entry.model ?? "";
			const fragment = Object.keys(MODEL_NAMES).find((id) => model.includes(id));
			assert.ok(
				fragment,
				`${file}: no model name in this test's mapping matches ${role}'s configured model "${model}" — fix the doc table and the mapping in this test together`,
			);
			const found = rows.filter(([, roles]) => (primaryRoles(roles) ?? []).includes(role));
			assert.equal(found.length, 1, `${file}: exactly one row lists ${role} as a primary role, found ${found.length}`);
			assert.ok(
				found[0][0].startsWith(MODEL_NAMES[fragment]),
				`${file}: ${role} runs on ${model}, so its row must start with ${MODEL_NAMES[fragment]} (row says ${found[0][0]})`,
			);
		}
	}
});
