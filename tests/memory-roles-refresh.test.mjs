// A memory write made through the `memory` tool must reach sub-agents started later in
// the same session: execute() recomputes only the role cache after applyWrite, while the
// lead's <memory> section stays byte-identical so its prompt cache holds.
// Every case drives the REAL extension factory on a fake pi against a temp memory home.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { ensureRepo } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const BRIDGE_KEY = Symbol.for("xiegent.memory");
const SECRET_LOOKING = "password=CorrectHorseBatteryStaple";

const savedEnv = {
	PI_TASK_DEPTH: process.env.PI_TASK_DEPTH,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	XIEGENT_MEMORY_HOME: process.env.XIEGENT_MEMORY_HOME,
};

afterEach(() => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	delete globalThis[BRIDGE_KEY];
});

/** A temp memory home (its own git repo), an agent dir with memory enabled, and an empty project cwd. */
function freshStore() {
	const home = fs.realpathSync(tmpDir("xmem-refresh-home-"));
	ensureRepo(home);
	const agentDir = tmpDir("xmem-refresh-agent-");
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));
	process.env.XIEGENT_MEMORY_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = "0";
	return { home, cwd: fs.realpathSync(tmpDir("xmem-refresh-work-")) };
}

/** Wires the real factory on a fake pi and builds both caches once (before_agent_start). */
function session(cwd) {
	const handlers = new Map();
	const tools = new Map();
	const pi = {
		on: (name, handler) => {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
			return () => {};
		},
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	xiegentMemory(pi);
	const ctx = {
		cwd,
		hasUI: true,
		ui: { notify: () => {}, confirm: async () => true },
		sessionManager: { getBranch: () => [] },
	};
	const fire = async (name, event) => {
		for (const handler of handlers.get(name) ?? []) await handler({ type: name, ...event }, ctx);
	};
	const prompt = async () => {
		const event = { prompt: "hi", systemPromptOptions: { sections: {} } };
		await fire("before_agent_start", event);
		return event.systemPromptOptions.sections.memory;
	};
	const tool = tools.get("memory");
	assert.ok(tool, "the memory tool is registered");
	return {
		forRole: (role) => globalThis[BRIDGE_KEY].forRole(role),
		prompt,
		write: (params) => tool.execute("call", params, undefined, undefined, ctx),
	};
}

const addAll = (text) => ({ action: "add", scope: "global", target: "rules:all", text });

test("T1: a rules:all add reaches the lead session but no sub-agent role", async () => {
	const { cwd } = freshStore();
	const s = session(cwd);
	await s.prompt();
	assert.doesNotMatch(s.forRole("backend"), /FRESH_ALL_LINE/);
	const res = await s.write(addAll("FRESH_ALL_LINE keep answers short"));
	assert.match(res.content[0].text, /^Saved to global rules:all \(commit [0-9a-f]{8}\)$/);
	assert.doesNotMatch(s.forRole("backend"), /FRESH_ALL_LINE keep answers short/);
	assert.doesNotMatch(s.forRole("reviewer"), /FRESH_ALL_LINE keep answers short/);
});

test("T2: a write leaves the lead's memory section byte-identical", async () => {
	const { cwd } = freshStore();
	const s = session(cwd);
	await s.prompt(); // first turn may append the one-time notices
	const before = await s.prompt();
	await s.write({ action: "add", scope: "global", target: "rules:coding", text: "CACHE_HOLD_LINE" });
	const after = await s.prompt();
	assert.equal(after, before, "the lead section must not change mid-session");
	assert.match(s.forRole("backend"), /CACHE_HOLD_LINE/, "precondition: the write did land in the roles");
});

test("T3: rules:coding reaches the coding roles only, rules:review the reviewer only", async () => {
	const { cwd } = freshStore();
	const s = session(cwd);
	await s.prompt();
	await s.write({ action: "add", scope: "global", target: "rules:coding", text: "CODING_ONLY_LINE" });
	await s.write({ action: "add", scope: "global", target: "rules:review", text: "REVIEW_ONLY_LINE" });
	assert.match(s.forRole("backend"), /CODING_ONLY_LINE/);
	assert.doesNotMatch(s.forRole("backend"), /REVIEW_ONLY_LINE/);
	assert.match(s.forRole("reviewer"), /REVIEW_ONLY_LINE/);
	assert.doesNotMatch(s.forRole("reviewer"), /CODING_ONLY_LINE/);
});

test("T4: a write rejected by the screen changes nothing and still reports the error", async () => {
	const { cwd } = freshStore();
	const s = session(cwd);
	await s.prompt();
	await s.write({ action: "add", scope: "global", target: "rules:coding", text: "PRE_REJECT_LINE" });
	const backend = s.forRole("backend");
	const reviewer = s.forRole("reviewer");
	await assert.rejects(s.write(addAll(SECRET_LOOKING)), /secret screen/);
	assert.equal(s.forRole("backend"), backend);
	assert.equal(s.forRole("reviewer"), reviewer);
	assert.match(s.forRole("backend"), /PRE_REJECT_LINE/);
});

test("T5: explore and librarian still get an empty memory", async () => {
	const { cwd } = freshStore();
	const s = session(cwd);
	await s.prompt();
	await s.write(addAll("HIDDEN_FROM_EXPLORE"));
	await s.write({ action: "add", scope: "global", target: "rules:coding", text: "CODING_FOR_THE_PRECONDITION" });
	assert.match(s.forRole("backend"), /CODING_FOR_THE_PRECONDITION/, "precondition: the write landed");
	assert.equal(s.forRole("explore"), "");
	assert.equal(s.forRole("librarian"), "");
});

test("T6: a notes add neither throws nor changes the role text", async () => {
	const { cwd } = freshStore();
	const s = session(cwd);
	await s.prompt();
	await s.write({ action: "add", scope: "global", target: "rules:coding", text: "NOTE_STEP_BASE" });
	const backend = s.forRole("backend");
	const reviewer = s.forRole("reviewer");
	const res = await s.write({ action: "add", scope: "project", target: "notes/first.md", text: "A note\nNOTE_BODY_LINE" });
	assert.match(res.content[0].text, /^Saved to project notes\/first\.md \(commit [0-9a-f]{8}\)$/);
	assert.equal(s.forRole("backend"), backend);
	assert.equal(s.forRole("reviewer"), reviewer);
});
