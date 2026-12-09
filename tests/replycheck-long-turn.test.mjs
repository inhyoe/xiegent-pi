// Tests for the long-response warning of xiegent-replycheck: when one assistant
// response took more than 120 s (message.durationMs) or more than 5,000 output tokens
// (message.usage.output), the next tool_result gets LONG_TURN_NOTICE at its head, once per response.
// Pure judgement lives in long-turn.ts; wiring lives in the default export of index.ts.
// pi measures the duration itself (monotonic durationMs), so the tests feed exact values, no real clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HERE, "..", "extensions", "xiegent-review", "replycheck");
const longTurn = await import(pathToFileURL(path.join(DIR, "long-turn.ts")).href);
const indexModule = await import(pathToFileURL(path.join(DIR, "index.ts")).href);
const { LONG_TURN_NOTICE, longTurnNotice } = longTurn;
const { KOREAN_NOTICE } = await import(pathToFileURL(path.join(DIR, "replycheck.ts")).href);

const ENV_KEYS = ["PI_TASK_DEPTH", "XIEGENT_REPLYCHECK", "XIEGENT_ORCA_WORKER"];
const text = (t) => ({ type: "text", text: t });
const KOREAN_RESULT = "작업이 모두 완료되었습니다. 기존 테스트를 전부 실행했고 모두 통과했습니다. 변경된 파일 목록은 아래에 정리했습니다.";
const ENGLISH_RESULT =
	"Here is a summary of the work done in this session. All existing tests still pass without any change.";

const assistant = (extra = {}) => ({ role: "assistant", content: [text("완료")], ...extra });
const usage = (output) => ({ input: 10, output, cacheRead: 0, cacheWrite: 0, totalTokens: 10 + output });

/** 포착한 환경 변수를 시험 뒤 되돌린다. */
function withEnv(env) {
	const saved = {};
	for (const k of ENV_KEYS) saved[k] = process.env[k];
	for (const k of ENV_KEYS) delete process.env[k];
	for (const k of Object.keys(env)) process.env[k] = env[k];
	return () => {
		for (const k of ENV_KEYS) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	};
}

/** 기본 export를 가짜 pi에 배선한다. env는 이벤트 처리 중에도 적용되도록 restore를 돌려준다. */
function wire(env = {}) {
	const restore = withEnv(env);
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		sendUserMessage: () => {},
	};
	try {
		indexModule.default(pi);
	} catch (error) {
		restore();
		throw error;
	}
	return { handlers, restore };
}

const ctx = { sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "요약해 줘" } }] } };

/** tool_result 핸들러를 순서대로 부르며 앞 핸들러가 바꾼 content를 뒤 핸들러에 이어 준다(pi의 chained 방식). */
function toolResult(handlers, content) {
	let current = content;
	for (const handler of handlers.tool_result ?? []) {
		const result = handler({ type: "tool_result", toolCallId: "c1", content: current, isError: false }, ctx);
		if (result?.content) current = result.content;
	}
	return current;
}

const endMessage = (handlers, message) => {
	for (const handler of handlers.message_end ?? []) handler({ type: "message_end", message });
};

test("LONG_TURN_NOTICE is the contracted line", () => {
	assert.equal(
		LONG_TURN_NOTICE,
		"[xiegent-replycheck] Your last response took over 2 minutes or 5,000 tokens. Split long edit/write arguments by document or section (around 40 lines) and edit one at a time.",
	);
});

test("pure: 120 s and 5,000 tokens are not long, one over is", () => {
	assert.equal(longTurnNotice(assistant({ durationMs: 119_000 })), undefined);
	assert.equal(longTurnNotice(assistant({ durationMs: 120_000 })), undefined);
	assert.equal(longTurnNotice(assistant({ durationMs: 121_000 })), LONG_TURN_NOTICE);
	assert.equal(longTurnNotice(assistant({ usage: usage(4_999) })), undefined);
	assert.equal(longTurnNotice(assistant({ usage: usage(5_000) })), undefined);
	assert.equal(longTurnNotice(assistant({ usage: usage(5_001) })), LONG_TURN_NOTICE);
	assert.equal(longTurnNotice(assistant({ durationMs: 10_000, usage: usage(5_001) })), LONG_TURN_NOTICE);
});

test("pure: missing, non-numeric or rewound values give no warning and never throw", () => {
	const inputs = [
		undefined,
		null,
		"text",
		assistant(),
		assistant({ usage: null }),
		assistant({ usage: {} }),
		assistant({ usage: { output: "9999" } }),
		assistant({ usage: { output: Number.NaN } }),
		assistant({ usage: { output: Number.POSITIVE_INFINITY } }),
		assistant({ durationMs: "999999" }),
		assistant({ durationMs: Number.NaN }),
		assistant({ durationMs: -121_000 }),
		{ role: "user", durationMs: 999_999, usage: usage(99_999) },
		{ role: "toolResult", durationMs: 999_999 },
	];
	for (const input of inputs) assert.equal(longTurnNotice(input), undefined, JSON.stringify(input));
});

test("a 121 s response puts the notice at the head of the next tool_result, once", () => {
	const { handlers, restore } = wire();
	try {
		handlers.agent_start?.forEach((h) => h({ type: "agent_start" }));
		endMessage(handlers, assistant({ durationMs: 121_000 }));
		assert.deepEqual(toolResult(handlers, [text(KOREAN_RESULT)]), [text(LONG_TURN_NOTICE), text(KOREAN_RESULT)]);
		assert.deepEqual(toolResult(handlers, [text(KOREAN_RESULT)]), [text(KOREAN_RESULT)], "same response warns only once");
	} finally {
		restore();
	}
});

test("a 5,001 token response warns; a later short response does not warn again", () => {
	const { handlers, restore } = wire();
	try {
		endMessage(handlers, assistant({ usage: usage(5_001) }));
		assert.deepEqual(toolResult(handlers, [text(KOREAN_RESULT)])[0], text(LONG_TURN_NOTICE));
		endMessage(handlers, assistant({ durationMs: 3_000, usage: usage(120) }));
		assert.deepEqual(toolResult(handlers, [text(KOREAN_RESULT)]), [text(KOREAN_RESULT)]);
	} finally {
		restore();
	}
});

test("119 s and 4,999 tokens leave the tool_result untouched", () => {
	const { handlers, restore } = wire();
	try {
		endMessage(handlers, assistant({ durationMs: 119_000, usage: usage(4_999) }));
		assert.deepEqual(toolResult(handlers, [text(KOREAN_RESULT)]), [text(KOREAN_RESULT)]);
	} finally {
		restore();
	}
});

test("malformed usage events do not throw and warn nothing", () => {
	const { handlers, restore } = wire();
	try {
		endMessage(handlers, assistant({ usage: "lots", durationMs: "slow" }));
		endMessage(handlers, undefined);
		assert.deepEqual(toolResult(handlers, [text(KOREAN_RESULT)]), [text(KOREAN_RESULT)]);
	} finally {
		restore();
	}
});

test("the notice sits in front of an English result's language notice and does not block either", () => {
	const { handlers, restore } = wire();
	try {
		endMessage(handlers, assistant({ durationMs: 121_000 }));
		const content = toolResult(handlers, [text(ENGLISH_RESULT)]);
		assert.deepEqual(content, [text(LONG_TURN_NOTICE), text(ENGLISH_RESULT), text(KOREAN_NOTICE)]);
	} finally {
		restore();
	}
});

test("a new agent run drops a warning that nobody consumed", () => {
	const { handlers, restore } = wire();
	try {
		endMessage(handlers, assistant({ durationMs: 121_000 }));
		handlers.agent_start?.forEach((h) => h({ type: "agent_start" }));
		assert.deepEqual(toolResult(handlers, [text(KOREAN_RESULT)]), [text(KOREAN_RESULT)]);
	} finally {
		restore();
	}
});

test("an Orca worker gets no warning", () => {
	const { handlers, restore } = wire({ XIEGENT_ORCA_WORKER: "on" });
	try {
		endMessage(handlers, assistant({ durationMs: 121_000 }));
		assert.deepEqual(toolResult(handlers, [text(KOREAN_RESULT)]), [text(KOREAN_RESULT)]);
	} finally {
		restore();
	}
});

test("a child session (PI_TASK_DEPTH>=1) registers nothing", () => {
	const { handlers, restore } = wire({ PI_TASK_DEPTH: "1" });
	restore();
	assert.deepEqual(Object.keys(handlers), []);
});
