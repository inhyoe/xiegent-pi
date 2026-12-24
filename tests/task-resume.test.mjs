// Cross-session resume for the xiegent-task `task` tool (extensions/xiegent-task/session-store.ts,
// child-run.ts childSpawnArgs, index.ts): a child runs as a normal pi session under
// ~/.xiegent/task-sessions, its session is indexed under <taskId>@<8 chars of the parent session id>,
// and a later `task` item with `resume` continues that exact session file with the recorded role,
// tools, model and cwd. Driven through the real extension factory with stub pi packages and a fake
// child (the harness of tests/task-batch-cwd.test.mjs / task-comm-e2e.test.mjs), so the assertions are
// about the argv and cwd a real child would be spawned with.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir } from "./tmp.mjs";

import { getGitLifecycleState } from "../extensions/shared/git-lifecycle.ts";
import { childSpawnArgs } from "../extensions/xiegent-task/child-run.ts";
import { RETENTION_DAYS } from "../extensions/xiegent-task/session-store.ts";

process.env.XIEGENT_TASK_KEEP_ALIVE_MS = "200"; // children close quickly, so the test process exits
process.env.XIEGENT_DIFFICULTY = "off"; // reasoning routing is not under test here
delete process.env.XIEGENT_TASK_RESUME;

// ~/.xiegent/task-sessions resolves through os.homedir(), so the whole test process gets a temp home
// (the same way tests/checkpoint.test.mjs and stage1-gates.test.mjs keep the real home untouched).
const home = tmpDir("xg-resume-home-");
process.env.HOME = home;
process.env.USERPROFILE = home;
const sessionRoot = path.join(home, ".xiegent", "task-sessions");

const tmp = tmpDir("xg-resume-");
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
fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ agents: { devops: { model: "p/m" }, reviewer: { model: "p/m" } }, retries: 0 }));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];

// ---- fake pi child -------------------------------------------------------------------------
// Behaves like pi where it matters here: it writes the session file named by --session-dir +
// --session-id (or appends to the one named by --session), then answers the prompt it reads on
// stdin. Every spawn and every prompt is logged for the assertions.
const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_RESUME_LOG = spawnLog;
const childSrc = `
import fs from "node:fs";
import path from "node:path";
const log = (obj) => { try { fs.appendFileSync(process.env.XG_RESUME_LOG, JSON.stringify(obj) + "\\n"); } catch {} };
const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const dir = flag("--session-dir");
const id = flag("--session-id");
const resume = flag("--session");
let file = resume ?? null;
if (dir && id) {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  file = path.join(dir, stamp + "_" + id + ".jsonl");
  fs.writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, cwd: process.cwd() }) + "\\n");
} else if (resume) {
  fs.appendFileSync(resume, JSON.stringify({ type: "message", role: "user" }) + "\\n");
}
log({ spawn: true, args: argv, cwd: process.cwd(), files: process.env.PI_TASK_FILES ?? null, mustRead: process.env.PI_TASK_MUST_READ ?? null, sessionFile: file, noSession: argv.includes("--no-session") });
const message = (text) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } });
const settle = (text) => {
  process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "message_end", message: message(text) }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
};
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i = -1;
  while ((i = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let cmd = null;
    try { cmd = JSON.parse(line); } catch { continue; }
    if (cmd.type !== "prompt") continue;
    log({ prompt: String(cmd.message ?? ""), resumed: file });
    const sleep = /SLEEP:(\\d+)/.exec(String(cmd.message ?? ""));
    setTimeout(() => settle("PASS\\nresumed=" + String(file)), sleep ? Number(sleep[1]) : 0);
  }
});
process.stdin.on("end", () => process.exit(0));
setTimeout(() => {}, 60_000);
`;
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(child, childSrc);
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]

const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const spawnCount = () => spawns().filter((l) => l.spawn).length;
const readsIndex = () => JSON.parse(fs.readFileSync(path.join(sessionRoot, "index.json"), "utf8"));
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 15000, what = "condition") => {
	for (const end = Date.now() + ms; ; ) {
		if (await cond()) return;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
};

/** One extension instance whose parent session id is `parentId`, with a fake pi child. */
async function instance(parentId, ctxCwd, opts = {}) {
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
		hasUI: opts.hasUI ?? true,
		mode: "tui",
		ui: { notify() {}, setWidget() {} },
		cwd: ctxCwd,
		modelRegistry: { findOfType: () => undefined, find: (provider, id) => ({ provider, id }), classify: async () => ({ answers: {}, stopReason: "stop" }) },
		sessionManager: { getSessionId: () => parentId },
	};
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx)));
	await fire("session_start", { reason: "startup" });
	const run = (params) => tools.task.execute("call", params, undefined, undefined, ctx);
	return { run, tools, ctx, sent, fire };
}

const work = path.join(tmp, "work");
fs.mkdirSync(work, { recursive: true });
const PARENT = "1a2b3c4d-0000-4000-8000-000000000000";
const item = (over = {}) => ({ description: "deploy", prompt: "ship the release", subagent_type: "devops", ...over });
const notification = (sent, id) => sent.find((m) => typeof m.content === "string" && m.content.includes(`<task-notification task_id="${id}"`))?.content;

// ---- 1. the spawn-argument builder ---------------------------------------------------------

test("childSpawnArgs: a fresh child gets --session-dir + --session-id, never --no-session", () => {
	const spec = { label: "l", target: "agent:devops", prompt: "p", systemPrompt: "s", tools: ["read"], cwd: work, timeoutMs: 1000, session: { dir: "/sessions", id: "task-abc" } };
	const args = childSpawnArgs(spec, "/tmp/system.md", ["read", "ask_lead"]);
	assert.ok(!args.includes("--no-session"), `a persisted child must not run --no-session: ${args.join(" ")}`);
	assert.deepEqual(args.slice(0, 5), ["--mode", "rpc", "--session-dir", "/sessions", "--session-id"]);
	assert.equal(args[5], "task-abc");
	assert.ok(args.includes("--append-system-prompt") && args.includes("/tmp/system.md"));
});

test("childSpawnArgs: a resume passes --session <file> and no new id", () => {
	const spec = { label: "l", target: "agent:devops", prompt: "p", systemPrompt: "s", tools: ["read"], cwd: work, timeoutMs: 1000, session: { dir: "/sessions", id: "task-new", resume: "/sessions/2026_task-old.jsonl" } };
	const args = childSpawnArgs(spec, "/tmp/system.md", ["read"]);
	assert.ok(args.includes("--session"), `a resume must pass --session: ${args.join(" ")}`);
	assert.equal(args[args.indexOf("--session") + 1], "/sessions/2026_task-old.jsonl");
	assert.ok(!args.includes("--session-id"), `a resumed child must not claim a new id: ${args.join(" ")}`);
	assert.ok(!args.includes("--no-session"));
});

test("childSpawnArgs: without a session spec (resume off) the child keeps --no-session", () => {
	const spec = { label: "l", target: "agent:devops", prompt: "p", systemPrompt: "s", tools: ["read"], cwd: work, timeoutMs: 1000 };
	const args = childSpawnArgs(spec, "/tmp/system.md", ["read"]);
	assert.ok(args.includes("--no-session"), `resume off must keep --no-session: ${args.join(" ")}`);
	assert.ok(!args.includes("--session-dir") && !args.includes("--session"));
});

// ---- 2. a fresh task is indexed and its key reaches the lead --------------------------------

test("a fresh task runs as a session, is indexed under <taskId>@<parent slot>, and reports the key", async () => {
	const t = await instance(PARENT, work);
	assert.ok(!spawns().some((l) => l.spawn && l.args.includes("--no-session")), "children must not run --no-session when resume is on");
	const before = spawnCount();
	const res = await t.run(item({ files: ["src/a.ts"] }));
	const id = /^Started 1 background task\(s\):\n- (t\d+)/.exec(res.content[0].text)?.[1];
	assert.ok(id, `the start message names the task id: ${res.content[0].text}`);
	await until(() => notification(t.sent, id), 15000, "completion notification");
	const note = notification(t.sent, id);
	assert.match(note, /resume: t\d+@1a2b3c4d/, `the completion shows the resume key: ${note}`);

	const spawn = spawns().filter((l) => l.spawn).slice(before).at(-1);
	assert.ok(spawn.args.includes("--session-dir") && spawn.args.includes("--session-id"), `a fresh child gets a session: ${spawn.args.join(" ")}`);
	const savedId = spawn.args[spawn.args.indexOf("--session-id") + 1];
	assert.ok(spawn.sessionFile.endsWith(`_${savedId}.jsonl`), `the child wrote its session file: ${spawn.sessionFile}`);

	const index = readsIndex();
	const key = `${id}@1a2b3c4d`;
	assert.ok(index[key], `the finished task is indexed under ${key}: ${JSON.stringify(Object.keys(index))}`);
	assert.equal(index[key].sessionId, savedId);
	assert.equal(index[key].target, "agent:devops");
	assert.equal(index[key].parentSessionId, PARENT);
	assert.deepEqual(index[key].files, [path.join(work, "src/a.ts")], "files are stored absolute for a later resume");
	assert.equal(index[key].model, "p/m", "the model the child ran with is recorded");

	const out = await t.tools.task_output.execute("call", { task_id: id });
	assert.match(out.content[0].text, new RegExp(`resume: ${id}@1a2b3c4d`), `task_output shows the resume key: ${out.content[0].text}`);
});

// ---- 3. resume through the real task tool --------------------------------------------------

	test("resume: a bare task id continues the saved session file with the recorded role, tools, model and cwd", async () => {
	// Its own parent slot: every instance restarts the task id counter at t1, so a shared slot would collide.
	const P = "a1a1a1a1-0000-4000-8000-000000000000";
	const t = await instance(P, work);
	const other = path.join(tmp, "other");
	fs.mkdirSync(other, { recursive: true });
	const before = spawnCount();
	const first = await t.run(item({ files: ["src/a.ts"], cwd: work }));
	const id = /- (t\d+)/.exec(first.content[0].text)[1];
	await until(() => notification(t.sent, id), 15000, "first completion");
	const firstSpawn = spawns().filter((l) => l.spawn).slice(before).at(-1);

	// The resume item names the recorded role and passes the recorded cwd: the conversation continues there.
	const res = await t.run({ description: "continue", prompt: "now deploy to prod", subagent_type: "devops", cwd: work, files: ["src/b.ts"], resume: id });
	const rid = /- (t\d+)/.exec(res.content[0].text)[1];
	await until(() => notification(t.sent, rid), 15000, "resume completion");

	const spawn = spawns().filter((l) => l.spawn).at(-1);
	assert.equal(spawn.args[spawn.args.indexOf("--session") + 1], firstSpawn.sessionFile, `the resume must continue the recorded session file: ${spawn.args.join(" ")}`);
	assert.ok(!spawn.args.includes("--session-id"), `a resume must not claim a new session id: ${spawn.args.join(" ")}`);
	assert.equal(spawn.cwd, work, `a resume runs in the recorded cwd: ${spawn.cwd}`);
	assert.equal(spawn.args[spawn.args.indexOf("--model") + 1], "p/m", "the recorded model is used");
	const tools = spawn.args[spawn.args.indexOf("--tools") + 1].split(",");
	assert.ok(tools.includes("edit") && tools.includes("write"), `the role's tool allowlist is used (devops): ${tools.join(",")}`);
	assert.ok(spawn.files && JSON.parse(spawn.files).includes(path.join(work, "src/b.ts")), `the item's own files are used, not the record's: ${spawn.files}`);

	const prompts = spawns().filter((l) => l.prompt !== undefined);
	assert.ok(prompts.at(-1).prompt.startsWith("now deploy to prod"), `the item's prompt becomes the next user message: ${prompts.at(-1).prompt}`);
	assert.ok(prompts.at(-1).prompt.includes(path.join(work, "src/b.ts")), `the item's files reach the prompt: ${prompts.at(-1).prompt}`);
	assert.ok(!prompts.at(-1).prompt.includes(path.join(work, "src/a.ts")), `the record's files are not re-applied: ${prompts.at(-1).prompt}`);
	assert.equal(prompts.at(-1).resumed, firstSpawn.sessionFile, "the prompt was delivered to the resumed session");

	const note = notification(t.sent, rid);
	assert.match(note, new RegExp(`resume: ${rid}@a1a1a1a1`), `the resumed task keeps a resume key: ${note}`);
	assert.equal(readsIndex()[`${id}@a1a1a1a1`].sessionId, readsIndex()[`${rid}@a1a1a1a1`].sessionId, "resuming continues the same session, so both keys name one file");
});

test("resume: a full key written by another parent session works", async () => {
	const otherParent = "deadbeef-1111-4000-8000-000000000000";
	const otherSession = await instance(otherParent, work);
	const first = await otherSession.run(item());
	const id = /- (t\d+)/.exec(first.content[0].text)[1];
	await until(() => notification(otherSession.sent, id), 15000, "other session completion");
	const savedSpawn = spawns().filter((l) => l.spawn).at(-1);
	const full = `${id}@deadbeef`;

	const t = await instance("ffffffff-2222-4000-8000-000000000000", work);
	await t.run({ description: "continue", prompt: "pick it up here", subagent_type: "devops", resume: full });
	await until(() => spawns().filter((l) => l.prompt !== undefined).at(-1)?.prompt?.startsWith("pick it up here\n\nRun started "), 15000, "the resumed child");
	const spawn = spawns().filter((l) => l.spawn).at(-1);
	assert.equal(spawn.args[spawn.args.indexOf("--session") + 1], savedSpawn.sessionFile, `a full key reaches the other session's file: ${spawn.args.join(" ")}`);
});

// ---- 4. failures ---------------------------------------------------------------------------

	test("resume: an unknown key is a tool error listing the most recent keys", async () => {
	// Its own parent slot: the key of the task just run must not be an older one under the same slot.
	const t = await instance("19191919-0000-4000-8000-000000000000", work);
	const first = await t.run(item());
	const id = /- (t\d+)/.exec(first.content[0].text)[1];
	await until(() => notification(t.sent, id), 15000, "completion");
	await assert.rejects(
		t.run({ description: "continue", prompt: "go on", subagent_type: "devops", resume: "t99" }),
		(e) => {
			assert.match(e.message, /Unknown resume key/);
			assert.ok(e.message.includes(`${id}@19191919`), `the error lists the recent key: ${e.message}`);
			return true;
		},
	);
});

test("resume: combined with schedule it is a tool error (single item and batch) and nothing is scheduled or spawned", async () => {
	const t = await instance(PARENT, work);
	const before = spawnCount();
	const clash = (e) => {
		assert.match(e.message, /`resume` cannot be combined with `schedule`/);
		return true;
	};
	await assert.rejects(t.run({ description: "continue", prompt: "go on", resume: "t1", schedule: "+10m" }), clash);
	await assert.rejects(t.run({ tasks: [item(), item({ description: "again", resume: "t1" })], schedule: "+10m" }), clash);
	// A blank resume is no resume: the schedule is accepted as for any fresh task.
	const ok = await t.run(item({ resume: "  ", schedule: "+10m" }));
	assert.match(ok.content[0].text, /Scheduled job j\d+/);
	await t.tools.task_cancel.execute("c", { task_id: "all" }, undefined, undefined, t.ctx);
	assert.equal(spawnCount(), before, "no child was spawned");
});

// ---- 4b. a resume item is bound to the recorded role and directory ----------------------------

/**
 * Seeds a recorded explore entry (target, cwd, session file) under one parent slot, and returns helpers for
 * a test that tampers with it. Its own slot keeps it away from the entries the other tests share.
 */
const seedExplore = (parentId, cwdValue, target = "agent:explore") => {
	const slot = parentId.slice(0, 8);
	const sessionId = `task-seed-${slot}`;
	fs.mkdirSync(sessionRoot, { recursive: true });
	fs.writeFileSync(path.join(sessionRoot, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`), `${JSON.stringify({ type: "session", id: sessionId })}\n`);
	const indexFile = path.join(sessionRoot, "index.json");
	const index = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, "utf8")) : {};
	index[`t1@${slot}`] = { sessionId, target, description: "seeded look", cwd: cwdValue, parentSessionId: parentId, createdAt: Date.now() };
	fs.writeFileSync(indexFile, JSON.stringify(index, null, 2));
	return { key: `t1@${slot}` };
};

test("resume: a tampered record cannot widen the role (role mismatch is a tool error, nothing is spawned)", async () => {
	const P = "c3c3c3c3-0000-4000-8000-000000000000";
	const elsewhere = path.join(tmp, "elsewhere");
	fs.mkdirSync(elsewhere, { recursive: true });
	const { key } = seedExplore(P, elsewhere);
	// The index is on disk: a target can be rewritten by hand. The item still says explore.
	const indexFile = path.join(sessionRoot, "index.json");
	const index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
	index[key].target = "agent:devops";
	fs.writeFileSync(indexFile, JSON.stringify(index, null, 2));
	const t = await instance(P, work);
	const before = spawnCount();
	await assert.rejects(
		t.run({ description: "continue", prompt: "go on", subagent_type: "explore", resume: key }),
		(e) => {
			assert.match(e.message, /cannot change its role/);
			assert.ok(e.message.includes("agent:devops"), `the error names the recorded role: ${e.message}`);
			return true;
		},
	);
	assert.equal(spawnCount(), before, "nothing was spawned for a rejected resume");
});

test("resume: the recorded cwd must be the item's own cwd, and the spawned tools are never widened", async () => {
	const P = "d4d4d4d4-0000-4000-8000-000000000000";
	const recorded = path.join(tmp, "recorded-cwd");
	const elsewhere = path.join(tmp, "elsewhere-cwd");
	fs.mkdirSync(recorded, { recursive: true });
	fs.mkdirSync(elsewhere, { recursive: true });
	const { key } = seedExplore(P, elsewhere);
	// The index is on disk: a tampered target and a cwd the item does not pass are both refused.
	const indexFile = path.join(sessionRoot, "index.json");
	const index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
	index[key].target = "agent:devops";
	fs.writeFileSync(indexFile, JSON.stringify(index, null, 2));
	const t = await instance(P, work);
	const before = spawnCount();
	// devops is the tampered target: even the role it names is refused, because the cwd moved.
	await assert.rejects(
		t.run({ description: "continue", prompt: "go on", subagent_type: "devops", resume: key }),
		(e) => {
			assert.match(e.message, /would move it from/);
			assert.ok(e.message.includes(elsewhere), `the error names the recorded cwd: ${e.message}`);
			return true;
		},
	);
	assert.equal(spawnCount(), before, "a refused resume spawns nothing");
	// With the record put back to the role it really ran as, the same call passing that cwd is accepted and
	// runs with explore's read-only tools: the record cannot add edit/write to the role.
	const restored = JSON.parse(fs.readFileSync(indexFile, "utf8"));
	restored[key].target = "agent:explore";
	fs.writeFileSync(indexFile, JSON.stringify(restored, null, 2));
	const res = await t.run({ description: "continue", prompt: "look again", subagent_type: "explore", cwd: elsewhere, single_reason: "continuing one seeded conversation", resume: key });
	const id = /- (t\d+)/.exec(res.content[0].text)[1];
	await until(() => notification(t.sent, id), 15000, "resume completion");
	const spawn = spawns().filter((l) => l.spawn).at(-1);
	const tools = spawn.args[spawn.args.indexOf("--tools") + 1].split(",");
	assert.ok(!tools.includes("edit") && !tools.includes("write"), `the record cannot add tools: ${tools.join(",")}`);
	assert.equal(spawn.cwd, elsewhere, "the resume runs in the cwd the item accepted");
});

test("resume: an item without a role runs as the recorded role only when this session started the task", async () => {
	const t = await instance("e6e6e6e6-0000-4000-8000-000000000000", work);
	const idOf = (res) => /- (t\d+)/.exec(res.content[0].text)[1];
	const first = idOf(await t.run(item({ subagent_type: "reviewer" })));
	await until(() => notification(t.sent, first), 15000, "completion");
	const key = `${first}@e6e6e6e6`;
	const res = await t.run({ description: "continue", prompt: "go on", resume: key });
	assert.ok(res.content[0].text.includes(`note: ${key} resumed as its recorded role agent:reviewer`), res.content[0].text);
	await until(() => notification(t.sent, idOf(res)), 15000, "resume completion");
	const spawn = spawns().filter((l) => l.spawn).at(-1);
	const tools = spawn.args[spawn.args.indexOf("--tools") + 1].split(",");
	assert.ok(!tools.includes("edit") && !tools.includes("write"), tools.join(","));

	const before = spawnCount();
	const indexFile = path.join(sessionRoot, "index.json");
	const index = readsIndex();
	index[key].target = "agent:devops";
	fs.writeFileSync(indexFile, JSON.stringify(index, null, 2));
	await assert.rejects(t.run({ description: "continue", prompt: "go on", resume: key }), /The record was changed; start a fresh task/);

	// A record this session knows only from disk could have been rewritten: the call has to name the role.
	const P = "e5e5e5e5-0000-4000-8000-000000000000";
	const seeded = seedExplore(P, work);
	const later = await instance(P, work);
	await assert.rejects(later.run({ description: "continue", prompt: "go on", resume: seeded.key }), /needs the role it ran with: pass subagent_type: "explore"/);
	assert.equal(spawnCount(), before, "a refused resume spawns nothing");
});

// ---- 4c. the kind is part of the recorded role ------------------------------------------------

/**
 * Writes the extension config of this test process. The categories here exist only for these tests: a recorded
 * `category:explore` is a category whose tools include edit/write, unlike the built-in `agent:explore`.
 */
const writeConfig = (cfg) => fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ agents: { devops: { model: "p/m" }, reviewer: { model: "p/m" } }, retries: 0, ...cfg }));
const CATEGORIES = { categories: { explore: { description: "repo sweep", model: "p/m", tools: ["read", "bash", "edit", "write"] } } };

test("resume: a recorded category cannot be resumed as the agent of the same name", async () => {
	const P = "29292929-0000-4000-8000-000000000000";
	writeConfig(CATEGORIES);
	try {
		// The record says it ran as the category explore (read,bash,edit,write); the item names the agent explore
		// (read,grep,find,ls). The names match, the roles do not: the item must be refused.
		const { key } = seedExplore(P, work, "category:explore");
		const t = await instance(P, work);
		const before = spawnCount();
		await assert.rejects(
			t.run({ description: "continue", prompt: "go on", subagent_type: "explore", single_reason: "continuing one seeded conversation", resume: key }),
			(e) => {
				assert.match(e.message, /cannot change its role/);
				assert.ok(e.message.includes("category:explore") && e.message.includes("agent:explore"), `the error names both targets: ${e.message}`);
				return true;
			},
		);
		assert.equal(spawnCount(), before, "nothing was spawned for a rejected resume");
	} finally {
		writeConfig({});
	}
});

test("resume: a recorded agent cannot be resumed as the category of the same name", async () => {
	const P = "30303030-0000-4000-8000-000000000000";
	writeConfig(CATEGORIES);
	try {
		// The reverse direction: agent:explore recorded, category explore given (which would add edit/write).
		const { key } = seedExplore(P, work, "agent:explore");
		const t = await instance(P, work);
		const before = spawnCount();
		await assert.rejects(
			t.run({ description: "continue", prompt: "go on", category: "explore", single_reason: "continuing one seeded conversation", resume: key }),
			(e) => {
				assert.match(e.message, /cannot change its role/);
				assert.ok(e.message.includes("agent:explore") && e.message.includes("category:explore"), `the error names both targets: ${e.message}`);
				return true;
			},
		);
		assert.equal(spawnCount(), before, "nothing was spawned for a rejected resume");
	} finally {
		writeConfig({});
	}
});

test("resume: an item naming both a subagent_type and a category is refused", async () => {
	const P = "31313131-0000-4000-8000-000000000000";
	const { key } = seedExplore(P, work);
	const t = await instance(P, work);
	const before = spawnCount();
	await assert.rejects(
		t.run({ description: "continue", prompt: "go on", subagent_type: "explore", category: "explore", resume: key }),
		(e) => {
			assert.match(e.message, /one role, not two/);
			assert.ok(e.message.includes('subagent_type: "explore"'), `the error names the recorded role to pass: ${e.message}`);
			return true;
		},
	);
	assert.equal(spawnCount(), before, "nothing was spawned for a rejected resume");
});

// ---- 4d. a key never overwrites another conversation --------------------------------------

test("start: a key already held by another session becomes <id>-2, and the old entry is unchanged", async () => {
	const P = "f6f6f6f6-0000-4000-8000-000000000000";
	const slot = P.slice(0, 8);
	// An older conversation already sits under the key this instance's first task will want.
	const oldId = `task-old-${slot}`;
	fs.mkdirSync(sessionRoot, { recursive: true });
	fs.writeFileSync(path.join(sessionRoot, `2026-01-01T00-00-00-000Z_${oldId}.jsonl`), `${JSON.stringify({ type: "session", id: oldId })}\n`);
	const indexPath = path.join(sessionRoot, "index.json");
	const index = fs.existsSync(indexPath) ? JSON.parse(fs.readFileSync(indexPath, "utf8")) : {};
	const oldRecord = { sessionId: oldId, target: "agent:devops", description: "older run", cwd: work, parentSessionId: P, createdAt: Date.now() };
	index[`t1@${slot}`] = oldRecord;
	fs.writeFileSync(indexPath, JSON.stringify(index, null, 2));

	const t = await instance(P, work);
	const res = await t.run(item());
	const id = /- (t\d+)/.exec(res.content[0].text)[1];
	assert.equal(id, "t1", `the id counter still restarts at t1: ${res.content[0].text}`);
	await until(() => notification(t.sent, id), 15000, "completion");
	assert.match(notification(t.sent, id), new RegExp(`resume: ${id}-2@${slot}`), `the collision is suffixed in the notification: ${notification(t.sent, id)}`);
	const after = JSON.parse(fs.readFileSync(indexPath, "utf8"));
	assert.deepEqual(after[`t1@${slot}`], oldRecord, "the older conversation's entry is untouched");
	assert.ok(after[`t1-2@${slot}`], `the new task is indexed under the suffixed key: ${Object.keys(after).join(", ")}`);
	assert.notEqual(after[`t1-2@${slot}`].sessionId, oldId, "the new entry names the new conversation");
});

// ---- 4d. no UI: the call itself records the session ---------------------------------------

test("no UI: a task's result carries a resume line and the index has its entry", async () => {
	const P = "07070707-0000-4000-8000-000000000000";
	const t = await instance(P, work, { hasUI: false });
	const res = await t.run(item());
	const key = /resume: (t\d+@07070707)/.exec(res.content[0].text)?.[1];
	assert.ok(key, `the result text carries the resume key: ${res.content[0].text}`);
	const entry = readsIndex()[key];
	assert.ok(entry, `the no-UI call indexed its session: ${Object.keys(readsIndex()).join(", ")}`);
	assert.equal(entry.target, "agent:devops");
});

// ---- 4e. a resume marks its record as used ------------------------------------------------

test("resume: the record is touched at start (usedAt moves, so retention cannot prune it mid-run)", async () => {
	const P = "18181818-0000-4000-8000-000000000000";
	const cwdValue = path.join(tmp, "touch-cwd");
	fs.mkdirSync(cwdValue, { recursive: true });
	const { key } = seedExplore(P, cwdValue);
	const indexFile = path.join(sessionRoot, "index.json");
	const index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
	const seedUsedAt = Date.now() - 60_000;
	index[key].usedAt = seedUsedAt;
	fs.writeFileSync(indexFile, JSON.stringify(index, null, 2));
	const t = await instance(P, work);
	const res = await t.run({ description: "continue", prompt: "look again", subagent_type: "explore", cwd: cwdValue, single_reason: "continuing one seeded conversation", resume: key });
	const id = /- (t\d+)/.exec(res.content[0].text)[1];
	await until(() => notification(t.sent, id), 15000, "resume completion");
	assert.ok(JSON.parse(fs.readFileSync(indexFile, "utf8"))[key].usedAt > seedUsedAt, "the resumed record was touched");
});

// ---- 3b. the index at extension start: corruption and retention ---------------------------

/**
 * Runs `fn(sessionRoot)` with its own temp home. The extension resolves ~/.xiegent/task-sessions through
 * os.homedir() when it starts, so a test that damages or seeds the index does it in a root of its own and
 * never touches the one the other tests share.
 */
async function withOwnHome(prefix, fn) {
	const own = tmpDir(prefix);
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = own;
	process.env.USERPROFILE = own;
	try {
		return await fn(path.join(own, ".xiegent", "task-sessions"));
	} finally {
		process.env.HOME = saved.HOME;
		process.env.USERPROFILE = saved.USERPROFILE;
	}
}

test("start: a corrupt index.json is renamed aside, an empty index is used, and a new task still runs and is indexed", async () => {
	await withOwnHome("xg-resume-corrupt-", async (root) => {
		fs.mkdirSync(root, { recursive: true });
		const garbage = Buffer.from([0xff, 0xfe, 0x00, 0x7b, 0x22, 0x80, 0x01, 0x02]); // bytes that are not JSON
		fs.writeFileSync(path.join(root, "index.json"), garbage);
		const previous = path.join(root, "2026-01-01T00-00-00_task-previous.jsonl");
		const transcript = '{"type":"session","id":"task-previous"}\n';
		fs.writeFileSync(previous, transcript);
		const stale = new Date(Date.now() - (RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000);
		fs.utimesSync(previous, stale, stale);
		const t = await instance(PARENT, work);
		const aside = () => fs.readdirSync(root).filter((n) => /^index\.json\.corrupt-\d+$/.test(n));
		assert.equal(aside().length, 1, `the unreadable index is moved aside at start: ${fs.readdirSync(root).join(", ")}`);
		assert.deepEqual(fs.readFileSync(path.join(root, aside()[0])), garbage, "the moved file keeps the original bytes");
		assert.equal(fs.readFileSync(previous, "utf8"), transcript, "the first startup cannot prove an old file is unreferenced");
		assert.ok(!fs.existsSync(path.join(root, "index.json")) || Object.keys(JSON.parse(fs.readFileSync(path.join(root, "index.json"), "utf8"))).length === 0, "an empty index replaces it");

		const res = await t.run(item());
		const id = /- (t\d+)/.exec(res.content[0].text)[1];
		await until(() => notification(t.sent, id), 15000, "completion");
		const index = JSON.parse(fs.readFileSync(path.join(root, "index.json"), "utf8"));
		assert.deepEqual(Object.keys(index), [`${id}@1a2b3c4d`], "the new task is the only entry of the fresh index");
		assert.equal(aside().length, 1, "the fresh, valid index is not moved aside again");
		await instance(PARENT, work);
		assert.equal(fs.readFileSync(previous, "utf8"), transcript, "a new index is not proof the old transcript is unused");
	});
});

test("start: entries older than RETENTION_DAYS and their session files are deleted; fresh ones and a fresh orphan stay, an old orphan goes", async () => {
	await withOwnHome("xg-resume-retention-", async (root) => {
		fs.mkdirSync(root, { recursive: true });
		const DAY = 24 * 60 * 60 * 1000;
		const now = Date.now();
		// pi names a session file <timestamp>_<sessionId>.jsonl; its mtime is what the orphan sweep reads.
		const seed = (sessionId, ageDays) => {
			const file = path.join(root, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
			fs.writeFileSync(file, `${JSON.stringify({ type: "session", id: sessionId })}\n`);
			const when = new Date(now - ageDays * DAY);
			fs.utimesSync(file, when, when);
			return file;
		};
		const record = (sessionId, ageDays) => ({ sessionId, target: "agent:devops", description: "d", cwd: work, parentSessionId: PARENT, createdAt: now - ageDays * DAY });
		const stale = RETENTION_DAYS + 1;
		// Both indexed files are as old as the stale entry: only the entry's age decides, not the file's mtime.
		const oldFile = seed("task-old", stale);
		const freshFile = seed("task-fresh", stale);
		const orphanOld = seed("task-orphan-old", stale);
		const orphanFresh = seed("task-orphan-fresh", 1);
		fs.writeFileSync(path.join(root, "index.json"), JSON.stringify({ "t1@1a2b3c4d": record("task-old", stale), "t2@1a2b3c4d": record("task-fresh", 1) }));

		await instance(PARENT, work);

		assert.deepEqual(Object.keys(readIndexAt(root)), ["t2@1a2b3c4d"], "only the fresh entry is left in the index");
		assert.ok(!fs.existsSync(oldFile), "the session file of the stale entry is deleted");
		assert.ok(fs.existsSync(freshFile), "the session file of the fresh entry stays, even though the file itself is old");
		assert.ok(!fs.existsSync(orphanOld), "an orphaned session file older than the retention is deleted");
		assert.ok(fs.existsSync(orphanFresh), "a fresh orphaned session file stays");
	});
});

const readIndexAt = (root) => JSON.parse(fs.readFileSync(path.join(root, "index.json"), "utf8"));

test("resume: a missing session file is an error and drops the index entry", async () => {
	fs.mkdirSync(sessionRoot, { recursive: true });
	const gone = `task-${Date.now()}-gone`;
	const indexFile = path.join(sessionRoot, "index.json");
	const index = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, "utf8")) : {};
	index[`t77@1a2b3c4d`] = { sessionId: gone, target: "agent:devops", description: "old", cwd: work, parentSessionId: PARENT, createdAt: Date.now() };
	fs.writeFileSync(indexFile, JSON.stringify(index, null, 2));
	const t = await instance(PARENT, work);
	await assert.rejects(
		t.run({ description: "continue", prompt: "go on", subagent_type: "devops", resume: "t77" }),
		(e) => {
			assert.match(e.message, /session file is gone/);
			return true;
		},
	);
	assert.ok(!readsIndex()["t77@1a2b3c4d"], "the unusable entry is removed from the index");
});

test("resume: a task that is still running must be continued with task_send", async () => {
	// Its own parent slot: the bare id must name this instance's task, not an older t1 of the shared index.
	const t = await instance("b2b2b2b2-0000-4000-8000-000000000000", work);
	const first = await t.run(item({ prompt: "SLEEP:3000 ship it" }));
	const id = /- (t\d+)/.exec(first.content[0].text)[1];
	await assert.rejects(
		t.run({ description: "continue", prompt: "go on", subagent_type: "devops", resume: id }),
		(e) => {
			assert.match(e.message, /still running/);
			assert.ok(e.message.includes(`task_send(${id}`), `the error points at task_send: ${e.message}`);
			return true;
		},
	);
	await until(() => notification(t.sent, id), 15000, "completion so the child is closed");
});

// ---- 5. opt-out ----------------------------------------------------------------------------

test("XIEGENT_TASK_RESUME=off: children keep --no-session and resume is rejected", async () => {
	process.env.XIEGENT_TASK_RESUME = "off";
	try {
		const t = await instance(PARENT, work);
		const first = await t.run(item());
		const id = /- (t\d+)/.exec(first.content[0].text)[1];
		await until(() => notification(t.sent, id), 15000, "completion");
		const spawn = spawns().filter((l) => l.spawn).at(-1);
		assert.ok(spawn.args.includes("--no-session"), `resume off keeps --no-session: ${spawn.args.join(" ")}`);
		assert.ok(!spawn.args.includes("--session-dir"), "resume off writes no session");
		assert.ok(!notification(t.sent, id).includes("resume:"), "no resume key is offered when resume is off");
		await assert.rejects(
			t.run({ description: "continue", prompt: "go on", subagent_type: "devops", resume: id }),
			(e) => {
				assert.match(e.message, /Resume is off/);
				return true;
			},
		);
	} finally {
		delete process.env.XIEGENT_TASK_RESUME;
	}
});

// ---- 6. sameCwd & case-sensitive cwd-tampering protection ----------------------------------

test("sameCwd: checks dev+ino when stat succeeds with non-zero ino, else exact realpath/resolve (case-insensitive only on win32)", async () => {
	const { sameCwd } = await import(href);

	// Case-sensitive APFS on darwin: different ino for /Volumes/CS/Work vs /Volumes/CS/work -> false
	const csStats = new Map([
		["/Volumes/CS/Work", { dev: 1n, ino: 100n }],
		["/Volumes/CS/work", { dev: 1n, ino: 200n }],
	]);
	assert.equal(
		sameCwd("/Volumes/CS/Work", "/Volumes/CS/work", {
			platform: "darwin",
			stat: (p) => {
				const s = csStats.get(p);
				if (!s) throw new Error("ENOENT");
				return s;
			},
			realpath: (p) => p,
		}),
		false,
	);

	// Same dev+ino with different spelling -> true
	assert.equal(
		sameCwd("/Volumes/CI/Work", "/Volumes/CI/work", {
			platform: "darwin",
			stat: () => ({ dev: 7n, ino: 42n }),
			realpath: (p) => p,
		}),
		true,
	);

	// Different dev with same ino -> false
	assert.equal(
		sameCwd("/Volumes/A/Work", "/Volumes/B/Work", {
			platform: "darwin",
			stat: (p) => ({ dev: p.includes("/A/") ? 1n : 2n, ino: 42n }),
			realpath: (p) => p,
		}),
		false,
	);

	// stat throws for one -> exact-string rule (never lowercases on darwin/linux; case-insensitive only on win32)
	const oneThrows = (p) => {
		if (p === "/A/Work" || p === "C:/A/Work") return { dev: 1n, ino: 55n };
		throw new Error("ENOENT");
	};
	assert.equal(sameCwd("/A/Work", "/A/work", { platform: "darwin", stat: oneThrows, realpath: (p) => p }), false);
	assert.equal(sameCwd("/A/Work", "/A/work", { platform: "linux", stat: oneThrows, realpath: (p) => p }), false);
	assert.equal(sameCwd("C:/A/Work", "c:/a/work", { platform: "win32", stat: oneThrows, realpath: (p) => p }), true);

	// ino === 0n -> falls back to exact-string rule (win32 folds case, darwin/linux do not)
	const zeroIno = () => ({ dev: 1n, ino: 0n });
	assert.equal(sameCwd("/A/Work", "/A/work", { platform: "darwin", stat: zeroIno, realpath: (p) => p }), false);
	assert.equal(sameCwd("C:/A/Work", "c:/a/work", { platform: "win32", stat: zeroIno, realpath: (p) => p }), true);
});

test("resume: tampered disk-index cwd pointing to a distinct real directory is rejected with no second spawn", async () => {
	const P = "41414141-0000-4000-8000-000000000000";
	const dirA = path.join(tmp, "resume-distinct-A");
	const dirB = path.join(tmp, "resume-distinct-B");
	fs.mkdirSync(dirA, { recursive: true });
	fs.mkdirSync(dirB, { recursive: true });
	const t = await instance(P, dirA);
	const first = await t.run(item({ subagent_type: "explore", cwd: dirA, prompt: "look", description: "exp", single_reason: "one directory check for resume test" }));
	const id = /- (t\d+)/.exec(first.content[0].text)[1];
	await until(() => notification(t.sent, id), 15000, "first completion");
	const key = `${id}@41414141`;

	const indexFile = path.join(sessionRoot, "index.json");
	const idx = JSON.parse(fs.readFileSync(indexFile, "utf8"));
	idx[key].cwd = dirB;
	fs.writeFileSync(indexFile, JSON.stringify(idx, null, 2));

	const before = spawnCount();
	await assert.rejects(t.run({ description: "continue", prompt: "go", resume: key, single_reason: "continuing one seeded conversation" }), /The record was changed/);
	await assert.rejects(t.run({ description: "continue", prompt: "go", cwd: dirB, resume: key, single_reason: "continuing one seeded conversation" }), /The record was changed/);
	assert.equal(spawnCount(), before, "rejected resume must not spawn");
});

test("resume: recorded cwd and case-swapped spelling of the same real directory is accepted on case-insensitive filesystem", async (t) => {
	const upper = path.join(tmp, "ResumeCaseDir");
	const swapped = path.join(tmp, "resumecasedir");
	fs.mkdirSync(upper, { recursive: true });
	let sameInode = false;
	try {
		const sa = fs.statSync(upper, { bigint: true });
		const sb = fs.statSync(swapped, { bigint: true });
		sameInode = sa.ino !== 0n && sa.dev === sb.dev && sa.ino === sb.ino;
	} catch {
		sameInode = false;
	}
	if (!sameInode) {
		t.skip("filesystem is case-sensitive: case-swapped path does not resolve to the same directory");
		return;
	}

	const P = "42424242-0000-4000-8000-000000000000";
	const inst = await instance(P, upper);
	const first = await inst.run(item({ subagent_type: "explore", cwd: upper, prompt: "look", description: "exp", single_reason: "one directory check for resume test" }));
	const id = /- (t\d+)/.exec(first.content[0].text)[1];
	await until(() => notification(inst.sent, id), 15000, "first completion");
	const key = `${id}@42424242`;

	const res = await inst.run({ description: "continue", prompt: "go", cwd: swapped, resume: key, single_reason: "continuing one seeded conversation" });
	const rid = /- (t\d+)/.exec(res.content[0].text)[1];
	await until(() => notification(inst.sent, rid), 15000, "resumed completion");
	const spawn = spawns().filter((l) => l.spawn).at(-1);
	const stSpawn = fs.statSync(spawn.cwd, { bigint: true });
	const stUpper = fs.statSync(upper, { bigint: true });
	assert.equal(stSpawn.dev, stUpper.dev);
	assert.equal(stSpawn.ino, stUpper.ino);
});

test("resume: simulated case-sensitive Darwin rejects tampered disk-index cwd differing only in letter case with no second spawn", async () => {
	const P = "43434343-0000-4000-8000-000000000000";
	const csRoot = path.join(tmp, "DarwinCS");
	const workUpper = path.join(csRoot, "Work");
	const workLower = path.join(csRoot, "work");
	fs.mkdirSync(workUpper, { recursive: true });
	const realUpper = fs.realpathSync.native(workUpper);
	const realLower = path.join(path.dirname(realUpper), "work");

	const t = await instance(P, workUpper);
	const first = await t.run(item({ subagent_type: "explore", cwd: workUpper, prompt: "look", description: "exp", single_reason: "one directory check for darwin cs resume test" }));
	const id = /- (t\d+)/.exec(first.content[0].text)[1];
	await until(() => notification(t.sent, id), 15000, "first completion");
	const key = `${id}@43434343`;

	const indexFile = path.join(sessionRoot, "index.json");
	const idx = JSON.parse(fs.readFileSync(indexFile, "utf8"));
	idx[key].cwd = workLower;
	fs.writeFileSync(indexFile, JSON.stringify(idx, null, 2));

	const matchesUpper = (p) => {
		if (typeof p !== "string") return false;
		const resolved = path.resolve(p);
		return resolved === workUpper || resolved === realUpper;
	};
	const matchesLower = (p) => {
		if (typeof p !== "string") return false;
		const resolved = path.resolve(p);
		return resolved === workLower || resolved === realLower;
	};

	const origPlatformDesc = Object.getOwnPropertyDescriptor(process, "platform");
	const origRealpathNative = fs.realpathSync.native;
	const origStatSync = fs.statSync;
	const statMock = mock.method(fs, "statSync", function (p, opts) {
		if (matchesUpper(p)) return opts?.bigint ? { dev: 1n, ino: 1001n } : { dev: 1, ino: 1001 };
		if (matchesLower(p)) return opts?.bigint ? { dev: 1n, ino: 2002n } : { dev: 1, ino: 2002 };
		return origStatSync.apply(this, arguments);
	});
	fs.realpathSync.native = (p) => {
		if (matchesUpper(p)) return realUpper;
		if (matchesLower(p)) return realLower;
		return origRealpathNative(p);
	};
	Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
	module.syncBuiltinESMExports();

	const before = spawnCount();
	try {
		await assert.rejects(
			t.run({ description: "continue", prompt: "go", resume: key, single_reason: "continuing one seeded conversation" }),
			/The record was changed/,
		);
		assert.equal(spawnCount(), before, "rejected resume under simulated case-sensitive darwin must not spawn");
	} finally {
		fs.realpathSync.native = origRealpathNative;
		statMock.mock.restore();
		if (origPlatformDesc) Object.defineProperty(process, "platform", origPlatformDesc);
		module.syncBuiltinESMExports();
	}
});

test("lease-release: a resume that fails validation after the lease barrier does not lease the worktree forever", async () => {
	const root = path.join(tmp, "lease-repo");
	fs.mkdirSync(root, { recursive: true });
	const g = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	g("config", "commit.gpgsign", "false");
	fs.writeFileSync(path.join(root, "readme.txt"), "base\n");
	g("add", "-A");
	g("commit", "-q", "-m", "base");
	const wt = path.join(tmp, "lease-wt");
	g("worktree", "add", "-q", "-b", "feat/resume-lease", wt, "HEAD");
	const wtReal = fs.realpathSync.native(wt);
	const rootReal = fs.realpathSync.native(root);
	const leasePaths = () => {
		const dir = path.join(rootReal, ".git", "xiegent-leases");
		if (!fs.existsSync(dir)) return [];
		return fs.readdirSync(dir).filter((n) => n.endsWith(".json")).flatMap((n) => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")).paths ?? []; } catch { return []; } });
	};
	const leasedWt = () => leasePaths().some((x) => fs.realpathSync.native(x) === wtReal);
	const st = getGitLifecycleState();
	const savedLeasedCwd = st.leasedCwd;
	st.leasedCwd = rootReal;
	try {
		const t = await instance("1ea5e000-0000-4000-8000-000000000000", rootReal);
		const res = await t.run(item({ cwd: wt }));
		const id = /^Started 1 background task\(s\):\n- (t\d+)/.exec(res.content[0].text)?.[1];
		assert.ok(id, res.content[0].text);
		await until(() => notification(t.sent, id), 15000, "completion notification");
		// The barrier succeeds (W exists), then the empty prompt rejects the call:
		// nothing starts, and the pending barrier entries must be released, not leaked.
		const before = spawnCount();
		await assert.rejects(t.run(item({ prompt: "", cwd: wt, resume: id })), /prompt/i);
		assert.equal(spawnCount(), before, "nothing was spawned for the rejected resume");
		await until(() => !leasedWt(), 5000, "the failed resume's lease entries are released");
		assert.equal(st.taskProvider.snapshot().paths.some((p) => fs.realpathSync.native(p) === wtReal), false, "the snapshot no longer protects W");
	} finally {
		st.leasedCwd = savedLeasedCwd;
	}
});
