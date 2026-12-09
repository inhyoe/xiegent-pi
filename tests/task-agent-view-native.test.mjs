// Requirements 5-7 of docs/specs/2026-11-15-agent-view-native-render-design.md: the full-screen agent view
// draws the child's session with pi's own chat components. The view is opened through the real extension
// factory with a fake ctx.ui.custom (as tests/task-agent-navigator.test.mjs does) and the real pi components.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-agent-native-home-"); // the extension's session store resolves ~ through os.homedir()
process.env.XIEGENT_DIFFICULTY = "off";
const tmpRoot = tmpDir("xg-agent-native-");
const agentDir = path.join(tmpRoot, "agent");
fs.mkdirSync(agentDir, { recursive: true });
fs.writeFileSync(
	path.join(agentDir, "xiegent-task.json"),
	JSON.stringify({ agents: { reviewer: { model: "rev-prov/rev-model", thinking: "high" } }, retries: 0, parallelGuard: false, splitGuard: false }),
);
// The lead chat draws with pi's effective settings (global + project + overrides), which the host gives through
// pi.getSettings(). The global settings.json always says the opposite here, so reading only that file fails every test.
const globalSettingsFile = path.join(agentDir, "settings.json");
let effectiveSettings = {};
const useLeadHideThinking = (hide) => {
	effectiveSettings = { hideThinkingBlock: hide };
	fs.writeFileSync(globalSettingsFile, JSON.stringify({ hideThinkingBlock: !hide }));
};
useLeadHideThinking(true);
process.env.PI_CODING_AGENT_DIR = agentDir;

// Real pi (no stubs): the components under test and the theme they draw with.
const pi = await import("@earendil-works/pi-coding-agent");
pi.initTheme("dark");
const { AUTO_REVIEW_STATE_KEY } = await import("../extensions/xiegent-task/auto-review.ts");
const { HANDOFF_STATE_KEY } = await import("../extensions/shared/handoff-state.ts");
const { loadSessionViewLines, MSG_NO_SESSION } = await import("../extensions/xiegent-task/session-view.ts");
const indexHref = new URL("../extensions/xiegent-task/index.ts", import.meta.url).href;
let copySeq = 0;

// ------------------------------------------------------------------ spies on the pi components
// Every part the view draws goes through one of these render methods, so the objects rendered in a pass are the parts in use.
let renderedPass = new Set();
const updateContentCalls = [];
for (const Part of [pi.UserMessageComponent, pi.AssistantMessageComponent, pi.ToolExecutionComponent, pi.BashExecutionComponent, pi.CustomMessageComponent]) {
	const render = Part.prototype.render;
	Part.prototype.render = function spiedRender(width) {
		renderedPass.add(this);
		return render.call(this, width);
	};
}
{
	const updateContent = pi.AssistantMessageComponent.prototype.updateContent;
	pi.AssistantMessageComponent.prototype.updateContent = function spiedUpdateContent(message, isStreaming) {
		updateContentCalls.push({ self: this, isStreaming, texts: message.content.filter((b) => b.type === "text").map((b) => b.text) });
		return updateContent.call(this, message, isStreaming);
	};
}

// ------------------------------------------------------------------ fake pi host (same shape as task-agent-navigator.test.mjs)
function resetGlobals() {
	delete globalThis[Symbol.for("xiegent.task.handoff")];
	delete globalThis[Symbol.for("xiegent-task.owner")];
	delete globalThis[AUTO_REVIEW_STATE_KEY];
	delete globalThis[Symbol.for("xiegent.checks.v1")];
	delete globalThis[Symbol.for("xiegent.task-slots.v1")];
	delete globalThis[HANDOFF_STATE_KEY];
}

async function flushMicrotasks(rounds = 24) {
	for (let i = 0; i < rounds; i++) await Promise.resolve();
	await new Promise((r) => setImmediate(r));
	for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function createFakeClock(startMs = 1_700_000_000_000) {
	let current = startMs;
	let nextId = 1;
	const timers = new Map();
	return {
		now: () => current,
		setTimer: (fn, ms) => {
			const id = nextId++;
			timers.set(id, { id, at: current + Math.max(0, ms), fn });
			return id;
		},
		clearTimer: (h) => {
			timers.delete(h);
		},
		async advance(ms) {
			const target = current + ms;
			for (;;) {
				await flushMicrotasks(8);
				let earliest = null;
				for (const t of timers.values()) {
					if (t.at <= target && (!earliest || t.at < earliest.at)) earliest = t;
				}
				if (!earliest) break;
				timers.delete(earliest.id);
				if (earliest.at > current) current = earliest.at;
				earliest.fn();
				await flushMicrotasks(8);
			}
			current = target;
			await flushMicrotasks(8);
		},
	};
}

function createMockStream() {
	const em = new EventEmitter();
	em.setEncoding = () => {};
	em.push = (chunk) => {
		if (chunk === null) {
			queueMicrotask(() => em.emit("end"));
			return;
		}
		queueMicrotask(() => em.emit("data", String(chunk)));
	};
	em.end = () => {
		queueMicrotask(() => em.emit("end"));
	};
	return em;
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function createFakeSpawn(onPrompt) {
	let pidSeq = 80_000;
	const spawnFn = (_command, args, spawnOpts) => {
		const pid = ++pidSeq;
		const proc = new EventEmitter();
		proc.pid = pid;
		proc.exitCode = null;
		const stdout = createMockStream();
		const stderr = createMockStream();
		const stdin = new EventEmitter();
		stdin.destroyed = false;
		stdin.writableEnded = false;
		let stdinBuf = "";
		const flag = (name) => {
			const i = args.indexOf(name);
			return i >= 0 ? args[i + 1] : undefined;
		};
		const sessDir = flag("--session-dir");
		const sessId = flag("--session-id");
		let sessionFile = flag("--session") ?? null;
		if (sessDir && sessId) {
			fs.mkdirSync(sessDir, { recursive: true });
			sessionFile = path.join(sessDir, `${new Date().toISOString().replace(/[:.]/g, "-")}_${sessId}.jsonl`);
			fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: sessId, cwd: spawnOpts.cwd }) + "\n");
		}
		const rec = {
			sessionFile,
			emitLine: (obj) => {
				if (proc.exitCode !== null) return;
				stdout.push(JSON.stringify(obj) + "\n");
			},
			exitNow: (code = 0) => {
				if (proc.exitCode !== null) return;
				proc.exitCode = code;
				stdout.end();
				stderr.end();
				queueMicrotask(() => {
					proc.emit("exit", code);
					proc.emit("close", code);
				});
			},
		};
		proc.kill = (sig = "SIGTERM") => {
			if (proc.exitCode === null) rec.exitNow(sig === "SIGKILL" ? 137 : 143);
			return true;
		};
		stdin.write = (chunk) => {
			stdinBuf += String(chunk);
			let nl;
			while ((nl = stdinBuf.indexOf("\n")) !== -1) {
				const line = stdinBuf.slice(0, nl);
				stdinBuf = stdinBuf.slice(nl + 1);
				if (!line.trim()) continue;
				let msg;
				try {
					msg = JSON.parse(line);
				} catch {
					continue;
				}
				if (msg.type === "prompt") void onPrompt?.({ rec });
			}
			return true;
		};
		stdin.end = () => {
			stdin.writableEnded = true;
			if (proc.exitCode === null) rec.exitNow(0);
		};
		proc.stdin = stdin;
		proc.stdout = stdout;
		proc.stderr = stderr;
		return proc;
	};
	return { spawnFn };
}

// dim text is marked so a test can tell that a line was drawn in the dim colour
const theme = { fg: (c, s) => (c === "dim" ? `⟨dim⟩${s}⟨/dim⟩` : s), bold: (s) => s };

async function createInstance({ terminalRows, deps }) {
	// a test run started from inside a task child must still register the lead's tools
	delete process.env.PI_TASK_DEPTH;
	process.env.XIEGENT_AUTO_REVIEW = "on";
	delete process.env.XIEGENT_TASK_RESUME;
	const { default: factory } = await import(`${indexHref}?copy=${++copySeq}`);
	const handlers = {};
	const tools = {};
	const inputListeners = new Set();
	const customCalls = [];
	factory(
		{
			on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
			registerTool: (t) => (tools[t.name] = t),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: async () => {},
			getSettings: () => structuredClone(effectiveSettings),
		},
		{
			sessionRoot: path.join(tmpRoot, `sessions-${copySeq}`),
			computeTreeFingerprint: async () => "1111111111111111111111111111111111111111",
			runGitSummary: async () => "## main\n",
			diffTreeNames: async () => "",
			gitStatus: async () => "## main\n",
			...deps,
		},
	);
	const tui = { requestRender: () => {}, getFocusedComponent: () => undefined, hasOverlay: () => false, terminal: { rows: terminalRows } };
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify: () => {},
			setWidget: () => {},
			onTerminalInput: (fn) => {
				inputListeners.add(fn);
				return () => inputListeners.delete(fn);
			},
			getEditorText: () => "",
			custom: async (factoryFn, customOpts) => {
				let resolveDone;
				const donePromise = new Promise((r) => (resolveDone = r));
				const comp = factoryFn(tui, theme, { matches: () => false }, resolveDone);
				customCalls.push({ comp, opts: customOpts, donePromise });
				return await donePromise;
			},
		},
		cwd: tmpRoot,
		modelRegistry: { findOfType: () => undefined, find: (provider, id) => ({ provider, id }), classify: async () => ({ answers: {}, stopReason: "stop" }) },
		sessionManager: { getSessionId: () => "1a2b3c4d-0000-4000-8000-000000000000" },
	};
	const fire = async (e, event = {}) => {
		for (const h of handlers[e] ?? []) await h(event, ctx);
	};
	await fire("session_start", { reason: "startup" });
	// index.ts loads pi's chat components with a dynamic import: let it settle before a view opens
	await flushMicrotasks();
	return {
		tools,
		ctx,
		customCalls,
		tui,
		fire,
		sendTerminalInput: (data) => {
			for (const listener of [...inputListeners]) {
				const res = listener(data);
				if (res?.consume) return res;
			}
			return undefined;
		},
	};
}

// ------------------------------------------------------------------ session file helpers
let idSeq = 0;
const entry = (message, withId = true) => ({
	type: "message",
	...(withId ? { id: `e${++idSeq}`, parentId: null, timestamp: "2026-11-15T00:00:00.000Z" } : {}),
	message,
});
const userMsg = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
const assistantMsg = (content, extra = {}) => ({ role: "assistant", content, api: "x", provider: "p", model: "m", usage, stopReason: "stop", timestamp: 2, ...extra });
const resultMsg = (toolCallId, toolName, text, isError = false) => ({ role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError, timestamp: 3 });
const writeSession = (file, entries) => fs.writeFileSync(file, [{ type: "session", version: 3, id: "s1", cwd: tmpRoot }, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n");
const appendSession = (file, entries) => fs.appendFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");

/** Starts one reviewer child (running), lets `prepare` write its session, and opens its full-screen view through ↓, ↓, Enter. */
async function openAgentView({ terminalRows = 120, prepare, deps = {} }) {
	resetGlobals();
	const clock = createFakeClock();
	let childRec;
	const { spawnFn } = createFakeSpawn(({ rec }) => {
		childRec = rec;
	});
	const inst = await createInstance({ terminalRows, deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn, ...deps } });
	const started = await inst.tools.task.execute("c1", { description: "native-view", prompt: "inspect", subagent_type: "reviewer" }, undefined, undefined, inst.ctx);
	await clock.advance(10);
	assert.ok(childRec?.sessionFile, "the child's session file must exist");
	const state = started.details.children[0];
	assert.equal(state.status, "running");
	await prepare?.({ file: childRec.sessionFile, rec: childRec, state });

	assert.deepEqual(inst.sendTerminalInput("\x1b[B"), { consume: true });
	await flushMicrotasks();
	const list = inst.customCalls[0].comp;
	list.handleInput("\x1b[B");
	const opened = performance.now();
	list.handleInput("\r");
	await flushMicrotasks();
	const view = inst.customCalls[1];
	assert.equal(view.opts?.overlay, true);
	return {
		inst,
		clock,
		file: childRec.sessionFile,
		rec: childRec,
		state,
		view: view.comp,
		openedAt: opened,
		async close() {
			view.comp.handleInput("\x1b");
			await view.donePromise;
			await inst.fire("session_shutdown", { reason: "exit" });
		},
	};
}

// header + rule | record area | rule + one-line bar
const recordArea = (lines) => lines.slice(2, lines.length - 2);
const trimBlank = (lines) => {
	const out = [...lines];
	while (out.length && out.at(-1).trim() === "") out.pop();
	return out;
};
// pi tags user and assistant blocks with OSC 133 prompt zones (BEL-terminated); the record area drops them.
const dropPromptZones = (line) => line.replace(/\x1b\]133;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
const WIDTH = 120;
const markdownTheme = () => ({ ...pi.getMarkdownTheme(), codeBlockIndent: "  " });

// ------------------------------------------------------------------ Requirement 5

const USER_TEXT = "Please read the file and summarize it.";
const RESULT_TEXT = ["export const a = 1;", "export const b = 2;"].join("\n");
const ASSISTANT_CONTENT = [
	{ type: "thinking", thinking: "I should look at the file first." },
	{ type: "text", text: "I will read **src/a.ts** now:\n\n- first\n- second" },
	{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/a.ts" } },
];

test("Scenario 같은 부품: user, assistant and tool call render exactly as the pi components do at the same width", async () => {
	const h = await openAgentView({
		prepare: ({ file }) =>
			writeSession(file, [entry(userMsg(USER_TEXT)), entry(assistantMsg(ASSISTANT_CONTENT, { stopReason: "toolUse" })), entry(resultMsg("tc1", "read", RESULT_TEXT))]),
	});
	const record = recordArea(h.view.render(WIDTH));

	const user = new pi.UserMessageComponent(USER_TEXT, markdownTheme(), 1);
	const assistant = new pi.AssistantMessageComponent(assistantMsg(ASSISTANT_CONTENT, { stopReason: "toolUse" }), true, markdownTheme(), undefined, 1);
	const tool = new pi.ToolExecutionComponent("read", "tc1", { path: "src/a.ts" }, { outputPad: 1 }, pi.createReadToolDefinition(tmpRoot), h.inst.tui, tmpRoot);
	tool.updateResult({ content: [{ type: "text", text: RESULT_TEXT }], isError: false });
	const expected = [...user.render(WIDTH), ...assistant.render(WIDTH), ...tool.render(WIDTH)];

	// Only pi's OSC 133 zone marks are left out of the record area (they carry a BEL byte; see Scenario 주입).
	assert.ok(expected.some((l) => l.includes("\x1b]133;")), "control: the user block carries zone marks that the view drops");
	assert.deepEqual(trimBlank(record), trimBlank(expected.map(dropPromptZones)));

	const text = record.join("\n");
	assert.ok(text.includes("Thinking..."), "the lead's hide-thinking setting (settings.json) shows the hidden-thinking label");
	assert.equal(text.includes("I should look at the file first."), false, "hidden thinking text stays hidden");
	// pi's read definition collapses the result (as in the lead chat); that the result is attached to its call is the exact equality above
	assert.ok(text.includes("read src/a.ts"), "the read box is drawn by pi's read definition");
	assert.equal(text.includes("export const b = 2;"), false, "the read result is collapsed");
	await h.close();
});

// ------------------------------------------------------------------ Requirement 5: pi's own tool definitions

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;:?]*[A-Za-z]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
const callMsg = (id, name, args) => assistantMsg([{ type: "toolCall", id, name, arguments: args }], { stopReason: "toolUse" });

/** What pi draws for one assistant message holding one tool call (with its result), built directly with `definition`. */
function expectedToolBox({ id, name, args, resultText, definition, tui, cwd }) {
	const assistant = new pi.AssistantMessageComponent(callMsg(id, name, args), true, markdownTheme(), undefined, 1);
	const tool = new pi.ToolExecutionComponent(name, id, args, { outputPad: 1 }, definition, tui, cwd);
	tool.updateResult({ content: [{ type: "text", text: resultText }], isError: false });
	return [...assistant.render(WIDTH), ...tool.render(WIDTH)].map(dropPromptZones);
}

async function openToolView({ id, name, args, resultText }) {
	return await openAgentView({ prepare: ({ file }) => writeSession(file, [entry(callMsg(id, name, args)), entry(resultMsg(id, name, resultText))]) });
}

test("S1 read renders as pi's lead chat does: one `read path:range` line, not the raw JSON arguments", async () => {
	const h = await openToolView({ id: "r1", name: "read", args: { path: "README.md", limit: 5 }, resultText: "l1\nl2\nl3" });
	const text = stripAnsi(recordArea(h.view.render(WIDTH)).join("\n"));
	assert.ok(text.includes("read README.md:1-5"), text);
	assert.equal(text.includes('"path": "README.md"'), false, text);
	await h.close();
});

test("S2 write is drawn exactly as ToolExecutionComponent with createWriteToolDefinition draws it", async () => {
	const args = { path: path.join(tmpRoot, "result.txt"), content: "READY\n" };
	const resultText = "Successfully wrote 6 bytes";
	const h = await openToolView({ id: "w1", name: "write", args, resultText });
	const cwd = h.state.cwd || process.cwd();
	const record = recordArea(h.view.render(WIDTH));
	const expected = expectedToolBox({ id: "w1", name: "write", args, resultText, definition: pi.createWriteToolDefinition(cwd), tui: h.inst.tui, cwd });
	assert.deepEqual(trimBlank(record), trimBlank(expected));
	const text = stripAnsi(record.join("\n"));
	assert.ok(text.includes("READY"), text);
	assert.equal(text.includes('"content":'), false, text);
	await h.close();
});

test("S3 bash is drawn exactly as ToolExecutionComponent with createBashToolDefinition draws it", async () => {
	const args = { command: "echo hi" };
	const h = await openToolView({ id: "b1", name: "bash", args, resultText: "hi" });
	const cwd = h.state.cwd || process.cwd();
	const record = recordArea(h.view.render(WIDTH));
	const expected = expectedToolBox({ id: "b1", name: "bash", args, resultText: "hi", definition: pi.createBashToolDefinition(cwd), tui: h.inst.tui, cwd });
	assert.deepEqual(trimBlank(record), trimBlank(expected));
	assert.equal(stripAnsi(record.join("\n")).includes('"command":'), false);
	await h.close();
});

for (const name of ["task", "ffgrep"]) {
	test(`S4 extension tool ${name} keeps the generic (undefined definition) box`, async () => {
		const args = { prompt: "do it" };
		const h = await openToolView({ id: "x1", name, args, resultText: "done" });
		const cwd = h.state.cwd || process.cwd();
		const expected = expectedToolBox({ id: "x1", name, args, resultText: "done", definition: undefined, tui: h.inst.tui, cwd });
		assert.deepEqual(trimBlank(recordArea(h.view.render(WIDTH))), trimBlank(expected));
		await h.close();
	});
}

/** A copy of pi's module with some exports replaced; the extension takes it as its host through the piChatHost test argument. */
const hostOf = (overrides) => Object.assign(Object.create(null), pi, overrides);
const readArgs = { path: "README.md", limit: 5 };
const openReadView = (host) =>
	openAgentView({ deps: { piChatHost: host }, prepare: ({ file }) => writeSession(file, [entry(callMsg("r1", "read", readArgs)), entry(resultMsg("r1", "read", "l1"))]) });

test("S5 a host without the factories, or with a throwing factory, gets the generic rendering and no exception", async () => {
	const generic = await openReadView(hostOf({ createReadToolDefinition: undefined }));
	const genericLines = recordArea(generic.view.render(WIDTH));
	const genericText = stripAnsi(genericLines.join("\n"));
	assert.ok(genericText.includes('"path": "README.md"'), genericText);
	assert.equal(genericText.includes("read README.md:1-5"), false);
	await generic.close();

	let attempts = 0;
	const throwing = await openReadView(
		hostOf({
			createReadToolDefinition: () => {
				attempts++;
				throw new Error("boom");
			},
		}),
	);
	assert.deepEqual(recordArea(throwing.view.render(WIDTH)), genericLines);
	assert.equal(attempts, 1);
	await throwing.close();
});

test("S6 escape bytes in read args never reach the rendered lines", async () => {
	const h = await openToolView({ id: "r2", name: "read", args: { path: "a\x1b]0;evil\x07b\x9b2Jc.md", limit: 5 }, resultText: "ok" });
	const text = recordArea(h.view.render(WIDTH)).join("\n");
	for (const bad of ["\x1b]0;", "\x07", "\x9b"]) assert.equal(text.includes(bad), false, JSON.stringify(text));
	assert.ok(stripAnsi(text).includes("read "), "control: the definition rendering is in use");
	await h.close();
});

test("S7 refreshing several times for one cwd calls each factory at most once", async () => {
	const calls = {};
	const spy = (name) => (cwd) => {
		(calls[name] ??= []).push(cwd);
		return pi[name](cwd);
	};
	const host = hostOf({ createReadToolDefinition: spy("createReadToolDefinition"), createWriteToolDefinition: spy("createWriteToolDefinition") });
	const h = await openAgentView({
		deps: { piChatHost: host },
		prepare: ({ file }) =>
			writeSession(file, [entry(callMsg("r1", "read", readArgs)), entry(callMsg("w1", "write", { path: "a.txt", content: "x" })), entry(callMsg("r3", "read", { path: "b.md" }))]),
	});
	for (let i = 0; i < 4; i++) {
		await h.clock.advance(1000);
		h.view.render(WIDTH);
	}
	appendSession(h.file, [entry(callMsg("r4", "read", { path: "c.md" }))]);
	await h.clock.advance(1000);
	assert.ok(stripAnsi(recordArea(h.view.render(WIDTH)).join("\n")).includes("read c.md"), "control: the refresh saw the new call");
	const cwd = h.state.cwd || process.cwd();
	assert.deepEqual(calls, { createReadToolDefinition: [cwd], createWriteToolDefinition: [cwd] });
	await h.close();
});

test("Scenario 같은 부품: the lead's effective hide-thinking setting (not the global file) decides whether thinking text shows", async () => {
	useLeadHideThinking(false);
	try {
		const h = await openAgentView({ prepare: ({ file }) => writeSession(file, [entry(assistantMsg([{ type: "thinking", thinking: "PLAN_IS_VISIBLE" }, { type: "text", text: "answer" }]))]) });
		const text = recordArea(h.view.render(WIDTH)).join("\n");
		assert.ok(text.includes("PLAN_IS_VISIBLE"), text);
		assert.equal(text.includes("Thinking..."), false);
		await h.close();
	} finally {
		useLeadHideThinking(true);
	}
});

test("Scenario 같은 부품: bash execution and extension messages render as BashExecutionComponent and CustomMessageComponent", async () => {
	const bash = { role: "bashExecution", command: "npm test", output: "ok 1\nok 2", exitCode: 0, cancelled: false, truncated: false, timestamp: 4 };
	const custom = { role: "custom", customType: "xiegent-memory:recall", content: "remembered: use tabs", display: true, timestamp: 5 };
	const h = await openAgentView({
		prepare: ({ file }) =>
			writeSession(file, [
				entry(bash),
				{ type: "custom_message", id: `e${++idSeq}`, parentId: null, timestamp: "2026-11-15T00:00:00.000Z", customType: custom.customType, content: custom.content, display: true },
				{ type: "custom_message", id: `e${++idSeq}`, parentId: null, timestamp: "2026-11-15T00:00:00.000Z", customType: "hidden:type", content: "NOT_DISPLAYED", display: false },
				entry({ role: "bashExecution", command: "ls", output: "x", exitCode: 1, cancelled: false, truncated: false, timestamp: 6 }),
			]),
	});
	const record = recordArea(h.view.render(WIDTH));

	const bashPart = new pi.BashExecutionComponent("npm test", h.inst.tui, false, 1);
	bashPart.appendOutput("ok 1\nok 2");
	bashPart.setComplete(0, false, undefined, undefined);
	const customPart = new pi.CustomMessageComponent(custom, undefined, markdownTheme(), 1);
	const failed = new pi.BashExecutionComponent("ls", h.inst.tui, false, 1);
	failed.appendOutput("x");
	failed.setComplete(1, false, undefined, undefined);
	const expected = [...bashPart.render(WIDTH), ...customPart.render(WIDTH), ...failed.render(WIDTH)];
	assert.deepEqual(trimBlank(record), trimBlank(expected.map(dropPromptZones)));
	assert.ok(record.join("\n").includes("[xiegent-memory:recall]"));
	assert.equal(record.join("\n").includes("NOT_DISPLAYED"), false, "an extension message with display:false is not drawn");
	await h.close();
});

test("Scenario 옛 형식 없음: no [user] / [assistant] / '… N줄 더' text format in the record area", async () => {
	const longResult = Array.from({ length: 14 }, (_, i) => `result line ${i + 1}`).join("\n");
	const longUser = Array.from({ length: 25 }, (_, i) => `user line ${i + 1}`).join("\n");
	const entries = [
		entry(userMsg(longUser)),
		entry(assistantMsg(ASSISTANT_CONTENT, { stopReason: "toolUse" })),
		entry(resultMsg("tc1", "read", longResult)),
		entry(assistantMsg([{ type: "text", text: "done" }])),
	];
	const h = await openAgentView({ prepare: ({ file }) => writeSession(file, entries) });
	const text = recordArea(h.view.render(WIDTH)).join("\n");

	// control: the plain-text form of the same session does have the old format, so the patterns below can fail
	const legacy = loadSessionViewLines(h.file).lines.join("\n");
	assert.match(legacy, /\[user\]/);
	assert.match(legacy, /\[assistant\]/);
	assert.match(legacy, /… \d+줄 더/);

	assert.equal(/\[user\]/.test(text), false, text);
	assert.equal(/\[assistant\]/.test(text), false, text);
	assert.equal(/… \d+줄 더/.test(text), false, text);
	assert.equal(/\[toolResult/.test(text), false, text);
	assert.ok(text.includes("user line 25"), "pi's user block shows the whole message, not a 20-line cut");
	assert.ok(text.includes("done"));
	await h.close();
});

test("Scenario 진행 문구: harness progress from ChildState.items is one dim line at the end of the record", async () => {
	const progress = "attempt 1 failed (usage limit, switching model): API error 429 Too Many Requests";
	const h = await openAgentView({
		prepare: ({ file, state }) => {
			writeSession(file, [entry(userMsg("do the work")), entry(assistantMsg([{ type: "text", text: "FILE_ANSWER" }]))]);
			// the child's own message is in the session file too (the harness stores both in ChildState.items)
			state.items.push({ type: "text", text: "FILE_ANSWER" }, { type: "text", text: progress });
		},
	});
	await h.clock.advance(1000);
	const record = trimBlank(recordArea(h.view.render(200)));
	assert.equal(record.at(-1), `⟨dim⟩${progress}⟨/dim⟩`, "the phrase is the last line of the record, in the dim colour");
	assert.equal(record.filter((l) => l.includes("attempt 1 failed")).length, 1, "and appears once");
	assert.equal(record.filter((l) => l.includes("FILE_ANSWER")).length, 1, "the saved message is not repeated as live text");
	await h.close();
});

test("Scenario 진행 문구: the phrase also shows when the child has no session file yet", async () => {
	const progress = "attempt 1 failed (usage limit, switching model): API error 429";
	const h = await openAgentView({
		prepare: ({ file, state }) => {
			fs.rmSync(file);
			state.items.push({ type: "text", text: progress });
		},
	});
	await h.clock.advance(1000);
	const record = trimBlank(recordArea(h.view.render(200)));
	assert.deepEqual(record, [MSG_NO_SESSION, `⟨dim⟩${progress}⟨/dim⟩`]);
	await h.close();
});

// ------------------------------------------------------------------ Requirement 6

for (const withIds of [true, false]) {
	test(`Scenario 재사용 (${withIds ? "message id" : "순번"}): one new entry makes one new part, the others stay the same objects`, async () => {
		const first = [
			entry(userMsg("first question"), withIds),
			entry(assistantMsg([{ type: "text", text: "calling" }, { type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } }], { stopReason: "toolUse" }), withIds),
			entry(resultMsg("tc1", "read", "contents"), withIds),
			entry(assistantMsg([{ type: "text", text: "first answer" }]), withIds),
		];
		const h = await openAgentView({ prepare: ({ file }) => writeSession(file, first) });
		renderedPass = new Set();
		h.view.render(WIDTH);
		const before = renderedPass;
		assert.equal(before.size, 4, "user + assistant + its tool box + assistant");

		appendSession(h.file, [entry(assistantMsg([{ type: "text", text: "SECOND_ANSWER" }]), withIds)]);
		await h.clock.advance(1000);
		renderedPass = new Set();
		const lines = h.view.render(WIDTH);
		assert.ok(lines.join("\n").includes("SECOND_ANSWER"), "the running agent shows the new entry within 1 s");
		assert.equal(renderedPass.size, before.size + 1, "exactly one new part");
		for (const part of before) assert.ok(renderedPass.has(part), "the known parts are the same objects");

		// a result no tool call asks for adds no part and changes nothing on screen
		appendSession(h.file, [entry(resultMsg("tc-none", "read", "orphan"), withIds)]);
		await h.clock.advance(1000);
		renderedPass = new Set();
		assert.equal(h.view.render(WIDTH).join("\n").includes("orphan"), false);
		assert.equal(renderedPass.size, 0, "an orphan result adds no part and keeps the cache");
		await h.close();
	});
}

test("Scenario 재사용: a tool result that arrives after its call updates the same tool box", async () => {
	// "lookup" is not a built-in tool: this test is about attaching a late result by toolCallId, and pi's read box collapses results
	const call = entry(assistantMsg([{ type: "toolCall", id: "tc9", name: "lookup", arguments: { path: "late.ts" } }], { stopReason: "toolUse" }));
	const h = await openAgentView({ prepare: ({ file }) => writeSession(file, [entry(userMsg("go")), call]) });
	renderedPass = new Set();
	const pending = recordArea(h.view.render(WIDTH)).join("\n");
	const before = renderedPass;
	assert.equal(pending.includes("LATE_RESULT"), false);

	appendSession(h.file, [entry(resultMsg("tc9", "lookup", "LATE_RESULT"))]);
	await h.clock.advance(1000);
	renderedPass = new Set();
	assert.ok(recordArea(h.view.render(WIDTH)).join("\n").includes("LATE_RESULT"));
	assert.equal(renderedPass.size, before.size, "no new part");
	for (const part of before) assert.ok(renderedPass.has(part));
	await h.close();
});

test("Req 6: streaming text that ChildState already carries goes to one live assistant through updateContent(message, true)", async () => {
	const live = (text) => ({ type: "message_end", message: assistantMsg([{ type: "text", text }], { provider: "p", model: "m" }) });
	const h = await openAgentView({ prepare: ({ file }) => writeSession(file, [entry(userMsg("start"))]) });
	h.rec.emitLine(live("LIVE_ONE"));
	await flushMicrotasks();
	await h.clock.advance(1000);
	updateContentCalls.length = 0;
	renderedPass = new Set();
	const first = recordArea(h.view.render(WIDTH)).join("\n");
	assert.ok(first.includes("LIVE_ONE"), first);
	const liveParts = [...renderedPass].filter((p) => p instanceof pi.AssistantMessageComponent);
	assert.equal(liveParts.length, 1);

	h.rec.emitLine(live("LIVE_TWO"));
	await flushMicrotasks();
	updateContentCalls.length = 0;
	await h.clock.advance(1000);
	renderedPass = new Set();
	const second = recordArea(h.view.render(WIDTH)).join("\n");
	assert.ok(second.includes("LIVE_ONE") && second.includes("LIVE_TWO"), second);
	assert.ok(renderedPass.has(liveParts[0]), "the live assistant is the same object");
	assert.equal(updateContentCalls.length, 1);
	assert.equal(updateContentCalls[0].self, liveParts[0]);
	assert.equal(updateContentCalls[0].isStreaming, true);
	assert.deepEqual(updateContentCalls[0].texts, ["LIVE_ONE", "LIVE_TWO"]);

	// once the session file has the messages the live part gives way to the saved ones
	appendSession(h.file, [entry(assistantMsg([{ type: "text", text: "LIVE_ONE" }])), entry(assistantMsg([{ type: "text", text: "LIVE_TWO" }]))]);
	await h.clock.advance(1000);
	const saved = recordArea(h.view.render(WIDTH)).join("\n");
	assert.equal(saved.split("LIVE_ONE").length - 1, 1);
	assert.equal(saved.split("LIVE_TWO").length - 1, 1);
	await h.close();
});

test("Req 6: the render is cached until the width or an entry changes", async () => {
	const h = await openAgentView({ prepare: ({ file }) => writeSession(file, [entry(userMsg("q")), entry(assistantMsg([{ type: "text", text: "a" }]))]) });
	h.view.render(WIDTH);
	renderedPass = new Set();
	const again = h.view.render(WIDTH);
	assert.equal(renderedPass.size, 0, "same width and no new entry: no part is drawn again");
	assert.deepEqual(h.view.render(WIDTH), again);
	h.view.render(WIDTH - 20);
	assert.equal(renderedPass.size, 2, "another width draws the parts again");
	renderedPass = new Set();
	await h.clock.advance(1000);
	h.view.render(WIDTH - 20);
	assert.equal(renderedPass.size, 0, "a refresh that finds nothing new keeps the cache");
	await h.close();
});

test("Scenario 큰 세션: 400 messages open in 1 s and a scrolled render takes 50 ms", async (t) => {
	const entries = [];
	for (let i = 0; i < 100; i++) {
		const id = `c${i}`;
		entries.push(entry(userMsg(`question ${i}: please look at **file ${i}** and report`)));
		entries.push(
			entry(
				assistantMsg(
					[
						{ type: "thinking", thinking: `thinking about ${i}` },
						{ type: "text", text: `Looking at **file ${i}**.\n\n- item one\n- item two\n\n\`\`\`ts\nconst x${i} = ${i};\n\`\`\`` },
						{ type: "toolCall", id, name: "read", arguments: { path: `src/file${i}.ts` } },
					],
					{ stopReason: "toolUse" },
				),
			),
		);
		entries.push(entry(resultMsg(id, "read", `line a ${i}\nline b ${i}\nline c ${i}`)));
		entries.push(entry(assistantMsg([{ type: "text", text: i === 99 ? "FINAL_MARK done" : `answer ${i}` }])));
	}
	assert.equal(entries.length, 400);
	const h = await openAgentView({ terminalRows: 40, prepare: ({ file }) => writeSession(file, entries) });
	// the view opened (components built) while the Enter was handled; the first render is the one the user waits for
	const first = h.view.render(WIDTH);
	const firstMs = performance.now() - h.openedAt;
	assert.ok(first.join("\n").includes("FINAL_MARK"), "a running view follows the end");

	const scrollStart = performance.now();
	h.view.handleInput("\x1b[5~");
	const scrolled = h.view.render(WIDTH);
	const scrollMs = performance.now() - scrollStart;
	assert.equal(scrolled.join("\n").includes("FINAL_MARK"), false, "PgUp moved away from the end");
	t.diagnostic(`400 messages: open + first render ${firstMs.toFixed(1)} ms, PgUp + render ${scrollMs.toFixed(1)} ms`);
	assert.ok(firstMs < 1000, `first render took ${firstMs.toFixed(1)} ms`);
	assert.ok(scrollMs < 50, `scroll render took ${scrollMs.toFixed(1)} ms`);
	await h.close();
});

// ------------------------------------------------------------------ Requirement 7

test("Scenario 주입: control and escape bytes in an assistant text never reach the record area", async () => {
	const injected = "\x1b]0;evil\x07안녕\x1b[31m빨강\x1b[0m\x00\x9b2J";
	const h = await openAgentView({ prepare: ({ file }) => writeSession(file, [entry(assistantMsg([{ type: "text", text: injected }]))]) });
	const record = recordArea(h.view.render(WIDTH));
	const text = record.join("\n");
	assert.ok(text.includes("안녕빨강"), text);
	for (const bad of ["\x1b]0;", "\x07", "\x00", "\x9b"]) assert.equal(text.includes(bad), false, `record area must not contain ${JSON.stringify(bad)}: ${JSON.stringify(text)}`);
	await h.close();
});

for (const hideThinking of [true, false]) test(`Req 7: every string that reaches a component is sanitized (hideThinkingBlock ${hideThinking})`, async () => {
	const evil = (label) => `\x1b]0;evil-${label}\x07${label}\x1b[31m-red\x1b[0m\x00\x9b2J\x9d0;x\x9c\x90dcs\x9c\x7f\x1b[?25l`;
	useLeadHideThinking(hideThinking);
	const h = await openAgentView({
		prepare: ({ file, state }) => {
			writeSession(file, [
				entry({ role: "user", content: [{ type: "text", text: evil("USER") }] }),
				entry(
					assistantMsg(
						[
							{ type: "thinking", thinking: evil("THINK") },
							{ type: "text", text: evil("ASSIST") },
							{ type: "toolCall", id: `tc\x07x`, name: `read${evil("NAME")}`, arguments: { [evil("KEY")]: evil("ARG"), nested: [evil("DEEP")] } },
						],
						{ stopReason: "toolUse" },
					),
				),
				entry(resultMsg(`tc\x07x`, "read", evil("RESULT"))),
				entry({ role: "bashExecution", command: evil("CMD"), output: evil("OUT"), exitCode: 0, cancelled: false, truncated: false, timestamp: 1 }),
				{ type: "custom_message", id: "cm1", customType: evil("TYPE"), content: evil("CUSTOM"), display: true },
				entry(assistantMsg([{ type: "text", text: "tail" }], { stopReason: "error", errorMessage: evil("ERRMSG") })),
			]);
			state.items.push({ type: "text", text: `attempt 1 failed (usage limit, switching model): ${evil("PROGRESS")}` }, { type: "text", text: evil("LIVE") });
		},
	});
	useLeadHideThinking(true);
	await h.clock.advance(1000);
	const text = recordArea(h.view.render(300)).join("\n");
	const labels = ["USER", "ASSIST", "NAME", "KEY", "ARG", "DEEP", "RESULT", "CMD", "OUT", "TYPE", "CUSTOM", "ERRMSG", "PROGRESS", "LIVE", ...(hideThinking ? [] : ["THINK"])];
	for (const label of labels) {
		assert.ok(text.includes(`${label}-red`), `${label} text (sanitized) must be visible: ${JSON.stringify(text)}`);
		assert.equal(text.includes(`evil-${label}`), false, `${label}: the OSC title payload must be gone`);
	}
	// only SGR colours (pi's theme) may remain: no other escape, no C0/C1 control byte, no DEL
	const withoutSgr = text.replace(/\x1b\[[0-9;:]*m/g, "");
	assert.equal(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(withoutSgr), false, JSON.stringify(withoutSgr.match(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g)));
	await h.close();
});

test("Req 7: only the last 512 KiB is read and broken lines are skipped", async () => {
	const filler = "f".repeat(16 * 1024);
	const h = await openAgentView({
		prepare: ({ file }) => {
			writeSession(file, [entry(userMsg("EARLY_MARK")), ...Array.from({ length: 40 }, () => entry(assistantMsg([{ type: "thinking", thinking: filler }])))]);
			fs.appendFileSync(file, '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"BROKEN_LINE\n');
			appendSession(file, [entry(assistantMsg([{ type: "text", text: "LATE_MARK" }]))]);
		},
	});
	assert.ok(fs.statSync(h.file).size > 512 * 1024, "the session is larger than the tail the view reads");
	const text = recordArea(h.view.render(WIDTH)).join("\n");
	assert.ok(text.includes("LATE_MARK"), text);
	assert.equal(text.includes("EARLY_MARK"), false, "the head beyond 512 KiB is not read");
	assert.equal(text.includes("BROKEN_LINE"), false, "a broken line is skipped");
	await h.close();
});
