// Format regression for skills/retro/SKILL.md (R1 in
// docs/specs/2026-11-11-retro-backprop-design.md). The retro the agent writes is
// a behavior, so the skill document format is what this test pins.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkRelease } from "../extensions/xiegent-memory/retro/retro.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillPath = path.join(here, "..", "skills", "retro", "SKILL.md");
const skill = fs.readFileSync(skillPath, "utf8");

/** Splits the document into `## heading` sections with their fenced blocks. */
function fencedBlocksUnder(prefix) {
	const blocks = [];
	let inSection = false;
	let fence = null;
	let buf = [];
	for (const line of skill.split(/\r?\n/)) {
		if (line.startsWith("## ")) {
			inSection = line.slice(3).trim().startsWith(prefix);
			continue;
		}
		if (!inSection) continue;
		if (fence) {
			if (line.trim() === fence) {
				blocks.push(buf.join("\n"));
				fence = null;
				buf = [];
			} else {
				buf.push(line);
			}
			continue;
		}
		const open = line.match(/^\s*(```+|~~~+)/);
		if (open) {
			fence = open[1];
			buf = [];
		}
	}
	return blocks;
}

const goodBlocks = fencedBlocksUnder("Good example");
const badBlocks = fencedBlocksUnder("Bad example");

test("R1: the five retro item labels are in the skill", () => {
	for (const label of ["**Problem**", "**Why missed**", "**Next**", "**Owner**", "**Prescription & falsification**"]) {
		assert.ok(skill.includes(label), `missing item label ${label}`);
	}
});

test("R1: the existing-line rule and the three not-fired reasons are documented", () => {
	assert.ok(skill.includes("do not add one"));
	for (const reason of ["the trigger did not fire", "the wording missed this case", "the responsible agent did not read it"]) {
		assert.ok(skill.includes(reason), `missing not-fired reason ${reason}`);
	}
});

test("R1: the xiegent 수정안 owner format is documented", () => {
	assert.ok(skill.includes("Xiegent follow-up:"));
});

test("R1: every good example passes checkRelease with all four needles", () => {
	assert.ok(goodBlocks.length >= 2, `expected at least two good examples, got ${goodBlocks.length}`);
	for (const block of goodBlocks) {
		const result = checkRelease({ action: "add", target: "notes/retro-x.md", text: block });
		assert.equal(result.released, true, `good example not released: ${JSON.stringify(result)}\n${block}`);
	}
});

test("R1: the bad example has no 원인 위치", () => {
	assert.ok(badBlocks.length >= 1, "expected a fenced block under Bad example");
	assert.ok(badBlocks.every((block) => block.includes("Owner: none")));
});

test("R1: every good example's 처방·반증 line reports a result or NOT RUN", () => {
	for (const block of goodBlocks) {
		const line = block.split(/\r?\n/).find((l) => l.startsWith("Prescription & falsification:"));
		assert.ok(line, `good example has no 처방·반증 line\n${block}`);
		assert.ok(
			line.includes("result") || line.includes("NOT RUN"),
			`처방·반증 line has neither result nor NOT RUN: ${line}`,
		);
	}
});

test("lean: prescription reviews fixing/deleting first, cost line, no-prescription allowed", () => {
	assert.match(skill, /editing or removing an existing rule or check/);
	assert.match(skill, /Time cost: <added calls, rejections or waiting>/);
	assert.match(skill, /Prescription: none \(first occurrence; observe\)/);
	assert.match(skill, /Only if changing code/);
});

test("lean: injection proposes new checks only for repeat mistakes", async () => {
	const { retroInjection } = await import("../extensions/xiegent-memory/retro/retro.ts");
	const text = retroInjection();
	assert.match(text, /Only when the same mistake has happened twice or more and .*checked by machine[^\n]*proposal to turn it into a check \(hook, CI, gate\)/);
	assert.match(text, /Review editing or removing an existing rule before adding a new check/);
});
