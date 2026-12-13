// agy-spec runs after the guard (issue #105, extensions/xiegent-ux/agy-spec): pi calls tool_call handlers extension
// by extension in package.json order and stops at the first block, and xiegent-ux loads before xiegent-guard. So the
// ux part may only judge (block or pass, no write); the long spec is rewritten by the handler xiegent-checkpoint
// registers, which loads after the guard. A call the guard blocks (`/readonly on`, worker-start before
// parallel_plan) must leave the lead's spec file exactly as the lead wrote it.
// Nothing here runs a command: the handlers are called the way pi's ExtensionRunner.emitToolCall calls them.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import xiegentCheckpoint from "../extensions/xiegent-checkpoint/index.ts";
import xiegentGuard from "../extensions/xiegent-guard/index.ts";
import xiegentUx from "../extensions/xiegent-ux/index.ts";
import agySpec from "../extensions/xiegent-ux/agy-spec/index.ts";
import { SPEC_MARKER } from "../extensions/xiegent-ux/agy-spec/limit.ts";
import { resetOrcaWorker } from "../extensions/shared/orca-worker.ts";

// Lead session: the subs read process.env themselves (PI_TASK_DEPTH, XIEGENT_*=off, ORCA_*, XIEGENT_ORCA_BIN).
const SAVED = new Map();
const ENV_KEYS = /^(PI_TASK_|XIEGENT_AGY_SPEC|XIEGENT_CHECKPOINT|XIEGENT_ORCA_WORKER|XIEGENT_PARALLEL_GATE|XIEGENT_ORCA_BIN|ORCA_)/;
for (const key of Object.keys(process.env)) {
	if (ENV_KEYS.test(key)) {
		SAVED.set(key, process.env[key]);
		delete process.env[key];
	}
}

const dirs = [];
function setupOrcaEnv() {
	const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "xg-agy-order-orca-"));
	dirs.push(binDir);
	const fakeBin = path.join(binDir, process.platform === "win32" ? "orca.exe" : "orca");
	fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
	if (process.platform !== "win32") fs.chmodSync(fakeBin, 0o755);
	process.env.ORCA_PANE_KEY = "p1";
	process.env.XIEGENT_ORCA_BIN = fakeBin;
}

afterEach(() => {
	// The guard may still have a short-lived child (git) whose cwd is the folder: Windows refuses to remove it until
	// that child exits, so retry instead of failing the test.
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	resetOrcaWorker();
	delete process.env.XIEGENT_PARALLEL_GATE;
	delete process.env.ORCA_PANE_KEY;
	delete process.env.XIEGENT_ORCA_BIN;
});

after(() => {
	for (const [k, v] of SAVED) process.env[k] = v;
});

/** A spec in the OS temp folder (so the guard may rewrite it), well over the 800-unit limit. */
function longSpec() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xg-agy-order-"));
	dirs.push(dir);
	const p = path.join(dir, "spec.md");
	fs.writeFileSync(p, `${SPEC_MARKER} 순서 시험\n\n## 목표\n- 가드가 막으면 지시서를 바꾸지 않는다.\n\n${"가".repeat(1500)}\n`);
	return { dir, p, bytes: fs.readFileSync(p) };
}

const startCmd = (p) => `orca orchestration worker-start --agent antigravity --model gemini-4-neon-xhigh --task-title "t" --spec-file "${p.replace(/\\/g, "/")}" --json`;

/** One fake pi API per extension, so handler order is per extension the way pi keeps it. */
function fakeApi() {
	const handlers = new Map();
	const commands = new Map();
	return {
		handlers,
		commands,
		api: {
			on: (event, h) => {
				const list = handlers.get(event) ?? [];
				list.push(h);
				handlers.set(event, list);
				return () => {};
			},
			registerTool: () => {},
			registerCommand: (name, o) => void commands.set(name, o),
			registerProvider: () => {},
			registerMessageRenderer: () => {},
			registerFlag: () => {},
			registerShortcut: () => {},
			sendMessage: async () => {},
			sendUserMessage: () => {},
			getActiveTools: () => [],
			getAllTools: () => [],
			setActiveTools: () => {},
		},
	};
}

async function loadInOrder(factories) {
	const exts = [];
	for (const f of factories) {
		const e = fakeApi();
		await f(e.api);
		exts.push(e);
	}
	return exts;
}

/** pi's ExtensionRunner.emitToolCall: extension by extension, handler by handler, the first block wins. */
async function emitToolCall(exts, event, ctx) {
	const ran = [];
	let result;
	for (const [i, e] of exts.entries()) {
		for (const h of e.handlers.get("tool_call") ?? []) {
			ran.push(i);
			const r = await h(event, ctx);
			if (r) {
				result = r;
				if (r.block) return { result, ran };
			}
		}
	}
	return { result, ran };
}

/**
 * The session cwd is the OS temp folder itself, not the spec's folder: the specs are passed by absolute path, and
 * the extensions may start a short-lived git in the cwd, which on Windows keeps a folder from being removed.
 */
function ctxFor() {
	return { cwd: os.tmpdir(), hasUI: false, ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} } };
}

test("[#105] /readonly on: the guard blocks the start and the long spec in temp is left byte for byte, with no .full copy", async () => {
	setupOrcaEnv();
	const { dir, p, bytes } = longSpec();
	// The parallel gate registers before the read-only guard and would block this start first (PR #159 review,
	// finding 6): turn it off so the block seen here is the read-only one.
	process.env.XIEGENT_PARALLEL_GATE = "off";
	const exts = await loadInOrder([xiegentUx, xiegentGuard, xiegentCheckpoint]);
	const readonly = exts[1].commands.get("readonly");
	assert.ok(readonly, "xiegent-guard registers /readonly");
	await readonly.handler("on", ctxFor(dir));

	const { result } = await emitToolCall(exts, { type: "tool_call", toolName: "bash", toolCallId: "c1", input: { command: startCmd(p) } }, ctxFor(dir));
	assert.equal(result?.block, true, "read-only mode blocks the worker start");
	assert.match(result.reason, /^\[guardrails\]/, "the block is the read-only guard's");
	assert.ok(fs.readFileSync(p).equals(bytes), "the spec the lead wrote is unchanged");
	assert.deepEqual(fs.readdirSync(dir), ["spec.md"], "no .full copy is left behind");
});

test("[#105] worker-start before parallel_plan: the gate blocks it and the long spec is unchanged", async () => {
	setupOrcaEnv();
	const { dir, p, bytes } = longSpec();
	delete process.env.XIEGENT_PARALLEL_GATE;
	const exts = await loadInOrder([xiegentUx, xiegentGuard, xiegentCheckpoint]);
	const { result } = await emitToolCall(exts, { type: "tool_call", toolName: "bash", toolCallId: "c2", input: { command: startCmd(p) } }, ctxFor(dir));
	assert.equal(result?.block, true, "the parallel gate blocks a start before parallel_plan");
	assert.match(result.reason, /^\[parallel-gate\]/, "the block is the parallel gate's");
	assert.ok(fs.readFileSync(p).equals(bytes), "a blocked start leaves the spec unchanged");
	assert.deepEqual(fs.readdirSync(dir), ["spec.md"]);
});

test("[#105] the xiegent-ux part only judges: a long temp spec passes unchanged, a long inline --spec is still blocked", async () => {
	setupOrcaEnv();
	const { dir, p, bytes } = longSpec();
	const e = fakeApi();
	agySpec(e.api);
	const [h] = e.handlers.get("tool_call");
	assert.equal(await h({ toolName: "bash", input: { command: startCmd(p) } }, ctxFor(dir)), undefined);
	assert.ok(fs.readFileSync(p).equals(bytes), "the ux check writes nothing");
	assert.deepEqual(fs.readdirSync(dir), ["spec.md"]);
	const blocked = await h({ toolName: "bash", input: { command: `orca orchestration worker-start --agent antigravity --spec "${"x".repeat(900)}"` } }, ctxFor(dir));
	assert.equal(blocked?.block, true);
	assert.match(blocked.reason, /^\[xiegent-agy-spec\]/);
});

test("[#105] with nothing blocking, the spec is rewritten once, by the handler after the guard", async () => {
	setupOrcaEnv();
	const { dir, p } = longSpec();
	// Without the guard in between (its gate would block a start before parallel_plan): ux judges, checkpoint writes.
	const exts = await loadInOrder([xiegentUx, xiegentCheckpoint]);
	const { result, ran } = await emitToolCall(exts, { type: "tool_call", toolName: "bash", toolCallId: "c3", input: { command: startCmd(p) } }, ctxFor(dir));
	assert.equal(result?.block, undefined);
	assert.deepEqual(fs.readdirSync(dir).sort(), ["spec.full.md", "spec.md"]);
	assert.ok(fs.readFileSync(p, "utf8").length <= 300, "the spec is now the short one");
	assert.ok(ran.includes(1), "the checkpoint extension ran a tool_call handler");

	// XIEGENT_AGY_SPEC=off turns both parts off.
	const again = longSpec();
	process.env.XIEGENT_AGY_SPEC = "off";
	try {
		const off = await loadInOrder([xiegentUx, xiegentCheckpoint]);
		await emitToolCall(off, { type: "tool_call", toolName: "bash", toolCallId: "c4", input: { command: startCmd(again.p) } }, ctxFor(again.dir));
		assert.ok(fs.readFileSync(again.p).equals(again.bytes));
	} finally {
		delete process.env.XIEGENT_AGY_SPEC;
	}
});

test("outside Orca or without orca binary installed, agy-spec neither blocks nor rewrites", async () => {
	const longInline = `orca orchestration worker-start --agent antigravity --spec "${"x".repeat(900)}"`;

	// Outside Orca (no ORCA_PANE_KEY) even when XIEGENT_ORCA_BIN points to a valid bin
	setupOrcaEnv();
	delete process.env.ORCA_PANE_KEY;
	const { dir: d1, p: p1, bytes: b1 } = longSpec();
	const extsOutside = await loadInOrder([xiegentUx, xiegentCheckpoint]);
	assert.equal((await emitToolCall(extsOutside, { type: "tool_call", toolName: "bash", toolCallId: "o1", input: { command: startCmd(p1) } }, ctxFor(d1))).result, undefined);
	assert.equal((await emitToolCall(extsOutside, { type: "tool_call", toolName: "bash", toolCallId: "o2", input: { command: longInline } }, ctxFor(d1))).result, undefined);
	assert.ok(fs.readFileSync(p1).equals(b1));

	// Inside Orca pane but XIEGENT_ORCA_BIN="" (not installed)
	process.env.ORCA_PANE_KEY = "p1";
	process.env.XIEGENT_ORCA_BIN = "";
	const { dir: d2, p: p2, bytes: b2 } = longSpec();
	const extsNoBin = await loadInOrder([xiegentUx, xiegentCheckpoint]);
	assert.equal((await emitToolCall(extsNoBin, { type: "tool_call", toolName: "bash", toolCallId: "o3", input: { command: startCmd(p2) } }, ctxFor(d2))).result, undefined);
	assert.equal((await emitToolCall(extsNoBin, { type: "tool_call", toolName: "bash", toolCallId: "o4", input: { command: longInline } }, ctxFor(d2))).result, undefined);
	assert.ok(fs.readFileSync(p2).equals(b2));
});
