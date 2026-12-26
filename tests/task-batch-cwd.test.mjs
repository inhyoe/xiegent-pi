// Batch per-item cwd (extensions/xiegent-task/index.ts): each entry in `tasks`
// may set its own `cwd`, which wins over the call-level `cwd`, which wins over
// ctx.cwd. mustRead resolution must use the same per-item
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
async function instance(ctxCwd, testDeps) {
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	factory({
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async () => {},
	}, testDeps);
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

test("a mustRead entry written as a mention is read, and an @ folder of that name wins", async () => {
	const secret = `read me ${["ghp", "_", "R1t2Y3u4I5o6P7a8S9d0F1g2H3j4K5l6Z7x8"].join("")}\n`;
	for (const dir of ["notes", "types", "@types"]) {
		fs.mkdirSync(path.join(wc, dir), { recursive: true });
		fs.writeFileSync(path.join(wc, dir, "n.txt"), secret);
	}
	const t = await instance(wa);
	const before = spawns().length;
	await t.run(item({ cwd: wc, mustRead: ["@notes/n.txt", "@types/n.txt"], single_reason: "one review of one change; nothing to split" }));
	const read = JSON.parse(spawns().slice(before)[0].mustRead);
	assert.deepEqual(read.filter((f) => f.endsWith("n.txt")), [path.join(wc, "notes", "n.txt"), path.join(wc, "@types", "n.txt")]);
});

test("mustRead entries resolve against each item's cwd", async () => {
	// Text the redactor changes is never inlined, so the file stays in PI_TASK_MUST_READ, which shows where the entry resolved.
	fs.writeFileSync(path.join(wc, "need.txt"), `read me ${["ghp", "_", "R1t2Y3u4I5o6P7a8S9d0F1g2H3j4K5l6Z7x8"].join("")}\n`);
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

test("a call that names a file on a host that does not answer is refused before anything opens it", async () => {
	const network = await import(pathToFileURL(path.join(tmp, "extensions", "shared", "network.ts")).href);
	const saved = network.defaultReachable;
	network.setDefaultReachable(() => false);
	try {
		const t = await instance(wa, { platform: "win32" });
		const before = spawns().length;
		for (const over of [
			{ mustRead: ["@//203.0.113.77/share/x.md"] },
			{ mustRead: ["\\\\203.0.113.77\\share\\한글.md"] },
			{ files: ["file://203.0.113.77/share/src/x.ts"] },
			{ files: ["a.ts", "//203.0.113.77/share/src/"] },
		]) {
			await assert.rejects(t.run(item({ cwd: wc, ...over })), /"review": the network host of .*203\.0\.113\.77.* does not answer/, JSON.stringify(over));
			await assert.rejects(t.run({ tasks: [item({ description: "fine", cwd: wb }), item({ cwd: wc, ...over })] }), /does not answer/, "no item of the batch starts");
		}
		assert.equal(spawns().length, before, "no child was started");
	} finally {
		network.setDefaultReachable(saved);
	}
});

test("the host check uses the folder the child runs in: the item's, the call's, then the session's", { skip: process.platform === "win32" ? false : "UNC folders are Windows folders" }, async () => {
	const network = await import(pathToFileURL(path.join(tmp, "extensions", "shared", "network.ts")).href);
	const saved = network.defaultReachable;
	network.setDefaultReachable(() => false);
	const share = "\\\\203.0.113.77\\share\\repo";
	const started = performance.now();
	try {
		const before = spawns().length;
		for (const entry of ["need.md", "@need.md", "@src/a.ts"]) {
			await assert.rejects((await instance(share)).run(item({ mustRead: [entry] })), /does not answer/, `${entry} in the session's folder`);
			await assert.rejects((await instance(wa)).run({ cwd: share, tasks: [item({ files: [entry] })] }), /does not answer/, `${entry} in the call's folder`);
			await assert.rejects((await instance(wa)).run(item({ cwd: share, files: [entry] })), /does not answer/, `${entry} in the item's folder`);
		}
		assert.equal(spawns().length, before);
		// One look at the share takes about 20 seconds.
		assert.ok(performance.now() - started < 15_000, `${Math.round(performance.now() - started)} ms`);
		const res = await (await instance(share)).run(item({ cwd: wc, mustRead: ["n.md"], single_reason: "one review of one change; nothing to split" }));
		assert.equal(res.details.children[0].status, "completed", "a local folder is not judged by the session's");
	} finally {
		network.setDefaultReachable(saved);
	}
});
