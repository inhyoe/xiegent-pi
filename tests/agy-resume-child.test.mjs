// Balanced spec 2026-12-06, Requirement 3 at the agy child (W6a): the init event's conversation id is received and
// validated, a resume passes exactly one `--conversation <id>` pair checked again before argv, and a refused or different
// conversation is a resume failure, never a fresh success. The fake agy of tests/fake-agy-write.mjs keeps its turns per id.
import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { AGY_RESUME_FAILED, runAgyChild, validAgyConversationId } from "../extensions/xiegent-task/agy-child.ts";
import { createChildState } from "../extensions/xiegent-task/child-run.ts";
import { makeFakeAgyWrite } from "./fake-agy-write.mjs";
import { tmpDir } from "./tmp.mjs";

// Other test processes check their temp root for leftover xiegent-agy-* directories.
const tempRoot = tmpDir("xg-resume-test-root-");
Object.assign(process.env, { TMP: tempRoot, TEMP: tempRoot, TMPDIR: tempRoot });

function fixture() {
	const cwd = tmpDir("xg-agy-resume-child-");
	const fake = makeFakeAgyWrite(path.join(cwd, "fake"));
	const spec = { label: "resume", target: "agent:backend", prompt: "go on", systemPrompt: "", tools: ["read"], model: "agy/gemini-4-neon-medium", cwd, timeoutMs: 15_001 };
	const run = (extra = {}, state = createChildState(spec)) => runAgyChild(spec, state, 1, undefined, () => {}, {
		codegraphOpts: { baseEnv: { ...process.env, XIEGENT_AGY_BIN: fake.bin } }, ...extra,
	});
	return { fake, run, cwd };
}
const conversationArgs = (argv) => argv.flatMap((a, i) => (a === "--conversation" ? [argv[i + 1]] : []));

test("3-1: the init id is kept, and a resume passes it as one --conversation pair and continues that conversation", async () => {
	const { fake, run } = fixture();
	fake.setPlan({ conversationId: "c1", response: "first" });
	const first = await run();
	assert.equal(first.status, "completed", first.error);
	assert.equal(first.agyConversation, "c1");
	fake.setPlan({ response: "second" });
	const second = await run({ conversation: "c1" });
	assert.equal(second.status, "completed", second.error);
	assert.equal(second.output, "second");
	assert.equal(second.agyConversation, "c1");
	const [a, b] = fake.readLog();
	assert.deepEqual(conversationArgs(a.argv), []);
	assert.deepEqual(conversationArgs(b.argv), ["c1"]);
	assert.equal(first.usage.turns, 1);
	assert.equal(second.usage.turns, 2);
	assert.equal(fake.readState().c1, 2, "the same conversation took a second turn");
});

test("3-4: an id with a separator, an option prefix, a space, a control character or nothing never reaches argv", async () => {
	const { fake, run } = fixture();
	// An accidental /usage probe would now fail before the expected invalid-id error.
	writeFileSync(path.join(path.dirname(fake.bin), "usage.json"), "not JSON");
	for (const id of ["", "-c1", "--model", "a/b", "a\\b", "../c1", "c1 x", "c1\n", "c1\0", ".c1", "x".repeat(129), 7, null]) {
		const state = await run({ conversation: id });
		assert.equal(state.status, "error", JSON.stringify(id));
		assert.equal(state.error, "agy resume rejected: invalid conversation id");
		assert.equal(state.agyConversation, undefined);
	}
	assert.deepEqual(fake.readLog(), [], "no spawn for any invalid id");
	for (const id of ["c1", "0f9e2d4c-1b2a-4c3d-9e8f-7a6b5c4d3e2f", "A.b_c-d", "x".repeat(128)]) assert.equal(validAgyConversationId(id), true, id);
});

test("3-3: an id agy does not know is a resume failure the CLI reported, not a new conversation", async () => {
	const { fake, run } = fixture();
	fake.setPlan({ response: "should not show" });
	const state = await run({ conversation: "gone1" });
	assert.equal(state.status, "error");
	assert.match(state.error, new RegExp(`^${AGY_RESUME_FAILED}: CLI rejected conversation gone1 \\(conversation "gone1" not found\\)`));
	assert.equal(state.agyConversation, undefined);
	assert.equal(state.limit, undefined);
	assert.deepEqual(conversationArgs(fake.readLog()[0].argv), ["gone1"]);
});

test("a missing conversation whose id looks like a quota code is not a usage limit", async () => {
	const { run } = fixture();
	const state = await run({ conversation: "429" });
	assert.equal(state.status, "error");
	assert.match(state.error, /^agy resume failed: CLI rejected/);
	assert.equal(state.limit, undefined);
});

test("a conflicting init or result cannot leave a previous turn's id on the state", async () => {
	const { run, cwd, fake } = fixture();
	for (const initIds of [["c1", "other", "c1"], ["other"]]) {
		fake.setPlan({ conversationId: "previous" });
		const previous = await run();
		assert.equal(previous.agyConversation, "previous");
		const events = [...initIds.map(conversation_id => ({ event: "init", conversation_id })),
			{ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "text" } }];
		const bin = path.join(cwd, "conflict.mjs");
		writeFileSync(bin, `process.stdin.resume(); console.log(${JSON.stringify(events.map(ev => JSON.stringify(ev)).join("\n"))});`);
		previous.status = "queued";
		const state = await run({ spawnFn: (_cmd, _args, opts) => spawn(process.execPath, [bin], opts) }, previous);
		assert.equal(state.output, "text");
		assert.equal(state.status, "completed", state.error);
		assert.equal(state.agyConversation, undefined);
	}
});

test("3-3: a turn that reports another conversation than the one asked for is not a success", async () => {
	const { fake, run } = fixture();
	fake.setPlan({ conversationId: "c1" });
	await run();
	fake.setPlan({ conversationId: "c2" });
	await run();
	fake.setPlan({ response: "answer of c2" });
	// The host asks for c1; the process continues c2 (a CLI that ignored the id): the reported id decides.
	const spawnFn = (cmd, args, o) => spawn(cmd, args.map((a) => (a === "c1" ? "c2" : a)), o);
	const state = await run({ conversation: "c1", spawnFn });
	assert.equal(state.status, "error");
	assert.equal(state.error, `${AGY_RESUME_FAILED}: cannot confirm continuation of the same conversation (c1)`);
	assert.equal(state.agyConversation, undefined);
	assert.notEqual(state.output, "answer of c2");
});

test("an invalid init id is not recorded, and the fresh turn itself still counts", async () => {
	const { fake, run } = fixture();
	fake.setPlan({ conversationId: "-bad", response: "fresh" });
	const state = await run();
	assert.equal(state.status, "completed", state.error);
	assert.equal(state.agyConversation, undefined);
});
