// routeModel (extensions/xiegent-review/jev/difficulty.ts) and the one-Jev-call wiring in
// extensions/xiegent-task/index.ts. Pure cases run directly; the wiring cases drive the real
// extension factory with stub pi packages and a fake Jev registry (the harness from
// tests/reload.test.mjs), in headless mode so one execute() covers routing and the child run.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { routeModel } from "../extensions/xiegent-review/jev/difficulty.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-route-model-home-"); // the extension's session store resolves ~ through os.homedir()

const decision = (hard, { risky = false, probs = null } = {}) => ({
	risky,
	tierProbs: probs ?? { mechanical: 0, ordinary: 0, hard },
});

test("risky work is never simple, whatever P(hard) says", () => {
	const r = routeModel(decision(0.05, { risky: true }), 0.7);
	assert.equal(r.simple, false);
	assert.equal(r.p.toFixed(2), "0.95");
});

test("threshold 0.7 keeps today's meaning: simple exactly at P(hard) <= 0.3", () => {
	assert.equal(routeModel(decision(0.3), 0.7).simple, true);
	assert.equal(routeModel(decision(0.31), 0.7).simple, false);
});

test("threshold 0.3 (backend/devops) keeps today's meaning: simple exactly at P(hard) <= 0.7", () => {
	assert.equal(routeModel(decision(0.7), 0.3).simple, true);
	assert.equal(routeModel(decision(0.71), 0.3).simple, false);
});

test("missing probs are never simple", () => {
	for (const d of [null, undefined, { risky: false, tierProbs: null }, { risky: false }, { risky: false, tierProbs: { mechanical: 0.5, ordinary: 0.5 } }]) {
		assert.equal(routeModel(d, 0.7).simple, false, `expected not simple for ${JSON.stringify(d)}`);
	}
	for (const d of [null, undefined, { risky: false, tierProbs: null }]) {
		assert.equal(routeModel(d, 0.3).simple, false, `expected not simple for ${JSON.stringify(d)}`);
	}
});

test("p is the probability the work is not hard", () => {
	assert.equal(routeModel(decision(0.05), 0.7).p.toFixed(2), "0.95");
	assert.equal(routeModel(decision(0.8), 0.7).p.toFixed(2), "0.20");
	assert.equal(routeModel(null, 0.7).p, 0);
});

// ---- wiring: one Jev call per task drives thinking and model routing ----

process.env.XIEGENT_ROUTE_LOG = "0";

const tmp = tmpDir("xg-route-model-");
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

const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir);
fs.writeFileSync(
	path.join(agentDir, "xiegent-task.json"),
	JSON.stringify({
		categories: {
			quick: { description: "quick work", model: "p/default", fallback: ["p/fallback"], route: { simple: ["p/simple"], threshold: 0.3 } },
			plain: { description: "plain work", model: "p/default", fallback: ["p/fallback"] },
		},
		retries: 0,
	}),
);
// Fake child: reports the model and thinking it was spawned with, then passes.
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	`const args = process.argv;\nconst model = args[args.indexOf("--model") + 1] ?? "(none)";\nconst thinking = args[args.indexOf("--thinking") + 1] ?? "(none)";\nconst message = { role: "assistant", content: [{ type: "text", text: "model:" + model + " thinking:" + thinking }], stopReason: "stop", provider: "p", model: String(model).split("/").pop() || "m", usage: { input: 1, output: 1 } };\nprocess.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");\n`,
);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

/** Canned Jev result for classifyDifficulty (via classifyJev): tier choice, effort score, risk bool. */
const jevResult = ({ tier = "mechanical", probs, confidence = 0.9, score = 0, risky = 0 }) => ({
	answers: {
		tier: { type: "choice", choice: tier, probabilities: probs, confidence },
		effort: { type: "score", score, confidence },
		risky: { type: "bool", probability: risky },
	},
	stopReason: "stop",
});

/** One extension instance with a fake Jev registry answering `answer`; headless ctx (execute waits). */
async function instance(answer) {
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const tools = {};
	factory({
		on: () => () => {},
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async () => {},
	});
	const classifyCalls = [];
	const ctx = {
		hasUI: false,
		mode: "print",
		ui: undefined,
		cwd: tmp,
		modelRegistry: {
			findOfType: (_type, provider) => (provider === "commandcode" ? { provider } : undefined),
			classify: (...a) => (classifyCalls.push(a), Promise.resolve(answer)),
		},
	};
	const run = (params) => tools.task.execute("call", params, undefined, undefined, ctx);
	return { run, classifyCalls };
}

const single = (over = {}) => ({ description: "fix typo", prompt: "fix a typo in one file", category: "quick", single_reason: "one tiny fix that cannot be split further", ...over });

test("simple work switches to the simple chain with one Jev call", async () => {
	const t = await instance(jevResult({ tier: "mechanical", probs: { mechanical: 0.8, ordinary: 0.15, hard: 0.05 }, score: 0, confidence: 0.9, risky: 0.05 }));
	const res = await t.run(single());
	assert.equal(t.classifyCalls.length, 1, "thinking and model routing share one Jev call");
	const [s] = res.details.children;
	assert.match(s.route, /^simple 0\.95/);
	assert.equal(s.model, "p/simple");
	assert.equal(s.thinking, "low");
	assert.match(res.content[0].text, /model:p\/simple/);
});

test("complex work keeps the default chain with one Jev call", async () => {
	const t = await instance(jevResult({ tier: "hard", probs: { mechanical: 0.05, ordinary: 0.15, hard: 0.8 }, score: 2, confidence: 0.9, risky: 0.05 }));
	const res = await t.run(single({ description: "redesign", prompt: "redesign auth across modules" }));
	assert.equal(t.classifyCalls.length, 1, "thinking and model routing share one Jev call");
	const [s] = res.details.children;
	assert.match(s.route, /^complex 0\.80/);
	assert.equal(s.model, "p/default");
	assert.equal(s.thinking, "xhigh"); // Jev max is capped at xhigh for every child (user decision 2026-12-05)
});

test("risky work is never simple, with one Jev call", async () => {
	const t = await instance(jevResult({ tier: "mechanical", probs: { mechanical: 0.8, ordinary: 0.15, hard: 0.05 }, score: 0, confidence: 0.9, risky: 0.9 }));
	const res = await t.run(single());
	assert.equal(t.classifyCalls.length, 1);
	const [s] = res.details.children;
	assert.match(s.route, /^complex 0\.05/);
	assert.equal(s.model, "p/default");
	assert.equal(s.thinking, "xhigh"); // Jev max is capped at xhigh for every child (user decision 2026-12-05)
});

test("an explicit thinking skips thinking routing but still routes the model", async () => {
	const t = await instance(jevResult({ tier: "mechanical", probs: { mechanical: 0.8, ordinary: 0.15, hard: 0.05 }, score: 0, confidence: 0.9, risky: 0.05 }));
	const res = await t.run(single({ thinking: "high" }));
	assert.equal(t.classifyCalls.length, 1, "model routing still classifies once");
	const [s] = res.details.children;
	assert.match(s.route, /^simple 0\.95/);
	assert.equal(s.model, "p/simple");
	assert.equal(s.thinking, "high");
});

test("XIEGENT_DIFFICULTY=off still routes the model with one call, without touching thinking", async () => {
	const saved = process.env.XIEGENT_DIFFICULTY;
	process.env.XIEGENT_DIFFICULTY = "off";
	try {
		const t = await instance(jevResult({ tier: "mechanical", probs: { mechanical: 0.8, ordinary: 0.15, hard: 0.05 }, score: 0, confidence: 0.9, risky: 0.05 }));
		const res = await t.run(single());
		assert.equal(t.classifyCalls.length, 1, "model routing still classifies when thinking routing is off");
		const [s] = res.details.children;
		assert.match(s.route, /^simple 0\.95/);
		assert.equal(s.model, "p/simple");
		assert.equal(s.thinking, undefined);
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_DIFFICULTY;
		else process.env.XIEGENT_DIFFICULTY = saved;
	}
});

test("a Jev failure keeps the defaults and marks the route unavailable", async () => {
	const t = await instance({ answers: {}, stopReason: "error", errorMessage: "boom" });
	const res = await t.run(single());
	assert.equal(t.classifyCalls.length, 1);
	const [s] = res.details.children;
	assert.equal(s.route, "jev unavailable");
	assert.equal(s.model, "p/default");
});

test("an answer without tier probabilities keeps the default model and marks the route unavailable", async () => {
	const t = await instance(jevResult({ tier: "mechanical", probs: undefined, score: 0, confidence: 0.9, risky: 0.05 }));
	const res = await t.run(single());
	assert.equal(t.classifyCalls.length, 1);
	const [s] = res.details.children;
	assert.equal(s.route, "jev unavailable");
	assert.equal(s.model, "p/default");
});

test("an answer that reports other tier probabilities but omits P(hard) keeps the default model", async () => {
	const t = await instance(jevResult({ tier: "ordinary", probs: { ordinary: 0.7 }, score: 2, risky: 0.05 }));
	const res = await t.run(single());
	assert.equal(t.classifyCalls.length, 1);
	const [child] = res.details.children;
	assert.equal(child.model, "p/default");
	assert.equal(child.route, "jev unavailable");
});

test("a genuinely reported P(hard) of zero still picks the simple route", async () => {
	const t = await instance(jevResult({ tier: "ordinary", probs: { ordinary: 1, hard: 0 }, score: 2, risky: 0.05 }));
	const res = await t.run(single());
	const [child] = res.details.children;
	assert.equal(child.model, "p/simple");
	assert.equal(child.route, "simple 1.00");
});

test("no route and no thinking need means no Jev call", async () => {
	const saved = process.env.XIEGENT_DIFFICULTY;
	process.env.XIEGENT_DIFFICULTY = "off";
	try {
		const t = await instance(jevResult({ tier: "hard", probs: { hard: 1 }, score: 2, confidence: 0.9 }));
		const res = await t.run(single({ category: "plain" }));
		assert.equal(t.classifyCalls.length, 0);
		const [s] = res.details.children;
		assert.equal(s.route, undefined);
		assert.equal(s.model, "p/default");
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_DIFFICULTY;
		else process.env.XIEGENT_DIFFICULTY = saved;
	}
});
