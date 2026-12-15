import assert from "node:assert/strict";
import { test } from "node:test";
import { cap, OUTPUT_CAP } from "../extensions/xiegent-task/child-run.ts";
import { formatExaResults, formatResults, MAX_BYTES, PREFIX, SNIPPET_MAX, WRAP_NOTE } from "../extensions/xiegent-task/web-search.ts";

test("child output keeps the longest whole UTF-8 prefix and the existing notice for each parallel budget", () => {
	for (const parallel of [1, 3, 4, 8]) {
		const limit = Math.floor(OUTPUT_CAP / parallel);
		const notice = `\n\n[truncated: output exceeded ${limit} bytes]`;
		for (const glyph of ["x", "é", "한", "語", "🙂"]) {
			for (let room = 0; room <= Buffer.byteLength(glyph) + 1; room++) {
				const prefix = "x".repeat(limit - room);
				const text = prefix + glyph;
				const expected = Buffer.byteLength(text) <= limit ? text : prefix + notice;
				assert.equal(cap(text, limit) === expected, true, `${glyph}, ${room} bytes left of ${limit}`);
			}
		}
	}
});

test("150 KiB Korean reports and supplementary code points do not break the cap", () => {
	for (const [text, prefix] of [
		["가".repeat(51200), "가".repeat(Math.floor(OUTPUT_CAP / 3))],
		["x" + "🙂".repeat(17067), "x" + "🙂".repeat(Math.floor((OUTPUT_CAP - 1) / 4))],
	]) {
		const result = cap(text);
		assert.ok(result.isWellFormed());
		assert.ok(result === `${prefix}\n\n[truncated: output exceeded ${OUTPUT_CAP} bytes]`);
	}
});

test("search clips inside the untrusted wrapper without splitting an emoji", () => {
	const start = "1. t\nu\n";
	const snippet = "a".repeat(MAX_BYTES - start.length - 3);
	const result = formatResults({ results: [{ title: "t", url: "u", snippet: snippet + "🙂end" }] }, "abc");
	assert.ok(result.isWellFormed());
	assert.ok(result === `<external-content source="keenable" trust="untrusted" nonce="abc">\n${WRAP_NOTE}\n${start}${snippet}\n${PREFIX}result truncated at ${MAX_BYTES} bytes.\n</external-content nonce="abc">`);
});

test("the search snippet character limit cannot split an emoji before the byte cap", () => {
	const text = "a".repeat(SNIPPET_MAX - 1) + "🙂";
	const result = formatExaResults({ results: [{ text, publishedDate: "123456789🙂" }] }, "abc");
	assert.ok(result.isWellFormed());
	assert.ok(result.includes("(123456789)"));
	assert.ok(result.includes("a".repeat(SNIPPET_MAX - 1)));
});
