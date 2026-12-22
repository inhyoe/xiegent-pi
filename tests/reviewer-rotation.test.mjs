// R2 (reviewer weighted rotation) & R3 (thinking range rule) tests.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { tmpDir, tmpHome } from "./tmp.mjs";
import * as roleRouting from "../extensions/xiegent-task/role-routing.ts";

const { pickReviewModel, pickRoleModel } = roleRouting;

const OPUS = "anthropic/claude-opus-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const NEON = "google/gemini-4-neon";
const ASTRA = "openai/gpt-6.2-astra";
const SOL = "openai/gpt-6.2-sol";
const DEEPSEEK = "commandcode/deepseek/deepseek-v4.1-flash-fast";

const REVIEWER_TURN_KEY = Symbol.for("xiegent.reviewerTurn.v1");
const setTurn = (next) => {
	globalThis[REVIEWER_TURN_KEY] = { next };
};
const getTurn = () => globalThis[REVIEWER_TURN_KEY]?.next;

const ALL_OK = () => undefined;
const rest = (refs) => (ref) => (refs.includes(ref) ? "limit-rest" : undefined);

/** Fixed table fixture with reviewer weighted rotation (opus:2, neon:2, astra:1) and range effort (high..xhigh). */
function makeTable(overrides = {}) {
	return {
		version: 1,
		models: {
			"claude-opus-5-5": { company: "anthropic", pi: { ref: OPUS, canEdit: true } },
			"claude-sonnet-5-5": { company: "anthropic", pi: { ref: SONNET, canEdit: true } },
			"gemini-4-neon": { company: "google", pi: { ref: NEON, canEdit: true } },
			"gpt-6.2-astra": { company: "openai", pi: { ref: ASTRA, canEdit: true } },
			"gpt-6.2-sol": { company: "openai", pi: { ref: SOL, canEdit: true } },
			"deepseek-v4.1-flash-fast": { company: "deepseek", pi: { ref: DEEPSEEK, canEdit: true } },
		},
		roles: {
			backend: {
				hard: ["gemini-4-neon", "claude-sonnet-5-5", "gpt-6.2-sol"],
				other: ["gpt-6.2-sol", "gemini-4-neon", "claude-sonnet-5-5"],
				effort: { rule: "jev" },
				...overrides.backend,
			},
			reviewer: {
				selection: "company-pair",
				hard: ["claude-opus-5-5", "gemini-4-neon", "gpt-6.2-astra"],
				other: ["claude-opus-5-5", "gemini-4-neon", "gpt-6.2-astra"],
				rotation: { "claude-opus-5-5": 2, "gemini-4-neon": 2, "gpt-6.2-astra": 1 },
				effort: { rule: "range", min: "high", max: "xhigh" },
				...overrides.reviewer,
			},
			verifier: {
				selection: "company-pair",
				hard: ["claude-opus-5-5", "gemini-4-neon", "gpt-6.2-astra"],
				other: ["claude-opus-5-5", "gemini-4-neon", "gpt-6.2-astra"],
				effort: { rule: "range", min: "high", max: "xhigh" },
				...overrides.verifier,
			},
		},
	};
}

test("R3-opus56: the shipped table reviews on Opus 5.6 at high, never max, and drops it for an Opus 5.6 implementation on any account", () => {
	const shipped = JSON.parse(fs.readFileSync(new URL("../config/role-model-table.json", import.meta.url), "utf8"));
	const OPUS56 = "anthropic/claude-opus-5-6";
	setTurn(0);
	const first = pickReviewModel({ table: shipped, role: "reviewer", implModel: undefined, check: ALL_OK });
	assert.equal(first.model, OPUS56);
	assert.equal(first.thinking, "high");
	const maxed = structuredClone(shipped);
	maxed.roles.reviewer.effort.byModel["claude-opus-5-6"] = { value: "max" };
	setTurn(0);
	assert.equal(pickReviewModel({ table: maxed, role: "reviewer", implModel: undefined, check: ALL_OK }).thinking, "xhigh", "Opus 5.6 byModel max becomes xhigh");
	for (const impl of [OPUS56, "anthropic-work/claude-opus-5-6"]) {
		setTurn(0);
		const r = pickReviewModel({ table: shipped, role: "reviewer", implModel: impl, accounts: new Map([["anthropic-work", "anthropic"]]), check: ALL_OK });
		assert.ok(r && r.model !== OPUS56 && !r.candidates.some((c) => c.model === OPUS56), `${impl} never reviews itself`);
	}
	// A Google implementation reaches Opus 5.6 once Astra rests (REVIEWER_INDEPENDENT).
	setTurn(1);
	assert.equal(pickReviewModel({ table: shipped, role: "reviewer", implModel: "google-ai-ultra/gemini-4-neon", check: rest(["openai-codex/gpt-6.3-astra"]) }).model, OPUS56);
});

test("R2-1: Sonnet implementation rotates [Neon, Neon, Astra] (2:1) and reports turn n/3", () => {
	const table = makeTable();
	setTurn(0);
	const got = [];
	const lines = [];
	for (let i = 0; i < 6; i++) {
		const r = pickReviewModel({ table, role: "reviewer", implModel: SONNET, check: ALL_OK });
		assert.equal(r.ok, true);
		got.push(r.model);
		lines.push(r.line);
		// Remaining independent candidate stays in candidates in rotation order
		assert.equal(r.candidates.filter((c) => !c.low).length, 2);
	}
	assert.deepEqual(got, [NEON, NEON, ASTRA, NEON, NEON, ASTRA]);
	assert.match(lines[0], /turn 1\/3/);
	assert.match(lines[1], /turn 2\/3/);
	assert.match(lines[2], /turn 3\/3/);
	assert.equal(getTurn(), 6);
});

test("R2-2: Neon implementation rotates [Opus, Opus, Astra] (2:1) and reports turn n/3", () => {
	const table = makeTable();
	setTurn(0);
	const got = [];
	for (let i = 0; i < 6; i++) {
		const r = pickReviewModel({ table, role: "reviewer", implModel: NEON, check: ALL_OK });
		assert.equal(r.ok, true);
		got.push(r.model);
	}
	assert.deepEqual(got, [OPUS, OPUS, ASTRA, OPUS, OPUS, ASTRA]);
});

test("R2-3: Sol implementation rotates [Opus, Neon, Opus, Neon] (1:1) and reports turn n/4", () => {
	const table = makeTable();
	setTurn(0);
	const got = [];
	const lines = [];
	for (let i = 0; i < 4; i++) {
		const r = pickReviewModel({ table, role: "reviewer", implModel: SOL, check: ALL_OK });
		assert.equal(r.ok, true);
		got.push(r.model);
		lines.push(r.line);
	}
	assert.deepEqual(got, [OPUS, NEON, OPUS, NEON]);
	assert.match(lines[0], /turn 1\/4/);
	assert.match(lines[3], /turn 4\/4/);
});

test("R2-4: unknown implementation model rotates full 5-slot cycle [Opus, Neon, Opus, Neon, Astra] (turn n/5)", () => {
	const table = makeTable();
	setTurn(0);
	const got = [];
	const lines = [];
	for (let i = 0; i < 5; i++) {
		const r = pickReviewModel({ table, role: "reviewer", implModel: undefined, check: ALL_OK });
		assert.equal(r.ok, true);
		got.push(r.model);
		lines.push(r.line);
	}
	assert.deepEqual(got, [OPUS, NEON, OPUS, NEON, ASTRA]);
	assert.match(lines[0], /turn 1\/5/);
	assert.match(lines[4], /turn 5\/5/);
});

test("R2-5: resting model (limit-rest) is skipped and remaining independent candidates preserve weights", () => {
	const table = makeTable();
	// Unknown impl with Neon resting -> [Opus, Opus, Astra] (2:1)
	setTurn(0);
	const got = [];
	for (let i = 0; i < 3; i++) {
		const r = pickReviewModel({ table, role: "reviewer", implModel: undefined, check: rest([NEON]) });
		assert.equal(r.ok, true);
		got.push(r.model);
		assert.deepEqual(r.skipped, [{ id: "gemini-4-neon", reason: "limit-rest" }]);
	}
	assert.deepEqual(got, [OPUS, OPUS, ASTRA]);

	// Sonnet impl with Neon resting -> only Astra left
	setTurn(0);
	const onlyAstra = pickReviewModel({ table, role: "reviewer", implModel: SONNET, check: rest([NEON]) });
	assert.equal(onlyAstra.ok, true);
	assert.equal(onlyAstra.model, ASTRA);
});

test("R2-6: when every independent candidate is resting, falls through to low-independence step without advancing turn", () => {
	const table = makeTable();
	setTurn(2);
	const r = pickReviewModel({ table, role: "reviewer", implModel: SONNET, check: rest([NEON, ASTRA]) });
	assert.equal(r.ok, true);
	assert.equal(r.model, OPUS);
	assert.equal(r.candidates[0].low, true);
	assert.match(r.line, /low independence/);
	assert.equal(getTurn(), 2);
});

test("R2-7: invalid rotation entries are ignored; when none are valid, behaves like no rotation without advancing turn", () => {
	const badValues = [
		{ "claude-opus-5-5": 0, "gemini-4-neon": -2, "gpt-6.2-astra": 1.5 },
		{ "claude-opus-5-5": "2", "unknown-model": 3 },
		{},
		"not-an-object",
		null,
		undefined,
	];
	for (const rotation of badValues) {
		const table = makeTable({ reviewer: { rotation } });
		setTurn(0);
		// Without rotation, REVIEWER_INDEPENDENT.anthropic is [astra, neon] -> picks Astra
		const r = pickReviewModel({ table, role: "reviewer", implModel: SONNET, check: ALL_OK });
		assert.equal(r.ok, true);
		assert.equal(r.model, ASTRA, `rotation=${JSON.stringify(rotation)}`);
		assert.doesNotMatch(r.line, /turn \d+\/\d+/);
		assert.equal(getTurn(), 0, `turn must not advance for rotation=${JSON.stringify(rotation)}`);
	}

	// Mixed valid and invalid entries: only valid ones participate
	const mixed = makeTable({
		reviewer: {
			rotation: {
				"claude-opus-5-5": 0,
				"gemini-4-neon": 2,
				"gpt-6.2-astra": 1,
				"not-in-order": 5,
				"claude-sonnet-5-5": -1,
			},
		},
	});
	setTurn(0);
	const seq = [0, 1, 2].map(() => pickReviewModel({ table: mixed, role: "reviewer", implModel: SONNET, check: ALL_OK }).model);
	assert.deepEqual(seq, [NEON, NEON, ASTRA]);
});

test("R2-8: advanceTurn: false and verifier role do not advance the reviewer turn", () => {
	const table = makeTable();
	setTurn(0);
	const dry = pickReviewModel({ table, role: "reviewer", implModel: SONNET, check: ALL_OK, advanceTurn: false });
	assert.equal(dry.ok, true);
	assert.equal(dry.model, NEON);
	assert.equal(getTurn(), 0);

	const ver = pickReviewModel({ table, role: "verifier", implModel: SONNET, reviewerModel: NEON, check: ALL_OK });
	assert.equal(ver.ok, true);
	assert.equal(ver.model, ASTRA);
	assert.equal(getTurn(), 0);
});

test("R2-9: two module copies (/reload) share one globalThis Symbol.for('xiegent.reviewerTurn.v1') counter", async () => {
	const url = pathToFileURL(path.resolve("extensions/xiegent-task/role-routing.ts")).href;
	const copyA = await import(`${url}?copy=a`);
	const copyB = await import(`${url}?copy=b`);
	assert.notEqual(copyA, copyB);
	const table = makeTable();
	setTurn(0);
	const r1 = copyA.pickReviewModel({ table, role: "reviewer", implModel: SONNET, check: ALL_OK });
	const r2 = copyB.pickReviewModel({ table, role: "reviewer", implModel: SONNET, check: ALL_OK });
	const r3 = copyA.pickReviewModel({ table, role: "reviewer", implModel: SONNET, check: ALL_OK });
	assert.deepEqual([r1.model, r2.model, r3.model], [NEON, NEON, ASTRA]);
	assert.equal(getTurn(), 3);
});

test("R3-byModel: the picked model's byModel entry sets its thinking; an invalid entry or an id outside models falls back to the role's effort", () => {
	const byModel = {
		"gpt-6.2-sol": { min: "high", max: "max" },
		"gemini-4-neon": { min: "high", max: "xhigh" },
		"claude-sonnet-5-5": { value: "max" },
		"gpt-9-unknown": { value: "low" },
	};
	const table = makeTable({ backend: { effort: { rule: "range", min: "medium", max: "xhigh", byModel } } });
	const pick = (resting) => pickRoleModel({ table, role: "backend", hard: false, check: rest(resting) });
	const sol = pick([]);
	assert.equal(sol.model, SOL);
	assert.equal(sol.thinking, "max");
	assert.deepEqual(sol.thinkingRange, { min: "high", max: "max" });
	assert.match(sol.line, /thinking high\.\.max/);
	const neon = pick([SOL]);
	assert.equal(neon.model, NEON);
	assert.equal(neon.thinking, "xhigh");
	assert.deepEqual(neon.thinkingRange, { min: "high", max: "xhigh" });
	const sonnet = pick([SOL, NEON]);
	assert.equal(sonnet.model, SONNET);
	assert.equal(sonnet.thinking, "max");
	assert.equal(sonnet.thinkingRange, undefined, "a { value } entry is fixed");
	assert.match(sonnet.line, /thinking max/);

	for (const bad of [{ min: "max", max: "high" }, { min: "bogus", max: "xhigh" }, { value: "turbo" }, { max: "xhigh" }, "max"]) {
		const t = makeTable({ backend: { effort: { rule: "range", min: "medium", max: "xhigh", byModel: { "gpt-6.2-sol": bad } } } });
		const r = pickRoleModel({ table: t, role: "backend", hard: false, check: ALL_OK });
		assert.equal(r.model, SOL);
		assert.equal(r.thinking, "xhigh", `byModel ${JSON.stringify(bad)} falls back to the role range`);
		assert.deepEqual(r.thinkingRange, { min: "medium", max: "xhigh" }, `byModel ${JSON.stringify(bad)}`);
	}

	// A jev role: a model with no entry keeps the caller's level (no thinking from the table).
	const jev = makeTable({ backend: { effort: { rule: "jev", byModel: { "claude-sonnet-5-5": { value: "max" } } } } });
	const noEntry = pickRoleModel({ table: jev, role: "backend", hard: false, check: ALL_OK });
	assert.equal(noEntry.model, SOL);
	assert.equal(noEntry.thinking, undefined);
	assert.equal(noEntry.thinkingRange, undefined);
	const withEntry = pickRoleModel({ table: jev, role: "backend", hard: false, check: rest([SOL, NEON]) });
	assert.equal(withEntry.model, SONNET);
	assert.equal(withEntry.thinking, "max");
});

test("R3-noMax: Opus and Astra never resolve to max, from byModel or from the role's effort; Neon under the same spec keeps max (control)", () => {
	const rotation = { "claude-opus-5-5": 1, "gpt-6.2-astra": 1, "gemini-4-neon": 1 };
	const table = makeTable({
		reviewer: { rotation, effort: { rule: "range", min: "high", max: "max", byModel: { "claude-opus-5-5": { value: "max" } } } },
		verifier: { effort: { rule: "range", min: "high", max: "max", byModel: { "gpt-6.2-astra": { min: "max", max: "max" } } } },
	});
	setTurn(0);
	const picks = [0, 1, 2].map(() => pickReviewModel({ table, role: "reviewer", implModel: undefined, check: ALL_OK }));
	assert.deepEqual(picks.map((r) => r.model), [OPUS, ASTRA, NEON], "equal turns in the rotation's key order");
	assert.equal(picks[0].thinking, "xhigh", "Opus byModel max becomes xhigh");
	assert.equal(picks[0].thinkingRange, undefined);
	assert.match(picks[0].line, /thinking xhigh$/);
	assert.equal(picks[1].thinking, "xhigh", "Astra under the role range high..max stops at xhigh");
	assert.deepEqual(picks[1].thinkingRange, { min: "high", max: "xhigh" });
	assert.equal(picks[2].thinking, "max", "Neon keeps max (control)");
	assert.deepEqual(picks[2].thinkingRange, { min: "high", max: "max" });

	const astraVerifier = pickReviewModel({ table, role: "verifier", implModel: SONNET, reviewerModel: NEON, check: ALL_OK });
	assert.equal(astraVerifier.model, ASTRA);
	assert.equal(astraVerifier.thinking, "xhigh");
	assert.deepEqual(astraVerifier.thinkingRange, { min: "xhigh", max: "xhigh" });
	assert.equal(roleRouting.clampThinking("max", astraVerifier.thinkingRange), "xhigh");

	// An Anthropic implementation: Opus is skipped and only Astra and Neon take turns.
	setTurn(0);
	const anthropic = [0, 1, 2, 3].map(() => pickReviewModel({ table, role: "reviewer", implModel: SONNET, check: ALL_OK }).model);
	assert.deepEqual(anthropic, [ASTRA, NEON, ASTRA, NEON]);
});

test("R3-noMax-63: gpt-6.3-astra is capped at xhigh from both role effort and byModel, and precedes gpt-6.2-astra as an independent reviewer", () => {
	const ASTRA_63 = "openai/gpt-6.3-astra";
	const base = makeTable();
	base.models["gpt-6.3-astra"] = { company: "openai", pi: { ref: ASTRA_63, canEdit: true } };
	const table = {
		...base,
		roles: {
			...base.roles,
			reviewer: {
				selection: "company-pair",
				hard: ["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-neon"],
				other: ["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-neon"],
				rotation: { "claude-opus-5-5": 1, "gpt-6.3-astra": 1, "gemini-4-neon": 1 },
				effort: { rule: "range", min: "high", max: "max", byModel: { "claude-opus-5-5": { value: "max" } } },
			},
			verifier: {
				selection: "company-pair",
				hard: ["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-neon"],
				other: ["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-neon"],
				effort: { rule: "range", min: "high", max: "max", byModel: { "gpt-6.3-astra": { value: "max" } } },
			},
		},
	};
	setTurn(0);
	const picks = [0, 1, 2].map(() => pickReviewModel({ table, role: "reviewer", implModel: undefined, check: ALL_OK }));
	assert.deepEqual(picks.map((r) => r.model), [OPUS, ASTRA_63, NEON]);
	assert.equal(picks[1].thinking, "xhigh", "gpt-6.3-astra under role range high..max stops at xhigh");
	assert.deepEqual(picks[1].thinkingRange, { min: "high", max: "xhigh" });
	assert.equal(picks[2].thinking, "max", "Neon keeps max (control)");

	// Fixed max in byModel also caps to xhigh for gpt-6.3-astra
	const verFixed = pickReviewModel({ table, role: "verifier", implModel: SONNET, reviewerModel: NEON, check: ALL_OK });
	assert.equal(verFixed.model, ASTRA_63);
	assert.equal(verFixed.thinking, "xhigh");
	assert.equal(verFixed.thinkingRange, undefined);

	// Range max..max in byModel also caps to xhigh..xhigh
	const rangeTable = structuredClone(table);
	rangeTable.roles.verifier.effort = { rule: "range", min: "high", max: "max", byModel: { "gpt-6.3-astra": { min: "max", max: "max" } } };
	const verRange = pickReviewModel({ table: rangeTable, role: "verifier", implModel: SONNET, reviewerModel: NEON, check: ALL_OK });
	assert.equal(verRange.model, ASTRA_63);
	assert.equal(verRange.thinking, "xhigh");
	assert.deepEqual(verRange.thinkingRange, { min: "xhigh", max: "xhigh" });

	// Without rotation, REVIEWER_INDEPENDENT prefers gpt-6.3-astra ahead of gpt-6.2-astra when both exist in the table
	const noRotTable = structuredClone(table);
	delete noRotTable.roles.reviewer.rotation;
	noRotTable.roles.reviewer.hard = ["claude-opus-5-5", "gpt-6.2-astra", "gpt-6.3-astra", "gemini-4-neon"];
	noRotTable.roles.reviewer.other = ["claude-opus-5-5", "gpt-6.2-astra", "gpt-6.3-astra", "gemini-4-neon"];
	const noRot = pickReviewModel({ table: noRotTable, role: "reviewer", implModel: SONNET, check: ALL_OK });
	assert.equal(noRot.ok, true);
	assert.equal(noRot.model, ASTRA_63);
});

test("R3-unit: range effort attaches thinkingRange + max default on reviewer and non-reviewer roles; invalid range is ignored", () => {
	const table = makeTable({
		backend: { effort: { rule: "range", min: "medium", max: "xhigh" } },
	});
	setTurn(0);
	const rev = pickReviewModel({ table, role: "reviewer", implModel: SONNET, check: ALL_OK });
	assert.equal(rev.ok, true);
	assert.equal(rev.thinking, "xhigh");
	assert.deepEqual(rev.thinkingRange, { min: "high", max: "xhigh" });

	const back = pickRoleModel({ table, role: "backend", hard: false, check: ALL_OK });
	assert.equal(back.ok, true);
	assert.equal(back.thinking, "xhigh");
	assert.deepEqual(back.thinkingRange, { min: "medium", max: "xhigh" });

	// clampThinking boundary checks
	assert.equal(roleRouting.clampThinking("low", { min: "high", max: "xhigh" }), "high");
	assert.equal(roleRouting.clampThinking("medium", { min: "high", max: "xhigh" }), "high");
	assert.equal(roleRouting.clampThinking("high", { min: "high", max: "xhigh" }), "high");
	assert.equal(roleRouting.clampThinking("xhigh", { min: "high", max: "xhigh" }), "xhigh");
	assert.equal(roleRouting.clampThinking("max", { min: "high", max: "xhigh" }), "xhigh");

	// Invalid range rules must be ignored (never act like fixed max)
	const badRanges = [
		{ rule: "range", min: "xhigh", max: "high" },
		{ rule: "range", min: "high" },
		{ rule: "range", max: "xhigh" },
		{ rule: "range", min: "bogus", max: "xhigh" },
		{ rule: "range", min: "high", max: "super" },
	];
	for (const effort of badRanges) {
		const t = makeTable({ reviewer: { effort }, backend: { effort } });
		const rr = pickReviewModel({ table: t, role: "reviewer", implModel: SONNET, check: ALL_OK, advanceTurn: false });
		assert.equal(rr.ok, true);
		assert.equal(rr.thinking, undefined, `reviewer effort=${JSON.stringify(effort)}`);
		assert.equal(rr.thinkingRange, undefined, `reviewer effort=${JSON.stringify(effort)}`);

		const br = pickRoleModel({ table: t, role: "backend", hard: false, check: ALL_OK });
		assert.equal(br.ok, true);
		assert.equal(br.thinking, undefined, `backend effort=${JSON.stringify(effort)}`);
		assert.equal(br.thinkingRange, undefined, `backend effort=${JSON.stringify(effort)}`);
	}
});

// ---- Integration tests through the real `task` tool (index.ts) ----

const REPO = new URL("..", import.meta.url);
const SHIPPED_CONFIG = fs.readFileSync(new URL("config/xiegent-task.json", REPO), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 20000, what = "condition") => {
	for (const end = Date.now() + ms; ; ) {
		if (await cond()) return;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
};

let envReady;
function setupTaskHarness() {
	if (envReady) return envReady;
	tmpHome("xg-revrot-home-");
	const tmp = tmpDir("xg-revrot-");
	const stub = (name, code) => {
		const dir = path.join(tmp, "node_modules", ...name.split("/"));
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
		fs.writeFileSync(path.join(dir, "index.js"), code);
	};
	stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
	stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
	stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

	const spawnLog = path.join(tmp, "spawns.log");
	const fakeChild = path.join(tmp, "fake-pi.mjs");
	fs.writeFileSync(
		fakeChild,
		[
			'import fs from "node:fs";',
			"const argv = process.argv;",
			"const at = (flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1]; };",
			'const sdir = at("--session-dir"); const sid = at("--session-id");',
			'if (sdir && sid) { fs.mkdirSync(sdir, { recursive: true }); fs.writeFileSync(sdir + "/" + sid + ".jsonl", "{}"); }',
			`fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ model: at("--model"), thinking: at("--thinking") }) + "\\n");`,
			'const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
			'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
			'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
			"",
		].join("\n"),
	);
	const spawns = () =>
		fs.existsSync(spawnLog)
			? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
			: [];
	envReady = { tmp, fakeChild, spawns };
	return envReady;
}

const ALL_PROVIDERS = ["anthropic", "openai", "google", "commandcode"];
const registryAll = () => ({
	find: (provider, id) => (ALL_PROVIDERS.includes(provider) && id ? { provider, id } : undefined),
	hasConfiguredAuth: (m) => ALL_PROVIDERS.includes(m.provider),
	isUsingOAuth: (m) => ALL_PROVIDERS.includes(m.provider),
});

let runSeq = 0;
async function withTaskTool({ table = makeTable(), difficulty, difficultyOff = false, sessionId }, fn) {
	const { tmp, fakeChild, spawns } = setupTaskHarness();
	const id = ++runSeq;
	const root = path.join(tmp, `root-${id}`);
	fs.cpSync(new URL("extensions/", REPO), path.join(root, "extensions"), { recursive: true });
	fs.cpSync(path.join(tmp, "node_modules"), path.join(root, "node_modules"), { recursive: true });
	fs.mkdirSync(path.join(root, "config"), { recursive: true });
	fs.writeFileSync(path.join(root, "config", "xiegent-task.json"), SHIPPED_CONFIG);
	const tablePath = path.join(root, "table.json");
	fs.writeFileSync(tablePath, JSON.stringify(table));
	const agentDir = path.join(tmp, `agent-${id}`);
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), SHIPPED_CONFIG);

	const prev = {
		agentDir: process.env.PI_CODING_AGENT_DIR,
		argv1: process.argv[1],
		resume: process.env.XIEGENT_TASK_RESUME,
		diff: process.env.XIEGENT_DIFFICULTY,
		depth: process.env.PI_TASK_DEPTH,
	};
	delete process.env.PI_TASK_DEPTH;
	delete globalThis[Symbol.for("xiegent.task.handoff")];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.argv[1] = fakeChild;
	if (sessionId) process.env.XIEGENT_TASK_RESUME = "on";
	if (difficultyOff) process.env.XIEGENT_DIFFICULTY = "off";
	else delete process.env.XIEGENT_DIFFICULTY;

	const logs = [];
	try {
		const href = pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href;
		const { default: factory } = await import(href);
		const handlers = {};
		const tools = {};
		factory(
			{
				on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
				registerTool: (t) => (tools[t.name] = t),
				registerCommand: () => {},
				registerMessageRenderer: () => {},
				sendMessage: async () => {},
			},
			{
				autoReview: false,
				...(difficulty ? { classifyDifficulty: difficulty } : {}),
				roleRouting: {
					env: {},
					tablePath,
					shippedConfigPath: path.join(root, "config", "xiegent-task.json"),
					log: (l) => logs.push(l),
				},
			},
		);
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: { notify() {}, setWidget() {} },
			cwd: tmp,
			modelRegistry: registryAll(),
			...(sessionId ? { sessionManager: { getSessionId: () => sessionId } } : {}),
		};
		await Promise.all((handlers.session_start ?? []).map((h) => h({ reason: "startup" }, ctx)));
		const before = spawns().length;
		try {
			return await fn({
				task: tools.task,
				ctx,
				logs,
				spawnsSince: () => spawns().slice(before),
				waitSpawns: (n) => until(() => spawns().length >= before + n, 20000, `${n} spawn(s)`),
			});
		} finally {
			await Promise.all((handlers.session_shutdown ?? []).map((h) => h({ reason: "quit" }, ctx)));
		}
	} finally {
		if (prev.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev.agentDir;
		process.argv[1] = prev.argv1;
		if (prev.resume === undefined) delete process.env.XIEGENT_TASK_RESUME;
		else process.env.XIEGENT_TASK_RESUME = prev.resume;
		if (prev.diff === undefined) delete process.env.XIEGENT_DIFFICULTY;
		else process.env.XIEGENT_DIFFICULTY = prev.diff;
		if (prev.depth === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = prev.depth;
	}
}

const jevLevel = (thinking) => async () => ({
	thinking,
	tier: "ordinary",
	confidence: 0.9,
	risky: false,
	tierProbs: { mechanical: 0.1, ordinary: 0.8, hard: 0.1 },
	hardReported: true,
	log: `jev: mock -> ${thinking}`,
});

test("R3-task-range: Jev levels clamp to [min, max], failures/off default to max, explicit thinking wins, non-reviewer works, invalid range is ignored", async () => {
	// 1) Jev low/medium/high/xhigh/max + failure on Astra reviewer (Opus/Astra allow xhigh)
	const levels = ["low", "medium", "high", "xhigh", "max", "fail"];
	let idx = 0;
	const dynamicJev = async () => {
		const lv = levels[idx++];
		if (lv === "fail") throw new Error("jev boom");
		return jevLevel(lv)();
	};
	// Use implModel = NEON with turn starting at 0 -> [Opus, Opus, Astra, Opus, Opus, Astra] (all support xhigh)
	setTurn(0);
	const res1 = await withTaskTool({ difficulty: dynamicJev }, async ({ task, ctx, spawnsSince, waitSpawns }) => {
		for (let i = 0; i < levels.length; i++) {
			await task.execute(
				"c",
				{ description: `rev-${i}`, prompt: "review", subagent_type: "reviewer", impl_model: NEON, single_reason: "single range check task; nothing to split" },
				undefined,
				undefined,
				ctx,
			);
			await waitSpawns(i + 1);
		}
		return spawnsSince();
	});
	assert.deepEqual(
		res1.map((s) => s.thinking),
		["high", "high", "high", "xhigh", "xhigh", "xhigh"],
	);

	// 2) With difficulty routing off, the upper bound (xhigh) reaches both native Neon and Astra.
	setTurn(0);
	const resOff = await withTaskTool({ difficultyOff: true }, async ({ task, ctx, spawnsSince, waitSpawns }) => {
		// Sonnet impl: turns 0 and 1 -> Neon, turn 2 -> Astra.
		for (let i = 0; i < 3; i++) {
			await task.execute(
				"c",
				{ description: `off-${i}`, prompt: "review", subagent_type: "reviewer", impl_model: SONNET, single_reason: "single off check task; nothing to split" },
				undefined,
				undefined,
				ctx,
			);
			await waitSpawns(i + 1);
		}
		return spawnsSince();
	});
	assert.deepEqual(resOff, [
		{ model: NEON, thinking: "xhigh" },
		{ model: NEON, thinking: "xhigh" },
		{ model: ASTRA, thinking: "xhigh" },
	]);

	// 3) Explicit item.thinking wins, verifier without impl_model stays immune to Jev, non-reviewer range works, invalid range is ignored
	const customTable = makeTable({
		backend: { effort: { rule: "range", min: "medium", max: "xhigh" } },
	});
	setTurn(2); // Sonnet impl -> Astra
	const res3 = await withTaskTool({ table: customTable, difficulty: jevLevel("low") }, async ({ task, ctx, spawnsSince, waitSpawns }) => {
		// Explicit thinking "low" overrides range [high..xhigh]
		await task.execute(
			"c",
			{ description: "explicit", prompt: "review", subagent_type: "reviewer", impl_model: SONNET, thinking: "low", single_reason: "single explicit thinking task; nothing to split" },
			undefined,
			undefined,
			ctx,
		);
		await waitSpawns(1);
		// Verifier without impl_model: table cannot route -> config mapping, Jev low must not lower it
		await task.execute(
			"c",
			{ description: "ver-no-impl", prompt: "verify", subagent_type: "reviewer", reviewer_model: OPUS, single_reason: "single verifier fallback task; nothing to split" },
			undefined,
			undefined,
			ctx,
		);
		await waitSpawns(2);
		// Non-reviewer role (backend) with range [medium..xhigh]: Jev low -> medium
		await task.execute(
			"c",
			{ description: "backend-range", prompt: "code", subagent_type: "backend", single_reason: "single backend range task; nothing to split" },
			undefined,
			undefined,
			ctx,
		);
		await waitSpawns(3);
		return spawnsSince();
	});
	assert.deepEqual(
		res3.map((s) => s.thinking),
		["low", "xhigh", "medium"],
	);

	// 4) Invalid range (min > max) on backend is ignored -> backend's level comes from the role config (xhigh), which Jev's low does not replace
	const badRangeTable = makeTable({
		backend: { effort: { rule: "range", min: "xhigh", max: "high" } },
	});
	const resBad = await withTaskTool({ table: badRangeTable, difficulty: jevLevel("low") }, async ({ task, ctx, spawnsSince, waitSpawns }) => {
		await task.execute(
			"c",
			{ description: "backend-bad", prompt: "code", subagent_type: "backend", single_reason: "single bad range task; nothing to split" },
			undefined,
			undefined,
			ctx,
		);
		await waitSpawns(1);
		return spawnsSince();
	});
	assert.equal(resBad[0].thinking, "xhigh");
});

test("R2-task-batch-dry-resume-verifier: batched reviewers each advance one slot; dry (schedule), resume, and verifier do not advance", async () => {
	setTurn(0);
	const sid = "revrot-resume-sess-1";
	await withTaskTool({ difficultyOff: true, sessionId: sid }, async ({ task, ctx, logs, spawnsSince, waitSpawns }) => {
		// 1) Dry preview via schedule registration must NOT advance turn
		await task.execute(
			"c-sched",
			{
				description: "scheduled rev",
				prompt: "review later",
				subagent_type: "reviewer",
				impl_model: SONNET,
				schedule: "+1h",
				single_reason: "single scheduled preview task; nothing to split",
			},
			undefined,
			undefined,
			ctx,
		);
		assert.equal(getTurn(), 0, "schedule dry preview must not advance reviewer turn");

		// 2) Batched 3 reviewer tasks in one call each advance one slot -> [Neon, Neon, Astra], turn = 3
		await task.execute(
			"c-batch",
			{
				tasks: [
					{ description: "rev-a", prompt: "review a", subagent_type: "reviewer", impl_model: SONNET },
					{ description: "rev-b", prompt: "review b", subagent_type: "reviewer", impl_model: SONNET },
					{ description: "rev-c", prompt: "review c", subagent_type: "reviewer", impl_model: SONNET },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		await waitSpawns(3);
		assert.deepEqual(
			spawnsSince().map((s) => s.model).sort(),
			[NEON, NEON, ASTRA].sort(),
		);
		const turnLines = logs.filter((l) => /role-model reviewer.*turn \d+\/3/.test(l));
		assert.equal(turnLines.length, 3);
		assert.match(turnLines[0], new RegExp(`${NEON}.*turn 1/3`));
		assert.match(turnLines[1], new RegExp(`${NEON}.*turn 2/3`));
		assert.match(turnLines[2], new RegExp(`${ASTRA}.*turn 3/3`));
		assert.equal(getTurn(), 3, "3 batched reviewers must advance turn by 3");

		// 3) Verifier (reviewer_model given) must NOT advance turn
		await task.execute(
			"c-ver",
			{
				description: "ver-1",
				prompt: "verify",
				subagent_type: "reviewer",
				impl_model: SONNET,
				reviewer_model: NEON,
				single_reason: "single verifier task; nothing to split",
			},
			undefined,
			undefined,
			ctx,
		);
		await waitSpawns(4);
		assert.equal(spawnsSince()[3].model, ASTRA);
		assert.equal(getTurn(), 3, "verifier must not advance reviewer turn");

		// 4) Resume of an earlier reviewer task ("t1") must NOT advance turn
		await sleep(250);
		await task.execute(
			"c-res",
			{
				description: "res-1",
				prompt: "continue review",
				subagent_type: "reviewer",
				impl_model: SONNET,
				resume: "t1",
				single_reason: "single resumed reviewer task; nothing to split",
			},
			undefined,
			undefined,
			ctx,
		);
		await waitSpawns(5);
		assert.equal(getTurn(), 3, "resume must not advance reviewer turn");
	});
});

