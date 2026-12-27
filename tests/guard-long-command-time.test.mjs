// Reading a long bash command must take time that grows with its length, not with its square
// (xiegent-agy issue #39: 10,000 characters took 3.6 s, 40,000 took about 53 s).
// The cases below come from xiegent-agy tests/agy-guard-long-command-time.test.mjs;
// the timing diagnostics and the entry-point test are specific to pi.
import { findGhPrMergeAutoBlock, findGhPrMergeBucketBlock, findGitDirBashTarget, findLiveBashTarget, windowsShellCommands } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { normalizeRealPath } from "../extensions/xiegent-guard/guardrails/repo.ts";
import { isReadOnlyBash } from "../extensions/xiegent-guard/gate/gate.ts";
import { bashWriteViolation } from "../extensions/xiegent-guard/reads/bash-guard.ts";
import { isPipeBefore } from "../extensions/shared/bash-analyze.ts";
import { parseBash } from "../extensions/shared/bash-parse.ts";
// ---- shared body ----
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";

const LIVE = process.platform === "win32" ? "C:/live/xiegent-agy" : "/live/xiegent-agy";
const CWD = process.platform === "win32" ? "C:/work" : "/work";
const rep = (text, size) => text.repeat(Math.max(1, Math.ceil(size / text.length)));

/** Command shapes of one size: a heredoc or a long generated command reaches these lengths in normal use. */
const SHAPES = {
	words: (n) => `echo ${rep("word ", n)}`,
	quotes: (n) => `echo ${rep(`"a b" 'c d' `, n)}`,
	heredoc: (n) => `cat > /tmp/x <<'EOF'\n${rep("line of text\n", n)}EOF`,
	pipes: (n) => `echo a ${rep("| cat ", n)}`,
	semis: (n) => rep("echo a; ", n),
	nested: (n) => `${"echo $(".repeat(40)}x${")".repeat(40)} ${rep("word ", n)}`,
};
/** More shapes, checked for growth only (some are slower by a constant factor, not by the square). */
const MORE_SHAPES = {
	pwshArg: (n) => `pwsh -c "${"a".repeat(n)}"`,
	pwshPipes: (n) => `pwsh -c "${rep("gci | ", n)}ri x"`,
	bashC: (n) => `bash -c '${rep("echo a; ", n)}'`,
	siblings: (n) => `echo ${rep("$(a) ", n)}`,
	backticks: (n) => `echo ${rep("`a` ", n)}`,
	andChain: (n) => `true ${rep("&& true ", n)}`,
	forLoops: (n) => rep("for f in a b; do echo $f; done; ", n),
	unquotedHeredoc: (n) => `cat <<EOF\n${rep("text $HOME more\n", n)}EOF`,
	// One re-interpreted code string per segment, and lines joined by a backslash-newline (their segment text is not in the command).
	shStrings: (n) => rep("sh -c 'echo a'; ", n),
	shWords: (n) => rep("bash a ", n),
	evalStrings: (n) => rep("eval 'echo a'; ", n),
	lineContinuations: (n) => rep("echo a \\\n", n),
	// One word of many pieces.
	gluedBraces: (n) => `echo ""${rep("{}", n)}`,
	// The word `case` many times, with no `cd` behind any of them.
	caseWords: (n) => rep("case x ", n),
};
const JUDGES = {
	bashWriteViolation: (c) => bashWriteViolation(c, { allowTemp: false }),
	isReadOnlyBash: (c) => isReadOnlyBash(c),
	findLiveBashTarget: (c) => findLiveBashTarget(c, CWD, LIVE),
	findGitDirBashTarget: (c) => findGitDirBashTarget(c, CWD),
};
// Emit observations even if a timing assertion fails, without printing between the paired runs.
function timingSamples(t) {
	const samples = [];
	t.after(() => {
		for (const sample of samples) t.diagnostic(`guard-timing ${JSON.stringify(sample)}`);
	});
	return {
		measure(judge, shape, fn, command, now = () => performance.now()) {
			const cpuStart = process.cpuUsage();
			const t0 = now();
			const result = fn(command);
			const ms = now() - t0;
			// CPU time is for this test process; it does not include child processes.
			const { user, system } = process.cpuUsage(cpuStart);
			samples.push({ judge, shape, chars: command.length, wallMs: ms, cpuMs: (user + system) / 1000 });
			return { result, ms };
		},
		assertComplete(expected) {
			assert.equal(samples.length, expected, "every timed invocation must have an observation");
			assert.ok(samples.every(({ chars, wallMs, cpuMs }) => Number.isInteger(chars) && Number.isFinite(wallMs) && Number.isFinite(cpuMs)),
				"every observation must include a numeric input size, wall time and CPU time");
		},
	};
}

const TIMED_PAIR_ROUNDS = 4;

/**
 * Measure both sizes in alternating rounds and keep the fastest run of each. Extra rounds give each size more chances
 * to run without a pause. Alternating also keeps load changes between the small and large runs from making a linear step
 * look quadratic (agy issue #88). The ratio limit and the floors are unchanged.
 */
function timedPair(measure, small, large) {
	let tSmall = Infinity;
	let tLarge = Infinity;
	for (let i = 0; i < TIMED_PAIR_ROUNDS; i++) {
		tSmall = Math.min(tSmall, measure(small).ms);
		tLarge = Math.min(tLarge, measure(large).ms);
	}
	return { tSmall, tLarge };
}

// How the timing tests tell a quadratic step from a loaded machine (xiegent-agy issue #39 and PR #58):
// - They never rely on an absolute time. The same shape is read at two sizes in the same test, n and 4n, and the test
//   checks how much longer the larger one takes. A load that slows one slows the other too.
// - Linear growth gives a ratio of about 4 (5.5 at most was measured under 30% outside load), quadratic growth about 16.
//   The limit 9 sits between them with room on both sides.
// - The small run is floored (RATIO_FLOOR_MS) so a very short baseline cannot inflate the ratio.
// - A generous absolute ceiling (PURE_CEILING_MS) only guards against a hang.
const GROWTH_FACTOR = 4;
const RATIO_LIMIT = 9;
const RATIO_FLOOR_MS = 30;
const PURE_CEILING_MS = 10000;

/** Asserts that the time grew by less than RATIO_LIMIT when the length grew by GROWTH_FACTOR. */
function assertLinear(label, tSmall, tLarge, floor = RATIO_FLOOR_MS) {
	const ratio = tLarge / Math.max(tSmall, floor);
	assert.ok(ratio < RATIO_LIMIT, `${label}: ${Math.round(tSmall)} ms at the small size, ${Math.round(tLarge)} ms at ${GROWTH_FACTOR}x the length (ratio ${ratio.toFixed(1)}, limit ${RATIO_LIMIT})`);
}

test("long command: time grows with the length, not with its square (4x the length stays far below 16x the time)", (t) => {
	const timing = timingSamples(t);
	// The judgements every hook runs first; the others share the same parser. The shapes are the six plain ones and the
	// five that were quadratic in a step of their own (re-interpreted strings, joined lines, sibling substitutions, for loops).
	const growth = { bashWriteViolation: JUDGES.bashWriteViolation, findLiveBashTarget: JUDGES.findLiveBashTarget };
	const growthShapes = { ...SHAPES, pwshArg: MORE_SHAPES.pwshArg, siblings: MORE_SHAPES.siblings, shStrings: MORE_SHAPES.shStrings, shWords: MORE_SHAPES.shWords, lineContinuations: MORE_SHAPES.lineContinuations, forLoops: MORE_SHAPES.forLoops, gluedBraces: MORE_SHAPES.gluedBraces, caseWords: MORE_SHAPES.caseWords };
	for (const [shape, make] of Object.entries(growthShapes)) {
		const small = make(20000);
		const large = make(20000 * GROWTH_FACTOR);
		for (const [name, judge] of Object.entries(growth)) {
			const { tSmall, tLarge } = timedPair((command) => timing.measure(name, shape, judge, command), small, large);
			assert.ok(tLarge < PURE_CEILING_MS, `${name} on ${shape} (${large.length} chars) took ${Math.round(tLarge)} ms`);
			assertLinear(`${name} on ${shape} (${small.length} and ${large.length} chars)`, tSmall, tLarge);
		}
	}
	timing.assertComplete(Object.keys(growthShapes).length * Object.keys(growth).length * TIMED_PAIR_ROUNDS * 2);
});

test("long command: a merge check reads many brace lists and brackets in time that grows with the length", (t) => {
	const timing = timingSamples(t);
	const shapes = { braceLists: "{a,b}", brackets: "((1" };
	for (const [shape, part] of Object.entries(shapes)) {
		const { tSmall, tLarge } = timedPair((command) => timing.measure("findGhPrMergeAutoBlock", shape, (c) => findGhPrMergeAutoBlock(c) ?? findGhPrMergeBucketBlock(c), command), `rm ${rep(part, 10000)}`, `rm ${rep(part, 10000 * GROWTH_FACTOR)}`);
		assert.ok(tLarge < PURE_CEILING_MS, `${shape}: ${Math.round(tLarge)} ms`);
		assertLinear(shape, tSmall, tLarge);
	}
	const merge = ["gh", "pr", "merge", "5", "--auto"].join(" ");
	assert.ok(findGhPrMergeAutoBlock(`${"(".repeat(600)}${merge}${")".repeat(600)}`), "too deep to read, with the words of a merge");
	timing.assertComplete(Object.keys(shapes).length * TIMED_PAIR_ROUNDS * 2);
});

test("long command: a merge behind many brace lists or brackets is refused, however its words are spelled", () => {
	const nested = (first, rest) => `${"{".repeat(65)}${first}${`,${rest}}`.repeat(65)}`;
	const brackets = `: '${"(".repeat(600)}'; `;
	for (const command of [
		`${["gh", "pr", "merge"].join(" ")} 5 ${nested("--auto", "--squash")}`,
		`gh pr ${nested("merge", "5")} --auto`,
		`gh pr m${nested("erge", "x")} --auto`,
		`${brackets}g\\h pr mer\\ge 5 --auto`,
		`${brackets}a=g; "$a"h pr merge 5 --auto`,
	]) {
		assert.ok(findGhPrMergeAutoBlock(command), command.slice(-60));
		assert.ok(findGhPrMergeBucketBlock(command), command.slice(-60));
	}
	for (const command of [`${brackets}git merge high`, `echo ${"(".repeat(600)}`]) assert.equal(findGhPrMergeAutoBlock(command) ?? findGhPrMergeBucketBlock(command), undefined, command.slice(-30));
});

test("long command: a code option on the next line is found whatever its length", () => {
	for (const letters of [1, 37, 38, 40, 400]) assert.ok(bashWriteViolation(`foo "bash\n-${"x".repeat(letters)}c echo a > f.ts"`), `${letters} letters`);
});

test("long command: a PowerShell script with writes to unknown paths takes time that grows with its length", (t) => {
	const timing = timingSamples(t);
	const shapes = {
		// Every write listed all file names of the script again.
		unresolvedWrites: (i) => `Set-Content "$dir/file${i}.ts" x\n`,
		// Every new value made a new text of the whole script, and each judge read it again.
		reassigned: (i) => `$i = ${i}; Set-Content "$dir/file$i.ts" x\n`,
		setLocation: (i) => `Set-Location d${i}; Set-Content "$dir/file${i}.ts" x\n`,
		assigned: (i) => `$r${i} = git status ${i}\n`,
		// Every method call read the whole script twice.
		methodCalls: (i) => `$list.Add("item ${i}", 1)\n`,
		replacedTexts: (i) => `$t${i} = "x"; $t${i} = $t${i}.Replace("a", "b")\n`,
	};
	// Each line goes one folder deeper: 100,000 characters took minutes against a folder that exists.
	let deep = "";
	for (let i = 0; deep.length < 100000; i++) deep += shapes.setLocation(i);
	const { ms } = timing.measure("findLiveBashTarget", "setLocation from a real folder", (c) => findLiveBashTarget(c, process.cwd(), LIVE, (raw, dir) => normalizeRealPath(path.resolve(dir, raw))), `pwsh -Command '${deep}'`);
	assert.ok(ms < PURE_CEILING_MS, `100,000 characters took ${Math.round(ms)} ms`);
	const make = (line, n) => {
		let script = "foreach ($f in $files) { Set-Content $f x }\n";
		for (let i = 0; script.length < n; i++) script += line(i);
		return `pwsh -Command '${script}'`;
	};
	// The answer of the call before is kept, so each run asks about a folder of its own.
	let run = 0;
	const judges = {
		findLiveBashTarget: JUDGES.findLiveBashTarget,
		findGitDirBashTarget: JUDGES.findGitDirBashTarget,
		windowsShellCommands: (c) => windowsShellCommands(c, `${CWD}/${run++}`),
	};
	for (const [shape, line] of Object.entries(shapes)) {
		const [small, large] = [make(line, 10000), make(line, 10000 * GROWTH_FACTOR)];
		for (const [name, judge] of Object.entries(judges)) {
			const { tSmall, tLarge } = timedPair((command) => timing.measure(name, shape, judge, command), small, large);
			t.diagnostic(`${name} on ${shape}: ${Math.round(tSmall)} and ${Math.round(tLarge)} ms`);
			assert.ok(tLarge < PURE_CEILING_MS, `${name} on ${shape} took ${Math.round(tLarge)} ms`);
			assertLinear(`${name} on ${shape} (${small.length} and ${large.length} chars)`, tSmall, tLarge);
		}
	}
	// A value that holds itself twice doubled with every line: 30 lines ran out of memory.
	for (const line of ['foreach ($f in $x) { Set-Content "$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)$(a)" + $f x }\n', '$a = "$a $(f $a)"; Set-Content $a x\n', "$a = Join-Path $a 'b'; Set-Content $a x\n", "$a += $a + $a; Set-Content $a x\n", '$b = "x$b$b"; $a = f $b; Set-Content $a x\n']) {
		for (const [name, judge] of Object.entries(judges)) {
			const { ms } = timing.measure(name, line, judge, `pwsh -Command '${line.replaceAll("'", "'\\''").repeat(300)}'`);
			assert.ok(ms < PURE_CEILING_MS, `${name} on ${line.trim()} took ${Math.round(ms)} ms`);
		}
	}
	// Each step back leaves two folders possible, so the list doubled: 22 lines took more than a minute, in bash too.
	for (const script of ["cd p# && npm test; cd -\n", "pwsh -Command 'Set-Location p#; npm test; Set-Location -'\n", "cd /d p# && npm test\n"].map((line) => Array.from({ length: 40 }, (_, i) => line.replace("#", i)).join(""))) {
		const joined = script.startsWith("pwsh") ? `pwsh -Command '${script.replaceAll("pwsh -Command '", "").replaceAll("'\n", "\n")}'` : script;
		for (const [name, judge] of Object.entries(judges)) {
			const { ms } = timing.measure(name, script.slice(0, 40), judge, joined);
			assert.ok(ms < PURE_CEILING_MS, `${name} on ${script.slice(0, 40)} took ${Math.round(ms)} ms`);
		}
	}
	const listed = windowsShellCommands(make(shapes.unresolvedWrites, 40000), CWD).length;
	assert.ok(listed > 50 && listed < 2000, `${listed} commands listed`);
});

test("long command: 40,000 and 100,000 characters are judged by every judgement without a hang (generous ceiling)", (t) => {
	const timing = timingSamples(t);
	for (const [shape, make] of Object.entries(SHAPES)) {
		for (const size of [40000, 100000]) {
			const command = make(size);
			assert.ok(command.length >= size, `${shape}: command is ${command.length} long`);
			for (const [name, judge] of Object.entries({ bashWriteViolation: JUDGES.bashWriteViolation, findLiveBashTarget: JUDGES.findLiveBashTarget })) {
				const { ms } = timing.measure(name, shape, judge, command);
				assert.ok(ms < PURE_CEILING_MS, `${name} on ${shape} (${command.length} chars) took ${Math.round(ms)} ms`);
			}
		}
	}
	timing.assertComplete(Object.keys(SHAPES).length * 2 * 2);
});

test("long command: the verdicts are the ones a short command gets (nothing is skipped above a length)", () => {
	const dir = process.platform === "win32" ? "C:/work/dist" : "/work/dist";
	const write = (n) => `${rep("echo a && ", n)}echo x > ${LIVE}/README.md`;
	for (const size of [100, 3000, 40000, 100000]) {
		assert.ok(findLiveBashTarget(write(size), CWD, LIVE) !== undefined, `a write to live at the end of ${size} characters is found`);
		assert.equal(findLiveBashTarget(`${rep("echo a && ", size)}echo x > ${dir}/a.txt`, CWD, LIVE), undefined, `a write outside live after ${size} characters stays allowed`);
		assert.equal(isReadOnlyBash(`${rep("echo a; ", size)}rm -rf x`), false, `a write at the end of ${size} characters is not read-only`);
		assert.equal(isReadOnlyBash(`echo a ${rep("| cat ", size)}`), true, `a long read-only pipe of ${size} characters stays read-only`);
	}
	// A guarded write hidden behind many segments, a for-variable loop and a pipe: the fixes keep each earlier segment's effect.
	for (const size of [200, 40000]) {
		const loop = `${rep("echo a; ", size)}for f in src/*.ts; do sed -i x "$f"; done`;
		assert.ok(bashWriteViolation(loop, { allowTemp: false }) !== undefined, `a loop-variable write after ${size} characters is found`);
		const piped = `${rep("echo a | cat; ", size)}echo 'rm x' | bash -c 'sed -i x src/a.ts'`;
		assert.ok(bashWriteViolation(piped, { allowTemp: false }) !== undefined, `a write through a shell after ${size} characters is found`);
	}
});

test("long command: isPipeBefore gives the answers of a fresh scan for every segment, cached or not", () => {
	/** The scan as it was before the offsets were kept per parse. */
	const reference = (command, segments, idx) => {
		if (idx <= 0) return false;
		let pos = 0;
		const offsets = [];
		for (const seg of segments) {
			const at = seg.raw === "" ? -1 : command.indexOf(seg.raw, pos);
			offsets.push(at);
			if (at >= 0) pos = at + seg.raw.length;
		}
		const prev = segments[idx - 1];
		const prevAt = offsets[idx - 1];
		const at = offsets[idx];
		if (prev !== undefined && prevAt >= 0 && at >= 0) {
			const between = command.slice(prevAt + prev.raw.length, at).trim();
			return between === "|" || between === "|&";
		}
		return /\|[^;|&\n]*\b(?:sh|bash|zsh|dash|ksh)\b/.test(command);
	};
	const commands = [
		"a | b | c; d && e | f",
		"echo a |& cat | tee x; ls",
		"cat <<EOF | bash\nrm x\nEOF",
		"for f in a b; do echo $f | cat; done; echo x | sh",
		"a;; | b",
		"echo '|' | cat; echo \"x | y\"",
		rep("echo a | cat; ", 3000),
		rep("a && b | c || d; ", 2000),
		`${rep("true; ", 500)}echo p | sh`,
		"a | | b",
		" | a",
	];
	for (const command of commands) {
		const segments = parseBash(command);
		for (let round = 0; round < 2; round++) {
			for (let idx = 0; idx < segments.length; idx++) {
				assert.equal(isPipeBefore(command, segments, idx), reference(command, segments, idx), `${command.slice(0, 40)} idx ${idx} round ${round}`);
			}
		}
		// A different command with the same segments array must not reuse the cached offsets.
		// A different command with the same segments array must not reuse the cached offsets: the prefix moves every start.
		const other = `echo zz; ${command}`;
		for (let idx = 0; idx < segments.length; idx++) assert.equal(isPipeBefore(other, segments, idx), reference(other, segments, idx));
	}
});



// ---- entry point (pi): the real guardrails extension ----
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The handler runs in this process, so its ratio floor is lower than the hook process of the agy test; the ceiling only guards a hang.
const HANDLER_CEILING_MS = 30000;
const HANDLER_RATIO_FLOOR_MS = 100;

test("pi guardrails extension: 4x the command length takes far less than 16x the time, and a long write to live is still denied", async (t) => {
	const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
	const indexModule = await import(pathToFileURL(path.join(repo, "extensions", "xiegent-guard", "guardrails", "index.ts")).href);
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "guardrails-longcmd-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const live = path.join(root, "xiegent");
	const out = path.join(root, "elsewhere");
	fs.mkdirSync(live);
	fs.mkdirSync(out);
	fs.writeFileSync(path.join(live, "package.json"), JSON.stringify({ name: "xiegent", version: "0.0.0" }));
	fs.writeFileSync(path.join(live, "README.md"), "live" + String.fromCharCode(10));
	for (const args of [["init", "-b", "main", "-q"], ["add", "-A"], ["commit", "-qm", "initial"]]) {
		const git = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: live, encoding: "utf8", windowsHide: true });
		assert.equal(git.status, 0, `git ${args.join(" ")}: ${git.stderr}`);
	}
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: () => {},
	};
	indexModule.guardrailsExtension({ liveRoot: live })(pi);
	const timing = timingSamples(t);
	const handle = (command) => handlers.tool_call[0]({ toolName: "bash", input: { command }, toolCallId: "c1" }, { cwd: out })?.block === true;
	const callOnce = (shape, command) => {
		const { result: block, ms } = timing.measure("tool_call", shape, handle, command, Date.now);
		return { block, ms };
	};
	// The faster of two runs, so a pause of the machine does not decide.
	const call = (command) => {
		let best;
		for (let i = 0; i < 2; i++) {
			const run = callOnce("denyLive", command);
			if (best === undefined || run.ms < best.ms) best = run;
		}
		return best;
	};
	// The small and the large command interleaved (small, large, small, large), the faster run of each kept: one load window for both.
	const callPair = (shape, smallCommand, largeCommand) => {
		let small;
		let large;
		for (let i = 0; i < 2; i++) {
			const s = callOnce(shape, smallCommand);
			if (small === undefined || s.ms < small.ms) small = s;
			const l = callOnce(shape, largeCommand);
			if (large === undefined || l.ms < large.ms) large = l;
		}
		return { small, large };
	};
	const target = out.split(path.sep).join("/");
	for (const [shape, make] of [
		["words", (n) => SHAPES.words(n)],
		["heredoc", (n) => `cat > ${target}/x <<'EOF'\n${rep("line of text\n", n)}EOF`],
		["pipes", (n) => SHAPES.pipes(n)],
	]) {
		const { small, large } = callPair(shape, make(10000), make(40000));
		assert.equal(small.block, false, `${shape}: a harmless command must be allowed`);
		assert.equal(large.block, false, `${shape}: a harmless command must be allowed`);
		assert.ok(large.ms < HANDLER_CEILING_MS, `${shape}: the extension took ${large.ms} ms`);
		assertLinear(`${shape} through the extension`, small.ms, large.ms, HANDLER_RATIO_FLOOR_MS);
	}
	const liveFile = live.split(path.sep).join("/");
	assert.equal(call(`Remove-Item ${liveFile}/README.md`).block, true);
	const long = call(`${rep("echo a && ", 40000)}Remove-Item ${liveFile}/README.md`);
	assert.equal(long.block, true);
	assert.ok(long.ms < HANDLER_CEILING_MS, `the long denial took ${long.ms} ms`);
	timing.assertComplete(3 * 4 + 2 * 2);
});
