// Difficulty routing (extensions/xiegent-review/jev/difficulty.ts) with a fake registry, in the style of tests/jev.test.mjs.
// A Jev result carries three parsed answers (extensions/xiegent-review/jev/index.ts parseAnswers): tier as a
// choice, effort as a score 0..4, and risky as a bool. Nothing here touches the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyDifficulty, isLightDecision } from "../extensions/xiegent-review/jev/difficulty.ts";

/** Printed on a failure so that a stub whose shape the router does not recognize shows the expected shape. */
const SHAPE =
	'expected the Jev answer shape { answers: { tier: { type: "choice", choice: "mechanical" | "ordinary" | "hard", probabilities, confidence }, effort: { type: "score", score: 0..4 }, risky: { type: "bool", probability } }, stopReason: "stop" }';

/** result: the classify result (or "throw"); only Command Code is registered, so exactly one attempt runs. */
function registry(result) {
	const calls = [];
	return {
		calls,
		findOfType: (type, provider, id) => (type === "classifier" && provider === "commandcode" ? { provider, id } : undefined),
		classify: async (model, context, options) => {
			calls.push({ provider: model.provider, context, options });
			if (result === "throw") throw new Error("boom");
			return result;
		},
	};
}

/** A Jev result; `confidence: null` leaves it out of every answer (the backend reported none). */
function jev({ tier, score = 2, confidence = 0.9, risky = 0 }) {
	const tierAnswer = { type: "choice", choice: tier, probabilities: confidence === null ? {} : { [tier]: confidence } };
	const effort = { type: "score", score };
	if (confidence !== null) {
		tierAnswer.confidence = confidence;
		effort.confidence = confidence;
	}
	return { answers: { tier: tierAnswer, effort, risky: { type: "bool", probability: risky } }, stopReason: "stop" };
}

/** A Jev result carrying exactly the given tier probabilities and risk probability. */
function jevProbs(probabilities, riskProbability = 0.05) {
	return {
		answers: {
			tier: { type: "choice", choice: "mechanical", probabilities },
			effort: { type: "score", score: 2 },
			risky: { type: "bool", probability: riskProbability },
		},
		stopReason: "stop",
	};
}

/** Runs one classifyDifficulty call over a fresh fake registry; returns the decision and the registry. */
async function route(answer, text = "do the task") {
	const reg = registry(answer);
	const decision = await classifyDifficulty(text, { registry: reg });
	return { decision, reg };
}

test("difficulty sends redacted text even when a key crosses the 8000-char cap", async () => {
	const key = ["AK", "IA", "A1".repeat(8)].join("");
	const marker = ["[", "REDACTED", ":aws-key]"].join("");
	const prefix = "Review " + ".".repeat(7973) + " ";
	const { decision, reg } = await route(jev({ tier: "ordinary" }), prefix + key + " end");
	assert.ok(decision);
	assert.ok(reg.calls[0].context.state.text === prefix + marker + " ", "mask the whole key before cutting the prompt");
});

test("hard with high confidence routes to max", async () => {
	const { decision: r } = await route(jev({ tier: "hard", score: 2, confidence: 0.9, risky: 0.05 }));
	assert.ok(r, `classifyDifficulty returned null; ${SHAPE}`);
	assert.equal(r.tier, "hard");
	assert.equal(r.thinking, "max");
	assert.equal(r.confidence, 0.9);
	assert.equal(r.risky, false);
	assert.match(r.log, /tier hard/);
});

test("a low-effort mechanical task steps down to low; 0.6 is the bar for a step down", async () => {
	const mechanical = await route(jev({ tier: "mechanical", score: 0, confidence: 0.9 }));
	assert.ok(mechanical.decision, `classifyDifficulty returned null; ${SHAPE}`);
	assert.equal(mechanical.decision.tier, "mechanical");
	assert.equal(mechanical.decision.thinking, "low");

	// ordinary starts at medium, so only it shows the step down (mechanical is already the lowest level).
	const atBar = await route(jev({ tier: "ordinary", score: 0, confidence: 0.6 }));
	assert.equal(atBar.decision?.thinking, "low", `0.6 confidence must clear the step-down bar; ${SHAPE}`);
	const underBar = await route(jev({ tier: "ordinary", score: 0, confidence: 0.59 }));
	assert.equal(underBar.decision?.thinking, "medium", `0.59 confidence must not clear the step-down bar; ${SHAPE}`);
});

test("a step down with confidence under the 0.6 bar keeps the tier's level", async () => {
	const { decision: r } = await route(jev({ tier: "ordinary", score: 0, confidence: 0.4 }));
	// null (no routing) and the tier's own level are both acceptable; routing cheaper than that is not.
	assert.ok(r === null || r.thinking === "medium", `a low-confidence step down must keep medium or return null; got ${JSON.stringify(r)}; ${SHAPE}`);
});

test("a risk probability above 0.7 forces max regardless of the confidence", async () => {
	const sure = await route(jev({ tier: "mechanical", score: 0, confidence: 0.9, risky: 0.85 }));
	assert.ok(sure.decision, `classifyDifficulty returned null; ${SHAPE}`);
	assert.equal(sure.decision.thinking, "max");
	assert.equal(sure.decision.risky, true);

	const unsure = await route(jev({ tier: "mechanical", score: 0, confidence: 0.1, risky: 1 }));
	assert.equal(unsure.decision?.thinking, "max");
	assert.equal(unsure.decision?.risky, true);

	// 0.7 itself is not above the bar.
	const edge = await route(jev({ tier: "ordinary", score: 2, confidence: 0.9, risky: 0.7 }));
	assert.equal(edge.decision?.thinking, "medium");
	assert.equal(edge.decision?.risky, false);
});

test("a missing confidence permits a step up and never a step down", async () => {
	const up = await route(jev({ tier: "mechanical", score: 4, confidence: null }));
	assert.ok(up.decision, `classifyDifficulty returned null; ${SHAPE}`);
	assert.equal(up.decision.tier, "mechanical");
	assert.equal(up.decision.confidence, null);
	assert.equal(up.decision.thinking, "medium");

	// ordinary's own level is medium; with no confidence there is no step down from it.
	const down = await route(jev({ tier: "ordinary", score: 0, confidence: null }));
	assert.equal(down.decision?.confidence, null);
	assert.equal(down.decision?.thinking, "medium");
});

test("tierProbs mirrors the Jev answer for model routing", async () => {
	const { decision } = await route(jev({ tier: "hard", score: 2, confidence: 0.9 }));
	assert.ok(decision, `classifyDifficulty returned null; ${SHAPE}`);
	assert.deepEqual(decision.tierProbs, { mechanical: 0, ordinary: 0, hard: 0.9 });
});

test("tierProbs is null when the answer carries no probabilities", async () => {
	const { decision } = await route(jev({ tier: "mechanical", score: 4, confidence: null }));
	assert.ok(decision, `classifyDifficulty returned null; ${SHAPE}`);
	assert.equal(decision.tierProbs, null);
});

test("tierProbs keeps all three probabilities when the answer carries them", async () => {
	const reg = registry({
		answers: {
			tier: { type: "choice", choice: "ordinary", probabilities: { mechanical: 0.2, ordinary: 0.6, hard: 0.2 }, confidence: 0.6 },
			effort: { type: "score", score: 2, confidence: 0.6 },
			risky: { type: "bool", probability: 0 },
		},
		stopReason: "stop",
	});
	const decision = await classifyDifficulty("do the task", { registry: reg });
	assert.ok(decision, `classifyDifficulty returned null; ${SHAPE}`);
	assert.deepEqual(decision.tierProbs, { mechanical: 0.2, ordinary: 0.6, hard: 0.2 });
});

test("Scenario 0-1: probabilities without hard leave hardReported false and are not light", async () => {
	const { decision } = await route(jevProbs({ mechanical: 1 }));
	assert.ok(decision, `classifyDifficulty returned null; ${SHAPE}`);
	assert.deepEqual(decision.tierProbs, { mechanical: 1, ordinary: 0, hard: 0 });
	assert.equal(decision.hardReported, false);
	assert.equal(isLightDecision(decision), false);
});

test("Scenario 0-2: reported hard 0.1 with risky 0.05 is light", async () => {
	const { decision } = await route(jevProbs({ mechanical: 0.7, ordinary: 0.2, hard: 0.1 }, 0.05));
	assert.ok(decision, `classifyDifficulty returned null; ${SHAPE}`);
	assert.equal(decision.hardReported, true);
	assert.equal(decision.risky, false);
	assert.equal(isLightDecision(decision), true);
});

test("Scenario 0-3: hard 0.31 is not light", async () => {
	const { decision } = await route(jevProbs({ mechanical: 0.4, ordinary: 0.29, hard: 0.31 }));
	assert.ok(decision, `classifyDifficulty returned null; ${SHAPE}`);
	assert.equal(decision.hardReported, true);
	assert.equal(isLightDecision(decision), false);
});

test("Scenario 0-3: risky probability 0.71 is not light", async () => {
	const { decision } = await route(jevProbs({ mechanical: 0.7, ordinary: 0.2, hard: 0.1 }, 0.71));
	assert.ok(decision, `classifyDifficulty returned null; ${SHAPE}`);
	assert.equal(decision.hardReported, true);
	assert.equal(decision.risky, true);
	assert.equal(isLightDecision(decision), false);
});

test("Scenario 0-3: a null decision from a failed call is not light", async () => {
	const { decision } = await route("throw");
	assert.equal(decision, null);
	assert.equal(isLightDecision(decision), false);
	assert.equal(isLightDecision(null), false);
});

test("a throwing classify yields null without blocking the turn", async () => {
	const { decision, reg } = await route("throw");
	assert.equal(decision, null, `a failed classifier must fail open; ${SHAPE}`);
	assert.equal(reg.calls.length, 1);

	// The error result classifyJev returns when a provider fails behaves the same.
	const failed = await route({ answers: {}, stopReason: "error", errorMessage: "boom" });
	assert.equal(failed.decision, null);
});

test("XIEGENT_DIFFICULTY=off answers null without calling classify", async () => {
	const saved = process.env.XIEGENT_DIFFICULTY;
	try {
		process.env.XIEGENT_DIFFICULTY = "off";
		const { decision, reg } = await route(jev({ tier: "hard", score: 2, confidence: 0.9 }));
		assert.equal(decision, null);
		assert.equal(reg.calls.length, 0);
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_DIFFICULTY;
		else process.env.XIEGENT_DIFFICULTY = saved;
	}
	assert.equal(process.env.XIEGENT_DIFFICULTY, saved, "XIEGENT_DIFFICULTY must be restored");
});

test("' OFF ' (spaces, upper case) behaves as off", async () => {
	const saved = process.env.XIEGENT_DIFFICULTY;
	try {
		process.env.XIEGENT_DIFFICULTY = " OFF ";
		const { decision, reg } = await route(jev({ tier: "hard", score: 2, confidence: 0.9 }));
		assert.equal(decision, null);
		assert.equal(reg.calls.length, 0);
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_DIFFICULTY;
		else process.env.XIEGENT_DIFFICULTY = saved;
	}
	assert.equal(process.env.XIEGENT_DIFFICULTY, saved, "XIEGENT_DIFFICULTY must be restored");
});

test("'of' does not behave as off", async () => {
	const saved = process.env.XIEGENT_DIFFICULTY;
	try {
		process.env.XIEGENT_DIFFICULTY = "of";
		const { decision, reg } = await route(jev({ tier: "hard", score: 2, confidence: 0.9 }));
		assert.ok(decision, `classifyDifficulty returned null for 'of'; ${SHAPE}`);
		assert.equal(decision.thinking, "max");
		assert.equal(reg.calls.length, 1);
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_DIFFICULTY;
		else process.env.XIEGENT_DIFFICULTY = saved;
	}
	assert.equal(process.env.XIEGENT_DIFFICULTY, saved, "XIEGENT_DIFFICULTY must be restored");
});

test("empty or whitespace-only text answers null without calling classify", async () => {
	const empty = await route(jev({ tier: "hard", score: 2, confidence: 0.9 }), "");
	assert.equal(empty.decision, null);
	const blank = await route(jev({ tier: "hard", score: 2, confidence: 0.9 }), "  \n\t ");
	assert.equal(blank.decision, null);
	assert.equal(empty.reg.calls.length, 0);
	assert.equal(blank.reg.calls.length, 0);
});
