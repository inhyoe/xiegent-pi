// Regression test for the split of extensions/xiegent-task/index.ts into child-run.ts/render.ts:
// the live statusline (widget below the editor) calls tps(s.usage) for every visible child, and
// index.ts must import tps from ./render.ts. Node strips types without checking imports, so a
// missing import only fails when the widget actually renders a child that has usage — this test
// drives the real extension (stub pi packages + fake child, as tests/reload.test.mjs does) far
// enough to render that line and asserts the tok/s rate appears instead of a ReferenceError.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-render-wiring-home-"); // the extension's session store resolves ~ through os.homedir()

process.env.XIEGENT_DIFFICULTY = "off";

const tmp = tmpDir("xg-render-wiring-");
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
fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ agents: { reviewer: { model: "p/m" } }, retries: 0 }));

// Fake child: one turn that ends in a tool call (so the child stays "running" with usage and
// model time recorded), then it idles until killed. Usage output > 0 with genMs > 0 makes
// tps() return a "… tok/s" string for the statusline.
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	`process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n");
setTimeout(() => {
	const message = {
		role: "assistant",
		content: [{ type: "toolCall", name: "read", arguments: { path: "src/a.ts" } }],
		stopReason: "toolUse",
		provider: "p",
		model: "m",
		usage: { input: 10, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
	};
	process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");
}, 50);
setTimeout(() => {}, 15_000);
`,
);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]
delete globalThis[Symbol.for("xiegent.task.handoff")];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 5000) => {
	for (const end = Date.now() + ms; !cond(); ) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await sleep(20);
	}
};

test("the live statusline renders a running child with usage (tps is imported in index.ts)", async () => {
	const { default: factory } = await import(pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href);
	const handlers = {};
	const tools = {};
	const sent = [];
	let widgetFactory;
	const pi = {
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async (m) => sent.push(m),
	};
	factory(pi);
	const registry = { findOfType: () => undefined, classify: async () => ({ answers: {}, stopReason: "stop" }) };
	const ui = {
		notify() {},
		setWidget(_key, fn) {
			if (typeof fn === "function") widgetFactory = fn;
		},
	};
	const ctx = { hasUI: true, mode: "tui", ui, cwd: tmp, modelRegistry: registry };
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx)));

	await fire("session_start", { reason: "startup" });
	const res = await tools.task.execute(
		"call",
		{ description: "review", prompt: "review the change", single_reason: "one review of one change; nothing to split", subagent_type: "reviewer" },
		undefined,
		undefined,
		ctx,
	);
	assert.match(res.content[0].text, /Started 1 background task/);
	assert.equal(typeof widgetFactory, "function", "starting a child must mount the status widget");

	const theme = { fg: (_c, s) => s, bold: (s) => s };
	const widget = widgetFactory({ requestRender() {} }, theme);
	let line = "";
	try {
		// Before the fix this render threw "ReferenceError: tps is not defined" once the child had usage.
		await until(() => {
			line = widget.render(200).join("\n");
			return line.includes("tok/s");
		});
		assert.match(line, /review/, `statusline must show the child label: ${JSON.stringify(line)}`);
		assert.match(line, /\d+(?:\.\d+)? tok\/s/, `statusline must show the tok/s rate from tps(): ${JSON.stringify(line)}`);
	} finally {
		await fire("session_shutdown", { reason: "quit" }); // aborts the child and stops the widget ticker, even on failure
		await sleep(200);
	}
	assert.equal(sent.length, 0, "the aborted child delivers nothing");
});
