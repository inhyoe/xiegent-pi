// Use-case scenarios R7, R8, R9 (docs/specs/2026-11-22-usecase-scenario-tests-design.md 4).
// Each scenario runs a REAL pi session with the REAL extension factory and a scripted faux model, and
// judges the result by what the user sees: the tool result texts and the warning notifies.
//
// R7 (#211, ad38d34): 한 런에 도구를 여러 번 불러도 한국어 알림은 한 번만, 다음 요청에서 다시 한 번.
// R8 (#180, 1b3db60): 모델 글이 영어로 흘렀으면 다음 도구 결과에 경고가 한 번, 한국어 글이면 없음.
// R9 (fc19157): 메모리 실패 기록은 실패마다 한 번 경고하고 /reload·새 세션에서는 반복하지 않는다.
//
// Revert proof (design 3.2-4, verified 2026-11-22 in proof worktree by devops):
//   R7: full revert of ad38d34 -> R7-1 and R7-2 fail
//       "one KOREAN_NOTICE per run, not one per tool result".
//   R8: 1b3db60 conflicts with later commits; manual revert removing `drifted = true;` in
//       replycheck/index.ts `message_end` -> R8-1 fails "exactly one drift notice in the tool result".
//   R9: fc19157 conflicts with later commits; manual revert removing the `recordSeenFailureKeys(` call
//       in xiegent-memory/index.ts -> R9-1 fails "the shown failure is recorded next to the logs",
//       R9-2 fails "a reload must not repeat the same failure warning" (R9-3 still passes: a new failure
//       line warns either way).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

import xiegentReplycheck from "../extensions/xiegent-review/replycheck/index.ts";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { createScenario } from "./helpers/scenario-session.mjs";
import { tmpDir } from "./tmp.mjs";

// The notice texts and the seen-file name are written out here instead of imported: the fix commits under
// revert proof (ad38d34, 1b3db60, fc19157) may have added or moved these exports, and a reverted export
// would fail this file at import time with a SyntaxError instead of failing a behavioral assertion.
const KOREAN_NOTICE = "[xiegent-replycheck] Write your next visible text to the user in Korean";
const KOREAN_DRIFT_NOTICE = "Your last visible text was in English. Reply to the user in Korean";
const FAILURE_NOTICE_SEEN_FILE = "memory-failure-notice-seen.json";

/** Enough English prose for replycheck to call a tool result "mostly English" (>=40 letters, <30% Hangul). */
const ENGLISH = "Here is a summary of the work done in this session. All existing tests still pass without any change.";
const KOREAN = "작업이 모두 완료되었습니다. 기존 테스트를 전부 실행했고 모두 통과했습니다. 남은 정리는 다음 요청에서 이어서 하겠습니다.";

/** A bash call whose stdout is English prose, so the tool result is what KOREAN_NOTICE is about. */
function bashCall(id) {
	return fauxAssistantMessage([fauxToolCall("bash", { command: `echo "${ENGLISH}"` }, { id })]);
}

const count = (texts, needle) => texts.filter((t) => t.includes(needle)).length;
const warnings = (s) => s.ui.notifies.filter((n) => n.type === "warning");

test("R7-1 한국어 요청 1번에 도구를 3번 부르면 KOREAN_NOTICE는 그 런의 도구 결과 1개에만 붙는다", async () => {
	const s = await createScenario({
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentReplycheck],
		tools: ["bash"],
		responses: [bashCall("r7-1"), bashCall("r7-2"), bashCall("r7-3"), fauxAssistantMessage(KOREAN)],
	});
	try {
		await s.prompt("상태를 세 번 확인해라");
		assert.equal(s.callCount(), 4, "three tool calls then the final answer: the script ran to its end");
		assert.equal(s.lastAssistantText(), KOREAN);
		const results = s.toolResultTexts();
		assert.equal(results.length, 3, `three tool results in the run: ${JSON.stringify(results)}`);
		assert.equal(count(results, ENGLISH), 3, "all three results carry the English text the notice is about");
		assert.equal(count(results, KOREAN_NOTICE), 1, `one KOREAN_NOTICE per run, not one per tool result: ${results.map((r) => r.includes(KOREAN_NOTICE))}`);
		assert.match(KOREAN_NOTICE, /\bKorean\b/);
	} finally {
		s.dispose();
	}
});

test("R7-2 이어서 두 번째 요청(도구 2번)을 보내면 그 런에도 KOREAN_NOTICE가 정확히 1개다", async () => {
	const s = await createScenario({
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentReplycheck],
		tools: ["bash"],
		responses: [
			bashCall("r7-4"),
			bashCall("r7-5"),
			bashCall("r7-6"),
			fauxAssistantMessage(KOREAN),
			bashCall("r7-7"),
			bashCall("r7-8"),
			fauxAssistantMessage(KOREAN),
		],
	});
	try {
		await s.prompt("상태를 세 번 확인해라");
		const firstRun = s.toolResultTexts();
		assert.equal(count(firstRun, KOREAN_NOTICE), 1, "the first run gets its one notice");
		await s.prompt("두 번 더 확인해라");
		assert.equal(s.callCount(), 7, "the second run made its two tool calls and the final answer");
		assert.equal(s.lastAssistantText(), KOREAN);
		const secondRun = s.toolResultTexts().slice(firstRun.length);
		assert.equal(secondRun.length, 2, `only the second run's two tool results: ${JSON.stringify(secondRun)}`);
		assert.equal(count(secondRun, KOREAN_NOTICE), 1, `the next run's notice comes back after agent_start reset it: ${secondRun.map((r) => r.includes(KOREAN_NOTICE))}`);
		assert.equal(count(s.toolResultTexts(), KOREAN_NOTICE), 2, "one notice per run across both runs");
	} finally {
		s.dispose();
	}
});

test("R7-3 사용자가 영어로 답하라고 했으면 영어 도구 결과에도 KOREAN_NOTICE가 없다", async () => {
	// replycheck's other no-notice condition is a child session, where the factory registers no handler at
	// all (index.ts's taskDepth guard); the in-run condition, the user's explicit other-language request, is this.
	const s = await createScenario({
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentReplycheck],
		tools: ["bash"],
		responses: [bashCall("r7-9"), bashCall("r7-10"), bashCall("r7-11"), fauxAssistantMessage("All three checks finished.")],
	});
	try {
		await s.prompt("Answer in English please: check the state three times");
		assert.equal(s.callCount(), 4, "the script ran to its end");
		const results = s.toolResultTexts();
		assert.equal(results.length, 3, `three tool results: ${JSON.stringify(results)}`);
		assert.equal(count(results, KOREAN_NOTICE), 0, "an explicit other-language request must not get the Korean notice");
	} finally {
		s.dispose();
	}
});

test("R8-1 영어 문장 뒤 도구를 부르면 그 도구 결과에 KOREAN_DRIFT_NOTICE가 1번 있다", async () => {
	// The tool result itself is short ASCII ("ok"), so any drift notice can only come from the English line.
	const drifting = fauxAssistantMessage([{ type: "text", text: ENGLISH }, fauxToolCall("bash", { command: 'echo "ok"' }, { id: "r8-1" })]);
	const s = await createScenario({
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentReplycheck],
		tools: ["bash"],
		responses: [drifting, fauxAssistantMessage(KOREAN)],
	});
	try {
		await s.prompt("상태를 확인해라");
		assert.equal(s.callCount(), 2, "one tool call then the final answer: the script ran to its end");
		assert.equal(s.lastAssistantText(), KOREAN);
		const [result] = s.toolResultTexts();
		assert.equal(result.split(KOREAN_DRIFT_NOTICE).length - 1, 1, `exactly one drift notice in the tool result: ${result}`);
		assert.match(KOREAN_DRIFT_NOTICE, /\bKorean\b/);
	} finally {
		s.dispose();
	}
});

test("R8-2 한국어 문장(코드·경로 섞임) 뒤 도구를 부르면 KOREAN_DRIFT_NOTICE가 없다", async () => {
	const koreanLine =
		"경로 extensions/xiegent-review/replycheck/index.ts 의 배선을 확인했고 `npm run typecheck` 도 통과했다. 다음으로 남은 정리를 이어서 진행한다.";
	const s = await createScenario({
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentReplycheck],
		tools: ["bash"],
		responses: [
			fauxAssistantMessage([{ type: "text", text: koreanLine }, fauxToolCall("bash", { command: 'echo "ok"' }, { id: "r8-2" })]),
			fauxAssistantMessage(KOREAN),
		],
	});
	try {
		await s.prompt("상태를 확인해라");
		assert.equal(s.callCount(), 2, "one tool call then the final answer");
		assert.equal(s.lastAssistantText(), KOREAN);
		const results = s.toolResultTexts();
		assert.equal(results.length, 1, `one tool result: ${JSON.stringify(results)}`);
		assert.equal(count(results, KOREAN_DRIFT_NOTICE), 0, `a Korean assistant line must not warn: ${results[0]}`);
	} finally {
		s.dispose();
	}
});

// ---- R9: the memory failure notice
//
// The logs live next to the memory home (`path.dirname(home)`, xiegent-memory/index.ts:399), and the
// seen-keys file next to them (failure-notice.ts:25): a fresh temp root per scene keeps one scene's
// seen keys and logs out of the next.
const FAIL = JSON.stringify({ t: "2026-11-05T14:03:03.109Z", trigger: "auto", proposals: [], applied: 0, error: "ENAMETOOLONG: name too long, uv_spawn" });

/** A fresh memory root: the home for XIEGENT_MEMORY_HOME plus the log and seen-file paths the code reads. */
function memoryRoot(tag) {
	const root = fs.realpathSync(tmpDir(`xg-scenario-${tag}-`));
	const home = path.join(root, "memory");
	fs.mkdirSync(home, { recursive: true });
	return {
		home,
		reflectionLog: path.join(root, "reflection-log.jsonl"),
		seenFile: path.join(root, FAILURE_NOTICE_SEEN_FILE),
	};
}

const memoryEnv = (root) => ({ PI_TASK_DEPTH: undefined, XIEGENT_MEMORY_HOME: root.home });

test("R9-1 reflection-log.jsonl에 실패 줄 1개가 있으면 세션 시작에 경고 notify가 1번이다", async () => {
	const root = memoryRoot("r9-1");
	fs.writeFileSync(root.reflectionLog, `${FAIL}\n`);
	const s = await createScenario({ env: memoryEnv(root), factories: [xiegentMemory], tools: [], responses: [fauxAssistantMessage(KOREAN)] });
	try {
		const warned = warnings(s);
		assert.deepEqual(s.errors, [], "the extension must not error");
		assert.equal(warned.length, 1, `one warning for one failing log line: ${JSON.stringify(s.ui.notifies)}`);
		assert.match(warned[0].message, /xiegent-memory: reflection failed 1 time\(s\)/);
		assert.equal(fs.existsSync(root.seenFile), true, "the shown failure is recorded next to the logs");
	} finally {
		s.dispose();
	}
});

test("R9-2 이어서 /reload 2번과 같은 프로세스의 새 세션 1번에는 경고가 늘지 않는다", async () => {
	const root = memoryRoot("r9-2");
	fs.writeFileSync(root.reflectionLog, `${FAIL}\n`);
	const s = await createScenario({ env: memoryEnv(root), factories: [xiegentMemory], tools: [], responses: [fauxAssistantMessage(KOREAN)] });
	try {
		assert.equal(warnings(s).length, 1, "the first session warns once");
		await s.reload();
		assert.equal(warnings(s).length, 1, "a reload must not repeat the same failure warning");
		await s.reload();
		assert.equal(warnings(s).length, 1, "the second reload must not repeat it either");
		const next = await createScenario({
			env: memoryEnv(root),
			factories: [xiegentMemory],
			tools: [],
			responses: [fauxAssistantMessage(KOREAN)],
			sessionStartEvent: { type: "session_start", reason: "new" },
		});
		try {
			assert.deepEqual(next.errors, [], "the new session's extension must not error");
			assert.equal(warnings(next).length, 0, `a new session in the same process must not repeat it: ${JSON.stringify(next.ui.notifies)}`);
		} finally {
			next.dispose();
		}
	} finally {
		s.dispose();
	}
});

test("R9-3 새 실패 줄을 더하고 /reload하면 경고가 1번 늘어난다", async () => {
	const root = memoryRoot("r9-3");
	fs.writeFileSync(root.reflectionLog, `${FAIL}\n`);
	const s = await createScenario({ env: memoryEnv(root), factories: [xiegentMemory], tools: [], responses: [fauxAssistantMessage(KOREAN)] });
	try {
		assert.equal(warnings(s).length, 1, "the first session warns once");
		const newer = JSON.stringify({ t: "2026-11-06T09:10:11.000Z", trigger: "auto", proposals: [], applied: 0, error: "spawn failed: the child model is unavailable" });
		fs.writeFileSync(root.reflectionLog, `${FAIL}\n${newer}\n`);
		await s.reload();
		const warned = warnings(s);
		assert.equal(warned.length, 2, `a new failure line is news again: ${JSON.stringify(warned.map((w) => w.message))}`);
		assert.match(warned[1].message, /the child model is unavailable/, "the new line is the one that warned");
	} finally {
		s.dispose();
	}
});

test("R9-4 (대조) 실패 기록이 없으면 세션 시작에 경고 notify가 0번이다", async () => {
	const root = memoryRoot("r9-4");
	fs.writeFileSync(root.reflectionLog, `${JSON.stringify({ t: "2026-11-05T14:03:03.109Z", trigger: "auto", proposals: [], applied: 1 })}\n`);
	const s = await createScenario({ env: memoryEnv(root), factories: [xiegentMemory], tools: [], responses: [fauxAssistantMessage(KOREAN)] });
	try {
		assert.deepEqual(s.errors, []);
		assert.equal(warnings(s).length, 0, `a successful run and no log must not warn: ${JSON.stringify(s.ui.notifies)}`);
	} finally {
		s.dispose();
	}
});

test("R9-5 깨진 JSON 줄이거나 빈 실패 로그면 경고가 없고 확장 오류도 없다", async () => {
	const broken = memoryRoot("r9-5a");
	fs.writeFileSync(broken.reflectionLog, '{"t": "2026-11-05T14:03:03.109Z", "error": "half-appended\n');
	const empty = memoryRoot("r9-5b");
	fs.writeFileSync(empty.reflectionLog, "");
	for (const root of [broken, empty]) {
		const s = await createScenario({ env: memoryEnv(root), factories: [xiegentMemory], tools: [], responses: [fauxAssistantMessage(KOREAN)] });
		try {
			assert.deepEqual(s.errors, [], "a damaged log must not make the extension error");
			assert.equal(warnings(s).length, 0, `a damaged or empty log must not warn: ${JSON.stringify(s.ui.notifies)}`);
		} finally {
			s.dispose();
		}
	}
});
