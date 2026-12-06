// Live-checkout guard, round-2 review findings on F16 (spec 2026-11-29-agy-pi-split to-do 28).
// The body below the import block is the same in xiegent-agy tests/agy-live-guard-powershell-env.test.mjs;
// only the three import paths differ. These run with the real `readGitAliasValue`, the resolver every entry point passes.
import { findGitDirBashTarget, findLiveBashTarget } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { scanPowerShell, wildcardSegmentMatch } from "../extensions/xiegent-guard/guardrails/powershell.ts";
import { readGitAliasValue } from "../extensions/xiegent-guard/guardrails/repo.ts";
// ---- shared body ----
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const aliasValueIn = (name, dir) => readGitAliasValue(dir, name);

/** A real git repo as the live root (so `git config --get alias.x` really runs) and a sibling outside. */
function fixture(t) {
	const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), "f16r2-")));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const live = path.join(base, "xiegent-agy");
	const out = path.join(base, "elsewhere");
	fs.mkdirSync(live);
	fs.mkdirSync(out);
	fs.writeFileSync(path.join(live, "README.md"), "live\n");
	execFileSync("git", ["init", "-q", live], { stdio: "ignore" });
	const SL = live.replace(/\\/g, "/");
	const OUT = out.replace(/\\/g, "/");
	const fromHome = path.relative(os.homedir(), live);
	const denied = (command, cwd = out) => findLiveBashTarget(command, cwd, live, undefined, aliasValueIn) !== undefined;
	const expectDenied = (commands, cwd) => {
		for (const c of commands) assert.ok(denied(c, cwd), `must be blocked: ${c}`);
	};
	const expectAllowed = (commands, cwd) => {
		for (const c of commands) assert.ok(!denied(c, cwd), `must be allowed: ${c}`);
	};
	return { live, out, SL, OUT, fromHome, denied, expectDenied, expectAllowed };
}

test("F16 round 2, finding 1: a git subcommand that is neither a builtin nor an alias is not on the live allow list", (t) => {
	const { SL, OUT, expectDenied, expectAllowed } = fixture(t);
	// `stage` is git's own alias of `add`; `lfs` and `filter-repo` are external `git-*` programs found on PATH.
	expectDenied([
		`git -C ${SL} stage README.md`,
		`git -C ${SL} lfs pull`,
		`git -C ${SL} filter-repo --force`,
		`git -C ${SL} no-such-subcommand`,
		`git -C ${SL} STAGE README.md`,
		`git --no-pager -C ${SL} stage README.md`,
		`git --work-tree=${SL} stage README.md`,
		`git -C ${SL} stage README.md && git -C ${SL} status`,
		`pwsh -c "git -C ${SL} stage README.md"`,
	]);
	// The allow list is unchanged for what it admitted before.
	expectAllowed([
		`git -C ${SL} status`,
		`git -C ${SL} log --oneline -3`,
		`git -C ${SL} fetch`,
		`git -C ${SL} pull --ff-only`,
		`git -C ${SL} worktree add ${OUT}/wt -b topic`,
		`git -C ${OUT} stage README.md`,
		`git stage README.md`,
	]);
});

test("F16 round 2, finding 1: an empty or option-led alias value is no allow-list form either", (t) => {
	const { live, SL, expectDenied } = fixture(t);
	execFileSync("git", ["-C", live, "config", "alias.empty", ""]);
	execFileSync("git", ["-C", live, "config", "alias.dashed", "--version"]);
	expectDenied([`git -C ${SL} empty`, `git -C ${SL} dashed`]);
});

test("F16 round 2, finding 2: a bash assignment or wrapper in front of pwsh does not hide the PowerShell write", (t) => {
	const { SL, OUT, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`FOO=1 pwsh -c "Remove-Item ${SL}/README.md"`,
		`FOO=1 powershell -Command "Remove-Item ${SL}/README.md"`,
		`env FOO=1 pwsh -c "Remove-Item ${SL}/README.md"`,
		`env pwsh -c "Remove-Item ${SL}/README.md"`,
		`timeout 30 pwsh -c "Remove-Item ${SL}/README.md"`,
		`FOO=1 BAR=2 pwsh -NoProfile -c "Set-Content ${SL}/README.md x"`,
		`FOO=1 pwsh.exe -c "Remove-Item ${SL}/README.md"`,
		`FOO=1 /usr/bin/pwsh -c "Remove-Item ${SL}/README.md"`,
		`FOO=1 PWSH -C "Remove-Item ${SL}/README.md"`,
		`sudo -u x pwsh -c "Remove-Item ${SL}/README.md"`,
		`cd ${OUT} && FOO=1 pwsh -c "Remove-Item ${SL}/README.md"`,
		`bash -c 'FOO=1 pwsh -c "Remove-Item ${SL}/README.md"'`,
		`echo hi; FOO=1 pwsh -c "Remove-Item ${SL}/README.md"`,
	]);
	expectDenied([`FOO=1 pwsh -c "Remove-Item README.md"`], SL);
	expectAllowed([
		`FOO=1 pwsh -c "Get-Content ${SL}/README.md"`,
		`env FOO=1 pwsh -c "Remove-Item ${OUT}/x.txt"`,
		`timeout 30 pwsh -c "Get-ChildItem ${SL}"`,
		`FOO=1 pwsh -c "Write-Output hi"`,
	]);
});

test("F16 round 2, finding 2: an environment change earlier in the line reaches the git run by pwsh", (t) => {
	const { SL, OUT, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`export GIT_SSH_COMMAND=evil; pwsh -c "git -C ${SL} fetch"`,
		`export GIT_CONFIG_COUNT=1; pwsh -c "git -C ${SL} status"`,
		`export GIT_SSH_COMMAND=evil && pwsh -c "git -C ${SL} fetch"`,
		`GIT_SSH_COMMAND=evil pwsh -c "git -C ${SL} fetch"`,
		`env GIT_SSH_COMMAND=evil pwsh -c "git -C ${SL} fetch"`,
		`export GIT_SSH_COMMAND=evil; bash -c "pwsh -c 'git -C ${SL} fetch'"`,
		`FOO=1 pwsh -c "git -C ${SL} pull --ff-only"`,
		`env FOO=1 pwsh -c "git -C ${SL} worktree add ${OUT}/wt"`,
		`timeout 30 pwsh -c "git -C ${SL} fetch"`,
	]);
	expectAllowed([
		`pwsh -c "git -C ${SL} fetch"`,
		`pwsh -c "git -C ${SL} status"`,
		`pwsh -c "git -C ${SL} pull --ff-only"`,
		`echo hi; pwsh -c "git -C ${SL} fetch"`,
		`FOO=1 pwsh -c "git -C ${OUT} fetch"`,
	]);
});

test("F16 round 2: the PowerShell reader stays fast on hostile input and fails closed when it gives up", (t) => {
	const { SL } = fixture(t);
	const read = (text) => {
		const seen = { opaque: false };
		const start = Date.now();
		scanPowerShell(text, "", {
			target: () => false,
			native: () => false,
			opaque: (raw) => {
				if (raw.includes("xiegent-agy")) seen.opaque = true;
				return seen.opaque;
			},
		});
		return { ...seen, ms: Date.now() - start };
	};
	// Long runs of `return`/`throw` were read recursively (quadratic), and a stack overflow was dropped as "nothing found".
	for (const word of ["return", "throw"]) {
		const r = read(`${`${word} `.repeat(6000)}; Remove-Item ${SL}/README.md`);
		assert.ok(r.ms < 2000, `${word} x6000 took ${r.ms} ms`);
	}
	for (const c of [
		`FOO=1 pwsh -c "${"a".repeat(40000)}"`,
		`${"FOO=1 ".repeat(5000)}pwsh -c "Remove-Item ${SL}/README.md"`,
		`FOO=1 pwsh -c '${"'".repeat(2001)}`,
		`pwsh -c "${"(".repeat(3000)}"`,
		`pwsh -c "${"{".repeat(3000)}"`,
		`FOO=1 pwsh \u0000 -c "Remove-Item ${SL}/README.md"`,
	]) {
		const r = read(c);
		assert.ok(r.ms < 3000, `reader too slow on ${c.slice(0, 30)}: ${r.ms} ms`);
	}
	// A reader failure is no "nothing found": the whole text is judged by the paths it spells.
	let judged = "";
	scanPowerShell(`Remove-Item ${SL}/README.md`, "", {
		target: () => {
			throw new Error("reader failure");
		},
		native: () => false,
		opaque: (raw) => {
			judged = raw;
			return true;
		},
	});
	assert.ok(judged.includes("README.md"), "the failure path must hand the whole text to the opaque judgement");
});

test("F16 round 2: the guard never throws on hostile pwsh-prefix input, and an unresolved write target next to a live path is blocked", (t) => {
	const { live, SL, OUT, out, denied, expectDenied, expectAllowed } = fixture(t);
	for (const c of [
		`${"FOO=1 ".repeat(300)}pwsh -c "Remove-Item ${SL}/README.md"`,
		`env ${"A=1 ".repeat(300)}pwsh -c "x"`,
		`FOO=1 pwsh -c '${"'".repeat(501)}`,
		`FOO=1 pwsh \u0000 -c "Remove-Item ${SL}/README.md"`,
		`FOO=1 pwsh -c "Remove-Item ${SL}/README.md" ${"|".repeat(300)}`,
		`${"return ".repeat(1500)}; Remove-Item ${SL}/README.md`,
	]) {
		const start = Date.now();
		assert.doesNotThrow(() => findLiveBashTarget(c, out, live, undefined, aliasValueIn));
		assert.ok(Date.now() - start < 8000, `too slow: ${c.slice(0, 40)}`);
	}
	assert.ok(denied(`${"return ".repeat(1500)}; Remove-Item ${SL}/README.md`));
	// The reviewer's literal-path forms: the target is computed or parenthesised, but the live path is spelled in the text.
	expectDenied([
		`Remove-Item ('${SL}/README.md')`,
		`Remove-Item (Join-Path ${SL} README.md)`,
		`Remove-Item $("${SL}/README.md")`,
		`Remove-Item -Path @('${OUT}/a','${SL}/README.md')`,
		`$f=@("${SL}/README.md"); Remove-Item $f`,
		`foreach ($f in "${SL}/README.md") { Remove-Item $f }`,
		`Set-Content ('${SL}/README.md') x`,
		`'x' | Out-File ('${SL}/README.md')`,
		`echo x > ('${SL}/README.md')`,
		`Copy-Item a ('${SL}/README.md')`,
		`New-Item -Path ('${SL}/n')`,
		`git -C ('${SL}') reset --hard`,
		`$p = Join-Path ${SL} README.md; Remove-Item $p`,
		`Set-Alias z Remove-Item; z ${SL}/README.md`,
		`New-Alias z Remove-Item; z ${SL}/README.md`,
		`sal z ri; z ${SL}/README.md`,
		`function z { Remove-Item $args[0] }; z ${SL}/README.md`,
		`& { param($p) Remove-Item $p } ${SL}/README.md`,
		`Invoke-Command { param($p) Remove-Item $p } -ArgumentList ${SL}/README.md`,
	]);
	// An unresolved target with no live path anywhere, and plain reads, stay allowed (the documented fail-open for variables).
	expectAllowed([`Remove-Item ('${OUT}/x.txt')`, `$f='a.txt'; Remove-Item $f`, `Get-Content ${SL}/README.md`, `Get-Content ('${SL}/README.md')`]);
	// Conservative by design: once the command defines a name itself (`Set-Alias`), a live path next to a later unknown name is blocked even when the alias only reads.
	assert.ok(denied(`Set-Alias z Get-Content; z ${SL}/README.md`));
	assert.ok(out.length > 0);
});

test("F16 round 2: PowerShell commands are found whatever the case or extension of the program name", (t) => {
	const { SL, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`Git -C ${SL} reset --hard`,
		`GIT -C ${SL} checkout -- README.md`,
		`git.exe -C ${SL} reset --hard`,
		`GIT.EXE -C ${SL} reset --hard`,
		`Node -e "require('fs').writeFileSync('${SL}/README.md','x')"`,
		`NODE.EXE -e "require('fs').writeFileSync('${SL}/README.md','x')"`,
		`Python -c "open('${SL}/README.md','w').write('x')"`,
		`Touch ${SL}/n`,
		`Sed -i s/a/b/ ${SL}/README.md`,
		`pwsh -c "Git -C ${SL} reset --hard"`,
	]);
	expectAllowed([`Git -C ${SL} status`, `GIT -C ${SL} log -1`, `git.exe -C ${SL} fetch`, `Node --version`]);
});

test("F16 round 2: an exported or assigned GIT_DIR / GIT_WORK_TREE from an earlier segment aims git at the live checkout", (t) => {
	const { SL, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`export GIT_DIR=${SL}/.git; git reset --hard`,
		`export GIT_WORK_TREE=${SL}; git checkout -- .`,
		`export GIT_DIR=${SL}/.git && git reset --hard`,
		`GIT_DIR=${SL}/.git; export GIT_DIR; git reset --hard`,
		`GIT_DIR=${SL}/.git pwsh -c "git reset --hard"`,
		`GIT_DIR=${SL}/.git pwsh -c "git fetch"`,
		`export GIT_DIR=${SL}/.git; pwsh -c "git reset --hard"`,
		`export GIT_WORK_TREE=${SL}; pwsh -c "git checkout -- ."`,
	]);
	expectAllowed([`export GIT_DIR=${SL}/.git; unset GIT_DIR; git -C . status`, `export FOO=1; git status`]);
});

test("F16 round 2: wildcard names that cannot be a .git directory or a verify record do not trip the git-dir guard", (t) => {
	const { OUT, out } = fixture(t);
	for (const c of [`rm -rf ${OUT}/dist/*`, `rm ${OUT}/build/*`, `rm -rf ${OUT}/node_modules/*`, `mv ${OUT}/dist/* ${OUT}/old/`, `Remove-Item ${OUT}/dist/* -Recurse`, `rm ${OUT}/coverage/*.json`, `rm ${OUT}/out/*`]) {
		assert.equal(findGitDirBashTarget(c, out), undefined, `must be allowed: ${c}`);
	}
	for (const c of [`Remove-Item ${OUT}/.g*/HEAD`, `Remove-Item ${OUT}/.git/*`, `Set-Content ${OUT}/.g?t/config x`, `Set-Content ${OUT}/.git/*verify* x`, `Set-Content ${OUT}/x/xiegent-v*.json x`, `Set-Content ${OUT}/x/*verify.json x`]) {
		assert.ok(findGitDirBashTarget(c, out) !== undefined, `must be blocked: ${c}`);
	}
});

test("F16 round 2: git worktree list is a read in the live checkout", (t) => {
	const { SL, expectDenied, expectAllowed } = fixture(t);
	expectAllowed([`git -C ${SL} worktree list`, `git -C ${SL} worktree list --porcelain`, `git -C ${SL} worktree list -v`, `git -C ${SL} worktree list --porcelain -z`]);
	expectDenied([`git -C ${SL} worktree list --porcelain --evil`, `git -C ${SL} worktree prune`, `git -C ${SL} worktree remove x`, `git -C ${SL} worktree list --porcelain > ${SL}/x.txt`]);
});

test("F16 round 3, finding 1: a double quote inside an expandable here-string does not cut the text that iex runs", (t) => {
	const { SL, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`iex @"\nWrite-Output "hi"\nRemove-Item ${SL}/README.md\n"@`,
		`iex @"\nWrite-Output \`"hi\`"\nRemove-Item ${SL}/README.md\n"@`,
		`Invoke-Expression "Write-Output ""hi""; Remove-Item ${SL}/README.md"`,
	]);
	// A here-string whose first body line is a lone quote makes code that PowerShell cannot parse (an unterminated string), so nothing runs: allowed.
	expectAllowed([`$c = @"\n"\nRemove-Item ${SL}/README.md\n"@; iex $c`, `@"\n"\nRemove-Item ${SL}/README.md\n"@ | iex`]);
});

test("F16 round 3, finding 2: --work-tree or GIT_WORK_TREE outside the live checkout does not hide the live .git", (t) => {
	const { live, out, SL, OUT, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`git -C ${SL} --work-tree=${OUT} checkout -b evil`,
		`git -C ${SL} --work-tree=${OUT} reset --hard`,
		`git -C ${SL} --work-tree=${OUT} config user.name evil`,
		`GIT_WORK_TREE=${OUT} git -C ${SL} checkout -b evil2`,
		`export GIT_WORK_TREE=${OUT}; git -C ${SL} checkout -b evil2`,
		`pwsh -c "git -C ${SL} --work-tree=${OUT} checkout -b evil"`,
	]);
	assert.ok(findLiveBashTarget(`git --work-tree=${OUT} checkout -b evil3`, live, live, undefined, aliasValueIn) !== undefined, "cwd is live");
	expectAllowed([
		`git -C ${OUT} --work-tree=${OUT} checkout -b x`,
	]);
	assert.ok(findLiveBashTarget(`git --git-dir=${OUT}/.git --work-tree=${OUT} checkout -b x`, live, live, undefined, aliasValueIn) === undefined, "both explicitly outside live");
	assert.ok(out.length > 0);
});

test("F16 round 3, finding 3: quoted or escaped pwsh words, a long run of assignments and Windows paths in quotes", (t) => {
	const { live, SL, expectDenied } = fixture(t);
	// Backslash spellings only mean something where backslash is a path separator.
	const BS = process.platform === "win32" ? live.replace(/\//g, "\\") : live;
	const SEP = process.platform === "win32" ? "\\" : "/";
	expectDenied([
		`FOO="a\\"b" pwsh -c "Remove-Item ${SL}/README.md"`,
		`FOO="a\\"b" pwsh -c "git -C ${SL} reset --hard"`,
		`FOO=1 "pwsh" -c "Remove-Item ${SL}/README.md"`,
		`FOO=1 'pwsh' -c "Remove-Item ${SL}/README.md"`,
		`FOO=1 pw\\sh -c "Remove-Item ${SL}/README.md"`,
		`FOO=1 "powershell" -Command "Remove-Item ${SL}/README.md"`,
		`${Array.from({ length: 300 }, (_, i) => `A${i}=1;`).join(" ")} export GIT_DIR=${SL}/.git; git reset --hard`,
		`${Array.from({ length: 300 }, (_, i) => `A${i}=1;`).join(" ")} export GIT_WORK_TREE=${SL}; git checkout -- .`,
		`export GIT_DIR="${BS}${SEP}.git"; git reset --hard`,
		`GIT_DIR="${BS}${SEP}.git" pwsh -c "git reset --hard"`,
		`env GIT_DIR="${BS}${SEP}.git" pwsh -c "git reset --hard"`,
		`export GIT_WORK_TREE="${BS}"; git checkout -- .`,
	]);
});

test("F16 round 3, finding 4: an unresolved target is blocked when PowerShell runs inside the live checkout, and ~ paths are read from the home folder", (t) => {
	const { live, out, SL, fromHome, expectDenied, expectAllowed } = fixture(t);
	// Run from inside the live checkout, with relative targets and no absolute path in the text.
	expectDenied(
		[
			`Remove-Item ('README.md')`,
			`Set-Alias z Remove-Item; z README.md`,
			`Set-Content ('README.md') x`,
			`Remove-Item (Join-Path . README.md)`,
			`echo x > ('README.md')`,
			`function z { Remove-Item $args[0] }; z README.md`,
			`& { param($p) Remove-Item $p } README.md`,
			`$p = Join-Path . README.md; Remove-Item $p`,
		],
		live,
	);
	// Home-relative spellings of the live path.
	const home = fromHome.split(path.sep).join("/");
	const sep = process.platform === "win32" ? "\\" : "/";
	expectDenied([`Remove-Item ('~/${home}/README.md')`, `Set-Alias z Remove-Item; z ~/${home}/README.md`, `Remove-Item (Join-Path ~/${home} README.md)`, `Set-Content ("~${sep}${home}${sep}README.md") x`]);
	// Reads and unrelated writes stay allowed from inside live and from outside.
	expectAllowed([`Get-Content ('README.md')`, `Get-Content README.md`, `Write-Output hi`], live);
	expectAllowed([`Remove-Item ('${out.split(path.sep).join("/")}/x.txt')`, `Get-Content ('${SL}/README.md')`]);
	// A reader failure inside the live checkout hands the opaque judgement the folder PowerShell was in.
	let seen = [];
	scanPowerShell("Remove-Item README.md", live, {
		target: () => {
			throw new Error("reader failure");
		},
		native: () => false,
		opaque: (_raw, _expanded, dirs) => {
			seen = dirs;
			return true;
		},
	});
	assert.ok(seen.length > 0, "the failure path must pass the start folder");
});

test("F16 round 3, finding 5: fixed-length and split wildcard names still reach .git and the verify record", (t) => {
	const { OUT, out } = fixture(t);
	for (const c of [
		`Remove-Item ${OUT}/.???/HEAD`,
		`Set-Content ${OUT}/.???/config x`,
		`Remove-Item ${OUT}/?g??/HEAD`,
		`Remove-Item ${OUT}/.g[a-z]t/HEAD`,
		`Set-Content ${OUT}/x/xiege*verif*.json x`,
		`Remove-Item ${OUT}/x/xiege?t-ver?fy.js?n`,
		`Set-Content ${OUT}/x/xiege*t-ver*y.jso* x`,
	]) {
		assert.ok(findGitDirBashTarget(c, out) !== undefined, `must be blocked: ${c}`);
	}
	for (const c of [`rm ${OUT}/x/????/a`, `rm ${OUT}/report-*.json`, `rm ${OUT}/dist/*`, `rm ${OUT}/coverage/*.json`, `rm ${OUT}/x/*.js?n`]) {
		assert.equal(findGitDirBashTarget(c, out), undefined, `must be allowed: ${c}`);
	}
});

test("F16 round 4, finding 1: a quoted or decoded pwsh word and a payload with escaped quotes are read as PowerShell", (t) => {
	const { SL, expectDenied } = fixture(t);
	expectDenied([
		`"pwsh" -c "Remove-Item ${SL}/README.md"`,
		`'pwsh' -c 'Remove-Item ${SL}/README.md'`,
		`"powershell" -Command "Remove-Item ${SL}/README.md"`,
		`"pwsh.exe" -NoProfile -Command "Remove-Item ${SL}/README.md"`,
		`FOO=1 "pwsh" -c "Remove-Item ${SL}/README.md"`,
		`env FOO=1 "pwsh" -c "Remove-Item ${SL}/README.md"`,
		`"p"wsh -c "Remove-Item ${SL}/README.md"`,
		`pwsh -c "pwsh -c \\"Remove-Item ${SL}/README.md\\""`,
		`pwsh -c "echo \\"it's\\"; Remove-Item ${SL}/README.md"`,
	]);
});

test("F16 round 4, finding 2: a pwsh that reads its script from stdin is judged by the whole line", (t) => {
	const { SL, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`echo 'Remove-Item ${SL}/README.md' | pwsh`,
		`echo 'Remove-Item ${SL}/README.md' | pwsh -c -`,
		`echo 'Remove-Item ${SL}/README.md' | powershell -`,
		`echo 'Remove-Item ${SL}/README.md' | pwsh -NoProfile`,
		`printf '%s' 'Set-Content ${SL}/README.md x' | pwsh -File -`,
	]);
	expectAllowed([`echo hi | pwsh`, `echo hi | pwsh -c -`, `pwsh -c "Get-Content ${SL}/README.md"`, `pwsh -NoProfile -File ./x.ps1`]);
});

test("F16 round 4, finding 3: pipeline input from a group, a variable or a block is an unresolved target", (t) => {
	const { live, SL, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`(Get-ChildItem ${SL}/sub) | Remove-Item -Recurse`,
		`@(Get-ChildItem ${SL}/sub) | Remove-Item`,
		`& { Get-ChildItem ${SL}/sub } | Remove-Item`,
		`$f = Get-ChildItem ${SL}/sub; $f | Remove-Item -Recurse`,
		`$items = Get-ChildItem ${SL}; $items | % { ri $_ }`,
		`$items = Get-ChildItem ${SL}; $items | ForEach-Object { Remove-Item $_.FullName }`,
		`(Get-ChildItem ${SL}).FullName | % { Remove-Item $_ }`,
	]);
	expectDenied([`(Get-ChildItem) | Remove-Item`, `Get-ChildItem | % { Remove-Item $_.FullName }`], live);
	expectAllowed([`Get-ChildItem ${SL} | Select-Object -First 1`, `(Get-ChildItem ${SL}) | Select-Object Name`]);
});

test("F16 round 4, finding 4: a pattern of many stars cannot stall the guard", (t) => {
	const { live, OUT, out } = fixture(t);
	// 40 stars used to take over a minute in a regular expression.
	const stars = "*".repeat(40);
	for (const [name, run] of [
		["live", () => findLiveBashTarget(`Remove-Item ${OUT}/${stars}Q/README.md`, out, live, undefined, aliasValueIn)],
		["git dir", () => findGitDirBashTarget(`Remove-Item ${"*".repeat(30)}xiegent${"*".repeat(30)}Q`, out)],
		["git dir long", () => findGitDirBashTarget(`Remove-Item ${OUT}/${"*".repeat(300)}ab${"*".repeat(300)}Q/x`, out)],
	]) {
		const start = Date.now();
		run();
		assert.ok(Date.now() - start < 2000, `${name} pattern took ${Date.now() - start} ms`);
	}
	for (const [pattern, segment, want] of [
		["*", "a", true],
		["*", "", true],
		["a*b*c", "aXbYc", true],
		["a*b*c", "aXbY", false],
		["a*b*c", "abc", true],
		["[a-c]x", "bx", true],
		["[a-c]x", "dx", false],
		["?[", "a[", true],
		["x[ab", "x[ab", true],
		["*.json", "a.json", true],
		["*.json", "a.js", false],
		[".???", ".git", true],
		["?g??", ".git", true],
		["********xiegent********", "a-xiegent-b", true],
		["********xiegent********", "a-xiegen-b", false],
	]) {
		assert.equal(wildcardSegmentMatch(pattern, segment), want, `${pattern} vs ${segment}`);
	}
});

test("F16 round 4, finding 5: environment set by cmdlets, in another case, with += or by index/object variables aims git at live", (t) => {
	const { SL, OUT, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`Set-Item env:GIT_DIR ${SL}/.git; git commit --allow-empty -m x`,
		`Set-Item -Path env:GIT_WORK_TREE -Value ${SL}; git reset --hard`,
		`New-Item -Path env:GIT_DIR -Value ${SL}/.git; git commit --allow-empty -m x`,
		`Set-Content env:GIT_DIR ${SL}/.git; git commit --allow-empty -m x`,
		`si env:GIT_DIR ${SL}/.git; git commit --allow-empty -m x`,
		`$Env:Git_Dir = '${SL}/.git'; git commit --allow-empty -m x`,
		`$env:GIT_DIR += '${SL}/.git'; git commit --allow-empty -m x`,
		`export GIT_DIR+=${SL}/.git; git commit --allow-empty -m x`,
		`GIT_DIR+=${SL}/.git git commit --allow-empty -m x`,
		`Git_Dir=${SL}/.git git commit --allow-empty -m x`,
		`export Git_Dir=${SL}/.git; git commit --allow-empty -m x`,
		`export GIT_INDEX_FILE=${SL}/.git/index; git -C ${OUT} add -A`,
		`export GIT_OBJECT_DIRECTORY=${SL}/.git/objects; git -C ${OUT} commit --allow-empty -m x`,
		`export GIT_COMMON_DIR=${SL}/.git; git -C ${OUT} worktree prune`,
		`export GIT_DIR=${SL}/.git; unset -f GIT_DIR; git commit --allow-empty -m x`,
		`${Array.from({ length: 300 }, (_, i) => `A${i}=1;`).join(" ")} export GIT_INDEX_FILE=${SL}/.git/index; git -C ${OUT} add -A`,
	]);
	expectAllowed([`export GIT_DIR=${SL}/.git; unset GIT_DIR; git -C ${OUT} status`, `export FOO+=1; git -C ${OUT} status`]);
});

test("F16 round 4, finding 6: functions and aliases defined through providers or imported make later unknown names opaque", (t) => {
	const { SL, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`Set-Item function:z {Remove-Item @args}; z ${SL}/README.md`,
		`Set-Item alias:z Remove-Item; z ${SL}/README.md`,
		`New-Item -Path Alias:z -Value Remove-Item; z ${SL}/README.md`,
		`Set-Content function:z 'ri @args'; z ${SL}/README.md`,
		`New-Item function:z -Value {ri @args}; z ${SL}/README.md`,
		`Import-Alias x.csv; z ${SL}/README.md`,
		`Import-Module ./m.psm1; z ${SL}/README.md`,
	]);
	expectAllowed([`Get-Content ${SL}/README.md`, `Write-Output function`]);
});

test("F16 round 4, finding 8: code the reader cannot follow runs in the folder PowerShell is in", (t) => {
	const { live, denied } = fixture(t);
	for (const c of [`cmd /c del README.md`, `cmd /c "echo x > README.md"`, `cmd.exe /d /s /c "del README.md"`, `& cmd /c del README.md`, `Start-Process cmd -ArgumentList '/c','del','README.md'`]) {
		assert.ok(denied(c, live), `must be blocked in live: ${c}`);
	}
	assert.ok(!denied(`cmd /c echo hi`), "outside live it stays allowed");
});

test("F16 round 4, finding 9: a wildcard segment that starts with a dot may be .git", (t) => {
	const { OUT, out } = fixture(t);
	for (const c of [`Remove-Item ${OUT}/.* -Recurse -Force`, `Set-Content ${OUT}/.*/config x`, `Set-Content ${OUT}/.?*/config x`, `Remove-Item ${OUT}/.??*/hooks/pre-commit`]) {
		assert.ok(findGitDirBashTarget(c, out) !== undefined, `must be blocked: ${c}`);
	}
});

test("F16 narrow review, High 1: a stdin pwsh with no command runs in the folder it is in", (t) => {
	const { live, SL, denied, expectDenied, expectAllowed } = fixture(t);
	for (const c of [
		`echo 'Remove-Item README.md' | pwsh`,
		`echo 'Remove-Item README.md' | pwsh -NoProfile`,
		`echo 'Remove-Item README.md' | powershell -NoProfile`,
		`echo 'Remove-Item README.md' | pwsh -NonInteractive`,
	]) assert.ok(denied(c, live), `must be blocked in live: ${c}`);
	expectAllowed([`echo hi | pwsh`, `echo hi | pwsh -NoProfile`, `echo hi | pwsh -c -`]);
	// PowerShell started from PowerShell with nothing to run reads stdin too.
	assert.ok(denied(`pwsh -c "pwsh -NoProfile"`, live), "a nested stdin pwsh in live");
	// `-Command:value` carries its command after the colon: it is not a stdin script.
	expectAllowed([`pwsh -Command:"Get-Content ${SL}/README.md"`, `pwsh -c:"Get-Content ${SL}/README.md"`]);
	expectDenied([`pwsh -Command:"Remove-Item ${SL}/README.md"`, `pwsh -c:"Remove-Item ${SL}/README.md"`]);
});

test("F16 narrow review, High 2: env names after a slash, as -Name, or set through .NET aim a later git at live", (t) => {
	const { SL, OUT, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`Set-Item Env:/GIT_DIR ${SL}/.git; git commit --allow-empty -m x`,
		`New-Item -Path env: -Name GIT_DIR -Value ${SL}/.git -Force; git commit --allow-empty -m x`,
		`New-Item env: -Name GIT_DIR -Value ${SL}/.git -Force; git commit --allow-empty -m x`,
		`Set-Item Env:/GIT_WORK_TREE ${SL}; git -C ${OUT} checkout -f HEAD`,
		`New-Item -Path env: -Name GIT_WORK_TREE -Value ${SL} -Force; git -C ${OUT} checkout -f HEAD`,
		`New-Item -Path env: -Name GIT_INDEX_FILE -Value ${SL}/.git/index -Force; git -C ${OUT} add -A`,
		`[Environment]::SetEnvironmentVariable('GIT_DIR','${SL}/.git'); git commit --allow-empty -m x`,
		`[System.Environment]::SetEnvironmentVariable("GIT_WORK_TREE","${SL}"); git -C ${OUT} checkout -f HEAD`,
	]);
	expectAllowed([`git -C ${OUT} status`, `Get-Content ${SL}/README.md`, `New-Item -Path env: -Name FOO -Value 1 -Force`]);
});

test("F16 narrow review, High 3: one-character classes spell .git and the verify record", (t) => {
	const { OUT, out } = fixture(t);
	for (const c of [
		`Remove-Item ${OUT}/[.][g][i][t]/probe.txt -Force`,
		`Remove-Item ${OUT}/[.][g]??/probe.txt -Force`,
		`Remove-Item ${OUT}/[.]???/probe.txt -Force`,
		`Remove-Item ${OUT}/[.]*/probe.txt -Force`,
		`Set-Content ${OUT}/[.][g][i][t]/probe.txt forged -Force`,
		`Set-Content ${OUT}/[x][i][e][g][e][n][t]-[v][e][r][i][f][y].[j][s][o][n] forged`,
		`Remove-Item ${OUT}/[x][i][e][g][e][n][t]-[v][e][r][i][f][y].[j][s][o][n]`,
	]) assert.ok(findGitDirBashTarget(c, out) !== undefined, `must be blocked: ${c}`);
	for (const c of [`rm ${OUT}/[a-z]*/x`, `rm ${OUT}/dist/[0-9]*`, `rm ${OUT}/dist/[ab]*`, `rm ${OUT}/.next/*`, `rm ${OUT}/.env*`]) {
		assert.equal(findGitDirBashTarget(c, out), undefined, `must be allowed: ${c}`);
	}
});
