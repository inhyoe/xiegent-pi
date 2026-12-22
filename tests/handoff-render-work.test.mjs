import assert from "node:assert/strict";
import { test } from "node:test";
import { buildStructuredSummary, SUMMARY_MAX_BYTES, SUMMARY_MAX_CP } from "../extensions/xiegent-ux/handoff/handoff.ts";

function input(count, text) {
	let reads = 0;
	const prompts = Array.from({ length: count }, (_, i) => ({
		id: `p-${i}`,
		source: i % 2 === 0 ? "interactive" : "telegram",
		get text() { reads++; return `prompt-${i} ${text}`; },
	}));
	return { prompts, reads: () => reads };
}

/** The prompts as the latest compaction carries them. */
const carried = (prompts) => [{ type: "compaction", id: "c1", details: { v: 1, prompts, decisions: [] } }];

test("handoff sizing uses at most three accesses per prompt, including final overflow", () => {
	const { prompts, reads } = input(256, "ordinary notes for a long project. ".repeat(43));
	const result = buildStructuredSummary({ branchEntries: carried(prompts) });
	assert.equal(result.overflow, true);
	assert.equal(result.incomplete, true);
	assert.equal(result.summary, undefined);
	assert.equal(result.details.prompts.length, 256, "overflow does not discard saved prompts");
	assert.ok(reads() <= 3 * prompts.length, `observed ${reads()} accesses`);
});

test("handoff preserves complete prompt details and shrinks oldest display lines first", () => {
	const { prompts, reads } = input(120, "한국어🙂 동작 묘사 ".repeat(56));
	const result = buildStructuredSummary({ branchEntries: carried(prompts) });
	assert.equal(result.overflow, false);
	assert.equal(result.incomplete, true);
	assert.equal(result.details.prompts.length, 120);
	assert.ok(Buffer.byteLength(result.summary) <= SUMMARY_MAX_BYTES);
	assert.ok([...result.summary].length <= SUMMARY_MAX_CP);
	for (let i = 0; i < prompts.length; i++) assert.match(result.summary, new RegExp(`prompt-${i} `));
	const oldest = result.summary.split("\n").find((line) => line.includes("prompt-0 "));
	const newest = result.summary.split("\n").find((line) => line.includes("prompt-119 "));
	assert.ok(oldest.length < newest.length);
	assert.ok(reads() <= 3 * prompts.length, `observed ${reads()} accesses`);
});
