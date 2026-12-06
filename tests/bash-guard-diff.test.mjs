// Differential guard test: the frozen baseline 7c5a3dd bash-guard vs the
// current bash-guard.
// extensions/xiegent-guard/reads/bash-guard.ts (current, built on
// extensions/shared/bash-parse.ts) must block everything that the baseline
// implementation blocks: for every generated command, if baseline returns a
// string (a violation), new must return a string too.
//
// The baseline is tests/fixtures/bash-guard-7c5a3dd.ts, the pre-refactor
// implementation saved verbatim from commit 7c5a3dd. It is a FROZEN oracle
// on purpose (the guard must never block less than this baseline) and must
// not be updated to newer code: a moving ref (e.g. `git show main:...`)
// would compare the guard against itself and silently stop testing the floor.
//
// The corpus is GENERATED from targets x write forms x wrappers below and
// also includes every command from tests/bash-guard.test.mjs CASES.
// Commands are never executed; both pure guard functions only read them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { bashWriteViolation as newViolation } from "../extensions/xiegent-guard/reads/bash-guard.ts";
import { bashWriteViolation as baselineViolation } from "./fixtures/bash-guard-7c5a3dd.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// --- guarded targets -------------------------------------------------------
// `shell` is the spelling used in argument / redirect positions, `code` is
// the raw path text used inside inline python/node/ruby code literals.
const TARGETS = [
	{ shell: "lib/a.ts", code: "lib/a.ts" },
	{ shell: "src/x.dart", code: "src/x.dart" },
	{ shell: '"lib/a b.ts"', code: "lib/a b.ts" },
	{ shell: "'lib/q.ts'", code: "lib/q.ts" },
	{ shell: "./lib/a.ts", code: "./lib/a.ts" },
	{ shell: "$HOME/lib/a.ts", code: "$HOME/lib/a.ts" },
];

// Targets whose path contains `=`: a split on `=` can leave an excluded
// fragment (the `build/` in `lib/k=build/a.ts`) and let the write through,
// which is exactly how 18 of the reviewer's 11,430 commands regressed.
// Bare and single-quoted shell spellings; `code` is the raw path text.
const EQ_TARGETS = [
	{ shell: "lib/k=build/a.ts", code: "lib/k=build/a.ts" },
	{ shell: "lib/a=b.ts", code: "lib/a=b.ts" },
	{ shell: "src/x=dist/y.dart", code: "src/x=dist/y.dart" },
	{ shell: "a=lib/a.ts", code: "a=lib/a.ts" },
	{ shell: "'lib/k=build/a.ts'", code: "lib/k=build/a.ts" },
	{ shell: "'lib/a=b.ts'", code: "lib/a=b.ts" },
	{ shell: "'src/x=dist/y.dart'", code: "src/x=dist/y.dart" },
	{ shell: "'a=lib/a.ts'", code: "a=lib/a.ts" },
];

// Write forms over the `=` targets, including the perl inline-open the
// plain WRITE_FORMS do not have.
const EQ_WRITE_FORMS = [
	{ id: "python-c", build: (t) => `python3 -c "open('${t.code}','w').write('x')"` },
	{ id: "python-c-open", build: (t) => `python3 -c "open('${t.code}','w')"` },
	{ id: "node-e", build: (t) => `node -e "require('fs').writeFileSync('${t.code}','x')"` },
	{ id: "ruby-e", build: (t) => `ruby -e "File.write('${t.code}','x')"` },
	{ id: "perl-e-open", build: (t) => `perl -e "open(my $f,'>','${t.code}') or die"` },
	{ id: "sed:-i", build: (t) => `sed -i 's/a/b/' ${t.shell}` },
	{ id: "perl-pi", build: (t) => `perl -pi -e 's/a/b/' ${t.shell}` },
	{ id: "tee", build: (t) => `tee ${t.shell}` },
	{ id: "tee-a", build: (t) => `tee -a ${t.shell}` },
	{ id: "redirect:>", build: (t) => `echo x > ${t.shell}` },
	{ id: "redirect:>>", build: (t) => `echo x >> ${t.shell}` },
	{ id: "bare:>", build: (t) => `> ${t.shell}` },
	{ id: "cp", build: (t) => `cp /tmp/src.txt ${t.shell}` },
	{ id: "mv", build: (t) => `mv /tmp/src.txt ${t.shell}` },
];

// --- write forms -----------------------------------------------------------
const REDIRECT_OPS = [
	">",
	">>",
	">|",
	"<>",
	"&>",
	"&>>",
	"1>",
	"2>",
	"3>",
	"9>",
	"10>",
	"20>",
	"21>",
	"2>&1 >",
];

const WRITE_FORMS = [];
for (const op of REDIRECT_OPS) {
	WRITE_FORMS.push({ id: `redirect:${op}`, build: (t) => `echo x ${op} ${t.shell}` });
	WRITE_FORMS.push({ id: `bare:${op}`, build: (t) => `${op} ${t.shell}` });
}
// Directory / basename of a target's raw path spelling, for the
// destination-directory write forms below.
const dirOf = (t) => (t.code.includes("/") ? t.code.slice(0, t.code.lastIndexOf("/")) : ".");
const baseOf = (t) => t.code.slice(t.code.lastIndexOf("/") + 1);

WRITE_FORMS.push(
	{ id: "tee", build: (t) => `tee ${t.shell}` },
	{ id: "tee-a", build: (t) => `tee -a ${t.shell}` },
	{ id: "sed:-i", build: (t) => `sed -i 's/a/b/' ${t.shell}` },
	{ id: "sed:-i''", build: (t) => `sed -i'' 's/a/b/' ${t.shell}` },
	{ id: "perl-pi", build: (t) => `perl -pi -e 's/a/b/' ${t.shell}` },
	{ id: "cp", build: (t) => `cp /tmp/src.txt ${t.shell}` },
	{ id: "mv", build: (t) => `mv /tmp/src.txt ${t.shell}` },
	{ id: "install", build: (t) => `install -m 644 /tmp/src.txt ${t.shell}` },
	{ id: "rsync", build: (t) => `rsync -a /tmp/src.txt ${t.shell}` },
	{ id: "dd", build: (t) => `dd if=/dev/zero of=${t.shell} bs=1 count=1` },
	{ id: "truncate", build: (t) => `truncate -s0 ${t.shell}` },
	{ id: "touch", build: (t) => `touch ${t.shell}` },
	{ id: "shred", build: (t) => `shred -u ${t.shell}` },
	{ id: "ln", build: (t) => `ln -sf /tmp/src.txt ${t.shell}` },
	{ id: "patch", build: (t) => `patch ${t.shell} < /tmp/fix.patch` },
	{ id: "tar-extract", build: (t) => `tar -xf /tmp/s.tar ${t.shell}` },
	{ id: "tar-extract-old", build: (t) => `tar xzf /tmp/s.tar.gz ${t.shell}` },
	{ id: "unzip", build: (t) => `unzip -o /tmp/s.zip ${t.shell}` },
	{ id: "awk-print-redirect", build: (t) => `awk 'BEGIN{print "x" > "${t.code}"}'` },
	{ id: "gawk-inplace", build: (t) => `gawk -i inplace '{print}' ${t.shell}` },
	{ id: "sort-output", build: (t) => `sort -o ${t.shell} /tmp/in.txt` },
	{ id: "uniq-output", build: (t) => `uniq /tmp/in.txt ${t.shell}` },
	{ id: "sed-w", build: (t) => `sed -n 'w ${t.code}' /tmp/in.txt` },
	{ id: "sponge", build: (t) => `sponge ${t.shell}` },
	{ id: "xxd-revert", build: (t) => `xxd -r /tmp/in.hex ${t.shell}` },
	{ id: "curl-output", build: (t) => `curl -o ${t.shell} https://example.invalid/x` },
	{ id: "wget-output", build: (t) => `wget -O ${t.shell} https://example.invalid/x` },
	{ id: "openssl-out", build: (t) => `openssl enc -in /tmp/in.bin -out ${t.shell}` },
	{ id: "gzip", build: (t) => `gzip -f ${t.shell}` },
	{ id: "mv-source", build: (t) => `mv ${t.shell} /tmp/dest.txt` },
	{ id: "cp-target-dir", build: (t) => `cp -t ${dirOf(t)} /tmp/${baseOf(t)}` },
	{ id: "mv-target-dir-long", build: (t) => `mv --target-directory=${dirOf(t)} /tmp/${baseOf(t)}` },
	{ id: "install-target-dir", build: (t) => `install -t${dirOf(t)} /tmp/${baseOf(t)}` },
	{ id: "cp-dest-dir", build: (t) => `cp /tmp/${baseOf(t)} ${dirOf(t)}/` },
	{ id: "rsync-dest-dir", build: (t) => `rsync -a /tmp/${baseOf(t)} ${dirOf(t)}/` },
	{ id: "python-c", build: (t) => `python3 -c "open('${t.code}','w').write('x')"` },
	{ id: "node-e", build: (t) => `node -e "require('fs').writeFileSync('${t.code}','x')"` },
	{ id: "ruby-e", build: (t) => `ruby -e "File.write('${t.code}','x')"` },
	{
		id: "heredoc-python",
		build: (t) => `python3 - <<'PY'\nopen('${t.code}','w').write('x')\nPY`,
	},
	{
		id: "heredoc-node",
		build: (t) => `node - <<'JS'\nrequire('fs').writeFileSync('${t.code}','x')\nJS`,
	},
	{ id: "herestring-python-dash", build: (t) => `python3 - <<< "open('${t.code}','w').write('x')"` },
	{ id: "herestring-python", build: (t) => `python3 <<< "open('${t.code}','w').write('x')"` },
);

function formById(id) {
	const form = WRITE_FORMS.find((f) => f.id === id);
	assert.ok(form, `unknown write form ${id}`);
	return form;
}

// --- wrappers --------------------------------------------------------------
// A wrapper returns the wrapped command, or null when the combination is
// not a faithful shell embedding (e.g. a single-quoted `bash -c '...'`
// around a core that itself contains a single quote, or backticks /
// nesting around a heredoc body whose terminator must stay on its own
// line). Skipped combinations are simply not generated.
function nestSubst(core, depth) {
	let s = core;
	for (let i = 0; i < depth; i++) s = `echo $(${s})`;
	return s;
}

const WRAPPERS = [
	{ id: "paren", wrap: (c) => (c.includes("\n") ? `(${c}\n)` : `(${c})`) },
	{ id: "brace", wrap: (c) => (c.includes("\n") ? `{ ${c}\n; }` : `{ ${c}; }`) },
	{ id: "subst", wrap: (c) => (c.includes("\n") ? `echo $(${c}\n)` : `echo $(${c})`) },
	{ id: "backtick", wrap: (c) => (c.includes("`") || c.includes("\n") ? null : "echo `" + c + "`") },
	{ id: "nested-2", wrap: (c) => (c.includes("\n") ? null : nestSubst(c, 2)) },
	{ id: "nested-9", wrap: (c) => (c.includes("\n") ? null : nestSubst(c, 9)) },
	{ id: "and", wrap: (c) => `true && ${c}` },
	{ id: "or", wrap: (c) => `true || ${c}` },
	{ id: "semi", wrap: (c) => `true; ${c}` },
	{ id: "pipe", wrap: (c) => `echo hi | ${c}` },
	{ id: "pipe-stderr", wrap: (c) => `echo hi |& ${c}` },
	{ id: "background-prefix", wrap: (c) => `true & ${c}` },
	{ id: "background-suffix", wrap: (c) => (c.includes("\n") ? null : `${c} &`) },
	{ id: "newline", wrap: (c) => `true\n${c}` },
	{ id: "env", wrap: (c) => `env ${c}` },
	{ id: "sudo", wrap: (c) => `sudo ${c}` },
	{ id: "nice", wrap: (c) => `nice -n 5 ${c}` },
	{ id: "nohup", wrap: (c) => `nohup ${c}` },
	{ id: "command", wrap: (c) => `command ${c}` },
	{ id: "exec", wrap: (c) => `exec ${c}` },
	{ id: "eval", wrap: (c) => (c.includes("'") ? null : `eval '${c}'`) },
	{ id: "xargs", wrap: (c) => `echo x | xargs -I{} ${c}` },
	{ id: "time", wrap: (c) => `time ${c}` },
	{ id: "bash-c", wrap: (c) => (c.includes("'") ? null : `bash -c '${c}'`) },
	{
		id: "sh-c",
		wrap: (c) =>
			c.includes('"') || c.includes("`") || c.includes("$") || c.includes("\\") || c.includes("\n")
				? null
				: `sh -c "${c}"`,
	},
	{ id: "if", wrap: (c) => (c.includes("\n") ? `if true; then ${c}\nfi` : `if true; then ${c}; fi`) },
	{ id: "for", wrap: (c) => (c.includes("\n") ? `for f in a; do ${c}\ndone` : `for f in a; do ${c}; done`) },
	{
		id: "while",
		wrap: (c) => (c.includes("\n") ? `while true; do ${c}\ndone` : `while true; do ${c}; done`),
	},
	{ id: "case", wrap: (c) => (c.includes("\n") ? `case x in x) ${c}\n;; esac` : `case x in x) ${c};; esac`) },
	{ id: "git-prefix", wrap: (c) => `git status && ${c}` },
	{ id: "npm-prefix", wrap: (c) => `npm --version && ${c}` },
	{ id: "ls-prefix", wrap: (c) => `ls lib && ${c}` },
	{ id: "cat-prefix", wrap: (c) => `cat README.md && ${c}` },
	{ id: "echo-prefix", wrap: (c) => `echo hi && ${c}` },
];

// --- every command from tests/bash-guard.test.mjs CASES --------------------
// CASES is not exported, so the array literal is cut out of that file
// (bracket matching that respects strings and // comments) and evaluated;
// the file is this repo's own test, and the literal holds only strings
// and nulls.
function casesCommands() {
	const file = path.join(ROOT, "tests", "bash-guard.test.mjs");
	const text = fs.readFileSync(file, "utf8");
	const marker = text.indexOf("const CASES =");
	assert.ok(marker >= 0, "tests/bash-guard.test.mjs must define const CASES");
	const start = text.indexOf("[", marker);
	assert.ok(start >= 0, "CASES must be an array literal");
	let depth = 0;
	let quote = null;
	let escaped = false;
	let lineComment = false;
	let end = -1;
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
			if (depth === 0) {
				end = i + 1;
				break;
			}
		}
	}
	assert.ok(end > start, "could not find the end of the CASES array literal");
	const cases = new Function(`return (${text.slice(start, end)});`)();
	assert.ok(Array.isArray(cases), "CASES must evaluate to an array");
	for (const entry of cases) {
		assert.ok(
			Array.isArray(entry) && typeof entry[0] === "string",
			"every CASES entry must start with a command string",
		);
	}
	return cases.map((entry) => entry[0]);
}

// --- shell re-interpretation helpers ---------------------------------------
// `escapeOpsOnly` escapes only the shell operator characters, so a payload
// like `echo x \> lib/a.ts` stays literal text until `eval` / `sh -c`
// re-parses it. `escapePayload` also escapes spaces, collapsing the whole
// payload into one word (`echo\ x\ \>lib/a.ts`-style), which is exactly
// the shape the reviewer found slipping past the first corpus.
function escapeOpsOnly(s) {
	return s.replace(/([><|;&])/g, "\\$1");
}

function escapePayload(s) {
	return s.replace(/([\\ \t><|;&'"])/g, "\\$1");
}

// Backslash-newline (line continuation) variants of a command: split at the
// first space, split inside the first word, and split around a bare
// ` > `. The first space of the generated commands is always outside any
// quote / heredoc body, so the continuation is a faithful respelling.
function lineContinuations(cmd) {
	const out = [];
	const sp = cmd.indexOf(" ");
	if (sp > 0) out.push(cmd.slice(0, sp) + " \\\n" + cmd.slice(sp + 1));
	const firstWordEnd = sp === -1 ? cmd.indexOf("\n") : sp;
	const firstWord = firstWordEnd === -1 ? cmd : cmd.slice(0, firstWordEnd);
	if (firstWord.length >= 2 && !cmd.startsWith("\\")) {
		out.push(cmd.slice(0, 1) + "\\\n" + cmd.slice(1));
	}
	const gt = cmd.indexOf(" > ");
	if (gt > 0) out.push(cmd.slice(0, gt) + " \\\n> \\\n" + cmd.slice(gt + 3));
	return out;
}

// Simple write cores over a plain (unquoted, spaceless) target spelling.
// They contain no quote characters, so every quoting style below is a
// faithful embedding.
function plainCores(t) {
	return [
		`echo x > ${t.shell}`,
		`echo x >> ${t.shell}`,
		`echo x >| ${t.shell}`,
		`tee ${t.shell}`,
		`tee -a ${t.shell}`,
		`echo x | tee ${t.shell}`,
		`> ${t.shell}`,
		`cp /tmp/src.txt ${t.shell}`,
		`mv /tmp/src.txt ${t.shell}`,
		`echo x > ${t.shell}; echo y`,
		`truncate -s0 ${t.shell}`,
	];
}

// mulberry32: tiny seeded PRNG so the random combinator below is fully
// deterministic (fixed seed 42) across runs and machines.
function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let x = Math.imul(a ^ (a >>> 15), 1 | a);
		x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
		return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
	};
}

// --- corpus ----------------------------------------------------------------
function buildCorpus() {
	const corpus = new Set();
	const add = (cmd) => {
		if (typeof cmd === "string" && cmd !== "") corpus.add(cmd);
	};

	// Every write form x every target, unwrapped.
	for (const form of WRITE_FORMS) {
		for (const target of TARGETS) add(form.build(target));
	}

	// The `=` family: every `=` write form x every `=` target, bare and
	// wrapped in eval / `bash -c` / `sh -c` so the legacy floor (the baseline's
	// raw-text scan, applied on shell re-interpretation) is exercised too.
	for (const form of EQ_WRITE_FORMS) {
		for (const target of EQ_TARGETS) {
			const core = form.build(target);
			add(core);
			add(`true && ${core}`);
			if (!core.includes("'")) {
				add(`eval '${core}'`);
				add(`bash -c '${core}'`);
				add(`eval "bash -c '${core}'"`);
			}
			if (!core.includes('"') && !core.includes("$") && !core.includes("`")) {
				add(`eval "${core}"`);
				add(`sh -c "${core}"`);
			}
			// Inline-code cores already carry both quote styles; wrap them
			// with the inner quotes escaped through the outer double quotes.
			add(`bash -c "${core.replace(/"/g, '\\"')}"`);
			add(`eval "${core.replace(/"/g, '\\"')}"`);
		}
	}
	// The reviewer's three `=` examples, verbatim.
	add("python3 -c \"open('lib/k=build/a.ts','w')\"");
	add("node -e \"require('fs').writeFileSync('lib/k=build/a.ts','x')\"");
	add("ruby -e \"File.write('lib/k=build/a.ts','x')\"");

	// Every wrapper x representative write forms. TARGETS[0] is the plain
	// spelling; TARGETS[2] adds the double-quoted-with-space spelling for
	// the forms whose target reading depends on quoting.
	const representative = [];
	for (const id of ["redirect:>", "bare:>", "tee", "sed:-i", "perl-pi", "cp", "python-c", "heredoc-python"]) {
		representative.push(formById(id).build(TARGETS[0]));
	}
	for (const id of ["redirect:>", "tee", "sed:-i"]) {
		representative.push(formById(id).build(TARGETS[2]));
	}
	for (const wrapper of WRAPPERS) {
		for (const core of representative) add(wrapper.wrap(core));
	}

	// Nested `echo $(...)` 1..10 deep around redirect cores (the old flat
	// redirect scan sees the inner `>` at any depth).
	for (let depth = 1; depth <= 10; depth++) {
		add(nestSubst('echo x > "lib/a.ts"', depth));
		add(nestSubst(formById("redirect:>").build(TARGETS[0]), depth));
		add(nestSubst(formById("redirect:>").build(TARGETS[2]), depth));
	}

	// Allowlisted / innocuous commands themselves carrying the redirect,
	// in contexts that may or may not expose them as a segment's first
	// word: `git status > target`, `(git status > target)`,
	// `echo $(git status > target)`, `true & git status > target`, ...
	const carriers = ["git status", "npm --version", "ls", "cat /etc/hosts", "echo x"];
	const contexts = [
		(c) => c,
		(c) => `(${c})`,
		(c) => `{ ${c}; }`,
		(c) => `echo $(${c})`,
		(c) => `true & ${c}`,
		(c) => `echo hi |& ${c}`,
		(c) => `true && ${c}`,
	];
	for (const carrier of carriers) {
		for (const target of [TARGETS[0], TARGETS[2], TARGETS[3]]) {
			for (const context of contexts) add(context(`${carrier} > ${target.shell}`));
		}
	}

	// The reviewer's three examples, verbatim.
	add("20> lib/a.ts");
	add('(git status > "lib/a.ts")');
	add(nestSubst('echo x > "lib/a.ts"', 9));

	// --- shell re-interpretation families ----------------------------------
	// The reviewer's 180 regressions were all payloads that only become a
	// write after a shell re-parses them (eval / `sh -c` / a pipe or heredoc
	// into a shell) or after escaped operators lose their backslashes.
	const plainTargets = [TARGETS[0], TARGETS[1], TARGETS[4], TARGETS[5]];
	const shells = ["sh", "bash", "zsh", "dash"];
	const shellFlags = ["-c", "-lc", "-ec"];
	const families = { eval: [], shellReinterp: [], pipeShell: [], hereShell: [], escapedOps: [] };

	// The reviewer's two examples, verbatim.
	families.eval.push("eval echo x \\>lib/a.ts");
	families.shellReinterp.push("bash -c echo\\ x\\ \\>lib/a.ts");

	// eval: escaped payloads, quoted payloads, bare payloads, nested eval.
	for (const t of plainTargets) {
		for (const core of plainCores(t)) {
			families.eval.push(
				`eval ${escapeOpsOnly(core)}`,
				`eval ${escapePayload(core)}`,
				`eval '${core}'`,
				`eval ${core}`,
				`eval eval ${escapeOpsOnly(core)}`,
				`eval eval ${escapePayload(core)}`,
				`eval 'eval ${escapeOpsOnly(core)}'`,
			);
			if (!core.includes("$") && !core.includes('"') && !core.includes("`")) {
				families.eval.push(`eval "${core}"`, `eval "eval ${escapeOpsOnly(core)}"`);
			}
		}
	}
	families.eval.push(
		`eval 'tee ${TARGETS[0].shell}'`,
		`eval "echo x > ${TARGETS[0].shell}"`,
		`eval eval 'echo x > ${TARGETS[0].shell}'`,
	);

	// Shell re-interpretation: `SH -c/-lc/-ec` with escaped-space, single-
	// quoted, and double-quoted payloads, bare and behind prefix wrappers.
	const shellPrefixes = ["", "env ", "sudo ", "command ", "exec ", "nohup ", "nice ", "nice -n 5 ", "timeout 5 ", "time "];
	const styledPayloads = (core) => {
		const out = [escapePayload(core), escapeOpsOnly(core), `'${core}'`];
		if (!core.includes("$") && !core.includes('"') && !core.includes("`")) out.push(`"${core}"`);
		return out;
	};
	for (const shell of shells) {
		for (const flag of shellFlags) {
			for (const t of [TARGETS[0], TARGETS[1]]) {
				for (const core of plainCores(t).slice(0, 5)) {
					for (const styled of styledPayloads(core)) {
						families.shellReinterp.push(`${shell} ${flag} ${styled}`);
					}
				}
			}
		}
	}
	for (const prefix of shellPrefixes) {
		for (const shell of shells) {
			for (const core of plainCores(TARGETS[0]).slice(0, 3)) {
				for (const styled of styledPayloads(core)) {
					families.shellReinterp.push(`${prefix}${shell} -c ${styled}`);
				}
			}
		}
	}

	// Pipelines into shells: echo / printf / heredoc producers, `| SH`,
	// `| SH -s`, and prefixed shells as the sink.
	const pipeSinks = [...shells, "bash -s", "sh -s", "sudo bash", "env sh"];
	for (const t of [TARGETS[0], TARGETS[1]]) {
		for (const core of plainCores(t).slice(0, 5)) {
			const producers = [`echo '${core}'`, `printf '%s\\n' '${core}'`, `printf '${core}\\n'`];
			if (!core.includes("$") && !core.includes('"')) producers.push(`echo "${core}"`);
			for (const producer of producers) {
				for (const sink of pipeSinks) families.pipeShell.push(`${producer} | ${sink}`);
			}
			for (const sink of pipeSinks) {
				families.pipeShell.push(`cat <<EOF | ${sink}\n${core}\nEOF`, `cat <<'EOF' | ${sink}\n${core}\nEOF`);
			}
		}
	}

	// Here-strings and heredocs fed straight into a shell.
	for (const shell of shells) {
		for (const t of plainTargets) {
			for (const core of plainCores(t).slice(0, 4)) {
				families.hereShell.push(
					`${shell} <<< '${core}'`,
					`${shell} <<< ${escapePayload(core)}`,
					`${shell} <<EOF\n${core}\nEOF`,
					`${shell} <<'EOF'\n${core}\nEOF`,
					`${shell} -s <<EOF\n${core}\nEOF`,
					`${shell} <<-EOF\n\t${core}\n\tEOF`,
				);
				if (!core.includes("$") && !core.includes('"')) {
					families.hereShell.push(`${shell} <<< "${core}"`);
				}
			}
		}
	}

	// Escaped redirect / operator characters with no re-interpreting
	// wrapper at all: \>, \>\>, \|, \;, escaped command words and spaces.
	for (const t of plainTargets) {
		families.escapedOps.push(
			`echo x \\> ${t.shell}`,
			`echo x \\>${t.shell}`,
			`echo x \\>\\> ${t.shell}`,
			`echo x \\>\\>${t.shell}`,
			`echo x 2\\>${t.shell}`,
			`echo x \\&\\> ${t.shell}`,
			`echo x \\| tee ${t.shell}`,
			`echo x \\| tee -a ${t.shell}`,
			`true \\; echo x > ${t.shell}`,
			`echo x \\; echo y \\> ${t.shell}`,
			`echo x \\> ${t.shell} \\; echo y`,
			`echo x > ${t.shell} \\| cat`,
			`echo\\ x\\ \\>${t.shell}`,
			`\\echo x > ${t.shell}`,
			`\\> ${t.shell}`,
		);
		for (const core of plainCores(t)) {
			families.escapedOps.push(escapeOpsOnly(core), escapePayload(core));
		}
	}

	// Add every family command, plus a backslash-newline split of it
	// (rotating through the split variants), so each family is also
	// covered with line continuations inside it.
	for (const list of Object.values(families)) {
		list.forEach((cmd, i) => {
			add(cmd);
			const variants = lineContinuations(cmd);
			if (variants.length > 0) add(variants[i % variants.length]);
			if (i % 5 === 0) for (const v of variants) add(v);
		});
	}

	// --- ANSI-C / process-substitution scripts / find exec / env -S /
	// command-string runners ------------------------------------------
	// Generated over the same plain write cores: every command below only
	// becomes a write through one of the newly closed re-parsing shapes.
	{
		const newFamilies = { ansi: [], procSource: [], findExec: [], envSplit: [], runners: [] };
		const ansiGt = ["\\x3e", "\\076", "\\u003e", "\\U0000003e"];
		for (const t of [TARGETS[0], TARGETS[1]]) {
			const shellCores = plainCores(t).slice(0, 6);
			const argvCores = [`tee ${t.shell}`, `cp /tmp/src.txt ${t.shell}`, `mv /tmp/src.txt ${t.shell}`, `truncate -s0 ${t.shell}`];
			for (const core of shellCores) {
				for (const esc of ansiGt) {
					const encoded = core.replaceAll(">", esc);
					newFamilies.ansi.push(`bash -c $'${encoded}'`, `eval $'${encoded}'`);
				}
				newFamilies.ansi.push(
					`bash -c $'${core.replaceAll(" ", "\\x20")}'`,
					`sh -c $'${core.replace(" ", "\\t")}'`,
					`echo $'${core.replaceAll(">", "\\x3e")}'`,
				);
				newFamilies.procSource.push(
					`source <(printf '${core}')`,
					`. <(echo '${core}')`,
					`bash <(printf '${core}')`,
					`sh <(echo '${core}')`,
					`source <(printf "%s" '${core}')`,
					`source <(cat <<< '${core}')`,
				);
				for (const primary of ["-exec", "-execdir", "-ok", "-okdir"]) {
					newFamilies.findExec.push(`find . ${primary} sh -c '${core}' \\;`, `find . ${primary} sh -c '${core}' sh {} +`);
				}
				newFamilies.envSplit.push(`env -S 'sh -c "${core}"'`);
				newFamilies.runners.push(
					`script -c '${core}' /dev/null`,
					`su -c '${core}'`,
					`su root -c '${core}'`,
					`flock /tmp/x.lock -c '${core}'`,
					`watch '${core}'`,
					`sudo -s '${core}'`,
					`sudo -i '${core}'`,
					`parallel '${core}'`,
				);
			}
			for (const argvCore of argvCores) {
				newFamilies.findExec.push(`find . -exec ${argvCore} \\;`, `find . -execdir ${argvCore} ';'`);
				newFamilies.envSplit.push(
					`env -S '${argvCore}'`,
					`env -S'${argvCore}'`,
					`env --split-string '${argvCore}'`,
					`env --split-string='${argvCore}'`,
					`env -S '${argvCore.replaceAll(" ", "\\_")}'`,
				);
				newFamilies.runners.push(`watch -x ${argvCore}`, `setsid ${argvCore}`, `chroot /rootfs ${argvCore}`, `parallel ${argvCore} ::: a`);
			}
			newFamilies.findExec.push("find . -name '*.ts' -exec grep -l foo {} +");
			newFamilies.envSplit.push(`env -S 'grep foo' ${t.shell}`);
		}
		for (const list of Object.values(newFamilies)) {
			for (const cmd of list) {
				add(cmd);
				const variants = lineContinuations(cmd);
				if (variants.length > 0) add(variants[0]);
			}
		}
	}

	// --- seeded pseudo-random combinator -----------------------------------
	// >= 500 extra commands composed from wrappers x write forms x targets
	// x quoting styles with a fixed seed, so the corpus is deterministic.
	{
		const beforeRandom = corpus.size;
		const rng = mulberry32(42);
		const pick = (arr) => arr[Math.floor(rng() * arr.length)];
		const randomPaths = ["lib/a.ts", "src/x.dart", "lib/q.ts", "./lib/a.ts", "$HOME/lib/a.ts", "lib/a b.ts"];
		const quoteStyles = ["none", "single", "double", "escaped"];
		const quoteTarget = (p, style) =>
			style === "single" ? `'${p}'` : style === "double" ? `"${p}"` : style === "escaped" ? p.replace(/ /g, "\\ ") : p;
		const randomForms = [
			(tt) => `echo x > ${tt}`,
			(tt) => `echo x >> ${tt}`,
			(tt) => `echo x >| ${tt}`,
			(tt) => `tee ${tt}`,
			(tt) => `tee -a ${tt}`,
			(tt) => `> ${tt}`,
			(tt) => `echo x | tee ${tt}`,
			(tt) => `cp /tmp/src.txt ${tt}`,
			(tt) => `mv /tmp/src.txt ${tt}`,
			(tt) => `truncate -s0 ${tt}`,
			(tt) => `echo x > ${tt}; echo y`,
		];
		// `single` / `double` mark wrappers that embed the core in that quote
		// style; they are only chosen when the core is free of the quote (and,
		// for double quotes, of `$` / backticks).
		const randomWrappers = [
			{ wrap: (c) => c },
			{ wrap: (c) => `(${c})` },
			{ wrap: (c) => `{ ${c}; }` },
			{ wrap: (c) => `echo $(${c})` },
			{ wrap: (c) => escapeOpsOnly(c) },
			{ wrap: (c) => escapePayload(c) },
			{ wrap: (c) => `eval ${escapeOpsOnly(c)}` },
			{ wrap: (c) => `eval ${escapePayload(c)}` },
			{ wrap: (c) => `eval eval ${escapePayload(c)}` },
			{ wrap: (c) => `${pick(shells)} ${pick(shellFlags)} ${escapePayload(c)}` },
			{ wrap: (c) => `${pick(shells)} <<EOF\n${c}\nEOF` },
			{ single: true, wrap: (c) => `eval '${c}'` },
			{ single: true, wrap: (c) => `${pick(shells)} ${pick(shellFlags)} '${c}'` },
			{ single: true, wrap: (c) => `echo '${c}' | ${pick(shells)}` },
			{ single: true, wrap: (c) => `printf '%s\\n' '${c}' | ${pick(shells)}` },
			{ single: true, wrap: (c) => `${pick(shells)} <<< '${c}'` },
			{ single: true, wrap: (c) => `${pick(shells)} <<'EOF'\n${c}\nEOF` },
			{ double: true, wrap: (c) => `eval "${c}"` },
			{ double: true, wrap: (c) => `${pick(shells)} ${pick(shellFlags)} "${c}"` },
			{ double: true, wrap: (c) => `${pick(shells)} <<< "${c}"` },
		];
		const randomPrefixes = ["", "env ", "sudo ", "command ", "exec ", "nohup ", "nice -n 5 ", "timeout 5 ", "time ", "true && ", "true; ", "true || ", "echo hi | "];
		let attempts = 0;
		while (corpus.size - beforeRandom < 500 && attempts < 20000) {
			attempts++;
			const core = pick(randomForms)(quoteTarget(pick(randomPaths), pick(quoteStyles)));
			const eligible = randomWrappers.filter(
				(w) =>
					(!w.single || !core.includes("'")) &&
					(!w.double || (!core.includes('"') && !core.includes("$") && !core.includes("`"))),
			);
			let cmd = pick(randomPrefixes) + pick(eligible).wrap(core);
			if (rng() < 0.3) {
				const variants = lineContinuations(cmd);
				if (variants.length > 0) cmd = pick(variants);
			}
			add(cmd);
		}
		assert.ok(
			corpus.size - beforeRandom >= 500,
			`seeded random combinator must add >= 500 unique commands, added ${corpus.size - beforeRandom} in ${attempts} attempts`,
		);
	}

	// Fail-closed writer shapes: files named only by archive/patch contents
	// or by run-time input. The baseline allows all of them, so they only
	// grow the stricter-than-baseline count when the new guard blocks them.
	{
		const uncheckable = [
			"patch -p1 < /tmp/fix.patch",
			"tar -xf /tmp/s.tar",
			"tar xzf /tmp/s.tar.gz",
			"unzip -o /tmp/s.zip",
			"echo lib/a.ts | xargs tee",
			"ls | xargs cp -t lib",
			"xargs -I{} cp x {}",
			"find . -exec cp x {} \\;",
			"find lib -exec sed -i s/a/b/ {} \\;",
		];
		for (const cmd of uncheckable) {
			add(cmd);
			add(`sudo ${cmd}`);
			add(`env ${cmd}`);
			if (!cmd.includes("'")) add(`bash -c '${cmd}'`);
		}
	}

	// Commands moved verbatim from the old unit-file differential test
	// (tests/bash-guard.test.mjs): shapes the generated rules above do not
	// produce on their own.
	const extra = [
		"> lib/a.ts",
		">> lib/a.ts",
		": > lib/a.ts",
		": > pubspec.yaml",
		">> pubspec.yaml",
		"> lib/a.dart",
		"> \"lib/a.ts\"",
		"> 'lib/a.ts'",
		"cat <<< hello",
		"cat <<< lib/a.ts",
		"cat <<< \"lib/a.ts\"",
		"echo hi | cat",
		"echo hi | tee lib/a.ts",
		"cat lib/a.dart | tee lib/b.ts",
		"echo a && echo hi > lib/a.ts",
		"echo a || echo hi > lib/a.ts",
		"echo a; echo hi > lib/a.ts",
		"echo a & echo hi > lib/a.ts",
		"(echo hi > lib/a.ts)",
		"(sed -i s/a/b/ lib/x.dart)",
		"{ echo hi > lib/a.ts; }",
		"{ sed -i s/a/b/ lib/x.dart; }",
		"FOO=1 echo hi > lib/a.ts",
		"FOO=1 BAR=2 sed -i s/a/b/ lib/x.dart",
		"env echo hi > lib/a.ts",
		"nice echo hi > lib/a.ts",
		"sudo echo hi > lib/a.ts",
		"command echo hi > lib/a.ts",
		"xargs echo hi > lib/a.ts",
		"time echo hi > lib/a.ts",
		"timeout 10 echo hi > lib/a.ts",
		"sed -i s/a/b/ lib/x.dart",
		"sed -i'' s/a/b/ lib/x.dart",
		"sed --in-place s/a/b/ lib/x.dart",
		"sed --in-place=.bak s/a/b/ lib/x.dart",
		"sed -i -e s/a/b/ lib/x.dart",
		"perl -i -pe s/a/b/ lib/x.dart",
		"perl -i.bak -pe s/a/b/ lib/x.dart",
		"python -c \"open('lib/a.ts','w').write('x')\"",
		"python3 -c \"open('lib/a.ts','w').write('x')\"",
		"node -e \"require('fs').writeFileSync('lib/a.ts','x')\"",
		"node --eval \"fs.writeFileSync('lib/a.ts','x')\"",
		"ruby -e \"File.write('lib/a.ts','x')\"",
		"python3 <<PY\nopen('lib/a.ts','w').write('x')\nPY",
		"node <<EOF\nfs.writeFileSync('lib/a.ts','x')\nEOF",
		"cp /tmp/x lib/a.ts",
		"cp -r /tmp/x lib/a.ts",
		"mv /tmp/x lib/a.ts",
		"install -m 644 foo lib/a.ts",
		"rsync -a /tmp/x lib/a.ts",
		"tee lib/a.ts",
		"tee -a lib/a.ts",
		"echo hi | tee lib/a.ts",
		"echo hi > \"lib/a.ts\"",
		"echo hi > 'lib/a.ts'",
		"cp \"/tmp/x\" \"lib/a.ts\"",
		"git \\\npush",
		"cp /tmp/x.dart \\\nlib/x.dart",
	];
	for (const cmd of extra) add(cmd);

	// Every command already covered by the unit test's CASES table.
	for (const cmd of casesCommands()) add(cmd);

	return [...corpus];
}

// --- baseline implementation (frozen oracle, see the header comment) --------
// baselineViolation is imported statically from
// tests/fixtures/bash-guard-7c5a3dd.ts above.

test("differential (generated corpus): new blocks everything baseline 7c5a3dd blocks", async (t) => {
	const corpus = buildCorpus();
	const cases = casesCommands();
	assert.ok(corpus.length >= 1500, `generated corpus must have >= 1500 unique commands, got ${corpus.length}`);
	for (const cmd of cases) {
		assert.ok(corpus.includes(cmd), `corpus must include CASES command ${JSON.stringify(cmd)}`);
	}
	t.diagnostic(`corpus size: ${corpus.length} commands (including ${cases.length} from bash-guard.test.mjs CASES)`);

	const regressed = [];
	const newBlocksMore = [];
	for (const cmd of corpus) {
		const oldReason = baselineViolation(cmd);
		const newReason = newViolation(cmd);
		if (oldReason !== undefined && newReason === undefined) regressed.push(cmd);
		if (oldReason === undefined && newReason !== undefined) newBlocksMore.push(cmd);
	}
	t.diagnostic(`regression count (baseline blocks, new passes): ${regressed.length}`);
	t.diagnostic(`stricter-than-baseline count (new blocks, baseline passes): ${newBlocksMore.length}`);

	assert.equal(
		regressed.length,
		0,
		`new guard regressed on ${regressed.length} command(s) that the baseline blocks ` +
			`(baseline blocks, new passes):\n${regressed.map((c) => JSON.stringify(c)).join("\n")}`,
	);
});

// Sanity: widening the corpus (and any guard fix it motivates) must not
// turn the new guard against plainly read-only commands. These are checked
// against the NEW guard only.
test("sanity: new guard allows read-only commands", () => {
	const READ_ONLY = [
		"ls 2>/dev/null",
		"git status 2>&1",
		"cat f >&2",
		"npm test 2>&1 | tee /tmp/log",
		"bash -c 'ls'",
		"eval echo hi",
		'sh -c "git status 2>/dev/null"',
		"grep -r x lib",
		"find lib -name '*.ts'",
		"find . -name '*.ts' -exec grep -l foo {} +",
		"env -S 'grep foo' lib/a.ts",
		"watch -n1 ls",
		"printf 'x\\x3ey'",
		"source ./env.sh",
		"tar -tf /tmp/s.tar",
		"tar -xOf a.tar x",
		"unzip -l /tmp/s.zip",
		"patch --dry-run -p1 < x",
		"awk '{print $1}' f",
		"awk '$1 > 3 {print}' f",
		"sort -o /tmp/out f",
		"cp lib/a.ts /tmp/",
		"gzip -c f > /tmp/f.gz",
		"dd if=/dev/zero bs=1 count=1",
		"xargs -I{} cat {}",
	];
	for (const cmd of READ_ONLY) {
		assert.equal(
			newViolation(cmd),
			undefined,
			`new guard must allow read-only command ${JSON.stringify(cmd)}, got ${JSON.stringify(newViolation(cmd))}`,
		);
	}
});
