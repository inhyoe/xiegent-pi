// Tidy child I/O tests: retention curve, recall-log parsing, proposal
// parsing, prompt building, and the runTidyModel child (spawned as a fake
// by pointing process.argv[1] at a temp .mjs, like the Reflection tests).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { ensureRepo, serializeRules } from "../extensions/xiegent-memory/store.ts";
import { parseRecallLog, retention } from "../extensions/xiegent-memory/tidy.ts";
import { buildTidyPrompt, parseTidyProposals, runTidyModel } from "../extensions/xiegent-memory/tidy-run.ts";
import { tmpDir } from "./tmp.mjs";

const origArgv1 = process.argv[1];

async function withFake(code, fn) {
	const dir = tmpDir("xmem-tidy-");
	const file = path.join(dir, "fake-pi.mjs");
	fs.writeFileSync(file, code);
	process.argv[1] = file;
	try {
		return await fn();
	} finally {
		process.argv[1] = origArgv1;
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

const msgEnd = (message) => `process.stdout.write(JSON.stringify({ type: "message_end", message: ${message} }) + "\\n");\n`;

// Reads stdin to EOF and answers with exactly what it read.
const echoStdin = `
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { data += d; });
process.stdin.on("end", () => {
	process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: data }], stopReason: "stop" } }) + "\\n");
});
`;

test("retention: an untouched 90-day-old note scores below 0.2", () => {
	const r = retention(90, null, 0);
	assert.ok(r < 0.2, `expected < 0.2, got ${r}`);
	assert.equal(r, Math.exp(-3));
});

test("retention: more recalls raise the score for the same age", () => {
	const cold = retention(90, null, 0);
	const warm = retention(90, null, 1);
	const hot = retention(90, null, 5);
	assert.ok(warm > cold, `${warm} should beat ${cold}`);
	assert.ok(hot > warm, `${hot} should beat ${warm}`);
	assert.ok(hot < 1, "retention never reaches 1");
});

test("retention: daysSinceRecall wins over ageDays", () => {
	// Recalled yesterday: almost fresh no matter how old the file is.
	const recalled = retention(90, 1, 0);
	assert.ok(recalled > 0.9, `expected > 0.9, got ${recalled}`);
	assert.ok(recalled > retention(90, null, 0));
	// With a recall signal the file age is ignored entirely.
	assert.equal(recalled, retention(5, 1, 0));
	// Without one the file age is the fallback.
	assert.equal(retention(90, null, 2), Math.exp(-90 / (30 * 3)));
});

test("parseRecallLog: only p >= 0.7 counts; broken lines are skipped", () => {
	const text = [
		'{"t":"2026-10-01T00:00:00.000Z","note":"global/notes/a.md","p":0.9}',
		'{"t":"2026-10-02T00:00:00.000Z","note":"global/notes/a.md","p":0.7}',
		'{"t":"2026-10-03T00:00:00.000Z","note":"global/notes/a.md","p":0.69}',
		'{"t":"2026-10-04T00:00:00.000Z","note":"global/notes/b.md","p":0.5}',
		"this is not json",
		'{"note":"global/notes/c.md"}',
		'{"note":"","p":0.9}',
		'{"note":123,"p":0.9}',
		"",
	].join("\n");
	const m = parseRecallLog(text);
	assert.equal(m.get("global/notes/a.md")?.count, 2);
	assert.equal(m.has("global/notes/b.md"), false);
	assert.equal(m.has("global/notes/c.md"), false);
	assert.equal(m.size, 1);
});

test("parseRecallLog: lastMs is the newest timestamp seen", () => {
	const t1 = "2026-09-01T00:00:00.000Z";
	const t2 = "2026-10-20T00:00:00.000Z";
	const m = parseRecallLog(
		[
			`{"t":"${t2}","note":"global/notes/a.md","p":0.8}`,
			`{"t":"${t1}","note":"global/notes/a.md","p":0.9}`,
			'{"note":"global/notes/b.md","p":0.95}',
		].join("\n"),
	);
	assert.equal(m.get("global/notes/a.md")?.count, 2);
	assert.equal(m.get("global/notes/a.md")?.lastMs, Date.parse(t2));
	assert.equal(m.get("global/notes/b.md")?.lastMs, 0);
});

test("parseTidyProposals: a valid array parses as-is", () => {
	const out = parseTidyProposals(
		JSON.stringify([
			{ scope: "global", target: "rules:all", action: "replace", old: "aaa", text: "a", reason: "merge dupes" },
			{ scope: "project", target: "notes/old.md", action: "archive", reason: "past deadline" },
		]),
	);
	assert.equal(out.length, 2);
	assert.equal(out[0].action, "replace");
	assert.equal(out[1].target, "notes/old.md");
});

test("parseTidyProposals: a fenced block parses too", () => {
	const out = parseTidyProposals('```json\n[{"scope":"global","target":"notes/x.md","action":"archive","reason":"stale"}]\n```');
	assert.equal(out.length, 1);
	assert.equal(out[0].action, "archive");
});

test("parseTidyProposals: a proposal without reason is rejected", () => {
	assert.throws(
		() => parseTidyProposals(JSON.stringify([{ scope: "global", target: "rules:all", action: "add", text: "x" }])),
		/"reason" is required/,
	);
});

test("parseTidyProposals: notes remove is rejected (archive only)", () => {
	assert.throws(
		() =>
			parseTidyProposals(
				JSON.stringify([{ scope: "global", target: "notes/x.md", action: "remove", old: "x", reason: "why" }]),
			),
		/not removed/,
	);
});

test("parseTidyProposals: archive is only for notes targets", () => {
	assert.throws(
		() =>
			parseTidyProposals(
				JSON.stringify([{ scope: "global", target: "rules:all", action: "archive", reason: "why" }]),
			),
		/only for notes/,
	);
});

test("parseTidyProposals: broken JSON is rejected", () => {
	assert.throws(() => parseTidyProposals("not json at all {{{"), /invalid JSON/);
	assert.throws(() => parseTidyProposals('{"scope":"global"}'), /expected a JSON array/);
});

test("parseTidyProposals: prose before the JSON array still parses", () => {
	const out = parseTidyProposals(
		'QA: PASS\nHere are my proposals:\n' +
				JSON.stringify([{ scope: "global", target: "notes/x.md", action: "archive", reason: "stale" }]),
	);
	assert.equal(out.length, 1);
	assert.equal(out[0].action, "archive");
});

test("parseTidyProposals: prose alone is still rejected", () => {
	assert.throws(() => parseTidyProposals("QA: PASS\nAll notes look good, nothing to tidy."), /invalid JSON/);
});

test("parseTidyProposals: prose after the JSON array still parses", () => {
	const out = parseTidyProposals(
		JSON.stringify([{ scope: "global", target: "notes/x.md", action: "archive", reason: "stale" }]) +
			"\nHope this helps!",
	);
	assert.equal(out.length, 1);
	assert.equal(out[0].action, "archive");
});

test("buildTidyPrompt: rules text and note metadata with recall signals are included", () => {
	const prompt = buildTidyPrompt({
		rules: [{ scope: "global", text: "## all\n- Reply in Korean" }],
		notes: [
			{
				scope: "global",
				name: "a.md",
				description: "deploy notes",
				bytes: 120,
				ageDays: 90,
				recallCount: 0,
				daysSinceRecall: null,
				retention: retention(90, null, 0),
			},
		],
	});
	assert.match(prompt, /<global-rules>\n## all\n- Reply in Korean\n<\/global-rules>/);
	assert.match(prompt, /global\/notes\/a\.md: deploy notes \(120 bytes, ageDays=90 recallCount=0 daysSinceRecall=never retention=0\.050\)/);
	assert.doesNotMatch(prompt, /<body>/);
});

test("buildTidyPrompt: candidate bodies ride along; deletion is banned, archive and reason are ordered", () => {
	const prompt = buildTidyPrompt({
		rules: [{ scope: "project", text: "## all\n- x" }],
		notes: [
			{
				scope: "project",
				name: "b.md",
				description: "old stuff",
				bytes: 10,
				ageDays: 100,
				recallCount: 2,
				daysSinceRecall: 5,
				retention: retention(100, 5, 2),
				body: "the body",
			},
		],
	});
	assert.match(prompt, /<body>\nthe body\n<\/body>/);
	assert.match(prompt, /daysSinceRecall=5/);
	assert.match(prompt, /notes are NEVER deleted/);
	assert.match(prompt, /never remove/);
	assert.match(prompt, /"reason" \(one line explaining why\) is required on every proposal/);
	assert.match(prompt, /Answer \[\] when nothing needs tidying/);
});

test("buildTidyPrompt: resolved rules are deleted only on written evidence", () => {
	const prompt = buildTidyPrompt({ rules: [{ scope: "global", text: "## all\n- x" }], notes: [] });
	assert.ok(prompt.includes("[해결], [해결됨], [resolved]"));
	assert.ok(prompt.includes("PR #n"));
	assert.ok(prompt.includes("Name that evidence"));
	assert.ok(prompt.includes("without such written evidence in this input, keep it"));
	const resolvedAt = prompt.indexOf("- a rule (or part of a rule) whose problem is explicitly recorded as resolved");
	const banAt = prompt.indexOf("- never replace or remove a rules line that contains 사용자 지시");
	assert.ok(resolvedAt >= 0);
	assert.ok(banAt > resolvedAt);
});

// ---------------------------------------------------------------- runTidyModel

test("runTidyModel sends the prompt over stdin, so NUL and control bytes reach the child sanitized", async () => {
	const text = await withFake(echoStdin, () => runTidyModel("a\u0000b\u0007c\nd", { model: "p/m" }));
	assert.equal(text, "abc\nd");
});

test("runTidyModel keeps \\t \\n \\r and non-ASCII text byte-for-byte", async () => {
	const prompt = "탭\there\r\n줄2 😀 ok";
	const text = await withFake(echoStdin, () => runTidyModel(prompt, { model: "p/m" }));
	assert.equal(text, prompt);
});

test("runTidyModel passes a 40,000-character prompt intact and never puts it in argv", async () => {
	const prompt = "x".repeat(40000);
	const report = `
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { data += d; });
process.stdin.on("end", () => {
	const argvOk = process.argv.every((a) => a.length <= 1000);
	const text = "len=" + data.length + " argv-ok=" + argvOk + " same=" + (data === ${JSON.stringify(prompt)});
	process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } }) + "\\n");
});
`;
	const text = await withFake(report, () => runTidyModel(prompt, { model: "p/m" }));
	assert.equal(text, "len=40000 argv-ok=true same=true");
});

test("runTidyModel resolves when the child never reads stdin and exits 0", async () => {
	const text = await withFake(msgEnd(`{ role: "assistant", content: [{ type: "text", text: "did not read" }], stopReason: "stop" }`), () =>
		runTidyModel("y".repeat(1000), { model: "p/m" }),
	);
	assert.equal(text, "did not read");
});

test("runTidyModel rejects when the child exits non-zero", async () => {
	await assert.rejects(
		withFake(`process.stderr.write("kaboom stderr\\n");\nprocess.exit(1);\n`, () => runTidyModel("hello", { model: "p/m" })),
		/kaboom stderr|exit code 1/,
	);
});

test("runTidyModel rejects with timed out after timeoutMs", async () => {
	await assert.rejects(
		withFake(`setTimeout(() => { ${msgEnd(`{ role: "assistant", content: [{ type: "text", text: "late" }], stopReason: "stop" }`)} }, 5000);\n`, () =>
			runTidyModel("hello", { model: "p/m", timeoutMs: 100 }),
		),
		/tidy child timed out after 100 ms/,
	);
});

test("opts.tidyRunner replaces the tidy child when a cap failure starts a tidy", async () => {
	const saved = Object.fromEntries(["PI_CODING_AGENT_DIR", "XIEGENT_MEMORY_HOME", "PI_TASK_DEPTH", "XIEGENT_MEMORY_CONSENT"].map((k) => [k, process.env[k]]));
	const root = tmpDir("xmemtr-");
	const home = path.join(root, "memory");
	fs.mkdirSync(home, { recursive: true });
	ensureRepo(home);
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "xiegent-memory.json"),
		JSON.stringify({ enabled: true, tidy: { enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 }, wiki: { enabled: false } }),
	);
	process.env.XIEGENT_MEMORY_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = "0";
	process.env.XIEGENT_MEMORY_CONSENT = "off";
	fs.mkdirSync(path.join(home, "global"), { recursive: true });
	fs.writeFileSync(path.join(home, "global", "rules.md"), serializeRules({ description: "t", all: ["가".repeat(5334)], coding: [], review: [] }));
	const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: home });
	git("add", "-A");
	git("commit", "-q", "-m", "seed");
	fs.writeFileSync(path.join(home, ".git", "xiegent-memory.last-tidy"), `${Date.now() - 3_600_000}\n`);
	const events = {};
	const commands = {};
	const tidyPrompts = [];
	// process.argv[1] is the real test file, so a spawned child would not answer "[]": only the seam can.
	xiegentMemory(
		{
			on: (e, h) => {
				events[e] = h;
				return () => {};
			},
			registerTool: () => {},
			registerCommand: (name, def) => {
				commands[name] = def.handler;
			},
			sendMessage: () => {},
			sendUserMessage: () => {},
		},
		{
			reflectionRunner: async () => JSON.stringify([{ scope: "global", target: "rules:all", action: "add", text: "새 규칙", reason: "r" }]),
			wikiRunner: async () => "[]",
			tidyRunner: async (prompt) => {
				tidyPrompts.push(prompt);
				return "[]";
			},
		},
	);
	const ctx = {
		cwd: tmpDir("xmemtr-work-"),
		mode: "print",
		hasUI: false,
		modelRegistry: undefined,
		ui: { notify: () => {}, confirm: async () => true },
		sessionManager: {
			getBranch: () => [{ type: "message", message: { role: "user", content: "규칙 하나 기억해 둬" } }],
			getSessionId: () => "s1",
			getSessionFile: () => undefined,
		},
	};
	try {
		await events.session_start?.({ reason: "startup" }, ctx);
		await commands.reflect({}, ctx);
		const t0 = Date.now();
		while (tidyPrompts.length === 0 && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 20));
		assert.equal(tidyPrompts.length, 1, "the tidyRunner seam must receive the tidy prompt");
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
});
