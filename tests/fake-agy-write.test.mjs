// The fake agy for write/resume tests (tests/fake-agy-write.mjs): it must print the stream-json shapes of agy 1.5.21.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { makeFakeAgyWrite } from "./fake-agy-write.mjs";
import { tmpDir } from "./tmp.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ARGS = ["--input-format", "stream-json", "--output-format", "stream-json", "--mode", "accept-edits", "--model", "gemini-4-neon-medium"];
const userLine = (content) => JSON.stringify({ event: "user", message: { content } }) + "\n";

/** Runs the fake with env { PATH } only, like the child env of a later task. */
function run(fake, { args = ARGS, stdin = userLine("hi"), cwd } = {}) {
	const r = spawnSync(process.execPath, [fake.bin, ...args], { cwd, input: stdin, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
	const events = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
	return { ...r, events, result: events.at(-1)?.result };
}

function setup(name = "xg-fake-write-") {
	const dir = tmpDir(name);
	const work = path.join(dir, "work");
	fs.mkdirSync(work);
	return { dir, work, fake: makeFakeAgyWrite(dir) };
}

test("a plain turn prints init, step_update and result in the agy 1.5.21 shape", () => {
	const { fake, work } = setup();
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "A" } }], response: "wrote it" });
	const r = run(fake, { cwd: work });
	assert.equal(r.status, 0);
	const [init, ...rest] = r.events;
	assert.equal(init.event, "init");
	assert.match(init.conversation_id, UUID);
	assert.equal(init.init.model, "gemini-4-neon-medium");
	assert.equal(init.init.cwd, work);
	assert.equal(init.init.tools.length, 60);
	assert.equal(init.init.permission_mode, "accept-edits");
	const steps = rest.slice(0, -1);
	assert.ok(steps.length >= 1);
	for (const s of steps) {
		assert.equal(s.event, "step_update");
		assert.equal(s.step_update.conversation_id, init.conversation_id);
	}
	assert.equal(r.events.at(-1).event, "result");
	assert.deepEqual(Object.keys(r.result).sort(), ["conversation_id", "duration_seconds", "error", "finished_reason", "num_turns", "response", "status", "usage"]);
	assert.equal(r.result.status, "SUCCESS");
	assert.equal(r.result.response, "wrote it");
	assert.equal(r.result.num_turns, 1);
	assert.equal(r.result.conversation_id, init.conversation_id);
	assert.deepEqual(Object.keys(r.result.usage), ["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "total_tokens"]);
	assert.equal(fs.readFileSync(path.join(work, "a.txt"), "utf8"), "A");
});

test("the log records argv, cwd, sorted env names, task depth and the stdin message", () => {
	const { fake, work } = setup();
	const r = spawnSync(process.execPath, [fake.bin, ...ARGS], {
		cwd: work,
		input: userLine("hello"),
		encoding: "utf8",
		env: { PATH: process.env.PATH ?? "", PI_TASK_DEPTH: "2", ZED: "1" },
	});
	assert.equal(r.status, 0);
	const [line] = fake.readLog();
	assert.deepEqual(line.argv, ARGS);
	assert.equal(line.cwd, work);
	assert.equal(line.depth, "2");
	assert.equal(line.stdinContent, "hello");
	assert.deepEqual(line.envKeys, [...line.envKeys].sort());
	assert.ok(line.envKeys.includes("ZED") && line.envKeys.includes("PI_TASK_DEPTH"));
	assert.equal(run(fake, { cwd: work }).status, 0);
	assert.equal(fake.readLog().length, 2);
	assert.equal(fake.readLog()[1].depth, null);
});

test("denied actions come with status SUCCESS, the way agy reports a headless auto-denial", () => {
	const { fake, work } = setup();
	fake.setPlan({ denied: [{ action: "write_file", display_name: "Edit" }], stderr: "headless: request denied automatically\n" });
	const r = run(fake, { cwd: work });
	assert.equal(r.result.status, "SUCCESS");
	assert.deepEqual(r.result.denied_actions, [{ action: "write_file", display_name: "Edit" }]);
	assert.match(r.stderr, /denied automatically/);
	const ok = setup();
	assert.equal(run(ok.fake, { cwd: ok.work }).result.denied_actions, undefined);
});

test("plan status, exitCode and a custom conversation id are used", () => {
	const { fake, work } = setup();
	const id = "d5c43c98-6a32-4056-8320-1e4ac34ad344";
	fake.setPlan({ status: "ERROR", exitCode: 3, conversationId: id });
	const r = run(fake, { cwd: work });
	assert.equal(r.status, 3);
	assert.equal(r.result.status, "ERROR");
	assert.equal(r.result.conversation_id, id);
	assert.deepEqual(fake.readState(), { [id]: 1 });
});

test("delayMs holds the result back", () => {
	const { fake, work } = setup();
	fake.setPlan({ delayMs: 400 });
	const t0 = Date.now();
	assert.equal(run(fake, { cwd: work }).status, 0);
	assert.ok(Date.now() - t0 >= 380);
});

test("--conversation resumes the same id and num_turns grows 1 -> 2", () => {
	const { fake, work } = setup();
	const first = run(fake, { cwd: work });
	const id = first.result.conversation_id;
	assert.equal(first.result.num_turns, 1);
	const second = run(fake, { cwd: work, args: [...ARGS, "--conversation", id] });
	assert.equal(second.status, 0);
	assert.equal(second.events[0].conversation_id, id);
	assert.equal(second.result.conversation_id, id);
	assert.equal(second.result.num_turns, 2);
	assert.deepEqual(fake.readState(), { [id]: 2 });
	assert.deepEqual(fake.readLog()[1].argv.slice(-2), ["--conversation", id]);
});

test("an unknown --conversation id gives exit 1 and one ERROR result with no init", () => {
	const { fake, work } = setup();
	const r = run(fake, { cwd: work, args: [...ARGS, "--conversation", "bogus-id-0000"] });
	assert.equal(r.status, 1);
	assert.equal(r.events.length, 1);
	assert.equal(r.events[0].event, "result");
	assert.equal(r.result.conversation_id, "bogus-id-0000");
	assert.equal(r.result.status, "ERROR");
	assert.equal(r.result.response, "");
	assert.equal(r.result.error, 'conversation "bogus-id-0000" not found');
	assert.equal(r.result.num_turns, 0);
	assert.deepEqual(fake.readState(), {});
});

test("a --conversation value that starts with a dash, or is missing, is not found and runs no action", () => {
	const { fake, work } = setup();
	fake.setPlan({ actions: [{ write: { path: "x.txt", content: "x" } }] });
	for (const args of [[...ARGS, "--conversation", "--model"], [...ARGS, "--conversation"]]) {
		const r = run(fake, { cwd: work, args });
		assert.equal(r.status, 1);
		assert.equal(r.result.status, "ERROR");
		assert.match(r.result.error, /not found/);
	}
	assert.equal(fs.existsSync(path.join(work, "x.txt")), false);
});

test("empty or non-JSON stdin gives an ERROR result and writes nothing", () => {
	const { fake, work } = setup();
	fake.setPlan({ actions: [{ write: { path: "x.txt", content: "x" } }] });
	for (const stdin of ["", "not json\n", '{"event":"user"}\n', userLine("")]) {
		const r = run(fake, { cwd: work, stdin });
		assert.equal(r.status, 1, JSON.stringify(stdin));
		assert.equal(r.events.length, 1);
		assert.equal(r.result.status, "ERROR");
	}
	assert.equal(fs.existsSync(path.join(work, "x.txt")), false);
	assert.equal(fake.readLog().length, 4);
});

test("a missing plan.json is a successful turn that changes nothing", () => {
	const { fake, work } = setup();
	const r = run(fake, { cwd: work });
	assert.equal(r.status, 0);
	assert.equal(r.result.status, "SUCCESS");
	assert.deepEqual(fs.readdirSync(work), []);
});

test("a relative write lands in cwd, with spaces and Korean in the path", () => {
	const { fake, dir } = setup();
	const work = path.join(dir, "작업 폴더");
	fs.mkdirSync(work);
	fake.setPlan({ actions: [{ write: { path: "하위 폴더/파일 이름.txt", content: "내용" } }] });
	const r = run(fake, { cwd: work });
	assert.equal(r.status, 0);
	assert.equal(fs.readFileSync(path.join(work, "하위 폴더", "파일 이름.txt"), "utf8"), "내용");
	assert.equal(fake.readLog()[0].cwd, work);
});

test("an absolute write really lands outside cwd, to reproduce a child that broke the rule", () => {
	const { fake, work, dir } = setup();
	const outside = path.join(dir, "outside dir", "evil.txt");
	fake.setPlan({ actions: [{ write: { path: outside, content: "evil" } }] });
	const r = run(fake, { cwd: work });
	assert.equal(r.result.status, "SUCCESS");
	assert.equal(fs.readFileSync(outside, "utf8"), "evil");
	assert.deepEqual(fs.readdirSync(work), []);
});

test("a relative path through a link (folder or file) that leads outside cwd is refused before any write", () => {
	const { fake, work, dir } = setup();
	const outside = path.join(dir, "outside");
	fs.mkdirSync(outside);
	fs.writeFileSync(path.join(outside, "victim.txt"), "keep");
	// A junction on Windows (no admin right needed), a directory symlink elsewhere.
	fs.symlinkSync(outside, path.join(work, "linked"), process.platform === "win32" ? "junction" : "dir");
	const cases = ["linked/victim.txt", "linked/new.txt"];
	let fileLink = false;
	try {
		fs.symlinkSync(path.join(outside, "victim.txt"), path.join(work, "file-link.txt"), "file");
		fileLink = true;
		cases.push("file-link.txt");
	} catch {
		// A file symlink needs developer mode or admin on Windows; the folder link above still covers the escape.
	}
	for (const p of cases) {
		fake.setPlan({ actions: [{ write: { path: "ok.txt", content: "x" } }, { write: { path: p, content: "overwritten" } }] });
		const r = run(fake, { cwd: work });
		assert.equal(r.status, 1, p);
		assert.equal(r.events.length, 1, p);
		assert.match(r.result.error, /escapes cwd through a link/, p);
	}
	assert.equal(fs.readFileSync(path.join(outside, "victim.txt"), "utf8"), "keep");
	assert.deepEqual(fs.readdirSync(outside).sort(), ["victim.txt"]);
	assert.deepEqual(fs.readdirSync(work).sort(), fileLink ? ["file-link.txt", "linked"] : ["linked"], "ok.txt is not written either");
	// Control: a plain subfolder inside cwd is still fine.
	fake.setPlan({ actions: [{ write: { path: "sub/deep/a.txt", content: "A" } }] });
	assert.equal(run(fake, { cwd: work }).status, 0);
	assert.equal(fs.readFileSync(path.join(work, "sub", "deep", "a.txt"), "utf8"), "A");
});

test("a relative path that escapes cwd is refused before any write", () => {
	const { fake, work, dir } = setup();
	fs.writeFileSync(path.join(dir, "victim.txt"), "keep");
	for (const p of ["../victim.txt", "sub/../../victim.txt", ".."]) {
		fake.setPlan({ actions: [{ write: { path: "ok.txt", content: "x" } }, { write: { path: p, content: "overwritten" } }] });
		const r = run(fake, { cwd: work });
		assert.equal(r.status, 1, p);
		assert.equal(r.events.length, 1);
		assert.match(r.result.error, /escapes cwd/);
	}
	assert.equal(fs.readFileSync(path.join(dir, "victim.txt"), "utf8"), "keep");
	assert.deepEqual(fs.readdirSync(work), []);
});

test("a turn without writes still streams a step_update with the same conversation id", () => {
	const { fake, work } = setup();
	fake.setPlan({ denied: [{ action: "write_file", display_name: "Edit" }] });
	const r = run(fake, { cwd: work });
	assert.deepEqual(r.events.map((e) => e.event), ["init", "step_update", "result"]);
	assert.equal(r.events[1].step_update.conversation_id, r.events[0].conversation_id);
});

test("a relative dir works when the fake runs from another cwd (usage.json sits next to the script)", () => {
	const base = tmpDir("xg-fake-rel-");
	const prev = process.cwd();
	process.chdir(base);
	try {
		const fake = makeFakeAgyWrite("fixture");
		assert.ok(path.isAbsolute(fake.bin));
		fs.writeFileSync(path.join(base, "fixture", "usage.json"), '{"custom":true}');
		const other = path.join(base, "elsewhere");
		fs.mkdirSync(other);
		const r = spawnSync(process.execPath, [fake.bin, "-p", "/usage"], { cwd: other, input: "", encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
		assert.equal(r.stdout, '{"custom":true}');
		fake.setPlan({ response: "rel" });
		assert.equal(run(fake, { cwd: other }).result.response, "rel");
	} finally {
		process.chdir(prev);
	}
});

test("-p /usage prints the usage JSON only: no log, no state, no stream events", () => {
	const { fake, work, dir } = setup();
	const r = spawnSync(process.execPath, [fake.bin, "-p", "/usage"], { cwd: work, input: "", encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
	assert.equal(r.status, 0);
	const groups = JSON.parse(r.stdout).command.data.groups;
	assert.equal(groups.length, 2);
	assert.equal(fake.readLog().length, 0);
	assert.deepEqual(fake.readState(), {});
	fs.writeFileSync(path.join(dir, "usage.json"), '{"custom":true}');
	const again = spawnSync(process.execPath, [fake.bin, "-p", "/usage"], { cwd: work, input: "", encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
	assert.equal(again.stdout, '{"custom":true}');
});
