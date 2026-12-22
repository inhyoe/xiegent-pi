// Backend/frontend items always carry the tdd skill as a required read, even when the lead never named it
// (extensions/xiegent-task/index.ts: the mustReadEnv call in the task tool's execute path). The path goes
// through mustReadEnv's param list, so its dedup and existing-files-only rules apply; the child gets the skill
// once, as text in its message or as a read. The prompt gains a <skills> block saying the seams the brief names
// are the agreed ones. Other roles and category items get neither. Driven through the real extension factory
// with stub pi packages and a fake child (the harness from tests/task-mustread-scope.test.mjs): what is asserted
// is the PI_TASK_MUST_READ / PI_TASK_MUST_REPORT environment and the prompt the spawned child actually received.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // thinking routing is not under test here
process.env.XIEGENT_AUTO_REVIEW = "off"; // no paired reviewer spawns in the git-repo case
process.env.XIEGENT_BRIEF_GUARD ??= "off"; // brief guard is not under test here (hermetic-env.mjs sets it too)
tmpHome("xg-tdd-mustread-home-"); // the extension's session store resolves ~ through os.homedir()

const tmp = tmpDir("xg-tdd-mustread-");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
// xiegentSkillsDir() of the copied extension resolves to <tmp>/skills, so the tdd skill lives there.
const tddFile = path.join(tmp, "skills", "tdd", "SKILL.md");
fs.mkdirSync(path.dirname(tddFile), { recursive: true });
fs.writeFileSync(tddFile, "# tdd\n");
const tddSlash = tddFile.split("\\").join("/");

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
	JSON.stringify({ agents: { reviewer: { model: "p/m" } }, categories: { general: { description: "general work", model: "p/m" } }, retries: 0 }),
);
// Fake child: on the first stdin prompt command, records the must-read / must-report environment and the
// prompt it was given, then answers and exits.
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
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	[
		'import fs from "node:fs";',
		'let buf = "";',
		'process.stdin.setEncoding("utf8");',
		'process.stdin.on("data", (d) => {',
		"\tbuf += d;",
		"\tlet i;",
		'\twhile ((i = buf.indexOf("\\n")) !== -1) {',
		"\t\tconst line = buf.slice(0, i);",
		"\t\tbuf = buf.slice(i + 1);",
		"\t\tif (!line.trim()) continue;",
		"\t\tlet cmd;",
		"\t\ttry { cmd = JSON.parse(line); } catch { continue; }",
		'\t\tif (cmd.type !== "prompt") continue;',
		'\t\tfs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ cwd: process.cwd(), mustRead: process.env.PI_TASK_MUST_READ ?? null, mustReport: process.env.PI_TASK_MUST_REPORT ?? null, prompt: String(cmd.message ?? "") }) + "\\n");',
		'\t\tconst message = { role: "assistant", content: [{ type: "text", text: "Done: change\\nVerified: checked it" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'\t\tfs.writeSync(1, JSON.stringify({ type: "message_end", message }) + "\\n");',
		'\t\tfs.writeSync(1, JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"\t\tprocess.exit(0);",
		"\t}",
		"});",
		'process.stdin.on("end", () => process.exit(0));',
		"",
	].join("\n"),
);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]
delete globalThis[Symbol.for("xiegent.task.handoff")];
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

/** One extension instance; headless ctx with cwd tmp. */
async function instance() {
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	factory({
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async () => {},
	});
	const ctx = {
		hasUI: false,
		mode: "print",
		ui: undefined,
		cwd: tmp,
		modelRegistry: { findOfType: () => undefined, classify: async () => ({ answers: {}, stopReason: "stop" }) },
	};
	return { run: (params) => tools.task.execute("call", params, undefined, undefined, ctx), ctx };
}

function workDir(name) {
	const d = path.join(tmp, name);
	fs.mkdirSync(d, { recursive: true });
	return d;
}

/** Runs one single task and returns the one spawn record it produced. */
async function runOne(t, item) {
	const before = spawns().length;
	const res = await t.run({ description: "work", prompt: "change the code", single_reason: "one small change; nothing to split", ...item });
	assert.equal(res.details.children[0].status, "completed", JSON.stringify(res.content));
	const fresh = spawns().slice(before);
	assert.equal(fresh.length, 1, `exactly one child must have spawned: ${JSON.stringify(fresh)}`);
	return fresh[0];
}

const list = (raw) => JSON.parse(raw ?? "[]");
/** Path comparison key: realpath'd, slash-normalized, case-folded where the filesystem is. */
const norm = (p) => {
	let r;
	try {
		r = fs.realpathSync.native(p);
	} catch {
		r = path.resolve(p);
	}
	r = r.split("\\").join("/");
	return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
};
/** The bodies of the files whose text was put into the child's message. */
const inlined = (spawn) => [...spawn.prompt.matchAll(/<<<XG-FILE-([0-9a-f]+) name="[^"]*" sha256=[0-9a-f]{12}>>>\n([\s\S]*?)\n<<<XG-END-\1>>>/g)].map((m) => m[2]);
/** How often the tdd skill reaches the child: as a required read, or as text in its message. */
const tddCount = (spawn) => list(spawn.mustRead).filter((f) => norm(f) === norm(tddFile)).length + inlined(spawn).filter((b) => b === "# tdd\n").length;
const SKILLS_BLOCK = `<skills>\nThe tdd skill is attached (${tddSlash}): read it before writing tests. The seams the brief names are the agreed ones; do not ask the lead or the user to confirm seams.\nYour final report names each attached skill (tdd) with one rule you applied and where, or why it did not apply.\n</skills>`;

// (1) A backend/frontend item with no mustRead of its own still gets the tdd skill, once, plus the block.
test("backend and frontend items without mustRead get the tdd skill and the <skills> block", async () => {
	const t = await instance();
	for (const role of ["backend", "frontend"]) {
		const s = await runOne(t, { subagent_type: role, cwd: workDir(`impl-${role}`) });
		assert.equal(tddCount(s), 1, `${role} must require the tdd skill exactly once: ${s.mustRead}`);
		assert.ok(list(s.mustReport).includes("tdd"), `${role} must report the tdd skill: ${s.mustReport}`);
		assert.ok(s.prompt.includes(SKILLS_BLOCK), `${role} prompt must carry the skills block: ${s.prompt}`);
		assert.match(s.prompt, /<\/skills>\n\nRun started [^\n]*\.$/, `only the clock line follows the skills block of ${role}`);
	}
});

// (2) The lead naming the same tdd file, in mustRead or in the prompt, still yields a single entry.
test("the tdd skill named by the lead is not duplicated", async () => {
	const t = await instance();
	const byParam = await runOne(t, { subagent_type: "backend", cwd: workDir("dup-param"), mustRead: [tddFile] });
	assert.equal(tddCount(byParam), 1, `mustRead param plus auto-attach must dedup: ${byParam.mustRead}`);
	assert.ok(byParam.prompt.includes(SKILLS_BLOCK), byParam.prompt);
	const byPrompt = await runOne(t, { subagent_type: "backend", cwd: workDir("dup-prompt"), prompt: `read ${tddSlash} first, then change the code` });
	assert.equal(tddCount(byPrompt), 1, `prompt mention plus auto-attach must dedup: ${byPrompt.mustRead}`);
	assert.ok(byPrompt.prompt.includes(SKILLS_BLOCK), byPrompt.prompt);
});

// (3) Other roles and category items get neither the required read nor the block.
test("explore, devops and category items get no tdd skill and no <skills> block", async () => {
	const t = await instance();
	const cases = [
		{ subagent_type: "explore", cwd: workDir("other-explore") },
		{ subagent_type: "devops", cwd: workDir("other-devops") },
		{ category: "general", cwd: workDir("other-category") },
	];
	for (const item of cases) {
		const s = await runOne(t, item);
		const who = item.subagent_type ?? `category:${item.category}`;
		assert.equal(tddCount(s), 0, `${who} must not require the tdd skill: ${s.mustRead}`);
		assert.equal(list(s.mustReport).includes("tdd"), false, `${who} must not report tdd: ${s.mustReport}`);
		assert.equal(s.prompt.includes("<skills>"), false, `${who} prompt must have no skills block: ${s.prompt}`);
	}
});

// (4) Where the tdd file does not exist, a backend item runs unchanged: no entry, no block, no error.
test("a missing tdd skill file adds nothing and does not fail the task", async () => {
	const hidden = `${tddFile}.hidden`;
	fs.renameSync(tddFile, hidden);
	try {
		const t = await instance();
		const s = await runOne(t, { subagent_type: "backend", cwd: workDir("missing-tdd") });
		assert.equal(tddCount(s), 0, `no tdd entry when the file is absent: ${s.mustRead}`);
		assert.equal(list(s.mustReport).includes("tdd"), false, s.mustReport);
		assert.equal(s.prompt.includes("<skills>"), false, `no skills block when the file is absent: ${s.prompt}`);
	} finally {
		fs.renameSync(hidden, tddFile);
	}
});

// (5) A worktree item gets the skill too (its absolute path needs no remap into the worktree).
test("a worktree backend item gets the tdd skill and the <skills> block", async () => {
	const repo = workDir("wt-repo");
	const g = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
	fs.writeFileSync(path.join(repo, "readme.txt"), "base\n");
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	g("config", "commit.gpgsign", "false");
	g("add", "-A");
	g("commit", "-q", "-m", "base");
	const t = await instance();
	const s = await runOne(t, { subagent_type: "backend", cwd: repo, worktree: true });
	assert.notEqual(norm(s.cwd), norm(repo), `the child must run in its worktree, not the repo: ${s.cwd}`);
	assert.equal(tddCount(s), 1, `the worktree child must require the tdd skill: ${s.mustRead}`);
	assert.ok(list(s.mustReport).includes("tdd"), s.mustReport);
	assert.ok(s.prompt.includes(SKILLS_BLOCK), s.prompt);
});
