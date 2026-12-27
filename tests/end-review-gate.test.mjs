// End review commit gate (docs/specs/2026-12-09-end-review-design.md §4.3, §5 gate rows), driven through
// the real xiegent-guard gate tool_call handler on a fake pi. Pending marks are planted with markPending;
// repositories are real temp `git init` folders so the target repository is resolved by the real git.
// Each "blocked" case has a control in the same setup that passes (no mark, other repo, or gate off).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, "..", "extensions");

delete process.env.PI_TASK_DEPTH;
// hermetic-env.mjs defaults XIEGENT_END_REVIEW to off; the gate runs here, so turn it on and restore it after.
const END_REVIEW_BEFORE = process.env.XIEGENT_END_REVIEW;
process.env.XIEGENT_END_REVIEW = "on";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
const { default: xiegentGate } = await import(pathToFileURL(path.join(SRC, "xiegent-guard", "gate", "index.ts")).href);
const state = await import(pathToFileURL(path.join(SRC, "shared", "end-review-state.ts")).href);

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "end-review-gate-")));
after(() => {
	fs.rmSync(root, { recursive: true, force: true });
	if (END_REVIEW_BEFORE === undefined) delete process.env.XIEGENT_END_REVIEW;
	else process.env.XIEGENT_END_REVIEW = END_REVIEW_BEFORE;
});

function initRepo(name) {
	// Forward slashes: the paths are written into bash command text, where a backslash is an escape.
	const dir = path.join(root, name).replace(/\\/g, "/");
	fs.mkdirSync(dir, { recursive: true });
	execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
	return dir;
}
const repoA = initRepo("repo-a");
const repoB = initRepo("repo-b");
const outside = path.join(root, "not-a-repo").replace(/\\/g, "/");
fs.mkdirSync(outside);

/** Opens a mark on the repository `dir` belongs to. */
function pend(dir, taskId = "t3", agyRef) {
	const repo = state.resolveRepo(dir);
	assert.ok(repo, `${dir} must be a repository`);
	state.markPending(repo, { at: Date.now(), taskId, agyRef });
}

/** Wires the gate on a fake pi; `call` runs its real tool_call handler. */
function wire(opts) {
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerTool: () => {},
	};
	xiegentGate(pi, opts);
	let n = 0;
	return {
		start: (reason) => handlers.session_start[0]({ type: "session_start", reason }, { cwd: repoA }),
		registered: () => handlers.tool_call?.length === 1,
		call: (toolName, input, cwd = repoA, extra = {}) => handlers.tool_call[0]({ toolName, input, toolCallId: `c${++n}`, ...extra }, { cwd }),
	};
}

const REASON = /^\[end-review\] .*has implementer changes with no final review since .*Run one reviewer task over the whole diff/s;
const blocked = (v) => v?.block === true && REASON.test(v.reason);
const bash = (g, command, cwd) => g.call("bash", { command }, cwd);

beforeEach(() => state.resetEndReviewStore());

test("git commit is blocked in a pending repository and passes without a mark", () => {
	const g = wire();
	assert.ok(!blocked(bash(g, "git commit -m x")), "control: no mark");
	pend(repoA);
	const v = bash(g, "git commit -m x");
	assert.ok(blocked(v), JSON.stringify(v));
	assert.match(v.reason, /tasks: t3/);
	assert.ok(!blocked(bash(g, "git add -A && git push origin main")), "add and push are never blocked");
});

test("cd X && git commit targets X, not the session cwd", () => {
	const g = wire();
	pend(repoA);
	assert.ok(blocked(bash(g, `cd ${repoA} && git commit -m x`, repoB)));
	assert.ok(!blocked(bash(g, `cd ${repoB} && git commit -m x`, repoA)), "cd moved the command into the clean repository");
});

test("a commit is judged in every directory it may run in", () => {
	const g = wire();
	const sub = path.join(repoA, "sub");
	fs.mkdirSync(sub, { recursive: true });
	const [A, B] = [repoA, repoB];
	const C = "git commit -m x";
	// The commit surely runs in B: a mark of A does not hold it, a mark of B does (from A).
	const inB = [
		`cd ${B} && ${C}`,
		`cd ${B}; ${C}`,
		`cd ${B}\n${C}`,
		`cd ${B} || exit 1; ${C}`,
		`cd ${B} && make && ${C}`,
		`cd ${B} && make; ${C}`,
		`make; cd ${B}; ${C}`,
		`make && cd ${B} && ${C}`,
		`(cd ${B} && ${C})`,
		`(cd ${B}; ${C})`,
		`cd ${A}; cd ${B}; ${C}`,
		`cd ${B} && x=$(${C})`,
		`pushd ${B} && ${C}`,
		`git -C ${B} commit -m x`,
		`cd /nowhere-${process.pid} && cd ${B} && ${C}`,
	];
	for (const command of inB) {
		state.resetEndReviewStore();
		pend(A);
		assert.ok(!blocked(bash(g, command, A)), `surely in B: ${command}`);
		state.resetEndReviewStore();
		pend(B);
		assert.ok(blocked(bash(g, command, A)), `B is marked: ${command}`);
	}
	// The commit may run in A or in B: a mark of either one holds it.
	const either = [
		`(cd ${B}); ${C}`,
		`(cd ${B} && make); ${C}`,
		`cd ${B} | cat; ${C}`,
		`: | cd ${B}; ${C}`,
		`shopt -s lastpipe; : | cd ${B}; ${C}`,
		`: | (cd ${B} && ${C})`,
		`printf m | { cd ${B} && git commit -F -; }`,
		`cd ${B} & ${C}`,
		`true || cd ${B}; ${C}`,
		`true || cd ${B} && ${C}`,
		`false && cd ${B}; ${C}`,
		`! (cd ${B}); ${C}`,
		`if (cd ${B}); then :; fi; ${C}`,
		`if make; then cd ${B}; fi; ${C}`,
		`case x in a) cd ${B};; esac; ${C}`,
		`(cd ${B}; case x in x) :;; esac; ${C})`,
		`(cd ${B} # )\n${C}\n)`,
		`f() { ${C}; }; cd ${B}; f`,
		`for i in 1 2; do ${C}; cd ${B}; done`,
		`{ cd ${B}; }; ${C}`,
		`while read x; do cd ${B}; done; ${C}`,
	];
	for (const command of either) {
		for (const marked of [A, B]) {
			state.resetEndReviewStore();
			pend(marked);
			assert.ok(blocked(bash(g, command, A)), `${marked === A ? "A" : "B"} is marked: ${command}`);
		}
	}
	// A relative cd counts from the one before it, and a directory nobody can read is any repository.
	state.resetEndReviewStore();
	pend(A);
	assert.ok(blocked(bash(g, `cd ${A} && cd sub && ${C}`, B)), "sub of A");
	assert.ok(blocked(bash(g, `(cd ${A}; cd sub && ${C})`, B)), "sub of A in a subshell");
	for (const unread of [`cd "$X" && ${C}`, `cd - && ${C}`, `cd && ${C}`, `popd && ${C}`, `cd $(dirname x) && ${C}`, `cd "$X" && cd sub && ${C}`]) assert.ok(blocked(bash(g, unread, B)), unread);
	assert.ok(!blocked(bash(g, `cd "$X"; cd ${B} && ${C}`, A)), "an absolute cd after an unread one is known again");
	assert.ok(!blocked(bash(g, `cd ${B}; ${C}; for i in 1 2; do case "$i" in *2*) break;; esac; done`, B)), "the `)` of a case pattern closes no subshell");
	assert.ok(!blocked(bash(g, `echo "cd ${A}"; ${C}`, B)), "control: quoted text moves nothing");
});

test("~ and $HOME in a step directory are expanded before the lookup", () => {
	const g = wire({ env: { ...process.env, HOME: root } });
	pend(repoA);
	assert.ok(!blocked(bash(g, "cd ~/repo-b && git commit -m x", repoA)));
	assert.ok(!blocked(bash(g, 'cd "$HOME/repo-b" && git commit -m x', repoA)));
	assert.ok(!blocked(bash(g, "git -C ~/repo-b commit -m x", repoA)));
	assert.ok(!blocked(bash(g, "git -C ${HOME}/repo-b commit -m x", repoA)));
	assert.ok(blocked(bash(g, "cd ~/repo-a && git commit -m x", repoB)));
	assert.ok(blocked(bash(g, 'git -C "$HOME/repo-a" commit -m x', repoB)));
	assert.ok(blocked(bash(g, "cd ~other/repo-b && git commit -m x", repoA)), "~user stays unresolved");
});

test("a Git Bash drive path names the same folder", { skip: process.platform !== "win32" && "Windows only" }, () => {
	const g = wire();
	const msys = (p) => p.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
	pend(repoA);
	assert.ok(!blocked(bash(g, `cd ${msys(repoB)} && git commit -m x`, repoA)));
	assert.ok(!blocked(bash(g, `git -C ${msys(repoB)} commit -m x`, repoA)));
	assert.ok(blocked(bash(g, `cd ${msys(repoA)} && git commit -m x`, repoB)));
});

test("marks are dropped when another conversation starts, and kept on /reload and /fork", () => {
	const g = wire();
	pend(repoA);
	for (const reason of ["reload", "fork"]) {
		g.start(reason);
		assert.ok(blocked(bash(g, "git commit -m x")), `/${reason} keeps the mark`);
	}
	for (const reason of ["new", "resume", "startup"]) {
		pend(repoA);
		assert.ok(blocked(bash(g, "git commit -m x")), `control before ${reason}`);
		g.start(reason);
		assert.ok(!blocked(bash(g, "git commit -m x")), reason);
	}
});

test("git -C X targets X; a clean other repository passes", () => {
	const g = wire();
	pend(repoA);
	assert.ok(!blocked(bash(g, `git -C ${repoB} commit -m x`, repoA)));
	assert.ok(!blocked(bash(g, "git -C ../repo-b commit -m x", repoA)), "relative -C resolves from the session cwd");
	assert.ok(blocked(bash(g, `git -C ${repoA} commit -m x`, repoB)));
	assert.ok(blocked(bash(g, "git -C ../repo-a commit -m x", repoB)));
});

test("merge and cherry-pick are blocked, except --abort/--quit/--skip", () => {
	const g = wire();
	pend(repoA, "t3", "refs/xiegent/agy/t3");
	const v = bash(g, "git merge --ff-only refs/xiegent/agy/t3");
	assert.ok(blocked(v), JSON.stringify(v));
	assert.match(v.reason, /refs\/xiegent\/agy\/t3/);
	assert.ok(blocked(bash(g, "git cherry-pick --continue")));
	assert.ok(blocked(bash(g, "git cherry-pick abc1234")));
	assert.ok(blocked(bash(g, "git merge feature")));
	for (const c of ["git merge --abort", "git cherry-pick --abort", "git cherry-pick --quit", "git cherry-pick --skip"]) {
		assert.ok(!blocked(bash(g, c)), c);
	}
	state.resetEndReviewStore();
	assert.ok(!blocked(bash(g, "git merge --ff-only refs/xiegent/agy/t3")), "control: no mark");
});

test("git commit inside a command substitution or after another command is still found", () => {
	const g = wire();
	pend(repoA);
	assert.ok(blocked(bash(g, "git status && git commit -m x")));
	assert.ok(blocked(bash(g, "echo $(git commit -m x)")));
	assert.ok(blocked(bash(g, "timeout 60 git commit -m x")));
	assert.ok(blocked(bash(g, 'git commit -m "$(cat msg.txt)"')), "a message substitution does not hide the commit");
});

test("git commit named only inside quotes is not a git call", () => {
	const g = wire();
	pend(repoA);
	assert.ok(!blocked(bash(g, "echo 'git commit'")));
	assert.ok(!blocked(bash(g, 'echo "git merge main" | wc -c')));
	assert.ok(blocked(bash(g, "git commit -m 'git merge'")), "control: a real commit in the same setup");
});

test("an unknown target repository is blocked by any open mark, and passes with none", () => {
	const g = wire();
	assert.ok(!blocked(bash(g, "git commit -m x", outside)), "control: no mark");
	pend(repoB);
	assert.ok(blocked(bash(g, "git commit -m x", outside)), "cwd outside any repository");
	assert.ok(blocked(bash(g, `git -C ${outside} commit -m x`, repoA)), "-C outside any repository");
	assert.ok(blocked(bash(g, 'cd "$TARGET" && git commit -m x', repoA)), "cd target not readable from the text");
	assert.ok(!blocked(bash(g, "git commit -m x", repoA)), "a known clean repository still passes");
});

// Two worktrees of one repository: wtA is the main checkout, wtB a linked worktree.
const wtA = initRepo("wt-a");
execFileSync("git", ["-C", wtA, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { stdio: "ignore" });
const wtB = path.join(root, "wt-b").replace(/\\/g, "/");
execFileSync("git", ["-C", wtA, "worktree", "add", "-q", "-b", "side", wtB], { stdio: "ignore" });

test("a commit answers to its own worktree's mark only; merge and cherry-pick to any mark of the repository", () => {
	const g = wire();
	pend(wtB);
	assert.ok(!blocked(bash(g, "git commit -m x", wtA)), "commit in A while only B is marked");
	assert.ok(!blocked(bash(g, `git -C ${wtA} commit -m x`, wtB)), "-C into the clean worktree");
	assert.ok(blocked(bash(g, "git commit -m x", wtB)), "commit in B itself");
	assert.ok(blocked(bash(g, "git merge side", wtA)), "merge in A can carry B's work");
	assert.ok(blocked(bash(g, "git cherry-pick abc1234", wtA)), "cherry-pick in A");
	assert.ok(blocked(bash(g, `git --work-tree=${wtB} commit -am x`, wtA)), "a commit pointed at another work tree");
	assert.ok(blocked(bash(g, "GIT_INDEX_FILE=/tmp/i git commit -m x", wtA)), "a commit with another index");
	assert.ok(blocked(bash(g, `git -c core.worktree=${wtB} commit -am x`, wtA)), "a commit whose configuration points at another work tree");
	assert.ok(blocked(g.call("task", { subagent_type: "devops", cwd: wtA }, wtA)), "devops in A");
	assert.ok(blocked(bash(g, 'cd "$X" && git commit -m x', wtA)), "unknown directory");
	state.resetEndReviewStore();
	pend(wtA);
	assert.ok(blocked(bash(g, "git commit -m x", wtA)), "commit in A while A is marked");
	assert.ok(!blocked(bash(g, "git commit -m x", wtB)), "commit in B while only A is marked");
});

test("a commit through PowerShell or cmd answers to its own worktree's mark only when nothing is written before it, like one in bash", () => {
	const g = wire();
	pend(wtA);
	const both = (script, cwd) => [g.call("powershell", { command: script }, cwd), bash(g, `pwsh -NoProfile -Command '${script.replaceAll("'", "'\\''")}'`, cwd)].map((r) => Boolean(blocked(r)));
	for (const script of ["git commit -m 'x'", "git add -A; git commit -m 'a; b'", "git add -A && git commit -m @'\nfix: it's done\n\n- more; text\n'@", "git status; $m = 'x'; git commit -m $m", 'cmd /c "git add -A & git commit -m x"']) {
		assert.deepEqual(both(script, wtB), [false, false], `B is clean: ${script}`);
		assert.deepEqual(both(script, wtA), [true, true], `A is marked: ${script}`);
	}
	for (const script of [`Copy-Item '${wtA}/f' f; git commit -am 'x'`, `git show side:f > f; git commit -am 'x'`, `cmd /c "copy ${wtA}/f f & git commit -am x"`, "git merge side"]) assert.deepEqual(both(script, wtB), [true, true], script);
	for (const script of ['cmd /c "git add -A"; git commit -m x', 'git commit -m "sync $(git rev-parse --short HEAD)"', "git commit -m (Get-Content msg.txt -Raw)", `git commit -m x; Copy-Item '${wtA}/f' f`]) assert.deepEqual(both(script, wtB), [false, false], script);
	assert.deepEqual(both(`git commit -am x; Copy-Item '${wtA}/f' f; git commit -am x`, wtB), [true, true], "the second of two equal commits");
	for (const script of ["chcp 65001 | Out-Null; git add -A; git commit -m x", "git status | findstr M; git commit -m x"]) assert.deepEqual(both(script, wtB), [false, false], script);
	for (const command of ["pwsh -c 'git add -A; git commit -m x' && git push origin side", 'cmd /c "git commit -m x" && git push origin side', "pwsh -c 'git commit -m a'; npm test", 'cmd /c "git commit -m x > nul"', `cmd /c "cd /d ${wtB} && git add -A && git commit -m x"`, `powershell "git add -A; git commit -m 'x'"`, 'cmd /c "type msg.txt & git commit -F msg.txt"', 'cmd /c "C: && git commit -m x"', "pwsh -NoProfile <<'EOF'\ngit add -A\ngit commit -m x\nEOF", `pwsh -NoLogo -ExecutionPolicy Bypass -enc ${Buffer.from("git commit -m x", "utf16le").toString("base64")}`, "powershell.exe -NoProfile 'git commit -m x'", `pwsh -c 'git commit -m a'; cp ${wtA}/f f`])
		assert.ok(!blocked(bash(g, command, wtB)), command);
	assert.ok(!blocked(bash(g, "git commit -m a; pwsh -c 'git add -A; git commit -m b'", wtB)), "two plain commits");
	for (const command of [`cmd /c "type ${wtA}\\f > f & git commit -am x"`, `pwsh <<'EOF'\nCopy-Item ${wtA}/f f\ngit commit -am x\nEOF`, "pwsh sync.ps1; pwsh -c 'git commit -am a'", `powershell "Copy-Item ${wtA}/f f; git commit -am x"`, "powershell -File sync.ps1; pwsh -c 'git commit -am a'", `git commit -m a; pwsh -c 'Copy-Item ${wtA}/f f; git commit -am b'`, `npm test; pwsh -c 'git commit -m a'`, `cp ${wtA}/f f & pwsh -c 'git commit -am a'`, `(pwsh -c 'git commit -am a'; cp ${wtA}/f f) & sleep 1`]) assert.ok(blocked(bash(g, command, wtB)), command);
	for (const command of [`cp ${wtA}/f f && pwsh -c 'git commit -am x'`, `pwsh -c 'git commit -m a; Copy-Item ${wtA}/f f' && git commit -am b`, `pwsh -c '[IO.File]::Copy("${wtA}/f", "f", $true); git commit -m a'; git commit -am b`, "pwsh -File sync.ps1; pwsh -c 'git commit -am a'"])
		assert.ok(blocked(bash(g, command, wtB)), command);
	// What is removed, what the reader cannot follow and what the shell around the script writes are changes too.
	for (const script of ["Remove-Item f; git add -A; git commit -m x", "$a = 'f'; Remove-Item $a; git commit -am x", "Get-ChildItem *.x | Remove-Item; git commit -am x", "try { Remove-Item f } catch {}; git commit -am x", "[IO.File]::Delete('f'); git commit -am x", "Invoke-Expression $x; git commit -am x", "& $x; git commit -am x", "Start-Process node x.mjs -Wait; git commit -am x"])
		assert.deepEqual(both(script, wtB), [true, true], script);
	for (const script of ["git add -A; git commit -m x; Remove-Item f", "[Console]::OutputEncoding = [Text.Encoding]::UTF8; git add -A; git commit -m x", "$b = git branch --show-current; git commit -am \"x $b\"", "$d = [DateTime]::Now.ToString('yyyy'); git commit -m $d", "$m = @('a', 'b') -join ' '; git commit -m $m"])
		assert.deepEqual(both(script, wtB), [false, false], script);
	for (const command of [`cmd /c "pwsh -c 'Copy-Item ${wtA}/f f' & git commit -am x"`, `cmd /c "pwsh -c 'Remove-Item f' & git commit -am x"`, `pwsh -c 'cmd /c "powershell Remove-Item f & git commit -am x"'`]) assert.ok(blocked(bash(g, command, wtB)), command);
	assert.ok(!blocked(bash(g, `cmd /c "pwsh -c 'git add -A' & git commit -m x"`, wtB)));
	assert.ok(blocked(bash(g, "pwsh -c 'git add -A; git commit -m x' > f", wtB)), "the file is changed before the script starts");
	assert.ok(!blocked(bash(g, "pwsh -c 'git add -A; git commit -m x' > /dev/null 2>&1", wtB)));
});

test("a commit does not carry another worktree's unreviewed changes, however they got here", (t) => {
	const g = wire();
	const inA = (name) => path.join(wtA, name);
	t.after(() => { for (const name of ["shared.txt", "own.txt"]) fs.rmSync(inA(name), { force: true }); });
	const A = state.resolveRepo(wtA);
	const commit = () => bash(g, "git add -A && git commit -m x", wtA);
	const blobs = (...names) => new Map(names.map((name) => [name, execFileSync("git", ["-C", wtA, "hash-object", "--", name], { encoding: "utf8" }).trim()]));
	fs.writeFileSync(inA("gone.txt"), "tracked\n");
	execFileSync("git", ["-C", wtA, "add", "gone.txt"]);
	execFileSync("git", ["-C", wtA, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "gone.txt"], { stdio: "ignore" });

	state.markPending(state.resolveRepo(wtB), { at: Date.now(), taskId: "t3", paths: ["shared.txt", "gone.txt"] });
	fs.writeFileSync(inA("own.txt"), "lead\n");
	assert.ok(!blocked(commit()), "A changed no file that B's implementers changed");
	fs.writeFileSync(inA("shared.txt"), "from B\n");
	const v = commit();
	assert.ok(blocked(v), "an untracked copy of B's file");
	assert.ok(v.reason.includes(`start that review with cwd ${A.top}`), v.reason);
	state.recordReviewed(A, blobs("shared.txt", "own.txt"));
	assert.ok(!blocked(commit()), "a final review of A passed exactly this content");
	fs.writeFileSync(inA("shared.txt"), "from B, later\n");
	assert.ok(blocked(commit()), "changed after that review");
	fs.rmSync(inA("shared.txt"));
	assert.ok(!blocked(commit()));
	fs.rmSync(inA("gone.txt"));
	assert.ok(blocked(commit()), "a deletion counts");
	state.recordReviewed(A, new Map([["gone.txt", ""]]));
	assert.ok(!blocked(commit()), "a reviewed deletion");

	state.resetEndReviewStore();
	pend(wtB); // the changed paths are not known
	assert.ok(blocked(commit()), "any change in A may be B's");
	state.recordReviewed(A, new Map([["gone.txt", ""], ...blobs("own.txt")]));
	assert.ok(!blocked(commit()), "everything A holds passed a final review");
});

test("the folder a commit runs in is read the way bash and git go there", (t) => {
	const g = wire();
	const sub = path.join(wtA, "sub");
	const link = path.join(wtB, "l");
	fs.mkdirSync(sub);
	fs.symlinkSync(sub, link, "junction");
	t.after(() => {
		fs.rmSync(link, { recursive: true, force: true });
		fs.rmSync(sub, { recursive: true, force: true });
	});
	state.markPending(state.resolveRepo(wtA), { at: Date.now(), taskId: "t3", paths: ["shared.txt"] });
	const C = "git commit -am x";
	// Every one of these commits in A from a session in the clean B, or in a folder the text does not tell.
	for (const command of [
		`cd ${wtA}/sub; cd ${wtB}; cd "$OLDPWD/.."; ${C}`,
		`cd ${wtA}/sub; cd ${wtB}; cd ~-/..; ${C}`,
		`cd ${wtA}/sub; cd ${wtB}; git -C "$OLDPWD/.." commit -am x`,
		`cd ${wtA}; cd ${wtB} extra; ${C}`,
		`cd ${wtA}; cd "~/../../../../../../..${wtB}"; ${C}`,
		`cd ${wtA}; cd '$HOME/../../../../../../..${wtB}'; ${C}`,
		`cd ${wtA}/{sub,}/../../wt-b; ${C}`,
		`cd ../wt-?/../wt-b; ${C}`,
		// git goes to the parent of the folder the link leads to; bash's cd goes back by name.
		"git -C l/.. commit -am x",
		"cd l && git -C .. commit -am x",
		"git -C l -C .. commit -am x",
		`cd l && ${C}`,
	]) assert.ok(blocked(bash(g, command, wtB)), command);
	for (const command of [`cd l/..; ${C}`, `cd l; cd ..; ${C}`, `cd ${wtA}/sub && git -C ../../wt-b commit -am x`, "git -C ../wt-b commit -am x", `git -C ${wtA} -C ../wt-b commit -am x`]) {
		assert.ok(!blocked(bash(g, command, wtB)), command);
	}
	// A cd to a folder that is not there moves nothing: from a worktree inside A the next `cd ..` leads into A.
	const inner = `${wtA}/inner`;
	execFileSync("git", ["-C", wtA, "worktree", "add", "-q", "--detach", inner], { stdio: "ignore" });
	t.after(() => execFileSync("git", ["-C", wtA, "worktree", "remove", "--force", inner], { stdio: "ignore" }));
	fs.writeFileSync(path.join(inner, "file"), "x\n");
	assert.ok(blocked(bash(g, `cd nope; cd ..; ${C}`, inner)));
	assert.ok(blocked(bash(g, `cd file; cd ..; ${C}`, inner)));
	assert.ok(!blocked(bash(g, C, inner)), "control: inner itself");
});

test("a call that can bring changes in before its commit answers to every mark of the repository", (t) => {
	const g = wire();
	t.after(() => fs.rmSync(path.join(wtA, "own.txt"), { force: true }));
	fs.writeFileSync(path.join(wtA, "own.txt"), "lead\n");
	state.markPending(state.resolveRepo(wtB), { at: Date.now(), taskId: "t3", paths: ["shared.txt"] });
	for (const command of [
		`git -C ${wtB} stash && git -C ${wtA} stash pop && git -C ${wtA} commit -am x`,
		`cp ${wtB}/shared.txt shared.txt && git add -A && git commit -m x`,
		"git show side:shared.txt > shared.txt; git commit -am x",
		`git -C ${wtB} diff --output=p.txt && git commit -am x`,
		"git checkout side -- . && git commit -am x",
		`git commit -am "$(cp ${wtB}/shared.txt . ; echo x)"`,
		`(cd ${wtB} && tar c shared.txt) | tar x && git commit -am x`,
		"node build.mjs && git commit -am x",
		"npm test && git commit -am x",
		"git commit -m first; node build.mjs; git commit -am second",
		"for f in a b; do git commit -am $f; node build.mjs; done",
		"GIT_EDITOR=./edit.sh git commit",
		"git add -p own.txt && git commit -m x",
		"git commit -ap -m x",
		"git commit --int -m x",
		"git add --e own.txt && git commit -m x",
		"git --exec-path=./bin commit -am x",
		"git -c core.fsmonitor=./copy.sh commit -am x",
		"git -c core.fsmonitor=./copy.sh status; git commit -am x",
		"git diff -o shared.txt side; git commit -am x",
		"$(echo cp) ../b/shared.txt . && git commit -am x",
		"trap ./copy.sh DEBUG; git commit -am x",
		// What stands before git or cd is judged too.
		"env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=./copy.sh git commit -am x",
		"set -k; git commit -am x GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/tmp/h",
		"./bin/git commit -am x",
		`env cd ${wtB}; git commit -am x`,
		// So is what runs beside the commit.
		`git status --short && git commit -am x & cp ${wtB}/shared.txt .; wait`,
		`git commit -am x | cp ${wtB}/shared.txt .`,
		"git commit -am x | tail -1 | tee shared.txt",
		`(git commit -am x; true) | cp ${wtB}/shared.txt .`,
		`git commit -am x &\ncp ${wtB}/shared.txt .`,
	]) {
		const v = bash(g, command, wtA);
		assert.ok(blocked(v), command);
		assert.match(v.reason, /in a bash call of their own/, command);
	}
	for (const command of [
		"git add -A && git commit -q -m x && git push -q origin HEAD 2>&1 | tail -3",
		`cd ${wtA} && git add own.txt && git status --short && git commit -m 'x' > /dev/null`,
		"git commit -F /tmp/message.txt; git log -1 --oneline",
		"set -e; git -c user.name=x -c user.email=x@localhost add -- -p && git commit -mpatch",
		"git add own.txt && git commit -qF - <<'EOF'\nfix: it's done\n\nwhy > what (a & b | c)\nEOF\ngit push -q; gh pr create --fill > /tmp/pr.txt",
		"set -euo pipefail\ngit add -A\ngit commit -qm 'fix (x): a & b | c' 2>&1 | tail -3 && node build.mjs",
		`(cd ${wtA} && git add -A && git commit -qm x) | tail -1`,
		"git add own.txt && git commit -m \"$(cat <<'EOF'\nfix: x\n\nwhy (a > b)\nEOF\n)\"",
	]) assert.ok(!blocked(bash(g, command, wtA)), command);
	const own = bash(g, "node build.mjs && git commit -am x", wtB);
	assert.ok(blocked(own));
	assert.doesNotMatch(own.reason, /call of their own/, "B itself needs the review either way");
});

test("a repository-wide mark (agy ref, or kept from before marks were per worktree) blocks a commit in every worktree", () => {
	const g = wire();
	pend(wtB, "t7", "refs/xiegent/agy/t7");
	assert.ok(blocked(bash(g, "git commit -m x", wtA)), "agy ref");
	state.resetEndReviewStore();
	const repo = state.resolveRepo(wtB);
	const old = { since: Date.now(), taskIds: ["t1"], agyRefs: [], worktreeRoots: [wtB], label: wtB };
	state.endReviewStore().pending.set(repo.key, old);
	assert.ok(blocked(bash(g, "git commit -m x", wtA)), "old-shaped mark");
	assert.deepEqual(state.reviewMarks(state.resolveRepo(wtA)), [old], "a final review covers it");
	assert.ok(state.clearOnReviewerPass(repo, old, old.since + 1));
	assert.ok(!blocked(bash(g, "git commit -m x", wtA)), "cleared");
});

test("devops task items are blocked, singly or in a batch", () => {
	const g = wire();
	assert.ok(!blocked(g.call("task", { subagent_type: "devops", prompt: "commit" })), "control: no mark");
	pend(repoA);
	assert.ok(blocked(g.call("task", { subagent_type: "devops", prompt: "commit" })));
	assert.ok(blocked(g.call("task", { tasks: [{ subagent_type: "explore" }, { subagent_type: "devops" }] })));
	assert.ok(blocked(g.call("task", { subagent_type: "devops", cwd: repoA }, repoB)), "top-level cwd");
	assert.ok(blocked(g.call("task", { tasks: [{ subagent_type: "devops", cwd: repoA }] }, repoB)), "item cwd");
	assert.ok(!blocked(g.call("task", { tasks: [{ subagent_type: "devops", cwd: repoB }], cwd: repoA }, repoA)), "item cwd wins over top-level cwd");
	assert.ok(!blocked(g.call("task", { subagent_type: "reviewer", prompt: "review" })));
	assert.ok(!blocked(g.call("task", { subagent_type: "backend", prompt: "x" })));
});

test("task_send to a devops task is blocked; other tasks and unknown ids pass", () => {
	const g = wire();
	state.rememberTask("t2", { target: "agent:devops", cwd: repoA });
	state.rememberTask("t4", { target: "agent:backend", cwd: repoA });
	state.rememberTask("t5", { target: "agent:devops", cwd: repoB });
	assert.ok(!blocked(g.call("task_send", { task_id: "t2", message: "commit" })), "control: no mark");
	pend(repoA);
	assert.ok(blocked(g.call("task_send", { task_id: "t2", message: "commit" })));
	assert.ok(!blocked(g.call("task_send", { task_id: "t4", message: "commit" })));
	assert.ok(!blocked(g.call("task_send", { task_id: "t5", message: "commit" })), "devops task of a clean repository");
	assert.ok(!blocked(g.call("task_send", { task_id: "t99", message: "commit" })));
});

test("bg_run is judged like bash, with its own cwd", () => {
	const g = wire();
	assert.ok(!blocked(g.call("bg_run", { command: "git commit -m x" })), "control: no mark");
	pend(repoA);
	assert.ok(blocked(g.call("bg_run", { command: "git commit -m x" })));
	assert.ok(blocked(g.call("bg_run", { command: "git commit -m x", cwd: repoA }, repoB)));
	assert.ok(!blocked(g.call("bg_run", { command: "git commit -m x", cwd: repoB }, repoA)), "bg_run cwd, not the session cwd");
});

test("a bash call nested in codemode (parentToolCallId) is blocked", () => {
	const g = wire();
	const nested = { toolCallId: "tc2/1", parentToolCallId: "tc2" };
	assert.ok(!blocked(g.call("bash", { command: "git commit -m x" }, repoA, nested)), "control: no mark");
	pend(repoA);
	assert.ok(blocked(g.call("bash", { command: "git commit -m x" }, repoA, nested)));
});

test("XIEGENT_END_REVIEW=off lets everything through", () => {
	const g = wire({ env: { ...process.env, XIEGENT_END_REVIEW: "off" } });
	pend(repoA);
	for (const [tool, input] of [
		["bash", { command: "git commit -m x" }],
		["bash", { command: "git merge --ff-only refs/xiegent/agy/t3" }],
		["bg_run", { command: "git commit -m x" }],
		["task", { subagent_type: "devops" }],
	]) {
		assert.ok(!blocked(g.call(tool, input)), `${tool} ${JSON.stringify(input)}`);
	}
	assert.ok(blocked(wire().call("bash", { command: "git commit -m x" })), "control: the same call blocks with the gate on");
});

test("a cd that CDPATH or physical mode sends into another repository is not judged by its name", () => {
	// repo-a (no mark) holds sub/ and l -> repo-b/sub; repo-b has the mark. Bash runs each of these commits in repo-b.
	fs.mkdirSync(path.join(repoA, "sub"), { recursive: true });
	fs.mkdirSync(path.join(repoB, "sub"), { recursive: true });
	let linked = true;
	try { fs.symlinkSync(path.join(repoB, "sub"), path.join(repoA, "l"), "dir"); } catch { linked = false; }
	pend(repoB);
	const g = wire();
	assert.ok(!blocked(bash(g, "cd sub && git commit -am x")), "control: repo-a/sub has no mark");
	assert.ok(!blocked(bash(g, "set -e; cd sub && git commit -am 'fix: set the physical size on a physical device, set -x'")), "control: the word in a message");
	for (const command of [
		`read CDPATH <<< ${repoB}; cd sub; git commit -am x`,
		`for CDPATH in ${repoB}; do cd sub && git commit -am x; done`,
		`printf -v CDPATH %s ${repoB}; cd sub; git commit -am x`,
		...(linked ? ["set -P; cd l/..; git commit -am x", "set -o physical; cd l; cd ..; git commit -am x", "set -eP && cd l/.. && git commit -am x"] : []),
	]) {
		assert.ok(blocked(bash(g, command)), command);
	}
	// CDPATH exported into the session reaches every bash call.
	assert.ok(blocked(bash(wire({ env: { ...process.env, CDPATH: repoB } }), "cd sub && git commit -am x")), "CDPATH from the environment");
	assert.ok(!blocked(bash(wire({ env: { ...process.env, CDPATH: repoB } }), "cd ./sub && git commit -am x")), "bash skips CDPATH for ./sub");
});

test("a sub-agent (PI_TASK_DEPTH >= 1) is not gated", () => {
	pend(repoA);
	const child = wire({ env: { ...process.env, PI_TASK_DEPTH: "1" } });
	assert.equal(child.registered(), false, "the gate does not register below depth 0");
	assert.ok(wire().registered(), "control: the lead registers it");
	assert.ok(blocked(wire().call("bash", { command: "git commit -m x" })));
});
