import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import xiegentClarify, { isEligiblePrompt } from "../extensions/xiegent-ux/clarify/index.ts";

const WORK_REQUEST = "Reduce the settings screen rendering delay by two seconds.";

function wireClarify() {
	const commands = {};
	const handlers = {};
	const tools = [];
	const sent = [];
	xiegentClarify({
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: (name, spec) => { commands[name] = spec; },
		registerTool: (tool) => { tools.push(tool.name); },
		sendUserMessage: (text) => { sent.push(text); },
	});
	return { command: commands.clarify, handlers, tools, sent };
}

function useAgentDir(t) {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clarify-config-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return dir;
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

test("ordinary prompts, old markers, and short answers get no added message", async () => {
	const { handlers, sent } = wireClarify();
	assert.ok(handlers.before_agent_start?.length);
	for (const prompt of [WORK_REQUEST, `[xiegent-clarify]\n${WORK_REQUEST}`, "네"]) {
		for (const handle of handlers.before_agent_start) {
			assert.equal(await handle({ prompt, messageType: "user" }, { cwd: process.cwd() }), undefined);
		}
	}
	assert.deepEqual(sent, []);
});

test("the git-lifecycle prompt filter still excludes non-user, short, and old-marker prompts", () => {
	assert.equal(isEligiblePrompt(WORK_REQUEST, "user"), true);
	assert.equal(isEligiblePrompt(WORK_REQUEST, "custom"), false);
	assert.equal(isEligiblePrompt("네", "user"), false);
	assert.equal(isEligiblePrompt(`[xiegent-clarify]\n${WORK_REQUEST}`, "user"), false);
});

test("clarify registers no tools or tool blockers", () => {
	const { tools, handlers } = wireClarify();
	assert.deepEqual(tools, []);
	assert.equal(handlers.tool_call, undefined);
});

test("empty args notify once in either UI language and send nothing", async (t) => {
	const dir = useAgentDir(t);
	const { command, sent } = wireClarify();
	for (const [language, message] of [
		["ko", "/clarify 뒤에 요청 내용을 입력하세요."],
		["en", "Add the request after /clarify."],
	]) {
		fs.writeFileSync(path.join(dir, "xiegent-ui.json"), JSON.stringify({ version: 1, language }));
		for (const args of ["", "   ", "\n\t "]) {
			assert.deepEqual(await runHandler(command, args), [[message, "info"]]);
		}
	}
	assert.deepEqual(sent, []);
});

test("/clarify sends one user message with concise instructions and the configured design path", async (t) => {
	const dir = useAgentDir(t);
	fs.writeFileSync(path.join(dir, "xiegent-clarify.json"), JSON.stringify({ designDir: "design/notes" }));
	const { command, sent } = wireClarify();
	assert.deepEqual(await runHandler(command, `  ${WORK_REQUEST}  \n`), []);
	assert.equal(sent.length, 1);
	const suffix = `\n\nDesign doc path: design/notes/YYYY-MM-DD-<slug>-design.md\n\nRequest: ${WORK_REQUEST}`;
	assert.ok(sent[0].endsWith(suffix));
	const instructions = sent[0].slice(0, -suffix.length);
	assert.ok(instructions.length <= 900, `instructions were ${instructions.length} characters`);
	assert.match(instructions, /^Clarify the request below\. Read the repository first\./);
	assert.match(instructions, /only about choices that are hard to reverse or change the result/);
	assert.match(instructions, /ask_user for 1-4 questions per round, with the recommended option first/);
	assert.match(instructions, /State the defaults used for everything else/);
	assert.match(instructions, /For project-size work, write the agreed answers under '## Clarifications' in the design document and wait for approval before writing product code/);
	assert.ok(instructions.includes("A skipped or missing answer is not approval to publish, deploy, delete, pay or send anything externally."));
	assert.doesNotMatch(instructions, /verdict|score|\/10|\[xiegent-clarify\]/i);
});

test("/clarify falls back to docs/specs for missing or broken config", async (t) => {
	const dir = useAgentDir(t);
	for (const contents of [undefined, "{not json", '{"designDir":42}']) {
		if (contents !== undefined) fs.writeFileSync(path.join(dir, "xiegent-clarify.json"), contents);
		const { command, sent } = wireClarify();
		assert.deepEqual(await runHandler(command, WORK_REQUEST), []);
		assert.equal(sent.length, 1);
		assert.ok(sent[0].includes("docs/specs/YYYY-MM-DD-<slug>-design.md"));
	}
});

test("child sessions register no clarify command or hooks", (t) => {
	const previous = process.env.PI_TASK_DEPTH;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = previous;
	});
	process.env.PI_TASK_DEPTH = "1";
	const { command, handlers, tools } = wireClarify();
	assert.equal(command, undefined);
	assert.deepEqual(handlers, {});
	assert.deepEqual(tools, []);
});
