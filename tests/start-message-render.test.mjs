// The task tool's start message (renderResult background branch) must show why a task was not split:
// both `unsplittable` and `single_reason` reasons appear in the rendered text, not only in details.
// index.ts imports pi packages, so it is copied to a temp dir with stubs (as tests/reload.test.mjs does);
// the Text stub keeps its text so the rendered output can be read.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-start-message-home-"); // the extension's session store resolves ~ through os.homedir()

const tmp = tmpDir("xg-render-");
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
fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ agents: { reviewer: { model: "p/m" } } }));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;

test("the start message shows single_reason and unsplittable reasons", async () => {
	const { default: factory } = await import(pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href);
	const tools = {};
	factory({ on: () => () => {}, registerTool: (t) => (tools[t.name] = t), registerCommand: () => {}, registerMessageRenderer: () => {}, sendMessage: async () => {} });
	assert.equal(typeof tools.task?.renderResult, "function", "task tool must have renderResult");
	const theme = { fg: (_c, s) => s, bold: (s) => s };
	const result = {
		content: [{ type: "text", text: "Started" }],
		details: {
			background: ["t1", "t2"],
			children: [
				{ id: "t1", target: "agent:reviewer", label: "review" },
				{ id: "t2", target: "agent:backend", label: "migrate" },
			],
			singleReason: [{ description: "review", reason: "one review of one change; nothing to split" }],
			unsplittable: [{ description: "migrate", reason: "one migration file; parts cannot run apart" }],
		},
	};
	const text = String(tools.task.renderResult(result, { expanded: false }, theme)?.text ?? "");
	assert.match(text, /single_reason "review"/, `start message must show the single_reason line: ${JSON.stringify(text)}`);
	assert.match(text, /one review of one change; nothing to split/);
	assert.match(text, /unsplittable "migrate"/, `start message must still show unsplittable: ${JSON.stringify(text)}`);
});
