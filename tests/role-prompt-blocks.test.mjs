// Shared rule blocks picked by the role definition's frontmatter `rules` key
// (docs/specs/2026-11-12-child-prompt-scope-design.md R3.1~R3.9).
// The harness follows tests/reviewer-edit-gating.test.mjs: stub pi packages, a copied extension
// tree, and a fake `pi --mode rpc` child that logs the file path after --append-system-prompt and
// copies that file into the temp root, so the test reads the system prompt the child was given.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { READONLY_STATE_KEY, publishReadOnly } from "../extensions/shared/readonly-state.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // no Jev routing: these tests cover the prompt blocks
tmpHome("xg-role-blocks-home-"); // the extension's session store resolves ~ through os.homedir()

const tmp = tmpDir("xg-role-blocks-");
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

// ---- extension roots (one per agent dir, so each root can hold its own role definition files)

let roots = 0;
/** Copies the extension tree; returns the temp root and the module href of its xiegent-task entry. */
function extensionRoot() {
	const root = path.join(tmp, `root-${++roots}`);
	fs.cpSync(new URL("../extensions/", import.meta.url), path.join(root, "extensions"), { recursive: true });
	fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
	fs.cpSync(path.join(tmp, "node_modules"), path.join(root, "node_modules"), { recursive: true });
	return { root, href: pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href };
}
const promptsDir = path.join(tmp, "prompts");
fs.mkdirSync(promptsDir, { recursive: true });

/** One agent dir (getAgentDir()): the config plus optional user-level role files that override by name. */
function agentDir(name, { config, agents } = {}) {
	const dir = path.join(tmp, name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "xiegent-task.json"), JSON.stringify(config ?? { retries: 0 }));
	for (const [role, text] of Object.entries(agents ?? {})) {
		fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
		fs.writeFileSync(path.join(dir, "agents", `${role}.md`), text);
	}
	return dir;
}
/** A minimal role definition. `extraFrontmatter` lines are appended to the frontmatter as given. */
function roleFile({ name, tools = ["read", "grep", "find", "ls"], body, extraFrontmatter = [] }) {
	return ["---", `name: ${name}`, `description: ${name} agent`, `tools: ${tools.join(", ")}`, ...extraFrontmatter, "---", "", body].join("\n");
}

// ---- fake child

const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
process.env.XG_PROMPTS = promptsDir;
const spawns = () =>
	fs.existsSync(spawnLog)
		? fs
				.readFileSync(spawnLog, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l))
		: [];
const spawnRecord = [
	'const argv = process.argv;',
	'const log = (obj) => { try { fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify(obj) + "\\n"); } catch {} };',
	'const file = argv[argv.indexOf("--append-system-prompt") + 1] ?? "";',
	'const prompt = path.join(process.env.XG_PROMPTS, `p-${process.pid}-${Date.now()}.txt`);',
	'try { fs.copyFileSync(file, prompt); } catch {}',
	'log({ event: "spawn", tools: argv[argv.indexOf("--tools") + 1] ?? "", prompt });',
	"",
].join("\n");

// One-shot child: one assistant turn, then agent_settled and exit.
const oneShot = path.join(tmp, "fake-pi-oneshot.mjs");
fs.writeFileSync(
	oneShot,
	[
		'import fs from "node:fs";',
		'import path from "node:path";',
		spawnRecord,
		'const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
	].join("\n"),
);

// ---- RO state (the shared object guardrails publishes, so a reviewer can be built with edit)

const roOn = () => publishReadOnly(true);
const roOff = () => publishReadOnly(false);
const clearRo = () => {
	delete globalThis[READONLY_STATE_KEY];
};

const verdict = { answers: { verdict: { type: "choice", choice: "pass_with_evidence", confidence: 0.9 }, grounded: { type: "bool", probability: 0.9 } }, stopReason: "stop" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 15000, what = "condition") => {
	for (const end = performance.now() + ms; ; ) {
		if (await cond()) return;
		if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
};

/** One extension instance from `root` with `dir` as the agent dir. */
async function instance(root, dir) {
	process.env.PI_CODING_AGENT_DIR = dir;
	const { default: factory } = await import(`${root.href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	factory({
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async () => {},
	});
	const ctx = { hasUI: false, mode: "print", cwd: tmp, modelRegistry: { findOfType: () => undefined, classify: async () => verdict } };
	return { tools, ctx };
}
let copies = 0;

const SINGLE_REASON = "one prompt check of one task; nothing to split";

/** Runs one headless child and returns { tools, prompt } (the system prompt the child was given). */
async function runOnce(root, dir, params) {
	process.argv[1] = oneShot;
	const t = await instance(root, dir);
	const before = spawns().length;
	await t.tools.task.execute("call", { single_reason: SINGLE_REASON, ...params }, undefined, undefined, t.ctx);
	await until(() => spawns().length > before, 20000, `a spawn of ${params.subagent_type ?? params.category}`);
	const spawn = spawns()[before];
	const prompt = spawn.prompt && fs.existsSync(spawn.prompt) ? fs.readFileSync(spawn.prompt, "utf8") : "";
	return { tools: String(spawn.tools ?? "").split(",").filter(Boolean), prompt };
}

// One root for the built-in role definitions, one for the frontmatter cases R3.8 writes itself.
const builtinRoot = extensionRoot();
const customRoot = extensionRoot();
const builtinDir = agentDir("agent-builtin");

const at = (prompt, needle, from = 0) => prompt.indexOf(needle, from);
const expectOrder = (prompt, needles) => {
	let from = 0;
	for (const needle of needles) {
		const i = at(prompt, needle, from);
		assert.ok(i >= 0, `missing ${JSON.stringify(needle)} after offset ${from}`);
		from = i + needle.length;
	}
};

const TEAM = "<team_rules>";
const IMPLEMENT = "<implementation_rules>";
const REPORT = "<report_format>";

// ---------------------------------------------------------------- R3.1 backend

test("R3.1: backend gets TEAM, IMPLEMENT and REPORT before the role body", async () => {
	// Catches: the old single block, or a body-first order for an implementing role.
	const { prompt } = await runOnce(builtinRoot, builtinDir, { description: "backend work", prompt: "do it", subagent_type: "backend" });
	assert.ok(prompt.startsWith(TEAM), `starts with ${TEAM}: ${prompt.slice(0, 60)}`);
	expectOrder(prompt, [TEAM, IMPLEMENT, REPORT, "The lead sends a requirement or an API contract"]);
});

// ---------------------------------------------------------------- R3.2 devops

test("R3.2: devops gets TEAM and REPORT without IMPLEMENT or the version-control line", async () => {
	// Catches: devops inheriting the implementing blocks through its edit tool.
	const { prompt } = await runOnce(builtinRoot, builtinDir, { description: "delivery", prompt: "push it", subagent_type: "devops" });
	assert.ok(prompt.includes(TEAM), "has <team_rules>");
	assert.ok(prompt.includes(REPORT), "has <report_format>");
	assert.ok(!prompt.includes(IMPLEMENT), "no <implementation_rules>");
	assert.ok(!prompt.includes("Version control belongs to the devops role"), "no version-control sentence");
	expectOrder(prompt, [TEAM, REPORT, "Among the team's children you are the only one who commits and pushes"]);
});

// ---------------------------------------------------------------- R3.3 / R3.4 reviewer

const reviewerEditable = agentDir("agent-reviewer-editable", {
	agents: { reviewer: roleFile({ name: "reviewer", tools: ["read", "grep", "find", "ls", "bash", "edit"], body: "You are an independent reviewer. Review it." }) },
});

test("R3.3: reviewer with edit granted gets body first, then TEAM only", async () => {
	// Catches: the block choice still keyed on the tool list (edit granted means IMPLEMENT and REPORT).
	clearRo();
	roOff();
	try {
		const { tools, prompt } = await runOnce(builtinRoot, reviewerEditable, { description: "review", prompt: "review it", subagent_type: "reviewer" });
		assert.ok(tools.includes("edit"), `edit is granted: ${tools}`);
		assert.ok(!prompt.startsWith(TEAM), `body first: ${prompt.slice(0, 60)}`);
		expectOrder(prompt, ["You are an independent reviewer", TEAM]);
		assert.ok(!prompt.includes(IMPLEMENT), "no <implementation_rules>");
		assert.ok(!prompt.includes(REPORT), "no <report_format>");
		assert.ok(!prompt.includes("Done:"), "no Done: label");
	} finally {
		clearRo();
	}
});

test("R3.4: reviewer without edit gets the same blocks", async () => {
	// Catches: a reviewer whose edit was stripped by RO mode losing TEAM as well.
	clearRo();
	roOn();
	try {
		// The built-in reviewer carries `edit-limit: small`, which RO mode strips from the tools.
		const { tools, prompt } = await runOnce(builtinRoot, builtinDir, { description: "review", prompt: "review it", subagent_type: "reviewer" });
		assert.ok(!tools.includes("edit"), `no edit under RO mode: ${tools}`);
		assert.ok(!prompt.startsWith(TEAM), `body first: ${prompt.slice(0, 60)}`);
		expectOrder(prompt, ["Judge the work independently of its author.", TEAM]);
		assert.ok(!prompt.includes(IMPLEMENT), "no <implementation_rules>");
		assert.ok(!prompt.includes(REPORT), "no <report_format>");
		assert.ok(!prompt.includes("Done:"), "no Done: label");
	} finally {
		clearRo();
	}
});

// ---------------------------------------------------------------- R3.5 / R3.6 roles without the key

test("R3.5: designer, qa, explore and librarian get TEAM after the body only", async () => {
	// Catches: the five keyless roles getting the old block, or losing the team rules altogether.
	const starts = {
		designer: "The lead sends a UI requirement and the path where the spec should go.",
		qa: "The lead sends a checklist with expected results",
		explore: "This run is read-only. A lead agent sent you one question;",
		librarian: "This run is read-only. A lead agent sent you one question and will act on your final message as fact",
	};
	for (const [role, start] of Object.entries(starts)) {
		const { prompt } = await runOnce(builtinRoot, builtinDir, { description: role, prompt: "work", subagent_type: role });
		assert.ok(!prompt.startsWith(TEAM), `${role} body first: ${prompt.slice(0, 60)}`);
		expectOrder(prompt, [start, TEAM]);
		assert.ok(prompt.includes("ask_lead"), `${role} keeps ask_lead`);
		assert.ok(!prompt.includes(IMPLEMENT), `${role} has no <implementation_rules>`);
		assert.ok(!prompt.includes(REPORT), `${role} has no <report_format>`);
	}
});

test("R3.6: the bash sentence follows the tool list (librarian has bash, explore does not)", async () => {
	// Catches: {BASH} decided by anything other than the role's own tool list.
	const sentence = "Bash commands without a timeout stop after 2 minutes.";
	const librarian = await runOnce(builtinRoot, builtinDir, { description: "research", prompt: "work", subagent_type: "librarian" });
	const explore = await runOnce(builtinRoot, builtinDir, { description: "search", prompt: "work", subagent_type: "explore" });
	assert.ok(librarian.tools.includes("bash"), `librarian has bash: ${librarian.tools}`);
	assert.ok(!explore.tools.includes("bash"), `explore has no bash: ${explore.tools}`);
	assert.ok(librarian.prompt.includes(sentence), "librarian carries the bash sentence");
	assert.ok(!explore.prompt.includes(sentence), "explore carries no bash sentence");
});

// ---------------------------------------------------------------- R3.7 category worker

const categoryDir = agentDir("agent-category", {
	config: { retries: 0, categories: { sweep: { description: "sweeps the tree", prompt_append: "Report counts." } } },
});

test("R3.7: a category worker gets TEAM, IMPLEMENT, REPORT and then <category>", async () => {
	// Catches: the category branch keeping the old single block, or the category block moving first.
	const { prompt } = await runOnce(builtinRoot, categoryDir, { description: "sweep", prompt: "sweep it", category: "sweep" });
	assert.ok(prompt.startsWith(TEAM), `starts with ${TEAM}: ${prompt.slice(0, 60)}`);
	expectOrder(prompt, [TEAM, IMPLEMENT, REPORT, "<category>", "Category: sweep", "Report counts.", "</category>"]);
});

// ---------------------------------------------------------------- R3.7b built-in category method

/** The shipped method text of one category, read from the copied extension tree (not pinned here). */
const shippedMethod = (name) => fs.readFileSync(path.join(builtinRoot.root, "extensions", "xiegent-task", "categories", `${name}.md`), "utf8").trim();

test("R3.7b: each shipped category file goes inside <category> between the description and prompt_append", async () => {
	// Catches: the built-in method never attached, attached outside <category>, or placed after the user's prompt_append.
	for (const name of ["writing", "multimodal", "cross-review"]) {
		const dir = agentDir(`agent-category-${name}`, { config: { retries: 0, categories: { [name]: { description: "desc line", prompt_append: "User append." } } } });
		const { prompt } = await runOnce(builtinRoot, dir, { description: name, prompt: "work", category: name });
		expectOrder(prompt, ["<category>", `Category: ${name}`, "desc line", shippedMethod(name), "User append.", "</category>"]);
	}
});

test("R3.7b: a category name with path characters reads no shipped file", async () => {
	// Catches: the name joined into a path unchecked, so "../categories/cross-review" pulls in another category's method.
	const name = "../categories/cross-review";
	const dir = agentDir("agent-category-traversal", { config: { retries: 0, categories: { [name]: { description: "desc line" } } } });
	const { prompt } = await runOnce(builtinRoot, dir, { description: "odd", prompt: "work", category: name });
	expectOrder(prompt, ["<category>", `Category: ${name}`, "desc line", "</category>"]);
	assert.ok(!prompt.includes(shippedMethod("cross-review")), "no shipped method text for a path-like name");
});

// ---------------------------------------------------------------- R3.8 frontmatter value

test("R3.8: rules: implement, report, other and absent pick the table rows", async () => {
	// Catches: a typo or unknown value granting the implementing blocks, or `report` losing TEAM.
	const roles = ["withimplement", "withreport", "withother", "withnone"];
	const dir = agentDir("agent-rules", {
		agents: {
			withimplement: roleFile({ name: "withimplement", body: "implement body.", extraFrontmatter: ["rules: implement"] }),
			withreport: roleFile({ name: "withreport", body: "report body.", extraFrontmatter: ["rules: report"] }),
			withother: roleFile({ name: "withother", body: "other body.", extraFrontmatter: ["rules: other"] }),
			withnone: roleFile({ name: "withnone", body: "none body." }),
		},
	});
	const prompts = {};
	for (const role of roles) prompts[role] = (await runOnce(customRoot, dir, { description: role, prompt: "work", subagent_type: role })).prompt;

	assert.ok(prompts.withimplement.startsWith(TEAM), "implement starts with TEAM");
	expectOrder(prompts.withimplement, [TEAM, IMPLEMENT, REPORT, "implement body."]);
	assert.ok(!prompts.withimplement.includes("report body."), "no stray body");

	assert.ok(prompts.withreport.startsWith(TEAM), "report starts with TEAM");
	expectOrder(prompts.withreport, [TEAM, REPORT, "report body."]);
	assert.ok(!prompts.withreport.includes(IMPLEMENT), "report has no <implementation_rules>");

	for (const role of ["withother", "withnone"]) {
		assert.ok(prompts[role].startsWith(`${role.slice(4)} body.`), `${role} body first: ${prompts[role].slice(0, 60)}`);
		expectOrder(prompts[role], [`${role.slice(4)} body.`, TEAM]);
		assert.ok(!prompts[role].includes(IMPLEMENT), `${role} has no <implementation_rules>`);
		assert.ok(!prompts[role].includes(REPORT), `${role} has no <report_format>`);
	}
});

// ---------------------------------------------------------------- R3.9 old wording gone

test("R3.9: no role gets the old worker wording and <final_message> appears at most once", async () => {
	// Catches: the old workerPrompt surviving in one path.
	const roles = ["backend", "frontend", "devops", "designer", "explore", "librarian", "qa", "reviewer"];
	clearRo();
	roOff();
	try {
		for (const role of roles) {
			const { prompt } = await runOnce(builtinRoot, builtinDir, { description: role, prompt: "work", subagent_type: role });
			assert.ok(!prompt.includes("You are a worker agent on a development team"), `${role} has no old wording`);
			const opens = prompt.split("<final_message>").length - 1;
			assert.ok(opens <= 1, `${role} has ${opens} <final_message> blocks`);
		}
	} finally {
		clearRo();
	}
});
