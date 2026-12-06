import assert from "node:assert/strict";
import { test } from "node:test";
import { parseGitInvocation } from "../extensions/shared/git-invocation.ts";

test("empty args have no subcommand", () => {
	assert.deepEqual(parseGitInvocation([]), { subcommand: undefined, rest: [], globals: [] });
});

test("bare subcommand and its args", () => {
	assert.deepEqual(parseGitInvocation(["status", "--short"]), {
		subcommand: "status",
		rest: ["--short"],
		globals: [],
	});
});

for (const [name, args, globals] of [
	["-C separate", ["-C", "/repo", "log"], ["-C", "/repo"]],
	["-c separate", ["-c", "core.pager=cat", "log"], ["-c", "core.pager=cat"]],
	["-c attached", ["-ccore.pager=cat", "log"], ["-ccore.pager=cat"]],
	["--config-env =", ["--config-env=core.pager=PAGER", "log"], ["--config-env=core.pager=PAGER"]],
	["--config-env separate", ["--config-env", "core.pager=PAGER", "log"], ["--config-env", "core.pager=PAGER"]],
	["--exec-path bare", ["--exec-path"], ["--exec-path"]],
	["--exec-path =", ["--exec-path=/usr/lib/git-core", "log"], ["--exec-path=/usr/lib/git-core"]],
	["--git-dir =", ["--git-dir=/repo/.git", "log"], ["--git-dir=/repo/.git"]],
	["--git-dir separate", ["--git-dir", "/repo/.git", "log"], ["--git-dir", "/repo/.git"]],
	["--work-tree =", ["--work-tree=/repo", "log"], ["--work-tree=/repo"]],
	["--work-tree separate", ["--work-tree", "/repo", "log"], ["--work-tree", "/repo"]],
	["--namespace =", ["--namespace=refs/ns/", "log"], ["--namespace=refs/ns/"]],
	["--namespace separate", ["--namespace", "refs/ns/", "log"], ["--namespace", "refs/ns/"]],
	["--list-cmds =", ["--list-cmds=parseopt"], ["--list-cmds=parseopt"]],
	["--attr-source =", ["--attr-source=HEAD", "log"], ["--attr-source=HEAD"]],
	["--attr-source separate", ["--attr-source", "HEAD", "log"], ["--attr-source", "HEAD"]],
]) {
	test(`value global ${name}`, () => {
		const parsed = parseGitInvocation(args);
		assert.deepEqual(parsed.globals, globals);
		const last = args[args.length - 1];
		if (last === "log") assert.equal(parsed.subcommand, "log");
		else assert.equal(parsed.subcommand, undefined);
	});
}

for (const flag of [
	"-p",
	"--paginate",
	"-P",
	"--no-pager",
	"--no-replace-objects",
	"--no-lazy-fetch",
	"--no-optional-locks",
	"--no-advice",
	"--bare",
	"--literal-pathspecs",
	"--glob-pathspecs",
	"--noglob-pathspecs",
	"--icase-pathspecs",
	"--html-path",
	"--man-path",
	"--info-path",
]) {
	test(`flag global ${flag} is not the subcommand`, () => {
		assert.deepEqual(parseGitInvocation([flag, "status", "-s"]), {
			subcommand: "status",
			rest: ["-s"],
			globals: [flag],
		});
	});
}

test("--exec-path does not consume the following word", () => {
	assert.deepEqual(parseGitInvocation(["--exec-path", "status"]), {
		subcommand: "status",
		rest: [],
		globals: ["--exec-path"],
	});
});

test("a value global consumes a value starting with '-'", () => {
	assert.deepEqual(parseGitInvocation(["--git-dir", "--bare", "status"]), {
		subcommand: "status",
		rest: [],
		globals: ["--git-dir", "--bare"],
	});
});

test("combinations of globals before the subcommand", () => {
	assert.deepEqual(
		parseGitInvocation(["-C", "/repo", "-c", "a.b=1", "-cc.d=2", "--no-pager", "--namespace=x", "--bare", "log", "--oneline"]),
		{
			subcommand: "log",
			rest: ["--oneline"],
			globals: ["-C", "/repo", "-c", "a.b=1", "-cc.d=2", "--no-pager", "--namespace=x", "--bare"],
		},
	);
});

test("globals alone yield no subcommand and empty rest", () => {
	assert.deepEqual(parseGitInvocation(["-C", "/repo"]), {
		subcommand: undefined,
		rest: [],
		globals: ["-C", "/repo"],
	});
});

test("a value global missing its value yields no subcommand", () => {
	assert.deepEqual(parseGitInvocation(["--git-dir"]), {
		subcommand: undefined,
		rest: [],
		globals: ["--git-dir"],
	});
	assert.deepEqual(parseGitInvocation(["-c"]), {
		subcommand: undefined,
		rest: [],
		globals: ["-c"],
	});
});

for (const flag of ["-v", "--version", "-h", "--help"]) {
	test(`${flag} means no subcommand`, () => {
		assert.deepEqual(parseGitInvocation(["-C", "/repo", flag]), {
			subcommand: undefined,
			rest: [],
			globals: ["-C", "/repo", flag],
		});
		assert.deepEqual(parseGitInvocation([flag, "status"]), {
			subcommand: undefined,
			rest: ["status"],
			globals: [flag],
		});
	});
}

for (const args of [
	["--unknown", "status"],
	["--super-prefix=x", "status"],
	["-x", "status"],
	["-", "status"],
	["-C/repo", "status"],
	["--git-dir-x=/repo", "status"],
	["--bare=x", "status"],
	["--list-cmds", "parseopt", "status"],
	["--version=1", "status"],
]) {
	test(`unknown option ${args[0]} fails closed`, () => {
		const parsed = parseGitInvocation(args);
		assert.equal(parsed.subcommand, undefined);
		assert.deepEqual(parsed.globals, []);
		assert.deepEqual(parsed.rest, args);
	});
}

test("an unknown option after globals keeps those globals and fails closed", () => {
	assert.deepEqual(parseGitInvocation(["--no-pager", "--unknown", "status"]), {
		subcommand: undefined,
		rest: ["--unknown", "status"],
		globals: ["--no-pager"],
	});
});

test("'--' before the subcommand is unknown (git rejects it)", () => {
	assert.deepEqual(parseGitInvocation(["--", "status"]), {
		subcommand: undefined,
		rest: ["--", "status"],
		globals: [],
	});
});

test("'--' after the subcommand belongs to rest", () => {
	assert.deepEqual(parseGitInvocation(["log", "--", "path"]), {
		subcommand: "log",
		rest: ["--", "path"],
		globals: [],
	});
});
