// Final-format guard against the real pi session flow (AgentSession + extension runner + faux
// provider), not hand-fired events: a format correction continues via agent.continue(), which
// emits agent_start but not before_agent_start, while a follow-up (task_send on an idle child)
// reaches the child as an RPC "prompt" -> session.prompt() -> before_agent_start. These two
// boundaries decide whether the correction tool block and budget survive a correction yet reset
// for a follow-up run in the same child process.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

import { MAX_FORMAT_CORRECTIONS, registerChildGuards } from "../extensions/xiegent-task/child-guards.ts";
import { tmpDir } from "./tmp.mjs";

const BLOCK_REASON = "tools are disabled for this step";

test("real session: tools stay blocked through corrections, the budget caps them, and a follow-up prompt resets both", async () => {
	const work = tmpDir("xg-child-guards-session-");
	const agentDir = path.join(work, "agent");
	fs.mkdirSync(agentDir);

	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: path.join(agentDir, "models.json") });
	modelRuntime.registerNativeProvider(faux.provider);

	const resourceLoader = new DefaultResourceLoader({
		cwd: work,
		agentDir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "You are a test worker.",
		extensionFactories: [(pi) => registerChildGuards(pi, { PI_TASK_FINAL_FORMAT: "^PASS" })],
	});
	await resourceLoader.reload();

	const { session } = await createAgentSession({
		cwd: work,
		agentDir,
		model: faux.getModel(),
		thinkingLevel: "off",
		modelRuntime,
		resourceLoader,
		tools: ["bash"],
		sessionManager: SessionManager.inMemory(work),
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
	});

	const corrections = () => session.messages.filter((m) => m.customType === "xiegent-task:format").length;
	const toolResults = () =>
		session.messages
			.filter((m) => m.role === "toolResult")
			.map((m) => (m.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n"));
	const blocked = () => toolResults().filter((t) => t.includes(BLOCK_REASON)).length;
	const executed = () => toolResults().filter((t) => !t.includes(BLOCK_REASON)).length;
	const bashCall = () => fauxAssistantMessage([fauxToolCall("bash", { command: "git status" })]);

	try {
		// Run 1: every final message misses the format, and the model tries a tool during each
		// correction. Extra responses keep a regression (unbounded corrections) from hanging.
		faux.setResponses([
			fauxAssistantMessage("bad one"),
			bashCall(),
			fauxAssistantMessage("bad two"),
			bashCall(),
			fauxAssistantMessage("bad three"),
			fauxAssistantMessage("bad extra"),
			fauxAssistantMessage("bad extra"),
			fauxAssistantMessage("bad extra"),
		]);
		await session.prompt("do the task");
		// (a) Tool calls during a correction are blocked, never executed.
		assert.equal(blocked(), 2);
		assert.equal(executed(), 0);
		// (b) Corrections stop at the budget even though the format never matched.
		assert.equal(corrections(), MAX_FORMAT_CORRECTIONS);

		// Run 2, same session/process, entered the way task_send reaches an idle child:
		// a fresh prompt (RPC "prompt" -> session.prompt()).
		faux.setResponses([bashCall(), fauxAssistantMessage("bad followup"), bashCall(), fauxAssistantMessage("PASS: done"), fauxAssistantMessage("bad extra")]);
		await session.prompt("follow-up instruction");
		// (c) The follow-up's tool call executes again.
		assert.equal(executed(), 1);
		// (d) A bad final format in the follow-up is corrected and blocks tools again.
		assert.equal(corrections(), MAX_FORMAT_CORRECTIONS + 1);
		assert.equal(blocked(), 3);
	} finally {
		session.dispose();
	}
});
