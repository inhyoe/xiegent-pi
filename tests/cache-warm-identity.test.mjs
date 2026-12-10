import assert from "node:assert/strict";
import test from "node:test";

function fakeManager(...sources) {
	return {
		sources,
		buildSessionProjection() {
			const entries = this.sources.map((sourceEntry, index) => {
				const edit = this.sources.findLast(e => e.type === "context_edit" && e.targetId === sourceEntry.id);
				const omitted = sourceEntry.type === "context_edit" || edit?.replacement === null ||
					(sourceEntry.type === "compaction" && index > 0);
				return { sourceEntry, messages: omitted ? [] : [{ content: edit?.replacement.content ?? sourceEntry.content }] };
			});
			return { entries, messages: entries.flatMap(e => e.messages), thinkingLevel: "high", model: null };
		},
	};
}

const customMessage = () => ({ type: "custom_message", id: "m", content: "original" });

test("unwrapped projections lose message identity", () => {
	const sm = fakeManager(customMessage());
	assert.throws(() => assert.strictEqual(sm.buildSessionProjection().messages[0], sm.buildSessionProjection().messages[0]),
		{ code: "ERR_ASSERTION" });
});

async function handlers(copy = "", depth = "0") {
	const { default: factory } = await import(`../extensions/xiegent-ux/cache-warm-identity/index.ts${copy}`);
	const events = new Map();
	const prev = process.env.PI_TASK_DEPTH;
	try {
		if (depth === null) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = depth;
		factory({ on: (name, fn) => events.set(name, fn) });
	} finally {
		if (prev === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = prev;
	}
	return events;
}

test("successive projections share message objects but not message arrays", async () => {
	const sm = fakeManager(customMessage(), { type: "branch_summary", id: "b", content: "summary" });
	(await handlers()).get("session_start")({}, { sessionManager: sm });
	const first = sm.buildSessionProjection();
	const next = sm.buildSessionProjection();
	assert.equal(next.thinkingLevel, "high");
	assert.equal(next.model, null);
	assert.notStrictEqual(next.messages, first.messages);
	for (const [i, entry] of next.entries.entries()) {
		assert.strictEqual(entry.sourceEntry, sm.sources[i]);
		assert.notStrictEqual(entry.messages, first.entries[i].messages);
		assert.strictEqual(entry.messages[0], first.messages[i]);
		assert.strictEqual(next.messages[i], first.messages[i]);
	}
	first.entries[0].messages.length = 0;
	assert.strictEqual(sm.buildSessionProjection().messages[0], next.messages[0]);
});

test("only the same source and latest context_edit reuse the edited message", async () => {
	const sm = fakeManager(customMessage());
	(await handlers()).get("session_start")({}, { sessionManager: sm });
	const original = sm.buildSessionProjection().messages[0];
	const firstEdit = { type: "context_edit", id: "e1", targetId: "m", replacement: { content: "edited" } };
	sm.sources.push(firstEdit);
	const edited = sm.buildSessionProjection().messages[0];
	assert.equal(edited.content, "edited");
	assert.notStrictEqual(edited, original);
	assert.strictEqual(sm.buildSessionProjection().messages[0], edited);
	sm.sources.push({ ...firstEdit, id: "e2" });
	const reedited = sm.buildSessionProjection().messages[0];
	assert.notStrictEqual(reedited, edited);
	sm.sources[0] = customMessage();
	assert.notStrictEqual(sm.buildSessionProjection().messages[0], reedited);
	sm.sources.push({ ...firstEdit, id: "e3", replacement: null });
	const deleted = sm.buildSessionProjection();
	assert.deepEqual(deleted.entries[0].messages, []);
	assert.deepEqual(deleted.messages, []);
});

test("a previously visible compaction moved past index zero stays omitted", async () => {
	const sm = fakeManager({ type: "compaction", id: "c1", content: "old" });
	(await handlers()).get("session_start")({}, { sessionManager: sm });
	assert.equal(sm.buildSessionProjection().messages[0].content, "old");
	sm.sources.unshift({ type: "compaction", id: "c2", content: "new" });
	const next = sm.buildSessionProjection();
	assert.deepEqual(next.entries[1].messages, []);
	assert.deepEqual(next.messages, [{ content: "new" }]);
});

test("both start events wrap each manager just once across reloads", async t => {
	const stderr = t.mock.method(process.stderr, "write", () => true);
	const first = await handlers();
	const reloaded = await handlers("?reload=1");
	for (const start of ["session_start", "turn_start"]) {
		const sm = fakeManager(customMessage());
		const ctx = { sessionManager: sm };
		const original = sm.buildSessionProjection;
		first.get(start)({}, ctx);
		const wrapped = sm.buildSessionProjection;
		assert.notStrictEqual(wrapped, original);
		const message = sm.buildSessionProjection().messages[0];
		for (const events of [first, reloaded]) {
			for (const event of ["session_start", "turn_start"]) {
				events.get(event)({}, ctx);
				assert.strictEqual(sm.buildSessionProjection, wrapped);
				assert.strictEqual(sm.buildSessionProjection().messages[0], message);
			}
		}
	}
	assert.equal(stderr.mock.callCount(), 0);
});

test("missing method is untouched and projection processing failures return the original silently", async t => {
	const stderr = t.mock.method(process.stderr, "write", () => true);
	const start = (await handlers()).get("session_start");
	const missing = {};
	start({}, { sessionManager: missing });
	assert.ok(!("buildSessionProjection" in missing));
	const projection = fakeManager(customMessage()).buildSessionProjection();
	const badEntry = { get sourceEntry() { throw new Error("unreadable entry"); } };
	projection.entries.push(badEntry);
	const sm = { buildSessionProjection: () => projection };
	start({}, { sessionManager: sm });
	assert.strictEqual(sm.buildSessionProjection(), projection);
	assert.strictEqual(projection.entries[1], badEntry);
	const failure = new Error("original failed");
	const broken = { buildSessionProjection() { throw failure; } };
	start({}, { sessionManager: broken });
	assert.throws(() => broken.buildSessionProjection(), error => error === failure);
	assert.equal(stderr.mock.callCount(), 0);
});

// The real pi SessionManager re-projects custom and compaction entries into new objects (pi#10956); cacheContextIsCurrent
// (core/sdk.js) then sees a changed prefix and idle cache warming stops. Same prefix rule as that check, model left out.
test("a real pi SessionManager keeps the request prefix identical across projections once wrapped", async () => {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const user = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
	const reply = (text) => ({ role: "assistant", content: [{ type: "text", text }], api: "anthropic-messages", provider: "anthropic", model: "claude-opus-5-5", usage, stopReason: "stop", timestamp: Date.now() });
	const build = () => {
		const sm = SessionManager.inMemory(".");
		sm.appendMessage(user("first"));
		const kept = sm.appendMessage(user("kept"));
		sm.appendCompaction("summary", kept, 1000);
		sm.appendCustomMessageEntry("xg-test", "notice", false);
		sm.appendMessage(reply("ok"));
		return sm;
	};
	const samePrefix = (sm) => {
		const seen = sm.buildSessionProjection().messages;
		sm.appendMessage(user("next turn"));
		const now = sm.buildSessionProjection().messages;
		return seen.length <= now.length && seen.every((message, index) => now[index] === message);
	};
	assert.equal(samePrefix(build()), false, "unwrapped pi must still show the bug, or this test proves nothing");
	const sm = build();
	(await handlers()).get("session_start")({}, { sessionManager: sm });
	assert.equal(samePrefix(sm), true);
});

test("lead-only: skips handler registration when PI_TASK_DEPTH is non-zero", async () => {
	assert.equal((await handlers("", "1")).size, 0);
	assert.equal((await handlers("", null)).size, 2);
	assert.equal((await handlers("", "0")).size, 2);
});
