// Reflection controller tests: triggers, input building, hashes, failures,
// shutdown, summary, and nearCap. Fakes only; no store or child.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import xiegentMemory, { autoApplyBatch } from "../extensions/xiegent-memory/index.ts";
import { createReflector, toConversation } from "../extensions/xiegent-memory/reflect.ts";
import { applyBatch, ensureRepo, fileHashes, memoryHome, readRules, relPath, serializeRules } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

async function waitFor(fn, timeout = 2000) {
	const t0 = Date.now();
	for (;;) {
		if (fn()) return;
		if (Date.now() - t0 > timeout) throw new Error("waitFor timed out");
		await new Promise((r) => setTimeout(r, 5));
	}
}

function makeFake(overrides = {}) {
	const calls = {
		buildPrompt: [],
		run: [],
		parse: [],
		mask: [],
		readRules: [],
		listNotes: 0,
		relPath: [],
		hashes: [],
		applyBatch: [],
		notify: [],
		appendLog: [],
	};
	const order = [];
	const fake = {
		calls,
		order,
		buildPrompt(input) {
			calls.buildPrompt.push(input);
			order.push("buildPrompt");
			return overrides.buildPrompt ? overrides.buildPrompt(input) : "PROMPT";
		},
		async run(prompt, signal) {
			calls.run.push({ prompt, signal });
			order.push("run");
			if (overrides.run) return overrides.run(prompt, signal);
			return "[]";
		},
		parse(text) {
			calls.parse.push(text);
			order.push("parse");
			if (overrides.parse) return overrides.parse(text);
			return [];
		},
		mask(text) {
			calls.mask.push(text);
			if (overrides.mask) return overrides.mask(text);
			return text;
		},
		readRules(scope) {
			calls.readRules.push(scope);
			if (overrides.readRules) return overrides.readRules(scope);
			return "";
		},
		listNotes() {
			calls.listNotes += 1;
			if (overrides.listNotes) return overrides.listNotes();
			return [];
		},
		relPath(scope, target) {
			calls.relPath.push([scope, target]);
			if (overrides.relPath) return overrides.relPath(scope, target);
			return `${scope}/${target}`;
		},
		hashes(rels) {
			calls.hashes.push([...rels]);
			order.push("hashes");
			if (overrides.hashes) return overrides.hashes(rels);
			const o = {};
			for (const r of rels) o[r] = "h";
			return o;
		},
		async applyBatch(items, expect, message) {
			calls.applyBatch.push({ items, expect, message });
			order.push("applyBatch");
			if (overrides.applyBatch) return overrides.applyBatch(items, expect, message);
			return { commit: "abc", files: [] };
		},
		notify(line) {
			calls.notify.push(line);
			order.push(`notify:${line}`);
		},
		appendLog(line) {
			calls.appendLog.push(line);
			order.push("appendLog");
			if (overrides.appendLog) return overrides.appendLog(line);
		},
		home: overrides.home ?? "/tmp/mem-home",
	};
	return fake;
}

// ---------------------------------------------------------------- R5: protected rules lines
const PROTECTED = "- 한국어로 답한다 (2026-11-09 사용자 지시).";

function git(home, ...args) {
	return execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
		{ cwd: home, encoding: "utf8" },
	).trim();
}

/** A temporary memory repo holding the protected line in global/rules:all. */
async function protectedHome() {
	const home = tmpDir("xmem-reflect-protect-");
	process.env.XIEGENT_MEMORY_HOME = home;
	ensureRepo(memoryHome());
	const cwd = home;
	await applyBatch(home, [{ scope: "global", target: "rules:all", action: "add", text: PROTECTED, cwd }]);
	return { home, cwd };
}

const U = (text) => ({ role: "user", text });
const A = (text) => ({ role: "assistant", text });
const T = (text, isError = false) => ({ role: "tool", text, ...(isError ? { isError: true } : {}) });

test("R5: a reflection batch removing a protected rules line fails and leaves the file alone", async () => {
	const { home, cwd } = await protectedHome();
	const before = readRules(home, "global", cwd);
	const head0 = git(home, "rev-parse", "HEAD");
	const notices = [];
	const proposals = [
		{ scope: "global", target: "rules:all", action: "remove", old: PROTECTED },
		{ scope: "global", target: "rules:all", action: "add", text: "- 다른 줄을 더한다." },
	];
	const fake = {
		buildPrompt: () => "PROMPT",
		run: async () => JSON.stringify(proposals),
		parse: (text) => JSON.parse(text),
		mask: (t) => t,
		readRules: (scope) => readRules(home, scope, cwd),
		listNotes: () => [],
		relPath: (scope, target) => relPath(scope, target, cwd),
		hashes: (rels) => fileHashes(home, rels),
		applyBatch: (items, expect, message) =>
			autoApplyBatch(
				home,
				items.map((p) => ({ scope: p.scope, target: p.target, action: p.action, text: p.text, old: p.old, cwd })),
				{ expect, message },
			),
		notify: (line) => {
			notices.push(line);
		},
		home,
	};
	const r = createReflector(fake, { everyToolCalls: 25 });
	const line = await r.reflectNow([U("앞으로는 항상 한국어로 답해 주세요"), A("알겠습니다")]);
	assert.match(line, /^memory: reflection failed: .*protected/);
	assert.deepEqual(notices, [line]);
	assert.equal(readRules(home, "global", cwd), before);
	assert.equal(git(home, "rev-parse", "HEAD"), head0);
});

test("threshold: 24 tool calls start nothing, the 25th starts one run", async () => {
	const fake = makeFake();
	const r = createReflector(fake, { everyToolCalls: 25 });
	const msgs = [U("hello")];
	for (let i = 0; i < 24; i++) {
		r.onToolCall();
		r.onSettled(msgs);
		await new Promise((res) => setTimeout(res, 1));
	}
	assert.equal(fake.calls.run.length, 0);
	r.onToolCall();
	r.onSettled(msgs);
	await waitFor(() => fake.calls.run.length === 1);
	assert.equal(fake.calls.run.length, 1);
	await waitFor(() => fake.calls.notify.length === 1);
	assert.equal(fake.calls.notify[0], "memory: nothing new");
});

test("a second settle while running does not start another run", async () => {
	const gate = deferred();
	const fake = makeFake({ run: () => gate.promise });
	const r = createReflector(fake, { everyToolCalls: 1 });
	const msgs = [U("hi")];
	r.onToolCall();
	r.onSettled(msgs);
	await waitFor(() => fake.calls.run.length === 1);
	assert.equal(r.running, true);
	// Second trigger while the first is still in flight.
	r.onToolCall();
	r.onSettled(msgs);
	await new Promise((res) => setTimeout(res, 20));
	assert.equal(fake.calls.run.length, 1);
	gate.resolve("[]");
	await waitFor(() => fake.calls.notify.length === 1);
	assert.equal(r.running, false);
});

test("onBeforeCompact runs regardless of the tool-call count", async () => {
	const fake = makeFake();
	const r = createReflector(fake, { everyToolCalls: 25 });
	r.onBeforeCompact([U("compact me")]);
	await waitFor(() => fake.calls.run.length === 1);
	await waitFor(() => fake.calls.notify.length === 1);
});

test("only messages after the last reflection are sent, each masked", async () => {
	const fake = makeFake({ mask: (t) => t.replaceAll("secret", "[M]") });
	const r = createReflector(fake, { everyToolCalls: 25 });
	const first = [U("hello secret"), A("hi"), T("out"), T("boom", true)];
	const line1 = await r.reflectNow(first);
	assert.equal(line1, "memory: nothing new");
	assert.equal(fake.calls.notify[0], line1);
	const conv1 = fake.calls.buildPrompt[0].conversation;
	assert.match(conv1, /\[user\] hello \[M\]/);
	assert.match(conv1, /\[assistant\] hi/);
	assert.match(conv1, /\[tool\] out/);
	assert.match(conv1, /\[tool error\] boom/);
	// The four messages, then the two (empty) rules files: everything sent to the child is masked.
	assert.deepEqual(fake.calls.mask, ["hello secret", "hi", "out", "boom", "", ""]);

	// Second run sees only the new tail.
	const second = [...first, U("new secret")];
	const line2 = await r.reflectNow(second);
	assert.equal(line2, "memory: nothing new");
	const conv2 = fake.calls.buildPrompt[1].conversation;
	assert.match(conv2, /\[user\] new \[M\]/);
	assert.doesNotMatch(conv2, /hello/);
});

test("after compaction (fewer messages than consumed) start from 0", async () => {
	const fake = makeFake();
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("a"), U("b"), U("c")]);
	assert.equal(fake.calls.buildPrompt.length, 1);
	// Compacted history is shorter than what was consumed.
	await r.reflectNow([U("fresh")]);
	const conv = fake.calls.buildPrompt[1].conversation;
	assert.match(conv, /fresh/);
});

test("reflectNow with no new messages resolves nothing new", async () => {
	const fake = makeFake();
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("a")]);
	assert.equal(fake.calls.run.length, 1);
	const line = await r.reflectNow([U("a")]);
	assert.equal(line, "memory: nothing new");
	assert.equal(fake.calls.run.length, 1);
	assert.equal(fake.calls.notify.at(-1), "memory: nothing new");
});

test("the 64 KB cut keeps the newest bytes", async () => {
	const fake = makeFake();
	const r = createReflector(fake, { everyToolCalls: 25, maxInputBytes: 30 });
	const msgs = [U("OLD-" + "a".repeat(50)), U("NEW-" + "b".repeat(50))];
	await r.reflectNow(msgs);
	const conv = fake.calls.buildPrompt[0].conversation;
	assert.ok(Buffer.byteLength(conv, "utf8") <= 30, `conversation too long: ${conv.length}`);
	// Raw newest-bytes cut: only the tail (b's) survives, the old head is gone.
	assert.match(conv, /b+/);
	assert.doesNotMatch(conv, /OLD-/);
	assert.doesNotMatch(conv, /a/);
});

test("default cut is 64 KB and keeps the newest text", async () => {
	const fake = makeFake();
	const r = createReflector(fake, { everyToolCalls: 25 });
	const msgs = [U("OLD-" + "x".repeat(70000)), U("TAIL")];
	await r.reflectNow(msgs);
	const conv = fake.calls.buildPrompt[0].conversation;
	assert.ok(Buffer.byteLength(conv, "utf8") <= 65536);
	assert.match(conv, /TAIL/);
});

test("expect hashes are taken before run and passed to applyBatch", async () => {
	let expectSeenByRun = null;
	let hashesOrder = -1;
	let runOrder = -1;
	let seq = 0;
	const fake = makeFake({
		listNotes: () => [{ scope: "global", name: "n.md", description: "d" }],
		hashes: (rels) => {
			hashesOrder = seq++;
			const o = {};
			for (const r of rels) o[r] = `h:${r}`;
			return o;
		},
		run: async () => {
			runOrder = seq++;
			expectSeenByRun = fake.calls.hashes.length;
			return "[]";
		},
		parse: () => [{ scope: "project", target: "rules:coding", action: "add", text: "x" }],
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("hi")]);
	assert.ok(hashesOrder >= 0 && runOrder >= 0 && hashesOrder < runOrder, "hashes must run before run");
	assert.equal(expectSeenByRun, 1);
	const rels = fake.calls.hashes[0];
	assert.ok(rels.includes("global/rules:all"), JSON.stringify(rels));
	assert.ok(rels.includes("project/rules:all"), JSON.stringify(rels));
	assert.ok(rels.includes("global/notes/n.md"), JSON.stringify(rels));
	const ab = fake.calls.applyBatch[0];
	assert.equal(ab.expect, fake.calls.hashes.length ? fake.calls.applyBatch[0].expect : null);
	// Same object reference flows into applyBatch.
	assert.ok(ab.expect["global/rules:all"] === "h:global/rules:all");
	assert.equal(ab.message, "reflection: 1 changes");
	assert.deepEqual(fake.order.filter((o) => o === "hashes" || o === "run" || o === "applyBatch"), [
		"hashes",
		"run",
		"applyBatch",
	]);
});

test("stale batch: one failure line and nothing else", async () => {
	const fake = makeFake({
		parse: () => [{ scope: "global", target: "rules:all", action: "add", text: "x" }],
		applyBatch: async () => {
			throw new Error("stale snapshot");
		},
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	const line = await r.reflectNow([U("hi")]);
	assert.equal(line, "memory: reflection failed: stale snapshot");
	assert.deepEqual(fake.calls.notify, ["memory: reflection failed: stale snapshot"]);
});

const prop = (text) => ({ scope: "global", target: "rules:all", action: "add", text });
const secretText = () => ["tok", "en: ", "abcdefgh", "12345"].join("");

test("stale on the first save: re-hash, save once more without a second model run, no failure line", async () => {
	let n = 0;
	const fake = makeFake({
		parse: () => [prop("x")],
		hashes: (rels) => Object.fromEntries(rels.map((r) => [r, `h${n}`])),
		applyBatch: async () => {
			if (++n === 1) throw new Error("xiegent-memory: stale memory snapshot; global/rules.md changed since hashing, refusing batch");
			return { commit: "abc", files: [] };
		},
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	const line = await r.reflectNow([U("hi")]);
	assert.equal(line, "memory: +1 global/all (git -C /tmp/mem-home show)");
	assert.equal(fake.calls.applyBatch.length, 2);
	assert.equal(fake.calls.run.length, 1);
	assert.equal(fake.calls.hashes.length, 2);
	assert.notDeepEqual(fake.calls.applyBatch[1].expect, fake.calls.applyBatch[0].expect);
	assert.deepEqual(fake.calls.notify, [line]);
});

test("stale twice: one failure line and the messages are kept for the next run", async () => {
	const fake = makeFake({
		parse: () => [prop("x")],
		applyBatch: async () => {
			throw new Error("stale memory snapshot; global/rules.md changed");
		},
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	const msgs = [U("first message")];
	assert.match(await r.reflectNow(msgs), /^memory: reflection failed: stale memory snapshot/);
	assert.equal(fake.calls.applyBatch.length, 2);
	assert.equal(fake.calls.notify.length, 1);
	await r.reflectNow(msgs);
	assert.match(fake.calls.buildPrompt[1].conversation, /first message/);
});

test("a non-stale save error is not retried", async () => {
	const fake = makeFake({
		parse: () => [prop("x")],
		applyBatch: async () => {
			throw new Error("replace: old text not found");
		},
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	assert.equal(await r.reflectNow([U("hi")]), "memory: reflection failed: replace: old text not found");
	assert.equal(fake.calls.applyBatch.length, 1);
});

test("a secret-looking proposal is left out: the others are saved, the line counts it, the log has no body", async () => {
	const fake = makeFake({ parse: () => [prop("first ok"), prop(secretText()), prop("third ok")] });
	const r = createReflector(fake, { everyToolCalls: 25 });
	const line = await r.reflectNow([U("hi")]);
	assert.equal(fake.calls.applyBatch.length, 1);
	assert.deepEqual(fake.calls.applyBatch[0].items.map((p) => p.text), ["first ok", "third ok"]);
	assert.match(line, /^memory: \+2 global\/all .*1건 제외/);
	assert.equal(fake.calls.appendLog.length > 0, true);
	assert.equal(fake.calls.appendLog.join("\n").includes("abcdefgh12345"), false);
	assert.equal(fake.calls.notify.join("\n").includes("abcdefgh12345"), false);
});

test("all proposals secret-looking: applyBatch is not called and no failure warning", async () => {
	const fake = makeFake({ parse: () => [prop(secretText()), prop(secretText()), prop(secretText())] });
	const r = createReflector(fake, { everyToolCalls: 25 });
	const line = await r.reflectNow([U("hi")]);
	assert.equal(fake.calls.applyBatch.length, 0);
	assert.match(line, /3건 제외/);
	assert.doesNotMatch(line, /reflection failed/);
});

test("a failed save keeps its messages for the next run: applyBatch failing once retries the same slice", async () => {
	let fail = true;
	const fake = makeFake({
		parse: () => [{ scope: "global", target: "rules:all", action: "add", text: "x" }],
		applyBatch: async () => {
			if (fail) {
				fail = false;
				throw new Error("lock wait exceeded");
			}
			return { commit: "abc", files: [] };
		},
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	const msgs = [U("first message"), A("second message")];
	assert.equal(await r.reflectNow(msgs), "memory: reflection failed: lock wait exceeded");
	const retry = await r.reflectNow(msgs);
	assert.equal(retry, "memory: +1 global/all (git -C /tmp/mem-home show)");
	assert.equal(fake.calls.run.length, 2);
	assert.match(fake.calls.buildPrompt[1].conversation, /first message/);
	assert.match(fake.calls.buildPrompt[1].conversation, /second message/);
	assert.equal(fake.calls.applyBatch.length, 2);
});

test("a 5,000-character failure message is capped at 300 chars in the notify and returned line", async () => {
	const long = "e".repeat(5000);
	const fake = makeFake({ run: async () => Promise.reject(new Error(long)) });
	const r = createReflector(fake, { everyToolCalls: 25 });
	const line = await r.reflectNow([U("hi")]);
	const expected = `memory: reflection failed: ${"e".repeat(300)}…`;
	assert.equal(line, expected);
	assert.equal(fake.calls.notify.at(-1), expected);
});

test("a short failure message reaches the notify line unchanged", async () => {
	const fake = makeFake({ run: async () => Promise.reject(new Error("boom")) });
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("hi")]);
	assert.equal(fake.calls.notify.at(-1), "memory: reflection failed: boom");
});

test("a failed model run keeps its messages for the next run", async () => {
	let fail = true;
	const fake = makeFake({
		run: async () => {
			if (fail) {
				fail = false;
				throw new Error("boom");
			}
			return "[]";
		},
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	const msgs = [U("hello there")];
	assert.equal(await r.reflectNow(msgs), "memory: reflection failed: boom");
	assert.equal(await r.reflectNow(msgs), "memory: nothing new");
	assert.equal(fake.calls.run.length, 2);
	assert.match(fake.calls.buildPrompt[1].conversation, /hello there/);
});

test("a successful save advances consumed: the same messages are not reflected twice", async () => {
	const fake = makeFake({
		parse: () => [{ scope: "global", target: "rules:all", action: "add", text: "x" }],
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	const msgs = [U("hi")];
	await r.reflectNow(msgs);
	assert.equal(await r.reflectNow(msgs), "memory: nothing new");
	assert.equal(fake.calls.run.length, 1);
	assert.equal(fake.calls.applyBatch.length, 1);
	// Only the new tail is sent on the next real run.
	await r.reflectNow([...msgs, U("next")]);
	assert.equal(fake.calls.run.length, 2);
	assert.doesNotMatch(fake.calls.buildPrompt[1].conversation, /user hi/);
	assert.match(fake.calls.buildPrompt[1].conversation, /next/);
});

test("run rejecting notifies one failure line; the hook returns at once", async () => {
	const gate = deferred();
	const fake = makeFake({
		run: () => gate.promise,
	});
	const r = createReflector(fake, { everyToolCalls: 1 });
	r.onToolCall();
	const t0 = Date.now();
	r.onSettled([U("hi")]);
	const elapsed = Date.now() - t0;
	assert.ok(elapsed < 50, `hook blocked for ${elapsed}ms`);
	assert.equal(r.running, true);
	gate.reject(new Error("boom"));
	await waitFor(() => fake.calls.notify.length === 1);
	assert.equal(fake.calls.notify[0], "memory: reflection failed: boom");
	assert.equal(r.running, false);
	assert.equal(fake.calls.applyBatch.length, 0);
});

test("garbage from run (parse throws) notifies one failure line", async () => {
	const fake = makeFake({
		run: async () => "not json at all {{{",
		parse: () => {
			throw new Error("bad JSON");
		},
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	const line = await r.reflectNow([U("hi")]);
	assert.equal(line, "memory: reflection failed: bad JSON");
	assert.deepEqual(fake.calls.notify, ["memory: reflection failed: bad JSON"]);
	assert.equal(fake.calls.applyBatch.length, 0);
});

test("shutdown aborts the run; a late result is neither applied nor notified", async () => {
	let seenSignal = null;
	const gate = deferred();
	const fake = makeFake({
		run: (prompt, signal) => {
			seenSignal = signal;
			return gate.promise;
		},
		parse: () => [{ scope: "global", target: "rules:all", action: "add", text: "x" }],
	});
	const r = createReflector(fake, { everyToolCalls: 1 });
	r.onToolCall();
	r.onSettled([U("hi")]);
	await waitFor(() => fake.calls.run.length === 1);
	assert.equal(r.running, true);
	r.shutdown();
	assert.equal(seenSignal.aborted, true);
	gate.resolve("[]");
	await new Promise((res) => setTimeout(res, 30));
	assert.equal(fake.calls.applyBatch.length, 0);
	assert.deepEqual(fake.calls.notify, []);
	// Nothing starts after shutdown.
	r.onToolCall();
	r.onSettled([U("hi"), U("more")]);
	r.onBeforeCompact([U("hi"), U("more")]);
	await new Promise((res) => setTimeout(res, 20));
	assert.equal(fake.calls.run.length, 1);
});

test("summary line format groups rules by scope/section and notes by scope/notes", async () => {
	const fake = makeFake({
		home: "/home/u/.xiegent/memory",
		parse: () => [
			{ scope: "project", target: "rules:coding", action: "add", text: "a" },
			{ scope: "project", target: "rules:coding", action: "add", text: "b" },
			{ scope: "global", target: "rules:all", action: "replace", old: "x", text: "y" },
			{ scope: "global", target: "notes/n.md", action: "remove", old: "z" },
		],
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	const line = await r.reflectNow([U("hi")]);
	assert.equal(line, "memory: +2 project/coding, ~1 global/all, -1 global/notes (git -C /home/u/.xiegent/memory show)");
	assert.equal(fake.calls.notify[0], line);
	assert.equal(fake.calls.applyBatch[0].message, "reflection: 4 changes");
});

const serializedRule = (item) => serializeRules({ description: "", all: [item], coding: [], review: [] });

test("nearCap is set only when rules exceed 12,800 UTF-8 bytes", async () => {
	const fake = makeFake({
		readRules: (scope) => serializedRule(scope === "global" ? "g".repeat(12800) : "p".repeat(12801)),
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("hi")]);
	assert.deepEqual(fake.calls.buildPrompt[0].nearCap, ["project"]);

	const fake2 = makeFake({ readRules: () => serializedRule("x".repeat(12800)) });
	const r2 = createReflector(fake2, { everyToolCalls: 25 });
	await r2.reflectNow([U("hi")]);
	assert.deepEqual(fake2.calls.buildPrompt[0].nearCap, []);

	const fake3 = makeFake({ readRules: () => serializedRule("y".repeat(12801)) });
	const r3 = createReflector(fake3, { everyToolCalls: 25 });
	await r3.reflectNow([U("hi")]);
	assert.deepEqual(fake3.calls.buildPrompt[0].nearCap.sort(), ["global", "project"]);

	const fakeKo = makeFake({
		readRules: (scope) => serializedRule(scope === "global" ? "가".repeat(4266) : "나".repeat(4267)),
	});
	const rKo = createReflector(fakeKo, { everyToolCalls: 25 });
	await rKo.reflectNow([U("hi")]);
	assert.deepEqual(fakeKo.calls.buildPrompt[0].nearCap, ["project"]);
});

test("notes are capped at 40 lines and read both scopes", async () => {
	const many = Array.from({ length: 45 }, (_, i) => ({ scope: "global", name: `${i}.md`, description: `d${i}` }));
	const fake = makeFake({ listNotes: () => many });
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("hi")]);
	const input = fake.calls.buildPrompt[0];
	assert.equal(input.notes.length, 40);
	assert.equal(input.notes[0], "global/notes/0.md: d0");
	assert.deepEqual(fake.calls.readRules.slice(0, 2).sort(), ["global", "project"]);
});

test("rules and note descriptions are masked before they reach the child; hashes use the stored files", async () => {
	const secret = "password=" + "CorrectHorseBatteryStaple";
	const fake = makeFake({
		mask: (t) => t.replaceAll(secret, "password=[REDACTED:assignment]"),
		readRules: (scope) => `## all\n- deploy with ${secret} (${scope})`,
		listNotes: () => [{ scope: "global", name: "n.md", description: `uses ${secret}` }],
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("hello")]);
	const input = fake.calls.buildPrompt[0];
	assert.equal(JSON.stringify(input).includes("CorrectHorseBatteryStaple"), false);
	assert.match(input.rules.global, /\[REDACTED:assignment\]/);
	assert.equal(fake.calls.hashes.length, 1);
});

test("whenIdle settles after the run; at once when idle", async () => {
	const gate = deferred();
	const fake = makeFake({ run: () => gate.promise });
	const r = createReflector(fake, { everyToolCalls: 25 });
	// Idle: resolves at once.
	await r.whenIdle();
	assert.equal(r.running, false);
	const p = r.reflectNow([U("hi")]);
	await waitFor(() => fake.calls.run.length === 1);
	assert.equal(r.running, true);
	let idle = false;
	const idleP = r.whenIdle().then(() => {
		idle = true;
	});
	await new Promise((res) => setTimeout(res, 20));
	assert.equal(idle, false);
	gate.resolve("[]");
	assert.equal(await p, "memory: nothing new");
	await idleP;
	assert.equal(idle, true);
	assert.equal(r.running, false);
});

test("toConversation masks tool arguments and results before cutting them (a cut key loses its END marker)", () => {
	const key = `-----BEGIN ${"PRIVATE"} KEY-----\n${"Q".repeat(600)}\n-----END ${"PRIVATE"} KEY-----`;
	const conv = toConversation([
		{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "write", arguments: { path: "k.pem", content: key } }] } },
		{ type: "message", message: { role: "toolResult", toolName: "read", isError: false, content: [{ type: "text", text: key }] } },
	]);
	assert.equal(conv.length, 2);
	for (const m of conv) assert.equal(m.text.includes("QQQQQQQQQQ"), false, m.text);
});

// A failed automatic run rolls consumed back, so the next trigger retries the
// same messages; a repeating failure line must not be shown again.
const failureLines = (fake) => fake.calls.notify.filter((l) => l.startsWith("memory: reflection failed:"));

async function autoRun(r, msgs) {
	r.onToolCall();
	r.onSettled(msgs);
	await r.whenIdle();
}

test("a repeating automatic failure notifies once and reports the same line", async () => {
	const fake = makeFake({ run: async () => Promise.reject(new Error("boom")) });
	const r = createReflector(fake, { everyToolCalls: 1 });
	const msgs = [U("hi")];
	await autoRun(r, msgs);
	await autoRun(r, msgs);
	assert.equal(fake.calls.run.length, 2);
	assert.deepEqual(fake.calls.notify, ["memory: reflection failed: boom"]);
});

test("automatic failures with different messages each notify", async () => {
	const errors = ["A", "B"];
	const fake = makeFake({
		run: async () => {
			throw new Error(errors.shift() ?? "?");
		},
	});
	const r = createReflector(fake, { everyToolCalls: 1 });
	const msgs = [U("hi")];
	await autoRun(r, msgs);
	await autoRun(r, msgs);
	assert.deepEqual(failureLines(fake), ["memory: reflection failed: A", "memory: reflection failed: B"]);
});

test("a successful run in between makes the same automatic failure notify again", async () => {
	let n = 0;
	const fake = makeFake({
		run: async () => {
			n += 1;
			if (n === 2) return "[]";
			throw new Error("A");
		},
	});
	const r = createReflector(fake, { everyToolCalls: 1 });
	const msgs = [U("hi")];
	await autoRun(r, msgs);
	await autoRun(r, msgs);
	assert.equal(fake.calls.notify[1], "memory: nothing new");
	// The successful run consumed the messages; a new one is needed for a fresh run.
	await autoRun(r, [...msgs, U("more")]);
	assert.deepEqual(failureLines(fake), ["memory: reflection failed: A", "memory: reflection failed: A"]);
});

test("a manual 'nothing new' with no fresh messages makes the same automatic failure notify again", async () => {
	const fake = makeFake({ run: async () => Promise.reject(new Error("A")) });
	const r = createReflector(fake, { everyToolCalls: 1 });
	const msgs = [U("hi")];
	assert.equal(await r.reflectNow(msgs), "memory: reflection failed: A");
	assert.equal(await r.reflectNow([]), "memory: nothing new");
	await autoRun(r, msgs);
	assert.deepEqual(fake.calls.notify, ["memory: reflection failed: A", "memory: nothing new", "memory: reflection failed: A"]);
});

test("a manual run always notifies the failure line, even when it repeats", async () => {
	const fake = makeFake({ run: async () => Promise.reject(new Error("A")) });
	const r = createReflector(fake, { everyToolCalls: 1 });
	const msgs = [U("hi")];
	await autoRun(r, msgs);
	assert.equal(await r.reflectNow(msgs), "memory: reflection failed: A");
	assert.deepEqual(failureLines(fake), ["memory: reflection failed: A", "memory: reflection failed: A"]);
});

// --- The reflection log: one JSON line per run that got past the fresh-message check.

const logged = (fake) => fake.calls.appendLog.map((l) => JSON.parse(l));

// A fake mask for the log-safety tests: masking happens before the cut.
const secretMask = (t) => t.replaceAll("SECRETVALUE", "[masked]");

test("log: a nothing-new run writes one line with applied 0 and no error key", async () => {
	const fake = makeFake();
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("hi")]);
	assert.equal(fake.calls.appendLog.length, 1);
	const e = logged(fake)[0];
	assert.deepEqual(Object.keys(e).sort(), ["applied", "proposals", "t", "trigger"]);
	assert.equal(e.trigger, "manual");
	assert.deepEqual(e.proposals, []);
	assert.equal(e.applied, 0);
	assert.equal("error" in e, false);
	assert.equal(typeof e.t, "string");
	assert.equal(new Date(e.t).toISOString(), e.t);
});

test("log: a success line applies files.length and logs reason but never text or old", async () => {
	const fake = makeFake({
		mask: secretMask,
		parse: () => [
			{ scope: "project", target: "rules:coding", action: "replace", old: "SECRETVALUE old", text: "SECRETVALUE new", reason: "SECRETVALUE is long" },
			{ scope: "global", target: "notes/n.md", action: "remove" },
		],
		applyBatch: async () => ({ commit: "abc", files: ["global/notes/n.md", "project/rules.md"] }),
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("hi")]);
	assert.equal(fake.calls.appendLog.length, 1);
	const e = logged(fake)[0];
	assert.equal(e.applied, 2);
	assert.equal("error" in e, false);
	assert.deepEqual(e.proposals, [
		{ scope: "project", target: "rules:coding", action: "replace", reason: "[masked] is long" },
		{ scope: "global", target: "notes/n.md", action: "remove" },
	]);
	// A proposal without a string reason simply has no reason key.
	assert.equal("reason" in e.proposals[1], false);
	assert.equal(fake.calls.appendLog[0].includes("SECRET"), false);
});

test("log: a failing run writes one line with an error and no proposals", async () => {
	const fake = makeFake({ run: async () => Promise.reject(new Error("boom")) });
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("hi")]);
	assert.equal(fake.calls.appendLog.length, 1);
	const e = logged(fake)[0];
	assert.equal(e.trigger, "manual");
	assert.deepEqual(e.proposals, []);
	assert.equal(e.applied, 0);
	assert.equal(e.error, "boom");
});

test("log: an applyBatch failure logs the proposals it had parsed plus the error", async () => {
	const fake = makeFake({
		parse: () => [{ scope: "global", target: "rules:all", action: "add", text: "x", reason: "why" }],
		applyBatch: async () => {
			throw new Error("stale snapshot");
		},
	});
	const r = createReflector(fake, { everyToolCalls: 25 });
	assert.equal(await r.reflectNow([U("hi")]), "memory: reflection failed: stale snapshot");
	assert.equal(fake.calls.appendLog.length, 1);
	const e = logged(fake)[0];
	assert.equal(e.error, "stale snapshot");
	assert.equal(e.applied, 0);
	assert.deepEqual(e.proposals, [{ scope: "global", target: "rules:all", action: "add", reason: "why" }]);
	assert.equal(fake.calls.appendLog[0].includes("\"text\""), false);
});

test("log: an automatic trigger with no fresh messages writes no line", async () => {
	const fake = makeFake();
	const r = createReflector(fake, { everyToolCalls: 1 });
	const msgs = [U("hi")];
	await r.reflectNow(msgs);
	assert.equal(fake.calls.appendLog.length, 1);
	await autoRun(r, msgs);
	await autoRun(r, msgs);
	assert.equal(fake.calls.run.length, 1);
	assert.equal(fake.calls.appendLog.length, 1);
});

test("log: a trigger while a run is already in flight writes no line", async () => {
	const gate = deferred();
	const fake = makeFake({ run: () => gate.promise });
	const r = createReflector(fake, { everyToolCalls: 1 });
	const msgs = [U("hi")];
	r.onToolCall();
	r.onSettled(msgs);
	await waitFor(() => fake.calls.run.length === 1);
	// Both a second automatic trigger and a manual run bounce off the running guard.
	r.onToolCall();
	r.onSettled(msgs);
	assert.equal(await r.reflectNow(msgs), "memory: nothing new");
	gate.resolve("[]");
	await r.whenIdle();
	assert.equal(fake.calls.run.length, 1);
	assert.equal(fake.calls.appendLog.length, 1);
	assert.equal(logged(fake)[0].trigger, "settled");
});

test("log: a run aborted by shutdown mid-run writes no line", async () => {
	const gate = deferred();
	let call = 0;
	const fake = makeFake({
		run: (prompt, signal) => {
			call += 1;
			return call === 1 ? Promise.resolve("[]") : gate.promise;
		},
	});
	const r = createReflector(fake, { everyToolCalls: 1 });
	// A completed run first, so the count below can only grow by the aborted run's line.
	await r.reflectNow([U("hi")]);
	assert.equal(fake.calls.appendLog.length, 1);
	r.onToolCall();
	r.onSettled([U("hi"), U("more")]);
	await waitFor(() => fake.calls.run.length === 2);
	r.shutdown();
	gate.reject(new Error("aborted"));
	await new Promise((res) => setTimeout(res, 30));
	assert.equal(fake.calls.appendLog.length, 1);
	assert.deepEqual(fake.calls.notify, ["memory: nothing new"]);
});

test("log: the line names its trigger: settled, compact or manual", async () => {
	const settledFake = makeFake();
	const settled = createReflector(settledFake, { everyToolCalls: 1 });
	await autoRun(settled, [U("hi")]);
	assert.deepEqual(logged(settledFake).map((e) => e.trigger), ["settled"]);

	const compactFake = makeFake();
	const compact = createReflector(compactFake, { everyToolCalls: 25 });
	compact.onBeforeCompact([U("compact me")]);
	await compact.whenIdle();
	assert.deepEqual(logged(compactFake).map((e) => e.trigger), ["compact"]);

	const manualFake = makeFake();
	const manual = createReflector(manualFake, { everyToolCalls: 25 });
	await manual.reflectNow([U("hi")]);
	assert.deepEqual(logged(manualFake).map((e) => e.trigger), ["manual"]);
});

test("log safety: an error with newlines, NUL and tabs becomes one line without control characters", async () => {
	const fake = makeFake({ run: async () => Promise.reject(new Error("a\nb\u0000c\td")) });
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("hi")]);
	assert.equal(fake.calls.appendLog.length, 1);
	const raw = fake.calls.appendLog[0];
	assert.equal(raw.split("\n").length, 1);
	assert.equal(/[\u0000-\u001F\u007F]/.test(raw), false);
	assert.equal(logged(fake)[0].error, "a b c d");
});

test("log safety: a 2,000-character error is capped at 300 chars plus an ellipsis", async () => {
	const fake = makeFake({ run: async () => Promise.reject(new Error("e".repeat(2000))) });
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("hi")]);
	const err = logged(fake)[0].error;
	assert.equal(err, `${"e".repeat(300)}…`);
	assert.ok(err.length <= 301, `logged error is ${err.length} chars`);
});

test("log safety: a secret crossing the 300-char cut leaves no prefix behind (mask first, then cut)", async () => {
	// The token starts at index 296, so a cut-then-mask would leave "SECR" in the log.
	const message = `${"x".repeat(296)}SECRETVALUE${"y".repeat(300)}`;
	const fake = makeFake({ mask: secretMask, run: async () => Promise.reject(new Error(message)) });
	const r = createReflector(fake, { everyToolCalls: 25 });
	await r.reflectNow([U("hi")]);
	const err = logged(fake)[0].error;
	assert.equal(err.includes("SECRET"), false, err);
	// The masked marker's head is what survived the cut.
	assert.ok(err.startsWith(`${"x".repeat(296)}[ma`), err);
});

// ---------------------------------------------------------------- diagnostic log: whole masked error, local only
const diagFile = () => path.join(tmpDir("reflect-diag-"), "sub", "reflection-diagnostic.jsonl");
const diagLines = (file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const failWith = (err, file, extra = {}) => {
	const fake = makeFake({ run: async () => { throw err; }, mask: secretMask, ...extra });
	fake.diagnosticLogFile = file;
	return { fake, r: createReflector(fake, { everyToolCalls: 25 }) };
};

test("diagnostic: the whole masked error is kept while the notify line stays at 300 chars", async () => {
	const file = diagFile();
	const secret = ["SECRET", "VALUE"].join("");
	// The secret straddles the 300-char notify cut and the 200-char proposal cut.
	const msg = `${"x".repeat(297)}${secret} tail-detail: This model is unavailable right now (Request id 42)`;
	const { fake, r } = failWith(new Error(msg), file);
	const line = await r.reflectNow([U("hi")]);
	assert.ok(line.length <= "memory: reflection failed: ".length + 301);
	const [e] = diagLines(file);
	assert.equal(e.trigger, "manual");
	assert.equal(e.error, `${"x".repeat(297)}[masked] tail-detail: This model is unavailable right now (Request id 42)`);
	assert.equal(fs.readFileSync(file, "utf8").includes("SECRET"), false);
	assert.equal(fake.calls.appendLog.length, 1);
});

test("diagnostic: NUL/control characters and a 100 KB error stay inside the line cap", async () => {
	const file = diagFile();
	const { r } = failWith(new Error(`a\u0000b\u0007c\nd${"é".repeat(100_000)}`), file);
	await r.reflectNow([U("hi")]);
	const raw = fs.readFileSync(file, "utf8");
	assert.ok(Buffer.byteLength(raw) <= 16 * 1024, String(Buffer.byteLength(raw)));
	assert.equal(raw.includes("\u0000"), false);
	assert.ok(diagLines(file)[0].error.startsWith("a b c\ndé"));
});

test("diagnostic: non-Error throw values are recorded", async () => {
	const file = diagFile();
	await failWith("plain string", file).r.reflectNow([U("hi")]);
	await failWith(undefined, file).r.reflectNow([U("hi")]);
	assert.deepEqual(diagLines(file).map((e) => e.error), ["plain string", "undefined"]);
});

test("diagnostic: the file drops its oldest lines past the size cap", async () => {
	const file = diagFile();
	for (let i = 0; i < 80; i++) {
		await failWith(new Error(`n${i} ${"y".repeat(14_000)}`), file).r.reflectNow([U("hi")]);
	}
	const errs = diagLines(file).map((e) => e.error.split(" ")[0]);
	assert.ok(fs.statSync(file).size <= 256 * 1024);
	assert.equal(errs.at(-1), "n79");
	assert.equal(errs.includes("n0"), false);
});

test("diagnostic: an unwritable log leaves the result and notify unchanged", async () => {
	const dir = tmpDir("reflect-diag-bad-");
	const blocker = path.join(dir, "file");
	fs.writeFileSync(blocker, "x");
	const { fake, r } = failWith(new Error("boom"), path.join(blocker, "d.jsonl"));
	assert.equal(await r.reflectNow([U("hi")]), "memory: reflection failed: boom");
	assert.deepEqual(fake.calls.notify, ["memory: reflection failed: boom"]);
	assert.equal(JSON.parse(fake.calls.appendLog[0]).error, "boom");
});

test("log: a throwing appendLog neither changes the outcome nor consumed", async () => {
	let boom = true;
	const fake = makeFake({
		parse: () => [{ scope: "global", target: "rules:all", action: "add", text: "x" }],
		appendLog: () => {
			if (boom) {
				boom = false;
				throw new Error("ENOSPC: no space left on device");
			}
		},
	});
	const r = createReflector(fake, { everyToolCalls: 1 });
	const msgs = [U("hi")];
	const line = "memory: +1 global/all (git -C /tmp/mem-home show)";
	assert.equal(await r.reflectNow(msgs), line);
	// The write was attempted and its failure swallowed: the same notify line, no failure line.
	assert.equal(fake.calls.appendLog.length, 1);
	assert.equal(JSON.parse(fake.calls.appendLog[0]).applied, 0);
	assert.deepEqual(fake.calls.notify, [line]);
	// The save still advanced consumed: the next automatic trigger has no fresh messages.
	await autoRun(r, msgs);
	assert.equal(fake.calls.run.length, 1);
	assert.equal(fake.calls.appendLog.length, 1);
});

test("R5: autoApplyBatch itself refuses a protected-line remove and leaves the file alone", async () => {
	const { home, cwd } = await protectedHome();
	const before = readRules(home, "global", cwd);
	const head0 = git(home, "rev-parse", "HEAD");
	await assert.rejects(
		autoApplyBatch(home, [{ scope: "global", target: "rules:all", action: "remove", old: PROTECTED, cwd }]),
		/refusing to change a protected rules line/,
	);
	assert.match(readRules(home, "global", cwd), /한국어로 답한다 \(2026-11-09 사용자 지시\)/);
	assert.equal(readRules(home, "global", cwd), before);
	assert.equal(git(home, "rev-parse", "HEAD"), head0);
	assert.equal(git(home, "status", "--porcelain"), "");
});

test("notify line: the error is masked before the 300-char cut, so a straddling secret leaves no fragment", async () => {
	const secret = ["SECRET", "VALUE"].join("");
	const msg = `${"x".repeat(296)} ${secret} tail`;
	const fake = makeFake({ run: async () => { throw new Error(msg); }, mask: secretMask });
	const r = createReflector(fake, { everyToolCalls: 25 });
	const line = await r.reflectNow([U("hi")]);
	assert.equal(line, `memory: reflection failed: ${"x".repeat(296)} [ma…`); // masked whole, then cut at 300
	assert.deepEqual(fake.calls.notify, [line]);
	assert.equal(fake.calls.notify.some((n) => n.includes("SEC")), false);
});

// A print or json run (no UI) exits right after agent_settled, which would kill a Reflection or ingest child mid-run.
for (const hasUI of [false, true]) {
	test(`agent_settled ${hasUI ? "with a UI starts" : "without a UI (hasUI false) starts neither"} Reflection and wiki ingest`, async (t) => {
		const root = tmpDir("xmem-settled-ui-");
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		const bridge = Symbol.for("xiegent.memory");
		const savedBridge = globalThis[bridge];
		t.after(() => {
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
			if (savedBridge === undefined) delete globalThis[bridge];
			else globalThis[bridge] = savedBridge;
		});
		process.env.PI_CODING_AGENT_DIR = root;
		fs.writeFileSync(path.join(root, "xiegent-memory.json"), JSON.stringify({ tidy: { enabled: false }, recall: { enabled: false } }));
		const handlers = new Map();
		const runs = [];
		const branch = [{ type: "message", id: "u1", message: { role: "user", content: "fix the parser bug in src/parse.ts" } }];
		const on = (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		xiegentMemory({ on, registerTool() {}, registerCommand() {} }, {
			memoryHome: path.join(root, "memory"),
			env: { XIEGENT_WORKLOG: "off" },
			wikiMinConversationBytes: 1,
			reflectionRunner: async () => {
				runs.push("reflection");
				return "[]";
			},
			wikiRunner: async () => {
				runs.push("wiki");
				return "[]";
			},
		});
		const ctx = { cwd: root, hasUI, ui: { notify() {} }, sessionManager: { getBranch: () => branch } };
		const fire = async (type, event = {}) => {
			for (const handler of handlers.get(type) ?? []) await handler({ type, ...event }, ctx);
		};
		t.after(() => fire("session_shutdown"));
		await fire("session_start", { reason: "startup" });
		for (let i = 0; i < 25; i++) await fire("tool_execution_end", { toolCallId: `c${i}`, toolName: "bash", isError: false });
		await fire("agent_settled");
		if (hasUI) {
			await waitFor(() => runs.includes("reflection") && runs.includes("wiki"));
		} else {
			await new Promise((r) => setTimeout(r, 100));
			assert.deepEqual(runs, []);
		}
	});
}
