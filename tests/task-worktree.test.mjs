// Opt-in worktree isolation for one task (`worktree: true`): extensions/xiegent-task/worktree.ts with the
// task tool driven through the real extension factory (stub pi packages, fake child) in a real temp repo.
// Covers creation + path remap, the worktree being KEPT and reported at completion, a non-git cwd failing
// closed, and an already existing branch.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SLOW } from "./slow.mjs";
import { pathToFileURL } from "node:url";
import { defaultExecRunner, getGitLifecycleState, pruneSessionLease } from "../extensions/shared/git-lifecycle.ts";
import { gitLifecycleExtension } from "../extensions/xiegent-ux/git-lifecycle/index.ts";
import { createWorktree, git, inspectWorktree, remapPath, worktreeNote } from "../extensions/xiegent-task/worktree.ts";
import { tmpHome } from "./tmp.mjs";
import { ageWorktrees } from "./worktree-idle.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // thinking routing is not under test here
process.env.XIEGENT_BRIEF_GUARD ??= "off"; // brief guard is not under test here (mirrors tests/hermetic-env.mjs when run without --import)
// The session store resolves ~ through os.homedir(), and the ~/ prompt-rewrite cases below need their
// repo to have a ~/ form, so the temp root sits under the temp home.
const home = tmpHome("xg-worktree-home-");
const tmp = path.join(home, "tmp"); // a subdirectory, not a second temp dir: the home cleanup removes it
fs.mkdirSync(tmp, { recursive: true });
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");
const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir);
fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ retries: 0 }));
// The fake child records where it ran (cwd, files it may edit) and writes one file, so the worktree is
// dirty when it ends. XG_PERSIST keeps it alive after its first run (like the real RPC child, which stays
// open until task_close) so a task_send follow-up can prove the worktree is still readable; a prompt
// carrying "edit: <path>" is written to verbatim (with a leading ~ expanded, as a shell would), which is
// how the prompt rewrite is observed from the outside.
const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	[
		'import fs from "node:fs";',
		'import os from "node:os";',
		'import path from "node:path";',
		'import { execFileSync } from "node:child_process";',
		'fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ cwd: process.cwd(), files: process.env.PI_TASK_FILES ?? null }) + "\\n");',
		"function emit(text) {",
		'\tconst message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'\tfs.writeSync(1, JSON.stringify({ type: "message_end", message }) + "\\n");',
		'\tfs.writeSync(1, JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"}",
		'const expand = (p) => { const q = (p.startsWith("@") ? p.slice(1) : p).replace(/^[`"\x27]+|[`"\x27]+$/g, ""); return q === "~" ? os.homedir() : /^~[\\\\/]/.test(q) ? path.join(os.homedir(), q.slice(2)) : q; };',
		"function breakIndex() {",
		"\t// A corrupted index makes the next `git status` exit non-zero, for the `changes unknown` report.",
		'\ttry { const rel = execFileSync("git", ["rev-parse", "--git-path", "index"], { cwd: process.cwd(), encoding: "utf8" }).trim(); fs.writeFileSync(path.resolve(process.cwd(), rel), "not a git index\\n"); } catch (e) { emit("Verified: index break failed " + e.code); }',
		"}",
		"function answer(message) {",
		'\tif (/BREAKINDEX/.test(String(message))) breakIndex();',
		'\tconst edit = /edit: (\\S+)/.exec(message);',
		"\tif (edit) {",
		"\t\tconst target = expand(edit[1]);",
		'\t\ttry { fs.writeFileSync(target, "edited by the child\\n"); emit("Done: edited " + target + "\\nVerified: the child wrote the file"); } catch (e) { emit("Verified: edit failed: " + e.code + "\\nDone: no edit"); }',
		"\t\treturn;",
		"\t}",
		'\tfs.writeFileSync("child-edit.txt", "made by the child\\n");',
		'\temit("Done: worktree check\\nVerified: fake child ran");',
		"}",
		"if (!process.env.XG_PERSIST) {",
		'\tanswer(process.env.XG_WRITE_CHILD_EDIT ? "" : "no edit");',
		"\tprocess.exit(0);",
		"}",
		"let prompts = 0;",
		'let buf = "";',
		'process.stdin.setEncoding("utf8");',
		'process.stdin.on("data", (d) => {',
		"\tbuf += d;",
		"\tlet i = -1;",
		'\twhile ((i = buf.indexOf("\\n")) !== -1) {',
		"\t\tconst line = buf.slice(0, i);",
		"\t\tbuf = buf.slice(i + 1);",
		"\t\tlet cmd = null;",
		"\t\ttry { cmd = JSON.parse(line); } catch { continue; }",
		'\t\tif (cmd.type !== "prompt") continue;',
		"\t\tprompts += 1;",
		"\t\tif (prompts === 1) { answer(String(cmd.message || \"no edit\")); continue; }",
		"\t\t// follow-up: read the file the first run left in the child's own cwd",
		'\t\ttry { emit("followup sees: " + fs.readFileSync("child-edit.txt", "utf8").trim()); }',
		'\t\tcatch (e) { emit("followup error: " + e.code); }',
		"\t}",
		"});",
		'process.stdin.on("end", () => process.exit(0));',
	].join("\n"),
);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]
delete globalThis[Symbol.for("xiegent.task.handoff")];
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

/** A git repository with one commit and a subdirectory to work in. */
function repo(name, { dirty = false } = {}) {
	const root = path.join(tmp, name);
	fs.mkdirSync(path.join(root, "sub"), { recursive: true });
	fs.writeFileSync(path.join(root, "readme.txt"), "base\n");
	fs.writeFileSync(path.join(root, "sub", "a.ts"), "export const a = 1;\n");
	const g = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	g("config", "commit.gpgsign", "false");
	g("add", "-A");
	g("commit", "-q", "-m", "base");
	if (dirty) fs.writeFileSync(path.join(root, "uncommitted.txt"), "not carried over\n");
	return { root, sub: path.join(root, "sub"), g };
}

const worktreePath = (root, id) => path.join(path.dirname(root), ".xiegent-worktrees", path.basename(root), id);
const branches = (root) => execFileSync("git", ["branch", "--format=%(refname:short)"], { cwd: root, stdio: "pipe" }).toString().split("\n").filter(Boolean);
const worktreeList = (root) => execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: root, stdio: "pipe" }).toString().split("\\").join("/");

/** One extension instance with a headless ctx; `run` drives the real task tool. */
async function instance(ctxCwd) {
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	const sent = [];
	factory({
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async (m) => sent.push(m),
	});
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: { notify() {}, setWidget() {} },
		cwd: ctxCwd,
		modelRegistry: undefined,
	};
	const fire = (e, event) => Promise.all((handlers[e] ?? []).map((fn) => fn(event, ctx)));
	await fire("session_start", { reason: "startup" });
	return {
		tools,
		sent,
		run: (params) =>
			tools.task.execute("call", { single_reason: "one small change in one repo; nothing to split", ...params }, undefined, undefined, ctx),
		stop: () => fire("session_shutdown", { reason: "quit" }),
	};
}

/** Waits for the next spawn record (the child is spawned in the background after the call returns). */
async function nextSpawn(count, ms = 15000) {
	for (const end = Date.now() + ms; spawns().length <= count; ) {
		if (Date.now() > end) throw new Error(`timed out waiting for a child spawn (have ${spawns().length})`);
		await new Promise((r) => setTimeout(r, 20));
	}
	return spawns()[count];
}

/** Waits for the completion notification (the batched sendMessage) and returns its content. */
async function completion(inst, ms = 15000) {
	for (const end = Date.now() + ms; inst.sent.length === 0; ) {
		if (Date.now() > end) throw new Error("timed out waiting for the completion notification");
		await new Promise((r) => setTimeout(r, 20));
	}
	return inst.sent[0].content;
}

test("task with worktree: true creates a worktree and runs the child inside it with remapped paths", SLOW, async () => {
	const { root, sub } = repo("plain");
	const inst = await instance(sub);
	const res = await inst.run({
		description: "worktree run",
		prompt: "change the header in sub/a.ts",
		subagent_type: "backend",
		files: [path.join(root, "sub", "a.ts")],
		worktree: true,
	});
	const id = res.details.background?.[0];
	assert.ok(id, `the call must start a background task: ${JSON.stringify(res.content)}`);
	const start = res.content[0].text;
	assert.match(start, new RegExp(`worktree: .*${id}`), start);
	assert.ok(!start.includes("uncommitted changes"), `a clean repo must not warn about uncommitted changes:\n${start}`);

	const wt = worktreePath(root, id);
	assert.ok(fs.existsSync(wt), `the worktree ${wt} should exist`);
	assert.ok(branches(root).includes(`xiegent/task-${id}`), branches(root).join(", "));
	assert.ok(worktreeList(root).includes(wt.split("\\").join("/")), worktreeList(root));

	// The child ran inside the worktree, in the matching subdirectory, with its files remapped there.
	const spawned = await nextSpawn(0);
	assert.equal(spawned.cwd, path.join(wt, "sub"), `the child must run in the worktree's subdirectory, got ${spawned.cwd}`);
	assert.deepEqual(JSON.parse(spawned.files), [path.join(wt, "sub", "a.ts")], "files are remapped into the worktree");

	// A worktree at completion is reported with its counts and the removal command, and stays.
	const note = await completion(inst);
	assert.match(note, /worktree: .* branch: xiegent\/task-t\d+ \(1 files changed, 0 commits\)/, note);
	assert.ok(note.includes(`git worktree remove "${wt}" && git branch -D xiegent/task-${id}`), note);
	assert.ok(fs.existsSync(wt), `${wt} must be kept: the child stays open and a follow-up may need it`);
	assert.ok(branches(root).includes(`xiegent/task-${id}`), `branch should be kept: ${branches(root)}`);
	await inst.stop();
});

test("a worktree the child left changes in is kept, and the notification names path, branch and counts", async () => {
	const { root, sub } = repo("dirtyrun", { dirty: true });
	const inst = await instance(sub);
	const res = await inst.run({ description: "worktree edit", prompt: "add a file", subagent_type: "backend", worktree: true });
	const id = res.details.background?.[0];
	const start = res.content[0].text;
	assert.match(start, /note: the parent working tree has uncommitted changes; they are NOT carried into the worktree/, start);
	const wt = worktreePath(root, id);
	assert.ok(!fs.existsSync(path.join(wt, "uncommitted.txt")), "parent changes are not carried into the worktree");
	const note = await completion(inst);
	assert.ok(note.includes(`worktree: ${wt} branch: xiegent/task-${id} (1 files changed, 0 commits)`), note);
	assert.ok(fs.existsSync(path.join(wt, "sub", "child-edit.txt")), "the kept worktree holds the child's change");
	assert.ok(branches(root).includes(`xiegent/task-${id}`), "the branch is kept with the worktree");
	assert.ok(!fs.existsSync(path.join(root, "sub", "child-edit.txt")), "the shared working tree stays untouched");
	await inst.stop();
});

test("worktree start stays at its recorded base when the parent changes during the lease", async () => {
	const { root, g } = repo("head-moved-during-lease");
	const base = g("rev-parse", "HEAD");
	let moved = false;
	const made = await createWorktree({
		cwd: root, taskId: "t-base-moved",
		exec: (...args) => {
			// The first lease lookup happens after createWorktree resolved the base.
			if (!moved) {
				moved = true;
				fs.writeFileSync(path.join(root, "other-worker.txt"), "independent change\n");
				g("add", "--", "other-worker.txt");
				g("commit", "-qm", "advance the parent's HEAD");
			}
			return defaultExecRunner(...args);
		},
	});
	assert.equal(made.ok, true, made.ok ? "" : made.error);
	assert.ok(moved, "the fixture really moved HEAD during the lease");
	assert.notEqual(g("rev-parse", "HEAD"), base);
	assert.equal(made.info.base, base);
	assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: made.info.path, encoding: "utf8" }).trim(), base);
	assert.deepEqual(await inspectWorktree(made.info), { ok: true, changed: 0, commits: 0 });
});

test("committed work is counted as changed and kept", async () => {
	const { root } = repo("committed");
	const made = await createWorktree({ cwd: root, taskId: "t77" });
	assert.equal(made.ok, true, made.ok ? "" : made.error);
	const { info } = made;
	fs.writeFileSync(path.join(info.path, "work.txt"), "x\n");
	execFileSync("git", ["add", "-A"], { cwd: info.path, stdio: "pipe" });
	execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "child work"], { cwd: info.path, stdio: "pipe" });
	const report = await inspectWorktree(info);
	assert.deepEqual(report, { ok: true, changed: 1, commits: 1 });
	assert.match(worktreeNote(info, report), /branch: xiegent\/task-t77 \(1 files changed, 1 commits\)/);
	assert.ok(fs.existsSync(info.path), "committed work keeps the worktree");
});

test("a worktree task whose cwd is not a git repository fails closed and starts nothing", async () => {
	const outside = path.join(tmp, "not-a-repo");
	fs.mkdirSync(outside, { recursive: true });
	const inst = await instance(outside);
	const before = spawns().length;
	await assert.rejects(inst.run({ description: "nowhere", prompt: "try", subagent_type: "backend", worktree: true }), (e) => {
		assert.match(e.message, /worktree: .*not inside a git repository/);
		assert.match(e.message, /NOT started/);
		return true;
	});
	assert.equal(spawns().length, before, "no child may be spawned in the shared tree");
	await inst.stop();
});

test("an existing branch keeps its SHA and the task starts on a fresh suffixed branch", async () => {
	const { root, g } = repo("existing");
	const stale = g("rev-parse", "HEAD");
	g("branch", "xiegent/task-t5", stale);
	g("branch", "xiegent/task-t1", stale);
	g("commit", "--allow-empty", "-qm", "advance the source");
	const base = g("rev-parse", "HEAD");
	const res = await createWorktree({ cwd: root, taskId: "t5", randomSuffix: () => "ac01e5f7" });
	assert.equal(res.ok, true, res.ok ? "" : res.error);
	assert.equal(g("rev-parse", "xiegent/task-t5"), stale);
	assert.equal(res.info.branch, "xiegent/task-t5-ac01e5f7");
	assert.equal(res.info.path, worktreePath(root, "t5-ac01e5f7"));
	assert.equal(g("rev-parse", res.info.branch), base);
	assert.ok(!fs.existsSync(worktreePath(root, "t5")), "the original name was not used");

	// The real tool reserves t1 first and uses the production randomness.
	const inst = await instance(root);
	try {
		const before = spawns().length;
		const started = await inst.run({ description: "collision", prompt: "try", subagent_type: "backend", worktree: true });
		assert.equal(started.details.background[0], "t1");
		const spawned = await nextSpawn(before);
		const name = path.basename(spawned.cwd);
		assert.match(name, /^t1-[0-9a-f]{8}$/);
		assert.equal(spawned.cwd, worktreePath(root, name));
		assert.ok((await completion(inst)).includes(`worktree: ${spawned.cwd} branch: xiegent/task-${name}`));
		assert.equal(g("rev-parse", `xiegent/task-${name}`), base);
		assert.equal(g("rev-parse", "xiegent/task-t1"), stale);
		assert.ok(!fs.existsSync(worktreePath(root, "t1")));
	} finally {
		await inst.stop();
	}
});

test("an occupied folder is left alone and a suffixed worktree keeps the requested subdirectory", async () => {
	const { root, sub } = repo("existing folder");
	const oldPath = worktreePath(root, "t5");
	fs.mkdirSync(oldPath, { recursive: true });
	const marker = path.join(oldPath, "keep.txt");
	fs.writeFileSync(marker, "keep me\n");
	const res = await createWorktree({ cwd: sub, taskId: "t5", randomSuffix: () => "ac01e5f7" });
	assert.equal(res.ok, true, res.ok ? "" : res.error);
	assert.equal(res.info.branch, "xiegent/task-t5-ac01e5f7");
	assert.equal(res.info.path, worktreePath(root, "t5-ac01e5f7"));
	assert.equal(res.info.cwd, path.join(res.info.path, "sub"));
	assert.equal(fs.readFileSync(marker, "utf8"), "keep me\n");
	assert.deepEqual(fs.readdirSync(oldPath), ["keep.txt"]);
	assert.ok(!branches(root).includes("xiegent/task-t5"));
});

test("a cwd reached through a symlink (macOS /tmp, /var) gets its worktree and keeps the requested subdirectory", async () => {
	const { root } = repo("symlinked cwd");
	const link = path.join(tmp, "symlinked-cwd-link");
	fs.symlinkSync(root, link, "junction");
	const res = await createWorktree({ cwd: path.join(link, "sub"), taskId: "t9" });
	assert.equal(res.ok, true, res.ok ? "" : res.error);
	assert.equal(res.info.path, worktreePath(root, "t9"));
	assert.equal(res.info.cwd, path.join(res.info.path, "sub"));
	assert.deepEqual(fs.readdirSync(path.dirname(res.info.path)), ["t9"], "nothing is made outside the worktree");
});

for (const kind of ["branch", "folder"]) {
	test(`a ${kind} created just before add is left alone and the next name is leased`, async () => {
		const { root, g } = repo(`add-race-${kind}`);
		const baseBranch = "xiegent/task-t5";
		const base = g("rev-parse", "HEAD");
		const marker = path.join(worktreePath(root, "t5"), "keep.txt");
		const leases = path.join(root, ".git", "xiegent-leases");
		const res = await createWorktree({
			cwd: root, taskId: "t5", randomSuffix: () => "ac01e5f7",
			async addGit(cwd, args, timeoutMs) {
				const file = fs.readdirSync(leases).find((name) => name.endsWith(".json"));
				const lease = JSON.parse(fs.readFileSync(path.join(leases, file), "utf8"));
				assert.ok(lease.branches.includes(args[3]), "the candidate branch is leased before add");
				assert.ok(lease.paths.includes(args[4]), "the candidate folder is leased before add");
				if (args[3] !== baseBranch) return git(cwd, args, timeoutMs);
				if (kind === "folder") {
					fs.mkdirSync(path.dirname(marker));
					fs.writeFileSync(marker, "race winner\n");
					// Real git can leave a ref on failure; isolate the path-only collision here.
					return { code: 1, stdout: "", stderr: "simulated diagnostic with no collision wording" };
				}
				g("branch", baseBranch, base);
				const add = await git(cwd, args, timeoutMs);
				assert.notEqual(add.code, 0, "the real add lost the race");
				return { ...add, stderr: "simulated diagnostic with no collision wording" };
			},
		});
		assert.equal(res.ok, true, res.ok ? "" : res.error);
		assert.equal(res.info.branch, "xiegent/task-t5-ac01e5f7");
		assert.equal(res.info.path, worktreePath(root, "t5-ac01e5f7"));
		if (kind === "branch") {
			assert.equal(g("rev-parse", baseBranch), base);
			assert.ok(!fs.existsSync(path.dirname(marker)));
		} else {
			assert.ok(!branches(root).includes(baseBranch));
			assert.equal(fs.readFileSync(marker, "utf8"), "race winner\n");
			assert.deepEqual(fs.readdirSync(path.dirname(marker)), ["keep.txt"]);
		}
	});
}

test("a later candidate's pre-lease refusal stops before add or another name", async () => {
	const { root, g } = repo("later-pre-lease");
	g("branch", "xiegent/task-t5");
	const suffixes = ["ac01e5f7", "f0fab123"];
	const res = await createWorktree({
		cwd: root, taskId: "t5", randomSuffix: () => suffixes.shift(),
		exec: async () => ({ code: 1, stdout: "", stderr: "cannot resolve the lease directory" }),
	});
	assert.equal(res.ok, false);
	assert.match(res.error, /worktree activation held.*git worktree add was not run/);
	assert.ok(res.error.includes(worktreePath(root, "t5-ac01e5f7")), res.error);
	assert.deepEqual(suffixes, ["f0fab123"]);
	assert.deepEqual(branches(root).sort(), ["main", "xiegent/task-t5"]);
	assert.ok(!fs.existsSync(path.dirname(worktreePath(root, "t5"))), "no candidate folder was created");
});

test("activation lease refusal rolls back only the successfully added candidate", async () => {
	const { root, g } = repo("activation-rollback");
	const stale = g("rev-parse", "HEAD");
	g("branch", "xiegent/task-t5", stale);
	const picked = worktreePath(root, "t5-ac01e5f7");
	const suffixes = ["ac01e5f7", "f0fab123"];
	const before = worktreeList(root);
	const res = await createWorktree({
		cwd: root, taskId: "t5", randomSuffix: () => suffixes.shift(),
		exec: (bin, args, opts) => {
			if (opts.cwd !== picked) return defaultExecRunner(bin, args, opts);
			assert.ok(fs.existsSync(path.join(picked, ".git")), "the add succeeded before activation");
			assert.equal(g("rev-parse", "xiegent/task-t5-ac01e5f7"), stale);
			return Promise.resolve({ code: 1, stdout: "", stderr: "cannot resolve the lease directory" });
		},
	});
	assert.equal(res.ok, false);
	assert.match(res.error, /worktree activation held.*the task was NOT started/);
	assert.doesNotMatch(res.error, /add was not run/);
	assert.ok(res.error.includes(picked), res.error);
	assert.deepEqual(suffixes, ["f0fab123"]);
	assert.equal(g("rev-parse", "xiegent/task-t5"), stale);
	assert.deepEqual(branches(root).sort(), ["main", "xiegent/task-t5"]);
	assert.equal(worktreeList(root), before);
	assert.ok(!fs.existsSync(picked));
});

test("exhausting four names reports already exists and the last add stderr", async () => {
	const { root, g } = repo("exhausted");
	const base = g("rev-parse", "HEAD");
	g("branch", "xiegent/task-t5", base);
	g("branch", "xiegent/task-t5-f0fab123", base);
	const last = worktreePath(root, "t5-e3a72094");
	fs.mkdirSync(last, { recursive: true });
	const suffixes = ["ac01e5f7", "f0fab123", "e3a72094"];
	const res = await createWorktree({
		cwd: root, taskId: "t5", randomSuffix: () => suffixes.shift(),
		async addGit(cwd, args, timeoutMs) {
			g("branch", "xiegent/task-t5-ac01e5f7", base);
			const add = await git(cwd, args, timeoutMs);
			assert.notEqual(add.code, 0);
			return { ...add, stderr: "last add diagnostic" };
		},
	});
	assert.equal(res.ok, false);
	assert.match(res.error, /already exists.*tried 4 names.*last git stderr: last add diagnostic/);
	for (const name of ["t5", "t5-ac01e5f7", "t5-f0fab123"]) assert.equal(g("rev-parse", `xiegent/task-${name}`), base);
	assert.deepEqual(fs.readdirSync(path.dirname(last)), [path.basename(last)]);
	assert.deepEqual(fs.readdirSync(last), []);
});

test("an add error without a competing ref or folder is not a collision even if stderr says so", async () => {
	const { root } = repo("noncollision-add-error");
	const res = await createWorktree({
		cwd: root, taskId: "t5", randomSuffix: () => assert.fail("must not try a suffix"),
		addGit: async () => ({ code: 1, stdout: "", stderr: "unrelated item already exists" }),
	});
	assert.deepEqual(res, { ok: false, error: "git worktree add failed: unrelated item already exists" });
	assert.deepEqual(branches(root), ["main"]);
	assert.ok(!fs.existsSync(worktreePath(root, "t5")));
});

test("the e2e harness spawns the fake child from the temp copy, never from the live worktree", () => {
	assert.ok(child.startsWith(tmp), child);
});

test("a ~/<repo> prompt path is rewritten into the worktree, proved by the child's own edit", async () => {
	const root = repo("homerun");
	const inst = await instance(root.sub);
	try {
		// The prompt names the file through the home-relative form: without the rewrite the child
		// would edit the shared checkout instead of its worktree.
		const target = path.join(root.root, "readme.txt");
		const tilde = `~/${path.relative(os.homedir(), target).split(path.sep).join("/")}`;
		if (!tilde.startsWith("~/") || tilde.includes("..")) {
			// A repo outside the home directory has no `~/` form: nothing to prove here.
			return;
		}
		process.env.XG_FIRST = `edit: ${tilde}`;
		process.env.XG_PERSIST = "1"; // the prompt arrives on stdin, as it does for the real RPC child
		const res = await inst.run({ description: "home path", prompt: `edit: ${tilde}`, subagent_type: "backend", worktree: true });
		const id = res.details.background[0];
		const wt = worktreePath(root.root, id);
		const note = await completion(inst);
		assert.ok(note.includes(`edited ${path.join(wt, "readme.txt")}`) || note.includes(`edited ${path.join(wt, "readme.txt").split("\\").join("/")}`), `the child must edit the worktree copy: ${note}`);
		assert.equal(fs.readFileSync(path.join(wt, "readme.txt"), "utf8"), "edited by the child\n", "the worktree copy holds the edit");
		assert.equal(fs.readFileSync(target, "utf8"), "base\n", "the shared checkout stays untouched");
	} finally {
		delete process.env.XG_FIRST;
		delete process.env.XG_PERSIST;
		await inst.stop();
	}
});

test("a backticked prompt path is rewritten into the worktree, proved by the child's own edit", async () => {
	const root = repo("backtickrun");
	const inst = await instance(root.sub);
	try {
		const target = path.join(root.root, "readme.txt");
		const tilde = `~/${path.relative(os.homedir(), target).split(path.sep).join("/")}`;
		if (!tilde.startsWith("~/") || tilde.includes("..")) return; // a repo outside the home directory has no `~/` form
		// The prompt names the file inside backticks, as a model quotes a path in prose. A `\\-~` range
		// in the lookbehind class used to block exactly this, so the child would have edited the shared
		// checkout (with no `files` restriction to remap for it).
		process.env.XG_FIRST = `edit: \`${tilde}\``;
		process.env.XG_PERSIST = "1"; // the prompt arrives on stdin, as it does for the real RPC child
		const res = await inst.run({ description: "backtick path", prompt: `edit: \`${tilde}\``, subagent_type: "backend", worktree: true });
		const id = res.details.background[0];
		const wt = worktreePath(root.root, id);
		const edited = path.join(wt, "readme.txt");
		const note = await completion(inst);
		assert.ok(note.includes(`edited ${edited}`) || note.includes(`edited ${edited.split("\\").join("/")}`), `the child must edit the worktree copy: ${note}`);
		assert.equal(fs.readFileSync(edited, "utf8"), "edited by the child\n", "only the worktree copy changes");
		assert.equal(fs.readFileSync(target, "utf8"), "base\n", "the shared checkout stays untouched");
	} finally {
		delete process.env.XG_FIRST;
		delete process.env.XG_PERSIST;
		await inst.stop();
	}
});

test("task_output right after a worktree completion carries the worktree line", async () => {
	const root = repo("outputrun");
	const inst = await instance(root.sub);
	try {
		const res = await inst.run({ description: "output check", prompt: "do the thing", subagent_type: "backend", worktree: true });
		const id = res.details.background[0];
		const wt = worktreePath(root.root, id);
		await nextSpawn(0);
		// Called as soon as the task is done, before the 500 ms batched notification: the result itself
		// must name the worktree, because marking it delivered drops the notification that would have.
		let text = "";
		for (const end = Date.now() + 15000; ; ) {
			text = (await inst.tools.task_output.execute("call", { task_id: id }, undefined, undefined, {})).content[0].text;
			if (/status=completed/.test(text) && /worktree: /.test(text)) break;
			if (Date.now() > end) throw new Error(`the task_output result must carry the worktree line: ${text}`);
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.ok(text.includes(`worktree: ${wt} branch: xiegent/task-${id} (1 files changed, 0 commits)`), text);
		assert.ok(text.includes(`git worktree remove "${wt}" && git branch -D xiegent/task-${id}`), text);
	} finally {
		await inst.stop();
	}
});

test("task_output reports changes unknown when the worktree's git status fails", async () => {
	const root = repo("brokenindex");
	const inst = await instance(root.sub);
	try {
		process.env.XG_PERSIST = "1";
		const res = await inst.run({ description: "broken index", prompt: "BREAKINDEX then report", subagent_type: "backend", worktree: true });
		const id = res.details.background[0];
		const wt = worktreePath(root.root, id);
		let text = "";
		for (const end = Date.now() + 15000; ; ) {
			text = (await inst.tools.task_output.execute("call", { task_id: id }, undefined, undefined, {})).content[0].text;
			if (/changes unknown/.test(text)) break;
			if (Date.now() > end) throw new Error(`a failed git read must be reported, not read as no changes: ${text}`);
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.match(text, /worktree: .* \(changes unknown: git status failed/);
		assert.ok(fs.existsSync(wt), "a git failure keeps the worktree");
	} finally {
		delete process.env.XG_PERSIST;
		await inst.stop();
	}
});

test("remapPath keeps entries outside the repo and handles a trailing slash and Windows casing", () => {
	const info = { repoRoot: path.join(path.sep, "repo"), path: path.join(path.sep, "wt"), branch: "b", base: "sha", cwd: path.join(path.sep, "wt") };
	assert.equal(remapPath(path.join(path.sep, "repo", "src", "a.ts"), info), path.join(path.sep, "wt", "src", "a.ts"));
	assert.equal(remapPath(`${path.join(path.sep, "repo", "src")}/`, info), `${path.join(path.sep, "wt", "src")}/`);
	assert.equal(remapPath(path.join(path.sep, "elsewhere", "a.ts"), info), path.join(path.sep, "elsewhere", "a.ts"));
	assert.equal(remapPath("src/a.ts", info), "src/a.ts", "a relative entry already resolves inside the worktree");
	if (process.platform === "win32") {
		const win = { ...info, repoRoot: "C:\\repo", path: "C:\\wt" };
		assert.equal(remapPath("c:\\repo\\src\\a.ts", win), path.join("C:\\wt", "src", "a.ts"));
	}
});

test("lease-release inputs 1/2/3/5: cwd-only tasks re-entering a linked worktree keep its lease while open and release it on close", async () => {
	const { root, g } = repo("cwdlease");
	const wt = path.join(tmp, "wt-cwdlease");
	g("worktree", "add", "-q", "-b", "feat/cwdonly", wt, "HEAD");
	const wtReal = fs.realpathSync.native(wt);
	const leasePaths = () => {
		const dir = path.join(root, ".git", "xiegent-leases");
		if (!fs.existsSync(dir)) return [];
		return fs.readdirSync(dir).filter((n) => n.endsWith(".json")).flatMap((n) => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")).paths ?? []; } catch { return []; } });
	};
	const leased = (p) => leasePaths().some((x) => fs.realpathSync.native(x) === p);
	const waitFor = async (fn, what, ms = 15000) => { for (const end = Date.now() + ms; !fn(); ) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 20)); } };
	const st = getGitLifecycleState();
	const savedLeasedCwd = st.leasedCwd;
	st.leasedCwd = root; // the lead session cwd, as the git-lifecycle UX records it
	process.env.XG_PERSIST = "1";
	process.env.XIEGENT_AUTO_REVIEW = "off";
	const inst = await instance(root);
	try {
		const r1 = await inst.run({ description: "cwd one", prompt: "first run", subagent_type: "backend", cwd: wt });
		const id1 = r1.details.background[0];
		await waitFor(() => inst.sent.length >= 1, "first completion");
		const r2 = await inst.run({ description: "cwd two", prompt: "first run", subagent_type: "backend", cwd: wt });
		const id2 = r2.details.background[0];
		await waitFor(() => inst.sent.length >= 2, "second completion");
		// Re-enter the same linked worktree through the lease barrier (task_send follow-up).
		const s1 = await inst.tools.task_send.execute("call", { task_id: id1, message: "continue one please" }, undefined, undefined, {});
		assert.match(s1.content[0].text, /Follow-up started/, s1.content[0].text);
		await waitFor(() => inst.sent.length >= 3, "first follow-up completion");
		const s2 = await inst.tools.task_send.execute("call", { task_id: id2, message: "continue two please" }, undefined, undefined, {});
		assert.match(s2.content[0].text, /Follow-up started/, s2.content[0].text);
		await waitFor(() => inst.sent.length >= 4, "second follow-up completion");
		await waitFor(() => leased(wtReal), "worktree appears in the session lease");
		// Inputs 1+5: idle-open (not running) cwd-only tasks still protect W in the snapshot, and a prune keeps it.
		const snap = st.taskProvider.snapshot();
		assert.ok(snap.paths.some((p) => fs.realpathSync.native(p) === wtReal), `snapshot protects W: ${JSON.stringify(snap)}`);
		assert.ok(snap.branches.includes("feat/cwdonly"), JSON.stringify(snap));
		await pruneSessionLease({ cwd: root });
		assert.equal(leased(wtReal), true, "prune keeps W while its tasks are open");
		assert.equal(leased(fs.realpathSync.native(root)), true, "prune keeps the lead cwd");
		// Input 2: closing one of two tasks in W keeps the lease.
		await inst.tools.task_close.execute("call", { task_id: id1 }, undefined, undefined, {});
		await new Promise((r) => setTimeout(r, 400));
		assert.equal(leased(wtReal), true, "W stays leased while the second task is open");
		// Input 3: closing the last task releases W from the lease.
		await inst.tools.task_close.execute("call", { task_id: id2 }, undefined, undefined, {});
		await waitFor(() => !leased(wtReal), "W leaves the lease after the last task closes", 5000);
	} finally {
		delete process.env.XG_PERSIST;
		delete process.env.XIEGENT_AUTO_REVIEW;
		st.leasedCwd = savedLeasedCwd;
		await inst.stop();
	}
});

test("lease-release input 5 in-flight: entries are snapshot-visible while the barrier write is blocked, prune racing it keeps W, and after close a merged W is reaped by the UX startScan", async () => {
	const { root, g } = repo("cwdrace");
	const baseSha = g("rev-parse", "HEAD");
	const wt = path.join(tmp, "wt-cwdrace");
	g("worktree", "add", "-q", "-b", "feat/cwdrace", wt, "HEAD");
	const wtReal = fs.realpathSync.native(wt);
	const leasePaths = () => {
		const dir = path.join(root, ".git", "xiegent-leases");
		if (!fs.existsSync(dir)) return [];
		return fs.readdirSync(dir).filter((n) => n.endsWith(".json")).flatMap((n) => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")).paths ?? []; } catch { return []; } });
	};
	const leased = (p) => leasePaths().some((x) => fs.realpathSync.native(x) === p);
	const waitFor = async (fn, what, ms = 15000) => { for (const end = Date.now() + ms; !fn(); ) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 20)); } };
	const st = getGitLifecycleState();
	const savedLeasedCwd = st.leasedCwd;
	st.leasedCwd = root;
	process.env.XG_PERSIST = "1";
	process.env.XIEGENT_AUTO_REVIEW = "off";
	const inst = await instance(root);
	const lockPath = path.join(root, ".git", "xiegent-lifecycle.lock");
	try {
		const r1 = await inst.run({ description: "race one", prompt: "first run", subagent_type: "backend", cwd: wt });
		const id1 = r1.details.background[0];
		await waitFor(() => inst.sent.length >= 1, "first completion");
		// Hold the lifecycle lock so the barrier's writeSessionLease stays in flight (polling).
		fs.writeFileSync(lockPath, JSON.stringify({ v: 1, pid: process.pid, token: "foreign", role: "reaper", createdAt: Date.now() }));
		const sendP = inst.tools.task_send.execute("call", { task_id: id1, message: "continue please" }, undefined, undefined, {});
		// While the write is blocked, the recorded entries must already protect W in the snapshot:
		// recording after the write would fail this poll (the write cannot complete yet).
		await waitFor(() => st.taskProvider.snapshot().paths.some((p) => fs.realpathSync.native(p) === wtReal), "snapshot protects W during the in-flight barrier", 4000);
		const pruneP = pruneSessionLease({ cwd: root }); // queued on the same mutex, behind the barrier write
		fs.rmSync(lockPath, { force: true });
		const s1 = await sendP;
		assert.match(s1.content[0].text, /Follow-up started/, s1.content[0].text);
		await pruneP;
		assert.equal(leased(wtReal), true, "the racing prune keeps W");
		await waitFor(() => inst.sent.length >= 2, "follow-up completion");
		// Close -> lease released; clean W; UX startScan (prune + reaper) then reaps the merged W.
		await inst.tools.task_close.execute("call", { task_id: id1 }, undefined, undefined, {});
		await waitFor(() => !leased(wtReal), "W leaves the lease after close", 5000);
		fs.rmSync(path.join(wt, "child-edit.txt"), { force: true });
		assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }), "", "W is clean before the scan");
		ageWorktrees(root); // #95: past both idle limits, so only the lease rule under test decides
		Object.assign(st, { sessionId: undefined, cwdLeaseConfirmed: false, cwdLeasePromise: undefined, sessionReaped: false, driftInjected: false, drift: undefined, mergedPrCache: undefined, inFlight: undefined, scanGen: 0 });
		const handlers = {};
		gitLifecycleExtension({ exec: async (bin, args, opts) => bin === "gh" ? { code: 0, stdout: JSON.stringify([{ number: 1, headRefOid: baseSha }]), stderr: "" } : defaultExecRunner(bin, args, opts) })({ on: (name, h) => ((handlers[name] ??= []).push(h), () => {}) });
		await handlers.session_start[0]({ reason: "startup" }, { cwd: root, sessionManager: { getSessionId: () => "lease-race-session" }, ui: { setStatus() {} } });
		await st.inFlight;
		assert.equal(fs.existsSync(wt), false, "merged closed W is reaped by startScan");
		assert.ok(!branches(root).includes("feat/cwdrace"), branches(root).join(", "));
	} finally {
		fs.rmSync(lockPath, { force: true });
		delete process.env.XG_PERSIST;
		delete process.env.XIEGENT_AUTO_REVIEW;
		st.leasedCwd = savedLeasedCwd;
		await inst.stop();
	}
});
