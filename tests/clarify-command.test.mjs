// Tests for extensions/xiegent-ux/clarify/index.ts: the /clarify command wiring
// plus the before_agent_start injection for eligible plain prompts.
// The regex scorer is gone: the agent judges clarity itself after reading the repo,
// so EVERY non-empty request delegates once via pi.sendUserMessage (never notify).
// - Empty args notify once and send nothing.
// - loadClarifyConfig reads <agentDir>/xiegent-clarify.json with safe defaults.
// - The extension registers the clarify command AND a before_agent_start handler;
//   the handler injects the verdict instructions only for eligible prompts.
// Modules are loaded with dynamic import: a failing import must fail the test.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-ux", "clarify", "index.ts");
const GATE_PATH = path.join(HERE, "..", "extensions", "xiegent-ux", "clarify", "gate.ts");

const gateModule = await import(pathToFileURL(GATE_PATH).href);
const { emptyGateState } = gateModule;

const indexModule = await import(pathToFileURL(INDEX_PATH).href);
const { clarifyInstructions } = indexModule;

// Fully specified (goal + path + constraints + test command), yet it still delegates:
// no regex decides "clear" any more - the agent judges clarity after reading the repo.
const CLEAR_REQUEST =
	"목표: 설정 화면이 처음 열릴 때 2초 넘게 걸리는 렌더링 지연을 없앤다.\n" +
	"대상 파일: src/settings.ts.\n" +
	"제약: 공개 API를 바꾸지 않는다.\n" +
	"검증: npm test를 실행해 모든 테스트가 통과하는지 확인한다.";
// Short and vague - delegates exactly like the fully specified request above.
const VAGUE_SHORT = "아이콘 파란색으로";

/** Wires the extension on a fake pi and records registered commands, on-handlers and messages. */
function wireClarify(extension, ...extensionArgs) {
	const commands = {};
	const onCalls = [];
	const sent = [];
	const pi = {
		on: (name) => {
			onCalls.push(name);
			return () => {};
		},
		registerCommand: (name, spec) => {
			commands[name] = spec;
		},
		sendUserMessage: (text) => {
			sent.push(String(text));
		},
	};
	const wired = extension(...extensionArgs);
	if (typeof wired === "function") wired(pi);
	assert.ok(commands.clarify, "/clarify command must be registered");
	return { command: commands.clarify, commands, onCalls, sent, pi };
}

/** Runs the /clarify handler and collects [text, level] notify calls. */
function runHandler(command, args) {
	const notices = [];
	const ctx = {
		cwd: process.cwd(),
		ui: {
			notify: (text, level) => {
				notices.push([String(text), level]);
			},
		},
	};
	return Promise.resolve(command.handler(args, ctx)).then(() => notices);
}

/** Splits the instructions return (multi-line string or string[]) into non-empty lines. */
function instructionLines(value) {
	const list = Array.isArray(value) ? value.map(String) : String(value).split("\n");
	return list.map((line) => line.trim()).filter((line) => line.length > 0);
}

test("the clarify command and a before_agent_start handler are registered", () => {
	const { clarifyExtension } = indexModule;
	assert.equal(typeof clarifyExtension, "function", "clarifyExtension must be exported");
	const cases = [[], [{ designDir: "design/specs" }]];
	for (const opts of cases) {
		const { commands, onCalls } = wireClarify(clarifyExtension, ...opts);
		assert.deepEqual(
			Object.keys(commands),
			["clarify"],
			`only /clarify may be registered, got ${JSON.stringify(Object.keys(commands))}`,
		);
		assert.deepEqual(onCalls, ["session_start", "session_compact", "before_agent_start"], `session reset handlers plus a before_agent_start injection handler must be registered, got ${JSON.stringify(onCalls)}`);
	}
});

test("empty args notify once and send nothing", async () => {
	const { clarifyExtension } = indexModule;
	const { command, sent } = wireClarify(clarifyExtension);
	for (const args of ["", "   ", "\n\t "]) {
		sent.length = 0;
		const notices = await runHandler(command, args);
		assert.deepEqual(
			notices,
			[["/clarify 뒤에 요청 내용을 입력하세요.", "info"]],
			`empty args must notify exactly once, got ${JSON.stringify(notices)}`,
		);
		assert.deepEqual(sent, [], `empty args must not send, got ${JSON.stringify(sent)}`);
	}
});

// /clarify는 점수에 관계없이 에이전트에 위임해 명확해질 때까지 이어간다.
// 새 지시문 기준: 마커, 판정 블록, 라운드당 경계선 1~4개, ask_user, designDir 경로.
const REQUIRED_SNIPPETS = [
	"[xiegent-clarify]",
	"Clarify the request below until it is clear",
	"Always start reply with verdict block.",
	"Clear: yes/no - N/10",
	"Missing:",
	"Filled in:",
	"1-4 per round",
	"ask_user",
	"questions",
	"Design doc path: docs/specs/YYYY-MM-DD-<slug>-design.md",
	"## Clarifications",
	"Skip",
];
// 구 지시문의 '턴당 1개' 규칙은 폐지됐다: 경계선만 라운드당 1~4개를 묻는다.
const REMOVED_SNIPPETS = ["announce the defaults in one line and proceed", "한 번에 질문 하나", "ONE question per turn", "exactly ONE question"];

test("any non-empty request delegates exactly once with the full protocol", async () => {
	const { clarifyExtension, CLARIFY_MARKER } = indexModule;
	assert.equal(typeof clarifyInstructions, "function", "clarifyInstructions must be exported");
	const expectedLines = instructionLines(clarifyInstructions("docs/specs"));
	assert.ok(expectedLines.length > 0, "clarifyInstructions must return lines");
	for (const request of [CLEAR_REQUEST, VAGUE_SHORT]) {
		const { command, sent } = wireClarify(clarifyExtension);
		const notices = await runHandler(command, request);
		assert.deepEqual(notices, [], `/clarify must not answer with a notice, got ${JSON.stringify(notices)}`);
		assert.equal(sent.length, 1, `must delegate exactly once, got ${JSON.stringify(sent)}`);
		const text = sent[0];
		assert.ok(text.includes(CLARIFY_MARKER), `must carry the clarify marker: ${JSON.stringify(text)}`);
		assert.ok(text.includes(`Request: ${request.trim()}`), `must carry the trimmed request: ${JSON.stringify(text)}`);
		for (const snippet of REQUIRED_SNIPPETS) {
			assert.ok(text.includes(snippet), `missing ${JSON.stringify(snippet)}: ${JSON.stringify(text)}`);
		}
		for (const removed of REMOVED_SNIPPETS) {
			assert.ok(!text.includes(removed), `the old one-per-turn rule must be gone, found ${JSON.stringify(removed)}: ${JSON.stringify(text)}`);
		}
		for (const line of expectedLines) {
			assert.ok(text.includes(line), `must embed the clarifyInstructions text, missing ${JSON.stringify(line)}`);
		}
	}
});

// 경계선 하나면 question, 둘 이상이면 questions 배열을 쓴다.
// 권장안·스킵·주관식 허용이 같은 블록에 들어간다.
const ASK_USER_BLOCK = "ask_user 1-4 per round (1=question, 2-4=questions array), max 2 rounds";
const ALL_CLEAR_BLOCK = "No boundaries: even on no, 'Questions: none - proceed as recommended'";

test("the delegation embeds the ask_user questions rule after the all-Clear block", async () => {
	const { clarifyExtension } = indexModule;
	const { command, sent } = wireClarify(clarifyExtension);
	const notices = await runHandler(command, VAGUE_SHORT);
	assert.deepEqual(notices, [], `/clarify must not answer with a notice, got ${JSON.stringify(notices)}`);
	const text = sent[0];
	assert.ok(text.includes(ALL_CLEAR_BLOCK), `missing the all-Clear block: ${JSON.stringify(text)}`);
	assert.ok(text.includes(ASK_USER_BLOCK), `missing the ask_user questions block: ${JSON.stringify(text)}`);
	assert.ok(text.includes("last 'Skip' with default in description"), `missing the last-option skip with its default: ${JSON.stringify(text)}`);
	assert.ok(text.includes("title ends ' (recommended)'"), `missing the recommended-title suffix: ${JSON.stringify(text)}`);
	assert.ok(text.includes("Skip"), `missing the skip choice: ${JSON.stringify(text)}`);
	assert.ok(text.includes("freeform"), `missing the freeform allowance: ${JSON.stringify(text)}`);
	for (const removed of REMOVED_SNIPPETS) {
		assert.ok(!text.includes(removed), `the old one-per-turn rule must be gone, found ${JSON.stringify(removed)}: ${JSON.stringify(text)}`);
	}
	assert.ok(
		text.indexOf(ASK_USER_BLOCK) > text.indexOf(ALL_CLEAR_BLOCK),
		`the ask_user block must come after the all-Clear block: ${JSON.stringify(text)}`,
	);
});

test("the delegated request text is trimmed", async () => {
	const { clarifyExtension } = indexModule;
	const { command, sent } = wireClarify(clarifyExtension);
	const notices = await runHandler(command, `  ${VAGUE_SHORT}  \n`);
	assert.deepEqual(notices, [], `/clarify must not answer with a notice, got ${JSON.stringify(notices)}`);
	assert.equal(sent.length, 1, `must delegate exactly once, got ${JSON.stringify(sent)}`);
	assert.ok(sent[0].includes(`Request: ${VAGUE_SHORT}`), `must carry the trimmed request: ${JSON.stringify(sent[0])}`);
});

test("a custom designDir overrides the design doc location", async () => {
	const { clarifyExtension } = indexModule;
	const { command, sent } = wireClarify(clarifyExtension, { designDir: "design/specs" });
	const notices = await runHandler(command, VAGUE_SHORT);
	assert.deepEqual(notices, [], `/clarify must not answer with a notice, got ${JSON.stringify(notices)}`);
	assert.equal(sent.length, 1, `must delegate exactly once, got ${JSON.stringify(sent)}`);
	assert.ok(sent[0].includes("Design doc path: design/specs/"), `must use the custom designDir: ${JSON.stringify(sent[0])}`);
	assert.ok(
		sent[0].includes("design/specs/YYYY-MM-DD-<slug>-design.md"),
		`instructions must use the custom designDir: ${JSON.stringify(sent[0])}`,
	);
	for (const line of instructionLines(clarifyInstructions("design/specs"))) {
		assert.ok(sent[0].includes(line), `must embed the custom clarifyInstructions text, missing ${JSON.stringify(line)}`);
	}
});

test("gate-off /clarify names no tool; gate-on /clarify orders clarify_verdict first", async () => {
	const { clarifyExtension } = indexModule;
	const off = wireClarify(clarifyExtension);
	await runHandler(off.command, VAGUE_SHORT);
	assert.equal(off.sent.length, 1, `gate-off must delegate once, got ${JSON.stringify(off.sent)}`);
	assert.ok(
		!off.sent[0].includes("clarify_verdict"),
		`gate-off /clarify must not order the missing tool: ${JSON.stringify(off.sent[0])}`,
	);
	const on = wireClarify(clarifyExtension, { gate: emptyGateState() });
	await runHandler(on.command, VAGUE_SHORT);
	assert.equal(on.sent.length, 1, `gate-on must delegate once, got ${JSON.stringify(on.sent)}`);
	assert.ok(
		on.sent[0].includes("clarify_verdict"),
		`gate-on /clarify must order clarify_verdict first: ${JSON.stringify(on.sent[0])}`,
	);
});

test("loadClarifyConfig reads designDir and falls back to docs/specs", () => {
	const { loadClarifyConfig } = indexModule;
	assert.equal(typeof loadClarifyConfig, "function", "loadClarifyConfig must be exported");
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clarify-config-"));
	const write = (name, content) => {
		const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
		if (content !== undefined) fs.writeFileSync(path.join(dir, "xiegent-clarify.json"), content);
		return dir;
	};

	// Valid file -> its designDir.
	assert.deepEqual(loadClarifyConfig(write("valid", JSON.stringify({ designDir: "design/notes" }))), {
		designDir: "design/notes",
	});

	// Missing file, bad JSON, missing/empty/non-string designDir -> default, never throws.
	assert.deepEqual(loadClarifyConfig(write("missing")), { designDir: "docs/specs" });
	assert.deepEqual(loadClarifyConfig(write("broken", "{not json")), { designDir: "docs/specs" });
	assert.deepEqual(loadClarifyConfig(write("nokey", JSON.stringify({}))), { designDir: "docs/specs" });
	assert.deepEqual(loadClarifyConfig(write("empty", JSON.stringify({ designDir: "" }))), { designDir: "docs/specs" });
	assert.deepEqual(loadClarifyConfig(write("number", JSON.stringify({ designDir: 42 }))), { designDir: "docs/specs" });
	assert.deepEqual(loadClarifyConfig(write("null", JSON.stringify({ designDir: null }))), { designDir: "docs/specs" });

	// A file that still has legacy thresholds keys loads designDir fine, without thresholds.
	const legacy = loadClarifyConfig(
		write("legacy", JSON.stringify({ thresholds: { clear: 8, needsClarify: 5 }, designDir: "design/old" })),
	);
	assert.deepEqual(legacy, { designDir: "design/old" }, `legacy thresholds must be ignored: ${JSON.stringify(legacy)}`);
	assert.ok(!("thresholds" in legacy), `result must have no thresholds key: ${JSON.stringify(legacy)}`);
});

test("the default export registers nothing when disabled", async () => {
	const def = indexModule.default;
	assert.equal(typeof def, "function", "default export must be a function");
	const savedDepth = process.env.PI_TASK_DEPTH;
	const savedFlag = process.env.XIEGENT_CLARIFY;
	const savedGate = process.env.XIEGENT_CLARIFY_GATE;
	const blankPi = () => {
		const commands = {};
		const tools = {};
		const onCalls = [];
		const pi = {
			on: (name) => {
				onCalls.push(name);
				return () => {};
			},
			registerCommand: (name, spec) => {
				commands[name] = spec;
			},
			registerTool: (tool) => {
				tools[tool.name] = tool;
			},
		};
		return { pi, commands, tools, onCalls };
	};
	try {
		// Enabled: the clarify command is registered.
		delete process.env.PI_TASK_DEPTH;
		delete process.env.XIEGENT_CLARIFY;
		delete process.env.XIEGENT_CLARIFY_GATE;
		{
			const { pi, commands, tools } = blankPi();
			await def(pi);
			assert.deepEqual(Object.keys(commands), ["clarify"], "enabled default export must register /clarify");
			assert.deepEqual(Object.keys(tools), ["clarify_verdict"], "enabled default export must register the clarify_verdict tool");
		}
		// Child session: silent.
		process.env.PI_TASK_DEPTH = "1";
		delete process.env.XIEGENT_CLARIFY;
		delete process.env.XIEGENT_CLARIFY_GATE;
		{
			const { pi, commands, tools, onCalls } = blankPi();
			await def(pi);
			assert.deepEqual(Object.keys(commands), [], "PI_TASK_DEPTH=1 must register nothing");
			assert.deepEqual(onCalls, [], "PI_TASK_DEPTH=1 must add no handlers");
			assert.deepEqual(Object.keys(tools), [], "PI_TASK_DEPTH=1 must register no tools");
		}
		// Explicitly off: silent.
		delete process.env.PI_TASK_DEPTH;
		process.env.XIEGENT_CLARIFY = "off";
		delete process.env.XIEGENT_CLARIFY_GATE;
		{
			const { pi, commands, tools, onCalls } = blankPi();
			await def(pi);
			assert.deepEqual(Object.keys(commands), [], "XIEGENT_CLARIFY=off must register nothing");
			assert.deepEqual(onCalls, [], "XIEGENT_CLARIFY=off must add no handlers");
			assert.deepEqual(Object.keys(tools), [], "XIEGENT_CLARIFY=off must register no tools");
		}
		// Gate off: command stays, tool is skipped.
		delete process.env.PI_TASK_DEPTH;
		delete process.env.XIEGENT_CLARIFY;
		process.env.XIEGENT_CLARIFY_GATE = "off";
		{
			const { pi, commands, tools } = blankPi();
			await def(pi);
			assert.deepEqual(Object.keys(commands), ["clarify"], "XIEGENT_CLARIFY_GATE=off must still register /clarify");
			assert.deepEqual(Object.keys(tools), [], "XIEGENT_CLARIFY_GATE=off must not register the clarify_verdict tool");
		}
	} finally {
		if (savedDepth === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = savedDepth;
		if (savedFlag === undefined) delete process.env.XIEGENT_CLARIFY;
		else process.env.XIEGENT_CLARIFY = savedFlag;
		if (savedGate === undefined) delete process.env.XIEGENT_CLARIFY_GATE;
		else process.env.XIEGENT_CLARIFY_GATE = savedGate;
	}
});
