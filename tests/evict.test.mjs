// xiegent-evict (extensions/xiegent-ux/evict, decided by extensions/xiegent-ux/handoff): with XIEGENT_EVICT=on old tool
// outputs leave the context instead of being summarized, and recall_output gets one back. Real Pi session functions, fake pi.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import { tmpDir } from "./tmp.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { default: evictFactory } = await import("../extensions/xiegent-ux/evict/index.ts");
const { default: handoffFactory } = await import("../extensions/xiegent-ux/handoff/index.ts");
const { EVICTED_TYPE } = await import("../extensions/xiegent-ux/handoff/stall.ts");
const { HANDOFF_STATE_KEY } = await import("../extensions/shared/handoff-state.ts");

const WINDOW = 1_000_000;

beforeEach(() => {
	delete globalThis[HANDOFF_STATE_KEY];
	process.env.PI_TASK_DEPTH = "0";
	process.env.XIEGENT_EVICT = "on";
	delete process.env.XIEGENT_HANDOFF;
	delete process.env.XIEGENT_HANDOFF_AT;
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
function run(manager, { compaction = { thresholdPercent: 60 } } = {}) {
	const settingsPath = path.join(tmpDir("xg-evict-"), "settings.json");
	fs.writeFileSync(settingsPath, JSON.stringify({ compaction }));
	const { handlers } = wire(handoffFactory, { settingsPath });
	const notices = [];
	const end = async (tokens, over = {}) => {
		const ctx = {
			mode: "tui", hasUI: true, cwd: ROOT, isProjectTrusted: () => false,
			model: { provider: "anthropic", id: "m", contextWindow: WINDOW },
			ui: { notify: (text, level) => void notices.push([text, level]) },
			getContextUsage: () => ({ tokens, contextWindow: WINDOW }),
			sessionManager: manager,
		};
		const result = await handlers.get("turn_end")({
			type: "turn_end", outcome: "completed", toolResults: [{}], entries: [], context: { contextEntries: manager.buildSessionProjection().entries }, ...over,
		}, ctx);
		for (const draft of result?.entries ?? []) {
			if (draft.type === "context_edit") manager.appendContextEdit(draft.targetId, draft.replacement);
			else if (draft.type === "compaction") manager.appendCompaction(draft.summary, draft.firstKeptEntryId, tokens, draft.details, true);
			else manager.appendCustomMessageEntry(draft.customType, draft.content, draft.display);
		}
		return result?.entries;
	};
	return { end, notices };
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

test("when the words alone fill half of the line, the structured compaction makes room", async () => {
	const { manager, turn, big } = session();
	manager.appendMessage({ role: "user", content: "길게 ".repeat(120_000), timestamp: 99 }); // about 90,000 tokens beside 84,000 of outputs
	for (let i = 6; i < 12; i++) turn("read", { path: `late${i}.ts` }, big(`L${i}`));
	const { end, notices } = run(manager);
	assert.deepEqual((await end(600_001)).map(({ type }) => type), ["compaction"]);
	assert.deepEqual(notices, []);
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
