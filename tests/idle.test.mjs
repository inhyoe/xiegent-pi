// Idle marker on the task list, plus usageLine/statusIcon (extensions/xiegent-task/render.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { idleFor, statusIcon, usageLine } from "../extensions/xiegent-task/render.ts";

test("idle marker: shown for a running child silent for a minute or more", () => {
	const now = 1_000_000;
	assert.equal(idleFor({ status: "running", lastEventAt: now - 59_000 }, now), "");
	assert.equal(idleFor({ status: "running", lastEventAt: now - 3 * 60_000 - 5 }, now), "idle 3m");
	assert.equal(idleFor({ status: "completed", lastEventAt: now - 10 * 60_000 }, now), "");
});

test("runChild stamps lastEventAt on every event before dispatch", () => {
	// Source check kept on purpose: neither tests/reload.test.mjs nor tests/mask.test.mjs exercises
	// lastEventAt, and idleFor is only truthful if runChild stamps it before the per-event dispatch.
	// runChild lives in index.ts and is moving to child-run.ts, so both sources are checked.
	const read = (name) => {
		const url = new URL(`../extensions/xiegent-task/${name}`, import.meta.url);
		return fs.existsSync(url) ? fs.readFileSync(url, "utf8") : "";
	};
	assert.match(read("index.ts") + read("child-run.ts"), /state\.lastEventAt = Date\.now\(\);\s*if \(ev\.type === "tool_execution_start"\)/);
});

const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, toolCalls: 0, genMs: 0, dups: 0 };

test("usageLine: turns, tools, tokens, rate, route and verify marks", () => {
	const s = {
		status: "completed",
		usage: { ...emptyUsage, input: 12_000, output: 3_000, cacheRead: 50_000, cost: 0.0123, turns: 3, toolCalls: 7, genMs: 60_000, dups: 2, verify: "ok" },
		route: "simple 0.82",
		model: "m/x",
		startedAt: 1_000,
		endedAt: 61_000,
	};
	assert.equal(usageLine(s), "3 turns · 7 tools · ↑12k · ↓3.0k · 50 tok/s · dup 2 · jev:ok · route:simple 0.82 · R50k · $0.0123 · 1m00s · m/x");
	assert.equal(usageLine({ status: "queued", usage: emptyUsage }), "");
});

test("statusIcon: one marker per status", () => {
	const fg = (color, text) => `${color}:${text}`;
	assert.equal(statusIcon({ status: "queued" }, fg), "muted:○");
	assert.equal(statusIcon({ status: "running" }, fg), "warning:⏳");
	assert.equal(statusIcon({ status: "completed" }, fg), "success:✓");
	assert.equal(statusIcon({ status: "cancelled" }, fg), "muted:⊘");
	assert.equal(statusIcon({ status: "error" }, fg), "error:✗");
});
