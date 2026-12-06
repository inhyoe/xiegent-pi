import { test } from "node:test";
import assert from "node:assert/strict";
import { rank, tokenize } from "../extensions/xiegent-memory/bm25.ts";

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

test("empty inputs return []", () => {
	const docs = [{ id: "a", text: "hello world" }];
	assert.deepEqual(rank([], "hello", 3), []);
	assert.deepEqual(rank(docs, "", 3), []);
	assert.deepEqual(rank(docs, "!!!", 3), []);
	assert.deepEqual(rank(docs, "hello", 0), []);
	assert.deepEqual(rank(docs, "hello", -1), []);
});
