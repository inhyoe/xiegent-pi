// Jev provider fallback (extensions/shared/jev-fallback.ts) with a fake model registry.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyJev } from "../extensions/shared/jev-fallback.ts";

/** results: provider -> classify result (or "throw"); providers missing from results are not registered. */
function registry(results) {
	const calls = [];
	return {
		calls,
		findOfType: (type, provider, id) => (type === "classifier" && provider in results ? { provider, id } : undefined),
		classify: async (model, _context, options) => {
			calls.push({ provider: model.provider, options });
			const r = results[model.provider];
			if (r === "throw") throw new Error("boom");
			return r;
		},
	};
}
const ok = (p) => ({ answers: { q: { type: "bool", probability: p } }, stopReason: "stop" });
const err = (m) => ({ answers: {}, stopReason: "error", errorMessage: m });

test("Command Code answers first when it works; options pass through unchanged", async () => {
	const reg = registry({ "vercel-ai-gateway": ok(0.1), opencode: ok(0.2), commandcode: ok(0.9) });
	const options = { maxRetries: 0, timeoutMs: 3000 };
	const r = await classifyJev(reg, {}, options);
	assert.equal(r.provider, "commandcode/typesafe/jev");
	assert.equal(r.answers.q.probability, 0.9);
	assert.equal(reg.calls.length, 1);
	assert.equal(reg.calls[0].options, options);
});

test("Command Code error (e.g. expired key) falls back to OpenCode's free Jev", async () => {
	const reg = registry({ commandcode: err("401 expired"), opencode: ok(0.8), "vercel-ai-gateway": ok(0.1) });
	const r = await classifyJev(reg, {});
	assert.equal(r.provider, "opencode/jev-1.13-free");
	assert.equal(r.answers.q.probability, 0.8);
});

test("a thrown error also falls back; both failing returns the last error", async () => {
	assert.equal((await classifyJev(registry({ commandcode: "throw", opencode: ok(0.7) }), {})).provider, "opencode/jev-1.13-free");
	const r = await classifyJev(registry({ commandcode: err("a"), "vercel-ai-gateway": err("b") }), {});
	assert.equal(r.stopReason, "error");
	assert.equal(r.errorMessage, "b");
});

test("aborted stops without fallback", async () => {
	const reg = registry({ commandcode: { answers: {}, stopReason: "aborted" }, opencode: ok(0.5) });
	const r = await classifyJev(reg, {});
	assert.equal(r.stopReason, "aborted");
	assert.equal(reg.calls.length, 1);
});

test("unregistered providers are skipped; none registered is an error", async () => {
	assert.equal((await classifyJev(registry({ "vercel-ai-gateway": ok(0.6) }), {})).provider, "vercel-ai-gateway/typesafe-ai/jev");
	assert.equal((await classifyJev(registry({}), {})).stopReason, "error");
});

test("Vercel is tried last, after Command Code and OpenCode both fail", async () => {
	const reg = registry({ "vercel-ai-gateway": ok(0.84), commandcode: err("401 expired"), opencode: err("402") });
	const r = await classifyJev(reg, {});
	assert.equal(r.provider, "vercel-ai-gateway/typesafe-ai/jev");
	assert.deepEqual(reg.calls.map((c) => c.provider), ["commandcode", "opencode", "vercel-ai-gateway"]);
});

test("Command Code Jev usage reports the charged amount, not the per-million-token rate", async () => {
	const { parseUsage } = await import("../extensions/xiegent-review/jev/index.ts");
	for (const [count, expected] of [[0, 0], [1000, 0.000042], [1_000_000, 0.042]]) {
		const usage = parseUsage({ input_tokens: count, output_tokens: 12 });
		assert.equal(usage.totalTokens, count + 12);
		assert.equal(usage.cost.input, expected);
		assert.equal(usage.cost.total, expected);
	}
});
