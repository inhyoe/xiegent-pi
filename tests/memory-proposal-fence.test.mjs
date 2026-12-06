// Fence handling in parseProposals / parseTidyProposals: ``` inside a proposal's text must not cut the array.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseProposals } from "../extensions/xiegent-memory/reflect-run.ts";
import { parseTidyProposals } from "../extensions/xiegent-memory/tidy-run.ts";

const FENCED_TEXT = "run:\n```bash\nnpm test\n```\ndone";
const reflectItem = { scope: "global", action: "add", target: "rules:all", text: FENCED_TEXT };
const tidyItem = { ...reflectItem, reason: "r" };

const cases = [
	["reflect", parseProposals, reflectItem, "reflection"],
	["tidy", parseTidyProposals, tidyItem, "tidy"],
];

for (const [name, parse, item, prefix] of cases) {
	test(`${name}: bare array whose text contains a fence parses`, () => {
		const out = parse(JSON.stringify([item]));
		assert.equal(out[0].text, FENCED_TEXT);
	});

	test(`${name}: json-fenced array whose text contains a fence parses`, () => {
		const out = parse("```json\n" + JSON.stringify([item], null, 2) + "\n```");
		assert.equal(out[0].text, FENCED_TEXT);
	});

	test(`${name}: prose before a json fence parses`, () => {
		const out = parse("Here you go:\n```json\n" + JSON.stringify([{ ...item, text: "plain" }]) + "\n```\n");
		assert.equal(out.length, 1);
	});

	test(`${name}: "[not json" is invalid JSON`, () => {
		assert.throws(() => parse("[not json"), new RegExp(`^Error: ${prefix}: invalid JSON:`));
	});

	test(`${name}: non-array JSON is rejected as not an array`, () => {
		assert.throws(() => parse('{"scope":"global"}'), new RegExp(`${prefix}: expected a JSON array`));
	});
}

test("reflect: trailing text after the array stays invalid JSON", () => {
	assert.throws(() => parseProposals("[] trailing"), /reflection: invalid JSON:/);
});

test("tidy: trailing text after the array is recovered by the bracket slice", () => {
	assert.deepEqual(parseTidyProposals("[] trailing"), []);
});

test("tidy: object with an array inside is not an array", () => {
	assert.throws(() => parseTidyProposals('{"proposals":[]}'), /tidy: expected a JSON array/);
});

test("tidy: bracket slice uses the first fence body, not a later block", () => {
	assert.deepEqual(parseTidyProposals("```json\n[] trailing\n```\n```text\n[example]\n```"), []);
});

for (const [name, parse] of cases) {
	test(`${name}: inline triple backticks in prose before the fence do not break parsing`, () => {
		assert.deepEqual(parse("Use ``` for code.\n```json\n[]\n```"), []);
	});
}
