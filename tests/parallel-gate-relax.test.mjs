// Relaxed parallel-gate rules, driven through the real extension factory
// (extensions/xiegent-guard/gate/index.ts) on a fake pi:
//  1. before_agent_start keeps the plan for short follow-ups and `<`-prefixed
//     system messages; a real new prompt resets it.
//  2. Without a plan, one backend/frontend/designer/category task item is
//     allowed, devops/qa never need a plan, two or more implementer items do.
//  3. Plain `git add` / `git commit -m` / `git push [remote] [branch]` joined by
//     `&&` need no plan; force push, amend and branch deletion are always
//     blocked; any other shell syntax falls back to the normal rule.
// Modules are loaded with dynamic import: a failing import must fail the test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "index.ts");

delete process.env.PI_TASK_DEPTH;
delete process.env.XIEGENT_PARALLEL_GATE;
const { default: xiegentGate } = await import(pathToFileURL(INDEX_PATH).href);

const CWD = path.resolve("/repo");
const FORCED_REASON = /force push, amend, and branch deletion are blocked: fix with a new commit/;
const PLAN_REASON = /parallel_plan/;

/** Wires the gate on a fake pi; returns helpers that run its real handlers. */
function wire() {
	const handlers = {};
	const tools = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerTool: (tool) => {
			tools[tool.name] = tool;
		},
	};
	xiegentGate(pi);
	assert.equal(handlers.before_agent_start?.length, 1);
	assert.equal(handlers.tool_call?.length, 1);
	assert.ok(tools.parallel_plan, "parallel_plan must be registered");
	let n = 0;
	return {
		prompt: (prompt) => handlers.before_agent_start[0]({ prompt, systemPromptOptions: { promptGuidelines: [] } }),
		call: (toolName, input) => handlers.tool_call[0]({ toolName, input, toolCallId: `c${++n}` }, { cwd: CWD }),
		plan: async () => {
			await tools.parallel_plan.execute(
				"p1",
				{
					parts: [
						{ id: "P1", role: "lead", summary: "lead work", files: ["src/a.ts"] },
						{ id: "P2", role: "reviewer", summary: "review", dependsOn: ["P1"] },
					],
				},
				undefined,
				undefined,
				{},
			);
		},
	};
}

const editA = { path: path.join(CWD, "src", "a.ts"), oldText: "x", newText: "y" };

/** A wired gate that has a plan allowing the lead to edit src/a.ts. */
async function planned() {
	const g = wire();
	g.prompt("src/a.ts의 x를 y로 바꾸고 테스트를 추가해줘");
	await g.plan();
	assert.equal(g.call("edit", editA), undefined, "plan must allow the lead edit");
	return g;
}

// --- 1. plan reset on before_agent_start ---

test("a short follow-up keeps the plan", async () => {
	for (const p of ["continue", "네", "진행해", "1,2", "ok", "continue\n\ncontinue", "동의, 동의"]) {
		const g = await planned();
		g.prompt(p);
		assert.equal(g.call("edit", editA), undefined, `plan must survive ${JSON.stringify(p)}`);
	}
});

test("a system-injected <task-question> keeps the plan", async () => {
	const g = await planned();
	g.prompt('<task-question id="t1">Which file should I edit for the new behaviour?</task-question>');
	assert.equal(g.call("edit", editA), undefined);
	g.prompt("  <task-notification>t1 finished with a long report about many things</task-notification>");
	assert.equal(g.call("edit", editA), undefined);
});

test("a real new prompt resets the plan", async () => {
	const g = await planned();
	g.prompt("이제 다른 기능을 만들자: 로그인 화면에 비밀번호 찾기 링크를 추가해줘");
	const v = g.call("edit", editA);
	assert.ok(v?.block, "a new request must need a new plan");
	assert.match(v.reason, PLAN_REASON);
});

// --- 2. plan-free task calls ---

test("a single backend task without a plan is allowed", () => {
	const g = wire();
	g.prompt("서버에 새 엔드포인트를 추가해줘, 테스트도 함께");
	assert.equal(g.call("task", { subagent_type: "backend", prompt: "x" }), undefined);
	assert.equal(g.call("task", { tasks: [{ subagent_type: "frontend", prompt: "x" }, { subagent_type: "explore" }] }), undefined);
	assert.equal(g.call("task", { category: "general", prompt: "x" }), undefined);
});

test("two backend tasks without a plan are blocked", () => {
	const g = wire();
	g.prompt("서버에 새 엔드포인트 두 개를 추가해줘, 테스트도 함께");
	const v = g.call("task", { tasks: [{ subagent_type: "backend" }, { subagent_type: "backend" }] });
	assert.ok(v?.block);
	assert.match(v.reason, PLAN_REASON);
	assert.ok(g.call("task", { tasks: [{ subagent_type: "designer" }, { category: "general" }] })?.block);
});

test("devops and qa tasks alone never need a plan", () => {
	const g = wire();
	g.prompt("리뷰가 끝났으니 커밋하고 푸시한 뒤 QA를 돌려줘");
	assert.equal(g.call("task", { subagent_type: "devops", prompt: "commit" }), undefined);
	assert.equal(g.call("task", { tasks: [{ subagent_type: "devops" }, { subagent_type: "qa" }, { subagent_type: "qa" }] }), undefined);
	// devops/qa do not count toward the limit of one implementer item.
	assert.equal(g.call("task", { tasks: [{ subagent_type: "devops" }, { subagent_type: "backend" }] }), undefined);
});

// --- 3. git staging exemption ---

test("plain git add && commit -m && push needs no plan", () => {
	const g = wire();
	g.prompt("리뷰 통과한 변경을 커밋하고 푸시해줘");
	for (const command of [
		'git add a.ts && git commit -m "x" && git push',
		"git add -- src/a.ts tests/b.mjs && git commit -m 'fix: a && b' && git push origin main",
		"git -C C:/Users/alice/repo add a.ts && git -C C:/Users/alice/repo commit -F msg.txt",
		"git push origin feat/r3-gate",
		"git add -A",
	]) {
		assert.equal(g.call("bash", { command }), undefined, command);
	}
});

test("force push, delete refspec and amend are blocked even with a plan", async () => {
	const g = await planned();
	for (const command of [
		"git push -f",
		"git push --force-with-lease",
		"git push -4f origin main",
		"git push -f4 origin main",
		"git push -6d origin main",
		"git push origin +main",
		"git push --delete origin b",
		"git push origin :b",
		"git commit --amend -m x",
		// other spellings of the same thing
		"git push --force origin main",
		"git push -uf origin main",
		"git push -d origin b",
		"git push --mirror",
		"git push --forc",
		"git push --prune origin",
		"git push origin -- +main",
		"git add a && git commit --amend --no-edit",
		"git commit --amen -m x",
		"git -C /repo push --force-if-includes",
		"sudo git push -f",
		"command git push --force",
		"echo $(git push -f)",
	]) {
		const v = g.call("bash", { command });
		assert.ok(v?.block, `must block: ${command}`);
		assert.match(v.reason, FORCED_REASON, command);
	}
});

test("other shell syntax around git is not exempt and needs a plan", async () => {
	const notExempt = [
		"git -c core.pager=x push",
		'git commit -m "$(rm -rf x)"',
		"git add a; rm b",
		"GIT_DIR=x git push",
		"git push origin $B",
		"git add a | tee log",
		"git add a || rm b",
		"git add a & rm b",
		"git add a\nrm b",
		'git commit -m "x && y"\ngit push',
		"git add a > out.txt",
		"git add *.ts",
		"git add {a,b}.ts",
		"git add ~/x",
		"git add src/[ab].ts",
		"git add `rm x`",
		"git add -p a.ts",
		"git add -e a.ts",
		"git commit -a -m x",
		"git push ext::sh origin",
		"git push https://example.com/x.git main",
		"git push origin main:other",
		"git push --no-verify",
		"git push origin main extra",
		"git status && rm -rf x",
		"git rebase main",
		"(git add a && git commit -m x)",
		"git add a # && rm b",
		'"git" add a',
	];
	const g = wire();
	g.prompt("리뷰 통과한 변경을 커밋하고 푸시해줘");
	for (const command of notExempt) {
		const v = g.call("bash", { command });
		assert.ok(v?.block, `must not be exempt without a plan: ${JSON.stringify(command)}`);
		assert.match(v.reason, PLAN_REASON, command);
	}
	// With a plan the normal rules apply: these are not forced pushes, so they pass.
	const p = await planned();
	for (const command of ["git -c core.pager=x push", "GIT_DIR=x git push", "git push origin $B"]) {
		assert.equal(p.call("bash", { command }), undefined, command);
	}
});
