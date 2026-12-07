// Reviewer small-fix gating on the parent side (docs/specs/2026-11-09-reviewer-small-fix-design.md
// R2, R3, R4, R8): the frontmatter `edit-limit` key, the RO-mode check when a child spec is built
// (immediate, scheduled), and the task_send block for a limited-edit child.
// The harness follows tests/task-comm-e2e.test.mjs / tests/task-schedule.test.mjs: stub pi packages,
// a copied extension tree, and fake `pi --mode rpc` children that log their spawn arguments.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { READONLY_STATE_KEY, publishReadOnly } from "../extensions/shared/readonly-state.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // no Jev routing: these tests cover the edit gate
tmpHome("xg-review-edit-home-"); // the extension's session store resolves ~ through os.homedir()

const tmp = tmpDir("xg-review-edit-");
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

delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];

// ---- agent dirs. USER_AGENTS_DIR is <agent dir>/agents (getAgentDir()); the built-in definitions load
// from the copied extension tree, so a file written here overrides one by name.

/** One agent definition file. An undefined editLimit writes no `edit-limit` key at all. */
function writeAgent(dir, { name, description = `${name} agent`, tools, editLimit }) {
	const lines = ["---", `name: ${name}`, `description: ${description}`, `tools: ${tools.join(", ")}`];
	if (editLimit !== undefined) lines.push(`edit-limit:${editLimit === "" ? "" : ` ${editLimit}`}`);
	lines.push("---", "", `${name} prompt.`);
	fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
	fs.writeFileSync(path.join(dir, "agents", `${name}.md`), lines.join("\n"));
}

function agentDir(name, configure) {
	const dir = path.join(tmp, name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "xiegent-task.json"), JSON.stringify({ agents: { reviewer: { model: "p/m" } }, retries: 0 }));
	configure?.(dir);
	return dir;
}

// R2: custom frontmatter cases (the built-in reviewer covers `edit-limit: small`).
const smallDir = agentDir("agent-small", (dir) => {
	writeAgent(dir, { name: "smallfix", tools: ["read", "bash", "edit", "write"], editLimit: "small" });
	writeAgent(dir, { name: "bigfix", tools: ["read", "bash", "edit", "write"], editLimit: "big" });
	writeAgent(dir, { name: "emptyfix", tools: ["read", "bash", "edit"], editLimit: "" });
	writeAgent(dir, { name: "writeonly", tools: ["read", "bash", "write"], editLimit: "small" });
});
// R4: a reviewer defined without `edit-limit` (the pre-change definition) keeps today's behaviour.
const noLimitDir = agentDir("agent-no-limit", (dir) => {
	writeAgent(dir, { name: "reviewer", tools: ["read", "grep", "find", "ls", "bash"] });
});

// ---- fake children

const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawns = () =>
	fs.existsSync(spawnLog)
		? fs
				.readFileSync(spawnLog, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l))
		: [];
const toolsOf = (spawn) => String(spawn?.tools ?? "").split(",").filter(Boolean);
const spawnRecord =
	'const argv = process.argv;\nconst log = (obj) => { try { fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify(obj) + "\\n"); } catch {} };\nlog({ event: "spawn", tools: argv[argv.indexOf("--tools") + 1] ?? "", editLimit: process.env.PI_TASK_EDIT_LIMIT ?? null });\n';

// One-shot child (headless runs): one assistant turn, then agent_settled and exit.
const oneShot = path.join(tmp, "fake-pi-oneshot.mjs");
fs.writeFileSync(
	oneShot,
	[
		'import fs from "node:fs";',
		spawnRecord,
		'const message = { role: "assistant", content: [{ type: "text", text: "PASS\\nchecked tests/a.test.mjs:1" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
	].join("\n"),
);

// Communication child (interactive, R4): answers prompts, records steers, posts mailbox questions.
const comm = path.join(tmp, "fake-pi-comm.mjs");
fs.writeFileSync(
	comm,
	[
		'import fs from "node:fs";',
		'import path from "node:path";',
		'import { pathToFileURL } from "node:url";',
		spawnRecord,
		'const mb = await import(pathToFileURL(path.join(process.env.XG_EXT, "shared", "task-mailbox.ts")).href);',
		"const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
		"const steers = [];",
		"let prompts = 0;",
		'let buf = "";',
		"function emit(text) {",
		'  const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'  process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"}",
		"async function handlePrompt(raw) {",
		"  prompts += 1;",
		'  const message = String(raw || "");',
		"  if (prompts > 1) {",
		'    emit("followup:" + message);',
		"    return;",
		"  }",
		"  const mSleep = /SLEEP:(\\d+)/i.exec(message);",
		"  if (mSleep) await sleep(Number(mSleep[1]));",
		"  const mQ = /Q:([\\s\\S]+)/.exec(message);",
		'  let suffix = "";',
		"  if (mQ) {",
		"    const dir = process.env.PI_TASK_MAILBOX;",
		"    const id = mb.postQuestion(dir, mQ[1].trim().slice(0, 200));",
		'    log({ event: "asked", id });',
		"    const answer = await mb.waitForAnswer(dir, id, { timeoutMs: 20000, pollMs: 50 });",
		'    log({ event: "answered", id, answer: answer === undefined ? null : answer });',
		'    suffix += " answer:" + (answer === undefined ? "<none>" : answer);',
		"  }",
		'  if (steers.length) suffix += " steered:" + steers.join("|");',
		'  emit("PASS\\nchecked tests/a.test.mjs:1" + suffix);',
		"}",
		'process.stdin.setEncoding("utf8");',
		'process.stdin.on("data", (d) => {',
		"  buf += d;",
		"  let i = -1;",
		'  while ((i = buf.indexOf("\\n")) !== -1) {',
		"    const line = buf.slice(0, i);",
		"    buf = buf.slice(i + 1);",
		"    if (!line.trim()) continue;",
		"    let cmd = null;",
		"    try { cmd = JSON.parse(line); } catch { continue; }",
		'    log({ event: "recv", type: cmd.type, message: String(cmd.message || "").slice(0, 200) });',
		'    if (cmd.type === "steer") steers.push(String(cmd.message || ""));',
		'    else if (cmd.type === "prompt") void handlePrompt(cmd.message || "");',
		"  }",
		"});",
		"process.stdin.on(\"end\", () => process.exit(0));",
	].join("\n"),
);
process.env.XG_EXT = path.join(tmp, "extensions");
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

// ---- RO state (the shared object guardrails publishes; a missing object counts as on)
const roOff = () => publishReadOnly(false);
const roOn = () => publishReadOnly(true);
const clearRo = () => {
	delete globalThis[READONLY_STATE_KEY];
};

const verdict = { answers: { verdict: { type: "choice", choice: "pass_with_evidence", confidence: 0.9 }, grounded: { type: "bool", probability: 0.9 } }, stopReason: "stop" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 15000, what = "condition") => {
	for (const end = performance.now() + ms; ; ) {
		let ok = false;
		try {
			ok = await cond();
		} catch {
			ok = false;
		}
		if (ok) return;
		if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
};

/** One extension instance with a fake pi. `hasUI` runs children in the background (task_send works). */
async function instance(dir, { hasUI = false } = {}) {
	process.env.PI_CODING_AGENT_DIR = dir;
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
		hasUI,
		mode: hasUI ? "tui" : "print",
		ui: hasUI ? { notify() {}, setWidget() {} } : undefined,
		cwd: tmp,
		modelRegistry: { findOfType: () => undefined, classify: async () => verdict },
	};
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx)));
	if (hasUI) await fire("session_start", { reason: "startup" });
	const run = (params) => tools.task.execute("call", params, undefined, undefined, ctx);
	return { tools, sent, fire, ctx, run };
}

// The parallel guard wants a reason for a one-task call.
const SINGLE_REASON = "one review of one change; nothing to split";

/** One headless child run: the spawn arguments (from the fake child) and the ChildState it produced. */
async function runOnce(dir, params) {
	process.argv[1] = oneShot;
	const t = await instance(dir);
	const before = spawns().length;
	const res = await t.run({ single_reason: SINGLE_REASON, ...params });
	await until(() => spawns().length > before, 15000, `a spawn of ${params.subagent_type}`);
	return { spawn: spawns()[before], state: res.details.children[0] };
}

const notifications = (sent, id, tag = "<task-notification") =>
	sent.filter((m) => typeof m.content === "string" && m.content.includes(tag) && m.content.includes(`task_id="${id}"`));

// ---------------------------------------------------------------- R2 (frontmatter `edit-limit`)

test("R2: edit-limit small keeps edit and write, and marks the definition", async () => {
	// 2026-12-07 user decision: the reviewer fixes any file itself, so `small` keeps write too (it used to drop it).
	// Catches: `small` losing edit or write, or the editLimit marker never set (R4 would then not block).
	// Misses: any guard behaviour inside the child (R6 owns that).
	clearRo();
	roOff();
	try {
		const { spawn, state } = await runOnce(smallDir, { description: "small fix", prompt: "small fix", subagent_type: "smallfix" });
		assert.ok(toolsOf(spawn).includes("edit"), `edit stays: ${spawn.tools}`);
		assert.ok(toolsOf(spawn).includes("write"), `write stays: ${spawn.tools}`);
		assert.equal(state.editLimit, "small");
	} finally {
		clearRo();
	}
});

test("R2: edit-limit with any other value drops edit and write (fail closed)", async () => {
	// Catches: an unknown or empty edit-limit still granting edit/write.
	// Misses: a definition with no key at all (the next test covers it).
	clearRo();
	roOff();
	try {
		const big = await runOnce(smallDir, { description: "big fix", prompt: "big fix", subagent_type: "bigfix" });
		assert.ok(!toolsOf(big.spawn).includes("edit"), `no edit for big: ${big.spawn.tools}`);
		assert.ok(!toolsOf(big.spawn).includes("write"), `no write for big: ${big.spawn.tools}`);
		assert.equal(big.state.editLimit, undefined);

		const empty = await runOnce(smallDir, { description: "empty fix", prompt: "empty fix", subagent_type: "emptyfix" });
		assert.ok(!toolsOf(empty.spawn).includes("edit"), `no edit for an empty value: ${empty.spawn.tools}`);
		assert.equal(empty.state.editLimit, undefined);
	} finally {
		clearRo();
	}
});

test("R2: no edit-limit key keeps today's tools (no regression for the built-in backend)", async () => {
	// Catches: the fail-closed rule spilling over to definitions that never mention edit-limit.
	// Misses: category tasks (they build from xiegent-task.json, untouched by R2).
	clearRo();
	roOff();
	try {
		const { spawn, state } = await runOnce(smallDir, { description: "implement", prompt: "implement it", subagent_type: "backend" });
		assert.ok(toolsOf(spawn).includes("edit"), `backend keeps edit: ${spawn.tools}`);
		assert.ok(toolsOf(spawn).includes("write"), `backend keeps write: ${spawn.tools}`);
		assert.equal(state.editLimit, undefined);
	} finally {
		clearRo();
	}
});

// ---------------------------------------------------------------- R3 (RO check when a spec is built)

test("R3: with RO mode off the limited-edit reviewer child is built with edit, write and editLimit", async () => {
	// 2026-12-07 user decision: reviewer edits any file itself (write included); the R6 guard is gone.
	// Catches: dropping edit or write even when RO mode is off, or losing the spec marker the task_send block reads.
	// Misses: the child-side guard no longer exists (tests/reviewer-direct-edit-guard.test.mjs covers that it blocks nothing).
	clearRo();
	roOff();
	try {
		const { spawn, state } = await runOnce(smallDir, { description: "review", prompt: "review the change", subagent_type: "reviewer" });
		assert.ok(toolsOf(spawn).includes("edit"), `edit stays when RO is off: ${spawn.tools}`);
		assert.ok(toolsOf(spawn).includes("write"), `write reaches the reviewer child when RO is off: ${spawn.tools}`);
		assert.equal(state.editLimit, "small");
		assert.equal(spawn.editLimit, "small", "the child env carries PI_TASK_EDIT_LIMIT=small");
	} finally {
		clearRo();
	}
});

test("R3: with RO mode on the limited-edit reviewer child is built without edit and write", async () => {
	// 2026-12-07 user decision: write is gated by RO mode together with edit.
	// Catches: a spec built under RO mode that still carries edit.
	// Misses: an already running child when the user flips RO on (spec section 8, out of scope).
	clearRo();
	roOn();
	try {
		const { spawn, state } = await runOnce(smallDir, { description: "review", prompt: "review the change", subagent_type: "reviewer" });
		assert.ok(!toolsOf(spawn).includes("edit"), `no edit when RO is on: ${spawn.tools}`);
		assert.ok(!toolsOf(spawn).includes("write"), `no write when RO is on: ${spawn.tools}`);
		assert.equal(state.editLimit, undefined);
		assert.equal(spawn.editLimit, "", "the child env carries an empty PI_TASK_EDIT_LIMIT");
	} finally {
		clearRo();
	}
});

test("R3: an edit-limit small definition with write but no edit loses write under RO mode and keeps it when RO is off", async () => {
	// 2026-12-07 security review: the RO gate covers write-only definitions too (it used to look at edit only).
	clearRo();
	roOn();
	try {
		const on = await runOnce(smallDir, { description: "write only", prompt: "write only", subagent_type: "writeonly" });
		assert.ok(!toolsOf(on.spawn).includes("write"), `no write under RO mode: ${on.spawn.tools}`);
		assert.equal(on.state.editLimit, undefined);
		roOff();
		const off = await runOnce(smallDir, { description: "write only", prompt: "write only", subagent_type: "writeonly" });
		assert.ok(toolsOf(off.spawn).includes("write"), `write stays when RO is off: ${off.spawn.tools}`);
		assert.equal(off.state.editLimit, "small");
	} finally {
		clearRo();
	}
});

test("R3: with no shared RO state the limited-edit reviewer child is built without edit (fail closed)", async () => {
	// Catches: guardrails not loaded (or a corrupted shared object) being read as "RO off".
	// Misses: {readOnly:"false"} and other poisoned shapes (tests/readonly-state.test.mjs covers the predicate).
	clearRo();
	try {
		const { spawn, state } = await runOnce(smallDir, { description: "review", prompt: "review the change", subagent_type: "reviewer" });
		assert.ok(!toolsOf(spawn).includes("edit"), `no edit without shared state: ${spawn.tools}`);
		assert.ok(!toolsOf(spawn).includes("write"), `no write without shared state: ${spawn.tools}`);
		assert.equal(state.editLimit, undefined);
		assert.equal(spawn.editLimit, "", "the child env carries an empty PI_TASK_EDIT_LIMIT");
	} finally {
		clearRo();
	}
});

test("R3: a non-limited role (backend) is unchanged whatever the RO state says", async () => {
	// Catches: the RO check being applied to every edit-capable role instead of the limited-edit ones.
	// Misses: reviewer bash allowlist changes (DEFAULT_BASH_ALLOW stays untouched).
	clearRo();
	roOn();
	try {
		const { spawn, state } = await runOnce(smallDir, { description: "implement", prompt: "implement it", subagent_type: "backend" });
		assert.ok(toolsOf(spawn).includes("edit"), `backend keeps edit under RO mode: ${spawn.tools}`);
		assert.ok(toolsOf(spawn).includes("write"), `backend keeps write under RO mode: ${spawn.tools}`);
		assert.equal(state.editLimit, undefined);
	} finally {
		clearRo();
	}
});

test("R3: a scheduled firing reads the RO state when it starts, not when it was scheduled", async () => {
	// Catches: a spec built at schedule time and reused at fire time (RO flipped in between).
	// Misses: the resume path (index.ts planItem -> buildSpecs, covered by the same builder and by R4's state).
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const clock = { at: Date.now(), timers: [] };
	Date.now = () => clock.at;
	globalThis.setTimeout = (fn, ms, ...rest) => {
		const h = { fn: () => fn(...rest), due: clock.at + Number(ms || 0), cleared: false, done: false, unref() {}, ref() {} };
		clock.timers.push(h);
		return h;
	};
	globalThis.clearTimeout = (h) => {
		if (h && typeof h === "object" && "due" in h) h.cleared = true;
		else realClearTimeout(h);
	};
	/** Moves the fake clock and runs every timer now due (the scheduler arms one per firing). */
	const advance = async (ms) => {
		clock.at += ms;
		for (;;) {
			const due = clock.timers.filter((h) => !h.cleared && !h.done && h.due <= clock.at);
			if (due.length === 0) return;
			due.sort((a, b) => a.due - b.due);
			const h = due[0];
			h.done = true;
			await h.fn();
		}
	};
	// Child processes run on real time, so the poll that waits for them must not use the fake clock.
	const realSleep = (ms) => new Promise((r) => realSetTimeout(r, ms));
	const untilReal = async (cond, ms = 15000, what = "condition") => {
		for (const end = performance.now() + ms; ; ) {
			if (cond()) return;
			if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
			await realSleep(20);
		}
	};
	process.argv[1] = oneShot;
	clearRo();
	roOff();
	try {
		const t = await instance(smallDir, { hasUI: true });
		const before = spawns().length;
		const job = await t.run({ description: "scheduled review", prompt: "review the change", subagent_type: "reviewer", single_reason: SINGLE_REASON, schedule: "+1m" });
		assert.match(job.content[0].text, /Scheduled job j1/);
		assert.equal(spawns().length, before, "nothing starts before the fire");

		// Scheduled while RO mode was off; the firing happens with RO mode on.
		roOn();
		await advance(60_000);
		await untilReal(() => spawns().length > before, 15000, "the scheduled child to start");
		assert.ok(!toolsOf(spawns()[before]).includes("edit"), `a firing under RO mode drops edit: ${spawns()[before].tools}`);

		// A second job scheduled and fired with RO mode off keeps edit.
		roOff();
		await t.run({ description: "scheduled review 2", prompt: "review again", subagent_type: "reviewer", single_reason: SINGLE_REASON, schedule: "+1m" });
		const second = spawns().length;
		await advance(60_000);
		await untilReal(() => spawns().length > second, 15000, "the second scheduled child to start");
		assert.ok(toolsOf(spawns()[second]).includes("edit"), `a firing with RO mode off keeps edit: ${spawns()[second].tools}`);
		await t.fire("session_shutdown", { reason: "quit" });
	} finally {
		globalThis.setTimeout = realSetTimeout;
		globalThis.clearTimeout = realClearTimeout;
		clearRo();
	}
});

// ---------------------------------------------------------------- R8 (the built-in reviewer, real load path)

test("R8: the built-in reviewer loaded through loadAgents has edit, write, and editLimit small", async () => {
	// 2026-12-07 user decision: reviewer.md lists write (reviewer fixes any file itself).
	// Catches: agents/reviewer.md losing `edit-limit: small`, edit or write.
	// Misses: the prompt text of <direct_fixes> (the lead owns R8's wording).
	clearRo();
	roOff();
	try {
		const { spawn, state } = await runOnce(smallDir, { description: "review", prompt: "review the change", subagent_type: "reviewer" });
		assert.ok(toolsOf(spawn).includes("edit"), `the reviewer definition grants edit: ${spawn.tools}`);
		assert.ok(toolsOf(spawn).includes("write"), `the reviewer definition grants write: ${spawn.tools}`);
		assert.equal(state.editLimit, "small");
	} finally {
		clearRo();
	}
});

// ---------------------------------------------------------------- R4 (task_send block)

const blockSentence = (id) => `RO mode is on and ${id} can edit files: task_close(${id}) and start a fresh reviewer task instead (it starts without edit).`;

/** Starts one reviewer task through the task tool and returns its id. */
async function start(t, prompt) {
	const res = await t.run({ description: "review", prompt, subagent_type: "reviewer", single_reason: SINGLE_REASON });
	return /\b(t\d+)\b/.exec(res.content[0].text)[1];
}

async function shutdown(t) {
	try {
		await t.fire("session_shutdown", { reason: "quit" });
	} finally {
		await sleep(300);
	}
}

test("R4 (a): RO mode on blocks the follow-up of a finished limited-edit reviewer and changes nothing", async () => {
	// Catches: reopen/followUp running before the RO check, or an answer that does not match the spec sentence.
	// Misses: a /reload between start and task_send (editLimit lives on ChildState, covered by the same field).
	clearRo();
	roOff();
	process.argv[1] = comm;
	const t = await instance(smallDir, { hasUI: true });
	try {
		const id = await start(t, "first-run");
		await until(() => notifications(t.sent, id).length === 1, 15000, "the first completion");
		const before = spawns().length;
		roOn();
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "second please" });
		assert.equal(r.content[0].text, blockSentence(id));
		await sleep(500);
		assert.equal(spawns().length, before, "no reopen/followUp run was started");
		assert.equal(notifications(t.sent, id).length, 1, "the previous output stands");
		// Nothing else was touched: with RO mode off the same message still continues the task.
		roOff();
		const again = await t.tools.task_send.execute("call", { task_id: id, message: "second please" });
		assert.match(again.content[0].text, /Follow-up started/);
	} finally {
		await shutdown(t);
		clearRo();
	}
});

test("R4 (b): RO mode on blocks steering into a running limited-edit reviewer", async () => {
	// Catches: the steer branch being reached under RO mode.
	// Misses: a message already queued by the child before the flip (not reachable through task_send).
	clearRo();
	roOff();
	process.argv[1] = comm;
	const t = await instance(smallDir, { hasUI: true });
	try {
		const id = await start(t, "SLEEP:2500 long job");
		await until(() => spawns().some((l) => l.event === "recv" && l.type === "prompt"), 15000, "the child to start");
		roOn();
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "prefer redis" });
		assert.equal(r.content[0].text, blockSentence(id));
		await until(() => notifications(t.sent, id).length === 1, 20000, "the completion");
		assert.ok(!spawns().some((l) => l.event === "recv" && l.type === "steer"), "no steer was sent");
		roOff();
	} finally {
		await shutdown(t);
		clearRo();
	}
});

test("R4 (c): RO mode on blocks answering a waiting limited-edit reviewer and leaves the question pending", async () => {
	// Catches: answerQuestion running before the RO check (the mailbox answer is the first branch).
	// Misses: a question that expires on its own while blocked (the child's own timeout, unchanged).
	clearRo();
	roOff();
	process.argv[1] = comm;
	const t = await instance(smallDir, { hasUI: true });
	try {
		const id = await start(t, "Q:pick a color");
		await until(() => notifications(t.sent, id, "<task-question").length === 1, 15000, "the question");
		roOn();
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "blue" });
		assert.equal(r.content[0].text, blockSentence(id));
		assert.ok(!spawns().some((l) => l.event === "answered"), "the question was not answered");
		// Still pending: with RO mode off the same message answers it and the child continues.
		roOff();
		const again = await t.tools.task_send.execute("call", { task_id: id, message: "blue" });
		assert.match(again.content[0].text, /Answered question/);
		await until(() => notifications(t.sent, id).length === 1, 20000, "the completion");
		assert.ok(spawns().some((l) => l.event === "answered" && l.answer === "blue"), "the pending question was answered");
	} finally {
		await shutdown(t);
		clearRo();
	}
});

test("R4: RO mode on does not block a reviewer without editLimit", async () => {
	// Catches: the block keying on the role name or on RO mode alone instead of t.state.editLimit.
	// Misses: an editLimit-carrying category task (categories never set the field).
	clearRo();
	roOff();
	process.argv[1] = comm;
	const t = await instance(noLimitDir, { hasUI: true });
	try {
		const id = await start(t, "first-run");
		await until(() => notifications(t.sent, id).length === 1, 15000, "the first completion");
		roOn();
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "second please" });
		assert.match(r.content[0].text, /Follow-up started/, "a child without editLimit keeps today's behaviour");
		await until(() => notifications(t.sent, id).length === 2, 15000, "the follow-up completion");
	} finally {
		await shutdown(t);
		clearRo();
	}
});

test("R4: no shared RO state blocks a limited-edit reviewer (fail closed)", async () => {
	// Catches: a missing shared object read as "RO off".
	// Misses: {readOnly:"false"} (covered by the R1 predicate tests).
	clearRo();
	roOff();
	process.argv[1] = comm;
	const t = await instance(smallDir, { hasUI: true });
	try {
		const id = await start(t, "first-run");
		await until(() => notifications(t.sent, id).length === 1, 15000, "the first completion");
		clearRo();
		const r = await t.tools.task_send.execute("call", { task_id: id, message: "second please" });
		assert.equal(r.content[0].text, blockSentence(id));
	} finally {
		await shutdown(t);
		clearRo();
	}
});
