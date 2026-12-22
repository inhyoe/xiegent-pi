import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, on } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import "./hermetic-env.mjs";
import { createRetrier, limitKind } from "../extensions/xiegent-task/retry.ts";
import { tmpDir } from "./tmp.mjs";

const ULTRA = "google-ai-ultra/gemini-4-neon";
const ANTHROPIC = "anthropic-4/claude-sonnet";
const FALLBACK = "openai-codex/gpt-6.2-sol";
const SIGNED_OUT = "OAuth refresh failed for google-ai-ultra: Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.";
const REFRESH = "OAuth refresh failed for anthropic-4: Anthropic token refresh request failed.";
const REFUSED = `${REFRESH} body={"error":"invalid_grant","error_description":"Refresh token not found or invalid"}`;
const answer = (model) => `<answer>Read complete on ${model}</answer>\n<evidence>Fixture read</evidence>`;
const IDENTITY = { reason: "identity_unknown", retryable: false, confirmed: true, promptNotSent: true };

function attempts(onProviderLogin) {
	const { runWithRetry } = createRetrier({
		runChild: async (spec, state) => Object.assign(state, spec.outcome),
		rests: new Map(), maskModel: () => "masked/model", onProviderLogin,
	});
	return (model, outcome) => runWithRetry(
		{ model, tools: ["read"], prompt: "read", outcome },
		{ status: "queued", usage: { toolCalls: 0 }, failures: 0, items: [], output: "" },
		1, 0, undefined, () => {},
	);
}
const failure = (error, managedTerminal) => ({ status: "error", error, limit: limitKind(error), managedTerminal });

for (const [name, model, positives, negatives] of [
	["managed: only confirmed identity loss before the prompt", ULTRA, [failure("identity lost", IDENTITY)], [
		failure(SIGNED_OUT, { ...IDENTITY, confirmed: false }),
		failure(SIGNED_OUT, { ...IDENTITY, promptNotSent: false }),
		failure(SIGNED_OUT, { ...IDENTITY, reason: "ready_timeout" }),
	]],
	["native: signed-out text, but not limits or timeouts", ULTRA, [failure("Your plan sign-in is no longer valid.")], [
		failure("429 monthly quota exceeded"), failure("usage limit reached"), failure("timed out after 30s"),
	]],
	["native: only refused refresh credentials, not other refresh errors", ANTHROPIC, [
		failure(REFUSED), ...["invalid_refresh_token", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"].map((code) => failure(`${REFRESH} ${code}`)),
	], [
		failure(`${REFRESH} fetch failed: ECONNRESET`), failure(`${REFRESH} gateway timeout`), failure(`${REFRESH} invalid_scope`),
		failure("invalid_grant without an OAuth refresh failure"), failure(`${REFRESH} not_invalid_grant`),
	]],
	["native: long nested text is attributed to the model that ran", ANTHROPIC, [
		failure(`${"detail ".repeat(15_000)}OAuth refresh failed for nested-provider: invalid_grant`),
	], [failure(`${"detail ".repeat(15_000)}${REFRESH} invalid_scope`)]],
]) {
	test(name, async () => {
		const events = [];
		const run = attempts((...event) => events.push(event));
		for (const outcome of negatives) await run(model, outcome);
		await run("agy/gemini-4-neon", failure(SIGNED_OUT));
		assert.deepEqual(events, []);
		for (const outcome of positives) await run(model, outcome);
		assert.deepEqual(events, positives.map(() => [model.split("/")[0], "ended"]));
	});
}

test("only a completed attempt on the same provider signals recovery", async () => {
	const events = [];
	const run = attempts((...event) => events.push(event));
	await Promise.all([run(ULTRA, failure(SIGNED_OUT)), run(ULTRA, failure(SIGNED_OUT))]);
	await run(ULTRA, { status: "cancelled" });
	await run(FALLBACK, { status: "completed" });
	await run(ULTRA, { status: "completed" });
	await run(ULTRA, failure(SIGNED_OUT));
	assert.deepEqual(events, [
		["google-ai-ultra", "ended"], ["google-ai-ultra", "ended"],
		["openai-codex", "completed"], ["google-ai-ultra", "completed"], ["google-ai-ultra", "ended"],
	]);
});

const agentDir = process.env.PI_CODING_AGENT_DIR;
fs.mkdirSync(agentDir, { recursive: true });
const { default: taskExtension } = await import("../extensions/xiegent-task/index.ts");

async function runTool({ language, model, error, hasUI = true, throws = false, exerciseRecovery = false }) {
	const cwd = tmpDir("xg-login-ended-");
	fs.writeFileSync(path.join(agentDir, "xiegent-ui.json"), JSON.stringify({ version: 1, language }));
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ agents: { librarian: { model, fallback: [FALLBACK] } }, retries: 1 }));
	const handlers = new Map();
	const events = new EventEmitter();
	const warnings = [];
	let primaryError = error;
	let task;
	taskExtension({
		on(name, handler) { const list = handlers.get(name) ?? []; list.push(handler); handlers.set(name, list); },
		registerTool(tool) { if (tool.name === "task") task = tool; },
		registerCommand() {}, registerMessageRenderer() {},
		sendMessage(message) { if (message.customType === "xiegent-task:completion") events.emit("completion", message.details.tasks); },
	}, {
		autoReview: false,
		codegraphOpts: { pathDirs: [], log() {} },
		roleRouting: { env: {}, log() {} },
		spawnFn(_command, args, opts) {
			assert.ok(args.includes("--model"), "only fake task children may spawn");
			const ref = args[args.indexOf("--model") + 1];
			const fail = ref === model && primaryError;
			const message = { role: "assistant", stopReason: fail ? "error" : "stop", errorMessage: fail || undefined, content: fail ? [] : [{ type: "text", text: answer(ref) }] };
			const code = `process.stdin.once("data", () => { for (const type of ["turn_start", "message_end", "agent_end", "agent_settled"]) console.log(JSON.stringify({ type, message: ${JSON.stringify(message)} })); });`;
			return spawn(process.execPath, ["-e", code], opts);
		},
	});
	const ctx = { cwd, hasUI, mode: hasUI ? "tui" : "print", modelRegistry: { find: (provider, id) => ({ provider, id }) }, ui: {
		setWidget() {}, notify(text, severity) {
			if (!/^(?:Signed out:|로그인이 풀렸습니다:)/.test(text)) return;
			warnings.push([text, severity]);
			if (throws) throw new Error("TUI closed");
		},
	} };
	const fire = (event, reason) => Promise.all((handlers.get(event) ?? []).map((handler) => handler({ reason }, ctx)));
	const run = async (count, expected) => {
		const completions = on(events, "completion", { signal: AbortSignal.timeout(15_000) });
		try {
			const calls = Array.from({ length: count }, (_, i) => task.execute(`call-${i}`, {
				description: "Read fixture", prompt: "Read the fixture", subagent_type: "librarian", thinking: "off",
				single_reason: "one read-only fixture; no independent work to split",
			}, undefined, undefined, ctx));
			const results = await Promise.all(calls);
			const states = [];
			if (hasUI) {
				const pending = new Set(results.flatMap((r) => r.details.background));
				for await (const [batch] of completions) {
					states.push(...batch.filter((state) => pending.delete(state.id)));
					if (!pending.size) break;
				}
			} else states.push(...results.flatMap((r) => r.details.children));
			assert.equal(states.length, count);
			for (const state of states) {
				assert.equal(state.status, "completed");
				assert.equal(state.model, expected);
				assert.equal(state.output, answer(expected));
				assert.equal(state.failures, expected === model ? 0 : 1);
			}
		} finally {
			await completions.return();
		}
	};
	try {
		await fire("session_start", "startup");
		await run(exerciseRecovery ? 2 : 1, FALLBACK);
		if (exerciseRecovery) {
			await run(1, FALLBACK); // another provider's success does not re-arm the warning
			assert.equal(warnings.length, 1);
			primaryError = undefined;
			await run(1, model);
			primaryError = error;
			await run(1, FALLBACK);
		}
		return warnings;
	} finally {
		await fire("session_shutdown", "exit");
	}
}

for (const [name, options, expected] of [
	["Korean, concurrent de-duplication and recovery", { language: "ko", model: ULTRA, error: SIGNED_OUT, exerciseRecovery: true },
		Array(2).fill(["로그인이 풀렸습니다: Google AI Ultra. 다시 로그인하기: /login google-ai-ultra", "warning"])],
	["English, even if notify throws", { language: "en", model: ANTHROPIC, error: REFUSED, throws: true },
		[["Signed out: anthropic-4. Sign in again with /login anthropic-4", "warning"]]],
	["no TUI", { language: "en", model: ULTRA, error: SIGNED_OUT, hasUI: false }, []],
]) {
	test(`task tool hands over normally: ${name}`, async () => assert.deepEqual(await runTool(options), expected));
}
