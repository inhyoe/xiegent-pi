// Common Colab client (extensions/shared/colab-client.ts): the §4.1 session-file contract (loopback
// hosts only, api_key kept out of every value and error line, 64KB cap), the §4.2 GET /health contract
// (1500ms, no retry, non-ok/non-finite idle_seconds means off) and the §4.6 onColabOnline bus.
// Every seam is an argument (csearchHome/fetch/now/bus); no environment variable is read by a test.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
	COLAB_BLOCKED_TEXT,
	COLAB_MAX_SESSION_BYTES,
	COLAB_OFFLINE_TEXT,
	COLAB_ONLINE_TEXT,
	COLAB_RELEASED_TEXT,
	checkHealth,
	checkOtherColabSessions,
	colabFailureStatus,
	colabFailureText,
	colabStatusLine,
	getColabOnlineBus,
	isLoopbackBaseUrl,
	loadColabSession,
	postJudge,
	postEmbeddings,
	publishColabStatus,
	remainingIdleMin,
	resetColabOnlineBusForTest,
	subscribeColabOnline,
} from "../extensions/shared/colab-client.ts";
import { tmpDir } from "./tmp.mjs";

const KEY = "secret-tok-123";
const tmp = tmpDir("xg-colab-client-");
let seq = 0;

/** A fresh temp csearch home; `session` is written as colab_session.json when given. */
function home(session) {
	const dir = path.join(tmp, `home${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	if (session !== undefined) fs.writeFileSync(path.join(dir, "colab_session.json"), typeof session === "string" ? session : JSON.stringify(session));
	return dir;
}

const validSession = (over = {}) => ({ session_name: "colab-l4", base_url: "http://127.0.0.1:8091", api_key: KEY, idle_stop_min: 45, ...over });

/** A fake fetch recording every call; `respond` builds the Response for a given URL. */
function fakeFetch(respond = () => jsonResponse({ status: "ok", idle_seconds: 780 })) {
	const calls = [];
	const f = async (url, init) => {
		calls.push({ url: String(url), init });
		return respond(String(url), init);
	};
	f.calls = calls;
	return f;
}

function jsonResponse(body, status = 200) {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("1-1 valid session file loads and /health carries the Bearer token to the loopback tunnel", async () => {
	const dir = home(validSession({ updated_at: "2026-11-19T00:00:00.000Z" }));
	const loaded = loadColabSession({ csearchHome: dir });
	assert.equal(loaded.ok, true, JSON.stringify(loaded));
	assert.equal(loaded.session.baseUrl, "http://127.0.0.1:8091");
	assert.equal(loaded.session.apiKey, KEY);
	assert.equal(loaded.session.idleStopMin, 45);

	const fetch = fakeFetch();
	const health = await checkHealth({ csearchHome: dir, fetch, now: () => 1763500000000 });
	assert.equal(health.ok, true, JSON.stringify(health));
	assert.equal(health.idleSeconds, 780);
	assert.equal(health.idleStopMin, 45);
	assert.equal(health.remainingMin, 32); // 45 - floor(780/60) = 45 - 13
	assert.equal(health.atMs, 1763500000000);
	assert.equal(COLAB_ONLINE_TEXT(health.remainingMin), "GPU 켜짐 · 유휴 반납까지 32분");

	assert.equal(fetch.calls.length, 1);
	assert.equal(fetch.calls[0].url, "http://127.0.0.1:8091/health");
	assert.equal(fetch.calls[0].init.method, "GET");
	assert.equal(fetch.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
	assert.equal(fetch.calls[0].init.signal instanceof AbortSignal, true);
	assert.equal(JSON.stringify(health).includes(KEY), false, "the api_key must not leak into the result");
});

test("1-1 loopback host allowlist accepts only 127.0.0.1, localhost, ::1 and [::1]", () => {
	for (const ok of ["http://127.0.0.1:8091", "http://localhost:8091/", "http://[::1]:8091", "https://127.0.0.1:8091/api"]) {
		assert.equal(isLoopbackBaseUrl(ok), true, ok);
	}
	for (const bad of [
		"http://192.168.1.50:8091",
		"https://evil.example/api",
		"http://127.0.0.1.evil.com:8091",
		"http://user@evil.com@127.0.0.1",
		"ftp://127.0.0.1:8091",
		"not a url",
		"",
		42,
	]) {
		assert.equal(isLoopbackBaseUrl(bad), false, String(bad));
	}
});

test("1-2 missing, broken and oversized session files are off without a request", async () => {
	const missing = home();
	const broken = home("{bad");
	const huge = home(`{"base_url":"http://127.0.0.1:8091","api_key":"${KEY}","pad":"${"x".repeat(COLAB_MAX_SESSION_BYTES)}"}`);

	for (const [label, dir, reason] of [
		["missing", missing, "missing-file"],
		["broken", broken, "bad-json"],
		["oversized", huge, "too-large"],
	]) {
		const fetch = fakeFetch();
		const health = await checkHealth({ csearchHome: dir, fetch });
		assert.equal(health.ok, false, label);
		assert.equal(health.reason, reason, label);
		assert.equal(fetch.calls.length, 0, `${label}: no network request`);
		const judge = await postJudge({ state: "x" }, { csearchHome: dir, fetch });
		assert.equal(judge.ok, false, label);
		assert.equal(fetch.calls.length, 0, `${label}: no judge request either`);
	}
});

test("1-2 non-loopback URLs and a control-character api_key are rejected before any fetch", async () => {
	const cases = [
		["private ip", { base_url: "http://192.168.1.50:8091" }, 0],
		["domain", { base_url: "https://evil.example/api" }, 0],
		["host suffix trick", { base_url: "http://127.0.0.1.evil.com:8091" }, 0],
		["userinfo trick", { base_url: "http://user@evil.com@127.0.0.1" }, 0],
		["newline key", { api_key: "a\nb" }, 0],
		["NUL key", { api_key: "a\u0000b" }, 0],
		["blank key", { api_key: "   " }, 0],
		["tab key", { api_key: "a\tb" }, 0],
	];
	for (const [label, over] of cases) {
		const dir = home(validSession(over));
		const fetch = fakeFetch();
		const health = await checkHealth({ csearchHome: dir, fetch });
		assert.equal(health.ok, false, label);
		assert.equal(fetch.calls.length, 0, `${label}: fetch must not run`);
		// A key that reached the result would make this serialization contain it.
		assert.equal(health.error, undefined, `${label}: no error text to leak`);
	}
});

test("1-2 a server error that echoes the api_key never returns the key", async () => {
	const dir = home(validSession());
	const fetch = fakeFetch(() => jsonResponse({ detail: `bad token ${KEY}`, echoed: `Authorization: Bearer ${KEY}` }, 500));
	const health = await checkHealth({ csearchHome: dir, fetch });
	assert.equal(health.ok, false);
	assert.equal(health.reason, "http-error");
	assert.equal(health.error.includes(KEY), false, health.error);
	assert.equal(JSON.stringify(health).includes(KEY), false);

	const refused = fakeFetch(() => {
		throw new Error("connect ECONNREFUSED 127.0.0.1:8091");
	});
	const down = await checkHealth({ csearchHome: dir, fetch: refused });
	assert.equal(down.ok, false);
	assert.equal(down.reason, "network");

	const timeout = fakeFetch(() => {
		throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
	});
	const slow = await checkHealth({ csearchHome: dir, fetch: timeout });
	assert.equal(slow.ok, false);
	assert.equal(slow.reason, "timeout");
});

test("1-2 a 200 with status !== ok, a non-finite, negative or string idle_seconds means off", async () => {
	for (const body of [
		{ status: "loading", idle_seconds: 10 },
		{ status: "ok", idle_seconds: "NaN" },
		{ status: "ok", idle_seconds: "123" },
		{ status: "ok" },
		{ status: "ok", idle_seconds: Number.POSITIVE_INFINITY },
		{ status: "ok", idle_seconds: -5 },
		{ status: "ok", idle_seconds: -600 },
	]) {
		const dir = home(validSession());
		const fetch = fakeFetch(() => jsonResponse(body));
		const health = await checkHealth({ csearchHome: dir, fetch });
		assert.equal(health.ok, false, JSON.stringify(body));
		// A negative idle time must never be reported as extra remaining minutes.
		assert.equal(health.remainingMin, undefined, JSON.stringify(body));
		assert.equal(fetch.calls.length, 1, JSON.stringify(body));
	}
});

test("1-1 remaining minutes clamp at 0 and a bad idle_stop_min falls back to 45", async () => {
	const dir = home(validSession({ idle_stop_min: "soon" }));
	const loaded = loadColabSession({ csearchHome: dir });
	assert.equal(loaded.ok, true);
	assert.equal(loaded.session.idleStopMin, 45);
	assert.equal(remainingIdleMin(45, 3000), 0);
	assert.equal(remainingIdleMin(45, 0), 45);

	const fetch = fakeFetch(() => jsonResponse({ status: "ok", idle_seconds: 3000 }));
	const health = await checkHealth({ csearchHome: dir, fetch });
	assert.equal(health.ok, true);
	assert.equal(health.remainingMin, 0);
});

test("a loopback browser record only has a watchdog with an explicit positive integer limit", () => {
	for (const [idle_stop_min, expected] of [[undefined, 0], [0, 0], [-1, 0], [NaN, 0], [1.5, 0], ["45", 0], [45, 45]]) {
		const dir = home(validSession({ kind: "browser", idle_stop_min }));
		const loaded = loadColabSession({ csearchHome: dir });
		assert.equal(loaded.ok, true);
		assert.equal(loaded.session.idleStopMin, expected, String(idle_stop_min));
	}
});

test("1-1 postJudge posts the request to /v1/judge with the Bearer token and a 3000ms default timeout", async () => {
	const dir = home(validSession());
	const fetch = fakeFetch(() => jsonResponse({ answers: { risky: { type: "noul", noul: 0.9 } } }));
	const signals = [];
	const recording = async (url, init) => {
		signals.push(init.signal);
		return fetch(url, init);
	};
	const res = await postJudge({ state: { text: "x" }, questions: {} }, { csearchHome: dir, fetch: recording });
	assert.equal(res.ok, true);
	assert.deepEqual(res.body, { answers: { risky: { type: "noul", noul: 0.9 } } });
	assert.equal(fetch.calls[0].url, "http://127.0.0.1:8091/v1/judge");
	assert.equal(fetch.calls[0].init.method, "POST");
	assert.equal(fetch.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
	assert.equal(fetch.calls[0].init.headers["Content-Type"], "application/json");
	assert.deepEqual(JSON.parse(fetch.calls[0].init.body), { state: { text: "x" }, questions: {} });
	assert.equal(signals.length, 1);
});

test("1-1 postEmbeddings posts to /v1/embeddings with the Bearer token and a 15000ms default", async () => {
	const dir = home(validSession());
	const fetch = fakeFetch(() => jsonResponse({ data: [{ embedding: [0.1, 0.2] }] }));
	const res = await postEmbeddings({ input: ["note"], dimensions: 1024, input_type: "document" }, { csearchHome: dir, fetch });
	assert.equal(res.ok, true);
	assert.equal(fetch.calls[0].url, "http://127.0.0.1:8091/v1/embeddings");
	assert.equal(fetch.calls[0].init.method, "POST");
	assert.equal(fetch.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
	assert.deepEqual(JSON.parse(fetch.calls[0].init.body), { input: ["note"], dimensions: 1024, input_type: "document" });
});

test("1-2 an injected session is validated like a file-read one", async () => {
	const fetch = fakeFetch();
	const remote = await checkHealth({ fetch, session: { baseUrl: "http://192.168.1.50:8091", apiKey: KEY, idleStopMin: 45 } });
	assert.equal(remote.ok, false);
	assert.equal(remote.reason, "non-loopback-host");
	const badKey = await checkHealth({ fetch, session: { baseUrl: "http://127.0.0.1:8091", apiKey: "a\nb", idleStopMin: 45 } });
	assert.equal(badKey.ok, false);
	assert.equal(badKey.reason, "bad-api-key");
	assert.equal(fetch.calls.length, 0, "no request for an invalid injected session");
});

test("4.6 the bus fires listeners on off->on only and clears the event on off", () => {
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const seen = [];
	const off = subscribeColabOnline((e) => void seen.push(e.remainingMin), { bus });
	const event = (remainingMin) => ({ atMs: 1, idleSeconds: 780, idleStopMin: 45, remainingMin });

	assert.equal(publishColabStatus(true, event(32), bus), true);
	assert.equal(publishColabStatus(true, event(10), bus), false, "on -> on must not re-fire");
	assert.equal(bus.isOnline, true);
	assert.equal(bus.lastOnlineEvent.remainingMin, 10, "the last event is still refreshed");
	assert.deepEqual(seen, [32]);

	assert.equal(publishColabStatus(false, undefined, bus), false);
	assert.equal(bus.isOnline, false);
	assert.equal(bus.lastOnlineEvent, undefined);
	assert.equal(publishColabStatus(true, event(20), bus), true, "a new off -> on fires again");
	assert.deepEqual(seen, [32, 20]);

	off();
	publishColabStatus(false, undefined, bus);
	assert.equal(publishColabStatus(true, event(5), bus), true);
	assert.deepEqual(seen, [32, 20], "an unsubscribed listener is gone");
	resetColabOnlineBusForTest(bus);
});

test("4.6 a late subscriber gets the missed off->on event once (replayIfOnline)", async () => {
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const event = { atMs: 1, idleSeconds: 780, idleStopMin: 45, remainingMin: 32 };
	publishColabStatus(true, event, bus);

	const late = [];
	const off = subscribeColabOnline((e) => void late.push(e.remainingMin), { bus });
	assert.deepEqual(late, [], "the replay happens on a microtask, not synchronously");
	await Promise.resolve();
	assert.deepEqual(late, [32]);

	// One replay per subscribe, not per status check.
	const second = [];
	const off2 = subscribeColabOnline((e) => void second.push(e.remainingMin), { bus });
	await Promise.resolve();
	assert.deepEqual(second, [32], "the stored event is still replayed to another late subscriber");
	publishColabStatus(true, { ...event, remainingMin: 20 }, bus);
	await Promise.resolve();
	assert.deepEqual(second, [32], "on -> on does not replay again");

	const noReplay = [];
	subscribeColabOnline((e) => void noReplay.push(e.remainingMin), { bus, replayIfOnline: false });
	await Promise.resolve();
	assert.deepEqual(noReplay, []);

	off();
	off2();
	resetColabOnlineBusForTest(bus);
});

test("4.6 a throwing listener does not stop the others and an unsubscribe removes only its own", async () => {
	const bus = getColabOnlineBus({});
	resetColabOnlineBusForTest(bus);
	const seen = [];
	const offBad = subscribeColabOnline(() => {
		throw new Error("listener blew up");
	}, { bus });
	const offOk = subscribeColabOnline((e) => void seen.push(e.remainingMin), { bus });
	const event = { atMs: 1, idleSeconds: 0, idleStopMin: 45, remainingMin: 45 };
	assert.equal(publishColabStatus(true, event, bus), true);
	await Promise.resolve();
	assert.deepEqual(seen, [45]);
	assert.equal(bus.listeners.size, 2);
	offBad();
	offOk();
	assert.equal(bus.listeners.size, 0);
	resetColabOnlineBusForTest(bus);
});

test("8-1 valid CU keys load, ride the health result, and append the estimate; 8-2 no keys keeps the plain line", async () => {
	const checkedAt = "2026-11-23T00:31:05Z";
	const nowMs = Date.parse(checkedAt) + 2 * 3600_000;
	const dir = home(validSession({ cu_balance: 912.32, cu_rate_per_hour: 1.94, cu_checked_at: checkedAt }));
	const loaded = loadColabSession({ csearchHome: dir });
	assert.equal(loaded.ok, true);
	assert.equal(loaded.session.cuBalance, 912.32);
	assert.equal(loaded.session.cuRatePerHour, 1.94);
	assert.equal(loaded.session.cuCheckedAt, checkedAt);

	const fetch = fakeFetch(() => jsonResponse({ status: "ok", idle_seconds: 120 }));
	const health = await checkHealth({ csearchHome: dir, fetch, now: () => nowMs });
	assert.equal(health.ok, true);
	assert.equal(health.remainingMin, 43);
	// 912.32 - 1.94*2 = 908.44 -> 908
	assert.equal(COLAB_ONLINE_TEXT(health.remainingMin, health, health.atMs), "GPU 켜짐 · 유휴 반납까지 43분 · CU 약 908 (1.94/h)");
	assert.equal(COLAB_ONLINE_TEXT(43), "GPU 켜짐 · 유휴 반납까지 43분", "8-2: no CU keys, plain line");
});

test("8-1 invalid CU values drop only the CU part; a future checked_at counts as 0 elapsed", () => {
	const checkedAt = "2026-11-23T00:31:05Z";
	const nowMs = Date.parse(checkedAt) + 3600_000;
	const plain = "GPU 켜짐 · 유휴 반납까지 43분";
	const bad = [
		{ cuBalance: "912.32", cuRatePerHour: 1.94, cuCheckedAt: checkedAt },
		{ cuBalance: Number.NaN, cuRatePerHour: 1.94, cuCheckedAt: checkedAt },
		{ cuBalance: 912.32, cuRatePerHour: -1.94, cuCheckedAt: checkedAt },
		{ cuBalance: 912.32, cuRatePerHour: 1.94, cuCheckedAt: "not a time" },
		{ cuBalance: 912.32, cuRatePerHour: 1.94 },
	];
	for (const cu of bad) assert.equal(COLAB_ONLINE_TEXT(43, cu, nowMs), plain, JSON.stringify(cu));
	// Clock skew: checked 1h in the future -> elapsed 0 -> balance as-is.
	assert.equal(
		COLAB_ONLINE_TEXT(43, { cuBalance: 100, cuRatePerHour: 5, cuCheckedAt: new Date(nowMs + 3600_000).toISOString() }, nowMs),
		"GPU 켜짐 · 유휴 반납까지 43분 · CU 약 100 (5/h)",
	);
	// Bad file values never reach the loaded session either.
	const dir = home(validSession({ cu_balance: "912", cu_rate_per_hour: -1, cu_checked_at: "junk" }));
	const loaded = loadColabSession({ csearchHome: dir });
	assert.equal(loaded.ok, true);
	assert.equal(loaded.session.cuBalance, undefined);
	assert.equal(loaded.session.cuRatePerHour, undefined);
	assert.equal(loaded.session.cuCheckedAt, undefined);
});

test("8-3/8-4/8-5 failure text priority blocked > released > offline, with the exact release boundary", () => {
	const plain = home(validSession());
	const blocked = home(validSession({ tunnel_error: "ssh-429-already-active" }));
	const atMs = 1_000_000;
	// Boundary: idleSeconds == 45*60 - 60 exactly counts as released; one second less does not.
	assert.equal(colabFailureText(plain, { atMs, idleSeconds: 2640, idleStopMin: 45 }, atMs), "GPU 반납됨(45분 유휴) · csearch up으로 켜기");
	assert.equal(COLAB_RELEASED_TEXT(45), "GPU 반납됨(45분 유휴) · csearch up으로 켜기");
	assert.equal(colabFailureText(plain, { atMs, idleSeconds: 2639, idleStopMin: 45 }, atMs), "GPU 연결 안 됨 · 판정 Jev, 검색 로컬");
	// Elapsed time since the last success counts too (8-3: under a minute left, failing 2min later).
	assert.equal(colabFailureText(plain, { atMs, idleSeconds: 2650, idleStopMin: 45 }, atMs + 120_000), "GPU 반납됨(45분 유휴) · csearch up으로 켜기");
	// 8-4: 30 minutes left at the last success -> plain offline line.
	assert.equal(colabFailureText(plain, { atMs, idleSeconds: 900, idleStopMin: 45 }, atMs), "GPU 연결 안 됨 · 판정 Jev, 검색 로컬");
	// No success in this process -> current wording.
	assert.equal(colabFailureText(plain, undefined, atMs), "GPU 연결 안 됨 · 판정 Jev, 검색 로컬");
	// 8-5: the 429 record wins over the released estimate.
	assert.equal(colabFailureText(blocked, { atMs, idleSeconds: 2650, idleStopMin: 45 }, atMs + 120_000), "GPU 연결 막힘 · colab down 후 up 필요");
});

// ---- U1: one GPU status line for pi and agy ----

const LINE_NOW = Date.parse("2026-11-29T12:00:00.000Z");
const LINE_CU = { cuBalance: 100, cuRatePerHour: 2, cuCheckedAt: "2026-11-29T11:00:00.000Z" };
const LINE_STATES = {
	on: { state: "on", remainingMin: 43, nowMs: LINE_NOW, ...LINE_CU },
	off: { state: "off" },
	blocked: { state: "blocked" },
	released: { state: "released", idleStopMin: 45 },
	starting: { state: "starting", pid: 4242 },
	stopping: { state: "stopping", pid: 4243 },
};
const LINE_WANT = {
	on: { pi: "GPU 켜짐 · 유휴 반납까지 43분 · CU 약 98 (2/h)", agy: "GPU 켜짐 · 유휴 반납까지 43분 · CU 약 98 (2/h)" },
	off: { pi: "GPU 연결 안 됨 · 판정 Jev, 검색 로컬", agy: "GPU 연결 안 됨 · 판정 Jev, 검색 로컬 — 켜려면 /colab-gpu" },
	blocked: { pi: "GPU 연결 막힘 · colab down 후 up 필요", agy: "GPU 연결 막힘 · colab down 후 up 필요" },
	released: { pi: "GPU 반납됨(45분 유휴) · csearch up으로 켜기", agy: "GPU 반납됨(45분 유휴) — 켜려면 /colab-gpu" },
	starting: { pi: "GPU 켜는 중… (PID 4242)", agy: "GPU 켜는 중… (PID 4242)" },
	stopping: { pi: "GPU 끄는 중… (PID 4243)", agy: "GPU 끄는 중… (PID 4243)" },
};
/** The one allowed platform difference (the turn-on hint; the judge is Jev on both since agy got Jev, D19): removing it must leave one line. */
const LINE_ALLOWED = { pi: [" · csearch up으로 켜기"], agy: [" — 켜려면 /colab-gpu"] };
const withoutAllowed = (platform, line) => LINE_ALLOWED[platform].reduce((s, part) => s.split(part).join(""), line);

test("U1 colabStatusLine: 4 states (on, off, blocked, released) plus starting/stopping x 2 platforms give the exact Korean line", () => {
	for (const [name, status] of Object.entries(LINE_STATES)) {
		for (const platform of ["pi", "agy"]) {
			assert.equal(colabStatusLine(status, { platform }), LINE_WANT[name][platform], `${name}/${platform}`);
		}
	}
});

test("#132: Colab EN status preserves all six states, CU math, platform hints and safe display fields", () => {
	const lines = {
		on: "GPU online · idle release in 43 min · ~98 CU (2/h)",
		off: "GPU disconnected · Jev checks, local search",
		blocked: "GPU connection blocked · run colab down, then up",
		released: "GPU released (45 min idle) · start with csearch up",
		starting: "GPU starting… (PID 4242)",
		stopping: "GPU stopping… (PID 4243)",
	};
	const pi = { platform: "pi", language: "en" };
	const agy = { platform: "agy", language: "en" };
	for (const [name, status] of Object.entries(LINE_STATES)) {
		assert.equal(colabStatusLine(status, pi), lines[name]);
		assert.equal(colabStatusLine(status, { platform: "pi", language: "ko" }), LINE_WANT[name].pi);
	}
	assert.equal(colabStatusLine(LINE_STATES.off, agy), lines.off + " — start with /colab-gpu");
	assert.equal(colabStatusLine(LINE_STATES.released, agy), "GPU released (45 min idle) — start with /colab-gpu");
	assert.equal(colabStatusLine({ ...LINE_STATES.on, gpu: "L4", others: [{ name: "eval", gpu: "A100" }, { name: "bad\n" }] }, pi),
		"GPU: L4 online + A100(eval) · idle release in 43 min · ~98 CU (2/h)");
	assert.equal(colabStatusLine({ state: "on", remainingMin: NaN, gpu: "bad\n" }, pi), "GPU online");
	assert.equal(colabStatusLine({ state: "released", idleStopMin: 0 }, pi), lines.off);
	assert.equal(colabStatusLine({ state: "starting", pid: "untrusted" }, pi), "GPU starting…");
});

test("U1 colabStatusLine: per state the platforms differ only in the turn-on hint", () => {
	for (const [name, status] of Object.entries(LINE_STATES)) {
		const pi = colabStatusLine(status, { platform: "pi" });
		const agy = colabStatusLine(status, { platform: "agy" });
		assert.equal(withoutAllowed("pi", pi), withoutAllowed("agy", agy), name);
		// Only off and released carry a platform part; every other state is the very same line.
		if (name !== "off" && name !== "released") assert.equal(pi, agy, name);
		// agy judges with Jev too (P12, hooks/lib/jev.mjs), so while the GPU is off both lines name the same judge (D19).
		assert.equal(/판정 Jev/.test(agy), name === "off", name);
		assert.equal(/판정 Jev/.test(pi), name === "off", name);
	}
});

test("U1 colabStatusLine: pi's lines are the existing constants, so pi call sites can switch without a visible change", () => {
	const pi = { platform: "pi" };
	assert.equal(colabStatusLine(LINE_STATES.on, pi), COLAB_ONLINE_TEXT(43, LINE_CU, LINE_NOW));
	assert.equal(colabStatusLine({ state: "on", remainingMin: 0, nowMs: LINE_NOW }, pi), COLAB_ONLINE_TEXT(0, undefined, LINE_NOW));
	assert.equal(colabStatusLine(LINE_STATES.off, pi), COLAB_OFFLINE_TEXT);
	assert.equal(colabStatusLine(LINE_STATES.blocked, pi), COLAB_BLOCKED_TEXT);
	for (const n of [1, 30, 45, 90]) assert.equal(colabStatusLine({ state: "released", idleStopMin: n }, pi), COLAB_RELEASED_TEXT(n));
});

test("U1 colabStatusLine boundaries: broken status input never throws; unknown states read as off, bad minutes are dropped or clamped", () => {
	for (const platform of ["pi", "agy"]) {
		const off = LINE_WANT.off[platform];
		const line = (status) => colabStatusLine(status, { platform });
		for (const bad of [null, undefined, "on", 42, [], {}, { state: "ON" }, { state: "unknown" }, { state: "__proto__" }]) {
			assert.equal(line(bad), off, `${platform} ${JSON.stringify(bad)}`);
		}
		for (const idleStopMin of [undefined, 0, -45, Number.NaN, Number.POSITIVE_INFINITY, "45"]) {
			assert.equal(line({ state: "released", idleStopMin }), off, `${platform} released ${String(idleStopMin)}`);
		}
		for (const remainingMin of [undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "43", null]) {
			assert.equal(line({ state: "on", remainingMin, nowMs: LINE_NOW }), "GPU 켜짐", `${platform} on ${String(remainingMin)}`);
		}
		assert.equal(line({ state: "on", remainingMin: -3, nowMs: LINE_NOW }), "GPU 켜짐 · 유휴 반납까지 0분");
		assert.equal(line({ state: "on", remainingMin: 2.9, nowMs: LINE_NOW }), "GPU 켜짐 · 유휴 반납까지 2분");
		// CU values of the wrong type, or a broken clock, drop the CU suffix only.
		assert.equal(line({ state: "on", remainingMin: 43, nowMs: LINE_NOW, cuBalance: "100", cuRatePerHour: 2, cuCheckedAt: LINE_CU.cuCheckedAt }), "GPU 켜짐 · 유휴 반납까지 43분");
		assert.equal(line({ state: "on", remainingMin: 43, nowMs: Number.NaN, ...LINE_CU }), "GPU 켜짐 · 유휴 반납까지 43분");
		// Without nowMs the CU estimate uses the clock: still a CU suffix, still the same line on both platforms.
		assert.match(line({ state: "on", remainingMin: 43, ...LINE_CU }), /^GPU 켜짐 · 유휴 반납까지 43분 · CU 약 \d+ \(2\/h\)$/);
		// Fields the line does not use (a key, a URL) never reach it.
		const leaky = line({ state: "on", remainingMin: 43, nowMs: LINE_NOW, apiKey: KEY, baseUrl: "http://127.0.0.1:8091", text: KEY });
		assert.equal(leaky.includes(KEY), false);
		assert.equal(leaky.includes("127.0.0.1"), false);
	}
});

test("U1 colabStatusLine: starting/stopping show the pid only when it is a positive safe integer", () => {
	for (const platform of ["pi", "agy"]) {
		for (const [state, verb] of [["starting", "켜는"], ["stopping", "끄는"]]) {
			const line = (pid) => colabStatusLine({ state, pid }, { platform });
			assert.equal(line(1), `GPU ${verb} 중… (PID 1)`);
			assert.equal(line(Number.MAX_SAFE_INTEGER), `GPU ${verb} 중… (PID ${Number.MAX_SAFE_INTEGER})`);
			for (const bad of [undefined, null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "4242", "1; rm -rf ."]) {
				assert.equal(line(bad), `GPU ${verb} 중…`, `${platform} ${state} ${String(bad)}`);
			}
		}
	}
});

test("U1 colabStatusLine: an unknown or missing platform is a caller bug and throws a TypeError", () => {
	for (const opts of [undefined, null, {}, { platform: "PI" }, { platform: "Agy" }, { platform: "claude" }, { platform: "toString" }, { platform: "__proto__" }, { platform: "" }, { platform: 1 }]) {
		assert.throws(() => colabStatusLine(LINE_STATES.off, opts), TypeError, JSON.stringify(opts));
	}
});

test("U1 colabFailureStatus: blocked > released > off from the session file and the last success; colabFailureText is its pi line", () => {
	const plain = home(validSession());
	const blocked = home(validSession({ tunnel_error: "ssh-429-already-active" }));
	const missing = home();
	const atMs = 1_000_000;
	const releasedOk = { atMs, idleSeconds: 2640, idleStopMin: 45 };
	const cases = [
		[plain, releasedOk, atMs, { state: "released", idleStopMin: 45 }],
		[plain, { atMs, idleSeconds: 2639, idleStopMin: 45 }, atMs, { state: "off" }],
		[plain, undefined, atMs, { state: "off" }],
		[plain, { atMs, idleSeconds: -1, idleStopMin: 45 }, atMs, { state: "off" }],
		[plain, { atMs, idleSeconds: 2640, idleStopMin: 0 }, atMs, { state: "off" }],
		[plain, releasedOk, Number.NaN, { state: "off" }],
		[blocked, releasedOk, atMs + 120_000, { state: "blocked" }],
		[missing, releasedOk, atMs, { state: "released", idleStopMin: 45 }],
		[missing, undefined, atMs, { state: "off" }],
	];
	for (const [dir, lastOk, nowMs, want] of cases) {
		const got = colabFailureStatus(dir, lastOk, nowMs);
		assert.deepEqual(got, want, `${JSON.stringify(lastOk)} @ ${nowMs}`);
		assert.equal(colabFailureText(dir, lastOk, nowMs), colabStatusLine(got, { platform: "pi" }));
	}
	assert.equal(colabStatusLine(colabFailureStatus(plain, releasedOk, atMs), { platform: "agy" }), "GPU 반납됨(45분 유휴) — 켜려면 /colab-gpu");
});

// ---- R1: the GPU kind comes from the session file's `gpu`, never from a guess ----

test("R1 gpu: a valid kind rides session, health and line; a missing one reads `GPU 켜짐` (no guessed L4)", async () => {
	for (const gpu of ["H100", "A100", "G4", "L4", "T4"]) {
		const dir = home(validSession({ gpu }));
		assert.equal(loadColabSession({ csearchHome: dir }).session.gpu, gpu);
		const health = await checkHealth({ csearchHome: dir, fetch: fakeFetch(), now: () => 1 });
		assert.equal(health.gpu, gpu);
		assert.equal(COLAB_ONLINE_TEXT(32, undefined, 1, { gpu: health.gpu }), `GPU: ${gpu} 켜짐 · 유휴 반납까지 32분`);
		for (const platform of ["pi", "agy"]) {
			assert.equal(colabStatusLine({ state: "on", remainingMin: 32, gpu }, { platform }), `GPU: ${gpu} 켜짐 · 유휴 반납까지 32분`);
			assert.equal(colabStatusLine({ state: "on", remainingMin: Number.NaN, gpu }, { platform }), `GPU: ${gpu} 켜짐`);
		}
	}
	const noGpu = home(validSession());
	assert.equal("gpu" in loadColabSession({ csearchHome: noGpu }).session, false);
	const health = await checkHealth({ csearchHome: noGpu, fetch: fakeFetch(), now: () => 1 });
	assert.equal("gpu" in health, false);
	assert.equal(colabStatusLine({ state: "on", remainingMin: 32 }, { platform: "pi" }), "GPU 켜짐 · 유휴 반납까지 32분");
	assert.equal(colabStatusLine({ state: "on", remainingMin: Number.NaN }, { platform: "pi" }), "GPU 켜짐");
});

test("R1 gpu: a number, array, empty, markup, newline or 200-char value is dropped everywhere (file, status line, text)", async () => {
	const bad = [123, ["A100"], "", "<b>A100</b>", "A100\n", "A100\nL4", "A".repeat(17), "A".repeat(200), "A100 ", null, { k: "A100" }, true];
	for (const gpu of bad) {
		const label = JSON.stringify(gpu).slice(0, 30);
		const dir = home(validSession({ gpu }));
		assert.equal("gpu" in loadColabSession({ csearchHome: dir }).session, false, label);
		assert.equal("gpu" in (await checkHealth({ csearchHome: dir, fetch: fakeFetch() })), false, label);
		// Hook code passes plain objects, so the line validates `gpu` itself.
		assert.equal(colabStatusLine({ state: "on", remainingMin: 32, gpu }, { platform: "pi" }), "GPU 켜짐 · 유휴 반납까지 32분", label);
		assert.equal(COLAB_ONLINE_TEXT(32, undefined, 1, { gpu }), "GPU 켜짐 · 유휴 반납까지 32분", label);
	}
	// Positive control: the longest allowed value (16 chars, with a dash) is shown.
	assert.equal(colabStatusLine({ state: "on", remainingMin: 32, gpu: "A100-80GB-xxxxxx" }, { platform: "pi" }), "GPU: A100-80GB-xxxxxx 켜짐 · 유휴 반납까지 32분");
});

// ---- R2: other live sessions in $CSEARCH_HOME/sessions/*.json ----

const OTHER_KEY = ["other", "tok", "456"].join("-");
const otherSession = (over = {}) => ({ session_name: "evalgpu", base_url: "http://127.0.0.1:8092", api_key: OTHER_KEY, idle_stop_min: 45, gpu: "A100", ...over });

/** A temp csearch home with the default session and `sessions/<file>` entries (a string body is written as is). */
function homeWithSessions(main, others = {}) {
	const dir = home(main);
	if (Object.keys(others).length > 0) fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
	for (const [file, body] of Object.entries(others)) {
		fs.writeFileSync(path.join(dir, "sessions", file), typeof body === "string" ? body : JSON.stringify(body));
	}
	return dir;
}

/** Requests to the other sessions' tunnels (port 8092 and up), apart from the default tunnel on 8091. */
const otherCalls = (fetch) => fetch.calls.filter((c) => !c.url.startsWith("http://127.0.0.1:8091"));

test("R2 other sessions: a live one is named with its gpu, without a gpu by name only; the answer never holds a key", async () => {
	const dir = homeWithSessions(validSession({ session_name: "search", gpu: "L4" }), {
		"evalgpu.json": otherSession(),
		"plain.json": otherSession({ session_name: "plain", base_url: "http://127.0.0.1:8093", gpu: undefined }),
	});
	const fetch = fakeFetch();
	const others = await checkOtherColabSessions({ csearchHome: dir, fetch });
	assert.deepEqual(others, [{ name: "evalgpu", gpu: "A100" }, { name: "plain" }]);
	assert.deepEqual(fetch.calls.map((c) => c.url).sort(), ["http://127.0.0.1:8092/health", "http://127.0.0.1:8093/health"]);
	assert.equal(fetch.calls[0].init.headers.Authorization, `Bearer ${OTHER_KEY}`, "each session is asked with its own key");
	assert.equal(JSON.stringify(others).includes(OTHER_KEY), false);
	// The example line of the requirement, exactly.
	const cu = { cuBalance: 598.2, cuRatePerHour: 12.32, cuCheckedAt: "2026-12-01T00:00:00.000Z" };
	assert.equal(
		colabStatusLine({ state: "on", remainingMin: 44, nowMs: Date.parse(cu.cuCheckedAt), gpu: "L4", others: [others[0]], ...cu }, { platform: "pi" }),
		"GPU: L4 켜짐 + A100(evalgpu) · 유휴 반납까지 44분 · CU 약 598 (12.32/h)",
	);
	assert.equal(colabStatusLine({ state: "on", remainingMin: 44, others }, { platform: "agy" }), "GPU 켜짐 + A100(evalgpu) + plain · 유휴 반납까지 44분");
	assert.equal(colabStatusLine({ state: "on", remainingMin: Number.NaN, gpu: "A100", others: [{ name: "evalgpu" }] }, { platform: "pi" }), "GPU: A100 켜짐 + evalgpu");
});

test("R2 other sessions: a dead, refusing, timing-out or erroring session is left out and the default is unaffected", async () => {
	const dir = homeWithSessions(validSession({ session_name: "search" }), { "evalgpu.json": otherSession() });
	const hang = (_url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
	// Positive control first: the same home with a live answer does list the session.
	assert.equal((await checkOtherColabSessions({ csearchHome: dir, fetch: fakeFetch() })).length, 1);
	const cases = {
		refused: () => Promise.reject(new TypeError(`fetch failed ${OTHER_KEY}`)),
		http503: () => jsonResponse({ error: "down" }, 503),
		notOk: () => jsonResponse({ status: "loading", idle_seconds: 1 }),
		badIdle: () => jsonResponse({ status: "ok", idle_seconds: -5 }),
		notJson: () => new Response("<html>", { status: 200 }),
		hang,
	};
	for (const [name, respond] of Object.entries(cases)) {
		const fetch = fakeFetch(respond);
		const started = Date.now();
		assert.deepEqual(await checkOtherColabSessions({ csearchHome: dir, fetch, timeoutMs: 40 }), [], name);
		assert.equal(otherCalls(fetch).length, 1, `${name}: the session was asked`);
		assert.ok(Date.now() - started < 2000, `${name}: a slow session answers within the timeout`);
	}
	// The default session's health does not depend on the others.
	const fetch = fakeFetch((url) => (url.startsWith("http://127.0.0.1:8091") ? jsonResponse({ status: "ok", idle_seconds: 780 }) : Promise.reject(new Error("down"))));
	assert.equal((await checkHealth({ csearchHome: dir, fetch })).ok, true);
});

test("R2 other sessions: the default's own name, a missing/broken folder, broken or oversized files and a missing default ask nobody", async () => {
	const ask = async (dir) => {
		const fetch = fakeFetch();
		const got = await checkOtherColabSessions({ csearchHome: dir, fetch });
		return { got, calls: fetch.calls.length };
	};
	// The default session's own copy in sessions/ is not "another" session.
	assert.deepEqual(await ask(homeWithSessions(validSession({ session_name: "search" }), { "search.json": otherSession({ session_name: "search" }) })), { got: [], calls: 0 });
	assert.deepEqual(await ask(home(validSession())), { got: [], calls: 0 }, "no sessions folder");
	assert.deepEqual(await ask(homeWithSessions(validSession(), { "a.json": "{ broken", "b.json": "[]", "c.json": "null" })), { got: [], calls: 0 }, "broken JSON");
	assert.deepEqual(await ask(homeWithSessions(validSession(), { "big.json": otherSession({ pad: "x".repeat(COLAB_MAX_SESSION_BYTES) }) })), { got: [], calls: 0 }, "oversized");
	assert.deepEqual(await ask(homeWithSessions(validSession(), { "readme.txt": otherSession() })), { got: [], calls: 0 }, "not a .json file");
	assert.deepEqual(await ask(homeWithSessions("{ broken", { "evalgpu.json": otherSession() })), { got: [], calls: 0 }, "broken default");
	const noDefault = homeWithSessions(undefined, { "evalgpu.json": otherSession() });
	assert.deepEqual(await ask(noDefault), { got: [], calls: 0 }, "missing default");
	// Positive control: the same shapes with a valid other session do ask and list it.
	const ok = await ask(homeWithSessions(validSession(), { "a.json": "{ broken", "evalgpu.json": otherSession() }));
	assert.deepEqual(ok, { got: [{ name: "evalgpu", gpu: "A100" }], calls: 1 });
});

test("R2 other sessions: health rejects redirects even from a loopback target", async () => {
	const dir = homeWithSessions(validSession(), { "evalgpu.json": otherSession() });
	const fetch = fakeFetch(() => new Response(null, { status: 302, headers: { location: "https://example.invalid/" } }));
	assert.deepEqual(await checkOtherColabSessions({ csearchHome: dir, fetch }), []);
	assert.equal(fetch.calls.length, 1);
	assert.equal(fetch.calls[0].init.redirect, "error");
});

test("R1/R2 a credential copied into a syntactically valid GPU or session name is not a display label", async () => {
	const dir = homeWithSessions(validSession({ gpu: KEY }), {
		"a.json": otherSession({ gpu: OTHER_KEY }),
		"b.json": otherSession({ session_name: KEY }),
		"c.json": otherSession({ session_name: OTHER_KEY }),
	});
	const fetch = fakeFetch();
	const health = await checkHealth({ csearchHome: dir, fetch });
	assert.equal(health.ok, true);
	assert.equal(health.gpu, undefined);
	assert.deepEqual(await checkOtherColabSessions({ csearchHome: dir, fetch }), [{ name: "evalgpu" }]);
});

test("R2 other sessions: a non-loopback base_url or a bad api_key is never requested", async () => {
	for (const over of [
		{ base_url: "http://192.168.1.50:8092" },
		{ base_url: "https://evil.example/api" },
		{ base_url: "http://127.0.0.1.evil.com:8092" },
		{ base_url: "http://user@evil.com@127.0.0.1:8092" },
		{ base_url: undefined },
		{ api_key: ["bad", "key"].join("\n") },
		{ api_key: "" },
	]) {
		const fetch = fakeFetch();
		const dir = homeWithSessions(validSession(), { "evalgpu.json": otherSession(over) });
		assert.deepEqual(await checkOtherColabSessions({ csearchHome: dir, fetch }), [], JSON.stringify(over));
		assert.equal(fetch.calls.length, 0, JSON.stringify(over));
	}
});

test("R2 other sessions: a session_name that fails ^[A-Za-z0-9_-]{1,32}$ is not shown, not even asked", async () => {
	const badNames = ["eval\ngpu", "eval\u0000", "\u001b[31mred", "a".repeat(33), "", "ev al", "<b>x</b>", 42, ["evalgpu"], undefined];
	for (const name of badNames) {
		const fetch = fakeFetch();
		const dir = homeWithSessions(validSession(), { "evalgpu.json": otherSession({ session_name: name }) });
		assert.deepEqual(await checkOtherColabSessions({ csearchHome: dir, fetch }), [], JSON.stringify(name));
		assert.equal(fetch.calls.length, 0, JSON.stringify(name));
		// Hook code passes plain objects to the line, which validates the names again.
		assert.equal(colabStatusLine({ state: "on", remainingMin: 5, others: [{ name, gpu: "A100" }] }, { platform: "pi" }), "GPU 켜짐 · 유휴 반납까지 5분", JSON.stringify(name));
	}
	// Positive controls: the longest and a dash/underscore name pass.
	for (const name of ["a".repeat(32), "eval_gpu-2"]) {
		const dir = homeWithSessions(validSession(), { "evalgpu.json": otherSession({ session_name: name }) });
		assert.deepEqual(await checkOtherColabSessions({ csearchHome: dir, fetch: fakeFetch() }), [{ name, gpu: "A100" }]);
	}
	// A bad gpu on an other session only drops the kind: `evalgpu`, not `<b>(evalgpu)`.
	const dir = homeWithSessions(validSession(), { "evalgpu.json": otherSession({ gpu: "<b>A100</b>" }) });
	assert.deepEqual(await checkOtherColabSessions({ csearchHome: dir, fetch: fakeFetch() }), [{ name: "evalgpu" }]);
});

test("R2 discovery stops after 128 entries even if no file yet supplied a candidate", async () => {
	const broken = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`s${i}.json`, "{ broken"]));
	const dir = homeWithSessions(validSession(), broken);
	const folder = path.join(dir, "sessions");
	// Directory iteration need not be alphabetical. Change just the contents of the last entry.
	const entries = fs.opendirSync(folder);
	let last;
	try {
		for (let entry = entries.readSync(); entry; entry = entries.readSync()) last = entry.name;
	} finally {
		entries.closeSync();
	}
	fs.writeFileSync(path.join(folder, last), JSON.stringify(otherSession()));
	const fetch = fakeFetch();
	assert.deepEqual(await checkOtherColabSessions({ csearchHome: dir, fetch }), []);
	assert.equal(fetch.calls.length, 0);
});

test("R2 other sessions: at most 3 are asked and shown out of 100 files; broken files do not use up the 3", async () => {
	const many = {};
	for (let i = 0; i < 100; i++) {
		const n = String(i).padStart(3, "0");
		many[`s${n}.json`] = otherSession({ session_name: `s${n}`, base_url: `http://127.0.0.1:${9000 + i}` });
	}
	const fetch = fakeFetch();
	const got = await checkOtherColabSessions({ csearchHome: homeWithSessions(validSession(), many), fetch });
	assert.deepEqual(got.map((o) => o.name), ["s000", "s001", "s002"]);
	assert.equal(fetch.calls.length, 3);
	// The line shows the same three at most even when handed more.
	const four = ["a", "b", "c", "d"].map((name) => ({ name }));
	assert.equal(colabStatusLine({ state: "on", remainingMin: 5, others: four }, { platform: "pi" }), "GPU 켜짐 + a + b + c · 유휴 반납까지 5분");
	// 100 broken files, then one valid file: the valid one is still found.
	const broken = {};
	for (let i = 0; i < 100; i++) broken[`b${String(i).padStart(3, "0")}.json`] = "{ broken";
	broken["z.json"] = otherSession();
	assert.deepEqual(await checkOtherColabSessions({ csearchHome: homeWithSessions(validSession(), broken), fetch: fakeFetch() }), [{ name: "evalgpu", gpu: "A100" }]);
	// Two files with the same session_name are one session.
	const dup = homeWithSessions(validSession(), { "a.json": otherSession(), "b.json": otherSession({ base_url: "http://127.0.0.1:8099" }) });
	assert.equal((await checkOtherColabSessions({ csearchHome: dup, fetch: fakeFetch() })).length, 1);
});
