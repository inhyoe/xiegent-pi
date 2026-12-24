// The parent->child task environment contract (extensions/shared/task-env.ts): one typed
// module owns the PI_TASK_* names, serialization, tolerant reading, and the is-child check,
// replacing the hand-encoded strings in retry.ts:childEnv, child-guards.ts, and reads/index.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	encodeTaskEnv,
	isChild,
	readTaskEnv,
	taskDepth,
	TASK_BASH_ALLOW_ENV,
	TASK_DEPTH_ENV,
	TASK_EDIT_LIMIT_ENV,
	TASK_FILES_ENV,
	TASK_FINAL_FORMAT_ENV,
	TASK_FINAL_HINT_ENV,
	TASK_GIT_WRITE_ENV,
	TASK_MAILBOX_ENV,
	TASK_MUST_READ_ENV,
	TASK_MUST_REPORT_ENV,
	TASK_TEMP_FILES_ENV,
} from "../extensions/shared/task-env.ts";
import { childEnv } from "../extensions/xiegent-task/retry.ts";

test("encode produces exactly today's PI_TASK_* strings", () => {
	const encoded = encodeTaskEnv({
		depth: 4,
		bashAllow: ["gh", "curl"],
		gitWrite: false,
		finalFormat: "f",
		finalHint: "h",
		files: ["a.ts"],
		mustRead: ["r.md"],
		mustReport: ["s"],
	});
	assert.deepEqual(encoded, {
		[TASK_DEPTH_ENV]: "4",
		[TASK_BASH_ALLOW_ENV]: "gh,curl",
		[TASK_GIT_WRITE_ENV]: "",
		[TASK_FINAL_FORMAT_ENV]: "f",
		[TASK_FINAL_HINT_ENV]: "h",
		[TASK_FILES_ENV]: JSON.stringify(["a.ts"]),
		[TASK_MUST_READ_ENV]: JSON.stringify(["r.md"]),
		[TASK_MUST_REPORT_ENV]: JSON.stringify(["s"]),
		[TASK_MAILBOX_ENV]: "",
		[TASK_EDIT_LIMIT_ENV]: "",
		[TASK_TEMP_FILES_ENV]: "",
	});
});

test("childEnv sets the role from the child target, never from the parent", () => {
	const env = { PI_TASK_ROLE: "devops" };
	for (const [target, role] of [["agent:backend", "backend"], ["agent:security-reviewer", "security-reviewer"], ["category:writing", ""], ["unknown", ""], [undefined, ""]]) {
		const child = childEnv({ tmpDir: "/tmp/x", spec: { target }, depth: 1, env });
		assert.equal(child.PI_TASK_ROLE, role, String(target));
	}
});

test("childEnv frees temporary files only for a child whose bash takes any command", () => {
	const free = (spec) => readTaskEnv(childEnv({ tmpDir: "/tmp/x", spec, depth: 0, env: { [TASK_TEMP_FILES_ENV]: "1" } })).tempFiles === true;
	assert.equal(free({ tools: ["read", "bash", "edit", "write"] }), true);
	assert.equal(free({ tools: ["read", "edit", "write"] }), false, "a planner has no bash");
	assert.equal(free({ tools: ["read", "bash", "edit"], bashAllow: "npm test" }), false, "a list of commands");
	assert.equal(free({}), false, "never inherited from the parent");
});

test("encode matches childEnv byte-for-byte, including defaults", () => {
	const spec = { bashAllow: "gh,curl", gitWrite: false, finalFormat: "f", finalHint: "h", files: ["a.ts"], mustRead: ["r.md"], mustReport: ["s"] };
	const fromChild = childEnv({ tmpDir: "/tmp/x", spec, depth: 3, env: {} });
	const fromEncode = encodeTaskEnv({
		depth: 4,
		bashAllow: ["gh", "curl"],
		gitWrite: false,
		finalFormat: "f",
		finalHint: "h",
		files: ["a.ts"],
		mustRead: ["r.md"],
		mustReport: ["s"],
	});
	for (const [k, v] of Object.entries(fromEncode)) assert.equal(fromChild[k], v, k);
	const dChild = childEnv({ tmpDir: "/tmp/x", spec: {}, depth: 0, env: {} });
	const dEncode = encodeTaskEnv({ depth: 1, bashAllow: [], gitWrite: false, files: [], mustRead: [], mustReport: [] });
	for (const [k, v] of Object.entries(dEncode)) assert.equal(dChild[k], v, k);
	assert.equal(dEncode[TASK_FILES_ENV], "");
	assert.equal(dEncode[TASK_MUST_READ_ENV], "[]");
});

test("encode/decode round-trips, and git-write encodes as 1", () => {
	const v = {
		depth: 2,
		bashAllow: ["npm test", "git status"],
		gitWrite: true,
		finalFormat: "^PASS",
		finalHint: "first line PASS",
		files: ["a.ts", "dir/"],
		mustRead: ["r.md"],
		mustReport: ["designer"],
	};
	assert.deepEqual(readTaskEnv(encodeTaskEnv(v)), v);
	assert.equal(encodeTaskEnv(v)[TASK_GIT_WRITE_ENV], "1");
});

test("decoding is tolerant: missing means defaults, bad JSON means []", () => {
	assert.deepEqual(readTaskEnv({}), {
		depth: 0,
		bashAllow: [],
		gitWrite: false,
		finalFormat: undefined,
		finalHint: undefined,
		files: [],
		mustRead: [],
		mustReport: [],
	});
	const bad = {
		[TASK_DEPTH_ENV]: "abc",
		[TASK_BASH_ALLOW_ENV]: "",
		[TASK_GIT_WRITE_ENV]: "yes",
		[TASK_FILES_ENV]: "{oops",
		[TASK_MUST_READ_ENV]: "42",
		[TASK_MUST_REPORT_ENV]: "null",
	};
	const t = readTaskEnv(bad);
	assert.equal(t.depth, 0);
	assert.deepEqual(t.bashAllow, []);
	assert.equal(t.gitWrite, false);
	assert.deepEqual(t.files, []);
	assert.deepEqual(t.mustRead, []);
	assert.deepEqual(t.mustReport, []);
});

test("the allowlist CSV is trimmed and filtered; empty format reads back as undefined", () => {
	const t = readTaskEnv({ [TASK_BASH_ALLOW_ENV]: " npm test, ,git status ,,", [TASK_FINAL_FORMAT_ENV]: "", [TASK_FINAL_HINT_ENV]: "" });
	assert.deepEqual(t.bashAllow, ["npm test", "git status"]);
	assert.equal(t.finalFormat, undefined);
	assert.equal(t.finalHint, undefined);
});

test("isChild and taskDepth follow the depth", () => {
	assert.equal(taskDepth({}), 0);
	assert.equal(taskDepth({ [TASK_DEPTH_ENV]: "3" }), 3);
	assert.equal(taskDepth({ [TASK_DEPTH_ENV]: "abc" }), 0);
	assert.equal(isChild({}), false);
	assert.equal(isChild({ [TASK_DEPTH_ENV]: "0" }), false);
	assert.equal(isChild({ [TASK_DEPTH_ENV]: "1" }), true);
	assert.equal(isChild({ [TASK_DEPTH_ENV]: "2" }), true);
});
