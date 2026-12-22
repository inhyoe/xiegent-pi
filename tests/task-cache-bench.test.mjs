import assert from "node:assert/strict";
import { test } from "node:test";
import { replay } from "../scripts/bench-task-cache.mjs";

test("the issue #173 fixture separates static savings and old-snapshot cache invalidation", () => {
	const base = replay("baseline", 2048);
	const skill = replay("skill", 2048);
	const runtime = replay("runtime", 2048);
	assert.equal(base.requests, 40);
	assert.equal(base.dynamicRaw, 893120);
	assert.equal(base.dynamicUncached, 44480);
	assert.equal(base.raw - skill.raw, 40 * (3108 - 1798));
	assert.equal(base.uncached - skill.uncached, 3108 - 1798);
	assert.equal(runtime.dynamicRaw, 826240);
	assert.equal(runtime.dynamicUncached, 83392);
	assert.equal(runtime.uncached - skill.uncached, 19 * 2048);
	assert.ok(runtime.weighted10 > skill.weighted10);
	assert.ok(runtime.weighted50 < skill.weighted50);
	assert.ok(replay("runtime", 64).weighted10 < replay("skill", 64).weighted10);
});

test("scripted retries and rereads are counted, never inferred from model behavior", () => {
	for (const stage of ["baseline", "skill", "runtime"]) {
		const plain = replay(stage, 64);
		const stress = replay(stage, 64, { stress: true });
		assert.deepEqual([plain.requests, plain.retries, plain.rereads], [40, 0, 0]);
		assert.deepEqual([stress.requests, stress.retries, stress.rereads], [42, 1, 1]);
		assert.ok(stress.raw > plain.raw);
		assert.equal(stress.uncached, plain.uncached + (stage === "runtime" ? 128 : 64));
	}
});

test("less input is not a win when it drops evidence, corrections, notices or current status", () => {
	for (const drop of ["user", "toolResult", "xiegent-task", "xiegent-task:status"]) {
		const filter = (messages) => messages.filter((m) => (m.customType ?? m.role) !== drop);
		assert.throws(() => replay("runtime", 64, { filter }), assert.AssertionError);
	}
});
