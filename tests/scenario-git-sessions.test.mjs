// Use-case scenarios R4, R5, R6 (docs/specs/2026-11-22-usecase-scenario-tests-design.md 4).
// Each scenario runs a REAL pi session with the REAL extension factory and a scripted faux model, and
// judges the result by what the user sees: the `xiegent-git-drift` status line (the git badge), the
// extension widget, and the records the product itself keeps.
//
// R4 (#176, 7c5cbb0): 실제 `node_modules/`가 있는 저장소는 다른 변경이 없으면 미커밋으로 세지 않고,
//    진짜 미커밋 파일이 있으면 센다.
// R5 (#189, 5c2104c): 앞 세션이 남긴 자동 리뷰 루프 기록이 같은 프로세스의 새 세션 표시에 이어지지 않는다.
// R6 (#177, 0b6ecce): 세션 중 커밋하고 /reload 하면 배지가 새 상태가 되고, 변경 없이 /reload 하면 그대로다.
//
// Revert proof (design 3.2-4), run by the lead/devops with the product code reverted:
//   R4: revert 7c5cbb0 (extensions/shared/git-lifecycle.ts: countStatusEntries' excludeNodeModules and
//       detectGitDrift's `nm === "real"` branch) -> R4-1 fails "a plain node_modules folder is not
//       uncommitted work" (actual badge "git: 미커밋 wt 1", expected undefined). Measured 2026-11-22 in a
//       separate proof worktree: the full reverse patch fails R4-1 and R4-3 (the linked install folder) alike.
//   R5: remove the dropLoopsWithoutTask(...) call at extensions/xiegent-task/index.ts:1733 (its body is
//       auto-review.ts:320) -> R5-1 fails "the earlier session's loop record must be gone after the new
//       session starts" (actual: loops still holds t1).
//   R6: revert 0b6ecce's same-session /reload branch in extensions/xiegent-ux/git-lifecycle/index.ts
//       (reapply the cached badge + startScan) -> R6-1 fails "the committed file must leave the badge"
//       (actual: the cached "git: 미커밋 wt 1" is still the last status after /reload).
//
// The status key and the badge/reason words are written as literals on purpose: importing a constant the
// fixing commits added or exported would turn the revert proof into an import error instead of a
// behavioural failure. The factories themselves are imported unchanged.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { fauxAssistantMessage } from "@earendil-works/pi-ai";

import xiegentGitLifecycle from "../extensions/xiegent-ux/git-lifecycle/index.ts";
import xiegentTask from "../extensions/xiegent-task/index.ts";
import { getGitLifecycleState } from "../extensions/shared/git-lifecycle.ts";
import { AUTO_REVIEW_STATE_KEY, getAutoReviewState, openLoop, setLoopPhase } from "../extensions/xiegent-task/auto-review.ts";
import { createScenario } from "./helpers/scenario-session.mjs";
import { tmpDir } from "./tmp.mjs";

/** `DRIFT_STATUS_KEY` (extensions/shared/git-lifecycle.ts:26), as a literal — see the header. */
const DRIFT_KEY = "xiegent-git-drift";
/** The drift reason word for uncommitted files (composeDriftSnapshot). */
const DIRTY = "미커밋";

const tmpRoot = tmpDir("xg-scenario-git-");
let seq = 0;

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}

/**
 * A real repository committed to a clean state, with `refs/remotes/origin/main` set to HEAD so the badge
 * has nothing to report at all (no unpushed commits) unless the scene adds something.
 * `nodeModulesFiles > 0` puts a real `node_modules/` folder with that many untracked files in it.
 */
function makeRepo({ nodeModulesFiles = 0, ignoreNodeModules = false } = {}) {
	const dir = path.join(tmpRoot, `repo${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	const root = fs.realpathSync.native(dir);
	git(root, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(root, "app.txt"), "app\n");
	if (ignoreNodeModules) fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "base");
	git(root, "update-ref", "refs/remotes/origin/main", git(root, "rev-parse", "HEAD"));
	if (nodeModulesFiles > 0) {
		fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
		for (let i = 0; i < nodeModulesFiles; i++) fs.writeFileSync(path.join(root, "node_modules", "pkg", `f${i}.js`), "module.exports = 1;\n");
	}
	return root;
}

/** Windows makes a directory link as a junction (no admin needed), POSIX as a symlink. */
function makeDirLink(target, linkPath) {
	if (process.platform === "win32") fs.symlinkSync(target, linkPath, "junction");
	else fs.symlinkSync(target, linkPath, "dir");
}

/** POSIX directory links are removed with unlink; a junction is removed the same way. */
function removeDirLink(linkPath) {
	const st = fs.lstatSync(linkPath);
	if (st.isSymbolicLink()) fs.unlinkSync(linkPath);
	else fs.rmSync(linkPath, { recursive: true, force: true });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The badge is computed by a background scan (`startScan` stores its promise on the shared
 * git-lifecycle state), so scene judgements wait for it instead of sleeping a fixed time. Retries while a
 * newer scan replaces the one we were waiting for (a /reload starts a fresh scan).
 */
async function scanSettled(timeoutMs = 20_000) {
	const state = getGitLifecycleState();
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const inFlight = state.inFlight;
		if (inFlight) {
			await Promise.resolve(inFlight).catch(() => undefined);
			if (state.inFlight === inFlight) return true;
		} else await sleep(20);
	}
	return false;
}

/** The user-visible git badge: the text of the last status written under the drift key. */
function badge(ui) {
	for (let i = ui.statuses.length - 1; i >= 0; i--) {
		if (ui.statuses[i].key === DRIFT_KEY) return ui.statuses[i].text;
	}
	return undefined;
}

/** The last drift line of every widget the extension drew (the reviewer rows live in the same widget). */
function widgetLines(ui) {
	return ui.widgets.flatMap((w) => w.lines ?? []).map((l) => String(l));
}

test("R4-1 커밋이 끝난 저장소에 실제 node_modules 폴더만 있으면 git 배지에 미커밋이 없다", async () => {
	const root = makeRepo({ nodeModulesFiles: 3 });
	// The user's own `git status` agrees with the expectation: only the untracked install folder.
	assert.match(git(root, "status", "--porcelain", "--untracked-files=all"), /^\?\? node_modules\//m, "the scene needs a real untracked node_modules folder");
	const s = await createScenario({
		cwd: root,
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentGitLifecycle],
		tools: [],
		responses: [fauxAssistantMessage("nothing to do")],
	});
	try {
		assert.equal(await scanSettled(), true, "the drift scan must have finished before the badge is judged");
		const text = badge(s.ui);
		assert.doesNotMatch(String(text ?? ""), new RegExp(DIRTY), `a plain node_modules folder is not uncommitted work: ${text}`);
		// The positive control is R4-2: the same repository shape plus one real file does put the badge up.
		assert.equal(text, undefined, `a repository with nothing to report shows no badge at all: ${text}`);
	} finally {
		s.dispose();
	}
});

test("R4-2 같은 저장소에 커밋 안 한 파일 1개를 더하면 배지에 미커밋 1이 보인다", async () => {
	const root = makeRepo({ nodeModulesFiles: 3 });
	fs.writeFileSync(path.join(root, "leftover.txt"), "not committed\n");
	const s = await createScenario({
		cwd: root,
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentGitLifecycle],
		tools: [],
		responses: [fauxAssistantMessage("nothing to do")],
	});
	try {
		assert.equal(await scanSettled(), true, "the drift scan must have finished before the badge is judged");
		assert.equal(badge(s.ui), `git: ${DIRTY} wt 1`, "one uncommitted file must be what the badge counts");
	} finally {
		s.dispose();
	}
});

test("R4-3 연결 작업 폴더의 node_modules가 링크여도 배지에 미커밋이 없다", async (t) => {
	const root = makeRepo();
	const installDir = path.join(tmpRoot, `install${++seq}`);
	fs.mkdirSync(path.join(installDir, "pkg"), { recursive: true });
	fs.writeFileSync(path.join(installDir, "pkg", "index.js"), "module.exports = 1;\n");
	const wtDir = path.join(tmpRoot, `wt${++seq}`);
	git(root, "worktree", "add", "-q", "-b", "scene-r4-3", wtDir, "HEAD");
	const wt = fs.realpathSync.native(wtDir);
	const link = path.join(wt, "node_modules");
	try {
		makeDirLink(installDir, link);
	} catch (error) {
		t.skip(`this OS cannot create a directory link without extra rights (${error.code ?? error.message})`);
		return;
	}
	// Registered right after the link exists, so a failing createScenario below cannot leave it behind.
	t.after(() => {
		try {
			removeDirLink(link);
		} catch {
			/* already gone with the temp root */
		}
	});
	assert.equal(fs.lstatSync(link).isSymbolicLink(), true, "the linked install folder is a link, not a copy");
	const s = await createScenario({
		cwd: wt,
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentGitLifecycle],
		tools: [],
		responses: [fauxAssistantMessage("nothing to do")],
	});
	try {
		assert.equal(await scanSettled(), true, "the drift scan must have finished before the badge is judged");
		assert.equal(fs.existsSync(path.join(wt, "app.txt")), true, "the linked worktree must survive the session's lease/reap");
		const text = badge(s.ui);
		assert.doesNotMatch(String(text ?? ""), new RegExp(DIRTY), `a linked node_modules is not uncommitted work: ${text}`);
	} finally {
		s.dispose();
	}
});

test("R6-1 미커밋 1건으로 시작한 세션에서 그 파일을 커밋하고 /reload 하면 배지의 미커밋이 사라진다", async () => {
	const root = makeRepo();
	const dirty = path.join(root, "pending.txt");
	fs.writeFileSync(dirty, "work in progress\n");
	const s = await createScenario({
		cwd: root,
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentGitLifecycle],
		tools: [],
		responses: [fauxAssistantMessage("nothing to do")],
	});
	try {
		assert.equal(await scanSettled(), true, "the drift scan must have finished before the badge is judged");
		assert.equal(badge(s.ui), `git: ${DIRTY} wt 1`, "the scene starts with the uncommitted file on the badge");
		const before = s.ui.statuses.length;
		// The user commits the file in the running session, then asks for /reload.
		git(root, "add", "-A");
		git(root, "commit", "-q", "-m", "commit the pending file");
		await s.reload();
		assert.equal(await scanSettled(), true, "the /reload scan must have finished before the badge is judged");
		const after = s.ui.statuses.slice(before);
		assert.ok(after.length > 0, "the reloaded session must write the badge again");
		const text = badge(s.ui);
		assert.doesNotMatch(String(text ?? ""), new RegExp(DIRTY), `the committed file must leave the badge: ${text} (statuses after reload: ${JSON.stringify(after)})`);
	} finally {
		s.dispose();
	}
});

test("R6-2 변경 없이 /reload 하면 배지가 그대로다(없던 미커밋이 생기지 않는다)", async () => {
	const root = makeRepo();
	fs.writeFileSync(path.join(root, "pending.txt"), "still uncommitted\n");
	const s = await createScenario({
		cwd: root,
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentGitLifecycle],
		tools: [],
		responses: [fauxAssistantMessage("nothing to do")],
	});
	try {
		assert.equal(await scanSettled(), true, "the drift scan must have finished before the badge is judged");
		const before = badge(s.ui);
		assert.equal(before, `git: ${DIRTY} wt 1`, "the scene starts with the uncommitted file on the badge");
		await s.reload();
		assert.equal(await scanSettled(), true, "the /reload scan must have finished before the badge is judged");
		assert.equal(badge(s.ui), before, "a reload with no change must not change the badge");
	} finally {
		s.dispose();
	}
});

test("R5-1 앞 세션의 루프 기록이 남아 있어도 같은 프로세스의 새 세션 표시에 그 리뷰어 줄이 없다", async (t) => {
	// Cleared even when an assertion or createScenario throws before the inner finally is reached.
	t.after(() => {
		delete globalThis[AUTO_REVIEW_STATE_KEY];
	});
	// The record is created through the product's own writer (openLoop + setLoopPhase, the path an
	// implementer start takes) and left on the globalThis auto-review state the way it survives a session.
	const firstCwd = tmpDir("xg-scenario-r5-first-");
	const first = await createScenario({
		cwd: firstCwd,
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentTask],
		tools: [],
		responses: [fauxAssistantMessage("first session")],
	});
	try {
		await first.prompt("첫 세션 요청");
	} finally {
		first.dispose();
	}
	const stale = openLoop(
		{
			implId: "t1",
			implTarget: "agent:backend",
			cwd: firstCwd,
			cwdReal: firstCwd,
			worktree: undefined,
			effectiveContract: "contract",
			allowedFiles: ["app.ts"],
			scope: undefined,
			checks: [],
			startFingerprint: "f".repeat(40),
			routeClassified: false,
			routeDecision: null,
			implResumeKey: undefined,
			implSpec: undefined,
		},
		Date.now(),
	);
	stale.revId = "t2"; // the hidden reviewer the earlier session paired with t1
	setLoopPhase(stale, "reviewing", Date.now());
	assert.equal(getAutoReviewState().loops.has("t1"), true, "the earlier session left its loop record behind");

	// The same process opens a NEW session: the registry numbers its tasks from t1 again, so a record left
	// behind would be drawn as that new task's "↳ reviewer" row.
	const second = await createScenario({
		cwd: tmpDir("xg-scenario-r5-second-"),
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentTask],
		tools: [],
		responses: [fauxAssistantMessage("second session")],
		sessionStartEvent: { type: "session_start", reason: "new" },
	});
	try {
		await second.prompt("새 세션 요청");
		assert.equal(second.lastAssistantText(), "second session", "the new session must have run its script to the end");
		// The user-visible side first: the extension mounts its status widget as a component
		// (setWidget(WIDGET_KEY, (tui, theme) => ({ render })) ), which the recording UI keeps as
		// "[component]", so a reviewer row cannot show up as a recorded line here. This assertion still
		// catches a widget that carries rows as plain lines; the deciding judgement below is the record list
		// (design 4 R5: "표시를 못 잡으면 루프 기록 목록으로 판정하고 그 이유를 주석에 쓴다").
		const reviewerRows = widgetLines(second.ui).filter((line) => line.includes("reviewer") || line.includes("↳"));
		assert.deepEqual(reviewerRows, [], `the new session must not show the earlier session's reviewer row: ${JSON.stringify(reviewerRows)}`);
		// A reviewer row is drawn only for a task of the running session, and this scene has no child task
		// (that needs a child pi process), so the record list is the reachable half of the same judgement:
		// while the record stays, the row appears as soon as a same-numbered task of the new session runs.
		assert.equal(getAutoReviewState().loops.has("t1"), false, "the earlier session's loop record must be gone after the new session starts");
	} finally {
		second.dispose();
	}
});
