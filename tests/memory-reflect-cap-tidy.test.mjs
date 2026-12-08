// A Reflection batch rejected by the store's rules cap (8,000 chars) runs one
// cap-triggered tidy after Reflection, past the 24h cooldown, at most once an
// hour. Driven through the REAL extension factory: Reflection answers through
// opts.reflectionRunner, the tidy child is a fake pi script (process.argv[1]),
// like tests/memory-tidy-cap.test.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { ensureRepo, serializeRules } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
const MEMORY_HOME = process.env.XIEGENT_MEMORY_HOME;
const TASK_DEPTH = process.env.PI_TASK_DEPTH;
const CONSENT = process.env.XIEGENT_MEMORY_CONSENT;

const FILLER = "가".repeat(8000);
const TIDY = { enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 };
const ADD = JSON.stringify([{ scope: "global", target: "rules:all", action: "add", text: "반성이 더하는 새 규칙", reason: "r" }]);

const git = (home, ...args) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: home, encoding: "utf8" }).trim();

function seedRules(home, items) {
	fs.mkdirSync(path.join(home, "global"), { recursive: true });
	fs.writeFileSync(path.join(home, "global", "rules.md"), serializeRules({ description: "t", all: items, coding: [], review: [] }));
	git(home, "add", "-A");
	git(home, "commit", "-q", "-m", "seed");
}

/** The real factory on a temp memory repo; the last tidy was one hour ago (inside the 24h cooldown). */
function memoryExtension(rules, answer) {
	const root = tmpDir("xmemrc-");
	const home = path.join(root, "memory");
	fs.mkdirSync(home, { recursive: true });
	ensureRepo(home);
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true, tidy: TIDY, wiki: { enabled: false } }));
	process.env.XIEGENT_MEMORY_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = "0";
	process.env.XIEGENT_MEMORY_CONSENT = "off";
	seedRules(home, rules);
	fs.writeFileSync(path.join(home, ".git", "xiegent-memory.last-tidy"), `${Date.now() - 3_600_000}\n`);
	const events = {};
	const commands = {};
	xiegentMemory(
		{
			on: (e, h) => {
				events[e] = h;
				return () => {};
			},
			registerTool: () => {},
			registerCommand: (name, def) => {
				commands[name] = def.handler;
			},
			sendMessage: () => {},
			sendUserMessage: () => {},
		},
		{ reflectionRunner: async () => answer, wikiRunner: async () => "[]" },
	);
	const notes = [];
	const ctx = {
		cwd: tmpDir("xmemrc-work-"),
		mode: "print",
		hasUI: false,
		modelRegistry: undefined,
		ui: { notify: (m) => notes.push(m), confirm: async () => true },
		sessionManager: {
			getBranch: () => [{ type: "message", message: { role: "user", content: "규칙 하나 기억해 둬" } }],
			getSessionId: () => "s1",
			getSessionFile: () => undefined,
		},
	};
	return { home, events, commands, ctx, notes };
}

const restoreEnv = () => {
	for (const [k, v] of [
		["PI_CODING_AGENT_DIR", AGENT_DIR],
		["XIEGENT_MEMORY_HOME", MEMORY_HOME],
		["PI_TASK_DEPTH", TASK_DEPTH],
		["XIEGENT_MEMORY_CONSENT", CONSENT],
	]) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
};

const fakeTidyModel = (log) => `import fs from "node:fs";
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { data += d; });
process.stdin.on("end", () => {
	fs.appendFileSync(${JSON.stringify(log)}, "call\\n");
	process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "[]" }], stopReason: "stop" } }) + "\\n");
});
`;

/** Points process.argv[1] at a fake pi that answers "[]" (runTidyModel spawns it). */
async function withFakeTidy(fn) {
	const dir = tmpDir("xmemrc-fake-");
	const file = path.join(dir, "fake-pi.mjs");
	const log = path.join(dir, "calls.log");
	fs.writeFileSync(file, fakeTidyModel(log));
	const prev = process.argv[1];
	process.argv[1] = file;
	try {
		return await fn({ calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0) });
	} finally {
		process.argv[1] = prev;
		restoreEnv();
	}
}

const tidyLog = (h) => {
	const file = path.join(path.dirname(h.home), "tidy-log.jsonl");
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l));
};

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 10000) {
	const t0 = Date.now();
	for (;;) {
		if (fn()) return;
		if (Date.now() - t0 > timeout) throw new Error("waitFor timed out");
		await delay(20);
	}
}

const reflect = async (h) => {
	await h.events.session_start?.({ reason: "startup" }, h.ctx);
	await h.commands.reflect({}, h.ctx);
};

test("reflection cap: a rejected batch runs one cap tidy inside the 24h cooldown", async () => {
	const h = memoryExtension([FILLER], ADD);
	await withFakeTidy(async ({ calls }) => {
		await reflect(h);
		assert.ok(
			h.notes.some((n) => /memory: reflection failed: .*rules for this scope are \d+ characters \(cap 8000\)/.test(n)),
			`the reflection must hit the cap, got ${JSON.stringify(h.notes)}`,
		);
		await waitFor(() => tidyLog(h).length === 1);
		assert.equal(tidyLog(h)[0].trigger, "cap");
		assert.equal(calls(), 1, "one tidy model call");
	});
});

test("reflection cap: a second cap failure within the hour starts no second cap tidy", async () => {
	const h = memoryExtension([FILLER], ADD);
	await withFakeTidy(async ({ calls }) => {
		await reflect(h);
		await waitFor(() => tidyLog(h).length === 1);
		// The tidy proposed nothing, so the rules stay over the cap and the retried batch fails again.
		await h.commands.reflect({}, h.ctx);
		assert.equal(h.notes.filter((n) => /rules for this scope are \d+ characters \(cap 8000\)/.test(n)).length >= 1, true);
		await delay(800);
		assert.equal(tidyLog(h).length, 1, `no second tidy, got ${JSON.stringify(tidyLog(h).map((r) => r.trigger))}`);
		assert.equal(calls(), 1);
	});
});

test("reflection cap: another store error leaves the scheduled tidy gate alone", async () => {
	const h = memoryExtension(["짧은 규칙"], JSON.stringify([{ scope: "global", target: "rules:all", action: "replace", old: "없는 줄", text: "x", reason: "r" }]));
	await withFakeTidy(async ({ calls }) => {
		await reflect(h);
		assert.ok(h.notes.some((n) => /memory: reflection failed: .*"old" occurs 0 times/.test(n)), JSON.stringify(h.notes));
		await delay(800);
		assert.equal(tidyLog(h).length, 0);
		assert.equal(calls(), 0);
	});
});
