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

// An empty user agents dir: the snippet must come from the built-in role files.
const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];

/** The registered task tool of one factory run. */
async function registeredTools() {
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
	assert.ok(!/^task:/.test(snippet), `promptSnippet must not repeat the tool name: ${JSON.stringify(snippet)}`);
});

test("the task tool promptSnippet names every agent role file", async () => {
	assert.ok(roleNames.includes("qa"), "the built-in agents dir must contain qa.md");
	const tools = await registeredTools();
	const snippet = tools.task.promptSnippet;
	for (const role of roleNames) {
		assert.ok(snippet.includes(role), `promptSnippet must mention the ${role} role: ${JSON.stringify(snippet)}`);
	}
});

test("batch and flat task fields keep the same validation and only repeat required guidance", async () => {
	const { parameters } = (await registeredTools()).task;
	const flat = parameters.properties;
	const batch = flat.tasks.items;
	assert.deepEqual([...batch.required].sort(), ["description", "prompt"]);
	assert.match(batch.properties.cwd.description, /call's cwd/);
	const repeatHelp = new Set(["thinking", "single_reason", "unsplittable"]);
	for (const key of repeatHelp) assert.ok(Object.hasOwn(batch.properties, key), key);
	for (const [key, schema] of Object.entries(batch.properties)) {
		const { description: help, ...type } = schema;
		const { description: sharedHelp, ...flatType } = flat[key];
		assert.ok(sharedHelp, key);
		assert.deepEqual(type, flatType, key);
		if (repeatHelp.has(key)) assert.equal(help, sharedHelp, key);
		else if (key !== "cwd") assert.equal(help, undefined, key);
	}
	assert.match(flat.tasks.description, /matching call fields/);
	const item = { description: "review", prompt: "inspect", checks: ["npm test"] };
	assert.equal(Value.Check(parameters, item), true);
	assert.equal(Value.Check(parameters, { tasks: [item] }), true);
	assert.equal(Value.Check(parameters, { tasks: [{ prompt: "missing label" }] }), false);
	assert.equal(Value.Check(parameters, { tasks: [{ ...item, checks: "wrong type" }] }), false);
});
