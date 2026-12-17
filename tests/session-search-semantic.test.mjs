import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { publishColabStatus } from "../extensions/shared/colab-client.ts";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import {
	DEFAULT_SEMANTIC_TIMEOUT_MS,
	MAX_CSEARCH_STDOUT_BYTES,
	runCsearchProcess,
	runCsearchSessionIndex,
	searchSessionsHybrid,
} from "../extensions/xiegent-memory/session-search.ts";

const cleanups = [];
test.after(() => {
	while (cleanups.length > 0) {
		const dir = cleanups.pop();
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			/* ignore cleanup errors */
		}
	}
});

function tmpDir(prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	cleanups.push(dir);
	return dir;
}

/** A csearch home whose default session file has `baseUrl` (and `kind`); the bus listener checks it (#229). */
function csearchHomeWith(baseUrl, kind) {
	const home = tmpDir("xsss-csearch-");
	const session = { base_url: baseUrl, api_key: ["loop", "back", process.pid].join("-"), ...(kind ? { kind } : {}) };
	fs.writeFileSync(path.join(home, "colab_session.json"), JSON.stringify(session));
	return home;
}

function makeSession(dir, name, cwd, events) {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${name}.jsonl`);
	const header = { type: "session", version: 3, id: name, timestamp: "2026-11-18T00:00:00.000Z", cwd };
	fs.writeFileSync(file, [header, ...events].map((e) => JSON.stringify(e)).join("\n") + "\n");
	return file;
}

function msg(role, text) {
	return { type: "message", message: { role, content: [{ type: "text", text }] } };
}

test("Scenario 6-1: searchSessionsHybrid returns formatted semantic hits and redacts secrets in snippets", async () => {
	const root = tmpDir("xsss-s1-");
	const fakeSecret = `${"sk-proj-"}${"AbCdEf1234567890".repeat(2)}`;
	const marker = `[${"REDACTED"}:api-key]`;
	let capturedReq;

	const out = await searchSessionsHybrid({
		root,
		query: "지난번 터널 끊긴 원인",
		scope: "project",
		cwd: "C:\\Work\\Proj",
		excludeFile: "C:\\Work\\Proj\\live.jsonl",
		limit: 5,
		csearchRunner: async (req) => {
			capturedReq = req;
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					ok: true,
					mode: "semantic",
					online: true,
					index_missing: false,
					indexed_sessions: 42,
					query_truncated: false,
					hits: [
						{
							date: "2026-11-18",
							file_name: "2026-11-18T09-12-00-000Z_abc.jsonl",
							file_path: "C:/Users/alice/.pi/agent/sessions/proj/2026-11-18T09-12-00-000Z_abc.jsonl",
							role: "assistant",
							score: 0.8742,
							snippet: `SSH 터널이 종료됨 token=${fakeSecret} 복구 완료`,
						},
					],
				}),
			};
		},
	});

	assert.equal(DEFAULT_SEMANTIC_TIMEOUT_MS, 8_000);
	assert.equal(capturedReq.shell, false);
	assert.equal(capturedReq.timeoutMs, 8_000);
	assert.equal(capturedReq.stdin, "지난번 터널 끊긴 원인");
	assert.ok(capturedReq.args.includes("session-search"));
	assert.ok(capturedReq.args.includes("--query-stdin"));
	assert.ok(capturedReq.args.includes("--json"));

	const lines = out.split("\n");
	assert.equal(lines[0], "mode: semantic · 1 hits (42 sessions indexed)");
	assert.equal(lines[1], "- 2026-11-18 · 2026-11-18T09-12-00-000Z_abc.jsonl · assistant");
	assert.equal(lines[2], `  SSH 터널이 종료됨 token=${marker} 복구 완료`);
	assert.equal(out.includes(fakeSecret), false);
});

test("Scenario 6-1b: searchSessionsHybrid formats local_index mode when Colab is offline", async () => {
	const root = tmpDir("xsss-local-");
	const out = await searchSessionsHybrid({
		root,
		query: "터널 끊긴 원인",
		csearchRunner: async () => ({
			exitCode: 0,
			stdout: JSON.stringify({
				ok: true,
				mode: "local_index",
				online: false,
				index_missing: false,
				indexed_sessions: 7,
				query_truncated: false,
				hits: [
					{
						date: "2026-11-17",
						file_name: "2026-11-17T01-00-00-000Z_loc.jsonl",
						role: "user",
						score: 0.5,
						snippet: "로컬 인덱스 검색 결과",
					},
				],
			}),
		}),
	});
	const lines = out.split("\n");
	assert.equal(lines[0], "mode: local_index · 1 hits (7 sessions indexed)");
	assert.equal(lines[1], "- 2026-11-17 · 2026-11-17T01-00-00-000Z_loc.jsonl · user");
	assert.equal(lines[2], "  로컬 인덱스 검색 결과");
});

test("Scenario 6-2(a)(b)(c) & broken inputs #2/#3: timeout, no-index, bad-json, ok:false, spawn error, 1MB overflow, disabled all fall back to BM25", async () => {
	const root = tmpDir("xsss-s2-");
	const cwd = "C:\\Work\\Proj";
	makeSession(path.join(root, "proj"), "2026-11-18T10-00-00-000Z_a", cwd, [
		msg("user", "tunnel dropped because of idle timeout"),
	]);

	// (a) timeout via injected semanticTimeoutMs (hanging runner)
	let abortedOnTimeout = false;
	const timeoutOut = await searchSessionsHybrid({
		root,
		cwd,
		query: "tunnel dropped",
		semanticTimeoutMs: 40,
		csearchRunner: (req) =>
			new Promise((resolve) => {
				req.signal?.addEventListener("abort", () => {
					abortedOnTimeout = true;
					resolve({ exitCode: null, stdout: "", timedOut: true });
				});
			}),
	});
	assert.equal(abortedOnTimeout, true);
	assert.match(timeoutOut.split("\n")[0], /^scanned \d+ of \d+ sessions .* · mode: bm25 \(timeout\)$/);
	assert.match(timeoutOut, /tunnel dropped/);

	// (b) index_missing: true -> no-index
	const noIndexOut = await searchSessionsHybrid({
		root,
		cwd,
		query: "tunnel dropped",
		csearchRunner: async () => ({
			exitCode: 0,
			stdout: JSON.stringify({
				ok: true,
				mode: "none",
				online: false,
				index_missing: true,
				indexed_sessions: 0,
				hits: [],
			}),
		}),
	});
	assert.match(noIndexOut.split("\n")[0], /^scanned \d+ of \d+ sessions .* · mode: bm25 \(no-index\)$/);
	assert.match(noIndexOut, /tunnel dropped/);

	// (c) broken JSON -> bad-json
	const badJsonOut = await searchSessionsHybrid({
		root,
		cwd,
		query: "tunnel dropped",
		csearchRunner: async () => ({ exitCode: 0, stdout: "{broken-json" }),
	});
	assert.match(badJsonOut.split("\n")[0], /^scanned \d+ of \d+ sessions .* · mode: bm25 \(bad-json\)$/);

	// ok: false -> cli-error
	const okFalseOut = await searchSessionsHybrid({
		root,
		cwd,
		query: "tunnel dropped",
		csearchRunner: async () => ({
			exitCode: 0,
			stdout: JSON.stringify({ ok: false, error: "db corrupted" }),
		}),
	});
	assert.match(okFalseOut.split("\n")[0], /^scanned \d+ of \d+ sessions .* · mode: bm25 \(cli-error\)$/);

	// spawn failure -> cli-error
	const spawnErrOut = await searchSessionsHybrid({
		root,
		cwd,
		query: "tunnel dropped",
		csearchRunner: async () => ({ exitCode: null, stdout: "", spawnError: "ENOENT" }),
	});
	assert.match(spawnErrOut.split("\n")[0], /^scanned \d+ of \d+ sessions .* · mode: bm25 \(cli-error\)$/);

	// stdout > 1MB -> cli-error
	const overflowOut = await searchSessionsHybrid({
		root,
		cwd,
		query: "tunnel dropped",
		csearchRunner: async () => ({
			exitCode: 0,
			stdout: "x".repeat(MAX_CSEARCH_STDOUT_BYTES + 10),
		}),
	});
	assert.match(overflowOut.split("\n")[0], /^scanned \d+ of \d+ sessions .* · mode: bm25 \(cli-error\)$/);

	// missing csearchScript with default runner -> immediate cli-error without spawning uv
	const missingScriptOut = await searchSessionsHybrid({
		root,
		cwd,
		query: "tunnel dropped",
		csearchScript: path.join(root, "does-not-exist-csearch.py"),
	});
	assert.match(missingScriptOut.split("\n")[0], /^scanned \d+ of \d+ sessions .* · mode: bm25 \(cli-error\)$/);

	// semanticEnabled: false -> disabled
	const disabledOut = await searchSessionsHybrid({
		root,
		cwd,
		query: "tunnel dropped",
		semanticEnabled: false,
	});
	assert.match(disabledOut.split("\n")[0], /^scanned \d+ of \d+ sessions .* · mode: bm25 \(disabled\)$/);
});

test("Scenario 6-2(d) & broken input #1: NUL and control chars stripped from 40,000-char query, passed only via stdin (never argv)", async () => {
	const root = tmpDir("xsss-stdin-");
	const prefix = "UNIQUE_MARKER_40K_";
	const rawQuery = `${prefix}${"a\x00\x01\x07\x1b\x7f".repeat(8_000)}\t\nend`;
	assert.ok(rawQuery.length > 40_000);

	let capturedReq;
	const out = await searchSessionsHybrid({
		root,
		query: rawQuery,
		csearchRunner: async (req) => {
			capturedReq = req;
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					ok: true,
					mode: "semantic",
					online: true,
					index_missing: false,
					indexed_sessions: 1,
					query_truncated: true,
					hits: [],
				}),
			};
		},
	});

	assert.match(out, /^mode: semantic · 0 hits \(1 sessions indexed\)/);
	assert.equal(capturedReq.shell, false);
	// Query must never appear in argv
	for (const arg of capturedReq.args) {
		assert.equal(arg.includes(prefix), false, "query must not be passed in argv");
		assert.equal(arg.includes("aaaa"), false, "query payload must not be passed in argv");
	}
	// Stdin must have NUL and non-tab/newline control chars stripped, keeping length and \t\n
	assert.equal(/[\x00-\x08\x0b-\x1f\x7f]/.test(capturedReq.stdin), false);
	assert.ok(capturedReq.stdin.startsWith(prefix));
	assert.ok(capturedReq.stdin.endsWith("\t\nend"));
	assert.equal(capturedReq.stdin.length, prefix.length + 8_000 + 5);
});

test("runCsearchProcess real child process: delivers >32,767-char stdin, kills on timeout, and aborts >1MB stdout", async () => {
	const dir = tmpDir("xsss-proc-");

	// 1. Real child echoes stdin byte length without query in argv (40,000 chars > Windows 32,767 argv limit)
	const echoScript = path.join(dir, "echo-stdin.mjs");
	fs.writeFileSync(
		echoScript,
		[
			"let buf = '';",
			"process.stdin.setEncoding('utf8');",
			"process.stdin.on('data', (d) => { buf += d; });",
			"process.stdin.on('end', () => {",
			"  process.stdout.write(JSON.stringify({ argvLen: process.argv.length, stdinLen: buf.length, hasNul: buf.includes('\\x00') }));",
			"});",
		].join("\n"),
	);
	const bigPayload = "x".repeat(40_000);
	const okRes = await runCsearchProcess({
		command: process.execPath,
		args: [echoScript],
		stdin: bigPayload,
		timeoutMs: 5_000,
		maxStdoutBytes: MAX_CSEARCH_STDOUT_BYTES,
		shell: false,
	});
	assert.equal(okRes.exitCode, 0);
	assert.deepEqual(JSON.parse(okRes.stdout), { argvLen: 2, stdinLen: 40_000, hasNul: false });

	// 2. Timeout kills hanging child process
	const hangScript = path.join(dir, "hang.mjs");
	fs.writeFileSync(hangScript, "setInterval(() => {}, 1000);\n");
	const timeoutRes = await runCsearchProcess({
		command: process.execPath,
		args: [hangScript],
		stdin: "",
		timeoutMs: 80,
		maxStdoutBytes: MAX_CSEARCH_STDOUT_BYTES,
		shell: false,
	});
	assert.equal(timeoutRes.timedOut, true);

	// 3. Stdout > 1MB triggers stdoutOverflow and kills child
	const floodScript = path.join(dir, "flood.mjs");
	fs.writeFileSync(floodScript, "process.stdout.write('z'.repeat(1_200_000));\n");
	const floodRes = await runCsearchProcess({
		command: process.execPath,
		args: [floodScript],
		stdin: "",
		timeoutMs: 5_000,
		maxStdoutBytes: MAX_CSEARCH_STDOUT_BYTES,
		shell: false,
	});
	assert.equal(floodRes.stdoutOverflow, true);
	assert.equal(floodRes.stdout, "");

	// 4. Missing binary yields spawnError
	const missingRes = await runCsearchProcess({
		command: path.join(dir, "no-such-binary-xyz"),
		args: [],
		stdin: "",
		timeoutMs: 1_000,
		maxStdoutBytes: MAX_CSEARCH_STDOUT_BYTES,
		shell: false,
	});
	assert.ok(missingRes.spawnError);
});

test("R7: session index resolves csearch.py from $CSEARCH_HOME/install.json", async () => {
	const dir = tmpDir("xsss-install-");
	const installedScript = path.join(dir, "installed", "csearch.py");
	fs.mkdirSync(path.dirname(installedScript), { recursive: true });
	fs.writeFileSync(installedScript, "# fake\n");
	const installedPosix = installedScript.split(path.sep).join("/");
	const csearchHome = path.join(dir, "csearch-home");
	fs.mkdirSync(csearchHome, { recursive: true });
	fs.writeFileSync(path.join(csearchHome, "install.json"), JSON.stringify({ version: 1, script: installedPosix }));
	let capturedReq;
	const res = await runCsearchSessionIndex({
		root: dir,
		csearchHome,
		env: {},
		csearchRunner: async (req) => {
			capturedReq = req;
			return { exitCode: 0, stdout: "{}" };
		},
	});
	assert.equal(res.exitCode, 0);
	assert.equal(capturedReq.args[2], installedPosix);
});

function makeFakePi() {
	const handlers = new Map();
	const tools = new Map();
	const commands = new Map();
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
		tools,
		async emit(event, ...args) {
			for (const h of handlers.get(event) ?? []) {
				await h(...args);
			}
		},
	};
}

test("extension entrypoint: registered session_search tool executes semantic search and falls back to BM25", async () => {
	const sessionsRoot = tmpDir("xsss-ext-sess-");
	const cwd = "C:\\Work\\ExtProj";
	makeSession(path.join(sessionsRoot, "proj"), "2026-11-18T11-00-00-000Z_past", cwd, [
		msg("user", "how we fixed the tunnel disconnect"),
	]);
	const liveFile = makeSession(path.join(sessionsRoot, "proj"), "2026-11-19T11-00-00-000Z_live", cwd, [
		msg("user", "how we fixed the tunnel disconnect live"),
	]);

	const colabBus = { isOnline: false, listeners: new Set() };
	let mode = "semantic";
	const fake = makeFakePi();

	xiegentMemory(fake.pi, {
		env: { PI_TASK_DEPTH: "0" },
		colabBus,
		sessionsRoot,
		semanticTimeoutMs: 50,
		csearchRunner: async (req) => {
			if (mode === "semantic") {
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						ok: true,
						mode: "semantic",
						online: true,
						index_missing: false,
						indexed_sessions: 9,
						query_truncated: false,
						hits: [
							{
								date: "2026-11-18",
								file_name: "2026-11-18T11-00-00-000Z_past.jsonl",
								role: "assistant",
								score: 0.91,
								snippet: "tunnel disconnect fixed via keepalive",
							},
						],
					}),
				};
			}
			if (mode === "no-index") {
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						ok: true,
						mode: "none",
						online: false,
						index_missing: true,
						indexed_sessions: 0,
						hits: [],
					}),
				};
			}
			// timeout
			return new Promise((resolve) => {
				req.signal?.addEventListener("abort", () => resolve({ exitCode: null, stdout: "", timedOut: true }));
			});
		},
	});

	try {
		assert.deepEqual([...fake.tools.keys()].sort(), ["memory", "session_search"]);
		const tool = fake.tools.get("session_search");
		const ctx = { cwd, sessionManager: { getSessionFile: () => liveFile } };

		const semRes = await tool.execute("c1", { query: "tunnel disconnect" }, undefined, undefined, ctx);
		assert.equal(
			semRes.content[0].text,
			[
				"mode: semantic · 1 hits (9 sessions indexed)",
				"- 2026-11-18 · 2026-11-18T11-00-00-000Z_past.jsonl · assistant",
				"  tunnel disconnect fixed via keepalive",
			].join("\n"),
		);

		mode = "no-index";
		const noIdxRes = await tool.execute("c2", { query: "tunnel disconnect" }, undefined, undefined, ctx);
		assert.match(noIdxRes.content[0].text.split("\n")[0], /^scanned 1 of 2 sessions .* · mode: bm25 \(no-index\)$/);
		assert.equal(noIdxRes.content[0].text.includes("live.jsonl"), false);

		mode = "timeout";
		const toRes = await tool.execute("c3", { query: "tunnel disconnect" }, undefined, undefined, ctx);
		assert.match(toRes.content[0].text.split("\n")[0], /^scanned 1 of 2 sessions .* · mode: bm25 \(timeout\)$/);
	} finally {
		await fake.emit("session_shutdown");
	}
});

test("broken input #5: session-index runs once per session on off->on, 0 in child, unsubscribes on shutdown, replays if already online", async () => {
	const sessionsRoot = tmpDir("xsss-idx-sess-");

	// 1. Lead session: two off->on transitions in same session -> session-index called once; shutdown unsubscribes
	const bus1 = { isOnline: false, listeners: new Set() };
	const indexCalls1 = [];
	const fake1 = makeFakePi();
	xiegentMemory(fake1.pi, {
		env: { PI_TASK_DEPTH: "0" },
		colabBus: bus1,
		csearchHome: csearchHomeWith("http://127.0.0.1:8091"),
		sessionsRoot,
		csearchScript: "C:/fake/csearch.py",
		csearchIndexRunner: async (req) => {
			indexCalls1.push(req);
			return { exitCode: 0, stdout: JSON.stringify({ ok: true }) };
		},
	});
	await fake1.emit("session_start", { reason: "startup" }, { cwd: sessionsRoot, ui: { notify: () => {} } });
	assert.equal(bus1.listeners.size, 1);

	const event1 = { atMs: 1000, idleSeconds: 60, idleStopMin: 45, remainingMin: 44 };
	publishColabStatus(true, event1, bus1);
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(indexCalls1.length, 1);
	assert.equal(indexCalls1[0].shell, false);
	assert.deepEqual(indexCalls1[0].args, [
		"run",
		"--script",
		"C:/fake/csearch.py",
		"session-index",
		"--sessions-root",
		sessionsRoot,
		"--json",
	]);

	// Second off->on in same session: must NOT run session-index again
	publishColabStatus(false, undefined, bus1);
	publishColabStatus(true, { ...event1, atMs: 2000 }, bus1);
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(indexCalls1.length, 1);

	// session_shutdown unsubscribes from the bus
	await fake1.emit("session_shutdown");
	assert.equal(bus1.listeners.size, 0);

	// 2. Late subscriber (replayIfOnline: true): bus already online before extension loads -> runs once
	const bus2 = { isOnline: false, listeners: new Set() };
	publishColabStatus(true, event1, bus2);
	const indexCalls2 = [];
	const fake2 = makeFakePi();
	xiegentMemory(fake2.pi, {
		env: { PI_TASK_DEPTH: "0" },
		colabBus: bus2,
		csearchHome: csearchHomeWith("http://127.0.0.1:8091"),
		sessionsRoot,
		csearchIndexRunner: async (req) => {
			indexCalls2.push(req);
			return { exitCode: 0, stdout: JSON.stringify({ ok: true }) };
		},
	});
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(indexCalls2.length, 1);
	await fake2.emit("session_shutdown");
	assert.equal(bus2.listeners.size, 0);

	// 3. Child session (PI_TASK_DEPTH=1): subscribes nothing and runs 0 times
	const bus3 = { isOnline: false, listeners: new Set() };
	const indexCalls3 = [];
	const fake3 = makeFakePi();
	xiegentMemory(fake3.pi, {
		env: { PI_TASK_DEPTH: "1" },
		colabBus: bus3,
		sessionsRoot,
		csearchIndexRunner: async (req) => {
			indexCalls3.push(req);
			return { exitCode: 0, stdout: JSON.stringify({ ok: true }) };
		},
	});
	assert.equal(fake3.tools.size, 0);
	assert.equal(bus3.listeners.size, 0);
	publishColabStatus(true, event1, bus3);
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(indexCalls3.length, 0);
});
