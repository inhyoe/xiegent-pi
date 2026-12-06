// Per-tool timing for one child run (extensions/xiegent-task/child-run.ts, render.ts): every tool
// call's count and total per tool name, the 5 slowest calls, and the compact line in task_output and
// the completion notification. The events go through runChild's real JSONL parser (a fake RPC child),
// and the summary must survive far more tool calls than MAX_ITEMS_KEPT trims from state.items.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { MAX_ITEMS_KEPT, TOOL_ARG_SUMMARY_MAX, TOOL_NAMES_KEPT, TOOL_NAME_MAX, TOOL_OTHER, createChildState, emptyToolTiming, recordToolTiming, runChild, toolArgSummary } from "../extensions/xiegent-task/child-run.ts";
import { fmtDuration, slowestToolLine, timingLines, toolTimeLine } from "../extensions/xiegent-task/render.ts";
import { tmpDir } from "./tmp.mjs";

const harness = tmpDir("xg-tool-timing-");

// Fake RPC child: one prompt answers with N tool executions (start/end pairs, durationMs taken from
// the call list) and then settles. TOOLS:<ms,ms,...> drives the calls; names alternate bash/edit.
// A SECRET prompt emits one bash call whose command carries a github-token-shaped string.
const fake = path.join(harness, "fake-timing-pi.mjs");
fs.writeFileSync(
	fake,
	[
		'let buf = "";',
		'const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
		'const token = "ghp_" + "a".repeat(30);',
		'const call = (id, name, args, ms) => {',
		'  emit({ type: "tool_execution_start", toolCallId: id, toolName: name, args });',
		'  emit({ type: "tool_execution_end", toolCallId: id, toolName: name, args, result: {}, isError: false, durationMs: ms });',
		"};",
		"const answer = (cmd) => {",
		'  emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });',
		'  const text = String(cmd.message);',
		'  if (text.includes("HANG")) emit({ type: "tool_execution_start", toolCallId: "h1", toolName: "bash", args: { command: "npm test" } });',
		'  if (text.includes("HANG")) return; // never ended: the hard timeout kills the child mid-call',
		'  if (text.includes("SECRET")) call("s1", "bash", { command: \'curl -H "authorization: bearer \' + token + \'"\' }, 4200);',
		'  const m = /TOOLS:([0-9,]+)/.exec(text);',
		'  const calls = (m ? m[1].split(",") : []).map(Number).map((ms, i) => ({ name: i % 2 === 0 ? "bash" : "edit", ms }));',
		'  calls.forEach((c, i) => call("c" + i, c.name, c.name === "bash" ? { command: "echo " + i } : { path: "src/f" + i + ".ts" }, c.ms));',
		'  const parts = [{ type: "text", text: "done" }, ...calls.map((c, i) => ({ type: "toolCall", name: c.name, arguments: c.name === "bash" ? { command: "echo " + i } : { path: "src/f" + i + ".ts" } }))];',
		'  const message = { role: "assistant", content: parts, stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'  emit({ type: "message_end", message });',
		'  emit({ type: "agent_settled", aborted: false });',
		"};",
		'process.stdin.on("data", (d) => {',
		"  buf += d.toString();",
		"  let i;",
		'  while ((i = buf.indexOf("\\n")) >= 0) {',
		"    const line = buf.slice(0, i); buf = buf.slice(i + 1);",
		"    if (!line.trim()) continue;",
		"    let cmd; try { cmd = JSON.parse(line); } catch { continue; }",
		'    if (cmd.type === "prompt") answer(cmd);',
		"  }",
		"});",
		'process.stdin.on("end", () => process.exit(0));',
		"",
	].join("\n"),
);

async function run(prompt, specOver = {}, runOpts) {
	const spec = { label: "timing", target: "agent:backend", prompt, systemPrompt: "s", tools: ["bash"], cwd: harness, timeoutMs: 20_000, ...specOver };
	const state = createChildState(spec);
	const prev = process.argv[1];
	process.argv[1] = fake;
	try {
		await runChild(spec, state, 4, undefined, () => {}, runOpts);
	} finally {
		process.argv[1] = prev;
	}
	return state;
}

test("per-tool timing counts every call and totals its wall time", async () => {
	const state = await run("TOOLS:1000,500,2000,300");
	assert.equal(state.status, "completed");
	assert.deepEqual(state.toolTiming.byTool, { bash: { count: 2, totalMs: 3000 }, edit: { count: 2, totalMs: 800 } });
	assert.equal(toolTimeLine(state.toolTiming), "bash 2x 3s, edit 2x 800ms");
});

test("the 5 slowest calls are kept in descending order with their argument summary", async () => {
	const state = await run("TOOLS:60000,100,200,300,400,500");
	assert.deepEqual(
		state.toolTiming.slowest.map((c) => [c.name, c.arg, c.ms]),
		[
			["bash", "echo 0", 60_000],
			["edit", "src/f5.ts", 500],
			["bash", "echo 4", 400],
			["edit", "src/f3.ts", 300],
			["bash", "echo 2", 200],
		],
	);
	assert.equal(slowestToolLine(state.toolTiming), 'bash "echo 0" 1m, edit "src/f5.ts" 500ms, bash "echo 4" 400ms, edit "src/f3.ts" 300ms, bash "echo 2" 200ms');
});

test("a secret-looking argument is masked in the slowest-call summary", async () => {
	const state = await run("SECRET");
	const call = state.toolTiming.slowest[0];
	assert.equal(call.name, "bash");
	assert.equal(call.ms, 4200);
	assert.equal(call.arg.includes(`ghp_${"a".repeat(30)}`), false, `secret leaked: ${call.arg}`);
	assert.match(call.arg, /REDACTED:github-token/);
});

test("the timing summary survives far beyond MAX_ITEMS_KEPT tool calls", async () => {
	const durs = Array.from({ length: 100 }, (_, i) => 10 + i);
	const state = await run(`TOOLS:${durs.join(",")}`);
	assert.equal(MAX_ITEMS_KEPT, 60);
	assert.equal(state.items.length, MAX_ITEMS_KEPT, "state.items is still trimmed");
	assert.equal(state.usage.toolCalls, 100);
	assert.equal(state.toolTiming.byTool.bash.count, 50);
	assert.equal(state.toolTiming.byTool.edit.count, 50);
	assert.equal(state.toolTiming.byTool.bash.totalMs, durs.filter((_, i) => i % 2 === 0).reduce((a, b) => a + b, 0));
	assert.equal(state.toolTiming.byTool.edit.totalMs, durs.filter((_, i) => i % 2 === 1).reduce((a, b) => a + b, 0));
	assert.deepEqual(state.toolTiming.slowest.map((c) => c.ms), [109, 108, 107, 106, 105]);
});

test("a tool call the hard timeout cut off is still counted, at the time it ran", async () => {
	let clock = 10_000;
	const timers = [];
	let buf = "";
	let fired = false;
	const state = await run(
		"HANG",
		{ timeoutMs: 500 },
		{
			now: () => clock,
			setTimer: (fn, ms) => {
				const h = { fn, at: clock + ms };
				timers.push(h);
				return h;
			},
			clearTimer: (h) => {
				const i = timers.indexOf(h);
				if (i >= 0) timers.splice(i, 1);
			},
			// Advance past run start before the child's tool_execution_start arrives so tool duration
			// (380 ms) is distinct from whole-run duration (500 ms).
			onRunStart: () => {
				clock = 10_120;
			},
			spawnFn: (cmd, args, options) => {
				const child = spawn(cmd, args, options);
				child.stdout.on("data", (chunk) => {
					if (fired) return;
					buf += chunk.toString();
					const idx = buf.indexOf('"tool_execution_start"');
					if (idx >= 0 && buf.indexOf("\n", idx) >= 0) {
						fired = true;
						setImmediate(() => {
							clock = 10_500;
							for (const h of [...timers]) {
								if (h.at <= clock) {
									const i = timers.indexOf(h);
									if (i >= 0) timers.splice(i, 1);
									h.fn();
								}
							}
						});
					}
				});
				return child;
			},
		},
	);
	assert.equal(state.status, "error");
	assert.match(state.error, /timed out/);
	assert.equal(state.toolTiming.byTool.bash.count, 1);
	assert.equal(state.toolTiming.byTool.bash.totalMs, 380);
	assert.equal(state.endedAt - state.startedAt, 500);
	assert.equal(state.toolTiming.slowest[0].ms, 380);
	assert.equal(state.toolTiming.slowest[0].arg, "npm test");
});

test("timingLines: one compact line for tools plus the model time already in usage", () => {
	const s = {
		status: "completed",
		items: [],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 2, toolCalls: 44, genMs: 24 * 60_000 + 40_000, dups: 0 },
		toolTiming: {
			byTool: { bash: { count: 32, totalMs: 4 * 60_000 + 10_000 }, edit: { count: 12, totalMs: 3000 } },
			slowest: [{ name: "bash", arg: "npm test", ms: 51_000 }],
		},
	};
	assert.equal(timingLines(s), 'tools: bash 32x 4m10s, edit 12x 3s; slowest: bash "npm test" 51s; model 24m40s');
	assert.equal(fmtDuration(820), "820ms");
	assert.equal(fmtDuration(60_000), "1m");
	const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, toolCalls: 0, genMs: 0, dups: 0 };
	assert.equal(timingLines({ status: "queued", items: [], usage: empty }), undefined);
});

test("an argument summary is at most TOOL_ARG_SUMMARY_MAX characters including the ellipsis", () => {
	const long = toolArgSummary({ command: "x".repeat(160) });
	assert.equal(long.length, TOOL_ARG_SUMMARY_MAX);
	assert.ok(long.endsWith("..."));
	const exact = toolArgSummary({ command: "y".repeat(TOOL_ARG_SUMMARY_MAX) });
	assert.equal(exact, "y".repeat(TOOL_ARG_SUMMARY_MAX), "a summary that fits is not cut");
});

test("byTool stays bounded: new names past TOOL_NAMES_KEPT are summed under (other), totals kept", () => {
	const t = emptyToolTiming();
	for (let i = 0; i < 10_000; i++) recordToolTiming(t, `unknown_${i}`, {}, 2);
	const keys = Object.keys(t.byTool);
	assert.equal(keys.length, TOOL_NAMES_KEPT + 1, "kept names plus one (other) bucket");
	assert.equal(t.byTool[TOOL_OTHER].count, 10_000 - TOOL_NAMES_KEPT);
	const calls = Object.values(t.byTool).reduce((n, e) => n + e.count, 0);
	const ms = Object.values(t.byTool).reduce((n, e) => n + e.totalMs, 0);
	assert.equal(calls, 10_000, "no call is lost");
	assert.equal(ms, 20_000, "no time is lost");
	assert.ok(JSON.stringify(t).length < 10_000, "state size stays small");
	// A name seen before the cap keeps its own bucket after it.
	recordToolTiming(t, "unknown_0", {}, 1);
	assert.equal(t.byTool.unknown_0.count, 2);
});

test("byTool keys are cut to TOOL_NAME_MAX and a __proto__ name never touches the prototype", () => {
	const t = emptyToolTiming();
	recordToolTiming(t, "n".repeat(500), {}, 1);
	assert.ok(Object.keys(t.byTool).every((k) => k.length <= TOOL_NAME_MAX));
	recordToolTiming(t, "__proto__", {}, 1);
	assert.equal(Object.getPrototypeOf(t.byTool), Object.prototype);
	assert.ok(Object.prototype.hasOwnProperty.call(t.byTool, "__proto__"));
	assert.equal(({}).count, undefined, "Object.prototype is not polluted");
});
