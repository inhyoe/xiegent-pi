// Child sessions get their own context-mode storage (extensions/xiegent-task/retry.ts: childEnv).
// context-mode opens one SQLite DB per project; two children creating it at the same moment fail to
// load with "database is locked" (reproduced 2026-10-13, context-mode 1.0.169, upstream issue #985).
// Each child therefore points CONTEXT_MODE_DATA_DIR / CONTEXT_MODE_DIR into its own tmpDir, which is
// removed when the child ends.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { childEnv } from "../extensions/xiegent-task/retry.ts";
import { tmpDir as makeTmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-child-ctxmode-home-"); // the extension's session store resolves ~ through os.homedir()

test("each child's context-mode storage lives in its own tmpDir", () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-child-env-"));
	try {
		const env = childEnv({
			tmpDir,
			spec: { bashAllow: "gh,curl", gitWrite: false, finalFormat: "f", finalHint: "h", files: ["a.ts"], mustRead: ["r.md"], mustReport: ["s"] },
			depth: 3,
		});
		const ctxModeDir = path.join(tmpDir, "context-mode");
		assert.equal(env.CONTEXT_MODE_DATA_DIR, ctxModeDir);
		assert.equal(env.CONTEXT_MODE_DIR, ctxModeDir);
		assert.equal(env.PI_TASK_DEPTH, "4");
		assert.equal(env.PI_TASK_BASH_ALLOW, "gh,curl");
		assert.equal(env.PI_TASK_GIT_WRITE, "");
		assert.equal(env.PI_TASK_FINAL_FORMAT, "f");
		assert.equal(env.PI_TASK_FINAL_HINT, "h");
		assert.equal(env.PI_TASK_FILES, JSON.stringify(["a.ts"]));
		assert.equal(env.PI_TASK_MUST_READ, JSON.stringify(["r.md"]));
		assert.equal(env.PI_TASK_MUST_REPORT, JSON.stringify(["s"]));
		// Defaults: no allowlist, git writes off, empty lists.
		const d = childEnv({ tmpDir, spec: {}, depth: 0 });
		assert.equal(d.PI_TASK_DEPTH, "1");
		assert.equal(d.PI_TASK_BASH_ALLOW, "");
		assert.equal(d.PI_TASK_GIT_WRITE, "");
		assert.equal(d.PI_TASK_MUST_READ, "[]");
		// Another tmpDir gets another store.
		const other = childEnv({ tmpDir: `${tmpDir}-other`, spec: {}, depth: 0 });
		assert.notEqual(other.CONTEXT_MODE_DATA_DIR, env.CONTEXT_MODE_DATA_DIR);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

// Behavioural proof through the real runChild path (same temp-copy harness as tests/reload.test.mjs):
// the fake child observes the tmpDir while it runs and reports it back; the test then checks it is gone.
const harness = makeTmpDir("xg-ctxmode-");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(harness, "extensions"), { recursive: true });
for (const [name, code] of [
	["@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n"],
	["@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text {}\nexport const truncateToWidth = (s) => s;\n"],
	["typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n"],
]) {
	const dir = path.join(harness, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
}
const agentDir = path.join(harness, "agent");
fs.mkdirSync(agentDir);
fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ agents: { reviewer: { model: "p/m" } }, retries: 0 }));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
const witness = path.join(harness, "witness.json");
process.env.WITNESS_FILE = witness;
const ctxChild = path.join(harness, "fake-pi.mjs");
fs.writeFileSync(
	ctxChild,
	`import fs from "node:fs";\nimport path from "node:path";\nconst ctxDir = process.env.CONTEXT_MODE_DATA_DIR;\nconst dir = ctxDir ? path.dirname(ctxDir) : "";\nfs.writeFileSync(process.env.WITNESS_FILE, JSON.stringify({ tmpDir: dir, ctxDir, alive: !!dir && fs.existsSync(dir), same: process.env.CONTEXT_MODE_DIR === ctxDir }));\nconst message = { role: "assistant", content: [{ type: "text", text: "PASS\\nchecked src/a.ts:1" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };\nprocess.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");\n`,
);
process.argv[1] = ctxChild;

// The removal lives in runChild's finally (child-run.ts). No source-order check for it: the
// behavioural test below already proves the filesystem effect and its timing — the tmpDir is
// present while the child runs (the witness is written from inside the child) and gone after.
test("the child tmpDir exists while the child runs and is gone after", async () => {
	const { default: factory } = await import(pathToFileURL(path.join(harness, "extensions", "xiegent-task", "index.ts")).href);
	const tools = {};
	factory({ on: () => () => {}, registerTool: (t) => (tools[t.name] = t), registerCommand: () => {}, registerMessageRenderer: () => {}, sendMessage: async () => {} });
	const res = await tools.task.execute(
		"call",
		{ description: "review", prompt: "review the change", subagent_type: "reviewer", single_reason: "one review of one change; nothing to split" },
		undefined,
		undefined,
		{ hasUI: false, cwd: harness },
	);
	assert.equal(res.details.children[0].status, "completed");
	const seen = JSON.parse(fs.readFileSync(witness, "utf8"));
	assert.equal(seen.alive, true, "the tmpDir must exist while the child runs");
	assert.equal(seen.same, true, "CONTEXT_MODE_DIR must match CONTEXT_MODE_DATA_DIR");
	assert.equal(seen.ctxDir, path.join(seen.tmpDir, "context-mode"));
	assert.equal(fs.existsSync(seen.tmpDir), false, "runChild must remove the tmpDir after the child ends");
});
