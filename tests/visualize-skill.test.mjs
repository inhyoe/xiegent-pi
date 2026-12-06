// R1 (docs/specs/2026-11-16-lightweight-path-design.md): one-off pages are
// built by the lead, not delegated to the frontend role.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_PATH = path.join(HERE, "..", "skills", "visualize", "SKILL.md");
const FRONTEND_PATH = path.join(HERE, "..", "extensions", "xiegent-task", "agents", "frontend.md");

test("Scenario 1-1: visualize SKILL.md has no frontend delegation and the lead runs steps 1 to 5", () => {
	const skill = fs.readFileSync(SKILL_PATH, "utf8");
	assert.ok(!skill.toLowerCase().includes("frontend"), "SKILL.md must not mention frontend");
	assert.ok(skill.includes("Run steps 1 to 5 yourself"), "SKILL.md must tell the lead to run steps 1 to 5 itself");
});

test("Scenario 1-2: frontend.md has no one-off visual pages role or <visual_page> block", () => {
	const frontend = fs.readFileSync(FRONTEND_PATH, "utf8");
	assert.ok(!frontend.includes("one-off visual pages"), "frontend.md must not claim one-off visual pages");
	assert.ok(!frontend.includes("<visual_page>"), "frontend.md must not carry the <visual_page> block");
});
