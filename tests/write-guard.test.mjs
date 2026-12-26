// Write guard through its factory (extensions/xiegent-guard/write-guard/index.ts, design
// docs/specs/2026-11-13-write-guard-noninteractive-git-design.md Requirements 1, 3, 4 + §13):
// an unread existing file blocks a `write`, a successful top-level read/edit/write result
// or the complete current text in an earlier result tied to its basename licenses it, same-response sibling
// results do not, and malformed input never throws.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import xiegentWriteGuard, { WRITE_GUARD_REASON } from "../extensions/xiegent-guard/write-guard/index.ts";
import { WRITE_GUARD_KEY, isKnown, isSessionOverflowed } from "../extensions/xiegent-guard/write-guard/registry.ts";
import guardGroup from "../extensions/xiegent-guard/index.ts";
import xiegentCheckpoint from "../extensions/xiegent-checkpoint/index.ts";
import { applyRestore, planRestore } from "../extensions/xiegent-checkpoint/checkpoint.ts";
import { registerChildGuards } from "../extensions/xiegent-task/child-guards.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-wg-home-");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let seq = 0;
const uid = (prefix) => `${prefix}${++seq}`;
const newSession = () => uid("session-");

function fakePi() {
	const handlers = new Map();
	const api = {
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerTool: () => {},
		registerCommand: () => {},
		registerProvider: () => {},
		registerMessageRenderer: () => {},
		registerFlag: () => {},
		registerShortcut: () => {},
		sendMessage: async () => {},
		sendUserMessage: () => {},
	};
	return { api, handlers };
}

/** Drives one fake pi the way pi does: tool_call stops at the first block, other events run every handler. */
function harnessFor(pi) {
	const run = async (name, event, ctx) => {
		for (const h of pi.handlers.get(name) ?? []) await h(event, ctx);
	};
	return {
		pi,
		call: async (event, ctx) => {
			for (const h of pi.handlers.get("tool_call") ?? []) {
				const r = await h(event, ctx);
				if (r?.block) return r;
			}
			return undefined;
		},
		result: (event, ctx) => run("tool_result", event, ctx),
		messageEnd: (ids, ctx) =>
			run(
				"message_end",
				{ type: "message_end", message: { role: "assistant", content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: {} })) } },
				ctx,
			),
		turnEnd: (ctx) => run("turn_end", { type: "turn_end" }, ctx),
	};
}

function wire(opts = { env: {} }) {
	const pi = fakePi();
	xiegentWriteGuard(pi.api, opts);
	return harnessFor(pi);
}

const ctxFor = (cwd, session) => ({ cwd, sessionManager: { getSessionId: () => session } });
const writeCall = (p, extra = {}, id = uid("w")) => ({ toolName: "write", toolCallId: id, input: { path: p, content: "x", ...extra } });
const readResult = (p, id = uid("r"), extra = {}) => ({ toolName: "read", toolCallId: id, input: { path: p }, isError: false, ...extra });
const keyOf = (p) => fs.realpathSync.native(p);

function makeFile(root, name, content = "data\n") {
	const file = path.join(root, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	return file;
}

/** Clears the PI_TASK and XIEGENT vars from process.env (group subs read it directly), applies overrides, returns a restore fn. */
function scrubEnv(overrides = {}) {
	const saved = { ...process.env };
	for (const key of Object.keys(process.env)) {
		if (/^(PI_TASK_|XIEGENT_)/.test(key)) delete process.env[key];
	}
	Object.assign(process.env, overrides);
	return () => {
		for (const key of Object.keys(process.env)) delete process.env[key];
		Object.assign(process.env, saved);
	};
}

async function loadGroup() {
	const pi = fakePi();
	await guardGroup(pi.api);
	return harnessFor(pi);
}

test("Scenario 1-1: after a read the write passes; without the read it blocks", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	const blocked = await g.call(writeCall(file), ctx);
	assert.equal(blocked?.block, true, "unread write blocks");
	await g.result(readResult(file), ctx);
	assert.equal(await g.call(writeCall(file), ctx), undefined, "read-then-write passes");
});

const bashCall = (command, id = "bash") => ({
	type: "message",
	message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] },
});
const bashOutput = (text) => ({
	type: "message",
	message: { role: "toolResult", toolCallId: "bash", toolName: "bash", content: [{ type: "text", text }] },
});
const assistantCalls = (...ids) => ({ type: "message", message: { role: "assistant", content: ids.map((id) => ({ type: "toolCall", id })) } });

test("identical output requires the basename in the producing call or that same result", async () => {
	const ctx = ctxFor(tmpDir("xg-wg-"), newSession());
	const g = wire();
	const text = "export default true;";
	const call = writeCall(makeFile(ctx.cwd, "a.mjs", text));
	const current = assistantCalls(call.toolCallId);
	const result = bashOutput(text);
	for (const [name, entries] of Object.entries({
		unrelated: [bashCall("cat other.mjs"), result],
		missing: [result],
		wrongId: [bashCall("cat a.mjs", "other"), result],
		otherResult: [bashOutput("=== a.mjs"), bashCall("cat *.mjs"), result],
		laterCall: [result, bashCall("cat a.mjs")],
	})) {
		ctx.sessionManager.getBranch = () => [...entries, current];
		assert.deepEqual(await g.call(call, ctx), { block: true, reason: WRITE_GUARD_REASON }, name);
	}
	ctx.sessionManager.getBranch = () => [bashCall("cat a.mjs"), result, current];
	assert.equal(await g.call(call, ctx), undefined);
	ctx.sessionManager.getBranch = () => [bashCall('for f in *.mjs; do echo "=== $f"; cat "$f"; done'), bashOutput(`=== a.mjs\n${text}`), current];
	assert.equal(await g.call(call, ctx), undefined);
});

test("a file the model wrote itself in an earlier command is known while its text is unchanged", async () => {
	const ctx = ctxFor(tmpDir("xg-wg-"), newSession());
	const g = wire();
	const text = "fix(mcp): first line\n\n- second line of the message\n";
	const file = makeFile(ctx.cwd, "commit4.txt", text);
	const call = writeCall(file);
	const current = assistantCalls(call.toolCallId);
	const heredoc = `cat > commit4.txt <<'EOF'\n${text}EOF\ngit status --short`;
	const refused = { block: true, reason: WRITE_GUARD_REASON };
	for (const [name, branch] of Object.entries({
		otherFile: [bashCall(heredoc.replace("commit4.txt", "commit5.txt")), current],
		partOfIt: [bashCall("cat > commit4.txt <<'EOF'\nfix(mcp): first line\nEOF"), current],
		compacted: [bashCall(heredoc), { type: "compaction" }, current],
		sameResponse: [{ ...current, message: { ...current.message, content: [...bashCall(heredoc).message.content, ...current.message.content] } }],
		typedByUser: [{ type: "message", message: { role: "user", content: [{ type: "text", text: heredoc }] } }, current],
	})) {
		ctx.sessionManager.getBranch = () => branch;
		assert.deepEqual(await g.call(call, ctx), refused, name);
	}
	ctx.sessionManager.getBranch = () => [bashCall(heredoc), bashOutput(""), current];
	assert.equal(await g.call(call, ctx), undefined);
	fs.appendFileSync(file, "a line from another program\n");
	assert.deepEqual(await g.call(call, ctx), refused, "changed since");
});

test("the basename must be a literal whole path component, with platform case rules", async () => {
	const ctx = ctxFor(tmpDir("xg-wg-"), newSession());
	const g = wire();
	const text = "export default true;";
	const call = writeCall(makeFile(ctx.cwd, "a.ts", text));
	const current = assistantCalls(call.toolCallId);
	for (const other of ["data.ts", "a.ts.bak", "x-a.ts", "a.ts_", "1a.ts", "한a.ts", "aXts"]) {
		ctx.sessionManager.getBranch = () => [bashCall(`cat ${other}`), bashOutput(text), current];
		assert.deepEqual(await g.call(call, ctx), { block: true, reason: WRITE_GUARD_REASON }, other);
	}
	ctx.sessionManager.getBranch = () => [bashCall("cat './a.ts'"), bashOutput(text), current];
	assert.equal(await g.call(call, ctx), undefined);
	ctx.sessionManager.getBranch = () => [bashCall("cat *.ts"), bashOutput(`=== A.TS\n${text}`), current];
	const insensitive = process.platform === "win32" || process.platform === "darwin";
	assert.deepEqual(await g.call(call, ctx), insensitive ? undefined : { block: true, reason: WRITE_GUARD_REASON });
});

test("one earlier cat result licenses both files, including CRLF and a nested codemode write", async () => {
	const ctx = ctxFor(tmpDir("xg-wg-"), newSession());
	const g = wire();
	const a = makeFile(ctx.cwd, "a", "first file line\r\nsecond line\r\n\r\n");
	const b = makeFile(ctx.cwd, "b", "another file here!");
	const result = bashOutput("first file line\nsecond line\n\nanother file here!");
	ctx.sessionManager.getBranch = () => [{ type: "compaction" }, bashCall("cat a b"), result, assistantCalls("w", "code")];
	await g.messageEnd(["w", "code"], ctx);
	assert.equal(await g.call(writeCall(a, {}, "w"), ctx), undefined);
	assert.equal(await g.call({ ...writeCall(b, {}, "code/1"), parentToolCallId: "code" }, ctx), undefined);
	fs.writeFileSync(a, "first file line\nCHANGED line\n");
	assert.deepEqual(await g.call(writeCall(a, {}, "w"), ctx), { block: true, reason: WRITE_GUARD_REASON });
});

test("only complete lines in one tool result before this response and after compaction count", async () => {
	const ctx = ctxFor(tmpDir("xg-wg-"), newSession());
	const g = wire();
	const text = "first line of file\nlast line of file";
	const call = writeCall(makeFile(ctx.cwd, "file", text), {}, "w");
	const current = assistantCalls("bash", "w");
	const result = bashOutput(text);
	await g.messageEnd(["bash", "w"], ctx);
	for (const [name, branch] of Object.entries({
		head: [bashOutput("first line of file\n"), current],
		range: [bashOutput("last line of file"), current],
		split: [bashOutput("first line of file\n"), bashOutput("last line of file"), current],
		numbered: [bashOutput("1 first line of file\n2 last line of file"), current],
		prefix: [bashOutput(`> ${text}`), current],
		suffix: [bashOutput(`${text} extra`), current],
		sibling: [current, result],
		compacted: [result, { type: "compaction" }, current],
		unrelated: [result, assistantCalls("other")],
		user: [{ type: "message", message: { ...result.message, role: "user" } }, current],
		malformed: { 0: result, 1: current, length: 2 },
	})) {
		ctx.sessionManager.getBranch = () => branch;
		assert.deepEqual(await g.call(call, ctx), { block: true, reason: WRITE_GUARD_REASON }, name);
	}
	ctx.sessionManager.getBranch = () => {
		throw new Error("branch unavailable");
	};
	assert.deepEqual(await g.call(call, ctx), { block: true, reason: WRITE_GUARD_REASON });
	ctx.sessionManager.getBranch = () => [bashOutput("before\r\nfirst line of file\r\nlast line of file\r\nafter"), current];
	assert.equal(await g.call(call, ctx), undefined);
});

test("result matching requires valid UTF-8, 16 non-space characters and at most 256 KiB", async () => {
	const ctx = ctxFor(tmpDir("xg-wg-"), newSession());
	const g = wire();
	const exact = "1234567890abcdef";
	const limit = "é".repeat(128 * 1024);
	for (const [bytes, allowed] of [
		["1234567890 abcde\t\n", false],
		[Buffer.concat([Buffer.from(exact), Buffer.of(255)]), false],
		[`${limit}x`, false],
		[exact, true],
		[limit, true],
	]) {
		const call = writeCall(makeFile(ctx.cwd, "file", bytes));
		ctx.sessionManager.getBranch = () => [bashCall("cat file"), bashOutput(bytes.toString()), assistantCalls(call.toolCallId)];
		assert.deepEqual(await g.call(call, ctx), allowed ? undefined : { block: true, reason: WRITE_GUARD_REASON });
	}
});

test("a new or known file does not need the branch", async () => {
	const ctx = ctxFor(tmpDir("xg-wg-"), newSession());
	const g = wire();
	const file = makeFile(ctx.cwd, "known", "already seen contents");
	let consulted = false;
	ctx.sessionManager.getBranch = () => {
		consulted = true;
		return [];
	};
	await g.result(readResult(file), ctx);
	assert.equal(await g.call(writeCall(file), ctx), undefined);
	assert.equal(await g.call(writeCall("new"), ctx), undefined);
	assert.equal(consulted, false);
});

test("Scenario 1-2: the reason is the fixed 195-byte literal", async () => {
	const literal =
		"The file you are writing already exists and has not been read in this session, so write would replace content you have not seen. Read it with the read tool first, or change it with the edit tool.";
	assert.equal(WRITE_GUARD_REASON, literal);
	assert.equal(Buffer.byteLength(WRITE_GUARD_REASON), 195);
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const res = await g.call(writeCall(file), ctxFor(root, newSession()));
	assert.equal(res?.block, true);
	assert.equal(res.reason, literal, "the returned reason is the literal, not a derived string");
	assert.equal(Buffer.byteLength(res.reason), 195);
});

test("Scenario 1-3: a new file (including a missing subdirectory) passes", async () => {
	const root = tmpDir("xg-wg-");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	assert.equal(await g.call(writeCall(path.join(root, "new.txt")), ctx), undefined);
	assert.equal(await g.call(writeCall(path.join(root, "missing", "dir", "new.txt")), ctx), undefined);
});

test("Scenario 1-4: unknown input fields are not a bypass", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	for (const extra of [{ overwrite: true }, { force: "yes" }]) {
		const res = await g.call(writeCall(file, extra), ctx);
		assert.equal(res?.block, true, JSON.stringify(extra));
		assert.equal(res.reason, WRITE_GUARD_REASON);
	}
});

test("Scenario 1-5: a sibling read result seen only after the call does not license the earlier write", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	// Parallel order: the write tool_call runs before the read tool_result exists.
	assert.equal((await g.call(writeCall(file), ctx))?.block, true, "first write blocks");
	await g.result(readResult(file), ctx);
	assert.equal(await g.call(writeCall(file), ctx), undefined, "after the read result the retry passes");
});

test("Scenario 1-5 (§13.3-1a): sequential siblings [read F, write F] block, the next response passes", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	const tc1 = uid("a-read-");
	const tc2 = uid("a-write-");
	await g.messageEnd([tc1, tc2], ctx);
	// Sequential execution: the read result lands before the sibling write tool_call.
	await g.result(readResult(file, tc1), ctx);
	assert.equal((await g.call(writeCall(file, {}, tc2), ctx))?.block, true, "the same-response read does not license the write");
	const tc3 = uid("a-next-");
	await g.messageEnd([tc3], ctx);
	assert.equal(await g.call(writeCall(file, {}, tc3), ctx), undefined, "from the next response the read counts");
});

test("Scenario 1-5 (§13.3-1b): 1,025 sequential calls in one response still block the last write", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const other = makeFile(root, "other.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	const ids = Array.from({ length: 1025 }, (_, i) => `batch1025-${i + 1}`);
	await g.messageEnd(ids, ctx);
	await g.result(readResult(file, ids[0]), ctx);
	for (let i = 1; i < 1024; i++) await g.result(readResult(other, ids[i]), ctx);
	const res = await g.call(writeCall(file, {}, ids[1024]), ctx);
	assert.equal(res?.block, true, "the first read's batch stamp survives 1,023 later siblings");
});

test("Scenario 1-5 (§13.3-1c): a 4,097-call response overflows, then a 1-call read recovers", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const session = newSession();
	const ctx = ctxFor(root, session);
	const ids = Array.from({ length: 4097 }, (_, i) => `over-${i + 1}`);
	await g.messageEnd(ids, ctx);
	assert.equal(isSessionOverflowed(session), true);
	await g.result(readResult(file, ids[0]), ctx);
	assert.equal(isKnown(session, keyOf(file)), false, "an overflowed session records nothing");
	assert.equal((await g.call(writeCall(file, {}, ids[4096]), ctx))?.block, true, "the write blocks while overflowed");

	const readId = uid("recover-read-");
	await g.messageEnd([readId], ctx);
	assert.equal(isSessionOverflowed(session), false, "a 1-call response clears the overflow");
	await g.result(readResult(file, readId), ctx);
	const writeId = uid("recover-write-");
	await g.messageEnd([writeId], ctx);
	assert.equal(await g.call(writeCall(file, {}, writeId), ctx), undefined, "normal recovery after the overflow");

	// turn_end does NOT clear an overflow; only a later assistant message_end with <=4096 calls does.
	await g.messageEnd(ids, ctx);
	assert.equal(isSessionOverflowed(session), true);
	await g.turnEnd(ctx);
	assert.equal(isSessionOverflowed(session), true, "turn_end must not clear the overflow");
	await g.messageEnd([uid("clear-")], ctx);
	assert.equal(isSessionOverflowed(session), false, "a later 1-call assistant message clears it");
});

test("Scenario 1-5 (§13.3-1c, reviewer): overflow keeps earlier-known files writable but records nothing new", async () => {
	const root = tmpDir("xg-wg-");
	const knownFile = makeFile(root, "known.txt");
	const unreadFile = makeFile(root, "unread.txt");
	const g = wire();
	const session = newSession();
	const ctx = ctxFor(root, session);

	// Turn 1: KnownFile becomes known.
	await g.result(readResult(knownFile), ctx);
	assert.equal(isKnown(session, keyOf(knownFile)), true);

	// (i) A 4,097-call overflow response holding read UnreadFile + write KnownFile + write UnreadFile.
	const readId = uid("ovf-read-");
	const writeKnownId = uid("ovf-write-known-");
	const writeUnreadId = uid("ovf-write-unread-");
	const ids = [readId, writeKnownId, writeUnreadId, ...Array.from({ length: 4094 }, (_, i) => `ovf-filler-${i + 1}`)];
	assert.equal(ids.length, 4097);
	await g.messageEnd(ids, ctx);
	assert.equal(isSessionOverflowed(session), true);
	await g.result(readResult(unreadFile, readId), ctx);
	assert.equal(isKnown(session, keyOf(unreadFile)), false, "tool_result records nothing while overflowed");
	assert.equal(await g.call(writeCall(knownFile, {}, writeKnownId), ctx), undefined, "a file known from an earlier turn stays writable during overflow");
	const blocked = await g.call(writeCall(unreadFile, {}, writeUnreadId), ctx);
	assert.equal(blocked?.block, true, "an outside-the-known-set write still blocks, even after its sibling read result");
	assert.equal(blocked.reason, WRITE_GUARD_REASON);

	// (ii) A subsequent 1-call [read UnreadFile] response clears the overflow and fills it.
	const recoverReadId = uid("ovf-recover-read-");
	await g.messageEnd([recoverReadId], ctx);
	assert.equal(isSessionOverflowed(session), false, "the 1-call response clears the overflow");
	await g.result(readResult(unreadFile, recoverReadId), ctx);
	assert.equal(isKnown(session, keyOf(unreadFile)), true, "the recovery read fills UnreadFile");
	const recoverWriteId = uid("ovf-recover-write-");
	await g.messageEnd([recoverWriteId], ctx);
	assert.equal(await g.call(writeCall(unreadFile, {}, recoverWriteId), ctx), undefined, "next turn's write passes");
});

test("Scenario 1-5 (§13.3-1d): a file known before the batch stays writable inside it", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "g.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	await g.result(readResult(file), ctx); // known from an earlier turn
	const r = uid("d-read-");
	const w = uid("d-write-");
	await g.messageEnd([r, w], ctx);
	await g.result(readResult(file, r), ctx);
	assert.equal(await g.call(writeCall(file, {}, w), ctx), undefined, "pre-known G passes its [read G, write G] batch");
});

test("Scenario 1-6: a directory passes; a nested write of an unread file blocks", async () => {
	const root = tmpDir("xg-wg-");
	const dir = path.join(root, "dir");
	fs.mkdirSync(dir);
	const file = makeFile(root, "f.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	assert.equal(await g.call(writeCall(dir), ctx), undefined, "a non-file target is the tool's problem");
	const nested = { ...writeCall(file), parentToolCallId: "parent-1" };
	assert.equal((await g.call(nested, ctx))?.block, true, "nested writes are checked the same way");
});

test("Scenario 1-7: malformed tool_call input passes without throwing", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	const events = [
		{ toolName: "write", toolCallId: uid("m"), input: undefined },
		{ toolName: "write", toolCallId: uid("m"), input: null },
		{ toolName: "write", toolCallId: uid("m"), input: [] },
		{ toolName: "write", toolCallId: uid("m"), input: "x" },
		{ toolName: "write", toolCallId: uid("m"), input: 7 },
		{ toolName: "write", toolCallId: uid("m"), input: {} },
		{ toolName: "write", toolCallId: uid("m"), input: { path: null } },
		{ toolName: "write", toolCallId: uid("m"), input: { path: 1 } },
		{ toolName: "write", toolCallId: uid("m"), input: { path: {} } },
		{ toolName: "write", toolCallId: uid("m"), input: { path: [] } },
		{ toolName: "write", toolCallId: uid("m"), input: { path: "" } },
		{ toolCallId: uid("m"), input: { path: file } },
		{ toolName: "write", toolCallId: uid("m"), input: { path: `${file}\0x`, content: "x" } },
		{ toolName: "write", toolCallId: uid("m"), input: { path: "a".repeat(32768), content: "x" } },
		{ toolName: "write", toolCallId: uid("m"), input: { path: "file://%", content: "x" } },
		{ toolName: "write", toolCallId: uid("m"), input: { path: "file:///foo%ZZ", content: "x" } },
		{ toolName: "write", toolCallId: uid("m"), input: { path: "@", content: "x" } },
	];
	for (const event of events) {
		assert.equal(await g.call(event, ctx), undefined, JSON.stringify(event.input)?.slice(0, 60));
	}
});

test("Scenario 1-8: edit is not this guard's business", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const res = await g.call({ toolName: "edit", toolCallId: uid("e"), input: { path: file, edits: [{ oldText: "a", newText: "b" }] } }, ctxFor(root, newSession()));
	assert.equal(res, undefined);
});

test("Scenario 1-9: a 0-byte existing file blocks until read", async () => {
	const root = tmpDir("xg-wg-");
	const empty = makeFile(root, "empty.txt", "");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	const res = await g.call(writeCall(empty), ctx);
	assert.equal(res?.block, true);
	assert.equal(res.reason, WRITE_GUARD_REASON);
	await g.result(readResult(empty), ctx);
	assert.equal(await g.call(writeCall(empty), ctx), undefined);
});

test("Scenario 1-10: a nested read fills nothing; a nested write is still checked", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	// (a) nested read result (e.g. inside codemode), then a top-level write.
	await g.result({ ...readResult(file), parentToolCallId: "parent-1" }, ctx);
	assert.equal((await g.call(writeCall(file), ctx))?.block, true, "a nested read does not count as seen");
	// (b) top-level read result, then a nested write.
	await g.result(readResult(file), ctx);
	assert.equal(await g.call({ ...writeCall(file), parentToolCallId: "parent-2" }, ctx), undefined, "a nested write of a known file passes");
});

test("Scenario 1-5/1-10 (security reviewer): a nested write inside a sibling call inherits that sibling's batch", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	const tc1 = uid("tc1-");
	const tc2 = uid("tc2-");
	// One assistant response: [tc1: read F, tc2: codemode]. Only tc1/tc2 appear in the transcript;
	// the nested write carries toolCallId "<tc2>/1" and parentToolCallId tc2.
	await g.messageEnd([tc1, tc2], ctx);
	await g.result(readResult(file, tc1), ctx);
	const nested = await g.call({ toolName: "write", toolCallId: `${tc2}/1`, parentToolCallId: tc2, input: { path: file, content: "x" } }, ctx);
	assert.deepEqual(nested, { block: true, reason: WRITE_GUARD_REASON }, "the nested sibling write must not be licensed by the same-response read");

	// In the next assistant response the same nested shape passes: the read now counts.
	const tc3 = uid("tc3-");
	await g.messageEnd([tc3], ctx);
	const next = await g.call({ toolName: "write", toolCallId: `${tc3}/1`, parentToolCallId: tc3, input: { path: file, content: "x" } }, ctx);
	assert.equal(next, undefined, "a nested write in the next response passes");
});

test("Scenario 1-11 (§13.3-3): win32 ADS reads fill nothing and drive colons are not ADS (any host)", async () => {
	const canonical = new Set(["C:\\dir\\setup.cfg", "C:\\dir\\plain.txt", "\\\\server\\share\\setup.cfg"]);
	const realpathCalls = [];
	const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
	const fakeRealpath = (p) => {
		realpathCalls.push(p);
		let rest = p;
		if (rest.startsWith("\\\\?\\UNC\\")) rest = `\\\\${rest.slice(8)}`;
		else if (rest.startsWith("\\\\?\\") || rest.startsWith("\\\\.\\")) rest = rest.slice(4);
		if (canonical.has(rest)) return rest;
		throw enoent();
	};
	const fakeStat = (p) => {
		if (canonical.has(p)) return { isFile: () => true };
		throw enoent();
	};
	const g = wire({ env: {}, platform: "win32", home: "C:\\Users\\test", realpath: fakeRealpath, stat: fakeStat });
	const session = newSession();
	const ctx = ctxFor("C:\\dir", session);

	// (a) ADS reads never credit the base file.
	for (const ads of ["C:\\dir\\setup.cfg:Zone.Identifier", "\\\\server\\share\\setup.cfg:Zone.Identifier", "setup.cfg::$DATA"]) {
		await g.result(readResult(ads), ctx);
		assert.equal(isKnown(session, "C:\\dir\\setup.cfg"), false, `${ads} filled nothing`);
		assert.equal((await g.call(writeCall("C:\\dir\\setup.cfg"), ctx))?.block, true, `write still blocks after reading ${ads}`);
	}
	// The check side truncates the ADS spelling to the base path for realpath.
	realpathCalls.length = 0;
	assert.equal((await g.call(writeCall("C:\\dir\\setup.cfg:Zone.Identifier"), ctx))?.block, true);
	assert.deepEqual(realpathCalls, ["C:\\dir\\setup.cfg"], "realpath is called on the truncated base");

	// (b) Controls: a plain drive-colon path is not ADS-cut — unread it blocks, read it passes.
	assert.equal((await g.call(writeCall("C:\\dir\\plain.txt"), ctx))?.block, true, "unread plain path blocks");
	assert.equal((await g.call(writeCall("\\\\?\\C:\\dir\\plain.txt"), ctx))?.block, true, "unread \\\\?\\ path blocks");
	await g.result(readResult("C:\\dir\\plain.txt"), ctx);
	assert.equal(await g.call(writeCall("C:\\dir\\plain.txt"), ctx), undefined, "read plain path passes");
	assert.equal(await g.call(writeCall("\\\\?\\C:\\dir\\plain.txt"), ctx), undefined, "the \\\\?\\ spelling of the read file passes");
});

test("Scenario 3-1: a failed read does not count; a successful one after it does", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	await g.result({ ...readResult(file), isError: true }, ctx);
	assert.equal((await g.call(writeCall(file), ctx))?.block, true, "an errored read fills nothing");
	await g.result(readResult(file), ctx);
	assert.equal(await g.call(writeCall(file), ctx), undefined);
});

test("Scenario 3-2: successful edit/write results count as known; an errored write does not", async () => {
	const root = tmpDir("xg-wg-");
	const g = wire();

	// (a) edit success on an unread file.
	const f1 = makeFile(root, "a.txt");
	const ctxA = ctxFor(root, newSession());
	await g.result({ toolName: "edit", toolCallId: uid("e"), input: { path: f1 }, isError: false }, ctxA);
	assert.equal(await g.call(writeCall(f1), ctxA), undefined, "edit-then-write passes");

	// (b) write success on a new file (created in between), then write again.
	const created = path.join(root, "created.txt");
	const sessionB = newSession();
	const ctxB = ctxFor(root, sessionB);
	fs.writeFileSync(created, "first\n"); // what the successful write tool did
	await g.result({ toolName: "write", toolCallId: uid("w"), input: { path: created, content: "first\n" }, isError: false }, ctxB);
	assert.equal(isKnown(sessionB, keyOf(created)), true, "the created file is known");
	assert.equal(await g.call(writeCall(created), ctxB), undefined, "rewriting an own file passes");

	// (c) fixed values: session s1, pre-made n.txt, one errored write result.
	const nFile = makeFile(root, "n.txt", "x");
	const ctxC = ctxFor(root, "s1");
	await g.result({ toolName: "write", toolCallId: uid("w"), input: { path: nFile, content: "y" }, isError: true }, ctxC);
	assert.equal(isKnown("s1", keyOf(nFile)), false, "an errored write filled nothing");
	assert.equal((await g.call(writeCall(nFile), ctxC))?.block, true);
});

test("Scenario 3-3: the known set is per session", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const s1 = `${newSession()}-1`;
	const s2 = `${newSession()}-2`;
	await g.result(readResult(file), ctxFor(root, s1));
	assert.equal((await g.call(writeCall(file), ctxFor(root, s2)))?.block, true, "another session has not read it");
	assert.equal(await g.call(writeCall(file), ctxFor(root, s1)), undefined);
});

test("Scenario 3-6 (events): malformed or irrelevant tool_results fill nothing and never throw", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const g = wire();
	const session = newSession();
	const ctx = ctxFor(root, session);
	const nofile = path.join(root, "already-gone.txt");
	const events = [
		{ ...readResult(file), isError: true },
		{ toolName: "read", toolCallId: uid("r"), isError: false },
		{ toolName: "read", toolCallId: uid("r"), input: { path: 3 }, isError: false },
		{ toolName: "read", toolCallId: uid("r"), input: { path: "" }, isError: false },
		{ toolName: "read", toolCallId: uid("r"), input: { path: null }, isError: false },
		{ toolName: "read", toolCallId: uid("r"), input: { path: nofile }, isError: false },
		{ toolName: "grep", toolCallId: uid("r"), input: { path: file }, isError: false },
		{ toolName: "read", toolCallId: uid("r"), input: { path: "file://%" }, isError: false },
		undefined,
		null,
	];
	for (const event of events) await g.result(event, ctx);
	assert.equal(isKnown(session, keyOf(file)), false, "nothing was filled");
	assert.equal((await g.call(writeCall(file), ctx))?.block, true);
});

test("Scenario 3-7: a read that succeeded via pi's variant lookup credits the file it opened", async () => {
	const root = tmpDir("xg-wg-");
	const curly = makeFile(root, "it\u2019s.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	assert.equal((await g.call(writeCall(curly), ctx))?.block, true, "unread");
	// pi's read tool opens the curly-quote file from the straight-quote spelling when only that one exists.
	await g.result(readResult(path.join(root, "it's.txt")), ctx);
	assert.equal(await g.call(writeCall(curly), ctx), undefined, "the read showed the curly-quote file");
});

test("Scenario 4-1: through the real guard group entry point", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	const restore = scrubEnv();
	try {
		const g = await loadGroup();
		const ctx = ctxFor(root, newSession());
		const blocked = await g.call(writeCall(file), ctx);
		assert.equal(blocked?.reason, WRITE_GUARD_REASON, "the group blocks an unread write with the write-guard reason");
		await g.result(readResult(file), ctx);
		assert.equal(await g.call(writeCall(file), ctx), undefined, "after the read the group lets it through");
		assert.equal(await g.call(writeCall(path.join(root, "new.txt")), ctx), undefined, "a new file passes the group");
	} finally {
		restore();
	}
});

test("Scenario 4-2: reads and design-gate reasons come before the write-guard reason", async () => {
	const root = tmpDir("xg-wg-");
	const required = makeFile(root, "R.md", "one\ntwo\n");
	const file = makeFile(root, "f.txt");
	const restore = scrubEnv({ PI_TASK_MUST_READ: JSON.stringify([required]) });
	try {
		const g = await loadGroup();
		const ctx = ctxFor(root, newSession());
		const first = await g.call(writeCall(file), ctx);
		assert.match(first?.reason ?? "", /R\.md/, "the required-reads guard speaks first");
		assert.notEqual(first?.reason, WRITE_GUARD_REASON);
		await g.result(readResult(required), ctx);
		const second = await g.call(writeCall(file), ctx);
		assert.equal(second?.reason, WRITE_GUARD_REASON, "with the required file read, the write guard is next");
	} finally {
		restore();
	}

	const root2 = tmpDir("xg-wg-");
	fs.mkdirSync(path.join(root2, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(root2, ".pi", "design-gate.json"), JSON.stringify({ paths: ["design/**"] }));
	const designFile = makeFile(root2, path.join("design", "x.txt"));
	const restore2 = scrubEnv();
	try {
		const g = await loadGroup();
		const res = await g.call(writeCall(designFile), ctxFor(root2, newSession()));
		assert.equal(res?.block, true);
		assert.notEqual(res?.reason, WRITE_GUARD_REASON, "the design gate speaks before the write guard");
	} finally {
		restore2();
	}
});

test("Scenario 4-3 (§13.4-1): scoped and limited-edit children; the scope guard reads a path as pi does", async () => {
	const root = tmpDir("xg-wg-");
	const a = makeFile(root, path.join("docs", "a.md"));
	const spaced = makeFile(root, path.join("docs", "a b.md"));
	const nbspSpelling = `docs/a\u00A0b.md`;
	const literalNbspPath = path.resolve(root, `docs${path.sep}a\u00A0b.md`);
	const lockDir = path.join(os.tmpdir(), "xiegent-edit-locks", createHash("sha256").update(literalNbspPath).digest("hex").slice(0, 24));
	const scopedEnv = { PI_TASK_FILES: JSON.stringify(["docs/"]), PI_TASK_DEPTH: "1" };
	const originalCwd = process.cwd();
	try {
		// The write guard alone (its opts.env carries the child env; it applies to everyone).
		const alone = wire({ env: { ...scopedEnv } });
		const ctxAlone = ctxFor(root, newSession());
		assert.equal((await alone.call(writeCall(path.join("docs", "a.md")), ctxAlone))?.reason, WRITE_GUARD_REASON, "(a) alone");
		assert.equal((await alone.call(writeCall(path.join("docs", "a b.md")), ctxAlone))?.reason, WRITE_GUARD_REASON, "(b) the spaced file is unread");
		assert.equal(await alone.call(writeCall(nbspSpelling), ctxAlone), undefined, "(b) write takes the NBSP spelling as written: a new file");

		// Combined, in process order: child guards first, then the write guard.
		process.chdir(root); // the scope guard resolves its "docs/" entry against the child cwd
		const pi = fakePi();
		registerChildGuards(pi.api, { ...scopedEnv });
		xiegentWriteGuard(pi.api, { env: { ...scopedEnv } });
		const combined = harnessFor(pi);
		const ctx = ctxFor(root, newSession());
		const resA = await combined.call(writeCall(path.join("docs", "a.md")), ctx);
		assert.match(resA?.reason ?? "", /write replaces the whole file and would erase other workers' parallel edits/, "(a) the scope guard speaks first");
		const nbspWrite = writeCall(nbspSpelling);
		assert.equal(await combined.call(nbspWrite, ctx), undefined, "(b) both guards see a new file in docs/ (pi 1.11: a path is taken as written)");
		assert.equal(fs.existsSync(lockDir), true, "(b) the lock is on the file the write creates");
		await combined.result({ ...nbspWrite, isError: false }, ctx);
		assert.equal(fs.existsSync(lockDir), false, "(b) and is released after it");
		const resB = await combined.call(writeCall(path.relative(root, spaced)), ctx);
		assert.match(resB?.reason ?? "", /write replaces the whole file and would erase other workers' parallel edits/, "(b) the spaced file itself stays protected");
		void a;

		// (c) reviewer child (PI_TASK_EDIT_LIMIT=small): since 2026-12-07 (user decision: review in one round, the reviewer
		// fixes what it finds) it has no write block of its own inside its repository, so the write guard is the one that speaks.
		const pi2 = fakePi();
		const limitedEnv = { PI_TASK_EDIT_LIMIT: "small", PI_TASK_DEPTH: "1" };
		registerChildGuards(pi2.api, { ...limitedEnv });
		xiegentWriteGuard(pi2.api, { env: { ...limitedEnv } });
		const limited = harnessFor(pi2);
		const resC = await limited.call(writeCall(path.join("docs", "a.md")), ctxFor(root, newSession()));
		assert.equal(resC?.reason, WRITE_GUARD_REASON, "(c) the reviewer child reaches the write guard");
	} finally {
		process.chdir(originalCwd);
		fs.rmSync(lockDir, { recursive: true, force: true });
	}
});

test("Scenario 4-4: only the word `off` (any case, padded) disables the guard — and then it fills nothing", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	for (const value of ["off", " OFF ", "Off"]) {
		const g = wire({ env: { XIEGENT_WRITE_GUARD: value } });
		const session = newSession();
		const ctx = ctxFor(root, session);
		await g.result(readResult(file), ctx);
		assert.equal(isKnown(session, keyOf(file)), false, `"${value}": a disabled guard records nothing`);
		assert.equal(await g.call(writeCall(file), ctx), undefined, `"${value}": a disabled guard blocks nothing`);
	}
	for (const value of ["0", "false", "no", "", "offf"]) {
		const g = wire({ env: { XIEGENT_WRITE_GUARD: value } });
		const res = await g.call(writeCall(file), ctxFor(root, newSession()));
		assert.equal(res?.block, true, `"${value}" leaves the guard on`);
	}
});

test("Scenario 4-5: a blocked write makes no checkpoint backup; a restore keeps the known set", async () => {
	const root = tmpDir("xg-wg-");
	const store = path.join(root, "store");
	fs.mkdirSync(store, { recursive: true });
	const file = makeFile(root, "f.txt", "old\n");
	const restore = scrubEnv({ XIEGENT_CHECKPOINT_STORE: store, XIEGENT_CHECKPOINT_TURN: "1" });
	try {
		const pi = fakePi();
		await guardGroup(pi.api);
		xiegentCheckpoint(pi.api);
		const g = harnessFor(pi);
		const ctx = ctxFor(root, newSession());
		const records = () => {
			const log = path.join(store, "backups.jsonl");
			return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
		};

		const blocked = await g.call(writeCall(file), ctx);
		assert.equal(blocked?.reason, WRITE_GUARD_REASON);
		assert.deepEqual(records().filter((r) => r.path === file), [], "the blocked call was never backed up");

		await g.result(readResult(file), ctx);
		assert.equal(await g.call(writeCall(file), ctx), undefined, "the read write passes the whole chain");
		const rec = records().find((r) => r.path === file);
		assert.equal(rec?.existed, true, "the passing write was backed up as an existing file");

		fs.writeFileSync(file, "new\n"); // the write tool ran
		await g.result({ toolName: "write", toolCallId: uid("w"), input: { path: file, content: "new\n" }, isError: false }, ctx);
		applyRestore(store, planRestore(store, 1));
		assert.equal(fs.readFileSync(file, "utf8"), "old\n", "the restore put the old bytes back");
		assert.equal(await g.call(writeCall(file), ctx), undefined, "a restore does not erase the known set");
	} finally {
		restore();
	}
});

test("Scenario 4-6: broken session contexts fall into the one (no-session) bucket", async () => {
	const root = tmpDir("xg-wg-");
	const g = wire();
	const variants = [
		(cwd) => ({ cwd }),
		(cwd) => ({ cwd, sessionManager: { getSessionId: () => { throw new Error("boom"); } } }),
		(cwd) => ({ cwd, sessionManager: { getSessionId: () => "" } }),
	];
	for (const [i, makeCtx] of variants.entries()) {
		const file = makeFile(root, `v${i}.txt`);
		const ctx = makeCtx(root);
		assert.equal((await g.call(writeCall(file), ctx))?.block, true, `variant ${i}: unread blocks`);
		await g.result(readResult(file), ctx);
		assert.equal(isKnown("(no-session)", keyOf(file)), true, `variant ${i}: the read landed in the fallback bucket`);
		assert.equal(await g.call(writeCall(file), ctx), undefined, `variant ${i}: read-then-write passes`);
	}
});

test("Scenario 4-6 (§13.2): ctx === undefined falls back to process.cwd() and (no-session)", async () => {
	const name = `.xg-write-guard-ctx-${process.pid}-${randomUUID()}.txt`;
	const file = path.join(process.cwd(), name);
	fs.writeFileSync(file, "data\n");
	try {
		const g = wire();
		assert.equal((await g.call(writeCall(name), undefined))?.block, true, "an unread file in process.cwd() blocks");
		await g.result(readResult(name), undefined);
		assert.equal(await g.call(writeCall(name), undefined), undefined, "after the read it passes");
	} finally {
		fs.rmSync(file, { force: true });
	}
});

test("Scenario 4-6: PI_TASK_FILES content never exempts a process", async () => {
	const root = tmpDir("xg-wg-");
	const file = makeFile(root, "f.txt");
	for (const files of ["{oops", "[]", '"x"']) {
		const g = wire({ env: { PI_TASK_FILES: files } });
		const res = await g.call(writeCall(file), ctxFor(root, newSession()));
		assert.equal(res?.block, true, `PI_TASK_FILES=${files} still blocks`);
	}
});

test("Scenario 4-7: docs/features.md carries the one-line guide right after xiegent-reads", () => {
	const text = fs.readFileSync(path.join(ROOT, "docs", "features.md"), "utf8");
	assert.equal(text.split("XIEGENT_WRITE_GUARD=off").length - 1, 1, "exactly one WRITE_GUARD=off mention");
	assert.equal(text.split("XIEGENT_NONINTERACTIVE=off").length - 1, 1, "exactly one NONINTERACTIVE=off mention");
	const lines = text.split(/\r?\n/);
	const i = lines.findIndex((line) => line.startsWith("- **xiegent-reads**:"));
	assert.ok(i >= 0, "the xiegent-reads line exists");
	assert.equal(
		lines[i + 1],
		"- **xiegent-write-guard**: 이미 있는 파일을 이번 세션에서 읽지 않고 `write`로 덮어쓰려 하면 막고, 먼저 `read`하거나 `edit`을 쓰라고 알려 줍니다. 이번 세션에서 읽었거나 쓴 파일, 새 파일, 앞선 도구 결과(`cat` 등)나 모델이 직접 쓴 앞선 명령(`cat > 파일 <<'EOF'`)에 현재 내용 전체가 그대로 나오고 그 호출이나 결과에 파일 이름이 있는 파일은 해당 없습니다. 끄려면 `XIEGENT_WRITE_GUARD=off`를 씁니다.",
	);
	assert.equal(typeof globalThis[WRITE_GUARD_KEY], "object", "the shared slot was used through the factories");
});
