// 2026-12-09 owner decision (plans/2026-12-09-adversarial-fixes.md, unit B): a reviewer or verifier is Opus or Fable, nothing else.
// Pure tests of the picker (extensions/xiegent-task/role-routing.ts pickReviewModel) on the REAL repository table
// (config/role-model-table.json). The table before this decision is frozen in tests/fixtures/ for the tests about the company pair
// itself (limit-handoff, role-routing, ...). Login state and limits come in as the `check` argument.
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

const OPUS = "anthropic/claude-opus-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const FABLE = "anthropic/claude-fable-5-2";
const ASTRA = "openai/gpt-6.2-astra";
const SOL = "openai/gpt-6.2-sol";
const NEON = "google-ai-ultra/gemini-4-neon";
const AGY_OPUS = "agy/claude-opus-5-5-high";
const DEEPSEEK = "commandcode/deepseek/deepseek-v4.1-flash-fast";

/** Every ref usable except those in `resting` (a usage limit) or `noLogin`. */
const usable = ({ resting = [], noLogin = [] } = {}) => (ref) => (resting.includes(ref) ? "limit-rest" : noLogin.includes(ref) ? "no-login" : undefined);
const review = (implModel, check = usable(), extra = {}) => pickReviewModel({ table: TABLE, role: "reviewer", implModel, check, ...extra });
const verify = (implModel, reviewerModel, check = usable(), extra = {}) => pickReviewModel({ table: TABLE, role: "verifier", implModel, reviewerModel, check, ...extra });
const models = (route) => (route.ok ? route.candidates.map((c) => c.model) : []);

// ---------------------------------------------------------------- the shipped table

test("the shipped reviewer and verifier lists are Opus and Fable, for hard and other work alike", () => {
	for (const role of ["reviewer", "verifier"]) {
		assert.deepEqual(REAL.roles[role].hard, ["claude-opus-5-5", "claude-fable-5-2"], `${role}.hard`);
		assert.deepEqual(REAL.roles[role].other, ["claude-opus-5-5", "claude-fable-5-2"], `${role}.other`);
		assert.equal(REAL.roles[role].selection, "company-pair", `${role} is still picked by the pair rules`);
		assert.deepEqual(REAL.roles[role].effort, { rule: "fixed", value: "xhigh" });
	}
	assert.match(REAL._comment, /2026-12-09/);
	assert.match(REAL._comment, /reviewer or verifier is Opus or Fable/);
});

// ---------------------------------------------------------------- criteria 1-3: the reviewer

test("B1: a Sonnet implementation is reviewed by Opus, and by Fable once Opus is at its limit", () => {
	const r = review(SONNET);
	assert.equal(r.ok, true);
	assert.equal(r.model, OPUS);
	assert.deepEqual(models(r), [OPUS, FABLE]);
	assert.equal(r.thinking, "xhigh");
	const limited = review(SONNET, usable({ resting: [OPUS] }));
	assert.equal(limited.model, FABLE);
	assert.deepEqual(models(limited), [FABLE]);
	assert.deepEqual(limited.skipped.map((s) => [s.id, s.reason]), [["claude-opus-5-5", "limit-rest"]]);
});

test("B2: an Opus implementation is reviewed by Fable, on every path and account the Opus ran on", () => {
	for (const impl of [OPUS, AGY_OPUS, "anthropic-work/claude-opus-5-5"]) {
		const accounts = new Map([["anthropic-work", "anthropic"]]);
		const r = review(impl, usable(), { accounts });
		assert.equal(r.ok, true, impl);
		assert.deepEqual(models(r), [FABLE], impl);
	}
	// a Fable implementation is reviewed by Opus
	assert.deepEqual(models(review(FABLE)), [OPUS]);
});

test("B3: an Astra or Neon implementation is reviewed by Opus, then Fable; with Opus at its limit by Fable", () => {
	assert.equal(companyOfRef(TABLE, NEON), "google");
	for (const impl of [ASTRA, SOL, NEON]) {
		const r = review(impl);
		assert.equal(r.ok, true, impl);
		assert.deepEqual(models(r), [OPUS, FABLE], impl);
		assert.equal(r.candidates.some((c) => c.low), false, `${impl}: another company, so not low independence`);
		assert.deepEqual(models(review(impl, usable({ resting: [OPUS] }))), [FABLE], `${impl}: Opus at its limit`);
	}
});

test("B3b: an implementation model the table does not know is reviewed by Opus or Fable as well", () => {
	assert.deepEqual(models(review("local/custom-model")), [OPUS, FABLE]);
	assert.deepEqual(models(review(undefined)), [OPUS, FABLE]);
});

// ---------------------------------------------------------------- criterion 4: nothing else is ever picked

test("B4: with Opus and Fable both at their limit (or not logged in) there is no reviewer, whatever the implementation", () => {
	for (const impl of [SONNET, OPUS, FABLE, ASTRA, SOL, NEON, AGY_OPUS, DEEPSEEK, "local/custom-model", undefined]) {
		for (const check of [usable({ resting: [OPUS, FABLE] }), usable({ noLogin: [OPUS, FABLE] })]) {
			for (const lastResort of [false, true]) {
				const r = review(impl, check, { lastResort });
				assert.equal(r.ok, false, `${impl} lastResort=${lastResort}: no DeepSeek, agy, Astra or Neon stands in`);
				assert.match(r.line, /no usable upper model/);
			}
		}
	}
});

test("B4b: no agy, OpenAI or DeepSeek model is ever a reviewer or verifier candidate, hard or not", () => {
	const allowed = new Set([OPUS, FABLE]);
	for (const impl of [SONNET, OPUS, FABLE, ASTRA, SOL, NEON, AGY_OPUS, DEEPSEEK, "local/custom-model", undefined]) {
		for (const hard of [true, false]) {
			for (const lastResort of [false, true]) {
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

test("B5: Sonnet implementation: a verifier after an Opus reviewer is Fable, after a Fable reviewer it is Opus", () => {
	const afterOpus = verify(SONNET, OPUS);
	assert.equal(afterOpus.ok, true);
	assert.deepEqual(models(afterOpus), [FABLE]);
	assert.equal(afterOpus.thinking, "xhigh");
	const afterFable = verify(SONNET, FABLE);
	assert.equal(afterFable.ok, true);
	assert.deepEqual(models(afterFable), [OPUS]);
});

test("B5: the verifier never lands on the reviewer's model or the implementation's, on any path or account", () => {
	const accounts = new Map([["anthropic-work", "anthropic"]]);
	for (const reviewerModel of [OPUS, AGY_OPUS, "anthropic-work/claude-opus-5-5"]) {
		assert.deepEqual(models(verify(SONNET, reviewerModel, usable(), { accounts })), [FABLE], reviewerModel);
	}
	assert.deepEqual(models(verify(ASTRA, OPUS)), [FABLE], "Astra implementation, Opus reviewer");
	assert.deepEqual(models(verify(ASTRA, FABLE)), [OPUS], "Astra implementation, Fable reviewer");
	assert.deepEqual(models(verify(NEON, OPUS)), [FABLE], "Neon implementation, Opus reviewer");
	assert.deepEqual(models(verify(FABLE, OPUS)), [], "Fable implementation, Opus reviewer: nothing is left");
	for (const hard of [true, false]) {
		assert.deepEqual(models(verify(SONNET, OPUS, usable(), { hard })), [FABLE], `hard=${hard}`);
	}
});

test("B5: an Opus implementation with a Fable reviewer has no verifier candidate; the failure says so", () => {
	for (const impl of [OPUS, AGY_OPUS, "anthropic-work/claude-opus-5-5"]) {
		const r = verify(impl, FABLE, usable(), { accounts: new Map([["anthropic-work", "anthropic"]]) });
		assert.equal(r.ok, false, impl);
		assert.equal(r.noCandidate, true, `${impl}: the caller can tell nothing could be picked from a bad request`);
		assert.match(r.line, /no usable candidate/);
	}
	// the other model at its limit leaves nothing too: still the no-candidate case
	const limited = verify(SONNET, OPUS, usable({ resting: [FABLE] }));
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
	assert.equal(review(SONNET, usable({ resting: [OPUS, FABLE] })).noCandidate, undefined);
});

test("B5: a verifier whose reviewer model the table does not know still excludes the implementation and picks from Opus and Fable", () => {
	const r = verify(OPUS, "local/unknown-reviewer");
	assert.equal(r.ok, true);
	assert.deepEqual(models(r), [FABLE]);
	assert.match(r.line, /low independence/);
});

test("B6: every verifier candidate is Anthropic, the reviewer's company, so the second reviewer of a panel (#93, needs a third company) cannot be picked on the shipped table", () => {
	for (const impl of [SONNET, OPUS, FABLE, ASTRA, SOL, NEON, DEEPSEEK]) {
		for (const reviewerModel of [OPUS, FABLE]) {
			const v = verify(impl, reviewerModel);
			for (const c of v.ok ? v.candidates : []) {
				assert.equal(c.company, "anthropic", `${impl} after ${reviewerModel}`);
				assert.equal(c.low, true, `${impl} after ${reviewerModel}: never an independent peer`);
			}
		}
	}
});
