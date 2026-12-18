import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { tmpDir } from "./tmp.mjs";

function extension(t, { language = "ko", append = "ok", selective } = {}) {
	const root = tmpDir("memory-signal-");
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	const bridge = Symbol.for("xiegent.memory");
	const previous = globalThis[bridge];
	t.after(() => {
		process.env.PI_CODING_AGENT_DIR = agentDir;
		if (previous === undefined) delete globalThis[bridge];
		else globalThis[bridge] = previous;
	});
	process.env.PI_CODING_AGENT_DIR = root;
	fs.writeFileSync(path.join(root, "xiegent-ui.json"), JSON.stringify({ version: 1, language }));
	fs.writeFileSync(path.join(root, "xiegent-memory.json"), JSON.stringify({
		reflection: { selective }, tidy: { enabled: false }, recall: { enabled: false },
	}));
	const notices = [];
	const commands = new Map();
	const handlers = new Map();
	const runs = [];
	const pi = {
		branch: [],
		on: (name, handler) => handlers.set(name, handler),
		registerTool() {},
		registerCommand: (name, command) => commands.set(name, command),
		appendEntry(customType, data) {
			if (append === "throws") throw new Error("read only");
			this.branch.push({ type: "custom", id: `entry-${this.branch.length}`, customType, data });
		},
	};
	if (append === "missing") delete pi.appendEntry;
	xiegentMemory(pi, {
		memoryHome: path.join(root, "memory"), env: { XIEGENT_WORKLOG: "off" },
		reflectionRunner: async () => { runs.push("reflection"); return "[]"; },
		wikiRunner: async () => { runs.push("wiki"); return "[]"; },
	});
	const ctx = { cwd: root, ui: { notify: (text) => notices.push(text) }, sessionManager: { getBranch: () => pi.branch } };
	const memory = commands.get("memory");
	async function run(args) {
		await memory.handler(args, ctx);
		return notices.pop();
	}
	const fire = (type, event = {}) => handlers.get(type)({ type, ...event }, ctx);
	t.after(() => fire("session_shutdown"));
	async function settleLookup(error = false) {
		await fire("session_start", { reason: "startup" });
		pi.branch.push({ type: "message", id: "question", message: { role: "user", content: "config.ts 파일은 어디에 있어?" } });
		for (let i = 0; i < 25; i++) {
			const id = `read-${i}`;
			const call = { type: "toolCall", name: "read", id, arguments: { path: `src/${i}.ts` } };
			const isError = error && i === 0;
			const content = [{ type: "text", text: isError ? "not found" : "source line\n".repeat(16) }];
			pi.branch.push(
				{ type: "message", id: `call-${i}`, message: { role: "assistant", content: [call] } },
				{ type: "message", id: `result-${i}`, message: { role: "toolResult", toolCallId: id, toolName: "read", isError, content } },
			);
			await fire("tool_execution_end", { toolCallId: id, toolName: "read", isError, result: { content } });
		}
		await fire("agent_settled");
		await t.waitFor(() => assert.ok(runs.includes("wiki")));
		return runs;
	}
	return { pi, ctx, memory, run, settleLookup, notices };
}

const recall = (id) => ({ type: "custom", id, customType: "xiegent-memory:recall", data: { lines: ["notice"] } });

test("/memory feedback rates the latest notice and stats follow the active branch", async (t) => {
	const { pi, run, memory } = extension(t);
	pi.branch.push(recall("first"), recall("last"));
	assert.match(await run("feedback helpful"), /기록했습니다/);
	assert.deepEqual(pi.branch.at(-1).data, { recallId: "last", rating: "helpful" });
	assert.match(await run("stats"), /검색 알림 묶음: 2.*도움: 1.*미평가: 1/s);
	pi.branch = [];
	assert.match(await run("stats"), /검색 알림 묶음: 0/);
	assert.match(await run("feedback repeated"), /없습니다/);
	assert.match(memory.description, /\/memory stats/);
	assert.match(memory.description, /\/memory feedback helpful\|irrelevant\|repeated/);
});

test("25 successful reads for a location defer reflection silently, not wiki", async (t) => {
	const { settleLookup, notices, run } = extension(t);
	assert.deepEqual(await settleLookup(), ["wiki"]);
	assert.deepEqual(notices, []);
	assert.match(await run("stats"), /선별 보류: 1/);
});

test("reflection.selective false restores reflection for the same lookup", async (t) => {
	const { settleLookup, run } = extension(t, { selective: false });
	assert.deepEqual(await settleLookup(), ["reflection", "wiki"]);
	assert.match(await run("stats"), /선별 보류: 0/);
});

test("one failed read keeps reflection and wiki due", async (t) => {
	const { settleLookup, run } = extension(t);
	assert.deepEqual(await settleLookup(true), ["reflection", "wiki"]);
	assert.match(await run("stats"), /선별 보류: 0/);
});

for (const append of ["missing", "throws"]) {
	test(`appendEntry ${append}: no false feedback success, deferral still lets wiki run`, async (t) => {
		const { pi, settleLookup, run } = extension(t, { append, language: "en" });
		assert.deepEqual(await settleLookup(), ["wiki"]);
		pi.branch.push(recall("latest"));
		assert.match(await run("feedback helpful"), /Could not record feedback/);
		assert.match(await run("stats"), /Unrated: 1.*Selective deferrals: 0/s);
	});
}

test("invalid arguments show usage; unrelated commands never read the branch", async (t) => {
	const { pi, ctx, run } = extension(t, { language: "en" });
	pi.branch.push(recall("latest"));
	for (const args of ["feedback", "feedback helpful extra", "stats extra"]) {
		assert.match(await run(args), /Usage: \/memory stats/);
	}
	assert.equal(pi.branch.length, 1);
	ctx.sessionManager.getBranch = () => assert.fail("unexpected branch read");
	assert.match(await run("tidy"), /tidy is disabled/);
	for (const args of ["", "statsmore", "feedbacks"]) assert.match(await run(args), /## global rules/);
});
