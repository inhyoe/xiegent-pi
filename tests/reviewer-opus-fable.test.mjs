// 2026-12-11 owner decision (2026-12-11-role-mapping-design.md): a reviewer or verifier is Opus, Astra or Neon, nothing else;
// the reviewer takes equal turns in that order across independent candidates; thinking is Opus high, Astra and Neon xhigh.
// Pure tests of the picker (extensions/xiegent-task/role-routing.ts pickReviewModel) on the REAL repository table
// (config/role-model-table.json). Older tables are frozen in tests/fixtures/ for tests about the legacy company pair.
// Login state and limits come in as the `check` argument.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { companyOfRef, pickReviewModel } from "../extensions/xiegent-task/role-routing.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The owner's table adds the OpenAI pi names (a partial table merged over the shipped one); the reviewer lists are the shipped ones. */
const withOpenaiRefs = (t) => {
	for (const [id, m] of Object.entries(t.models)) if (m.company === "openai") m.pi = { ref: `openai/${id}`, canEdit: true };
	return t;
};
const REAL = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "role-model-table.json"), "utf8"));
const TABLE = withOpenaiRefs(structuredClone(REAL));
const LEGACY_55 = { ...structuredClone(TABLE), roles: JSON.parse(JSON.stringify(TABLE.roles).replaceAll("claude-opus-5-6", "claude-opus-5-5").replaceAll("claude-sonnet-5-6", "claude-sonnet-5-5")) };

const OPUS = "anthropic/claude-opus-5-6";
const SONNET = "anthropic/claude-sonnet-5-6";
// Opus 5.5 is a separate model from 5.6; agy Opus still runs 5.5. LEGACY_55 is the shipped table with its roles back on 5.5,
// so the Max 5.5 / agy 5.5 / second-account identity keeps its own proof.
const OPUS_55 = "anthropic/claude-opus-5-5";
const SONNET_55 = "anthropic/claude-sonnet-5-5";
const FABLE = "anthropic/claude-fable-5-2";
const ASTRA = "openai/gpt-6.3-astra";
const SOL = "openai/gpt-6.2-sol";
const NEON = "google-ai-ultra/gemini-4-neon";
/** Neon's agy twin (owner request 2026-12-22): directly behind native Neon, in its place while Neon rests after a limit. */
const AGY_NEON = "agy/gemini-4-neon-xhigh";
const AGY_OPUS = "agy/claude-opus-5-5-high";
const DEEPSEEK = "commandcode/deepseek/deepseek-v4.1-flash-fast";

const REVIEWER_TURN_KEY = Symbol.for("xiegent.reviewerTurn.v1");
const setTurn = (next) => {
	globalThis[REVIEWER_TURN_KEY] = { next };
};

/** Every ref usable except those in `resting` (a usage limit) or `noLogin`. */
const usable = ({ resting = [], noLogin = [] } = {}) => (ref) => (resting.includes(ref) ? "limit-rest" : noLogin.includes(ref) ? "no-login" : undefined);
const review = (implModel, check = usable(), extra = {}) => pickReviewModel({ table: TABLE, role: "reviewer", implModel, check, ...extra });
const verify = (implModel, reviewerModel, check = usable(), extra = {}) => pickReviewModel({ table: TABLE, role: "verifier", implModel, reviewerModel, check, ...extra });
const models = (route) => (route.ok ? route.candidates.map((c) => c.model) : []);

// ---------------------------------------------------------------- the shipped table

test("the shipped reviewer and verifier lists are Opus, Astra and Neon, for hard and other work alike", () => {
	for (const role of ["reviewer", "verifier"]) {
		assert.deepEqual(REAL.roles[role].hard, ["claude-opus-5-6", "gpt-6.3-astra", "gemini-4-neon"], `${role}.hard`);
		assert.deepEqual(REAL.roles[role].other, ["claude-opus-5-6", "gpt-6.3-astra", "gemini-4-neon"], `${role}.other`);
		assert.equal(REAL.roles[role].selection, "company-pair", `${role} is still picked by the pair rules`);
		assert.deepEqual(REAL.roles[role].effort, {
			rule: "range",
			min: "high",
			max: "xhigh",
			byModel: { "claude-opus-5-6": { min: "high", max: "high" }, "claude-opus-5-5": { min: "high", max: "high" }, "gpt-6.3-astra": { min: "xhigh", max: "xhigh" }, "gemini-4-neon": { min: "xhigh", max: "xhigh" } },
		});
	}
	assert.deepEqual(REAL.roles.reviewer.rotation, { "claude-opus-5-6": 1, "gpt-6.3-astra": 1, "gemini-4-neon": 1 });
	assert.deepEqual(Object.keys(REAL.roles.reviewer.rotation), ["claude-opus-5-6", "gpt-6.3-astra", "gemini-4-neon"]);
	assert.equal(REAL.roles.verifier.rotation, undefined);
	assert.match(REAL._comment, /2026-12-11/);
	assert.match(REAL._comment, /reviewer or verifier is Opus, Astra or Neon/);
});

// ---------------------------------------------------------------- criteria 1-3: the reviewer

test("B1: a Sonnet implementation rotates Astra and Neon, falls back when limited, and skips shipped Astra without Codex login", () => {
	setTurn(0);
	const r = review(SONNET);
	assert.equal(r.ok, true);
	assert.equal(r.model, ASTRA);
	assert.deepEqual(models(r), [ASTRA, NEON, AGY_NEON, OPUS]);
	assert.deepEqual(r.candidates.map((c) => c.low), [undefined, undefined, undefined, true]);
	assert.equal(r.thinking, "xhigh");
	assert.deepEqual(r.thinkingRange, { min: "xhigh", max: "xhigh" });
	assert.match(r.line, /turn 1\/2/);

	setTurn(1);
	const r2 = review(SONNET);
	assert.equal(r2.model, NEON);
	assert.deepEqual(models(r2), [NEON, AGY_NEON, ASTRA, OPUS]);
	assert.equal(r2.thinking, "xhigh");
	assert.match(r2.line, /turn 2\/2/);

	setTurn(0);
	const limited = review(SONNET, usable({ resting: [NEON] }));
	assert.equal(limited.model, ASTRA);
	assert.deepEqual(models(limited), [ASTRA, AGY_NEON, OPUS]);
	assert.deepEqual(limited.skipped.map((s) => [s.id, s.reason]), [["gemini-4-neon", "limit-rest"]]);

	setTurn(0);
	const bothLimited = review(SONNET, usable({ resting: [NEON, AGY_NEON, ASTRA] }));
	assert.equal(bothLimited.ok, true);
	assert.equal(bothLimited.model, OPUS);
	assert.deepEqual(models(bothLimited), [OPUS]);
	assert.equal(bothLimited.candidates[0].low, true);
	assert.equal(bothLimited.thinking, "high", "Opus reviews at high");
	assert.deepEqual(bothLimited.thinkingRange, { min: "high", max: "high" });
	assert.match(bothLimited.line, /low independence/);

	// The shipped table now includes Codex Astra; without its login only Neon and low-independence Opus remain.
	const codexAstra = "openai-codex/gpt-6.3-astra";
	setTurn(0);
	const shipped = review(SONNET, usable(), { table: REAL });
	assert.equal(shipped.ok, true);
	assert.deepEqual(models(shipped), [codexAstra, NEON, AGY_NEON, OPUS]);

	setTurn(0);
	const noLogin = review(SONNET, usable({ noLogin: [codexAstra] }), { table: REAL });
	assert.equal(noLogin.ok, true);
	assert.deepEqual(models(noLogin), [NEON, AGY_NEON, OPUS]);
	assert.equal(noLogin.candidates[2].low, true);
});

test("B2: an Opus implementation is reviewed by Neon and Astra only, on every path and account; both resting leaves NO_REVIEWER", () => {
	for (const [table, impls] of [[TABLE, [OPUS, "anthropic-work/claude-opus-5-6"]], [LEGACY_55, [OPUS_55, AGY_OPUS, "anthropic-work/claude-opus-5-5"]]]) {
		for (const impl of impls) {
			const accounts = new Map([["anthropic-work", "anthropic"]]);
			setTurn(0);
			const r = review(impl, usable(), { accounts, table });
			assert.equal(r.ok, true, impl);
			assert.deepEqual(models(r), [ASTRA, NEON, AGY_NEON], impl);
			assert.equal(r.candidates.some((c) => c.low), false, impl);
			// Both independent models resting: Opus itself is excluded on every path/account, so there is no reviewer.
			setTurn(0);
			const none = review(impl, usable({ resting: [NEON, AGY_NEON, ASTRA] }), { accounts, table });
			assert.equal(none.ok, false, `${impl}: both Neon and Astra resting`);
			assert.match(none.line, /no usable upper model/);
		}
	}
	// Distinct versions: an Opus 5.5 implementation (Max or agy) may be reviewed by Opus 5.6, but only as low independence.
	for (const impl of [OPUS_55, AGY_OPUS]) {
		setTurn(0);
		const r = review(impl);
		assert.deepEqual(models(r), [ASTRA, NEON, AGY_NEON, OPUS], impl);
		assert.equal(r.candidates[3].low, true, impl);
	}
	// A Fable implementation still rotates Neon and Astra independently, with Opus as low-independence fallback.
	setTurn(0);
	assert.deepEqual(models(review(FABLE)), [ASTRA, NEON, AGY_NEON, OPUS]);
});

test("B3: an Astra, Sol or Neon implementation is reviewed by independent companies via rotation, skipping resting models", () => {
	assert.equal(companyOfRef(TABLE, NEON), "google");
	setTurn(0);
	const rAstra = review(ASTRA);
	assert.equal(rAstra.ok, true);
	assert.deepEqual(models(rAstra), [OPUS, NEON, AGY_NEON]);
	assert.equal(rAstra.candidates.some((c) => c.low), false, "Astra: only other companies");
	setTurn(0);
	assert.deepEqual(models(review(ASTRA, usable({ resting: [OPUS] }))), [NEON, AGY_NEON], "Astra: Opus at its limit");

	setTurn(0);
	const rSol = review(SOL);
	assert.equal(rSol.ok, true);
	assert.deepEqual(models(rSol), [OPUS, NEON, AGY_NEON, ASTRA]);
	assert.deepEqual(rSol.candidates.map((c) => c.low), [undefined, undefined, undefined, true], "Sol: Astra is same-company low independence");
	setTurn(0);
	assert.deepEqual(models(review(SOL, usable({ resting: [OPUS] }))), [NEON, AGY_NEON, ASTRA], "Sol: Opus at its limit");

	setTurn(0);
	const rNeon = review(NEON);
	assert.equal(rNeon.ok, true);
	assert.deepEqual(models(rNeon), [OPUS, ASTRA]);
	assert.equal(rNeon.candidates.some((c) => c.low), false, "Neon: only other companies");
	setTurn(0);
	assert.deepEqual(models(review(NEON, usable({ resting: [OPUS] }))), [ASTRA], "Neon: Opus at its limit");
});

test("B3b: an implementation model the table does not know takes equal turns Opus, Astra, Neon", () => {
	setTurn(0);
	const r0 = review("local/custom-model");
	assert.deepEqual(models(r0), [OPUS, ASTRA, NEON, AGY_NEON]);
	assert.match(r0.line, /turn 1\/3/);
	assert.equal(r0.thinking, "high", "Opus reviews at high");
	setTurn(1);
	const r1 = review(undefined);
	assert.deepEqual(models(r1), [ASTRA, NEON, AGY_NEON, OPUS]);
	assert.match(r1.line, /turn 2\/3/);
	setTurn(2);
	const r2 = review(undefined);
	assert.deepEqual(models(r2), [NEON, AGY_NEON, OPUS, ASTRA]);
	assert.match(r2.line, /turn 3\/3/);
	// The cycle repeats from a preset counter: Opus, Astra, Neon, Opus, ...
	setTurn(3);
	const cycle = [];
	for (let i = 0; i < 6; i++) cycle.push(review(undefined).model);
	assert.deepEqual(cycle, [OPUS, ASTRA, NEON, OPUS, ASTRA, NEON]);
});

// ---------------------------------------------------------------- criterion 4: nothing else is ever picked

test("B4: with Opus, Neon (agy Neon too) and Astra all at their limit (or not logged in) there is no reviewer, whatever the implementation", () => {
	for (const impl of [SONNET, OPUS, FABLE, ASTRA, SOL, NEON, AGY_OPUS, DEEPSEEK, "local/custom-model", undefined]) {
		for (const check of [usable({ resting: [OPUS, NEON, AGY_NEON, ASTRA] }), usable({ noLogin: [OPUS, NEON, ASTRA] })]) {
			for (const lastResort of [false, true]) {
				setTurn(0);
				const r = review(impl, check, { lastResort });
				assert.equal(r.ok, false, `${impl} lastResort=${lastResort}: no DeepSeek, agy, Sonnet, Fable or Sol stands in`);
				assert.match(r.line, /no usable upper model/);
			}
		}
	}
});

test("B4b: no agy model but Neon's twin, and no Fable, Sonnet, Sol, Terra or DeepSeek model is ever a reviewer or verifier candidate, hard or not", () => {
	const allowed = new Set([OPUS, NEON, AGY_NEON, ASTRA]);
	for (const impl of [SONNET, OPUS, FABLE, ASTRA, SOL, NEON, AGY_OPUS, DEEPSEEK, "local/custom-model", undefined]) {
		for (const hard of [true, false]) {
			for (const lastResort of [false, true]) {
				setTurn(0);
				const r = review(impl, usable(), { hard, lastResort });
				for (const m of models(r)) assert.ok(allowed.has(m), `reviewer for ${impl}: ${m}`);
				for (const reviewerModel of [OPUS, FABLE, ASTRA, NEON, AGY_OPUS, DEEPSEEK, undefined]) {
					const v = verify(impl, reviewerModel, usable(), { hard, lastResort });
					for (const m of models(v)) assert.ok(allowed.has(m), `verifier for ${impl} after ${reviewerModel}: ${m}`);
				}
			}
		}
	}
});

// ---------------------------------------------------------------- criterion 5: the verifier

test("B5: Sonnet implementation: verifier picks the third company first (Astra after Neon, Neon after Astra), thinking by the picked model", () => {
	const afterNeon = verify(SONNET, NEON);
	assert.equal(afterNeon.ok, true);
	assert.deepEqual(models(afterNeon), [ASTRA, OPUS]);
	assert.equal(afterNeon.candidates[0].low, undefined);
	assert.equal(afterNeon.candidates[1].low, true);
	assert.equal(afterNeon.thinking, "xhigh");
	assert.deepEqual(afterNeon.thinkingRange, { min: "xhigh", max: "xhigh" });
	const opusVerifier = verify(ASTRA, NEON);
	assert.equal(opusVerifier.model, OPUS);
	assert.equal(opusVerifier.thinking, "high");
	assert.deepEqual(opusVerifier.thinkingRange, { min: "high", max: "high" });

	const afterAstra = verify(SONNET, ASTRA);
	assert.equal(afterAstra.ok, true);
	assert.deepEqual(models(afterAstra), [NEON, AGY_NEON, OPUS]);
	assert.deepEqual(afterAstra.candidates.map((c) => c.low), [undefined, undefined, true]);

	const afterOpus = verify(SONNET, OPUS);
	assert.equal(afterOpus.ok, true);
	assert.deepEqual(models(afterOpus), [NEON, AGY_NEON, ASTRA]);
	assert.match(afterOpus.line, /low independence/);
});

test("B5: the verifier never lands on the reviewer's model or the implementation's, on any path or account", () => {
	const accounts = new Map([["anthropic-work", "anthropic"]]);
	for (const [table, impl, reviewers] of [[TABLE, SONNET, [OPUS, "anthropic-work/claude-opus-5-6"]], [LEGACY_55, SONNET_55, [OPUS_55, AGY_OPUS, "anthropic-work/claude-opus-5-5"]]]) {
		for (const reviewerModel of reviewers) assert.deepEqual(models(verify(impl, reviewerModel, usable(), { accounts, table })), [NEON, AGY_NEON, ASTRA], reviewerModel);
	}
	// Distinct versions: after an agy Opus 5.5 reviewer, Opus 5.6 stays a verifier candidate.
	assert.ok(models(verify(SONNET, AGY_OPUS)).includes(OPUS));
	assert.deepEqual(models(verify(ASTRA, OPUS)), [NEON, AGY_NEON], "Astra implementation, Opus reviewer");
	assert.deepEqual(models(verify(ASTRA, NEON)), [OPUS], "Astra implementation, Neon reviewer");
	assert.deepEqual(models(verify(NEON, OPUS)), [ASTRA], "Neon implementation, Opus reviewer");
	assert.deepEqual(models(verify(OPUS, NEON)), [ASTRA], "Opus implementation, Neon reviewer");
	for (const hard of [true, false]) {
		assert.deepEqual(models(verify(SONNET, NEON, usable(), { hard })), [ASTRA, OPUS], `hard=${hard}`);
	}
});

test("B5: shipped Codex Astra verifies Opus + Neon; no remaining candidate (including when Astra lacks a ref) sets noCandidate", () => {
	for (const [table, impl] of [[TABLE, OPUS], [TABLE, "anthropic-work/claude-opus-5-6"], [LEGACY_55, OPUS_55], [LEGACY_55, AGY_OPUS], [LEGACY_55, "anthropic-work/claude-opus-5-5"]]) {
		const r = verify(impl, NEON, usable({ resting: [ASTRA] }), { accounts: new Map([["anthropic-work", "anthropic"]]), table });
		assert.equal(r.ok, false, impl);
		assert.equal(r.noCandidate, true, `${impl}: the caller can tell nothing could be picked from a bad request`);
		assert.match(r.line, /no usable candidate/);
	}
	const shipped = verify(OPUS, NEON, usable(), { table: REAL });
	assert.equal(shipped.ok, true);
	assert.deepEqual(models(shipped), ["openai-codex/gpt-6.3-astra"]);

	const withoutAstraRef = structuredClone(REAL);
	delete withoutAstraRef.models["gpt-6.3-astra"].pi.ref;
	const none = verify(OPUS, NEON, usable(), { table: withoutAstraRef });
	assert.equal(none.ok, false);
	assert.equal(none.noCandidate, true);

	// Every remaining model at its limit leaves nothing too: still the no-candidate case.
	const limited = verify(SONNET, OPUS, usable({ resting: [NEON, AGY_NEON, ASTRA] }));
	assert.equal(limited.ok, false);
	assert.equal(limited.noCandidate, true);
});

test("B5: the verifier failures other than no candidate stay as they were (the caller keeps its mapping)", () => {
	// an implementation model the table does not know
	for (const impl of ["local/custom-model", undefined]) {
		const r = verify(impl, OPUS);
		assert.equal(r.ok, false);
		assert.equal(r.noCandidate, undefined, `${impl}`);
	}
	// not a company-pair role
	const wrong = pickReviewModel({ table: TABLE, role: "backend", implModel: SONNET, reviewerModel: OPUS, check: usable() });
	assert.equal(wrong.ok, false);
	assert.equal(wrong.noCandidate, undefined);
	// a reviewer failure is not marked either: the caller already treats every reviewer failure as no reviewer
	setTurn(0);
	assert.equal(review(SONNET, usable({ resting: [OPUS, NEON, AGY_NEON, ASTRA] })).noCandidate, undefined);
});

test("B5: a verifier whose reviewer model the table does not know still excludes the implementation and picks from Opus, Neon and Astra", () => {
	const r = verify(OPUS, "local/unknown-reviewer");
	assert.equal(r.ok, true);
	assert.deepEqual(models(r), [NEON, AGY_NEON, ASTRA]);
	assert.match(r.line, /low independence/);
});

test("B6: independent pairs pick a third-company verifier, including shipped Codex Astra when logged in", () => {
	const pairs = [
		[SONNET, NEON, "openai", ASTRA],
		[SONNET, ASTRA, "google", NEON],
		[OPUS, NEON, "openai", ASTRA],
		[OPUS, ASTRA, "google", NEON],
		[SOL, OPUS, "google", NEON],
		[SOL, NEON, "anthropic", OPUS],
		[NEON, OPUS, "openai", ASTRA],
		[NEON, ASTRA, "anthropic", OPUS],
	];
	for (const [impl, reviewerModel, wantCompany, wantModel] of pairs) {
		const v = verify(impl, reviewerModel);
		assert.equal(v.ok, true, `${impl} after ${reviewerModel}`);
		assert.equal(v.model, wantModel, `${impl} after ${reviewerModel}`);
		assert.equal(v.candidates[0].company, wantCompany, `${impl} after ${reviewerModel}`);
		assert.equal(v.candidates[0].low, undefined, `${impl} after ${reviewerModel}: independent third company`);
	}
	const codexAstra = "openai-codex/gpt-6.3-astra";
	const shipped = verify(SONNET, NEON, usable(), { table: REAL });
	assert.equal(shipped.ok, true);
	assert.equal(shipped.model, codexAstra);
	assert.equal(shipped.candidates[0].company, "openai");
	assert.equal(shipped.candidates[0].low, undefined);

	// Without Codex login, Sonnet + Neon has no third company and drops to low-independence Opus.
	const noLogin = verify(SONNET, NEON, usable({ noLogin: [codexAstra] }), { table: REAL });
	assert.equal(noLogin.ok, true);
	assert.equal(noLogin.model, OPUS);
	assert.equal(noLogin.candidates[0].low, true);
});
