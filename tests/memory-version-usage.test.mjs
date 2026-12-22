// The usage line of a child result shows `mem:<7 chars>`: the memory-repo commit the child's
// rules were built at. Drives the REAL xiegent-memory factory (bridge versionForRole) and render.ts usageLine.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { ensureRepo } from "../extensions/xiegent-memory/store.ts";
import { memVersionFromBridge } from "../extensions/xiegent-task/child-run.ts";
import { usageLine } from "../extensions/xiegent-task/render.ts";
import { tmpDir } from "./tmp.mjs";

const BRIDGE_KEY = Symbol.for("xiegent.memory");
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

const RULES = "---\ndescription: version test\n---\n## all\n- A1\n## coding\n- C1\n## review\n- R1\n";
const gitIn = (home, ...args) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: home, encoding: "utf8" }).trim();

/** A temp memory home; `git: false` leaves it a plain folder. */
function freshStore({ rules = RULES, git = true, enabled = true, home: given } = {}) {
	const home = given ?? fs.realpathSync(tmpDir("xmem-ver-home-"));
	if (git) ensureRepo(home);
	fs.mkdirSync(path.join(home, "global"), { recursive: true });
	fs.writeFileSync(path.join(home, "global", "rules.md"), rules);
	if (git) {
		gitIn(home, "add", "-A");
		gitIn(home, "commit", "-m", "seed", "--allow-empty");
	}
	const agentDir = tmpDir("xmem-ver-agent-");
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled }));
	process.env.XIEGENT_MEMORY_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = "0";
	return { home, cwd: fs.realpathSync(tmpDir("xmem-ver-work-")) };
}

function session(cwd) {
	const tools = new Map();
	const pi = {
		on: () => () => {},
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	xiegentMemory(pi);
	const ctx = { cwd, hasUI: true, ui: { notify: () => {}, confirm: async () => true }, sessionManager: { getBranch: () => [] } };
	return {
		forRole: (role) => globalThis[BRIDGE_KEY].forRole(role),
		version: (role) => globalThis[BRIDGE_KEY].versionForRole(role),
		write: (params) => tools.get("memory").execute("call", params, undefined, undefined, ctx),
	};
}

const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, toolCalls: 0, genMs: 0, dups: 0 };
/** What the task extension does for a child: the bridge's version for its role (memVersionFromBridge) lands on the child's state. */
const lineFor = (_s, role) => {
	const memVersion = memVersionFromBridge(role);
	return usageLine({ status: "completed", usage: { ...emptyUsage, turns: 2 }, route: "simple 0.82", ...(memVersion ? { memVersion } : {}) });
};

test("R1 a backend child with coding rules shows mem:<HEAD 7 chars> right after route", () => {
	const { home, cwd } = freshStore();
	const head = gitIn(home, "rev-parse", "HEAD");
	const s = session(cwd);
	assert.match(s.forRole("backend"), /C1/);
	assert.equal(s.version("backend"), head.slice(0, 7));
	assert.equal(lineFor(s, "backend"), `2 turns · route:simple 0.82 · mem:${head.slice(0, 7)}`);
	assert.equal(s.version("reviewer"), head.slice(0, 7));
});

test("R2 explore and librarian children show no mem:", () => {
	const { cwd } = freshStore();
	const s = session(cwd);
	assert.equal(s.version("explore"), "");
	assert.equal(s.version("librarian"), "");
	assert.doesNotMatch(lineFor(s, "explore"), /mem:/);
});

test("R2 a role whose section is empty shows no mem: although HEAD exists", () => {
	const { cwd } = freshStore({ rules: "---\ndescription: v\n---\n## all\n- A1\n## coding\n- C1\n" });
	const s = session(cwd);
	assert.equal(s.forRole("reviewer"), "");
	assert.equal(s.version("reviewer"), "");
	assert.equal(s.version("backend") === "", false);
});

test("R2 a memory home that is not a git repo shows no mem: and does not throw", () => {
	const { cwd } = freshStore({ git: false });
	const s = session(cwd);
	assert.match(s.forRole("backend"), /C1/);
	assert.equal(s.version("backend"), "");
	assert.doesNotMatch(lineFor(s, "backend"), /mem:/);
});

test("R3 reading the version for a role, first or later, spawns no git at all", () => {
	const { cwd } = freshStore();
	const trace = path.join(tmpDir("xmem-ver-trace-"), "git-trace.log");
	fs.writeFileSync(trace, "");
	process.env.GIT_TRACE = trace;
	const s = session(cwd);
	const runs = () => fs.readFileSync(trace, "utf8").split("\n").filter(Boolean).length;
	try {
		gitIn(cwd, "--version");
		const probe = runs();
		assert.ok(probe > 0, "the trace sees git runs (probe works)");
		assert.notEqual(s.version("backend"), "");
		for (const role of ["backend", "reviewer", "frontend"]) {
			s.forRole(role);
			s.version(role);
			lineFor(s, role);
		}
		assert.equal(runs(), probe);
	} finally {
		delete process.env.GIT_TRACE;
	}
});

test("R2 a memory folder without its own .git inside another repo shows no mem: (the parent's HEAD must not stand in)", () => {
	const parent = fs.realpathSync(tmpDir("xmem-ver-parent-"));
	gitIn(parent, "init");
	gitIn(parent, "commit", "--allow-empty", "-m", "parent");
	const home = path.join(parent, "mem");
	fs.mkdirSync(home);
	const { cwd } = freshStore({ git: false, home });
	const s = session(cwd);
	assert.match(s.forRole("backend"), /C1/);
	assert.equal(s.version("backend"), "");
});

test("R2 a disabled memory extension's bridge answers versionForRole with an empty string", () => {
	const { cwd } = freshStore({ enabled: false });
	const s = session(cwd);
	assert.equal(s.version("backend"), "");
});

test("R2 the task side tolerates no bridge, an old bridge, and a throwing bridge: no mem:, no exception", () => {
	delete globalThis[BRIDGE_KEY];
	assert.equal(memVersionFromBridge("backend"), "");
	assert.doesNotMatch(lineFor(null, "backend"), /mem:/);
	globalThis[BRIDGE_KEY] = { forRole: () => "C1" };
	assert.equal(memVersionFromBridge("backend"), "");
	globalThis[BRIDGE_KEY] = { forRole: () => "C1", versionForRole: () => { throw new Error("boom"); } };
	assert.equal(memVersionFromBridge("backend"), "");
	assert.doesNotMatch(lineFor(null, "backend"), /mem:/);
	globalThis[BRIDGE_KEY] = { forRole: () => "C1", versionForRole: () => "abc1234" };
	assert.equal(lineFor(null, "backend"), "2 turns · route:simple 0.82 · mem:abc1234");
});

test("R3 the version is cached: a commit made behind the session's back is not seen until a refresh", () => {
	const { home, cwd } = freshStore();
	const first = gitIn(home, "rev-parse", "HEAD").slice(0, 7);
	const s = session(cwd);
	assert.equal(s.version("backend"), first);
	gitIn(home, "commit", "--allow-empty", "-m", "outside");
	for (let i = 0; i < 3; i++) assert.equal(s.version("backend"), first);
	assert.notEqual(gitIn(home, "rev-parse", "HEAD").slice(0, 7), first);
});

test("R4 after a memory write the next child gets the new HEAD", async () => {
	const { home, cwd } = freshStore();
	const s = session(cwd);
	const before = s.version("backend");
	await s.write({ action: "add", scope: "global", target: "rules:coding", text: "C2" });
	const after = gitIn(home, "rev-parse", "HEAD").slice(0, 7);
	assert.notEqual(after, before);
	assert.equal(s.version("backend"), after);
	assert.match(s.forRole("backend"), /C2/);
});

test("roles are normalised like forRole: ' Reviewer ' and 'EXPLORE'", () => {
	const { cwd } = freshStore();
	const s = session(cwd);
	assert.equal(s.version("REVIEWER"), s.version("reviewer"));
	assert.equal(s.version("EXPLORE"), "");
	assert.equal(s.version(" Reviewer ") === "", s.forRole(" Reviewer ") === "");
});

test("usageLine: no memVersion, no mem: piece", () => {
	assert.doesNotMatch(usageLine({ status: "completed", usage: { ...emptyUsage, turns: 1 } }), /mem:/);
});
