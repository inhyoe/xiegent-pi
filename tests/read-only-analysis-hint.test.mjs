// Read-only analysis hints, through the real entry points:
//  1. the parallel-gate extension factory (extensions/xiegent-guard/gate/index.ts)
//     pushes a static rule into promptGuidelines on every before_agent_start;
//  2. a mutating bash call without a plan names the read-only alternative;
//  3. the bash write guard names it too.
// The guideline list must be byte-identical turn after turn: the incident was
// a lead that had no rule to pick read/grep/find/ctx_execute from.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "index.ts");

const READ_ONLY_RULE =
	"Read-only data analysis (counting, filtering, or aggregating logs, JSON, or session JSONL files) needs no parallel_plan: use read, grep, or find, or ctx_execute with language javascript when that tool is available. Do not write scripts to temp files or pipe heredocs into node or python through bash for this: the gates count those as file changes and block them.";
const WINDOWS_RULE =
	"On Windows, do not use ctx_execute with language shell or ctx_batch_execute: their shell processes hang.";
const GATE_ALTERNATIVE =
	"Read-only analysis needs no plan: use read/grep/find, or ctx_execute (language javascript) when available; a heredoc piped into node or python, or a redirect into a file, counts as a change.";
const BASH_GUARD_ALTERNATIVE =
	" For read-only data analysis, use read/grep/find, or ctx_execute (language javascript) when available, instead of a bash script.";

delete process.env.PI_TASK_DEPTH;
delete process.env.XIEGENT_PARALLEL_GATE;
const { default: xiegentGate } = await import(pathToFileURL(INDEX_PATH).href);
const { bashWriteViolation } = await import(
	pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "reads", "bash-guard.ts")).href
);
const { gateToolCall, emptyGateState, bashChangeHint } = await import(
	pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "gate.ts")).href
);

const NO_PLAN_REASON =
	"Call parallel_plan first: list the parts of this work, the role and files of each, and which can run at the same time. " + GATE_ALTERNATIVE;
const hintSuffix = (names) =>
	` This command counts as a change because of: ${names}. If it only reads, run each read as its own command without those parts, or use ctx_execute.`;
const bashNoPlan = (command) => gateToolCall("bash", { command }, emptyGateState(), CWD);

const CWD = path.resolve("/repo");

/** Wires the gate on a fake pi; `prompt` runs the real before_agent_start handler. */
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
	assert.equal(handlers.before_agent_start?.length, 1);
	assert.equal(handlers.tool_call?.length, 1);
	let n = 0;
	return {
		guidelines: (prompt) => {
			const systemPromptOptions = { promptGuidelines: [] };
			handlers.before_agent_start[0]({ prompt, systemPromptOptions });
			return systemPromptOptions.promptGuidelines;
		},
		call: (toolName, input) => handlers.tool_call[0]({ toolName, input, toolCallId: `c${++n}` }, { cwd: CWD }),
	};
}

// --- 1. the static guideline ---

test("before_agent_start adds the read-only analysis rule, byte-identical every turn", () => {
	const g = wire();
	const first = g.guidelines("세션 JSONL 로그를 집계해서 시간대별 호출 수를 세줘");
	assert.ok(
		first.includes(READ_ONLY_RULE),
		`guidelines must contain the read-only rule exactly: ${JSON.stringify(first)}`,
	);
	assert.equal(
		first.includes(WINDOWS_RULE),
		process.platform === "win32",
		`the Windows rule must appear only on win32 (platform ${process.platform})`,
	);
	assert.ok(
		first.some((s) => s.includes("A force push, commit --amend, or branch deletion is always blocked")),
		"existing rules stay",
	);

	const second = g.guidelines("src/a.ts의 x를 y로 바꿔줘");
	assert.equal(second.join("\n"), first.join("\n"), "guidelines must be byte-identical on the next turn");
});

// --- 2. the parallel-gate block reason ---

test("a mutating bash call without a plan names the read-only alternative", () => {
	const g = wire();
	const v = g.call("bash", { command: "node - <<'EOF'\nconsole.log(1)\nEOF" });
	assert.equal(v?.block, true, "a heredoc into node must be blocked without a plan");
	assert.match(v.reason, /^\[parallel-gate] /);
	assert.ok(v.reason.includes("Call parallel_plan first"), v.reason);
	assert.ok(v.reason.includes(GATE_ALTERNATIVE), `reason must name the read-only alternative: ${v.reason}`);
});

// --- 2b. the no-plan bash block names what made it a change (wording only) ---

test("variable assignment is named in the no-plan bash block", () => {
	const v = bashNoPlan("F=src/a.ts; grep -n foo $F");
	assert.equal(v?.block, true, "still blocked without a plan");
	assert.equal(v.reason, NO_PLAN_REASON + hintSuffix("variable assignment"));
});

test("xargs is named and a quoted * is not a glob", () => {
	const v = bashNoPlan('find . -name "*.ts" | xargs grep -n foo');
	assert.equal(v?.block, true, "still blocked without a plan");
	assert.equal(v.reason, NO_PLAN_REASON + hintSuffix("xargs"));
});

test("awk, an unquoted glob, git fetch and adb are each named", () => {
	const cases = [
		['awk "NR>=10 && NR<=20" a.ts', "awk"],
		['rg -l "x" ~/.pi/agent/*.json', "glob pattern"],
		["git fetch -q origin", "git fetch/pull"],
		["adb logcat -d | grep x", "adb"],
	];
	for (const [command, name] of cases) {
		const v = bashNoPlan(command);
		assert.equal(v?.block, true, `still blocked: ${command}`);
		assert.ok(v.reason.startsWith(NO_PLAN_REASON), v.reason);
		assert.ok(v.reason.includes(`because of: ${name}.`), `${command} -> ${v.reason}`);
		assert.ok(!v.reason.includes(command), "the command text itself must not be echoed");
	}
});

test("commands with no listed part keep the byte-identical reason", () => {
	for (const command of ["rm a.txt", "npm install"]) {
		const v = bashNoPlan(command);
		assert.equal(v?.block, true, `still blocked: ${command}`);
		assert.equal(v.reason, NO_PLAN_REASON, command);
	}
	// Non-bash blocks never get the hint.
	const edit = gateToolCall("edit", { path: "src/a.ts" }, emptyGateState(), CWD);
	assert.equal(edit?.block, true);
	assert.equal(edit.reason, NO_PLAN_REASON);
});

test("the hint never throws on empty, long or non-string input", () => {
	assert.equal(bashNoPlan(""), undefined, "an empty command stays read-only");
	assert.equal(bashChangeHint(""), "");
	assert.equal(bashChangeHint(undefined), "");
	assert.equal(typeof bashChangeHint("x".repeat(100_000)), "string");
	assert.ok(bashChangeHint("*".repeat(100_000)).includes("glob pattern"));
});

// --- 3. the bash write guard reason ---

test("bash-guard's heredoc-into-node block names the read-only alternative", () => {
	const reason = bashWriteViolation("node <<EOF\nfs.writeFileSync('lib/a.ts','x')\nEOF");
	assert.equal(typeof reason, "string", "the heredoc write must be blocked");
	assert.ok(reason.includes("Do not modify source files through bash ("), reason);
	assert.ok(reason.includes("Use the edit tool"), reason);
	assert.ok(reason.endsWith(BASH_GUARD_ALTERNATIVE), `reason must end with the alternative: ${reason}`);
});
