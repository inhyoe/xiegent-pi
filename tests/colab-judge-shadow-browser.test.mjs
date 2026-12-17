// Shadow-mode judge over a `kind: "browser"` trycloudflare session
// (docs/specs/2026-12-17-colab-judge-shadow-browser-design.md §5, items 1-9).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import * as client from "../extensions/shared/colab-client.ts";
import { classifyJev } from "../extensions/shared/jev-fallback.ts";
import { tmpDir } from "./tmp.mjs";

const { hasBrowserJudgeSession, postBrowserJudge, publishColabStatus, resetColabOnlineBusForTest } = client;
// csearch keys are secrets.token_urlsafe(24): built at run time from pieces.
const KEY = ["jdg", "Key", process.pid, "q".repeat(18)].join("");
const TUNNEL = "https://abc.trycloudflare.com";
const ONLINE_EVENT = { atMs: 1, idleSeconds: 0, idleStopMin: 45, remainingMin: 45 };
const tmp = tmpDir("xg-judge-browser-");
let seq = 0;

const browserSession = (over = {}) => ({ kind: "browser", session_name: "browser", base_url: TUNNEL, api_key: KEY, gpu: "A100", ...over });
const loopbackSession = (over = {}) => ({ session_name: "colab-l4", base_url: "http://127.0.0.1:8091", api_key: KEY, idle_stop_min: 45, ...over });
const ctx = { state: "hello", questions: { q: { type: "bool", instructions: "ok" } } };
const okBody = { model: "Qwen/Qwen3-Reranker-4B", answers: { q: { type: "noul", noul: 0.65 } } };

/** Points CSEARCH_HOME (the default home) at a fresh dir holding `session`; returns the dir and a restore function. */
function defaultHome(session) {
	const dir = path.join(tmp, `home${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	if (session !== undefined) fs.writeFileSync(path.join(dir, "colab_session.json"), JSON.stringify(session));
	const prev = process.env.CSEARCH_HOME;
	process.env.CSEARCH_HOME = dir;
	return { dir, restore: () => void (process.env.CSEARCH_HOME = prev) };
}

const json = (body, status = 200, headers = {}) =>
	new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function fakeFetch(respond = () => json(okBody)) {
	const calls = [];
	const f = async (url, init) => {
		calls.push({ url: String(url), init });
		return respond(String(url), init);
	};
	f.calls = calls;
	return f;
}

/** A body stream that counts pulls and records cancel, so a test can prove a body was not read. */
function trackedStream(totalBytes, chunk = 16 * 1024) {
	const state = { pulled: 0, cancelled: false };
	let sent = 0;
	const stream = new ReadableStream({
		pull(controller) {
			state.pulled += 1;
			if (sent >= totalBytes) return controller.close();
			const n = Math.min(chunk, totalBytes - sent);
			sent += n;
			controller.enqueue(new TextEncoder().encode(" ".repeat(n)));
		},
		cancel() {
			state.cancelled = true;
		},
	}, { highWaterMark: 0 });
	return { stream, state };
}

const noKey = (value) => assert.ok(!JSON.stringify(value ?? null).toLowerCase().includes(KEY.toLowerCase()), "the key must not leave the module");

async function waitForLines(file, n, timeoutMs = 2500) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fs.existsSync(file)) {
			const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
			if (lines.length >= n) return lines.map((l) => JSON.parse(l));
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`timed out waiting for ${n} line(s) in ${file}`);
}

function makeRegistry(answer = { answers: { q: { type: "bool", probability: 0.7 } }, stopReason: "stop" }) {
	const calls = [];
	return {
		calls,
		findOfType: (type, provider, id) => (type === "classifier" && provider === "commandcode" ? { provider, id } : undefined),
		classify: async (model) => {
			calls.push(model.provider);
			return answer;
		},
	};
}

test("§5-1 a csearchHome other than the exact default-home string: no browser session, no request", async () => {
	const { dir, restore } = defaultHome(browserSession());
	const other = path.join(tmp, `other${++seq}`);
	fs.mkdirSync(other, { recursive: true });
	fs.writeFileSync(path.join(other, "colab_session.json"), JSON.stringify(browserSession()));
	const cwd = process.cwd();
	try {
		// Positive control: unset or the exact default string passes.
		assert.equal(hasBrowserJudgeSession(), true);
		assert.equal(hasBrowserJudgeSession({ csearchHome: dir }), true);
		const variants = [`${dir}${path.sep}`, `${dir}/`, path.relative(cwd, dir), dir.replaceAll("\\", "/"), other, ""];
		if (dir.toUpperCase() !== dir) variants.push(dir.toUpperCase());
		if (dir.toLowerCase() !== dir) variants.push(dir.toLowerCase());
		for (const csearchHome of variants.filter((v) => v !== dir)) {
			const f = fakeFetch();
			assert.equal(hasBrowserJudgeSession({ csearchHome }), false, csearchHome);
			const res = await postBrowserJudge({}, { csearchHome, fetch: f });
			assert.deepEqual(res, { ok: false, reason: "not-default-home", browser: true }, csearchHome);
			assert.equal(f.calls.length, 0);
		}
		if (process.platform === "win32") {
			// Drive-relative `C:` resolves to the cwd; after chdir to the home it would name the same folder.
			process.chdir(dir);
			const drive = dir.slice(0, 2);
			const f = fakeFetch();
			assert.equal(hasBrowserJudgeSession({ csearchHome: drive }), false);
			assert.equal((await postBrowserJudge({}, { csearchHome: drive, fetch: f })).ok, false);
			assert.equal(f.calls.length, 0);
		}
	} finally {
		process.chdir(cwd);
		restore();
	}
});

test("§5-2/3 loopback session, non-trycloudflare base_url, bad key shape, key in host: no request", async () => {
	const bad = [
		loopbackSession(),
		browserSession({ base_url: "http://abc.trycloudflare.com" }),
		browserSession({ base_url: "https://abc.trycloudflare.com:8443" }),
		browserSession({ base_url: "https://abc.trycloudflare.com/path" }),
		browserSession({ base_url: "https://abc.trycloudflare.com/?q=1" }),
		browserSession({ base_url: ["https://u", "abc.trycloudflare.com"].join("@") }),
		browserSession({ base_url: "https://xn--abc.trycloudflare.com" }),
		browserSession({ base_url: "https://abc.example.com" }),
		browserSession({ kind: "local" }),
		browserSession({ api_key: ["short", "key"].join("-") }),
		browserSession({ api_key: `${KEY}!` }),
		browserSession({ api_key: `${KEY}\n` }),
		browserSession({ base_url: `https://${KEY.toLowerCase()}.trycloudflare.com` }),
	];
	for (const session of bad) {
		const { restore } = defaultHome(session);
		try {
			const f = fakeFetch();
			assert.equal(hasBrowserJudgeSession(), false, JSON.stringify(session.base_url));
			const res = await postBrowserJudge({}, { fetch: f });
			assert.equal(res.ok, false);
			assert.equal(res.browser, true);
			noKey(res);
			assert.equal(f.calls.length, 0, String(session.base_url));
		} finally {
			restore();
		}
	}
	const missing = defaultHome(undefined);
	try {
		const f = fakeFetch();
		assert.equal(hasBrowserJudgeSession(), false);
		assert.equal((await postBrowserJudge({}, { fetch: f })).ok, false);
		assert.equal(f.calls.length, 0);
	} finally {
		missing.restore();
	}
});

test("§5-4 a valid browser session: exactly one POST /v1/judge with Bearer and redirect error; only answers and a clean model come back", async () => {
	const { restore } = defaultHome(browserSession({ base_url: `${TUNNEL}/` }));
	try {
		const f = fakeFetch(() => json({ ...okBody, extra: "dropped", debug: { a: 1 } }));
		const req = { state: "s", questions: {} };
		const res = await postBrowserJudge(req, { fetch: f });
		assert.equal(f.calls.length, 1);
		assert.equal(f.calls[0].url, `${TUNNEL}/v1/judge`);
		assert.equal(f.calls[0].init.method, "POST");
		assert.equal(f.calls[0].init.redirect, "error");
		assert.equal(f.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
		assert.deepEqual(JSON.parse(f.calls[0].init.body), req);
		assert.ok(f.calls[0].init.signal instanceof AbortSignal);
		assert.deepEqual(res, { ok: true, body: { answers: okBody.answers, model: okBody.model } });
	} finally {
		restore();
	}
});

test("§5-4 the session file is re-validated at POST time", async () => {
	const { dir, restore } = defaultHome(browserSession());
	try {
		assert.equal(hasBrowserJudgeSession(), true);
		fs.writeFileSync(path.join(dir, "colab_session.json"), JSON.stringify(loopbackSession()));
		const f = fakeFetch();
		assert.equal((await postBrowserJudge({}, { fetch: f })).ok, false);
		assert.equal(f.calls.length, 0);
	} finally {
		restore();
	}
});

test("§5-5/6 failures carry a reason code only and never the key; non-2xx and oversized bodies are not read", async () => {
	const { restore } = defaultHome(browserSession());
	const upper = KEY.toUpperCase();
	try {
		const cases = [
			["redirect", () => { throw new TypeError(`fetch failed: redirect to ${KEY}`); }, "network"],
			["sync throw", () => { throw new Error(KEY); }, "network"],
			["timeout", () => { throw new DOMException(`timed out ${KEY}`, "TimeoutError"); }, "timeout"],
			["5xx echoing the key", () => new Response(`internal error key=${KEY} ${upper}`, { status: 500 }), "http-error"],
			["not JSON", () => new Response(`not json ${KEY}`, { status: 200 }), "bad-json-response"],
			["JSON array", () => json([KEY]), "bad-json-response"],
			["no answers", () => json({ model: "m" }), "bad-json-response"],
			["answers not an object", () => json({ answers: [1] }), "bad-json-response"],
			// Valid JSON below 64 KiB can still exhaust JSON.stringify's stack during the key check.
			["deep key echo", () => json(`{"answers":{"q":${"[".repeat(30_000)}"${KEY}"${"]".repeat(30_000)}}}`), "bad-json-response"],
			["choice value holds the key (other case)", () => json({ answers: { q: { type: "choice", choice: upper } } }), "bad-json-response"],
			["probabilities key holds the key", () => json({ answers: { q: { type: "choice", choice: "a", probabilities: { [KEY]: 1 } } } }), "bad-json-response"],
			[
				"\\u-escaped key in answers",
				() => json(`{"answers":{"q":{"type":"choice","choice":"\\u${KEY.charCodeAt(0).toString(16).padStart(4, "0")}${KEY.slice(1)}"}}}`),
				"bad-json-response",
			],
		];
		for (const [name, respond, reason] of cases) {
			const f = fakeFetch(respond);
			const res = await postBrowserJudge({}, { fetch: f });
			assert.deepEqual(res, { ok: false, reason, browser: true }, name);
			assert.equal(f.calls.length, 1, name);
			noKey(res);
		}

		// A real AbortSignal timeout (the fetch waits for the signal).
		const slow = fakeFetch((_url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))));
		assert.deepEqual(await postBrowserJudge({}, { fetch: slow, timeoutMs: 20 }), { ok: false, reason: "timeout", browser: true });
		// The caller's signal is honoured too.
		const ac = new AbortController();
		const pending = postBrowserJudge({}, { fetch: slow, signal: ac.signal });
		ac.abort();
		assert.equal((await pending).reason, "timeout");

		// Non-2xx: a big body is cancelled unread.
		const err = trackedStream(10 * 1024 * 1024);
		const r500 = await postBrowserJudge({}, { fetch: fakeFetch(() => new Response(err.stream, { status: 500 })) });
		assert.deepEqual(r500, { ok: false, reason: "http-error", browser: true });
		assert.equal(err.state.pulled, 0);
		assert.equal(err.state.cancelled, true);

		// Content-Length over 64 KiB: not read.
		const declared = trackedStream(10);
		const rCl = await postBrowserJudge({}, {
			fetch: fakeFetch(() => new Response(declared.stream, { status: 200, headers: { "content-length": String(64 * 1024 + 1) } })),
		});
		assert.deepEqual(rCl, { ok: false, reason: "bad-json-response", browser: true });
		assert.equal(declared.state.pulled, 0);

		// No Content-Length, endless stream: stops shortly after 64 KiB.
		const huge = trackedStream(100 * 1024 * 1024);
		const rStream = await postBrowserJudge({}, { fetch: fakeFetch(() => new Response(huge.stream, { status: 200 })) });
		assert.deepEqual(rStream, { ok: false, reason: "bad-json-response", browser: true });
		assert.ok(huge.state.pulled <= 7, `pulled ${huge.state.pulled} chunks`);
		assert.equal(huge.state.cancelled, true);

		// Positive control: a body just under the cap is accepted.
		const padded = JSON.stringify({ answers: okBody.answers, pad: " ".repeat(60 * 1024) });
		assert.equal((await postBrowserJudge({}, { fetch: fakeFetch(() => json(padded)) })).ok, true);

		// `model`: dropped when it holds the key (any case) or breaks the allow-list, kept when clean.
		for (const model of [upper, `Qwen/${KEY}`, "bad model", "m".repeat(101), 7]) {
			const res = await postBrowserJudge({}, { fetch: fakeFetch(() => json({ answers: okBody.answers, model })) });
			assert.deepEqual(res, { ok: true, body: { answers: okBody.answers } }, String(model));
		}
	} finally {
		restore();
	}
});

test("§5-7 shadow + browser session returns the Jev result and logs one route=browser line; primary never touches the browser", async () => {
	const { restore } = defaultHome(browserSession());
	const origFetch = globalThis.fetch;
	const calls = [];
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), auth: init?.headers?.Authorization });
		return json(okBody);
	};
	try {
		const shadowLogFile = path.join(tmp, `shadow${++seq}.jsonl`);
		const reg = makeRegistry();
		const res = await classifyJev(reg, ctx, { colabMode: "shadow", shadowLogFile });
		assert.equal(res.provider, "commandcode/typesafe/jev");
		assert.equal(res.answers.q.probability, 0.7);
		const first = await waitForLines(shadowLogFile, 1);
		assert.equal(first.length, 1);
		const [line] = first;
		assert.equal(line.route, "browser");
		assert.equal(line.colab.q.probability, 0.65);
		assert.equal(line.colabError, null);
		assert.equal(line.agree, true);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, `${TUNNEL}/v1/judge`);

		// Concurrent judgments: one request and one line each.
		await Promise.all([1, 2].map(() => classifyJev(makeRegistry(), ctx, { colabMode: "shadow", shadowLogFile })));
		const lines = await waitForLines(shadowLogFile, 3);
		assert.equal(calls.length, 3);
		assert.equal(lines.length, 3);
		assert.ok(lines.every((l) => l.route === "browser"));

		// Primary with only a browser session: zero requests, straight to the Jev chain.
		calls.length = 0;
		const preg = makeRegistry();
		const pres = await classifyJev(preg, ctx, { colabMode: "primary", shadowLogFile });
		assert.equal(pres.provider, "commandcode/typesafe/jev");
		assert.equal(preg.calls.length, 1);
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(calls.length, 0);
	} finally {
		globalThis.fetch = origFetch;
		restore();
	}
});

test("§5-6 shadow + browser: key echoes and server-named parse errors leave only a reason code in the log", async () => {
	const { restore } = defaultHome(browserSession());
	const origFetch = globalThis.fetch;
	const replies = [
		() => new Response(`boom ${KEY}`, { status: 500 }),
		// Both answers must pass parseAnswers if the client's key check is removed.
		() => json({ model: KEY, answers: { q: { type: "choice", choice: KEY.toUpperCase(), confidence: 1 } } }),
		() => json(`{"answers":{"q":{"type":"choice","choice":"a","confidence":1,"probabilities":{"\\u006a${KEY.slice(1)}":1}}}}`),
		// parseAnswers would name the server's field in its message; the browser route logs the code only.
		() => json({ answers: { q: { type: "choice", choice: "a", probabilities: { ZZTOP: "x" }, confidence: 0.5 } } }),
	];
	const choiceCtx = { state: "hello", questions: { q: { type: "choice", instructions: "ok", criteria: { a: "A", b: "B" } } } };
	let i = 0;
	globalThis.fetch = async () => replies[i++]();
	try {
		const shadowLogFile = path.join(tmp, `shadow${++seq}.jsonl`);
		for (let n = 0; n < replies.length; n++) await classifyJev(makeRegistry(), choiceCtx, { colabMode: "shadow", shadowLogFile });
		const lines = await waitForLines(shadowLogFile, replies.length);
		assert.deepEqual(lines.map((l) => l.colabError).sort(), ["bad-json-response", "bad-json-response", "bad-json-response", "http-error"]);
		assert.ok(lines.every((l) => l.route === "browser" && l.colab === null));
		const raw = fs.readFileSync(shadowLogFile, "utf8");
		assert.ok(!raw.toLowerCase().includes(KEY.toLowerCase()));
		assert.ok(!raw.includes("ZZTOP"));
	} finally {
		globalThis.fetch = origFetch;
		restore();
	}
});

test("§5-3.2 browser route uses the 5000ms budget; loopback keeps 3000ms", async () => {
	const seen = [];
	const mk = (route) => ({
		isAvailable: () => true,
		route: () => route,
		postJudge: async (_req, opts) => {
			seen.push([route, opts.timeoutMs]);
			return { ok: true, body: okBody };
		},
	});
	for (const route of ["browser", "loopback"]) {
		const shadowLogFile = path.join(tmp, `shadow${++seq}.jsonl`);
		await classifyJev(makeRegistry(), ctx, { colabMode: "shadow", colabClient: mk(route), shadowLogFile });
		const [line] = await waitForLines(shadowLogFile, 1);
		assert.equal(line.route, route);
	}
	assert.deepEqual(seen, [["browser", client.COLAB_BROWSER_JUDGE_TIMEOUT_MS], ["loopback", client.COLAB_JUDGE_TIMEOUT_MS]]);
	assert.equal(client.COLAB_BROWSER_JUDGE_TIMEOUT_MS, 5000);
});

test("§5-8 shadow with loopback available keeps the loopback route; embeddings never reach a browser session", async () => {
	const lb = defaultHome(loopbackSession());
	const origFetch = globalThis.fetch;
	const calls = [];
	globalThis.fetch = async (url) => {
		calls.push(String(url));
		return json(okBody);
	};
	publishColabStatus(true, ONLINE_EVENT);
	try {
		const shadowLogFile = path.join(tmp, `shadow${++seq}.jsonl`);
		await classifyJev(makeRegistry(), ctx, { colabMode: "shadow", shadowLogFile });
		const [line] = await waitForLines(shadowLogFile, 1);
		assert.equal(line.route, "loopback");
		assert.deepEqual(calls, ["http://127.0.0.1:8091/v1/judge"]);
	} finally {
		lb.restore();
	}
	const br = defaultHome(browserSession());
	try {
		calls.length = 0;
		assert.equal((await client.postEmbeddings({ input: ["x"] })).ok, false);
		assert.equal((await client.postJudge({})).ok, false);
		assert.equal(calls.length, 0);
	} finally {
		globalThis.fetch = origFetch;
		resetColabOnlineBusForTest();
		br.restore();
	}
});

test("§5-9 an explicit colabMode off (as xiegent-agy passes) beats XIEGENT_COLAB_JUDGE_MODE=shadow: no browser request", async () => {
	const { restore } = defaultHome(browserSession());
	const origFetch = globalThis.fetch;
	const prevMode = process.env.XIEGENT_COLAB_JUDGE_MODE;
	process.env.XIEGENT_COLAB_JUDGE_MODE = "shadow";
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return json(okBody);
	};
	try {
		const shadowLogFile = path.join(tmp, `shadow${++seq}.jsonl`);
		const res = await classifyJev(makeRegistry(), ctx, { colabMode: "off", shadowLogFile });
		assert.equal(res.provider, "commandcode/typesafe/jev");
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(calls, 0);
		assert.equal(fs.existsSync(shadowLogFile), false);
	} finally {
		globalThis.fetch = origFetch;
		if (prevMode === undefined) delete process.env.XIEGENT_COLAB_JUDGE_MODE;
		else process.env.XIEGENT_COLAB_JUDGE_MODE = prevMode;
		restore();
	}
});
