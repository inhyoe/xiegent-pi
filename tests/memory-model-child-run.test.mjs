// Shared model child harness (extensions/xiegent-memory/model-child-run.ts).
// The child is a fake pi: process.argv[1] points at a temp .mjs, so piInvocation()
// runs `node <fake> --mode json ...` (same approach as memory-reflect-run.test.mjs).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runModelChild } from "../extensions/xiegent-memory/model-child-run.ts";
import { tmpDir } from "./tmp.mjs";

const origArgv1 = process.argv[1];

async function withFake(code, fn) {
	const dir = tmpDir("xmem-mchild-");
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
const answer = (text) => msgEnd(`{ role: "assistant", content: [{ type: "text", text: ${JSON.stringify(text)} }], stopReason: "stop" }`);

test("runModelChild resolves with the last assistant text and ignores broken JSON lines", async () => {
	const code = `process.stdout.write("{broken\\n");\n${answer("first")}${answer("final answer")}`;
	const out = await withFake(code, () => runModelChild("x", "hello", { model: "p/m" }));
	assert.equal(out, "final answer");
});

test("runModelChild sends the prompt over stdin and keeps the label out of the command line", async () => {
	const code = `let d = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { d += c; });
process.stdin.on("end", () => {
	${answer("").replace('""', '"stdin=" + d + " argv=" + process.argv.slice(2).join(" ")')}
});
`;
	const out = await withFake(code, () => runModelChild("secretlabel", "the prompt", { model: "p/m", thinking: "low" }));
	assert.match(out, /^stdin=the prompt argv=--mode json -p --no-session --no-tools --no-context-files --model p\/m --thinking low$/);
});

test("runModelChild puts the label into failure messages", async () => {
	await assert.rejects(
		withFake(`process.stderr.write("kaboom\\n");\nprocess.exit(1);\n`, () => runModelChild("wiki", "hello", { model: "p/m" })),
		/kaboom/,
	);
	await assert.rejects(
		withFake(`process.exit(3);\n`, () => runModelChild("wiki", "hello", { model: "p/m" })),
		/^Error: wiki child failed with exit code 3$/,
	);
	await assert.rejects(
		withFake(`process.exit(0);\n`, () => runModelChild("wiki", "hello", { model: "p/m" })),
		/^Error: wiki child produced no text answer$/,
	);
});

test("runModelChild rejects with the provider errorMessage when stopReason is error", async () => {
	const code = msgEnd(`{ role: "assistant", content: [], stopReason: "error", errorMessage: "provider down" }`);
	await assert.rejects(withFake(code, () => runModelChild("x", "hello", { model: "p/m" })), /provider down/);
});

test("runModelChild rejects as aborted without spawning when the signal is already aborted", async () => {
	const ac = new AbortController();
	ac.abort();
	// No fake child is installed, so a spawn would run the test runner instead of failing fast.
	await assert.rejects(runModelChild("tidy", "hello", { model: "p/m", signal: ac.signal }), /^Error: tidy child aborted$/);
});

test("runModelChild rejects as aborted when the signal aborts mid-run", async () => {
	const ac = new AbortController();
	await assert.rejects(
		withFake(`setTimeout(() => {}, 5000);\n`, () => {
			const p = runModelChild("tidy", "hello", { model: "p/m", signal: ac.signal });
			setTimeout(() => ac.abort(), 100);
			return p;
		}),
		/^Error: tidy child aborted$/,
	);
});

test("runModelChild rejects with timed out after timeoutMs", async () => {
	await assert.rejects(
		withFake(`setTimeout(() => {}, 5000);\n`, () => runModelChild("reflection", "hello", { model: "p/m", timeoutMs: 100 })),
		/^Error: reflection child timed out after 100 ms$/,
	);
});
