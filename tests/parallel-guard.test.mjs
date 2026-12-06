// Parallel guard (extensions/xiegent-task/pre-guards.ts): a single task that should have been split is refused.
// Pure cases import the guard directly; the wiring cases at the bottom drive the real extension factory with
// stub pi packages and a fake child (the harness from tests/reload.test.mjs), so a refusal is checked by its
// thrown error and by the fake child's spawn log staying unchanged, not by reading index.ts as text.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parallelGuardViolation } from "../extensions/xiegent-task/pre-guards.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-parallel-guard-home-"); // the extension's session store resolves ~ through os.homedir()

const reason = "one migration file; parts cannot run apart";
const message = (description) =>
	`Parallel guard: "${description}" was sent as a single task. First check whether it splits into independent parts that share no decisions or files (e.g. one librarian per source, unrelated changes A and B) and send them together in \`tasks\`. One feature with its tests is one part for one implementer: then set \`single_reason\` to say so (at least 20 characters).`;

test("a single librarian task without a reason is refused and the message names it", () => {
	const out = parallelGuardViolation([{ description: "Read the two specs", subagent_type: "librarian" }]);
	assert.equal(out, message("Read the two specs"));
	assert.match(out, /"Read the two specs"/);
	assert.match(out, /`tasks`/);
	assert.match(out, /`single_reason`/);
});

test("a batch of 2 tasks passes", () => {
	assert.equal(parallelGuardViolation([
		{ description: "a", subagent_type: "librarian" },
		{ description: "b", subagent_type: "backend" },
	]), undefined);
});

test("a devops single task passes (exempt by default)", () => {
	assert.equal(parallelGuardViolation([{ description: "Deploy the app", subagent_type: "devops" }]), undefined);
});

test("a reason of 20+ characters passes; a short or blank reason is refused", () => {
	const task = { description: "m", subagent_type: "librarian" };
	assert.equal(parallelGuardViolation([{ ...task, single_reason: reason }]), undefined);
	assert.equal(parallelGuardViolation([{ ...task, single_reason: "x".repeat(20) }]), undefined);
	assert.equal(parallelGuardViolation([{ ...task, single_reason: "too hard" }]), message("m"));
	assert.equal(parallelGuardViolation([{ ...task, single_reason: "                         " }]), message("m"));
});

test("config: false turns the guard off", () => {
	assert.equal(parallelGuardViolation([{ description: "m", subagent_type: "librarian" }], false), undefined);
});

test("config: exemptRoles replaces the default list", () => {
	assert.equal(parallelGuardViolation([{ description: "m", subagent_type: "reviewer" }], { exemptRoles: ["reviewer"] }), undefined);
	assert.equal(parallelGuardViolation([{ description: "m", subagent_type: "devops" }], { exemptRoles: ["reviewer"] }), message("m"));
});

test("a category-only single task without subagent_type is refused", () => {
	assert.equal(parallelGuardViolation([{ description: "Sweep the repo", category: "quick" }]), message("Sweep the repo"));
});

// ---- wiring: the guard inside execute(), driven through the real extension ----

process.env.XIEGENT_DIFFICULTY = "off"; // thinking routing is not under test here

const tmp = tmpDir("xg-parallel-guard-");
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
const BASE_CONFIG = { agents: { librarian: { model: "p/m" }, devops: { model: "p/m" } }, retries: 0 };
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
	const sent = [];
	factory({
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async (m) => sent.push(m),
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
	return { run, tools, ctx, fire, sent };
}

const single = (over = {}) => ({ description: "Read the two specs", prompt: "read the two spec files", subagent_type: "librarian", ...over });

test("execute refuses a single task without single_reason, with the guard message, before spawning", async () => {
	const t = await instance();
	const before = spawns().length;
	await assert.rejects(t.run(single()), (e) => {
		assert.equal(e.message, message("Read the two specs"));
		return true;
	});
	assert.equal(spawns().length, before, "no child may be spawned when the guard refuses");
});

test("a single devops task spawns (exempt role)", async () => {
	const t = await instance();
	const before = spawns().length;
	const res = await t.run({ description: "Deploy the app", prompt: "deploy it", subagent_type: "devops" });
	assert.equal(spawns().length, before + 1);
	assert.equal(res.details.children[0].status, "completed");
});

test("a single task whose single_reason is given on the single-task fields spawns", async () => {
	const t = await instance();
	const before = spawns().length;
	const res = await t.run(single({ single_reason: reason }));
	assert.equal(spawns().length, before + 1);
	assert.equal(res.details.children[0].status, "completed");
});

test("XIEGENT_PARALLEL_GUARD=off lets a single task without a reason spawn", async () => {
	const saved = process.env.XIEGENT_PARALLEL_GUARD;
	process.env.XIEGENT_PARALLEL_GUARD = "off";
	try {
		const t = await instance();
		const before = spawns().length;
		const res = await t.run(single());
		assert.equal(spawns().length, before + 1);
		assert.equal(res.details.children[0].status, "completed");
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_PARALLEL_GUARD;
		else process.env.XIEGENT_PARALLEL_GUARD = saved;
	}
});

test("config parallelGuard:false lets a single task spawn", async () => {
	const t = await instance({ ...BASE_CONFIG, parallelGuard: false });
	const before = spawns().length;
	const res = await t.run(single());
	assert.equal(spawns().length, before + 1);
	assert.equal(res.details.children[0].status, "completed");
});

test("config exemptRoles replaces the defaults: librarian spawns, devops is refused", async () => {
	const t = await instance({ ...BASE_CONFIG, parallelGuard: { exemptRoles: ["librarian"] } });
	const before = spawns().length;
	const res = await t.run(single());
	assert.equal(spawns().length, before + 1);
	assert.equal(res.details.children[0].status, "completed");
	await assert.rejects(t.run({ description: "Deploy the app", prompt: "deploy it", subagent_type: "devops" }), (e) => {
		assert.equal(e.message, message("Deploy the app"));
		return true;
	});
	assert.equal(spawns().length, before + 1, "the refused devops task spawned nothing");
});

test("the tool schema documents single_reason on the single-task fields and on batch items", async () => {
	const t = await instance();
	const json = JSON.stringify(t.tools.task.parameters);
	assert.ok(json.split("Why this single task cannot be split").length - 1 >= 2, `single_reason must be documented twice (single fields + batch items): ${json.slice(0, 400)}`);
});

test("a background start carries the single_reason redacted: details, start message and rendered result", async () => {
	const t = await instance(BASE_CONFIG, { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} } });
	await t.fire("session_start", { reason: "startup" });
	try {
		const secret = `sk-${"a".repeat(24)}`;
		const res = await t.run(single({ description: `fetch ${secret} spec`, single_reason: `one spec at ${secret} that cannot be split further` }));
		assert.match(res.content[0].text, /Started 1 background task/);
		assert.equal(res.details.singleReason?.length, 1);
		const [u] = res.details.singleReason;
		assert.ok(!u.description.includes(secret) && !u.reason.includes(secret), `details must not carry the secret: ${JSON.stringify(u)}`);
		assert.match(u.reason, /cannot be split further/);
		assert.match(res.content[0].text, /single_reason "fetch /);
		assert.ok(!res.content[0].text.includes(secret), "the start message must not carry the secret");
		const rendered = t.tools.task.renderResult(res, { expanded: false }, { fg: (_c, s) => s, bold: (s) => s });
		assert.match(rendered.text, /single_reason "fetch /);
		assert.ok(!rendered.text.includes(secret), "the rendered result must not carry the secret");
	} finally {
		await t.fire("session_shutdown", { reason: "quit" });
	}
});
