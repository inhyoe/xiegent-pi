import assert from "node:assert/strict";
import { test } from "node:test";
import { briefGuardViolations, briefFollowupMissing, delegationToolBriefViolation, followupScopeViolations } from "../extensions/xiegent-task/pre-guards.ts";
import { buildReviewerPrompt, buildChecksFailurePrompt } from "../extensions/xiegent-task/auto-review.ts";
import { emptyGateState, beginRun, noteVerdictToolCall, noteAssistantMessage, noteAssistantDelta, noteBranch, verdictIssue, gateToolCall } from "../extensions/xiegent-ux/clarify/gate.ts";

const legacy = ["목적", "확인된 사실", "범위", "예산", "종료 조건", "출력 계약"];
const english = ["Purpose", "Verified facts", "Scope", "Budget", "Stop conditions", "Output contract"];
const form = (fields) => fields.map(f => "[" + f + "] work").join("\n");
const issues = (text, role="devops") => briefGuardViolations([{ description: "sample", subagent_type: role, prompt: text }]);

test("each English and legacy role form enforces identical requirements", () => {
	const groups = [
		[["devops", "qa", "debugger"], [], []],
		[["backend","frontend"], ["Requirements", "Tests", "Edge cases", "Environment"], ["요구사항 원문","시험","깨질 입력","실행 환경"]],
		[["planner", "designer"], ["Requirements", "Fixed structure"], ["요구사항 원문","정해진 구조"]],
		[["explore", "librarian"], ["Evidence criteria"], ["증거 조건"]],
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

test("English scope and resource constraints do not depend on UI language", () => {
	for (const name of ["Fix scope", "Scope", "고칠 범위", "범위"]) {
		assert.deepEqual(followupScopeViolations("["+name+"] other/b.txt", ["src/a.txt"], "/work"), ["other/b.txt"]);
	}
	for (const value of ["16 minutes", "17 min", "16분"]) {
		assert.match(issues(form(english).replace("[Budget] work","[Budget] "+value))[0]?.missing?.[0], /15 minutes/);
	}
	assert.equal(issues(form(english).replace("[Budget] work","[Budget] 14 minutes (45 min ceiling)")).length,0);
	assert.equal(issues(form([...english,"Requirements","Fixed structure"])+"\nsearch again", "planner").length,1);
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

test("English verdict uses the same score bounds across tools, text, streaming and conflicts", () => {
	for (const verdict of ["Clear: yes - 10/10","Clear: no - 9/10","Clear: Yes - 10/10","Clear: No - 3/10","**Clear：no** - 0/10","명확한가: 예 - 10/10","명확한가: 아니오 - 1/10"]) {
		const state = emptyGateState(); beginRun(state,true);
		assert.equal(noteVerdictToolCall(state, "clarify_verdict", {verdict}), true, verdict);
	}
	for (const verdict of ["Clear: yes - 9/10","Clear: no - 10/10","Clear: no - 11/10","Clear: yes","Clear: Yes - 9/10","Clear: Yesterday 10/10","Clear: Yes_please 10/10","Clear: No\u0301t 3/10","Unclear: yes - 10/10", "Clear: yesterday 10/10", "Clear: no\n4/10", "Clear: yes - 10/10\n명확한가: 아니오 - 3/10", "명확한가: 예 - 10/10\nClear: yes - 7/10"]) {
		const state = emptyGateState(); beginRun(state,true);
		assert.equal(noteVerdictToolCall(state, "clarify_verdict", {verdict}), false, verdict);
		assert.ok(gateToolCall("edit",{},state));
	}
	assert.equal(verdictIssue("Clear: yes - 10/10\n명확한가: 예 - 10/10"),"ok");
	const state=emptyGateState(); beginRun(state,true);
	assert.equal(noteAssistantMessage(state, {role:"assistant",content:[{type:"text",text:"Clear: yes - 10/10"},{type:"text",text:"명확한가: 아니오 - 2/10"}]}),false);
	assert.equal(noteAssistantDelta(state, "Clear: y"),false);
	assert.equal(noteAssistantDelta(state, "es - 10/10"),true);
});

test("a trailing conflicting alias re-arms the stream and defeats stale branch fallback", () => {
	const state = emptyGateState();
	beginRun(state, true);
	const verdict = "Clear: yes - 10/10";
	assert.equal(noteAssistantDelta(state, verdict), true);
	assert.equal(noteAssistantDelta(state, "\n명확한가: 아니오 - 9/10"), false);
	assert.ok(gateToolCall("edit", {}, state));
	assert.equal(noteBranch(state, [{ role: "user", content: "review" }, { role: "assistant", content: verdict }]), false);
	assert.ok(gateToolCall("edit", {}, state));
	assert.equal(noteVerdictToolCall(state, "clarify_verdict", { verdict }), true);
	assert.equal(gateToolCall("edit", {}, state), undefined);
});
