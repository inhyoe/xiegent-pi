import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { hasProviderCredential, resolveMemoryModelCandidates, runWithModelFallback } from "../extensions/xiegent-memory/model-fallback.ts";
import { ensureRepo } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const configuredModel = "commandcode/deepseek/deepseek-v4.1-flash-fast";
const sessionModel = "openai-codex/gpt-test";
const fallback = "anthropic/claude-test";
const secret = ["secret", "memory-credential-fixture"].join("-");

test("a standalone pi session tries authenticated fallbacks before using its current model", async () => {
	const agentDir = tmpDir("memory-model-fallback-");
	fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({
		"openai-codex": { type: "oauth", access: secret },
	}));
	const candidates = resolveMemoryModelCandidates({
		configuredModel,
		configuredFallbacks: ["openai/gpt-test", fallback, fallback, sessionModel],
		sessionModel,
		agentDir,
		env: { ANTHROPIC_API_KEY: secret },
	});
	assert.deepEqual(candidates, [fallback, sessionModel]);
	const attempts = [];
	const response = await runWithModelFallback(candidates, async (model) => {
		attempts.push(model);
		if (model === fallback) throw new Error("403 Access denied");
		return "[]";
	});
	assert.deepEqual(attempts, [fallback, sessionModel]);
	assert.equal(response, "[]");
});

test("an absent or malformed auth file keeps the configured model and allows the session model", () => {
	const agentDir = tmpDir("memory-model-auth-");
	const opts = { agentDir, env: {}, configuredModel, sessionModel };
	assert.deepEqual(resolveMemoryModelCandidates(opts), [configuredModel, sessionModel]);
	for (const malformed of ["{", "[]"]) {
		fs.writeFileSync(path.join(agentDir, "auth.json"), malformed);
		assert.deepEqual(resolveMemoryModelCandidates(opts), [configuredModel, sessionModel]);
	}
	fs.writeFileSync(path.join(agentDir, "auth.json"), "{}");
	for (const invalid of [undefined, "/gpt-test", "openai-codex/"]) {
		assert.deepEqual(resolveMemoryModelCandidates({ ...opts, sessionModel: invalid }), [configuredModel]);
	}
	assert.deepEqual(resolveMemoryModelCandidates(opts), [sessionModel]);
});

test("credential checks use provider and environment key presence only", () => {
	const agentDir = tmpDir("memory-model-keys-");
	fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ commandcode: { key: secret } }));
	const env = Object.defineProperty({}, "GEMINI_API_KEY", { get: () => assert.fail("credential value was read") });
	assert.equal(hasProviderCredential("commandcode", { agentDir, env }), true);
	assert.equal(hasProviderCredential("google", { agentDir, env }), true);
	assert.equal(hasProviderCredential("openai-codex", { agentDir, env }), false);
	assert.deepEqual(resolveMemoryModelCandidates({
		agentDir, env, configuredModel, configuredFallbacks: ["google/gemini-test"], sessionModel: configuredModel,
	}), [configuredModel, "google/gemini-test"]);
});

test("fallback stops on success or a non-access error, and masks exhausted access failures", async () => {
	const candidates = [configuredModel, sessionModel];
	assert.equal(await runWithModelFallback(candidates, async (model) => model), configuredModel);
	const attempts = [];
	for (const error of [new Error("401"), new Error("No API key found"), new Error("Not logged in"),
		new Error('Model "test" not found'), { status: 404 }]) {
		assert.equal(await runWithModelFallback(candidates, async (model) => {
			if (model === configuredModel) throw error;
			return model;
		}), sessionModel);
	}
	await assert.rejects(runWithModelFallback(candidates, async (model) => {
		attempts.push(model);
		throw new Error("503 Service unavailable");
	}), /503 Service unavailable/);
	assert.deepEqual(attempts, [configuredModel]);
	await assert.rejects(runWithModelFallback(candidates, async () => {
		throw new Error(`503 Service unavailable: ${secret}`);
	}), (error) => !error.message.includes(secret) && error.cause === undefined);
	await assert.rejects(runWithModelFallback(candidates, async () => {
		throw new Error(`401 Invalid API key: ${secret}`);
	}), { message: "Memory model authentication or access failed (check login and model availability)" });
});

test("an abort never starts another candidate, even if the runner reports an access error", async () => {
	const controller = new AbortController();
	const attempts = [];
	const candidates = [configuredModel, sessionModel];
	await assert.rejects(runWithModelFallback(candidates, async (model) => {
		attempts.push(model);
		controller.abort();
		throw new Error("401");
	}, controller.signal), { name: "AbortError" });
	await assert.rejects(runWithModelFallback(candidates, async (model) => {
		attempts.push(model);
	}, controller.signal), { name: "AbortError" });
	assert.deepEqual(attempts, [configuredModel]);
});

test("Reflection, Tidy, and Wiki ingest use the current pi model with their real child runners", async (t) => {
	const agentDir = tmpDir("memory-model-pi-");
	const home = path.join(agentDir, "memory");
	const script = path.join(agentDir, "fake-pi.mjs");
	const attemptFile = path.join(agentDir, "models.log");
	const wikiModel = "google/gemini-test";
	fs.mkdirSync(home);
	ensureRepo(home);
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({
		wiki: { model: wikiModel }, recall: { enabled: false },
	}));
	fs.writeFileSync(path.join(agentDir, "auth.json"), '{"openai-codex": {}}');
	fs.writeFileSync(script, `
		import fs from "node:fs";
		const model = process.argv[process.argv.indexOf("--model") + 1];
		process.stdin.resume();
		process.stdin.on("end", () => {
			fs.appendFileSync(${JSON.stringify(attemptFile)}, model + "\\n");
			const message = model === ${JSON.stringify(sessionModel)}
				? { role: "assistant", content: [{ type: "text", text: "[]" }], stopReason: "stop" }
				: { role: "assistant", errorMessage: "Unknown model", stopReason: "error" };
			console.log(JSON.stringify({ type: "message_end", message }));
		});
	`);
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevScript = process.argv[1];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.argv[1] = script;
	const commands = new Map();
	const events = new Map();
	t.after(async () => {
		try {
			await events.get("session_shutdown")?.();
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			process.argv[1] = prevScript;
			delete globalThis[Symbol.for("xiegent.memory")];
		}
	});
	xiegentMemory({
		on: (name, handler) => events.set(name, handler),
		registerCommand: (name, command) => commands.set(name, command),
		registerTool: () => {},
	}, { memoryHome: home, env: { GEMINI_API_KEY: secret, XIEGENT_MEMORY_CONSENT: "off" }, wikiMinConversationBytes: 1 });
	const notices = [];
	const ctx = {
		cwd: agentDir,
		ui: { notify: (text) => notices.push(text) },
		sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "Keep project decisions in git." } }] },
	};
	await events.get("session_start")({}, { ...ctx, model: { provider: "openai-codex", id: "" } });
	await events.get("agent_end")?.({}, { ...ctx, model: { provider: "openai-codex", id: "gpt-test" } });
	await commands.get("reflect").handler("", ctx);
	await commands.get("memory").handler("tidy", ctx);
	assert.deepEqual(fs.readFileSync(attemptFile, "utf8").trim().split("\n"), [sessionModel, wikiModel, sessionModel, sessionModel]);
	assert.ok(notices.includes("memory: nothing new"));
	assert.ok(notices.includes("memory tidy: nothing new"));
	assert.ok(notices.every((line) => !line.includes("failed") && !line.includes(secret)));
});

test("model_select updates sessionModel so subsequent Reflection uses the newly selected model", async (t) => {
	const agentDir = tmpDir("memory-model-select-");
	const home = path.join(agentDir, "memory");
	const script = path.join(agentDir, "fake-pi.mjs");
	const attemptFile = path.join(agentDir, "models.log");
	const switchedModel = "openai-codex/switched-test";
	fs.mkdirSync(home);
	ensureRepo(home);
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({
		recall: { enabled: false },
		wiki: { enabled: false },
	}));
	fs.writeFileSync(path.join(agentDir, "auth.json"), '{"openai-codex": {}}');
	fs.writeFileSync(script, `
		import fs from "node:fs";
		const model = process.argv[process.argv.indexOf("--model") + 1];
		process.stdin.resume();
		process.stdin.on("end", () => {
			fs.appendFileSync(${JSON.stringify(attemptFile)}, model + "\\n");
			const message = model === ${JSON.stringify(switchedModel)}
				? { role: "assistant", content: [{ type: "text", text: "[]" }], stopReason: "stop" }
				: { role: "assistant", errorMessage: "Unknown model", stopReason: "error" };
			console.log(JSON.stringify({ type: "message_end", message }));
		});
	`);
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevScript = process.argv[1];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.argv[1] = script;
	const commands = new Map();
	const events = new Map();
	t.after(async () => {
		try {
			await events.get("session_shutdown")?.();
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			process.argv[1] = prevScript;
			delete globalThis[Symbol.for("xiegent.memory")];
		}
	});
	xiegentMemory({
		on: (name, handler) => events.set(name, handler),
		registerCommand: (name, command) => commands.set(name, command),
		registerTool: () => {},
	}, { memoryHome: home, env: { XIEGENT_MEMORY_CONSENT: "off" } });
	const notices = [];
	const ctx = {
		cwd: agentDir,
		ui: { notify: (text) => notices.push(text) },
		sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "Switch models mid-session." } }] },
	};
	await events.get("session_start")({}, { ...ctx, model: { provider: "openai-codex", id: "initial-test" } });
	const onModelSelect = events.get("model_select");
	assert.equal(typeof onModelSelect, "function", "xiegent-memory must subscribe to model_select");
	await onModelSelect({ model: { provider: "openai-codex", id: "switched-test" } }, ctx);
	// Incomplete model_select payload must not wipe the updated sessionModel.
	await onModelSelect({ model: { provider: "openai-codex", id: "" } }, ctx);
	await commands.get("reflect").handler("", ctx);
	assert.deepEqual(fs.readFileSync(attemptFile, "utf8").trim().split("\n"), [switchedModel]);
	assert.ok(notices.includes("memory: nothing new"));
});

