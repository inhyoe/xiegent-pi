// QA evidence check: extensions/xiegent-task/qa-evidence.ts
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { annotateQaOutput, qaEvidenceWarningText, scanQaEvidence } from "../extensions/xiegent-task/qa-evidence.ts";

const QA = "agent:qa";
const existsYes = () => true;
const existsNo = () => false;

test("fully evidenced report -> no warning, text unchanged", () => {
	const report = [
		"QA: PASS",
		"| ID | Result | Evidence |",
		"|---|---|---|",
		"| MI-26.1 | PASS | Settings no longer shows it (dump 03:22) |",
		"- [x] Expense entry PASS",
		"  ```",
		"  3 records inserted",
		"  ```",
		"- [x] Tap login PASS",
		"  ran `adb shell input tap 500 500`",
		"  exit 0, screen advanced",
		"✅ File save PASS (`touch /tmp/x` → ok)",
		"- [x] Restore PASS",
		"> airplane mode back to off",
	].join("\n");
	assert.deepEqual(scanQaEvidence(report, { exists: existsYes }), { bare: [], missingFiles: [] });
	assert.equal(annotateQaOutput(QA, report), report);
});

test("two bare PASS lines -> warning listing both", () => {
	const report = ["QA: PARTIAL", "- [x] Expense entry PASS", "- [x] File save PASS"].join("\n");
	const out = annotateQaOutput(QA, report);
	assert.match(out, /^\[qa-evidence\] 2 PASS claims have no evidence \(items: Expense entry; File save\)\. Verify them yourself before trusting\./);
	assert.ok(out.endsWith(report), "child text unchanged after the warning");
});

test("a bare claim's label drops the result signs, and U+FE0F after any sign", () => {
	const report = ["\u2705 Login PASS", "\u26A0\uFE0F Logout PASS", "\u2714 Save PASS", "\u2611\uFE0F Restore PASS"].join("\n");
	assert.deepEqual(scanQaEvidence(report, { exists: existsNo }).bare, ["Login", "Logout", "Save", "\u2611 Restore"]);
});

test("FAIL/BLOCKED lines and the QA verdict line are ignored", () => {
	const report = [
		"QA: FAIL",
		"| ID | Result | Evidence |",
		"|---|---|---|",
		"| MI-1 | FAIL | crash on open |",
		"| MI-2 | BLOCKED | need an account |",
		"- [x] Visual check N/A (design)",
	].join("\n");
	assert.equal(annotateQaOutput(QA, report), report);
});

test("non-qa roles are untouched", () => {
	const report = "- [x] Thing PASS";
	assert.equal(annotateQaOutput("agent:backend", report), report);
	assert.equal(annotateQaOutput("category:quick", report), report);
	assert.equal(annotateQaOutput(undefined, report), report);
});

test("table row with an empty evidence cell is bare", () => {
	const report = ["QA: PARTIAL", "| ID | Result | Evidence |", "|---|---|---|", "| MI-26.1 | PASS | |"].join("\n");
	assert.deepEqual(scanQaEvidence(report, { exists: existsYes }).bare, ["MI-26.1"]);
});

test("cited file that exists is evidence; missing file is listed", () => {
	const row = "| MI-1 | PASS | /tmp/shot.png |";
	assert.deepEqual(scanQaEvidence(row, { exists: existsYes }), { bare: [], missingFiles: [] });
	const found = scanQaEvidence(row, { exists: existsNo });
	assert.deepEqual(found.bare, ["MI-1"]);
	assert.deepEqual(found.missingFiles, ["/tmp/shot.png"]);
	assert.match(qaEvidenceWarningText(found) ?? "", /cited file missing: \/tmp\/shot\.png/);
});

test("PASS inside a fenced block is quoted output, not a claim", () => {
	const report = ["QA: FAIL", "- [x] Suite FAIL", "```", "3 PASS, 1 FAIL", "```"].join("\n");
	assert.equal(annotateQaOutput(QA, report), report);
});

test("XIEGENT_QA_EVIDENCE=off disables the warning", () => {
	process.env.XIEGENT_QA_EVIDENCE = "off";
	try {
		assert.equal(annotateQaOutput(QA, "- [x] Thing PASS"), "- [x] Thing PASS");
	} finally {
		delete process.env.XIEGENT_QA_EVIDENCE;
	}
});

test("single bare claim uses the singular form", () => {
	assert.equal(
		qaEvidenceWarningText({ bare: ["Thing"], missingFiles: [] }),
		"[qa-evidence] 1 PASS claim has no evidence (item: Thing). Verify them yourself before trusting.",
	);
});

// A live run reported "[qa-evidence] cited file missing: .md/.txt": prose listing extensions
// (".md/.txt", "*.md/*.txt") is not a citation, while a real path to a file still is.
test("prose listing extensions is not a citation", () => {
	for (const prose of [".md/.txt", "*.md/*.txt", ".png/.jpg", "(.log/.json)", "`.md/.txt`"]) {
		const report = `- [x] Check PASS evidence in ${prose}`;
		const found = scanQaEvidence(report, { exists: existsNo });
		assert.deepEqual(found.missingFiles, [], `${prose} must not be a cited file`);
		assert.ok(!(qaEvidenceWarningText(found) ?? "").includes("cited file missing"), `${prose} must not produce a cited-file warning`);
		assert.ok(!annotateQaOutput(QA, report).includes("cited file missing"), `${prose} must not add a cited-file notice`);
	}
});

test("real paths are still citations when missing", () => {
	const cases = ["./shots/a.png", "/tmp/x/run.log", "~/qa/a.txt", "C:/Users/x/report.md", "evidence/screen-1.png", "./.hidden/a.png"];
	for (const cited of cases) {
		const expected = cited.startsWith("~/") ? path.join(os.homedir(), cited.slice(2)) : cited;
		const found = scanQaEvidence(`- [x] Check PASS evidence in ${cited}`, { exists: existsNo });
		assert.deepEqual(found.missingFiles, [expected], `${cited} must be a missing cited file`);
		assert.match(qaEvidenceWarningText(found) ?? "", new RegExp(`cited file missing: ${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`));
	}
});

test("a prose list of extensions in a qa report adds no notice", () => {
	const report = ["QA: PASS", "- [x] 메타 NEW PASS (16건, 기대대로 untracked .md/.txt 목록)"].join("\n");
	const found = scanQaEvidence(report, { exists: existsNo });
	assert.deepEqual(found.missingFiles, []);
	assert.ok(!(qaEvidenceWarningText(found) ?? "").includes("cited file missing"));
	const out = annotateQaOutput(QA, report);
	assert.ok(!out.includes("cited file missing"), out);
});
