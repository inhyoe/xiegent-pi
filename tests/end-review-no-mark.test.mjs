import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { blockingPending, markPending, pendingFor, resolveRepo } from "../extensions/shared/end-review-state.ts";
import taskExtension from "../extensions/xiegent-task/index.ts";
import { tmpDir } from "./tmp.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, windowsHide: true, stdio: "pipe" });

function repo() {
	const cwd = tmpDir("xg-review-repo-");
	git(cwd, "init", "-q", "-b", "main");
	git(cwd, "commit", "--allow-empty", "-qm", "fixture");
	return cwd;
}

function reviewer(t, cwd, { hasUI = true } = {}) {
	const saved = process.env.XIEGENT_END_REVIEW;
	process.env.XIEGENT_END_REVIEW = "on";
	const handlers = {};
	const messages = [];
	const prompts = [];
	let tool;
	const ctx = {
		cwd, hasUI, mode: hasUI ? "tui" : "print", model: { provider: "p", id: "m" },
		ui: { notify() {}, setWidget() {} },
	};
	taskExtension({
		on: (name, callback) => { (handlers[name] ??= []).push(callback); },
		registerTool: (entry) => { if (entry.name === "task") tool = entry; },
		registerCommand() {},
		registerMessageRenderer() {},
		sendMessage: (message) => { messages.push(message); },
	}, {
		autoReview: false,
		codegraphOpts: { pathDirs: [], log() {} },
		spawnFn: (_command, args, opts) => {
			const prompt = fs.readFileSync(args[args.indexOf("--append-system-prompt") + 1], "utf8");
			prompts.push(prompt);
			const scope = /^Reviewed change snapshot: [0-9a-f]{64}$/m.exec(prompt)?.[0];
			const code = `
				process.stdin.once("data", () => {
					const text = ${JSON.stringify("PASS\nVerified the change" + (scope ? "\n" + scope : ""))};
					const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
					for (const type of ["turn_start", "message_end", "agent_end", "agent_settled"])
						console.log(JSON.stringify({ type, message }));
				});
			`;
			const env = Object.fromEntries(Object.entries(opts.env).filter(([name]) => !name.startsWith("ORCA_")));
			return spawn(process.execPath, ["-e", code], { ...opts, env });
		},
	});
	t.after(async () => {
		try {
			for (const callback of handlers.session_shutdown ?? []) await callback({ reason: "exit" }, ctx);
		} finally {
			process.env.XIEGENT_END_REVIEW = saved;
		}
	});
	const item = {
		description: "review changes", prompt: "Review all changes", subagent_type: "reviewer",
		final_review: true, single_reason: "one reviewer must see the whole change",
	};
	return {
		prompts, item,
		run: (params = item) => tool.execute("call", params, undefined, undefined, ctx),
		async completion(id) {
			const end = Date.now() + 10_000;
			while (Date.now() < end) {
				const message = messages.find((m) => m.customType === "xiegent-task:completion" && m.details.tasks.some((task) => task.id === id));
				if (message) return message.content;
				await delay(20);
			}
			assert.fail(`No completion for ${id}`);
		},
	};
}

test("final_review without a pending mark runs as an ordinary change reviewer and reports nothing to clear", async (t) => {
	const cwd = repo();
	const id = resolveRepo(cwd);
	assert.equal(pendingFor(id), undefined);
	const task = reviewer(t, cwd);
	const result = await task.run();
	assert.ok(result.content[0].text.includes(`end-review: nothing is pending for ${id.top}; this final_review runs as an ordinary change review and clears nothing.`), result.content[0].text);
	const notice = await task.completion(result.details.background[0]);
	assert.match(task.prompts[0], /<change_review>/);
	assert.doesNotMatch(task.prompts[0], /<(spec_review|plan_review|end_review_scope)>/);
	assert.ok(notice.split("\n").includes(`end-review: no implementer change was pending for ${id.top}; ran as an ordinary change review (nothing to clear).`), notice);
	assert.equal(pendingFor(id), undefined);
});

test("final_review outside a repository fails before starting a reviewer", async (t) => {
	const cwd = tmpDir("xg-review-outside-");
	const task = reviewer(t, cwd);
	await assert.rejects(task.run(), (error) => /not inside a git work tree/.test(error.message) && error.message.includes(cwd));
	assert.deepEqual(task.prompts, []);
});

test("final_review gives the snapshot failure reason and retains the pending mark", async (t) => {
	const cwd = repo();
	const linked = path.join(tmpDir("xg-review-linked-"), "worktree");
	git(cwd, "worktree", "add", "-qb", "linked", linked);
	const linkedRepo = resolveRepo(linked);
	markPending(linkedRepo, { at: 1, taskId: "implementer" });
	const mark = pendingFor(linkedRepo);
	fs.renameSync(linked, linked + "-moved");
	const task = reviewer(t, cwd);
	await assert.rejects(task.run(), /snapshot could not be read.*worktree root no longer resolves/i);
	assert.deepEqual(task.prompts, []);
	assert.equal(blockingPending(resolveRepo(cwd)), mark, "the linked worktree's mark is still open");
});

test("final_review still binds a real pending mark to an attested snapshot and clears it on PASS", async (t) => {
	const cwd = repo();
	const id = resolveRepo(cwd);
	markPending(id, { at: 1, taskId: "implementer" });
	const task = reviewer(t, cwd);
	const result = await task.run();
	const notice = await task.completion(result.details.background[0]);
	assert.match(task.prompts[0], /<end_review_scope>/);
	assert.doesNotMatch(result.content[0].text, /nothing is pending/, "a pending mark gets no such note");
	assert.match(notice, /Reviewed change snapshot: [0-9a-f]{64}/);
	assert.doesNotMatch(notice, /nothing to clear|still pending/);
	assert.equal(pendingFor(id), undefined);
});

test("without an end review in the session, final_review is an ordinary change review with a note", async (t) => {
	const cwd = repo();
	const runs = [];
	const noUi = reviewer(t, cwd, { hasUI: false });
	runs.push([noUi, noUi.item], [noUi, { tasks: [noUi.item, { ...noUi.item, description: "second part", final_review: undefined, review_mode: "spec" }] }]);
	for (const [task, params] of runs) {
		task.prompts.length = 0;
		const { content } = await task.run(params);
		assert.equal(content[0].text.split('"review changes": final_review dropped').length, 2, content[0].text);
		assert.match(task.prompts.find((p) => !p.includes("<spec_review>")), /<change_review>/);
		assert.ok(task.prompts.every((p) => !p.includes("<end_review_scope>")));
	}
	const off = reviewer(t, cwd);
	process.env.XIEGENT_END_REVIEW = "off";
	assert.match((await off.run()).content[0].text, /final_review dropped/);
	process.env.XIEGENT_END_REVIEW = "on";
});

test("final_review shape errors identify the violated field or batch condition", async (t) => {
	const task = reviewer(t, repo());
	await assert.rejects(task.run({ tasks: [task.item, { ...task.item, final_review: false }] }), /send final_review alone/);
	for (const [fields, message] of [
		[{ files: ["README.md"] }, /omit files/],
		[{ scope: "one file" }, /omit scope/],
		[{ worktree: true }, /omit worktree/],
		[{ resume: "old" }, /omit resume/],
		[{ category: "review" }, /does not accept category/],
		[{ subagent_type: "backend" }, /subagent_type.*reviewer/],
	]) await assert.rejects(task.run({ ...task.item, ...fields }), message);
	assert.deepEqual(task.prompts, []);
});
