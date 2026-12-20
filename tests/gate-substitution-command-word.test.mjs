// A command substitution or backtick whose output lands at or before the
// command word builds the command bash runs, so it is never read-only;
// substitutions inside arguments and assignment values keep their verdicts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { isReadOnlyBash } = await import(
	pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "gate.ts")).href
);

const forcedPush = ["git", "push", "--force"].join(" ");

const DENIED = [
	"$(echo rm -rf x) ls",
	"`echo touch x` ls",
	`$(echo ${forcedPush}) git status`,
	'"$(echo rm)" -rf x',
	"$(echo ls)",
	"ls$(echo x)",
	"$( $(echo rm) x ) ls",
	"timeout 5 $(echo rm) ls",
	"time $(echo rm) ls",
	"LC_ALL=C $(echo rm) ls",
	"ls; $(echo rm) ls",
	"ls && `echo rm` ls",
	"ls | $(echo rm) ls",
];

const ALLOWED = [
	"echo $(date)",
	"ls $(echo x)",
	'echo "$(date)"',
	"echo `date`",
	"echo $(ls $(echo x))",
	"ls <(echo x)",
	"for f in $(ls); do echo $f; done",
];

for (const c of [
	"<<<ls touch f",
	"<<< echo rm -rf x",
	"<<<ls $(echo touch) f",
	"<<< echo $(echo pwd)",
	"<<<ls ls",
	"<ls ls",
	"<<ls ls\nls",
	"<<<n=x",
	"LC_ALL=C <ls ls",
	"timeout 5 <<<ls ls",
	"ls x\r# ; touch f",
	"ls x\r",
	"cat <<'END'\r\nbody\r\nEND\r\n",
]) {
	test(`a leading redirect or CR is not read-only: ${JSON.stringify(c)}`, () => {
		assert.equal(isReadOnlyBash(c), false);
	});
}

test("redirects after the command and an ordinary comment stay read-only", () => {
	for (const c of ["cat <<< hi", 'wc -l <<< "a b"', "ls 2>/dev/null", "ls x # comment"]) {
		assert.equal(isReadOnlyBash(c), true, c);
	}
});

for (const c of ["n=$(ls x | wc -l)", 'n="$(echo $(ls x))"', "n=$(ls) m=$(date)", "n=$(ls)$(date)"]) {
	test(`read-only substitutions in assignment values: ${c}`, () => {
		assert.equal(isReadOnlyBash(c), true);
	});
}

test("a substitution at or before the command word is not read-only", () => {
	for (const c of DENIED) assert.equal(isReadOnlyBash(c), false, c);
});

test("a substitution in an argument keeps its read-only verdict", () => {
	for (const c of ALLOWED) assert.equal(isReadOnlyBash(c), true, c);
});
