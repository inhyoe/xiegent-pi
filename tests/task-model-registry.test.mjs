// Unknown configured models: the startup classifier (retry.ts), the child stderr flow
// (child-run.ts), the pre-spawn registry skip (createRetrier via index.ts), and the
// session_start warning. Regression for children dying at startup with
// `Model "antigravity/gemini-3.8-flash" not found` and no fallback.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createRetrier, limitKind, modelKnown, startupStderrLimitKind, unknownConfiguredModels } from "../extensions/xiegent-task/retry.ts";
import { createChildState, runChild } from "../extensions/xiegent-task/child-run.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // no Jev routing in these tests

const EXACT_STDERR = 'Warning: No models match pattern "antigravity/gemini-3.8-flash"\nError: Model "antigravity/gemini-3.8-flash" not found. Use --list-models to see available models.';

test("the exact startup stderr classifies as a missing model (quota), so the fallback path runs", () => {
	assert.equal(limitKind(EXACT_STDERR), "quota");
	assert.equal(limitKind('Warning: No models match pattern "x/y"'), "quota");
	assert.equal(limitKind('Error: Model "x/y" not found.'), "quota");
	assert.equal(limitKind("file not found: a.ts"), undefined);
});

test("modelKnown splits provider/id at the first slash and fails open without a registry", () => {
	const registry = { find: (p, id) => (p === "google" && id === "antigravity-gemini-3.8-flash" ? {} : undefined) };
	assert.equal(modelKnown(registry, "google/antigravity-gemini-3.8-flash"), true);
	assert.equal(modelKnown(registry, "antigravity/gemini-3.8-flash"), false);
	assert.equal(modelKnown(undefined, "antigravity/gemini-3.8-flash"), true, "no registry: keep current behaviour");
	assert.equal(modelKnown({}, "antigravity/gemini-3.8-flash"), true, "registry without find: keep current behaviour");
	assert.equal(modelKnown(registry, undefined), true);
});

test("unknownConfiguredModels covers model, fallback, route.simple and panel, deduped", () => {
	const registry = { find: (p) => (p === "ok" ? {} : undefined) };
	const config = {
		agents: {
			a: { model: "bad/one", fallback: ["ok/two", "bad/one"], route: { simple: ["bad/three"] }, panel: [{ model: "bad/four" }, { model: "ok/five" }] },
		},
		categories: { c: { model: "bad/six", description: "" } },
	};
	assert.deepEqual(unknownConfiguredModels(config, registry), ["bad/one", "bad/three", "bad/four", "bad/six"]);
	assert.deepEqual(unknownConfiguredModels(config, undefined), []);
	assert.deepEqual(unknownConfiguredModels(config, {}), []);
});

// ---- retrier: unknown models are skipped before spawning ----

function retrierLoad(script, known) {
	const calls = [];
	const runChild = async (spec, state) => {
		const step = script[calls.length] ?? { ok: true };
		calls.push(spec.model);
		Object.assign(state, step.ok ? { status: "completed", output: "done" } : { status: "error", error: step.error, limit: limitKind(step.error) });
		return state;
	};
	const { runWithRetry } = createRetrier({
		runChild,
		rests: new Map(),
		maskModel: (x) => x,
		isDone: (s) => s.status !== "queued" && s.status !== "running",
		isModelKnown: (m) => !m || known.has(m),
		unknownModelError: (skipped, state) => `No usable model for ${state.target}: ${skipped.join(", ")} not known (config ~/.pi/agent/xiegent-task.json; pi --list-models)`,
	});
	return { runWithRetry, calls };
}
const retryState = () => ({ status: "queued", target: "agent:explore", items: [], output: "", usage: { toolCalls: 0 }, failures: 0 });

test("an unknown model is skipped to the next fallback with a one-line note, without spawning it", async () => {
	const r = retrierLoad([{ ok: true }], new Set(["good/model"]));
	const s = retryState();
	await r.runWithRetry({ prompt: "p", tools: ["read"], model: "bad/model", fallback: ["good/model"] }, s, 1, 0, undefined, () => {});
	assert.equal(s.status, "completed");
	assert.deepEqual(r.calls, ["good/model"], "the unknown model was never spawned");
	assert.ok(s.items.some((i) => i.type === "text" && /bad\/model.*not known to pi; skipped/.test(i.text)), JSON.stringify(s.items));
});

test("no usable model left: fail fast naming role, bad id, config path, and pi --list-models; nothing spawns", async () => {
	const r = retrierLoad([{ ok: true }], new Set());
	const s = retryState();
	await r.runWithRetry({ prompt: "p", tools: ["read"], model: "bad/model" }, s, 1, 0, undefined, () => {});
	assert.equal(s.status, "error");
	assert.deepEqual(r.calls, []);
	assert.match(s.error, /agent:explore/);
	assert.match(s.error, /bad\/model/);
	assert.match(s.error, /xiegent-task\.json/);
	assert.match(s.error, /pi --list-models/);
});

// ---- child-run: a child dying at startup with the exact stderr gets limit=quota ----

test("runChild classifies the exact startup stderr as a missing model", async () => {
	const dir = tmpDir("xg-model-dies-");
	const dying = path.join(dir, "fake-pi.mjs");
	fs.writeFileSync(dying, `process.stderr.write(${JSON.stringify(EXACT_STDERR + "\n")}, () => process.exit(1));\n`);
	const saved = process.argv[1];
	process.argv[1] = dying; // piInvocation() spawns process.execPath with process.argv[1]
	try {
		const spec = { label: "t", target: "agent:explore", prompt: "go", systemPrompt: "sys", tools: ["read"], model: "antigravity/gemini-3.8-flash", cwd: dir, timeoutMs: 60_000 };
		const state = createChildState(spec);
		await runChild(spec, state, 1, undefined, () => {});
		assert.equal(state.status, "error");
		assert.equal(state.limit, "quota", "the retrier's missing-model fallback path is reached");
		assert.match(state.error, /Model "antigravity\/gemini-3\.8-flash" not found/);
	} finally {
		process.argv[1] = saved;
	}
});

test("startupStderrLimitKind only recognises pi's own line-anchored startup diagnostics", () => {
	assert.equal(startupStderrLimitKind(EXACT_STDERR), "quota");
	assert.equal(startupStderrLimitKind('noise\nWarning: No models match pattern "x/y"'), "quota");
	assert.equal(startupStderrLimitKind('Error: Model "x/y" not found. Use --list-models to see available models.'), "quota");
	assert.equal(startupStderrLimitKind("tool diagnostic: fixture expects model not found in this test"), undefined);
	assert.equal(startupStderrLimitKind('note: Error: Model "x/y" not found.'), undefined, "the diagnostic must start the line");
	assert.equal(startupStderrLimitKind("Error: Model x/y not found."), undefined, "the model name must be quoted");
	assert.equal(startupStderrLimitKind(undefined), undefined);
});

// ---- child-run + retrier with fake pi processes: stderr must not rest a model that did any work ----

async function runFakeThroughRetrier(makeCode) {
	const dir = tmpDir("xg-fake-retrier-");
	const callsFile = path.join(dir, "calls.txt");
	const script = path.join(dir, "fake-pi.mjs");
	fs.writeFileSync(script, makeCode(callsFile));
	const saved = process.argv[1];
	process.argv[1] = script; // piInvocation() spawns process.execPath with process.argv[1]
	try {
		const rests = new Map();
		const { runWithRetry } = createRetrier({ runChild, rests, maskModel: (x) => x, isDone: (s) => s.status !== "queued" && s.status !== "running" });
		const spec = { label: "t", target: "agent:explore", prompt: "go", systemPrompt: "sys", tools: ["read"], model: "bad/model", fallback: ["good/model"], cwd: dir, timeoutMs: 60_000 };
		const state = createChildState(spec);
		await runWithRetry(spec, state, 1, 0, undefined, () => {});
		const calls = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").split("\n").filter(Boolean) : [];
		return { state, rests, calls };
	} finally {
		process.argv[1] = saved;
	}
}
const fakeHeader = (callsFile) =>
	`import { appendFileSync } from "node:fs";\nconst model = process.argv[process.argv.indexOf("--model") + 1] ?? "(none)";\nappendFileSync(${JSON.stringify(callsFile)}, model + "\\n");\n`;
test("reviewer case: an assistant error plus unrelated stderr mentioning 'model not found' does not rest the model", async () => {
	const message = { role: "assistant", content: [{ type: "text", text: "working" }], stopReason: "error", errorMessage: "tool execution failed", provider: "p", model: "m", usage: { input: 1, output: 1 } };
	const { state, rests, calls } = await runFakeThroughRetrier(
		(callsFile) =>
			fakeHeader(callsFile) +
			`const message = ${JSON.stringify(message)};\n` +
			`process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n", () => process.stderr.write("tool diagnostic: fixture expects model not found in this test\\n", () => process.exit(1)));\n`,
	);
	assert.equal(state.status, "error");
	assert.equal(state.error, "tool execution failed");
	assert.equal(state.limit, undefined, "generic stderr text must not classify as quota");
	assert.equal(rests.size, 0, "a healthy model must not be rested for 30 minutes");
	assert.deepEqual(calls, ["bad/model"], "no fallback switch on a non-limit failure with retries=0");
});

test("the exact startup stderr with no assistant activity still moves to the next fallback and rests the missing model", async () => {
	const { state, rests, calls } = await runFakeThroughRetrier(
		(callsFile) =>
			fakeHeader(callsFile) +
			`if (model === "bad/model") { process.stderr.write(${JSON.stringify(EXACT_STDERR + "\n")}, () => process.exit(1)); }\n` +
			`else { const message = { role: "assistant", content: [{ type: "text", text: "done from " + model }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } }; process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n", () => process.exit(0)); }\n`,
	);
	assert.equal(state.status, "completed");
	assert.match(state.output, /done from good\/model/);
	assert.deepEqual(calls, ["bad/model", "good/model"]);
	assert.ok((rests.get("bad/model") ?? 0) > Date.now(), "the missing model is rested while the fallback runs");
});

test("the same startup lines appearing after assistant activity do not rest the model", async () => {
	const message = { role: "assistant", content: [{ type: "text", text: "partial work" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };
	const { state, rests, calls } = await runFakeThroughRetrier(
		(callsFile) =>
			fakeHeader(callsFile) +
			`const message = ${JSON.stringify(message)};\n` +
			`process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n", () => process.stderr.write(${JSON.stringify(EXACT_STDERR + "\n")}, () => process.exit(1)));\n`,
	);
	assert.equal(state.status, "error");
	assert.equal(state.limit, undefined, "startup stderr is only classified when the child did no work at all");
	assert.equal(rests.size, 0, "the model is not rested");
	assert.deepEqual(calls, ["bad/model"]);
});

// ---- wiring through the real extension factory ----

tmpHome("xg-model-registry-home-"); // the extension's session store resolves ~ through os.homedir()
const tmp = tmpDir("xg-model-registry-");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text {}\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

// A synthetic AWS-key-shaped model id (built at runtime so no literal key sits in the source):
// diagnostics about unknown models must mask it like state.model is masked.
const SECRET_ID = "AKIA" + "ABCDEFGHIJKLMNOP";
const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir);
fs.writeFileSync(
	path.join(agentDir, "xiegent-task.json"),
	JSON.stringify({
		agents: {
			explore: { model: "antigravity/gemini-3.8-flash", fallback: ["google/antigravity-gemini-3.8-flash"] },
			librarian: { model: "antigravity/gemini-3.8-flash" },
			designer: { model: `bad/${SECRET_ID}`, fallback: ["google/antigravity-gemini-3.8-flash"] },
			frontend: { model: `bad/${SECRET_ID}` },
		},
		categories: {},
		retries: 0,
	}),
);
// Fake child: reports the model it was spawned with, then passes.
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	`const args = process.argv;\nconst model = args[args.indexOf("--model") + 1] ?? "(none)";\nconst message = { role: "assistant", content: [{ type: "text", text: "model:" + model }], stopReason: "stop", provider: "google", model: "antigravity-gemini-3.8-flash", usage: { input: 1, output: 1 } };\nprocess.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");\n`,
);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
process.argv[1] = child;
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

async function instance() {
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	const notes = [];
	factory({
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async () => {},
	});
	// pi's registry knows only google/antigravity-gemini-3.8-flash on this machine.
	const registry = { find: (p, id) => (p === "google" && id === "antigravity-gemini-3.8-flash" ? { provider: p, id } : undefined) };
	const ctx = { hasUI: false, mode: "print", ui: { notify: (m, k) => notes.push([m, k]), setWidget() {} }, cwd: tmp, modelRegistry: registry };
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx)));
	return { tools, ctx, fire, notes };
}
const one = (role) => ({
	description: "look",
	prompt: "look around",
	subagent_type: role,
	single_reason: "one small lookup that cannot be split further",
});

test("session_start warns about configured models the registry does not know", async () => {
	const t = await instance();
	await t.fire("session_start", { reason: "startup" });
	const warnings = t.notes.filter(([, k]) => k === "warning").map(([m]) => m);
	assert.ok(
		warnings.some((m) => /not known to pi: antigravity\/gemini-3\.8-flash/.test(m) && !m.includes("google/antigravity")),
		JSON.stringify(warnings),
	);
});

test("spawning skips the unknown model to its fallback; a role with none left fails fast", async () => {
	const t = await instance();
	const ok = await t.tools.task.execute("call", one("explore"), undefined, undefined, t.ctx);
	const [s] = ok.details.children;
	assert.equal(s.status, "completed");
	assert.match(ok.content[0].text, /model:google\/antigravity-gemini-3\.8-flash/, "the fallback model was spawned");
	assert.ok(s.items.some((i) => i.type === "text" && /antigravity\/gemini-3\.8-flash.*not known to pi; skipped/.test(i.text)), JSON.stringify(s.items));

	const bad = await t.tools.task.execute("call", one("librarian"), undefined, undefined, t.ctx);
	const [b] = bad.details.children;
	assert.equal(b.status, "error");
	assert.match(b.error, /agent:librarian/);
	assert.match(b.error, /"antigravity\/gemini-3\.8-flash"/);
	assert.match(b.error, /xiegent-task\.json/);
	assert.match(b.error, /pi --list-models/);
	assert.doesNotMatch(bad.content[0].text, /model:antigravity/, "no child was spawned on the unknown model");
});

test("unknown-model diagnostics mask secret-shaped ids: startup warning, skip note, and fail-fast error", async () => {
	const t = await instance();
	await t.fire("session_start", { reason: "startup" });
	const warnings = t.notes.filter(([, k]) => k === "warning").map(([m]) => m).join("\n");
	assert.ok(!warnings.includes(SECRET_ID), warnings);
	assert.match(warnings, /REDACTED/);
	assert.match(warnings, /antigravity\/gemini-3\.8-flash/, "a normal id stays readable");

	const ok = await t.tools.task.execute("call", one("designer"), undefined, undefined, t.ctx);
	const [s] = ok.details.children;
	assert.equal(s.status, "completed", "the fallback still spawns with the raw id kept internally");
	assert.ok(!JSON.stringify(ok.details).includes(SECRET_ID), JSON.stringify(s.items));
	assert.ok(s.items.some((i) => i.type === "text" && /REDACTED.*not known to pi; skipped/.test(i.text)), JSON.stringify(s.items));

	const bad = await t.tools.task.execute("call", one("frontend"), undefined, undefined, t.ctx);
	const [b] = bad.details.children;
	assert.equal(b.status, "error");
	assert.ok(!JSON.stringify(bad.details).includes(SECRET_ID), b.error);
	assert.ok(!bad.content[0].text.includes(SECRET_ID), bad.content[0].text);
	assert.match(b.error, /REDACTED/);
});
