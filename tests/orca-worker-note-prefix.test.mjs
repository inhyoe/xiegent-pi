// An Orca structured worker whose first message starts with Orca's item note is still a worker (ported from xiegent-agy #326, #332).
//
// Orca can prepend `[Orca: Item 102 is In progress ...]` to a structured worker's first message. The strict text
// reading (`detectOrcaWorkerPreamble`) requires the fixed header sentence as the whole of line 1 so a lead or bot
// quoting that brief never flips into worker mode; the structured worker's handle (`ORCA_TERMINAL_HANDLE=structworker_<id>`)
// is the env signal that keeps the worker in mode C (even with XIEGENT_ORCA_WORKER=off, #328).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	detectOrcaWorkerPreamble,
	isOrcaWorker,
	isOrcaWorkerDelegationBlocked,
	isOrcaWorkerEnvOff,
	isOrcaWorkerEnvOn,
	ORCA_WORKER_KEY,
	resetOrcaWorker,
	syncOrcaWorkerFromPrompt,
} from "../extensions/shared/orca-worker.ts";
import xiegentGate from "../extensions/xiegent-guard/gate/index.ts";
import { registerThreeTier, THREE_TIER_SECTION } from "../extensions/xiegent-ux/three-tier/index.ts";
import xiegentTask from "../extensions/xiegent-task/index.ts";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const HEADER = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.";
const SESSION = "orca_session_id:66666666-7777-8888-9999-000000000000";
const TASK = "task_0a1b2c3d4e5f";
const DISPATCH = "ctx_0a1b2c3d4e5f";

const SUB_DISPATCH = [
	"=== SUB-DISPATCH ===",
	"If the task asks for helper workers, start them here. They report to you: their",
	"questions, escalations, and worker_done arrive in your own `check`, next to",
	"your coordinator's mail.",
	"",
	"```sh",
	`  orca orchestration worker-start --from ${SESSION} --spec "<sub-task>" --worktree current --agent <agent> --json`,
	"  # Answer a helper's question by its message ID:",
	`  orca orchestration reply --from ${SESSION} --id <message_id> --body "<answer>"`,
	"```",
	"",
	"Wait until every helper has settled (worker_done, a failed start, stop, or",
	"abandon) before reporting your own, and name any that failed. Nesting is",
	"capped; your helpers may not be able to start helpers of their own.",
	"",
	"---",
];

const preamble = (spec = "# 지시서: 일곱 파일을 고친다\n하위 에이전트 없이 직접 한다.") =>
	[
		HEADER,
		"Your coordinator's Orca session ID is: orca_session_id:bot-group-member-11111111-2222-3333-4444-555555555555",
		`Your task ID is: ${TASK}`,
		`Your Orca session ID is: ${SESSION}`,
		"",
		"The coordinator cannot see this chat. Reach it with the `orca orchestration` commands",
		"below, and message it only to ask, report a blocker, or finish; it needs no progress updates",
		"unless the task asks.",
		"Do only this task, yourself: no subagents or helper workers unless the task asks.",
		"Terminals you open with `orca terminal create` or `split` close with this worker; add --keep-open to one the user keeps.",
		"",
		"=== CLI COMMANDS ===",
		"",
		"```sh",
		"  # Ask the coordinator, then end your turn; Orca wakes you with the answer.",
		`  orca orchestration ask --from ${SESSION} --question "<your question>"`,
		"",
		"  # Finish: send exactly once.",
		`  orca orchestration send --from ${SESSION} --type worker_done --subject "<short status>" --body "<summary>" --task-id ${TASK} --dispatch-id ${DISPATCH} --outcome succeeded`,
		"```",
		"",
		"=== AFTER YOU SEND worker_done ===",
		"",
		"worker_done ends your turn for this task: return to an idle prompt. Do NOT",
		"start other work, do NOT run a sleep/poll loop, and do NOT keep calling",
		"`orca orchestration check`.",
		"",
		...SUB_DISPATCH,
		"",
		"=== TASK ===",
		spec,
	].join("\n");

const NOTE = "[Orca: Item 102 is In progress but nothing is running for it: start the work, set Waiting with what wakes you, or set Needs you.]";
const NOTE_MANY = "[Orca: Items 102, 103 are In progress but nothing is running for them: start the work, set Waiting with what wakes you, or set Needs you.]";

const WORKER_FIRST = {
	"note on the header's line (measured)": `${NOTE}${preamble()}`,
	"note on its own line": `${NOTE}\n${preamble()}`,
	"note and a space": `${NOTE} ${preamble()}`,
	"two items' note on the header's line": `${NOTE_MANY}${preamble()}`,
	"no note (control)": preamble(),
};

const MAIL_FROM = "orca_session_id:77777777-8888-9999-aaaa-bbbbbbbbbbbb";
const LEAD_FIRST = {
	"note + quoted brief on the same line": `${NOTE}${preamble()}`,
	"note + quoted brief on the next line": `${NOTE}\n${preamble()}`,
	"note + the lead's words + quoted brief": `${NOTE}\n아래 워커 지시서를 검토해줘:\n${preamble()}`,
	"note + a worker's report pasted": `${NOTE}\n워커가 이렇게 보고했다:\nOpus 5.5 high\n일곱 파일을 고쳤고 시험을 더했다. 남은 일은 없다.\nworker_done --task-id ${TASK} --dispatch-id ${DISPATCH}`,
	"mail envelope holding a brief": [`──── From: WORKER (${MAIL_FROM}) (worker_done) ────`, "Subject: done", preamble(), "─".repeat(60)].join("\n"),
	"note + mail envelope": [`${NOTE}──── From: WORKER (${MAIL_FROM}) (worker_done) ────`, "Subject: done", preamble(), "─".repeat(60)].join("\n"),
	"a plain question": "이 저장소의 빌드를 왜 실패하는지 알려줘",
	"note + a plain request": `${NOTE} 이 저장소의 빌드를 고쳐줘`,
};

const WORKER_HANDLE = "structworker_0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
const STRUCT_WORKER_ENV = { ORCA_TERMINAL_HANDLE: WORKER_HANDLE, ORCA_STRUCTURED_SESSION: "1", ORCA_AGENT_SESSION_ID: "sess_w", ORCA_AGENT_SESSION_SPAWN_TOKEN: "not-a-token" };
const STRUCT_WORKER_ENVS = {
	"structured worker": STRUCT_WORKER_ENV,
	"structured worker with the bot tools token": { ...STRUCT_WORKER_ENV, ORCA_BOT_TOOLS_TOKEN: "not-a-token" },
	"structured worker handle + XIEGENT_ORCA_WORKER=off": { ...STRUCT_WORKER_ENV, XIEGENT_ORCA_WORKER: "off" },
	// #136: with a pane variable the env is not mode A by default, so the handle signal itself is judged.
	"pane + structured worker handle + XIEGENT_ORCA_WORKER=off": { ...STRUCT_WORKER_ENV, ORCA_PANE_KEY: "pane_1", XIEGENT_ORCA_WORKER: "off" },
};
const BOT_ENV = { ORCA_STRUCTURED_SESSION: "1", ORCA_BOT_TOOLS_TOKEN: "not-a-token", ORCA_AGENT_SESSION_ID: "sess_bot" };
const TERMINAL_ENV = { ORCA_TERMINAL_HANDLE: "term_1", ORCA_PANE_KEY: "pane_1", ORCA_TAB_ID: "tab_1", ORCA_WORKTREE_ID: "wt_1", ORCA_AGENT_SESSION_ID: "sess_1", ORCA_STRUCTURED_SESSION: "1" };
const LEAD_ENVS = {
	"bot session": BOT_ENV,
	"Orca terminal CLI": TERMINAL_ENV,
	"CLI outside Orca": {},
};

const NOT_WORKER_HANDLES = [
	"",
	"structworker",
	"structworker_",
	"xstructworker_abc",
	"structworkers_abc",
	"structworker-abc",
	"STRUCTWORKER_abc",
	"Structworker_abc",
	"structWorker_abc",
	"term_1",
	"term_structworker_1",
	" structworker_abc",
	"structworker_abc ",
	"\tstructworker_abc",
	"structworker_abc\n",
	"structworker_\nabc",
	"structworker_abc\nterm_1",
	"structworker_abc\r\n",
	"structworker_a b",
	"structworker_abc\u0000",
	"structworker_-abc",
	"structworker__abc",
	`structworker_${"a".repeat(129)}`,
	`structworker_${"a".repeat(100_000)}`,
];

const WORKER_START = `orca orchestration worker-start --from ${SESSION} --spec "<sub-task>" --worktree current --agent claude --json`;
const shutdownHandlers = [];

afterEach(async () => {
	for (const fn of shutdownHandlers.splice(0)) {
		try {
			await fn({ reason: "exit" });
		} catch {
			// Best-effort cleanup.
		}
	}
	resetOrcaWorker({});
	delete globalThis[ORCA_WORKER_KEY];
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

describe("core: the structured worker handle is the env signal; the text reading stays strict", () => {
	test("(worker) ORCA_TERMINAL_HANDLE=structworker_<id> marks the process an Orca worker", () => {
		for (const [name, env] of Object.entries(STRUCT_WORKER_ENVS)) {
			assert.equal(isOrcaWorkerEnvOn(env), true, name);
			assert.equal(isOrcaWorkerEnvOff(env), false, name);
			assert.equal(isOrcaWorker(env), true, name);
			for (const tool of ["Agent", "task", "subagent", "SubagentWorkflow"]) {
				assert.equal(isOrcaWorkerDelegationBlocked(tool, env), true, `${name}: ${tool}`);
			}
			assert.equal(isOrcaWorkerDelegationBlocked("Agent", { ...env, XIEGENT_ORCA_WORKER_ALLOW_DELEGATION: "on" }), false, `${name}: allow switch`);
		}
		for (const ok of [WORKER_HANDLE, "structworker_abc123", "structworker_A-b_c", `structworker_${"a".repeat(128)}`]) {
			assert.equal(isOrcaWorkerEnvOn({ ORCA_TERMINAL_HANDLE: ok }), true, JSON.stringify(ok.slice(0, 40)));
		}
	});

	test("(worker) a first message with Orca's note in front, in a structured worker, switches worker mode on and keeps it", () => {
		for (const [name, text] of Object.entries(WORKER_FIRST)) {
			resetOrcaWorker({});
			assert.equal(syncOrcaWorkerFromPrompt(text, STRUCT_WORKER_ENV), true, name);
			assert.equal(syncOrcaWorkerFromPrompt("Follow-up: also check the tests.", STRUCT_WORKER_ENV), true, `${name}: follow-up`);
			assert.equal(isOrcaWorker(STRUCT_WORKER_ENV), true, name);
		}
	});

	test("(lead, text) the note in front of a brief is no worker preamble: a lead's or bot's first message never switches worker mode on by text", () => {
		for (const [name, text] of Object.entries(LEAD_FIRST)) {
			assert.equal(detectOrcaWorkerPreamble(text).matched, false, name);
			for (const [envName, env] of Object.entries(LEAD_ENVS)) {
				resetOrcaWorker({});
				assert.equal(syncOrcaWorkerFromPrompt(text, env), false, `${name} / ${envName}`);
				assert.equal(isOrcaWorker(env), false, `${name} / ${envName}`);
				assert.equal(isOrcaWorkerDelegationBlocked("Agent", env), false, `${name} / ${envName}`);
			}
		}
	});

	test("(bot, CLI) a bot session, an Orca terminal pane, a CLI outside Orca and an empty env are not workers", () => {
		for (const [name, env] of Object.entries({ ...LEAD_ENVS, empty: {} })) {
			assert.equal(isOrcaWorkerEnvOn(env), false, name);
			assert.equal(isOrcaWorker(env), false, name);
		}
		assert.equal(isOrcaWorkerEnvOn({ ORCA_STRUCTURED_SESSION: "1" }), false, "ORCA_STRUCTURED_SESSION alone");
		assert.equal(isOrcaWorkerEnvOn({ ORCA_BOT_TOOLS_TOKEN: "x" }), false, "ORCA_BOT_TOOLS_TOKEN alone");
		assert.equal(
			isOrcaWorkerEnvOn({
				ORCA_PANE_KEY: "structworker_abc",
				ORCA_TAB_ID: "structworker_abc",
				ORCA_WORKTREE_ID: "structworker_abc",
				ORCA_AGENT_SESSION_ID: "structworker_abc",
			}),
			false,
			"the prefix in another variable",
		);
	});

	test("(boundary) near-miss handles, case, blanks, line breaks, NUL and very long values are not a structured worker's handle", () => {
		for (const handle of NOT_WORKER_HANDLES) {
			const label = JSON.stringify(handle.slice(0, 40));
			assert.equal(isOrcaWorkerEnvOn({ ORCA_TERMINAL_HANDLE: handle }), false, label);
			assert.equal(isOrcaWorkerEnvOn({ ...BOT_ENV, ORCA_TERMINAL_HANDLE: handle }), false, `bot env: ${label}`);
		}
		const t0 = performance.now();
		for (let i = 0; i < 20; i++) isOrcaWorkerEnvOn({ ORCA_TERMINAL_HANDLE: `structworker_${"a".repeat(1_000_000)}!` });
		assert.ok(performance.now() - t0 < 2000, `a 1 MB handle is judged in linear time (${Math.round(performance.now() - t0)} ms for 20)`);
	});

	test("(switches) XIEGENT_ORCA_WORKER=off does not make a structured worker a lead (#328); a dispatch id still cannot be turned off", () => {
		for (const off of ["off", "OFF", "0", "false", " off "]) {
			const env = { ...STRUCT_WORKER_ENV, XIEGENT_ORCA_WORKER: off };
			assert.equal(isOrcaWorkerEnvOn(env), true, off);
			assert.equal(isOrcaWorkerEnvOff(env), false, off);
			assert.equal(isOrcaWorker(env), true, off);
		}
		for (const on of ["on", "1", "true"]) assert.equal(isOrcaWorkerEnvOn({ ...STRUCT_WORKER_ENV, XIEGENT_ORCA_WORKER: on }), true, on);
		for (const other of ["", "maybe", "auto"]) assert.equal(isOrcaWorkerEnvOn({ ...STRUCT_WORKER_ENV, XIEGENT_ORCA_WORKER: other }), true, other);
		assert.equal(isOrcaWorkerEnvOn({ ORCA_DISPATCH_ID: DISPATCH, XIEGENT_ORCA_WORKER: "off" }), true);
		assert.equal(isOrcaWorkerEnvOn({ ...BOT_ENV, XIEGENT_ORCA_WORKER: "on" }), true);
		assert.equal(isOrcaWorkerEnvOn({ ...TERMINAL_ENV, XIEGENT_ORCA_WORKER: "on" }), true);
	});

	test("(tests) the hermetic test env drops an inherited worker handle, so a test run inside a structured worker judges leads as leads", () => {
		const hermetic = pathToFileURL(path.join(repo, "tests", "hermetic-env.mjs")).href;
		const res = spawnSync(process.execPath, ["--import", hermetic, "-p", "process.env.ORCA_TERMINAL_HANDLE ?? '<none>'"], {
			env: { ...process.env, ORCA_TERMINAL_HANDLE: WORKER_HANDLE },
			encoding: "utf8",
			cwd: repo,
		});
		assert.equal(res.status, 0, res.stderr);
		assert.equal(res.stdout.trim(), "<none>");
	});
});

describe("pi extensions: a structured worker with Orca's note in front", () => {
	// One test per env row (#147): a row that fails does not stop the rows after it, so a failure log names the rows that ran.
	for (const [envName, env] of Object.entries(STRUCT_WORKER_ENVS)) {
		test(`(worker: ${envName}) gate bypasses plan/3-file cap and blocks delegation; three-tier omits section`, async () => {
			for (const [textName, text] of Object.entries(WORKER_FIRST)) {
				resetOrcaWorker({});
				const gatePi = fakePi();
				xiegentGate(gatePi.pi, { env, assignment: true });
				const ctx = { cwd: process.cwd() };
				assert.equal(await gatePi.handlers.before_agent_start[0]({ prompt: text, systemPromptOptions: { promptGuidelines: [] } }, ctx), undefined, `${envName} / ${textName}`);
				for (const file of ["f1.ts", "f2.ts", "f3.ts", "f4.ts"]) {
					assert.equal(await gatePi.handlers.tool_call[0]({ toolName: "write", input: { path: file } }, ctx), undefined, `${envName} / ${textName} / ${file}`);
				}
				assert.equal((await gatePi.handlers.tool_call[0]({ toolName: "task", input: { prompt: "sub" } }, ctx))?.block, true, `${envName} / ${textName} / task`);
				assert.equal((await gatePi.handlers.tool_call[0]({ toolName: "bash", input: { command: WORKER_START } }, ctx))?.block, true, `${envName} / ${textName} / worker-start`);

				const ttPi = fakePi();
				registerThreeTier(ttPi.pi, { env, orcaInstalled: () => true });
				const sections = { [THREE_TIER_SECTION]: "stale" };
				ttPi.handlers.before_agent_start[0]({ prompt: text, systemPromptOptions: { sections } }, {});
				assert.equal(sections[THREE_TIER_SECTION], undefined, `${envName} / ${textName} / three-tier`);
			}
		});
	}

	test("(worker) task blocks direct execute in a structured worker", async () => {
		resetOrcaWorker({});
		const taskPi = fakePi();
		xiegentTask(taskPi.pi, { codegraphOpts: { baseEnv: STRUCT_WORKER_ENV } });
		const taskTool = taskPi.tools.get("task");
		assert.ok(taskTool);
		await assert.rejects(
			() => taskTool.execute("tc1", { description: "sub", prompt: "do", subagent_type: "backend" }, undefined, undefined, { cwd: process.cwd() }),
			/single Orca worker/i,
		);
	});

	test("(lead, bot, CLI) the same first messages without the worker handle keep lead plan gate; three-tier stays on in Orca terminal CLI only", async () => {
		for (const [envName, env] of Object.entries(LEAD_ENVS)) {
			for (const [textName, text] of Object.entries(LEAD_FIRST)) {
				resetOrcaWorker({});
				const gatePi = fakePi();
				xiegentGate(gatePi.pi, { env, assignment: false });
				const ctx = { cwd: process.cwd() };
				await gatePi.handlers.before_agent_start[0]({ prompt: text, systemPromptOptions: { promptGuidelines: [] } }, ctx);
				const blocked = await gatePi.handlers.tool_call[0]({ toolName: "write", input: { path: "f1.ts" } }, ctx);
				assert.equal(blocked?.block, true, `${envName} / ${textName}: plan gate must still block`);
				assert.match(blocked?.reason, /\[parallel-gate\]/);

				const ttPi = fakePi();
				registerThreeTier(ttPi.pi, { env, orcaInstalled: () => true });
				const sections = { [THREE_TIER_SECTION]: "stale" };
				ttPi.handlers.before_agent_start[0]({ prompt: text, systemPromptOptions: { sections } }, {});
				if (env === TERMINAL_ENV) {
					assert.ok(sections[THREE_TIER_SECTION] && sections[THREE_TIER_SECTION] !== "stale", `${envName} / ${textName}: three-tier stays on`);
				} else {
					assert.equal(sections[THREE_TIER_SECTION], undefined, `${envName} / ${textName}: three-tier is omitted outside Orca pane`);
				}
			}
		}
	});

	test("(boundary) a near-miss handle on a noted worker message stays a lead in gate", async () => {
		const text = WORKER_FIRST["note on the header's line (measured)"];
		for (const handle of ["structworker", "structworker_", "xstructworker_abc", "structworkers_abc", "STRUCTWORKER_abc", "structworker_abc\nterm_1", `structworker_${"a".repeat(30_000)}`]) {
			resetOrcaWorker({});
			const gatePi = fakePi();
			xiegentGate(gatePi.pi, { env: { ...BOT_ENV, ORCA_TERMINAL_HANDLE: handle }, assignment: false });
			const ctx = { cwd: process.cwd() };
			await gatePi.handlers.before_agent_start[0]({ prompt: text, systemPromptOptions: { promptGuidelines: [] } }, ctx);
			const blocked = await gatePi.handlers.tool_call[0]({ toolName: "write", input: { path: "f1.ts" } }, ctx);
			assert.equal(blocked?.block, true, JSON.stringify(handle.slice(0, 40)));
			assert.match(blocked?.reason, /\[parallel-gate\]/);
		}
	});
});
