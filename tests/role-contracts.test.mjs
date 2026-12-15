// Role contracts (inhyoe/xiegent docs/specs/2026-11-29-agy-pi-split.md D8, AC-6, to-do 4): each pi role prompt is written
// for pi, but the lines in its <role_contract> block mean the same on every platform (Xiegent-Agy writes the
// same lines into its own prompts). ROLE_CONTRACTS is the shared list, parity/role-contracts.json: parity:check holds
// that file equal in both repositories, and this test checks the pi prompts against it.
// The prompts are read through parseAgentFile, so the test sees what a child receives.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { matchesFormat } from "../extensions/xiegent-task/child-guards.ts";
import { parseAgentFile } from "../extensions/xiegent-task/index.ts";

const agentsDir = fileURLToPath(new URL("../extensions/xiegent-task/agents/", import.meta.url));

/** The contract lines every platform keeps, from the file both repositories share (parity/role-contracts.json, D28). */
const ROLE_CONTRACTS = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../parity/role-contracts.json", import.meta.url)), "utf8")).roles;

/** Final messages that keep (accept) or break (reject) each contract's first-line or shape rule. */
const FIRST_LINE_SAMPLES = {
	backend: { accept: ["Done: a.ts\nVerified: npm test -> 3/3 pass\nOpen: none", "BLOCKED: which branch?"], reject: ["완료했습니다.", "Verified: npm test\nDone: a.ts"] },
	devops: { accept: ["Done: commit abc123\nVerified: git push -> ok\nOpen: none", "BLOCKED: push rejected, rebase?"], reject: ["Pushed."] },
	reviewer: { accept: ["PASS\nCriteria: met", "FAIL\nFindings: a.ts:3"], reject: ["Verdict: PASS", "pass", "PASS: looks fine", "**PASS**", "리뷰 결과\nPASS"] },
	"security-reviewer": { accept: ["PASS\n| Prefix | n/a |", "FAIL"], reject: ["PASS - all rows blocked", "The verdict is FAIL"] },
	debugger: {
		accept: ["CAUSE: unknown\nSymptom: x", "CAUSE: confirmed", "CAUSE: probable\r\nSymptom: y"],
		reject: ["CAUSE: maybe", "Cause: unknown", "Symptom first\nCAUSE: unknown", "CAUSE: unknown, needs a device"],
	},
	explore: { accept: ["<answer>a</answer>\n<files>\n- /a.ts:1 - x\n</files>"], reject: ["Here it is:\n<answer>a</answer>\n<files></files>", "<files></files><answer>a</answer>"] },
	librarian: { accept: ["<answer>a</answer>\n<evidence>\n- claim, https://x.dev, 2026-11-01\n</evidence>"], reject: ["<answer>a</answer>\n<gaps>x</gaps>"] },
	planner: { accept: ["WROTE\n- docs/specs/x-design.md", "BLOCKED\n- need a decision"], reject: ["WROTE: docs/specs/x.md", "Wrote the spec."] },
	designer: { accept: ["docs/design/settings.md\nDirection: quiet ledger"], reject: ["No spec yet."] },
	qa: { accept: ["QA: PARTIAL\n| ID | Result | Evidence |", "QA: PASS"], reject: ["QA: OK", "Results:\nQA: PASS"] },
};
FIRST_LINE_SAMPLES.frontend = FIRST_LINE_SAMPLES.backend;

/** Tool names that exist only in Xiegent-Agy (agy) or in the T2 Claude role files; a pi prompt names none. */
const NOT_PI_TOOLS = [
	"view_file",
	"replace_file_content",
	"multi_replace_file_content",
	"write_to_file",
	"run_command",
	"manage_task",
	"call_mcp_tool",
	"xiegent_xiegent",
	"invoke_subagent",
	"define_subagent",
	"manage_subagents",
	"send_message",
	"ask_question",
	"mcp__xiegent__",
];
/** Names of pi-only tools and harness lines: a shared contract line names none, so it means the same on agy. */
const PI_ONLY_WORDS = ["ask_lead", "report_lead", "tool_search", "task_send", "checks:", "mcp__", "codegraph_explore", "Disputed findings"];

/** Whole-identifier match: `run_command` is found in "call run_command now" but not in "run_commander". */
function namesTool(text, name) {
	const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const tail = name.endsWith("_") ? "" : "(?![A-Za-z0-9_])";
	return new RegExp(`(?<![A-Za-z0-9_])${esc}${tail}`).test(text);
}

const roleFiles = fs.readdirSync(agentsDir).filter((f) => f.endsWith(".md")).sort();
const defs = new Map(roleFiles.map((f) => [path.basename(f, ".md"), parseAgentFile(path.join(agentsDir, f))]));

/** The "- " lines of the one <role_contract> block in a prompt, or undefined when there is not exactly one block. */
function contractLines(prompt) {
	const blocks = [...prompt.matchAll(/<role_contract>\n([\s\S]*?)\n<\/role_contract>/g)];
	if (blocks.length !== 1) return undefined;
	return blocks[0][1].split("\n").map((l) => l.replace(/^- /, ""));
}

test("every built-in role has a contract, and every contract has a role", () => {
	assert.deepEqual([...defs.keys()].sort(), Object.keys(ROLE_CONTRACTS).sort());
	assert.equal(defs.size, 11, "the 11 built-in roles");
	for (const [role, def] of defs) assert.ok(def, `${role}.md parses`);
});

test("each role prompt carries exactly one <role_contract> block with its contract lines, in order", () => {
	for (const [role, def] of defs) {
		const lines = contractLines(def.prompt);
		assert.ok(lines, `${role}: exactly one <role_contract> block`);
		assert.deepEqual(lines, ROLE_CONTRACTS[role], `${role}: contract lines`);
	}
});

test("each role prompt carries a pi <harness> block after its contract", () => {
	for (const [role, def] of defs) {
		const contract = def.prompt.indexOf("</role_contract>");
		const harness = def.prompt.indexOf("<harness>\n");
		assert.ok(harness > contract && contract > 0, `${role}: <harness> follows <role_contract>`);
		assert.equal(def.prompt.split("<harness>\n").length, 2, `${role}: one <harness> block`);
	}
});

test("the final-format check enforces each contract's first line", () => {
	for (const [role, { accept, reject }] of Object.entries(FIRST_LINE_SAMPLES)) {
		const pattern = defs.get(role)?.finalFormat;
		assert.ok(pattern, `${role} has a final-format`);
		for (const text of accept) assert.ok(matchesFormat(pattern, text), `${role} accepts ${JSON.stringify(text)}`);
		for (const text of reject) assert.ok(!matchesFormat(pattern, text), `${role} rejects ${JSON.stringify(text)}`);
	}
	assert.deepEqual(Object.keys(FIRST_LINE_SAMPLES).sort(), Object.keys(ROLE_CONTRACTS).sort(), "every role has samples");
});

test("no pi role prompt names an agy or T2 Claude tool", () => {
	for (const [role, def] of defs) {
		const found = NOT_PI_TOOLS.filter((name) => namesTool(def.prompt, name));
		assert.deepEqual(found, [], `${role} names tools pi does not have`);
	}
});

test("contract lines name no pi-only tool or harness line, so they read the same on agy", () => {
	for (const [role, lines] of Object.entries(ROLE_CONTRACTS)) {
		for (const line of lines) {
			const found = [...NOT_PI_TOOLS, ...PI_ONLY_WORDS].filter((name) => line.includes(name));
			assert.deepEqual(found, [], `${role}: ${line}`);
		}
	}
});

test("namesTool matches whole identifiers only (boundary cases of the detector)", () => {
	assert.equal(namesTool("call run_command now", "run_command"), true);
	assert.equal(namesTool("`run_command`", "run_command"), true);
	assert.equal(namesTool("run_commander", "run_command"), false);
	assert.equal(namesTool("prerun_command", "run_command"), false);
	assert.equal(namesTool("use mcp__xiegent__memory", "mcp__xiegent__"), true);
	assert.equal(namesTool("mcp__xiegentx__memory", "mcp__xiegent__"), false);
	assert.equal(namesTool("", "view_file"), false);
});

test("contractLines rejects a missing, doubled or unclosed block", () => {
	assert.equal(contractLines("no block"), undefined);
	assert.equal(contractLines("<role_contract>\n- a\n</role_contract>\n<role_contract>\n- b\n</role_contract>"), undefined);
	assert.equal(contractLines("<role_contract>\n- a\n"), undefined);
	assert.deepEqual(contractLines("x\n<role_contract>\n- a\n- b\n</role_contract>\ny"), ["a", "b"]);
});

test("all built-in roles report in English regardless of the user-facing language", () => {
	for (const [role, def] of defs) {
		assert.match(def.prompt, /Report to the lead in English/, role);
		assert.doesNotMatch(def.prompt, /in Korean|language of the lead's message/, role);
	}
	assert.match(defs.get("planner").prompt, /document language specified by the lead/);
	assert.match(defs.get("designer").prompt, /language it specifies for user-facing artifacts/);
	assert.match(defs.get("librarian").prompt, /quote sources in their own language/);
});
