import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { AGY_WRITE_SETTINGS_JSON, runAgyChild } from "../extensions/xiegent-task/agy-child.ts";
import { createChildState } from "../extensions/xiegent-task/child-run.ts";
import { makeFakeAgyWrite } from "./fake-agy-write.mjs";
import { tmpDir } from "./tmp.mjs";

function fixture(over = {}) {
	const cwd = tmpDir("xg-agy-write-child-");
	const clone = path.join(fs.realpathSync(cwd), "clone");
	fs.mkdirSync(clone);
	const fake = makeFakeAgyWrite(path.join(cwd, "fake"));
	const spec = { label: "write", target: "agent:backend", prompt: "edit", model: "agy/gemini-4-neon-max", cwd, timeoutMs: 15_001, mustRead: ["missing-input"], ...over };
	const run = (cloneDir = clone, extra = {}) => runAgyChild(spec, createChildState(spec), 1, undefined, () => {}, {
		write: { cloneDir }, codegraphOpts: { baseEnv: { ...process.env, XIEGENT_AGY_BIN: fake.bin } }, ...extra,
	});
	return { cwd, clone, fake, run };
}

const actions = [{ write: { path: "edited", content: "partial" } }];

test("write uses accept-edits in the clone without copying inputs or rejecting edits", async () => {
	const { fake, clone, run } = fixture();
	fake.setPlan({ actions, response: "written" });
	const state = await run();
	assert.equal(state.status, "completed", state.error);
	assert.equal(state.output, "written");
	const [log] = fake.readLog();
	assert.equal(log.cwd, clone);
	assert.deepEqual(log.argv, ["--input-format", "stream-json", "--output-format", "stream-json", "--mode", "accept-edits", "--settings",
		'{"agentMode":"","toolPermission":"proceed-in-sandbox","enableTerminalSandbox":true,"allowNonWorkspaceAccess":false,"permissions":{"deny":["unsandboxed(*)","mcp(*)","read_url(*)","execute_url(*)"]}}',
		"--model", "gemini-4-neon-xhigh", "--print-timeout", "16s"]);
	assert.equal(log.argv[7], AGY_WRITE_SETTINGS_JSON);
	assert.equal(fs.readFileSync(path.join(clone, "edited"), "utf8"), "partial");
});

for (const [name, plan] of Object.entries({ denied_actions: { denied: ["command"] }, stderr: { stderr: "Action automatically denied in headless mode" },
	status: { status: "ERROR" }, missing_result: { actions: [...actions, { write: { path: "existing-dir" } }] } })) {
	test(`write rejects partial edits: ${name}`, async () => {
		const { fake, clone, run } = fixture();
		fs.mkdirSync(path.join(clone, "existing-dir")); // writing to a directory terminates the fake before its result
		fake.setPlan({ actions, ...plan });
		const state = await run();
		assert.equal(state.status, "error");
		assert.match(state.error, /거절/);
		assert.equal(fake.readLog().length, 1);
		assert.equal(fs.readFileSync(path.join(clone, "edited"), "utf8"), "partial");
	});
}

// The write refusal must not hide the classifications runAgyChain and the retrier act on (W5a review R1).
test("a timed-out write turn stays a timeout, so the chain stops instead of trying the next model", async () => {
	const { fake, run } = fixture({ timeoutMs: 600 });
	fake.setPlan({ delayMs: 5000, response: "late" });
	const state = await run(undefined, { agyGraceMs: 400 });
	assert.equal(state.status, "error");
	assert.match(state.error, /^timed out after /);
	assert.equal(state.limit, undefined);
});

test("a 429 write turn is refused and still marked as a usage limit", async () => {
	const { fake, run } = fixture();
	fake.setPlan({ status: "ERROR", stderr: "429 Too Many Requests" });
	const state = await run();
	assert.equal(state.status, "error");
	assert.match(state.error, /^agy 쓰기 거절: agy result ERROR/);
	assert.match(state.error, /429 Too Many Requests/);
	assert.equal(state.limit, "quota");
});

test("a SUCCESS write turn denied by its tools is never read as a usage limit", async () => {
	const { fake, run } = fixture();
	fake.setPlan({ stderr: "Action automatically denied in headless mode: rate limit reached" });
	const state = await run();
	assert.equal(state.status, "error");
	assert.match(state.error, /^agy 쓰기 거절: /);
	assert.equal(state.limit, undefined);
});

test("write rejects missing, file and linked clone roots without running the model", async () => {
	const { cwd, clone, fake, run } = fixture();
	const link = path.join(cwd, "link");
	fs.symlinkSync(clone, link, "junction");
	for (const invalid of [path.join(cwd, "missing"), fake.bin, link]) {
		const state = await run(invalid);
		assert.equal(state.status, "error");
		assert.match(state.error, /거절/);
	}
	assert.deepEqual(fake.readLog(), []);
});
