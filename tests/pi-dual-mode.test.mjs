// The 4-mode classifier ported from xiegent-agy (#326, #332, #328) and pi extension integration tests.
//
// Modes: A = CLI lead outside Orca, B = lead started in an Orca pane, C = Orca worker, D = Orca bot session.
// Requirements order: 2 -> 7 -> 3 -> 1 -> 4 -> 5 -> 6 -> 8 -> 9 -> 10.
//
// `extensions/shared/orca-worker.ts` is imported as a namespace so this file still loads on `main` (before the
// classifier exists) and reports exact red failures for requirements 2, 3, 7, 8, etc.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { afterEach, describe, test } from "node:test";
import * as core from "../extensions/shared/orca-worker.ts";
import { findOrcaDelegation, isOrcaRedelegationAllowed } from "../extensions/shared/orca-delegation.ts";
import xiegentGate from "../extensions/xiegent-guard/gate/index.ts";
import { FORCED_GIT_REASON, LIGHT_LIMIT_REASON } from "../extensions/xiegent-guard/gate/gate.ts";
import { COMPLETION_GATE_SECTION, registerCompletionGate } from "../extensions/xiegent-review/completion-gate/index.ts";
import xiegentTask from "../extensions/xiegent-task/index.ts";
import { registerThreeTier, THREE_TIER_SECTION } from "../extensions/xiegent-ux/three-tier/index.ts";

const HEADER = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.";
const SESSION = "orca_session_id:12121212-3434-5656-7878-909090909090";
const TASK = "task_1a2b3c4d5e6f";
const DISPATCH = "ctx_1a2b3c4d5e6f";

/** Orca's worker preamble (the strict shape `detectOrcaWorkerPreamble` reads), made-up ids. */
const PREAMBLE = [
	HEADER,
	"Your coordinator's Orca session ID is: orca_session_id:bot-11111111-2222-3333-4444-555555555555",
	`Your task ID is: ${TASK}`,
	`Your Orca session ID is: ${SESSION}`,
	"",
	"The coordinator cannot see this chat.",
	"",
	"```sh",
	`  orca orchestration send --from ${SESSION} --type worker_done --subject "<s>" --body "<b>" --task-id ${TASK} --dispatch-id ${DISPATCH} --outcome succeeded`,
	"```",
	"",
	"=== TASK ===",
	"# 지시서: 파일 네 개를 고친다",
].join("\n");

const PLAIN = "이 함수 고쳐 줘";
const NOTE = "[Orca: Item 102 is In progress but nothing is running for it: start the work, set Waiting with what wakes you, or set Needs you.]";
const NOTED_PREAMBLE = `${NOTE}${PREAMBLE}`;
const PASTE_LEAD = "Please carry out this task from my Orca coordinator by following the brief I pasted below.";
const WRAPPED_PREAMBLE = `${PASTE_LEAD}\n\n<pasted_content id="a1b2">\n${PREAMBLE}\n</pasted_content id="a1b2">`;
const QUOTED_WRAPPED_PREAMBLE = `이 워커 지시서를 봐줘:\n\n${WRAPPED_PREAMBLE}`;

const HANDLE = "structworker_w1";
const UUID_HANDLE = "structworker_0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
const S128 = `structworker_${"a".repeat(128)}`;
const S129 = `structworker_${"a".repeat(129)}`;

/** Handles that are not a structured worker's handle (Requirement 7 and agy #326/#332 boundary table). */
const NOT_HANDLES = {
	"empty": "",
	"term_h1": "term_h1",
	"no suffix": "structworker_",
	"prefix only": "structworker",
	"extra space in id": "structworker_abc def",
	"uppercase prefix": "STRUCTWORKER_abc",
	"mixed case prefix": "Structworker_abc",
	"camel case prefix": "structWorker_abc",
	"129-character suffix": S129,
	"leading blank": ` ${HANDLE}`,
	"trailing blank": `${HANDLE} `,
	"tab prefix": `\t${HANDLE}`,
	"line break inside": "structworker_w1\nx",
	"trailing CRLF": "structworker_abc\r\n",
	"NUL inside": "structworker_abc\u0000",
	"hyphen after underscore": "structworker_-abc",
	"double underscore": "structworker__abc",
	"Cyrillic s (U+0455)": "\u0455tructworker_w1",
	"Cyrillic o (U+043E) in the prefix": "structw\u043Erker_w1",
	"fullwidth underscore (U+FF3F)": "structworker\uFF3Fw1",
	"Cyrillic a (U+0430) in the id": "structworker_\u0430bc",
};

const STRUCT_WORKER_NEW_WS = { ORCA_STRUCTURED_SESSION: "1", ORCA_CHAT_SCRATCH_DIR: "/tmp/s", ORCA_TERMINAL_HANDLE: HANDLE };
const STRUCT_WORKER_BOT_FOLDER = { ORCA_STRUCTURED_SESSION: "1", ORCA_BOT_TOOLS_TOKEN: "tok", ORCA_TERMINAL_HANDLE: HANDLE };
const STRUCT_WORKER_OFF = { ORCA_STRUCTURED_SESSION: "1", ORCA_TERMINAL_HANDLE: HANDLE, XIEGENT_ORCA_WORKER: "off" };
const BOT = { ORCA_STRUCTURED_SESSION: "1", ORCA_BOT_TOOLS_TOKEN: "tok", ORCA_CHAT_SCRATCH_DIR: "/tmp/s" };
const PANE = { ORCA_PANE_KEY: "p1", ORCA_TAB_ID: "t1", ORCA_WORKTREE_ID: "w1", ORCA_TERMINAL_HANDLE: "term_h1" };
const WORKER_START_CMD = `orca orchestration worker-start --from ${SESSION} --spec "<sub-task>" --worktree current --agent claude --json`;

/** resolveExecutionMode with a fixed first-message answer. */
const mode = (env, first = false, extra = {}) => {
	assert.equal(typeof core.resolveExecutionMode, "function", "resolveExecutionMode must be exported");
	return core.resolveExecutionMode({ env, firstMessageWorker: () => first, ...extra });
};

const shutdownHandlers = [];

afterEach(async () => {
	for (const fn of shutdownHandlers.splice(0)) {
		try {
			await fn({ reason: "exit" });
		} catch {
			// Best-effort cleanup.
		}
	}
	core.resetOrcaWorker({});
	delete globalThis[core.ORCA_WORKER_KEY];
});

function fakePi() {
	const handlers = {};
	const tools = new Map();
	const pi = {
		on(event, fn) {
			(handlers[event] ??= []).push(fn);
			if (event === "session_shutdown") shutdownHandlers.push(fn);
		},
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		registerCommand() {},
		registerMessageRenderer() {},
		sendUserMessage() {},
	};
	return { pi, handlers, tools };
}

// --- Requirement 2: structured worker handle + off switch (#328) ---

describe("Requirement 2: ORCA_TERMINAL_HANDLE=structworker_<id> is mode C even when off switch is set", () => {
	test("structured worker handle is C with or without bot token, pane vars, or UUID/128-char id", () => {
		assert.equal(mode(STRUCT_WORKER_NEW_WS), "C");
		assert.equal(mode(STRUCT_WORKER_BOT_FOLDER), "C");
		assert.equal(mode({ ORCA_TERMINAL_HANDLE: HANDLE, ORCA_PANE_KEY: "p1" }), "C");
		assert.equal(mode({ ORCA_TERMINAL_HANDLE: UUID_HANDLE }), "C");
		assert.equal(mode({ ORCA_TERMINAL_HANDLE: S128 }), "C");
		assert.deepEqual(core.classifyExecutionMode({ env: STRUCT_WORKER_BOT_FOLDER }), { mode: "C", source: "handle" });
		assert.equal(core.isOrcaWorkerEnvOn(STRUCT_WORKER_NEW_WS), true);
		assert.equal(core.isOrcaWorker(STRUCT_WORKER_NEW_WS), true);
	});

	test("XIEGENT_ORCA_WORKER=off|0|false does not turn off a structured worker handle (#328)", () => {
		for (const off of ["off", " OFF ", "Off", "0", "false"]) {
			const env = { ORCA_TERMINAL_HANDLE: HANDLE, XIEGENT_ORCA_WORKER: off };
			assert.equal(mode(env), "C", `${off} + handle`);
			assert.equal(core.isOrcaWorkerEnvOn(env), true, `${off} + handle envOn`);
			assert.equal(core.isOrcaWorkerEnvOff(env), false, `${off} + handle envOff`);
			assert.equal(core.isOrcaWorker(env), true, `${off} + handle isOrcaWorker`);
		}
		assert.equal(mode(STRUCT_WORKER_OFF), "C");
		assert.equal(mode({ ...STRUCT_WORKER_BOT_FOLDER, XIEGENT_ORCA_WORKER: "off" }), "C");
	});
});

// --- Requirement 7: near-miss handles are not C ---

describe("Requirement 7: near-miss ORCA_TERMINAL_HANDLE values are not C by handle alone", () => {
	test("every malformed or near-miss handle falls through to D (with token) or A (without)", () => {
		for (const [label, value] of Object.entries(NOT_HANDLES)) {
			assert.equal(mode({ ORCA_BOT_TOOLS_TOKEN: "tok", ORCA_TERMINAL_HANDLE: value }), "D", `with token: ${label}`);
			assert.equal(mode({ ORCA_TERMINAL_HANDLE: value }), "A", `alone: ${label}`);
			assert.equal(core.isOrcaWorkerEnvOn({ ORCA_TERMINAL_HANDLE: value }), false, `envOn: ${label}`);
		}
		// Valid prefix placed in other env vars is not a handle signal.
		assert.equal(mode({ ORCA_PANE_KEY: HANDLE, ORCA_AGENT_SESSION_ID: HANDLE, ORCA_BOT_TOOLS_TOKEN: HANDLE }), "D");
		assert.equal(mode({ ORCA_PANE_KEY: HANDLE }), "B");
	});

	test("1 MB near-miss handle is judged in linear time", () => {
		const t0 = performance.now();
		for (let i = 0; i < 20; i++) {
			assert.equal(mode({ ORCA_TERMINAL_HANDLE: `structworker_${"a".repeat(1_000_000)}!` }), "A");
		}
		assert.ok(performance.now() - t0 < 2000, `took ${Math.round(performance.now() - t0)} ms`);
	});
});

// --- Requirement 3: first message preamble + Orca note prefix + wrapped preamble ---

describe("Requirement 3: first message preamble and structured worker with Orca note prefix", () => {
	test("pure Orca preamble switches mode C without env; partial preamble only for delegation purpose", () => {
		assert.equal(core.detectOrcaWorkerPreamble(PREAMBLE).matched, true);
		assert.equal(core.syncOrcaWorkerFromPrompt(PREAMBLE, {}), true);
		assert.equal(core.isOrcaWorker({}), true);
		assert.equal(mode({}, true), "C");
		assert.equal(mode(BOT, true), "C", "C before D");
		assert.equal(mode({ ORCA_PANE_KEY: "p1" }, true), "C", "C before B");

		const partial = { firstMessageWorker: () => false, firstMessagePartial: () => true };
		assert.equal(core.resolveExecutionMode({ env: {}, ...partial }), "A");
		assert.equal(core.resolveExecutionMode({ env: {}, purpose: "lead-hooks", ...partial }), "A");
		assert.deepEqual(core.classifyExecutionMode({ env: {}, purpose: "delegation", ...partial }), { mode: "C", source: "partial-preamble" });
		assert.equal(core.resolveExecutionMode({ env: BOT, purpose: "delegation", ...partial }), "C");
	});

	test("Orca note in front of preamble is C in a structured worker, while text alone stays strict (same as agy #326)", () => {
		for (const text of [NOTED_PREAMBLE, `${NOTE}\n${PREAMBLE}`, `${NOTE} ${PREAMBLE}`]) {
			core.resetOrcaWorker({});
			assert.equal(core.syncOrcaWorkerFromPrompt(text, STRUCT_WORKER_NEW_WS), true, "structured worker with note");
			assert.equal(core.isOrcaWorker(STRUCT_WORKER_NEW_WS), true);
			assert.equal(core.syncOrcaWorkerFromPrompt("Follow-up prompt", STRUCT_WORKER_NEW_WS), true);

			// Without a worker handle/env, text with Orca's note in front does not flip a bot or lead.
			core.resetOrcaWorker({});
			assert.equal(core.detectOrcaWorkerPreamble(text).matched, false, "strict text check");
			assert.equal(core.syncOrcaWorkerFromPrompt(text, BOT), false, "bot quoting noted brief");
			assert.equal(core.syncOrcaWorkerFromPrompt(text, {}), false, "lead quoting noted brief");
		}
	});

	test("Claude pasted_content wrapper matches valid brief and rejects lead-quoted brief (same as agy)", () => {
		assert.equal(core.detectOrcaWorkerPreamble(WRAPPED_PREAMBLE).matched, true);
		assert.equal(core.detectOrcaWorkerPreamble(QUOTED_WRAPPED_PREAMBLE).matched, false);
		assert.equal(core.syncOrcaWorkerFromPrompt(WRAPPED_PREAMBLE, {}), true);
		core.resetOrcaWorker({});
		assert.equal(core.syncOrcaWorkerFromPrompt(QUOTED_WRAPPED_PREAMBLE, {}), false);
	});

	test("XIEGENT_ORCA_WORKER=off disables first-message reading when neither dispatch id nor handle is set", () => {
		for (const off of ["off", " OFF ", "0", "false"]) {
			assert.equal(mode({ XIEGENT_ORCA_WORKER: off }, true), "A", `${off} + preamble`);
			assert.equal(mode({ ...BOT, XIEGENT_ORCA_WORKER: off }, true), "D", `${off} + bot + preamble`);
			assert.equal(mode({ XIEGENT_ORCA_WORKER: off, ORCA_PANE_KEY: "p1" }, true), "B", `${off} + pane + preamble`);
		}
		let asked = 0;
		const reader = () => {
			asked++;
			return true;
		};
		core.resolveExecutionMode({ env: { XIEGENT_ORCA_WORKER: "off" }, firstMessageWorker: reader });
		core.resolveExecutionMode({ env: { ORCA_TERMINAL_HANDLE: HANDLE }, firstMessageWorker: reader });
		assert.equal(asked, 0);
	});
});

// --- Requirement 1: explicit worker env ---

describe("Requirement 1: explicit worker env activates mode C", () => {
	test("ORCA_DISPATCH_ID, ORCA_WORKER_DISPATCH_ID, XIEGENT_ORCA_WORKER=1|true|on are mode C", () => {
		assert.equal(mode({ ORCA_DISPATCH_ID: "ctx_1", ORCA_PANE_KEY: "p1", ORCA_BOT_TOOLS_TOKEN: "t" }), "C");
		assert.equal(mode({ ORCA_WORKER_DISPATCH_ID: "ctx_2", ORCA_BOT_TOOLS_TOKEN: "t" }), "C");
		for (const off of ["off", " OFF ", "0", "false"]) {
			assert.equal(mode({ ORCA_DISPATCH_ID: "ctx_1", XIEGENT_ORCA_WORKER: off }), "C", off);
		}
		for (const on of ["1", "true", "on", "On", " ON ", "TRUE", "\ton\n"]) {
			assert.equal(mode({ XIEGENT_ORCA_WORKER: on }), "C", JSON.stringify(on));
		}
		for (const on of ["1", "on"]) assert.equal(mode({ ...BOT, XIEGENT_ORCA_WORKER: on }), "C");
		for (const other of ["", "yes", "auto", "o n"]) assert.equal(mode({ XIEGENT_ORCA_WORKER: other }), "A", JSON.stringify(other));
	});
});

// --- Requirement 4: mode D (bot session) ---

describe("Requirement 4: ORCA_BOT_TOOLS_TOKEN without C signal is mode D", () => {
	test("bot tools token activates D and beats B; worker handle beats D", () => {
		assert.equal(mode(BOT), "D");
		assert.equal(mode({ ORCA_BOT_TOOLS_TOKEN: "tok" }), "D");
		assert.equal(mode({ ...BOT, ORCA_PANE_KEY: "p1" }), "D", "D before B");
		assert.equal(mode({ ORCA_DISPATCH_ID: "  ", ORCA_BOT_TOOLS_TOKEN: " tok " }), "D");
		assert.equal(mode({ ORCA_BOT_TOOLS_TOKEN: "tok", ORCA_TERMINAL_HANDLE: HANDLE }), "C", "C before D");
		assert.deepEqual(core.classifyExecutionMode({ env: BOT }), { mode: "D", source: "bot-token" });
	});
});

// --- Requirement 5: mode B (Orca terminal pane) ---

describe("Requirement 5: ORCA_PANE_KEY / ORCA_TAB_ID / ORCA_WORKTREE_ID without C/D is mode B", () => {
	test("any non-blank pane, tab, or worktree id activates B (including term_ handle)", () => {
		for (const name of ["ORCA_PANE_KEY", "ORCA_TAB_ID", "ORCA_WORKTREE_ID"]) {
			assert.equal(mode({ [name]: "x1" }), "B", name);
		}
		assert.equal(mode(PANE), "B");
		assert.deepEqual(core.classifyExecutionMode({ env: PANE }), { mode: "B", source: "orca-pane" });
		// Empty or blank values are absent.
		for (const blank of ["", " ", "\t\n", undefined]) {
			assert.equal(mode({ ORCA_PANE_KEY: blank, ORCA_TAB_ID: blank, ORCA_WORKTREE_ID: blank }), "A", JSON.stringify(blank));
		}
	});
});

// --- Requirement 6: mode A (outside Orca) + exception safety + policy ---

describe("Requirement 6: no C/D/B signal is mode A, never throws, and honors EXECUTION_MODE_POLICY", () => {
	test("no signal or blank values or ORCA_STRUCTURED_SESSION alone is mode A", () => {
		assert.equal(mode({}), "A");
		assert.equal(core.resolveExecutionMode({ env: {} }), "A");
		assert.equal(mode({ ORCA_CHAT_SCRATCH_DIR: "/tmp/s", ORCA_AGENT_SESSION_ID: "s1", ORCA_TERMINAL_HANDLE: "term_h1" }), "A");
		assert.equal(mode({ ORCA_STRUCTURED_SESSION: "1" }), "A");
		assert.equal(mode({ ORCA_DISPATCH_ID: "  ", ORCA_BOT_TOOLS_TOKEN: "", ORCA_PANE_KEY: "\t" }), "A");
		assert.deepEqual(core.classifyExecutionMode({ env: {} }), { mode: "A", source: "none" });
	});

	test("never throws on hostile env, reader, or policy arguments; reads env on every call", () => {
		const throwing = new Proxy({}, { get: () => { throw new Error("boom"); }, has: () => { throw new Error("boom"); } });
		assert.equal(core.resolveExecutionMode({ env: throwing }), "A");
		assert.equal(core.resolveExecutionMode({ env: throwing, firstMessageWorker: () => true }), "C");
		assert.equal(core.resolveExecutionMode({ env: {}, firstMessageWorker: () => { throw new Error("read"); } }), "A");
		assert.equal(core.resolveExecutionMode({ env: {}, purpose: "delegation", firstMessageWorker: () => false, firstMessagePartial: () => { throw new Error("read"); } }), "A");
		assert.equal(core.resolveExecutionMode({ env: null }), "A");

		// Hostile policy values fall back to defaults without throwing.
		const throwingPolicy = new Proxy({}, { get: () => { throw new Error("policy boom"); } });
		for (const badPolicy of [null, 1, {}, throwingPolicy, "worker", { structuredSessionOnly: "bad" }, { allowDelegationSwitch: "bad" }]) {
			assert.equal(core.classifyExecutionMode({ env: STRUCT_WORKER_NEW_WS, policy: badPolicy }).mode, "C");
			assert.equal(core.classifyExecutionMode({ env: BOT, policy: badPolicy }).mode, "D");
			assert.equal(core.classifyExecutionMode({ env: PANE, policy: badPolicy }).mode, "B");
			assert.equal(core.classifyExecutionMode({ env: {}, policy: badPolicy }).mode, "A");
			assert.equal(core.isOrcaWorkerDelegationSwitchOn({ XIEGENT_ORCA_WORKER_ALLOW_DELEGATION: "on" }, badPolicy), true);
		}

		// No global caching of env.
		const env = {};
		assert.equal(mode(env), "A");
		env.ORCA_BOT_TOOLS_TOKEN = "tok";
		assert.equal(mode(env), "D");
		env.ORCA_TERMINAL_HANDLE = HANDLE;
		assert.equal(mode(env), "C");
		delete env.ORCA_TERMINAL_HANDLE;
		delete env.ORCA_BOT_TOOLS_TOKEN;
		assert.equal(mode(env), "A");
	});

	test("EXECUTION_MODE_POLICY defaults and explicit policy overrides", () => {
		assert.deepEqual({ ...core.EXECUTION_MODE_POLICY }, { structuredSessionOnly: "hand-down", allowDelegationSwitch: "honor" });
		assert.ok(Object.isFrozen(core.EXECUTION_MODE_POLICY));
		assert.equal(core.isOrcaWorkerDelegationSwitchOn({ XIEGENT_ORCA_WORKER_ALLOW_DELEGATION: "on" }), true);
		assert.equal(isOrcaRedelegationAllowed({ XIEGENT_ORCA_WORKER_ALLOW_DELEGATION: "on" }), true);
		assert.equal(isOrcaRedelegationAllowed({}), false);

		const workerPolicy = { ...core.EXECUTION_MODE_POLICY, structuredSessionOnly: "worker" };
		assert.deepEqual(core.classifyExecutionMode({ env: { ORCA_STRUCTURED_SESSION: "1" }, policy: workerPolicy }), { mode: "C", source: "structured-session" });
		assert.equal(core.classifyExecutionMode({ env: BOT, policy: workerPolicy }).mode, "D");

		const ignoreSwitch = { ...core.EXECUTION_MODE_POLICY, allowDelegationSwitch: "ignore" };
		const workerAllow = { ORCA_TERMINAL_HANDLE: HANDLE, XIEGENT_ORCA_WORKER_ALLOW_DELEGATION: "on" };
		assert.equal(core.isOrcaWorkerDelegationSwitchOn(workerAllow, ignoreSwitch), false);
		assert.equal(core.isOrcaWorkerDelegationBlocked("task", workerAllow, ignoreSwitch), true);
	});
});

// --- Requirement 8: pi extensions in mode C bypass lead plan gate & 3-file cap, block worker delegation ---

describe("Requirement 8: mode C pi worker bypasses lead plan gate / 3-file cap / lead delegation rules and blocks worker delegation", () => {
	const WORKER_ENVS = [
		["structured worker (new workspace)", STRUCT_WORKER_NEW_WS],
		["structured worker (bot folder, token + handle)", STRUCT_WORKER_BOT_FOLDER],
		["structured worker + XIEGENT_ORCA_WORKER=off (#328)", STRUCT_WORKER_OFF],
		["explicit ORCA_DISPATCH_ID", { ORCA_DISPATCH_ID: "ctx_1" }],
		["explicit XIEGENT_ORCA_WORKER=on", { XIEGENT_ORCA_WORKER: "on" }],
		// #136: the same signals with a pane variable (without it the env would read as mode A and not test worker detection).
		["pane + ORCA_DISPATCH_ID + XIEGENT_ORCA_WORKER=off", { ORCA_PANE_KEY: "p1", ORCA_DISPATCH_ID: "ctx_1", XIEGENT_ORCA_WORKER: "off" }],
		["pane + structured worker handle + XIEGENT_ORCA_WORKER=off", { ORCA_PANE_KEY: "p1", ORCA_STRUCTURED_SESSION: "1", ORCA_TERMINAL_HANDLE: HANDLE, XIEGENT_ORCA_WORKER: "off" }],
		["pane + XIEGENT_ORCA_WORKER=1", { ORCA_PANE_KEY: "p1", XIEGENT_ORCA_WORKER: "1" }],
		["pane + XIEGENT_ORCA_WORKER=true", { ORCA_PANE_KEY: "p1", XIEGENT_ORCA_WORKER: "true" }],
	];

	for (const [label, workerEnv] of WORKER_ENVS) {
		test(`(${label}) plan gate allows 4+ non-.md edits without parallel_plan, blocks delegation tools and worker-start, keeps safety guard`, async () => {
			const gatePi = fakePi();
			xiegentGate(gatePi.pi, { env: workerEnv });

			const ctx = { cwd: process.cwd() };
			const options = { promptGuidelines: [] };
			// Even with Orca's idle-item note in front of the preamble or a plain prompt, mode C skips lead gate hints.
			const before = await gatePi.handlers.before_agent_start[0](
				{ prompt: NOTED_PREAMBLE, systemPromptOptions: options },
				ctx,
			);
			assert.equal(before, undefined, `${label}: no GATE_HINT_MESSAGE`);
			assert.equal(options.promptGuidelines.length, 0, `${label}: no lead plan/3-file guidelines`);

			// 4+ distinct non-.md files without parallel_plan must pass (no lead 3-file cap or plan gate).
			for (const file of ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]) {
				const res = await gatePi.handlers.tool_call[0]({ toolName: "write", input: { path: file } }, ctx);
				assert.equal(res, undefined, `${label}: write ${file} must not be blocked by plan gate`);
			}
			assert.equal(
				await gatePi.handlers.tool_call[0]({ toolName: "bash", input: { command: "npm run typecheck" } }, ctx),
				undefined,
				`${label}: mutating/build bash must not be blocked by plan gate`,
			);

			// Worker delegation tools and `orca orchestration worker-start` are blocked.
			for (const toolName of ["task", "subagent", "Agent", "SubagentWorkflow"]) {
				const blocked = await gatePi.handlers.tool_call[0]({ toolName, input: { prompt: "sub" } }, ctx);
				assert.equal(blocked?.block, true, `${label}: ${toolName} must be blocked`);
				assert.equal(blocked?.reason, core.ORCA_WORKER_DELEGATION_BLOCK_REASON);
			}
			const redeleg = await gatePi.handlers.tool_call[0]({ toolName: "bash", input: { command: WORKER_START_CMD } }, ctx);
			assert.equal(redeleg?.block, true, `${label}: orca worker-start must be blocked`);
			assert.match(redeleg?.reason, /orca orchestration ask|worker_done/);

			// Safety guard (force push) stays active in worker mode.
			const forced = await gatePi.handlers.tool_call[0]({ toolName: "bash", input: { command: "git push --force origin main" } }, ctx);
			assert.equal(forced?.block, true, `${label}: force push must stay blocked`);
			assert.match(forced?.reason, new RegExp(FORCED_GIT_REASON.slice(0, 20)));
		});

		test(`(${label}) three-tier, completion-gate, and xiegentTask treat the session as worker mode C`, async () => {
			// three-tier: no <three_tier> lead delegation rule injected; stale section removed.
			const ttPi = fakePi();
			registerThreeTier(ttPi.pi, { env: workerEnv, orcaInstalled: () => true });
			const ttSections = { [THREE_TIER_SECTION]: "stale", other: "kept" };
			ttPi.handlers.before_agent_start[0]({ prompt: NOTED_PREAMBLE, systemPromptOptions: { sections: ttSections } }, {});
			assert.equal(ttSections[THREE_TIER_SECTION], undefined, `${label}: three-tier section must be omitted`);
			assert.equal(ttSections.other, "kept");

			// completion-gate: no <completion_gate> section injected.
			const cgPi = fakePi();
			registerCompletionGate(cgPi.pi, { env: workerEnv });
			const cgSections = { [COMPLETION_GATE_SECTION]: "stale" };
			cgPi.handlers.before_agent_start[0]({ prompt: NOTED_PREAMBLE, messageType: "user", systemPromptOptions: { sections: cgSections } }, {});
			assert.equal(cgSections[COMPLETION_GATE_SECTION], undefined, `${label}: completion-gate section must be omitted`);

			// xiegentTask: blocks direct task.execute and registers worker web-search tools.
			const taskPi = fakePi();
			xiegentTask(taskPi.pi, { codegraphOpts: { baseEnv: workerEnv } });
			assert.equal(taskPi.tools.has("keenable_search"), true, `${label}: worker web search registered`);
			const taskTool = taskPi.tools.get("task");
			assert.ok(taskTool);
			await assert.rejects(
				() => taskTool.execute("tc1", { description: "sub", prompt: "do", subagent_type: "backend" }, undefined, undefined, { cwd: process.cwd() }),
				/single Orca worker/i,
			);
		});
	}
});

// --- Requirement 9: mode A and mode B keep main lead gate & delegation behavior ---

describe("Requirement 9: modes A and B preserve main lead plan gate, 3-file cap, and delegation rules", () => {
	const LEAD_CASES = [
		["mode A (outside Orca)", {}],
		["mode B (Orca terminal pane)", PANE],
	];

	for (const [label, leadEnv] of LEAD_CASES) {
		test(`(${label}) plan gate blocks un-planned edit, caps light mode at 3 non-.md files, does not block implementer tasks, and injects three-tier`, async () => {
			// 1. Without light verdict: first write is blocked by parallel-gate.
			const gatePi = fakePi();
			xiegentGate(gatePi.pi, { env: leadEnv });
			const ctx = { cwd: process.cwd() };
			const options = { promptGuidelines: [] };
			const before = await gatePi.handlers.before_agent_start[0]({ prompt: PLAIN, systemPromptOptions: options }, ctx);
			assert.ok(before, `${label}: lead gets GATE_HINT_MESSAGE`);
			assert.ok(options.promptGuidelines.length > 0, `${label}: lead gets plan guidelines`);

			const blockedWrite = await gatePi.handlers.tool_call[0]({ toolName: "write", input: { path: "a.ts" } }, ctx);
			assert.equal(blockedWrite?.block, true, `${label}: un-planned write must be blocked`);
			assert.match(blockedWrite?.reason, /\[parallel-gate\]/);

			// The lead decides who implements: an implementer task is not blocked for the assignment.
			const blockedTask = await gatePi.handlers.tool_call[0](
				{ toolName: "task", input: { subagent_type: "backend", description: "impl", prompt: "do" } },
				ctx,
			);
			assert.equal(blockedTask?.block, undefined, `${label}: implementer task is not blocked for the assignment`);

			// 2. With light verdict: 3 non-.md files allowed, 4th blocked by LEAD_FILE_LIMIT.
			const lightPi = fakePi();
			const lightVerdict = {
				thinking: "low",
				tier: "mechanical",
				confidence: 0.99,
				risky: false,
				tierProbs: { mechanical: 0.99, ordinary: 0.01, hard: 0.0 },
				hardReported: true,
				log: "jev: light",
			};
			xiegentGate(lightPi.pi, {
				env: leadEnv,
				classify: async () => lightVerdict,
				classifyContext: async () => ({ stopReason: "stop", answers: { work: { probability: 0.99 } } }),
			});
			await lightPi.handlers.before_agent_start[0]({ prompt: "오타 하나 고쳐줘", systemPromptOptions: { promptGuidelines: [] } }, ctx);
			for (const f of ["one.ts", "two.ts", "three.ts"]) {
				assert.equal(await lightPi.handlers.tool_call[0]({ toolName: "write", input: { path: f } }, ctx), undefined, `${label}: light ${f}`);
			}
			const fourth = await lightPi.handlers.tool_call[0]({ toolName: "write", input: { path: "four.ts" } }, ctx);
			assert.equal(fourth?.block, true, `${label}: 4th file must hit 3-file cap`);
			assert.ok(fourth?.reason.includes(LIGHT_LIMIT_REASON), `${label}: 4th file reason must contain LIGHT_LIMIT_REASON`);

			// 3. completion-gate stays injected in modes A and B; three-tier stays injected in mode B only (omitted in mode A).
			const ttPi = fakePi();
			registerThreeTier(ttPi.pi, { env: leadEnv, orcaInstalled: () => true });
			const ttSections = { [THREE_TIER_SECTION]: "stale" };
			ttPi.handlers.before_agent_start[0]({ prompt: PLAIN, systemPromptOptions: { sections: ttSections } }, {});
			if (leadEnv === PANE) {
				assert.ok(ttSections[THREE_TIER_SECTION] && ttSections[THREE_TIER_SECTION] !== "stale", `${label}: three-tier stays injected`);
			} else {
				assert.equal(ttSections[THREE_TIER_SECTION], undefined, `${label}: three-tier section must be omitted`);
			}

			// Mode B without orca installed must omit <three_tier>.
			if (leadEnv === PANE) {
				const ttNoOrca = fakePi();
				registerThreeTier(ttNoOrca.pi, { env: leadEnv, orcaInstalled: () => false });
				const ttNoOrcaSections = { [THREE_TIER_SECTION]: "stale" };
				ttNoOrca.handlers.before_agent_start[0]({ prompt: PLAIN, systemPromptOptions: { sections: ttNoOrcaSections } }, {});
				assert.equal(ttNoOrcaSections[THREE_TIER_SECTION], undefined, `${label}: three-tier omitted when orca not installed`);
			}

			const cgPi = fakePi();
			registerCompletionGate(cgPi.pi, { env: leadEnv });
			const cgSections = {};
			cgPi.handlers.before_agent_start[0]({ prompt: PLAIN, messageType: "user", systemPromptOptions: { sections: cgSections } }, {});
			assert.ok(cgSections[COMPLETION_GATE_SECTION], `${label}: completion-gate stays injected`);

			// 4. findOrcaDelegation sanity: still detects worker-start and allows worker_done.
			assert.deepEqual(findOrcaDelegation(WORKER_START_CMD), { kind: "worker-start" });
			assert.equal(findOrcaDelegation("orca orchestration send --type worker_done --subject ok --body done"), undefined);
		});
	}
});
