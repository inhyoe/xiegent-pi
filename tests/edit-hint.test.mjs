import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	MAX_FILE_BYTES,
	eventText,
	findBestWindow,
	firstNonEmptyLine,
	hintForFailedEdit,
	hintForFailedEditFile,
	normalizeLine,
	parseFailedEditIndex,
} from "../extensions/xiegent-guard/reads/edit-hint.ts";

const FAIL0 = "Could not find edits[0] in /tmp/x.ts. The oldText must match exactly including all whitespace and newlines.";

test("parseFailedEditIndex: parses index", () => {
	assert.equal(parseFailedEditIndex(FAIL0), 0);
	assert.equal(parseFailedEditIndex("Could not find edits[12] in f"), 12);
	assert.equal(parseFailedEditIndex("some other error"), undefined);
	assert.equal(parseFailedEditIndex(""), undefined);
});

test("normalizeLine: tabs vs spaces collapse", () => {
	assert.equal(normalizeLine("\tfoo  bar\t"), normalizeLine("foo bar"));
	assert.equal(normalizeLine("  a\t b  "), "a b");
});

test("firstNonEmptyLine: skips blank lines", () => {
	assert.equal(firstNonEmptyLine("\n  \n\thello \n"), "hello");
	assert.equal(firstNonEmptyLine("   \n\t\n"), undefined);
});

test("hint: whitespace-only drift (tabs vs spaces) finds the region", () => {
	const fileText = ["function f() {", "\tconst x = 1;", "\treturn x;", "}"].join("\n") + "\n";
	const oldText = ["function f() {", "    const x = 1;", "    return x;", "}"].join("\n");
	const hint = hintForFailedEdit(FAIL0, [{ oldText, newText: "z" }], fileText, fileText.length);
	assert.ok(hint?.startsWith("Closest current text (lines 1-4):"), hint);
	assert.ok(hint?.includes("2: \tconst x = 1;"), hint);
});

test("hint: changed middle line finds the region", () => {
	const fileText = ["line one here", "line two here", "line three here", "unrelated tail"].join("\n");
	const oldText = ["line one here", "line 2 replaced", "line three here"].join("\n");
	const hint = hintForFailedEdit(FAIL0, [{ oldText, newText: "z" }], fileText, fileText.length);
	assert.ok(hint?.startsWith("Closest current text (lines 1-3):"), hint);
});

test("hint: totally missing text gives the fallback message", () => {
	const fileText = ["alpha", "beta", "gamma"].join("\n");
	const oldText = ["zzz no such", "yyy absent", "xxx gone"].join("\n");
	const hint = hintForFailedEdit(FAIL0, [{ oldText, newText: "z" }], fileText, fileText.length);
	assert.equal(
		hint,
		"oldText not found; the file may have changed - read lines around zzz no such again",
	);
});

test("display hints mask the whole text before clipping a returned excerpt", () => {
	const marker = "synthetic fixture label";
	const file = `header\n${marker}\nfooter\n`;
	const calls = [];
	const mask = text => {
		calls.push(text);
		return text.replace(marker, "[masked]");
	};
	const close = hintForFailedEdit(FAIL0, [{ oldText: "header\nchanged\nfooter" }], file, Buffer.byteLength(file), mask);
	assert.match(close, /Closest current text \(lines 1-3\):/);
	assert.match(close, /2: \[masked\]/);
	assert.equal(close.includes(marker), false);
	assert.equal(calls.at(-1), file, "masking sees the whole file, not clipped output");
	const fallback = hintForFailedEdit(FAIL0, [{ oldText: marker }], "unrelated", 9, mask);
	assert.match(fallback, /around \[masked\]/);
	assert.equal(fallback.includes(marker), false);
});

test("display hints retain a reliable range even if masking removes line breaks", () => {
	const sample = "test label first part\ntest label second part";
	const fixture = `intro\n${sample}\noutro`;
	const mask = text => text.replace(sample, "[masked]");
	const hint = hintForFailedEdit(FAIL0, [{ oldText: "intro\ntest label first part\nchanged\noutro" }], fixture, Buffer.byteLength(fixture), mask);
	assert.equal(hint, "Closest current region (lines 1-4): read those lines again.");
});

test("hint: edits[1] index is used correctly", () => {
	const fileText = ["keep a", "keep b", "keep c"].join("\n");
	const edits = [
		{ oldText: "nothing like this at all here", newText: "z" },
		{ oldText: ["keep a", "keep b", "keep c"].join("\n"), newText: "z" },
	];
	const err1 = "Could not find edits[1] in /tmp/x.ts. The oldText must match exactly.";
	const hint = hintForFailedEdit(err1, edits, fileText, fileText.length);
	assert.ok(hint?.startsWith("Closest current text (lines 1-3):"), hint);
});

test("hint: big file skipped", () => {
	const hint = hintForFailedEdit(FAIL0, [{ oldText: "a", newText: "b" }], "a\n", MAX_FILE_BYTES + 1);
	assert.equal(hint, undefined);
});

test("hint: non-matching error or bad index gives no hint", () => {
	assert.equal(hintForFailedEdit("boom", [{ oldText: "a", newText: "b" }], "a\n", 2), undefined);
	const err9 = "Could not find edits[9] in /tmp/x.ts.";
	assert.equal(
		hintForFailedEdit(err9, [{ oldText: "a", newText: "b" }], "a\n", 2),
		undefined,
	);
	assert.equal(hintForFailedEdit(FAIL0, "not-an-array", "a\n", 2), undefined);
});

test("findBestWindow: prefers window containing the first old line on ties", () => {
	const file = ["mid", "tail", "zzz", "head", "mid"];
	const hint = findBestWindow(file, ["head", "mid", "tail"]);
	assert.deepEqual(hint, { start: 1, end: 4, score: 2 / 3 });
});

test("eventText: joins content parts and error fields", () => {
	assert.equal(eventText({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }), "a\nb");
	assert.equal(eventText({ error: new Error(FAIL0) }), FAIL0);
	assert.equal(eventText({}), "");
});

test("hintForFailedEditFile: reads the edited file and never throws", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edit-hint-"));
	const file = path.join(dir, "x.ts");
	fs.writeFileSync(file, ["one", "two", "three"].join("\n") + "\n");
	const event = {
		content: [{ type: "text", text: FAIL0 }],
		input: { path: file, edits: [{ oldText: "one\nTWO\nthree", newText: "z" }] },
	};
	const hint = hintForFailedEditFile(event, file);
	assert.ok(hint?.startsWith("Closest current text (lines 1-3):"), hint);
	assert.equal(hintForFailedEditFile(event, path.join(dir, "missing.ts")), undefined);
	assert.equal(hintForFailedEditFile({ content: [] }, file), undefined);
	fs.rmSync(dir, { recursive: true, force: true });
});

// pi's error texts for a call with one edit omit the index (edit-diff.js getNotFoundError and siblings).
const SINGLE_NOT_FOUND = "Could not find the exact text in /tmp/x.ts. The old text must match exactly including all whitespace and newlines.";

test("single-edit not-found error gets the closest-text hint for edit 0", () => {
	assert.equal(parseFailedEditIndex(SINGLE_NOT_FOUND), 0);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edit-hint-"));
	const file = path.join(dir, "x.ts");
	fs.writeFileSync(file, "const a = 1;\nfunction foo() {\n  return a + 2;\n}\n");
	const event = {
		content: [{ type: "text", text: SINGLE_NOT_FOUND }],
		input: { path: file, edits: [{ oldText: "function foo() {\n  return a + 3;\n}", newText: "z" }] },
	};
	assert.equal(
		hintForFailedEditFile(event, file),
		"Closest current text (lines 2-4):\n2: function foo() {\n3:   return a + 2;\n4: }",
	);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("empty oldText error gets no hint", () => {
	assert.equal(hintForFailedEdit("oldText must not be empty in /tmp/x.ts.", [{ oldText: "", newText: "b" }], "a\n", 2), undefined);
});

test("duplicate error lists the first line of each match", () => {
	const file = "x\r\nreturn 1;\r\ny\r\nreturn 1;\r\nz\r\nreturn 1;\r\n";
	const single = "Found 3 occurrences of the text in /tmp/x.ts. The text must be unique. Please provide more context to make it unique.";
	assert.equal(
		hintForFailedEdit(single, [{ oldText: "return 1;", newText: "b" }], file, file.length),
		"oldText starts at lines 2, 4, 6; add nearby lines so it matches once.",
	);
	const multi = "Found 2 occurrences of edits[1] in /tmp/x.ts. Each oldText must be unique. Please provide more context to make it unique.";
	const edits = [{ oldText: "x", newText: "b" }, { oldText: "1;\r\ny\r\nreturn", newText: "b" }];
	assert.equal(hintForFailedEdit(multi, edits, `${file}${file}`, file.length * 2), "oldText starts at lines 2, 8; add nearby lines so it matches once.");
});

test("duplicate hint stays capped and is skipped when pi matched fuzzily", () => {
	const many = "k\n".repeat(40);
	const err = "Found 40 occurrences of the text in /tmp/x.ts.";
	const hint = hintForFailedEdit(err, [{ oldText: "k", newText: "b" }], many, many.length);
	assert.equal(hint, "oldText starts at lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, …; add nearby lines so it matches once.");
	const fuzzy = "a \nb\na\nb\n";
	assert.equal(hintForFailedEdit("Found 2 occurrences of the text in /tmp/x.ts.", [{ oldText: "a\nb", newText: "c" }], fuzzy, fuzzy.length), undefined);
});

test("overlap error shows the line range of both edits", () => {
	const file = "one\ntwo\nthree\nfour\n";
	const err = "edits[0] and edits[1] overlap in /tmp/x.ts. Merge them into one edit or target disjoint regions.";
	const edits = [{ oldText: "one\ntwo\nthree", newText: "a" }, { oldText: "three\nfour", newText: "b" }];
	assert.equal(hintForFailedEdit(err, edits, file, file.length), "edits[0] covers lines 1-3 and edits[1] covers lines 3-4; merge them into one edit.");
	assert.equal(hintForFailedEdit(err, [edits[0]], file, file.length), undefined);
});

test("no-change error names the edits whose newText equals oldText", () => {
	const single = "No changes made to /tmp/x.ts. The replacement produced identical content.";
	assert.equal(hintForFailedEdit(single, [{ oldText: "a", newText: "a" }], "a\n", 2), "newText is identical to oldText.");
	const multi = "No changes made to /tmp/x.ts. The replacements produced identical content.";
	const edits = [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "c" }];
	assert.equal(hintForFailedEdit(multi, edits, "a\nc\n", 4), "newText is identical to oldText in edits[1].");
	assert.equal(hintForFailedEdit(single, [{ oldText: "a’", newText: "a'" }], "a'\n", 3), undefined);
});
