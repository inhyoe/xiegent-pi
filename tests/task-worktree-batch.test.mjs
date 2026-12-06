// Batch worktree isolation: the call-level `worktree: true` of a `tasks` batch, the spec↔worktree pairing
// through the panel flatten, the task_send path remap, the kept-worktree line of task_cancel, and the
// promise that nothing is deleted automatically (a live child's follow-up still finds its files, and a
// panel sibling's completion removes nothing).
// The real task tool runs through the extension factory (stub pi packages, fake RPC child) in temp git repos.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { SLOW } from "./slow.mjs";
import { pathToFileURL } from "node:url";
import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // thinking routing is not under test here
tmpHome("xg-worktree-batch-home-"); // the extension's session store resolves ~ through os.homedir()

const tmp = tmpDir("xg-worktree-batch-");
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
let configs = 0;
/** A fresh agent dir with its own xiegent-task.json: the extension reads its config once per instance. */
const agentConfig = (extra = {}) => {
	const dir = path.join(tmp, `agent-${++configs}`);
	fs.mkdirSync(dir);
	fs.writeFileSync(path.join(dir, "xiegent-task.json"), JSON.stringify({ retries: 0, ...extra }));
	return dir;
};
const baseAgentDir = agentConfig();
process.env.PI_CODING_AGENT_DIR = baseAgentDir;
process.env.XG_EXT = path.join(tmp, "extensions");

// Fake RPC child: logs where it ran and which files it may edit, then answers every prompt with one
// assistant turn and `agent_settled`. SLEEP:<ms> in a prompt delays the answer, Q:<text> waits for a
// task_send answer through the real mailbox so the cancel test has a live child to stop.
const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	[
		'import fs from "node:fs";',
		'import path from "node:path";',
		'import { pathToFileURL } from "node:url";',
		"const spawnLog = process.env.XG_SPAWN_LOG;",
		'fs.appendFileSync(spawnLog, JSON.stringify({ cwd: process.cwd(), files: process.env.PI_TASK_FILES ?? null }) + "\\n");',
		"const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
		"function emit(text) {",
		'  const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'  fs.writeSync(1, JSON.stringify({ type: "message_end", message }) + "\\n");',
		'  fs.writeSync(1, JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"}",
		"let prompts = 0;",
		"function handlePrompt(message) {",
		"  prompts += 1;",
		'  if (/SECOND/i.test(message)) {',
		'    // follow-up run: write and read a file in the same cwd (the worktree root)',
		'    try { fs.writeFileSync("second.txt", "follow-up-file\\n"); emit("second:" + fs.readFileSync("second.txt", "utf8").trim()); }',
		'    catch (e) { emit("second-error:" + e.code); }',
		"    return;",
		"  }",
		'  if (prompts > 1) { emit("followup:" + message); return; }',
		'  if (/PERSIST/i.test(message)) {',
		'    emit("first done");',
		"    return;", // stays alive: agent_settled, no exit
		"  }",
		'  const m = /SLEEP:(\\d+)/.exec(message);',
		"  const wait = m ? Number(m[1]) : 0;",
		// No SLEEP and no question: the child answers once and ends (synchronous writes, so nothing is
		// lost on exit). Its cwd inside the worktree stays deletable on Windows only once it is gone.
		'  if (!m && !/Q:/.test(message)) { emit("Done: ran in " + process.cwd()); process.exit(0); }',
		'setTimeout(async () => {',
		'  const q = /Q:([\\s\\S]+)/.exec(message);',
		"  if (q) {",
		"    const mb = await import(pathToFileURL(path.join(process.env.XG_EXT, \"shared\", \"task-mailbox.ts\")).href);",
		"    const dir = process.env.PI_TASK_MAILBOX;",
		"    const id = mb.postQuestion(dir, q[1].trim().slice(0, 200));",
		"    const answer = await mb.waitForAnswer(dir, id, { timeoutMs: 20000, pollMs: 50 });",
		'    emit("answered:" + (answer === undefined ? "<none>" : answer));',
		"    return;",
		"  }",
		'  emit("Done: ran in " + process.cwd());',
		"}, wait);",
		"}",
		'let buf = "";',
		'process.stdin.setEncoding("utf8");',
		'process.stdin.on("data", (d) => {',
		"  buf += d;",
		"  let i = -1;",
		'  while ((i = buf.indexOf("\\n")) !== -1) {',
		"    const line = buf.slice(0, i);",
		"    buf = buf.slice(i + 1);",
		"    let cmd = null;",
		"    try { cmd = JSON.parse(line); } catch { continue; }",
		'    if (cmd.type === "prompt") handlePrompt(String(cmd.message || ""));',
		'    else if (cmd.type === "steer") emit("steered:" + String(cmd.message || ""));',
		"  }",
		"});",
		'process.stdin.on("end", () => process.exit(0));',
	].join("\n"),
);
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]
delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 20000, what = "condition") => {
	for (const end = Date.now() + ms; ; ) {
		if (await cond()) return;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
};

/** One extension instance with a headless ctx (hasUI): the tool starts background children. */
async function instance(ctxCwd, testDeps) {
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
	}, testDeps);
	const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd: ctxCwd, modelRegistry: undefined };
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((fn) => fn(event, ctx)));
	await fire("session_start", { reason: "startup" });
	return {
		tools,
		sent,
		run: (params) => tools.task.execute("call", { single_reason: "one small change in one repo; nothing to split", ...params }, undefined, undefined, ctx),
		stop: () => fire("session_shutdown", { reason: "quit" }),
	};
}

/** The tag at the start of every child notification content. */
const withTag = (sent, id) => sent.filter((m) => typeof m.content === "string" && m.content.includes(`task_id="${id}"`));

/** A git repository with one commit and a subdirectory to work in. */
function repo(name, { subdir = false } = {}) {
	const root = path.join(tmp, name);
	fs.mkdirSync(root, { recursive: true });
	if (subdir) fs.mkdirSync(path.join(root, "sub"), { recursive: true });
	fs.writeFileSync(path.join(root, "readme.txt"), "base\n");
	const g = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	g("config", "commit.gpgsign", "false");
	g("add", "-A");
	g("commit", "-q", "-m", "base");
	return { root, sub: subdir ? path.join(root, "sub") : root, g };
}
/** The worktree for a root, as `worktree: <path>` in the start message. */
const worktreesRoot = (root) => path.join(path.dirname(root), ".xiegent-worktrees", path.basename(root));

test("a batch inherits the call-level worktree flag: each item's child runs inside its own worktree", SLOW, async (t) => {
	const a = repo("batch-a");
	const b = repo("batch-b");
	const inst = await instance(a.root);
	t.after(() => inst.stop());
	const before = spawns().length;
	const res = await inst.run({
		worktree: true,
		tasks: [
			{ description: "first", prompt: "do the first thing", subagent_type: "backend", cwd: b.root, files: [path.join(b.root, "one.txt")], scope: "one.txt only" },
			{ description: "second", prompt: "do the second thing", subagent_type: "backend", cwd: b.root, files: [path.join(b.root, "two.txt")], scope: "two.txt only" },
		],
	});
	const start = res.content[0].text;
	const ids = res.details.background;
	assert.equal(ids.length, 2, start);
	for (const id of ids) assert.match(start, new RegExp(`worktree: .*${id}`), `item ${id} must run in a worktree:\n${start}`);
	// Both items share one call and one cwd: one worktree each, both children inside them.
	await until(() => spawns().length === before + 2, 20000, "both children spawned");
	const spawned = spawns().slice(before);
	const worktrees = ids.map((id) => path.join(worktreesRoot(b.root), id));
	assert.deepEqual(spawned.map((s) => s.cwd).sort(), worktrees.map((w) => path.resolve(w)).sort(), `both children must run inside their worktrees:\n${JSON.stringify(spawned)}`);
	assert.ok(spawned.every((s) => !s.cwd.includes(`batch-b${path.sep}sub`)), "no child ran in the shared tree");
});

test("an item's explicit worktree: false overrides the call-level flag", SLOW, async (t) => {
	const a = repo("override-a");
	const b = repo("override-b");
	const inst = await instance(a.root);
	t.after(() => inst.stop());
	const before = spawns().length;
	const res = await inst.run({
		worktree: true,
		tasks: [
			{ description: "isolated", prompt: "work in isolation", subagent_type: "backend", cwd: b.root, files: [path.join(b.root, "one.txt")], scope: "one.txt only" },
			{ description: "shared", prompt: "work in the shared tree", subagent_type: "backend", cwd: b.root, worktree: false, files: [path.join(b.root, "two.txt")], scope: "two.txt only" },
		],
	});
	const start = res.content[0].text;
	const [isolated, shared] = res.details.background;
	assert.match(start, new RegExp(`worktree: .*${isolated}`), start);
	assert.ok(!new RegExp(`${shared} worktree:`).test(start), `the explicit false item must not get a worktree:\n${start}`);
	await until(() => spawns().length === before + 2, 20000, "both children spawned");
	const spawned = spawns().slice(before);
	assert.equal(spawned.filter((s) => s.cwd === b.root).length, 1, `one child runs in the shared tree: ${JSON.stringify(spawned)}`);
	assert.equal(spawned.filter((s) => s.cwd === path.resolve(path.join(worktreesRoot(b.root), isolated))).length, 1, `one child runs in its worktree: ${JSON.stringify(spawned)}`);
});

test("mid-batch worktree creation failure spawns no child and keeps the worktrees already made, naming them", async (t) => {
	const a = repo("fail-a");
	const outside = path.join(tmp, "fail-not-a-repo");
	fs.mkdirSync(outside, { recursive: true });
	const inst = await instance(a.root);
	t.after(() => inst.stop());
	const before = spawns().length;
	await assert.rejects(
		inst.run({
			worktree: true,
			tasks: [
				{ description: "good", prompt: "run in a worktree", subagent_type: "backend", cwd: a.root },
				{ description: "bad", prompt: "cannot run in a worktree", subagent_type: "backend", cwd: outside },
			],
		}),
		(e) => {
			assert.match(e.message, /worktree: .*not inside a git repository/);
			assert.match(e.message, /NOT started/);
			// Nothing is deleted automatically, so the error names what was already made.
			assert.match(e.message, /the worktree\(s\) already made are kept: /, e.message);
			assert.ok(e.message.includes(path.join(worktreesRoot(a.root), "t1")), e.message);
			return true;
		},
	);
	await sleep(500); // a child spawned anyway would show up in the log well within this
	assert.equal(spawns().length, before, "no child may be spawned when one worktree cannot be made");
	// t1 was reserved for the first item: its worktree and branch stay, since nothing deletes them.
	assert.ok(fs.existsSync(path.join(worktreesRoot(a.root), "t1")), "the created worktree is kept and reported");
	assert.ok(execFileSync("git", ["branch", "--format=%(refname:short)"], { cwd: a.root, stdio: "pipe" }).toString().includes("xiegent/task-t1"), "its branch stays too");
});

test("a follow-up after completion still finds the worktree of the live child", async () => {
	const root = repo("followup");
	const inst = await instance(root.root);
	try {
		// A clean first run: exactly the case the old code deleted the worktree for, while the RPC child
		// was still alive-idle. The follow-up then writes and reads a file in that same worktree.
		const res = await inst.run({ description: "kept for follow-up", prompt: "PERSIST nothing to change", subagent_type: "backend", worktree: true });
		const id = res.details.background[0];
		const wt = path.join(worktreesRoot(root.root), id);
		await until(() => withTag(inst.sent, id).length >= 1, 20000, "first completion");
		assert.ok(fs.existsSync(wt), "the completion did not delete the worktree of a child that is still open");
		assert.ok(withTag(inst.sent, id).some((m) => /task_send\(task_id, message\) continues it/.test(m.content)), "the child really is still open");
		const sent = await inst.tools.task_send.execute("call", { task_id: id, message: "SECOND write and read a file" }, undefined, undefined, {});
		assert.match(sent.content[0].text, /Follow-up started/, sent.content[0].text);
		await until(() => withTag(inst.sent, id).some((m) => /second:/.test(m.content)), 20000, "follow-up completion");
		const followUp = withTag(inst.sent, id).map((m) => m.content).find((c) => c.includes("second:"));
		assert.ok(followUp.includes("second:follow-up-file"), `the follow-up worked in the kept worktree: ${followUp}`);
		assert.ok(fs.existsSync(path.join(wt, "second.txt")), "the follow-up wrote inside the worktree");
		assert.ok(!fs.existsSync(path.join(root.root, "second.txt")), "the shared tree stays untouched");
	} finally {
		await inst.stop();
	}
});

test("a panel item's worktree reaches only its own children, not the other item's child", async () => {
	const root = repo("panel");
	process.env.PI_CODING_AGENT_DIR = agentConfig({ agents: { reviewer: { panel: [{ model: "p/one" }, { model: "p/two" }] } } });
	const inst = await instance(root.root, { autoReview: false });
	try {
		const before = spawns().length;
		const res = await inst.run({
			tasks: [
				{ description: "panel work", prompt: "PASS", subagent_type: "reviewer", worktree: true },
				{ description: "plain work", prompt: "plain job", subagent_type: "backend" },
			],
		});
		const start = res.content[0].text;
		const ids = res.details.background;
		assert.equal(ids.length, 3, `2 panel children + 1 plain child: ${start}`);
		const [first, second, plain] = ids;
		// Both panel children share the one worktree the item's first child is named after; the plain child has none.
		assert.match(start, new RegExp(`- ${plain} `), start);
		const worktreeRows = start.split("\n").filter((l) => l.includes("worktree:"));
		assert.equal(worktreeRows.length, 2, `both panel children name the worktree, the plain child none:\n${start}`);
		assert.ok(worktreeRows[0].includes(first) && worktreeRows[1].includes(second), start);
		const wt = path.resolve(path.join(worktreesRoot(root.root), first));
		await until(() => spawns().length === before + 3, 20000, "all three children spawned");
		const spawned = spawns().slice(before);
		assert.equal(spawned.filter((s) => s.cwd === wt).length, 2, `the two panel children run in the worktree: ${JSON.stringify(spawned)}`);
		assert.equal(spawned.filter((s) => s.cwd === root.root).length, 1, `the other item's child runs in the shared tree: ${JSON.stringify(spawned)}`);
		await until(() => withTag(inst.sent, first).length > 0 && withTag(inst.sent, second).length > 0, 20000, "both panel completions");
		// Both panel children report the worktree they shared (nothing is removed, so no refcount is
		// needed: the one child settling first cannot delete what the sibling still uses).
		const blocks = inst.sent
			.filter((m) => typeof m.content === "string")
			.flatMap((m) => m.content.split(/(?=<task-notification )/))
			.filter((b) => b.startsWith("<task-notification "));
		const blocksOf = (id) => blocks.filter((b) => b.includes(`task_id="${id}"`));
		const plainBlocks = blocksOf(plain);
		assert.equal(plainBlocks.length, 1, `the other item's child has one notification block:\n${blocks.join("\n---\n")}`);
		assert.ok(plainBlocks.every((b) => !b.includes(wt) && !b.includes("worktree:")), `the other item's child never mentions the panel's worktree:\n${plainBlocks.join("\n")}`);
		const panelBlocks = [first, second].flatMap(blocksOf);
		assert.equal(panelBlocks.length, 2, `each panel child has its own notification block:\n${blocks.join("\n---\n")}`);
		const notes = panelBlocks.flatMap((b) => b.split("\n").filter((l) => l.startsWith("worktree: ")));
		assert.equal(notes.length, 2, `each panel child reports the shared worktree, and nothing is removed:\n${panelBlocks.join("\n---\n")}`);
		for (const note of notes) assert.match(note, /branch: xiegent\/task-t\d+ \(/, note);
		assert.ok(fs.existsSync(wt), `the shared worktree stays after both panel children settled:\n${panelBlocks.join("\n---\n")}`);
	} finally {
		process.env.PI_CODING_AGENT_DIR = baseAgentDir;
		await inst.stop();
	}
});

test("a panel sibling's completion removes nothing while the other sibling still uses the worktree", async () => {
	const root = repo("siblings");
	// Two panel children on one item: they share the item's single worktree. One answer is slow (SLEEP),
	// so the fast sibling settles first — the case the old refcount lost across /reload.
	process.env.PI_CODING_AGENT_DIR = agentConfig({ agents: { reviewer: { panel: [{ model: "p/fast" }, { model: "p/slow" }] } } });
	const inst = await instance(root.root);
	try {
		const res = await inst.run({ description: "sibling panel", prompt: "SLEEP:1500 hold on", subagent_type: "reviewer", worktree: true });
		const ids = res.details.background;
		assert.equal(ids.length, 2, res.content[0].text);
		const [first, second] = ids;
		const wt = path.join(worktreesRoot(root.root), first);
		await until(() => withTag(inst.sent, first).length >= 1 || withTag(inst.sent, second).length >= 1, 20000, "one sibling completion");
		// Whichever settled first must not have touched the shared worktree: the other is still running.
		assert.ok(fs.existsSync(wt), "the first sibling's completion removed the worktree the other sibling uses");
		await until(() => withTag(inst.sent, first).length >= 1 && withTag(inst.sent, second).length >= 1, 25000, "both sibling completions");
		assert.ok(fs.existsSync(wt), "the worktree stays after both siblings settled");
	} finally {
		process.env.PI_CODING_AGENT_DIR = baseAgentDir;
		await inst.stop();
	}
});

test("task_send to a worktree task moves the shared tree's paths into its worktree", async () => {
	const root = repo("send", { subdir: true });
	const inst = await instance(root.root, { autoReview: false });
	try {
		const res = await inst.run({ description: "worktree send", prompt: "SLEEP:300 first pass", subagent_type: "backend", worktree: true });
		const id = res.details.background[0];
		const wt = path.join(worktreesRoot(root.root), id);
		await until(() => withTag(inst.sent, id).length === 1, 20000, "first completion (the child stays open)");
		const target = path.join(root.sub, "a.ts");
		const sent = await inst.tools.task_send.execute("call", { task_id: id, message: `now change ${target}` }, undefined, undefined, {});
		assert.match(sent.content[0].text, /Follow-up started/, sent.content[0].text);
		await until(() => withTag(inst.sent, id).some((m) => /followup:/.test(m.content)), 20000, "follow-up completion");
		const followUp = withTag(inst.sent, id).map((m) => m.content).find((c) => c.includes("followup:"));
		assert.ok(followUp.includes(path.join(wt, "sub", "a.ts")), `the follow-up prompt carries the worktree path:\n${followUp}`);
		assert.ok(!followUp.includes(`now change ${target}`), `the shared tree path is gone from the follow-up:\n${followUp}`);
	} finally {
		await inst.stop(); // the child is still open: a failed assertion must not leave it running
	}
});

test("task_cancel reports the worktree a cancelled worktree task keeps", async () => {
	const root = repo("cancel");
	const inst = await instance(root.root);
	const before = spawns().length;
	try {
		const res = await inst.run({ description: "worktree cancel", prompt: "Q:which file first?", subagent_type: "backend", worktree: true });
		const id = res.details.background[0];
		await until(() => spawns().length === before + 1, 20000, "child spawned");
		const wt = path.join(worktreesRoot(root.root), id);
		const cancelled = await inst.tools.task_cancel.execute("call", { task_id: id }, undefined, undefined, {});
		const text = cancelled.content[0].text;
		assert.match(text, new RegExp(`Cancelled: ${id}`), text);
		assert.ok(text.includes(`worktree: ${wt} branch: xiegent/task-${id} (kept)`), `the kept worktree must be named:\n${text}`);
		assert.ok(fs.existsSync(wt), "a cancelled task keeps its worktree");
	} finally {
		await inst.stop(); // the waiting child is still open: a failed assertion must not leave it running
	}
});
