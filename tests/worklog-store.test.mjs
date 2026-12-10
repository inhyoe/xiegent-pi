// R1 worklog storage: appendWorklog (store seam, fixed `now` argument) and the
// real memory tool via the extension factory. Real git in a temp memory home.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { appendWorklog, ensureRepo, projectId, searchNotes } from "../extensions/xiegent-memory/store.ts";
import { CONSENT_STATE_KEY } from "../extensions/xiegent-memory/consent.ts";
import { tmpDir } from "./tmp.mjs";

const ENV_KEYS = ["PI_TASK_DEPTH", "PI_CODING_AGENT_DIR", "XIEGENT_MEMORY_HOME", "XIEGENT_MEMORY_CONSENT"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	delete globalThis[CONSENT_STATE_KEY];
	delete globalThis[Symbol.for("xiegent.memory")];
});

const pad = (n) => String(n).padStart(2, "0");
function offsetStr(d) {
	const m = -d.getTimezoneOffset();
	return `${m < 0 ? "-" : "+"}${pad(Math.trunc(Math.abs(m) / 60))}:${pad(Math.abs(m) % 60)}`;
}
const monthOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
const commitCount = (home) => Number(execFileSync("git", ["-C", home, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim());

function setup() {
	const home = path.join(tmpDir("xworklog-"), "memory");
	fs.mkdirSync(home, { recursive: true });
	ensureRepo(home);
	const cwd = tmpDir("xworklog-cwd-");
	const readMonth = (month) => fs.readFileSync(path.join(home, "projects", projectId(cwd), "worklog", `${month}.md`), "utf8");
	return { home, cwd, readMonth };
}

function memoryTool(home, cwd) {
	const agentDir = tmpDir("xworklog-agent-");
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));
	process.env.XIEGENT_MEMORY_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = "0";
	delete process.env.XIEGENT_MEMORY_CONSENT;
	const tools = new Map();
	xiegentMemory({ on: () => () => {}, registerTool: (t) => tools.set(t.name, t), registerCommand: () => {}, sendMessage: () => {}, sendUserMessage: () => {} });
	const tool = tools.get("memory");
	assert.ok(tool);
	const ctx = { cwd, hasUI: false, ui: { notify: () => {}, confirm: async () => true }, sessionManager: { getBranch: () => [], getSessionId: () => "s1", getSessionFile: () => undefined } };
	return { tool, call: (args) => tool.execute("c1", args, undefined, undefined, ctx) };
}
const textOf = (res) => res.content.map((c) => c.text ?? "").join("");

test("R1-a: appendWorklog creates the month file with a local-time heading and one commit", async () => {
	const { home, cwd, readMonth } = setup();
	const now = new Date(2026, 10, 24, 13, 17);
	const before = commitCount(home);
	const { commit, rel } = await appendWorklog(home, cwd, "- 요청: X", now);
	assert.ok(commit);
	assert.equal(rel, `projects/${projectId(cwd)}/worklog/2026-11.md`);
	const body = readMonth("2026-11");
	assert.ok(body.startsWith("# 작업 기록 2026-11"));
	assert.ok(body.endsWith(`## 2026-11-24 13:17 (${offsetStr(now)})\n- 요청: X\n`));
	assert.equal(commitCount(home), before + 1);
});

test("R1-b: a local December 1 00:05 write goes to 2026-12.md and leaves November alone", async () => {
	const { home, cwd, readMonth } = setup();
	await appendWorklog(home, cwd, "november entry", new Date(2026, 10, 30, 23, 59));
	const nov = readMonth("2026-11");
	await appendWorklog(home, cwd, "december entry", new Date(2026, 11, 1, 0, 5));
	assert.match(readMonth("2026-12"), /december entry/);
	assert.equal(readMonth("2026-11"), nov);
});

test("R1-c: two concurrent appends both survive", async () => {
	const { home, cwd, readMonth } = setup();
	const now = new Date(2026, 10, 24, 9, 0);
	await Promise.all([appendWorklog(home, cwd, "first concurrent", now), appendWorklog(home, cwd, "second concurrent", now)]);
	const body = readMonth("2026-11");
	assert.match(body, /first concurrent/);
	assert.match(body, /second concurrent/);
});

test("R1-d: a secret-shaped text is refused and changes neither file nor commits", async () => {
	const { home, cwd } = setup();
	const before = commitCount(home);
	const secret = `${"s"}${"k-"}${"AbCdEf1234567890".repeat(3)}`;
	await assert.rejects(appendWorklog(home, cwd, `key ${secret}`, new Date(2026, 10, 24)), /secret screen/);
	assert.equal(commitCount(home), before);
	assert.equal(fs.existsSync(path.join(home, "projects", projectId(cwd), "worklog", "2026-11.md")), false);
});

test("R1.5: control chars are stripped, heading lines are defused, 1501 code points are cut", async () => {
	const { home, cwd, readMonth } = setup();
	const dirty = `  a${String.fromCharCode(0)}b${String.fromCharCode(27)}c\rd\n## 가짜\n# 제목  `;
	await appendWorklog(home, cwd, dirty, new Date(2026, 10, 24, 10, 0));
	const body = readMonth("2026-11");
	assert.match(body, /\nabcd\n ## 가짜\n # 제목\n$/);
	await assert.rejects(appendWorklog(home, cwd, "   ", new Date(2026, 10, 24)), /xiegent-memory:/);
	await assert.rejects(appendWorklog(home, cwd, "", new Date(2026, 10, 24)), /xiegent-memory:/);

	await appendWorklog(home, cwd, "😀".repeat(1501), new Date(2026, 10, 24, 11, 0));
	const cut = readMonth("2026-11");
	assert.ok(cut.endsWith("…(truncated)\n"));
	assert.equal([...cut].filter((c) => c === "😀").length, 1500);
});

test("R1-g: worklog text does not appear in memory search", async () => {
	const { home, cwd } = setup();
	await appendWorklog(home, cwd, "평범한단어xyz123", new Date(2026, 10, 24));
	assert.deepEqual(searchNotes(home, "평범한단어xyz123", cwd), []);
});

test("R1 tool: add/read/replace through the memory tool; missing month reads (no entries)", async () => {
	const { home, cwd, readMonth } = setup();
	const { call } = memoryTool(home, cwd);
	const now = new Date();
	const month = monthOf(now);
	assert.equal(textOf(await call({ action: "read", scope: "project", target: "worklog/1999-01.md" })), "(no entries)");
	const saved = await call({ action: "add", scope: "project", target: "worklog", text: "- 요청: 도구로 기록" });
	assert.match(textOf(saved), /Saved to project worklog \(commit /);
	const read = textOf(await call({ action: "read", scope: "project", target: `worklog/${month}.md` }));
	assert.equal(read, readMonth(month));
	assert.match(read, /- 요청: 도구로 기록/);
	await call({ action: "replace", scope: "project", target: `worklog/${month}.md`, old: "도구로 기록", text: "고친 기록" });
	assert.match(readMonth(month), /고친 기록/);
	await assert.rejects(
		call({ action: "replace", scope: "project", target: `worklog/${month}.md`, old: "없는 문장", text: "x" }),
		/occurs 0 times/,
	);
});

test("R1.3 replace: a correction may keep its own heading but cannot add a new heading or control chars", async () => {
	const { home, cwd, readMonth } = setup();
	const { call } = memoryTool(home, cwd);
	const month = monthOf(new Date());
	await call({ action: "add", scope: "project", target: "worklog", text: "- 요청: 원래 기록" });
	const heading = readMonth(month).split("\n").find((l) => l.startsWith("## "));
	assert.ok(heading);
	const old = `${heading}\n- 요청: 원래 기록`;
	const text = `${heading}\n- 요청: 고${String.fromCharCode(0)}친 기록\n## 2099-01-01 00:00 (+00:00)\n# 가짜 제목`;
	await call({ action: "replace", scope: "project", target: `worklog/${month}.md`, old, text });
	const body = readMonth(month);
	assert.ok(body.includes(`\n${heading}\n- 요청: 고친 기록\n ## 2099-01-01 00:00 (+00:00)\n # 가짜 제목\n`), body);
	assert.equal(body.split("\n").filter((l) => l.startsWith("## ")).length, 1);
});

test("R1-e: remove, global, and malformed worklog targets get the R1.3 error and write nothing outside", async () => {
	const { home, cwd } = setup();
	const { call } = memoryTool(home, cwd);
	const err = /xiegent-memory: worklog takes add \(target worklog\), read and replace \(target worklog\/<YYYY-MM>\.md\) in project scope only/;
	const before = commitCount(home);
	for (const args of [
		{ action: "remove", scope: "project", target: "worklog/2026-11.md", old: "x" },
		{ action: "add", scope: "global", target: "worklog", text: "x" },
		{ action: "read", scope: "global", target: "worklog/2026-11.md" },
		{ action: "read", scope: "project", target: "worklog/2026-13.md" },
		{ action: "read", scope: "project", target: "worklog/2026-1.md" },
		{ action: "replace", scope: "project", target: "worklog/2026-13.md", old: "x", text: "y" },
		{ action: "add", scope: "project", target: "worklog/../rules.md", text: "escape" },
		{ action: "add", scope: "project", target: "WORKLOG", text: "x" },
		{ action: "add", scope: "project", target: "worklog/2026-11.md", text: "x" },
		{ action: "read", scope: "project", target: "worklog" },
	]) {
		await assert.rejects(call(args), err, JSON.stringify(args));
	}
	assert.equal(commitCount(home), before);
	assert.equal(fs.existsSync(path.join(home, "projects", projectId(cwd), "rules.md")), false);
});

test("W1: the memory tool description names the four worklog lines in order and keeps the R1.8 sentence", async () => {
	const { home, cwd } = setup();
	const { tool } = memoryTool(home, cwd);
	const desc = String(tool.description);
	const shape = 'A worklog entry is four bullet lines in this order: "- 요청: …", "- 한 일: …", "- 결과: …", "- 남은 일: …".';
	const at = desc.indexOf(shape);
	assert.notEqual(at, -1, "the shape sentence is missing");
	assert.ok(desc.includes("target worklog (project scope): add appends one entry of finished work"), "the R1.8 sentence is missing");
	const pieces = ["- 요청:", "- 한 일:", "- 결과:", "- 남은 일:"];
	const positions = pieces.map((p) => desc.indexOf(p, at));
	assert.deepEqual(positions, [...positions].sort((a, b) => a - b), desc);
	assert.ok(positions.every((p) => p > at), "a bullet line is named before the shape sentence");
});
