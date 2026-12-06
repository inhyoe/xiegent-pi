// Progress updates shown as body text (extensions/xiegent-task/narration.ts, issue #193).
// Drives both the pure helpers and the real xiegent-task + xiegent-review factories wired in pi's
// message_end / context order.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOD = path.join(HERE, "..", "extensions", "xiegent-task", "narration.ts");
const TASK_INDEX = path.join(HERE, "..", "extensions", "xiegent-task", "index.ts");
const REVIEW_INDEX = path.join(HERE, "..", "extensions", "xiegent-review", "index.ts");

const narration = await import(pathToFileURL(MOD).href);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xg-narration-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// Real signature prefixes observed in session 2026-11-17T01-34-58 (issue #193).
const SIG_THINKING = "CAQS/UUKEAgTGAI4AUIIdGhpbmtpbmcS6kUYAXLI5G0AAAA=";
const SIG_NARRATION = "CAQS5BMKEQgTGAI4AUIJbmFycmF0aW9uEs8TEgH5fQ0AAAA=";

function assistantTurn(content, extra = {}) {
	return { role: "assistant", stopReason: "toolUse", model: "claude-opus-5-5", content, ...extra };
}

test("isProgressUpdate distinguishes narration signatures from reasoning, empty, redacted and malformed inputs", () => {
	assert.equal(narration.isProgressUpdate({ type: "thinking", thinking: "예, 확인합니다.", thinkingSignature: SIG_NARRATION }), true);
	assert.equal(narration.isProgressUpdate({ type: "thinking", thinking: "I need to check...", thinkingSignature: SIG_THINKING }), false);
	// Omitted display mode sends empty thinking text; nothing to show.
	assert.equal(narration.isProgressUpdate({ type: "thinking", thinking: "   ", thinkingSignature: SIG_NARRATION }), false);
	assert.equal(narration.isProgressUpdate({ type: "thinking", thinking: "secret", thinkingSignature: SIG_NARRATION, redacted: true }), false);
	assert.equal(narration.isProgressUpdate({ type: "thinking", thinking: "no sig" }), false);
	assert.equal(narration.isProgressUpdate({ type: "thinking", thinking: "short", thinkingSignature: "abc" }), false);
	assert.equal(narration.isProgressUpdate({ type: "text", text: "narration", textSignature: SIG_NARRATION }), false);
	assert.equal(narration.isProgressUpdate(null), false);
	assert.equal(narration.isProgressUpdate(["thinking"]), false);
});

test("withNarrationCopies inserts a marked text copy after each progress update and stripNarrationCopies restores the exact wire content", () => {
	const reasoning = { type: "thinking", thinking: "I need to check whether the user is asking...", thinkingSignature: SIG_THINKING };
	const update = { type: "thinking", thinking: "  예, 직접 판단하고 있습니다. 먼저 기록을 확인합니다.  ", thinkingSignature: SIG_NARRATION };
	const call = { type: "toolCall", id: "toolu_1", name: "bash", arguments: { command: "git status" } };
	const original = assistantTurn([reasoning, update, call]);
	const snapshot = structuredClone(original);

	const replaced = narration.withNarrationCopies(original);
	assert.deepEqual(original, snapshot, "input message must not be mutated");
	assert.equal(replaced.content.length, 4);
	assert.equal(replaced.content[0], reasoning);
	assert.equal(replaced.content[1], update);
	assert.deepEqual(replaced.content[2], {
		type: "text",
		text: "예, 직접 판단하고 있습니다. 먼저 기록을 확인합니다.",
		textSignature: narration.NARRATION_COPY_SIGNATURE,
	});
	assert.equal(replaced.content[3], call);

	// Idempotent: a second message_end pass must not duplicate the copy.
	assert.equal(narration.withNarrationCopies(replaced), undefined);

	// Provider context stripping restores the turn verbatim while keeping unrelated text blocks and object identity on untouched messages.
	const userMsg = { role: "user", content: [{ type: "text", text: "확인해" }] };
	const plainAssistant = assistantTurn([{ type: "text", text: "일반 본문", textSignature: "provider-sig-kept" }], { stopReason: "stop" });
	const stripped = narration.stripNarrationCopies([userMsg, replaced, plainAssistant]);
	assert.equal(stripped[0], userMsg);
	assert.equal(stripped[2], plainAssistant);
	assert.deepEqual(stripped[1], original);
	assert.equal(narration.stripNarrationCopies(stripped), undefined);
});

test("withNarrationCopies skips messages with no progress update, non-assistant roles, or duplicate body text", () => {
	assert.equal(narration.withNarrationCopies({ role: "user", content: [{ type: "thinking", thinking: "x", thinkingSignature: SIG_NARRATION }] }), undefined);
	assert.equal(narration.withNarrationCopies(assistantTurn([{ type: "thinking", thinking: "reasoning", thinkingSignature: SIG_THINKING }])), undefined);
	assert.equal(
		narration.withNarrationCopies(
			assistantTurn([
				{ type: "thinking", thinking: "이미 본문에 있음", thinkingSignature: SIG_NARRATION },
				{ type: "text", text: "이미 본문에 있음" },
			]),
		),
		undefined,
	);
	assert.equal(narration.withNarrationCopies(null), undefined);
	assert.equal(narration.withNarrationCopies({ role: "assistant", content: "not-an-array" }), undefined);
});

function chainedBus() {
	const handlers = new Map();
	const pi = {
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerTool: () => {},
		registerCommand: () => {},
		registerProvider: () => {},
		registerMessageRenderer: () => {},
		registerFlag: () => {},
		registerShortcut: () => {},
		sendMessage: async () => {},
		sendUserMessage: () => {},
	};
	return {
		pi,
		handlers,
		async emitMessageEnd(message, ctx = {}) {
			let cur = message;
			for (const h of handlers.get("message_end") ?? []) {
				const r = await h({ type: "message_end", message: cur }, ctx);
				if (r?.message) cur = r.message;
			}
			return cur;
		},
		async emitContext(messages, ctx = {}) {
			let cur = messages;
			for (const h of handlers.get("context") ?? []) {
				const r = await h({ type: "context", messages: cur }, ctx);
				if (r?.messages) cur = r.messages;
			}
			return cur;
		},
		async emitToolResult(content, ctx = {}) {
			let cur = content;
			for (const h of handlers.get("tool_result") ?? []) {
				const r = await h({ type: "tool_result", toolName: "bash", toolCallId: "1", input: {}, content: cur, isError: false }, ctx);
				if (r?.content) cur = r.content;
			}
			return cur;
		},
	};
}

async function loadRealStack({ depth, narrationFlag } = {}) {
	const saved = {
		PI_TASK_DEPTH: process.env.PI_TASK_DEPTH,
		XIEGENT_STATE_DIR: process.env.XIEGENT_STATE_DIR,
		XIEGENT_NARRATION: process.env.XIEGENT_NARRATION,
		XIEGENT_REPLYCHECK: process.env.XIEGENT_REPLYCHECK,
	};
	if (depth === undefined) delete process.env.PI_TASK_DEPTH;
	else process.env.PI_TASK_DEPTH = depth;
	if (narrationFlag === undefined) delete process.env.XIEGENT_NARRATION;
	else process.env.XIEGENT_NARRATION = narrationFlag;
	delete process.env.XIEGENT_REPLYCHECK;
	process.env.XIEGENT_STATE_DIR = fs.mkdtempSync(path.join(tmp, "state-"));
	try {
		const bus = chainedBus();
		const { default: taskFactory } = await import(pathToFileURL(TASK_INDEX).href);
		const { default: reviewFactory } = await import(pathToFileURL(REVIEW_INDEX).href);
		// Same load order as package.json pi.extensions: xiegent-task first, xiegent-review second.
		await taskFactory(bus.pi);
		await reviewFactory(bus.pi);
		return bus;
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

test("real extension stack promotes narration for TUI/replycheck and strips the copy before the next provider call", async () => {
	const bus = await loadRealStack();
	for (const h of bus.handlers.get("turn_start") ?? []) await h({ type: "turn_start" }, {});

	// An English progress update in a narration block had 0 text blocks before; now message_end
	// exposes it as body text so replycheck catches the English drift on the following tool result,
	// while context strips the copy so Anthropic receives the untouched thinking + toolCall blocks.
	const turn = assistantTurn([
		{ type: "thinking", thinking: "Planning the git check.", thinkingSignature: SIG_THINKING },
		{
			type: "thinking",
			thinking: "Checking the repository status and open pull requests before answering your question.",
			thinkingSignature: SIG_NARRATION,
		},
		{ type: "toolCall", id: "toolu_1", name: "bash", arguments: { command: "git status" } },
	]);
	const afterEnd = await bus.emitMessageEnd(turn);
	assert.equal(afterEnd.content.filter((b) => b.type === "text").length, 1);

	const ctx = {
		sessionManager: {
			getBranch: () => [{ type: "message", message: { role: "user", content: [{ type: "text", text: "상태 확인해" }] } }],
		},
	};
	const toolOut = await bus.emitToolResult([{ type: "text", text: "깨끗함" }], ctx);
	assert.ok(
		toolOut.some((b) => b.type === "text" && b.text.includes("[xiegent-replycheck]")),
		`replycheck saw the promoted English narration: ${JSON.stringify(toolOut)}`,
	);

	const sentToProvider = await bus.emitContext([afterEnd]);
	assert.deepEqual(sentToProvider, [turn]);
});

test("real xiegent-task factory promotes narration in child sessions too and honours XIEGENT_NARRATION=off", async () => {
	const childBus = await loadRealStack({ depth: "1" });
	const turn = assistantTurn([
		{ type: "thinking", thinking: "파일을 읽습니다.", thinkingSignature: SIG_NARRATION },
		{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } },
	]);
	const promoted = await childBus.emitMessageEnd(turn);
	assert.equal(promoted.content[1].type, "text");
	assert.equal(promoted.content[1].text, "파일을 읽습니다.");
	assert.deepEqual(await childBus.emitContext([promoted]), [turn]);

	const offBus = await loadRealStack({ narrationFlag: "off" });
	assert.equal(await offBus.emitMessageEnd(turn), turn);
});
