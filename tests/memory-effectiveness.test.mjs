import assert from "node:assert/strict";
import { test } from "node:test";
import { handleEffectiveness, recordDeferral } from "../extensions/xiegent-memory/effectiveness.ts";

function recall(id) {
	return { id, type: "custom", customType: "xiegent-memory:recall", data: { lines: ["private note", "file.md"] } };
}

function branch(...entries) {
	const append = (customType, data) => entries.push({ id: `entry-${entries.length}`, type: "custom", customType, data });
	const run = (args, language = "en") => handleEffectiveness(args, entries, append, language);
	return { entries, append, run };
}

test("feedback rates only the latest recorded batch and stores no lines or file names", () => {
	const latest = recall("second");
	latest.data.parentToolCallId = "tool-call";
	const { entries, run } = branch(recall("first"), latest);
	assert.match(run("feedback helpful"), /recorded/i);
	assert.deepEqual(entries[2], {
		id: "entry-2", type: "custom", customType: "xiegent-memory:feedback", data: { recallId: "second", rating: "helpful" },
	});
	const stats = run("stats");
	assert.match(stats, /recall batches: 2/i);
	assert.match(stats, /helpful: 1/i);
	assert.match(stats, /unrated: 1/i);
	assert.equal(entries.length, 3);
});

test("only unrelated commands fall through; invalid requests do not append", () => {
	const { run, entries } = branch(recall("one"));
	for (const args of ["", "statsmore", "feedbacks", "search notes"]) assert.equal(run(args), undefined);
	for (const args of ["stats helpful", "feedback", "feedback maybe", "feedback helpful extra", "feedback __proto__"]) {
		assert.match(run(args), /Usage: \/memory/);
		assert.match(run(args, "ko"), /사용법: \/memory/);
	}
	assert.equal(entries.length, 1);
	const empty = branch();
	assert.match(empty.run("feedback repeated"), /no recall/i);
	assert.match(empty.run("feedback repeated", "ko"), /없습니다/);
	assert.equal(empty.entries.length, 0);
});

function unavailable() {
	throw new Error("private error details");
}

test("absent and throwing storage do not claim feedback success or leak error details", () => {
	for (const append of [undefined, unavailable]) {
		const entries = [recall("one")];
		const error = handleEffectiveness("feedback helpful", entries, append, "en");
		assert.match(error, /could not record/i);
		assert.doesNotMatch(error, /private/);
		assert.match(handleEffectiveness("feedback helpful", entries, append, "ko"), /기록할 수 없/);
		assert.match(handleEffectiveness("stats", entries, append, "en"), /unrated: 1/i);
	}
});

test("reopening a branch counts only the last valid feedback per recorded batch", () => {
	const { entries, run } = branch(recall("a"));
	run("feedback helpful");
	run("feedback helpful");
	assert.match(run("stats"), /Helpful: 1/);
	run("feedback irrelevant");
	entries.push(recall("b"));
	assert.match(run("  feedback   repeated  ", "ko"), /기록했습니다/);
	const last = entries.at(-1);
	entries.push({ ...last, id: "invalid", data: { recallId: "b", rating: "wrong" } });
	const stats = branch(...structuredClone(entries)).run("stats", "ko");
	assert.match(stats, /검색 알림 묶음: 2/);
	assert.match(stats, /도움: 0 · 무관: 1 · 같은 실수 재발: 1 · 미평가: 0/);
	const other = branch(last, recall("b"), recall("c"), entries[1]);
	assert.match(other.run("stats"), /Unrated: 2/);
});

test("malformed entries, redisplay and duplicate IDs do not change the latest batch", () => {
	const { run, entries } = branch(
		recall("a"), recall("b"), recall("a"), null, {}, recall(undefined), recall(7), recall(""), recall("  "),
		{ ...recall("message"), type: "custom_message" }, { ...recall("candidate"), customType: "candidate" },
		{ ...recall("missing"), data: undefined }, { ...recall("none"), data: null },
		...[[], [""], ["   "], [7], ["valid", null], "text"].map((lines, i) => ({ ...recall(`bad-${i}`), data: { lines } })),
	);
	assert.match(run("stats"), /recall batches: 2/i);
	run("feedback irrelevant");
	assert.deepEqual(entries.at(-1).data, { recallId: "b", rating: "irrelevant" });
});

test("deferrals are best effort, content-free and distinct from recall batches", () => {
	assert.equal(recordDeferral(undefined), undefined);
	assert.equal(recordDeferral(unavailable), undefined);
	const { entries, append, run } = branch();
	recordDeferral(append);
	recordDeferral(append);
	const [first] = entries;
	assert.deepEqual(first, { id: "entry-0", type: "custom", customType: "xiegent-memory:deferral", data: {} });
	entries.push(first, { ...first, id: "bad", data: { note: "invalid" } }, { ...first, id: "missing", data: null });
	assert.match(run("feedback helpful"), /no recall/i);
	assert.match(run("stats"), /recall batches: 0/i);
	assert.match(run("stats"), /Selective deferrals: 2/);
	assert.match(run("stats", "ko"), /선별 보류: 2/);
});
