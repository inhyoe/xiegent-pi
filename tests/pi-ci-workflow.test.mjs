// .github/workflows/test.yml runs on a GitHub-hosted runner with a read-only token. These tests hold the runner, the
// token's permissions, and no sudo and no gh in any step (so the same workflow also runs on a plain self-hosted runner).
// xiegent-agy is archived since 2026-12-05 (lead item 187): the sibling parity comparison steps were removed, and a
// test holds that no step reads or checks out the sibling again.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// A Windows checkout may hold CRLF.
const workflow = fs.readFileSync(path.join(repo, ".github", "workflows", "test.yml"), "utf8").replace(/\r\n/g, "\n");

/** Every step of the job: from its "      - " line to the line before the next one. */
function steps() {
	const lines = workflow.split("\n");
	const starts = lines.flatMap((l, i) => (/^ {6}- /.test(l) ? [i] : []));
	return starts.map((s, k) => lines.slice(s, starts[k + 1] ?? lines.length));
}

/** The live (not comment) text of the one step whose live text matches `re`. */
function stepMatching(re) {
	const live = steps().map((lines) => lines.filter((l) => !l.trim().startsWith("#")).join("\n"));
	const hit = live.filter((t) => re.test(t));
	assert.equal(hit.length, 1, `expected exactly one step matching ${re}, found ${hit.length}`);
	return hit[0];
}

test("the job runs on ubuntu-latest with a read-only token that checkout does not keep, and the same limits", () => {
	const runsOn = workflow.split("\n").filter((l) => /^ {4}runs-on:/.test(l));
	assert.deepEqual(runsOn, ["    runs-on: ubuntu-latest"]);
	assert.match(workflow, /^permissions:\n {2}contents: read\n(?! {2})/m, "the whole workflow's token reads the repository only");
	assert.match(workflow, /^ {10}persist-credentials: false$/m);
	assert.doesNotMatch(workflow, /self-hosted|secrets\./);
	assert.match(workflow, /^ {4}timeout-minutes: 15$/m);
	assert.match(workflow, /node --test --test-concurrency=2 --import \.\/tests\/hermetic-env\.mjs tests\/\*\.test\.mjs/);
	assert.match(workflow, /node-version: 24\b/);
	assert.match(workflow, /fetch-depth: 0\b/);
});

test("the checks stay checks: the blocking steps block, lint and deadcode stay advisory", () => {
	const blocking = [/run: npm ci\b/, /run: npm run typecheck$/m, /run: node --test --test-concurrency=2 --import \.\/tests\/hermetic-env\.mjs tests\/\*\.test\.mjs$/m, /run: npm run parity:check -- --strict-coverage$/m, /run: npm run public:check -- --ci$/m];
	for (const re of blocking) {
		const step = stepMatching(re);
		assert.doesNotMatch(step, /continue-on-error/, `${re} must block`);
		assert.doesNotMatch(step, /^\s+if:/m, `${re} must always run`);
	}
	for (const re of [/run: npm run lint$/m, /run: npm run deadcode$/m]) assert.match(stepMatching(re), /continue-on-error: true/);
});

test("spec R6: the public check runs right after the parity check", () => {
	const live = steps().map((lines) => lines.filter((l) => !l.trim().startsWith("#")).join("\n"));
	const parity = live.findIndex((t) => /run: npm run parity:check\b/.test(t));
	assert.equal(live.findIndex((t) => /run: npm run public:check -- --ci$/m.test(t)), parity + 1);
});

test("item 187: no step compares with, checks out or queries the archived sibling repository", () => {
	const code = workflow.split("\n").filter((l) => !l.trim().startsWith("#"));
	assert.deepEqual(
		code.filter((l) => /xiegent-agy|--sibling|sibling_checkout|api\.github\.com/.test(l)),
		[],
	);
	assert.equal(steps().filter((lines) => lines.some((l) => /^\s+repository:/.test(l))).length, 0, "no checkout of another repository");
});

test("no step uses sudo: the runner has none", () => {
	const code = workflow.split("\n").filter((l) => !l.trim().startsWith("#"));
	assert.deepEqual(
		code.filter((l) => /\bsudo\b/.test(l)),
		[],
	);
});

test("no step calls gh: the runner has none", () => {
	const code = workflow.split("\n").filter((l) => !l.trim().startsWith("#"));
	assert.deepEqual(
		code.filter((l) => /\bgh (api|pr|run|auth|repo)\b/.test(l)),
		[],
	);
});

