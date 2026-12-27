// pi's optional `powershell` tool runs a script the guards read as the bash call `pwsh -Command '<script>'` (extensions/shared/shell-call.ts).
// Every case goes through the real tool_call and tool_result handlers of the three guard extensions on a fake pi; no command is run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import xiegentGate from "../extensions/xiegent-guard/gate/index.ts";
import { windowsShellCommands } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { guardrailsExtension } from "../extensions/xiegent-guard/guardrails/index.ts";
import { scanPowerShell } from "../extensions/xiegent-guard/guardrails/powershell.ts";
import xiegentReads from "../extensions/xiegent-guard/reads/index.ts";
import { markPending, resetEndReviewStore, resolveRepo } from "../extensions/shared/end-review-state.ts";
import { readsSameInPowerShell } from "../extensions/shared/shell-call.ts";

const slash = (p) => p.replaceAll("\\", "/");

function tempDir(t) {
	const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ps-guard-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function gitRepo(t, files = {}) {
	const dir = tempDir(t);
	const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
	git("init", "-q", "-b", "main");
	for (const [name, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), text);
	}
	git("add", "-A");
	git("commit", "-q", "--allow-empty", "-m", "init");
	return dir;
}

/** The three guard extensions as one session: guardrails and the gate of a lead, the read guard of a child that does not edit. */
function session(t, { cwd = tempDir(t), env = {}, ...guardrails } = {}) {
	const load = (extension) => {
		const handlers = { tool_call: [], tool_result: [] };
		extension({ on: (name, fn) => handlers[name]?.push(fn), registerCommand() {}, registerTool() {}, sendMessage() {} });
		return handlers;
	};
	const lead = load(guardrailsExtension({ liveRoot: tempDir(t), child: false, linkedDeps: { env: {} }, ...guardrails }));
	const gate = load((pi) => xiegentGate(pi, { env: { ...process.env, ...env } }));
	const reads = load(xiegentReads);
	const event = (command, toolName) => ({ type: "tool_call", toolName, toolCallId: "1", input: { command } });
	return {
		cwd,
		call(command, toolName = "powershell", dir = cwd) {
			for (const fn of [...lead.tool_call, ...gate.tool_call]) {
				const r = fn(event(command, toolName), { cwd: dir });
				if (r?.block) return r.reason;
			}
			process.env.PI_TASK_DEPTH = "1";
			try {
				for (const fn of reads.tool_call) {
					const r = fn(event(command, toolName), { cwd: dir });
					if (r?.block) return r.reason;
				}
			} finally {
				delete process.env.PI_TASK_DEPTH;
			}
			return undefined;
		},
		result(command, isError = false, toolName = "powershell") {
			for (const fn of lead.tool_result) fn({ ...event(command, toolName), type: "tool_result", isError, content: [] }, { cwd });
		},
	};
}

/** The same script as the powershell tool gets it, and as a bash call starts it. */
const bothWays = (script) => [
	["powershell", script],
	["bash", `pwsh -NoProfile -Command '${script.replaceAll("'", "'\\''")}'`],
];

test("removing the home folder is refused, also by the names $env:USERPROFILE and $env:HOME", (t) => {
	// Each system sets only one of the two by itself.
	const unset = process.platform === "win32" ? "HOME" : "USERPROFILE";
	const saved = process.env[unset];
	delete process.env[unset];
	t.after(() => {
		if (saved !== undefined) process.env[unset] = saved;
	});
	const { call } = session(t);
	for (const target of ["$env:USERPROFILE", "$env:HOME", "$HOME", "~", '"$env:USERPROFILE"', "$env:USERPROFILE/*"]) {
		for (const [tool, command] of bothWays(`Remove-Item -Recurse -Force ${target}`)) assert.match(String(call(command, tool)), /was not run: it removes or moves/, `${tool}: ${command}`);
	}
	assert.equal(call("Remove-Item -Recurse -Force $env:USERPROFILE/x/build"), undefined, "a folder inside it");
	for (const script of ["$null = Remove-Item -Recurse -Force $HOME", 'cmd /c "rmdir /s /q $HOME"', 'cmd /c "rd /s /q %USERPROFILE%"', `cmd /c "rd /s /q ${os.homedir()}"`]) {
		for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /was not run: it removes or moves/, `${tool}: ${command}`);
	}
	for (const command of [`cmd /c "rd /s /q ${os.homedir()}"`, 'cmd //c "rd /s /q %USERPROFILE%"']) assert.match(String(call(command, "bash")), /was not run: it removes or moves/, command);
	for (const script of ["[string[]]$x = Remove-Item -Recurse -Force $HOME", "if (Test-Path x) { 1 } Remove-Item -Recurse -Force $HOME", 'cmd /c "rd/s/q %USERPROFILE%"', 'cmd /c "if exist x rd /s /q %USERPROFILE%"', 'cmd /c "if exist x (rd /s /q %USERPROFILE%)"']) {
		for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /was not run: it removes or moves/, `${tool}: ${command}`);
	}
	for (const script of ['Remove-Item -Path "$($env:USERPROFILE)" -Recurse -Force', "[System.IO.Directory]::Delete($HOME, $true)", "Remove-Item (Resolve-Path ~) -Recurse -Force", "Remove-Item (Join-Path $HOME '*') -Recurse -Force", "$d = Join-Path $HOME '*'; Remove-Item $d -Recurse", "Get-ChildItem $HOME | Remove-Item -Recurse"]) {
		for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /was not run: it removes or moves/, `${tool}: ${command}`);
	}
	// PowerShell has the aliases rm, rmdir, mv and cp on Windows only: elsewhere the programs of that name run.
	if (process.platform !== "win32") for (const script of ["rm -rf $HOME", "rm -rf ~", "rm -rf /usr", "$null = rm -rf $HOME"]) {
		for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /was not run: it removes or moves/, `${tool}: ${command}`);
	}
	// The folder that is listed is emptied by its names.
	for (const script of [
		"Get-ChildItem $HOME -Name | ForEach-Object { Remove-Item -Recurse -Force \"$HOME/$_\" }",
		"Set-Location ~; Get-ChildItem -Name | % { Remove-Item \"$HOME/$_\" -Recurse -Force }",
		"Get-ChildItem $HOME -Name | % { Move-Item \"$HOME/$_\" /tmp/old }",
	]) for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /was not run: it removes or moves/, `${tool}: ${command}`);
	for (const script of [
		"Get-ChildItem ~ -Filter *.log | % { if ($_.Length -eq 0) { Remove-Item $_ } }",
		"Get-ChildItem $HOME -Filter *.dmp -File | ForEach-Object { if ($_.LastWriteTime -lt (Get-Date).AddDays(-7)) { Remove-Item $_.FullName -Force } }",
	]) for (const [tool, command] of bothWays(script)) assert.equal(call(command, tool), undefined, `${tool}: ${command}`);
	assert.match(String(call("Get-ChildItem / -Filter USR | Remove-Item -Recurse")), /was not run: it removes or moves/);
	for (const script of [
		"Get-Item ~ | ? { $_.Name -match 'a' } | ri -r -fo",
		"$HOME, '/tmp/x' | Where-Object { $_ -match 'a' } | Remove-Item -Recurse -Force",
		"Get-ChildItem $HOME -Filter x.txt | ForEach-Object { Remove-Item $_.DirectoryName -Recurse -Force }",
		"Set-Location ~; $items = Get-ChildItem -Force; $items | Where-Object { $_.Name -ne '.ssh' } | Remove-Item -Recurse -Force",
		"Set-Location ~; (Get-ChildItem -Directory) | Where-Object { $_.Name -notlike 'keep*' } | Remove-Item -Recurse -Force",
		"Set-Location ~; @(Get-ChildItem -Force) | ? { $_.Name -notin '.ssh', '.config' } | ri -r -fo",
		"Set-Location ~; $items = Get-ChildItem; $items | Where-Object { $_.PSIsContainer } | Move-Item -Destination /tmp/old",
		"$v = '{0}' -f $HOME; Remove-Item $v -Recurse -Force",
		`Set-Location ${path.posix.dirname(slash(os.homedir()))}; Get-ChildItem -Filter ${path.basename(os.homedir())} | Remove-Item -Recurse -Force`,
	]) for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /was not run: it removes or moves/, `${tool}: ${command}`);
	// PowerShell in a function or a `case` branch is found by the reading of the whole line.
	for (const command of ["f() { pwsh -c 'Remove-Item ~ -Recurse -Force'; }; f", "case a in a) pwsh -c 'Remove-Item ~ -Recurse -Force';; esac"]) assert.match(String(call(command, "bash")), /was not run: it removes or moves/, command);
	// A folder that is listed counts as a whole, also when the pipeline picks by name in it. Below it the entries go.
	for (const script of ["Set-Location ~; Get-ChildItem -Filter x-* | Remove-Item", "Get-ChildItem $HOME/x-* | Remove-Item -Recurse", "Get-ChildItem ~/Downloads -Filter *.zip | Where-Object { $_.Length -gt 5MB } | Remove-Item"])
		for (const [tool, command] of bothWays(script)) assert.equal(call(command, tool), undefined, `${tool}: ${command}`);
	for (const listed of [
		"$HOME -Filter *.log", "$HOME | ? { $_.Name -like 'x-*' }", "$HOME | Where-Object { $_.PSIsContainer # -and $_.Name -eq 'old'\n}", "$HOME -Exclude x-* | Sort-Object Name | Select-Object -First 5",
		"$HOME", "$HOME -Filter *", "$HOME -Filter *.*", "$HOME -File", "$HOME -Exclude x-*", "$HOME | ? { $_.Name -ne 'x' }", "$HOME | ? { $_.Name -notlike 'x-*' }", "$HOME | ? { -not ($_.Name -like 'x-*') }",
		"$HOME | ? { !($_.Name -eq 'x') }", "$HOME | ? { $_.Name -like '*' }", "$HOME | ? { $_.Name -match '\\w+' }", "$HOME | ? { $_.Name -match '[a-z]' }", "$HOME | ? { $_.FullName -like \"$HOME/*\" }",
		"$HOME | ? { $_.Name -like 'x-*' -or $_.Length -gt 0 }", "$HOME | ? Length -gt 5", "$HOME -Filter x-* | Out-Null; Get-ChildItem $HOME",
		"$HOME, build", "$HOME, build -Filter *", "$HOME -Include *.log,* -Recurse", "$HOME | ? { -not ($_.PSIsContainer -and $_.Name -eq 'keep') }", "$HOME | ? { ($_.Name -like 'keep*') -eq $false }", "$HOME | ? { $_.Name -like 'x-*' -xor $true }",
		"$HOME -Filter x.txt | Split-Path -Parent", "$HOME -Filter x.txt | ForEach-Object { $_.DirectoryName }", `${path.posix.dirname(slash(os.homedir()))} -Filter ${path.basename(os.homedir())}`,
		`${path.posix.dirname(slash(os.homedir()))} -Directory -Filter ${path.basename(os.homedir())} | Where-Object { $_.Name -eq '${path.basename(os.homedir())}' }`,
	]) for (const [tool, command] of bothWays(`Get-ChildItem ${listed} | Remove-Item -Recurse -Force`)) assert.match(String(call(command, tool)), /was not run: it removes or moves/, `${tool}: ${command}`);
	for (const command of ["rm -rf ./build", "Get-ChildItem build -Filter *.log | Remove-Item", "Remove-Item (Join-Path $HOME 'x/build') -Recurse", "[IO.File]::Delete('build/a.txt')", 'cmd /c "rd /s /q build"', 'cmd /c "if exist build rd /s /q build"', 'cmd /c "del /f /q out.log"']) assert.equal(call(command), undefined, `${command}: in the project`);
	// Without a value the name is empty, and what follows it is the whole path.
	if (process.platform !== "win32") for (const target of [os.homedir(), "/usr"]) {
		for (const [tool, command] of bothWays(`Remove-Item -Recurse -Force $env:${unset}${target}`)) assert.match(String(call(command, tool)), /was not run: it removes or moves/, `${tool}: ${command}`);
	}
});

test("removing the disk or a system folder is refused", { skip: process.platform === "win32" && "POSIX paths" }, (t) => {
	const { call } = session(t);
	for (const command of ["Remove-Item -Recurse -Force /", "rm -r -fo /usr", "Get-ChildItem /usr -Filter bin | Remove-Item -Recurse -Force", "Get-ChildItem / | ? { $_.Name -in 'usr', 'opt' } | ri -r -fo"]) assert.match(String(call(command)), /was not run: it removes or moves/, command);
});

test("removing the Windows folder or the drive is refused", { skip: process.platform !== "win32" && "Windows paths" }, (t) => {
	const { call } = session(t);
	for (const command of ["Remove-Item -Recurse -Force $env:SystemRoot", `Remove-Item -Recurse -Force ${path.parse(os.homedir()).root}`, "Remove-Item -Recurse -Force $env:USERPROFILE\\*"]) {
		assert.match(String(call(command)), /was not run: it removes or moves/, command);
	}
});

test("a write to the live checkout is refused, not run write-protected; a read of it passes", (t) => {
	const live = gitRepo(t, { "package.json": "{}" });
	const { call } = session(t, { cwd: tempDir(t), liveRoot: live, shield: true });
	for (const command of [`Set-Content '${live}/package.json' x`, `'x' > '${live}/README.md'`, `Set-Location '${live}'; 'x' | Out-File notes.txt`, `Remove-Item -Recurse '${live}'`, `$null = New-Item -Force '${live}/a.txt'`, `$null = Remove-Item -Recurse '${live}'`, `cmd /c "copy a.txt ${live}"`, `Set-Content (Join-Path '${live}' 'a.txt') x`, `$d = Join-Path '${live}' 'src'; Set-Content (Join-Path $d 'a.txt') x`, `npm --prefix '${live}' install`]) {
		assert.ok(String(call(command)).includes(live) || slash(String(call(command))).includes(slash(live)), command);
	}
	for (const command of [`Get-Content '${live}/package.json'`, `Get-ChildItem '${live}' | Where-Object { $_.Length -gt 1 }`]) assert.equal(call(command), undefined, command);
});

test("a value the reader works out only adds to what it refuses without it", (t) => {
	const live = gitRepo(t, { "package.json": "{}", "src/a.ts": "x" });
	const parent = path.dirname(live);
	const elsewhere = tempDir(t);
	const { call } = session(t, { cwd: tempDir(t), liveRoot: live, shield: false });
	for (const script of [
		// The files a pattern picks lie anywhere below the folder.
		`Get-ChildItem '${parent}' -Recurse -Directory -Filter node_modules | Remove-Item -Recurse -Force`,
		`Get-ChildItem '${parent}' -Recurse -Include *.log,package.json | Remove-Item`,
		`Get-ChildItem -Filter:*.ts '${live}' | Remove-Item`,
		// A file found from one folder is the same file from another.
		`Set-Location '${live}'; $p = Resolve-Path package.json; Set-Location '${elsewhere}'; Set-Content $p x`,
		`Push-Location '${live}'; $d = (Resolve-Path src).Path; Pop-Location; Copy-Item a.txt "$d/a.txt"`,
		`Push-Location '${live}'; $d = Convert-Path src; Pop-Location; Copy-Item a.txt $d`,
		`Set-Location '${live}'; $env:GIT_DIR = Resolve-Path .git; Set-Location '${elsewhere}'; git reset --hard`,
		// A member that is not the path of the file.
		`$d = Get-Item '${live}'; Remove-Item -Recurse -Force $d.Parent.FullName`,
		`$d = Get-Item '${live}'; Copy-Item a.txt $d.FullName/a.txt`,
		`& (Join-Path '/opt' 'tool') '${live}/a.txt'`,
	]) for (const [tool, command] of bothWays(script)) assert.ok(call(command, tool), `${tool}: ${command}`);
	// Bash runs the group in a shell of its own; PowerShell would stay in the last folder.
	assert.ok(call(`cd ${slash(live)}; (cd ${slash(elsewhere)}; ls); echo x > "$(pwd)/y"`, "bash"));
	for (const command of ["npm install --dir /tmp/x", "npm ci --cwd /tmp/x", "npm -s ci", "npm -C . ci", 'cmd /c "npm install" left-pad']) assert.ok(call(command, "bash", live), command);
	for (const command of ["npm install -- -C /tmp/x", "pnpm install --dir /tmp/x -C ."]) assert.ok(call(command, "bash", live), command);
	for (const command of ["npm install -C /tmp/x", "pnpm --dir /tmp/x install", "yarn --cwd /tmp/x install", "npm -g install typescript", "npm -g ls"]) assert.equal(call(command, "bash", live), undefined, command);
});

test("a bash line is judged as bash, not by what PowerShell would make of it", (t) => {
	const live = gitRepo(t, { "package.json": "{}" });
	const { call } = session(t, { cwd: gitRepo(t), liveRoot: live, shield: false });
	for (const command of [
		`out=/tmp/diff; git -C ${slash(live)} diff > $out.patch; echo "$(wc -l < $out.patch)"`,
		`f=/tmp/pkg; cp ${slash(live)}/package.json $f.json; echo "$(date)"`,
		'f=/tmp/cfg; cp .git/config $f.bak; echo "$(date)"',
		`o=/tmp/o; diff ${slash(live)}/package.json package.json > \${o}.diff; pwd`,
		`(cd ${slash(live)} && git log -1 --oneline); touch "$(pwd)/done.txt"`,
		// A closing quote ends a word in PowerShell only.
		'rm -rf "$HOME"/.cache/foo',
		'mv "$HOME"/a.txt /tmp/b.txt',
		'OUT=$(mktemp -d); npm test; rm -rf "$OUT"/*',
		'rm -rf "$PREFIX"/lib "$PREFIX"/bin',
		"rm -rf ~/{.cache,.npm}/foo",
		'cd "$HOME"/proj && rm -rf *',
		'[ -d "$OUT" ] && rm -rf "$OUT"/*',
	]) for (const tool of ["bash", "bg_run"]) assert.equal(call(command, tool), undefined, `${tool}: ${command}`);
});

test("a write into the git folder is refused", (t) => {
	const { call } = session(t);
	for (const command of ["'x' > .git/config", "Set-Content .git/xiegent-verify.json '{}'", "Remove-Item -Recurse .git", "$null = New-Item -Force .git/hooks/pre-push", 'cmd /c "echo x > .git/config"', 'cmd /c "del /q .git\\config"', 'cmd /c "xcopy /y a.txt .git\\hooks"', 'cmd /c "xcopy a.txt .git\\hooks /Y"', "Set-Content (Join-Path .git 'config') x"]) assert.match(String(call(command)), /Blocked a write to .*\.git/, command);
	const git = `${slash(gitRepo(t))}/.git`;
	for (const script of [
		`$v = [IO.Path]::Combine('${git}', 'config'); & cmd /c "del /q $v"`, `$v = '${git}'; $v += '/config'; & cmd /c "del /q $v"`, `$v = '{0}/{1}' -f '${git}', 'config'; & cmd /c "del /q $v"`,
		`$v = Join-Path '${git}' 'config'; & cmd /c "del /q $v"`, `$v = '${git}' + '/config'; & cmd /c "del /q $v"`,
	]) for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /Blocked a write to .*\.git/, `${tool}: ${command}`);
});

test("a script that is written down and run, or fed to a program, is judged by its text", (t) => {
	const live = gitRepo(t, { "package.json": "{}" });
	const { call } = session(t, { cwd: tempDir(t), liveRoot: live, shield: false });
	const here = (text) => `@'\n${text}\n'@`;
	for (const script of [
		`Set-Content docs/a.md ${here("If git hangs, it's safe:\nrm -f .git/index.lock")}`,
		`Set-Content docs/a.md ${here("It's safe:\ngit push origin main")}`,
		`gh pr create --title x --body ${here("Install:\nnpm ci")}`,
		`$o = @{ cmd = 'cp a.txt b.txt'; copy = 'b.txt' }; $o.cmd`,
	]) for (const [tool, command] of bothWays(script)) assert.equal(call(command, tool), undefined, `${tool}: ${command}`);
	const write = `cp a.txt '${slash(live)}/a.txt'`;
	const python = `open("${slash(live)}/a.txt", "w").write("x")`;
	for (const script of [
		`${here(`# it's\n${write}`)} | bash`,
		`bash -c ${here(write)}`,
		`iex ${here(write)}`,
		`$s = ${here(write)}; Invoke-Expression $s`,
		`$s = ${here(write)}; $s | bash`,
		`${here(write)} | pwsh -NoProfile -Command -`,
		`${here(python)} | python -`,
		`$s = ${here(python)}; $s | python3 -`,
		`Set-Content /tmp/s.py ${here(python)}\npython3 /tmp/s.py`,
		`${here(python)} | Set-Content /tmp/s.py\npython3 /tmp/s.py`,
		`${here(python)} > /tmp/s.py\npython3 /tmp/s.py`,
		`${here(`Remove-Item ${slash(live)}/package.json`)} | Out-File w.ps1\n& ./w.ps1`,
		`Set-Content w.ps1 ${here("Remove-Item ~ -Recurse -Force")}\n./w.ps1`,
		`Set-Content w.ps1 ${here("Remove-Item ~ -Recurse -Force")}\npwsh -File w.ps1`,
		`Set-Content w.sh 'rm -rf ${slash(live)}/src'; bash w.sh`,
		`Set-Content w.sh ${here("echo x > .git/config")}\nbash w.sh`,
		`${here(python)} | uv run python -`,
		`${here(python)} | py -3 -`,
		`${here(python)} | /usr/bin/env python3 -`,
		`python -c ${here(python)}`,
		`$o = @{ cmd = Set-Content '${live}/a.txt' x; copy = 1 }`,
		`$o = @{⏎  cmd = 'a'⏎  copy = $(Set-Content '${live}/a.txt' x)⏎}`.replaceAll("⏎", "\n"),
		`${here("it's")} | Set-Content '${live}/a.txt'`,
		`git commit -m ${here("it's")}; Set-Content '${live}/a.txt' x`,
	]) for (const [tool, command] of bothWays(script)) assert.ok(call(command, tool), `${tool}: ${command}`);
});

test("what a script does to files of the live checkout is refused, also through a job, a method or a text it puts together", (t) => {
	const live = slash(gitRepo(t, { "package.json": "{}" }));
	const { call } = session(t, { cwd: tempDir(t), liveRoot: live, shield: false });
	for (const script of [
		`Get-ChildItem '${live}' -Recurse | Sort-Object LastWriteTime | Select-Object -Last 5`,
		`$t = Get-Content '${live}/package.json' -Raw; $t.Length`,
		`git -C '${live}' log -1; Get-ChildItem '${live}'`,
	]) for (const [tool, command] of bothWays(script)) assert.equal(call(command, tool), undefined, `${tool}: ${command}`);
	// In the folder itself, with texts only.
	for (const script of ["$n = 'ab'; $n.Trim()", "$n = 'a'; $n += 'b'; $m = $n.Trim(); $m", "$n = 'a b'; $m = $n.Substring(0, 1); $m"])
		for (const [tool, command] of bothWays(script)) assert.equal(call(command, tool, live), undefined, `${tool}: ${command}`);
	for (const script of [
		`Get-ChildItem '${live}' | Where-Object { $_.LastWriteTime -gt (Get-Date).AddDays(-1) } | ForEach-Object { $_.Delete() }`,
		`Get-ChildItem '${live}' | ForEach-Object { $_.MoveTo($_.FullName.Replace('a', 'b')) }`,
		`Get-ChildItem '${live}' -Filter x-* | Remove-Item`,
		`$env:GIT_DIR = '${live}/.git'; git commit -am x`,
		`$env:CI = 1; git -C '${live}' commit -am x`,
		`Set-Item Env:GIT_DIR '${live}/.git'; git commit -am x`,
		`Start-Job { Remove-Item '${live}/package.json' }`,
		`Start-Job { npm ci } -WorkingDirectory '${live}'`,
		`Start-Job { npm test } -InitializationScript { Set-Location '${live}'; npm ci }`,
		`Get-ChildItem '${live}' | ForEach-Object { $_.LastWriteTime = (Get-Date).AddDays(-1) }`,
		`Get-ChildItem '${live}' | ForEach-Object { $_.Replace('a', 'b') }`,
		`$f = Get-Item '${live}/package.json'; $f.Replace('b.txt', 'c.txt')`,
		`$f = New-Object System.IO.FileInfo '${live}/package.json'; $f.Replace('b.txt', $null)`,
		`[System.IO.FileInfo]$f = 'a.txt'; $f.Replace('${live}/package.json', $null)`,
		`$f = 'a.txt' | Get-Item; $f.Replace('${live}/package.json', $null)`,
		`$f = 'x'; foreach ($f in Get-ChildItem '${live}') { $f.Replace('b.txt', $null) }`,
		`$p = @{}; $p.Add('Path', '${live}/src'); Remove-Item @p -Recurse`,
		`& "./node_modules/.bin/rimraf" '${live}/src'`,
		`. "./lib.ps1"; Clear-Tree '${live}/src'`,
		`$v = '{0}/{1}' -f '${live}', 'package.json'; [IO.File]::Delete($v)`,
		`$v = [IO.Path]::Combine('${live}', 'package.json'); & cmd /c "del /q $v"`,
		`$v = '{0}/{1}' -f '${path.posix.dirname(live)}', '${path.posix.basename(live)}'; [IO.Directory]::Delete($v, $true)`,
		`$v = [IO.Path]::Combine('${path.posix.dirname(live)}', '${path.posix.basename(live)}'); [IO.Directory]::Delete($v, $true)`,
	]) for (const [tool, command] of bothWays(script)) assert.ok(call(command, tool), `${tool}: ${command}`);
});

test("an install into linked node_modules is refused", (t) => {
	const shared = tempDir(t);
	const cwd = tempDir(t);
	fs.writeFileSync(path.join(cwd, "package.json"), "{}");
	fs.symlinkSync(shared, path.join(cwd, "node_modules"), process.platform === "win32" ? "junction" : "dir");
	const { call } = session(t, { cwd });
	for (const script of ["npm ci", "cmd /c npm ci", "$r = npm ci", "$env:CI = '1'; npm install", "if (Test-Path package.json) { npm install left-pad }"]) {
		for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /inked node_modules/, `${tool}: ${command}`);
	}
	assert.equal(call("npm test"), undefined);
	assert.equal(call("$x = 'npm ci'"), undefined, "a text, not a command");
	// In a folder below, through cmd: refused in the linked project, not in one with its own node_modules.
	const own = tempDir(t);
	for (const dir of [cwd, own]) {
		fs.mkdirSync(path.join(dir, "apps", "web"), { recursive: true });
		for (const project of [dir, path.join(dir, "apps", "web")]) fs.writeFileSync(path.join(project, "package.json"), "{}");
	}
	for (const command of ["cd apps/web && npm install", 'cmd /c "cd apps\\web && npm install"', 'cmd //c "cd apps/web && npm ci"', 'cmd /c "cd apps/web && call npm ci"', 'cmd /c "cd ./apps/web && npm.cmd" ci', "cmd /c \"bash -c 'npm ci'\""]) {
		for (const tool of command.startsWith("cmd /c") ? ["bash", "powershell"] : ["bash"]) {
			assert.match(String(call(command, tool)), /inked node_modules/, `${tool}: ${command}`);
			assert.equal(call(command, tool, own), undefined, `${tool}: ${command}`);
		}
	}
});

test("a program that ran before an install counts, as in bash: it may have linked node_modules", (t) => {
	const { call } = session(t);
	for (const script of ["node -e \"require('fs').symlinkSync('a','node_modules')\"; npm ci", "New-Item -ItemType SymbolicLink node_modules -Target ../a; npm ci", "node x.mjs\nnpm ci"]) {
		for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /A program that ran earlier/, `${tool}: ${command}`);
	}
	for (const shell of ["pwsh", "/usr/local/bin/pwsh", '"/c/Program Files/PowerShell/7/pwsh.exe"']) assert.match(String(call(`node x.mjs; ${shell} -c 'npm ci'`, "bash")), /A program that ran earlier/, shell);
	for (const command of ["pwsh -c 'echo x'; node x.mjs; pwsh -c 'npm ci'", "bash -c \"node x.mjs; pwsh -c 'npm ci'\"", "node x.mjs; bash -c \"pwsh -c 'npm ci'\"", "bash -c 'node x.mjs'; pwsh -c 'npm ci'"]) assert.match(String(call(command, "bash")), /A program that ran earlier/, command);
	for (const script of ["npm ci; npm test", "Write-Host 'x'; npm ci", "$env:CI = '1'; npm ci", "npm ci; node x.mjs; npm test"]) {
		for (const [tool, command] of bothWays(script)) assert.equal(call(command, tool), undefined, `${tool}: ${command}`);
	}
	for (const command of ["echo x; pwsh -c 'npm ci'", "pwsh -c 'npm ci'; echo x; pwsh -c 'npm test'", "pwsh -c 'npm ci'; node x.mjs", "pwsh -c 'npm ci'; pwsh -c 'npm test'", 'pwsh -c \'npm ci\'; cmd /c "npm test"', "bash -c \"pwsh -c 'npm ci'\"", "bash <<'E'\npwsh -c 'npm ci'\nE"]) assert.equal(call(command, "bash"), undefined, command);
});

test("bash and PowerShell read the words of a check alike only when each quote ends its word", () => {
	for (const text of ["node a.mjs 'src/a''b.ts'", "node a.mjs 'a'b", "node a.mjs 'a'\"b\"", "node a.mjs ''"]) assert.equal(readsSameInPowerShell(text), false, text);
	for (const text of ["npm test -- 'a b' && git push", "npm test -- --x='a b'", 'git commit -m "a b"']) assert.equal(readsSameInPowerShell(text), true, text);
});

test("a role may write below a temp folder with a drive in inline code, not elsewhere on that drive", (t) => {
	const { call } = session(t);
	const before = process.env.TEMP;
	t.after(() => (before === undefined ? delete process.env.TEMP : (process.env.TEMP = before)));
	process.env.TEMP = "D:\\a\\_temp";
	for (const at of ["D:\\a\\_temp/x.yml", "D:/a/_temp/x.yml"]) assert.equal(call(`python3 -c "open(r'${at}','w').write('a')"`, "bash"), undefined, at);
	// One letter in front of a colon is a drive at the start of a word only: these name the file behind the colon.
	for (const at of ["D:\\a\\repo/x.yml", "D:/a/repo/x.yml", "D:\\a\\_temp/../x.yml", "/tmp/x:/repo/x.yml", "/tmp/a-b:/repo/x.yml", "-o:/repo/x.yml", "build/x:/repo/x.yml"]) assert.match(String(call(`python3 -c "open(r'${at}','w').write('a')"`, "bash")), /Do not modify source files/, at);
});

test("a forced push and an amend are refused, in the powershell tool and in pwsh started from bash", (t) => {
	const { call } = session(t);
	for (const script of [
		"git push --force",
		"git commit --amend --no-edit",
		"git push origin main -f 2>&1 | Select-Object -Last 3",
		"npm test; if ($?) { git push --force-with-lease }",
		"'git push --force' | bash",
		"echo 'git push --force' | bash",
		"@'\ngit push --force\n'@ | sh -s",
		"$s = @'\ngit push --force\n'@\n$s | pwsh -NoProfile -Command -",
		"git add -A `\n  ; git commit --amend -m \"it's done\"",
		"& git push origin +main",
		'cmd /c "git push --force"',
		"& cmd.exe /d /c 'cd sub && git push -f'",
		"$r = & 'C:\\Program Files\\Git\\bin\\git.exe' push --force",
		'cmd /c "call git push --force"',
		'cmd /c "start /wait git push --force"',
		"cmd /c \"echo it's done & git push --force\"",
		'cmd /c "if exist x (echo y) else git push --force"',
		'cmd /c "npm test & if %errorlevel% equ 0 git push --force"',
		'cmd /c "git push --force" origin main',
		'cmd /c "git commit" --amend',
		'cmd /c "cd ./ && git.exe" push --force',
		"cmd /c \"bash -c 'git push --force'\"",
		'$cmd = "git push origin $branch --force"; Invoke-Expression $cmd',
	]) {
		for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /force push, amend, and branch deletion are blocked/, `${tool}: ${command}`);
	}
	for (const command of ['cmd /c "git push --force"', "cmd //c git commit --amend", '"C:\\Windows\\System32\\cmd.exe" /c "git push --force"', '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "git push --force"']) assert.match(String(call(command, "bash")), /force push, amend, and branch deletion are blocked/, command);
	// (The last one: code among the words of Windows PowerShell runs, whatever its stdin holds.)
	for (const command of ["pwsh <<'EOF'\ngit push --force\nEOF", "p''wsh -c 'git push --force'", "powershell -NoProfile 'git push --force' <<'EOF'\nx\nEOF"]) assert.match(String(call(command, "bash")), /force push, amend, and branch deletion are blocked/, command);
	assert.equal(call('cmd /c git commit -m "never use --amend"', "bash"), undefined, "a quoted message");
	for (const script of ["$h['a-b'] = 'git push --force'", "$x = @{ a = 'git push --force' }", "$x -eq 'git push --force'", "$x = 'git push --force'", '$x = "a = git push --force"', "$r = git status --short; $r.Count", "cmd /c dir", 'cmd /c "git push origin main"', "git commit -m 'never git push --force'", "Write-Output 'git push --force'", "# git commit --amend\ngit status"]) {
		for (const [tool, command] of bothWays(script)) assert.equal(call(command, tool), undefined, `${tool}: ${command}`);
	}
	const worker = session(t, { env: { XIEGENT_ORCA_WORKER: "on" } });
	assert.match(String(worker.call("git push --force")), /force push, amend/, "an Orca worker");
});

test("a statement is read wherever PowerShell runs one", (t) => {
	const { call } = session(t);
	const places = [
		"X", "& { X }", ". { X }", "1..3 | % { X }", "1..3 | ForEach-Object { X }", "1 | ForEach-Object -Parallel { X }", "try { npm test } catch { X }",
		"try { X } finally { 1 }", "@(X)", "'a' + (X)", "!(X)", "-not (X)", "while (X) { 1 }", "do { 1 } until (X)", "return (X)", "function f { X }; f",
		"[void]$(X)", "X > $null", "X 2>&1 | Out-Null", "X | Tee-Object out.txt", "$x = @(X)", "$x = $(X)", "$x = (X) -join ''",
		"$ok = $true; if ($ok) { X }", "$x, $y = 1, 2; X", "$null = & { X }", ":outer foreach ($i in 1) { X }", "switch -Regex ($x) { 'a' { X } }",
		"$x = switch ($y) { 1 { X } }", "$x = foreach ($i in 1) { X }", "$x = try { X } catch { }", "throw (X)", "$a ? (X) : 1", "$job = Start-Job { X }",
		"$t = Measure-Command { X }", "$x=X;", "npm test; X", "npm test\nX", "npm test && X", "npm test || X", "if ($LASTEXITCODE -eq 0) { X } else { 1 }",
		"if ($a) { 1 } elseif ($b) { X }", "if ($a) { 1 } else { X }", "foreach ($i in 1..2) { X }", "for ($i=0; $i -lt 2; $i++) { X }", "$s = { X }; & $s",
		"Write-Output \"$(X)\"", "$h = @{ A = 1; B = X }", "$o = [pscustomobject]@{ A = (X) }", "# note\nX", "<# note #> X", "X # note", "$env:A='1'; X",
		"Set-Location sub; X", "Push-Location sub; X; Pop-Location", "param([string]$b) X", "[Console]::OutputEncoding = [Text.Encoding]::UTF8; X",
		"$ErrorActionPreference = 'Stop'; X", "$x = 'a=b'; X", "$x = \"it's\"; X", "$x = 'say \"hi\"'; X", "$m = @'\nit's = \"x\"\n'@\nX",
		"$x = $a -eq 1; X", "$r = & X", "git status & X", "npm test &\nX", "$x += X", "$script:x = X", "$x.y.z = X", "$x[0] = X", "$x['a=b'] = X",
		"$x = if ($a) { 1 } else { X }", "[Parameter()]$x = X", "if ($a) { 1 }; X", "try { 1 } catch { 2 } X", "foreach ($i in 1) { 1 } X",
		"function g { 1 } X", "$x=X", "[string]$x = X", "[string[]]$x = X", "[int]$a, [string]$b = X", "$o.P = X", "$x = $y = X", "$env:X = X", "${x y} = X",
		"$r['a-b'] = X", "$r[$i + 1] = X", "[pscustomobject]@{ A = X }", "foreach ($l in X) { $l }", "if ($a) { 1 } X", "$x = X | Out-String",
	];
	for (const place of places) {
		const at = (statement) => place.replace(/(?<![A-Z:])X(?![A-Z])/, () => statement);
		for (const [tool, command] of bothWays(at("git push --force"))) assert.match(String(call(command, tool)), /force push/, `${tool}: ${command}`);
		assert.match(String(call(at("Remove-Item -Recurse -Force $HOME"))), /was not run: it removes or moves/, place);
		assert.equal(call(at("git status")), undefined, place);
	}
});

test("a commit waits for the end review of its own repository", (t) => {
	const repo = gitRepo(t);
	const other = gitRepo(t);
	const saved = process.env.XIEGENT_END_REVIEW;
	process.env.XIEGENT_END_REVIEW = "on";
	t.after(() => {
		process.env.XIEGENT_END_REVIEW = saved;
		resetEndReviewStore();
	});
	markPending(resolveRepo(repo), { at: Date.now(), taskId: "t1" });
	const { call } = session(t, { cwd: other });
	for (const [tool, command] of bothWays(`Set-Location '${slash(repo)}'; git commit -m 'x'`)) assert.match(String(call(command, tool)), /review/i, `${tool}: ${command}`);
	assert.equal(call("git commit -m 'x'"), undefined, "another repository");
	assert.equal(call(`Set-Location '${slash(repo)}'; git status`), undefined, "no commit");
});

test("gh pr merge needs its checks; the documented helper line passes", (t) => {
	const live = gitRepo(t, { "scripts/pr-merge-ready.mjs": "" });
	const helperPath = `${slash(live)}/scripts/pr-merge-ready.mjs`;
	const { call } = session(t, { cwd: tempDir(t), liveRoot: live, bucketHelper: { helperPath } });
	for (const command of ["gh pr merge 5 --auto --squash", "gh pr merge 5 --squash", "gh pr checks 5; if ($?) { gh pr merge 5 --squash }"]) assert.match(String(call(command)), /gh pr merge/, command);
	const ready = `node ${helperPath} 5 --repo a/b && gh pr merge 5 --repo a/b --squash`;
	assert.equal(call(ready), undefined);
	assert.equal(call(`${ready} --subject "fix(guard): it's #5; done"`), undefined, "quoted text that both shells read alike");
	// PowerShell ends a statement at a lone CR and a quoted text at `\\"`; bash does neither.
	for (const command of [`${ready} #\rgh pr merge 9 --repo a/b --squash`, `${ready} --body "a\\" ; gh pr merge 9 --repo a/b --squash ; echo \\"b"`]) assert.match(String(call(command)), /gh pr merge/, JSON.stringify(command));
	for (const script of ["Write-Output x #\rgh pr merge 9 --squash", 'Write-Output "a\\" ; gh pr merge 9 --squash ; Write-Output \\"b"', 'cmd /c "gh pr merge 9 --squash"', 'cmd /c "npm test & if %errorlevel% equ 0 gh pr merge 9 --squash"']) {
		for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /gh pr merge/, JSON.stringify(command));
	}
	for (const [tool, command] of bothWays("$r = gh pr merge 9 --squash")) assert.match(String(call(command, tool)), /gh pr merge/, command);
	// After the documented line, a merge inside another shell is read too.
	const inside = [`pwsh -Command '${"Write-Output x #\rgh pr merge 9 --repo a/b --squash"}'`, "pwsh -Command gh pr merge 9 --repo a/b --squash", 'cmd //c "gh pr merge 9 --repo a/b --squash"', 'cmd /c "gh pr merge 9 --repo a/b --squash"'];
	for (const tail of inside) for (const join of ["; ", " && "]) assert.match(String(call(ready + join + tail, "bash")), /gh pr merge/, JSON.stringify(join + tail));
	assert.match(String(call(`${ready} && pwsh -Command gh pr merge 9 --repo a/b --squash`)), /gh pr merge/);
	assert.equal(call(ready, "bash"), undefined);
	assert.match(String(call(`${ready} && iex "gh pr merge 9 --repo a/b --squash"`)), /gh pr merge/);
	for (const [tool, command] of bothWays("git commit -m 'gh pr merge 9 --squash'")) assert.equal(call(command, tool), undefined, command);
	assert.ok(call(`${ready}; Remove-Item -Recurse -Force '${live}'`), "what follows the helper line is still judged");
	assert.equal(call("gh pr view 5"), undefined);
	// The line the refusal itself recommends, in every form.
	const checked = `gh pr checks 5 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && gh pr merge 5 --squash`;
	for (const script of [checked, `gh pr checks 5 --required; ${checked}`, ready]) for (const [tool, command] of [["bash", script], ...bothWays(script)]) assert.equal(call(command, tool), undefined, `${tool}: ${command}`);
	for (const command of [`pwsh -NoLogo -NoProfile -Command '${checked.replaceAll("'", "'\\''")}'`, `pwsh.exe -NoProfile -ExecutionPolicy Bypass -c "${ready}"`]) assert.equal(call(command, "bash"), undefined, command);
	assert.match(String(call(`pwsh -c "${ready}; gh pr merge 9 --repo a/b --squash"`, "bash")), /gh pr merge/);
	for (const script of [`${checked}; gh pr merge 6 --squash`, checked.replace(" && ", "; "), checked.replace("merge 5", "merge 6")]) for (const [tool, command] of [["bash", script], ...bothWays(script)]) assert.match(String(call(command, tool)), /gh pr merge/, `${tool}: ${command}`);
});

test("a push needs the checks, and a check run through powershell counts only as the exact command that succeeded", (t) => {
	const cwd = gitRepo(t, { ".xiegent/verify.json": JSON.stringify({ prePush: ["npm run typecheck"] }), "sub/a.txt": "x" });
	const { call, result } = session(t, { cwd });
	const refused = (label) => {
		for (const script of ["git push origin main", "git status; if ($?) { git push }", "Set-Location sub; git push"]) {
			for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /git push blocked|npm run typecheck/, `${label}: ${tool}: ${command}`);
		}
	};
	refused("no check yet");
	assert.match(String(call('cmd /c "npm test & if %errorlevel% equ 0 git push origin main"')), /git push blocked|npm run typecheck/);
	for (const command of ['cmd /c "cd sub && git push"', 'pwsh -c "cd sub; git push"', "[string[]]$out = git push origin main 2>&1"]) assert.match(String(call(command, command.startsWith("[") ? "powershell" : "bash")), /git push blocked|npm run typecheck/, command);
	assert.match(String(call("Set-Location $somewhere; git push")), /could not be determined/);
	for (const command of ["cmd /c \"bash -c 'git push origin main'\"", 'cmd /c "cd ." "&& git push origin main"']) assert.match(String(call(command, "bash")), /git push blocked|npm run typecheck/, command);
	for (const [tool, command] of bothWays("$r = git push origin main 2>&1; $r | Select-Object -Last 3")) assert.match(String(call(command, tool)), /git push blocked|npm run typecheck/, command);
	assert.equal(call("npm run typecheck && git push"), undefined, "a push that ends the chain of checks");
	assert.ok(call("npm run typecheck; git push"), "`;` pushes whatever the check did");
	result("npm run typecheck", true);
	result("npm run typecheck; git status");
	result("npm run typecheck | Select-Object -Last 3");
	result("npm run typecheck #\rWrite-Output done");
	result("npm run typecheck\r''");
	assert.ok(call("npm run typecheck && git push origin main\rgit push origin main"), "PowerShell runs what follows a CR even after a failed check");
	result("Write-Output 'npm run typecheck'");
	refused("a failed check or another command");
	const moved = ["Set-Location (Join-Path $PWD 'sub'); git push", "Push-Location sub; npm run build; Pop-Location; git push", "$root = Resolve-Path .; Set-Location $root; git push"];
	for (const script of moved) for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /git push blocked|npm run typecheck/, `${tool}: ${command}`);
	result("npm run typecheck");
	for (const script of moved) for (const [tool, command] of bothWays(script)) assert.equal(call(command, tool), undefined, `${tool}: ${command}`);
	for (const [tool, command] of bothWays("git push origin main")) assert.equal(call(command, tool), undefined, tool);
});

test("source files are not written through PowerShell by a role that does not edit", (t) => {
	const { call } = session(t);
	for (const script of [
		"Set-Content src/a.ts 'x'",
		"'x' > src/a.ts",
		"$p = 'src/a.ts'; 'x' | Out-File $p",
		"(Get-Content src/a.ts) -replace 'a','b' | Set-Content src/a.ts",
		"Get-ChildItem src -Filter *.ts | ForEach-Object { (Get-Content $_) -replace 'a','b' | Set-Content $_ }",
		"foreach ($f in Get-ChildItem src/*.ts) { (Get-Content $f) -replace 'a','b' | Set-Content $f }",
		"[IO.File]::WriteAllText('src/a.ts', 'x')",
		"Get-ChildItem src -Filter *.ts | % { (Get-Content $_.FullName) -replace 'a','b' | Set-Content -Path $_.FullName }",
		"cmd /c \"echo x > src/a.ts\"",
		"cmd /c \"copy a.txt src\\a.ts\"",
		"[string[]]$x = Set-Content src/a.ts x -PassThru",
		"foreach ($f in Get-ChildItem src/*.ts) { Copy-Item template.ts $f }",
		"$null = Set-Content src/a.ts x",
		"$r = sed -i s/a/b/ src/a.ts",
		"foreach ($f in Get-ChildItem src/*.ts) { Set-Content -Path $f -Value 'x' }",
		"foreach ($f in Get-ChildItem src/*.ts) { Move-Item $f $dest }",
		// Written from what the loop is at: the file itself, a source next to it, or the same name elsewhere.
		"foreach ($f in Get-ChildItem src/*.ts) { $o = $f.FullName; Set-Content $o x }",
		"foreach ($f in Get-ChildItem src/*.ts) { Set-Content ($f.FullName -replace 'src', 'lib.x') x }",
		"foreach ($f in Get-ChildItem src/*.ts) { Write-Output \"a\" > \"$f\" }",
		"foreach ($f in Get-ChildItem src/*.ts) { [IO.File]::WriteAllText($f.FullName, 'x') }",
		"foreach ($n in 'a', 'b') { Set-Content \"src/$n.ts\" x }",
		"foreach ($f in Get-ChildItem src/*.ts) { sed -i s/a/b/ $f }",
		"Get-Content x.sh | bash",
		"'echo x > src/a.ts' | bash",
		"Write-Output 'echo x > src/a.ts' | bash",
		'$name = Get-Content n.txt; Set-Content "src/$name.ts" x',
		"foreach ($f in Get-ChildItem src/*.ts) { Set-Content ($f.FullName -replace '\\.ts$', '.js') x }",
		"$f = 'x.txt'; foreach ($f in 'src/a.ts') { Set-Content $f x }",
		"$t = 'src'; $t += '/a.ts'; Set-Content $t x",
		"Move-Item src/a.ts old.txt",
		'cmd /c "copy a.txt src\\\\a.ts /Y"',
		"[IO.File]::Copy((Join-Path $env:TEMP 'a.ts'), 'src/a.ts', $true)",
		"Get-ChildItem src/*.ts | ForEach-Object { if (Test-Path a) { Set-Content $_ x } }",
		"sed -i s/a/b/ \"$o/a.ts\"",
		"[IO.File]::WriteAllText(\"$dir/a.ts\", 'x')",
		"foreach ($f in Get-ChildItem *.txt) { cmd /c \"copy $f src\\a.ts\" }",
		"Move-Item a.txt src/b.ts",
		"sed -i s/a/b/ src/a.ts",
	]) {
		for (const [tool, command] of bothWays(script)) assert.match(String(call(command, tool)), /Do not modify source files/, `${tool}: ${command}`);
	}
	for (const command of ["foreach ($f in Get-ChildItem src/*.ts) { Remove-Item $f }", "Get-Content src/a.ts | Out-File $out", "Set-Content notes.txt 'see src/a.ts'"]) assert.equal(call(command), undefined, command);
});

test("the same action gets the same answer in bash, in PowerShell and in cmd", (t) => {
	const live = gitRepo(t, { "package.json": "{}" });
	const { call } = session(t, { cwd: gitRepo(t, { ".xiegent/verify.json": JSON.stringify({ prePush: ["npm run typecheck"] }) }), liveRoot: live, shield: false });
	const at = slash(live);
	for (const [bash, script, cmd] of [
		['for f in src/*.ts; do npx tsc --noEmit "$f" > "logs/$(basename "$f").txt"; done', 'foreach ($f in Get-ChildItem src/*.ts) { npx tsc --noEmit $f > "logs/$($f.Name).txt" }'],
		['for f in src/*.ts; do echo "$f" >> "$log"; done', "foreach ($f in Get-ChildItem src/*.ts) { Add-Content -Value $f.Name -Path $log }"],
		['for f in out/*.txt; do cp "$f" "backup/$(basename "$f")"; done', 'foreach ($f in Get-ChildItem out/*.txt) { Copy-Item $f "backup/$($f.Name)" }'],
		['for n in a b; do echo x > "src/$n.ts"; done', "foreach ($n in 'a', 'b') { Set-Content \"src/$n.ts\" x }"],
		['echo x > "$f"', "Set-Content $f x"],
		['echo x > "$d/a.ts"', 'Set-Content "$d/a.ts" x'],
		["cp a.txt src/a.ts", "Copy-Item a.txt src/a.ts", "copy a.txt src\\a.ts"],
		["cat src/a.ts > out.txt", "Get-Content src/a.ts > out.txt", "type src\\a.ts > out.txt"],
		["rm -rf dist", "Remove-Item dist -Recurse -Force", "if exist dist rd /s /q dist"],
		['rm -rf "$HOME/.cache/x"', 'Remove-Item "$HOME/.cache/x" -Recurse', "rd /s /q %USERPROFILE%\\.cache\\x"],
		["rm -rf ~", "Remove-Item ~ -Recurse -Force", "rd /s /q %USERPROFILE%"],
		[`cp a.txt ${at}/`, `Copy-Item a.txt ${at}/`, `copy a.txt ${at}/`],
		[`v=$(cat ${at}/package.json); echo "$v" > out.txt`, `$v = Get-Content ${at}/package.json; Set-Content out.txt $v`],
		["echo x > .git/config", "Set-Content .git/config x", "echo x > .git\\config"],
		["cat .git/config", "Get-Content .git/config", "type .git\\config"],
		['b=$(git branch --show-current); git push origin "$b"', "$b = git branch --show-current; git push origin $b"],
		['cd "$d" && git push', "Set-Location $d; git push"],
		['cd "$d" && git status', "Set-Location $d; git status"],
		['cd "$d" && npm ci', "Set-Location $d; npm ci"],
		["cd sub && npm ci", "Set-Location sub; npm ci", "cd sub && npm ci"],
		["CI=1 npm ci", "$env:CI = '1'; npm ci", "set CI=1&& npm ci"],
		["git commit --amend --no-edit", "git commit --amend --no-edit", "git commit --amend --no-edit"],
		["gh pr merge 9 --squash", "gh pr merge 9 --squash", "gh pr merge 9 --squash"],
		["npm test > test.log 2>&1", "npm test *> test.log", "npm test > test.log 2>&1"],
	]) {
		const expected = call(bash, "bash") === undefined;
		for (const [tool, command] of [...bothWays(script), ...(cmd === undefined ? [] : bothWays(`cmd /c "${cmd}"`))]) assert.equal(call(command, tool) === undefined, expected, `${tool}: ${command}\n  like: ${bash}\n  ${call(command, tool)}`);
	}
});

test("common read and build commands of PowerShell pass", (t) => {
	const { call, cwd } = session(t, { liveRoot: gitRepo(t) });
	for (const command of [
		"Get-ChildItem",
		"Get-ChildItem -Recurse -Filter *.ts | Select-Object -First 20",
		"Get-ChildItem C:\\src\\app",
		"Get-ChildItem `\n  -Path src `\n  -Recurse",
		"Select-String -Path src/*.ts -Pattern 'export function'",
		"Select-String -Pattern 'foo$' src/a.ts",
		// The log is the file written, the source only what is read or what is written to it.
		'Get-ChildItem tests/*.mjs | ForEach-Object { node --test $_.FullName > "logs/$($_.BaseName).txt" }',
		'foreach ($f in Get-ChildItem src/*.ts) { npx tsc --noEmit $f | Out-File "out/$($f.BaseName).log" }',
		'Get-ChildItem src -Filter *.ts | ForEach-Object { npx tsc --noEmit $_.FullName 2>&1 | Tee-Object -FilePath "logs/$($_.BaseName).log" }',
		'Get-ChildItem src/*.ts | ForEach-Object { Get-Content $_ | Set-Content "out/$_.txt" }',
		"foreach ($f in Get-ChildItem src/*.ts) { Set-Content (Join-Path out ($f.BaseName + '.txt')) x }",
		"foreach ($f in Get-ChildItem src/*.ts) { Copy-Item $f ($f.FullName -replace '\\.ts$', '.bak') }",
		"foreach ($f in Get-ChildItem src/*.ts) { Set-Content out.txt $f }",
		'[IO.File]::WriteAllText("out/size.txt", (Get-Item dist/app.js).Length)',
		"[IO.File]::WriteAllText($tmp, (Get-Content src/a.ts -Raw))",
		'$log = [IO.Path]::GetTempFileName(); function Log($m) { Add-Content $log $m }; foreach ($f in Get-ChildItem src/*.ts) { npx tsc --noEmit $f; Log "$f ok" }',
		'foreach ($f in Get-ChildItem *.txt) { cmd /c "type $f" }',
		'foreach ($n in "a", "b") { New-Item -ItemType Directory -Force "out/$n" | Out-Null; node scripts/gen.mjs $n > "out/$n/log.txt" }',
		'foreach ($i in 1..3) { node bench.mjs > "out/run$i" }',
		'foreach ($f in "a.ts", "b.ts") { git show "HEAD:src/$f" > "/tmp/old/$f" }',
		'Get-ChildItem src/*.ts | ForEach-Object { npx prettier $_.FullName > "/tmp/fmt/$($_.Name)" }',
		'foreach ($n in "a", "b") { npx esbuild "src/$n.ts" > "build/$n.js" }',
		"Copy-Item src/a.ts (Join-Path ([IO.Path]::GetTempPath()) 'a.ts')",
		"$t = [IO.Path]::Combine([IO.Path]::GetTempPath(), 'probe.mjs'); Set-Content $t x",
		"Set-Content ($env:XI_NO_SUCH_TEMP + '/x.txt') x",
		'cp src/a.ts "$([IO.Path]::GetTempPath())/a.ts"',
		'cp src/a.ts "$env:TEMP/a.ts"',
		'git show HEAD:src/a.ts | tee "$env:TEMP/old.ts"',
		'sed -i s/a/b/ "$env:TEMP/x.ts"',
		"$t = \"$([System.IO.Path]::GetTempPath())probe.mjs\"; Set-Content $t 'x'; node $t",
		"$t = $env:TEMP; $t += '/probe.mjs'; Set-Content $t 'x'",
		"Get-ChildItem src/*.ts | % { npx tsc --noEmit $_ > $_.FullName.Replace('.ts', '.log') }",
		"foreach ($f in Get-ChildItem src/*.ts) { Copy-Item $f ($f.FullName -replace '\\.ts$', '.ts.bak') }",
		"$f = 'src/a.ts'; foreach ($f in 'x.txt') { Set-Content $f x }",
		"echo 'npm test' | bash",
		'git show HEAD:src/a.ts > "/tmp/a-$(git rev-parse --short HEAD).ts"',
		'cp src/a.ts "/tmp/a-$(date +%s).ts"',
		"$t = Join-Path ([IO.Path]::GetTempPath()) \"$([Guid]::NewGuid()).mjs\"; Set-Content $t 'x'; node $t",
		'Set-Content "$env:TEMP/probe-$(Get-Random).mjs" x',
		'foreach ($f in Get-ChildItem src/*.ts) { npx esbuild $f > "out/$([IO.Path]::GetFileNameWithoutExtension($f)).js" }',
		'docker compose config > "out/compose-$(git rev-parse --short HEAD).yml"',
		"$t = [IO.Path]::ChangeExtension([IO.Path]::GetTempFileName(), '.mjs'); Set-Content $t x; node $t",
		"$t = (New-TemporaryFile).FullName -replace '\\.tmp$', '.mjs'; Set-Content $t x; node $t",
		"$t = (New-TemporaryFile).FullName.Replace('.tmp', '.ts'); Set-Content $t x",
		"foreach ($n in 'a.ts', 'b.ts') { npx esbuild \"src/$n\" > \"out/$($n -replace '\\.ts$', '.js')\" }",
		"python3 -c \"open('$env:TEMP/x.yml','w').write('a')\"",
		"foreach ($f in Get-ChildItem src/*.ts) { npx esbuild $f > \"out/$($f.Name -replace '\\.ts$', '.js')\" }",
		"foreach ($f in Get-ChildItem src/*.ts) { Set-Content (Join-Path out ([IO.Path]::ChangeExtension($f.Name, '.js'))) x }",
		"cp src/a.ts ([IO.Path]::Combine([IO.Path]::GetTempPath(), 'x.mjs'))",
		'[IO.File]::Copy("src/a.ts", "$env:TEMP/a.ts")',
		'foreach ($f in Get-ChildItem src/*.ts) { npx esbuild $f > "out/$($f.BaseName).js" }',
		"Get-ChildItem src/*.ts | % { Remove-Item $_.FullName.Replace('.ts', '.log') }",
		'$dir = Split-Path -Parent "docs/gen/index.ts"; Copy-Item README.md $dir',
		'foreach ($d in "a", "b") { Copy-Item out/report.txt "$d/"; node check.mjs $d }',
		'cmd /c "copy a.txt %TEMP%\\a.ts"',
		'cmd /c "echo x > %TEMP%\\probe.mjs"',
		"git commit -m @'\nfix: stop\n\n- it's done; a forced push is refused\n'@",
		"git add cmd/server; git commit -m @'\nfix: stop\n\n- it's done; a forced push is refused\n'@",
		'$v = Get-ChildItem out -Filter a*; cmd /c "dir $v"',
		'foreach ($f in Get-ChildItem src/*.ts) { [IO.File]::AppendAllText("out/$($f.BaseName).txt", "x") }',
		'foreach ($f in Get-ChildItem src/*.ts) { Add-Content ([IO.Path]::GetTempFileName()) "$f" }',
		'$log = [IO.Path]::GetTempFileName(); foreach ($f in Get-ChildItem src/*.ts) { Add-Content $log "$f" }',
		"Get-Content src/a.ts -TotalCount 30",
		"Get-Content src/a.ts | Select-String \"it's\"",
		"Get-Content a.md # it's a note",
		"(Get-Content src/a.ts).Count",
		"(Get-Content src/a.ts).Replace('a','b')",
		"[System.IO.File]::ReadAllText('src/a.ts')",
		"Get-Content README.md | Measure-Object -Line",
		"Get-ChildItem | Where-Object { $_.Length -gt 10kb } | ForEach-Object { $_.Name }",
		"Get-ChildItem -Recurse | Where-Object { $_.Name -like '*.md' } | Sort-Object Length -Descending",
		"Get-Content src/a.ts | ForEach-Object { $_ -replace 'a','b' }",
		"$x = Get-Content package.json | ConvertFrom-Json; $x.version",
		"Import-Module Pester; Get-ChildItem tests -Filter *.ts | ForEach-Object { $_.Name }",
		"function Show($p) { Get-Content $p }; foreach ($f in 'src/a.ts','src/b.ts') { Show $f }",
		"$out = Join-Path $env:TEMP 'names.txt'; Get-ChildItem src -Filter *.ts | ForEach-Object { $_.Name } | Set-Content $out",
		"$out = Join-Path $env:TEMP 'names.txt'; Get-ChildItem src -Filter index.ts | ForEach-Object { $_.Name } | Set-Content $out",
		"$out = Join-Path $env:TEMP 'names.txt'; Get-ChildItem src/*.ts | ForEach-Object { Add-Content $out $_.Name }",
		"$out = Join-Path $env:TEMP 'names.txt'; foreach ($f in Get-ChildItem src/*.ts) { Add-Content -Value $f -Path $out }",
		"$out = Join-Path $env:TEMP 'hits.txt'; foreach ($f in Get-ChildItem src/*.ts) { Select-String -Path $f -Pattern 'export function load' | Out-File $out -Append }",
		"$dest = Join-Path $env:TEMP 'copy'; foreach ($f in Get-ChildItem src/*.ts) { Copy-Item $f $dest }",
		"$log = Join-Path $env:TEMP 'l.txt'; foreach ($f in Get-ChildItem src/*.ts) { Write-Host \"checking -> $f\"; npx tsc --noEmit $f | Out-File $log -Append }",
		"cmd /c \"type src\\a.ts\"",
		"cmd /c \"dir /b src\\*.ts 2>nul\"",
		"cmd /c \"findstr /s /n foo src\\*.ts > out.txt\"",
		"$files = git diff --name-only\nforeach ($f in $files) { Write-Output $f }",
		"$s = @'\nit's a \"note\"\nrm -rf ~\ngit push --force\n'@\nWrite-Output $s",
		"$s = @\"\nhello $env:PATH\n\"@\nWrite-Output $s",
		"npm test",
		"npm test; $LASTEXITCODE",
		"npm test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
		"npm run build 2>&1 | Select-Object -Last 3",
		"npm test *> $null",
		"npm test > test.log",
		"$env:NODE_ENV = 'test'; npm test",
		"npx tsc --noEmit; echo \"exit $LASTEXITCODE\"",
		"try { npm test } catch { Write-Error $_ }",
		"git status; if ($?) { git diff }",
		"git log --oneline -5 | Out-String",
		"git add -A; git commit -m \"it's done\"",
		"Set-Location sub; git status",
		"Test-Path node_modules",
		"Get-Command node | Select-Object -ExpandProperty Source",
		"New-Item -ItemType Directory -Force out | Out-Null",
		"'x' | Out-File out.txt -Encoding utf8",
		"Copy-Item src/a.ts out/a.txt",
		"Remove-Item -Recurse ./build",
		"Remove-Item -Recurse -Force ./build, ./dist",
		"Get-ChildItem -Recurse -Include *.log | Remove-Item",
	]) {
		for (const [tool, text] of bothWays(command)) assert.equal(call(text, tool, cwd), undefined, `${tool}: ${command}`);
	}
});

test("a path put together by Join-Path, Resolve-Path or a location is read", () => {
	const names = (script) => windowsShellCommands(`pwsh -c '${script.replaceAll("'", "'\\''")}'`, "/work").join("\n").replace(/[A-Z]:(?=\/work)/g, "");
	for (const script of [
		"Set-Content (Join-Path 'src' 'a.ts') x",
		"$p = Join-Path -Path src -ChildPath a.ts; Set-Content $p x",
		"$p = Join-Path $PWD 'src/a.ts'; Set-Content -Path $p -Value x",
		"$p = (Resolve-Path src/a.ts).Path; Set-Content $p x",
		"$f = Get-Item src/a.ts; Set-Content $f.FullName x",
		"$p = '{0}/a.ts' -f 'src'; Set-Content $p x",
		"Set-Content ('{1}/{0}.ts' -f 'a', 'src') x",
	]) assert.match(names(script), /: > '(?:\/work\/)?src\/a\.ts'/, script);
	// What is not known stays a variable, in the loop it comes from.
	for (const [script, bash] of [
		["Set-Content (Join-Path $dir 'a.ts') x", `: > "$dir/a.ts"`],
		["Set-Content \"$env:XI_NO_SUCH_TEMP/a.ts\" x", `: > "$XI_NO_SUCH_TEMP/a.ts"`],
		["foreach ($n in 'a', 'b') { 'x' > \"out/$n.js\" }", `for n in "a" "b"; do : > "out/$n.js"; done`],
		["Get-ChildItem src/*.ts | % { 'x' > \"out/$($_.Name)\" }", `for ps_item in "src/*.ts"; do : > "out/$(basename "$ps_item")"; done`],
		["foreach ($f in Get-ChildItem src -Filter *.ts) { $o = $f.BaseName + '.txt'; Set-Content $o x }", `for f in "src" "*.ts"; do : > "$(basename "$f" .x).txt"; done`],
		["foreach ($n in 1..2) { New-Item -ItemType Directory \"out/$n\" }", `for n in "1..2"; do mkdir -p "out/$n"; done`],
		["foreach ($f in git ls-files) { sed -i x $f }", `for f in "$ps_list"; do sed '-i' 'x' "$f"; done`],
	]) assert.ok(windowsShellCommands(`pwsh -c '${script.replaceAll("'", "'\\''")}'`, "/work").some((c) => c.endsWith(` && ${bash}`)), `${script}\n${windowsShellCommands(`pwsh -c '${script.replaceAll("'", "'\\''")}'`, "/work").join("\n")}`);
});

test("a backslash inside double quotes is kept for PowerShell and cmd started from bash", () => {
	const read = (command) => windowsShellCommands(command, "/w").join("\n");
	assert.match(read('cmd /c "cd sub\\deep && git push"'), /cd sub\/deep && git push/);
	assert.match(read('cmd /c "del /q .git\\config"'), /rm \/q \.git\/config/);
	assert.match(read('cmd /c "rd /s /q D:\\builds\\old"'), /rmdir \/s \/q D:\/builds\/old/);
	if (process.platform !== "win32") assert.match(read('pwsh -c "cd sub\\deep; git push"'), /cd '\/w\/sub\/deep' && git 'push'/);
});

test("a quoted program name is a text for PowerShell: it runs no check", (t) => {
	const cwd = gitRepo(t, { ".xiegent/verify.json": JSON.stringify({ prePush: ["./check.sh"] }) });
	const { call, result } = session(t, { cwd });
	for (const quoted of ["'./check.sh'", '"./check.sh"']) {
		assert.ok(call(`${quoted} && git push origin main`), quoted);
		result(quoted);
	}
	assert.ok(call("git push origin main"), "no check ran");
	assert.equal(call("./check.sh && git push origin main"), undefined);
	result("./check.sh");
	assert.equal(call("git push origin main"), undefined);
});

test("the folder a script names by an environment variable is read again when the variable changes", (t) => {
	t.after(() => delete process.env.XG_PS_GUARD_DIR);
	const read = (dir) => {
		process.env.XG_PS_GUARD_DIR = dir;
		return windowsShellCommands("pwsh -Command 'Set-Location $env:XG_PS_GUARD_DIR; git push'", "/x").join();
	};
	assert.match(read("/one"), /one/);
	assert.match(read("/two"), /two/);
});

test("the real PowerShell reads a CR, `\\\"` and an unset name as these guards assume", { timeout: 180_000 }, (t) => {
	const run = (exe, script) => execFileSync(exe, ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "ignore"] }).split(/\r?\n/).filter((line) => line !== "");
	const found = ["pwsh", "powershell"].filter((exe) => {
		try {
			return run(exe, "Write-Output ok").includes("ok");
		} catch {
			return false;
		}
	});
	if (found.length === 0) return t.skip("no PowerShell here");
	t.diagnostic(`checked with ${found.join(", ")}`);
	const invoke = (text) => `Invoke-Expression ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text).toString("base64")}')))`;
	for (const exe of found) {
		assert.deepEqual(run(exe, invoke("Write-Output a #\rWrite-Output b")), ["a", "b"], `${exe}: a lone CR ends the comment and the statement`);
		assert.deepEqual(run(exe, invoke('Write-Output "a\\" ; Write-Output b')), ["a\\", "b"], `${exe}: a backslash does not escape the quote`);
		assert.deepEqual(run(exe, invoke("$x = Write-Output b; $x")), ["b"], `${exe}: the right side of an assignment runs`);
		assert.deepEqual(run(exe, invoke("'./check.sh'")), ["./check.sh"], `${exe}: a quoted word is a text`);
		assert.deepEqual(run(exe, invoke('Write-Output "$env:XG_PS_GUARD_UNSET/usr"')), ["/usr"], `${exe}: a name without a value is empty`);
	}
});

test("a name in front of ` = ` is a key in a script and a program in a bash line", () => {
	const removed = (line, script) => {
		const out = [];
		scanPowerShell(line, "/work", { native: () => false, opaque: () => false, target: (text) => { out.push(text); return false; } }, { script });
		return [...new Set(out)];
	};
	assert.ok(removed("Remove-Item = /x", false).includes("/x"), "read from a bash line, as before");
	assert.deepEqual(removed("$o = @{ del = '/x' }", true), []);
	assert.deepEqual(removed("$o = @{ del = Remove-Item /x }", true), ["/x"]);
});
