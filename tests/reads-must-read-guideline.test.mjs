// Must-read guideline, through the real reads extension factory
// (extensions/xiegent-guard/reads/index.ts): when PI_TASK_MUST_READ lists
// files, before_agent_start tells the child to read each one in full before
// its first edit or write, so it stops discovering the list by being blocked.
// The guideline must be byte-identical on every turn and absent otherwise.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import xiegentReads from "../extensions/xiegent-guard/reads/index.ts";

const TEXT =
	"Must-read files: before your first edit or write, read each file below in full with the read tool. Start without offset or limit; if the output is cut, continue with offset until the end. These files are exempt from the 300-line read limit, and edits stay blocked until every one is read in full.";

/** Wires the reads factory on a fake pi; `guidelines` runs the real before_agent_start handler. */
function wire() {
	const handlers = {};
	xiegentReads({
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
	});
	assert.equal(handlers.before_agent_start?.length, 1, "exactly one before_agent_start handler");
	return {
		guidelines: (cwd, promptGuidelines = []) => {
			handlers.before_agent_start[0]({ prompt: "x", systemPromptOptions: { promptGuidelines } }, { cwd });
			return promptGuidelines;
		},
	};
}

/** Runs fn in a fresh realpath'd temp cwd with PI_TASK_MUST_READ set to envValue (deleted when undefined); restores env and removes the dir. */
function run(envValue, fn) {
	const savedMustRead = process.env.PI_TASK_MUST_READ;
	const savedReads = process.env.XIEGENT_READS;
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "reads-must-read-guideline-")));
	if (envValue === undefined) delete process.env.PI_TASK_MUST_READ;
	else process.env.PI_TASK_MUST_READ = envValue;
	delete process.env.XIEGENT_READS;
	try {
		fn(dir);
	} finally {
		if (savedMustRead === undefined) delete process.env.PI_TASK_MUST_READ;
		else process.env.PI_TASK_MUST_READ = savedMustRead;
		if (savedReads === undefined) delete process.env.XIEGENT_READS;
		else process.env.XIEGENT_READS = savedReads;
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

test("no PI_TASK_MUST_READ means no guideline", () => {
	run(undefined, (dir) => {
		assert.deepEqual(wire().guidelines(dir), []);
	});
});

test("empty or broken PI_TASK_MUST_READ means no guideline and no exception", () => {
	for (const raw of ["[]", "{broken json"]) {
		run(raw, (dir) => {
			assert.deepEqual(wire().guidelines(dir), [], raw);
		});
	}
});

test("two must-read paths produce the exact guideline, displayed like the block reason", () => {
	const inner = (dir) => path.join(dir, "docs", "spec.md");
	const outside = (dir) => path.join(path.parse(dir).root, "outside-must-read.txt");
	run(undefined, (dir) => {
		process.env.PI_TASK_MUST_READ = JSON.stringify([inner(dir), outside(dir)]);
		const got = wire().guidelines(dir);
		// Inside cwd the block reason shows the cwd-relative path; outside (and not
		// under home) it shows the absolute path.
		const expected = `${TEXT}\n- ${path.join("docs", "spec.md")}\n- ${outside(dir)}`;
		assert.deepEqual(got, [expected]);
	});
});

test("repeated before_agent_start calls are byte-identical with no duplicate guideline", () => {
	run(undefined, (dir) => {
		process.env.PI_TASK_MUST_READ = JSON.stringify([path.join(dir, "a.md")]);
		const w = wire();
		const first = w.guidelines(dir);
		const second = w.guidelines(dir);
		assert.deepEqual(second, first);
		assert.equal(first.length, 1);
		// The same array again (a double fire on one options object) must not duplicate it.
		assert.deepEqual(w.guidelines(dir, first), first);
		assert.equal(first.length, 1);
	});
});

test("a newline in a path becomes a space so the list stays one line per file; <, > and & pass through", () => {
	run(undefined, (dir) => {
		process.env.PI_TASK_MUST_READ = JSON.stringify([path.join(dir, "a<b>&c\nd.txt")]);
		const got = wire().guidelines(dir);
		assert.deepEqual(got, [`${TEXT}\n- a<b>&c d.txt`]);
		assert.equal(got[0].split("\n").length, 2);
	});
});
