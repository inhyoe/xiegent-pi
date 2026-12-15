// Tests for the before_agent_start injection in extensions/xiegent-ux/clarify/index.ts.
// A qualifying plain user prompt gets a display:false custom message carrying the
// clarify instructions (unclear: ask with ask_user; clear: proceed with no verdict);
// anything else (slash command, system injection, short answer, already-marked
// prompt, non-user message) gets nothing (undefined). The injection never arms the
// verdict gate: only /clarify and the marker path do (tests/clarify-gate.test.mjs).
// A fake pi records the handler, then the handler runs against a fabricated event.
// Modules are loaded with dynamic import: a failing import must fail the test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-ux", "clarify", "index.ts");
const GATE_PATH = path.join(HERE, "..", "extensions", "xiegent-ux", "clarify", "gate.ts");

const gateModule = await import(pathToFileURL(GATE_PATH).href);
const { emptyGateState } = gateModule;

const indexModule = await import(pathToFileURL(INDEX_PATH).href);
const { clarifyExtension, clarifyInstructions, isEligiblePrompt, CLARIFY_MARKER } = indexModule;

// A normal working request: multi-step, touches files, needs a product call.
const WORK_REQUEST =
	"설정 화면이 처음 열릴 때 2초 넘게 걸리는 렌더링 지연을 없애줘. " +
	"대상 파일은 src/settings.ts이고, 공개 API는 바꾸지 말고, npm test로 확인해줘.";

// First line of the injected instructions with the gate off (no clarify_verdict tool to name).
const INJECTED_FIRST_LINE =
	"Unclear request: write 'Clear: no - N/10' and ask with ask_user. Question-form proposal: answer line 1, verdict below. Clear request or single-interpretation factual question: proceed directly, no verdict line.";

/** Wires the extension on a fake pi and returns the before_agent_start handler. */
function wireInjection(extension, ...extensionArgs) {
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: () => {},
		sendUserMessage: () => {},
	};
	const wired = extension(...extensionArgs);
	if (typeof wired === "function") wired(pi);
	const list = handlers.before_agent_start ?? [];
	assert.equal(list.length, 1, `exactly one before_agent_start handler must be registered, got ${list.length}`);
	return list[0];
}

/** Runs the handler against a fabricated before_agent_start event. */
function runInjection(handler, prompt, messageType) {
	const event = { prompt };
	if (messageType !== undefined) event.messageType = messageType; // key-less event when omitted
	return handler(event);
}

test("isEligiblePrompt is exported with the marker", () => {
	assert.equal(typeof isEligiblePrompt, "function", "isEligiblePrompt must be exported");
	assert.equal(typeof clarifyExtension, "function", "clarifyExtension must be exported");
	assert.equal(CLARIFY_MARKER, "[xiegent-clarify]");
});

test("a qualifying work request is eligible", () => {
	assert.equal(isEligiblePrompt(WORK_REQUEST, "user"), true);
});

test("ineligible prompts are rejected", () => {
	// Slash commands (including /clarify itself) are handled elsewhere.
	assert.equal(isEligiblePrompt("/clarify 아이콘 파란색으로", "user"), false);
	assert.equal(isEligiblePrompt("/memory 뭐가 있어?", "user"), false);
	// System-injected messages.
	assert.equal(isEligiblePrompt("<task-result>done</task-result> 뭘 더 할까", "user"), false);
	// Short answers: 4 chars or fewer after whitespace removal.
	assert.equal(isEligiblePrompt("네", "user"), false);
	assert.equal(isEligiblePrompt("응", "user"), false);
	assert.equal(isEligiblePrompt("수정해줘", "user"), false);
	assert.equal(isEligiblePrompt("  고쳐  ", "user"), false);
	// Digits only.
	assert.equal(isEligiblePrompt("12345", "user"), false);
	// Listed short answers, even when longer than 4 chars.
	assert.equal(isEligiblePrompt("스킵", "user"), false);
	assert.equal(isEligiblePrompt("진행해", "user"), false);
	assert.equal(isEligiblePrompt("skip", "user"), false);
	// A prompt that already carries the marker must not be injected again.
	assert.equal(isEligiblePrompt(`${CLARIFY_MARKER}\n${WORK_REQUEST}`, "user"), false);
	// Only real user messages qualify.
	assert.equal(isEligiblePrompt(WORK_REQUEST, "assistant"), false);
	assert.equal(isEligiblePrompt(WORK_REQUEST, undefined), false);
	assert.equal(isEligiblePrompt(WORK_REQUEST), false);
});

test("round answers are ineligible, answers with other words stay eligible", () => {
	// Digits/commas/dots only: ask_user round answers like "1,1,1,1".
	assert.equal(isEligiblePrompt("1,1,1,1", "user"), false);
	assert.equal(isEligiblePrompt("1, 2, 1", "user"), false);
	assert.equal(isEligiblePrompt("1. 2. 1.", "user"), false);
	// Answer tokens only, comma- or space-separated (latin is case-insensitive).
	assert.equal(isEligiblePrompt("동의,동의,동의,동의", "user"), false);
	assert.equal(isEligiblePrompt("동의 확인 진행", "user"), false);
	assert.equal(isEligiblePrompt("OK continue", "user"), false);
	// Any other word keeps the prompt eligible.
	assert.equal(isEligiblePrompt("1번으로 하되 범위는 줄여줘", "user"), true);
	assert.equal(isEligiblePrompt("동의하는데 이 부분은 바꿔줘", "user"), true);
});

test("the handler injects a hidden custom message for a work request", async () => {
	const handler = wireInjection(clarifyExtension);
	const returned = await runInjection(handler, WORK_REQUEST, "user");
	assert.ok(returned && typeof returned === "object", `handler must return a message object, got ${JSON.stringify(returned)}`);
	const message = returned.message;
	assert.ok(message && typeof message === "object", `handler must return { message }, got ${JSON.stringify(returned)}`);
	assert.equal(message.display, false, `injection must be hidden, got ${JSON.stringify(message)}`);
	assert.equal(message.customType, "xiegent-clarify");
	assert.ok(
		String(message.content).includes(CLARIFY_MARKER),
		`injection must carry the marker: ${JSON.stringify(message.content)}`,
	);
	assert.ok(
		String(message.content).includes(INJECTED_FIRST_LINE),
		`injection must use injected-mode instructions: ${JSON.stringify(message.content)}`,
	);
	assert.ok(
		!String(message.content).includes("First action"),
		`injection must not demand a verdict as the first action: ${JSON.stringify(message.content)}`,
	);
	for (const line of String(clarifyInstructions("docs/specs", { mode: "injected" })).split("\n")) {
		const trimmed = line.trim();
		if (trimmed) {
			assert.ok(
				String(message.content).includes(trimmed),
				`injection must embed the injected instructions, missing ${JSON.stringify(trimmed)}`,
			);
		}
	}
});

test("the handler returns nothing for excluded prompts", async () => {
	const handler = wireInjection(clarifyExtension);
	const cases = [
		["slash command", "/clarify 아이콘 파란색으로", "user"],
		["system injection", "<task-result>done</task-result> 뭘 더 할까", "user"],
		["short answer", "네", "user"],
		["four chars", "수정해줘", "user"],
		["digits only", "12345", "user"],
		["round answer digits", "1,1,1,1", "user"],
		["round answer tokens", "동의,동의,동의,동의", "user"],
		["skip word", "스킵", "user"],
		["already marked", `${CLARIFY_MARKER}\n${WORK_REQUEST}`, "user"],
		["assistant message", WORK_REQUEST, "assistant"],
		["missing messageType", WORK_REQUEST, undefined],
	];
	for (const [label, prompt, messageType] of cases) {
		const returned = await runInjection(handler, prompt, messageType);
		assert.equal(returned, undefined, `${label} must get no injection, got ${JSON.stringify(returned)}`);
	}
});

test("a custom designDir flows into the injected instructions", async () => {
	const handler = wireInjection(clarifyExtension, { designDir: "design/specs" });
	const returned = await runInjection(handler, WORK_REQUEST, "user");
	assert.ok(returned?.message, `handler must return a message object, got ${JSON.stringify(returned)}`);
	assert.ok(
		String(returned.message.content).includes("design/specs/YYYY-MM-DD-<slug>-design.md"),
		`injection must use the custom designDir: ${JSON.stringify(returned.message.content)}`,
	);
	assert.ok(
		!String(returned.message.content).includes("docs/specs"),
		`injection must not contain the default designDir: ${JSON.stringify(returned.message.content)}`,
	);
});

test("gate-off injection names no tool; gate-on injection names clarify_verdict only to forbid the call", async () => {
	const offHandler = wireInjection(clarifyExtension);
	const offReturned = await runInjection(offHandler, WORK_REQUEST, "user");
	assert.ok(offReturned?.message, `gate-off must still inject, got ${JSON.stringify(offReturned)}`);
	assert.ok(
		!String(offReturned.message.content).includes("clarify_verdict"),
		`gate-off injection must not order the missing tool: ${JSON.stringify(offReturned.message.content)}`,
	);
	const onHandler = wireInjection(clarifyExtension, { gate: emptyGateState() });
	const onReturned = await runInjection(onHandler, WORK_REQUEST, "user");
	assert.ok(onReturned?.message, `gate-on must inject, got ${JSON.stringify(onReturned)}`);
	const onContent = String(onReturned.message.content);
	assert.ok(
		onContent.includes("no verdict line and no clarify_verdict call"),
		`gate-on injection must tell a clear request to skip the verdict call: ${JSON.stringify(onContent)}`,
	);
	for (const demand of ["First action", "to clarify_verdict", "Gate blocks", "submit 'Clear:"]) {
		assert.ok(
			!onContent.includes(demand),
			`gate-on injection must not order a verdict submission (${demand}): ${JSON.stringify(onContent)}`,
		);
	}
});

test("the injection handler never marks the verdict gate pending (full block, short block, gate on)", async () => {
	const gate = emptyGateState();
	const handler = wireInjection(clarifyExtension, { gate });
	for (let turn = 0; turn < 3; turn++) {
		const returned = await runInjection(handler, WORK_REQUEST, "user");
		assert.ok(returned?.message, `turn ${turn} must still inject, got ${JSON.stringify(returned)}`);
		assert.equal(gate.verdictPending, false, `turn ${turn}: an auto-injection must not set verdictPending`);
		assert.equal(gate.commandArmed, false, `turn ${turn}: an auto-injection must not arm the command path`);
	}
});
