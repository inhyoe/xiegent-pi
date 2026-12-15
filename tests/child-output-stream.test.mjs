import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runAgyChild } from "../extensions/xiegent-task/agy-child.ts";
import { registerChildGuards } from "../extensions/xiegent-task/child-guards.ts";
import { createChildState, createSlots, runChild } from "../extensions/xiegent-task/child-run.ts";
import { NARRATION_COPY_SIGNATURE } from "../extensions/xiegent-task/narration.ts";
import { tmpDir } from "./tmp.mjs";

const cwd = tmpDir("xg-output-stream-");
const reply = "Done: 日本語 한국어🙂";
const defaultSpec = { label: "report", prompt: "fixture", systemPrompt: "local", model: "stub/local", target: "agent:backend", cwd, tools: ["read"], timeoutMs: 5000 };
const text = (s) => ({ type: "text", text: s });
const record = (o) => Buffer.from(JSON.stringify(o) + "\n");

function feed(stream, bytes, split) {
	if (!split) { stream.emit("data", bytes); return; }
	// Put a chunk boundary inside the Korean letter as well as the supplementary character.
	const a = bytes.indexOf(Buffer.from("한")) + 1;
	const b = bytes.indexOf(Buffer.from("🙂")) + 2;
	for (const chunk of [bytes.subarray(0, a), bytes.subarray(a, b), bytes.subarray(b)]) stream.emit("data", chunk);
}

function pipeChild(lines, { split = false, agy = false, stderr = "" } = {}) {
	const child = new EventEmitter();
	child.exitCode = null;
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	const close = () => {
		if (child.exitCode !== null) return;
		child.exitCode = 0;
		queueMicrotask(() => child.emit("close", 0));
	};
	const run = () => queueMicrotask(() => {
		for (const [i, line] of lines.entries()) feed(child.stdout, record(line), split && i === 0);
		if (stderr) feed(child.stderr, Buffer.from(stderr), split);
		if (agy) close();
	});
	child.stdin = Object.assign(new EventEmitter(), {
		write(line) { if (JSON.parse(line).type === "prompt") run(); return true; },
		end: agy ? run : close,
	});
	child.kill = () => { close(); return true; };
	return child;
}

async function rpc(content, { split, finalFormat } = {}) {
	const spec = { ...defaultSpec, ...(finalFormat ? { finalFormat } : {}) };
	const lines = [
		{ type: "message_end", message: { role: "assistant", content, stopReason: "stop" } },
		{ type: "agent_settled" },
	];
	return runChild(spec, createChildState(spec), 1, undefined, () => {}, {
		spawnFn: () => pipeChild(lines, { split }),
		slots: createSlots({ maxConcurrent: 1 }),
		codegraphOpts: { baseEnv: {} },
	});
}

test("RPC reports decode identically across UTF-8 pipe boundaries", async () => {
	for (const split of [false, true]) {
		const state = await rpc([text(reply)], { split });
		assert.equal(state.status, "completed");
		assert.equal(state.output, reply);
	}
});

test("RPC final format and output use all genuine final text blocks, not narration copies", async () => {
	const first = "Done: change a.ts\nVerified: 1 pass";
	const last = "Open: none";
	const state = await rpc([text(first), text(last), { ...text("progress only"), textSignature: NARRATION_COPY_SIGNATURE }], {
		finalFormat: "^Done\\b[\\s\\S]*\\nVerified\\b",
	});
	assert.equal(state.status, "completed");
	assert.equal(state.output, `${first}\n${last}`);
	assert.ok(state.items.some((item) => item.type === "text" && item.text === "progress only"));
});

test("the child's final-format guard also excludes narration copies", () => {
	let settle;
	registerChildGuards({ on(name, fn) { if (name === "agent_before_settle") settle = fn; } }, {
		PI_TASK_DEPTH: "1", PI_TASK_FINAL_FORMAT: "^PASS(?:\\n|$)",
	});
	const evaluate = (content) => settle({
		outcome: "completed", entries: [], context: { contextMessages: [{ role: "assistant", content }] },
	});
	const copy = (s) => ({ ...text(s), textSignature: NARRATION_COPY_SIGNATURE });
	assert.equal(evaluate([copy("still checking"), text("PASS"), text("Evidence: check completed")]), undefined);
	assert.equal(evaluate([copy("PASS")]).continue, true, "progress alone does not satisfy the report format");
});

// Only the local script handles /usage. The JSON stream comes from an EventEmitter; no real provider is invoked.
const usageStub = path.join(cwd, "usage-stub.mjs");
fs.writeFileSync(usageStub, `if (!process.argv.includes("/usage")) process.exit(1);
console.log(JSON.stringify({command:{data:{groups:[{name:"Gemini Models",buckets:[{window:"5h",remaining_fraction:1},{window:"weekly",remaining_fraction:1}]}]}}}));`);

async function agy(result, stderr = "") {
	const spec = { ...defaultSpec, target: "category:multimodal", model: "agy/gemini-4-hydrogen-medium" };
	return runAgyChild(spec, createChildState(spec), 1, undefined, () => {}, {
		spawnFn: () => pipeChild([{ event: "result", result }], { split: true, agy: true, stderr }),
		slots: createSlots({ maxConcurrent: 1 }),
		codegraphOpts: { baseEnv: { XIEGENT_AGY_BIN: usageStub } },
	});
}

test("agy decodes chunked report and failure diagnostics with complete UTF-8 characters", async () => {
	const ok = await agy({ status: "SUCCESS", response: reply });
	assert.equal(ok.status, "completed", ok.error);
	assert.equal(ok.output, reply);
	const failed = await agy({ status: "ERROR", error: reply }, reply);
	assert.equal(failed.status, "error");
	assert.ok(failed.error.endsWith(reply), failed.error);
	assert.doesNotMatch(failed.error, /\uFFFD/);
});
