// Expressions that read a model's text or command must not take exponential time: each input here is about 200 characters and kept the
// check busy for longer than anyone would wait. The check runs in a process of its own, so a relapse fails the test instead of hanging it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIMIT_MS = 20_000;

/** The JSON value of `call` (an expression over the module `m` and the text `s`), or a failure when it does not end in time. */
function judged(file, call, text) {
	const url = pathToFileURL(path.join(ROOT, file)).href;
	const code = `const m = await import(${JSON.stringify(url)}); const s = JSON.parse(process.argv[1]); console.log(JSON.stringify(${call}) ?? "null");`;
	const run = spawnSync(process.execPath, ["--input-type=module", "-e", code, "--", JSON.stringify(text)], { cwd: ROOT, encoding: "utf8", timeout: LIMIT_MS, windowsHide: true });
	assert.equal(run.error, undefined, `${call} did not end within ${LIMIT_MS} ms on ${JSON.stringify(text.slice(0, 40))}...`);
	assert.equal(run.status, 0, run.stderr);
	return JSON.parse(run.stdout);
}

const CASES = [
	["a line of emphasis marks in a reply", "extensions/xiegent-review/replycheck/replycheck.ts", "m.isPermissionAsk(s)", `a${"**".repeat(60)}b`, false],
	["options of a git command", "extensions/xiegent-task/child-guards.ts", "m.gitWriteSubcommand(s)", `git\t-${"-!\t-".repeat(60)}`, null],
	["folders of a git command", "extensions/xiegent-task/child-guards.ts", "m.gitWriteSubcommand(s)", `git\t${"-C\t-!\t".repeat(60)}`, null],
	["a git config key", "extensions/xiegent-guard/gate/gate.ts", "m.isReadOnlyBash(s)", `git config A.${"-.".repeat(60)}+`, false],
	["variables a command starts with", "extensions/shared/leading-assignments.ts", "m.leadingAssignments(s).end", `S=${"$aa".repeat(60)} tool`, 0],
	["variables that double each other", "extensions/shared/leading-assignments.ts", "Math.max(...[...m.leadingAssignments(s).values.values()].map((v) => v.length))", `A0=xxxx; ${Array.from({ length: 30 }, (_, i) => `A${i + 1}=$A${i}$A${i};`).join(" ")} tool`, 4096],
	["a PATH built from many variables", "extensions/xiegent-ux/agy-spec/limit.ts", "m.findWorkerStarts(s).length", `PATH=${"$SOME_LONG_NAME/bin:".repeat(12)}$PATH orca orchestration worker-start --agent antigravity --spec-file /tmp/a.md`, 1],
	["negations in front of an array", "extensions/xiegent-guard/reads/bash-guard.ts", "typeof m.bashWriteViolation(s)", `!${"\t !".repeat(60)} a=1 b-=(c) ls`, undefined],
];

for (const [name, file, call, text, expected] of CASES) {
	test(`no exponential time: ${name}`, () => {
		const verdict = judged(file, call, text);
		if (expected !== undefined) assert.equal(verdict, expected);
	});
}
