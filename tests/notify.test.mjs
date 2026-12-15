import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpDir } from "./tmp.mjs";
import {
	buildMacosScript,
	buildTerminalNotifierArgs,
	buildWindowsToastScript,
	buildWindowsToastXml,
	encodeOsc777,
	encodeOsc99,
	focusSchemeRegistration,
	focusRegistryCommand,
	focusSchemeQuery,
	focusUri,
	installFocusLauncherSource,
	launcherSourceHash,
	macBundleId,
	notificationBody,
	pickChannel,
	taskQuestionText,
	windowsBinaryPaths,
	windowsCompilerPath,
} from "../extensions/xiegent-ux/notify/notify.ts";
import { notifyExtension } from "../extensions/xiegent-ux/notify/index.ts";

// --- notificationBody ---

test("notificationBody: 여러 줄 입력이 한 줄이 된다", () => {
	assert.equal(notificationBody("hello\nworld"), "hello world");
	assert.equal(notificationBody("a  b\t\tc\n\nd"), "a b c d");
});

test("notificationBody: 빈 문자열·undefined면 기본 문구", () => {
	assert.equal(notificationBody(""), "작업이 끝났습니다");
	assert.equal(notificationBody(undefined), "작업이 끝났습니다");
	assert.equal(notificationBody("   \n  "), "작업이 끝났습니다");
});

test("notificationBody: 긴 입력은 max 이하로 잘리고 '…'로 끝난다", () => {
	const body = notificationBody("a".repeat(200), 10);
	assert.ok(body.length <= 10);
	assert.ok(body.endsWith("…"));
});

test("notificationBody: 마크다운 제목 기호가 사라진다", () => {
	assert.equal(notificationBody("## 제목"), "제목");
});

// --- pickChannel (6가지 경우) ---

test("pickChannel: XIEGENT_NOTIFY=off면 'off'", () => {
	assert.equal(pickChannel({ XIEGENT_NOTIFY: "off" }, "linux"), "off");
});

test("pickChannel: win32면 'windows-toast'", () => {
	assert.equal(pickChannel({}, "win32"), "windows-toast");
});

test("pickChannel: WT_SESSION이 있으면 'windows-toast'", () => {
	assert.equal(pickChannel({ WT_SESSION: "1" }, "linux"), "windows-toast");
});

test("pickChannel: darwin이고 터미널 신호가 없으면 'macos'", () => {
	assert.equal(pickChannel({}, "darwin"), "macos");
});

test("pickChannel: darwin+TERM_PROGRAM(Apple_Terminal)이면 'macos'", () => {
	assert.equal(pickChannel({ TERM_PROGRAM: "Apple_Terminal" }, "darwin"), "macos");
});

test("pickChannel: darwin+KITTY_WINDOW_ID가 있으면 'macos'", () => {
	assert.equal(pickChannel({ KITTY_WINDOW_ID: "1" }, "darwin"), "macos");
});

test("pickChannel: KITTY_WINDOW_ID가 있으면 'osc99'", () => {
	assert.equal(pickChannel({ KITTY_WINDOW_ID: "1" }, "linux"), "osc99");
});

test("pickChannel: 그 외는 'osc777'", () => {
	assert.equal(pickChannel({}, "linux"), "osc777");
});

// --- buildMacosScript ---

test("buildMacosScript: 본문의 큰따옴표가 이스케이프된다", () => {
	const script = buildMacosScript("title", 'say "hi"');
	assert.ok(script.includes('\\"'));
});

// --- buildWindowsToastScript ---

test("buildWindowsToastScript: 작은따옴표가 이스케이프된다", () => {
	const script = buildWindowsToastScript("title", "it's");
	assert.ok(script.includes("it''s"));
});

test("buildWindowsToastScript: 유니코드 ’가 ''로 이스케이프된다", () => {
	const script = buildWindowsToastScript("title", "it’s done");
	assert.ok(script.includes("it''s done"));
	assert.ok(!script.includes("’"));
});

test("buildWindowsToastScript: 작은따옴표 계열 5종이 모두 ASCII ''로 이스케이프된다", () => {
	const script = buildWindowsToastScript("title", "a'b\u2018c\u2019d\u201Ae\u201Bf");
	assert.ok(script.includes("a''b''c''d''e''f"));
	assert.ok(!script.includes("\u2018"));
	assert.ok(!script.includes("\u2019"));
	assert.ok(!script.includes("\u201A"));
	assert.ok(!script.includes("\u201B"));
});

// --- encodeOsc777 / encodeOsc99 ---

test("encodeOsc777: prefix로 시작하고 본문의 제어문자가 제거된다", () => {
	const seq = encodeOsc777("t", "a\x07b");
	assert.ok(seq.startsWith("\x1b]777;notify;"));
	assert.ok(!seq.includes("\x07a") && seq.includes("ab"));
});

test("encodeOsc99: ESC로 시작하고 제어문자가 제거된다", () => {
	const seq = encodeOsc99("t", "a\x00b");
	assert.equal(seq[0], "\x1b");
	assert.ok(seq.includes("ab"));
});

// --- taskQuestionText ---

test("taskQuestionText: question이 있으면 그것, 없으면 questions[0].question", () => {
	assert.equal(taskQuestionText({ question: "q1" }), "q1");
	assert.equal(taskQuestionText({ questions: [{ question: "q2" }] }), "q2");
	assert.equal(taskQuestionText({ question: "q1", questions: [{ question: "q2" }] }), "q1");
});

test("taskQuestionText: 질문이 없거나 모양이 틀리면 undefined", () => {
	assert.equal(taskQuestionText({}), undefined);
	assert.equal(taskQuestionText({ question: "" }), undefined);
	assert.equal(taskQuestionText({ questions: [] }), undefined);
	assert.equal(taskQuestionText({ questions: [{ question: 3 }] }), undefined);
	assert.equal(taskQuestionText({ question: 42 }), undefined);
	assert.equal(taskQuestionText(undefined), undefined);
	assert.equal(taskQuestionText("plain"), undefined);
});

// --- factory: ask_user tool_call 알림 (R1) ---
//
// 실제 진입점(notify/index.ts의 factory)을 가짜 pi로 돌린다. exec/write를 주입해
// 실행 함수가 몇 번, 어떤 제목·본문으로 불렸는지 본다. ask_user 핸들러를 되돌리면
// 첫 테스트가 "exec 호출 0회"로 행동상 실패한다.

const ASK_TITLE = "xiegent: 답변 필요";

function fakePi() {
	const handlers = new Map();
	const pi = {
		on: (name, fn) => {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
		registerTool: () => {},
		registerCommand: () => {},
		registerMessageRenderer: () => {},
	};
	return {
		pi,
		/** 등록된 핸들러를 fire하고 반환값 목록을 돌려준다(차단 여부 판정에 쓴다). */
		fire: (name, event, ctx) => (handlers.get(name) ?? []).map((fn) => fn(event, ctx)),
	};
}

/** 시험용 가짜 파일 시스템: 실제 홈에 쓰지 않는다. */
function fakeFs(initial = {}) {
	const files = new Map(Object.entries(initial));
	const writes = [];
	const dirs = [];
	const links = new Set(
		Object.keys(initial)
			.filter((file) => file.startsWith("@link:"))
			.map((file) => file.slice("@link:".length)),
	);
	for (const link of links) files.delete(`@link:${link}`);
	return {
		files,
		writes,
		dirs,
		links,
		readFileSync: (file) => {
			if (!files.has(file)) {
				const error = new Error(`ENOENT: ${file}`);
				error.code = "ENOENT";
				throw error;
			}
			return files.get(file);
		},
		writeFileSync: (file, data) => {
			writes.push([file, data]);
			files.set(file, data);
		},
		mkdirSync: (dir) => {
			dirs.push(dir);
		},
		existsSync: (file) => files.has(file),
		lstatSync: (file) => {
			if (links.has(file)) return { isSymbolicLink: () => true };
			if (files.has(file) || dirs.includes(file)) return { isSymbolicLink: () => false };
			const error = new Error(`ENOENT: ${file}`);
			error.code = "ENOENT";
			throw error;
		},
		renameSync: (from, to) => {
			if (!files.has(from)) {
				const error = new Error(`ENOENT: ${from}`);
				error.code = "ENOENT";
				throw error;
			}
			files.set(to, files.get(from));
			files.delete(from);
		},
		unlinkSync: (file) => {
			if (!files.has(file)) {
				const error = new Error(`ENOENT: ${file}`);
				error.code = "ENOENT";
				throw error;
			}
			files.delete(file);
		},
	};
}

/** 원본·exe·stamp가 모두 맞는 홈 사본(이미 빌드된 상태). */
function launcherBuiltContents() {
	const source = readFileSync(FOCUS_LAUNCHER_ORIGIN, "utf8");
	return {
		[HOME_LAUNCHER_SOURCE]: source,
		[HOME_LAUNCHER_EXE]: "MZ",
		[HOME_LAUNCHER_STAMP]: launcherSourceHash(source),
	};
}

const TEST_HOME = path.win32.join("C:\\", "Users", "xiegent-test");
const HOME_BIN = path.join(TEST_HOME, ".xiegent", "bin");
/** 홈 사본의 런처 원본과 빌드 산출물(등록하는 경로는 exe). */
const HOME_LAUNCHER_SOURCE = path.join(HOME_BIN, "focus-launcher.cs");
const HOME_LAUNCHER_EXE = path.join(HOME_BIN, "xiegent-focus.exe");
const HOME_LAUNCHER_STAMP = path.join(HOME_BIN, "xiegent-focus.stamp");
/** 이 테스트 프로세스가 쓴 temp 출력 자리(csc가 원래 /out:으로 받는 경로). */
const HOME_LAUNCHER_TEMP = path.join(HOME_BIN, `xiegent-focus.${process.pid}.tmp.exe`);
const REG_EXE = "C:\\Windows\\System32\\reg.exe";
const PS_EXE = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const CSC_EXE = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
/** 이 모듈 옆의 런처 원본(focus-launcher.cs) 절대 경로. */
const FOCUS_LAUNCHER_ORIGIN = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"extensions",
	"xiegent-ux",
	"notify",
	"focus-launcher.cs",
);

/**
 * 주입한 exec로 발송 기록을 모으는 factory를 건다.
 * `calls`는 알림 발송만(load 시점의 `reg.exe` 등록은 제외),
 * `allCalls`는 등록까지 포함한 전부다. 홈·fs는 가짜로 주입해 실제 홈을 건드리지 않는다.
 * `runSync`는 결과를 기다리는 호출(런처 빌드 csc, reg.exe query)을 가로챈다: csc가 성공하면
 * /out: 경로에 실행 파일을 만들고, query는 키가 없는 것으로 본다(기본).
 */
function wire(opts = {}) {
	const calls = [];
	const allCalls = [];
	const writes = [];
	const compiles = [];
	const queries = [];
	const f = fakePi();
	const fs = opts.fs ?? fakeFs();
	/** csc가 만든 exe 내용. 시험이 "old executable" 같은 값을 넣어 옛 바이너리를 흉내낸다. */
	const built = opts.builtExe ?? "MZ";
	const runSync =
		opts.runSync ??
		((file, args) => {
			if (file.toLowerCase().endsWith("csc.exe")) {
				compiles.push([file, args]);
				const out = args.find((arg) => arg.startsWith("/out:"));
				fs.writeFileSync(out.slice("/out:".length), built);
				return "";
			}
			if (file.toLowerCase().endsWith("reg.exe")) {
				queries.push([file, args]);
				throw new Error("reg.exe query: 키가 없다");
			}
			return "";
		});
	notifyExtension({
		env: {},
		platform: "darwin",
		exec: (file, args) => {
			allCalls.push([file, args]);
			if (!file.endsWith("reg.exe")) calls.push([file, args]);
		},
		write: (text) => writes.push(text),
		home: TEST_HOME,
		runSync,
		...opts,
		fs,
	})(f.pi);
	return { ...f, calls, allCalls, writes, fs, compiles, queries, runSync };
}

test("#132: ask and completion fallback notifications use EN without rewriting user content", () => {
	const agentDir = tmpDir("xg-notify-en-");
	fs.writeFileSync(path.join(agentDir, "xiegent-ui.json"), JSON.stringify({ version: 1, language: "en" }));
	const { fire, writes } = wire({ platform: "linux", env: { PI_CODING_AGENT_DIR: agentDir } });
	const ask = question => fire("tool_call", { toolName: "ask_user", input: { question } });
	assert.deepEqual(ask("질문: 승인?"), [undefined]);
	ask(undefined);
	fire("agent_settled", {}, {});
	assert.deepEqual(writes, [
		encodeOsc777("xiegent: Answer needed", "질문: 승인?"),
		encodeOsc777("xiegent: Answer needed", "An answer is needed"),
		encodeOsc777("xiegent", "Task finished"),
	]);
});

test("R1: 리드의 ask_user tool_call이 'xiegent: 답변 필요'로 한 번 울리고 막지 않는다", () => {
	const { fire, calls } = wire();
	const results = fire("tool_call", { toolName: "ask_user", input: { question: "승인할까요?" } });
	assert.equal(calls.length, 1);
	assert.equal(calls[0][0], "osascript");
	assert.deepEqual(calls[0][1], ["-e", buildMacosScript(ASK_TITLE, "승인할까요?")]);
	// 차단하지 않는다: 핸들러는 아무 결과도 돌려주지 않는다.
	assert.deepEqual(results, [undefined]);
});

test("R1: questions 배열이면 첫 질문으로, 질문이 없으면 기본 본문으로 울린다", () => {
	const a = wire();
	a.fire("tool_call", { toolName: "ask_user", input: { questions: [{ question: "디자인 승인?" }, { question: "둘째" }] } });
	assert.deepEqual(a.calls[0][1], ["-e", buildMacosScript(ASK_TITLE, "디자인 승인?")]);

	const b = wire();
	b.fire("tool_call", { toolName: "ask_user", input: {} });
	assert.deepEqual(b.calls[0][1], ["-e", buildMacosScript(ASK_TITLE, "답변이 필요합니다")]);
});

test("R1: 다른 도구와 자식 에이전트·XIEGENT_NOTIFY=off에서는 울리지 않는다", () => {
	const other = wire();
	other.fire("tool_call", { toolName: "bash", input: { command: "ls" } });
	assert.equal(other.calls.length, 0);

	const child = wire({ env: { PI_TASK_DEPTH: "1" } });
	child.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(child.calls.length, 0);

	const off = wire({ env: { XIEGENT_NOTIFY: "off" } });
	off.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(off.calls.length, 0);
});

test("R1: 실행 함수가 던져도 tool_call은 정상 진행한다", () => {
	const { fire } = wire({
		exec: () => {
			throw new Error("boom");
		},
	});
	let results;
	assert.doesNotThrow(() => {
		results = fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	});
	assert.deepEqual(results, [undefined]);
});

test("R1: agent_settled 알림은 factory seam에서도 그대로 동작한다", () => {
	const { fire, calls } = wire();
	const branch = [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "끝났습니다" }] } }];
	fire("agent_settled", {}, { sessionManager: { getBranch: () => branch } });
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0][1], ["-e", buildMacosScript("xiegent", "끝났습니다")]);
});

// --- 주입 문자열: 빌더가 스크립트 문법을 깨지 않는다 ---

const INJECTIONS = ['"; rm -rf ~ #', "$(calc)", "`calc`", "it's", "line1\nline2"];

/** AppleScript 문자열 리터럴을 풀어낸다(\\ 와 \" 복원). 리터럴이 닫히지 않으면 null. */
function decodeAppleScriptLiterals(script) {
	const out = [];
	let i = 0;
	while (i < script.length) {
		if (script[i] !== '"') {
			i++;
			continue;
		}
		i++;
		let lit = "";
		let closed = false;
		while (i < script.length) {
			if (script[i] === "\\") {
				lit += script[i + 1];
				i += 2;
				continue;
			}
			if (script[i] === '"') {
				closed = true;
				i++;
				break;
			}
			lit += script[i];
			i++;
		}
		if (!closed) return null;
		out.push(lit);
	}
	return out;
}

/** PowerShell 작은따옴표 리터럴을 풀어낸다('' 이스케이프 복원). 리터럴이 닫히지 않으면 null. */
function decodePowerShellLiterals(script) {
	const out = [];
	let i = 0;
	while (i < script.length) {
		if (script[i] !== "'") {
			i++;
			continue;
		}
		i++;
		let lit = "";
		let closed = false;
		while (i < script.length) {
			if (script[i] === "'") {
				if (script[i + 1] === "'") {
					lit += "'";
					i += 2;
					continue;
				}
				closed = true;
				i++;
				break;
			}
			lit += script[i];
			i++;
		}
		if (!closed) return null;
		out.push(lit);
	}
	return out;
}

/** XML 엔티티를 되돌린다(&amp;는 마지막에 풀어 이중 해석을 피한다). */
function xmlUnescape(s) {
	return s
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&");
}

/** XML의 `<text>...</text>` 내용 목록(엔티티 복원됨). */
function toastTexts(xml) {
	return [...xml.matchAll(/<text>([\s\S]*?)<\/text>/g)].map((m) => xmlUnescape(m[1]));
}

for (const injection of INJECTIONS) {
	test(`R1: osascript 스크립트가 주입 문자열을 리터럴로 유지한다: ${JSON.stringify(injection)}`, () => {
		const script = buildMacosScript(ASK_TITLE, injection);
		const literals = decodeAppleScriptLiterals(script);
		// 리터럴이 닫히지 않으면(주입된 따옴표가 밖으로 나가면) null이다.
		assert.notEqual(literals, null);
		assert.deepEqual(literals, [injection, ASK_TITLE]);
	});

	test(`R1: PowerShell 토스트가 주입 문자열을 리터럴로 유지한다: ${JSON.stringify(injection)}`, () => {
		const script = buildWindowsToastScript(ASK_TITLE, injection);
		const literals = decodePowerShellLiterals(script);
		assert.notEqual(literals, null);
		// ToastGeneric XML은 본문을 XML 이스케이프하므로 리터럴을 풀어 비교한다.
		const decoded = literals.map(xmlUnescape);
		assert.ok(decoded.includes(injection));
		assert.ok(decoded.includes(ASK_TITLE));
	});
}

test("R1: 주입 문자열이 factory → exec 스크립트까지 리터럴로 남는다", () => {
	const injection = '\"; rm -rf ~ #';
	const body = notificationBody(injection);
	assert.ok(body.includes("rm -rf"), "notificationBody가 명령을 지우지 않는다");
	const a = wire({ platform: "win32" });
	a.fire("tool_call", { toolName: "ask_user", input: { question: injection } });
	assert.equal(a.calls.length, 1);
	assert.equal(a.calls[0][0], PS_EXE, "절대 경로 powershell.exe로 보낸다");
	const literals = decodePowerShellLiterals(a.calls[0][1][2]);
	assert.notEqual(literals, null);
	assert.ok(literals.map(xmlUnescape).some((lit) => lit.includes(body)));

	const b = wire();
	b.fire("tool_call", { toolName: "ask_user", input: { question: injection } });
	assert.equal(b.calls[0][0], "osascript");
	const mac = decodeAppleScriptLiterals(b.calls[0][1][1]);
	assert.notEqual(mac, null);
	assert.deepEqual(mac, [body, ASK_TITLE]);
});

test("R1: OSC 채널에서는 질문이 OSC 시퀀스로 write된다", () => {
	const { fire, writes } = wire({ platform: "linux", env: {} });
	fire("tool_call", { toolName: "ask_user", input: { question: "승인할까요?" } });
	assert.deepEqual(writes, [encodeOsc777(ASK_TITLE, "승인할까요?")]);
});

// --- 알림 클릭 → 터미널 포커스 ---

/** 토스트 클릭 시 열릴 URI: `xiegent-focus:<1~10자리 숫자>` 정확히.
 */
const FOCUS_LAUNCH = /^xiegent-focus:\d{1,10}$/;

const XML_INJECTIONS = ['</text><text>x', "&", '"', "'", "<script>", "$(calc)"];

for (const injection of XML_INJECTIONS) {
	test(`focus: 토스트 XML이 제목의 XML 주입을 텍스트로 유지한다: ${JSON.stringify(injection)}`, () => {
		const xml = buildWindowsToastXml("xiegent", "body", focusUri(4242));
		const titleXml = buildWindowsToastXml(injection, injection, focusUri(4242));
		// 텍스트 노드가 늘어나지 않는다(주입된 </text>가 닫는 태그로 쓰이지 않는다).
		assert.equal(toastTexts(titleXml).length, 2);
		assert.deepEqual(toastTexts(titleXml), [injection, injection]);
		assert.ok(xml.includes('activationType="protocol"'));
	});

	test(`focus: 토스트 스크립트의 launch가 xiegent-focus:<숫자>다: ${JSON.stringify(injection)}`, () => {
		const script = buildWindowsToastScript(injection, injection, focusUri(4242));
		const literals = decodePowerShellLiterals(script);
		assert.notEqual(literals, null);
		const xml = literals.find((lit) => lit.startsWith("<toast"));
		assert.ok(xml, "XML 리터럴을 찾는다");
		// 텍스트 노드는 이스케이프된 XML에서 먼저 떼어낸 뒤 풀어야 한다(먼저 풀면 본문의 </text>가 태그로 보인다).
		const launch = /launch="([^"]*)"/.exec(xml);
		assert.notEqual(launch, null);
		assert.equal(launch[1], "xiegent-focus:4242");
		assert.ok(FOCUS_LAUNCH.test(launch[1]));
		assert.ok(xml.includes('activationType="protocol"'));
		assert.deepEqual(toastTexts(xml), [injection, injection]);
	});
}

test("focus: 토스트 XML이 본문의 줄바꿈을 텍스트로 유지한다", () => {
	const xml = buildWindowsToastXml("t", "line1\nline2", focusUri(1));
	assert.deepEqual(toastTexts(xml), ["t", "line1\nline2"]);
});

test("focus: factory가 보내는 토스트는 절대 경로 powershell.exe로 launch는 이 프로세스의 pid다", () => {
	const { fire, calls } = wire({ platform: "win32" });
	fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(calls.length, 1);
	assert.equal(calls[0][0], PS_EXE);
	assert.ok(path.win32.isAbsolute(calls[0][0]), "PATH에 기대지 않는 절대 경로");
	const xml = decodePowerShellLiterals(calls[0][1][2]).find((lit) => lit.startsWith("<toast"));
	assert.ok(xml);
	const launch = /launch="([^"]*)"/.exec(xml)[1];
	assert.equal(launch, focusUri(process.pid));
	assert.ok(FOCUS_LAUNCH.test(launch));
});

test("focus: Windows 실행 파일 경로는 SystemRoot 아래 절대 경로다", () => {
	assert.deepEqual(windowsBinaryPaths({}), { reg: REG_EXE, powershell: PS_EXE });
	assert.deepEqual(windowsBinaryPaths({ SystemRoot: "D:\\Win" }), {
		reg: "D:\\Win\\System32\\reg.exe",
		powershell: "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
	});
	// 빈 값은 기본 경로로 되돌아간다.
	assert.equal(windowsBinaryPaths({ SystemRoot: "  " }).reg, REG_EXE);
});

test("focus: csc.exe 경로도 SystemRoot 아래 절대 경로다", () => {
	assert.equal(windowsCompilerPath({}), CSC_EXE);
	assert.equal(windowsCompilerPath({ SystemRoot: "D:\\Win" }), "D:\\Win\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe");
	assert.equal(windowsCompilerPath({ SystemRoot: "  " }), CSC_EXE);
});

test("focus: 등록 명령은 따옴표로 갑싼 런처 exe + '%1'이다", () => {
	const regs = focusSchemeRegistration(HOME_LAUNCHER_EXE);
	assert.equal(regs.length, 3);
	assert.deepEqual(regs[2].args, [
		"add",
		"HKCU\\Software\\Classes\\xiegent-focus\\shell\\open\\command",
		"/ve",
		"/d",
		focusRegistryCommand(HOME_LAUNCHER_EXE),
		"/f",
	]);
	assert.equal(focusRegistryCommand(HOME_LAUNCHER_EXE), `"${HOME_LAUNCHER_EXE}" "%1"`);
	// powershell.exe를 직접 등록하지 않는다(콘솔 창이 먼저 뜨는 원인).
	assert.ok(!JSON.stringify(regs).includes("powershell"));
	assert.deepEqual(focusSchemeQuery().args, [
		"query",
		"HKCU\\Software\\Classes\\xiegent-focus\\shell\\open\\command",
		"/ve",
	]);
});

/** URI 스킴 등록 호출만 골라낸다(파일이 reg.exe). */
function regCalls(allCalls) {
	return allCalls.filter(([file]) => file.endsWith("reg.exe"));
}

test("focus: load만으로는 아무 것도 실행하지 않고 쓰지 않는다", () => {
	for (const platform of ["win32", "darwin", "linux"]) {
		const { allCalls, fs } = wire({ platform });
		assert.deepEqual(allCalls, [], `${platform}: load에서 exec 없음`);
		assert.deepEqual(fs.writes, [], `${platform}: load에서 쓰기 없음`);
		assert.deepEqual(fs.dirs, [], `${platform}: load에서 디렉터리 생성 없음`);
	}
});

test("focus: win32 첫 토스트 직전에 런처 exe를 argv로 등록한다", () => {
	const { fire, allCalls, fs, compiles, queries } = wire({ platform: "win32" });
	assert.deepEqual(regCalls(allCalls), [], "load에서는 등록하지 않는다");
	assert.equal(compiles.length, 0, "load에서는 빌드하지 않는다");
	fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });

	const regs = regCalls(allCalls);
	assert.equal(regs.length, 3, "첫 발송에 등록 호출 3건");
	for (const [file, args] of regs) {
		assert.equal(file, REG_EXE, "절대 경로 reg.exe");
		assert.ok(Array.isArray(args), "argv 배열로 부른다(셸 문자열 아님)");
	}
	const command = regs.flatMap(([, args]) => args).find((arg) => arg.includes("xiegent-focus.exe"));
	assert.ok(command, "런처 exe 경로를 담은 명령이 있다");
	assert.equal(command, `"${HOME_LAUNCHER_EXE}" "%1"`, "따옴표로 갑싼 exe 경로 + explorer가 넣는 URI 자리");
	assert.ok(!command.includes("powershell"), "powershell.exe를 직접 부르지 않는다(콘솔 창이 뜨는 원인)");
	assert.ok(command.includes(HOME_LAUNCHER_EXE), "홈 사본 exe를 등록한다");
	assert.ok(!command.includes("xiegent-worktrees"), "worktree 경로를 남기지 않는다");
	assert.ok(regs.some(([, args]) => args.includes("URL Protocol")));
	assert.ok(regs.some(([, args]) => args.includes("HKCU\\Software\\Classes\\xiegent-focus")));

	// 런처는 csc.exe를 argv 배열 + 절대 경로로, bin 안의 temp를 출력으로 불렀다.
	assert.equal(compiles.length, 1, "런처를 한 번 빌드한다");
	assert.equal(compiles[0][0], CSC_EXE);
	assert.ok(path.win32.isAbsolute(compiles[0][0]), "PATH에 기대지 않는 절대 경로");
	assert.deepEqual(compiles[0][1], ["/nologo", "/target:winexe", "/optimize+", `/out:${HOME_LAUNCHER_TEMP}`, HOME_LAUNCHER_SOURCE]);
	assert.equal(path.dirname(HOME_LAUNCHER_TEMP), HOME_BIN, "temp도 bin 안이라 rename이 원자적이다");
	assert.ok(!fs.files.has(HOME_LAUNCHER_TEMP), "temp는 exe로 rename되어 남지 않는다");

	// 홈 사본은 런처 원본 + stamp를 썼고 내용은 원본과 같다.
	const written = fs.writes.filter(([file]) => file !== HOME_LAUNCHER_EXE && file !== HOME_LAUNCHER_TEMP);
	assert.deepEqual(written.map(([file]) => file), [HOME_LAUNCHER_SOURCE, HOME_LAUNCHER_STAMP]);
	assert.equal(written[0][1], readFileSync(FOCUS_LAUNCHER_ORIGIN, "utf8"));
	assert.equal(written[1][1], launcherSourceHash(readFileSync(FOCUS_LAUNCHER_ORIGIN, "utf8")), "stamp는 원본 해시");
	assert.deepEqual(fs.dirs, [HOME_BIN], "런처 설치가 bin을 한 번 mkdir한다");
	assert.deepEqual(queries.map(([, args]) => args.slice(0, 2)), [["query", "HKCU\\Software\\Classes\\xiegent-focus\\shell\\open\\command"]], "등록 전에 현재 값을 확인한다");
});

test("focus: win32 첫 등록은 focus.ps1·focus-rules.ps1을 쓰지 않는다(포커스는 런처가 직접 한다)", () => {
	const w = wire({ platform: "win32" });
	w.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.ok(regCalls(w.allCalls).length > 0, "등록은 그대로 한다");
	const scriptWrites = w.fs.writes.filter(([file]) => /focus\.ps1$|focus-rules\.ps1$/.test(file));
	assert.deepEqual(scriptWrites, [], "ps1 사본을 쓰지 않는다");
});

test("focus: 등록은 프로세스당 한 번만 한다", () => {
	const { fire, allCalls, fs, compiles } = wire({ platform: "win32" });
	fire("tool_call", { toolName: "ask_user", input: { question: "첫 번째" } });
	fire("tool_call", { toolName: "ask_user", input: { question: "두 번째" } });
	fire("agent_settled", {}, { sessionManager: { getBranch: () => [] } });
	assert.equal(regCalls(allCalls).length, 3, "두 번째 발송부터는 등록하지 않는다");
	assert.equal(compiles.length, 1, "빌드도 한 번만 한다");
	assert.equal(fs.writes.length, 3, "사본·stamp도 한 번만 쓴다(원본 + csc 출력 + stamp)");
	assert.equal(allCalls.filter(([file]) => file === PS_EXE).length, 3, "토스트는 매번 보낸다");
});

test("focus: 런처 원본이 같고 exe가 있으면 다시 빌드하지 않는다", () => {
	const same = fakeFs(launcherBuiltContents());
	const w = wire({ platform: "win32", fs: same });
	w.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(w.compiles.length, 0, "stamp가 맞으면 csc를 부르지 않는다");
	assert.equal(same.writes.length, 0, "쓰지도 않는다");
	assert.equal(regCalls(w.allCalls).length, 3, "등록은 그대로 한다");
});

test("focus: 저장된 명령이 같으면 reg.exe를 부르지 않고, 다르면 다시 등록한다", () => {
	/** reg.exe query가 value를 돌려주고, csc는 /out: 경로에 exe를 만든다. */
	const queryThenCompile = (value) => (file, args) => {
		if (args[0] === "query") return value;
		const out = args.find((arg) => arg.startsWith("/out:"));
		const target = out.slice("/out:".length);
		fsRef.writeFileSync(target, "MZ");
		return "";
	};
	let fsRef;
	const sameOut = `HKEY_CURRENT_USER\\Software\\Classes\\xiegent-focus\\shell\\open\\command\r\n    (기본값)    REG_SZ    "${HOME_LAUNCHER_EXE}" "%1"\r\n`;
	fsRef = fakeFs(launcherBuiltContents());
	const a = wire({ platform: "win32", fs: fsRef, runSync: queryThenCompile(sameOut) });
	a.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(regCalls(a.allCalls).length, 0, "같은 명령이면 다시 등록하지 않는다");

	// 예전 powershell 명령이 저장돼 있는 경우(이 기계의 현재 상태)는 다시 등록한다.
	const oldOut = `    (기본값)    REG_SZ    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -File "${path.join(HOME_BIN, "focus.ps1")}" "%1"`;
	fsRef = fakeFs();
	const b = wire({ platform: "win32", fs: fsRef, runSync: queryThenCompile(oldOut) });
	b.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	const regs = regCalls(b.allCalls);
	assert.equal(regs.length, 3, "다른 명령이면 다시 등록한다");
	assert.ok(regs.flatMap(([, args]) => args).includes(`"${HOME_LAUNCHER_EXE}" "%1"`));
});

test("focus: csc가 없거나 빌드가 실패하면 아무 것도 등록하지 않는다", () => {
	const cases = [
		[
			"csc 없음",
			() => {
				const error = new Error("spawn csc.exe ENOENT");
				error.code = "ENOENT";
				throw error;
			},
		],
		["컴파일 오류", () => {
			throw new Error("error CS1002: ;이 필요합니다");
		}],
	];
	for (const [label, runSync] of cases) {
		const w = wire({ platform: "win32", runSync });
		w.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
		assert.equal(regCalls(w.allCalls).length, 0, `${label}: reg.exe 호출 없음`);
		assert.equal(w.calls.length, 1, `${label}: 토스트는 그대로 보낸다`);
	}
});

test("focus: csc가 성공해도 exe가 없으면 등록하지 않는다", () => {
	// runSync가 0으로 끝나도 산출물이 없으면 실패로 본다.
	const w = wire({ platform: "win32", runSync: () => "" });
	w.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(regCalls(w.allCalls).length, 0);
});

test("focus: 빌드가 실패한 세션은 옛 exe를 등록하지 않고, 다음 세션도 다시 빌드한다", () => {
	// 본 재현: 이미 옛 exe가 있고 원본을 새로 쓴 뒤 csc가 실패하는 경우.
	// stamp를 쓰지 않으므로 다음 세션이 "원본 같음 + exe 있음"으로 넘어가 옛 exe를 등록할 수 없다.
	const source = readFileSync(FOCUS_LAUNCHER_ORIGIN, "utf8");
	/** 실패하는 csc(시도 횟수를 세어 "다시 시도했다"를 본다). */
	const attempts = [];
	const failing = () => {
		attempts.push(1);
		throw new Error("error CS1002: ;이 필요합니다");
	};
	const files = fakeFs({ [HOME_LAUNCHER_EXE]: "old executable", [HOME_LAUNCHER_SOURCE]: "# 이전 원본" });

	// 세션 1
	const s1 = wire({ platform: "win32", fs: files, runSync: failing });
	s1.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(regCalls(s1.allCalls).length, 0, "세션 1: 등록 0건");
	assert.equal(files.files.get(HOME_LAUNCHER_EXE), "old executable", "옛 exe는 그대로 둔다");
	assert.ok(!files.files.has(HOME_LAUNCHER_STAMP), "세션 1: stamp를 쓰지 않는다");
	assert.ok(!files.files.has(HOME_LAUNCHER_TEMP), "세션 1: temp도 남기지 않는다");
	assert.equal(files.files.get(HOME_LAUNCHER_SOURCE), source, "새 원본은 썼다");

	// 세션 2: 같은 실패 csc → 빌드를 다시 시도하고 여전히 등록 0건
	const s2 = wire({ platform: "win32", fs: files, runSync: failing });
	s2.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(attempts.length, 2, "세션 2: 빌드를 다시 시도한다");
	assert.equal(regCalls(s2.allCalls).length, 0, "세션 2: 여전히 등록 0건");
	assert.equal(files.files.get(HOME_LAUNCHER_EXE), "old executable", "세션 2: 옛 exe 그대로");

	// 세션 3: 빌드 성공 → stamp를 쓰고 한 번 등록한다
	const s3 = wire({ platform: "win32", fs: files, builtExe: "new executable" });
	s3.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(s3.compiles.length, 1);
	assert.equal(regCalls(s3.allCalls).length, 3, "세션 3: 성공했으므로 등록한다");
	assert.equal(files.files.get(HOME_LAUNCHER_EXE), "new executable", "세션 3: exe가 바뀐다");
	assert.equal(files.files.get(HOME_LAUNCHER_STAMP), launcherSourceHash(source), "세션 3: stamp를 쓴다");
	assert.ok(!files.files.has(HOME_LAUNCHER_TEMP), "세션 3: temp는 rename되어 남지 않는다");

	// 세션 4: stamp가 맞으므로 다시 빌드하지 않는다
	const s4 = wire({ platform: "win32", fs: files, builtExe: "should not be built" });
	s4.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(s4.compiles.length, 0, "세션 4: 다시 빌드하지 않는다");
	assert.equal(files.files.get(HOME_LAUNCHER_EXE), "new executable", "세션 4: exe 그대로");
});

test("focus: exe rename이 실패하면 stamp를 쓰지 않고 등록하지 않는다", () => {
	const source = readFileSync(FOCUS_LAUNCHER_ORIGIN, "utf8");
	const files = fakeFs({ [HOME_LAUNCHER_EXE]: "old executable" });
	files.renameSync = () => {
		throw new Error("EPERM");
	};
	const w = wire({ platform: "win32", fs: files });
	w.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(regCalls(w.allCalls).length, 0, "등록 0건");
	assert.ok(!files.files.has(HOME_LAUNCHER_STAMP), "stamp를 쓰지 않는다");
	assert.ok(!files.files.has(HOME_LAUNCHER_TEMP), "temp를 지운다");
	assert.equal(files.files.get(HOME_LAUNCHER_EXE), "old executable");
	assert.equal(files.files.get(HOME_LAUNCHER_SOURCE), source);
});

test("focus: 런처 원본 내용이 같으면 다시 쓰지 않고, 다르면 원본을 다시 쓴다", () => {
	const stale = fakeFs({
		[HOME_LAUNCHER_SOURCE]: "// stale",
		[HOME_LAUNCHER_EXE]: "MZ",
	});
	const a = wire({ platform: "win32", fs: stale });
	a.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(stale.writes[0][0], HOME_LAUNCHER_SOURCE, "원본을 새로 쓴다");
	assert.equal(stale.writes[0][1], readFileSync(FOCUS_LAUNCHER_ORIGIN, "utf8"));
	assert.equal(a.compiles.length, 1, "stamp가 없으면 다시 빌드한다");
	assert.ok(regCalls(a.allCalls).some(([, args]) => args.some((arg) => arg.includes(HOME_LAUNCHER_EXE))), "등록은 그대로 한다");

	const same = fakeFs(launcherBuiltContents());
	wire({ platform: "win32", fs: same }).fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(same.writes.length, 0, "내용이 같으면 쓰지 않는다");
});

test("focus: 런처 사본을 만들지 못하면 등록하지 않는다(worktree 경로로 대신 등록하지 않는다)", () => {
	const broken = fakeFs();
	broken.writeFileSync = () => {
		throw new Error("EACCES");
	};
	const w = wire({ platform: "win32", fs: broken });
	w.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(regCalls(w.allCalls).length, 0);

	const noDir = fakeFs();
	noDir.mkdirSync = () => {
		throw new Error("EPERM");
	};
	const n = wire({ platform: "win32", fs: noDir });
	n.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(regCalls(n.allCalls).length, 0);
});

test("focus: 홈 경로가 링크면 쓰지도 등록하지도 않는다", () => {
	const cases = [
		["디렉터리", `@link:${path.join(TEST_HOME, ".xiegent")}`],
		["bin 디렉터리", `@link:${HOME_BIN}`],
		["런처 원본", `@link:${HOME_LAUNCHER_SOURCE}`],
		["런처 exe", `@link:${HOME_LAUNCHER_EXE}`],
	];
	for (const [label, link] of cases) {
		const viaFactory = fakeFs({ [link]: "" });
		const w = wire({ platform: "win32", fs: viaFactory });
		w.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
		assert.equal(regCalls(w.allCalls).length, 0, `${label} 링크면 등록하지 않는다`);
		assert.equal(w.compiles.length, 0, `${label} 링크면 빌드하지 않는다`);
		assert.deepEqual(viaFactory.writes, [], `${label} 링크면 파일을 쓰지 않는다`);
		assert.deepEqual(viaFactory.dirs, [], `${label} 링크면 디렉터리를 만들지 않는다`);
	}
});

test("focus: 런처 원본·exe·stamp·temp가 링크면 installFocusLauncherSource가 거부한다", () => {
	const source = readFileSync(FOCUS_LAUNCHER_ORIGIN, "utf8");
	const links = [
		HOME_LAUNCHER_SOURCE,
		HOME_LAUNCHER_EXE,
		HOME_LAUNCHER_STAMP,
		HOME_LAUNCHER_TEMP,
		HOME_BIN,
		path.join(TEST_HOME, ".xiegent"),
	];
	for (const link of links) {
		const files = fakeFs({ [`@link:${link}`]: "" });
		assert.equal(installFocusLauncherSource(files, TEST_HOME, source), undefined, `${link} 링크면 undefined`);
		assert.equal(files.writes.length, 0, `${link} 링크면 쓰지 않는다`);
		assert.equal(files.dirs.length, 0, `${link} 링크면 디렉터리를 만들지 않는다`);

		// factory 경로에서도 등록 0건·빌드 0회
		const w = wire({ platform: "win32", fs: fakeFs({ [`@link:${link}`]: "" }) });
		w.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
		assert.equal(regCalls(w.allCalls).length, 0, `${link} 링크면 등록하지 않는다`);
		assert.equal(w.compiles.length, 0, `${link} 링크면 빌드하지 않는다`);
	}
});

test("focus: 링크 여부를 확인할 수 없으면 쓰지 않는다", () => {
	const source = readFileSync(FOCUS_LAUNCHER_ORIGIN, "utf8");
	const blind = fakeFs();
	blind.lstatSync = () => {
		const error = new Error("EACCES");
		error.code = "EACCES";
		throw error;
	};
	assert.equal(installFocusLauncherSource(blind, TEST_HOME, source), undefined);
	assert.equal(blind.writes.length, 0);
});

test("focus: 런처 쓰기가 실패하면 등록하지 않는다", () => {
	const source = readFileSync(FOCUS_LAUNCHER_ORIGIN, "utf8");
	const partly = fakeFs();
	partly.writeFileSync = () => {
		throw new Error("EACCES");
	};
	assert.equal(installFocusLauncherSource(partly, TEST_HOME, source), undefined, "원본을 쓰지 못하면 undefined");

	const w = wire({ platform: "win32", fs: partly });
	w.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(w.allCalls.length, 1, "원본을 쓰지 못하면 등록하지 않는다(토스트만 1건)");
	assert.equal(regCalls(w.allCalls).length, 0);
	assert.equal(w.compiles.length, 0, "빌드도 하지 않는다");
});

test("focus: 등록은 darwin·자식·XIEGENT_NOTIFY=off에서 하지 않는다", () => {
	for (const opts of [
		{ platform: "darwin" },
		{ platform: "win32", env: { PI_TASK_DEPTH: "1" } },
		{ platform: "win32", env: { XIEGENT_NOTIFY: "off" } },
	]) {
		const w = wire(opts);
		w.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
		assert.equal(regCalls(w.allCalls).length, 0, JSON.stringify(opts));
		assert.equal(w.fs.writes.length, 0, `${JSON.stringify(opts)}: 사본도 쓰지 않는다`);
	}
});

test("focus: 등록 exec가 던져도 load와 발송이 깨지지 않는다", () => {
	let registered;
	assert.doesNotThrow(() => {
		registered = wire({
			platform: "win32",
			exec: () => {
				throw new Error("boom");
			},
		});
	});
	assert.doesNotThrow(() => registered.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } }));
});

test("focus: 등록 exec가 돌려준 Promise가 거부돼도 load와 발송이 깨지지 않는다", async () => {
	let w;
	assert.doesNotThrow(() => {
		w = wire({ platform: "win32", exec: () => Promise.reject(new Error("boom")) });
		w.fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	});
	// 거부는 삼켜진다(테스트 프로세스를 unhandledRejection으로 깨지 않는다).
	await new Promise((resolve) => setImmediate(resolve));
});

test("focus(darwin): terminal-notifier가 있으면 절대 경로로 -activate에 __CFBundleIdentifier를 쓴다", () => {
	for (const [present, expected] of [
		["/opt/homebrew/bin/terminal-notifier", "/opt/homebrew/bin/terminal-notifier"],
		["/usr/local/bin/terminal-notifier", "/usr/local/bin/terminal-notifier"],
	]) {
		const { fire, calls, allCalls } = wire({
			platform: "darwin",
			env: { __CFBundleIdentifier: "com.googlecode.iterm2" },
			fs: fakeFs({ [present]: "" }),
		});
		// 확인은 exec를 쓰지 않는다(절대 경로 존재 검사만).
		assert.equal(allCalls.filter(([file]) => file === "which").length, 0);
		fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
		const sent = calls.filter(([file]) => file === expected);
		assert.equal(sent.length, 1, `exec 파일은 ${expected}`);
		assert.ok(path.posix.isAbsolute(expected));
		assert.deepEqual(sent[0][1], buildTerminalNotifierArgs(ASK_TITLE, "승인?", "com.googlecode.iterm2"));
		assert.ok(sent[0][1].includes("-activate"));
	}
});

test("focus(darwin): 악의적인 __CFBundleIdentifier면 TERM_PROGRAM 매핑으로 물러난다", () => {
	assert.equal(macBundleId({ __CFBundleIdentifier: "a; rm -rf ~" }), undefined);
	assert.equal(
		macBundleId({ __CFBundleIdentifier: "a; rm -rf ~", TERM_PROGRAM: "Apple_Terminal" }),
		"com.apple.Terminal",
	);
	const { fire, calls } = wire({
		platform: "darwin",
		env: { __CFBundleIdentifier: "a; rm -rf ~", TERM_PROGRAM: "Apple_Terminal" },
		fs: fakeFs({ "/opt/homebrew/bin/terminal-notifier": "" }),
	});
	fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	const sent = calls.filter(([file]) => file.includes("terminal-notifier"));
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0][1], buildTerminalNotifierArgs(ASK_TITLE, "승인?", "com.apple.Terminal"));
	assert.ok(!sent[0][1].some((arg) => arg.includes("rm -rf")));
});

test("focus(darwin): terminal-notifier가 없으면 osascript로 남는다", () => {
	const { fire, calls } = wire({ platform: "darwin", fs: fakeFs() });
	fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } });
	assert.equal(calls.filter(([file]) => file.includes("terminal-notifier")).length, 0);
	const osa = calls.filter(([file]) => file === "osascript");
	assert.equal(osa.length, 1);
	assert.deepEqual(osa[0][1], ["-e", buildMacosScript(ASK_TITLE, "승인?")]);
});

test("focus(darwin): 존재 확인이 덮어도 load와 알림이 막히지 않는다", () => {
	const broken = fakeFs();
	broken.existsSync = () => {
		throw new Error("EACCES");
	};
	const { fire, calls } = wire({ platform: "darwin", fs: broken });
	assert.doesNotThrow(() => fire("tool_call", { toolName: "ask_user", input: { question: "승인?" } }));
	assert.equal(calls[0][0], "osascript");
});

// --- focus-launcher.cs harness: 걷기·고르기 규칙을 결정적으로 검사한다(win32에서만) ---
//
// 실제 창/프로세스 상태는 실행마다 달라지므로, 기록된 체인을 tests/fixtures/focus-select.cs에
// 넣고 런처와 같은 SelectFocus 규칙(focus-launcher.cs)이 고르는지 본다. 런처 자체는 URI 외의
// 인자를 받지 않으므로 harness는 설치·등록되지 않는 테스트 전용이다.

/** 테스트 전용 선택 harness(cs 원본 경로, 설치·등록되지 않는다). */
const FOCUS_SELECT_CS = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "focus-select.cs");

/** 실제 csc로 harness를 한 번만 임시 디렉터리에 빌드하고 exe 경로를 돌려준다(런처 소스와 함께 컴파일). */
let selectExeCache;
function buildSelectExe() {
	if (selectExeCache) return selectExeCache;
	const dir = tmpDir("xiegent-focus-select-");
	const exe = path.join(dir, "select.exe");
	execFileSync(CSC_EXE, ["/nologo", "/target:exe", "/main:XiegentFocus.SelectFixture", `/out:${exe}`, FOCUS_LAUNCHER_ORIGIN, FOCUS_SELECT_CS], { timeout: 60000 });
	selectExeCache = exe;
	return exe;
}

/** 기록 체인을 탭 구분 임시 파일에 쓰고 그 절대 경로를 돌려준다(pid, name, hwnd, class, title, visible, ptyHosted). */
function chainFile(records) {
	const file = path.join(tmpDir("xiegent-focus-"), "chain.tsv");
	const lines = records.map((r) => [r.pid, r.name, r.hwnd, r.class, r.title, r.visible ? 1 : 0, r.ptyHosted ? 1 : 0].join("\t"));
	fs.writeFileSync(file, lines.join("\r\n") + "\r\n", "utf8");
	return file;
}

/** 기록 체인을 harness select에 넣어 {chosen}을 돌려준다(출력이 한 줄이어야 한다). */
function selectJson(records) {
	const out = execFileSync(buildSelectExe(), ["select", chainFile(records)], { encoding: "utf8", timeout: 30000 });
	const lines = out.split(/\r?\n/).filter((line) => line.trim() !== "");
	assert.equal(lines.length, 1, "한 줄만 출력한다");
	return { chosen: lines[0].trim() === "null" ? null : JSON.parse(lines[0]) };
}

/** harness explain을 돌려 {code, out, ms}를 돌려준다(ms는 프로세스 시작을 포함한 벽시계). */
function runExplain(exe, pid) {
	const start = Date.now();
	const r = spawnSync(exe, ["explain", String(pid)], { timeout: 30000, encoding: "utf8" });
	return { code: r.status, out: String(r.stdout ?? ""), ms: Date.now() - start };
}

test("focus-launcher explain: 실제 체인을 한 줄 JSON으로 내고 ConPTY 창을 고르지 않는다", { skip: process.platform !== "win32" }, () => {
	const exe = buildSelectExe();
	const { code, out } = runExplain(exe, process.pid);
	assert.equal(code, 0);
	const lines = out.split(/\r?\n/).filter((line) => line.trim() !== "");
	assert.equal(lines.length, 1, "한 줄만 출력한다");
	// 살아있는 프로세스·창 트리는 병렬 실행에서 달라지므로 이 시험은 모양만 본다.
	// 고르기 규칙은 focus-select.cs 픽스처 시험이 결정적으로 본다(체인이 비는 것은 환경 탓).
	const parsed = JSON.parse(lines[0]);
	assert.ok(Array.isArray(parsed.chain), "chain은 배열");
	assert.ok("chosen" in parsed, "chosen 키가 있다");
	if (parsed.chosen !== null) {
		assert.notEqual(parsed.chosen.class, "PseudoConsoleWindow", "ConPTY 프레임을 고르지 않는다");
		assert.notEqual(parsed.chosen.name, "explorer", "explorer를 고르지 않는다");
	}
});

test("focus-launcher timing: harness explain의 벽시계(프로세스 시작 포함)가 1000ms 미만이다", { skip: process.platform !== "win32" }, () => {
	const exe = buildSelectExe();
	// 임계값은 추정이다(실측 전에는 추정으로 표시). 예전 powershell 경로는 이 머신에서 전체 7.0초(WMI 단일 쿼리만 +5초).
	const { code, ms } = runExplain(exe, process.pid);
	assert.equal(code, 0);
	assert.ok(ms < 1000, `harness explain ${ms}ms < 1000ms`);
});

test("focus-rules: 기록된 실제 체인은 ConPTY를 건너뛰고 warp를 고른다", { skip: process.platform !== "win32" }, () => {
	const { chosen } = selectJson([
		{ pid: 260824, name: "powershell", hwnd: 5445632, class: "PseudoConsoleWindow", title: "", visible: true, ptyHosted: false },
		{ pid: 15784, name: "warp", hwnd: 67074, class: "Window Class", title: "Windows PowerShell", visible: true, ptyHosted: false },
		{ pid: 4242, name: "explorer", hwnd: 1234, class: "Progman", title: "Program Manager", visible: true, ptyHosted: false },
	]);
	assert.notEqual(chosen, null);
	assert.equal(chosen.pid, 15784);
	assert.equal(chosen.name, "warp");
	assert.equal(chosen.hwnd, 67074);
	assert.notEqual(chosen.class, "PseudoConsoleWindow");
});

test("focus-rules: pty가 위에 있는 conhost 창은 건너뛰고 터미널 앱을 고른다", { skip: process.platform !== "win32" }, () => {
	const { chosen } = selectJson([
		{ pid: 300, name: "powershell", hwnd: 9001, class: "ConsoleWindowClass", title: "PS", visible: true, ptyHosted: true },
		{ pid: 200, name: "windowsterminal", hwnd: 9002, class: "CASCADIA_HOSTING_WINDOW_CLASS", title: "wt", visible: true, ptyHosted: false },
	]);
	assert.notEqual(chosen, null);
	assert.equal(chosen.pid, 200);
	assert.equal(chosen.name, "windowsterminal");
	assert.equal(chosen.hwnd, 9002);
});

test("focus-rules: 창 클래스 이름은 대소문자를 구분하지 않고 ConPTY를 건너뛴다", { skip: process.platform !== "win32" }, () => {
	const { chosen } = selectJson([
		{ pid: 1, name: "node", hwnd: 100, class: "pseudoconsolewindow", visible: true, ptyHosted: false },
	]);
	assert.equal(chosen, null);
});

test("focus-rules: 창 클래스 이름은 대소문자를 구분하지 않고 pty conhost를 건너뛴다", { skip: process.platform !== "win32" }, () => {
	const { chosen } = selectJson([
		{ pid: 300, name: "powershell", hwnd: 9001, class: "consolewindowclass", title: "PS", visible: true, ptyHosted: true },
		{ pid: 200, name: "windowsterminal", hwnd: 9002, class: "CASCADIA_HOSTING_WINDOW_CLASS", title: "wt", visible: true, ptyHosted: false },
	]);
	assert.notEqual(chosen, null);
	assert.equal(chosen.pid, 200);
});

test("focus-rules: 보이지 않는 창은 건너뛴다", { skip: process.platform !== "win32" }, () => {
	const { chosen } = selectJson([
		{ pid: 10, name: "warp", hwnd: 500, class: "Window Class", title: "hidden", visible: false, ptyHosted: false },
		{ pid: 11, name: "warp", hwnd: 501, class: "Window Class", title: "shown", visible: true, ptyHosted: false },
	]);
	assert.notEqual(chosen, null);
	assert.equal(chosen.hwnd, 501);
});

test("focus-rules: ConPTY 창과 explorer만 있으면 null", { skip: process.platform !== "win32" }, () => {
	const { chosen } = selectJson([
		{ pid: 260824, name: "powershell", hwnd: 5445632, class: "PseudoConsoleWindow", title: "", visible: true, ptyHosted: false },
		{ pid: 4242, name: "explorer", hwnd: 1234, class: "Progman", title: "Program Manager", visible: true, ptyHosted: false },
	]);
	assert.equal(chosen, null);
});

test("focus-rules: pty가 없는 보통 conhost 창은 그대로 고른다", { skip: process.platform !== "win32" }, () => {
	const { chosen } = selectJson([
		{ pid: 400, name: "powershell", hwnd: 7001, class: "ConsoleWindowClass", title: "Windows PowerShell", visible: true, ptyHosted: false },
	]);
	assert.notEqual(chosen, null);
	assert.equal(chosen.pid, 400);
	assert.equal(chosen.class, "ConsoleWindowClass");
});

// --- 걷기(harness walk): 사이클·홉 상한·부모 없음 ---

/** pid->parent 맵을 탭 구분 임시 파일에 쓰고 그 절대 경로를 돌려준다. */
function walkFile(map) {
	const file = path.join(tmpDir("xiegent-focus-walk-"), "walk.tsv");
	const lines = Object.keys(map).map((pid) => `${pid}\t${map[pid]}`);
	fs.writeFileSync(file, lines.join("\r\n") + "\r\n", "utf8");
	return file;
}

/** harness walk를 돌려 AncestorIds를 쉼표로 이은 한 줄을 돌려준다. */
function walkIds(map, pid, hops) {
	const out = execFileSync(buildSelectExe(), ["walk", walkFile(map), String(pid), String(hops)], { encoding: "utf8", timeout: 30000 });
	return out.trim();
}

test("focus-rules walk: 순환 맵에서는 사이클에서 멈춘다", { skip: process.platform !== "win32" }, () => {
	assert.equal(walkIds({ 1: 2, 2: 3, 3: 1 }, 1, 16), "1,2,3");
});

test("focus-rules walk: 16홉보다 긴 체인은 정확히 16개에서 멈춘다", { skip: process.platform !== "win32" }, () => {
	const map = {};
	for (let i = 1; i <= 24; i++) map[i] = i + 1;
	const ids = walkIds(map, 1, 16).split(",");
	assert.equal(ids.length, 16);
	assert.equal(ids[0], "1");
	assert.equal(ids[15], "16");
});

test("focus-rules walk: 부모가 없으면 거기서 멈춘다", { skip: process.platform !== "win32" }, () => {
	assert.equal(walkIds({ 10: 11, 11: 0 }, 10, 16), "10,11");
	assert.equal(walkIds({ 10: 11 }, 10, 16), "10,11");
});

// --- 그룹 로드의 부작용 없음(extension-groups와 같은 경로) ---

test("focus: ux 그룹으로 확장을 로드해도 실행도 쓰기도 없다", async () => {
	// extension-groups와 같이 진짜 기본 factory(주입 없음)를 그룹으로 부른다.
	// 로드가 홈 사본을 쓰거나 디렉터리를 만들면 mtime으로 잡힌다.
	const dir = path.join(os.homedir(), ".xiegent", "bin");
	const targets = ["xiegent-focus.exe", "focus-launcher.cs", "xiegent-focus.stamp"];
	const stamp = () => {
		const out = {};
		for (const name of targets) {
			const file = path.join(dir, name);
			out[name] = fs.existsSync(file) ? fs.statSync(file).mtimeMs : undefined;
		}
		return out;
	};
	const before = { files: stamp(), dir: fs.existsSync(dir) ? fs.statSync(dir).mtimeMs : undefined };
	const mod = await import(new URL("../extensions/xiegent-ux/index.ts", import.meta.url).href);
	await mod.default(fakePi().pi);
	await new Promise((resolve) => setTimeout(resolve, 50));
	const after = { files: stamp(), dir: fs.existsSync(dir) ? fs.statSync(dir).mtimeMs : undefined };
	assert.deepEqual(after.files, before.files, "로드가 런처 파일을 쓰지 않는다");
	assert.equal(after.dir, before.dir, "로드가 디렉터리를 건드리지 않는다");
});

// --- 런처(focus-launcher.cs): 실제로 빌드해 클릭 대입을 재현한다 ---
//
// 레지스트리 명령은 "<exe>" "%1"이다. 탐색기가 URI를 "%1" 자리에 그대로 대입하면
// 런처가 받는 인자는 하나이고, 그것이 잘못된 모양이면(쪼개짐·인코딩·초과) 아무 것도 실행하지 않고 2로 끝난다.
// 가짜 focus.ps1을 옆에 두는 것은 회귀 방지다: 런처가 powershell을 다시 띄우면 그 스크립트가 ran.txt를 남긴다.

/** 가짜 focus.ps1: 자기 옆 ran.txt에 받은 인자와 실행된 명령줄을 적는다. */
const FAKE_FOCUS_PS1 = [
	"$joined = ($args | ForEach-Object { 'ARG[' + $_ + ']' }) -join ';'",
	"$line = $joined + ' COUNT[' + $args.Count + '] CMD[' + [Environment]::CommandLine + ']'",
	"Add-Content -Path (Join-Path -Path $PSScriptRoot -ChildPath 'ran.txt') -Value $line",
].join("\r\n");

/** 실제 csc로 런처를 임시 디렉터리에 빌드하고 그 경로들을 돌려준다. */
function buildLauncher() {
	const dir = tmpDir("xiegent-launcher-");
	const source = path.join(dir, "focus-launcher.cs");
	const exe = path.join(dir, "xiegent-focus.exe");
	fs.writeFileSync(source, readFileSync(FOCUS_LAUNCHER_ORIGIN, "utf8"), "utf8");
	execFileSync(CSC_EXE, ["/nologo", "/target:winexe", "/optimize+", `/out:${exe}`, source], { timeout: 60000 });
	fs.writeFileSync(path.join(dir, "focus.ps1"), FAKE_FOCUS_PS1, "utf8");
	return { dir, exe, ran: path.join(dir, "ran.txt") };
}

/** PE 헤더의 Subsystem 값(IMAGE_SUBSYSTEM_WINDOWS_GUI = 2). */
function peSubsystem(file) {
	const b = fs.readFileSync(file);
	assert.equal(b.readUInt16LE(0), 0x5a4d, "MZ 헤더");
	const pe = b.readUInt32LE(0x3c);
	assert.equal(b.readUInt32LE(pe), 0x00004550, "PE 서명");
	return b.readUInt16LE(pe + 0x5c);
}

/** 가짜 스크립트가 남은 기록을 읽는다(아직 없으면 빈 배열). */
function launcherRuns(ran) {
	if (!fs.existsSync(ran)) return [];
	return fs
		.readFileSync(ran, "utf8")
		.split(/\r?\n/)
		.filter((line) => line.trim() !== "");
}

/**
 * 레지스트리 명령 모양으로 런처를 돌린다: 탐색기가 "%1" 자리에 uri를 그대로 대입한 꼴을
 * windowsVerbatimArguments로 넘기고, windowsHide는 주지 않는다(런처가 스스로 창을 만들지 않아야 한다).
 * ms는 프로세스 시작을 포함한 벽시계다.
 */
function runLauncher(exe, tail) {
	const start = Date.now();
	const r = spawnSync(exe, [tail], { windowsVerbatimArguments: true, timeout: 60000, encoding: "utf8" });
	return { code: r.status, out: String(r.stdout ?? ""), err: String(r.stderr ?? ""), ms: Date.now() - start };
}

/** 레지스트리 대입 그대로: "<exe>" "<uri>". */
function registryTail(uri) {
	return `"${uri}"`;
}

test("focus-launcher: 빌드된 exe의 PE 하위 시스템은 GUI다(콘솔 창이 생기지 않는다)", { skip: process.platform !== "win32" }, () => {
	const { exe } = buildLauncher();
	assert.equal(peSubsystem(exe), 2, "IMAGE_SUBSYSTEM_WINDOWS_GUI");
});

/** 짧은 node 자식을 하나 띄워 종료를 기다린 뒤 그 pid를 돌려준다(더 이상 살아 있지 않은 pid). */
function deadPid() {
	const child = spawnSync(process.execPath, ["-e", "process.stdout.write('x')"], { encoding: "utf8", timeout: 30000 });
	assert.equal(child.status, 0);
	assert.ok(Number.isInteger(child.pid) && child.pid > 0, "자식 pid를 얻는다");
	return child.pid;
}

test("focus-launcher: 이미 종료된 pid의 올바른 URI는 출력 없이 0으로 끝나고 옆의 focus.ps1을 실행하지 않는다", { skip: process.platform !== "win32" }, () => {
	const { exe, ran } = buildLauncher();
	const pid = deadPid();
	const { code, out, err } = runLauncher(exe, registryTail(`xiegent-focus:${pid}`));
	assert.equal(code, 0);
	assert.equal(out.trim(), "", "출력 없음");
	assert.equal(err.trim(), "", "오류 출력 없음");
	// 이 시험이 되돌리기 검사가 되게 한다: 런처가 powershell spawn으로 돌아가면 가짜 focus.ps1이 ran.txt를 남겨 실패한다.
	assert.deepEqual(launcherRuns(ran), [], "가짜 focus.ps1은 실행되지 않는다");
});

test("focus-launcher: pid 0은 출력 없이 0으로 끝난다", { skip: process.platform !== "win32" }, () => {
	const { exe } = buildLauncher();
	const { code, out, err } = runLauncher(exe, registryTail("xiegent-focus:0"));
	assert.equal(code, 0);
	assert.equal(out.trim(), "", "출력 없음");
	assert.equal(err.trim(), "", "오류 출력 없음");
});

test("focus-launcher timing: 살아 있지 않은 pid의 런처 실행(프로세스 시작 포함)이 1000ms 미만이다", { skip: process.platform !== "win32" }, () => {
	const { exe } = buildLauncher();
	const pid = deadPid();
	// 임계값은 추정이다(실측 전에는 추정으로 표시). 예전 powershell 경로는 이 머신에서 전체 7.0초(WMI 단일 쿼리만 +5초).
	const { code, ms } = runLauncher(exe, registryTail(`xiegent-focus:${pid}`));
	assert.equal(code, 0);
	assert.ok(ms < 1000, `런처 실행 ${ms}ms < 1000ms`);
});

test("focus-launcher: 잘못된 입력은 종료 코드 2로 끝나고 스크립트를 실행하지 않는다", { skip: process.platform !== "win32" }, () => {
	const { exe, ran } = buildLauncher();
	const bad = [
		// 쪼개져 들어온 인자는 모드(select/explain)로 새지 않고 2로 끝나야 한다.
		'xiegent-focus:1" -Explain "',
		'xiegent-focus:1" select "x',
		'xiegent-focus:1" explain "1',
		"xiegent-focus:%22",
		"xiegent-focus:12345678901",
		// 10자리지만 int 범위를 넘는 값: TryParse 검사가 없으면 통과해 버린다.
		"xiegent-focus:2147483648",
		"xiegent-focus:9999999999",
		'xiegent-focus:1234" x',
		// 아랍-힌두 숫자([0-9]가 아니면 걸러야 한다)·자리수 넘친 0 패딩·대문자 스킴.
		"xiegent-focus:١٢٣",
		"xiegent-focus:0012345678901",
		"XIEGENT-FOCUS:1",
	];
	for (const uri of bad) {
		const { code, out, err } = runLauncher(exe, registryTail(uri));
		assert.equal(code, 2, `${uri}: 종료 코드 2`);
		assert.equal(out.trim(), "", `${uri}: 출력이 없다`);
		assert.equal(err.trim(), "", `${uri}: 오류 출력도 없다`);
	}
	// 인자 없이 부르는 경우.
	const none = spawnSync(exe, [], { windowsVerbatimArguments: true, timeout: 60000, encoding: "utf8" });
	assert.equal(none.status, 2, "인자가 없으면 종료 코드 2");
	assert.deepEqual(launcherRuns(ran), [], "가짜 스크립트는 한 번도 돌지 않는다");
});
