// False-positive fixes for extensions/xiegent-guard/gate/gate.ts
// (audit: 165 parallel-gate blocks in real sessions).
// Each positive test below covers behavior added by the fix: it fails
// against the pre-fix gate (verified via a HEAD checkout in /tmp).
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	emptyGateState,
	gateToolCall,
	isMutatingBash,
	isReadOnlyBash,
	markDispatched,
	readyParts,
	validatePlan,
} from "../extensions/xiegent-guard/gate/gate.ts";

const NOW = new Date("2026-10-13T00:00:00.000Z");

const mustPlan = (input) => {
	const r = validatePlan(input, NOW);
	assert.equal(r.ok, true, `expected ok, got error: ${r.ok === false ? r.error : ""}`);
	return r.plan;
};

const mustError = (input) => {
	const r = validatePlan(input, NOW);
	assert.equal(r.ok, false, "expected validation error");
	return r.error;
};

const longSummary = (s) => `${s} with enough detail to count`;

// --- 1. part ids: 1-3 letters, digits, optional trailing lowercase letter ---

test("validatePlan accepts extended part ids", () => {
	for (const id of ["p1", "P2a", "P1b", "R1", "F1", "V1", "M1", "A1", "AB12c"]) {
		const plan = mustPlan({ parts: [{ id, role: "lead", summary: longSummary(`work ${id}`) }] });
		assert.equal(plan.parts[0].id, id);
	}
});

test("validatePlan still rejects malformed ids", () => {
	for (const id of ["P", "PART1", "1P", "P1B", "P12ab", "", "P 1"]) {
		assert.match(mustError({ parts: [{ id, role: "lead", summary: longSummary("work") }] }), /invalid id/, id);
	}
});

test("validatePlan compares ids case-insensitively", () => {
	assert.match(
		mustError({
			parts: [
				{ id: "P1", role: "lead", summary: longSummary("a") },
				{ id: "p1", role: "backend", summary: longSummary("b"), files: ["f.ts"] },
			],
		}),
		/Duplicate part id/,
	);
	assert.match(
		mustError({ parts: [{ id: "P1", role: "lead", summary: longSummary("a"), dependsOn: ["p1"] }] }),
		/cannot depend on itself/,
	);
	assert.match(
		mustError({
			parts: [
				{ id: "P1", role: "lead", summary: longSummary("a") },
				{ id: "R1", role: "backend", summary: longSummary("b"), files: ["f.ts"], dependsOn: ["P9"] },
			],
		}),
		/unknown part/,
	);
	// Mixed-case dependsOn resolves: no error.
	mustPlan({
		parts: [
			{ id: "P1", role: "lead", summary: longSummary("a") },
			{ id: "R1", role: "backend", summary: longSummary("b"), files: ["f.ts"], dependsOn: ["p1"] },
		],
	});
	// Cycle message names the canonical id.
	assert.match(
		mustError({
			parts: [
				{ id: "P1", role: "backend", summary: longSummary("a"), files: ["a.ts"], dependsOn: ["p2"] },
				{ id: "P2", role: "backend", summary: longSummary("b"), files: ["b.ts"], dependsOn: ["P1"] },
			],
		}),
		/cycle.*"P1"/,
	);
});

test("markDispatched matches [Pn] tags case-insensitively and records canonical ids", () => {
	const plan = mustPlan({
		parts: [
			{ id: "P1", role: "lead", summary: longSummary("a") },
			{ id: "R1", role: "backend", summary: longSummary("b"), files: ["b.ts"] },
			{ id: "F2a", role: "frontend", summary: longSummary("c"), files: ["c.ts"] },
		],
	});
	const state = { plan, dispatched: [] };
	assert.deepEqual(markDispatched(state, { description: "go [r1] now" }).dispatched, ["R1"]);
	assert.deepEqual(markDispatched(state, { tasks: [{ description: "[P1] x" }, { description: "[f2A] y" }] }).dispatched, [
		"P1",
		"F2a",
	]);
	assert.deepEqual(markDispatched(state, { description: "[Z9] unknown" }).dispatched, []);
});

// --- 2. devops and qa parts may run without files ---

test("validatePlan lets devops and qa parts have no files", () => {
	mustPlan({
		parts: [
			{ id: "P1", role: "lead", summary: longSummary("a") },
			{ id: "D1", role: "devops", summary: "runs gh and git checks" },
			{ id: "Q1", role: "qa", summary: "checks the device lab" },
		],
	});
	for (const role of ["backend", "frontend", "designer"]) {
		assert.match(
			mustError({ parts: [{ id: "P1", role, summary: longSummary("work") }] }),
			/at least one file/,
			role,
		);
	}
});

// --- 3. single-part plans need no serial reason; an explicit one is recorded ---

test("validatePlan allows a single part without serialReason whatever the summary length", () => {
	const plan = mustPlan({ parts: [{ id: "P1", role: "lead", summary: "a".repeat(20) }] });
	assert.equal(plan.serialReason, undefined);
	const short = mustPlan({ parts: [{ id: "P1", role: "lead", summary: "a".repeat(19) }] });
	assert.equal(short.serialReason, undefined);
	const explicit = mustPlan({
		parts: [{ id: "P1", role: "lead", summary: "a".repeat(30) }],
		serialReason: "explicit reason",
	});
	assert.equal(explicit.serialReason, "explicit reason");
	const multi = mustPlan({
		parts: [
			{ id: "P1", role: "lead", summary: longSummary("a") },
			{ id: "B1", role: "backend", summary: longSummary("b"), files: ["f.ts"] },
		],
	});
	assert.equal(multi.serialReason, undefined);
});

// --- 4. temp-dir files are exempt from the not-in-the-plan block ---

test("gateToolCall exempts temp-dir paths from the not-in-the-plan block", () => {
	const plan = mustPlan({
		parts: [
			{ id: "P1", role: "lead", summary: longSummary("a"), files: ["lib/a.dart"] },
			{ id: "P2", role: "backend", summary: longSummary("b"), files: ["lib/b.dart"] },
		],
	});
	const state = markDispatched({ plan, dispatched: [] }, { description: "[P2] server" });
	assert.deepEqual(readyParts(state), []);
	const probe = `xiegent-gate-fp-${process.pid}`;
	const tmpFile = path.join(os.tmpdir(), probe, "throwaway.ts");
	assert.equal(gateToolCall("edit", { path: tmpFile }, state, "/repo"), undefined);
	// `..` that escapes the temp dir is not exempt.
	const escape = path.join(os.tmpdir(), "..", `${probe}-evil.ts`);
	const blockedEscape = gateToolCall("edit", { path: escape }, state, "/repo");
	assert.ok(blockedEscape?.block);
	assert.match(blockedEscape.reason, /not in the plan/);
	// A non-temp path outside the plan is still blocked.
	const missing = gateToolCall("edit", { path: "/repo/lib/zz-missing-fp.ts" }, state, "/repo");
	assert.ok(missing?.block);
	assert.match(missing.reason, /not in the plan/);
	// A planned lead file is still allowed.
	assert.equal(gateToolCall("edit", { path: "/repo/lib/a.dart" }, state, "/repo"), undefined);
});

// --- 5. the dispatch block applies only to edit/write/mutating bash ---

const readyState = () => {
	const plan = mustPlan({
		parts: [
			{ id: "P1", role: "lead", summary: longSummary("a"), files: ["lib/a.dart"] },
			{ id: "R1", role: "backend", summary: longSummary("b"), files: ["lib/b.dart"] },
		],
	});
	return { plan, dispatched: [] };
};

test("gateToolCall lets read-only bash through while parts are ready", () => {
	const state = readyState();
	assert.deepEqual(readyParts(state).map((p) => p.id), ["R1"]);
	for (const command of [
		"ls -la",
		"for ((i=0; i<3; i++)); do echo $i; done",
		"cd /repo && git status",
		"while read -r l; do echo \"$l\"; done < <(ls)",
	]) {
		assert.equal(gateToolCall("bash", { command }, state, "/repo"), undefined, command);
	}
	const mutating = gateToolCall("bash", { command: "make" }, state, "/repo");
	assert.ok(mutating?.block);
	assert.match(mutating.reason, /R1/);
	const edit = gateToolCall("edit", { path: "/repo/lib/a.dart" }, state, "/repo");
	assert.ok(edit?.block);
	assert.match(edit.reason, /\[R1\]/);
	// Once dispatched, mutating bash is allowed again.
	const after = markDispatched(state, { description: "[R1] server" });
	assert.equal(gateToolCall("bash", { command: "make" }, after, "/repo"), undefined);
});

// --- 5. read-only detection: newly accepted compound forms ---

test("isReadOnlyBash accepts C-style for loops with read-only bodies", () => {
	for (const cmd of [
		"for ((i=0; i<3; i++)); do echo $i; done",
		"for((i=0;i<3;i++)); do ls; done",
		"for ((i=0;i<2;i++)); do for ((j=0;j<2;j++)); do echo $i$j; done; done",
		"for ((i=0;i<2;i++)); do ((s+=i)); done; echo done",
	]) {
		assert.equal(isReadOnlyBash(cmd), true, cmd);
		assert.equal(isMutatingBash(cmd), false, cmd);
	}
});

test("isReadOnlyBash accepts arithmetic conditions and commands", () => {
	for (const cmd of ["while ((n > 0)); do ls; break; done", "until ((n == 0)); do break; done", "if ((x > 1)); then ls; fi", "((i++))"]) {
		assert.equal(isReadOnlyBash(cmd), true, cmd);
	}
});

test("isReadOnlyBash accepts group redirections fed by read-only substitutions", () => {
	for (const cmd of [
		"while read -r l; do echo \"$l\"; done < <(ls)",
		"for f in a b; do echo $f; done < <(git status)",
	]) {
		assert.equal(isReadOnlyBash(cmd), true, cmd);
	}
});

test("isReadOnlyBash still blocks mutating forms of the new shapes", () => {
	for (const cmd of [
		"for f in *; do rm \"$f\"; done",
		"(cd x && sed -i s/a/b/ f)",
		"n=$(rm x)",
		"ls > out.txt",
		"xargs rm",
		"find . -delete",
		"for ((i=0;i<3;i++)); do rm x; done",
		"for ((i=$(rm x);i<3;i++)); do ls; done",
		"for ((i=0;i<3;i++)); do ls",
		"for ((i=0; do ls; done",
		"((rm x); echo hi)",
		"while ((x=$(rm y))); do ls; done",
		"if ((x > 1)); then rm z; fi",
		"while read -r l; do echo \"$l\"; done < <(rm x)",
		"for ((i=0;i<3;i++)); do echo $i > out.txt; done",
		// Spec R7 (docs/specs/2026-11-09-readonly-bypass-design.md): the interior of
		// this arithmetic context contains `$` (the `$(ls | wc -l)` initializer), so
		// the judge rejects it before computing valueSet. Moved from
		// "accepts C-style for loops" after the fix; previously an accept case there.
		"for ((i=$(ls | wc -l); i>0; i--)); do echo $i; done",
		// Spec R7: the outer assignment value is not a decimal literal, so valueSet
		// is true, and the C-style header's `i` operands are then no longer
		// literal-only arithmetic. Previously an accept case.
		"n=$(for ((i=0;i<2;i++)); do ls; done)",
		// Spec R2: `FOO` is not in the prefix-assignment allowlist (LC_*/LANG/TZ/
		// NO_COLOR/COLUMNS, plus IFS only on `read`), so a leading assignment word
		// makes the segment not read-only. Moved from "keeps accepting established
		// read-only compound forms" after the fix; previously an accept case there.
		"FOO=$(ls) echo hi",
	]) {
		assert.equal(isReadOnlyBash(cmd), false, cmd);
		assert.equal(isMutatingBash(cmd), true, cmd);
	}
	for (const cmd of ["git commit", "npm install"]) {
		assert.equal(isReadOnlyBash(cmd), false, cmd);
	}
});

// --- regression: compound forms that already worked stay read-only ---

test("isReadOnlyBash keeps accepting established read-only compound forms", () => {
	for (const cmd of [
		"n=$(ls x | wc -l)",
		"cd dir && ls",
		"ls | head -5",
		"(ls; cat x)",
		"{ ls; cat x; }",
		"if ls; then echo hi; fi",
		"for f in a b; do echo $f; done",
	]) {
		assert.equal(isReadOnlyBash(cmd), true, cmd);
	}
});

test("gateToolCall still enforces the lead file limit and unknown dependsOn", () => {
	assert.match(
		mustError({
			parts: [
				{ id: "P1", role: "lead", summary: longSummary("a"), files: ["a.ts", "b.ts", "c.ts", "d.ts"] },
				{ id: "P2", role: "backend", summary: longSummary("b"), files: ["s.sql"] },
			],
		}),
		/delegate/i,
	);
	assert.equal(emptyGateState().dispatched.length, 0);
});

// --- 6. spaced (( is nested subshells, not arithmetic ---

test("isReadOnlyBash blocks mutating commands hidden in (( subshells", () => {
	for (const cmd of [
		"((rm src/a.ts) )",
		"if ((rm a) ); then :; fi",
		"while ((touch a) ); do :; done",
		"(( $(rm a) ))",
		"((x=$(rm a)))",
		"for ((i=0; $(rm a); i++)); do :; done",
		// Same bypasses with a read-only body: these returned true before the fix
		// (the `:` forms above were already false only because `:` is not allowlisted).
		"if ((rm a) ); then ls; fi",
		"while ((touch a) ); do ls; done",
		"if ((rm a)); then ls; fi",
		"while ((touch a)); do ls; done",
	]) {
		assert.equal(isReadOnlyBash(cmd), false, cmd);
		assert.equal(isMutatingBash(cmd), true, cmd);
	}
});

test("isReadOnlyBash accepts strict arithmetic and read-only (( subshells", () => {
	for (const cmd of [
		"((i++))",
		"if (( n > 3 )); then ls; fi",
		"for ((i=0;i<3;i++)); do ls; done",
		// `((ls) )` is nested subshells running only `ls`, so it stays read-only.
		"((ls) )",
	]) {
		assert.equal(isReadOnlyBash(cmd), true, cmd);
		assert.equal(isMutatingBash(cmd), false, cmd);
	}
});
