// The task tool's promptSnippet (extensions/xiegent-task/index.ts) is rendered by pi as
// "- <tool name>: <snippet>", so the snippet must not repeat "task:" itself, and it must name
// every role the extension actually loads (qa was missing from the old static list).
// This drives the real extension factory with stub pi packages (as tests/route-model.test.mjs does).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-prompt-snippet-home-"); // the extension's session store resolves ~ through os.homedir()

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const agentsDir = path.join(repoRoot, "extensions", "xiegent-task", "agents");
const roleNames = fs
	.readdirSync(agentsDir)
	.filter((f) => f.endsWith(".md"))
	.map((f) => f.slice(0, -3));

const tmp = tmpDir("xg-prompt-snippet-");
fs.cpSync(path.join(repoRoot, "extensions"), path.join(tmp, "extensions"), { recursive: true });
fs.mkdirSync(path.join(tmp, "config"));
fs.copyFileSync(path.join(repoRoot, "config", "xiegent-task.json"), path.join(tmp, "config", "xiegent-task.json"));
const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text {}\nexport const truncateToWidth = (s) => s;\n");
// Keep Pi stubbed but use the installed TypeBox, including its non-enumerable optional markers.
stub("typebox", `export { Type } from ${JSON.stringify(import.meta.resolve("typebox"))};\n`);

// No role overrides; an empty config overlays the shipped config.
const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];

/** The registered tools of one factory run. */
async function registeredTools(config = {}) {
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify(config));
	const { default: factory } = await import(pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href);
	const tools = {};
	factory({
		on: () => () => {},
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async () => {},
	});
	return tools;
}

test("the task tool promptSnippet does not start with \"task:\"", async () => {
	const tools = await registeredTools();
	const snippet = tools.task?.promptSnippet;
	assert.equal(typeof snippet, "string", "the task tool must have a promptSnippet");
	assert.ok(!snippet.startsWith("task:"), `promptSnippet must not repeat the tool name: ${JSON.stringify(snippet)}`);
});

test("the task tool promptSnippet names every agent role file", async () => {
	assert.ok(roleNames.includes("qa"), "the built-in agents dir must contain qa.md");
	const tools = await registeredTools();
	const snippet = tools.task.promptSnippet;
	for (const role of roleNames) {
		assert.ok(snippet.includes(role), `promptSnippet must mention the ${role} role: ${JSON.stringify(snippet)}`);
	}
});

test("the shipped task definition is at most 7,000 characters and names every role", async (t) => {
	const { name, description, parameters } = (await registeredTools()).task;
	const length = JSON.stringify({ name, description, parameters }).length;
	t.diagnostic(`Serialized task definition: ${length} characters`);
	assert.ok(length <= 7000, `Serialized task definition is ${length} characters (max 7000)`);
	const shipped = JSON.parse(fs.readFileSync(path.join(tmp, "config", "xiegent-task.json"), "utf8"));
	for (const key of [...roleNames, ...Object.keys(shipped.categories)]) {
		const lines = description.split("\n").filter((line) => line.startsWith(`- ${key}: `));
		assert.equal(lines.length, 1, key);
		assert.ok(lines[0].length <= 110, lines[0]);
	}
	assert.match(description, /isolated context.*large search.*small or sequential/);
	assert.match(description, /child sees only its prompt/);
	assert.match(description, /background.*notification.*Do not poll/);
	assert.match(description, /`tasks` for independent jobs/);
	assert.match(description, /task_send.*resume/);
	assert.match(description, /schedule.*one-shot.*ISO 8601.*interval.*5-field cron/);
	assert.doesNotMatch(description, /\b(?:MUST|NEVER)\b/);
});

test("the description includes custom category purposes and names roles without descriptions", async (t) => {
	const userAgents = path.join(agentDir, "agents");
	fs.mkdirSync(userAgents);
	t.after(() => fs.rmSync(userAgents, { recursive: true, force: true }));
	fs.writeFileSync(path.join(userAgents, "with-empty-description.md"), "---\nname: with-empty-description\ndescription:\n---\nWork.");
	fs.writeFileSync(path.join(userAgents, "without-description.md"), "---\nname: without-description\n---\nWork.");
	const { task } = await registeredTools({
		categories: {
			writing: { description: "Draft changelogs. Second sentence is omitted." },
			translation: { description: "Translate public release notes for multiple locales ".repeat(4) + "\nPrivate second line." },
		},
	});
	const lines = task.description.split("\n");
	assert.ok(lines.includes("- writing: Draft changelogs."));
	const translation = lines.find((line) => line.startsWith("- translation: Translate"));
	assert.ok(translation && translation.length <= 110, translation);
	assert.doesNotMatch(task.description, /Private second line/);
	assert.ok(lines.includes("- with-empty-description"));
	assert.ok(lines.includes("- without-description"));
});

test("batch and flat task fields keep validation and share concise guidance", async () => {
	const { parameters } = (await registeredTools()).task;
	const flat = parameters.properties;
	const batch = flat.tasks.items;
	assert.deepEqual([...batch.required].sort(), ["description", "prompt"]);
	assert.match(batch.properties.cwd.description, /call's cwd/);
	const itemFields = [
		"description", "prompt", "subagent_type", "category", "files", "scope", "hard", "impl_model",
		"review_mode", "reviewer_model", "final_review", "thinking", "mustRead", "cwd", "worktree", "timeout_minutes", "resume", "checks",
	];
	assert.deepEqual(Object.keys(batch.properties).sort(), itemFields.sort());
	assert.deepEqual(Object.keys(flat).sort(), [...itemFields, "tasks", "schedule"].sort());
	for (const [key, field] of Object.entries(flat)) assert.ok(field.description?.length <= 160, key);
	for (const [key, schema] of Object.entries(batch.properties)) {
		const { description: help, ...type } = schema;
		const { description: sharedHelp, ...flatType } = flat[key];
		assert.ok(sharedHelp, key);
		assert.deepEqual(type, flatType, key);
		if (key !== "cwd") assert.equal(help, undefined, key);
	}
	assert.match(flat.tasks.description, /matching call fields/);
	const item = { description: "review", prompt: "inspect", checks: ["npm test"] };
	assert.equal(Value.Check(parameters, item), true);
	assert.equal(Value.Check(parameters, { tasks: [item] }), true);
	const legacy = { ...item, unsplittable: { ignored: true }, single_reason: "ignored" };
	assert.equal(Value.Check(parameters, legacy), true);
	assert.equal(Value.Check(parameters, { tasks: [legacy] }), true);
	assert.equal(Value.Check(parameters, { tasks: [{ prompt: "missing label" }] }), false);
	assert.equal(Value.Check(parameters, { tasks: [{ ...item, checks: "wrong type" }] }), false);
});
