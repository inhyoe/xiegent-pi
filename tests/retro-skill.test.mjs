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

const goodBlocks = fencedBlocksUnder("좋은 예");
const badBlocks = fencedBlocksUnder("나쁜 예");

test("R1: the five retro item labels are in the skill", () => {
	for (const label of ["**문제**", "**왜 놓쳤나**", "**다음엔**", "**원인 위치**", "**처방·반증**"]) {
		assert.ok(skill.includes(label), `missing item label ${label}`);
	}
});

test("R1: the existing-line rule and the three not-fired reasons are documented", () => {
	assert.ok(skill.includes("rules에 새 줄을 add하지 않는다"));
	for (const reason of ["트리거가 걸리지 않았다", "문구가 이번 경우를 덮지 못했다", "읽어야 할 쪽이 읽지 않는 곳에 있었다"]) {
		assert.ok(skill.includes(reason), `missing not-fired reason ${reason}`);
	}
});

test("R1: the xiegent 수정안 owner format is documented", () => {
	assert.ok(skill.includes("xiegent 수정안:"));
});

test("R1: every good example passes checkRelease with all four needles", () => {
	assert.ok(goodBlocks.length >= 2, `expected at least two good examples, got ${goodBlocks.length}`);
	for (const block of goodBlocks) {
		const result = checkRelease({ action: "add", target: "notes/retro-x.md", text: block });
		assert.equal(result.released, true, `good example not released: ${JSON.stringify(result)}\n${block}`);
	}
});

test("R1: the bad example has no 원인 위치", () => {
	assert.ok(badBlocks.length >= 1, "expected a fenced block under 나쁜 예");
	assert.ok(badBlocks.every((block) => block.includes("원인 위치: 없음")));
});

test("R1: every good example's 처방·반증 line reports a result or 미검증", () => {
	for (const block of goodBlocks) {
		const line = block.split(/\r?\n/).find((l) => l.startsWith("처방·반증:"));
		assert.ok(line, `good example has no 처방·반증 line\n${block}`);
		assert.ok(
			line.includes("결과") || line.includes("미검증"),
			`처방·반증 line has neither 결과 nor 미검증: ${line}`,
		);
	}
});

test("lean: prescription reviews fixing/deleting first, cost line, no-prescription allowed", () => {
	assert.match(skill, /기존 규칙·검사를 고치거나 지우는 것/);
	assert.match(skill, /시간 비용: <추가 호출·거절·대기 예상>/);
	assert.match(skill, /처방: 없음\(1회, 관찰\)/);
	assert.match(skill, /코드를 고치기로 한 경우에만/);
});

test("lean: injection proposes new checks only for repeat mistakes", async () => {
	const { retroInjection } = await import("../extensions/xiegent-memory/retro/retro.ts");
	const text = retroInjection();
	assert.match(text, /Only when the same mistake has happened twice or more and .*checked by machine[^\n]*proposal to turn it into a check \(hook, CI, gate\)/);
	assert.match(text, /Review editing or removing an existing rule before adding a new check/);
});
