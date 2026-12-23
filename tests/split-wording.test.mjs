import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const AGENTS_DIR = fileURLToPath(new URL("../extensions/xiegent-task/agents/", import.meta.url));

/** The body after the frontmatter and any leading HTML comment lines. */
function bodyOf(name) {
	const text = fs.readFileSync(path.join(AGENTS_DIR, name), "utf8");
	const afterFrontmatter = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
	return afterFrontmatter.replace(/^(?:\s*<!--[\s\S]*?-->\s*)+/, "").trimStart();
}

test("R5-S2: no built-in role body starts with 'You are'; explore and librarian start read-only", () => {
	const files = fs.readdirSync(AGENTS_DIR).filter((f) => f.endsWith(".md")).sort();
	assert.equal(files.length, 11, `the 11 built-in roles: ${files.join(", ")}`);
	for (const file of files) {
		const body = bodyOf(file);
		assert.ok(!body.startsWith("You are"), `${file} body must not start with a persona sentence: ${body.slice(0, 60)}`);
	}
	assert.ok(bodyOf("explore.md").startsWith("This run is read-only."), bodyOf("explore.md").slice(0, 60));
	assert.ok(bodyOf("librarian.md").startsWith("This run is read-only."), bodyOf("librarian.md").slice(0, 60));
	assert.ok(bodyOf("reviewer.md").startsWith("Judge the work independently of its author."), bodyOf("reviewer.md").slice(0, 60));
});
