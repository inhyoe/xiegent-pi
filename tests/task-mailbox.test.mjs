// The task mailbox transport (extensions/shared/task-mailbox.ts): the on-disk per-task dir
// the lead and a background child share, plus the PI_TASK_MAILBOX key in task-env.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
	answerQuestion,
	createMailbox,
	drainNew,
	emptyCursor,
	expireQuestion,
	pendingQuestions,
	postQuestion,
	postReport,
	sendInstruction,
	takeInstructions,
	waitForAnswer,
} from "../extensions/shared/task-mailbox.ts";
import { encodeTaskEnv, readTaskEnv, TASK_MAILBOX_ENV } from "../extensions/shared/task-env.ts";

function freshDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-"));
	createMailbox(dir);
	return dir;
}

function allFiles(dir) {
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...allFiles(full));
		else out.push(full);
	}
	return out;
}

const BASE_ENV = {
	depth: 1,
	bashAllow: [],
	gitWrite: false,
	files: [],
	mustRead: [],
	mustReport: [],
};

test("question round trip: post, pending, answer, wait resolves", async () => {
	const dir = freshDir();
	const id = postQuestion(dir, "which model?");
	assert.equal(typeof id, "string");
	assert.ok(id.length > 0);
	assert.deepEqual(pendingQuestions(dir).map((q) => q.id), [id]);
	assert.equal(answerQuestion(dir, id, "model-b"), true);
	assert.deepEqual(pendingQuestions(dir), []);
	assert.equal(await waitForAnswer(dir, id, { timeoutMs: 1000, pollMs: 10 }), "model-b");
});

test("waitForAnswer resolves when the answer appears later", async () => {
	const dir = freshDir();
	const id = postQuestion(dir, "later?");
	const pending = waitForAnswer(dir, id, { timeoutMs: 5000, pollMs: 10 });
	setTimeout(() => answerQuestion(dir, id, "yes"), 50);
	assert.equal(await pending, "yes");
});

test("waitForAnswer times out to undefined", async () => {
	const dir = freshDir();
	const id = postQuestion(dir, "nobody answers?");
	assert.equal(await waitForAnswer(dir, id, { timeoutMs: 60, pollMs: 10 }), undefined);
	assert.deepEqual(pendingQuestions(dir).map((q) => q.id), [id]);
});

test("waitForAnswer aborts on signal", async () => {
	const dir = freshDir();
	const id = postQuestion(dir, "aborted?");
	const c = new AbortController();
	const pending = waitForAnswer(dir, id, { timeoutMs: 5000, pollMs: 10, signal: c.signal });
	setTimeout(() => c.abort(), 30);
	assert.equal(await pending, undefined);
	assert.equal(
		await waitForAnswer(dir, id, { timeoutMs: 5000, signal: AbortSignal.abort() }),
		undefined,
	);
});

test("answerQuestion returns false for unknown or already-answered ids", async () => {
	const dir = freshDir();
	assert.equal(answerQuestion(dir, "no-such-id", "x"), false);
	assert.equal(answerQuestion(dir, "../escape", "x"), false);
	const id = postQuestion(dir, "once?");
	assert.equal(answerQuestion(dir, id, "first"), true);
	assert.equal(answerQuestion(dir, id, "second"), false);
	assert.equal(await waitForAnswer(dir, id, { timeoutMs: 100, pollMs: 10 }), "first");
});

test("takeInstructions consumes once and preserves order", () => {
	const dir = freshDir();
	sendInstruction(dir, "first");
	sendInstruction(dir, "second");
	sendInstruction(dir, "third");
	assert.deepEqual(takeInstructions(dir), ["first", "second", "third"]);
	assert.deepEqual(takeInstructions(dir), []);
});

test("drainNew returns only new items across calls", () => {
	const dir = freshDir();
	const q1 = postQuestion(dir, "q1?");
	postReport(dir, "r1");
	const d1 = drainNew(dir, emptyCursor());
	assert.deepEqual(d1.questions.map((q) => q.id), [q1]);
	assert.deepEqual(d1.reports.map((r) => r.text), ["r1"]);

	const d2 = drainNew(dir, d1.cursor);
	assert.deepEqual(d2.questions, []);
	assert.deepEqual(d2.reports, []);

	const q2 = postQuestion(dir, "q2?");
	postReport(dir, "r2");
	const d3 = drainNew(dir, d2.cursor);
	assert.deepEqual(d3.questions.map((q) => q.id), [q2]);
	assert.deepEqual(d3.reports.map((r) => r.text), ["r2"]);
});

test("corrupt and partial files are skipped, never throw", async () => {
	const dir = freshDir();
	fs.writeFileSync(path.join(dir, "questions", "bad.json"), "{not json");
	fs.writeFileSync(path.join(dir, "questions", "wrong.json"), JSON.stringify({ nope: 1 }));
	fs.writeFileSync(path.join(dir, "reports", "bad.json"), "[1,2");
	fs.writeFileSync(path.join(dir, "inbox", "bad.json"), JSON.stringify({ message: 42 }));
	const id = postQuestion(dir, "real?");
	fs.writeFileSync(path.join(dir, "answers", `${id}.json`), "{partial");
	assert.deepEqual(pendingQuestions(dir).map((q) => q.id), [id]);
	const drained = drainNew(dir, emptyCursor());
	assert.deepEqual(drained.questions.map((q) => q.id), [id]);
	assert.deepEqual(drained.reports, []);
	assert.deepEqual(takeInstructions(dir), []);
	assert.equal(await waitForAnswer(dir, id, { timeoutMs: 60, pollMs: 10 }), undefined);
	assert.equal(answerQuestion(dir, id, "repaired"), true);
	assert.equal(await waitForAnswer(dir, id, { timeoutMs: 100, pollMs: 10 }), "repaired");
});

test("atomic writes leave no temp files behind", () => {
	const dir = freshDir();
	for (let i = 0; i < 5; i++) {
		const id = postQuestion(dir, `q${i}?`);
		answerQuestion(dir, id, `a${i}`);
		postReport(dir, `r${i}`);
		sendInstruction(dir, `m${i}`);
	}
	takeInstructions(dir);
	const names = allFiles(dir).map((f) => path.basename(f));
	assert.ok(names.length > 0);
	for (const n of names) {
		assert.ok(!n.startsWith(".tmp"), `temp file left behind: ${n}`);
		assert.ok(!n.endsWith(".tmp"), `temp file left behind: ${n}`);
		assert.ok(n.endsWith(".json"), `unexpected file: ${n}`);
	}
});

test("expireQuestion closes the question: no longer pending, unanswerable, skipped by drainNew", () => {
	const dir = freshDir();
	const id = postQuestion(dir, "which way?");
	assert.equal(expireQuestion(dir, id, "timeout"), true);
	assert.deepEqual(pendingQuestions(dir), []);
	assert.equal(answerQuestion(dir, id, "too late"), false);
	const drained = drainNew(dir, emptyCursor());
	assert.deepEqual(drained.questions, []);
	// Expiry marker is on disk with reason and timestamp.
	const marker = JSON.parse(fs.readFileSync(path.join(dir, "expired", `${id}.json`), "utf8"));
	assert.equal(marker.id, id);
	assert.equal(marker.reason, "timeout");
	assert.equal(typeof marker.at, "number");
	// Second expiry is a no-op.
	assert.equal(expireQuestion(dir, id, "timeout"), false);
});

test("expireQuestion keeps an existing answer and returns false", () => {
	const dir = freshDir();
	const id = postQuestion(dir, "decided?");
	assert.equal(answerQuestion(dir, id, "yes"), true);
	assert.equal(expireQuestion(dir, id, "timeout"), false);
	assert.ok(!fs.existsSync(path.join(dir, "expired", `${id}.json`)));
	assert.equal(answerQuestion(dir, id, "again"), false);
});

test("expireQuestion returns false for unknown or unsafe ids", () => {
	const dir = freshDir();
	assert.equal(expireQuestion(dir, "no-such-id", "timeout"), false);
	assert.equal(expireQuestion(dir, "../escape", "aborted"), false);
});

test("mailbox without an expired/ dir still works", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-old-"));
	for (const sub of ["questions", "answers", "reports", "inbox"]) {
		fs.mkdirSync(path.join(dir, sub), { recursive: true });
	}
	const id = postQuestion(dir, "old mailbox?");
	assert.deepEqual(pendingQuestions(dir).map((q) => q.id), [id]);
	assert.deepEqual(drainNew(dir, emptyCursor()).questions.map((q) => q.id), [id]);
	assert.equal(expireQuestion(dir, id, "aborted"), true);
	assert.deepEqual(pendingQuestions(dir), []);
	assert.equal(answerQuestion(dir, id, "late"), false);
});

test("task-env carries PI_TASK_MAILBOX, empty string reads back as absent", () => {
	assert.equal(TASK_MAILBOX_ENV, "PI_TASK_MAILBOX");
	assert.equal(encodeTaskEnv({ ...BASE_ENV, mailbox: "/tmp/mb-1" })[TASK_MAILBOX_ENV], "/tmp/mb-1");
	assert.equal(encodeTaskEnv({ ...BASE_ENV })[TASK_MAILBOX_ENV], "");
	assert.equal(readTaskEnv(encodeTaskEnv({ ...BASE_ENV, mailbox: "/tmp/mb-1" })).mailbox, "/tmp/mb-1");
	const bare = readTaskEnv(encodeTaskEnv({ ...BASE_ENV }));
	assert.equal(bare.mailbox, undefined);
	assert.equal("mailbox" in bare, false);
	assert.deepEqual(bare, { ...BASE_ENV, finalFormat: undefined, finalHint: undefined });
});
