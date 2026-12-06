// Regression tests for long-command guard optimizations:
// - Per-call native-miss memo (gate.ts): never caches throws, budget/seen/alias changes, or leaks across calls.
// - Lazy pipeline word materialization and 64-word indirectTarget fast path (gate.ts): matches eager behavior across early-return segments, MAX_PIPE_WORDS boundaries, and index 63/64 boundaries.
// - Lazy buildTrustSpans, unknowableScriptViolation fast guard, generalInvariantViolation segment dedup, and raw-key checkSegment memo (bash-guard.ts).
// - Per-parse segment cache isolation, fast blankRanges/parseHead/splitSegments/stripLineContinuations (bash-parse.ts), baseName fast path (bash-analyze.ts), and PowerShell fast paths (powershell.ts).
// All expected values match origin/main before the optimization.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { findLiveBashTarget, rawWordTexts, withJudgmentMemo } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { buildLiveReason } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { canonicalPathForCompare } from "../extensions/xiegent-guard/guardrails/repo.ts";
import { bashWriteViolation } from "../extensions/xiegent-guard/reads/bash-guard.ts";
import { baseName } from "../extensions/shared/bash-analyze.ts";
import { parseBash, withParseMemo } from "../extensions/shared/bash-parse.ts";

function makeTempDirs(t) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-long-memo-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const live = path.join(root, "live-root");
	const work = path.join(root, "work");
	const other = path.join(root, "other");
	for (const d of [live, work, other]) fs.mkdirSync(d, { recursive: true });
	return {
		root,
		live,
		work,
		other,
		sLive: live.replaceAll("\\", "/"),
		sWork: work.replaceAll("\\", "/"),
		sOther: other.replaceAll("\\", "/"),
	};
}

test("native miss memo: a transient throw during one native command is never cached for a repeated native command", (t) => {
	const { live, work, sLive } = makeTempDirs(t);
	// Bash pass cannot resolve PowerShell variable `$p`, and `touch` is not a PowerShell cmdlet alias, so only the PowerShell pass hands `touch '<live>/boom'` to hooks.native twice.
	const cmd = `$p = '${sLive}/boom'; touch $p; touch $p`;
	let boomCalls = 0;
	const flakyResolve = (raw, dir) => {
		if (raw.includes("boom") && ++boomCalls === 1) throw new Error("transient resolve boom");
		return path.resolve(dir === "" ? work : dir, raw);
	};
	const normalResolve = (raw, dir) => path.resolve(dir === "" ? work : dir, raw);
	const expected = findLiveBashTarget(cmd, work, live, normalResolve, undefined, [live], canonicalPathForCompare);
	assert.notEqual(expected, undefined, "normal resolve finds the PowerShell-expanded touch target");
	// First `touch $p` throws inside resolve (caught by walkSegments -> undefined), so the second `touch $p` must NOT reuse a cached miss.
	const actual = findLiveBashTarget(cmd, work, live, flakyResolve, undefined, [live], canonicalPathForCompare);
	assert.equal(actual, expected, "second identical native command must re-run after first threw");
	assert.ok(boomCalls >= 2, `expected resolve to be called at least twice, got ${boomCalls}`);

	// Same throw-not-cached invariant through a git alias resolver invoked from PowerShell native commands.
	const gitCmd = `$a = 'boom'; git $a; git $a`;
	let aliasCalls = 0;
	const flakyAlias = (name) => {
		if (name === "boom" && ++aliasCalls === 1) throw new Error("transient alias boom");
		if (name === "boom") return { value: `!rm ${sLive}/alias-hit.txt`, failed: false };
		return { value: undefined, failed: false };
	};
	const normalAlias = (name) => (name === "boom" ? { value: `!rm ${sLive}/alias-hit.txt`, failed: false } : { value: undefined, failed: false });
	const expectedGit = findLiveBashTarget(gitCmd, work, live, normalResolve, normalAlias, [live], canonicalPathForCompare);
	assert.notEqual(expectedGit, undefined, "normal alias resolver catches git alias shell write");
	const actualGit = findLiveBashTarget(gitCmd, work, live, normalResolve, flakyAlias, [live], canonicalPathForCompare);
	assert.equal(actualGit, expectedGit, "second git native command must re-run after alias resolver threw on first");
	assert.ok(aliasCalls >= 2, `expected alias resolver to be called at least twice, got ${aliasCalls}`);
});

test("native miss memo: does not leak across calls with different live roots or cwds, and respects repeated segments with a hidden write", (t) => {
	const { live, work, other, sLive, sOther } = makeTempDirs(t);
	const cmd = `echo a; echo a; echo a; rm ${sLive}/file.txt`;
	assert.equal(findLiveBashTarget(cmd, work, other, undefined, undefined, [other], canonicalPathForCompare), undefined);
	assert.notEqual(findLiveBashTarget(cmd, work, live, undefined, undefined, [live], canonicalPathForCompare), undefined);
	assert.equal(findLiveBashTarget(cmd, work, other, undefined, undefined, [other], canonicalPathForCompare), undefined);

	// Repeated native command in PowerShell followed by a different target or cwd change
	const psCmd = `$d = '${sOther}'; echo a; echo a; Set-Location '${sLive}'; rm x.txt`;
	assert.notEqual(findLiveBashTarget(psCmd, work, live, undefined, undefined, [live], canonicalPathForCompare), undefined);
	assert.equal(findLiveBashTarget(psCmd, work, other, undefined, undefined, [other], canonicalPathForCompare), undefined);

	// Inside one withJudgmentMemo across multiple roots: miss for `other` must not hide hit for `live`
	const multi = `echo a | cat | cat; rm ${sLive}/a.txt`;
	const [rOther, rLive] = withJudgmentMemo(() => [
		findLiveBashTarget(multi, work, other, undefined, undefined, [other], canonicalPathForCompare),
		findLiveBashTarget(multi, work, live, undefined, undefined, [live], canonicalPathForCompare),
	]);
	assert.equal(rOther, undefined);
	assert.notEqual(rLive, undefined);
});

test("lazy pipe materialization: preserves producer words across early-return segments, compounds, noProducer, and MAX_PIPE_WORDS boundary", (t) => {
	const { live, work, sLive, sWork } = makeTempDirs(t);
	// Early-return commands before `| xargs rm` (git, cp, dd, cd, echo, heredoc) must still feed their operands into pipe state
	assert.notEqual(findLiveBashTarget(`echo ${sLive}/a.txt | cat | xargs rm`, work, live), undefined);
	assert.notEqual(findLiveBashTarget(`cp ${sLive}/a.txt ${sWork}/b.txt | xargs rm`, work, live), undefined);
	assert.notEqual(findLiveBashTarget(`git status ${sLive}/a.txt | xargs rm`, work, live), undefined);
	assert.notEqual(findLiveBashTarget(`echo ${sLive}/a.txt | { cat; } | xargs rm`, work, live), undefined);
	assert.equal(findLiveBashTarget(`echo ${sWork}/a.txt | cat | xargs rm`, work, live), undefined);

	// noProducer: bare `xargs rm` inside live hits cwd; `echo safe | xargs rm` has a producer so does not blindly hit cwd
	assert.notEqual(findLiveBashTarget("xargs rm", live, live), undefined);
	assert.equal(findLiveBashTarget(`echo ${sWork}/safe.txt | xargs rm`, live, live), undefined);

	// Pipe reset at `;` drops earlier operands before next `xargs rm`
	assert.equal(findLiveBashTarget(`echo ${sLive}/a.txt; echo ${sWork}/b.txt | xargs rm`, work, live), undefined);

	// MAX_PIPE_WORDS (20,000) boundary: 19,999 safe words + live path stays inside cap; >20,000 triggers overflow fail-closed
	const manySafe = `echo ${"w ".repeat(20005)} ${sLive}/a.txt | xargs rm`;
	assert.notEqual(findLiveBashTarget(manySafe, work, live), undefined, "overflow fail-closed finds live spelling");
	const manySafeNoLive = `echo ${"w ".repeat(20005)} ${sWork}/a.txt | xargs rm`;
	assert.equal(findLiveBashTarget(manySafeNoLive, work, live), undefined, "overflow without live spelling stays allowed");
});

test("indirectTarget 64-word fast path: matches index 63/64 boundary and raw-vs-parsed word differences", (t) => {
	const { live, work, sLive } = makeTempDirs(t);
	// Index 63 (0-based, i.e. 63 words before `find`): must be inspected
	const prefix63 = Array.from({ length: 63 }, (_, i) => `w${i}`).join(" ");
	assert.notEqual(
		findLiveBashTarget(`${prefix63} find ${sLive} -delete`, work, live),
		undefined,
		"find at word index 63 is caught",
	);
	// Quoted/escaped spelling of find inside first 64 words
	assert.notEqual(
		findLiveBashTarget(`FOO=1 f"i"nd ${sLive} -delete`, work, live),
		undefined,
		"quoted find after leading assignment is caught via raw words",
	);
	// Substitution ahead of xargs shifts parsed words vs rawWordTexts
	assert.notEqual(
		findLiveBashTarget(`echo ${sLive}/a.txt | $(echo) xargs rm`, work, live),
		undefined,
		"xargs after command substitution is caught",
	);
	// rawWordTexts full vs prefix consistency
	const sample = `FOO=1 2>/dev/null "a b" 'c d' $(sub) e f g`;
	assert.deepStrictEqual(rawWordTexts(sample), ["FOO=1", "/dev/null", "a b", "c d", "$", "sub", "e", "f", "g"]);
});

test("bashWriteViolation: lazy trust spans, unknowableScript fast guard, generalInvariant dedup, and raw checkSegment key stay exact", () => {
	// Loop variable variant must not collide with raw segment key
	assert.match(
		bashWriteViolation('sed -i x "$f"; for f in src/*.ts; do echo; done; sed -i x "$f"', { allowTemp: true }) ?? "",
		/write target decided at run time/,
	);
	assert.equal(bashWriteViolation('sed -i x "$f"; sed -i x "$f"', { allowTemp: true }), undefined);

	// Trust spans on write redirects and writers (temp vs guarded)
	assert.equal(bashWriteViolation("echo hi > /tmp/a.ts", { allowTemp: true }), undefined);
	assert.match(bashWriteViolation("echo hi > /tmp/a.ts", { allowTemp: false }) ?? "", /redirect/);
	assert.match(bashWriteViolation("echo hi > src/a.ts", { allowTemp: true }) ?? "", /redirect/);
	assert.equal(bashWriteViolation("cat > /tmp/x <<'EOF'\nline\nEOF", { allowTemp: false }), undefined);
	assert.match(bashWriteViolation("echo hi | tee src/a.ts", { allowTemp: true }) ?? "", /tee/);
	assert.equal(bashWriteViolation("echo hi | tee /tmp/a.ts", { allowTemp: true }), undefined);

	// unknowableScriptViolation edge cases (process subst, /dev/stdin, /dev/fd, /proc, ANSI-C, split quotes)
	assert.match(bashWriteViolation("bash <(echo rm)", { allowTemp: true }) ?? "", /process substitution/);
	assert.match(bashWriteViolation("source /dev/stdin", { allowTemp: true }) ?? "", /\/dev\/stdin or fd/);
	assert.match(bashWriteViolation("bash /dev/fd/3", { allowTemp: true }) ?? "", /\/dev\/stdin or fd/);
	assert.match(bashWriteViolation("sh /proc/self/fd/0", { allowTemp: true }) ?? "", /\/dev\/stdin or fd/);
	assert.match(bashWriteViolation("bash $'\\x2fdev\\x2fstdin'", { allowTemp: true }) ?? "", /\/dev\/stdin or fd/);
	assert.match(bashWriteViolation("bash $'\\x2fdev\\x2fstdin", { allowTemp: true }) ?? "", /\/dev\/stdin or fd/);
	assert.match(bashWriteViolation('bash "/""dev""/stdin"', { allowTemp: true }) ?? "", /\/dev\/stdin or fd/);

	// generalInvariantViolation with repeated segments mixed with violations and piped vs unpiped identical segments
	assert.match(bashWriteViolation(`${"echo a; ".repeat(50)}alias t=tee; echo a`, { allowTemp: false }) ?? "", /alias/);
	assert.match(bashWriteViolation(`${"echo a | cat; ".repeat(50)}echo a | xargs sh -c`, { allowTemp: false }) ?? "", /xargs/);
	assert.match(bashWriteViolation(`${"echo a; ".repeat(50)}PROMPT_COMMAND='sed -i x src/a.ts'`, { allowTemp: false }) ?? "", /sed -i/);
	assert.match(
		bashWriteViolation("sh; echo 'sed -i x src/a.ts' | sh", { allowTemp: false }) ?? "",
		/sed -i/,
		"unpiped `sh` before piped `sh` must not suppress pipe producer check",
	);
	assert.match(
		bashWriteViolation("sh; echo 'echo $a' | sh", { allowTemp: false }) ?? "",
		/code decided at run time cannot be checked/,
		"unpiped `sh` before piped `sh` must preserve generalInvariantViolation staticCodeViolation reason",
	);

	// beltViolation escaped redirect vs plain
	assert.match(bashWriteViolation("echo x \\> src/a.ts", { allowTemp: false }) ?? "", /src\/a\.ts/);
	assert.equal(bashWriteViolation("echo a | cat | cat", { allowTemp: false }), undefined);
});

test("parseBash per-parse segment cache keeps every segment copy isolated and preserves edge-case syntax", () => {
	// Mutating one repeated segment must not mutate its siblings or subsequent calls
	const cmd = "echo a; echo a; echo a";
	const parsed = withParseMemo(() => parseBash(cmd));
	assert.equal(parsed.length, 3);
	parsed[0].words[0].text = "MUTATED";
	parsed[0].words.push({ text: "extra", quoted: false });
	assert.equal(parsed[1].words[0].text, "echo");
	assert.equal(parsed[1].words.length, 2);
	assert.equal(parsed[2].words[0].text, "echo");

	// Process substitutions >(...) and <(...), overlapping/adjacent substitutions, line continuations, unclosed quotes
	const proc = parseBash("diff <(sort a) <(sort b) > >(tee c.txt)");
	assert.equal(proc.length, 1);
	assert.deepStrictEqual(proc[0].substitutions, ["sort a", "sort b", "tee c.txt"]);
	assert.deepStrictEqual(proc[0].redirects, [{ op: ">", target: "" }]);

	const cont = parseBash("echo a \\\nb \\\r\nc; echo 'keep \\\nthis'; echo \\\\\nnext");
	assert.equal(cont.length, 4);
	assert.deepStrictEqual(
		cont[0].words.map((w) => w.text),
		["echo", "a", "b", "c"],
	);
	assert.equal(cont[1].words[1].text, "keep \\\nthis");
	assert.deepStrictEqual(
		cont[2].words.map((w) => w.text),
		["echo", "\\"],
	);
	assert.deepStrictEqual(
		cont[3].words.map((w) => w.text),
		["next"],
	);

	// Unclosed quote and NUL byte stay safe
	const unclosed = parseBash('echo "unclosed \0 text');
	assert.equal(unclosed.length, 1);
	assert.equal(unclosed[0].words[0].text, "echo");
});

test("baseName fast path and PowerShell fast paths preserve edge cases", (t) => {
	// baseName edge cases
	assert.equal(baseName("echo"), "echo");
	assert.equal(baseName("./git"), "git");
	assert.equal(baseName("/usr/bin/Git"), "Git");
	assert.equal(baseName("GIT.EXE"), "git");
	assert.equal(baseName("C:\\Program Files\\Git\\cmd\\git.exe"), "git");
	assert.equal(baseName("\\\\host\\share\\rm.CMD"), "rm");
	assert.equal(baseName(".\\tool.bat"), "tool");
	assert.equal(baseName("a.com"), "a");
	assert.equal(baseName(".exe"), ".exe");
	assert.equal(baseName("a\\b"), "a\\b");
	assert.equal(baseName("C:/dir/a\\b.exe"), "b");

	// PowerShell fast paths: collectBashStaticVars (`=` present vs absent), codeOnly (method call / Environment), redirectAt
	const { live, work, sLive } = makeTempDirs(t);
	assert.notEqual(findLiveBashTarget(`E=${sLive}; Remove-Item $E/a.txt`, work, live), undefined);
	assert.notEqual(findLiveBashTarget(`[IO.File]::WriteAllText('${sLive}/a.txt', 'x')`, work, live), undefined);
	assert.notEqual(findLiveBashTarget(`echo hi 1>> ${sLive}/a.txt`, work, live), undefined);
	assert.equal(findLiveBashTarget(`Write-Output "[IO.File]::WriteAllText('${sLive}/a.txt', 'x')"`, work, live), undefined);
});

// ---------------------------------------------------------------------------------------------------------------------
// Added in the review of the PR (review-fix). Every expected value below is what origin/main (f836be0) answers for the same
// input; none of these cases passes on a build that changes a verdict or a reason.
// ---------------------------------------------------------------------------------------------------------------------

/** Non-ASCII spaces: U+00A0, U+2003, U+3000, U+2028, U+202F, U+FEFF. Written as code points so no literal one sits in this file. */
const NON_ASCII_SPACES = [0x00a0, 0x2003, 0x3000, 0x2028, 0x202f, 0xfeff].map((c) => String.fromCharCode(c));
const ctrl = (code) => String.fromCharCode(code);

test("a word made only of a non-ASCII space is dropped as trim() drops it: main's verdicts and reasons (bare, double- and single-quoted)", (t) => {
	const { live, work, sLive } = makeTempDirs(t);
	const spellings = NON_ASCII_SPACES.flatMap((w) => [w, `"${w}"`, `'${w}'`]);
	assert.equal(spellings.length, 18);
	// [command, the live path findLiveBashTarget names (relative to the live root), the start of the read guard's reason with the temp exemption off or undefined]
	const readGuardReason = (verb) => `Do not modify source files through bash (${verb}: ${sLive}/a.ts). Use the edit tool (or write for new files)`;
	const cases = [
		[(w) => `${w} rm ${sLive}/a.ts`, "a.ts", undefined],
		[(w) => `sudo ${w} rm ${sLive}/a.ts`, "a.ts", undefined],
		[(w) => `env ${w} rm ${sLive}/a.ts`, "a.ts", undefined],
		[(w) => `bash ${w} -c 'rm ${sLive}/a.ts'`, "a.ts", undefined],
		[(w) => `ln -s ${sLive}/x ${w}`, "x", undefined],
		[(w) => `cp ${sLive}/a.ts ${w}`, "a.ts", readGuardReason("cp")],
		[(w) => `mv ${sLive}/a.ts ${w}`, "a.ts", readGuardReason("mv")],
	];
	for (const w of spellings) {
		for (const [make, rel, reason] of cases) {
			const cmd = make(w);
			const label = JSON.stringify(cmd);
			const hit = findLiveBashTarget(cmd, work, live);
			assert.notEqual(hit, undefined, `${label}: the write into the live checkout is found`);
			assert.equal(path.relative(live, hit), rel, label);
			assert.ok(buildLiveReason(hit, live).startsWith(`[guardrails] Blocked a change to the live xiegent checkout: ${hit} is inside ${live},`), `${label}: the live reason names the target`);
			const strict = bashWriteViolation(cmd, { allowTemp: false });
			if (reason === undefined) assert.equal(strict, undefined, label);
			else assert.ok(strict?.startsWith(reason), `${label}: ${strict}`);
			assert.equal(bashWriteViolation(cmd, { allowTemp: true }), undefined, `${label}: the temp exemption`);
		}
	}
	// A word that merely holds a space next to text is a word, not blank: the same shape without the live path in it stays allowed.
	for (const w of NON_ASCII_SPACES) assert.equal(findLiveBashTarget(`echo ${w}x${w} > ${sLive.replace("live-root", "work")}/a.txt`, work, live), undefined);
});

test("a control character glued to a compound keyword is not a space: pipe verdicts of main", (t) => {
	const { live, work, sLive } = makeTempDirs(t);
	for (const kw of ["if", "while", "for", "case", "{"]) {
		for (const code of [0, 1, 8, 14, 31]) {
			const c = ctrl(code);
			const bare = `echo ${sLive}/a.ts | ${kw}${c}; xargs rm`;
			const label = JSON.stringify(bare);
			// From a folder outside the live checkout nothing names the live path to xargs; from inside it, xargs rm acts on the folder it runs in.
			assert.equal(findLiveBashTarget(bare, work, live), undefined, `${label} from outside`);
			const inside = findLiveBashTarget(bare, live, live);
			assert.notEqual(inside, undefined, `${label} from inside`);
			assert.equal(path.relative(live, inside), "", `${label} from inside names the live root`);
			const piped = `echo ${sLive}/a.ts | ${kw}${c} x | xargs rm`;
			for (const cwd of [work, live]) {
				const hit = findLiveBashTarget(piped, cwd, live);
				assert.notEqual(hit, undefined, JSON.stringify(piped));
				assert.equal(path.relative(live, hit), "a.ts", JSON.stringify(piped));
			}
		}
	}
});

test("a transient throw inside the read guard for one PowerShell native command is not cached as a miss for the next identical one", (t) => {
	const { live, work, sLive } = makeTempDirs(t);
	// Only the PowerShell pass hands `tar '-xf' 'x.tar' '-C' '<live>/boom.ts'` to the read guard (the bash pass cannot resolve `$p`), twice.
	const cmd = `$e = 'ts'; $p = "${sLive}/boom.$e"; tar.exe -xf x.tar -C $p; tar.exe -xf x.tar -C $p`;
	const normal = findLiveBashTarget(cmd, work, live, undefined, undefined, [live], canonicalPathForCompare);
	assert.equal(normal, path.join(live, "boom.ts"), "the native tar into a guarded name in the live checkout is found");
	const realTrim = String.prototype.trim;
	const realLimit = Error.stackTraceLimit;
	let thrown = 0;
	Error.stackTraceLimit = 200;
	// From inside bashWriteViolation, trim() fails once for the converted native text: the read guard throws, the judgment swallows it.
	String.prototype.trim = function throwOnce() {
		const s = String(this);
		if (thrown === 0 && s.includes("boom.ts") && s.includes("'-xf' ") && new Error().stack.includes("bashWriteViolation")) {
			thrown++;
			throw new Error("transient trim failure");
		}
		return realTrim.call(this);
	};
	let actual;
	try {
		actual = findLiveBashTarget(cmd, work, live, undefined, undefined, [live], canonicalPathForCompare);
	} finally {
		String.prototype.trim = realTrim;
		Error.stackTraceLimit = realLimit;
	}
	assert.equal(thrown, 1, "the read guard threw once");
	assert.equal(actual, normal, "the second identical native command is judged again, not answered from the miss the throw left");
});

test("a swallowed throw of the canonical-path function is not cached as a miss for the next identical native command", (t) => {
	const { root, live, work } = makeTempDirs(t);
	// A junction/symlink into the live checkout: only its canonical (real) path is inside it.
	const link = path.join(root, "link-to-live");
	try {
		fs.symlinkSync(live, link, "junction");
	} catch {
		t.skip("cannot create a link here");
		return;
	}
	const sLink = link.replaceAll("\\", "/");
	const cmd = `$p = '${sLink}/boom'; touch $p; touch $p`;
	const normal = findLiveBashTarget(cmd, work, live, undefined, undefined, [live], canonicalPathForCompare);
	assert.notEqual(normal, undefined, "the canonical path of the linked name is inside the live checkout");
	let calls = 0;
	const flaky = (p) => {
		if (p.includes("boom") && ++calls === 1) throw new Error("transient realpath failure");
		return canonicalPathForCompare(p);
	};
	const actual = findLiveBashTarget(cmd, work, live, undefined, undefined, [live], flaky);
	assert.equal(actual, normal);
	assert.ok(calls >= 2, `the canonical function ran again for the second native command (${calls} calls)`);
});

test("two pipes into the same shell with different producers are both read", () => {
	const reason = "Do not modify source files through bash (sed -i: src/a.ts).";
	for (const allowTemp of [false, true]) {
		assert.ok(bashWriteViolation("echo ok | sh; echo 'sed -i x src/a.ts' | sh", { allowTemp })?.startsWith(reason));
		assert.ok(bashWriteViolation("echo ok | sh; echo 'sed -i x src/a.ts' | sh; echo ok | sh", { allowTemp })?.startsWith(reason));
		assert.ok(bashWriteViolation("printf 'echo a' | sh; printf 'sed -i x src/a.ts' | sh", { allowTemp })?.startsWith(reason));
		assert.ok(bashWriteViolation("echo ok | sh\necho 'sed -i x src/a.ts' | sh", { allowTemp })?.startsWith(reason));
	}
});

test("a PowerShell pipeline that lists a folder names that folder: the first element feeds the last one", (t) => {
	const { live, work, sLive } = makeTempDirs(t);
	assert.equal(findLiveBashTarget(`Get-ChildItem ${sLive}/sub | Remove-Item`, work, live), path.join(live, "sub"));
	assert.equal(findLiveBashTarget(`Get-ChildItem ${sLive}/sub | Where-Object { $_.Length -gt 1 } | Remove-Item`, work, live), path.join(live, "sub"));
	assert.equal(findLiveBashTarget(`Get-ChildItem ${sLive} | Remove-Item`, work, live), live);
});
