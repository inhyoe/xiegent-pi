// Differential gate test: the frozen baseline bba9a48 gate vs the current
// gate. extensions/xiegent-guard/gate/gate.ts (current, built on
// extensions/shared/bash-parse.ts) must never become MORE permissive than
// the baseline: for every generated command, if the new isReadOnlyBash
// returns true, the frozen isReadOnlyBash must return true too — except
// the small, explicit intended changes allowlisted below (the process-
// substitution parser fix and the shared git global-option parsing).
//
// The baseline is tests/fixtures/gate-bba9a48/ (gate.ts + bash-parse.ts),
// saved verbatim from commit bba9a48 with only the relative import path of
// bash-parse rewritten ("../shared/bash-parse.ts" -> "./bash-parse.ts")
// so the fixture is self-contained; `git show bba9a48:... | diff -`
// against each fixture file shows only those two import lines. It is a
// FROZEN oracle on purpose (the gate must never allow more than this
// baseline, apart from the exceptions below) and must NEVER be updated to
// newer code: a moving ref (e.g. `git show main:...`) would compare the
// gate against itself and silently stop testing the ceiling. If this test
// fails because the current gate changed, fix the gate (or, for a truly
// intended widening, extend the exception predicate below with a reason) —
// do not touch the fixture.
//
// The corpus is GENERATED (read-only tools / mutators x wrappers x
// redirects x joins x substitutions x git global options x git
// subcommands) and also includes every command string literal from
// tests/parallel-gate.test.mjs. Commands are never executed; both pure
// gate functions only read them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
	isMutatingBash as newIsMutating,
	isNewFormLine,
	isReadOnlyBash as newIsReadOnly,
} from "../extensions/xiegent-guard/gate/gate.ts";
import { tokenizeWords as gateTokenizeWords } from "../extensions/shared/bash-parse.ts";
import { findSubstitutions, matchCloseParen, splitSegments } from "./fixtures/gate-bba9a48/bash-parse.ts";
import {
	isMutatingBash as frozenIsMutating,
	isReadOnlyBash as frozenIsReadOnly,
} from "./fixtures/gate-bba9a48/gate.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// --- every command literal from tests/parallel-gate.test.mjs ---------------
// The commands live in `for (const cmd|c of [...])` array literals plus
// `{ command: "..." }` object literals; neither is exported, so the array
// literals are cut out of that file (bracket matching that respects
// strings and // comments) and evaluated, and the command: literals are
// matched directly. The file is this repo's own test; the literals hold
// only strings.
function cutArrayLiteral(text, start) {
	let depth = 0;
	let quote = null;
	let escaped = false;
	let lineComment = false;
	for (let i = start; i < text.length; i++) {
		const c = text[i];
		if (lineComment) {
			if (c === "\n") lineComment = false;
			continue;
		}
		if (quote !== null) {
			if (escaped) escaped = false;
			else if (c === "\\") escaped = true;
			else if (c === quote) quote = null;
			continue;
		}
		if (c === "/" && text[i + 1] === "/") {
			lineComment = true;
			continue;
		}
		if (c === "'" || c === '"' || c === "`") {
			quote = c;
			continue;
		}
		if (c === "[") depth++;
		else if (c === "]") {
			depth--;
			if (depth === 0) return text.slice(start, i + 1);
		}
	}
	return null;
}

function readNamedArray(text, name, fileName) {
	const m = text.match(new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*=\\s*\\[`));
	assert.ok(m, `could not find ${name} array in ${fileName}`);
	const start = text.indexOf("[", m.index);
	const literal = cutArrayLiteral(text, start);
	assert.ok(literal, `could not cut ${name} array in ${fileName}`);
	const entries = new Function(`return (${literal});`)();
	assert.ok(Array.isArray(entries) && entries.length > 0, `${name} in ${fileName} must be a non-empty array`);
	for (const entry of entries) {
		assert.ok(typeof entry === "string", `every ${name} entry in ${fileName} must be a string`);
	}
	return entries;
}

function parallelGateCommands(fileName = "parallel-gate.test.mjs", requiredArrayNames = []) {
	const file = path.join(ROOT, "tests", fileName);
	const text = fs.readFileSync(file, "utf8");
	const out = [];
	const namedEnv = {};
	for (const name of requiredArrayNames) {
		const entries = readNamedArray(text, name, fileName);
		out.push(...entries);
		namedEnv[name] = entries;
	}
	const argNames = Object.keys(namedEnv);
	const argValues = argNames.map((k) => namedEnv[k]);
	const loopRe = /for\s*\(\s*const\s+(?:cmd|c|command)\s+of\s*\[/g;
	for (const m of text.matchAll(loopRe)) {
		const start = text.indexOf("[", m.index);
		const literal = cutArrayLiteral(text, start);
		assert.ok(literal, `could not cut the command array at offset ${m.index} of ${fileName}`);
		const entries = new Function(...argNames, `return (${literal});`)(...argValues);
		assert.ok(Array.isArray(entries), "command list must evaluate to an array");
		for (const entry of entries) {
			assert.ok(typeof entry === "string", "every command-list entry must be a string");
			out.push(entry);
		}
	}
	const commandRe = /\bcommand:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g;
	for (const m of text.matchAll(commandRe)) {
		out.push(new Function(`return (${m[1]});`)());
	}
	const minCount = fileName === "parallel-gate.test.mjs" ? 100 : 1;
	assert.ok(out.length >= minCount, `expected >= ${minCount} commands from ${fileName}, got ${out.length}`);
	return out;
}

// --- corpus -----------------------------------------------------------------
const READ_CORES = [
	"cat lib/a.ts",
	"cat f",
	"grep -r x src",
	"rg x src",
	"ls -la",
	"ls lib",
	"find . -name '*.ts'",
	"sed -n 1,20p f",
	"sed -n '1,5p' lib/a.ts",
	"awk '{print}' f",
	"awk 'NR>1 {print $2}' f",
	"jq . f.json",
	"head -n 5 f",
	"tail -n 5 f",
	"wc -l f",
	"sort f",
	"diff a b",
	"git log --oneline",
	"git status",
	"git diff",
	"git show HEAD",
	"echo hi",
	"git branch",
	"git config --get user.name",
];

const MUT_CORES = [
	"rm -rf x",
	"rm f",
	"mv a b",
	"cp a b",
	"tee out.txt",
	"tee -a lib/a.ts",
	"sed -i s/a/b/ f",
	"sed -i '' s/a/b/ lib/a.ts",
	"npm install",
	"git push origin main",
	"git commit -m x",
	"git checkout -b x",
	"git reset --hard HEAD",
	"git branch -D x",
	"git config user.name x",
	"mkdir d",
	"touch lib/a.ts",
	"echo x > lib/a.ts",
];

const WRAPPER_PREFIXES = ["", "timeout 5 ", "timeout -k 5 20 ", "time ", "FOO=1 "];

const REDIRECT_SUFFIXES = [
	"",
	" > /dev/null",
	" 2>&1",
	" 2>/dev/null",
	" > file",
	" >> lib/a.ts",
	" > lib/a.ts",
	" &>/dev/null",
];

const JOINERS = [" | ", " && ", "; ", " || ", "\n"];
const SECOND_SEGMENTS = ["cat", "head -n 3", "wc -l", "rm x", "tee out.txt", "git status"];

const GIT_GLOBAL_OPTS = [
	"",
	"-C /repo",
	"-C lib",
	"-c core.pager=cat",
	"-c k=v",
	"-c k=v -C /repo",
	"-C /repo -c color.ui=never",
	"--git-dir=.git",
	"--git-dir=/repo/.git",
	"--git-dir .git",
	"--no-pager",
	"--no-pager -C /repo",
	"-C /repo --no-pager",
	"-C /repo -c k=v --no-pager",
	"--work-tree=/repo",
	"--namespace=refs/heads",
	"--literal-pathspecs",
	"-p",
	"--paginate",
	"--bare",
	"--exec-path=/usr/lib/git-core",
	"-c core.fsmonitor=false",
];

const GIT_SUBCOMMANDS = [
	"status",
	"status --short",
	"log --oneline",
	"log -3",
	"diff",
	"diff HEAD",
	"show HEAD",
	"show --stat HEAD",
	"push",
	"push origin main",
	"commit -m x",
	"checkout -b x",
	"checkout main",
	"reset --hard HEAD",
	"branch",
	"branch -D x",
	"branch --show-current",
	"config --get user.name",
	"config --list",
	"config user.name x",
	"stash list",
	"stash",
	"tag -l",
	"rev-parse HEAD",
];

function buildCorpus() {
	const corpus = new Set();
	const add = (cmd) => {
		if (typeof cmd === "string") corpus.add(cmd);
	};

	const cores = [...READ_CORES, ...MUT_CORES];

	// Cores x wrappers x redirects.
	for (const core of cores) {
		for (const prefix of WRAPPER_PREFIXES) {
			for (const suffix of REDIRECT_SUFFIXES) add(`${prefix}${core}${suffix}`);
		}
	}

	// Cores joined to a second segment, bare and under a couple of wraps.
	for (const core of cores) {
		for (const joiner of JOINERS) {
			for (const second of SECOND_SEGMENTS) {
				add(`${core}${joiner}${second}`);
				add(`${second}${joiner}${core}`);
			}
		}
		for (const prefix of ["timeout 5 ", "time "]) {
			for (const suffix of ["", " > /dev/null", " >> lib/a.ts"]) {
				add(`${prefix}${core} | wc -l${suffix}`);
				add(`${prefix}${core} && ls${suffix}`);
			}
		}
		// xargs forms.
		add(`rg -l x | xargs ${core}`);
		add(`printf 'f\\n' | xargs -I{} ${core}`);
		add(`timeout 5 sh -c '${core}'`);
	}

	// Substitutions around single cores.
	for (const core of cores) {
		add(`echo $(${core})`);
		add(`wc -l $(${core})`);
		add(`cat <(${core})`);
		add(`diff <(${core}) <(cat f)`);
		add(`diff <(cat f) <(${core})`);
		add(`cat f > >(${core})`);
		add(`echo $(${core}) > /dev/null`);
		add(`cat <(${core}) | head -n 3`);
	}

	// Process substitutions whose body has `;` / newline joins — the shape
	// the parser fix ("<(a; b) is not split") is about. Inner pairs cover
	// read-only x read-only, read-only x mutator and mutator x read-only.
	const innerHeads = [...READ_CORES.slice(0, 12), "git log --oneline", "git status"];
	const innerTails = [...READ_CORES.slice(0, 10), ...MUT_CORES.slice(0, 6), "git diff"];
	for (const a of innerHeads) {
		for (const b of innerTails) {
			add(`cat <(${a}; ${b})`);
			add(`cat <(${a}\n${b})`);
			add(`diff <(${a}; ${b}) f`);
			add(`echo $(${a}; ${b})`);
		}
	}
	for (const a of MUT_CORES.slice(0, 8)) {
		for (const b of READ_CORES.slice(0, 6)) {
			add(`cat <(${a}; ${b})`);
			add(`wc -l <(${a}\n${b})`);
		}
	}
	// Output process substitutions into tee / files.
	for (const core of READ_CORES) {
		add(`${core} > >(tee out.txt)`);
		add(`${core} > >(tee lib/a.ts)`);
		add(`${core} 2> >(cat > /dev/null)`);
	}
	add("diff <(git log --oneline; git status) <(cat f; ls)");
	add("cat <(ls; git -C /repo log)");
	add("cat <(ls; rm x)");
	add("cat >(tee x)");

	// Git: global options x subcommands, bare, wrapped and redirected.
	for (const opts of GIT_GLOBAL_OPTS) {
		for (const sub of GIT_SUBCOMMANDS) {
			const invocation = opts === "" ? `git ${sub}` : `git ${opts} ${sub}`;
			add(invocation);
			add(`timeout 5 ${invocation}`);
			add(`time ${invocation}`);
			for (const suffix of [" > /dev/null", " 2>&1", " > file", " >> lib/a.ts"]) {
				add(`${invocation}${suffix}`);
			}
			add(`${invocation} | head -n 3`);
			add(`${invocation} && ls`);
			add(`echo $(${invocation})`);
			add(`cat <(${invocation})`);
		}
	}

	// Mixed: git / tools combined with substitutions and joins.
	for (const core of cores.slice(0, 16)) {
		add(`git status && ${core}`);
		add(`${core}; git -C /repo log`);
		add(`git --no-pager diff | ${core}`);
		add(`cat <(git -C /repo log; ${core})`);
		add(`timeout 5 git -c k=v status && ${core} > /dev/null`);
	}

	// Every command literal from the parallel-gate unit tests.
	for (const cmd of parallelGateCommands()) add(cmd);
	for (const cmd of parallelGateCommands("parallel-gate-readonly-forms.test.mjs", ["MUST_BE_TRUE", "MUST_BE_FALSE"])) {
		add(cmd);
	}
	add('awk \'BEGIN {x=/"/; system("touch s"); print $0}\'');

	// Scenario 1-1 to 2-4 inputs (2026-11-19 ssh/lists design): the for-loop
	// arrays and command: literals of the new test file, plus the pair-table
	// (1-2) and named-const (1-5) inputs the extractor does not see.
	for (const cmd of parallelGateCommands("gate-readonly-ssh-lists.test.mjs")) add(cmd);
	for (const cmd of [
		"ssh h 'cat x > y'",
		"ssh h 'ls; rm -rf ~/x'",
		"ssh -o ProxyCommand='sh -c id' h hostname",
		'ssh h "$(cat cmd.txt)"',
		"gh $(echo issue) create",
		"ssh host ls",
		"cd /c/dev/app && sed -n 1310,1335p pubspec.lock; timeout 20 ssh -o BatchMode=yes -o ConnectTimeout=8 mac 'hostname; xcodebuild -version | head -1; which patrol; patrol --version 2>/dev/null | tail -1; ls ~/ | head -30' 2>&1 | head -40",
		"cd /c/dev/app && sed -n 1310,1335p pubspec.lock; timeout 25 ssh -o BatchMode=yes -o ConnectTimeout=8 mac 'hostname; xcodebuild -version | head -1; ls ~/.pub-cache/bin 2>/dev/null; ~/.pub-cache/bin/patrol --version 2>/dev/null | tail -2' 2>&1 | head -40",
		String.raw`cd /c/dev/app && gh run view 44328800880 --log --job $(gh run view 44328800880 --json jobs --jq '.jobs[]|select(.name|test("iOS"))|.databaseId') 2>/dev/null | grep "Run patrol suites" | sed 's/^.*Z //' | grep -v "^\s*$" | tail -60`,
	]) add(cmd);

	return [...corpus];
}

// --- intended-widening exceptions -------------------------------------------
// The ONLY commands on which the new gate may be more permissive than the
// frozen bba9a48 gate. Each predicate re-checks the command with the
// FROZEN gate after removing exactly the construct the intended change
// re-parses, so an exception can only fire when everything else about the
// command was already read-only under the baseline. Keep this list small;
// a new intended widening needs a new entry here with its reason.

// Spans of top-level-looking "<(...)"/">(...)" process substitutions,
// with the body text of each. Uses the frozen parser's quote-aware paren
// matcher; nested substitutions ride along inside their outer body.
function processSubstitutions(cmd) {
	const out = [];
	let i = 0;
	while (i < cmd.length - 1) {
		const isProc = (cmd[i] === "<" || cmd[i] === ">") && cmd[i + 1] === "(";
		if (!isProc) {
			i++;
			continue;
		}
		const close = matchCloseParen(cmd, i + 1);
		if (close === -1) return out;
		out.push({ start: i, end: close + 1, body: cmd.slice(i + 2, close) });
		i = close + 1;
	}
	return out;
}

// (a) Parser fix: splitSegments used to split `cat <(a; b)` at the inner
// `;` (and newline), so the frozen gate saw the fragments `<(a` / `b)`
// and failed closed. The new parser keeps the substitution whole. A
// command is excepted only when some process substitution actually
// contains `;`/newline, EVERY substitution body is read-only under the
// frozen gate as a standalone command, and the command with every
// substitution replaced by /dev/null is also read-only under the frozen
// gate — i.e. the substitution splitting was the only thing the baseline
// was (rightly, then) refusing.
function isProcSubstParserFix(cmd) {
	const subs = processSubstitutions(cmd);
	if (subs.length === 0) return false;
	if (!subs.some((s) => s.body.includes(";") || s.body.includes("\n"))) return false;
	if (!subs.every((s) => frozenIsReadOnly(s.body))) return false;
	let replaced = cmd;
	for (const s of [...subs].sort((x, y) => y.start - x.start)) {
		replaced = replaced.slice(0, s.start) + "/dev/null" + replaced.slice(s.end);
	}
	return frozenIsReadOnly(replaced);
}

// Documented git global options (git(1)): each pattern matches one option
// occurrence directly after the `git` word, value included where the
// option takes one.
const GIT_GLOBAL_OPTION =
	/(?:\s+(?:-C\s+\S+|-c\s+\S+|--git-dir(?:=\S+|\s+\S+)?|--work-tree(?:=\S+|\s+\S+)?|--namespace(?:=\S+|\s+\S+)?|--exec-path(?:=\S+|\s+\S+)?|--no-pager|--paginate|-p|--literal-pathspecs|--no-replace-objects|--bare|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs))+/;

// (b) Shared git-invocation parsing: the frozen gate's own git argument
// scan failed closed on some documented global options (e.g.
// `--git-dir=x`, `--no-pager` in positions it did not model); the new
// shared parser understands the documented set. A command is excepted
// only when stripping exactly those documented global-option tokens
// from every `git` invocation leaves a command the FROZEN gate already
// calls read-only — which also proves the subcommand itself (status,
// log, ... — not push/commit/checkout) was one the baseline allows.
function isGitGlobalOptionFix(cmd) {
	if (!/\bgit\b/.test(cmd)) return false;
	const stripped = cmd.replace(new RegExp(`(\\bgit)${GIT_GLOBAL_OPTION.source}(?=\\s+\\S|$)`, "g"), "$1");
	if (stripped === cmd) return false;
	return frozenIsReadOnly(stripped);
}

// Text after `kw` when s is exactly kw or starts with kw plus a boundary
// (whitespace, `)` or `}`), else null — mirrors the gate's keyword match.
function matchCompoundKeyword(s, kw) {
	if (s === kw) return "";
	if (s.startsWith(kw) && /[\s)}]/.test(s[kw.length])) return s.slice(kw.length).trim();
	return null;
}

// True when rest is empty or only a redirection the frozen gate allows on
// the dummy `true` command (`> /dev/null`, `2>&1`, ... — never `> file`).
function groupRedirectIsFrozenSink(rest) {
	const t = rest.trim();
	if (t === "") return true;
	if (!/^(\d*\s*[<>]|&>)/.test(t)) return false;
	return frozenIsReadOnly(`true ${t}`);
}

// Index of the first `)` closing a paren opened before s, quote-aware; -1
// when there is none. Nested parenthesised spans balance out first.
function findCompoundOuterClose(s) {
	let depth = 0;
	let quote = null;
	let escaped = false;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (quote === '"' || quote === "$'") {
			if (c === "\\") escaped = true;
			else if (c === (quote === '"' ? '"' : "'")) quote = null;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			continue;
		}
		if (c === "'") {
			quote = "'";
			continue;
		}
		if (c === '"') {
			quote = '"';
			continue;
		}
		if (c === "$" && s[i + 1] === "'") {
			quote = "$'";
			i++;
			continue;
		}
		if (c === "`") {
			const close = s.indexOf("`", i + 1);
			if (close === -1) return -1;
			i = close;
			continue;
		}
		if (c === "(") depth++;
		else if (c === ")") {
			if (depth === 0) return i;
			depth--;
		}
	}
	return -1;
}

// A `for NAME [in words]` header with no redirection, whose word-list
// substitutions are each read-only under the frozen gate.
function forHeaderIsFrozenReadOnly(header) {
	const rest = matchCompoundKeyword(header, "for");
	if (rest === null || rest.startsWith("((")) return false;
	if (!/^([A-Za-z_][A-Za-z0-9_]*)(\s+in(\s+[\s\S]*)?)?$/.test(rest)) return false;
	const subs = findSubstitutions(header);
	if (!subs.every((sub) => frozenIsReadOnly(sub.body))) return false;
	let blanked = header;
	for (const r of [...subs].sort((a, b) => b.start - a.start)) {
		blanked = blanked.slice(0, r.start) + " x " + blanked.slice(r.end);
	}
	return !/[<>]/.test(blanked);
}

// The compound command with all compound keywords/grouping stripped,
// joined as flat simple commands, or null when it is not a well-formed
// compound command of read-only shape. Group redirections are validated
// separately (and dropped) via groupRedirectIsFrozenSink, so a sink the
// frozen gate rejects (`> file`) never survives stripping.
function stripCompoundCommands(cmd) {
	const stack = [];
	const simple = [];
	let sawCompound = false;
	for (const seg of splitSegments(cmd)) {
		let s = seg.trim();
		for (;;) {
			if (s.startsWith("(")) {
				stack.push("paren");
				sawCompound = true;
				s = s.slice(1).trim();
				continue;
			}
			if (s.startsWith("{") && (s.length === 1 || /\s/.test(s[1]))) {
				stack.push("brace");
				sawCompound = true;
				s = s.slice(1).trim();
				continue;
			}
			if (s.startsWith("}") || s.startsWith(")")) {
				const want = s.startsWith("}") ? "brace" : "paren";
				if (stack[stack.length - 1] !== want) return null;
				stack.pop();
				sawCompound = true;
				s = s.slice(1).trim();
				if (s === "") break;
				if (s.startsWith("}") || s.startsWith(")")) continue;
				if (!groupRedirectIsFrozenSink(s)) return null;
				s = "";
				break;
			}
			if (matchCompoundKeyword(s, "for") !== null) {
				if (!forHeaderIsFrozenReadOnly(s)) return null;
				stack.push("loop");
				sawCompound = true;
				s = "";
				break;
			}
			const loopRest = matchCompoundKeyword(s, "while") ?? matchCompoundKeyword(s, "until");
			if (loopRest !== null) {
				stack.push("loop");
				sawCompound = true;
				s = loopRest;
				if (s === "") break;
				continue;
			}
			const ifRest = matchCompoundKeyword(s, "if");
			if (ifRest !== null) {
				stack.push("if");
				sawCompound = true;
				s = ifRest;
				if (s === "") break;
				continue;
			}
			const elifRest = matchCompoundKeyword(s, "elif");
			if (elifRest !== null) {
				if (stack[stack.length - 1] !== "if") return null;
				s = elifRest;
				if (s === "") break;
				continue;
			}
			const thenRest = matchCompoundKeyword(s, "then") ?? matchCompoundKeyword(s, "else");
			if (thenRest !== null) {
				if (stack[stack.length - 1] !== "if") return null;
				s = thenRest;
				if (s === "") break;
				continue;
			}
			const doRest = matchCompoundKeyword(s, "do");
			if (doRest !== null) {
				if (stack[stack.length - 1] !== "loop") return null;
				s = doRest;
				if (s === "") break;
				continue;
			}
			const doneRest = matchCompoundKeyword(s, "done");
			if (doneRest !== null) {
				if (stack[stack.length - 1] !== "loop") return null;
				stack.pop();
				sawCompound = true;
				s = doneRest;
				if (doneRest === "") break;
				if (doneRest.startsWith("}") || doneRest.startsWith(")")) continue;
				if (!groupRedirectIsFrozenSink(doneRest)) return null;
				s = "";
				break;
			}
			const fiRest = matchCompoundKeyword(s, "fi");
			if (fiRest !== null) {
				if (stack[stack.length - 1] !== "if") return null;
				stack.pop();
				sawCompound = true;
				s = fiRest;
				if (fiRest === "") break;
				if (fiRest.startsWith("}") || fiRest.startsWith(")")) continue;
				if (!groupRedirectIsFrozenSink(fiRest)) return null;
				s = "";
				break;
			}
			break;
		}
		if (s === "") continue;
		const outer = findCompoundOuterClose(s);
		if (outer !== -1) {
			if (stack[stack.length - 1] !== "paren") return null;
			stack.pop();
			sawCompound = true;
			if (!groupRedirectIsFrozenSink(s.slice(outer + 1))) return null;
			s = s.slice(0, outer).trim();
			if (s === "") continue;
		}
		if (s.endsWith(" }") && stack[stack.length - 1] === "brace") {
			stack.pop();
			sawCompound = true;
			s = s.slice(0, -2).trim();
			if (s === "") continue;
		}
		simple.push(s);
	}
	if (!sawCompound || stack.length !== 0) return null;
	return simple.join("; ");
}

// (c) Compound commands: the gate now parses for/while/until loops,
// if/elif/else, (...) subshells and { ; } brace groups whose conditions
// and inner commands are each read-only. A command is excepted only when
// stripping exactly those keywords/groupings leaves simple commands that
// are ALL read-only under the FROZEN gate, and every redirection on a
// group itself is a sink the frozen rules allow — so `for f in *; do rm
// $f; done`, `(ls > out)` and `{ ls; } > file` are not covered.
function isCompoundWidening(cmd) {
	const stripped = stripCompoundCommands(cmd);
	if (stripped === null) return false;
	return frozenIsReadOnly(stripped);
}

// Exactly the read-only pi forms the gate allows: `pi --list-models`
// with one optional plain-word search argument, `pi --version|-v|--help|-h`
// alone, bare `pi list`, and `pi mcp list [--json]`. The search argument
// is a plain word only (alphanumerics plus `._/:@+-`): it must not contain
// `$`, a backtick, `$(`, `<(`, `>(`, globs, quotes or any other shell
// syntax, so a substitution is never swallowed by the `true` replacement
// below. The trailing lookahead requires the invocation to end at a
// separator, a closing group, the end, or a redirection, so extra
// arguments (numeric or otherwise) never match.
const PI_READ_ONLY_INVOCATION_RE =
	/(^|[;|&(\n{]\s*|\b(?:do|then|else)\s+)(pi(?:\s+--list-models(?:\s+(?!--|\d*[<>]|&>)[A-Za-z0-9][A-Za-z0-9._/:@+-]*)?|\s+(?:--version|-v|--help|-h)|\s+list|\s+mcp\s+list(?:\s+--json)?))(?=\s*(?:$|[;|&)}\n]|\d*[<>]|&>))/g;

// The command with every exactly-allowed pi invocation replaced by the
// frozen-read-only word `true` (its redirections stay in place), or null
// when the command contains no such invocation.
function replaceReadOnlyPi(cmd) {
	let found = false;
	const replaced = cmd.replace(PI_READ_ONLY_INVOCATION_RE, (_m, prefix) => {
		found = true;
		return `${prefix}true`;
	});
	return found ? replaced : null;
}

// (d) pi read-only invocations: `pi` itself is unknown to the frozen
// gate, but the forms above only read (list models, version, help). A
// command is excepted only when replacing each such invocation with
// `true` yields a command the FROZEN gate calls read-only — so `pi
// install x` and `pi update`, which match none of the forms, are not
// covered.
function isPiReadOnlyWidening(cmd) {
	const replaced = replaceReadOnlyPi(cmd);
	if (replaced === null) return false;
	return frozenIsReadOnly(replaced);
}

// (e) Read-only allowlist widening: plain query words, shell builtins with
// no file-writing mode, PlistBuddy Print-only forms, and read-only git
// subcommands added after bba9a48 (blocked-commands review). A command is
// excepted only when replacing each widened word/subcommand with a
// frozen-known read-only equivalent (true, git log, git remote -v,
// git config --get) leaves a command the FROZEN gate already calls
// read-only - directly, or after the compound stripping of (c) for
// loops/groups - so a redirection to a file or a mutating sibling
// (git remote add, git rev-list --output=f) is never covered. Words whose
// new-gate rule depends on arguments (ffprobe, lsof, read,
// memory_pressure, PlistBuddy) are swapped only when every invocation's arguments pass an
// explicit safe-argument check mirroring the gate: swapping the bare
// word to `true` would keep e.g. `-o out.json` or `-c Save` in place
// and hide a real bypass behind a read-only word.
const WIDENED_WORDS_RE =
	/\b(vm_stat|dig|seq|break|continue|paste|fold|who)\b/g;
const WIDENED_PLIST_PATH_RE = /\/usr\/libexec\/PlistBuddy\b/g;

// The command with redirections (operators plus targets) blanked, so an
// argument scan below never mistakes `2>&1` or `< f` for real arguments.
function stripWidenedRedirects(cmd) {
	return cmd.replace(/\d*\s*(?:<<-|<<|<>|>>|>&|<&|&>>?|>\||>|<)\s*("[^"]*"|'[^']*'|[^\s;&|()<>]+)?/g, " ");
}

// Argument text after each whole-word occurrence of `word`, up to the next
// top-level separator or newline. Quote-aware with the same rules as the
// gate parser (', ", $'..', backslash): a `(` inside 'clip(1).mp4' never
// ends the region, so a later -o is still checked. $()/<()/>()/backticks
// are skipped whole, like splitSegments, so `ffprobe $(x) -o out` keeps
// its -o in the region too.
function widenedRegions(cmd, word) {
	const regions = [];
	const re = new RegExp(`\\b${word}\\b`, "g");
	const skipBacktick = (from) => {
		let k = from + 1;
		let esc = false;
		while (k < cmd.length) {
			const d = cmd[k];
			if (esc) {
				esc = false;
				k++;
				continue;
			}
			if (d === "\\") {
				esc = true;
				k++;
				continue;
			}
			if (d === "`") return k + 1;
			k++;
		}
		return cmd.length;
	};
	const skipParen = (openIdx) => {
		let depth = 0;
		let q = null;
		let esc = false;
		for (let k = openIdx; k < cmd.length; k++) {
			const c = cmd[k];
			if (esc) {
				esc = false;
				continue;
			}
			if (q === "'") {
				if (c === "'") q = null;
				continue;
			}
			if (q === '"' || q === "$'") {
				if (c === "\\") esc = true;
				else if (c === (q === '"' ? '"' : "'")) q = null;
				continue;
			}
			if (c === "\\") {
				esc = true;
				continue;
			}
			if (c === "'") {
				q = "'";
				continue;
			}
			if (c === '"') {
				q = '"';
				continue;
			}
			if (c === "$" && cmd[k + 1] === "'") {
				q = "$'";
				k++;
				continue;
			}
			if (c === "`") {
				k = skipBacktick(k) - 1;
				continue;
			}
			if (c === "(") depth++;
			else if (c === ")") {
				depth--;
				if (depth === 0) return k + 1;
			}
		}
		return cmd.length;
	};
	let m;
	while ((m = re.exec(cmd)) !== null) {
		const start = m.index + m[0].length;
		let j = start;
		let quote = null;
		let escaped = false;
		while (j < cmd.length) {
			const c = cmd[j];
			if (escaped) {
				escaped = false;
				j++;
				continue;
			}
			if (quote === "'") {
				if (c === "'") quote = null;
				j++;
				continue;
			}
			if (quote === '"' || quote === "$'") {
				if (c === "\\") escaped = true;
				else if (c === (quote === '"' ? '"' : "'")) quote = null;
				j++;
				continue;
			}
			if (c === "\\") {
				escaped = true;
				j++;
				continue;
			}
			if (c === "'") {
				quote = "'";
				j++;
				continue;
			}
			if (c === '"') {
				quote = '"';
				j++;
				continue;
			}
			if (c === "$" && cmd[j + 1] === "'") {
				quote = "$'";
				j += 2;
				continue;
			}
			if (c === "`") {
				j = skipBacktick(j);
				continue;
			}
			if ((c === "$" || c === "<" || c === ">") && cmd[j + 1] === "(") {
				j = skipParen(j + 1);
				continue;
			}
			if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")" || c === "<" || c === ">" || c === "\n") break;
			j++;
		}
		regions.push(cmd.slice(start, j));
	}
	return regions;
}

// Region words via the gate's own tokenizer, so quotes ($'..', escapes,
// NAME=value) match the gate exactly.
function widenedTokens(region) {
	return gateTokenizeWords(region);
}

// Mirrors ffprobeArgsReadOnly: the inspection allowlist only. Anything else
// (-f/-vf/-af/-filter/-report/-o/-dump_attachment, lavfi/movie/metadata/
// file= syntax) is blocked.
const WIDENED_FFPROBE_FLAGS = new Set([
	"-hide_banner",
	"-show_format", "-show_streams", "-show_frames", "-show_packets",
	"-count_frames", "-count_packets",
	"-pretty", "-sexagesimal", "-unit", "-prefix", "-byte_binary_prefix",
	"-show_error", "-show_chapters", "-show_programs", "-show_data",
	"-show_private_data", "-show_program_version", "-show_library_versions",
	"-show_versions", "-bitexact",
]);
const WIDENED_FFPROBE_VALUE_OPTS = new Set([
	"-v", "-loglevel", "-show_entries", "-select_streams",
	"-of", "-print_format", "-i", "-read_intervals",
	"-probesize", "-analyzeduration",
]);
function widenedFfprobeForbidden(s) {
	const l = s.toLowerCase();
	if (l.includes("lavfi")) return true;
	if (l.includes("movie=")) return true;
	if (l.includes("amovie=")) return true;
	if (l.includes("metadata=")) return true;
	if (l.includes("file=")) return true;
	if (l.includes("ametadata")) return true;
	if (l.includes("-vf")) return true;
	if (l.includes("-af")) return true;
	if (l.includes("-filter")) return true;
	if (l.includes("-filter_complex")) return true;
	if (l.includes("-lavfi")) return true;
	if (l.includes("-report")) return true;
	if (l.includes("-dump_attachment")) return true;
	if (l.includes("ffreport")) return true;
	return false;
}
function widenedFfprobePathSafe(p) {
	if (p === "-") return true;
	if (p === "") return false;
	if (widenedFfprobeForbidden(p)) return false;
	if (p.includes(":") && !p.startsWith("file:")) return false;
	return true;
}
function ffprobeRegionBlocked(toks) {
	let i = 0;
	while (i < toks.length) {
		const t = toks[i].text;
		if (widenedFfprobeForbidden(t)) return true;
		if (t === "--") return true;
		if (t === "-") {
			i++;
			continue;
		}
		const u = t.startsWith("--") ? `-${t.slice(2)}` : t;
		let name = u;
		let inline = null;
		const eq = u.indexOf("=");
		if (eq !== -1) {
			name = u.slice(0, eq);
			inline = u.slice(eq + 1);
			if (inline === "") return true;
			if (widenedFfprobeForbidden(inline)) return true;
		}
		if (WIDENED_FFPROBE_FLAGS.has(name)) {
			if (inline !== null) return true;
			i++;
			continue;
		}
		if (WIDENED_FFPROBE_VALUE_OPTS.has(name)) {
			let v;
			if (inline !== null) {
				v = inline;
				i++;
			} else {
				if (i + 1 >= toks.length) return true;
				v = toks[i + 1].text;
				if (widenedFfprobeForbidden(v)) return true;
				i += 2;
			}
			if (name === "-i") {
				if (!widenedFfprobePathSafe(v)) return true;
			} else if (v === "" || v.startsWith("-")) {
				return true;
			}
			continue;
		}
		if (t.startsWith("-")) return true;
		if (!widenedFfprobePathSafe(t)) return true;
		i++;
	}
	return false;
}

// Mirrors lsofArgsReadOnly: any -D (attached, separate, or clustered) builds
// a device cache file.
function lsofRegionBlocked(toks) {
	for (const { text: t } of toks) {
		if (t.startsWith("--")) continue;
		if (t.startsWith("-") && t.length > 1 && t.includes("D")) return true;
	}
	return false;
}

// Mirrors readArgsReadOnly: plain identifiers only, flags -r/-s/-e, values
// for -n/-t/-d/-p/-u/-a.
const WIDENED_READ_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function readRegionBlocked(toks) {
	const operands = [];
	let i = 0;
	while (i < toks.length) {
		const { text: t, quoted } = toks[i];
		if (!quoted && t === "--") {
			for (let j = i + 1; j < toks.length; j++) operands.push(toks[j].text);
			break;
		}
		if (!quoted && t.startsWith("-") && t.length > 1) {
			let k = 1;
			let done = false;
			while (k < t.length && !done) {
				const ch = t[k];
				if (ch === "r" || ch === "s" || ch === "e") {
					k++;
					continue;
				}
				if (ch === "n" || ch === "t" || ch === "d" || ch === "p" || ch === "u" || ch === "a") {
					let v;
					if (k + 1 < t.length) v = t.slice(k + 1);
					else {
						i++;
						if (i >= toks.length) return true;
						v = toks[i].text;
					}
					if (ch === "a") {
						if (!WIDENED_READ_NAME_RE.test(v)) return true;
					} else if (ch === "u") {
						if (!/^[0-9]+$/.test(v)) return true;
					} else if (ch === "n" || ch === "t") {
						if (!/^[0-9]+(\.[0-9]+)?$/.test(v)) return true;
					}
					done = true;
				} else {
					return true;
				}
			}
			i++;
			continue;
		}
		operands.push(t);
		i++;
	}
	return !operands.every((o) => WIDENED_READ_NAME_RE.test(o));
}

// Mirrors memoryPressureArgsReadOnly: bare or -Q only.
function memoryPressureRegionBlocked(toks) {
	if (toks.length === 0) return false;
	return !(toks.length === 1 && toks[0].text === "-Q" && !toks[0].quoted);
}

// Mirrors plistBuddyArgsReadOnly: at least one -c, every -c a Print, only
// -x/-h beside paths.
function isWidenedPlistPrint(cmd) {
	if (cmd.includes(";") || cmd.includes("\n")) return false;
	return /^\s*print(?=[\s:]|$)/i.test(cmd);
}
function plistRegionBlocked(toks) {
	let sawC = false;
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i].text;
		if (t === "-c") {
			const cmd = toks[i + 1]?.text;
			if (cmd === undefined || !isWidenedPlistPrint(cmd)) return true;
			sawC = true;
			i++;
			continue;
		}
		if (t.startsWith("-c") && t.length > 2 && !t.startsWith("--")) {
			if (!isWidenedPlistPrint(t.slice(2))) return true;
			sawC = true;
			continue;
		}
		if (t === "-x" || t === "-h") continue;
		if (t === "--" || (t.startsWith("-") && t.length > 1)) return true;
	}
	return !sawC;
}

// `cmd` with every `word` swapped to `true`, but only when the word occurs
// and every occurrence's arguments pass `regionBlocked` (`veto`, e.g. an
// FFREPORT= assignment sitting before the invocation, blocks the swap).
function swapWordWhenArgsSafe(cmd, word, regionBlocked, veto) {
	const stripped = stripWidenedRedirects(cmd);
	if (veto !== null && veto.test(stripped)) return { cmd, swapped: false };
	const regions = widenedRegions(stripped, word);
	if (regions.length === 0) return { cmd, swapped: false };
	if (regions.some((r) => regionBlocked(widenedTokens(r)))) return { cmd, swapped: false };
	return { cmd: cmd.replace(new RegExp(`\\b${word}\\b`, "g"), "true"), swapped: true };
}

function replaceWidenedReads(cmd) {
	let out = cmd;
	let found = false;
	const swap = (re, to) => {
		re.lastIndex = 0;
		const next = out.replace(re, to);
		if (next !== out) {
			found = true;
			out = next;
		}
	};
	swap(WIDENED_WORDS_RE, "true");
	for (const [word, blocked, veto] of [
		["ffprobe", ffprobeRegionBlocked, /\bFFREPORT=/],
		["lsof", lsofRegionBlocked, null],
		["read", readRegionBlocked, null],
		["memory_pressure", memoryPressureRegionBlocked, null],
	]) {
		const r = swapWordWhenArgsSafe(out, word, blocked, veto);
		out = r.cmd;
		if (r.swapped) found = true;
	}
	{
		// The /usr/libexec path form swaps together with the bare word.
		const stripped = stripWidenedRedirects(out);
		const regions = widenedRegions(stripped, "PlistBuddy");
		if (regions.length > 0 && !regions.some((r) => plistRegionBlocked(widenedTokens(r)))) {
			WIDENED_PLIST_PATH_RE.lastIndex = 0;
			const next = out.replace(WIDENED_PLIST_PATH_RE, "true").replace(/\bPlistBuddy\b/g, "true");
			if (next !== out) {
				found = true;
				out = next;
			}
		}
	}
	swap(/\bgit(\s+)rev-list\b/g, "git$1log");
	swap(/\bgit(\s+)for-each-ref\b/g, "git$1log");
	swap(/\bremote\s+get-url((?:\s+[^|\s;&()<>]+)*)/g, "remote -v");
	swap(/\bconfig(\s+)--get-regexp=/g, "config$1--get ");
	swap(/\bconfig(\s+)--get-regexp\b/g, "config$1--get");
	return found ? out : null;
}
function isReadOnlyWidening(cmd) {
	const replaced = replaceWidenedReads(cmd);
	if (replaced === null) return false;
	if (frozenIsReadOnly(replaced)) return true;
	return isCompoundWidening(replaced);
}

// (c) Whole-line new form lines: `npm run typecheck` and `git branch
// --merged ...` are read-only only when the whole command line matches that
// grammar (private design notes), so a
// match is by construction one command the baseline refused and nothing else.
function isNewFormLineWidening(cmd) {
	return isNewFormLine(cmd);
}

// (d) Pre-existing git info/no-pager lines: the whole line is exactly
// `git -P log`, `git --version`, `git -v` or `git --html-path`
// (private design notes, Requirement 10). The base
// gate 20d28c8 already calls these read-only; they were merely missing from
// this catalogue. The helper records behaviour, it does not grant it, so it
// matches the whole unmodified input only: no trim, token normalization,
// wrapper, prefix, suffix, composition or recursion, otherwise a composed
// line such as `X=1 git --version; touch x` would inherit the label and hide
// a real widening from the differential assertion below.
const EXISTING_GIT_INFO_LINES = new Set(["git -P log", "git --version", "git -v", "git --html-path"]);
const EXISTING_GIT_INFO_REASON = "pre-existing git info/no-pager lines (exact line)";

function isExistingGitInfoLine(cmd) {
	return EXISTING_GIT_INFO_LINES.has(cmd);
}

// (e) Pre-existing C-style arithmetic loop line: the whole line is exactly
// `for ((i=0;i<3;i++)); do echo $i; done`
// (private design notes, Requirement 10). The base
// gate 20d28c8 already calls this exact line read-only; the frozen compound
// exception rejects C-style for headers, so it was merely missing from this
// catalogue. The helper records behaviour, it does not grant it, so it matches
// the whole unmodified input only: no trim, token normalization, prefix/suffix
// removal, wrapper, nesting or recursive matching, otherwise a line such as
// `for ((i=0;i<3;i++)); do touch x; done` or `time for ((i=0;i<3;i++)); do
// echo $i; done` would inherit the label and hide a real widening from the
// differential assertion below.
const EXISTING_ARITHMETIC_LOOP_LINE = "for ((i=0;i<3;i++)); do echo $i; done";
const EXISTING_ARITHMETIC_LOOP_REASON = "pre-existing C-style for loop line (exact line)";

function isExistingArithmeticLoopLine(cmd) {
	return cmd === EXISTING_ARITHMETIC_LOOP_LINE;
}

// (f) Exact read-only forms newly accepted by wordIsStatic (single-quoted
// $/backticks, double-quoted backslash escapes), `where` in READONLY_WORDS,
// and single-key `git config [<scope>...] <key>` reads.
const READONLY_FORMS_WIDENING_LINES = new Set([
	"cd C:/Users/alice/.pi/agent/npm/node_modules/@example && ls -la --time-style=full-iso pi-provider-x/package.json | awk '{print $6, $7, $9}'; grep -n '\"version\"' provider-x-core/package.json",
	'cd C:/Users/alice/.pi-bolt/pi-bolt-win32-x64/docs && rg -n "showView|registerShortcut|setEditorComponent|CustomEditor|onTerminalInput|fullscreen|full-screen|height: \\"100%\\"" extensions.md tui.md keybindings.md | head -40',
	'cd C:/Users/alice/xiegent/extensions/xiegent-task && rg -n "setExpanded|toolDefinition|new ToolExecutionComponent|ToolExecutionComponent\\(" session-view.ts | head -10',
	"where pi-bolt 2>&1 | head -2",
	"node --version; where codegraph; where npm",
	"git config core.hooksPath",
	"git config --global user.name",
	'rg -n "a\\$(id)" src',
	// (g) readonly-forms test catalogue lines, approved by the lead 2026-11-16
	"where node # just a comment",
	"git config --local core.filemode",
	"git config --system http.sslVerify",
	"git config --worktree user.email",
	"git config --global --local user.name",
]);
const READONLY_FORMS_WIDENING_REASON = "readonly-forms widening (exact line)";

function isReadOnlyFormsWideningLine(cmd) {
	return READONLY_FORMS_WIDENING_LINES.has(cmd);
}

// (h) `xargs wc` count flags (private design notes,
// R3): the new gate lets a bare `wc` xargs target carry fixed `-[lwcmL]+`
// words. A command is excepted only when deleting the run of those flag
// words right after the first unquoted `wc` word that follows an unquoted
// `xargs` word (at least one flag must be deleted) leaves a command the
// FROZEN gate already calls read-only. Quote characters stay in the raw
// word, so a quoted "wc" or "-l" never matches, and the flag run must be
// separated by spaces/tabs only, so it cannot cross a segment boundary.
function isXargsWcCountFlagsWidening(cmd) {
	const words = [];
	let quote = null;
	let start = -1;
	const isSep = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === ";" || c === "|" || c === "&" || c === "<" || c === ">" || c === "(" || c === ")";
	for (let i = 0; i <= cmd.length; i++) {
		const c = i < cmd.length ? cmd[i] : " ";
		if (quote !== null) {
			if (c === "\\" && quote === '"') i++;
			else if (c === quote) quote = null;
			continue;
		}
		if (c === "'" || c === '"') {
			if (start === -1) start = i;
			quote = c;
			continue;
		}
		if (c === "\\") {
			if (start === -1) start = i;
			i++;
			continue;
		}
		if (isSep(c)) {
			if (start !== -1) {
				words.push({ start, end: i, text: cmd.slice(start, i) });
				start = -1;
			}
			continue;
		}
		if (start === -1) start = i;
	}
	const xi = words.findIndex((w) => w.text === "xargs");
	if (xi === -1) return false;
	let wi = -1;
	for (let i = xi + 1; i < words.length; i++) {
		if (words[i].text === "wc") {
			wi = i;
			break;
		}
	}
	if (wi === -1) return false;
	let prevEnd = words[wi].end;
	let removed = 0;
	for (let i = wi + 1; i < words.length; i++) {
		const w = words[i];
		if (!/^-[lwcmL]+$/.test(w.text)) break;
		if (!/^[ \t]+$/.test(cmd.slice(prevEnd, w.start))) break;
		removed++;
		prevEnd = w.end;
	}
	if (removed === 0) return false;
	return frozenIsReadOnly(cmd.slice(0, words[wi].end) + cmd.slice(prevEnd));
}

// 2026-11-19 ssh/lists widening: replace each newly read-only form with
// `true` (the ssh form only when its remote command C passes the R1
// character rules and the frozen gate already reads C as read-only),
// then require the frozen gate to accept the rewritten line.
function isSshListsWidening(cmd) {
	let changed = false;
	let out = cmd.replace(
		/\bssh(?: -o (?:BatchMode=(?:yes|no)|ConnectTimeout=[1-9][0-9]{0,3})| -p [1-9][0-9]{0,4})* (?:[A-Za-z0-9_][A-Za-z0-9._-]{0,63}@)?[A-Za-z0-9][A-Za-z0-9._-]{0,252} '([^']*)'/g,
		(m, c) => {
			const ok =
				c.length >= 1 &&
				c.length <= 1000 &&
				/^[\x20-\x7E]*$/.test(c) &&
				!/[`$\\(){}<>!#]/.test(c) &&
				!c.replace(/&&/g, "").includes("&") &&
				!c.split(" ").some((p) => p.startsWith("=")) &&
				frozenIsReadOnly(c);
			if (!ok) return m;
			changed = true;
			return "true";
		},
	);
	for (const re of [/\bgit(?: -C [A-Za-z0-9_./-]+)? ls-remote\b/g, /\bgh auth status\b/g, /\bgh label list\b/g, /\btasklist\b/g]) {
		out = out.replace(re, () => {
			changed = true;
			return "true";
		});
	}
	return changed && frozenIsReadOnly(out);
}

function intendedWidening(cmd) {
	if (isNewFormLineWidening(cmd)) return "whole-line new form lines (npm run typecheck, git branch --merged)";
	if (isExistingGitInfoLine(cmd)) return EXISTING_GIT_INFO_REASON;
	if (isExistingArithmeticLoopLine(cmd)) return EXISTING_ARITHMETIC_LOOP_REASON;
	if (isReadOnlyFormsWideningLine(cmd)) return READONLY_FORMS_WIDENING_REASON;
	if (isXargsWcCountFlagsWidening(cmd)) return "xargs wc count flags (2026-11-18 R3)";
	if (isSshListsWidening(cmd)) return "ssh remote read + ls-remote/auth status/label list/tasklist (2026-11-19 R1/R2)";
	if (isProcSubstParserFix(cmd)) return "proc-subst parser fix";
	if (isGitGlobalOptionFix(cmd)) return "git global-option parsing";
	if (isCompoundWidening(cmd)) return "compound commands";
	if (isPiReadOnlyWidening(cmd)) return "pi read-only invocations";
	if (isReadOnlyWidening(cmd)) return "read-only allowlist widening";
	// Both widenings at once (e.g. a read-only pi invocation inside a
	// subshell): neither predicate alone re-checks under the frozen gate,
	// so apply the pi replacement first, then the compound stripping.
	const piReplaced = replaceReadOnlyPi(cmd);
	if (piReplaced !== null && isCompoundWidening(piReplaced)) return "compound commands + pi read-only invocations";
	return null;
}

// --- differential assertion ---------------------------------------------------
test("differential (generated corpus): new gate never allows more than frozen bba9a48", async (t) => {
	const corpus = buildCorpus();
	const fromParallelGate = parallelGateCommands();
	assert.ok(corpus.length >= 3000, `generated corpus must have >= 3000 unique commands, got ${corpus.length}`);
	for (const cmd of fromParallelGate) {
		assert.ok(corpus.includes(cmd), `corpus must include parallel-gate command ${JSON.stringify(cmd)}`);
	}
	t.diagnostic(
		`corpus size: ${corpus.length} commands (including ${fromParallelGate.length} from parallel-gate.test.mjs)`,
	);

	const regressed = [];
	const excepted = [];
	const stricter = [];
	for (const cmd of corpus) {
		const newRo = newIsReadOnly(cmd);
		const frozenRo = frozenIsReadOnly(cmd);
		// isMutatingBash is documented as the complement of isReadOnlyBash;
		// a change that split the two would widen one path unnoticed.
		assert.equal(newIsMutating(cmd), !newRo, `new isMutatingBash must complement isReadOnlyBash: ${cmd}`);
		assert.equal(frozenIsMutating(cmd), !frozenRo, `frozen isMutatingBash must complement: ${cmd}`);
		if (newRo && !frozenRo) {
			const reason = intendedWidening(cmd);
			if (reason) excepted.push({ cmd, reason });
			else regressed.push(cmd);
		}
		if (!newRo && frozenRo) stricter.push(cmd);
	}
	t.diagnostic(`more-permissive count (new read-only, frozen not): ${regressed.length + excepted.length}`);
	t.diagnostic(`  of which excepted as intended widenings: ${excepted.length}`);
	for (const reason of new Set(excepted.map((e) => e.reason))) {
		const ofReason = excepted.filter((e) => e.reason === reason);
		t.diagnostic(`  excepted [${reason}]: ${ofReason.length}`);
		for (const e of ofReason.slice(0, 5)) t.diagnostic(`    e.g. ${JSON.stringify(e.cmd)}`);
	}
	t.diagnostic(`stricter count (frozen read-only, new not): ${stricter.length}`);

	assert.equal(
		regressed.length,
		0,
		`new gate is more permissive than frozen bba9a48 on ${regressed.length} command(s) ` +
			`(new read-only, frozen not, no intended-widening exception):\n` +
			regressed.map((c) => JSON.stringify(c)).join("\n"),
	);
});

// Sanity: the exception predicates must stay narrow — they must not cover
// commands whose bodies or git subcommands mutate.
test("exception predicates do not cover mutating commands", () => {
	for (const cmd of [
		"cat <(ls; rm x)",
		"cat <(rm x; ls)",
		"cat <(ls; echo x > f)",
		"cat <(git -C /repo log; git push)",
		"git --no-pager push",
		"git -C /repo commit -m x",
		"git --git-dir=.git checkout -b x",
		"git -c k=v reset --hard HEAD",
		"git -C /repo config user.name x",
		"git --no-pager branch -D x",
		// The compound / pi widenings must stay narrow too.
		"for f in *; do rm $f; done",
		"(ls > out)",
		"{ ls; } > file",
		"pi install x",
		"pi update",
		"pi --list-models `mktemp`",
		"pi --list-models $(touch y)",
		"pi 123 list",
		"pi list 123",
		// The read-only widening must stay narrow too.
		"dig +short x > f",
		"lsof -nP > f",
		"git rev-list --output=f HEAD",
		"git remote add origin x",
		"git config user.name x",
		"for i in $(seq 1 3); do rm $i; done",
		'while IFS= read -r l; do echo "$l" > f; done < g',
		'PlistBuddy -c "Print :k" f > out',
		// Argument-validated widenings must not cover blocked forms either.
		"ffprobe -o out.json f.mp4",
		"ffprobe -report f.mp4",
		"FFREPORT=file=ffprobe.log ffprobe f.mp4",
		"read -r x[1]",
		"read -r 'a[$(touch p)]'",
		"PlistBuddy -c Save f",
		"PlistBuddy -c 'Print' -c 'Save' f",
		"memory_pressure -l warn",
		"memory_pressure -S",
		"ffprobe 'clip(1).mp4' -o out.json",
		"ffprobe -f lavfi -i 'color,metadata=mode=print:file=/tmp/x'",
		"ffprobe -i 'movie=/etc/hosts'",
		"ffprobe $'\\x2do' out.json f.mp4",
		"ffprobe $'\\x2dreport' f.mp4",
		"ffprobe $'\\055o' x f.mp4",
		"ffprobe $'\\u002do' x f.mp4",
		"read -r $'a\\x5b\\x24\\x28touch\\x20p\\x29\\x5d'",
		"echo x | read -r $'a\\x5b\\x24\\x28touch\\x20p\\x29\\x5d'",
		"lsof -Db/tmp/x",
		"lsof -D u/tmp/x",
		"cat <<$'E\\x4fF'\nhi\nEOF\ntouch /tmp/hd_probe",
		"cat <<$'E\\x4fF'\nhi\nE\\x4fF\ntouch /tmp/hd_probe",
		"cat <<$'EOF'\nhi\nEOF\ntouch /tmp/x",
		'cat <<$"EOF"\nhi\nEOF\ntouch /tmp/x',
	]) {
		assert.equal(intendedWidening(cmd), null, `no exception may cover ${JSON.stringify(cmd)}`);
	}
});

// --- Requirement 10: exact pre-existing git info catalogue -----------------
// private design notes, Requirement 10, scenario
// "existing git exception is exact and cannot cover composed inputs".
//
// 잡는 것: a helper (or catalogue branch) that stops being an exact whole-line
// match. Trimming, token normalization, wrapper or prefix/suffix stripping,
// substitution recursion or quote removal would let a composed line such as
// `X=1 git --version; touch x` take the "pre-existing behaviour" label and
// hide a real widening from the differential assertion above.
// 놓치는 것: they check this one helper and its catalogue reason only. They do
// not re-check the other independent exception predicates, the frozen fixture
// or the corpus assertion (all unchanged by Requirement 10), and they do not
// judge whether a product command should really be read-only.
test("existing git info lines are catalogued only as exact whole lines", () => {
	for (const line of ["git -P log", "git --version", "git -v", "git --html-path"]) {
		assert.equal(isExistingGitInfoLine(line), true, `exact line accepted: ${JSON.stringify(line)}`);
		// The differential assertion treats any non-null reason as intended, so a
		// broader predicate's label would hide which exception covered the line.
		assert.equal(
			intendedWidening(line),
			EXISTING_GIT_INFO_REASON,
			`catalogue reason must come from the exact-line helper: ${JSON.stringify(line)}`,
		);
	}
});

test("existing git info line helper cannot cover composed inputs", () => {
	const prefixes = [(line) => `X=1 ${line}`, (line) => `time ${line}`];
	const suffixes = [
		(line) => `${line}; touch x`,
		(line) => `${line} > out`,
		(line) => `${line} | sh`,
		(line) => `${line} &`,
		(line) => `${line}\n`,
	];
	const nestings = [(line) => `echo $(${line})`, (line) => `(${line})`];
	const rewrites = [
		(line) => ` ${line}`,
		(line) => `${line} `,
		(line) => `  ${line}\t`,
		(line) => line.replace(/^git/, '"git"'),
		(line) => line.replace(/^git/, "'git'"),
	];
	for (const line of ["git -P log", "git --version", "git -v", "git --html-path"]) {
		for (const compose of [...prefixes, ...suffixes, ...nestings, ...rewrites]) {
			const composed = compose(line);
			assert.equal(
				isExistingGitInfoLine(composed),
				false,
				`composed input must not match the exact-line helper: ${JSON.stringify(composed)}`,
			);
		}
	}
	// Option-like git spellings that must not fall into the accepted set.
	for (const cmd of [
		"git -p log",
		"git --version extra",
		"git --exec-path=/tmp log",
		"git --config-env=core.pager=E log",
		"git --no-optional-locks status",
		"git --list-cmds=parseopt",
	]) {
		assert.equal(isExistingGitInfoLine(cmd), false, `option-like input must not match: ${JSON.stringify(cmd)}`);
	}
});

// --- Requirement 10: exact pre-existing C-style arithmetic loop line -------
// private design notes, Requirement 10, scenario
// "the existing arithmetic loop exception is exact".

// 잡는 것: a catalogue reason for this exact line that does not come from the
// exact-line helper, e.g. a trimmed, normalized or recursively extended match.
// 놓치는 것: it does not check the helper's boundary inputs; the two tests below
// do, and neither re-checks the other exception predicates, the frozen fixture
// or the corpus assertion (all unchanged by Requirement 10).
test("existing arithmetic loop line is catalogued only as an exact whole line", () => {
	assert.equal(
		intendedWidening(EXISTING_ARITHMETIC_LOOP_LINE),
		EXISTING_ARITHMETIC_LOOP_REASON,
		"catalogue reason must come from the exact arithmetic loop helper",
	);
	// The differential assertion treats any non-null reason as intended, so the
	// exact-line helper alone must accept this input.
	assert.equal(
		isExistingArithmeticLoopLine(EXISTING_ARITHMETIC_LOOP_LINE),
		true,
		`exact line accepted: ${JSON.stringify(EXISTING_ARITHMETIC_LOOP_LINE)}`,
	);
});

// 잡는 것: composition (prefix, wrapper, suffix, LF/CRLF, nesting, stray
// whitespace) accepted by the exact-line helper, which would let a mutating or
// wrapped line take the "pre-existing behaviour" label.
// 놓치는 것: it only checks this helper; the product judgment for C-style for
// loops is unchanged by Requirement 10 and is not verified here.
test("existing arithmetic loop line helper cannot cover composed inputs", () => {
	const line = EXISTING_ARITHMETIC_LOOP_LINE;
	const compose = [
		(l) => `X=1 ${l}`,
		(l) => `time ${l}`,
		(l) => `${l}; touch x`,
		(l) => `${l} > out`,
		(l) => `${l} | sh`,
		(l) => `${l} &`,
		(l) => `${l}\n`,
		(l) => `${l}\r\n`,
		(l) => `echo $(${l})`,
		(l) => `(${l})`,
		(l) => ` ${l}`,
		(l) => `${l} `,
		(l) => `  ${l}\t`,
	];
	for (const fn of compose) {
		const composed = fn(line);
		assert.equal(
			isExistingArithmeticLoopLine(composed),
			false,
			`composed input must not match the exact-line helper: ${JSON.stringify(composed)}`,
		);
	}
});

// 잡는 것: a helper that loosened its match to the loop shape, so a mutating
// body, a shell-variable target, an indexed target, a different step or a
// different bound would be catalogued as pre-existing behaviour.
// 놓치는 것: it does not assert what the product gate judges for these lines
// (no existing independent predicate or baseline assertion is modified).
test("existing arithmetic loop line helper cannot cover changed bodies, targets, steps or bounds", () => {
	for (const cmd of [
		"for ((i=0;i<3;i++)); do touch x; done",
		"for ((PATH=0;PATH<3;PATH++)); do echo $i; done",
		"for ((i[0]=0;i[0]<3;i[0]++)); do echo $i; done",
		"for ((i=0;i<3;i+=2)); do echo $i; done",
		"for ((i=0;i<4;i++)); do echo $i; done",
	]) {
		assert.equal(
			isExistingArithmeticLoopLine(cmd),
			false,
			`changed loop must not match the exact-line helper: ${JSON.stringify(cmd)}`,
		);
	}
});

// Requirement 4 / Scenario "predicate is narrow": the whole-line new form
// predicate must match none of the commands of a "stay blocked" Scenario of
// Requirements 1 and 2 (the strings are copied from
// private design notes).
test("the new form line predicate is narrow", () => {
	for (const cmd of [
		// Requirement 1, "other scripts, spellings and options stay blocked (C8)".
		"npm run build",
		"npm run lint",
		"npm run-script typecheck",
		"npm run",
		"npm run typecheck2",
		"npm exec tsc",
		"npm run 'typecheck'",
		"npm run typecheck -- --watch",
		"npm run typecheck --workspace=a",
		"npm --prefix /tmp run typecheck",
		"npm -w a run typecheck",
		// Requirement 1, "prefixes, predecessors and nesting stay blocked (C1, C2, C3)".
		"npm_config_script_shell=/tmp/x npm run typecheck",
		"env X=1 npm run typecheck",
		"time npm run typecheck",
		"! npm run typecheck",
		"cd /c/Users/alice/xiegent && npm run typecheck",
		"export npm_config_script_shell=/tmp/x; npm run typecheck",
		"printf -v PATH /tmp/evil; npm run typecheck",
		"X=$((PATH=0)) cd /tmp/evil; npm run typecheck",
		"(npm run typecheck)",
		"{ npm run typecheck; }",
		"for PATH in /tmp/evil; do npm run typecheck; done",
		// Requirement 1, "expansions, redirections, pipes, separators and comments stay blocked (C4-C7, C10)".
		"npm run $S",
		"npm run type{check,x}",
		'npm run "typecheck"',
		"npm run typecheck > out.txt",
		"npm run typecheck 2>err.txt",
		"npm run typecheck &> out",
		"npm run typecheck < f",
		"npm run typecheck <<< x",
		"npm run typecheck 2>&1 | tail -20",
		"npm run typecheck; echo EXIT=$?",
		"npm run typecheck & echo x",
		"npm run typecheck && git status",
		"npm run typecheck # note",
		"npm run typecheck\n",
		"npm run typecheck\r",
		"npm run typecheck \\\n> out",
		// Requirement 1, "re-entry stays blocked (C9)".
		"echo $(npm run typecheck)",
		"echo `npm run typecheck`",
		"cat <(npm run typecheck)",
		"echo x | xargs npm run typecheck",
		// Requirement 2, "write flags, extra words and dash values stay blocked (C8)".
		"git branch --merged main -D x",
		"git branch -d --merged main",
		"git branch --merged main --delete x",
		"git branch -m a b --merged",
		"git branch --merged main -f x",
		"git branch --merged main -u origin/x",
		"git branch --merged main --set-upstream-to=origin/x",
		"git branch --merged main newbranch",
		"git branch --merged -D x",
		"git branch --merged main --contains HEAD",
		"git branch --merged 'main'",
		// Requirement 2, "prefixes, global options, predecessors and nesting stay blocked (C1, C2, C3, C8)".
		"GIT_TRACE=/tmp/t git branch --merged HEAD",
		"env GIT_TRACE=/tmp/t git branch --merged HEAD",
		"time git branch --merged",
		"git -C /c/repo branch --merged main",
		"git -c core.pager=x branch --merged",
		"git --git-dir=/x branch --merged",
		"cd /c/Users/alice/xiegent && git branch --merged main --list 'config/*'",
		"export GIT_TRACE=/tmp/t; git branch --merged HEAD",
		"printf -v PATH /tmp/evil; git branch --merged HEAD",
		"(git branch --merged main)",
		// Requirement 2, "expansions, quoting, redirections, pipes, separators and comments stay blocked (C4-C7, C10)".
		"git branch --merged $X",
		"git branch --merged ${X}",
		'git branch --merged "$X"',
		"git branch --merged=$X",
		"git branch --no-merged {main,x}",
		"git branch --merged ma*",
		"git branch --merged ~/x",
		"git branch --merged main --list config/*",
		'git branch --merged main --list "x*"',
		"git branch --merged main --list 'x;y'",
		"git branch --merged main > out",
		"git branch --merged main | head -5",
		"git branch --merged main | xargs git branch -d",
		"git branch --merged main & echo x",
		"git branch --merged main; git status",
		"git branch --merged main # x",
		"git branch --merged main\n",
		// Requirement 2, "dash-leading values and -l stay blocked (C11)".
		"git branch --list '--format' --merged",
		"git branch -l '--format' --merged -l 'review-probe'",
		"git branch --merged main -l 'x'",
		"git branch --merged main --list '-x'",
		"git branch --merged main --list '.x'",
		"git branch --merged=-D",
		// Requirement 2, "re-entry stays blocked (C9)".
		"echo $(git branch --merged HEAD)",
		"export GIT_TRACE=/tmp/t; echo $(git branch --merged HEAD)",
		"echo main | xargs git branch --merged",
		"cat <(git branch --merged)",
	]) {
		assert.equal(isNewFormLine(cmd), false, `the new form line predicate must not match ${JSON.stringify(cmd)}`);
		assert.equal(newIsReadOnly(cmd), false, `still blocked: ${JSON.stringify(cmd)}`);
	}
});

test("differential corpus includes readonly-forms catalogue and counter-inputs stay blocked", () => {
	const corpus = buildCorpus();
	const fromReadOnlyForms = parallelGateCommands("parallel-gate-readonly-forms.test.mjs", [
		"MUST_BE_TRUE",
		"MUST_BE_FALSE",
	]);
	for (const cmd of fromReadOnlyForms) {
		assert.ok(corpus.includes(cmd), `corpus must include readonly-forms command ${JSON.stringify(cmd)}`);
	}
	const roFormsText = fs.readFileSync(path.join(ROOT, "tests", "parallel-gate-readonly-forms.test.mjs"), "utf8");
	const mustBeFalse = readNamedArray(roFormsText, "MUST_BE_FALSE", "parallel-gate-readonly-forms.test.mjs");
	for (const cmd of mustBeFalse) {
		assert.equal(newIsReadOnly(cmd), false, `MUST_BE_FALSE must stay blocked: ${JSON.stringify(cmd)}`);
	}
	const multilineHeredocComment = ["ls # <<EOF", "touch x", "EOF"].join("\n");
	for (const counter of [
		'git config core.hooksPath ""',
		'awk \'BEGIN {x=/"/; system("touch s"); print $0}\'',
		'awk \'BEGIN {x=/"/; system("touch pr154_s"); print $0}\'',
		multilineHeredocComment,
	]) {
		assert.ok(corpus.includes(counter), `corpus must include counter-input ${JSON.stringify(counter)}`);
		assert.equal(newIsReadOnly(counter), false, `counter-input must stay blocked: ${JSON.stringify(counter)}`);
	}
});
