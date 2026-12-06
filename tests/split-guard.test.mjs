// Split guard (extensions/xiegent-task/pre-guards.ts): oversized implementation tasks for one worker are refused.
// Pure cases import the guard directly; the wiring cases at the bottom drive the real extension factory with
// stub pi packages and a fake child (the harness from tests/reload.test.mjs), so a refusal is checked by its
// thrown error and by the fake child's spawn log staying unchanged, not by reading index.ts as text.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { splitGuardViolations } from "../extensions/xiegent-task/pre-guards.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-split-guard-home-"); // the extension's session store resolves ~ through os.homedir()

const prompt = (n) => "x".repeat(n);
const files = (n) => Array.from({ length: n }, (_, i) => `lib/f${i}.dart`);
const reason = "one migration file; parts cannot run apart";

test("a backend task over the file limit is refused and names the task", () => {
	const out = splitGuardViolations([{ description: "Places headers", prompt: prompt(100), subagent_type: "backend", files: files(6) }]);
	assert.equal(out.length, 1);
	assert.match(out[0], /"Places headers" \(backend\): 6 files \(limit 4\)/);
});

test("a frontend task over the prompt limit is refused; both limits are listed when both are over", () => {
	assert.match(splitGuardViolations([{ description: "a", prompt: prompt(5001), subagent_type: "frontend" }])[0], /5001 prompt characters \(limit 5000\)/);
	const both = splitGuardViolations([{ description: "b", prompt: prompt(6000), subagent_type: "backend", files: files(5) }])[0];
	assert.match(both, /5 files .*6000 prompt characters/);
});

test("tasks at the limits pass", () => {
	assert.deepEqual(splitGuardViolations([{ description: "a", prompt: prompt(5000), subagent_type: "backend", files: files(4) }]), []);
});

test("roles outside the guard, categories and read-only agents pass", () => {
	const big = { prompt: prompt(9000), files: files(9) };
	assert.deepEqual(
		splitGuardViolations([
			{ description: "r", subagent_type: "reviewer", ...big },
			{ description: "d", subagent_type: "devops", ...big },
			{ description: "c", category: "quick", ...big },
		]),
		[],
	);
});

test("in a batch only the oversized parts are refused", () => {
	const out = splitGuardViolations([
		{ description: "small", prompt: prompt(2000), subagent_type: "backend", files: files(2) },
		{ description: "big", prompt: prompt(2000), subagent_type: "backend", files: files(7) },
	]);
	assert.equal(out.length, 1);
	assert.match(out[0], /"big"/);
});

test("unsplittable with a reason of 20+ characters passes; a short or blank reason does not", () => {
	const big = { description: "m", prompt: prompt(9000), subagent_type: "backend", files: files(9) };
	assert.deepEqual(splitGuardViolations([{ ...big, unsplittable: reason }]), []);
	assert.equal(splitGuardViolations([{ ...big, unsplittable: "too hard" }]).length, 1);
	assert.equal(splitGuardViolations([{ ...big, unsplittable: "                         " }]).length, 1);
});

test("config: false turns the guard off; roles and limits can be changed", () => {
	const big = { description: "m", prompt: prompt(9000), subagent_type: "backend", files: files(9) };
	assert.deepEqual(splitGuardViolations([big], false), []);
	assert.deepEqual(splitGuardViolations([big], { roles: ["frontend"] }), []);
	assert.equal(splitGuardViolations([{ ...big, files: files(3), prompt: prompt(10) }], { maxFiles: 2 }).length, 1);
	assert.equal(splitGuardViolations([{ ...big, files: [], prompt: prompt(301) }], { maxPromptChars: 300 }).length, 1);
});

// ---- wiring: the guard inside execute(), driven through the real extension ----

process.env.XIEGENT_DIFFICULTY = "off"; // thinking routing is not under test here

const tmp = tmpDir("xg-split-guard-");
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
const BASE_CONFIG = { agents: { backend: { model: "p/m" }, librarian: { model: "p/m" } }, retries: 0 };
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

const oversized = (over = {}) => ({ description: "Places headers", prompt: "migrate the headers", subagent_type: "backend", files: files(6), ...over });

test("execute refuses an oversized backend task with the guard message before spawning any child", async () => {
	const t = await instance();
	const before = spawns().length;
	// One batch, one oversized part: the whole call is refused, and the small part never starts either.
	await assert.rejects(
		t.run({ tasks: [oversized(), { description: "small", prompt: "look around", subagent_type: "librarian" }] }),
		(e) => {
			assert.match(e.message, /Split guard: too large for one worker/);
			assert.match(e.message, /"Places headers" \(backend\): 6 files \(limit 4\)/);
			assert.match(e.message, /set `unsplittable` to the reason \(at least 20 characters\)/);
			return true;
		},
	);
	assert.equal(spawns().length, before, "no child may be spawned when the guard refuses");
});

test("an oversized task whose unsplittable reason is given on the single-task fields spawns its child", async () => {
	const t = await instance();
	const before = spawns().length;
	const res = await t.run(oversized({ unsplittable: reason, single_reason: reason }));
	assert.equal(spawns().length, before + 1);
	assert.equal(res.details.children[0].status, "completed");
});

test("config splitGuard:false lets an oversized task spawn", async () => {
	const t = await instance({ ...BASE_CONFIG, splitGuard: false });
	const before = spawns().length;
	const res = await t.run(oversized({ single_reason: reason }));
	assert.equal(spawns().length, before + 1);
	assert.equal(res.details.children[0].status, "completed");
});

test("the tool schema documents unsplittable on the single-task fields and on batch items", async () => {
	const t = await instance();
	const json = JSON.stringify(t.tools.task.parameters);
	assert.ok(json.split("Only for a task over the split-guard limits").length - 1 >= 2, `unsplittable must be documented twice (single fields + batch items): ${json.slice(0, 400)}`);
});

test("a background start carries the unsplittable reason redacted: details, start message and rendered result", async () => {
	const t = await instance(BASE_CONFIG, { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} } });
	await t.fire("session_start", { reason: "startup" });
	try {
		const secret = `sk-${"a".repeat(24)}`;
		const res = await t.run({
			tasks: [
				oversized({ description: `migrate ${secret} thing`, unsplittable: `keeps ${secret} together because parts cannot run apart` }),
				{ description: "small", prompt: "look around", subagent_type: "librarian" },
			],
		});
		assert.match(res.content[0].text, /Started 2 background task/);
		assert.equal(res.details.unsplittable?.length, 1);
		const [u] = res.details.unsplittable;
		assert.ok(!u.description.includes(secret) && !u.reason.includes(secret), `details must not carry the secret: ${JSON.stringify(u)}`);
		assert.match(u.reason, /parts cannot run apart/);
		assert.match(res.content[0].text, /unsplittable "migrate /);
		assert.ok(!res.content[0].text.includes(secret), "the start message must not carry the secret");
		const rendered = t.tools.task.renderResult(res, { expanded: false }, { fg: (_c, s) => s, bold: (s) => s });
		assert.match(rendered.text, /unsplittable "migrate /);
		assert.ok(!rendered.text.includes(secret), "the rendered result must not carry the secret");
	} finally {
		await t.fire("session_shutdown", { reason: "quit" });
	}
});
