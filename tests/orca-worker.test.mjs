import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	ORCA_WORKER_DELEGATION_BLOCK_REASON,
	ORCA_WORKER_KEY,
	ORCA_WORKER_MARKER,
	detectOrcaWorkerPreamble,
	isOrcaWorker,
	isOrcaWorkerDelegationBlocked,
	isOrcaWorkerEnvOff,
	isOrcaWorkerEnvOn,
	orcaWorkerState,
	resetOrcaWorker,
	syncOrcaWorkerFromPrompt,
} from "../extensions/shared/orca-worker.ts";
import xiegentGate from "../extensions/xiegent-guard/gate/index.ts";
import { FORCED_GIT_REASON } from "../extensions/xiegent-guard/gate/gate.ts";
import xiegentClarify from "../extensions/xiegent-ux/clarify/index.ts";
import xiegentRetro from "../extensions/xiegent-memory/retro/index.ts";
import xiegentReplycheck from "../extensions/xiegent-review/replycheck/index.ts";
import xiegentContinue from "../extensions/xiegent-review/continue/index.ts";
import xiegentMemory from "../extensions/xiegent-memory/index.ts";
import { ensureRepo } from "../extensions/xiegent-memory/store.ts";
import xiegentTask from "../extensions/xiegent-task/index.ts";
import { FOLLOWUP_CLAIM_KEY } from "../extensions/shared/followup-claim.ts";
import { WAKE_STATE_KEY } from "../extensions/shared/wake-state.ts";
import { CONSENT_STATE_KEY } from "../extensions/xiegent-memory/consent.ts";
import { createScenario } from "./helpers/scenario-session.mjs";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-orca-worker-home-");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOD_URL = pathToFileURL(path.join(HERE, "..", "extensions", "shared", "orca-worker.ts")).href;
const WORKLOG_LEDGER = Symbol.for("xiegent.worklog.v1");

const ENV_KEYS = [
	"PI_TASK_DEPTH",
	"ORCA_PANE_KEY",
	"ORCA_TAB_ID",
	"ORCA_WORKTREE_ID",
	"ORCA_DISPATCH_ID",
	"ORCA_WORKER_DISPATCH_ID",
	"ORCA_TERMINAL_HANDLE",
	"ORCA_BOT_TOOLS_TOKEN",
	"ORCA_STRUCTURED_SESSION",
	"XIEGENT_ORCA_WORKER",
	"XIEGENT_ORCA_WORKER_ALLOW_DELEGATION",
	"XIEGENT_RETRO",
	"XIEGENT_REPLYCHECK",
	"XIEGENT_CONTINUE",
	"XIEGENT_WORKLOG",
	"XIEGENT_MEMORY_CONSENT",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const shutdownHandlers = [];

afterEach(async () => {
	for (const fn of shutdownHandlers.splice(0)) {
		try {
			await fn({ reason: "exit" });
		} catch {
			// Best-effort test cleanup.
		}
	}
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	delete globalThis[ORCA_WORKER_KEY];
	delete globalThis[FOLLOWUP_CLAIM_KEY];
	delete globalThis[WAKE_STATE_KEY];
	delete globalThis[CONSENT_STATE_KEY];
	delete globalThis[WORKLOG_LEDGER];
	delete globalThis[Symbol.for("xiegent.memory")];
});

function fakePi() {
	const handlers = {};
	const tools = new Map();
	const sent = [];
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
		sendUserMessage(text) {
			sent.push(text);
		},
		appendEntry() {},
	};
	return { pi, handlers, tools, sent };
}

test("2-copy module test shares globalThis[ORCA_WORKER_KEY] state and repairs corrupt shape", async () => {
	const c1 = await import(`${MOD_URL}?copy=1`);
	const c2 = await import(`${MOD_URL}?copy=2`);

	assert.equal(c1.isOrcaWorker({}), false);
	assert.equal(c2.isOrcaWorker({}), false);

	assert.equal(
		c1.syncOrcaWorkerFromPrompt("Task ID: task_abc123\nDispatch ID: disp_xyz789\n\nImplement feature X.", {}),
		true,
	);
	assert.equal(c2.isOrcaWorker({}), true);
	assert.deepEqual(c2.orcaWorkerState(), {
		active: true,
		source: "preamble",
		taskId: "task_abc123",
		dispatchId: "disp_xyz789",
	});

	// Corrupt globalThis value is repaired rather than throwing or failing open into broken shape.
	globalThis[ORCA_WORKER_KEY] = "corrupt";
	assert.equal(c2.isOrcaWorker({}), false);
	c1.syncOrcaWorkerFromPrompt(`${ORCA_WORKER_MARKER}\n\nWork directly.`, {});
	assert.equal(c2.isOrcaWorker({}), true);

	c2.resetOrcaWorker({});
	assert.equal(c1.isOrcaWorker({}), false);
});

test("env & preamble detection: positive cases, non-triggering Orca pane vars, /lead-mode, and the position rule", () => {
	const paneOnlyEnv = {
		ORCA_PANE_KEY: "pane-1",
		ORCA_TAB_ID: "tab-1",
		ORCA_WORKTREE_ID: "wt-1",
	};
	assert.equal(isOrcaWorkerEnvOn(paneOnlyEnv), false);
	assert.equal(isOrcaWorker(paneOnlyEnv), false);
	assert.equal(syncOrcaWorkerFromPrompt("일반 리드 질문입니다.", paneOnlyEnv), false);

	// Explicit env vars activate immediately.
	assert.equal(isOrcaWorker({ XIEGENT_ORCA_WORKER: "on" }), true);
	assert.equal(isOrcaWorker({ ORCA_DISPATCH_ID: "disp_1" }), true);
	assert.equal(isOrcaWorker({ ORCA_WORKER_DISPATCH_ID: "disp_2" }), true);
	assert.equal(isOrcaWorkerEnvOff({ XIEGENT_ORCA_WORKER: "off" }), true);

	// Task ID alone without Dispatch ID does NOT trigger.
	assert.deepEqual(detectOrcaWorkerPreamble("Task ID: task_only\nPlease fix this."), { matched: false });

	// ID lines below the prompt's head do NOT trigger, however short or long the text before them
	// (2026-11-29: a position rule replaced the 4,000-character window).
	assert.deepEqual(detectOrcaWorkerPreamble("Please look at this.\n\nTask ID: task_late\nDispatch ID: disp_late"), { matched: false });
	assert.deepEqual(detectOrcaWorkerPreamble(`${"x".repeat(9000)}\n\nTask ID: task_late\nDispatch ID: disp_late`), { matched: false });
	// The head is the first 3 lines: an ID line on line 4 is out. Lines 2-3 count only when line 1 opens
	// detection itself (an ID line here), never after a line of other text.
	assert.deepEqual(detectOrcaWorkerPreamble("a\nb\nTask ID: task_late\nDispatch ID: disp_late"), { matched: false }, "line 4 is below the head");
	assert.deepEqual(detectOrcaWorkerPreamble("Task ID: t_1\nDispatch ID: d_1"), { matched: true, source: "preamble", taskId: "t_1", dispatchId: "d_1" });
	assert.deepEqual(detectOrcaWorkerPreamble("Dispatch ID: d_1\nTask ID: t_1"), { matched: true, source: "preamble", taskId: "t_1", dispatchId: "d_1" });
	assert.deepEqual(detectOrcaWorkerPreamble("Task ID: t_1\nnotes\nDispatch ID: d_1"), { matched: true, source: "preamble", taskId: "t_1", dispatchId: "d_1" }, "line 3 is in the head");
	assert.deepEqual(detectOrcaWorkerPreamble("You are a dispatched worker.\nTask ID: t_1\nDispatch ID: d_1"), { matched: false }, "line 1 is no opener");

	// Warm follow-up preserves active state until /lead-mode or reset. (Only a session's first prompt can switch worker mode
	// on from text, so each phase below starts a new session.)
	resetOrcaWorker();
	assert.equal(
		syncOrcaWorkerFromPrompt("**Task ID**: `tsk-99`\n**Dispatch ID**: `dsp-42`\nDo work", paneOnlyEnv),
		true,
	);
	assert.equal(syncOrcaWorkerFromPrompt("Follow-up: also update test assertions.", paneOnlyEnv), true);

	// XIEGENT_ORCA_WORKER=off overrides active state, and /lead-mode resets it.
	assert.equal(isOrcaWorker({ ...paneOnlyEnv, XIEGENT_ORCA_WORKER: "off" }), false);
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt(`${ORCA_WORKER_MARKER}\nStart`, {}), true);
	assert.equal(syncOrcaWorkerFromPrompt("/lead-mode switch back", {}), false);
	assert.equal(isOrcaWorker({}), false);
});

test("an Orca dispatch id in env is always a worker: XIEGENT_ORCA_WORKER=off and /lead-mode cannot turn it off (fail-safe)", () => {
	for (const key of ["ORCA_DISPATCH_ID", "ORCA_WORKER_DISPATCH_ID"]) {
		for (const off of ["off", "OFF", "0", "false", " off "]) {
			resetOrcaWorker();
			const env = { [key]: "ctx_123", XIEGENT_ORCA_WORKER: off };
			assert.equal(isOrcaWorkerEnvOff(env), false, `${key} + ${JSON.stringify(off)}: off does not apply`);
			assert.equal(isOrcaWorkerEnvOn(env), true, `${key} + ${JSON.stringify(off)}: worker by env`);
			assert.equal(isOrcaWorker(env), true);
			assert.equal(syncOrcaWorkerFromPrompt("plain lead question", env), true);
			assert.equal(syncOrcaWorkerFromPrompt("/lead-mode", env), true, "/lead-mode cannot leave an env worker");
			assert.equal(isOrcaWorkerDelegationBlocked("task", env), true);
			assert.deepEqual(orcaWorkerState(), { active: true, source: "env", dispatchId: "ctx_123" });
		}
	}
	// ORCA_DISPATCH_ID wins over ORCA_WORKER_DISPATCH_ID for the recorded id; blank ids are no id.
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt("x", { ORCA_DISPATCH_ID: "ctx_a", ORCA_WORKER_DISPATCH_ID: "ctx_b" }), true);
	assert.equal(orcaWorkerState().dispatchId, "ctx_a");
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt("x", { ORCA_DISPATCH_ID: "  ", ORCA_WORKER_DISPATCH_ID: "ctx_b" }), true);
	assert.equal(orcaWorkerState().dispatchId, "ctx_b");
	// Without a dispatch id, off still means lead: it clears a captured worker and beats a worker prompt.
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt(`${ORCA_WORKER_MARKER}\nStart`, {}), true);
	assert.equal(syncOrcaWorkerFromPrompt(`${ORCA_WORKER_MARKER}\nStart`, { XIEGENT_ORCA_WORKER: "off" }), false);
	assert.equal(isOrcaWorker({ XIEGENT_ORCA_WORKER: "off" }), false);
	assert.equal(isOrcaWorker({ ORCA_DISPATCH_ID: " ", XIEGENT_ORCA_WORKER: "off" }), false, "a blank dispatch id is no dispatch id");
	assert.equal(isOrcaWorkerDelegationBlocked("task", { XIEGENT_ORCA_WORKER: "off" }), false);
});

// Orca's real worker preamble (2026-11-29 shape): header, ID lines, a blank line, help sections with
// the dispatch id only inside CLI flags, then the TASK block. Padded past 8,000 characters.
const orcaPreamble = ({ header = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.", spec = "# Fix the bug\nDo it." } = {}) => {
	const out = [
		header,
		"Your coordinator's Orca session ID is: orca_session_id:00000000-0000-0000-0000-000000000001",
		"Your task ID is: task_550b2e241cf2",
		"Your Orca session ID is: orca_session_id:00000000-0000-0000-0000-000000000002",
		"",
		"The coordinator cannot see this chat. Reach it with the `orca orchestration` commands below.",
		"",
		"=== CLI COMMANDS ===",
		"",
		"```sh",
		'  orca orchestration send --from orca_session_id:x --type worker_done --subject "<s>" --body "<b>" --task-id task_550b2e241cf2 --dispatch-id ctx_3cfef3616ebf --outcome succeeded',
		"```",
		"",
	];
	for (let i = 0; out.join("\n").length < 8200; i++) out.push(`  # help line ${i}: Orca's help text before the task block keeps growing across releases.`);
	out.push("", "---", "", "=== TASK ===", spec);
	return out.join("\n");
};

test("Orca's real preamble is detected at any length, and its header line alone opens detection", () => {
	const plain = orcaPreamble({ spec: `${ORCA_WORKER_MARKER} [P1] review the change` });
	assert.ok(plain.indexOf("=== TASK ===") > 8000, "the fixture is a long (8,000+ character) preamble");
	const expected = { matched: true, source: "preamble", taskId: "task_550b2e241cf2", dispatchId: "ctx_3cfef3616ebf" };
	assert.deepEqual(detectOrcaWorkerPreamble(plain), expected);
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt(plain, {}), true);
	assert.equal(isOrcaWorkerDelegationBlocked("task", {}), true);
	// Without a marker in the spec, and with the help text's dispatch flag gone (no dispatch id), still a worker.
	assert.deepEqual(detectOrcaWorkerPreamble(orcaPreamble().replace(/ --dispatch-id ctx_3cfef3616ebf/, "")), {
		matched: true,
		source: "preamble",
		taskId: "task_550b2e241cf2",
	});
	// CRLF and CR-only line endings, a leading BOM and leading blank lines change nothing.
	assert.deepEqual(detectOrcaWorkerPreamble(`\r\n\r\n${plain.replace(/\n/g, "\r\n")}`), expected);
	assert.deepEqual(detectOrcaWorkerPreamble(plain.replace(/\n/g, "\r")), expected);
	assert.deepEqual(detectOrcaWorkerPreamble(`﻿${plain}`), expected);
});

test("known limit (F3): a preamble whose header Orca reworded is read as a lead, even with the marker as the TASK block's first line", () => {
	// Line 1 is the only opener, and a reworded header cannot be told apart from a user's own first line
	// (`봐 줘:` then a pasted worker prompt). The intended signal for such a worker is an Orca dispatch id
	// in env, which Orca 1.4.277 does not set yet (no ORCA_DISPATCH_ID in its bundle); until then the
	// spec's marker on the prompt's first line, or XIEGENT_ORCA_WORKER=on, is what makes it a worker.
	const reworded = orcaPreamble({ header: "Orca worker session.", spec: `\n${ORCA_WORKER_MARKER} [P1] review the change` });
	assert.deepEqual(detectOrcaWorkerPreamble(reworded), { matched: false });
	assert.deepEqual(detectOrcaWorkerPreamble(orcaPreamble({ header: "Orca worker session." })), { matched: false });
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt(reworded, { XIEGENT_ORCA_WORKER: "on" }), true, "the env switch still makes it a worker");
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt(reworded, { ORCA_DISPATCH_ID: "ctx_1" }), true, "so does a dispatch id in env");
});

// Orca 1.4.277's mail envelope, as a coordinator receives a worker's report: Orca writes line 1 and the
// "Subject: " prefix of line 2; the sender writes the subject and the body, which starts on line 3 with
// no blank line in between.
const orcaMail = ({ subject = "review done", body }) => {
	const from = "orca_session_id:277456e4-7146-4e25-a759-6ea90afb4504";
	return [
		`──── From: ${from.toUpperCase()} (${from}) (worker_done) ────`,
		`Subject: ${subject}`,
		body,
		'[Reply: orca orchestration reply --id msg_1 --from orca_session_id:66254159 --body "..."]',
		"─".repeat(60),
	].join("\n");
};

test("a worker prompt or report pasted into a lead's message does not flip the lead", () => {
	const real = orcaPreamble({ spec: `${ORCA_WORKER_MARKER} review` });
	const reworded = orcaPreamble({ header: "Orca worker session.", spec: `${ORCA_WORKER_MARKER} review` });
	const leads = [
		`Can you check this worker prompt?\n\n${real}`,
		`봐 줘:\n${real}`, // one line of the user's own text, then the paste, no blank line
		`봐 줘:\n${reworded}`,
		// A worker's report in Orca's real mail envelope (F1): the body starts on line 3.
		orcaMail({ body: `${"body line\n".repeat(5)}Task ID: t1x\nDispatch ID: d1x\n=== TASK ===\n${ORCA_WORKER_MARKER}` }),
		orcaMail({ body: `Task ID: task_9ef533e14df7\n리뷰를 마쳤다. 발견 1건.\n받은 지시는 아래와 같다.\n=== TASK ===\n${ORCA_WORKER_MARKER} review PR #9` }),
		orcaMail({ body: `Your task ID is: task_9ef533e14df7\n=== TASK ===\n\n${ORCA_WORKER_MARKER}` }),
		orcaMail({ body: "- task_id = abc\nDispatch ID: ctx_1" }),
		orcaMail({ subject: "done\nTask ID: task_abc", body: `Dispatch ID: ctx_1\nok\n=== TASK ===\n${ORCA_WORKER_MARKER}` }),
		orcaMail({ body: `${ORCA_WORKER_MARKER} review\nTask ID: t1\nDispatch ID: d1` }),
		orcaMail({ body: real }),
		// One line of the user's own text, then pasted ID lines with no blank line (F2).
		"이 워커 에러 로그 좀 봐줘:\nTask ID: task_abc123\nDispatch ID: ctx_def456\n\n본문",
		"이 워커 결과 확인해줘\nTask ID: task_abc\nDispatch ID: ctx_abc\n본문...",
		`아래 작업 다시 봐줘\nYour task ID is: task_abc\n...\n=== TASK ===\n${ORCA_WORKER_MARKER} do it`,
		`Task ID: task_9ef 워커가 실패했어. 받은 프롬프트는 아래:\n\nOrca worker session.\nYour task ID is: task_9ef533e14df7\n\n=== TASK ===\n${ORCA_WORKER_MARKER} review PR #9`,
		"Task ID: task_abc 이거 왜 실패했어?\nDispatch ID: ctx_abc", // an ID line must hold only the id
		"​\nTask ID: t1x\nDispatch ID: d1x", // an invisible first line is still a first line
		`​${ORCA_WORKER_MARKER} go`,
		`Here is the log:\n\n${"x\n".repeat(50)}${ORCA_WORKER_MARKER}\nTask ID: t1\nDispatch ID: d1`,
		`Notes\n${ORCA_WORKER_MARKER} appears mid-paragraph here`,
		`Quote: ${ORCA_WORKER_MARKER} not at line start`,
		`리드 질문\r${ORCA_WORKER_MARKER} after a CR`,
		"Task ID: task_only\nPlease fix this.",
		"Dispatch ID: ctx_only\nPlease fix this.",
		`Your task ID is: task_1\n\n=== TASK ===\nplain spec, no marker`,
		`Your task ID is: task_1\n\n=== TASK ===\n${ORCA_WORKER_MARKER}`, // a TASK block marker never opens detection
		`intro\n\n=== TASK ===\n${ORCA_WORKER_MARKER}`,
		// Questions that name the header's phrases are not Orca's header sentence.
		"You are working inside Orca, right? Why is a dispatched worker failing?",
		"You are working inside Orca? No, I am NOT a dispatched worker; plan this refactor.",
		"You are working inside Orca. You are a dispatched worker, right? Explain the flow.",
		"you are working inside orca, a multi-agent IDE. you are a dispatched worker.",
		"Are you working inside Orca, a multi-agent IDE? You are a dispatched worker.",
	];
	for (const prompt of leads) {
		resetOrcaWorker();
		assert.deepEqual(detectOrcaWorkerPreamble(prompt), { matched: false }, JSON.stringify(prompt.slice(0, 80)));
		assert.equal(syncOrcaWorkerFromPrompt(prompt, {}), false);
		// A flip would last for the session: the next plain request must still be a lead's.
		assert.equal(syncOrcaWorkerFromPrompt("이제 리팩터링 계획을 세우고 구현을 맡겨줘", {}), false);
		assert.equal(isOrcaWorkerDelegationBlocked("task", {}), false);
	}
	// Marker look-alikes are not the marker, and the marker needs a space, a tab or the line end after it.
	for (const first of [
		"[xiegent-orca-worker",
		"xiegent-orca-worker]",
		"[xiegent-orca-workers]",
		"[[xiegent-orca-worker]]",
		"`[xiegent-orca-worker]`",
		"[xiegent-orca-worker]가 무슨 역할인지 설명해줘",
		"[xiegent-orca-worker]: what does it do?",
		"[xiegent-orca-worker].",
		"[xiegent-orca-worker:review]는 뭐야",
	]) {
		assert.deepEqual(detectOrcaWorkerPreamble(`${first}\nwork`), { matched: false }, first);
	}
	// The marker alone, followed by a space or a tab, and the tagged form still count.
	for (const first of [ORCA_WORKER_MARKER, `${ORCA_WORKER_MARKER} review PR 1`, `${ORCA_WORKER_MARKER}\tgo`, "[xiegent-orca-worker:review] go", "[xiegent-orca-worker:review]"]) {
		assert.deepEqual(detectOrcaWorkerPreamble(`${first}\nwork`), { matched: true, source: "marker" }, first);
	}
	// Orca's header sentence counts only in its own shape, on line 1, with its "Your task ID is: task_..." line (WP #134: the
	// sentence alone, or a reworded one, is no preamble).
	assert.deepEqual(detectOrcaWorkerPreamble("You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nhelp"), { matched: false });
	assert.deepEqual(detectOrcaWorkerPreamble("You are working inside Orca, a multi-agent IDE (v1.4). You are a dispatched worker\nYour task ID is: task_abc123"), { matched: false });
	assert.deepEqual(
		detectOrcaWorkerPreamble("You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour task ID is: task_abc123\nhelp"),
		{ matched: true, source: "preamble", taskId: "task_abc123" },
	);
});

test("the delegation block reason does not promise that /lead-mode leaves an env worker", () => {
	assert.match(ORCA_WORKER_DELEGATION_BLOCK_REASON, /`\/lead-mode`/);
	assert.match(ORCA_WORKER_DELEGATION_BLOCK_REASON, /no Orca dispatch id/);
	assert.match(ORCA_WORKER_DELEGATION_BLOCK_REASON, /prompt-only/i);
	assert.match(ORCA_WORKER_DELEGATION_BLOCK_REASON, /ORCA_TERMINAL_HANDLE=structworker_<id>/);
	assert.match(ORCA_WORKER_DELEGATION_BLOCK_REASON, /neither .*lead-mode.* nor .*XIEGENT_ORCA_WORKER=off/i);
	assert.match(ORCA_WORKER_DELEGATION_BLOCK_REASON, /human.*new lead session.*without .*ORCA_TERMINAL_HANDLE/i);
	assert.doesNotMatch(ORCA_WORKER_DELEGATION_BLOCK_REASON, /Humans can run `\/lead-mode` to exit worker mode/);
	assert.match(ORCA_WORKER_DELEGATION_BLOCK_REASON, /XIEGENT_ORCA_WORKER_ALLOW_DELEGATION=on/);
});

test("prompt detection stays linear on hostile input (no scan with \\s* across lines)", () => {
	const hostile = [
		"\n".repeat(400_000),
		" ".repeat(400_000),
		`${"Task ID".padEnd(20, " ")}${" \t".repeat(200_000)}`,
		`You are working inside Orca${" x".repeat(200_000)}`,
		`You are working inside Orca${". x".repeat(150_000)}`,
		`You are working inside Orca${". You are a dispatched worker x".repeat(15_000)}`,
		`Task ID: ${"a".repeat(400_000)}!`,
		`Dispatch ID: \`${"a".repeat(400_000)}\` x`,
		`[xiegent-orca-worker]${"]".repeat(400_000)}`,
		`[xiegent-orca-worker:${"a".repeat(400_000)}`,
		`Your task ID is: t_1\n${"=== TASK\n".repeat(50_000)}`,
		`Your task ID is: t_1\n\n${"--dispatch-id ".repeat(30_000)}`,
	];
	const t0 = performance.now();
	for (const prompt of hostile) {
		resetOrcaWorker();
		assert.equal(detectOrcaWorkerPreamble(prompt).matched, false);
		syncOrcaWorkerFromPrompt(prompt, {});
	}
	const ms = performance.now() - t0;
	assert.ok(ms < 2000, `hostile prompts took ${Math.round(ms)} ms`);
});

test("integration: xiegentGate allows writes in worker mode, keeps FORCED_GIT_REASON, and blocks delegation tools", async () => {
	const { pi, handlers } = fakePi();
	xiegentGate(pi);

	const ctx = { cwd: process.cwd() };
	// The Orca preamble skips lead guidelines.
	const options = { promptGuidelines: [] };
	const beforeRes = await handlers.before_agent_start[0](
		{ prompt: `${ORCA_WORKER_MARKER}\nTask ID: t1\nDispatch ID: d1\nImplement everything.`, systemPromptOptions: options },
		ctx,
	);
	assert.equal(beforeRes, undefined);
	assert.equal(options.promptGuidelines.length, 0);

	for (const file of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
		assert.equal(await handlers.tool_call[0]({ toolName: "write", input: { path: file } }, ctx), undefined);
	}
	assert.equal(await handlers.tool_call[0]({ toolName: "bash", input: { command: "npm run typecheck" } }, ctx), undefined);

	// Delegation tools (xiegent `task` and opensec-pi-subagents `Agent` / `SubagentWorkflow`) are blocked.
	for (const toolName of ["task", "subagent", "Agent", "SubagentWorkflow"]) {
		const blocked = await handlers.tool_call[0]({ toolName, input: { prompt: "sub" } }, ctx);
		assert.equal(blocked?.block, true, `${toolName} must be blocked`);
		assert.equal(blocked?.reason, ORCA_WORKER_DELEGATION_BLOCK_REASON);
	}

	// Explicit delegation opt-in unblocks them.
	process.env.XIEGENT_ORCA_WORKER_ALLOW_DELEGATION = "on";
	assert.equal(isOrcaWorkerDelegationBlocked("task", process.env), false);
	delete process.env.XIEGENT_ORCA_WORKER_ALLOW_DELEGATION;

	// Forced push / amend remains strictly blocked in worker mode.
	const forced = await handlers.tool_call[0]({ toolName: "bash", input: { command: "git push --force origin main" } }, ctx);
	assert.equal(forced?.block, true);
	assert.match(forced?.reason, new RegExp(FORCED_GIT_REASON.slice(0, 20)));
});

test("integration: xiegentTask blocks direct execute in Orca worker mode and skips status injection", async () => {
	const { pi, handlers, tools } = fakePi();
	xiegentTask(pi);

	const before = await handlers.before_agent_start[0]({ prompt: `${ORCA_WORKER_MARKER}\nDo slice directly` });
	assert.equal(before, undefined);
	const taskTool = tools.get("task");
	assert.ok(taskTool);
	await assert.rejects(
		() => taskTool.execute("tc1", { description: "sub", prompt: "do", subagent_type: "backend" }, undefined, undefined, { cwd: process.cwd() }),
		/single Orca worker/i,
	);
});

test("integration: clarify syncs and resets Orca state, and retro, replycheck, and continue bypass workers", async () => {
	const clarifyPi = fakePi();
	xiegentClarify(clarifyPi.pi);
	process.env.XIEGENT_RETRO = "on"; // the gate is opt-in
	const retroPi = fakePi();
	xiegentRetro(retroPi.pi);
	const replyPi = fakePi();
	xiegentReplycheck(replyPi.pi);
	const contPi = fakePi();
	xiegentContinue(contPi.pi);

	// 1. Activate Orca worker via preamble on before_agent_start.
	for (const h of clarifyPi.handlers.before_agent_start) {
		assert.equal(await h({ prompt: "Task ID: task_2\nDispatch ID: disp_2\nAction 거의다 실패했는데?", messageType: "user" }), undefined);
	}
	assert.equal(isOrcaWorker(), true, "clarify syncs Orca state before the other hooks");
	assert.equal(
		await retroPi.handlers.before_agent_start[0]({ prompt: "Task ID: task_2\nDispatch ID: disp_2\nAction 거의다 실패했는데?", messageType: "user" }, { cwd: process.cwd() }),
		undefined,
	);

	// The retro gate does not block edits in worker mode.
	assert.equal(await retroPi.handlers.tool_call[0]({ toolName: "edit", input: { path: "x.ts" } }, { cwd: process.cwd() }), undefined);

	// 2. Replycheck & Continue suppress notices and auto-followups at agent_settled.
	const branch = [
		{ role: "user", content: "Task ID: task_2\nDispatch ID: disp_2\nFix the bug." },
		{ role: "assistant", content: [{ type: "text", text: "Done. All tests pass and the patch has been applied." }] },
	];
	const ctx = {
		cwd: process.cwd(),
		sessionManager: { getBranch: () => branch, getSessionFile: () => "/tmp/s.jsonl" },
	};
	await replyPi.handlers.message_end[0]({ message: branch[1] }, ctx);
	const toolRes = await replyPi.handlers.tool_result[0]({ content: [{ type: "text", text: "plain english output ".repeat(20) }] }, ctx);
	assert.equal(toolRes, undefined);
	await replyPi.handlers.agent_settled[0]({ aborted: false }, ctx);
	assert.equal(replyPi.sent.length, 0);

	await contPi.handlers.agent_settled[0]({ aborted: false }, ctx);
	assert.equal(contPi.sent.length, 0);

	// 3. New session_start resets captured Orca worker state (whereas reload keeps it).
	await clarifyPi.handlers.session_start[0]({ reason: "reload" });
	assert.equal(isOrcaWorker(), true);
	await clarifyPi.handlers.session_start[0]({ reason: "new" });
	assert.equal(isOrcaWorker(), false);
});

const FIRST_BRIEF = "Task ID: task_2\nDispatch ID: disp_2\nFix the bug.";
const userEntry = (content) => ({ type: "message", message: { role: "user", content } });

/** The clarify extension as pi runs it: `start` a session with these entries, then `user` / `notice` runs. */
function clarifySession(entries = [], reason = "startup") {
	const { pi, handlers } = fakePi();
	xiegentClarify(pi);
	for (const h of handlers.session_start) h({ type: "session_start", reason }, { sessionManager: { getBranch: () => entries } });
	const before = (event) => {
		for (const h of handlers.before_agent_start) h({ type: "before_agent_start", ...event });
		return isOrcaWorker({});
	};
	return {
		user: (prompt, images) => before({ messageType: "user", prompt, images }),
		notice: (content) => before({ messageType: "custom", message: { role: "custom", customType: "x", content, display: true } }),
		steer: (text, source = "interactive") => {
			for (const h of handlers.input ?? []) h({ type: "input", text, source, streamingBehavior: "steer" });
			for (const h of handlers.message_start ?? []) h({ type: "message_start", message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } });
			return isOrcaWorker({});
		},
	};
}

test("#2: injected notices, with or without a leading '<', never use up the first prompt", () => {
	const s = clarifySession();
	assert.equal(s.notice("<task-notice>done</task-notice>"), false);
	assert.equal(s.notice("[xiegent-clarify] auto notice"), false);
	assert.equal(s.user(FIRST_BRIEF), true);
	assert.equal(s.notice("[xiegent] later notice"), true);
});

test("#2: a user's own first prompt is the first one whatever its shape: html, an image alone, 10 MiB", () => {
	for (const [name, prompt, images] of [
		["html", "<html>fix this</html>"],
		["image only", "", [{ type: "image", data: "", mimeType: "image/png" }]],
		["blank", "  \n"],
		["10 MiB", `<pre>${"x\n".repeat(5 * 1024 * 1024)}`],
	]) {
		const s = clarifySession();
		assert.equal(s.user(prompt, images), false, name);
		assert.equal(s.user(FIRST_BRIEF), false, `${name}: a later paste keeps the lead`);
	}
});

test("#2: a first prompt typed while a notice's run is going counts, and an extension's own steer does not", () => {
	const lead = clarifySession();
	lead.notice("[xiegent] task done");
	assert.equal(lead.steer("Plan this refactor."), false);
	assert.equal(lead.user(FIRST_BRIEF), false);

	const worker = clarifySession();
	worker.notice("[xiegent] task done");
	assert.equal(worker.steer("[xiegent] another notice", "extension"), false);
	assert.equal(worker.steer(FIRST_BRIEF), true);
});

/**
 * A real pi session whose first run is started by an injected notice; `during(session)` queues input while that run's
 * request is open, and `onInput` is another extension's `input` handler, after clarify's. `duringSecond` does the same
 * in a second notice's run. Returns the live answer, the session's branch, and the texts of its user messages.
 */
async function noticeRun(during, onInput = () => undefined, duringSecond = undefined) {
	const s = await createScenario({
		factories: [xiegentClarify, (pi) => pi.on("input", onInput)],
		responses: [
			async () => {
				await during(s.session);
				return fauxAssistantMessage("ok");
			},
			...(duringSecond ? [async () => (await duringSecond(s.session), fauxAssistantMessage("ok"))] : []),
			...Array.from({ length: 5 }, () => fauxAssistantMessage("ok")),
		],
	});
	try {
		const notice = () => s.session.sendCustomMessage({ customType: "x", content: "[xiegent] task done", display: true }, { triggerTurn: true });
		await notice();
		if (duringSecond) await notice();
		assert.deepEqual(s.errors, []);
		const branch = s.session.sessionManager.getBranch();
		const users = branch.filter((e) => e.type === "message" && e.message.role === "user").map((e) => e.message.content[0].text);
		return { worker: isOrcaWorker({}), branch, users };
	} finally {
		s.dispose();
	}
}
const typed = (session, text, streamingBehavior = "steer") => session.prompt(text, { streamingBehavior });
const byExtension = (session, text) => session.sendUserMessage(text, { deliverAs: "steer" });
/** The answer after the session with these entries is resumed. */
const resumed = (branch) => {
	clarifySession(branch, "resume");
	return isOrcaWorker({});
};

test("a first prompt typed during a notice's run that another input handler handles switches nothing on and uses up nothing", async () => {
	const handled = await noticeRun((session) => typed(session, FIRST_BRIEF), () => ({ action: "handled" }));
	assert.deepEqual(handled.users, []);
	assert.equal(handled.worker, false, "an undelivered brief switches nothing on");

	const next = await noticeRun(async (session) => {
		await typed(session, "!status");
		await typed(session, FIRST_BRIEF);
	}, (event) => (event.text === "!status" ? { action: "handled" } : undefined));
	assert.deepEqual(next.users, [FIRST_BRIEF]);
	assert.equal(next.worker, true, "the delivered brief is still the first prompt");
	assert.equal(resumed(next.branch), true);
});

test("a first prompt queued during a notice's run is read as delivered, after other input handlers changed it", async () => {
	for (const behavior of ["steer", "followUp"]) {
		const s = await noticeRun((session) => typed(session, "go", behavior), () => ({ action: "transform", text: FIRST_BRIEF }));
		assert.equal(s.worker, true, behavior);
		assert.equal(resumed(s.branch), true, behavior);
	}
	const lead = await noticeRun(async (session) => {
		await typed(session, "Plan this.");
		await typed(session, FIRST_BRIEF);
	});
	assert.deepEqual(lead.users, ["Plan this.", FIRST_BRIEF]);
	assert.equal(lead.worker, false, "a later paste keeps the lead");
	assert.equal(resumed(lead.branch), false);
});

test("a message an extension steered before the first prompt does not count, live, resumed or forked", async () => {
	const steerThenBrief = async (session) => {
		await byExtension(session, "[y] check this");
		await typed(session, FIRST_BRIEF);
	};
	for (const onInput of [undefined, (event) => (event.source === "extension" ? { action: "transform", text: "expanded" } : undefined)]) {
		const s = await noticeRun(steerThenBrief, onInput);
		assert.deepEqual(s.users, [onInput ? "expanded" : "[y] check this", FIRST_BRIEF]);
		assert.equal(s.worker, true, "live");
		assert.equal(resumed(s.branch), true, "resumed");
	}

	// Both texts are changed, and pi delivers the typed steer before the extension's earlier follow-up.
	const reordered = await noticeRun(async (session) => {
		await session.sendUserMessage("a", { deliverAs: "followUp" });
		await typed(session, "b");
	}, (event) => ({ action: "transform", text: event.source === "extension" ? "expanded" : FIRST_BRIEF }));
	assert.deepEqual(reordered.users, [FIRST_BRIEF, "expanded"]);
	assert.equal(reordered.worker, true);
	assert.equal(resumed(reordered.branch), true);

	// The same text from both: the typed steer comes first, so it is the first prompt and the brief after it is not.
	const same = await noticeRun(async (session) => {
		await session.sendUserMessage("Plan this.", { deliverAs: "followUp" });
		await typed(session, "Plan this.");
		await typed(session, FIRST_BRIEF);
	});
	assert.deepEqual(same.users, ["Plan this.", FIRST_BRIEF, "Plan this."]);
	assert.equal(same.worker, false);
	assert.equal(resumed(same.branch), false);

	// An input handled in an earlier run is not taken for the sender of a message changed in a later one.
	const change = (event) => (event.text === "!status" ? { action: "handled" } : event.source === "extension" ? { action: "transform", text: "expanded" } : undefined);
	const later = await noticeRun((session) => typed(session, "!status"), change, steerThenBrief);
	assert.deepEqual(later.users, ["expanded", FIRST_BRIEF]);
	assert.equal(later.worker, true);

	const alone = await noticeRun((session) => byExtension(session, FIRST_BRIEF));
	assert.equal(alone.worker, false, "an extension's own brief switches nothing on");
	assert.equal(resumed(alone.branch), false);
	assert.equal(clarifySession(alone.branch, "fork").user(FIRST_BRIEF), true, "the person's first prompt is still to come");

	// A fork from just before the steered message: what the person types there is the first prompt, on every later resume.
	const cut = alone.branch.slice(0, alone.branch.findIndex((e) => e.type === "message" && e.message.role === "user"));
	const typedEntry = (text) => ({ type: "message", message: { role: "user", content: text, timestamp: 1 } });
	assert.equal(resumed([...cut, typedEntry("Plan this."), typedEntry(FIRST_BRIEF)]), false);
	assert.equal(resumed([...cut, typedEntry(FIRST_BRIEF)]), true);
});

test("a prompt that starts its own run is not taken for a message an extension queues while that run starts", async () => {
	const s = await createScenario({
		factories: [
			xiegentClarify,
			(pi) =>
				pi.on("before_agent_start", async () => {
					pi.sendUserMessage("[y] check this", { deliverAs: "steer" });
					await new Promise((resolve) => setImmediate(resolve));
				}),
		],
		responses: Array.from({ length: 3 }, () => fauxAssistantMessage("ok")),
	});
	try {
		await s.prompt(FIRST_BRIEF);
		assert.deepEqual(s.errors, []);
		const branch = s.session.sessionManager.getBranch();
		assert.deepEqual(branch.filter((e) => e.type === "message" && e.message.role === "user").map((e) => e.message.content[0].text), [FIRST_BRIEF, "[y] check this"]);
		assert.equal(isOrcaWorker({}), true);
		assert.equal(resumed(branch), true);
	} finally {
		s.dispose();
	}
});

test("#2: a resumed or forked session keeps the answer of its first prompt", () => {
	const notice = { type: "custom_message", customType: "x", content: "<n>", display: true };
	for (const reason of ["resume", "fork", "startup"]) {
		const worker = clarifySession([notice, userEntry([{ type: "text", text: FIRST_BRIEF }]), userEntry("go on")], reason);
		assert.equal(isOrcaWorker({}), true, `${reason}: worker`);
		assert.equal(orcaWorkerState().taskId, "task_2");
		assert.equal(isOrcaWorker({ XIEGENT_ORCA_WORKER: "off" }), false, "an explicit env setting still wins");
		assert.equal(worker.user("next"), true);

		const lead = clarifySession([userEntry("Plan this."), userEntry(FIRST_BRIEF)], reason);
		assert.equal(isOrcaWorker({}), false, `${reason}: lead`);
		assert.equal(lead.user(FIRST_BRIEF), false, `${reason}: a later paste keeps the lead`);
	}
	// /lead-mode typed after the brief stays in force.
	clarifySession([userEntry(FIRST_BRIEF), userEntry("/lead-mode")], "resume");
	assert.equal(isOrcaWorker({}), false);
});

test("#2: a fork made before the first prompt reads its own first prompt; a first prompt lost to compaction means lead", () => {
	assert.equal(clarifySession([], "fork").user(FIRST_BRIEF), true);
	assert.equal(clarifySession([{ type: "model_change" }], "fork").user("Plan this."), false);

	const compacted = clarifySession([{ type: "compaction", summary: "s" }, userEntry(FIRST_BRIEF)], "resume");
	assert.equal(isOrcaWorker({}), false);
	assert.equal(compacted.user(FIRST_BRIEF), false);
	// Positive control: a compaction after the first prompt changes nothing.
	clarifySession([userEntry(FIRST_BRIEF), { type: "compaction", summary: "s" }, userEntry("go on")], "resume");
	assert.equal(isOrcaWorker({}), true);
});

test("#2: the memory extension's session start keeps the resumed answer too", async () => {
	const { pi, handlers } = fakePi();
	xiegentMemory(pi, { memoryHome: tmpDir("xg-orca-mem-resume-") });
	const ctx = {
		cwd: tmpDir("xg-orca-cwd-"),
		hasUI: false,
		mode: "json",
		sessionManager: { getBranch: () => [userEntry(FIRST_BRIEF)], getSessionFile: () => undefined, getSessionId: () => "s-resume" },
	};
	for (const h of handlers.session_start) await h({ reason: "resume" }, ctx);
	assert.equal(isOrcaWorker({}), true);
});

test("integration: xiegentMemory keeps <memory> rules injection in worker mode while skipping notices and worklog fallback", async () => {
	const memHome = tmpDir("xg-orca-mem-");
	const repoDir = tmpDir("xg-orca-repo-");
	ensureRepo(memHome);
	fs.writeFileSync(path.join(memHome, "global", "rules.md"), "## all\n- always keep rule\n");
	execFileSync("git", ["init", "-q"], { cwd: memHome });
	execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", "add", "."], { cwd: memHome });
	execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "rule"], { cwd: memHome });

	execFileSync("git", ["init", "-b", "main", "-q"], { cwd: repoDir });
	fs.writeFileSync(path.join(repoDir, "README.md"), "# repo\n");
	execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", "add", "."], { cwd: repoDir });
	execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "init"], { cwd: repoDir });

	const { pi, handlers } = fakePi();
	xiegentMemory(pi, { memoryHome: memHome });

	const branch = [
		{ role: "user", content: `${ORCA_WORKER_MARKER}\nBuild feature` },
		{
			role: "toolResult",
			toolCallId: "t1",
			toolName: "todo",
			content: [{ type: "text", text: "ok" }],
			details: { action: "update", params: {}, tasks: [{ id: 1, subject: "task", status: "completed" }], nextId: 2 },
			isError: false,
		},
		{ role: "assistant", content: "finished." },
	];
	const ctx = {
		cwd: repoDir,
		hasUI: false,
		mode: "json",
		sessionManager: { getBranch: () => branch, getSessionFile: () => path.join(repoDir, "s.jsonl"), getSessionId: () => "sess1" },
	};

	await handlers.session_start[0]({ reason: "startup" }, ctx);
	const sections = {};
	const msgRes = await handlers.before_agent_start[0](
		{ prompt: `${ORCA_WORKER_MARKER}\nBuild feature`, systemPromptOptions: { sections } },
		ctx,
	);
	assert.equal(msgRes, undefined);
	assert.match(sections.memory, /always keep rule/);

	for (const h of handlers.agent_settled) await h({ aborted: false }, ctx);
	await new Promise((r) => setImmediate(r));
	assert.equal(fs.existsSync(path.join(memHome, "projects")), false, "worker must not write worklog fallback");
});

test("integration: xiegentTask registers web-search tools (keenable, exa, brightdata) in Orca worker env only", () => {
	const leadPi = fakePi();
	xiegentTask(leadPi.pi, { codegraphOpts: { baseEnv: {} } });
	assert.equal(leadPi.tools.has("keenable_search"), false);
	assert.equal(leadPi.tools.has("exa_search"), false);
	assert.equal(leadPi.tools.has("brightdata_fetch"), false);

	const workerPi = fakePi();
	xiegentTask(workerPi.pi, { codegraphOpts: { baseEnv: { ORCA_DISPATCH_ID: "disp_ws" } } });
	assert.equal(workerPi.tools.has("keenable_search"), true);
	assert.equal(workerPi.tools.has("exa_search"), true);
	assert.equal(workerPi.tools.has("brightdata_fetch"), true);
});
