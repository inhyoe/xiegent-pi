// Tests for read-only parallel-gate forms: wordIsStatic quoting/escapes,
// `where` in READONLY_WORDS, and single-key `git config` reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { tokenizeWords } from "../extensions/shared/bash-parse.ts";
import { emptyGateState, gateToolCall, isReadOnlyBash } from "../extensions/xiegent-guard/gate/gate.ts";

const MUST_BE_TRUE = [
	"cd C:/Users/alice/.pi/agent/npm/node_modules/@example && ls -la --time-style=full-iso pi-provider-x/package.json | awk '{print $6, $7, $9}'; grep -n '\"version\"' provider-x-core/package.json",
	'cd C:/Users/alice/.pi-bolt/pi-bolt-win32-x64/docs && rg -n "showView|registerShortcut|setEditorComponent|CustomEditor|onTerminalInput|fullscreen|full-screen|height: \\"100%\\"" extensions.md tui.md keybindings.md | head -40',
	'cd C:/Users/alice/xiegent/extensions/xiegent-task && rg -n "setExpanded|toolDefinition|new ToolExecutionComponent|ToolExecutionComponent\\(" session-view.ts | head -10',
	"where pi-bolt 2>&1 | head -2",
	"node --version; where codegraph; where npm",
	"git config core.hooksPath",
	"git config --global user.name",
	'rg -n "a\\$(id)" src',
	"awk '{print $6, $7, $9}' f",
	"awk -F'|' '{print $2}' f",
	"awk -F@ '{print $1}' f",
	"awk --source 'BEGIN{print 1}' f",
	"awk -v x=1 --source 'BEGIN{print x}' f",
	"awk --source 'BEGIN{print 1}' --source 'BEGIN{print 2}' f",
	"awk -F, '{print $1}' f",
	"find . -name x",
	"where node # just a comment",
	"ls -la # it's fine",
	"cat <<EOF\nhello world\nEOF",
	"cat <<'EOF'\ntouch x\nEOF",
	"cat <<-EOF\n\thello\nEOF",
	"cat <<EOF # comment\nhello\nEOF",
];

const MUST_BE_FALSE = [
	"awk '{system(\"id\")}' f.txt",
	'awk \'{print > "/tmp/x"}\' f.txt',
	'awk \'{print $1 > "/tmp/x"}\' f',
	"awk '{print $1 >> \"x\"}' f",
	"awk '{print $1 | \"sh\"}' f",
	'awk \'{"date" | getline d; print $1}\' f',
	"awk '{system($1)}' f",
	'awk \'{printf "%s", $1 > "x"}\' f',
	"awk -f prog.awk f",
	'rg -n "a$(id)b" src',
	'rg -n "a`id`b" src',
	"rg 'a'\"$(id)\" src",
	'rg "a\\\\" --pre=sh "b" src',
	'rg "--pre=sh" src',
	'rg "a\\\nb" src',
	"rg x ~/.xiegent",
	"ls | xargs rg -l x",
	'rg -c x "$f"',
	"where node > out.txt",
	"where node | tee out.txt",
	"git config core.hooksPath newval",
	"git config --unset core.x",
	"git config --add a.b c",
	"git config -e",
	"git config --file x a.b",
	"git config a.b=c",
	"git branch core.x",
	"git tag v1.0",
	"pi-bolt --list-models",
	"pi-bolt --help",
	"codegraph uninit --help",
	'git config core.hooksPath ""',
	"git config core.hooksPath ''",
	'git config --global core.hooksPath ""',
	"git config --global user.name ''",
	'awk \'BEGIN {x=/"/; print $0 > "pr154-awk-print-marker"}\'',
	'awk \'BEGIN {x=/"/; print "a" > "m"}\' f',
	'awk \'/"/ {print $0 >> "m"}\' f',
	'awk \'{x="\\""; print $0 | "sh"}\' f',
	"awk '{system(\"id\")}' f",
	"awk 'BEGIN{while ((\"date\" | getline d) > 0) print d}'",
	'awk \'BEGIN {x=/"/; system("touch pr154_s"); print $0}\'',
	"awk '{close(\"f\")}' f",
	"awk '{fflush()}' f",
	"awk -F '' '{system(\"id\")}' f",
	'awk \'@load "rwarray"; BEGIN{a[1]=1; writea("out", a)}\'',
	'awk \'@load "inplace"; BEGINFILE{inplace::begin(FILENAME, "")} {print "z"} ENDFILE{inplace::end(FILENAME, "")}\' f',
	'awk \'BEGIN{f="sys" "tem"; @f("touch x")}\'',
	"awk -v f=system 'BEGIN{@f(\"touch x\")}'",
	'awk \'BEGIN { @load "fork" }\'',
	'awk \'@ load "rwarray"\'',
	'awk \'@include "x"\'',
	'awk \'@namespace "n"; BEGIN{print 1}\'',
	"awk '/@/ {print}' f",
	"find . -fprint0 out",
	'awk --source \'BEGIN{print 1}\' --source \'BEGIN{f="sys" "tem"; @f("touch x")}\'',
	"awk --source='BEGIN{print 1}' --source='BEGIN{system(\"touch x\")}'",
	"awk --source 'BEGIN{print 1}' -f evil.awk",
	"awk --source 'BEGIN{print 1}' -o out",
	"awk --source='BEGIN{print 1}' -l rwarray",
	"awk --source 'BEGIN{print 1}' -i inplace f",
	"awk --source 'BEGIN{print 1}' -E evil.awk",
	"awk --source 'BEGIN{print 1}' -d",
	"where node # '\ntouch x",
	'where node # "\ntouch x',
	"ls # '\ntouch x",
	"echo hi #'\nrm -f x",
	"ls # <<EOF\ntouch x\nEOF",
	"ls # <<'EOF'\ntouch x\nEOF",
	'ls # <<"EOF"\ntouch x\nEOF',
	"ls # <<-EOF\n\ttouch x\nEOF",
	"ls # <<EOF\ntouch x",
	"ls # <<$'EOF'\ntouch x\nEOF",
];

test("must-be-true read-only forms pass isReadOnlyBash", () => {
	for (const cmd of MUST_BE_TRUE) {
		assert.equal(isReadOnlyBash(cmd), true, `expected read-only: ${JSON.stringify(cmd)}`);
	}
});

test("must-be-false commands stay blocked by isReadOnlyBash", () => {
	for (const cmd of MUST_BE_FALSE) {
		assert.equal(isReadOnlyBash(cmd), false, `expected not read-only: ${JSON.stringify(cmd)}`);
	}
});

test("escaped quote in double-quoted rg pattern stays one pattern argument", () => {
	// In bash, `\"` inside double quotes escapes the quote rather than closing
	// the string, so `"a\" --pre=sh b"` is a single pattern argument (`a" --pre=sh b`)
	// to `rg`, not a `--pre=sh` option. Both `tokenizeWords` and `wordIsStatic`
	// follow bash semantics here, and `rgArgsReadOnly` sees no `--pre` / `--pre=`
	// argument, so the command is read-only.
	const cmd = 'rg "a\\" --pre=sh b" src';
	assert.deepEqual(
		tokenizeWords(cmd).map((w) => w.text),
		["rg", 'a" --pre=sh b', "src"],
	);
	assert.equal(isReadOnlyBash(cmd), true);

	// Contrast with `\\` before `"`, which escapes the backslash so `"` closes
	// the double quote and `--pre=sh` is exposed as a real option word.
	const splitOpt = 'rg "a\\\\" --pre=sh "b" src';
	assert.deepEqual(
		tokenizeWords(splitOpt).map((w) => w.text),
		["rg", "a\\", "--pre=sh", "b", "src"],
	);
	assert.equal(isReadOnlyBash(splitOpt), false);
});

test("additional wordIsStatic and git config boundaries", () => {
	for (const cmd of [
		"rg '`id`' src",
		'rg "a\\`id\\`" src',
		"git config --local core.filemode",
		"git config --system http.sslVerify",
		"git config --worktree user.email",
		"git config --global --local user.name",
	]) {
		assert.equal(isReadOnlyBash(cmd), true, `expected read-only: ${JSON.stringify(cmd)}`);
	}
	for (const cmd of [
		'rg "a\\',
		"rg a\\(b src",
		"git config --global",
		"git config --global a.b=c",
		"git config core.hooksPath --global",
		"git config foo",
		"git remote core.x",
		"git worktree core.x",
	]) {
		assert.equal(isReadOnlyBash(cmd), false, `expected not read-only: ${JSON.stringify(cmd)}`);
	}
});

test("gateToolCall allows read-only forms and blocks mutating/unsafe forms without a plan", () => {
	const state = emptyGateState();
	const cwd = "/repo";
	for (const command of [
		MUST_BE_TRUE[0],
		MUST_BE_TRUE[3],
		MUST_BE_TRUE[5],
		MUST_BE_TRUE[6],
		MUST_BE_TRUE[7],
		"awk '{print $6, $7, $9}' f",
		"awk -F'|' '{print $2}' f",
		"awk -F@ '{print $1}' f",
		"where node # just a comment",
		"ls -la # it's fine",
		"cat <<'EOF'\ntouch x\nEOF",
	]) {
		assert.equal(gateToolCall("bash", { command }, state, cwd), undefined, `expected allowed: ${command}`);
	}
	for (const command of [
		MUST_BE_FALSE[0],
		MUST_BE_FALSE[5],
		MUST_BE_FALSE[11],
		MUST_BE_FALSE[13],
		MUST_BE_FALSE[18],
		'git config core.hooksPath ""',
		"git config --global user.name ''",
		'awk \'BEGIN {x=/"/; print $0 > "pr154-awk-print-marker"}\'',
		'awk \'@load "rwarray"; BEGIN{a[1]=1; writea("out", a)}\'',
		'awk \'BEGIN{f="sys" "tem"; @f("touch x")}\'',
		"where node # '\ntouch x",
		"ls # <<EOF\ntouch x\nEOF",
	]) {
		assert.ok(gateToolCall("bash", { command }, state, cwd)?.block, `expected blocked: ${command}`);
	}
});
