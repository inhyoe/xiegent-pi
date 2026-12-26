// pi copy of agy #165: `rm -rf <parent>`, `mv <parent> x`, `find <parent> -delete` were allowed while `rm -rf <the guarded folder>` was refused,
// although deleting or moving a folder above the guarded root takes the root with it. findBashWriteTarget (core/guard/guardrails/gate.ts,
// shared with xiegent-pi) now asks "does this path cover a guarded root" for the writers that delete or move (rm, rmdir, unlink, shred,
// mv sources, find -delete / -exec rm, xargs/parallel rm, Remove-Item, Move-Item sources). Creating, touching or copying into a parent is no such
// thing and stays allowed.
import { findLiveBashTarget, findWipeTarget } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { canonicalPathForCompare } from "../extensions/xiegent-guard/guardrails/repo.ts";
import { wildcardSegmentMatch } from "../extensions/xiegent-guard/guardrails/powershell.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

function git(cwd, ...args) {
	const res = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
	assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
}

/** A main-worktree repo standing in for the live checkout inside a parent folder, with an unrelated sibling folder and another folder outside. */
function fixture(t, parentBase = os.tmpdir()) {
	const base = fs.realpathSync.native(fs.mkdtempSync(path.join(parentBase, "xg-agy-165-")));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const sibling = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "xg-agy-165s-")));
	t.after(() => fs.rmSync(sibling, { recursive: true, force: true }));
	// the hooks' home folder is in neither the parent nor the sibling: a folder above the hooks' own state is covered too
	const homeBase = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "xg-agy-165h-")));
	t.after(() => fs.rmSync(homeBase, { recursive: true, force: true }));
	const home = path.join(homeBase, "home");
	const live = path.join(base, "xiegent-agy");
	const out = path.join(base, "elsewhere");
	for (const d of [home, live, out]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(live, "package.json"), JSON.stringify({ name: "xiegent-agy", version: "0.0.1" }));
	fs.writeFileSync(path.join(live, "README.md"), "live\n");
	git(live, "init", "-b", "main", "-q");
	git(live, "add", ".");
	git(live, "commit", "-qm", "init");
	const slash = (p) => p.replace(/\\/g, "/");
	return { base, home, live, out, sibling, P: slash(base), L: slash(live), O: slash(out), S: slash(sibling), judged: (command, cwd = out) => findLiveBashTarget(command, cwd, live) !== undefined };
}

test("#165: deleting or moving a folder above the guarded root is refused", (t) => {
	const { base, live, P, O, S, judged } = fixture(t);
	for (const command of [
		`rm -rf ${P}`,
		`rm -r ${P}/xiegent-agy/..`,
		`rm -rf ${P}/./`,
		`rm -rf ${P}/`,
		`rm -rf ${P}/elsewhere/..`,
		`rm -f -r ${P}`,
		`rm -- ${P}`,
		`rmdir ${P}`,
		`unlink ${P}`,
		`shred -u ${P}`,
		`mv ${P} ${P}-x`,
		`mv ${P}/xiegent-agy/.. x`,
		`mv -t x ${P}`,
		`mv ${P} ${S}/`,
		`mv a ${P} ${S}/`,
		`sudo rm -rf ${P}`,
		`env X=1 rm -rf ${P}`,
		`find ${P} -name README.md -delete`,
		`find ${P} -delete`,
		`find ${P} -exec rm {} +`,
		`find ${P} -exec rm -rf {} \\;`,
		`find ${P} -type d -exec mv {} ${S} \\;`,
		`echo ${P} | xargs rm -rf`,
		`xargs rm -rf ${P}`,
		`xargs -I{} rm -rf {} <<< "${P}"`,
		`parallel rm -rf ::: ${P}`,
		`true && rm -rf ${P}`,
		`bash -c 'rm -rf ${P}'`,
		`Remove-Item -Recurse ${P}`,
		`Remove-Item ${P} -Recurse -Force`,
		`rm -Recurse -Force ${P}`,
		`Move-Item ${P} ${S}`,
		`mv ${P} ${S}`,
		// the drive root and the root folder cover every guarded root on it
		`rm -rf /`,
		// `C:/` is a drive root only on Windows; elsewhere it is the relative name of a folder
		...(process.platform === "win32" ? [`rm -rf ${path.parse(live).root.slice(0, 2)}/`] : []),
	]) {
		assert.ok(judged(command), `must be refused: ${command}`);
	}
	// from the parent itself, or from the guarded folder, the relative spellings cover it too
	assert.ok(judged("rm -rf .", base), "rm -rf . in the parent");
	assert.ok(judged("rm -rf ../", live), "rm -rf ../ in the guarded folder");
	assert.ok(judged("rm -rf ..", live), "rm -rf .. in the guarded folder");
	assert.ok(judged("find . -delete", base), "find . -delete in the parent");
	assert.ok(judged("find .. -exec rm {} +", live), "find .. -exec rm in the guarded folder");
	assert.ok(judged("ls | xargs rm -r", base), "every child of the parent, the guarded folder included");
	assert.ok(judged(`cd ${P}; rm -rf .`, O), "cd into the parent, then rm -rf .");
	assert.ok(!judged(`rm -rf ${S}`), "an unrelated folder");
	void O;
});

test("the Windows system drive is refused also when the guarded root is on another drive", { skip: process.platform !== "win32" }, (t) => {
	const { out } = fixture(t);
	const drive = process.env.SystemRoot.slice(0, 2);
	for (const s of [`${drive}/`, `${drive.toLowerCase()}/`, `${drive}/Windows`]) assert.ok(findWipeTarget(`rm -rf ${s}`, out) !== undefined, `must be refused: rm -rf ${s}`);
	assert.equal(findWipeTarget("rm -rf ./build", out), undefined);
});

test("#165: harmless writes into a parent, writes of unrelated folders and reads stay allowed", (t) => {
	const { base, P, L, O, S, judged } = fixture(t);
	for (const command of [
		// creating, touching, changing and copying into a parent
		`touch ${P}/x`,
		`touch ${P}`,
		`mkdir -p ${P}`,
		`mkdir -p ${P}/new`,
		`chmod -R 755 ${P}`,
		`chown -R x ${P}`,
		`cp a ${P}`,
		`cp -r a ${P}/`,
		`cp -t ${P} a`,
		`mv x ${P}`,
		`mv x ${P}/`,
		`mv a b ${P}/`,
		`mv -t ${P} x`,
		`echo ${P} | xargs mkdir -p`,
		`echo ${P} | xargs touch`,
		`echo ${P} | xargs chmod 755`,
		`New-Item -ItemType Directory ${P}`,
		`Copy-Item a ${P}`,
		`Move-Item x ${P}`,
		`Set-Content ${P}/x y`,
		// deleting what has nothing to do with the root
		`rm -rf ${S}`,
		`rm -rf ${O}`,
		`rm -rf ${P}/other`,
		`rm -rf ${P}/elsewhere`,
		`rmdir ${O}`,
		`mv ${O} ${S}/`,
		`find ${O} -delete`,
		`find ${S} -exec rm {} +`,
		`find ${P}/elsewhere -exec rm -rf {} \\;`,
		`Remove-Item ${O} -Recurse`,
		`Remove-Item ${S} -Recurse -Force`,
		`Move-Item ${O} ${S}`,
		`ls ${P}/elsewhere | xargs rm -r`,
		// reads and listings of the parent
		`find ${P} -name x -print`,
		`find ${P} -exec cat {} \\;`,
		`find ${P} -exec chmod 644 {} +`,
		`find ${P} -exec cp {} ${S} \\;`,
		`ls ${P} | xargs wc -l`,
		`ls -la ${P}`,
		`cat ${P}/elsewhere/x`,
	]) {
		assert.ok(!judged(command), `must be allowed: ${command}`);
	}
	// relative spellings from an unrelated folder
	assert.ok(!judged("rm -rf .", base + "/elsewhere"), "rm -rf . in a folder that is not above the root");
	assert.ok(!judged("rm -rf ./x", base), "a child of the parent that is not the root");
	void L;
});

test("#165: the home folder, which holds the guarded checkout, is covered for deleting writers and open to creating ones", (t) => {
	const home = fs.mkdtempSync(path.join(os.homedir(), "f165-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const live = path.join(home, "xiegent-agy");
	fs.mkdirSync(live);
	fs.writeFileSync(path.join(live, "package.json"), JSON.stringify({ name: "xiegent-agy", version: "0.0.1" }));
	git(live, "init", "-b", "main", "-q");
	const rel = path.basename(home);
	const judged = (command) => findLiveBashTarget(command, os.tmpdir(), live) !== undefined;
	for (const command of [`rm -rf ~/${rel}`, `rm -rf $HOME/${rel}`, `rm -rf \${HOME}/${rel}`, `mv ~/${rel} x`, `find ~/${rel} -delete`, `rm -rf ~/${rel}/xiegent-agy/..`]) {
		assert.ok(judged(command), `must be refused: ${command}`);
	}
	// the home folder itself covers the root only when the checkout is under it directly; ~ is above ~/f165-*/xiegent-agy too
	assert.ok(judged("rm -rf ~"), "rm -rf ~ covers every checkout under the home folder");
	assert.ok(judged("rm -rf $HOME"), "rm -rf $HOME");
	assert.ok(judged("find ~ -delete"), "find ~ -delete");
	for (const command of ["touch ~", "touch ~/x", "mkdir -p ~", "mkdir -p ~/work", "chmod -R u+rw ~", "cp a ~", "mv x ~", "echo ~ | xargs mkdir -p", "ls -la ~", "find ~ -name x -print"]) {
		assert.ok(!judged(command), `must be allowed: ${command}`);
	}
});

// What the hooks pass: the canonical form of a path (the drive root comes out as `c:`, which path.resolve would read as the current folder of the drive).
const hookJudged = (live, command, cwd) => findLiveBashTarget(command, cwd, live, undefined, undefined, [live], canonicalPathForCompare) !== undefined;

test("#165 review: the drive root and `/` are refused through the canonical path the hooks use, whatever folder the hook runs in", (t) => {
	const fx = fixture(t);
	const root = path.parse(fx.live).root;
	const drive = root.slice(0, 2);
	const cwds = [fx.out, os.homedir(), path.dirname(root) === root ? root : os.tmpdir()];
	const spellings = process.platform === "win32" ? ["/", drive.toUpperCase() + "/", drive.toLowerCase() + "/", drive + String.fromCharCode(92), "/."] : ["/", "/."];
	for (const cwd of cwds) {
		for (const s of spellings) {
			for (const command of [`rm -rf ${s}`, `rm -fr ${s}`, `mv ${s} x`, `find ${s} -delete`, `echo ${s} | xargs rm -rf`, `Remove-Item -Recurse ${s}`]) {
				assert.ok(hookJudged(fx.live, command, cwd), `must be refused (cwd ${cwd}): ${command}`);
			}
		}
	}
	// the same root folder as a sibling's parent is no cover: a different drive, or a folder beside it
	assert.ok(!hookJudged(fx.live, `rm -rf ${fx.S}`, fx.out));
	assert.ok(!hookJudged(fx.live, `touch /`, fx.out));
});

test("#165 review: the deleting command's spelling does not matter (case, .exe, GNU prefix, wrappers, shell code, nested tools)", (t) => {
	const fx = fixture(t);
	const { P, L, S } = fx;
	for (const command of [
		`RM -rf ${P}`,
		`Rm -rf ${P}`,
		`RM --recursive --force ${P}`,
		`RM -f ${P}`,
		`rm.exe -rf ${P}`,
		`grm -rf ${P}`,
		`MV -f ${P} x`,
		`MV -t x ${P}`,
		`RMDIR -p ${P}`,
		`find ${P} -exec RM -rf {} +`,
		`echo ${P} | xargs RM -rf`,
		`parallel RM -rf ::: ${P}`,
		`find ${P} -exec sudo rm -rf {} \\;`,
		`find ${P} -exec env rm -rf {} +`,
		`find ${P} -exec sh -c 'rm -rf {}' \\;`,
		`find ${P} -exec busybox rm -rf {} \\;`,
		`find ${P} -exec timeout 5 rm -rf {} \\;`,
		`find ${P} -exec find {} -delete \\;`,
		`echo ${P} | xargs sudo rm -rf`,
		`echo ${P} | xargs env rm -rf`,
		`echo ${P} | xargs command rm -rf`,
		`echo ${P} | xargs nice -n 5 rm -rf`,
		`echo ${P} | xargs sh -c 'rm -rf "$1"' _`,
		`echo ${P} | xargs bash -c 'rm -rf "$@"' _`,
		`echo ${P} | xargs find -delete`,
		`echo ${P} | xargs -I{} sudo mv {} x`,
		`xargs rm -rf ${P}`,
		`mv --strip-trailing-slashes ${P} x`,
		`mv -S .bak ${P} x`,
		`Rename-Item ${P} newname`,
		`ren ${P} newname`,
		`rni ${P} newname`,
	]) {
		assert.ok(hookJudged(fx.live, command, fx.out), `must be refused: ${command}`);
	}
	// the same writers aimed at something else, or copying into the parent, stay allowed
	for (const command of [`RM -rf ${S}`, `find ${S} -exec sudo rm -rf {} \\;`, `echo ${S} | xargs sudo rm -rf`, `echo ${P} | xargs sudo mkdir -p`, `echo ${P} | xargs sudo touch`, `sudo touch ${P}/x`, `sh -c 'mkdir -p ${P}'`, `find ${P} -exec sh -c 'echo {}' \\;`, `mv -S .bak x ${P}`, `Rename-Item ${S}/a b`]) {
		assert.ok(!hookJudged(fx.live, command, fx.out), `must be allowed: ${command}`);
	}
	void L;
});

test("#165 review: a wildcard that stands for a folder above the root, and the home folder when the current folder is unknown", (t) => {
	const fx = fixture(t);
	const { P, S } = fx;
	assert.ok(hookJudged(fx.live, "find * -delete", fx.base), "* in the parent");
	assert.ok(hookJudged(fx.live, "find ./* -delete", fx.base));
	assert.ok(hookJudged(fx.live, "echo * | xargs rm -rf", fx.base));
	assert.ok(hookJudged(fx.live, "ls -d * | xargs rm -rf", fx.base));
	assert.ok(hookJudged(fx.live, `rm -rf ${path.dirname(P)}/xg-agy-165-*`, fx.out), "a pattern for the parent's own name");
	assert.ok(hookJudged(fx.live, `rm -rf ${path.dirname(P)}/*`, fx.out), "every folder of the parent's parent");
	assert.ok(hookJudged(fx.live, `rm -rf /*`, fx.out), "every folder under the root");
	assert.ok(!hookJudged(fx.live, "find * -delete", fx.out), "* in a folder that is not above the root");
	assert.ok(!hookJudged(fx.live, `rm -rf ${S}/*`, fx.out), "a wildcard under an unrelated folder");
	assert.ok(!hookJudged(fx.live, `touch ${path.dirname(P)}/*`, fx.out), "touch stays open");
	assert.ok(!hookJudged(fx.live, "rm -rf *.log", fx.base), "a name pattern that cannot name the root");
	assert.ok(!hookJudged(fx.live, "rm -rf node_modules dist", fx.base), "plain names in the parent");
	// an unknown current folder: the home folder is still the home folder
	const home = fs.mkdtempSync(path.join(os.homedir(), "f165w-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const live = path.join(home, "xiegent-agy");
	fs.mkdirSync(live);
	fs.writeFileSync(path.join(live, "package.json"), JSON.stringify({ name: "xiegent-agy", version: "0.0.1" }));
	git(live, "init", "-b", "main", "-q");
	for (const command of ["rm -rf ~/*", "rm -rf $HOME/*", `rm -rf ~/${path.basename(home)}/*`, 'cd "$UNKNOWN"; rm -rf $HOME', 'cd "$UNKNOWN"; rm -rf ~', "popd; rm -rf ~", "find ~/* -delete"]) {
		assert.ok(hookJudged(live, command, os.tmpdir()), `must be refused: ${command}`);
	}
	assert.ok(!hookJudged(live, 'cd "$UNKNOWN"; touch ~/x', os.tmpdir()));
	assert.ok(!hookJudged(live, "rm -rf ~/.cache/*", os.tmpdir()));
});

test("#165 review: PowerShell expressions around a fixed folder above the root", { skip: process.platform !== "win32" }, (t) => {
	const fx = fixture(t);
	const { base, S } = fx;
	const P = base;
	for (const command of [
		`Remove-Item -Path ('${P}') -Recurse`,
		`Remove-Item -Path @('${P}') -Recurse`,
		`Remove-Item -Path ("${P}") -Recurse`,
		`Remove-Item -Recurse $("${P}")`,
		`foreach ($d in '${P}') { Remove-Item -Recurse $d }`,
		`@('${P}') | Remove-Item -Recurse`,
		`(Get-Item '${P}') | ri -r`,
		`Remove-Item -Recurse ${path.parse(base).root}*`,
		`Remove-Item -Recurse ${path.dirname(base)}${path.sep}*`,
		`Rename-Item ${P} x`,
	]) {
		assert.ok(hookJudged(fx.live, command, fx.out), `must be refused: ${command}`);
	}
	for (const command of [`Remove-Item -Path ('${S}') -Recurse`, `Set-Content -Path ('${P}\\x') y`, `New-Item -ItemType Directory -Path ('${P}')`, `Get-ChildItem -Path ('${P}')`]) {
		assert.ok(!hookJudged(fx.live, command, fx.out), `must be allowed: ${command}`);
	}
});

test("#165 review round 2: the home folder spelled as a variable, negated and class globs, and no refusal for a destination or a folder under the home", (t) => {
	const home = fs.mkdtempSync(path.join(os.homedir(), "f165r2-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const live = path.join(home, "xiegent-agy");
	fs.mkdirSync(live);
	fs.writeFileSync(path.join(live, "package.json"), JSON.stringify({ name: "xiegent-agy", version: "0.0.1" }));
	git(live, "init", "-b", "main", "-q");
	const refused = (command, cwd = os.tmpdir()) => assert.ok(hookJudged(live, command, cwd), `must be refused: ${command}`);
	const allowed = (command, cwd = os.tmpdir()) => assert.ok(!hookJudged(live, command, cwd), `must be allowed: ${command}`);
	// cd to the home folder by its variable spellings, then delete what is there
	for (const command of [
		"cd $HOME && rm -rf *",
		"cd $HOME; rm -rf .",
		'cd "$HOME" && rm -rf *',
		"cd ${HOME} && rm -rf *",
		"cd $USERPROFILE && rm -rf .",
		"pushd $HOME && rm -rf *",
		"(cd $HOME && rm -rf *)",
		"cd $HOME && ls | xargs rm -rf",
		"cd $HOME && echo * | xargs rm -rf",
		"cd $HOME/.. && rm -rf *",
	]) {
		refused(command);
	}
	allowed("cd $HOME && touch x");
	allowed("cd $HOME/work && rm -rf node_modules");
	// negated and class globs name the checkout's folder too
	for (const command of ["rm -rf ~/[!.]*", "rm -rf ~/[^.]*", "rm -rf ~/[[:alpha:]]*", "rm -rf ~/[[:alnum:]]*", "rm -rf ~/[!.][!.]*", "rm -rf ~/[!a]*", `rm -rf ~/${path.basename(home)}/[!.]*`]) {
		refused(command);
	}
	refused("echo [!.]* | xargs rm -rf", home);
	refused("find [!.]* -delete", home);
	allowed("rm -rf ~/[0-9]*");
	// find's `.*` names `..` too
	refused("find ~/.* -delete");
	refused("find .* -delete", home);
	allowed("find ~/.cache/x* -delete");
	// a folder under the home that is not the checkout's, a destination, and a computed name under the home are no cover of it
	if (process.platform === "win32") {
		for (const command of [
			"Remove-Item -Recurse (Join-Path $HOME 'foo')",
			"(Join-Path $env:USERPROFILE 'Downloads\\x') | Remove-Item -Recurse",
			"Remove-Item -Recurse ($HOME + '\\foo')",
			"$d = Join-Path $HOME 'foo'; Remove-Item -Recurse $d",
			'foreach ($f in "a","b") { Remove-Item -Recurse "$HOME\\$f" }',
			"Move-Item a (Join-Path $HOME 'b')",
		]) {
			allowed(command);
		}
	}
	allowed("mv a ~/$y");
	allowed("mv ~/a ~/$y");
	allowed("mv a ~/x/$y");
});

test("#165 review round 2: a long run of bracket characters in a pattern costs time in proportion to its length", () => {
	for (const unit of ["[", "[[:", "[!", "[]"]) {
		const pattern = unit.repeat(60000);
		const t0 = Date.now();
		wildcardSegmentMatch(pattern, "xiegent-agy");
		wildcardSegmentMatch(`a${pattern}*`, "a".repeat(50));
		assert.ok(Date.now() - t0 < 3000, `${unit.length}-char unit: ${Date.now() - t0} ms`);
	}
	assert.ok(wildcardSegmentMatch("[!.]*", "xiegent-agy"));
	assert.ok(wildcardSegmentMatch("[[:alpha:]]*", "xiegent-agy"));
	assert.ok(!wildcardSegmentMatch("[a-c]*", "xiegent-agy"));
});

// How the timing tests of this repo tell a quadratic step from a loaded machine (agy-guard-long-command-time.test.mjs): the same shape at two sizes in one test,
// the small and the large run interleaved with the faster of each kept, so a load slows both. The sizes here differ by 16x: linear growth gives a ratio of about 16
// (the quadratic scan measured 80 to 100 on the head before the fix, 17 to 40 at smaller sizes), and the limit 40 is between with room on both sides.
// The small run is floored so a very short baseline cannot inflate the ratio.
const GROWTH = 16;
const RATIO_LIMIT = 40;
const RATIO_FLOOR_MS = 30;
const CEILING_MS = 20000;
function timeOnce(fn, input) {
	const t0 = performance.now();
	fn(input);
	return performance.now() - t0;
}
function assertGrowsLinearly(label, fn, small, large) {
	let tSmall = Infinity;
	let tLarge = Infinity;
	for (let i = 0; i < 2; i++) {
		tSmall = Math.min(tSmall, timeOnce(fn, small));
		tLarge = Math.min(tLarge, timeOnce(fn, large));
	}
	assert.ok(tLarge < CEILING_MS, `${label}: ${Math.round(tLarge)} ms at ${large.length} characters`);
	const ratio = tLarge / Math.max(tSmall, RATIO_FLOOR_MS);
	assert.ok(ratio < RATIO_LIMIT, `${label}: ${Math.round(tSmall)} ms at ${small.length} characters, ${Math.round(tLarge)} ms at ${GROWTH}x the length (ratio ${ratio.toFixed(1)}, limit ${RATIO_LIMIT})`);
}

test("#165 3rd check: one word of many `[` with no `]` costs time in proportion to its length, in the pattern matcher and in the guard", (t) => {
	const fx = fixture(t);
	const home = os.homedir();
	const n = 40000;
	// A `[` after the last `]` (or with no `]` at all) is a plain character; each unit is one shape of the old quadratic scan (`indexOf("]")` once per `[`).
	for (const unit of ["[", "[ab", "[[:"]) {
		const word = (len) => unit.repeat(Math.ceil(len / unit.length));
		assertGrowsLinearly(`wildcardSegmentMatch, unit "${unit}"`, (p) => wildcardSegmentMatch(p, "xiegent-agy"), word(n), word(n * GROWTH));
		assertGrowsLinearly(
			`findLiveBashTarget (rm -rf ~/...), unit "${unit}"`,
			(w) => findLiveBashTarget(`rm -rf ~/${w}`, home, fx.live, undefined, undefined, [fx.live], canonicalPathForCompare),
			word(n),
			word(n * GROWTH),
		);
	}
	// The verdicts do not move: a `[` that closes still reads as a class, one that never closes is a plain character.
	assert.ok(wildcardSegmentMatch("[x", "[x"));
	assert.ok(!wildcardSegmentMatch("[x", "xx"));
	assert.ok(wildcardSegmentMatch("a[", "a["));
	assert.ok(wildcardSegmentMatch("[[[x]", "x"));
	assert.ok(wildcardSegmentMatch("[ab]c", "ac"));
	assert.ok(!wildcardSegmentMatch("[ab]c", "cc"));
	assert.ok(wildcardSegmentMatch("[[:alpha:]]b", "ab"));
	// a class longer than the scan bound is one character that may be anything, up to its closing bracket
	assert.ok(wildcardSegmentMatch(`[${"a".repeat(300)}]z`, "Pz"));
	assert.ok(wildcardSegmentMatch(`[${"a".repeat(300)}]z[`, "Pz["));
	assert.ok(!wildcardSegmentMatch(`[${"a".repeat(300)}]z`, "Pq"));
});

test("#165 3rd check: a bare drive (`C:`) is the drive root for `cd` and for a quoted PowerShell path, as it is for `rm -rf C:`", { skip: process.platform !== "win32" }, (t) => {
	const fx = fixture(t);
	const drive = path.parse(fx.live).root.slice(0, 2);
	const lower = drive.toLowerCase();
	const BS = String.fromCharCode(92);
	for (const command of [
		`cd ${drive} && rm -rf .`,
		`cd ${lower} && rm -rf .`,
		`cd ${drive} && rm -rf *`,
		`cd ${drive}/ && rm -rf .`,
		`cd ${drive}${BS} && rm -rf .`,
		`cd ${drive}; rm -rf .`,
		`cd ${drive} && find . -delete`,
		`Remove-Item -Path ("${drive}${BS}") -Recurse`,
		`Remove-Item -Path ('${drive}${BS}') -Recurse`,
		`Remove-Item -Path ("${lower}${BS}") -Recurse`,
		`foreach ($d in '${drive}${BS}') { Remove-Item -Recurse $d }`,
		`rm -rf ${drive}`,
		`rm -rf ${lower}`,
	]) {
		assert.ok(hookJudged(fx.live, command, fx.out), `must be refused: ${command}`);
	}
	// The switch `/c` of `cmd /c ...` is no drive: an ordinary delete through cmd stays allowed (the bare-drive reading is only for text that names a drive).
	for (const command of [`cmd /c rd /s /q build`, `cmd /c del x.txt`, `cmd /c rmdir /s /q node_modules`, `cmd /d /c rd /s /q build`, `cmd.exe /c rd /s /q out${BS}x`, `cmd /c del ${BS}foo.tmp`]) {
		for (const cwd of [fx.out, os.homedir(), path.parse(fx.live).root]) assert.ok(!hookJudged(fx.live, command, cwd), `must be allowed (cwd ${cwd}): ${command}`);
	}
	// A bare drive is no cover for a writer that only creates or touches; a different folder on the drive is not the root.
	for (const command of [`cd ${drive} && touch x`, `cd ${drive} && mkdir -p y`, `Set-Content -Path ('${drive}${BS}') x`, `cd ${drive} && ls`, `cd ${fx.S} && rm -rf x`]) {
		assert.ok(!hookJudged(fx.live, command, fx.out), `must be allowed: ${command}`);
	}
});
