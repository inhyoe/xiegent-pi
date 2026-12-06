// bg_run's directory (extensions/shared/shell-call.ts bgRunShellCall, issue #117 item 2): a relative `cwd` is
// resolved against the session folder (ctx.cwd), not the pi process folder, so the guard and the run agree
// with what the model meant even when pi was started somewhere else.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { asShellToolCall, bgRunShellCall } from "../extensions/shared/shell-call.ts";

const SESSION = path.resolve(process.cwd(), "..", "xg-session-folder-117");

test("issue #117: a relative bg_run cwd is resolved against the session folder", () => {
	assert.equal(bgRunShellCall({ command: "ls", cwd: "sub/dir" }, SESSION).cwd, path.join(SESSION, "sub", "dir"));
	assert.equal(bgRunShellCall({ command: "ls", cwd: ".." }, SESSION).cwd, path.dirname(SESSION));
	assert.equal(asShellToolCall("bg_run", { command: "ls", cwd: "sub" }, SESSION).cwd, path.join(SESSION, "sub"));
});

test("issue #117: an absolute cwd, a missing cwd and a missing session folder keep their meaning", () => {
	const abs = path.resolve(process.cwd(), "..", "elsewhere-117");
	assert.equal(bgRunShellCall({ command: "ls", cwd: abs }, SESSION).cwd, abs);
	assert.equal(bgRunShellCall({ command: "ls" }, SESSION).cwd, SESSION);
	assert.equal(bgRunShellCall({ command: "ls", cwd: "" }, SESSION).cwd, SESSION);
	assert.equal(bgRunShellCall({ command: "ls", cwd: "sub" }, undefined).cwd, path.resolve(process.cwd(), "sub"));
	assert.equal(bgRunShellCall({ command: "ls" }, undefined).cwd, process.cwd());
	assert.equal(bgRunShellCall(null, SESSION).command, "");
});
