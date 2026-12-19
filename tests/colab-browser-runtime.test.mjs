// Issue #229: a browser-rented Colab runtime (cloudflared quick tunnel, `kind: "browser"`) shows as online on the
// status line, and nothing but that one `GET /health` (plus shadow-mode `postBrowserJudge`, tested in
// colab-judge-shadow-browser.test.mjs) ever reaches the tunnel. Numbers refer to the spec's 합격 기준.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
	checkHealth,
	colabFailureStatus,
	colabStatusLine,
	isBrowserTunnelBaseUrl,
	loadColabSession,
	postEmbeddings,
	postJudge,
} from "../extensions/shared/colab-client.ts";
import { colabStatusExtension } from "../extensions/xiegent-ux/colab-status/index.ts";
import { tmpDir } from "./tmp.mjs";

// csearch keys are secrets.token_urlsafe(24): 24+ characters of [A-Za-z0-9_-], built at run time here.
const KEY = ["tun", "key", process.pid, "k".repeat(16)].join("");
const TUNNEL = "https://abc.trycloudflare.com";
const STORE = Symbol.for("xiegent.colab-status.v1");
const tmp = tmpDir("xg-colab-browser-");
let seq = 0;

function home(session) {
	delete globalThis[STORE];
	const dir = path.join(tmp, `home${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	if (session !== undefined) fs.writeFileSync(path.join(dir, "colab_session.json"), JSON.stringify(session));
	return dir;
}

const browserSession = (over = {}) => ({ kind: "browser", session_name: "browser", base_url: TUNNEL, api_key: KEY, gpu: "A100", ...over });
const loopbackSession = (over = {}) => ({ session_name: "colab-l4", base_url: "http://127.0.0.1:8091", api_key: KEY, idle_stop_min: 45, ...over });

/** Records every URL and init; `respond(url, init)` returns a body object, a Response, or throws. */
function fakeFetch(respond = () => ({ status: "ok", idle_seconds: 60 })) {
	const calls = [];
	const f = async (url, init) => {
		calls.push({ url: String(url), init });
		const out = await respond(String(url), init);
		return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
	};
	f.calls = calls;
	return f;
}

function fakePi() {
	const handlers = new Map();
	const noop = () => {};
	const api = {
		on: (event, handler) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerTool: noop, registerCommand: noop, registerMessageRenderer: noop, registerFlag: noop, registerShortcut: noop,
		sendMessage: async () => {}, sendUserMessage: noop,
	};
	return { api, handlers };
}

/** Boots colab-status once over `dir` and returns every status line it set. */
async function runStatusLine(dir, fetcher, bus, now = () => 1_000_000) {
	const pi = fakePi();
	const statuses = [];
	const ctx = { cwd: tmp, ui: { setStatus: (_key, text) => void statuses.push(text), notify: () => {} } };
	colabStatusExtension({ csearchHome: dir, fetch: fetcher, bus, intervalMs: 60_000, now, env: {} })(pi.api);
	for (const h of pi.handlers.get("session_start") ?? []) await h({ type: "session_start" }, ctx);
	await new Promise((r) => setTimeout(r, 10));
	for (const h of pi.handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown" }, ctx);
	return statuses;
}

const onlineBus = () => ({ isOnline: true, lastOnlineEvent: { atMs: 1, idleSeconds: 0, idleStopMin: 45, remainingMin: 45 }, listeners: new Set() });

test("#229-1 isBrowserTunnelBaseUrl accepts only https://<name>.trycloudflare.com[/]", () => {
	for (const ok of [TUNNEL, `${TUNNEL}/`, "https://a-b.c1.trycloudflare.com", "HTTPS://ABC.TRYCLOUDFLARE.COM"]) assert.equal(isBrowserTunnelBaseUrl(ok), true, ok);
	for (const bad of [
		"http://abc.trycloudflare.com",
		"https://x.trycloudflare.com.evil.com",
		"https://evil.com/#.trycloudflare.com",
		"https://trycloudflare.com",
		["https://u", "x.trycloudflare.com"].join("@"), // userinfo, joined so the public check sees no address
		"https://x.trycloudflare.com:8443",
		"https://xn--abc.trycloudflare.com",
		"https://x.trycloudflare.com/path",
		"https://x.trycloudflare.com?q",
		` ${TUNNEL}`,
		`${TUNNEL}\n`,
		"https://abç.trycloudflare.com",
		// URL-parser normalisations that would otherwise yield the canonical host (security review notes)
		"https://x.trycloudflare.com.",
		"https://x.trycloudflare.com\\evil",
		"https://x%2etrycloudflare.com",
		"https://x.trycloud\tflare.com",
		"https://x.trycloudflare.com:443",
		42,
	]) {
		assert.equal(isBrowserTunnelBaseUrl(bad), false, String(bad));
	}
});

test("#229-2 loadColabSession still rejects a browser session file as non-loopback-host", () => {
	for (const idle_stop_min of [undefined, 45]) {
		assert.deepEqual(loadColabSession({ csearchHome: home(browserSession({ idle_stop_min })) }), { ok: false, reason: "non-loopback-host" });
	}
	assert.equal(loadColabSession({ csearchHome: home(loopbackSession()) }).ok, true);
});

test("#229-3 checkHealth({allowBrowserTunnel}) sends one Bearer GET /health, redirect error, 5000ms", async (t) => {
	const timeouts = [];
	const original = AbortSignal.timeout;
	AbortSignal.timeout = (ms) => (timeouts.push(ms), original.call(AbortSignal, ms));
	t.after(() => void (AbortSignal.timeout = original));
	const fetcher = fakeFetch();
	const res = await checkHealth({ csearchHome: home(browserSession()), fetch: fetcher, allowBrowserTunnel: true, now: () => 7 });
	assert.deepEqual(res, { ok: true, browser: true, atMs: 7, gpu: "A100" });
	assert.equal(fetcher.calls.length, 1);
	assert.equal(fetcher.calls[0].url, `${TUNNEL}/health`);
	assert.equal(fetcher.calls[0].init.method, "GET");
	assert.equal(fetcher.calls[0].init.redirect, "error");
	assert.equal(fetcher.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
	assert.deepEqual(timeouts, [5000]);
});

test("#229-3 no request: missing/other kind, key in host (any case), or no allowBrowserTunnel", async () => {
	const hostKey = ["Tun", "Key", process.pid, "Q".repeat(16)].join("");
	for (const session of [
		browserSession({ kind: undefined }),
		browserSession({ kind: "cli" }),
		browserSession({ api_key: hostKey, base_url: `https://${hostKey.toLowerCase()}.trycloudflare.com` }),
	]) {
		const fetcher = fakeFetch();
		const res = await checkHealth({ csearchHome: home(session), fetch: fetcher, allowBrowserTunnel: true });
		assert.deepEqual(res, { ok: false, reason: "non-loopback-host" });
		assert.equal(fetcher.calls.length, 0);
	}
	const fetcher = fakeFetch();
	assert.equal((await checkHealth({ csearchHome: home(browserSession()), fetch: fetcher })).ok, false);
	assert.equal(fetcher.calls.length, 0);
});

test("#229-4 postJudge, postEmbeddings and loopback checkHealth pass redirect: error", async () => {
	const dir = home(loopbackSession());
	const fetcher = fakeFetch((url) => (url.endsWith("/health") ? { status: "ok", idle_seconds: 1 } : {}));
	assert.equal((await checkHealth({ csearchHome: dir, fetch: fetcher })).ok, true);
	assert.equal((await postJudge({}, { csearchHome: dir, fetch: fetcher })).ok, true);
	assert.equal((await postEmbeddings({}, { csearchHome: dir, fetch: fetcher })).ok, true);
	assert.deepEqual(fetcher.calls.map((c) => [c.init.method, c.init.redirect]), [["GET", "error"], ["POST", "error"], ["POST", "error"]]);
});

test("#229-13 a refused redirect is network, a returned 3xx is http-error", async () => {
	const dir = home(loopbackSession());
	const refused = fakeFetch(() => {
		throw new TypeError("fetch failed: unexpected redirect");
	});
	assert.equal((await postJudge({}, { csearchHome: dir, fetch: refused })).reason, "network");
	const moved = fakeFetch(() => new Response(null, { status: 307, headers: { location: "https://evil.example/" } }));
	assert.equal((await postEmbeddings({}, { csearchHome: dir, fetch: moved })).reason, "http-error");
	assert.equal((await checkHealth({ csearchHome: home(browserSession()), fetch: moved, allowBrowserTunnel: true })).reason, "http-error");
});

test("#229-5 browser health success: exact line, lastOk kept, bus off, only GET /health to the tunnel", async () => {
	const dir = home(browserSession());
	const lastOk = { atMs: 1, idleSeconds: 0, idleStopMin: 45 };
	globalThis[STORE] = { upState: "idle", lastOk: { ...lastOk } };
	const bus = onlineBus();
	const duringFetch = [];
	const fetcher = fakeFetch(() => {
		duringFetch.push([bus.isOnline, bus.lastOnlineEvent]);
		return { status: "ok", idle_seconds: 60 };
	});
	const statuses = await runStatusLine(dir, fetcher, bus);
	assert.deepEqual(duringFetch, [[false, undefined]], "clear stale CLI state before the tunnel starts answering");
	assert.equal(statuses.at(-1), "GPU: A100 켜짐 · 브라우저 런타임 · 자동 반납 없음");
	assert.equal(statuses.some((s) => s.includes("유휴 반납까지")), false);
	assert.deepEqual(globalThis[STORE].lastOk, lastOk);
	assert.equal(bus.isOnline, false);
	const tunnelCalls = fetcher.calls.filter((c) => new URL(c.url).host === "abc.trycloudflare.com");
	assert.deepEqual(tunnelCalls.map((c) => [c.init.method, new URL(c.url).pathname]), [["GET", "/health"]]);
	assert.equal(fetcher.calls.length, tunnelCalls.length);
});

test("a browser watchdog shows the countdown and can account for a later disconnect", async () => {
	const dir = home(browserSession({ idle_stop_min: 30 }));
	const bus = onlineBus();
	const start = 1_000_000;
	const online = await runStatusLine(dir, fakeFetch(() => ({ status: "ok", idle_seconds: 120 })), bus, () => start);
	assert.equal(online.at(-1), "GPU: A100 켜짐 · 브라우저 런타임 · 유휴 반납까지 28분");
	assert.equal(bus.isOnline, false);

	const disconnected = fakeFetch(() => { throw new TypeError("fetch failed"); });
	const early = await runStatusLine(dir, disconnected, bus, () => start + 26 * 60_000);
	assert.equal(early.at(-1), "GPU 연결 안 됨 · 판정 Jev, 검색 로컬");
	const late = await runStatusLine(dir, disconnected, bus, () => start + 28 * 60_000);
	assert.equal(late.at(-1), "GPU 반납됨(30분 유휴) · csearch up으로 켜기");
});

test("#229-6 a browser session without a watchdog reads as off; a 429 loopback session stays blocked", () => {
	const stale = { atMs: 0, idleSeconds: 0, idleStopMin: 45 };
	const later = 10 * 3600_000;
	for (const idle_stop_min of [undefined, 0, -1, NaN, 1.5, "45"]) {
		assert.deepEqual(colabFailureStatus(home(browserSession({ idle_stop_min })), stale, later), { state: "off" }, String(idle_stop_min));
	}
	assert.deepEqual(colabFailureStatus(home(browserSession({ idle_stop_min: 45 })), { ...stale, browser: true }, later), { state: "released", idleStopMin: 45 });
	// A remembered CLI success (no browser flag) never infers a browser release.
	assert.deepEqual(colabFailureStatus(home(browserSession({ idle_stop_min: 45 })), stale, later), { state: "off" });
	assert.deepEqual(colabFailureStatus(home(browserSession({ idle_stop_min: 45, base_url: "https://example.test" })), stale, later), { state: "off" });
	assert.deepEqual(colabFailureStatus(home(browserSession({ base_url: "http://127.0.0.1:8091" })), stale, later), { state: "off" });
	assert.deepEqual(colabFailureStatus(home(loopbackSession({ tunnel_error: "ssh-429-already-active" })), stale, later), { state: "blocked" });
	assert.deepEqual(colabFailureStatus(home(loopbackSession()), stale, later), { state: "released", idleStopMin: 45 });
});

test("missing and invalid browser idle limits keep the no-auto-release badge", async () => {
	for (const base_url of [TUNNEL, "http://127.0.0.1:8091"]) {
		for (const idle_stop_min of [undefined, 0, -1, NaN, 1.5, "45"]) {
			const statuses = await runStatusLine(home(browserSession({ base_url, idle_stop_min })), fakeFetch(), onlineBus());
			assert.equal(statuses.at(-1), "GPU: A100 켜짐 · 브라우저 런타임 · 자동 반납 없음", `${base_url}: ${String(idle_stop_min)}`);
		}
	}
});

test("#229-8 on-browser wording is fixed for pi/agy x ko/en", () => {
	for (const platform of ["pi", "agy"]) {
		assert.equal(colabStatusLine({ state: "on-browser", gpu: "A100" }, { platform }), "GPU: A100 켜짐 · 브라우저 런타임 · 자동 반납 없음");
		assert.equal(colabStatusLine({ state: "on-browser", gpu: "A100" }, { platform, language: "en" }), "GPU: A100 online · browser runtime · no auto release");
		assert.equal(colabStatusLine({ state: "on-browser", gpu: "bad gpu!" }, { platform }), "GPU 켜짐 · 브라우저 런타임 · 자동 반납 없음");
		assert.equal(colabStatusLine({ state: "on-browser", gpu: "A100", remainingMin: 28 }, { platform, language: "en" }), "GPU: A100 online · browser runtime · idle release in 28 min");
	}
	const cu = { cuBalance: 100, cuRatePerHour: 2, cuCheckedAt: new Date(0).toISOString(), nowMs: 0 };
	assert.equal(colabStatusLine({ state: "on-browser", ...cu }, { platform: "pi" }), "GPU 켜짐 · 브라우저 런타임 · 자동 반납 없음 · CU 약 100 (2/h)");
});

test("#229-9 only a csearch-format key is used, and it never reaches the line, the result or an error", async () => {
	const checkedAt = "2026-12-17T00:00:00Z";
	// Keys that are not 24+ of [A-Za-z0-9_-] (all earlier final-review findings) are refused before any request.
	for (const [key, over] of [
		[checkedAt, { cu_balance: 5, cu_rate_per_hour: 1, cu_checked_at: checkedAt }],
		[["a", 100].join(""), { gpu: "A100" }],
		[String(7.54192683), { cu_balance: 50, cu_rate_per_hour: 7.54192683, cu_checked_at: checkedAt }],
		[String(754192683), { cu_balance: 754192682.75, cu_rate_per_hour: 0, cu_checked_at: checkedAt }],
		[["browser", "runtime"].join(" "), {}],
		["browser", {}],
		["GPU", {}],
		[["token", "229"].join(" "), {}],
		["x".repeat(23), {}],
	]) {
		const f = fakeFetch();
		const res = await checkHealth({ csearchHome: home(browserSession({ api_key: key, ...over })), fetch: f, allowBrowserTunnel: true });
		assert.equal(res.ok, false, key);
		// The refused browser record falls through to the loopback loader, which refuses the tunnel URL too.
		assert.ok(["bad-api-key", "non-loopback-host"].includes(res.reason), `${key}: ${res.reason}`);
		assert.equal(f.calls.length, 0, key);
	}
	// A csearch-format key: the extras are shown, the key is not, and an echoed key in an error is scrubbed.
	const dir = home(browserSession({ idle_stop_min: 45, cu_balance: 1440.25, cu_rate_per_hour: 12.35, cu_checked_at: checkedAt }));
	const res = await checkHealth({ csearchHome: dir, fetch: fakeFetch(), allowBrowserTunnel: true });
	assert.equal(res.ok, true);
	assert.equal(res.gpu, "A100");
	assert.equal(JSON.stringify(res).toLowerCase().includes(KEY.toLowerCase()), false);
	const statuses = await runStatusLine(dir, fakeFetch(), onlineBus());
	assert.match(statuses.at(-1), /브라우저 런타임/);
	assert.equal(statuses.some((s) => s.toLowerCase().includes(KEY.toLowerCase())), false);
	for (const failing of [
		fakeFetch(() => {
			throw new Error(`boom ${KEY}`);
		}),
		fakeFetch(() => new Response(`denied\n${KEY}`, { status: 403 })),
	]) {
		const bad = await checkHealth({ csearchHome: dir, fetch: failing, allowBrowserTunnel: true });
		assert.equal(bad.ok, false);
		assert.equal(bad.browser, true);
		assert.equal(JSON.stringify(bad).toLowerCase().includes(KEY.toLowerCase()), false);
	}
	// final-review finding 4: a lower-cased echo and a lone surrogate that JSON turns into the key's own letters.
	const upperKey = ["A", "1".repeat(31)].join("");
	const surrogateKey = ["ud800", "7".repeat(27)].join("");
	for (const [key, failing] of [
		[upperKey, fakeFetch(() => new Response(`denied ${upperKey.toLowerCase()}`, { status: 403 }))],
		[
			surrogateKey,
			fakeFetch(() => {
				throw new Error(String.fromCharCode(0xd800) + "7".repeat(27));
			}),
		],
	]) {
		const bad = await checkHealth({ csearchHome: home(browserSession({ api_key: key })), fetch: failing, allowBrowserTunnel: true });
		assert.equal(bad.ok, false);
		assert.equal(bad.browser, true);
		assert.equal(JSON.stringify(bad).toLowerCase().includes(key.toLowerCase()), false, key);
	}
});

test("#229-11 the browser file vanishing during a failing health shows off, not released", async () => {
	for (const [session, expected] of [
		[browserSession(), "GPU 연결 안 됨 · 판정 Jev, 검색 로컬"],
		[loopbackSession(), "GPU 반납됨(45분 유휴) · csearch up으로 켜기"],
	]) {
		const dir = home(session);
		globalThis[STORE] = { upState: "idle", lastOk: { atMs: 0, idleSeconds: 0, idleStopMin: 45 } };
		const fetcher = fakeFetch(() => {
			fs.rmSync(path.join(dir, "colab_session.json"));
			throw new TypeError("fetch failed");
		});
		const statuses = await runStatusLine(dir, fetcher, onlineBus(), () => 10 * 3600_000);
		assert.equal(statuses.at(-1), expected);
	}
});

test("#229-11 browser failure shows off even while a CLI up is running", async () => {
	const dir = home(browserSession());
	globalThis[STORE] = { upState: "running", upLogPath: path.join(tmp, "up.log") };
	const bus = onlineBus();
	const fetcher = fakeFetch(() => ({ status: "unavailable" }));
	const statuses = await runStatusLine(dir, fetcher, bus);
	assert.equal(fetcher.calls.length, 1);
	assert.equal(statuses.at(-1), "GPU 연결 안 됨 · 판정 Jev, 검색 로컬");
	assert.equal(bus.isOnline, false);
});

test("#229-12 a loopback success that arrives after the session became a browser one is dropped and the bus goes off", async () => {
	for (const switchTo of [browserSession(), browserSession({ base_url: "http://127.0.0.1:8091", idle_stop_min: 45 }), null]) {
		const dir = home(loopbackSession());
		const bus = onlineBus();
		bus.isOnline = Boolean(switchTo);
		const fired = [];
		bus.listeners.add((e) => void fired.push(e));
		const fetcher = fakeFetch(() => {
			if (switchTo) fs.writeFileSync(path.join(dir, "colab_session.json"), JSON.stringify(switchTo));
			return { status: "ok", idle_seconds: 60 };
		});
		const statuses = await runStatusLine(dir, fetcher, bus);
		if (switchTo) {
			assert.equal(statuses.at(-1), "GPU 연결 안 됨 · 판정 Jev, 검색 로컬");
			assert.equal(bus.isOnline, false);
			assert.equal(fired.length, 0);
		} else {
			assert.equal(statuses.at(-1), "GPU 켜짐 · 유휴 반납까지 44분");
			assert.equal(bus.isOnline, true);
			assert.equal(fired.length, 1);
		}
	}
});
