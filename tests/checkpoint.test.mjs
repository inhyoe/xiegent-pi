// Tests for extensions/xiegent-checkpoint: the extension keeps the original bytes of a file the
// edit/write tools are about to change, per user turn, and /rewind puts them back.
// Every case drives the REAL extension factory through a fake pi (so a regression in wiring fails
// behaviourally) against real temp directories: a temp cwd for the project, a temp $HOME so the
// store lands under `<home>/.pi/agent/xiegent-checkpoints` instead of the real home.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import xiegentCheckpoint, { BASH_NOTICE } from "../extensions/xiegent-checkpoint/index.ts";
import { STORE_ENV, TURN_ENV, MAX_BYTES, checkpointRoot, cleanupStores } from "../extensions/xiegent-checkpoint/checkpoint.ts";
import { tmpDir } from "./tmp.mjs";

const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, [STORE_ENV]: process.env[STORE_ENV], [TURN_ENV]: process.env[TURN_ENV], PI_TASK_DEPTH: process.env.PI_TASK_DEPTH, XIEGENT_CHECKPOINT: process.env.XIEGENT_CHECKPOINT };

/** A temp home (so the store is not the real one) plus a temp project cwd. */
function sandbox() {
	// `os.homedir()` reads HOME on POSIX and USERPROFILE on Windows.
	const home = tmpDir("ckhome-");
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	delete process.env[STORE_ENV];
	delete process.env[TURN_ENV];
	process.env.PI_TASK_DEPTH = "0";
	delete process.env.XIEGENT_CHECKPOINT;
	return { home, root: checkpointRoot(), cwd: tmpDir("ckproj-") };
}

afterEach(() => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

/**
 * Wires the real extension on a fake pi and returns the recorded handlers plus a `ctx` for one
 * session. `confirm` answers the /rewind question (default yes).
 */
function session(extension, { cwd, confirm = true }) {
	const handlers = new Map();
	const commands = {};
	const notices = [];
	const confirms = [];
	const pi = {
		on: (name, handler) => {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
			return () => {};
		},
		registerCommand: (name, spec) => {
			commands[name] = spec;
		},
	};
	const ctx = {
		cwd,
		hasUI: true,
		sessionManager: { getSessionId: () => "sess-1" },
		ui: {
			notify: (text, level) => notices.push({ text: String(text), level }),
			confirm: async (title, body) => {
				confirms.push({ title: String(title), body: String(body) });
				return confirm;
			},
		},
	};
	extension(pi);
	const fire = async (name, event = {}) => {
		for (const handler of handlers.get(name) ?? []) await handler({ type: name, ...event }, ctx);
	};
	return { ctx, fire, commands, notices, confirms, last: () => notices.at(-1)?.text ?? "" };
}

/** One user prompt: records the turn, exactly as pi does before the agent runs. */
const prompt = (s, text) => s.fire("before_agent_start", { messageType: "user", prompt: text });

/**
 * One edit/write tool call, in pi's order: `tool_call` fires before the tool runs, `tool_result`
 * after it succeeded. `write` is the tool's own effect and runs in between.
 */
async function tool(s, { tool = "edit", file, write }) {
	await s.fire("tool_call", { toolName: tool, toolCallId: "c1", input: { path: file } });
	write?.();
	await s.fire("tool_result", { toolName: tool, toolCallId: "c1", isError: false, input: { path: file }, content: [] });
}

const read = (file) => fs.readFileSync(file, "utf8");
const write = (file, text) => fs.writeFileSync(file, text);

test("edit then rewind restores the bytes the file had before the turn", async () => {
	const { cwd } = sandbox();
	const file = path.join(cwd, "a.txt");
	write(file, "original\n");
	const s = session(xiegentCheckpoint, { cwd });
	await s.fire("session_start");
	await prompt(s, "change a.txt");
	await tool(s, { file, write: () => write(file, "changed\n") });
	assert.equal(read(file), "changed\n");

	await s.commands.rewind.handler("1", s.ctx);
	assert.equal(read(file), "original\n");
	assert.match(s.last(), /1 restored/);
	assert.ok(s.last().includes(path.basename(file)), "the report names the restored file");
	assert.ok(s.last().includes(BASH_NOTICE), "the report says bash changes are not rewound");
});

test("rewind deletes a file the write tool created", async () => {
	const { cwd } = sandbox();
	const file = path.join(cwd, "new", "created.txt");
	const s = session(xiegentCheckpoint, { cwd });
	await s.fire("session_start");
	await prompt(s, "create the file");
	await tool(s, {
		tool: "write",
		file,
		write: () => {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			write(file, "brand new\n");
		},
	});
	assert.ok(fs.existsSync(file));

	await s.commands.rewind.handler("1", s.ctx);
	assert.equal(fs.existsSync(file), false, "the file did not exist before the turn, so it is deleted");
	assert.match(s.last(), /1 deleted/);
});

test("a file changed outside the tools after the edit is skipped, not overwritten", async () => {
	const { cwd } = sandbox();
	const file = path.join(cwd, "b.txt");
	write(file, "original\n");
	const s = session(xiegentCheckpoint, { cwd });
	await s.fire("session_start");
	await prompt(s, "change b.txt");
	await tool(s, { file, write: () => write(file, "from tool\n") });
	// Something other than the tools wrote the file since (a bash command, another editor).
	write(file, "from bash\n");

	await s.commands.rewind.handler("1", s.ctx);
	assert.equal(read(file), "from bash\n", "content changed outside the tools is left alone");
	assert.match(s.last(), /no file the tools changed at or after that turn can be restored/);
	assert.match(s.last(), /b\.txt skipped — changed outside tools since/);
	assert.ok(s.last().includes(BASH_NOTICE));
});

test("rewind 2 restores the turn-2 original of a file edited in turns 2 and 3", async () => {
	const { cwd } = sandbox();
	const file = path.join(cwd, "c.txt");
	write(file, "turn 1\n");
	const s = session(xiegentCheckpoint, { cwd });
	await s.fire("session_start");

	await prompt(s, "first change");
	await tool(s, { file, write: () => write(file, "after turn 1\n") });
	await prompt(s, "second change");
	await tool(s, { file, write: () => write(file, "after turn 2\n") });
	await prompt(s, "third change");
	await tool(s, { file, write: () => write(file, "after turn 3\n") });
	assert.equal(read(file), "after turn 3\n");

	// The earliest backup at or after turn 2 is the state after turn 1, taken when turn 2 edited it.
	await s.commands.rewind.handler("2", s.ctx);
	assert.equal(read(file), "after turn 1\n");
	assert.match(s.last(), /restored \(turn 2\)/);
});

test("a child process's backups are restored by the lead", async () => {
	const { cwd } = sandbox();
	const file = path.join(cwd, "d.txt");
	write(file, "before child\n");
	const lead = session(xiegentCheckpoint, { cwd });
	await lead.fire("session_start");
	await prompt(lead, "delegate the change");
	const store = process.env[STORE_ENV];
	assert.ok(store && fs.existsSync(store), "the lead created the store");

	// A child: a second extension instance at PI_TASK_DEPTH 1 in the same process, reading the two
	// variables the lead exported (xiegent-task passes process.env to the child).
	process.env.PI_TASK_DEPTH = "1";
	const child = session(xiegentCheckpoint, { cwd });
	await child.fire("session_start");
	assert.equal(process.env[STORE_ENV], store, "the child keeps the lead's store");
	assert.equal(child.commands.rewind, undefined, "children do not register /rewind");
	await tool(child, { tool: "write", file, write: () => write(file, "after child\n") });
	process.env.PI_TASK_DEPTH = "0";

	await lead.commands.rewind.handler("1", lead.ctx);
	assert.equal(read(file), "before child\n");
	assert.match(lead.last(), /1 restored/);
});

test("a file larger than 5MB is skipped, warned about once, and never restored", async () => {
	const { cwd } = sandbox();
	const file = path.join(cwd, "big.bin");
	write(file, Buffer.alloc(MAX_BYTES + 1, 0x61));
	const s = session(xiegentCheckpoint, { cwd });
	await s.fire("session_start");
	await prompt(s, "grow the file");
	await s.fire("tool_call", { toolName: "edit", toolCallId: "c1", input: { path: file } });
	write(file, "small now\n");
	await s.fire("tool_result", { toolName: "edit", toolCallId: "c1", isError: false, input: { path: file }, content: [] });
	const warnings = s.notices.filter((n) => n.level === "warning");
	assert.equal(warnings.length, 1, "one warning for the oversized file");
	assert.match(warnings[0].text, /5MB/);

	await s.commands.rewind.handler("1", s.ctx);
	assert.equal(read(file), "small now\n", "the oversized file was never backed up, so it is left alone");
	assert.match(s.last(), /no file the tools changed/);
});

test("stores older than 7 days are deleted at startup, newer ones kept", async () => {
	const { root } = sandbox();
	const stale = path.join(root, "stale-store");
	const fresh = path.join(root, "fresh-store");
	for (const dir of [stale, fresh]) {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "backups.jsonl"), "");
	}
	const old = new Date(Date.now() - 8 * 86_400_000);
	fs.utimesSync(stale, old, old);

	assert.equal(cleanupStores(root), 1);
	assert.equal(fs.existsSync(stale), false, "the 8-day-old store is gone");
	assert.equal(fs.existsSync(fresh), true, "the fresh store stays");

	// The extension runs the same cleanup on session start.
	const again = path.join(root, "also-stale");
	fs.mkdirSync(again, { recursive: true });
	fs.utimesSync(again, old, old);
	const s = session(xiegentCheckpoint, { cwd: path.join(root, "project") });
	await s.fire("session_start");
	assert.equal(fs.existsSync(again), false, "session start cleans up old stores too");
	assert.equal(fs.existsSync(fresh), true);
});

test("XIEGENT_CHECKPOINT=off registers nothing and records nothing", async () => {
	const { cwd, root } = sandbox();
	process.env.XIEGENT_CHECKPOINT = "off";
	const s = session(xiegentCheckpoint, { cwd });
	await s.fire("session_start");
	await prompt(s, "nothing should be recorded");
	await tool(s, { file: path.join(cwd, "e.txt"), write: () => write(path.join(cwd, "e.txt"), "x\n") });

	assert.equal(s.commands.rewind, undefined, "no /rewind command");
	assert.equal(process.env[STORE_ENV], undefined, "no store exported");
	assert.equal(fs.existsSync(root), false, "no store directory created");
});

test("/rewind lists turns with changed-file counts, and prompts before restoring", async () => {
	const { cwd } = sandbox();
	const file = path.join(cwd, "f.txt");
	write(file, "before\n");
	const s = session(xiegentCheckpoint, { cwd, confirm: false });
	await s.fire("session_start");
	await prompt(s, "the first turn");
	await tool(s, { file, write: () => write(file, "after\n") });

	await s.commands.rewind.handler("", s.ctx);
	assert.match(s.last(), /\s1\. .* 1 file — the first turn/);

	await s.commands.rewind.handler("1", s.ctx);
	assert.equal(s.confirms.length, 1, "one confirmation");
	assert.equal(read(file), "after\n", "a declined confirmation restores nothing");
	assert.match(s.last(), /cancelled/);
});

// The extension uses named fs imports. Publish spies for one operation only.
async function traceScan(overrides, run) {
	const { syncBuiltinESMExports } = await import("node:module");
	const saved = {};
	for (const [name, observe] of Object.entries(overrides)) {
		saved[name] = fs[name];
		fs[name] = (...args) => {
			const result = saved[name](...args);
			observe(result, ...args);
			return result;
		};
	}
	syncBuiltinESMExports();
	try {
		await run();
	} finally {
		Object.assign(fs, saved);
		syncBuiltinESMExports();
	}
}

test("child session starts do not walk the lead's retention directory", async () => {
	const { cwd, root } = sandbox();
	for (let i = 0; i < 100; i++) fs.mkdirSync(path.join(root, String(i)), { recursive: true });
	process.env.PI_TASK_DEPTH = "1";
	let lists = 0;
	let stats = 0;
	await traceScan({
		readdirSync: (_, file) => { if (file === root) lists++; },
		statSync: (_, file) => { if (path.dirname(file) === root) stats++; },
	}, async () => {
		for (let i = 0; i < 10; i++) await session(xiegentCheckpoint, { cwd }).fire("session_start");
	});
	assert.deepEqual({ lists, stats }, { lists: 0, stats: 0 });
});

test("a new prompt reads only a turn tail; /rewind still counts distinct changed files", async () => {
	const s = session(xiegentCheckpoint, sandbox());
	await s.fire("session_start");
	const store = process.env[STORE_ENV];
	const turns = path.join(store, "turns.jsonl");
	const backups = path.join(store, "backups.jsonl");
	const rows = Array.from({ length: 200 }, (_, i) => ({ turn: i + 1, time: new Date().toISOString(), prompt: `turn${i + 1}` }));
	write(turns, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
	write(backups, rows.flatMap(({ turn }) => Array.from({ length: 10 }, (_, i) =>
		JSON.stringify({ turn, path: String(i % 9), existed: true, size: 1 }))).join("\n") + "\n");
	let fullRows = 0;
	let tailBytes = 0;
	await traceScan({
		readFileSync: (data, file) => { if (file === turns || file === backups) fullRows += String(data).trim().split("\n").length; },
		readSync: (n) => { tailBytes += n; },
	}, () => prompt(s, "next"));
	assert.equal(process.env[TURN_ENV], "201");
	assert.equal(fullRows, 0);
	assert.ok(tailBytes > 0 && tailBytes <= 4096, `read ${tailBytes} bytes`);
	await s.commands.rewind.handler("", s.ctx);
	assert.match(s.last(), /200\. .* 9 files — turn200/);
	assert.match(s.last(), /201\. .* 0 files — next/);
});

test("torn, blank and unterminated tails never swallow the following prompt", async () => {
	const s = session(xiegentCheckpoint, sandbox());
	await s.fire("session_start");
	const file = path.join(process.env[STORE_ENV], "turns.jsonl");
	const row = JSON.stringify({ turn: 42, time: new Date().toISOString(), prompt: "가".repeat(60) });
	for (const suffix of ["", "\n\n{", "\r\ninvalid\r\n", "\n{\"turn\":43,\"prompt\":\"" + "a".repeat(4070)]) {
		write(file, row + suffix);
		await prompt(s, "resumed");
		assert.equal(process.env[TURN_ENV], "43");
		await prompt(s, "again");
		assert.equal(process.env[TURN_ENV], "44");
		await s.commands.rewind.handler("", s.ctx);
		assert.match(s.last(), /43\. .* — resumed/);
		assert.match(s.last(), /44\. .* — again/);
	}
});

test("a damaged suffix beyond the recovery bound refuses to reuse a turn", async () => {
	const s = session(xiegentCheckpoint, sandbox());
	await s.fire("session_start");
	await prompt(s, "first");
	const file = path.join(process.env[STORE_ENV], "turns.jsonl");
	fs.appendFileSync(file, "{".repeat(70_000));
	const length = fs.statSync(file).size;
	let bytes = 0;
	await traceScan({ readSync: (n) => { bytes += n; } }, () => prompt(s, "cannot safely number"));
	assert.equal(bytes, 65_536);
	assert.equal(fs.statSync(file).size, length);
	assert.equal(process.env[TURN_ENV], undefined);
	assert.match(s.last(), /could not record this turn/);
});
