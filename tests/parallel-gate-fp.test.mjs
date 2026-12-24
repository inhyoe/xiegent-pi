// False-positive fixes for extensions/xiegent-guard/gate/gate.ts
// (audit: 165 parallel-gate blocks in real sessions).
// Each positive test below covers behavior added by the fix: it fails
// against the pre-fix gate (verified via a HEAD checkout in /tmp).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	isMutatingBash,
	isReadOnlyBash,
} from "../extensions/xiegent-guard/gate/gate.ts";

// --- 5. read-only detection: newly accepted compound forms ---

test("isReadOnlyBash accepts C-style for loops with read-only bodies", () => {
	for (const cmd of [
		"for ((i=0; i<3; i++)); do echo $i; done",
		"for((i=0;i<3;i++)); do ls; done",
		"for ((i=0;i<2;i++)); do for ((j=0;j<2;j++)); do echo $i$j; done; done",
		"for ((i=0;i<2;i++)); do ((s+=i)); done; echo done",
	]) {
		assert.equal(isReadOnlyBash(cmd), true, cmd);
		assert.equal(isMutatingBash(cmd), false, cmd);
	}
});

test("isReadOnlyBash accepts arithmetic conditions and commands", () => {
	for (const cmd of ["while ((n > 0)); do ls; break; done", "until ((n == 0)); do break; done", "if ((x > 1)); then ls; fi", "((i++))"]) {
		assert.equal(isReadOnlyBash(cmd), true, cmd);
	}
});

test("isReadOnlyBash accepts group redirections fed by read-only substitutions", () => {
	for (const cmd of [
		"while read -r l; do echo \"$l\"; done < <(ls)",
		"for f in a b; do echo $f; done < <(git status)",
	]) {
		assert.equal(isReadOnlyBash(cmd), true, cmd);
	}
});

test("isReadOnlyBash still blocks mutating forms of the new shapes", () => {
	for (const cmd of [
		"for f in *; do rm \"$f\"; done",
		"(cd x && sed -i s/a/b/ f)",
		"n=$(rm x)",
		"ls > out.txt",
		"xargs rm",
		"find . -delete",
		"for ((i=0;i<3;i++)); do rm x; done",
		"for ((i=$(rm x);i<3;i++)); do ls; done",
		"for ((i=0;i<3;i++)); do ls",
		"for ((i=0; do ls; done",
		"((rm x); echo hi)",
		"while ((x=$(rm y))); do ls; done",
		"if ((x > 1)); then rm z; fi",
		"while read -r l; do echo \"$l\"; done < <(rm x)",
		"for ((i=0;i<3;i++)); do echo $i > out.txt; done",
		// Spec R7 (docs/specs/2026-11-09-readonly-bypass-design.md): the interior of
		// this arithmetic context contains `$` (the `$(ls | wc -l)` initializer), so
		// the judge rejects it before computing valueSet. Moved from
		// "accepts C-style for loops" after the fix; previously an accept case there.
		"for ((i=$(ls | wc -l); i>0; i--)); do echo $i; done",
		// Spec R7: the outer assignment value is not a decimal literal, so valueSet
		// is true, and the C-style header's `i` operands are then no longer
		// literal-only arithmetic. Previously an accept case.
		"n=$(for ((i=0;i<2;i++)); do ls; done)",
		// Spec R2: `FOO` is not in the prefix-assignment allowlist (LC_*/LANG/TZ/
		// NO_COLOR/COLUMNS, plus IFS only on `read`), so a leading assignment word
		// makes the segment not read-only. Moved from "keeps accepting established
		// read-only compound forms" after the fix; previously an accept case there.
		"FOO=$(ls) echo hi",
	]) {
		assert.equal(isReadOnlyBash(cmd), false, cmd);
		assert.equal(isMutatingBash(cmd), true, cmd);
	}
	for (const cmd of ["git commit", "npm install"]) {
		assert.equal(isReadOnlyBash(cmd), false, cmd);
	}
});

// --- regression: compound forms that already worked stay read-only ---

test("isReadOnlyBash keeps accepting established read-only compound forms", () => {
	for (const cmd of [
		"n=$(ls x | wc -l)",
		"cd dir && ls",
		"ls | head -5",
		"(ls; cat x)",
		"{ ls; cat x; }",
		"if ls; then echo hi; fi",
		"for f in a b; do echo $f; done",
	]) {
		assert.equal(isReadOnlyBash(cmd), true, cmd);
	}
});

// --- 6. spaced (( is nested subshells, not arithmetic ---

test("isReadOnlyBash blocks mutating commands hidden in (( subshells", () => {
	for (const cmd of [
		"((rm src/a.ts) )",
		"if ((rm a) ); then :; fi",
		"while ((touch a) ); do :; done",
		"(( $(rm a) ))",
		"((x=$(rm a)))",
		"for ((i=0; $(rm a); i++)); do :; done",
		// Same bypasses with a read-only body: these returned true before the fix
		// (the `:` forms above were already false only because `:` is not allowlisted).
		"if ((rm a) ); then ls; fi",
		"while ((touch a) ); do ls; done",
		"if ((rm a)); then ls; fi",
		"while ((touch a)); do ls; done",
	]) {
		assert.equal(isReadOnlyBash(cmd), false, cmd);
		assert.equal(isMutatingBash(cmd), true, cmd);
	}
});

test("isReadOnlyBash accepts strict arithmetic and read-only (( subshells", () => {
	for (const cmd of [
		"((i++))",
		"if (( n > 3 )); then ls; fi",
		"for ((i=0;i<3;i++)); do ls; done",
		// `((ls) )` is nested subshells running only `ls`, so it stays read-only.
		"((ls) )",
	]) {
		assert.equal(isReadOnlyBash(cmd), true, cmd);
		assert.equal(isMutatingBash(cmd), false, cmd);
	}
});
