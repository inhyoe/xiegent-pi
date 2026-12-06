// A wrong refusal of an everyday PowerShell command as `gh pr merge --auto` (found by the coordinator's session): the first word of a
// command that has a variable with a letter next to it (`$d,`) was taken as "may be gh", and a second variable word as "may expand to
// pr merge --auto". The body below the import block is the same in xiegent-agy tests/agy-gh-merge-dynamic-first-word.test.mjs; only the import
// path differs.
import { findGhPrMergeAutoBlock, findGhPrMergeBucketBlock } from "../extensions/xiegent-guard/guardrails/gate.ts";
// ---- shared body ----
import assert from "node:assert/strict";
import { test } from "node:test";

/** The process-tree query of the report, byte for byte (a read-only PowerShell command). */
const PROCESS_TREE =
	"function Show-Tree($id, $depth) { Get-CimInstance Win32_Process -Filter \"ParentProcessId=$id\" | ForEach-Object { $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; ('  ' * $depth) + \"$($_.ProcessId) $($_.Name) start=$($p.StartTime.ToString('HH:mm:ss')) cpu=$([int]$p.CPU) \" + $_.CommandLine.Substring(0,[Math]::Min(220,$_.CommandLine.Length)); Show-Tree $_.ProcessId ($depth+1) } }; $p=Get-Process -Id 55712; \"55712 start=$($p.StartTime.ToString('HH:mm:ss')) cpu=$([int]$p.CPU)\"; Show-Tree 55712 1";

const GQL = `api graphql -f query='mutation{enablePullRequestAutoMerge(input:{pullRequestId:"PR_x"}){clientMutationId}}'`;
const refusesAuto = (command) => findGhPrMergeAutoBlock(command) !== undefined;
const refusesBucket = (command) => findGhPrMergeBucketBlock(command) !== undefined;

test("the process-tree query and the smallest input that was refused are not `gh pr merge --auto`", () => {
	for (const command of [
		PROCESS_TREE,
		// The smallest input found by shrinking the query, and its relatives: a variable with a character next to it, then a variable.
		"$d, $d",
		"$d, $d, $d",
		"$a, $b",
		"$id, $depth",
		"Show-Tree($id, $depth)",
		"foo($d, $d)",
		"function f($a, $b) { $a }",
		"$x. $y",
		"$x; $y",
		// A quoted path with a variable whose last name is not gh (an unquoted variable may split into words: see the next test).
		'"$DIR/tool" $arg1 --auto',
		'"$DIR/tool" pr $num',
		"$DIR/tool $a $b",
		// `api` and `alias` after variables are not a sign by themselves (a command word that is only a variable and a variable word in front).
		"$tool $sub api",
		"$tool $sub alias",
		"$CLI $profile api list",
		"$cmd $x api graphql",
		"$V $Y api",
		// A command word that is a variable calling an alias command with variable arguments (a MinIO client: mc alias set <name> <url> <key> <secret>).
		"$MC alias set local $URL $KEY $SECRET",
		"$MC alias set local $URL",
		'$mc alias set local "$URL" "$KEY" "$SECRET"',
		"${MC} alias set local $URL $KEY $SECRET",
		"$MC alias set $name $url",
		"$cli alias set am $x",
	]) {
		assert.equal(refusesAuto(command), false, `refused as gh pr merge --auto: ${command.slice(0, 80)}`);
		assert.equal(refusesBucket(command), false, `refused as an unverified gh pr merge: ${command.slice(0, 80)}`);
	}
});

test("a real `gh pr merge --auto` stays refused in every spelling, with a variable in the command word too", () => {
	for (const command of [
		"gh pr merge --auto",
		"gh pr merge 5 --auto",
		"gh pr merge 5 --squash --auto",
		"gh pr merge --au 5",
		"gh pr merge -R owner/repo 5 --auto",
		"$GH pr merge --auto",
		"$GH pr merge 5 --auto",
		"${GH} pr merge --auto",
		'"$GH" pr merge --auto',
		"g$h pr merge --auto",
		"${g}h pr merge --auto",
		"$g$h pr merge --auto",
		"$GH, pr merge --auto",
		"$GH $pr $merge --auto",
		"$x $y --auto",
		"gh $a merge --auto",
		"gh pr $m --auto",
		"gh pr merge $n --auto",
		"gh pr merge 5 $f",
		"gh $@",
		"gh pr merge --enable-auto-merge",
		"$GH pr merge 5 $FLAG",
		"$GH pr $SUB $ARGS",
		"x=gh; $x pr merge --auto",
		// An unquoted variable can split into several words: DIR='gh pr merge --auto -b' and an empty Y make these run gh.
		"$DIR/tool $Y --auto",
		"${DIR}/tool $Y --auto",
		"$X/gh-tool $Y --auto",
		"$X/. $Y --auto",
		// gh with a variable behind the dot, a variable that may hold the extension.
		"gh.$x $p $m $f",
		"$d, pr merge --auto",
		"$d, $d pr merge --auto",
		"g$d pr merge --auto",
		"env gh pr merge --auto",
		"nohup gh pr merge --auto",
		"sh -c 'gh pr merge --auto'",
		"echo ok; gh pr merge --auto",
		"$(echo gh) pr merge --auto",
		"`echo gh` pr merge --auto",
	]) {
		assert.equal(refusesAuto(command), true, `must stay refused: ${command}`);
	}
});

test("a gh whose path or name holds a variable is still gh: the GraphQL mutation, alias set and variable arguments stay refused", () => {
	const bins = [
		"$GH_DIR/gh",
		'"$HOME/bin/gh"',
		"${D}/bin/gh",
		"$x/gh.exe",
		"g$x",
		"${g}h",
		"gh$x",
		"gh$EMPTY",
		"$(command -v gh)",
		"$env:GH_BIN\\gh.exe",
		'"$env:ProgramFiles\\GitHub CLI\\gh.exe"',
		"$GH",
		"${GH}",
		'"$GH"',
	];
	for (const bin of bins) {
		assert.equal(refusesAuto(`${bin} ${GQL}`), true, `the GraphQL mutation must stay refused: ${bin}`);
		assert.equal(refusesAuto(`${bin} alias set am 'pr merge --auto'`), true, `alias set must stay refused: ${bin}`);
		assert.equal(refusesAuto(`${bin} pr merge --auto`), true, `must stay refused: ${bin} pr merge --auto`);
	}
	// A variable that may hold "pr merge --auto" after a gh whose path holds a variable, and the unverified merge.
	for (const bin of ["$GH_DIR/gh", '"$HOME/bin/gh"', "g$x", "${g}h", "gh$x", "$env:GH_BIN\\gh.exe"]) {
		assert.equal(refusesAuto(`${bin} $p $m $f`), true, `variable arguments after ${bin}`);
		assert.equal(refusesAuto(`${bin} $@`), true, `$@ after ${bin}`);
		assert.equal(refusesBucket(`${bin} $p $m 5`), true, `an unverified merge through ${bin}`);
		assert.equal(refusesBucket(`${bin} pr merge 5`), true, `an unverified merge through ${bin}`);
	}
});

test("a command word that is a variable with no sign of gh pr merge after it is not refused", () => {
	for (const command of ["$tool", "$tool $arg", "$tool, $arg", "$tool, $arg, $more", "$a.b $c", "$x -Force", "$cmd list", "$cmd pr list", "${cmd}x $arg"]) {
		assert.equal(refusesAuto(command), false, `refused: ${command}`);
	}
});
