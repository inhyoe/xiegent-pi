// A1 자동 다시 로드 (extensions/xiegent-ux/auto-reload/index.ts).
// 리드 세션이 답을 마치고 쉴 때(agent_settled) 로드 이후 xiegent 코드나 ~/.pi/agent 설정이 바뀌었으면
// 스스로 /xiegent-reload를 불러 다시 로드하고, 다시 로드된 사본이 알림 1번을 띄운다.
//
// (a) 순수 함수 시험은 감시 경로·시계·stat을 인자로 넣은 createAutoReload를 fake pi로 돌린다.
// (b) 실제 진입점 시험은 실제 pi 세션(scenario-session.mjs)에 임시 폴더를 감시하는 판을 올려, 답을
//     마치고 감시 파일(settings.json 내용)을 바꾼 뒤 다시 답하게 해 session_start{reason:"reload"}와 알림 1번을 본다.
// (c) 모듈 사본 두 개(?copy=)로 자동 표식이 옛 사본 → 새 사본으로 넘어가는지 본다.
//
// 되돌림 확인: agent_settled에서 감지 결과를 무시하면(auto-reload/index.ts의 `if (fingerprint === state.fingerprint) return;`
// 를 `return;`으로 바꾸면) S3·S3b·S4·S5·E1·E2가 실패한다. 표식을 모듈 변수로 두면 S10이 실패한다.
// 다른 하위의 요청 처리를 되돌리면(`const forced = state.forced === true;`을 `false`로 두면) S12·S13·S15·S16이
// 행동상 실패한다(지문이 그대로여도 다시 로드해야 한다).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SettingsManager } from "@earendil-works/pi-coding-agent";

import { WAKE_STATE_KEY, registerWakeSource } from "../extensions/shared/wake-state.ts";
import continueFactory from "../extensions/xiegent-review/continue/index.ts";
import { WATCHED_AGENT_FILES, createAutoReload, currentFingerprint, getAutoReloadState, requestAutoReload } from "../extensions/xiegent-ux/auto-reload/index.ts";
import { createScenario } from "./helpers/scenario-session.mjs";
import { tmpDir } from "./tmp.mjs";

const STATE_SYMBOL = Symbol.for("xiegent.auto-reload.v1");
const NOTICE = "[xiegent] 바뀐 코드·설정을 적용하려고 자동으로 다시 로드했습니다. 끄기: XIEGENT_AUTO_RELOAD=off";

/** Records registrations; enough for this sub. */
function fakePi() {
	const commands = new Map();
	const handlers = new Map();
	const sent = [];
	const api = {
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerTool: () => {},
		registerCommand: (name, options) => void commands.set(name, options),
		registerProvider: () => {},
		registerMessageRenderer: () => {},
		registerFlag: () => {},
		registerShortcut: () => {},
		sendMessage: async () => {},
		sendUserMessage: (text, options) => void sent.push({ text, options }),
	};
	return {
		api,
		commands,
		handlers,
		sent,
		fire: async (event, payload, ctx) => {
			for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
		},
	};
}

function ctxOf(overrides = {}) {
	const ui = { getEditorText: () => "", notify: () => {}, ...(overrides.ui ?? {}) };
	return { ...overrides, hasUI: overrides.hasUI ?? true, ui };
}

/** A watched tree: `<codeDir>/extensions/x/x.ts`, `<codeDir>/package.json`, `<agentDir>/settings.json`. */
function tree() {
	const codeDir = tmpDir("xg-auto-reload-code-");
	const agentDir = tmpDir("xg-auto-reload-agent-");
	fs.mkdirSync(path.join(codeDir, "extensions", "x"), { recursive: true });
	fs.writeFileSync(path.join(codeDir, "extensions", "x", "x.ts"), "// x\n");
	fs.writeFileSync(path.join(codeDir, "package.json"), "{}\n");
	fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
	return { codeDir, agentDir };
}

/** Pushes a file's mtime forward so the change is visible whatever the file system resolution is. */
function touchForward(file, seconds = 5) {
	const next = new Date(Date.now() + seconds * 1000);
	fs.utimesSync(file, next, next);
}

let settingsEdits = 0;
/** settings.json counts by content: write a new package list, then push the mtime forward as touchForward does. */
function changeSettings(file, seconds = 5) {
	fs.writeFileSync(file, `${JSON.stringify({ packages: [`npm:pi-example-${++settingsEdits}`] })}\n`);
	touchForward(file, seconds);
}

const newState = () => ({ fingerprint: null, reloads: [], pendingAt: null, forced: false, registered: false });
/** Runs with a fresh shared slot (the request API always talks to globalThis), then restores the old one. */
async function withShared(run) {
	const original = globalThis[STATE_SYMBOL];
	delete globalThis[STATE_SYMBOL];
	try {
		return await run(getAutoReloadState());
	} finally {
		if (original === undefined) delete globalThis[STATE_SYMBOL];
		else globalThis[STATE_SYMBOL] = original;
	}
}
/** The extension reads its switches from the environment; this worker's own PI_TASK_DEPTH must not leak in. */
const env = () => {
	const copy = { ...process.env };
	delete copy.PI_TASK_DEPTH;
	delete copy.XIEGENT_AUTO_RELOAD;
	return copy;
};

/** A clock the test moves by hand. */
function clock(start = 1_000_000) {
	let now = start;
	return { now: () => now, advance: (ms) => void (now += ms) };
}

// ---------------------------------------------------------------- (a) pure

test("#132: a confirmed automatic reload uses the session's English notice", async () => {
	const { codeDir, agentDir } = tree();
	fs.writeFileSync(path.join(agentDir, "xiegent-ui.json"), JSON.stringify({ version: 1, language: "en" }));
	const pi = fakePi();
	const t = clock();
	const state = { ...newState(), pendingAt: t.now() };
	const notices = [];
	createAutoReload({ codeDir, agentDir, now: t.now, state, env: env() })(pi.api);
	const ctx = ctxOf({ ui: { notify: note => notices.push(note) } });
	await pi.fire("session_start", { reason: "reload" }, ctx);
	await pi.fire("session_start", { reason: "reload" }, ctx);
	assert.equal(notices.length, 1);
	assert.match(notices[0], /Automatically reloaded.*XIEGENT_AUTO_RELOAD=off/);
	assert.equal(state.pendingAt, null);
});

test("S1 기준과 같으면 아무것도 보내지 않는다 (sendUserMessage 0회)", async () => {
	const { codeDir, agentDir } = tree();
	const pi = fakePi();
	const t = clock();
	createAutoReload({ codeDir, agentDir, now: t.now, state: newState(), env: env() })(pi.api);
	await pi.fire("session_start", { reason: "startup" }, ctxOf());
	await pi.fire("agent_settled", {}, ctxOf());
	assert.deepEqual(pi.sent, []);
});

test("S2 바뀐 것이 없으면 입력창 검사도 하지 않고 0회다 (기준만 잡는다)", async () => {
	const { codeDir, agentDir } = tree();
	const pi = fakePi();
	const t = clock();
	let editorReads = 0;
	const ctx = ctxOf({ ui: { getEditorText: () => (editorReads++, "") } });
	createAutoReload({ codeDir, agentDir, now: t.now, state: newState(), env: env() })(pi.api);
	await pi.fire("session_start", { reason: "startup" }, ctx);
	await pi.fire("agent_settled", {}, ctx);
	assert.equal(pi.sent.length, 0);
	assert.equal(editorReads, 0);
});

test("S3 감시 파일이 바뀌면(settings.json은 내용) /xiegent-reload를 expandPromptTemplates와 함께 1회 보낸다", async () => {
	const { codeDir, agentDir } = tree();
	const pi = fakePi();
	const t = clock();
	createAutoReload({ codeDir, agentDir, now: t.now, state: newState(), env: env() })(pi.api);
	await pi.fire("session_start", { reason: "startup" }, ctxOf());
	assert.ok(pi.commands.has("xiegent-reload"), "the command the message dispatches to is registered");
	changeSettings(path.join(agentDir, "settings.json"));
	await pi.fire("agent_settled", {}, ctxOf());
	assert.deepEqual(pi.sent, [{ text: "/xiegent-reload", options: { expandPromptTemplates: true } }]);
});

test("S3b xiegent 코드(.ts, package.json)가 바뀌어도 다시 로드한다", async () => {
	const { codeDir, agentDir } = tree();
	const pi = fakePi();
	createAutoReload({ codeDir, agentDir, now: clock().now, state: newState(), env: env() })(pi.api);
	await pi.fire("session_start", { reason: "startup" }, ctxOf());
	touchForward(path.join(codeDir, "extensions", "x", "x.ts"));
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 1);
});

test("S4 입력창에 글이 있으면 이번엔 0회, 다음 settle에 비어 있으면 1회", async () => {
	const { codeDir, agentDir } = tree();
	const pi = fakePi();
	let typed = "  쓰던 글  ";
	createAutoReload({ codeDir, agentDir, now: clock().now, state: newState(), env: env() })(pi.api);
	await pi.fire("session_start", { reason: "startup" }, ctxOf({ ui: { getEditorText: () => typed } }));
	changeSettings(path.join(agentDir, "settings.json"));
	await pi.fire("agent_settled", {}, ctxOf({ ui: { getEditorText: () => typed } }));
	assert.equal(pi.sent.length, 0, "deferred while the editor has text");
	typed = "   ";
	await pi.fire("agent_settled", {}, ctxOf({ ui: { getEditorText: () => typed } }));
	assert.equal(pi.sent.length, 1, "the next settle retries");
});

test("S5 반복: 같은 프로세스에서 60초 안 두 번째는 0회, 10분에 3회를 넘지 않는다", async () => {
	const { codeDir, agentDir } = tree();
	const pi = fakePi();
	const t = clock();
	createAutoReload({ codeDir, agentDir, now: t.now, state: newState(), env: env() })(pi.api);
	await pi.fire("session_start", { reason: "startup" }, ctxOf());
	// mtime은 실제 시계가 만드는 값이라, 시험용 시계를 앞으로 당길 때마다 더 크게 잎으로 민다.
	let ahead = 0;
	const change = () => changeSettings(path.join(agentDir, "settings.json"), (ahead += 100));

	change();
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 1);

	// 60초 안의 두 번째: 0회
	t.advance(30_000);
	change();
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 1, "no reload inside the 60s gap");
	assert.equal(pi.commands.size, 1);

	// 60초를 넘기면 다시 1회
	t.advance(31_000);
	change();
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 2);

	// 10분 창 안에서 이미 2회: 한 번 더는 되고, 네 번째는 막힌다
	t.advance(61_000);
	change();
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 3);

	t.advance(61_000);
	change();
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 3, "3 per 10 minutes at most");

	// 창이 지나면 다시 된다
	t.advance(10 * 60_000);
	change();
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 4);
});

test("S6 unreadable, missing and nonfinite times keep the path but have no timestamp", () => {
	const codeDir = tmpDir("xg-auto-reload-missing-");
	const agentDir = tmpDir("xg-auto-reload-missing-agent-");
	const files = [path.join(codeDir, "package.json"), ...WATCHED_AGENT_FILES.map(name => path.join(agentDir, name))].sort();
	const missing = JSON.stringify(files.map(file => [file, null]));
	const probe = stat => currentFingerprint({ codeDir, agentDir, env: env(), stat });
	const raise = () => { throw new Error("EACCES"); };
	for (const stat of [undefined, () => undefined, raise, () => ({ mtimeMs: NaN, size: 1 }), () => ({ mtimeMs: Infinity, size: 1 })]) assert.equal(probe(stat), missing);
	assert.equal(probe(file => file.startsWith(agentDir) ? raise() : { mtimeMs: 5, size: 1 }),
		JSON.stringify(files.map(file => [file, file.startsWith(agentDir) ? null : 5])));
});

test("[#182] one probe per watched path; swapped times, rollback and same-time rename all change the fingerprint", () => {
	const { codeDir, agentDir } = tree();
	const times = new Map([["settings.json", 100], ["models.json", 200]]);
	const probes = [];
	const stat = file => {
		probes.push(file);
		return { mtimeMs: times.get(path.basename(file)) ?? 300, size: 1 };
	};
	const fingerprint = () => currentFingerprint({ codeDir, agentDir, stat });
	const original = fingerprint();
	assert.equal(new Set(probes).size, WATCHED_AGENT_FILES.length + 2);
	assert.equal(probes.length, new Set(probes).size);
	times.set("settings.json", 200).set("models.json", 100);
	assert.notEqual(fingerprint(), original);
	times.set("settings.json", 100).set("models.json", 199);
	assert.notEqual(fingerprint(), original, "rollback below another file's maximum");
	times.set("models.json", 200);
	assert.equal(fingerprint(), original);
	const dir = path.join(codeDir, "extensions", "x");
	fs.renameSync(path.join(dir, "x.ts"), path.join(dir, "renamed.ts"));
	assert.notEqual(fingerprint(), original);
});

test("[#182] reuse one snapshot per settle, not the editor decision or the next settle's disk state", async () => {
	const { codeDir, agentDir } = tree();
	const pi = fakePi();
	const state = newState();
	let probes = 0;
	let time = 1;
	const stat = () => (++probes, { mtimeMs: time, size: 1 });
	createAutoReload({ codeDir, agentDir, stat, state, env: env(), now: clock().now })(pi.api);
	await pi.fire("session_start", { reason: "startup" }, ctxOf());
	const perScan = probes;
	assert.ok(perScan > 0);
	assert.equal(state.sendIfDue(ctxOf()), false);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(probes, 2 * perScan);
	time++;
	assert.equal(state.sendIfDue(ctxOf({ ui: { getEditorText: () => "draft" } })), false);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(probes, 3 * perScan);
	assert.deepEqual(pi.sent, [RELOAD_MESSAGE]);
});

test("[#182] an earlier external check cannot hide a change after agent_end or resume", async () => {
	for (const event of ["agent_end", "session_start"]) {
		const pi = fakePi();
		const state = newState();
		let time = 1;
		createAutoReload({ ...tree(), state, env: env(), stat: () => ({ mtimeMs: time, size: 1 }), now: clock().now })(pi.api);
		await pi.fire("session_start", { reason: "startup" }, ctxOf());
		assert.equal(state.sendIfDue(ctxOf()), false);
		time++;
		await pi.fire(event, { reason: "resume" }, ctxOf());
		await pi.fire("agent_settled", {}, ctxOf());
		assert.deepEqual(pi.sent, [RELOAD_MESSAGE], event);
	}
});

test("S7 off 스위치·taskDepth 1이면 명령·핸들러를 등록하지 않고, hasUI false면 아무것도 보내지 않는다", async () => {
	const { codeDir, agentDir } = tree();
	for (const [name, options] of [
		["XIEGENT_AUTO_RELOAD=off", { env: { ...env(), XIEGENT_AUTO_RELOAD: "off" } }],
		["taskDepth 1", { env: { ...env(), PI_TASK_DEPTH: "1" } }],
	]) {
		const pi = fakePi();
		createAutoReload({ codeDir, agentDir, now: clock().now, state: newState(), ...options })(pi.api);
		// 등록 자체를 하지 않는다(xiegent-ux의 다른 리드 전용 하위와 같은 모양).
		assert.equal(pi.commands.size, 0, `${name}: no command`);
		assert.equal(pi.handlers.size, 0, `${name}: no handlers`);
	}

	const pi = fakePi();
	createAutoReload({ codeDir, agentDir, now: clock().now, state: newState(), env: env() })(pi.api);
	const ctx = ctxOf({ hasUI: false });
	await pi.fire("session_start", { reason: "startup" }, ctx);
	changeSettings(path.join(agentDir, "settings.json"));
	await pi.fire("agent_settled", {}, ctx);
	assert.equal(pi.sent.length, 0, "hasUI false");
});

test("S11 감시 설정 파일이 지워져도, 다른 파일이 더 최신이더라도 바뀐 것으로 본다", async () => {
	const { codeDir, agentDir } = tree();
	const models = path.join(agentDir, "models.json");
	fs.writeFileSync(models, "{}\n");
	touchForward(models, 60);
	const pi = fakePi();
	createAutoReload({ codeDir, agentDir, now: clock().now, state: newState(), env: env() })(pi.api);
	await pi.fire("session_start", { reason: "startup" }, ctxOf());

	// 가장 최신 파일(models.json)은 그대로 두고 덜 최신인 settings.json을 지운다.
	fs.rmSync(path.join(agentDir, "settings.json"));
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 1, "a deletion counts even when another watched file is newer");
});

test("S8 손상된 globalThis 칸(다른 판·이상한 값)은 제자리에서 고쳐 쓰고 던지지 않는다", async () => {
	const store = {};
	const original = globalThis[STATE_SYMBOL];
	try {
		for (const broken of [
			null,
			42,
			"x",
			[],
			{ fingerprint: 7, reloads: "nope", pendingAt: "soon", forced: "yes", registered: "sure" },
		]) {
			store[STATE_SYMBOL] = broken;
			const state = getAutoReloadState(store);
			assert.deepEqual(state, { fingerprint: null, reloads: [], pendingAt: null, forced: false, registered: false });
			assert.equal(store[STATE_SYMBOL], state, "written in place");
		}
		store[STATE_SYMBOL] = { ...newState(), baselineModule: "nope" };
		assert.equal("baselineModule" in getAutoReloadState(store), false, "broken baselineModule is dropped");
		// 자동 다시 로드도 손상된 칸에서 그냥 돈다.
		const { codeDir, agentDir } = tree();
		const pi = fakePi();
		const shared = getAutoReloadState(store);
		createAutoReload({ codeDir, agentDir, now: clock().now, state: shared, env: env() })(pi.api);
		await pi.fire("session_start", { reason: "startup" }, ctxOf());
		changeSettings(path.join(agentDir, "settings.json"));
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 1);
	} finally {
		globalThis[STATE_SYMBOL] = original;
	}
});

test("S31 pi's own settings.json writes (/model, thinking level, start-up records) do not reload; packages, compaction or any other key do", async () => {
	const write = async (agentDir, change) => {
		const settings = SettingsManager.create(tmpDir("xg-auto-reload-cwd-"), agentDir);
		change(settings);
		await settings.flush();
		touchForward(path.join(agentDir, "settings.json"));
	};
	const userChanges = {
		packages: settings => settings.setPackages(["npm:pi-example-a", "npm:pi-example-b"]),
		compaction: settings => settings.setCompactionEnabled(false),
		other: settings => settings.setTheme("light"),
	};
	for (const [name, userChange] of Object.entries(userChanges)) {
		const { codeDir, agentDir } = tree();
		fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify({ packages: ["npm:pi-example-a"], defaultModel: "m0" })}\n`);
		const pi = fakePi();
		const t = clock();
		createAutoReload({ codeDir, agentDir, now: t.now, state: newState(), env: env() })(pi.api);
		await pi.fire("session_start", { reason: "startup" }, ctxOf());
		await write(agentDir, settings => {
			settings.setDefaultModelAndProvider("anthropic", "m1");
			settings.setDefaultThinkingLevel("high");
			settings.setLastChangelogVersion("9.9.9");
			settings.setExtensionChangelogVersion("npm:pi-example-a", "1.0.0");
			settings.getOrCreateDeviceId();
		});
		await pi.fire("agent_settled", {}, ctxOf());
		assert.deepEqual(pi.sent, [], `${name}: pi's own writes`);
		await write(agentDir, userChange);
		await pi.fire("agent_settled", {}, ctxOf());
		assert.deepEqual(pi.sent, [RELOAD_MESSAGE], name);
	}
});

test("S32 settings.json key order and formatting do not count, and a half-written file counts as unchanged until it can be read", async () => {
	const { codeDir, agentDir } = tree();
	const file = path.join(agentDir, "settings.json");
	fs.writeFileSync(file, `${JSON.stringify({ theme: "dark", retry: { enabled: true, maxRetries: 3 }, packages: ["npm:pi-example-a"] })}\n`);
	const pi = fakePi();
	createAutoReload({ codeDir, agentDir, now: clock().now, state: newState(), env: env() })(pi.api);
	await pi.fire("session_start", { reason: "startup" }, ctxOf());

	fs.writeFileSync(file, `{\n  "packages": [ "npm:pi-example-a" ],\n  "retry": { "maxRetries": 3, "enabled": true },\n  "theme": "dark"\n}\n`);
	touchForward(file);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.deepEqual(pi.sent, [], "reordered and reformatted");

	const next = `${JSON.stringify({ theme: "dark", retry: { enabled: true, maxRetries: 5 }, packages: ["npm:pi-example-a"] })}\n`;
	fs.writeFileSync(file, next.slice(0, 40));
	touchForward(file, 10);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.deepEqual(pi.sent, [], "half-written");

	fs.writeFileSync(file, next);
	touchForward(file, 15);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.deepEqual(pi.sent, [RELOAD_MESSAGE], "readable again with a changed retry setting");
});

test("S9 감시 목록에 토큰 갱신으로 자주 바뀌는 파일은 없다", () => {
	assert.deepEqual(WATCHED_AGENT_FILES, ["settings.json", "models.json", "mcp.json", "xiegent-task.json", "xiegent-memory.json", "xiegent-clarify.json"]);
	for (const excluded of ["auth.json", "mcp-auth.json", "antigravity-accounts.json", "models-store.json", "transcript.json", "telegram.json"]) {
		assert.ok(!WATCHED_AGENT_FILES.includes(excluded), excluded);
	}
});

// ------------------------------------------------------- (b) real entry

/** A fresh record inside the slot, as at process start: earlier tests leave reload records there. */
function resetSharedState() {
	const state = getAutoReloadState();
	state.fingerprint = null;
	state.reloads = [];
	state.pendingAt = null;
}

async function waitFor(cond, ms, what) {
	for (const end = Date.now() + ms; !cond(); ) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 100));
	}
}

/**
 * The scenario helper binds no commandContextActions, so ctx.reload() would be a no-op there; binding the
 * session's own reload() (its public API) on top makes the command handler's `await ctx.reload()` real.
 * The UI context is wrapped once at bind time, so a test that needs editor text passes it in here.
 */
async function bindRealReload(s, getEditorText = () => "") {
	await s.session.bindExtensions({
		uiContext: { ...s.ui, getEditorText },
		commandContextActions: { reload: () => s.session.reload() },
	});
}

test("E1 실제 세션: 답을 마치고 감시 파일이 바뀌면 다시 로드되고, 새 사본이 알림을 1번 띄운다", async (t) => {
	const { codeDir, agentDir } = tree();
	const s = await createScenario({
		cwd: codeDir,
		tools: ["read"],
		factories: [createAutoReload({ codeDir, agentDir })],
		responses: [fauxAssistantMessage("첫 답"), fauxAssistantMessage("둘째 답"), fauxAssistantMessage("셋째 답")],
		sessionStartEvent: { type: "session_start", reason: "startup" },
		env: { XIEGENT_AUTO_RELOAD: undefined, PI_TASK_DEPTH: undefined },
	});
	t.after(() => s.dispose());
	resetSharedState();
	await bindRealReload(s);

	await s.prompt("첫 요청");
	assert.deepEqual(s.errors, []);
	assert.equal(s.ui.notifies.length, 0, "nothing to reload yet");

	// 감시 파일을 바꾼 뒤 다시 답하게 한다 → agent_settled이 /xiegent-reload를 부르고 세션이 다시 로드된다.
	changeSettings(path.join(agentDir, "settings.json"), 5);
	await s.prompt("둘째 요청");

	await waitFor(() => s.ui.notifies.some((n) => n.message === NOTICE), 20_000, "the auto reload notice");
	const notices = s.ui.notifies.filter((n) => n.message === NOTICE);
	assert.equal(notices.length, 1, `one notice: ${JSON.stringify(s.ui.notifies)}`);
	assert.equal(notices[0].type, "info");
	assert.deepEqual(s.errors, []);
	// 둘째 답의 모델 호출 1번만 있다: 다시 로드 메시지는 모델 입력이 아니라 명령으로 전달됐다.
	assert.equal(s.callCount(), 2, "the reload message was dispatched as a command, not sent to the model");
});

test("E2 실제 세션: 입력창에 글이 있으면 다시 로드하지 않고, 비운 다음 settle에서 한다", async (t) => {
	const { codeDir, agentDir } = tree();
	let typed = "쓰던 글";
	const s = await createScenario({
		cwd: codeDir,
		tools: ["read"],
		factories: [createAutoReload({ codeDir, agentDir })],
		responses: [fauxAssistantMessage("첫 답"), fauxAssistantMessage("둘째 답"), fauxAssistantMessage("셋째 답")],
		sessionStartEvent: { type: "session_start", reason: "startup" },
		env: { XIEGENT_AUTO_RELOAD: undefined, PI_TASK_DEPTH: undefined },
	});
	t.after(() => s.dispose());
	resetSharedState();
	await bindRealReload(s, () => typed);

	await s.prompt("첫 요청");
	changeSettings(path.join(agentDir, "settings.json"), 5);
	await s.prompt("둘째 요청");
	assert.equal(s.ui.notifies.filter((n) => n.message === NOTICE).length, 0, "deferred while typing");

	typed = "";
	await s.prompt("셋째 요청");
	await waitFor(() => s.ui.notifies.some((n) => n.message === NOTICE), 20_000, "the notice after the editor emptied");
	assert.equal(s.ui.notifies.filter((n) => n.message === NOTICE).length, 1);
});

test("E3 real session: one /xiegent-reload gives the session's own model a models.json edit", async (t) => {
	const { codeDir, agentDir } = tree();
	const placeholder = "x"; // A quoted apiKey literal is a shape public-check flags.
	const account = (pi) => pi.registerProvider("extra-account", {
		baseUrl: "http://127.0.0.1:9",
		apiKey: placeholder,
		api: "anthropic-messages",
		models: [{ id: "m", name: "m", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }],
	});
	const s = await createScenario({
		cwd: codeDir,
		factories: [createAutoReload({ codeDir, agentDir }), account],
		env: { XIEGENT_AUTO_RELOAD: undefined, PI_TASK_DEPTH: undefined },
	});
	t.after(() => s.dispose());
	resetSharedState();
	await bindRealReload(s);
	await s.session.setModel(s.session.modelRuntime.getModel("extra-account", "m"));
	assert.equal(s.session.model.contextWindow, 1000);

	fs.writeFileSync(path.join(s.agentDir, "models.json"), JSON.stringify({ providers: { "extra-account": { modelOverrides: { m: { contextWindow: 2000 } } } } }));
	await s.prompt("/xiegent-reload");
	assert.deepEqual(s.errors, []);
	assert.equal(s.session.model.contextWindow, 2000, "a second reload must not be needed");
});

test("S33 the reload still runs when the models cannot be read again", async () => {
	const { codeDir, agentDir } = tree();
	const pi = fakePi();
	const calls = [];
	createAutoReload({ codeDir, agentDir, env: env(), state: newState() })(pi.api);
	await pi.commands.get("xiegent-reload").handler("", {
		modelRegistry: { refresh: async () => { calls.push("models"); throw new Error("unreadable"); } },
		reload: async () => void calls.push("reload"),
	});
	assert.deepEqual(calls, ["models", "reload"]);
});

test("S34 a models.json that never finishes reading holds the reload no longer than the limit", async () => {
	const { codeDir, agentDir } = tree();
	const pi = fakePi();
	createAutoReload({ codeDir, agentDir, env: env(), state: newState(), modelsReadMs: 20 })(pi.api);
	let reloads = 0;
	const running = pi.commands.get("xiegent-reload").handler("", {
		modelRegistry: { refresh: () => new Promise(() => {}) },
		reload: async () => void reloads++,
	});
	const late = new Promise((done) => setTimeout(done, 5_000, "still waiting").unref());
	const alive = setInterval(() => {}, 1_000); // The limit's own timer does not keep this process running.
	try {
		assert.notEqual(await Promise.race([running, late]), "still waiting");
	} finally {
		clearInterval(alive);
	}
	assert.equal(reloads, 1);
});

// ------------------------------------------- (d) requests from another sub

/** The message a request turns into. */
const RELOAD_MESSAGE = { text: "/xiegent-reload", options: { expandPromptTemplates: true } };

test("S12 다른 하위의 요청만 있어도(지문이 그대로여도) 다음 settle에 /xiegent-reload를 보내고 표식을 지운다", async () => {
	await withShared(async () => {
		const { codeDir, agentDir } = tree();
		const pi = fakePi();
		createAutoReload({ codeDir, agentDir, now: clock().now, env: env() })(pi.api);
		await pi.fire("session_start", { reason: "startup" }, ctxOf());

		assert.equal(requestAutoReload(), true, "등록된 프로세스에서는 요청을 받는다");
		await pi.fire("agent_settled", {}, ctxOf());
		assert.deepEqual(pi.sent, [RELOAD_MESSAGE], "지문 변화 없이도 보낸다");
		assert.equal(getAutoReloadState().forced, false, "보낸 뒤 표식을 지운다");
		assert.notEqual(getAutoReloadState().pendingAt, null, "알림용 표식은 기존처럼 남는다");

		// 보낼 때 표식을 지웠으므로, 다시 로드된 뒤 같은 지문에는 다시 보내지 않는다.
		await pi.fire("session_start", { reason: "reload" }, ctxOf());
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 1, "다시 로드 뒤에는 반복하지 않는다");
	});
});

test("S13 모듈 사본 두 개(?copy=): 옛 사본이 등록된 칸에 새 사본이 요청을 넣고, 옛 사본의 settle이 소비한다", async () => {
	await withShared(async () => {
		const href = pathToFileURL(path.join(process.cwd(), "extensions", "xiegent-ux", "auto-reload", "index.ts")).href;
		const oldCopy = await import(`${href}?copy=req-old`);
		const newCopy = await import(`${href}?copy=req-new`);
		assert.notEqual(oldCopy.requestAutoReload, newCopy.requestAutoReload, "two separate module instances");

		const { codeDir, agentDir } = tree();
		const a = fakePi();
		oldCopy.createAutoReload({ codeDir, agentDir, now: clock().now, env: env() })(a.api);
		await a.fire("session_start", { reason: "startup" }, ctxOf());

		assert.equal(newCopy.requestAutoReload(), true, "다른 사본이 등록한 칸을 본다");
		assert.equal(getAutoReloadState().forced, true, "요청은 공유 칸에 남는다");
		await a.fire("agent_settled", {}, ctxOf());
		assert.deepEqual(a.sent, [RELOAD_MESSAGE]);
		assert.equal(getAutoReloadState().forced, false);
	});
});

test("S14 핸들러 미등록·꺼짐·자식 세션이면 요청은 false이고 다시 로드도 없다", async () => {
	await withShared(() => {
		assert.equal(requestAutoReload(), false, "이 프로세스에 핸들러가 없다");
		assert.notEqual(getAutoReloadState().forced, true, "표식도 남기지 않는다");
	});

	const { codeDir, agentDir } = tree();
	for (const off of [{ XIEGENT_AUTO_RELOAD: "off" }, { PI_TASK_DEPTH: "1" }]) {
		await withShared(async () => {
			const pi = fakePi();
			createAutoReload({ codeDir, agentDir, now: clock().now, env: { ...env(), ...off } })(pi.api);
			assert.equal(requestAutoReload(), false, JSON.stringify(off));
			assert.equal(pi.handlers.size, 0, "등록 자체를 하지 않는다");
		});
	}
});

test("S17 요청이 같은 로드의 session_start보다 먼저 와도(portable-env가 그룹에서 앞선다) 지워지지 않고 다음 settle에 보낸다", async () => {
	await withShared(async () => {
		const { codeDir, agentDir } = tree();
		const pi = fakePi();
		createAutoReload({ codeDir, agentDir, now: clock().now, env: env() })(pi.api);

		// portable-env의 overlay 단계가 auto-reload의 session_start 핸들러보다 먼저 끝난 경우.
		assert.equal(requestAutoReload(), true);
		await pi.fire("session_start", { reason: "startup" }, ctxOf());
		assert.equal(getAutoReloadState().forced, true, "session_start가 같은 로드의 요청을 지우지 않는다");
		await pi.fire("agent_settled", {}, ctxOf());
		assert.deepEqual(pi.sent, [RELOAD_MESSAGE], "첫 답이 끝나면 다시 로드한다");

		// 수동 /reload로 새 사본이 로드되면 factory가 지난 로드의 요청을 지운다.
		assert.equal(requestAutoReload(), true);
		const next = fakePi();
		createAutoReload({ codeDir, agentDir, now: clock().now, env: env() })(next.api);
		assert.equal(getAutoReloadState().forced, false, "새 로드는 지난 요청을 들고 오지 않는다");
	});
});

test("S18 앞 로드가 등록한 뒤 꺼진(또는 자식) 로드가 오면 요청은 false이고 표식도 없다", async () => {
	const { codeDir, agentDir } = tree();
	for (const off of [{ XIEGENT_AUTO_RELOAD: "off" }, { PI_TASK_DEPTH: "1" }]) {
		await withShared(async () => {
			createAutoReload({ codeDir, agentDir, now: clock().now, env: env() })(fakePi().api);
			assert.equal(getAutoReloadState().registered, true);
			createAutoReload({ codeDir, agentDir, now: clock().now, env: { ...env(), ...off } })(fakePi().api);
			assert.equal(requestAutoReload(), false, JSON.stringify(off));
			assert.notEqual(getAutoReloadState().forced, true, "표식도 남기지 않는다");
		});
	}
});

test("S15 요청이 있어도 입력창에 글이 있으면 이번 settle은 미루고(표식 유지) 비운 다음 settle에 보낸다", async () => {
	await withShared(async () => {
		const { codeDir, agentDir } = tree();
		const pi = fakePi();
		let typed = "쓰던 글";
		createAutoReload({ codeDir, agentDir, now: clock().now, env: env() })(pi.api);
		await pi.fire("session_start", { reason: "startup" }, ctxOf());
		assert.equal(requestAutoReload(), true);

		await pi.fire("agent_settled", {}, ctxOf({ ui: { getEditorText: () => typed } }));
		assert.equal(pi.sent.length, 0, "입력창에 글이 있으면 미룬다");
		assert.equal(getAutoReloadState().forced, true, "표식은 남는다");

		typed = "  ";
		await pi.fire("agent_settled", {}, ctxOf({ ui: { getEditorText: () => typed } }));
		assert.deepEqual(pi.sent, [RELOAD_MESSAGE], "비운 다음 settle에 보낸다");
	});
});

test("S16 요청도 반복 제한을 지킨다: 60초 안 두 번째 요청은 보내지 않고 표식을 남긴다", async () => {
	await withShared(async () => {
		const { codeDir, agentDir } = tree();
		const pi = fakePi();
		const t = clock();
		createAutoReload({ codeDir, agentDir, now: t.now, env: env() })(pi.api);
		await pi.fire("session_start", { reason: "startup" }, ctxOf());

		assert.equal(requestAutoReload(), true);
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 1);

		assert.equal(requestAutoReload(), true);
		t.advance(1_000);
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 1, "60초 안에는 보내지 않는다");
		assert.equal(getAutoReloadState().forced, true, "막혀도 요청 표식은 유지한다");

		t.advance(60_000);
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 2, "간격이 지나면 소비한다");
		assert.equal(getAutoReloadState().forced, false);
	});
});

// ------------------------------------- (e) retry and continue yields (2026-12-05)

test("S19 보낸 다시 로드가 실제로 일어나지 않으면(session_start reload 없음) 다음 settle에 같은 변화로 다시 보낸다", async () => {
	const { codeDir, agentDir } = tree();
	const pi = fakePi();
	const t = clock();
	createAutoReload({ codeDir, agentDir, now: t.now, state: newState(), env: env() })(pi.api);
	await pi.fire("session_start", { reason: "startup" }, ctxOf());
	changeSettings(path.join(agentDir, "settings.json"));
	await pi.fire("agent_settled", {}, ctxOf());
	assert.deepEqual(pi.sent, [RELOAD_MESSAGE]);

	// 바쁜 때 와서 다시 로드가 안 됐다(session_start 없음). 간격이 지난 다음 settle은 파일이 그대로여도 다시 보낸다.
	t.advance(61_000);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 2, "retries the same change");

	// 이번엔 다시 로드가 일어났다: 그 뒤로는 같은 지문에 보내지 않는다.
	await pi.fire("session_start", { reason: "reload" }, ctxOf());
	t.advance(61_000);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 2, "stops once the reload happened");
});

test("S20 continue와 같은 settle: /xiegent-reload가 continue 후속보다 먼저 나가고 auto-reload는 두 번 보내지 않는다", async () => {
	await withShared(async () => {
		const followup = Symbol.for("xiegent.followup.v1");
		const savedClaim = globalThis[followup];
		delete globalThis[followup];
		const savedWake = globalThis[WAKE_STATE_KEY];
		delete globalThis[WAKE_STATE_KEY];
		// Nothing will wake the lead (no running task or bg job), so continue sends its follow-up.
		registerWakeSource("task", () => 0);
		registerWakeSource("bg", () => 0);
		const keys = ["PI_TASK_DEPTH", "XIEGENT_CONTINUE"];
		const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
		for (const k of keys) delete process.env[k];
		try {
			const { codeDir, agentDir } = tree();
			const pi = fakePi();
			// package.json 순서대로 review 그룹(continue)이 ux 그룹(auto-reload)보다 먼저 등록돼 settle 핸들러도 먼저 돈다.
			continueFactory(pi.api);
			createAutoReload({ codeDir, agentDir, now: clock().now, env: env() })(pi.api);
			const todo = {
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "todo",
				content: [{ type: "text", text: "ok" }],
				details: { action: "update", params: {}, tasks: [{ id: 1, subject: "로그인 구현", status: "pending" }], nextId: 100 },
				isError: false,
			};
			const branch = [{ role: "user", content: "로그인 기능을 만들어줘" }, todo, { role: "assistant", content: "끝났습니다." }];
			const ctx = ctxOf({ sessionManager: { getBranch: () => branch, getLeafId: () => "L3" } });
			await pi.fire("session_start", { reason: "startup" }, ctx);
			changeSettings(path.join(agentDir, "settings.json"));
			await pi.fire("agent_settled", {}, ctx);
			assert.equal(pi.sent.length, 2, JSON.stringify(pi.sent));
			assert.deepEqual(pi.sent[0], RELOAD_MESSAGE, "the reload is queued first");
			assert.match(pi.sent[1].text, /<xiegent-continue>/, "the follow-up still goes, after the reload");
		} finally {
			for (const k of keys) {
				if (saved[k] === undefined) delete process.env[k];
				else process.env[k] = saved[k];
			}
			if (savedClaim === undefined) delete globalThis[followup];
			else globalThis[followup] = savedClaim;
			if (savedWake === undefined) delete globalThis[WAKE_STATE_KEY];
			else globalThis[WAKE_STATE_KEY] = savedWake;
		}
	});
});

test("S21 다른 하위의 요청으로 보낸 다시 로드가 일어나지 않으면 간격이 지난 다음 settle에 다시 보내고, 일어나면 멈춘다", async () => {
	await withShared(async () => {
		const { codeDir, agentDir } = tree();
		const pi = fakePi();
		const t = clock();
		createAutoReload({ codeDir, agentDir, now: t.now, env: env() })(pi.api);
		await pi.fire("session_start", { reason: "startup" }, ctxOf());
		assert.equal(requestAutoReload(), true);
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 1);
		assert.equal(getAutoReloadState().forced, false, "요청 표식은 보낼 때 지운다(S12와 같다)");
		t.advance(61_000);
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 2, "확인 안 된 요청은 다시 보낸다");
		await pi.fire("session_start", { reason: "reload" }, ctxOf());
		t.advance(61_000);
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 2, "다시 로드가 확인되면 멈춘다");
	});
});

test("S22 다시 로드 뒤 알림이 예외를 던져도 새 기준은 저장돼 같은 변화로 다시 보내지 않는다", async () => {
	const { codeDir, agentDir } = tree();
	const pi = fakePi();
	const t = clock();
	createAutoReload({ codeDir, agentDir, now: t.now, state: newState(), env: env() })(pi.api);
	await pi.fire("session_start", { reason: "startup" }, ctxOf());
	changeSettings(path.join(agentDir, "settings.json"));
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 1);
	const throwing = ctxOf({ ui: { notify: () => { throw new Error("notify broke"); } } });
	await pi.fire("session_start", { reason: "reload" }, throwing);
	t.advance(61_000);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 1, "the reload counts as done");
});

test("S23 continue가 먼저 보낸 settle에서는 앞 핸들러가 61초 걸려도 자기 핸들러가 두 번째를 보내지 않고, 다음 settle엔 다시 본다", async () => {
	await withShared(async () => {
		const { codeDir, agentDir } = tree();
		const pi = fakePi();
		const t = clock();
		createAutoReload({ codeDir, agentDir, now: t.now, env: env() })(pi.api);
		// 세션 leaf는 settle 식별자가 아니다(같은 settle 안에서도 바뀔 수 있다): 여기서는 leaf 없이 판단한다.
		await pi.fire("session_start", { reason: "startup" }, ctxOf());
		changeSettings(path.join(agentDir, "settings.json"));
		assert.equal(getAutoReloadState().sendIfDue(ctxOf()), true, "continue 쪽 호출이 보낸다");
		t.advance(61_000);
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 1, "같은 settle에서는 한 번");
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 2, "확인 안 된 채 다음 settle이면 다시 보낸다");
	});
});

test("S24 로드가 끝나면(session_shutdown) 자기 sendIfDue를 지우고, 다른 사본이 넣은 함수는 둔다", async () => {
	await withShared(async () => {
		const { codeDir, agentDir } = tree();
		const a = fakePi();
		createAutoReload({ codeDir, agentDir, now: clock().now, env: env() })(a.api);
		const fromA = getAutoReloadState().sendIfDue;
		assert.equal(typeof fromA, "function");
		await a.fire("session_shutdown", { reason: "reload" }, ctxOf());
		assert.equal(getAutoReloadState().sendIfDue, undefined, "다음 로드에 이 묶음이 없으면 continue가 부를 함수도 없다");

		const b = fakePi();
		createAutoReload({ codeDir, agentDir, now: clock().now, env: env() })(b.api);
		const c = fakePi();
		createAutoReload({ codeDir, agentDir, now: clock().now, env: env() })(c.api);
		const fromC = getAutoReloadState().sendIfDue;
		await b.fire("session_shutdown", { reason: "reload" }, ctxOf());
		assert.equal(getAutoReloadState().sendIfDue, fromC, "새 사본이 먼저 넣은 함수는 옛 사본 종료가 지우지 않는다");
	});
});

test("S26 핸들러 순서가 바뀌어(auto-reload 먼저) continue가 간격 경계에서 대신 보내도, 다음 settle의 재시도는 막히지 않는다", async () => {
	await withShared(async () => {
		const { codeDir, agentDir } = tree();
		const pi = fakePi();
		const t = clock();
		createAutoReload({ codeDir, agentDir, now: t.now, env: env() })(pi.api);
		await pi.fire("session_start", { reason: "startup" }, ctxOf());
		changeSettings(path.join(agentDir, "settings.json"));
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 1, "first send, not confirmed");
		// 다음 settle: auto-reload 핸들러가 먼저 돌아 59,999ms라 간격에 막히고, 같은 settle의 continue가 60,000ms에 대신 보낸다.
		t.advance(59_999);
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 1);
		t.advance(1);
		assert.equal(getAutoReloadState().sendIfDue(ctxOf()), true);
		assert.equal(pi.sent.length, 2);
		// continue 후속의 실행이 끝난다(agent_end). 다시 로드는 여전히 확인 안 됐다.
		await pi.fire("agent_end", {}, ctxOf());
		t.advance(61_000);
		await pi.fire("agent_settled", {}, ctxOf());
		assert.equal(pi.sent.length, 3, "a stale marker does not swallow the retry");
	});
});

test("S25 보낸 뒤 /new·/resume·fork로 확장을 새로 불러오면(session_start reason new 등) 다시 보내지 않는다", async () => {
	for (const reason of ["new", "resume", "fork"]) {
		await withShared(async () => {
			const { codeDir, agentDir } = tree();
			const pi = fakePi();
			const t = clock();
			createAutoReload({ codeDir, agentDir, now: t.now, env: env() })(pi.api);
			await pi.fire("session_start", { reason: "startup" }, ctxOf());
			assert.equal(requestAutoReload(), true);
			await pi.fire("agent_settled", {}, ctxOf());
			assert.equal(pi.sent.length, 1);
			await pi.fire("session_start", { reason }, ctxOf());
			t.advance(61_000);
			await pi.fire("agent_settled", {}, ctxOf());
			assert.equal(pi.sent.length, 1, reason);
		});
	}
});

test("S27 모듈을 재사용하는 /new·resume·fork 뒤에도 디스크가 로드 때와 다르면 다음 settle에 /xiegent-reload를 1회 보낸다", async () => {
	for (const reason of ["new", "resume", "fork"]) {
		const { codeDir, agentDir } = tree();
		const state = newState();
		const t = clock();
		const deps = { codeDir, agentDir, now: t.now, state, env: env() };
		const first = fakePi();
		createAutoReload(deps)(first.api);
		await first.fire("session_start", { reason: "startup" }, ctxOf());
		changeSettings(path.join(agentDir, "settings.json"));
		// 같은 모듈에서 factory를 다시 부른다(새 인스턴스).
		const pi = fakePi();
		createAutoReload(deps)(pi.api);
		await pi.fire("session_start", { reason }, ctxOf());
		t.advance(61_000);
		await pi.fire("agent_settled", {}, ctxOf());
		assert.deepEqual(pi.sent, [{ text: "/xiegent-reload", options: { expandPromptTemplates: true } }], reason);
	}
});

test("S28 진짜 다시 로드(session_start reload) 뒤에는 기준이 새 값이라 다시 보내지 않고, 입력창 글·횟수 상한은 그대로다", async () => {
	const { codeDir, agentDir } = tree();
	const state = newState();
	const t = clock();
	const deps = { codeDir, agentDir, now: t.now, state, env: env() };
	const pi = fakePi();
	createAutoReload(deps)(pi.api);
	await pi.fire("session_start", { reason: "startup" }, ctxOf());
	changeSettings(path.join(agentDir, "settings.json"));
	// /new 뒤 입력창에 글이 있으면 미룬다.
	await pi.fire("session_start", { reason: "new" }, ctxOf());
	await pi.fire("agent_settled", {}, ctxOf({ ui: { getEditorText: () => "draft" } }));
	assert.equal(pi.sent.length, 0);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 1);
	// 다시 로드가 일어났다: 기준이 새 값이 된다.
	t.advance(1_000);
	await pi.fire("session_start", { reason: "reload" }, ctxOf());
	t.advance(61_000);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 1, "no endless reload");
	// 이후 /new도 새 기준을 유지한다.
	await pi.fire("session_start", { reason: "new" }, ctxOf());
	t.advance(61_000);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 1);
	// 횟수 상한: 10분 안 3회까지(60초 간격), 4번째는 막힌다.
	changeSettings(path.join(agentDir, "settings.json"), 100);
	await pi.fire("session_start", { reason: "new" }, ctxOf());
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 2);
	t.advance(61_000);
	await pi.fire("session_start", { reason: "new" }, ctxOf());
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 3);
	t.advance(61_000);
	await pi.fire("session_start", { reason: "new" }, ctxOf());
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 3, "MAX_IN_WINDOW blocks the 4th");
});

test("S29 모듈 사본 두 개: 새 사본의 /new는 자기 평가 시점 기준을 잡고, 같은 사본의 /new는 덮지 않는다", async () => {
	await withShared(async () => {
		const { codeDir, agentDir } = tree();
		const href = pathToFileURL(path.join(process.cwd(), "extensions", "xiegent-ux", "auto-reload", "index.ts")).href;
		const oldCopy = await import(`${href}?copy=s29old`);
		const t = clock();
		const deps = { codeDir, agentDir, now: t.now, env: env() };
		const settings = path.join(agentDir, "settings.json");
		// 옛 사본: 시작 → 디스크 변경 → 같은 사본의 새 인스턴스 /new는 기준을 덮지 않아 1회 보낸다.
		const a = fakePi();
		oldCopy.createAutoReload(deps)(a.api);
		await a.fire("session_start", { reason: "startup" }, ctxOf());
		changeSettings(settings);
		const a2 = fakePi();
		oldCopy.createAutoReload(deps)(a2.api);
		await a2.fire("session_start", { reason: "new" }, ctxOf());
		t.advance(61_000);
		await a2.fire("agent_settled", {}, ctxOf());
		assert.equal(a2.sent.length, 1);
		// 새 사본은 디스크가 바뀐 뒤 평가됐다: 진짜 reload로 새 기준을 잡고 다시 보내지 않는다.
		const newCopy = await import(`${href}?copy=s29new`);
		const b = fakePi();
		newCopy.createAutoReload(deps)(b.api);
		await b.fire("session_start", { reason: "reload" }, ctxOf());
		t.advance(61_000);
		await b.fire("agent_settled", {}, ctxOf());
		assert.equal(b.sent.length, 0);
		// 디스크가 또 바뀌면 같은 새 사본의 /resume은 기준을 덮지 않아 1회 보낸다.
		changeSettings(settings, 10);
		await b.fire("session_start", { reason: "resume" }, ctxOf());
		await b.fire("agent_settled", {}, ctxOf());
		assert.equal(b.sent.length, 1);
		// 또 다른 새 사본이 /new로 시작하면 자기 평가 시점 기준을 잡고 보내지 않는다.
		const thirdCopy = await import(`${href}?copy=s29third`);
		const c = fakePi();
		thirdCopy.createAutoReload(deps)(c.api);
		await c.fire("session_start", { reason: "new" }, ctxOf());
		t.advance(61_000);
		await c.fire("agent_settled", {}, ctxOf());
		assert.equal(c.sent.length, 0);
	});
});

test("S30 session_start 없이 첫 settle이 기준을 잡은 뒤 디스크가 바뀌고 같은 모듈에서 /new가 와도 기준을 덮지 않아 /xiegent-reload를 1회 보낸다", async () => {
	const { codeDir, agentDir } = tree();
	const t = clock();
	const deps = { codeDir, agentDir, now: t.now, state: newState(), env: env() };
	const pi = fakePi();
	createAutoReload(deps)(pi.api);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 0, "first settle only takes the baseline");
	changeSettings(path.join(agentDir, "settings.json"));
	await pi.fire("session_start", { reason: "new" }, ctxOf());
	t.advance(61_000);
	await pi.fire("agent_settled", {}, ctxOf());
	assert.equal(pi.sent.length, 1);
});

// ---------------------------------------------- (c) two module copies

test("S10 모듈 사본 두 개(?copy=): 자동 표식이 옛 사본 → 새 사본으로 넘어가 알림이 1번 뜬다", async () => {
	const { codeDir, agentDir } = tree();
	const href = pathToFileURL(path.join(process.cwd(), "extensions", "xiegent-ux", "auto-reload", "index.ts")).href;
	const oldCopy = await import(`${href}?copy=old`);
	const newCopy = await import(`${href}?copy=new`);
	assert.notEqual(oldCopy.createAutoReload, newCopy.createAutoReload, "two separate module instances");

	const original = globalThis[STATE_SYMBOL];
	delete globalThis[STATE_SYMBOL];
	const notifies = [];
	const ctx = { hasUI: true, ui: { getEditorText: () => "", notify: (message, type) => notifies.push({ message, type }) } };
	try {
		// 옛 사본: 시작 → 변경 감지 → 자동 다시 로드.
		const a = fakePi();
		oldCopy.createAutoReload({ codeDir, agentDir, env: env() })(a.api);
		await a.fire("session_start", { reason: "startup" }, ctx);
		changeSettings(path.join(agentDir, "settings.json"));
		await a.fire("agent_settled", {}, ctx);
		assert.equal(a.sent.length, 1);
		assert.equal(newCopy.getAutoReloadState().pendingAt !== null, true, "the pending mark is in the shared slot");

		// 새 사본: session_start{reason:"reload"}에서 알림 1번.
		const b = fakePi();
		newCopy.createAutoReload({ codeDir, agentDir, env: env() })(b.api);
		await b.fire("session_shutdown", { reason: "reload" }, ctx);
		await b.fire("session_start", { reason: "reload" }, ctx);
		assert.deepEqual(
			notifies.filter((n) => n.message === NOTICE).map((n) => n.type),
			["info"],
		);

		// 알림은 한 번뿐: 같은 사본에 다시 session_start가 와도 뜨지 않는다.
		await b.fire("session_start", { reason: "reload" }, ctx);
		assert.equal(notifies.filter((n) => n.message === NOTICE).length, 1);
	} finally {
		globalThis[STATE_SYMBOL] = original;
	}
});
