// Batch per-item cwd (extensions/xiegent-task/index.ts): each entry in `tasks`
// may set its own `cwd`, which wins over the call-level `cwd`, which wins over
// ctx.cwd. The skill guard and mustRead resolution must use the same per-item
// cwd. Driven through the real extension factory with stub pi packages and a
// fake child (the harness from tests/reload.test.mjs / parallel-guard.test.mjs),
// so resolution is checked by where the child actually spawned and what it saw.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-batch-cwd-home-"); // the extension's session store resolves ~ through os.homedir()

process.env.XIEGENT_DIFFICULTY = "off"; // thinking routing is not under test here

const tmp = tmpDir("xg-batch-cwd-");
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
fs.writeFileSync(
	path.join(agentDir, "xiegent-task.json"),
	JSON.stringify({ agents: { reviewer: { model: "p/m" } }, retries: 0 }),
);
// Fake child: records the cwd it was spawned with and the must-read list it got,
// then passes.
const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	`import fs from "node:fs";\nfs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ cwd: process.cwd(), mustRead: process.env.PI_TASK_MUST_READ ?? null }) + "\\n");\nconst message = { role: "assistant", content: [{ type: "text", text: "PASS\\nchecked it" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };\nprocess.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");\n`,
);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]
delete globalThis[Symbol.for("xiegent.task.handoff")];
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

/** One extension instance; headless ctx with cwd ctxCwd unless overridden. */
async function instance(ctxCwd) {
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
		cwd: ctxCwd,
		modelRegistry: { findOfType: () => undefined, classify: async () => ({ answers: {}, stopReason: "stop" }) },
	};
	const run = (params) => tools.task.execute("call", params, undefined, undefined, ctx);
	return { run, tools, ctx };
}

const wa = path.join(tmp, "wa");
const wb = path.join(tmp, "wb");
const wc = path.join(tmp, "wc");
for (const d of [wa, wb, wc]) fs.mkdirSync(d, { recursive: true });
const item = (over = {}) => ({ description: "review", prompt: "review the change", subagent_type: "reviewer", ...over });

test("batch items run in their own cwd, falling back to the call cwd, then ctx.cwd", async () => {
	const t = await instance(wa);
	const before = spawns().length;
	const res = await t.run({
		cwd: wb,
		tasks: [item({ description: "own dir", cwd: wc }), item({ description: "call dir" })],
	});
	assert.equal(res.details.children.filter((c) => c.status === "completed").length, 2);
	const got = spawns().slice(before).map((s) => s.cwd).sort();
	assert.deepEqual(got, [wb, wc].sort(), `children must spawn in the item cwd and the call cwd: ${JSON.stringify(got)}`);
});

test("with neither item nor call cwd, the child runs in ctx.cwd", async () => {
	const t = await instance(wa);
	const before = spawns().length;
	const res = await t.run(item({ single_reason: "one review of one change; nothing to split" }));
	assert.equal(res.details.children[0].status, "completed");
	assert.deepEqual(spawns().slice(before).map((s) => s.cwd), [wa]);
});

test("the files skill guard resolves each item's files against its own cwd", async () => {
	// wc/skills/foo/SKILL.md misses research.md -> violation; wb's copy is complete.
	for (const d of [wb, wc]) {
		fs.mkdirSync(path.join(d, "skills", "foo"), { recursive: true });
		fs.writeFileSync(path.join(d, "skills", "foo", "SKILL.md"), "# foo\n");
	}
	for (const f of ["research.md", "usage.md"]) fs.writeFileSync(path.join(wb, "skills", "foo", f), "notes\n");
	const t = await instance(wa);
	const before = spawns().length;
	await assert.rejects(
		t.run({ tasks: [item({ description: "bad dir", cwd: wc, files: ["skills/foo/SKILL.md"] }), item({ description: "good dir", cwd: wb, files: ["skills/foo/SKILL.md"] })] }),
		(e) => {
			assert.match(e.message, /Skill guard/);
			assert.ok(e.message.includes(path.join(wc, "skills", "foo", "research.md").replace(/\\/g, "/")), `violation must name the wc copy: ${e.message}`);
			assert.ok(!e.message.includes(path.join(wb, "skills", "foo").replace(/\\/g, "/")), `the wb copy is complete and must not be blamed: ${e.message}`);
			return true;
		},
	);
	assert.equal(spawns().length, before, "a refused batch spawns nothing");
});

test("mustRead entries resolve against each item's cwd", async () => {
	fs.writeFileSync(path.join(wc, "need.txt"), "read me\n");
	const t = await instance(wa);
	const before = spawns().length;
	const res = await t.run({
		tasks: [item({ description: "has file", cwd: wc, mustRead: ["need.txt"] }), item({ description: "missing file", cwd: wb, mustRead: ["need.txt"] })],
	});
	assert.equal(res.details.children.filter((c) => c.status === "completed").length, 2);
	const byCwd = Object.fromEntries(spawns().slice(before).map((s) => [s.cwd, s.mustRead]));
	const readC = JSON.parse(byCwd[wc]);
	assert.ok(readC.includes(path.join(wc, "need.txt")), `the wc child must read wc/need.txt: ${byCwd[wc]}`);
	assert.ok(byCwd[wb] === "" || byCwd[wb] === "[]", `the wb child has no need.txt, so its must-reads stay empty: ${byCwd[wb]}`);
});
