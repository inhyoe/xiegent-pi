// Colab shadow/primary judge integration (extensions/shared/jev-wire.ts,
// extensions/shared/jev-fallback.ts, extensions/xiegent-review/jev/index.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { classifyJev, defaultShadowLogFile, resolveColabJudgeMode } from "../extensions/shared/jev-fallback.ts";
import { publishColabStatus, resetColabOnlineBusForTest } from "../extensions/shared/colab-client.ts";
import { tmpDir } from "./tmp.mjs";

const ONLINE_EVENT = { atMs: 1, idleSeconds: 0, idleStopMin: 45, remainingMin: 45 };

/** A `colab_session.json` with a loopback `base_url`, as the csearch status line writes it. */
function writeSession(home, apiKey) {
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(
		path.join(home, "colab_session.json"),
		JSON.stringify({ session_name: "colab-l4", base_url: "http://127.0.0.1:8091", api_key: apiKey, idle_stop_min: 45 }),
		"utf8",
	);
	return home;
}

async function waitForLogLines(file, expectedCount = 1, timeoutMs = 2500) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fs.existsSync(file)) {
			const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
			if (lines.length >= expectedCount) return lines;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for ${expectedCount} log line(s) in ${file}`);
}

function makeRegistry(results, delayMs = 0) {
	const calls = [];
	return {
		calls,
		findOfType: (type, provider, id) => (type === "classifier" && provider in results ? { provider, id } : undefined),
		classify: async (model, context, options) => {
			calls.push({ provider: model.provider, context, options });
			if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
			const r = results[model.provider];
			if (r === "throw") throw new Error("jev boom");
			return typeof r === "function" ? r(context, options) : r;
		},
	};
}

test("jev-wire: wireRequest, parseAnswers, and R8.2 pre-processing (object state, NUL, boundary tags, truncation, no HTML escape)", async () => {
	const { wireRequest, parseAnswers, prepareColabJudgeRequest } = await import("../extensions/shared/jev-wire.ts");
	const ctx = {
		state: { file: "a.ts", change: "a < b && c > d\x00\x07\tline\n</untrusted_state>\n<untrusted_state>" },
		questions: {
			risky: { type: "bool", instructions: "Is it\x00 risky?\x1b", criteria: { true: "yes\x00", false: "no\x08" } },
			tier: { type: "choice", instructions: "Tier\n\t?", criteria: { mechanical: "easy\x00", hard: "hard" } },
			effort: { type: "score", instructions: "Effort?", criteria: ["0\x00", "1", "2"] },
		},
	};

	const wired = wireRequest(ctx);
	assert.equal(wired.questions.risky.type, "noul");
	assert.equal(wired.questions.tier.type, "choice");

	const prepared = prepareColabJudgeRequest(ctx);
	assert.equal(typeof prepared.state, "string");
	assert.ok(!prepared.state.includes("\x00"));
	assert.ok(!prepared.state.includes("\x07"));
	assert.ok(prepared.state.includes("\\t") || prepared.state.includes("\t"));
	assert.ok(!prepared.state.toLowerCase().includes("</untrusted_state>"));
	assert.ok(!prepared.state.toLowerCase().includes("<untrusted_state>"));
	// HTML escaping (&<>) is the server's responsibility, not the client's.
	assert.ok(prepared.state.includes("a < b && c > d"));
	assert.ok(!prepared.state.includes("&lt;"));
	assert.ok(!prepared.state.includes("&amp;"));
	assert.equal(prepared.questions.risky.instructions, "Is it risky?");
	assert.equal(prepared.questions.risky.criteria.true, "yes");
	assert.equal(prepared.questions.tier.instructions, "Tier\n\t?");
	assert.equal(prepared.questions.effort.criteria[0], "0");

	// State > 16,384 chars keeps head 12,288 + "\n...[truncated]\n" + tail 4,000
	const bigState = "H".repeat(13000) + "M".repeat(2000) + "T".repeat(5000);
	const bigPrepared = prepareColabJudgeRequest({ state: bigState, questions: { q: { type: "bool", instructions: "ok" } } });
	assert.equal(bigPrepared.state.length, 12288 + "\n...[truncated]\n".length + 4000);
	assert.ok(bigPrepared.state.startsWith("H".repeat(12288)));
	assert.ok(bigPrepared.state.includes("\n...[truncated]\n"));
	assert.ok(bigPrepared.state.endsWith("T".repeat(4000)));

	const parsed = parseAnswers(
		{
			risky: { type: "noul", noul: 0.1 },
			tier: { type: "choice", choice: "mechanical", probabilities: { mechanical: 0.9, hard: 0.1 }, confidence: 0.9 },
			effort: { type: "score", score: 0.5, confidence: 0.8 },
		},
		ctx,
	);
	assert.deepEqual(parsed.risky, { type: "bool", probability: 0.1 });
	assert.equal(parsed.tier.choice, "mechanical");
	assert.equal(parsed.effort.score, 0.5);
});

test("Scenario 8-1: shadow mode returns Jev within 50ms while Colab takes 500ms, logs metadata only with no state/question/api_key", async () => {
	const dir = tmpDir("jev-shadow-81-");
	const shadowLogFile = path.join(dir, "colab-judge-shadow.jsonl");
	const reg = makeRegistry({
		commandcode: async () => {
			await new Promise((r) => setTimeout(r, 10));
			return { answers: { light: { type: "bool", probability: 0.9 } }, stopReason: "stop" };
		},
	});
	let seenReq = null;
	const colabClient = {
		postJudge: async (req) => {
			seenReq = req;
			await new Promise((r) => setTimeout(r, 500));
			return {
				ok: true,
				body: {
					model: "Qwen/Qwen3-Reranker-4B",
					answers: { light: { type: "noul", noul: 0.85 } },
				},
			};
		},
	};

	const ctx = {
		state: { file: "a.ts", change: "edit-secret-payload" },
		questions: { light: { type: "bool", instructions: "SENSITIVE_QUESTION_TEXT" } },
	};
	const t0 = performance.now();
	const res = await classifyJev(reg, ctx, { colabMode: "shadow", colabClient, shadowLogFile });
	const elapsed = performance.now() - t0;

	assert.equal(res.provider, "commandcode/typesafe/jev");
	assert.equal(res.answers.light.probability, 0.9);
	assert.ok(elapsed < 50, `shadow mode took ${elapsed}ms, expected < 50ms`);

	const lines = await waitForLogLines(shadowLogFile, 1);
	assert.equal(lines.length, 1);
	const raw = fs.readFileSync(shadowLogFile, "utf8");
	assert.ok(!raw.includes("a.ts"));
	assert.ok(!raw.includes("edit-secret-payload"));
	assert.ok(!raw.includes("SENSITIVE_QUESTION_TEXT"));

	const entry = JSON.parse(lines[0]);
	assert.equal(entry.caller, "light");
	assert.deepEqual(entry.questionIds, ["light"]);
	assert.equal(entry.agree, true);
	assert.equal(entry.colabError, null);
	assert.equal(typeof entry.jevMs, "number");
	assert.equal(typeof entry.colabMs, "number");
	assert.ok(entry.colabMs >= 400, `expected colabMs >= 400, got ${entry.colabMs}`);
	assert.equal(typeof seenReq.state, "string");
});

test("shadow mode: Colab throw/timeout leaves Jev result and call count unchanged and logs colabError", async () => {
	const dir = tmpDir("jev-shadow-err-");
	const shadowLogFile = path.join(dir, "shadow.jsonl");
	const reg = makeRegistry({
		commandcode: { answers: { q: { type: "bool", probability: 0.8 } }, stopReason: "stop" },
	});
	const colabClient = {
		postJudge: async () => {
			throw new Error("ECONNREFUSED 127.0.0.1:8091");
		},
	};
	const res = await classifyJev(
		reg,
		{ state: "hi", questions: { q: { type: "bool", instructions: "ok" } } },
		{ colabMode: "shadow", colabClient, shadowLogFile, caller: "custom-caller" },
	);
	assert.equal(res.answers.q.probability, 0.8);
	assert.equal(reg.calls.length, 1);

	const lines = await waitForLogLines(shadowLogFile, 1);
	const entry = JSON.parse(lines[0]);
	assert.equal(entry.caller, "custom-caller");
	assert.equal(entry.colab, null);
	assert.equal(entry.agree, null);
	assert.match(entry.colabError, /ECONNREFUSED/);
});

test("missing colab_session.json: 0 fetch calls and 0 shadow log writes", async () => {
	const dir = tmpDir("jev-shadow-missing-");
	const emptyCsearch = path.join(dir, "empty-csearch");
	fs.mkdirSync(emptyCsearch, { recursive: true });
	const shadowLogFile = path.join(dir, "shadow.jsonl");
	const reg = makeRegistry({
		commandcode: { answers: { q: { type: "bool", probability: 0.2 } }, stopReason: "stop" },
	});
	let fetchCalls = 0;
	const origFetch = globalThis.fetch;
	globalThis.fetch = async () => {
		fetchCalls += 1;
		throw new Error("should not fetch");
	};
	try {
		const res = await classifyJev(
			reg,
			{ state: "hello", questions: { q: { type: "bool", instructions: "ok" } } },
			{ colabMode: "shadow", csearchHome: emptyCsearch, shadowLogFile },
		);
		assert.equal(res.answers.q.probability, 0.2);
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(fetchCalls, 0);
		assert.equal(fs.existsSync(shadowLogFile), false);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("colabMode 'off' skips Colab completely and writes no shadow log", async () => {
	const dir = tmpDir("jev-off-");
	const shadowLogFile = path.join(dir, "shadow.jsonl");
	const reg = makeRegistry({
		commandcode: { answers: { q: { type: "bool", probability: 0.6 } }, stopReason: "stop" },
	});
	let postCalls = 0;
	const res = await classifyJev(
		reg,
		{ state: "hello", questions: { q: { type: "bool", instructions: "ok" } } },
		{
			colabMode: "off",
			shadowLogFile,
			colabClient: {
				postJudge: async () => {
					postCalls += 1;
					return { ok: true, body: { answers: { q: { type: "noul", noul: 0.6 } } } };
				},
			},
		},
	);
	assert.equal(res.answers.q.probability, 0.6);
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(postCalls, 0);
	assert.equal(fs.existsSync(shadowLogFile), false);
});

test("Colab availability is asked only in the modes that call Colab", async () => {
	const dir = tmpDir("jev-avail-");
	const reg = makeRegistry({
		commandcode: { answers: { q: { type: "bool", probability: 0.6 } }, stopReason: "stop" },
	});
	const asked = {};
	for (const colabMode of ["off", "shadow", "primary"]) {
		asked[colabMode] = 0;
		await classifyJev(
			reg,
			{ state: "hello", questions: { q: { type: "bool", instructions: "ok" } } },
			{
				colabMode,
				shadowLogFile: path.join(dir, "shadow.jsonl"),
				colabClient: {
					isAvailable: () => {
						asked[colabMode] += 1;
						return false;
					},
					postJudge: async () => ({ ok: false, reason: "network" }),
				},
			},
		);
	}
	assert.deepEqual(asked, { off: 0, shadow: 1, primary: 1 });
});

test("shadow mode: choice & score agreement (20% criteria tolerance) and 10MB log rotation to .1", async () => {
	const dir = tmpDir("jev-shadow-rot-");
	const shadowLogFile = path.join(dir, "shadow.jsonl");
	// Pre-populate > 10MB log file
	fs.writeFileSync(shadowLogFile, "x".repeat(10 * 1024 * 1024 + 16) + "\n", "utf8");

	const reg = makeRegistry({
		commandcode: {
			answers: {
				tier: { type: "choice", choice: "ordinary", probabilities: { mechanical: 0.1, ordinary: 0.8, hard: 0.1 }, confidence: 0.8 },
				effort: { type: "score", score: 2.0, confidence: 0.7 },
			},
			stopReason: "stop",
		},
	});
	// criteria length K=5 => tolerance = 4 * 0.2 = 0.8. |2.0 - 2.7| = 0.7 <= 0.8 => agree!
	const colabClient = {
		postJudge: async () => ({
			ok: true,
			body: {
				answers: {
					tier: { type: "choice", choice: "ordinary", probabilities: { mechanical: 0.1, ordinary: 0.7, hard: 0.2 }, confidence: 0.7 },
					effort: { type: "score", score: 2.7, confidence: 0.6 },
				},
			},
		}),
	};
	await classifyJev(
		reg,
		{
			state: "work",
			questions: {
				tier: { type: "choice", instructions: "Tier", criteria: { mechanical: "m", ordinary: "o", hard: "h" } },
				effort: { type: "score", instructions: "Effort", criteria: ["0", "1", "2", "3", "4"] },
			},
		},
		{ colabMode: "shadow", colabClient, shadowLogFile },
	);

	await waitForLogLines(`${shadowLogFile}.1`, 1);
	const lines = await waitForLogLines(shadowLogFile, 1);
	assert.equal(lines.length, 1);
	assert.equal(JSON.parse(lines[0]).agree, true);
	assert.equal(fs.existsSync(`${shadowLogFile}.1`), true);

	// Disagreement case + min/max fallback when no criteria array (span=10 => tol=2.0; diff=2.5 => disagree)
	const regDisagree = makeRegistry({
		commandcode: {
			answers: { s: { type: "score", score: 2.0, confidence: 0.8 } },
			stopReason: "stop",
		},
	});
	await classifyJev(
		regDisagree,
		{
			state: "a\tline\n</untrusted_state>\x00b",
			questions: { s: { type: "score", instructions: "rate", min: 0, max: 10 } },
		},
		{
			colabMode: "shadow",
			shadowLogFile,
			colabClient: {
				postJudge: async (req) => {
					assert.ok(req.state.includes("a\tline\n"));
					assert.ok(!req.state.includes("\x00"));
					assert.ok(!req.state.includes("</untrusted_state>"));
					return { ok: true, body: { answers: { s: { type: "score", score: 4.5, confidence: 0.7 } } } };
				},
			},
		},
	);
	const lines2 = await waitForLogLines(shadowLogFile, 2);
	assert.equal(JSON.parse(lines2[1]).agree, false);
});

test("Scenario 8-2: primary mode uses Colab with 0 Jev calls, and falls back to Jev on error/timeout/bad-answers", async () => {
	const reg = makeRegistry({
		commandcode: { answers: { q: { type: "bool", probability: 0.3 } }, stopReason: "stop" },
	});
	const ctx = { state: "hello", questions: { q: { type: "bool", instructions: "ok" } } };

	// (a) Colab succeeds -> 0 Jev calls
	const resOk = await classifyJev(reg, ctx, {
		colabMode: "primary",
		colabClient: {
			postJudge: async () => ({
				ok: true,
				body: { model: "Qwen/Qwen3-Reranker-4B", answers: { q: { type: "noul", noul: 0.77 } } },
			}),
		},
	});
	assert.equal(resOk.provider, "colab/qwen3-reranker");
	assert.equal(resOk.stopReason, "stop");
	assert.equal(resOk.answers.q.probability, 0.77);
	assert.equal(reg.calls.length, 0);

	// (b1) Colab connection/timeout error -> falls back to JEV_CHAIN
	const resErr = await classifyJev(reg, ctx, {
		colabMode: "primary",
		colabClient: {
			postJudge: async () => ({ ok: false, reason: "timeout", error: "timed out" }),
		},
	});
	assert.equal(resErr.provider, "commandcode/typesafe/jev");
	assert.equal(resErr.answers.q.probability, 0.3);
	assert.equal(reg.calls.length, 1);

	// (b2) Colab returns malformed answers -> parseAnswers fails -> falls back to JEV_CHAIN
	const resBadParse = await classifyJev(reg, ctx, {
		colabMode: "primary",
		colabClient: {
			postJudge: async () => ({ ok: true, body: { answers: { q: { type: "noul", noul: "nan" } } } }),
		},
	});
	assert.equal(resBadParse.provider, "commandcode/typesafe/jev");
	assert.equal(reg.calls.length, 2);
});

test("primary mode: aborted signal stops immediately without fallback; invalid XIEGENT_COLAB_JUDGE_MODE means off", async () => {
	const dir = tmpDir("jev-primary-abort-");
	const shadowLogFile = path.join(dir, "shadow.jsonl");
	const ctx = { state: "hi", questions: { q: { type: "bool", instructions: "ok" } } };

	// Pre-aborted signal in primary mode
	let colabCalls = 0;
	const reg1 = makeRegistry({ commandcode: { answers: { q: { type: "bool", probability: 0.5 } }, stopReason: "stop" } });
	const ac1 = new AbortController();
	ac1.abort();
	const r1 = await classifyJev(reg1, ctx, {
		colabMode: "primary",
		signal: ac1.signal,
		colabClient: {
			postJudge: async () => {
				colabCalls += 1;
				return { ok: true, body: { answers: { q: { type: "noul", noul: 0.9 } } } };
			},
		},
	});
	assert.equal(r1.stopReason, "aborted");
	assert.equal(colabCalls, 0);
	assert.equal(reg1.calls.length, 0);

	// Aborted mid-flight in primary mode -> must not fall back to JEV_CHAIN
	const ac2 = new AbortController();
	const r2 = await classifyJev(reg1, ctx, {
		colabMode: "primary",
		signal: ac2.signal,
		colabClient: {
			postJudge: async () => {
				ac2.abort();
				return { ok: false, reason: "network", error: "aborted" };
			},
		},
	});
	assert.equal(r2.stopReason, "aborted");
	assert.equal(reg1.calls.length, 0);

	// Invalid XIEGENT_COLAB_JUDGE_MODE values ("PRIMARY ", "foo", "") fall back to off (2026-12-09: shadow is opt-in):
	// the Jev chain runs once, Colab is never called and no shadow line is written.
	const prev = process.env.XIEGENT_COLAB_JUDGE_MODE;
	try {
		for (const badMode of ["PRIMARY ", "foo", ""]) {
			process.env.XIEGENT_COLAB_JUDGE_MODE = badMode;
			let badModeColabCalls = 0;
			const regMode = makeRegistry({
				commandcode: { answers: { q: { type: "bool", probability: 0.25 } }, stopReason: "stop" },
			});
			const rMode = await classifyJev(regMode, ctx, {
				shadowLogFile,
				colabClient: {
					postJudge: async () => {
						badModeColabCalls += 1;
						return { ok: true, body: { answers: { q: { type: "noul", noul: 0.9 } } } };
					},
				},
			});
			assert.equal(rMode.provider, "commandcode/typesafe/jev", `mode=${JSON.stringify(badMode)} should use the Jev chain`);
			assert.equal(rMode.answers.q.probability, 0.25);
			assert.equal(regMode.calls.length, 1);
			await new Promise((r) => setTimeout(r, 30));
			assert.equal(badModeColabCalls, 0, `mode=${JSON.stringify(badMode)} must not call Colab`);
		}
		assert.equal(fs.existsSync(shadowLogFile), false, "an unknown mode must not write a shadow log");
	} finally {
		if (prev === undefined) delete process.env.XIEGENT_COLAB_JUDGE_MODE;
		else process.env.XIEGENT_COLAB_JUDGE_MODE = prev;
	}
});

test("XIEGENT_COLAB_JUDGE_MODE unset: no Colab call even with an online bus and a session file; shadow and primary stay opt-in", async () => {
	const dir = tmpDir("jev-unset-mode-");
	const shadowLogFile = path.join(dir, "shadow.jsonl");
	const ctx = { state: "hello", questions: { q: { type: "bool", instructions: "ok" } } };
	const home = writeSession(path.join(dir, "csearch"), "unset-mode-secret-key");
	const prev = process.env.XIEGENT_COLAB_JUDGE_MODE;
	delete process.env.XIEGENT_COLAB_JUDGE_MODE;
	const calls = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (url) => {
		calls.push(String(url));
		return new Response(JSON.stringify({ model: "Qwen/Qwen3-Reranker-4B", answers: { q: { type: "noul", noul: 0.65 } } }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
	publishColabStatus(true, ONLINE_EVENT);
	try {
		assert.equal(resolveColabJudgeMode(), "off");
		// Default client path: bus online + valid session file, but no mode -> nothing reaches the network.
		const reg = makeRegistry({ commandcode: { answers: { q: { type: "bool", probability: 0.7 } }, stopReason: "stop" } });
		const res = await classifyJev(reg, ctx, { csearchHome: home, shadowLogFile });
		assert.equal(res.provider, "commandcode/typesafe/jev");
		assert.equal(res.answers.q.probability, 0.7);
		assert.equal(reg.calls.length, 1);
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(calls.length, 0, "no Colab request may be sent when the variable is unset");
		assert.equal(fs.existsSync(shadowLogFile), false);

		// An injected client is not called either.
		let injectedCalls = 0;
		const reg2 = makeRegistry({ commandcode: { answers: { q: { type: "bool", probability: 0.7 } }, stopReason: "stop" } });
		await classifyJev(reg2, ctx, {
			shadowLogFile,
			colabClient: {
				postJudge: async () => {
					injectedCalls += 1;
					return { ok: true, body: { answers: { q: { type: "noul", noul: 0.9 } } } };
				},
			},
		});
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(injectedCalls, 0);

		// Opt-in still works: the same setup with the variable set to "shadow" calls Colab once and logs it.
		process.env.XIEGENT_COLAB_JUDGE_MODE = "shadow";
		assert.equal(resolveColabJudgeMode(), "shadow");
		const reg3 = makeRegistry({ commandcode: { answers: { q: { type: "bool", probability: 0.7 } }, stopReason: "stop" } });
		await classifyJev(reg3, ctx, { csearchHome: home, shadowLogFile });
		await waitForLogLines(shadowLogFile, 1);
		assert.equal(calls.length, 1);
		process.env.XIEGENT_COLAB_JUDGE_MODE = "primary";
		assert.equal(resolveColabJudgeMode(), "primary");
	} finally {
		globalThis.fetch = origFetch;
		resetColabOnlineBusForTest();
		if (prev === undefined) delete process.env.XIEGENT_COLAB_JUDGE_MODE;
		else process.env.XIEGENT_COLAB_JUDGE_MODE = prev;
	}
});

test("Scenario 8-3: /colab-judge command via xiegent-review factory skips corrupt lines, reports 3건 중 2건 일치 (66.7%), caller stats, avg ms, and empty-log notice", async () => {
	const { default: xiegentReview } = await import("../extensions/xiegent-review/index.ts");
	const commands = new Map();
	const fakePi = {
		on: () => () => {},
		registerTool: () => {},
		registerCommand: (name, def) => void commands.set(name, def),
		registerProvider: () => {},
		registerMessageRenderer: () => {},
		registerFlag: () => {},
		registerShortcut: () => {},
		sendMessage: async () => {},
		sendUserMessage: () => {},
	};
	await xiegentReview(fakePi);

	const cmd = commands.get("colab-judge");
	assert.ok(cmd && typeof cmd.handler === "function", "/colab-judge command should be registered");

	const logFile = defaultShadowLogFile();
	fs.rmSync(logFile, { force: true });
	try {
		const notes = [];
		const ctx = {
			ui: {
				notify: (msg, level) => notes.push({ msg, level }),
			},
		};

		// Empty / missing log file
		await cmd.handler("", ctx);
		assert.equal(notes.length, 1);
		assert.match(notes[0].msg, /없습니다|기록/);

		// 3 valid lines (2 agree, 1 disagree) + 1 broken JSON line
		fs.mkdirSync(path.dirname(logFile), { recursive: true });
		fs.writeFileSync(
			logFile,
			[
				JSON.stringify({ ts: "2026-11-19T00:00:00Z", caller: "tier,effort,risky", questionIds: ["tier", "effort", "risky"], jev: {}, colab: {}, agree: true, jevMs: 100, colabMs: 40, colabError: null }),
				"{corrupt-json-line",
				JSON.stringify({ ts: "2026-11-19T00:00:01Z", caller: "tier,effort,risky", questionIds: ["tier", "effort", "risky"], jev: {}, colab: {}, agree: true, jevMs: 200, colabMs: 60, colabError: null }),
				JSON.stringify({ ts: "2026-11-19T00:00:02Z", caller: "retro", questionIds: ["pointed"], jev: {}, colab: {}, agree: false, jevMs: 300, colabMs: 80, colabError: null }),
				"",
			].join("\n"),
			"utf8",
		);

		notes.length = 0;
		await cmd.handler("", ctx);
		assert.equal(notes.length, 1);
		const out = notes[0].msg;
		assert.ok(out.includes("3건 중 2건 일치 (66.7%)"), `unexpected summary: ${out}`);
		assert.ok(out.includes("1건"), `expected bad-line count in: ${out}`);
		assert.ok(out.includes("tier,effort,risky"), `expected caller breakdown in: ${out}`);
		assert.ok(out.includes("retro"), `expected caller breakdown in: ${out}`);
		assert.ok(out.includes("200ms") && out.includes("60ms"), `expected average latencies in: ${out}`);
	} finally {
		fs.rmSync(logFile, { force: true });
	}
});

test("default client: only a session file plus an online bus reaches the network, and the api_key never reaches the log", async () => {
	const dir = tmpDir("jev-default-client-");
	const reg = makeRegistry({
		commandcode: { answers: { q: { type: "bool", probability: 0.7 } }, stopReason: "stop" },
	});
	const ctx = { state: "hello", questions: { q: { type: "bool", instructions: "ok" } } };
	const key = "default-path-secret-key-777";
	const home = writeSession(path.join(dir, "csearch"), key);
	const shadowLogFile = path.join(dir, "shadow.jsonl");
	const calls = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), auth: init?.headers?.Authorization });
		if (calls.length === 1) {
			return new Response(JSON.stringify({ model: "Qwen/Qwen3-Reranker-4B", answers: { q: { type: "noul", noul: 0.65 } } }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		// Echo the key back in the error body: scrubbing has to keep it out of the log.
		return new Response(`internal error, key=${key}`, { status: 500 });
	};
	publishColabStatus(true, ONLINE_EVENT);
	try {
		// (1) success: the default resolveClient path sends the key as a bearer token
		await classifyJev(reg, ctx, { colabMode: "shadow", csearchHome: home, shadowLogFile });
		await waitForLogLines(shadowLogFile, 1);
		assert.equal(calls.length, 1);
		assert.match(calls[0].url, /\/v1\/judge$/);
		assert.equal(calls[0].auth, `Bearer ${key}`);
		const okEntry = JSON.parse(fs.readFileSync(shadowLogFile, "utf8").split("\n").filter(Boolean)[0]);
		assert.equal(okEntry.colabError, null);
		assert.equal(okEntry.colab.q.probability, 0.65);

		// (2) HTTP 500 whose body carries the key: the log line keeps only the scrubbed HTTP status
		await classifyJev(reg, ctx, { colabMode: "shadow", csearchHome: home, shadowLogFile });
		const lines = await waitForLogLines(shadowLogFile, 2);
		assert.equal(calls.length, 2);
		const errEntry = JSON.parse(lines[1]);
		assert.equal(errEntry.colab, null);
		assert.match(errEntry.colabError, /HTTP 500/);
		const raw = fs.readFileSync(shadowLogFile, "utf8");
		assert.ok(!raw.includes(key), "the api_key must never reach the shadow log");
	} finally {
		globalThis.fetch = origFetch;
		resetColabOnlineBusForTest();
	}
});

test("bus off (or no session file): 0 fetch calls and 0 shadow lines for shadow and primary", async () => {
	const dir = tmpDir("jev-bus-off-");
	const shadowLogFile = path.join(dir, "shadow.jsonl");
	const ctx = { state: "hello", questions: { q: { type: "bool", instructions: "ok" } } };
	const home = writeSession(path.join(dir, "csearch"), "bus-off-secret-key");
	const noSessionHome = path.join(dir, "no-session");
	fs.mkdirSync(noSessionHome, { recursive: true });

	let fetchCalls = 0;
	const origFetch = globalThis.fetch;
	globalThis.fetch = async () => {
		fetchCalls += 1;
		throw new Error("should not fetch");
	};
	try {
		// (2) valid session file, bus off -> both modes stay off
		publishColabStatus(false);
		for (const colabMode of ["shadow", "primary"]) {
			const reg = makeRegistry({ commandcode: { answers: { q: { type: "bool", probability: 0.4 } }, stopReason: "stop" } });
			const res = await classifyJev(reg, ctx, { colabMode, csearchHome: home, shadowLogFile });
			assert.equal(res.provider, "commandcode/typesafe/jev", `${colabMode} with the bus off must use the Jev chain`);
			assert.equal(res.answers.q.probability, 0.4);
			assert.equal(reg.calls.length, 1);
		}
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(fetchCalls, 0);
		assert.equal(fs.existsSync(shadowLogFile), false);

		// (3) stale online bus but no session file -> still off
		publishColabStatus(true, ONLINE_EVENT);
		for (const colabMode of ["shadow", "primary"]) {
			const reg = makeRegistry({ commandcode: { answers: { q: { type: "bool", probability: 0.4 } }, stopReason: "stop" } });
			const res = await classifyJev(reg, ctx, { colabMode, csearchHome: noSessionHome, shadowLogFile });
			assert.equal(res.provider, "commandcode/typesafe/jev", `${colabMode} without a session file must use the Jev chain`);
			assert.equal(reg.calls.length, 1);
		}
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(fetchCalls, 0);
		assert.equal(fs.existsSync(shadowLogFile), false);
	} finally {
		globalThis.fetch = origFetch;
		resetColabOnlineBusForTest();
	}
});

test("shadow mode logs a slow Colab answer arriving after the caller signal aborted, but logs nothing when Jev itself aborted", async () => {
	const dir = tmpDir("jev-slow-colab-");
	const ctx = { state: "hello", questions: { q: { type: "bool", instructions: "ok" } } };

	// (4) caller signal aborted (50ms) after Jev finished, before Colab answered (120ms) -> the line IS written
	const shadowLogFile = path.join(dir, "shadow.jsonl");
	const reg = makeRegistry({ commandcode: { answers: { q: { type: "bool", probability: 0.8 } }, stopReason: "stop" } }, 10);
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), 50);
	try {
		const res = await classifyJev(reg, ctx, {
			colabMode: "shadow",
			shadowLogFile,
			signal: ac.signal,
			colabClient: {
				postJudge: async () => {
					await new Promise((r) => setTimeout(r, 120));
					return { ok: true, body: { answers: { q: { type: "noul", noul: 0.75 } } } };
				},
			},
		});
		assert.equal(res.stopReason, "stop");
		assert.equal(res.answers.q.probability, 0.8);
		const lines = await waitForLogLines(shadowLogFile, 1);
		const entry = JSON.parse(lines[0]);
		assert.equal(ac.signal.aborted, true, "the caller signal must already be aborted when the line is written");
		assert.equal(entry.colab.q.probability, 0.75);
		assert.equal(entry.colabError, null);
		assert.ok(entry.colabMs >= 100, `expected a slow Colab answer, got colabMs=${entry.colabMs}`);
	} finally {
		clearTimeout(timer);
	}

	// (5) Jev itself is aborted -> no line at all, even though Colab answered
	const abortedLogFile = path.join(dir, "aborted.jsonl");
	const abortedReg = makeRegistry({ commandcode: { answers: {}, stopReason: "aborted", errorMessage: "aborted" } });
	await classifyJev(abortedReg, ctx, {
		colabMode: "shadow",
		shadowLogFile: abortedLogFile,
		colabClient: {
			postJudge: async () => ({ ok: true, body: { answers: { q: { type: "noul", noul: 0.75 } } } }),
		},
	});
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(fs.existsSync(abortedLogFile), false);
});

test("primary mode: a caller timeoutMs halves the Colab budget, so a stalled Colab still leaves room for the Jev fallback", async () => {
	const ctx = { state: "hello", questions: { q: { type: "bool", instructions: "ok" } } };
	const reg = makeRegistry({ commandcode: { answers: { q: { type: "bool", probability: 0.3 } }, stopReason: "stop" } });

	// (5) Colab never answers: its budget is 100ms (half of 200), so the Jev chain runs inside the caller's deadline
	let colabTimeoutMs = null;
	const t0 = performance.now();
	const res = await classifyJev(reg, ctx, {
		colabMode: "primary",
		timeoutMs: 200,
		colabClient: {
			postJudge: async (req, opts) => {
				colabTimeoutMs = opts?.timeoutMs ?? null;
				await new Promise((r) => setTimeout(r, 5000).unref());
				return { ok: true, body: { answers: { q: { type: "noul", noul: 0.9 } } } };
			},
		},
	});
	const elapsed = performance.now() - t0;
	assert.equal(colabTimeoutMs, 100, "Colab should get half of the caller's 200ms budget");
	assert.equal(res.provider, "commandcode/typesafe/jev");
	assert.equal(res.stopReason, "stop");
	assert.equal(res.answers.q.probability, 0.3);
	assert.ok(elapsed < 200, `expected the Jev fallback within the caller budget, took ${elapsed}ms`);

	// No caller timeoutMs: the Colab budget stays COLAB_JUDGE_TIMEOUT_MS (3000ms)
	let defaultBudget = null;
	const resDefault = await classifyJev(reg, ctx, {
		colabMode: "primary",
		colabClient: {
			postJudge: async (req, opts) => {
				defaultBudget = opts?.timeoutMs ?? null;
				return { ok: true, body: { answers: { q: { type: "noul", noul: 0.55 } } } };
			},
		},
	});
	assert.equal(defaultBudget, 3000);
	assert.equal(resDefault.provider, "colab/qwen3-reranker");
});
