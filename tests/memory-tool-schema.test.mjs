// The memory tool's argument schema. search scans every note and never reads `target`, yet the schema
// once required it, so `memory({action:"search", text})` failed pi's validation ("target: missing",
// 7 times in one week of lead sessions). Every case registers the REAL factory on a fake pi and runs
// the arguments through pi's own validateToolArguments before calling execute.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { ensureRepo } from "../extensions/xiegent-memory/store.ts";
import { CONSENT_STATE_KEY } from "../extensions/xiegent-memory/consent.ts";
import { tmpDir } from "./tmp.mjs";

const ENV_KEYS = ["PI_TASK_DEPTH", "PI_CODING_AGENT_DIR", "XIEGENT_MEMORY_HOME", "XIEGENT_MEMORY_CONSENT"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	delete globalThis[CONSENT_STATE_KEY];
	delete globalThis[Symbol.for("xiegent.memory")];
});

function memoryTool() {
	const home = path.join(tmpDir("xmemschema-"), "memory");
	fs.mkdirSync(home, { recursive: true });
	ensureRepo(home);
	const agentDir = tmpDir("xmemschema-agent-");
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));
	process.env.XIEGENT_MEMORY_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = "0";
	delete process.env.XIEGENT_MEMORY_CONSENT;
	const tools = new Map();
	xiegentMemory({
		on: () => () => {},
		registerTool: (t) => tools.set(t.name, t),
		registerCommand: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
	});
	const tool = tools.get("memory");
	assert.ok(tool, "the factory registers the memory tool");
	const ctx = {
		cwd: tmpDir("xmemschema-work-"),
		hasUI: false,
		ui: { notify: () => {}, confirm: async () => true },
		sessionManager: { getBranch: () => [], getSessionId: () => "s1", getSessionFile: () => undefined },
	};
	/** Validates like pi does, then executes; a validation failure throws like it does in pi. */
	const call = async (args) => {
		const params = validateToolArguments(tool, { type: "toolCall", id: "c1", name: "memory", arguments: args });
		return tool.execute("c1", params, undefined, undefined, ctx);
	};
	return { tool, call };
}

const textOf = (res) => res.content.map((c) => c.text ?? "").join("");

test("search without target passes pi's validation and returns a search answer", async () => {
	const { call } = memoryTool();
	const res = await call({ action: "search", text: "anything" });
	assert.equal(textOf(res), "No matching notes.");
});

test("search with a target still works (target is ignored, as before)", async () => {
	const { call } = memoryTool();
	const res = await call({ action: "search", target: "rules:all", text: "anything" });
	assert.equal(textOf(res), "No matching notes.");
});

test("read, add, replace and remove without target are still refused with the target hint", async () => {
	const { call } = memoryTool();
	for (const args of [
		{ action: "read" },
		{ action: "add", scope: "global", text: "a rule" },
		{ action: "replace", scope: "global", old: "a", text: "b" },
		{ action: "remove", scope: "global", old: "a" },
	]) {
		await assert.rejects(call(args), /bad target "" \(want rules:all\|rules:coding\|rules:review or notes\/<name>\.md\)/, JSON.stringify(args));
	}
});
