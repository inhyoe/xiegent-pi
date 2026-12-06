// thinking-pin: 서버가 이미 떨어뜨린 thinking 블록을 이후 요청에서 빼 캐시 앞부분을 고정한다.
// 실제 factory에 가짜 pi를 넣고 before_provider_request / message_end 핸들러로만 검증한다.
import assert from "node:assert/strict";
import { test } from "node:test";
import { appendAssistantMessageDiagnostic } from "@earendil-works/pi-ai";
import thinkingPin from "../extensions/xiegent-ux/thinking-pin/index.ts";

const STATE_KEY = Symbol.for("xiegent.thinkingPin.v1");

function makeHarness() {
	delete globalThis[STATE_KEY];
	const handlers = new Map();
	const pi = {
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	};
	thinkingPin(pi);
	const before = handlers.get("before_provider_request")?.[0];
	const messageEnd = handlers.get("message_end")?.[0];
	assert.ok(before, "before_provider_request handler registered");
	assert.ok(messageEnd, "message_end handler registered");
	return { before, messageEnd, shutdown: handlers.get("session_shutdown")?.[0] };
}

function ctx(sessionId, notifications) {
	return {
		hasUI: true,
		ui: { notify: (text, level) => void notifications?.push([text, level]) },
		sessionManager: { getSessionId: () => sessionId },
	};
}

const thinking = (signature) => ({ type: "thinking", thinking: "…", signature });
const redacted = (data) => ({ type: "redacted_thinking", data });
const text = (value) => ({ type: "text", text: value });
const assistant = (...content) => ({ role: "assistant", content });
const user = (value) => ({ role: "user", content: [text(value)] });
const anthropicPayload = (messages) => ({
	model: "claude-test",
	messages,
	thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
});

function droppedMessage(paths) {
	return {
		role: "assistant",
		content: [text("reply")],
		stopReason: "stop",
		diagnostics: [
			{
				type: "anthropic_input_transformations",
				timestamp: 0,
				details: {
					transformations: paths.map((path) => ({
						type: "thinking_dropped",
						path,
						reason: "prefix_binding_mismatch",
					})),
				},
			},
		],
	};
}

const sigsOf = (payload) =>
	payload.messages.flatMap((m) =>
		Array.isArray(m.content) ? m.content.filter((b) => b.type === "thinking").map((b) => b.signature) : [],
	);

test("1: 떨어진 첫째·둘째 thinking만 다음 요청에서 빠지고, 반복 적용해도 앞부분이 바이트 동일하다", async () => {
	const { before, messageEnd } = makeHarness();
	const c = ctx("s1");
	const payload = anthropicPayload([
		assistant(thinking("sig-a"), text("a")),
		user("u1"),
		assistant(thinking("sig-b"), text("b")),
		user("u2"),
		assistant(thinking("sig-c"), text("c")),
	]);

	assert.equal(await before({ type: "before_provider_request", payload }, c), undefined, "아직 떨어진 것이 없어 그대로 보낸다");
	await messageEnd(
		{ type: "message_end", message: droppedMessage(["messages.0.content.0", "messages.2.content.0"]) },
		c,
	);

	const next = await before({ type: "before_provider_request", payload }, c);
	assert.ok(next, "교체 payload를 돌려준다");
	assert.deepEqual(sigsOf(next), ["sig-c"], "첫째·둘째가 빠지고 셋째(마지막)는 유지");
	// 원본 객체는 바꾸지 않는다.
	assert.deepEqual(sigsOf(payload), ["sig-a", "sig-b", "sig-c"]);
	assert.equal(next.messages[1], payload.messages[1], "안 바뀐 메시지는 참조 유지");

	const again = await before({ type: "before_provider_request", payload }, c);
	assert.equal(JSON.stringify(again), JSON.stringify(next), "그다음 요청도 바이트 동일");
});

test("2: 한 메시지의 thinking 2개와 redacted_thinking이 빠지고 text가 남으며, 두 번 적용해도 결과가 같다", async () => {
	const { before, messageEnd } = makeHarness();
	const c = ctx("s2");
	const payload = anthropicPayload([
		assistant(thinking("sig-a"), thinking("sig-b"), redacted("data-r"), text("kept")),
		user("u"),
		assistant(thinking("sig-last"), text("last")),
	]);

	await before({ type: "before_provider_request", payload }, c);
	await messageEnd(
		{
			type: "message_end",
			message: droppedMessage(["messages.0.content.0", "messages.0.content.1", "messages.0.content.2"]),
		},
		c,
	);

	const next = await before({ type: "before_provider_request", payload }, c);
	assert.deepEqual(next.messages[0].content, [text("kept")], "thinking·redacted 모두 빠지고 text만 남음");

	const twice = await before({ type: "before_provider_request", payload }, c);
	assert.deepEqual(twice, next, "같은 payload 두 번 → 같은 결과");
	assert.equal(await before({ type: "before_provider_request", payload: next }, c), undefined, "이미 빠진 payload는 더 바꿀 것이 없음");
});

test("3: text·범위 밖·마지막 assistant를 가리키는 path와 thinking뿐인 메시지는 바꾸지 않는다", async () => {
	const { before, messageEnd } = makeHarness();

	// (a) text 블록 + 범위 밖 path
	{
		const c = ctx("s3a");
		const payload = anthropicPayload([
			assistant(text("only-text"), thinking("sig-a")),
			user("u"),
			assistant(thinking("sig-b"), text("b")),
		]);
		await before({ type: "before_provider_request", payload }, c);
		await messageEnd(
			{ type: "message_end", message: droppedMessage(["messages.0.content.0", "messages.99.content.0", "messages.0.content.9"]) },
			c,
		);
		assert.equal(await before({ type: "before_provider_request", payload }, c), undefined);
	}

	// (b) 마지막 assistant의 블록은 학습돼도 빼지 않는다
	{
		const c = ctx("s3b");
		const payload = anthropicPayload([
			assistant(thinking("sig-a"), text("a")),
			user("u"),
			assistant(thinking("sig-last"), text("last")),
		]);
		await before({ type: "before_provider_request", payload }, c);
		await messageEnd({ type: "message_end", message: droppedMessage(["messages.2.content.0"]) }, c);
		assert.equal(await before({ type: "before_provider_request", payload }, c), undefined);
	}

	// (c) 빼면 content가 비는 메시지는 건드리지 않는다
	{
		const c = ctx("s3c");
		const payload = anthropicPayload([
			assistant(thinking("sig-a")),
			user("u"),
			assistant(thinking("sig-b"), text("b")),
		]);
		await before({ type: "before_provider_request", payload }, c);
		await messageEnd({ type: "message_end", message: droppedMessage(["messages.0.content.0"]) }, c);
		assert.equal(await before({ type: "before_provider_request", payload }, c), undefined);
	}
});

test("4: block_binding이 없거나 Anthropic 형식이 아니거나 XIEGENT_THINKING_PIN=off면 undefined", async () => {
	const { before, messageEnd } = makeHarness();
	const c = ctx("s4");
	const messages = [assistant(thinking("sig-a"), text("a")), user("u"), assistant(thinking("sig-b"), text("b"))];
	const payload = anthropicPayload(messages);
	await before({ type: "before_provider_request", payload }, c);
	await messageEnd({ type: "message_end", message: droppedMessage(["messages.0.content.0"]) }, c);

	assert.equal(
		await before({ type: "before_provider_request", payload: { model: "m", messages, thinking: { type: "adaptive" } } }, c),
		undefined,
		"block_binding 없음",
	);
	assert.equal(
		await before({ type: "before_provider_request", payload: { model: "m", input: messages } }, c),
		undefined,
		"Anthropic messages 형식 아님",
	);

	const saved = process.env.XIEGENT_THINKING_PIN;
	process.env.XIEGENT_THINKING_PIN = "off";
	try {
		assert.equal(await before({ type: "before_provider_request", payload }, ctx("s4-off")), undefined, "off면 빼지 않음");
		// off인 동안의 진단은 학습하지 않는다: 켠 뒤에도 빠지지 않는다.
		await messageEnd({ type: "message_end", message: droppedMessage(["messages.0.content.0"]) }, ctx("s4-off-2"));
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_THINKING_PIN;
		else process.env.XIEGENT_THINKING_PIN = saved;
	}
	// off 동안 학습이 없었다면 s4-off 세션은 여전히 그대로다 (before가 기억한 payload도 없어야 한다).
	assert.equal(await before({ type: "before_provider_request", payload }, ctx("s4-off-2")), undefined);
});

test("5: thinking 오류 뒤에는 그 세션만 멈추고 경고는 한 번, 다른 세션은 계속 동작한다", async () => {
	const { before, messageEnd } = makeHarness();
	const payload = anthropicPayload([
		assistant(thinking("sig-a"), text("a")),
		user("u"),
		assistant(thinking("sig-b"), text("b")),
	]);

	const notifications = [];
	const c1 = ctx("s5-main", notifications);
	await before({ type: "before_provider_request", payload }, c1);
	await messageEnd({ type: "message_end", message: droppedMessage(["messages.0.content.0"]) }, c1);
	assert.ok(await before({ type: "before_provider_request", payload }, c1), "오류 전에는 뺀다");

	const errorMessage = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "thinking block signature is invalid",
	};
	await messageEnd({ type: "message_end", message: errorMessage }, c1);
	await messageEnd({ type: "message_end", message: errorMessage }, c1);
	assert.equal(notifications.length, 1, "경고는 한 번만");
	assert.equal(notifications[0][1], "warning");
	assert.ok(!notifications[0][0].includes("sig-"), "서명 값을 알림에 남기지 않는다");
	assert.equal(await before({ type: "before_provider_request", payload }, c1), undefined, "그 세션은 더 빼지 않음");

	const c2 = ctx("s5-other");
	await before({ type: "before_provider_request", payload }, c2);
	await messageEnd({ type: "message_end", message: droppedMessage(["messages.0.content.0"]) }, c2);
	assert.ok(await before({ type: "before_provider_request", payload }, c2), "다른 세션은 계속 동작");
});

const sessionsOf = () => globalThis[STATE_KEY].sessions;
const plainReply = () => ({ role: "assistant", content: [text("ok")], stopReason: "stop" });

test("6: 세션이 끝나면(new·resume·fork·quit) 그 세션 상태를 지우고, reload면 남긴다", async () => {
	const { before, messageEnd, shutdown } = makeHarness();
	assert.ok(shutdown, "session_shutdown handler registered");
	const payload = anthropicPayload([
		assistant(thinking("sig-a"), text("a")),
		user("u"),
		assistant(thinking("sig-b"), text("b")),
	]);
	const learn = async (c) => {
		await before({ type: "before_provider_request", payload }, c);
		await messageEnd({ type: "message_end", message: droppedMessage(["messages.0.content.0"]) }, c);
	};

	const kept = ctx("s6-reload");
	await learn(kept);
	await shutdown({ type: "session_shutdown", reason: "reload" }, kept);
	assert.ok(sessionsOf().has("s6-reload"), "reload는 같은 세션이 이어지므로 남긴다");
	assert.ok(await before({ type: "before_provider_request", payload }, kept), "reload 뒤에도 계속 뺀다");

	for (const reason of ["new", "resume", "fork", "quit"]) {
		const c = ctx(`s6-${reason}`);
		await learn(c);
		assert.ok(sessionsOf().has(`s6-${reason}`), `${reason}: 끝나기 전에는 상태가 있다`);
		await shutdown({ type: "session_shutdown", reason }, c);
		assert.equal(sessionsOf().has(`s6-${reason}`), false, `${reason}: 상태를 지운다`);
		assert.equal(
			await before({ type: "before_provider_request", payload }, c),
			undefined,
			`${reason}: 지운 뒤에는 빈 상태에서 다시 시작한다`,
		);
	}
	assert.ok(sessionsOf().has("s6-reload"), "다른 세션이 끝나도 이 세션은 남는다");
});

test("7: 보낸 payload 자체는 세션 상태에 남기지 않는다(위치와 서명만)", async () => {
	const { before } = makeHarness();
	const body = "본문".repeat(5_000);
	const payload = anthropicPayload([
		assistant(thinking("sig-a"), text(body)),
		user("u"),
		assistant(thinking("sig-b"), text("b")),
	]);
	await before({ type: "before_provider_request", payload }, ctx("s7"));

	const held = JSON.stringify(sessionsOf().get("s7"), (_key, value) =>
		value instanceof Map || value instanceof Set ? [...value] : value,
	);
	assert.ok(held.includes("sig-a"), "서명 위치는 기억한다");
	assert.ok(!held.includes("본문본문"), "메시지 본문은 들고 있지 않다");
	assert.ok(held.length < 500, `상태 크기 ${held.length}`);
});

test("8: 응답 전에 다른 payload가 끼면 엇갈리는 위치는 배우지 않고, 같은 블록을 가리키는 위치만 배운다", async () => {
	const { before, messageEnd } = makeHarness();
	const c = ctx("s8");
	const tail = [
		user("u1"),
		assistant(thinking("sig-same"), text("b")),
		user("u2"),
		assistant(thinking("sig-last"), text("c")),
	];
	const answered = anthropicPayload([assistant(thinking("sig-w"), text("a")), ...tail]);
	const slipped = anthropicPayload([assistant(thinking("sig-z"), text("x")), ...tail]);

	await before({ type: "before_provider_request", payload: answered }, c);
	await before({ type: "before_provider_request", payload: slipped }, c);
	await messageEnd(
		{ type: "message_end", message: droppedMessage(["messages.0.content.0", "messages.2.content.0"]) },
		c,
	);

	// 0.0은 두 payload가 서로 다른 블록을 가리켜 어느 것이 떨어졌는지 알 수 없다. 2.0은 같다.
	assert.deepEqual(sigsOf(await before({ type: "before_provider_request", payload: answered }, c)), ["sig-w", "sig-last"]);
	assert.deepEqual(
		sigsOf(await before({ type: "before_provider_request", payload: slipped }, c)),
		["sig-z", "sig-last"],
		"서버가 떨어뜨리지 않은 sig-z를 빼지 않는다",
	);
	await messageEnd({ type: "message_end", message: plainReply() }, c);

	// 앞선 요청이 더 짧은 같은 문맥이면(캐시 워밍 뒤 다음 요청) 그 범위 밖 위치도 배운다.
	const c2 = ctx("s8-prefix");
	const shorter = anthropicPayload([
		assistant(thinking("sig-1"), text("a")),
		user("u1"),
		assistant(thinking("sig-2"), text("b")),
	]);
	const longer = anthropicPayload([
		...shorter.messages,
		user("u2"),
		assistant(thinking("sig-3"), text("c")),
		user("u3"),
		assistant(thinking("sig-4"), text("d")),
	]);
	await before({ type: "before_provider_request", payload: shorter }, c2);
	await before({ type: "before_provider_request", payload: longer }, c2);
	await messageEnd(
		{ type: "message_end", message: droppedMessage(["messages.0.content.0", "messages.4.content.0"]) },
		c2,
	);
	assert.deepEqual(sigsOf(await before({ type: "before_provider_request", payload: longer }, c2)), ["sig-2", "sig-4"]);
});

test("9: 같은 문맥을 여러 번 다시 보내도 배우고, 서로 다른 payload가 8개를 넘게 쌓인 응답에서만 배우지 않는다", async () => {
	const { before, messageEnd } = makeHarness();
	const variant = (i) =>
		anthropicPayload([
			assistant(thinking("sig-a"), text("a")),
			user("u"),
			assistant(thinking(`sig-tail-${i}`), text("b")),
		]);
	const dropFirst = () => ({ type: "message_end", message: droppedMessage(["messages.0.content.0"]) });

	const repeated = ctx("s9-repeat");
	for (let i = 0; i < 20; i++) await before({ type: "before_provider_request", payload: variant(0) }, repeated);
	await messageEnd(dropFirst(), repeated);
	assert.deepEqual(sigsOf(await before({ type: "before_provider_request", payload: variant(0) }, repeated)), ["sig-tail-0"]);

	const piled = ctx("s9-piled");
	for (let i = 0; i < 9; i++) await before({ type: "before_provider_request", payload: variant(i) }, piled);
	await messageEnd(dropFirst(), piled);
	assert.equal(
		await before({ type: "before_provider_request", payload: variant(0) }, piled),
		undefined,
		"9개째는 기억하지 못했으니 이번 응답에서는 배우지 않는다",
	);
	await messageEnd(dropFirst(), piled);
	assert.deepEqual(
		sigsOf(await before({ type: "before_provider_request", payload: variant(0) }, piled)),
		["sig-tail-0"],
		"다음 응답부터는 다시 배운다",
	);
});

test("10: pi-ai가 실제로 붙이는 진단(appendAssistantMessageDiagnostic)에서 배운다", async () => {
	const { before, messageEnd } = makeHarness();
	const c = ctx("s10");
	const payload = anthropicPayload([
		assistant(thinking("sig-a"), text("a")),
		user("u"),
		assistant(thinking("sig-b"), text("b")),
	]);
	const message = plainReply();
	appendAssistantMessageDiagnostic(message, {
		type: "anthropic_input_transformations",
		timestamp: 0,
		details: {
			transformations: [{ type: "thinking_dropped", path: "messages.0.content.0", reason: "prefix_binding_mismatch" }],
		},
	});

	await before({ type: "before_provider_request", payload }, c);
	await messageEnd({ type: "message_end", message }, c);
	assert.deepEqual(sigsOf(await before({ type: "before_provider_request", payload }, c)), ["sig-b"]);
});

test("11: /reload 전 모양의 상태(payload 통째 보관)가 남아 있어도 배운 서명은 이어 쓰고 payload는 놓는다", async () => {
	const { before, messageEnd } = makeHarness();
	const c = ctx("s11");
	const payload = anthropicPayload([
		assistant(thinking("sig-a"), text("a")),
		user("u1"),
		assistant(thinking("sig-b"), text("b")),
		user("u2"),
		assistant(thinking("sig-c"), text("c")),
	]);
	const old = { dropped: new Set(["sig-a"]), lastPayload: payload, disabled: false, warned: false };
	globalThis[STATE_KEY] = { sessions: new Map([["s11", old]]) };

	assert.deepEqual(
		sigsOf(await before({ type: "before_provider_request", payload }, c)),
		["sig-b", "sig-c"],
		"이전에 배운 서명은 계속 뺀다",
	);
	assert.equal("lastPayload" in old, false, "보관하던 payload를 놓는다");

	await messageEnd({ type: "message_end", message: droppedMessage(["messages.2.content.0"]) }, c);
	assert.deepEqual(sigsOf(await before({ type: "before_provider_request", payload }, c)), ["sig-c"], "이어서 배운다");
});
