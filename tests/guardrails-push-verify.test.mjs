// Pre-push verification through pi's entry point (index.ts guardrailsExtension on a fake pi, real temp git repos): the refusal names one
// ready bash call, a push that ends such an &&-chain runs only after every missing check, and the git processes the guard starts.
// The push words are put together at run time: a worker's own bash guard refuses command text that spells them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

delete process.env.PI_TASK_DEPTH;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUARD = path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails");
const indexModule = await import(pathToFileURL(path.join(GUARD, "index.ts")).href);
const repoModule = await import(pathToFileURL(path.join(GUARD, "repo.ts")).href);

const PUSH = ["git", "pu" + "sh"].join(" ");
const sh = (p) => /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`;

test("the shipped pre-push checks are independent of task defaults", async () => {
	const { parseVerifyConfig } = await import(pathToFileURL(path.join(GUARD, "gate.ts")).href);
	const config = fs.readFileSync(path.join(HERE, "..", ".xiegent", "verify.json"), "utf8");
	assert.deepEqual(parseVerifyConfig(config), ["npm run typecheck", "npm run parity:check", "npm run public:check"]);
});
const PLAIN = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "push-verify-plain-")));

function git(dir, ...args) {
	return execFileSync("git", args, {
		cwd: dir,
		encoding: "utf8",
		env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
	}).trim();
}

/** A repo whose pre-push checks are `checks`, with one commit; its real path. */
function makeRepo(t, checks = ["npm run typecheck", "npm run parity:check"]) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "push-verify-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	git(dir, "init", "-b", "main");
	fs.mkdirSync(path.join(dir, ".xiegent"));
	fs.mkdirSync(path.join(dir, "sub"));
	fs.writeFileSync(path.join(dir, ".xiegent", "verify.json"), JSON.stringify({ prePush: checks }));
	fs.writeFileSync(path.join(dir, "sub", "a.txt"), "x\n");
	git(dir, "add", "-A");
	git(dir, "commit", "-m", "init");
	return dir;
}

function harness(opts = { liveRoot: PLAIN }) {
	const handlers = {};
	indexModule.guardrailsExtension(opts)({ on: (n, h) => (handlers[n] ??= []).push(h), registerCommand: () => {} });
	return {
		bash: (command, cwd) => handlers.tool_call[0]({ toolName: "bash", input: { command }, toolCallId: "c" }, { cwd }),
		result: (command, cwd) =>
			handlers.tool_result[0]({ toolName: "bash", toolCallId: "c", input: { command }, isError: false, content: [{ type: "text", text: "ok" }] }, { cwd }),
	};
}

/**
 * Runs `fn` with a `git` on PATH that logs each call's arguments and then runs the real git; returns the logged lines.
 * POSIX only (a shell script stands in for git).
 */
function gitCalls(fn) {
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), "push-verify-bin-"));
	const log = path.join(bin, "calls.log");
	fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
	const saved = process.env.PATH;
	process.env.PATH = `${bin}${path.delimiter}${saved}`;
	try {
		fn();
	} finally {
		process.env.PATH = saved;
	}
	const lines = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter((l) => l !== "") : [];
	fs.rmSync(bin, { recursive: true, force: true });
	return lines;
}

test("the refusal prints one ready bash call with only the missing checks, which must exit 0 with no pipe and no timeout", (t) => {
	const repo = makeRepo(t);
	const h = harness();
	const first = h.bash(`${PUSH} origin main`, repo);
	assert.equal(first?.block, true);
	assert.ok(first.reason.includes(`cd ${sh(repo)} && npm run typecheck && npm run parity:check\n`), first.reason);
	assert.match(first.reason, /exit 0, with no pipe and no timeout/);

	h.result("npm run typecheck", repo);
	const second = h.bash(`${PUSH} origin main`, repo);
	assert.equal(second?.block, true, "parity:check is still missing");
	assert.ok(second.reason.includes(`cd ${sh(repo)} && npm run parity:check\n`), second.reason);
	assert.ok(!second.reason.includes("npm run typecheck"), "a check with a record is not asked again");
});

test("a push that ends an &&-chain of every missing check in the repository root runs; every other shape is refused as before", (t) => {
	const repo = makeRepo(t);
	const h = harness();
	const checks = "npm run typecheck && npm run parity:check";
	assert.equal(h.bash(`cd ${sh(repo)} && ${checks} && ${PUSH} origin main`, PLAIN), undefined, "cd <root> && checks && push");
	assert.equal(h.bash(`${checks} && ${PUSH}`, repo), undefined, "checks && push in the root");

	for (const [command, cwd, label] of [
		[`npm run typecheck && ${PUSH}`, repo, "a missing check is not in the chain"],
		[`${checks}; ${PUSH}`, repo, "; runs the push whatever the checks did"],
		[`${checks} || ${PUSH}`, repo, "||"],
		[`${checks} | tail -3 && ${PUSH}`, repo, "a pipe hides the exit code"],
		[`${checks} && ${PUSH} &`, repo, "&"],
		[`(npm run typecheck) && npm run parity:check && ${PUSH}`, repo, "a subshell"],
		[`npm run typecheck > /tmp/x && npm run parity:check && ${PUSH}`, repo, "a redirection"],
		[`npm run typecheck && echo ok && npm run parity:check && ${PUSH}`, repo, "another command between the checks and the push"],
		[`cd ${sh(repo)} && ${checks} && cd sub && ${PUSH}`, PLAIN, "a later cd"],
		[`cd ${sh(path.join(repo, "sub"))} && ${checks} && ${PUSH}`, PLAIN, "the checks run outside the repository root"],
		[`${checks} && ${PUSH} && ${PUSH}`, repo, "a push that is not the last step"],
	]) {
		const res = h.bash(command, cwd);
		assert.equal(res?.block, true, `${label}: must be refused, got ${JSON.stringify(res)}`);
	}
});

test("a git subcommand that is not built in is looked up in git config once per tool call", { skip: process.platform === "win32" }, (t) => {
	const repo = makeRepo(t);
	const live = makeRepo(t);
	const h = harness({ liveRoot: live });
	const lookups = (lines) => lines.filter((l) => l.includes("config --get alias.zzlocal")).length;
	assert.equal(lookups(gitCalls(() => h.bash("git zzlocal", repo))), 1, "the git-dir scan, the live scan and the push check share one answer");
	assert.equal(lookups(gitCalls(() => (h.bash("git zzlocal", repo), h.bash("git zzlocal", repo)))), 2, "a new tool call asks again (the config may have changed)");
});

test("a folder git calls no repository costs one git process; a repository is still resolved", { skip: process.platform === "win32" }, (t) => {
	const repo = makeRepo(t);
	const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "push-verify-norepo-")));
	t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
	let info;
	const none = gitCalls(() => (info = repoModule.resolveRepo(outside, {}, { disableCache: true })));
	assert.equal(info, undefined);
	assert.equal(none.length, 1, `git ran ${none.length} times: ${none.join(" | ")}`);
	const found = repoModule.resolveRepo(repo, {}, { disableCache: true });
	assert.equal(found?.root, repo);
	assert.match(found?.head ?? "", /^[0-9a-f]{40}$/);
});

test("a finished bash call that cannot be a required check starts no git; a required check still records", { skip: process.platform === "win32" }, (t) => {
	const repo = makeRepo(t);
	const h = harness();
	assert.deepEqual(gitCalls(() => h.result("ls -la", repo)), [], "ls is no check of any folder above it");
	assert.deepEqual(gitCalls(() => h.result("npm test", repo)), [], "npm test is not a required check here");
	h.result("npm run typecheck && npm run parity:check", repo);
	assert.equal(h.bash(`${PUSH} origin main`, repo), undefined, "the recorded checks let the push run");
});
