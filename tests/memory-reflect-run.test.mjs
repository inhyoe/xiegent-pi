// Reflection child runner tests (extensions/xiegent-memory/reflect-run.ts).
// parseProposals / buildReflectionPrompt are pure; runReflection spawns a fake
// child by pointing process.argv[1] at a temp .mjs (like tests/reload.test.mjs),
// so piInvocation() runs `node <fake> --mode json ...`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { buildReflectionPrompt, parseProposals, runReflection } from "../extensions/xiegent-memory/reflect-run.ts";
import { tmpDir } from "./tmp.mjs";

const origArgv1 = process.argv[1];

function fakeFile(code) {
	const dir = tmpDir("xmem-reflect-");
	const file = path.join(dir, "fake-pi.mjs");
	fs.writeFileSync(file, code);
	return { dir, file };
}

async function withFake(code, fn) {
	const { dir, file } = fakeFile(code);
	process.argv[1] = file;
	try {
		return await fn();
	} finally {
		process.argv[1] = origArgv1;
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

const msgEnd = (message) => `process.stdout.write(JSON.stringify({ type: "message_end", message: ${message} }) + "\\n");\n`;

// ---------------------------------------------------------------- parseProposals

test("parseProposals accepts a bare JSON array", () => {
	const out = parseProposals('[{"scope":"global","target":"rules:all","action":"add","text":"Reply in Korean","reason":"user said"}]');
	assert.deepEqual(out, [{ scope: "global", target: "rules:all", action: "add", text: "Reply in Korean", reason: "user said" }]);
});

test("parseProposals accepts an array wrapped in a json fence", () => {
	const out = parseProposals('```json\n[{"scope":"project","target":"notes/fix.md","action":"add","text":"Flaky fix\\nbody"}]\n```');
	assert.deepEqual(out, [{ scope: "project", target: "notes/fix.md", action: "add", text: "Flaky fix\nbody" }]);
});

test("parseProposals rejects invalid JSON and non-arrays", () => {
	assert.throws(() => parseProposals("[not json"), /invalid JSON/);
	assert.throws(() => parseProposals('{"scope":"global"}'), /array/);
	assert.throws(() => parseProposals("[] trailing"), /invalid JSON/);
});

test("parseProposals rejects items with a wrong shape", () => {
	const good = { scope: "global", target: "rules:all", action: "add", text: "Reply in Korean" };
	const cases = [
		[{ ...good, scope: "session" }, /scope/],
		[{ ...good, action: "update" }, /action/],
		[{ ...good, target: "rules:oops" }, /target/],
		[{ ...good, target: "notes/x.txt" }, /target/],
		[{ ...good, target: "notes/../evil.md" }, /target/],
		[{ scope: "global", target: "rules:all", action: "add" }, /add needs/],
		[{ scope: "global", target: "rules:all", action: "add", text: "  " }, /add needs/],
		[{ scope: "global", target: "rules:all", action: "replace", text: "x" }, /replace needs/],
		[{ scope: "global", target: "rules:all", action: "replace", old: "x" }, /replace needs/],
		[{ scope: "global", target: "rules:all", action: "remove" }, /remove needs/],
		["just a string", /object/],
	];
	for (const [item, re] of cases) {
		assert.throws(() => parseProposals(JSON.stringify([item])), re, JSON.stringify(item));
	}
});

test("parseProposals accepts replace and remove shapes", () => {
	const out = parseProposals(
		JSON.stringify([
			{ scope: "global", target: "rules:coding", action: "replace", old: "old line", text: "new line" },
			{ scope: "project", target: "rules:review", action: "remove", old: "stale line" },
		]),
	);
	assert.equal(out.length, 2);
});

// ---------------------------------------------------------------- buildReflectionPrompt

const baseInput = {
	conversation: "CONV-UNIQUE-abc123 user prefers Korean replies",
	rules: { global: "GLOBAL-RULE-UNIQUE reply line", project: "PROJECT-RULE-UNIQUE repo layout" },
	notes: ["project/notes/fix.md: NOTE-UNIQUE flaky test fix"],
	nearCap: [],
};

test("buildReflectionPrompt contains the conversation, both rules, and the notes", () => {
	const p = buildReflectionPrompt(baseInput);
	assert.match(p, /CONV-UNIQUE-abc123/);
	assert.match(p, /GLOBAL-RULE-UNIQUE/);
	assert.match(p, /PROJECT-RULE-UNIQUE/);
	assert.match(p, /NOTE-UNIQUE/);
	assert.match(p, /ONLY.*JSON array/s);
	assert.match(p, /\[\] when nothing is worth saving/);
});

test("R4 backprop: buildReflectionPrompt tells the child to widen or note instead of adding a duplicate line", () => {
	const p = buildReflectionPrompt(baseInput);
	assert.match(p, /do not add a rules line for a mistake an existing rules line already covers/);
	assert.match(p, /widen it with replace/);
	assert.match(p, /prefer replace over add/);
	// Existing instructions stay unchanged.
	assert.ok(p.includes("Answer [] when nothing is worth saving."));
	assert.ok(p.includes("Not worth saving:"));
	assert.ok(p.includes("- anything already in the rules"));
	assert.ok(p.includes("- one short imperative line per rules item"));
});

test("R5: buildReflectionPrompt tells the child never to replace or remove a rules line marked as a user instruction", () => {
	const p = buildReflectionPrompt(baseInput);
	assert.ok(
		p.includes("never replace or remove a rules line that contains 사용자 지시 or 사용자 결정: a batch with such a proposal is rejected whole"),
	);
	// Existing instructions stay unchanged.
	assert.ok(p.includes("Answer [] when nothing is worth saving."));
	assert.ok(p.includes("- do not add a rules line for a mistake an existing rules line already covers: if that line's wording did not cover this case, widen it with replace; otherwise propose a note naming the file that should change and the check it is missing"));
	assert.ok(p.includes("- when a line of the same kind of mistake exists, prefer replace over add"));
	assert.ok(p.includes("- one short imperative line per rules item"));
	assert.ok(p.includes('- replace/remove need "old" copied exactly from the current file'));
});

test("buildReflectionPrompt asks to save an approach the user praised, next to failures, as a note", () => {
	const p = buildReflectionPrompt(baseInput);
	const worth = p.slice(p.indexOf("Worth saving:"), p.indexOf("Not worth saving:"));
	assert.ok(worth.includes("- an approach the user praised or approved, with what made it work (save as a note so it can be repeated)"), worth);
	// Existing instructions stay unchanged.
	assert.ok(worth.includes("- a failure and how it was solved (save as a note)"));
	assert.ok(p.includes("Answer [] when nothing is worth saving."));
});

test("buildReflectionPrompt sets saving criteria and replaces contradictory rules unless protected", () => {
	const p = buildReflectionPrompt(baseInput);
	const worth = p.slice(p.indexOf("Worth saving:"), p.indexOf("Not worth saving:"));
	assert.match(worth, /not knowing would lead to repeating the same mistake/);
	assert.match(worth, /would take more than a minute to look up again/);
	assert.match(p, /if a new decision contradicts an existing rules line, replace that line instead of adding another; skip the proposal if the line contains 사용자 지시 or 사용자 결정/);
});

test("buildReflectionPrompt adds the near-cap instruction only when set", () => {
	const plain = buildReflectionPrompt(baseInput);
	assert.doesNotMatch(plain, /Near-cap cleanup/);
	const capped = buildReflectionPrompt({ ...baseInput, nearCap: ["global"] });
	assert.match(capped, /Near-cap cleanup for global/);
	assert.match(capped, /80% of the 16,000-byte cap/);
	assert.doesNotMatch(capped, /8,000-character/);
	assert.match(capped, /merge duplicates/);
	assert.doesNotMatch(capped, /Near-cap cleanup for project/);
	const both = buildReflectionPrompt({ ...baseInput, nearCap: ["global", "project"] });
	assert.match(both, /Near-cap cleanup for global/);
	assert.match(both, /Near-cap cleanup for project/);
});

// ---------------------------------------------------------------- runReflection

test("runReflection resolves with the final assistant text and passes PI_TASK_DEPTH=1", async () => {
	const text = await withFake(msgEnd(`{ role: "assistant", content: [{ type: "text", text: "ok depth=" + process.env.PI_TASK_DEPTH }], stopReason: "stop" }`), () =>
		runReflection("hello", { model: "p/m" }),
	);
	assert.match(text, /ok depth=1/);
});

test("runReflection rejects with the provider errorMessage on stopReason error", async () => {
	await assert.rejects(
		withFake(msgEnd(`{ role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "error", errorMessage: "boom provider says no" }`), () =>
			runReflection("hello", { model: "p/m" }),
		),
		/boom provider says no/,
	);
});

test("runReflection rejects when the child exits non-zero", async () => {
	await assert.rejects(
		withFake(`process.stderr.write("kaboom stderr\\n");\nprocess.exit(1);\n`, () => runReflection("hello", { model: "p/m" })),
		/kaboom stderr|exit code 1/,
	);
});

test("runReflection rejects with timed out after timeoutMs", async () => {
	const t0 = Date.now();
	await assert.rejects(
		withFake(`setTimeout(() => { ${msgEnd(`{ role: "assistant", content: [{ type: "text", text: "late" }], stopReason: "stop" }`)} }, 5000);\n`, () =>
			runReflection("hello", { model: "p/m", timeoutMs: 100 }),
		),
		/timed out/,
	);
	assert.ok(Date.now() - t0 < 4000, "must reject promptly, not wait for the child");
});

test("runReflection rejects with aborted as soon as the signal aborts", async () => {
	const c = new AbortController();
	const p = withFake(`setTimeout(() => { ${msgEnd(`{ role: "assistant", content: [{ type: "text", text: "late" }], stopReason: "stop" }`)} }, 5000);\n`, () =>
		runReflection("hello", { model: "p/m", signal: c.signal }),
	);
	setTimeout(() => c.abort(), 30);
	await assert.rejects(p, /aborted/);
});

// ---------------------------------------------------------------- piped stdin

// Reads stdin to EOF and answers with exactly what it read.
const echoStdin = `
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { data += d; });
process.stdin.on("end", () => {
	process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: data }], stopReason: "stop" } }) + "\\n");
});
`;

test("runReflection sends the prompt over stdin, so NUL and control bytes reach the child sanitized", async () => {
	const text = await withFake(echoStdin, () => runReflection("a\u0000b\u0007c\nd", { model: "p/m" }));
	assert.equal(text, "abc\nd");
});

test("runReflection keeps \\t \\n \\r and non-ASCII text byte-for-byte", async () => {
	const prompt = "탭\there\r\n줄2 😀 ok";
	const text = await withFake(echoStdin, () => runReflection(prompt, { model: "p/m" }));
	assert.equal(text, prompt);
});

test("runReflection passes a 40,000-character prompt intact and never puts it in argv", async () => {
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
	const text = await withFake(report, () => runReflection(prompt, { model: "p/m" }));
	assert.equal(text, "len=40000 argv-ok=true same=true");
});

test("runReflection resolves when the child never reads stdin and exits 0", async () => {
	const text = await withFake(msgEnd(`{ role: "assistant", content: [{ type: "text", text: "did not read" }], stopReason: "stop" }`), () =>
		runReflection("y".repeat(1000), { model: "p/m" }),
	);
	assert.equal(text, "did not read");
});
