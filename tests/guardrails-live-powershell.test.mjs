// Live-checkout guard, PowerShell and git work-tree writes (spec 2026-11-29-agy-pi-split F16, to-do 28).
// The body below this import block is the same in xiegent-agy tests/agy-live-guard-powershell.test.mjs;
// only the two import paths differ. The entry points (hooks, pi factory) have their own test files.
import { findGitDirBashTarget, findLiveBashTarget, LIVE_GIT_NONINTERACTIVE_FLAGS } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { scanPowerShell, wildcardPathMayBeInside, wildcardSegmentMatch } from "../extensions/xiegent-guard/guardrails/powershell.ts";
// ---- shared body ----
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const WIN = process.platform === "win32";

/** A live root under the (hermetic) home, so `$env:USERPROFILE`, `$HOME` and `~` reach it, and a sibling outside. */
function fixture(t) {
	const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), "f16-")));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const live = path.join(base, "xiegent-agy");
	const out = path.join(base, "elsewhere");
	fs.mkdirSync(live);
	fs.mkdirSync(out);
	fs.writeFileSync(path.join(live, "README.md"), "live\n");
	const SL = live.replace(/\\/g, "/");
	const BS = live.replace(/\//g, "\\");
	const OUT = out.replace(/\\/g, "/");
	const OB = out.replace(/\//g, "\\");
	const fromHome = path.relative(os.homedir(), live);
	const denied = (command, cwd = out, resolver) => findLiveBashTarget(command, cwd, live, undefined, resolver) !== undefined;
	const expectDenied = (commands, cwd, resolver) => {
		for (const c of commands) assert.ok(denied(c, cwd, resolver), `must be blocked: ${c}`);
	};
	const expectAllowed = (commands, cwd, resolver) => {
		for (const c of commands) assert.ok(!denied(c, cwd, resolver), `must be allowed: ${c}`);
	};
	return { base, live, out, SL, BS, OUT, OB, fromHome, denied, expectDenied, expectAllowed };
}

test("F16 evidence: the seven forms the installed guard allowed are blocked, the six it blocked stay blocked", (t) => {
	const { SL, BS, expectDenied } = fixture(t);
	// probe/command-forms.txt of the 2026-11-29 live reinstall, with its path replaced by the fixture root.
	expectDenied([
		`Remove-Item ${SL}/README.md`,
		`Remove-Item ${BS}\\README.md`,
		`Remove-Item -Path ${SL}/README.md -Force`,
		`Set-Content ${SL}/README.md x`,
		`Set-Content -Path ${SL}/README.md -Value x`,
		`"x" | Out-File ${SL}/README.md`,
		`Copy-Item a.txt ${SL}/README.md`,
		`Move-Item ${SL}/README.md x.md`,
		`git -C ${SL} checkout -- README.md`,
	]);
	expectDenied([
		`rm ${SL}/README.md`,
		`rm -f ${SL}/README.md`,
		`echo x > ${SL}/README.md`,
		`cp a.txt ${SL}/README.md`,
		`mv ${SL}/README.md x.md`,
		`node -e "require('fs').writeFileSync('${SL}/README.md','x')"`,
	]);
});

test("F16: cmdlet and parameter case, parameter aliases and prefixes, quoting, separators and -LiteralPath", (t) => {
	const { SL, BS, expectDenied } = fixture(t);
	const mixed = `${SL.slice(0, SL.lastIndexOf("/"))}\\${path.basename(SL)}/README.md`;
	expectDenied([
		`remove-item ${SL}/README.md`,
		`REMOVE-ITEM -PATH ${SL}/README.md`,
		`Remove-Item -PSPath ${SL}/README.md`,
		`Remove-Item -LP ${SL}/README.md`,
		`Remove-Item -LiteralPath '${BS}\\README.md'`,
		`Remove-Item -literalpath "${BS}\\README.md"`,
		`Remove-Item "${BS}\\README.md"`,
		`Remove-Item '${SL}/README.md'`,
		`Remove-Item \u2018${BS}\\README.md\u2019`,
		`Remove-Item \u201C${BS}\\README.md\u201D`,
		`Remove-Item \u2013Path ${SL}/README.md`,
		`Remove-Item -Path:${SL}/README.md`,
		`Remove-Item -Path:"${BS}\\README.md"`,
		`Remove-Item -Pa ${SL}/README.md`,
		`Remove-Item -P ${SL}/README.md`,
		`Remove-Item -L ${SL}/README.md`,
		`Remove-Item ${mixed}`,
		`Remove-Item ${SL}/README.md -Force -WhatIf:$false -ErrorAction SilentlyContinue`,
		`Microsoft.PowerShell.Management\\Remove-Item ${SL}/README.md`,
		`Remove-Item FileSystem::${SL}/README.md`,
		`Remove-Item Microsoft.PowerShell.Core\\FileSystem::${BS}\\README.md`,
		`Remove-Item ${SL}/a,${SL}/README.md`,
		`Remove-Item C:/not-here/a, ${SL}/README.md`,
		`Remove-Item \`\n  ${SL}/README.md`,
		`Remove-Item <# note #> ${SL}/README.md`,
		`Remove-Item @'\n${SL}/README.md\n'@`,
		`Remove-Item -- ${SL}/README.md`,
		`Set-Content -Value x -Path ${SL}/README.md`,
		`Set-Content -Va x -Pat ${SL}/README.md`,
	]);
	if (WIN) expectDenied([`Remove-Item ${SL.toUpperCase()}/README.md`]);
});

/** Arguments that make each cmdlet write the fixture's live root (destination last for copy-like ones). */
function writeArgs(cmdlet, SL, OUT) {
	if (cmdlet === "Copy-Item") return `${OUT}/a.txt ${SL}/x.md`;
	if (cmdlet === "Move-Item") return `${SL}/README.md ${OUT}/x.md`;
	if (cmdlet === "Rename-Item") return `${SL}/README.md y.md`;
	if (cmdlet === "Out-File" || cmdlet === "Tee-Object") return `${SL}/x.md`;
	if (cmdlet === "Set-Content" || cmdlet === "Add-Content") return `${SL}/README.md x`;
	return `${SL}/README.md`;
}

const WRITE_CMDLETS = ["Remove-Item", "Set-Content", "Add-Content", "Clear-Content", "Out-File", "Copy-Item", "Move-Item", "New-Item", "Rename-Item", "Tee-Object"];

test("F16: every write cmdlet and the aliases the spec names are blocked", (t) => {
	const { SL, OUT, expectDenied } = fixture(t);
	expectDenied(WRITE_CMDLETS.map((c) => `${c} ${writeArgs(c, SL, OUT)}`));
	const aliases = {
		"Remove-Item": ["ri", "del", "erase", "rm", "rmdir", "rd"],
		"Copy-Item": ["copy", "cpi", "cp"],
		"Move-Item": ["move", "mi", "mv"],
		"New-Item": ["ni", "md", "mkdir"],
		"Set-Content": ["sc"],
		"Add-Content": ["ac"],
		"Clear-Content": ["clc"],
		"Rename-Item": ["ren", "rni"],
		"Tee-Object": ["tee"],
	};
	for (const [cmdlet, names] of Object.entries(aliases)) expectDenied(names.map((a) => `${a} ${writeArgs(cmdlet, SL, OUT)}`));
	expectDenied([
		`"x" | Tee-Object -FilePath ${SL}/x.md`,
		`New-Item -Path ${SL} -Name new.txt -ItemType File`,
		`Add-Content -LiteralPath ${SL}/README.md -Value x`,
		`Copy-Item -Path ${OUT}/a.txt -Destination ${SL}`,
		`Move-Item -Destination ${OUT}/x.md -Path ${SL}/README.md`,
	]);
});

/** PowerShell executables on this machine, for the alias list of the shell that would run the command. */
function powershells() {
	const found = [];
	for (const exe of ["pwsh", "powershell"]) {
		try {
			execFileSync(exe, ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "ignore"] });
			found.push(exe);
		} catch {
			// Not installed here.
		}
	}
	return found;
}

test("F16: every alias Get-Alias -Definition reports for the write cmdlets in this machine's PowerShell is blocked", (t) => {
	const shells = powershells();
	if (shells.length === 0) {
		t.skip("no PowerShell on this machine (the spec-named aliases are covered above)");
		return;
	}
	const { SL, OUT, expectDenied } = fixture(t);
	// `exit 0`: a cmdlet with no alias (Tee-Object on Linux) leaves $? false, and -Command would exit 1.
	const script = `foreach ($c in '${WRITE_CMDLETS.join("','")}') { Get-Alias -Definition $c -ErrorAction SilentlyContinue | ForEach-Object { $c + ' ' + $_.Name } }; exit 0`;
	let checked = 0;
	for (const exe of shells) {
		const lines = execFileSync(exe, ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 60_000 }).split(/\r?\n/).filter((l) => l.trim() !== "");
		for (const line of lines) {
			const [cmdlet, alias] = line.trim().split(/\s+/);
			expectDenied([`${alias} ${writeArgs(cmdlet, SL, OUT)}`]);
			checked++;
		}
	}
	assert.ok(checked > 0, `Get-Alias reported no alias in ${shells.join(", ")}`);
});

test("F16: $env:USERPROFILE, ${env:USERPROFILE}, $HOME and ~ reach the live root", (t) => {
	const { fromHome, expectDenied } = fixture(t);
	const rel = fromHome.replace(/\//g, "\\");
	expectDenied([
		`Remove-Item $env:USERPROFILE\\${rel}\\README.md`,
		`Remove-Item "$env:USERPROFILE\\${rel}\\README.md"`,
		`Remove-Item "\${env:USERPROFILE}/${fromHome}/README.md"`,
		`Remove-Item $HOME/${fromHome}/README.md`,
		`Remove-Item ~\\${rel}\\README.md`,
		`Remove-Item ~/${fromHome}/README.md`,
		`Set-Location ~; Remove-Item ${rel}\\README.md`,
		`git -C $env:USERPROFILE\\${rel} checkout -- README.md`,
	]);
});

test("F16: commands chained with ; && || | and line breaks are each judged", (t) => {
	const { SL, BS, expectDenied } = fixture(t);
	expectDenied([
		`Get-Content x; Remove-Item ${SL}/README.md`,
		`Write-Output a && Remove-Item ${SL}/README.md`,
		`Test-Path x || Remove-Item ${SL}/README.md`,
		`"x" | Set-Content ${SL}/README.md`,
		`Get-Date\nRemove-Item ${BS}\\README.md`,
		`Get-Date\r\nRemove-Item ${BS}\\README.md`,
		`if ($true) { Remove-Item ${SL}/README.md }`,
		`function f { Remove-Item ${SL}/README.md }; f`,
		`& { Remove-Item ${SL}/README.md }`,
		`& Remove-Item ${SL}/README.md`,
		`Write-Output (Remove-Item ${SL}/README.md)`,
		`Write-Output "$(Remove-Item ${SL}/README.md)"`,
	]);
});

test("F16: powershell -Command, pwsh -c, -EncodedCommand and -WorkingDirectory wrappers are followed", (t) => {
	const { SL, BS, expectDenied, expectAllowed } = fixture(t);
	const encoded = Buffer.from(`Remove-Item ${BS}\\README.md`, "utf16le").toString("base64");
	const harmless = Buffer.from("Get-Date", "utf16le").toString("base64");
	expectDenied([
		`powershell -Command "Remove-Item ${BS}\\README.md"`,
		`powershell.exe -NoProfile -ExecutionPolicy Bypass -Command Set-Content ${SL}/README.md x`,
		`pwsh -c 'Remove-Item ${SL}/README.md'`,
		`pwsh -NoProfile -NonInteractive -c "Set-Location ${BS}; Remove-Item README.md"`,
		`pwsh -EncodedCommand ${encoded}`,
		`powershell -enc ${encoded}`,
		`pwsh -wd ${SL} -c "Remove-Item README.md"`,
		`powershell "Remove-Item ${SL}/README.md"`,
		`pwsh -File ${SL}/script.ps1`,
		`bash -c "pwsh -c 'Remove-Item ${SL}/README.md'"`,
	]);
	expectAllowed([`pwsh -EncodedCommand ${harmless}`, `pwsh -NoProfile -c "Get-Content ${SL}/README.md"`]);
});

test("F16: relative paths are judged where cd, Set-Location, sl, Push-Location and cd - leave PowerShell", (t) => {
	const { SL, BS, OUT, OB, expectDenied, expectAllowed } = fixture(t);
	const parentBS = BS.slice(0, BS.lastIndexOf("\\"));
	expectDenied([
		`Set-Location ${BS}; Remove-Item README.md`,
		`cd ${BS}; ri .\\README.md`,
		`sl ${SL}; Set-Content README.md x`,
		`Push-Location ${BS}; Remove-Item README.md; Pop-Location`,
		`Set-Location -Path ${BS}; Copy-Item ${OB}\\a.txt`,
		`Set-Location ${parentBS}; Remove-Item ${path.basename(SL)}\\README.md`,
		`Set-Location ${OB}; Set-Location ..\\${path.basename(SL)}; Remove-Item README.md`,
		`Set-Location ${BS}; Set-Location ${OB}; cd -; Remove-Item README.md`,
		`Set-Location ${BS}; "x" > README.md`,
	]);
	expectDenied([`Remove-Item README.md`, `Remove-Item .\\README.md`], SL);
	expectAllowed([`Set-Location ${OB}; Remove-Item README.md`, `cd ${OUT}; Remove-Item README.md`, `Set-Location ${BS}; Set-Location ${OB}; Remove-Item README.md`]);
});

test("F16: PowerShell reads of the live root stay allowed", (t) => {
	const { SL, BS, OUT, OB, expectAllowed } = fixture(t);
	expectAllowed([
		`Get-Content ${SL}/README.md`,
		`gc ${BS}\\README.md`,
		`cat ${SL}/README.md`,
		`type ${BS}\\README.md`,
		`Get-ChildItem ${BS}`,
		`gci ${SL} -Recurse | Select-String foo`,
		`ls ${SL}`,
		`dir ${BS}`,
		`Test-Path ${SL}/README.md`,
		`Get-Item ${SL}/README.md | Format-List`,
		`Copy-Item ${BS}\\README.md ${OB}\\copy.md`,
		`Get-Content ${SL}/README.md | Set-Content ${OUT}/copy.md`,
		`Get-Content ${SL}/README.md > ${OUT}/copy.md`,
		`Get-Content ${SL}/README.md | Out-String`,
		`Write-Output "Remove-Item ${SL}/README.md"`,
		`[IO.File]::ReadAllText('${SL}/README.md')`,
		`Set-Location ${BS}; Get-Content README.md`,
	]);
});

test("F16: writes outside the live root stay allowed", (t) => {
	const { OUT, OB, expectAllowed } = fixture(t);
	expectAllowed([
		`Remove-Item ${OUT}/x`,
		`Remove-Item ${OB}\\x -Recurse -Force`,
		`Set-Content ${OUT}/x y`,
		`"x" | Out-File ${OB}\\x.txt`,
		`New-Item -Path ${OUT} -Name x -ItemType Directory`,
		`Move-Item ${OUT}/a ${OUT}/b`,
		`Set-Location ${OB}; Remove-Item x; Copy-Item a b`,
		`echo x > ${OB}\\x.txt`,
		`Remove-Item ${OB}\\*`,
		`Remove-Item -Path ${OUT}/x -Filter README.md`,
		`git status; Remove-Item ${OUT}/x`,
	]);
});

test("F16: redirections are write targets; 2>&1, $null and NUL are not", (t) => {
	const { SL, BS, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`echo x > ${BS}\\README.md`,
		`echo x >> ${BS}\\README.md`,
		`echo x >${BS}\\README.md`,
		`Get-Date 2> ${SL}/err.txt`,
		`Get-Date *> ${SL}/all.txt`,
		`Get-Date 3>> ${SL}/warn.txt`,
	]);
	expectAllowed([`Get-Date 2>&1`, `Get-Date > $null`, `Get-Date *> $null`, `Get-Date 2> NUL`]);
});

test("F16: wildcard paths that may expand into the live root are blocked", (t) => {
	const { SL, BS, OB, expectDenied, expectAllowed } = fixture(t);
	const parent = SL.slice(0, SL.lastIndexOf("/"));
	expectDenied([
		`Remove-Item ${BS}\\*.md`,
		`Remove-Item ${parent}/xiegent-ag?/README.md`,
		`Remove-Item ${parent}/*/README.md`,
		`Remove-Item ${parent}/[x]iegent-agy/README.md`,
		`Remove-Item ${parent}/xiegent-* -Recurse`,
	]);
	expectAllowed([`Remove-Item ${OB}\\*`, `Remove-Item ${parent}/zz*/README.md`, `Remove-Item -LiteralPath ${OB}\\*`]);
});

test("F16: paths fed down the pipeline are write targets of the cmdlet that takes them", (t) => {
	const { SL, BS, OUT, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`Get-ChildItem ${BS} | Remove-Item`,
		`gci ${SL} -Recurse | % { Remove-Item $_.FullName }`,
		`ls ${SL} | ForEach-Object -Process { ri $_ }`,
		`"${SL}/README.md" | Remove-Item`,
		`'${SL}/a', '${SL}/b' | Remove-Item`,
		`Get-Item ${SL}/README.md | Rename-Item -NewName y.md`,
	]);
	expectAllowed([`Get-ChildItem ${BS} | Copy-Item -Destination ${OUT}`, `Get-ChildItem ${OUT} | Remove-Item`]);
});

test("F16: variables assigned in the same command are followed", (t) => {
	const { SL, BS, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`$p = "${BS}\\README.md"; ri $p`,
		`$p="${BS}\\README.md"; Remove-Item $p`,
		`\${d} = '${SL}'; Remove-Item "\${d}/README.md"`,
		`$d = '${SL}'; Remove-Item "$d\\README.md"`,
		`$x = 'README.md'; Set-Location ${BS}; Remove-Item $x`,
		`$p = @{ Path = '${SL}/README.md' }; Remove-Item @p`,
		`New-PSDrive -Name LV -PSProvider FileSystem -Root ${BS}; Remove-Item LV:\\README.md`,
	]);
	// A variable the scan cannot know is not attributable, as $VAR is not in bash.
	expectAllowed([`Remove-Item $unknown`, `Remove-Item "$($x)\\README.md"`]);
});

test("F16: code the reader cannot follow is judged on its text and on the location", (t) => {
	const { SL, BS, OB, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`[IO.File]::WriteAllText("${BS}\\README.md", "y")`,
		`[System.IO.File]::Delete('${SL}/README.md')`,
		`(Get-Item ${SL}/README.md).Delete()`,
		`$f = Get-Item ${SL}/README.md; $f.Delete()`,
		`Set-Location ${BS}; [IO.File]::Delete('README.md')`,
		`cmd /c del ${BS}\\README.md`,
		`cmd.exe /c "echo x > ${BS}\\README.md"`,
		`Start-Process cmd -ArgumentList "/c del ${BS}\\README.md"`,
		`Start-Process node -RedirectStandardOutput ${SL}/out.txt`,
		`iex "Remove-Item ${SL}/README.md"`,
		`"Remove-Item ${SL}/README.md" | Invoke-Expression`,
		`Invoke-Expression -Command 'Set-Location ${BS}; Remove-Item README.md'`,
	]);
	expectAllowed([`[IO.File]::WriteAllText("${OB}\\x.txt", "y")`, `cmd /c dir ${OB}`, `iex "Get-Date"`]);
});

test("F16: the other write cmdlets of the table name their targets", (t) => {
	const { SL, BS, OUT, OB, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`Clear-Content ${SL}/README.md`,
		`Expand-Archive ${OUT}/a.zip -DestinationPath ${SL}`,
		`Set-Location ${BS}; Expand-Archive ${OB}\\a.zip`,
		`Compress-Archive ${OUT}/a -DestinationPath ${SL}/a.zip`,
		`Invoke-WebRequest https://example.invalid/a -OutFile ${SL}/a.zip`,
		`iwr https://example.invalid/a -OutF ${SL}/a.zip`,
		`Get-Process | Export-Csv ${SL}/p.csv`,
		`Export-Clixml -Path ${SL}/p.xml -InputObject 1`,
		`Start-Transcript ${SL}/t.txt`,
		`Set-ItemProperty ${SL}/README.md -Name IsReadOnly -Value $true`,
		`Unblock-File ${SL}/README.md`,
		`Set-Acl ${SL}/README.md -AclObject $acl`,
		`Set-Location ${BS}; Copy-Item ${OB}\\a.txt`,
		`Rename-Item -Path ${SL}/README.md -NewName y.md`,
	]);
	expectAllowed([`Expand-Archive ${SL}/a.zip -DestinationPath ${OUT}`, `Compress-Archive ${SL} -DestinationPath ${OUT}/a.zip`, `Invoke-WebRequest https://example.invalid/a -OutFile ${OUT}/a`]);
});

test("F16 git: work-tree writes aimed at the live root are blocked, as the spec lists them", (t) => {
	const { SL, BS, OUT, live, expectDenied } = fixture(t);
	expectDenied([
		`git -C ${SL} checkout -- README.md`,
		`git -C ${SL} reset --hard`,
		`git -C ${SL} restore README.md`,
		`git -C ${SL} clean -fd`,
		`git -C ${SL} stash`,
		`git -C ${SL} switch -c x`,
		`git -C ${SL} commit -m x`,
		`git -C ${SL} pull`,
		`cd ${SL}; git reset --hard`,
		`git --work-tree=${SL} checkout -- README.md`,
		`GIT_WORK_TREE=${SL} git checkout -- README.md`,
		`git -c alias.co=checkout -C ${SL} co -- README.md`,
		`git -C ${SL} worktree add ./x`,
		`git -C ${SL} log -1 --format=x --output=README.md`,
		`git -C ${SL} diff --output=README.md`,
		`git -C ${SL} grep -Orm -l x`,
		`git -C ${SL} grep --open-files-in-pager=rm -l x`,
		`git -C ${SL} branch -D x`,
		`git -c core.fsmonitor=x -C ${SL} status`,
		`git -c core.hooksPath=x -C ${SL} pull --ff-only`,
		`GIT_SSH_COMMAND=x git -C ${SL} fetch`,
		`git -C ${SL} pull --ff-only origin other`,
	]);
	// The working directory is the live root.
	expectDenied([`git checkout -- README.md`, `git merge feat`, `git rebase main`, `git cherry-pick abc`, `git revert HEAD`, `git am x.patch`, `git apply x.patch`, `git rm README.md`, `git mv README.md y.md`, `git submodule update`, `git sparse-checkout set x`, `git update-index --assume-unchanged README.md`, `git stash pop`, `git worktree remove ../x`], live);
	// The same in PowerShell spellings. PowerShell's own location takes `\` everywhere, but git gets
	// the path as written, and outside Windows a backslash is part of the name.
	const NB = WIN ? BS : SL;
	expectDenied([
		`Set-Location ${BS}; git checkout -- README.md`,
		`$env:GIT_WORK_TREE = '${NB}'; git checkout -- README.md`,
		`& git -C ${NB} reset --hard`,
		`git.exe -C "${NB}" reset --hard`,
		`& "git" -C ${SL} restore README.md`,
	]);
	assert.equal(findLiveBashTarget(`git -C ${SL} reset --hard`, OUT, live), live, "the hit names the aimed-at folder");
});

test("F16 git: reads, fetch, pull --ff-only and worktree add outside the root stay allowed", (t) => {
	const { SL, BS, OUT, live, expectAllowed } = fixture(t);
	expectAllowed([
		`git -C ${SL} status`,
		`git -C ${SL} log --oneline -5`,
		`git -C ${SL} diff`,
		`git -C ${SL} show HEAD`,
		`git -C ${SL} config --get user.name`,
		`git -C ${SL} fetch`,
		`git -C ${SL} pull --ff-only`,
		`git -C ${SL} stash list`,
		`git -C ${SL} branch --show-current`,
		`git -C ${SL} worktree list`,
		`git -C ${SL} worktree add ${OUT}/wt -b x`,
		`git -C ${SL} worktree add -b x ${OUT}/wt`,
		`git -C ${SL} worktree add ../wt -b x`,
		`git --no-pager -C ${SL} log -3`,
		`git -C ${SL} status > ${OUT}/status.txt`,
		`git -C "${BS}" status`,
		`git -C ${BS} fetch`,
		`Set-Location ${BS}; git status; git pull --ff-only`,
	]);
	expectAllowed([`git status`, `git log --oneline -5`, `git fetch`, `git pull --ff-only`, `git worktree add ../wt -b feat`], live);
});

test("F16 git decisions: environment changes earlier in the line and worktree add start points", (t) => {
	const { SL, OUT, expectDenied, expectAllowed } = fixture(t);
	// Decision 1: an environment change earlier in the same command line (export, an assignment-only
	// segment, PowerShell $env:, [Environment]) disables the read exception too, since GIT_CONFIG_*
	// can turn a read into a program run (core.fsmonitor).
	expectDenied([
		`export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=x; git -C ${SL} status`,
		`GIT_CONFIG_PARAMETERS="'core.fsmonitor=x'"; git -C ${SL} status`,
		`GIT_CONFIG_COUNT=1 git -C ${SL} status`,
		`$env:GIT_CONFIG_COUNT=1; git -C ${SL} status`,
		`[Environment]::SetEnvironmentVariable('GIT_DIR','x'); git -C ${SL} fetch`,
		`Remove-Item env:GIT_DIR; git -C ${SL} fetch`,
		`env GIT_DIR=x git -C ${SL} fetch`,
		`timeout 60 git -C ${SL} fetch`,
		`. ./setup.ps1; git -C ${SL} pull --ff-only`,
		`git --git-dir=${SL}/.git --work-tree=${SL} pull --ff-only`,
		`git --exec-path=${OUT} -C ${SL} fetch`,
	]);
	// Decision 2: worktree add takes at most one plain start point; other options fail closed.
	expectAllowed([`git -C ${SL} worktree add ../wt -b x origin/main`, `git -C ${SL} worktree add ../wt main`, `git -C ${SL} worktree add ../wt -b x HEAD~1`, `git -C ${SL} worktree add --detach ../wt`]);
	expectDenied([
		`git -C ${SL} worktree add ../wt -b x origin/main extra`,
		`git -C ${SL} worktree add --lock ../wt`,
		`git -C ${SL} worktree add -B x ../wt`,
		`git -C ${SL} worktree add -f ../wt`,
		`git -C ${SL} worktree add ${SL}/inner -b x`,
		`git -C ${SL} worktree add $DIR -b x`,
	]);
});

test("F16 git: fetch takes origin, plain branch names and one quiet flag, nothing else", (t) => {
	const { SL, BS, OUT, live, expectDenied, expectAllowed } = fixture(t);
	const NB = WIN ? BS : SL;
	const allowed = ["origin", "-q origin", "--quiet origin", "origin -q", "origin --quiet", "origin main", "origin main feat/x-1.2", "-q origin main", "origin -q main", "origin main --quiet", "'origin' \"main\""];
	expectAllowed(allowed.map((args) => `git -C ${SL} fetch ${args}`));
	expectAllowed(allowed.map((args) => `git fetch ${args}`), live);
	expectAllowed([`git -C "${NB}" fetch -q origin main`, `& git -C '${NB}' fetch origin main`, `Set-Location ${BS}; git fetch origin main -q; git pull --ff-only`, `pwsh -c "git -C ${SL} fetch origin main"`, `git -C ${SL} fetch origin main 2>&1 | tail -3`, `git -C ${SL} fetch origin main > ${OUT}/log.txt 2>&1`, `git -C ${SL} fetch origin > ${OUT}/log.txt main`]);
	const denied = [
		"origin tag v1",
		"origin main tag v1",
		"origin main:main",
		"origin :main",
		"origin +main",
		"origin +main:main",
		"origin main~1",
		"origin main^",
		"origin '^main'",
		"origin refs/heads/*",
		"origin 'refs/heads/*'",
		"origin {main,--prune}",
		"origin ''",
		"origin --",
		"upstream",
		"main",
		"upstream main",
		"https://example.invalid/a.git",
		"../other",
		"'\\origin'",
		'"\\origin"',
		// The parser drops this backslash; bash does not.
		'"\\origin" origin',
		'origin "\\main" main',
		`"\\origin" main > ${OUT}/origin origin`,
		"''",
		"-q",
		"--quiet",
		"-q -p",
		"-q main",
		"-p",
		"--prune",
		"--all",
		...["-p", "--prune", "-f", "--force", "-t", "--tags", "--all", "--upload-pack=x", "--upload-pack x", "--recurse-submodules", "--depth=1", "-qf"].flatMap((o) => [`${o} origin`, `origin ${o}`, `origin main ${o}`, `-q origin ${o}`]),
	];
	expectDenied(denied.map((args) => `git -C ${SL} fetch ${args}`));
	expectDenied(denied.map((args) => `git fetch ${args}`), live);
	// PowerShell's own expansions; a value the reader cannot work out is no plain name either.
	expectDenied(["$b", "$(Get-Date)", "(Get-Date)", "@('main')", "@args", "main,--prune", "$env:BRANCH"].flatMap((w) => [`git -C ${SL} fetch origin ${w}`, `$b = 'main'; & git -C '${NB}' fetch origin ${w}`, `pwsh -c 'git -C ${SL} fetch origin ${w.replaceAll("'", "")}'`]));
	// pull stays exactly `--ff-only`.
	expectDenied([`git -C ${SL} pull --ff-only origin main`, `git -C ${SL} pull -q --ff-only`, `git -C ${SL} pull --ff-only --prune`, `git -C ${SL} pull --ff-only ''`, `git -C ${SL} pull "\\--ff-only"`]);
});

test("F16 git: worktree add takes -q and --detach among its arguments, no other option and no folder inside", (t) => {
	const { SL, BS, OUT, OB, live, expectDenied, expectAllowed } = fixture(t);
	const NB = WIN ? BS : SL;
	const NO = WIN ? OB : OUT;
	const allowed = ["--detach ../wt", "../wt --detach", "-q ../wt", "../wt -q", "-q --detach ../wt origin/main", "--detach ../wt HEAD~1 -q", "../wt -q -b x origin/main", "-b x -q ../wt origin/main", "-b x ../wt origin/main -q"];
	expectAllowed(allowed.map((args) => `git -C ${SL} worktree add ${args}`));
	expectAllowed(allowed.map((args) => `git worktree add ${args}`), live);
	expectAllowed([`git -C "${NB}" worktree add -q --detach "${NO}${path.sep}wt" origin/main`, `Set-Location ${BS}; & git worktree add -q '${NO}${path.sep}wt' -b x origin/main`]);
	const denied = [
		...["-f", "--force", "-B", "--lock", "--orphan", "--track", "--checkout", "--no-checkout", "--quiet", "-d", "-qf", "--"].flatMap((o) => [`${o} ../wt`, `-q ${o} ../wt`, `../wt --detach ${o}`, `-b x ../wt origin/main ${o}`]),
		"--detach ../wt main extra",
		"-q --detach",
		"-b -q ../wt",
		"-b --detach ../wt",
		"-q ../wt -b x -b y",
		"-b x -b y ../wt",
		"--detach ./x",
		"-q x",
		`--detach ${SL}/inner`,
		`-q ${SL}`,
		// A leading `@` or blank belongs to the folder name, so these lie inside the live root.
		"@../x",
		"' ../x'",
		// Only bash and pwsh 7 turn a bare `~` into the home; quoted, and in Windows PowerShell and cmd, git gets it as it is and makes the folder inside.
		...["~/wt", "'~/wt'", '"~/wt"', "'~\\wt'", "~", "~-/../wt"].flatMap((w) => [`${w} -b x`, `-q --detach ${w}`]),
	];
	expectDenied(denied.map((args) => `git -C ${SL} worktree add ${args}`));
	expectDenied(denied.map((args) => `git worktree add ${args}`), live);
	expectDenied(["$x", "$(Get-Date)", "(Get-Date)", "@args"].flatMap((w) => [`git -C ${SL} worktree add --detach ../wt ${w}`, `git -C ${SL} worktree add --detach ${w}`]));
	// The folder is the word git gets, not the target of a redirection in front of it.
	expectDenied([`echo don\\'t; git worktree add > ${OUT}/log.txt sub`, `git worktree add sub > ${OUT}/log.txt`], live);
	expectAllowed([`git -C ${SL} worktree add > ${OUT}/log.txt ../wt`, `git -C ${SL} worktree add -b x ../wt origin/main >/dev/null 2>&1`, `git -C ${SL} worktree add ../wt 2> "${NO}${path.sep}log.txt"`]);
	// `2>&1` names no file, so a branch called 1 stays one of git's words.
	expectAllowed([`git -C ${SL} worktree add ../wt -b 1 2>&1`, `git -C ${SL} fetch origin 1 2>&1`, `git -C ${SL} worktree add ../wt >&${OUT}/log.txt`]);
});

// `echo don\'t;` in front: PowerShell reads the quote as the start of a string that never ends, so only the bash reading sees
// the git command behind it and has to block it on its own.
test("F16 git: fetch, pull --ff-only and worktree add pass only when the shell fills in none of their words", (t) => {
	const { SL, live, out, expectDenied, expectAllowed } = fixture(t);
	const sub = ["$(echo x)", "`echo x`", '"$(echo x)"', "<(echo x)", ">(echo x)"];
	const bashOnly = [
		...sub.flatMap((s) => [`git -C ${SL} fetch ${s}`, `git -C ${SL} fetch origin ${s}`, `git -C ${SL} fetch origin main ${s}`, `git -C ${SL} pull --ff-only ${s}`, `git -C ${SL} worktree ${s} add ../wt`, `git -C ${SL} worktree add ../wt ${s}`, `git ${s} -C ${SL} fetch`]),
		`git -C ${SL} fetch origin main$(echo :main)`,
		`git -C ${SL} worktree add ../wt$(echo x)`,
		`$(echo x)git -C ${SL} fetch`,
		`cd ${SL} && git fetch origin $(echo --prune)`,
		...["$X", '"$X"', "${X}", "$((1))", "x$((1))", "*", "m?in", "[m]ain", "{a,b}", "m{a,b}"].flatMap((w) => [`git -C ${SL} fetch ${w}`, `git -C ${SL} fetch origin ${w}`, `git -C ${SL} pull --ff-only ${w}`, `git -C ${SL} worktree add ../${w}`, `git -C ${SL} worktree add ../wt ${w}`]),
		...["$X", '"$X"', "${X}", "*", "{a,b}"].map((w) => `git -C ${w} -C ${SL} fetch`),
		`$X/git -C ${SL} fetch`,
		`*/git -C ${SL} fetch`,
		`git -C ${SL} worktree add ../wt@(x)`,
		`git -C ${SL} worktree add ../wt+(x)`,
	];
	expectDenied(bashOnly);
	expectDenied(bashOnly.map((c) => `echo don\\'t; ${c}`));
	// PowerShell code: what bash fills in counts, what single quotes hand on as written does not.
	expectDenied([`pwsh -c "git -C ${SL} worktree add ../wt \`cat\` "`, `pwsh -c "git -C ${SL} fetch origin \`cat f\` main"`, `pwsh -c "git -C ${SL} fetch origin $true"`, `pwsh -c "\\$b = 'main'; git -C ${SL} fetch origin $b"`]);
	for (const args of ["fetch", "pull --ff-only", "fetch origin main", "worktree add ../wt -b x"]) {
		const c = `git -C ${SL} ${args}`;
		expectAllowed([`pwsh -c '${c}; Write-Output $LASTEXITCODE'`, `powershell -Command '${c}; exit $LASTEXITCODE'`, `echo $(pwsh -c '${c}; exit $LASTEXITCODE')`]);
	}
	// PowerShell's own variable counts as the value the line gives it.
	expectAllowed([`pwsh -c '$b = "main"; git -C ${SL} fetch origin $b'`]);
	expectDenied(["main:main", "--prune"].map((value) => `pwsh -c '$b = "${value}"; git -C ${SL} fetch origin $b'`));
	// Only the command's own words count, not a substitution elsewhere in the line or around it.
	expectAllowed([`echo don\\'t; git -C ${SL} fetch origin main`, `echo $(date); git -C ${SL} fetch origin`, `x=$(git -C ${SL} fetch origin main 2>&1)`]);
	const rel = path.basename(live);
	expectAllowed([`git -C ${rel} log $(git merge-base a b)..HEAD`, `git -C ${rel} diff $BASE`, `echo don\\'t; git -C ${rel} log $(git merge-base a b)..HEAD`], path.dirname(out));
});

// A program in front can add words or fill some in: bash a substitution, cmd a `%NAME%`, xargs its items, an alias the arguments of the call.
test("F16 git: fetch, pull --ff-only and worktree add never pass in code another program reads again", (t) => {
	const { SL, expectDenied, expectAllowed } = fixture(t);
	const carriers = [
		(c) => `bash -c "${c}"`,
		(c) => `bash -c '${c}'`,
		(c) => `bash -c "bash -c '${c}'"`,
		(c) => `bash -c "echo \\$(${c})"`,
		(c) => `bash <<< "${c}"`,
		(c) => `bash <<EOF\n${c}\nEOF`,
		(c) => `echo "${c}" | bash`,
		(c) => `echo don\\'t; eval "${c}"`,
		(c) => `cmd /c "${c}"`,
		(c) => `bash -c 'cmd /c "${c}"'`,
		(c) => `bash -c "pwsh -c '${c}'"`,
		(c) => `pwsh -c "cmd /c '${c}'"`,
		(c) => `cat > s.ps1 <<'EOF'\n${c}\nEOF\npwsh -File s.ps1`,
		(c) => `find . -maxdepth 0 -exec ${c} \\;`,
		(c) => `echo x | xargs ${c}`,
		(c) => `echo x | xargs "-r" ${c}`,
		(c) => `echo x | parallel ${c}`,
		(c) => `parallel ::: '${c}'`,
		(c) => `git -c alias.up='!${c}' up`,
	];
	for (const args of ["fetch", "fetch origin main", "pull --ff-only", "worktree add ../wt", "fetch $(echo --prune)", "worktree add -q ../%WT%"]) expectDenied(carriers.map((run) => run(`git -C ${SL} ${args}`)));
	// A read passes in them as it does typed directly, except where the guard follows no git at all (`cmd /c`, a bare `xargs`).
	expectAllowed(carriers.map((run) => run(`git -C ${SL} log`)).filter((c) => !/cmd \/c|xargs git/.test(c)));
	expectDenied([`eval "git -C ${SL} fetch" $(echo --prune)`, `git -c alias.up='!git -C ${SL} fetch' up --prune`, `parallel git -C ${SL} fetch ::: --prune`, `find . -exec git -C ${SL} worktree add {} \\;`]);
});

test("F16 git: the P5 non-interactive -c flags are read as absent, so the hook order does not change the judgement", (t) => {
	const { SL, OUT, live, out, denied, expectDenied, expectAllowed } = fixture(t);
	// The exact flags hooks/git-env.mjs (WP-B2 P5) puts right after each unquoted git or git.exe.
	assert.deepEqual([...LIVE_GIT_NONINTERACTIVE_FLAGS], ["-c core.editor=true", "-c sequence.editor=false", "-c core.pager=cat", "-c credential.interactive=never"]);
	const P5 = LIVE_GIT_NONINTERACTIVE_FLAGS.join(" ");
	const forms = (git, exe) => [
		[`${git} -C ${SL} status`, out, false],
		[`${git} -C ${SL} log --oneline -5`, out, false],
		[`${git} -C ${SL} diff`, out, false],
		[`${git} -C ${SL} fetch`, out, false],
		[`${git} -C ${SL} pull --ff-only`, out, false],
		[`${git} -C ${SL} worktree add ../wt -b x origin/main`, out, false],
		[`${git} status; ${git} pull --ff-only`, live, false],
		[`Set-Location ${SL}; ${git} status`, out, false],
		[`${exe} -C ${SL} status`, out, false],
		[`${git} -C ${SL} checkout -- README.md`, out, true],
		[`${git} -C ${SL} reset --hard`, out, true],
		[`${git} -C ${SL} pull`, out, true],
		[`${git} -C ${SL} pull --ff-only origin other`, out, true],
		[`${git} -C ${SL} log -1 --output=README.md`, out, true],
		[`cd ${SL} && ${git} clean -fd`, out, true],
		[`${exe} -C ${SL} reset --hard`, out, true],
		[`${git} -C ${OUT} reset --hard`, out, false],
		[`${git} -C ${OUT} log --output=${SL}/README.md`, out, true],
	];
	const before = forms("git", "git.exe");
	const after = forms(`git ${P5}`, `git.exe ${P5}`);
	for (let i = 0; i < before.length; i++) {
		const [plain, cwd, blocked] = before[i];
		assert.equal(denied(plain, cwd), blocked, `original line: ${plain}`);
		assert.equal(denied(after[i][0], cwd), blocked, `P5 line must be judged as the original: ${after[i][0]}`);
	}
	// Any subset, in any order, anywhere among the global options; the shell's quoting is not part of the word.
	expectAllowed([
		`git -c core.pager=cat -C ${SL} status`,
		`git -C ${SL} -c credential.interactive=never -c core.editor=true pull --ff-only`,
		`git -c core.pager=cat --no-pager -C ${SL} -c sequence.editor=false fetch`,
		`git -c 'core.pager=cat' -C ${SL} log -3`,
	]);
	// Another value for the same key, another key, a second copy, a case variant or a glued -c fail closed.
	expectDenied([
		`git -c core.pager=less -C ${SL} status`,
		`git -c core.editor=vim -C ${SL} pull --ff-only`,
		`git -c sequence.editor=true -C ${SL} fetch`,
		`git -c credential.interactive=always -C ${SL} fetch`,
		`git -c core.pager=cat=x -C ${SL} status`,
		`git -c core.pager=cat -c core.pager=cat -C ${SL} status`,
		`git ${P5} -c core.editor=true -C ${SL} pull --ff-only`,
		`git -c Core.Pager=cat -C ${SL} status`,
		`git -c core.pager=CAT -C ${SL} status`,
		`git -c CORE.EDITOR=true -C ${SL} pull --ff-only`,
		`git -ccore.pager=cat -C ${SL} status`,
		`git ${P5} -c alias.st=status -C ${SL} st`,
		`git ${P5} -c core.sshCommand=x -C ${SL} fetch`,
		`git ${P5} -c core.fsmonitor=x -C ${SL} status`,
		`git ${P5} -c core.hooksPath=x -C ${SL} pull --ff-only`,
		`git ${P5} --config-env=core.pager=PAGER -C ${SL} status`,
		`git --config-env core.editor=EDITOR -C ${SL} fetch`,
		`GIT_PAGER=less git ${P5} -C ${SL} status`,
	]);
});

test("F16 git: subcommands are judged after alias expansion", (t) => {
	const { SL, expectDenied, expectAllowed } = fixture(t);
	const aliases = { up: "pull --ff-only", get: "fetch", undo: "reset --hard", sh: "!git checkout -- README.md", st: "status" };
	const resolver = (name) => ({ value: aliases[name], failed: false });
	expectAllowed([`git -C ${SL} up`, `git -C ${SL} get`], undefined, resolver);
	// A read by alias is not on the read-only list (the classifier sees only `git st`): fail closed.
	expectDenied([`git -C ${SL} undo`, `git -C ${SL} sh`, `git -C ${SL} st`, `git -C ${SL} up origin other`], undefined, resolver);
	expectDenied([`git -C ${SL} up`], undefined, () => ({ value: undefined, failed: true }));
});

test("F16 git: outside the live root git keeps its old judgement", (t) => {
	const { SL, OUT, out, expectAllowed, expectDenied } = fixture(t);
	expectAllowed([`git -C ${OUT} reset --hard`, `git -C ${OUT} checkout -- README.md`, `git -C ${OUT} commit -m x`, `GIT_SSH_COMMAND=x git -C ${OUT} fetch`]);
	expectAllowed([`git checkout -- README.md`, `git clean -fd`, `git stash`], out);
	// Explicit outputs into the live root were blocked before and still are.
	expectDenied([`git -C ${OUT} log --output=${SL}/README.md`]);
});

test("F16: the git-dir guard reads PowerShell too", (t) => {
	const { SL, BS, OUT, out } = fixture(t);
	assert.ok(findGitDirBashTarget(`Set-Content ${SL}/.git/xiegent-verify.json x`, out) !== undefined);
	assert.ok(findGitDirBashTarget(`Remove-Item ${BS}\\.git\\*`, out) !== undefined);
	assert.ok(findGitDirBashTarget(`Set-Location ${BS}; "{}" > .git\\xiegent-verify.json`, out) !== undefined);
	assert.equal(findGitDirBashTarget(`Get-Content ${SL}/.git/config`, out), undefined);
	assert.equal(findGitDirBashTarget(`Set-Content ${OUT}/notes.txt x`, out), undefined);
});

/** Inputs built to stress the reader: long words, deep nesting, unclosed quotes and brackets, NUL. */
function hostile(n, SL) {
	return [
		`Remove-Item ${"a".repeat(n)}`,
		`${"(".repeat(n / 8)}Remove-Item ${SL}/README.md${")".repeat(n / 8)}`,
		`${"{".repeat(n / 8)}`,
		`"${"`".repeat(n)}`,
		`Remove-Item '${"x".repeat(n)}`,
		`${"$(".repeat(n / 20)}x`,
		`@'\n${"x\n".repeat(n / 2)}`,
		`${"Get-Date | ".repeat(n / 10)}Remove-Item ${SL}/README.md`,
		`${"@{".repeat(n / 8)}`,
		`${"[".repeat(n / 8)}`,
	];
}

test("F16: the PowerShell reader ends quickly on 40,000-character hostile input and never throws", (t) => {
	const { SL } = fixture(t);
	const hooks = { target: () => false, native: () => false, opaque: () => false };
	for (const c of hostile(40_000, SL)) {
		const started = Date.now();
		assert.doesNotThrow(() => scanPowerShell(c, "/start", hooks));
		assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms: ${c.slice(0, 40)}`);
	}
});

test("F16: the whole judgement never throws on hostile input and still finds a write after it", (t) => {
	// The bash half (bashWriteViolation) is slow on 40,000 characters already before this change,
	// so the whole judgement is driven with shorter input here.
	const { SL, out, live } = fixture(t);
	for (const c of hostile(2_000, SL)) assert.doesNotThrow(() => findLiveBashTarget(c, out, live));
	assert.ok(findLiveBashTarget(`Write-Output '${"x".repeat(2_000)}'; Remove-Item ${SL}/README.md`, out, live) !== undefined);
	assert.ok(findLiveBashTarget(`Remove-Item\0${SL}/README.md`, out, live) !== undefined, "NUL separates words like a space");
});

test("scanPowerShell: env, home and platform come from its arguments", () => {
	const reports = [];
	const hooks = {
		target: (text, dirs) => {
			reports.push([text, dirs]);
			return false;
		},
		native: () => false,
		opaque: () => false,
	};
	scanPowerShell("Remove-Item $env:XG_ROOT\\a; Remove-Item ~\\b; Set-Location /w; Remove-Item c; Remove-Item $env:XG_MISSING\\d", "/start", hooks, {
		env: { XG_ROOT: "/r" },
		home: "/h",
		platform: "linux",
	});
	assert.deepEqual(reports, [
		["/r/a", ["/start"]],
		["/h/b", ["/start"]],
		["c", ["/w"]],
	]);
	const win = [];
	scanPowerShell("Set-Location C:\\x; Remove-Item y; Set-Location; Remove-Item z", "C:\\start", { ...hooks, target: (text, dirs) => (win.push([text, dirs]), false) }, { env: {}, home: "C:\\h", platform: "win32" });
	assert.deepEqual(win, [
		["y", ["C:\\x"]],
		["z", ["C:\\x", "C:\\h"]],
	]);
});

test("scanPowerShell: programs go to the bash rules as quoted words, with the environment set before them", () => {
	const natives = [];
	scanPowerShell("$env:GIT_DIR = 'D:\\g'; git -C 'C:\\x y' status; node -e \"x\"", "C:\\s", {
		target: () => false,
		native: (bash, dirs, envTouched) => {
			natives.push([bash, dirs, envTouched]);
			return false;
		},
		opaque: () => false,
	}, { env: {}, home: "C:\\h", platform: "win32" });
	assert.deepEqual(natives, [
		["GIT_DIR='D:\\g' git '-C' 'C:\\x y' 'status'", ["C:\\s"], true],
		["GIT_DIR='D:\\g' node '-e' 'x'", ["C:\\s"], true],
	]);
});

test("wildcard helpers: PowerShell segment patterns and may-be-inside", () => {
	assert.ok(wildcardSegmentMatch("xiegent-ag?", "xiegent-agy"));
	assert.ok(wildcardSegmentMatch("*", "anything"));
	assert.ok(wildcardSegmentMatch("[xy]iegent*", "xiegent-agy"));
	assert.ok(!wildcardSegmentMatch("zz*", "xiegent-agy"));
	assert.ok(wildcardSegmentMatch("a.b", "a.b"));
	assert.ok(!wildcardSegmentMatch("a.b", "axb"));
	assert.ok(wildcardPathMayBeInside("/u/*/x/README.md", "/u/alice/x"));
	assert.ok(wildcardPathMayBeInside("/u/alice/x*", "/u/alice/xiegent"));
	assert.ok(!wildcardPathMayBeInside("/u/*", "/u/alice/x"), "an ancestor pattern is not inside");
	assert.ok(!wildcardPathMayBeInside("/v/*/x", "/u/alice/x"));
});

test("a read-only git command in live with a variable word that cannot become an option is read by the bash rules; one that may stays opaque", (t) => {
	const { SL, expectDenied, expectAllowed } = fixture(t);
	// After `--`, or starting with a literal other than `-`, the filled-in word is an operand.
	expectAllowed([`git -C ${SL} log -1 --format='%ad %s' -- skills/$s`, `git -C ${SL} log -1 -- "skills/$(basename $d)"`]);
	// `$x` may be `--output=<file>`; a variable in front of the subcommand may be the folder, a config or the subcommand.
	expectDenied([`git -C ${SL} status $x`, `git -C ${SL} log $x`, `git -C ${SL} log -1 $rev -- skills/$s`, `git -C ${SL} -c $x log -- skills/a`, `git -C ${SL} $sub -- skills/$s`]);
	// Before `--`, bash splits an unquoted `skills/$s` (s='a --output=f') into more words, and one may be an option.
	expectDenied([`git -C ${SL} log -1 skills/$s`, `git -C ${SL} log a$x`, `git -C ${SL} diff HEAD a$x`]);
});
