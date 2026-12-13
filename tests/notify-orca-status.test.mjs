// 2026-12-07 사용자 요청: ask_user가 답을 기다리면 Orca에 알림이 가서 바로 확인할 수 있게 한다.
// 잡는 것: 실제 확장 factory(notifyExtension)가 Orca 패널 안에서 ask_user tool_call·herdr:blocked에 OSC 7501
// `state=blocked:kind=question`을 한 번 쓰고, 답이 오면(herdr:blocked false, tool_result, tool_execution_end) 한 번
// 되돌리며(pi-bolt면 working, 아니면 clear), 턴이 끝날 때 남은 대기를 정리하는지. Orca 파서(protocol.js)가 보고를
// 버리는 조건(msg의 제어 문자, 2048바이트 초과)도 본다.
// 놓치는 것: Orca가 실제로 데스크톱 알림을 띄우는지(실경로 확인 몫).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { notifyExtension } from "../extensions/xiegent-ux/notify/index.ts";
import { encodeProgramStatus, PROGRAM_STATUS_MAX_MSG_BYTES } from "../extensions/xiegent-ux/notify/notify.ts";

const stubFs = {
	readFileSync: () => "",
	writeFileSync: () => {},
	mkdirSync: () => {},
	existsSync: () => false,
	lstatSync: () => {
		throw new Error("none");
	},
	renameSync: () => {},
	unlinkSync: () => {},
};

function fakePi(withEvents) {
	const handlers = new Map();
	const listeners = new Map();
	const pi = {
		on: (name, fn) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
		registerTool: () => {},
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		...(withEvents ? { events: { on: (name, fn) => listeners.set(name, [...(listeners.get(name) ?? []), fn]), emit: () => {} } } : {}),
	};
	return {
		pi,
		fire: (name, event, ctx) => (handlers.get(name) ?? []).map((fn) => fn(event, ctx)),
		emit: (name, data) => (listeners.get(name) ?? []).forEach((fn) => fn(data)),
	};
}

function wire({ env = { ORCA_PANE_KEY: "pane-1" }, builtin = false, withEvents = true, orcaInstalled = () => true, platform = "darwin" } = {}) {
	const statuses = [];
	const toasts = [];
	const f = fakePi(withEvents);
	notifyExtension({
		env,
		platform,
		exec: (file, args) => toasts.push([file, args]),
		write: () => {},
		writeStatus: (text) => statuses.push(text),
		builtinProgramStatus: builtin,
		fs: stubFs,
		...(orcaInstalled === null ? {} : { orcaInstalled }),
	})(f.pi);
	return { ...f, statuses, toasts };
}

const PREFIX = "\x1b]7501;";
function parse(seq) {
	assert.ok(seq.startsWith(PREFIX) && seq.endsWith("\x1b\\"), `OSC 7501 sequence: ${JSON.stringify(seq)}`);
	const pairs = seq.slice(PREFIX.length, -2).split(":");
	return Object.fromEntries(pairs.map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]));
}
const decode = (b64) => Buffer.from(b64, "base64").toString("utf8");
const ask = (id, question) => ({ toolName: "ask_user", toolCallId: id, input: { question } });

test("inside Orca, ask_user marks the pane blocked with the question once and clears it once the answer comes (pi without its own status)", () => {
	const t = wire();
	t.fire("tool_call", ask("c1", "승인할까요?"));
	assert.equal(t.statuses.length, 1);
	const blocked = parse(t.statuses[0]);
	assert.deepEqual({ state: blocked.state, app: blocked.app, kind: blocked.kind }, { state: "blocked", app: "pi", kind: "question" });
	assert.equal(decode(blocked.msg), "승인할까요?");
	// pi-ask-user also emits herdr:blocked while its dialog is open: no second blocked report.
	t.emit("herdr:blocked", { active: true, label: "Waiting for user response" });
	assert.equal(t.statuses.length, 1);
	t.emit("herdr:blocked", { active: false });
	assert.equal(t.statuses.length, 2);
	assert.deepEqual(parse(t.statuses[1]), { state: "clear", app: "pi" });
	// The tool result after that writes nothing more.
	t.fire("tool_result", { toolCallId: "c1" });
	t.fire("tool_execution_end", { toolCallId: "c1" });
	assert.equal(t.statuses.length, 2);
	// The desktop toast still goes out, once.
	assert.equal(t.toasts.length, 1);
});

test("pi-bolt (reports its own status): the answer restores working, and a turn that ends while still waiting leaves pi-bolt's own done alone", () => {
	const t = wire({ builtin: true });
	t.fire("tool_call", ask("c1", "q1"));
	t.fire("tool_result", { toolCallId: "c1" });
	assert.deepEqual(t.statuses.map((s) => parse(s).state), ["blocked", "working"]);
	t.fire("tool_call", ask("c2", "q2"));
	t.fire("agent_settled", {}, undefined);
	assert.deepEqual(t.statuses.map((s) => parse(s).state), ["blocked", "working", "blocked"], "no working written over pi-bolt's done");
	// The next question blocks again: the settle reset the state.
	t.fire("tool_call", ask("c3", "q3"));
	assert.equal(parse(t.statuses.at(-1)).state, "blocked");
	assert.equal(t.statuses.length, 4);
});

test("pi without its own status: a turn that ends while still waiting clears the pane", () => {
	const t = wire();
	t.fire("tool_call", ask("c1", "q"));
	t.fire("agent_settled", {}, undefined);
	assert.deepEqual(t.statuses.map((s) => parse(s).state), ["blocked", "clear"]);
});

test("outside Orca no status is written (the toast still goes), and a child agent writes nothing", () => {
	const outside = wire({ env: {} });
	outside.fire("tool_call", ask("c1", "q"));
	outside.emit("herdr:blocked", { active: true, label: "x" });
	assert.equal(outside.statuses.length, 0);
	assert.equal(outside.toasts.length, 1);

	const child = wire({ env: { ORCA_PANE_KEY: "pane-1", PI_TASK_DEPTH: "1" } });
	child.fire("tool_call", ask("c1", "q"));
	child.emit("herdr:blocked", { active: true, label: "x" });
	assert.equal(child.statuses.length, 0);
	assert.equal(child.toasts.length, 0);

	const handle = wire({ env: { ORCA_TERMINAL_HANDLE: "term_abc" } });
	handle.fire("tool_call", ask("c1", "q"));
	assert.equal(handle.statuses.length, 1, "an Orca terminal handle alone also counts as inside Orca");
});

test("inside Orca without orca installed writes no OSC 7501 status (toast still goes); real bin on PATH enables it", (t) => {
	const blank = wire({ env: { ORCA_PANE_KEY: "   ", ORCA_TERMINAL_HANDLE: "\t" } });
	blank.fire("tool_call", ask("c1", "q"));
	assert.equal(blank.statuses.length, 0);

	const noBinSeam = wire({ env: { ORCA_PANE_KEY: "pane-1" }, orcaInstalled: () => false });
	noBinSeam.fire("tool_call", ask("c1", "q"));
	noBinSeam.emit("herdr:blocked", { active: true, label: "x" });
	assert.equal(noBinSeam.statuses.length, 0);
	assert.equal(noBinSeam.toasts.length, 1);

	const emptyPath = wire({ env: { ORCA_PANE_KEY: "pane-1", PATH: "" }, orcaInstalled: null, platform: process.platform });
	emptyPath.fire("tool_call", ask("c1", "q"));
	assert.equal(emptyPath.statuses.length, 0);

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xg-notify-orca-bin-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const bin = path.join(dir, process.platform === "win32" ? "orca.exe" : "orca");
	fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n");
	if (process.platform !== "win32") fs.chmodSync(bin, 0o755);
	const withBin = wire({
		env: { ORCA_PANE_KEY: "pane-1", PATH: dir, PATHEXT: ".EXE;.CMD" },
		orcaInstalled: null,
		platform: process.platform,
	});
	withBin.fire("tool_call", ask("c1", "q"));
	assert.equal(withBin.statuses.length, 1);
	assert.equal(parse(withBin.statuses[0]).state, "blocked");
});

test("another extension's herdr:blocked alone blocks with its label and unblocks; a tool result of another call does not unblock", () => {
	const t = wire();
	t.emit("herdr:blocked", { active: true, label: "Waiting for user response" });
	assert.equal(decode(parse(t.statuses[0]).msg), "Waiting for user response");
	t.fire("tool_result", { toolCallId: "other" });
	assert.equal(t.statuses.length, 1);
	t.emit("herdr:blocked", { active: false });
	assert.equal(parse(t.statuses[1]).state, "clear");
});

test("a pi without an event bus still blocks on tool_call and unblocks on tool_execution_end", () => {
	const t = wire({ withEvents: false });
	t.fire("tool_call", ask("c1", "q"));
	t.fire("tool_execution_end", { toolCallId: "c1" });
	assert.deepEqual(t.statuses.map((s) => parse(s).state), ["blocked", "clear"]);
});

test("the msg Orca decodes is one line without control characters and at most 2048 bytes; working and clear carry no kind or msg", () => {
	const long = encodeProgramStatus("blocked", { kind: "question", message: `a\nb\tc\u0085d\u007f${"가".repeat(2000)}` });
	const text = decode(parse(long).msg);
	assert.ok(text.startsWith("a b c d "), JSON.stringify(text.slice(0, 12)));
	assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(text), false);
	assert.ok(Buffer.byteLength(text, "utf8") <= PROGRAM_STATUS_MAX_MSG_BYTES);
	assert.equal(text.includes("\ufffd"), false, "cut on a character boundary");
	assert.deepEqual(parse(encodeProgramStatus("blocked", { kind: "question", message: " \n " })), { state: "blocked", app: "pi", kind: "question" });
	assert.deepEqual(parse(encodeProgramStatus("working", { kind: "question", message: "x" })), { state: "working", app: "pi" });
	assert.deepEqual(parse(encodeProgramStatus("clear")), { state: "clear", app: "pi" });
});
