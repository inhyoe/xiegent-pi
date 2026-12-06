// Tests for extensions/shared/flags.ts (single XIEGENT_*=off rule).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isOff } from "../extensions/shared/flags.ts";
import registerDesignGate from "../extensions/xiegent-guard/design-gate/index.ts";

test("isOff: only the word off (any case, surrounding spaces) is off", () => {
	for (const v of ["off", "OFF", "Off", "oFf", " off ", "  OFF\t\n"]) {
		assert.equal(isOff("X", { X: v }), true, JSON.stringify(v));
	}
});

test("isOff: everything else (incl. missing/empty) is not off", () => {
	for (const v of ["", "0", "false", "no", "of", "offf", "offf ", "on", "off please", "off!"]) {
		assert.equal(isOff("X", { X: v }), false, JSON.stringify(v));
	}
	assert.equal(isOff("MISSING_KEY", {}), false);
	assert.equal(isOff("MISSING_KEY", { MISSING_KEY: undefined }), false);
});

test("isOff: reads the named var; defaults to process.env", () => {
	assert.equal(isOff("X", { X: "off", Y: "on" }), true);
	assert.equal(isOff("Y", { X: "off", Y: "on" }), false);
	const key = "XIEGENT_FLAGS_TEST_TMP";
	const prev = process.env[key];
	delete process.env[key];
	try {
		assert.equal(isOff(key), false);
		process.env[key] = "Off";
		assert.equal(isOff(key), true);
	} finally {
		if (prev === undefined) delete process.env[key];
		else process.env[key] = prev;
	}
});

test("design-gate: XIEGENT_DESIGN_GATE=Off (mixed case) allows the design edit", async () => {
	// Behavioural check: design-gate.test.mjs already exercises this switch
	// (case "(j) XIEGENT_DESIGN_GATE=off ..."); this pins the mixed-case form
	// from the reported bug through the extension entry point.
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "flags-dg-"));
	fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(root, ".pi", "design-gate.json"), JSON.stringify({ paths: ["lib/**"] }));
	const prev = {
		gate: process.env.XIEGENT_DESIGN_GATE,
		approval: process.env.XIEGENT_DESIGN_APPROVAL,
		depth: process.env.PI_TASK_DEPTH,
	};
	process.env.XIEGENT_DESIGN_GATE = "Off";
	delete process.env.XIEGENT_DESIGN_APPROVAL;
	delete process.env.PI_TASK_DEPTH;
	try {
		const handlers = {};
		registerDesignGate({ on: (name, fn) => (handlers[name] = fn) });
		const res = await handlers.tool_call(
			{ toolName: "edit", input: { path: "lib/a.dart" } },
			{ cwd: root },
		);
		assert.equal(res, undefined);
	} finally {
		if (prev.gate === undefined) delete process.env.XIEGENT_DESIGN_GATE;
		else process.env.XIEGENT_DESIGN_GATE = prev.gate;
		if (prev.approval === undefined) delete process.env.XIEGENT_DESIGN_APPROVAL;
		else process.env.XIEGENT_DESIGN_APPROVAL = prev.approval;
		if (prev.depth === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = prev.depth;
	}
});
