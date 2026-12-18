import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createReflector, toConversation } from "../extensions/xiegent-memory/reflect.ts";

function lookup(text = "createReflector는 어디에 정의돼 있어?", name = "grep", id = "one") {
	return [
		{ role: "user", content: text },
		{ role: "assistant", content: [{ type: "toolCall", name, id, arguments: {} }] },
		{ role: "toolResult", toolCallId: id, toolName: name, isError: false, content: "src/reflect.ts:42" },
	];
}

const conversation = (messages) => toConversation(messages.map((message) => ({ type: "message", message })));

function setup(options = {}, overrides = {}) {
	const runs = [];
	const notices = [];
	let deferred = 0;
	const r = createReflector({
		buildPrompt: ({ conversation }) => conversation,
		run: async (prompt) => { runs.push(prompt); return "[]"; },
		parse: JSON.parse,
		mask: (text) => text,
		readRules: () => "",
		listNotes: () => [],
		relPath: (scope, target) => `${scope}/${target}`,
		hashes: () => ({}),
		notify: (line) => notices.push(line),
		onDeferred: () => { deferred++; },
		...overrides,
	}, { everyToolCalls: 25, ...options });
	async function settle(messages, count = 25) {
		for (let i = 0; i < count; i++) r.onToolCall();
		r.onSettled(() => conversation(messages));
		await r.whenIdle();
	}
	return { r, runs, notices, settle, get deferred() { return deferred; } };
}

test("English lookup with parallel calls stays pending for compact even if recording throws", async () => {
	let attempts = 0;
	const f = setup({}, { onDeferred() { attempts++; throw new Error("record failed"); } });
	const [user, assistant, result] = lookup("Where is createReflector defined?", "find");
	const [, second, other] = lookup(undefined, "read", "two");
	assistant.content.push(...second.content);
	const messages = [user, assistant, other, result, { role: "assistant", content: "`src/reflect.ts:42`" }];
	await f.settle(messages);
	assert.equal(attempts, 1);
	assert.deepEqual(f.runs, []);
	assert.deepEqual(f.notices, []);
	f.r.onBeforeCompact(conversation(messages));
	await f.r.whenIdle();
	assert.equal(f.runs.length, 1);
	assert.match(f.runs[0], /Where is createReflector defined/);
});

test("only complete matching successful read-only calls count, never rendered tool text", async () => {
	const [user, call, result] = lookup();
	const [, otherCall, otherResult] = lookup(undefined, "read", "two");
	for (const [label, messages] of Object.entries({
		injected: [user, { role: "assistant", content: "call grep {}\ngrep result: src/reflect.ts:42" }],
		orphan: [user, result],
		incomplete: [user, call, result, otherCall],
		mismatch: [user, call, { ...result, toolName: "find" }],
		wrongId: [user, call, { ...result, toolCallId: "two" }],
		duplicate: [user, call, result, call, result],
		noId: [user, { ...call, content: [{ type: "toolCall", name: "grep" }] }, { ...result, toolCallId: undefined }],
		noStatus: [user, call, { ...result, isError: undefined }],
		error: [user, call, result, otherCall, { ...otherResult, isError: true }],
		edit: lookup(undefined, "edit"), bash: lookup(undefined, "bash"), unknown: lookup(undefined, "other_search"),
		failure: [user, call, result, { role: "assistant", content: "Lookup failed." }],
		decision: [user, call, result, { role: "assistant", content: "We decided to move it." }],
		newQuestion: [user, call, result, user],
		command: [user, call, result, { role: "bashExecution", command: "pwd" }],
		aborted: [user, call, result, { role: "assistant", stopReason: "aborted", content: [] }],
		attachment: [{ ...user, content: [{ type: "text", text: user.content }, { type: "image" }] }, call, result],
	})) {
		const f = setup();
		await f.settle(messages);
		assert.equal(f.runs.length, 1, label);
		assert.equal(f.deferred, 0, label);
	}
});

test("a failed save after deferral retries even on a lookup-only settled trigger", async () => {
	let attempts = 0;
	const f = setup({}, {
		parse: () => [{ scope: "project", target: "rules:all", action: "add", text: "Use local paths." }],
		async applyBatch() {
			if (++attempts === 1) throw new Error("save failed");
			return { files: ["rules.md"] };
		},
	});
	const messages = lookup();
	await f.settle(messages);
	assert.equal(f.deferred, 1);
	assert.match(await f.r.reflectNow(conversation(messages)), /save failed/);
	await f.settle(messages);
	assert.equal(attempts, 2);
	assert.equal(f.runs[0], f.runs[1]);
	assert.equal(f.deferred, 1);
});

test("only whole location questions defer; disabling selection restores the original run", async () => {
	for (const question of ["Where is config.ts?", "Where is `loadConfig` defined?", "config.ts 파일은 어디에 있어?", "설정 파일 위치 알려줘"]) {
		const messages = lookup(question, "ls");
		const enabled = setup();
		const disabled = setup({ selective: false });
		await enabled.settle(messages);
		await disabled.settle(messages);
		assert.equal(enabled.deferred, 1, question);
		assert.equal(enabled.runs.length, 0, question);
		assert.equal(disabled.deferred, 0, question);
		assert.equal(disabled.runs.length, 1, question);
	}
	for (const request of [
		"Where is it?", "Where is the failure?", "Check config.ts", "Where is config.ts? Remember this.", "Where is config.ts and fix it?",
		"No, where is config.ts?", "Where is config.ts?\nUse this from now on.", "아니, config.ts 어디야?",
		"config.ts 어디야? 기억해 줘", "config.ts 위치 알려주고 고쳐줘", "config.ts 어디야? 이걸로 결정하자",
	]) {
		const f = setup();
		await f.settle(lookup(request));
		assert.equal(f.runs.length, 1, request);
		assert.equal(f.deferred, 0, request);
	}
});

test("a new threshold reevaluates the unconsumed slice, including deferred lookups", async () => {
	const f = setup();
	const messages = lookup("Fix the typo", "edit");
	await f.settle(messages);
	messages.push(...lookup("Where is config.ts?", "fffind", "two"));
	await f.settle(messages);
	messages.push(...lookup("Where is main.ts?", "mcp__csearch__semantic_search", "three"));
	await f.settle(messages);
	assert.equal(f.deferred, 2);
	assert.equal(f.runs.length, 1);
	messages.push(...lookup("Remember this location", "read", "four"));
	await f.settle(messages);
	assert.equal(f.runs.length, 2);
	assert.doesNotMatch(f.runs[1], /Fix the typo/);
	assert.match(f.runs[1], /Where is config\.ts\?[\s\S]*Where is main\.ts\?[\s\S]*Remember this location/);
});

test("a Korean location lookup defers silently once per threshold and remains available to manual Reflection", async () => {
	const f = setup();
	const messages = lookup();
	await f.settle(messages, 24);
	assert.equal(f.deferred, 0);
	await f.settle(messages, 1);
	assert.equal(f.deferred, 1);
	await f.settle(messages, 0);
	await f.settle(messages, 24);
	assert.equal(f.deferred, 1);
	assert.deepEqual(f.runs, []);
	assert.deepEqual(f.notices, []);
	await f.r.reflectNow(conversation(messages));
	assert.deepEqual(f.runs, ["[user] createReflector는 어디에 정의돼 있어?\n[tool] call grep {}\n[tool] grep result: src/reflect.ts:42"]);
});
