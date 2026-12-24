// 2026-12-07 사용자 결정: 리뷰 1라운드·리뷰어 직접 수정. 리뷰어 편집 제한 가드(R6, 예전 limited-edit-guard)는 지워졌다.
// 잡는 것: registerChildGuards가 PI_TASK_EDIT_LIMIT=small 환경에서 저장소 안 모든 파일의 edit·write는 막지 않고,
// 저장소 밖과 .git·.xiegent·.pi 조각은 막는다(registerReviewerPathGuard). PI_TASK_EDIT_LIMIT env 계약(R7)은 그대로다.
// 놓치는 것: 실제 edit 도구 실행과 부모 쪽 spec 주입(reviewer-edit-gating 몫).
// 심볼릭 링크 탈출은 링크를 만들 권한이 없으면(Windows EPERM) 그 시험만 건너뛴다.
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
	TASK_TEMP_FILES_ENV,
} from "../extensions/shared/task-env.ts";
import { tmpDir } from "./tmp.mjs";

const root = tmpDir("xg-direct-edit-");
const base = fs.realpathSync.native(root);
// The reviewed repository: a folder with a .git entry; the reviewer may also run from a subfolder of it.
const cwd = path.join(base, "repo");
const subCwd = path.join(cwd, "packages", "api");
fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
fs.mkdirSync(subCwd, { recursive: true });
fs.mkdirSync(path.join(base, "outside"), { recursive: true });
fs.writeFileSync(path.join(base, "outside", "x.txt"), "x\n");

function inCwd(rel, content = "x\n") {
	const p = path.join(cwd, rel);
	fs.mkdirSync(path.dirname(p), { recursive: true });
	fs.writeFileSync(p, content);
}

function setup(env, runCwd = cwd) {
	const handlers = {};
	registerChildGuards({ on: (ev, fn) => ((handlers[ev] ??= []).push(fn)) }, env);
	let n = 0;
	return async (toolName, input) => {
		const id = `c${++n}`;
		let res;
		for (const h of handlers.tool_call ?? []) {
			res = await h({ toolName, toolCallId: id, input }, { cwd: runCwd });
			if (res?.block) break;
		}
		if (!res?.block) for (const h of handlers.tool_result ?? []) h({ toolCallId: id });
		return res;
	};
}

test("a reviewer child (PI_TASK_EDIT_LIMIT=small) is not blocked on edit or write of non-test files", async () => {
	inCwd("src/a.ts");
	inCwd("docs/x.md");
	inCwd("package.json", "{}\n");
	const call = setup({ PI_TASK_EDIT_LIMIT: "small" });
	const edits = [{ oldText: "x", newText: "y" }];
	assert.equal(await call("edit", { path: "src/a.ts", edits }), undefined, "product source edit");
	assert.equal(await call("edit", { path: "docs/x.md", edits }), undefined, "markdown edit");
	assert.equal(await call("write", { path: "package.json", content: "{}\n" }), undefined, "write over an existing file");
	assert.equal(await call("write", { path: "src/new.ts", content: "export {};\n" }), undefined, "write of a new file");
	// More than the old budget (3 files, 10 changed lines): nothing is counted any more.
	for (const name of ["f1", "f2", "f3", "f4"]) inCwd(`src/${name}.ts`);
	for (const name of ["f1", "f2", "f3", "f4"]) {
		const many = Array.from({ length: 11 }, () => ({ oldText: "x", newText: "y" }));
		assert.equal(await call("edit", { path: `src/${name}.ts`, edits: many }), undefined, name);
	}
});

// 2026-12-07 user decision (security review): the reviewer edits any file inside its repository, nothing outside it,
// and never .git (hooks), .xiegent (push-verify list) or .pi (extensions, agent definitions).
test("reviewer path guard: blocks outside the repository and .git/.xiegent/.pi, allows ordinary files and new files", async () => {
	inCwd("src/a.ts");
	const call = setup({ PI_TASK_EDIT_LIMIT: "small" });
	const edits = [{ oldText: "x", newText: "y" }];
	const blockedBy = async (tool, p, reasonPattern) => {
		const input = tool === "edit" ? { path: p, edits } : { path: p, content: "x\n" };
		const res = await call(tool, input);
		assert.equal(res?.block, true, `${tool} ${p} is blocked`);
		assert.match(res.reason, reasonPattern, `${tool} ${p}`);
	};
	const outside = /outside the repository/;
	const denied = /\.git, \.xiegent or \.pi/;

	// outside the repository
	await blockedBy("edit", path.join(base, "outside", "x.txt"), outside);
	await blockedBy("write", path.join(base, "outside", "new.txt"), outside);
	await blockedBy("edit", "../outside/x.txt", outside);
	await blockedBy("write", "../../escape.txt", outside);
	await blockedBy("write", "src/../../outside/y.txt", outside);
	await blockedBy("write", cwd, outside); // the repository root itself is a folder, not a file
	// denied path segments inside the repository, existing or new
	await blockedBy("write", ".git/hooks/pre-push", denied);
	await blockedBy("write", ".xiegent/verify.json", denied);
	await blockedBy("write", ".pi/x", denied);
	await blockedBy("write", "packages/api/.pi/agents/reviewer.md", denied);
	await blockedBy("edit", path.join(cwd, ".git", "config"), denied);
	if (process.platform === "win32" || process.platform === "darwin") await blockedBy("write", ".GIT/x", denied);
	// malformed input
	assert.equal((await call("write", { content: "x" }))?.block, true, "missing path");
	assert.equal((await call("edit", { path: "", edits }))?.block, true, "empty path");

	// allowed: ordinary files, new files in new folders, files named like the denied segments
	assert.equal(await call("edit", { path: "src/a.ts", edits }), undefined, "existing file");
	assert.equal(await call("write", { path: "src/deep/new/b.ts", content: "x\n" }), undefined, "new file in new folders");
	assert.equal(await call("write", { path: path.join(cwd, "README.md"), content: "x\n" }), undefined, "absolute path inside");
	assert.equal(await call("write", { path: ".gitignore", content: "x\n" }), undefined, ".gitignore is not .git");
	assert.equal(await call("write", { path: ".github/ci.yml", content: "x\n" }), undefined, ".github is not .git");

	// a reviewer started in a subfolder may still fix files elsewhere in the same repository, not outside it
	const fromSub = setup({ PI_TASK_EDIT_LIMIT: "small" }, subCwd);
	assert.equal(await fromSub("write", { path: "../../README.md", content: "x\n" }), undefined, "repository root file from a subfolder");
	assert.equal((await fromSub("write", { path: "../../../outside/x.txt", content: "x\n" }))?.block, true, "outside from a subfolder");
	assert.equal((await fromSub("write", { path: "../../.git/hooks/x", content: "x\n" }))?.block, true, ".git from a subfolder");

	// non-reviewer children are not touched by this guard
	assert.equal(await setup({})("write", { path: "../outside/x.txt", content: "x\n" }), undefined, "no PI_TASK_EDIT_LIMIT: no guard");
});

// Review note (2026-12-07): a link inside the repository that points outside must not carry a write out, whether its
// target exists (realpath resolves it outside) or not (a dangling link: realpath fails, lstat finds the link).
test("reviewer path guard: links that point outside the repository are blocked, live or dangling", async (t) => {
	const live = path.join(cwd, "link-live");
	const dangling = path.join(cwd, "link-dangling");
	try {
		fs.symlinkSync(path.join(base, "outside"), live, "dir");
		fs.symlinkSync(path.join(base, "outside", "missing-dir"), dangling, "dir");
	} catch (e) {
		if (e?.code === "EPERM" || e?.code === "EACCES") return t.skip("creating symlinks needs a privilege here");
		throw e;
	}
	const call = setup({ PI_TASK_EDIT_LIMIT: "small" });
	const live1 = await call("write", { path: "link-live/new.txt", content: "x\n" });
	assert.equal(live1?.block, true, "write through a live link to outside");
	assert.match(live1.reason, /outside the repository/);
	const dang = await call("write", { path: "link-dangling/new.txt", content: "x\n" });
	assert.equal(dang?.block, true, "write through a dangling link");
	assert.match(dang.reason, /link whose target is missing/);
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
		[TASK_TEMP_FILES_ENV]: "",
	});
});
