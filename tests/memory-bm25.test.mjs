import { test } from "node:test";
import assert from "node:assert/strict";
import { rank, rankInSlices, tokenize } from "../extensions/xiegent-memory/bm25.ts";

test("tokenize splits CJK runs into overlapping bigrams", () => {
	assert.deepEqual(tokenize("로그인 개선 Auth.ts"), ["로그", "그인", "개선", "auth", "ts"]);
});

test("tokenize splits mixed runs and single CJK characters", () => {
	assert.deepEqual(tokenize("api키"), ["api", "키"]);
	assert.deepEqual(tokenize("키"), ["키"]);
});

test("tokenize splits punctuation and paths", () => {
	assert.deepEqual(tokenize("src/auth.ts"), ["src", "auth", "ts"]);
	assert.deepEqual(tokenize("hello, world!"), ["hello", "world"]);
});

test("a Korean query ranks the Korean note first", () => {
	const docs = [
		{ id: "en1", text: "payment checkout flow" },
		{ id: "ko", text: "로그인 개선 방법" },
		{ id: "en2", text: "deploy pipeline script" },
	];
	const hits = rank(docs, "로그인 개선", 3);
	assert.equal(hits[0].id, "ko");
	assert.ok(hits[0].score > 0);
});

test("a document with no shared token is absent", () => {
	const hits = rank(
		[
			{ id: "a", text: "apple pie recipe" },
			{ id: "b", text: "car engine repair" },
		],
		"apple",
		3,
	);
	assert.deepEqual(hits.map((h) => h.id), ["a"]);
});

test("k limits the result", () => {
	const docs = [
		{ id: "a", text: "apple pie" },
		{ id: "b", text: "apple tart" },
		{ id: "c", text: "apple cake" },
	];
	const hits = rank(docs, "apple", 2);
	assert.equal(hits.length, 2);
});

test("an exact score tie is ordered by id", () => {
	const hits = rank(
		[
			{ id: "b", text: "hello world" },
			{ id: "a", text: "hello world" },
		],
		"hello",
		2,
	);
	assert.deepEqual(hits.map((h) => h.id), ["a", "b"]);
	assert.equal(hits[0].score, hits[1].score);
});

test("a document whose text changed is ranked by the new text, in the same array and in a new array around the same objects", () => {
	const a = { id: "a", text: "apple pie" };
	const b = { id: "b", text: "car engine" };
	const docs = [a, b];
	assert.deepEqual(rank(docs, "apple", 3).map((h) => h.id), ["a"]);
	a.text = "car tyre"; // changed in place: its cached tokens must not be used
	assert.deepEqual(rank(docs, "apple", 3), []);
	assert.deepEqual(rank(docs, "car", 3).map((h) => h.id), ["a", "b"]);
	const c = { id: "c", text: "apple tart" };
	assert.deepEqual(rank([a, b, c], "apple", 3).map((h) => h.id), ["c"]);
	assert.deepEqual(rank([b, c], "car", 3).map((h) => h.id), ["b"], "df is counted over the new array only");
});

test("rankInSlices gives rank's hits and lets the event loop run while it tokenizes a large cold corpus", async () => {
	const docs = Array.from({ length: 3000 }, (_, i) => ({ id: `d${i}`, text: `${"lorem ipsum dolor sit amet ".repeat(40)} word${i} 로그인 개선 방법` }));
	let ticks = 0;
	let ticking = true;
	const tick = () => {
		ticks += 1;
		if (ticking) setImmediate(tick);
	};
	setImmediate(tick);
	const hits = await rankInSlices(docs, "word7 로그인", 3);
	ticking = false;
	assert.ok(ticks > 1, `other callbacks ran during the tokenizing (${ticks} ticks)`);
	assert.deepEqual(hits, rank(docs.map((d) => ({ ...d })), "word7 로그인", 3));
	assert.equal(hits[0].id, "d7");
});

test("rankInSlices scores a long query in slices too, with rank's hits, order and scores", async () => {
	const words = Array.from({ length: 2000 }, (_, i) => `term${i}`);
	const docs = Array.from({ length: 1200 }, (_, i) => ({ id: `d${i}`, text: words.filter((_w, j) => (i * 7 + j * 13) % 11 === 0).join(" ") }));
	const query = words.join(" ");
	const expected = rank(docs, query, 50); // warm: only the scoring is left to slice
	let ticks = 0;
	let ticking = true;
	const tick = () => {
		ticks += 1;
		if (ticking) setImmediate(tick);
	};
	setImmediate(tick);
	const hits = await rankInSlices(docs, query, 50);
	ticking = false;
	assert.ok(ticks > 1, `other callbacks ran during the scoring (${ticks} ticks)`);
	assert.deepEqual(hits, expected);
	assert.deepEqual(await rankInSlices(docs, "!!!", 3), []);
	assert.deepEqual(await rankInSlices(docs, query, 0), []);
});

test("empty inputs return []", () => {
	const docs = [{ id: "a", text: "hello world" }];
	assert.deepEqual(rank([], "hello", 3), []);
	assert.deepEqual(rank(docs, "", 3), []);
	assert.deepEqual(rank(docs, "!!!", 3), []);
	assert.deepEqual(rank(docs, "hello", 0), []);
	assert.deepEqual(rank(docs, "hello", -1), []);
});
