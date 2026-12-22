// Recall tests: createRecaller(deps, opts) per spec. Fakes only; no store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRecaller } from "../extensions/xiegent-memory/recall.ts";
import { maskMemory } from "../extensions/xiegent-memory/screen.ts";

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
	let now = overrides.now ?? 0;
	const calls = { listNotes: 0, rank: [], judge: [], notify: [] };
	const deps = {
		listNotes() {
			calls.listNotes += 1;
			if (overrides.listNotes) return overrides.listNotes();
			return overrides.notes ?? [];
		},
		rank(docs, query, k) {
			calls.rank.push({ docs, query, k });
			if (overrides.rank) return overrides.rank(docs, query, k);
			return [];
		},
		async judge(note, context, signal) {
			calls.judge.push({ note, context, signal });
			if (overrides.judge) return overrides.judge(note, context, signal);
			return 0;
		},
		notify(lines) {
			calls.notify.push([...lines]);
			if (overrides.notify) return overrides.notify(lines);
		},
		mask: overrides.mask ?? ((t) => t),
		now: () => now,
	};
	return {
		deps,
		calls,
		setNow(v) {
			now = v;
		},
		advance(ms) {
			now += ms;
		},
		getNow() {
			return now;
		},
	};
}

const note = (name, description, body, scope = "global") => ({ scope, name, description, body });
const idOf = (n) => `${n.scope}/notes/${n.name}`;

test("prompt query notifies with line format and exact context string", async () => {
	const n = note("a.md", "Use vitest", "Run tests with vitest.");
	const fake = makeFake({
		notes: [n],
		rank: () => [{ id: "global/notes/a.md", score: 5 }],
		judge: () => 0.9,
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	assert.equal(r.disabled, false);
	await r.onPrompt("how to test?");
	assert.equal(fake.calls.listNotes, 1);
	assert.equal(fake.calls.rank.length, 1);
	assert.deepEqual(fake.calls.rank[0].docs, [{ id: "global/notes/a.md", text: "Use vitest\nRun tests with vitest." }]);
	assert.equal(fake.calls.rank[0].query, "how to test?");
	assert.equal(fake.calls.judge.length, 1);
	assert.equal(fake.calls.judge[0].context, "user prompt: how to test?\nrecent calls:\n(none)");
	assert.deepEqual(fake.calls.notify, [["recalled memory: Use vitest (global/notes/a.md)"]]);
});

test("threshold boundary: p equal to threshold is announced, below is not", async () => {
	const a = note("a.md", "Alpha", "body a");
	const b = note("b.md", "Beta", "body b");
	const fake = makeFake({
		notes: [a, b],
		rank: () => [
			{ id: "global/notes/a.md", score: 2 },
			{ id: "global/notes/b.md", score: 1 },
		],
		judge: (n) => (n.name === "a.md" ? 0.5 : 0.49),
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("q");
	assert.equal(fake.calls.notify.length, 1);
	assert.deepEqual(fake.calls.notify[0], ["recalled memory: Alpha (global/notes/a.md)"]);
});

test("once-per-session judging: second identical prompt calls judge 0 times", async () => {
	const n = note("a.md", "Use vitest", "body");
	const fake = makeFake({
		notes: [n],
		rank: () => [{ id: "global/notes/a.md", score: 1 }],
		judge: () => 0.9,
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("hello");
	assert.equal(fake.calls.judge.length, 1);
	assert.equal(fake.calls.notify.length, 1);
	await r.onPrompt("hello");
	assert.equal(fake.calls.judge.length, 1);
	assert.equal(fake.calls.rank.length, 2);
	assert.equal(fake.calls.notify.length, 1);
});

test("tool filtering: read ignored; edit uses path; write uses path; bash uses first line", async () => {
	const n = note("a.md", "Desc", "body");
	const fake = makeFake({ notes: [n], rank: () => [] });
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onToolCall("read", { path: "x.ts" });
	assert.equal(fake.calls.rank.length, 0);
	await r.onToolCall("edit", { path: "src/a.ts" });
	assert.equal(fake.calls.rank.length, 1);
	assert.equal(fake.calls.rank[0].query, "src/a.ts");
	fake.advance(11_000);
	await r.onToolCall("write", { path: "out.txt" });
	assert.equal(fake.calls.rank.length, 2);
	assert.equal(fake.calls.rank[1].query, "out.txt");
	fake.advance(11_000);
	await r.onToolCall("bash", { command: "npm test\nsecond line" });
	assert.equal(fake.calls.rank.length, 3);
	assert.equal(fake.calls.rank[2].query, "npm test");
	await r.onToolCall("edit", {});
	assert.equal(fake.calls.rank.length, 3);
	await r.onToolCall("bash", { command: "" });
	assert.equal(fake.calls.rank.length, 3);
	await r.onToolCall("bash", {});
	assert.equal(fake.calls.rank.length, 3);
	await r.onToolCall("glob", { pattern: "**/*.ts" });
	assert.equal(fake.calls.rank.length, 3);
	assert.equal(fake.calls.judge.length, 0);
	assert.equal(fake.calls.notify.length, 0);
});

test("throttle: second tool call within 10s ignored, after 10s accepted; prompt not throttled", async () => {
	const fake = makeFake({ notes: [], rank: () => [] });
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	fake.setNow(0);
	await r.onToolCall("edit", { path: "a.ts" });
	assert.equal(fake.calls.rank.length, 1);
	fake.setNow(5_000);
	await r.onToolCall("edit", { path: "b.ts" });
	assert.equal(fake.calls.rank.length, 1);
	fake.setNow(10_000);
	await r.onToolCall("edit", { path: "c.ts" });
	assert.equal(fake.calls.rank.length, 2);
	assert.equal(fake.calls.rank[1].query, "c.ts");
	// Prompt right after a tool call still queries.
	await r.onPrompt("hello");
	assert.equal(fake.calls.rank.length, 3);
	assert.equal(fake.calls.rank[2].query, "hello");
});

test("recent-calls lines appear in the judge context", async () => {
	const a = note("a.md", "DA", "ba");
	const b = note("b.md", "DB", "bb");
	const c = note("c.md", "DC", "bc");
	const d = note("d.md", "DD", "bd");
	const byQuery = {
		"src/a.ts": [{ id: idOf(a), score: 3 }],
		"out.txt": [{ id: idOf(b), score: 3 }],
		"npm test": [{ id: idOf(c), score: 3 }],
		hello: [{ id: idOf(d), score: 3 }],
	};
	const fake = makeFake({
		notes: [a, b, c, d],
		rank: (docs, query) => byQuery[query] ?? [],
		judge: () => 0.9,
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	fake.setNow(0);
	await r.onToolCall("edit", { path: "src/a.ts" });
	fake.setNow(11_000);
	await r.onToolCall("write", { path: "out.txt" });
	fake.setNow(22_000);
	await r.onToolCall("bash", { command: "npm test\nsecond line" });
	await r.onPrompt("hello");
	const last = fake.calls.judge.at(-1);
	assert.equal(last.context, "user prompt: hello\nrecent calls:\nedit src/a.ts\nwrite out.txt\nbash npm test");
});

test("only the last 5 tool calls are kept in the context", async () => {
	const n = note("z.md", "DZ", "bz");
	const fake = makeFake({
		notes: [n],
		rank: (docs, query) => (query === "hello" ? [{ id: idOf(n), score: 1 }] : []),
		judge: () => 0.9,
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	for (let i = 1; i <= 6; i++) {
		fake.setNow((i - 1) * 11_000);
		await r.onToolCall("edit", { path: `p${i}.ts` });
	}
	await r.onPrompt("hello");
	const last = fake.calls.judge.at(-1);
	assert.equal(
		last.context,
		"user prompt: hello\nrecent calls:\nedit p2.ts\nedit p3.ts\nedit p4.ts\nedit p5.ts\nedit p6.ts",
	);
});

test("perQuery limit: 2 of 3 passing notes in rank order", async () => {
	const a = note("a.md", "DA", "ba");
	const b = note("b.md", "DB", "bb");
	const cc = note("c.md", "DC", "bc");
	const fake = makeFake({
		notes: [a, b, cc],
		rank: () => [
			{ id: idOf(a), score: 3 },
			{ id: idOf(b), score: 2 },
			{ id: idOf(cc), score: 1 },
		],
		judge: () => 0.9,
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("q");
	assert.equal(fake.calls.notify.length, 1);
	assert.deepEqual(fake.calls.notify[0], [
		`recalled memory: DA (${idOf(a)})`,
		`recalled memory: DB (${idOf(b)})`,
	]);
});

test("window limit: 4 in 10 minutes, then allowed again after the window", async () => {
	const notes = Array.from({ length: 6 }, (_, i) => note(`n${i + 1}.md`, `D${i + 1}`, `b${i + 1}`));
	const byQuery = Object.fromEntries(notes.map((n, i) => [`q${i + 1}`, [{ id: idOf(n), score: 1 }]]));
	const fake = makeFake({
		notes,
		rank: (docs, query) => byQuery[query] ?? [],
		judge: () => 0.9,
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	fake.setNow(0);
	await r.onPrompt("q1");
	await r.onPrompt("q2");
	await r.onPrompt("q3");
	await r.onPrompt("q4");
	assert.equal(fake.calls.notify.length, 4);
	fake.setNow(1_000);
	await r.onPrompt("q5");
	assert.equal(fake.calls.notify.length, 4);
	fake.setNow(600_001);
	await r.onPrompt("q6");
	assert.equal(fake.calls.notify.length, 5);
	assert.deepEqual(fake.calls.notify[4], [`recalled memory: D6 (${idOf(notes[5])})`]);
});

test("three failures in a row disable recall and later queries call nothing", async () => {
	const f1 = note("f1.md", "DF1", "b1");
	const f2 = note("f2.md", "DF2", "b2");
	const f3 = note("f3.md", "DF3", "b3");
	const later = note("later.md", "DL", "bl");
	const byQuery = {
		f1: [{ id: idOf(f1), score: 1 }],
		f2: [{ id: idOf(f2), score: 1 }],
		f3: [{ id: idOf(f3), score: 1 }],
		later: [{ id: idOf(later), score: 1 }],
	};
	const fake = makeFake({
		notes: [f1, f2, f3, later],
		rank: (docs, query) => byQuery[query] ?? [],
		judge: (n) => {
			if (n.name === "f1.md") return undefined;
			if (n.name === "f2.md") throw new Error("judge boom");
			if (n.name === "f3.md") return 1.5;
			return 0.9;
		},
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("f1");
	assert.equal(r.disabled, false);
	await r.onPrompt("f2");
	assert.equal(r.disabled, false);
	await r.onPrompt("f3");
	assert.equal(r.disabled, true);
	assert.equal(fake.calls.notify.length, 0);
	const rankBefore = fake.calls.rank.length;
	const judgeBefore = fake.calls.judge.length;
	const listBefore = fake.calls.listNotes;
	const notifyBefore = fake.calls.notify.length;
	await r.onPrompt("later");
	await r.onToolCall("edit", { path: "x.ts" });
	assert.equal(fake.calls.rank.length, rankBefore);
	assert.equal(fake.calls.judge.length, judgeBefore);
	assert.equal(fake.calls.listNotes, listBefore);
	assert.equal(fake.calls.notify.length, notifyBefore);
});

test("a valid result between failures resets the consecutive counter", async () => {
	const mk = (i) => note(`g${i}.md`, `DG${i}`, `b${i}`);
	const notes = [1, 2, 3, 4, 5].map(mk);
	const byQuery = Object.fromEntries(notes.map((n, i) => [`g${i + 1}`, [{ id: idOf(n), score: 1 }]]));
	const fake = makeFake({
		notes,
		rank: (docs, query) => byQuery[query] ?? [],
		judge: (n) => {
			if (n.name === "g1.md") return undefined;
			if (n.name === "g2.md") return 0.9;
			if (n.name === "g3.md") return undefined;
			if (n.name === "g4.md") return undefined;
			return 0.9;
		},
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("g1");
	await r.onPrompt("g2");
	await r.onPrompt("g3");
	await r.onPrompt("g4");
	assert.equal(r.disabled, false);
	assert.equal(fake.calls.notify.length, 1);
	await r.onPrompt("g5");
	assert.equal(r.disabled, false);
	assert.equal(fake.calls.rank.length, 5);
	assert.equal(fake.calls.notify.length, 2);
});

test("results are still announced even when its failures disable recall", async () => {
	const a = note("a.md", "DA", "ba");
	const b = note("b.md", "DB", "bb");
	const fake = makeFake({
		notes: [a, b],
		rank: () => [
			{ id: idOf(a), score: 2 },
			{ id: idOf(b), score: 1 },
		],
		judge: (n) => (n.name === "a.md" ? 0.9 : undefined),
	});
	const r = createRecaller(fake.deps, { threshold: 0.5, maxFailures: 1 });
	await r.onPrompt("q");
	assert.equal(r.disabled, true);
	assert.equal(fake.calls.notify.length, 1);
	assert.deepEqual(fake.calls.notify[0], [`recalled memory: DA (${idOf(a)})`]);
});

test("all candidates of one query share the same AbortSignal", async () => {
	const a = note("a.md", "DA", "ba");
	const b = note("b.md", "DB", "bb");
	const fake = makeFake({
		notes: [a, b],
		rank: () => [
			{ id: idOf(a), score: 2 },
			{ id: idOf(b), score: 1 },
		],
		judge: () => 0.9,
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("q");
	assert.equal(fake.calls.judge.length, 2);
	assert.ok(fake.calls.judge[0].signal instanceof AbortSignal);
	assert.equal(fake.calls.judge[0].signal, fake.calls.judge[1].signal);
});

test("concurrent queries do not judge a note that is already being judged", async () => {
	const n = note("a.md", "DA", "ba");
	const gate = deferred();
	const fake = makeFake({
		notes: [n],
		rank: () => [{ id: idOf(n), score: 1 }],
		judge: () => gate.promise,
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	const p1 = r.onPrompt("q1");
	const p2 = r.onPrompt("q2");
	await waitFor(() => fake.calls.judge.length >= 1);
	await new Promise((res) => setTimeout(res, 20));
	assert.equal(fake.calls.judge.length, 1);
	gate.resolve(0.9);
	await p1;
	await p2;
	assert.equal(fake.calls.judge.length, 1);
	assert.equal(fake.calls.notify.length, 1);
});

test("shutdown during a pending judge aborts the signal and notifies nothing", async () => {
	const n = note("a.md", "DA", "ba");
	const gate = deferred();
	const fake = makeFake({
		notes: [n],
		rank: () => [{ id: idOf(n), score: 1 }],
		judge: () => gate.promise,
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	const pending = r.onPrompt("hello");
	await waitFor(() => fake.calls.judge.length === 1);
	const signal = fake.calls.judge[0].signal;
	assert.equal(signal.aborted, false);
	r.shutdown();
	assert.equal(signal.aborted, true);
	gate.resolve(0.9);
	await pending;
	assert.equal(fake.calls.notify.length, 0);
	const rankBefore = fake.calls.rank.length;
	const listBefore = fake.calls.listNotes;
	const judgeBefore = fake.calls.judge.length;
	await r.onPrompt("later");
	await r.onToolCall("edit", { path: "x.ts" });
	assert.equal(fake.calls.rank.length, rankBefore);
	assert.equal(fake.calls.listNotes, listBefore);
	assert.equal(fake.calls.judge.length, judgeBefore);
	assert.equal(fake.calls.notify.length, 0);
});

test("listNotes throwing resolves and does not disable", async () => {
	const n = note("a.md", "DA", "ba");
	let shouldThrow = true;
	const fake = makeFake({
		rank: () => [{ id: idOf(n), score: 1 }],
		judge: () => 0.9,
		listNotes: () => {
			if (shouldThrow) throw new Error("store gone");
			return [n];
		},
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await assert.doesNotReject(r.onPrompt("q1"));
	assert.equal(r.disabled, false);
	assert.equal(fake.calls.notify.length, 0);
	shouldThrow = false;
	await r.onPrompt("q2");
	assert.equal(r.disabled, false);
	assert.equal(fake.calls.notify.length, 1);
});

test("throws from rank or notify are swallowed and are not judge failures", async () => {
	const n = note("a.md", "DA", "ba");
	let rankThrows = true;
	let notifyThrows = false;
	const fake = makeFake({
		notes: [n],
		rank: () => {
			if (rankThrows) throw new Error("rank gone");
			return [{ id: idOf(n), score: 1 }];
		},
		judge: () => 0.9,
		notify: () => {
			if (notifyThrows) throw new Error("notify gone");
		},
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await assert.doesNotReject(r.onPrompt("q1"));
	assert.equal(r.disabled, false);
	assert.equal(fake.calls.judge.length, 0);
	rankThrows = false;
	notifyThrows = true;
	await assert.doesNotReject(r.onPrompt("q2"));
	assert.equal(r.disabled, false);
	notifyThrows = false;
	await r.onPrompt("q3");
	assert.equal(r.disabled, false);
});

test("topK passed to rank is 3 by default", async () => {
	const fake = makeFake({ notes: [], rank: () => [] });
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("hello");
	assert.equal(fake.calls.rank.length, 1);
	assert.equal(fake.calls.rank[0].k, 3);
});

test("empty prompt and missing tool queries call nothing", async () => {
	const fake = makeFake({ notes: [], rank: () => [] });
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("");
	await r.onPrompt("   ");
	assert.equal(fake.calls.listNotes, 0);
	assert.equal(fake.calls.rank.length, 0);
	assert.equal(fake.calls.judge.length, 0);
	assert.equal(fake.calls.notify.length, 0);
});

test("NaN and out-of-range judge values are failures", async () => {
	const mk = (name) => note(name, `D-${name}`, "b");
	const n1 = mk("n1.md");
	const n2 = mk("n2.md");
	const n3 = mk("n3.md");
	const byQuery = {
		q1: [{ id: idOf(n1), score: 1 }],
		q2: [{ id: idOf(n2), score: 1 }],
		q3: [{ id: idOf(n3), score: 1 }],
	};
	const fake = makeFake({
		notes: [n1, n2, n3],
		rank: (docs, query) => byQuery[query] ?? [],
		judge: (n) => {
			if (n.name === "n1.md") return NaN;
			if (n.name === "n2.md") return -0.1;
			return Infinity;
		},
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("q1");
	await r.onPrompt("q2");
	await r.onPrompt("q3");
	assert.equal(fake.calls.notify.length, 0);
	assert.equal(r.disabled, true);
});

test("a note declined for one query is judged again for another; an announced note is never judged again", async () => {
	const n = note("a.md", "DA", "ba");
	const answers = [0.1, 0.9];
	const fake = makeFake({ notes: [n], rank: () => [{ id: idOf(n), score: 1 }], judge: () => answers.shift() ?? 0.9 });
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("README typo");
	assert.equal(fake.calls.judge.length, 1);
	assert.equal(fake.calls.notify.length, 0);
	await r.onPrompt("README typo"); // same query: the "no" stands
	assert.equal(fake.calls.judge.length, 1);
	await r.onPrompt("docker build is slow"); // new query: asked again, now announced
	assert.equal(fake.calls.judge.length, 2);
	assert.equal(fake.calls.notify.length, 1);
	await r.onPrompt("another docker question");
	assert.equal(fake.calls.judge.length, 2);
});

test("a bash command is masked whole before its first line is kept: a key split across lines never reaches the judge", async () => {
	const n = note("a.md", "keys", "pem body");
	const fake = makeFake({ notes: [n], rank: () => [{ id: idOf(n), score: 1 }], judge: () => 0.1, mask: maskMemory });
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	const payload = "Q".repeat(600);
	const command = `printf '%s' '-----BEGIN ${"PRIVATE"} KEY-----${payload}\n-----END ${"PRIVATE"} KEY-----' > k.pem`;
	await r.onToolCall("bash", { command });
	assert.equal(fake.calls.rank.length, 1);
	assert.equal(fake.calls.rank[0].query.includes("QQQQQQQQQQ"), false);
	assert.equal(fake.calls.judge.length, 1);
	assert.equal(fake.calls.judge[0].context.includes("QQQQQQQQQQ"), false);
	assert.match(fake.calls.judge[0].context, /REDACTED/);
});

// ---- At most one recall injection per user request (2026-12-09). A request starts at onPrompt; a recaller that
// never received onPrompt (an Orca worker only gets tool calls) keeps the old behavior (10 s throttle + announced).

function makeRequestFake(count = 4, judgeImpl) {
	const notes = Array.from({ length: count }, (_, i) => note(`n${i + 1}.md`, `D${i + 1}`, `b${i + 1}`));
	// query -> the one note it ranks: "p1" -> n1, "a.ts" -> n1, ...; the map below is filled per test.
	const byQuery = {};
	const fake = makeFake({
		notes,
		rank: (_docs, query) => byQuery[query] ?? [],
		judge: judgeImpl ?? (() => 0.9),
	});
	const hit = (query, n) => {
		byQuery[query] = [{ id: idOf(n), score: 1 }];
	};
	return { notes, fake, hit };
}

test("one request: two qualifying tool calls inject once; the second call is skipped before ranking or judging", async () => {
	const { notes, fake, hit } = makeRequestFake();
	hit("a.ts", notes[0]);
	hit("b.ts", notes[1]);
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("fix the bug"); // nothing ranks for the prompt: no injection yet
	assert.equal(fake.calls.notify.length, 0);
	await r.onToolCall("edit", { path: "a.ts" });
	assert.deepEqual(fake.calls.notify, [[`recalled memory: D1 (${idOf(notes[0])})`]]);
	const rankCalls = fake.calls.rank.length;
	const judgeCalls = fake.calls.judge.length;
	fake.advance(11_000); // past the 10 s throttle: only the request cap can stop this one
	await r.onToolCall("edit", { path: "b.ts" });
	fake.advance(11_000);
	await r.onToolCall("bash", { command: "npm test" });
	assert.equal(fake.calls.notify.length, 1, "no second injection in the same request");
	assert.equal(fake.calls.rank.length, rankCalls, "a capped tool call must not rank");
	assert.equal(fake.calls.judge.length, judgeCalls, "a capped tool call must not judge");
});

test("one request: an injection from the prompt query also caps the request's tool calls", async () => {
	const { notes, fake, hit } = makeRequestFake();
	hit("how to test?", notes[0]);
	hit("a.ts", notes[1]);
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("how to test?");
	assert.equal(fake.calls.notify.length, 1);
	fake.advance(11_000);
	await r.onToolCall("edit", { path: "a.ts" });
	assert.equal(fake.calls.notify.length, 1);
	assert.equal(fake.calls.judge.length, 1);
});

test("a new prompt starts a new request: injection is possible again, by the prompt or by a tool call", async () => {
	const { notes, fake, hit } = makeRequestFake();
	hit("req1", notes[0]);
	hit("a.ts", notes[1]);
	hit("b.ts", notes[2]);
	hit("c.ts", notes[3]);
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("req1"); // request 1: injected by the prompt
	fake.advance(11_000);
	await r.onToolCall("edit", { path: "a.ts" }); // capped
	assert.equal(fake.calls.notify.length, 1);

	await r.onPrompt("req2 no hit"); // request 2: the prompt finds nothing, so a tool call may inject
	fake.advance(11_000);
	await r.onToolCall("edit", { path: "b.ts" });
	assert.deepEqual(fake.calls.notify[1], [`recalled memory: D3 (${idOf(notes[2])})`]);
	fake.advance(11_000);
	await r.onToolCall("edit", { path: "c.ts" }); // capped again
	assert.equal(fake.calls.notify.length, 2);

	hit("req3", notes[3]);
	await r.onPrompt("req3"); // request 3: the prompt injects
	assert.deepEqual(fake.calls.notify[2], [`recalled memory: D4 (${idOf(notes[3])})`]);
});

test("a prompt that is empty or not a string still starts a new request", async () => {
	for (const emptyPrompt of ["   ", "", undefined]) {
		const { notes, fake, hit } = makeRequestFake();
		hit("req1", notes[0]);
		hit("a.ts", notes[1]);
		const r = createRecaller(fake.deps, { threshold: 0.5 });
		await r.onPrompt("req1");
		fake.advance(11_000);
		await r.onToolCall("edit", { path: "a.ts" });
		assert.equal(fake.calls.notify.length, 1, "capped inside request 1");
		await r.onPrompt(emptyPrompt); // a run with no prompt text is still a new request
		fake.advance(11_000);
		await r.onToolCall("edit", { path: "a.ts" });
		assert.equal(fake.calls.notify.length, 2, `prompt ${JSON.stringify(emptyPrompt)}`);
	}
});

test("an announced note is never injected again, and trying it does not use up the request's one injection", async () => {
	const { notes, fake, hit } = makeRequestFake();
	hit("req1", notes[0]);
	hit("a.ts", notes[0]); // the same note again
	hit("b.ts", notes[1]);
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("req1"); // request 1 announces n1
	assert.equal(fake.calls.notify.length, 1);

	await r.onPrompt("req2 no hit"); // request 2
	fake.advance(11_000);
	await r.onToolCall("edit", { path: "a.ts" }); // ranks n1: already announced, so no judge and no injection
	assert.equal(fake.calls.judge.length, 1);
	assert.equal(fake.calls.notify.length, 1);
	fake.advance(11_000);
	await r.onToolCall("edit", { path: "b.ts" }); // the request still has its injection: n2 goes out
	assert.equal(fake.calls.notify.length, 2);
	assert.deepEqual(fake.calls.notify[1], [`recalled memory: D2 (${idOf(notes[1])})`]);
	assert.equal(fake.calls.judge.length, 2);
});

test("a declined or failed judgment does not use up the request's injection", async () => {
	const answers = [0.1, undefined, 0.9];
	const { notes, fake, hit } = makeRequestFake(3, () => answers.shift());
	hit("a.ts", notes[0]);
	hit("b.ts", notes[1]);
	hit("c.ts", notes[2]);
	const r = createRecaller(fake.deps, { threshold: 0.5, maxFailures: 3 });
	await r.onPrompt("req1");
	await r.onToolCall("edit", { path: "a.ts" }); // 0.1: declined
	fake.advance(11_000);
	await r.onToolCall("edit", { path: "b.ts" }); // undefined: judge failure
	fake.advance(11_000);
	await r.onToolCall("edit", { path: "c.ts" }); // 0.9: injected
	assert.equal(fake.calls.notify.length, 1);
	assert.deepEqual(fake.calls.notify[0], [`recalled memory: D3 (${idOf(notes[2])})`]);
});

test("a recaller that never received onPrompt keeps the old behavior: every tool call past the throttle may inject", async () => {
	const { notes, fake, hit } = makeRequestFake();
	hit("a.ts", notes[0]);
	hit("b.ts", notes[1]);
	hit("c.ts", notes[2]);
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	fake.setNow(0);
	await r.onToolCall("edit", { path: "a.ts" });
	fake.setNow(5_000);
	await r.onToolCall("edit", { path: "b.ts" }); // inside the 10 s throttle: ignored, as before
	assert.equal(fake.calls.notify.length, 1);
	fake.setNow(11_000);
	await r.onToolCall("edit", { path: "b.ts" });
	fake.setNow(22_000);
	await r.onToolCall("edit", { path: "c.ts" });
	assert.equal(fake.calls.notify.length, 3, "no per-request cap without a prompt");
	assert.deepEqual(
		fake.calls.notify.map((l) => l[0]),
		notes.slice(0, 3).map((n, i) => `recalled memory: D${i + 1} (${idOf(n)})`),
	);
});

test("two queries in flight in one request: only the first to finish injects; the other note stays available for the next request", async () => {
	const gates = { n1: deferred(), n2: deferred() };
	const { notes, fake, hit } = makeRequestFake(2, (n) => gates[n.name.replace(".md", "")].promise);
	hit("req1", notes[0]);
	hit("a.ts", notes[1]);
	hit("req2", notes[0]);
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	const p1 = r.onPrompt("req1"); // judging n1
	await waitFor(() => fake.calls.judge.length >= 1);
	const p2 = r.onToolCall("edit", { path: "a.ts" }); // nothing injected yet, so it runs and judges n2
	await waitFor(() => fake.calls.judge.length >= 2);
	gates.n2.resolve(0.9);
	await p2;
	assert.equal(fake.calls.notify.length, 1);
	assert.deepEqual(fake.calls.notify[0], [`recalled memory: D2 (${idOf(notes[1])})`]);
	gates.n1.resolve(0.9); // finishes second: the request already injected
	await p1;
	assert.equal(fake.calls.notify.length, 1, "the late result of the same request is dropped");

	await r.onPrompt("req2"); // next request: n1 was never announced, so it goes out now
	assert.equal(fake.calls.notify.length, 2);
	assert.deepEqual(fake.calls.notify[1], [`recalled memory: D1 (${idOf(notes[0])})`]);
});

test("capped tool calls still feed the recent-calls context of the next request", async () => {
	const { notes, fake, hit } = makeRequestFake();
	hit("req1", notes[0]);
	hit("req2", notes[1]);
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("req1"); // injects, so the tool call below is capped
	fake.advance(11_000);
	await r.onToolCall("edit", { path: "src/capped.ts" });
	await r.onPrompt("req2");
	const lastContext = fake.calls.judge[fake.calls.judge.length - 1].context;
	assert.equal(lastContext, "user prompt: req2\nrecent calls:\nedit src/capped.ts");
});

test("a full window skips listings, ranking and judging until the oldest lines expire", async () => {
	const notes = Array.from({ length: 60 }, (_, i) => note(`n${i}.md`, `D${i}`, "body"));
	const fake = makeFake({
		notes,
		rank: (docs, query, k) => docs.slice(Number(query) * k, (Number(query) + 1) * k),
		judge: () => 1,
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	for (let i = 0; i < 20; i++) {
		fake.setNow(i * 10_000);
		await r.onPrompt(String(i));
	}
	const counts = () => [fake.calls.listNotes, fake.calls.rank.length, fake.calls.judge.length, fake.calls.notify.flat().length];
	assert.deepEqual(counts(), [2, 2, 6, 4]);
	fake.setNow(599_999);
	await r.onToolCall("edit", { path: "2" });
	assert.deepEqual(counts(), [2, 2, 6, 4]);
	fake.setNow(600_000); // exactly the first batch expires
	await r.onPrompt("2");
	assert.deepEqual(counts(), [3, 3, 9, 6]);
	assert.match(fake.calls.judge.at(-1).context, /edit 2/);
});

test("overlapping worker queries recheck the last window slot when they finish", async () => {
	const gate = deferred();
	const { notes, fake, hit } = makeRequestFake(2, () => gate.promise);
	hit("a.ts", notes[0]);
	hit("b.ts", notes[1]);
	const r = createRecaller(fake.deps, { threshold: 0.5, perWindow: 1, toolThrottleMs: 0 });
	const a = r.onToolCall("edit", { path: "a.ts" });
	const b = r.onToolCall("edit", { path: "b.ts" });
	await waitFor(() => fake.calls.judge.length === 2);
	gate.resolve(1);
	await Promise.all([a, b]);
	assert.equal(fake.calls.notify.flat().length, 1);
});

for (const order of [[0, 1], [1, 0]]) {
	test(`late recall stays eligible for carry without spending another request's cap (finish ${order})`, async () => {
		const gates = [deferred(), deferred()];
		const { notes, fake, hit } = makeRequestFake(2, (n) => gates[notes.indexOf(n)].promise);
		hit("A", notes[0]);
		hit("B", notes[1]);
		const r = createRecaller(fake.deps, { threshold: 0.5 });
		const queries = [r.onPrompt("A"), r.onPrompt("B")];
		await waitFor(() => fake.calls.judge.length === 2);
		for (const i of order) {
			gates[i].resolve(1);
			await queries[i];
		}
		assert.deepEqual(fake.calls.notify.flat(), order.map((i) => `recalled memory: D${i + 1} (${idOf(notes[i])})`));
		await r.onToolCall("edit", { path: "already-injected.ts" });
		assert.equal(fake.calls.rank.length, 2);
	});
}

test("an old request's losing tool lookup cannot consume the next empty prompt's injection", async () => {
	const gate = deferred();
	const { notes, fake, hit } = makeRequestFake(3, (n) => n === notes[1] ? gate.promise : 1);
	hit("A", notes[0]);
	hit("late.ts", notes[1]);
	hit("next.ts", notes[2]);
	const r = createRecaller(fake.deps, { threshold: 0.5, toolThrottleMs: 0 });
	const a = r.onPrompt("A");
	const late = r.onToolCall("edit", { path: "late.ts" });
	await a;
	await r.onPrompt("");
	gate.resolve(1);
	await late;
	await r.onToolCall("edit", { path: "next.ts" });
	assert.deepEqual(fake.calls.notify.flat(), [0, 2].map((i) => `recalled memory: D${i + 1} (${idOf(notes[i])})`));
});

// ---- The hooks call onPrompt and onToolCall without awaiting: listing, tokenizing and ranking a large store must
// start after the hook returned, while the request, the context and the throttle are still taken at call time.

test("the scan starts after the call returns: no listing or ranking inside onPrompt or onToolCall, all of it afterwards", async () => {
	const { notes, fake, hit } = makeRequestFake();
	hit("req1", notes[0]);
	hit("a.ts", notes[1]);
	const r = createRecaller(fake.deps, { threshold: 0.5, toolThrottleMs: 0 });
	const p = r.onPrompt("req1");
	assert.equal(fake.calls.listNotes, 0, "onPrompt returned before listing");
	assert.equal(fake.calls.rank.length, 0);
	await p;
	assert.equal(fake.calls.listNotes, 1);
	assert.deepEqual(fake.calls.notify, [[`recalled memory: D1 (${idOf(notes[0])})`]]);

	await r.onPrompt("req2 no hit");
	const t = r.onToolCall("edit", { path: "a.ts" });
	assert.equal(fake.calls.listNotes, 2, "onToolCall returned before listing");
	await t;
	assert.equal(fake.calls.listNotes, 3);
	assert.equal(fake.calls.judge.at(-1).context, "user prompt: req2 no hit\nrecent calls:\nedit a.ts");
	assert.deepEqual(fake.calls.notify[1], [`recalled memory: D2 (${idOf(notes[1])})`]);
});

test("a prompt that arrives before the older prompt's scan ran leaves the older result its own request's slot", async () => {
	const { notes, fake, hit } = makeRequestFake();
	hit("A", notes[0]);
	hit("b.ts", notes[1]);
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	const a = r.onPrompt("A");
	const b = r.onPrompt("B no hit"); // request B starts while A has not listed yet
	await Promise.all([a, b]);
	assert.deepEqual(fake.calls.judge.map((j) => j.context), ["user prompt: A\nrecent calls:\n(none)"], "A keeps the context of its call");
	assert.equal(fake.calls.notify.length, 1, "A injects into request A");
	await r.onToolCall("edit", { path: "b.ts" });
	assert.equal(fake.calls.notify.length, 2, "request B still has its injection");
	assert.deepEqual(fake.calls.notify[1], [`recalled memory: D2 (${idOf(notes[1])})`]);
});

test("a note written during an older scan is found by the next scan even when the older listing resolves after it", async () => {
	const a = note("a.md", "DA", "ba");
	const z = note("z.md", "DZ", "bz"); // written after scan A listed, before scan B listed
	const listA = deferred();
	const rankB = deferred();
	let lists = 0;
	const fake = makeFake({
		listNotes: () => (++lists === 1 ? listA.promise : [a, z]),
		rank: (_docs, query) => (query === "B" ? rankB.promise : []),
		judge: () => 0.9,
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	const pa = r.onPrompt("A");
	const pb = r.onPrompt("B");
	await waitFor(() => fake.calls.rank.length === 1); // B listed z and is ranking
	listA.resolve([a]); // A's older listing lands while B ranks
	await waitFor(() => fake.calls.rank.length === 2);
	rankB.resolve([{ id: idOf(z), score: 1 }]);
	await Promise.all([pa, pb]);
	assert.deepEqual(fake.calls.judge.map((j) => j.note.name), ["z.md"]);
	assert.deepEqual(fake.calls.notify, [[`recalled memory: DZ (${idOf(z)})`]]);
});

test("shutdown before the scan ran lists, ranks and judges nothing", async () => {
	const { notes, fake, hit } = makeRequestFake();
	hit("A", notes[0]);
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	const a = r.onPrompt("A");
	r.shutdown();
	await a;
	assert.deepEqual([fake.calls.listNotes, fake.calls.rank.length, fake.calls.judge.length, fake.calls.notify.length], [0, 0, 0, 0]);
});

test("the docs passed to rank are the same objects while no note changed; a changed note gets a new object, the others keep theirs", async () => {
	const a = note("a.md", "DA", "ba");
	const b = note("b.md", "DB", "bb");
	let listed = [a, b];
	const fake = makeFake({ listNotes: () => listed.map((n) => ({ ...n })), rank: () => [] });
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await r.onPrompt("q1");
	await r.onPrompt("q2");
	const [first, second] = fake.calls.rank.map((c) => c.docs);
	assert.equal(second, first, "unchanged notes: the same array");
	listed = [a, { ...b, body: "bb changed" }];
	await r.onPrompt("q3");
	const third = fake.calls.rank[2].docs;
	assert.notEqual(third, first);
	assert.equal(third[0], first[0], "the unchanged note keeps its object (and so its tokens)");
	assert.notEqual(third[1], first[1]);
	assert.deepEqual(third[1], { id: idOf(b), text: "DB\nbb changed" });
});

test("an async listNotes and an async rank are awaited like sync ones, and a rejection is swallowed like a throw", async () => {
	const n = note("a.md", "DA", "ba");
	let rejectRank = true;
	const fake = makeFake({
		listNotes: async () => [n],
		rank: async () => {
			if (rejectRank) throw new Error("rank gone");
			return [{ id: idOf(n), score: 1 }];
		},
		judge: () => 0.9,
	});
	const r = createRecaller(fake.deps, { threshold: 0.5 });
	await assert.doesNotReject(r.onPrompt("q1"));
	assert.equal(fake.calls.notify.length, 0);
	rejectRank = false;
	await r.onPrompt("q2");
	assert.deepEqual(fake.calls.notify, [[`recalled memory: DA (${idOf(n)})`]]);
});
