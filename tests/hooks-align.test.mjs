// Hooks-align R1~R4 (docs/specs/2026-11-14-hooks-align-design.md): driven through the real
// entry points — the xiegent-task extension factory and its registered `task`/`task_send` tools
// (fake child harness copied from tests/task-checks.test.mjs), the xiegent-gate factory with its
// registered `parallel_plan` execute and `tool_call` handler, the clarify factory with its
// registered session_start/session_compact/before_agent_start handlers, plus the pure
// validatePlan/formatPlan/gateToolCall and parseTaskConfig functions.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatPlan, gateToolCall, validatePlan } from "../extensions/xiegent-guard/gate/gate.ts";
import xiegentGate from "../extensions/xiegent-guard/gate/index.ts";
import { parseTaskConfig } from "../extensions/xiegent-task/spec.ts";
import { BLOCK_REASON, emptyGateState as emptyClarifyGateState } from "../extensions/xiegent-ux/clarify/gate.ts";
import { CLARIFY_MARKER, clarifyExtension, clarifyInstructions, clarifyShortInstructions, wireClarifyGate } from "../extensions/xiegent-ux/clarify/index.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-hooks-align-home-");
process.env.XIEGENT_DIFFICULTY = "off";
delete process.env.XIEGENT_PARALLEL_GUARD;
delete process.env.XIEGENT_TASK_SCHEDULE;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..");
const NOW = new Date("2026-11-14T00:00:00.000Z");
const GATE_CWD = path.resolve("/repo");
// Assembled so this file itself does not carry the masking placeholder literally.
const REDACTED_API_KEY = "[".concat("REDACTED", ":api-key]");

const PARALLEL_OFF_LINE =
	"Send only independent parts that share no decisions or files together in `tasks`. One feature with its tests stays with one implementer as a single task; continue a timed-out implementer with task_send or resume instead of starting a new task.";
const noteFor = (label) =>
	`  note "${label}": no \`checks\` given, so the harness cannot verify completion by code; quote the requirement in \`prompt\` and pass proof commands in \`checks\`.`;
const occurrences = (text, needle) => text.split(needle).length - 1;
const passResult = (cmds = ["npm test"]) => ({ status: "pass", commands: cmds.map((c) => ({ command: c, ok: true, reason: "exit 0" })) });

// ---- task-extension harness (copied pattern from tests/task-checks.test.mjs) ----

const FTMP = tmpDir("xg-hooks-align-factory-");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(FTMP, "extensions"), { recursive: true });
const stub = (name, code) => {
	const d = path.join(FTMP, "node_modules", ...name.split("/"));
	fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(d, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

function agentDirWith(config) {
	const d = path.join(FTMP, `agent-${Math.random().toString(36).slice(2, 8)}`);
	fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(d, "xiegent-task.json"), JSON.stringify(config));
	return d;
}
const spawnLog = path.join(FTMP, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const childOutFile = path.join(FTMP, "child-out.json");
process.env.XG_CHILD_OUT = childOutFile;
const setChildOut = (obj) => fs.writeFileSync(childOutFile, JSON.stringify(obj));
setChildOut({ text: "Done: ok\nVerified: x\nOpen: none" });
const childScript = path.join(FTMP, "fake-pi.mjs");
fs.writeFileSync(childScript, [
	'import fs from "node:fs";',
	'import path from "node:path";',
	'fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ cwd: process.cwd() }) + "\\n");',
	'const argv = process.argv.slice(2);',
	'const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };',
	'const dir = flag("--session-dir"); const sid = flag("--session-id"); const resume = flag("--session");',
	'try { if (dir && sid) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "2026-01-01T00-00-00-000Z_" + sid + ".jsonl"), JSON.stringify({ type: "session", version: 3, id: sid, cwd: process.cwd() }) + "\\n"); } else if (resume) fs.appendFileSync(resume, JSON.stringify({ type: "message", role: "user" }) + "\\n"); } catch {}',
	'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
	'function answer() { const spec = JSON.parse(fs.readFileSync(process.env.XG_CHILD_OUT, "utf8")); const message = { role: "assistant", content: [{ type: "text", text: spec.text }], stopReason: spec.stopReason ?? "stop", ...(spec.errorMessage ? { errorMessage: spec.errorMessage } : {}), provider: "p", model: "m", usage: { input: 1, output: 1 } }; out({ type: "turn_start" }); out({ type: "message_end", message }); out({ type: "turn_end" }); out({ type: "agent_end" }); out({ type: "agent_settled" }); }',
	'let buf = "";',
	'process.stdin.setEncoding("utf8");',
	'process.stdin.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\\n")) !== -1) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; let cmd; try { cmd = JSON.parse(line); } catch { continue; } if (cmd.type === "prompt") answer(); } });',
	'process.stdin.on("end", () => process.exit(0));',
].join("\n"));
const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).length : 0);
delete process.env.PI_TASK_DEPTH;
process.argv[1] = childScript;
delete globalThis[Symbol.for("xiegent.task.handoff")];
const href = pathToFileURL(path.join(FTMP, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

const DEFAULT_CONFIG = {
	agents: { backend: { model: "p/m" }, frontend: { model: "p/m" }, devops: { model: "p/m" }, explore: { model: "p/m" } },
	retries: 0,
	parallelGuard: false,
};

async function taskInstance(ctxCwd, config = DEFAULT_CONFIG, opts = {}) {
	process.env.PI_CODING_AGENT_DIR = agentDirWith(config);
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	const messages = [];
	factory({
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async (m) => messages.push(m),
	}, opts.testDeps ?? { runTaskChecks: async (args) => passResult(args.checks) });
	const ctx = { hasUI: Boolean(opts.hasUI), mode: opts.hasUI ? "tui" : "print", ui: { notify: () => {}, setWidget: () => {} }, cwd: ctxCwd, sessionManager: { getSessionId: () => "testsess" }, modelRegistry: { findOfType: () => undefined, classify: async () => ({ answers: {}, stopReason: "stop" }) } };
	for (const h of handlers.session_start ?? []) await h({ reason: "startup" }, ctx);
	const run = (params, signal) => tools.task.execute("call", params, signal, undefined, ctx);
	const shutdown = async () => { for (const h of handlers.session_shutdown ?? []) await h({ reason: "quit" }, ctx); };
	return { run, tools, ctx, handlers, messages, shutdown };
}

function gitRepo() {
	const dir = tmpDir("xg-hooks-align-git-");
	const g = (...args) => execFileSync("git", args, { cwd: dir, windowsHide: true });
	g("init", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	fs.writeFileSync(path.join(dir, "README.md"), "x\n");
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node --test" } }));
	g("add", "-A");
	g("commit", "-m", "init");
	return dir;
}

const until = async (cond, ms = 10000, what = "condition") => {
	for (const end = Date.now() + ms; ;) {
		let ok = false;
		try { ok = await cond(); } catch { ok = false; }
		if (ok) return;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 20));
	}
};

// ---- gate-extension harness (pattern from tests/parallel-gate-relax.test.mjs) ----

function gateWire() {
	const handlers = {};
	const tools = {};
	const savedDepth = process.env.PI_TASK_DEPTH;
	const savedGate = process.env.XIEGENT_PARALLEL_GATE;
	process.env.PI_TASK_DEPTH = "0";
	delete process.env.XIEGENT_PARALLEL_GATE;
	try {
		xiegentGate({
			on: (name, handler) => { (handlers[name] ??= []).push(handler); return () => {}; },
			registerTool: (tool) => { tools[tool.name] = tool; },
		});
	} finally {
		if (savedDepth === undefined) delete process.env.PI_TASK_DEPTH; else process.env.PI_TASK_DEPTH = savedDepth;
		if (savedGate === undefined) delete process.env.XIEGENT_PARALLEL_GATE; else process.env.XIEGENT_PARALLEL_GATE = savedGate;
	}
	assert.ok(tools.parallel_plan, "parallel_plan must be registered");
	let n = 0;
	return {
		tools,
		guidelines: () => {
			const lines = [];
			handlers.before_agent_start[0]({ prompt: "새 기능을 구현하고 파일도 수정해줘", systemPromptOptions: { promptGuidelines: lines } });
			return lines;
		},
		call: (toolName, input) => handlers.tool_call[0]({ toolName, input, toolCallId: `c${++n}` }, { cwd: GATE_CWD }),
		plan: (params) => tools.parallel_plan.execute("p1", params, undefined, undefined, {}),
	};
}

// ---- R1 ----

test("R1-S1: the shipped config parses clean with parallelGuard false and a single backend task starts", async () => {
	const shipped = JSON.parse(fs.readFileSync(path.join(REPO, "config", "xiegent-task.json"), "utf8"));
	assert.equal(shipped.parallelGuard, false);
	const { config: parsed, warnings } = parseTaskConfig(shipped);
	assert.deepEqual(warnings, []);
	assert.equal(parsed.parallelGuard, false);
	const repo = gitRepo();
	const t = await taskInstance(repo, shipped);
	const before = spawns();
	const res = await t.run({ description: "implement feature X", prompt: "implement feature X with its tests", subagent_type: "backend" });
	assert.equal(spawns(), before + 1, "exactly one child must start");
	assert.equal(res.details.children[0].status, "completed");
});

test("R1-S2: guard-off description carries PARALLEL_OFF_LINE without the refusal; guard-on keeps S3", async () => {
	assert.equal(Buffer.byteLength(PARALLEL_OFF_LINE), 243);
	const repo = gitRepo();
	const off = await taskInstance(repo, { agents: { backend: { model: "p/m" } }, retries: 0, parallelGuard: false });
	assert.ok(off.tools.task.description.includes(PARALLEL_OFF_LINE), off.tools.task.description);
	assert.equal(off.tools.task.description.includes("A single delegated task is refused"), false);
	const on = await taskInstance(repo, { agents: { backend: { model: "p/m" } }, retries: 0 });
	assert.ok(on.tools.task.description.includes("A single delegated task is refused unless its role is exempt (devops) or `single_reason` says why it cannot be split"), on.tools.task.description);
});

test("R1-S3: an invalid parallelGuard warns and re-enables the guard; a 19-char single_reason is refused", async () => {
	const { config: parsed, warnings } = parseTaskConfig({ parallelGuard: "invalid" });
	assert.ok(warnings.some((w) => w.includes("config.parallelGuard")), warnings.join("; "));
	assert.deepEqual(parsed.parallelGuard, { exemptRoles: ["devops"] });
	const repo = gitRepo();
	const t = await taskInstance(repo, { agents: { backend: { model: "p/m" } }, retries: 0, parallelGuard: "invalid" });
	const before = spawns();
	await assert.rejects(t.run({ description: "impl work", prompt: "implement it", subagent_type: "backend" }), /Parallel guard:/);
	assert.equal(spawns(), before, "a refused call spawns nothing");
	const t2 = await taskInstance(repo, { agents: { backend: { model: "p/m" } }, retries: 0, parallelGuard: { exemptRoles: ["reviewer"] } });
	await assert.rejects(
		t2.run({ description: "impl work", prompt: "implement it", subagent_type: "backend", single_reason: "x".repeat(19) }),
		/Parallel guard:/,
	);
	assert.equal(spawns(), before, "a refused call spawns nothing");
});

// ---- R2 ----

const mustPlan = (input) => {
	const r = validatePlan(input, NOW);
	assert.equal(r.ok, true, `expected ok, got: ${r.ok === false ? r.error : ""}`);
	return r.plan;
};
const mustError = (input) => {
	const r = validatePlan(input, NOW);
	assert.equal(r.ok, false, "expected a validation error");
	return r.error;
};

test("R2-S1: single-part plans pass without serialReason; an explicit one is trimmed and shown", () => {
	for (const input of [
		{ parts: [{ id: "P1", role: "lead", summary: "fix" }] },
		{ parts: [{ id: "B1", role: "backend", summary: "one feature", files: ["src/a.ts"] }] },
		{ parts: [{ id: "P1", role: "lead", summary: "fix" }], serialReason: null },
		{ parts: [{ id: "P1", role: "lead", summary: "fix" }], serialReason: "   " },
	]) {
		const plan = mustPlan(input);
		assert.equal(plan.serialReason, undefined);
		assert.equal(formatPlan(plan, []).includes("serial:"), false, formatPlan(plan, []));
	}
	const explicit = mustPlan({ parts: [{ id: "P1", role: "lead", summary: "fix" }], serialReason: "  shared state  " });
	assert.equal(explicit.serialReason, "shared state");
	assert.ok(formatPlan(explicit, []).split("\n").includes("serial: shared state"), formatPlan(explicit, []));
});

test("R2-S2: the registered tool description and injected guidelines carry the new wording", () => {
	const g = gateWire();
	const toolLine = "A single-part plan is normal when the work is one feature; serialReason is optional.";
	assert.equal(Buffer.byteLength(toolLine), 84);
	assert.ok(g.tools.parallel_plan.description.includes(toolLine), g.tools.parallel_plan.description);
	assert.equal(g.tools.parallel_plan.description.includes("needs serialReason"), false);
	const guidelineLine = "Before the first file change (edit, write, mutating bash) or a task call with two or more backend/frontend/designer/planner items in this request, call parallel_plan: list the parts with the role, files, and dependencies of each (one part is normal when the work is one feature). Reading, research, a single implementer task, devops/qa tasks, and plain git add/commit/push are never blocked.";
	assert.equal(Buffer.byteLength(guidelineLine), 391);
	const guidelines = g.guidelines();
	assert.equal(guidelines[0], guidelineLine);
	assert.equal(guidelines.join("\n").includes("or give the reason the work cannot be split"), false);
});

test("R2-S3: bad serialReason types and the kept guards still refuse; ready parts still block edits", () => {
	assert.equal(mustError({ parts: [{ id: "P1", role: "lead", summary: "fix" }], serialReason: 123 }), "Serial reason must be a string.");
	assert.equal(mustError({ parts: [{ id: "P1", role: "lead", summary: "fix" }], serialReason: ["bad"] }), "Serial reason must be a string.");
	assert.match(mustError({ parts: [] }), /1 to 8 parts/);
	assert.match(mustError({ parts: [{ id: "B1", role: "backend", summary: "one feature" }] }), /needs at least one file/);
	assert.match(
		mustError({ parts: [{ id: "L1", role: "lead", summary: "lead", files: ["a.ts", "b.ts", "c.ts", "d.ts"] }] }),
		/above the limit of 3/,
	);
	const plan = mustPlan({ parts: [{ id: "B1", role: "backend", summary: "one feature", files: ["src/a.ts"] }] });
	const blocked = gateToolCall("edit", { path: path.join(GATE_CWD, "src", "lead.ts") }, { plan, dispatched: [] }, GATE_CWD);
	assert.deepEqual(blocked, { block: true, reason: "Dispatch B1 (backend) in one task call with [B1] in the description before editing." });
});

test("R2-S5: through parallel_plan.execute and the tool_call handler, single parts pass and dispatch still gates edits", async () => {
	{
		const g = gateWire();
		const res = await g.plan({ parts: [{ id: "L1", role: "lead", summary: "fix", files: ["src/lead.ts"] }] });
		assert.equal(res.content[0].text.includes("serial:"), false, res.content[0].text);
		assert.equal(g.call("edit", { path: path.join(GATE_CWD, "src", "lead.ts") }), undefined);
	}
	{
		const g = gateWire();
		const res = await g.plan({ parts: [{ id: "B1", role: "backend", summary: "one feature", files: ["src/a.ts"] }] });
		assert.equal(res.content[0].text.includes("serial:"), false, res.content[0].text);
		const blocked = g.call("edit", { path: path.join(GATE_CWD, "src", "lead.ts") });
		assert.ok(blocked?.block, JSON.stringify(blocked));
		assert.ok(blocked.reason.includes("Dispatch B1 (backend) in one task call with [B1] in the description before editing."), blocked.reason);
	}
});

// ---- R3 ----

test("R3-S1: missing-checks notes attach once per implementer item and never block the batch", async () => {
	const repo = gitRepo();
	const t = await taskInstance(repo, DEFAULT_CONFIG, { hasUI: true });
	try {
		const before = spawns();
		const res = await t.run({
			tasks: [
				{ description: "add parser", prompt: "add the parser with tests", subagent_type: "backend", files: ["src/parser.ts"], scope: "parser only" },
				{ description: "fix css", prompt: "fix the stylesheet", subagent_type: "frontend", checks: [], files: ["src/style.css"], scope: "stylesheet only" },
				{ description: "ship script", prompt: "write the ship script", subagent_type: "devops", checks: ["npm test"], files: ["scripts/ship.sh"], scope: "ship script only" },
				{ description: "scan repo", prompt: "scan the repository layout", subagent_type: "explore" },
			],
		});
		const text = res.content[0].text;
		assert.match(text, /^Started 4 background task\(s\):/);
		assert.equal(res.details.background.length, 4);
		await until(() => spawns() === before + 4, 10000, "all four children to start");
		assert.equal(occurrences(text, noteFor("add parser")), 1, text);
		assert.equal(occurrences(text, noteFor("fix css")), 1, text);
		assert.equal(occurrences(text, 'note "ship script"'), 0, text);
		assert.equal(occurrences(text, 'note "scan repo"'), 0, text);
		assert.equal(Buffer.byteLength(noteFor("add parser")) - Buffer.byteLength("add parser"), 149);
	} finally {
		await t.shutdown();
	}
});

test("R3 panel: one item fanned out to a panel gets exactly one note", async () => {
	const repo = gitRepo();
	const t = await taskInstance(repo, { agents: { backend: { panel: [{ model: "p/a" }, { model: "p/b" }] } }, retries: 0, parallelGuard: false }, { hasUI: true });
	try {
		const res = await t.run({ description: "panel work", prompt: "implement the panel feature", subagent_type: "backend" });
		const text = res.content[0].text;
		assert.equal(res.details.background.length, 2, text);
		assert.equal(occurrences(text, noteFor("panel work")), 1, text);
	} finally {
		await t.shutdown();
	}
});

test("R3-S2: task_send and resume results carry no missing-checks note; a mixed batch notes only the fresh item", async () => {
	const repo = gitRepo();
	const t = await taskInstance(repo, DEFAULT_CONFIG, { hasUI: true, testDeps: { runTaskChecks: async (args) => passResult(args.checks), autoReview: false } });
	try {
		const res = await t.run({ description: "original work", prompt: "do the original work", subagent_type: "backend" });
		assert.equal(occurrences(res.content[0].text, noteFor("original work")), 1, res.content[0].text);
		const id = /\b(t\d+)\b/.exec(res.content[0].text)[1];
		await until(() => t.messages.some((m) => m.content.includes(`task_id="${id}"`)), 10000, "first notification");
		const sent = await t.tools.task_send.execute("call", { task_id: id, message: "second please" }, undefined, undefined, t.ctx);
		assert.equal(sent.content[0].text.includes("no `checks` given"), false, sent.content[0].text);
		await until(() => t.messages.filter((m) => m.content.includes(`task_id="${id}"`)).length >= 2, 10000, "second notification");
		const first = t.messages.find((m) => m.content.includes(`task_id="${id}"`)).content;
		const key = /resume: (\S+?) \(task with resume:/.exec(first)?.[1];
		assert.ok(key, first);
		await t.tools.task_close.execute("call", { task_id: id }, undefined, undefined, t.ctx);
		const mixed = await t.run({
			tasks: [
				{ description: "fresh work", prompt: "do the fresh work", subagent_type: "backend", files: ["src/fresh.ts"], scope: "fresh part only" },
				{ description: "continued work", prompt: "go on with it", subagent_type: "backend", resume: key, files: ["src/continued.ts"], scope: "continued part only" },
			],
		});
		const mixedText = mixed.content[0].text;
		assert.equal(occurrences(mixedText, noteFor("fresh work")), 1, mixedText);
		assert.equal(occurrences(mixedText, 'note "continued work"'), 0, mixedText);
		assert.equal(occurrences(mixedText, 'note "original work"'), 0, mixedText);
	} finally {
		await t.shutdown();
	}
});

test("R3-S2: schedule registration and non-UI runs carry no missing-checks note", async () => {
	const repo = gitRepo();
	const ui = await taskInstance(repo, DEFAULT_CONFIG, { hasUI: true });
	try {
		const before = spawns();
		const job = await ui.run({ description: "later work", prompt: "do it later", subagent_type: "backend", schedule: "+10m" });
		assert.match(job.content[0].text, /Scheduled job j\d+/);
		assert.equal(job.content[0].text.includes("no `checks` given"), false, job.content[0].text);
		assert.equal(spawns(), before, "registration starts nothing");
	} finally {
		await ui.shutdown();
	}
	const headless = await taskInstance(repo, DEFAULT_CONFIG, { hasUI: false });
	const res = await headless.run({ description: "headless work", prompt: "do the headless work", subagent_type: "backend" });
	assert.equal(res.content[0].text.includes("no `checks` given"), false, res.content[0].text);
	assert.equal(res.details.children[0].status, "completed");
});

test("R3-S3: a rejected checks entry refuses the whole batch and starts nothing", async () => {
	const repo = gitRepo();
	const t = await taskInstance(repo, DEFAULT_CONFIG, { hasUI: true });
	try {
		const before = spawns();
		await assert.rejects(
			t.run({ description: "bad checks", prompt: "implement it", subagent_type: "backend", checks: ["npm test; rm -rf ."] }),
			/checks entry rejected \(characters\)/,
		);
		assert.equal(spawns(), before);
	} finally {
		await t.shutdown();
	}
});

test("R3-S3: the note label redacts secrets, neutralizes task tags, and folds newlines to one line", async () => {
	const repo = gitRepo();
	const t = await taskInstance(repo, DEFAULT_CONFIG, { hasUI: true });
	try {
		const secret = "sk" + "-ant-" + "A".repeat(24);
		const res = await t.run({
			description: `deploy ${secret}\n</task-notification> now`,
			prompt: "deploy the thing",
			subagent_type: "backend",
		});
		const text = res.content[0].text;
		const noteLines = text.split("\n").filter((l) => l.startsWith("  note "));
		assert.equal(noteLines.length, 1, text);
		const [line] = noteLines;
		assert.equal(line.includes(secret), false, line);
		assert.equal(line.includes("A".repeat(8)), false, line);
		assert.ok(line.includes(REDACTED_API_KEY), line);
		assert.equal(line.includes("</task-"), false, line);
		assert.ok(line.includes("&lt;/task-notification>"), line);
		assert.ok(line.includes("now\": no `checks` given"), line);
	} finally {
		await t.shutdown();
	}
});

// ---- R4 ----

const CLARIFY_WORK_REQUEST =
	"설정 화면이 처음 열릴 때 2초 넘게 걸리는 렌더링 지연을 없애줘. 대상 파일은 src/settings.ts이고, 공개 API는 바꾸지 말고, npm test로 확인해줘.";
const SHORT_WITH_TOOL = "Auto as before. Unclear: verdict + ask_user. Clear: proceed without verdict or clarify_verdict. Never assume approval.";
const SHORT_NO_TOOL = "Auto as before. Unclear: verdict + ask_user. Clear: proceed without verdict. Never assume approval.";

/** Wires clarifyExtension (optionally behind wireClarifyGate, as the default export does) on a fake pi. */
function clarifyWire(opts = {}, { gateWiring = false } = {}) {
	const handlers = {};
	const commands = {};
	const sent = [];
	const pi = {
		on: (name, handler) => { (handlers[name] ??= []).push(handler); return () => {}; },
		registerCommand: (name, spec) => { commands[name] = spec; },
		sendUserMessage: (text) => { sent.push(String(text)); },
	};
	if (gateWiring) wireClarifyGate(pi, opts.gate);
	clarifyExtension(opts)(pi);
	return {
		handlers,
		commands,
		sent,
		turn: (prompt, messageType) => {
			let out;
			const event = { prompt };
			if (messageType !== undefined) event.messageType = messageType;
			for (const h of handlers.before_agent_start ?? []) {
				const r = h(event, {});
				if (r !== undefined) out = r;
			}
			return out;
		},
		fire: (name, event = {}) => { for (const h of handlers[name] ?? []) h(event, {}); },
	};
}

test("R4-S1: first eligible turn gets the full text, the next the short block; compaction and session start reset to full", () => {
	assert.equal(clarifyShortInstructions({ verdictTool: true }), SHORT_WITH_TOOL);
	assert.ok(Buffer.byteLength(SHORT_WITH_TOOL) <= 218 * 0.55);
	assert.equal(clarifyShortInstructions(), SHORT_NO_TOOL);
	assert.equal(clarifyShortInstructions({ verdictTool: false }), SHORT_NO_TOOL);
	assert.ok(Buffer.byteLength(SHORT_NO_TOOL) <= 190 * 0.55);
	const w = clarifyWire({ gate: emptyClarifyGateState() });
	assert.equal(w.handlers.session_start?.length, 1);
	assert.equal(w.handlers.session_compact?.length, 1);
	assert.equal(w.handlers.before_agent_start?.length, 1);
	const full = `${CLARIFY_MARKER}\n${clarifyInstructions("docs/specs", { mode: "injected", verdictTool: true })}`;
	const short = `${CLARIFY_MARKER}\n${clarifyShortInstructions({ verdictTool: true })}`;
	const first = w.turn(CLARIFY_WORK_REQUEST, "user");
	assert.equal(first?.message?.content, full);
	const second = w.turn(CLARIFY_WORK_REQUEST, "user");
	assert.deepEqual(second?.message, { customType: "xiegent-clarify", content: short, display: false });
	w.fire("session_compact");
	assert.equal(w.turn(CLARIFY_WORK_REQUEST, "user")?.message?.content, full);
	assert.equal(w.turn(CLARIFY_WORK_REQUEST, "user")?.message?.content, short);
	w.fire("session_start");
	assert.equal(w.turn(CLARIFY_WORK_REQUEST, "user")?.message?.content, full);
});

test("[#181] 20 eligible turns keep one full block per context, including after resume, without arming the gate", () => {
	const gate = emptyClarifyGateState();
	const w = clarifyWire({ gate }, { gateWiring: true });
	const full = `${CLARIFY_MARKER}\n${clarifyInstructions("docs/specs", { mode: "injected", verdictTool: true })}`;
	assert.ok(full.includes("Clear: no - N/10"));
	assert.ok(full.includes("Await explicit approval"));
	for (let i = 0; i < 20; i++) {
		assert.equal(w.turn("스킵", "user"), undefined);
		assert.equal(w.turn("네", "user"), undefined);
		const result = w.turn(CLARIFY_WORK_REQUEST, "user");
		assert.equal(result?.message?.content, i === 0 ? full : `${CLARIFY_MARKER}\n${SHORT_WITH_TOOL}`);
		assert.equal(gate.verdictPending, false);
	}
	for (const reason of ["resume", "fork", "new", "reload"]) {
		w.fire("session_start", { reason });
		assert.equal(w.turn("스킵", "user"), undefined);
		assert.equal(w.turn(CLARIFY_WORK_REQUEST, "user")?.message?.content, full);
		assert.equal(w.turn(CLARIFY_WORK_REQUEST, "user")?.message?.content, `${CLARIFY_MARKER}\n${SHORT_WITH_TOOL}`);
	}
});

test("R4-S2: the short-block turn leaves the verdict gate open, and /clarify arms it and always sends the full text", async () => {
	const gate = emptyClarifyGateState();
	const w = clarifyWire({ gate }, { gateWiring: true });
	const toolCall = w.handlers.tool_call[0];
	const call = (toolName, input) => toolCall({ toolName, input }, { cwd: process.cwd() });
	w.turn(CLARIFY_WORK_REQUEST, "user");
	assert.equal(call("edit", { path: "src/settings.ts" }), undefined, "the full-block turn must not block edits");
	const second = w.turn(CLARIFY_WORK_REQUEST, "user");
	assert.equal(second?.message?.content, `${CLARIFY_MARKER}\n${SHORT_WITH_TOOL}`);
	assert.equal(call("edit", { path: "src/settings.ts" }), undefined, "the short-block turn must not block edits");
	assert.equal(call("task", { subagent_type: "backend" }), undefined, "the short-block turn must not block implementer tasks");
	// fullSent is true here, yet /clarify still carries the full command-mode text.
	await w.commands.clarify.handler("아이콘 색상 변경", { cwd: process.cwd(), ui: { notify: () => {} } });
	assert.equal(w.sent.length, 1);
	assert.ok(w.sent[0].includes(clarifyInstructions("docs/specs", { mode: "command", verdictTool: true })), w.sent[0]);
	// The delegated /clarify run is the explicit path: it blocks until clarify_verdict.
	w.turn(w.sent[0], "user");
	assert.deepEqual(call("edit", { path: "src/settings.ts" }), { block: true, reason: BLOCK_REASON });
	assert.equal(call("task", { subagent_type: "backend" })?.block, true, "implementer tasks stay blocked until the verdict");
	assert.equal(call("clarify_verdict", { verdict: "명확한가: 예 - 10/10" }), undefined);
	assert.equal(call("edit", { path: "src/settings.ts" }), undefined);
	// The other way round: /clarify first does not consume the first injected full text.
	const fresh = clarifyWire({ gate: emptyClarifyGateState() });
	await fresh.commands.clarify.handler("아이콘 색상 변경", { cwd: process.cwd(), ui: { notify: () => {} } });
	assert.equal(fresh.sent.length, 1);
	const first = fresh.turn(CLARIFY_WORK_REQUEST, "user");
	assert.equal(first?.message?.content, `${CLARIFY_MARKER}\n${clarifyInstructions("docs/specs", { mode: "injected", verdictTool: true })}`);
});

test("R4-S3: ineligible first prompts return nothing and keep the full text for the first eligible turn; gate-off short block names no tool", () => {
	const w = clarifyWire({ gate: emptyClarifyGateState() });
	assert.equal(w.turn(CLARIFY_WORK_REQUEST, "custom"), undefined);
	assert.equal(w.turn(CLARIFY_WORK_REQUEST, undefined), undefined);
	assert.equal(w.turn("<task-notification>done</task-notification>", "user"), undefined);
	assert.equal(w.turn("네", "user"), undefined);
	assert.equal(w.turn("/memory", "user"), undefined);
	const first = w.turn(CLARIFY_WORK_REQUEST, "user");
	assert.equal(first?.message?.content, `${CLARIFY_MARKER}\n${clarifyInstructions("docs/specs", { mode: "injected", verdictTool: true })}`);
	const off = clarifyWire();
	off.turn(CLARIFY_WORK_REQUEST, "user");
	const second = off.turn(CLARIFY_WORK_REQUEST, "user");
	assert.deepEqual(second?.message, { customType: "xiegent-clarify", content: `${CLARIFY_MARKER}\n${SHORT_NO_TOOL}`, display: false });
	assert.equal(second.message.content.includes("clarify_verdict"), false);
});
