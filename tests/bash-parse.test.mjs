// Tests for extensions/shared/bash-parse.ts parseBash (lexical bash parse).
// Runs the real exported functions (node's built-in TS type stripping).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	closeBacktick,
	findHeredocBodySubstitutions,
	findHeredocMarkers,
	findHeredocRanges,
	findSubstitutions,
	matchCloseParen,
	parseBash,
	splitSegments,
	tokenizeWords,
} from "../extensions/shared/bash-parse.ts";
import { bashWriteViolation } from "../extensions/xiegent-guard/reads/bash-guard.ts";
import { gitWriteSubcommand } from "../extensions/xiegent-task/child-guards.ts";

test("parseBash splits on ; && || | |& & and newlines", () => {
	assert.deepEqual(parseBash("echo a; echo b").map((s) => s.raw), ["echo a", "echo b"]);
	assert.deepEqual(parseBash("echo a && echo b").map((s) => s.raw), ["echo a", "echo b"]);
	assert.deepEqual(parseBash("echo a || echo b").map((s) => s.raw), ["echo a", "echo b"]);
	assert.deepEqual(parseBash("echo a | cat").map((s) => s.raw), ["echo a", "cat"]);
	assert.deepEqual(parseBash("echo a |& cat").map((s) => s.raw), ["echo a", "cat"]);
	assert.deepEqual(parseBash("echo a & echo b").map((s) => s.raw), ["echo a", "echo b"]);
	assert.deepEqual(parseBash("echo a\necho b").map((s) => s.raw), ["echo a", "echo b"]);
});

test("parseBash handles single quotes", () => {
	const seg = parseBash("echo 'a b'")[0];
	assert.deepEqual(seg.words, [
		{ text: "echo", quoted: false },
		{ text: "a b", quoted: true },
	]);
	assert.deepEqual(seg.assignments, []);
});

test("parseBash handles double quotes with escapes", () => {
	const seg = parseBash('echo "a\\"b"')[0];
	assert.deepEqual(seg.words, [
		{ text: "echo", quoted: false },
		{ text: 'a"b', quoted: true },
	]);
});

test("parseBash handles $'..' quotes", () => {
	const seg = parseBash("echo $'a b'")[0];
	assert.deepEqual(seg.words[1], { text: "a b", quoted: true });
});

test("tokenizeWords decodes $'...' ANSI-C escapes like Bash", () => {
	assert.deepEqual(tokenizeWords("echo $'\\x2do'")[1], { text: "-o", quoted: true });
	assert.deepEqual(tokenizeWords("echo $'\\055o'")[1], { text: "-o", quoted: true });
	assert.deepEqual(tokenizeWords("echo $'\\u002do'")[1], { text: "-o", quoted: true });
	assert.deepEqual(tokenizeWords("echo $'\\U0000002do'")[1], { text: "-o", quoted: true });
	assert.deepEqual(tokenizeWords("echo $'\\x2d'la")[1], { text: "-la", quoted: true });
	assert.deepEqual(tokenizeWords("echo $'a\\tb'")[1], { text: "a\tb", quoted: true });
	assert.deepEqual(tokenizeWords("echo $'a\\nb'")[1], { text: "a\nb", quoted: true });
	assert.deepEqual(tokenizeWords("echo $'\\cA'")[1], { text: "\x01", quoted: true });
	// Unknown escapes and digit-less \\x keep their backslash, as bash leaves them.
	assert.deepEqual(tokenizeWords("echo $'\\q'")[1], { text: "\\q", quoted: true });
	assert.deepEqual(tokenizeWords("echo $'\\x'")[1], { text: "\\x", quoted: true });
});

test("tokenizeWords flags $'...' escapes it cannot decode with certainty", () => {
	assert.deepEqual(tokenizeWords("echo $'\\c'")[1], { text: "\\c", quoted: true, uncertain: true });
	assert.equal(tokenizeWords("echo $'a\\")[1].uncertain, true);
	assert.equal(tokenizeWords("echo $'\\U00110000'")[1].uncertain, true);
});

test("parseBash words carry decoded $'...' values and the uncertain flag", () => {
	assert.deepEqual(parseBash("echo $'\\x2do'")[0].words[1], { text: "-o", quoted: true });
	assert.deepEqual(parseBash("echo $'\\c'")[0].words[1], { text: "\\c", quoted: true, uncertain: true });
});

test("parseBash treats backslash-newline as a continuation, not a split", () => {
	const segs = parseBash("echo foo\\\nbar");
	assert.equal(segs.length, 1);
	assert.deepEqual(segs[0].words, [
		{ text: "echo", quoted: false },
		{ text: "foobar", quoted: false },
	]);
});

test("parseBash joins backslash-newline between words", () => {
	const segs = parseBash("git \\\npush");
	assert.equal(segs.length, 1);
	assert.deepEqual(segs[0].words, [
		{ text: "git", quoted: false },
		{ text: "push", quoted: false },
	]);
	const cp = parseBash("cp /tmp/x \\\nlib/x.dart")[0];
	assert.deepEqual(cp.words, [
		{ text: "cp", quoted: false },
		{ text: "/tmp/x", quoted: false },
		{ text: "lib/x.dart", quoted: false },
	]);
});

test("parseBash joins backslash-newline inside double quotes", () => {
	const seg = parseBash('echo "foo\\\nbar"')[0];
	assert.deepEqual(seg.words, [
		{ text: "echo", quoted: false },
		{ text: "foobar", quoted: true },
	]);
});

test("parseBash keeps backslash-newline inside single quotes", () => {
	const seg = parseBash("echo 'foo\\\nbar'")[0];
	assert.deepEqual(seg.words, [
		{ text: "echo", quoted: false },
		{ text: "foo\\\nbar", quoted: true },
	]);
});

test("parseBash keeps backslash-newline inside heredoc bodies", () => {
	const seg = parseBash("cat <<EOF\nfoo\\\nbar\nEOF")[0];
	assert.deepEqual(seg.heredocs, [{ delim: "EOF", quoted: false, body: "foo\\\nbar" }]);
});

test("parseBash lists nested $(...) once with the inner text", () => {
	const seg = parseBash("echo $(foo $(bar))")[0];
	assert.deepEqual(seg.substitutions, ["foo $(bar)"]);
	assert.deepEqual(seg.words, [{ text: "echo", quoted: false }]);
});

test("parseBash lists backtick substitutions", () => {
	assert.deepEqual(parseBash("echo `date +%Y`")[0].substitutions, ["date +%Y"]);
	assert.deepEqual(parseBash('echo "`date`"')[0].substitutions, ["date"]);
	assert.deepEqual(parseBash("echo '$(x)'")[0].substitutions, []);
});

test("parseBash lists <(...) process substitutions", () => {
	const seg = parseBash("diff <(sort a) <(sort b)")[0];
	assert.deepEqual(seg.substitutions, ["sort a", "sort b"]);
	assert.deepEqual(seg.words, [{ text: "diff", quoted: false }]);
});

test("parseBash lists >(...) process substitutions", () => {
	const seg = parseBash("tee >(cat)")[0];
	assert.deepEqual(seg.substitutions, ["cat"]);
	assert.deepEqual(seg.words, [{ text: "tee", quoted: false }]);
	assert.deepEqual(seg.redirects, []);
});

test("splitSegments does not split inside <(...) process substitutions", () => {
	const segs = parseBash("diff <(sort a; echo) b");
	assert.deepEqual(segs.map((s) => s.raw), ["diff <(sort a; echo) b"]);
	assert.deepEqual(segs[0].substitutions, ["sort a; echo"]);
	assert.deepEqual(splitSegments("diff <(sort a; echo) b"), ["diff <(sort a; echo) b"]);
});

test("splitSegments does not split inside >(...) process substitutions", () => {
	const segs = parseBash("cat <(echo a; echo b) >(tee /tmp/x; cat)");
	assert.deepEqual(segs.map((s) => s.raw), ["cat <(echo a; echo b) >(tee /tmp/x; cat)"]);
	assert.deepEqual(segs[0].substitutions, ["echo a; echo b", "tee /tmp/x; cat"]);
});

test("splitSegments does not split inside $(...) or backticks, only after them", () => {
	const segs = parseBash("echo $(a; b) c; d");
	assert.deepEqual(segs.map((s) => s.raw), ["echo $(a; b) c", "d"]);
	assert.deepEqual(segs[0].substitutions, ["a; b"]);
	assert.deepEqual(segs[1].substitutions, []);
	const tick = parseBash("echo `a; b` c; d");
	assert.deepEqual(tick.map((s) => s.raw), ["echo `a; b` c", "d"]);
	assert.deepEqual(tick[0].substitutions, ["a; b"]);
});

test("splitSegments keeps nested process substitutions in one segment", () => {
	const segs = parseBash("cat <(x <(y; z); w)");
	assert.deepEqual(segs.map((s) => s.raw), ["cat <(x <(y; z); w)"]);
	assert.deepEqual(segs[0].substitutions, ["x <(y; z); w"]);
});

test("splitSegments treats quoted <( and ; as literal text", () => {
	for (const cmd of ['echo "<(a; b)"; d', "echo '<(a; b)'; d"]) {
		const segs = parseBash(cmd);
		assert.equal(segs.length, 2, cmd);
		assert.equal(segs[1].raw, "d", cmd);
		assert.deepEqual(segs[0].substitutions, [], cmd);
	}
});

test("splitSegments keeps an unbalanced <( as one segment (fail-closed, no hang)", () => {
	const segs = parseBash("diff <(a; b");
	assert.deepEqual(segs.map((s) => s.raw), ["diff <(a; b"]);
	assert.deepEqual(segs[0].substitutions, ["a; b"]);
	assert.deepEqual(splitSegments("echo `a; b"), ["echo `a; b"]);
});

test("splitSegments still splits plain subshells and brace groups (unchanged)", () => {
	assert.deepEqual(splitSegments("( a; b )"), ["( a", "b )"]);
	assert.deepEqual(splitSegments("{ a; b; }"), ["{ a", "b", "}"]);
});

test("guards still block writes hidden after ; inside a process substitution", () => {
	assert.notEqual(bashWriteViolation("source <(printf 'te'; printf 'e lib/x.ts')"), undefined);
	assert.match(bashWriteViolation("cat <(echo; tee lib/x.ts)") ?? "", /tee/);
	assert.equal(bashWriteViolation("diff <(sort a; echo) b"), undefined);
	assert.equal(gitWriteSubcommand("cat <(echo; git push)"), "push");
});

test("parseBash does not treat $((...)) arithmetic as a substitution", () => {
	assert.deepEqual(parseBash("echo $((1+2))")[0].substitutions, []);
});

test("parseBash parses a <<EOF heredoc with body", () => {
	const seg = parseBash("cat <<EOF\nhello\nEOF")[0];
	assert.deepEqual(seg.heredocs, [{ delim: "EOF", quoted: false, body: "hello" }]);
	assert.deepEqual(seg.words, [{ text: "cat", quoted: false }]);
	assert.deepEqual(seg.redirects, []);
	assert.deepEqual(seg.substitutions, []);
});

test("parseBash parses a <<-EOF heredoc", () => {
	const seg = parseBash("cat <<-EOF\n\thello\nEOF")[0];
	assert.deepEqual(seg.heredocs, [{ delim: "EOF", quoted: false, body: "\thello" }]);
});

test("parseBash marks a <<'EOF' heredoc quoted and skips its body", () => {
	const seg = parseBash("cat <<'EOF'\necho $(whoami)\nEOF")[0];
	assert.deepEqual(seg.heredocs, [{ delim: "EOF", quoted: true, body: "echo $(whoami)" }]);
	assert.deepEqual(seg.substitutions, []);
});

test("parseBash marks $'...' and $\"...\" heredoc delimiters uncertain", () => {
	assert.deepEqual(parseBash("cat <<$'EOF'\nhi\nEOF")[0].heredocs, [
		{ delim: "EOF", quoted: true, body: "hi", uncertain: true },
	]);
	assert.deepEqual(parseBash('cat <<$"EOF"\nhi\nEOF')[0].heredocs, [
		{ delim: "EOF", quoted: true, body: "hi", uncertain: true },
	]);
	assert.equal(parseBash("cat <<$'E\\x4fF'\nhi\nEOF")[0].heredocs[0].uncertain, true);
	assert.deepEqual(findHeredocMarkers("cat <<$'E\\x4fF'\nhi\nEOF\ntouch /tmp/hd_probe"), [
		{ delim: "Ex4fF", quoted: true, uncertain: true },
	]);
	assert.deepEqual(findHeredocMarkers("cat <<'EOF'\nhi\nEOF"), [{ delim: "EOF", quoted: true }]);
	assert.deepEqual(findHeredocRanges("cat <<$'EOF'\nhi\nEOF").bodies, [
		{ start: 13, end: 19, quoted: true, uncertain: true },
	]);
});

test("parseBash reports substitutions of unquoted heredoc bodies", () => {
	const seg = parseBash("cat <<EOF\necho $(whoami)\nEOF")[0];
	assert.deepEqual(seg.substitutions, ["whoami"]);
});

test("parseBash keeps a heredoc segment together with the next command split off", () => {
	const segs = parseBash("cat <<EOF\nx\nEOF\necho done");
	assert.deepEqual(segs.map((s) => s.raw), ["cat <<EOF\nx\nEOF", "echo done"]);
});

test("parseBash treats <<< as a here-string redirect, not a heredoc", () => {
	const seg = parseBash("cat <<< hello")[0];
	assert.deepEqual(seg.heredocs, []);
	assert.deepEqual(seg.redirects, [{ op: "<<<", target: "hello" }]);
	assert.deepEqual(seg.words, [{ text: "cat", quoted: false }]);
});

test("parseBash parses > >> 2> &> >&2 < redirects with targets", () => {
	assert.deepEqual(parseBash("echo hi > out.txt")[0].redirects, [{ op: ">", target: "out.txt" }]);
	assert.deepEqual(parseBash("echo hi >> log.txt")[0].redirects, [{ op: ">>", target: "log.txt" }]);
	assert.deepEqual(parseBash("cmd 2> err.txt")[0].redirects, [{ op: "2>", target: "err.txt" }]);
	assert.deepEqual(parseBash("cmd &> all.txt")[0].redirects, [{ op: "&>", target: "all.txt" }]);
	assert.deepEqual(parseBash("cmd >&2")[0].redirects, [{ op: ">&", target: "2" }]);
	assert.deepEqual(parseBash("cat < in.txt")[0].redirects, [{ op: "<", target: "in.txt" }]);
});

test("parseBash keeps redirect order and excludes targets from words", () => {
	const seg = parseBash("cmd < in > out")[0];
	assert.deepEqual(seg.redirects, [
		{ op: "<", target: "in" },
		{ op: ">", target: "out" },
	]);
	assert.deepEqual(seg.words, [{ text: "cmd", quoted: false }]);
});

test("parseBash strips quotes from redirect targets", () => {
	assert.deepEqual(parseBash('echo hi > "my file"')[0].redirects, [{ op: ">", target: "my file" }]);
});

test("parseBash decodes $'...' redirect targets like Bash (unknown escapes keep the backslash)", () => {
	assert.deepEqual(parseBash("echo hi > $'\\&1'")[0].redirects, [{ op: ">", target: "\\&1" }]);
	assert.deepEqual(parseBash("echo hi > $'\\/dev/null'")[0].redirects, [{ op: ">", target: "\\/dev/null" }]);
	assert.deepEqual(parseBash("echo hi > $'/dev/null'")[0].redirects, [{ op: ">", target: "/dev/null" }]);
	assert.deepEqual(parseBash("echo hi > $'a\\nb'")[0].redirects, [{ op: ">", target: "a\nb" }]);
});

test("parseBash keeps backslashes in double-quoted redirect targets except before $ ` \" \\ and newline", () => {
	assert.deepEqual(parseBash('echo hi > "&\\1"')[0].redirects, [{ op: ">", target: "&\\1" }]);
	assert.deepEqual(parseBash('echo hi > "a\\$b"')[0].redirects, [{ op: ">", target: "a$b" }]);
});

test("parseBash joins adjacent redirect target pieces into one target", () => {
	for (const target of ["'out'.txt", '"out".txt', "$'out'.txt", "out'.txt'"]) {
		assert.deepEqual(parseBash(`echo hi > ${target}`)[0].redirects, [{ op: ">", target: "out.txt" }], target);
	}
});

test("parseBash splits leading NAME=val assignments from words", () => {
	const seg = parseBash("FOO=1 BAR=2 cmd arg")[0];
	assert.deepEqual(seg.assignments, [
		{ text: "FOO=1", quoted: false },
		{ text: "BAR=2", quoted: false },
	]);
	assert.deepEqual(seg.words, [
		{ text: "cmd", quoted: false },
		{ text: "arg", quoted: false },
	]);
});

test("parseBash keeps quoted values in assignments and quoted names in words", () => {
	const seg = parseBash('FOO="a b" cmd')[0];
	assert.deepEqual(seg.assignments, [{ text: "FOO=a b", quoted: false }]);
	assert.deepEqual(seg.words, [{ text: "cmd", quoted: false }]);
	const quoted = parseBash('"FOO=1"')[0];
	assert.deepEqual(quoted.assignments, []);
	assert.deepEqual(quoted.words, [{ text: "FOO=1", quoted: true }]);
});

test("parseBash handles a full pipeline segment by segment", () => {
	const segs = parseBash("FOO=1 echo a > f && cat < g | sort");
	assert.deepEqual(segs.map((s) => s.raw), ["FOO=1 echo a > f", "cat < g", "sort"]);
	assert.deepEqual(segs[0].assignments, [{ text: "FOO=1", quoted: false }]);
	assert.deepEqual(segs[0].redirects, [{ op: ">", target: "f" }]);
	assert.deepEqual(segs[1].redirects, [{ op: "<", target: "g" }]);
	assert.deepEqual(segs[2].words, [{ text: "sort", quoted: false }]);
});

test("parseBash returns no segments for empty commands", () => {
	assert.deepEqual(parseBash(""), []);
	assert.deepEqual(parseBash("   "), []);
});

test("moved helpers are exported from the shared module", () => {
	for (const fn of [
		findHeredocRanges,
		splitSegments,
		tokenizeWords,
		findSubstitutions,
		findHeredocBodySubstitutions,
		matchCloseParen,
		closeBacktick,
	]) {
		assert.equal(typeof fn, "function");
	}
});
