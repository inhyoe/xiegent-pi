// Usage-limit model switching in createRetrier (extensions/xiegent-task/retry.ts), with a scripted fake runChild.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRetrier, limitKind, RESUME_NOTE } from "../extensions/xiegent-task/retry.ts";

/** Loads a fresh retrier (own rest map) with runChild replaced by a script: each entry is the attempt's outcome. */
function load(script) {
	const calls = [];
	const rests = new Map();
	// Like runChild: `error` stands for the provider's error message, so state.limit is derived from it.
	const runChild = async (spec, state) => {
		const step = script[calls.length] ?? { ok: true };
		calls.push({ model: spec.model, prompt: spec.prompt });
		state.usage.toolCalls += step.tools ?? 0;
		Object.assign(state, step.ok ? { status: "completed", output: "done" } : { status: "error", error: step.error, limit: step.limit ?? limitKind(step.error) });
		return state;
	};
	const isDone = (s) => ["completed", "error", "cancelled"].includes(s.status);
	const { runWithRetry } = createRetrier({ runChild, rests, maskModel: (x) => x, isDone });
	return { runWithRetry, limitKind, rests, calls, RESUME_NOTE };
}
const spec = (over = {}) => ({ label: "t", target: "agent:backend", prompt: "do it", tools: ["read", "edit", "bash"], model: "A", fallback: ["B", "C"], ...over });
const state = () => ({ status: "queued", items: [], output: "", usage: { toolCalls: 0 }, failures: 0 });

test("error text classification", () => {
	const { limitKind } = load([]);
	for (const e of ["429 Too Many Requests", "You exceeded your current quota", "usage limit reached", "rate_limit_error", "insufficient balance"]) assert.equal(limitKind(e), "quota", e);
	for (const e of ["401 Unauthorized", "invalid api key", "Your key has expired", "No API key for provider: dlab"]) assert.equal(limitKind(e), "refused", e);
	for (const e of ["403: Free tier users do not have access", "403 Forbidden", "access denied", "permission_error", "client_attestation_denied"]) assert.equal(limitKind(e), "denied", e);
	assert.equal(limitKind('meta API error (403): {"code":"client_attestation_denied","message":"This API key is billed to a Vendor Code subscription, and this request does not carry Vendor Code\'s builtin tool declarations. Please retry your request with a tool declaration that matches your subscription.","type":"permission_error"}'), "denied");
	assert.equal(limitKind("403 invalid api key"), "refused", "a 403 that also matches the refused pattern stays refused");
	for (const e of ["exit code 1", "timed out after 20 min", "finished without a text answer", "Cannot find module billing-client", "quota-utils failed to load", "rate-limiter crashed", "EACCES: permission denied", undefined])
		assert.equal(limitKind(e), undefined, e);
	assert.equal(limitKind("rate_limit_error: slow down"), "quota");
});

test("a missing model (404 model_not_found) counts as a usage limit: fallback now, rest 30 minutes, not the session", async () => {
	const metaError = 'meta API error (404): {"code":"model_not_found","message":"The requested model was not found.","param":null,"type":"invalid_request_error"}';
	const { limitKind } = load([]);
	for (const e of [metaError, "The requested model was not found.", "model not found: vendor-x", "unknown model 'foo'", "no such model"]) assert.equal(limitKind(e), "quota", e);
	// Other 404s and "not found" texts stay unclassified.
	for (const e of ["404 page not found", "file not found: a.ts", "Cannot find module billing-client", "module not found"]) assert.equal(limitKind(e), undefined, e);

	const r = load([{ error: metaError, tools: 2 }, { ok: true }]);
	const s = await r.runWithRetry(spec(), state(), 1, 0, undefined, () => {});
	assert.equal(s.status, "completed");
	assert.deepEqual(r.calls.map((c) => c.model), ["A", "B"], "switches to the fallback without using a retry");
	const until = r.rests.get("A");
	assert.ok(Number.isFinite(until) && until > Date.now(), "A rests for a while, not for the session");
});

test("a usage limit after edits switches to the next model at once, with a resume note, without using a retry", async () => {
	const r = load([{ error: "429 usage limit", tools: 3 }, { ok: true }]);
	const s = state();
	await r.runWithRetry(spec(), s, 4, 0, undefined, () => {});
	assert.equal(s.status, "completed");
	assert.deepEqual(r.calls.map((c) => c.model), ["A", "B"]);
	assert.equal(r.calls[0].prompt, "do it");
	assert.ok(r.calls[1].prompt.endsWith(r.RESUME_NOTE));
	assert.match(s.items[0].text, /usage limit, switching model/);
	assert.ok(r.rests.get("A") > Date.now());
});

test("a 429 without limit wording is shown as a server rejection, not a confirmed quota; a limit body keeps the usage-limit wording", async () => {
	const why = async (error, limit) => {
		const s = state();
		await load([{ error, limit, tools: 1 }, { ok: true }]).runWithRetry(spec(), s, 4, 0, undefined, () => {});
		return s.items[0].text;
	};
	for (const e of ["429 Too Many Requests", "RESOURCE_EXHAUSTED"]) {
		const t = await why(e);
		assert.match(t, /server rejected \(429\), not a confirmed quota, switching model/, e);
		assert.doesNotMatch(t, /usage limit/, e);
	}
	assert.match(await why("429 quota exceeded, resets at 2099-01-01T00:00:00Z"), /usage limit, switching model/);
	assert.match(await why("429 usage limit"), /usage limit, switching model/);
	for (const e of ["429 quota_exceeded", "RESOURCE_EXHAUSTED: QUOTA_EXHAUSTED", '429 {"resets_at":"2099-01-01T00:00:00Z"}']) assert.match(await why(e), /usage limit, switching model/, e);
	// No body or a non-string body: no exception, the existing wording.
	for (const e of [undefined, null, 429]) assert.match(await why(e, "quota"), /usage limit, switching model/, String(e));
});

test("a Codex account whose ChatGPT plan does not offer the model is refused for the session; the next task skips that account", async () => {
	// Real text from `pi-bolt --print` on a second Codex account's gpt-6.2-astra (2026-12-05); a third account runs the same model.
	const codexPlan = "Codex error: The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.";
	assert.equal(limitKind(codexPlan), "refused");
	for (const e of ["this feature is not supported", "tool use is not supported for this request", "model is not supported"]) assert.equal(limitKind(e), undefined, e);
	const r = load([{ error: codexPlan }, { ok: true }, { ok: true }]);
	const chain = { model: "openai-2/gpt-6.2-astra", fallback: ["openai-3/gpt-6.2-astra", "anthropic/claude-opus-5-5"] };
	await r.runWithRetry(spec(chain), state(), 4, 0, undefined, () => {});
	assert.equal(r.rests.get("openai-2/gpt-6.2-astra"), Number.POSITIVE_INFINITY);
	await r.runWithRetry(spec(chain), state(), 4, 0, undefined, () => {});
	assert.deepEqual(r.calls.map((c) => c.model), ["openai-2/gpt-6.2-astra", "openai-3/gpt-6.2-astra", "openai-3/gpt-6.2-astra"]);
});

test("a resting model is skipped by the next task; a refused key rests for the session", async () => {
	const r = load([{ error: "401 Unauthorized" }, { ok: true }, { ok: true }]);
	await r.runWithRetry(spec(), state(), 4, 0, undefined, () => {});
	assert.equal(r.rests.get("A"), Number.POSITIVE_INFINITY);
	await r.runWithRetry(spec(), state(), 4, 0, undefined, () => {});
	assert.deepEqual(r.calls.map((c) => c.model), ["A", "B", "B"]);
	assert.equal(r.calls[2].prompt, "do it"); // no edits before the refusal, so no resume note
});

test("a denied model (403) switches at once and rests ~30 minutes, not the session", async () => {
	const r = load([{ error: "403 Forbidden" }, { ok: true }]);
	const s = state();
	await r.runWithRetry(spec(), s, 4, 0, undefined, () => {});
	assert.equal(s.status, "completed");
	assert.deepEqual(r.calls.map((c) => c.model), ["A", "B"], "switches to the fallback without using a retry");
	const until = r.rests.get("A");
	assert.ok(Number.isFinite(until) && until > Date.now(), "A rests for a while, not for the session");
	assert.match(s.items[0].text, /access denied, switching model/);
});

test("a 403 that also matches the refused pattern rests for the session", async () => {
	const r = load([{ error: "403 invalid api key" }, { ok: true }]);
	await r.runWithRetry(spec(), state(), 4, 0, undefined, () => {});
	assert.equal(r.rests.get("A"), Number.POSITIVE_INFINITY);
	assert.deepEqual(r.calls.map((c) => c.model), ["A", "B"]);
});

test("other errors keep the old rules: no retry after edits; read-only retries use the next fallback", async () => {
	const edited = load([{ error: "exit code 1", tools: 2 }]);
	const s1 = state();
	await edited.runWithRetry(spec(), s1, 4, 2, undefined, () => {});
	assert.equal(s1.status, "error");
	assert.equal(edited.calls.length, 1);
	const ro = load([{ error: "exit code 1" }, { ok: true }]);
	const s2 = state();
	await ro.runWithRetry(spec({ tools: ["read", "grep"] }), s2, 4, 2, undefined, () => {});
	assert.equal(s2.status, "completed");
	assert.deepEqual(ro.calls.map((c) => c.model), ["A", "B"]);
});

test("every model limited: each is tried once, resting models are never retried, and the error is reported", async () => {
	const r = load([{ error: "429 quota exceeded" }, { error: "429 quota exceeded" }, { error: "429 quota exceeded" }, { ok: true }]);
	const s = state();
	await r.runWithRetry(spec(), s, 4, 2, undefined, () => {});
	assert.equal(s.status, "error");
	assert.deepEqual(r.calls.map((c) => c.model), ["A", "B", "C"]);
});

test("ordinary retries skip resting models", async () => {
	const r = load([{ error: "429 quota exceeded" }, { error: "exit code 1" }, { ok: true }]);
	const s = state();
	await r.runWithRetry(spec({ tools: ["read"], fallback: ["B"] }), s, 4, 2, undefined, () => {});
	// A rests after the limit; B fails normally and is retried itself, because A is still resting.
	assert.deepEqual(r.calls.map((c) => c.model), ["A", "B", "B"]);
	assert.equal(s.status, "completed");
});
