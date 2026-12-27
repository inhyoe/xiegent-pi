// Where a command runs after `cd` in a subshell, a pipeline, a background list or a `case` branch. A real bash says which folder is right.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gitForcesOrAmends } from "../extensions/xiegent-guard/gate/gate.ts";
import { collectGitPushes, findGitDirBashTarget, findLiveBashTarget, findWipeTarget, walkSegments } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { parseBash } from "../extensions/shared/bash-parse.ts";

const LIVE = "/live/co";
const refused = (command) => findLiveBashTarget(command, "/work", LIVE) !== undefined;

test("a cd inside a subshell, a pipeline or a background list ends with it", () => {
	for (const command of [
		`cd ${LIVE}; (cd /tmp; ls); echo x > y`,
		`cd ${LIVE} && (cd /tmp && ls) && git reset --hard`,
		`cd ${LIVE}; (cd sub; (cd /tmp; ls); echo x > y)`,
		`cd ${LIVE}; (cd /tmp; ls) | cat; rm -rf src`,
		`cd ${LIVE}; cd /tmp | cat; rm -rf src`,
		`cd ${LIVE}; { cd /tmp; ls; } | cat; rm -rf src`,
		`cd ${LIVE}; ls | while read -r d; do cd "/tmp/$d"; done; rm -rf src`,
		`cd ${LIVE}; (cd /tmp; ls) & rm -rf src`,
		`cd ${LIVE}; cd /tmp && ls & rm -rf src`,
		`cd ${LIVE}; if true; then (cd /tmp; ls); fi; rm -rf src`,
		`cd ${LIVE}; ((cd /tmp; ls) | cat); rm -rf src`,
		`cd ${LIVE}; (cat <<'E'\n) (\nE\ncd /tmp); rm -rf src`,
	]) assert.equal(refused(command), true, command);
	for (const command of [
		`cd ${LIVE}; { cd /tmp; ls; }; echo x > y`,
		`(cd ${LIVE} && git log -1) | cat; (cd /tmp; echo x > y)`,
		`cd ${LIVE}; cd /tmp; echo "(" ')' \\) x=(1 2); echo x > y`,
	]) assert.equal(refused(command), false, command);
});

test("what bash takes for data moves no command into another folder", () => {
	for (const command of [
		`(cd ${LIVE}; for ((i=0;i<1;i++)); do rm -rf src; done)`,
		`if cd ${LIVE} <&-; then rm -rf src; fi`,
		`cd ${LIVE}; (cd /tmp; echo \${x:-(}); rm -rf src`,
		`cd ${LIVE}; (cd /tmp; echo a\\ #); rm -rf src`,
		`cd ${LIVE}; case x in x) echo in; (cd /tmp); rm -rf src;; esac`,
		`cd ${LIVE}; coproc cd /tmp; rm -rf src`,
		`cd ${LIVE} \${x//|/}; rm -rf src`,
		`cd ${LIVE}; (cd /tmp; m=$(cat <<'E'\nit's\nE\n)); rm -rf src`,
		`cd ${LIVE}; (cd /tmp; git commit -m "$(cat <<'E'\nit's (\nE\n)"); rm -rf src`,
		`cd ${LIVE}; case x in a) m=$(cat <<'E'\nx\nE\n); cd /tmp;; b) rm -rf src;; esac`,
	]) assert.equal(refused(command), true, command);
});

test("a heredoc that ends at the bracket of its substitution, and a shift that is none, hide no command", () => {
	const force = ["git", "push", "--force"].join(" ");
	for (const start of [
		`git commit -m "$(cat <<EOF\nmsg\nEOF)"`,
		`git commit -m "$(cat <<'EOF'\nit's (done\nEOF)"`,
		`git commit -m "$(cat <<-'EOF'\n\tit's\n\tEOF )"`,
		`m=$(cat <<EOF\nmsg\nEOF)`,
		`m="$(echo $((1<<2))\necho hi)"`,
	]) {
		assert.equal(gitForcesOrAmends(`${start} && ${force}`), true, start);
		assert.equal(collectGitPushes(`${start}; git push`, "/work").length, 1, start);
		assert.ok(findWipeTarget(`${start}\nrm -rf ~`, "/work"), start);
		assert.equal(gitForcesOrAmends(`${start} && git push`), false, start);
	}
	// The next text with the same end word does not swallow what stands between the two.
	assert.equal(gitForcesOrAmends(`git commit -m "$(cat <<EOF\na\nEOF)"; ${force}; git commit -m "$(cat <<EOF\nb\nEOF\n)"`), true);
	assert.equal(gitForcesOrAmends(`git commit -m "$(cat <<'EOF'\n${force}\nEOF)"`), false, "only a text");
	for (const sign of ["<", ">"]) assert.equal(gitForcesOrAmends(`echo a \\${sign}& ${force}`), true, `an escaped ${sign} is no redirect`);
});

test("only one branch of a case runs: no other command is judged in the folder it went to", () => {
	for (const command of [
		`cd ${LIVE}; case "$1" in a) cd /tmp; ls;; *) echo x > y;; esac`,
		`cd ${LIVE}\ncase "$1" in\na)\ncd /tmp\n;;\nb)\nrm -rf src\n;;\nesac`,
		`cd ${LIVE}; case "$1" in a) cd /tmp;; esac; git reset --hard`,
		`cd ${LIVE}; case "$1" in a) cd /tmp;; esac; case "$2" in b) cd /var/tmp;; esac; rm -rf src`,
		`bash -c 'cd ${LIVE}; case x in a) cd /tmp;; esac; rm -rf src'`,
		`case "$1" in a) cd ${LIVE};; esac; rm -rf src`,
	]) assert.equal(refused(command), true, command);
	for (const command of [
		`cd ${LIVE}; case "$1" in a) cd /tmp; echo x > y;; b) ls;; esac`,
		`cd ${LIVE} && git log -1; cd /tmp; case "$1" in a) cd b;; esac; echo x > y`,
	]) assert.equal(refused(command), false, command);
	assert.ok(findWipeTarget('cd ~; case "$1" in a) cd /tmp;; esac; rm -rf *', "/work"));
	assert.equal(findWipeTarget('cd /tmp/x; case "$1" in a) cd b;; esac; rm -rf *', "/work"), undefined);
});

test("a command behind a heredoc in a substitution is read, whatever the text holds", () => {
	const force = ["git", "push", "--force"].join(" ");
	for (const text of ["done", "it's done", "1) fix", "it's 1) fix", "a (b", "it's (b", 'say "hi (a)', "`x` it's )", "it's ) don't ("]) {
		for (const start of [`git commit -m "$(cat <<'EOF'\n${text}\nEOF\n)"`, `m=$(cat <<'EOF'\n${text}\nEOF\n)`]) {
			assert.equal(gitForcesOrAmends(`${start} && ${force}`), true, `${start} && push --force`);
			assert.equal(collectGitPushes(`${start} && git push`, "/work").length, 1, `${start} && push`);
			assert.ok(findWipeTarget(`${start}; rm -rf ~`, "/work"), `${start}; rm`);
			assert.equal(gitForcesOrAmends(`${start} && git push`), false, start);
		}
		assert.equal(gitForcesOrAmends(`git commit -m "$(cat <<'EOF'\n${text}\n${force}\nEOF\n)"`), false, "only a text");
	}
});

test("the << of arithmetic opens no heredoc: the lines behind it are commands", () => {
	const force = ["git", "push", "--force"].join(" ");
	for (const line of ["x=$((1<<2))", "((x<<=2))", "for ((i=1;i<1<<3;i++)); do a; done", "echo $(( (1<<2) + 3 ))", "x=$(echo $((1<<2)))"]) {
		assert.equal(gitForcesOrAmends(`${line}\n${force}`), true, line);
		assert.ok(findWipeTarget(`${line}\nrm -rf ~`, "/work"), line);
	}
	for (const line of ["x=$(( $(echo 3) << 2 ))", "x=$(( $((1<<2)) << 1 ))", "(( 1<(2<<1) ))", "(((1<<2)); echo a)"]) assert.equal(gitForcesOrAmends(`${line}\n${force}`), true, line);
	assert.equal(gitForcesOrAmends(`cat <<EOF\n$((1<<2))\n${force}\nEOF`), false, "a heredoc text");
});

test("a subshell or a substitution that looks like arithmetic is read as before", () => {
	const force = ["git", "push", "--force"].join(" ");
	for (const lines of [
		// `\)` closes nothing: `((` is two subshells here, and the `<<X` stands in quotes.
		'echo "$( ((echo \\)) ) ; echo "<<X " )"',
		"((cat <<EOF \\)) )\ndon't\nEOF",
		// The heredoc of a command inside the arithmetic is one: the quote in its text opens nothing.
		"x=$(( $(wc -l <<EOF) + 1 ))\ndon't\nEOF",
		"(( $(wc -l < <(cat <<EOF)) ))\ndon't\nEOF",
		"x=$(( 1<<2 + $((wc -l) <<EOF) ))\ndon't\nEOF",
	]) {
		assert.equal(gitForcesOrAmends(`${lines}\n${force}`), true, lines);
		assert.ok(findWipeTarget(`${lines}\nrm -rf ~`, "/work"), lines);
	}
});

test("the folder in front of a variable or a pattern says where a command writes", () => {
	for (const command of [
		`for f in a b; do rm "${LIVE}/$f"; done`,
		`touch "${LIVE}/$f"`,
		`sed -i s/a/b/ ${LIVE}/src/*.ts`,
		`for f in a b; do mkdir -p ${LIVE}/out/$f; done`,
		`for f in a b; do git -C "${LIVE}/$f" reset --hard; done`,
		`for f in a b; do git -C "${LIVE}" checkout -b "$f"; done`,
		`if sudo git -C ${LIVE} status; then ls; fi`,
	]) assert.equal(refused(command), true, command);
	for (const command of [
		`for f in a b; do rm "${LIVE}-copy/$f"; done`,
		`for f in a b; do rm "${LIVE}/../other/$f"; done`,
		`for f in a b; do cp "${LIVE}/$f" .; done`,
		`for f in a b; do git -C "${LIVE}/$f" log -1; done`,
		`if [ -f a ]; then git -C ${LIVE} status; fi`,
		`rm "$f"/a.txt`,
	]) assert.equal(refused(command), false, command);
	assert.ok(findGitDirBashTarget('for f in a b; do rm ".git/$f"; done', "/work"));
	for (const dir of [`"${LIVE}"/$f`, `"${LIVE}/$f"`, `${LIVE}/*/`]) for (const command of [`cd ${dir} && git reset --hard`, `cd ${dir}; rm -rf *`, `for f in a b; do cd ${dir}; echo x > y; done`]) assert.equal(refused(command), true, command);
	for (const command of [`cd "${LIVE}"/$f && git log -1`, `cd "${LIVE}"/$f; ls; cd /tmp; rm -rf src`, `(cd "${LIVE}"/$f; ls); cd "$x"; rm -rf src`, `cd "${LIVE}-copy"/$f && rm -rf *`]) assert.equal(refused(command), false, command);
});

test("a word with a quoted part or a brace list is judged by the paths it stands for", () => {
	for (const list of [`${LIVE}{/src,/b}`, `"${LIVE}"{/src,/b}`, "/live/{b,co}/src"]) for (const command of [`touch ${list}`, `sudo rm -rf ${list}`, `find ${list} -delete`, `sed -i s/a/b/ ${list}`]) assert.equal(refused(command), true, command);
	for (const command of ["touch /live/{a,b}/src", `cp ${LIVE}/{a,b} /tmp`, `touch '/live/{b,co}/src'`]) assert.equal(refused(command), false, command);
	for (const word of ['"$X"/.git/config', '"$X/.git/config"', "$X/.git/config", '"$X"/.git/$f']) for (const command of [`sudo rm -f ${word}`, `sed -i s/a/b/ ${word}`, `touch ${word}`, `if [ -f a ]; then rm -f ${word}; fi`]) assert.ok(findGitDirBashTarget(command, "/work"), command);
	for (const command of ['cat "$X"/.git/config', 'cp "$X"/.git/config /tmp/a', 'touch "$X"/git/config']) assert.equal(findGitDirBashTarget(command, "/work"), undefined, command);
});

test("a quoted variable and what is glued to it are one path", () => {
	for (const command of ['W=/live; rm -rf "$W"/*', 'W=/live; mv "$W"/ /tmp/b', `W=${LIVE}; rm -rf "$W"/src`]) assert.equal(refused(command), true, command);
	for (const command of ['W=/live; ls "$W"/*', 'W=/tmp; rm -rf "$W"/live']) assert.equal(refused(command), false, command);
});

test("the command of a case branch is read, not its pattern", () => {
	const force = ["git", "push", "--force"].join(" ");
	for (const command of [`case x in a) ${force};; esac`, `case x in a) true;; b|c) ${force};; esac`, `case "$x" in\n  (a)\n    ${force}\n    ;;\nesac`, `if true; then case x in "a b") ${force};; esac; fi`, `case x in x) echo in; git push \${x%)} --force;; esac`, `case $(echo a; echo b) in a) ${force};; esac`, `time -p case x in x) ${force};; esac`]) assert.equal(gitForcesOrAmends(command), true, command);
	for (const command of ["case x in a) rm -rf ~;; esac", "case x in x) echo in; rm -rf ${x%)} ~;; esac"]) assert.ok(findWipeTarget(command, "/work"), command);
	assert.ok(findGitDirBashTarget("case x in a) echo x > .git/config;; esac", "/work"));
	assert.equal(refused(`case x in a) cd ${LIVE};; esac; rm -rf src`), true);
	assert.equal(refused(`cd ${LIVE}; case x in a) cd /tmp; echo x > y;; b) ls;; esac`), false);
	const words = (command) => parseBash(command).map((s) => s.words.map((w) => w.text).join(" "));
	assert.deepEqual(words("case x in a) cd b;; (c|d) e f;; esac; g"), ["case x in a", "cd b", "", "", "e f", "esac", "g"]);
	for (const command of ["echo case x in a) b", "grep case in x"]) assert.equal(words(command).length, 1, command);
	// The pattern runs nothing, what is substituted in it does.
	assert.equal(findLiveBashTarget("case x in a) :;; rm) ls;; esac", LIVE, LIVE), undefined);
	assert.ok(findLiveBashTarget("case x in a) :;; $(touch f)) ls;; esac", LIVE, LIVE));
});

test("what follows a case is judged in the folder of each branch that may have run", () => {
	for (const command of [
		`case a in a)\ncd ${LIVE}\n;; b) cd /tmp;; esac\ntouch f`,
		`case $1 in a) cd ${LIVE};; b) cd /tmp;; c) cd /var;; esac; touch f`,
		`case $1 in a) cd /tmp;; b) cd ${LIVE};; c) cd /var;; *) ls;; esac && git reset --hard`,
		`case $1 in a) cd ${LIVE};& b) ls;; c) cd /var;; esac; touch f`,
		`case $1 in a) case $2 in x) cd ${LIVE};; y) cd /tmp;; esac;; b) cd /var;; esac; touch f`,
		`cd ${LIVE}; case $1 in a) cd /tmp;; b) cd /var;; esac; touch f`,
	]) assert.equal(refused(command), true, command);
	for (const command of [
		`case $1 in a) cd ${LIVE}; git log -1;; b) cd /tmp;; esac; ls`,
		`case $1 in a) cd /x;; b) cd /tmp;; esac; touch f`,
		`case $1 in a) cd ${LIVE};; b) cd /tmp;; esac; cd /var; touch f`,
	]) assert.equal(refused(command), false, command);
	// More branches than are read one by one: what names the live folder is refused.
	const many = (dir) => `case $1 in ${Array.from({ length: 80 }, (_, i) => `a${i}) cd ${i === 3 ? dir : "/tmp"};;`).join(" ")} esac; touch f`;
	assert.equal(refused(many(LIVE)), true);
	assert.equal(refused(many("/var")), false);
});

test("a bracket inside a substitution closes no subshell of the line", () => {
	for (const text of ["`case x in x) echo ok;; esac`", "$(case x in x) echo ok;; esac)", '"$(case x in x) echo ok;; esac)"', "`echo a)`"]) assert.equal(refused(`(cd ${LIVE}; echo ${text}; touch f)`), true, text);
	assert.equal(refused("(cd /tmp; echo `case x in x) echo ok;; esac`; touch f)"), false);
});

test("a brace list is read to its end, or the command is refused", () => {
	const list = (n, last) => `{${Array.from({ length: n }, (_, i) => `a${i}`).join(",")},${last}}`;
	for (const n of [254, 255, 256, 300, 3000]) {
		assert.ok(findWipeTarget(`rm -rf ${list(n, "~")}`, "/work"), String(n));
		assert.equal(refused(`touch ${list(n, `${LIVE}/x`)}`), true, String(n));
		assert.equal(findWipeTarget(`rm -rf ${list(n, "b")}`, "/work"), undefined, String(n));
		assert.equal(refused(`touch ${list(n, "b")}`), false, String(n));
	}
	assert.ok(findWipeTarget(`rm -rf ${"{a,b}".repeat(40)}`, "/work"));
	assert.equal(refused(`touch ${LIVE}/${"{a,b}".repeat(40)}`), true);
	// A long line of JSON in a heredoc is no list.
	assert.equal(findWipeTarget(`rm -f a.json; cat > a.json <<'E'\n{${Array.from({ length: 40_000 }, (_, i) => `"k${i}":{"a":1,"b":2}`).join(",")}}\nE`, "/work"), undefined);
});

test("a case pattern with brackets of its own ends where bash ends it, and hides no command behind it", () => {
	for (const pattern of ["$(echo a))", "+([0-9]))", "@(a|b))", "$((1+2)))", "q|$(echo b))", "q) ls;; $(echo b))", "# one (or two)\na)"]) {
		assert.ok(findWipeTarget(`case $1 in ${pattern} shift; (rm -rf ~);; esac`, "/work"), pattern);
		assert.equal(refused(`case $1 in ${pattern} shift; (touch ${LIVE}/f);; esac`), true, pattern);
		assert.equal(findWipeTarget(`case $1 in ${pattern} shift; (rm -rf b);; esac`, "/work"), undefined, pattern);
	}
	// A `case` without a branch is over at once.
	for (const command of ["case x in esac; (rm -rf ~)", "f() { case $1 in esac; }; (rm -rf ~)", "case $1 in $(echo a)) ls;; esac; (rm -rf ~)"]) assert.ok(findWipeTarget(command, "/work"), command);
	assert.ok(findLiveBashTarget("bash -c 'case x in esac; yarn'", LIVE, LIVE));
	const words = (command) => parseBash(command).map((s) => s.words.map((w) => w.text).join(" "));
	assert.deepEqual(words("case x in # one) or\n@(a|b)) c d;; $(e f)) g;; esac; h"), ["case x in", "# one or", "@ a", "", "c d", "", "g", "esac", "h"]);
});

test("a line with something too long to read is still judged for the rest of it", () => {
	const cases = `case $1 in ${"a) cd /tmp;; ".repeat(80)}esac`;
	const long = `echo ${"{a,b}".repeat(40)}`;
	const json = `[${Array.from({ length: 20 }, (_, i) => `{"id":${i},"n":"a"}`).join(",")}]`;
	for (const rest of [cases, long]) {
		for (const command of [`touch f; ${rest}`, `git reset --hard; ${rest}`, `${rest}; touch f`]) assert.ok(findLiveBashTarget(command, LIVE, LIVE), command);
		assert.equal(refused(`cd ${path.dirname(LIVE)}; cd ${path.basename(LIVE)}; touch f; ${rest}`), true);
		assert.equal(refused(`touch f; ${rest}`), false);
	}
	assert.equal(refused(`cd ${path.dirname(LIVE)}; bash -c 'touch ${path.basename(LIVE)}/${"{,x}".repeat(40)}'`), true);
	// JSON on one line is data for everything but a shell.
	assert.ok(findLiveBashTarget(`cat > a.json <<'E'\n${json}\nE`, LIVE, LIVE));
	assert.equal(refused(`cat ${LIVE}/a.json; cat > /tmp/a.json <<'E'\n${json}\nE`), false);
	for (const command of [`python3 -c 'x=${json}'; rm -f a`, `curl -d "${json.replaceAll('"', '\\"')}" http://x; rm -f a`, `cat > a.json <<'E'\n${json}\nE\nbash run.sh; rm -f a.json`]) assert.equal(findWipeTarget(command, "/work"), undefined, command);
	for (const command of [`cat > a.json <<'E'\n${json}\nE\nrm -rf {~,b}`, `python3 -c 'x=${json}'; bash -c 'rm -rf {~,b}'`, `bash <<'E'\nrm -rf {~,b}${"{,a}".repeat(20)}\nE`]) assert.ok(findWipeTarget(command, "/work"), command);
});

test("a short brace list that stands for the same words again and again is read once", () => {
	const started = performance.now();
	for (const n of [12, 40]) assert.equal(refused(`bash -c 'touch b/${"{,x}".repeat(n)}'`), false);
	assert.ok(performance.now() - started < 5_000);
	// The last word stays the last: it is what `cp` writes to.
	assert.equal(refused(`cp {${LIVE},a,${LIVE}}`), true);
	assert.equal(refused(`cp {${LIVE}/a,b,/tmp}`), false);
});

test("a real bash runs each command in the folder the guard worked out", { skip: process.platform === "win32" && "bash with POSIX paths", timeout: 120_000 }, (t) => {
	const rounds = Number(process.env.XIEGENT_TEST_ROUNDS || 300);
	const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shell-folders-")));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	for (const d of ["a", "b", "c"]) fs.mkdirSync(path.join(base, d));
	const [out, script] = [path.join(base, "out.txt"), path.join(base, "run.sh")];
	let seed = Number(process.env.XIEGENT_TEST_SEED || 20261227);
	const rnd = (n) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 8) % n;
	const pick = (list) => list[rnd(list.length)];
	let marks = 0;
	const cd = () => `cd ${base}/${pick(["a", "b", "c"])}`;
	const mark = () => `mark ${marks++}`;
	const data = ["true", `echo "(" ')' \\)`, "x=(1 2)", "x=(\n1\n2\n)", "echo in", "echo a\\ #", ": $((1+(2)))", "echo $'\\')'", "true <&-", "true 3<&0", "[[ ( -n a && -n b ) || -n c ]]", "cat <(echo a) >/dev/null", "((x=1, (x)))", "time -p true"];
	// A bracket that is data for bash and no quote covers: inside `$(...)` the reader takes it for the end.
	const loose = ["echo ${x:-(}", "echo ${x#)}", "true # ) (\n:", `echo "$(echo ")")"`, `case x in y) cd ${base}/a;; x) true;; esac`, "m=$(cat <<E\nx\nE)", "m=$(cat <<E\n(\nE\n)"];
	const atom = (plain) => pick([cd, cd, cd, () => `${cd()} <&-`, () => `pushd ${base}/${pick(["a", "b", "c"])}`, mark, mark, mark, () => pick(data), () => pick(plain ? data : loose)])();
	const list = (depth, plain) => {
		let s = command(depth, plain);
		for (let i = rnd(3); i > 0; i--) s += pick(["; ", " && ", "\n", " | "]) + command(depth, plain);
		return s;
	};
	// `plain`: inside `$(...)`, where the bracket of a case pattern ends the substitution for the reader.
	const command = (depth, plain = false) => {
		if (depth <= 0) return atom(plain);
		const inner = (p = plain) => list(depth - 1, p);
		const forms = [() => atom(plain), () => atom(plain), () => `( ${inner()} )`, () => `{ ${inner()}; }`, () => `if true; then ${inner()}; fi`, () => `( ${inner()} ) >/dev/null`, () => `for i in 1; do ${inner()}; done`, () => `for ((i=0;i<1;i++)); do ${inner()}; done`, () => `if ${inner()}; then true; fi`, () => `time -p ( ${inner()} )`, () => `until ${inner()}; true; do :; done`, () => `{ ! ( ${inner()} ); true; }`, () => `{ ${inner()} & wait; }`, () => `x=$( ${inner(true)} )`];
		if (!plain) forms.push(() => `(cat <<'E' >/dev/null\n) (\nE\n${inner()} )`, () => `case x in y) true;; x) ${inner()};; esac`, () => `case x in (x) ${inner()};; esac`, () => `case x in\n"a )"|x)\n${inner()}\n;;\nesac`, () => `case $(echo a; echo b) in *) ${inner()};; esac`, () => `time -p case x in x) ${inner()};; esac`);
		return pick(forms)();
	};
	let places = 0;
	for (let i = 0; i < rounds; i++) {
		marks = 0;
		const line = `${list(2)}; ${mark()}`;
		fs.writeFileSync(script, `mark() { echo "$1 $PWD" >> ${out}; }\n${line}\n`);
		const runIt = () => {
			const run = spawnSync("bash", [script], { cwd: base, encoding: "utf8", timeout: 10_000 });
			// bash 3.2 of macOS refuses a few of the forms.
			const lines = /syntax error/.test(run.stderr) || !fs.existsSync(out) ? [] : fs.readFileSync(out, "utf8").trim().split("\n");
			fs.rmSync(out, { force: true });
			return lines.map((at) => [at.slice(0, at.indexOf(" ")), at.slice(at.indexOf(" ") + 1)]);
		};
		const guard = new Map();
		walkSegments(line, base, (v) => {
			const at = v.words.findIndex((w) => w.text === "mark");
			if (at >= 0) guard.set(v.words[at + 1].text, v.cwd);
		});
		// The guard says the same each time; a command of the script may fail on a loaded machine (once in 90,000 scripts). Only a difference that comes back counts.
		let real = runIt();
		if (real.some(([name, folder]) => guard.get(name) !== folder)) real = runIt();
		for (const [name, folder] of real) {
			assert.ok(guard.has(name), `mark ${name} is not seen in:\n${line}`);
			places++;
			assert.equal(guard.get(name), folder, `mark ${name}: bash ${folder}, guard ${guard.get(name)}, in:\n${line}`);
		}
	}
	assert.ok(places > 500, `${places} places compared`);
});
