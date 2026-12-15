import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("WCAG large-text guidance and the designer's specification agree on points and CSS pixels", () => {
	const skill = read("skills/accessibility/SKILL.md");
	const designer = read("extensions/xiegent-task/agents/designer.md");
	for (const text of [skill, designer]) {
		assert.match(text, /18pt.{0,28}24 CSS px/);
		assert.match(text, /14pt.{0,38}18⅔ CSS px/);
		assert.match(text, /CJK/);
		assert.doesNotMatch(text, /(?:18|14)px\b/);
		assert.match(text, /4\.5:1/);
	}
	assert.match(skill, /20 CSS px and 3\.5:1 (?:fails|does not pass)/);
	assert.match(skill, /Normal text[^\n]+\| 4\.5:1 \| 7:1 \|/);
	assert.match(skill, /Large text[^\n]+\| 3:1 \| 4\.5:1 \|/);
	assert.doesNotMatch(skill, /\.\.\/web-quality-audit\/SKILL\.md/);
});

const impeccable = "skills/ui-design/impeccable";
test("Impeccable instructions give a portable POSIX launcher invocation", () => {
	const skill = read(path.join(impeccable, "SKILL.md"));
	assert.match(skill, /sh "[^"]+\/scripts\/impeccable" context/);
	assert.match(skill, /impeccable\.cmd/);
	const refs = path.join(root, impeccable, "reference");
	for (const ent of fs.readdirSync(refs, { recursive: true, withFileTypes: true })) {
		if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
		const text = fs.readFileSync(path.join(ent.parentPath, ent.name), "utf8");
		assert.doesNotMatch(text, /(?<!\bsh )"<skill-base-dir>\/scripts\/impeccable"/, ent.name);
	}
});

test("invoke the actual shell wrapper from a mode-0644 copy, passing paths with spaces only to a fake engine", {
	skip: process.platform === "win32" ? "Windows uses the .cmd launcher without sh" : false,
}, (t) => {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "xiegent impeccable "));
	t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
	const install = path.join(temp, "skill files");
	const scripts = path.join(install, "scripts");
	fs.mkdirSync(scripts, { recursive: true });
	const launcher = path.join(scripts, "impeccable");
	fs.copyFileSync(path.join(root, impeccable, "scripts/impeccable"), launcher);
	fs.chmodSync(launcher, 0o644);
	const engine = path.join(temp, "fake engine");
	fs.writeFileSync(engine, '#!/bin/sh\nprintf "%s\\n" "$IMPECCABLE_SKILL_DIR" "$@"\n', { mode: 0o700 });
	const output = execFileSync("sh", [launcher, "context", "--target", "a folder/app.html"], {
		cwd: temp, encoding: "utf8", timeout: 2_000,
		env: {
			PATH: "/usr/bin:/bin",
			HOME: temp,
			IMPECCABLE_BIN: engine,
			// A broken override must not fall through to the downloader.
			IMPECCABLE_LAUNCHER_PROBE: "1",
		},
	});
	assert.deepEqual(output.trimEnd().split("\n"), [fs.realpathSync(install), "context", "--target", "a folder/app.html"]);
});
