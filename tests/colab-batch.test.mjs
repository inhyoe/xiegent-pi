import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { publishColabStatus } from "../extensions/shared/colab-client.ts";
import {
	classifyDuplicateGroups,
	defaultProposalsFile,
	defaultSeenFile,
	formatColabProposals,
	groupDuplicates,
	keepTopPairsPerNote,
	proposalKeys,
	readColabProposals,
	readSeenKeys,
	recordSeenKeys,
	runDailyColabBatch,
} from "../extensions/xiegent-memory/colab-batch.ts";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { applyWrite } from "../extensions/xiegent-memory/store.ts";

const cleanups = [];
test.after(() => {
	while (cleanups.length > 0) {
		const dir = cleanups.pop();
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	}
});

function tmpDir(prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	cleanups.push(dir);
	return dir;
}

/** A csearch home with a valid loopback session: the bus listener only starts Colab work then (#229). */
function loopbackCsearchHome() {
	const home = tmpDir("xcb-csearch-");
	const session = { base_url: "http://127.0.0.1:8091", api_key: ["loop", "back", process.pid].join("-") };
	fs.writeFileSync(path.join(home, "colab_session.json"), JSON.stringify(session));
	return home;
}

function gitCommitCount(repoDir) {
	const out = execFileSync("git", ["-C", repoDir, "rev-list", "--count", "HEAD"], { encoding: "utf8" });
	return Number(out.trim());
}

function makeSession(dir, name, cwd, events, mtimeMs) {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${name}.jsonl`);
	const header = { type: "session", version: 3, id: name, timestamp: "2026-11-18T00:00:00.000Z", cwd };
	fs.writeFileSync(file, [header, ...events].map((e) => JSON.stringify(e)).join("\n") + "\n");
	if (typeof mtimeMs === "number") {
		const sec = mtimeMs / 1000;
		fs.utimesSync(file, sec, sec);
	}
	return file;
}

function msg(role, text) {
	return { type: "message", message: { role, content: [{ type: "text", text }] } };
}

test("Scenario 9-1: extracts duplicate note pairs and retro candidates without mutating memory repo", async () => {
	const base = tmpDir("xcb-s91-");
	const memHome = path.join(base, "memory");
	const sessionsRoot = path.join(base, "sessions");
	const work = tmpDir("xcb-work-");
	const nowMs = new Date("2026-11-19T09:30:00").getTime();

	await applyWrite(memHome, {
		scope: "global",
		target: "notes/tunnel-a.md",
		action: "add",
		description: "Colab SSH tunnel drops on idle",
		text: "Colab SSH tunnel disconnects after 45m idle timeout.",
		cwd: work,
	});
	await applyWrite(memHome, {
		scope: "project",
		target: "notes/tunnel-b.md",
		action: "add",
		description: "SSH tunnel timeout handling",
		text: "SSH tunnel closes when idle for 45 minutes.",
		cwd: work,
	});
	await applyWrite(memHome, {
		scope: "global",
		target: "notes/lint-rule.md",
		action: "add",
		description: "Oxlint rule note",
		text: "Run npm run lint before pushing.",
		cwd: work,
	});

	const commitsBefore = gitCommitCount(memHome);
	const rulesBefore = fs.readFileSync(path.join(memHome, "global", "rules.md"), "utf8");

	makeSession(
		path.join(sessionsRoot, "proj"),
		"2026-11-18T14-00-00-000Z_bad",
		work,
		[msg("user", "That is wrong, stop putting queries into argv on Windows.")],
		nowMs - 2 * 60 * 60 * 1000,
	);
	makeSession(
		path.join(sessionsRoot, "proj"),
		"2026-11-18T15-00-00-000Z_ok",
		work,
		[msg("user", "Thanks, looks clean.")],
		nowMs - 1 * 60 * 60 * 1000,
	);

	// Vectors engineered so tunnel-a & tunnel-b cosine = 0.92, and lint-rule cosine with both = 0.21
	const cos92 = [0.92, Math.sqrt(1 - 0.92 * 0.92), 0];
	const vecA = [1, 0, 0];
	const vecLint = [0.21, 0, Math.sqrt(1 - 0.21 * 0.21)];

	const client = {
		async postEmbeddings(req) {
			const inputs = req.input;
			const data = inputs.map((text, index) => {
				if (text.includes("45m idle timeout")) return { index, embedding: vecA };
				if (text.includes("idle for 45 minutes")) return { index, embedding: cos92 };
				return { index, embedding: vecLint };
			});
			return { ok: true, body: { data } };
		},
		async postJudge(req) {
			const text = req.state?.text ?? "";
			const p = text.includes("That is wrong") ? 0.88 : 0.12;
			return { ok: true, body: { answers: { retro: { type: "noul", noul: p } } } };
		},
	};

	const res = await runDailyColabBatch({
		memoryHome: memHome,
		cwd: work,
		sessionsRoot,
		now: () => nowMs,
		client,
	});

	assert.equal(res.ran, true);
	assert.equal(res.addedDuplicates, 1);
	assert.equal(res.addedRetro, 1);

	const proposalsFile = path.join(path.dirname(memHome), "colab-batch-proposals.json");
	const loaded = readColabProposals(proposalsFile);
	assert.equal(loaded.corrupt, false);
	assert.equal(loaded.proposals.duplicates.length, 1);
	assert.ok(loaded.proposals.duplicates[0].similarity >= 0.91 && loaded.proposals.duplicates[0].similarity <= 0.93);
	assert.equal(loaded.proposals.retro.length, 1);
	assert.equal(loaded.proposals.retro[0].probability, 0.88);
	assert.equal(loaded.proposals.retro[0].date, "2026-11-18");
	assert.match(loaded.proposals.retro[0].fileName, /_bad\.jsonl$/);

	const stateFile = path.join(path.dirname(memHome), "colab-batch-state.json");
	const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
	assert.equal(state.lastRunDate, "2026-11-19");
	assert.equal(state.lastProcessedAt, nowMs);

	// Memory git repo must remain completely untouched
	assert.equal(gitCommitCount(memHome), commitsBefore);
	assert.equal(fs.readFileSync(path.join(memHome, "global", "rules.md"), "utf8"), rulesBefore);
});

test("Scenario 9-2(a) & broken input (1): atomic lock prevents concurrent duplicate runs and reclaims >30m stale lock", async () => {
	const base = tmpDir("xcb-s92a-");
	const memHome = path.join(base, "memory");
	const sessionsRoot = path.join(base, "sessions");
	const work = tmpDir("xcb-w92a-");
	const nowMs = new Date("2026-11-19T10:00:00").getTime();

	await applyWrite(memHome, { scope: "global", target: "notes/n1.md", action: "add", description: "n1", text: "alpha", cwd: work });
	await applyWrite(memHome, { scope: "global", target: "notes/n2.md", action: "add", description: "n2", text: "beta", cwd: work });

	let embedCalls = 0;
	let releaseFirst;
	const firstEntered = new Promise((r) => {
		releaseFirst = r;
	});
	let unblockFirst;
	const firstGate = new Promise((r) => {
		unblockFirst = r;
	});

	const client = {
		async postEmbeddings(req) {
			embedCalls += 1;
			if (embedCalls === 1) {
				releaseFirst();
				await firstGate;
			}
			return {
				ok: true,
				body: { data: req.input.map((_, index) => ({ index, embedding: [1, 0] })) },
			};
		},
		async postJudge() {
			return { ok: true, body: { answers: { retro: { type: "noul", noul: 0.1 } } } };
		},
	};

	const p1 = runDailyColabBatch({ memoryHome: memHome, cwd: work, sessionsRoot, now: () => nowMs, client });
	await firstEntered;
	const p2 = runDailyColabBatch({ memoryHome: memHome, cwd: work, sessionsRoot, now: () => nowMs, client });
	const res2 = await p2;
	assert.equal(res2.ran, false);
	assert.equal(res2.reason, "locked");

	unblockFirst();
	const res1 = await p1;
	assert.equal(res1.ran, true);
	assert.equal(embedCalls, 1);

	// Fresh lock blocks; >30m stale lock is reclaimed
	const lockFile = path.join(path.dirname(memHome), "colab-batch.lock");
	const nextDayMs = nowMs + 24 * 60 * 60 * 1000;
	fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999 }));
	const freshSec = (nextDayMs - 5 * 60 * 1000) / 1000;
	fs.utimesSync(lockFile, freshSec, freshSec);

	const freshLocked = await runDailyColabBatch({ memoryHome: memHome, cwd: work, sessionsRoot, now: () => nextDayMs, client });
	assert.equal(freshLocked.ran, false);
	assert.equal(freshLocked.reason, "locked");
	assert.equal(embedCalls, 1);

	const staleSec = (nextDayMs - 31 * 60 * 1000) / 1000;
	fs.utimesSync(lockFile, staleSec, staleSec);
	const staleReclaimed = await runDailyColabBatch({ memoryHome: memHome, cwd: work, sessionsRoot, now: () => nextDayMs, client });
	assert.equal(staleReclaimed.ran, true);
	assert.equal(embedCalls, 2);
});

test("Scenario 9-2(b) & broken input (2): both failing does not advance lastRunDate (same-day retry); partial failure preserves surviving stage", async () => {
	const base = tmpDir("xcb-s92b-");
	const memHome = path.join(base, "memory");
	const sessionsRoot = path.join(base, "sessions");
	const work = tmpDir("xcb-w92b-");
	const nowMs = new Date("2026-11-19T11:00:00").getTime();

	await applyWrite(memHome, { scope: "global", target: "notes/a.md", action: "add", description: "a", text: "note a", cwd: work });
	await applyWrite(memHome, { scope: "global", target: "notes/b.md", action: "add", description: "b", text: "note b", cwd: work });
	makeSession(
		path.join(sessionsRoot, "proj"),
		"2026-11-19T08-00-00-000Z_s1",
		work,
		[msg("user", "You missed the edge case here, fix it.")],
		nowMs - 60 * 60 * 1000,
	);

	// 1. Both fail -> no throw, lastRunDate NOT recorded
	const offlineRes = await runDailyColabBatch({
		memoryHome: memHome,
		cwd: work,
		sessionsRoot,
		now: () => nowMs,
		client: {
			async postEmbeddings() {
				return { ok: false, reason: "network", error: "ECONNREFUSED" };
			},
			async postJudge() {
				return { ok: false, reason: "network", error: "ECONNREFUSED" };
			},
		},
	});
	assert.equal(offlineRes.ran, false);
	assert.equal(offlineRes.reason, "offline");
	const stateFile = path.join(path.dirname(memHome), "colab-batch-state.json");
	const offlineState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
	assert.equal(offlineState.lastRunDate, undefined);
	assert.equal(offlineState.retroRetry.length, 1);

	// 2. Retry same day when only /v1/judge succeeds (embeddings still fails) -> retro preserved
	const partialRes = await runDailyColabBatch({
		memoryHome: memHome,
		cwd: work,
		sessionsRoot,
		now: () => nowMs + 60_000,
		client: {
			async postEmbeddings() {
				return { ok: false, reason: "http-error", error: "503" };
			},
			async postJudge() {
				return { ok: true, body: { answers: { retro: { type: "noul", noul: 0.91 } } } };
			},
		},
	});
	assert.equal(partialRes.ran, true);
	assert.equal(partialRes.embeddingsOk, false);
	assert.equal(partialRes.retroOk, true);
	assert.equal(partialRes.addedRetro, 1);

	const proposals = readColabProposals(path.join(path.dirname(memHome), "colab-batch-proposals.json")).proposals;
	assert.equal(proposals.retro.length, 1);
	assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).lastRunDate, "2026-11-19");
});

test("broken input (3): secrets straddling truncation boundaries (4096/8000) are redacted before truncation", async () => {
	const base = tmpDir("xcb-sec-");
	const memHome = path.join(base, "memory");
	const sessionsRoot = path.join(base, "sessions");
	const work = tmpDir("xcb-wsec-");
	const nowMs = new Date("2026-11-19T12:00:00").getTime();

	const secretA = `${"sk-proj-"}${"SecretNoteBoundary1234567890"}`;
	const secretB = `${"sk-proj-"}${"SecretSessionBoundary0987654"}`;
	const marker = `[${"REDACTED"}:api-key]`;

	// Place secret straddling index 4096 in an unscreened note file on disk
	const longNote = `---\ndescription: n1\n---\n${"A".repeat(4050)} ${secretA}${"B".repeat(100)}\n`;
	await applyWrite(memHome, { scope: "global", target: "notes/n1.md", action: "add", description: "n1", text: "init", cwd: work });
	fs.writeFileSync(path.join(memHome, "global", "notes", "n1.md"), longNote, "utf8");
	await applyWrite(memHome, { scope: "global", target: "notes/n2.md", action: "add", description: "n2", text: "plain note", cwd: work });

	// Place secret straddling index 8000 in session user message
	const longMsg = `${"X".repeat(7970)} ${secretB}${"Y".repeat(100)}`;
	makeSession(
		path.join(sessionsRoot, "proj"),
		"2026-11-19T09-00-00-000Z_sec",
		work,
		[msg("user", longMsg)],
		nowMs - 30 * 60 * 1000,
	);

	let sentNoteTexts = [];
	let sentJudgeText = "";
	await runDailyColabBatch({
		memoryHome: memHome,
		cwd: work,
		sessionsRoot,
		now: () => nowMs,
		client: {
			async postEmbeddings(req) {
				sentNoteTexts = req.input;
				return {
					ok: true,
					body: { data: req.input.map((_, index) => ({ index, embedding: [1, 0] })) },
				};
			},
			async postJudge(req) {
				sentJudgeText = req.state?.text ?? "";
				return { ok: true, body: { answers: { retro: { type: "noul", noul: 0.9 } } } };
			},
		},
	});

	for (const txt of sentNoteTexts) {
		assert.equal(txt.includes("SecretNoteBoundary"), false);
		assert.equal(txt.includes("sk-proj-"), false);
	}
	assert.ok(sentNoteTexts.some((t) => t.includes(marker)));
	assert.equal(sentJudgeText.includes("SecretSessionBoundary"), false);
	assert.equal(sentJudgeText.includes("sk-proj-"), false);
	assert.ok(sentJudgeText.includes(marker));

	const rawProposals = fs.readFileSync(path.join(path.dirname(memHome), "colab-batch-proposals.json"), "utf8");
	assert.equal(rawProposals.includes("SecretNoteBoundary"), false);
	assert.equal(rawProposals.includes("SecretSessionBoundary"), false);
	assert.equal(rawProposals.includes("sk-proj-"), false);
});

test("broken input (4): corrupt proposals JSON returns empty without throw; future lastProcessedAt clamps to now-24h", async () => {
	const base = tmpDir("xcb-b4-");
	const memHome = path.join(base, "memory");
	const sessionsRoot = path.join(base, "sessions");
	const work = tmpDir("xcb-wb4-");
	const nowMs = new Date("2026-11-19T13:00:00").getTime();

	const proposalsFile = path.join(path.dirname(memHome), "colab-batch-proposals.json");
	fs.mkdirSync(path.dirname(proposalsFile), { recursive: true });
	fs.writeFileSync(proposalsFile, "{corrupt-json");

	const readCorrupt = readColabProposals(proposalsFile);
	assert.equal(readCorrupt.corrupt, true);
	assert.deepEqual(readCorrupt.proposals.duplicates, []);
	assert.deepEqual(readCorrupt.proposals.retro, []);

	// State with lastProcessedAt 7 days in the future -> clamped to now - 24h
	const stateFile = path.join(path.dirname(memHome), "colab-batch-state.json");
	fs.writeFileSync(
		stateFile,
		JSON.stringify({ lastRunDate: "2026-11-18", lastProcessedAt: nowMs + 7 * 24 * 60 * 60 * 1000 }),
	);
	makeSession(
		path.join(sessionsRoot, "proj"),
		"2026-11-19T11-00-00-000Z_recent",
		work,
		[msg("user", "Wrong flag, fix it please.")],
		nowMs - 2 * 60 * 60 * 1000,
	);

	let judgeCalled = 0;
	const res = await runDailyColabBatch({
		memoryHome: memHome,
		cwd: work,
		sessionsRoot,
		now: () => nowMs,
		client: {
			async postEmbeddings() {
				return { ok: true, body: { data: [] } };
			},
			async postJudge() {
				judgeCalled += 1;
				return { ok: true, body: { answers: { retro: { type: "noul", noul: 0.8 } } } };
			},
		},
	});
	assert.equal(judgeCalled, 1);
	assert.equal(res.addedRetro, 1);
});

test("broken input (5): caps (200 notes, 30 sessions, 200 duplicates, 10 retro) drop lowest scores and record droppedCount", async () => {
	const base = tmpDir("xcb-caps-");
	const memHome = path.join(base, "memory");
	const sessionsRoot = path.join(base, "sessions");
	const work = tmpDir("xcb-wcaps-");
	const nowMs = new Date("2026-11-19T14:00:00").getTime();

	// Create 8 notes directly in memory repo (8 choose 2 = 28 threshold pairs)
	// Also test >200 note cap using direct filesystem writes into global/notes after init
	await applyWrite(memHome, { scope: "global", target: "notes/seed.md", action: "add", description: "seed", text: "seed", cwd: work });
	const notesDir = path.join(memHome, "global", "notes");
	for (let i = 0; i < 205; i++) {
		const p = path.join(notesDir, `note-${String(i).padStart(3, "0")}.md`);
		fs.writeFileSync(p, `---\ndescription: note ${i}\n---\nbody-${i}\n`);
		const t = (nowMs - (210 - i) * 1000) / 1000;
		fs.utimesSync(p, t, t);
	}

	// Create 32 sessions (cap 30)
	for (let i = 0; i < 32; i++) {
		makeSession(
			path.join(sessionsRoot, "proj"),
			`2026-11-19T01-${String(i).padStart(2, "0")}-00-000Z_s${i}`,
			work,
			[msg("user", `session-${i} user correction`)],
			nowMs - (40 - i) * 60_000,
		);
	}

	let embeddedTotal = 0;
	let judgeCalls = 0;
	// Give 8 notes high cosine pairs (>=0.85, 28 pairs, cut to 15 by the per-note top 3 and shown as one group) and the remaining 192 notes orthogonal-ish 0 vectors
	const res = await runDailyColabBatch({
		memoryHome: memHome,
		cwd: work,
		sessionsRoot,
		now: () => nowMs,
		client: {
			async postEmbeddings(req) {
				embeddedTotal += req.input.length;
				return {
					ok: true,
					body: {
						data: req.input.map((txt, index) => {
							const m = /\bbody-(\d+)\b/.exec(txt);
							const id = m ? Number(m[1]) : 206;
							const vec = Array(208).fill(0);
							if (id >= 197 && id <= 204) {
								// 8 notes (197..204) on one arc -> 28 pairs with cosine >= 0.90; each note's top 3 leave
								// 15 (every gap-1 pair: 7, every gap-2 pair: 6, gap 3 only from the two ends: 2)
								const angle = (id - 197) * 0.03;
								vec[0] = Math.cos(angle);
								vec[1] = Math.sin(angle);
								return { index, embedding: vec };
							}
							vec[2 + (id % 205)] = 1;
							return { index, embedding: vec };
						}),
					},
				};
			},
			async postJudge(req) {
				judgeCalls += 1;
				const m = /session-(\d+)/.exec(req.state?.text ?? "");
				const id = m ? Number(m[1]) : 0;
				// 15 sessions in oldest 30 (id 15..29) >= 0.65 (cap 10 -> 5 dropped)
				const p = id >= 15 ? 0.7 + (id - 15) * 0.015 : 0.2;
				return { ok: true, body: { answers: { retro: { type: "noul", noul: p } } } };
			},
		},
	});

	assert.equal(embeddedTotal, 200);
	assert.equal(judgeCalls, 30);
	assert.equal(res.totalDuplicates, 15);
	assert.equal(res.newDuplicateGroups, 1);
	assert.equal(res.grownDuplicateGroups, 0);
	assert.equal(res.totalRetro, 10);
	assert.ok(res.droppedCount >= 5);

	const saved = readColabProposals(path.join(path.dirname(memHome), "colab-batch-proposals.json")).proposals;
	assert.equal(saved.duplicates.length, 15);
	assert.equal(saved.retro.length, 10);
	assert.equal(saved.droppedDuplicates, 0);
	assert.equal(saved.droppedRetro, 5);
	assert.equal(saved.droppedCount, 5);
	const groups = groupDuplicates(saved.duplicates);
	assert.equal(groups.length, 1);
	assert.equal(groups[0].notes.length, 8);
	// Sorted descending: highest probability retained
	assert.ok(saved.retro[0].probability >= saved.retro[saved.retro.length - 1].probability);
	assert.ok(saved.duplicates[0].similarity >= saved.duplicates[saved.duplicates.length - 1].similarity);
});

function makeFakePi() {
	const handlers = new Map();
	const commands = new Map();
	const tools = new Map();
	const pi = {
		on(event, handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		registerCommand(name, cmd) {
			commands.set(name, cmd);
		},
		registerMessageRenderer() {},
		sendMessage() {},
		sendUserMessage() {},
	};
	return {
		pi,
		commands,
		async emit(event, ...args) {
			const results = [];
			for (const h of handlers.get(event) ?? []) {
				results.push(await h(...args));
			}
			return results;
		},
	};
}

test("Scenario 10-1 & R10: extension entrypoint triggers batch on Colab online, emits notice & notification, and handles /memory proposals [clear] and corrupt JSON", async () => {
	const base = tmpDir("xcb-s10-");
	const memHome = path.join(base, "memory");
	const sessionsRoot = path.join(base, "sessions");
	const work = tmpDir("xcb-ws10-");
	const nowMs = new Date("2026-11-19T15:00:00").getTime();

	await applyWrite(memHome, { scope: "global", target: "notes/n1.md", action: "add", description: "d1", text: "alpha note", cwd: work });
	await applyWrite(memHome, { scope: "global", target: "notes/n2.md", action: "add", description: "d2", text: "beta note", cwd: work });
	makeSession(
		path.join(sessionsRoot, "proj"),
		"2026-11-19T10-00-00-000Z_s1",
		work,
		[msg("user", "You broke the contract here, fix it.")],
		nowMs - 60 * 60 * 1000,
	);
	const commitsBefore = gitCommitCount(memHome);

	const bus = { isOnline: false, listeners: new Set() };
	const fake = makeFakePi();
	const notifications = [];
	const fakeCtx = {
		cwd: work,
		ui: { notify: (msgText, level) => notifications.push({ msgText, level }) },
		sessionManager: { getBranch: () => [], getSessionId: () => "sess-10" },
	};

	xiegentMemory(fake.pi, {
		env: { PI_TASK_DEPTH: "0" },
		memoryHome: memHome,
		sessionsRoot,
		colabBus: bus,
		csearchHome: loopbackCsearchHome(),
		colabBatchNow: () => nowMs,
		csearchScript: path.join(base, "no-csearch.py"),
		colabBatchClient: {
			async postEmbeddings(req) {
				return { ok: true, body: { data: req.input.map((_, index) => ({ index, embedding: [1, 0] })) } };
			},
			async postJudge() {
				return { ok: true, body: { answers: { retro: { type: "noul", noul: 0.9 } } } };
			},
		},
	});

	try {
		await fake.emit("session_start", { reason: "startup" }, fakeCtx);

		// Fire off -> on transition: triggers batch in background and emits R10.1 notification
		publishColabStatus(true, { atMs: nowMs, idleSeconds: 10, idleStopMin: 45, remainingMin: 44 }, bus);
		await new Promise((r) => setTimeout(r, 40));
		assert.ok(
			notifications.some(
				(n) => n.msgText === "memory batch: 중복 묶음 새로 1개·커짐 0개, 회고 후보 1건 — /memory proposals로 확인",
			),
			`expected batch notify in ${JSON.stringify(notifications)}`,
		);

		// before_agent_start: the batch line above already announced these pairs, so
		// the first-turn notice must not repeat them.
		const beforeRes = await fake.emit("before_agent_start", { prompt: "hi", systemPromptOptions: { sections: {} } }, fakeCtx);
		const noticeMsg = beforeRes.find((r) => r?.message?.customType === "xiegent-memory:notice")?.message;
		assert.equal(noticeMsg, undefined, `unexpected notice ${JSON.stringify(noticeMsg)}`);

		// /memory proposals displays both candidates
		const memCmd = fake.commands.get("memory");
		assert.ok(memCmd);
		notifications.length = 0;
		await memCmd.handler("proposals", fakeCtx);
		assert.equal(notifications.length, 1);
		assert.match(notifications[0].msgText, /## 중복 기억 묶음 \(1\)\n1\. 노트 2개 · 유사도 /);
		assert.match(notifications[0].msgText, /\n {3}- global\/notes\/n1\.md\n {3}- global\/notes\/n2\.md/);
		assert.match(notifications[0].msgText, /2026-11-19T10-00-00-000Z_s1\.jsonl/);

		// /memory proposals clear resets proposals file
		notifications.length = 0;
		await memCmd.handler("proposals clear", fakeCtx);
		assert.equal(notifications[0].msgText, "memory proposals: cleared");

		notifications.length = 0;
		await memCmd.handler("proposals", fakeCtx);
		assert.equal(notifications[0].msgText, "memory proposals: none");

		// No commits made to memory repo
		assert.equal(gitCommitCount(memHome), commitsBefore);

		// droppedCount > 0 shows omitted summary line
		const proposalsFile = path.join(path.dirname(memHome), "colab-batch-proposals.json");
		fs.writeFileSync(
			proposalsFile,
			JSON.stringify({
				updatedAt: new Date(nowMs).toISOString(),
				duplicates: [],
				retro: [{ key: "s.jsonl", fileName: "s.jsonl", date: "2026-11-18", probability: 0.9, snippet: "fix it" }],
				droppedDuplicates: 2,
				droppedRetro: 1,
				droppedCount: 3,
			}),
		);
		notifications.length = 0;
		await memCmd.handler("proposals", fakeCtx);
		assert.match(notifications[0].msgText, /\(3 lower-scored candidates omitted\)/);

		// (b) Corrupt proposals JSON warns without throwing
		fs.writeFileSync(proposalsFile, "{broken");
		notifications.length = 0;
		await memCmd.handler("proposals", fakeCtx);
		assert.equal(notifications.length, 1);
		assert.equal(notifications[0].level, "warning");
		assert.match(notifications[0].msgText, /corrupt/i);

		// (c) Child session (PI_TASK_DEPTH=1) triggers 0 Colab batch calls
		const childBus = { isOnline: false, listeners: new Set() };
		let childCalls = 0;
		const childFake = makeFakePi();
		xiegentMemory(childFake.pi, {
			env: { PI_TASK_DEPTH: "1" },
			memoryHome: memHome,
			sessionsRoot,
			colabBus: childBus,
			colabBatchNow: () => nowMs + 24 * 60 * 60 * 1000,
			colabBatchClient: {
				async postEmbeddings() {
					childCalls += 1;
					return { ok: true, body: { data: [] } };
				},
				async postJudge() {
					childCalls += 1;
					return { ok: true, body: { answers: { retro: { type: "noul", noul: 0.9 } } } };
				},
			},
		});
		publishColabStatus(true, { atMs: nowMs, idleSeconds: 10, idleStopMin: 45, remainingMin: 44 }, childBus);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(childCalls, 0);
		assert.equal(childBus.listeners.size, 0);
	} finally {
		await fake.emit("session_shutdown");
	}
});

// --- P1: proposal notices no longer repeat (seen keys) -----------------------

function noticesOf(results) {
	return results
		.filter((r) => r?.message?.customType === "xiegent-memory:notice")
		.map((r) => r.message.content)
		.join("\n");
}

/** Boots one extension instance over `memHome` with a bus and a Colab client. */
function bootInstance(memHome, sessionsRoot, work, bus, nowMs, client, csearchHome = loopbackCsearchHome(), extra = {}) {
	const fake = makeFakePi();
	const notifications = [];
	xiegentMemory(fake.pi, {
		...extra,
		env: { PI_TASK_DEPTH: "0" },
		memoryHome: memHome,
		sessionsRoot,
		colabBus: bus,
		csearchHome,
		colabBatchNow: () => nowMs,
		csearchScript: path.join(path.dirname(memHome), "no-csearch.py"),
		colabBatchClient: client,
	});
	const ctx = {
		cwd: work,
		ui: { notify: (msgText, level) => notifications.push({ msgText, level }) },
		sessionManager: { getBranch: () => [], getSessionId: () => "sess-p1" },
	};
	return { fake, notifications, ctx };
}

/** A client whose embeddings give one duplicate pair and whose judge flags one retro session. */
function countingClient(counter = { embed: 0, judge: 0 }) {
	return {
		counter,
		async postEmbeddings(req) {
			counter.embed += 1;
			return { ok: true, body: { data: req.input.map((_, index) => ({ index, embedding: [1, 0] })) } };
		},
		async postJudge() {
			counter.judge += 1;
			return { ok: true, body: { answers: { retro: { type: "noul", noul: 0.9 } } } };
		},
	};
}

async function seedOnePair(memHome, sessionsRoot, work, nowMs) {
	await applyWrite(memHome, { scope: "global", target: "notes/n1.md", action: "add", description: "d1", text: "alpha note", cwd: work });
	await applyWrite(memHome, { scope: "global", target: "notes/n2.md", action: "add", description: "d2", text: "beta note", cwd: work });
	makeSession(
		path.join(sessionsRoot, "proj"),
		"2026-11-19T10-00-00-000Z_s1",
		work,
		[msg("user", "You broke the contract here, fix it.")],
		nowMs - 60 * 60 * 1000,
	);
}

function writeProposals(proposalsFile, nowMs, duplicates, retro = []) {
	fs.mkdirSync(path.dirname(proposalsFile), { recursive: true });
	fs.writeFileSync(
		proposalsFile,
		JSON.stringify({ updatedAt: new Date(nowMs).toISOString(), duplicates, retro }),
	);
}

const DUP_A = {
	key: "global/notes/n1.md::global/notes/n2.md",
	noteA: "global/notes/n1.md",
	descriptionA: "d1",
	noteB: "global/notes/n2.md",
	descriptionB: "d2",
	similarity: 0.93,
};

const DUP_B = {
	key: "global/notes/n3.md::global/notes/n4.md",
	noteA: "global/notes/n3.md",
	descriptionA: "d3",
	noteB: "global/notes/n4.md",
	descriptionB: "d4",
	similarity: 0.91,
};

test("P1 (a): cleared proposals are dismissed, so the next day's batch re-proposes nothing", async () => {
	const base = tmpDir("xcb-p1a-");
	const memHome = path.join(base, "memory");
	const sessionsRoot = path.join(base, "sessions");
	const work = tmpDir("xcb-wp1a-");
	const nowMs = new Date("2026-11-19T15:00:00").getTime();
	const day2Ms = nowMs + 24 * 60 * 60 * 1000;

	await seedOnePair(memHome, sessionsRoot, work, nowMs);
	const bus = { isOnline: false, listeners: new Set() };
	const one = bootInstance(memHome, sessionsRoot, work, bus, nowMs, countingClient());

	try {
		await one.fake.emit("session_start", { reason: "startup" }, one.ctx);
		publishColabStatus(true, { atMs: nowMs, idleSeconds: 10, idleStopMin: 45, remainingMin: 44 }, bus);
		await new Promise((r) => setTimeout(r, 40));
		assert.ok(one.notifications.some((n) => n.msgText.startsWith("memory batch: ")));

		// Clearing records every current proposal key as dismissed.
		one.notifications.length = 0;
		await one.fake.commands.get("memory").handler("proposals clear", one.ctx);
		assert.equal(one.notifications[0].msgText, "memory proposals: cleared");
		const seen = readSeenKeys(defaultSeenFile(memHome));
		assert.deepEqual(seen.dismissedKeys, ["dup:global/notes/n1.md::global/notes/n2.md", "retro:2026-11-19T10-00-00-000Z_s1.jsonl"]);
		assert.equal(seen.notifiedKeys.length, 2);
	} finally {
		await one.fake.emit("session_shutdown");
	}

	// Next day: the same notes and session must not come back.
	const bus2 = { isOnline: false, listeners: new Set() };
	const day2Client = countingClient();
	const two = bootInstance(memHome, sessionsRoot, work, bus2, day2Ms, day2Client);
	try {
		await two.fake.emit("session_start", { reason: "startup" }, two.ctx);
		publishColabStatus(true, { atMs: day2Ms, idleSeconds: 10, idleStopMin: 45, remainingMin: 44 }, bus2);
		await new Promise((r) => setTimeout(r, 40));
		assert.ok(day2Client.counter.embed + day2Client.counter.judge > 0, "the batch must still run");
		assert.equal(two.notifications.filter((n) => n.msgText.startsWith("memory batch: ")).length, 0);

		const props = readColabProposals(defaultProposalsFile(memHome));
		assert.equal(props.proposals.duplicates.length, 0);
		assert.equal(props.proposals.retro.length, 0);

		const firstTurn = await two.fake.emit("before_agent_start", { prompt: "hi", systemPromptOptions: { sections: {} } }, two.ctx);
		assert.equal(noticesOf(firstTurn).includes("pending colab batch proposals"), false);
	} finally {
		await two.fake.emit("session_shutdown");
	}
});

test("P1 (b): the pending notice appears once, stays silent next session, and returns for a new pair", async () => {
	const base = tmpDir("xcb-p1b-");
	const memHome = path.join(base, "memory");
	const work = tmpDir("xcb-wp1b-");
	const nowMs = new Date("2026-11-19T15:00:00").getTime();
	const proposalsFile = defaultProposalsFile(memHome);
	writeProposals(proposalsFile, nowMs, [DUP_A]);

	const first = bootInstance(memHome, path.join(base, "s1"), work, { isOnline: false, listeners: new Set() }, nowMs, countingClient());
	try {
		await first.fake.emit("session_start", { reason: "startup" }, first.ctx);
		const r1 = await first.fake.emit("before_agent_start", { prompt: "hi", systemPromptOptions: { sections: {} } }, first.ctx);
		assert.match(
			noticesOf(r1),
			/pending colab batch proposals: 1 new duplicate group\(s\), 0 grown duplicate group\(s\), 0 retro candidate\(s\) \(run \/memory proposals to review; nothing applied automatically\)/,
		);
	} finally {
		await first.fake.emit("session_shutdown");
	}

	const second = bootInstance(memHome, path.join(base, "s2"), work, { isOnline: false, listeners: new Set() }, nowMs, countingClient());
	try {
		await second.fake.emit("session_start", { reason: "startup" }, second.ctx);
		const r2 = await second.fake.emit("before_agent_start", { prompt: "hi", systemPromptOptions: { sections: {} } }, second.ctx);
		assert.equal(noticesOf(r2).includes("pending colab batch proposals"), false);

		// One new pair -> one notice, counting only the unseen pair.
		writeProposals(proposalsFile, nowMs, [DUP_A, DUP_B]);
		await second.fake.emit("session_start", { reason: "new" }, second.ctx);
		const r3 = await second.fake.emit("before_agent_start", { prompt: "hi", systemPromptOptions: { sections: {} } }, second.ctx);
		assert.match(noticesOf(r3), /pending colab batch proposals: 1 new duplicate group\(s\), 0 grown duplicate group\(s\), 0 retro candidate\(s\)/);

		// And only once: the third session is silent again.
		await second.fake.emit("session_start", { reason: "new" }, second.ctx);
		const r4 = await second.fake.emit("before_agent_start", { prompt: "hi", systemPromptOptions: { sections: {} } }, second.ctx);
		assert.equal(noticesOf(r4).includes("pending colab batch proposals"), false);
	} finally {
		await second.fake.emit("session_shutdown");
	}
});

test("P1 (c): a second runDailyColabBatch on the same day calls the client zero times", async () => {
	const base = tmpDir("xcb-p1c-");
	const memHome = path.join(base, "memory");
	const sessionsRoot = path.join(base, "sessions");
	const work = tmpDir("xcb-wp1c-");
	const nowMs = new Date("2026-11-19T15:00:00").getTime();

	await seedOnePair(memHome, sessionsRoot, work, nowMs);
	const client = countingClient();
	const first = await runDailyColabBatch({ memoryHome: memHome, cwd: work, sessionsRoot, now: () => nowMs, client });
	assert.equal(first.ran, true);
	const afterFirst = { ...client.counter };
	assert.ok(afterFirst.embed > 0 && afterFirst.judge > 0);

	const second = await runDailyColabBatch({ memoryHome: memHome, cwd: work, sessionsRoot, now: () => nowMs, client });
	assert.equal(second.ran, false);
	assert.equal(second.reason, "already-ran-today");
	assert.deepEqual(client.counter, afterFirst);
});

test("P1 (d): a missing or broken seen file reads as empty and never blocks the batch", async () => {
	const base = tmpDir("xcb-p1d-");
	const memHome = path.join(base, "memory");
	const sessionsRoot = path.join(base, "sessions");
	const work = tmpDir("xcb-wp1d-");
	const nowMs = new Date("2026-11-19T15:00:00").getTime();
	const seenFile = defaultSeenFile(memHome);
	fs.mkdirSync(path.dirname(seenFile), { recursive: true });

	assert.deepEqual(readSeenKeys(seenFile), { notifiedKeys: [], dismissedKeys: [] });
	fs.writeFileSync(seenFile, "{not json");
	assert.deepEqual(readSeenKeys(seenFile), { notifiedKeys: [], dismissedKeys: [] });
	fs.writeFileSync(seenFile, JSON.stringify({ notifiedKeys: "nope", dismissedKeys: { a: 1 } }));
	assert.deepEqual(readSeenKeys(seenFile), { notifiedKeys: [], dismissedKeys: [] });
	fs.writeFileSync(seenFile, JSON.stringify({ notifiedKeys: ["a", 7, null, "b"], dismissedKeys: ["c"] }));
	assert.deepEqual(readSeenKeys(seenFile), { notifiedKeys: ["a", "b"], dismissedKeys: ["c"] });

	// Over 2000 keys: only the newest 2000 are kept, oldest dropped.
	const many = Array.from({ length: 2100 }, (_, i) => `dup:k${i}`);
	recordSeenKeys(seenFile, many);
	const capped = readSeenKeys(seenFile);
	assert.equal(capped.notifiedKeys.length, 2000);
	assert.equal(capped.notifiedKeys[0], "dup:k100");
	assert.equal(capped.notifiedKeys[1999], "dup:k2099");
	assert.deepEqual(capped.dismissedKeys, ["c"]);

	// Namespaced keys keep a `::` in a note path apart from a retro file name.
	const namespaced = proposalKeys({
		updatedAt: "",
		duplicates: [{ ...DUP_A, key: "메모/가::메모/나.md" }],
		retro: [{ key: "메모/가::메모/나.md", fileName: "x.jsonl", date: "2026-11-19", probability: 0.9, snippet: "" }],
		droppedDuplicates: 0,
		droppedRetro: 0,
		droppedCount: 0,
	});
	assert.deepEqual(namespaced, ["dup:메모/가::메모/나.md", "retro:메모/가::메모/나.md"]);

	// A non-object seen file must not stop the batch from proposing.
	fs.writeFileSync(seenFile, "[]");
	await seedOnePair(memHome, sessionsRoot, work, nowMs);
	const res = await runDailyColabBatch({ memoryHome: memHome, cwd: work, sessionsRoot, now: () => nowMs, client: countingClient() });
	assert.equal(res.ran, true);
	assert.equal(res.addedDuplicates, 1);
	assert.equal(res.addedRetro, 1);
});

test("pending notice: a pair joining a shown group reads as grown, a pair inside a shown group adds no notice", async () => {
	const base = tmpDir("xcb-grownotice-");
	const memHome = path.join(base, "memory");
	const work = tmpDir("xcb-wgrownotice-");
	const nowMs = new Date("2026-11-19T15:00:00").getTime();
	const proposalsFile = defaultProposalsFile(memHome);
	const join = dupPair("global/notes/n2.md", "global/notes/n5.md", 0.9);
	const inside = dupPair("global/notes/n1.md", "global/notes/n5.md", 0.88);
	writeProposals(proposalsFile, nowMs, [DUP_A]);

	const inst = bootInstance(memHome, path.join(base, "s"), work, { isOnline: false, listeners: new Set() }, nowMs, countingClient());
	const turn = async (reason) => {
		await inst.fake.emit("session_start", { reason }, inst.ctx);
		return noticesOf(await inst.fake.emit("before_agent_start", { prompt: "hi", systemPromptOptions: { sections: {} } }, inst.ctx));
	};
	try {
		assert.match(await turn("startup"), /1 new duplicate group\(s\), 0 grown duplicate group\(s\)/);

		// n5 joins the shown n1-n2 group: one grown group, no new one.
		writeProposals(proposalsFile, nowMs, [DUP_A, join]);
		assert.match(await turn("new"), /pending colab batch proposals: 0 new duplicate group\(s\), 1 grown duplicate group\(s\), 0 retro candidate\(s\)/);

		// n1-n5 links notes already shown together: no notice, and the pair is marked seen.
		writeProposals(proposalsFile, nowMs, [DUP_A, join, inside]);
		assert.equal((await turn("new")).includes("pending colab batch proposals"), false);
		assert.ok(readSeenKeys(defaultSeenFile(memHome)).notifiedKeys.includes(`dup:${inside.key}`));
	} finally {
		await inst.fake.emit("session_shutdown");
	}
});

test("P1 (e): two extension instances over one memoryHome do not repeat each other's notice", async () => {
	const base = tmpDir("xcb-p1e-");
	const memHome = path.join(base, "memory");
	const work = tmpDir("xcb-wp1e-");
	const nowMs = new Date("2026-11-19T15:00:00").getTime();
	writeProposals(defaultProposalsFile(memHome), nowMs, [DUP_A]);

	const a = bootInstance(memHome, path.join(base, "sa"), work, { isOnline: false, listeners: new Set() }, nowMs, countingClient());
	const b = bootInstance(memHome, path.join(base, "sb"), work, { isOnline: false, listeners: new Set() }, nowMs, countingClient());
	try {
		await a.fake.emit("session_start", { reason: "startup" }, a.ctx);
		const ra = await a.fake.emit("before_agent_start", { prompt: "hi", systemPromptOptions: { sections: {} } }, a.ctx);
		assert.match(noticesOf(ra), /pending colab batch proposals: 1 new duplicate group\(s\), 0 grown duplicate group\(s\)/);

		await b.fake.emit("session_start", { reason: "startup" }, b.ctx);
		const rb = await b.fake.emit("before_agent_start", { prompt: "hi", systemPromptOptions: { sections: {} } }, b.ctx);
		assert.equal(noticesOf(rb).includes("pending colab batch proposals"), false);

		// Viewing in b marks them seen for a reloaded a too (the file, not a module variable).
		await b.fake.commands.get("memory").handler("proposals", b.ctx);
		await a.fake.emit("session_start", { reason: "reload" }, a.ctx);
		const ra2 = await a.fake.emit("before_agent_start", { prompt: "hi", systemPromptOptions: { sections: {} } }, a.ctx);
		assert.equal(noticesOf(ra2).includes("pending colab batch proposals"), false);
	} finally {
		await a.fake.emit("session_shutdown");
		await b.fake.emit("session_shutdown");
	}
});

const dupPair = (a, b, similarity, descA = `desc ${a}`, descB = `desc ${b}`) => ({
	key: `${a}::${b}`,
	noteA: a,
	descriptionA: descA,
	noteB: b,
	descriptionB: descB,
	similarity,
});

test("groupDuplicates links pairs into groups, biggest first, with a representative note", () => {
	const c = ["global/notes/c1.md", "global/notes/c2.md", "global/notes/c3.md", "global/notes/c4.md"];
	const pairs = [];
	// A 4-note clique (6 pairs) where c2 has the highest summed similarity.
	for (let i = 0; i < c.length; i++) {
		for (let j = i + 1; j < c.length; j++) pairs.push(dupPair(c[i], c[j], i === 1 || j === 1 ? 0.92 : 0.88));
	}
	// A separate pair and a chain x-y-z joined only through y.
	pairs.push(dupPair("global/notes/p1.md", "global/notes/p2.md", 0.95));
	pairs.push(dupPair("global/notes/x.md", "global/notes/y.md", 0.86), dupPair("global/notes/y.md", "global/notes/z.md", 0.87));
	const groups = groupDuplicates(pairs);
	assert.deepEqual(
		groups.map((g) => g.notes.length),
		[4, 3, 2],
	);
	assert.deepEqual(groups[0].notes, c);
	assert.equal(groups[0].representative, "global/notes/c2.md");
	assert.equal(groups[0].representativeDescription, "desc global/notes/c2.md");
	assert.equal(groups[0].minSimilarity, 0.88);
	assert.equal(groups[0].maxSimilarity, 0.92);
	assert.deepEqual(groups[1].notes, ["global/notes/x.md", "global/notes/y.md", "global/notes/z.md"]);
	assert.equal(groups[1].representative, "global/notes/y.md");
	assert.deepEqual(groupDuplicates([]), []);
});

test("formatColabProposals shows groups, caps notes per group and groups shown, and strips control characters", () => {
	const big = Array.from({ length: 23 }, (_, i) => `global/notes/big-${String(i).padStart(2, "0")}.md`);
	const pairs = big.slice(1).map((n) => dupPair(big[0], n, 0.9, "회고: 영어로 씀\u0007 실수\n두 번째 줄"));
	// 11 more two-note groups so 12 groups exist and 2 are hidden.
	for (let i = 0; i < 11; i++) pairs.push(dupPair(`global/notes/s${i}a.md`, `global/notes/s${i}b\u001b[31m.md`, 0.86));
	const text = formatColabProposals({
		updatedAt: "2026-11-20T00:00:00.000Z",
		duplicates: pairs,
		retro: [],
		droppedDuplicates: 0,
		droppedRetro: 0,
		droppedCount: 0,
	});
	const lines = text.split("\n");
	assert.equal(lines[0], "## 중복 기억 묶음 (12)");
	assert.equal(lines[1], '1. 노트 23개 · 유사도 0.900 · 대표: "회고: 영어로 씀 실수 두 번째 줄"');
	assert.equal(lines.filter((l) => l.startsWith("   - global/notes/big-")).length, 20);
	assert.ok(lines.includes("   - … (3개 더)"));
	assert.equal(lines.filter((l) => /^\d+\. 노트 /.test(l)).length, 10);
	assert.equal(lines.at(-1), "… (묶음 2개 더)");
	assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text), "no control characters in the view");
});

test("classifyDuplicateGroups: a group with no older note is new, a joined note or a link of two groups is grown, a pair inside a group is neither", () => {
	const n = (x) => `global/notes/${x}.md`;
	const old = [dupPair(n("a"), n("b"), 0.9), dupPair(n("c"), n("d"), 0.9), dupPair(n("e"), n("f"), 0.9), dupPair(n("f"), n("g"), 0.9)];
	const fresh = [
		dupPair(n("b"), n("x"), 0.9), // a-b gains x: grown
		dupPair(n("d"), n("e"), 0.9), // links c-d with e-f-g: one grown group
		dupPair(n("e"), n("g"), 0.9), // inside e-f-g: no change on its own
		dupPair(n("p"), n("q"), 0.9), // all new: new
	];
	const freshKeys = new Set(fresh.map((d) => d.key));
	const isFresh = (d) => freshKeys.has(d.key);
	assert.deepEqual(classifyDuplicateGroups([...old, ...fresh], isFresh), { newGroups: 1, grownGroups: 2 });
	// Only the pair inside a shown group: no group changed.
	const inside = [dupPair(n("e"), n("g"), 0.9)];
	assert.deepEqual(classifyDuplicateGroups([...old, ...inside], (d) => d.key === inside[0].key), { newGroups: 0, grownGroups: 0 });
	assert.deepEqual(classifyDuplicateGroups([], () => true), { newGroups: 0, grownGroups: 0 });
	assert.deepEqual(classifyDuplicateGroups(old, () => false), { newGroups: 0, grownGroups: 0 });
});

// `count` notes <label>-000.. on one arc of topic plane `topic` (angle step 0.015, so every pair
// is >= 0.95 similar). Topics are orthogonal planes, so notes of different topics never pair.
const arc = (count, { topic = 0, label = "c", start = 0, step = 0.015 } = {}) =>
	Array.from({ length: count }, (_, i) => ({ name: `${label}-${String(i).padStart(3, "0")}`, topic, angle: start + i * step }));

// Runs the real daily batch over `notes` ({ name, topic, angle }) plus an unrelated seed note.
async function runArcBatch(prefix, notes, { existingDups = [], dismissedKeys = [] } = {}) {
	const base = tmpDir(prefix);
	const memHome = path.join(base, "memory");
	const work = tmpDir(`${prefix}w-`);
	const sessionsRoot = path.join(base, "sessions");
	fs.mkdirSync(sessionsRoot, { recursive: true });
	const nowMs = new Date("2026-11-19T14:00:00").getTime();
	await applyWrite(memHome, { scope: "global", target: "notes/seed.md", action: "add", description: "seed", text: "seed", cwd: work });
	const notesDir = path.join(memHome, "global", "notes");
	notes.forEach((n, i) => {
		const p = path.join(notesDir, `${n.name}.md`);
		fs.writeFileSync(p, `---\ndescription: ${n.name}\n---\npoint-${i}\n`);
		const t = (nowMs - (notes.length - i) * 1000) / 1000;
		fs.utimesSync(p, t, t);
	});
	const proposalsFile = defaultProposalsFile(memHome);
	const seenFile = defaultSeenFile(memHome);
	if (existingDups.length > 0) writeProposals(proposalsFile, nowMs, existingDups);
	if (dismissedKeys.length > 0) recordSeenKeys(seenFile, [], dismissedKeys);
	const dims = 2 * Math.max(0, ...notes.map((n) => n.topic)) + 3;
	const res = await runDailyColabBatch({
		memoryHome: memHome,
		cwd: work,
		sessionsRoot,
		seenFile,
		now: () => nowMs,
		client: {
			async postEmbeddings(req) {
				const data = req.input.map((txt, index) => {
					const m = /\bpoint-(\d+)\b/.exec(txt);
					const vec = Array(dims).fill(0);
					if (m) {
						const n = notes[Number(m[1])];
						vec[2 * n.topic] = Math.cos(n.angle);
						vec[2 * n.topic + 1] = Math.sin(n.angle);
					} else vec[dims - 1] = 1;
					return { index, embedding: vec };
				});
				return { ok: true, body: { data } };
			},
			async postJudge() {
				return { ok: true, body: { answers: { retro: { type: "noul", noul: 0.1 } } } };
			},
		},
	});
	return { res, saved: readColabProposals(proposalsFile).proposals };
}

test("daily batch: pairs that join a group already proposed count as one grown group, not a new one", async () => {
	const shown = dupPair("global/notes/c-000.md", "global/notes/c-001.md", 0.99);
	const { res, saved } = await runArcBatch("xcb-grow-", arc(3), { existingDups: [shown] });
	assert.equal(res.ran, true);
	assert.equal(res.addedDuplicates, 2);
	assert.equal(res.newDuplicateGroups, 0);
	assert.equal(res.grownDuplicateGroups, 1);
	assert.equal(saved.duplicates.length, 3);
});

const gapOf = (d) => Math.abs(Number(/-(\d+)\.md$/.exec(d.noteA)[1]) - Number(/-(\d+)\.md$/.exec(d.noteB)[1]));

test("daily batch: a 21-note topic (210 threshold pairs) stores 41 pairs, so it no longer fills the cap alone", async () => {
	const { res, saved } = await runArcBatch("xcb-top3-", [...arc(21), ...arc(1, { topic: 1, label: "lone" }), ...arc(2, { topic: 2, label: "pair" })]);
	assert.equal(res.ran, true);
	// gap 1: 20, gap 2: 19, gap 3 from the two ends: 2; the separate pair: 1.
	assert.equal(res.totalDuplicates, 42);
	assert.equal(saved.droppedDuplicates, 0);
	assert.deepEqual(
		groupDuplicates(saved.duplicates).map((g) => g.notes.length),
		[21, 2],
	);
	assert.equal(saved.duplicates.filter((d) => gapOf(d) >= 4).length, 0);
});

test("daily batch: five 21-note topics (205 pairs after the top 3) keep all five groups and drop the 5 least similar pairs", async () => {
	const notes = [0, 1, 2, 3, 4].flatMap((topic) => arc(21, { topic, label: `t${topic}` }));
	const { res, saved } = await runArcBatch("xcb-cap200-", notes);
	assert.equal(res.ran, true);
	assert.equal(res.totalDuplicates, 200);
	assert.equal(saved.droppedDuplicates, 5);
	assert.equal(res.newDuplicateGroups, 5);
	assert.deepEqual(
		groupDuplicates(saved.duplicates).map((g) => g.notes.length),
		[21, 21, 21, 21, 21],
	);
	// Only gap-3 pairs (10, the least similar) are dropped: 5 of them go, every gap-1 and gap-2 pair stays.
	assert.equal(saved.duplicates.filter((d) => gapOf(d) <= 2).length, 195);
	assert.equal(saved.duplicates.filter((d) => gapOf(d) === 3).length, 5);
});

// Two 4-note topics on one arc (step 0.01) whose facing ends a-003 (0.03) and b-000 (0.58) are 0.55 rad
// apart: cos 0.8525 >= 0.85, while every other cross pair is >= 0.56 rad apart (cos <= 0.8473).
const BRIDGED = [...arc(4, { label: "a", step: 0.01 }), ...arc(4, { label: "b", start: 0.58, step: 0.01 })];
const BRIDGE_KEY = "global/notes/a-003.md::global/notes/b-000.md";

test("daily batch: a weak bridge that is in neither note's top 3 is cut, so two topics stay two groups", async () => {
	const { saved } = await runArcBatch("xcb-bridge-", BRIDGED);
	assert.equal(saved.duplicates.some((d) => d.key === BRIDGE_KEY), false);
	assert.equal(saved.duplicates.length, 12);
	assert.deepEqual(
		groupDuplicates(saved.duplicates).map((g) => g.notes.length),
		[4, 4],
	);
});

test("daily batch: after a clear, the cut bridge does not move up into the top 3 and come back", async () => {
	const a = BRIDGED.slice(0, 4).map((n) => `global/notes/${n.name}.md`);
	const b = BRIDGED.slice(4).map((n) => `global/notes/${n.name}.md`);
	const keysOf = (xs) => xs.flatMap((x, i) => xs.slice(i + 1).map((y) => `dup:${x}::${y}`));
	const { res, saved } = await runArcBatch("xcb-bridge-clear-", BRIDGED, { dismissedKeys: [...keysOf(a), ...keysOf(b)] });
	assert.equal(res.ran, true);
	assert.equal(res.addedDuplicates, 0);
	assert.deepEqual(saved.duplicates, []);
});

test("daily batch: pairs left from older runs (before the top-3 cut) are cut too when merged", async () => {
	const x = [0, 1, 2, 3, 4].map((i) => `global/notes/old-x${i}.md`);
	// A 5-note clique stored in full (10 pairs, all 0.9): with key-order ties each note keeps its first three
	// keys, and only x3-x4 is in neither end's top 3.
	const legacy = x.flatMap((a, i) => x.slice(i + 1).map((b) => dupPair(a, b, 0.9)));
	const { saved } = await runArcBatch("xcb-legacy-", arc(2), { existingDups: legacy });
	const kept = saved.duplicates.filter((d) => d.noteA.includes("old-x"));
	assert.equal(kept.length, 9);
	assert.equal(kept.some((d) => d.key === `${x[3]}::${x[4]}`), false);
	assert.equal(saved.duplicates.length, 10);
});

test("keepTopPairsPerNote: every note keeps its strongest pair, a bridge stays when an end has fewer than k stronger pairs", () => {
	const n = (x) => `global/notes/${x}.md`;
	// Hub h with five leaves that pair with nothing else: each leaf's top 1 is its hub pair, so all stay.
	const hub = [0.9, 0.89, 0.88, 0.87, 0.86].map((s, i) => dupPair(n("h"), n(`l${i}`), s));
	assert.equal(keepTopPairsPerNote(hub).length, 5);
	// Two 3-note topics: a bridge is each end's third pair, inside k = 3, so it stays (a known limit).
	const tri = (p) => [dupPair(n(`${p}1`), n(`${p}2`), 0.95), dupPair(n(`${p}1`), n(`${p}3`), 0.95), dupPair(n(`${p}2`), n(`${p}3`), 0.95)];
	const bridge = dupPair(n("x1"), n("y1"), 0.86);
	assert.equal(keepTopPairsPerNote([...tri("x"), ...tri("y"), bridge]).length, 7);
	// With k = 2 the same bridge is cut.
	assert.equal(keepTopPairsPerNote([...tri("x"), ...tri("y"), bridge], 2).some((d) => d.key === bridge.key), false);
	assert.deepEqual(keepTopPairsPerNote([]), []);
});

// #229 acceptance 7: a bus left online (e.g. by an older CLI session) must not start Colab work for a browser session.
for (const [label, browser] of [["browser session: no session index, no batch", true], ["loopback control: both start", false]]) {
	test(`#229-7 stale online bus at subscription, ${label}`, async () => {
		const base = tmpDir("xcb-229-");
		const memHome = path.join(base, "memory");
		const sessionsRoot = path.join(base, "sessions");
		const work = tmpDir("xcb-w229-");
		const nowMs = new Date("2026-11-19T15:00:00").getTime();
		await seedOnePair(memHome, sessionsRoot, work, nowMs);
		const csearchHome = tmpDir("xcb-csearch-");
		const key = ["brow", "ser", process.pid].join("-");
		const session = browser
			? { kind: "browser", session_name: "browser", base_url: "https://abc.trycloudflare.com", api_key: key }
			: { base_url: "http://127.0.0.1:8091", api_key: key };
		fs.writeFileSync(path.join(csearchHome, "colab_session.json"), JSON.stringify(session));
		const bus = { isOnline: false, listeners: new Set() };
		publishColabStatus(true, { atMs: nowMs, idleSeconds: 10, idleStopMin: 45, remainingMin: 44 }, bus);
		const indexCalls = [];
		const client = countingClient();
		const inst = bootInstance(memHome, sessionsRoot, work, bus, nowMs, client, csearchHome, {
			csearchIndexRunner: async (req) => {
				indexCalls.push(req);
				return { exitCode: 0, stdout: JSON.stringify({ ok: true }) };
			},
		});
		try {
			await inst.fake.emit("session_start", { reason: "startup" }, inst.ctx);
			await new Promise((r) => setTimeout(r, 40));
			const batchCalls = client.counter.embed + client.counter.judge;
			assert.equal(indexCalls.length, browser ? 0 : 1);
			assert.equal(batchCalls > 0, !browser);
		} finally {
			await inst.fake.emit("session_shutdown");
		}
	});
}
