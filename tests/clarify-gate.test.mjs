// Tests for the clarify verdict gate (private design notes, R1~R5):
// an explicit run (/clarify or a prompt carrying the marker) stays verdict-pending until the
// assistant text shows a verdict line (`명확한가:` + 예/아니오); the plain auto-injection
// does not make a run pending (2026-12-09). While pending the
// mutating tools (edit/write/mutating bash/implementer task/parallel_plan/ask_user)
// are blocked. Pure logic comes from extensions/xiegent-ux/clarify/gate.ts (no pi
// imports); wiring comes from the default export of index.ts. clarifyExtension
// itself still registers only before_agent_start (see clarify-*.test.mjs).
// Modules are loaded with dynamic import: a failing import must fail the test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE_PATH = path.join(HERE, "..", "extensions", "xiegent-ux", "clarify", "gate.ts");
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-ux", "clarify", "index.ts");

const gate = await import(pathToFileURL(GATE_PATH).href);
const indexModule = await import(pathToFileURL(INDEX_PATH).href);
const {
	VERDICT_RE,
	hasVerdictLine,
	verdictIssue,
	BLOCK_REASON,
	CLARIFY_VERDICT_TOOL,
	emptyGateState,
	armForCommandRun,
	beginRun,
	noteAssistantText,
	hasStreamingVerdictLine,
	noteAssistantTextStreaming,
	noteAssistantDelta,
	beginAssistantText,
	assistantTextOf,
	noteAssistantMessage,
	noteBranch,
	noteVerdictToolCall,
	gateToolCall,
	VERDICT_TOOL_CONFLICT,
	VERDICT_TOOL_FORMAT,
	VERDICT_TOOL_MISMATCH,
	VERDICT_TOOL_NO_SCORE,
	VERDICT_TOOL_OK,
} = gate;

// The exact "Gate check:" sentences for the reason codes the R3 table pins below.
// Written as literals (not readOnlyBlockSentence) so the test disagrees with the code.
const OUTPUT_REDIRECTION_SENTENCE =
	" Gate check: an output redirection into a file. Instead: drop the redirection and read the output directly.";
const SED_WRITE_SENTENCE =
	" Gate check: sed with an option or command that can write files or run commands (such as -i, w, or e). Instead: use sed -n with p only, or the read tool with offset and limit.";

const WORK_REQUEST =
	"설정 화면이 처음 열릴 때 2초 넘게 걸리는 렌더링 지연을 없애줘. " +
	"대상 파일은 src/settings.ts이고, 공개 API는 바꾸지 말고, npm test로 확인해줘.";
// The explicit path (a prompt carrying the marker, as /clarify sends): the only way a run becomes verdict-pending.
// The plain WORK_REQUEST above only gets the hidden injection, which no longer arms the gate.
const MARKED_REQUEST = `${indexModule.CLARIFY_MARKER}\n${WORK_REQUEST}`;

test("B1-1: verdictIssue accepts scored verdict lines that match the verdict", () => {
	assert.equal(typeof verdictIssue, "function", "verdictIssue must be exported");
	for (const text of [
		"명확한가: 예 - 10/10",
		"명확한가：예 - 10/10",
		"명확한가 ： 아니오 - 5/10",
		"**명확한가: 아니오** - 6/10",
		"> 명확한가: 예 - 10/10",
		"### 명확한가: 아니오 - 5/10",
		"명확한가: 아니오 - 0/10",
		"명확한가: 예 (10/10)",
		"명확한가: 아니오 – 3 / 10",
		"명확한가: 예. 10/10",
		"첫 줄\n명확한가: 아니오 - 4/10\n다음 줄",
	]) {
		assert.equal(verdictIssue(text), "ok", `must be ok: ${JSON.stringify(text)}`);
		assert.equal(hasVerdictLine(text), true, `hasVerdictLine must agree: ${JSON.stringify(text)}`);
	}
});

test("B1-2: verdictIssue rejects a line without a score as no-score", () => {
	for (const text of [
		"명확한가: 예",
		"명확한가:예",
		"**명확한가: 예**",
		"명확한가: 예/10",
		"명확한가: 예.",
		"명확한가: 예\n10/10",
		"명확한가: 예 - １０/１０",
		"명확한가: 예 - 10/100",
	]) {
		assert.equal(verdictIssue(text), "no-score", `must be no-score: ${JSON.stringify(text)}`);
		assert.equal(hasVerdictLine(text), false, `hasVerdictLine must reject: ${JSON.stringify(text)}`);
	}
});

// B5-2: 점수와 판정의 일치 검사(스펙 B1 4단계)를 빼고 점수만 보게 바꾸면 이 시험이 실패한다.
test("B1-2: verdictIssue rejects a score that contradicts the verdict as mismatch", () => {
	for (const text of [
		"명확한가: 예 - 9/10",
		"명확한가：예 - 9/10",
		"명확한가: 아니오 - 10/10",
		"명확한가: 아니오 - 11/10",
	]) {
		assert.equal(verdictIssue(text), "mismatch", `must be mismatch: ${JSON.stringify(text)}`);
		assert.equal(hasVerdictLine(text), false, `hasVerdictLine must reject: ${JSON.stringify(text)}`);
	}
});

test("B1-2: verdictIssue reports no-line when no verdict position matches", () => {
	for (const text of ["명확한가: 예시 10/10", "명확한가: 아니오라고 3/10", "명확한가", "", 42, undefined]) {
		assert.equal(verdictIssue(text), "no-line", `must be no-line: ${JSON.stringify(text)}`);
	}
	assert.equal(
		verdictIssue("명확한가: 예 - 9/10 그리고 명확한가: 아니오 - 9/10"),
		"ok",
		"a later valid position wins over an earlier mismatch",
	);
});

test("R2: verdict lines match (예/아니오, spacing and fullwidth colon)", () => {
	assert.ok(VERDICT_RE instanceof RegExp, "VERDICT_RE must be a regex");
	for (const line of [
		"명확한가: 예 - 10/10",
		"명확한가: 아니오 - 6/10",
		"명확한가：예 - 10/10",
		"명확한가 ： 아니오 - 5/10",
		"명확한가:예 - 10/10",
		"첫머리 말고 본문 중간에 있는 명확한가: 아니오 - 4/10 줄도 된다",
	]) {
		assert.equal(hasVerdictLine(line), true, `must match ${JSON.stringify(line)}`);
	}
	// B1: a verdict line without a score is no longer a verdict (B5 근거표 :53).
	assert.equal(hasVerdictLine("명확한가:예"), false, "a verdict line without a score must not match");
});

test("R2: markdown decorations around the verdict line match", () => {
	for (const line of [
		"**명확한가: 예** - 10/10",
		"**명확한가: 아니오** - 6/10",
		"*명확한가: 예 - 10/10*",
		"_명확한가: 예 - 10/10_",
		"`명확한가: 예 - 10/10`",
		"> 명확한가: 예 - 10/10",
		"### 명확한가: 아니오 - 5/10",
	]) {
		assert.equal(hasVerdictLine(line), true, `must match ${JSON.stringify(line)}`);
	}
	// B1: decorations stay allowed, but the score is now required (B5 근거표 :62-:67).
	for (const line of ["**명확한가: 예**", "*명확한가: 예*", "_명확한가: 예_", "`명확한가: 예`", "명확한가: 예/10"]) {
		assert.equal(hasVerdictLine(line), false, `must not match without a score ${JSON.stringify(line)}`);
	}
});

test("R2: verdict token needs a boundary (예시/아니오라고 must not match)", () => {
	for (const line of [
		"명확한가: 예시를 더 확인해야 한다",
		"명확한가: 예시를…",
		"명확한가: 예외…",
		"명확한가: 아니오라고…",
		"명확한가: 예상…",
		"명확한가: 예2",
	]) {
		assert.equal(hasVerdictLine(line), false, `must not match ${JSON.stringify(line)}`);
	}
	for (const line of ["명확한가: 예. 10/10", "명확한가：예 - 10/10", "명확한가: 아니오 - 6/10"]) {
		assert.equal(hasVerdictLine(line), true, `must match ${JSON.stringify(line)}`);
	}
	// B1: a bare verdict word, a mismatched score, or a trailing period without a score
	// is not a verdict (B5 근거표 :86).
	for (const line of ["명확한가: 예", "명확한가：예 - 9/10", "명확한가: 예."]) {
		assert.equal(hasVerdictLine(line), false, `must not match ${JSON.stringify(line)}`);
	}
});

test("R2: the bare word without 예/아니오 does not match", () => {
	for (const line of ["명확한가", "명확한가:", "명확한가: 글쎄", "명확한지 모르겠다", "", "예", "아니오"]) {
		assert.equal(hasVerdictLine(line), false, `must not match ${JSON.stringify(line)}`);
	}
	assert.equal(hasVerdictLine(undefined), false, "non-strings must not match");
	assert.equal(hasVerdictLine(42), false, "non-strings must not match");
});

test("R1/R4: only command-mode and marker runs become verdict-pending (auto-injection does not)", () => {
	// Fresh runs start clear: a plain run, injected or not, changes nothing. The
	// auto-injection handler no longer marks the gate (2026-12-09), so a run that
	// received the injection is the same as `idle` here.
	const idle = emptyGateState();
	beginRun(idle, false);
	assert.equal(idle.verdictPending, false, "a plain (auto-injected or not) run must not be pending");
	assert.equal(noteAssistantText(idle, "그냥 답이다"), false, "no verdict, nothing cleared");
	assert.equal(idle.verdictPending, false);
	assert.equal(typeof gate.markInjected, "undefined", "nothing may force pending for an injected run any more");

	// A marker run (the /clarify echo) becomes pending.
	const marked = emptyGateState();
	beginRun(marked, true);
	assert.equal(marked.verdictPending, true, "a marker run must be pending");

	// A verdict line clears it; anything else does not.
	assert.equal(noteAssistantText(marked, "명확한가 라는 단어는 있지만 판정이 없다"), false);
	assert.equal(marked.verdictPending, true, "the bare word must not clear");
	assert.equal(noteAssistantText(marked, "명확한가: 예 - 10/10\n바로 진행한다"), true);
	assert.equal(marked.verdictPending, false, "the verdict line must clear");

	// Conservative default: the next explicit run needs its own verdict line, and a plain run after it starts clear.
	beginRun(marked, true);
	assert.equal(marked.verdictPending, true, "every explicit run needs a verdict line");
	beginRun(marked, false);
	assert.equal(marked.verdictPending, false, "a plain run after an unanswered explicit run starts clear");

	// Command-mode runs are pending too, and the arming is consumed at run start.
	const cmd = emptyGateState();
	armForCommandRun(cmd);
	beginRun(cmd, false);
	assert.equal(cmd.verdictPending, true, "a /clarify command run must be pending");
	beginRun(cmd, false);
	assert.equal(cmd.verdictPending, false, "the arming must be consumed, not sticky");

	// A prompt carrying the marker (command-mode echo) is pending as well.
	const echoed = emptyGateState();
	beginRun(echoed, true);
	assert.equal(echoed.verdictPending, true);
});

/** Pending state with no verdict yet (an explicit run: the marker path). */
function pendingState() {
	const s = emptyGateState();
	beginRun(s, true);
	return s;
}

test("delta: a verdict split across chunks clears pending", () => {
	const s = pendingState();
	assert.equal(typeof noteAssistantDelta, "function", "noteAssistantDelta must be exported");
	assert.equal(noteAssistantDelta(s, "명확"), false, "first chunk alone must not clear");
	assert.equal(s.verdictPending, true);
	assert.equal(noteAssistantDelta(s, "한가: 예 - 10/10"), true, "the completed verdict must clear");
	assert.equal(s.verdictPending, false);
	assert.equal(s.streamedText, "명확한가: 예 - 10/10");
});

test("delta: a prefix lookalike does not clear, non-strings are ignored, buffer is capped", () => {
	const s = pendingState();
	assert.equal(noteAssistantDelta(s, "명확한가: 예시"), false, "예시 must not clear");
	assert.equal(s.verdictPending, true);
	assert.equal(noteAssistantDelta(s, 42), false, "non-string deltas must be ignored");
	assert.equal(s.streamedText, "명확한가: 예시", "non-string deltas must not touch the buffer");
	noteAssistantDelta(s, "x".repeat(5000));
	assert.equal(s.streamedText.length, 4000, "the buffer must keep only the last 4000 chars");
	assert.equal(s.verdictPending, true);
});

test("delta: beginRun resets the streamed buffer", () => {
	const s = pendingState();
	noteAssistantDelta(s, "명확");
	beginRun(s, false);
	assert.equal(s.streamedText, "", "a new run must start with an empty buffer");
});

test("assistantTextOf: string content, block arrays, and role checks", () => {
	assert.equal(typeof assistantTextOf, "function", "assistantTextOf must be exported from gate.ts");
	assert.equal(assistantTextOf({ role: "assistant", content: "명확한가: 예 - 10/10" }), "명확한가: 예 - 10/10");
	assert.equal(
		assistantTextOf({
			role: "assistant",
			content: [{ type: "text", text: "a" }, { type: "toolCall", id: "1" }, { type: "text", text: "b" }],
		}),
		"a\nb",
	);
	assert.equal(assistantTextOf({ role: "user", content: "명확한가: 예" }), undefined, "user text must not be returned");
	assert.equal(assistantTextOf({ role: "toolResult", content: [{ type: "text", text: "명확한가: 예" }] }), undefined);
	assert.equal(assistantTextOf({ role: "assistant", content: 42 }), undefined);
	assert.equal(assistantTextOf(undefined), undefined);
	assert.equal(assistantTextOf("명확한가: 예"), undefined, "a bare string is not a message");
});

test("branch: an assistant verdict after the last user message clears pending", () => {
	assert.equal(typeof noteBranch, "function", "noteBranch must be exported");
	const wrapped = pendingState();
	assert.equal(
		noteBranch(wrapped, [
			{ type: "message", message: { role: "user", content: "요청" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "명확한가: 예 - 10/10" }] } },
		]),
		true,
		"wrapped entries must work",
	);
	assert.equal(wrapped.verdictPending, false);
	const bare = pendingState();
	assert.equal(
		noteBranch(bare, [
			{ role: "user", content: "요청" },
			{ role: "assistant", content: "명확한가: 아니오 - 6/10" },
		]),
		true,
		"bare message entries with string content must work",
	);
	assert.equal(bare.verdictPending, false);
});

test("branch NEGATIVE: a verdict before the last user message does not clear", () => {
	const s = pendingState();
	assert.equal(
		noteBranch(s, [
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "명확한가: 예 - 10/10" }] } },
			{ type: "message", message: { role: "user", content: "새 요청" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "탐색 중" }] } },
		]),
		false,
	);
	assert.equal(s.verdictPending, true);
	assert.equal(noteBranch(s, "not-an-array"), false, "non-array branches must not clear");
	assert.equal(s.verdictPending, true);
});

test("branch NEGATIVE: user and toolResult echoes never clear", () => {
	const s = pendingState();
	assert.equal(
		noteBranch(s, [
			{ role: "user", content: "요청" },
			{ role: "user", content: "명확한가: 예 - 10/10" },
			{ role: "toolResult", toolCallId: "1", toolName: "read", content: [{ type: "text", text: "명확한가: 예" }], isError: false },
		]),
		false,
	);
	assert.equal(s.verdictPending, true);
});

test("R3: edit/write are blocked while pending, allowed after the verdict", () => {
	const s = pendingState();
	for (const tool of ["edit", "write"]) {
		const v = gateToolCall(tool, { path: "a.ts" }, s);
		assert.ok(v && typeof v.reason === "string", `${tool} must be blocked`);
		assert.ok(v.reason.includes("[clarify-gate]"), `reason must carry the tag: ${v.reason}`);
		assert.ok(v.reason.includes("Clear:"), `reason must name the verdict line: ${v.reason}`);
	}
	assert.equal(BLOCK_REASON, gateToolCall("edit", {}, s).reason, "reason must be BLOCK_REASON");
	noteAssistantText(s, "명확한가: 예 - 10/10");
	assert.equal(gateToolCall("edit", {}, s), undefined, "edit after the verdict must be allowed");
	assert.equal(gateToolCall("write", {}, s), undefined, "write after the verdict must be allowed");
});

test("R3: read is allowed while pending", () => {
	const s = pendingState();
	for (const [tool, input] of [
		["read", { path: "a.ts" }],
		["grep", { pattern: "x" }],
		["find", { pattern: "*.ts" }],
		["ls", {}],
		["memory", { action: "recall" }],
		["web_search", { query: "drift in-memory" }],
	]) {
		assert.equal(gateToolCall(tool, input, s), undefined, `${tool} must be allowed while pending`);
	}
});

test("R3: investigative bash is allowed, mutating bash is blocked", () => {
	const s = pendingState();
	for (const command of ["ls -la", "cat package.json", "git status", "git log --oneline -5"]) {
		assert.equal(
			gateToolCall("bash", { command }, s),
			undefined,
			`investigative bash must be allowed: ${command}`,
		);
	}
	for (const [command, sentence] of [
		["rm -rf /tmp/x", ""],
		["echo hi > out.txt", OUTPUT_REDIRECTION_SENTENCE],
		["git " + "commit -m x", ""],
		["sed -i 's/a/b/' a.txt", SED_WRITE_SENTENCE],
		["npm install left-pad", ""],
	]) {
		const v = gateToolCall("bash", { command }, s);
		assert.ok(v, `mutating bash must be blocked: ${command}`);
		assert.equal(v.reason, BLOCK_REASON + sentence, command);
	}
});

test("R3: implementer task/parallel_plan/ask_user blocked, explore task allowed", () => {
	const s = pendingState();
	for (const input of [
		{ subagent_type: "backend", prompt: "구현해" },
		{ subagent_type: "frontend", prompt: "구현해" },
		{ subagent_type: "designer", prompt: "구현해" },
		{ subagent_type: "devops", prompt: "구현해" },
		{ subagent_type: "qa", prompt: "확인해" },
		{ tasks: [{ subagent_type: "explore", prompt: "찾아" }, { subagent_type: "backend", prompt: "고쳐" }] },
		{ category: "quick", prompt: "해" },
		{ prompt: "역할 없이" },
	]) {
		const v = gateToolCall("task", input, s);
		assert.ok(v, `task must be blocked: ${JSON.stringify(input)}`);
		assert.equal(v.reason, BLOCK_REASON);
	}
	for (const input of [
		{ subagent_type: "explore", prompt: "찾아" },
		{ subagent_type: "librarian", prompt: "찾아" },
		{ tasks: [{ subagent_type: "explore", prompt: "a" }, { subagent_type: "librarian", prompt: "b" }] },
	]) {
		assert.equal(gateToolCall("task", input, s), undefined, `research task must be allowed: ${JSON.stringify(input)}`);
	}
	assert.ok(gateToolCall("parallel_plan", { parts: [] }, s), "parallel_plan must be blocked");
	assert.ok(gateToolCall("ask_user", { questions: [] }, s), "ask_user must be blocked");
});

test("nothing is blocked once the verdict is out (other gates still apply)", () => {
	const s = emptyGateState();
	for (const [tool, input] of [
		["edit", {}],
		["write", {}],
		["bash", { command: "rm -rf /tmp/x" }],
		["task", { subagent_type: "backend" }],
		["parallel_plan", {}],
		["ask_user", {}],
	]) {
		assert.equal(gateToolCall(tool, input, s), undefined, `${tool} must be allowed when not pending`);
	}
});

/** Wires the default export on a fake pi and returns handlers by event name. */
function wireDefault(env = {}) {
	// The harness itself may run at PI_TASK_DEPTH>=1: normalize the three
	// switches so wiring tests see a top-level session unless asked otherwise.
	const keys = ["PI_TASK_DEPTH", "XIEGENT_CLARIFY", "XIEGENT_CLARIFY_GATE"];
	const saved = {};
	for (const k of keys) saved[k] = process.env[k];
	for (const k of keys) delete process.env[k];
	for (const k of Object.keys(env)) process.env[k] = env[k];
	const handlers = {};
	const commands = {};
	const sent = [];
	const tools = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: (name, spec) => {
			commands[name] = spec;
		},
		registerTool: (tool) => {
			tools[tool.name] = tool;
		},
		sendUserMessage: (text) => {
			sent.push(String(text));
		},
	};
	try {
		indexModule.default(pi);
	} finally {
		for (const k of keys) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}
	return { handlers, commands, sent, tools };
}

const assistantMessage = (text) => ({
	role: "assistant",
	content: [{ type: "text", text }],
});

test("R5: XIEGENT_CLARIFY_GATE=off wires no gate handlers (injection stays)", () => {
	const { handlers, commands } = wireDefault({ XIEGENT_CLARIFY_GATE: "off" });
	assert.ok(commands.clarify, "/clarify must still be registered");
	assert.equal((handlers.before_agent_start ?? []).length, 1, "only the injection handler must remain");
	assert.equal(handlers.tool_call, undefined, "no tool_call gate when off");
	assert.equal(handlers.message_update, undefined, "no message_update gate when off");
	assert.equal(handlers.message_end, undefined, "no message_end gate when off");
});

test("R5: child sessions wire nothing", () => {
	const { handlers, commands } = wireDefault({ PI_TASK_DEPTH: "1" });
	assert.deepEqual(Object.keys(commands), [], "a child must register no commands");
	assert.deepEqual(Object.keys(handlers), [], "a child must register no handlers");
});

test("wiring: an auto-injected run is not verdict-pending (edit, write, bash, task, parallel_plan, ask_user pass without a verdict)", async () => {
	const { handlers } = wireDefault({});
	assert.ok(commands_ok(handlers), `gate handlers must be wired: ${Object.keys(handlers)}`);
	const before = handlers.before_agent_start;
	assert.equal(before.length, 2, "reset handler (first) plus injection handler");
	const toolCall = handlers.tool_call[0];

	// A plain work request: the injection handler returns the hidden instruction message...
	const out = [];
	for (const h of before) out.push(await h({ prompt: WORK_REQUEST, messageType: "user" }));
	const injection = out.find((r) => r?.message?.customType === "xiegent-clarify");
	assert.ok(injection, "the plain work request must still get the clarify injection");
	// ...but it no longer arms the gate: nothing is blocked before any verdict.
	for (const [toolName, input] of [
		["edit", {}],
		["write", {}],
		["bash", { command: "rm -rf build" }],
		["task", { subagent_type: "backend" }],
		["task", { tasks: [{ subagent_type: "frontend" }, { subagent_type: "qa" }] }],
		["parallel_plan", {}],
		["ask_user", {}],
	]) {
		assert.equal(toolCall({ toolName, input }), undefined, `${toolName} must not be blocked after an auto-injection`);
	}
	// The second turn gets the short block; it does not arm the gate either.
	const second = [];
	for (const h of before) second.push(await h({ prompt: WORK_REQUEST, messageType: "user" }));
	const shortBlock = second.find((r) => r?.message?.customType === "xiegent-clarify");
	assert.ok(
		String(shortBlock?.message?.content).includes("Auto as before. Unclear: verdict + ask_user. Clear: proceed without verdict or clarify_verdict. Never assume approval."),
		"the second turn must carry the short block",
	);
	assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "the short-block turn must not block either");
});

test("wiring NEGATIVE: an unanswered /clarify run blocks until a verdict, and the next plain request starts clear", async () => {
	const { handlers, commands, sent } = wireDefault({});
	const toolCall = handlers.tool_call[0];
	await commands.clarify.handler("아이콘 파란색으로", { cwd: process.cwd(), ui: { notify: () => {} } });
	assert.equal(sent.length, 1, "/clarify must delegate exactly once");
	for (const h of handlers.before_agent_start) await h({ prompt: sent[0], messageType: "user" });
	for (const [toolName, input] of [
		["edit", {}],
		["write", {}],
		["bash", { command: "rm -rf build" }],
		["task", { subagent_type: "backend" }],
		["parallel_plan", {}],
		["ask_user", {}],
	]) {
		assert.equal(toolCall({ toolName, input })?.block, true, `${toolName} must be blocked after /clarify before a verdict`);
	}
	// A normal request typed afterwards is judged on its own: the earlier pending does not leak into it.
	for (const h of handlers.before_agent_start) await h({ prompt: WORK_REQUEST, messageType: "user" });
	assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "a later plain request must start clear");
});

test("wiring NEGATIVE: the marker path blocks edit until the verdict line streams in", async () => {
	const { handlers } = wireDefault({});
	assert.ok(commands_ok(handlers), `gate handlers must be wired: ${Object.keys(handlers)}`);
	const before = handlers.before_agent_start;
	assert.equal(before.length, 2, "reset handler (first) plus injection handler");
	const toolCall = handlers.tool_call[0];
	const emit = (name, i, event) => handlers[name][i](event, { cwd: process.cwd() });

	// Marker run: the reset handler arms the gate, and the injection handler skips the already-marked prompt.
	const out = [];
	for (const h of before) out.push(await h({ prompt: MARKED_REQUEST, messageType: "user" }));
	assert.deepEqual(out.filter(Boolean), [], "a marked prompt gets no second injection");
	assert.ok(emit("tool_call", 0, { toolName: "read", input: {} }) === undefined, "read stays allowed");
	const blocked = toolCall({ toolName: "edit", input: {} });
	assert.ok(blocked?.block === true, "edit must be blocked before the verdict");
	assert.ok(String(blocked.reason).includes("[clarify-gate]"), `reason tag: ${blocked.reason}`);

	// The verdict streams in via message_update (partial text), then edit goes through.
	await handlers.message_update[0]({
		message: assistantMessage("명확한가: 아니오 - 6/10\n부족한 것: 범위"),
		assistantMessageEvent: { type: "text_delta", delta: "범위", partial: assistantMessage("") },
	});
	assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "edit must pass after the verdict");

	// Next short answer: no injection, nothing pending, nothing blocked.
	for (const h of before) await h({ prompt: "네", messageType: "user" });
	assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "a non-injected run must not block");
});

test("wiring: message_end also clears pending (non-streaming providers)", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	assert.ok(toolCall({ toolName: "write", input: {} })?.block === true, "write must be blocked first");
	await handlers.message_end[0]({ message: assistantMessage("앞에 다른 말. 명확한가：예 - 10/10") });
	assert.equal(toolCall({ toolName: "write", input: {} }), undefined, "message_end verdict must clear");
});

test("wiring: user and tool-result messages never clear pending", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	await handlers.message_end[0]({ message: { role: "user", content: "명확한가: 예 - 10/10" } });
	assert.ok(
		toolCall({ toolName: "edit", input: {} })?.block === true,
		"a user echo of the verdict must not clear",
	);
	await handlers.message_end[0]({
		message: { role: "toolResult", toolCallId: "1", toolName: "read", content: [{ type: "text", text: "명확한가: 예" }], isError: false },
	});
	assert.ok(
		toolCall({ toolName: "edit", input: {} })?.block === true,
		"a tool result echo must not clear",
	);
});

test("wiring: /clarify command mode is gated too", async () => {
	const { handlers, commands, sent } = wireDefault({});
	const notices = [];
	await commands.clarify.handler("아이콘 파란색으로", { cwd: process.cwd(), ui: { notify: (t, l) => notices.push([t, l]) } });
	assert.deepEqual(notices, [], "command mode must not notify");
	assert.equal(sent.length, 1, "command mode must delegate exactly once");
	// The delegated run (custom message carrying the marker) starts pending.
	for (const h of handlers.before_agent_start) await h({ messageType: "custom", message: sent[0] });
	const toolCall = handlers.tool_call[0];
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "command-mode edit must be blocked first");
	await handlers.message_end[0]({ message: assistantMessage("명확한가: 예 - 10/10") });
	assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "command-mode edit must pass after the verdict");
});

test("wiring: bold verdict text clears pending via message_update", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "edit must be blocked first");
	await handlers.message_update[0]({
		message: assistantMessage("**명확한가: 예 - 10/10**"),
		assistantMessageEvent: { type: "text_delta", delta: "**", partial: assistantMessage("") },
	});
	assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "bold verdict must clear pending");
});

test("wiring: split text_delta chunks clear pending without a cumulative snapshot", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "edit must be blocked first");
	await handlers.message_update[0]({ assistantMessageEvent: { type: "text_delta", delta: "명확" } });
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "a split chunk alone must not clear");
	await handlers.message_update[0]({ assistantMessageEvent: { type: "text_delta", delta: "한가: 예 - 10/10" } });
	assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "completed delta verdict must clear");
});

test("wiring: text_delta lookalike does not clear, text_end content does", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	await handlers.message_update[0]({ assistantMessageEvent: { type: "text_delta", delta: "명확한가: 예시" } });
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "예시 via delta must not clear");
	await handlers.message_update[0]({ assistantMessageEvent: { type: "text_end", content: "명확한가: 아니오 - 6/10" } });
	assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "text_end verdict must clear");
});

test("wiring: string-content assistant message_end clears pending", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	assert.ok(toolCall({ toolName: "write", input: {} })?.block === true, "write must be blocked first");
	await handlers.message_end[0]({ message: { role: "assistant", content: "명확한가: 예 - 10/10" } });
	assert.equal(toolCall({ toolName: "write", input: {} }), undefined, "string-content verdict must clear");
});

test("wiring: branch fallback at tool_call allows a missed streaming verdict", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	// No message_update/message_end at all: the verdict exists only in the branch.
	const ctx = {
		sessionManager: {
			getBranch: () => [
				{ type: "message", message: { role: "user", content: WORK_REQUEST } },
				{ type: "message", message: assistantMessage("명확한가: 예 - 10/10\n진행한다") },
			],
		},
	};
	assert.equal(toolCall({ toolName: "edit", input: {} }, ctx), undefined, "branch verdict after the user message must allow");
});

test("wiring NEGATIVE: branch verdict before the last user message stays blocked", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	const ctx = {
		sessionManager: {
			getBranch: () => [
				{ type: "message", message: assistantMessage("명확한가: 예 - 10/10") },
				{ type: "message", message: { role: "user", content: WORK_REQUEST } },
			],
		},
	};
	assert.ok(toolCall({ toolName: "edit", input: {} }, ctx)?.block === true, "a stale verdict must not clear");
});

test("wiring NEGATIVE: user/toolResult echoes in the branch stay blocked, getBranch failure keeps the block", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	const echoCtx = {
		sessionManager: {
			getBranch: () => [
				{ role: "user", content: WORK_REQUEST },
				{ role: "user", content: "명확한가: 예 - 10/10" },
				{ role: "toolResult", toolCallId: "1", toolName: "read", content: [{ type: "text", text: "명확한가: 예" }], isError: false },
			],
		},
	};
	assert.ok(toolCall({ toolName: "edit", input: {} }, echoCtx)?.block === true, "echoes must not clear");
	const brokenCtx = {
		sessionManager: {
			getBranch: () => {
				throw new Error("no branch");
			},
		},
	};
	assert.ok(toolCall({ toolName: "edit", input: {} }, brokenCtx)?.block === true, "a throwing getBranch must keep the block, not crash");
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "no ctx must keep the block");
});

test("delta NEGATIVE: a lookalike split across chunks (예+시) never clears", () => {
	const s = pendingState();
	assert.equal(noteAssistantDelta(s, "명확한가: 예"), false, "예 at the buffer tail must not clear yet");
	assert.equal(s.verdictPending, true);
	assert.equal(noteAssistantDelta(s, "시로 보면 이렇다"), false, "예+시 must never clear");
	assert.equal(s.verdictPending, true, "the split lookalike must stay pending");
});

test("B1-3: a split verdict score clears only once the score is complete", () => {
	const s = pendingState();
	assert.equal(noteAssistantDelta(s, "명확한가: 예 - 1"), false, "an incomplete score must not clear");
	assert.equal(s.verdictPending, true);
	assert.equal(noteAssistantDelta(s, "0/1"), false, "an incomplete score must not clear");
	assert.equal(s.verdictPending, true);
	assert.equal(noteAssistantDelta(s, "0"), true, "the completed score must clear");
	assert.equal(s.verdictPending, false);
});

test("B1-3: a mismatched or scoreless streamed verdict never clears", () => {
	const mismatched = pendingState();
	assert.equal(noteAssistantDelta(mismatched, "명확한가: 예 - 9/1"), false);
	assert.equal(noteAssistantDelta(mismatched, "0\n"), false, "예 with 9/10 must stay pending");
	assert.equal(mismatched.verdictPending, true);
	const scoreless = pendingState();
	assert.equal(noteAssistantDelta(scoreless, "명확한가: 예"), false);
	assert.equal(noteAssistantDelta(scoreless, "\n계속"), false, "예 without a score must stay pending");
	assert.equal(scoreless.verdictPending, true);
});

test("B1-4: message and branch paths reject a mismatched score, accept a consistent one", () => {
	const message = pendingState();
	assert.equal(noteAssistantMessage(message, assistantMessage("명확한가: 예 - 9/10")), false);
	assert.equal(message.verdictPending, true, "예 - 9/10 must not clear via message");
	assert.equal(noteAssistantMessage(message, assistantMessage("명확한가: 아니오 - 9/10")), true);
	assert.equal(message.verdictPending, false);

	const branch = pendingState();
	const entry = (text) => [
		{ type: "message", message: { role: "user", content: "요청" } },
		{ type: "message", message: assistantMessage(text) },
	];
	assert.equal(noteBranch(branch, entry("명확한가: 예 - 9/10")), false);
	assert.equal(branch.verdictPending, true, "예 - 9/10 must not clear via branch");
	assert.equal(noteBranch(branch, entry("명확한가: 아니오 - 9/10")), true);
	assert.equal(branch.verdictPending, false);
});

test("delta: 예 at the buffer tail clears only once a boundary follows", () => {
	const s = pendingState();
	assert.equal(noteAssistantDelta(s, "명확한가: 예"), false, "a tail match is undecided");
	assert.equal(s.verdictPending, true);
	assert.equal(noteAssistantDelta(s, " - 10/10"), true, "the following delimiter must confirm the verdict");
	assert.equal(s.verdictPending, false);
});

test("streaming verdict: tail matches are undecided, delimited matches clear", () => {
	assert.equal(typeof hasStreamingVerdictLine, "function", "hasStreamingVerdictLine must be exported");
	assert.equal(typeof noteAssistantTextStreaming, "function", "noteAssistantTextStreaming must be exported");
	for (const text of ["명확한가: 예", "명확한가: 아니오", "앞말 뒤 명확한가：예"]) {
		assert.equal(hasStreamingVerdictLine(text), false, `tail match must be undecided: ${JSON.stringify(text)}`);
	}
	for (const text of [
		"명확한가: 예. 10/10",
		"**명확한가: 예** - 10/10",
		"`명확한가: 예 - 10/10`",
		"> 명확한가: 아니오 - 6/10",
		"명확한가: 예 - 10/10\n다음 줄",
		"명확한가: 예 - 10/10 그리고 또 명확한가: 예",
	]) {
		assert.equal(hasStreamingVerdictLine(text), true, `delimited match must clear: ${JSON.stringify(text)}`);
	}
	for (const text of ["명확한가: 예2", "명확한가: 예시", "명확한가: 아니오라고", "명확한가"]) {
		assert.equal(hasStreamingVerdictLine(text), false, `lookalike must not clear: ${JSON.stringify(text)}`);
	}
	const s = pendingState();
	assert.equal(noteAssistantTextStreaming(s, "명확한가: 예"), false, "a tail verdict must not clear pending");
	assert.equal(s.verdictPending, true);
	assert.equal(noteAssistantTextStreaming(s, "명확한가: 아니오 - 9/10"), true, "a delimited verdict must clear pending");
	assert.equal(s.verdictPending, false);
});

test("delta: a verdict inside one oversized delta is not lost to the cap", () => {
	const s = pendingState();
	assert.equal(
		noteAssistantDelta(s, "명확한가: 예 - 10/10\n" + "x".repeat(5000)),
		true,
		"a verdict followed by 5000 chars in one delta must clear",
	);
	assert.equal(s.verdictPending, false);
	const neg = pendingState();
	assert.equal(
		noteAssistantDelta(neg, "명확한가: 예시\n" + "x".repeat(5000)),
		false,
		"an oversized lookalike delta must not clear",
	);
	assert.equal(neg.verdictPending, true);
});

test("delta NEGATIVE: beginAssistantText resets the buffer so spliced text cannot form a verdict", () => {
	assert.equal(typeof beginAssistantText, "function", "beginAssistantText must be exported");
	const s = pendingState();
	noteAssistantDelta(s, "명확한가:");
	beginAssistantText(s);
	assert.equal(s.streamedText, "", "a new assistant text must start with an empty buffer");
	assert.equal(noteAssistantDelta(s, "예 - 10/10"), false, "text spliced across messages must not clear");
	assert.equal(s.verdictPending, true);
	assert.equal(noteAssistantDelta(s, "명확한가: 예 - 10/10"), true, "a verdict within one message still clears");
	assert.equal(s.verdictPending, false);
});

test("branch NEGATIVE: no user boundary means no scan", () => {
	const s = pendingState();
	assert.equal(
		noteBranch(s, [
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "명확한가: 예 - 10/10" }] } },
		]),
		false,
		"without a user entry the branch must not be scanned at all",
	);
	assert.equal(s.verdictPending, true);
	assert.equal(noteBranch(s, [{ role: "assistant", content: "명확한가: 예 - 10/10" }]), false);
	assert.equal(s.verdictPending, true);
});

test("branch NEGATIVE: non-message entries with a role are ignored", () => {
	const s = pendingState();
	assert.equal(
		noteBranch(s, [
			{ role: "user", content: "요청" },
			{ type: "custom", role: "assistant", content: "명확한가: 예 - 10/10" },
		]),
		false,
		"a synthetic custom entry carrying role assistant must not clear",
	);
	assert.equal(s.verdictPending, true);
	assert.equal(
		noteBranch(s, [
			{ role: "user", content: "요청" },
			{ type: "custom", message: { role: "assistant", content: "명확한가: 예 - 10/10" } },
		]),
		false,
		"a non-message wrapper must not clear either",
	);
	assert.equal(s.verdictPending, true);
});

test("wiring NEGATIVE: a verdict split as 예+시 across deltas stays blocked; text_end at the tail clears", async () => {
	const split = wireDefault({});
	for (const h of split.handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const splitToolCall = split.handlers.tool_call[0];
	await split.handlers.message_update[0]({ assistantMessageEvent: { type: "text_delta", delta: "명확한가: 예" } });
	assert.ok(splitToolCall({ toolName: "edit", input: {} })?.block === true, "예 at the streamed tail must not clear");
	await split.handlers.message_update[0]({ assistantMessageEvent: { type: "text_delta", delta: "시로 보면 이렇다" } });
	assert.ok(splitToolCall({ toolName: "edit", input: {} })?.block === true, "예+시 across chunks must stay blocked");

	const tail = wireDefault({});
	for (const h of tail.handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const tailToolCall = tail.handlers.tool_call[0];
	await tail.handlers.message_update[0]({ assistantMessageEvent: { type: "text_delta", delta: "명확한가: 예" } });
	assert.ok(tailToolCall({ toolName: "edit", input: {} })?.block === true, "the tail verdict is still undecided");
	await tail.handlers.message_update[0]({ assistantMessageEvent: { type: "text_end", content: "명확한가: 예 - 10/10" } });
	assert.equal(tailToolCall({ toolName: "edit", input: {} }), undefined, "text_end finalizes a tail verdict");
});

test("wiring NEGATIVE: a cumulative snapshot ending in 예 does not clear until delimited", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	await handlers.message_update[0]({ message: assistantMessage("명확한가: 예") });
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "a snapshot tail verdict must not clear");
	await handlers.message_update[0]({ message: assistantMessage("명확한가: 예시로 들면") });
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "the lookalike snapshot must stay blocked");
	await handlers.message_update[0]({ message: assistantMessage("명확한가: 예 - 10/10") });
	assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "a delimited snapshot verdict must clear");
});

test("wiring NEGATIVE: deltas spliced across assistant messages cannot form a verdict", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	assert.ok(Array.isArray(handlers.message_start), "a message_start handler must reset the delta buffer");
	await handlers.message_update[0]({ assistantMessageEvent: { type: "text_delta", delta: "명확한가:" } });
	await handlers.message_start[0]({ message: assistantMessage("") });
	await handlers.message_update[0]({ assistantMessageEvent: { type: "text_delta", delta: "예 - 10/10" } });
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "a splice across messages must stay blocked");
	await handlers.message_update[0]({ assistantMessageEvent: { type: "text_delta", delta: "명확한가:" } });
	await handlers.message_update[0]({ assistantMessageEvent: { type: "text_start" } });
	await handlers.message_update[0]({ assistantMessageEvent: { type: "text_delta", delta: "예 - 10/10" } });
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "a splice across text blocks must stay blocked");
});

test("wiring NEGATIVE: split verdict across two text blocks stays blocked via message_update snapshot", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	const split = { role: "assistant", content: [{ type: "text", text: "명확한가:" }, { type: "text", text: "예 - 10/10" }] };
	await handlers.message_update[0]({ message: split });
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "split across blocks via snapshot must stay blocked");
});

test("wiring NEGATIVE: split verdict across two text blocks stays blocked via message_end", async () => {
	const { handlers } = wireDefault({});
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	const split = { role: "assistant", content: [{ type: "text", text: "명확한가:" }, { type: "text", text: "예 - 10/10" }] };
	await handlers.message_end[0]({ message: split });
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "split across blocks via message_end must stay blocked");
});

test("branch NEGATIVE: split verdict across two text blocks stays blocked via branch fallback", () => {
	const s = pendingState();
	assert.equal(
		noteBranch(s, [
			{ role: "user", content: "요청" },
			{ role: "assistant", content: [{ type: "text", text: "명확한가:" }, { type: "text", text: "예 - 10/10" }] },
		]),
		false,
		"split across blocks via branch must stay blocked",
	);
	assert.equal(s.verdictPending, true);
});

test("verdict wholly inside the second block clears via snapshot, message_end, and branch", async () => {
	const secondOnly = { role: "assistant", content: [{ type: "text", text: "정리 중" }, { type: "text", text: "명확한가: 예 - 10/10" }] };
	{
		const { handlers } = wireDefault({});
		for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
		const toolCall = handlers.tool_call[0];
		await handlers.message_update[0]({ message: secondOnly });
		assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "second-block verdict via snapshot must clear");
	}
	{
		const { handlers } = wireDefault({});
		for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
		const toolCall = handlers.tool_call[0];
		await handlers.message_end[0]({ message: secondOnly });
		assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "second-block verdict via message_end must clear");
	}
	{
		const s = pendingState();
		assert.equal(
			noteBranch(s, [{ role: "user", content: "요청" }, secondOnly]),
			true,
			"second-block verdict via branch must clear",
		);
		assert.equal(s.verdictPending, false);
	}
});

test("single string content verdict still clears via snapshot, message_end, and branch", async () => {
	const str = { role: "assistant", content: "명확한가: 예 - 10/10" };
	{
		const { handlers } = wireDefault({});
		for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
		const toolCall = handlers.tool_call[0];
		await handlers.message_update[0]({ message: str });
		assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "string verdict via snapshot must clear");
	}
	{
		const { handlers } = wireDefault({});
		for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
		const toolCall = handlers.tool_call[0];
		await handlers.message_end[0]({ message: str });
		assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "string verdict via message_end must clear");
	}
	{
		const s = pendingState();
		assert.equal(noteBranch(s, [{ role: "user", content: "요청" }, str]), true, "string verdict via branch must clear");
		assert.equal(s.verdictPending, false);
	}
});

test("verdict tool: exact name + valid verdict clears, lookalikes and invalid input do not", () => {
	assert.equal(CLARIFY_VERDICT_TOOL, "clarify_verdict");
	assert.equal(typeof noteVerdictToolCall, "function", "noteVerdictToolCall must be exported");
	assert.equal(typeof VERDICT_TOOL_FORMAT, "string", "VERDICT_TOOL_FORMAT must be exported");
	assert.equal(typeof VERDICT_TOOL_OK, "string", "VERDICT_TOOL_OK must be exported");
	for (const verdict of ["명확한가: 예 - 10/10", "명확한가: 아니오 - 6/10\n부족한 것: 범위"]) {
		const s = pendingState();
		assert.equal(noteVerdictToolCall(s, "clarify_verdict", { verdict }), true, `must clear: ${verdict}`);
		assert.equal(s.verdictPending, false);
	}
	for (const input of [
		{},
		{ verdict: undefined },
		{ verdict: "" },
		{ verdict: "판정 없이 진행" },
		{ verdict: "명확한가: 예시입니다" },
		{ verdict: "명확한가: 예상 소요 3일" },
		"명확한가: 예 - 10/10",
		undefined,
	]) {
		const s = pendingState();
		assert.equal(noteVerdictToolCall(s, "clarify_verdict", input), false, `must not clear: ${JSON.stringify(input)}`);
		assert.equal(s.verdictPending, true);
	}
	for (const name of ["clarify_verdict2", "x_clarify_verdict", "clarify_verdict ", "CLARIFY_VERDICT"]) {
		const s = pendingState();
		assert.equal(noteVerdictToolCall(s, name, { verdict: "명확한가: 예 - 10/10" }), false, `${name} must not clear`);
		assert.equal(s.verdictPending, true);
	}
	const idle = emptyGateState();
	assert.equal(noteVerdictToolCall(idle, "clarify_verdict", { verdict: "명확한가: 예 - 10/10" }), false, "no-op when not pending");
});

test("R3: clarify_verdict is allowed while pending but allowing is not clearing", () => {
	const s = pendingState();
	assert.equal(
		gateToolCall("clarify_verdict", { verdict: "명확한가: 예 - 10/10" }, s),
		undefined,
		"the verdict tool must be allowed while pending",
	);
	assert.equal(s.verdictPending, true, "allowing is not clearing: recording happens in the tool path");
	assert.equal(
		gateToolCall("clarify_verdict", {}, s),
		undefined,
		"even an invalid submission must reach the tool so its result can state the format",
	);
	for (const name of ["clarify_verdict2", "x_clarify_verdict"]) {
		assert.equal(gateToolCall(name, { verdict: "명확한가: 예 - 10/10" }, s), undefined, `${name} is not a gated tool name`);
	}
	assert.equal(gateToolCall("edit", {}, s)?.reason, BLOCK_REASON, "lookalike names must not clear: edit stays blocked");
});

test("wiring: clarify_verdict is registered only when the gate is on", () => {
	const { tools } = wireDefault({});
	assert.ok(tools.clarify_verdict, "the default factory path must register clarify_verdict");
	assert.equal(tools.clarify_verdict.name, "clarify_verdict");
	assert.ok(tools.clarify_verdict.parameters, "the tool must declare parameters");
	assert.equal(typeof tools.clarify_verdict.execute, "function", "the tool must have an execute");
	assert.equal(wireDefault({ XIEGENT_CLARIFY_GATE: "off" }).tools.clarify_verdict, undefined, "no tool when XIEGENT_CLARIFY_GATE=off");
	assert.equal(wireDefault({ XIEGENT_CLARIFY: "off" }).tools.clarify_verdict, undefined, "no tool when XIEGENT_CLARIFY=off");
	assert.equal(wireDefault({ PI_TASK_DEPTH: "1" }).tools.clarify_verdict, undefined, "no tool in child sessions");
});

test("wiring (thinking-only model shape): textless thinking+toolCall run stays blocked until clarify_verdict", async () => {
	const { handlers, tools } = wireDefault({});
	assert.ok(tools.clarify_verdict, "clarify_verdict must be registered");
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	const textless = {
		role: "assistant",
		content: [
			{ type: "thinking", text: "범위를 확인해야겠다" },
			{ type: "toolCall", id: "1", name: "read", input: { path: "src/settings.ts" } },
		],
	};
	await handlers.message_end[0]({ message: textless });
	assert.ok(
		toolCall({ toolName: "parallel_plan", input: {} })?.block === true,
		"parallel_plan must still be blocked after a textless assistant message",
	);
	assert.equal(
		toolCall({ toolName: "clarify_verdict", input: { verdict: "명확한가: 예 - 10/10" } }),
		undefined,
		"valid clarify_verdict must be allowed",
	);
	assert.equal(toolCall({ toolName: "parallel_plan", input: {} }), undefined, "parallel_plan must pass after the verdict");
});

test("B2-1: clarify_verdict returns one message per verdictIssue result and clears only on ok", async () => {
	const { handlers, tools } = wireDefault({});
	const tool = tools.clarify_verdict;
	assert.ok(tool && typeof tool.execute === "function", "clarify_verdict must have an execute");
	assert.ok(
		tool.description.includes(
			"Call with the verdict line in verdict ('Clear: yes - 10/10' or 'Clear: no - N/10', N=0..9; a full verdict block is also accepted).",
		),
		`the description must state the scored verdict format: ${tool.description}`,
	);
	assert.ok(
		tool.description.includes(
			"A verdict line with a matching score unlocks the gate; otherwise it stays blocked. Runs no commands and touches no files.",
		),
		`the description must state the unblock condition: ${tool.description}`,
	);
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	const runExecute = (verdict) => tool.execute("call-1", { verdict }, undefined, undefined, {});
	for (const [verdict, expected] of [
		["명확한가: 예", VERDICT_TOOL_NO_SCORE],
		["명확한가: 예 - 9/10", VERDICT_TOOL_MISMATCH],
		["아무 말", VERDICT_TOOL_FORMAT],
		["Clear: yes - 10/10\n명확한가: 아니오 - 9/10", VERDICT_TOOL_CONFLICT],
	]) {
		assert.equal(toolCall({ toolName: "clarify_verdict", input: { verdict } }), undefined, "a submission must reach the tool");
		const result = await runExecute(verdict);
		assert.equal(result?.content?.[0]?.text, expected, `execute must return the ${verdict} message`);
		assert.ok(
			toolCall({ toolName: "edit", input: {} })?.block === true,
			`the gate must stay pending after ${JSON.stringify(verdict)}`,
		);
	}
	const ok = await runExecute("명확한가: 아니오 - 2/10\n이해한 요청: ...");
	assert.equal(ok?.content?.[0]?.text, VERDICT_TOOL_OK, "a consistent verdict must be recorded");
	assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "edit must pass after the ok submission");
});

// regression guard: R4 Scenario 4-3. The gate only checks the verdict line, so
// the new 할 일 body releases it exactly as before (gate behavior unchanged).
test("Scenario 4-3: a verdict followed by the 할 일 list releases the gate as today", async () => {
	const { handlers, tools } = wireDefault({});
	const tool = tools.clarify_verdict;
	assert.ok(tool && typeof tool.execute === "function", "clarify_verdict must have an execute");
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	assert.ok(toolCall({ toolName: "edit", input: {} })?.block === true, "edit must be blocked before the verdict");
	const verdict = "명확한가: 아니오 - 7/10\n할 일:\n1. …";
	assert.equal(toolCall({ toolName: "clarify_verdict", input: { verdict } }), undefined, "a submission must reach the tool");
	const result = await tool.execute("call-1", { verdict }, undefined, undefined, {});
	assert.equal(result?.content?.[0]?.text, VERDICT_TOOL_OK, "the 할 일 verdict must be recorded");
	assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "edit must pass after the 할 일 verdict");
});

test("wiring: clarify_verdict execute records the verdict; invalid input states the format", async () => {
	const { handlers, tools } = wireDefault({});
	const tool = tools.clarify_verdict;
	assert.ok(tool && typeof tool.execute === "function", "clarify_verdict must have an execute");
	for (const h of handlers.before_agent_start) await h({ prompt: MARKED_REQUEST, messageType: "user" });
	const toolCall = handlers.tool_call[0];
	const runExecute = (input) => tool.execute("call-1", input, undefined, undefined, {});
	for (const input of [{}, { verdict: "" }, { verdict: "명확한가: 예시입니다" }]) {
		assert.equal(
			toolCall({ toolName: "clarify_verdict", input }),
			undefined,
		`invalid submission must still run: ${JSON.stringify(input)}`,
		);
		const result = await runExecute(input);
		const text = result?.content?.[0]?.text ?? "";
		assert.ok(text.includes("Clear: yes/no - N/10"), `result must state the required format: ${text}`);
		assert.ok(
			toolCall({ toolName: "edit", input: {} })?.block === true,
			`edit must stay blocked after ${JSON.stringify(input)}`,
		);
	}
	assert.equal(tools.clarify_verdict2, undefined, "no lookalike tool may be registered");
	assert.equal(tools.x_clarify_verdict, undefined, "no lookalike tool may be registered");
	const ok = await runExecute({ verdict: "명확한가: 아니오 - 6/10\n부족한 것: 범위" });
	assert.ok(
		String(ok?.content?.[0]?.text ?? "").includes(VERDICT_TOOL_OK),
		`execute must confirm: ${JSON.stringify(ok)}`,
	);
	assert.equal(toolCall({ toolName: "edit", input: {} }), undefined, "edit must pass after a valid execute");
});

function commands_ok(handlers) {
	return (
		Array.isArray(handlers.before_agent_start) &&
		Array.isArray(handlers.message_update) &&
		Array.isArray(handlers.message_end) &&
		Array.isArray(handlers.tool_call)
	);
}
