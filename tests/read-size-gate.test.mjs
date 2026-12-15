import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import xiegentReads from "../extensions/xiegent-guard/reads/index.ts";

const handlers = { tool_call: [], tool_result: [] };
xiegentReads({
	on(name, fn) {
		(handlers[name] ??= []).push(fn);
	},
});

function toolCall(toolName, input, cwd) {
	for (const h of handlers.tool_call) {
		const r = h({ toolName, input }, { cwd });
		if (r) return r;
	}
	return undefined;
}

function toolResult(toolName, input, cwd, isError = false) {
	for (const h of handlers.tool_result) {
		h({ toolName, input, isError, content: [{ type: "text", text: "x" }] }, { cwd });
	}
}

const read = (input, cwd) => toolCall("read", input, cwd);

const ENV_KEYS = ["PI_TASK_DEPTH", "PI_TASK_MUST_READ", "PI_TASK_FILES", "XIEGENT_READS", "HOME", "USERPROFILE"];

/** Runs fn in a fresh realpath'd temp cwd with child env set; restores env and removes the dir. */
function run(fn, env = {}) {
	const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "read-size-gate-")));
	for (const k of ENV_KEYS) delete process.env[k];
	process.env.PI_TASK_DEPTH = "1";
	for (const [k, v] of Object.entries(env)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	// HOME/USERPROFILE were cleared above; keep os.homedir() inside the temp dir unless overridden.
	if (process.env.HOME === undefined) process.env.HOME = saved.HOME ?? dir;
	if (process.env.USERPROFILE === undefined) process.env.USERPROFILE = saved.USERPROFILE ?? dir;
	try {
		fn(dir);
	} finally {
		for (const k of ENV_KEYS) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function writeLines(file, n) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
	return file;
}

const BLOCK_301 =
	"This file has 301 lines. Find the lines you need with grep -n first, then read only that range with offset and limit (at most 300 lines per call).";

test("301-line file without offset/limit is blocked with the exact reason", () => {
	run((dir) => {
		const f = writeLines(path.join(dir, "big.txt"), 301);
		assert.deepEqual(read({ path: f }, dir), { block: true, reason: BLOCK_301 });
	});
});

test("300-line file is allowed", () => {
	run((dir) => {
		const f = writeLines(path.join(dir, "exact.txt"), 300);
		assert.equal(read({ path: f }, dir), undefined);
	});
});

test("range over 300 lines is blocked, ranges within 300 are allowed", () => {
	run((dir) => {
		const f = writeLines(path.join(dir, "big.txt"), 800);
		assert.equal(read({ path: f, offset: 1, limit: 2000 }, dir)?.block, true);
		assert.equal(read({ path: f, offset: 100, limit: 300 }, dir), undefined);
		assert.equal(read({ path: f, offset: 700 }, dir), undefined);
	});
});

test("an explicitly bounded read avoids a synchronous preflight scan but covers only its successful range", () => {
	run((dir) => {
		const f = writeLines(path.join(dir, "bounded.txt"), 800);
		process.env.PI_TASK_MUST_READ = JSON.stringify([f]);
		const originalRead = fs.readFileSync;
		let scans = 0;
		fs.readFileSync = (file, ...args) => {
			if (file === f) scans += 1;
			return originalRead(file, ...args);
		};
		syncBuiltinESMExports();
		try {
			const range = { path: f, offset: 100, limit: 300 };
			assert.equal(read(range, dir), undefined);
			assert.equal(scans, 0, "the known read range does not need the whole file before starting");
			toolResult("read", range, dir);
			assert.equal(scans, 1, "a successful read still validates the current line count for coverage");
			const edit = toolCall("edit", { path: path.join(dir, "destination.txt") }, dir);
			assert.match(edit?.reason, /lines read: 300 of 800/);
		} finally {
			fs.readFileSync = originalRead;
			syncBuiltinESMExports();
		}
	});
});

test("the line-count decision is identical for UTF-8 with CRLF and no final newline", () => {
	run((dir) => {
		const f = path.join(dir, "utf8.txt");
		fs.writeFileSync(f, "한글と絵文字🎉\r\n".repeat(300) + "last line");
		assert.deepEqual(read({ path: f }, dir), { block: true, reason: BLOCK_301 });
	});
});

test("PI_TASK_MUST_READ and PI_TASK_FILES entries are exempt", () => {
	// Relative entry in PI_TASK_MUST_READ resolves against cwd.
	run((dir) => {
		const f = writeLines(path.join(dir, "big.txt"), 800);
		process.env.PI_TASK_MUST_READ = JSON.stringify(["big.txt"]);
		assert.equal(read({ path: f }, dir), undefined);
	});
	run((dir) => {
		const f = writeLines(path.join(dir, "big.txt"), 800);
		process.env.PI_TASK_FILES = JSON.stringify([f]);
		assert.equal(read({ path: f }, dir), undefined);
	});
});

test("a file this process edited or wrote successfully is exempt; a failed edit is not", () => {
	run((dir) => {
		const edited = writeLines(path.join(dir, "edited.txt"), 800);
		const written = writeLines(path.join(dir, "written.txt"), 800);
		const failed = writeLines(path.join(dir, "failed.txt"), 800);
		toolResult("edit", { path: edited }, dir);
		toolResult("write", { path: written }, dir);
		toolResult("edit", { path: failed }, dir, true);
		assert.equal(read({ path: edited }, dir), undefined);
		assert.equal(read({ path: written }, dir), undefined);
		assert.equal(read({ path: failed }, dir)?.block, true);
	});
});

test("required-reads.json read entries from any rule are exempt (braces expanded)", () => {
	run((dir) => {
		const f = writeLines(path.join(dir, "docs", "big.txt"), 800);
		fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
		fs.writeFileSync(
			path.join(dir, ".pi", "required-reads.json"),
			JSON.stringify({ rules: [{ paths: ["src/**"], read: ["docs/{big,other}.txt"] }] }),
		);
		assert.equal(read({ path: f }, dir), undefined);
	});
});

test("lead (no PI_TASK_DEPTH) and XIEGENT_READS=off are allowed", () => {
	run(
		(dir) => {
			const f = writeLines(path.join(dir, "big.txt"), 800);
			assert.equal(read({ path: f }, dir), undefined);
		},
		{ PI_TASK_DEPTH: undefined },
	);
	run(
		(dir) => {
			const f = writeLines(path.join(dir, "big.txt"), 800);
			assert.equal(read({ path: f }, dir), undefined);
		},
		{ XIEGENT_READS: "off" },
	);
});

test("path spellings: relative read path and ~/ read path match exemption entries", () => {
	run((dir) => {
		const f = writeLines(path.join(dir, "big.txt"), 800);
		process.env.PI_TASK_MUST_READ = JSON.stringify([f]);
		assert.equal(read({ path: "big.txt" }, dir), undefined);
	});
	run((dir) => {
		const home = path.join(dir, "home");
		const f = writeLines(path.join(home, "big.txt"), 800);
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		process.env.PI_TASK_MUST_READ = JSON.stringify([f]);
		assert.equal(read({ path: "~/big.txt" }, dir), undefined);
	});
});

test(
	"case-only path difference still matches the exemption on win32/darwin",
	{ skip: process.platform !== "win32" && process.platform !== "darwin" },
	() => {
		run((dir) => {
			const f = writeLines(path.join(dir, "Big.txt"), 800);
			process.env.PI_TASK_MUST_READ = JSON.stringify([path.join(dir, "big.TXT")]);
			assert.equal(read({ path: f }, dir), undefined);
		});
	},
);

test("image extensions, missing files and directories are allowed", () => {
	run((dir) => {
		const png = writeLines(path.join(dir, "big.png"), 800);
		const pdf = writeLines(path.join(dir, "big.pdf"), 800);
		assert.equal(read({ path: png }, dir), undefined);
		assert.equal(read({ path: pdf }, dir), undefined);
		assert.equal(read({ path: path.join(dir, "missing.txt") }, dir), undefined);
		assert.equal(read({ path: dir }, dir), undefined);
	});
});
