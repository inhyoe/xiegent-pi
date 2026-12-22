// GPU status line (extensions/xiegent-ux/colab-status/index.ts) driven through the real extension
// factory (the group registers it, see tests/extension-groups.test.mjs): a fake pi API and a fake
// ctx.ui.setStatus, a fake fetch,
// and an injected bus/interval. Covers Requirement 2 / Scenarios 2-1 and 2-2: the badge text, the
// remaining-minute clamp, the off->on bus transition with late subscribers, the in-flight 1 rule,
// no request without a session file, no `colab up` (no spawn) on failure, and the child-session guard.
// Every seam is a factory argument; no environment variable is written by these tests.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import colabStatus, { COLAB_STATUS_INTERVAL_MS, colabStatusExtension } from "../extensions/xiegent-ux/colab-status/index.ts";
import { getColabOnlineBus, resetColabOnlineBusForTest, subscribeColabOnline } from "../extensions/shared/colab-client.ts";
import { tmpDir } from "./tmp.mjs";

const KEY = "secret-tok-123";
const tmp = tmpDir("xg-colab-status-");
let seq = 0;

function home(session) {
	// Each fake home starts with a fresh shared lastOk store, unless a test sets the slot up itself
	// after calling home() (the R1 reload/broken-slot tests do exactly that).
	delete globalThis[Symbol.for("xiegent.colab-status.v1")];
	const dir = path.join(tmp, `home${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	if (session !== undefined) fs.writeFileSync(path.join(dir, "colab_session.json"), JSON.stringify(session));
	return dir;
}

const validSession = (over = {}) => ({ session_name: "colab-l4", base_url: "http://127.0.0.1:8091", api_key: KEY, idle_stop_min: 45, ...over });

function fakePi() {
	const handlers = new Map();
	const api = {
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerTool: () => {},
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		registerFlag: () => {},
		registerShortcut: () => {},
		sendMessage: async () => {},
		sendUserMessage: () => {},
	};
	return { api, handlers };
}

/** A ctx whose ui.setStatus records every call, in order. */
function fakeCtx() {
	const statuses = [];
	return {
		ctx: { cwd: tmp, ui: { setStatus: (key, text) => void statuses.push([key, text]), notify: () => {} } },
		statuses,
	};
}

const emit = async (pi, event, ctx) => {
	for (const handler of pi.handlers.get(event) ?? []) await handler({ type: event }, ctx);
};

/** Lets the async refresh settle: the fake fetch resolves in microtasks only. */
const settle = () => new Promise((r) => setTimeout(r, 0));

function fakeFetch(bodies) {
	const calls = [];
	let index = 0;
	const f = async (url, init) => {
		calls.push({ url: String(url), init });
		const body = typeof bodies === "function" ? bodies(index) : bodies[Math.min(index, bodies.length - 1)];
		index += 1;
		return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
	};
	f.calls = calls;
	return f;
}

test("2-1 a healthy tunnel shows the remaining minutes and fires the bus once", async () => {
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const dir = home(validSession());
	const fetcher = fakeFetch([{ status: "ok", idle_seconds: 780 }]);
	const pi = fakePi();
	const { ctx, statuses } = fakeCtx();
	const fired = [];
	const off = subscribeColabOnline((e) => void fired.push(e.remainingMin), { bus });

	colabStatusExtension({ csearchHome: dir, fetch: fetcher, bus, intervalMs: 60_000, env: {} })(pi.api);
	await emit(pi, "session_start", ctx);
	await settle();

	assert.deepEqual(statuses, [["colab-gpu", "GPU 켜짐 · 유휴 반납까지 32분"]]);
	assert.equal(fetcher.calls.length, 1);
	assert.equal(fetcher.calls[0].url, "http://127.0.0.1:8091/health");
	assert.equal(fetcher.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
	assert.equal(fired.length, 1);
	assert.equal(fired[0], 32);
	assert.equal(bus.isOnline, true);
	assert.equal(JSON.stringify(statuses).includes(KEY), false);

	off();
	await emit(pi, "session_shutdown", ctx);
	resetColabOnlineBusForTest(bus);
});

test("2-1 a late subscriber gets the transition, a later poll clamps to 0 with no extra fire", async () => {
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const dir = home(validSession());
	const fetcher = fakeFetch([{ status: "ok", idle_seconds: 780 }, { status: "ok", idle_seconds: 3000 }]);
	const pi = fakePi();
	const { ctx, statuses } = fakeCtx();
	const intervalMs = 20;

	colabStatusExtension({ csearchHome: dir, fetch: fetcher, bus, intervalMs, now: () => 1, env: {} })(pi.api);
	await emit(pi, "session_start", ctx);
	await settle();

	const late = [];
	const offLate = subscribeColabOnline((e) => void late.push(e.remainingMin), { bus });
	await settle();
	assert.deepEqual(late, [32], "the late subscriber replays the missed transition once");

	await new Promise((r) => setTimeout(r, intervalMs * 3));
	await settle();

	assert.deepEqual(statuses[0], ["colab-gpu", "GPU 켜짐 · 유휴 반납까지 32분"]);
	assert.ok(statuses.length >= 2, `ticks kept polling: ${statuses.length}`);
	assert.deepEqual(statuses[statuses.length - 1], ["colab-gpu", "GPU 켜짐 · 유휴 반납까지 0분"]);
	assert.deepEqual(late, [32], "on -> on must not fire the subscriber again");
	assert.ok(fetcher.calls.length >= 2);

	offLate();
	await emit(pi, "session_shutdown", ctx);
	resetColabOnlineBusForTest(bus);
});

test("2-2 no session file: no badge, no request, no timer", async () => {
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const dir = home();
	const fetcher = fakeFetch([{ status: "ok", idle_seconds: 0 }]);
	const pi = fakePi();
	const { ctx, statuses } = fakeCtx();

	colabStatusExtension({ csearchHome: dir, fetch: fetcher, bus, intervalMs: 10, env: {} })(pi.api);
	await emit(pi, "session_start", ctx);
	await new Promise((r) => setTimeout(r, 40));
	await settle();

	assert.deepEqual(statuses, [["colab-gpu", undefined]]);
	assert.equal(fetcher.calls.length, 0);
	assert.equal(bus.isOnline, false);
	await emit(pi, "session_shutdown", ctx);
	resetColabOnlineBusForTest(bus);
});

test("2-2 offline, timeout and a non-finite or negative idle_seconds show the off line without spawning anything", async () => {
	for (const respond of [
		async () => {
			throw new Error("connect ECONNREFUSED 127.0.0.1:8091");
		},
		async () => {
			throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
		},
		async () => new Response(JSON.stringify({ status: "ok", idle_seconds: "NaN" }), { status: 200 }),
		async () => new Response(JSON.stringify({ status: "ok", idle_seconds: -5 }), { status: 200 }),
		// A negative idle time would otherwise grow the badge past idle_stop_min (55분 > 45분).
		async () => new Response(JSON.stringify({ status: "ok", idle_seconds: -600 }), { status: 200 }),
	]) {
		const bus = getColabOnlineBus({});
		resetColabOnlineBusForTest(bus);
		const dir = home(validSession());
		const pi = fakePi();
		const { ctx, statuses } = fakeCtx();
		publishOnce(bus);

		colabStatusExtension({ csearchHome: dir, fetch: respond, bus, intervalMs: 60_000, env: {} })(pi.api);
		await emit(pi, "session_start", ctx);
		await settle();

		assert.deepEqual(statuses, [["colab-gpu", "GPU 연결 안 됨 · 판정 Jev, 검색 로컬"]]);
		assert.equal(bus.isOnline, false);
		assert.equal(bus.lastOnlineEvent, undefined);
		await emit(pi, "session_shutdown", ctx);
		resetColabOnlineBusForTest(bus);
	}
});

test("a tunnel_error recorded by csearch picks the blocked line only while the tunnel is down", async () => {
	const refused = async () => {
		throw new Error("connect ECONNREFUSED 127.0.0.1:8091");
	};
	const healthy = async () => new Response(JSON.stringify({ status: "ok", idle_seconds: 60 }), { status: 200 });
	const cases = [
		// csearch saw `Already-active SSH session (HTTP 429)`: the badge names the fix.
		{ over: { tunnel_error: "ssh-429-already-active" }, respond: refused, want: "GPU 연결 막힘 · colab down 후 up 필요" },
		// A stale code with a working tunnel never hides the online line.
		{ over: { tunnel_error: "ssh-429-already-active" }, respond: healthy, want: "GPU 켜짐 · 유휴 반납까지 44분" },
		// Unknown, malformed or non-string codes fall back to the plain line.
		{ over: { tunnel_error: "something-else" }, respond: refused, want: "GPU 연결 안 됨 · 판정 Jev, 검색 로컬" },
		{ over: { tunnel_error: "SSH-429 <b>" }, respond: refused, want: "GPU 연결 안 됨 · 판정 Jev, 검색 로컬" },
		{ over: { tunnel_error: 429 }, respond: refused, want: "GPU 연결 안 됨 · 판정 Jev, 검색 로컬" },
	];
	for (const { over, respond, want } of cases) {
		const bus = getColabOnlineBus({});
		resetColabOnlineBusForTest(bus);
		const dir = home(validSession(over));
		const pi = fakePi();
		const { ctx, statuses } = fakeCtx();

		colabStatusExtension({ csearchHome: dir, fetch: respond, bus, intervalMs: 60_000, env: {} })(pi.api);
		await emit(pi, "session_start", ctx);
		await settle();

		assert.deepEqual(statuses, [["colab-gpu", want]], JSON.stringify(over));
		assert.ok(!statuses.flat().some((s) => typeof s === "string" && s.includes(KEY)));
		await emit(pi, "session_shutdown", ctx);
		resetColabOnlineBusForTest(bus);
	}
});

/** Marks the bus online so the assertions above also prove the failing poll turned it off again. */
function publishOnce(bus) {
	bus.isOnline = true;
	bus.lastOnlineEvent = { atMs: 0, idleSeconds: 0, idleStopMin: 45, remainingMin: 45 };
}

test("2-1 a poll that overlaps the in-flight one is skipped (one request at a time)", async () => {
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const dir = home(validSession());
	let release;
	const gate = new Promise((r) => void (release = r));
	const calls = [];
	const fetcher = async (url, init) => {
		calls.push({ url: String(url), init });
		await gate;
		return new Response(JSON.stringify({ status: "ok", idle_seconds: 60 }), { status: 200 });
	};
	const pi = fakePi();
	const { ctx, statuses } = fakeCtx();

	colabStatusExtension({ csearchHome: dir, fetch: fetcher, bus, intervalMs: 10, env: {} })(pi.api);
	await emit(pi, "session_start", ctx);
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(calls.length, 1, "ticks during the in-flight request send nothing");
	release();
	await settle();
	assert.deepEqual(statuses[0], ["colab-gpu", "GPU 켜짐 · 유휴 반납까지 44분"]);
	// The badge is shown from the single request that was allowed through; further ticks only re-poll.
	assert.ok(statuses.every(([, text]) => text === "GPU 켜짐 · 유휴 반납까지 44분"));

	await emit(pi, "session_shutdown", ctx);
	const after = calls.length;
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(calls.length, after, "session_shutdown clears the timer");
	resetColabOnlineBusForTest(bus);
});

test("2-2 a child session (PI_TASK_DEPTH=1) starts no timer, badge or request", async () => {
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const dir = home(validSession());
	const fetcher = fakeFetch([{ status: "ok", idle_seconds: 780 }]);
	const pi = fakePi();
	const { ctx, statuses } = fakeCtx();

	colabStatusExtension({ csearchHome: dir, fetch: fetcher, bus, intervalMs: 10, env: { PI_TASK_DEPTH: "1" } })(pi.api);
	await emit(pi, "session_start", ctx);
	await new Promise((r) => setTimeout(r, 40));
	await settle();

	assert.deepEqual(statuses, []);
	assert.equal(fetcher.calls.length, 0);
	assert.equal(bus.isOnline, false);
	await emit(pi, "session_shutdown", ctx);
	resetColabOnlineBusForTest(bus);
});

test("8-1 the online badge appends the CU estimate from the session file", async () => {
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const checkedAt = "2026-11-23T00:31:05Z";
	const nowMs = Date.parse(checkedAt) + 2 * 3600_000;
	const dir = home(validSession({ cu_balance: 912.32, cu_rate_per_hour: 1.94, cu_checked_at: checkedAt }));
	const fetcher = fakeFetch([{ status: "ok", idle_seconds: 120 }]);
	const pi = fakePi();
	const { ctx, statuses } = fakeCtx();

	colabStatusExtension({ csearchHome: dir, fetch: fetcher, bus, intervalMs: 60_000, now: () => nowMs, env: {} })(pi.api);
	await emit(pi, "session_start", ctx);
	await settle();

	assert.deepEqual(statuses, [["colab-gpu", "GPU 켜짐 · 유휴 반납까지 43분 · CU 약 908 (1.94/h)"]]);
	await emit(pi, "session_shutdown", ctx);
	resetColabOnlineBusForTest(bus);
});

/** First poll succeeds with `idleSeconds`, every later poll is refused; `now` is mutable. */
function okThenRefused(idleSeconds) {
	let calls = 0;
	return async () => {
		calls += 1;
		if (calls === 1) return new Response(JSON.stringify({ status: "ok", idle_seconds: idleSeconds }), { status: 200 });
		throw new Error("connect ECONNREFUSED 127.0.0.1:8091");
	};
}

test("8-3 a failure past the idle-return point shows the released line; 8-4 well before it stays offline", async () => {
	for (const { idleSeconds, advanceMs, want } of [
		// Under a minute left at the last success (2650s idle of 2700s), failing 2 minutes later.
		{ idleSeconds: 2650, advanceMs: 120_000, want: "GPU 반납됨(45분 유휴) · csearch up으로 켜기" },
		// 30 minutes left at the last success: a plain connection failure.
		{ idleSeconds: 900, advanceMs: 0, want: "GPU 연결 안 됨 · 판정 Jev, 검색 로컬" },
	]) {
		const bus = getColabOnlineBus({});
		resetColabOnlineBusForTest(bus);
		const dir = home(validSession());
		let nowMs = 1_000_000;
		const pi = fakePi();
		const { ctx, statuses } = fakeCtx();

		colabStatusExtension({ csearchHome: dir, fetch: okThenRefused(idleSeconds), bus, intervalMs: 10, now: () => nowMs, env: {} })(pi.api);
		await emit(pi, "session_start", ctx);
		await settle();
		assert.equal(statuses[0][1].startsWith("GPU 켜짐"), true, `online first: ${statuses[0][1]}`);
		nowMs += advanceMs;
		await new Promise((r) => setTimeout(r, 50));
		await settle();
		assert.deepEqual(statuses[statuses.length - 1], ["colab-gpu", want]);
		assert.equal(bus.isOnline, false);
		await emit(pi, "session_shutdown", ctx);
		resetColabOnlineBusForTest(bus);
	}
});

test("8-5 a 429 tunnel record wins over the released estimate", async () => {
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const dir = home(validSession({ tunnel_error: "ssh-429-already-active" }));
	let nowMs = 1_000_000;
	const pi = fakePi();
	const { ctx, statuses } = fakeCtx();

	colabStatusExtension({ csearchHome: dir, fetch: okThenRefused(2650), bus, intervalMs: 10, now: () => nowMs, env: {} })(pi.api);
	await emit(pi, "session_start", ctx);
	await settle();
	nowMs += 120_000;
	await new Promise((r) => setTimeout(r, 50));
	await settle();

	assert.deepEqual(statuses[statuses.length - 1], ["colab-gpu", "GPU 연결 막힘 · colab down 후 up 필요"]);
	await emit(pi, "session_shutdown", ctx);
	resetColabOnlineBusForTest(bus);
});

// ---- R1/R2/R3: shared lastOk store, belowEditor up button, click+confirm spawn ----

const STORE_KEY = Symbol.for("xiegent.colab-status.v1");
const LOG = path.join(tmp, "csearch-up.log");

/** A ctx with hasUI, setWidget recording (factory kept, latest component built on demand) and confirm. */
function fakeUiCtx({ confirm = async () => true, hasUI = true } = {}) {
	const statuses = [];
	const widgets = []; // [key, factory|undefined, options]
	const confirms = [];
	const ctx = {
		cwd: tmp,
		hasUI,
		ui: {
			setStatus: (k, t) => void statuses.push([k, t]),
			notify: () => {},
			setWidget: (k, f, o) => void widgets.push([k, f, o]),
			confirm: async (title, msg) => {
				confirms.push([title, msg]);
				return confirm(title, msg);
			},
		},
	};
	const component = () => {
		const last = [...widgets].reverse().find(([, f]) => typeof f === "function");
		return last ? last[1]({ requestRender: () => {} }, { fg: (_c, t) => t }) : undefined;
	};
	const widgetShown = () => widgets.length > 0 && typeof widgets[widgets.length - 1][1] === "function";
	return { ctx, statuses, widgets, confirms, component, widgetShown };
}

function fakeSpawn() {
	const calls = [];
	const children = [];
	const spawn = (cmd, args, opts) => {
		calls.push([cmd, args, opts]);
		const child = new EventEmitter();
		child.killed = false;
		child.kill = () => void (child.killed = true);
		children.push(child);
		return child;
	};
	return { spawn, calls, children };
}

const refused = async () => {
	throw new Error("connect ECONNREFUSED 127.0.0.1:8091");
};
const clickLeft = { type: "click", button: "left", x: 0, y: 0 };

async function startUpWidget({ store, confirm, hasUI, fetchImpl = refused, extOpts = {}, ui } = {}) {
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const dir = home(validSession(extOpts.sessionOver ?? {}));
	const pi = fakePi();
	const u = ui ?? fakeUiCtx({ confirm, hasUI });
	const sp = fakeSpawn();
	colabStatusExtension({
		csearchHome: dir,
		fetch: fetchImpl,
		bus,
		intervalMs: 60_000,
		env: {},
		store,
		spawn: sp.spawn,
		logPath: LOG,
		csearchScript: "C:/tools/csearch/csearch.py",
		...(extOpts.upTimeoutMs !== undefined ? { upTimeoutMs: extOpts.upTimeoutMs } : {}),
	})(pi.api);
	await emit(pi, "session_start", u.ctx);
	await settle();
	return { bus, dir, pi, u, sp };
}

test("R2/R3 click+confirm runs uv csearch up once, widget shows running, double click is ignored", async () => {
	const store = {};
	const { pi, u, sp, bus } = await startUpWidget({ store });
	assert.equal(u.widgetShown(), true);
	assert.equal(u.widgets[0][2]?.placement, "belowEditor");
	assert.deepEqual(u.component().render(80), ["▶ GPU 켜기 (클릭)"]);
	const comp = u.component();
	comp.handleMouse(clickLeft);
	await settle();
	await settle();
	assert.deepEqual(u.confirms, [["GPU 켜기", "Colab GPU를 켤까요? 거절되면 브라우저에서 이어서 켭니다. (Colab CU 사용)"]]);
	assert.equal(sp.calls.length, 1);
	assert.equal(sp.calls[0][0], "uv");
	assert.deepEqual(sp.calls[0][1], ["run", "--script", "C:/tools/csearch/csearch.py", "up", "--gpu-first", "L4", "--web-fallback"]);
	assert.equal(sp.calls[0][2].shell, false);
	assert.equal(sp.calls[0][2].windowsHide, true);
	assert.deepEqual(u.component().render(200), [`GPU 켜는 중… (로그: ${LOG})`]);
	// Clicking again while running: no second confirm, no second spawn.
	u.component().handleMouse(clickLeft);
	comp.handleMouse(clickLeft);
	await settle();
	assert.equal(u.confirms.length, 1);
	assert.equal(sp.calls.length, 1);
	// Non-left / non-click events never confirm.
	sp.children[0].emit("close", 1);
	await settle();
	u.component().handleMouse({ type: "click", button: "right", x: 0, y: 0 });
	u.component().handleMouse({ type: "press", button: "left", x: 0, y: 0 });
	await settle();
	assert.equal(u.confirms.length, 1);
	await emit(pi, "session_shutdown", u.ctx);
	resetColabOnlineBusForTest(bus);
});

test("R3 exit 0 re-checks health at once and ok hides the widget", async () => {
	let n = 0;
	const fetchImpl = async () => {
		n += 1;
		if (n === 1) throw new Error("refused");
		return new Response(JSON.stringify({ status: "ok", idle_seconds: 60 }), { status: 200 });
	};
	const { pi, u, sp, bus } = await startUpWidget({ store: {}, fetchImpl });
	u.component().handleMouse(clickLeft);
	await settle();
	await settle();
	sp.children[0].emit("close", 0);
	await settle();
	await settle();
	assert.deepEqual(u.statuses[u.statuses.length - 1], ["colab-gpu", "GPU 켜짐 · 유휴 반납까지 44분"]);
	assert.equal(u.widgetShown(), false, "widget cleared with setWidget(key, undefined)");
	await emit(pi, "session_shutdown", u.ctx);
	resetColabOnlineBusForTest(bus);
});

test("R3 spawn ENOENT, exit 1 and timeout show the failure line and allow retry", async () => {
	for (const mode of ["error", "exit1", "timeout"]) {
		const { pi, u, sp, bus } = await startUpWidget({ store: {}, extOpts: { upTimeoutMs: 30 } });
		u.component().handleMouse(clickLeft);
		await settle();
		await settle();
		assert.equal(sp.calls.length, 1, mode);
		if (mode === "error") sp.children[0].emit("error", Object.assign(new Error("spawn uv ENOENT"), { code: "ENOENT" }));
		if (mode === "exit1") sp.children[0].emit("close", 1);
		if (mode === "timeout") await new Promise((r) => setTimeout(r, 60));
		await settle();
		if (mode === "timeout") assert.equal(sp.children[0].killed, true);
		assert.deepEqual(u.component().render(200), [`GPU 켜기 실패 · 다시 클릭 (로그: ${LOG})`], mode);
		// Retry click spawns again.
		u.component().handleMouse(clickLeft);
		await settle();
		await settle();
		assert.equal(sp.calls.length, 2, mode);
		sp.children[1].emit("close", 1);
		await settle();
		await emit(pi, "session_shutdown", u.ctx);
		resetColabOnlineBusForTest(bus);
	}
});

test("R3 confirm false or throwing confirm spawns nothing", async () => {
	for (const confirm of [
		async () => false,
		async () => {
			throw new Error("no ui");
		},
	]) {
		const { pi, u, sp, bus } = await startUpWidget({ store: {}, confirm });
		u.component().handleMouse(clickLeft);
		await settle();
		await settle();
		assert.equal(u.confirms.length, 1);
		assert.equal(sp.calls.length, 0);
		assert.deepEqual(u.component().render(80), ["▶ GPU 켜기 (클릭)"]);
		await emit(pi, "session_shutdown", u.ctx);
		resetColabOnlineBusForTest(bus);
	}
});

test("R2 widget on every failure with UI, the 429 blocked line too; hidden for hasUI false / child", async () => {
	// 429 blocked line: the button shows, since `csearch up` clears a stale ssh slot with --force (2026-12-08).
	{
		const { pi, u, bus } = await startUpWidget({ store: {}, extOpts: { sessionOver: { tunnel_error: "ssh-429-already-active" } } });
		assert.deepEqual(u.statuses[0], ["colab-gpu", "GPU 연결 막힘 · colab down 후 up 필요"]);
		assert.equal(u.widgetShown(), true);
		assert.deepEqual(u.component().render(80), ["▶ GPU 켜기 (클릭)"]);
		await emit(pi, "session_shutdown", u.ctx);
		resetColabOnlineBusForTest(bus);
	}
	// hasUI false: no widget.
	{
		const { pi, u, bus } = await startUpWidget({ store: {}, hasUI: false });
		assert.equal(u.widgetShown(), false);
		await emit(pi, "session_shutdown", u.ctx);
		resetColabOnlineBusForTest(bus);
	}
	// Child session: nothing at all.
	{
		const bus = getColabOnlineBus({});
		resetColabOnlineBusForTest(bus);
		const dir = home(validSession());
		const pi = fakePi();
		const u = fakeUiCtx();
		colabStatusExtension({ csearchHome: dir, fetch: refused, bus, intervalMs: 60_000, env: { PI_TASK_DEPTH: "1" }, store: {}, spawn: fakeSpawn().spawn, logPath: LOG })(pi.api);
		await emit(pi, "session_start", u.ctx);
		await settle();
		assert.deepEqual(u.widgets, []);
		await emit(pi, "session_shutdown", u.ctx);
		resetColabOnlineBusForTest(bus);
	}
});

test("R1 a second module copy shares lastOk through the globalThis slot (reload keeps released line)", async () => {
	delete globalThis[STORE_KEY];
	try {
		const bus = getColabOnlineBus({});
		resetColabOnlineBusForTest(bus);
		const dir = home(validSession());
		let nowMs = 2_000_000;
		const okFetch = async () => new Response(JSON.stringify({ status: "ok", idle_seconds: 2650 }), { status: 200 });
		const pi1 = fakePi();
		const u1 = fakeUiCtx();
		colabStatusExtension({ csearchHome: dir, fetch: okFetch, bus, intervalMs: 60_000, now: () => nowMs, env: {} })(pi1.api);
		await emit(pi1, "session_start", u1.ctx);
		await settle();
		assert.ok(u1.statuses[0][1].startsWith("GPU 켜짐"));
		await emit(pi1, "session_shutdown", u1.ctx);
		// /reload: a fresh module copy (own closure state), same process/globalThis.
		nowMs += 120_000;
		const copy = await import("../extensions/xiegent-ux/colab-status/index.ts?copy=1");
		const pi2 = fakePi();
		const u2 = fakeUiCtx();
		copy.colabStatusExtension({ csearchHome: dir, fetch: refused, bus, intervalMs: 60_000, now: () => nowMs, env: {} })(pi2.api);
		await emit(pi2, "session_start", u2.ctx);
		await settle();
		assert.deepEqual(u2.statuses[u2.statuses.length - 1], ["colab-gpu", "GPU 반납됨(45분 유휴) · csearch up으로 켜기"]);
		await emit(pi2, "session_shutdown", u2.ctx);
		resetColabOnlineBusForTest(bus);
	} finally {
		delete globalThis[STORE_KEY];
	}
});

test("R1/R3 reload during a running up: second copy shows running and cannot spawn again", async () => {
	const store = {};
	const { pi, u, sp, bus, dir } = await startUpWidget({ store });
	u.component().handleMouse(clickLeft);
	await settle();
	await settle();
	assert.equal(sp.calls.length, 1);
	const copy = await import("../extensions/xiegent-ux/colab-status/index.ts?copy=2");
	const pi2 = fakePi();
	const u2 = fakeUiCtx();
	const sp2 = fakeSpawn();
	copy.colabStatusExtension({ csearchHome: dir, fetch: refused, bus, intervalMs: 60_000, env: {}, store, spawn: sp2.spawn, logPath: LOG })(pi2.api);
	await emit(pi2, "session_start", u2.ctx);
	await settle();
	assert.deepEqual(u2.component().render(200), [`GPU 켜는 중… (로그: ${LOG})`]);
	u2.component().handleMouse(clickLeft);
	await settle();
	assert.equal(u2.confirms.length, 0);
	assert.equal(sp2.calls.length, 0);
	sp.children[0].emit("close", 1);
	await settle();
	await emit(pi, "session_shutdown", u.ctx);
	await emit(pi2, "session_shutdown", u2.ctx);
	resetColabOnlineBusForTest(bus);
});

test("R1 a broken globalThis store slot is repaired in place without throwing", async () => {
	for (const broken of [[1, 2], "junk", { lastOk: { atMs: Number.NaN, idleSeconds: 1, idleStopMin: 45 }, upState: "weird" }]) {
		const dir = home(validSession());
		globalThis[STORE_KEY] = broken;
		try {
			const bus = getColabOnlineBus({});
			resetColabOnlineBusForTest(bus);
			const pi = fakePi();
			const u = fakeUiCtx();
			colabStatusExtension({ csearchHome: dir, fetch: refused, bus, intervalMs: 60_000, env: {}, spawn: fakeSpawn().spawn, logPath: LOG })(pi.api);
			await emit(pi, "session_start", u.ctx);
			await settle();
			assert.deepEqual(u.statuses[u.statuses.length - 1], ["colab-gpu", "GPU 연결 안 됨 · 판정 Jev, 검색 로컬"]);
			assert.deepEqual(u.component().render(80), ["▶ GPU 켜기 (클릭)"]);
			await emit(pi, "session_shutdown", u.ctx);
			resetColabOnlineBusForTest(bus);
		} finally {
			delete globalThis[STORE_KEY];
		}
	}
});

test("R3 up finishing after /reload: the invalidated old ctx never throws and the new copy shows the store state", async () => {
	const store = {};
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const dir = home(validSession());
	const pi = fakePi();
	const sp = fakeSpawn();
	// After /reload pi invalidates the old runner: its ctx.hasUI / ctx.ui getters throw.
	let invalid = false;
	const widgets = [];
	const uiObj = {
		setStatus: () => {},
		notify: () => {},
		setWidget: (k, f, o) => void widgets.push([k, f, o]),
		confirm: async () => true,
	};
	const staleCtx = {
		cwd: tmp,
		get hasUI() {
			if (invalid) throw new Error("stale ctx");
			return true;
		},
		get ui() {
			if (invalid) throw new Error("stale ctx");
			return uiObj;
		},
	};
	colabStatusExtension({ csearchHome: dir, fetch: refused, bus, intervalMs: 60_000, env: {}, store, spawn: sp.spawn, logPath: LOG, csearchScript: "C:/tools/csearch/csearch.py" })(pi.api);
	await emit(pi, "session_start", staleCtx);
	await settle();
	const factory = [...widgets].reverse().find(([, f]) => typeof f === "function")[1];
	const comp = factory({ requestRender: () => {} }, { fg: (_c, t) => t });
	comp.handleMouse(clickLeft);
	await settle();
	await settle();
	assert.equal(sp.calls.length, 1);
	// /reload: old copy shuts down, then pi invalidates its ctx; only then does the child finish.
	await emit(pi, "session_shutdown", staleCtx);
	invalid = true;
	assert.doesNotThrow(() => sp.children[0].emit("close", 1));
	await settle();
	assert.doesNotThrow(() => sp.children[0].emit("error", new Error("late")));
	// The new copy reads the shared store: the failed up is its widget line, no second spawn yet.
	const pi2 = fakePi();
	const u2 = fakeUiCtx();
	const sp2 = fakeSpawn();
	colabStatusExtension({ csearchHome: dir, fetch: refused, bus, intervalMs: 60_000, env: {}, store, spawn: sp2.spawn, logPath: LOG })(pi2.api);
	await emit(pi2, "session_start", u2.ctx);
	await settle();
	assert.deepEqual(u2.component().render(200), [`GPU 켜기 실패 · 다시 클릭 (로그: ${LOG})`]);
	assert.equal(sp2.calls.length, 0);
	await emit(pi2, "session_shutdown", u2.ctx);
	resetColabOnlineBusForTest(bus);
});

test("R1/R2 the badge names the session's gpu and the live other sessions; a dead other session leaves the default line as is", async () => {
	const bus = getColabOnlineBus({});
	const otherKey = ["other", "tok", "456"].join("-");
	const other = { session_name: "evalgpu", base_url: "http://127.0.0.1:8092", api_key: otherKey, idle_stop_min: 45, gpu: "A100" };
	const run = async (otherAlive, session) => {
		resetColabOnlineBusForTest(bus);
		const dir = home(session);
		fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
		fs.writeFileSync(path.join(dir, "sessions", "evalgpu.json"), JSON.stringify(other));
		const calls = [];
		const fetcher = async (url, init) => {
			calls.push(String(url));
			if (String(url).startsWith("http://127.0.0.1:8092") && !otherAlive) throw new Error(`down ${otherKey}`);
			return new Response(JSON.stringify({ status: "ok", idle_seconds: 60 }), { status: 200, headers: { "content-type": "application/json" } });
		};
		const pi = fakePi();
		const { ctx, statuses } = fakeCtx();
		colabStatusExtension({ csearchHome: dir, fetch: fetcher, bus, intervalMs: 60_000, env: {} })(pi.api);
		await emit(pi, "session_start", ctx);
		await settle();
		await emit(pi, "session_shutdown", ctx);
		resetColabOnlineBusForTest(bus);
		assert.equal(JSON.stringify(statuses).includes(otherKey) || JSON.stringify(statuses).includes(KEY), false);
		return { statuses, calls };
	};
	const live = await run(true, validSession({ gpu: "L4" }));
	assert.deepEqual(live.statuses, [["colab-gpu", "GPU: L4 켜짐 + A100(evalgpu) · 유휴 반납까지 44분"]]);
	assert.equal(live.calls.length, 2);
	const dead = await run(false, validSession({ gpu: "L4" }));
	assert.deepEqual(dead.statuses, [["colab-gpu", "GPU: L4 켜짐 · 유휴 반납까지 44분"]]);
	// No gpu key and no other session name clash: no guessed kind.
	const noGpu = await run(true, validSession());
	assert.deepEqual(noGpu.statuses, [["colab-gpu", "GPU 켜짐 + A100(evalgpu) · 유휴 반납까지 44분"]]);
});

test("R2 a slow tunnel cannot hold the main badge; a late answer enriches only a still-current badge", async () => {
	for (const shutdownFirst of [false, true]) {
		const dir = home(validSession({ gpu: "H100" }));
		fs.mkdirSync(path.join(dir, "sessions"));
		const other = validSession({ base_url: "http://127.0.0.1:8092", session_name: "evalgpu", gpu: "A100" });
		fs.writeFileSync(path.join(dir, "sessions", "evalgpu.json"), JSON.stringify(other));
		const pi = fakePi();
		const { ctx, statuses } = fakeCtx();
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		const fetch = async (url) => {
			if (String(url).includes(":8092/")) await gate;
			return new Response(JSON.stringify({ status: "ok", idle_seconds: 60 }));
		};
		colabStatusExtension({ csearchHome: dir, fetch, bus: getColabOnlineBus({}), intervalMs: 60_000, env: {} })(pi.api);
		await emit(pi, "session_start", ctx);
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
		const main = ["colab-gpu", "GPU: H100 켜짐 · 유휴 반납까지 44분"];
		assert.deepEqual(statuses, [main], "the other fetch is still pending");
		if (shutdownFirst) await emit(pi, "session_shutdown", ctx);
		release();
		await settle();
		const enriched = ["colab-gpu", "GPU: H100 켜짐 + A100(evalgpu) · 유휴 반납까지 44분"];
		assert.deepEqual(statuses, shutdownFirst ? [main] : [main, enriched]);
		if (!shutdownFirst) await emit(pi, "session_shutdown", ctx);
	}
});

test("the exported default factory wires the session handlers", () => {
	const pi = fakePi();
	void colabStatus(pi.api);
	assert.equal((pi.handlers.get("session_start") ?? []).length, 1);
	assert.equal((pi.handlers.get("session_shutdown") ?? []).length, 1);
	assert.equal(COLAB_STATUS_INTERVAL_MS, 30_000);
});
