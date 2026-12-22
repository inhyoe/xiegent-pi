// `/colab-gpu` (extensions/xiegent-ux/colab-status/index.ts; private design notes
// 2.6, U5, F13): the pi command with Xiegent-Agy's skill name. Driven through the real extension factory with a
// fake pi that keeps registered commands, a fake ctx.ui (setStatus, notify, confirm, setWidget), a fake fetch and
// a fake spawn. Covers: lead-only registration, no session file, on, off with confirm yes/no, `status` (no dialog),
// blocked (429), no UI, `up` already running, bad arguments, a session replaced mid-check, a throwing fetch, a
// throwing notify, and argument completion. Every seam is a factory argument; no environment variable is written.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { COLAB_GPU_COMMAND, COLAB_GPU_USAGE, COLAB_UP_TEXT, colabSessionDisplayPath, colabStatusExtension, colabUnconfiguredNotice } from "../extensions/xiegent-ux/colab-status/index.ts";
import { colabStatusLine, getColabOnlineBus, resetColabOnlineBusForTest } from "../extensions/shared/colab-client.ts";
import { tmpDir } from "./tmp.mjs";

const KEY = "secret-tok-456";
const tmp = tmpDir("xg-colab-gpu-cmd-");
const LOG = path.join(tmp, "csearch-up.log");
const OFF_LINE = "GPU 연결 안 됨 · 판정 Jev, 검색 로컬";
const BLOCKED_LINE = "GPU 연결 막힘 · colab down 후 up 필요";
let seq = 0;

function home(session) {
	const dir = path.join(tmp, `home${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	if (session !== undefined) fs.writeFileSync(path.join(dir, "colab_session.json"), JSON.stringify(session));
	return dir;
}

/** The notice for a missing session file under `dir`, spelled the way #92 shows it: ~/ with forward slashes under home. */
function unconfigured(dir) {
	const abs = path.join(dir, "colab_session.json");
	const rel = path.relative(os.homedir(), abs);
	const shown = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join("/")}` : abs;
	return `Colab 미설정 (${shown} 없음) · Colab GPU를 쓸 수 없습니다`;
}
const expandHome = (shown) => (shown.startsWith("~/") ? path.join(os.homedir(), ...shown.slice(2).split("/")) : shown);

const validSession = (over = {}) => ({ session_name: "colab-l4", base_url: "http://127.0.0.1:8091", api_key: KEY, idle_stop_min: 45, ...over });

function fakePi() {
	const handlers = new Map();
	const commands = new Map();
	const api = {
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand: (name, options) => void commands.set(name, options),
		registerTool: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async () => {},
		sendUserMessage: () => {},
	};
	return { api, handlers, commands };
}

function fakeUiCtx({ confirm = async () => true, hasUI = true, notifyThrows = false } = {}) {
	const statuses = [];
	const notes = [];
	const confirms = [];
	const widgets = [];
	const ctx = {
		cwd: tmp,
		hasUI,
		ui: {
			setStatus: (k, t) => void statuses.push([k, t]),
			notify: (text, type) => {
				if (notifyThrows) throw new Error("stale ctx");
				notes.push([text, type]);
			},
			setWidget: (k, f, o) => void widgets.push([k, f, o]),
			confirm: async (title, msg) => {
				confirms.push([title, msg]);
				return confirm(title, msg);
			},
		},
	};
	return { ctx, statuses, notes, confirms, widgets };
}

function fakeSpawn() {
	const calls = [];
	const children = [];
	const spawn = (cmd, args, opts) => {
		calls.push([cmd, args, opts]);
		const child = new EventEmitter();
		child.pid = 4321;
		child.kill = () => {};
		children.push(child);
		return child;
	};
	return { spawn, calls, children };
}

const refused = async () => {
	throw new Error("connect ECONNREFUSED 127.0.0.1:8091");
};
const healthy = (idle) => async () => new Response(JSON.stringify({ status: "ok", idle_seconds: idle }), { status: 200 });
const counted = (impl) => {
	const f = async (...a) => {
		f.calls += 1;
		return impl(...a);
	};
	f.calls = 0;
	return f;
};
const settle = () => new Promise((r) => setTimeout(r, 0));

/** Loads the extension with no session_start (the command must work on its own); `session: null` writes no file. */
function load({ session = validSession(), fetch = refused, env = {}, store = {}, sp = fakeSpawn(), vanish = false } = {}) {
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const dir = home(session ?? undefined);
	const pi = fakePi();
	// `vanish`: csearch was installed when the extension loaded (so the command registers), then the file is gone.
	if (vanish) fs.writeFileSync(path.join(dir, "install.json"), JSON.stringify({ version: 1 }));
	colabStatusExtension({ csearchHome: dir, fetch, bus, intervalMs: 60_000, env, store, spawn: sp.spawn, logPath: LOG, csearchScript: "C:/tools/csearch/csearch.py" })(pi.api);
	if (vanish) fs.rmSync(path.join(dir, "install.json"));
	return { pi, dir, sp, bus, command: pi.commands.get(COLAB_GPU_COMMAND) };
}

test("#132: English Colab status and widget don't start a GPU; only explicit confirmation may start", async () => {
	const env = { PI_CODING_AGENT_DIR: home() };
	fs.writeFileSync(path.join(env.PI_CODING_AGENT_DIR, "xiegent-ui.json"), JSON.stringify({ version: 1, language: "en" }));
	const { command, sp } = load({ env });
	assert.match(command.description, /ask before starting/);
	const u = fakeUiCtx({ confirm: async () => "yes" });
	await command.handler("status", u.ctx);
	assert.deepEqual(u.notes, [["GPU disconnected · Jev checks, local search", "info"]]);
	assert.deepEqual(u.statuses, [["colab-gpu", u.notes[0][0]]]);
	assert.equal(u.confirms.length, 0);
	const widget = u.widgets.at(-1)[1]({});
	assert.deepEqual(widget.render(200), ["▶ Start GPU (click)"]);
	await command.handler("", u.ctx);
	assert.deepEqual(u.confirms, [["Start GPU", "Start the Colab GPU? If Colab refuses, it continues in your browser. This uses Colab compute units (CU)."]]);
	assert.match(u.notes.at(-1)[0], /^GPU was not started/);
	assert.equal(sp.calls.length, 0);
	const yes = fakeUiCtx({ confirm: async () => true });
	await command.handler("", yes.ctx);
	assert.equal(yes.confirms.length, 1);
	assert.equal(sp.calls.length, 1);
	assert.deepEqual(yes.notes, [["GPU starting… (PID 4321) · Log: " + LOG, "info"]]);
	assert.deepEqual(widget.render(500), ["GPU starting… (Log: " + LOG + ")"]);
	sp.children[0].emit("close", 1);
	assert.deepEqual(widget.render(500), ["GPU start failed · click to retry (Log: " + LOG + ")"]);
});

test("#132: English Colab usage and missing-session messages are local and do not prompt or start", async () => {
	const env = { PI_CODING_AGENT_DIR: home() };
	fs.writeFileSync(path.join(env.PI_CODING_AGENT_DIR, "xiegent-ui.json"), JSON.stringify({ version: 1, language: "en" }));
	const fetch = counted(healthy(60));
	const { command, sp, dir } = load({ env, session: null, fetch, vanish: true });
	const u = fakeUiCtx();
	await command.handler("unknown", u.ctx);
	await command.handler("", u.ctx);
	assert.match(u.notes[0][0], /^Usage: \/colab-gpu .*\/colab-gpu status/);
	assert.deepEqual(u.notes[1], ["Colab is not configured (missing " + colabSessionDisplayPath(dir) + ") · Colab GPU unavailable", "warning"]);
	assert.equal(fetch.calls, 0);
	assert.equal(u.confirms.length, 0);
	assert.equal(sp.calls.length, 0);
});

test("the lead registers /colab-gpu with a description; a task child registers no command", () => {
	const lead = load();
	assert.equal(COLAB_GPU_COMMAND, "colab-gpu");
	assert.equal(typeof lead.command?.handler, "function");
	assert.match(lead.command.description, /GPU/);
	for (const depth of ["1", "2"]) {
		const child = load({ env: { PI_TASK_DEPTH: depth } });
		assert.equal(child.pi.commands.size, 0, `PI_TASK_DEPTH=${depth}`);
	}
});

test("csearch not set up (no session file, no install.json): /colab-gpu is not registered; a configured home still registers it", () => {
	const plain = load({ session: null });
	assert.equal(plain.pi.commands.size, 0);
	assert.equal(plain.command, undefined);
	assert.equal(load({ session: validSession() }).pi.commands.size, 1);
});

test("registered while csearch was installed, then the files vanish: agy-aligned unconfigured warning on /colab-gpu and status, empty badge, no request/dialog/spawn", async () => {
	for (const arg of ["", "status"]) {
		const fetch = counted(healthy(60));
		const { command, pi, sp, dir } = load({ session: null, fetch, vanish: true });
		const u = fakeUiCtx();
		for (const h of pi.handlers.get("session_start") ?? []) await h({ type: "session_start" }, u.ctx);
		await command.handler(arg, u.ctx);
		assert.deepEqual(u.notes, [[unconfigured(dir), "warning"]], arg);
		assert.equal(fetch.calls, 0, arg);
		assert.equal(u.confirms.length, 0, arg);
		assert.equal(sp.calls.length, 0, arg);
		assert.deepEqual(u.statuses, [["colab-gpu", undefined]], arg);
		for (const h of pi.handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown" }, u.ctx);
	}
	// Calling /colab-gpu directly without session_start still warns without touching the badge.
	const fetch = counted(healthy(60));
	const { command, sp, dir } = load({ session: null, fetch, vanish: true });
	const u = fakeUiCtx();
	await command.handler("status", u.ctx);
	assert.deepEqual(u.notes, [[unconfigured(dir), "warning"]]);
	assert.deepEqual(u.statuses, []);
	assert.equal(fetch.calls, 0);
	assert.equal(u.confirms.length, 0);
	assert.equal(sp.calls.length, 0);
});

test("#92 the unconfigured notice names the session file that was actually checked, not a fixed ~/.csearch", async () => {
	// csearchHome is the same seam CSEARCH_HOME feeds (colab-client resolveCsearchHome): a folder outside ~/.csearch.
	const { command, dir } = load({ session: null, vanish: true });
	const u = fakeUiCtx();
	await command.handler("status", u.ctx);
	assert.equal(u.notes.length, 1);
	const [text] = u.notes[0];
	const shown = /^Colab 미설정 \((.+) 없음\) · Colab GPU를 쓸 수 없습니다$/.exec(text)?.[1];
	assert.ok(shown, text);
	assert.ok(!text.includes("~/.csearch/"), `must not point at ~/.csearch when the file checked is under ${dir}: ${text}`);
	assert.equal(expandHome(shown), path.join(dir, "colab_session.json"), text);
});

test("#92 colabSessionDisplayPath: ~/ with forward slashes under home, absolute outside it", () => {
	const H = path.join(tmp, "fake-home");
	assert.equal(colabSessionDisplayPath(path.join(H, ".csearch"), H), "~/.csearch/colab_session.json");
	assert.equal(colabSessionDisplayPath(path.join(H, "a", "b"), H), "~/a/b/colab_session.json");
	const outside = path.join(tmp, "elsewhere", ".csearch");
	assert.equal(colabSessionDisplayPath(outside, H), path.join(outside, "colab_session.json"));
	// A sibling whose name only starts with the home's name is not under it.
	assert.equal(colabSessionDisplayPath(`${H}2`, H), path.join(`${H}2`, "colab_session.json"));
	assert.equal(colabUnconfiguredNotice(path.join(H, ".csearch"), H), "Colab 미설정 (~/.csearch/colab_session.json 없음) · Colab GPU를 쓸 수 없습니다");
});

test("on: the badge and the report show the remaining minutes; nothing asks or spawns", async () => {
	const { command, sp, bus } = load({ fetch: healthy(780) });
	const u = fakeUiCtx();
	await command.handler("", u.ctx);
	assert.deepEqual(u.statuses, [["colab-gpu", "GPU 켜짐 · 유휴 반납까지 32분"]]);
	assert.deepEqual(u.notes, [["GPU 켜짐 · 유휴 반납까지 32분", "info"]]);
	assert.equal(u.confirms.length, 0);
	assert.equal(sp.calls.length, 0);
	assert.equal(bus.isOnline, true);
	assert.ok(!JSON.stringify([u.statuses, u.notes]).includes(KEY));
});

test("off + yes: the button's confirm dialog, one `uv run --script csearch.py up`, a running report with pid and log", async () => {
	const store = {};
	const { command, sp } = load({ store });
	const u = fakeUiCtx({ confirm: async () => true });
	await command.handler("", u.ctx);
	// The badge: the off line from the check, then the shared starting line with the pid once `up` runs (U1).
	const starting = colabStatusLine({ state: "starting", pid: 4321 }, { platform: "pi" });
	assert.equal(starting, "GPU 켜는 중… (PID 4321)");
	assert.deepEqual(u.statuses, [["colab-gpu", OFF_LINE], ["colab-gpu", starting]]);
	assert.deepEqual(u.confirms, [["GPU 켜기", "Colab GPU를 켤까요? 거절되면 브라우저에서 이어서 켭니다. (Colab CU 사용)"]]);
	assert.equal(sp.calls.length, 1);
	assert.equal(sp.calls[0][0], "uv");
	assert.deepEqual(sp.calls[0][1], ["run", "--script", "C:/tools/csearch/csearch.py", "up", "--gpu-first", "L4", "--web-fallback"]);
	assert.equal(sp.calls[0][2].shell, false);
	assert.deepEqual(u.notes.at(-1), [`${starting} · 로그: ${LOG}`, "info"]);
	assert.equal(store.upState, "running");

	// A second /colab-gpu while `up` runs: no request, no dialog, no second spawn, the same running report.
	const again = fakeUiCtx();
	await command.handler("", again.ctx);
	assert.equal(again.confirms.length, 0);
	assert.equal(sp.calls.length, 1);
	assert.deepEqual(again.notes, [[`${starting} · 로그: ${LOG}`, "info"]]);
	sp.children[0].emit("close", 1);
	await settle();
	assert.equal(store.upState, "failed");
	// A failed start puts the badge back on the failure line at once, not at the next poll.
	assert.deepEqual(again.statuses.at(-1), ["colab-gpu", OFF_LINE]);
});

test("U1: every badge line is the shared colabStatusLine output for pi, and a poll during `up` keeps the starting line", async () => {
	const pi = (status) => colabStatusLine(status, { platform: "pi" });
	const cases = [
		{ name: "on", fetch: healthy(780), session: validSession(), want: pi({ state: "on", remainingMin: 32 }) },
		{ name: "off", fetch: refused, session: validSession(), want: pi({ state: "off" }) },
		{ name: "blocked", fetch: refused, session: validSession({ tunnel_error: "ssh-429-already-active" }), want: pi({ state: "blocked" }) },
	];
	for (const { name, fetch, session, want } of cases) {
		const { command } = load({ fetch, session });
		const u = fakeUiCtx();
		await command.handler("status", u.ctx);
		assert.deepEqual(u.statuses, [["colab-gpu", want]], name);
	}
	assert.equal(pi({ state: "off" }), OFF_LINE);
	assert.equal(pi({ state: "blocked" }), BLOCKED_LINE);
	// Released: the last success says the idle limit has passed.
	const now = Date.now();
	const released = load({ fetch: refused, store: { lastOk: { atMs: now - 46 * 60_000, idleSeconds: 0, idleStopMin: 45 } } });
	const r = fakeUiCtx();
	await released.command.handler("status", r.ctx);
	assert.deepEqual(r.statuses, [["colab-gpu", pi({ state: "released", idleStopMin: 45 })]]);
	assert.equal(r.statuses[0][1], "GPU 반납됨(45분 유휴) · csearch up으로 켜기");

	// While `up` runs, a failed poll shows the starting line (with the pid), not the off line, and the button keeps its log path.
	const store = {};
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const dir = home(validSession());
	const p = fakePi();
	const sp = fakeSpawn();
	colabStatusExtension({ csearchHome: dir, fetch: refused, bus, intervalMs: 60_000, env: {}, store, spawn: sp.spawn, logPath: LOG, csearchScript: "C:/tools/csearch/csearch.py" })(p.api);
	const u = fakeUiCtx({ confirm: async () => true });
	await p.commands.get(COLAB_GPU_COMMAND).handler("", u.ctx);
	for (const h of p.handlers.get("session_start") ?? []) await h({ type: "session_start" }, u.ctx);
	await settle();
	assert.deepEqual(u.statuses.at(-1), ["colab-gpu", pi({ state: "starting", pid: 4321 })]);
	const widget = [...u.widgets].reverse().find(([, f]) => typeof f === "function");
	assert.deepEqual(widget[1]({ requestRender: () => {} }).render(200), [`${pi({ state: "starting" })} (로그: ${LOG})`]);
	for (const h of p.handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown" }, u.ctx);
	sp.children[0].emit("close", 1);
	await settle();
});

test("/colab-gpu status tracks the browser watchdog, not the previous CLI idle time", async () => {
	const session = validSession({ kind: "browser", idle_stop_min: 30, gpu: "A100" });
	const store = { lastOk: { atMs: 0, idleSeconds: 0, idleStopMin: 30 } };
	let fetchStatus = refused;
	const { command, dir } = load({ session, store, fetch: (...args) => fetchStatus(...args) });
	const u = fakeUiCtx();
	await command.handler("status", u.ctx);
	assert.deepEqual(u.statuses.at(-1), ["colab-gpu", OFF_LINE]);

	fetchStatus = healthy(29 * 60 + 1);
	await command.handler("status", u.ctx);
	assert.deepEqual(u.statuses.at(-1), ["colab-gpu", "GPU: A100 켜짐 · 브라우저 런타임 · 유휴 반납까지 0분"]);
	fetchStatus = refused;
	await command.handler("status", u.ctx);
	assert.deepEqual(u.statuses.at(-1), ["colab-gpu", "GPU 반납됨(30분 유휴) · csearch up으로 켜기"]);

	const file = path.join(dir, "colab_session.json");
	fs.writeFileSync(file, JSON.stringify({ ...session, idle_stop_min: 0 }));
	fetchStatus = healthy(29 * 60 + 1);
	await command.handler("status", u.ctx);
	assert.deepEqual(u.statuses.at(-1), ["colab-gpu", "GPU: A100 켜짐 · 브라우저 런타임 · 자동 반납 없음"]);
	fs.writeFileSync(path.join(dir, "install.json"), JSON.stringify({ version: 1 }));
	fs.rmSync(file);
	fetchStatus = refused;
	await command.handler("status", u.ctx);
	assert.deepEqual(u.statuses.at(-1), ["colab-gpu", OFF_LINE]);
});

test("off + yes, but the log file cannot be opened: the report says it failed, not that it is starting", async () => {
	const blocker = path.join(tmp, `a-file-${++seq}`);
	fs.writeFileSync(blocker, "not a folder");
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const dir = home(validSession());
	const pi = fakePi();
	const sp = fakeSpawn();
	const store = {};
	const logPath = path.join(blocker, "sub", "up.log");
	colabStatusExtension({ csearchHome: dir, fetch: refused, bus, intervalMs: 60_000, env: {}, store, spawn: sp.spawn, logPath, csearchScript: "C:/tools/csearch/csearch.py" })(pi.api);
	const u = fakeUiCtx({ confirm: async () => true });
	await pi.commands.get(COLAB_GPU_COMMAND).handler("", u.ctx);
	assert.equal(u.confirms.length, 1);
	assert.equal(sp.calls.length, 0);
	assert.equal(store.upState, "failed");
	assert.deepEqual(u.notes.at(-1), [`GPU 켜기 실패 · 로그: ${logPath}`, "warning"]);
});

test("off + no (or a throwing dialog): nothing spawns and the report says the GPU stayed off", async () => {
	for (const confirm of [async () => false, async () => undefined, async () => { throw new Error("dialog closed"); }]) {
		const { command, sp } = load();
		const u = fakeUiCtx({ confirm });
		await command.handler("", u.ctx);
		assert.equal(u.confirms.length, 1);
		assert.equal(sp.calls.length, 0);
		assert.deepEqual(u.notes.at(-1), [`GPU를 켜지 않았습니다 · ${OFF_LINE}`, "info"]);
	}
});

test("`status` (any case, padded) only reports: no dialog, no spawn", async () => {
	for (const arg of ["status", " STATUS ", "Status"]) {
		const { command, sp } = load();
		const u = fakeUiCtx();
		await command.handler(arg, u.ctx);
		assert.equal(u.confirms.length, 0, arg);
		assert.equal(sp.calls.length, 0, arg);
		assert.deepEqual(u.notes, [[OFF_LINE, "info"]], arg);
	}
});

test("blocked (csearch recorded the 429): the same dialog as off, since `csearch up` clears the stale ssh slot", async () => {
	// Yes: one `up`, like off (2026-12-08: a stale 429 used to leave no way out but a manual down + up).
	{
		const { command, sp } = load({ session: validSession({ tunnel_error: "ssh-429-already-active" }) });
		const u = fakeUiCtx({ confirm: async () => true });
		await command.handler("", u.ctx);
		assert.deepEqual(u.statuses[0], ["colab-gpu", BLOCKED_LINE]);
		assert.deepEqual(u.confirms, [["GPU 켜기", "Colab GPU를 켤까요? 거절되면 브라우저에서 이어서 켭니다. (Colab CU 사용)"]]);
		assert.equal(sp.calls.length, 1);
		assert.deepEqual(sp.calls[0][1], ["run", "--script", "C:/tools/csearch/csearch.py", "up", "--gpu-first", "L4", "--web-fallback"]);
	}
	// No: nothing spawns and the report keeps the blocked line.
	{
		const { command, sp } = load({ session: validSession({ tunnel_error: "ssh-429-already-active" }) });
		const u = fakeUiCtx({ confirm: async () => false });
		await command.handler("", u.ctx);
		assert.equal(u.confirms.length, 1);
		assert.equal(sp.calls.length, 0);
		assert.deepEqual(u.notes.at(-1), [`GPU를 켜지 않았습니다 · ${BLOCKED_LINE}`, "info"]);
	}
	// `status` and no interactive UI only report it, as a warning: no dialog, no spawn.
	for (const [arg, hasUI] of [["status", true], ["", false]]) {
		const { command, sp } = load({ session: validSession({ tunnel_error: "ssh-429-already-active" }) });
		const u = fakeUiCtx({ hasUI });
		await command.handler(arg, u.ctx);
		assert.deepEqual(u.notes, [[BLOCKED_LINE, "warning"]], `${arg} ${hasUI}`);
		assert.equal(u.confirms.length, 0);
		assert.equal(sp.calls.length, 0);
	}
});

test("no interactive UI (print/RPC mode): the off line is reported and no dialog is opened", async () => {
	const { command, sp } = load();
	const u = fakeUiCtx({ hasUI: false });
	await command.handler("", u.ctx);
	assert.deepEqual(u.notes, [[OFF_LINE, "info"]]);
	assert.equal(u.confirms.length, 0);
	assert.equal(sp.calls.length, 0);
});

test("other arguments print the usage and do nothing else", async () => {
	for (const arg of ["up", "on", "--force", "status now", "상태", "status\nup", "\u0000", "x".repeat(40_000)]) {
		const fetch = counted(healthy(60));
		const { command, sp } = load({ fetch });
		const u = fakeUiCtx();
		await command.handler(arg, u.ctx);
		assert.deepEqual(u.notes, [[COLAB_GPU_USAGE, "warning"]], JSON.stringify(arg.slice(0, 20)));
		assert.equal(fetch.calls, 0);
		assert.equal(u.confirms.length, 0);
		assert.equal(sp.calls.length, 0);
	}
});

test("a session replaced while the check runs: the stale result is not shown and nothing is asked", async () => {
	let release;
	const slow = () => new Promise((resolve) => (release = () => resolve(new Response(JSON.stringify({ status: "ok", idle_seconds: 60 }), { status: 200 }))));
	const { command, pi } = load({ fetch: slow });
	const u = fakeUiCtx();
	const running = command.handler("", u.ctx);
	await settle();
	for (const h of pi.handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown" }, u.ctx);
	release();
	await running;
	assert.deepEqual(u.statuses, []);
	assert.deepEqual(u.notes, []);
	assert.equal(u.confirms.length, 0);
});

test("a fetch that throws is the off case; a throwing notify never escapes the handler", async () => {
	const throwing = async () => {
		throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
	};
	const a = load({ fetch: throwing });
	const u = fakeUiCtx({ hasUI: false });
	await a.command.handler("status", u.ctx);
	assert.deepEqual(u.notes, [[OFF_LINE, "info"]]);

	const b = load({ fetch: healthy(60) });
	const broken = fakeUiCtx({ notifyThrows: true });
	await assert.doesNotReject(() => b.command.handler("", broken.ctx));
	await assert.doesNotReject(() => b.command.handler("bad arg", broken.ctx));
	await assert.doesNotReject(() => b.command.handler("", null));
});

test("argument completion offers only `status`", () => {
	const { command } = load();
	assert.deepEqual(command.getArgumentCompletions(""), [{ value: "status", label: "status" }]);
	assert.deepEqual(command.getArgumentCompletions("st"), [{ value: "status", label: "status" }]);
	assert.deepEqual(command.getArgumentCompletions("ST"), [{ value: "status", label: "status" }]);
	assert.equal(command.getArgumentCompletions("up"), null);
});

test("F13: the pi colab-gpu skill names no agy tool and sends the user to /colab-gpu and the button", () => {
	const skill = fs.readFileSync(new URL("../skills/colab-gpu/SKILL.md", import.meta.url), "utf8");
	for (const agyOnly of ["colab_gpu_", "xiegent_xiegent", "ask_question", "call_mcp_tool"]) assert.ok(!skill.includes(agyOnly), agyOnly);
	assert.match(skill, /^name: colab-gpu$/m);
	// Pin the English procedure and the literal user-facing control labels.
	assert.ok(skill.includes("# Check and start a Colab GPU"));
	assert.ok(skill.includes("## Procedure"));
	assert.ok(skill.includes("`/colab-gpu`") && skill.includes("`/colab-gpu status`"));
	assert.ok(skill.includes(COLAB_UP_TEXT), "the button text the widget shows");
	assert.ok(skill.includes(BLOCKED_LINE));
	assert.ok(skill.includes("\"GPU 켜기\""), "the confirm dialog title");
});
