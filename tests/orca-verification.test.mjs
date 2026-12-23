import "./hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const report = (text, worker = "succeeded", role = "assistant") => ({
	ok: true, result: {
		dispatchId: "d1", source: "transcript", status: { worker },
		transcript: { messages: [{ role, blocks: [{ type: "text", text }] }] },
	},
});
function check(input, code) {
	const result = spawnSync(process.execPath, ["scripts/orca-verify.mjs", "worker", "d1"], {
		cwd, windowsHide: true, encoding: "utf8", input: JSON.stringify(input),
	});
	assert.equal(result.status, code, result.stderr + result.stdout);
	assert.doesNotMatch(result.stdout, /private content/);
	return JSON.parse(result.stdout);
}

test("worker success only unlocks independent verification, never a dependent task", () => {
	const passed = check(report("private content\nVerification: PASS 8/8"), 0);
	assert.deepEqual(passed, { execution: "succeeded", reported: "PASS", passed: 8, total: 8, next: "verify-independently" });
	assert.equal(check(report("Verification: FAIL 2/3"), 1).next, "fix");
	assert.equal(check(report("Verification: PASS 1/1", "failed"), 1).next, "fix");
	assert.equal(check(report("Verification: PASS 1/1", "running"), 2).next, "wait");
});

test("ambiguous, stale, untrusted or missing evidence stays unverified", () => {
	const line = "Verification: PASS 2/2";
	const wrong = report(line);
	wrong.result.dispatchId = "d2";
	const stale = report(line);
	stale.result.transcript.messages.push({ role: "assistant", blocks: [{ type: "tool-result", output: line }] });
	const fallback = report(line);
	fallback.result.source = "terminal";
	for (const value of [wrong, stale, fallback, {}, report("done"), report(line, "succeeded", "user"),
		report("Verification: FAIL 0/2\n" + line), report(line + "\nprivate content"),
		report("Verification: PASS 1/2"), report("Verification: PASS 0/0"), report("Verification: UNVERIFIED")]) {
		assert.equal(check(value, 2).reported, "UNVERIFIED");
	}
});

test("the on-demand Orca worker instructions connect the report and decision to the actual CLI", () => {
	const text = fs.readFileSync(new URL("../config/three-tier-workers.md", import.meta.url), "utf8");
	for (const token of ["Verification: PASS", "Verification: FAIL", "Verification: UNVERIFIED", "orca-verify.mjs", "--limit 1", "independent"]) assert.ok(text.includes(token), token);
});
