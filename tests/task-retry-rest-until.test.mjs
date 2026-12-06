import assert from "node:assert/strict";
import { test } from "node:test";
import { createRetrier, LIMIT_COOLDOWN_MS, limitKind, restUntil } from "../extensions/xiegent-task/retry.ts";

const DAY_MS = 24 * 60 * 60_000;

function makeRetrier(script, rests = new Map()) {
	const calls = [];
	const runChild = async (spec, state) => {
		const step = script[calls.length] ?? { ok: true };
		calls.push({ model: spec.model, prompt: spec.prompt });
		state.usage.toolCalls += step.tools ?? 0;
		Object.assign(
			state,
			step.ok
				? { status: "completed", output: "done" }
				: { status: "error", error: step.error, limit: step.limit ?? limitKind(step.error) },
		);
		return state;
	};
	const isDone = (s) => ["completed", "error", "cancelled"].includes(s.status);
	const { runWithRetry } = createRetrier({ runChild, rests, maskModel: (x) => x, isDone });
	return { runWithRetry, rests, calls };
}

const spec = (over = {}) => ({
	label: "t",
	target: "agent:backend",
	prompt: "do task",
	tools: ["read", "edit"],
	model: "anthropic/model-a",
	fallback: ["openai/fallback"],
	...over,
});
const freshState = () => ({ status: "queued", items: [], output: "", usage: { toolCalls: 0 }, failures: 0 });

test("S1: quota error with resets at <now+5h, ISO Z> rests until exact reset time and skips primary on second run", async () => {
	const targetMs = Date.now() + 5 * 60 * 60_000;
	const isoZ = new Date(targetMs).toISOString();
	const errorText = `API error 429 [request_id=req_123]: Subscription quota exhausted. Your usage window resets at ${isoZ}. (rate_limit_error)`;

	assert.equal(restUntil(errorText, "quota", targetMs - 5 * 60 * 60_000), targetMs);

	const rests = new Map();
	const r1 = makeRetrier([{ error: errorText }, { ok: true }], rests);
	const s1 = await r1.runWithRetry(spec(), freshState(), 1, 0, undefined, () => {});
	assert.equal(s1.status, "completed");
	assert.deepEqual(r1.calls.map((c) => c.model), ["anthropic/model-a", "openai/fallback"]);
	assert.equal(rests.get("anthropic/model-a"), targetMs, "rests must hold exact reset timestamp");
	assert.equal(s1.items.some((i) => i.text?.includes("attempt 1 failed")), true);

	// Second run of the same chain within the rest window starts on fallback directly without trying the primary
	const r2 = makeRetrier([{ ok: true }], rests);
	const s2 = await r2.runWithRetry(spec(), freshState(), 1, 0, undefined, () => {});
	assert.equal(s2.status, "completed");
	assert.deepEqual(r2.calls.map((c) => c.model), ["openai/fallback"]);
	assert.equal(s2.items.some((i) => i.text?.includes("attempt 1 failed")), false);
});

test("S2: quota error without reset text rests for 30 minutes", async () => {
	const now = 1_700_000_000_000;
	const err = 'API error 429: {"error": {"code": 429, "status": "RESOURCE_EXHAUSTED", "message": "Quota exceeded"}}';
	assert.equal(restUntil(err, "quota", now), now + LIMIT_COOLDOWN_MS);
	assert.equal(restUntil(undefined, "quota", now), now + LIMIT_COOLDOWN_MS);

	const rests = new Map();
	const before = Date.now();
	const r = makeRetrier([{ error: err }, { ok: true }], rests);
	await r.runWithRetry(spec(), freshState(), 1, 0, undefined, () => {});
	const after = Date.now();
	const rest = rests.get("anthropic/model-a");
	assert.ok(rest >= before + LIMIT_COOLDOWN_MS && rest <= after + LIMIT_COOLDOWN_MS);
});

test("S3: past, equal, malformed, or garbage reset times fall back to 30 minutes", () => {
	const now = Date.parse("2026-11-16T00:00:00Z");
	const expected = now + LIMIT_COOLDOWN_MS;
	const cases = [
		"429 resets at 2026-11-15T23:59:59Z", // past
		"429 resets at 2026-11-16T00:00:00Z", // equal to now
		"429 resets at 2026-13-45T99:00:00Z", // invalid month/day/hour
		"429 resets at 2026-02-30T10:00:00Z", // invalid calendar day
		"429 resets at 2026-11-16T24:00:00Z", // invalid hour 24
		"429 resets at 2026-11-16T12:60:00Z", // invalid minute 60
		"429 resets at 2026-11-16T12:00:60Z", // invalid second 60
		"429 resets at 2026-11-16T12:00:00+25:00", // invalid offset
		"429 resets at not-a-timestamp", // garbage
		"429 reset at tomorrow", // garbage
		"429 resets at 2026-13-01T00:00:00Z; resets at 2026-11-16T05:00:00Z", // only first occurrence inspected
	];
	for (const err of cases) {
		assert.equal(restUntil(err, "quota", now), expected, `failed for: ${err}`);
	}
});

test("S4: reset time beyond now + 24h is capped at now + 24h", () => {
	const now = Date.parse("2026-11-16T00:00:00Z");
	const beyond = "429 resets at 2026-11-18T00:00:00Z";
	assert.equal(restUntil(beyond, "quota", now), now + DAY_MS);

	const exact = "429 resets at 2026-11-17T00:00:00Z";
	assert.equal(restUntil(exact, "quota", now), now + DAY_MS);
});

test("S5: offset forms like +09:00 and singular/short forms parse to correct UTC instant", () => {
	const now = Date.parse("2026-11-16T00:00:00Z");
	// 2026-11-16T14:00:00+09:00 === 2026-11-16T05:00:00Z
	assert.equal(
		restUntil("429 resets at 2026-11-16T14:00:00+09:00", "quota", now),
		Date.parse("2026-11-16T05:00:00Z"),
	);
	// Without seconds, lowercase reset at, negative offset
	assert.equal(
		restUntil("429 reset at 2026-11-16T01:30-05:00", "quota", now),
		Date.parse("2026-11-16T06:30:00Z"),
	);
	// With milliseconds
	assert.equal(
		restUntil("429 resets at 2026-11-16T02:00:00.500Z", "quota", now),
		Date.parse("2026-11-16T02:00:00.500Z"),
	);
});

test("S6: refused returns Infinity; denied ignores reset text and returns now + 30 min", () => {
	const now = Date.parse("2026-11-16T00:00:00Z");
	const withReset = "resets at 2026-11-16T05:00:00Z";
	assert.equal(restUntil(withReset, "refused", now), Number.POSITIVE_INFINITY);
	assert.equal(restUntil(undefined, "refused", now), Number.POSITIVE_INFINITY);
	assert.equal(restUntil(`403 forbidden ${withReset}`, "denied", now), now + LIMIT_COOLDOWN_MS);
});
