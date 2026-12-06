// Write-guard registry (extensions/xiegent-guard/write-guard/registry.ts, design
// docs/specs/2026-11-13-write-guard-noninteractive-git-design.md Requirement 3 + §13.3):
// the known-file set lives on globalThis so two module copies (/reload, a second jiti
// loader) share one object; the caps evict least-recently-used entries; a corrupted
// shared slot heals in place instead of throwing.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	MAX_BATCHES,
	MAX_IDS_PER_BATCH,
	MAX_KEYS_PER_SESSION,
	MAX_SESSIONS,
	WRITE_GUARD_KEY,
	batchOf,
	clearSessionOverflow,
	isKnown,
	isSessionOverflowed,
	markKnown,
	recordAssistantMessage,
} from "../extensions/xiegent-guard/write-guard/registry.ts";
import { tmpDir } from "./tmp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REGISTRY_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "write-guard", "registry.ts");
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "write-guard", "index.ts");

function clearSlot() {
	delete globalThis[WRITE_GUARD_KEY];
}

/** Minimal fake pi: records handlers so a factory copy can be driven directly. */
function fakePi() {
	const handlers = new Map();
	const api = {
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	};
	return { api, handlers };
}

const assistantMessage = (ids) => ({
	role: "assistant",
	content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: {} })),
});

test("Scenario 3-4: two registry module copies share one globalThis slot, both ways", async () => {
	clearSlot();
	try {
		const a = await import(`${pathToFileURL(REGISTRY_PATH).href}?a`);
		const b = await import(`${pathToFileURL(REGISTRY_PATH).href}?b`);
		assert.notEqual(a.markKnown, b.markKnown, "the two copies must be distinct module instances");

		a.markKnown("s", "k");
		assert.equal(b.isKnown("s", "k"), true, "copy B sees copy A's mark");
		const slotObject = globalThis[WRITE_GUARD_KEY];
		assert.equal(typeof slotObject, "object");
		assert.ok(slotObject.sessions instanceof Map);

		b.markKnown("s", "k2");
		assert.equal(a.isKnown("s", "k2"), true, "copy A sees copy B's mark");
		assert.equal(globalThis[WRITE_GUARD_KEY], slotObject, "the slot object is updated in place, never replaced");

		const batch = a.recordAssistantMessage("s", assistantMessage(["x1", "x2"]));
		assert.equal(typeof batch, "number");
		assert.equal(b.batchOf("s", "x2"), batch, "copy B resolves copy A's batch");
		assert.equal(b.batchOf("another-session", "x2"), undefined, "batches are scoped to their own session");
	} finally {
		clearSlot();
	}
});

test("Scenario 3-4: two write-guard factory copies share the known set (/reload)", async () => {
	clearSlot();
	try {
		const root = tmpDir("xg-wg-reg-");
		const file = path.join(root, "f.txt");
		fs.writeFileSync(file, "data");
		const ctx = { cwd: root, sessionManager: { getSessionId: () => "reload-session" } };

		const copyA = await import(`${pathToFileURL(INDEX_PATH).href}?a`);
		const copyB = await import(`${pathToFileURL(INDEX_PATH).href}?b`);
		const piA = fakePi();
		copyA.default(piA.api, { env: {} });
		const piB = fakePi();
		copyB.default(piB.api, { env: {} });

		// First copy records the read; the second copy (a /reload) must let the write through.
		await piA.handlers.get("tool_result")[0]({ toolName: "read", toolCallId: "r1", input: { path: file }, isError: false }, ctx);
		const res = await piB.handlers.get("tool_call")[0]({ toolName: "write", toolCallId: "w1", input: { path: file, content: "x" } }, ctx);
		assert.equal(res, undefined, "the reloaded factory still knows the file was read");
		assert.equal(typeof globalThis[WRITE_GUARD_KEY], "object");
	} finally {
		clearSlot();
	}
});

test("Scenario 3-5: LRU caps evict the oldest key and session; markKnown refreshes, isKnown does not", () => {
	clearSlot();
	try {
		// Fill the key cap exactly, re-touch k0 (refresh), look at k1 (must NOT refresh),
		// then add one more key: k1 is now the oldest and must be the one evicted.
		for (let i = 0; i < MAX_KEYS_PER_SESSION; i++) markKnown("cap", `k${i}`);
		markKnown("cap", "k0");
		assert.equal(isKnown("cap", "k1"), true, "k1 is known before the overflowing insert");
		markKnown("cap", `k${MAX_KEYS_PER_SESSION}`);
		assert.equal(isKnown("cap", "k0"), true, "the re-touched k0 survived the eviction");
		assert.equal(isKnown("cap", "k1"), false, "k1 was evicted: isKnown did not refresh it");
		assert.equal(isKnown("cap", `k${MAX_KEYS_PER_SESSION}`), true, "the newest key is kept");
		assert.equal(globalThis[WRITE_GUARD_KEY].sessions.get("cap").size, MAX_KEYS_PER_SESSION);

		// Same for sessions: fill the session cap, refresh s0, look at s1, add one more.
		clearSlot();
		for (let i = 0; i < MAX_SESSIONS; i++) markKnown(`s${i}`, `key${i}`);
		markKnown("s0", "key0");
		assert.equal(isKnown("s1", "key1"), true, "s1 is known before the overflowing insert");
		markKnown(`s${MAX_SESSIONS}`, `key${MAX_SESSIONS}`);
		assert.equal(isKnown("s0", "key0"), true, "the re-touched s0 survived the eviction");
		assert.equal(isKnown("s1", "key1"), false, "s1 was evicted: isKnown did not refresh it");
		assert.equal(isKnown(`s${MAX_SESSIONS}`, `key${MAX_SESSIONS}`), true, "the newest session is kept");
		assert.equal(globalThis[WRITE_GUARD_KEY].sessions.size, MAX_SESSIONS);
	} finally {
		clearSlot();
	}
});

test("Scenario 3-6: a corrupted shared slot heals in place and never throws", () => {
	const objectShapes = [
		{ sessions: "x" },
		{},
		{ sessions: new Map(), batches: "x", overflowSessions: 42, nextBatchId: "x" },
	];
	for (const shape of objectShapes) {
		globalThis[WRITE_GUARD_KEY] = shape;
		markKnown("s", "k");
		assert.equal(isKnown("s", "k"), true, `healed shape: ${JSON.stringify(Object.keys(shape))}`);
		assert.equal(globalThis[WRITE_GUARD_KEY], shape, "a non-array object slot is healed in place, not replaced");
		assert.ok(shape.sessions instanceof Map);
		assert.ok(shape.batches instanceof Map);
		assert.ok(shape.overflowSessions instanceof Set);
		assert.equal(typeof shape.nextBatchId, "number");
	}
	for (const shape of ["x", [], null, 42, undefined]) {
		globalThis[WRITE_GUARD_KEY] = shape;
		markKnown("s", "k");
		assert.equal(isKnown("s", "k"), true, `replaced shape: ${String(shape)}`);
		const healed = globalThis[WRITE_GUARD_KEY];
		assert.notEqual(healed, shape, "a non-object slot is replaced with a fresh one");
		assert.ok(healed.sessions instanceof Map);
	}
	// A corrupted inner session entry heals too.
	clearSlot();
	markKnown("s", "before");
	globalThis[WRITE_GUARD_KEY].sessions.set("s2", "not-a-map");
	markKnown("s2", "k");
	assert.equal(isKnown("s2", "k"), true);
	clearSlot();
});

test("§13.3-1: batch recording, the 32-batch cap, and overflow set/clear through the registry", () => {
	clearSlot();
	try {
		// 0- and 1-call messages issue no batch.
		assert.equal(recordAssistantMessage("s", assistantMessage([])), undefined);
		assert.equal(recordAssistantMessage("s", assistantMessage(["only"])), undefined);
		assert.equal(batchOf("s", "only"), undefined);

		// A batch stamps a first read; the same batch does not know it, a later context does.
		const batch = recordAssistantMessage("s", assistantMessage(["b1", "b2"]));
		assert.equal(typeof batch, "number");
		markKnown("s", "file", batchOf("s", "b1"));
		assert.equal(isKnown("s", "file", batchOf("s", "b2")), false, "a sibling in the same batch does not know it yet");
		assert.equal(batchOf("another-session", "b1"), undefined, "another session's batches never collide");
		assert.equal(isKnown("s", "file"), true, "outside the batch the read counts");
		assert.equal(isKnown("s", "file", batch + 99), true);

		// Re-marking inside a later batch keeps the first stamp (earlier knowledge stays usable).
		const later = recordAssistantMessage("s", assistantMessage(["c1", "c2"]));
		markKnown("s", "file", batchOf("s", "c1"));
		assert.equal(isKnown("s", "file", later), true, "the original batch stamp is preserved");

		// At most MAX_BATCHES batches are kept; the oldest falls out.
		clearSlot();
		for (let i = 0; i <= MAX_BATCHES; i++) recordAssistantMessage("s", assistantMessage([`m${i}a`, `m${i}b`]));
		assert.equal(batchOf("s", "m0a"), undefined, "the oldest batch was evicted");
		assert.equal(typeof batchOf("s", `m${MAX_BATCHES}a`), "number", "the newest batch is kept");
		assert.equal(globalThis[WRITE_GUARD_KEY].batches.size, MAX_BATCHES);

		// Overflow: > MAX_IDS_PER_BATCH calls flag the session AND still store a capped batch
		// of the first MAX_IDS_PER_BATCH ids; a following 1-call (or 0-call) assistant message
		// clears the flag, as does clearSessionOverflow called directly.
		const many = Array.from({ length: MAX_IDS_PER_BATCH + 1 }, (_, i) => `big${i}`);
		const overflowBatch = recordAssistantMessage("s", assistantMessage(many));
		assert.equal(typeof overflowBatch, "number", "an overflowed response still allocates a batch");
		assert.equal(isSessionOverflowed("s"), true);
		assert.equal(batchOf("s", "big0"), overflowBatch, "the first ids are retained in the capped batch");
		assert.equal(batchOf("s", `big${MAX_IDS_PER_BATCH - 1}`), overflowBatch, "the last retained id is in the capped batch");
		assert.equal(batchOf("s", `big${MAX_IDS_PER_BATCH}`), undefined, "ids past the cap are not retained");
		recordAssistantMessage("s", assistantMessage(["single"]));
		assert.equal(isSessionOverflowed("s"), false, "a 1-call response clears the overflow");
		recordAssistantMessage("s", assistantMessage(many));
		assert.equal(isSessionOverflowed("s"), true);
		recordAssistantMessage("s", { role: "assistant", content: [] });
		assert.equal(isSessionOverflowed("s"), false, "a 0-call response clears the overflow");
		recordAssistantMessage("s", assistantMessage(many));
		assert.equal(isSessionOverflowed("s"), true);
		clearSessionOverflow("s");
		assert.equal(isSessionOverflowed("s"), false, "clearSessionOverflow clears it when called directly");
	} finally {
		clearSlot();
	}
});
