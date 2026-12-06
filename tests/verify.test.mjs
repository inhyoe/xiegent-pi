import assert from "node:assert/strict";
import { test } from "node:test";
import { markVerify } from "../extensions/xiegent-task/verify.ts";

test("ok when verdict passes with high grounded and confidence", () => {
	assert.equal(markVerify({ verdict: "pass_with_evidence", grounded: 0.9, confidence: 0.9 }), "ok");
});

test("check when verdict is pass_no_evidence", () => {
	assert.equal(markVerify({ verdict: "pass_no_evidence", grounded: 0.9, confidence: 0.9 }), "check");
});

test("check when grounded is low", () => {
	assert.equal(markVerify({ verdict: "pass_with_evidence", grounded: 0.4, confidence: 0.9 }), "check");
});

test("check when confidence is low", () => {
	assert.equal(markVerify({ verdict: "pass_with_evidence", grounded: 0.9, confidence: 0.5 }), "check");
});

test("skip when verdict is missing", () => {
	assert.equal(markVerify({ grounded: 0.9, confidence: 0.9 }), "skip");
});

test("skip when confidence is missing", () => {
	assert.equal(markVerify({ verdict: "pass_with_evidence", grounded: 0.9 }), "skip");
});

test("skip when verdict is unexpected", () => {
	assert.equal(markVerify({ verdict: "unexpected", grounded: 0.9, confidence: 0.9 }), "skip");
});

test("skip when confidence is out of range", () => {
	assert.equal(markVerify({ verdict: "pass_with_evidence", grounded: 0.9, confidence: 1.2 }), "skip");
});

test("skip when grounded is out of range", () => {
	assert.equal(markVerify({ verdict: "pass_with_evidence", grounded: -0.1, confidence: 0.9 }), "skip");
});

test("skip when grounded is missing", () => {
	assert.equal(markVerify({ verdict: "pass_with_evidence", confidence: 0.9 }), "skip");
});
