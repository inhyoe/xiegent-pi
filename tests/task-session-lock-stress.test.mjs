// Cross-process stress on the task session index lock (extensions/xiegent-task/session-store.ts):
// 6 processes x 10 store.put into one dir. Index writes are read-modify-write under index.json.lock,
// so a dropped lock update loses an entry, and a put that returns false was refused by the lock.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BREAK_NAME, LOCK_NAME } from "../extensions/xiegent-task/session-store.ts";
import { lastJson, runWriters } from "./helpers/lock-stress.mjs";
import { tmpDir } from "./tmp.mjs";

const CHILDREN = 6;
const PUTS_PER_CHILD = 10;
// put() itself waits ~2 s for the lock; these are the retries a child does after a refused put.
const PUT_ATTEMPTS = 3;
const storePath = fileURLToPath(new URL("../extensions/xiegent-task/session-store.ts", import.meta.url));

// The writer: `put` returns false when the lock was busy (and warns), so a false is retried here;
// the child reports which keys landed and how many retries it needed.
const WRITER = `
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const args = process.argv.slice(2);
const index = Number(args.at(-2));
const [mod, dir] = args;
const { createSessionStore } = await import(pathToFileURL(mod).href);
const warnings = [];
const store = createSessionStore({ dir, warn: (m) => warnings.push(m) });
const keys = [];
const failures = [];
let retries = 0;
for (let i = 0; i < ${PUTS_PER_CHILD}; i++) {
	const key = "w" + index + "k" + i + "@1a2b3c4d";
	const sessionId = "task-w" + index + "-" + i;
	fs.writeFileSync(path.join(dir, "2026-01-01T00-00-00_" + sessionId + ".jsonl"), JSON.stringify({}) + "\\n");
	const record = { sessionId, target: "agent:child", description: "child " + key, cwd: dir, parentSessionId: "1a2b3c4d", createdAt: Date.now() };
	let ok = false;
	for (let attempt = 0; attempt < ${PUT_ATTEMPTS} && !ok; attempt++) {
		if (attempt > 0) retries++;
		ok = store.put(key, record);
	}
	if (ok) keys.push(key);
	else failures.push(key);
}
console.log(JSON.stringify({ index, keys, retries, failures, warnings }));
process.exit(failures.length > 0 ? 1 : 0);
`;

const indexFile = (dir) => path.join(dir, "index.json");

test("stress: 6 processes x 10 put index every acknowledged key and leave no lock", { timeout: 120_000 }, async (t) => {
	const dir = tmpDir("xg-lock-stress-");

	const startedAt = Date.now();
	const results = await runWriters({ count: CHILDREN, moduleSource: WRITER, args: [storePath, dir], timeoutMs: 30_000 });
	const took = Date.now() - startedAt;

	assert.deepEqual(
		results.map((r) => r.code),
		results.map(() => 0),
		`a writer failed: ${results.map((r) => `#${r.index} code ${r.code} timedOut ${r.timedOut} ${r.stderr}`).join(" | ")}`,
	);
	const reports = results.map(lastJson);
	const retries = reports.reduce((n, r) => n + r.retries, 0);
	t.diagnostic(`${reports.reduce((n, r) => n + r.keys.length, 0)}/${CHILDREN * PUTS_PER_CHILD} puts acknowledged, ${retries} retr${retries === 1 ? "y" : "ies"}, ${took}ms`);
	assert.deepEqual(reports.map((r) => r.failures), reports.map(() => []), `a put was refused ${PUT_ATTEMPTS} times: ${JSON.stringify(reports)}`);

	const acknowledged = reports.flatMap((r) => r.keys);
	assert.equal(acknowledged.length, CHILDREN * PUTS_PER_CHILD);
	const indexed = Object.keys(JSON.parse(fs.readFileSync(indexFile(dir), "utf8")));
	assert.deepEqual(indexed.slice().sort(), acknowledged.slice().sort(), `index.json holds ${indexed.length} keys, ${acknowledged.length} were acknowledged`);
	assert.equal(fs.existsSync(path.join(dir, LOCK_NAME)), false, "a writer left index.json.lock behind");
	assert.equal(fs.existsSync(path.join(dir, BREAK_NAME)), false, "a writer left the removal mutex behind");
	assert.ok(took < 60_000, `the run took ${took}ms`);
});
