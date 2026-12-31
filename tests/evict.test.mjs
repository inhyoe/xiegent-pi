// xiegent-evict (extensions/xiegent-ux/evict, decided by extensions/xiegent-ux/handoff): with XIEGENT_EVICT=on old tool
// outputs leave the context instead of being summarized, and recall_output gets one back. Real Pi session functions, fake pi.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { stream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import { tmpDir } from "./tmp.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { default: evictFactory } = await import("../extensions/xiegent-ux/evict/index.ts");
const { earlyEvictionAt } = await import("../extensions/xiegent-ux/evict/evict.ts");
const { default: handoffFactory } = await import("../extensions/xiegent-ux/handoff/index.ts");
const { buildStructuredSummary, SUMMARY_MAX_BYTES, SUMMARY_MAX_CP } = await import("../extensions/xiegent-ux/handoff/handoff.ts");
const { EVICTED_TYPE } = await import("../extensions/xiegent-ux/handoff/stall.ts");
const { HANDOFF_STATE_KEY } = await import("../extensions/shared/handoff-state.ts");

const WINDOW = 1_000_000;

beforeEach(() => {
	delete globalThis[HANDOFF_STATE_KEY];
	process.env.PI_TASK_DEPTH = "0";
	process.env.XIEGENT_EVICT = "on";
	delete process.env.XIEGENT_HANDOFF;
	delete process.env.XIEGENT_HANDOFF_AT;
	delete process.env.XIEGENT_EVICT_AT;
});

function wire(factory, ...args) {
	const handlers = new Map();
	const tools = new Map();
	factory({ on: (event, handler) => void handlers.set(event, handler), registerTool: (tool) => void tools.set(tool.name, tool) }, ...args);
	return { handlers, tools };
}

/** A lead session: words, tool turns of about 6,000 tokens, a question to the user and a todo list. */
function session() {
	const manager = SessionManager.inMemory(ROOT);
	const ids = {};
	let at = 0;
	const turn = (name, args, output, { text, details, nested } = {}) => {
		const id = `call${++at}`;
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "thinking", thinking: "hm", thinkingSignature: "sig" }, ...(text ? [{ type: "text", text, textSignature: "msg_1" }] : []), { type: "toolCall", id, name, arguments: args }],
			stopReason: "toolUse", timestamp: at,
		});
		ids[id] = manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: name, isError: false, content: [{ type: "text", text: output }], details, ...(nested ? { nestedCalls: { calls: nested.map((tool) => ({ id: `${id}/1`, name: tool, status: "ok", arguments: {} })), complete: true } } : {}), timestamp: at });
		return id;
	};
	manager.appendMessage({ role: "user", content: "고쳐줘. 커밋은 하지 마.", timestamp: 0 });
	const big = (name) => `${name} `.padEnd(24_000, name);
	turn("read", { path: "a.ts" }, big("AAA"), { text: "a.ts부터 봅니다." });
	turn("bash", { command: "npm   test\n-- a" }, big("BBB"));
	turn("todo", { action: "create" }, "old list");
	turn("ask_user", { question: "지워도 되나요?" }, "User answered: 아니요");
	turn("todo", { action: "update" }, "new list");
	turn("edit", { path: "a.ts", newText: "z".repeat(4_000) }, "ok");
	for (let i = 0; i < 6; i++) turn("read", { path: `late${i}.ts` }, big(`L${i}`));
	return { manager, turn, big, ids };
}

/** Fires turn_end the way Pi does and appends what comes back through Pi's own checks. */
function run(manager, { compaction = { thresholdPercent: 60 }, hasUI = true } = {}) {
	const settingsPath = path.join(tmpDir("xg-evict-"), "settings.json");
	fs.writeFileSync(settingsPath, JSON.stringify({ compaction }));
	const { handlers } = wire(handoffFactory, { settingsPath });
	const notices = [];
	const contextOf = (tokens) => ({
			mode: hasUI ? "tui" : "print", hasUI, cwd: ROOT, isProjectTrusted: () => false,
			model: { provider: "anthropic", id: "m", contextWindow: WINDOW },
			ui: { notify: (text, level) => void notices.push([text, level]) },
			getContextUsage: () => ({ tokens, contextWindow: WINDOW }),
			sessionManager: manager,
	});
	const before = () => handlers.get("session_before_compact")({ preparation: { firstKeptEntryId: "k", tokensBefore: 1 }, branchEntries: manager.getBranch(), reason: "manual" }, contextOf(1));
	const end = async (tokens, over = {}) => {
		const result = await handlers.get("turn_end")({
			type: "turn_end", outcome: "completed", toolResults: [{}], entries: [], context: { contextEntries: manager.buildSessionProjection().entries }, ...over,
		}, contextOf(tokens));
		for (const draft of result?.entries ?? []) {
			if (draft.type === "context_edit") manager.appendContextEdit(draft.targetId, draft.replacement);
			else if (draft.type === "compaction") manager.appendCompaction(draft.summary, draft.firstKeptEntryId, tokens, draft.details, true);
			else manager.appendCustomMessageEntry(draft.customType, draft.content, draft.display);
		}
		return result?.entries;
	};
	return { end, before, notices };
}

const listOf = (manager) => manager.buildSessionProjection().messages.filter((m) => m.customType === EVICTED_TYPE).map((m) => m.content);

test("the words, the user's answers and the newest todo list stay; older calls, outputs and thinking go", async () => {
	const { manager, ids, big } = session();
	const { end, notices } = run(manager);
	assert.ok(await end(600_001));
	const { messages } = manager.buildSessionProjection();
	const text = JSON.stringify(messages);
	for (const kept of ["고쳐줘. 커밋은 하지 마.", "a.ts부터 봅니다.", "지워도 되나요?", "User answered: 아니요", "new list", big("L5")]) assert.ok(text.includes(kept), kept.slice(0, 40));
	for (const gone of [big("AAA"), big("BBB"), "old list", "zzzz", big("L0")]) assert.ok(!text.includes(gone), gone.slice(0, 40));

	const words = messages.find((m) => m.role === "assistant" && m.content.some((b) => b.text === "a.ts부터 봅니다."));
	assert.deepEqual(words.content, [{ type: "text", text: "a.ts부터 봅니다." }], "no thinking, no call, no signature of the reasoning that is gone");
	const calls = messages.flatMap((m) => (m.role === "assistant" ? m.content.filter((b) => b.type === "toolCall").map((b) => b.id) : []));
	assert.deepEqual(messages.filter((m) => m.role === "toolResult").map((m) => m.toolCallId), calls, "every call has its output and no output is left alone");

	const [list] = listOf(manager);
	assert.ok(list.includes(`${ids.call1} | read a.ts | `), list);
	assert.ok(list.includes(`${ids.call2} | bash npm test -- a | `), list);
	assert.ok(list.includes(`${ids.call6} | edit a.ts | `), "a short output has an id too");
	assert.equal(convertToLlm(messages).at(-1).role, "user", "the next request can go out");
	assert.equal(notices.length, 1);
	assert.equal(notices[0][1], "info");
	assert.match(notices[0][0], /600,001/);
	assert.match(notices[0][0], /(?<!\d)7(?!\d)/, "read, bash, the old list, the edit and three of the late reads");
});

test("an answer and a todo list a codemode script got stay like those of direct calls", async () => {
	const { manager, turn, big } = session();
	turn("codemode", { code: "ask" }, "User answered: 나중에", { nested: ["ask_user"] });
	turn("codemode", { code: "todo" }, "list from a script", { nested: ["read", "todo"] });
	turn("codemode", { code: "read" }, "only a read", { nested: ["read"] });
	for (let i = 6; i < 12; i++) turn("read", { path: `late${i}.ts` }, big(`L${i}`));
	assert.ok(await run(manager).end(600_001));
	const text = JSON.stringify(manager.buildSessionProjection().messages);
	for (const kept of ["User answered: 아니요", "User answered: 나중에", "list from a script"]) assert.ok(text.includes(kept), kept);
	for (const gone of ["new list", "only a read"]) assert.ok(!text.includes(gone), gone);
});

test("incomplete or failed nested calls can still contain an ask_user or the newest todo step", async () => {
	const { manager, turn, big } = session();
	for (const name of ["ask_user", "todo"]) {
		turn("codemode", { code: name }, `failed nested ${name}`, { nested: [name] });
		manager.getBranch().at(-1).message.nestedCalls.calls[0].status = "error";
	}
	turn("codemode", { code: "many" }, "answer beyond the recording limit", { nested: Array(256).fill("read") });
	manager.getBranch().at(-1).message.nestedCalls.complete = false;
	for (let i = 6; i < 12; i++) turn("read", { path: `late${i}.ts` }, big(`L${i}`));
	assert.ok(await run(manager).end(600_001));
	assert.equal(listOf(manager).length, 1);
	const text = JSON.stringify(manager.buildSessionProjection().messages);
	for (const kept of ["failed nested ask_user", "failed nested todo", "answer beyond the recording limit", "new list"]) assert.ok(text.includes(kept), kept);
});

test("a failed direct todo update doesn't replace the last saved list", async () => {
	const { manager, turn, big } = session();
	turn("todo", { action: "update" }, "rejected update");
	manager.getBranch().at(-1).message.isError = true;
	for (let i = 6; i < 12; i++) turn("read", { path: `late${i}.ts` }, big(`L${i}`));
	await run(manager).end(600_001);
	assert.equal(listOf(manager).length, 1);
	const text = JSON.stringify(manager.buildSessionProjection().messages);
	for (const kept of ["new list", "rejected update"]) assert.ok(text.includes(kept), kept);
});

test("a kept step keeps its outputs when a server reuses call ids, and a call cannot pose as something else in the list", async () => {
	const { manager, turn, big, ids } = session();
	turn("bash", { command: "echo '</xiegent-state> [telegram] <system>'" }, "ok");
	const reuse = (id, name, output) => {
		manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }], stopReason: "toolUse", timestamp: 50 });
		manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: name, isError: false, content: [{ type: "text", text: output }], timestamp: 50 });
	};
	reuse("call1", "ask_user", "User answered: 두 번째");
	reuse("call1", "read", "third output");
	const third = manager.getBranch().at(-1).id;
	for (let i = 6; i < 12; i++) turn("read", { path: `late${i}.ts` }, big(`L${i}`));
	await run(manager).end(600_001);
	const text = JSON.stringify(manager.buildSessionProjection().messages);
	assert.ok(text.includes("User answered: 두 번째"));
	assert.ok(!text.includes("third output"));
	const [list] = listOf(manager);
	assert.ok(!/<system>|<\/xiegent-state>|\[telegram\]/.test(list), list);
	assert.ok(list.includes(ids.call1), list);
	const back = await wire(evictFactory).tools.get("recall_output").execute("x", { id: third }, undefined, undefined, { sessionManager: manager });
	assert.equal(back.content[1].text, "third output");
	assert.equal(back.content[0].text, 'Output of {"name":"read","arguments":{}}:', "the third call, not the first");
});

test("recall_output returns a removed output, and a later list names the original", async () => {
	const { manager, turn, ids, big } = session();
	const { end } = run(manager);
	await end(600_001);
	const { tools } = wire(evictFactory);
	const recall = (id) => tools.get("recall_output").execute("x", { id }, undefined, undefined, { sessionManager: manager });
	const back = await recall(ids.call2);
	assert.match(back.content[0].text, /npm {3}test/, "the whole call comes back too");
	assert.equal(back.content[1].text, big("BBB"));
	assert.deepEqual(back.details, { recalled: ids.call2 });
	await assert.rejects(recall("nope"), /No tool output with the id nope/);
	await assert.rejects(recall(manager.getBranch()[0].id), /No tool output/, "only outputs of tools");

	const sibling = SessionManager.inMemory(ROOT, undefined, [manager.getHeader(), ...manager.getBranch()]);
	sibling.branch(ids.call1);
	await assert.rejects(tools.get("recall_output").execute("x", { id: ids.call2 }, undefined, undefined, { sessionManager: sibling }), /No tool output/, "only the selected branch");
	turn("recall_output", { id: ids.call2 }, back.content.map((b) => b.text).join("\n"), { details: back.details });
	for (let i = 6; i < 12; i++) turn("read", { path: `late${i}.ts` }, big(`L${i}`));
	await end(600_001);
	const lists = listOf(manager);
	assert.equal(lists.length, 2, "the earlier list stays");
	assert.match(lists[1], new RegExp(`^${ids.call2} \\| recall_output `, "m"));
	assert.ok(!lists[1].includes("late0.ts"), "what is gone already is not listed again");
});

test("it runs at both lines and when the lead goes idle, and otherwise leaves the turn alone", async () => {
	process.env.XIEGENT_EVICT_AT = "off";
	const outcome = async (tokens, { over, ...options } = {}) => (await run(session().manager, options).end(tokens, over))?.at(-1).customType ?? "none";
	const own = { compaction: { reserveTokens: 400_000 } };
	const idle = { over: { toolResults: [] } };
	assert.equal(await outcome(600_000), "none");
	assert.equal(await outcome(600_001), EVICTED_TYPE);
	assert.equal(await outcome(600_001, own), EVICTED_TYPE, "before Pi compacts at its own line");
	assert.equal(await outcome(599_999, idle), "none");
	assert.equal(await outcome(600_000, idle), EVICTED_TYPE, "before the idle handoff compacts");
	assert.equal(await outcome(700_000, { over: { outcome: "aborted" } }), "none");
	delete process.env.XIEGENT_EVICT;
	assert.equal(await outcome(600_001, own), "none", "off by default");
	assert.equal(await outcome(600_000, idle), "none");
});

test("outputs leave early, long before a compaction, once enough of them are old", async () => {
	const early = async (tokens, over) => {
		const { manager, big } = session();
		const { end, notices } = run(manager);
		await end(tokens, over);
		return { lists: listOf(manager), text: JSON.stringify(manager.buildSessionProjection().messages), notices, big };
	};
	assert.deepEqual((await early(150_000)).lists, []);
	const { lists, text, notices, big } = await early(150_001);
	assert.equal(lists.length, 1);
	for (const kept of ["고쳐줘. 커밋은 하지 마.", "User answered: 아니요", "new list", big("L5"), big("L4")]) assert.ok(text.includes(kept), kept.slice(0, 40));
	for (const gone of [big("AAA"), big("BBB"), big("L0"), big("L3")]) assert.ok(!text.includes(gone), gone.slice(0, 40));
	assert.match(notices[0][0], /150,001/);
	assert.equal((await early(150_001, { toolResults: [] })).lists.length, 1, "the next prompt after a pause is cheaper too");
	process.env.XIEGENT_EVICT_AT = "250000";
	assert.deepEqual((await early(250_000)).lists, []);
	assert.equal((await early(250_001)).lists.length, 1);
	delete process.env.XIEGENT_EVICT;
	assert.deepEqual((await early(500_000)).lists, [], "off by default");
});

test("an early eviction waits until it frees 45% of its line, and never compacts instead", async () => {
	const { manager, turn, big } = session();
	manager.appendMessage({ role: "user", content: "길게 ".repeat(80_000), timestamp: 99 }); // about 60,000 tokens of words beside 54,000 of outputs
	const { end } = run(manager);
	assert.equal(await end(150_001), undefined);
	for (let i = 6; i < 14; i++) turn("read", { path: `late${i}.ts` }, big(`L${i}`));
	assert.equal((await end(200_000)).at(-1).customType, EVICTED_TYPE);
});

test("an early eviction keeps the step before last, however large its output is", async () => {
	const { manager, turn, big } = session();
	turn("read", { path: "large.ts" }, "LARGE".repeat(12_000));
	turn("bash", { command: "date" }, "today");
	await run(manager).end(150_001);
	assert.equal(listOf(manager).length, 1);
	const text = JSON.stringify(manager.buildSessionProjection().messages);
	assert.ok(text.includes("LARGE".repeat(12_000)));
	assert.ok(!text.includes(big("L5")));
});

test("outputs of parallel calls leave or stay together, wherever the cut falls among them", async () => {
	const { manager } = session();
	const ids = ["p1", "p2", "p3"];
	manager.appendMessage({ role: "assistant", content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: { path: id } })), stopReason: "toolUse", timestamp: 90 });
	for (const id of ids) manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", isError: false, content: [{ type: "text", text: id.repeat(12_000) }], timestamp: 90 }); // 6,000 tokens each
	await run(manager).end(150_001);
	assert.equal(listOf(manager).length, 1);
	const { messages } = manager.buildSessionProjection();
	assert.deepEqual(messages.filter((m) => m.role === "toolResult").map((m) => m.toolCallId).slice(-3), ids);
	assert.deepEqual(messages.findLast((m) => m.role === "assistant").content.map((b) => b.id), ids);
});

const toolNamed = (name) => ({ name, description: name, parameters: { type: "object", properties: {} } });

/** The roles of the messages Pi would send to Anthropic, without its own effort markers. Nothing leaves this machine. */
async function sentRoles(manager) {
	const model = {
		id: "claude-opus-5-6", provider: "anthropic", api: "anthropic-messages", baseUrl: "http://127.0.0.1:9", reasoning: true, input: ["text"], contextWindow: WINDOW, maxTokens: 1_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: { forceAdaptiveThinking: true, supportsMidConvoEffort: true, supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
	};
	// Pi sends later tools as system messages only when the session starts with a tool list.
	const messages = [{ role: "system", content: "", toolsAdded: [toolNamed("read")], timestamp: 0 }, ...convertToLlm(manager.buildSessionProjection().messages)];
	const placeholder = "none"; // A quoted apiKey literal is a shape public-check flags.
	let sent;
	const onPayload = (payload) => {
		sent = payload.messages.filter(({ role, content }) => role !== "system" || content.length > 0).map(({ role }) => role);
		throw new Error("not sent");
	};
	for await (const _ of stream(model, { messages }, { apiKey: placeholder, onPayload }));
	return sent;
}

test("a step that loaded tools stays, since Anthropic rejects the system message behind it right after a reply", async () => {
	const reply = (stopReason, content) => ({ role: "assistant", content, stopReason, timestamp: 90 });
	// What can be between the outputs and the system message. Pi sends only the last one.
	const between = {
		nothing: () => {},
		"an entry without a message": (manager) => manager.appendCustomEntry("state", {}),
		"an empty message": (manager) => manager.appendCustomMessageEntry("note", "", false),
		"a blank message": (manager) => manager.appendCustomMessageEntry("note", " \n", false),
		"a command kept from the model": (manager) => manager.appendMessage({ role: "bashExecution", command: "ls", output: "x", exitCode: 0, cancelled: false, truncated: false, excludeFromContext: true, timestamp: 90 }),
		"a failed reply": (manager) => manager.appendMessage(reply("error", [])),
		"an aborted reply": (manager) => manager.appendMessage(reply("aborted", [{ type: "text", text: "half" }])),
		"another model's reasoning": (manager) => manager.appendMessage({ ...reply("stop", [{ type: "thinking", thinking: "hm", thinkingSignature: "sig" }]), model: "other" }),
		"a note": (manager) => manager.appendCustomMessageEntry("note", "a note", false),
	};
	for (const tokens of [150_001, 600_001]) {
		for (const [name, add] of Object.entries(between)) {
			const { manager, turn, big } = session();
			turn("tool_search", { query: "x" }, "loaded x", { text: "도구를 찾습니다." });
			add(manager);
			manager.appendMessage({ role: "system", content: "", toolsAdded: [toolNamed("x")], timestamp: 90 });
			for (let i = 6; i < 14; i++) turn("read", { path: `late${i}.ts` }, big(`L${i}`));
			await run(manager).end(tokens);
			assert.equal(listOf(manager).length, 1);
			const text = JSON.stringify(manager.buildSessionProjection().messages);
			for (const gone of [big("AAA"), big("L0"), big("L6")]) assert.ok(!text.includes(gone), gone.slice(0, 40));
			const roles = await sentRoles(manager);
			assert.ok(roles.includes("system"), "the loaded tool is still declared");
			assert.deepEqual(roles.filter((role, i) => role === "system" && roles[i - 1] === "assistant"), [], `${name}, at ${tokens}: ${roles.join(" ")}`);
		}
	}
});

test("early evictions are 30 responses apart, which bounds what getting outputs back over and over can cost", async () => {
	const { manager, turn, big, ids } = session();
	const { end } = run(manager);
	await end(150_001);
	for (let i = 1; i <= 30; i++) {
		assert.equal(await end(390_000), undefined, `after ${i - 1} responses`);
		if (i % 2) turn("recall_output", { id: ids.call1 }, `Output of ${i}:\n${big("AAA")}`, { details: { recalled: ids.call1 } });
		else turn("read", { path: `new${i}.ts` }, big(`N${i}`));
	}
	assert.equal((await end(390_000)).at(-1).customType, EVICTED_TYPE);
	assert.equal(listOf(manager).length, 2);
	for (let i = 0; i < 12; i++) turn("read", { path: `after${i}.ts` }, big(`A${i}`));
	assert.equal(await end(390_000), undefined);
	assert.ok(await end(600_001), "the compaction line does not wait");
});

test("without a UI the reply stays the last message, since pi -p prints nothing else", async () => {
	for (const tokens of [150_001, 600_001]) {
		assert.equal(await run(session().manager, { hasUI: false }).end(tokens, { toolResults: [] }), undefined, `idle at ${tokens}`);
		assert.equal((await run(session().manager, { hasUI: false }).end(tokens)).at(-1).customType, EVICTED_TYPE, `between turns at ${tokens}`);
	}
});

test("XIEGENT_EVICT_AT sets where outputs leave early", () => {
	const at = (value) => earlyEvictionAt({ XIEGENT_EVICT: "on", XIEGENT_EVICT_AT: value });
	assert.deepEqual([undefined, "", "junk", "-5", "120000", "120_000", "1", "0", "off", " OFF ", "9".repeat(20), "9".repeat(400)].map(at), [150_000, 150_000, 150_000, 150_000, 120_000, 120_000, 20_000, undefined, undefined, undefined, 150_000, 150_000]);
	assert.equal(earlyEvictionAt({ XIEGENT_EVICT_AT: "120000" }), undefined, "nothing without XIEGENT_EVICT=on");
});

test("when the words alone fill half of the line, the structured compaction makes room", async () => {
	const { manager, turn, big } = session();
	manager.appendMessage({ role: "user", content: "길게 ".repeat(120_000), timestamp: 99 }); // about 90,000 tokens beside 84,000 of outputs
	for (let i = 6; i < 12; i++) turn("read", { path: `late${i}.ts` }, big(`L${i}`));
	const { end, notices } = run(manager);
	assert.deepEqual((await end(600_001)).map(({ type }) => type), ["compaction"]);
	assert.deepEqual(notices, []);
});

test("a structured compaction after an eviction keeps the newest ids, so the outputs can still be recalled", async () => {
	const { manager, turn, big, ids } = session();
	const { end, before } = run(manager);
	await end(600_001);
	manager.appendMessage({ role: "user", content: "길게 ".repeat(120_000), timestamp: 99 });
	for (let i = 6; i < 12; i++) turn("read", { path: `late${i}.ts` }, big(`L${i}`));
	const row = `${ids.call2} | bash npm test -- a | `;
	assert.ok((await before()).compaction.summary.includes(row), "a compaction of Pi's");
	assert.deepEqual((await end(600_001)).map(({ type }) => type), ["compaction"]);
	const kept = JSON.stringify(manager.buildSessionProjection().messages);
	assert.equal(listOf(manager).length, 0, "the list itself is gone");
	assert.ok(kept.includes(row) && kept.includes("recall_output"), "a compaction between turns");

	manager.appendCustomMessageEntry(EVICTED_TYPE, `id | call | tokens\n${ids.call2} | recall_output ${ids.call2} | 6000`, false);
	assert.ok((await before()).compaction.summary.includes(row), "a recalled output still says which call made it");

	// Only the newest: a long session has thousands of them.
	for (let i = 0; i < 60; i++) manager.appendCustomMessageEntry(EVICTED_TYPE, `id | call | tokens\nid${i} | read x${i}.ts | 300`, false);
	const { summary } = (await before()).compaction;
	assert.ok(summary.includes("id59 | read x59.ts | 300") && summary.includes("id10 | "));
	assert.ok(!summary.includes("id9 | ") && !summary.includes(row));
	delete process.env.XIEGENT_EVICT;
	assert.ok(!(await before()).compaction.summary.includes("recall_output"), "no tool, no list");
});

test("at the size cap, removed outputs are dropped oldest first in one re-render without crowding out other sections", () => {
	const removed = Array.from({ length: 50 }, (_, i) => `id${String(i).padStart(2, "0")} | read src/module/file-${i}.ts | 6000`);
	const makeInput = (promptCount, withRemoved) => {
		let renders = 0;
		const prompts = Array.from({ length: promptCount }, (_, i) => ({
			id: `p${i}`,
			source: "interactive",
			text: `instruction ${i} ${"x".repeat(1850)}`,
		}));
		const branchEntries = [
			{ type: "compaction", id: "c1", details: { v: 1, prompts, decisions: [], rationale: [{ kind: "reason", text: "keep rationale" }] } },
			{ type: "message", id: "r1", message: { role: "assistant", content: [{ type: "text", text: `report 1 ${"a".repeat(2800)}` }] } },
			{ type: "message", id: "r2", message: { role: "assistant", content: [{ type: "text", text: `report 2 ${"b".repeat(2800)}` }] } },
		];
		const tasks = [{ id: "t1", status: "running", delivered: false, get label() { renders++; return "worker"; } }];
		return {
			input: { branchEntries, tasks, bg: [], ...(withRemoved ? { removedOutputs: removed } : {}) },
			renders: () => renders,
		};
	};

	// Partial drop: base (~62.5k cp) fits with room for only the newest rows, keeping every other section verbatim.
	const basePartial = buildStructuredSummary(makeInput(30, false).input);
	const partial = makeInput(30, true);
	const builtPartial = buildStructuredSummary(partial.input);
	assert.equal(builtPartial.incomplete, false);
	assert.ok(Buffer.byteLength(builtPartial.summary, "utf8") <= SUMMARY_MAX_BYTES);
	assert.ok([...builtPartial.summary].length <= SUMMARY_MAX_CP);
	const sectionAt = builtPartial.summary.indexOf("\n## Removed tool outputs (recall_output)\n");
	assert.ok(sectionAt > 0, "newest removed rows still fit");
	const keptRows = builtPartial.summary.slice(sectionAt).split("\n").filter((l) => /^id\d+ \| /.test(l));
	assert.ok(keptRows.length > 0 && keptRows.length < removed.length, `expected partial drop, got ${keptRows.length}`);
	assert.deepEqual(keptRows, removed.slice(-keptRows.length), "oldest removed rows are dropped first");
	assert.ok([...`${builtPartial.summary}\n${removed[removed.length - keptRows.length - 1]}`].length > SUMMARY_MAX_CP, "does not drop an extra row");
	assert.equal(`${builtPartial.summary.slice(0, sectionAt)}\n</xiegent-state>`, basePartial.summary, "other sections stay verbatim");
	assert.ok(partial.renders() <= 2, `partial drop rendered ${partial.renders()} times`);

	// Full drop: base already over the 64k cp cap drops all 50 removed rows in one extra render.
	const baseFullIn = makeInput(32, false);
	const baseFull = buildStructuredSummary(baseFullIn.input);
	const full = makeInput(32, true);
	const builtFull = buildStructuredSummary(full.input);
	assert.equal(builtFull.summary, baseFull.summary, "dropping all removed rows leaves the exact same summary");
	assert.equal(builtFull.incomplete, baseFull.incomplete);
	assert.equal(full.renders(), baseFullIn.renders() + 1, `full drop rendered ${full.renders()} times vs ${baseFullIn.renders()} without removed outputs`);

	// Byte cap with multi-byte rows: drops oldest first down to <= SUMMARY_MAX_BYTES in one re-render.
	const mbRemoved = Array.from({ length: 50 }, (_, i) => `id${String(i).padStart(2, "0")} | read 문서/계획-${i}-🙂.md | 6000`);
	let mbRenders = 0;
	const mbBase = {
		branchEntries: [{ type: "compaction", id: "c1", details: { v: 1, prompts: Array.from({ length: 22 }, (_, i) => ({ id: `k${i}`, source: "interactive", text: `지시 ${i} ${"가".repeat(1950)}` })), decisions: [] } }],
		tasks: [{ id: "t1", status: "running", delivered: false, get label() { mbRenders++; return "worker"; } }],
		bg: [],
	};
	const mbWithout = buildStructuredSummary(mbBase);
	mbRenders = 0;
	const mbBuilt = buildStructuredSummary({ ...mbBase, removedOutputs: mbRemoved });
	assert.equal(mbBuilt.incomplete, false);
	assert.ok(Buffer.byteLength(mbBuilt.summary, "utf8") <= SUMMARY_MAX_BYTES);
	assert.ok([...mbBuilt.summary].length <= SUMMARY_MAX_CP);
	const mbAt = mbBuilt.summary.indexOf("\n## Removed tool outputs (recall_output)\n");
	assert.ok(mbAt > 0, "newest multi-byte rows fit under byte cap");
	const mbKept = mbBuilt.summary.slice(mbAt).split("\n").filter((l) => /^id\d+ \| /.test(l));
	assert.ok(mbKept.length > 0 && mbKept.length < mbRemoved.length, `expected partial byte-cap drop, got ${mbKept.length}`);
	assert.deepEqual(mbKept, mbRemoved.slice(-mbKept.length), "oldest multi-byte rows drop first");
	assert.ok(Buffer.byteLength(`${mbBuilt.summary}\n${mbRemoved[mbRemoved.length - mbKept.length - 1]}`, "utf8") > SUMMARY_MAX_BYTES, "does not drop an extra multi-byte row");
	assert.equal(`${mbBuilt.summary.slice(0, mbAt)}\n</xiegent-state>`, mbWithout.summary);
	assert.ok(mbRenders <= 2, `multi-byte partial drop rendered ${mbRenders} times`);
});

test("the half-line budget includes both messages of a previous compaction", async () => {
	const { manager, turn, big } = session();
	manager.appendMessage({ role: "system", content: "system", timestamp: 90 });
	manager.appendCompaction("summary ".repeat(30_000), manager.getBranch()[0].id, 600_001, undefined, true);
	turn("read", { path: "fresh.ts" }, big("fresh"));
	assert.deepEqual(manager.buildSessionProjection().entries[0].messages.map((m) => m.role), ["system", "compactionSummary"]);
	const drafts = await run(manager).end(600_001);
	assert.deepEqual(drafts.map(({ type }) => type), ["compaction"]);
});

test("the tool exists only for a lead with XIEGENT_EVICT=on and the handoff", () => {
	assert.equal(wire(evictFactory).tools.size, 1);
	for (const env of [{ XIEGENT_EVICT: "" }, { XIEGENT_EVICT: "off" }, { XIEGENT_EVICT: "on", XIEGENT_HANDOFF: "off" }, { XIEGENT_EVICT: "on", XIEGENT_HANDOFF: "", PI_TASK_DEPTH: "1" }]) {
		Object.assign(process.env, env);
		assert.equal(wire(evictFactory).tools.size, 0, JSON.stringify(env));
	}
});
