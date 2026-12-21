import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadCheckRoots } from "../extensions/xiegent-task/checks.ts";
import taskExtension from "../extensions/xiegent-task/index.ts";
import { tmpDir } from "./tmp.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, windowsHide: true, stdio: "pipe" });

function repo() {
	const cwd = path.join(tmpDir("xg-check-cwd-repo-"), "repo");
	fs.mkdirSync(cwd);
	git(cwd, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(cwd, "proof.test.mjs"), 'import { test } from "node:test"; test("fixture", () => {});\n');
	git(cwd, "add", "proof.test.mjs");
	git(cwd, "commit", "-qm", "fixture");
	return cwd;
}

function task(t, cwd, deps = {}) {
	const handlers = {};
	let tool;
	const started = [];
	const ctx = { cwd, hasUI: false, mode: "print", model: { provider: "p", id: "m" } };
	taskExtension({
		on: (name, callback) => { (handlers[name] ??= []).push(callback); },
		registerTool: (entry) => { if (entry.name === "task") tool = entry; },
		registerCommand() {},
		registerMessageRenderer() {},
		sendMessage() {},
	}, {
		codegraphOpts: { pathDirs: [], log() {} },
		spawnFn: (_command, _args, opts) => {
			started.push(opts.cwd);
			const code = `
				process.stdin.once("data", () => {
					for (const type of ["turn_start", "message_end", "agent_end", "agent_settled"]) {
						const message = { role: "assistant", content: [{ type: "text", text: "Done: ok" }], stopReason: "stop" };
						console.log(JSON.stringify({ type, message }));
					}
				});
			`;
			const env = Object.fromEntries(Object.entries(opts.env).filter(([name]) => !name.startsWith("ORCA_")));
			return spawn(process.execPath, ["-e", code], { ...opts, env });
		},
		...deps,
	});
	t.after(async () => {
		for (const callback of handlers.session_shutdown ?? []) await callback({ reason: "exit" }, ctx);
	});
	return { started, run: (params) => tool.execute("call", params, undefined, undefined, ctx) };
}

const item = (cwd, description = "check fixture") => ({
	cwd, description, prompt: "Implement the fixture", subagent_type: "backend",
	single_reason: "one feature with its test", checks: ["node --test ./proof.test.mjs"],
});

test("checks run from an item in a second Git repository", async (t) => {
	const session = task(t, repo());
	const cwd = repo();
	const result = await session.run(item(cwd + path.sep));
	assert.equal(result.details.children[0].status, "completed");
	assert.deepEqual(session.started.map((dir) => path.resolve(dir)), [cwd]);
	assert.match(result.content[0].text, /checks: PASS/);
});

test("checks reject the whole batch and identify the non-repository item and cwd", async (t) => {
	const session = task(t, repo());
	const outside = tmpDir("xg-check-cwd-outside-");
	await assert.rejects(
		session.run({ tasks: [item(repo(), "cross repository"), item(outside, "not a repository")] }),
		(error) => error.message.includes(`"not a repository" runs in ${outside}, which is not inside a git work tree; set cwd inside a repository or drop checks.`),
	);
	assert.deepEqual(session.started, []);
});

test("checks accept a submodule and a linked worktree reached through a directory link", async (t) => {
	const leadCwd = repo();
	const other = repo();
	git(leadCwd, "-c", "protocol.file.allow=always", "submodule", "add", "-q", other, "module");
	const dir = tmpDir("xg-check-cwd-linked-");
	const linked = path.join(dir, "linked");
	git(other, "worktree", "add", "-qb", "linked", linked);
	const alias = path.join(dir, "alias");
	fs.symlinkSync(linked, alias, process.platform === "win32" ? "junction" : "dir");
	const session = task(t, leadCwd);
	for (const cwd of [path.join(leadCwd, "module"), alias]) {
		const result = await session.run(item(cwd));
		assert.match(result.content[0].text, /checks: PASS/);
	}
});

test("a new cross-repository worktree is rejected before spawning if git worktree list fails there", async (t) => {
	const cwd = fs.realpathSync.native(repo());
	const session = task(t, repo(), {
		loadCheckRoots: (dir) => loadCheckRoots(dir, {
			gitFn: async (gitCwd, args) => gitCwd !== cwd && args[0] === "worktree"
				? { code: 1, stdout: "", stderr: "list failed" }
				: { code: 0, stdout: git(gitCwd, ...args).toString(), stderr: "" },
		}),
	});
	const worktreeParent = path.join(path.dirname(cwd), ".xiegent-worktrees", path.basename(cwd));
	await assert.rejects(session.run({ ...item(cwd, "new worktree"), worktree: true }), (error) =>
		error.message.includes(`"new worktree" runs in ${worktreeParent}${path.sep}`) &&
		error.message.includes("git worktree list failed"));
	assert.deepEqual(session.started, []);
});
