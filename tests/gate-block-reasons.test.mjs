// Gate block reasons (docs/specs/2026-11-18-gate-block-reasons-design.md):
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { readOnlyBlockSentence, readOnlyVerdict, isReadOnlyBash } = await import(
	pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "gate.ts")).href
);

const FIND_WRITE_SENTENCE =
	" Gate check: find with a primary that writes or runs commands (such as -exec, -delete, or -fprint). Instead: use find ... -print, or pipe it into xargs wc, cat, or echo.";
const NON_STATIC_SENTENCE =
	" Gate check: a $, backtick, glob, brace (such as {}), or ~ in an argument of a command whose options can write or run code. Instead: write the argument as a literal value; quotes help only for glob and brace characters.";

// --- Scenario 1-2: reason codes for representative inputs ---

test("readOnlyVerdict names the reason for each representative rejection (Scenario 1-2)", () => {
	const cases = [
		["find . -name a -delete", "find-write"],
		["find . -name a -exec cat {} +", "non-static-arg"],
		["ls > out.txt", "output-redirection"],
		["sudo ls", "wrapper"],
		["sed -i s/a/b/ f", "sed-write"],
		["echo ${x:=1}", "assign-expansion"],
		["cat \\\n f", "line-continuation"],
		["echo $(rm x)", "substitution"],
		["rm a.txt", "not-listed"],
	];
	for (const [command, reason] of cases) {
		assert.deepEqual(readOnlyVerdict(command), { readOnly: false, reason }, command);
		assert.equal(isReadOnlyBash(command), false, command);
	}
	assert.deepEqual(readOnlyVerdict("ls -la"), { readOnly: true });
	assert.equal(isReadOnlyBash("ls -la"), true);
});

test("the read-only rejection names the reason without echoing the command", () => {
	assert.equal(readOnlyBlockSentence("find extensions -name a -delete"), FIND_WRITE_SENTENCE);
	assert.equal(readOnlyBlockSentence(`find . -name "*.ts" -exec cat '{}' +`), FIND_WRITE_SENTENCE);
	assert.equal(readOnlyBlockSentence("rg -n foo $f"), NON_STATIC_SENTENCE);
	assert.doesNotMatch(readOnlyBlockSentence("export X=1"), /parallel_plan/);
	assert.doesNotMatch(readOnlyBlockSentence("adb shell"), /parallel_plan/);
});

// --- Scenario 3-1: xargs wc with count flags is read-only ---

test("xargs wc with count flags only is read-only and not blocked (Scenario 3-1)", () => {
	for (const command of [
		'find extensions -name "*.ts" | xargs wc -l',
		"ls | xargs -0 wc -lw",
		"ls | xargs wc -l -c",
	]) {
		assert.equal(isReadOnlyBash(command), true, command);
		assert.deepEqual(readOnlyVerdict(command), { readOnly: true }, command);
	}
});

// --- Scenario 3-2 + 깨질 입력 1-3, 5: everything else stays rejected ---

test("xargs forms outside wc count flags stay rejected with the xargs reason (Scenario 3-2)", () => {
	for (const command of [
		"ls | xargs wc --files0-from=x",
		"ls | xargs wc -l a.txt",
		"ls | xargs wc -l --",
		'ls | xargs wc "-l"',
		"ls | xargs wc -x",
		"ls | xargs cat -n",
		"ls | xargs sh -c 'wc -l'",
	]) {
		assert.deepEqual(readOnlyVerdict(command), { readOnly: false, reason: "xargs" }, command);
	}
});

test("static-arg and redirection checks fire before the xargs check (Scenario 3-2)", () => {
	assert.deepEqual(readOnlyVerdict("ls | xargs wc -l$(id)"), { readOnly: false, reason: "non-static-arg" });
	assert.deepEqual(readOnlyVerdict("ls | xargs -I{} wc -l {}"), { readOnly: false, reason: "non-static-arg" });
	assert.deepEqual(readOnlyVerdict("ls | xargs wc -l > out.txt"), { readOnly: false, reason: "output-redirection" });
});

test("a failing substitution in a for header is named substitution, not the inner reason", () => {
	assert.deepEqual(readOnlyVerdict("for f in $(rm x); do ls; done"), { readOnly: false, reason: "substitution" });
});

test("a >(…) process substitution is output-redirection, not substitution", () => {
	assert.deepEqual(readOnlyVerdict("cat >(ls)"), { readOnly: false, reason: "output-redirection" });
});
