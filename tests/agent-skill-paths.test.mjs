// {{XIEGENT_SKILLS}} in role prompts is replaced by parseAgentFile with the absolute,
// slash-separated path of the xiegent package `skills` folder, so a child spawned in any
// project can read the skill file its role prompt points at. The harness follows
// tests/role-prompt-blocks.test.mjs: stub pi packages and a copied extension tree, plus a
// copied `skills` tree at the package root the copied extension resolves against.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off";
tmpHome("xg-skill-paths-home-");

const tmp = tmpDir("xg-skill-paths-");
const root = path.join(tmp, "root");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(root, "extensions"), { recursive: true });
fs.cpSync(new URL("../skills/", import.meta.url), path.join(root, "skills"), { recursive: true });
const stub = (name, code) => {
	const dir = path.join(root, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];

const { parseAgentFile, xiegentSkillsDir } = await import(pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href);

const agentsDir = path.join(root, "extensions", "xiegent-task", "agents");
const builtin = fs
	.readdirSync(agentsDir)
	.filter((f) => f.endsWith(".md"))
	.map((f) => parseAgentFile(path.join(agentsDir, f)))
	.filter(Boolean);
const byName = new Map(builtin.map((a) => [a.name, a]));

/** Every `<skills>/.../*.md` path the prompt names. */
function skillPaths(prompt) {
	const esc = xiegentSkillsDir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return prompt.match(new RegExp(`${esc}/[\\w./-]+\\.md`, "g")) ?? [];
}

test("no built-in role prompt keeps the {{XIEGENT_SKILLS}} token", () => {
	assert.ok(builtin.length > 0);
	for (const a of builtin) assert.ok(!a.prompt.includes("{{XIEGENT_SKILLS}}"), `${a.name} still has the token`);
});

test("every skill path in a built-in role prompt exists on disk", () => {
	let seen = 0;
	for (const a of builtin) {
		for (const p of skillPaths(a.prompt)) {
			seen++;
			assert.ok(fs.existsSync(p), `${a.name} points at missing ${p}`);
		}
	}
	assert.ok(seen > 0, "no skill path was found in any role prompt");
});

test("role to skill mapping is exactly the agreed one", () => {
	const expected = {
		debugger: ["diagnosing-bugs"],
		backend: ["tdd"],
		frontend: ["tdd"],
		devops: ["pr"],
		planner: ["writing-for-agents"],
		reviewer: ["writing-for-agents"],
		qa: ["device-qa"],
		explore: ["caveman-explore"],
		librarian: ["source-driven-development"],
		designer: ["accessibility"],
		"security-reviewer": ["guard-runtime-input-review"],
	};
	for (const [role, skills] of Object.entries(expected)) {
		const def = byName.get(role);
		assert.ok(def, `missing built-in role ${role}`);
		const got = [...new Set(skillPaths(def.prompt).map((p) => p.slice(xiegentSkillsDir().length + 1).split("/")[0]))].sort();
		assert.deepEqual(got, [...skills].sort(), role);
	}
	const qaPaths = skillPaths(byName.get("qa").prompt);
	assert.ok(qaPaths.some((p) => p.endsWith("/device-qa/SKILL.md")), "qa SKILL.md");
	assert.ok(qaPaths.some((p) => p.endsWith("/device-qa/flow.md")), "qa flow.md");
});

function fakeRole(name, body) {
	const file = path.join(tmp, `${name}.md`);
	fs.writeFileSync(file, ["---", `name: ${name}`, `description: ${name} agent`, "tools: read", "---", "", body].join("\n"));
	return parseAgentFile(file);
}

test("a prompt without the token is unchanged", () => {
	assert.equal(fakeRole("plain", "Do the thing.").prompt, "Do the thing.");
});

test("every token in a prompt is replaced, with slashes only", () => {
	const def = fakeRole("twice", "Read {{XIEGENT_SKILLS}}/tdd/SKILL.md and {{XIEGENT_SKILLS}}/pr/SKILL.md.");
	assert.ok(!def.prompt.includes("{{XIEGENT_SKILLS}}"));
	assert.equal(def.prompt.split(xiegentSkillsDir()).length - 1, 2);
	assert.ok(!def.prompt.includes("\\"), def.prompt);
	assert.equal(xiegentSkillsDir(), fs.realpathSync(path.join(root, "skills")).replace(/\\/g, "/"));
});
