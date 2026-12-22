// False-positive fixes for the bash write guard
// (extensions/xiegent-guard/reads/bash-guard.ts), measured over real sessions.
//
// Threat model: temp files cannot change the repo; executing them later is
// a separate check already in place. So a write target that provably
// resolves (after normalizing Windows/MSYS forms and `.`/`..` segments)
// to be inside an OS temp dir (os.tmpdir(), /tmp, $TEMP, $TMP, $TMPDIR)
// is allowed. Bash never expands %VAR%, so %TEMP% and %LOCALAPPDATA%
// are literal relative paths, never temp. Only those specific $ variables
// may be expanded: any other $VAR, a glob, a brace form, or a `..` that escapes
// the temp dir cannot be proven safe and stays blocked (fail closed).
//
// The other false positive: an assignment directly after a compound
// keyword (`do n=$(...)`, `then id=$1`, ...) was misread as a command
// name decided at run time. Assignments after compound keywords are
// assignments; a segment of only assignments has no command word. A real
// writer after those assignments, a dynamic command word (`do "$tool"`),
// `do eval "$x"`, and a writer fed by a for-loop variable over guarded
// files must stay blocked.
//
// All guard assertions go through bashWriteViolation, the same public
// entry the extension calls in extensions/xiegent-guard/reads/index.ts.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { scanCommandWords } from "../extensions/shared/bash-analyze.ts";
import { parseBash } from "../extensions/shared/bash-parse.ts";
import { bashWriteViolation } from "../extensions/xiegent-guard/reads/bash-guard.ts";

const allowed = (cmd) => assert.equal(bashWriteViolation(cmd), undefined, cmd);
const blocked = (cmd, contains) => {
	const reason = bashWriteViolation(cmd);
	assert.equal(typeof reason, "string", `expected ${JSON.stringify(cmd)} to be blocked`);
	if (contains !== undefined) {
		assert.ok(reason.includes(contains), `reason for ${JSON.stringify(cmd)} must contain ${JSON.stringify(contains)}: ${reason}`);
	}
};

// os.tmpdir() of this machine, spelled the ways bash on Windows writes it:
// C:\Users\<u>\AppData\Local\Temp, C:/Users/<u>/AppData/Local/Temp and the
// MSYS form /c/Users/<u>/AppData/Local/Temp.
const tmpNative = tmpdir();
const tmpForward = tmpNative.replace(/\\/g, "/");
const tmpMsys = tmpForward.replace(/^([A-Za-z]):/, (_m, d) => `/${d.toLowerCase()}`);

// --- assignments after compound keywords are assignments -------------------

const KEYWORD_ASSIGNMENT_ALLOWED = [
	'for d in ./*; do n=$(ls -- "$d" | wc -l); echo "$n $d"; done',
	"if true; then id=$(date +%s); fi",
	"while read l; do repo=$1; done",
	'while read l; do repo=$1; echo "$repo"; done',
	'if false; then true; else n=$(date +%s); echo "$n"; fi',
	'if false; then true; elif n=$(date +%s); then echo "$n"; fi',
	'{ n=$(date +%s); echo "$n"; }',
	'for d in ./*; do a=$(date +%s) b=$1; echo "$a$b"; done',
];

for (const cmd of KEYWORD_ASSIGNMENT_ALLOWED) {
	test(`allows assignment after compound keyword: ${cmd}`, () => allowed(cmd));
}

test("parseBash collects assignments after compound keywords into assignments", () => {
	const cases = [
		// [command, segment index, expected assignment texts, expected word texts]
		['for d in ./*; do n=$(ls -- "$d" | wc -l); echo "$n $d"; done', 1, ["n="], ["do"]],
		["then a=1 b=2 ls x", 0, ["a=1", "b=2"], ["then", "ls", "x"]],
		["else a=1 ls", 0, ["a=1"], ["else", "ls"]],
		["elif a=1", 0, ["a=1"], ["elif"]],
		["{ a=1; }", 0, ["a=1"], ["{"]],
		["! a=1 ls", 0, ["a=1"], ["!", "ls"]],
		["time a=1 ls", 0, ["a=1"], ["time", "ls"]],
		["( a=1; ls )", 0, ["a=1"], []],
		["do ! a=1 ls", 0, ["a=1"], ["do", "!", "ls"]],
	];
	for (const [cmd, idx, assignments, words] of cases) {
		const seg = parseBash(cmd)[idx];
		assert.deepEqual(seg.assignments.map((w) => w.text), assignments, cmd);
		assert.deepEqual(seg.words.map((w) => w.text), words, cmd);
	}
});

test("scanCommandWords skips assignments in command position", () => {
	const mk = (texts) => texts.map((text) => ({ text, quoted: false }));
	assert.equal(scanCommandWords(mk(["do", "n=1", "sed"])).index, 2);
	// A segment that is only keywords and assignments has no command word.
	assert.equal(scanCommandWords(mk(["then", "n=1"])).index, 2);
	assert.equal(scanCommandWords(mk(["n=1", "ls"])).index, 1);
	assert.equal(scanCommandWords(mk(["do", "n=1", "m=2"])).index, 3);
	// eval behind a keyword is still the eval the guard must see.
	assert.deepEqual(scanCommandWords(mk(["do", "eval", "x"])), { index: 2, evalIndex: 1 });
});

test("array assignment after a keyword stays an assignment, not a glob command", () => {
	assert.deepEqual(parseBash("do a=(*.ts)")[0].assignments.map((w) => w.text), ["a="]);
	allowed('for f in x; do a=(*.ts); echo "${#a[@]}"; done');
});

// --- writers and dynamic commands behind keywords stay blocked -------------

const KEYWORD_BLOCKED = [
	// The assignment fix must not let the command after the assignments slip.
	["for f in x; do n=1 sed -i s/a/b/ src/a.ts; done", "src/a.ts"],
	["while read l; do PROMPT_COMMAND='tee lib/x.ts'; done", "lib/x.ts"],
	// Lead-mandated negatives.
	['do "$tool" src/a.ts', "src/a.ts"],
	['do eval "$x"', undefined],
	["n=$(sed -i s/a/b/ src/a.ts)", "src/a.ts"],
	["while read l; do n=$(sed -i s/a/b/ src/a.ts); done", "src/a.ts"],
];

for (const [cmd, contains] of KEYWORD_BLOCKED) {
	test(`blocks writer/dynamic command behind keyword: ${cmd}`, () => blocked(cmd, contains));
}

test("for-loop variable over guarded files feeding a writer fails closed", () => {
	blocked('for f in src/*.ts; do sed -i s/a/b/ "$f"; done', "src/*.ts");
	blocked('for f in src/*.ts; do echo x > "$f"; done', "src/*.ts");
	blocked('for f in src/*.ts; do mv "$f" /tmp/old; done', "src/*.ts");
	// Reading those same files in the loop stays allowed.
	allowed('for f in src/*.ts; do wc -l "$f"; done');
	allowed('for f in src/*.ts; do cp "$f" /tmp/backup; done');
});

// --- write targets inside OS temp dirs are allowed -------------------------

const TEMP_ALLOWED = [
	'cat > "$TEMP/dsv_main.dart"',
	'cat > "$TEMP/x.dart"',
	'cat > "$TMP/dsv_main.dart"',
	'cat > "${TEMP}/dsv_main.dart"',
	'cat > "${TMP}/sub/dir/x.ts"',
	'cat > "$TEMP/./sub/../x.ts"',
	'tee "$TEMP/x.ts"',
	"sed -i 's/a/b/' \"$TEMP/x.ts\"",
	'cp a.js "$TEMP/t.js"',
	'cp a.js "$TEMP/"',
	`cp a.js ${tmpMsys}/t.js`,
	`cat > "${tmpForward}/t.js"`,
	`cat > "${tmpNative}\\t.js"`,
	`cp a.js "${tmpForward}/sub/../t.js"`,
	`tee ${tmpForward}/t.js`,
	`sed -i 's/a/b/' ${tmpForward}/t.js`,
	// A derived output operand (`dd of=`, `-oPATH`, `--output=PATH`) whose
	// value is on the token at all, and really expands the temp variable,
	// stays allowed.
	'dd if=a of="$TEMP/x.bin"',
	'dd if=a of=${TEMP}/x.bin',
	"dd if=x of='$TEMP/x.bin'",
	"dd if='$TEMP/payload' of=$TEMP/a.ts",
	'dd if="$TMP/payload" of="$TEMP/a.ts"',
	'sort -o "$TEMP/a.ts" x',
	'split -b 1k data.bin "$TEMP/x.ts"',
	'cp a.js "$TEMP/"',
];

for (const cmd of TEMP_ALLOWED) {
	test(`allows temp-dir write target: ${cmd}`, () => allowed(cmd));
}

// --- anything not provably inside a temp dir stays blocked -----------------

const TEMP_BLOCKED = [
	'cat > "$HOME/x.ts"',
	"cp a /tmp/../repo/src/a.ts",
	'echo x > /tmp/../repo/src/a.ts',
	'> "$TEMP/../src/a.ts"',
	'cat > "$OTHER/a.ts"',
	'cat > "$TEMPX/a.ts"',
	'cat > "${TEMP:-/tmp}/a.ts"',
	'cat > "$TEMP/$OTHER/a.ts"',
	"> $TEMP/*.ts",
	"> $TEMP/{a,b}.ts",
	'cat > "%TEMP%/x.ts"',
	"cat > //tmp/a.ts",
	`cat > "${tmpForward}/../src/a.ts"`,
	`cat > "${tmpMsys}/../../src/a.ts"`,
	'TEMP=src; tee "$TEMP/a.ts"',
	"cat > '$TEMP/a.ts'",
	'export TMP=src; cp x "$TMP/a.ts"',
	"env TMPDIR=src sh -c 'echo > \"$TMPDIR/a.ts\"'",
	'read TEMP <<< src; echo > "$TEMP/a.ts"',
	'(TEMP=src); echo > "$TEMP/a.ts"',
	'cat > "$TEMP"/../src/a.ts',
	'TMP=src; dd if=a of=$TMP/a.ts',
	'TMPDIR=src; install a $TMPDIR/a.ts',
	'TEMP=src; mv /tmp/a "$TEMP/a.ts"',
	'cat > "%LOCALAPPDATA%/Temp/a.ts"',
	`echo "$TEMP" > '$TEMP/a.ts'`,
	'for TEMP in src; do tee "$TEMP/a.ts"; done',
	'TEMP[0]=src; tee "$TEMP/a.ts"',
	'select TEMP in src; do tee "$TEMP/a.ts"; done',
	'TEMP+=/../src; tee "$TEMP/a.ts"',
	'mapfile TEMP < x; tee "$TEMP/a.ts"',
	'eval x; tee "$TEMP/a.ts"',
	// A derived output operand is judged by its own token's span, never by
	// a real `$TEMP` expansion in another argument (dd `if=`, an input file).
	// The first six were allowed before this check (they failed on the old
	// code); the rest were already blocked and must stay blocked.
	'dd if="$TEMP/payload" of=\'$TEMP/a.ts\'',
	'sort -o\'$TEMP/a.ts\' "$TEMP/x"',
	'sort --output=\'$TEMP/a.ts\' "$TEMP/x"',
	'curl -o\'$TEMP/a.ts\' "$TEMP/u"',
	'wget -O\'$TEMP/a.ts\' "$TEMP/u"',
	"dd if=\"$TEMP/payload\" of=$'\\x24TEMP/a.ts'",
	"sort -o '$TEMP/a.ts' x",
	"sort --output='$TEMP/a.ts' x",
	"split -b 1k data.bin '$TEMP/x.ts'",
	"cp a.js '$TEMP/'",
];

for (const cmd of TEMP_BLOCKED) {
	test(`blocks write target not provably in a temp dir: ${cmd}`, () => blocked(cmd));
}

// --- a symlinked temp dir is trusted under both its spellings ---------------
// macOS: os.tmpdir() answers /var/folders/... while /var is a symlink to
// /private/var, so the same temp dir arrives as two spellings. A junction
// (Windows) or symlink (elsewhere) reproduces that pair on any OS, and
// TMPDIR is one of the roots the guard reads on every call.

const linkHolder = mkdtempSync(path.join(tmpdir(), "bash-guard-tmplink-"));
const linkTarget = mkdtempSync(path.join(tmpdir(), "bash-guard-tmpreal-"));
const linkRoot = path.join(linkHolder, "T");
symlinkSync(linkTarget, linkRoot, process.platform === "win32" ? "junction" : "dir");
const linkedReal = realpathSync(linkRoot).replace(/\\/g, "/");
const linkedGiven = linkRoot.replace(/\\/g, "/");

/** Runs fn with TMPDIR pointing at the linked temp dir, then restores it. */
function withLinkedTmpdir(fn) {
	const prev = process.env.TMPDIR;
	process.env.TMPDIR = linkRoot;
	try {
		fn();
	} finally {
		if (prev === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = prev;
	}
}

test("trusts both spellings of a symlinked temp dir, and blocks a climb out of it", () => {
	assert.notEqual(linkedReal, linkedGiven, "the link must resolve elsewhere, otherwise it proves nothing");
	withLinkedTmpdir(() => {
		// The spelling os.tmpdir()/TMPDIR was given in.
		allowed(`cat > "${linkedGiven}/t.js"`);
		// The spelling realpath (and on macOS git) reports for the same dir.
		allowed(`cat > "${linkedReal}/t.js"`);
		allowed(`cat > "${linkedGiven}/sub/../t.js"`);
		// A `..` that leaves the temp dir is never a temp file, whichever
		// spelling named the temp dir it climbed out of.
		blocked(`cat > "${linkedGiven}/../src/a.ts"`);
		blocked(`cat > "${linkedReal}/../src/a.ts"`);
		blocked(`cat > "${linkedReal}/../../src/a.ts"`);
	});
});

// A relative temp env value (TEMP=extensions) names no temp dir. realpath
// would turn it into <cwd>/extensions, so the realpath spelling must only be
// added for absolute values, or a repo directory becomes a trusted temp root.
test("a relative temp env value never becomes a temp root through realpath", () => {
	const prev = process.env.TEMP;
	process.env.TEMP = "extensions";
	try {
		const repoDir = path.resolve("extensions").replace(/\\/g, "/");
		blocked(`cat > "${repoDir}/a.ts"`);
	} finally {
		if (prev === undefined) delete process.env.TEMP;
		else process.env.TEMP = prev;
	}
});

// macOS spells every TMPDIR below /var/folders (a symlink to /private/var).
// That parent is a catch-all, not a temp dir: a literal path under it is
// temp, but a `..` climb out of a deeper directory cannot borrow it.
test("the macOS /var/folders catch-all never rescues a climb out of a temp dir", () => {
	const T = "/var/folders/gs/hp3fdpwn2hjccb_g0hgkfz_c0000gn/T";
	const previous = process.env.TEMP;
	process.env.TEMP = T;
	try {
		allowed(`cat > "${T}/t.js"`);
		allowed(`cat > "${T}/sub/../t.js"`);
		allowed("cat > /var/folders/ab/cd/T/a.dart");
		blocked(`cat > "${T}/../src/a.ts"`);
		blocked(`cat > "${T}/../../src/a.ts"`);
		blocked("cat > /var/folders/ab/cd/T/../src/a.dart");
		blocked("cat > /private/var/folders/ab/cd/T/../src/a.ts");
	} finally {
		if (previous === undefined) delete process.env.TEMP;
		else process.env.TEMP = previous;
	}
});

// `command -v NAME` and `command -V NAME` print how NAME would resolve and run nothing, so a NAME known
// only at run time is safe there. `command NAME` and `command -p NAME` run NAME and stay blocked.
test("command -v/-V with a run-time name is a lookup, not a run", () => {
	allowed('command -v "$t"');
	allowed('command -V "$t"');
	allowed('command -pv "$t"');
	allowed('command -v -- "$t"');
	allowed('sudo command -v "$t"');
	allowed('for t in jq rg; do printf "%s: " "$t"; command -v "$t" || echo missing; done');
	blocked('command "$t" x', "command name decided at run time");
	blocked('command -p "$t" x', "command name decided at run time");
	blocked('command -v env "$t"', "command name decided at run time");
	blocked('C=command; $C -v "$t"', "command name decided at run time");
	blocked('command -v "$t"; $t > a.ts');
	blocked('command -v "$t" > a.ts', "redirect: a.ts");
});

test("a block reason never shows the guard's internal markers", () => {
	for (const cmd of ["F=~/flutter/bin/flutter; $F analyze", 'UI="python3 ui.py"; $UI tap pixel ok', '"$1" x', "*.sh x"]) {
		blocked(cmd, "command name decided at run time cannot be checked: <run-time value>");
		assert.doesNotMatch(bashWriteViolation(cmd), /__xiegent_/, cmd);
	}
});
