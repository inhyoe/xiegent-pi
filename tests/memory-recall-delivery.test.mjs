// Recalled memory lines must not become a message of their own: a sendMessage steer made pi
// run one more model request when it landed right after the final reply. The lines ride on
// the next tool result instead, or, when the run ended first, on the next run's start.
// Every case drives the REAL group entry (memory + recall-carry + retro + skilldraft, as
// pi.extensions loads it) on a fake pi against a temp memory home, with a fake classifier
// registry that says every candidate note is useful. The memory factory itself still
// registers no tool_result handler (memory-consent 5-1); recall-carry does the carrying.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import xiegentMemoryGroup from "../extensions/xiegent-memory/group.ts";
import { ensureRepo } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const BRIDGE_KEY = Symbol.for("xiegent.memory");
const NOTE_DESCRIPTION = "jest esm config needs the experimental vm modules flag";

const savedEnv = {
	PI_TASK_DEPTH: process.env.PI_TASK_DEPTH,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	XIEGENT_MEMORY_HOME: process.env.XIEGENT_MEMORY_HOME,
};

afterEach(() => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	delete globalThis[BRIDGE_KEY];
	delete globalThis[Symbol.for("xiegent.memory.recall-view.v1")];
});

/** A temp memory home nested in its own temp root (the recall log goes next to it), an agent dir, a project cwd. */
function freshStore() {
	const root = tmpDir("xmem-recall-deliver-");
	const home = path.join(root, "memory");
	fs.mkdirSync(home);
	ensureRepo(home);
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir);
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));
	process.env.XIEGENT_MEMORY_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = "0";
	const cwd = path.join(root, "work");
	fs.mkdirSync(cwd);
	return { cwd };
}

const VIEW_KEY = Symbol.for("xiegent.memory.recall-view.v1");

/** entries: the fake pi has appendEntry and registerEntryRenderer, as pi and Pi-Bolt do; without, recall falls back to notify.
 * appendThrows: appendEntry throws every time, as when the host rejects the entry; then the notify line must show instead. */
async function session({ entries = false, appendThrows = false } = {}) {
	const { cwd } = freshStore();
	const handlers = new Map();
	const tools = new Map();
	const sent = [];
	const notified = [];
	const appended = [];
	const renderers = new Map();
	const entryApi = entries
		? {
				appendEntry: (customType, data) => {
					if (appendThrows) throw new Error("appendEntry failed");
					appended.push({ customType, data });
				},
				registerEntryRenderer: (customType, renderer) => renderers.set(customType, renderer),
			}
		: {};
	const pi = {
		...entryApi,
		on: (name, handler) => {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
			return () => {};
		},
		registerTool: (tool) => tools.set(tool.name, tool),
		registerCommand: () => {},
		sendMessage: (...args) => sent.push(args),
		sendUserMessage: (...args) => sent.push(args),
	};
	await xiegentMemoryGroup(pi);
	const ctx = {
		cwd,
		hasUI: true,
		ui: { notify: (text, level) => notified.push({ text, level }), confirm: async () => true },
		sessionManager: { getBranch: () => [], getSessionId: () => "s1" },
		modelRegistry: {
			findOfType: () => ({ id: "fake-jev" }),
			classify: async () => ({ answers: { useful: { probability: 0.9 } }, stopReason: "stop" }),
		},
	};
	/** Runs every handler of one event in order and returns their results. `ctx` may be overridden (a host with no ui). */
	const fire = async (name, event = {}, ctxOverride = ctx) => {
		const results = [];
		for (const handler of handlers.get(name) ?? []) results.push(await handler({ type: name, ...event }, ctxOverride));
		return results.filter((r) => r !== undefined);
	};
	const memoryTool = tools.get("memory");
	assert.ok(memoryTool, "the memory tool is registered");
	await memoryTool.execute(
		"call",
		{ action: "add", scope: "global", target: "notes/jest-esm.md", text: `${NOTE_DESCRIPTION}\nRun jest with NODE_OPTIONS=--experimental-vm-modules when the config is ESM.` },
		undefined,
		undefined,
		ctx,
	);
	await fire("session_start", { reason: "startup" });
	const recallLines = () => notified.filter((n) => n.text.startsWith("recalled memory:"));
	/** Starts a run with a prompt that matches the note, then waits for its judging to announce. */
	const promptAndWait = async (prompt) => {
		const results = await fire("before_agent_start", { prompt, systemPromptOptions: { sections: {} } });
		// Judging is async (note reads, BM25, classifier); about 2 s here, so the cap is generous.
		for (let i = 0; i < 1000 && recallLines().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
		assert.equal(recallLines().length, 1, "the prompt's recall was announced before the test goes on");
		return results;
	};
	const toolResult = (extra = {}) =>
		fire("tool_result", { toolName: "read", toolCallId: "t1", input: {}, content: [{ type: "text", text: "file body" }], isError: false, ...extra });
	/** Starts a run with a matching prompt and waits until its recall is judged (held, appended or notified). */
	const promptAndJudge = async (prompt) => {
		await fire("before_agent_start", { prompt, systemPromptOptions: { sections: {} } });
		const judged = () => recallLines().length + appended.length + (globalThis[VIEW_KEY]?.held.length ?? 0) > 0;
		for (let i = 0; i < 1000 && !judged(); i++) await new Promise((r) => setTimeout(r, 10));
		assert.ok(judged(), "the prompt's recall was judged before the test goes on");
	};
	const toolCall = (extra = {}) => fire("tool_call", { toolName: "read", toolCallId: "t1", input: {}, ...extra });
	return { fire, sent, recallLines, promptAndWait, promptAndJudge, toolResult, toolCall, appended, renderers };
}

test("a recall is announced on screen and carried by the next tool result, never sent as a message", async () => {
	const s = await session();
	await s.promptAndWait("jest esm config fails to load");
	assert.equal(s.recallLines().length, 1, "the judge passed the note, so one screen line is shown");
	assert.ok(s.recallLines()[0].text.includes(NOTE_DESCRIPTION));
	assert.deepEqual(s.sent, [], "no sendMessage / sendUserMessage: that is what started an extra model request");

	const [carried] = await s.toolResult({ structuredContent: { ok: true } });
	assert.ok(carried, "the next tool result carries the line");
	assert.equal(carried.content[0].text, "file body", "the tool's own output stays first");
	const tail = carried.content.at(-1).text;
	assert.ok(tail.startsWith("\n[xiegent-memory:recall]\nrecalled memory: "), tail);
	assert.ok(tail.includes(`${NOTE_DESCRIPTION} (global/notes/jest-esm.md)`), tail);
	assert.deepEqual(carried.structuredContent, { ok: true }, "structuredContent is kept, not dropped");

	assert.deepEqual(await s.toolResult(), [], "a line is carried once");
	assert.deepEqual(s.sent, []);
});

test("a nested call's result (codemode script) does not take the line; the next model-facing result does", async () => {
	const s = await session();
	await s.promptAndWait("jest esm config fails to load");
	assert.deepEqual(await s.toolResult({ parentToolCallId: "outer" }), [], "nested results reach only the calling script");
	const [carried] = await s.toolResult();
	assert.ok(carried?.content.at(-1).text.includes(NOTE_DESCRIPTION));
});

test("when the run ends before any tool result, the line goes with the next run's start as a hidden message", async () => {
	const s = await session();
	await s.promptAndWait("jest esm config fails to load");
	const results = await s.fire("before_agent_start", { prompt: "what next", systemPromptOptions: { sections: {} } });
	const recall = results.find((r) => r?.message?.customType === "xiegent-memory:recall");
	assert.ok(recall, "the next run's start carries the line");
	assert.equal(recall.message.display, false, "already shown on screen when it was recalled");
	assert.ok(recall.message.content.includes(`${NOTE_DESCRIPTION} (global/notes/jest-esm.md)`));
	assert.deepEqual(await s.toolResult(), [], "taken once");
	assert.deepEqual(s.sent, []);
});

test("on screen a prompt's recall waits for the run's first top-level call and is an entry linked to it, not a notify line", async () => {
	const s = await session({ entries: true });
	await s.promptAndJudge("jest esm config fails to load");
	assert.equal(s.recallLines().length, 0, "no notify line: pi-stereo-view would put it in Conversation");
	assert.equal(s.appended.length, 0, "held: the run has no tool call to link to yet");

	await s.toolCall({ toolName: "bash", toolCallId: "outer/1", parentToolCallId: "outer", input: {} });
	assert.equal(s.appended.length, 0, "a nested call is drawn under its caller, so it is not linked to");

	await s.toolCall();
	assert.equal(s.appended.length, 1);
	const [entry] = s.appended;
	assert.equal(entry.customType, "xiegent-memory:recall");
	assert.equal(entry.data.parentToolCallId, "t1", "linked to the call, so pi-stereo-view shows it in Activity under that call");
	assert.deepEqual(entry.data.lines, [`recalled memory: ${NOTE_DESCRIPTION} (global/notes/jest-esm.md)`]);

	const renderer = s.renderers.get("xiegent-memory:recall");
	assert.ok(renderer, "the entry has a renderer, or pi would draw nothing");
	const drawn = renderer({ type: "custom", customType: entry.customType, data: entry.data }, { expanded: false }, { fg: (_color, text) => text });
	assert.ok(drawn.render(400).join("\n").includes(NOTE_DESCRIPTION), "the line keeps its wording");

	// pi's TUI rejects a line wider than the pane: Korean takes 2 cells, and a note's ESC must not reach the terminal.
	const { visibleWidth } = await import("@earendil-works/pi-tui");
	const korean = "recalled memory: 회고: 메모리 상기 알림이 대화 메시지로 들어감 \u001b[31mred (project/notes/retro-x.md)";
	const wide = renderer({ type: "custom", customType: entry.customType, data: { lines: [korean, 7] } }, { expanded: false }, { fg: (_color, text) => text });
	for (const width of [2, 15, 31, 80]) {
		const rows = wide.render(width);
		for (const row of rows) assert.ok(visibleWidth(row) <= width, `width ${width}: ${JSON.stringify(row)} is ${visibleWidth(row)} cells`);
		assert.equal(rows.join("").includes("\u001b"), false, "ESC is replaced");
		assert.equal(rows.join("").replace(/\s/g, ""), korean.replace(/\u001b/g, "").replace(/\s/g, ""), `width ${width}: no text is lost`);
	}
	assert.equal(renderer({ type: "custom", customType: entry.customType, data: { lines: [] } }, { expanded: false }, { fg: (_c, t) => t }), undefined, "nothing to draw");

	const [carried] = await s.toolResult();
	assert.ok(carried?.content.at(-1).text.includes(NOTE_DESCRIPTION), "the model still gets the line on the next tool result");
	await s.toolCall({ toolCallId: "t2" });
	assert.equal(s.appended.length, 1, "shown once");
	assert.deepEqual(s.sent, []);
});

test("a run that ends with no tool call shows the held recall unlinked", async () => {
	const s = await session({ entries: true });
	await s.promptAndJudge("jest esm config fails to load");
	assert.equal(s.appended.length, 0);
	await s.fire("agent_end");
	assert.equal(s.appended.length, 1);
	assert.equal("parentToolCallId" in s.appended[0].data, false, "no call to link to");
	assert.equal(s.recallLines().length, 0);
});

test("a recall found by a tool call is shown at once, linked to the run's latest top-level call", async () => {
	const s = await session({ entries: true });
	await s.fire("before_agent_start", { prompt: "hello", systemPromptOptions: { sections: {} } });
	await s.toolCall({ toolName: "bash", toolCallId: "t9", input: { command: "jest esm config fails to load" } });
	for (let i = 0; i < 1000 && s.appended.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
	assert.equal(s.appended.length, 1);
	assert.equal(s.appended[0].data.parentToolCallId, "t9");
	assert.equal(s.recallLines().length, 0);
});

test("the entry renderer replaces C1 controls (U+0080~U+009F) as well, keeping the text and the width at every size", async () => {
	const s = await session({ entries: true });
	await s.promptAndJudge("jest esm config fails to load");
	await s.toolCall();
	const renderer = s.renderers.get("xiegent-memory:recall");
	assert.ok(renderer, "the entry has a renderer");
	const { visibleWidth } = await import("@earendil-works/pi-tui");
	// U+009B is ESC's 8-bit twin and starts a terminal sequence; U+0085 is C1 next-line.
	const c1 = "recalled memory: \u009b31mred\u0085bold\u009b0m 회고 🙂 (project/notes/c1.md)";
	const drawn = renderer({ type: "custom", customType: "xiegent-memory:recall", data: { lines: [c1] } }, { expanded: false }, { fg: (_c, t) => t });
	for (const width of [2, 15, 80]) {
		const rows = drawn.render(width);
		for (const row of rows) assert.ok(visibleWidth(row) <= width, `width ${width}: ${JSON.stringify(row)} is ${visibleWidth(row)} cells`);
		const all = rows.join("");
		assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(all), false, `width ${width}: no control character reaches the terminal`);
		assert.equal(all.replace(/\s/g, ""), c1.replace(/[\u0080-\u009f]/g, "").replace(/\s/g, ""), `width ${width}: no text is lost`);
	}
});

test("when appendEntry throws, a tool call's recall is shown as one notify line instead of vanishing", async () => {
	const s = await session({ entries: true, appendThrows: true });
	await s.fire("before_agent_start", { prompt: "hello", systemPromptOptions: { sections: {} } });
	await s.toolCall({ toolName: "bash", toolCallId: "t9", input: { command: "jest esm config fails to load" } });
	for (let i = 0; i < 1000 && s.recallLines().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
	assert.equal(s.appended.length, 0, "the entry could not be written");
	assert.equal(s.recallLines().length, 1, "one notify line, so the recall is not lost on screen");
	assert.equal(s.recallLines()[0].level, "info");
	assert.ok(s.recallLines()[0].text.includes(NOTE_DESCRIPTION), s.recallLines()[0].text);
});

test("when appendEntry throws, a held recall is notified at the run's first top-level call, and at agent_end without one", async () => {
	const s = await session({ entries: true, appendThrows: true });
	await s.promptAndJudge("jest esm config fails to load");
	assert.equal(s.appended.length, 0);
	assert.equal(s.recallLines().length, 0, "held: the run has no tool call to link to yet");
	await s.toolCall({ toolName: "bash", toolCallId: "outer/1", parentToolCallId: "outer", input: {} });
	assert.equal(s.recallLines().length, 0, "a nested call flushes nothing");
	await s.toolCall();
	assert.equal(s.recallLines().length, 1, "the flushing handler's ctx.ui.notify shows the line");
	assert.equal(s.recallLines()[0].level, "info");
	assert.ok(s.recallLines()[0].text.includes(NOTE_DESCRIPTION), s.recallLines()[0].text);
	await s.fire("agent_end");
	assert.equal(s.recallLines().length, 1, "shown once");

	const noCall = await session({ entries: true, appendThrows: true });
	await noCall.promptAndJudge("jest esm config fails to load");
	assert.equal(noCall.recallLines().length, 0);
	await noCall.fire("agent_end");
	assert.equal(noCall.recallLines().length, 1, "a run that ends with no call still shows the line");
	assert.ok(noCall.recallLines()[0].text.includes(NOTE_DESCRIPTION), noCall.recallLines()[0].text);
});

test("a failed held flush stays silent, not throwing, when the handler's ctx has no ui or its notify throws", async () => {
	process.env.PI_TASK_DEPTH = "0";
	const handlers = new Map();
	const carry = await import(new URL("../extensions/xiegent-memory/recall-carry.ts?copy=notify-ctx", import.meta.url).href);
	carry.default({
		on: (name, handler) => {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		appendEntry: () => {
			throw new Error("appendEntry failed");
		},
		registerEntryRenderer: () => {},
	});
	const beforeAgentStart = handlers.get("before_agent_start")[0];
	const toolCall = handlers.get("tool_call")[0];
	let n = 0;
	for (const ctx of [undefined, {}, { ui: {} }, { ui: { notify: () => { throw new Error("no terminal"); } } }]) {
		await beforeAgentStart({ type: "before_agent_start" }, ctx);
		assert.equal(carry.showRecall(["recalled memory: x (global/notes/x.md)"]), true, "held until the run's first call");
		assert.equal(await toolCall({ type: "tool_call", toolCallId: `t${++n}` }, ctx), undefined, "the handler does not throw");
		assert.equal(globalThis[VIEW_KEY].held.length, 0, "the failed flush did not keep the lines waiting");
	}
});

test("the screen state is shared through globalThis: one module copy shows through another copy's appendEntry", async () => {
	delete globalThis[VIEW_KEY];
	try {
		const copyA = await import(new URL("../extensions/xiegent-memory/recall-carry.ts?copy=view-a", import.meta.url).href);
		const copyB = await import(new URL("../extensions/xiegent-memory/recall-carry.ts?copy=view-b", import.meta.url).href);
		process.env.PI_TASK_DEPTH = "0";
		assert.equal(copyA.showRecall(["recalled memory: x (global/notes/x.md)"]), false, "no factory loaded yet: the caller falls back to notify");
		const appended = [];
		copyB.default({ on: () => {}, appendEntry: (customType, data) => appended.push({ customType, data }), registerEntryRenderer: () => {} });
		assert.equal(copyA.showRecall(["recalled memory: x (global/notes/x.md)"]), true);
		assert.deepEqual(appended, [{ customType: "xiegent-memory:recall", data: { lines: ["recalled memory: x (global/notes/x.md)"] } }]);
	} finally {
		delete globalThis[VIEW_KEY];
	}
});

test("session shutdown drops lines no request carried", async () => {
	const s = await session();
	await s.promptAndWait("jest esm config fails to load");
	await s.fire("session_shutdown");
	assert.deepEqual(await s.toolResult(), []);
	const results = await s.fire("before_agent_start", { prompt: "again", systemPromptOptions: { sections: {} } });
	assert.equal(results.some((r) => r?.message?.customType === "xiegent-memory:recall"), false);
});

test("the queue is shared through globalThis: lines queued by one module copy are carried by another copy's handlers", async () => {
	const QUEUE_KEY = Symbol.for("xiegent.memory.recall-queue.v1");
	delete globalThis[QUEUE_KEY];
	try {
		const copyA = await import(new URL("../extensions/xiegent-memory/recall-carry.ts?copy=a", import.meta.url).href);
		const copyB = await import(new URL("../extensions/xiegent-memory/recall-carry.ts?copy=b", import.meta.url).href);
		const handlers = new Map();
		process.env.PI_TASK_DEPTH = "0";
		copyB.default({
			on: (name, handler) => {
				const list = handlers.get(name) ?? [];
				list.push(handler);
				handlers.set(name, list);
			},
		});
		const toolResult = handlers.get("tool_result")?.[0];
		assert.ok(toolResult, "copy B registered a tool_result handler");
		const event = { content: [{ type: "text", text: "file body" }] };

		copyA.queueRecall(["recalled memory: x (global/notes/x.md)"]);
		const carried = await toolResult(event);
		assert.equal(carried?.content.at(-1).text, "\n[xiegent-memory:recall]\nrecalled memory: x (global/notes/x.md)");
		assert.equal(await toolResult(event), undefined, "a line is carried once");

		copyA.queueRecall(["recalled memory: y (global/notes/y.md)"]);
		copyA.clearRecall();
		const beforeAgentStart = handlers.get("before_agent_start")?.[0];
		assert.ok(beforeAgentStart, "copy B registered a before_agent_start handler");
		assert.equal(await beforeAgentStart(), undefined, "copy A's clearRecall emptied the shared queue");
	} finally {
		delete globalThis[QUEUE_KEY];
	}
});
