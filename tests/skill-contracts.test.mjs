// Skill contracts (spec D21, 3.2 `contract`): a skill whose text differs between xiegent-pi and xiegent-agy is
// listed `independent` in parity/manifest.json, and parity/skill-contracts.json lists the headings (the
// purpose and the steps) that both texts keep. This file is `same` in both repositories: it checks the skills
// of the repository it runs in, against the one contract file.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(repo, ...rel.split("/")), "utf8"));
const contracts = readJson("parity/skill-contracts.json");
const manifest = readJson("parity/manifest.json");

/** A heading line is the contract heading itself, or the contract heading followed by a space and more words (a suffix such as "(agy)"). */
function headingMatches(line, heading) {
	return line === heading || line.startsWith(`${heading} `);
}

/** The first contract heading that is not in the text, searched in order outside code fences; undefined when all are there. */
function firstMissingHeading(text, headings) {
	const lines = text.split(/\r?\n/);
	let at = 0;
	let fenced = false;
	for (const line of lines) {
		if (line.startsWith("```")) {
			fenced = !fenced;
			continue;
		}
		if (!fenced && at < headings.length && headingMatches(line, headings[at])) at++;
	}
	return at < headings.length ? headings[at] : undefined;
}

const skillText = (name) => fs.readFileSync(path.join(repo, "skills", name, "SKILL.md"), "utf8");
const frontmatterName = (text) => /^---\r?\n(?:[\s\S]*?\r?\n)?name:\s*"?([^"\r\n]+)"?\s*\r?\n/.exec(text)?.[1];

test("the contract file has the documented shape", () => {
	assert.deepEqual(Object.keys(contracts).sort(), ["skills", "version"]);
	assert.equal(contracts.version, 1);
	assert.ok(Object.keys(contracts.skills).length >= 7, "the D21 skills");
	for (const [name, c] of Object.entries(contracts.skills)) {
		assert.match(name, /^[a-z0-9][a-z0-9-]*$/, name);
		assert.deepEqual(Object.keys(c), ["headings"], `${name}: only headings`);
		assert.ok(Array.isArray(c.headings) && c.headings.length > 0, `${name}: headings`);
		for (const h of c.headings) assert.match(h, /^#{1,4} \S/, `${name}: "${h}" is a heading line`);
		for (const h of c.headings) assert.ok(!h.includes("\n") && h === h.trimEnd(), `${name}: "${h}" is one trimmed line`);
		assert.equal(new Set(c.headings).size, c.headings.length, `${name}: no heading twice`);
	}
});

test("every skill with a contract is `independent` in the manifest, and every `independent` skill has a contract", () => {
	const listed = manifest.entries.filter((e) => e.kind === "independent" && e.id.startsWith("skill-")).map((e) => e.id.slice("skill-".length));
	assert.deepEqual(listed.sort(), Object.keys(contracts.skills).sort());
	for (const e of manifest.entries.filter((x) => x.kind === "independent" && x.id.startsWith("skill-"))) {
		assert.equal(e.pi, `skills/${e.id.slice("skill-".length)}`, `${e.id} points at its skill folder in pi`);
		assert.equal(e.agy, e.pi, `${e.id} points at its skill folder in agy`);
	}
});

test("each contract skill exists in this repository under its own name and keeps its headings in order", () => {
	for (const [name, c] of Object.entries(contracts.skills)) {
		const text = skillText(name);
		assert.equal(frontmatterName(text), name, `${name}: the frontmatter name is the folder name`);
		assert.equal(firstMissingHeading(text, c.headings), undefined, `${name}: contract headings`);
	}
});

test("a skill text that loses or reorders a contract heading is caught (each real skill, each heading)", () => {
	for (const [name, c] of Object.entries(contracts.skills)) {
		const text = skillText(name);
		const lines = text.split(/\r?\n/);
		for (const heading of c.headings) {
			const at = lines.findIndex((l) => headingMatches(l, heading));
			assert.ok(at >= 0, `${name}: "${heading}" is in the text`);
			const without = [...lines.slice(0, at), ...lines.slice(at + 1)].join("\n");
			const missing = firstMissingHeading(without, c.headings);
			assert.ok(missing !== undefined, `${name}: removing "${heading}" must be noticed`);
		}
		if (c.headings.length >= 2) {
			const swapped = [...c.headings];
			[swapped[0], swapped[1]] = [swapped[1], swapped[0]];
			assert.notEqual(firstMissingHeading(text, swapped), undefined, `${name}: two headings in the other order`);
		}
	}
});

test("heading matching: whole lines or a word suffix, never a longer word, never inside a code fence, CRLF is fine", () => {
	assert.equal(firstMissingHeading("# Retro\n## A\n", ["# Retro", "## A"]), undefined);
	assert.equal(firstMissingHeading("# Retrospective\n", ["# Retro"]), "# Retro", "a longer word is another heading");
	assert.equal(firstMissingHeading("## 저장하기 전에 기존 줄부터 찾는다\n", ["## 저장"]), "## 저장");
	assert.equal(firstMissingHeading("## 저장 (agy)\n", ["## 저장"]), undefined, "a suffix after a space is the same heading");
	assert.equal(firstMissingHeading("## 2. pi 설치 확인\n## 2. 준비물 확인\n", ["## 2.", "## 2."]), undefined, "a numbered step by its number");
	assert.equal(firstMissingHeading("## 2.5 other\n", ["## 2."]), "## 2.", "2.5 is not step 2");
	assert.equal(firstMissingHeading("# A\n## B\n", ["## B", "# A"]), "# A", "order matters");
	assert.equal(firstMissingHeading("```\n# Retro\n```\n", ["# Retro"]), "# Retro", "a heading in a code fence is not a heading");
	assert.equal(firstMissingHeading("```md\n# Retro\n```\n# Retro\n", ["# Retro"]), undefined, "the real one after the fence counts");
	assert.equal(firstMissingHeading("# Retro\r\n## A\r\n", ["# Retro", "## A"]), undefined, "CRLF text");
	assert.equal(firstMissingHeading("  # Retro\n", ["# Retro"]), "# Retro", "an indented heading is not one");
	assert.equal(firstMissingHeading("", ["# Retro"]), "# Retro");
	assert.equal(firstMissingHeading("anything\n", []), undefined, "no headings, nothing missing");
});

test("frontmatterName reads a plain or quoted name and nothing from the body", () => {
	assert.equal(frontmatterName("---\nname: retro\ndescription: x\n---\n# Retro\n"), "retro");
	assert.equal(frontmatterName('---\nname: "guard-runtime-input-review"\n---\n'), "guard-runtime-input-review");
	assert.equal(frontmatterName("---\r\nname: dev-team\r\n---\r\n"), "dev-team");
	assert.equal(frontmatterName("# no frontmatter\nname: retro\n"), undefined);
});
