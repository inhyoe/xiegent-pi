// Stage-1 shell analysis fixes:
//  1. ReDoS in the gate's sed write detection (extensions/xiegent-guard/gate/gate.ts): the s///w and
//     address-write regexes let a backslash be consumed two ways (and `\d+` / `[^\/\n]` overlapped
//     their own loop), so a failing match backtracked exponentially. Timing is asserted with a wide
//     margin (the fixed regexes take about a millisecond); the semantic asserts pin what is classified.
//  2. Windows command names (extensions/shared/bash-analyze.ts baseName): `git.exe`, `GIT.EXE` and
//     path-qualified spellings compare as `git`, so the child git-write block and the bash write guard
//     see them. POSIX words without an executable suffix compare exactly as before.
import assert from "node:assert/strict";
import { test } from "node:test";

import { isReadOnlyBash } from "../extensions/xiegent-guard/gate/gate.ts";
import { baseName } from "../extensions/shared/bash-analyze.ts";
import { bashWriteViolation } from "../extensions/xiegent-guard/reads/bash-guard.ts";
import { gitWriteSubcommand } from "../extensions/xiegent-task/child-guards.ts";

const MAX_MS = 200;

/** Runs fn once and returns its result with the elapsed milliseconds. */
function timed(fn) {
	const t0 = performance.now();
	const result = fn();
	return { result, ms: performance.now() - t0 };
}

/** `sed -n 's/\(a*\)\.\(b*\)\....\(z*\)/\1\/\2\/...\/\n/p' f` with n groups (the ReDoS reproduction shape). */
function groupedSed(n) {
	const names = "abcdefghijklmnopqrstuvwxyz".slice(0, n).split("");
	const pattern = names.map((c) => String.raw`\(${c}*\)`).join(String.raw`\.`);
	const replacement = names.map((_, i) => "\\" + String(i + 1)).join(String.raw`\/`);
	return `sed -n 's/${pattern}/${replacement}/p' f`;
}

// --- 1. sed ReDoS ----------------------------------------------------------

test("sed s///p with 8 and 20 backslash groups is classified read-only in well under 200ms", () => {
	for (const n of [8, 20]) {
		const cmd = groupedSed(n);
		// The fixture must carry real numeric backreferences (\1\/\2...\n), not a literal ${...}.
		assert.ok(!cmd.includes("${"), `${n} groups keep no literal interpolation: ${cmd}`);
		assert.ok(cmd.includes("\\1"), `${n} groups start with \\1: ${cmd}`);
		assert.ok(cmd.includes(`\\${n}/p' f`), `${n} groups end with \\${n}: ${cmd}`);
		const { result, ms } = timed(() => isReadOnlyBash(cmd));
		assert.equal(result, true, `${n} groups stay read-only`);
		assert.ok(ms < MAX_MS, `${n} groups took ${ms.toFixed(1)}ms`);
	}
});

test("the same grouped script with a w flag is still a write, also fast", () => {
	for (const n of [8, 20]) {
		const cmd = groupedSed(n).replace("/p' f", "/w out' f");
		const { result, ms } = timed(() => isReadOnlyBash(cmd));
		assert.equal(result, false, `${n} groups with /w out`);
		assert.ok(ms < MAX_MS, `${n} groups with /w took ${ms.toFixed(1)}ms`);
	}
});

test("address regexes without a w/W/e command do not backtrack exponentially", () => {
	const cases = {
		// `\d+` inside the address loop split a digit run 2^n ways.
		"digit run": `sed -n '${"1".repeat(40)}p' f`,
		// `[^\/\n]` and the escape pair both took a backslash inside a /re/ address.
		"escaped /re/ address": `sed -n '/${String.raw`a\.`.repeat(30)}/p' f`,
		// `\s*` overlapped the whitespace the address loop already accepted.
		"whitespace run": `sed -n '${" ".repeat(3000)}p' f`,
		"newline run": `sed -n '${"\n".repeat(1000)}p' f`,
		// repeated custom-delimiter addresses
		"custom delimiter run": `sed -n '${String.raw`\%x%`.repeat(30)}p' f`,
	};
	for (const [name, cmd] of Object.entries(cases)) {
		const { result, ms } = timed(() => isReadOnlyBash(cmd));
		assert.equal(result, true, `${name} is read-only`);
		assert.ok(ms < MAX_MS, `${name} took ${ms.toFixed(1)}ms`);
	}
});

test("sed read-only scripts stay read-only", () => {
	for (const cmd of [
		"sed -n 's/a/b/p' f",
		"sed -n '/a/p' f",
		"sed -n '1,3p' f",
		"sed -n '/w/p' f", // w inside a /re/ address is not a command
		"sed -n 's/a\\/w/c/p' f", // w behind an escaped delimiter is regex text
		"sed -n 's|a|b|gp' f",
		"sed -n '\\%w%p' f",
	]) {
		assert.equal(isReadOnlyBash(cmd), true, cmd);
	}
});

test("sed s///w, s///e and address w/W/e commands are not read-only", () => {
	for (const cmd of [
		"sed -n 's/a/b/w out' f",
		"sed -n 's/a/b/gw out' f",
		"sed -n 's/a/b/e' f",
		"sed -n 's|a|b|w out' f",
		"sed -n 's/a\\/b/c/w out' f", // escaped delimiter inside the regex
		"sed -n 's/a/b\\/c/w out' f", // escaped delimiter inside the replacement
		"sed -n '1,3w out' f",
		"sed -n '$w out' f",
		"sed -n '/x/w out' f",
		"sed -n '/x/,/y/w out' f",
		"sed -n '1~2w out' f",
		"sed -n '1!w out' f",
		"sed -n 'p;w out' f",
		"sed -n '/x/{w out\n}' f",
		"sed -n '\\%x%w out' f",
		"sed -n 'e echo hi' f",
		"sed -n '/x/e' f",
	]) {
		assert.equal(isReadOnlyBash(cmd), false, cmd);
	}
});

test("address flags I and M do not hide a w command", () => {
	for (const cmd of ["sed -n '/x/Iw out.txt' f", "sed -n '/x/I w out.txt' f", "sed -n '/x/,/y/Mw out.txt' f"]) {
		assert.equal(isReadOnlyBash(cmd), false, cmd);
	}
	assert.equal(isReadOnlyBash("sed -n '/x/Ip' f"), true);
});

// --- 2. Windows command names ----------------------------------------------

test("baseName folds executable suffixes and Windows paths, nothing else", () => {
	const cases = [
		["git", "git"],
		["/usr/bin/git", "git"],
		["./git", "git"],
		["git.exe", "git"],
		["GIT.EXE", "git"],
		["Git.Exe", "git"],
		["/mingw64/bin/git.exe", "git"],
		["C:/Program Files/Git/cmd/git.exe", "git"],
		[String.raw`C:\Program Files\Git\cmd\git.exe`, "git"],
		[String.raw`C:\Program Files\Git\cmd/GIT.EXE`, "git"],
		[String.raw`.\git.exe`, "git"],
		[String.raw`\\host\share\git.exe`, "git"],
		["npm.cmd", "npm"],
		["run.BAT", "run"],
		["git.com", "git"],
		[String.raw`C:\Windows\System32\MORE.COM`, "more"],
		// no executable suffix: untouched, including case
		["Git", "Git"],
		["CAT", "CAT"],
		["tee", "tee"],
		// a bare suffix is a name, not an empty command
		[".exe", ".exe"],
		["dir/.exe", ".exe"],
		// a backslash is an ordinary filename character in a POSIX word
		[String.raw`a\git`, String.raw`a\git`],
		[String.raw`weird\name.exe`, String.raw`weird\name`],
	];
	for (const [word, expected] of cases) assert.equal(baseName(word), expected, word);
});

test("gitWriteSubcommand sees git writes spelled with .exe and Windows paths", () => {
	const cases = [
		["git.exe push", "push"],
		["GIT.EXE push", "push"],
		["/mingw64/bin/git.exe commit -m x", "commit"],
		['"C:/Program Files/Git/cmd/git.exe" push', "push"],
		[String.raw`'C:\Program Files\Git\cmd\git.exe' push`, "push"],
		["git.exe -C repo reset --hard", "reset"],
		["sudo git.exe push", "push"],
		["env GIT.EXE checkout main", "checkout"],
		["bash -c 'git.exe push origin main'", "push"],
		["echo $(/mingw64/bin/git.exe stash)", "stash"],
		["git push", "push"],
	];
	for (const [cmd, expected] of cases) assert.equal(gitWriteSubcommand(cmd), expected, cmd);
});

test("gitWriteSubcommand leaves non-writing git commands alone", () => {
	for (const cmd of [
		"git status",
		"git.exe status",
		"GIT.EXE log --oneline",
		'"C:/Program Files/Git/cmd/git.exe" diff',
		"/mingw64/bin/git.exe -C repo show HEAD",
		"echo git.exe",
	]) {
		assert.equal(gitWriteSubcommand(cmd), undefined, cmd);
	}
});

test("the bash write guard recognizes .exe spellings of its writer commands", () => {
	for (const cmd of ["sed -i 's/a/b/' lib/x.dart", "tee lib/x.dart"]) {
		const plain = bashWriteViolation(cmd);
		assert.equal(typeof plain, "string", cmd);
		const [head, ...rest] = cmd.split(" ");
		for (const spelled of [`${head}.exe`, `${head.toUpperCase()}.EXE`, `/usr/bin/${head}.exe`]) {
			assert.equal(typeof bashWriteViolation([spelled, ...rest].join(" ")), "string", spelled);
		}
	}
	assert.equal(bashWriteViolation("sed.exe -n '1,5p' lib/x.dart"), undefined);
});
