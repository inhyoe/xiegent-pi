import assert from "node:assert/strict";
import { test } from "node:test";
import { createReflector, toConversation } from "../extensions/xiegent-memory/reflect.ts";
import { createIngester } from "../extensions/xiegent-memory/ingest.ts";

const unplannedWrite = () => assert.fail("unexpected write in conversation fixture");
const user = (text, id) => ({ id, type: "message", message: { role: "user", content: text } });
const branch = (items) => toConversation(items.map(([id, text]) => user(text, id)));
const describe = (text) => text.split("\n").map((line) => line.replace(/^\[user\] /, ""));
function refl(calls, run = async () => "[]", waitBeforeCompact) {
	return createReflector({
		buildPrompt: (i) => i.conversation,
		run: async (p, signal) => { calls.push(describe(p)); return run(p, signal); },
		parse: () => [], mask: (t) => t, readRules: () => "", listNotes: () => [], relPath: () => "",
		hashes: () => ({}), applyBatch: unplannedWrite, notify() {}, home: "<mock>", waitBeforeCompact,
	}, { everyToolCalls: 1 });
}
function wiki(calls, run = async () => "[]") {
	return createIngester({
		buildPrompt: (i) => i.conversation,
		run: async (p) => { calls.push(describe(p)); return run(p); },
		parse: () => [], mask: (t) => t, listPages: () => [], listIndexLines: () => [], listPendingRaw: () => [],
		applyWikiBatch: unplannedWrite, commitRawFailed: unplannedWrite, waitBeforeRun: async () => {},
		notify() {}, home: "<mock>", now: () => 0,
	}, { everyToolCalls: 1 });
}
const a = branch([["a1", "A first"], ["a2", "A next"]]);
const b = branch([["b1", "B first"], ["b2", "B next"]]);

test("Reflection replays a different branch of the same length and skips an unchanged snapshot", async () => {
	const calls = [];
	const r = refl(calls);
	await r.reflectNow(a);
	await r.reflectNow(b);
	await r.reflectNow(b);
	await r.reflectNow(branch([["b2", "B next"], ["b3", "B kept after compact"]]));
	assert.deepEqual(calls, [["A first", "A next"], ["B first", "B next"], ["B kept after compact"]]);
});

test("converted entries without IDs compare actual prefix content instead of length", async () => {
	const calls = [];
	const r = refl(calls);
	await r.reflectNow(branch([[undefined, "first"], [undefined, "same ending"]]));
	await r.reflectNow(branch([[undefined, "replaced prefix"], [undefined, "same ending"]]));
	assert.deepEqual(calls, [["first", "same ending"], ["replaced prefix", "same ending"]]);
});

test("wiki ingest does not share a cursor across session IDs or forked branches", async () => {
	const calls = [];
	const w = wiki(calls);
	await w.ingestNow(a, "session-a");
	await w.ingestNow(a, "session-b");
	await w.ingestNow(b, "session-b");
	await w.ingestNow([...b, ...branch([["b3", "append"]])], "session-b");
	assert.deepEqual(calls, [["A first", "A next"], ["A first", "A next"], ["B first", "B next"], ["append"]]);
});

test("wiki failure streak does not skip the first failure of an unrelated conversation", async () => {
	const calls = [];
	const w = wiki(calls, async () => { throw new Error("temporary test failure"); });
	await w.ingestNow(a, "session-a");
	await w.ingestNow(a, "session-a");
	await w.ingestNow(b, "session-a");
	await w.ingestNow(b, "session-a");
	assert.deepEqual(calls, [["A first", "A next"], ["A first", "A next"], ["B first", "B next"], ["B first", "B next"]]);
});

test("busy Reflection keeps the newest compact snapshot until its dependent lock clears", async () => {
	const calls = [];
	const old = Promise.withResolvers();
	const lock = Promise.withResolvers();
	const waitReached = Promise.withResolvers();
	const r = refl(calls, (p) => p.includes("A first") ? old.promise : Promise.resolve("[]"), () => {
		waitReached.resolve();
		return lock.promise;
	});
	r.onToolCall();
	r.onSettled(a);
	assert.deepEqual(calls, [["A first", "A next"]]);
	r.onBeforeCompact([...a, ...branch([["a3", "earlier snapshot"]])]);
	r.onBeforeCompact([...a, ...branch([["a3", "earlier snapshot"], ["a4", "only before compact"]])]);
	old.resolve("[]");
	await Promise.race([waitReached.promise, r.whenIdle()]);
	assert.equal(r.running, true);
	assert.equal(calls.length, 1);
	lock.resolve();
	await r.whenIdle();
	assert.deepEqual(calls[1], ["earlier snapshot", "only before compact"]);
});

test("session reset cancels deferred Reflection and discards its pending compact snapshot", async () => {
	const calls = [];
	const old = Promise.withResolvers();
	let oldSignal;
	const r = refl(calls, (prompt, signal) => {
		if (!prompt.includes("A first")) return Promise.resolve("[]");
		oldSignal = signal;
		return old.promise;
	});
	r.onToolCall();
	r.onSettled(a);
	r.onBeforeCompact([...a, ...branch([["a3", "old pending compact"]])]);
	r.resetConversation();
	assert.equal(oldSignal.aborted, true);
	old.resolve("[]");
	await r.whenIdle();
	await r.reflectNow(b);
	assert.deepEqual(calls, [["A first", "A next"], ["B first", "B next"]]);
});
