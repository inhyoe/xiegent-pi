// An Orca worker does not start or hand off Orca work (spec 2026-11-29-agy-pi-split.md 3.3 D4).
// Part 1 judges command text (extensions/shared/orca-delegation.ts, the file shared with xiegent-agy);
// part 2 runs the pi gate in worker mode and in lead mode; part 3 checks the cost grows with the length.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { afterEach, test } from "node:test";
import { ORCA_WORKER_KEY, ORCA_WORKER_MARKER } from "../extensions/shared/orca-worker.ts";
import {
	findOrcaDelegation,
	isOrcaRedelegationAllowed,
	orcaDelegationReason,
} from "../extensions/shared/orca-delegation.ts";
import xiegentGate from "../extensions/xiegent-guard/gate/index.ts";
import { tmpHome } from "./tmp.mjs";

tmpHome("xg-orca-deleg-home-");

const kindOf = (command) => findOrcaDelegation(command)?.kind;

// ---- part 1: command text ----

// Every spelling that starts or hands off Orca work must be refused (kind in the first column).
const REFUSED = [
	// worker-start: the plain form and its flags
	["worker-start", "orca orchestration worker-start --spec x --agent claude --worktree new-child"],
	["worker-start", "orca orchestration worker-start --help"],
	["worker-start", "orca orchestration worker-start --spec-file - < spec.md"],
	["worker-start", "orca orchestration   worker-start"],
	// the binary spelled by path, suffix, case
	["worker-start", "/c/Users/alice/AppData/Local/Programs/orca/resources/bin/orca orchestration worker-start --help"],
	["worker-start", "orca.exe orchestration worker-start --help"],
	["worker-start", "ORCA.CMD orchestration worker-start --help"],
	["worker-start", "./orca.cmd orchestration worker-start"],
	["worker-start", String.raw`"C:\Users\alice\orca.exe" orchestration worker-start --help`],
	["worker-start", String.raw`C:/Users/alice/orca.exe orchestration worker-start`],
	// quotes and escapes inside the words
	["worker-start", `o''rca orchestration "worker-start"`],
	["worker-start", `"orca" 'orchestration' worker-"start"`],
	["worker-start", `\\orca orchestration worker-start`],
	["worker-start", "orca orchestration $'worker\\x2dstart'"],
	// flags before the command path
	["worker-start", "orca --json orchestration worker-start"],
	["worker-start", "orca --environment local orchestration worker-start"],
	["worker-start", "orca --environment=local orchestration worker-start"],
	["worker-start", "orca orchestration --json worker-start"],
	// env prefixes, wrappers
	["worker-start", "FOO=1 BAR=2 orca orchestration worker-start"],
	["worker-start", "env FOO=1 orca orchestration worker-start"],
	["worker-start", "env -i orca orchestration worker-start"],
	["worker-start", "sudo -u alice orca orchestration worker-start"],
	["worker-start", "timeout 5 orca orchestration worker-start"],
	["worker-start", "nohup orca orchestration worker-start &"],
	["worker-start", "command orca orchestration worker-start"],
	["worker-start", "time orca orchestration worker-start"],
	["worker-start", "xargs orca orchestration worker-start < list"],
	["worker-start", "find . -name x -exec orca orchestration worker-start {} \\;"],
	// chains and substitutions
	["worker-start", "echo hi && orca orchestration worker-start"],
	["worker-start", "false || orca orchestration worker-start"],
	["worker-start", "ls; orca orchestration worker-start"],
	["worker-start", "echo $(orca orchestration worker-start)"],
	["worker-start", "echo `orca orchestration worker-start`"],
	["worker-start", "echo \"$(orca orchestration worker-start)\""],
	["worker-start", "diff <(orca orchestration worker-start) /dev/null"],
	["worker-start", "{ orca orchestration worker-start; }"],
	["worker-start", "if true; then orca orchestration worker-start; fi"],
	["worker-start", "for i in 1 2; do orca orchestration worker-start; done"],
	// a shell, cmd or PowerShell string
	["worker-start", `bash -c "orca orchestration worker-start"`],
	["worker-start", `bash -lc 'orca orchestration worker-start'`],
	["worker-start", `sh -c 'echo ok; orca orchestration worker-start'`],
	["worker-start", `/bin/bash -ec "orca orchestration worker-start"`],
	["worker-start", `bash --norc -c "orca orchestration worker-start"`],
	["worker-start", `bash -c 'bash -c "orca orchestration worker-start"'`],
	["worker-start", `cmd /c orca orchestration worker-start --help`],
	["worker-start", `cmd.exe /C "orca.cmd orchestration worker-start"`],
	["worker-start", String.raw`cmd /c "C:\Users\alice\orca.cmd orchestration worker-start"`],
	["worker-start", `cmd /c start orca orchestration worker-start`],
	["worker-start", `pwsh -c "orca orchestration worker-start --help"`],
	["worker-start", `pwsh -NoProfile -Command "orca orchestration worker-start"`],
	["worker-start", `powershell.exe -Command orca orchestration worker-start`],
	["worker-start", String.raw`pwsh -Command "& 'C:\Users\alice\orca.exe' orchestration worker-start"`],
	["worker-start", `pwsh -c "iex 'orca orchestration worker-start'"`],
	["worker-start", `pwsh -c "Start-Process orca -ArgumentList 'orchestration','worker-start'"`],
	[
		"worker-start",
		`pwsh -NoProfile -EncodedCommand ${Buffer.from("orca orchestration worker-start", "utf16le").toString("base64")}`,
	],
	["worker-start", `eval "orca orchestration worker-start"`],
	["worker-start", `eval orca orchestration worker-start`],
	["worker-start", `wsl orca orchestration worker-start`],
	["worker-start", `wsl -e bash -c "orca orchestration worker-start"`],
	["worker-start", `ssh host "orca orchestration worker-start"`],
	// code fed to a shell on stdin
	["worker-start", "bash <<'EOF'\norca orchestration worker-start\nEOF"],
	["worker-start", "sh <<EOF\norca orchestration worker-start\nEOF"],
	["worker-start", `bash <<< "orca orchestration worker-start"`],
	["worker-start", `echo "orca orchestration worker-start" | bash`],
	["worker-start", `printf 'orca orchestration worker-start\\n' | sh`],
	["worker-start", `cat <<'EOF' | bash\norca orchestration worker-start\nEOF`],
	["worker-start", `bash <(echo "orca orchestration worker-start")`],
	// variables the command sets itself
	["worker-start", `X='orca orchestration worker-start'; eval "$X"`],
	["worker-start", `ORCA=orca; $ORCA orchestration worker-start`],
	["worker-start", `export O=orca; "$O" orchestration worker-start`],
	["worker-start", `SUB=worker-start; orca orchestration $SUB`],
	["worker-start", `A=orca; B=\${A}; $B orchestration worker-start`],
	// code that builds the call as a string
	["worker-start", `node -e "require('child_process').execSync('orca orchestration worker-start --help')"`],
	["worker-start", `python3 -c "import subprocess; subprocess.run(['orca','orchestration','worker-start'])"`],
	// an unreadable binary word, but the command path is plain
	["worker-start", `$ORCA_BIN orchestration worker-start`],
	["worker-start", `"$(which orca)" orchestration worker-start`],
	["worker-start", `or* orchestration worker-start`],
	// dispatch
	["dispatch", "orca orchestration dispatch --task t1 --to term_1"],
	["dispatch", "orca.exe orchestration dispatch --help"],
	// handoff: every spelling of --type
	["handoff", "orca orchestration send --type handoff --subject x --body y"],
	["handoff", "orca orchestration send --subject x --type handoff"],
	["handoff", "orca orchestration send --type=handoff --subject x"],
	["handoff", `orca orchestration send --type "handoff" --subject x`],
	["handoff", `orca orchestration send --type='handoff' --subject x`],
	["handoff", "orca orchestration send --type HANDOFF --subject x"],
	["handoff", "orca orchestration send --type status --type handoff --subject x"],
	["handoff", "orca orchestration send --type=status --type=handoff --subject x"],
	["handoff", "orca orchestration send --to bot:other --chat new --type handoff --subject x"],
	["handoff", "orca orchestration send --type dispatch --subject x"],
	["handoff", "orca --json orchestration send --type handoff --subject x"],
	["handoff", `bash -c 'orca orchestration send --type handoff --subject x'`],
	["handoff", `cmd /c orca orchestration send --type=handoff --subject x`],
	["handoff", `pwsh -c "orca orchestration send --type handoff --subject x"`],
	// a part that decides the answer cannot be read: refused, as unresolved
	["unresolved", "orca orchestration $SUB"],
	["unresolved", `orca orchestration "$(cat sub.txt)"`],
	["unresolved", "orca $TOP worker-start"],
	["unresolved", `orca orchestration send --type "$T" --subject x`],
	["unresolved", "orca orchestration send --type $(echo handoff) --subject x"],
	["unresolved", "orca orchestration send --type=$T --subject x"],
	["unresolved", "orca orchestration @sub"],
	["unresolved", "cmd /c orca orchestration %SUB%"],
	["unresolved", "orca orchestration send --type @t --subject x"],
	// security review round 1 (PR 45): bypass classes
	["worker-start", "sh -c 'sh -c \"orca orchestration worker-start\"'"],
	["worker-start", `${"echo a; ".repeat(300)}sh -c "o''rca orch''estration work''er-start"`],
	["worker-start", `${"$(true) ".repeat(300)}; sh -c "o''rca orch''estration work''er-start"`],
	["worker-start", `${"$(true) ".repeat(300)}; eval "o''rca orch''estration work''er-start"`],
	["worker-start", `x ${"bash ".repeat(300)}; sh -c "o''rca orch''estration work''er-start"`],
	["unresolved", "echo worker-start | xargs orca orchestration"],
	["unresolved", "echo worker-start | xargs -I{} orca orchestration {}"],
	["worker-start", `echo "orca orchestration worker-start" | xargs -I{} sh -c "{}"`],
	["unresolved", "xargs -a args.txt orca orchestration"],
	["worker-start", `env -S "orca orchestration worker-start"`],
	["worker-start", `env --split-string='orca orchestration worker-start'`],
	["worker-start", `env -i -S 'orca orchestration worker-start'`],
	["worker-start", `git rebase -x 'orca orchestration worker-start' HEAD~1`],
	["worker-start", `git submodule foreach 'orca orchestration worker-start'`],
	["worker-start", `git -c alias.x='!orca orchestration worker-start' x`],
	["worker-start", `git bisect run orca orchestration worker-start`],
	["worker-start", `tcsh -c 'orca orchestration worker-start'`],
	["worker-start", `rbash -c 'orca orchestration worker-start'`],
	["worker-start", `mksh -c 'orca orchestration worker-start'`],
	["worker-start", `echo 'orca orchestration worker-start' | ssh host`],
	["worker-start", `echo 'orca orchestration worker-start' | at now`],
	["worker-start", `source <(echo "orca orchestration worker-start")`],
	["worker-start", `. <(echo "orca orchestration worker-start")`],
	["worker-start", `source /dev/stdin <<< "orca orchestration worker-start"`],
	["worker-start", `echo 'orca orchestration worker-start' | . /dev/stdin`],
	["worker-start", `bash /dev/stdin <<< "orca orchestration worker-start"`],
	["worker-start", `bash -s foo <<< "orca orchestration worker-start"`],
	["worker-start", `bash -s -- foo <<< "orca orchestration worker-start"`],
	["worker-start", `eval "$(echo 'orca orchestration worker-start')"`],
	["worker-start", `sh -c "$(echo orca orchestration worker-start)"`],
	["worker-start", `bash -c "$(printf 'orca orchestration worker-start')"`],
	["worker-start", "sh -c \"`echo orca orchestration worker-start`\""],
	["worker-start", `eval "$(cat <<< 'orca orchestration worker-start')"`],
	["worker-start", `echo 'orca orchestration worker-start' | xargs -I{} bash -c {}`],
	["worker-start", `'orca orchestration worker-start' | iex`],
	["worker-start", `'orca orchestration worker-start' | pwsh`],
	["worker-start", `'orca orchestration worker-start' | pwsh -Command -`],
	["worker-start", `"orca orchestration worker-start" | Invoke-Expression`],
	["unresolved", "orca orchestration worker-{start,x}"],
	["unresolved", "orca orchestration {worker-start,}"],
	["unresolved", "orca orchestr{a,}tion worker-start"],
	["unresolved", "orca orchestration {dispatch,}"],
	["unresolved", "orca orchestration send --type hand{off,}"],
	["unresolved", "orca orchestration worker-st*"],
	["unresolved", "orca orchestration worker-star?"],
	["unresolved", "orca orchestration worker-[s]tart"],
	["worker-start", `cmd /c "orca orchestration worker^-start"`],
	["worker-start", `cmd /c "orca orchestration worker-sta^rt"`],
	["unresolved", `cmd /v:on /c "set a=worker-start&& orca orchestration !a!"`],
	["unresolved", `cmd /c "for %i in (worker-start) do orca orchestration %i"`],
	["unresolved", "orca orchestration ('worker'+'-start')"],
	["unresolved", `pwsh -c "orca orchestration 'worker'+'-start'"`],
	["worker-start", "# `\norca orchestration worker-start\n# `"],
	["worker-start", "orca --environment orchestration orchestration worker-start"],
	["worker-start", "trap 'orca orchestration worker-start' EXIT"],
	["worker-start", "orca orchestration worker-start\0"],
	["worker-start", "orca orchestration worker-sta\0rt"],
	// cross review round 1 (PR 45)
	["worker-start", "orca orchestration --task-title orchestration worker-start --spec x"],
	["dispatch", "orca orchestration --to orchestration dispatch --task t1"],
	["handoff", "orca orchestration --subject orchestration send --type handoff --body y"],
	["worker-start", `sudo -s "orca orchestration worker-start"`],
	["worker-start", `sudo -i "orca orchestration worker-start"`],
	["worker-start", `sudo --shell "orca orchestration worker-start"`],
	["unresolved", "echo handoff | xargs orca orchestration send --subject x --type"],
	["unresolved", `orca orchestration send "$FLAG" handoff --subject x`],
	["unresolved", `orca orchestration send "$(echo --type)" handoff --subject x`],
	["unresolved", `orca orchestration send --"$F" handoff --subject x`],
	["unresolved", `orca orchestration send --"$F"=handoff --subject x`],
	["unresolved", "orca orchestration send $ARGS --subject x"],
	["unresolved", "orca orchestration send $(echo --type handoff) --subject x"],
	["unresolved", "orca orchestration send --type={handoff,handoff} --subject x"],
	["unresolved", "orca orchestration send --{type,type}=handoff --subject x"],
	["unresolved", "orca orchestration send --type handof? --subject x"],
	["unresolved", "orca orchestration worker-star*"],
	["handoff", "$ORCA_BIN --type handoff orchestration send --subject x"],
	["handoff", `"$(which orca)" --type=handoff orchestration send --subject x`],
	["handoff", "orca.exe. --type handoff orchestration send --subject x"],
	["unresolved", `find . -exec sh -c 'orca orchestration send "$1" "$2" --subject x' _ --type handoff \\;`],
	["unresolved", `bash -c "orca orchestration $'worker\\x2dstart'"`],
	["worker-start", `bash -s arg <<< "orca orchestration worker-start"`],
	["worker-start", `echo "orca orchestration worker-start" | bash -s arg`],
	["worker-start", `echo "orca orchestration worker-start" | bash -- -`],
	["worker-start", `bash <(echo "orca orchestration worker-start") arg1`],
	["worker-start", `bash <(cat <<< "orca orchestration worker-start")`],
	["unresolved", `bash <(printf 'orca orchestration %s\\n' worker-start)`],
	["worker-start", `cmd /corca orchestration worker-start`],
	["worker-start", `cmd /c"orca orchestration worker-start"`],
	["worker-start", `echo orca orchestration worker-start | cmd`],
	["worker-start", `cmd /c orca orchestration worker^-start`],
	["worker-start", `cmd /c "orca orchestration worker-sta^rt"`],
	["handoff", `cmd /c orca orchestration send --type hand^off --subject x`],
	["unresolved", `cmd /c orca orchestration %SUB:~0,12%`],
	["worker-start", `pwsh -ec ${Buffer.from("orca orchestration worker-start", "utf16le").toString("base64")}`],
	["worker-start", `pwsh -EncodedCommand:${Buffer.from("orca orchestration worker-start", "utf16le").toString("base64")}`],
	["worker-start", `pwsh -c:"orca orchestration worker-start"`],
	["worker-start", `pwsh -Exec Bypass -EncodedCommand ${Buffer.from("orca orchestration worker-start", "utf16le").toString("base64")}`],
	["worker-start", `powershell /e ${Buffer.from("orca orchestration worker-start", "utf16le").toString("base64")}`],
	["worker-start", `echo "orca orchestration worker-start" | pwsh`],
	["worker-start", `echo "orca orchestration worker-start" | pwsh -Command -`],
	["worker-start", `bash 0<<< "orca orchestration worker-start"`],
	["worker-start", `cat 0<<< "orca orchestration worker-start" | bash`],
	["worker-start", "bash -s arg <<'EOF'\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<'EOF' 2>/dev/null | bash\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<'EOF' | tee /dev/null | bash\norca orchestration worker-start\nEOF"],
	["worker-start", `sed '' <<< "orca orchestration worker-start" | bash`],
	["unresolved", `printf 'orca orchestration %s\\n' worker-start | bash`],
	["unresolved", `printf 'orca orchestration worker-%s\\n' start | bash`],
	["worker-start", `echo -e 'orca orchestration worker\\x2dstart' | bash`],
	["worker-start", `printf 'orca orchestration worker\\x2dstart\\n' | sh`],
	["worker-start", `ssh host "orca orchestration --json worker-start"`],
	["dispatch", `ssh host "orca orchestration --json dispatch --task t1 --to term_1"`],
	["handoff", `ssh host "orca orchestration --json send --type handoff --subject x"`],
	["worker-start", `pwsh -c "Start-Process orca -ArgumentList 'orchestration --json worker-start'"`],
	["worker-start", `node -e "require('child_process').execSync('orca orchestration --json worker-start')"`],
	["worker-start", `python3 -c "import subprocess; subprocess.run(['orca','orchestration','--json','worker-start'])"`],
	["worker-start", `a0=xxxxxxxx; ${Array.from({ length: 40 }, (_, i) => `a${i + 1}="$a${i}$a${i}"`).join("; ")}; orca orchestration worker-start`],
	["worker-start", `if false; then ${"A=aaaaaaaaaa; B=$A$A$A$A$A$A$A$A$A$A; C=$B$B$B$B$B$B$B$B$B$B; D=$C$C$C$C$C$C$C$C$C$C; E=$D$D$D$D$D$D$D$D$D$D; "}fi; orca orchestration worker-start`],
	// security review round 2 (PR 45 / agy 118)
	["worker-start", "cat <<EOF | sh\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<-EOF | bash\norca orchestration worker-start\nEOF"],
	["worker-start", "cat << EOF | sh\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<EOF|sh\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<\\EOF | sh\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<EOF | tee x | sh\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<EOF | bash -s\norca orchestration worker-start\nEOF"],
	["worker-start", "ls\ncat <<EOF | sh\norca orchestration worker-start\nEOF"],
	["unresolved", "o=o; s=s; echo $(echo $(echo $(echo $(echo $(echo $(echo $(echo $(echo $(echo $(${o}rca ${o}rchestration worker-${s}tart)))))))))))"],
	["unresolved", `: ${"$(:)".repeat(4200)}; bash -c 'o=o; s=s; \${o}rca \${o}rchestration worker-\${s}tart'`],
	["worker-start", `: ${"$(:)".repeat(4200)}; o=o; s=s; \${o}rca \${o}rchestration worker-\${s}tart`],
	["worker-start", `schtasks /create /tn x /tr "orca orchestration worker-start" /sc once /st 00:00`],
	["worker-start", `wmic process call create "orca orchestration worker-start"`],
	["worker-start", `runuser -c "orca orchestration worker-start" x`],
	["worker-start", `x ${"orca ".repeat(30000)}; orca orchestration worker-start`],
	// narrow check (PR 45 / agy 118): the heredoc body belongs to the marker's segment, whatever follows the shell on that line
	["worker-start", "cat <<EOF | sh && echo done\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<EOF | sh; echo done\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<EOF | bash -s || true\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<EOF | sh 2>&1 | tail -1\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<EOF | sh | cat\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<EOF | sh | tee log\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<EOF | bash -s -- x && echo ok\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<'EOF' | sh && echo done\norca orchestration worker-start\nEOF"],
	["worker-start", "sh <<EOF && echo ok\norca orchestration worker-start\nEOF"],
	["worker-start", "bash <<'EOF' || true\norca orchestration worker-start\nEOF"],
	["worker-start", "sh <<EOF ; echo ok\norca orchestration worker-start\nEOF"],
	["worker-start", "cat <<-EOF | sh && echo done\n\torca orchestration worker-start\n\tEOF"],
	["worker-start", "sh <<-'EOF' && echo ok\n\torca orchestration worker-start\n\tEOF"],
	["worker-start", "echo start\ncat <<EOF | sh && echo done\norca orchestration worker-start\nEOF\necho end"],
	// cross review: git subcommands, Windows drive paths, an encoded command after the budget ran out
	["worker-start", "git rebase --exec='orca orchestration worker-start' HEAD~1"],
	["worker-start", "git rebase -x'orca orchestration worker-start' HEAD~1"],
	["worker-start", "git -calias.x='!orca orchestration worker-start' x"],
	["worker-start", String.raw`"C:\Windows\System32\cmd.exe" /c "orca orchestration worker-start"`],
	["worker-start", String.raw`"C:\Program Files\Git\bin\bash.exe" -c "orca orchestration worker-start"`],
	["worker-start", String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -c "orca orchestration worker-start"`],
	["worker-start", String.raw`"C:\Windows\System32\OpenSSH\ssh.exe" host "orca orchestration worker-start"`],
	["worker-start", String.raw`"C:\Program Files\nodejs\node.exe" -e "require('child_process').execSync('orca orchestration worker-start')"`],
	["unresolved", `${"$(true) ".repeat(4100)}; sh -c "pwsh -ec ${Buffer.from("orca orchestration worker-start", "utf16le").toString("base64")}"`],
	// ANSI-C code whose escapes lost their backslash in the tokenizer: every name spelled only by escapes, or named next to an expansion.
	["unresolved", String.raw`bash -c "\$'\x6frca' \$'\x6frchestration' \$'\x77orker-start'"`],
	["unresolved", String.raw`bash -c "\$'\157rca' \$'\157rchestration' worker-start"`],
	["unresolved", String.raw`bash -c "\$'\u6frca' \$'\u006frchestration' worker-start"`],
	["unresolved", String.raw`eval "\$'\'\'; \x6frca \x6frchestration \x77orker-start'"`],
	["unresolved", String.raw`bash -c "echo \$'a'; \$O \$G worker-start"`],
	// A NUL ends the quote and leaves nothing.
	["unresolved", String.raw`bash -c "or\$'\0'ca orch\$'\0'estration work\$'\0'er-start"`],
	["unresolved", String.raw`bash -c "or\$'\x00'ca orch\$'\x00'estration work\$'\x00'er-start"`],
	["unresolved", String.raw`eval "or\$'\u0000zz'ca orch\$'\c@'estration work\$'\0'er-start"`],
];

// Commands that must pass: the allowed subcommands, other Orca groups, and text that only mentions the words.
const ALLOWED = [
	// allowed Orca subcommands in worker mode
	"orca orchestration ask --question 'is the API frozen?'",
	"orca orchestration reply --id msg_1 --body ok",
	"orca orchestration send --type worker_done --subject done --body 'did it' --outcome succeeded --task-id t1 --dispatch-id d1",
	"orca orchestration send --type=worker_done --subject done --outcome failed",
	"orca orchestration send --type status --subject s",
	"orca orchestration send --type question --subject q",
	"orca orchestration send --type escalation --subject blocked",
	"orca orchestration send --subject x --body y",
	"orca orchestration check",
	"orca orchestration worker-read --dispatch d1",
	"orca orchestration worker-list",
	"orca orchestration worker-show --dispatch d1",
	"orca orchestration task-list",
	"orca orchestration ask --help",
	"orca orchestration send --help",
	"orca status",
	"orca worktree list",
	"orca account list --agent claude --json",
	"orca.exe orchestration ask --question q",
	"bash -c 'orca orchestration ask --question q'",
	"cmd /c orca orchestration reply --id m --body b",
	"pwsh -c \"orca orchestration ask --question q\"",
	// flag values and body text are data, not command words
	"orca orchestration send --type status --subject worker-start --body 'orca orchestration send --type handoff'",
	"orca orchestration send --type worker_done --subject x --body \"did not run orca orchestration worker-start\"",
	`orca orchestration reply --id "$ID" --body "$(cat reply.txt)"`,
	`orca orchestration ask --question "$Q"`,
	`orca orchestration send --to "$COORD" --type status --subject s`,
	`orca orchestration send --to "@all" --type status --subject s`,
	// the words as data: quoted argument of another command
	`echo "orca orchestration worker-start"`,
	`echo 'orca orchestration send --type handoff'`,
	`printf '%s\\n' "orca orchestration worker-start"`,
	`echo orca orchestration worker-start`,
	`echo "bash -c 'orca orchestration worker-start'"`,
	// a heredoc or markdown fed to a command that only stores or prints it
	"cat <<'EOF'\norca orchestration worker-start\nEOF",
	"cat > notes.md <<'EOF'\n# Workers\n\n```sh\norca orchestration worker-start --spec x\norca orchestration send --type handoff\n```\nEOF",
	"cat > notes.md <<'EOF'\n- `orca orchestration worker-start`\nEOF\ngit add notes.md",
	"tee notes.md <<'EOF'\norca orchestration worker-start\nEOF",
	// text in other commands that read or search it
	`git commit -m "docs: orca orchestration worker-start is blocked for workers"`,
	"git commit -m \"$(cat <<'EOF'\nfix: orca orchestration send --type handoff\n\nBody mentions orca orchestration worker-start.\nEOF\n)\"",
	`gh pr create --title t --body "orca orchestration worker-start"`,
	`grep -rn "orchestration worker-start" docs/`,
	`rg orchestration worker-start docs`,
	`rg -n "send --type handoff" docs`,
	// other Orca groups and other tools
	"orca terminal list",
	"orca orchestration-notes",
	"orcaflow orchestration worker-start-later",
	"npm test",
	"npm run typecheck && npm test",
	"git status && git diff --stat",
	"bash script.sh",
	"bash -c 'echo hi'",
	"sh -c 'ls'",
	"cmd /c dir",
	"pwsh -c 'Get-ChildItem'",
	"sed -n '1,20p' docs/specs/2026-11-29-agy-pi-split.md",
	"ls -la",
	// security review round 1 (PR 45): false refusals
	"orca orchestration send --type worker_done --body @'\nI didn't run\norca orchestration worker-start is blocked\n'@ --task-id t",
	"bash -s <<'EOF'\necho \"orca orchestration worker-start is blocked\"\nEOF",
	"# orca orchestration worker-start\nls",
	"ls\n# orca orchestration worker-start",
	"ls # orca orchestration worker-start",
	"mkdir orchestration dispatch",
	"touch orchestration dispatch",
	"cp -r orchestration dispatch",
	"tar czf out.tgz orchestration dispatch",
	"tsc --noEmit orchestration dispatch",
	"git log --grep run --oneline",
	"git bisect log",
	"git rebase -i HEAD~2",
	"git commit -m 'run the x flag: -x'",
	"orca orchestration -- worker-start",
	"orca orchestration --verbose worker-start",
	// cross review round 1 (PR 45): false refusals
	"echo \"orca orchestration worker-start\" > note.txt && bash <<< \"echo ok\"",
	"cat > doc.md <<'EOF'\norca orchestration worker-start\nEOF\necho 'echo ok' | sh",
	"echo hi | sh && echo \"orca orchestration worker-start\"",
	"awk '/orchestration worker-start/' docs/spec.md",
	"pwsh -NoProfile -File script.ps1 orca orchestration worker-start",
	"orca orchestration --JSON worker-start",
	// security review round 2 (PR 45 / agy 118): data, not delegation
	"orca orchestration send --type worker_done --body 'VERDICT: PASS `orca orchestration worker-start` blocked'",
	"sed -i 's/orca orchestration worker-start/x/' README.md",
	"npm run docs -- --title 'worker-start guide'",
	"cat <<EOF > doc.md\norca orchestration worker-start\nEOF",
	// narrow check (PR 45 / agy 118): ordinary heredocs stay allowed
	"cat <<EOF | sh && echo done\necho hello\nEOF",
	"sh <<EOF && echo ok\necho hello\nEOF",
	"cat <<'EOF' | sh; echo done\necho hi\nEOF",
	"cat <<-EOF | sh && echo done\n\techo hi\n\tEOF",
	"cat <<EOF > out.md && echo done\norca orchestration worker-start\nEOF",
	"cat <<EOF | tee out.md && git add out.md\norca orchestration worker-start\nEOF",
	"cat <<'EOF' >> notes.md; echo saved\n# Workers\n`orca orchestration worker-start` is blocked.\nEOF",
	"git commit -F - <<EOF && git push\nfix: orca orchestration worker-start is blocked\nEOF",
	"git grep -x \"orca orchestration worker-start\"",
	"git grep -x \"orca orchestration send --type handoff\"",
	// ANSI-C code that cannot name Orca once decoded
	String.raw`bash -c "echo \$'a'"`,
	String.raw`bash -c "echo hi \$'a' \$HOME"`,
	String.raw`bash -c "printf '%s\n' \$'\tx'"`,
	"",
];

test("refuses every spelling that starts or hands off Orca work", () => {
	// All misses at once: the table is long, and one run should show every spelling that got through.
	const misses = REFUSED.filter(([kind, command]) => kindOf(command) !== kind).map(([kind, command]) => `${kind} <- ${JSON.stringify(command)} gave ${kindOf(command)}`);
	assert.deepEqual(misses, []);
});

test("passes allowed subcommands, flag values, quoted words, heredocs and markdown", () => {
	const wrong = ALLOWED.filter((command) => kindOf(command) !== undefined).map((command) => `${JSON.stringify(command)} gave ${kindOf(command)}`);
	assert.deepEqual(wrong, []);
});

test("each refusal tells the worker to ask the coordinator or report in worker_done", () => {
	for (const kind of ["worker-start", "dispatch", "handoff", "unresolved"]) {
		const reason = orcaDelegationReason(kind);
		assert.match(reason, /orca orchestration ask/, kind);
		assert.match(reason, /worker_done/, kind);
		assert.match(reason, /^\[xiegent-orca-worker\]/, kind);
	}
});

test("non-string and empty input is not a delegation", () => {
	for (const bad of [undefined, null, 5, {}, [], ""]) assert.equal(findOrcaDelegation(bad), undefined);
});

test("the delegation switch takes its environment as an argument", () => {
	for (const on of ["on", "1", "true", "TRUE", " on "]) assert.equal(isOrcaRedelegationAllowed({ XIEGENT_ORCA_WORKER_ALLOW_DELEGATION: on }), true, on);
	for (const off of [undefined, "", "off", "0", "false", "yes"]) {
		assert.equal(isOrcaRedelegationAllowed({ XIEGENT_ORCA_WORKER_ALLOW_DELEGATION: off }), false, String(off));
	}
	assert.equal(isOrcaRedelegationAllowed({}), false);
});

test("nesting deeper than the limit is refused (unresolved): what a 12-deep chain of substitutions runs cannot be read", () => {
	let command = "orca orchestration ask --question q";
	let harmless = "echo hi";
	for (let i = 0; i < 12; i++) {
		command = `echo $(${command})`;
		harmless = `echo $(${harmless})`;
	}
	assert.equal(kindOf(command), "unresolved");
	assert.equal(kindOf(harmless), "unresolved");
});

// ---- part 2: the pi gate ----

const ENV_KEYS = ["ORCA_DISPATCH_ID", "ORCA_WORKER_DISPATCH_ID", "XIEGENT_ORCA_WORKER", "XIEGENT_ORCA_WORKER_ALLOW_DELEGATION"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	delete globalThis[ORCA_WORKER_KEY];
});

function fakePi() {
	const handlers = {};
	const pi = {
		on(event, fn) {
			(handlers[event] ??= []).push(fn);
		},
		registerTool() {},
		registerCommand() {},
		registerMessageRenderer() {},
		sendUserMessage() {},
	};
	return { pi, handlers };
}

const ctx = { cwd: process.cwd() };
const WORKER_PROMPT = `${ORCA_WORKER_MARKER}\nTask ID: t1\nDispatch ID: d1\nImplement the slice.`;

async function startGate(prompt) {
	const { pi, handlers } = fakePi();
	xiegentGate(pi);
	if (prompt !== undefined) await handlers.before_agent_start[0]({ prompt, systemPromptOptions: { promptGuidelines: [] } }, ctx);
	return (toolName, input) => handlers.tool_call[0]({ toolName, input }, ctx);
}

test("gate in worker mode (from the Orca preamble) refuses bash and bg_run delegation and allows ask/reply/worker_done", async () => {
	const call = await startGate(WORKER_PROMPT);
	for (const [, command] of REFUSED) {
		const res = await call("bash", { command });
		assert.equal(res?.block, true, `bash should be blocked: ${JSON.stringify(command)}`);
		assert.match(res.reason, /^\[xiegent-orca-worker\]/);
	}
	const viaBg = await call("bg_run", { command: "orca orchestration worker-start --help" });
	assert.equal(viaBg?.block, true);
	assert.match(viaBg.reason, /worker-start/);
	for (const command of ALLOWED) {
		const res = await call("bash", { command });
		assert.equal(res, undefined, `bash should pass: ${JSON.stringify(command)}`);
	}
	assert.equal(await call("bg_run", { command: "orca orchestration ask --help" }), undefined);
});

test("gate in worker mode from the dispatch id env: worker-start --help is refused, ask --help is not", async () => {
	process.env.ORCA_WORKER_DISPATCH_ID = "disp_real_path";
	const call = await startGate("please look at the repo");
	const refused = await call("bash", { command: "orca orchestration worker-start --help" });
	assert.equal(refused?.block, true);
	assert.equal(await call("bash", { command: "orca orchestration ask --help" }), undefined);
	assert.equal(await call("bash", { command: "orca orchestration send --type worker_done --subject d --outcome succeeded" }), undefined);
});

test("gate in worker mode: XIEGENT_ORCA_WORKER_ALLOW_DELEGATION=on opens delegation, the way it opens task/Agent", async () => {
	process.env.ORCA_WORKER_DISPATCH_ID = "disp_allow";
	process.env.XIEGENT_ORCA_WORKER_ALLOW_DELEGATION = "on";
	const call = await startGate("go");
	assert.equal(await call("bash", { command: "orca orchestration worker-start --help" }), undefined);
});

test("gate outside worker mode does not touch worker-start or handoff", async () => {
	const call = await startGate("start a reviewer for this change");
	for (const [, command] of REFUSED.slice(0, 12)) {
		const res = await call("bash", { command });
		assert.ok(!String(res?.reason ?? "").includes("[xiegent-orca-worker]"), `lead must not get the worker refusal: ${command}`);
	}
	const lead = await call("bash", { command: "orca orchestration send --type handoff --subject x" });
	assert.ok(!String(lead?.reason ?? "").includes("[xiegent-orca-worker]"));
});

test("a lead prompt that quotes a worker prompt below its own first line stays lead and may start workers", async () => {
	const call = await startGate(`please review this worker prompt:\n${WORKER_PROMPT}`);
	const res = await call("bash", { command: "orca orchestration worker-start --help" });
	assert.ok(!String(res?.reason ?? "").includes("[xiegent-orca-worker]"));
});

// ---- part 3: cost ----

const rep = (text, size) => text.repeat(Math.max(1, Math.ceil(size / text.length)));
const SHAPES = {
	words: (n) => `echo ${rep("word ", n)}`,
	shellWords: (n) => `xx ${rep("bash ", n)}`,
	orcaWords: (n) => `xx ${rep("orca ", n)}`,
	orchestrationWords: (n) => `xx ${rep("orchestration ", n)}`,
	semis: (n) => rep("echo a; ", n),
	bashC: (n) => `bash -c '${rep("echo a; ", n)}'`,
	siblings: (n) => `echo ${rep("$(a) ", n)}`,
	heredocToShell: (n) => `bash <<'EOF'\n${rep("echo line\n", n)}EOF`,
	pipesToShell: (n) => `${rep("echo a | ", n)}bash`,
	evals: (n) => rep("eval 'echo a'; ", n),
	assignments: (n) => rep("A=1; ", n) + "echo $A",
};

function timed(fn, command) {
	let best = Infinity;
	for (let i = 0; i < 2; i++) {
		const t0 = performance.now();
		fn(command);
		best = Math.min(best, performance.now() - t0);
	}
	return best;
}

test("reading a long command grows with its length, not with its square", () => {
	// Same method as guard-long-command-time.test.mjs: one shape at n and 4n, a ratio limit between linear (4) and quadratic (16).
	const N = 1500;
	for (const [name, shape] of Object.entries(SHAPES)) {
		const small = timed(findOrcaDelegation, shape(N));
		const large = timed(findOrcaDelegation, shape(N * 4));
		const ratio = large / Math.max(small, 30);
		assert.ok(ratio < 9, `${name}: ${Math.round(small)} ms at n, ${Math.round(large)} ms at 4n (ratio ${ratio.toFixed(1)})`);
		assert.ok(large < 10000, `${name}: ${Math.round(large)} ms at 4n`);
	}
});
