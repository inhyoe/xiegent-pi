import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import gate, { GATE_HINT_CUSTOM_TYPE } from "../extensions/xiegent-guard/gate/index.ts";
import { AUDIT_MESSAGE, WORKLOG_MESSAGE, CONTINUE_MARKER, CONTINUE_HEAD, CONTINUE_TAIL, CONTINUE_CLOSE } from "../extensions/xiegent-review/continue/continue.ts";
import { buildHandoffMessage, STATE_OPEN, STATE_CLOSE } from "../extensions/xiegent-ux/handoff/handoff.ts";
import * as kinds from "../extensions/xiegent-guard/gate/prompt-kind.ts";
import { isShortAnswer } from "../extensions/shared/short-answer.ts";

const approval = "Yes please go ahead and implement the plan.";
const cwd = fileURLToPath(new URL("../", import.meta.url));

function wire({ factory = gate, classify = () => null, work = () => true, branch = [], now = () => 1000 } = {}) {
	const handlers = {}, tools = {}, ratings = [], questions = [], statuses = [];
	const ctx = { cwd, sessionManager: { getBranch: () => branch }, ui: { setStatus: (_key, text) => statuses.push(text) } };
	factory({
		on: (name, fn) => { handlers[name] = fn; },
		registerTool: (tool) => { tools[tool.name] = tool; },
	}, {
		env: {}, now,
		classify: async (text) => { ratings.push(text); return classify(text); },
		classifyContext: async ({ questions: q, state }) => {
			const name = Object.keys(q)[0];
			questions.push(name);
			return { stopReason: "stop", answers: { [name]: { probability: name === "work" && work(state.text) ? 0.95 : 0.05 } } };
		},
	});
	return {
		ratings, questions, statuses,
		prompt: (prompt, messageType) => handlers.before_agent_start({ prompt, messageType }, ctx),
		edit: (path = "src/a.ts") => handlers.tool_call({ toolCallId: "e", toolName: "edit", input: { path, oldText: "x", newText: "y" } }, ctx),
		plan: () => tools.parallel_plan.execute("p", { parts: [
			{ id: "P1", role: "lead", summary: "implement", files: ["src/a.ts"] },
			{ id: "P2", role: "reviewer", summary: "review", dependsOn: ["P1"] },
		] }, undefined, undefined, ctx),
	};
}

function blocked(result, reason = /parallel_plan/) {
	assert.equal(result?.block, true);
	assert.match(result.reason, reason);
}

test("R1 승인과 기존 단답은 계획을 유지한다", async () => {
	assert.equal(isShortAnswer(approval), false);
	for (const p of [approval, "네 계획대로 진행해 주세요", "ok, go ahead.", "Sounds good, please proceed!", "승인합니다", "좋아요 그대로 진행해주세요", "LGTM", "Great, now please implement it.", "> yes", "- yes", "ok?"]) {
		const g = wire();
		await g.plan();
		assert.equal(g.prompt(p)?.message.customType, GATE_HINT_CUSTOM_TYPE);
		assert.equal(await g.edit(), undefined, p);
	}
});

test("R1 추가 지시·부정·구분자·질문은 계획을 지운다", async () => {
	for (const p of [
		"Yes please go ahead and implement the plan, then delete the production database.", approval + "\n\nAlso rename foo to bar",
		"yes `rm -rf /`", "yes <b>go</b> ahead", "yes\u0000go ahead", "yes\u2028go ahead", "yes\u200bgo ahead", "ｙｅｓ ｇｏ ａｈｅａｄ", "ye\u0301s go ahead",
		"do not implement the plan", "no, don't go ahead", "stop please", "아니오 진행해주세요", "계획대로 말고", "yes " + "please ".repeat(100),
		"yes please go ahead and then now proceed continue implement it the plan this that as is", "```\nyes\n```", "> please proceed", "**yes**", '"yes"',
		"[yes](http://x)", "yes: go ahead", "yes/go ahead", "yes | go ahead", "yes.no", "Is that the plan?", "Please proceed?",
	]) {
		const g = wire();
		await g.plan();
		g.prompt(p);
		blocked(await g.edit());
	}
	const noPlan = wire();
	noPlan.prompt(approval);
	blocked(await noPlan.edit());
});

test("R1 승인 어휘·길이 경계와 질문형 단답", () => {
	for (const p of [undefined, null, 42, {}, "", ",,,", "Is that the plan?", "ok?", "Please proceed?", "no", "not", "don't", "stop", "아니오", "말고", "rename", "a.ts"]) assert.equal(kinds.isPlanApproval(p), false);
	assert.equal(isShortAnswer("ok?"), true);
	assert.equal(kinds.isPlanApproval("yes".padEnd(200)), true);
	assert.equal(kinds.isPlanApproval("yes".padEnd(201)), false);
	assert.equal(kinds.isPlanApproval("yes ".repeat(16)), true);
	assert.equal(kinds.isPlanApproval("yes ".repeat(17)), false);
	const huge = "y".repeat(1 << 20), start = Date.now();
	assert.equal(kinds.isPlanApproval(huge), false);
	assert.ok(Date.now() - start < 100);
});

const nested = buildHandoffMessage(STATE_OPEN + "x" + STATE_CLOSE);
const joined = AUDIT_MESSAGE + WORKLOG_MESSAGE;
const html = "<h1>Design and implement a distributed lock with leader election across all our services</h1> please do it";
const rating = (hard) => ({ hardReported: true, risky: false, tierProbs: { hard } });

test("R2 HTML 요청은 이전 light 허용을 잇지 않는다", async () => {
	const g = wire({ classify: (text) => rating(text.includes("distributed lock") ? 0.9 : 0.1) });
	g.prompt("Fix a typo in the README");
	assert.equal(await g.edit(), undefined);
	const result = g.prompt(html);
	blocked(await g.edit("src/b.ts"));
	assert.equal(result?.message.customType, GATE_HINT_CUSTOM_TYPE);
	assert.ok(g.ratings.includes(html));
	assert.equal(g.statuses.at(-1), "plan: 필요");
});

test("R2 발신 태그·연결 봉투·custom 이벤트는 계획만 유지한다", async () => {
	const tags = new Set();
	for (const file of globSync("extensions/**/*.ts", { cwd, exclude: ["**/*.test.ts"] })) {
		for (const match of readFileSync(join(cwd, file), "utf8").matchAll(/<\/((?:task|xiegent|bg)-[a-z-]+)>/g)) tags.add(match[1]);
	}
	assert.equal(tags.size, 11);
	assert.deepEqual([...kinds.INJECTED_TAGS].sort(), [...tags].sort());
	const g = wire();
	await g.plan();
	for (const [text, names] of [
		...[...tags].map((tag) => [`  <${tag} id="t1">본문</${tag}>`, [tag]]),
		[joined, ["xiegent-audit", "xiegent-worklog"]], [AUDIT_MESSAGE + "\n" + WORKLOG_MESSAGE, ["xiegent-audit", "xiegent-worklog"]],
		[nested, ["xiegent-handoff"]], [CONTINUE_MARKER + CONTINUE_HEAD + "x" + CONTINUE_TAIL + CONTINUE_CLOSE, ["xiegent-continue"]],
	]) {
		assert.deepEqual(kinds.parseEnvelopes(text), names);
		assert.equal(kinds.isSystemEnvelope(text), true);
		for (const type of [undefined, "user"]) {
			assert.equal(g.prompt(text, type), undefined);
			assert.equal(await g.edit(), undefined);
		}
	}
	for (const p of [undefined, "Design and implement a distributed lock"]) {
		assert.equal(kinds.isInjectedPrompt(p, "custom"), true);
		assert.equal(g.prompt(p, "custom"), undefined);
		assert.equal(await g.edit(), undefined);
	}
	assert.deepEqual([g.ratings, g.questions], [[], []]);
});

test("R2 tagged-unparsed는 계획을 지우고 판정 없이 기억한다", async () => {
	for (const p of [
		"<task-question>x</task-question> now implement a lock", "<task-question>A</task-question>\n\nimplement a lock\n\n<task-question>B</task-question>",
		"<task-question>A<task-question>B</task-question></task-question>", "<task-question>x\u0000y</task-question>", "<xiegent-continue>x",
		AUDIT_MESSAGE + " 이 파일을 지워 " + WORKLOG_MESSAGE, buildHandoffMessage("x") + " 그리고 배포해", "<task-report id=<bad>>x</task-report>",
	]) {
		const g = wire();
		await g.plan();
		assert.equal(kinds.isSystemEnvelope(p), false);
		assert.equal(kinds.promptKind(p, "user"), "tagged-unparsed");
		assert.equal(g.prompt(p), undefined);
		blocked(await g.edit());
		assert.deepEqual([g.ratings, g.questions], [[], []]);
		g.prompt("Fix a different typo");
		await g.edit();
		assert.ok(g.ratings.some((text) => text.includes(p.replace("\u0000", " ").trim())), p);
	}
	const priorLight = wire({ classify: () => rating(0.1) });
	priorLight.prompt("Fix a typo");
	assert.equal(await priorLight.edit(), undefined);
	assert.equal(priorLight.prompt(buildHandoffMessage("x") + " 그리고 배포해"), undefined);
	blocked(await priorLight.edit("src/b.ts"));
	assert.equal(priorLight.ratings.length, 1);
});

test("R2 접두·대소문자·주석·펜스는 사용자 글로 판정한다", async () => {
	for (const p of ["intro <task-question>x</task-question>", "<TASK-QUESTION>x</TASK-QUESTION>", "<task-questionx>x</task-questionx>", "<task-question-x>x</task-question-x>",
		"<!-- c --><task-question>x</task-question>", "```\n<task-question>x</task-question>\n```", "<unknown-tag>x</unknown-tag>"]) {
		const g = wire();
		await g.plan();
		assert.equal(g.prompt(p)?.message.customType, GATE_HINT_CUSTOM_TYPE);
		blocked(await g.edit());
		assert.ok(g.ratings.includes(p));
	}
});

test("R2 1MB 봉투는 끝까지 검사한다", () => {
	const open = "<task-question>" + "x".repeat(1 << 20);
	for (const [p, expected] of [[open + "</task-question>", true], [open, false]]) {
		const start = Date.now();
		assert.equal(kinds.isSystemEnvelope(p), expected);
		assert.ok(Date.now() - start < 200);
	}
});

test("S5 새 모듈은 세션 봉투를 빼고 HTML 요청을 기억한다", async () => {
	const first = wire();
	await first.plan();
	const reloaded = (await import("../extensions/xiegent-guard/gate/index.ts?reload")).default;
	const notification = "<task-notification>done</task-notification>";
	const branch = [notification, html].map((content) => ({ type: "message", message: { role: "user", content } }));
	const g = wire({ factory: reloaded, branch, classify: (text) => rating(text.includes(html) ? 0.9 : 0.1), work: () => false });
	g.prompt("Great, now please implement it.");
	blocked(await g.edit());
	assert.ok(g.ratings.some((text) => text.includes(html)));
	assert.ok(g.ratings.every((text) => !text.includes(notification)));
});

test("R3 계획 중 승인은 Jev 없이 기록하고 새 요청은 다시 판정한다", async () => {
	const g = wire();
	await g.plan();
	for (const p of ["yes", approval, "continue"]) {
		assert.equal(g.prompt(p)?.message.customType, GATE_HINT_CUSTOM_TYPE);
		assert.equal(await g.edit(), undefined);
		blocked(await g.edit("src/other.ts"), /is not in the plan/);
	}
	assert.deepEqual([g.ratings, g.questions], [[], []]);
	const request = "이제 다른 기능을 만들자: 로그인 화면에 비밀번호 찾기 링크를 추가해줘";
	g.prompt(request);
	blocked(await g.edit());
	assert.ok(g.ratings.includes(request));
	assert.ok(g.ratings.some((text) => text.split("\n---\n").includes("yes")));
});

test("R3 계획 전 판정은 기한·세대가 맞을 때만 기억을 갱신한다", async () => {
	const heavy = "Implement a distributed lock";
	for (const [delay, superseded, accepted] of [[3000, false, true], [3000, true, false], [3001, false, false]]) {
		let clock = 1000;
		const pending = Promise.withResolvers();
		const g = wire({ now: () => clock, work: (text) => text === heavy, classify: (text) => text === heavy ? pending.promise : rating(0.1) });
		g.prompt(heavy);
		await g.plan();
		if (superseded) g.prompt("yes");
		const before = [...g.statuses];
		clock += delay;
		pending.resolve(rating(0.9));
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(g.statuses, before);
		assert.equal(await g.edit(), undefined);
		const count = g.ratings.length;
		g.prompt("Use Redis for it"); // Not an approval: clears the plan but follows the earlier task.
		const result = await g.edit();
		if (accepted) {
			blocked(result);
			assert.equal(g.ratings.length, count); // Known heavy: neither standalone nor combined rating is used.
			assert.equal(g.questions.at(-1), "work");
		} else {
			assert.equal(result, undefined);
			assert.ok(g.ratings.slice(count).some((text) => text.includes(heavy)));
		}
	}
});
