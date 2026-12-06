// A skill the manifest calls `same` is one text that both platforms read (spec D21), so it must not name
// a tool, command or path that exists on only one of them. This file is `same` in xiegent-pi and
// xiegent-agy: the same skill text passes on both sides, and a skill that needs a platform word is
// listed `independent` in parity/manifest.json instead (with the reason).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** Names that exist only in pi: its task tool, its messaging, its slash form, its home folder, its gate tool. */
const PI_ONLY = ["task_send", "subagent_type", "bg_run", "ask_lead", "report_lead", "tool_search", "clarify_verdict", "/skill:", "~/.pi", "/reload", "PI_CODING_AGENT_DIR"];
/** Names that exist only in agy: its subagent and shell tools, the xiegent MCP server name, its plugin folder, its GPU tools. */
const AGY_ONLY = [
	"invoke_subagent",
	"define_subagent",
	"manage_subagents",
	"call_mcp_tool",
	"view_file",
	"write_to_file",
	"replace_file_content",
	"multi_replace_file_content",
	"run_command",
	"manage_task",
	"xiegent_xiegent",
	"~/.gemini",
	"colab_gpu_status",
	"colab_gpu_up",
];

/** Whole-identifier match: `run_command` is found in "call run_command now" but not in "run_commander". */
function names(text, name) {
	const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const head = /^[A-Za-z0-9_]/.test(name) ? "(?<![A-Za-z0-9_])" : "";
	const tail = /[A-Za-z0-9_]$/.test(name) ? "(?![A-Za-z0-9_])" : "";
	return new RegExp(`${head}${esc}${tail}`).test(text);
}

function textOf(dir) {
	const out = [];
	const walk = (d) => {
		for (const name of fs.readdirSync(d).sort()) {
			const full = path.join(d, name);
			if (fs.statSync(full).isDirectory()) walk(full);
			else {
				const bytes = fs.readFileSync(full);
				if (!bytes.includes(0)) out.push(bytes.toString("utf8")); // every text file: scripts and templates too, not only the .md files
			}
		}
	};
	walk(dir);
	return out.join("\n");
}

const manifest = JSON.parse(fs.readFileSync(path.join(repo, "parity", "manifest.json"), "utf8"));
const sameSkills = manifest.entries.filter((e) => e.kind === "same" && typeof e.pi === "string" && e.pi.startsWith("skills/") && e.pi === e.agy);

test("the manifest lists same skills, and both platforms keep each of them in the same folder", () => {
	assert.ok(sameSkills.length >= 10, "the same skills of D21");
	for (const e of sameSkills) assert.ok(fs.existsSync(path.join(repo, e.pi, "SKILL.md")), `${e.id}: ${e.pi}/SKILL.md`);
});

test("no same skill names a pi-only or an agy-only tool, command or path", () => {
	for (const e of sameSkills) {
		const text = textOf(path.join(repo, e.pi));
		assert.deepEqual(PI_ONLY.filter((n) => names(text, n)), [], `${e.id} names pi-only words`);
		assert.deepEqual(AGY_ONLY.filter((n) => names(text, n)), [], `${e.id} names agy-only words`);
	}
});

test("a skill that names platform words is not listed same (clarify and the D21 adapted skills)", () => {
	const independent = new Set(manifest.entries.filter((e) => e.kind === "independent").map((e) => e.id));
	for (const skill of ["clarify", "delegation-brief", "retro", "dev-team", "guard-runtime-input-review", "xiegent-setup", "colab-gpu"]) {
		assert.ok(independent.has(`skill-${skill}`), `${skill} is independent`);
		assert.ok(!sameSkills.some((e) => e.id === `skill-${skill}`), `${skill} is not same`);
	}
});

test("the word detector matches whole identifiers and punctuation-led names", () => {
	assert.equal(names("call run_command now", "run_command"), true);
	assert.equal(names("`run_command`", "run_command"), true);
	assert.equal(names("run_commander", "run_command"), false);
	assert.equal(names("prerun_command", "run_command"), false);
	assert.equal(names("use /skill:retro", "/skill:"), true);
	assert.equal(names("a/skill:b", "/skill:"), true, "a slash-led name needs no left boundary");
	assert.equal(names("in ~/.pi/agent", "~/.pi"), true);
	assert.equal(names("", "task_send"), false);
	assert.equal(names("x\ntask_send(\n", "task_send"), true, "a name at a line start is found");
});
