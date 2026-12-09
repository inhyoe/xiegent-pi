import assert from "node:assert/strict";
import { test } from "node:test";
import { claimFollowup, FOLLOWUP_CLAIM_KEY } from "../extensions/shared/followup-claim.ts";
import * as lead from "../extensions/xiegent-review/lead-429/lead-429.ts";

const NOW = 1796750156700;
const F = { role: "assistant", stopReason: "error", provider: "anthropic-2", model: "claude-opus-5-5",
	errorMessage: '429 {"type":"error","error":{"type":"rate_limit_error","message":"…"},"request_id":"req_test"}',
	retryAfterMs: 243000, timestamp: 1796750156325 };
const user = content => ({ role: "user", content });
const parse = changes => lead.stopFromBranch([user("A 해줘"), { type: "message", message: { ...F, ...changes } }, { type: "custom" }]);

test("only a final assistant 429 error identifies a stop; role-less entries are skipped", () => {
	const expected = { provider: "anthropic-2", modelId: "claude-opus-5-5", timestamp: 1796750156325, retryAfterMs: 243000 };
	assert.deepEqual(parse(), expected);
	assert.deepEqual(parse({ errorMessage: " 429" }), expected);
	for (const errorMessage of ["500 {...}", "529 overloaded", "4290 x", "1429 x", "HTTP 429 x", "", 429, "\u0000429 x"]) {
		assert.equal(parse({ errorMessage }), undefined);
	}
	for (const changes of [{ stopReason: "aborted" }, { stopReason: "stop" }, { role: "toolResult" }, { model: "" }, { provider: "" }]) {
		assert.equal(parse(changes), undefined);
	}
	for (const branch of [null, {}, [], [F, { role: "assistant", stopReason: "stop" }], [F, user("다음")]]) {
		assert.equal(lead.stopFromBranch(branch), undefined);
	}
});

test("reset time needs a positive finite delay and falls back to now without a timestamp", () => {
	assert.equal(lead.resetAtOf(parse(), NOW), 1796750399325);
	for (const retryAfterMs of [undefined, NaN, 0, -1, "243000", Infinity]) {
		const stop = parse({ retryAfterMs });
		assert.equal(Object.hasOwn(stop, "retryAfterMs"), false);
		assert.equal(lead.resetAtOf(stop, NOW), undefined);
	}
	for (const timestamp of [undefined, NaN, Infinity, "0"]) {
		const stop = parse({ timestamp });
		assert.equal(Object.hasOwn(stop, "timestamp"), false);
		assert.equal(lead.resetAtOf(stop, NOW), 1796750399700);
	}
	assert.equal(lead.resetAtOf(parse({ timestamp: 0 }), NOW), 243000);
});

test("resume requires a readable non-Telegram anchor", () => {
	const resume = { role: "custom", content: lead.RESUME_MESSAGE };
	for (const messages of [[], [F], [resume], [user("A 해줘"), user(42)], [user("[telegram] A 해줘"), F, resume],
		[user("  [telegram|chat=1] A 해줘")], [user("[telegram] A 해줘"), user("[xiegent-replycheck] 점검")]]) {
		assert.equal(lead.anchorBlocksResume(messages), true);
	}
	for (const prompt of ["telegram 설정 알려줘", "[telegrams] x", "[telegram x", "A 해줘 [telegram] B", "`[telegram]` x"]) {
		assert.equal(lead.anchorBlocksResume([user(prompt), F, resume]), false);
	}
});

const decide = (changes, streak = 0, total = 0) => lead.decideResume({ now: NOW, stop: parse(changes), streak, total });

test("first wait, ten-minute boundary and expired reset use the five-second margin", () => {
	assert.deepEqual(decide(undefined, 1, 19), { kind: "wait", delayMs: 247625, resumeAt: 1796750404325 });
	assert.deepEqual(decide({ retryAfterMs: 600375 }), { kind: "wait", delayMs: 605000, resumeAt: NOW + 605000 });
	assert.deepEqual(decide({ retryAfterMs: 600376 }), { kind: "stop", reason: "too-long", resetAt: NOW + 600001 });
	assert.deepEqual(decide({ timestamp: NOW - 1000, retryAfterMs: 100 }), { kind: "wait", delayMs: 5000, resumeAt: NOW + 5000 });
});

test("reset eligibility precedes count caps and total precedes streak", () => {
	assert.deepEqual(decide({ retryAfterMs: undefined }, 2, 20), { kind: "stop", reason: "unknown-reset" });
	assert.deepEqual(decide({ retryAfterMs: 86325000 }, 2, 20), { kind: "stop", reason: "too-long", resetAt: 1796836481325 });
	assert.deepEqual(decide(undefined, 2, 20), { kind: "stop", reason: "total-cap", resetAt: 1796750399325 });
	assert.deepEqual(decide(undefined, 2, 19), { kind: "stop", reason: "streak-cap", resetAt: 1796750399325 });
});

test("each notice gives the exact UTC time or reason without provider error details", () => {
	const prefix = "[xiegent-lead-429] anthropic-2/claude-opus-5-5 한도(429)로 멈춤. ";
	const end = " 자동으로 이어 가지 않습니다. 입력이 필요합니다. 끄기: XIEGENT_LEAD_429=off";
	for (const [decision, body] of [
		[decide(), "12-08 17:20Z쯤 자동으로 이어 갑니다. 끄기: XIEGENT_LEAD_429=off"],
		[decide({ retryAfterMs: undefined }), "풀리는 시각을 알 수 없어" + end],
		[decide({ retryAfterMs: 86325000 }), "12-09 17:14Z에 풀립니다. 10분을 넘어" + end],
		[decide(undefined, 2), "12-08 17:19Z에 풀립니다. 같은 계정 연속 2회를 다 써서" + end],
		[decide(undefined, 0, 20), "12-08 17:19Z에 풀립니다. 누적 20회를 다 써서" + end],
	]) assert.equal(lead.noticeLine(decision, parse()), prefix + body);
	assert.equal(lead.RESUME_BODY, "직전 요청이 공급자 한도(429)로 멈췄습니다. 이미 끝낸 일은 다시 하지 말고 중단된 지점부터 이어서 진행하세요.");
	assert.equal(lead.RESUME_MESSAGE, `<xiegent-lead429>${lead.RESUME_BODY}</xiegent-lead429>`);
});

function isolateSlot(t, key) {
	const previous = Object.getOwnPropertyDescriptor(globalThis, key);
	delete globalThis[key];
	t.after(() => {
		if (previous) Object.defineProperty(globalThis, key, previous);
		else delete globalThis[key];
	});
}

test("independent module copies share one state even when the slot starts invalid", async t => {
	const key = Symbol.for("xiegent.lead429.v1");
	isolateSlot(t, key);
	const a = await import("../extensions/xiegent-review/lead-429/lead-429.ts?copy=a");
	const b = await import("../extensions/xiegent-review/lead-429/lead-429.ts?copy=b");
	assert.equal(a.LEAD429_STATE_KEY, key);
	for (const invalid of [undefined, null, "invalid", 7]) {
		globalThis[key] = invalid;
		const state = a.lead429State();
		assert.deepEqual(state, { total: 0, streak: 0, streakProvider: null, timer: null, gen: 0, pending: null });
		assert.equal(state, globalThis[key]);
		assert.equal(state, b.lead429State());
		state.total++;
		assert.equal(b.lead429State().total, 1);
	}
});

test("lead429 needs a leaf and excludes the next follow-up owner on that leaf", t => {
	isolateSlot(t, FOLLOWUP_CLAIM_KEY);
	assert.equal(claimFollowup(undefined, "lead429"), false);
	assert.equal(claimFollowup("K", "lead429"), true);
	assert.equal(claimFollowup("K", "continue"), false);
	assert.equal(claimFollowup("fresh", "other"), false);
});
