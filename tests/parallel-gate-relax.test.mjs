import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "index.ts");

delete process.env.PI_TASK_DEPTH;
const { default: xiegentGate } = await import(pathToFileURL(INDEX_PATH).href);

const CWD = path.resolve("/repo");
const FORCED_REASON = /force push, amend, and branch deletion are blocked: fix with a new commit/;

/** Wires the gate on a fake pi; returns helpers that run its real handlers. */
function wire() {
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
	};
	xiegentGate(pi);
	assert.equal(handlers.before_agent_start?.length, 1);
	assert.equal(handlers.tool_call?.length, 1);
	let n = 0;
	return {
		prompt: (prompt) => handlers.before_agent_start[0]({ prompt, systemPromptOptions: { promptGuidelines: [] } }),
		call: (toolName, input) => handlers.tool_call[0]({ toolName, input, toolCallId: `c${++n}` }, { cwd: CWD }),
	};
}

test("a single backend task without a plan is allowed", () => {
	const g = wire();
	g.prompt("서버에 새 엔드포인트를 추가해줘, 테스트도 함께");
	assert.equal(g.call("task", { subagent_type: "backend", prompt: "x" }), undefined);
	assert.equal(g.call("task", { tasks: [{ subagent_type: "frontend", prompt: "x" }, { subagent_type: "explore" }] }), undefined);
	assert.equal(g.call("task", { category: "general", prompt: "x" }), undefined);
});

test("two backend tasks without a plan are allowed", () => {
	const g = wire();
	g.prompt("서버에 새 엔드포인트 두 개를 추가해줘, 테스트도 함께");
	const v = g.call("task", { tasks: [{ subagent_type: "backend" }, { subagent_type: "backend" }] });
	assert.equal(v, undefined);
	assert.equal(g.call("task", { tasks: [{ subagent_type: "designer" }, { category: "general" }] }), undefined);
});

test("devops and qa tasks alone never need a plan", () => {
	const g = wire();
	g.prompt("리뷰가 끝났으니 커밋하고 푸시한 뒤 QA를 돌려줘");
	assert.equal(g.call("task", { subagent_type: "devops", prompt: "commit" }), undefined);
	assert.equal(g.call("task", { tasks: [{ subagent_type: "devops" }, { subagent_type: "qa" }, { subagent_type: "qa" }] }), undefined);
	assert.equal(g.call("task", { tasks: [{ subagent_type: "devops" }, { subagent_type: "backend" }] }), undefined);
});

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

test("force push, delete refspec and amend are blocked", () => {
	const g = wire();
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

test("non-forced pushes pass", () => {
	const p = wire();
	for (const command of ["git -c core.pager=x push", "GIT_DIR=x git push", "git push origin $B"]) {
		assert.equal(p.call("bash", { command }), undefined, command);
	}
});
