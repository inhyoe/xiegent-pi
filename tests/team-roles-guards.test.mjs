// Team specialization guards (docs/specs/2026-11-12-team-specialization-design.md,
// A-guards: A5 read-only mode, A6 memory rules, A10 retro gate).
// The A6 bridge half lives in
// tests/memory-role-scope.test.mjs, reusing its factory harness.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	READONLY_ALLOWED_ROLES,
	READONLY_ON_NOTICE,
	taskTargetsImplementer,
} from "../extensions/xiegent-guard/guardrails/gate.ts";
import { memoryForRole } from "../extensions/xiegent-memory/store.ts";
import { retroToolCall } from "../extensions/xiegent-memory/retro/retro.ts";

// --- A5: read-only mode ---

test("A5-1 read-only mode allows security-reviewer and debugger task calls", () => {
	assert.equal(taskTargetsImplementer({ subagent_type: "security-reviewer" }), false);
	assert.equal(taskTargetsImplementer({ subagent_type: "debugger" }), false);
	// The role is trimmed and lowercased before the allowlist check.
	assert.equal(taskTargetsImplementer({ subagent_type: " Debugger " }), false);
	assert.equal(taskTargetsImplementer({ subagent_type: " SECURITY-REVIEWER " }), false);
	assert.equal(
		taskTargetsImplementer({
			tasks: [{ subagent_type: "security-reviewer" }, { subagent_type: "debugger" }],
		}),
		false,
	);
	assert.deepEqual(READONLY_ALLOWED_ROLES, ["explore", "librarian", "reviewer", "security-reviewer", "debugger"]);
	assert.ok(
		READONLY_ON_NOTICE.includes("explore/librarian/reviewer/security-reviewer/debugger"),
		`notice must name the new roles: ${READONLY_ON_NOTICE}`,
	);
});

test("A5-2 read-only mode still blocks planner, alone or mixed with an allowed role", () => {
	assert.equal(taskTargetsImplementer({ subagent_type: "planner" }), true);
	assert.equal(
		taskTargetsImplementer({ tasks: [{ subagent_type: "reviewer" }, { subagent_type: "planner" }] }),
		true,
		"a reviewer+planner batch is blocked",
	);
	assert.equal(
		taskTargetsImplementer({ tasks: [{ subagent_type: "security-reviewer" }, { subagent_type: " planner " }] }),
		true,
		"a padded planner in a batch is blocked",
	);
	assert.equal(taskTargetsImplementer({ subagent_type: "writer" }), true, "unknown roles stay blocked");
});

// --- A6: memory rules (pure selector; the bridge is covered in memory-role-scope) ---

test("A6-1 security-reviewer gets the review section, planner and debugger the coding section", () => {
	const sections = { all: ["A1"], coding: ["C1"], review: ["R1"] };

	const security = memoryForRole("security-reviewer", sections);
	assert.match(security, /R1/);
	assert.doesNotMatch(security, /C1/);
	assert.doesNotMatch(security, /A1/);
	assert.equal(security, memoryForRole("reviewer", sections), "same section as reviewer");
	// memoryForRole lowercases the role name.
	assert.equal(memoryForRole("SECURITY-REVIEWER", sections), security);

	for (const role of ["planner", "debugger"]) {
		const out = memoryForRole(role, sections);
		assert.match(out, /C1/, role);
		assert.doesNotMatch(out, /R1/, role);
		assert.doesNotMatch(out, /A1/, role);
		assert.equal(out, memoryForRole("backend", sections), `${role} follows the coding default`);
	}

	assert.equal(memoryForRole("explore", sections), "");
	assert.equal(memoryForRole("librarian", sections), "");
});

// --- A10: retro gate ---

test("A10-1 a pending retro blocks planner delegation but not debugger or security-reviewer", () => {
	assert.equal(retroToolCall("task", { subagent_type: "planner" }, true)?.block, true);
	// The retro gate trims subagent_type: a padded planner is still blocked.
	assert.equal(retroToolCall("task", { subagent_type: " planner " }, true)?.block, true);
	assert.equal(
		retroToolCall("task", { tasks: [{ subagent_type: "debugger" }, { subagent_type: "planner" }] }, true)?.block,
		true,
		"a batch containing planner is blocked",
	);
	assert.equal(retroToolCall("task", { subagent_type: "debugger" }, true), undefined);
	assert.equal(retroToolCall("task", { subagent_type: "security-reviewer" }, true), undefined);
	assert.equal(retroToolCall("task", { subagent_type: "planner" }, false), undefined, "no pending retro, no block");
});
