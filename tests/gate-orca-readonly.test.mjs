// Read-only Orca commands (orchestration check/brief/worker-read/inbox,
// terminal read/list/show) pass the plan gate; every other orca form,
// unknown flag, missing value or run-time-built word stays plan-gated.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CWD = path.resolve("/repo");
const { gateToolCall, emptyGateState, isReadOnlyBash } = await import(
	pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "gate.ts")).href
);

const NO_PLAN_REASON =
	"Call parallel_plan first: list the parts of this work, the role and files of each, and which can run at the same time. " +
	"Read-only analysis needs no plan: use read/grep/find, or ctx_execute (language javascript) when available; a heredoc piped into node or python, or a redirect into a file, counts as a change.";

const ALLOWED = [
	"orca orchestration check --peek",
	"orca orchestration check --all --terminal term_y 2>&1 | head -20",
	"orca orchestration check --terminal term_x --unread --peek --all --types a,b --format --wait --timeout-ms 5000 --full --json",
	"orca orchestration check --peek --terminal=term_x --run=r1 --timeout-ms=100",
	"orca orchestration check --help",
	"orca orchestration brief --dispatch d1 --full --json",
	"orca orchestration worker-read --dispatch d1 --source s --cursor 3 --limit 10 --full --json",
	"orca orchestration inbox --limit 5 --terminal t --run r --full --json",
	"orca terminal read --terminal term_x --cursor 4 --limit 50 --screen --json",
	"orca terminal list --worktree w --limit 3 --include-visual-layouts --json",
	"orca terminal show --terminal term_x --json",
	"orca terminal show --help",
];

const DENIED = [
	"orca orchestration check; touch f",
	"orca orchestration check > out.txt",
	'orca orchestration check --terminal "$T"',
	"orca orchestration check --terminal=$(cat f)",
	"orca orchestration check --terminal `cat f`",
	"orca orchestration check --terminal term_*",
	"ORCA_PAIRING_CODE=x orca orchestration check",
	"./orca orchestration check",
	"orca --json orchestration check",
	"orca orchestration check --format=x",
	"orca orchestration check --terminal",
	"orca orchestration check --ack b1",
	"orca orchestration check --pairing-code p",
	"orca orchestration check --environment e",
	"orca orchestration check extra",
	'orca orchestration check --terminal "" --json',
	"orca orchestration check --terminal --ack",
	"orca orchestration check --terminal --pairing-code=orca://x",
	"orca orchestration check --run --environment=x",
	"orca orchestration check --terminal=--ack",
	"orca orchestration check --terminal=",
	"orca constructor x",
	"orca __proto__ x",
	"orca terminal read --terminal a --terminal-x",
	"orca orchestration send --to x --subject y --body-file f",
	"orca terminal send --terminal t --text hi",
	"orca terminal wait --terminal t",
	"orca terminal create",
	"orca account list",
	"orca orchestration",
	"orca",
	// F2-F6: remote orca, assignment prefixes, unbounded --wait, --retry-request, consuming check without an own handle.
	"ssh h 'orca orchestration check --peek'",
	"LC_ALL=C orca orchestration check --peek",
	"orca orchestration check --peek --wait",
	"orca orchestration check --peek --retry-request r1",
	"orca orchestration check",
	"orca orchestration check --terminal term_x",
];

const OWN = { orcaOwnTerminal: "term_x" };

// Consuming checks (no --peek/--all) are read-only only for the caller's own mailbox.
const OWN_ALLOWED = [
	"orca orchestration check",
	"orca orchestration check --terminal term_x < /dev/null",
	"orca orchestration check --terminal term_x 2>&1 | tail -8",
	"orca orchestration check --terminal=term_x --json",
	"orca orchestration check --terminal term_x --wait --timeout-ms 5000",
];

const OWN_DENIED = [
	"orca orchestration check --terminal term_y",
	"orca orchestration check --terminal=term_xx",
	"orca orchestration check --terminal term_x --run r1",
	"orca orchestration check --run=r1",
	"orca orchestration check --terminal term_x --wait",
	"LC_ALL=C orca orchestration check",
	"ssh h 'orca orchestration check'",
];

for (const c of [
	"<<<orca touch terminal list",
	"<orca touch terminal list",
	"orca orchestration check --terminal term_x --terminal term_y",
	"orca orchestration check --terminal term_x --terminal=term_y",
	"orca terminal list --limit=3 --limit 4",
	"orca terminal list --json --json",
	"orca terminal show --help --help",
	"orca terminal list < data",
	"orca terminal list <>/dev/null",
	"orca terminal list <<< input",
	"orca terminal list <<'EOF'\nbody\nEOF",
	"orca orchestration check --terminal 'term_x'1>/dev/null",
	"orca orchestration check --terminal # --peek",
]) {
	test(`ambiguous or redirected orca invocation stays gated: ${JSON.stringify(c)}`, () => {
		assert.equal(isReadOnlyBash(c, OWN), false);
	});
}

test("a consuming check is read-only only for the own terminal", () => {
	for (const c of OWN_ALLOWED) assert.equal(isReadOnlyBash(c, OWN), true, c);
	for (const c of OWN_DENIED) assert.equal(isReadOnlyBash(c, OWN), false, c);
	for (const c of OWN_ALLOWED) assert.equal(isReadOnlyBash(c), false, c);
	for (const c of OWN_ALLOWED) assert.equal(isReadOnlyBash(c, { orcaOwnTerminal: "" }), false, c);
});

test("read-only orca forms are read-only", () => {
	for (const c of ALLOWED) assert.equal(isReadOnlyBash(c), true, c);
});

test("acting, unknown or non-static orca forms are not read-only", () => {
	for (const c of DENIED) assert.equal(isReadOnlyBash(c), false, c);
});

test("gateToolCall without a plan lets orca check through and blocks orca send", () => {
	const own = "orca orchestration check --terminal term_x";
	assert.equal(gateToolCall("bash", { command: own }, emptyGateState(), CWD, OWN), undefined);
	assert.equal(gateToolCall("bash", { command: own }, emptyGateState(), CWD)?.block, true);
	assert.equal(gateToolCall("bash", { command: "orca orchestration check --peek --terminal term_y" }, emptyGateState(), CWD), undefined);
	const v = gateToolCall("bash", { command: "orca orchestration send --to x --subject y --body-file f" }, emptyGateState(), CWD);
	assert.equal(v?.block, true);
	assert.equal(v.reason, NO_PLAN_REASON);
});
