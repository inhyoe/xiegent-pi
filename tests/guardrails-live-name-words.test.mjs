// Live-checkout guard, xiegent-agy issue #177 (the pair of inhyoe/xiegent-agy#229; the guard core is the same bytes on both sides): the live
// folder's name as a plain word is not a write to it. A repository slug (`gh pr create --repo <owner>/xiegent-agy`), a sed program whose text
// holds `xiegent-agy/...`, a loop that compares each worktree with the live checkout's path to skip it, and a stdin pwsh script that only
// mentions the name were refused as live writes. Real writes into the live checkout (`>`, `>>`, tee, cp/mv/rm targets, writing git,
// `cd <live> && <write>`, a relative write run in it, a quoted live path) stay refused, and so do the round-3 N1 shapes (a script that moves
// its folder, `..`, a variable in front).
// The body below the import block is the same in xiegent-agy tests/agy-live-guard-name-words.test.mjs; only the two import paths differ
// (the fixture's live folder is named `xiegent-agy` on both sides: the judgement reads the name from the folder it is given).
// pi's real entry point is covered by tests/guardrails-live-name-words-entry.test.mjs.
import { findLiveBashTarget } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { readGitAliasValue } from "../extensions/xiegent-guard/guardrails/repo.ts";
// ---- shared body ----
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const aliasValueIn = (name, dir) => readGitAliasValue(dir, name);
const WIN = process.platform === "win32";

function git(cwd, ...args) {
	execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
}

/**
 * Under the home folder: the live checkout `<base>/xiegent-agy` (a main worktree with one commit), a linked worktree whose path holds
 * the same name `<base>/orca/workspaces/xiegent-agy/fix-1`, a folder elsewhere, a sibling `<base>/xiegent-agy-old` and a scratch folder.
 */
function fixture(t) {
	const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), "agy177-")));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const live = path.join(base, "xiegent-agy");
	const wt = path.join(base, "orca", "workspaces", "xiegent-agy", "fix-1");
	const out = path.join(base, "elsewhere");
	const sib = path.join(base, "xiegent-agy-old");
	const scratch = path.join(base, "scratch");
	for (const d of [live, out, sib, scratch]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(live, "README.md"), "live\n");
	git(live, "init", "-q", "-b", "main");
	git(live, "add", ".");
	git(live, "commit", "-qm", "init");
	fs.mkdirSync(path.dirname(wt), { recursive: true });
	git(live, "worktree", "add", "-q", "-b", "fix-1", wt);
	const slash = (p) => p.replace(/\\/g, "/");
	const back = (p) => p.replace(/\//g, "\\");
	const denied = (command, cwd) => findLiveBashTarget(command, cwd, live, undefined, aliasValueIn) !== undefined;
	const expectDenied = (commands, cwds) => {
		for (const cwd of cwds) for (const c of commands) assert.ok(denied(c, cwd), `must be blocked (cwd ${cwd}): ${c}`);
	};
	const expectAllowed = (commands, cwds) => {
		for (const cwd of cwds) for (const c of commands) assert.ok(!denied(c, cwd), `must be allowed (cwd ${cwd}): ${c}`);
	};
	return {
		base,
		live,
		wt,
		out,
		sib,
		BASE: slash(base),
		SL: slash(live),
		BS: back(live),
		WT: slash(wt),
		SIB: slash(sib),
		SIBBS: back(sib),
		SCR: slash(scratch),
		expectDenied,
		expectAllowed,
	};
}

/** The lock sweep of the issue comment: every worktree but the live checkout gets `git worktree lock`, and a report goes to $OUT. */
function lockSweep(WT, SCR, compare) {
	return (
		`BASE=${WT}; OUT=${SCR}/locks.txt; R="protect from the reaper"; : > "$OUT"; ` +
		`git -C "$BASE" worktree list --porcelain | awk '/^worktree /{p=substr($0,10)} /^locked/{l[p]=1} /^$/{if(p!="")print p (l[p]?"\\tLOCKED":""); p=""} END{if(p!="")print p (l[p]?"\\tLOCKED":"")}' | ` +
		`while IFS=$'\\t' read -r wt st; do ${compare} && continue; if [ "$st" = "LOCKED" ]; then echo "already $wt" >> "$OUT"; ` +
		`else if git -C "$BASE" worktree lock --reason "$R" "$wt" 2>"$OUT.err"; then echo "locked $wt" >> "$OUT"; else echo "FAILED $wt" >> "$OUT"; fi; fi; done; ` +
		`cut -f1 "$OUT" | sort | uniq -c`
	);
}

test("#177: a repository slug, a URL or a sed program that holds the live folder's name is not a write to it", (t) => {
	const { wt, out, SCR, expectAllowed } = fixture(t);
	expectAllowed(
		[
			// The refused shape of the #200 fix worker: a PR body written to a temp file whose folder is a variable, then gh with --repo.
			`cat > "$TEMP/pr.md" <<'EOF'\nFixes #200\n\nThe xiegent-agy installer now adds the rules.\nEOF\ngh pr create --repo inhyoe/xiegent-agy --base main --head inhyoe/fix-1 --title "fix" --body-file "$TEMP/pr.md"`,
			`gh pr create --repo inhyoe/xiegent-agy --title "fix" --body-file "$TEMP/pr.md"`,
			`gh issue view 177 --repo inhyoe/xiegent-agy --comments > "$TEMP/issue.txt"`,
			`gh api repos/inhyoe/xiegent-agy/pulls > "$OUT_DIR/pulls.json"`,
			`curl -sL https://github.com/inhyoe/xiegent-agy/archive/main.zip -o "$TEMP/main.zip"`,
			// The refused shape of the #204 fix worker: a sed program text with `xiegent-agy/...`, output to a file in a variable's folder.
			`S=${SCR} && sed 's#orca/workspaces/xiegent-agy/fix-1/core/guard/gate.ts#xiegent-pi/extensions/xiegent-guard/gate.ts#' $S/repro.mjs > $S/repro-pi.mjs && node $S/repro-pi.mjs | cut -c1-40`,
			`sed -i 's#see xiegent-agy/README#see README#' docs/a.md`,
			`sed -e 's|inhyoe/xiegent-agy|owner/repo|g' notes.md > "$T/notes.md"`,
			// The PowerShell tool spelling (agy run_command): a target the reader cannot name, and the slug in the same line.
			`$f = Join-Path $tmp pr.md; Set-Content $f 'Fixes #1'; gh pr create --repo inhyoe/xiegent-agy --body-file $f`,
			`Set-Content (Join-Path inhyoe/xiegent-agy a.txt) x`,
		],
		[wt, out],
	);
});

test("#177: a loop that compares each worktree with the live checkout's path, to skip it, only reads that path", (t) => {
	const { wt, out, SL, BS, WT, SCR, expectAllowed } = fixture(t);
	const compares = [`[ "$wt" = "${SL}" ]`, `[[ "$wt" == "${SL}" ]]`, `test "$wt" = "${SL}"`, `[ "$wt" = '${SL}' ]`, `[ $wt = ${SL} ]`];
	if (WIN) compares.push(`[ "$wt" = "${BS}" ]`, `[[ $wt == '${BS}' ]]`);
	expectAllowed(
		[
			...compares.map((c) => lockSweep(WT, SCR, c)),
			`OUT=${SCR}/o.txt; git worktree list --porcelain | while read -r k v; do if [ "$v" != "${SL}" ]; then echo "$v" >> "$OUT"; fi; done`,
			`for w in $(git worktree list --porcelain | awk '/^worktree /{print $2}'); do [ "$w" = "${SL}" ] && continue; echo "$w" >> "$LOG"; done`,
		],
		[wt, out],
	);
});

test("#177: a stdin pwsh script that only mentions the live folder's name is allowed outside the folder's parent", (t) => {
	const { base, wt, out, expectAllowed } = fixture(t);
	const lines = [
		`echo 'gh pr list --repo owner/xiegent-agy' | pwsh`,
		`echo 'git commit -m "docs: update xiegent-agy readme"' | pwsh`,
		`echo 'Write-Host "xiegent-agy build ok"' | pwsh`,
		`echo '$name = "xiegent-agy"' | pwsh`,
		`echo 'Invoke-WebRequest https://github.com/owner/xiegent-agy' | pwsh`,
		`echo 'Join-Path $env:USERPROFILE "orca/workspaces/xiegent-agy/wt"' | pwsh`,
		`echo 'Write-Host "see xiegent-agy/ for details"' | pwsh -NoProfile -Command -`,
		`'gh pr list --repo owner/xiegent-agy' | pwsh`,
		`echo 'Write-Host xiegent-agy' | cmd /c pwsh`,
		`@'\nWrite-Host "xiegent-agy/docs is the folder"\n'@ | pwsh`,
		// `cd` inside a path or `-wd` inside a word is no folder change of the script.
		`echo 'Write-Host xiegent-agy; Get-Item tools/cd/readme.md; Get-Item build-wd' | pwsh`,
	];
	expectAllowed(lines, [wt, out]);
	// From the live folder's parent a slug, a URL and a longer path still do not name it (only a word that starts with the name does).
	expectAllowed(
		[
			`echo 'gh pr list --repo owner/xiegent-agy' | pwsh`,
			`echo 'Invoke-WebRequest https://github.com/owner/xiegent-agy' | pwsh`,
			`echo 'Write-Host orca/workspaces/xiegent-agy/wt' | pwsh`,
			`echo 'Write-Host my-xiegent-agy-notes' | pwsh`,
		],
		[base],
	);
});

test("#177: writes into the live checkout stay refused (>, >>, tee, cp, mv, rm, writing git, cd <live> &&, quoted paths)", (t) => {
	const { live, wt, out, SL, BS, expectDenied } = fixture(t);
	const writes = [
		`echo x > ${SL}/a.txt`,
		`echo x >> "${SL}/a.txt"`,
		`printf x > '${SL}/a b.txt'`,
		`echo x | tee ${SL}/a.txt`,
		`echo x | tee -a "${SL}/a.txt"`,
		`cp notes.txt ${SL}/notes.txt`,
		`cp notes.txt "${SL}/"`,
		`mv notes.txt '${SL}/b.txt'`,
		`rm -f ${SL}/README.md`,
		`rm -rf "${SL}"`,
		`git -C ${SL} commit --allow-empty -m x`,
		`git -C "${SL}" checkout -- .`,
		`git -C ${SL} reset --hard`,
		`cd ${SL} && echo x > a.txt`,
		`cd "${SL}" && rm README.md`,
		`cd ${SL} && git commit -am x`,
	];
	if (WIN) {
		writes.push(`echo x > "${BS}\\a.txt"`, `cp notes.txt "${BS}\\a.txt"`, `git -C "${BS}" reset --hard`, `cd "${BS}" && echo x > a.txt`, `rm -f '${BS}\\README.md'`);
	}
	expectDenied(writes, [wt, out]);
	// A relative write run in the live checkout itself.
	expectDenied([`echo x > a.txt`, `echo x >> ./README.md`, `rm README.md`, `sed -i 's/a/b/' README.md`, `cp ../elsewhere/x.txt .`, `git checkout -- .`, `git reset --hard`], [live]);
});

test("#177: the allowed shapes do not hide a real write into the live checkout in the same line", (t) => {
	const { wt, out, SL, WT, SCR, expectDenied } = fixture(t);
	expectDenied(
		[
			`gh pr create --repo inhyoe/xiegent-agy --body-file "$TEMP/pr.md"; echo x > ${SL}/a.txt`,
			`sed -i 's#inhyoe/xiegent-agy#owner/repo#' ${SL}/README.md`,
			`${lockSweep(WT, SCR, `[ "$wt" = "${SL}" ]`)}; echo done >> ${SL}/log.txt`,
			`[ -d ${SL} ] && echo x > ${SL}/a.txt`,
			`[ -d "${SL}" ] && cp notes.txt "${SL}/"`,
			`test -d ${SL} && rm -f ${SL}/README.md`,
			// `[` with a redirection writes that file: such a test is not taken out.
			`[ -f notes.txt > ${SL}/x.txt ]; echo y >> "$OUT"`,
			// The path held in a variable that is then written stays a write (only a compared path is taken out).
			`LIVE=${SL}; [ -d "$LIVE" ] && echo x > "$LIVE/a.txt"`,
			`S=${SL} && sed 's#xiegent-agy/a#b#' notes.md > $S/b.md`,
			`echo 'gh pr list --repo owner/xiegent-agy; Remove-Item ${SL}/README.md' | pwsh`,
		],
		[wt, out],
	);
});

test("#177: a stdin script that moves its folder, climbs with .., or puts a variable in front of the name is still read by the name (N1)", (t) => {
	const { base, wt, out, BASE, SL, expectDenied, expectAllowed } = fixture(t);
	expectDenied(
		[
			`echo 'Set-Location ${BASE}; Remove-Item xiegent-agy/README.md' | pwsh`,
			`echo 'cd ${BASE}; Write-Host done; Remove-Item xiegent-agy -Recurse' | pwsh`,
			`echo 'Push-Location ${BASE}; Remove-Item ./xiegent-agy/README.md' | pwsh`,
			`echo 'Remove-Item ../xiegent-agy/README.md' | pwsh`,
			`echo 'Remove-Item ..\\xiegent-agy\\README.md' | pwsh`,
			`echo 'Remove-Item $p/xiegent-agy/README.md' | pwsh`,
			`echo 'Remove-Item (Join-Path $env:XG_B xiegent-agy/README.md)' | pwsh`,
			`echo 'Remove-Item ([IO.Path]::Combine($b, "xiegent-agy/README.md"))' | pwsh`,
			`echo 'Start-Process pwsh -ArgumentList "-c","Remove-Item xiegent-agy/README.md" -WorkingDirectory ${BASE}' | pwsh`,
			`echo 'Remove-Item ${SL}/README.md' | pwsh`,
		],
		[wt, out],
	);
	// From the live folder's parent, a word that starts with the name is the live folder.
	expectDenied(
		[
			`echo 'Remove-Item xiegent-agy -Recurse' | pwsh`,
			`echo 'Remove-Item xiegent-agy/README.md' | pwsh`,
			`echo 'Remove-Item .\\xiegent-agy\\README.md' | pwsh`,
			`'Set-Content xiegent-agy/a.txt x' | pwsh`,
			`echo 'Remove-Item xiegent-agy/README.md' | cmd /c pwsh`,
			`Set-Content (Join-Path xiegent-agy a.txt) x`,
			`$f = gci xiegent-agy -File; $f | rm`,
		],
		[base],
	);
	// The same words from a worktree: they name a folder below it, not the live checkout.
	expectAllowed([`Set-Content (Join-Path xiegent-agy a.txt) x`, `echo 'Remove-Item xiegent-agy/README.md' | pwsh`], [wt, out]);
});

test("#177: a sibling folder whose name only starts with the live folder's name is not the live checkout, in either slash", (t) => {
	const { base, out, SIB, SIBBS, SCR, WT, expectAllowed } = fixture(t);
	const lines = [
		`echo x > ${SIB}/a.txt`,
		`cp notes.txt "${SIB}/"`,
		`rm -rf ${SIB}/tmp`,
		lockSweep(WT, SCR, `[ "$wt" = "${SIB}" ]`),
		`echo x > "$T/a"; echo xiegent-agy-old/a`,
		`echo 'Remove-Item xiegent-agy-old/README.md' | pwsh`,
		`echo 'Remove-Item ../xiegent-agy-old/README.md' | pwsh`,
	];
	if (WIN) lines.push(`echo x > "${SIBBS}\\a.txt"`, `cp notes.txt '${SIBBS}\\b.txt'`);
	expectAllowed(lines, [base, out]);
});

/** Points the home folder at `dir` for one test (`os.homedir()` reads HOME / USERPROFILE on every call), as in the real layout `~/xiegent-agy`. */
function homeAt(t, dir) {
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = dir;
	process.env.USERPROFILE = dir;
	t.after(() => {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
}

/** Writes through every path-building spelling of round 2 of the review, into `<base>/<name>/x.txt` (the home folder is `<base>`). */
function pathBuildShapes(base, name) {
	const E = "${env:USERPROFILE}";
	const X = "${env:XG_B}";
	const GP = path.dirname(base).replace(/\\/g, "/");
	const BN = path.basename(base);
	const B = base.replace(/\\/g, "/");
	const lines = [
		`echo 'Set-Content (Join-Path ${E} "${name}/x.txt") y' | pwsh`,
		`echo 'Set-Content (Join-Path ${X} "${name}/x.txt") y' | pwsh`,
		`echo 'Set-Content (Join-Path "${GP}" "${BN}" "${name}" "x.txt") y' | pwsh`,
		`echo 'Set-Content ([IO.Path]::Combine("${GP}", "${BN}", "${name}", "x.txt")) y' | pwsh`,
		`echo 'Set-Content ([System.IO.Path]::Combine($b, "q", "${name}", "x.txt")) y' | pwsh`,
		`echo 'Set-Content ([IO.Path]::Join($b, "${name}", "x.txt")) y' | pwsh`,
		`echo 'Set-Content (Join-Path (Split-Path $PWD) "${name}/x.txt") y' | pwsh`,
		`echo 'Set-Content (Join-Path -ChildPath "${name}/x.txt" -Path $env:USERPROFILE) y' | pwsh`,
		`echo 'Set-Content (Join-Path -P $env:USERPROFILE -C "${name}/x.txt") y' | pwsh`,
		`echo 'Set-Content (Join-Path -Path:${E} -ChildPath:${name}/x.txt) y' | pwsh`,
		`echo 'Set-Content (Join-Path $b q -AdditionalChildPath ${name},x.txt) y' | pwsh`,
		`echo 'Set-Content (Join-Path (Join-Path ${X} "${name}") x.txt) y' | pwsh`,
		// The PowerShell tool spelling: a write whose target the reader cannot name.
		`Set-Content (Join-Path ${E} '${name}/x.txt') y`,
		`Set-Content (Join-Path '${GP}' '${BN}' '${name}' 'x.txt') y`,
		`[IO.File]::WriteAllText([IO.Path]::Combine('${B}', '${name}', 'x.txt'), 'y')`,
	];
	if (WIN) lines.push(`echo 'Set-Content (Join-Path ${E} "${name}\\x.txt") y' | pwsh`, `Set-Content (Join-Path ${X} '${name}\\x.txt') y`);
	return lines;
}

test("#177 review: every path Join-Path and Path.Combine build is read: ${env:X}, three or more parts, a group first, named parameters in any order", (t) => {
	const { base, wt, out, expectDenied, expectAllowed } = fixture(t);
	homeAt(t, base);
	expectDenied(pathBuildShapes(base, "xiegent-agy"), [wt, out]);
	// The same spellings into the sibling folder, and a home path below which the name is only a deeper folder, are allowed.
	expectAllowed([...pathBuildShapes(base, "xiegent-agy-old"), `echo 'Join-Path $env:USERPROFILE "orca/workspaces/xiegent-agy/wt"' | pwsh`], [wt, out]);
});

test("#177 review: a lone [ is no bash test, so the whole-line judgement keeps what follows a ; | or & up to a later ]", (t) => {
	const { wt, out, SL, expectDenied, expectAllowed } = fixture(t);
	expectDenied(
		[
			`Write-Host [ start; gci ${SL} | % Delete; Write-Host end ]`,
			`echo [ x; gci ${SL} -File | % Delete; echo ]`,
			`Write-Host [ a & gci ${SL} | % { $_.Delete() } ]`,
			// A test that runs a command keeps that command.
			`[ -n "$(gci ${SL} | % Delete)" ]`,
		],
		[wt, out],
	);
	// A real test inside one command is still taken out: the path it compares is not a target.
	expectAllowed([`[ "$wt" = "${SL}" ] && echo skip; echo "$wt" >> "$OUT"`, `while read -r wt; do [[ $wt == ${SL} ]] && continue; echo "$wt" >> "$OUT"; done`], [wt, out]);
});

test("#177: after a folder change the reader cannot follow, an absolute path is judged by where it is; a relative name still counts", (t) => {
	const { out, WT, SL, expectDenied, expectAllowed } = fixture(t);
	expectAllowed([`cd "$X" && echo 'Get-Content ${WT}/notes.txt' | pwsh`, `cd "$X" && echo 'gh pr list --repo owner/xiegent-agy' | pwsh`], [out]);
	expectDenied([`cd "$X" && echo 'Remove-Item ${SL}/README.md' | pwsh`, `cd "$X" && echo 'Remove-Item xiegent-agy/README.md' | pwsh`], [out]);
});

test("an absolute path to another folder of the same name does not count by a `..` written elsewhere in the code", (t) => {
	const { out, SL, expectDenied, expectAllowed } = fixture(t);
	const py = (body) => `python3 - <<'EOF'\n${body}\nEOF`;
	const UP = 'x = "../notes"';
	expectAllowed(
		[
			py(`${UP}\nopen("/srv/orca/workspaces/xiegent-agy/a/f.txt", "w").write(x)`),
			`node -e 'const x = "../notes"; require("fs").writeFileSync("/srv/orca/workspaces/xiegent-agy/a/f.txt", x)'`,
		],
		[out],
	);
	const parent = SL.split("/").at(-2);
	expectDenied(
		[
			// The name reached through a `..`, by a relative path, right at the start of a literal, or after a variable part.
			py(`open("/srv/orca/../xiegent-agy/f.txt", "w").write("x")`),
			py(`open("../xiegent-agy/f.txt", "w").write("x")`),
			py(`${UP}\nopen(D + "/xiegent-agy/f.txt", "w").write(x)`),
			py(`${UP}\nopen(f"{D}/workspaces/xiegent-agy/f.txt", "w").write(x)`),
			py(`${UP}\nopen("workspaces/xiegent-agy/f.txt", "w").write(x)`),
			// The folder before the name is called like the live folder's parent: another part may stand in front.
			py(`${UP}\nopen(D + "/up/${parent}/xiegent-agy/f.txt", "w").write(x)`),
			`true || cd /tmp; node -e 'require("fs").writeFileSync("../xiegent-agy/a.ts","x")'`,
		],
		[out],
	);
});

test("an absolute path of the same name stops counting as another folder when a `..` follows it or a relative name stands beside it", (t) => {
	const { out, WT, expectDenied, expectAllowed } = fixture(t);
	const py = (body) => `python3 - <<'EOF'\n${body}\nEOF`;
	// WT is <base>/orca/workspaces/xiegent-agy/fix-1: four climbs reach <base>, where the live checkout <base>/xiegent-agy lives.
	const WS = WT.split("/").slice(0, -1).join("/");
	expectDenied(
		[
			py(`import os\nopen(os.path.join("${WS}/../../..", "xiegent-agy/f.txt"), "w").write("x")`),
			py(`import os\nos.chdir("${WS}/../../..")\nopen("xiegent-agy/f.txt", "w").write("x")`),
			py(`import os\nos.chdir("${WT}")\nos.chdir("../../../..")\nopen("xiegent-agy/f.txt", "w").write("x")`),
		],
		[out],
	);
	// The worktree path with a `..` that only reaches a sibling worktree stays allowed.
	expectAllowed([py(`x = "../notes"\nopen("${WT}/f.txt", "w").write(x)`)], [out]);
});

test("a variable set earlier in the line that holds the live path is a write target", (t) => {
	const { out, SL, expectDenied, expectAllowed } = fixture(t);
	expectDenied([`LIVE=${SL}; echo x > "$LIVE/a.txt"`, `D=${SL}; touch "$D/a"`], [out]);
	expectAllowed([`LIVE=${SL}; ls "$LIVE"`, `D=${SL}; cat "$D/README.md"`], [out]);
});
