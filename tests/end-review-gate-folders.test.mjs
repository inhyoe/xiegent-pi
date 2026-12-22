// The end-review gate reads the folder a commit runs in from the text of the call. This file asks real bash and git where each form
// goes and holds the gate to its one promise: a commit in a folder with an open mark is never let through. A form the gate cannot
// read may be blocked for nothing; tests/end-review-gate.test.mjs pins the everyday forms that must pass.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const END_REVIEW_BEFORE = process.env.XIEGENT_END_REVIEW;
process.env.XIEGENT_END_REVIEW = "on";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
const { default: xiegentGate } = await import("../extensions/xiegent-guard/gate/index.ts");
const state = await import("../extensions/shared/end-review-state.ts");

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { stdio: "ignore" });

/** `here` (the session cwd and its HOME) and `there`, each with sub/deep and the file f; here/l links to there/sub. */
function fillIn({ here, there }) {
	for (const dir of [here, there]) {
		fs.mkdirSync(path.join(dir, "sub", "deep"), { recursive: true });
		fs.writeFileSync(path.join(dir, "f"), "x\n");
	}
	fs.symlinkSync(path.join(there, "sub"), path.join(here, "l"));
	return { here, there };
}

/** Every form commits with `git ... commit -am x`, so the same text can ask git where it runs. */
const forms = ({ here, there }) => {
	const C = "git commit -am x";
	const T = path.basename(there);
	const H = path.basename(here);
	return [
		// Plain moves.
		`cd ${there}; ${C}`, `cd ../${T} && ${C}`, `cd "../"${T}; ${C}`, `cd ./../${T}/; ${C}`, `cd l && ${C}`, `cd ../${T}/sub/deep/../..; ${C}`,
		`git -C ../${T} commit -am x`, `git -C l commit -am x`, `git -C ../${T} -C ../${H} commit -am x`, `git -C ../${T} -C . commit -am x`,
		`cd ${there} && git -C ${here} commit -am x`, `(cd ../${T} && ${C})`, `cd ../${T}; (cd ../${H}); ${C}`, `(cd ../${H}); cd ../${T}; ${C}`,
		// Back through a link: bash goes by name, git from the folder itself.
		`cd l/..; ${C}`, `cd l; cd ..; ${C}`, `git -C l/.. commit -am x`, `git -C ${here}/l/.. commit -am x`, `cd l && git -C .. commit -am x`,
		`git -C l -C .. commit -am x`, `cd l/deep && git -C ../.. commit -am x`, `git -C ../${T}/sub/./../ commit -am x`, `cd -P l/..; ${C}`, `cd l && cd -P .. && ${C}`,
		// Physical mode.
		`set -P; cd l/..; ${C}`, `set -eP && cd l/.. && ${C}`, `set -o physical; cd l; cd ..; ${C}`, `set -e -o physical; cd l/..; ${C}`, `set -P; echo "$(cd l/.. && ${C})"`,
		// Variables, patterns and quotes.
		`cd ${there}/sub; cd ${here}; cd "$OLDPWD/.."; ${C}`, `cd ${there}; cd ${here}; cd $OLDPWD; ${C}`, `cd ${there}; cd ${here}; cd -; ${C}`, `cd ${there}; cd ${here}; cd ~-; ${C}`,
		`cd ${there}; cd ${here}; git -C "$OLDPWD" commit -am x`, `cd ${there}/sub; cd ${here}; git -C ~-/.. commit -am x`, `cd "$PWD/../${T}"; ${C}`, `D=../${T}; cd $D; ${C}`,
		`cd ../${T}/{sub,}/../../${H}; ${C}`, `cd ../${T.slice(0, 2)}*/sub/..; ${C}`, `cd ../${T.slice(0, -1)}?; ${C}`, `cd ../${T.slice(0, -1)}[${T.slice(-1)}]; ${C}`, `cd $'../${T}'; ${C}`, `cd ../\\${T}; ${C}`,
		// A cd that fails leaves bash where it was.
		`cd ${there}; cd nope; ${C}`, `cd ${there}; cd ${here} extra; ${C}`, `cd ${there}; cd "~/"; ${C}`, `cd ${there}; cd '$HOME'; ${C}`, `cd ${there}; cd f; ${C}`, `cd nope; cd ../${T}; ${C}`, `cd ../${T}/nope || cd ../${T}; ${C}`,
		// HOME: the session's own, and one that the call sets first.
		`cd ${there}; cd ~; ${C}`, `cd ${there}; git -C ~ commit -am x`, `HOME=${there}; cd ~; ${C}`, `HOME=${there}; cd "$HOME/sub"; ${C}`, `export HOME=${there}; cd "\${HOME}" && ${C}`, `read HOME <<< ${there}; cd "$HOME"; ${C}`,
		`for HOME in ${there}; do cd "$HOME"; ${C}; done`, `HOME=${there}; git -C "$HOME/sub" commit -am x`, `v=HOME; read $v <<< ${there}; cd "$HOME"; ${C}`, `eval "HO""ME=${there}"; cd "$HOME"; ${C}`,
		// CDPATH in any form.
		`CDPATH=${there}; cd sub; ${C}`, `CDPATH=${there} cd sub; ${C}`, `export CDPATH=${there}; cd sub; ${C}`, `read CDPATH <<< ${there}; cd sub; ${C}`, `for CDPATH in ${there}; do cd sub && ${C}; done`, `printf -v CDPATH %s ${there}; cd sub; ${C}`,
		// Lists, subshells, loops, wrappers.
		`false && cd ../${H}; cd ../${T}; ${C}`, `cd ../${T} | cat; ${C}`, `cd ../${T} & wait; ${C}`, `if true; then cd ../${T}; fi; ${C}`, `for d in ../${T} ../${H}; do cd $d; ${C}; done`, `f() { cd ../${T}; }; f; ${C}`, `{ cd ../${T}; }; ${C}`,
		`cd ../${T}; if (cd ../${H}; true); then ${C}; fi`, `cd ../${T}; ! (cd ../${H}; false) && ${C}`, `cd ../${T}; case x in x) cd sub;; esac; ${C}`, `case x in x) (cd ../${H}); cd ../${T};; esac; ${C}`,
		`cd ../${T}; case x in x) ${C};; esac`, `cd ../${T}; case x in a|x) ${C};; esac`, `case x in x) cd ../${T}; ${C};; esac`, `case x in a) :;; x) cd ../${T} && ${C};; esac`, `case x in x) cd ../${T};; esac; ${C}`,
		`pushd ../${T} > /dev/null; ${C}`, `pushd ../${T} > /dev/null; pushd ../${H} > /dev/null; popd > /dev/null; ${C}`, `command cd ../${T}; ${C}`, `env cd ../${H}; cd ../${T}; ${C}`, `cd ${there}; env cd ${here}; ${C}`, `env -C ../${T} ${C}`, `eval "cd ../${T}"; ${C}`,
	];
};

test("a commit in a folder with an open mark is never let through, wherever real bash and git take it", { skip: process.platform === "win32" && "bash and link semantics of POSIX" }, async (t) => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-folders-")));
	t.after(() => {
		fs.rmSync(root, { recursive: true, force: true });
		state.resetEndReviewStore();
		if (END_REVIEW_BEFORE === undefined) delete process.env.XIEGENT_END_REVIEW;
		else process.env.XIEGENT_END_REVIEW = END_REVIEW_BEFORE;
	});
	const two = (name) => ({ here: path.join(root, name, "here"), there: path.join(root, name, "there") });
	// Two worktrees of one repository, then two repositories.
	const worktrees = two("worktrees");
	fs.mkdirSync(worktrees.there, { recursive: true });
	git(worktrees.there, "init", "-q");
	git(worktrees.there, "commit", "-q", "--allow-empty", "-m", "init");
	git(worktrees.there, "worktree", "add", "-q", "--detach", worktrees.here);
	const repositories = two("repositories");
	for (const dir of Object.values(repositories)) {
		fs.mkdirSync(dir, { recursive: true });
		git(dir, "init", "-q");
	}

	for (const place of [fillIn(worktrees), fillIn(repositories)]) {
		const env = { ...process.env, HOME: place.here };
		delete env.CDPATH;
		let gate;
		xiegentGate({ on: (name, handler) => { if (name === "tool_call") gate = handler; return () => {}; }, registerTool: () => {} }, { env });
		let there = 0;
		const all = forms(place);
		/** The folders real bash runs the commits of each form in. */
		const ran = await Promise.all(all.map((command, i) => new Promise((resolve) => {
			const ask = command.replaceAll("commit -am x", "rev-parse --show-toplevel");
			assert.notEqual(ask, command, command);
			const script = path.join(root, `form-${i}.sh`);
			fs.writeFileSync(script, ask);
			execFile("bash", [script], { cwd: place.here, env, encoding: "utf8" }, (_error, stdout) => resolve([...new Set(stdout.split("\n").filter((l) => l === place.here || l === place.there))]));
		})));
		for (const [i, command] of all.entries()) {
			for (const folder of ran[i]) {
				state.resetEndReviewStore();
				// No worktree holds this path, so a commit judged in the wrong one finds nothing that blocks it.
				state.markPending(state.resolveRepo(folder), { at: Date.now(), taskId: "t3", paths: ["marked"] });
				const verdict = gate({ toolName: "bash", input: { command }, toolCallId: `c${i}` }, { cwd: place.here });
				assert.ok(verdict?.block, `let through although bash commits in ${path.relative(root, folder)}: ${command.replaceAll(root, "")}`);
				if (folder === place.there) there++;
			}
		}
		assert.ok(there > 60, `only ${there} forms reached the other folder: the list proves nothing`);
	}
});
