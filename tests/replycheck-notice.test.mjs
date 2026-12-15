// Tests for the write-time Korean notice of xiegent-replycheck
// (extensions/xiegent-review/replycheck/): when a tool result is mostly
// English, a KOREAN_NOTICE line is appended to its content — at most once per
// agent run (agent_start), and not when the user asked for another language.
// Pure logic lives in replycheck.ts; wiring lives in the default export of
// index.ts. Modules are loaded with dynamic import: a failing import must fail.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOGIC_PATH = path.join(HERE, "..", "extensions", "xiegent-review", "replycheck", "replycheck.ts");
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-review", "replycheck", "index.ts");

const logic = await import(pathToFileURL(LOGIC_PATH).href);
const indexModule = await import(pathToFileURL(INDEX_PATH).href);
const { KOREAN_NOTICE, KOREAN_DRIFT_NOTICE, KOREAN_HEAD_NOTICE, toolResultNeedsNotice, needsKoreanRewrite } = logic;

const ENGLISH =
	"Here is a summary of the work done in this session. All existing tests still pass without any change.";
const KOREAN =
	"작업이 모두 완료되었습니다. 기존 테스트를 전부 실행했고 모두 통과했습니다. " +
	"변경된 파일 목록과 실행 결과는 아래에 정리했습니다. 추가로 확인할 사항이 있으면 알려주세요.";

const ENV_KEYS = ["PI_TASK_DEPTH", "XIEGENT_REPLYCHECK"];

const text = (t) => ({ type: "text", text: t });

/** 사용자 프롬프트가 하나 있는 branch. */
const branch = (prompt) => [{ type: "message", message: { role: "user", content: prompt } }];

const ctxFor = (prompt) => ({
	sessionManager: { getBranch: () => branch(prompt) },
});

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

/** 기본 export를 가짜 pi에 배선하고 handlers를 돌려준다. */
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
	} finally {
		restore();
	}
	return handlers;
}

/** 등록된 핸들러를 순서대로 불러 마지막 반환값을 돌려준다(없으면 undefined). */
function emit(handlers, name, event, ctx) {
	let result;
	for (const handler of handlers[name] ?? []) result = handler(event, ctx);
	return result;
}

const toolResult = (content) => ({ type: "tool_result", toolCallId: "c1", content, isError: false });

test("KOREAN_NOTICE is the contracted line", () => {
	assert.equal(
		KOREAN_NOTICE,
		"\n[xiegent-replycheck] Write your next visible text to the user in Korean (even if tool results are in English).",
	);
	assert.match(KOREAN_NOTICE, /\bKorean\b/);
});

test("an English tool result gets the notice appended after the original content", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	const original = [text(ENGLISH)];
	const result = emit(handlers, "tool_result", toolResult(original), ctxFor("요약해 줘"));
	assert.ok(result, "a notice must be returned");
	const content = result.content;
	assert.equal(content.length, 2);
	assert.deepEqual(content[0], text(ENGLISH));
	assert.equal(content[content.length - 1].text, KOREAN_NOTICE);
	assert.equal(content[content.length - 1].type, "text");
});

test("Replycheck notices preserve structured tool output verbatim, without adding absent fields", () => {
	for (const [raw, longResponse] of [[ENGLISH, false], [KOREAN, true]]) {
		for (const structuredContent of [{ count: 2 }, false, 0, null, undefined]) {
			const handlers = wire({});
			const prompt = ctxFor("요약해 줘");
			if (longResponse) {
				emit(handlers, "message_end", { message: { role: "assistant", content: [text(KOREAN)], durationMs: 120_001 } }, prompt);
			}
			const event = toolResult([text(raw)]);
			if (structuredContent !== undefined) event.structuredContent = structuredContent;
			const result = emit(handlers, "tool_result", event, prompt);
			assert.ok(result?.content.length > event.content.length, "notice added");
			// The Pi SDK drops structuredContent on content replacements unless it is returned too.
			assert.equal(result.structuredContent, structuredContent);
			assert.equal(Object.hasOwn(result, "structuredContent"), structuredContent !== undefined);
		}
	}
});

test("a second English result in the same turn gets no second notice", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	emit(handlers, "tool_result", toolResult([text(ENGLISH)]), ctxFor("요약해 줘"));
	assert.equal(emit(handlers, "tool_result", toolResult([text(ENGLISH)]), ctxFor("요약해 줘")), undefined);
});

test("three model requests in one agent run get the notice only on the first eligible result", () => {
	const handlers = wire({});
	emit(handlers, "agent_start", { type: "agent_start" }, undefined);
	const results = [];
	for (let i = 0; i < 3; i++) {
		emit(handlers, "turn_start", { type: "turn_start" }, undefined);
		results.push(emit(handlers, "tool_result", toolResult([text(ENGLISH)]), ctxFor("요약해 줘")));
	}
	assert.ok(results[0], "the first eligible result must get the notice");
	assert.equal(results[0].content[results[0].content.length - 1].text, KOREAN_NOTICE);
	assert.equal(results[1], undefined, "turn_start must not re-arm the notice within a run");
	assert.equal(results[2], undefined, "turn_start must not re-arm the notice within a run");
});

test("each agent_start re-arms the notice for the new run", () => {
	const handlers = wire({});
	for (let run = 0; run < 2; run++) {
		emit(handlers, "agent_start", { type: "agent_start" }, undefined);
		emit(handlers, "turn_start", { type: "turn_start" }, undefined);
		const result = emit(handlers, "tool_result", toolResult([text(ENGLISH)]), ctxFor("요약해 줘"));
		assert.ok(result, `run ${run + 1} must get its own notice`);
		assert.equal(result.content[result.content.length - 1].text, KOREAN_NOTICE);
	}
});

test("without agent_start (extension reloaded mid-run) the notice still goes out once", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	const result = emit(handlers, "tool_result", toolResult([text(ENGLISH)]), ctxFor("요약해 줘"));
	assert.ok(result, "the initial state must let at least one notice out");
	assert.equal(result.content[result.content.length - 1].text, KOREAN_NOTICE);
});

test("Korean results and short English results get no notice", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	assert.equal(emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘")), undefined);
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	assert.equal(emit(handlers, "tool_result", toolResult([text("ok")]), ctxFor("요약해 줘")), undefined);
});

test("a code-block-only result gets no notice", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	const code = "```ts\n" + ENGLISH + "\nconst answer = computeEverything(ENGLISH_LIKE_IDENTIFIER);\n```";
	const result = emit(handlers, "tool_result", toolResult([text(code)]), ctxFor("요약해 줘"));
	assert.equal(result, undefined);
});

test("non-array, undefined, and image-only content get no notice and never throw", () => {
	const handlers = wire({});
	const cases = [ENGLISH, undefined, null, [], [{ type: "image", data: "xx", mimeType: "image/png" }]];
	for (const content of cases) {
		emit(handlers, "turn_start", { type: "turn_start" }, undefined);
		assert.equal(emit(handlers, "tool_result", toolResult(content), ctxFor("요약해 줘")), undefined);
	}
	assert.doesNotThrow(() => emit(handlers, "tool_result", {}, undefined));
});

test("a user who asked for another language gets no notice", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	const result = emit(handlers, "tool_result", toolResult([text(ENGLISH)]), ctxFor("answer in English please"));
	assert.equal(result, undefined);
});

test("without a usable ctx the notice is still appended and nothing throws", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	let result;
	assert.doesNotThrow(() => {
		result = emit(handlers, "tool_result", toolResult([text(ENGLISH)]), undefined);
	});
	assert.ok(result, "the notice must still be appended");
	assert.equal(result.content[result.content.length - 1].text, KOREAN_NOTICE);

	emit(handlers, "agent_start", { type: "agent_start" }, undefined);
	const throwing = {
		sessionManager: {
			getBranch: () => {
				throw new Error("no session");
			},
		},
	};
	result = undefined;
	assert.doesNotThrow(() => {
		result = emit(handlers, "tool_result", toolResult([text(ENGLISH)]), throwing);
	});
	assert.ok(result, "a throwing sessionManager must not suppress the notice");
});

test("a child session (PI_TASK_DEPTH=1) registers no handlers", () => {
	assert.deepEqual(Object.keys(wire({ PI_TASK_DEPTH: "1" })), []);
});

test("XIEGENT_REPLYCHECK=off registers no handlers", () => {
	assert.deepEqual(Object.keys(wire({ XIEGENT_REPLYCHECK: "off" })), []);
});

test("toolResultNeedsNotice judges text blocks only", () => {
	assert.equal(toolResultNeedsNotice([text(ENGLISH)]), true);
	assert.equal(toolResultNeedsNotice([text("ok")]), false);
	assert.equal(toolResultNeedsNotice([text(KOREAN)]), false);
	// 이미지 블록은 무시하고 text만 본다.
	assert.equal(toolResultNeedsNotice([{ type: "image", data: "xx" }, text(ENGLISH)]), true);
	assert.equal(toolResultNeedsNotice([{ type: "image", data: "xx" }]), false);
	// 여러 text 블록은 이어 붙여 판정한다.
	assert.equal(toolResultNeedsNotice([text("Here is the first half of the English summary."), text(ENGLISH)]), true);
	assert.equal(toolResultNeedsNotice([]), false);
	assert.equal(toolResultNeedsNotice(undefined), false);
	assert.equal(toolResultNeedsNotice(null), false);
	assert.equal(toolResultNeedsNotice(ENGLISH), false);
	assert.equal(toolResultNeedsNotice([null, 42, "plain string", text(ENGLISH)]), true);
	// 판정 규칙은 needsKoreanRewrite와 같다.
	assert.equal(toolResultNeedsNotice([text(ENGLISH)]), needsKoreanRewrite(ENGLISH));
});

const messageEnd = (message) => ({ type: "message_end", message });
const assistantEnd = (content) => messageEnd({ role: "assistant", content });

test("KOREAN_DRIFT_NOTICE is the contracted line", () => {
	assert.equal(
		KOREAN_DRIFT_NOTICE,
		"\n[xiegent-replycheck] Your last visible text was in English. Reply to the user in Korean from your next text onward (even if tool results are in English).",
	);
	assert.match(KOREAN_DRIFT_NOTICE, /\bKorean\b/);
});

test("drift: an English assistant message gets the drift notice on the next Korean tool result", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	assert.equal(emit(handlers, "message_end", assistantEnd([text(ENGLISH)]), ctxFor("요약해 줘")), undefined);
	const original = [text(KOREAN)];
	const result = emit(handlers, "tool_result", toolResult(original), ctxFor("요약해 줘"));
	assert.ok(result, "a drift notice must be returned");
	assert.equal(result.content.length, 2);
	assert.deepEqual(result.content[0], text(KOREAN));
	assert.equal(result.content[1].type, "text");
	assert.equal(result.content[1].text, KOREAN_DRIFT_NOTICE);
});

test("drift: a Korean assistant message with a Korean tool result gets no notice", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	emit(handlers, "message_end", assistantEnd([text(KOREAN)]), ctxFor("요약해 줘"));
	assert.equal(emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘")), undefined);
});

test("drift: turn_start resets the drift flag", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	emit(handlers, "message_end", assistantEnd([text(ENGLISH)]), ctxFor("요약해 줘"));
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	assert.equal(emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘")), undefined);
});

test("drift: English only in thinking or toolCall blocks gets no notice", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	emit(
		handlers,
		"message_end",
		assistantEnd([
			{ type: "thinking", thinking: ENGLISH },
			{ type: "toolCall", id: "c1", name: "read", arguments: { note: ENGLISH } },
		]),
		ctxFor("요약해 줘"),
	);
	assert.equal(emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘")), undefined);
});

test("drift: a user who asked for another language gets no drift notice", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	emit(handlers, "message_end", assistantEnd([text(ENGLISH)]), ctxFor("answer in English please"));
	assert.equal(
		emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("answer in English please")),
		undefined,
	);
});

test("drift: message_end for user, toolResult, and custom roles is ignored", () => {
	for (const role of ["user", "toolResult", "custom"]) {
		const handlers = wire({});
		emit(handlers, "turn_start", { type: "turn_start" }, undefined);
		emit(handlers, "message_end", messageEnd({ role, content: [text(ENGLISH)] }), ctxFor("요약해 줘"));
		assert.equal(emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘")), undefined);
	}
});

test("drift: drifted plus an English tool result gets the drift notice instead of KOREAN_NOTICE", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	emit(handlers, "message_end", assistantEnd([text(ENGLISH)]), ctxFor("요약해 줘"));
	const result = emit(handlers, "tool_result", toolResult([text(ENGLISH)]), ctxFor("요약해 줘"));
	assert.equal(result.content[result.content.length - 1].text, KOREAN_DRIFT_NOTICE);
});

test("drift: without drift an English tool result still gets KOREAN_NOTICE", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	emit(handlers, "message_end", assistantEnd([text(KOREAN)]), ctxFor("요약해 줘"));
	const result = emit(handlers, "tool_result", toolResult([text(ENGLISH)]), ctxFor("요약해 줘"));
	assert.equal(result.content[result.content.length - 1].text, KOREAN_NOTICE);
});

test("drift: malformed message_end events never throw and set no drift", () => {
	const handlers = wire({});
	const cases = [
		messageEnd(undefined),
		messageEnd(null),
		messageEnd("assistant"),
		messageEnd(42),
		assistantEnd(undefined),
		assistantEnd({ type: "text", text: ENGLISH }),
		assistantEnd(42),
		{},
		undefined,
		null,
	];
	for (const event of cases) {
		emit(handlers, "turn_start", { type: "turn_start" }, undefined);
		assert.doesNotThrow(() => emit(handlers, "message_end", event, ctxFor("요약해 줘")));
		assert.equal(emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘")), undefined);
	}
});

test("drift: English only inside a fenced code block gets no notice", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	const code = "```ts\n" + ENGLISH + "\nconst answer = computeEverything(ENGLISH_LIKE_IDENTIFIER);\n```";
	emit(handlers, "message_end", assistantEnd([text(code)]), ctxFor("요약해 줘"));
	assert.equal(emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘")), undefined);
});

test("drift: two tool results after drift get only one notice", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	emit(handlers, "message_end", assistantEnd([text(ENGLISH)]), ctxFor("요약해 줘"));
	assert.ok(emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘")));
	assert.equal(emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘")), undefined);
});

test("drift: drift detected after the run's notice still gets a drift notice on the next result", () => {
	const handlers = wire({});
	emit(handlers, "agent_start", { type: "agent_start" }, undefined);
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	const first = emit(handlers, "tool_result", toolResult([text(ENGLISH)]), ctxFor("요약해 줘"));
	assert.equal(first.content[first.content.length - 1].text, KOREAN_NOTICE);
	// 같은 실행에서 새 drift가 감지되면 다음 도구 결과 1건에 drift 알림이 붙는다.
	emit(handlers, "message_end", assistantEnd([text(ENGLISH)]), ctxFor("요약해 줘"));
	const drifted = emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘"));
	assert.ok(drifted, "drift after the general notice must still be noticed");
	assert.equal(drifted.content[drifted.content.length - 1].text, KOREAN_DRIFT_NOTICE);
	// 그 drift는 1건으로 끝나고, 다시 drift가 감지되면 다시 1건 붙는다.
	assert.equal(emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘")), undefined);
	emit(handlers, "message_end", assistantEnd([text(ENGLISH)]), ctxFor("요약해 줘"));
	const again = emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘"));
	assert.ok(again, "a newly detected drift must be noticed again in the same run");
	// 같은 실행의 두 번째 drift는 끝이 아니라 결과 맨 앞에, 직전 영어 글을 인용해 붙는다.
	assert.equal(again.content.length, 2);
	assert.equal(again.content[0].text, SECOND_DRIFT_HEAD);
	assert.deepEqual(again.content[1], text(KOREAN));
});

// ENGLISH의 첫 60자와 말줄임표. 함수로 계산하지 않고 계약 문자열을 그대로 적는다.
const SECOND_DRIFT_HEAD =
	'[xiegent-replycheck] This is English text #2 in this run. Previous text: "Here is a summary of the work done in this session. All exis…". Start your next reply to the user by rewriting that content in Korean.\n';

test("repeatedDriftNotice is the contracted line: newlines and control characters become one space, 60 characters then an ellipsis", () => {
	assert.equal(logic.repeatedDriftNotice(2, ENGLISH), SECOND_DRIFT_HEAD);
	assert.match(logic.repeatedDriftNotice(2, ENGLISH), /\bKorean\b/);
	assert.equal(
		logic.repeatedDriftNotice(3, "Retro saved.\n\tNow\u0007 auditing"),
		'[xiegent-replycheck] This is English text #3 in this run. Previous text: "Retro saved. Now auditing". Start your next reply to the user by rewriting that content in Korean.\n',
	);
	for (const bad of [undefined, null, 42, { text: ENGLISH }]) {
		assert.doesNotThrow(() => logic.repeatedDriftNotice(2, bad));
		assert.match(logic.repeatedDriftNotice(2, bad), /Previous text: ""\./);
	}
	assert.match(logic.repeatedDriftNotice(0, "x"), /English text #2 in this run/, "a count that is not a positive integer reads as the second");
});

test("repeated drift: the first drift of a run is appended, the second goes to the head with a quote across turn_start, agent_start counts again", () => {
	const SHORT = "Retro saved. Now auditing the five missing pull requests.";
	const handlers = wire({});
	emit(handlers, "agent_start", { type: "agent_start" }, undefined);
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	emit(handlers, "message_end", assistantEnd([text(ENGLISH)]), ctxFor("요약해 줘"));
	const first = emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘"));
	assert.deepEqual(first.content, [text(KOREAN), text(KOREAN_DRIFT_NOTICE)], "the first drift keeps the tail notice");
	// 다음 모델 요청(turn_start)이 와도 개수는 실행 동안 이어진다.
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	emit(handlers, "message_end", assistantEnd([text(SHORT)]), ctxFor("요약해 줘"));
	const second = emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘"));
	assert.deepEqual(second.content, [
		text('[xiegent-replycheck] This is English text #2 in this run. Previous text: "Retro saved. Now auditing the five missing pull requests.". Start your next reply to the user by rewriting that content in Korean.\n'),
		text(KOREAN),
	]);
	// 새 실행은 다시 첫 drift부터 센다.
	emit(handlers, "agent_start", { type: "agent_start" }, undefined);
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	emit(handlers, "message_end", assistantEnd([text(SHORT)]), ctxFor("요약해 줘"));
	const fresh = emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘"));
	assert.deepEqual(fresh.content, [text(KOREAN), text(KOREAN_DRIFT_NOTICE)]);
});

test("drift: without a usable ctx the drift notice is still appended and nothing throws", () => {
	const handlers = wire({});
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	let result;
	assert.doesNotThrow(() => {
		emit(handlers, "message_end", assistantEnd([text(ENGLISH)]), undefined);
		result = emit(handlers, "tool_result", toolResult([text(KOREAN)]), undefined);
	});
	assert.ok(result, "the drift notice must still be appended");
	assert.equal(result.content[result.content.length - 1].text, KOREAN_DRIFT_NOTICE);
});

const drifts = (handlers, body) => {
	emit(handlers, "turn_start", { type: "turn_start" }, undefined);
	emit(handlers, "message_end", assistantEnd([text(body)]), ctxFor("요약해 줘"));
	return emit(handlers, "tool_result", toolResult([text(KOREAN)]), ctxFor("요약해 줘"));
};

test("english aside: a line starting with Wait/Hmm/Actually/Okay so inside Korean prose is drift", () => {
	for (const aside of [
		"Wait, let me check the file again",
		"Hmm, that does not look right to me",
		"Actually I should read the test first",
		"Okay so the next step is the parser",
		"Wait — let me check this",
		"Wait - let me check this",
		"Actually, no. Let me check this.",
		"OK, so the test failed",
	]) {
		const result = drifts(wire({}), `확인 결과를 정리합니다.\n${aside}\n그래서 수정했습니다.`);
		assert.ok(result, aside);
		assert.equal(result.content[result.content.length - 1].text, KOREAN_DRIFT_NOTICE);
	}
});

test("english aside: code blocks, quotes, inline code, and mid-sentence words are not drift", () => {
	for (const body of [
		"예시입니다.\n```\nWait, let me check the file again\n```\n끝입니다.",
		"인용입니다.\n> Wait, let me check the file again\n끝입니다.",
		"`Wait` 와 `Hmm` 는 식별자입니다. 한국어로 설명합니다.",
		"Actually라는 변수 이름을 바꿨습니다. 한국어로 설명합니다.",
		"변수 Actually 는 그대로 둡니다. Wait 함수도 마찬가지입니다.",
	]) {
		assert.equal(drifts(wire({}), body), undefined, body);
	}
});

const LONG_ENGLISH = "diff --git a/Main.kt b/Main.kt\n+    val total = items.sumOf { it.price }\n".repeat(60);

test("KOREAN_HEAD_NOTICE is the contracted line", () => {
	assert.equal(KOREAN_HEAD_NOTICE, "[xiegent-replycheck] Write your next reply to the user in Korean.\n");
	assert.match(KOREAN_HEAD_NOTICE, /\bKorean\b/);
});

test("long foreign result: the first notice puts the head line first, then the original content", () => {
	const handlers = wire({});
	const result = emit(handlers, "tool_result", toolResult([text(LONG_ENGLISH)]), ctxFor("요약해 줘"));
	assert.ok(result, "a long English result must be noticed");
	assert.equal(result.content[0].text, KOREAN_HEAD_NOTICE);
	assert.deepEqual(result.content[1], text(LONG_ENGLISH));
	assert.equal(result.content.length, 2, "head only, no tail notice");
});

test("long foreign result: short English and long Korean results get no head line, bad content never throws", () => {
	const short = emit(wire({}), "tool_result", toolResult([text(ENGLISH)]), ctxFor("요약해 줘"));
	assert.deepEqual(short.content, [text(ENGLISH), text(KOREAN_NOTICE)]);
	const longKorean = KOREAN.repeat(25);
	assert.ok(longKorean.length >= logic.LONG_RESULT_CHARS);
	assert.equal(emit(wire({}), "tool_result", toolResult([text(longKorean)]), ctxFor("요약해 줘")), undefined);
	for (const bad of [undefined, null, []]) {
		assert.equal(emit(wire({}), "tool_result", toolResult(bad), ctxFor("요약해 줘")), undefined);
	}
	// 경계: 1999자 단일 블록은 안 붙고 2000자는 붙는다.
	assert.equal(logic.isLongForeignResult([text("a".repeat(1999))]), false);
	assert.equal(logic.isLongForeignResult([text("a".repeat(2000))]), true);
});

// ---- composeToolResult: pure assembly rules ----
const S0 = { noticed: false, drifted: false, driftCount: 0, lastDriftText: "", longTurn: undefined };
const korAnchor = () => "요약해 줘";

test("composeToolResult: second matching result in one run gets no second notice", () => {
	const first = logic.composeToolResult(S0, { content: [text(ENGLISH)], readAnchor: korAnchor });
	assert.deepEqual(first.content, [text(ENGLISH), text(KOREAN_NOTICE)]);
	assert.equal(first.state.noticed, true);
	const second = logic.composeToolResult(first.state, { content: [text(ENGLISH)], readAnchor: korAnchor });
	assert.equal(second.content, undefined);
});

test("composeToolResult: long-turn warning goes first, before the drift notice; consumed once", () => {
	const st = { ...S0, drifted: true, driftCount: 1, longTurn: "LONG" };
	const out = logic.composeToolResult(st, { content: [text("x")], readAnchor: korAnchor });
	assert.deepEqual(out.content, [text("LONG"), text("x"), text(KOREAN_DRIFT_NOTICE)]);
	assert.equal(out.state.longTurn, undefined);
	assert.equal(out.state.drifted, false);
	const rep = logic.composeToolResult({ ...st, driftCount: 2, lastDriftText: "hi" }, { content: [text("x")], readAnchor: korAnchor });
	assert.deepEqual(rep.content, [text("LONG"), text(logic.repeatedDriftNotice(2, "hi")), text("x")]);
});

test("composeToolResult: long-turn warning alone keeps content, state otherwise unchanged", () => {
	const out = logic.composeToolResult({ ...S0, longTurn: "LONG" }, { content: [text("짧은 결과")], readAnchor: korAnchor });
	assert.deepEqual(out.content, [text("LONG"), text("짧은 결과")]);
	assert.deepEqual(out.state, S0);
	assert.equal(logic.composeToolResult(S0, { content: [text("짧은 결과")], readAnchor: korAnchor }).content, undefined);
});

test("composeToolResult: other-language request skips notice; unreadable anchor still notices", () => {
	const asked = logic.composeToolResult(S0, { content: [text(ENGLISH)], readAnchor: () => "answer in English please" });
	assert.equal(asked.content, undefined);
	assert.equal(asked.state.noticed, false);
	for (const readAnchor of [() => undefined, () => "", () => { throw new Error("no branch"); }]) {
		assert.deepEqual(logic.composeToolResult(S0, { content: [text(ENGLISH)], readAnchor }).content, [text(ENGLISH), text(KOREAN_NOTICE)]);
	}
});

test("composeToolResult: empty or non-text content never throws", () => {
	for (const bad of [[], undefined, null, "str", [null, 5, { type: "image" }]]) {
		assert.equal(logic.composeToolResult(S0, { content: bad, readAnchor: korAnchor }).content, undefined);
	}
	const drift = logic.composeToolResult({ ...S0, drifted: true, driftCount: 1 }, { content: [], readAnchor: korAnchor });
	assert.deepEqual(drift.content, [text(KOREAN_DRIFT_NOTICE)]);
});
