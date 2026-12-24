// The GPU button after `csearch down` (extensions/xiegent-ux/colab-status/index.ts): `csearch down` deletes
// colab_session.json, and the badge, the below-editor button and `/colab-gpu` all used to treat that as
// "Colab not set up", so the GPU could not be turned on again from pi. With csearch installed (install.json
// in the csearch home) and no session file, the off line and the button show and `/colab-gpu` asks and starts
// `csearch up`, still without a network request. Real extension factory, fake pi/ctx/fetch/spawn.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { COLAB_GPU_COMMAND, COLAB_UP_WIDGET_KEY, colabStatusExtension } from "../extensions/xiegent-ux/colab-status/index.ts";
import { getColabOnlineBus, resetColabOnlineBusForTest } from "../extensions/shared/colab-client.ts";
import { tmpDir } from "./tmp.mjs";

const OFF_LINE = "GPU 연결 안 됨 · 판정 Jev, 검색 로컬";
const tmp = tmpDir("xg-colab-installed-");
let seq = 0;

/** A csearch home with install.json and no colab_session.json (the state `csearch down` leaves). */
function installedHome() {
	const dir = path.join(tmp, `home${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "install.json"), JSON.stringify({ version: 1, script: "C:/tools/csearch/csearch.py" }));
	return dir;
}

function wire(dir) {
	const handlers = new Map();
	const commands = new Map();
	const pi = {
		on: (event, handler) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerCommand: (name, options) => void commands.set(name, options),
	};
	let fetchCalls = 0;
	const fetch = async () => {
		fetchCalls += 1;
		throw new Error("no request is expected");
	};
	const spawns = [];
	const spawn = (cmd, args, opts) => {
		spawns.push([cmd, args]);
		const child = new EventEmitter();
		child.pid = 4321;
		child.kill = () => {};
		return child;
	};
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	colabStatusExtension({ csearchHome: dir, fetch, bus, intervalMs: 60_000, env: {}, store: {}, spawn, logPath: path.join(dir, "up.log"), csearchScript: "C:/tools/csearch/csearch.py" })(pi);
	return { handlers, commands, spawns, fetchCalls: () => fetchCalls };
}

function uiCtx(confirmAnswer = true) {
	const statuses = [];
	const widgets = [];
	const notes = [];
	const confirms = [];
	const ctx = {
		hasUI: true,
		ui: {
			setStatus: (k, t) => void statuses.push([k, t]),
			setWidget: (k, f, o) => void widgets.push([k, f, o]),
			notify: (text, type) => void notes.push([text, type]),
			confirm: async (title, msg) => {
				confirms.push([title, msg]);
				return confirmAnswer;
			},
		},
	};
	return { ctx, statuses, widgets, notes, confirms };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test("installed csearch without a session file: session_start shows the off line and the GPU button, with no request", async () => {
	const w = wire(installedHome());
	const u = uiCtx();
	for (const h of w.handlers.get("session_start")) await h({ type: "session_start" }, u.ctx);
	await settle();
	assert.deepEqual(u.statuses.at(-1), ["colab-gpu", OFF_LINE]);
	const button = u.widgets.find(([k, f]) => k === COLAB_UP_WIDGET_KEY && typeof f === "function");
	assert.ok(button, JSON.stringify(u.widgets.map(([k]) => k)));
	assert.deepEqual(button[2], { placement: "belowEditor" });
	assert.equal(w.fetchCalls(), 0);
	for (const h of w.handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown" }, u.ctx);
});

test("installed csearch without a session file: /colab-gpu asks, then starts csearch up, with no request", async () => {
	const w = wire(installedHome());
	const u = uiCtx(true);
	await w.commands.get(COLAB_GPU_COMMAND).handler("", u.ctx);
	assert.equal(u.confirms.length, 1);
	assert.equal(w.spawns.length, 1);
	assert.deepEqual(w.spawns[0], ["uv", ["run", "--script", "C:/tools/csearch/csearch.py", "up", "--gpu-first", "L4", "--web-fallback"]]);
	assert.equal(w.fetchCalls(), 0);
});

test("a csearch home with neither install.json nor a session file registers no /colab-gpu (plain pi)", () => {
	const dir = path.join(tmp, `home${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	assert.equal(wire(dir).commands.size, 0);
	assert.equal(wire(installedHome()).commands.has(COLAB_GPU_COMMAND), true);
});

test("installed csearch without a session file: /colab-gpu status only reports the off line", async () => {
	const w = wire(installedHome());
	const u = uiCtx(true);
	await w.commands.get(COLAB_GPU_COMMAND).handler("status", u.ctx);
	assert.deepEqual(u.notes, [[OFF_LINE, "info"]]);
	assert.equal(u.confirms.length, 0);
	assert.equal(w.spawns.length, 0);
	assert.equal(w.fetchCalls(), 0);
});
