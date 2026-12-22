// Hooks-align R1~R3 (docs/specs/2026-11-14-hooks-align-design.md): driven through the real
// entry points — the xiegent-task extension factory and its registered `task`/`task_send` tools
// (fake child harness copied from tests/task-checks.test.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-hooks-align-home-");
process.env.XIEGENT_DIFFICULTY = "off";
delete process.env.XIEGENT_TASK_SCHEDULE;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..");
// Assembled so this file itself does not carry the masking placeholder literally.
const REDACTED_API_KEY = "[".concat("REDACTED", ":api-key]");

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

// ---- R1 ----

test("R1: a single oversized task starts with or without obsolete guard arguments", async () => {
	const shipped = JSON.parse(fs.readFileSync(path.join(REPO, "config", "xiegent-task.json"), "utf8"));
	const config = { agents: shipped.agents, retries: 0 };
	const repo = gitRepo();
	const t = await taskInstance(repo, config);
	for (const legacy of [{}, { unsplittable: { ignored: true }, single_reason: "ignored" }]) {
		const before = spawns();
		const res = await t.run({
			description: "implement feature X",
			prompt: "Implement feature X with its tests. ".repeat(150),
			subagent_type: "backend",
			...legacy,
		});
		assert.equal(spawns(), before + 1, "exactly one child must start");
		assert.equal(res.details.children[0].status, "completed");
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

test("R3-S3: a checks entry with shell operators is dropped with a note and the child starts", async () => {
	const repo = gitRepo();
	const t = await taskInstance(repo, DEFAULT_CONFIG, { hasUI: true });
	try {
		const before = spawns();
		const res = await t.run({ description: "bad checks", prompt: "implement it", subagent_type: "backend", checks: ["npm test; rm -rf ."] });
		assert.ok(res.content[0].text.includes('note: "bad checks": checks entry dropped (characters): "npm test; rm -rf ."'), res.content[0].text);
		for (let i = 0; i < 200 && spawns() === before; i++) await new Promise((r) => setTimeout(r, 25));
		assert.equal(spawns(), before + 1);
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
