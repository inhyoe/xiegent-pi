// Design gate: approvals typed in Telegram arrive as extension-sourced input
// ("[telegram] <message>\n\n[time] ..."). Only the first line of such a turn
// counts, and it must equal a phrase exactly; any other extension input stays ignored.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import registerGate from "../extensions/xiegent-guard/design-gate/index.ts";

const KEYS = ["HOME", "XIEGENT_DESIGN_GATE", "PI_TASK_DEPTH", "XIEGENT_DESIGN_APPROVAL"];
const saved = {};
beforeEach(() => {
	for (const k of KEYS) saved[k] = process.env[k];
});
afterEach(() => {
	for (const k of KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
});

function setup() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "dg-tg-"));
	fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(root, ".pi", "design-gate.json"), JSON.stringify({ paths: ["lib/presentation/**"] }));
	process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dg-tg-home-"));
	delete process.env.XIEGENT_DESIGN_GATE;
	delete process.env.PI_TASK_DEPTH;
	delete process.env.XIEGENT_DESIGN_APPROVAL;
	const handlers = {};
	registerGate({ on: (name, fn) => (handlers[name] = fn) });
	const edit = () =>
		handlers.tool_call({ toolName: "edit", input: { path: "lib/presentation/views/home.dart" } }, { cwd: root });
	const send = (text) => handlers.input({ text, source: "extension" }, { cwd: root });
	return { edit, send };
}

const turn = (line) => `[telegram] ${line}\n\n[time] 2026-10-25 22:12:34 Asia/Tokyo\n\n[korean-only] note`;

test("telegram turn whose first line is the skip phrase unlocks", async () => {
	const { edit, send } = setup();
	assert.equal((await edit()).block, true);
	await send(turn("디자인 생략"));
	assert.equal(await edit(), undefined);
});

test("telegram turn whose first line is the approve phrase unlocks", async () => {
	const { edit, send } = setup();
	await send(turn("  디자인 승인  "));
	assert.equal(await edit(), undefined);
});

test("phrase must be the whole first line, not part of it", async () => {
	for (const line of ["디자인 생략 해줘", "B방식, 디자인 승인", "디바닌 생략", "디자인"]) {
		const { edit, send } = setup();
		await send(turn(line));
		assert.equal((await edit()).block, true, line);
	}
});

test("phrase on a later line (quoted reply, notes) does not count", async () => {
	const { edit, send } = setup();
	await send("[telegram] 이거 해\n\n> 디자인 승인\n[korean-only] 디자인 승인");
	assert.equal((await edit()).block, true);
});

test("extension input without the telegram prefix stays ignored", async () => {
	for (const text of ["디자인 승인", "telegram 디자인 승인", " [telegram] 디자인 승인", "[Telegram] 디자인 승인"]) {
		const { edit, send } = setup();
		await send(text);
		assert.equal((await edit()).block, true, text);
	}
});
