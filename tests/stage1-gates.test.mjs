// Stage 1 regression tests for the gate extensions.
//
// retro: the prompt that goes to the external Jev classifier must be secret-masked
// (mask first, then truncate), and the 3 s race timer must not outlive the call.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

// The retro extension resolves ~/.xiegent/retro-log.jsonl from os.homedir() when it
// writes, so point the home at a temp dir before any handler runs (and keep it there).
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "stage1-home-"));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

const { default: registerRetro } = await import("../extensions/xiegent-memory/retro/index.ts");
const { JEV_TIMEOUT_MS } = await import("../extensions/xiegent-memory/retro/retro.ts");
const { redactText } = await import("../extensions/shared/redact.ts");

const ENV_KEYS = ["XIEGENT_RETRO", "PI_TASK_DEPTH"];
let savedEnv = {};
beforeEach(() => {
	savedEnv = {};
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
	process.env.XIEGENT_RETRO = "on"; // the gate is opt-in
	delete process.env.PI_TASK_DEPTH;
});
afterEach(() => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
});

// Assembled so no complete secret-shaped literal sits in the source.
const FAKE_KEY = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");

function collectHandlers() {
	const handlers = {};
	registerRetro({ on: (name, fn) => (handlers[name] = fn) });
	return handlers;
}

/** A model registry that records what the classifier would be sent and answers "not a 지적". */
function fakeRegistry() {
	const calls = [];
	return {
		calls,
		findOfType: (type, provider, id) => ({ type, provider, id }),
		classify: async (model, context, options) => {
			calls.push({ model, context, options });
			return { stopReason: "stop", answers: { pointed: { probability: 0.1 } } };
		},
	};
}

const userStart = (handlers, prompt, registry) =>
	handlers.before_agent_start({ prompt, messageType: "user" }, { cwd: process.cwd(), modelRegistry: registry });

// ---------- retro: classifier input is redacted ----------

test("retro: the prompt sent to the Jev classifier has secrets masked", async () => {
	const registry = fakeRegistry();
	await userStart(collectHandlers(), `이거 왜 이렇게 오래 걸리냐? 키는 ${FAKE_KEY} 이거야`, registry);

	assert.equal(registry.calls.length, 1);
	const state = registry.calls[0].context.state;
	assert.equal(typeof state, "string");
	assert.ok(!state.includes(FAKE_KEY), "the raw key reached the classifier");
	assert.ok(state.includes(redactText(FAKE_KEY)), "the masked form is expected in its place");
	assert.ok(state.includes("이거 왜 이렇게 오래 걸리냐?"), "ordinary text is left alone");
});

test("retro: masking happens before truncation, so a secret cut by the 4000 limit cannot leak a prefix", async () => {
	const registry = fakeRegistry();
	// The key starts at index 3985: slicing first would keep 15 of its characters, too few
	// for the secret pattern to match, so they would go out unmasked.
	const prompt = `${"가".repeat(3984)} ${FAKE_KEY} 뒤쪽 내용`;
	await userStart(collectHandlers(), prompt, registry);

	const state = registry.calls[0].context.state;
	assert.ok(!state.includes("sk-ant"), "a key prefix survived the truncation");
	assert.ok(state.includes(redactText(FAKE_KEY).slice(0, 5)), "the masked form should sit where the key was");
	assert.equal(state.length, 4000);
});

test("retro: the classifier input is still capped at 4000 characters", async () => {
	const registry = fakeRegistry();
	await userStart(collectHandlers(), "긴 요청이야 ".repeat(1000), registry);
	assert.equal(registry.calls[0].context.state.length, 4000);
});

// ---------- retro: the race timer is cleared ----------

test("retro: the Jev race timer is cleared once the classifier has answered", async () => {
	const realSet = globalThis.setTimeout;
	const realClear = globalThis.clearTimeout;
	const created = [];
	const cleared = new Set();
	globalThis.setTimeout = (fn, ms, ...rest) => {
		const handle = realSet(fn, ms, ...rest);
		if (ms === JEV_TIMEOUT_MS) created.push(handle);
		return handle;
	};
	globalThis.clearTimeout = (handle) => {
		cleared.add(handle);
		return realClear(handle);
	};
	try {
		const registry = fakeRegistry();
		const handlers = collectHandlers();
		await userStart(handlers, "이건 그냥 평범한 요청이야", registry);
		// #177: before_agent_start no longer waits for the classifier; agent_before_settle does, so after it the
		// classifier has answered and the judgment has finished.
		await handlers.agent_before_settle({ entries: [], outcome: "completed" }, { cwd: process.cwd() });
		assert.equal(registry.calls.length, 1);
	} finally {
		globalThis.setTimeout = realSet;
		globalThis.clearTimeout = realClear;
	}
	assert.equal(created.length, 1, "exactly one race timer was armed");
	assert.ok(cleared.has(created[0]), "the race timer was left running after the classifier answered");
});
