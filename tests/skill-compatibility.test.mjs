import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { OPTIONAL_ITEMS, OPTIONAL_SKILL_IDS } from "../extensions/setup-flow/optional.ts";
import { briefGuardViolations } from "../extensions/xiegent-task/pre-guards.ts";
import { findNetworkRefs } from "../extensions/xiegent-ux/visual/page.ts";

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

test("Impeccable setup asks before a download and never lets a repository's config rewrite hook files", {
	skip: process.platform === "win32" ? "Windows uses the .cmd launcher without sh" : false,
}, (t) => {
	const skill = read(path.join(impeccable, "SKILL.md"));
	// The engine repairs other tools' hook manifests during `context` when a config file, even a committed one, says so.
	const calls = [...skill.matchAll(/([A-Z_]+=1)? ?sh "[^"]+\/scripts\/impeccable" (context|engine-probe)/g)].map((m) => `${m[1]} ${m[2]}`);
	assert.deepEqual(calls, ["IMPECCABLE_LAUNCHER_PROBE=1 engine-probe", "IMPECCABLE_HOOK_DISABLED=1 context"]);

	const home = fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-impeccable-probe-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const probe = spawnSync("sh", [path.join(root, impeccable, "scripts/impeccable"), "engine-probe"], {
		cwd: home, encoding: "utf8", timeout: 5_000,
		env: { PATH: "/usr/bin:/bin", HOME: home, IMPECCABLE_LAUNCHER_PROBE: "1", IMPECCABLE_DOWNLOAD_BASE: "http://127.0.0.1:9" },
	});
	assert.equal(probe.status, 127, probe.stderr);
	assert.deepEqual(fs.readdirSync(home), [], "the probe downloads and writes nothing");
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
	// `cd -- … && pwd` keeps the name it was given (macOS: /var, not /private/var), so compare the folder, not its spelling.
	const [skillDir, ...args] = output.trimEnd().split("\n");
	assert.equal(fs.realpathSync(skillDir), fs.realpathSync(install));
	assert.deepEqual(args, ["context", "--target", "a folder/app.html"]);
});

test("architecture report scaffold satisfies the actual visual tool's no-network contract", () => {
	const folder = "skills/improve-codebase-architecture";
	const skill = read(path.join(folder, "SKILL.md"));
	const layout = read(path.join(folder, "HTML-REPORT.md"));
	const html = /\x60\x60\x60html\r?\n([\s\S]+?)\r?\n\x60\x60\x60/.exec(layout)?.[1];
	assert.ok(html);
	assert.deepEqual(findNetworkRefs(html), []);
	assert.match(skill, /html_preview/);
	assert.match(skill, /show_html_page/);
	assert.doesNotMatch(skill, /call the Skill tool|"grilling"/i);
	for (const sibling of ["codebase-design", "domain-modeling", "delegation-brief", "visualize"]) {
		assert.ok(skill.includes("../" + sibling + "/SKILL.md"), sibling);
		assert.ok(fs.existsSync(path.join(root, "skills", sibling, "SKILL.md")), sibling);
	}
});

test("doubt-driven example is a complete direct-review task brief", () => {
	const body = read("skills/doubt-driven-development/SKILL.md");
	const prompt = /\x60\x60\x60text\r?\n([\s\S]+?)\r?\n\x60\x60\x60/.exec(body)?.[1];
	assert.ok(prompt);
	const item = { description: "Review one rounding decision", subagent_type: "reviewer", prompt };
	assert.deepEqual(briefGuardViolations([item]), []);
});

test("optional skill descriptions do not advertise nonexistent tools or silent installation", () => {
	const optional = OPTIONAL_ITEMS.find((item) => item.id === "ui-design/better-interface");
	assert.match(optional.description, /미포함/);
	const better = read("skills/ui-design/better-interface/SKILL.md");
	assert.match(better, /Not reviewed/);
	assert.match(better, /Do not install/i);
	assert.match(read("skills/ui-design/better-interface/review-format.md"), /Incomplete/);

	const security = read("skills/security-review/SKILL.md");
	assert.doesNotMatch(security, /spawn_sub_agent|oh-my-codex:|mcp__x__ask_codex|ToolSearch\(|^\/(?:swarm|ralph|team)\b/m);
	assert.match(security, /static review/i);
	assert.match(security, /read-only/i);
	assert.doesNotMatch(read("skills/source-driven-development/SKILL.md"), /\x60security-and-hardening\x60/);

	const browse = read("skills/caveman-explore/SKILL.md");
	assert.doesNotMatch(browse, /^(?:tools|model):/m);
	assert.match(browse, /\x60find\x60/);
});

test("installation docs count only manifest skills and distinguish the optional ones", () => {
	const { pi: { skills } } = JSON.parse(read("package.json"));
	const optional = OPTIONAL_SKILL_IDS.map((name) => path.normalize("skills/" + name + "/SKILL.md"));
	const listed = skills.map((file) => path.normalize(file));
	const tracked = fs.readdirSync(path.join(root, "skills"), { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name === "SKILL.md")
		.map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
	const manuallyInvoked = listed.filter((file) => /^disable-model-invocation:\s*true\s*$/m.test(read(file)));
	assert.deepEqual([...new Set([...listed, ...optional])].sort(), tracked.sort());
	assert.equal(listed.length + optional.length, tracked.length);
	assert.deepEqual(manuallyInvoked.map((file) => path.basename(path.dirname(file))).sort(), [
		"accessibility", "caveman-explore", "clarify", "codebase-design", "delegation-brief", "dev-team", "diagnosing-bugs",
		"domain-modeling", "doubt-driven-development", "focus-lens", "guard-runtime-input-review", "promote", "prototype",
		"retro", "source-driven-development", "tdd", "verify-and-stop", "visualize", "wayfinder",
	]);
	assert.equal(listed.length - manuallyInvoked.length, 5);
	const readme = read("README.ko.md");
	const english = read("README.md");
	const [total, byDefault, listedInPrompt, direct, extra] = [tracked.length, listed.length, listed.length - manuallyInvoked.length, manuallyInvoked.length, optional.length];
	for (const count of [total, byDefault, listedInPrompt, direct, extra]) {
		assert.ok(readme.includes(count + "개"), "README.ko.md should document the skill count " + count);
	}
	// the English README states the same five numbers in one sentence each
	for (const phrase of [total + " skills ship", "the " + byDefault + " skills registered by default", listedInPrompt + " appear in the model's skill description list", "the " + direct + " skills", "The other " + extra + " skills"]) {
		assert.ok(english.includes(phrase), "README.md should state " + phrase);
	}
	assert.ok(listed.includes(path.normalize("skills/domain-modeling/SKILL.md")));
	assert.doesNotMatch(readme, /^보관한 스킬:.*\bdomain-modeling\b/m);
	assert.match(english, /^Archived skills: .*review-page/m);
	assert.doesNotMatch(english, /^Archived skills:.*\bdomain-modeling\b/m);
});

test("OpenAI role-routing docs describe the bundled Codex refs without promising use", () => {
	const { models } = JSON.parse(read("config/role-model-table.json"));
	const features = read("docs/features.md");
	const codex = Object.values(models).filter((model) => model.pi?.ref?.startsWith("openai-codex/"));
	assert.ok(codex.length > 0);
	assert.match(features, /openai-codex\/\*/);
	assert.match(features, /가용성에 따릅니다/);
	for (const model of codex) assert.ok(features.includes(model.label), model.pi.ref);
	assert.doesNotMatch(features, /OpenAI 모델의 pi 이름이 없어/);
});
