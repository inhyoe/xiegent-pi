import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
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

function task(t, cwd, deps = {}, trusted = false, { hasUI = false, onSpawn, followUp = false } = {}) {
	let done = Promise.withResolvers();
	let send;
	const handlers = {};
	let tool;
	const started = [];
	const ctx = { cwd, isProjectTrusted: typeof trusted === "function" ? trusted : () => trusted, hasUI, mode: hasUI ? "tui" : "print", model: { provider: "p", id: "m" } };
	taskExtension({
		on: (name, callback) => { (handlers[name] ??= []).push(callback); },
		registerTool: (entry) => {
			if (entry.name === "task") tool = entry;
			if (entry.name === "task_send") send = entry;
		},
		registerCommand() {},
		registerMessageRenderer() {},
		sendMessage(msg) { if (msg.customType === "xiegent-task:completion") done.resolve(msg.content); },
	}, {
		codegraphOpts: { pathDirs: [], log() {} },
		sessionRoot: tmpDir("xg-check-sessions-"),
		spawnFn: (_command, args, opts) => {
			onSpawn?.();
			if (args.includes("--session-id")) {
				const dir = args[args.indexOf("--session-dir") + 1];
				fs.mkdirSync(dir, { recursive: true });
				fs.writeFileSync(path.join(dir, args[args.indexOf("--session-id") + 1] + ".jsonl"), "{}\n");
			}
			started.push(opts.cwd);
			const code = `
				process.stdin.${followUp ? "on" : "once"}("data", () => {
					for (const type of ["turn_start", "message_end", "agent_end", "agent_settled"]) {
						const message = { role: "assistant", content: [{ type: "text", text: "Done: ok\\nVerified: fixture\\nOpen: none" }], stopReason: "stop" };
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
	return {
		started, get completion() { return done.promise; },
		run: (params) => tool.execute("call", params, undefined, undefined, ctx),
		send: (task_id) => {
			done = Promise.withResolvers();
			return send.execute("send", { task_id, message: "Check again" }, undefined, undefined, ctx);
		},
	};
}

const item = (cwd, description = "check fixture") => ({
	cwd, description, prompt: "Implement the fixture", subagent_type: "backend",
	single_reason: "one feature with its test", checks: ["node --test ./proof.test.mjs"],
});

const trust = new ProjectTrustStore(process.env.PI_CODING_AGENT_DIR);

function profile(cwd, checks) {
	trust.set(cwd, true);
	fs.mkdirSync(path.join(cwd, ".xiegent"), { recursive: true });
	fs.writeFileSync(path.join(cwd, ".xiegent", "verify.json"), JSON.stringify({
		prePush: ["npm test"], taskChecks: [
			{ paths: ["src/", "special.ts"], checks },
			{ paths: ["src/nested/"], checks },
		],
	}));
}

test("trusted project defaults run scoped checks once, separately from implementation success", async (t) => {
	const cwd = repo();
	const session = task(t, cwd, {}, true);
	profile(cwd, item(cwd).checks);
	const params = { ...item(cwd), checks: undefined, files: [path.join(cwd, "src", "nested", "a.ts")] };
	const pass = await session.run(params);
	assert.match(pass.content[0].text, /checks: PASS \(1\/1\)/);
	fs.writeFileSync(path.join(cwd, "proof.test.mjs"), 'throw new Error("fixture");');
	const fail = await session.run({ ...params, files: ["special.ts"] });
	assert.equal(fail.details.children[0].status, "completed");
	assert.match(fail.content[0].text, /checks: FAIL/);
});

test("resume selects defaults after extending either the given or recorded files", async (t) => {
	const cwd = repo();
	const session = task(t, cwd, {}, true);
	const first = await session.run({ ...item(cwd), files: ["src/a.ts"], checks: [] });
	const resume = first.details.children[0].resumeKey;
	assert.ok(resume);
	profile(cwd, item(cwd).checks);
	fs.copyFileSync(path.join(cwd, "proof.test.mjs"), path.join(cwd, "second.test.mjs"));
	fs.writeFileSync(path.join(cwd, ".xiegent", "verify.json"), JSON.stringify({ taskChecks: [
		{ paths: ["src/a.ts"], checks: item(cwd).checks },
		{ paths: ["src/b.ts"], checks: ["node --test ./second.test.mjs"] },
	] }));
	const params = { ...item(cwd), resume, checks: undefined, prompt: "[Scope] Edit src/b.ts" };
	for (const files of [["src/a.ts"], undefined]) {
		const result = await session.run({ ...params, files });
		assert.match(result.content[0].text, /added to the files .*src\/b\.ts/);
		assert.match(result.content[0].text, /checks: PASS \(2\/2\)/);
	}
	assert.match((await session.run({ ...params, checks: item(cwd).checks })).content[0].text, /checks: PASS \(1\/1\)/);
	assert.match((await session.run({ ...params, checks: [] })).content[0].text, /checks: none/);
});

test("revoking trust during the child cancels only inferred checks, including in the background", async (t) => {
	for (const hasUI of [false, true]) {
		const cwd = repo();
		profile(cwd, item(cwd).checks);
		const marker = path.join(cwd, "ran");
		fs.writeFileSync(path.join(cwd, "proof.test.mjs"), 'import fs from "node:fs"; fs.writeFileSync("ran", "yes");');
		const session = task(t, cwd, { autoReview: false }, true, { hasUI, onSpawn: () => trust.set(cwd, false) });
		const params = { ...item(cwd), checks: undefined, files: ["special.ts"] };
		const result = await session.run(params);
		const report = hasUI ? await session.completion : result.content[0].text;
		assert.equal(fs.existsSync(marker), false, report);
		assert.match(report, /checks: FAIL/);
		assert.match(report, /trust/i);
		if (!hasUI) {
			assert.match((await session.run({ ...params, checks: item(cwd).checks })).content[0].text, /checks: PASS/);
			assert.ok(fs.existsSync(marker));
		}
	}
});

test("task_send cannot reuse saved approval after trust was revoked", { timeout: 30_000 }, async (t) => {
	const cwd = repo();
	profile(cwd, item(cwd).checks);
	fs.writeFileSync(path.join(cwd, "proof.test.mjs"), 'import fs from "node:fs"; fs.appendFileSync("runs", "1");');
	const session = task(t, cwd, { autoReview: false }, true, { hasUI: true, followUp: true });
	const initial = await session.run({ ...item(cwd), checks: undefined, files: ["special.ts"] });
	assert.match(await session.completion, /checks: PASS/);
	trust.set(cwd, false);
	const next = await session.send(initial.details.children[0].id);
	assert.match(next.content[0].text, /Follow-up started/);
	const report = await session.completion;
	assert.match(report, /checks: FAIL/);
	assert.match(report, /trust/i);
	assert.equal(fs.readFileSync(path.join(cwd, "runs"), "utf8"), "1");
});

test("each inferred check rechecks session trust, even after a passing command", async (t) => {
	const cwd = repo();
	const trusted = () => !fs.existsSync(path.join(cwd, "revoked"));
	const session = task(t, cwd, {}, trusted);
	profile(cwd, [...item(cwd).checks, "node --test ./second.test.mjs"]);
	fs.writeFileSync(path.join(cwd, "proof.test.mjs"), 'import fs from "node:fs"; fs.writeFileSync("revoked", "yes");');
	fs.writeFileSync(path.join(cwd, "second.test.mjs"), 'import fs from "node:fs"; fs.writeFileSync("second", "yes");');
	const result = await session.run({ ...item(cwd), checks: undefined, files: ["special.ts"] });
	assert.equal(trusted(), false);
	assert.equal(fs.existsSync(path.join(cwd, "second")), false);
	assert.match(result.content[0].text, /checks: FAIL/);
	assert.match(result.content[0].text, /trust/i);
});

test("implicit Pi trust alone cannot authorize a new project's automatic checks", async (t) => {
	const cwd = repo();
	const session = task(t, cwd, {}, true);
	profile(cwd, item(cwd).checks);
	const params = { ...item(cwd), files: ["src/code.ts"], checks: undefined };
	for (const decision of [null, true, false]) {
		trust.set(cwd, decision);
		const { content } = await session.run(params);
		if (decision === true) assert.match(content[0].text, /checks: PASS \(1\/1\)/);
		else {
			assert.match(content[0].text, /checks: none/);
			assert.match(content[0].text, /taskChecks.*trust/);
		}
	}
	assert.match((await session.run({ ...params, checks: item(cwd).checks })).content[0].text, /checks: PASS/);
});

test("no inferred execution for untrusted, foreign or unmatched paths; explicit checks win", async (t) => {
	const cwd = repo();
	const foreign = repo();
	for (const root of [cwd, foreign]) profile(root, ["node --test ./missing.test.mjs"]);
	const session = task(t, cwd, {}, true);
	const params = { ...item(cwd), files: ["src/code.ts"], checks: undefined };
	for (const [s, overrides] of [[task(t, cwd), {}], [session, { cwd: foreign }], [session, { checks: [] }],
		[session, { files: ["src2/file", "special.ts.bak", "src/../elsewhere"] }]]) {
		const result = await s.run({ ...params, ...overrides });
		assert.match(result.content[0].text, /checks: none/);
	}
	assert.match((await session.run({ ...params, checks: item(cwd).checks })).content[0].text, /checks: PASS/);
});

test("an assigned directory includes the checks for its descendants, not its siblings", async (t) => {
	const cwd = repo();
	const session = task(t, cwd, {}, true);
	trust.set(cwd, true);
	fs.mkdirSync(path.join(cwd, ".xiegent"));
	fs.writeFileSync(path.join(cwd, ".xiegent", "verify.json"), JSON.stringify({ taskChecks: [
		{ paths: ["src/feature/index.ts"], checks: item(cwd).checks },
		{ paths: ["src/features/"], checks: ["node --test ./missing.test.mjs"] },
	] }));
	const params = { ...item(cwd), checks: undefined };
	for (const dir of ["src/feature/", path.join(cwd, "src", "feature") + path.sep]) {
		const result = await session.run({ ...params, files: [dir] });
		assert.match(result.content[0].text, /checks: PASS \(1\/1\)/);
	}
	const file = await session.run({ ...params, files: ["src/feature"] });
	assert.match(file.content[0].text, /checks: none/);
});

test("invalid project checks never leave a partial green result", async (t) => {
	const cwd = repo();
	profile(cwd, [...item(cwd).checks, "echo unsafe"]);
	const result = await task(t, cwd, {}, true).run({ ...item(cwd), files: ["src/"], checks: undefined });
	assert.match(result.content[0].text, /invalid taskChecks/);
	assert.match(result.content[0].text, /checks: none/);
});

test("checks run from an item in a second Git repository", async (t) => {
	const session = task(t, repo());
	const cwd = repo();
	const result = await session.run(item(cwd + path.sep));
	assert.equal(result.details.children[0].status, "completed");
	assert.deepEqual(session.started.map((dir) => path.resolve(dir)), [cwd]);
	assert.match(result.content[0].text, /checks: PASS/);
});

test("an item outside a repository loses its checks with a note naming its cwd; the other item keeps them", async (t) => {
	const session = task(t, repo());
	const inside = repo();
	const outside = tmpDir("xg-check-cwd-outside-");
	const result = await session.run({ tasks: [{ ...item(inside, "cross repository"), files: ["a"], scope: "a" }, { ...item(outside, "not a repository"), files: ["b"], scope: "b" }] });
	assert.deepEqual(result.details.children.map((c) => c.status), ["completed", "completed"]);
	assert.ok(result.content[0].text.includes(`note: "not a repository": checks dropped: ${outside} is not inside a git work tree`), result.content[0].text);
	assert.deepEqual(session.started.map((dir) => path.resolve(dir)).sort(), [inside, outside].map((dir) => path.resolve(dir)).sort());
	assert.equal(result.content[0].text.match(/^checks: PASS/gm)?.length, 1, result.content[0].text);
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

test("a new cross-repository worktree starts without checks if git worktree list fails there", async (t) => {
	const cwd = fs.realpathSync.native(repo());
	const session = task(t, repo(), {
		loadCheckRoots: (dir) => loadCheckRoots(dir, {
			gitFn: async (gitCwd, args) => gitCwd !== cwd && args[0] === "worktree"
				? { code: 1, stdout: "", stderr: "list failed" }
				: { code: 0, stdout: git(gitCwd, ...args).toString(), stderr: "" },
		}),
	});
	const worktreeParent = path.join(path.dirname(cwd), ".xiegent-worktrees", path.basename(cwd));
	const result = await session.run({ ...item(cwd, "new worktree"), worktree: true });
	assert.equal(result.details.children[0].status, "completed");
	assert.ok(result.content[0].text.includes(`note: "new worktree": checks dropped: git worktree list failed in ${worktreeParent}${path.sep}`), result.content[0].text);
	assert.equal(session.started.length, 1);
	assert.doesNotMatch(result.content[0].text, /^checks: (?:PASS|FAIL)/m);
});
