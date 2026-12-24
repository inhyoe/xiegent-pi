// Balanced spec 2026-12-06, Requirement 4-b (W6d) through the real `task` tool with the auto review on: an implementer that
// ended as an adopted agy write is reviewed in a linked worktree of the source made at the adopted commit, never in the source
// cwd, which holds none of the change. No model runs: agy is tests/fake-agy-write.mjs and pi is a fake script on
// process.argv[1] that records its model, cwd, first prompt and the a.txt it sees.
import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { defaultExecRunner } from "../extensions/shared/git-lifecycle.ts";
import { runTaskChecks } from "../extensions/xiegent-task/checks.ts";
import { createWorktree } from "../extensions/xiegent-task/worktree.ts";
import { makeFakeAgyWrite } from "./fake-agy-write.mjs";
import { tmpDir } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off";
process.env.XIEGENT_GIT_LIFECYCLE = "on";
delete process.env.PI_TASK_DEPTH;
process.env.XIEGENT_AUTO_REVIEW = "on";

// The tuple and plugin fixture of tests/agy-write-route.test.mjs (its combo is the real write argv's).
const key = {
	platform: { os: "win32", arch: "x64", build: "26100.9974" }, agyVersion: "1.5.21",
	combo: "2cf0ac00c4f3266477f155b0be2402a98e9a54d9415a9d0d6c94081875c57a40",
	envPolicy: { envAllowVersion: 1, hooks: "238f914f38b81c2061901b19cfc6935dd5ef5064bf1ebf4d31d937d1d1452b5a" },
};
const pass = { version: 1, entries: [key] };
function policyDeps() {
	const pluginDir = tmpDir("xg-agy-review-wt-plugin-");
	fs.mkdirSync(path.join(pluginDir, "hooks", "lib"), { recursive: true });
	for (const [file, value] of [["hooks/lib/common.mjs", "lib"], ["hooks/gate.mjs", "gate"], ["hooks.json", "{}"]]) fs.writeFileSync(path.join(pluginDir, file), value);
	const bin = path.join(pluginDir, "fake-agy");
	return { pluginDir, resolveBin: () => ({ command: bin, prefix: [], bin }), platform: () => key.platform, runVersion: () => "1.5.21\r\n" };
}

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
	encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
}).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, what, ms = 60_000) => {
	for (const end = Date.now() + ms; !cond(); await sleep(50)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};
const real = (p) => fs.realpathSync.native(p);

const tmp = tmpDir("xg-agy-review-wt-");
// pi children: the implementer of the control case (a Sonnet model edits a.txt in its cwd) and every reviewer (PASS).
const piLog = path.join(tmp, "pi-spawns.log");
const fakePi = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(fakePi, [
	'import fs from "node:fs";',
	"const at = (flag) => { const i = process.argv.indexOf(flag); return i < 0 ? null : process.argv[i + 1]; };",
	'const model = at("--model") ?? "";',
	'const sdir = at("--session-dir"); const sid = at("--session-id");',
	'if (sdir && sid) { fs.mkdirSync(sdir, { recursive: true }); fs.writeFileSync(sdir + "/" + sid + ".jsonl", "{}"); }',
	'let buf = "";',
	'process.stdin.setEncoding("utf8");',
	'process.stdin.on("data", (chunk) => {',
	"	buf += chunk;",
	'	const nl = buf.indexOf("\\n");',
	"	if (nl < 0) return;",
	'	process.stdin.removeAllListeners("data");',
	'	let prompt = ""; try { prompt = String(JSON.parse(buf.slice(0, nl)).message ?? ""); } catch {}',
	'	const implementer = model.includes("sonnet");',
	'	if (implementer) fs.writeFileSync("a.txt", "pi\\n");',
	'	const aTxt = fs.existsSync("a.txt") ? fs.readFileSync("a.txt", "utf8") : null;',
	`	fs.appendFileSync(${JSON.stringify(piLog)}, JSON.stringify({ model, cwd: process.cwd(), prompt, aTxt }) + "\\n");`,
	'	const text = implementer ? "changed a.txt" : "PASS\\na.txt:1 reads " + JSON.stringify(aTxt);',
	'	const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
	'	process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
	'	process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
	"	process.stdin.destroy();",
	"});",
	"",
].join("\n"));
const piSpawns = () => (fs.existsSync(piLog) ? fs.readFileSync(piLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const prevArgv1 = process.argv[1];
process.argv[1] = fakePi;
process.on("exit", () => { process.argv[1] = prevArgv1; });

// The shipped table names no pi model for OpenAI: route them as `openai/<id>` so Astra, the first reviewer of both an
// agy Neon (Google) and a Max Sonnet (Anthropic) implementation, is a fake pi child.
const shippedTable = JSON.parse(fs.readFileSync(new URL("./fixtures/role-model-table.before-opus-fable.json", import.meta.url), "utf8"));
for (const [id, m] of Object.entries(shippedTable.models)) if (m.company === "openai") m.pi = { ref: `openai/${id}`, canEdit: true };
const agentDir = process.env.PI_CODING_AGENT_DIR;
fs.mkdirSync(agentDir, { recursive: true });
fs.copyFileSync(new URL("../config/xiegent-task.json", import.meta.url), path.join(agentDir, "xiegent-task.json"));

// The check proves where it ran: the adopted a.txt and the source's node_modules through the worktree's link.
const CHECK = [
	'import { test } from "node:test";',
	'import assert from "node:assert/strict";',
	'import fs from "node:fs";',
	'test("runs in the review worktree", () => {',
	'	assert.equal(fs.readFileSync("a.txt", "utf8"), "new\\n");',
	'	assert.equal(fs.readFileSync("node_modules/marker/ok.txt", "utf8"), "linked\\n");',
	"});",
	"",
].join("\n");

let seq = 0;
/** One extension instance with the auto review on, over a fresh source repository whose backend role is `implementer`. */
async function setup({ implementer = "gemini-4-neon", gitLifecycle } = {}) {
	const dir = path.join(tmp, `case-${++seq}`);
	const source = path.join(dir, "src");
	fs.mkdirSync(path.join(source, "node_modules", "marker"), { recursive: true });
	fs.writeFileSync(path.join(source, "node_modules", "marker", "ok.txt"), "linked\n");
	git(source, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(source, ".gitignore"), "node_modules\n");
	fs.writeFileSync(path.join(source, "a.txt"), "old\n");
	fs.writeFileSync(path.join(source, "check.test.mjs"), CHECK);
	git(source, "add", "-A");
	git(source, "commit", "-q", "-m", "base");
	fs.writeFileSync(path.join(source, "dirty.txt"), "uncommitted\n"); // the parent's own work in progress
	const head = git(source, "rev-parse", "HEAD");
	const tablePath = path.join(dir, "role-model-table.json");
	const table = structuredClone(shippedTable);
	table.roles.backend = { ...table.roles.backend, hard: [implementer], other: [implementer] };
	fs.writeFileSync(tablePath, JSON.stringify(table));
	const fake = makeFakeAgyWrite(path.join(dir, "fake-agy"));
	const tools = {}, sent = [], checkCalls = [];
	delete globalThis[Symbol.for("xiegent.auto-review.v1")];
	const { default: factory } = await import("../extensions/xiegent-task/index.ts");
	const attach = () => {
		const events = {};
		factory({ on(name, handler) { events[name] = handler; }, registerCommand() {}, registerMessageRenderer() {}, registerTool(t) { tools[t.name] = t; }, sendMessage: async (m) => { sent.push(m); } }, deps);
		return events;
	};
	const deps = {
		codegraphOpts: { baseEnv: { ...process.env, XIEGENT_AGY_BIN: fake.bin }, pathDirs: [] },
		agyWritePolicy: { list: pass, deps: policyDeps() },
		agyCloneRoot: path.join(dir, "clones"),
		roleRouting: { env: {}, tablePath, userTablePath: path.join(dir, "no-owner-table.json") },
		runTaskChecks: (args) => { checkCalls.push({ cwd: args.cwd, roots: args.roots, extraRoots: args.extraRoots }); return runTaskChecks(args); },
		classifyDifficulty: async () => null,
		classifyJev: async () => ({ answers: { verdict: { choice: "pass_with_evidence", confidence: 0.95 }, grounded: { probability: 0.95 } } }),
		gitLifecycle,
	};
	const ctx = { cwd: source, hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, modelRegistry: {
		find: (p, id) => ((p === "anthropic" || p === "openai") && id ? { provider: p, id } : undefined), hasConfiguredAuth: () => true, isUsingOAuth: () => true,
	} };
	let events = attach();
	const reload = async () => {
		await events.session_shutdown({ reason: "reload" }, ctx);
		events = attach();
		await events.session_start({ reason: "reload" }, ctx);
	};
	const shutdown = () => events.session_shutdown({ reason: "exit" }, ctx);
	const piBefore = piSpawns().length;
	/** Starts the backend task; returns its id once the tool call returned (the child runs in the background). */
	const start = async (extra = {}) => {
		const r = await tools.task.execute("call", { subagent_type: "backend", description: "edit a", prompt: "Change a.txt to new.", files: ["a.txt"],
			single_reason: "One file only, no independent second part.", ...extra }, undefined, undefined, ctx);
		const id = /\b(t\d+)\b/.exec(r.content.map((c) => c.text).join("\n"))?.[1];
		assert.ok(id, JSON.stringify(r));
		return id;
	};
	const notice = () => sent.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).find((t) => /auto-review: /.test(t));
	const finished = async () => { await until(() => notice() !== undefined, "the auto-review notification"); return notice(); };
	const reviewers = () => piSpawns().slice(piBefore).filter((s) => !s.model.includes("sonnet"));
	const adopted = () => git(source, "for-each-ref", "--format=%(objectname)", "refs/xiegent/agy").split("\n").filter(Boolean);
	const worktreeOf = (id) => path.join(dir, ".xiegent-worktrees", "src", id);
	const taskBranches = () => git(source, "branch", "--list", "xiegent/*");
	return { dir, source, head, fake, checkCalls, start, finished, reviewers, adopted, worktreeOf, taskBranches, reload, shutdown };
}

/** The source repository kept everything it had: its branch, HEAD, a.txt and the parent's uncommitted file. */
function assertSourceUntouched(c) {
	assert.equal(git(c.source, "rev-parse", "HEAD"), c.head, "the live branch did not move");
	assert.equal(git(c.source, "rev-parse", "--abbrev-ref", "HEAD"), "main");
	assert.equal(fs.readFileSync(path.join(c.source, "a.txt"), "utf8"), "old\n", "the source's a.txt is untouched");
	assert.equal(fs.readFileSync(path.join(c.source, "dirty.txt"), "utf8"), "uncommitted\n", "the parent's uncommitted file is untouched");
}

test("4b-1: an adopted agy change is reviewed and checked in a worktree made at the adopted commit; the source stays as it was", async () => {
	const c = await setup();
	c.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }], response: "changed a.txt" });
	const sourceFile = path.join(c.source, "a.txt");
	const id = await c.start({ prompt: `Change ${sourceFile} to new.`, checks: ["node --test check.test.mjs"] });
	const note = await c.finished();
	assert.match(note, /auto-review: PASS/, note);
	const [oid] = c.adopted();
	assert.ok(oid, "the change was adopted into refs/xiegent/agy/<task>");
	const wt = c.worktreeOf(id);
	assert.equal(git(wt, "rev-parse", "--abbrev-ref", "HEAD"), `xiegent/task-${id}`);
	assert.equal(git(wt, "rev-parse", "HEAD"), oid, "the worktree starts at the adopted commit");
	const commonGitDir = (cwd) => git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
	assert.equal(real(commonGitDir(wt)), real(commonGitDir(c.source)), "this is a linked worktree of the source, not a clone");
	assert.equal(real(path.join(wt, "node_modules")), real(path.join(c.source, "node_modules")), "node_modules is linked from the source");
	const [agy] = c.fake.readLog();
	assert.ok(agy && real(agy.cwd) !== real(wt) && real(agy.cwd) !== real(c.source), "agy wrote in its independent clone");
	const reviewers = c.reviewers();
	assert.deepEqual(reviewers.map(r => r.model).sort(), ["anthropic/claude-opus-5-5", "openai/gpt-6.2-astra"]);
	const [rev] = reviewers;
	assert.ok(reviewers.every(r => real(r.cwd) === real(wt) && r.aTxt === "new\n"));
	assert.equal(real(rev.cwd), real(wt), "the reviewer runs in the review worktree");
	assert.equal(rev.aTxt, "new\n", "the reviewer reads the adopted a.txt");
	assert.match(rev.prompt, /a\.txt \| +\d+ /, "the git summary of the reviewer prompt lists a.txt");
	assert.ok(rev.prompt.includes(`## xiegent/task-${id}`), "the git summary is the worktree's");
	assert.equal(c.checkCalls.length, 1, JSON.stringify(c.checkCalls));
	assert.equal(real(c.checkCalls[0].cwd), real(wt), "the checks run in the review worktree");
	assert.deepEqual(c.checkCalls[0].roots, [real(wt)], "the checks' boundary is the review worktree");
	assert.deepEqual(c.checkCalls[0].extraRoots, [], "the checks do not retain other roots");
	assert.match(note, /checks: pass/i, note);
	assert.ok(note.includes(`branch: xiegent/task-${id} (1 files changed, 1 commits)`), `the worktree report counts the adopted commit\n${note}`);
	const pathSlashes = (value) => value.replaceAll("\\", "/");
	assert.ok(pathSlashes(rev.prompt).includes(`allowed files: ${pathSlashes(path.join(wt, "a.txt"))}`), "review scope points at the adopted file");
	assert.ok(!pathSlashes(rev.prompt).includes(pathSlashes(sourceFile)), "absolute paths in the review instructions do not point back to the source file");
	assertSourceUntouched(c);
});

test("4b-1: an adopted change is reviewed even when the dirty source tree already matches it", async () => {
	const c = await setup();
	fs.unlinkSync(path.join(c.source, "dirty.txt"));
	fs.writeFileSync(path.join(c.source, "a.txt"), "new\n");
	c.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }], response: "changed a.txt" });
	const id = await c.start();
	const note = await c.finished();
	assert.match(note, /auto-review: PASS/, note); // using the source's starting fingerprint would wrongly skip the review
	assert.equal(real(c.reviewers()[0].cwd), real(c.worktreeOf(id)));
	assert.equal(git(c.source, "rev-parse", "HEAD"), c.head);
	assert.equal(git(c.source, "status", "--porcelain"), "M a.txt");
	assert.equal(fs.readFileSync(path.join(c.source, "a.txt"), "utf8"), "new\n");
});

test("4b-1: reload during worktree setup still reviews and checks only the adopted worktree", async () => {
	const proceed = Promise.withResolvers();
	let paused = false;
	const c = await setup({ gitLifecycle: { exec: async (bin, args, opts) => {
		if (!paused && bin === "git" && args.includes("--git-common-dir")) {
			paused = true;
			await proceed.promise;
		}
		return defaultExecRunner(bin, args, opts);
	} } });
	c.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }], response: "changed a.txt" });
	try {
		const id = await c.start({ checks: ["node --test check.test.mjs"] });
		await until(() => paused, "review worktree lease acquisition");
		await c.reload();
		proceed.resolve();
		const note = await c.finished();
		assert.match(note, /auto-review: PASS/, note);
		assert.deepEqual(c.checkCalls.map((check) => real(check.cwd)), [real(c.worktreeOf(id))]);
		assert.deepEqual(c.reviewers().map((reviewer) => real(reviewer.cwd)), [real(c.worktreeOf(id)), real(c.worktreeOf(id))]);
		assertSourceUntouched(c);
	} finally {
		proceed.resolve();
		await c.shutdown();
	}
});

test("4b-2: no adopted change makes no worktree and starts no reviewer: no changes", async () => {
	const c = await setup();
	c.fake.setPlan({ response: "nothing to change" });
	const id = await c.start({ checks: ["node --test check.test.mjs"] });
	const note = await c.finished();
	assert.match(note, /auto-review: SKIPPED \(no repo changes\)/, note);
	assert.equal(c.fake.readLog().length, 1, "the agy write ran once");
	assert.deepEqual(c.adopted(), []);
	assert.equal(fs.existsSync(c.worktreeOf(id)), false, "no worktree");
	assert.equal(c.taskBranches(), "", "no task branch");
	assert.deepEqual(c.reviewers(), [], "no reviewer spawn");
	assert.deepEqual(c.checkCalls, [], "no checks");
	assertSourceUntouched(c);
});

for (const obstacle of ["existing branch", "existing path"]) {
	test(`4b-3: ${obstacle} is left alone and the review runs on a suffixed worktree, never in the source`, async () => {
		const c = await setup({ gitLifecycle: { lockTimeoutMs: 50, lockPollMs: 5 } });
		if (obstacle === "existing branch") git(c.source, "branch", "xiegent/task-t1");
		else fs.mkdirSync(c.worktreeOf("t1"), { recursive: true });
		const branchBefore = obstacle === "existing branch" ? git(c.source, "rev-parse", "xiegent/task-t1") : undefined;
		c.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }], response: "changed a.txt" });
		assert.equal(await c.start({ checks: ["node --test check.test.mjs"] }), "t1");
		const note = await c.finished();
		assert.doesNotMatch(note, /auto-review: ABORTED/, note);
		assert.match(note, /xiegent\/task-t1-[0-9a-f]{8}/, note);
		assert.equal(c.adopted().length, 1, "the agy change itself was adopted");
		const [rev] = c.reviewers();
		assert.ok(rev, "a reviewer ran");
		assert.notEqual(real(rev.cwd), real(c.source), "the review never runs in the source");
		assert.match(path.basename(real(rev.cwd)), /^t1-[0-9a-f]{8}$/, "the review runs on the suffixed worktree");
		if (branchBefore !== undefined) assert.equal(git(c.source, "rev-parse", "xiegent/task-t1"), branchBefore, "the existing branch keeps its SHA");
		else assert.deepEqual(fs.readdirSync(c.worktreeOf("t1")), [], "the occupied folder is left as it was");
		assertSourceUntouched(c);
	});
}

for (const [obstacle, arrange, reason] of [
	["held lease", (c) => fs.writeFileSync(path.join(c.source, ".git", "xiegent-lifecycle.lock"), JSON.stringify({
		v: 1, pid: process.pid, token: "test-reaper", role: "reaper", createdAt: Date.now(),
	})), /the git lifecycle lease was not confirmed/],
]) {
	test(`4b-3: ${obstacle} fails the loop with the reason and no review in the source`, async () => {
		const c = await setup({ gitLifecycle: { lockTimeoutMs: 50, lockPollMs: 5 } });
		arrange(c);
		c.fake.setPlan({ actions: [{ write: { path: "a.txt", content: "new\n" } }], response: "changed a.txt" });
		assert.equal(await c.start({ checks: ["node --test check.test.mjs"] }), "t1");
		const note = await c.finished();
		assert.match(note, /auto-review: ABORTED/, note);
		assert.match(note, /not reviewed because review worktree could not be created/, note);
		assert.match(note, reason, note);
		assert.equal(c.adopted().length, 1, "the agy change itself was adopted");
		assert.equal(git(c.source, "worktree", "list", "--porcelain").match(/^worktree /gm).length, 1, "only the source remains registered");
		assert.deepEqual(c.reviewers(), [], "no reviewer spawn, in the source or anywhere");
		assert.deepEqual(c.checkCalls, [], "no checks in the source");
		assertSourceUntouched(c);
	});
}

test("control: a pi implementer's loop keeps the source cwd and makes no worktree", async () => {
	const c = await setup({ implementer: "claude-sonnet-5-5" });
	await c.start();
	const note = await c.finished();
	assert.match(note, /auto-review: PASS/, note);
	const [rev] = c.reviewers();
	assert.ok(rev, "a reviewer ran");
	assert.equal(real(rev.cwd), real(c.source), "the reviewer runs in the source cwd as before");
	assert.equal(rev.aTxt, "pi\n", "it sees the implementer's edit in place");
	for (const peer of c.fake.readLog()) {
		assert.equal(real(peer.cwd), real(c.source));
		assert.equal(peer.argv.includes("accept-edits"), false);
		assert.match(peer.argv.join(" "), /write_file\(\*\)/);
	}
	assert.equal(c.taskBranches(), "", "no task branch");
	assert.equal(fs.existsSync(path.join(c.dir, ".xiegent-worktrees")), false, "no worktree");
});

test("createWorktree: a detached source HEAD is refused without a start commit and allowed with one; an unknown commit is refused", async () => {
	const repo = path.join(tmp, "detached", "repo");
	fs.mkdirSync(repo, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "one");
	const first = git(repo, "rev-parse", "HEAD");
	fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
	git(repo, "commit", "-q", "-am", "two");
	git(repo, "checkout", "-q", "--detach");
	const refused = await createWorktree({ cwd: repo, taskId: "d1" });
	assert.equal(refused.ok, false);
	assert.match(refused.error, /detached HEAD/);
	const made = await createWorktree({ cwd: repo, taskId: "d2", startOid: first });
	assert.ok(made.ok, made.error);
	assert.equal(made.info.base, first);
	assert.equal(made.info.branch, "xiegent/task-d2");
	assert.equal(git(made.info.path, "rev-parse", "HEAD"), first);
	assert.equal(fs.readFileSync(path.join(made.info.path, "a.txt"), "utf8"), "one\n");
	const unknown = await createWorktree({ cwd: repo, taskId: "d3", startOid: "0".repeat(40) });
	assert.equal(unknown.ok, false);
	assert.equal(git(repo, "branch", "--list", "xiegent/task-d3"), "", "no branch for an unknown commit");
});
