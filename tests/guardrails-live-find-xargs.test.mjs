// pi copy of agy #150: `find <live path> -delete`, `find ... -exec rm`, `... | xargs rm` were allowed from any cwd while `rm <path>`
// was refused. findBashWriteTarget (core/guard/guardrails/gate.ts, shared with xiegent-pi) now follows find's writing
// primaries and the items xargs / parallel are fed (the same change as agy #150; the agy entry points have their own tests).
import { findLiveBashTarget } from "../extensions/xiegent-guard/guardrails/gate.ts";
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

/** A main-worktree repo standing in for the live checkout, a folder outside it, and a hermetic home. */
function fixture(t) {
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "xg-agy-150-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const home = path.join(root, "home");
	const live = path.join(root, "xiegent-agy");
	const out = path.join(root, "elsewhere");
	for (const d of [home, live, out, path.join(live, "sub")]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(live, "package.json"), JSON.stringify({ name: "xiegent-agy", version: "0.0.1" }));
	fs.writeFileSync(path.join(live, "README.md"), "live\n");
	fs.writeFileSync(path.join(live, "sub", "a.md"), "a\n");
	fs.writeFileSync(path.join(out, "x.txt"), "x\n");
	git(live, "init", "-b", "main", "-q");
	git(live, "add", ".");
	git(live, "commit", "-qm", "init");
	const SL = live.replace(/\\/g, "/");
	const OUT = out.replace(/\\/g, "/");
	const judged = (command, cwd = out) => findLiveBashTarget(command, cwd, live) !== undefined;
	return { root, home, live, out, SL, OUT, judged };
}

test("#150: find with a writing primary on a live path is blocked from any cwd", (t) => {
	const { SL, OUT, judged } = fixture(t);
	for (const command of [
		`find ${SL} -name README.md -delete`,
		`find ${SL} -exec rm {} +`,
		`find ${SL} -exec rm {} \\;`,
		`find ${SL} -execdir rm {} \\;`,
		`find ${SL} -ok rm {} \\;`,
		`find ${SL} -okdir rm {} \\;`,
		`find ${SL} -type f -exec mv {} ${OUT}/ \\;`,
		`find ${SL} -type f -exec sh -c 'rm "$1"' _ {} \\;`,
		`find ${SL} -type f -exec sed -i s/a/b/ {} +`,
		`find ${SL} -name x -fprint ${SL}/out.txt`,
		`find ${OUT} -name x -fprint ${SL}/out.txt`,
		// the command -exec runs names its own paths, and a copy whose destination is the found path writes it
		`find ${OUT} -exec cp {} ${SL}/x \\;`,
		`find ${OUT} -exec rm ${SL}/README.md \\;`,
		`find ${SL} -type f -exec cp {} {}.bak \\;`,
		`find ${SL} -type f -exec cp -t {} x \\;`,
		`find ${SL} -name x -fprintf ${SL}/out.txt %p`,
		`find -L ${SL} -delete`,
		`find -H -P ${SL} -delete`,
		`find ${SL} ! -name keep -delete`,
		`find ${SL} -type f ( -name a -o -name b ) -delete`,
		`find ${SL} ${OUT} -delete`,
		`find ${OUT} ${SL} -delete`,
		`FIND=1 find ${SL} -delete`,
		`sudo find ${SL} -delete`,
		`env LC_ALL=C find ${SL} -delete`,
		`time find ${SL} -delete`,
		`/usr/bin/find ${SL} -delete`,
		`cd ${SL} && find . -name x -delete`,
		`cd ${SL}; find sub -delete`,
		`sh -c 'find ${SL} -delete'`,
		`bash -c "find ${SL} -exec rm {} +"`,
		`echo ok; find ${SL} -delete`,
		`true && find ${SL} -delete`,
		`find ${SL}/sub/../README.md -delete`,
	]) {
		assert.ok(judged(command), `must be blocked: ${command}`);
	}
	// run in the live folder itself: no start point means the current folder
	assert.ok(judged("find . -name x -delete", path.join(SL)), "find . -delete in the live folder");
	assert.ok(judged("find -delete", SL), "find -delete (no start point) in the live folder");
});

test("#150: xargs and parallel fed from a live path are blocked, with or without options", (t) => {
	const { SL, OUT, judged } = fixture(t);
	for (const command of [
		`ls ${SL}/README.md | xargs rm`,
		`ls ${SL} | xargs -I{} rm {}`,
		`ls ${SL} | xargs -0 rm`,
		`ls ${SL} | xargs -n1 rm`,
		`ls ${SL} | xargs -P4 -I% rm %`,
		`ls ${SL} | xargs --no-run-if-empty rm -f`,
		`ls ${SL} | xargs --max-args 1 rm`,
		`ls ${SL} | xargs -- rm`,
		`ls ${SL} | xargs mv -t ${OUT}`,
		`find ${SL} -name x | xargs rm`,
		`find ${SL} -name x -print0 | xargs -0 rm -f`,
		`find ${SL} -name x -print0 | xargs -0 sh -c 'rm "$@"' _`,
		`find ${SL} -name x | xargs truncate -s 0`,
		`echo ${SL}/README.md | xargs rm`,
		`printf '%s\\n' ${SL}/README.md ${SL}/sub/a.md | xargs rm`,
		`cat ${SL}/list.txt | xargs rm`,
		`xargs rm ${SL}/README.md`,
		`xargs -I{} rm ${SL}/README.md {}`,
		`xargs rm <<< "${SL}/README.md"`,
		`ls ${SL}/README.md | sudo xargs rm`,
		`ls ${SL}/README.md | xargs sed -i s/a/b/`,
		`ls ${SL}/README.md | xargs cp ${OUT}/x.txt`,
		`ls ${OUT} | xargs -I{} cp {} ${SL}/`,
		// the destination named first (-t) or behind a wrapper in front of cp
		`cp -t ${SL} ${OUT}/x.txt`,
		`cp --target-directory=${SL} ${OUT}/x.txt`,
		`cp -vt ${SL} ${OUT}/x.txt`,
		`install -t ${SL} ${OUT}/x.txt`,
		`xargs cp ${OUT}/x.txt ${SL}/README.md`,
		`ls ${OUT} | xargs cp ${OUT}/x.txt ${SL}/y`,
		`ls ${OUT} | xargs cp -t ${SL}`,
		`ls ${SL} | xargs -I{} cp x.txt {}`,
		`parallel rm ::: ${SL}/README.md`,
		`parallel -j2 rm ::: ${SL}/README.md ${SL}/sub/a.md`,
		`ls ${SL} | parallel rm`,
		`cd ${SL} && ls | xargs rm`,
	]) {
		assert.ok(judged(command), `must be blocked: ${command}`);
	}
});

test("#150: reads, writers aimed outside the live folder and a find in a normal project stay allowed", (t) => {
	const { SL, OUT, judged } = fixture(t);
	for (const command of [
		`find ${SL} -name x -print`,
		`find ${SL} -name x`,
		`find ${SL} -type f -name '*.md' -print0`,
		`find ${SL} -type f -exec cat {} \\;`,
		`find ${SL} -type f -exec grep -l foo {} +`,
		`find ${SL} -type f -exec wc -l {} \\;`,
		`find ${SL} -type f -exec ls -l {} \\;`,
		// a copy out of the live folder only reads it
		`find ${SL} -type f -exec cp {} ${OUT}/ \\;`,
		`find ${SL} -type f -exec cp -t ${OUT} {} +`,
		`ls ${SL} | xargs cp -t ${OUT}`,
		`ls ${SL} | xargs -I{} cp {} ${OUT}/`,
		`ls ${SL} | xargs -I% cp % ${OUT}/`,
		`cp -t ${OUT} ${SL}/README.md`,
		`cp ${SL}/README.md ${OUT}/`,
		`xargs cp ${SL}/README.md ${OUT}/y`,
		`find ${SL} -name x -printf '%p\\n'`,
		`find ${OUT} -name x -delete`,
		`find ${OUT} -exec rm {} +`,
		`find ${OUT} -name x -fprint ${OUT}/out.txt`,
		`find . -name x -print`,
		`find . -name x -delete`,
		`find sub -name x -delete`,
		`find -name x -delete`,
		`ls ${SL} | xargs wc -l`,
		`ls ${SL} | xargs cat`,
		`ls ${SL} | xargs echo`,
		`ls ${SL} | xargs grep foo`,
		`xargs`,
		`find ${SL} -name x -print | xargs grep foo`,
		`find ${SL} -name x -print0 | xargs -0 wc -l`,
		`echo a | xargs rm`,
		`ls ${OUT} | xargs rm`,
		`xargs rm ${OUT}/x.txt`,
		`xargs rm <<< "${OUT}/x.txt"`,
		`ls ${SL}; ls ${OUT} | xargs echo`,
		`parallel echo ::: ${SL}/README.md`,
		`parallel rm ::: ${OUT}/x.txt`,
		`git -C ${SL} status`,
		`ls ${SL}`,
	]) {
		assert.ok(!judged(command), `must be allowed: ${command}`);
	}
});

test("#150 cross-review: rsync -t is --times, options the shared parser misreads, repeated placeholders, -t clusters, find option forms, parallel forms", (t) => {
	const { SL, OUT, judged } = fixture(t);
	for (const command of [
		// rsync has no target-directory option: its -t is --times, the destination is the last operand
		`rsync -t ${OUT}/x.txt ${SL}/README.md`,
		`rsync -avt ${OUT}/ ${SL}/`,
		`find ${OUT} -exec rsync -t {} ${SL}/ \\;`,
		// xargs options with an optional value or glued into a cluster: the command is still read
		`ls ${SL}/README.md | xargs --max-lines rm`,
		`ls ${SL}/README.md | xargs --replace rm`,
		`ls ${SL}/README.md | xargs --eof rm`,
		`xargs --max-lines rm ${SL}/README.md`,
		`ls ${OUT} | xargs -0I {} cp {} ${SL}/pwn`,
		`echo x | xargs -rn 1 rm ${SL}/README.md`,
		`echo x | xargs --process-slot-var X rm ${SL}/README.md`,
		`xargs "-0" rm ${SL}/README.md`,
		// the last placeholder given wins
		`ls ${SL}/README.md | xargs -I% -I{} cp ${OUT}/x.txt {}`,
		`ls ${SL}/README.md | xargs -i -I% cp ${OUT}/x.txt %`,
		// cp options with a value, and -t glued to a cluster
		`cp -vt${SL} ${OUT}/x.txt`,
		`cp -t ${SL} ${OUT}/x.txt -S -t`,
		`find ${SL} -type f -exec cp {} {}.bak -S .old \\;`,
		`ls ${SL} | xargs -I{} cp {} {}.bak -S .old`,
		// find: -- ends the options, a + that does not follow {} is an argument
		`find -- ${SL} -delete`,
		`find ${SL} -exec cp -S + -b {} {}.bak \\;`,
		`find ${SL} -exec cp -S + -t {} ${OUT}/x.txt \\;`,
		// items with blanks, a here-string, many words in front
		`echo "foo ${SL}/README.md" | xargs rm`,
		`xargs rm <<< "foo ${SL}/README.md"`,
		`ls ${Array.from({ length: 25000 }, (_, i) => "w" + i).join(" ")} ${SL}/README.md | xargs rm`,
		// parallel: a placeholder form of the destination, a -I option
		`parallel cp {} {.}.bak ::: ${SL}/README.md`,
		`parallel -I {} rm ${SL}/README.md ::: a`,
	]) {
		assert.ok(judged(command), `must be blocked: ${command.slice(0, 110)}`);
	}
	// run in the live folder: the folder the producer lists is the item
	assert.ok(judged("ls | xargs /bin/rm", SL), "ls | xargs /bin/rm in the live folder");
	assert.ok(judged("find -print0 | xargs -0 /bin/rm", SL), "find -print0 | xargs -0 /bin/rm in the live folder");
	assert.ok(!judged("ls | xargs /bin/rm", OUT), "the same outside the live folder");
	if (process.platform === "win32") {
		const BSL = SL.replace(/\//g, "\\");
		for (const command of [`cp -t "${BSL}" ${OUT}/x.txt`, `find "${BSL}" -delete`, `bash -c 'find "${BSL}" -delete'`, `echo "${BSL}\\README.md" | xargs rm`]) {
			assert.ok(judged(command), `must be blocked: ${command}`);
		}
	}
});

test("#150 cross-review: what only mentions the live folder earlier in another statement, a copy out of it and read-only commands stay allowed", (t) => {
	const { SL, OUT, judged } = fixture(t);
	for (const command of [
		// another statement: not the xargs's stdin
		`git -C ${SL} status && ls ${OUT} | xargs rm`,
		`git -C ${SL} status; ls ${OUT} | xargs rm`,
		`cat ${SL}/README.md\nls ${OUT} | xargs rm`,
		`ls ${SL}/README.md || ls ${OUT} | xargs rm`,
		`ls ${SL}/README.md; parallel rm ::: ${OUT}/x.txt`,
		`ls ${SL}/README.md; xargs rm <<< "${OUT}/x.txt"`,
		// rsync -t is --times: copying out of the live folder only reads it
		`rsync -t ${SL}/README.md ${OUT}/`,
		`rsync -rt ${SL}/ ${OUT}/`,
		`find ${SL} -type f -exec rsync -t {} ${OUT}/ \\;`,
		// a glued cluster and an option value are not the destination
		`ls ${SL} | xargs -0I{} cp {} ${OUT}/`,
		// parallel with options, a quoted template, a command with a folder, a syntax check, an apostrophe
		`parallel -j 2 echo ::: ${SL}/README.md`,
		`parallel 'wc -l {}' ::: ${SL}/README.md`,
		`find ${SL} -exec /usr/bin/grep -l foo {} +`,
		`find ${SL} -exec rg "don't" {} +`,
		`find ${SL} -name '*.ts' -exec node --check {} \\;`,
		`find ${SL} -exec bash -n {} \\;`,
	]) {
		assert.ok(!judged(command), `must be allowed: ${command.slice(0, 110)}`);
	}
});

test("#150 second cross-review: the command word at any position, xargs option values, shell templates of parallel, wrappers inside -exec, rsync and cp option forms", (t) => {
	const { SL, OUT, judged } = fixture(t);
	for (const command of [
		// a wrapper with an option value, a shell keyword in front: the command is still found
		`sudo -u root find ${SL} -delete`,
		`env -u HOME find ${SL} -delete`,
		`timeout -s KILL 5 find ${SL} -delete`,
		`ls ${SL}/README.md | sudo -u root xargs rm`,
		`ls ${SL}/README.md | env -u HOME xargs rm`,
		`sudo -u root parallel rm ::: ${SL}/README.md`,
		`! find ${SL} -delete`,
		`if find ${SL} -delete; then true; fi`,
		`while true; do find ${SL} -delete; break; done`,
		`ls ${SL}/README.md | ! xargs rm`,
		// a value glued to -I / -E that holds an "a" is not the -a option
		`ls ${SL}/README.md | xargs -Ia rm a`,
		`ls ${SL}/README.md | xargs -Ipath rm path`,
		`ls ${SL}/README.md | xargs -Iarg rm arg`,
		`ls ${SL}/README.md | xargs -Eabc rm`,
		// parallel runs its words as one shell line
		`parallel 'echo a; rm {}' ::: ${SL}/README.md`,
		`parallel 'true && rm {}' ::: ${SL}/README.md`,
		`parallel 'echo a > {}' ::: ${SL}/README.md`,
		`parallel echo a '>' {} ::: ${SL}/README.md`,
		`parallel true '&&' rm {} ::: ${SL}/README.md`,
		// wrappers and assignments inside the command xargs / parallel / -exec runs
		`echo x | xargs -0I {} env FOO=1 rm ${SL}/README.md`,
		`echo x | xargs -0I {} sudo -n rm ${SL}/README.md`,
		`parallel -I {} env -i rm ${SL}/README.md ::: a`,
		`find ${OUT} -exec env "FOO=a b" rm ${SL}/README.md \\;`,
		// a value that looks like an option is not one
		`ls ${SL}/README.md | xargs -E -I cp ${OUT}/x.txt`,
		`ls ${SL}/README.md | xargs --process-slot-var -I cp ${OUT}/x.txt`,
		// rsync values, and cp's abbreviated --target
		`rsync ${OUT}/x.txt ${SL}/README.md --exclude foo`,
		`rsync -a ${OUT}/ ${SL}/ -e ssh`,
		`find ${SL} -exec rsync {} {}.bak --exclude foo \\;`,
		`ls ${SL} | xargs -I{} rsync {} {}.bak --exclude foo`,
		`cp --target=${SL} ${OUT}/x.txt`,
	]) {
		assert.ok(judged(command), `must be blocked: ${command.slice(0, 110)}`);
	}
	// run in the live folder: what names another folder is not the live folder's, bash -c keeps its own pipeline
	for (const command of [
		`echo ${OUT}/x.txt | xargs rm`,
		`ls ${OUT} | xargs rm`,
		`find ${OUT} -name '*.tmp' | xargs rm`,
		`bash -c 'git -C ${SL} status && ls ${OUT} | xargs rm'`,
		`bash -c 'cat ${SL}/README.md; ls ${OUT} | xargs rm'`,
	]) {
		assert.ok(!judged(command, SL), `must be allowed in the live folder: ${command}`);
	}
	assert.ok(judged("ls | xargs rm", SL), "a producer that names no path lists the live folder");
	assert.ok(judged("echo x | xargs rm", SL), "a relative item lands in the live folder");
});

test("#150 security review: line joins, compound commands behind a pipe, shell code fed by a pipe, the home spelling, a producer-less writer in a protected folder, GNU spellings", (t) => {
	const { SL, OUT, judged } = fixture(t);
	const NL = "\\\n";
	for (const command of [
		// a backslash and a line break join the lines: the pipe is still a pipe
		`echo ${SL} | xargs ${NL} rm`,
		`ls ${SL} | xargs ${NL} -n1 rm`,
		`find ${SL} | xargs ${NL} rm`,
		`echo ${SL} | xargs rm ${NL} -f`,
		`echo ${SL} | ${NL} xargs rm`,
		`echo ${SL} ${NL} | xargs rm`,
		`ls ${SL} | parallel ${NL} rm`,
		// compound commands a pipe feeds keep the pipeline
		`echo ${SL} | if true; then xargs rm; fi`,
		`echo ${SL} | while true; do xargs rm; done`,
		`echo ${SL} | for i in 1; do xargs rm; done`,
		`find ${SL} | while read x; do echo $x; done | xargs rm`,
		`echo ${SL} | { cat; } | xargs rm`,
		`echo ${SL} | (cat; xargs rm)`,
		// shell code fed by a pipe: its stdin is that pipe
		`find ${SL} | sh -c 'xargs rm'`,
		`find ${SL} -print0 | sh -c 'xargs -0 rm'`,
		`echo ${SL} | bash -c 'cat | xargs rm'`,
		`echo ${SL} | bash -c 'xargs -I{} rm {}'`,
		`echo ${SL} | eval 'xargs rm'`,
		// GNU spellings and any case
		`echo gone | XARGS rm ${SL}/README.md`,
		`echo ${SL} | gxargs rm`,
		`gfind ${SL} -delete`,
		`mv --target-directory=${SL} src`,
		`cp --t=${SL} ${OUT}/x`,
	]) {
		assert.ok(judged(command), `must be blocked: ${command.replaceAll("\n", "<NL>").slice(0, 110)}`);
	}
	// in the live folder: a writer nothing feeds (a file, a terminal) writes relative names there
	for (const command of ["xargs rm", "xargs -a files rm", "ls | xargs rm"]) assert.ok(judged(command, SL), `must be blocked in the live folder: ${command}`);
	// what a pipeline in another statement or inside a compound command that no pipe feeds names does not feed a later xargs
	for (const command of [
		`ls ${OUT} | if true; then xargs rm; fi`,
		`if ls ${SL}; then ls ${OUT} | xargs rm; fi`,
		`echo ${SL} ; ls ${OUT} | while true; do xargs rm; break; done`,
		`bash -c 'git -C ${SL} status; ls ${OUT} | xargs rm'`,
	]) {
		assert.ok(!judged(command), `must be allowed: ${command}`);
	}
});

test("#150 security review: the home spelling of a path word", (t) => {
	const home = fs.mkdtempSync(path.join(os.homedir(), "f150-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const live = path.join(home, "xiegent-agy");
	fs.mkdirSync(live);
	const rel = path.basename(home);
	for (const command of [
		`echo $HOME/${rel}/xiegent-agy/README.md | xargs rm`,
		`ls $HOME/${rel}/xiegent-agy | xargs rm`,
		`ls \${HOME}/${rel}/xiegent-agy | xargs rm`,
		`parallel rm ::: $HOME/${rel}/xiegent-agy/README.md`,
		`cp -t $HOME/${rel}/xiegent-agy src`,
		`find $HOME/${rel}/xiegent-agy -exec rm {} +`,
	]) {
		assert.ok(findLiveBashTarget(command, os.tmpdir(), live) !== undefined, `must be blocked: ${command}`);
	}
});

test("#150 security review: a chain of commands run by commands is bounded and reads the rest as text", (t) => {
	const { SL, OUT, judged } = fixture(t);
	const chain = (n, kind) => {
		let command = "foo";
		for (let i = 0; i < n; i++) command = kind === "exec" ? `find ${OUT} -exec ${command} \\;` : `find ${OUT} -exec xargs ${command} \\;`;
		return command;
	};
	const t0 = Date.now();
	for (const [n, kind] of [[5, "xargs"], [9, "exec"], [13, "exec"], [12, "xargs"], [20, "xargs"]]) judged(chain(n, kind));
	assert.ok(Date.now() - t0 < 12_000, `chains must not blow up (took ${Date.now() - t0} ms)`);
	// the live path named deep inside a chain longer than the budget is still found, as text
	assert.ok(judged(`${chain(20, "xargs").replace("foo", `rm ${SL}/README.md`)}`), "a deep chain that names the live path");
	assert.ok(!judged(chain(20, "xargs")), "a deep chain that names nothing of the live folder");
});

test("#150: boundaries: quotes, spacing, many words, a heredoc item, a huge line and control characters", (t) => {
	const { SL, OUT, judged } = fixture(t);
	// quoted path words and an escaped terminator
	assert.ok(judged(`find "${SL}" -delete`));
	assert.ok(judged(`find '${SL}' -exec rm {} ';'`));
	assert.ok(judged(`ls "${SL}/README.md" | xargs rm`));
	// a heredoc carries the item
	assert.ok(judged(`xargs rm <<EOF\n${SL}/README.md\nEOF`));
	assert.ok(!judged(`xargs rm <<EOF\n${OUT}/x.txt\nEOF`));
	// the live path far down a long line, and many words in front of it
	const filler = Array.from({ length: 300 }, (_, i) => `w${i}`).join(" ");
	assert.ok(judged(`find ${SL} -delete ${filler}`));
	assert.ok(judged(`ls ${SL}/README.md ${filler} | xargs rm`));
	// a huge command is judged in bounded time
	const t0 = Date.now();
	judged(`ls ${"x ".repeat(20000)} | xargs rm`);
	judged(`find ${"a ".repeat(20000)} -delete`);
	assert.ok(Date.now() - t0 < 10_000, "a very long line must not stall the guard");
	// control characters and an empty or odd command never throw
	for (const command of ["find", "find -delete", "xargs", "xargs -I", "parallel", "parallel :::", "find \u0000 -delete", "ls | xargs \u0001"]) {
		assert.doesNotThrow(() => judged(command), command);
	}
});
