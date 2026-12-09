// A memory-tool write rejected by the store's rules cap (16,000 UTF-8 bytes) runs one
// cap-triggered tidy (gate and cooldown skipped, like /memory tidy) and retries
// the same write once. Driven through the REAL extension factory: the tidy
// child is a fake pi script (process.argv[1]), like the Reflection/tidy tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { ensureRepo, parseRules, readRules, serializeRules } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
const MEMORY_HOME = process.env.XIEGENT_MEMORY_HOME;
const TASK_DEPTH = process.env.PI_TASK_DEPTH;
const CONSENT = process.env.XIEGENT_MEMORY_CONSENT;

const FILLER = "가".repeat(5334);
const MARKED = "사용자 지시: 항상 한국어로 답한다";
const ADDED = "새 규칙 한 줄";
const TRIMMED = "정리된 규칙";

/** checkCap's count for one scope: all non-empty sections joined by one newline, in UTF-8 bytes. */
const bytesOf = (doc) =>
	Buffer.byteLength(
		(["all", "coding", "review"]).map((s) => doc[s].join("\n")).filter((s) => s.length > 0).join("\n"),
		"utf8",
	);

function seedRules(home, items) {
	fs.mkdirSync(path.join(home, "global"), { recursive: true });
	fs.writeFileSync(path.join(home, "global", "rules.md"), serializeRules({ description: "t", all: items, coding: [], review: [] }));
	// Committed, so a later write's pending-change commit cannot move the commit count.
	git(home, "add", "-A");
	git(home, "commit", "-q", "-m", "seed");
}

const git = (home, ...args) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: home, encoding: "utf8" }).trim();

/** The real factory on a temp memory repo; config.tidy comes from the caller. */
function memoryExtension(tidy) {
	const root = tmpDir("xmemcap-");
	const home = path.join(root, "memory");
	fs.mkdirSync(home, { recursive: true });
	ensureRepo(home);
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify(tidy === undefined ? { enabled: true } : { enabled: true, tidy }));
	process.env.XIEGENT_MEMORY_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = "0";
	process.env.XIEGENT_MEMORY_CONSENT = "off";
	const tools = new Map();
	const commands = new Map();
	xiegentMemory({
		on: () => () => {},
		registerTool: (t) => tools.set(t.name, t),
		registerCommand: (name, def) => commands.set(name, def),
		sendMessage: () => {},
		sendUserMessage: () => {},
	});
	const ctx = {
		cwd: tmpDir("xmemcap-work-"),
		mode: "print",
		hasUI: false,
		ui: { notify: () => {}, confirm: async () => true },
		sessionManager: { getBranch: () => [], getSessionId: () => "s1", getSessionFile: () => undefined },
	};
	seedRules(home, [FILLER]);
	return {
		root,
		home,
		agentDir,
		commands,
		ctx,
		send: (args) => tools.get("memory").execute("c1", args, undefined, undefined, ctx),
		add: () => tools.get("memory").execute("c1", { action: "add", scope: "global", target: "rules:all", text: ADDED }, undefined, undefined, ctx),
	};
}

const restoreEnv = () => {
	if (AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
	if (MEMORY_HOME === undefined) delete process.env.XIEGENT_MEMORY_HOME;
	else process.env.XIEGENT_MEMORY_HOME = MEMORY_HOME;
	if (TASK_DEPTH === undefined) delete process.env.PI_TASK_DEPTH;
	else process.env.PI_TASK_DEPTH = TASK_DEPTH;
	if (CONSENT === undefined) delete process.env.XIEGENT_MEMORY_CONSENT;
	else process.env.XIEGENT_MEMORY_CONSENT = CONSENT;
};

const messageEnd = (text) =>
	`process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: ${JSON.stringify(text)} }], stopReason: "stop" } }) + "\\n");\n`;

const fakeModel = (log, answer) => `import fs from "node:fs";
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { data += d; });
process.stdin.on("end", () => {
	fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ prompt: data }) + "\\n");
	${messageEnd(answer)}});
`;

/** Blocks until `release` exists, then answers with `answer` (a shrinking proposal when given). */
const blockingModel = (log, release, answer = "[]") => `import fs from "node:fs";
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { data += d; });
process.stdin.on("end", () => {
	fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ prompt: data }) + "\\n");
	const start = Date.now();
	const tick = () => {
		if (fs.existsSync(${JSON.stringify(release)}) || Date.now() - start > 20000) {
			${messageEnd(answer)}			return;
		}
		setTimeout(tick, 20);
	};
	tick();
});
`;

/** Points process.argv[1] at a fake pi for the duration of fn (runTidyModel spawns it). */
async function withFakeModel(code, fn) {
	const dir = tmpDir("xmemcap-fake-");
	const file = path.join(dir, "fake-pi.mjs");
	const log = path.join(dir, "prompts.log");
	fs.writeFileSync(file, code(log, path.join(dir, "release")));
	const prev = process.argv[1];
	process.argv[1] = file;
	try {
		return await fn({ dir, log });
	} finally {
		process.argv[1] = prev;
		restoreEnv();
	}
}

const prompts = (log) =>
	fs.existsSync(log)
		? fs
				.readFileSync(log, "utf8")
				.split("\n")
				.filter((l) => l.trim())
				.map((l) => JSON.parse(l).prompt)
		: [];

/** tidy-log.jsonl lives next to the memory repo, not inside it. */
const tidyLog = (h) => {
	const file = path.join(path.dirname(h.home), "tidy-log.jsonl");
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l));
};

const textOf = (res) => res.content.map((c) => c.text ?? "").join("");
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 10000) {
	const t0 = Date.now();
	for (;;) {
		if (fn()) return;
		if (Date.now() - t0 > timeout) throw new Error("waitFor timed out");
		await delay(20);
	}
}

test("cap: one automatic tidy shrinks the rules and the same write is saved again", async () => {
	const h = memoryExtension({ enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 });
	const capBytesStarted = bytesOf(parseRules(readRules(h.home, "global", h.ctx.cwd)));
	assert.ok(capBytesStarted > 16000, `seed must be over the cap, got ${capBytesStarted}`);
	const answer = JSON.stringify([{ scope: "global", target: "rules:all", action: "replace", old: FILLER, text: TRIMMED, reason: "over the cap" }]);
	const commitsBefore = Number(git(h.home, "rev-list", "--count", "HEAD"));
	await withFakeModel((log) => fakeModel(log, answer), async ({ log }) => {
		const res = await h.add();
		const text = textOf(res);
		const after = bytesOf(parseRules(readRules(h.home, "global", h.ctx.cwd)));
		assert.match(text, /^Saved to global rules:all \(commit [0-9a-f]{8}\)/);
		assert.ok(after < 16000, `the saved rules must be under the cap, got ${after}`);
		assert.match(readRules(h.home, "global", h.ctx.cwd), new RegExp(`${TRIMMED}\\n.*${ADDED}`));
		// N is the size the tidy was told to shrink; M is the size it left BEFORE the save
		// (not the post-save size, which adds the saved line back).
		const [n, m] = /Auto-tidy trimmed global rules from (\d+) to (\d+) bytes before saving/.exec(text)?.slice(1) ?? [];
		assert.ok(n !== undefined && m !== undefined, `the note must state N -> M, got ${text}`);
		assert.equal(Number(n), capBytesStarted, "N is the on-disk size before the tidy");
		// One remaining line; empty sections do not add join newlines.
		assert.equal(Number(m), Buffer.byteLength(TRIMMED, "utf8"), "M is the size the tidy left before the save");
		assert.ok(Number(m) < Number(n));
		assert.notEqual(Number(m), after, "M must not include the line being saved");
		// The cap run carries the 12,800 target in the model input, once, with the current size.
		const ps = prompts(log);
		assert.equal(ps.length, 1);
		assert.match(ps[0], /CAP OVERRIDE/);
		assert.match(ps[0], new RegExp(`the global rules are ${capBytesStarted} bytes`));
		assert.match(ps[0], /below 12800 bytes/);
		// Logged as a cap run, and the tidy is exactly one commit on top of the write's commit.
		const runs = tidyLog(h);
		assert.equal(runs.length, 1);
		assert.equal(runs[0].trigger, "cap");
		assert.equal(runs[0].applied, 1);
		assert.equal(Number(git(h.home, "rev-list", "--count", "HEAD")) - commitsBefore, 2);
	});
});

test("cap: a tidy that proposes nothing keeps the original error, reports the size, and does not loop", async () => {
	const h = memoryExtension({ enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 });
	const onDisk = bytesOf(parseRules(readRules(h.home, "global", h.ctx.cwd)));
	await withFakeModel((log) => fakeModel(log, "[]"), async ({ log }) => {
		const err = await h
			.add()
			.then(
				() => assert.fail("the write must fail"),
				(e) => e,
			);
		assert.match(err.message, /^xiegent-memory: rules for this scope are \d+ bytes \(cap 16000\); clean them up first/);
		assert.match(err.message, new RegExp(`; even after auto-tidy, global rules are ${onDisk} bytes$`));
		// One tidy run, no second attempt at the write.
		assert.equal(prompts(log).length, 1);
		assert.equal(tidyLog(h).length, 1);
		assert.equal(tidyLog(h)[0].proposals.length, 0);
		assert.doesNotMatch(readRules(h.home, "global", h.ctx.cwd), new RegExp(ADDED));
	});
});

test("cap: a failing tidy keeps the original error and appends the tidy's reason, with no second write", async () => {
	const h = memoryExtension({ enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 });
	const commitsBefore = Number(git(h.home, "rev-list", "--count", "HEAD"));
	// Seeding commits too; the failed tidy must add none.
	await withFakeModel((log) => fakeModel(log, "not json at all"), async () => {
		const err = await h.add().then(
			() => assert.fail("the write must still fail"),
			(e) => e,
		);
		assert.match(err.message, /rules for this scope are \d+ bytes \(cap 16000\)/);
		assert.match(err.message, /tidy: invalid JSON/);
		assert.doesNotMatch(err.message, /Auto-tidy trimmed|cannot fix with auto-tidy/);
		assert.equal(Number(git(h.home, "rev-list", "--count", "HEAD")), commitsBefore, "a failed tidy writes nothing");
	});
});

test("cap: tidy.enabled false runs no tidy and says why in the error", async () => {
	const h = memoryExtension({ enabled: false });
	await withFakeModel((log) => fakeModel(log, "[]"), async ({ log }) => {
		await assert.rejects(h.add(), /rules for this scope are \d+ bytes \(cap 16000\); clean them up first; cannot fix with auto-tidy: memory tidy is disabled \(tidy\.enabled false\)/);
		assert.equal(prompts(log).length, 0);
		assert.equal(tidyLog(h).length, 0);
	});
});

test("cap: a tidy already running is awaited, no second run starts, and the write retries once", async () => {
	const h = memoryExtension({ enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 });
	const before = bytesOf(parseRules(readRules(h.home, "global", h.ctx.cwd)));
	// The already-running manual tidy is the one that shrinks the rules.
	const answer = JSON.stringify([{ scope: "global", target: "rules:all", action: "replace", old: FILLER, text: TRIMMED, reason: "over the cap" }]);
	await withFakeModel((log) => blockingModel(log, path.join(path.dirname(log), "release"), answer), async ({ dir, log }) => {
		const slow = h.commands.get("memory").handler("tidy", h.ctx);
		await waitFor(() => prompts(log).length === 1); // the manual tidy is in its model call
		let settled = false;
		const write = h.add().then(
			(v) => {
				settled = true;
				return v;
			},
			(e) => {
				settled = true;
				throw e;
			},
		);
		// The write hit the cap and must sit on whenIdle() until that tidy ends.
		await waitFor(() => tidyLog(h).length === 0);
		await delay(700);
		assert.equal(settled, false, "the write must wait for the running tidy instead of failing at once");
		fs.writeFileSync(path.join(dir, "release"), "");
		const res = await write;
		await slow;
		// One model call in total: no second tidy, and the write's single retry succeeded.
		assert.equal(prompts(log).length, 1, "the waiting write must not start a second tidy");
		assert.match(textOf(res), new RegExp(`Auto-tidy trimmed global rules from ${before} to ${Buffer.byteLength(TRIMMED, "utf8")} bytes before saving`));
		assert.match(readRules(h.home, "global", h.ctx.cwd), new RegExp(`${TRIMMED}\\n.*${ADDED}`));
		// The run that did the work logged under its own trigger; nothing logged a cap run.
		assert.deepEqual(
			tidyLog(h).map((r) => r.trigger),
			["manual"],
		);
	});
});

test("cap: the note reports the tidy's M, not the post-save size, when the saved line adds more than tidy removed", async () => {
	const h = memoryExtension({ enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 });
	// Five 3,000-byte lines (15,004 bytes): the seed stays under the cap, one line is not enough to clear it.
	const big = "가".repeat(1000);
	seedRules(h.home, [big, "나".repeat(1000), "다".repeat(1000), "라".repeat(1000), "마".repeat(1000)]);
	const n = bytesOf(parseRules(readRules(h.home, "global", h.ctx.cwd)));
	const longAdd = "바".repeat(350);
	// The tidy cuts 3,000 bytes down to 13 bytes; the 1,050-byte add then pushes the total back up past M.
	const answer = JSON.stringify([{ scope: "global", target: "rules:all", action: "replace", old: big, text: "짧은 규칙", reason: "over the cap" }]);
	await withFakeModel((log) => fakeModel(log, answer), async () => {
		const text = textOf(await h.send({ action: "add", scope: "global", target: "rules:all", text: longAdd }));
		const saved = bytesOf(parseRules(readRules(h.home, "global", h.ctx.cwd)));
		const [gotN, gotM] = /Auto-tidy trimmed global rules from (\d+) to (\d+) bytes before saving/.exec(text)?.slice(1) ?? [];
		assert.equal(Number(gotN), n);
		assert.equal(Number(gotM), n - Buffer.byteLength(big, "utf8") + Buffer.byteLength("짧은 규칙", "utf8"));
		assert.ok(saved > Number(gotM), `the saved rules (${saved}) include the new line, M (${gotM}) does not`);
	});
});

test("cap: consent judgments are counted per attempt, not twice for the rejected one", async () => {
	const h = memoryExtension({ enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 });
	// The marker has no session evidence, so every attempt downgrades exactly one line.
	process.env.XIEGENT_MEMORY_CONSENT = "on";
	const markedAdd = "사용자 지시: 새로 저장할 규칙";
	const answer = JSON.stringify([{ scope: "global", target: "rules:all", action: "replace", old: FILLER, text: TRIMMED, reason: "over the cap" }]);
	await withFakeModel((log) => fakeModel(log, answer), async () => {
		const text = textOf(await h.send({ action: "add", scope: "global", target: "rules:all", text: markedAdd }));
		assert.match(text, /Auto-tidy trimmed global rules from/);
		// One downgrade for the saved line, not two (the rejected attempt is not re-counted).
		assert.match(text, /marker to '에이전트 제안' on 1 line\(s\)/, text);
		assert.doesNotMatch(text, /on 2 line\(s\)/);
		const logFile = path.join(path.dirname(h.home), "consent-log.jsonl");
		const lines = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").filter((l) => l.trim()) : [];
		assert.equal(lines.length, 1, `one judgment line, got ${JSON.stringify(lines)}`);
	});
});

test("no cap: another store error (missing old) is passed through and no tidy runs", async () => {
	const h = memoryExtension({ enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 });
	await withFakeModel((log) => fakeModel(log, "[]"), async ({ log }) => {
		await assert.rejects(
			h.send({ action: "replace", scope: "global", target: "rules:all", old: "없는 줄", text: "x" }),
			/xiegent-memory: "old" occurs 0 times in rules:all, want exactly once/,
		);
		assert.equal(prompts(log).length, 0);
		assert.equal(tidyLog(h).length, 0);
	});
});

test("cap: a tidy proposal touching a 사용자 지시 line is rejected by the existing protection", async () => {
	const h = memoryExtension({ enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 });
	seedRules(h.home, ["가".repeat(1300), "나".repeat(1300), "다".repeat(1300), "라".repeat(1300), MARKED]);
	// Long enough that the add itself crosses the cap (the seed alone stays under it).
	const onDisk = bytesOf(parseRules(readRules(h.home, "global", h.ctx.cwd)));
	const longAdd = "바".repeat(Math.ceil((16010 - onDisk) / 3));
	const answer = JSON.stringify([
		{ scope: "global", target: "rules:all", action: "replace", old: MARKED, text: "짧게 요약", reason: "shorter" },
		{ scope: "global", target: "rules:all", action: "replace", old: "가".repeat(1300), text: "짧은 규칙", reason: "shorter" },
	]);
	await withFakeModel((log) => fakeModel(log, answer), async () => {
		const write = h.send({ action: "add", scope: "global", target: "rules:all", text: longAdd });
		await assert.rejects(write, /refusing to change a protected rules line/);
		const rules = readRules(h.home, "global", h.ctx.cwd);
		assert.match(rules, new RegExp(MARKED), "the protected line must survive");
		assert.match(rules, /가{1000}/, "the rejected batch must change nothing");
	});
});
