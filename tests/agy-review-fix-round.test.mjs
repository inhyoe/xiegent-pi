import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import factory from "../extensions/xiegent-task/index.ts";
import { runTaskChecks } from "../extensions/xiegent-task/checks.ts";
import { fastForwardReviewWorktree } from "../extensions/xiegent-task/worktree.ts";
import { makeFakeAgyWrite } from "./fake-agy-write.mjs";
import { tmpDir } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off";
process.env.XIEGENT_GIT_LIFECYCLE = "on";
delete process.env.PI_TASK_DEPTH;
process.env.XIEGENT_AUTO_REVIEW = "on";
const tmp = tmpDir("xg-agy-fix-round-");
const textOf = (r) => r.content.map((c) => c.text).join("\n");
const real = fs.realpathSync.native;
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], {
	encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
}).trim();
const writeA = (content) => ({ actions: [{ write: { path: "a.txt", content } }] });
const piLog = path.join(tmp, "pi.jsonl");
const fakePi = path.join(tmp, "pi.mjs");
fs.writeFileSync(fakePi, `import fs from "node:fs";
import { createInterface } from "node:readline";
const model = process.argv[process.argv.indexOf("--model") + 1];
for await (const line of createInterface({input: process.stdin})) {
	const req = JSON.parse(line);
	if (req.type !== "prompt") continue;
	const impl = model.includes("sonnet");
	if (impl) fs.writeFileSync("a.txt", fs.readFileSync("a.txt", "utf8") === "old" ? "first" : "fixed");
	const a = fs.readFileSync("a.txt", "utf8");
	fs.appendFileSync(${JSON.stringify(piLog)}, JSON.stringify({cwd: process.cwd(), model, a, prompt: req.message, pid: process.pid}) + "\\n");
	const text = impl ? "changed a.txt" : "PASS\\na.txt:1 reads " + a;
	console.log(JSON.stringify({type:"message_end",message:{role:"assistant", content:[{type:"text",text}], stopReason:"stop", usage:{input:1,output:1}}}));
	console.log(JSON.stringify({type:"agent_settled"}));
}
`);
const argv1 = process.argv[1];
process.argv[1] = fakePi;
process.on("exit", () => { process.argv[1] = argv1; });
const agentDir = process.env.PI_CODING_AGENT_DIR;
fs.mkdirSync(agentDir, { recursive: true });
fs.copyFileSync(new URL("../config/xiegent-task.json", import.meta.url), path.join(agentDir, "xiegent-task.json"));

// The admitted fake binary tuple used by the agy write factory tests.
const key = {
	platform: { os: "win32", arch: "x64", build: "26100.9974" }, agyVersion: "1.5.21",
	combo: "2cf0ac00c4f3266477f155b0be2402a98e9a54d9415a9d0d6c94081875c57a40",
	envPolicy: { envAllowVersion: 1, hooks: "238f914f38b81c2061901b19cfc6935dd5ef5064bf1ebf4d31d937d1d1452b5a" },
};
const pluginDir = path.join(tmp, "plugin");
fs.mkdirSync(path.join(pluginDir, "hooks", "lib"), { recursive: true });
for (const [p, s] of [["hooks/lib/common.mjs", "lib"], ["hooks/gate.mjs", "gate"], ["hooks.json", "{}"]]) fs.writeFileSync(path.join(pluginDir, p), s);

async function setup(t, { implementer = "gemini-4-neon", first = "first", firstResponse, nextPlan = writeA("fixed"), afterFirstCheck } = {}) {
	const dir = fs.mkdtempSync(path.join(tmp, "case-"));
	const source = path.join(dir, "src");
	fs.mkdirSync(source);
	git(source, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(source, "a.txt"), "old");
	fs.writeFileSync(path.join(source, "check.test.mjs"), 'import assert from "node:assert/strict"; import fs from "node:fs"; assert.match(fs.readFileSync("a.txt", "utf8"), /^fixed/);');
	git(source, "add", ".");
	git(source, "commit", "-qm", "base");
	const tablePath = path.join(dir, "roles.json");
	const table = JSON.parse(fs.readFileSync(new URL("./fixtures/role-model-table.before-opus-fable.json", import.meta.url), "utf8"));
	for (const [id, m] of Object.entries(table.models)) if (m.company === "openai") m.pi = { ref: `openai/${id}`, canEdit: true };
	Object.assign(table.roles.backend, { hard: [implementer], other: [implementer] });
	fs.writeFileSync(tablePath, JSON.stringify(table));
	const fake = makeFakeAgyWrite(path.join(dir, "fake-agy"));
	fake.setPlan({ ...writeA(first), ...(firstResponse ? { response: firstResponse } : {}), conversationId: "i1" });
	const calls = [], tools = {}, sent = [], events = {};
	let closeOnLease = false;
	const ctx = { cwd: source, hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, modelRegistry: {
		find: (p, id) => (["anthropic", "openai"].includes(p) && id ? { provider: p, id } : undefined), hasConfiguredAuth: () => true, isUsingOAuth: () => true,
	} };
	delete globalThis[Symbol.for("xiegent.auto-review.v1")];
	const attach = () => factory({ on(e, h) { events[e] = h; }, registerCommand() {}, registerMessageRenderer() {}, registerTool(tool) { tools[tool.name] = tool; }, sendMessage(m) { sent.push(m.content); } }, {
		codegraphOpts: { baseEnv: { ...process.env, XIEGENT_AGY_BIN: fake.bin }, pathDirs: [] },
		agyWritePolicy: { list: { version: 1, entries: [key] }, deps: { pluginDir, resolveBin: () => ({ command: fake.bin, prefix: [], bin: fake.bin }), platform: () => key.platform, runVersion: () => key.agyVersion } },
		agyCloneRoot: path.join(dir, "clones"), roleRouting: { env: {}, tablePath },
		gitLifecycle: { now: () => { if (closeOnLease) { closeOnLease = false; void tool("task_close", { task_id: "all" }); } return Date.now(); } },
		classifyDifficulty: async () => null,
		classifyJev: async () => ({ answers: { verdict: { choice: "pass_with_evidence", confidence: 0.95 }, grounded: { probability: 0.95 } } }),
		runTaskChecks: async (args) => {
			const result = await runTaskChecks(args);
			calls.push({ cwd: real(args.cwd), roots: args.roots, head: git(args.cwd, "rev-parse", "HEAD"), status: result.status });
			if (calls.length === 1) {
				fake.setPlan(nextPlan);
				await afterFirstCheck?.(args.cwd, {
					send: () => tool("task_send", { task_id: args.taskId, message: brief }),
					reload: async () => { await events.session_shutdown({ reason: "reload" }, ctx); attach(); await events.session_start({ reason: "reload" }, ctx); },
					close: () => { closeOnLease = true; },
				});
			}
			return result;
		},
	});
	attach();
	t.after(() => events.session_shutdown({ reason: "exit" }, ctx));
	const tool = async (name, args) => textOf(await tools[name].execute(name, args, undefined, undefined, ctx));
	const started = await tool("task", { subagent_type: "backend", description: "edit a", prompt: "Fix a.txt.", files: ["a.txt"], checks: ["node --test check.test.mjs"], single_reason: "One file only, no independent second part." });
	const id = /\b(t\d+)\b/.exec(started)?.[1];
	assert.ok(id, started);
	const wt = path.join(dir, ".xiegent-worktrees", "src", id);
	const notice = () => sent.find((m) => typeof m === "string" && m.includes("auto-review: "));
	await t.waitFor(() => assert.ok(notice()), { timeout: 60_000 });
	const piRuns = () => fs.existsSync(piLog) ? fs.readFileSync(piLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.cwd.startsWith(dir)) : [];
	const adopted = () => git(source, "for-each-ref", "--format=%(objectname)", "refs/xiegent/agy");
	return { fake, id, wt, source, calls, note: notice(), piRuns, adopted, tool, sent };
}

test("checks failure continues the bound agy conversation in its clone from the first adopted head", async (t) => {
	const c = await setup(t);
	const [first, fix] = c.fake.readLog();
	assert.ok(fix, c.note);
	assert.equal(fix.cwd, first.cwd);
	assert.notEqual(real(fix.cwd), real(c.wt));
	assert.equal(fix.argv.filter((arg) => arg === "--conversation").length, 1);
	assert.equal(fix.argv[fix.argv.indexOf("--conversation") + 1], "i1");
	assert.equal(c.fake.readState().i1, 2);
	assert.match(fix.stdinContent, /deterministic checks failed/);
	assert.equal(git(c.source, "rev-parse", `${c.adopted()}^`), c.calls[0].head);
});

test("the fix fast-forwards the review branch before its second checks and reviewer", async (t) => {
	const c = await setup(t);
	assert.match(c.note, /auto-review: PASS/, c.note);
	const wt = real(c.wt);
	assert.deepEqual(c.calls.map(({ cwd, roots, status }) => [cwd, roots, status]), [[wt, [wt], "fail"], [wt, [wt], "pass"]]);
	assert.equal(c.calls[1].head, c.adopted());
	assert.equal(git(c.wt, "symbolic-ref", "--short", "HEAD"), `xiegent/task-${c.id}`);
	assert.equal(git(c.wt, "rev-parse", "HEAD"), c.adopted());
	assert.equal(git(c.source, "show", "HEAD:a.txt"), "old");
	assert.deepEqual(c.piRuns().map((r) => [real(r.cwd), r.model, r.a]).sort(), [[wt, "anthropic/claude-opus-5-5", "fixed"], [wt, "openai/gpt-6.2-astra", "fixed"]]);
});

test("after a dirty checkout aborts a fix, resending projects both adopted rounds for checks and review", async (t) => {
	const c = await setup(t, { afterFirstCheck(cwd) { fs.writeFileSync(path.join(cwd, "local.txt"), "keep me"); } });
	assert.match(c.note, /auto-review: ABORTED[^\n]*uncommitted changes/, c.note);
	assert.equal(git(c.wt, "rev-parse", "HEAD"), c.calls[0].head);
	assert.equal(git(c.source, "rev-parse", `${c.adopted()}^`), c.calls[0].head, "the fix was adopted, not projected");
	assert.equal(fs.readFileSync(path.join(c.wt, "a.txt"), "utf8"), "first");
	assert.equal(fs.readFileSync(path.join(c.wt, "local.txt"), "utf8"), "keep me");
	assert.deepEqual(c.piRuns(), []);

	const skipped = c.adopted();
	fs.unlinkSync(path.join(c.wt, "local.txt"));
	c.fake.setPlan(writeA("fixed again"));
	const sentBefore = c.sent.length;
	assert.match(await c.tool("task_send", { task_id: c.id, message: brief }), /its agy conversation continues/);
	await t.waitFor(() => assert.ok(c.sent.slice(sentBefore).some((m) => typeof m === "string" && m.includes("<task-notification"))), { timeout: 60_000 });
	assert.equal(git(c.source, "rev-parse", `${c.adopted()}^`), skipped);
	assert.equal(git(c.wt, "rev-parse", "HEAD"), c.adopted());
	assert.deepEqual(c.calls.at(-1), { cwd: real(c.wt), roots: [real(c.wt)], head: c.adopted(), status: "pass" });
	await c.tool("task", { subagent_type: "reviewer", cwd: c.wt, impl_model: "gemini-4-neon", description: "Review the retry", prompt: "Review a.txt.", files: ["a.txt"], single_reason: "One file only." });
	await t.waitFor(() => assert.deepEqual(c.piRuns().map((r) => [real(r.cwd), r.a]), [[real(c.wt), "fixed again"]]), { timeout: 60_000 });
});

test("review projection neither rewinds nor switches branches, and leaves an already projected head alone", async (t) => {
	const c = await setup(t, { first: "fixed" });
	const head = c.adopted();
	const base = git(c.wt, "rev-parse", "HEAD^");
	const info = { repoRoot: c.source, path: c.wt, branch: `xiegent/task-${c.id}`, base, cwd: c.wt };
	await assert.rejects(fastForwardReviewWorktree(info, base));
	assert.equal(git(c.wt, "rev-parse", "HEAD"), head);
	fs.writeFileSync(path.join(c.wt, "a.txt"), "local");
	await fastForwardReviewWorktree(info, head);
	git(c.wt, "switch", "-q", "-c", "other");
	await assert.rejects(fastForwardReviewWorktree(info, head), /review branch mismatch/);
	assert.equal(git(c.wt, "symbolic-ref", "--short", "HEAD"), "other");
	assert.equal(fs.readFileSync(path.join(c.wt, "a.txt"), "utf8"), "local");
});

const brief = "[목적]\nFix a.txt again.\n[범위]\na.txt only.\n[종료 조건]\nThe check passes.\n[출력 계약]\nReport the edit.";

test("task_send after review continues the same agy task and updates its review checkout", async (t) => {
	const c = await setup(t, { first: "fixed" });
	assert.match(c.note, /auto-review: PASS/);
	const before = c.adopted();
	c.fake.setPlan(writeA("fixed again"));
	const sentBefore = c.sent.length;
	assert.match(await c.tool("task_send", { task_id: c.id, message: brief }), /its agy conversation continues/);
	await t.waitFor(() => assert.ok(c.sent.slice(sentBefore).some((m) => typeof m === "string" && m.includes("<task-notification"))), { timeout: 60_000 });
	const [first, followUp] = c.fake.readLog();
	assert.equal(followUp.cwd, first.cwd);
	assert.equal(followUp.argv[followUp.argv.indexOf("--conversation") + 1], "i1");
	assert.match(followUp.stdinContent, /Fix a.txt again/);
	assert.equal(git(c.wt, "rev-parse", "HEAD"), c.adopted());
	assert.equal(git(c.wt, "rev-parse", "HEAD^"), before);
	assert.equal(fs.readFileSync(path.join(c.wt, "a.txt"), "utf8"), "fixed again");
	assert.equal(c.calls[1].status, "pass");
});

test("a pi implementer fixes failed checks in its existing session and source cwd", async (t) => {
	const c = await setup(t, { implementer: "claude-sonnet-5-5" });
	assert.match(c.note, /auto-review: PASS/, c.note);
	assert.deepEqual(c.calls.map(({ cwd, status }) => [cwd, status]), [[real(c.source), "fail"], [real(c.source), "pass"]]);
	const [first, fix, review] = c.piRuns();
	assert.equal(fix.pid, first.pid);
	assert.match(fix.prompt, /deterministic checks failed/);
	assert.equal(review.a, "fixed");
	const [peer] = c.fake.readLog();
	assert.equal(real(peer.cwd), real(c.source));
	assert.ok(!peer.argv.includes("--mode"), "agy peer is read-only");
	assert.equal(fs.existsSync(c.wt), false);
});

test("lead intervention in checks continues the bound implementer and checks its adopted fix", async (t) => {
	const c = await setup(t, { afterFirstCheck: (_, { send }) => send() });
	assert.match(c.note, /auto-review: PASS/, c.note);
	const [first, fix] = c.fake.readLog();
	assert.equal(fix.cwd, first.cwd);
	assert.equal(fix.argv[fix.argv.indexOf("--conversation") + 1], "i1");
	assert.match(fix.stdinContent, /Fix a.txt again/);
	assert.equal(git(c.wt, "rev-parse", "HEAD"), c.adopted());
});

test("the escalation reports why the lease barrier refused the agy fix", async (t) => {
	const c = await setup(t, { afterFirstCheck(cwd) {
		const lock = path.join(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"), "xiegent-lifecycle.lock");
		fs.writeFileSync(lock, "held", { flag: "wx" });
		t.after(() => fs.unlinkSync(lock));
	} });
	assert.match(c.note, /auto-review: ESCALATED \(session restore failed[\s\S]*worktree activation held \(lifecycle-lock-busy\)/, c.note);
	assert.equal(c.fake.readLog().length, 1);
});

test("a closed agy implementer escalates with only the first line of the refusal, not a repeated previous answer", async (t) => {
	const c = await setup(t, {
		firstResponse: "first <answer> & details\nsecond line",
		afterFirstCheck: (_, { close }) => close(),
	});
	assert.match(c.note, /auto-review: ESCALATED \(session restore failed[\s\S]*is closed/, c.note);
	assert.equal((c.note.match(/is closed/g) ?? []).length, 1, c.note);
	assert.doesNotMatch(c.note, /Previous answer/, c.note);
	assert.equal(c.fake.readLog().length, 1);
});

test("reload loses the binding: failed checks escalate without another spawn", async (t) => {
	const c = await setup(t, { afterFirstCheck: (_, { reload }) => reload() });
	assert.match(c.note, /auto-review: ESCALATED \(session restore failed/, c.note);
	assert.equal(c.fake.readLog().length, 1);
	assert.equal(c.fake.readState().i1, 1);
	assert.equal(git(c.wt, "rev-parse", "HEAD"), c.calls[0].head);
	assert.deepEqual(c.piRuns(), []);
});

test("a failed agy fix leaves the review head untouched and never switches conversation or model", async (t) => {
	const c = await setup(t, { nextPlan: { status: "ERROR", stderr: "429 Too Many Requests" } });
	assert.match(c.note, /auto-review: ABORTED[^\n]*agy resume failed/, c.note);
	assert.equal(c.fake.readLog().length, 2);
	assert.equal(c.fake.readState().i1, 2);
	assert.equal(c.adopted(), c.calls[0].head);
	assert.equal(git(c.wt, "rev-parse", "HEAD"), c.adopted());
	assert.deepEqual(c.piRuns(), []);
});

test("no new adoption skips fast-forward even if the review worktree is dirty", async (t) => {
	const c = await setup(t, { nextPlan: {}, afterFirstCheck(cwd) { fs.writeFileSync(path.join(cwd, "local.txt"), "keep"); } });
	assert.match(c.note, /auto-review: FAIL \(checks failed 2\/2\)/, c.note);
	assert.equal(c.fake.readState().i1, 2);
	assert.equal(c.adopted(), c.calls[0].head);
	assert.equal(git(c.wt, "rev-parse", "HEAD"), c.adopted());
	assert.equal(fs.readFileSync(path.join(c.wt, "local.txt"), "utf8"), "keep");
});
