// xiegent-question-hub 회귀 시험:
// - 순수 로직(봇 이름 검증·config 해석, Windows orca.cmd 회피, ask_user 파싱, design-gate 제외,
//   결정 요청 추출, 시크릿 마스킹 후 4,000B 상한 자르기, 임시 파일 정리)
// - 실제 확장 factory(questionHubExtension(opts)(fakePi)) 진입점의 활성/비활성 조건, 경로 1(ask_user),
//   경로 2(agent_settled 결정 요청), 중복/에코 방지, 실패 폴백, stderr 0회 출력
import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsModule from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, test } from "node:test";
import { startUiSession } from "../extensions/shared/ui-language.ts";
import { resetOrcaWorker, syncOrcaWorkerFromPrompt } from "../extensions/shared/orca-worker.ts";
import { notifyExtension } from "../extensions/xiegent-ux/notify/index.ts";
import { questionHubExtension } from "../extensions/xiegent-ux/question-hub/index.ts";
import designGateExtension from "../extensions/xiegent-guard/design-gate/index.ts";
import { ENV_KEY as DESIGN_APPROVAL_ENV } from "../extensions/xiegent-guard/design-gate/gate.ts";
import {
	armRemoteAsk,
	newQuestionId,
	HUB_TEXT,
	MAX_BODY_BYTES,
	QUESTION_HUB_CONFIG_FILE,
	RECENT_HASH_TTL_MS,
	buildSendArgs,
	buildSubject,
	extractDecisionRequest,
	extractDecisionRequests,
	formatAskUserQuestions,
	formatQuestionBody,
	hasOrcaTerminalHandle,
	hashQuestion,
	isDesignGateQuestion,
	isOrcaMailPrompt,
	isProjectExcluded,
	isQuestionHubActive,
	parseAskUserInput,
	parseOrcaSendOutput,
	remoteQuestionsFromAskInput,
	resolveRemoteChannel,
	runRemoteAnswerCli,
	validateRemoteAnswer,
	resolveAgentDir,
	resolveOrcaSendBin,
	resolveQuestionBot,
	resolveQuestionHubSettings,
	sanitizeAndCapText,
	sendQuestionToOrca,
	validateBotName,
} from "../extensions/xiegent-ux/question-hub/question-hub.ts";

const tmpDirs = [];

function mkTmp(prefix = "xg-qhub-test-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

function makeFile(dir, name, mode = 0o755) {
	const file = path.join(dir, name);
	fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
	if (process.platform !== "win32") fs.chmodSync(file, mode);
	return file;
}

/** 런타임에 조각을 이어 테스트용 시크릿 모양 토큰을 만든다(소스에 리터럴 금지). */
function runtimeFakeApiKey() {
	return ["sk", "ant", "api03", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("-");
}

function runtimeFakeGithubToken() {
	return ["ghp", "1234567890abcdefABCDEF1234567890"].join("_");
}

function fakePi() {
	const handlers = new Map();
	const commands = new Map();
	const bus = new Map();
	const api = {
		on: (event, fn) => {
			handlers.set(event, [...(handlers.get(event) ?? []), fn]);
		},
		// The shared extension event bus that pi-ask-user emits ask:answered / ask:cancelled on.
		events: {
			on: (name, fn) => { bus.set(name, [...(bus.get(name) ?? []), fn]); return () => {}; },
			emit: (name, data) => { for (const fn of bus.get(name) ?? []) fn(data); },
		},
		registerTool: () => {},
		registerCommand: (name, spec) => commands.set(name, spec),
		registerProvider: () => {},
		registerMessageRenderer: () => {},
	};
	return {
		api,
		handlers,
		commands,
		fire: (event, payload, ctx) => (handlers.get(event) ?? []).map((fn) => fn(payload, ctx)),
	};
}

function branchCtx(cwd, messages) {
	return {
		cwd,
		sessionManager: {
			getBranch: () => messages.map((message) => ({ type: "message", message })),
		},
	};
}

// Mock the documented host run boundary with only messages generated in this run.
function finish(t, event, ctx) {
	const messages = ctx.sessionManager.getBranch().map(e => e.message);
	const anchor = messages.findLastIndex(m => m.role === "user");
	t.fire("agent_end", { messages: messages.slice(anchor + 1) }, ctx);
	t.fire("agent_settled", event, ctx);
}

/** 실행 중 console.error와 process.stderr.write 호출이 0회인지 감시한다. */
function assertNoStderr(fn) {
	const stderrChunks = [];
	const consoleErrors = [];
	const origWrite = process.stderr.write;
	const origError = console.error;
	process.stderr.write = (chunk) => {
		stderrChunks.push(String(chunk));
		return true;
	};
	console.error = (...args) => {
		consoleErrors.push(args.join(" "));
	};
	try {
		return fn();
	} finally {
		process.stderr.write = origWrite;
		console.error = origError;
		assert.deepEqual(stderrChunks, [], `unexpected stderr output: ${stderrChunks.join("")}`);
		assert.deepEqual(consoleErrors, [], `unexpected console.error output: ${consoleErrors.join(" | ")}`);
	}
}

afterEach(() => {
	resetOrcaWorker();
	for (const d of tmpDirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

describe("question-hub pure helpers: bot config and validation", () => {
	test("validateBotName rejects empty, off, whitespace, control chars, and -- prefix", () => {
		assert.equal(validateBotName("lead"), "lead");
		assert.equal(validateBotName("ops-bot_1"), "ops-bot_1");
		for (const bad of [
			undefined,
			null,
			123,
			"",
			"   ",
			"off",
			"OFF",
			"Off",
			"--flag",
			"--to",
			"lead bot",
			" lead",
			"lead\n",
			"lead\r\nbot",
			"lead\tbot",
			"lead\x00bot",
			"lead\x1f",
			"lead\x7f",
		]) {
			assert.equal(validateBotName(bad), undefined, `must reject ${JSON.stringify(bad)}`);
		}
	});

	test("resolveQuestionBot prefers XIEGENT_ORCA_QUESTION_BOT over file and refuses fallback on invalid/off env", () => {
		const agentDir = mkTmp("xg-qhub-agent-");
		fs.writeFileSync(path.join(agentDir, QUESTION_HUB_CONFIG_FILE), JSON.stringify({ bot: "file-bot" }));

		assert.equal(resolveQuestionBot({ XIEGENT_ORCA_QUESTION_BOT: "env-bot" }, agentDir), "env-bot");
		assert.equal(resolveQuestionBot({}, agentDir), "file-bot");
		// env에 off나 잘못된 값이 명시되면 파일로 폴백하지 않고 비활성
		assert.equal(resolveQuestionBot({ XIEGENT_ORCA_QUESTION_BOT: "off" }, agentDir), undefined);
		assert.equal(resolveQuestionBot({ XIEGENT_ORCA_QUESTION_BOT: "   " }, agentDir), undefined);
		assert.equal(resolveQuestionBot({ XIEGENT_ORCA_QUESTION_BOT: "--flag" }, agentDir), undefined);
		assert.equal(resolveQuestionBot({ XIEGENT_ORCA_QUESTION_BOT: "bad\nname" }, agentDir), undefined);

		// 파일 없음·깨진 JSON·off 설정은 비활성(기본 꺼짐)
		const emptyDir = mkTmp("xg-qhub-empty-");
		assert.equal(resolveQuestionBot({}, emptyDir), undefined);
		fs.writeFileSync(path.join(emptyDir, QUESTION_HUB_CONFIG_FILE), "{broken");
		assert.equal(resolveQuestionBot({}, emptyDir), undefined);
		fs.writeFileSync(path.join(emptyDir, QUESTION_HUB_CONFIG_FILE), JSON.stringify({ bot: "off" }));
		assert.equal(resolveQuestionBot({}, emptyDir), undefined);
	});

	test("scope follows explicit environment override or file; invalid scope does not silently broaden relay", () => {
		const dir = mkTmp("xg-qhub-scope-");
		const config = path.join(dir, QUESTION_HUB_CONFIG_FILE);
		fs.writeFileSync(config, '{"bot":"configured","scope":"decisions"}');
		assert.deepEqual(resolveQuestionHubSettings({}, dir), { bot: "configured", scope: "decisions" });
		assert.deepEqual(resolveQuestionHubSettings({ XIEGENT_ORCA_QUESTION_BOT: "override", XIEGENT_ORCA_QUESTION_SCOPE: "all" }, dir),
			{ bot: "override", scope: "all" });
		assert.equal(resolveQuestionHubSettings({ XIEGENT_ORCA_QUESTION_SCOPE: "typo" }, dir), undefined);
		fs.writeFileSync(config, '{"bot":"configured","scope":null}');
		assert.equal(resolveQuestionHubSettings({}, dir), undefined);
	});

	test("resolveAgentDir honors PI_CODING_AGENT_DIR and falls back to <home>/.pi/agent", () => {
		const fakeHome = mkTmp("xg-qhub-home-");
		const custom = path.join(fakeHome, "custom-agent");
		assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: custom }, fakeHome), custom);
		assert.equal(resolveAgentDir({}, fakeHome), path.join(fakeHome, ".pi", "agent"));
		assert.equal(hasOrcaTerminalHandle({ ORCA_TERMINAL_HANDLE: "term_1" }), true);
		assert.equal(hasOrcaTerminalHandle({ ORCA_TERMINAL_HANDLE: "   " }), false);
	});
});

describe("question-hub pure helpers: Windows orca binary resolution", () => {
	test("Windows skips .cmd/.bat on PATH and picks orca.exe or extensionless orca", () => {
		const cmdOnlyDir = mkTmp("xg-qhub-cmd-");
		const exeDir = mkTmp("xg-qhub-exe-");
		const bareDir = mkTmp("xg-qhub-bare-");
		makeFile(cmdOnlyDir, "orca.cmd");
		makeFile(cmdOnlyDir, "orca.bat");
		const exe = makeFile(exeDir, "orca.exe");
		const bare = makeFile(bareDir, "orca");

		assert.equal(resolveOrcaSendBin({ PATH: cmdOnlyDir, PATHEXT: ".CMD;.BAT;.EXE" }, "win32"), undefined);
		assert.equal(resolveOrcaSendBin({ PATH: `${cmdOnlyDir};${exeDir}`, PATHEXT: ".CMD;.EXE" }, "win32"), exe);
		assert.equal(resolveOrcaSendBin({ PATH: `${cmdOnlyDir};"${bareDir}"` }, "win32"), bare);
	});

	test("Windows XIEGENT_ORCA_BIN ending in .cmd/.bat substitutes sibling orca.exe or fails", () => {
		const dirWithExe = mkTmp("xg-qhub-both-");
		const cmd1 = makeFile(dirWithExe, "orca.cmd");
		const exe1 = makeFile(dirWithExe, "orca.exe");
		assert.equal(resolveOrcaSendBin({ XIEGENT_ORCA_BIN: cmd1 }, "win32"), exe1);

		const dirCmdOnly = mkTmp("xg-qhub-cmdonly-");
		const cmd2 = makeFile(dirCmdOnly, "orca.bat");
		assert.equal(resolveOrcaSendBin({ XIEGENT_ORCA_BIN: cmd2, PATH: dirWithExe }, "win32"), undefined);
	});

	test("POSIX delegates to findOrcaBin", { skip: process.platform === "win32" }, () => {
		const dir = mkTmp("xg-qhub-posix-");
		const bin = makeFile(dir, "orca", 0o755);
		assert.equal(resolveOrcaSendBin({ PATH: dir }, "linux"), bin);
	});
});

describe("question-hub pure helpers: parsing, design-gate, redaction, and temp file lifecycle", () => {
	test("parseAskUserInput handles single, multi, empty object, and null", () => {
		assert.deepEqual(parseAskUserInput(null), []);
		assert.deepEqual(parseAskUserInput(undefined), []);
		assert.deepEqual(parseAskUserInput({}), []);
		assert.deepEqual(parseAskUserInput({ question: "   " }), []);

		const single = parseAskUserInput({
			question: "배포할까요?",
			options: ["진행 (추천)", { label: "보류", description: "내일 다시 확인" }],
		});
		assert.equal(single.length, 1);
		assert.equal(single[0].question, "배포할까요?");
		assert.deepEqual(single[0].options, [{ label: "진행 (추천)" }, { label: "보류", description: "내일 다시 확인" }]);

		const multi = parseAskUserInput({
			questions: [
				{ header: "DB", question: "어느 DB?", options: [{ title: "Postgres" }, "SQLite"] },
				{ question: "캐시 사용?", options: ["예", "아니오"] },
			],
		});
		assert.equal(multi.length, 2);
		const formatted = formatAskUserQuestions(multi);
		assert.match(formatted, /Q1\. \[DB\] 어느 DB\?/);
		assert.match(formatted, /1\. Postgres/);
		assert.match(formatted, /Q2\. 캐시 사용\?/);
	});

	test("isDesignGateQuestion detects default and project-configured approve/skip phrases", () => {
		const project = mkTmp("xg-qhub-dg-");
		assert.equal(
			isDesignGateQuestion({ question: "시안을 확인해 주세요.", options: ["디자인 승인", "디자인 생략"] }, project),
			true,
		);
		assert.equal(
			isDesignGateQuestion({ question: "Figma 시안", options: [{ label: "approve design" }] }, project),
			true,
		);
		assert.equal(
			isDesignGateQuestion({ question: "어느 포트를 쓸까요?", options: ["3000", "8080"] }, project),
			false,
		);

		fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
		fs.writeFileSync(
			path.join(project, ".pi", "design-gate.json"),
			JSON.stringify({ paths: ["src/ui/**"], approvePhrase: "UI 확정", skipPhrase: "UI 패스" }),
		);
		assert.equal(
			isDesignGateQuestion({ question: "확인", options: ["UI 확정", "수정"] }, project),
			true,
		);
		assert.equal(
			isDesignGateQuestion({ question: "UI 패스해도 될까요?", options: ["네", "아니오"] }, project),
			true,
		);
	});

	test("#132: English and Korean lead decisions share the same boundaries, never parse examples or prose", () => {
		assert.deepEqual(extractDecisionRequests([
			"Decision request: none (all done)",
			"~~~text", "Decision request: fenced", "~~~",
			"> Decision request: quoted",
			"Not a decision request: no",
			"Decision requests: plural is not a label",
			"### **Decision request:** 어느 브랜치?",
			"  - main", "  - dev",
			"  **Status:** awaiting review",
			"  - not a decision",
			"결정 요청: 원문",
			"- Failure cause evidence: private diagnostics",
			"  - not part of that decision",
			"1. __DECISION REQUEST__： Pick one",
			"  실패 원인 근거: not a decision",
			"Decision request:",
			"Status: complete",
			"결정 요청: 없음",
		].join("\n")), ["어느 브랜치?\n  - main\n  - dev", "원문", "Pick one"]);
	});

	test("#132: options listed under an empty decision line are kept even when they start with a report label", () => {
		assert.deepEqual(extractDecisionRequests("결정 요청:\n1. 상태: 유지\n2. 상태: 삭제\n\n상태: 미검증"), ["1. 상태: 유지\n2. 상태: 삭제"]);
		assert.deepEqual(extractDecisionRequests("Decision request:\n- Status: keep the flag\n- Missing: drop the flag\nStatus: Unverified"), ["- Status: keep the flag\n- Missing: drop the flag"]);
		assert.deepEqual(extractDecisionRequests("Decision request:\n+ Status: keep\n+ Status: drop\nStatus: Unverified"), ["+ Status: keep\n+ Status: drop"], "a + list keeps every option");
		assert.deepEqual(extractDecisionRequests("Decision request:\n1.Status: keep\n2.Status: drop"), ["1.Status: keep\n2.Status: drop"], "so does a numbered list without spaces");
		assert.deepEqual(extractDecisionRequests("Decision request:\n+ keep\nplain trailing prose"), ["+ keep"], "a line that is not a list item still ends the block");
		assert.deepEqual(extractDecisionRequests("Decision request:\nStatus: complete"), [], "an unlisted label still ends the block");
		assert.deepEqual(extractDecisionRequests("Decision request: A?\n- Status: private"), ["A?"], "a decision with its own text keeps the boundary");
	});

	test("#132: no adjacent clarify section leaks into a decision relay", () => {
		for (const label of ["To do", "Not doing", "Missing", "Filled in", "Boundaries", "Questions",
			"할 일", "안 할 것", "부족한 것", "스스로 채운 것", "경계선", "질문"]) {
			assert.deepEqual(extractDecisionRequests("Decision request: A?\n- **" + label + ":** private\n  - B"), ["A?"]);
		}
	});

	test("extractDecisionRequest matches plain/bold lines, ignores fenced examples and empty values", () => {
		const text = [
			"상태: 미확인",
			"```md",
			"결정 요청: 코드 블록 안의 예시",
			"```",
			"**결정 요청:** 프로덕션 DB 마이그레이션을 지금 적용할까요?",
			"- A: 지금 적용 (추천)",
			"- B: 배포 창구까지 보류",
		].join("\n");
		const extracted = extractDecisionRequest(text);
		assert.ok(extracted);
		assert.match(extracted, /프로덕션 DB 마이그레이션/);
		assert.match(extracted, /- A: 지금 적용/);
		assert.equal(extracted.includes("코드 블록 안의 예시"), false);

		assert.equal(extractDecisionRequest("결정 요청: 없음"), undefined);
		assert.equal(extractDecisionRequest("결정 요청: -"), undefined);
		assert.equal(extractDecisionRequest("일반 보고입니다."), undefined);
	});

	test("extractDecisionRequest treats empty markers with a trailing note as empty but keeps real questions", () => {
		for (const empty of [
			"결정 요청: 없음 (모두 완료)",
			"결정 요청: 없음 — 추가 조치 불필요",
			"결정 요청: 없음 - 추가 조치 불필요",
			"결정 요청: 없음: 모두 끝남",
			"결정 요청: 없음. (진행 중인 일 없음)",
			"결정 요청: none (all done)",
			"결정 요청: None — nothing pending",
			"**결정 요청:** 없음 (모두 완료)",
		]) {
			assert.equal(extractDecisionRequest(`끝.\n${empty}`), undefined, empty);
		}
		assert.equal(extractDecisionRequest("결정 요청: 없음인지 확인해 주세요"), "없음인지 확인해 주세요");
		assert.equal(extractDecisionRequest("결정 요청: 없음을 선택해도 될까요?"), "없음을 선택해도 될까요?");
		assert.equal(extractDecisionRequest("결정 요청: none of these work, pick A or B?"), "none of these work, pick A or B?");
		assert.equal(extractDecisionRequest("결정 요청: - 실제 질문: A안으로 갈까요?"), "- 실제 질문: A안으로 갈까요?");
	});

	test("isOrcaMailPrompt and hashQuestion identify Orca mail notifications", () => {
		assert.equal(isOrcaMailPrompt("You have 1 new orchestration message from bot:lead"), true);
		assert.equal(isOrcaMailPrompt("\ufeff  You have an orchestration message"), true);
		assert.equal(isOrcaMailPrompt("배포 상태 확인해줘"), false);
		assert.equal(hashQuestion("배포할까요?  "), hashQuestion("  배포할까요?"));
	});

	test("sanitizeAndCapText redacts full raw text BEFORE 4,000B truncation and strips NUL/control chars", () => {
		const sampleKey = runtimeFakeApiKey();
		const ghToken = runtimeFakeGithubToken();
		// 토큰이 정확히 4,000B 자르기 경계에 걸치도록 배치한다.
		const padding = "x".repeat(MAX_BODY_BYTES - 12);
		const raw = `prefix \x00\x07${ghToken} ${padding} ${sampleKey} tail`;
		const out = sanitizeAndCapText(raw, MAX_BODY_BYTES);

		assert.ok(Buffer.byteLength(out, "utf8") <= MAX_BODY_BYTES);
		assert.equal(out.includes("\x00"), false);
		assert.equal(out.includes("\x07"), false);
		assert.equal(out.includes(ghToken), false, "leading token must be redacted");
		assert.equal(out.includes(sampleKey), false, "boundary token must be redacted before truncation");
		assert.equal(out.includes(sampleKey.slice(0, 14)), false, "partial prefix of boundary token must not leak");
		assert.equal(out.includes("\ufffd"), false, "no broken UTF-8 sequences");

		// 한글 멀티바이트 경계 자르기
		const ko = sanitizeAndCapText("가".repeat(2000), MAX_BODY_BYTES);
		assert.ok(Buffer.byteLength(ko, "utf8") <= MAX_BODY_BYTES);
		assert.equal(ko.includes("\ufffd"), false);

		// subject도 마스킹 및 개행·제어문자 제거
		const subj = buildSubject("my-proj", `키 확인\n\x00 ${sampleKey}`);
		assert.equal(subj.includes(sampleKey), false);
		assert.equal(subj.includes("\n"), false);
		assert.equal(subj.includes("\x00"), false);
	});

	test("sendQuestionToOrca writes UTF-8 body file, passes exact argv, and deletes temp dir on both success and failure", () => {
		const tmpRoot = mkTmp("xg-qhub-root-");
		let observedFile;
		let observedContent;
		let observedArgs;
		const okRes = sendQuestionToOrca({
			bin: "/fake/orca",
			bot: "lead",
			subject: "[proj] 질문",
			body: "본문 테스트",
			tmpRoot,
			exec: (bin, args) => {
				assert.equal(bin, "/fake/orca");
				observedArgs = args;
				const idx = args.indexOf("--body-file");
				assert.ok(idx >= 0);
				observedFile = args[idx + 1];
				observedContent = fs.readFileSync(observedFile, "utf8");
				return JSON.stringify({ ok: true, messageId: "msg_42", extraField: true });
			},
		});
		assert.deepEqual(okRes, { ok: true, messageId: "msg_42" });
		assert.equal(observedContent, "본문 테스트");
		assert.deepEqual(observedArgs, buildSendArgs("lead", "[proj] 질문", observedFile));
		assert.equal(fs.existsSync(observedFile), false, "temp body file deleted");
		assert.equal(fs.existsSync(path.dirname(observedFile)), false, "temp dir deleted");
		assert.deepEqual(fs.readdirSync(tmpRoot), [], "no leftover temp dirs");

		// 실패 시에도 임시 폴더 정리
		let failedFile;
		const failRes = sendQuestionToOrca({
			bin: "/fake/orca",
			bot: "lead",
			subject: "[proj] 실패",
			body: "실패 테스트",
			tmpRoot,
			exec: (_bin, args) => {
				failedFile = args[args.indexOf("--body-file") + 1];
				throw new Error("ETIMEDOUT");
			},
		});
		assert.equal(failRes.ok, false);
		assert.equal(fs.existsSync(path.dirname(failedFile)), false, "temp dir deleted after exec throw");
		assert.deepEqual(fs.readdirSync(tmpRoot), []);

		// parseOrcaSendOutput: ok:false·비정상 JSON 거부
		assert.equal(parseOrcaSendOutput('{"ok":false}').ok, false);
		assert.equal(parseOrcaSendOutput("not-json").ok, false);
		assert.deepEqual(parseOrcaSendOutput('{"ok":true,"message":{"id":"m9"}}'), { ok: true, messageId: "m9" });
	});

	test("parseOrcaSendOutput prefers the message id inside the real Orca --json envelope over the request id", () => {
		// 실제 봉투: { id: <요청 id>, ok: true, result: {...} }
		assert.deepEqual(
			parseOrcaSendOutput('{"id":"req-envelope-1","ok":true,"result":{"message":{"id":"msg_real_1"}}}'),
			{ ok: true, messageId: "msg_real_1" },
		);
		assert.deepEqual(
			parseOrcaSendOutput('{"id":"req-envelope-1","ok":true,"result":{"messageId":"msg_real_2","message":{"id":"msg_other"}}}'),
			{ ok: true, messageId: "msg_real_2" },
		);
		assert.deepEqual(parseOrcaSendOutput('{"id":"req-envelope-1","ok":true,"result":{"id":"msg_real_3"}}'), { ok: true, messageId: "msg_real_3" });
		// 빈 문자열 id는 건너뛰고 다음 후보를 쓴다
		assert.deepEqual(
			parseOrcaSendOutput('{"id":"req-envelope-1","ok":true,"result":{"messageId":"","message":{"id":"msg_real_4"}}}'),
			{ ok: true, messageId: "msg_real_4" },
		);
		assert.deepEqual(parseOrcaSendOutput('{"id":"req-envelope-1","ok":true,"result":{}}'), { ok: false, reason: "missing-message-id" });
		assert.deepEqual(parseOrcaSendOutput('{"ok":true,"result":null}'), { ok: false, reason: "missing-message-id" });
		assert.deepEqual(parseOrcaSendOutput('{"id":"req-envelope-1","ok":false,"result":{"id":"msg_x"}}').ok, false);
	});
});

describe("questionHubExtension factory entry point", () => {
	test("#132: EN mirrors preserve user text, exclude design approvals and deduplicate identical KO/EN decisions", async () => {
		assert.deepEqual(Object.keys(HUB_TEXT.en).sort(), Object.keys(HUB_TEXT.ko).sort());
		const dir = mkTmp();
		fs.writeFileSync(path.join(dir, "xiegent-ui.json"), JSON.stringify({ version: 1, language: "en" }));
		const t = setupActive({ agentDir: dir });
		const ctx = branchCtx(t.projectDir, []);
		const statuses = [];
		await t.commands.get("question-hub-status").handler("", { ...ctx, ui: { notify: s => statuses.push(s) } });
		assert.match(statuses[0], /questions and decision requests.*not.*approval/i);
		t.fire("tool_call", { toolName: "ask_user", input: { question: "Review?", options: ["approve design"] } }, ctx);
		t.fire("agent_end", { messages: [{ role: "user", content: "Decision request: do not relay" }] }, ctx);
		t.fire("agent_settled", {}, ctx);
		assert.equal(t.calls.length, 0);
		const input = { question: "원문: 질문을 고르세요", options: ["질문", "결정 요청"], multiSelect: true };
		assert.deepEqual(t.fire("tool_call", { toolName: "ask_user", input }, ctx), [undefined]);
		assert.match(t.calls[0].body, /- Project: .*\n- Sending terminal: term_demo123\n- Source: ask_user/);
		assert.match(t.calls[0].body, /Answer in Pi.*not an answer or approval/);
		assert.match(t.calls[0].body, /## Question\n원문: 질문을 고르세요 \(select multiple\)\n1\. 질문\n2\. 결정 요청/);
		const content = "Decision request: " + "가".repeat(1600) + "\nDecision request: 두 번째\n결정 요청: 두 번째";
		t.fire("agent_end", { messages: [{ role: "assistant", content }] }, ctx);
		t.fire("agent_settled", {}, ctx);
		assert.equal(t.calls.length, 3);
		assert.ok(t.calls.every(call => Buffer.byteLength(call.body) <= MAX_BODY_BYTES));
		assert.match(t.calls[2].body, /- Source: decision_request\n- Question ID: [0-9a-f]{32}\n\n## Question\n두 번째$/);
	});

	test("#132: decisions-only scope and native approvals survive a language change across sessions", async () => {
		const dir = mkTmp();
		const write = language => fs.writeFileSync(path.join(dir, "xiegent-ui.json"), JSON.stringify({ version: 1, language }));
		write("en");
		startUiSession(dir, "first", false);
		const t = setupActive({ agentDir: dir, env: { XIEGENT_ORCA_QUESTION_SCOPE: "decisions" } });
		const ctx = branchCtx(t.projectDir, []);
		const statuses = [];
		const status = () => t.commands.get("question-hub-status").handler("", { ...ctx, ui: { notify: s => statuses.push(s) } });
		write("ko");
		startUiSession(dir, "first", true);
		await status();
		assert.match(statuses[0], /decision requests only.*not.*approval/);
		t.fire("tool_call", { toolName: "ask_user", input: { question: "Routine?" } }, ctx);
		assert.equal(t.calls.length, 0);
		const decision = () => finish(t, {}, branchCtx(t.projectDir, [{ role: "assistant", content: "Decision request: Keep 原文?" }]));
		decision();
		assert.match(t.calls[0].body, /- Source: decision_request\n- Question ID: [0-9a-f]{32}\n\n## Question\nKeep 原文\?$/);
		startUiSession(dir, "second", false);
		t.fire("session_start", {}, ctx);
		await status();
		assert.match(statuses[1], /결정 요청만/);
		decision();
		assert.match(t.calls[1].body, /- 출처: decision_request\n- 질문 ID: [0-9a-f]{32}\n\n## 질문\nKeep 原文\?$/);
	});

	test("a capped first decision does not silently truncate and mark a distinct second decision delivered", () => {
		const t = setupActive();
		const ctx = branchCtx(t.projectDir, []);
		t.fire("before_agent_start", { prompt: "보고 건 둘" }, ctx);
		t.fire("agent_end", { messages: [{ role: "assistant", content: `결정 요청: ${"가".repeat(MAX_BODY_BYTES)}\n결정 요청: 별개의 다음 결정` }] }, ctx);
		t.fire("agent_settled", {}, ctx);
		assert.equal(t.calls.length, 2);
		assert.ok(t.calls.every(call => Buffer.byteLength(call.body) <= MAX_BODY_BYTES));
		assert.match(t.calls[1].body, /별개의 다음 결정/);
	});

	test("slow CLI relay does not delay native ask or block a distinct decision; in-flight copies do not multiply", async () => {
		let ack;
		let sends = 0;
		const t = setupActive({ exec: () => {
			sends++;
			return sends === 1 ? new Promise(resolve => { ack = resolve; }) : '{"ok":true,"messageId":"new-2"}';
		} });
		const notices = [];
		notifyExtension({
			env: { ORCA_PANE_KEY: "pane", ORCA_TERMINAL_HANDLE: "terminal" },
			platform: "linux", orcaInstalled: () => true,
			write: text => notices.push(text), writeStatus: text => notices.push(text),
		})(t.api);
		const ctx = branchCtx(t.projectDir, []);
		const event = { toolName: "ask_user", toolCallId: "A", input: { question: "보고서 형식 A?" } };
		t.fire("before_agent_start", { prompt: "피드백 정리" }, ctx);
		// Pi stops on the first blocking tool-call result. Both actual factories must run before an acknowledgement.
		for (const handler of t.handlers.get("tool_call")) {
			const result = handler(event, ctx);
			assert.equal(result, undefined);
		}
		assert.equal(sends, 1);
		assert.equal(notices.length, 2, "OS and Orca notices happen before a remote receipt");
		t.fire("tool_call", event, ctx);
		assert.equal(sends, 1);
		t.fire("agent_end", { messages: [{ role: "assistant", content: "결정 요청: 보고서 형식 A?\n결정 요청: 공유 범위 B?" }] }, ctx);
		t.fire("agent_settled", {}, ctx);
		assert.equal(sends, 2, "suppress only the in-flight copy of A, not B");
		ack('{"ok":true,"messageId":"first-1"}');
		await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual(fs.readdirSync(t.tmpRoot), [], "pending send cleans its file on completion");
	});

	test("decisions scope leaves routine questions local and reports the status of the active setting", async () => {
		const t = setupActive({ env: { XIEGENT_ORCA_QUESTION_SCOPE: "decisions" } });
		const ctx = branchCtx(t.projectDir, []);
		const statuses = [];
		await t.commands.get("question-hub-status").handler("", { ui: { notify: note => statuses.push(note) } });
		assert.match(statuses[0], /결정 요청만/);
		t.fire("tool_call", { toolName: "ask_user", input: { question: "보고서는 표로 할까요?" } }, ctx);
		assert.equal(t.calls.length, 0);
		t.fire("agent_end", { messages: [{ role: "assistant", content: "결정 요청: 게시 전 검토 범위" }] }, ctx);
		t.fire("agent_settled", {}, ctx);
		assert.equal(t.calls.length, 1);
	});

	test("adding the opt-in file in an idle existing session makes status request reload, but never starts forwarding itself", async () => {
		const t = setupActive({ env: { XIEGENT_ORCA_QUESTION_BOT: undefined } });
		assert.equal(t.handlers.size, 0);
		fs.writeFileSync(path.join(t.agentDir, QUESTION_HUB_CONFIG_FILE), '{"bot":"lead","scope":"decisions"}');
		const statuses = [];
		await t.commands.get("question-hub-status").handler("", { ui: { notify: note => statuses.push(note) } });
		assert.match(statuses[0], /\/reload/);
		assert.equal(t.calls.length, 0);
	});

	test("an Orca relay never blocks the native question and only an actual message id is a receipt", () => {
		const t = setupActive();
		const ctx = branchCtx(t.projectDir, []);
		const results = t.fire("tool_call", { toolName: "ask_user", input: { question: "어느 보고서 형식?", options: ["표", "목록"] } }, ctx);
		assert.equal(t.calls.length, 1);
		assert.ok(results.every(result => result?.block !== true), "a queued copy cannot replace the native question");
		assert.equal(parseOrcaSendOutput('{"id":"req-only","ok":true,"result":{}}').ok, false);
		assert.equal(parseOrcaSendOutput('{"ok":true}').ok, false);
	});

	test("a distinct settled decision is delivered after a mirrored question in the same run", () => {
		const t = setupActive();
		const messages = [
			{ role: "user", content: "보고서 형식을 정리해 줘" },
			{ role: "assistant", content: "결정 요청: 실제 공유 여부를 결정해 주세요." },
		];
		const ctx = branchCtx(t.projectDir, messages);
		t.fire("before_agent_start", { prompt: messages[0].content }, ctx);
		t.fire("tool_call", { toolName: "ask_user", input: { question: "보고서는 표로 할까요?" } }, ctx);
		t.fire("agent_end", { messages }, ctx);
		t.fire("agent_settled", {}, ctx);
		assert.equal(t.calls.length, 2);
		assert.match(t.calls[1].body, /실제 공유 여부/);
	});

	test("recent exact ask_user mail echoes are skipped, but changed selections still relay", () => {
		const t = setupActive();
		const ctx = branchCtx(t.projectDir, []);
		const event = { toolName: "ask_user", input: { question: "포함할 표를 고르세요.", options: ["A", "B"], multiSelect: true } };
		t.fire("before_agent_start", { prompt: "표를 정리해 줘" }, ctx);
		t.fire("tool_call", event, ctx);
		assert.match(t.calls[0].body, /복수 선택/);
		t.fire("before_agent_start", { prompt: "You have new orchestration messages from bot:lead" }, ctx);
		t.fire("tool_call", event, ctx);
		assert.equal(t.calls.length, 1);
		t.fire("tool_call", { ...event, input: { ...event.input, options: ["B", "C"] } }, ctx);
		assert.equal(t.calls.length, 2, "same prompt with different choices is a different question");
	});

	test("a markdown decision heading is recognized without reading an old run", () => {
		assert.equal(extractDecisionRequest("### 결정 요청:\n- 보고서 공유 대상"), "- 보고서 공유 대상");
		const t = setupActive();
		const ctx = branchCtx(t.projectDir, [
			{ role: "user", content: "첫 요청" },
			{ role: "assistant", content: "결정 요청: 이전 결정" },
		]);
		t.fire("before_agent_start", { messageType: "custom" }, ctx);
		t.fire("agent_end", { messages: [{ role: "assistant", stopReason: "error", content: "" }] }, ctx);
		t.fire("agent_settled", {}, ctx);
		assert.equal(t.calls.length, 0);
	});
	function setupActive(overrides = {}) {
		const agentDir = mkTmp("xg-qhub-ext-agent-");
		const tmpRoot = mkTmp("xg-qhub-ext-tmp-");
		const projectDir = mkTmp("xg-qhub-project-");
		// `calls` keeps question relays only; resolved notices (`--type status`) go to `statuses`.
		const calls = [];
		const statuses = [];
		const f = fakePi();
		const env = {
			ORCA_TERMINAL_HANDLE: "term_demo123",
			XIEGENT_ORCA_QUESTION_BOT: "lead",
			...overrides.env,
		};
		let clock = overrides.startNow ?? 1_700_000_000_000;
		const exec =
			overrides.exec ??
			((bin, args, timeoutMs) => {
				const bodyFile = args[args.indexOf("--body-file") + 1];
				const body = fs.readFileSync(bodyFile, "utf8");
				const sink = args[args.indexOf("--type") + 1] === "status" ? statuses : calls;
				sink.push({ bin, args, timeoutMs, body, bodyFile });
				return JSON.stringify({ ok: true, messageId: `msg_${calls.length + statuses.length}` });
			});

		questionHubExtension({
			env,
			platform: overrides.platform ?? "linux",
			agentDir: overrides.agentDir ?? agentDir,
			orcaAvailable: overrides.orcaAvailable ?? (() => true),
			resolveBin: overrides.resolveBin ?? (() => "/fake/orca"),
			exec,
			now: () => clock,
			tmpRoot,
			pollMs: overrides.pollMs,
		})(f.api);

		return {
			...f,
			agentDir,
			tmpRoot,
			projectDir,
			calls,
			statuses,
			advanceMs: (ms) => {
				clock += ms;
			},
		};
	}

	test("inactive conditions register zero handlers (complete no-op)", () => {
		const agentDir = mkTmp("xg-qhub-noop-");
		const cases = [
			{ name: "default opt-in off (no bot)", env: { ORCA_TERMINAL_HANDLE: "term_1" } },
			{ name: "XIEGENT_QUESTION_HUB=off", env: { ORCA_TERMINAL_HANDLE: "term_1", XIEGENT_ORCA_QUESTION_BOT: "lead", XIEGENT_QUESTION_HUB: "off" } },
			{ name: "child taskDepth >= 1", env: { ORCA_TERMINAL_HANDLE: "term_1", XIEGENT_ORCA_QUESTION_BOT: "lead", PI_TASK_DEPTH: "1" } },
			{ name: "Orca worker via dispatch id", env: { ORCA_TERMINAL_HANDLE: "term_1", XIEGENT_ORCA_QUESTION_BOT: "lead", ORCA_DISPATCH_ID: "ctx_1" } },
			{ name: "Orca worker via structworker handle", env: { ORCA_TERMINAL_HANDLE: "structworker_abc123", XIEGENT_ORCA_QUESTION_BOT: "lead" } },
			{ name: "missing ORCA_TERMINAL_HANDLE", env: { ORCA_PANE_KEY: "pane_1", XIEGENT_ORCA_QUESTION_BOT: "lead" } },
			{ name: "orcaAvailable false", env: { ORCA_TERMINAL_HANDLE: "term_1", XIEGENT_ORCA_QUESTION_BOT: "lead" }, orcaAvailable: () => false },
		];
		assertNoStderr(() => {
			for (const c of cases) {
				assert.equal(
					isQuestionHubActive(c.env, { agentDir, orcaAvailable: c.orcaAvailable ?? (() => true) }),
					false,
					c.name,
				);
				const f = fakePi();
				questionHubExtension({
					env: c.env,
					agentDir,
					orcaAvailable: c.orcaAvailable ?? (() => true),
					resolveBin: () => "/fake/orca",
				})(f.api);
				assert.equal(f.handlers.size, 0, `${c.name}: must register 0 handlers`);
			}
		});
	});

	test("runtime Orca worker detection (via prompt preamble) disables forwarding", () => {
		assertNoStderr(() => {
			const t = setupActive();
			syncOrcaWorkerFromPrompt("[xiegent-orca-worker]\nTask ID: task_1", {});
			const res = t.fire(
				"tool_call",
				{ toolName: "ask_user", input: { question: "계속할까요?" } },
				branchCtx(t.projectDir, []),
			);
			assert.deepEqual(res, [undefined]);
			assert.equal(t.calls.length, 0);
		});
	});

	test("path 1 (ask_user): mirrors the question without blocking native UI and suppresses the same settled question", () => {
		assertNoStderr(() => {
			const t = setupActive();
			const ctx = branchCtx(t.projectDir, [
				{ role: "user", content: "배포 준비해줘" },
				{ role: "assistant", content: "스테이징 검증을 끝냈습니다." },
			]);
			t.fire("before_agent_start", { prompt: "배포 준비해줘" }, ctx);
			const [result] = t.fire(
				"tool_call",
				{
					toolName: "ask_user",
					input: {
						question: "운영 배포를 진행할까요?",
						options: [{ label: "진행 (추천)", description: "즉시 배포" }, { label: "보류" }],
					},
				},
				ctx,
			);

			assert.equal(t.calls.length, 1);
			assert.equal(result, undefined);
			assert.match(t.calls[0].body, /Pi 화면에서 답하세요/);
			assert.match(t.calls[0].body, new RegExp(`- 프로젝트: ${path.basename(t.projectDir)}`));
			assert.match(t.calls[0].body, /- 발신 터미널: term_demo123/);
			assert.match(t.calls[0].body, /- 출처: ask_user/);
			assert.match(t.calls[0].body, /운영 배포를 진행할까요\?/);
			assert.match(t.calls[0].body, /1\. 진행 \(추천\) — 즉시 배포/);
			assert.doesNotMatch(t.calls[0].body, /스테이징 검증을 끝냈습니다|작업 경로:/);
			assert.deepEqual(fs.readdirSync(t.tmpRoot), [], "temp dir cleaned up");

			// 같은 턴의 agent_settled에 `결정 요청:`이 들어 있어도 중복 발송 0회
			const settledCtx = branchCtx(t.projectDir, [
				{ role: "user", content: "배포 준비해줘" },
				{ role: "assistant", content: "질문을 Orca로 전달했습니다.\n결정 요청: 운영 배포를 진행할까요?" },
			]);
			finish(t, {}, settledCtx);
			assert.equal(t.calls.length, 1, "same turn agent_settled must not duplicate send");
		});
	});

	test("path 1 (ask_user): skips design-gate questions and empty/null inputs without forwarding", () => {
		assertNoStderr(() => {
			const t = setupActive();
			const ctx = branchCtx(t.projectDir, []);

			const [dg] = t.fire(
				"tool_call",
				{ toolName: "ask_user", input: { question: "Figma 시안 승인?", options: ["디자인 승인", "디자인 생략"] } },
				ctx,
			);
			assert.equal(dg, undefined);

			const [emptyRes] = t.fire("tool_call", { toolName: "ask_user", input: {} }, ctx);
			assert.equal(emptyRes, undefined);

			const [nullRes] = t.fire("tool_call", { toolName: "ask_user", input: null }, ctx);
			assert.equal(nullRes, undefined);

			assert.equal(t.calls.length, 0);
		});
	});

	test("path 1 (ask_user): failures (exit 1, timeout, ok:false, Windows .cmd only) fall back to local ask_user with 0 stderr", () => {
		assertNoStderr(() => {
			// exit 1
			const exitFail = setupActive({
				exec: () => {
					throw Object.assign(new Error("Command failed"), { status: 1 });
				},
			});
			assert.deepEqual(
				exitFail.fire("tool_call", { toolName: "ask_user", input: { question: "q1" } }, branchCtx(exitFail.projectDir, [])),
				[undefined],
			);

			// timeout
			const timeoutFail = setupActive({
				exec: () => {
					throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
				},
			});
			assert.deepEqual(
				timeoutFail.fire("tool_call", { toolName: "ask_user", input: { question: "q2" } }, branchCtx(timeoutFail.projectDir, [])),
				[undefined],
			);

			// ok: false
			const notOk = setupActive({ exec: () => JSON.stringify({ ok: false, error: "bot offline" }) });
			assert.deepEqual(
				notOk.fire("tool_call", { toolName: "ask_user", input: { question: "q3" } }, branchCtx(notOk.projectDir, [])),
				[undefined],
			);

			// Windows .cmd only -> resolveOrcaSendBin returns undefined
			const cmdOnlyDir = mkTmp("xg-qhub-win-cmd-");
			makeFile(cmdOnlyDir, "orca.cmd");
			const winCmdOnly = setupActive({
				platform: "win32",
				env: { PATH: cmdOnlyDir, PATHEXT: ".CMD;.EXE" },
				resolveBin: resolveOrcaSendBin,
			});
			assert.deepEqual(
				winCmdOnly.fire("tool_call", { toolName: "ask_user", input: { question: "q4" } }, branchCtx(winCmdOnly.projectDir, [])),
				[undefined],
			);
			assert.equal(winCmdOnly.calls.length, 0);
		});
	});

	test("path 2 (agent_settled): forwards 결정 요청 only outside Orca mail turns", () => {
		assertNoStderr(() => {
			const t = setupActive();
			const reply = "작업 검토를 마쳤습니다.\n**결정 요청:** 릴리스 태그를 v1.2.0으로 올릴까요?";

			t.fire("before_agent_start", { prompt: "릴리스 준비해줘" }, branchCtx(t.projectDir, []));
			finish(
				t,
				{},
				branchCtx(t.projectDir, [
					{ role: "user", content: "릴리스 준비해줘" },
					{ role: "assistant", content: reply },
				]),
			);
			assert.equal(t.calls.length, 1);
			assert.match(t.calls[0].body, /- 출처: decision_request/);
			assert.match(t.calls[0].body, /릴리스 태그를 v1\.2\.0으로 올릴까요\?/);

			// 5분 이내에 Orca 메일 수신 프롬프트로 같은 질문이 에코되면 재발송 금지
			t.advanceMs(60_000);
			const mailPrompt = "You have 1 new orchestration message from bot:lead\n\n확인 중";
			t.fire("before_agent_start", { prompt: mailPrompt }, branchCtx(t.projectDir, []));
			finish(
				t,
				{},
				branchCtx(t.projectDir, [
					{ role: "user", content: mailPrompt },
					{ role: "assistant", content: reply },
				]),
			);
			assert.equal(t.calls.length, 1, "echo within 5 minutes on Orca mail prompt must be suppressed");

			// 5분이 지나도 Orca 메일 턴의 결정 요청은 보내지 않는다
			t.advanceMs(RECENT_HASH_TTL_MS + 1000);
			t.fire("before_agent_start", { prompt: mailPrompt }, branchCtx(t.projectDir, []));
			finish(
				t,
				{},
				branchCtx(t.projectDir, [
					{ role: "user", content: mailPrompt },
					{ role: "assistant", content: reply },
				]),
			);
			assert.equal(t.calls.length, 1, "Orca mail turns do not relay decisions even after 5 minutes");
		});
	});

	test("path 2 (agent_settled): Orca mail turns do not relay a new decision request", () => {
		const t = setupActive();
		const prompt = "You have 1 orchestration message. Run orca mail to read it.";
		const ctx = branchCtx(t.projectDir, [
			{ role: "user", content: prompt },
			{ role: "assistant", content: "Decision request: Should we publish the report?" },
		]);
		t.fire("before_agent_start", { prompt }, ctx);
		finish(t, {}, ctx);
		assert.equal(t.calls.length, 0, "an Orca mail turn must not relay even a new decision");
	});

	test("path 2 (agent_settled): mid-run Orca mail suppresses only the current run's decision", () => {
		const t = setupActive();
		const ctx = branchCtx(t.projectDir, []);
		const prompt = "Prepare the report";
		const mail = { role: "user", content: [{ type: "text", text: "\uFEFF  You have 1 orchestration message." }] };
		const assistant = { role: "assistant", content: "Decision request: Should we publish the report?" };
		t.fire("before_agent_start", { prompt, messageType: "user" }, ctx);
		t.fire("message_start", { message: mail }, ctx);
		t.fire("agent_end", { messages: [mail, assistant] }, ctx);
		t.fire("agent_settled", {}, ctx);
		assert.equal(t.calls.length, 0, "mail delivered mid-run must suppress even a new decision");

		t.fire("before_agent_start", { prompt, messageType: "user" }, ctx);
		t.fire("agent_end", { messages: [assistant] }, ctx);
		t.fire("agent_settled", {}, ctx);
		assert.equal(t.calls.length, 1);
		assert.match(t.calls[0].body, /Should we publish the report\?/);
	});

	test("path 2 (agent_settled): a normal owner run with non-mail steering relays its decision", () => {
		const t = setupActive();
		const ctx = branchCtx(t.projectDir, []);
		const prompt = "Prepare the report";
		const followUp = { role: "user", content: [{ type: "text", text: "Include the summary." }] };
		const assistant = { role: "assistant", content: "Decision request: Should we publish the report?" };
		t.fire("input", { source: "interactive", text: prompt }, ctx);
		t.fire("before_agent_start", { prompt, messageType: "user" }, ctx);
		t.fire("message_start", { message: followUp }, ctx);
		t.fire("agent_end", { messages: [followUp, assistant] }, ctx);
		t.fire("agent_settled", {}, ctx);
		assert.equal(t.calls.length, 1);
		assert.match(t.calls[0].body, /Should we publish the report\?/);
	});

	test("path 2 (agent_settled): an Orca mail continuation does not relay a reworded decision", () => {
		const t = setupActive();
		const ctx = branchCtx(t.projectDir, []);
		t.fire("before_agent_start", { prompt: "You have 1 orchestration message." }, ctx);
		t.fire("agent_end", { messages: [{ role: "assistant", content: "결정 요청: 보고서를 공개할까요?" }] }, ctx);
		// Completion-gate continuations start another run without a new before_agent_start.
		t.fire("agent_start", {}, ctx);
		t.fire("agent_end", { messages: [{ role: "assistant", content: "결정 요청: 보고서 공개 여부를 정해 주세요." }] }, ctx);
		t.fire("agent_settled", {}, ctx);
		assert.equal(t.calls.length, 0);
	});

	test("path 2 (agent_settled): a normal turn after Orca mail still relays its decision", () => {
		const t = setupActive();
		const mailPrompt = "You have 1 orchestration message.";
		const mailCtx = branchCtx(t.projectDir, [
			{ role: "user", content: mailPrompt },
			{ role: "assistant", content: "Decision request: Should we publish the report?" },
		]);
		t.fire("before_agent_start", { prompt: mailPrompt }, mailCtx);
		finish(t, {}, mailCtx);

		const prompt = "릴리스 준비해줘";
		const ctx = branchCtx(t.projectDir, [
			{ role: "user", content: prompt },
			{ role: "assistant", content: "결정 요청: 태그를 올릴까요?" },
		]);
		t.fire("before_agent_start", { prompt }, ctx);
		finish(t, {}, ctx);
		assert.equal(t.calls.length, 1);
		assert.match(t.calls[0].body, /태그를 올릴까요\?/);
	});

	test("path 2 (agent_settled): aborted or errored turns never re-send the previous turn's 결정 요청", () => {
		assertNoStderr(() => {
			const t = setupActive();
			const messages = [];
			const turn = (prompt, assistant, settled) => {
				t.fire("before_agent_start", { prompt }, branchCtx(t.projectDir, messages));
				messages.push({ role: "user", content: prompt }, assistant);
				finish(t, settled, branchCtx(t.projectDir, [...messages]));
			};

			turn("PR 정리해 줘", { role: "assistant", content: [{ type: "text", text: "정리했습니다.\n결정 요청: PR #5 병합 여부" }] }, { aborted: false });
			assert.equal(t.calls.length, 1, "turn 1 forwards the decision request");

			// 턴 2: Esc 중단(aborted 이벤트 + stopReason aborted)
			turn("README 오타 고쳐 줘", { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "README를 열어" }] }, { aborted: true });
			assert.equal(t.calls.length, 1, "aborted turn must not re-send turn 1's question");

			// 턴 3: 공급자 오류로 텍스트 없이 끝난 턴(aborted 플래그 없음)
			turn("다시 해 줘", { role: "assistant", stopReason: "error", content: [] }, { aborted: false });
			assert.equal(t.calls.length, 1, "errored turn must not walk back past its user message");

			// 턴 4: aborted 플래그만 있는 턴은 텍스트에 결정 요청이 있어도 보내지 않는다
			turn("계속", { role: "assistant", content: [{ type: "text", text: "결정 요청: 배포를 진행할까요?" }] }, { aborted: true });
			assert.equal(t.calls.length, 1, "aborted agent_settled is skipped");

			// 턴 5: 정상 턴의 새 결정 요청은 그대로 보낸다
			turn("다음", { role: "assistant", content: [{ type: "text", text: "결정 요청: 배포를 진행할까요?" }] }, { aborted: false });
			assert.equal(t.calls.length, 2, "a normal turn still forwards its own decision request");
			assert.match(t.calls[1].body, /배포를 진행할까요\?/);
		});
	});

	test("path 2 (agent_settled): swallows send failures silently without stderr", () => {
		assertNoStderr(() => {
			const t = setupActive({
				exec: () => {
					throw new Error("send boom");
				},
			});
			finish(
				t,
				{},
				branchCtx(t.projectDir, [
					{ role: "user", content: "진행해줘" },
					{ role: "assistant", content: "결정 요청: 배포를 승인해 주세요." },
				]),
			);
		});
	});

	test("formatQuestionBody embeds metadata and caps output at 4,000B", () => {
		const body = formatQuestionBody({
			cwd: path.join(os.tmpdir(), "demo-project"),
			terminalHandle: "term_xyz",
			source: "ask_user",
			questionText: "진행할까요? " + "배경 ".repeat(1500),
		});
		assert.match(body, /- 프로젝트: demo-project/);
		assert.match(body, /- 발신 터미널: term_xyz/);
		assert.match(body, /- 출처: ask_user/);
		assert.ok(Buffer.byteLength(body, "utf8") <= MAX_BODY_BYTES);
	});

	// ---- Two-way sync (docs/specs/2026-12-17-question-hub-two-way-design.md) ----

	const questionIdOf = (call) => /(?:질문 ID|Question ID): ([0-9a-f]{32})/.exec(call.body)?.[1];

	/** A shared ctx.ui stand-in: custom() resolves when its done is called, input() closes on its signal. */
	function fakeUi() {
		const ui = {
			custom(factory) {
				return new Promise((resolve) => {
					ui.localDone = (value) => resolve(value);
					ui.component = factory({}, {}, {}, (value) => resolve(value));
				});
			},
			input(title, _placeholder, opts) {
				ui.inputTitle = title;
				return new Promise((resolve) => {
					ui.localInput = resolve;
					opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
				});
			},
			notify() {},
		};
		ui.originalCustom = ui.custom;
		ui.originalInput = ui.input;
		return ui;
	}

	/** pi-ask-user 0.17's popup component for `input`, with its field names (AskComponent / BatchAskComponent). */
	function askComponent(input) {
		const entry = (q) => ({
			question: q.question,
			context: q.context?.trim() || undefined,
			options: (q.options ?? []).map((o) => ({ title: typeof o === "object" ? o.title : String(o).trim(), ...(o.description ? { description: o.description } : {}) })),
			allowMultiple: q.allowMultiple ?? false,
			allowFreeform: q.allowFreeform ?? true,
		});
		const allowComment = input.allowComment ?? false;
		return input.questions
			? { questions: input.questions.map((q) => ({ ...entry(q), question: q.question.trim() })), heading: input.question?.trim() || undefined, settings: { allowComment }, render: () => [] }
			: { ...entry(input), allowComment, render: () => [] };
	}
	/** What pi-ask-user does after tool_call: open one custom popup whose result is the tool's answer. */
	const openPopup = (ui, input) => ui.custom((_tui, _theme, _keys, _done) => askComponent(input));
	const answer = (t, id, args, terminal = "term_demo123") =>
		runRemoteAnswerCli(["answer", "--terminal", terminal, "--question-id", id, "--agent-dir", t.agentDir, ...args]);
	const parsed = (result) => JSON.parse(result.output);

	test("two-way: an ask_user answered in Pi sends one resolved status with the relay's question id", () => {
		assertNoStderr(() => {
			const t = setupActive();
			const ctx = branchCtx(t.projectDir, []);
			t.fire("before_agent_start", { prompt: "배포 준비" }, ctx);
			t.fire("tool_call", { toolName: "ask_user", toolCallId: "tc1", input: { question: "운영 배포?", options: ["진행", "보류"] } }, ctx);
			const id = questionIdOf(t.calls[0]);
			assert.match(id, /^[0-9a-f]{32}$/);
			assert.doesNotMatch(t.calls[0].body, /원격 답변/, "no remote line without a popup to close");
			t.api.events.emit("ask:answered", { question: "운영 배포?", response: { kind: "selection" } });
			const details = { question: "운영 배포?", options: [], response: { kind: "selection", selections: ["진행"] }, cancelled: false };
			t.fire("tool_result", { toolName: "ask_user", toolCallId: "tc1", details }, ctx);
			t.fire("tool_execution_end", { toolName: "ask_user", toolCallId: "tc1", result: { details } }, ctx);
			assert.equal(t.statuses.length, 1, "tool_result and tool_execution_end together send one status");
			const [status] = t.statuses;
			assert.deepEqual(status.args.slice(0, 6), ["orchestration", "send", "--to", "bot:lead", "--type", "status"]);
			assert.match(status.args[status.args.indexOf("--subject") + 1], /해결됨: 운영 배포\?/);
			assert.match(status.body, /^question-hub-status: resolved\n- terminal: term_demo123\n- source: ask_user\n/);
			assert.match(status.body, new RegExp(`- questionId: ${id}\\n- questionHash: [0-9a-f]{64}\\n- resolution: answered\\n`));
			assert.doesNotMatch(status.body, /진행|보류/, "the owner's choice stays in Pi");
			assert.equal(t.calls.length, 1);
		});
	});

	test("two-way: cancelled and skipped batch answers are reported per question", () => {
		assertNoStderr(() => {
			const t = setupActive();
			const ctx = branchCtx(t.projectDir, []);
			t.fire("tool_call", { toolName: "ask_user", toolCallId: "b1", input: { questions: [{ question: "A?", options: ["1", "2"] }, { question: "B?" }] } }, ctx);
			t.api.events.emit("ask:answered", { question: "A?", response: { kind: "selection" }, batch: { index: 0, total: 2 } });
			const answers = [{ status: "answered", response: { kind: "selection", selections: ["1"] } }, { status: "skipped" }];
			t.fire("tool_result", { toolName: "ask_user", toolCallId: "b1", details: { kind: "batch", questions: [], answers, cancelled: false } }, ctx);
			assert.match(t.statuses[0].body, /- resolution: answered,skipped\n/);
			assert.match(t.statuses[0].body, /1\. A\? → answered\n2\. B\? → skipped$/);

			t.fire("tool_call", { toolName: "ask_user", toolCallId: "c1", input: { question: "C?" } }, ctx);
			t.api.events.emit("ask:cancelled", { question: "C?" });
			t.fire("tool_result", { toolName: "ask_user", toolCallId: "c1", details: { cancelled: true, response: null } }, ctx);
			assert.equal(t.statuses.length, 2);
			assert.match(t.statuses[1].body, new RegExp(`- questionId: ${questionIdOf(t.calls[1])}\\n[^]*- resolution: cancelled\\n`));
		});
	});

	test("two-way: the owner's next direct prompt closes relayed decision requests; an Orca mail turn does not", () => {
		assertNoStderr(() => {
			const t = setupActive();
			const ctx = branchCtx(t.projectDir, []);
			t.fire("before_agent_start", { prompt: "릴리스" }, ctx);
			finish(t, {}, branchCtx(t.projectDir, [
				{ role: "user", content: "릴리스" },
				{ role: "assistant", content: "준비했습니다.\n결정 요청: 태그를 올릴까요?" },
			]));
			assert.equal(t.calls.length, 1);
			const id = questionIdOf(t.calls[0]);
			t.fire("input", { text: "You have 1 new orchestration message from bot:lead\n\n확인", source: "interactive" }, ctx);
			t.fire("before_agent_start", { prompt: "You have 1 new orchestration message from bot:lead\n\n확인", messageType: "user" }, ctx);
			assert.equal(t.statuses.length, 0, "a turn started by Orca mail leaves the card to the bot");
			t.fire("input", { text: "태그 올려", source: "interactive" }, ctx);
			t.fire("before_agent_start", { prompt: "태그 올려", messageType: "user" }, ctx);
			assert.equal(t.statuses.length, 1);
			assert.match(t.statuses[0].body, new RegExp(`- source: decision_request\\n- questionId: ${id}\\n`));
			assert.match(t.statuses[0].body, /- resolution: owner-input\n[^]*1\. 태그를 올릴까요\? → owner-input$/);
			t.fire("input", { text: "다음", source: "interactive" }, ctx);
			t.fire("before_agent_start", { prompt: "다음", messageType: "user" }, ctx);
			assert.equal(t.statuses.length, 1, "each decision closes once");
		});
	});

	const relayDecision = (t, ctx) => {
		t.fire("before_agent_start", { prompt: "릴리스" }, ctx);
		finish(t, {}, branchCtx(t.projectDir, [
			{ role: "user", content: "릴리스" },
			{ role: "assistant", content: "준비했습니다.\n결정 요청: 배포할까요?" },
		]));
	};

	test("two-way: only a prompt the owner typed closes decisions, not custom messages or extension prompts", () => {
		const t = setupActive();
		const ctx = branchCtx(t.projectDir, []);
		relayDecision(t, ctx);
		assert.equal(t.calls.length, 1);
		t.fire("before_agent_start", { messageType: "custom", message: { customType: "xiegent-bg:completion", content: "done" } }, ctx);
		t.fire("input", { text: "자동 진행", source: "extension" }, ctx);
		t.fire("before_agent_start", { prompt: "자동 진행", messageType: "user" }, ctx);
		assert.equal(t.statuses.length, 0);
		t.fire("input", { text: "배포해", source: "interactive" }, ctx);
		t.fire("before_agent_start", { prompt: "배포해", messageType: "user" }, ctx);
		assert.equal(t.statuses.length, 1);
		assert.match(t.statuses[0].body, /- resolution: owner-input\n/);
	});

	test("two-way: a blocked ask_user with no answer evidence sends no status", () => {
		const t = setupActive();
		const ui = fakeUi();
		const ctx = { ...branchCtx(t.projectDir, []), ui };
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "b1", input: { question: "막힘?", options: ["예", "아니오"] } }, ctx);
		assert.equal(t.calls.length, 1);
		t.fire("tool_execution_end", { toolName: "ask_user", toolCallId: "b1", isError: true, result: { content: [{ type: "text", text: "blocked" }] } }, ctx);
		assert.equal(t.statuses.length, 0);
		assert.equal(ui.custom, ui.originalCustom);
	});

	test("two-way: waiting details are not evidence of a cancellation", () => {
		const t = setupActive();
		const ctx = branchCtx(t.projectDir, []);
		for (const details of [{ cancelled: false, response: null }, { cancelled: false, answers: [] }]) {
			t.fire("tool_call", { toolName: "ask_user", input: { question: "Pending?" } }, ctx);
			t.fire("tool_execution_end", { toolName: "ask_user", isError: true, result: { details } }, ctx);
		}
		assert.equal(t.calls.length, 1);
		assert.equal(t.statuses.length, 0);
	});

	/** An exec whose question sends stay open until `release(ok)`; status sends complete at once. */
	function deferredExec() {
		const log = [];
		const waiting = [];
		const exec = (_bin, args) => {
			const type = args[args.indexOf("--type") + 1];
			const body = fs.readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
			if (type === "status") { log.push({ type, body }); return JSON.stringify({ ok: true, messageId: "s" }); }
			return new Promise((resolve, reject) => waiting.push((ok) => {
				log.push({ type, body });
				if (ok) resolve(JSON.stringify({ ok: true, messageId: "q" }));
				else reject(new Error("send failed"));
			}));
		};
		return { log, exec, release: async (ok) => { waiting.shift()(ok); await new Promise((r) => setTimeout(r, 10)); } };
	}

	test("two-way: a status waits for its question relay, and a failed relay sends no status", async () => {
		for (const ok of [true, false]) {
			const d = deferredExec();
			const t = setupActive({ exec: d.exec });
			const ctx = branchCtx(t.projectDir, []);
			t.fire("tool_call", { toolName: "ask_user", toolCallId: "o1", input: { question: "순서?", options: ["가", "나"] } }, ctx);
			t.api.events.emit("ask:answered", { question: "순서?", response: { kind: "selection" } });
			t.fire("tool_result", { toolName: "ask_user", toolCallId: "o1", details: { cancelled: false, response: {} } }, ctx);
			await new Promise((r) => setTimeout(r, 10));
			assert.equal(d.log.length, 0, "no status before the question finished");
			await d.release(ok);
			assert.deepEqual(d.log.map((e) => e.type), ok ? ["question", "status"] : ["question"]);
			// A decision whose relay failed is never closed by a later owner prompt.
			if (!ok) {
				relayDecision(t, ctx);
				await d.release(false);
				t.fire("input", { text: "다음", source: "interactive" }, ctx);
				t.fire("before_agent_start", { prompt: "다음", messageType: "user" }, ctx);
				assert.equal(d.log.filter((e) => e.type === "status").length, 0);
			}
		}
	});

	test("two-way: an owner reply during a decision send closes that id once the send succeeds", async () => {
		for (const ok of [true, false]) {
			const d = deferredExec();
			const t = setupActive({ exec: d.exec });
			const ctx = branchCtx(t.projectDir, []);
			relayDecision(t, ctx);
			t.fire("input", { text: "배포해", source: "interactive" }, ctx);
			t.fire("before_agent_start", { prompt: "배포해", messageType: "user" }, ctx);
			assert.equal(d.log.length, 0);
			await d.release(ok);
			assert.deepEqual(d.log.map((e) => e.type), ok ? ["question", "status"] : ["question"]);
			if (ok) assert.ok(d.log[1].body.includes("questionId: " + questionIdOf(d.log[0])));
		}
	});

	const mailTurn = "You have 1 new orchestration message from bot:lead\n\n답장";

	test("two-way: the same ask re-opened from Orca mail keeps the id the bot has and sends no new mail", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		const ctx = { ...branchCtx(t.projectDir, []), ui };
		const input = { question: "배포할까요?", options: ["진행", "보류"] };
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "e1", input }, ctx);
		const id = questionIdOf(t.calls[0]);
		// The call ends without an owner action (no status), so the bot's card for this id is still open.
		t.fire("tool_execution_end", { toolName: "ask_user", toolCallId: "e1", isError: true }, ctx);
		t.fire("before_agent_start", { prompt: mailTurn, messageType: "user" }, ctx);
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "e2", input }, ctx);
		assert.equal(t.calls.length, 1, "echo suppression kept");
		const popup = openPopup(ui, input);
		assert.equal(parsed(await answer(t, id, ["--option", "1"])).status, "applied");
		assert.deepEqual(await popup, { kind: "selection", selections: ["진행"] });
	});

	test("two-way: changed answer rules need a new id even with the same question and options", () => {
		const t = setupActive();
		const ctx = { ...branchCtx(t.projectDir, []), ui: fakeUi() };
		for (const [allowFreeform, allowComment] of [[false, false], [true, false], [true, true]]) {
			t.fire("before_agent_start", { prompt: mailTurn, messageType: "user" }, ctx);
			t.fire("tool_call", { toolName: "ask_user", input: { question: "Which?", options: ["A", "B"], allowFreeform, allowComment } }, ctx);
			t.fire("tool_execution_end", { toolName: "ask_user", isError: true }, ctx);
		}
		assert.equal(new Set(t.calls.map(questionIdOf)).size, 3);
		assert.doesNotMatch(t.calls[0].body, /--text|--comment/);
		assert.match(t.calls[1].body, /--text/);
		assert.match(t.calls[2].body, /--comment/);
	});

	test("two-way: numeric and boolean options occupy the same numbers in the relay and the popup", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		const input = { question: "Which?", options: [0, false, "OK"] };
		t.fire("tool_call", { toolName: "ask_user", input }, { ...branchCtx(t.projectDir, []), ui });
		assert.match(t.calls[0].body, /1\. 0\n2\. false\n3\. OK/);
		const popup = openPopup(ui, input);
		assert.equal(parsed(await answer(t, questionIdOf(t.calls[0]), ["--option", "3"])).status, "applied");
		assert.deepEqual(await popup, { kind: "selection", selections: ["OK"] });
	});

	test("two-way: a new question next to an already sent one relays the whole call with popup numbering", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		const ctx = { ...branchCtx(t.projectDir, []), ui };
		const a = { question: "A질문?", options: ["a1", "a2"] };
		const b = { question: "B질문?", options: ["b1", "b2"] };
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "w1", input: a }, ctx);
		t.fire("tool_result", { toolName: "ask_user", toolCallId: "w1", details: { cancelled: true } }, ctx);
		t.fire("before_agent_start", { prompt: mailTurn, messageType: "user" }, ctx);
		const input = { questions: [a, b] };
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "w2", input }, ctx);
		assert.equal(t.calls.length, 2);
		assert.match(t.calls[1].body, /Q1\. A질문\?[^]*Q2\. B질문\?/);
		assert.match(t.calls[1].body, /--q 1 \{--option <n> \| --text <text> \| --skip\} --q 2 /);
		const id = questionIdOf(t.calls[1]);
		const popup = openPopup(ui, input);
		assert.equal(parsed(await answer(t, id, ["--q", "1", "--option", "1", "--q", "2", "--option", "1"])).status, "applied");
		assert.deepEqual(await popup, [
			{ status: "answered", response: { kind: "selection", selections: ["a1"] } },
			{ status: "answered", response: { kind: "selection", selections: ["b1"] } },
		]);
	});

	/** An exec that records each question body at once and holds its send open until `release(ok)`. */
	function heldExec() {
		const bodies = [];
		const statuses = [];
		const waiting = [];
		const exec = (_bin, args) => {
			const body = fs.readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
			if (args[args.indexOf("--type") + 1] === "status") { statuses.push(body); return JSON.stringify({ ok: true, messageId: "s" }); }
			bodies.push(body);
			return new Promise((resolve, reject) => waiting.push((ok) => (ok ? resolve(JSON.stringify({ ok: true, messageId: "q" })) : reject(new Error("send failed")))));
		};
		return { bodies, statuses, exec, release: async (ok) => { waiting.shift()(ok); await new Promise((r) => setTimeout(r, 10)); } };
	}

	test("two-way: the same ask reopened while its first relay is in flight keeps that id and sends one mail", async () => {
		const h = heldExec();
		const t = setupActive({ exec: h.exec, pollMs: 10 });
		const ui = fakeUi();
		const ctx = { ...branchCtx(t.projectDir, []), ui };
		const input = { question: "비행 중?", options: ["예", "아니오"] };
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "h1", input }, ctx);
		assert.equal(h.bodies.length, 1);
		const id = questionIdOf({ body: h.bodies[0] });
		t.fire("before_agent_start", { prompt: mailTurn, messageType: "user" }, ctx);
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "h2", input }, ctx);
		assert.equal(h.bodies.length, 1, "no second mail while the first relay runs");
		await h.release(true);
		const popup = openPopup(ui, input);
		assert.equal(parsed(await answer(t, id, ["--option", "1"])).status, "applied");
		assert.deepEqual(await popup, { kind: "selection", selections: ["예"] });
		assert.equal(h.bodies.length, 1);
	});

	for (const how of ["remote answer", "local cancel"]) {
		test(`two-way: an ask closed by ${how} while its relay is held is not reused by the reopened ask`, async () => {
			const h = heldExec();
			const t = setupActive({ exec: h.exec, pollMs: 10 });
			const ui = fakeUi();
			const ctx = { ...branchCtx(t.projectDir, []), ui };
			const input = { question: "닫힌 카드?", options: ["예", "아니오"] };
			t.fire("tool_call", { toolName: "ask_user", toolCallId: "k1", input }, ctx);
			const first = questionIdOf({ body: h.bodies[0] });
			if (how === "remote answer") {
				const popup = openPopup(ui, input);
				assert.equal(parsed(await answer(t, first, ["--option", "1"])).status, "applied");
				const response = await popup;
				t.fire("tool_result", { toolName: "ask_user", toolCallId: "k1", details: { cancelled: false, response } }, ctx);
			} else {
				t.api.events.emit("ask:cancelled", { question: "닫힌 카드?" });
				t.fire("tool_result", { toolName: "ask_user", toolCallId: "k1", details: { cancelled: true } }, ctx);
			}
			t.fire("before_agent_start", { prompt: mailTurn, messageType: "user" }, ctx);
			t.fire("tool_call", { toolName: "ask_user", toolCallId: "k2", input }, ctx);
			await h.release(true);
			assert.equal(h.bodies.length, 2, "the reopened ask gets its own mail");
			const second = questionIdOf({ body: h.bodies[1] });
			assert.notEqual(second, first);
			if (how === "local cancel") {
				assert.equal(h.statuses.length, 1);
				assert.match(h.statuses[0], new RegExp(`- questionId: ${first}\\n`));
			} else assert.equal(h.statuses.length, 0);
			await h.release(true);
		});
	}

	test("two-way: after a relay fails, the next identical ask sends a new mail with a new id", async () => {
		const h = heldExec();
		const t = setupActive({ exec: h.exec, pollMs: 10 });
		const ui = fakeUi();
		const ctx = { ...branchCtx(t.projectDir, []), ui };
		const input = { question: "실패 후?", options: ["예", "아니오"] };
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "x1", input }, ctx);
		await h.release(false);
		t.fire("before_agent_start", { prompt: mailTurn, messageType: "user" }, ctx);
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "x2", input }, ctx);
		assert.equal(h.bodies.length, 2);
		assert.notEqual(questionIdOf({ body: h.bodies[1] }), questionIdOf({ body: h.bodies[0] }));
		await h.release(true);
	});

	test("two-way: questions mailed separately and re-asked together get one mail with the new id", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		const ctx = { ...branchCtx(t.projectDir, []), ui };
		const a = { question: "A따로?", options: ["a1", "a2"] };
		const b = { question: "B따로?", options: ["b1", "b2"] };
		for (const [n, q] of [["s1", a], ["s2", b]]) {
			t.fire("tool_call", { toolName: "ask_user", toolCallId: n, input: q }, ctx);
			t.fire("tool_execution_end", { toolName: "ask_user", toolCallId: n, isError: true }, ctx);
		}
		assert.equal(t.calls.length, 2);
		t.fire("before_agent_start", { prompt: mailTurn, messageType: "user" }, ctx);
		const input = { questions: [a, b] };
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "s3", input }, ctx);
		assert.equal(t.calls.length, 3);
		assert.match(t.calls[2].body, /Q1\. A따로\?[^]*Q2\. B따로\?/);
		const id = questionIdOf(t.calls[2]);
		assert.ok(id && id !== questionIdOf(t.calls[0]) && id !== questionIdOf(t.calls[1]));
		const popup = openPopup(ui, input);
		assert.equal(parsed(await answer(t, id, ["--q", "1", "--option", "1", "--q", "2", "--option", "1"])).status, "applied");
		assert.equal((await popup).length, 2);
	});

	test("two-way: an ask answered in Pi and asked again from Orca mail gets a new mail and id", () => {
		const t = setupActive();
		const ui = fakeUi();
		const ctx = { ...branchCtx(t.projectDir, []), ui };
		const input = { question: "다시?", options: ["예", "아니오"] };
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "n1", input }, ctx);
		t.api.events.emit("ask:answered", { question: "다시?", response: { kind: "selection" } });
		t.fire("tool_result", { toolName: "ask_user", toolCallId: "n1", details: { cancelled: false, response: {} } }, ctx);
		assert.equal(t.statuses.length, 1);
		t.fire("before_agent_start", { prompt: mailTurn, messageType: "user" }, ctx);
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "n2", input }, ctx);
		assert.equal(t.calls.length, 2);
		assert.notEqual(questionIdOf(t.calls[1]), questionIdOf(t.calls[0]));
	});

	test("two-way: allowMultiple is shown as multi-select and in the remote usage", () => {
		const t = setupActive();
		const ui = fakeUi();
		t.fire("tool_call", { toolName: "ask_user", input: { question: "고를 것?", options: ["A", "B"], allowMultiple: true, allowFreeform: false } }, { ...branchCtx(t.projectDir, []), ui });
		assert.match(t.calls[0].body, new RegExp(`고를 것\\? \\(${HUB_TEXT.ko.multi}\\)`));
		assert.match(t.calls[0].body, /--option <n> \[--option <n>\.\.\.\]\n/);
	});
	test("two-way: a remote answer closes the popup with the official value, sends no status and restores ctx.ui", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		const ctx = { ...branchCtx(t.projectDir, []), ui };
		const input = { question: "운영 배포?", options: [{ title: "진행 (추천)", description: "즉시" }, { title: "보류" }], allowComment: true };
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "r1", input }, ctx);
		assert.notEqual(ui.custom, ui.originalCustom, "custom is wrapped while the call runs");
		const id = questionIdOf(t.calls[0]);
		assert.match(t.calls[0].body, new RegExp(`- 원격 답변: question-hub\\.ts answer --terminal term_demo123 --question-id ${id} --option <n>`));
		const popup = openPopup(ui, input);
		const result = await answer(t, id, ["--option", "1", "--comment", "좋아요"]);
		assert.deepEqual(parsed(result), { ok: true, questionId: id, status: "applied" });
		assert.equal(result.code, 0);
		assert.deepEqual(await popup, { kind: "selection", selections: ["진행 (추천)"], comment: "좋아요" });
		t.api.events.emit("ask:answered", { question: "운영 배포?", response: { kind: "selection" } });
		t.fire("tool_result", { toolName: "ask_user", toolCallId: "r1", details: { cancelled: false, response: {} } }, ctx);
		assert.equal(t.statuses.length, 0, "the bot answered it, so no echo status");
		assert.equal(ui.custom, ui.originalCustom);
		assert.equal(ui.input, ui.originalInput);
		assert.equal(parsed(await answer(t, id, ["--option", "2", "--wait-ms", "0"])).error, "no-pending", "one use only");
	});

	const remoteCases = [
		{
			name: "multi-select by label",
			input: { question: "고를 것?", options: ["A", "B", "C"], allowMultiple: true },
			args: ["--select", "A", "--select", "C"],
			want: { kind: "selection", selections: ["A", "C"] },
		},
		{
			name: "free text on a question with options",
			input: { question: "방식?", options: ["기본"] },
			args: ["--text", " 직접 입력 "],
			want: { kind: "freeform", text: "직접 입력" },
		},
		{
			name: "batch with an answer, free text and a skip",
			input: { questions: [{ question: "Q1", options: ["x", "y"] }, { question: "Q2" }, { question: "Q3", options: ["m"] }] },
			args: ["--q", "1", "--option", "2", "--q", "2", "--text", "자유", "--q", "3", "--skip"],
			want: [
				{ status: "answered", response: { kind: "selection", selections: ["y"] } },
				{ status: "answered", response: { kind: "freeform", text: "자유" } },
				{ status: "skipped" },
			],
		},
	];
	for (const c of remoteCases) {
		test(`two-way: remote ${c.name} reaches the popup as pi-ask-user's own value`, async () => {
			const t = setupActive({ pollMs: 10 });
			const ui = fakeUi();
			t.fire("tool_call", { toolName: "ask_user", input: c.input }, { ...branchCtx(t.projectDir, []), ui });
			const popup = openPopup(ui, c.input);
			assert.equal(parsed(await answer(t, questionIdOf(t.calls[0]), c.args)).status, "applied");
			assert.deepEqual(await popup, c.want);
		});
	}

	test("two-way: a question without options closes its input dialog and returns the remote text", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		t.fire("tool_call", { toolName: "ask_user", input: { question: "이름?", context: "가입" } }, { ...branchCtx(t.projectDir, []), ui });
		const toolSignal = new AbortController().signal;
		const reply = ui.input("이름?\n\nContext:\n가입", "Type your answer...", { signal: toolSignal });
		assert.equal(parsed(await answer(t, questionIdOf(t.calls[0]), ["--text", "홍길동"])).status, "applied");
		assert.equal(await reply, "홍길동");
		assert.equal(toolSignal.aborted, false, "the tool's own signal is untouched, so pi-ask-user keeps the answer");
	});

	test("two-way: another extension's popup opened first passes through and only the ask_user popup takes the answer", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		const input = { question: "배포 범위?", options: ["일부", "전체"] };
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "f1", input }, { ...branchCtx(t.projectDir, []), ui });
		let foreign = "(open)";
		openPopup(ui, { question: "보기 범위?", options: ["전체", "일부"] }).then((v) => (foreign = v));
		const popup = openPopup(ui, input);
		assert.deepEqual(parsed(await answer(t, questionIdOf(t.calls[0]), ["--option", "1"])), { ok: true, questionId: questionIdOf(t.calls[0]), status: "applied" });
		assert.deepEqual(await popup, { kind: "selection", selections: ["일부"] });
		assert.equal(foreign, "(open)");
	});

	test("two-way: identical labels do not match a popup with different context or answer rules", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		const input = { question: "Deploy?", context: "staging", options: [{ title: "Yes", description: "staging only" }], allowComment: true };
		t.fire("tool_call", { toolName: "ask_user", input }, { ...branchCtx(t.projectDir, []), ui });
		const received = [];
		for (const foreign of [{ context: "production" }, { allowFreeform: false }, { allowComment: false }, { options: ["Yes"] }]) {
			openPopup(ui, { ...input, ...foreign }).then((v) => received.push(v));
		}
		openPopup(ui, input).then((v) => received.push({ own: v }));
		assert.equal(parsed(await answer(t, questionIdOf(t.calls[0]), ["--text", "go"])).status, "applied");
		assert.deepEqual(received, [{ own: { kind: "freeform", text: "go" } }]);
	});

	test("two-way: when only another popup is open the remote answer is never applied and times out", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		t.fire("tool_call", { toolName: "ask_user", input: { question: "배포 범위?", options: ["일부", "전체"] } }, { ...branchCtx(t.projectDir, []), ui });
		let foreign = "(open)";
		ui.custom(() => ({ title: "다른 확장", items: ["전체"], render: () => [] })).then((v) => (foreign = v));
		assert.equal(parsed(await answer(t, questionIdOf(t.calls[0]), ["--option", "1", "--wait-ms", "300"])).error, "timeout");
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(foreign, "(open)");
	});

	test("two-way: only the input dialog with pi-ask-user's exact prompt is captured", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		t.fire("tool_call", { toolName: "ask_user", input: { question: "이름?" } }, { ...branchCtx(t.projectDir, []), ui });
		let other = "(open)";
		ui.input("이름? 다른 양식", "Type your answer...").then((v) => (other = v));
		const reply = ui.input("이름?", "Type your answer...");
		assert.equal(parsed(await answer(t, questionIdOf(t.calls[0]), ["--text", "홍길동"])).status, "applied");
		assert.equal(await reply, "홍길동");
		assert.equal(other, "(open)");
	});

	test("two-way: --comment needs pi-ask-user's allowComment, and the popup's own setting wins", async () => {
		const saved = process.env.PI_ASK_USER_ALLOW_COMMENT;
		delete process.env.PI_ASK_USER_ALLOW_COMMENT;
		try {
			const run = async (input, popupInput = input) => {
				const t = setupActive({ pollMs: 10 });
				const ui = fakeUi();
				t.fire("tool_call", { toolName: "ask_user", input }, { ...branchCtx(t.projectDir, []), ui });
				const popup = openPopup(ui, popupInput);
				return { result: parsed(await answer(t, questionIdOf(t.calls[0]), ["--option", "1", "--comment", "메모"])), popup };
			};
			const plain = { question: "주석?", options: ["예", "아니오"] };
			assert.equal((await run(plain)).result.error, "invalid-answer");
			const on = await run({ ...plain, allowComment: true });
			assert.equal(on.result.status, "applied");
			assert.deepEqual(await on.popup, { kind: "selection", selections: ["예"], comment: "메모" });
			// Comments enabled outside the call (env or ask-user.json) show up on the popup component.
			const viaPopup = await run(plain, { ...plain, allowComment: true });
			assert.equal(viaPopup.result.status, "applied");
			assert.deepEqual(await viaPopup.popup, { kind: "selection", selections: ["예"], comment: "메모" });
		} finally {
			if (saved === undefined) delete process.env.PI_ASK_USER_ALLOW_COMMENT;
			else process.env.PI_ASK_USER_ALLOW_COMMENT = saved;
		}
	});

	test("two-way: invalid remote answers are refused and the popup stays open for a valid one", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		t.fire("tool_call", { toolName: "ask_user", input: { question: "골라요", options: ["가", "나"], allowFreeform: false } }, { ...branchCtx(t.projectDir, []), ui });
		const id = questionIdOf(t.calls[0]);
		const popup = openPopup(ui, { question: "골라요", options: ["가", "나"], allowFreeform: false });
		const refused = async (args, error, terminal) => assert.equal(parsed(await answer(t, args.id ?? id, args.argv, terminal)).error, error);
		await refused({ id: "0".repeat(32), argv: ["--option", "1"] }, "no-pending");
		await refused({ id: "not-hex", argv: ["--option", "1"] }, "bad-question-id");
		await refused({ argv: ["--option", "1"] }, "no-pending", "term_other");
		await refused({ argv: ["--option", "1"] }, "bad-terminal", "term\u0007x");
		await refused({ argv: ["--select", "다"] }, "invalid-answer");
		await refused({ argv: ["--option", "9"] }, "invalid-answer");
		await refused({ argv: ["--option", "1", "--option", "2"] }, "invalid-answer");
		await refused({ argv: ["--text", "자유"] }, "invalid-answer");
		await refused({ argv: ["--skip"] }, "invalid-answer");
		await refused({ argv: ["--option", "1", "--comment", "bell\u0007"] }, "invalid-answer");
		await refused({ argv: ["--option", "1", "--comment", "가".repeat(1400)] }, "invalid-answer");
		await refused({ argv: ["--select", "가\u0000"] }, "bad-args");
		await refused({ argv: ["--bogus", "1"] }, "bad-args");

		// A file dropped next to the CLI with another terminal is refused by the session too.
		const { dir } = resolveRemoteChannel(t.agentDir, "term_demo123", false);
		const submission = "c".repeat(32);
		fs.writeFileSync(path.join(dir, `answer-${id}.json`), JSON.stringify({ v: 1, terminal: "term_other", questionId: id, submission, answers: [{ select: ["가"] }] }), { mode: 0o600 });
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, `result-${id}-${submission}.json`), "utf8")), { v: 1, questionId: id, status: "rejected", reason: "bad-terminal" });

		assert.equal(parsed(await answer(t, id, ["--option", "2"])).status, "applied");
		assert.deepEqual(await popup, { kind: "selection", selections: ["나"] });
	});

	test("two-way: of two racing answers only the first is published and applied once", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		t.fire("tool_call", { toolName: "ask_user", input: { question: "하나만", options: ["1", "2"] } }, { ...branchCtx(t.projectDir, []), ui });
		const id = questionIdOf(t.calls[0]);
		const popup = openPopup(ui, { question: "하나만", options: ["1", "2"] });
		const [first, second] = await Promise.all([
			answer(t, id, ["--option", "1", "--wait-ms", "0"]),
			answer(t, id, ["--option", "2", "--wait-ms", "0"]),
		]);
		assert.deepEqual(parsed(first), { ok: true, questionId: id, status: "queued" });
		assert.equal(parsed(second).error, "already-answered");
		assert.deepEqual(await popup, { kind: "selection", selections: ["1"] });
	});

	test("two-way: a remote answer carrying a design-gate phrase is rejected and records no approval", async () => {
		const saved = { approval: process.env[DESIGN_APPROVAL_ENV], gate: process.env.XIEGENT_DESIGN_GATE, depth: process.env.PI_TASK_DEPTH };
		delete process.env[DESIGN_APPROVAL_ENV];
		delete process.env.XIEGENT_DESIGN_GATE;
		delete process.env.PI_TASK_DEPTH;
		try {
			const t = setupActive({ pollMs: 10 });
			designGateExtension(t.api);
			fs.mkdirSync(path.join(t.projectDir, ".pi"), { recursive: true });
			fs.writeFileSync(path.join(t.projectDir, ".pi", "design-gate.json"), JSON.stringify({ paths: ["design/**"] }));
			const ui = fakeUi();
			const ctx = { ...branchCtx(t.projectDir, []), ui };
			const input = { question: "홈 화면 시안을 어떻게 진행할까요?", options: ["A안", "B안"], allowComment: true };
			t.fire("tool_call", { toolName: "ask_user", toolCallId: "dg1", input }, ctx);
			const id = questionIdOf(t.calls[0]);
			const state = { value: "(open)" };
			const popup = openPopup(ui, input).then((v) => (state.value = v));
			for (const args of [["--text", "디자인 승인"], ["--text", "디자인 생략"], ["--option", "1", "--comment", "디자인 승인"]]) {
				assert.deepEqual(parsed(await answer(t, id, args)), { ok: false, error: "rejected", reason: "design-gate" }, args.join(" "));
			}
			assert.equal(state.value, "(open)");
			assert.equal(process.env[DESIGN_APPROVAL_ENV], undefined);
			// Control: a plain option still applies and is not an approval.
			assert.equal(parsed(await answer(t, id, ["--option", "1"])).status, "applied");
			const response = await popup;
			assert.deepEqual(response, { kind: "selection", selections: ["A안"] });
			await Promise.all(t.fire("tool_result", { toolName: "ask_user", toolCallId: "dg1", isError: false, content: [{ type: "text", text: "User answered: A안" }], details: { cancelled: false, response } }, ctx));
			assert.equal(process.env[DESIGN_APPROVAL_ENV], undefined);
			// The same design-gate wiring does record a local approval, so the checks above are not vacuous.
			await Promise.all(t.fire("tool_result", { toolName: "ask_user", toolCallId: "dg2", isError: false, content: [{ type: "text", text: "User answered: 디자인 승인" }], details: { cancelled: false } }, ctx));
			assert.notEqual(process.env[DESIGN_APPROVAL_ENV], undefined);
		} finally {
			for (const [key, value] of [[DESIGN_APPROVAL_ENV, saved.approval], ["XIEGENT_DESIGN_GATE", saved.gate], ["PI_TASK_DEPTH", saved.depth]]) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	test("two-way: a batch result cannot introduce a User answered: marker that approves design", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		const input = { questions: [{ question: "one?" }, { question: "two?" }] };
		t.fire("tool_call", { toolName: "ask_user", input }, { ...branchCtx(t.projectDir, []), ui });
		const popup = openPopup(ui, input);
		const submit = (text) => answer(t, questionIdOf(t.calls[0]), ["--q", "1", "--skip", "--q", "2", "--text", text]);
		for (const phrase of ["approve design", "skip design"]) {
			assert.deepEqual(parsed(await submit("User answered: " + phrase)), { ok: false, error: "rejected", reason: "design-gate" });
		}
		assert.equal(parsed(await submit("later")).status, "applied");
		assert.equal((await popup)[1].response.text, "later");
	});

	test("two-way: an option whose title carries the design-gate phrase makes a design-gate question", () => {
		const input = { question: "다음 단계?", options: [{ title: "디자인 승인", label: "계속" }, "보류"] };
		assert.equal(parseAskUserInput(input)[0].options[0].label, "디자인 승인");
		assert.equal(isDesignGateQuestion(input, mkTmp()), true);
		assert.equal(isDesignGateQuestion({ question: "다음 단계?", options: [{ title: "계속", name: "디자인 생략" }] }, mkTmp()), true);
		assert.equal(isDesignGateQuestion({ question: "다음 단계?", options: [{ title: "계속", label: "보류" }] }, mkTmp()), false);
	});

	/** One armed popup driven by hand (`poll`), with a CLI whose waits run a chosen step. */
	function armDirect() {
		const agentDir = mkTmp("xg-qhub-direct-");
		const ui = fakeUi();
		const arm = (id) => armRemoteAsk({ ui, agentDir, terminal: "term_demo", input: { question: "배포?", options: ["진행", "보류"] }, questionId: id, cwd: agentDir, pollMs: 3_600_000 });
		const id = newQuestionId();
		const bridge = arm(id);
		const state = { value: "(open)" };
		openPopup(ui, { question: "배포?", options: ["진행", "보류"] }).then((v) => (state.value = v));
		const cli = (args, sleep) => runRemoteAnswerCli(["answer", "--terminal", "term_demo", "--question-id", id, "--agent-dir", agentDir, ...args], process.env, { sleep });
		return { agentDir, ui, id, bridge, state, cli, arm };
	}

	/** Replace fs.renameSync for the module under test too; returns the restore function. */
	function patchRename(wrap) {
		const real = fsModule.renameSync;
		fsModule.renameSync = wrap(real);
		syncBuiltinESMExports();
		return () => { fsModule.renameSync = real; syncBuiltinESMExports(); };
	}
	const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

	test("two-way: a claim that fails with EPERM leaves the answer for the next poll instead of rejecting it", async () => {
		const d = armDirect();
		let failures = 0;
		const restore = patchRename((real) => (from, to) => {
			if (failures === 0 && path.basename(String(from)) === `answer-${d.id}.json`) {
				failures++;
				throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
			}
			return real(from, to);
		});
		try {
			const result = await d.cli(["--option", "1", "--wait-ms", "2000"], async () => { d.bridge.poll(); await tick(); });
			assert.equal(failures, 1);
			assert.deepEqual(parsed(result), { ok: true, questionId: d.id, status: "applied" });
			assert.deepEqual(d.state.value, { kind: "selection", selections: ["진행"] });
		} finally {
			restore();
			d.bridge.dispose();
		}
	});

	test("two-way: a session claim just before the CLI withdraws is reported as applied, not timeout", async () => {
		const d = armDirect();
		let interleaved = false;
		const restore = patchRename((real) => (from, to) => {
			if (!interleaved && path.basename(String(from)) === `answer-${d.id}.json`) {
				interleaved = true;
				d.bridge.poll();
			}
			return real(from, to);
		});
		try {
			const result = await d.cli(["--option", "1", "--wait-ms", "1"], tick);
			assert.equal(interleaved, true);
			assert.deepEqual(d.state.value, { kind: "selection", selections: ["진행"] });
			assert.deepEqual(parsed(result), { ok: true, questionId: d.id, status: "applied" });
		} finally {
			restore();
			d.bridge.dispose();
		}
	});

	test("two-way: an unconfirmed submission cannot arrive after repeated EPERM prevents withdrawal", async () => {
		const d = armDirect();
		const realNow = Date.now;
		let now = realNow();
		let locked = true;
		const restore = patchRename((real) => (from, to) => {
			if (locked && path.basename(String(from)) === `answer-${d.id}.json`) {
				throw Object.assign(new Error("locked"), { code: "EPERM" });
			}
			return real(from, to);
		});
		try {
			Date.now = () => now;
			const result = await d.cli(["--option", "1", "--wait-ms", "1"], async (ms) => { now += ms; });
			assert.equal(parsed(result).error, "unconfirmed");
			locked = false;
			d.bridge.poll();
			await tick();
			assert.equal(d.state.value, "(open)");
			assert.equal(d.bridge.resolvedRemotely, false);
		} finally {
			Date.now = realNow;
			restore();
			d.bridge.dispose();
		}
	});

	test("two-way: an answer nobody claims is withdrawn and reported as timeout", async () => {
		const d = armDirect();
		assert.equal(parsed(await d.cli(["--option", "1", "--wait-ms", "1"], tick)).error, "timeout");
		d.bridge.poll();
		await tick();
		assert.equal(d.state.value, "(open)");
		d.bridge.dispose();
	});

	test("two-way: arming the next question does not take the applied result from the first CLI", async () => {
		const d = armDirect();
		let next;
		let step = 0;
		const result = await d.cli(["--option", "2"], async () => {
			if (step++ > 0) return tick();
			d.bridge.poll();
			d.bridge.dispose();
			next = d.arm(newQuestionId());
		});
		assert.ok(next, "the next question armed while the CLI waited");
		assert.deepEqual(parsed(result), { ok: true, questionId: d.id, status: "applied" });
		assert.deepEqual(d.state.value, { kind: "selection", selections: ["보류"] });
		next.dispose();
	});

	test("two-way: a second answer after the first was applied gets closed and the first still gets applied", async () => {
		const d = armDirect();
		let second;
		let step = 0;
		const first = await d.cli(["--option", "1"], async () => {
			if (step++ > 0) return tick();
			d.bridge.poll();
			let inner = 0;
			second = await d.cli(["--option", "2"], async () => {
				if (inner++ === 0) d.bridge.dispose(); // tool_result: the session closes the question
				await tick();
			});
		});
		assert.deepEqual(parsed(first), { ok: true, questionId: d.id, status: "applied" });
		assert.ok(["closed", "already-answered"].includes(parsed(second).error), second.output);
		assert.deepEqual(d.state.value, { kind: "selection", selections: ["진행"] });
	});

	test("two-way: when the owner answers in Pi first, a late remote answer gets closed and the status is sent", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		const ctx = { ...branchCtx(t.projectDir, []), ui };
		t.fire("tool_call", { toolName: "ask_user", toolCallId: "l1", input: { question: "먼저", options: ["1", "2"] } }, ctx);
		const id = questionIdOf(t.calls[0]);
		const popup = openPopup(ui, { question: "먼저", options: ["1", "2"] });
		ui.localDone({ kind: "selection", selections: ["2"] });
		assert.deepEqual(await popup, { kind: "selection", selections: ["2"] });
		const late = answer(t, id, ["--option", "1", "--wait-ms", "2000"]);
		await new Promise((resolve) => setTimeout(resolve, 40));
		t.fire("tool_result", { toolName: "ask_user", toolCallId: "l1", details: { cancelled: false, response: { kind: "selection" } } }, ctx);
		assert.equal(parsed(await late).error, "closed");
		assert.equal(t.statuses.length, 1);
		assert.match(t.statuses[0].body, /- resolution: answered\n/);
	});

	test("two-way: excluded projects, design approvals and a linked channel never arm the bridge", async () => {
		const t = setupActive({ pollMs: 10 });
		const ui = fakeUi();
		const ctx = { ...branchCtx(t.projectDir, []), ui };
		t.fire("tool_call", { toolName: "ask_user", input: { question: "시안?", options: ["디자인 승인", "디자인 생략"] } }, ctx);
		assert.equal(ui.custom, ui.originalCustom, "design-gate approvals stay local");

		const linkTarget = mkTmp("xg-qhub-link-target-");
		fs.symlinkSync(linkTarget, path.join(t.agentDir, "question-hub"), process.platform === "win32" ? "junction" : "dir");
		t.fire("tool_call", { toolName: "ask_user", input: { question: "링크?", options: ["1"] } }, ctx);
		assert.equal(ui.custom, ui.originalCustom, "a linked channel directory is refused");
		assert.doesNotMatch(t.calls.at(-1).body, /원격 답변/);
		assert.deepEqual(fs.readdirSync(linkTarget), []);
		assert.deepEqual(resolveRemoteChannel(t.agentDir, "term_demo123", false), { error: "unsafe" });
		assert.equal(parsed(await answer(t, questionIdOf(t.calls.at(-1)), ["--option", "1"])).error, "unsafe-path");
		const link = path.join(t.agentDir, "question-hub");
		try { fs.unlinkSync(link); } catch { fs.rmdirSync(link); }

		const before = t.calls.length;
		fs.writeFileSync(path.join(t.agentDir, QUESTION_HUB_CONFIG_FILE), JSON.stringify({ excludeProjects: [path.basename(t.projectDir)] }));
		t.fire("tool_call", { toolName: "ask_user", input: { question: "회사?", options: ["1"] } }, ctx);
		assert.equal(t.calls.length, before, "excluded folders relay nothing");
		assert.equal(ui.custom, ui.originalCustom);
		assert.equal(fs.existsSync(path.join(t.agentDir, "question-hub")), false);
	});

	test("two-way: POSIX refuses a channel directory other users can read", { skip: process.platform === "win32" }, () => {
		const agentDir = mkTmp("xg-qhub-perm-");
		const { dir } = resolveRemoteChannel(agentDir, "term_1", true);
		fs.chmodSync(dir, 0o755);
		assert.deepEqual(resolveRemoteChannel(agentDir, "term_1", false), { error: "unsafe" });
	});

	test("two-way: option names follow pi-ask-user and the CLI entry runs under node", async () => {
		assert.deepEqual(remoteQuestionsFromAskInput({ question: " Q ", options: [{ label: "L", title: "T" }, 3, " "] }), {
			batch: false, questions: [{ question: "Q", options: ["T", "3"], allowMultiple: false, allowFreeform: true }],
		});
		assert.equal(remoteQuestionsFromAskInput({ questions: [{ question: "only one" }] }), undefined, "a batch needs 2-4");
		assert.equal(remoteQuestionsFromAskInput({ questions: [{ question: "A" }, { question: "a" }] }), undefined, "duplicates are rejected");
		const pending = { v: 1, terminal: "t", questionId: "a".repeat(32), batch: false, questions: [{ question: "Q", options: ["x"], allowMultiple: false, allowFreeform: true }] };
		assert.deepEqual(validateRemoteAnswer(pending, { v: 1, terminal: "t", questionId: "b".repeat(32), answers: [{ select: ["x"] }] }, "t"), { ok: false, reason: "bad-question-id" });
		assert.deepEqual(validateRemoteAnswer(pending, { v: 1, terminal: "t", questionId: "a".repeat(32), answers: [{ select: ["x"], extra: 1 }] }, "t"), { ok: false, reason: "invalid-answer" });

		const { execFileSync } = await import("node:child_process");
		const script = path.join(import.meta.dirname, "..", "extensions", "xiegent-ux", "question-hub", "question-hub.ts");
		let output = "";
		try {
			execFileSync(process.execPath, [script, "answer", "--terminal", "term_1", "--question-id", "nope"], { encoding: "utf8", windowsHide: true });
		} catch (error) {
			assert.equal(error.status, 1);
			output = error.stdout;
		}
		assert.deepEqual(JSON.parse(output), { ok: false, error: "bad-question-id" });
	});
});

describe("question-hub project exclusion (excludeProjects / excludePaths)", () => {
	// 가짜 임시 경로만 쓴다: 실제 회사 프로젝트 폴더는 만들거나 건드리지 않는다.
	const root = path.join(os.tmpdir(), "xg-qhub-fake-root");
	const corp = path.join(root, "Corp-App");

	function agentWith(config) {
		const agentDir = mkTmp("xg-qhub-excl-");
		fs.writeFileSync(path.join(agentDir, QUESTION_HUB_CONFIG_FILE), JSON.stringify({ bot: "lead", ...config }));
		return agentDir;
	}

	test("excludeProjects matches any folder name in cwd, case-insensitively", () => {
		const agentDir = agentWith({ excludeProjects: ["corp-app"] });
		assert.equal(isProjectExcluded(corp, {}, agentDir), true);
		// Orca 작업 폴더처럼 프로젝트 이름 아래 브랜치 폴더에서 실행해도 제외된다.
		assert.equal(isProjectExcluded(path.join(corp, "feature-x"), {}, agentDir), true);
		assert.equal(isProjectExcluded(path.join(root, "Corp-App-tools"), {}, agentDir), false);
		assert.equal(isProjectExcluded(path.join(root, "side-project"), {}, agentDir), false);
	});

	test("excludePaths matches the path itself and its children only", () => {
		const agentDir = agentWith({ excludePaths: [corp.toUpperCase()] });
		assert.equal(isProjectExcluded(corp, {}, agentDir), true);
		assert.equal(isProjectExcluded(path.join(corp, "sub", "dir"), {}, agentDir), true);
		assert.equal(isProjectExcluded(`${corp}-sibling`, {}, agentDir), false);
		assert.equal(isProjectExcluded(root, {}, agentDir), false);
	});

	test("excludePaths matches through a symbolic link or junction in either direction", () => {
		const real = fs.realpathSync(mkTmp("xg-qhub-real-"));
		const link = path.join(mkTmp("xg-qhub-link-"), "alias");
		// junction은 Windows에서 권한 없이 만들 수 있고, POSIX에서는 일반 심볼릭 링크가 된다.
		fs.symlinkSync(real, link, "junction");
		try {
			// 설정은 링크, 실행 위치는 실제 경로(POSIX에서 chdir 뒤 process.cwd()가 돌려주는 형태)
			assert.equal(isProjectExcluded(path.join(real, "sub"), {}, agentWith({ excludePaths: [link] })), true);
			// 설정은 실제 경로, 실행 위치는 링크 경로
			assert.equal(isProjectExcluded(link, {}, agentWith({ excludePaths: [real] })), true);
		} finally {
			fs.rmSync(link, { force: true });
		}
	});

	test("on POSIX a backslash is part of a folder name, not a separator", { skip: process.platform === "win32" }, () => {
		assert.equal(isProjectExcluded(path.join(root, "public\\corp"), {}, agentWith({ excludeProjects: ["corp"] })), false);
		const odd = agentWith({ excludePaths: [path.join(root, "corp\\")] });
		assert.equal(isProjectExcluded(path.join(root, "corp", "sub"), {}, odd), false);
		assert.equal(isProjectExcluded(path.join(root, "corp\\", "sub"), {}, odd), true);
	});

	test("missing, malformed, relative, and non-string entries exclude nothing", () => {
		for (const config of [
			{},
			{ excludeProjects: "Corp-App", excludePaths: corp },
			{ excludeProjects: [123, null, "", "   "], excludePaths: ["relative/Corp-App", 5, ""] },
		]) {
			assert.equal(isProjectExcluded(corp, {}, agentWith(config)), false, JSON.stringify(config));
		}
		assert.equal(isProjectExcluded(corp, {}, mkTmp("xg-qhub-nofile-")), false);
	});

	test("isQuestionHubActive is false in an excluded cwd even when the bot comes from env", () => {
		const agentDir = agentWith({ excludeProjects: ["Corp-App"] });
		const env = { ORCA_TERMINAL_HANDLE: "term_1", XIEGENT_ORCA_QUESTION_BOT: "lead" };
		const opts = { agentDir, orcaAvailable: () => true };
		assert.equal(isQuestionHubActive(env, { ...opts, cwd: corp }), false);
		assert.equal(isQuestionHubActive(env, { ...opts, cwd: path.join(root, "side-project") }), true);
	});

	test("factory registers zero handlers when started in an excluded project folder", () => {
		// macOS는 tmpdir이 /private 아래 링크라 chdir 뒤 cwd가 실제 경로로 바뀐다.
		const projectDir = fs.realpathSync(mkTmp("xg-qhub-corp-"));
		const agentDir = agentWith({ excludePaths: [projectDir] });
		const prev = process.cwd();
		process.chdir(projectDir);
		try {
			const f = fakePi();
			questionHubExtension({
				env: { ORCA_TERMINAL_HANDLE: "term_1" },
				agentDir,
				orcaAvailable: () => true,
				resolveBin: () => "/fake/orca",
			})(f.api);
			assert.equal(f.handlers.size, 0);
		} finally {
			process.chdir(prev);
		}
	});

	function startIn(agentDir) {
		const f = fakePi();
		const calls = [];
		questionHubExtension({
			env: { ORCA_TERMINAL_HANDLE: "term_1" },
			platform: "linux", agentDir, orcaAvailable: () => true, resolveBin: () => "/fake/orca",
			exec: (bin, args) => { calls.push(args); return JSON.stringify({ ok: true, messageId: `msg_${calls.length}` }); },
			tmpRoot: mkTmp("xg-qhub-excl-tmp-"),
		})(f.api);
		return { ...f, calls };
	}

	test("exclusion wins over a scope set in the same file, at registration and per event", () => {
		const agentDir = agentWith({ scope: "decisions", excludeProjects: ["Corp-App"] });
		const opts = { agentDir, orcaAvailable: () => true };
		const env = { ORCA_TERMINAL_HANDLE: "term_1" };
		assert.equal(isQuestionHubActive(env, { ...opts, cwd: corp }), false);
		assert.equal(isQuestionHubActive(env, { ...opts, cwd: path.join(root, "side-project") }), true);
		const t = startIn(agentDir);
		for (const cwd of [corp, path.join(root, "side-project")]) {
			const ctx = branchCtx(cwd, []);
			t.fire("agent_end", { messages: [{ role: "assistant", content: `결정 요청: 배포 범위 ${path.basename(cwd)}` }] }, ctx);
			t.fire("agent_settled", {}, ctx);
		}
		assert.equal(t.calls.length, 1, "only the decision from the non-excluded folder is relayed");
	});

	test("status in an excluded folder reports the exclusion, not on", async () => {
		const t = startIn(agentWith({ excludePaths: [corp] }));
		const statusIn = async (cwd) => {
			const notes = [];
			await t.commands.get("question-hub-status").handler("", { cwd, ui: { notify: note => notes.push(note) } });
			return notes[0];
		};
		const excluded = await statusIn(path.join(corp, "sub"));
		assert.match(excluded, /제외 대상/);
		assert.doesNotMatch(excluded, /Orca 질문 알림:/);
		assert.match(await statusIn(path.join(root, "side-project")), /Orca 질문 알림: 질문과 결정 요청/);
	});
});
