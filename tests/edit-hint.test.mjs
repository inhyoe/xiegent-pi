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
