// Role skills table (config/xiegent-task.json `roleSkills`; extensions/xiegent-task/index.ts: roleSkillNames and the
// mustReadEnv call in the task tool's execute path). A role's always-on skill and its path-conditional skills join the
// child's required reads and show up in the <skills> block; a resume, a category item, a missing or broken table and a
// missing skill file add nothing beyond the hard-wired tdd. Driven through the real extension factory with stub pi
// packages and a fake child (the harness from tests/task-tdd-mustread.test.mjs): what is asserted is the
// PI_TASK_MUST_READ / PI_TASK_MUST_REPORT environment and the prompt the spawned child actually received.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // thinking routing is not under test here
process.env.XIEGENT_AUTO_REVIEW = "off"; // no paired reviewer spawns
process.env.XIEGENT_BRIEF_GUARD ??= "off"; // brief guard is not under test here (hermetic-env.mjs sets it too)
tmpHome("xg-role-skills-home-"); // the extension's session store resolves ~ through os.homedir()

const tmp = tmpDir("xg-role-skills-");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
// xiegentSkillsDir() of the copied extension resolves to <tmp>/skills; the table is read from <tmp>/config.
const SKILLS = ["tdd", "diagnosing-bugs", "source-driven-development", "writing-for-agents", "guard-runtime-input-review"];
const skillFile = (name) => path.join(tmp, "skills", name, "SKILL.md");
for (const name of SKILLS) {
	fs.mkdirSync(path.dirname(skillFile(name)), { recursive: true });
	fs.writeFileSync(skillFile(name), `# ${name}\n`);
}
const tablePath = path.join(tmp, "config", "xiegent-task.json");
fs.mkdirSync(path.dirname(tablePath), { recursive: true });
const SHIPPED = JSON.parse(fs.readFileSync(new URL("../config/xiegent-task.json", import.meta.url), "utf8")).roleSkills;
const setTable = (raw) => fs.writeFileSync(tablePath, typeof raw === "string" ? raw : JSON.stringify({ roleSkills: raw }));
setTable(SHIPPED);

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
		'import path from "node:path";',
		'const arg = (f) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : undefined; };',
		'const sdir = arg("--session-dir"), sid = arg("--session-id");',
		'if (sdir && sid) { fs.mkdirSync(sdir, { recursive: true }); const sf = path.join(sdir, "2026-12-05_" + sid + ".jsonl"); if (!fs.existsSync(sf)) fs.writeFileSync(sf, JSON.stringify({ type: "session", id: sid }) + "\\n"); }',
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
	factory(
		{
			on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
			registerTool: (t) => (tools[t.name] = t),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: async () => {},
		},
		{ sessionRoot: tmpDir("xg-role-skills-sess-") },
	);
	const ctx = {
		hasUI: false,
		mode: "print",
		ui: undefined,
		cwd: tmp,
		modelRegistry: { findOfType: () => undefined, classify: async () => ({ answers: {}, stopReason: "stop" }) },
		sessionManager: { getSessionId: () => `parent-${copies}` },
	};
	return { run: (params) => tools.task.execute("call", params, undefined, undefined, ctx), ctx };
}

let dirs = 0;
const workDir = () => {
	const d = path.join(tmp, `work-${++dirs}`);
	fs.mkdirSync(d, { recursive: true });
	return d;
}

/** Runs one single task and returns the one spawn record it produced. */
async function runOne(t, item) {
	const before = spawns().length;
	const res = await t.run({ description: "work", prompt: "look at the code", single_reason: "one small change; nothing to split", cwd: workDir(), ...item });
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
/** How often a skill file reaches the child: as a required read, or as text in its message (each fixture holds `# <name>`). */
const countOf = (spawn, name) => list(spawn.mustRead).filter((f) => norm(f) === norm(skillFile(name))).length + inlined(spawn).filter((b) => b === `# ${name}\n`).length;
/** Skill names (leaf folder) the child was given, in order. */
const attached = (spawn) => SKILLS.filter((n) => countOf(spawn, n) > 0);
const slash = (name) => skillFile(name).split("\\").join("/");
const TDD_LINE = `The tdd skill is attached (${slash("tdd")}): read it before writing tests. The seams the brief names are the agreed ones; do not ask the lead or the user to confirm seams.`;
const lineOf = (name) => `The ${name} skill is attached (${slash(name)}).`;
const reportLine = (...names) => `Your final report names each attached skill (${names.join(", ")}) with one rule you applied and where, or why it did not apply.`;

test("debugger and librarian always carry their one skill, as a required read and a <skills> line", async () => {
	const t = await instance();
	for (const [role, name] of [["debugger", "diagnosing-bugs"], ["librarian", "source-driven-development"]]) {
		const s = await runOne(t, { subagent_type: role });
		assert.deepEqual(attached(s), [name], `${role} must require exactly ${name}: ${s.mustRead}`);
		assert.ok(list(s.mustReport).includes(name), `${role} must report ${name}: ${s.mustReport}`);
		assert.ok(s.prompt.includes(`<skills>\n${lineOf(name)}\n${reportLine(name)}\n</skills>`), `${role} prompt must carry the skills line: ${s.prompt}`);
		assert.match(s.prompt, /<\/skills>\n\nRun started [^\n]*\.$/, "only the clock line follows the skills block");
	}
});

test("backend keeps its tdd block unchanged and gets nothing else from the table", async () => {
	const t = await instance();
	const s = await runOne(t, { subagent_type: "backend" });
	assert.deepEqual(attached(s), ["tdd"], s.mustRead);
	assert.ok(s.prompt.includes(`<skills>\n${TDD_LINE}\n${reportLine("tdd")}\n</skills>`), s.prompt);
});

test("writing-for-agents joins a reviewer or planner only when a handled path is skills/, agents/, AGENTS.md or CLAUDE.md", async () => {
	const t = await instance();
	for (const role of ["reviewer", "planner"]) {
		for (const files of [["skills/tdd/tests.md"], ["extensions/xiegent-task/agents/debugger.md"], ["docs/AGENTS.md"], ["CLAUDE.md"]]) {
			const s = await runOne(t, { subagent_type: role, files });
			assert.deepEqual(attached(s), ["writing-for-agents"], `${role} with ${files}: ${s.mustRead}`);
			assert.ok(s.prompt.includes(lineOf("writing-for-agents")), s.prompt);
		}
		const plain = await runOne(t, { subagent_type: role, files: ["src/app.ts"] });
		assert.deepEqual(attached(plain), [], `${role} on src/app.ts must get no skill: ${plain.mustRead}`);
		assert.equal(plain.prompt.includes("<skills>"), false, plain.prompt);
	}
});

test("a path fragment inside a longer word, or in another case or slash style, is judged by whole-name match", async () => {
	const t = await instance();
	const miss = await runOne(t, { subagent_type: "reviewer", files: ["src/subagents/run.ts", "docs/my-agents/x.md", "myAGENTS.md", "docs/xCLAUDE.md"] });
	assert.deepEqual(attached(miss), [], `subagents/, my-agents/, myAGENTS.md and xCLAUDE.md are other words: ${miss.mustRead}`);
	const lookalike = await runOne(t, { subagent_type: "reviewer", files: ["docs/AGENTS.md.bak", "docs/CLAUDE.mdx", "pkg+skills/x.md", "구agents/x.md"] });
	assert.deepEqual(attached(lookalike), [], `lookalike path components are not a match: ${lookalike.mustRead}`);
	const byText = await runOne(t, { subagent_type: "planner", prompt: "review docs/AGENTS.md.bak and docs/CLAUDE.mdx" });
	assert.deepEqual(attached(byText), [], byText.mustRead);
	const backslash = await runOne(t, { subagent_type: "reviewer", files: ["pkg\\Agents\\debugger.md"] });
	assert.deepEqual(attached(backslash), ["writing-for-agents"], "backslashes and case must not hide agents/");
	const upper = await runOne(t, { subagent_type: "planner", files: ["claude.md"] });
	assert.deepEqual(attached(upper), ["writing-for-agents"], "lowercase claude.md must still match CLAUDE.md");
});

test("the lead's own text and mustRead count as handled paths", async () => {
	const t = await instance();
	const byText = await runOne(t, { subagent_type: "planner", prompt: "revise the wording in skills/clarify/SKILL.md" });
	assert.deepEqual(attached(byText), ["writing-for-agents"], byText.mustRead);
	const filenameInText = await runOne(t, { subagent_type: "reviewer", prompt: "docs/AGENTS.md를 검토하세요." });
	assert.deepEqual(attached(filenameInText), ["writing-for-agents"], filenameInText.mustRead);
	const dir = workDir();
	fs.mkdirSync(path.join(dir, "agents"));
	fs.writeFileSync(path.join(dir, "agents", "note.md"), "# note\n");
	const byRead = await runOne(t, { subagent_type: "reviewer", cwd: dir, mustRead: ["agents/note.md"] });
	assert.equal(countOf(byRead, "writing-for-agents"), 1, byRead.mustRead);
});

test("guard-runtime-input-review joins reviewer and security-reviewer only for extensions/xiegent-guard/", async () => {
	const t = await instance();
	for (const role of ["reviewer", "security-reviewer"]) {
		const hit = await runOne(t, { subagent_type: role, files: ["extensions\\xiegent-guard\\index.ts"] });
		assert.deepEqual(attached(hit), ["guard-runtime-input-review"], `${role}: ${hit.mustRead}`);
		const miss = await runOne(t, { subagent_type: role, files: ["extensions/xiegent-guards/index.ts", "x/extensions/xiegent-guard-old/a.ts"] });
		assert.deepEqual(attached(miss), [], `${role} must not match a longer folder name: ${miss.mustRead}`);
	}
	const other = await runOne(t, { subagent_type: "debugger", files: ["extensions/xiegent-guard/index.ts"] });
	assert.deepEqual(attached(other), ["diagnosing-bugs"], "a role without that table entry gets only its own skill");
});

test("a skill the lead already named is required once", async () => {
	const t = await instance();
	const s = await runOne(t, { subagent_type: "debugger", mustRead: [skillFile("diagnosing-bugs")], prompt: `read ${slash("diagnosing-bugs")} then look` });
	assert.equal(countOf(s, "diagnosing-bugs"), 1, s.mustRead);
	assert.equal(s.prompt.split(lineOf("diagnosing-bugs")).length, 2, "one skills line only");
	const variant = skillFile("diagnosing-bugs").replace("diagnosing-bugs", "Diagnosing-Bugs");
	if (fs.existsSync(variant)) { // same file on a case-insensitive filesystem
		const differentCase = await runOne(t, { subagent_type: "debugger", mustRead: [variant] });
		assert.equal(countOf(differentCase, "diagnosing-bugs"), 1, differentCase.mustRead);
		assert.ok(differentCase.prompt.includes(lineOf("diagnosing-bugs")), differentCase.prompt);
	}
});

test("category items, other roles and resumes get no table skill", async () => {
	const t = await instance();
	for (const item of [{ category: "general" }, { subagent_type: "explore" }, { subagent_type: "devops", files: ["skills/x/tests.md"] }]) {
		const s = await runOne(t, item);
		assert.deepEqual(attached(s), [], `${JSON.stringify(item)}: ${s.mustRead}`);
		assert.equal(s.prompt.includes("<skills>"), false, s.prompt);
	}
	const before = spawns().length;
	const cwd = workDir();
	const firstRes = await t.run({ description: "diagnose", prompt: "look at the code", subagent_type: "debugger", cwd, single_reason: "one small change; nothing to split" });
	const first = spawns().slice(before);
	assert.deepEqual(attached(first[0]), ["diagnosing-bugs"], "the first run of the session carries its skill");
	const key = firstRes.details.children[0].resumeKey;
	assert.ok(key, `the first run must record a resumable session: ${JSON.stringify(firstRes.details.children[0])}`);
	const again = await runOne(t, { subagent_type: "debugger", cwd, resume: key, prompt: "continue the diagnosis" });
	assert.equal(again.prompt.includes("<skills>"), false, `a resume must not get a skills block: ${again.prompt}`);
	assert.deepEqual(attached(again), [], again.mustRead);
});

test("a resume does not get the text of a required read its session already had; a new one is sent", async () => {
	const t = await instance();
	const cwd = workDir();
	const note = path.join(cwd, "NOTE.md");
	const added = path.join(cwd, "ADDED.md");
	fs.writeFileSync(note, "# note text\n");
	fs.writeFileSync(added, "# added text\n");
	const before = spawns().length;
	const firstRes = await t.run({ description: "fix", prompt: "look at the code", subagent_type: "backend", cwd, mustRead: [note], single_reason: "one small change; nothing to split" });
	assert.ok(inlined(spawns().slice(before)[0]).includes("# note text\n"), "the first run gets the text");
	const key = firstRes.details.children[0].resumeKey;
	assert.ok(key, JSON.stringify(firstRes.details.children[0]));
	const again = await runOne(t, { subagent_type: "backend", cwd, resume: key, prompt: "continue", mustRead: [note, added] });
	assert.deepEqual(inlined(again), ["# added text\n"], again.prompt);
	assert.deepEqual(list(again.mustRead).map(norm), [norm(note)]);
});

test("a missing table, broken JSON or malformed entries leave only the hard-wired tdd", async () => {
	const t = await instance();
	const broken = [
		fs.rmSync.bind(null, tablePath),
		() => setTable("{ not json"),
		() => setTable(JSON.stringify({ roleSkills: "debugger" })),
		() => setTable([null, 7, { role: "debugger" }, { skill: "diagnosing-bugs" }, { role: "debugger", skill: "../tdd" }, { role: "debugger", skill: "diagnosing-bugs", when: "skills/" }, { role: "debugger", skill: "diagnosing-bugs", when: [] }, { role: "debugger", skill: "diagnosing-bugs", when: [3] }, { role: "debugger", skill: "diagnosing-bugs", when: null }, { role: "debugger", skill: "diagnosing-bugs", whne: ["agents/"] }]),
	];
	try {
		for (const breakIt of broken) {
			breakIt();
			const d = await runOne(t, { subagent_type: "debugger", files: ["skills/x/tests.md"] });
			assert.deepEqual(attached(d), [], `debugger with a bad table: ${d.mustRead}`);
			assert.equal(d.prompt.includes("<skills>"), false, d.prompt);
			const b = await runOne(t, { subagent_type: "backend" });
			assert.deepEqual(attached(b), ["tdd"], `backend still gets tdd: ${b.mustRead}`);
			assert.ok(b.prompt.includes(`<skills>\n${TDD_LINE}\n${reportLine("tdd")}\n</skills>`), b.prompt);
		}
	} finally {
		setTable(SHIPPED);
	}
});

test("a malformed entry does not hide a valid one, and a missing skill file is skipped silently", async () => {
	setTable([{ role: "debugger", skill: "../x" }, { role: "debugger", skill: "no-such-skill" }, { role: "debugger", skill: "diagnosing-bugs" }]);
	try {
		const t = await instance();
		const s = await runOne(t, { subagent_type: "debugger" });
		assert.deepEqual(attached(s), ["diagnosing-bugs"], s.mustRead);
		assert.equal(s.prompt.includes("no-such-skill"), false, `an absent file must not be named in the block: ${s.prompt}`);
	} finally {
		setTable(SHIPPED);
	}
});
