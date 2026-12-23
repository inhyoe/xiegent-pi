// Neon's agy twin (owner request 2026-12-22): when native Neon (google-ai-ultra) is out of allowance or fails to start, the same
// Neon runs through the headless Antigravity CLI before another company's model takes the work.
// No model is called: children are fakes, the fake agy is a node script.
import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { AGY_NO_VERDICT, AGY_REVIEW_NO_COMMANDS, runAgyChild } from "../extensions/xiegent-task/agy-child.ts";
import { computeAgyWriteKey } from "../extensions/xiegent-task/agy-write-policy.ts";
import { createChildState, createSlots } from "../extensions/xiegent-task/child-run.ts";
import taskExtension from "../extensions/xiegent-task/index.ts";
import { createRetrier, limitKind } from "../extensions/xiegent-task/retry.ts";
import { mergeRoleTableOverlay, pickReviewModel, pickRoleModel, reviewerTurnState } from "../extensions/xiegent-task/role-routing.ts";
import { usageStart, USAGE_END } from "./fake-agy-usage.mjs";
import { tmpDir } from "./tmp.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TABLE_FILE = path.join(ROOT, "config", "role-model-table.json");
const readConfig = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, "config", name), "utf8"));
const TABLE = readConfig("role-model-table.json");
const TWIN_ID = "agy-gemini-4-neon";
const NEON = "google-ai-ultra/gemini-4-neon";
const TWIN_WRITE = "agy/gemini-4-neon-medium";
const TWIN_REVIEW = "agy/gemini-4-neon-xhigh";
const SOL = "openai-codex/gpt-6.2-sol";
const ASTRA = "openai-codex/gpt-6.3-astra";
const OPUS = "anthropic/claude-opus-5-6";
const SONNET = "anthropic/claude-sonnet-5-6";
const DEEPSEEK = "commandcode/deepseek/deepseek-v4.1-flash-fast";
// Both texts are real task-log errors of the native provider.
const E_ALLOWANCE = "429 You've reached your monthly Google AI Ultra allowance in third-party apps...";
const E_SIGN_IN = "OAuth refresh failed for google-ai-ultra: Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.";

const why = (reasons) => (ref) => reasons[ref];
const models = (r) => (r.ok ? r.candidates.map((c) => c.model) : r.reason);
const withoutTwin = () => {
	const t = structuredClone(TABLE);
	delete t.models[TWIN_ID];
	return t;
};
/** One coding pick on rotation turn `turn` (0: Sol's slot, 1: Neon's). */
const pick = (turn, reasons = {}, over = {}) => {
	globalThis[Symbol.for("xiegent.roleTurn.v1")] = { [over.role ?? "backend"]: turn };
	return pickRoleModel({ table: TABLE, role: "backend", check: why(reasons), agyWriteAllow: [TWIN_ID], ...over });
};
/** One reviewer or verifier pick on reviewer turn `turn`. */
const review = (turn, reasons = {}, over = {}) => {
	reviewerTurnState().next = turn;
	return pickReviewModel({ table: TABLE, role: "reviewer", implModel: SONNET, check: why(reasons), ...over });
};

// ---- R1

test("R1: the shipped table has Neon's agy twin as a model of its own, in no role's list", () => {
	assert.deepEqual(TABLE.models[TWIN_ID], {
		label: "Neon (agy)",
		company: "google",
		cli: "agy",
		canonicalModel: "gemini-4-neon",
		pi: { ref: "agy/gemini-4-neon", canEdit: true, effortByUse: { write: "medium", review: "xhigh", default: "xhigh" } },
	});
	for (const [role, e] of Object.entries(TABLE.roles)) assert.ok(![...e.hard, ...e.other, ...Object.keys(e.rotation ?? {})].includes(TWIN_ID), role);
});

// ---- R2

test("R2: the twin follows Neon directly behind it, on Neon's turn and on Sol's", () => {
	assert.deepEqual(models(pick(1)), [NEON, TWIN_WRITE, SOL, SONNET]);
	assert.deepEqual(models(pick(0)), [SOL, NEON, TWIN_WRITE, SONNET]);
});

test("R2: while Neon rests the twin takes its slot, so Sol:Neon stays 1:1; not admitted, resting or missing keeps Sol", () => {
	const rest = { [NEON]: "limit-rest" };
	globalThis[Symbol.for("xiegent.roleTurn.v1")] = { backend: 0 };
	const turns = [0, 1, 2, 3].map(() => pickRoleModel({ table: TABLE, role: "backend", check: why(rest), agyWriteAllow: [TWIN_ID] }));
	assert.deepEqual(turns.map((r) => r.model), [SOL, TWIN_WRITE, SOL, TWIN_WRITE]);
	assert.equal(turns[1].modelId, TWIN_ID);
	assert.deepEqual(models(turns[1]), [TWIN_WRITE, SOL, SONNET]);
	for (const [name, r] of [
		["no file scope", pick(1, rest, { agyWriteAllow: null })],
		["empty pass list", pick(1, rest, { agyWriteAllow: [] })],
		["twin resting", pick(1, { ...rest, [TWIN_WRITE]: "limit-rest" })],
		["twin not in the table", pick(1, rest, { table: withoutTwin() })],
	]) {
		assert.deepEqual(models(r), [SOL, SONNET], name);
		assert.match(r.line, /; turn 1\/1$/, name);
	}
});

test("R2: a non-limit skip of Neon never inserts the twin (BM1-4b contract), a limit rest does", () => {
	for (const reason of ["no-login", "unknown-model"]) assert.deepEqual(models(pick(1, { [NEON]: reason })), [SOL, SONNET], reason);
	assert.deepEqual(models(pick(0, { [NEON]: "limit-rest" })), [SOL, TWIN_WRITE, SONNET]);
	const throws = pickRoleModel({ table: TABLE, role: "backend", agyWriteAllow: [TWIN_ID], check: (ref) => { if (ref === NEON) throw new Error("x"); return undefined; } });
	assert.deepEqual(models(throws), [SOL, SONNET]);
});

test("R2: a role without a rotation reaches the twin only behind Neon", () => {
	assert.deepEqual(models(pick(0, {}, { role: "frontend" })), [SONNET, NEON, TWIN_WRITE]);
	const r = pick(0, { [SONNET]: "limit-rest", [NEON]: "limit-rest" }, { role: "frontend" });
	assert.deepEqual(models(r), [TWIN_WRITE]);
	assert.deepEqual(r.skipped.map((s) => s.reason), ["limit-rest", "limit-rest"]);
	assert.equal(pick(0, { [SONNET]: "limit-rest", [NEON]: "no-login" }, { role: "frontend" }).ok, false);
});

// ---- R3

test("R3: the reviewer rotation keeps the twin directly behind Neon and gives it Neon's slot while Neon rests", () => {
	assert.deepEqual(models(review(0)), [ASTRA, NEON, TWIN_REVIEW, OPUS]);
	assert.deepEqual(models(review(1)), [NEON, TWIN_REVIEW, ASTRA, OPUS]);
	const rest = review(1, { [NEON]: "limit-rest" });
	assert.deepEqual(models(rest), [TWIN_REVIEW, ASTRA, OPUS]);
	assert.match(rest.line, /turn 2\/2/);
	assert.equal(rest.candidates[0].company, "google");
	assert.deepEqual(models(review(1, { [NEON]: "no-login" })), [ASTRA, OPUS]);
	assert.deepEqual(models(review(1, { [NEON]: "limit-rest", [TWIN_REVIEW]: "limit-rest" })), [ASTRA, OPUS]);
	assert.deepEqual(models(review(1, { [NEON]: "limit-rest" }, { table: withoutTwin() })), [ASTRA, OPUS]);
});

test("R3: the same without a rotation, and with the owner's rotationOrder that leaves Neon out", () => {
	const flat = structuredClone(TABLE);
	delete flat.roles.reviewer.rotation;
	assert.deepEqual(models(review(0, {}, { table: flat })), [ASTRA, NEON, TWIN_REVIEW, OPUS]);
	assert.deepEqual(models(review(0, { [NEON]: "limit-rest" }, { table: flat })), [ASTRA, TWIN_REVIEW, OPUS]);
	const owner = mergeRoleTableOverlay(TABLE, { roles: { reviewer: { rotationOrder: [["gpt-6.3-astra", 1], ["claude-opus-5-6", 2]] } } });
	assert.deepEqual(models(review(0, {}, { table: owner })), [ASTRA, NEON, TWIN_REVIEW, OPUS]);
	const noNeon = structuredClone(TABLE);
	for (const stage of ["hard", "other"]) noNeon.roles.reviewer[stage] = ["claude-opus-5-6", "gpt-6.3-astra"];
	assert.deepEqual(models(review(0, {}, { table: noNeon })), [ASTRA, OPUS], "a list without Neon has no twin");
});

test("R3: a Neon implementation never gets the twin; another Google implementation gets it as low, like Neon", () => {
	for (const implModel of [NEON, TWIN_WRITE, "gemini-4-neon", TWIN_ID]) assert.deepEqual(models(review(0, {}, { implModel })), [OPUS, ASTRA], implModel);
	const google = review(0, {}, { implModel: "google-ai-ultra/gemini-4-hydrogen" });
	assert.deepEqual(google.candidates.map((c) => [c.model, c.low === true]), [[OPUS, false], [ASTRA, false], [NEON, true], [TWIN_REVIEW, true]]);
});

test("R3: the verifier takes the twin directly behind Neon, in its place while it rests, never next to a Neon reviewer", () => {
	const verify = (reviewerModel, reasons) => review(0, reasons, { role: "verifier", reviewerModel });
	assert.deepEqual(models(verify(ASTRA)), [NEON, TWIN_REVIEW, OPUS]);
	assert.deepEqual(models(verify(ASTRA, { [NEON]: "limit-rest" })), [TWIN_REVIEW, OPUS]);
	assert.deepEqual(models(verify(ASTRA, { [NEON]: "no-login" })), [OPUS]);
	assert.deepEqual(models(verify(TWIN_REVIEW)), [ASTRA, OPUS]);
	const low = verify(NEON, { [ASTRA]: "limit-rest" });
	assert.deepEqual(models(low), [OPUS]);
	const openai = pickReviewModel({ table: TABLE, role: "verifier", implModel: SOL, reviewerModel: NEON, check: () => undefined });
	assert.ok(!models(openai).includes(TWIN_REVIEW));
});

// ---- R4

/** A fake agy that answers /usage with full groups and any other run with a PASS; it logs argv, cwd and stdin. */
function fakeAgy(response = "PASS\nVerified the change") {
	const dir = tmpDir("xg-neon-twin-agy-");
	const bin = path.join(dir, "fake-agy.mjs");
	const log = path.join(dir, "runs.jsonl");
	fs.writeFileSync(
		bin,
		`import fs from "node:fs";
${usageStart(path.join(dir, "usage.json"))}
let input = "";
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
	fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin: input }) + "\\n");
	const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
	out({ event: "init", conversation_id: "c1", init: { cwd: process.cwd(), tools: ["view_file"], permission_mode: "request-review" } });
	out({ event: "result", result: { status: "SUCCESS", response: ${JSON.stringify(response)}, duration_seconds: 1, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 } } });
});
${USAGE_END}
`,
	);
	return { bin, runs: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

test("R4: a final_review reviewer never gets the agy twin after native Neon's limit; an ordinary reviewer does", async (t) => {
	const cwd = tmpDir("xg-neon-twin-repo-");
	const git = (...args) => execFileSync("git", args, { cwd, windowsHide: true, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("commit", "--allow-empty", "-qm", "fixture");
	const saved = { review: process.env.XIEGENT_END_REVIEW, agy: process.env.XIEGENT_AGY_BIN };
	const restore = (name, value) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
	process.env.XIEGENT_END_REVIEW = "on";
	t.after(() => { restore("XIEGENT_END_REVIEW", saved.review); restore("XIEGENT_AGY_BIN", saved.agy); });
	/** Only native Neon has a login and answers with the allowance error. */
	const run = async (item) => {
		const fake = fakeAgy();
		process.env.XIEGENT_AGY_BIN = fake.bin;
		const pluginDir = path.dirname(fake.bin);
		fs.mkdirSync(path.join(pluginDir, "hooks"));
		fs.writeFileSync(path.join(pluginDir, "hooks.json"), "{}");
		const deps = { pluginDir, resolveBin: () => ({ command: process.execPath, prefix: [fake.bin], bin: fake.bin }), runVersion: () => "1.6.1", platform: () => ({ os: "win32", arch: "x64", build: "26100.10251" }) };
		const handlers = {}, messages = [], logs = [], started = [];
		let tool;
		const ctx = {
			cwd, hasUI: true, mode: "tui", model: { provider: "p", id: "m" }, ui: { notify() {}, setWidget() {} },
			modelRegistry: { find: (provider, id) => ({ provider, id }), hasConfiguredAuth: (m) => m.provider === "google-ai-ultra", isUsingOAuth: () => true },
		};
		taskExtension(
			{ on: (n, cb) => { (handlers[n] ??= []).push(cb); }, registerTool: (x) => { if (x.name === "task") tool = x; }, registerCommand() {}, registerMessageRenderer() {}, sendMessage: (m) => { messages.push(m); } },
			{
				autoReview: false,
				codegraphOpts: { pathDirs: [], log() {} },
				agyWritePolicy: { list: { version: 1, entries: [computeAgyWriteKey(deps)] }, deps },
				agyCloneRoot: path.join(pluginDir, "clones"),
				roleRouting: { env: {}, tablePath: TABLE_FILE, shippedConfigPath: path.join(ROOT, "config", "xiegent-task.json"), log: (l) => logs.push(l) },
				spawnFn: (command, args, opts) => {
					if (args.includes("--input-format")) return spawn(command, args, opts); // the agy child
					started.push(args[args.indexOf("--model") + 1]);
					const message = { role: "assistant", content: [], stopReason: "error", errorMessage: E_ALLOWANCE };
					const code = `process.stdin.once("data", () => { for (const type of ["turn_start", "message_end", "agent_end", "agent_settled"]) console.log(JSON.stringify({ type, message: ${JSON.stringify(message)} })); });`;
					return spawn(process.execPath, ["-e", code], opts);
				},
			},
		);
		try {
			const res = await tool.execute("call", { description: "review changes", prompt: "Review all changes", subagent_type: "reviewer", impl_model: SONNET, single_reason: "one reviewer must see the whole change", ...item }, undefined, undefined, ctx);
			const id = res.details.background[0];
			for (const end = Date.now() + 20_000; !messages.some((m) => m.customType === "xiegent-task:completion" && m.details.tasks.some((x) => x.id === id)); ) {
				if (Date.now() > end) assert.fail(`no completion for ${id}`);
				await new Promise((r) => setTimeout(r, 20));
			}
		} finally {
			for (const cb of handlers.session_shutdown ?? []) await cb({ reason: "exit" }, ctx);
		}
		return { started, agy: fake.runs().length, log: logs.join("\n") };
	};
	const ordinary = await run({});
	assert.deepEqual([ordinary.started, ordinary.agy], [[NEON], 1], ordinary.log);
	const final = await run({ final_review: true });
	assert.deepEqual([final.started, final.agy], [[NEON], 0], final.log);
	assert.match(final.log, /skipped [^\n]*agy-gemini-4-neon: agy-final-review/);
	assert.doesNotMatch(ordinary.log, /agy-final-review/);

	// A table-only write fallback must receive explicit reads, even those absent from the resolved list.
	const write = { subagent_type: "backend", files: ["a.txt"], prompt: "Edit a.txt.", impl_model: undefined };
	const ready = await run(write);
	assert.deepEqual([ready.started, ready.agy], [[NEON], 1], ready.log);
	const missing = await run({ ...write, mustRead: ["missing-doc.md"] });
	assert.deepEqual([missing.started, missing.agy], [[NEON], 0], missing.log);

	// An owner's explicit mapping bypasses the role table, but cannot authorize a final agy reviewer.
	const config = path.join(process.env.PI_CODING_AGENT_DIR, "xiegent-task.json");
	fs.mkdirSync(path.dirname(config), { recursive: true });
	t.after(() => fs.rmSync(config, { force: true }));
	for (const [model, fallback] of [[NEON, [TWIN_REVIEW]], [TWIN_REVIEW, [NEON]]]) {
		fs.writeFileSync(config, JSON.stringify({ agents: { reviewer: { model, fallback } } }));
		const mapped = await run({ final_review: true });
		assert.match(mapped.log, /overlay wins over the table/);
		assert.deepEqual([mapped.started, mapped.agy], [[NEON], 0], mapped.log);
	}
	fs.writeFileSync(config, JSON.stringify({ agents: { reviewer: { model: TWIN_REVIEW } } }));
	await assert.rejects(run({ final_review: true }), /final_review.*agy/);
});

// ---- R5

/** Runs one child whose n-th attempt plays `script[n]`; returns the models tried and the final state. */
async function retry(route, script, over = {}, rests = new Map()) {
	const tried = [];
	const heads = { value: "h0" };
	const { runWithRetry } = createRetrier({
		runChild: async (spec, state) => {
			const step = script[tried.length] ?? {};
			tried.push(spec.model);
			state.usage.toolCalls += step.tools ?? 0;
			if (step.commit) heads.value = `h${tried.length}`;
			return Object.assign(state, step.error ? { status: "error", error: step.error, limit: limitKind(step.error) } : { status: "completed", output: "done" });
		},
		rests,
		maskModel: (m) => m,
		headOf: () => heads.value,
		isModelKnown: (m) => m !== "missing/unknown",
	});
	const target = over.target ?? "agent:backend";
	const spec = { target, prompt: "do it", tools: ["read", "edit", "bash"], files: ["src/a.ts"], cwd: "/work", model: route.model, limitRoute: { role: target.slice(6), candidates: route.candidates }, ...over };
	const state = await runWithRetry(spec, { status: "queued", target, items: [], output: "", usage: { toolCalls: 0 }, failures: 0 }, 1, 1, undefined, () => {});
	return { tried, state };
}

test("R5: before any edit both real Neon errors hand over to the agy twin", async () => {
	assert.equal(limitKind(E_ALLOWANCE), "quota");
	assert.equal(limitKind(E_SIGN_IN), undefined);
	for (const error of [E_ALLOWANCE, E_SIGN_IN]) {
		const r = await retry(pick(1), [{ error }]);
		assert.deepEqual(r.tried, [NEON, TWIN_WRITE], error);
		assert.equal(r.state.status, "completed");
	}
});

test("R5: after possible edits the agy write twin is skipped, also when a later attempt fails before editing", async () => {
	const route = { model: NEON, candidates: [{ model: NEON, company: "google" }, { model: TWIN_WRITE, company: "google" }, { model: SOL, company: "openai" }] };
	assert.deepEqual((await retry(route, [{ error: E_ALLOWANCE, tools: 2 }])).tried, [NEON, SOL]);
	// Sol edits, then native Neon fails at once: the clone the twin would get still lacks Sol's edits.
	for (const error of [E_ALLOWANCE, E_SIGN_IN]) {
		const later = await retry({ model: SOL, candidates: [{ model: SOL, company: "openai" }, ...route.candidates.slice(0, 2), { model: SONNET, company: "anthropic" }] }, [{ error: E_ALLOWANCE, tools: 1 }, { error }]);
		assert.deepEqual(later.tried, [SOL, NEON, SONNET], error);
	}
});

test("R5: an agy reviewer reads the real repository and stays allowed; after a commit the twin runs only with no edits left open", async () => {
	const reviewRoute = { model: NEON, candidates: [{ model: NEON, company: "google" }, { model: TWIN_REVIEW, company: "google" }, { model: ASTRA, company: "openai" }] };
	assert.deepEqual((await retry(reviewRoute, [{ error: E_ALLOWANCE, tools: 2 }], { target: "agent:reviewer" })).tried, [NEON, TWIN_REVIEW]);
	const route = { model: NEON, candidates: [{ model: NEON, company: "google" }, { model: TWIN_WRITE, company: "google" }, { model: SOL, company: "openai" }] };
	assert.deepEqual((await retry(route, [{ error: E_ALLOWANCE, commit: true }])).tried, [NEON, TWIN_WRITE]);
	const open = await retry(route, [{ error: E_ALLOWANCE, commit: true, tools: 3 }]);
	assert.deepEqual(open.tried, [NEON], "neither the write twin nor another company");
	assert.match(open.state.error, /already made a commit/);
});

// ---- F1, F2: what follows a failed agy attempt, and the agy Claude twins

// Not a usage limit of the child (limitKind undefined), like a missing agy or any other agy error.
const E_USAGE_LOW = 'agy-usage-low: "Gemini Models" weekly window has 0.1 left (below 0.25)';
const E_NO_AGY = "agy not found";

for (const [name, first] of [["usage limit", E_ALLOWANCE], ["sign-in error", E_SIGN_IN]]) {
	test(`F1: Neon's ${name}, then a failed agy Neon, goes to the next table candidate Sol, not to the configured Sonnet`, async () => {
		for (const second of [E_USAGE_LOW, E_NO_AGY]) {
			assert.equal(limitKind(second), undefined);
			const r = await retry(pick(1), [{ error: first }, { error: second }], { fallback: [SONNET] });
			assert.deepEqual(r.tried, [NEON, TWIN_WRITE, SOL], second);
			assert.equal(r.state.status, "completed");
			assert.ok(r.state.items.some((i) => i.text === `attempt 2 failed (agy; switching to ${SOL}): ${second}`), JSON.stringify(r.state.items));
		}
	});
}

test("F1: with every later table candidate resting, a failed agy Neon goes to the configured fallback", async () => {
	const candidates = [{ model: NEON, company: "google" }, { model: TWIN_WRITE, company: "google" }, { model: SOL, company: "openai" }];
	const over = { fallback: [SONNET], limitRoute: { role: "backend", candidates, fallback: [{ model: SONNET, company: "anthropic" }] } };
	const resting = new Map([[SOL, Date.now() + 600_000]]);
	for (const fallback of [[SONNET], undefined]) {
		const r = await retry({ model: NEON, candidates }, [{ error: E_ALLOWANCE }, { error: E_USAGE_LOW }], { ...over, fallback }, new Map(resting));
		assert.deepEqual(r.tried, [NEON, TWIN_WRITE, SONNET]);
		assert.equal(r.state.status, "completed");
	}
});

test("F1: an agy error does not revive an unknown configured fallback skipped before the first attempt", async () => {
	const candidates = [{ model: TWIN_WRITE, company: "google" }];
	const fallback = ["missing/unknown", SONNET];
	const over = { fallback, limitRoute: { role: "backend", candidates, fallback: fallback.map((model) => ({ model })) } };
	const r = await retry({ model: TWIN_WRITE, candidates }, [{ error: "agy failed to start" }], over);
	assert.deepEqual(r.tried, [TWIN_WRITE, SONNET]);
	assert.ok(r.state.items.some((i) => i.text.includes("missing/unknown is not known")));
});

test("F1: a reviewer whose agy candidate fails goes to its next own candidate", async () => {
	const route = review(1);
	for (const fallback of [route.candidates.slice(1).map((c) => c.model), undefined]) {
		const r = await retry(route, [{ error: E_ALLOWANCE }, { error: E_USAGE_LOW }], { target: "agent:reviewer", tools: ["read", "bash"], fallback });
		assert.deepEqual(r.tried, [NEON, TWIN_REVIEW, ASTRA]);
	}
});

test("F1: edits of an earlier attempt never lead to an agy write twin, also after a failed agy attempt", async () => {
	const first = "agy/claude-sonnet-5-5-high";
	const candidates = [{ model: first, company: "anthropic" }, { model: SOL, company: "openai" }, { model: NEON, company: "google" }, { model: TWIN_WRITE, company: "google" }, { model: SONNET, company: "anthropic" }];
	for (const error of [E_ALLOWANCE, E_SIGN_IN]) {
		const script = (tools) => [{ error: E_USAGE_LOW }, { error: E_ALLOWANCE, tools }, { error }];
		const over = { fallback: [SOL, NEON, TWIN_WRITE, SONNET] };
		assert.deepEqual((await retry({ model: first, candidates }, script(1), over)).tried, [first, SOL, NEON, SONNET], error);
		assert.deepEqual((await retry({ model: first, candidates }, script(0), over)).tried, [first, SOL, NEON, TWIN_WRITE], `no edits: ${error}`);
	}
});

test("F1: after a commit a failed agy Neon stops instead of changing the company", async () => {
	const r = await retry(pick(1), [{ error: E_ALLOWANCE, commit: true }, { error: E_USAGE_LOW }], { fallback: [SONNET] });
	assert.deepEqual(r.tried, [NEON, TWIN_WRITE]);
	assert.equal(r.state.status, "error");
	assert.equal(r.state.error, E_USAGE_LOW);
});

test("R5: a commit first seen on a non-limit failure also blocks a company switch", async () => {
	for (const commitAt of [0, 1]) {
		const r = await retry(pick(1), [{ error: E_SIGN_IN, commit: commitAt === 0 }, { error: E_USAGE_LOW, commit: commitAt === 1 }]);
		assert.deepEqual(r.tried, [NEON, TWIN_WRITE]);
		assert.equal(r.state.status, "error");
	}
});

test("F1: a child without limitRoute keeps its own chain: agy Neon fails, then DeepSeek", async () => {
	const over = { target: "category:cross-review", tools: ["read", "bash"], fallback: [TWIN_REVIEW, DEEPSEEK], limitRoute: undefined };
	assert.deepEqual((await retry({ model: NEON }, [{ error: E_ALLOWANCE }, { error: E_USAGE_LOW }], over)).tried, [NEON, TWIN_REVIEW, DEEPSEEK]);
});

test("F2: a Claude model skipped for no login behind another model keeps its admitted agy twin; Neon's twin does not stay", () => {
	for (const [id, twin] of [["claude-opus-5-5", "agy-claude-opus-5-5"], ["claude-sonnet-5-5", "agy-claude-sonnet-5-5"]]) {
		const table = structuredClone(TABLE);
		table.roles.backend = { ...table.roles.backend, hard: ["gpt-6.2-sol", id, "gemini-4-neon"], other: ["gpt-6.2-sol", id, "gemini-4-neon"] };
		delete table.roles.backend.rotation;
		const r = pick(0, { [`anthropic/${id}`]: "no-login", [NEON]: "no-login" }, { table, agyWriteAllow: [twin, TWIN_ID] });
		assert.deepEqual(r.candidates.map((c) => c.modelId), ["gpt-6.2-sol", twin]);
	}
});

test("F2: in a rotation an agy Claude twin keeps its table place and never takes a turn; Neon's twin does both", () => {
	const ids = (r) => [r.modelId, r.candidates.map((c) => c.modelId)];
	for (const [id, twin] of [["claude-opus-5-5", "agy-claude-opus-5-5"], ["claude-sonnet-5-5", "agy-claude-sonnet-5-5"]]) {
		const table = structuredClone(TABLE);
		const list = ["gpt-6.2-sol", id, "claude-sonnet-5-6"];
		table.roles.backend = { ...table.roles.backend, hard: list, other: list, rotation: { "gpt-6.2-sol": 1, [id]: 1 } };
		const over = { table, agyWriteAllow: [twin, TWIN_ID] };
		assert.deepEqual(ids(pick(1, {}, over)), [id, [id, "gpt-6.2-sol", twin, "claude-sonnet-5-6"]]);
		assert.deepEqual(ids(pick(1, { [`anthropic/${id}`]: "limit-rest" }, over)), ["gpt-6.2-sol", ["gpt-6.2-sol", twin, "claude-sonnet-5-6"]]);
	}
	assert.deepEqual(ids(pick(1)), ["gemini-4-neon", ["gemini-4-neon", TWIN_ID, "gpt-6.2-sol", "claude-sonnet-5-6"]]);
	assert.deepEqual(ids(pick(1, { [NEON]: "limit-rest" })), [TWIN_ID, [TWIN_ID, "gpt-6.2-sol", "claude-sonnet-5-6"]]);
});

// ---- R6

test("R6: cross-review falls back to agy Neon, then DeepSeek", () => {
	const c = readConfig("xiegent-task.json").categories["cross-review"];
	assert.equal(c.model, NEON);
	assert.deepEqual(c.fallback, [TWIN_REVIEW, DEEPSEEK]);
});

test("R6: an agy cross-review reads spec.cwd read-only with the no-commands note and needs no verdict line; multimodal keeps its empty folder", async () => {
	const run = async (target, answer) => {
		const fake = fakeAgy(answer);
		const cwd = fs.realpathSync(tmpDir("xg-neon-twin-cwd-"));
		fs.writeFileSync(path.join(cwd, "app.ts"), "export {};\n");
		const spec = { label: "x", target, prompt: "Review the diff.", systemPrompt: "category", tools: ["read", "bash"], model: TWIN_REVIEW, cwd, timeoutMs: 60_000 };
		const state = createChildState(spec);
		await runAgyChild(spec, state, 1, undefined, () => {}, { slots: createSlots({ maxConcurrent: 1 }), codegraphOpts: { baseEnv: { ...process.env, XIEGENT_AGY_BIN: fake.bin } } });
		const [rec] = fake.runs();
		return { state, inCwd: rec.cwd === cwd, note: JSON.parse(rec.stdin).message.content.includes(AGY_REVIEW_NO_COMMANDS), settings: rec.argv[rec.argv.indexOf("--settings") + 1] };
	};
	const cross = await run("category:cross-review", "Two findings.\napp.ts:1");
	assert.deepEqual([cross.state.status, cross.state.output, cross.inCwd, cross.note], ["completed", "Two findings.\napp.ts:1", true, true], cross.state.error);
	assert.ok(JSON.parse(cross.settings).permissions.deny.includes("write_file(*)"));
	const media = await run("category:multimodal", "Summary.");
	assert.deepEqual([media.state.status, media.inCwd, media.note], ["completed", false, false], media.state.error);
	assert.equal((await run("agent:reviewer", "Two findings.")).state.error, AGY_NO_VERDICT, "a reviewer still needs its verdict line");
});
