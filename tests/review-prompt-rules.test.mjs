// 2026-12-09 adversarial review, unit C (fix/review-prompts): the review prompts answer a blocked command, a
// form-only criterion, a security FAIL without an input, and an external-model feature with no real run.
// Each test pins the key phrase of one rule and, where the rule replaced an older one, that the old wording is
// gone. Deleting a sentence or putting it in the wrong block fails here.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const read = (rel) => fs.readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), "utf8").replace(/\r\n/g, "\n");

/** The text between <tag> and </tag>, or fails the test when the block is missing. */
function block(text, tag) {
	const m = text.match(new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`));
	assert.ok(m, `<${tag}> block exists`);
	return m[1];
}

/** The text of the `## heading` or `### heading` section, up to the next heading of the same or a higher level. */
function section(text, heading) {
	const level = heading.match(/^#+/)[0].length;
	const start = text.indexOf(`\n${heading}\n`);
	assert.ok(start >= 0, `${heading} exists`);
	const rest = text.slice(start + heading.length + 2);
	const next = rest.search(new RegExp(`^#{1,${level}} `, "m"));
	return next < 0 ? rest : rest.slice(0, next);
}

const reviewer = read("extensions/xiegent-task/agents/reviewer.md");
const reviewerRules = block(reviewer, "rules");
const specReview = block(reviewer, "spec_review");

test("reviewer rules: a blocked command is NOT RUN with the command named, judged from the code, never a FAIL by itself", () => {
	const rule = reviewerRules.split("\n").find((l) => l.includes("NOT RUN (blocked:"));
	assert.ok(rule, "the <rules> block carries the NOT RUN (blocked: ...) rule");
	assert.match(rule, /`NOT RUN \(blocked: <command>\)`/);
	assert.match(rule, /judge that criterion from the code you read \(path:line\)/);
	assert.match(rule, /do not FAIL for the block alone/);
	assert.match(rule, /say so under Notes/);
	assert.equal(reviewerRules.split("NOT RUN (blocked:").length - 1, 1, "the rule is written once");
	assert.ok(!block(reviewer, "role_contract").includes("NOT RUN"), "the role contract block is not touched");
});

test("reviewer change review: only a criterion about behavior blocks; a form-only criterion goes under Notes", () => {
	const line = reviewerRules.split("\n").find((l) => l.startsWith("- In a change review, FAIL only for blocking defects"));
	assert.ok(line, "the change-review FAIL line exists");
	assert.ok(line.includes("a stated acceptance criterion about behavior not met"), line);
	assert.ok(line.includes("A criterion about form only (doc comments such as KDoc, naming, wording, formatting) goes under Notes unless the brief marks it blocking."), line);
	assert.ok(!reviewer.includes("a stated acceptance criterion not met"), "the old unqualified wording is gone");
});

test("reviewer spec review: an open decision is a finding only when reasonable implementers could diverge; the rules line points at step 6", () => {
	const step6 = specReview.split("\n").find((l) => l.startsWith("6. Open decisions"));
	assert.ok(step6, "spec_review step 6 exists");
	assert.ok(step6.includes("Each is a finding when two reasonable implementers could build incompatible or unsafe things from it"), step6);
	assert.ok(step6.includes("a choice whose every reasonable option meets the spec goes under Notes."), step6);
	assert.ok(!reviewer.includes("unless the spec says the choice is free"), "the old step 6 sentence is gone");
	assert.ok(!reviewer.includes("an open decision that is not marked free"), "the old rules wording is gone");
	assert.ok(reviewerRules.includes("or an open decision that step 6 counts as a finding."), "the rules line defers to step 6");
});

test("reviewer.md keeps the first body sentence and the two role contract lines", () => {
	assert.ok(reviewer.replace(/^---\n[\s\S]*?\n---\n/, "").replace(/^(?:\s*<!--[\s\S]*?-->\s*)+/, "").trimStart().startsWith("Judge the work independently of its author."));
	const contract = block(reviewer, "role_contract");
	assert.ok(contract.includes("- The first line of your final message is exactly PASS or FAIL."));
	assert.ok(contract.includes("- Every blocking finding cites a path:line and its evidence: a failing command with its output, a concrete input, or the requirement line that is not met."));
});

const security = read("extensions/xiegent-task/agents/security-reviewer.md");

test("security-reviewer rules: FAIL needs a concrete input and its result; a weakness or hardening idea is a blocked or n/a row plus a Note", () => {
	const rules = block(security, "rules");
	const rule = rules.split("\n").find((l) => l.startsWith("- FAIL a row only with a concrete input"));
	assert.ok(rule, "the <rules> block carries the FAIL threshold");
	for (const phrase of [
		"or sequence that gets through the guard or makes the change do something its author did not intend, together with its result:",
		"a secret exposed, a permission or guard bypassed, data lost or corrupted, or a command run that the guard should stop.",
		"a hardening idea, is not a FAIL: record the row as blocked or n/a with what you tried, and put the idea under Notes.",
	]) {
		assert.ok(rule.includes(phrase), `missing: ${phrase}`);
	}
	assert.equal(security.split("FAIL a row only with a concrete input").length - 1, 1, "the threshold is written once");
	assert.ok(!block(security, "role_contract").includes("concrete input"), "the threshold is not in the role contract");
});

test("security-reviewer.md keeps its role contract lines unchanged", () => {
	const contract = block(security, "role_contract");
	assert.equal(
		contract,
		"- The first line of your final message is exactly PASS or FAIL.\n- Every row of the bypass checklist carries a verdict and its evidence; an empty row makes PASS unavailable.",
	);
});

test("completion gate: an external model or CLI feature needs one real call, and fake inputs and unit tests are proxies", () => {
	const gate = read("config/completion-gate.md");
	const done = gate.split("\n").find((l) => l.startsWith("- `Status: Done`"));
	assert.ok(done?.includes("every row is `Real path`"), done);
	assert.ok(done.includes("A feature that calls an external model or CLI needs one real call."), done);
	assert.match(gate, /`Proxy` = everything else, including unit tests, fake inputs/);
	assert.equal(gate.split("external model or CLI").length - 1, 1, "the rule is written once");
});

test("pr skill: Evidence asks for one run of the real command for a feature that calls an external model or CLI", () => {
	const pr = read("skills/pr/SKILL.md");
	const evidence = section(pr, "### Evidence");
	assert.ok(
		evidence.includes("For a feature that calls an external model or CLI, Before/After includes one run of the real command against the real model or CLI before merge."),
		evidence,
	);
	assert.equal(pr.split("against the real model or CLI").length - 1, 1, "the rule is written once");
});

test("delegation-brief skill: long context goes to a file passed with mustRead, in the part before the templates", () => {
	const brief = read("skills/delegation-brief/SKILL.md");
	const intro = brief.slice(0, brief.indexOf("\n## New task"));
	const line = intro.split("\n").find((l) => l.includes("Long context"));
	assert.ok(line, "the intro carries the short-brief rule");
	assert.ok(line.includes("(logs, specs, previous reports)") && line.includes("`mustRead`"), line);
	assert.equal(brief.split("Long context (logs, specs, previous reports)").length - 1, 1, "the rule is written once");
});

test("delegation-brief: edge cases, checks and review criteria live in the sections of the roles that need them", () => {
	const brief = read("skills/delegation-brief/SKILL.md");
	const implementation = section(brief, "## Implementation (backend, frontend) and documents (planner, designer)");
	assert.match(implementation, /`\[Requirements\]`.*verbatim from the user.*edge cases.*inputs that must be rejected/);
	assert.match(implementation, /`checks`; the harness runs them/);
	assert.match(section(brief, "## Review (reviewer, security-reviewer)"), /`\[Acceptance criteria\]`.*blocker.*checks to run/);
	assert.match(section(brief, "## Review (reviewer, security-reviewer)"), /A `reviewer` fixes blocking defects itself: do not write “read-only”/);
	assert.match(section(brief, "## Research (explore, librarian)"), /unopened items to be marked unverified/);
	assert.doesNotMatch(brief, /64\s*\/\s*118/, "measurement belongs in the research notes");
});
