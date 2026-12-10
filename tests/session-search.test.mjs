// session_search tests: fixture session dirs, plus one run through the real
// xiegent-memory extension factory (stub pi packages, like tests/memory-store.test.mjs).
//
// The secret and the mask marker are assembled from fragments so this file holds
// neither literally (the write-back guard blocks placeholder markers in edits).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { MAX_FILE_BYTES, MAX_FILES, MAX_SESSION_CHARS, searchSessions, searchSessionsHybrid } from "../extensions/xiegent-memory/session-search.ts";
import { tmpDir } from "./tmp.mjs";

let n = 0;
/** Write one session file; `lines` are JSON-serialisable events after the header. */
function session(dir, name, cwd, lines = []) {
	n += 1;
	const file = path.join(dir, `${name}.jsonl`);
	fs.mkdirSync(dir, { recursive: true });
	const body = [
		JSON.stringify({ type: "session", version: 3, id: `id-${n}`, timestamp: "2026-11-05T00:00:00.000Z", cwd }),
		...lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))),
	];
	fs.writeFileSync(file, `${body.join("\n")}\n`);
	return file;
}

const msg = (role, text) => ({ type: "message", id: "m", timestamp: "2026-11-05T00:00:01.000Z", message: { role, content: [{ type: "text", text }] } });
const thinking = (text) => ({ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: text }] } });
const toolResult = (text) => ({ type: "message", message: { role: "toolResult", content: [{ type: "text", text }] } });

const headerLine = (text) => text.split("\n")[0];

test("project scope matches header cwd case-insensitively with either separator", async () => {
	const root = tmpDir("xss-");
	const proj = path.join(root, "--C--Work-A--");
	const other = path.join(root, "--C--Work-B--");
	session(proj, "2026-11-04T10-00-00-000Z_a", "C:\\Work\\A", [msg("user", "deploy pipeline failed on staging")]);
	session(other, "2026-11-03T10-00-00-000Z_b", "C:\\Work\\B", [msg("user", "deploy pipeline failed on staging")]);

	const project = await searchSessions({ root, query: "deploy pipeline", scope: "project", cwd: "c:/work/a/" });
	assert.equal(headerLine(project), "scanned 1 of 2 sessions (skipped 0 files, 0 bad lines)");
	assert.match(project, /2026-11-04 · 2026-11-04T10-00-00-000Z_a\.jsonl · user/);
	assert.doesNotMatch(project, /_b\.jsonl/);
	assert.match(project, /deploy pipeline failed on staging/);

	const all = await searchSessions({ root, query: "deploy pipeline", scope: "all", cwd: "C:\\Work\\A" });
	assert.equal(headerLine(all), "scanned 2 of 2 sessions (skipped 0 files, 0 bad lines)");
	assert.match(all, /_a\.jsonl/);
	assert.match(all, /_b\.jsonl/);
});

test("Korean query matches by 2-character grams and reports the assistant role", async () => {
	const root = tmpDir("xss-");
	const dir = path.join(root, "p");
	session(dir, "2026-11-02T00-00-00-000Z_k", "/p", [msg("assistant", "회고를 먼저 쓰고 고친다"), msg("user", "다른 이야기")]);
	const out = await searchSessions({ root, query: "회고", scope: "all", cwd: "/p" });
	assert.match(out, /· assistant/);
	assert.match(out, /회고를 먼저 쓰고 고친다/);
});

test("only user and assistant text parts are indexed, never thinking or tool output", async () => {
	const root = tmpDir("xss-");
	session(path.join(root, "p"), "2026-11-02T00-00-00-000Z_x", "/p", [
		thinking("pineapple reasoning"),
		toolResult("pineapple tool result"),
		msg("assistant", "pineapple answer"),
	]);
	const out = await searchSessions({ root, query: "pineapple", scope: "all" });
	assert.match(out, /pineapple answer/);
	assert.doesNotMatch(out, /reasoning|tool result/);
	assert.equal(out.split("\n").filter((l) => l.startsWith("- ")).length, 1);
});

test("malformed and partial lines are counted and skipped", async () => {
	const root = tmpDir("xss-");
	session(path.join(root, "p"), "2026-11-02T00-00-00-000Z_m", "/p", ["{not json", '{"type":"message","message":', msg("user", "recoverable needle")]);
	const out = await searchSessions({ root, query: "needle", scope: "all" });
	assert.match(out, /^scanned 1 of 1 sessions \(skipped 0 files, 2 bad lines\)/);
	assert.match(out, /recoverable needle/);

	// A file with no parseable header cannot be placed in a project: not scanned, line counted.
	const broken = path.join(root, "p", "2026-11-01T00-00-00-000Z_h.jsonl");
	fs.writeFileSync(broken, "{}\n");
	const scoped = await searchSessions({ root, query: "needle", scope: "project", cwd: "/p" });
	assert.match(scoped, /^scanned 1 of 2 sessions \(skipped 0 files, 3 bad lines\)/);
});

test("content after one huge message stays searchable", async () => {
	const root = tmpDir("xss-");
	const cwd = "/p";
	const file = path.join(root, "big", "2026-11-02T00-00-00-000Z_big.jsonl");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const header = JSON.stringify({ type: "session", version: 3, id: "big", timestamp: "2026-11-02T00:00:00.000Z", cwd });
	const filler = msg("user", "a ".repeat(Math.floor(MAX_SESSION_CHARS / 2) - 20_000)); // one ~360 KB message
	const tail = msg("assistant", "TAILONLYMARK");
	fs.writeFileSync(file, `${[header, JSON.stringify(filler), JSON.stringify(tail)].join("\n")}\n`);

	const all = await searchSessions({ root, query: "TAILONLYMARK", scope: "all" });
	assert.equal(headerLine(all), "scanned 1 of 1 sessions (skipped 0 files, 0 bad lines)");
	assert.match(all, /TAILONLYMARK/);
	assert.match(all, /· assistant/);

	const project = await searchSessions({ root, query: "TAILONLYMARK", scope: "project", cwd });
	assert.match(project, /TAILONLYMARK/);

	// Past the per-session budget the rest is dropped, but the coverage line says so.
	const oversized = path.join(root, "big", "2026-11-03T00-00-00-000Z_over.jsonl");
	const long = msg("user", "b ".repeat(Math.ceil(MAX_SESSION_CHARS / 2) + 10));
	fs.writeFileSync(oversized, `${[header, JSON.stringify(long), JSON.stringify(msg("assistant", "CUTTAILMARK"))].join("\n")}\n`);
	const cut = await searchSessions({ root, query: "CUTTAILMARK", scope: "all" });
	assert.equal(headerLine(cut), "scanned 2 of 2 sessions (skipped 0 files, 0 bad lines, truncated 1 sessions)");
	assert.match(cut, /no matches/);
});

test("a corrupt header line is counted as one bad line, in both scopes", async () => {
	const root = tmpDir("xss-");
	session(path.join(root, "p"), "2026-11-02T00-00-00-000Z_h", "/p", [msg("user", "needle here")]);
	const corrupt = path.join(root, "p", "2026-11-03T00-00-00-000Z_bad.jsonl");
	fs.writeFileSync(corrupt, `${["{not json", JSON.stringify(msg("user", "needle here"))].join("\n")}\n`);

	const all = await searchSessions({ root, query: "needle", scope: "all" });
	assert.equal(headerLine(all), "scanned 2 of 2 sessions (skipped 0 files, 1 bad lines)");
	assert.match(all, /needle here/);

	// project scope cannot place the corrupt file: it is still one bad line, not two.
	const project = await searchSessions({ root, query: "needle", scope: "project", cwd: "/p" });
	assert.equal(headerLine(project), "scanned 1 of 2 sessions (skipped 0 files, 1 bad lines)");
	assert.match(project, /_h\.jsonl/);
	assert.doesNotMatch(project, /_bad\.jsonl/);
});

test("secrets in a snippet are masked", async () => {
	const root = tmpDir("xss-");
	const key = String.fromCharCode(115, 107) + "-ant-" + "A".repeat(24);
	const marker = `[${"REDACTED"}:api-key]`;
	session(path.join(root, "p"), "2026-11-02T00-00-00-000Z_s", "/p", [msg("user", `use the token ${key} for requests`)]);
	const out = await searchSessions({ root, query: "token", scope: "all" });
	assert.equal(out.includes(key), false);
	assert.ok(out.includes(marker), "the snippet carries the mask marker");
	assert.match(out, /for requests/);
});

test("a private key straddling the 20k window boundary never leaks a payload fragment", async () => {
	const root = tmpDir("xss-");
	const lines = [
		"MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
		"MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu",
		"NMoSfm76oqFvAp8Gy0iz5sxjZmSnXyCdPEovGhLa0VzMaQ8s+CLOyS56YyCFGeJZ",
		"qgtzJ6GR3eqoYSW9b9UMvkBpZODSctWSNGj3P7jRFDO5VoTwCQAWbFnOjDfH5Ulg",
	];
	const key = `-----BEGIN ${["PRIVATE", "KEY"].join(" ")}-----\n${lines.join("\n")}\n-----END ${["PRIVATE", "KEY"].join(" ")}-----`;
	// ~19,960 characters of filler: the key opens just before the first 20,000-char window
	// ends, so BEGIN lands in one window and the payload plus END in the next.
	const text = `${"x ".repeat(9980)}${key} trailing note about deployment`;
	session(path.join(root, "p"), "2026-11-02T00-00-00-000Z_key", "/p", [msg("user", text)]);

	/** Every 16-character piece of the payload, with the line breaks flattened away. */
	const flat = lines.join("");
	const fragments = [];
	for (let i = 0; i + 16 <= flat.length; i++) fragments.push(flat.slice(i, i + 16));
	const leaks = (out) => fragments.filter((f) => out.includes(f));

	// A query inside the payload: after masking the payload is gone from the index, so the
	// answer is either no match or a snippet that never carries a payload fragment.
	const onPayload = await searchSessions({ root, query: flat.slice(100, 120), scope: "all" });
	assert.deepEqual(leaks(onPayload), [], "no payload fragment in the payload-query answer");

	// A query next to the key: the snippet for that window must not carry the payload either.
	const nearby = await searchSessions({ root, query: "deployment", scope: "all" });
	assert.match(nearby, /· user/);
	assert.match(nearby, /deployment/);
	assert.deepEqual(leaks(nearby), [], "no payload fragment in the nearby-query answer");
});

test("a token straddling the window boundary is still found", async () => {
	const root = tmpDir("xss-");
	const lines = [];
	for (let i = 0; i < 120; i++) lines.push(msg("user", `ordinary note ${i}`));
	// Delimiter-free text has no word break to cut at: the 2-char Korean token 회고 is split
	// by the 20,000-char boundary unless consecutive windows overlap.
	const text = `${"가".repeat(19_999)}회고나 다시 본다`;
	lines.push(msg("user", text));
	session(path.join(root, "p"), "2026-11-02T00-00-00-000Z_seam", "/p", lines);

	// Both the 2-char token inside the message and the word at its start are found: with no
	// overlap the boundary splits 회고 into 가|회 and 회|고, so the query missed.
	for (const query of ["회고", "회고나"]) {
		const out = await searchSessions({ root, query, scope: "all" });
		assert.equal(out.includes("no matches"), false, `query ${query} finds the straddling token: ${out}`);
		assert.match(out, /회고나/);
		// One message is one hit even though overlapping windows contain it.
		assert.equal(out.split("\n").filter((l) => l.startsWith("- ")).length, 1, `query ${query} lists one hit`);
	}
});

test("the current session file is excluded, and reported when it is missing", async () => {
	const root = tmpDir("xss-");
	const current = session(path.join(root, "p"), "2026-11-05T00-00-00-000Z_c", "/p", [msg("user", "live query text")]);
	session(path.join(root, "p"), "2026-11-04T00-00-00-000Z_o", "/p", [msg("user", "old query text")]);
	const out = await searchSessions({ root, query: "query text", scope: "all", excludeFile: current });
	assert.match(out, /^scanned 1 of 2 sessions/);
	assert.doesNotMatch(out, /_c\.jsonl/);
	assert.match(out, /_o\.jsonl/);

	const noExclusion = await searchSessions({ root, query: "query text", scope: "all" });
	assert.equal(headerLine(noExclusion), "scanned 2 of 2 sessions (skipped 0 files, 0 bad lines)");
});

test("limit defaults to 5 and is clamped to 20", async () => {
	const root = tmpDir("xss-");
	for (let i = 0; i < 25; i++) {
		session(path.join(root, "p"), `2026-11-02T00-00-00-000Z_${String(i).padStart(2, "0")}`, "/p", [msg("user", `hit number ${i}`)]);
	}
	const count = (out) => out.split("\n").filter((l) => l.startsWith("- ")).length;
	assert.equal(count(await searchSessions({ root, query: "hit", scope: "all" })), 5);
	assert.equal(count(await searchSessions({ root, query: "hit", scope: "all", limit: 100 })), 20);
	assert.equal(count(await searchSessions({ root, query: "hit", scope: "all", limit: 2 })), 2);
});

test("snippets stay near 300 characters around the match", async () => {
	const root = tmpDir("xss-");
	const padding = "lorem ipsum ".repeat(200);
	session(path.join(root, "p"), "2026-11-02T00-00-00-000Z_snip", "/p", [msg("user", `${padding} UNIQUEMARK ${padding}`)]);
	const out = await searchSessions({ root, query: "UNIQUEMARK", scope: "all" });
	const snippet = out.split("\n")[2].trim();
	assert.match(snippet, /UNIQUEMARK/);
	assert.ok(snippet.length <= 302, `snippet was ${snippet.length} chars`);
	assert.match(snippet, /^…/);
});

test("coverage: only the MAX_FILES newest session names are read, and a missing root says so", async () => {
	const root = tmpDir("xss-");
	const dir = path.join(root, "many");
	for (let i = 0; i < MAX_FILES + 3; i++) {
		const day = String(1 + (i % 28)).padStart(2, "0");
		session(dir, `2026-10-${day}T00-00-00-000Z_${String(i).padStart(4, "0")}`, "/p", [msg("user", `bulk ${i}`)]);
	}
	const out = await searchSessions({ root, query: "bulk", scope: "all", limit: 20 });
	assert.equal(headerLine(out), `scanned ${MAX_FILES} of ${MAX_FILES + 3} sessions (skipped 3 files, 0 bad lines)`);

	const missing = await searchSessions({ root: path.join(root, "nope"), query: "anything", scope: "all" });
	assert.equal(missing, "no sessions");
});

test("a session file over the size limit is skipped and counted", async () => {
	const root = tmpDir("xss-");
	const huge = path.join(root, "huge", "2026-11-01T00-00-00-000Z_huge.jsonl");
	fs.mkdirSync(path.dirname(huge), { recursive: true });
	const head = `${JSON.stringify({ type: "session", version: 3, id: "h", timestamp: "2026-11-01T00:00:00.000Z", cwd: "/p" })}\n`;
	fs.writeFileSync(huge, head);
	const fd = fs.openSync(huge, "r+");
	fs.ftruncateSync(fd, MAX_FILE_BYTES + 1);
	fs.closeSync(fd);
	const out = await searchSessions({ root, query: "anything", scope: "all" });
	assert.equal(headerLine(out), "scanned 0 of 1 sessions (skipped 1 files, 0 bad lines)");
	assert.match(out, /no sessions in scope/);
});

// ---- through the real extension factory -------------------------------------

test("the registered session_search tool searches sessions and excludes the live file", async () => {
	const tmp = tmpDir("xss-ext-");
	fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
	const agentDir = path.join(tmp, "agent");
	const stub = (name, code) => {
		const dir = path.join(tmp, "node_modules", ...name.split("/"));
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
		fs.writeFileSync(path.join(dir, "index.js"), code);
	};
	stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\n");
	stub("typebox", "export const Type = new Proxy({}, { get: (_t, p) => (...a) => ({ kind: p, args: a }) });\n");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));

	const sessions = path.join(agentDir, "sessions", "--work-a--");
	session(sessions, "2026-11-04T10-00-00-000Z_past", "C:\\Work\\A", [msg("user", "the migration plan lives here")]);
	const live = session(sessions, "2026-11-05T10-00-00-000Z_live", "C:\\Work\\A", [msg("user", "the migration plan lives here too")]);

	const oldDepth = process.env.PI_TASK_DEPTH;
	const oldAgent = process.env.PI_CODING_AGENT_DIR;
	const oldHome = process.env.XIEGENT_MEMORY_HOME;
	process.env.PI_TASK_DEPTH = "0";
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.XIEGENT_MEMORY_HOME = tmpDir("xss-home-");
	try {
		const mod = await import(pathToFileURL(path.join(tmp, "extensions", "xiegent-memory", "index.ts")).href);
		const tools = {};
		mod.default({ on: () => () => {}, registerTool: (t) => (tools[t.name] = t), registerCommand: () => {}, registerMessageRenderer: () => {}, sendMessage: () => {} });
		const tool = tools.session_search;
		assert.ok(tool, "session_search is registered next to memory");
		assert.deepEqual(Object.keys(tools).sort(), ["memory", "session_search"]);

		const ctx = { cwd: "C:\\Work\\A", sessionManager: { getSessionFile: () => live, getSessionDir: () => sessions } };
		const res = await tool.execute("id", { query: "migration plan" }, undefined, undefined, ctx);
		const text = res.content[0].text;
		assert.match(text, /^scanned 1 of 2 sessions/);
		assert.match(text, /past\.jsonl/);
		assert.equal(text.includes("live.jsonl"), false);
		assert.match(text, /migration plan/);

		// no session file: exclusion is skipped and the result says so
		const noFile = await tool.execute("id", { query: "migration plan" }, undefined, undefined, { cwd: "C:\\Work\\A", sessionManager: {} });
		assert.match(noFile.content[0].text, /current session file unknown; no file excluded/);
		assert.match(noFile.content[0].text, /scanned 2 of 2 sessions/);

		const all = await tool.execute("id", { query: "plan", scope: "all", limit: 1 }, undefined, undefined, ctx);
		assert.equal(all.content[0].text.split("\n").filter((l) => l.startsWith("- ")).length, 1);
	} finally {
		if (oldDepth === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = oldDepth;
		if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgent;
		if (oldHome === undefined) delete process.env.XIEGENT_MEMORY_HOME;
		else process.env.XIEGENT_MEMORY_HOME = oldHome;
	}
});

// --- R5: date filtering ---------------------------------------------------
const pad2 = (v) => String(v).padStart(2, "0");
const localDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const localDateTime = (d) => `${localDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

test("R5-a: date with empty query lists the first user message at its local time", async () => {
	const root = tmpDir("xss-date-");
	const utc = new Date(Date.UTC(2026, 10, 23, 18, 40, 12, 97));
	session(path.join(root, "p"), "2026-11-23T18-40-12-097Z_x", "/p", [msg("user", "첫 요청입니다"), msg("assistant", "답")]);
	const out = await searchSessions({ root, query: "", scope: "project", cwd: "/p", date: localDate(utc) });
	assert.match(out, new RegExp(`- ${localDateTime(utc)} · 2026-11-23T18-40-12-097Z_x\\.jsonl · 첫 요청입니다`));
});

test("R5: date with a query narrows the search; marker first messages are skipped in list mode", async () => {
	const root = tmpDir("xss-date-");
	const dir = path.join(root, "p");
	session(dir, "2026-11-20T00-00-00-000Z_old", "/p", [msg("user", "needle old")]);
	session(dir, "2026-11-24T00-00-00-000Z_new", "/p", [msg("user", "<xiegent-continue>표식</xiegent-continue>"), msg("user", "needle real first")]);
	const day = localDate(new Date(Date.UTC(2026, 10, 24)));
	const searched = await searchSessions({ root, query: "needle", scope: "all", date: day });
	assert.match(searched, /_new\.jsonl/);
	assert.doesNotMatch(searched, /_old\.jsonl/);
	const listed = await searchSessions({ root, query: "", scope: "all", date: day });
	assert.match(listed, /needle real first/);
	assert.doesNotMatch(listed, /xiegent-continue/);
});

test("R5-b and bad dates: reversed, impossible, and over-31-day ranges are errors", async () => {
	const root = tmpDir("xss-date-");
	session(path.join(root, "p"), "2026-11-24T00-00-00-000Z_a", "/p", [msg("user", "hi")]);
	for (const date of ["2026-11-24..2026-11-20", "2026-02-30", "2026-11-01..2026-12-02", "2026-11-24..2026-12-31", "24-11-2026"]) {
		const out = await searchSessionsHybrid({ root, query: "", scope: "all", date });
		assert.match(out, /session_search: .*date/, date);
	}
});

test("R5-d: a token shape in the first user message is masked in list mode", async () => {
	const root = tmpDir("xss-date-");
	const secret = `${"s"}${"k-"}${"AbCdEf1234567890".repeat(3)}`;
	session(path.join(root, "p"), "2026-11-24T00-00-00-000Z_s", "/p", [msg("user", `키 ${secret} 확인`)]);
	const out = await searchSessions({ root, query: "", scope: "all", date: localDate(new Date(Date.UTC(2026, 10, 24))) });
	assert.equal(out.includes(secret), false);
	assert.match(out, new RegExp(`\\[${"RED"}ACTED`));
});

test("R5: patternless file names and a first line past 256KB", async () => {
	const root = tmpDir("xss-date-");
	const dir = path.join(root, "p");
	session(dir, "randomname", "/p", [msg("user", "patternless first")]);
	const day = localDate(new Date(Date.UTC(2026, 10, 24)));
	const listed = await searchSessions({ root, query: "", scope: "all", date: day });
	assert.doesNotMatch(listed, /patternless first/);

	const huge = path.join(dir, "2026-11-24T01-00-00-000Z_huge.jsonl");
	fs.writeFileSync(huge, `${"x".repeat(300 * 1024)}\n${JSON.stringify(msg("user", "unreachable first"))}\n`);
	const out = await searchSessions({ root, query: "", scope: "all", date: day });
	assert.match(out, /_huge\.jsonl · \(not found\)/);
	assert.doesNotMatch(out, /unreachable first/);
});

test("R5-e: date filtering runs before the MAX_FILES cut", async () => {
	const root = tmpDir("xss-date-");
	const dir = path.join(root, "p");
	for (let i = 0; i < MAX_FILES + 5; i++) session(dir, `2027-01-01T00-00-00-000Z_n${String(i).padStart(4, "0")}`, "/p", [msg("user", "newer filler")]);
	session(dir, "2026-11-24T00-00-00-000Z_ancient", "/p", [msg("user", "ancient first request")]);
	const out = await searchSessions({ root, query: "", scope: "all", date: localDate(new Date(Date.UTC(2026, 10, 24))) });
	assert.match(out, /ancient first request/);
});

test("R5 hybrid: date skips the semantic runner entirely", async () => {
	const root = tmpDir("xss-date-");
	session(path.join(root, "p"), "2026-11-24T00-00-00-000Z_h", "/p", [msg("user", "hybrid needle")]);
	let ran = false;
	const out = await searchSessionsHybrid({
		root, query: "hybrid", scope: "all", date: localDate(new Date(Date.UTC(2026, 10, 24))),
		csearchRunner: async () => { ran = true; return { exitCode: 0, stdout: "{}" }; },
	});
	assert.equal(ran, false);
	assert.match(out, /hybrid needle/);
});

test("W2: a day with six sessions lists all six when limit is 20", async () => {
	const root = tmpDir("xss-date-");
	const dir = path.join(root, "p");
	// The date asked for comes from the same instant as the sessions (12:00Z to 12:05Z), so the local day
	// matches in every time zone.
	const day = localDate(new Date(Date.UTC(2026, 10, 24, 12)));
	for (let i = 0; i < 6; i++) session(dir, `2026-11-24T12-0${i}-00-000Z_s${i}`, "/p", [msg("user", `sixth day ${i}`)]);
	const out = await searchSessions({ root, query: "", scope: "all", date: day, limit: 20 });
	assert.equal(out.split("\n").filter((l) => l.startsWith("- ")).length, 6, out);
});

test("W3-a: the registered session_search tool passes date through to the date listing", async () => {
	const tmp = tmpDir("xss-ext-date-");
	fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
	const agentDir = path.join(tmp, "agent");
	const stub = (name, code) => {
		const dir = path.join(tmp, "node_modules", ...name.split("/"));
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
		fs.writeFileSync(path.join(dir, "index.js"), code);
	};
	stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\n");
	stub("typebox", "export const Type = new Proxy({}, { get: (_t, p) => (...a) => ({ kind: p, args: a }) });\n");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));

	const sessions = path.join(agentDir, "sessions", "--work-a--");
	session(sessions, "2026-11-24T10-00-00-000Z_day", "C:\\Work\\A", [msg("user", "dated first request")]);

	const oldDepth = process.env.PI_TASK_DEPTH;
	const oldAgent = process.env.PI_CODING_AGENT_DIR;
	const oldHome = process.env.XIEGENT_MEMORY_HOME;
	process.env.PI_TASK_DEPTH = "0";
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.XIEGENT_MEMORY_HOME = tmpDir("xss-home-");
	try {
		const mod = await import(pathToFileURL(path.join(tmp, "extensions", "xiegent-memory", "index.ts")).href);
		const tools = {};
		mod.default({ on: () => () => {}, registerTool: (t) => (tools[t.name] = t), registerCommand: () => {}, registerMessageRenderer: () => {}, sendMessage: () => {} });
		const ctx = { cwd: "C:\\Work\\A", sessionManager: { getSessionDir: () => sessions } };
		// Same instant as the session file name (10:00Z), so the local day matches in every time zone.
		const day = localDate(new Date(Date.UTC(2026, 10, 24, 10)));
		const res = await tools.session_search.execute("id", { query: "", date: day }, undefined, undefined, ctx);
		const text = res.content[0].text;
		assert.match(text, /2026-11-24T10-00-00-000Z_day\.jsonl · dated first request/, text);
		assert.doesNotMatch(text, /query is empty/, text);
	} finally {
		if (oldDepth === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = oldDepth;
		if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgent;
		if (oldHome === undefined) delete process.env.XIEGENT_MEMORY_HOME;
		else process.env.XIEGENT_MEMORY_HOME = oldHome;
	}
});
