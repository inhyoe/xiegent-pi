// Observe-only duplicate counter (extensions/xiegent-task/dup.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DupCounter } from "../extensions/xiegent-task/dup.ts";

const text = (t) => [{ type: "text", text: t }];
let n = 0;
/** Feeds one start/end pair and returns whether the result counted as a duplicate. */
const call = (c, tool, args, content, isError = false) => {
	const id = `c${n++}`;
	c.start(id, tool, args);
	return c.end(id, content, isError);
};

test("identical call and output counts from the second time", () => {
	const c = new DupCounter();
	assert.equal(call(c, "read", { path: "a.ts" }, text("x")), false);
	assert.equal(call(c, "read", { path: "a.ts" }, text("x")), true);
	assert.equal(call(c, "read", { path: "a.ts" }, text("x")), true);
	assert.equal(c.count, 2);
});

test("argument order does not matter", () => {
	const c = new DupCounter();
	call(c, "grep", { pattern: "Auth", path: "src" }, text("m"));
	assert.equal(call(c, "grep", { path: "src", pattern: "Auth" }, text("m")), true);
});

test("not counted: changed output, other arguments, images, errors, bash, unknown call", () => {
	const c = new DupCounter();
	call(c, "read", { path: "a.ts" }, text("x"));
	assert.equal(call(c, "read", { path: "a.ts" }, text("changed")), false, "changed output");
	assert.equal(call(c, "read", { path: "a.ts", offset: 10 }, text("x")), false, "other arguments");
	const img = [{ type: "text", text: "Read image file [image/png]" }, { type: "image", data: "AAA", mimeType: "image/png" }];
	call(c, "read", { path: "p.png" }, img);
	assert.equal(call(c, "read", { path: "p.png" }, img), false, "image result");
	call(c, "ls", { path: "." }, text("e"), true);
	assert.equal(call(c, "ls", { path: "." }, text("e"), true), false, "error result");
	call(c, "bash", { command: "ls" }, text("o"));
	assert.equal(call(c, "bash", { command: "ls" }, text("o")), false, "bash");
	assert.equal(c.end("never-started", text("x"), false), false, "end without start");
	assert.equal(c.count, 0);
});

test("output seen earlier counts even after a different output in between", () => {
	const c = new DupCounter();
	call(c, "read", { path: "a.ts" }, text("v1"));
	call(c, "read", { path: "a.ts" }, text("v2"));
	assert.equal(call(c, "read", { path: "a.ts" }, text("v1")), true);
});

test("no plaintext argument or output is retained", () => {
	const c = new DupCounter();
	const secret = "AKIAABCDEFGHIJKLMNOP";
	call(c, "grep", { pattern: secret, path: "." }, text(`config: ${secret}`));
	const pending = "pending-call";
	c.start(pending, "read", { path: `/tmp/${secret}.txt` });
	const retained = JSON.stringify({ keys: [...c.keys], seen: [...c.seen].map(([k, v]) => [k, [...v]]) });
	assert.equal(retained.includes(secret), false);
});
