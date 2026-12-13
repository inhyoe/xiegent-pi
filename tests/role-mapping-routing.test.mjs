// /mapping and the router (PR #147 findings): what the router reads from a table that /mapping edited, through its public functions only.
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadMergedRoleModelTable, mergeRoleTableOverlay, pickReviewModel, pickRoleModel, tableRoleModels } from "../extensions/xiegent-task/role-routing.ts";
import { applySession, placementOf } from "../extensions/xiegent-task/role-mapping.ts";

const OPUS = "claude-opus-5-5", FABLE = "claude-fable-5-2", SONNET = "claude-sonnet-5-5", NEON = "gemini-4-neon", ASTRA = "gpt-6.3-astra", SOL = "gpt-6.2-sol";
const m = (company, cli, ref) => ({ label: ref, company, cli, pi: { ref, canEdit: true } });
const models = () => ({
	[OPUS]: m("anthropic", "claude", "anthropic/claude-opus-5-5"),
	[FABLE]: m("anthropic", "claude", "anthropic/claude-fable-5-2"),
	[SONNET]: m("anthropic", "claude", "anthropic/claude-sonnet-5-5"),
	[NEON]: m("google", "pi", "google-ai-ultra/gemini-4-neon"),
	[ASTRA]: m("openai", "codex", "openai-codex/gpt-6.3-astra"),
	[SOL]: m("openai", "codex", "openai-codex/gpt-6.2-sol"),
	1: m("google", "pi", "google-ai-ultra/one"),
	2: m("google", "pi", "google-ai-ultra/two"),
});
const reviewer = (list, rotation) => ({ cli: "by-model", selection: "company-pair", hard: list, other: list, ...(rotation ? { rotation } : {}) });
const table = (roles) => ({ version: 1, models: models(), roles });
const usable = () => undefined;
const ids = (route) => route.candidates.map((c) => c.modelId);
const IMPL_OPUS = "anthropic/claude-opus-5-5";

test("reviewer: a candidate taken out of the rotation still backs it up, independent first, same company after, each checked once", () => {
	const checked = [];
	const check = (ref) => (checked.push(ref), ref.includes("astra") ? "no-login" : undefined);
	const t = table({ reviewer: reviewer([OPUS, FABLE, NEON, ASTRA], { [ASTRA]: 1 }) });
	const r = pickReviewModel({ table: t, role: "reviewer", implModel: IMPL_OPUS, check, advanceTurn: false });
	assert.equal(r.ok, true);
	assert.deepEqual(ids(r), [NEON, FABLE]);
	assert.equal(r.candidates[1].low, true, "the same-company stand-in stays last and marked");
	assert.equal(checked.filter((ref) => ref.includes("astra")).length, 1, "a rotation member is not checked again");
	assert.equal(r.skipped.filter((s) => s.id === ASTRA).length, 1);

	// positive control: the same table with everyone usable keeps the rotation first and then the outside candidate, no duplicates
	const all = pickReviewModel({ table: t, role: "reviewer", implModel: IMPL_OPUS, check: usable, advanceTurn: false });
	assert.deepEqual(ids(all), [ASTRA, NEON, FABLE]);
});

test("reviewer: explicit backup and sequential orders follow the preview within each independence tier", () => {
	const list = [FABLE, NEON, ASTRA, OPUS];
	const base = table({ reviewer: reviewer(list) });
	const pick = (t, implModel) => ids(pickReviewModel({ table: t, role: "reviewer", implModel, check: usable, advanceTurn: false }));
	assert.deepEqual(pick(base, IMPL_OPUS), [ASTRA, NEON, FABLE], "legacy orders are unchanged");
	const edited = (rotation) => applySession(base, new Map([["reviewer", { hard: list, other: list, rotation }]]));
	assert.deepEqual(pick(edited([]), IMPL_OPUS), [NEON, ASTRA, FABLE], "independent first, in the displayed order");
	assert.deepEqual(pick(edited([[OPUS, 1]]), IMPL_OPUS), [NEON, ASTRA, FABLE], "the implementation cannot review itself");
	assert.deepEqual(pick(edited([[OPUS, 1]]), undefined), [OPUS, FABLE, NEON, ASTRA], "Neon remains a backup when the implementation is unknown");
});

test("reviewer: only upper models take rotation turns, whatever the table says", () => {
	const t = table({ reviewer: reviewer([OPUS, SONNET, SOL], { [SONNET]: 1, [SOL]: 1, [OPUS]: 1 }) });
	const r = pickReviewModel({ table: t, role: "reviewer", implModel: "google-ai-ultra/gemini-4-neon", check: usable, advanceTurn: false });
	assert.equal(r.ok, true);
	assert.deepEqual(ids(r), [OPUS]);
});

test("rotationOrder weights above 9 are no rotation, before any slot is made", () => {
	const roles = { backend: { cli: ["pi", "claude", "codex"], hard: [SOL, NEON], other: [SOL, NEON], rotation: { [SOL]: 1, [NEON]: 1 } } };
	const merged = mergeRoleTableOverlay(table(roles), { roles: { backend: { rotationOrder: [[SOL, 1_000_000_000], [NEON, 1]] } } });
	assert.equal("rotation" in merged.roles.backend, false);
	assert.deepEqual(mergeRoleTableOverlay(table(roles), { roles: { backend: { rotationOrder: [[SOL, 9], [NEON, 1]] } } }).roles.backend.rotation, { [SOL]: 9, [NEON]: 1 }, "9 is the largest weight");
	// a hand-written object of the shipped or owner's table is bounded the same way and returns at once
	const huge = table({ backend: { cli: ["pi", "claude", "codex"], hard: [SOL, NEON], other: [SOL, NEON], rotation: { [SOL]: 2_000_000, [NEON]: 1 } } });
	const r = pickRoleModel({ table: huge, role: "backend", check: usable, advanceTurn: false });
	assert.equal(r.ok, true);
	assert.doesNotMatch(r.line, /turn \d+\//, "an unbounded weight is not a rotation");
});

test("rotationOrder keeps the order of numeric model ids, in the router and in /mapping's reading", () => {
	const roles = { backend: { cli: ["pi", "claude", "codex"], hard: ["2", "1"], other: ["2", "1"] } };
	const merged = mergeRoleTableOverlay(table(roles), { roles: { backend: { rotationOrder: [["2", 1], ["1", 1]] } } });
	assert.deepEqual(placementOf(merged, "backend").rotation, [["2", 1], ["1", 1]]);
	const r = pickRoleModel({ table: merged, role: "backend", check: usable, advanceTurn: false });
	assert.equal(r.modelId, "2", "slot 1 is the first pair, not the smallest key");
	assert.match(r.line, /turn 1\/2/);
	// a later owner object without rotationOrder replaces the order again (the old merge)
	const legacy = mergeRoleTableOverlay(merged, { roles: { backend: { rotation: { "1": 1, "2": 2 } } } });
	assert.deepEqual(placementOf(legacy, "backend").rotation, [["1", 1], ["2", 2]]);
});

test("an owner table read on its own (no usable shipped table) still reads rotationOrder", () => {
	const roles = { backend: { cli: ["pi", "claude", "codex"], hard: [SOL, NEON], other: [SOL, NEON], rotation: { [SOL]: 1, [NEON]: 1 }, rotationOrder: [[NEON, 2], [SOL, 1]] } };
	const load = loadMergedRoleModelTable(() => "{ not json", () => JSON.stringify(table(roles)));
	assert.equal(load.ok, true);
	assert.deepEqual(placementOf(load.table, "backend").rotation, [[NEON, 2], [SOL, 1]]);
	assert.equal(pickRoleModel({ table: load.table, role: "backend", check: usable, advanceTurn: false }).modelId, NEON);
	// positive control: the shipped table and the owner's file together read it the same way
	const both = loadMergedRoleModelTable(() => JSON.stringify(table({ backend: { ...roles.backend, rotationOrder: undefined } })), () => JSON.stringify({ roles: { backend: { rotationOrder: [[NEON, 2], [SOL, 1]] } } }));
	assert.deepEqual(placementOf(both.table, "backend").rotation, [[NEON, 2], [SOL, 1]]);
});

test("resume re-reads the allowed candidates: a model /mapping took out of the role is not authorized again", () => {
	const base = table({ backend: { cli: ["pi", "claude", "codex"], hard: [SOL, NEON, SONNET], other: [SOL, NEON, SONNET], rotation: { [SOL]: 1, [NEON]: 1 } } });
	assert.deepEqual(tableRoleModels(base, "backend"), ["openai-codex/gpt-6.2-sol", "google-ai-ultra/gemini-4-neon", "anthropic/claude-sonnet-5-5"]);
	const session = applySession(base, new Map([["backend", { hard: [SOL, SONNET], other: [SOL, SONNET], rotation: [[SOL, 1], [SONNET, 1]] }]]));
	assert.deepEqual(tableRoleModels(session, "backend"), ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"]);
});
