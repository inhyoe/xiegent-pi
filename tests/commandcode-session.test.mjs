// Command Code session id (extensions/xiegent-review/jev/index.ts).
// From 2026-12-23 00:00 UTC, GOAT/Pro/Max chat calls without a session id fail with
// 400 session_id_required. Pi sends one on Chat Completions only when the model sets
// compat.sendSessionAffinityHeaders. The id is the pi session id, which an in-memory
// --no-session child still has. System One (typesafe/jev) is a decision model and stays exempt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import childEntry from "../extensions/child-entry.ts";
import xiegentJev from "../extensions/xiegent-review/jev/index.ts";
import { createScenario } from "./helpers/scenario-session.mjs";

const CHAT_ID = "deepseek/deepseek-v4.1-flash-fast";
/** Placeholder credential. Not assigned as a quoted apiKey literal: public-check flags that shape. */
const PLACEHOLDER_KEY = "x";

function registration() {
	let name;
	let config;
	const handlers = new Map();
	xiegentJev({
		registerProvider: (provider, cfg) => {
			name = provider;
			config = cfg;
		},
		registerCommand: () => {},
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	});
	assert.equal(name, "commandcode");
	return { config, handlers };
}

function chatModel(config) {
	const def = config.models.find((model) => model.id === CHAT_ID);
	assert.ok(def, "DeepSeek chat model is registered");
	// registerProvider's extension composer spreads the definition and fills provider + baseUrl.
	return { ...def, provider: "commandcode", baseUrl: def.baseUrl ?? config.baseUrl, headers: undefined };
}

function sessionHandler(handlers) {
	const list = handlers.get("before_provider_headers");
	assert.equal(list?.length, 1);
	return list[0];
}

function headerMap(headers) {
	const out = {};
	if (!headers) return out;
	if (typeof headers.forEach === "function") {
		headers.forEach((value, key) => {
			out[String(key).toLowerCase()] = String(value);
		});
		return out;
	}
	const entries = Array.isArray(headers) ? headers : Object.entries(headers);
	for (const [key, value] of entries) out[String(key).toLowerCase()] = String(value);
	return out;
}

/** One Chat Completions attempt. The fake fetch records headers and fails the body so nothing is parsed. */
async function captureChat(model, sessionId, extra = {}, streamFn = streamSimple) {
	const seen = [];
	const fetch = async (url, init) => {
		seen.push({ url: String(url), headers: headerMap(init?.headers) });
		return new Response(JSON.stringify({ error: { message: "stopped", type: "invalid_request_error" } }), {
			status: 400,
			headers: { "content-type": "application/json" },
		});
	};
	const stream = await streamFn(
		model,
		{ messages: [{ role: "user", content: "ping", timestamp: Date.now() }] },
		{ apiKey: PLACEHOLDER_KEY, sessionId, fetch, maxRetries: 0, ...extra },
	);
	try {
		await stream.result();
	} catch {
		// The fake response is an error on purpose. The headers were already sent.
	}
	assert.equal(seen.length, 1, "the chat client made one request");
	assert.match(seen[0].url, /\/chat\/completions$/);
	return seen[0].headers;
}

test("DeepSeek chat model turns on Pi session affinity; the Jev classifier does not", () => {
	const { config } = registration();
	const chat = config.models.find((model) => model.id === CHAT_ID);
	const jev = config.models.find((model) => model.id === "typesafe/jev");
	assert.equal(chat.api, "openai-completions");
	assert.equal(chat.compat.sendSessionAffinityHeaders, true);
	assert.equal(jev.type, "classifier");
	assert.equal(jev.api, "commandcode-system-one");
	assert.equal(jev.compat, undefined);
	assert.equal(config.compat, undefined, "provider-level compat is not copied onto extension models");
});

test("a chat call sends the same session id on x-session-affinity and session_id", async () => {
	const model = chatModel(registration().config);
	const first = await captureChat(model, "conv-stable");
	const again = await captureChat(model, "conv-stable");
	const next = await captureChat(model, "conv-next");
	for (const headers of [first, again]) {
		assert.equal(headers["x-session-affinity"], "conv-stable");
		assert.equal(headers.session_id, "conv-stable");
	}
	assert.equal(next["x-session-affinity"], "conv-next");
	assert.equal(next.session_id, "conv-next");
	assert.equal(first["commandcode-session-id"], undefined);
});

test("compaction-style cache retention none still sends CommandCode-Session-Id when the hook set it", async () => {
	const model = chatModel(registration().config);
	const dropped = await captureChat(model, "conv-compact", { cacheRetention: "none" });
	assert.equal(dropped["x-session-affinity"], undefined);
	assert.equal(dropped.session_id, undefined);
	const kept = await captureChat(model, "conv-compact", {
		cacheRetention: "none",
		headers: { "CommandCode-Session-Id": "conv-compact" },
	});
	assert.equal(kept["commandcode-session-id"], "conv-compact");
	assert.equal(kept["x-session-affinity"], undefined);
});

test("a child scopes the session id to the routed request, not the selected model", async (t) => {
	const scenario = await createScenario({
		factories: [childEntry],
		hasUI: false,
		env: { PI_TASK_DEPTH: "1", XIEGENT_TASK_CODEGRAPH: "", XIEGENT_DOCS_MCP: "off" },
	});
	t.after(() => scenario.dispose());
	const { session } = scenario;
	const runtime = session.modelRuntime;
	await runtime.setRuntimeApiKey("commandcode", PLACEHOLDER_KEY);
	const chat = runtime.getModel("commandcode", CHAT_ID);
	assert.ok(chat);
	assert.equal(chat.compat.sendSessionAffinityHeaders, true);
	assert.equal(session.sessionManager.getSessionFile(), undefined);
	const stream = session.agent.streamFunction;
	// Virtual selections stay in agent state while pi passes the routed model to the stream.
	assert.notEqual(session.model.provider, chat.provider);
	const routed = await captureChat(chat, "summary-routing-id", { cacheRetention: "none" }, stream);
	await session.setModel(chat);
	const normal = await captureChat(chat, session.sessionId, {}, stream);
	assert.equal(normal.session_id, session.sessionId);
	assert.equal(normal["x-session-affinity"], session.sessionId);
	assert.equal(normal["commandcode-session-id"], session.sessionId);
	assert.equal(normal["x-xiegent-commandcode-chat"], undefined);
	assert.equal(routed["x-xiegent-commandcode-chat"], undefined);

	runtime.registerProvider("test-other", {
		baseUrl: "https://other.invalid/v1",
		apiKey: PLACEHOLDER_KEY,
		models: [{ ...chat, compat: undefined }],
	});
	const other = await captureChat(runtime.getModel("test-other", CHAT_ID), session.sessionId, {}, stream);
	assert.deepEqual(
		[routed["commandcode-session-id"], other["commandcode-session-id"]],
		[session.sessionId, undefined],
	);
	assert.deepEqual(scenario.errors, []);
});

test("the header hook uses the pi session id for Command Code chat and skips other models", () => {
	const { config, handlers } = registration();
	const hook = sessionHandler(handlers);
	const chatHeaders = config.models.find((model) => model.id === CHAT_ID).headers;
	const headers = { ...chatHeaders, "User-Agent": "xiegent/0.1" };
	hook({ type: "before_provider_headers", headers }, {
		model: { provider: "commandcode", id: CHAT_ID, api: "openai-completions" },
		sessionManager: { getSessionId: () => "sess-child" },
	});
	assert.equal(headers["CommandCode-Session-Id"], "sess-child");

	const again = { ...chatHeaders, "CommandCode-Session-Id": "already" };
	hook({ type: "before_provider_headers", headers: again }, {
		model: { provider: "commandcode", api: "openai-completions" },
		sessionManager: { getSessionId: () => "sess-other" },
	});
	assert.equal(again["CommandCode-Session-Id"], "already");

	const other = {};
	hook({ type: "before_provider_headers", headers: other }, {
		model: { provider: "anthropic", api: "anthropic-messages" },
		sessionManager: { getSessionId: () => "sess-lead" },
	});
	assert.equal(other["CommandCode-Session-Id"], undefined);

	const classifier = {};
	hook({ type: "before_provider_headers", headers: classifier }, {
		model: { provider: "commandcode", api: "commandcode-system-one", type: "classifier" },
		sessionManager: { getSessionId: () => "sess-jev" },
	});
	assert.equal(classifier["CommandCode-Session-Id"], undefined);
});

test("System One classification does not send a session id", async () => {
	const { config } = registration();
	const classify = config.classifiers["commandcode-system-one"].classify;
	const seen = [];
	const fetch = async (url, init) => {
		seen.push({ url: String(url), headers: headerMap(init?.headers) });
		return new Response(JSON.stringify({ answers: { q: { type: "noul", noul: 0.5 } }, usage: { input_tokens: 1, output_tokens: 1 } }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
	const model = config.models.find((item) => item.id === "typesafe/jev");
	const result = await classify(
		model,
		{ state: "hello", questions: { q: { type: "bool", instructions: "yes?" } } },
		{
			apiKey: PLACEHOLDER_KEY, fetch, sessionId: "should-not-be-sent",
			headers: { "CommandCode-Session-Id": "sess-chat", "X-Session-Affinity": "sess-chat", session_id: "sess-chat", "X-Trace": "kept" },
		},
	);
	assert.equal(result.stopReason, "stop");
	assert.equal(seen.length, 1);
	assert.match(seen[0].url, /\/systemone$/);
	assert.equal(seen[0].headers["x-session-affinity"], undefined);
	assert.equal(seen[0].headers.session_id, undefined);
	assert.equal(seen[0].headers["commandcode-session-id"], undefined);
	assert.equal(seen[0].headers["x-trace"], "kept");
});

test("an in-memory --no-session pi session still has one stable id", () => {
	const cwd = process.cwd();
	const child = SessionManager.inMemory(cwd);
	const other = SessionManager.inMemory(cwd);
	const id = child.getSessionId();
	assert.match(id, /^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$/);
	assert.equal(child.getSessionId(), id);
	assert.notEqual(other.getSessionId(), id);
	assert.equal(child.getSessionFile(), undefined);
});
