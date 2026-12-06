// Requirement R1 (docs/specs/2026-11-12-child-prompt-scope-design.md): a child agent
// receives its own role section only. The `all` section is the lead session's alone.
// R1.1-R1.5 drive the pure selector; R1.6-R1.8 drive the REAL extension factory on a
// temp memory home and read the bridge the xiegent-task role prompts call.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { ensureRepo, memoryForRole } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const BRIDGE_KEY = Symbol.for("xiegent.memory");

const sections = { all: ["A1"], coding: ["C1"], review: ["R1"] };

test("R1.1 an implementation role gets the coding lines only", () => {
	const out = memoryForRole("backend", sections);
	assert.match(out, /C1/);
	assert.doesNotMatch(out, /A1/);
	assert.doesNotMatch(out, /R1/);
});

test("R1.2 the reviewer gets the review lines only", () => {
	const out = memoryForRole("reviewer", sections);
	assert.match(out, /R1/);
	assert.doesNotMatch(out, /A1/);
	assert.doesNotMatch(out, /C1/);
});

test("R1.3 explore and librarian get an empty string", () => {
	assert.equal(memoryForRole("explore", sections), "");
	assert.equal(memoryForRole("librarian", sections), "");
});

test("R1.4 an empty own section stays empty even when all has lines", () => {
	const empty = { all: ["A1"], coding: [], review: [] };
	assert.equal(memoryForRole("backend", empty), "");
	assert.equal(memoryForRole("reviewer", empty), "");
});

test("R1.5 other names follow the same rule, case-insensitively", () => {
	const coding = memoryForRole("backend", sections);
	for (const role of ["frontend", "devops", "designer", "qa", "category"]) {
		assert.equal(memoryForRole(role, sections), coding, role);
		assert.doesNotMatch(memoryForRole(role, sections), /A1/, role);
	}
	assert.equal(memoryForRole("Reviewer", sections), memoryForRole("reviewer", sections));
	assert.doesNotMatch(memoryForRole("Reviewer", sections), /A1/);
	assert.equal(memoryForRole("EXPLORE", sections), "");
});

// ---------------------------------------------------------------- real entry point (R1.6-R1.8)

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

/** A temp memory home whose global rules.md holds A1 (all), C1 (coding) and R1 (review). */
function freshStore() {
	const home = fs.realpathSync(tmpDir("xmem-scope-home-"));
	ensureRepo(home);
	fs.writeFileSync(
		path.join(home, "global", "rules.md"),
		"---\ndescription: scope test\n---\n## all\n- A1\n## coding\n- C1\n## review\n- R1\n",
	);
	const agentDir = tmpDir("xmem-scope-agent-");
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));
	process.env.XIEGENT_MEMORY_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = "0";
	return { home, cwd: fs.realpathSync(tmpDir("xmem-scope-work-")) };
}

/** Wires the real factory on a fake pi: the bridge, the lead prompt, and the memory tool. */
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
	const prompt = async () => {
		const event = { prompt: "hi", systemPromptOptions: { sections: {} } };
		for (const handler of handlers.get("before_agent_start") ?? []) await handler({ type: "before_agent_start", ...event }, ctx);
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

test("R1.6 the bridge hands each role its own sections only", async () => {
	const { cwd } = freshStore();
	const s = session(cwd);
	const backend = s.forRole("backend");
	assert.match(backend, /C1/);
	assert.doesNotMatch(backend, /A1/);
	assert.doesNotMatch(backend, /R1/);
	const reviewer = s.forRole("reviewer");
	assert.match(reviewer, /R1/);
	assert.doesNotMatch(reviewer, /A1/);
	assert.doesNotMatch(reviewer, /C1/);
	assert.equal(s.forRole("explore"), "");
});

test("A6-1 the bridge gives security-reviewer the review section, planner/debugger the coding section", async () => {
	const { cwd } = freshStore();
	const s = session(cwd);
	const security = s.forRole("security-reviewer");
	assert.match(security, /R1/);
	assert.doesNotMatch(security, /C1/);
	assert.doesNotMatch(security, /A1/);
	assert.equal(security, s.forRole("reviewer"));
	for (const role of ["planner", "debugger"]) {
		const out = s.forRole(role);
		assert.match(out, /C1/, role);
		assert.doesNotMatch(out, /R1/, role);
		assert.doesNotMatch(out, /A1/, role);
	}
	assert.equal(s.forRole("librarian"), "");
});

test("R1.7 the lead keeps all three sections", async () => {
	const { cwd } = freshStore();
	const s = session(cwd);
	const lead = await s.prompt();
	assert.match(lead, /A1/);
	assert.match(lead, /C1/);
	assert.match(lead, /R1/);
});

test("R1.8 a line added during the session reaches only its own audience", async () => {
	const { cwd } = freshStore();
	const s = session(cwd);
	await s.prompt();
	await s.write({ action: "add", scope: "global", target: "rules:all", text: "A2" });
	await s.write({ action: "add", scope: "global", target: "rules:coding", text: "C2" });
	const backend = s.forRole("backend");
	assert.match(backend, /C2/);
	assert.doesNotMatch(backend, /A2/);
});
