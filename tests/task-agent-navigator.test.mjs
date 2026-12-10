// Requirement 3 (2단계) Claude Code-style agent navigator tests
// (docs/specs/2026-11-15-reviewer-row-session-view-design.md).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir } from "./tmp.mjs";

import { AUTO_REVIEW_STATE_KEY } from "../extensions/xiegent-task/auto-review.ts";
import { emptyUsage } from "../extensions/xiegent-task/child-run.ts";
import { HANDOFF_STATE_KEY } from "../extensions/shared/handoff-state.ts";
import { buildAgentTranscriptLines, fallbackVisibleWidth } from "../extensions/xiegent-task/agent-navigator.ts";
import { MSG_NO_SESSION } from "../extensions/xiegent-task/session-view.ts";

const tmpRoot = tmpDir("xg-agent-nav-");
const stubRoot = path.join(tmpRoot, "stubs");
fs.mkdirSync(stubRoot, { recursive: true });
const writeStub = (pkg, code) => {
	const dir = path.join(stubRoot, "node_modules", ...pkg.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: pkg, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
writeStub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
writeStub(
	"@earendil-works/pi-tui",
	[
		"export class Container { addChild() {} }",
		"export class Markdown {}",
		"export class Spacer {}",
		"export class Text { constructor(text) { this.text = text; } }",
		"export const truncateToWidth = (s, w) => {",
		"  const str = String(s ?? '');",
		"  if (w <= 0) return '';",
		"  let cols = 0, out = '';",
		"  for (const ch of str) {",
		"    const cp = ch.codePointAt(0) ?? 0;",
		"    const cw = (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xff01 && cp <= 0xff60) || (cp >= 0x1f300 && cp <= 0x1faff) ? 2 : 1;",
		"    if (cols + cw > w) break;",
		"    out += ch; cols += cw;",
		"  }",
		"  return out;",
		"};",
	].join("\n"),
);
writeStub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

fs.cpSync(new URL("../extensions/", import.meta.url), path.join(stubRoot, "extensions"), { recursive: true });
const agentDir = path.join(tmpRoot, "agent");
fs.mkdirSync(agentDir, { recursive: true });
fs.writeFileSync(
	path.join(agentDir, "xiegent-task.json"),
	JSON.stringify({
		agents: {
			backend: { model: "impl-prov/impl-model", thinking: "low" },
			reviewer: { model: "rev-prov/rev-model", thinking: "high" },
		},
		retries: 0,
		parallelGuard: false,
		splitGuard: false,
	}),
);

const indexHref = pathToFileURL(path.join(stubRoot, "extensions", "xiegent-task", "index.ts")).href;
let copySeq = 0;

function resetGlobals() {
	delete globalThis[Symbol.for("xiegent.task.handoff")];
	delete globalThis[Symbol.for("xiegent-task.owner")];
	delete globalThis[AUTO_REVIEW_STATE_KEY];
	delete globalThis[Symbol.for("xiegent.checks.v1")];
	delete globalThis[Symbol.for("xiegent.task-slots.v1")];
	delete globalThis[HANDOFF_STATE_KEY];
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

async function flushMicrotasks(rounds = 24) {
	for (let i = 0; i < rounds; i++) await Promise.resolve();
	await new Promise((r) => setImmediate(r));
	for (let i = 0; i < rounds; i++) await Promise.resolve();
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

function assistantMsg(text, provider = "p", model = "m") {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		provider,
		model,
		usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
	};
}

function createFakeSpawn(onPrompt, opts = {}) {
	let pidSeq = 70_000;
	const spawns = [];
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
		const resumeFile = flag("--session");
		let sessionFile = resumeFile ?? null;
		if (sessDir && sessId && !opts.skipSessionWrite) {
			fs.mkdirSync(sessDir, { recursive: true });
			const stamp = new Date().toISOString().replace(/[:.]/g, "-");
			sessionFile = path.join(sessDir, `${stamp}_${sessId}.jsonl`);
			fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: sessId, cwd: spawnOpts.cwd }) + "\n");
		}

		const rec = {
			pid,
			args: [...args],
			sessionFile,
			prompts: [],
			stdinWrites: [],
			emitLine: (obj) => {
				if (proc.exitCode !== null) return;
				stdout.push(JSON.stringify(obj) + "\n");
			},
			emitTextAndSettle: (text, provider = "p", model = "m") => {
				rec.emitLine({ type: "turn_start" });
				rec.emitLine({ type: "message_end", message: assistantMsg(text, provider, model) });
				rec.emitLine({ type: "agent_end" });
				rec.emitLine({ type: "agent_settled" });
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
			const raw = String(chunk);
			rec.stdinWrites.push(raw);
			stdinBuf += raw;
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
				if (msg.type === "prompt") {
					const text = String(msg.message ?? "");
					rec.prompts.push(text);
					void onPrompt?.({ message: text, rec, args, env: spawnOpts.env });
				}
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
		spawns.push(rec);
		return proc;
	};
	return { spawnFn, spawns };
}

async function createInstance(opts = {}) {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.XIEGENT_DIFFICULTY = "off";
	delete process.env.PI_TASK_DEPTH;
	process.env.XIEGENT_AUTO_REVIEW = "on";
	if (opts.resumeOff) process.env.XIEGENT_TASK_RESUME = "off";
	else delete process.env.XIEGENT_TASK_RESUME;

	const { default: factory } = await import(`${indexHref}?copy=${++copySeq}`);
	const handlers = {};
	const tools = {};
	const commands = {};
	const sent = [];
	const widgets = new Map();
	const notifications = [];
	const inputListeners = new Set();
	let onTerminalInputCalls = 0;
	let editorText = opts.editorText ?? "";
	const customCalls = [];
	const sessionRoot = opts.sessionRoot ?? path.join(tmpRoot, `sessions-${copySeq}`);
	// The first fingerprint call is the pre-spawn start fingerprint; these tests model an
	// implementer that changed the repo, so later calls return a different, stable tree.
	let defaultFingerprintCalls = 0;
	const deps = {
		sessionRoot,
		computeTreeFingerprint: async () => (++defaultFingerprintCalls === 1 ? "1111111111111111111111111111111111111111" : "2222222222222222222222222222222222222222"),
		runGitSummary: async () => "## main\n",
		diffTreeNames: async () => "",
		gitStatus: async () => "## main\n",
		classifyJev: async () => ({
			answers: {
				verdict: { choice: "pass_with_evidence", confidence: 0.95 },
				grounded: { probability: 0.95 },
			},
		}),
		...opts.deps,
	};
	factory(
		{
			on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
			registerTool: (t) => (tools[t.name] = t),
			registerCommand: (name, cmd) => (commands[name] = cmd),
			registerMessageRenderer: () => {},
			sendMessage: async (m) => sent.push(m),
		},
		deps,
	);

	const theme = { fg: (_c, s) => s, bold: (s) => s };
	let focusedComponent = opts.focusedComponent;
	const widgetTui = {
		requestRender: () => {},
		getFocusedComponent: () => focusedComponent,
		hasOverlay: () => false,
	};
	const ctx = {
		hasUI: opts.hasUI ?? true,
		mode: opts.mode ?? "tui",
		ui: {
			notify: (msg, level) => notifications.push({ msg, level }),
			setStatus() {},
			setWidget: (key, renderFactory) => {
				if (renderFactory === undefined) widgets.delete(key);
				else {
					widgets.set(key, renderFactory);
					if (typeof renderFactory === "function" && opts.mountWidgets) renderFactory(widgetTui, theme);
				}
			},
			onTerminalInput: (fn) => {
				onTerminalInputCalls++;
				inputListeners.add(fn);
				return () => {
					inputListeners.delete(fn);
				};
			},
			getEditorText: () => editorText,
			custom: async (factoryFn, customOpts) => {
				let doneCalled = false;
				let resolveDone;
				const donePromise = new Promise((r) => {
					resolveDone = (val) => {
						doneCalled = true;
						r(val);
					};
				});
				let renderRequests = 0;
				const tui = {
					requestRender: () => {
						renderRequests++;
					},
					terminal: { rows: opts.terminalRows ?? 20 },
				};
				const keybindings = { matches: () => false };
				const comp = factoryFn(tui, theme, keybindings, resolveDone);
				const entry = {
					comp,
					opts: customOpts,
					tui,
					get renderRequests() {
						return renderRequests;
					},
					get doneCalled() {
						return doneCalled;
					},
					done: resolveDone,
					donePromise,
				};
				customCalls.push(entry);
				return await donePromise;
			},
		},
		cwd: opts.cwd ?? tmpRoot,
		modelRegistry: {
			findOfType: () => undefined,
			find: (provider, id) => ({ provider, id }),
			classify: async () => ({ answers: {}, stopReason: "stop" }),
		},
		sessionManager: { getSessionId: () => "1a2b3c4d-0000-4000-8000-000000000000" },
	};

	const fire = async (e, event = {}) => {
		const res = [];
		for (const h of handlers[e] ?? []) res.push(await h(event, ctx));
		return res;
	};
	const sendTerminalInput = (data) => {
		for (const listener of [...inputListeners]) {
			const res = listener(data);
			if (res?.consume) return res;
		}
		return undefined;
	};
	await fire("session_start", { reason: opts.startReason ?? "startup" });

	return {
		tools,
		commands,
		sent,
		widgets,
		notifications,
		customCalls,
		inputListeners,
		get onTerminalInputCalls() {
			return onTerminalInputCalls;
		},
		setEditorText: (t) => {
			editorText = t;
		},
		setFocusedComponent: (comp) => {
			focusedComponent = comp;
		},
		sendTerminalInput,
		ctx,
		fire,
		sessionRoot,
	};
}

// ================================================================== Scenarios

test("Scenario: ↓로 목록 진입 + ↑로 닫기 + Esc로 닫기", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const { spawnFn } = createFakeSpawn(() => {});
	const inst = await createInstance({
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});

	await inst.tools.task.execute("c1", { description: "nav-task", prompt: "inspect", subagent_type: "reviewer" }, undefined, undefined, inst.ctx);
	await clock.advance(10);

	// Empty editor + running agent t1 + ↓ -> consumes and opens inline non-overlay agent list
	const res = inst.sendTerminalInput("\x1b[B");
	assert.deepEqual(res, { consume: true });
	await flushMicrotasks();

	assert.equal(inst.customCalls.length, 1);
	const listEntry = inst.customCalls[0];
	assert.equal(listEntry.opts?.overlay, undefined, "agent list must replace editor slot (not overlay)");
	const rendered = listEntry.comp.render(100).join("\n");
	assert.ok(rendered.includes("리드"), `agent list must show 리드 row: ${rendered}`);
	assert.ok(rendered.includes("t1"), `agent list must show t1 row: ${rendered}`);

	// While list is open, ↓ must not be intercepted by the global listener (passes to list component)
	assert.equal(inst.sendTerminalInput("\x1b[B"), undefined, "global listener must not consume ↓ while list is open");

	// Pressing ↑ at top row (리드) closes the list and returns to editor
	listEntry.comp.handleInput("\x1b[A");
	await listEntry.donePromise;
	assert.equal(listEntry.doneCalled, true);

	// Re-open with ↓ and close with Esc
	assert.deepEqual(inst.sendTerminalInput("\x1b[B"), { consume: true });
	await flushMicrotasks();
	assert.equal(inst.customCalls.length, 2);
	inst.customCalls[1].comp.handleInput("\x1b");
	await inst.customCalls[1].donePromise;
	assert.equal(inst.customCalls[1].doneCalled, true);

	await inst.fire("session_shutdown", { reason: "exit" });
});

test("Scenario: 글자가 있으면 통과", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const { spawnFn } = createFakeSpawn(() => {});
	const inst = await createInstance({
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});
	await inst.tools.task.execute("c1", { description: "has-text", prompt: "inspect", subagent_type: "reviewer" }, undefined, undefined, inst.ctx);
	await clock.advance(10);

	inst.setEditorText("abc");
	const res = inst.sendTerminalInput("\x1b[B");
	assert.equal(res, undefined, "must not consume ↓ when editor text is non-empty");
	await flushMicrotasks();
	assert.equal(inst.customCalls.length, 0);

	await inst.fire("session_shutdown", { reason: "exit" });
});

test("Scenario: 에이전트가 없으면 통과 (+ 다른 대화상자 열림 시 통과)", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const { spawnFn } = createFakeSpawn(() => {});
	const inst = await createInstance({
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});

	// No agents running
	assert.equal(inst.sendTerminalInput("\x1b[B"), undefined, "must not consume ↓ when no agents exist");
	await flushMicrotasks();
	assert.equal(inst.customCalls.length, 0);

	// Now start an agent, but another dialog/prompt is open (ui_prompt_start)
	await inst.tools.task.execute("c1", { description: "other-ui", prompt: "inspect", subagent_type: "reviewer" }, undefined, undefined, inst.ctx);
	await clock.advance(10);
	await inst.fire("ui_prompt_start", { reason: "ui_prompt", kind: "select" });
	assert.equal(inst.sendTerminalInput("\x1b[B"), undefined, "must not consume ↓ while another UI prompt is open");
	await inst.fire("ui_prompt_end", {});

	// After other UI prompt ends, ↓ opens list
	assert.deepEqual(inst.sendTerminalInput("\x1b[B"), { consume: true });
	await flushMicrotasks();
	assert.equal(inst.customCalls.length, 1);
	inst.customCalls[0].comp.handleInput("\x1b");
	await inst.customCalls[0].donePromise;

	await inst.fire("session_shutdown", { reason: "exit" });
});

test("Scenario: Enter로 전체 화면 + →로 다른 에이전트 + 리드로 복귀 + 리드를 막지 않음 + 1초 갱신/스크롤/마우스/정화", async () => {
	resetGlobals();
	const clock = createFakeClock();
	let implRec;
	let revRec;
	const { spawnFn } = createFakeSpawn(({ message, rec }) => {
		if (message.includes("[Effective Requirement Contract]")) revRec = rec;
		else implRec = rec;
	});
	const inst = await createInstance({
		terminalRows: 16,
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});

	// Start implementer backend task t1 -> auto-review spawns reviewer t2
	await inst.tools.task.execute("c1", { description: "impl-one", prompt: "build feature", subagent_type: "backend" }, undefined, undefined, inst.ctx);
	await clock.advance(10);
	assert.ok(implRec?.sessionFile, "t1 session file must exist");

	const manyUserLines = Array.from({ length: 24 }, (_, i) => `impl user line ${i + 1}`).join("\n");
	const manyToolResult = Array.from({ length: 13 }, (_, i) => `tool out ${i + 1}`).join("\n");
	fs.writeFileSync(
		implRec.sessionFile,
		[
			JSON.stringify({ type: "session", version: 3, id: "s-impl", cwd: tmpRoot }),
			JSON.stringify({ type: "message", message: { role: "user", content: manyUserLines } }),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "T1_ASSISTANT_TEXT \x1b]0;evil\x07\x1b[31mCLEAN\x1b[0m" },
						{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "npm test" } },
					],
				},
			}),
			JSON.stringify({
				type: "message",
				message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", isError: false, content: [{ type: "text", text: manyToolResult }] },
			}),
		].join("\n") + "\n",
	);

	// Finish t1 -> reviewer t2 spawns
	implRec.emitTextAndSettle("Done: feat\nVerified: ok\nOpen: none", "impl-prov", "impl-model");
	await clock.advance(10);
	assert.ok(revRec?.sessionFile, "t2 session file must exist");
	fs.writeFileSync(
		revRec.sessionFile,
		[
			JSON.stringify({ type: "session", version: 3, id: "s-rev", cwd: tmpRoot }),
			JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "T2_REVIEWER_TEXT" }] } }),
		].join("\n") + "\n",
	);

	// 1) Press ↓ -> list opens with 리드, t1, ↳ t2
	assert.deepEqual(inst.sendTerminalInput("\x1b[B"), { consume: true });
	await flushMicrotasks();
	const listEntry = inst.customCalls[0];
	const listLines = listEntry.comp.render(120);
	assert.ok(listLines[0].includes("리드"));
	assert.ok(listLines[1].includes("t1"));
	assert.ok(listLines[2].includes("↳") && listLines[2].includes("t2"));

	// 2) Move to t1 (↓) and press Enter -> full-screen overlay opens
	listEntry.comp.handleInput("\x1b[B");
	listEntry.comp.handleInput("\r");
	await flushMicrotasks();

	assert.equal(inst.customCalls.length, 2, "full-screen agent view must open");
	const viewEntry = inst.customCalls[1];
	assert.equal(viewEntry.opts?.overlay, true);
	assert.equal(viewEntry.opts?.overlayOptions?.width, "100%");
	assert.equal(viewEntry.opts?.overlayOptions?.maxHeight, "100%");

	// Scenario: Enter로 전체 화면 (line 0 has t1, bottom bar has 리드 + t1 + t2, transcript has t1 text + sanitized)
	const t1ViewTail = viewEntry.comp.render(120);
	assert.equal(t1ViewTail.length, 16, "full-screen view fills terminalRows");
	assert.ok(t1ViewTail[0].includes("t1"), `first line must include t1: ${t1ViewTail[0]}`);
	assert.ok(t1ViewTail.at(-1).includes("리드") && t1ViewTail.at(-1).includes("t1") && t1ViewTail.at(-1).includes("t2"), `bar must show 리드, t1, t2: ${t1ViewTail.at(-1)}`);

	// Scroll up with PgUp to check assistant text and toolCall, and verify control chars stripped
	viewEntry.comp.handleInput("\x1b[5~");
	const t1Scrolled = viewEntry.comp.render(120).join("\n");
	assert.ok(t1Scrolled.includes("T1_ASSISTANT_TEXT CLEAN"), `must show sanitized t1 assistant text: ${t1Scrolled}`);
	assert.equal(t1Scrolled.includes("\x1b]0;evil"), false);
	assert.ok(t1Scrolled.includes("bash") && t1Scrolled.includes("npm test"));
	// Scroll back down to tail (PgDn) -> re-enables auto-follow
	viewEntry.comp.handleInput("\x1b[6~");

	// Scenario: →로 다른 에이전트 (→ switches to reviewer t2)
	viewEntry.comp.handleInput("\x1b[C");
	const t2View = viewEntry.comp.render(120);
	assert.ok(t2View[0].includes("t2"), `first line must now show t2: ${t2View[0]}`);
	assert.ok(t2View.join("\n").includes("T2_REVIEWER_TEXT"), `t2 transcript must be visible: ${t2View.join("\n")}`);

	// Live 1s update while t2 is running (re-reads t2 session file and refreshes)
	fs.appendFileSync(
		revRec.sessionFile,
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "T2_LIVE_TICK_LINE" }] } }) + "\n",
	);
	await clock.advance(1000);
	assert.ok(viewEntry.comp.render(120).join("\n").includes("T2_LIVE_TICK_LINE"), "1s refresh must pick up new session lines");

	// Scenario: 리드를 막지 않음 (while agent screen is open, reviewer finishes -> lead notification still fires!)
	const revMtimeBefore = fs.statSync(revRec.sessionFile).mtimeMs;
	const revWritesBefore = revRec.stdinWrites.length;
	revRec.emitTextAndSettle("PASS\nVerified src/a.ts:1", "rev-prov", "rev-model");
	await clock.advance(1000);
	assert.equal(inst.sent.length, 1, "lead completion notification must still deliver while agent screen is open");
	// Even after >8s while view stays open, finished t2 stays on the bar with result icon!
	await clock.advance(8500);
	assert.ok(viewEntry.comp.render(120).at(-1).includes("t2"), "finished agent remains on bar while screen stays open");

	// Verify read-only: no stdin writes or file edits by the view
	assert.equal(revRec.stdinWrites.length, revWritesBefore);
	assert.equal(fs.statSync(revRec.sessionFile).mtimeMs, revMtimeBefore);

	// Switch back to t1 with ←, then ← onto 리드 -> closes full-screen view!
	viewEntry.comp.handleInput("\x1b[D");
	assert.ok(viewEntry.comp.render(120)[0].includes("t1"));
	viewEntry.comp.handleInput("\x1b[D"); // moves to 리드 -> closes
	await viewEntry.donePromise;
	assert.equal(viewEntry.doneCalled, true);

	// Scenario: 리드로 복귀 (after Esc / moving to 리드, timer is cleared and file is not re-read)
	fs.appendFileSync(
		revRec.sessionFile,
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "AFTER_CLOSE_NO_READ" }] } }) + "\n",
	);
	const reqBefore = viewEntry.renderRequests;
	await clock.advance(3000);
	assert.equal(viewEntry.renderRequests, reqBefore, "no refresh requests after closing view");
	assert.equal(viewEntry.comp.render(120).join("\n").includes("AFTER_CLOSE_NO_READ"), false, "session file not re-read after close");

	await inst.fire("session_shutdown", { reason: "exit" });
});

test("Scenario: 리드로 복귀 via Esc closes full-screen view and stops timer", async () => {
	resetGlobals();
	const clock = createFakeClock();
	let childRec;
	const { spawnFn } = createFakeSpawn(({ rec }) => {
		childRec = rec;
	});
	const inst = await createInstance({
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});
	await inst.tools.task.execute("c1", { description: "esc-close", prompt: "inspect", subagent_type: "reviewer" }, undefined, undefined, inst.ctx);
	await clock.advance(10);

	inst.sendTerminalInput("\x1b[B");
	await flushMicrotasks();
	inst.customCalls[0].comp.handleInput("\x1b[B");
	inst.customCalls[0].comp.handleInput("\r");
	await flushMicrotasks();

	const viewEntry = inst.customCalls[1];
	assert.equal(viewEntry.doneCalled, false);
	viewEntry.comp.handleInput("\x1b"); // Esc
	await viewEntry.donePromise;
	assert.equal(viewEntry.doneCalled, true);

	fs.appendFileSync(
		childRec.sessionFile,
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "POST_ESC_LINE" }] } }) + "\n",
	);
	const reqBefore = viewEntry.renderRequests;
	await clock.advance(3000);
	assert.equal(viewEntry.renderRequests, reqBefore, "timer cleared after Esc");
	assert.equal(viewEntry.comp.render(100).join("\n").includes("POST_ESC_LINE"), false);

	await inst.fire("session_shutdown", { reason: "exit" });
});

test("Scenario: 세션 기록 없음 (resume off 및 파일 미생성 시 예외 없이 메시지 표시)", async () => {
	// Case 1: XIEGENT_TASK_RESUME=off
	resetGlobals();
	const clock1 = createFakeClock();
	const { spawnFn: spawn1 } = createFakeSpawn(() => {});
	const instOff = await createInstance({
		resumeOff: true,
		deps: { now: clock1.now, setTimer: clock1.setTimer, clearTimer: clock1.clearTimer, spawnFn: spawn1 },
	});
	await instOff.tools.task.execute("c1", { description: "no-store", prompt: "look", subagent_type: "reviewer" }, undefined, undefined, instOff.ctx);
	await clock1.advance(10);

	instOff.sendTerminalInput("\x1b[B");
	await flushMicrotasks();
	instOff.customCalls[0].comp.handleInput("\x1b[B");
	instOff.customCalls[0].comp.handleInput("\r");
	await flushMicrotasks();

	const renderedOff = instOff.customCalls[1].comp.render(100).join("\n");
	assert.ok(renderedOff.includes(MSG_NO_SESSION), `must show ${MSG_NO_SESSION}: ${renderedOff}`);
	instOff.customCalls[1].comp.handleInput("\x1b");
	await instOff.customCalls[1].donePromise;
	await instOff.fire("session_shutdown", { reason: "exit" });

	// Case 2: sessionStore on, file not yet created on disk
	resetGlobals();
	const clock2 = createFakeClock();
	const { spawnFn: spawn2 } = createFakeSpawn(() => {}, { skipSessionWrite: true });
	const instMissing = await createInstance({
		deps: { now: clock2.now, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer, spawnFn: spawn2 },
	});
	await instMissing.tools.task.execute("c1", { description: "no-file", prompt: "look", subagent_type: "reviewer" }, undefined, undefined, instMissing.ctx);
	await clock2.advance(10);

	instMissing.sendTerminalInput("\x1b[B");
	await flushMicrotasks();
	instMissing.customCalls[0].comp.handleInput("\x1b[B");
	instMissing.customCalls[0].comp.handleInput("\r");
	await flushMicrotasks();

	const renderedMissing = instMissing.customCalls[1].comp.render(100).join("\n");
	assert.ok(renderedMissing.includes(MSG_NO_SESSION), `must show ${MSG_NO_SESSION}: ${renderedMissing}`);
	instMissing.customCalls[1].comp.handleInput("\x1b");
	await instMissing.customCalls[1].donePromise;
	await instMissing.fire("session_shutdown", { reason: "exit" });
});

test("Scenario: 비TUI (ctx.mode !== 'tui' 이면 onTerminalInput 구독 안 함) + /reload 시 구독 해제", async () => {
	for (const mode of ["print", "rpc", "json"]) {
		resetGlobals();
		const inst = await createInstance({ mode, hasUI: mode === "rpc" });
		assert.equal(inst.onTerminalInputCalls, 0, `${mode} mode must not subscribe onTerminalInput`);
		assert.equal(inst.inputListeners.size, 0);
		await inst.fire("session_shutdown", { reason: "exit" });
	}

	// In tui mode, /reload unsubscribes old listener so no stale subscriptions remain
	resetGlobals();
	const instTui = await createInstance({ mode: "tui" });
	assert.equal(instTui.onTerminalInputCalls, 1);
	assert.equal(instTui.inputListeners.size, 1);
	await instTui.fire("session_shutdown", { reason: "reload" });
	assert.equal(instTui.inputListeners.size, 0, "session_shutdown(reload) must unsubscribe onTerminalInput");
});

test("Fullscreen mouse click on agent list & bottom agent bar + Tab/Shift+Tab + live RPC ChildState.items", async () => {
	resetGlobals();
	const clock = createFakeClock();
	let rec1;
	let rec2;
	const { spawnFn } = createFakeSpawn(({ message, rec }) => {
		if (message.includes("first")) rec1 = rec;
		else rec2 = rec;
	});
	const inst = await createInstance({
		terminalRows: 12,
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});

	await inst.tools.task.execute(
		"c1",
		{
			tasks: [
				{ description: "one", prompt: "first task", subagent_type: "reviewer" },
				{ description: "two", prompt: "second task", subagent_type: "reviewer" },
			],
		},
		undefined,
		undefined,
		inst.ctx,
	);
	await clock.advance(10);

	// Emit live RPC message_end on t1 (updates t1's ChildState.items even before/alongside session file)
	rec1.emitLine({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "LIVE_RPC_STREAM_LINE" }],
			stopReason: "toolUse",
			provider: "p",
			model: "m",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
		},
	});
	await flushMicrotasks();

	// Open agent list and click row 1 (t1) via handleMouse
	inst.sendTerminalInput("\x1b[B");
	await flushMicrotasks();
	const listComp = inst.customCalls[0].comp;
	listComp.handleMouse({ type: "click", button: "left", x: 2, y: 1 });
	await flushMicrotasks();

	const viewEntry = inst.customCalls[1];
	const rendered1 = viewEntry.comp.render(120).join("\n");
	assert.ok(rendered1.includes("LIVE_RPC_STREAM_LINE"), `live ChildState.items must appear in view: ${rendered1}`);

	// Tab switches to t2; Shift+Tab switches back to t1
	viewEntry.comp.handleInput("\t");
	assert.ok(viewEntry.comp.render(120)[0].includes("t2"), "Tab must switch to t2");
	viewEntry.comp.handleInput("\x1b[Z");
	assert.ok(viewEntry.comp.render(120)[0].includes("t1"), "Shift+Tab must switch back to t1");

	// Mouse click on bottom bar `리드` chip (x=1, y=terminalRows-1) closes view
	viewEntry.comp.handleMouse({ type: "click", button: "left", x: 1, y: 11 });
	await viewEntry.donePromise;
	assert.equal(viewEntry.doneCalled, true);

	await inst.fire("session_shutdown", { reason: "exit" });
});

test("Finding 1 regression: built-in selector (Ctrl+L ModelSelector) keeps ↓ even when editor is empty", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const { spawnFn } = createFakeSpawn(() => {});
	const fakeEditor = { getText: () => "", setText: () => {}, getCursor: () => ({ line: 0, col: 0 }), isShowingAutocomplete: () => false };
	const inst = await createInstance({
		mountWidgets: true,
		focusedComponent: fakeEditor,
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});
	await inst.tools.task.execute("c1", { description: "bg", prompt: "work", subagent_type: "reviewer" }, undefined, undefined, inst.ctx);
	await clock.advance(10);

	// Built-in selector (e.g. Ctrl+L ModelSelectorComponent) has focus, without ui_prompt_start or overlay
	inst.setFocusedComponent({ render: () => ["Model Selector"], handleInput: () => {} });
	assert.equal(inst.sendTerminalInput("\x1b[B"), undefined, "must not intercept ↓ when built-in selector has focus");
	// The task progress line stays mounted while t1 runs; only the navigator's own focus probe must be gone.
	assert.ok(inst.widgets.has("xiegent-task"), "the running task keeps its progress widget");
	assert.deepEqual([...inst.widgets.keys()].filter((k) => k !== "xiegent-task"), [], "checking focus must not leave a widget mounted");
	await flushMicrotasks();
	assert.equal(inst.customCalls.length, 0);

	// Restore editor focus with autocomplete open -> also pass through
	inst.setFocusedComponent({ ...fakeEditor, isShowingAutocomplete: () => true });
	assert.equal(inst.sendTerminalInput("\x1b[B"), undefined, "must not intercept ↓ while editor autocomplete is open");

	// Restore normal editor focus -> ↓ opens agent list
	inst.setFocusedComponent(fakeEditor);
	assert.deepEqual(inst.sendTerminalInput("\x1b[B"), { consume: true });
	await flushMicrotasks();
	assert.equal(inst.customCalls.length, 1);
	inst.customCalls[0].comp.handleInput("\x1b");
	await inst.customCalls[0].donePromise;
	await inst.fire("session_shutdown", { reason: "exit" });
});

test("Finding 2 regression: completed task reopened/resumed while full-screen view is open restarts 1s live refresh", async () => {
	resetGlobals();
	const clock = createFakeClock();
	let rec1;
	let rec2;
	let spawnCount = 0;
	const { spawnFn } = createFakeSpawn(({ rec }) => {
		spawnCount++;
		if (spawnCount === 1) rec1 = rec;
		else rec2 = rec;
	});
	const inst = await createInstance({
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});
	await inst.tools.task.execute("c1", { description: "resumable", prompt: "part 1", subagent_type: "reviewer" }, undefined, undefined, inst.ctx);
	await clock.advance(10);
	fs.appendFileSync(
		rec1.sessionFile,
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "BEFORE_RESUME" }] } }) + "\n",
	);
	rec1.emitTextAndSettle("Done part 1");
	await clock.advance(1000);

	// Open full-screen view on completed t1
	inst.sendTerminalInput("\x1b[B");
	await flushMicrotasks();
	inst.customCalls[0].comp.handleInput("\x1b[B");
	inst.customCalls[0].comp.handleInput("\r");
	await flushMicrotasks();
	const viewEntry = inst.customCalls[1];
	assert.ok(viewEntry.comp.render(120).join("\n").includes("BEFORE_RESUME"));

	// Reopen/follow-up t1 via task_send so t1 transitions back to running while view stays open
	await inst.tools.task_send.execute("s2", { task_id: "t1", message: "part 2" });
	await clock.advance(10);
	fs.appendFileSync(
		rec1.sessionFile,
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "AFTER_REOPEN_LIVE" }] } }) + "\n",
	);
	await clock.advance(1000);
	assert.ok(viewEntry.comp.render(120).join("\n").includes("AFTER_REOPEN_LIVE"), "reopened running task must refresh within 1s");

	viewEntry.comp.handleInput("\x1b");
	await viewEntry.donePromise;
	await inst.fire("session_shutdown", { reason: "exit" });
});

test("Finding 3 regression: saved messages in session file are not duplicated from ChildState.items even past 60 lines", () => {
	const file = path.join(tmpRoot, "no-dup.jsonl");
	const long70 = Array.from({ length: 70 }, (_, i) => `long-line-${i + 1}`).join("\n");
	fs.writeFileSync(
		file,
		[
			JSON.stringify({ type: "session", version: 3, id: "nd", cwd: tmpRoot }),
			JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "OLD_ASSISTANT" }] } }),
			JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: long70 }] } }),
		].join("\n") + "\n",
	);
	const state = {
		id: "t1",
		label: "dup-check",
		target: "agent:reviewer",
		prompt: "p",
		cwd: tmpRoot,
		status: "running",
		items: [
			{ type: "text", text: "OLD_ASSISTANT" },
			{ type: "text", text: long70 },
			{ type: "text", text: "UNSAVED_STREAM_ONLY" },
		],
		output: "UNSAVED_STREAM_ONLY",
		usage: emptyUsage(),
		failures: 0,
	};
	const res = buildAgentTranscriptLines(state, file);
	assert.equal(res.status, "ok");
	const oldCount = res.lines.filter((l) => l.includes("OLD_ASSISTANT")).length;
	assert.equal(oldCount, 1, `OLD_ASSISTANT must appear exactly once, got ${oldCount}`);
	assert.equal(res.lines.filter((l) => l.trim() === "long-line-1").length, 1);
	assert.ok(res.lines.some((l) => l.includes("UNSAVED_STREAM_ONLY")), "unsaved live RPC text still shown");
});

test("Finding 4 & 5 regressions: wrapped 80-col bar shows all t1..t9 with active t9 highlighted, and visibleWidth click at x=13 hits t1", async () => {
	resetGlobals();
	const clock = createFakeClock();
	const { spawnFn } = createFakeSpawn(() => {});
	const inst = await createInstance({
		terminalRows: 20,
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});

	// 8 tasks on batch 1 + 1 task on batch 2 -> t1..t9
	await inst.tools.task.execute(
		"b1",
		{ tasks: Array.from({ length: 8 }, (_, i) => ({ description: `a${i + 1}`, prompt: `p${i + 1}`, subagent_type: "reviewer" })) },
		undefined,
		undefined,
		inst.ctx,
	);
	await inst.tools.task.execute("b2", { description: "a9", prompt: "p9", subagent_type: "reviewer" }, undefined, undefined, inst.ctx);
	await clock.advance(10);

	// Open list, move to t9 (9 downs from 리드), press Enter -> full-screen view on t9
	inst.sendTerminalInput("\x1b[B");
	await flushMicrotasks();
	for (let i = 0; i < 9; i++) inst.customCalls[0].comp.handleInput("\x1b[B");
	inst.customCalls[0].comp.handleInput("\r");
	await flushMicrotasks();

	const viewEntry = inst.customCalls[1];
	const lines80 = viewEntry.comp.render(80);
	assert.equal(lines80.length, 20);
	for (const l of lines80) {
		assert.ok(fallbackVisibleWidth(l) <= 80, `line exceeds 80 cols (${fallbackVisibleWidth(l)}): ${l}`);
	}
	const barText80 = lines80.slice(-3).join("\n");
	assert.ok(barText80.includes("리드"), "bar must show 리드");
	for (let i = 1; i <= 9; i++) {
		assert.ok(barText80.includes(`t${i}`), `80-col wrapped bar must still include t${i}: ${barText80}`);
	}
	assert.match(barText80, /\[[^\]]*t9\]/, `active t9 highlight must remain visible on 80-col wrapped bar: ${barText80}`);

	// Finding 5: render at 120 cols (single bar row at y=19), switch to t2 first, then click x=13 (digit '1' of t1 after 6-col ' 리드 ')
	viewEntry.comp.handleInput("\x1b[D"); // t9 -> t8
	for (let i = 0; i < 6; i++) viewEntry.comp.handleInput("\x1b[D"); // t8 -> t2
	const lines120 = viewEntry.comp.render(120);
	assert.ok(lines120[0].includes("t2"), `expected header to be on t2 before click: ${lines120[0]}`);
	// ` 리드 ` (6 cols) + ` │ ` (3 cols) = col 9 -> ` ⠋ t1 ` spans cols 9..15 -> x=13 is the '1' cell of t1
	viewEntry.comp.handleMouse({ type: "click", button: "left", x: 13, y: 19 });
	const afterClick = viewEntry.comp.render(120);
	assert.ok(afterClick[0].includes("t1"), `clicking x=13 (on t1) must switch header from t2 to t1: ${afterClick[0]}`);

	viewEntry.comp.handleInput("\x1b");
	await viewEntry.donePromise;
	await inst.fire("session_shutdown", { reason: "exit" });
});
