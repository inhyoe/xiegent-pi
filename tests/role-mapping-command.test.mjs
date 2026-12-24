// /mapping through the real registered command: the real extension factory with a stub terminal, a fake child that logs `--model`,
// a fake model registry, and an OS temp agent dir (never the real one). Screens are driven with raw keys; the next new task shows
// what the router really picks afterwards. Nothing reaches a network or the real home.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off";
tmpHome("xg-mapping-home-");
const tmp = tmpDir("xg-mapping-");
const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");
delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];

const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).model) : []);
const fakeChild = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	fakeChild,
	[
		'import fs from "node:fs";',
		"const argv = process.argv;",
		"const at = (flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1]; };",
		'const sdir = at("--session-dir"); const sid = at("--session-id");',
		'if (sdir && sid) { fs.mkdirSync(sdir, { recursive: true }); fs.writeFileSync(sdir + "/" + sid + ".jsonl", "{}"); }',
		'fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ model: at("--model") }) + "\\n");',
		'const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"",
	].join("\n"),
);
process.argv[1] = fakeChild;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 20000, what = "condition") => {
	for (const end = Date.now() + ms; ; ) {
		if (await cond()) return;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(10);
	}
};

const REPO = new URL("..", import.meta.url);
const SHIPPED_CONFIG = fs.readFileSync(new URL("config/xiegent-task.json", REPO), "utf8");
const TABLE_PATH = path.join(tmp, "role-model-table.json");
const shippedTable = JSON.parse(fs.readFileSync(new URL("config/role-model-table.json", REPO), "utf8"));
for (const [id, m] of Object.entries(shippedTable.models)) if (m.company === "openai") m.pi = { ref: `openai/${id}`, canEdit: true };
fs.writeFileSync(TABLE_PATH, JSON.stringify(shippedTable));
const SOL = "openai/gpt-6.2-sol", NEON = "google-ai-ultra/gemini-4-neon", SONNET = "anthropic/claude-sonnet-5-6", OPUS = "anthropic/claude-opus-5-6", ASTRA = "openai/gpt-6.3-astra";
const ID = { sol: "gpt-6.2-sol", neon: "gemini-4-neon", sonnet: "claude-sonnet-5-6", opus: "claude-opus-5-6", astra: "gpt-6.3-astra" };
const ALL = ["anthropic", "openai", "commandcode", "google-ai-ultra"];

const KEYS = { "↑": "\x1b[A", "↓": "\x1b[B", "⏎": "\r", "⎋": "\x1b" };
/** Display columns by an independent rule (Hangul and CJK count two), not the implementation's. */
const W = (s) => [...s].reduce((n, c) => n + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uff00-\uff60]/.test(c) ? 2 : 1), 0);

/** One test's agent dir, home and personal file. */
const world = (personal) => {
	const root = tmpDir("xg-mapping-world-");
	const agentDir = path.join(root, "agent");
	const home = path.join(root, "home");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(home);
	const file = path.join(agentDir, "role-model-table.json");
	if (personal !== undefined) fs.writeFileSync(file, JSON.stringify(personal));
	return { agentDir, home, file, read: () => JSON.parse(fs.readFileSync(file, "utf8")), names: () => fs.readdirSync(agentDir) };
};

let seq = 0;
/** A fresh extension instance (its own copy of the extension tree) on `w`; `hasUI: false` makes the command see a non-terminal. */
async function boot(w, { logins = ALL, config = SHIPPED_CONFIG, sid = "session-one", hasUI = true, rows = 24 } = {}) {
	const root = path.join(tmp, `root-${++seq}`);
	fs.cpSync(new URL("extensions/", REPO), path.join(root, "extensions"), { recursive: true });
	fs.cpSync(path.join(tmp, "node_modules"), path.join(root, "node_modules"), { recursive: true });
	fs.mkdirSync(path.join(root, "config"), { recursive: true });
	fs.writeFileSync(path.join(root, "config", "xiegent-task.json"), SHIPPED_CONFIG);
	fs.writeFileSync(path.join(w.agentDir, "xiegent-task.json"), config);
	process.env.PI_CODING_AGENT_DIR = w.agentDir;
	const { default: factory } = await import(pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href);
	const handlers = {};
	const tools = {};
	const commands = {};
	factory(
		{
			on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
			registerTool: (t) => (tools[t.name] = t),
			registerCommand: (name, o) => (commands[name] = o),
			registerMessageRenderer: () => {},
			sendMessage: async () => {},
		},
		{ autoReview: false, roleRouting: { env: {}, tablePath: TABLE_PATH, userTablePath: w.file, homeDir: w.home, shippedConfigPath: path.join(root, "config", "xiegent-task.json"), log: () => {} } },
	);
	const registry = {
		find: (provider, id) => (ALL.includes(provider) && id ? { provider, id } : undefined),
		hasConfiguredAuth: (m) => logins.includes(m.provider),
		isUsingOAuth: (m) => logins.includes(m.provider),
	};
	const notes = [];
	const base = { hasUI, mode: hasUI ? "tui" : "print", cwd: tmp, modelRegistry: registry, sessionManager: { getSessionId: () => sid } };
	const ctx = { ...base, ui: { notify: (m) => notes.push(m), setWidget() {} } };
	await Promise.all((handlers.session_start ?? []).map((h) => h({ reason: "startup" }, ctx)));
	let customCalls = 0;
	return {
		commands,
		notes,
		start: (reason) => {
			if (reason === "new") sid = "another-session";
			const event = { reason };
			return Promise.all((handlers.session_start ?? []).map((h) => h(event, ctx)));
		},
		customCalls: () => customCalls,
		/** Runs `/mapping <args>` and returns the live screen. */
		async open(args = "", terminalRows = rows) {
			let comp;
			const ui = { notify: (m) => notes.push(m), setWidget() {}, custom: (factory) => (customCalls++, new Promise((resolve) => (comp = factory({ terminal: { rows: terminalRows }, requestRender() {} }, {}, {}, resolve)))) };
			let finished = false;
			const done = Promise.resolve(commands.mapping.handler(args, { ...base, ui })).then(() => (finished = true));
			await until(() => comp || finished, 5000, "the screen or the end of the command");
			return {
				done,
				closed: () => finished,
				press: (...keys) => keys.forEach((k) => comp.handleInput(KEYS[k] ?? k)),
				lines: (width = 100) => comp.render(width),
				text: (width = 100) => comp.render(width).join("\n"),
			};
		},
		/** Starts `n` new tasks of `role` one by one and returns the models their children were started on. */
		async tasks(role, n, extra = {}) {
			const start = spawns().length;
			for (let i = 0; i < n; i++) {
				const before = spawns().length;
				await tools.task.execute("call", { description: `${role} work`, prompt: "look", subagent_type: role, single_reason: "one prompt check of one task; nothing to split", ...extra }, undefined, undefined, { ...ctx, sessionManager: base.sessionManager });
				await until(() => spawns().length > before, 20000, `a spawn of ${role}`);
			}
			return spawns().slice(start);
		},
		async stop() {
			await Promise.all((handlers.session_shutdown ?? []).map((h) => h({ reason: "quit" }, ctx)));
		},
	};
}
const counts = (list) => Object.fromEntries([...new Set(list)].sort().map((m) => [m, list.filter((x) => x === m).length]));
/** Backend with Sonnet raised to a regular member: ↓↓ to Sonnet, weight 1. */
const RAISE = ["↓", "↓", "1"];

test("this session only: the preview shows before and after, nothing is written, six new tasks start each model twice, the next session is back", async () => {
	const w = world();
	const b = await boot(w);
	assert.deepEqual(counts(await b.tasks("backend", 4)), { [NEON]: 2, [SOL]: 2 }, "before: Sol and Neon take turns, Sonnet is the backup");
	const s = await b.open("backend");
	s.press(...RAISE);
	assert.match(s.text(), /변경 전 before: 일반·고난도 Sol · Neon 1:1 \+ 예비 backup Sonnet/);
	assert.match(s.text(), /변경 후 after : 일반·고난도 Sol · Neon · Sonnet 5\.6 1:1:1/);
	assert.match(s.text(), /교대 비율은 일반·고난도 공통/);
	s.press("⏎");
	assert.match(s.text(), /이번 세션만 this session only/);
	assert.match(s.text(), /다음 새 작업부터 적용/);
	const checkTiming = () => {
		const screen = s.lines(80).join("");
		assert.match(screen, /다음 새 작업부터 적용 · 진행 중 작업 유지 · 이어 할 때 허용 후보 재확인/);
		assert.match(screen, /from the next new task; running tasks unchanged; resume rechecks model eligibility/);
		assert.doesNotMatch(screen, /이어 하기는 그대로|resumes are unchanged/);
	};
	checkTiming();
	s.press("⏎");
	assert.match(s.text(), /저장 확인 confirm/);
	checkTiming();
	assert.equal(fs.existsSync(w.file), false, "nothing is written before the final confirmation");
	s.press("⏎");
	assert.match(s.text(), /이번 세션의 다음 새 작업부터 적용됩니다\. 종료·세션 전환·재로딩 시 사라집니다/);
	s.press("⎋");
	await s.done;
	assert.equal(fs.existsSync(w.file), false, "a session change never reaches the disk");
	assert.deepEqual(counts(await b.tasks("backend", 6)), { [NEON]: 2, [SOL]: 2, [SONNET]: 2 });
	await b.stop();
	const next = await boot(w);
	assert.equal((await next.tasks("backend", 4)).includes(SONNET), false, "the next session uses the permanent setting");
});

test("this PC: written once with every other value kept, used by the next task at once and after a restart, then restored for that role only", async () => {
	const own = { keep: { a: [1] }, roles: { debugger: { effort: { rule: "fixed", value: "high" } } } };
	const w = world(own);
	const b = await boot(w);
	const s = await b.open("backend");
	s.press(...RAISE, "⏎", "↓", "⏎");
	assert.match(s.text(), /이 PC에 계속 keep on this PC/);
	s.press("⏎");
	assert.match(s.text(), /이 PC에 저장했습니다\. 다음 새 작업부터 적용됩니다/);
	assert.deepEqual(w.read(), { ...own, roles: { ...own.roles, backend: { hard: [ID.sol, ID.neon, ID.sonnet], other: [ID.sol, ID.neon, ID.sonnet], rotationOrder: [[ID.sol, 1], [ID.neon, 1], [ID.sonnet, 1]] } } });
	assert.deepEqual(w.names(), ["role-model-table.json", "xiegent-task.json"], "no temp or lock file is left");
	assert.deepEqual(counts(await b.tasks("backend", 6)), { [NEON]: 2, [SOL]: 2, [SONNET]: 2 }, "the same lead takes the change at once");
	await b.stop();
	const again = await boot(w);
	assert.deepEqual(counts(await again.tasks("backend", 6)), { [NEON]: 2, [SOL]: 2, [SONNET]: 2 }, "and it survives a restart");

	const r = await again.open("backend");
	r.press("⏎", "↓", "↓");
	assert.match(r.text(), /기본값 복원 restore default/);
	r.press("⏎", "⏎");
	assert.deepEqual(w.read(), own, "only the role's placement is gone");
	assert.deepEqual(counts(await again.tasks("backend", 6)), { [NEON]: 3, [SOL]: 3 }, "the shipped table is inherited again");
});

test("cancelling at every step leaves the file, the session and the rotation turns as they were; Esc at the top asks before dropping edits", async () => {
	const w = world();
	const b = await boot(w);
	const turns = () => JSON.stringify(globalThis[Symbol.for("xiegent.roleTurn.v1")] ?? null);
	const before = turns();
	const s = await b.open("backend");
	s.press(...RAISE, "⏎", "⏎");
	assert.match(s.text(), /저장 확인 confirm/);
	s.press("⎋");
	assert.match(s.text(), /저장 범위 save scope/);
	s.press("⎋");
	assert.match(s.text(), /편집 edit/);
	s.press("⎋");
	assert.match(s.text(), /역할별 모델 role models/);
	s.press("⎋");
	assert.match(s.text(), /수정 중인 내용을 버리고 닫을까요/);
	assert.equal(s.closed(), false);
	s.press("n");
	assert.match(s.text(), /↑↓ 이동 move/);
	s.press("⎋", "y");
	await s.done;
	assert.equal(fs.existsSync(w.file), false);
	assert.equal(turns(), before, "opening, previewing and cancelling take no turn");
	assert.equal((await b.tasks("backend", 4)).includes(SONNET), false);
});

test("a save after another window changed the file is a conflict: the other window's content stays, then a fresh review saves", async () => {
	const w = world({ keep: 1 });
	const b = await boot(w);
	const s = await b.open("backend");
	s.press(...RAISE, "⏎", "↓", "⏎");
	fs.writeFileSync(w.file, JSON.stringify({ keep: 2 }));
	s.press("⏎");
	assert.match(s.text(), /다른 창에서 설정이 바뀌어 저장하지 않았습니다/);
	assert.deepEqual(w.read(), { keep: 2 });
	s.press("⏎", "↓", "⏎", "⏎");
	assert.match(s.text(), /이 PC에 저장했습니다/);
	assert.equal(w.read().keep, 2);
	assert.deepEqual(w.read().roles.backend.rotationOrder, [[ID.sol, 1], [ID.neon, 1], [ID.sonnet, 1]]);
});

test("opening after another window edited the file says so and the next task already follows the new file", async () => {
	const w = world();
	const b = await boot(w);
	assert.deepEqual(counts(await b.tasks("backend", 2)), { [NEON]: 1, [SOL]: 1 });
	fs.writeFileSync(w.file, JSON.stringify({ roles: { backend: { hard: [ID.sonnet], other: [ID.sonnet], rotationOrder: [] } } }));
	assert.ok([SOL, NEON].includes((await b.tasks("backend", 1))[0]), "this lead still holds the old table until the screen is opened");
	const s = await b.open();
	assert.match(s.text(), /다른 창에서 설정이 바뀌어 다시 불러왔습니다/);
	assert.match(s.lines(100).find((l) => l.includes("백엔드")), /Sonnet 5\.6.*이 PC/);
	s.press("⎋");
	await s.done;
	assert.deepEqual(await b.tasks("backend", 3), [SONNET, SONNET, SONNET]);
});

test("list: personal role first, 40/80/120 columns and low heights never overflow, narrow rows stay readable", async () => {
	const w = world({ roles: { backend: { hard: [ID.sol], other: [ID.sol], rotationOrder: [] } } });
	const b = await boot(w);
	for (const rows of [24, 8, 5]) {
		const s = await b.open("", rows);
		for (const width of [40, 80, 120]) {
			const lines = s.lines(width);
			assert.ok(lines.length <= rows, `${lines.length} lines in ${rows} rows`);
			for (const l of lines) assert.ok(W(l) <= width, `"${l}" is ${W(l)} columns in ${width}`);
		}
		s.press("⎋");
		await s.done;
	}
	const s = await b.open();
	const wideRows = s.lines(120).filter((l) => /백엔드|디버거/.test(l));
	assert.match(wideRows[0], /백엔드.*Sol.*이 PC/);
	assert.match(wideRows[1], /디버거.*Sol · Neon.*기본/);
	assert.match(s.lines(120)[0], /12개 역할 · 개인 설정 1개/);
	assert.match(s.lines(40).find((l) => l.includes("백엔드")), /백엔드 +Sol +PC/);
	s.press("↓", "↓");
	assert.match(s.text(120), /제한 limits|일반·고난도 Sol/);
	s.press("⎋");
	await s.done;
});

test("only the terminal edits; elsewhere a short note, no screen", async () => {
	const w = world();
	const b = await boot(w, { hasUI: false });
	await b.open("backend");
	assert.equal(b.customCalls(), 0);
	assert.match(b.notes.join("\n"), /\/mapping은 터미널에서만 편집할 수 있습니다\. \/ \/mapping edits only in the terminal\./);
	const tui = await boot(w);
	await tui.open("nope");
	assert.equal(tui.customCalls(), 0, "an unknown role opens nothing");
	assert.match(tui.notes.join("\n"), /알 수 없는 역할입니다\. 사용법: \/mapping \[역할\]/);
});

test("safety: a mapped model without a login is skipped, the review stays independent, a task config still wins, and a role only gets its own models", async () => {
	// login: Neon is mapped in but its provider has no login, so it is never started
	const loginless = world({ roles: { backend: { hard: [ID.sol, ID.neon, ID.sonnet], other: [ID.sol, ID.neon, ID.sonnet], rotationOrder: [[ID.sol, 1], [ID.neon, 1], [ID.sonnet, 1]] } } });
	const noGoogle = await boot(loginless, { logins: ["anthropic", "openai", "commandcode"] });
	assert.deepEqual(counts(await noGoogle.tasks("backend", 4)), { [SOL]: 2, [SONNET]: 2 });
	// review independence: an Opus-only reviewer list cannot review an Opus implementation, while Opus + Astra reviews with Astra
	const onlyOpus = world({ roles: { reviewer: { hard: [ID.opus], other: [ID.opus], rotationOrder: [] } } });
	const r1 = await boot(onlyOpus);
	await assert.rejects(r1.tasks("reviewer", 1, { impl_model: OPUS }), /No usable reviewer/);
	assert.equal(spawns().filter((m) => m === OPUS).length, 0);
	const pair = world({ roles: { reviewer: { hard: [ID.opus, ID.astra], other: [ID.opus, ID.astra], rotationOrder: [[ID.opus, 1], [ID.astra, 1]] } } });
	const r2 = await boot(pair);
	assert.deepEqual(await r2.tasks("reviewer", 2, { impl_model: OPUS }), [ASTRA, ASTRA]);
	// a separate task config wins: the screen explains and opens no editor, the file is not touched
	const cfg = JSON.parse(SHIPPED_CONFIG);
	cfg.agents.backend = { model: SONNET, thinking: "medium" };
	const decided = world();
	const d = await boot(decided, { config: JSON.stringify(cfg) });
	const s = await d.open("backend");
	assert.match(s.text(), /별도 작업 설정이 이 역할을 정해서 바꾸지 않았습니다/);
	s.press("⏎");
	assert.doesNotMatch(s.text(), /백엔드 · backend 편집 edit/);
	assert.equal(fs.existsSync(decided.file), false);
	// the editor offers only the role's own models: a Claude-only role never lists Sol or Neon
	const sec = await (await boot(world())).open("security-reviewer");
	assert.doesNotMatch(sec.text(), /Sol|Neon|Astra/);
	assert.match(sec.text(), /Fable/);
});

test("a bad personal file is never overwritten and the screen says why", async () => {
	const w = world();
	fs.writeFileSync(w.file, "{ not json");
	const b = await boot(w);
	const s = await b.open("backend");
	s.press(...RAISE, "⏎", "↓", "⏎", "⏎");
	assert.match(s.text(), /개인 설정 JSON이 올바르지 않아 덮어쓰지 않았습니다/);
	assert.equal(fs.readFileSync(w.file, "utf8"), "{ not json");
	assert.deepEqual(w.names(), ["role-model-table.json", "xiegent-task.json"]);
});

test("regressions: restore/release confirm shows real target preview, session promotes to PC without edit, reviewer overlay blocks verifier", async () => {
	// 1) session placement (2:1) promotes to PC without editing, then restore confirm previews default (1:1 + backup)
	const w = world();
	const b = await boot(w);
	const s1 = await b.open("backend");
	s1.press("2", "⏎", "⏎", "⏎", "⎋"); // Sol 2 : Neon 1 for this session only
	await s1.done;
	assert.equal(fs.existsSync(w.file), false);

	const s2 = await b.open("backend");
	s2.press("⏎", "↓"); // scope -> keep on this PC (without editing)
	assert.doesNotMatch(s2.text(), /이 PC에 계속 keep on this PC \(변경 없음/);
	s2.press("↓"); // scope -> release session change previews base (1:1 + backup)
	assert.match(s2.text(), /변경 후 after : 일반·고난도 Sol · Neon 1:1 \+ 예비 backup Sonnet/);
	s2.press("↑", "⏎", "⏎", "⎋"); // confirm & save to PC
	await s2.done;
	assert.deepEqual(w.read().roles.backend.rotationOrder, [[ID.sol, 2], [ID.neon, 1]]);

	const s3 = await b.open("backend");
	s3.press("⏎", "↓", "↓", "⏎"); // scope -> restore default -> confirm
	assert.match(s3.text(), /저장 확인 confirm/);
	assert.match(s3.text(), /변경 전 before: 일반·고난도 Sol · Neon 2:1 \+ 예비 backup Sonnet/);
	assert.match(s3.text(), /변경 후 after : 일반·고난도 Sol · Neon 1:1 \+ 예비 backup Sonnet/);
	s3.press("⏎", "⎋");
	await s3.done;
	assert.equal("backend" in (w.read().roles ?? {}), false);

	// 2) separate task config overriding reviewer also marks verifier non-editable
	const cfg = JSON.parse(SHIPPED_CONFIG);
	cfg.agents.reviewer = { model: OPUS, thinking: "high" };
	const ov = world();
	const d = await boot(ov, { config: JSON.stringify(cfg) });
	const sv = await d.open("verifier");
	assert.match(sv.text(), /별도 작업 설정이 이 역할을 정해서 바꾸지 않았습니다/);
	sv.press("⎋");
	await sv.done;
});

test("UI review 5: an invalid draft still reaches restore, while saving it stays blocked", async () => {
	const keep = { effort: { rule: "fixed", value: "high" } };
	const w = world({ keep: 1, roles: { debugger: keep, backend: { hard: [ID.sonnet], other: [ID.sonnet], rotationOrder: [] } } });
	const b = await boot(w);
	const s = await b.open("backend");
	s.press(" ", "⏎"); // the only candidate removed: the list is empty
	assert.match(s.text(), /저장 범위 save scope/);
	assert.match(s.text(), /후보가 비어 있음/);
	assert.match(s.text(), /기본값 복원 restore default/);
	s.press("↑", "↑", "⏎"); // the disabled save-on-this-PC and session options do nothing
	assert.match(s.text(), /저장 범위 save scope/);
	assert.match(s.text(), /후보가 비어 있음/);
	s.press("↓", "↓", "⏎");
	assert.match(s.text(), /저장 확인 confirm/);
	s.press("⏎");
	assert.match(s.text(), /기본값으로 복원했습니다/);
	assert.deepEqual(w.read(), { keep: 1, roles: { debugger: keep } });
	s.press("⎋");
	await s.done;
});

test("UI review 6: entering a weight keeps the existing rotation order", async () => {
	const w = world({ roles: { backend: { hard: [ID.sol, ID.neon, ID.sonnet], other: [ID.sol, ID.neon, ID.sonnet], rotationOrder: [[ID.neon, 1], [ID.sol, 1]] } } });
	const b = await boot(w);
	const s = await b.open("backend");
	s.press("↓", "2"); // Neon 2
	assert.match(s.text(), /변경 전 before: 일반·고난도 Neon · Sol 1:1 \+ 예비 backup Sonnet/);
	assert.match(s.text(), /변경 후 after : 일반·고난도 Neon · Sol 2:1 \+ 예비 backup Sonnet/);
	s.press("⏎", "↓", "⏎", "⏎");
	assert.match(s.text(), /이 PC에 저장했습니다/);
	assert.deepEqual(w.read().roles.backend.rotationOrder, [[ID.neon, 2], [ID.sol, 1]]);
});

test("UI review 7: a save confirmation needs the before and after in view; 40x5 hides them, a bigger screen saves", async () => {
	const w = world();
	const b = await boot(w);
	const small = await b.open("backend", 5);
	small.press(...RAISE, "⏎", "↓", "⏎");
	assert.ok(small.lines(40).length <= 5);
	assert.match(small.text(40), /키우|enlarge/i);
	small.press("⏎");
	assert.equal(fs.existsSync(w.file), false, "nothing is saved while the change cannot be seen");
	small.press("⎋", "⎋", "⎋", "⎋", "y");
	await small.done;
	const clipped = await b.open("backend", 11);
	clipped.press(...RAISE, "⏎", "↓", "⏎");
	assert.match(clipped.text(40), /키우|enlarge/i);
	clipped.press("⏎");
	assert.equal(fs.existsSync(w.file), false, "nothing is saved while the effective time is clipped");
	clipped.press("⎋", "⎋", "⎋", "⎋", "y");
	await clipped.done;
	const big = await b.open("backend", 12);
	big.press(...RAISE, "⏎", "↓", "⏎");
	assert.match(big.text(40), /변경 전 before/);
	assert.match(big.text(40), /변경 후 after/);
	assert.match(big.lines(40).join(""), /이어 할 때 허용 후보 재확인 .*resume rechecks model eligibility/);
	big.press("⏎");
	assert.deepEqual(w.read().roles.backend.rotationOrder, [[ID.sol, 1], [ID.neon, 1], [ID.sonnet, 1]]);
	big.press("⎋");
	await big.done;
});

test("UI review 9: the verifier shows conditional candidates, never regular and backup, in every view", async () => {
	const b = await boot(world());
	const list = await b.open();
	for (const width of [40, 80, 120]) {
		const row = list.lines(width).find((l) => l.includes("검증자"));
		assert.match(row, /조건부/);
		assert.match(row, /Opus 5\.6/);
		assert.doesNotMatch(row, /예비|backup/);
	}
	list.press("↓", "↓", "↓", "↓");
	const lines = list.lines(100);
	const detail = lines[lines.findIndex((l) => l.includes("검증자 · verifier")) + 1];
	assert.match(detail, /일반·고난도 조건부 후보 conditional: Opus 5\.6 · Astra · Neon/);
	assert.doesNotMatch(detail, /예비|backup/);
	list.press("⎋");
	await list.done;
	const e = await b.open("verifier");
	assert.match(e.text(), /조건부 conditional/);
	assert.doesNotMatch(e.text(), /예비|backup|정규|regular/);
	e.press("↓", "↓", " ", "⏎"); // Neon removed
	for (const step of [() => {}, () => e.press("↓", "⏎")]) {
		step();
		assert.match(e.text(), /변경 전 before: 일반·고난도 조건부 후보 conditional: Opus 5\.6 · Astra · Neon/);
		assert.match(e.text(), /변경 후 after : 일반·고난도 조건부 후보 conditional: Opus 5\.6 · Astra$/m);
		assert.doesNotMatch(e.text(), /예비|backup|정규|regular/);
	}
	e.press("⎋", "⎋", "⎋", "⎋", "y");
	await e.done;
});

test("UI review: d on the last included candidate keeps the cursor on it", async () => {
	const s = await (await boot(world())).open("backend");
	const at = () => s.lines(100).find((l) => l.startsWith("›"));
	s.press("↓", "↓");
	assert.match(at(), /^›\s+3 Sonnet 5\.6/);
	s.press("d");
	assert.match(at(), /^›\s+3 Sonnet 5\.6/, "nothing below to swap with: the cursor stays and never lands on an addable model");
	s.press("u");
	assert.match(at(), /^›\s+2 Sonnet 5\.6/, "u moves the model and the cursor together");
	s.press("d");
	assert.match(at(), /^›\s+3 Sonnet 5\.6/);
	s.press("⎋", "⎋");
	await s.done;
});

test("English /mapping shows the same stage, scope, preview and explicit confirmation at terminal widths", async () => {
	const w = world();
	fs.writeFileSync(path.join(w.agentDir, "xiegent-ui.json"), JSON.stringify({ version: 1, language: "en" }));
	const b = await boot(w);
	const s = await b.open("backend");
	const checkWidth = () => {
		for (const width of [32, 60, 80, 100]) {
			const lines = s.lines(width);
			assert.ok(lines.every((line) => W(line) <= width));
			assert.doesNotMatch(lines.join(""), /[가-힣]/);
		}
	};
	checkWidth();
	s.press(...RAISE, "⏎");
	checkWidth();
	assert.match(s.text(), /this session only/);
	s.press("⏎");
	checkWidth();
	assert.match(s.text(), /Confirm save/);
	assert.match(s.text(), /Before: both stages Sol · Neon 1:1/);
	assert.match(s.text(), /After\s*: both stages Sol · Neon · Sonnet 5\.6 1:1:1/);
	assert.match(s.text(), /running tasks unchanged/);
	assert.equal(fs.existsSync(w.file), false);
	s.press("⏎");
	assert.match(s.text(), /Applies to this session's next new tasks/);
	s.press("⎋");
	await s.done;
	assert.equal(fs.existsSync(w.file), false);
	const bad = await b.open("not-a-role");
	await bad.done;
	assert.match(b.notes.at(-1), /Unknown role/);
	assert.doesNotMatch(b.notes.at(-1), /[가-힣]/);
	const handler = b.commands.mapping.handler;
	assert.doesNotMatch(b.commands.mapping.description, /[가-힣]/);
	fs.writeFileSync(path.join(w.agentDir, "xiegent-ui.json"), JSON.stringify({ version: 1, language: "ko" }));
	await b.start("reload");
	assert.doesNotMatch(b.commands.mapping.description, /[가-힣]/);
	await b.start("new");
	assert.match(b.commands.mapping.description, /역할별/);
	assert.equal(b.commands.mapping.handler, handler);
	await b.stop();
});
