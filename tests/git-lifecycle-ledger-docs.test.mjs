// Requirement 4 of docs/specs/2026-11-16-git-lifecycle-design.md: the multi-PR progress ledger is a
// single tracker, docs/specs/*.md carry no mutable `상태:` line, and devops merges with the standard
// checks-then-squash command (never --auto), updating the issue checkboxes via --body-file.
// Loader coverage is real, following tests/reviewer-edit-gating.test.mjs: a copied extension tree with
// stub pi packages, the built-in planner/devops loaded through loadAgents/parseAgentFile, and a fake
// `pi --mode rpc` child that logs its --tools and emits a role-correct final message (child-run's
// final-format check then proves the frontmatter regexp parses and matches).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { READONLY_STATE_KEY, publishReadOnly } from "../extensions/shared/readonly-state.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // no Jev routing: these tests cover the definitions and docs
process.env.XIEGENT_BRIEF_GUARD = "off"; // as tests/hermetic-env.mjs: the one-word prompts here are not briefs
delete process.env.XIEGENT_DOCS_MCP;
tmpHome("xg-git-ledger-home-"); // the extension's session store resolves ~ through os.homedir()

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8").replace(/\r\n/g, "\n");

const tmp = tmpDir("xg-git-ledger-");
fs.cpSync(path.join(repoRoot, "extensions"), path.join(tmp, "extensions"), { recursive: true });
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

// The agent dir: the task config only, so planner/devops come from the copied built-in tree.
const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir, { recursive: true });
fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ retries: 0 }));

// ---- fake child: logs its --tools, then emits the final text the test staged in a file
const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const fakeTextFile = path.join(tmp, "fake-text.txt");
process.env.XG_FAKE_TEXT_FILE = fakeTextFile;
const spawns = () =>
	fs.existsSync(spawnLog)
		? fs
				.readFileSync(spawnLog, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l))
		: [];
const toolsOf = (spawn) => String(spawn?.tools ?? "").split(",").filter(Boolean);
const oneShot = path.join(tmp, "fake-pi-oneshot.mjs");
fs.writeFileSync(
	oneShot,
	[
		'import fs from "node:fs";',
		"const argv = process.argv;",
		'const log = (obj) => { try { fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify(obj) + "\\n"); } catch {} };',
		'log({ event: "spawn", tools: argv[argv.indexOf("--tools") + 1] ?? "" });',
		'const text = fs.readFileSync(process.env.XG_FAKE_TEXT_FILE, "utf8");',
		'const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
	].join("\n"),
);

const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;
const verdict = { answers: { verdict: { type: "choice", choice: "pass_with_evidence", confidence: 0.9 }, grounded: { type: "bool", probability: 0.9 } }, stopReason: "stop" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 15000, what = "condition") => {
	for (const end = performance.now() + ms; ; ) {
		if (await cond()) return;
		if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
};
const clearRo = () => {
	delete globalThis[READONLY_STATE_KEY];
};

/** One extension instance (a fresh loadAgents over the copied tree) with a fake pi. */
async function instance() {
	process.env.PI_CODING_AGENT_DIR = agentDir;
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
	const ctx = { hasUI: false, mode: "print", cwd: tmp, modelRegistry: { findOfType: () => undefined, classify: async () => verdict } };
	return { run: (params) => tools.task.execute("call", params, undefined, undefined, ctx) };
}

/** Runs one headless child for `role` whose final message is `finalText`; returns spawn + child state. */
async function runRole(role, finalText) {
	fs.writeFileSync(fakeTextFile, finalText);
	process.argv[1] = oneShot;
	const t = await instance();
	const before = spawns().length;
	const res = await t.run({ description: role, prompt: "work", subagent_type: role, single_reason: "one definition check of one task; nothing to split" });
	await until(() => spawns().length > before, 15000, `a spawn of ${role}`);
	return { spawn: spawns()[before], state: res.details.children[0] };
}

/** The role's `final-format` frontmatter value, asserted nonempty and a syntactically valid regexp.
 * Needed explicitly because matchesFormat catches a RegExp syntax error and returns true
 * (extensions/xiegent-task/child-guards.ts), so the loader runs alone accept `final-format: [`.
 */
function assertValidFinalFormat(role) {
	const raw = read("extensions", "xiegent-task", "agents", `${role}.md`);
	const pattern = /^final-format:[ \t]*(\S.*)$/m.exec(raw)?.[1]?.trim();
	assert.ok(pattern, `${role}.md has a nonempty final-format`);
	assert.doesNotThrow(() => new RegExp(pattern), `${role}.md final-format is a valid regexp: ${pattern}`);
}

test("R4-1: the built-in planner loads through loadAgents, its final-format accepts WROTE, and its body forbids the mutable 상태: line", async () => {
	// Catches: a frontmatter-breaking edit to planner.md (parseAgentFile drops it, so no child spawns),
	// a final-format that rejects WROTE (child-run's format check prefixes the output), a syntactically
	// invalid final-format regexp (assertValidFinalFormat — matchesFormat would let it through), or a
	// lost ledger rule.
	clearRo();
	publishReadOnly(false);
	try {
		const { spawn, state } = await runRole("planner", "WROTE\n- docs/specs/x-design.md");
		for (const tool of ["read", "grep", "find", "ls", "write", "edit"]) assert.ok(toolsOf(spawn).includes(tool), `planner child gets ${tool}: ${spawn.tools}`);
		assert.ok(!String(state.output).includes("format check failed"), `planner final-format accepted WROTE: ${state.output}`);
	} finally {
		clearRo();
	}
	assertValidFinalFormat("planner");
	const body = read("extensions", "xiegent-task", "agents", "planner.md");
	for (const phrase of [
		"Never write a mutable `상태:` line (for example `상태: 초안` or `상태: 구현 완료`) in the header of a new `docs/specs/YYYY-MM-DD-<slug>-design.md`",
		"the header allows only `날짜:` and an optional `worktree:` line",
		"Track work split across multiple PRs in one single ledger only",
		"the checkboxes of one GitHub Issue",
		"the existing Plane board in Plane-configured projects",
		"never in the body of a document file",
	]) {
		assert.ok(body.includes(phrase), `planner.md states: ${phrase}`);
	}
});

test("R4-2: the built-in devops loads through loadAgents, its final-format accepts Done/Verified, and its body states the standard merge flow", async () => {
	clearRo();
	publishReadOnly(false);
	try {
		const { spawn, state } = await runRole("devops", "Done: merged\nVerified: checks green\nOpen: none");
		for (const tool of ["read", "bash", "edit", "write", "grep", "find", "ls"]) assert.ok(toolsOf(spawn).includes(tool), `devops child gets ${tool}: ${spawn.tools}`);
		assert.ok(!String(state.output).includes("format check failed"), `devops final-format accepted Done/Verified: ${state.output}`);
	} finally {
		clearRo();
	}
	assertValidFinalFormat("devops");
	const body = read("extensions", "xiegent-task", "agents", "devops.md");
	for (const phrase of [
		"Never use `gh pr merge --auto`",
		"gh pr checks <n> --watch --fail-fast; gh pr checks <n> --json bucket --jq 'length>0 and all(.[]; .bucket==\"pass\" or .bucket==\"skipping\")' | grep -qx true && gh pr merge <n> --squash",
		"update the checkboxes immediately after merging each part PR",
		"rewrite the whole body from a file with `gh issue edit <issue> --body-file <path>`",
		"never pass an arbitrary body through a `--body` argv argument",
		"close the issue with `Closes #<issue>` in the final part",
		"Never open a follow-up PR that only changes a `상태:` line in `docs/specs/*.md`",
	]) {
		assert.ok(body.includes(phrase), `devops.md states: ${phrase}`);
	}
	// The only --auto mention is the prohibition itself; no instruction anywhere tells devops to use it.
	assert.equal(body.match(/gh pr merge --auto/g)?.length, 1, "--auto appears only inside the ban");
});

test("loader failure case: a planner.md whose frontmatter fence never closes is dropped by parseAgentFile and spawns no child", async () => {
	// Catches: the loader tests above passing on a stale/copied parse instead of the real loadAgents:
	// breaking the copied planner.md must make a fresh instance refuse the role.
	clearRo();
	publishReadOnly(false);
	try {
		fs.writeFileSync(path.join(tmp, "extensions", "xiegent-task", "agents", "planner.md"), "---\nname: planner\ndescription: broken\nno closing fence\n");
		fs.writeFileSync(fakeTextFile, "WROTE\n- docs/specs/x-design.md");
		process.argv[1] = oneShot;
		const t = await instance();
		const before = spawns().length;
		let refusal = "";
		try {
			const res = await t.run({ description: "planner", prompt: "work", subagent_type: "planner", single_reason: "one definition check of one task; nothing to split" });
			refusal = String(res.content?.[0]?.text ?? "");
		} catch (e) {
			refusal = String(e?.message ?? e);
		}
		await sleep(500);
		assert.equal(spawns().length, before, "no child spawns for a dropped definition");
		assert.match(refusal, /planner/, "the refusal names the missing role");
	} finally {
		clearRo();
	}
});
