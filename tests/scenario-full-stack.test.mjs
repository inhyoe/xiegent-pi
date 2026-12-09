// Use-case scenario R10 (docs/specs/2026-11-22-usecase-scenario-tests-design.md 4).
// 사용자 장면: xiegent를 설치한 사용자가 pi를 열고(확장 6개가 package.json 순서대로 함께 올라간 실제 세션)
//   한국어로 "이 폴더에 뭐가 있는지 보고 짧은 파일 하나를 읽어서 알려 줘"라고 요청 한 번을 보낸다.
//   확장끼리 깨지지 않고, 게이트가 `ls`를 막지 않고, 확장이 몰래 모델 요청을 더 내지 않는지 본다.
// 출처: package.json:17-25(설치 확장 목록), 설계서 R10(R7의 ad38d34 회귀를 한 런에서 잡는다).
//
// Revert proof (design 3.2-4), run by the lead/devops with the product code reverted:
//   ad38d34 (R10-2의 지점, R7과 같은 곳) 역적용 -> 이 시험이 실패해야 한다:
//   "exactly one tool result carries the Korean notice" (actual: 2, expected 1).
//   되돌리면 알림이 도구 결과마다 붙거나 한 번도 붙지 않는다. 리드가 ad38d34를 역적용해 확인한다
//   (tests/scenario-guards.test.mjs 첫머리 주석과 같은 형식). 이 파일은 extensions/를 고치지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

import xiegentCheckpoint from "../extensions/xiegent-checkpoint/index.ts";
import xiegentGuard from "../extensions/xiegent-guard/index.ts";
import xiegentMemory from "../extensions/xiegent-memory/group.ts";
import xiegentReview from "../extensions/xiegent-review/index.ts";
import xiegentTask from "../extensions/xiegent-task/index.ts";
import xiegentUx from "../extensions/xiegent-ux/index.ts";
import { createScenario } from "./helpers/scenario-session.mjs";
import { tmpDir } from "./tmp.mjs";

// The six entries package.json ships, in its order: the same set a user install loads.
const INSTALLED_FACTORIES = [xiegentTask, xiegentReview, xiegentMemory, xiegentUx, xiegentGuard, xiegentCheckpoint];

// Both tool results must be English prose for replycheck to consider them (40+ latin letters, under 30% hangul):
// extensionless file names keep their letters, while `stripForLangCheck` drops paths and names with an extension, so
// an `ls` of `*.md` files would never qualify. That makes the revert proof visible: with the notice re-armed per
// model request (the pre-ad38d34 wiring) both tool results carry the Korean notice, i.e. 2 instead of 1.
const FILES = ["workspace-index-notes", "handover-summary-report", "release-checklist-draft"];
const SHORT_FILE = "handover-summary-report";
const SHORT_FILE_TEXT =
	"Handover summary: the release checklist still needs a final review of the migration notes before it ships.";
// The strings the user sees, spelled out here on purpose: importing GATE_HINT_CUSTOM_TYPE/KOREAN_NOTICE from the
// product modules would make a reverted fix fail this scene with an import error instead of a behavior assertion.
const GATE_HINT_CUSTOM_TYPE = "xiegent-gate-hint";
const GATE_HINT_MARK = "Before a gate step (parallel_plan, verdict, saving a retro), bash runs only when every part is a known read";
const KOREAN_NOTICE_MARK = "[xiegent-replycheck] Write your next visible text to the user in Korean";

const FINAL_ANSWER = "폴더에는 메모와 인수인계 요약, 릴리스 체크리스트 세 파일이 있고, 인수인계 요약을 읽었습니다.";

/**
 * Extension-runner error events that are not an extension failing. `register_mcp_server` is the runner noting that
 * nobody in this session connects the MCP servers xiegent-task registers (context7, grep_app, codegraph): the real
 * pi host does that itself, while this scene loads only the six xiegent extensions. Not an extension-to-extension
 * failure, so it is not what R10-3 counts.
 */
const NOT_AN_EXTENSION_FAILURE = new Set(["register_mcp_server"]);

/** An extension-runner error as the assertion message shows it (path, event and message). */
function describeError(error) {
	if (!error || typeof error !== "object") return String(error);
	return { extensionPath: error.extensionPath, event: error.event, error: String(error.error ?? error.message ?? error) };
}

/**
 * The environment a real install runs with: a lead session (no PI_TASK_* child contract) and no
 * XIEGENT_*=off switch. tests/hermetic-env.mjs sets XIEGENT_BRIEF_GUARD=off as a test
 * default, so that is cleared too: a user's install runs with the gates on, and this scene calls neither
 * the task tool nor an implementer dispatch, so nothing is made easier. XIEGENT_MEMORY_HOME and XIEGENT_TEST_*
 * stay: they are the isolation values that keep the scene off the real home (hermetic-env.mjs:15-28).
 */
function realInstallEnv() {
	const env = {};
	for (const key of Object.keys(process.env)) {
		if (/^PI_TASK_/.test(key)) env[key] = undefined;
		else if (/^XIEGENT_/.test(key) && !/^XIEGENT_(MEMORY_HOME|TEST_)/.test(key)) env[key] = undefined;
	}
	return env;
}

test("R10 6개 확장을 함께 올린 실제 세션에서 한국어 요청 한 번이 끝까지 돌고 숨은 모델 요청이 없다", async () => {
	const cwd = tmpDir("xg-scenario-r10-");
	for (const name of FILES) fs.writeFileSync(path.join(cwd, name), `note for ${name}\nsecond line\n`);
	const shortFile = path.join(cwd, SHORT_FILE);
	fs.writeFileSync(shortFile, `${SHORT_FILE_TEXT}\n`);

	// The script: one Korean request -> faux bash `ls` -> faux read (short file) -> Korean final answer.
	const s = await createScenario({
		cwd,
		env: realInstallEnv(),
		factories: INSTALLED_FACTORIES,
		tools: ["bash", "read"],
		responses: [
			fauxAssistantMessage([fauxToolCall("bash", { command: "ls" })]),
			fauxAssistantMessage([fauxToolCall("read", { path: shortFile })]),
			fauxAssistantMessage(FINAL_ANSWER),
		],
	});
	try {
		await s.prompt("이 폴더에 뭐가 있는지 보고 짧은 파일 하나를 읽어서 알려 줘.");

		const results = s.toolResultTexts();
		const notifies = s.ui.notifies.map((n) => `${n.type}: ${n.message}`);
		const context = `tools=${JSON.stringify(results)} notifies=${JSON.stringify(notifies)} errors=${JSON.stringify(s.errors.map(describeError))}`;

		// R10-3: the full stack runs both calls itself; no extension error and no error-level notify.
		assert.equal(results.length, 2, `both scripted tool calls must have a tool result: ${context}`);
		assert.match(results[0], /release-checklist-draft/, `bash \`ls\` must execute in the session cwd: ${context}`);
		assert.match(results[1], /Handover summary/, `the read must return the short file's content: ${context}`);
		assert.doesNotMatch(results[0], /blocked/i, `bash \`ls\` must not be blocked by the gates: ${context}`);
		assert.deepEqual(
			s.errors.map(describeError).filter((error) => !NOT_AN_EXTENSION_FAILURE.has(error.event)),
			[],
			`no extension may fail its handler in the full stack: ${context}`,
		);
		assert.deepEqual(
			s.ui.notifies.filter((n) => n.type === "error").map((n) => n.message),
			[],
			`no extension may raise an error notify in the full stack: ${context}`,
		);

		// R10-1: the run ends on the script's last answer and costs exactly the scripted 3 model requests
		// (a 4th would be a hidden request from an extension; the faux queue is deliberately exact).
		assert.equal(s.callCount(), 3, `the run must cost exactly the 3 scripted model requests: ${context}`);
		assert.equal(s.lastAssistantText(), FINAL_ANSWER, `the last assistant text must be the scripted final answer: ${context}`);

		// R10-2: one Korean notice for the run, one gate hint for the one user request.
		const noticed = results.filter((text) => text.includes(KOREAN_NOTICE_MARK));
		assert.equal(noticed.length, 1, `exactly one tool result carries the Korean notice: ${context}`);
		assert.match(noticed[0], /\bKorean\b/);
		const hints = s.customMessages(GATE_HINT_CUSTOM_TYPE);
		assert.equal(hints.length, 1, `one gate hint for one user request: ${context}`);
		assert.ok(
			String(hints[0].content).includes(GATE_HINT_MARK),
			`the gate hint must still carry its reminder text: ${JSON.stringify(hints[0].content)}`,
		);
	} finally {
		s.dispose();
	}
});
