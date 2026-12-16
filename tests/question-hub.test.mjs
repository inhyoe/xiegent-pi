// xiegent-question-hub 회귀 시험:
// - 순수 로직(봇 이름 검증·config 해석, Windows orca.cmd 회피, ask_user 파싱, design-gate 제외,
//   결정 요청 추출, 시크릿 마스킹 후 4,000B 상한 자르기, 임시 파일 정리)
// - 실제 확장 factory(questionHubExtension(opts)(fakePi)) 진입점의 활성/비활성 조건, 경로 1(ask_user),
//   경로 2(agent_settled 결정 요청), 중복/에코 방지, 실패 폴백, stderr 0회 출력
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, test } from "node:test";
import { startUiSession } from "../extensions/shared/ui-language.ts";
import { resetOrcaWorker, syncOrcaWorkerFromPrompt } from "../extensions/shared/orca-worker.ts";
import { notifyExtension } from "../extensions/xiegent-ux/notify/index.ts";
import { questionHubExtension } from "../extensions/xiegent-ux/question-hub/index.ts";
import {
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
	const api = {
		on: (event, fn) => {
			handlers.set(event, [...(handlers.get(event) ?? []), fn]);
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
		assert.match(t.calls[2].body, /- Source: decision_request\n\n## Question\n두 번째$/);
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
		assert.match(t.calls[0].body, /- Source: decision_request\n\n## Question\nKeep 原文\?$/);
		startUiSession(dir, "second", false);
		t.fire("session_start", {}, ctx);
		await status();
		assert.match(statuses[1], /결정 요청만/);
		decision();
		assert.match(t.calls[1].body, /- 출처: decision_request\n\n## 질문\nKeep 原文\?$/);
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
		const calls = [];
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
				calls.push({ bin, args, timeoutMs, body, bodyFile });
				return JSON.stringify({ ok: true, messageId: `msg_${calls.length}` });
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
		})(f.api);

		return {
			...f,
			agentDir,
			tmpRoot,
			projectDir,
			calls,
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

	test("path 2 (agent_settled): forwards 결정 요청 and suppresses 5-minute echo loop on Orca mail prompts", () => {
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

			// 5분 경과 후에는 같은 질문도 다시 보낼 수 있다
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
			assert.equal(t.calls.length, 2, "after 5-minute window, forwarding resumes");
		});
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
