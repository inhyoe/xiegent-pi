// Balanced spec 2026-12-06, Requirement 2 (W5b-2): a role child's agy attempt inside a file scope runs as a write child in
// a clone, through the real `task` tool. The pass-list is read again at the spawn; a refusal spawns no agy. No model runs:
// agy is the fake of tests/fake-agy-write.mjs and pi is a fake script on process.argv[1].
import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { agyTableIdOf, isAgyWriteAttempt, planAgyWrite, repoRelativeFiles } from "../extensions/xiegent-task/agy-write-route.ts";
import { makeFakeAgyWrite } from "./fake-agy-write.mjs";
import { tmpDir } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off";
delete process.env.PI_TASK_DEPTH;

// The tuple and plugin fixture of tests/agy-write-policy.test.mjs: its combo is the real write argv's (agy-write-policy).
const key = {
	platform: { os: "win32", arch: "x64", build: "26100.9974" }, agyVersion: "1.5.21",
	combo: "2cf0ac00c4f3266477f155b0be2402a98e9a54d9415a9d0d6c94081875c57a40",
	envPolicy: { envAllowVersion: 1, hooks: "238f914f38b81c2061901b19cfc6935dd5ef5064bf1ebf4d31d937d1d1452b5a" },
};
const pass = { version: 1, entries: [key] };
function policyDeps() {
	const pluginDir = tmpDir("xg-agy-write-route-plugin-");
	fs.mkdirSync(path.join(pluginDir, "hooks", "lib"), { recursive: true });
	for (const [file, value] of [["hooks/lib/common.mjs", "lib"], ["hooks/gate.mjs", "gate"], ["hooks.json", "{}"]]) fs.writeFileSync(path.join(pluginDir, file), value);
	const bin = path.join(pluginDir, "fake-agy");
	return { pluginDir, resolveBin: () => ({ command: bin, prefix: [], bin }), platform: () => key.platform, runVersion: () => "1.5.21\r\n" };
}

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
	encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
}).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, what, ms = 30_000) => {
	for (const end = Date.now() + ms; !cond(); await sleep(50)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};

const tmp = tmpDir("xg-agy-write-route-");
// pi children of the fallback chain: a fake that records its model and answers once.
const piLog = path.join(tmp, "pi-spawns.log");
const fakePi = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(fakePi, [
	'import fs from "node:fs";',
	"const at = (flag) => { const i = process.argv.indexOf(flag); return i < 0 ? null : process.argv[i + 1]; };",
	'const sdir = at("--session-dir"); const sid = at("--session-id");',
	'if (sdir && sid) { fs.mkdirSync(sdir, { recursive: true }); fs.writeFileSync(sdir + "/" + sid + ".jsonl", "{}"); }',
	`fs.appendFileSync(${JSON.stringify(piLog)}, JSON.stringify({ model: at("--model") }) + "\\n");`,
	'const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
	'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
	'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
	"",
].join("\n"));
const piSpawns = () => (fs.existsSync(piLog) ? fs.readFileSync(piLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

// Backend tries Neon only; the configured pi fallback (xiegent-task.json) comes after it.
const tablePath = path.join(tmp, "role-model-table.json");
const table = JSON.parse(fs.readFileSync(new URL("./fixtures/role-model-table.before-opus-fable.json", import.meta.url), "utf8"));
table.roles.backend = { ...table.roles.backend, hard: ["gemini-4-neon"], other: ["gemini-4-neon"] };
fs.writeFileSync(tablePath, JSON.stringify(table));
const agentDir = process.env.PI_CODING_AGENT_DIR;
fs.mkdirSync(agentDir, { recursive: true });
fs.copyFileSync(new URL("../config/xiegent-task.json", import.meta.url), path.join(agentDir, "xiegent-task.json"));

let seq = 0;
async function runBackend({ policy, files = ["a.txt"], plan }) {
	const dir = path.join(tmp, `case-${++seq}`);
	const source = path.join(dir, "src");
	fs.mkdirSync(source, { recursive: true });
	git(source, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(source, "a.txt"), "old\n");
	git(source, "add", "-A");
	git(source, "commit", "-q", "-m", "base");
	const head = git(source, "rev-parse", "HEAD");
	const root = path.join(dir, "clones");
	const fake = makeFakeAgyWrite(path.join(dir, "fake-agy"));
	if (plan) fake.setPlan(plan);
	const logs = [], tools = {};
	const { default: factory } = await import("../extensions/xiegent-task/index.ts");
	{
		factory({ on() {}, registerCommand() {}, registerMessageRenderer() {}, registerTool(t) { tools[t.name] = t; }, sendMessage: async () => {} }, {
			autoReview: false,
			codegraphOpts: { baseEnv: { ...process.env, XIEGENT_AGY_BIN: fake.bin } },
			agyWritePolicy: policy,
			agyCloneRoot: root,
			roleRouting: { env: {}, tablePath, userTablePath: path.join(dir, "no-owner-table.json"), log: (l) => logs.push(l) },
		});
		const ctx = { cwd: source, hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, modelRegistry: {
			find: (p, id) => (p === "anthropic" && id ? { provider: p, id } : undefined), hasConfiguredAuth: () => true, isUsingOAuth: () => true,
		} };
		const before = piSpawns().length;
		await tools.task.execute("call", { subagent_type: "backend", description: "edit a", prompt: "Change a.txt to new.", files,
			single_reason: "One file only, no independent second part." }, undefined, undefined, ctx);
		return { source, head, root, fake, logs, piBefore: before };
	}
}
// A pi child spawns `process.argv[1]`: it stays the fake for the whole file, since a fallback child starts after execute returns.
const prevArgv1 = process.argv[1];
process.argv[1] = fakePi;
process.on("exit", () => { process.argv[1] = prevArgv1; });
const agyRefs = (source) => git(source, "for-each-ref", "--format=%(refname) %(objectname)", "refs/xiegent/agy").split("\n").filter(Boolean);

test("2-1 via the task tool: a backend agy attempt with a file scope edits a clone and lands in refs/xiegent/agy/<task>", async () => {
	const { source, head, root, fake, logs } = await runBackend({ policy: { list: pass, deps: policyDeps() }, plan: { actions: [{ write: { path: "a.txt", content: "new\n" } }], response: "changed a.txt" } });
	await until(() => agyRefs(source).length === 1, "the adopted ref");
	const [log] = fake.readLog();
	assert.equal(path.dirname(path.dirname(log.cwd)), root, "agy ran in a clone under the clone root");
	assert.ok(log.argv.includes("accept-edits"));
	const [refLine] = agyRefs(source);
	const [ref, oid] = refLine.split(" ");
	assert.match(ref, /^refs\/xiegent\/agy\/t\d+-[0-9a-f]{8}$/);
	assert.equal(git(source, "show", `${oid}:a.txt`), "new");
	assert.equal(git(source, "rev-parse", `${oid}^`), head);
	assert.equal(git(source, "rev-parse", "HEAD"), head, "the live branch did not move");
	assert.equal(fs.readFileSync(path.join(source, "a.txt"), "utf8"), "old\n", "the source work tree is untouched");
	assert.ok(logs.some((l) => /^agy-write: agy\/gemini-4-neon-medium runs in clone t\d+-[0-9a-f]{8}$/.test(l)), logs.join("\n"));
	await sleep(300);
});

test("a pass-list that no longer admits the model at the spawn starts no agy, and the pi fallback runs instead", async () => {
	let reads = 0;
	const policy = { deps: policyDeps(), get list() { return reads++ === 0 ? pass : { version: 1, entries: [] }; } };
	const { source, fake, logs, piBefore } = await runBackend({ policy, plan: { actions: [{ write: { path: "a.txt", content: "new\n" } }] } });
	await until(() => piSpawns().length > piBefore, "the pi fallback child");
	assert.equal(piSpawns().at(-1).model, "anthropic/claude-sonnet-5-6");
	assert.deepEqual(fake.readLog(), [], "no agy spawn after the refusal");
	assert.deepEqual(agyRefs(source), []);
	assert.ok(logs.some((l) => l === "agy-write: agy/gemini-4-neon-medium not started: agy-write-not-enabled (empty pass list)"), logs.join("\n"));
	await sleep(300);
});

test("only a role child that may edit inside a file scope is a write attempt", () => {
	const base = { label: "x", target: "agent:backend", prompt: "p", systemPrompt: "", tools: ["read", "edit"], cwd: "/r", timeoutMs: 1, files: ["/r/a"], limitRoute: { role: "backend", candidates: [] } };
	assert.equal(isAgyWriteAttempt(base), true);
	for (const over of [{ limitRoute: undefined }, { target: "agent:reviewer" }, { tools: ["read", "bash"] }, { files: [] }, { files: undefined }]) {
		assert.equal(isAgyWriteAttempt({ ...base, ...over }), false, JSON.stringify(over));
	}
});

test("the model maps to an admitted table id only by its ref, bare or with an effort suffix", () => {
	const models = { "gemini-4-neon": { pi: { ref: "agy/gemini-4-neon" } }, x: { pi: { ref: "anthropic/x" } } };
	const allow = ["gemini-4-neon", "x"];
	assert.equal(agyTableIdOf(models, allow, "agy/gemini-4-neon-medium"), "gemini-4-neon");
	assert.equal(agyTableIdOf(models, allow, "agy/gemini-4-neon"), "gemini-4-neon");
	for (const ref of ["agy/gemini-4-neon-flash", "agy/gemini-4-neon-medium-x", "agy/gemini-4", "anthropic/x"]) assert.equal(agyTableIdOf(models, allow, ref), undefined, ref);
	assert.equal(agyTableIdOf(models, [], "agy/gemini-4-neon-medium"), undefined);
	assert.equal(agyTableIdOf({ __proto__: { evil: { pi: { ref: "agy/evil" } } } }, ["evil"], "agy/evil"), undefined);
});

test("scope entries become repository-relative paths; the top itself or a path outside refuses", () => {
	const top = fs.realpathSync.native(tmpDir("xg-agy-write-top-"));
	fs.mkdirSync(path.join(top, "src"));
	assert.deepEqual(repoRelativeFiles([path.join(top, "src", "new.ts"), `${path.join(top, "src")}/`], top), ["src/new.ts", "src/"]);
	for (const files of [[top], [path.dirname(top)], [path.join(top, "..", "other")], [""], [`${top}\0x`]]) assert.equal(repoRelativeFiles(files, top), undefined, JSON.stringify(files));
});

test("scope uses the actual directory, including links and filesystem casing", () => {
	const base = fs.realpathSync.native(tmpDir("xg-agy-write-scope-"));
	const top = path.join(base, "repo");
	fs.mkdirSync(top);
	const outside = path.join(base, "outside");
	fs.mkdirSync(outside);
	const link = path.join(top, "linked");
	fs.symlinkSync(outside, link, "junction");
	const file = path.join(link, "new.ts");
	assert.equal(repoRelativeFiles([file], top), undefined);
	fs.renameSync(outside, path.join(base, "moved"));
	assert.equal(repoRelativeFiles([file], top), undefined, "a missing link target is not a new directory");
	fs.writeFileSync(path.join(top, "leaf"), "x");
	assert.equal(repoRelativeFiles([path.join(top, "leaf", "new.ts")], top), undefined);
	const otherCase = path.join(base, "REPO");
	if (fs.existsSync(otherCase)) {
		assert.deepEqual(repoRelativeFiles([path.join(otherCase, "new.ts")], top), ["new.ts"]);
	} else {
		fs.mkdirSync(otherCase);
		assert.equal(repoRelativeFiles([path.join(otherCase, "new.ts")], top), undefined);
	}
	if (process.platform === "win32") assert.deepEqual(repoRelativeFiles([`${top}/new\\dir\\`], top), ["new/dir/"]);
});

test("no file scope differs from a denied pass-list before consulting the repository", async () => {
	const opts = { models: {}, allow: [], runGit: async () => assert.fail("unneeded repository lookup") };
	for (const files of [undefined, []]) {
		assert.deepEqual(await planAgyWrite({ ...opts, spec: { files } }), { ok: false, reason: "agy-no-write-scope" });
	}
	assert.deepEqual(await planAgyWrite({ ...opts, spec: { files: ["a.ts"] } }), { ok: false, reason: "agy-write-not-enabled" });
});

test("planning the same task twice assigns separate ref names", async () => {
	const top = fs.realpathSync.native(tmpDir("xg-agy-write-id-"));
	const opts = { spec: { cwd: top, files: [path.join(top, "new.ts")], model: "agy/test" }, taskId: "t1",
		models: { test: { pi: { ref: "agy/test" } } }, allow: ["test"], runGit: async () => `${top}\n` };
	const names = [];
	for (let i = 0; i < 2; i++) {
		const plan = await planAgyWrite(opts);
		assert.equal(plan.ok, true);
		assert.match(plan.target.taskId, /^t1-[0-9a-f]{8}$/);
		names.push(plan.target.taskId);
	}
	assert.notEqual(names[0], names[1]);
});
