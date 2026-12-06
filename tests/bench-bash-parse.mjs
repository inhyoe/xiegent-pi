// Stage 0 of docs/specs/2026-11-22-bash-analysis-unify-design.md (R1, S1): how often, and for how long,
// one bash tool call makes the five guard extensions call parseBash. Nothing under extensions/ is
// changed: a loader hook wraps the parseBash export, and the commands are the corpora the two
// differential tests judge. The result decides whether stage 2 (a shared parse cache) is worth building.
//
// Run: node --import ./tests/hermetic-env.mjs tests/bench-bash-parse.mjs [limit]
//   limit: measure only the first N commands of the union (a smoke run; the verdict needs the full run).
// Output: one JSON object on stdout, a short table on stderr. No command text is ever printed.
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import os from "node:os";
import path from "node:path";

const WARMUP = 100;
// Stage 2 thresholds, as fixed (as estimates) in section 3.1 of the design.
const THRESHOLD = { callsP50: 6, duplicateRatio: 0.5, sharePct: 20, msP99: 2.0, msSum: 1000 };

const probe = { active: false, calls: 0, ms: 0, seen: new Map() };
globalThis[Symbol.for("xiegent.bench.parse-bash-probe")] = probe;

// The fixed profile: a lead session (no task depth) with every guard on.
for (const key of ["PI_TASK_DEPTH", "XIEGENT_PARALLEL_GATE", "XIEGENT_BASH_WRITE_GUARD", "XIEGENT_GUARDRAILS", "XIEGENT_LONGCALL", "XIEGENT_FULL_TEST_GUARD"]) {
	delete process.env[key];
}

// Before anything under extensions/ is imported, so every consumer gets the wrapped parseBash.
register("./helpers/parse-bash-probe-loader.mjs", import.meta.url);

const { default: xiegentGate } = await import("../extensions/xiegent-guard/gate/index.ts");
const { default: xiegentReads } = await import("../extensions/xiegent-guard/reads/index.ts");
const { default: xiegentGuardrails } = await import("../extensions/xiegent-guard/guardrails/index.ts");
const { default: xiegentLongcall } = await import("../extensions/xiegent-guard/longcall/index.ts");
const { registerChildGuards } = await import("../extensions/xiegent-task/child-guards.ts");
const { __benchBuildCorpus: gateCorpus } = await import("./gate-diff.test.mjs");
const { __benchBuildCorpus: bashGuardCorpus } = await import("./bash-guard-diff.test.mjs");

/** A stand-in for pi's extension API: keeps the handlers, ignores everything else an extension registers. */
function register_(factory) {
	const handlers = {};
	const pi = new Proxy(
		{},
		{
			get: (_target, key) =>
				key === "on"
					? (event, fn) => {
							(handlers[event] ??= []).push(fn);
						}
					: () => undefined,
		},
	);
	factory(pi);
	return handlers;
}

const anything = () => new Proxy({}, { get: () => () => undefined });
const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-bench-parse-")));
process.on("exit", () => {
	try {
		fs.rmSync(cwd, { recursive: true, force: true });
	} catch {
		/* a leftover empty temp dir is harmless */
	}
});
const ctx = { cwd, hasUI: false, ui: anything(), sessionManager: new Proxy({ getBranch: () => [] }, { get: (target, key) => (key in target ? target[key] : () => undefined) }) };

const CHILD_ENV = { PI_TASK_GIT_WRITE: "", XIEGENT_FULL_TEST_GUARD: "" };
const guardrailsReadOnly = register_(xiegentGuardrails);
const PROFILES = [
	{ name: "gate", main: true, handlers: register_(xiegentGate) },
	{ name: "reads", main: true, handlers: register_(xiegentReads) },
	{ name: "guardrails", main: true, handlers: register_(xiegentGuardrails) },
	{ name: "longcall", main: true, handlers: register_(xiegentLongcall) },
	{ name: "child-worker", main: true, handlers: register_((pi) => registerChildGuards(pi, { ...CHILD_ENV, PI_TASK_BASH_ALLOW: "" })) },
	{ name: "guardrails-readonly", main: false, handlers: guardrailsReadOnly },
	{ name: "child-readonly", main: false, handlers: register_((pi) => registerChildGuards(pi, { ...CHILD_ENV, PI_TASK_BASH_ALLOW: "git status,git diff,rg,ls,cat" })) },
];
const registeredHandlers = Object.fromEntries(PROFILES.map((p) => [p.name, p.handlers.tool_call?.length ?? 0]));
for (const [name, count] of Object.entries(registeredHandlers)) assert.ok(count >= 1, `${name} registered no tool_call handler`);

let callSeq = 0;
/** One bash tool call through one extension's tool_call handlers; within the extension a block ends the call, as in pi. */
async function runOne(profile, command) {
	probe.calls = 0;
	probe.ms = 0;
	probe.seen = new Map();
	let errors = 0;
	const id = `bench-${++callSeq}`;
	probe.active = true;
	const started = performance.now();
	for (const handler of profile.handlers.tool_call) {
		try {
			const res = await handler({ toolName: "bash", toolCallId: id, input: { command } }, ctx);
			if (res?.block) break;
		} catch {
			errors++;
		}
	}
	const wall = performance.now() - started;
	probe.active = false;
	return { calls: probe.calls, ms: probe.ms, wall, seen: probe.seen, errors };
}

// ---- corpora ----------------------------------------------------------------------------------------
const gateCommands = gateCorpus();
const bashGuardCommands = bashGuardCorpus();
const inGate = new Set(gateCommands);
const inBashGuard = new Set(bashGuardCommands);
let union = [...new Set([...gateCommands, ...bashGuardCommands])];
const limit = process.argv[2] === undefined ? undefined : Number(process.argv[2]);
if (limit !== undefined) {
	assert.ok(Number.isInteger(limit) && limit > 0, "limit must be a positive integer");
	union = union.slice(0, limit);
}

// ---- measure ----------------------------------------------------------------------------------------
const rows = Object.fromEntries([...PROFILES.map((p) => p.name), "main5"].map((name) => [name, { calls: [], ms: [], wall: [], repeats: [] }]));
const everSeen = Object.fromEntries(Object.keys(rows).map((name) => [name, new Set()]));
let errors = 0;
const record = (name, calls, ms, wall, strings) => {
	rows[name].calls.push(calls);
	rows[name].ms.push(ms);
	rows[name].wall.push(wall);
	rows[name].repeats.push(calls - strings.size);
	for (const s of strings) everSeen[name].add(s);
};

const mainProfiles = PROFILES.filter((p) => p.main);
const auxProfiles = PROFILES.filter((p) => !p.main);
for (const command of union.slice(0, WARMUP)) for (const profile of mainProfiles) await runOne(profile, command);
for (const command of union) {
	const all = new Set();
	let calls = 0;
	let ms = 0;
	let wall = 0;
	for (const profile of mainProfiles) {
		const r = await runOne(profile, command);
		errors += r.errors;
		record(profile.name, r.calls, r.ms, r.wall, new Set(r.seen.keys()));
		for (const s of r.seen.keys()) all.add(s);
		calls += r.calls;
		ms += r.ms;
		wall += r.wall;
	}
	record("main5", calls, ms, wall, all);
}

// The auxiliary profiles run after the main pass: read-only mode is published process-wide.
for (const handler of guardrailsReadOnly.input ?? []) await handler({ source: "interactive", text: "read-only mode" }, ctx);
for (const command of union.slice(0, WARMUP)) for (const profile of auxProfiles) await runOne(profile, command);
for (const command of union) {
	for (const profile of auxProfiles) {
		const r = await runOne(profile, command);
		errors += r.errors;
		record(profile.name, r.calls, r.ms, r.wall, new Set(r.seen.keys()));
	}
}
for (const handler of guardrailsReadOnly.input ?? []) await handler({ source: "interactive", text: "read-only mode off" }, ctx);

// ---- aggregate --------------------------------------------------------------------------------------
const round = (n, digits = 3) => Number(n.toFixed(digits));
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
function quantile(xs, q) {
	if (xs.length === 0) return 0;
	const sorted = [...xs].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}
function stats(name, keep) {
	const pick = (xs) => xs.filter((_, i) => keep(i));
	const calls = pick(rows[name].calls);
	const ms = pick(rows[name].ms);
	const wall = sum(pick(rows[name].wall));
	const totalCalls = sum(calls);
	return {
		commands: calls.length,
		calls: { min: calls.length ? Math.min(...calls) : 0, p50: quantile(calls, 0.5), p99: quantile(calls, 0.99), max: calls.length ? Math.max(...calls) : 0, mean: round(calls.length ? totalCalls / calls.length : 0) },
		ms: { p50: round(quantile(ms, 0.5), 4), p99: round(quantile(ms, 0.99), 4), sum: round(sum(ms), 1) },
		wallMs: round(wall, 1),
		sharePct: round(wall > 0 ? (100 * sum(ms)) / wall : 0, 1),
		// Calls that parsed a string this same tool call had already parsed, over all calls.
		duplicateRatio: round(totalCalls > 0 ? sum(pick(rows[name].repeats)) / totalCalls : 0),
	};
}
const VIEWS = { union: () => true, gateDiff: (i) => inGate.has(union[i]), bashGuardDiff: (i) => inBashGuard.has(union[i]) };
const views = Object.fromEntries(Object.entries(VIEWS).map(([view, keep]) => [view, Object.fromEntries(Object.keys(rows).map((name) => [name, stats(name, keep)]))]));
for (const name of Object.keys(rows)) {
	const total = sum(rows[name].calls);
	// Over the whole run: calls whose string had been parsed before by this profile, in any tool call.
	views.union[name].corpusDuplicateRatio = round(total > 0 ? 1 - everSeen[name].size / total : 0);
}

const main5 = views.union.main5;
assert.ok(main5.calls.max > 0, "the probe saw no parseBash call: the loader hook is not in effect");
const callsOrRepeats = main5.calls.p50 >= THRESHOLD.callsP50 || main5.duplicateRatio >= THRESHOLD.duplicateRatio;
const costly = main5.sharePct >= THRESHOLD.sharePct || main5.ms.p99 >= THRESHOLD.msP99 || main5.ms.sum >= THRESHOLD.msSum;
const result = {
	node: process.version,
	platform: process.platform,
	partial: limit !== undefined,
	corpus: { gateDiff: gateCommands.length, bashGuardDiff: bashGuardCommands.length, union: union.length, warmup: Math.min(WARMUP, union.length) },
	registeredHandlers,
	notes: [
		"main5 adds up gate, reads, guardrails (read-only mode off), longcall and child-worker for the same command, each run in full even when another one blocks: an upper bound for one bash call",
		"wallMs is the time inside the tool_call handlers only",
	],
	handlerErrors: errors,
	threshold: THRESHOLD,
	thresholdParts: { callsOrRepeats, costly },
	meetsStage2Threshold: callsOrRepeats && costly,
	views,
};
const output = JSON.stringify(result, null, 1);
// R1.3: no command text in the output. Short commands are skipped: "ls" is inside ordinary words.
for (const command of union) assert.ok(command.length < 16 || !output.includes(command), "a corpus command leaked into the output");

console.log(output);
const cell = (v, w) => String(v).padStart(w);
console.error(`# ${union.length} commands (gate-diff ${gateCommands.length}, bash-guard-diff ${bashGuardCommands.length})${limit === undefined ? "" : " PARTIAL RUN"}`);
console.error(`# ${"profile".padEnd(20)}${cell("calls p50", 10)}${cell("p99", 6)}${cell("max", 6)}${cell("mean", 8)}${cell("ms p50", 9)}${cell("ms p99", 9)}${cell("ms sum", 10)}${cell("share%", 8)}${cell("dup", 7)}`);
for (const [name, s] of Object.entries(views.union)) {
	console.error(`# ${name.padEnd(20)}${cell(s.calls.p50, 10)}${cell(s.calls.p99, 6)}${cell(s.calls.max, 6)}${cell(s.calls.mean, 8)}${cell(s.ms.p50, 9)}${cell(s.ms.p99, 9)}${cell(s.ms.sum, 10)}${cell(s.sharePct, 8)}${cell(s.duplicateRatio, 7)}`);
}
console.error(`# meetsStage2Threshold: ${result.meetsStage2Threshold} (calls or repeats: ${callsOrRepeats}, costly: ${costly})`);
