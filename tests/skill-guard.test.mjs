// Skill-order guard (extensions/xiegent-task/pre-guards.ts): a skill folder is written in order, SKILL.md after
// research.md and usage.md, demo.html after SKILL.md. The filesystem check is injected, so nothing touches disk.
import assert from "node:assert/strict";
import { test } from "node:test";
import { skillGuardViolations } from "../extensions/xiegent-task/pre-guards.ts";

/** Fake filesystem: exists() reports a path as present only when it is in `present`. */
const existsIn = (present) => (p) => present.includes(p);

test("SKILL.md without research.md in the folder is refused", () => {
	const reason = skillGuardViolations("write", "skills/demo/SKILL.md", { exists: existsIn(["skills/demo/SKILL.md"]) });
	assert.match(reason, /research\.md/);
});

test("SKILL.md with research.md but no usage.md is refused", () => {
	const reason = skillGuardViolations("write", "skills/demo/SKILL.md", { exists: existsIn(["skills/demo/research.md"]) });
	assert.match(reason, /usage\.md/);
});

test("SKILL.md with research.md and usage.md passes", () => {
	const exists = existsIn(["skills/demo/research.md", "skills/demo/usage.md"]);
	assert.equal(skillGuardViolations("write", "skills/demo/SKILL.md", { exists }), undefined);
	assert.equal(skillGuardViolations("edit", "skills/demo/SKILL.md", { exists }), undefined);
});

test("demo.html without SKILL.md is refused", () => {
	const reason = skillGuardViolations("write", "skills/demo/demo.html", { exists: existsIn([]) });
	assert.match(reason, /SKILL\.md/);
});

test("demo.html with SKILL.md passes", () => {
	const exists = existsIn(["skills/demo/SKILL.md"]);
	assert.equal(skillGuardViolations("write", "skills/demo/demo.html", { exists }), undefined);
});

test("usage.md without research.md in the folder is refused", () => {
	const reason = skillGuardViolations("write", "skills/demo/usage.md", { exists: existsIn([]) });
	assert.match(reason, /research\.md/);
});

test("usage.md with research.md passes", () => {
	const exists = existsIn(["skills/demo/research.md"]);
	assert.equal(skillGuardViolations("write", "skills/demo/usage.md", { exists }), undefined);
	assert.equal(skillGuardViolations("edit", "skills/demo/usage.md", { exists }), undefined);
});

test("paths outside a skills/ folder are not guarded", () => {
	const exists = existsIn([]);
	assert.equal(skillGuardViolations("write", "notes/skills-notes/SKILL.md", { exists }), undefined);
	assert.equal(skillGuardViolations("write", "src/app.ts", { exists }), undefined);
	assert.equal(skillGuardViolations("read", "skills/demo/SKILL.md", { exists }), undefined);
});
