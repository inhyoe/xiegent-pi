// Balanced spec 2026-12-06, Requirement 3 through the real `task` tools (W6c-1): a finished agy write task is continued with
// task_send in its own agy conversation (`--conversation`) and clone, from the host's adopted head; a closed task or a
// failed continuation never starts a new conversation or another model. No model runs: agy is tests/fake-agy-write.mjs.
import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { agyBindingMismatch, agyFollowUpSpec, createAgyBindingStore, makeAgyBinding } from "../extensions/xiegent-task/agy-bindings.ts";
import { makeFakeAgyWrite } from "./fake-agy-write.mjs";
import { tmpDir } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off";
delete process.env.PI_TASK_DEPTH;

const key = {
	platform: { os: "win32", arch: "x64", build: "26100.9974" }, agyVersion: "1.5.21",
	combo: "2cf0ac00c4f3266477f155b0be2402a98e9a54d9415a9d0d6c94081875c57a40",
	envPolicy: { envAllowVersion: 1, hooks: "238f914f38b81c2061901b19cfc6935dd5ef5064bf1ebf4d31d937d1d1452b5a" },
};
const pass = { version: 1, entries: [key] };
function policyDeps() {
	const pluginDir = tmpDir("xg-agy-resume-plugin-");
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
	for (const end = Date.now() + ms; !(await cond()); await sleep(50)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};
const text = (r) => r.content.map((c) => c.text).join("\n");
const brief = (goal) => `[목적]\n${goal}\n[범위]\na.txt만 고친다.\n[종료 조건]\n고치면 끝낸다.\n[출력 계약]\n한 줄로 보고한다.`;

const tmp = tmpDir("xg-agy-resume-task-");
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
const piSpawns = () => (fs.existsSync(piLog) ? fs.readFileSync(piLog, "utf8").split("\n").filter(Boolean).length : 0);
const prevArgv1 = process.argv[1];
process.argv[1] = fakePi;
process.on("exit", () => { process.argv[1] = prevArgv1; });

const tablePath = path.join(tmp, "role-model-table.json");
const table = JSON.parse(fs.readFileSync(new URL("./fixtures/role-model-table.before-opus-fable.json", import.meta.url), "utf8"));
table.roles.backend = { ...table.roles.backend, hard: ["gemini-4-neon"], other: ["gemini-4-neon"] };
fs.writeFileSync(tablePath, JSON.stringify(table));
const agentDir = process.env.PI_CODING_AGENT_DIR;
fs.mkdirSync(agentDir, { recursive: true });
fs.copyFileSync(new URL("../config/xiegent-task.json", import.meta.url), path.join(agentDir, "xiegent-task.json"));

let seq = 0;
/** One extension instance and a source repository; `start` runs a backend task and waits until it finished. */
async function setup() {
	const dir = path.join(tmp, `case-${++seq}`);
	const source = path.join(dir, "src");
	fs.mkdirSync(source, { recursive: true });
	git(source, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(source, "a.txt"), "old\n");
	git(source, "add", "-A");
	git(source, "commit", "-q", "-m", "base");
	const head = git(source, "rev-parse", "HEAD");
	const fake = makeFakeAgyWrite(path.join(dir, "fake-agy"));
	const logs = [];
	const deps = {
		autoReview: false,
		codegraphOpts: { baseEnv: { ...process.env, XIEGENT_AGY_BIN: fake.bin } },
		agyWritePolicy: { list: pass, deps: policyDeps() },
		agyCloneRoot: path.join(dir, "clones"),
		roleRouting: { env: {}, tablePath, userTablePath: path.join(dir, "no-owner-table.json"), log: (l) => logs.push(l) },
	};
	/** One extension instance; a fresh module copy stands for the new instance /reload loads. */
	const instance = async (copy) => {
		const tools = {}, handlers = {};
		const { default: factory } = await import(`../extensions/xiegent-task/index.ts${copy ? `?reload=${copy}` : ""}`);
		factory({ on: (e, h) => ((handlers[e] ??= []).push(h), () => {}), registerCommand() {}, registerMessageRenderer() {}, registerTool(t) { tools[t.name] = t; }, sendMessage: async () => {} }, deps);
		return { tools, fire: (e, event) => Promise.all((handlers[e] ?? []).map((h) => h(event, ctx))) };
	};
	const first = await instance();
	const tools = first.tools;
	const ctx = { cwd: source, hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, modelRegistry: {
		find: (p, id) => (p === "anthropic" && id ? { provider: p, id } : undefined), hasConfiguredAuth: () => true, isUsingOAuth: () => true,
	} };
	const status = async (id) => /status=(\w+)/.exec(text(await tools.task_output.execute("o", { task_id: id }, undefined, undefined, ctx)))?.[1];
	const settled = (id, want = "completed") => until(async () => (await status(id)) === want, `${id} ${want}`);
	const start = async () => {
		const r = await tools.task.execute("call", { subagent_type: "backend", description: "edit a", prompt: "Change a.txt.", files: ["a.txt"],
			single_reason: "One file only, no independent second part." }, undefined, undefined, ctx);
		const id = /\b(t\d+)\b/.exec(text(r))?.[1];
		assert.ok(id, text(r));
		await settled(id);
		return id;
	};
	const send = async (id, message) => text(await tools.task_send.execute("s", { task_id: id, message }, undefined, undefined, ctx));
	const refs = () => git(source, "for-each-ref", "--format=%(objectname)", "refs/xiegent/agy").split("\n").filter(Boolean);
	/** /reload: the running instance hands its tasks over and a new module copy adopts them. */
	const reload = async () => {
		await first.fire("session_shutdown", { reason: "reload" });
		const next = await instance(seq);
		await next.fire("session_start", { reason: "reload" });
		return next.tools;
	};
	return { source, head, fake, logs, tools, ctx, start, send, settled, status, refs, reload };
}

test("3-1 via task_send: a finished agy write task continues its conversation in the same clone from the adopted head", async () => {
	const { source, head, fake, logs, start, send, settled, refs } = await setup();
	fake.setPlan({ conversationId: "c1", actions: [{ write: { path: "a.txt", content: "one\n" } }], response: "round 1" });
	const id = await start();
	const [h1] = refs();
	assert.ok(h1, "round 1 adopted");
	fake.setPlan({ actions: [{ write: { path: "a.txt", content: "two\n" } }], response: "round 2" });
	assert.match(await send(id, brief("a.txt를 two로 바꾼다.")), /^Follow-up started on t\d+ \(its agy conversation continues\)\.$/);
	await settled(id);
	const [first, second] = fake.readLog();
	assert.equal(second.argv.filter((a) => a === "--conversation").length, 1);
	assert.equal(second.argv[second.argv.indexOf("--conversation") + 1], "c1");
	assert.equal(second.cwd, first.cwd, "the same clone");
	assert.equal(fake.readState().c1, 2, "the same agy conversation took a second turn");
	const [h2] = refs();
	assert.equal(git(source, "rev-parse", `${h2}^`), h1, "round 2 is based on round 1's adopted head");
	assert.equal(git(source, "show", `${h2}:a.txt`), "two");
	assert.equal(git(source, "rev-parse", "HEAD"), head, "the live branch did not move");
	assert.ok(logs.some((l) => /^agy-write: agy\/gemini-4-neon-medium continues its conversation in clone t\d+-[0-9a-f]{8}$/.test(l)), logs.join("\n"));
});

test("a closed agy task cannot be continued: no spawn, the closed-task answer", async () => {
	const { fake, tools, ctx, start, send } = await setup();
	fake.setPlan({ conversationId: "c1", actions: [{ write: { path: "a.txt", content: "one\n" } }] });
	const id = await start();
	await tools.task_close.execute("c", { task_id: id }, undefined, undefined, ctx);
	assert.match(await send(id, brief("다시 고친다.")), /is closed; it cannot be continued/);
	await sleep(500);
	assert.equal(fake.readLog().length, 1);
});

test("an init id already owned by another task cannot continue the second task", async () => {
	const { fake, start, send } = await setup();
	fake.setPlan({ conversationId: "c1" });
	const first = await start();
	const second = await start();
	assert.notEqual(first, second);
	assert.match(await send(second, brief("다시 고친다.")), /is closed; it cannot be continued/);
	assert.equal(fake.readLog().length, 2);
});

test("closing all idle tasks also wins over a pending agy send", async () => {
	const { fake, tools, ctx, start, send } = await setup();
	fake.setPlan({ conversationId: "c1" });
	const id = await start();
	const sending = send(id, brief("다시 고친다.")); // task_send is awaiting its lease
	assert.equal(text(await tools.task_close.execute("c", { task_id: "all" }, undefined, undefined, ctx)), `Closed: ${id}`);
	assert.match(await sending, /is closed; it cannot be continued/);
	assert.match(await send(id, "closed"), /is closed; it cannot be continued/);
	assert.equal(fake.readLog().length, 1);
});

test("task_send checks the role's current model order, not just the model's global write permission", async () => {
	const { fake, tools, ctx, start, send, settled, refs } = await setup();
	fake.setPlan({ conversationId: "c1", actions: [{ write: { path: "a.txt", content: "one\n" } }] });
	const id = await start();
	const before = refs();
	const revoked = structuredClone(table);
	revoked.roles.backend.other = ["gpt-6.2-astra"];
	try {
		fs.writeFileSync(tablePath, JSON.stringify(revoked));
		await send(id, brief("다시 고친다."));
		await settled(id, "error");
		assert.match(text(await tools.task_output.execute("o", { task_id: id }, undefined, undefined, ctx)), /agy resume failed/);
		assert.equal(fake.readLog().length, 1);
		assert.deepEqual(refs(), before);
	} finally { fs.writeFileSync(tablePath, JSON.stringify(table)); }
});

test("a failed continuation stays failed on the agy model: no other model, no new conversation", async () => {
	const { fake, start, send, settled, refs } = await setup();
	fake.setPlan({ conversationId: "c1", actions: [{ write: { path: "a.txt", content: "one\n" } }] });
	const id = await start();
	const [h1] = refs();
	const before = piSpawns();
	fake.setPlan({ status: "ERROR", stderr: "429 Too Many Requests" });
	await send(id, brief("다시 고친다."));
	await settled(id, "error");
	await sleep(500);
	assert.equal(piSpawns(), before, "no pi model took over the conversation");
	assert.equal(fake.readLog().length, 2);
	assert.deepEqual(refs(), [h1], "nothing new adopted");
});

test("a follow-up whose scope now resolves elsewhere (its folder became a junction) is refused before spawn", async () => {
	const { source, fake, tools, ctx, send, settled, refs } = await setup();
	for (const d of ["d", "e"]) { fs.mkdirSync(path.join(source, d)); fs.writeFileSync(path.join(source, d, "a.txt"), `${d}\n`); }
	git(source, "add", "-A");
	git(source, "commit", "-q", "-m", "d and e");
	fake.setPlan({ conversationId: "c1", actions: [{ write: { path: "d/a.txt", content: "one\n" } }] });
	const r = await tools.task.execute("call", { subagent_type: "backend", description: "edit d", prompt: "Change d/a.txt.", files: ["d/a.txt"],
		single_reason: "One file only, no independent second part." }, undefined, undefined, ctx);
	const id = /\b(t\d+)\b/.exec(text(r))?.[1];
	await settled(id);
	const before = refs();
	assert.equal(before.length, 1, "round 1 adopted");
	// d now leads to e: the bound spec's d/a.txt resolves to e/a.txt, a file the first round never had in scope.
	fs.rmSync(path.join(source, "d"), { recursive: true, force: true });
	fs.symlinkSync(path.join(source, "e"), path.join(source, "d"), "junction");
	await send(id, brief("d/a.txt를 다시 고친다."));
	await settled(id, "error");
	assert.match(text(await tools.task_output.execute("o", { task_id: id }, undefined, undefined, ctx)), /agy resume failed: write scope differs from bound round/);
	assert.equal(fake.readLog().length, 1, "no agy spawn for the changed scope");
	assert.deepEqual(refs(), before);
});

test("after /reload, task_close on a running agy write task the new instance adopted cancels it", async () => {
	const { fake, tools, ctx, refs, reload } = await setup();
	fake.setPlan({ conversationId: "c1", delayMs: 30_000, actions: [{ write: { path: "a.txt", content: "one\n" } }] });
	const r = await tools.task.execute("call", { subagent_type: "backend", description: "edit a", prompt: "Change a.txt.", files: ["a.txt"],
		single_reason: "One file only, no independent second part." }, undefined, undefined, ctx);
	const id = /\b(t\d+)\b/.exec(text(r))?.[1];
	await until(() => fake.readLog().length === 1, "agy started");
	const next = await reload();
	assert.match(text(await next.task_close.execute("c", { task_id: id }, undefined, undefined, ctx)), new RegExp(`^Cancelled: ${id}$`));
	await until(async () => /status=cancelled/.test(text(await next.task_output.execute("o", { task_id: id }, undefined, undefined, ctx))), `${id} cancelled`);
	assert.deepEqual(refs(), [], "nothing adopted from the cancelled run");
});

const storeSpec = { target: "agent:backend", model: "agy/gemini-4-neon-medium", limitRoute: { role: "backend" } };
const round = (id, conversation) => ({
	state: { id, status: "completed", agyConversation: conversation }, spec: storeSpec,
	target: { taskId: `${id}-0011aabb`, source: "/r", files: ["a"] }, headOid: "a".repeat(40), retired: false,
});

test("the binding store records a completed write, but not a conversation owned by another task", () => {
	const store = createAgyBindingStore();
	const first = round("t1", "c1"), second = round("t2", "c1");
	for (const result of [first, second]) {
		store.beginWrite(result.state);
		store.recordResult(result);
	}
	assert.equal(store.get("t1")?.conversation, "c1");
	assert.equal(store.get("t2"), undefined);
});

test("the binding store ignores inactive, cancelled, aborted, retired and unidentified write results", () => {
	for (const reason of ["inactive", "cancelled", "aborted", "retired", "no id"]) {
		const store = createAgyBindingStore(), result = round("t1", "c1");
		if (reason !== "inactive") store.beginWrite(result.state);
		if (reason === "cancelled") result.state.status = "cancelled";
		if (reason === "aborted") result.signal = AbortSignal.abort();
		if (reason === "retired") result.retired = true;
		if (reason === "no id") delete result.state.id;
		store.recordResult(result);
		assert.equal(store.get(result.state.id), undefined, reason);
		const next = round("t2", "c1");
		store.beginWrite(next.state);
		store.recordResult(next);
		assert.equal(store.get("t2")?.conversation, "c1", reason);
	}
});

test("the binding store rejects a pending continuation and a late result after close, even when the id is reused", () => {
	const store = createAgyBindingStore(), first = round("t1", "c1");
	store.beginWrite(first.state);
	store.recordResult(first);
	const binding = store.get("t1");
	const next = round("t1", "c1");
	store.expectContinuation(next.state, binding);
	assert.equal(store.continuationFor(next.state), binding);
	store.beginWrite(next.state);
	store.close("t1", next.state);
	store.recordResult(next);
	assert.equal(store.get("t1"), undefined);
	const replacement = round("t1", "c2");
	store.beginWrite(replacement.state);
	store.recordResult(replacement);
	assert.equal(store.get("t1")?.conversation, "c2");
	assert.equal(store.continuationFor(next.state), "stale");
});

test("the binding store is instance-local and clears every bound id after notifying the idle closer", () => {
	const store = createAgyBindingStore();
	for (const id of ["t2", "t1"]) {
		const result = round(id, `c${id}`);
		store.beginWrite(result.state);
		store.recordResult(result);
	}
	assert.equal(createAgyBindingStore().get("t2"), undefined);
	const closed = [];
	store.clear(id => closed.push([id, store.get(id)?.conversation]));
	assert.deepEqual(closed, [["t2", "ct2"], ["t1", "ct1"]]);
	assert.equal(store.get("t2"), undefined);
	assert.equal(store.get("t1"), undefined);
});

test("a binding fits only its role, agy model and source; the follow-up keeps that model alone", () => {
	const spec = { label: "x", target: "agent:backend", prompt: "p", systemPrompt: "", tools: ["edit"], cwd: "/r", timeoutMs: 1, model: "agy/gemini-4-neon-medium", fallback: ["anthropic/claude-sonnet-5-5"],
		files: ["/r/a"], limitRoute: { role: "backend", candidates: [{ model: "agy/gemini-4-neon-medium" }, { model: "anthropic/claude-sonnet-5-5" }], fallback: [{ model: "openai/gpt" }] } };
	const b = makeAgyBinding({ conversation: "c1", cloneTaskId: "t1-0011aabb", headOid: "a".repeat(40), source: "/r", files: ["a"], target: "agent:backend", model: spec.model, spec });
	assert.ok(b);
	assert.equal(agyBindingMismatch(b, spec, "/r", ["a"]), undefined);
	assert.match(agyBindingMismatch(b, { ...spec, target: "agent:frontend" }, "/r", ["a"]), /role differs/);
	assert.match(agyBindingMismatch(b, { ...spec, model: "agy/claude-opus-5-5-high" }, "/r", ["a"]), /not the bound agy model/);
	assert.match(agyBindingMismatch(b, spec, "/other", ["a"]), /different repository/);
	for (const files of [["b"], ["a", "b"], []]) assert.match(agyBindingMismatch(b, spec, "/r", files), /write scope differs from bound round/, JSON.stringify(files));
	const multi = makeAgyBinding({ ...b, files: ["a", "src/"] });
	assert.ok(multi);
	assert.equal(agyBindingMismatch(multi, spec, "/r", ["src/", "a"]), undefined);
	for (const files of [["a", "src"], ["A", "src/"], ["a", "a"]]) assert.match(agyBindingMismatch(multi, spec, "/r", files), /write scope differs from bound round/);
	assert.match(agyBindingMismatch(b, spec, "/r", ["a", "a"]), /write scope differs from bound round/);
	const f = agyFollowUpSpec(b, "next");
	assert.equal(f.prompt, "next");
	assert.equal(f.model, "agy/gemini-4-neon-medium");
	assert.deepEqual(f.fallback, []);
	assert.deepEqual(f.limitRoute, { role: "backend", candidates: [{ model: "agy/gemini-4-neon-medium" }], fallback: [] });
	for (const bad of [{ conversation: "-c1" }, { headOid: "HEAD" }, { model: "anthropic/x" }, { model: "agy/" }, { target: "agent:reviewer" }, { cloneTaskId: "" }, { files: [] }, { files: [""] }, { files: undefined },
		{ target: "agent:reviewer", spec: { ...spec, target: "agent:reviewer", limitRoute: { ...spec.limitRoute, role: "reviewer" } } }]) assert.equal(makeAgyBinding({ ...b, ...bad }), undefined, JSON.stringify(bad));
});
