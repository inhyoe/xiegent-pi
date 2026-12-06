// Use-case scenarios R1, R2, R3 (docs/specs/2026-11-22-usecase-scenario-tests-design.md 4).
// Each scenario runs a REAL pi session with the REAL extension factory and a scripted faux model, and
// judges the result by what the user sees: the tool result text, the custom messages in the session,
// and the files on disk.
//
// R1 (#201, e77f950): 하위가 400줄 파일을 통째로 읽으면 막히고, 범위를 주거나 예외 파일이면 읽힌다.
// R2 (#207, 9a4762c): 다른 확장이 하위의 편집을 막아도 같은 파일의 다음 편집이 잠금 대기 없이 실행된다.
// R3 (#252, 1ede4be): 사용자가 보낸 요청마다 게이트 안내 메시지가 하나씩 붙고, 시스템 메시지·빈 요청에는 안 붙는다.
//
// Revert proof (design 3.2-4), run by the lead/devops with the product code reverted:
//   R1: revert extensions/xiegent-guard/reads/index.ts:252-259 (e77f950) -> R1-1 fails
//       "the child's whole-file read must be blocked" (actual: the 400 lines of file content).
//   R2: revert the two tool_execution_end handlers 9a4762c added (child-guards.ts,:493-496 limited-edit,
//       :535-538 scope) -> R2-1 fails "no edit lock may be left behind" / "the second edit must not wait
//       on the lock".
//   R3: revert 1ede4be (gate/index.ts) -> R3-1 fails "one gate hint per user request" (actual 0, expected 2).
// Extension-wide off switches (XIEGENT_READS=off, XIEGENT_PARALLEL_GATE=off) give the same R1/R3 failures,
// which is what this file was checked with locally (the worker scope forbids editing extensions/**).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

import xiegentReads from "../extensions/xiegent-guard/reads/index.ts";
import xiegentGate from "../extensions/xiegent-guard/gate/index.ts";
import { registerChildGuards } from "../extensions/xiegent-task/child-guards.ts";
import { createScenario } from "./helpers/scenario-session.mjs";
import { tmpDir } from "./tmp.mjs";

// Written literally, not imported: 1ede4be added the GATE_HINT_CUSTOM_TYPE export, so importing it would turn a
// revert of that commit into an import error instead of the failed assertion R3 must show.
const GATE_HINT_CUSTOM_TYPE = "xiegent-gate-hint";

const BLOCKED_LINES = 400;
const BLOCK_MESSAGE = `This file has ${BLOCKED_LINES} lines`;

/** A file with exactly `lines` lines, each recognisable so "the content came back" is checkable. */
function writeLines(file, lines, tag) {
	fs.writeFileSync(file, Array.from({ length: lines }, (_, i) => `${tag} line ${i + 1}`).join("\n") + "\n");
}

function readCall(file, extra = {}) {
	return fauxAssistantMessage([fauxToolCall("read", { path: file, ...extra })]);
}

/**
 * The lock entry a child's edit of `file` takes (child-guards.ts EDIT_LOCK_DIR + sha256 path key). Checking this
 * one entry, instead of the whole lock dir, keeps the scene from failing on another test process's locks.
 */
function editLockEntry(file) {
	const root = path.join(fs.realpathSync(os.tmpdir()), "xiegent-edit-locks");
	return path.join(root, createHash("sha256").update(fs.realpathSync.native(file)).digest("hex").slice(0, 24));
}

test("R1-1 하위가 400줄 파일을 offset·limit 없이 read하면 통째 읽기가 막히고 내용이 오지 않는다", async () => {
	const cwd = tmpDir("xg-scenario-r1-");
	const big = path.join(cwd, "big.txt");
	writeLines(big, BLOCKED_LINES, "PAYLOAD");
	const s = await createScenario({
		cwd,
		env: { PI_TASK_DEPTH: "1" },
		factories: [xiegentReads],
		tools: ["read"],
		responses: [readCall(big), fauxAssistantMessage("read finished")],
	});
	try {
		await s.prompt("read the whole file");
		assert.equal(s.callCount(), 2, "the script must have run to its final answer");
		assert.equal(s.lastAssistantText(), "read finished");
		const [result] = s.toolResultTexts();
		assert.match(result, new RegExp(BLOCK_MESSAGE), `the child's whole-file read must be blocked: ${result}`);
		assert.doesNotMatch(result, /PAYLOAD line 1/, "no file content may come back with the block");
	} finally {
		s.dispose();
	}
});

test("R1-2 하위가 같은 파일을 offset 1·limit 300으로 read하면 내용이 오고 차단 문구가 없다", async () => {
	const cwd = tmpDir("xg-scenario-r1-");
	const big = path.join(cwd, "big.txt");
	writeLines(big, BLOCKED_LINES, "PAYLOAD");
	const s = await createScenario({
		cwd,
		env: { PI_TASK_DEPTH: "1" },
		factories: [xiegentReads],
		tools: ["read"],
		responses: [readCall(big, { offset: 1, limit: 300 }), fauxAssistantMessage("range read done")],
	});
	try {
		await s.prompt("read a range");
		assert.equal(s.lastAssistantText(), "range read done");
		const [result] = s.toolResultTexts();
		assert.doesNotMatch(result, new RegExp(BLOCK_MESSAGE), `a 300-line range must not be blocked: ${result}`);
		assert.match(result, /PAYLOAD line 1/, `the range read must return file content: ${result}`);
	} finally {
		s.dispose();
	}
});

test("R1-3 필수 읽기로 지정된 400줄 파일은 하위에서도 통째로 읽힌다", async () => {
	const cwd = tmpDir("xg-scenario-r1-");
	const big = path.join(cwd, "big.txt");
	writeLines(big, BLOCKED_LINES, "PAYLOAD");
	const s = await createScenario({
		cwd,
		env: { PI_TASK_DEPTH: "1", PI_TASK_MUST_READ: JSON.stringify([big]) },
		factories: [xiegentReads],
		tools: ["read"],
		responses: [readCall(big), fauxAssistantMessage("must-read done")],
	});
	try {
		await s.prompt("read the must-read file");
		assert.equal(s.lastAssistantText(), "must-read done");
		const [result] = s.toolResultTexts();
		assert.doesNotMatch(result, new RegExp(BLOCK_MESSAGE), `a must-read file is exempt from the read-size gate: ${result}`);
		assert.match(result, /PAYLOAD line 1/, `the must-read file's content must come back: ${result}`);
	} finally {
		s.dispose();
	}
});

test("R1-4 리드(하위 아님)는 같은 400줄 파일을 통째로 읽는다", async () => {
	const cwd = tmpDir("xg-scenario-r1-");
	const big = path.join(cwd, "big.txt");
	writeLines(big, BLOCKED_LINES, "PAYLOAD");
	const s = await createScenario({
		cwd,
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentReads],
		tools: ["read"],
		responses: [readCall(big), fauxAssistantMessage("lead read done")],
	});
	try {
		await s.prompt("read the whole file");
		assert.equal(s.lastAssistantText(), "lead read done");
		const [result] = s.toolResultTexts();
		assert.doesNotMatch(result, new RegExp(BLOCK_MESSAGE), `the lead's own read is not limited: ${result}`);
		assert.match(result, /PAYLOAD line 1/, `the lead must get the file content: ${result}`);
	} finally {
		s.dispose();
	}
});

test("R2-1 뒤 확장이 하위의 첫 edit를 막아도 같은 파일의 다음 edit는 실행되고 잠금이 남지 않는다", async () => {
	// A scoped child (PI_TASK_FILES names the file): its guard takes the file lock before the later extension blocks.
	// (Until 2026-12-07 this used the limited-edit reviewer guard, removed by the user decision "review in one round,
	// the reviewer fixes what it finds"; the scope guard holds the same lock.)
	const cwd = tmpDir("xg-scenario-r2-");
	fs.mkdirSync(path.join(cwd, "tests"));
	const target = path.join(cwd, "tests", "sample.test.mjs");
	const firstEdit = { path: target, edits: [{ oldText: "// marker one", newText: "// marker two" }] };
	fs.writeFileSync(target, 'const value = "1";\n// marker one\nexport default value;\n');
	let blockedOnce = false;
	let lockHeldWhenBlocked = false;
	const resultIds = [];
	const endIds = [];
	// A later-loaded extension that blocks the child's first edit, like a second extension in a real install.
	const blocker = (pi) => {
		pi.on("tool_call", (event) => {
			if (event.toolName !== "edit" || blockedOnce) return undefined;
			blockedOnce = true;
			// The guard extension loaded first has taken the file lock by now; the block is what strands it.
			lockHeldWhenBlocked = fs.existsSync(editLockEntry(target));
			return { block: true, reason: "blocked by a later extension" };
		});
		pi.on("tool_result", (event) => {
			resultIds.push(event.toolCallId);
		});
		pi.on("tool_execution_end", (event) => {
			endIds.push(event.toolCallId);
		});
	};
	const s = await createScenario({
		cwd,
		factories: [(pi) => registerChildGuards(pi, { PI_TASK_FILES: JSON.stringify([target]) }), blocker],
		tools: ["edit"],
		responses: [
			fauxAssistantMessage([fauxToolCall("edit", firstEdit)]),
			fauxAssistantMessage([fauxToolCall("edit", firstEdit)]),
			fauxAssistantMessage("edits done"),
		],
	});
	try {
		await s.prompt("edit the file twice");
		assert.equal(s.lastAssistantText(), "edits done");
		const results = s.toolResultTexts();
		assert.equal(results.length, 2, `both edit calls must have a tool result: ${JSON.stringify(results)}`);
		assert.match(results[0], /blocked by a later extension/, "the first edit is the one the later extension blocks");
		assert.equal(lockHeldWhenBlocked, true, "the child guard must have taken the edit lock before the later extension blocked the call");
		// The blocked call never reaches a tool_result handler, so tool_execution_end is the only place
		// that can release its lock: dropping those handlers leaves the lock for the whole stale window.
		assert.equal(endIds.length, 2, "both edit calls reach tool_execution_end");
		assert.equal(resultIds.length, 1, "the blocked edit gets no tool_result event, only the executed one does");
		assert.notEqual(endIds[0], resultIds[0], "the first edit's tool_execution_end is its only release point");
		assert.doesNotMatch(results[1], /timed out waiting for the edit lock/, `the second edit must not wait on the lock: ${results[1]}`);
		assert.match(fs.readFileSync(target, "utf8"), /\/\/ marker two/, "the second edit must change the file");
		assert.equal(fs.existsSync(editLockEntry(target)), false, "no edit lock may be left behind");
	} finally {
		s.dispose();
	}
});

test("R2-2 (대조) 뒤 확장이 막지 않으면 첫 edit가 실행되고 잠금이 남지 않는다", async () => {
	const cwd = tmpDir("xg-scenario-r2-");
	fs.mkdirSync(path.join(cwd, "tests"));
	const target = path.join(cwd, "tests", "sample.test.mjs");
	fs.writeFileSync(target, 'const value = "1";\n// marker one\nexport default value;\n');
	const s = await createScenario({
		cwd,
		factories: [(pi) => registerChildGuards(pi, { PI_TASK_FILES: JSON.stringify([target]) })],
		tools: ["edit"],
		responses: [
			fauxAssistantMessage([fauxToolCall("edit", { path: target, edits: [{ oldText: "// marker one", newText: "// marker two" }] })]),
			fauxAssistantMessage("edit done"),
		],
	});
	try {
		await s.prompt("edit the file");
		assert.equal(s.lastAssistantText(), "edit done");
		const [result] = s.toolResultTexts();
		assert.doesNotMatch(result, /timed out waiting for the edit lock/, `the edit must not wait on the lock: ${result}`);
		assert.match(fs.readFileSync(target, "utf8"), /\/\/ marker two/, "the edit must change the file");
		assert.equal(fs.existsSync(editLockEntry(target)), false, "no edit lock may be left behind");
	} finally {
		s.dispose();
	}
});

test("R3-1 사용자 요청 2번이면 게이트 안내 메시지가 2개다", async () => {
	const s = await createScenario({
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentGate],
		tools: [],
		responses: [fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")],
	});
	try {
		await s.prompt("첫 번째 요청");
		await s.prompt("두 번째 요청");
		assert.equal(s.lastAssistantText(), "second answer");
		assert.equal(s.customMessages(GATE_HINT_CUSTOM_TYPE).length, 2, "one gate hint per user request");
	} finally {
		s.dispose();
	}
});

test("R3-2 <task-notification>으로 시작하는 요청에는 게이트 안내가 붙지 않는다", async () => {
	const s = await createScenario({
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentGate],
		tools: [],
		responses: [fauxAssistantMessage("user request answer"), fauxAssistantMessage("notification answer")],
	});
	try {
		await s.prompt("첫 번째 요청");
		assert.equal(s.customMessages(GATE_HINT_CUSTOM_TYPE).length, 1);
		await s.prompt('<task-notification task_id="t1">done: the build is green</task-notification>');
		assert.equal(s.lastAssistantText(), "notification answer");
		assert.equal(s.customMessages(GATE_HINT_CUSTOM_TYPE).length, 1, "an injected system message must not add a gate hint");
	} finally {
		s.dispose();
	}
});

test("R3-3 공백만 있는 요청에는 게이트 안내가 붙지 않는다", async () => {
	const s = await createScenario({
		env: { PI_TASK_DEPTH: undefined },
		factories: [xiegentGate],
		tools: [],
		responses: [fauxAssistantMessage("user request answer"), fauxAssistantMessage("blank answer")],
	});
	try {
		await s.prompt("첫 번째 요청");
		assert.equal(s.customMessages(GATE_HINT_CUSTOM_TYPE).length, 1);
		// The SDK accepts a blank prompt (it starts a run like any other), so the gate has to decide.
		await s.prompt("   ");
		assert.equal(s.lastAssistantText(), "blank answer", "the blank request must have run the script to its end");
		assert.equal(s.callCount(), 2, "the blank request costs one model request, like any other run");
		assert.equal(s.customMessages(GATE_HINT_CUSTOM_TYPE).length, 1, "a blank request must not add a gate hint");
	} finally {
		s.dispose();
	}
});
