import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { drainNew } from "../extensions/shared/task-mailbox.ts";

const dir = path.resolve("virtual-attempt");
const other = path.resolve("other-virtual-attempt");
function fake(t) {
	const files = new Map();
	const reads = [];
	t.mock.method(fs, "readdirSync", (d) => [...files.keys()].filter((f) => path.dirname(f) === d).map((f) => path.basename(f)));
	t.mock.method(fs, "readFileSync", (f) => {
		reads.push(f);
		if (!files.has(f)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
		return files.get(f);
	});
	return {
		reads,
		raw: (root, sub, name, data) => files.set(path.join(root, sub, name), data),
		put: (root, sub, name, rec) => files.set(path.join(root, sub, name), JSON.stringify(rec)),
	};
}
const question = (id) => ({ id, question: id, at: 1 });
const report = (text) => ({ text, at: 1 });

test("unchanged polls neither re-read acknowledged payloads nor recheck their expiry", (t) => {
	const f = fake(t);
	for (let i = 0; i < 200; i++) f.put(dir, "questions", `q${i}.json`, question(`q${i}`));
	for (let i = 0; i < 300; i++) f.put(dir, "reports", `r${i}.json`, report(`r${i}`));
	const first = drainNew(dir);
	assert.equal(first.questions.length, 200);
	assert.equal(first.reports.length, 300);
	const acknowledged = JSON.parse(JSON.stringify(first.cursor)); // restored across a reload
	f.reads.length = 0;
	for (let i = 0; i < 10; i++) {
		const poll = drainNew(dir, acknowledged);
		assert.equal(poll.questions.length + poll.reports.length, 0);
	}
	assert.equal(f.reads.length, 0);
	f.put(dir, "questions", "new.json", question("new"));
	f.put(dir, "questions", "expired.json", question("expired"));
	f.put(dir, "expired", "expired.json", { id: "expired", at: 2, reason: "timeout" });
	const later = drainNew(dir, acknowledged);
	assert.deepEqual(later.questions.map((q) => q.id), ["new"]);
	assert.equal(f.reads.length, 4); // new/expired question and each expiry check
});

test("corrupt entries are retried on repair and unacknowledged drains can redeliver", (t) => {
	const f = fake(t);
	f.raw(dir, "reports", "repaired.json", "{");
	f.raw(dir, "questions", "repaired.json", "{");
	const before = drainNew(dir);
	assert.equal(before.questions.length + before.reports.length, 0);
	f.put(dir, "questions", "repaired.json", question("repaired"));
	f.put(dir, "reports", "repaired.json", report("repaired report"));
	const d = drainNew(dir, before.cursor);
	assert.equal(d.questions.length + d.reports.length, 2);
	assert.equal(drainNew(dir, before.cursor).questions.length, 1, "delivery refusal keeps the old cursor");
	assert.equal(drainNew(dir, d.cursor).reports.length, 0);
});

test("a new retry mailbox can publish files with previously acknowledged names", (t) => {
	const f = fake(t);
	f.put(dir, "questions", "first.json", question("first"));
	f.put(dir, "reports", "first.json", report("old"));
	const first = drainNew(dir);
	f.put(other, "questions", "first.json", question("first"));
	f.put(other, "reports", "first.json", report("new"));
	const retried = drainNew(other, first.cursor);
	assert.equal(retried.questions.length, 1);
	assert.deepEqual(retried.reports.map((r) => r.text), ["new"]);
	const oldCleanup = drainNew(dir, retried.cursor);
	assert.equal(oldCleanup.questions.length + oldCleanup.reports.length, 0, "old cleanup does not redeliver");
	assert.equal(drainNew(other, oldCleanup.cursor).reports.length, 0, "old cleanup preserves the current attempt cursor");
});

test("legacy cursor IDs do not re-notify when files are first indexed", (t) => {
	const f = fake(t);
	f.put(dir, "questions", "known.json", question("known"));
	f.put(dir, "reports", "known.json", report("known"));
	const indexed = drainNew(dir, { questions: ["known"], reports: ["known.json"] });
	assert.equal(indexed.questions.length + indexed.reports.length, 0);
	f.reads.length = 0;
	drainNew(dir, indexed.cursor);
	assert.equal(f.reads.length, 0);
});
