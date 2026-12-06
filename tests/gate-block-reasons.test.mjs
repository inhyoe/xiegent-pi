// Gate block reasons (docs/specs/2026-11-18-gate-block-reasons-design.md):
// readOnlyVerdict names why a command is not read-only (R1), the no-plan
// bash block appends one "Gate check:" sentence for the real reason (R2),
// and `xargs wc` accepts count flags only (R3). Tested through the real
// entry points: the xiegent-guard factory (wire, as in
// read-only-analysis-hint.test.mjs), gateToolCall and readOnlyVerdict.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "index.ts");
const CWD = path.resolve("/repo");

delete process.env.PI_TASK_DEPTH;
delete process.env.XIEGENT_PARALLEL_GATE;
const { default: xiegentGate } = await import(pathToFileURL(INDEX_PATH).href);
const { gateToolCall, emptyGateState, readOnlyVerdict, isReadOnlyBash } = await import(
	pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "gate.ts")).href
);

const GATE_ALTERNATIVE =
	"Read-only analysis needs no plan: use read/grep/find, or ctx_execute (language javascript) when available; a heredoc piped into node or python, or a redirect into a file, counts as a change.";
const NO_PLAN_REASON =
	"Call parallel_plan first: list the parts of this work, the role and files of each, and which can run at the same time. " + GATE_ALTERNATIVE;
const FIND_WRITE_SENTENCE =
	" Gate check: find with a primary that writes or runs commands (such as -exec, -delete, or -fprint). Instead: use find ... -print, or pipe it into xargs wc, cat, or echo.";
const NON_STATIC_SENTENCE =
	" Gate check: a $, backtick, glob, brace (such as {}), or ~ in an argument of a command whose options can write or run code. Instead: write the argument as a literal value; quotes help only for glob and brace characters.";
const hintSuffix = (names) =>
	` This command counts as a change because of: ${names}. If it only reads, run each read as its own command without those parts, or use ctx_execute.`;
const bashNoPlan = (command) => gateToolCall("bash", { command }, emptyGateState(), CWD);

/** Wires the gate on a fake pi (same shape as read-only-analysis-hint.test.mjs). */
function wire() {
	const handlers = {};
	const tools = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerTool: (tool) => {
			tools[tool.name] = tool;
		},
	};
	xiegentGate(pi);
	assert.equal(handlers.tool_call?.length, 1);
	let n = 0;
	return {
		call: (toolName, input) => handlers.tool_call[0]({ toolName, input, toolCallId: `c${++n}` }, { cwd: CWD }),
	};
}

// --- Scenario 1-2: reason codes for representative inputs ---

test("readOnlyVerdict names the reason for each representative rejection (Scenario 1-2)", () => {
	const cases = [
		["find . -name a -delete", "find-write"],
		["find . -name a -exec cat {} +", "non-static-arg"],
		["ls > out.txt", "output-redirection"],
		["sudo ls", "wrapper"],
		["sed -i s/a/b/ f", "sed-write"],
		["echo ${x:=1}", "assign-expansion"],
		["cat \\\n f", "line-continuation"],
		["echo $(rm x)", "substitution"],
		["rm a.txt", "not-listed"],
	];
	for (const [command, reason] of cases) {
		assert.deepEqual(readOnlyVerdict(command), { readOnly: false, reason }, command);
		assert.equal(isReadOnlyBash(command), false, command);
	}
	assert.deepEqual(readOnlyVerdict("ls -la"), { readOnly: true });
	assert.equal(isReadOnlyBash("ls -la"), true);
});

// --- Scenario 2-1: the real factory appends the Gate check sentence ---

test("no-plan find -delete block names the find-write reason through the factory (Scenario 2-1)", () => {
	const g = wire();
	const v = g.call("bash", { command: "find extensions -name a -delete" });
	assert.equal(v?.block, true, "still blocked without a plan");
	assert.equal(v.reason, "[parallel-gate] " + NO_PLAN_REASON + FIND_WRITE_SENTENCE);
	assert.ok(!v.reason.includes("extensions"), "the command text itself must not be echoed");
});

// --- Scenario 2-3: quoted * and {} are not glob/brace ---

test("quoted * and {} get only the find-write sentence, no glob pattern (Scenario 2-3)", () => {
	const v = bashNoPlan(`find . -name "*.ts" -exec cat '{}' +`);
	assert.equal(v?.block, true, "still blocked without a plan");
	assert.equal(v.reason, NO_PLAN_REASON + FIND_WRITE_SENTENCE);
	assert.ok(!v.reason.includes("glob pattern"), v.reason);
});

// --- Scenario 2-4: old hint naming a different (or the same) part ---

test("rg with a $ argument gets the non-static-arg sentence (Scenario 2-4)", () => {
	const v = bashNoPlan("rg -n foo $f");
	assert.equal(v?.block, true, "still blocked without a plan");
	assert.equal(v.reason, NO_PLAN_REASON + NON_STATIC_SENTENCE);
});

test("no new sentence when the old hint already names the part (Scenario 2-4)", () => {
	const v = bashNoPlan('rg -l "x" ~/.pi/agent/*.json');
	assert.equal(v?.block, true, "still blocked without a plan");
	assert.equal(v.reason, NO_PLAN_REASON + hintSuffix("glob pattern"));
	assert.ok(!v.reason.includes("Gate check:"), v.reason);
});

// --- 깨질 입력 4: no listed part and no new sentence -> byte-identical ---

test("rm and npm install keep the byte-identical no-plan reason", () => {
	for (const command of ["rm a.txt", "npm install"]) {
		const v = bashNoPlan(command);
		assert.equal(v?.block, true, `still blocked: ${command}`);
		assert.equal(v.reason, NO_PLAN_REASON, command);
	}
});

// --- Scenario 3-1: xargs wc with count flags is read-only ---

test("xargs wc with count flags only is read-only and not blocked (Scenario 3-1)", () => {
	for (const command of [
		'find extensions -name "*.ts" | xargs wc -l',
		"ls | xargs -0 wc -lw",
		"ls | xargs wc -l -c",
	]) {
		assert.equal(isReadOnlyBash(command), true, command);
		assert.deepEqual(readOnlyVerdict(command), { readOnly: true }, command);
	}
	const g = wire();
	const v = g.call("bash", { command: 'find extensions -name "*.ts" | xargs wc -l' });
	assert.notEqual(v?.block, true, "the first command must not be blocked without a plan");
});

// --- Scenario 3-2 + 깨질 입력 1-3, 5: everything else stays rejected ---

test("xargs forms outside wc count flags stay rejected with the xargs reason (Scenario 3-2)", () => {
	for (const command of [
		"ls | xargs wc --files0-from=x",
		"ls | xargs wc -l a.txt",
		"ls | xargs wc -l --",
		'ls | xargs wc "-l"',
		"ls | xargs wc -x",
		"ls | xargs cat -n",
		"ls | xargs sh -c 'wc -l'",
	]) {
		assert.deepEqual(readOnlyVerdict(command), { readOnly: false, reason: "xargs" }, command);
	}
});

test("static-arg and redirection checks fire before the xargs check (Scenario 3-2)", () => {
	assert.deepEqual(readOnlyVerdict("ls | xargs wc -l$(id)"), { readOnly: false, reason: "non-static-arg" });
	assert.deepEqual(readOnlyVerdict("ls | xargs -I{} wc -l {}"), { readOnly: false, reason: "non-static-arg" });
	assert.deepEqual(readOnlyVerdict("ls | xargs wc -l > out.txt"), { readOnly: false, reason: "output-redirection" });
});

test("a failing substitution in a for header is named substitution, not the inner reason", () => {
	assert.deepEqual(readOnlyVerdict("for f in $(rm x); do ls; done"), { readOnly: false, reason: "substitution" });
});

test("a >(…) process substitution is output-redirection, not substitution", () => {
	assert.deepEqual(readOnlyVerdict("cat >(ls)"), { readOnly: false, reason: "output-redirection" });
});
