// Child->lead communication tools (extensions/xiegent-task/child-comm.ts): ask_lead blocks
// for a lead answer through the task mailbox, report_lead sends a non-blocking progress note.
// Temp dirs isolate the mailbox files; nothing touches git.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ASK_LEAD_CANCELLED, registerChildComm } from "../extensions/xiegent-task/child-comm.ts";
import { TASK_MAILBOX_ENV } from "../extensions/shared/task-env.ts";
import {
	answerQuestion,
	createMailbox,
	drainNew,
	pendingQuestions,
} from "../extensions/shared/task-mailbox.ts";

function fakePi() {
	const tools = [];
	return {
		tools,
		pi: { registerTool(t) { tools.push(t); } },
		byName(name) { return tools.find((t) => t.name === name); },
	};
}

function mailboxDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "child-comm-"));
	createMailbox(dir);
	return dir;
}

function textOf(result) {
	assert.equal(result.details, undefined);
	assert.equal(result.content.length, 1);
	assert.equal(result.content[0].type, "text");
	return result.content[0].text;
}

test("registers no tools without a mailbox", () => {
	const without = fakePi();
	registerChildComm(without.pi, {});
	assert.equal(without.tools.length, 0);

	const depthOnly = fakePi();
	registerChildComm(depthOnly.pi, { PI_TASK_DEPTH: "1" });
	assert.equal(depthOnly.tools.length, 0);
});

test("registers ask_lead and report_lead with a mailbox", () => {
	const dir = mailboxDir();
	const f = fakePi();
	registerChildComm(f.pi, { [TASK_MAILBOX_ENV]: dir });
	assert.deepEqual(f.tools.map((t) => t.name).sort(), ["ask_lead", "report_lead"]);
});

test("builds parameter schemas through the caller-provided Type", () => {
	const dir = mailboxDir();
	const f = fakePi();
	const calls = [];
	const fakeType = {
		String: (opts) => (calls.push(["String", opts]), { $kind: "string" }),
		Number: (opts) => (calls.push(["Number", opts]), { $kind: "number" }),
		Optional: (s) => (calls.push(["Optional", s]), { $kind: "optional" }),
		Object: (props) => (calls.push(["Object", props]), { $kind: "object" }),
	};
	registerChildComm(f.pi, { [TASK_MAILBOX_ENV]: dir }, { Type: fakeType });
	assert.equal(f.byName("ask_lead").parameters.$kind, "object");
	assert.equal(f.byName("report_lead").parameters.$kind, "object");
	assert.equal(calls.filter(([m]) => m === "Object").length, 2);
	assert.equal(calls.filter(([m]) => m === "String").length, 2);
	assert.equal(calls.filter(([m]) => m === "Number").length, 1);
	assert.equal(calls.filter(([m]) => m === "Optional").length, 1);
});

test("falls back to plain JSON schemas without deps.Type", () => {
	const dir = mailboxDir();
	const f = fakePi();
	registerChildComm(f.pi, { [TASK_MAILBOX_ENV]: dir });
	assert.deepEqual(f.byName("ask_lead").parameters, {
		type: "object",
		properties: {
			question: {
				type: "string",
				description: "The question for the lead. Keep it short, with concrete options when possible.",
			},
			timeoutMinutes: {
				type: "number",
				description: "Minutes to wait for the lead's answer. Default 10, clamped to 1-30.",
			},
		},
		required: ["question"],
	});
	assert.deepEqual(f.byName("report_lead").parameters, {
		type: "object",
		properties: {
			text: { type: "string", description: "The finding to report to the lead." },
		},
		required: ["text"],
	});
});

test("ask_lead returns the answer written later by answerQuestion", async () => {
	const dir = mailboxDir();
	const f = fakePi();
	registerChildComm(f.pi, { [TASK_MAILBOX_ENV]: dir }, { pollMs: 5 });
	const ask = f.byName("ask_lead");

	const pending = ask.execute("call-1", { question: "A or B?" }, undefined);
	let id;
	for (let i = 0; i < 200 && !id; i++) {
		await new Promise((r) => setTimeout(r, 5));
		const open = pendingQuestions(dir);
		if (open.length) id = open[0].id;
	}
	assert.ok(id, "the question should be posted to the mailbox");
	assert.equal(answerQuestion(dir, id, "Go with B."), true);
	assert.equal(textOf(await pending), "Lead answered: Go with B.");
});

test("ask_lead times out without granting approval and expires the question", async () => {
	const dir = mailboxDir();
	const f = fakePi();
	let nowMs = 1_000;
	registerChildComm(
		f.pi,
		{ [TASK_MAILBOX_ENV]: dir },
		{ now: () => nowMs, sleep: async (ms) => { nowMs += ms; } },
	);
	const ask = f.byName("ask_lead");
	const result = await ask.execute("call-1", { question: "Which way?" }, undefined);
	const text = textOf(result);
	assert.match(text, /^No answer from the lead within 10 minutes\./);
	assert.match(text, /No approval was given/);
	assert.match(text, /only with reversible work already authorized/);
	assert.match(text, /report what is blocked and which decision you need/);
	assert.doesNotMatch(text, /Decide yourself/i);
	// The dead question stays unanswerable so a later task_send cannot land on it.
	assert.deepEqual(pendingQuestions(dir), []);
	const drained = drainNew(dir);
	assert.deepEqual(drained.questions, []);
	assert.equal(answerQuestion(dir, drained.cursor.questions[0], "late"), false);
});

test("ask_lead treats an empty answer as no approval", async () => {
	const dir = mailboxDir();
	const f = fakePi();
	registerChildComm(f.pi, { [TASK_MAILBOX_ENV]: dir }, {
		waitForAnswer: async (d, id) => {
			assert.equal(answerQuestion(d, id, "  "), true);
			return "  ";
		},
	});
	const result = await f.byName("ask_lead").execute("call-1", { question: "May I change the agreed behavior?" });
	assert.match(textOf(result), /No approval was given/);
	assert.doesNotMatch(textOf(result), /^Lead answered:/);
});

test("ask_lead returns an answer written at the deadline", async () => {
	const dir = mailboxDir();
	const f = fakePi();
	registerChildComm(
		f.pi,
		{ [TASK_MAILBOX_ENV]: dir },
		{
			// Simulates the race: the lead's answer lands just as the wait gives up.
			waitForAnswer: async (d, id) => {
				answerQuestion(d, id, "Go with B.");
				return undefined;
			},
		},
	);
	const ask = f.byName("ask_lead");
	assert.equal(textOf(await ask.execute("call-1", { question: "A or B?" }, undefined)), "Lead answered: Go with B.");
});

test("ask_lead recovers an answer written while expiring on timeout", async () => {
	const dir = mailboxDir();
	const f = fakePi();
	registerChildComm(
		f.pi,
		{ [TASK_MAILBOX_ENV]: dir },
		{
			// Reproduces the race: the lead's answer lands after the final
			// readLateAnswer but before expireQuestion notices it.
			waitForAnswer: async () => undefined,
			expireQuestion: (d, id, reason) => {
				assert.equal(reason, "timeout");
				assert.equal(answerQuestion(d, id, "Late B."), true);
				return false;
			},
		},
	);
	const ask = f.byName("ask_lead");
	assert.equal(textOf(await ask.execute("call-1", { question: "A or B?" }, undefined)), "Lead answered: Late B.");
});

test("ask_lead expireQuestion is injectable and reports the reason", async () => {
	const dir = mailboxDir();
	const calls = [];
	let nowMs = 1_000;
	const f = fakePi();
	registerChildComm(
		f.pi,
		{ [TASK_MAILBOX_ENV]: dir },
		{
			now: () => nowMs,
			sleep: async (ms) => { nowMs += ms; },
			expireQuestion: (d, id, reason) => { calls.push([d, id, reason]); return true; },
		},
	);
	await f.byName("ask_lead").execute("call-1", { question: "Which way?" }, undefined);
	assert.equal(calls.length, 1);
	assert.equal(calls[0][0], dir);
	assert.equal(calls[0][2], "timeout");

	const g = fakePi();
	const aborts = [];
	registerChildComm(
		g.pi,
		{ [TASK_MAILBOX_ENV]: dir },
		{
			pollMs: 5,
			expireQuestion: (d, id, reason) => { aborts.push(reason); return true; },
		},
	);
	const controller = new AbortController();
	const pending = g.byName("ask_lead").execute("c2", { question: "q?" }, controller.signal);
	setTimeout(() => controller.abort(), 20);
	const cancelled = textOf(await pending);
	assert.equal(cancelled, ASK_LEAD_CANCELLED);
	assert.match(cancelled, /No approval was given/);
	assert.deepEqual(aborts, ["aborted"]);
});

test("ask_lead clamps timeoutMinutes to 1..30", async () => {
	const dir = mailboxDir();
	const f = fakePi();
	const seen = [];
	registerChildComm(
		f.pi,
		{ [TASK_MAILBOX_ENV]: dir },
		{ waitForAnswer: async (_d, _id, opts) => { seen.push(opts.timeoutMs); return "ok"; } },
	);
	const ask = f.byName("ask_lead");
	await ask.execute("c1", { question: "q" }, undefined);
	await ask.execute("c2", { question: "q", timeoutMinutes: 0 }, undefined);
	await ask.execute("c3", { question: "q", timeoutMinutes: 100 }, undefined);
	await ask.execute("c4", { question: "q", timeoutMinutes: 2 }, undefined);
	assert.deepEqual(seen, [10 * 60_000, 1 * 60_000, 30 * 60_000, 2 * 60_000]);
});

test("ask_lead honours the abort signal", async () => {
	const dir = mailboxDir();
	const f = fakePi();
	registerChildComm(f.pi, { [TASK_MAILBOX_ENV]: dir }, { pollMs: 5 });
	const ask = f.byName("ask_lead");

	const preAborted = await ask.execute("c1", { question: "q?" }, AbortSignal.abort());
	assert.equal(textOf(preAborted), ASK_LEAD_CANCELLED);

	const controller = new AbortController();
	const pending = ask.execute("c2", { question: "q?" }, controller.signal);
	setTimeout(() => controller.abort(), 20);
	assert.equal(textOf(await pending), ASK_LEAD_CANCELLED);
	// The aborted question is expired: nothing pending and nothing answerable.
	assert.deepEqual(pendingQuestions(dir), []);
	const drained = drainNew(dir);
	assert.deepEqual(drained.questions, []);
	for (const qid of drained.cursor.questions) assert.equal(answerQuestion(dir, qid, "late"), false);
});

test("report_lead writes a report visible via drainNew", async () => {
	const dir = mailboxDir();
	const f = fakePi();
	registerChildComm(f.pi, { [TASK_MAILBOX_ENV]: dir });
	const report = f.byName("report_lead");
	assert.equal(textOf(await report.execute("r1", { text: "Found the root cause." })), "Sent to the lead.");
	const drained = drainNew(dir);
	assert.equal(drained.reports.length, 1);
	assert.equal(drained.reports[0].text, "Found the root cause.");
});
