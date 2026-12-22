import assert from "node:assert/strict";
import { test } from "node:test";
import { briefGuardViolations, briefFollowupMissing, delegationToolBriefViolation, followupScopeViolations } from "../extensions/xiegent-task/pre-guards.ts";
import { buildReviewerPrompt, buildChecksFailurePrompt } from "../extensions/xiegent-task/auto-review.ts";

const legacy = ["목적", "범위", "종료 조건", "출력 계약"];
const english = ["Purpose", "Scope", "Stop conditions", "Output contract"];
const form = (fields) => fields.map(f => "[" + f + "] work").join("\n");
const issues = (text, role="devops") => briefGuardViolations([{ description: "sample", subagent_type: role, prompt: text }]);

test("each English and legacy role form enforces identical requirements", () => {
	const groups = [
		[["devops", "qa", "debugger", "explore", "librarian"], [], []],
		[["backend", "frontend", "planner", "designer"], ["Requirements"], ["요구사항 원문"]],
		[["reviewer","security-reviewer"], ["Acceptance criteria"], ["승인 기준"]],
	];
	for (const [roles, enExtra, koExtra] of groups) {
		for (const role of roles) {
			const en = [...english,...enExtra], ko = [...legacy,...koExtra];
			for (const labels of [en,ko]) {
				assert.deepEqual(issues(form(labels),role), []);
				for (let i=0;i<labels.length;i++) {
					const omitted = form(labels.filter((_,j) => j !== i));
					assert.deepEqual(issues(omitted,role)[0]?.missing,[en[i]]);
				}
			}
		}
	}
});

test("incompatible bilingual field values stop task, resume, steer and Agent", () => {
	const ok = form(english);
	assert.deepEqual(issues(ok + "\n[범위] work"), []);
	const mixed = ok + "\n[범위] different";
	assert.match(issues(mixed)[0].missing.join(" "), /conflict.*Scope/i);
	assert.match(briefFollowupMissing(mixed).join(" "), /conflict.*Scope/i);
	assert.match(delegationToolBriefViolation("Agent",{prompt:mixed}),/conflict.*Scope/i);
	assert.match(delegationToolBriefViolation("steer_subagent",{message:mixed}),/conflict.*Scope/i);
	assert.deepEqual(briefFollowupMissing(form(["Finding","Reproduction","Fix scope","Completion criteria"])), []);
	assert.deepEqual(briefFollowupMissing(form(["Finding 원문","재현 프로브","고칠 범위","완료 조건"])), []);
});

test("English scope does not depend on UI language; budget minutes and re-search phrases are not judged", () => {
	for (const name of ["Fix scope", "Scope", "고칠 범위", "범위"]) {
		assert.deepEqual(followupScopeViolations("["+name+"] other/b.txt", ["src/a.txt"], "/work"), ["other/b.txt"]);
	}
	for (const value of ["16 minutes", "17 min", "16분"]) assert.deepEqual(issues(form(english)+"\n[Budget] "+value), []);
	assert.deepEqual(issues(form([...english,"Requirements"])+"\nsearch again", "planner"), []);
});

test("automatic brief producers emit English protocol, not translated user data", () => {
	const prompt = buildReviewerPrompt({effectiveContract:"사용자 원문",round:1,checksSummary:"none",gitRaw:"M a.txt",implOutput:"Done"});
	assert.match(prompt,/^\[Purpose\] Judge/m);
	assert.ok(prompt.includes("사용자 원문"));
	assert.deepEqual(issues(prompt,"reviewer"),[]);
	const repair = buildChecksFailurePrompt([{command:"test",reason:"exit 1",code:1}],1,1);
	assert.match(repair,/^\[Fix scope\]/m);
	assert.deepEqual(briefFollowupMissing(repair),[]);
});
