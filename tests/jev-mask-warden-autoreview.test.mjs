import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tmpDir } from "./tmp.mjs";
import warden from "../extensions/xiegent-review/warden/index.ts";
import { createLoopDriver, getAutoReviewState, openLoop } from "../extensions/xiegent-task/auto-review.ts";

const cap = 6000;
const token = ["AK", "IA", "0".repeat(16)].join("");
const masked = ["[", "REDACTED", ":aws-key]"].join("");

function assertMaskedBoundary(change) {
	assert.equal(typeof change, "string", "the classifier received text");
	assert.equal(change.includes(token.slice(0, -1)), false, "the split token must not reach the classifier");
}

test("warden masks raw writes and edits before cutting and keeps its truncation marker", async (t) => {
	const savedMode = process.env.XIEGENT_COLAB_JUDGE_MODE;
	process.env.XIEGENT_COLAB_JUDGE_MODE = "off";
	t.after(() => {
		if (savedMode === undefined) delete process.env.XIEGENT_COLAB_JUDGE_MODE;
		else process.env.XIEGENT_COLAB_JUDGE_MODE = savedMode;
	});
	const cwd = tmpDir("xg-warden-mask-");
	fs.writeFileSync(path.join(cwd, "pi-warden.md"), "# Use plain words\nMake a simple note.\n");
	let handle;
	warden({ on: (event, fn) => { if (event === "tool_result") handle = fn; } });
	const observe = async (toolName, input) => {
		let context;
		await handle({ toolName, input: { path: "notes/a.md", ...input }, content: [] }, {
			cwd,
			modelRegistry: {
				findOfType: (_type, provider) => provider === "opencode" ? {} : undefined,
				classify: async (_model, request) => {
					context = request;
					return { answers: { rule0: { type: "bool", probability: 0.1 } }, stopReason: "stop" };
				},
			},
		});
		return context;
	};

	assert.equal(await observe("write", { content: "" }), undefined);
	const short = await observe("write", { content: `Note: ${token}` });
	assert.deepEqual(short.state, { file: "notes/a.md", change: `Note: ${masked}` });
	assert.equal(short.questions.rule0.instructions, 'Does this change to notes/a.md violate the rule "Use plain words"?\nRule: Make a simple note.');

	const prefix = ".".repeat(cap - token.length + 1);
	const write = await observe("write", { content: `${prefix}${token}tail` });
	assertMaskedBoundary(write?.state.change);
	assert.equal(write.state.change, `${prefix}${masked}t\n[truncated]`);

	const editHeader = "--- before\nold\n+++ after\n";
	const editBody = prefix.slice(editHeader.length);
	const edit = await observe("edit", { edits: [{ oldText: "old", newText: `${editBody}${token}` }] });
	assertMaskedBoundary(edit?.state.change);
	assert.equal(edit.state.change, `${editHeader}${editBody}${masked}\n[truncated]`);
});

test("auto-review masks the full reviewer report before applying the classifier cap", async (t) => {
	const fingerprint = "a".repeat(40);
	const implId = "mask-impl";
	t.after(() => getAutoReviewState().loops.delete(implId));
	const observe = async (output, expectedOutcome = "pass") => {
		let state;
		let outcome;
		const tasks = new Map([
			[implId, { state: { status: "completed", output: "Done", usage: {} } }],
			["mask-rev", { state: { status: "completed", output, usage: {} } }],
		]);
		const driver = createLoopDriver({
			lifecycle: { isStale: () => false, finalize: async (_loop, result) => { outcome = result; } },
			tasks,
			git: { computeTreeFingerprintRetry: async () => fingerprint },
			sendToReviewer: async () => false,
			classifiers: {
				getRegistry: () => ({}),
				classifyJev: async (_registry, request) => {
					state = request.state;
					return { answers: { verdict: { choice: "pass_with_evidence", confidence: 1 }, grounded: { probability: 1 } } };
				},
			},
		});
		const loop = openLoop({ implId, startFingerprint: fingerprint }, 0);
		Object.assign(loop, { revId: "mask-rev", phase: "reviewing", treeFingerprint: fingerprint });
		await driver.drive(loop, loop.gen, "after-review");
		assert.equal(outcome?.status, expectedOutcome);
		return state;
	};

	const head = "PASS\nnotes/a.md:1 verified\n";
	const prefix = head.padEnd(cap - token.length + 1, ".");
	const full = await observe(`${prefix}${token}tail`);
	assertMaskedBoundary(full);
	assert.equal(full, `${prefix}${masked}t`);
	assert.equal(await observe(`${head}${token}`), `${head}${masked}`);
	assert.equal(await observe("", "escalated"), undefined);
});
