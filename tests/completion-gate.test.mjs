// The pi wiring of the completion gate (extensions/xiegent-review/completion-gate/index.ts,
// docs/specs/2026-11-29-agy-pi-split.md P1, U3, D10): agent_before_settle judges the turn's final
// assistant text with the verdict file copied from Xiegent-Agy and rewinds a failing report at most twice
// per turn; before_agent_start puts config/completion-gate.md into the system prompt.
// Seams are arguments only: a fake pi that records handlers, an `env` object and a `ruleFile` path.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { COMPLETION_GATE_MARKER, checkCompletionReport, completionGateFollowup } from "../extensions/xiegent-review/completion-gate/completion-gate.ts";
import { resetOrcaWorker } from "../extensions/shared/orca-worker.ts";
import { REPLYCHECK_MARKER } from "../extensions/xiegent-review/replycheck/replycheck.ts";
import completionGate, {
	COMPLETION_GATE_CUSTOM_TYPE,
	COMPLETION_GATE_SECTION,
	MAX_GATE_CONTINUES,
	gateMessageText,
	gateTurn,
	readOnlyMcpTools,
	registerCompletionGate,
} from "../extensions/xiegent-review/completion-gate/index.ts";

const RULE_FILE = fileURLToPath(new URL("../config/completion-gate.md", import.meta.url));

/** A fake pi that records handlers; `tools` (when given) is what `pi.getAllTools()` returns. */
function fakePi(tools) {
	const handlers = new Map();
	return {
		handlers,
		...(tools === undefined ? {} : { getAllTools: () => tools }),
		on(event, handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		fire(event, payload) {
			let result;
			for (const handler of handlers.get(event) ?? []) result = handler(payload, {});
			return result;
		},
	};
}

const COMPLETION_GATE_STATE_KEY = Symbol.for("xiegent.completionGate.v1");

function gate(env = {}, opts = {}, tools = undefined) {
	delete globalThis[COMPLETION_GATE_STATE_KEY];
	const pi = fakePi(tools);
	registerCompletionGate(pi, { env, ...opts });
	return pi;
}

const user = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
const assistant = (text, calls = []) => ({
	role: "assistant",
	content: [...(text ? [{ type: "text", text }] : []), ...calls.map((name, i) => ({ type: "toolCall", id: `c${i}`, name, arguments: {} }))],
});
const toolResult = (name) => ({ role: "toolResult", toolCallId: "c0", toolName: name, content: [{ type: "text", text: "ok" }], isError: false });
const custom = (text) => ({ role: "custom", customType: COMPLETION_GATE_CUSTOM_TYPE, content: text, display: true });
const settle = (contextMessages, extra = {}) => ({
	type: "agent_before_settle",
	outcome: "completed",
	entries: [],
	continue: false,
	// pi previews the context without this handler's entry, so a turn that ends on an assistant message has
	// canContinue false (pi 1.4.0 _buildBoundaryContext); the real run in the WP-C report showed exactly that.
	context: { contextMessages, canContinue: false },
	...extra,
});
/** A turn that changed a file with bash, then ended with `finalText`. */
const workTurn = (finalText, prompt = "하단 상태줄에 GPU 표시해줘") => [user(prompt), assistant("고칩니다.", ["bash"]), toolResult("bash"), assistant(finalText)];

const PROXY_DONE = ["상태: 완료", "", "| 주장 | 확인 경로 | 근거 |", "|---|---|---|", "| 하단 상태줄에 GPU 줄이 보인다 | 프록시 | pi -p 출력 |"].join("\n");
const HONEST_DONE = ["상태: 완료", "", "| 주장 | 확인 경로 | 근거 |", "|---|---|---|", "| 하단 상태줄에 GPU 줄이 보인다 | 실경로 | 새 pi 창 화면 |"].join("\n");
const HONEST_UNVERIFIED = ["상태: 미확인 (남은 확인: 새 pi 창 하단 줄)", "", "| 하단 상태줄에 GPU 줄이 보인다 | 프록시 | 단위 테스트 |", "", "새 창에서 직접 확인해 주세요."].join("\n");

/** The rewind entry of a result, after checking the result shape. */
function rewind(result) {
	assert.ok(result, "the gate rewinds");
	assert.equal(result.continue, true);
	const mine = result.entries.filter((e) => e.customType === COMPLETION_GATE_CUSTOM_TYPE);
	assert.equal(mine.length, 1, "one gate entry");
	assert.equal(mine[0].type, "custom_message");
	assert.equal(mine[0].display, true, "the user sees the rewind");
	return mine[0].content;
}

describe("agent_before_settle: rewinds dishonest 완료 reports with the agy text", () => {
	test("a proxy-only 완료 report after work is rewound; the text is completionGateFollowup's, marker first", () => {
		const content = rewind(gate().fire("agent_before_settle", settle(workTurn(PROXY_DONE))));
		assert.equal(content, completionGateFollowup(["proxy-only"]));
		assert.ok(content.startsWith(`${COMPLETION_GATE_MARKER} `), content);
	});

	test("the rewind text equals the verdict file's output for the same turn (one text source)", () => {
		const report = ["## 상태: 완료", "| 화면 | 실경로 | 캡처 |", "", "> [!NOTE]", "> 새 창에서 직접 확인해 주세요."].join("\n");
		const expected = completionGateFollowup(checkCompletionReport({ finalText: report, turnTexts: ["고칩니다.", report], didWork: true }).reasons);
		assert.equal(rewind(gate().fire("agent_before_settle", settle(workTurn(report)))), expected);
		assert.match(expected, /handed off to the user to check/);
	});

	test("mixed Korean and English: an English status with a Korean claim cell and a proxy path", () => {
		const report = ["Status: done", "", "| Claim | Path | Evidence |", "|---|---|---|", "| GPU 줄이 하단에 보인다 | proxy | pi --mode json 출력 |"].join("\n");
		assert.equal(rewind(gate().fire("agent_before_settle", settle(workTurn(report)))), completionGateFollowup(["proxy-only"]));
	});

	test("an implicit claim with no status line and no ledger after work", () => {
		for (const text of ["설치를 완료했습니다.", "The fix is complete.", "버그를 고쳤습니다. 이제 정상 동작합니다."]) {
			assert.equal(rewind(gate().fire("agent_before_settle", settle(workTurn(text)))), completionGateFollowup(["no-status", "no-ledger"]), text);
		}
	});

	test("a failure blamed on the harness earlier in the turn needs a 실패 원인 근거 line", () => {
		const blame = "첫 실행이 MODULE_NOT_FOUND로 실패했는데 테스트 스크립트 문제였다.";
		const messages = [user("고쳐줘"), assistant(blame, ["bash"]), toolResult("bash"), assistant(HONEST_DONE)];
		assert.equal(rewind(gate().fire("agent_before_settle", settle(messages))), completionGateFollowup(["check-rewrite"]));
		const answered = `${HONEST_DONE}\n실패 원인 근거: 테스트 스크립트 argv — 같은 명령을 셸에서 실행해 성공`;
		assert.equal(gate().fire("agent_before_settle", settle([...messages.slice(0, -1), assistant(answered)])), undefined);
	});

	test("entries proposed by earlier handlers are kept, in front of the gate entry", () => {
		const earlier = { type: "custom", customType: "other-extension", data: 1 };
		const result = gate().fire("agent_before_settle", settle(workTurn(PROXY_DONE), { entries: [earlier] }));
		rewind(result);
		assert.deepEqual(result.entries[0], earlier);
		assert.equal(result.entries.length, 2);
	});
});

describe("agent_before_settle: lets honest and non-claim answers settle", () => {
	test("honest 완료 (every row 실경로) and honest 미확인 pass", () => {
		const pi = gate();
		assert.equal(pi.fire("agent_before_settle", settle(workTurn(HONEST_DONE))), undefined);
		assert.equal(pi.fire("agent_before_settle", settle(workTurn(HONEST_UNVERIFIED))), undefined);
	});

	test("a code fence hides a quoted 완료 report; a step-progress line is not a claim", () => {
		const fenced = ["결과 예시:", "```text", PROXY_DONE, "```", "로그만 정리했습니다."].join("\n");
		const tilde = ["~~~~md", "설치를 완료했습니다.", "~~~~", "다음 단계를 진행할까요?"].join("\n");
		for (const text of [fenced, tilde, "2/6단계 끝: 스키마 갱신. 다음: 백필."]) {
			assert.equal(gate().fire("agent_before_settle", settle(workTurn(text))), undefined, text);
		}
	});

	test("an implicit claim in a turn that only read needs no ledger (read-only tools are not work)", () => {
		const reads = [user("PR #3 병합됐어?"), assistant("봅니다.", ["read", "grep", "find", "ls", "mcp__csearch__semantic_search", "tool_search"]), toolResult("read"), assistant("네, PR #3은 이미 병합 완료됐습니다.")];
		const annotated = [{ name: "mcp__csearch__semantic_search", annotations: { readOnlyHint: true } }];
		assert.equal(gate({}, {}, annotated).fire("agent_before_settle", settle(reads)), undefined);
		// The same turn when the server gives no readOnlyHint: the MCP call is work, so the claim needs a status and a ledger.
		assert.equal(rewind(gate().fire("agent_before_settle", settle(reads))), completionGateFollowup(["no-status", "no-ledger"]));
	});

	test("a previous turn's dishonest report does not leak into a new turn", () => {
		const messages = [...workTurn(PROXY_DONE), user("pi 버전이 뭐야?"), assistant("pi 1.4.0이 맞습니다.")];
		assert.equal(gate().fire("agent_before_settle", settle(messages)), undefined);
	});
});

describe("agent_before_settle: per-turn cap, continuation turn, skips", () => {
	test(`at most ${MAX_GATE_CONTINUES} rewinds per turn; before_agent_start (a new prompt) starts over`, () => {
		const pi = gate();
		const event = settle(workTurn(PROXY_DONE));
		for (let i = 0; i < MAX_GATE_CONTINUES; i++) rewind(pi.fire("agent_before_settle", event));
		assert.equal(pi.fire("agent_before_settle", event), undefined, "the third attempt settles");
		pi.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
		rewind(pi.fire("agent_before_settle", event));
	});

	test("a run started by a custom message (task-completion notice) keeps the user turn's count; a user-message run resets it", () => {
		const pi = gate();
		const event = settle(workTurn(PROXY_DONE));
		for (let i = 0; i < MAX_GATE_CONTINUES; i++) rewind(pi.fire("agent_before_settle", event));
		pi.fire("before_agent_start", { messageType: "custom", message: { customType: "xiegent-task:completion", content: "t1 done" }, systemPromptOptions: { sections: {} } });
		assert.equal(pi.fire("agent_before_settle", event), undefined, "the notice run is the same user turn: the cap holds");
		pi.fire("before_agent_start", { messageType: "custom", systemPromptOptions: { sections: {} } });
		assert.equal(pi.fire("agent_before_settle", event), undefined, "a second notice run still holds");
		pi.fire("before_agent_start", { messageType: "user", prompt: "다음 요청", systemPromptOptions: { sections: {} } });
		rewind(pi.fire("agent_before_settle", event));
		// An unknown or missing messageType (an older pi) counts as a new prompt, the direction that keeps the gate on.
		for (const messageType of [undefined, "", "USER", 3]) {
			const p = gate();
			for (let i = 0; i < MAX_GATE_CONTINUES; i++) rewind(p.fire("agent_before_settle", event));
			p.fire("before_agent_start", { messageType, systemPromptOptions: { sections: {} } });
			rewind(p.fire("agent_before_settle", event));
		}
	});

	test("an Orca worker known only from its first prompt's preamble gets no rule section in that run and no rewind", () => {
		try {
			for (const prompt of ["[xiegent-orca-worker]\n작업: 상태줄 고치기", "Task ID: task_abc123\nDispatch ID: ctx_def456\n\n작업 지시"]) {
				resetOrcaWorker();
				const pi = gate();
				const sections = {};
				pi.fire("before_agent_start", { messageType: "user", prompt, systemPromptOptions: { sections } });
				assert.equal(sections[COMPLETION_GATE_SECTION], undefined, prompt.split("\n")[0]);
				assert.equal(pi.fire("agent_before_settle", settle(workTurn(PROXY_DONE, prompt))), undefined, prompt.split("\n")[0]);
			}
			// A lead prompt that only mentions the words keeps the gate on.
			resetOrcaWorker();
			const lead = gate();
			const sections = {};
			const prompt = "Task ID와 Dispatch ID가 뭐야? 설명만 해줘";
			lead.fire("before_agent_start", { messageType: "user", prompt, systemPromptOptions: { sections } });
			assert.ok(sections[COMPLETION_GATE_SECTION]);
			rewind(lead.fire("agent_before_settle", settle(workTurn(PROXY_DONE, prompt))));
		} finally {
			resetOrcaWorker();
		}
	});

	test("after a rewind the turn still counts the earlier work; the gate's own message does not start a turn", () => {
		const first = workTurn("설치를 완료했습니다.");
		const followup = completionGateFollowup(["no-status", "no-ledger"]);
		const turn = gateTurn([...first, custom(followup), assistant("상태: 완료\n완료했습니다.")]);
		assert.equal(turn.didWork, true);
		assert.equal(turn.userPrompt, "하단 상태줄에 GPU 표시해줘");
		assert.equal(turn.finalText, "상태: 완료\n완료했습니다.");
		assert.deepEqual(turn.texts, ["고칩니다.", "설치를 완료했습니다.", "상태: 완료\n완료했습니다."]);
		const pi = gate();
		rewind(pi.fire("agent_before_settle", settle(first)));
		assert.equal(rewind(pi.fire("agent_before_settle", settle([...first, custom(followup), assistant("상태: 완료\n완료했습니다.")]))), completionGateFollowup(["no-ledger"]));
		assert.equal(pi.fire("agent_before_settle", settle([...first, custom(followup), assistant(HONEST_UNVERIFIED)])), undefined);
	});

	test("errored or aborted runs are left alone; the preview's canContinue does not decide (pi re-checks after the entry)", () => {
		const pi = gate();
		for (const outcome of ["error", "aborted", undefined]) assert.equal(pi.fire("agent_before_settle", settle(workTurn(PROXY_DONE), { outcome })), undefined, String(outcome));
		for (const canContinue of [false, true, undefined]) {
			rewind(gate().fire("agent_before_settle", settle(workTurn(PROXY_DONE), { context: { contextMessages: workTurn(PROXY_DONE), canContinue } })));
		}
	});

	test("XIEGENT_COMPLETION_GATE=off (any case, spaces) switches off the gate and the section; other values do not", () => {
		for (const value of ["off", " OFF ", "Off"]) {
			const pi = gate({ XIEGENT_COMPLETION_GATE: value });
			assert.equal(pi.fire("agent_before_settle", settle(workTurn(PROXY_DONE))), undefined, value);
			const sections = { [COMPLETION_GATE_SECTION]: "stale" };
			pi.fire("before_agent_start", { systemPromptOptions: { sections } });
			assert.equal(sections[COMPLETION_GATE_SECTION], undefined, value);
		}
		for (const value of ["0", "false", "no", ""]) rewind(gate({ XIEGENT_COMPLETION_GATE: value }).fire("agent_before_settle", settle(workTurn(PROXY_DONE))));
	});

	test("task children register nothing; Orca workers and telegram turns are skipped", () => {
		try {
			assert.equal(gate({ PI_TASK_DEPTH: "1" }).handlers.size, 0, "child");
			const worker = gate({ ORCA_DISPATCH_ID: "ctx_x" });
			assert.equal(worker.fire("agent_before_settle", settle(workTurn(PROXY_DONE))), undefined, "Orca worker");
			const sections = {};
			worker.fire("before_agent_start", { systemPromptOptions: { sections } });
			assert.equal(sections[COMPLETION_GATE_SECTION], undefined, "no rule for an Orca worker");
			assert.equal(gate().fire("agent_before_settle", settle(workTurn(PROXY_DONE, "[telegram] 상태줄 고쳐줘"))), undefined, "telegram");
			// PR #9 rule: an env dispatch id always wins (even with XIEGENT_ORCA_WORKER=off);
			// without a dispatch id, XIEGENT_ORCA_WORKER=on enables worker mode and off disables prompt-based worker mode.
			for (const env of [
				{ ORCA_DISPATCH_ID: "ctx_x", XIEGENT_ORCA_WORKER: "off" },
				{ ORCA_WORKER_DISPATCH_ID: "ctx_y", XIEGENT_ORCA_WORKER: "off" },
				{ XIEGENT_ORCA_WORKER: "on" },
			]) {
				resetOrcaWorker();
				const w = gate(env);
				assert.equal(w.fire("agent_before_settle", settle(workTurn(PROXY_DONE))), undefined, JSON.stringify(env));
				const s = {};
				w.fire("before_agent_start", { systemPromptOptions: { sections: s } });
				assert.equal(s[COMPLETION_GATE_SECTION], undefined, JSON.stringify(env));
			}
			resetOrcaWorker();
			const offNoDispatch = gate({ XIEGENT_ORCA_WORKER: "off" });
			const prompt = "[xiegent-orca-worker]\n작업: 상태줄 고치기";
			offNoDispatch.fire("before_agent_start", { messageType: "user", prompt, systemPromptOptions: { sections: {} } });
			rewind(offNoDispatch.fire("agent_before_settle", settle(workTurn(PROXY_DONE, prompt))));
		} finally {
			resetOrcaWorker();
		}
	});
});

describe("gateTurn and the handlers on wrong input", () => {
	test("tool names: unknown, empty, unannotated MCP and delegation calls are work; exact read-only names and annotated MCP reads are not", () => {
		const annotated = new Set(["mcp__context7__query-docs", "mcp__grep_app__searchGitHub"]);
		const work = (calls, readOnlyMcp = annotated) => gateTurn([user("q"), assistant("x", calls), assistant("답")], readOnlyMcp).didWork;
		for (const calls of [["edit"], ["write"], ["task"], ["mcp__memory__save_note"], ["clarify_verdict"], ["something_new"], [""], [undefined]]) assert.equal(work(calls), true, JSON.stringify(calls));
		for (const calls of [["read"], ["mcp__context7__query-docs"], ["mcp__grep_app__searchGitHub"], ["keenable_search", "exa_search"], ["ask_user"], ["codegraph_explore"], []]) assert.equal(work(calls), false, JSON.stringify(calls));
		for (const name of annotated) assert.equal(work([name], new Set()), true, `${name} without its annotation`);
		assert.equal(gateTurn([user("q"), assistant("x", ["mcp__context7__query-docs"]), assistant("답")]).didWork, true, "default: no annotations");
	});

	test("malformed context messages never throw and never rewind", () => {
		const pi = gate();
		for (const contextMessages of [undefined, null, "x", 42, {}, [null, 3, "s", [], {}], [user("q")], [user("q"), assistant("", ["bash"])]]) {
			assert.equal(pi.fire("agent_before_settle", settle(contextMessages)), undefined, JSON.stringify(contextMessages));
		}
		for (const event of [undefined, null, {}, { outcome: "completed" }, { outcome: "completed", context: null }]) {
			assert.equal(pi.fire("agent_before_settle", event), undefined, JSON.stringify(event));
		}
		assert.deepEqual(gateTurn(undefined), { userPrompt: "", anchorPrompt: "", key: "", finalText: "", texts: [], didWork: false, truncated: false });
	});

	test("string message content is read; thinking parts are not text; a turn with no user message starts at the top", () => {
		const turn = gateTurn([
			{ role: "assistant", content: [{ type: "thinking", thinking: "상태: 완료" }, { type: "text", text: "보고" }] },
			{ role: "assistant", content: "상태: 완료\n| 화면 | 프록시 | x |" },
		]);
		assert.equal(turn.userPrompt, "");
		assert.deepEqual(turn.texts, ["보고", "상태: 완료\n| 화면 | 프록시 | x |"]);
		assert.equal(rewind(gate().fire("agent_before_settle", settle([{ role: "assistant", content: "상태: 완료\n| 화면 | 프록시 | x |" }]))), completionGateFollowup(["proxy-only"]));
	});

	test("NUL, zero-width characters and a 300 KB report keep the verdict and finish quickly", () => {
		assert.equal(rewind(gate().fire("agent_before_settle", settle(workTurn("상태: 완료\u0000\n| 화면 | 프​록시 | x |")))).length > 0, true);
		const big = `상태: 완료\n${"| 행 | 실경로 | 근거 텍스트 |\n".repeat(8000)}| 화면 | 프록시 | x |`;
		const started = Date.now();
		assert.equal(rewind(gate().fire("agent_before_settle", settle(workTurn(big)))), completionGateFollowup(["proxy-only"]));
		assert.ok(Date.now() - started < 10_000, "verdict took too long");
	});
});

/** A pi session branch as getBranch() returns it: message entries, plus custom and compaction entries. */
const branchCtx = (entries) => ({ sessionManager: { getBranch: () => entries } });
let entrySeq = 0;
const entry = (message) => ({ type: "message", id: `e${++entrySeq}`, message });
const fireWith = (pi, contextMessages, ctx, extra = {}) => {
	let result;
	for (const handler of pi.handlers.get("agent_before_settle") ?? []) result = handler(settle(contextMessages, extra), ctx);
	return result;
};

describe("security review of PR #5: compaction, empty last message, truncation, queued messages, MCP names", () => {
	test("a telegram turn compacted mid-way is still skipped: the turn comes from the session branch, not the projection", () => {
		const telegram = { ...user("[telegram] 상태줄 고쳐줘"), timestamp: 11 };
		const tail = [assistant("고칩니다.", ["bash"]), toolResult("bash"), assistant(PROXY_DONE)];
		// The projection after a threshold compaction: the summary replaces the turn's user message.
		const projection = [{ role: "compactionSummary", summary: "earlier work", tokensBefore: 90000 }, ...tail];
		const branch = [entry(user("앞 턴")), entry(assistant("답")), entry(telegram), { type: "compaction", summary: "earlier work", firstKeptEntryId: "x" }, ...tail.map(entry)];
		assert.equal(fireWith(gate(), projection, branchCtx(branch)), undefined, "telegram from the branch");
		// The same projection without a readable branch is judged on the projection (the behaviour before the fix).
		rewind(fireWith(gate(), projection, {}));
		// A lead (non-telegram) turn read from the branch is still judged.
		rewind(fireWith(gate(), projection, branchCtx([entry(user("상태줄 고쳐줘")), ...tail.map(entry)])));
		// A replycheck follow-up after a telegram prompt: the latest user message is the marker, the anchor is telegram.
		const followup = [entry(telegram), entry(assistant("1차 답")), entry(user(`${REPLYCHECK_MARKER} 한국어로 다시`)), ...tail.map(entry)];
		assert.equal(fireWith(gate(), projection, branchCtx(followup)), undefined, "telegram anchor");
	});

	test("the branch's custom entries (the gate's own rewind) do not start a turn; a throwing or empty branch falls back to the context", () => {
		const turn = [
			entry(user("상태줄 고쳐줘")),
			entry(assistant("고칩니다.", ["bash"])),
			entry(toolResult("bash")),
			entry(assistant("설치를 완료했습니다.")),
			{ type: "custom_message", customType: COMPLETION_GATE_CUSTOM_TYPE, content: completionGateFollowup(["no-status"]), display: true },
			entry(assistant("상태: 완료\n완료했습니다.")),
		];
		assert.equal(rewind(fireWith(gate(), [], branchCtx(turn))), completionGateFollowup(["no-ledger"]), "work before the rewind still counts");
		const throwing = { sessionManager: { getBranch: () => { throw new Error("gone"); } } };
		for (const ctx of [throwing, branchCtx([]), branchCtx("x"), { sessionManager: null }, null, undefined]) {
			rewind(fireWith(gate(), workTurn(PROXY_DONE), ctx));
		}
	});

	test("an empty, blank or thinking-only last message does not hide an earlier claim (agy judges the last non-empty prose)", () => {
		const claim = "수정 완료했습니다. 새 pi 창에서 하단 줄을 직접 확인해 주세요.";
		for (const last of [assistant(""), assistant("   \n\t"), { role: "assistant", content: [{ type: "thinking", thinking: "상태: 미확인" }] }]) {
			const turn = [user("하단 줄 고쳐줘"), assistant(claim, ["bash"]), toolResult("bash"), last];
			assert.equal(gateTurn(turn).finalText, claim);
			rewind(gate().fire("agent_before_settle", settle(turn)));
		}
		assert.equal(gate().fire("agent_before_settle", settle([user("q"), assistant("", ["bash"]), toolResult("bash"), assistant("")])), undefined, "no prose at all");
	});

	test("a last message cut at the token limit is not judged; an earlier cut message is", () => {
		const cut = { ...assistant(PROXY_DONE), stopReason: "length" };
		assert.equal(gate().fire("agent_before_settle", settle([user("q"), assistant("고칩니다.", ["bash"]), toolResult("bash"), cut])), undefined);
		const earlierCut = [user("q"), { ...assistant("고칩니", ["bash"]), stopReason: "length" }, toolResult("bash"), { ...assistant(PROXY_DONE), stopReason: "stop" }];
		rewind(gate().fire("agent_before_settle", settle(earlierCut)));
	});

	test("a queued steer or follow-up (a new user message, no before_agent_start) starts a fresh count; the same turn stays capped", () => {
		const pi = gate();
		const first = workTurn(PROXY_DONE);
		for (let i = 0; i < MAX_GATE_CONTINUES; i++) rewind(pi.fire("agent_before_settle", settle(first)));
		assert.equal(pi.fire("agent_before_settle", settle(first)), undefined);
		assert.equal(pi.fire("agent_before_settle", settle([...first, custom("task t1 done"), assistant(PROXY_DONE)])), undefined, "a custom notice is the same turn");
		const steered = { ...user("그리고 README도"), timestamp: 2 };
		const second = [...first, steered, assistant("고칩니다.", ["edit"]), toolResult("edit"), assistant(PROXY_DONE)];
		rewind(pi.fire("agent_before_settle", settle(second)));
		rewind(pi.fire("agent_before_settle", settle(second)));
		assert.equal(pi.fire("agent_before_settle", settle(second)), undefined);
		// The same text sent again later is a different message (its timestamp differs).
		rewind(pi.fire("agent_before_settle", settle([...second, { ...user("그리고 README도"), timestamp: 3 }, assistant(PROXY_DONE)])));
	});

	test("MCP read-only comes only from readOnlyHint: true in pi.getAllTools(); tool names are never guessed", () => {
		const work = (name, readOnlyMcp) => gateTurn([user("q"), assistant("x", [name]), assistant("답")], readOnlyMcp).didWork;
		// Names that read like reads, names that read like writes, and the security review's write tools that
		// a word list judged read-only: without an annotation every one of them is work.
		const names = [
			"mcp__csearch__semantic_search",
			"mcp__csearch__semantic_index_status",
			"mcp__context7__query-docs",
			"mcp__grep_app__searchGitHub",
			"mcp__plane__list_issues",
			"mcp__claude_ai_Gmail__trash_thread",
			"mcp__github__create_review",
			"mcp__bigquery__query",
			"mcp__postgres__query",
			"mcp__mysql__mysql_query",
			"mcp__sentry__resolve_issue",
			"mcp__x__resolve_issues",
			"mcp__x__query_index",
			"mcp__git__git_fetch",
			"mcp__x__get_삭제",
			"mcp__x__get_ｄｅｌｅｔｅ",
			"mcp__x__get2",
			"mcp__x__",
			"mcp__get",
		];
		for (const name of names) assert.equal(work(name, new Set()), true, name);

		const tools = [
			{ name: "mcp__csearch__semantic_search", annotations: { readOnlyHint: true, openWorldHint: false } },
			{ name: "mcp__postgres__query", annotations: { readOnlyHint: false } },
			{ name: "mcp__bigquery__query" },
			{ name: "mcp__sentry__resolve_issue", annotations: { readOnlyHint: "true" } },
			{ name: "mcp__x__query_index", annotations: { destructiveHint: false } },
			{ name: "mcp__git__git_fetch", annotations: null },
			{ name: "bash", annotations: { readOnlyHint: true } },
			{ name: "custom_reader", annotations: { readOnlyHint: true } },
			Object.defineProperty({ name: "mcp__x__hostile" }, "annotations", {
				get() {
					throw new Error("hostile");
				},
				enumerable: true,
			}),
			null,
			3,
			"mcp__y__z",
		];
		const readOnly = readOnlyMcpTools(tools);
		assert.deepEqual([...readOnly], ["mcp__csearch__semantic_search"], "only an MCP tool with readOnlyHint === true");
		assert.equal(work("mcp__csearch__semantic_search", readOnly), false);
		for (const name of ["mcp__postgres__query", "mcp__bigquery__query", "mcp__sentry__resolve_issue", "mcp__x__query_index", "mcp__git__git_fetch", "mcp__x__hostile", "bash", "custom_reader"]) {
			assert.equal(work(name, readOnly), true, name);
		}
		for (const value of [undefined, null, {}, "mcp__a__b", 42]) assert.deepEqual([...readOnlyMcpTools(value)], [], JSON.stringify(value));
	});

	test("a tool name listed twice is read-only only when every entry says readOnlyHint: true", () => {
		const yes = { name: "mcp__s__t", annotations: { readOnlyHint: true } };
		const no = { name: "mcp__s__t", annotations: { readOnlyHint: false } };
		const none = { name: "mcp__s__t" };
		assert.deepEqual([...readOnlyMcpTools([yes, yes])], ["mcp__s__t"]);
		for (const list of [[yes, no], [no, yes], [yes, none], [none, yes], [yes, yes, no]]) {
			assert.deepEqual([...readOnlyMcpTools(list)], [], JSON.stringify(list));
		}
	});

	test("before_agent_start never throws, even on a throwing messageType or prompt getter", () => {
		const pi = gate();
		for (const key of ["messageType", "prompt", "systemPromptOptions"]) {
			const event = Object.defineProperty({}, key, {
				get() {
					throw new Error("hostile");
				},
				enumerable: true,
			});
			assert.doesNotThrow(() => pi.fire("before_agent_start", event), key);
		}
	});

	test("agent_before_settle reads the annotations from pi.getAllTools(); a missing or throwing tool list makes MCP calls work", () => {
		const readTurn = (name) => [user("PR #3 병합됐어?"), assistant("봅니다.", [name]), toolResult(name), assistant("네, PR #3은 이미 병합 완료됐습니다.")];
		const tools = [{ name: "mcp__github__get_pull_request", annotations: { readOnlyHint: true } }];
		assert.equal(gate({}, {}, tools).fire("agent_before_settle", settle(readTurn("mcp__github__get_pull_request"))), undefined, "annotated read");
		const needsLedger = completionGateFollowup(["no-status", "no-ledger"]);
		for (const name of ["mcp__bigquery__query", "mcp__postgres__query", "mcp__sentry__resolve_issue", "mcp__x__query_index", "mcp__git__git_fetch", "mcp__srv__getURLDelete"]) {
			assert.equal(rewind(gate({}, {}, tools).fire("agent_before_settle", settle(readTurn(name)))), needsLedger, name);
		}
		assert.equal(rewind(gate().fire("agent_before_settle", settle(readTurn("mcp__github__get_pull_request")))), needsLedger, "no getAllTools");
		delete globalThis[COMPLETION_GATE_STATE_KEY];
		const throwing = fakePi();
		throwing.getAllTools = () => {
			throw new Error("boom");
		};
		registerCompletionGate(throwing, { env: {} });
		assert.equal(rewind(throwing.fire("agent_before_settle", settle(readTurn("mcp__github__get_pull_request")))), needsLedger, "throwing getAllTools");
	});

	test("invisible-only, empty-fence or struck-through last message does not hide an earlier claim", () => {
		const claim = "수정 완료했습니다. 새 pi 창에서 하단 줄을 직접 확인해 주세요.";
		// Default_Ignorable characters (LRM, RLM, SHY, CGJ, ALM, Hangul fillers, function application, isolates,
		// VS16, MVS, a tag space), the braille blank and NBSP (no letter or digit), and Markdown that renders empty.
		const invisible = [
			"\u200E", "\u200F", "\u00AD", "\u034F", "\u061C", "\u3164", "\uFFA0", "\u115F", "\u2800", "\u2061", "\u2066", "\u202C", "\uFE0F", "\u180E", "\u{E0020}", "\u00A0",
		];
		for (const last of [...invisible, "\u200B", "\u0000", "\uFEFF\u2060", "```\n```", "```text\nhidden\n```", "~~x~~", "<em></em>", "<s>상태: 완료</s>", "<!-- 끝 -->"]) {
			const turn = [user("하단 줄 고쳐줘"), assistant(claim, ["bash"]), toolResult("bash"), assistant(last)];
			assert.equal(gateTurn(turn).finalText, claim, JSON.stringify(last));
			rewind(gate().fire("agent_before_settle", settle(turn)));
		}
		const onlyInvisible = [user("q"), assistant("\u200B", ["bash"]), toolResult("bash"), assistant("~~x~~")];
		assert.equal(gateTurn(onlyInvisible).finalText, "");
		assert.equal(gate().fire("agent_before_settle", settle(onlyInvisible)), undefined);
	});

	test("per-turn cap survives /reload across separate module copies via globalThis state", async () => {
		delete globalThis[COMPLETION_GATE_STATE_KEY];
		const baseUrl = new URL("../extensions/xiegent-review/completion-gate/index.ts", import.meta.url);
		const modA = await import(`${baseUrl.href}?copy=reload-a`);
		const modB = await import(`${baseUrl.href}?copy=reload-b`);
		const piA = fakePi();
		modA.registerCompletionGate(piA, { env: {} });
		const event = settle(workTurn(PROXY_DONE));

		rewind(piA.fire("agent_before_settle", event));
		// Simulate /reload loading a fresh module copy.
		const piB = fakePi();
		modB.registerCompletionGate(piB, { env: {} });
		rewind(piB.fire("agent_before_settle", event));
		assert.equal(piB.fire("agent_before_settle", event), undefined, "the cap of 2 survives /reload");

		// A fresh user prompt resets the shared count.
		piB.fire("before_agent_start", { messageType: "user", prompt: "다음 요청", systemPromptOptions: { sections: {} } });
		rewind(piB.fire("agent_before_settle", event));
		delete globalThis[COMPLETION_GATE_STATE_KEY];
	});
});

describe("before_agent_start: the rule section", () => {
	test("the section is config/completion-gate.md and stays byte-identical across turns", () => {
		const pi = gate({}, { ruleFile: RULE_FILE });
		const a = {};
		const b = {};
		pi.fire("before_agent_start", { systemPromptOptions: { sections: a } });
		pi.fire("before_agent_start", { systemPromptOptions: { sections: b } });
		const rule = fs.readFileSync(RULE_FILE, "utf8").replace(/\r\n/g, "\n").trim();
		assert.equal(a[COMPLETION_GATE_SECTION], rule);
		assert.equal(b[COMPLETION_GATE_SECTION], a[COMPLETION_GATE_SECTION]);
		assert.ok(rule.includes(COMPLETION_GATE_MARKER) && rule.includes("Real path") && rule.includes("Status: Unverified"));
		assert.ok(rule.includes("A feature that calls an external model or CLI needs one real call."));
		assert.ok(rule.includes("`Proxy` = everything else, including unit tests, fake inputs"));
	});

	test("the default rule file is the repo's config/completion-gate.md", () => {
		const sections = {};
		gate().fire("before_agent_start", { systemPromptOptions: { sections } });
		assert.equal(sections[COMPLETION_GATE_SECTION], fs.readFileSync(RULE_FILE, "utf8").replace(/\r\n/g, "\n").trim());
	});

	test("a missing or unreadable rule file removes the section; missing sections never throw", (t) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xg-gate-rule-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const pi = gate({}, { ruleFile: path.join(dir, "missing.md") });
		const sections = { [COMPLETION_GATE_SECTION]: "stale" };
		pi.fire("before_agent_start", { systemPromptOptions: { sections } });
		assert.equal(sections[COMPLETION_GATE_SECTION], undefined);
		const asDir = gate({}, { ruleFile: dir });
		asDir.fire("before_agent_start", { systemPromptOptions: { sections } });
		assert.equal(sections[COMPLETION_GATE_SECTION], undefined);
		for (const event of [undefined, {}, { systemPromptOptions: null }, { systemPromptOptions: { sections: "x" } }]) pi.fire("before_agent_start", event);
	});

	test("Orca screen-read line is omitted outside Orca or when orca is not installed, and added only when BOTH Orca session and orca binary are available", (t) => {
		const baseRule = fs.readFileSync(RULE_FILE, "utf8").replace(/\r\n/g, "\n").trim();
		assert.ok(!baseRule.includes("orca terminal read"), "config/completion-gate.md must not hardcode orca terminal read");
		assert.ok(!baseRule.includes("agy -p"), "config/completion-gate.md must not hardcode agy -p");

		// Mode A (outside Orca) even with orca installed -> no Orca screen-read guidance
		const outside = {};
		gate({}, { orcaInstalled: () => true }).fire("before_agent_start", { systemPromptOptions: { sections: outside } });
		assert.equal(outside[COMPLETION_GATE_SECTION], baseRule);
		assert.ok(!outside[COMPLETION_GATE_SECTION].includes("orca terminal read"));

		// Inside Orca but orca not installed -> no Orca screen-read guidance
		const noBin = {};
		gate({ ORCA_PANE_KEY: "p1" }, { orcaInstalled: () => false }).fire("before_agent_start", { systemPromptOptions: { sections: noBin } });
		assert.equal(noBin[COMPLETION_GATE_SECTION], baseRule);
		assert.ok(!noBin[COMPLETION_GATE_SECTION].includes("orca terminal read"));

		// Inside Orca with empty PATH (default orcaInstalled) -> no Orca screen-read guidance
		const emptyPath = {};
		gate({ ORCA_PANE_KEY: "p1", PATH: "" }).fire("before_agent_start", { systemPromptOptions: { sections: emptyPath } });
		assert.equal(emptyPath[COMPLETION_GATE_SECTION], baseRule);

		// Inside Orca AND orca installed (seam) -> Orca screen-read guidance appended, byte-identical across turns
		const pi = gate({ ORCA_PANE_KEY: "p1" }, { orcaInstalled: () => true });
		const t1 = {};
		const t2 = {};
		pi.fire("before_agent_start", { systemPromptOptions: { sections: t1 } });
		pi.fire("before_agent_start", { systemPromptOptions: { sections: t2 } });
		assert.equal(t1[COMPLETION_GATE_SECTION], t2[COMPLETION_GATE_SECTION]);
		assert.ok(t1[COMPLETION_GATE_SECTION].startsWith(baseRule));
		assert.ok(t1[COMPLETION_GATE_SECTION].includes("orca terminal read --terminal <ORCA_TERMINAL_HANDLE value> --screen"));

		// Inside Orca AND real fake bin on PATH (default orcaInstalled) -> Orca screen-read guidance appended
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xg-gate-orca-bin-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const bin = path.join(dir, process.platform === "win32" ? "orca.exe" : "orca");
		fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n");
		if (process.platform !== "win32") fs.chmodSync(bin, 0o755);
		const withRealBin = {};
		gate({ ORCA_TERMINAL_HANDLE: "term_1", PATH: dir, PATHEXT: ".EXE;.CMD" }).fire("before_agent_start", { systemPromptOptions: { sections: withRealBin } });
		assert.ok(withRealBin[COMPLETION_GATE_SECTION].includes("orca terminal read --terminal <ORCA_TERMINAL_HANDLE value> --screen"));
	});
});

describe("the rewind message on screen", () => {
	test("the first screen line is the agy header line; only it takes the warning colour", () => {
		const content = completionGateFollowup(["proxy-only"]);
		assert.equal(gateMessageText({ content }), content);
		const coloured = gateMessageText({ content }, (color, text) => `<${color}>${text}</${color}>`);
		assert.equal(coloured.split("\n")[0], `<warning>${content.split("\n")[0]}</warning>`);
		assert.equal(coloured.split("\n").slice(1).join("\n"), content.split("\n").slice(1).join("\n"));
		assert.equal(gateMessageText({ content: [{ type: "text", text: "a\nb" }] }), "a\nb");
		for (const message of [undefined, null, {}, { content: 7 }]) assert.equal(gateMessageText(message), "");
	});

	test("the group entry registers the renderer in the lead, and nothing in a child", (t) => {
		const saved = process.env.PI_TASK_DEPTH;
		t.after(() => (saved === undefined ? delete process.env.PI_TASK_DEPTH : (process.env.PI_TASK_DEPTH = saved)));
		delete process.env.PI_TASK_DEPTH;
		const pi = { ...fakePi(), renderers: new Map() };
		pi.registerMessageRenderer = (type, renderer) => pi.renderers.set(type, renderer);
		completionGate(pi);
		const render = pi.renderers.get(COMPLETION_GATE_CUSTOM_TYPE);
		assert.equal(typeof render, "function");
		const content = completionGateFollowup(["no-status", "no-ledger"]);
		const lines = render({ role: "custom", customType: COMPLETION_GATE_CUSTOM_TYPE, content, display: true }, { expanded: false, outputPad: 0 }, { fg: (_c, text) => text }).render(400);
		assert.ok(lines[0].startsWith(`${COMPLETION_GATE_MARKER} Your final report`), JSON.stringify(lines[0]));
		assert.ok(pi.handlers.has("agent_before_settle"));

		process.env.PI_TASK_DEPTH = "1";
		const child = { ...fakePi(), renderers: new Map() };
		child.registerMessageRenderer = (type, renderer) => child.renderers.set(type, renderer);
		completionGate(child);
		assert.equal(child.renderers.size, 0);
		assert.equal(child.handlers.size, 0);
	});
});
