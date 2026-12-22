// The files a child task may write besides its own part (2026-12-23): 18 of 20 refusals of the scope guard were probe files in /tmp, which
// the child's bash could write anyway. And a path is judged as pi's file tools read it: a reviewer could leave its repository with a file:// URL.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { registerChildGuards, toolPath } from "../extensions/xiegent-task/child-guards.ts";
import { tmpDir } from "./tmp.mjs";

const base = tmpDir("xg-temp-files-");
const repo = path.join(base, "repo");
const other = path.join(base, "other");
for (const dir of [path.join(repo, ".git"), path.join(repo, "tests"), other]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(repo, "a.ts"), "x\n");
fs.writeFileSync(path.join(repo, "b.ts"), "x\n");
/** Neither in the temp folder (where the test home is too) nor in a repository; nothing is written there. */
const elsewhere = path.join(path.parse(base).root, "xg-temp-files-none", "p.mjs");
const SCOPE = { PI_TASK_FILES: JSON.stringify([path.join(repo, "a.ts")]) };

function child(env, cwd = repo) {
	const handlers = {};
	registerChildGuards({ on: (ev, fn) => ((handlers[ev] ??= []).push(fn)) }, env);
	let n = 0;
	/** The block reason, or "" when the call may run. */
	return async (toolName, p) => {
		const toolCallId = `c${++n}`;
		const input = { path: p, ...(toolName === "write" ? { content: "x\n" } : { edits: [{ oldText: "x", newText: "y" }] }) };
		for (const h of handlers.tool_call ?? []) {
			const res = await h({ toolName, toolCallId, input }, { cwd });
			if (res?.block) return res.reason;
		}
		for (const h of handlers.tool_result ?? []) h({ toolCallId });
		return "";
	};
}

test("a child with assigned files whose bash is free writes temporary files outside every repository, and no other project file", async () => {
	const call = child({ ...SCOPE, PI_TASK_TEMP_FILES: "1" });
	const temp = path.join(other, "bench.mjs");
	assert.equal(await call("write", temp), "", "a new temporary file");
	assert.equal(await call("write", path.join(other, "new", "deep", "p.mjs")), "", "in a new folder");
	fs.writeFileSync(temp, "x\n");
	assert.equal(await call("write", temp), "", "and again over it");
	assert.equal(await call("edit", temp), "");
	for (const p of ["b.ts", path.join(repo, "tests", "p.test.mjs"), elsewhere]) assert.match(await call("write", p), /outside the files assigned to you/, p);
	// A repository or worktree kept in the temp folder is project code, also when the child runs in another one.
	const second = path.join(base, "second");
	fs.mkdirSync(path.join(second, "src"), { recursive: true });
	fs.writeFileSync(path.join(second, ".git"), "gitdir: x\n");
	assert.match(await call("write", path.join(second, "src", "new.ts")), /outside the files assigned to you/);
	// So is the folder the child runs in, repository or not.
	assert.match(await child({ ...SCOPE, PI_TASK_TEMP_FILES: "1" }, other)("write", path.join(other, "p.mjs")), /outside the files assigned to you/);
	// Without the flag nothing changes: a planner has edit and write but no bash, and would reach another run's folder only through this.
	assert.match(await child(SCOPE)("write", temp), /outside the files assigned to you/);
});

test("a link in the temp folder does not carry a write into a repository", async (t) => {
	const toRepo = path.join(other, "link-repo");
	const dangling = path.join(other, "link-dangling");
	try {
		fs.symlinkSync(repo, toRepo, "dir");
		fs.symlinkSync(path.join(base, "missing"), dangling, "dir");
	} catch (e) {
		if (e?.code === "EPERM" || e?.code === "EACCES") return t.skip("creating symlinks needs a privilege here");
		throw e;
	}
	const call = child({ ...SCOPE, PI_TASK_TEMP_FILES: "1" });
	for (const p of [path.join(toRepo, "c.ts"), path.join(dangling, "c.ts")]) assert.match(await call("write", p), /outside the files assigned to you/, p);
});

test("a file:// URL is judged as the file pi writes, not as a name in the working folder", async () => {
	const url = (...parts) => pathToFileURL(path.join(...parts)).href;
	const reviewer = child({ PI_TASK_EDIT_LIMIT: "small" });
	assert.match(await reviewer("write", url(other, "p.mjs")), /outside the repository you review/);
	assert.match(await reviewer("write", `${pathToFileURL(repo).href}/../other/p.mjs`), /outside the repository you review/);
	assert.match(await reviewer("write", url(repo, ".git", "config")), /which a reviewer may not change/);
	assert.equal(await reviewer("edit", url(repo, "a.ts")), "");
	const scoped = child(SCOPE);
	assert.equal(await scoped("edit", url(repo, "a.ts")), "");
	assert.match(await scoped("edit", url(repo, "b.ts")), /outside the files assigned to you/);
	assert.equal(toolPath(repo, "file:///a%ZZ"), path.resolve(repo, "file:///a%ZZ"), "a URL pi refuses does not make the guard throw");
});
