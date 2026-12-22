import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-warden-hook-home-");
process.env.XIEGENT_COLAB_JUDGE_MODE = "off";
const { default: warden } = await import("../extensions/xiegent-review/warden/index.ts");
const cwd = tmpDir("xg-warden-hook-");
fs.writeFileSync(path.join(cwd, "pi-warden.md"), "# Use plain words\nMake a simple note.\n\n# Prefer short notes\nKeep it short.\n");

const handlers = {};
warden({ on: (event, fn) => { handlers[event] = fn; } });
const constAnswer = probability => ({ type: "bool", probability });
const structuredContent = { file: "note.md" };
const run = (modelRegistry) =>
	handlers.tool_result(
		{ toolName: "write", input: { path: "note.md", content: "Example note." }, isError: false, content: [{ type: "text", text: "Wrote the note." }], structuredContent },
		{ cwd, modelRegistry },
	);
const registryAnswering = answers => ({ findOfType: (_, provider) => provider === "opencode" ? {} : undefined, classify: async () => ({ answers, stopReason: "stop" }) });
const observe = async answers => {
	const out = await run(registryAnswering(answers));
	assert.equal(out.structuredContent, structuredContent, "advice does not change the typed tool output");
	return out.content.at(-1).text;
};

test("Warden reports actual answer coverage and never says unchecked rules passed", async () => {
	assert.equal(await observe({ rule0: constAnswer(0.1), rule1: constAnswer(0.3) }), "Jev warden: 2 rule(s) checked, no likely violation.");
	assert.match(await observe({ rule0: constAnswer(0.1) }), /1 rule\(s\) checked, no likely violation\.[\s\S]*1 rule\(s\) unchecked/);
	for (const value of [undefined, null, NaN, "0.2", -0.1, 1.1]) {
		assert.equal(await run(registryAnswering({ rule0: constAnswer(value) })), undefined, "no usable answer adds nothing");
	}
	const partialViolation = await observe({ rule0: constAnswer(0.95), rule1: constAnswer(2) });
	assert.match(partialViolation, /1 likely violation\(s\) of 1 rule\(s\) checked/);
	assert.match(partialViolation, /1 rule\(s\) unchecked/);
});

test("Warden gives the whole provider chain one deadline and adds nothing when every provider fails", async () => {
	const signals = [];
	const failing = {
		findOfType: (_, provider, id) => ({ provider, id }),
		classify: async (_model, _context, options) => {
			signals.push(options?.signal);
			return { answers: {}, stopReason: "error", errorMessage: "provider down" };
		},
	};
	assert.equal(await run(failing), undefined);
	assert.equal(await run(undefined), undefined, "no registry adds nothing");
	assert.ok(signals.length > 1, "every provider of the chain was tried");
	assert.ok(signals[0] instanceof AbortSignal, "the chain gets an abort signal");
	assert.ok(signals.every((s) => s === signals[0]), "one signal, so one deadline, for the whole chain");
	assert.equal(signals[0].aborted, false);
});
