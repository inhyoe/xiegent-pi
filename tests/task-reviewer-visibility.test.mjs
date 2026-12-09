// Reviewer visibility in widget / /tasks and read-only session viewer tests
// (docs/specs/2026-11-15-reviewer-row-session-view-design.md, Requirements 1-4).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir } from "./tmp.mjs";

import { AUTO_REVIEW_STATE_KEY, getAutoReviewState, setLoopPhase } from "../extensions/xiegent-task/auto-review.ts";
import { emptyUsage } from "../extensions/xiegent-task/child-run.ts";
import { HANDOFF_STATE_KEY, readSharedSnapshots } from "../extensions/shared/handoff-state.ts";
import { postReport } from "../extensions/shared/task-mailbox.ts";
import {
	MAX_TAIL_BYTES,
	MAX_VIEW_LINES,
	MSG_NO_SESSION,
	MSG_READ_ERROR,
	loadSessionViewLines,
	readSessionTail,
	sanitizeTerminalText,
	transcriptToLines,
} from "../extensions/xiegent-task/session-view.ts";
import { createTaskRegistry, pendingWakeCount } from "../extensions/xiegent-task/task-registry.ts";

process.env.XIEGENT_BRIEF_GUARD ??= "off"; // brief guard is not under test here (mirrors tests/hermetic-env.mjs when run without --import)
const tmpRoot = tmpDir("xg-rev-vis-");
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
		"  return w > 0 && str.length > w ? str.slice(0, w) : str;",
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
			frontend: { model: "impl-prov/impl-model", thinking: "low" },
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
		pendingTimers: () => timers.size,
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

function assistantMsg(text, usage = {}, model = { provider: "p", model: "m" }) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		provider: model.provider,
		model: model.model,
		usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 }, ...usage },
	};
}

function createFakeSpawn(onPrompt, opts = {}) {
	let pidSeq = 60_000;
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
			emitToolCall: (name, toolArgs = {}, model = { provider: "p", model: "m" }) => {
				rec.emitLine({
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "toolCall", id: `tc-${Math.random()}`, name, arguments: toolArgs }],
						stopReason: "toolUse",
						provider: model.provider,
						model: model.model,
						usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0001 } },
					},
				});
			},
			emitTextAndSettle: (text, usage, model) => {
				rec.emitLine({ type: "turn_start" });
				rec.emitLine({ type: "message_end", message: assistantMsg(text, usage, model) });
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
	process.env.PI_CODING_AGENT_DIR = opts.agentDir ?? agentDir;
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
	const inputListeners = new Set();
	const customCalls = [];
	const ctx = {
		hasUI: opts.hasUI ?? true,
		mode: opts.mode ?? "tui",
		ui: {
			notify: (msg, level) => notifications.push({ msg, level }),
			setWidget: (key, renderFactory) => {
				if (renderFactory === undefined) widgets.delete(key);
				else widgets.set(key, renderFactory);
			},
			onTerminalInput: (fn) => {
				inputListeners.add(fn);
				return () => inputListeners.delete(fn);
			},
			getEditorText: () => "",
			custom: async (factoryFn, customOpts) => {
				let resolveDone;
				const donePromise = new Promise((r) => (resolveDone = r));
				const tui = { requestRender: () => {}, terminal: { rows: 20 } };
				const comp = factoryFn(tui, { fg: (_c, s) => s, bold: (s) => s }, { matches: () => false }, resolveDone);
				customCalls.push({ comp, opts: customOpts, donePromise });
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
	return { tools, commands, sent, widgets, notifications, customCalls, sendTerminalInput, ctx, fire, sessionRoot };
}

function renderWidgetLines(inst, width = 200) {
	const wf = inst.widgets.get("xiegent-task");
	if (!wf) return [];
	const comp = wf({ requestRender() {} }, { fg: (_c, s) => s, bold: (s) => s });
	return comp.render(width);
}

// ================================================================== Requirement 1

test("Req 1 Scenario (리뷰 중 별도 행 + 리뷰어 값 분리 + 끝난 뒤 사라짐 + 숨김 동작 유지)", async () => {
	resetGlobals();
	const clock = createFakeClock();
	let implRec;
	let revRec;
	const { spawnFn } = createFakeSpawn(({ message, rec }) => {
		if (message.includes("[Effective Requirement Contract]")) revRec = rec;
		else implRec = rec;
	});
	const inst = await createInstance({
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});

	const res = await inst.tools.task.execute("c1", { description: "feat-x", prompt: "implement x", subagent_type: "backend" }, undefined, undefined, inst.ctx);
	const t1 = res.details.background[0];
	await clock.advance(10);

	// Implementer emits 5 tool calls, then completes
	implRec.emitLine({ type: "turn_start" });
	for (let i = 0; i < 5; i++) implRec.emitToolCall("read", { path: `f${i}.ts` }, { provider: "impl-prov", model: "impl-model" });
	implRec.emitTextAndSettle("Done: x\nVerified: ok\nOpen: none", undefined, { provider: "impl-prov", model: "impl-model" });
	await clock.advance(10);

	// Reviewer t2 is now running; emit 2 tool calls on reviewer
	assert.ok(revRec, "reviewer must spawn");
	revRec.emitLine({ type: "turn_start" });
	revRec.emitToolCall("read", { path: "a.ts" }, { provider: "rev-prov", model: "rev-model" });
	revRec.emitToolCall("grep", { pattern: "x" }, { provider: "rev-prov", model: "rev-model" });
	await clock.advance(1000);

	// Scenario 1: 리뷰 중 별도 행
	const lines = renderWidgetLines(inst, 240);
	const t1Idx = lines.findIndex((l) => l.includes(t1));
	assert.ok(t1Idx >= 0, `t1 row must exist in widget: ${JSON.stringify(lines)}`);
	const revLine = lines[t1Idx + 1] ?? "";
	assert.ok(revLine.trimStart().startsWith("↳"), `next line must start with ↳: ${JSON.stringify(revLine)}`);
	assert.ok(revLine.includes("t2"), `reviewer row must contain t2: ${revLine}`);
	assert.ok(revLine.includes("rev-prov/rev-model"), `reviewer row must show reviewer model: ${revLine}`);
	// 2026-12-07 사용자 결정: 리뷰 1라운드 (표기 r1/1)
	assert.ok(revLine.includes("r1/1"), `reviewer row must show round: ${revLine}`);

	// Scenario 2: 리뷰어 값 분리 (impl 5 tools vs rev 2 tools)
	assert.ok(revLine.includes("2 tools"), `reviewer row must show its own 2 tools: ${revLine}`);
	assert.equal(revLine.includes("5 tools"), false, `reviewer row must not include impl 5 tools: ${revLine}`);
	assert.equal(revLine.includes("impl-prov/impl-model"), false, `reviewer row must not show impl model: ${revLine}`);

	// Scenario 4: 숨김 동작 유지 (statusBlock, task_send rejection, completion notification, pendingWakeCount)
	const beforeRes = await inst.fire("before_agent_start");
	const statusBlock = beforeRes[0]?.message?.content ?? "";
	assert.equal(statusBlock.includes("t2"), false, "statusBlock must still exclude hidden reviewer t2");
	await assert.rejects(
		() => inst.tools.task_send.execute("s-rev", { task_id: "t2", message: "hi" }),
		/internal reviewer/,
		"task_send to hidden reviewer must still be rejected",
	);
	const snap = readSharedSnapshots().tasks;
	assert.ok(Array.isArray(snap) && snap.some((x) => x.id === "t1"), "task snapshot must include t1");
	assert.equal(snap?.some((x) => x.id === "t2"), false, "task snapshot must exclude hidden reviewer");
	assert.equal(inst.sent.length, 0, "no lead completion notification while loop active");

	// Scenario 3: 끝난 뒤 사라짐 (visible with result icon within 8s, gone at 8s)
	revRec.emitTextAndSettle("PASS\nVerified src/a.ts:1");
	await clock.advance(1000);
	assert.equal(inst.sent.length, 1, "only 1 lead notification for t1 (not t2)");
	assert.match(inst.sent[0].content, /task_id="t1"/);
	assert.equal(inst.sent[0].content.includes('task_id="t2"'), false);

	const linesBefore8s = renderWidgetLines(inst, 240);
	const revAfterDone = linesBefore8s.find((l) => l.includes("t2"));
	assert.ok(revAfterDone, `reviewer row remains for RECENT_MS with result icon: ${JSON.stringify(linesBefore8s)}`);
	assert.ok(revAfterDone.includes("✓") && revAfterDone.includes("done"), `reviewer row shows result icon and done: ${revAfterDone}`);

	await clock.advance(8000);
	const linesAfter8s = renderWidgetLines(inst, 240);
	assert.equal(
		linesAfter8s.some((l) => l.includes("t2")),
		false,
		`reviewer row must vanish after 8s: ${JSON.stringify(linesAfter8s)}`,
	);

	// Also verify pendingWakeCount directly excludes hidden tasks
	const reg = createTaskRegistry({ send: () => {} });
	let fin;
	reg.register({ state: { ...emptyUsage(), label: "h", target: "agent:reviewer", prompt: "p", cwd: "/", status: "running", items: [], output: "", usage: emptyUsage(), failures: 0 }, controller: new AbortController(), done: new Promise((r) => (fin = r)), finish: fin, hidden: true });
	assert.equal(pendingWakeCount(reg.list()), 0, "pendingWakeCount must skip hidden tasks");

	await inst.fire("session_shutdown", { reason: "exit" });
});

// ================================================================== Requirement 2

test("Req 2 Scenario (목록 들여쓰기 + /tasks notify 유지 + 루프 미연결 숨김 작업 제외)", async () => {
	resetGlobals();
	const clock = createFakeClock();
	let implRec;
	let revRec;
	const { spawnFn } = createFakeSpawn(({ message, rec }) => {
		if (message.includes("[Effective Requirement Contract]")) revRec = rec;
		else implRec = rec;
	});
	const inst = await createInstance({
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});
	await inst.tools.task.execute("c1", { description: "list-check", prompt: "do work", subagent_type: "backend" }, undefined, undefined, inst.ctx);
	await clock.advance(10);
	implRec.emitTextAndSettle("Done: ok");
	await clock.advance(10);
	assert.ok(revRec);

	await inst.commands.tasks.handler("", inst.ctx);
	const rows = (inst.notifications.at(-1)?.msg ?? "").split("\n");
	const t1Idx = rows.findIndex((r) => r.startsWith("t1 "));
	assert.ok(t1Idx >= 0, `t1 row must exist: ${JSON.stringify(rows)}`);
	assert.ok(rows[t1Idx + 1]?.startsWith("  ↳ t2 "), `next line must start with '  ↳ t2 ': ${JSON.stringify(rows[t1Idx + 1])}`);
	assert.ok(rows[t1Idx + 1]?.includes("agent:reviewer"), `reviewer row must include agent:reviewer: ${rows[t1Idx + 1]}`);

	// Unlinked hidden task must stay excluded from tasksText()
	await inst.fire("session_shutdown", { reason: "exit" });
	resetGlobals();
	const reg = createTaskRegistry({ send: () => {} });
	let f1, f2;
	reg.register({
		state: { label: "visible", target: "agent:explore", prompt: "p", cwd: "/", status: "running", items: [], output: "", usage: emptyUsage(), failures: 0 },
		controller: new AbortController(),
		done: new Promise((r) => (f1 = r)),
		finish: f1,
	});
	reg.register({
		state: { label: "unlinked-secret", target: "agent:reviewer", prompt: "p", cwd: "/", status: "running", items: [], output: "", usage: emptyUsage(), failures: 0 },
		controller: new AbortController(),
		done: new Promise((r) => (f2 = r)),
		finish: f2,
		hidden: true,
	});
	const textRows = reg.tasksText();
	assert.equal(textRows.length, 1);
	assert.equal(textRows.some((r) => r.includes("unlinked-secret")), false);
});

// ================================================================== session-view pure module (transcript-to-lines + missing/error fallback)

test("session-view pure module: user(20줄)/assistant/toolCall(한줄요약)/toolResult(10줄+생략)/누락 폴백", () => {
	const manyUserLines = Array.from({ length: 25 }, (_, i) => `user line ${i + 1}`).join("\n");
	const manyToolResultLines = Array.from({ length: 14 }, (_, i) => `result line ${i + 1}`).join("\n");
	const jsonl = [
		JSON.stringify({ type: "session", version: 3, id: "s1", cwd: tmpRoot }),
		JSON.stringify({ type: "message", message: { role: "user", content: manyUserLines } }),
		JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "internal reasoning should not be rendered" },
					{ type: "text", text: "ASSISTANT_TEXT_OK" },
					{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "npm test\necho done" } },
				],
			},
		}),
		JSON.stringify({
			type: "message",
			message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", isError: false, content: [{ type: "text", text: manyToolResultLines }] },
		}),
	].join("\n");

	const lines = transcriptToLines(jsonl);
	const joined = lines.join("\n");
	assert.ok(joined.includes("user line 20") && joined.includes("… 5줄 더"), "user prompt capped at 20 lines with omitted count");
	assert.equal(joined.includes("user line 21"), false, "21st user line omitted");
	assert.ok(joined.includes("ASSISTANT_TEXT_OK"), "assistant text included");
	assert.equal(joined.includes("internal reasoning"), false, "thinking block omitted");
	assert.ok(lines.some((l) => l.includes("→ bash") && l.includes("npm test") && !l.includes("\n")), "toolCall summarized on one line");
	assert.ok(joined.includes("result line 10") && joined.includes("… 4줄 더"), "toolResult capped at 10 lines with omitted count");
	assert.equal(joined.includes("result line 11"), false, "11th toolResult line omitted");

	// Missing file or undefined path -> MSG_NO_SESSION without throwing
	assert.deepEqual(loadSessionViewLines(undefined), { status: "missing", lines: [MSG_NO_SESSION] });
	assert.deepEqual(loadSessionViewLines(path.join(tmpRoot, "does-not-exist.jsonl")), { status: "missing", lines: [MSG_NO_SESSION] });

	// Header-only session -> empty lines without throwing
	const headerOnly = path.join(tmpRoot, "header-only.jsonl");
	fs.writeFileSync(headerOnly, JSON.stringify({ type: "session", version: 3, id: "h1", cwd: tmpRoot }) + "\n");
	assert.deepEqual(loadSessionViewLines(headerOnly), { status: "ok", lines: [] });
});

// ================================================================== Requirement 4

test("Req 4 Scenario: 제어문자 주입 (원문 정화, ESC \\ OSC, C0/C1/DEL, 탭->2공백, 선 정화 후 줄 자르기)", () => {
	// Exact spec payload
	const evil = "\x1b]0;evil\x07안녕\x1b[31m빨강\x1b[0m\x00\x9b2J";
	const clean = sanitizeTerminalText(evil);
	assert.equal(clean, "안녕빨강");
	for (const forbidden of ["\x1b", "\x07", "\x00", "\x9b"]) {
		assert.equal(clean.includes(forbidden), false, `sanitized string must not contain ${JSON.stringify(forbidden)}`);
	}

	// Additional sequences: OSC terminated by ESC \, C1 controls, DEL, tab -> 2 spaces
	assert.equal(sanitizeTerminalText("\x1b]8;;https://evil\x1b\\link\x1b]8;;\x1b\\\x7f\x85\tindented"), "link  indented");

	// Pure transcriptToLines + loadSessionViewLines on exact spec payload (and toolCall args injection)
	const sessionFile = path.join(tmpRoot, "inject-pure.jsonl");
	fs.writeFileSync(
		sessionFile,
		[
			JSON.stringify({ type: "session", version: 3, id: "inj", cwd: tmpRoot }),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: evil },
						{ type: "toolCall", id: "tc", name: "bash\x1b[31m", arguments: { command: evil } },
					],
				},
			}),
		].join("\n") + "\n",
	);
	const loaded = loadSessionViewLines(sessionFile);
	assert.equal(loaded.status, "ok");
	const out = loaded.lines.join("\n");
	assert.ok(out.includes("안녕빨강"), `transcript must preserve clean text: ${out}`);
	for (const forbidden of ["\x1b", "\x07", "\x00", "\x9b"]) {
		assert.equal(out.includes(forbidden), false, `transcript lines must strip ${JSON.stringify(forbidden)}`);
	}

	// Pre-truncation sanitization: escape sequence spanning across toolResult 10-line cut boundary
	const preTruncText = `${Array.from({ length: 9 }, (_, i) => `ok-${i + 1}`).join("\n")}\nline10-\x1b]0;evil\nline11\x07-end`;
	const truncatedLines = transcriptToLines(
		JSON.stringify({ type: "message", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: preTruncText }] } }),
	);
	for (const l of truncatedLines) {
		assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(l), false, `no control bytes in ${JSON.stringify(l)}`);
	}
});

test("Req 4 Scenario: 큰 파일 (5 MiB 파일에서 끝 512 KiB만 읽고 최근 항목 표시)", () => {
	const bigFile = path.join(tmpRoot, "big-5mb.jsonl");
	const fd = fs.openSync(bigFile, "w");
	try {
		const header = JSON.stringify({ type: "session", version: 3, id: "big", cwd: tmpRoot }) + "\n";
		const oldChunk = JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `OLD_MARKER ${"x".repeat(4000)}` }] } }) + "\n";
		fs.writeSync(fd, header);
		let written = Buffer.byteLength(header);
		const targetOldBytes = 4.0 * 1024 * 1024;
		while (written < targetOldBytes) {
			fs.writeSync(fd, oldChunk);
			written += Buffer.byteLength(oldChunk);
		}
		// Add 1 MiB of padding (> 512 KiB) before RECENT_MARKER_FOUND
		const padLine = JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `BOUNDARY_PAD ${"y".repeat(4000)}` }] } }) + "\n";
		while (written < 5 * 1024 * 1024) {
			fs.writeSync(fd, padLine);
			written += Buffer.byteLength(padLine);
		}
		const recentLine = JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "RECENT_MARKER_FOUND" }] } }) + "\n";
		fs.writeSync(fd, recentLine);
	} finally {
		fs.closeSync(fd);
	}
	assert.ok(fs.statSync(bigFile).size > 5 * 1024 * 1024);

	const tail = readSessionTail(bigFile);
	assert.equal(tail.status, "ok");
	if (tail.status === "ok") {
		assert.equal(tail.truncated, true);
		assert.ok(Buffer.byteLength(tail.text, "utf8") <= MAX_TAIL_BYTES);
	}
	const loaded = loadSessionViewLines(bigFile);
	assert.equal(loaded.status, "ok");
	const joined = loaded.lines.join("\n");
	assert.ok(joined.includes("RECENT_MARKER_FOUND"));
	assert.equal(joined.includes("OLD_MARKER"), false);
});

test("Req 4 Scenario: 깨진 줄 + 2,000줄 상한 + 읽기 오류 폴백", () => {
	const mixed = [
		JSON.stringify({ type: "session", version: 3, id: "bad", cwd: tmpRoot }),
		"{this is not valid json",
		"plain garbage line",
		JSON.stringify({ type: "message", message: { role: "user", content: "FIRST_VALID_USER" } }),
		'{"type":"message","message":',
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "SECOND_VALID_ASSISTANT" }] } }),
	].join("\n");
	const parsed = transcriptToLines(mixed);
	assert.ok(parsed.some((l) => l.includes("FIRST_VALID_USER")));
	assert.ok(parsed.some((l) => l.includes("SECOND_VALID_ASSISTANT")));

	// 2,000 line cap with leading `… 이전 N줄 생략`
	const manyLines = Array.from({ length: 2100 }, (_, i) =>
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `line-${i + 1}` }] } }),
	).join("\n");
	const capped = transcriptToLines(manyLines);
	assert.equal(capped.length, MAX_VIEW_LINES);
	assert.match(capped[0], /^… 이전 \d+줄 생략$/);
	assert.ok(capped.at(-1).includes("line-2100"));

	// Read error fallback (directory passed as file)
	const dirRes = loadSessionViewLines(tmpRoot);
	assert.equal(dirRes.status, "error");
	assert.deepEqual(dirRes.lines, [MSG_READ_ERROR]);
});

// ================================================================== Live Session Defect Regressions

test("Defect 1 regression: widget shows 'retrying' only between attempts and switches to '<N> tools · retried 1' + fallback model once running", async () => {
	resetGlobals();
	const retryAgentDir = path.join(tmpRoot, "agent-retry");
	fs.mkdirSync(retryAgentDir, { recursive: true });
	fs.writeFileSync(
		path.join(retryAgentDir, "xiegent-task.json"),
		JSON.stringify({
			agents: {
				explore: { model: "primary-prov/primary-model", fallback: ["fb-prov/fb-model"], thinking: "low" },
			},
			retries: 1,
			parallelGuard: false,
			splitGuard: false,
		}),
	);

	const clock = createFakeClock();
	let attempt = 0;
	let rec2;
	const { spawnFn } = createFakeSpawn(({ rec }) => {
		attempt++;
		if (attempt === 1) {
			rec.emitLine({
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "" }],
					stopReason: "error",
					errorMessage: "transient failure",
					provider: "primary-prov",
					model: "primary-model",
					usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
				},
			});
			rec.exitNow(1);
		} else {
			rec2 = rec;
		}
	});
	const inst = await createInstance({
		agentDir: retryAgentDir,
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});
	try {
		await inst.tools.task.execute("c1", { description: "retry-vis", prompt: "scan", subagent_type: "explore" }, undefined, undefined, inst.ctx);
		await clock.advance(20);
		await flushMicrotasks();

		// Between attempts (retry backoff 1500ms): status is queued, failures is 1 -> widget shows failed 1 · retrying and fallback model
		const betweenLines = renderWidgetLines(inst, 240);
		const betweenRow = betweenLines.find((l) => l.includes("t1")) ?? "";
		assert.ok(betweenRow.includes("failed 1") && betweenRow.includes("retrying"), `between attempts must show 'failed 1' and 'retrying': ${betweenRow}`);
		assert.ok(betweenRow.includes("fb-prov/fb-model"), `between attempts must show fallback model: ${betweenRow}`);

		// Wait for 1500ms retry backoff so attempt 2 starts running, then emit 2 tool calls on fallback model
		await new Promise((r) => setTimeout(r, 1650));
		await clock.advance(50);
		await flushMicrotasks();
		assert.ok(rec2, "second attempt must have spawned");

		rec2.emitLine({ type: "turn_start" });
		rec2.emitToolCall("read", { path: "a.ts" }, { provider: "fb-prov", model: "fb-model" });
		rec2.emitToolCall("grep", { pattern: "x" }, { provider: "fb-prov", model: "fb-model" });
		await clock.advance(100);

		const runningLines = renderWidgetLines(inst, 240);
		const runningRow = runningLines.find((l) => l.includes("t1")) ?? "";
		assert.ok(runningRow.includes("2 tools"), `running attempt must show tool count: ${runningRow}`);
		assert.ok(runningRow.includes("retried 1"), `running attempt must show 'retried 1': ${runningRow}`);
		assert.equal(runningRow.includes("retrying"), false, `running attempt must not show 'retrying': ${runningRow}`);
		assert.ok(runningRow.includes("fb-prov/fb-model"), `running attempt must show fallback model: ${runningRow}`);
		assert.equal(runningRow.includes("primary-prov/primary-model"), false, `running attempt must not show primary model: ${runningRow}`);

		rec2.emitTextAndSettle("Done: ok", undefined, { provider: "fb-prov", model: "fb-model" });
		await clock.advance(1000);
	} finally {
		await inst.fire("session_shutdown", { reason: "exit" });
		process.env.PI_CODING_AGENT_DIR = agentDir;
	}
});

test("Defect 2(a) regression: /reload after completed auto-review PASS loop does not re-notify hidden reviewer", async () => {
	resetGlobals();
	const clock = createFakeClock();
	let implRec;
	let revRec;
	const { spawnFn } = createFakeSpawn(({ message, rec }) => {
		if (message.includes("[Effective Requirement Contract]")) revRec = rec;
		else implRec = rec;
	});
	const sharedSessionRoot = path.join(tmpRoot, "sessions-defect2");
	const sharedDeps = {
		sessionRoot: sharedSessionRoot,
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		spawnFn,
	};
	const inst1 = await createInstance({ sessionRoot: sharedSessionRoot, deps: sharedDeps });

	await inst1.tools.task.execute("c1", { description: "reload-rev", prompt: "build", subagent_type: "backend" }, undefined, undefined, inst1.ctx);
	await clock.advance(10);
	implRec.emitTextAndSettle("Done: impl\nVerified: ok\nOpen: none");
	await clock.advance(10);
	assert.ok(revRec, "reviewer must spawn");
	revRec.emitTextAndSettle("PASS\nVerified src/a.ts:1");
	await clock.advance(1000);

	assert.equal(inst1.sent.length, 1, "inst1 must deliver exactly one combined auto-review notification");
	assert.match(inst1.sent[0].content, /auto_review="pass"/);

	// Reload: shutdown(reload) -> create inst2 with startReason="reload"
	await inst1.fire("session_shutdown", { reason: "reload" });
	const inst2 = await createInstance({ startReason: "reload", sessionRoot: sharedSessionRoot, deps: sharedDeps });
	// Prove adopt("reload") actually handed over inst1's tasks to inst2
	const adoptedOut = await inst2.tools.task_output.execute("out-reload", { task_id: "t1" });
	assert.match(adoptedOut.content[0].text, /t1 agent:backend "reload-rev"/, "inst2 must adopt t1 on reload");
	await clock.advance(2000);

	assert.equal(inst2.sent.length, 0, "inst2 must NOT re-notify about completed hidden reviewer after /reload");
	await inst2.fire("session_shutdown", { reason: "exit" });
});

test("Defect 3 regression: hidden reviewer report_lead delivers once under implId and never under revId at loop end or /reload", async () => {
	resetGlobals();
	const clock = createFakeClock();
	let implRec;
	let revRec;
	let revMailbox;
	const { spawnFn } = createFakeSpawn(({ message, rec, env }) => {
		if (message.includes("[Effective Requirement Contract]")) {
			revRec = rec;
			revMailbox = env.PI_TASK_MAILBOX;
		} else {
			implRec = rec;
		}
	});
	const sharedSessionRoot = path.join(tmpRoot, "sessions-defect3");
	const sharedDeps = {
		sessionRoot: sharedSessionRoot,
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		spawnFn,
	};
	const inst1 = await createInstance({ sessionRoot: sharedSessionRoot, deps: sharedDeps });

	const res = await inst1.tools.task.execute("c1", { description: "rep-once", prompt: "build", subagent_type: "backend" }, undefined, undefined, inst1.ctx);
	const implId = res.details.background[0];
	await clock.advance(10);
	implRec.emitTextAndSettle("Done: impl\nVerified: ok\nOpen: none");
	await clock.advance(10);
	assert.ok(revRec && revMailbox, "reviewer must spawn with mailbox");

	// Reviewer posts one report_lead while review is active
	postReport(revMailbox, "UNIQUE_REVIEWER_PROGRESS_REPORT");
	// Wait for 1s mailbox poll + 500ms registry flush
	await new Promise((r) => setTimeout(r, 1200));
	await clock.advance(600);

	const allBeforeEnd = inst1.sent.map((m) => m.content).join("\n");
	assert.ok(allBeforeEnd.includes(`<task-report task_id="${implId}" target="agent:reviewer">`), `report must arrive under implementer id ${implId}: ${allBeforeEnd}`);
	assert.ok(allBeforeEnd.includes("UNIQUE_REVIEWER_PROGRESS_REPORT"));

	// Now reviewer finishes PASS -> loop finalizes and closes reviewer process (triggering rmTmpDir -> onBeforeCleanup)
	revRec.emitTextAndSettle("PASS\nVerified src/a.ts:1");
	await clock.advance(1000);
	// Let reviewer process close & rmTmpDir/onBeforeCleanup run, then flush any pending batch timer
	await new Promise((r) => setTimeout(r, 200));
	await clock.advance(1000);

	const allSent = inst1.sent.map((m) => m.content).join("\n");
	const matches = allSent.match(/UNIQUE_REVIEWER_PROGRESS_REPORT/g) ?? [];
	assert.equal(matches.length, 1, `reviewer report must be delivered exactly once, got ${matches.length}:\n${allSent}`);
	assert.equal(allSent.includes('task_id="t2"'), false, `no message may ever carry hidden reviewer task_id t2:\n${allSent}`);

	// Also verify /reload after completion really adopts tasks and produces zero duplicate messages
	await inst1.fire("session_shutdown", { reason: "reload" });
	const inst2 = await createInstance({ startReason: "reload", sessionRoot: sharedSessionRoot, deps: sharedDeps });
	const adoptedOut = await inst2.tools.task_output.execute("out-reload-3", { task_id: implId });
	assert.match(adoptedOut.content[0].text, /t1 agent:backend "rep-once"/, "inst2 must adopt t1 on reload");
	await clock.advance(2000);
	assert.equal(inst2.sent.length, 0, "no messages delivered after /reload");

	await inst2.fire("session_shutdown", { reason: "exit" });
});

// ================================================================== Issue #163: waiting reviewer stays visible

test("Issue #163: loop active 동안 리뷰어 행이 waiting r1/1로 남고 (위젯+네비게이터), finalizing에도 남으며, done 후 8초 뒤 사라진다", async () => {
	resetGlobals();
	const clock = createFakeClock();
	let implRec;
	let revRec;
	const { spawnFn } = createFakeSpawn(({ message, rec }) => {
		if (message.includes("[Effective Requirement Contract]")) revRec = rec;
		else implRec = rec;
	});
	const inst = await createInstance({
		deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn },
	});
	try {
		const res = await inst.tools.task.execute("c1", { description: "waiting-rev", prompt: "implement y", subagent_type: "backend" }, undefined, undefined, inst.ctx);
		const t1 = res.details.background[0];
		await clock.advance(10);
		implRec.emitTextAndSettle("Done: y\nVerified: ok\nOpen: none", undefined, { provider: "impl-prov", model: "impl-model" });
		await clock.advance(10);
		assert.ok(revRec, "reviewer must spawn");

		// Reviewer actively running: rendered as today (spinner/tools, no waiting)
		revRec.emitLine({ type: "turn_start" });
		revRec.emitToolCall("read", { path: "a.ts" }, { provider: "rev-prov", model: "rev-model" });
		await clock.advance(10);
		const runningRow = renderWidgetLines(inst, 240).find((l) => l.includes("t2")) ?? "";
		// 2026-12-07 사용자 결정: 리뷰 1라운드 (표기 r1/1)
		assert.ok(runningRow.includes("r1/1") && runningRow.includes("1 tools"), `running reviewer row as today: ${runningRow}`);
		assert.equal(runningRow.includes("waiting"), false, `running reviewer row must not say waiting: ${runningRow}`);

		// 2026-12-07 사용자 결정: 리뷰 1라운드. 리뷰어 FAIL은 바로 escalated로 끝나 fixing 라운드가 없다.
		// 리뷰어가 쉬는 동안 loop가 살아 있는 장면은 리드 개입(task_send)으로 구현자가 다시 도는 때다.
		const loop = getAutoReviewState().loops.get(t1);
		assert.ok(loop, "loop record must exist");
		await inst.tools.task_send.execute("send", { task_id: t1, message: "also support Y" });
		await clock.advance(1000);
		assert.equal(loop.phase, "fixing", `loop must be alive (fixing) after intervention, got ${loop.phase}`);
		assert.equal(loop.round, 1, `loop round stays 1, got ${loop.round}`);

		// 9 s after the reviewer turn ended (past RECENT_MS): row stays as waiting r1/1 (2026-12-07 사용자 결정: 리뷰 1라운드), navigator still lists it
		await clock.advance(9000);
		const waitingRow = renderWidgetLines(inst, 240).find((l) => l.includes("t2")) ?? "";
		assert.ok(waitingRow, "reviewer row must stay visible while the loop is fixing");
		assert.ok(waitingRow.includes("waiting r1/1"), `waiting row must show 'waiting r1/1': ${waitingRow}`);
		assert.ok(waitingRow.includes("○"), `waiting row must use the muted idle icon: ${waitingRow}`);
		assert.equal(waitingRow.includes("done"), false, `waiting row must not say done: ${waitingRow}`);

		assert.deepEqual(inst.sendTerminalInput("\x1b[B"), { consume: true });
		await flushMicrotasks();
		const listEntry = inst.customCalls.at(-1);
		assert.ok(listEntry, "agent navigator list must open");
		const navRendered = listEntry.comp.render(200).join("\n");
		assert.ok(navRendered.includes("t2") && navRendered.includes("reviewer"), `navigator must list the waiting reviewer: ${navRendered}`);
		const navRevRow = navRendered.split("\n").find((l) => l.includes("t2")) ?? "";
		assert.ok(navRevRow.includes("waiting r1/1"), `navigator reviewer row must show 'waiting r1/1': ${navRevRow}`);
		assert.equal(navRevRow.includes("done"), false, `navigator reviewer row must not say done: ${navRevRow}`);
		listEntry.comp.handleInput("\x1b");
		await listEntry.donePromise;

		// finalizing: still visible 9 s later
		// 2026-12-07 사용자 결정: 리뷰 1라운드 (표기 waiting r1/1)
		setLoopPhase(loop, "finalizing", clock.now());
		await clock.advance(9000);
		const finalizingRow = renderWidgetLines(inst, 240).find((l) => l.includes("t2")) ?? "";
		assert.ok(finalizingRow.includes("waiting r1/1"), `reviewer row must stay during finalizing: ${finalizingRow}`);

		// done at T: shown at T+1000 (8 s runs from loop end, later than reviewer end), gone at T+9000
		setLoopPhase(loop, "done", clock.now());
		await clock.advance(1000);
		const doneRow = renderWidgetLines(inst, 240).find((l) => l.includes("t2")) ?? "";
		// 2026-12-07 사용자 결정: 리뷰 1라운드. 리드 개입으로 리뷰어 세션이 취소되므로 끝 행은 done이 아니라 cancelled다.
		assert.ok(doneRow.includes("⊘") && doneRow.includes("cancelled"), `reviewer row shown as cancelled just after loop end: ${doneRow}`);
		await clock.advance(8000);
		assert.equal(renderWidgetLines(inst, 240).some((l) => l.includes("t2")), false, "reviewer row must vanish 8 s after the loop ended");
	} finally {
		await inst.fire("session_shutdown", { reason: "exit" });
	}
});

test("stale loop regression: 이전 세션의 끝난 자동 리뷰 기록(t1→리뷰어 t2)이 남아도 새 세션의 같은 번호 작업을 ↳ reviewer 행으로 그리지 않는다", async () => {
	resetGlobals();
	const clock = createFakeClock();
	let implRec;
	let revRec;
	const { spawnFn } = createFakeSpawn(({ message, rec }) => {
		if (message.includes("[Effective Requirement Contract]")) revRec = rec;
		else implRec = rec;
	});
	const deps = { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, spawnFn };
	const inst1 = await createInstance({ deps });
	await inst1.tools.task.execute("c1", { description: "old-impl", prompt: "build", subagent_type: "backend" }, undefined, undefined, inst1.ctx);
	await clock.advance(10);
	implRec.emitTextAndSettle("Done: impl\nVerified: ok\nOpen: none");
	await clock.advance(10);
	assert.ok(revRec, "reviewer must spawn");
	revRec.emitTextAndSettle("PASS\nVerified src/a.ts:1");
	await clock.advance(1000);
	assert.equal(getAutoReviewState().loops.get("t1")?.revId, "t2", "precondition: the finished loop record t1 -> t2 exists");

	// A non-reload session change: the old instance retires and a new one starts numbering from t1 again.
	await inst1.fire("session_shutdown", { reason: "new" });
	await clock.advance(60_000);
	const { spawnFn: spawn2 } = createFakeSpawn(() => {});
	const inst2 = await createInstance({ deps: { ...deps, spawnFn: spawn2 } });
	try {
		const res = await inst2.tools.task.execute(
			"c2",
			{
				tasks: [
					{ description: "explore-a", prompt: "look a", subagent_type: "explore" },
					{ description: "explore-b", prompt: "look b", subagent_type: "explore" },
				],
			},
			undefined,
			undefined,
			inst2.ctx,
		);
		assert.deepEqual(res.details.background, ["t1", "t2"], "the new session reuses t1 and t2");
		await clock.advance(1000);
		const lines = renderWidgetLines(inst2, 240);
		assert.equal(lines.filter((l) => l.includes("explore-")).length, 2, `both explore rows are plain rows: ${JSON.stringify(lines)}`);
		assert.equal(lines.some((l) => l.trimStart().startsWith("↳")), false, `no reviewer row for unrelated tasks: ${JSON.stringify(lines)}`);
		assert.equal(getAutoReviewState().loops.has("t1"), false, "the stale loop record is dropped at session start");
	} finally {
		await inst2.fire("session_shutdown", { reason: "exit" });
	}
});
