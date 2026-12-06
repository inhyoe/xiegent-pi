// Tests for the shared RO state (docs/specs/2026-11-09-reviewer-small-fix-design.md R1):
// extensions/shared/readonly-state.ts plus the guardrails publisher.
//
// Each extension loads through its own jiti loader (moduleCache: false), so the state is
// shown here through two separate module copies of the same file. Removing the publisher
// calls from guardrails (wire time or a mode change) makes these tests fail behaviorally.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

delete process.env.PI_TASK_DEPTH; // these tests wire guardrails as the lead session

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_PATH = path.join(HERE, "..", "extensions", "shared", "readonly-state.ts");
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "index.ts");

// Two copies, like two extensions loading the same module through separate loaders.
const stateA = await import(pathToFileURL(STATE_PATH).href + "?a");
const stateB = await import(pathToFileURL(STATE_PATH).href + "?b");
const indexModule = await import(pathToFileURL(INDEX_PATH).href);

const KEY = stateA.READONLY_STATE_KEY;
const PLAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "readonly-state-"));

function clearState() {
	delete globalThis[KEY];
}

// Every test starts and ends with no shared object, so nothing leaks between tests.
beforeEach(clearState);
afterEach(clearState);

/** Fake pi exposing the drivers guardrails needs; the real factory registers on it. */
function wire() {
	const handlers = {};
	const commands = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: (name, spec) => {
			commands[name] = spec;
		},
	};
	indexModule.guardrailsExtension({ liveRoot: PLAIN_DIR })(pi);
	return {
		input: (text, source = "interactive") => {
			assert.ok(Array.isArray(handlers.input), "input must be wired");
			return handlers.input[0]({ type: "input", text, source }, {});
		},
		command: async (name, args = "") => {
			assert.ok(commands[name], `/${name} must be registered`);
			await commands[name].handler(args, { cwd: PLAIN_DIR, ui: { notify: () => {} } });
		},
	};
}

// Spec R1 Scenario 1. 잡는 것: a module copy that keeps its own state instead of the shared
// globalThis object (per-loader drift). 놓치는 것: it does not prove the real jiti loaders
// behave this way, only that two imported copies share one object.
test("state: two module copies share one object and see each other's publishes", () => {
	assert.notEqual(stateA.publishReadOnly, stateB.publishReadOnly, "the two copies must be distinct modules");

	stateA.publishReadOnly(true);
	assert.equal(stateB.readOnlyIsOff(), false, "copy B sees copy A's publish");
	const first = globalThis[KEY];

	stateB.publishReadOnly(false);
	assert.equal(stateA.readOnlyIsOff(), true, "copy A sees copy B's publish");
	assert.equal(globalThis[KEY], first, "the shared object is updated in place, never replaced");

	stateA.publishReadOnly(true);
	assert.equal(stateB.readOnlyIsOff(), false, "toggling back keeps the same object");
	assert.equal(globalThis[KEY], first, "identity survives repeated publishes");
});

// Spec R1 Scenario 2 (fail closed). 잡는 것: a truthiness or string comparison that reads a
// malformed shared object as "off" and lets an edit through. 놓치는 것: other malformed
// shapes (symbol values, a getter that throws) are not covered.
test("state: bad shared shapes fail closed (readOnlyIsOff is false)", () => {
	assert.equal(stateA.readOnlyIsOff(), false, "missing object");

	globalThis[KEY] = {};
	assert.equal(stateB.readOnlyIsOff(), false, "empty object");

	globalThis[KEY] = { readOnly: "false" };
	assert.equal(stateB.readOnlyIsOff(), false, "string 'false'");

	globalThis[KEY] = { readOnly: true };
	assert.equal(stateB.readOnlyIsOff(), false, "true");

	globalThis[KEY] = null;
	assert.equal(stateB.readOnlyIsOff(), false, "null");

	globalThis[KEY] = [];
	assert.equal(stateB.readOnlyIsOff(), false, "array");

	stateA.publishReadOnly(false);
	assert.equal(stateB.readOnlyIsOff(), true, "a publish replaces a bad shape with a good one");
});

// Spec R1 Scenario 3 through the real factory. 잡는 것: guardrails that never publishes, or
// publishes only on the command path and not on the prompt phrase. 놓치는 것: it reads the
// state only at these points, not during a live child's tool calls.
test("guardrails: publishes at wire time and on every RO mode change", async () => {
	// A stale "on" from an earlier session must be corrected at wire time, not inherited.
	stateA.publishReadOnly(true);
	const h = wire();
	assert.equal(stateB.readOnlyIsOff(), true, "off at start (wire time publishes the current state)");

	await h.command("readonly", "on");
	assert.equal(stateB.readOnlyIsOff(), false, "on after /readonly on");

	await h.command("readonly", "status");
	assert.equal(stateB.readOnlyIsOff(), false, "status does not change it");

	h.input("이제 수정해도 돼");
	assert.equal(stateB.readOnlyIsOff(), true, "off after the user input off-phrase");

	h.input("이거 무조건 read모드로 해줘");
	assert.equal(stateB.readOnlyIsOff(), false, "on after the user input on-phrase");

	// Plain extension input is not the user speaking, so it must not publish a change
	// (a "[telegram] …" extension input is the user and does toggle; see gate.userToggleText).
	h.input("이제 수정해도 돼", "extension");
	assert.equal(stateB.readOnlyIsOff(), false, "plain extension input leaves the shared state alone");

	await h.command("readonly", "off");
	assert.equal(stateB.readOnlyIsOff(), true, "off after /readonly off");
});
