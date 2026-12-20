import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReflectionPrompt } from "../extensions/xiegent-memory/reflect-run.ts";
import { parseTidyProposals } from "../extensions/xiegent-memory/tidy-run.ts";
import { createTidier } from "../extensions/xiegent-memory/tidy.ts";

function reflectionPrompt(global, project) {
	return buildReflectionPrompt({
		conversation: "",
		rules: { global: "", project: "" },
		rulesBytes: { global, project },
		notes: [],
		nearCap: ["project"],
	});
}

function assertHeadroom(prompt, scope, bytes) {
	const line = prompt.split("\n").find((line) => line.startsWith(`- For ${scope} rules, ${bytes} bytes left`)) ?? "";
	assert.match(line, /a Korean character takes 3 UTF-8 bytes/);
	assert.match(line, /above the cap.*fails whole and saves nothing/);
	assert.match(line, /stay within the bytes left, shorten.*merge with replace\/remove, or save details as a note/);
}

test("Reflection shows the remaining bytes and batch risk for both scopes below the cap", () => {
	const prompt = reflectionPrompt(12750, 15150);
	assertHeadroom(prompt, "global", "3,250");
	assertHeadroom(prompt, "project", "850");
	assert.match(prompt, /Near-cap cleanup for project: the project rules are over 80% of the 16,000-byte cap, so also merge duplicates and remove stale lines there with replace\/remove\./);
});

test("Reflection keeps the no-add instruction at and above the cap, with headroom for the other scope", () => {
	for (const bytes of [16000, 16001]) {
		const prompt = reflectionPrompt(bytes, 15150);
		assert.ok(prompt.includes("- For global rules, do not add rules lines to this scope; use replace or remove to shrink it, or save as a note."));
		assert.doesNotMatch(prompt, /For global rules, .*bytes left/);
		assertHeadroom(prompt, "project", "850");
	}
});

const goal = { scope: "project", bytes: 16008 };
const change = { scope: "project", target: "rules:all", action: "replace", old: "Preserve original wording", text: "Keep wording", reason: "shorten" };
const missingOld = { ...change, old: "Missing exact rule text" };
const invalidBatch = JSON.stringify([change, missingOld]);
const validBatch = JSON.stringify([change]);
const oldError = 'tidy: proposal 1: "old" must occur exactly once (found 0, 0 before this batch)';
const answers = (...texts) => async () => texts.shift();

function setupTidy(run, maxInputBytes) {
	const prompts = [];
	const applied = [];
	const logs = [];
	const notifications = [];
	const tidier = createTidier({
		home: ".",
		mask: (text) => text,
		readRules: (scope) => scope === "project" ? "## all\n- Preserve original wording\n- Keep separate rule\n" : "",
		statNotes: () => [],
		readNote: () => "",
		readRecallLog: () => "",
		async run(prompt, signal) {
			prompts.push(prompt);
			return run(prompt, signal, prompts.length);
		},
		parse: parseTidyProposals,
		relPath: (scope, target) => `${scope}/${target}`,
		hashes: () => ({}),
		async applyBatch(proposals) {
			applied.push(proposals);
			return { commit: "test", files: ["rules.md"] };
		},
		notify: (line) => notifications.push(line),
		readLastTidy: () => null,
		writeLastTidy: () => {},
		appendLog: (line) => logs.push(JSON.parse(line)),
	}, { config: { enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 }, maxInputBytes });
	return { tidier, prompts, applied, logs, notifications };
}

test("Tidy retries a missing old once with the validator error and applies only the corrected batch", async () => {
	const { tidier, prompts, applied } = setupTidy(answers(invalidBatch, validBatch));
	assert.deepEqual(await tidier.runForCap(goal), {});
	assert.equal(prompts.length, 2);
	const suffix = prompts[1].slice(prompts[0].length);
	assert.ok(suffix.includes(oldError));
	assert.match(suffix, /copy "old" exactly from the rules block above or drop that proposal/i);
	assert.deepEqual(applied, [[change]]);
});

test("Tidy reports the second validation error and logs one failure pair without applying either batch", async () => {
	const { tidier, prompts, applied, logs } = setupTidy(answers(invalidBatch, JSON.stringify([missingOld]), validBatch));
	const finalError = 'tidy: proposal 0: "old" must occur exactly once (found 0, 0 before this batch)';
	assert.deepEqual(await tidier.runForCap(goal), { error: finalError });
	assert.equal(prompts.length, 2);
	assert.deepEqual(applied, []);
	assert.deepEqual(logs.map(({ error, applied }) => ({ error, applied })), [
		{ error: finalError, applied: 0 },
		{ error: finalError, applied: 0 },
	]);
});

test("Tidy spends the retry on parse failure but can retry the same old error on a fresh run", async () => {
	const { tidier, prompts, applied } = setupTidy(answers("not JSON", invalidBatch, invalidBatch, validBatch));
	assert.deepEqual(await tidier.runForCap(goal), { error: oldError });
	assert.equal(prompts.length, 2);
	assert.match(prompts[1], /previous answer was not valid JSON/);
	assert.deepEqual(applied, []);

	assert.deepEqual(await tidier.runForCap(goal), {});
	assert.equal(prompts.length, 4);
	assert.ok(prompts[3].includes(oldError));
	assert.deepEqual(applied, [[change]]);
});

test("Tidy skips the old retry if the suffix would exceed the input budget", async () => {
	const baseline = setupTidy(answers("[]"));
	assert.deepEqual(await baseline.tidier.runForCap(goal), {});
	const maxInputBytes = Buffer.byteLength(baseline.prompts[0], "utf8");
	const { tidier, prompts, applied } = setupTidy(answers(invalidBatch, validBatch), maxInputBytes);
	assert.deepEqual(await tidier.runForCap(goal), { error: oldError });
	assert.deepEqual(prompts, baseline.prompts);
	assert.deepEqual(applied, []);
});

test("Tidy treats an empty old-retry proposal array as nothing new", async () => {
	const { tidier, prompts, applied, logs, notifications } = setupTidy(answers(invalidBatch, "[]"));
	assert.deepEqual(await tidier.runForCap(goal), {});
	assert.equal(prompts.length, 2);
	assert.deepEqual(applied, []);
	assert.deepEqual(notifications, ["memory tidy: nothing new"]);
	assert.deepEqual(logs.map(({ proposals, applied, error }) => ({ proposals, applied, error })), [
		{ proposals: [], applied: 0, error: undefined },
	]);
});

test("Tidy does not apply a corrected batch returned during shutdown", async () => {
	let retrySignal;
	const { tidier, prompts, applied, logs } = setupTidy(async (_prompt, signal, call) => {
		if (call === 1) return invalidBatch;
		retrySignal = signal;
		tidier.shutdown();
		return validBatch;
	});
	assert.deepEqual(await tidier.runForCap(goal), {});
	assert.equal(prompts.length, 2);
	assert.equal(retrySignal.aborted, true);
	assert.deepEqual(applied, []);
	assert.deepEqual(logs, []);
});
