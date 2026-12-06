// The Done/Verified format check accepts decorated labels
// (docs/specs/2026-11-12-child-prompt-scope-design.md R4.1~R4.3).
// The pattern is read from the real role files, so this test follows whatever they say.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { matchesFormat } from "../extensions/xiegent-task/child-guards.ts";

const agentsDir = fileURLToPath(new URL("../extensions/xiegent-task/agents/", import.meta.url));
// The final-format line of each of the other five roles at a2e5887, the commit the design measured against. Pinned
// here because the public repository's history starts later and has no such commit.
const BASE_LINES = {
	reviewer: String.raw`final-format: ^(PASS|FAIL)[ \t]*(\r?\n|$)`,
	explore: String.raw`final-format: ^<answer>[\s\S]*?</answer>\s*<files>`,
	librarian: String.raw`final-format: ^<answer>[\s\S]*?</answer>\s*<evidence>`,
	qa: String.raw`final-format: ^QA: (PASS|FAIL|BLOCKED|PARTIAL)[ \t]*(\r?\n|$)`,
	designer: String.raw`final-format: \S+\.md\b`,
};

/** The frontmatter line of `key` in a role file's raw text, as it is written (trimmed). */
function frontmatterLine(raw, key) {
	const m = raw.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---\n?/);
	assert.ok(m, "frontmatter block");
	return m[1].split("\n").find((l) => l.slice(0, l.indexOf(":")).trim() === key);
}
/** The frontmatter value of `key`, stripped of the one optional quote on each side (parseAgentFile's rule). */
function frontmatter(raw, key) {
	const line = frontmatterLine(raw, key);
	return line?.slice(line.indexOf(":") + 1).trim().replace(/^["']|["']$/g, "");
}
const roleRaw = (role) => fs.readFileSync(path.join(agentsDir, `${role}.md`), "utf8");

// ---------------------------------------------------------------- R4.1

const MUST_MATCH = [
	"## Done\n- a\n\n## Verified\n- b\n\n## Open\n- c",
	"**Done**\n- a\n**Verified** (각 1회)\n- b",
	"완료했습니다.\n\n- **Done**: a\n- **Verified**:\n  - b\n- **Open**: c",
	"Done: a\nVerified: b\nOpen: c",
	"BLOCKED: which branch?",
	"**BLOCKED** - which branch?",
];

test("R4.1: decorated Done/Verified reports pass for backend, frontend and devops", () => {
	// Catches: the format going back to requiring a colon right after the label.
	for (const role of ["backend", "frontend", "devops"]) {
		const pattern = frontmatter(roleRaw(role), "final-format");
		assert.ok(pattern, `${role} has a final-format`);
		for (const text of MUST_MATCH) assert.ok(matchesFormat(pattern, text), `${role} accepts ${JSON.stringify(text)}`);
	}
});

test("R4.1: backend, frontend and devops carry the same final-format value", () => {
	// Catches: one of the three being left on the old pattern.
	const values = ["backend", "frontend", "devops"].map((role) => frontmatter(roleRaw(role), "final-format"));
	assert.equal(new Set(values).size, 1, `one value: ${JSON.stringify(values)}`);
});

// ---------------------------------------------------------------- R4.2

const MUST_NOT_MATCH = [
	"## Done\n- a",
	"## Verified\n- b\n## Done\n- a",
	"- **완료**: a\n- **검증**: b",
	"Undone work\nVerified: b",
	"I am Done with it\nVerified: b",
	"Donevan: a\nVerified: b",
	"Done: a\nUnverified: b",
	"",
];

test("R4.2: reports without an English Done then Verified are rejected", () => {
	// Catches: \b dropped (Donevan) or the labels loosened to any word.
	for (const role of ["backend", "frontend", "devops"]) {
		const pattern = frontmatter(roleRaw(role), "final-format");
		assert.ok(pattern, `${role} has a final-format`);
		for (const text of MUST_NOT_MATCH) assert.ok(!matchesFormat(pattern, text), `${role} rejects ${JSON.stringify(text)}`);
	}
});

// ---------------------------------------------------------------- R4.3

test("R4.3: the other five roles keep the final-format they had at the base commit", () => {
	// Catches: R4 being applied to roles it does not own.
	for (const [role, oldLine] of Object.entries(BASE_LINES)) {
		assert.equal(frontmatterLine(roleRaw(role), "final-format"), oldLine, `${role} final-format line is unchanged`);
	}
});
