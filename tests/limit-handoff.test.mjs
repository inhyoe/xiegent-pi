// Mode A, usage limit (429) in a running child: hand over to the next candidate of the role table
// (orca-xiegent spec 2026-12-04, sections 1-3 "다음 순서로 넘기는 때", 2-1 company pairs, 4-A).
// Pure parts (role-routing.ts: candidates, nextOnLimit, pickReviewModel) and the retrier (retry.ts, limitRoute).
// No model is called: children and git heads are fakes passed in as arguments.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { companyOfRef, nextOnLimit, pickReviewModel, pickRoleModel } from "../extensions/xiegent-task/role-routing.ts";
import { createRetrier, limitKind } from "../extensions/xiegent-task/retry.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The shipped table names no pi model for OpenAI (an owner's ~/.pi/agent/role-model-table.json can): these tests route them as `openai/<id>`. */
const withOpenaiRefs = (t) => {
	for (const [id, m] of Object.entries(t.models)) if (m.company === "openai") m.pi = { ref: `openai/${id}`, canEdit: true };
	return t;
};
// The table before the 2026-12-09 owner decision (review = Opus or Fable): the company-pair behavior these tests are about.
const TABLE = withOpenaiRefs(JSON.parse(fs.readFileSync(path.join(ROOT, "tests", "fixtures", "role-model-table.before-opus-fable.json"), "utf8")));

const OPUS = "anthropic/claude-opus-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const ASTRA = "openai/gpt-6.2-astra";
const SOL = "openai/gpt-6.2-sol";
const NEON = "agy/gemini-4-neon-xhigh";

const allLogged = () => undefined; // every provider logged in and known
const company = (ref) => companyOfRef(TABLE, ref);

// ---------------------------------------------------------------- company of a model ref

test("L0: companyOfRef reads table ids, pi refs, agy effort suffixes and account providers; unknown stays undefined", () => {
	assert.equal(company(OPUS), "anthropic");
	assert.equal(company("claude-opus-5-5"), "anthropic");
	assert.equal(company(SOL), "openai");
	assert.equal(company("agy/gemini-4-neon"), "google");
	assert.equal(company(NEON), "google");
	assert.equal(company("agy/gemini-4-hydrogen-medium"), "google");
	assert.equal(company("commandcode/deepseek/deepseek-v4.1-flash-fast"), "deepseek");
	// Balanced spec R1: the agy paths of Opus and Sonnet are Anthropic too.
	assert.equal(company("agy/claude-opus-5-5-high"), "anthropic");
	assert.equal(company("agy/claude-sonnet-5-5-high"), "anthropic");
	assert.equal(companyOfRef(TABLE, "anthropic-work/claude-sonnet-5-5", new Map([["anthropic-work", "anthropic"]])), "anthropic");
	assert.equal(company("anthropic-work/claude-sonnet-5-5"), undefined, "an account name is unknown without the accounts map");
	for (const bad of [undefined, "", "   ", "__proto__", "constructor", "openai/gpt-9", "agy/gemini-4-neonx", "agy/gemini-4-neon-bogus"]) {
		assert.equal(companyOfRef(TABLE, bad), undefined, String(bad));
	}
});

// ---------------------------------------------------------------- candidates of a role route

test("L1: pickRoleModel lists every usable candidate in table order (first = the chosen model)", () => {
	const r = pickRoleModel({ table: TABLE, role: "backend", hard: true, check: allLogged });
	assert.equal(r.ok, true);
	// Balanced spec R1: Astra -> Max Opus (agy Opus stays out while the agy write pass-list is empty).
	assert.deepEqual(r.candidates.map((c) => c.model), [ASTRA, OPUS]);
	assert.deepEqual(r.candidates.map((c) => c.company), ["openai", "anthropic"]);
	assert.equal(r.model, r.candidates[0].model);
	const noOpenai = pickRoleModel({ table: TABLE, role: "backend", hard: true, check: (ref) => (ref.startsWith("openai/") ? "no-login" : undefined) });
	assert.deepEqual(noOpenai.candidates.map((c) => c.model), [OPUS], "an unusable candidate is not offered as a handover target");
	const one = pickRoleModel({ table: TABLE, role: "frontend", hard: false, check: allLogged });
	assert.deepEqual(one.candidates.map((c) => c.model), [SONNET], "a role with a single candidate has a one-entry list");
});

// ---------------------------------------------------------------- nextOnLimit

const cands = [
	{ model: ASTRA, company: "openai" },
	{ model: SOL, company: "openai" },
	{ model: OPUS, company: "anthropic" },
];
const never = () => false;

test("L2: before any commit the next candidate is the next one in table order, even of another company", () => {
	const r = nextOnLimit({ candidates: cands, current: ASTRA, committed: false, resting: never });
	assert.equal(r.ok, true);
	assert.equal(r.model, SOL);
	const second = nextOnLimit({ candidates: cands, current: ASTRA, committed: false, resting: (m) => m === SOL });
	assert.equal(second.model, OPUS, "a candidate that is resting after its own limit is passed over");
	assert.match(second.line, /before any commit/);
});

test("L3: after a commit the company is kept: same-company next candidate, otherwise stop (decided by spec 1-3: never switch company once the PR has a commit)", () => {
	const same = nextOnLimit({ candidates: cands, current: ASTRA, committed: true, resting: never });
	assert.equal(same.ok, true);
	assert.equal(same.model, SOL, "same company, next in order");
	const stop = nextOnLimit({ candidates: cands, current: SOL, committed: true, resting: never });
	assert.equal(stop.ok, false);
	assert.equal(stop.reason, "committed-no-same-company");
	assert.match(stop.line, /commit/);
	assert.match(stop.line, /same company|company/);
	const stopOpus = nextOnLimit({ candidates: cands, current: OPUS, committed: true, resting: never });
	assert.equal(stopOpus.ok, false, "the last candidate has nothing after it");
});

test("L4: every later candidate limited -> stop with the reason all-limited (no loop back to a limited model)", () => {
	const r = nextOnLimit({ candidates: cands, current: ASTRA, committed: false, resting: () => true });
	assert.equal(r.ok, false);
	assert.equal(r.reason, "all-limited");
	const last = nextOnLimit({ candidates: cands, current: OPUS, committed: false, resting: never });
	assert.equal(last.ok, false, "nothing after the last candidate; earlier ones already hit their limit");
});

test("L5: edges: a single-candidate role, a current model that is not in the list, an empty list, hostile entries", () => {
	assert.equal(nextOnLimit({ candidates: [{ model: OPUS, company: "anthropic" }], current: OPUS, committed: false, resting: never }).ok, false);
	const unknownCurrent = nextOnLimit({ candidates: cands, current: "p/other", committed: false, resting: never });
	assert.equal(unknownCurrent.ok, true);
	assert.equal(unknownCurrent.model, ASTRA, "not in the list: start from the top of the list");
	assert.equal(nextOnLimit({ candidates: [], current: ASTRA, committed: false, resting: never }).ok, false);
	assert.equal(nextOnLimit({ candidates: undefined, current: ASTRA, committed: false, resting: never }).ok, false);
	const hostile = nextOnLimit({ candidates: [{ model: "", company: "x" }, null, { model: ASTRA }, { model: SOL, company: "openai" }], current: undefined, committed: false, resting: never });
	assert.equal(hostile.ok, true);
	assert.equal(hostile.model, ASTRA, "an entry with no usable model is skipped; a missing company does not crash");
});

// ---------------------------------------------------------------- 429 wording (the retrier's own classifier decides)

test("L6: 429 wording variants all read as a usage limit; non-limit failures do not", () => {
	for (const text of [
		"429 Too Many Requests",
		"HTTP 429",
		"Rate limit reached for gpt-6.2-astra",
		"RATE_LIMIT_ERROR: slow down",
		"rate-limited by upstream",
		"You exceeded your current quota",
		"Usage limit reached; resets at 2099-01-01T00:00:00Z",
		"too many requests",
		"error 429: try again later",
		"Error: 429",
	]) {
		assert.equal(limitKind(text), "quota", text);
	}
	for (const text of ["exit code 1", "timed out after 20 min", "Error 4290", "request 1429 failed", "finished without a text answer", "TypeError: x is not a function"]) {
		assert.equal(limitKind(text), undefined, text);
	}
});

// ---------------------------------------------------------------- retrier handover

function makeRetrier(script, opts = {}) {
	const calls = [];
	const heads = { value: opts.startHead ?? "h0" };
	const rests = opts.rests ?? new Map();
	const notes = [];
	const runChild = async (spec, state) => {
		const step = script[calls.length] ?? { ok: true };
		calls.push({ model: spec.model, prompt: spec.prompt });
		state.usage.toolCalls += step.tools ?? 0;
		if (step.commit) heads.value = `h${calls.length}`;
		Object.assign(state, step.ok ? { status: "completed", output: "done" } : { status: "error", error: step.error, limit: step.limit ?? limitKind(step.error) });
		return state;
	};
	const { runWithRetry } = createRetrier({
		runChild,
		rests,
		maskModel: (x) => x,
		isDone: (s) => ["completed", "error", "cancelled"].includes(s.status),
		headOf: opts.noHead ? undefined : (cwd) => (cwd === "/work" ? heads.value : undefined),
		note: (line) => notes.push(line),
	});
	return { runWithRetry, calls, rests, notes };
}
const freshState = () => ({ status: "queued", items: [], output: "", usage: { toolCalls: 0 }, failures: 0 });
const routed = (over = {}) => ({
	label: "t",
	target: "agent:backend",
	prompt: "do task",
	tools: ["read", "edit", "bash"],
	cwd: "/work",
	model: ASTRA,
	fallback: [SONNET],
	limitRoute: { role: "backend", candidates: [{ model: ASTRA, company: "openai" }, { model: SOL, company: "openai" }, { model: OPUS, company: "anthropic" }] },
	...over,
});
const E429 = "429 Too Many Requests";

test("S1: 429 before any commit -> the next table candidate, with a one-line reason", async () => {
	const r = makeRetrier([{ error: E429, tools: 2 }, { ok: true }]);
	const s = await r.runWithRetry(routed(), freshState(), 1, 0, undefined, () => {});
	assert.equal(s.status, "completed");
	assert.deepEqual(r.calls.map((c) => c.model), [ASTRA, SOL]);
	const reasons = s.items.filter((i) => /limit|server rejected/i.test(i.text ?? ""));
	assert.equal(reasons.length, 1, "exactly one reason line per handover");
	assert.match(reasons[0].text, /before any commit/);
	assert.match(reasons[0].text, /server rejected \(429\), not a confirmed quota on /);
	assert.doesNotMatch(reasons[0].text, /usage limit/);
	assert.match(reasons[0].text, new RegExp(SOL));
	assert.equal(r.notes.length, 1);
	assert.match(r.calls[1].prompt, /usage limit/, "edits were made: the next child is told to check git status first");
});

test("S1b: a 429 body that states a quota and reset keeps the usage limit wording", async () => {
	const r = makeRetrier([{ error: "429 quota exceeded, resets at 2026-12-09T00:00:00Z", tools: 2 }, { ok: true }]);
	const s = await r.runWithRetry(routed(), freshState(), 1, 0, undefined, () => {});
	assert.equal(s.status, "completed");
	assert.deepEqual(r.calls.map((c) => c.model), [ASTRA, SOL]);
	assert.match(r.notes[0], /usage limit on .*before any commit/);
	assert.doesNotMatch(r.notes[0], /server rejected/);
});

test("S1c: limitRoute wording rules hold for RESOURCE_EXHAUSTED, quota_exceeded, missing error body, no-candidates and unreadable git HEAD", async () => {
	// Unconfirmed RESOURCE_EXHAUSTED -> server rejected wording
	const resEx = makeRetrier([{ error: "RESOURCE_EXHAUSTED", tools: 1 }, { ok: true }]);
	const sResEx = await resEx.runWithRetry(routed(), freshState(), 1, 0, undefined, () => {});
	assert.equal(sResEx.status, "completed");
	assert.match(resEx.notes[0], /server rejected \(429\), not a confirmed quota on .*before any commit/);
	assert.doesNotMatch(resEx.notes[0], /usage limit/);

	// Confirmed quota_exceeded and missing error body (undefined) -> usage limit wording without throwing
	for (const step of [{ error: "429 quota_exceeded", tools: 1 }, { error: "quota_exceeded", tools: 1 }, { error: undefined, limit: "quota", tools: 1 }]) {
		const r = makeRetrier([step, { ok: true }]);
		const s = await r.runWithRetry(routed(), freshState(), 1, 0, undefined, () => {});
		assert.equal(s.status, "completed", String(step.error));
		assert.match(r.notes[0], /usage limit on .*before any commit/, String(step.error));
		assert.doesNotMatch(r.notes[0], /server rejected/, String(step.error));
	}

	// no-candidates with bare 429 -> server rejected wording
	const empty = makeRetrier([{ error: E429 }]);
	const sEmpty = await empty.runWithRetry(routed({ limitRoute: { role: "backend", candidates: [] } }), freshState(), 1, 0, undefined, () => {});
	assert.equal(sEmpty.status, "error");
	assert.match(empty.notes[0], /server rejected \(429\), not a confirmed quota on .*no other candidate/);
	assert.doesNotMatch(empty.notes[0], /usage limit/);

	// Unreadable git HEAD twice (commitCheckFailed): bare 429 -> server rejected; confirmed quota -> usage limit
	for (const [error, want, forbid] of [
		[E429, /server rejected \(429\), not a confirmed quota on .*unable to verify commit status/, /usage limit/],
		["429 quota exceeded, resets at 2026-12-09T00:00:00Z", /usage limit on .*unable to verify commit status/, /server rejected/],
	]) {
		const heads = ["a".repeat(40), undefined, undefined];
		let i = 0;
		const notes = [];
		const { runWithRetry } = createRetrier({
			runChild: async (_spec, state) => Object.assign(state, { status: "error", error, limit: "quota" }),
			rests: new Map(),
			maskModel: (x) => x,
			headOf: async () => heads[i++],
			note: (line) => notes.push(line),
		});
		const s = await runWithRetry(routed(), freshState(), 1, 0, undefined, () => {});
		assert.equal(s.status, "error");
		assert.match(notes[0], want, error);
		assert.doesNotMatch(notes[0], forbid, error);
		assert.match(s.error, want, error);
		assert.doesNotMatch(s.error, forbid, error);
	}
});

test("S2: 429 after the child made a commit -> same company only; no same-company model left -> stop and tell a human", async () => {
	// Astra commits, then 429 -> Sol (same company) ; Sol 429 with no commit of its own, but the commit exists -> Opus is another company -> stop.
	const r = makeRetrier([{ error: E429, tools: 3, commit: true }, { error: E429, tools: 1 }]);
	const s = await r.runWithRetry(routed(), freshState(), 1, 0, undefined, () => {});
	assert.deepEqual(r.calls.map((c) => c.model), [ASTRA, SOL], "Opus (another company) is never tried after a commit");
	assert.equal(s.status, "error");
	assert.match(r.notes[0], /server rejected \(429\), not a confirmed quota on /);
	assert.doesNotMatch(r.notes[0], /usage limit/);
	assert.match(s.error, /server rejected \(429\), not a confirmed quota on /);
	assert.doesNotMatch(s.error, /usage limit/);
	assert.match(s.error, /commit/);
	assert.match(s.error, /company/);
	assert.match(s.error, /human|사람/);
});

test("S2b: a commit and the 429 in the same attempt count as committed (head compared after the run)", async () => {
	const r = makeRetrier([{ error: "Rate limit reached", tools: 1, commit: true }, { ok: true }], { startHead: undefined });
	// head unreadable at the start (no commits yet), a commit appears during the attempt
	const s = await r.runWithRetry(routed({ limitRoute: { role: "backend", candidates: [{ model: ASTRA, company: "openai" }, { model: OPUS, company: "anthropic" }] } }), freshState(), 1, 0, undefined, () => {});
	assert.deepEqual(r.calls.map((c) => c.model), [ASTRA], "committed in the failing attempt: Opus is another company");
	assert.equal(s.status, "error");
});

test("S2c: a commit made in an earlier attempt stays remembered after a later attempt made none", async () => {
	const r = makeRetrier([{ error: E429, commit: true }, { error: E429 }]);
	const spec = routed({ limitRoute: { role: "backend", candidates: [{ model: ASTRA, company: "openai" }, { model: SOL, company: "openai" }, { model: OPUS, company: "anthropic" }] } });
	const s = await r.runWithRetry(spec, freshState(), 1, 0, undefined, () => {});
	assert.deepEqual(r.calls.map((c) => c.model), [ASTRA, SOL]);
	assert.equal(s.status, "error");
});

test("S3: every candidate limited -> stop once; the run never loops", async () => {
	const r = makeRetrier(Array.from({ length: 10 }, () => ({ error: E429 })));
	const s = await r.runWithRetry(routed(), freshState(), 1, 3, undefined, () => {});
	assert.deepEqual(r.calls.map((c) => c.model), [ASTRA, SOL, OPUS], "each candidate once, in order");
	assert.equal(s.status, "error");
	assert.match(s.error, /429/);
	assert.match(s.error, /server rejected \(429\), not a confirmed quota on /);
	assert.doesNotMatch(s.error, /usage limit/);
	assert.ok(s.items.length >= 2);
});

test("S3b: a model resting from an earlier task's limit is passed over at handover", async () => {
	const rests = new Map([[SOL, Date.now() + 60_000]]);
	const r = makeRetrier([{ error: E429 }, { ok: true }], { rests });
	const s = await r.runWithRetry(routed(), freshState(), 1, 0, undefined, () => {});
	assert.deepEqual(r.calls.map((c) => c.model), [ASTRA, OPUS]);
	assert.equal(s.status, "completed");
});

test("S5: a plain error retries on the next table candidate unless timed out or edited", async () => {
	const plain = makeRetrier([{ error: "exit code 1" }, { ok: true }]);
	const s1 = await plain.runWithRetry(routed(), freshState(), 1, 1, undefined, () => {});
	assert.deepEqual(plain.calls.map((c) => c.model), [ASTRA, SOL], "non-429 retry follows the table list");
	assert.equal(s1.status, "completed");
	assert.equal(plain.rests.size, 0);
	const line = `role-model backend: non-limit failure on ${ASTRA}; switching to ${SOL} (openai)`;
	assert.deepEqual(plain.notes, [line]);
	assert.ok(s1.items.some((i) => i.text.includes(line)));
	const timeout = makeRetrier([{ error: "timed out after 20 min" }, { ok: true }]);
	const s2 = await timeout.runWithRetry(routed(), freshState(), 1, 3, undefined, () => {});
	assert.equal(timeout.calls.length, 1);
	assert.equal(s2.status, "error");
	const afterEdit = makeRetrier([{ error: "exit code 1", tools: 2 }, { ok: true }]);
	const s3 = await afterEdit.runWithRetry(routed(), freshState(), 1, 3, undefined, () => {});
	assert.equal(afterEdit.calls.length, 1, "a non-limit failure after edits is not retried");
	assert.equal(s3.status, "error");
});

test("S6: a spec without limitRoute (modes B, C, D and every unrouted role) keeps the old limit behavior", async () => {
	const r = makeRetrier([{ error: E429, tools: 2, commit: true }, { ok: true }]);
	const spec = { ...routed(), limitRoute: undefined };
	const s = await r.runWithRetry(spec, freshState(), 1, 0, undefined, () => {});
	assert.deepEqual(r.calls.map((c) => c.model), [ASTRA, SONNET], "old behavior: the next model of [model, ...fallback], even after edits and a commit");
	assert.equal(s.status, "completed");
});

test("S7: no git head reader (not a repository, or no reader given): treated as no commit, handover continues", async () => {
	const r = makeRetrier([{ error: E429 }, { ok: true }], { noHead: true });
	const s = await r.runWithRetry(routed(), freshState(), 1, 0, undefined, () => {});
	assert.deepEqual(r.calls.map((c) => c.model), [ASTRA, SOL]);
	assert.equal(s.status, "completed");
	const other = makeRetrier([{ error: E429 }, { ok: true }]);
	const s2 = await other.runWithRetry(routed({ cwd: "/not-a-repo" }), freshState(), 1, 0, undefined, () => {});
	assert.deepEqual(other.calls.map((c) => c.model), [ASTRA, SOL]);
	assert.equal(s2.status, "completed");
});

test("S8: after a handover, a later non-limit failure continues in table order", async () => {
	const r = makeRetrier([{ error: E429 }, { error: "exit code 1" }, { ok: true }]);
	const s = await r.runWithRetry(routed(), freshState(), 1, 1, undefined, () => {});
	assert.deepEqual(r.calls.map((c) => c.model), [ASTRA, SOL, OPUS]);
	assert.equal(s.status, "completed");
});

test("S9: plain error after table exhaustion uses and identifies the configured fallback", async () => {
	const r = makeRetrier([{ error: "HTTP 500" }]);
	const spec = routed({ model: OPUS, limitRoute: { ...routed().limitRoute, fallback: [{ model: SONNET, company: "anthropic", low: true }] } });
	const s = await r.runWithRetry(spec, freshState(), 1, 1, undefined, () => {});
	assert.deepEqual(r.calls.map((c) => c.model), [OPUS, SONNET]);
	assert.equal(s.status, "completed");
	assert.match(r.notes[0], /configured fallback/);
	assert.match(r.notes[0], / \(low independence\)$/);
	assert.ok(s.items.some((i) => i.text.includes(r.notes[0])));
});

test("S10: plain errors after an earlier commit stay within its company, then stop", async () => {
	const r = makeRetrier([{ error: E429, commit: true }, { error: "HTTP 500" }, { error: "HTTP 500" }]);
	const spec = routed({ limitRoute: { role: "backend", candidates: [cands[0], cands[1], { model: "openai/third", company: "openai" }, cands[2]] } });
	const s = await r.runWithRetry(spec, freshState(), 1, 2, undefined, () => {});
	assert.deepEqual(r.calls.map((c) => c.model), [ASTRA, SOL, "openai/third"]);
	assert.equal(s.status, "error");
	assert.match(s.items.at(-1).text, /non-limit failure.*same.company/);
});

test("S11: zero retries or only resting candidates stops on the plain error", async () => {
	for (const retries of [0, 1]) {
		const rests = retries ? new Map([[SOL, Infinity], [OPUS, Infinity]]) : new Map();
		const r = makeRetrier([{ error: "HTTP 500" }], { rests });
		const s = await r.runWithRetry(routed(), freshState(), 1, retries, undefined, () => {});
		assert.deepEqual(r.calls.map((c) => c.model), [ASTRA]);
		assert.equal(s.status, "error");
		if (retries) assert.match(s.items.at(-1).text, /non-limit failure.*no .*candidate/);
	}
});

// ---------------------------------------------------------------- reviewer / verifier company pairs (spec 2-1)

const pairOf = (impl, over = {}) => {
	const reviewer = pickReviewModel({ table: TABLE, role: "reviewer", implModel: impl, hard: over.hard ?? true, check: over.check ?? allLogged });
	const verifier = reviewer.ok
		? pickReviewModel({ table: TABLE, role: "verifier", implModel: impl, reviewerModel: reviewer.model, hard: over.hard ?? true, check: over.check ?? allLogged })
		: undefined;
	return { reviewer, verifier };
};
const companies = (impl, p) => [company(impl), company(p.reviewer.model), company(p.verifier.model)];

test("P1: balanced spec R1 pairs: Google -> Astra / Opus, OpenAI -> Neon / Opus, Anthropic -> Astra / Neon (verifier the remaining company)", () => {
	const google = pairOf("agy/gemini-4-neon-xhigh");
	assert.equal(google.reviewer.model, ASTRA);
	assert.equal(google.verifier.model, OPUS);
	const openai = pairOf(ASTRA);
	assert.equal(openai.reviewer.model, NEON);
	assert.equal(openai.verifier.model, OPUS);
	const anthropic = pairOf(OPUS);
	assert.equal(anthropic.reviewer.model, ASTRA);
	assert.equal(anthropic.verifier.model, NEON);
	for (const [impl, p] of [["agy/gemini-4-neon-xhigh", google], [ASTRA, openai], [OPUS, anthropic]]) {
		assert.equal(new Set(companies(impl, p)).size, 3, `three different companies for ${impl}`);
		assert.doesNotMatch(p.reviewer.line + p.verifier.line, /low independence/);
	}
	assert.equal(pairOf(SOL).reviewer.model, NEON, "Sol is OpenAI too");
	assert.equal(pairOf(SONNET).reviewer.model, ASTRA, "Sonnet is Anthropic too (frontend)");
	assert.equal(pairOf("claude-sonnet-5-5").reviewer.model, ASTRA, "a table id works as the implementation model");
});

test("P2: Google implementation reviewed by Opus, verifier: hard -> Astra, not hard -> Sol (spec 2-1)", () => {
	const verifier = (impl, hard) => pickReviewModel({ table: TABLE, role: "verifier", implModel: impl, reviewerModel: OPUS, hard, check: allLogged }).model;
	assert.equal(verifier("agy/gemini-4-neon-xhigh", false), SOL);
	assert.equal(verifier("agy/gemini-4-hydrogen-medium", true), ASTRA);
});

test("P3: Claude near its limit: the reviewer takes the 2nd company and the verifier the rest, still three companies (spec 2-1)", () => {
	const opusResting = (ref) => (company(ref) === "anthropic" ? "limit-rest" : undefined);
	const google = pairOf("agy/gemini-4-neon-xhigh");
	assert.equal(google.reviewer.model, ASTRA);
	const g = pairOf("agy/gemini-4-neon-xhigh", { check: opusResting });
	assert.equal(g.reviewer.model, ASTRA, "Google implementation, Claude at its limit -> reviewer Astra");
	assert.equal(g.verifier.ok, true);
	assert.notEqual(company(g.verifier.model), "google", "never the implementation company while another is usable");
	// the verifier is then the third company (Anthropic), which is resting too: low independence, said out loud
	assert.match(g.verifier.line, /low independence/);
	const openaiImpl = pickReviewModel({ table: TABLE, role: "reviewer", implModel: ASTRA, hard: true, check: opusResting });
	assert.equal(openaiImpl.model, NEON, "OpenAI implementation, Claude at its limit -> reviewer Neon");
	const v = pickReviewModel({ table: TABLE, role: "verifier", implModel: ASTRA, reviewerModel: NEON, hard: true, check: allLogged });
	assert.equal(v.model, OPUS, "the verifier is the remaining company, Opus");
	assert.doesNotMatch(v.line, /low independence/);
});

test("P4: no usable model in a pair company -> a lower-independence choice, flagged with the reason", () => {
	const noOpenai = (ref) => (company(ref) === "openai" ? "no-login" : undefined);
	const r = pickReviewModel({ table: TABLE, role: "reviewer", implModel: OPUS, hard: true, check: noOpenai });
	assert.equal(r.ok, true);
	assert.equal(r.model, NEON, "Anthropic implementation, OpenAI not logged in -> the other independent company (Google)");
	assert.doesNotMatch(r.line, /low independence/, "still a different company from the implementation");
	const v = pickReviewModel({ table: TABLE, role: "verifier", implModel: OPUS, reviewerModel: NEON, hard: true, check: noOpenai });
	// Unit B3 (2026-12-09): a verifier never falls back to the implementation's own model (Opus) or the reviewer's (Neon), so with
	// OpenAI the only other company and not logged in, nothing is left: a flagged no-candidate failure instead of a lower-independence pick.
	assert.equal(v.ok, false);
	assert.equal(v.noCandidate, true);
	assert.match(v.line, /low independence/);
	assert.deepEqual(v.skipped.map((s) => [s.id, s.reason]), [["gpt-6.2-astra", "no-login"], ["gpt-6.2-sol", "no-login"]], "the unusable company's models are named; Opus and Neon are not candidates");
	// Nothing usable: DeepSeek is still the last resort (quality-first Requirement 4), never Sonnet.
	const nothing = pickReviewModel({ table: TABLE, role: "reviewer", implModel: OPUS, hard: true, check: () => "no-login" });
	assert.equal(nothing.ok, true);
	assert.equal(nothing.model, "commandcode/deepseek/deepseek-v4.1-flash-fast");
	assert.match(nothing.line, /low independence: no usable upper model/);
});

test("P5: unknown or missing implementation model -> Opus first with 구현 모름 (quality-first Requirement 4); unknown reviewer model, bad roles -> reason says why", () => {
	for (const impl of [undefined, "", "p/none", "__proto__"]) {
		const r = pickReviewModel({ table: TABLE, role: "reviewer", implModel: impl, hard: true, check: allLogged });
		assert.equal(r.ok, true, String(impl));
		// Balanced spec R1: the Opus seat is Max Opus, then agy Opus.
		assert.deepEqual(r.candidates.map((c) => c.model), [OPUS, "agy/claude-opus-5-5-high", ASTRA, "anthropic/claude-fable-5-2"], String(impl));
		assert.match(r.line, /implementation model unknown/);
	}
	for (const role of ["backend", "__proto__", "constructor", "nope"]) {
		assert.equal(pickReviewModel({ table: TABLE, role, implModel: OPUS, hard: true, check: allLogged }).ok, false, role);
	}
	const v = pickReviewModel({ table: TABLE, role: "verifier", implModel: OPUS, reviewerModel: "p/none", hard: true, check: allLogged });
	assert.equal(v.ok, true, "an unknown reviewer model: the verifier still avoids the implementation company");
	assert.match(v.line, /low independence/);
	assert.notEqual(company(v.model), "anthropic");
	const sameCompany = pickReviewModel({ table: TABLE, role: "verifier", implModel: OPUS, reviewerModel: SONNET, hard: true, check: allLogged });
	assert.equal(sameCompany.ok, true);
	assert.match(sameCompany.line, /low independence/, "reviewer and implementation on the same company: flagged, not hidden");
});

test("P6: review candidates for a 429 hand over only to a distinct company first, low-independence ones last and flagged", () => {
	const r = pickReviewModel({ table: TABLE, role: "reviewer", implModel: OPUS, hard: true, check: allLogged });
	// Requirement 4: independent Astra -> Neon, then another Anthropic upper model (Fable; Opus is the implementation's), then DeepSeek; never Sol or Sonnet.
	assert.deepEqual(r.candidates.map((c) => c.model), [ASTRA, NEON, "anthropic/claude-fable-5-2", "commandcode/deepseek/deepseek-v4.1-flash-fast"]);
	assert.equal(r.candidates[0].model, ASTRA);
	assert.ok(r.candidates.filter((c) => !c.low).every((c) => c.company !== "anthropic"), "independent entries are never the implementation company");
	assert.deepEqual(r.candidates.filter((c) => c.low).map((c) => c.company), ["anthropic", "deepseek"]);
	const next = nextOnLimit({ candidates: r.candidates.slice(0, 1), current: ASTRA, committed: false, resting: never });
	assert.equal(next.ok, false);
	const lowFirst = nextOnLimit({ candidates: [{ model: ASTRA, company: "openai" }, { model: OPUS, company: "anthropic", low: true }], current: ASTRA, committed: false, resting: never });
	assert.equal(lowFirst.ok, true);
	assert.match(lowFirst.line, /low independence/);
});

// ---------------------------------------------------------------- balanced spec 2026-12-06, Requirement 1 review pairs

const AGY_OPUS = "agy/claude-opus-5-5-high";
const FABLE = "anthropic/claude-fable-5-2";
const DEEPSEEK = "commandcode/deepseek/deepseek-v4.1-flash-fast";
const review = (impl, check = allLogged, accounts) => pickReviewModel({ table: TABLE, role: "reviewer", implModel: impl, hard: true, check, ...(accounts ? { accounts } : {}) });

test("BM1-5: first reviewer by the real implementation: agy Opus -> Astra, Astra -> Neon, Neon -> Astra; OpenAI goes Neon -> Max Opus -> agy Opus; Anthropic with Astra limited -> Neon, not low", () => {
	assert.equal(review(AGY_OPUS).model, ASTRA);
	assert.equal(review(ASTRA).model, NEON);
	assert.equal(review(NEON).model, ASTRA);
	// Unit B1 (2026-12-09): Fable follows Max Opus in the OpenAI and Google independent orders (the shipped table lists Opus and Fable only).
	assert.deepEqual(review(ASTRA).candidates.filter((c) => !c.low).map((c) => c.model), [NEON, OPUS, FABLE, AGY_OPUS], "Fable right after Opus in the OpenAI independent order");
	assert.deepEqual(review(NEON).candidates.filter((c) => !c.low).map((c) => c.model), [ASTRA, OPUS, FABLE, AGY_OPUS]);
	const noNeon = (ref) => (ref === NEON ? "limit-rest" : undefined);
	assert.equal(review(ASTRA, noNeon).model, OPUS);
	const noNeonOpus = (ref) => (ref === NEON || ref === OPUS ? "limit-rest" : undefined);
	const a = review(ASTRA, noNeonOpus);
	assert.equal(a.model, FABLE, "unit B1: with Neon and Max Opus resting, Fable comes before agy Opus");
	assert.doesNotMatch(a.line, /low independence/);
	const anth = review(OPUS, (ref) => (ref === ASTRA ? "limit-rest" : undefined));
	assert.equal(anth.model, NEON);
	assert.doesNotMatch(anth.line, /low independence/);
});

test("BM1-8: an Opus implementation on either path removes both Opus paths from the review, even with every independent candidate at its limit", () => {
	const independentDown = (ref) => (ref === ASTRA || ref === NEON ? "limit-rest" : undefined);
	const accounts = new Map([["anthropic-2", "anthropic"]]);
	for (const [impl, acc] of [["anthropic-2/claude-opus-5-5", accounts], ["anthropic-2/claude-opus-5-5", undefined], [AGY_OPUS, undefined], ["agy/claude-opus-5-5-medium", undefined]]) {
		const r = review(impl, independentDown, acc);
		assert.equal(r.ok, true, impl);
		const models = r.candidates.map((c) => c.model);
		assert.ok(!models.includes(OPUS) && !models.includes(AGY_OPUS), `${impl}: ${models.join(", ")}`);
		// Known implementation: 독립성 낮음; an account name without the accounts map stays 구현 모델 모름 (12-05 handling).
		assert.match(r.line, acc || impl.startsWith("agy/") ? /low independence/ : /implementation model unknown/, impl);
	}
	assert.deepEqual(review(AGY_OPUS, independentDown).candidates.map((c) => c.model), [FABLE, DEEPSEEK]);
	// A GPT implementation may try both Opus paths, each once.
	const gpt = review(ASTRA).candidates.map((c) => c.model);
	assert.equal(gpt.filter((m) => m === OPUS).length, 1);
	assert.equal(gpt.filter((m) => m === AGY_OPUS).length, 1);
	// The same Neon key: R2 write runs medium, R4 review runs xhigh.
	const write = pickRoleModel({ table: TABLE, role: "backend", hard: false, check: allLogged, agyWriteAllow: ["gemini-4-neon"] });
	assert.equal(write.model, "agy/gemini-4-neon-medium");
	assert.equal(review(ASTRA).model, "agy/gemini-4-neon-xhigh");
});
