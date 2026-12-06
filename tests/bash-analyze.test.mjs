// Shared bash command analysis: extensions/shared/bash-analyze.ts
// Exercises the interface moved out of xiegent-guard/reads/bash-guard.ts
// (wrapper peeling, code-runner detection, reinterpreted code) directly.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	commandIndex,
	decodeAnsiCEscapes,
	decodeAnsiCQuoting,
	expandEnvSplitWords,
	isCodeRunnerInvocation,
	isPipeBefore,
	reinterpCodes,
	scanCommandWords,
} from "../extensions/shared/bash-analyze.ts";
import { parseBash } from "../extensions/shared/bash-parse.ts";

const wordsOf = (command) => parseBash(command)[0].words.filter((w) => w.text.trim() !== "");
const effectiveCommand = (command) => {
	const words = wordsOf(command);
	return words[scanCommandWords(words).index]?.text;
};
/** reinterpCodes per segment, as the guards call it (prev segment + piped flag). */
const codesOf = (command, prep = (c) => c) => {
	const src = prep(command);
	const segments = parseBash(src);
	return segments.map((seg, i) => reinterpCodes(seg, i > 0 ? segments[i - 1] : undefined, i > 0, src));
};

test("scanCommandWords peels wrappers to the effective command", () => {
	const cases = [
		["sudo sed -i x", "sed"],
		["sudo -u root mycmd", "mycmd"],
		["env -i FOO=1 mycmd a", "mycmd"],
		["env -u HOME mycmd", "mycmd"],
		["env --unset HOME mycmd", "mycmd"],
		["timeout 5 mycmd", "mycmd"],
		["timeout -k 5 10 mycmd", "mycmd"],
		["nice -n 10 mycmd", "mycmd"],
		["xargs -0 mycmd", "mycmd"],
		["command mycmd", "mycmd"],
		["exec mycmd", "mycmd"],
		["exec -a name mycmd", "mycmd"],
		["nohup mycmd", "mycmd"],
		["mycmd arg", "mycmd"],
		// Chain of wrappers:
		["sudo env -i timeout 5 nice -n 5 mycmd arg", "mycmd"],
	];
	for (const [command, expected] of cases) {
		assert.equal(effectiveCommand(command), expected, command);
		assert.equal(commandIndex(wordsOf(command)), scanCommandWords(wordsOf(command)).index, command);
	}
});

test("scanCommandWords reports the eval position in the wrapper chain", () => {
	assert.equal(scanCommandWords(wordsOf("eval 'echo hi'")).evalIndex, 0);
	assert.equal(scanCommandWords(wordsOf("sudo eval 'echo hi'")).evalIndex, 1);
	assert.equal(scanCommandWords(wordsOf("echo eval")).evalIndex, -1);
});

test("expandEnvSplitWords expands env -S into argv words in place", () => {
	assert.deepEqual(
		expandEnvSplitWords(wordsOf(`env -S 'sh -c "echo hi"'`)).map((w) => w.text),
		["env", "sh", "-c", "echo hi"],
	);
	// Words after the -S argument stay appended after the split tokens.
	assert.deepEqual(
		expandEnvSplitWords(wordsOf(`env -S 'FOO=1 mycmd -x' tail`)).map((w) => w.text),
		["env", "FOO=1", "mycmd", "-x", "tail"],
	);
	// No env -S: unchanged.
	assert.deepEqual(
		expandEnvSplitWords(wordsOf("env FOO=1 mycmd")).map((w) => w.text),
		["env", "FOO=1", "mycmd"],
	);
});

test("isCodeRunnerInvocation: invocations that reinterpret a word as code", () => {
	const runners = [
		"bash -lc 'echo'",
		"sh -c 'echo'",
		"zsh -c 'echo'",
		"node -e 'x'",
		"node --eval 'x'",
		"python3 -c 'x'",
		"python -c 'x'",
		"perl -e 'x'",
		"perl -E 'x'",
		"ruby -e 'x'",
		"php -r 'x'",
		"awk '{print}'",
		"gawk '{print}'",
		"env -S 'sh -c x'",
		"watch ls",
		"flock f -c 'x'",
	];
	for (const command of runners) assert.equal(isCodeRunnerInvocation(wordsOf(command)), true, command);

	const plain = ["node script.js", "python3 script.py", "perl script.pl", "cat file", "grep x file", "ls -la"];
	for (const command of plain) assert.equal(isCodeRunnerInvocation(wordsOf(command)), false, command);
	assert.equal(isCodeRunnerInvocation([]), false);
});

test("reinterpCodes extracts the code a segment makes a shell re-parse", () => {
	assert.deepEqual(codesOf(`sh -c 'echo hi > a.ts'`), [["echo hi > a.ts"]]);
	assert.deepEqual(codesOf(`bash -lc 'echo hi'`), [["echo hi"]]);
	assert.deepEqual(codesOf(`eval 'echo hi'`), [["echo hi"]]);
	assert.deepEqual(codesOf(`env -S 'sh -c "echo hi"'`), [["echo hi"]]);
	assert.deepEqual(codesOf(String.raw`find . -exec sh -c 'echo {}' \;`), [[`sh -c 'echo {}'`]]);
	assert.deepEqual(codesOf(`trap 'echo bye' EXIT`), [["echo bye"]]);
	assert.deepEqual(codesOf(`sudo -s echo hi`), [["echo hi"]]);
	// Plain commands reinterpret nothing.
	assert.deepEqual(codesOf("ls -la"), [[]]);
	assert.deepEqual(codesOf("echo hi"), [[]]);
});

test("isPipeBefore detects segments fed by a pipe", () => {
	const piped = (command) => {
		const segments = parseBash(command);
		return segments.map((_, i) => isPipeBefore(command, segments, i));
	};
	assert.deepEqual(piped("echo hi | bash"), [false, true]);
	assert.deepEqual(piped("make x |& sh"), [false, true]);
	assert.deepEqual(piped("echo a | grep b | sh"), [false, true, true]);
	// `;` / `&&` separators do not pipe into the next segment.
	assert.deepEqual(piped("echo hi; bash"), [false, false]);
	assert.deepEqual(piped("echo hi && bash"), [false, false]);
});

test("reinterpCodes reads heredoc and pipe input of a shell from stdin", () => {
	assert.deepEqual(codesOf("bash <<'EOF'\necho hi\nEOF"), [["echo hi"]]);
	assert.deepEqual(codesOf(`echo 'echo piped' | bash`), [[], ["echo piped"]]);
});

test("reinterpCodes sees ANSI-C -c code after decodeAnsiCQuoting (as the guards prep it)", () => {
	assert.deepEqual(codesOf(String.raw`bash -c $'echo\x20hi'`, decodeAnsiCQuoting), [["echo hi"]]);
	assert.equal(decodeAnsiCEscapes(String.raw`a\x3e\nb`), "a>\nb");
	assert.equal(decodeAnsiCQuoting(String.raw`echo $'a\tb'`), 'echo "a\tb"');
});
