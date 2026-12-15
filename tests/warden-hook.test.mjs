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
const observe = async answers => {
	const structuredContent = { file: "note.md" };
	const out = await handlers.tool_result(
		{ toolName: "write", input: { path: "note.md", content: "Example note." }, isError: false, content: [{ type: "text", text: "Wrote the note." }], structuredContent },
		{ cwd, modelRegistry: { findOfType: (_, provider) => provider === "opencode" ? {} : undefined, classify: async () => ({ answers, stopReason: "stop" }) } },
	);
	assert.equal(out.structuredContent, structuredContent, "advice does not change the typed tool output");
	return out.content.at(-1).text;
};

test("Warden reports actual answer coverage and never says unchecked rules passed", async () => {
	assert.equal(await observe({ rule0: constAnswer(0.1), rule1: constAnswer(0.3) }), "Jev warden: 2 rule(s) checked, no likely violation.");
	assert.match(await observe({ rule0: constAnswer(0.1) }), /1 rule\(s\) checked, no likely violation\.[\s\S]*1 rule\(s\) unchecked/);
	for (const value of [undefined, null, NaN, "0.2", -0.1, 1.1]) {
		assert.match(await observe({ rule0: constAnswer(value) }), /skipped.*0\/2.*checked/);
	}
	const partialViolation = await observe({ rule0: constAnswer(0.95), rule1: constAnswer(2) });
	assert.match(partialViolation, /1 likely violation\(s\) of 1 rule\(s\) checked/);
	assert.match(partialViolation, /1 rule\(s\) unchecked/);
});
