// gitWriteSubcommand unit cases and the frozen bba9a48 differential in extensions/xiegent-task/child-guards.ts.
// Child-guard behavior tests (allowlist, git-write role, bash timeout) live in tests/child-guards.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";

import { GIT_WRITE_TOO_DEEP, gitWriteSubcommand, registerChildGuards } from "../extensions/xiegent-task/child-guards.ts";
import { parseBash } from "./fixtures/gate-bba9a48/bash-parse.ts";

// ---------------------------------------------------------------------------
// FROZEN: HEAD bba9a48's git-write detection, copied verbatim from
// `git show bba9a48:extensions/xiegent-task/child-guards.ts` (type annotations
// dropped for this .mjs file; the entry point is renamed headGitWrite). Its
// parseBash import above points at the frozen parser in
// tests/fixtures/gate-bba9a48/bash-parse.ts, byte-identical to bba9a48's
// extensions/shared/bash-parse.ts. NEVER UPDATE this block: the second
// differential below proves the current gitWriteSubcommand detects everything
// this version detected, and updating it would erase that proof.
const GIT_WRITE_SUBCOMMANDS = new Set(["push", "commit", "reset", "checkout", "switch", "restore", "stash", "clean", "rebase", "merge", "pull", "cherry-pick", "revert", "am", "apply", "rm", "mv"]);

function gitBaseName(word) {
	const w = word.startsWith("./") ? word.slice(2) : word;
	const i = w.lastIndexOf("/");
	return i >= 0 ? w.slice(i + 1) : w;
}

function gitSubcommandFromArgs(args) {
	let i = 0;
	while (i < args.length) {
		const a = args[i];
		if (a === "-C" || a === "-c" || a === "--work-tree" || a === "--git-dir") {
			i += 2;
			continue;
		}
		if (a.startsWith("-")) {
			i += 1;
			continue;
		}
		return GIT_WRITE_SUBCOMMANDS.has(a) ? a : undefined;
	}
	return undefined;
}

const GIT_SUBST_DEPTH = 8;

const SHELL_C_SUBCOMMANDS = new Set(["sh", "bash", "zsh", "dash"]);

function findGitWrite(cmd, depth) {
	if (depth > GIT_SUBST_DEPTH) return undefined;
	for (const seg of parseBash(cmd)) {
		const words = seg.words.filter((w) => w.text.trim() !== "");
		for (let i = 0; i < words.length; i++) {
			if (gitBaseName(words[i].text) === "git") {
				const sub = gitSubcommandFromArgs(words.slice(i + 1).map((w) => w.text));
				if (sub !== undefined) return sub;
			}
			if (SHELL_C_SUBCOMMANDS.has(gitBaseName(words[i].text))) {
				const flag = words[i + 1]?.text;
				const code = words[i + 2]?.text;
				if ((flag === "-c" || flag === "-lc") && code !== undefined) {
					const found = findGitWrite(code, depth + 1);
					if (found !== undefined) return found;
				}
			}
		}
		for (const inner of seg.substitutions) {
			const found = findGitWrite(inner, depth + 1);
			if (found !== undefined) return found;
		}
	}
	return undefined;
}

function gitWriteSubcommandFloor(cmd) {
	const joined = cmd.replace(/\\\r?\n/g, " ");
	for (const text of joined === cmd ? [cmd] : [cmd, joined]) {
		for (const m of text.matchAll(/(?:^|[\s;&|(`"'])git(?:\s+(?:-[Cc]\s+\S+|--?\S+))*\s+([a-z][a-z-]*)/g)) {
			if (GIT_WRITE_SUBCOMMANDS.has(m[1])) return m[1];
		}
	}
	return undefined;
}

function headGitWrite(cmd) {
	if (typeof cmd !== "string" || cmd === "") return undefined;
	return findGitWrite(cmd, 0) ?? gitWriteSubcommandFloor(cmd);
}
// --- end of frozen bba9a48 block -------------------------------------------

test("git write detection (26 cases)", () => {
	const cases = [
		["git status", undefined],
		["git diff HEAD~1", undefined],
		["git -C /x log --oneline", undefined],
		["git commit -m x", "commit"],
		["npm test && git push origin main", "push"],
		["git --no-pager stash", "stash"],
		["git -c a=b reset --hard", "reset"],
		["cd x; git checkout -- .", "checkout"],
		["gh pr list", undefined],
		["git add -- a.js", undefined],
		["git restore --staged a.js", "restore"],
		["echo $(git push)", "push"],
		["cd x && git -C y commit -m m", "commit"],
		["git status | git stash", "stash"],
		['"git" commit -m x', "commit"],
		// The raw-text floor is intentionally conservative: it also matches git after a quote
		// (main's scan only matched after ^|whitespace|;|&|||`|( and missed this), so quoted text
		// that merely mentions `git push` blocks just like a real invocation.
		['echo "git push"', "push"],
		["env git reset --hard", "reset"],
		["sudo git push", "push"],
		["nice -n 5 git commit -m x", "commit"],
		["command git stash", "stash"],
		["xargs git rm", "rm"],
		["if true; then git push; fi", "push"],
		["for f in a; do git add $f; done", undefined],
		["bash -c 'git commit -m x'", "commit"],
		["time git rebase main", "rebase"],
		["git \\\n push", "push"],
	];
	for (const [cmd, expected] of cases) assert.equal(gitWriteSubcommand(cmd), expected, cmd);
});

test("differential: never undefined where main's scan found a subcommand (48 cases)", () => {
	// The baseline gitWriteSubcommand, the regex from commit 7c5a3dd
	// (GIT_WRITE_SUBCOMMANDS is unchanged on this branch, so the set is copied verbatim too).
	const OLD_WRITE = new Set(["push", "commit", "reset", "checkout", "switch", "restore", "stash", "clean", "rebase", "merge", "pull", "cherry-pick", "revert", "am", "apply", "rm", "mv"]);
	const oldGitWriteSubcommand = (cmd) => {
		for (const m of cmd.matchAll(/(?:^|[\s;&|(`])git(?:\s+(?:-[Cc]\s+\S+|--?\S+))*\s+([a-z][a-z-]*)/g)) {
			if (OLD_WRITE.has(m[1])) return m[1];
		}
		return undefined;
	};
	const corpus = [
		"git push",
		"git commit -m x",
		"git reset --hard",
		"git checkout -- .",
		"git stash",
		"git clean -fd",
		"git rebase main",
		"git merge main",
		"git pull",
		"git cherry-pick abc123",
		"git revert HEAD",
		"git rm file",
		"git mv a b",
		"git apply fix.patch",
		"git am fix.patch",
		"git restore --staged a.js",
		"git switch main",
		"sudo git push origin main",
		"env git reset --hard",
		"nice -n 5 git commit -m x",
		"command git stash",
		"xargs git rm f",
		"time git rebase main",
		"if true; then git push; fi",
		"npm test && git push",
		"cd x; git checkout -- .",
		"git -C /x commit -m m",
		"git -c a=b reset --hard",
		"git --no-pager stash list",
		"git -C /x -c a=b commit -m m",
		"echo $(git push)",
		"`git push`",
		"git status | git stash",
		"FOO=1 git push",
		"git status",
		"git diff HEAD~1",
		"git log --oneline",
		"git add -- a.js",
		"git show HEAD",
		"gh pr list",
		"for f in a; do git add $f; done",
		// New detections main's scan misses (parse-based or the conservative floor): no constraint
		// from the old side, but they must not break the direction below either.
		"bash -c 'git commit -m x'",
		'echo "git push"',
		"git \\\n push",
		"git --version",
		"git",
		"notgit push",
		"echo git status",
	];
	assert.ok(corpus.length >= 40, `corpus has ${corpus.length} cases`);
	for (const cmd of corpus) {
		const old = oldGitWriteSubcommand(cmd);
		if (old !== undefined) assert.equal(gitWriteSubcommand(cmd), old, cmd);
	}
});

test("shared-module forms are detected, read-only forms are not", () => {
	const detected = [
		["env -S 'git push'", "push"],
		["xargs git push", "push"],
		["sudo -u x git commit -m a", "commit"],
		["git -P push", "push"],
		["bash -ec 'git push'", "push"],
		["eval 'git push'", "push"],
		["find . -exec git push {} +", "push"],
		["bash <<'EOF'\ngit push\nEOF", "push"],
		["cat <(git push; :)", "push"],
		["timeout -k 5 10 git push", "push"],
		["git --bare -P push", "push"],
		["git -ck=v push", "push"],
	];
	for (const [cmd, expected] of detected) assert.equal(gitWriteSubcommand(cmd), expected, cmd);
	// Genuinely new: the frozen bba9a48 version (naive scan + regex floor) saw none of these,
	// because the git invocation is not literal raw text in a form either mechanism reads.
	const onlyNew = [
		["eval $'git\\x20push'", "push"],
		["bash -c $'git\\x20push'", "push"],
		["bash -ec '/usr/bin/git push'", "push"],
		["env -S 'git\\_push'", "push"],
		["printf 'git\\x20push\\n' | bash", "push"],
	];
	for (const [cmd, expected] of onlyNew) {
		assert.equal(headGitWrite(cmd), undefined, cmd);
		assert.equal(gitWriteSubcommand(cmd), expected, cmd);
	}
	const readOnly = [
		"git status",
		"git log --oneline",
		"git diff HEAD",
		"git show HEAD",
		"git config --get user.name",
		"git -P status",
		"env -S 'git status'",
		"bash -ec 'git status'",
		"xargs git status",
		"sudo -u x git log --oneline",
		"find . -exec git status {} +",
		"bash <<'EOF'\ngit diff\nEOF",
		"eval 'git show HEAD'",
		"eval $'git\\x20status'",
	];
	for (const cmd of readOnly) assert.equal(gitWriteSubcommand(cmd), undefined, cmd);
});

test("differential vs frozen HEAD bba9a48 over a generated corpus", () => {
	const subcommands = [
		["push", "push"], ["commit -m x", "commit"], ["reset --hard", "reset"], ["checkout -- .", "checkout"],
		["rebase main", "rebase"], ["merge main", "merge"], ["tag v1", undefined], ["branch -D old", undefined],
		["stash", "stash"], ["clean -fd", "clean"], ["add f", undefined], ["rm f", "rm"], ["mv a b", "mv"],
		["restore f", "restore"], ["switch main", "switch"], ["cherry-pick abc", "cherry-pick"],
		["revert HEAD", "revert"], ["am x.patch", "am"], ["apply x.patch", "apply"], ["pull", "pull"],
		["fetch", undefined], ["status", undefined], ["log --oneline", undefined], ["diff HEAD", undefined],
		["show HEAD", undefined], ["config --get user.name", undefined],
	];
	const globals = ["", "-C d", "-c k=v", "-ck=v", "--git-dir=x", "--git-dir x", "--work-tree x", "-P", "--no-pager", "--bare"];
	const wrappers = ["", "sudo -u x", "env FOO=1", "timeout 5", "nice -n 5", "nohup", "stdbuf -oL", "command", "exec", "xargs"];
	const carriers = [
		["plain", (inner) => inner],
		["sh -c", (inner) => `sh -c '${inner}'`],
		["bash -lc", (inner) => `bash -lc '${inner}'`],
		["eval", (inner) => `eval '${inner}'`],
		["env -S", (inner) => `env -S '${inner}'`],
		["xargs", (inner) => `xargs -I{} ${inner} {}`],
		["find -exec", (inner) => `find . -exec ${inner} {} +`],
		["heredoc", (inner) => `bash <<'EOF'\n${inner}\nEOF`],
		["$()", (inner) => `echo $(${inner})`],
		["<()", (inner) => `cat <(${inner}; :)`],
		["ansi-c", (inner) => `eval $'${inner.replaceAll(" ", "\\x20")}'`],
	];
	const corpus = [];
	carriers.forEach(([, carry], ci) => {
		globals.forEach((globalOpts, gi) => {
			subcommands.forEach(([sub, expected], si) => {
				const wrapper = wrappers[(ci + gi + si) % wrappers.length];
				const inner = [wrapper, "git", globalOpts, sub].filter(Boolean).join(" ");
				corpus.push([carry(inner), expected]);
			});
		});
	});
	assert.ok(corpus.length >= 1000, `corpus has ${corpus.length} commands`);
	let headDetected = 0;
	let newlyDetected = 0;
	for (const [cmd, expected] of corpus) {
		const head = headGitWrite(cmd);
		const now = gitWriteSubcommand(cmd);
		// Regression-free: everything HEAD bba9a48 detected is still detected, as the same
		// subcommand (each generated command holds exactly one git invocation).
		if (head !== undefined) {
			headDetected++;
			assert.equal(now, head, cmd);
		} else if (now !== undefined) newlyDetected++;
		assert.equal(now, expected, cmd);
	}
	assert.ok(headDetected > 0, "frozen HEAD version detected part of the corpus");
	assert.ok(newlyDetected > 0, `shared-module scan adds detections (${newlyDetected} newly detected of ${corpus.length})`);
});

test("too deeply nested substitutions fail closed instead of slipping past both scans", async () => {
	// Regression: with substitutions kept nested, both scans stopped at the depth limit and
	// the raw-text floor misses the quote-split `/usr/bin/g'it' p'ush'`, so HEAD bba9a48's
	// "push" detection became undefined. Below the limit the path is recognised by basename
	// and the quote-split words are decoded by parsing, so the same command is "push".
	const nested = (n) => "echo $(".repeat(n) + "echo; /usr/bin/g'it' p'ush'" + ")".repeat(n);
	assert.equal(gitWriteSubcommand(nested(3)), "push");
	assert.equal(gitWriteSubcommand("/usr/bin/g'it' p'ush'"), "push");
	assert.equal(gitWriteSubcommand("./git push"), "push");
	for (const n of [9, 12]) {
		const found = gitWriteSubcommand(nested(n));
		assert.notEqual(found, undefined, `depth ${n} must not pass unchecked`);
		assert.equal(found, GIT_WRITE_TOO_DEEP, `depth ${n}`);
	}
	// Read-only git below the limit stays allowed.
	assert.equal(gitWriteSubcommand("echo $(echo $(git status))"), undefined);
	// The child tool_call handler blocks the repro with the too-deep reason.
	const handlers = {};
	registerChildGuards({ on: (ev, fn) => ((handlers[ev] ??= []).push(fn)) }, { PI_TASK_BASH_ALLOW: "", PI_TASK_GIT_WRITE: "" });
	const [bashHandler] = handlers.tool_call;
	const blocked = await bashHandler({ toolName: "bash", input: { command: nested(9) } });
	assert.equal(blocked?.block, true);
	assert.match(blocked.reason, /git write check: command nests too deeply to check/);
	assert.equal(await bashHandler({ toolName: "bash", input: { command: "echo $(echo $(git status))" } }), undefined);
});
