// R6/R7 of docs/specs/2026-11-09-reviewer-small-fix-design.md: the limited edit guard
// through registerChildGuards (fake pi recording handlers) and the PI_TASK_EDIT_LIMIT env contract.
// 잡는 것: R6 시나리오 전부(허용·종류·경로·모양·구조·렉서·예산·no-env 회귀)와 R7 round-trip.
// 놓치는 것: 실제 edit 도구 실행 결과와 부모 쪽 spec/env 주입(R3·R7 childEnv)은 다른 파트 시험 몫.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { registerChildGuards } from "../extensions/xiegent-task/child-guards.ts";
import {
	encodeTaskEnv,
	readTaskEnv,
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
} from "../extensions/shared/task-env.ts";
import { tmpDir } from "./tmp.mjs";

const root = tmpDir("xg-limited-edit-");
fs.mkdirSync(path.join(root, "work"), { recursive: true });
const cwd = fs.realpathSync.native(path.join(root, "work"));

function makeFile(base, rel, content = "x\n") {
	const p = path.join(base, rel);
	fs.mkdirSync(path.dirname(p), { recursive: true });
	fs.writeFileSync(p, content);
	return p;
}
const inCwd = (rel, content) => makeFile(cwd, rel, content);

function setup(env = { PI_TASK_EDIT_LIMIT: "small" }) {
	const handlers = {};
	registerChildGuards({ on: (ev, fn) => ((handlers[ev] ??= []).push(fn)) }, env);
	let n = 0;
	return {
		handlers,
		call: async (toolName, input) => {
			const id = `c${++n}`;
			let res;
			for (const h of handlers.tool_call ?? []) {
				res = await h({ toolName, toolCallId: id, input }, { cwd });
				if (res?.block) break;
			}
			if (!res?.block) for (const h of handlers.tool_result ?? []) h({ toolCallId: id });
			return res;
		},
	};
}

async function expectBlock(g, toolName, input, label) {
	const res = await g.call(toolName, input);
	assert.equal(res?.block, true, label);
	assert.match(res.reason, /describe the fix in your report instead/, label);
}
async function expectAllow(g, input, label) {
	const res = await g.call("edit", input);
	assert.equal(res, undefined, label);
}
const one = (oldText, newText) => [{ oldText, newText }];

test("R6 allow: literal-only edits in test files of each language", async () => {
	inCwd("tests/a.test.mjs");
	await expectAllow(setup(), { path: "tests/a.test.mjs", edits: one("assert.equal(x, true);", "assert.equal(x, false);") }, "true->false");

	inCwd("src/foo.spec.ts");
	await expectAllow(setup(), { path: "src/foo.spec.ts", edits: one('assert.equal(s, "a");', 'assert.equal(s, "b");') }, "string a->b");

	inCwd("pkg/test_x.py");
	await expectAllow(setup(), { path: "pkg/test_x.py", edits: one("assert x == 3", "assert x == 4") }, "py 3->4");

	inCwd("test/widget_test.dart");
	await expectAllow(setup(), { path: "test/widget_test.dart", edits: one("expect(a, 1);", "// note\nexpect(a, 1);") }, "dart comment add");

	inCwd("tests/move.test.mjs");
	await expectAllow(
		setup(),
		{
			path: "tests/move.test.mjs",
			edits: [
				{ oldText: '"x $y",\n', newText: "" },
				{ oldText: '"b",', newText: '"x $y", // moved\n"b",' },
			],
		},
		"move interpolated line within one call",
	);

	inCwd("..foo/a.test.mjs");
	await expectAllow(setup(), { path: "..foo/a.test.mjs", edits: one("assert.equal(x, true);", "assert.equal(x, false);") }, "..foo dir");
});

test("R6 block-kind: non-test files, wrong languages, excluded segments", async () => {
	for (const rel of [
		"docs/x.md",
		"README.md",
		"src/a.ts",
		"package.json",
		"tests/check.rs",
		"pkg/a_test.go",
		"tests/fixtures/a.test.mjs",
		"tests/__snapshots__/a.test.ts",
		"node_modules/x/test/a.js",
		"tests/a.test.ts.bak",
		"README.md.ts",
	]) {
		inCwd(rel);
		await expectBlock(setup(), "edit", { path: rel, edits: one("assert.equal(x, true);", "assert.equal(x, false);") }, rel);
	}
});

test("R6 block-path: outside cwd, traversal, missing file", async () => {
	makeFile(root, "outside/tests/a.test.mjs");
	inCwd("src/a.ts");
	inCwd("tests/a.test.mjs");
	const outsideAbs = path.join(root, "outside", "tests", "a.test.mjs");
	for (const p of ["../outside/tests/a.test.mjs", outsideAbs, "tests/../src/a.ts", "tests/nope.test.mjs"]) {
		await expectBlock(setup(), "edit", { path: p, edits: one("assert.equal(x, true);", "assert.equal(x, false);") }, p);
	}
});

test("R6 block-path: symlink from a test name to product source", async (t) => {
	const target = inCwd("src/a.ts");
	const link = path.join(cwd, "tests", "link.test.mjs");
	fs.mkdirSync(path.dirname(link), { recursive: true });
	fs.rmSync(link, { force: true });
	try {
		fs.symlinkSync(target, link);
	} catch (e) {
		if (e?.code === "EPERM") {
			t.skip(`symlink creation failed with EPERM: ${e.message}`);
			return;
		}
		throw e;
	}
	await expectBlock(setup(), "edit", { path: "tests/link.test.mjs", edits: one("assert.equal(x, true);", "assert.equal(x, false);") }, "symlink to src/a.ts");
});

test("R6 block-shape: write and malformed edit inputs", async () => {
	inCwd("tests/a.test.mjs");
	await expectBlock(setup(), "write", { path: "tests/a.test.mjs", content: "x" }, "write");
	await expectBlock(setup(), "edit", { path: "tests/a.test.mjs" }, "no edits");
	await expectBlock(setup(), "edit", { path: "tests/a.test.mjs", edits: [] }, "empty edits");
	await expectBlock(setup(), "edit", { path: "tests/a.test.mjs", edits: [{ oldText: "a", newText: 123 }] }, "numeric newText");
	await expectBlock(setup(), "edit", { path: "tests/a.test.mjs", oldText: "a", newText: "b" }, "top-level oldText/newText");
});

test("R6 block-structure: code tokens must be invariant", async () => {
	inCwd("tests/a.test.mjs");
	inCwd("pkg/test_x.py");
	const jsCases = [
		["assert.equal(a, b);", ""],
		["assert.equal(a, b);", "// assert.equal(a, b);"],
		['test("x", fn);', 'test.skip("x", fn);'],
		['test("x", fn);', 'test.\nskip("x", fn);'],
		['it("x", fn);', 'xit("x", fn);'],
		['test("x", fn);', 'test("x", { skip: true }, fn);'],
		["assert.equal(got, want);", "const note = `x\nassert`;"],
		["assert.equal(got, want)", "assert.equal(want, want)"],
		["assert.ok(x)", "assert.ok(x || 1)"],
		["assert.equal(s, `a ${b}`);", "assert.equal(s, `a ${c}`);"],
		["assert.match(s, /a/)", "assert.match(s, /b/)"],
	];
	for (const [oldText, newText] of jsCases) {
		await expectBlock(setup(), "edit", { path: "tests/a.test.mjs", edits: one(oldText, newText) }, `${oldText} -> ${newText}`);
	}
	await expectBlock(
		setup(),
		"edit",
		{ path: "pkg/test_x.py", edits: one("def test_x():\n    pass", "@pytest.mark.skip\ndef test_x():\n    pass") },
		"@pytest.mark.skip add",
	);
	await expectBlock(setup(), "edit", { path: "pkg/test_x.py", edits: one('assert s == f"{a}"', 'assert s == f"{b}"') }, "f-string interp change");
});

test("R6 block-lexer-error: unterminated comment/string and LF in single-line string", async () => {
	inCwd("tests/a.test.mjs");
	const cases = [
		["assert.equal(a, 1);", "/* assert.equal(a, 1);"],
		['assert.equal(a, "x");', 'assert.equal(a, "x);'],
		['assert.equal(a, "x");', 'assert.equal(a, "x\ny");'],
	];
	for (const [oldText, newText] of cases) {
		await expectBlock(setup(), "edit", { path: "tests/a.test.mjs", edits: one(oldText, newText) }, JSON.stringify(newText));
	}
});

const numLines = (n, start = 1) => Array.from({ length: n }, (_, i) => String(start + i)).join("\n");

test("R6 block-budget: per-call, cumulative, file count, and many edits", async () => {
	inCwd("tests/a.test.mjs");
	await expectBlock(setup(), "edit", { path: "tests/a.test.mjs", edits: one(numLines(11), numLines(11, 100)) }, "cost 11 in one call");

	const g = setup();
	await expectAllow(g, { path: "tests/a.test.mjs", edits: one(numLines(10), numLines(10, 100)) }, "cost 10 #1");
	await expectAllow(g, { path: "tests/a.test.mjs", edits: one(numLines(10), numLines(10, 200)) }, "cost 10 #2");
	await expectBlock(g, "edit", { path: "tests/a.test.mjs", edits: one("1", "2") }, "cumulative 21");

	const g4 = setup();
	for (const name of ["f1", "f2", "f3", "f4"]) inCwd(`tests/${name}.test.mjs`);
	for (const name of ["f1", "f2", "f3"]) {
		await expectAllow(g4, { path: `tests/${name}.test.mjs`, edits: one("assert.equal(x, true);", "assert.equal(x, false);") }, name);
	}
	await expectBlock(g4, "edit", { path: "tests/f4.test.mjs", edits: one("assert.equal(x, true);", "assert.equal(x, false);") }, "4th file");

	const many = Array.from({ length: 11 }, () => ({ oldText: "1", newText: "2" }));
	await expectBlock(setup(), "edit", { path: "tests/a.test.mjs", edits: many }, "11 edits of 1 line");
});

test("R6 no-env regression: without PI_TASK_EDIT_LIMIT the guard does not block src edits", async () => {
	inCwd("src/a.ts");
	const res = await setup({}).call("edit", { path: "src/a.ts", edits: one("a", "b") });
	assert.equal(res, undefined);
});

test("R7: PI_TASK_EDIT_LIMIT round-trip and strict reading", () => {
	assert.equal(TASK_EDIT_LIMIT_ENV, "PI_TASK_EDIT_LIMIT");
	const base = { depth: 1, bashAllow: [], gitWrite: false, files: [], mustRead: [], mustReport: [] };
	assert.equal(encodeTaskEnv({ ...base, editLimit: "small" })[TASK_EDIT_LIMIT_ENV], "small");
	assert.equal(encodeTaskEnv(base)[TASK_EDIT_LIMIT_ENV], "");
	assert.equal(readTaskEnv(encodeTaskEnv({ ...base, editLimit: "small" })).editLimit, "small");
	assert.equal(readTaskEnv(encodeTaskEnv(base)).editLimit, undefined);
	assert.equal("editLimit" in readTaskEnv(encodeTaskEnv(base)), false);
	for (const v of ["SMALL", "big", ""]) {
		const t = readTaskEnv({ [TASK_EDIT_LIMIT_ENV]: v });
		assert.equal(t.editLimit, undefined, v);
		assert.equal("editLimit" in t, false, v);
	}
	assert.equal("editLimit" in readTaskEnv({}), false);
});

test("R7: existing fields encode exactly as before", () => {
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
	});
});
