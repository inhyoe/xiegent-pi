// codex fast mode: the thinking-pin factory's before_provider_request handler adds service_tier "priority" to the active
// codex model's own request and leaves every other payload alone (real factory, fake pi).
import assert from "node:assert/strict";
import { test } from "node:test";
import thinkingPin from "../extensions/xiegent-ux/thinking-pin/index.ts";

const STATE_KEY = Symbol.for("xiegent.thinkingPin.v1");
const CODEX = { provider: "openai-codex-3", api: "openai-codex-responses", id: "gpt-6.2-astra" };
const CLAUDE = { provider: "anthropic", api: "anthropic-messages", id: "claude-opus-5-5" };

function handler() {
	delete globalThis[STATE_KEY];
	const handlers = [];
	thinkingPin({ on: (event, fn) => (event === "before_provider_request" && handlers.push(fn), () => {}) });
	assert.equal(handlers.length, 1, "still exactly one before_provider_request handler");
	return handlers[0];
}

const ctx = (model) => ({ model, hasUI: false, sessionManager: { getSessionId: () => "s1" } });
const codexBody = (extra = {}) => ({ model: "gpt-6.2-astra", input: [{ role: "user", content: "hi" }], stream: true, ...extra });

function withEnv(name, value, fn) {
	const saved = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
	try {
		return fn();
	} finally {
		if (saved === undefined) delete process.env[name];
		else process.env[name] = saved;
	}
}

test("the active codex model's request gets service_tier priority; the rest of the payload is unchanged", async () => {
	await withEnv("XIEGENT_CODEX_FAST", undefined, async () => {
		const body = codexBody();
		const out = await handler()({ type: "before_provider_request", payload: body }, ctx(CODEX));
		assert.deepEqual(out, { ...body, service_tier: "priority" });
		assert.equal(body.service_tier, undefined, "the original payload object is not mutated");
	});
});

test("left alone: another provider's request, another model id, a non-Responses body, an explicit tier", async () => {
	await withEnv("XIEGENT_CODEX_FAST", undefined, async () => {
		const before = handler();
		const claudeBody = { model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }] };
		assert.equal(await before({ payload: claudeBody }, ctx(CLAUDE)), undefined, "anthropic request");
		assert.equal(await before({ payload: codexBody({ model: "gpt-6.1-terra" }) }, ctx(CODEX)), undefined, "a side request for another model");
		assert.equal(await before({ payload: { model: "gpt-6.2-astra", messages: [] } }, ctx(CODEX)), undefined, "no input array");
		assert.equal(await before({ payload: codexBody({ service_tier: "flex" }) }, ctx(CODEX)), undefined, "an explicit tier wins");
		assert.equal(await before({ payload: codexBody() }, ctx(undefined)), undefined, "no active model");
		assert.equal(await before({ payload: codexBody() }, ctx({ ...CODEX, api: "openai-responses" })), undefined, "API-key OpenAI is not the plan");
	});
});

test("XIEGENT_CODEX_FAST=off turns it off; XIEGENT_THINKING_PIN=off does not", async () => {
	await withEnv("XIEGENT_CODEX_FAST", " OFF ", async () => {
		assert.equal(await handler()({ payload: codexBody() }, ctx(CODEX)), undefined);
	});
	await withEnv("XIEGENT_CODEX_FAST", undefined, () =>
		withEnv("XIEGENT_THINKING_PIN", "off", async () => {
			assert.equal((await handler()({ payload: codexBody() }, ctx(CODEX)))?.service_tier, "priority");
		}),
	);
});

test("a ctx whose model getter throws fails open (payload unchanged, no throw)", async () => {
	await withEnv("XIEGENT_CODEX_FAST", undefined, async () => {
		const bad = {
			hasUI: false,
			sessionManager: { getSessionId: () => "s1" },
			get model() {
				throw new Error("boom");
			},
		};
		assert.equal(await handler()({ payload: codexBody() }, bad), undefined);
	});
});
