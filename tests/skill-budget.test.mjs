// Guard the standing prompt separately from the full files a worker must read.
// Sizes are LF-normalized UTF-8 regression budgets, NOT provider token counts.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { formatSkillsForPrompt, loadSkills } from "@earendil-works/pi-coding-agent";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = rel => fs.readFileSync(path.join(root, rel), "utf8").replaceAll("\r\n", "\n");
const skill = name => read(`skills/${name}/SKILL.md`);
const budget = (name, text, limit) => {
	const n = Buffer.byteLength(text);
	assert.ok(n > 0 && n <= limit, `${name}: ${n} UTF-8 bytes, budget ${limit}`);
};

test("the lead sees the whole automatic catalog, not the on-demand bodies", () => {
	const skillPaths = JSON.parse(read("package.json")).pi.skills;
	const { skills, diagnostics } = loadSkills({ cwd: root, agentDir: root, skillPaths, includeDefaults: false });
	assert.deepEqual(diagnostics, []);
	assert.deepEqual(skills.map(s => s.name), skillPaths.map(p => path.basename(path.dirname(p))));
	assert.deepEqual(skills.filter(s => s.disableModelInvocation).map(s => s.name).sort(), [
		"accessibility", "caveman-explore", "clarify", "codebase-design", "delegation-brief", "dev-team", "diagnosing-bugs", "domain-modeling", "doubt-driven-development", "focus-lens",
		"guard-runtime-input-review", "promote", "prototype", "retro", "source-driven-development", "tdd", "verify-and-stop", "visualize", "wayfinder",
	]);
	// Remove machine-specific path length and separators from the comparison.
	const menu = formatSkillsForPrompt(skills.map(s => ({
		...s, filePath: "/pkg/" + path.relative(root, s.filePath).split(path.sep).join("/"),
	}))).trim();
	for (const s of skills) assert.equal(menu.includes(`<name>${s.name}</name>`), !s.disableModelInvocation, s.name);
	assert.doesNotMatch(menu, /\[확인된 사실\]/);
	budget("skill list", menu, 1460);
});

test("the on-demand delegation brief stays within its one-file read budget", () => {
	budget("delegation-brief", skill("delegation-brief"), 2450);
});

test("standing style retains consent, completeness, and the exit phrases", () => {
	const style = read("config/APPEND_SYSTEM.md");
	for (const term of ["Korean", "stop adhd mode", "normal mode", "Confirm before", "completeness", "system prompt"]) {
		assert.ok(style.includes(term), term);
	}
	budget("APPEND_SYSTEM", style, 2570);
});

test("role reads keep required checks and references within per-file budgets", () => {
	const contracts = {
		tdd: [1700, "user confirmation", "positive control", "brief names", "system boundaries"],
		"source-driven-development": [1860, "STACK DETECTED:", "CONFLICT DETECTED:", "UNVERIFIED:", "outbound endpoint", "as data"],
		"diagnosing-bugs": [2650, "<REDACTED>", "scripts/hitl-loop.template.sh", "3–5", "unminimized"],
		"writing-for-agents": [1650, "SKILL-MECHANICS.md", "observable", "context boundary"],
	};
	for (const [name, [limit, ...required]] of Object.entries(contracts)) {
		const text = skill(name);
		for (const term of required) assert.ok(text.includes(term), `${name}: ${term}`);
		budget(name, text, limit);
	}
});
