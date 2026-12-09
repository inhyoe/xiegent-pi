// Proposal target normalization in parseProposals / parseTidyProposals:
// collapse repeated leading `notes/` prefixes before target validation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseProposals } from "../extensions/xiegent-memory/reflect-run.ts";
import { parseTidyProposals } from "../extensions/xiegent-memory/tidy-run.ts";

const reflectBase = { scope: "project", action: "add", text: "Note title\nbody" };
const tidyBase = { scope: "project", action: "add", text: "Note title\nbody", reason: "merged note" };

const parsers = [
	["reflect", parseProposals, reflectBase],
	["tidy", parseTidyProposals, tidyBase],
];

for (const [name, parse, base] of parsers) {
	test(`${name}: collapses duplicate leading notes/ prefixes to notes/<name>.md`, () => {
		const out = parse(
			JSON.stringify([
				{ ...base, target: "notes/notes/a.md" },
				{ ...base, target: "notes/notes/notes/a.md" },
				{ ...base, target: "notes/notes/notes.md" },
			]),
		);
		assert.deepEqual(
			out.map((p) => p.target),
			["notes/a.md", "notes/a.md", "notes/notes.md"],
		);
	});

	test(`${name}: keeps notes/notes.md unchanged`, () => {
		const out = parse(JSON.stringify([{ ...base, target: "notes/notes.md" }]));
		assert.equal(out[0].target, "notes/notes.md");
	});

	test(`${name}: still rejects invalid targets with bad target`, () => {
		const badTargets = [
			"notes/../x.md",
			"notes/notes/../x.md",
			"notes/notes/sub/a.md",
			"notes/notes/",
			"notes/notes/.md",
			"rules:bogus",
			"",
		];
		for (const target of badTargets) {
			assert.throws(
				() => parse(JSON.stringify([{ ...base, target }])),
				/bad target/,
				`${name} must reject ${JSON.stringify(target)}`,
			);
		}
	});
}

test("tidy: archive accepts notes/notes/ target normalized to notes/ and remove still rejects it", () => {
	const archived = parseTidyProposals(
		JSON.stringify([{ scope: "project", target: "notes/notes/old.md", action: "archive", reason: "stale" }]),
	);
	assert.equal(archived[0].target, "notes/old.md");

	assert.throws(
		() =>
			parseTidyProposals(
				JSON.stringify([{ scope: "project", target: "notes/notes/old.md", action: "remove", old: "x", reason: "stale" }]),
			),
		/not removed/,
	);
});
