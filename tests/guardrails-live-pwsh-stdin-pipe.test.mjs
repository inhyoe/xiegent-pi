// Live-checkout guard: the two High findings of the last F16 security check that main also allowed (xiegent-agy issues #54
// and #55): a pwsh that reads its script from stdin, and a pipeline whose source the reader cannot read when a filter cmdlet
// (Select-Object, Where-Object, ...) or a `$_` method call sits between the source and the write.
// The body below the import block is the same in xiegent-agy tests/agy-live-guard-pwsh-stdin-pipe.test.mjs; only the two
// import paths differ. These run with the real `readGitAliasValue`, the resolver every entry point passes.
import { findLiveBashTarget, resolveCandidatePath } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { readGitAliasValue } from "../extensions/xiegent-guard/guardrails/repo.ts";
// ---- shared body ----
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const aliasValueIn = (name, dir) => readGitAliasValue(dir, name);

/** A real git repo as the live root, under the home folder (so `~/` spellings reach it), and a sibling outside. */
function fixture(t) {
	const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), "f16r5-")));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const live = path.join(base, "xiegent-agy");
	const out = path.join(base, "elsewhere");
	fs.mkdirSync(live);
	fs.mkdirSync(out);
	fs.writeFileSync(path.join(live, "README.md"), "live\n");
	execFileSync("git", ["init", "-q", live], { stdio: "ignore" });
	const SL = live.replace(/\\/g, "/");
	const OUT = out.replace(/\\/g, "/");
	const BASE = base.replace(/\\/g, "/");
	const fromHome = path.relative(os.homedir(), live).replace(/\\/g, "/");
	const denied = (command, cwd = out) => findLiveBashTarget(command, cwd, live, undefined, aliasValueIn) !== undefined;
	const expectDenied = (commands, cwd) => {
		for (const c of commands) assert.ok(denied(c, cwd), `must be blocked (cwd ${cwd ?? out}): ${c}`);
	};
	const expectAllowed = (commands, cwd) => {
		for (const c of commands) assert.ok(!denied(c, cwd), `must be allowed (cwd ${cwd ?? out}): ${c}`);
	};
	return { base, BASE, live, out, SL, OUT, fromHome, expectDenied, expectAllowed };
}

test("#55: a filter cmdlet between an unreadable source and a write does not hide the live path the line spells", (t) => {
	const { SL, OUT, expectDenied } = fixture(t);
	expectDenied([
		// The controls main already blocks.
		`(gci ${SL}) | rm`,
		`$f = gci ${SL}; $f | rm`,
		`gci ${SL} | Select -First 1 | rm`,
		// A filter cmdlet put its own arguments in the upstream list, so the unknown source was no longer reported.
		`$files = Get-ChildItem -Path ${SL} -Recurse; $files | Where-Object { $_.Extension -eq '.tmp' } | Remove-Item`,
		`$f = gci ${SL}; $f | Select -First 1 | rm`,
		`$f = gci ${SL}; $f | Sort-Object | Remove-Item`,
		`$f = gci ${SL}; $f | Where-Object Length | Remove-Item -Force`,
		`$f = gci ${SL}; $f | Select -First 1 | Move-Item -Destination ${OUT}/o`,
		`$f = gci ${SL}; $f | Select -First 1 | Set-Content -Value x`,
		`$f = gci ${SL}; $f | ? { $true } | % { rm $_ }`,
		`(gci ${SL}) | Sort-Object | rm`,
		`(gci ${SL}) | Select -First 1 | rm`,
		`$f = gci ${SL}; $f | Out-String | rm`,
		`$f = gci ${SL}; $f | Select-Object -First 1 | Sort-Object | Select-Object -Skip 0 | Remove-Item`,
		// A source whose path is only known at run time, with the live path spelled somewhere in the line.
		`gci $env:NOPE_UNSET | Where-Object Length | rm; # ${SL}`,
		`$p = Read-Host; gci $p | Select -First 1 | rm # ${SL}`,
	]);
});

test("#55: a method call on the pipeline object judges the whole line, so a live path spelled in it is found", (t) => {
	const { SL, OUT, expectDenied } = fixture(t);
	expectDenied([
		`gci ${SL} | % { $_.Delete() }`,
		`(gci ${SL}) | % { $_.Delete() }`,
		`$f = gci ${SL}; $f | % { $_.Delete() }`,
		`gci ${SL} | % Delete`,
		`gci ${SL} | ForEach-Object -MemberName Delete`,
		`gci ${SL} | ForEach-Object Delete`,
		`gci ${SL} | % { $_.MoveTo("${OUT}/x") }`,
		`gci ${SL} | % { [IO.File]::Delete($_.FullName) }`,
		`gci ${SL} | % { [System.IO.File]::WriteAllText($_.FullName, "x") }`,
		`gci ${SL} | ForEach-Object { $PSItem.Delete() }`,
		`gci ${SL} | Where-Object Length | % { $_.Delete() }`,
	]);
});

test("#55: the same pipelines on files outside the live checkout, and reads of live, stay allowed", (t) => {
	const { SL, OUT, expectAllowed } = fixture(t);
	expectAllowed([
		`$f = gci ${OUT}; $f | Select -First 1 | rm`,
		`gci ${OUT} | Sort-Object | rm`,
		`(gci ${OUT}) | Select -First 1 | rm`,
		`$files = Get-ChildItem -Path ${OUT} -Recurse; $files | Where-Object { $_.Extension -eq '.tmp' } | Remove-Item`,
		`gci ${OUT} | % { $_.Delete() }`,
		`gci ${OUT} | % Delete`,
		`gci ${OUT} | % { [IO.File]::Delete($_.FullName) }`,
		`$f = Get-ChildItem x; $f | Where-Object Length | Remove-Item`,
		`Get-ChildItem ${SL} | Sort-Object`,
		`Get-ChildItem ${SL} | Select -First 1 | Format-List`,
		`$f = gci ${SL}; $f | Select -First 1`,
		`gci ${SL} | % { $_.Name }`,
		`gci ${SL} | % { $_.FullName.ToUpper() }`,
		`$f = gci ${SL}; $f | Where-Object Length | Measure-Object`,
	]);
});

test("#54: a pwsh that reads its script from stdin is blocked when the line spells the live checkout in any way", (t) => {
	const { base, SL, fromHome, expectDenied } = fixture(t);
	// The cwd is the folder next to the live checkout, so a relative spelling reaches it.
	expectDenied(
		[
			`echo 'Remove-Item xiegent-agy/README.md' | pwsh`,
			`echo 'cd xiegent-agy; Remove-Item README.md' | pwsh`,
			`echo 'Remove-Item ./xiegent-agy/README.md' | pwsh`,
			`'Remove-Item xiegent-agy/README.md' | pwsh`,
			`echo 'Remove-Item ../${path.basename(base)}/xiegent-agy/README.md' | pwsh`,
		],
		base,
	);
	// A home-based spelling, and an absolute one, from a folder outside the checkout.
	expectDenied([
		`echo 'Remove-Item ~/${fromHome}/README.md' | pwsh`,
		`echo 'Remove-Item $HOME/${fromHome}/README.md' | pwsh`,
		`echo 'Remove-Item $env:USERPROFILE/${fromHome}/README.md' | pwsh`,
		`echo 'Remove-Item ../xiegent-agy/README.md' | pwsh`,
		`echo 'Remove-Item ${SL}/README.md' | pwsh`,
		`"Remove-Item ~/${fromHome}/README.md" | pwsh`,
		`echo 'Remove-Item ${SL}/README.md' | pwsh -Command -`,
		`echo 'Remove-Item ${SL}/README.md' | pwsh -c -`,
		`echo 'Remove-Item ${SL}/README.md' | pwsh -File -`,
		`echo 'Remove-Item ${SL}/README.md' | pwsh -File /dev/stdin`,
		`echo 'Remove-Item ${SL}/README.md' | pwsh -NoProfile -File /dev/fd/0`,
	]);
});

test("#54: a pwsh whose code reads stdin or a prompt (iex of $input, [Console]::In, Read-Host) is judged on the line that feeds it", (t) => {
	const { SL, fromHome, expectDenied } = fixture(t);
	expectDenied([
		`echo 'Remove-Item ${SL}/README.md' | pwsh -c '$input | iex'`,
		`echo 'Remove-Item ${SL}/README.md' | pwsh -c '[Console]::In.ReadToEnd() | iex'`,
		`echo 'Remove-Item ${SL}/README.md' | pwsh -c '& ([scriptblock]::Create($input))'`,
		`echo 'Remove-Item ${SL}/README.md' | pwsh -c 'iex (Read-Host)'`,
		`echo 'Remove-Item ~/${fromHome}/README.md' | pwsh -NoProfile -Command '$input | Invoke-Expression'`,
		`echo 'Remove-Item ../xiegent-agy/README.md' | pwsh -c '$input | iex'`,
		// The same lines written in PowerShell (the PowerShell tool of an agent).
		`'Remove-Item ${SL}/README.md' | pwsh -c '$input | iex'`,
		`'Remove-Item ~/${fromHome}/README.md' | pwsh -c '$input | iex'`,
		`'Remove-Item ../xiegent-agy/README.md' | pwsh`,
		`"Remove-Item ${SL}/README.md" | pwsh -Command -`,
	]);
});

test("#54: stdin scripts and pwsh code that has nothing to do with the live checkout stay allowed, and a similar folder name is not the live folder", (t) => {
	const { base, OUT, expectAllowed } = fixture(t);
	expectAllowed([
		`echo 'Get-ChildItem' | pwsh`,
		`echo 'Remove-Item notes.txt' | pwsh`,
		`echo 'Remove-Item ${OUT}/a.txt' | pwsh`,
		`echo hi | pwsh -c 'Write-Output $input'`,
		`echo hi | pwsh -c '$input | Out-String'`,
		`echo 'Get-Date' | pwsh -c '$input | iex'`,
		`pwsh -c 'Get-ChildItem'`,
		`pwsh -c 'Remove-Item notes.txt'`,
		`pwsh -File ./script.ps1`,
		`echo 'Remove-Item elsewhere/a.txt' | pwsh`,
	]);
	// A folder whose name only starts like the live folder's is not inside it.
	expectAllowed([`echo 'Remove-Item xiegent-agyx/README.md' | pwsh`, `echo 'Remove-Item xiegent-ag/README.md' | pwsh`, `'Remove-Item xiegent-agy-old/README.md' | pwsh`], base);
});

test("round 1, H1: a source that runs code (iex, Invoke-Expression, a child pwsh, Get-Content) is an unknown source for the filters after it", (t) => {
	const { SL, OUT, expectDenied, expectAllowed } = fixture(t);
	expectDenied([
		`iex 'gci ${SL}' | Select -First 1 | Remove-Item`,
		`iex 'gci ${SL}' | Sort-Object | rm`,
		`iex 'gci ${SL}' | % { $_.Delete() }`,
		`iex 'gci ${SL}' | % Delete`,
		`Invoke-Expression 'gci ${SL}' | Select -First 1 | rm`,
		`iex 'gci ${SL}' | % { rm $_ }`,
		`pwsh -c "(gci ${SL}).FullName" | Sort-Object | rm`,
		`powershell -c "gci ${SL}" | Where-Object Length | Remove-Item`,
		`Get-Content list.txt | Select -First 1 | Remove-Item # ${SL}`,
		`Import-Csv x.csv | Select -First 1 | rm # ${SL}`,
		`Invoke-Command { gci ${SL} } | Sort-Object | rm`,
	]);
	expectAllowed([
		`iex 'gci ${OUT}' | Select -First 1 | rm`,
		`pwsh -c 'gci elsewhere' | Sort-Object | rm`,
		`Get-Content list.txt | Select -First 1 | Remove-Item`,
		`iex 'Get-Date' | Sort-Object | Out-String`,
	]);
});

test("round 1, H2 and H3: a pattern that may name the live folder from where the stdin pwsh runs is blocked, and -WorkingDirectory moves that place", (t) => {
	const { base, BASE, expectDenied, expectAllowed } = fixture(t);
	expectDenied(
		[
			`echo 'Remove-Item xiegent-a*/x' | pwsh`,
			`echo 'Remove-Item [x]iegent-agy/x' | pwsh`,
			`echo 'Remove-Item xiegent-ag?/x' | pwsh`,
			`echo 'Remove-Item */x' | pwsh`,
			`echo 'Remove-Item ./xiegent-a*/x' | pwsh`,
			`echo 'Remove-Item -Path xiegent-a*/x' | pwsh`,
			`echo 'cd xiegent-a*; rm x' | pwsh`,
			`echo 'gci xiegent-a* | rm -r' | pwsh`,
			`'Remove-Item xiegent-a*/x' | pwsh`,
		],
		base,
	);
	expectDenied([`echo 'Remove-Item ../xiegent-a*/x' | pwsh`, `echo 'Remove-Item ../*/x' | pwsh`]);
	// A pattern with the folder's name below it reaches the live folder from the folder that holds the base (the home folder here).
	expectDenied([`echo 'Remove-Item */xiegent-agy/x' | pwsh`, `echo 'Remove-Item ${path.basename(base)}/xiegent-a*/x' | pwsh`], path.dirname(base));
	// The pwsh starts in the folder next to the live checkout (the shell is somewhere else).
	expectDenied([`echo 'Remove-Item xiegent-a*/x' | pwsh -wd ${BASE}`, `echo 'Remove-Item */x' | pwsh -WorkingDirectory ${BASE}`, `echo 'rm xiegent-ag?/x' | pwsh -c - -wd ${BASE}`]);
	expectAllowed([`echo 'Remove-Item elsewhere*/x' | pwsh`, `echo 'Get-ChildItem *.log' | pwsh`, `echo 'Remove-Item nomatch*/x' | pwsh`], base);
});

test("round 1, H4: any code that runs a string as code, or reads the console, is a stdin script", (t) => {
	const { base, expectDenied, expectAllowed } = fixture(t);
	const feed = `echo 'Remove-Item xiegent-agy/x' |`;
	expectDenied(
		[
			`${feed} pwsh -c '\${input} | iex'`,
			`${feed} pwsh -c '(Get-Host).UI.ReadLine() | iex'`,
			`${feed} pwsh -c '$h=$host; $h.UI.ReadLine() | iex'`,
			`${feed} pwsh -c '$c=[Console]; $c::In.ReadToEnd() | iex'`,
			`${feed} pwsh -c '[Console]::("In").ReadToEnd() | iex'`,
			`${feed} pwsh -c '& ([scriptblock]::Create(\${input}))'`,
			`${feed} pwsh -c 'iex (Get-Content /dev/stdin -Raw)'`,
			`${feed} pwsh -c '[IO.File]::ReadAllText("/dev/stdin") | iex'`,
			`${feed} pwsh -c 'Invoke-Expression $x'`,
			`${feed} pwsh -c '& $x'`,
		],
		base,
	);
	expectAllowed([`echo hi | pwsh -c 'Write-Output ok'`, `echo 'Remove-Item notes.txt' | pwsh -c 'Get-Date'`, `echo 'Remove-Item notes.txt' | pwsh -c 'iex "Get-Date"'`], base);
});

test("round 1, H5: cmd /c passes its stdin to a PowerShell it starts, and a decoded -EncodedCommand is read with its own text", (t) => {
	const { base, expectDenied, expectAllowed } = fixture(t);
	const feed = `echo 'Remove-Item xiegent-agy/x' |`;
	expectDenied(
		[
			`${feed} cmd /c pwsh`,
			`${feed} cmd /c "pwsh -NoProfile -"`,
			`${feed} cmd.exe /d /c powershell -NoProfile -Command -`,
			`cmd /c "echo Remove-Item xiegent-agy/x | pwsh"`,
			`'Remove-Item xiegent-agy/x' | cmd /c pwsh`,
		],
		base,
	);
	const encoded = Buffer.from("'Remove-Item xiegent-agy/x' | pwsh", "utf16le").toString("base64");
	expectDenied([`pwsh -EncodedCommand ${encoded}`, `pwsh -ec ${encoded}`, `powershell -NoProfile -e ${encoded}`], base);
	expectAllowed([`cmd /c "echo hi | pwsh"`, `echo 'Get-Date' | cmd /c pwsh`, `pwsh -EncodedCommand ${Buffer.from("Get-Date", "utf16le").toString("base64")}`], base);
});

test("round 1, H6: a long stdin script spends a bounded number of file look-ups, and costs time in proportion to its length", (t) => {
	const { base, expectAllowed } = fixture(t);
	const make = (n, pathLike) => `echo '${Array.from({ length: n }, (_, i) => (pathLike ? `d${i}/e${i}/f${i} Get-Item` : `w${i} Get-Item`)).join(" ")}' | pwsh`;
	// Every path resolution of the guard goes through the resolver given to findLiveBashTarget: count them.
	const run = (command) => {
		let calls = 0;
		const resolve = (raw, dir) => {
			calls++;
			return resolveCandidatePath(raw, dir);
		};
		const t0 = performance.now();
		const hit = findLiveBashTarget(command, base, path.join(base, "xiegent-agy"), resolve, aliasValueIn);
		return { calls, ms: performance.now() - t0, hit };
	};
	// The first version resolved every distinct word (up to 1,000 per folder): 4,000 words cost 1,000 look-ups or more.
	for (const pathLike of [true, false]) {
		const r = run(make(4000, pathLike));
		assert.equal(r.hit, undefined);
		assert.ok(r.calls <= 400, `${pathLike ? "path-like" : "plain"} words: ${r.calls} look-ups`);
		assert.ok(r.ms < 10000, `took ${Math.round(r.ms)} ms`);
	}
	// Many folders and many pwsh words in one line: the look-ups of one scan are bounded, not repeated for every folder.
	const many = Array.from({ length: 150 }, (_, i) => `cd d${i} && echo 'x${i}/y' | pwsh`).join("; ");
	const r = run(many);
	assert.equal(r.hit, undefined);
	assert.ok(r.calls <= 1500, `150 pwsh words: ${r.calls} look-ups`);
	assert.ok(r.ms < 10000, `150 pwsh words took ${Math.round(r.ms)} ms`);
	expectAllowed([make(50, true)], base);
});

test("round 2, H-A: a write whose target the reader cannot name is judged on the relative spellings of the line, too", (t) => {
	const { base, OUT, expectDenied, expectAllowed } = fixture(t);
	expectDenied(
		[
			`$f = gci xiegent-agy -File; $f | rm`,
			`iex 'gci xiegent-agy -File' | Select -First 1 | rm`,
			`Start-Job { gci xiegent-agy -File } | Receive-Job -Wait | rm`,
			`& { gci xiegent-agy -File } | Select | rm`,
			`Invoke-Command { gci xiegent-agy -File } | Select | rm`,
			`(gci xiegent-agy -File) | Select -First 1 | rm`,
			`gci xiegent-agy -File | Select -First 1 | % { $_.Delete() }`,
			`foreach ($f in (gci xiegent-agy -File)) { Remove-Item $f.FullName }`,
			`Remove-Item (Join-Path 'xiegent-agy' 'README.md')`,
			`Start-Process pwsh -ArgumentList '-c','Remove-Item README.md' -WorkingDirectory xiegent-agy -Wait`,
		],
		base,
	);
	expectDenied([`$f = gci ../xiegent-agy -File; $f | rm`, `(gci ../xiegent-agy) | Select -First 1 | rm`]);
	expectAllowed([`$f = gci elsewhere -File; $f | rm`, `(gci ${OUT}) | Select -First 1 | rm`, `Remove-Item (Join-Path 'elsewhere' 'README.md')`, `gci elsewhere | % { $_.Delete() }`], base);
});

test("round 2, H-B: PowerShell's own escapes inside a word do not hide the live folder's name", (t) => {
	const { base, expectDenied } = fixture(t);
	const BT = String.fromCharCode(96);
	const spellings = [`xie${BT}gent-agy`, 'xie"gent"-agy', "xie$()gent-agy", "xie${null}gent-agy", `xiegent-a${BT}gy`];
	for (const name of spellings) {
		expectDenied(
			[
				`'Remove-Item ${name}/README.md' | pwsh`,
				`echo 'Remove-Item ${name}/README.md' | pwsh`,
				`cat <<'EOF' | pwsh\nRemove-Item ${name}/README.md\nEOF`,
				`@'\nRemove-Item ${name}/README.md\n'@ | pwsh`,
				`pwsh -EncodedCommand ${Buffer.from(`'Remove-Item ${name}/README.md' | pwsh`, "utf16le").toString("base64")}`,
			],
			base,
		);
	}
});

test("round 2, H-C: the options after -EncodedCommand still count (-WorkingDirectory)", (t) => {
	const { base, BASE, expectDenied, expectAllowed } = fixture(t);
	const enc = Buffer.from("Remove-Item README.md", "utf16le").toString("base64");
	expectDenied([`pwsh -EncodedCommand ${enc} -WorkingDirectory xiegent-agy`, `pwsh -ec ${enc} -wd xiegent-agy`, `pwsh -NoProfile -e ${enc} -WorkingDirectory:xiegent-agy`], base);
	expectDenied([`pwsh -EncodedCommand ${enc} -WorkingDirectory ../xiegent-agy`]);
	expectDenied([`pwsh -EncodedCommand ${enc} -WorkingDirectory ${BASE}/xiegent-agy`]);
	expectAllowed([`pwsh -EncodedCommand ${enc} -WorkingDirectory elsewhere`, `pwsh -EncodedCommand ${enc}`], base);
});

test("round 2, H-E: a worktree whose path holds the live folder's name is not the live folder", (t) => {
	const { base, live, out, expectAllowed } = fixture(t);
	// <base>/orca/workspaces/xiegent-agy/wt next to the live checkout <base>/xiegent-agy: the same name as a path component, another folder.
	const wt = path.join(base, "orca", "workspaces", "xiegent-agy", "wt");
	fs.mkdirSync(wt, { recursive: true });
	const WT = wt.replace(/\\/g, "/");
	assert.ok(!wt.startsWith(live));
	const lines = [
		`cd ${WT}; echo 'Get-Date' | pwsh`,
		`echo 'Set-Location ${WT}; Get-ChildItem' | pwsh`,
		`pwsh <<'EOF'\nSet-Location ${WT}\nGet-Date\nEOF`,
		`pwsh -NoProfile -c "Set-Location ${WT}; [scriptblock]::Create('Get-Date').Invoke()"`,
		`pwsh -c "iex (gc ${WT}/note.ps1 -Raw)"`,
		`cd ${WT}; pwsh -c 'iex "Get-Date"'`,
		`Set-Location ${WT}; 'Get-Date' | pwsh`,
		`cmd /c pwsh -c "Set-Location ${WT}; Get-Date"`,
		`echo 'Get-Date' | pwsh -wd ${WT}`,
	];
	expectAllowed(lines, wt);
	expectAllowed(lines, out);
	expectAllowed(lines, path.dirname(path.dirname(path.dirname(wt))));
});

test("round 2, H-F: pattern words are tested with each prefix resolved once per folder, and a hostile amount of them is refused", (t) => {
	const { base } = fixture(t);
	const words = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join(" ");
	const run = (command) => {
		let calls = 0;
		const resolve = (raw, dir) => {
			calls++;
			return resolveCandidatePath(raw, dir);
		};
		const t0 = performance.now();
		const hit = findLiveBashTarget(command, base, path.join(base, "xiegent-agy"), resolve, aliasValueIn);
		return { calls, ms: performance.now() - t0, hit };
	};
	// 9,000 pattern words of one prefix: the prefix is resolved once, the words are only tested by their text.
	const many = run(`echo '${words(9000, (i) => `ab${i}*`)}' | pwsh`);
	assert.equal(many.hit, undefined);
	assert.ok(many.calls <= 400, `${many.calls} look-ups`);
	assert.ok(many.ms < 10000, `took ${Math.round(many.ms)} ms`);
	// 20,000 pattern words are more tests than the guard makes: refused (not allowed), with a reason of its own, quickly.
	const tooMany = run(`echo '${words(20000, (i) => `ab${i}*`)}' | pwsh`);
	assert.ok(tooMany.hit !== undefined && /too large to check/.test(tooMany.hit), String(tooMany.hit));
	assert.ok(tooMany.ms < 10000, `took ${Math.round(tooMany.ms)} ms`);
	// 200 folders times 14,000 pattern words is more pattern tests than the guard makes: refused, quickly (not allowed, not slow).
	const hostile = run(`${Array.from({ length: 200 }, (_, i) => `cd d${i}; echo a | pwsh`).join("; ")}; echo '${words(14000, (i) => `w${i}*`)}' | pwsh`);
	assert.ok(hostile.ms < 10000, `took ${Math.round(hostile.ms)} ms`);
});

test("round 3, N1: a script that changes folder itself, or puts a variable in front of the name, is read by the name", (t) => {
	const { base, BASE, expectDenied } = fixture(t);
	const wt = path.join(base, "orca", "workspaces", "xiegent-agy", "wt");
	fs.mkdirSync(wt, { recursive: true });
	const lines = [
		`echo 'Set-Location ${BASE}; Remove-Item xiegent-agy/README.md' | pwsh`,
		`echo 'cd ${BASE}; Remove-Item xiegent-agy/README.md' | pwsh`,
		`echo 'Push-Location ${BASE}; Remove-Item ./xiegent-agy/README.md' | pwsh`,
		`echo 'pushd ${BASE}; rm xiegent-agy/README.md' | pwsh`,
		`'Set-Location ${BASE}; Remove-Item xiegent-agy/README.md' | pwsh`,
		`@'\nSet-Location ${BASE}\nRemove-Item xiegent-agy/README.md\n'@ | pwsh`,
		`echo '[IO.Directory]::SetCurrentDirectory("${BASE}"); Remove-Item xiegent-agy/README.md' | pwsh`,
		`Start-Process pwsh -ArgumentList '-c','Set-Location ${BASE}; Remove-Item xiegent-agy/README.md'`,
		"echo 'Remove-Item $env:XG_B/xiegent-agy/README.md' | pwsh",
		'echo "Remove-Item $env:XG_B/xiegent-agy/README.md" | pwsh',
		"echo 'Remove-Item ${env:XG_B}/xiegent-agy/README.md' | pwsh",
		"echo 'Remove-Item (Join-Path $env:XG_B xiegent-agy/README.md)' | pwsh",
		"echo 'Remove-Item \"$(Get-Location)/xiegent-agy/README.md\"' | pwsh",
	];
	for (const cwd of [undefined, wt, path.dirname(base)]) expectDenied(lines, cwd);
});

test("round 3, N2: the text the pwsh really receives is read once: bash escapes, empty substitutions, FileSystem::", (t) => {
	const { base, expectDenied } = fixture(t);
	const BS = String.fromCharCode(92);
	const BT = String.fromCharCode(96);
	const name = "xie" + BS + BT + "gent-agy";
	expectDenied(
		[
			`echo "Remove-Item xie${BS}${BT}gent-agy/README.md" | pwsh`,
			`echo "Remove-Item xie${BS}"${BS}"gent-agy/README.md" | pwsh`,
			`echo "Remove-Item xie${BS}"gent${BS}"-agy/README.md" | pwsh`,
			`echo "Remove-Item xie${BS}$()gent-agy/README.md" | pwsh`,
			`echo "Remove-Item xie${BS}\${null}gent-agy/README.md" | pwsh`,
			`printf '%s' "Remove-Item xie${BS}${BT}gent-agy/README.md" | pwsh`,
			`echo Remove-Item xie${BS}${BT}gent-agy/README.md | pwsh`,
			`pwsh <<<"Remove-Item xie${BS}${BT}gent-agy/README.md"`,
			`echo 'Remove-Item xie'${BS}''${BS}''gent-agy/README.md' | pwsh`,
			"echo 'Remove-Item xie$(\"\")gent-agy/README.md' | pwsh",
			"echo 'Remove-Item xie$('')gent-agy/README.md' | pwsh",
			"echo 'Remove-Item xie$(@())gent-agy/README.md' | pwsh",
			"'Remove-Item xie$(@())gent-agy/README.md' | pwsh",
			"Remove-Item xie$('')gent-agy/README.md",
			"iex 'Remove-Item xie$(@())gent-agy/README.md'",
			"$f = gci xie$('')gent-agy -File; $f | rm",
			"echo 'Remove-Item FileSystem::xiegent-agy/README.md' | pwsh",
			"'Remove-Item FileSystem::xiegent-agy/README.md' | pwsh",
			"echo 'Remove-Item -LiteralPath FileSystem::xiegent-agy/README.md' | pwsh",
			"echo 'Remove-Item Microsoft.PowerShell.Core\\FileSystem::xiegent-agy/README.md' | pwsh",
			"$f = gci FileSystem::xiegent-agy -File; $f | rm",
		],
		base,
	);
	assert.ok(name.length > 0);
});

test("round 3, N3: a long word and a long line are read by the name to the end; the limits only skip the file look-ups", (t) => {
	const { base, expectDenied } = fixture(t);
	const long = "./".repeat(2100);
	const filler = Array.from({ length: 20100 }, (_, i) => `w${i}`).join(" ");
	expectDenied(
		[
			`echo 'Remove-Item ${long}xiegent-agy/README.md' | pwsh`,
			`'Remove-Item ${long}xiegent-agy/README.md' | pwsh`,
			`echo '${filler} Remove-Item xiegent-agy/README.md' | pwsh`,
			`@'\n# ${filler}\nRemove-Item xiegent-agy/README.md\n'@ | pwsh`,
		],
		base,
	);
});

test("round 3, N4: a write-ish .NET call with a relative path literal is judged on that path", (t) => {
	const { base, expectDenied, expectAllowed } = fixture(t);
	expectDenied(
		[
			`(Get-Item xiegent-agy/README.md).Delete()`,
			`(gi xiegent-agy/README.md).Delete()`,
			`[IO.File]::Delete("xiegent-agy/README.md")`,
			`[System.IO.File]::Delete((Join-Path xiegent-agy README.md))`,
			`[IO.File]::WriteAllText("xiegent-agy/README.md","x")`,
			`([IO.FileInfo]"xiegent-agy/README.md").Delete()`,
			`(New-Object IO.FileInfo "xiegent-agy/README.md").Delete()`,
			`(Get-Item xiegent-agy/README.md).MoveTo("moved.md")`,
			`[IO.File]::Copy("src.md", "xiegent-agy/README.md", $true)`,
		],
		base,
	);
	expectAllowed([`(Get-Item elsewhere/README.md).Delete()`, `[IO.File]::Delete("elsewhere/README.md")`, `[IO.File]::ReadAllText("xiegent-agy/README.md")`, `(Get-Item xiegent-agy/README.md).FullName`], base);
});

test("round 4, H-1: an absolute worktree path next to ( @( .Add( -Path: ~/ $HOME/ or with backslashes is not the live folder", (t) => {
	const { base, live, out, SL, expectDenied, expectAllowed } = fixture(t);
	const wt = path.join(base, "orca", "workspaces", "xiegent-agy", "wt");
	fs.mkdirSync(wt, { recursive: true });
	const WT = wt.replace(/\\/g, "/");
	const WTB = wt.replace(/\//g, "\\");
	const WTH = path.relative(os.homedir(), wt).replace(/\\/g, "/");
	assert.ok(!wt.startsWith(live));
	const shapes = (p) => [
		`Test-Path("${p}/x")`,
		`@("${p}/a", "${p}/b") | ForEach-Object { $_ }`,
		`$l = New-Object System.Collections.ArrayList; $l.Add("${p}/a")`,
		`Get-ChildItem -Path:"${p}/a"`,
		`Set-Content -Path:"${p}/a" -Value x`,
		`[IO.File]::WriteAllText("${p}/out.txt","x")`,
	];
	const wrap = (script) => `echo '${script}' | pwsh`;
	const allowed = [
		...shapes(WT),
		...shapes(WTB),
		...shapes(`~/${WTH}`),
		...shapes(`$HOME/${WTH}`),
		...shapes(`$env:USERPROFILE/${WTH}`),
		`Write-Output $PWD/out.txt`,
	].map(wrap);
	expectAllowed(allowed, wt);
	expectAllowed(allowed, out);
	expectAllowed(allowed, base);
	// the live path in the same syntax stays blocked (main and the round-3 head blocked these)
	const LIVE_H = path.relative(os.homedir(), live).replace(/\\/g, "/");
	const LIVE_B = live.replace(/\//g, "\\");
	const denied = [
		`Remove-Item("${SL}/README.md")`,
		`@("${SL}/README.md") | Remove-Item`,
		`Remove-Item -Path:"${SL}/README.md"`,
		`Remove-Item ~/${LIVE_H}/README.md`,
		`Remove-Item("~/${LIVE_H}/README.md")`,
		`[IO.File]::Delete("${LIVE_B}\\README.md")`,
		`Remove-Item("$HOME/${LIVE_H}/README.md")`,
	].map(wrap);
	expectDenied(denied, wt);
	expectDenied(denied, out);
});
