import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpDir } from "./tmp.mjs";
import { monitor, summarize } from "../scripts/orca-automation.mjs";

test("invoking the precheck through a linked scripts folder cannot give an empty success", () => {
	const cwd = tmpDir("xg-linked-automation-");
	const link = path.join(cwd, "linked");
	fs.symlinkSync(fileURLToPath(new URL("../scripts", import.meta.url)), link, process.platform === "win32" ? "junction" : "dir");
	const result = spawnSync(process.execPath, [path.join(link, "orca-automation.mjs"), "pr-check", "invalid"], {
		cwd, windowsHide: true, encoding: "utf8",
	});
	assert.equal(result.status, 2, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), { exit: 2, reason: "invalid-target" });
});

const repo = "org/project";
const id = "a-1";
const good = { number: 3, isDraft: false, reviewDecision: "", statusCheckRollup: [{ conclusion: "SUCCESS" }] };
const bad = { ...good, number: 5, statusCheckRollup: [{ state: "FAILURE" }] };
function run(prs, runs = [], mode = "pr-check") {
	const called = [];
	const result = monitor(mode, repo, id, (binary, args) => {
		called.push(binary);
		if (binary === "orca") {
			assert.deepEqual(args, ["automations", "runs", "--id", id, "--json"]);
			return { ok: true, result: { runs } };
		}
		assert.equal(binary, "gh");
		assert.equal(args[args.indexOf("--repo") + 1], repo);
		assert.deepEqual(args.slice(0, 2), ["pr", "list"]);
		if (prs instanceof Error) throw prs;
		return prs;
	});
	return { called, ...result };
}
test("no model for no open problems or for a run already in progress; no GitHub call on overlap", () => {
	for (const rows of [[], [good], [{ ...bad, isDraft: true }]]) {
		assert.deepEqual(run(rows), { called: ["orca", "gh"], exit: 1, reason: "nothing-to-do" });
	}
	for (const status of ["pending", "dispatched"]) {
		assert.deepEqual(run([bad], [{ status }]), { called: ["orca"], exit: 1, reason: "busy" });
	}
});
test("the scheduled precheck sees its own dispatching run, not a second worker", () => {
	const own = { status: "dispatching", trigger: "scheduled" };
	const done = ["completed", "skipped_missed", "skipped_unavailable", "skipped_needs_interactive_auth", "dispatch_failed"];
	for (const runs of [[own], [own, ...done.map(status => ({ status }))]]) {
		assert.deepEqual(run([bad], runs), { called: ["orca", "gh"], exit: 0, reason: "actionable", numbers: [5] });
	}
	for (const other of [{ status: "pending" }, own, { status: "dispatched" }]) {
		assert.deepEqual(run([bad], [own, other]), { called: ["orca"], exit: 1, reason: "busy" });
	}
	for (const status of ["running", "failed", "unknown"]) {
		assert.deepEqual(run([bad], [own, { status }]), { called: ["orca"], exit: 2, reason: "unknown-run-state" });
	}
});
test("a manual rehearsal has no self row and skips for any active run", () => {
	for (const status of ["dispatching", "pending", "dispatched"]) {
		assert.deepEqual(run([bad], [{ status, trigger: "scheduled" }], "pr-rehearse"), { called: ["orca"], exit: 1, reason: "busy" });
	}
	assert.deepEqual(run([bad], [], "pr-rehearse"), { called: ["orca", "gh"], exit: 0, reason: "actionable", numbers: [5] });
	assert.deepEqual(run([good], [], "pr-rehearse"), { called: ["orca", "gh"], exit: 1, reason: "nothing-to-do" });
});
test("precheck and actual report are independent live queries; output is only PR numbers", () => {
	const rows = [good, bad, { ...good, number: 9, reviewDecision: "CHANGES_REQUESTED", title: "private content" },
		{ ...good, number: 11, statusCheckRollup: [{ conclusion: "TIMED_OUT" }] }];
	assert.deepEqual(run(rows), { called: ["orca", "gh"], exit: 0, reason: "actionable", numbers: [5, 9, 11] });
	assert.deepEqual(run(rows, [], "pr-report"), { called: ["gh"], exit: 0, reason: "actionable", numbers: [5, 9, 11] });
	assert.deepEqual(run([], [], "pr-report"), { called: ["gh"], exit: 0, reason: "nothing-to-do" });
});
test("invalid targets, network failures, malformed or truncated data are errors, not clean skips", () => {
	for (const mode of ["pr-check", "pr-rehearse"]) {
		for (const value of [new Error("private content"), {}, [null], [false], [{ ...good, statusCheckRollup: null }],
			[{ ...good, statusCheckRollup: [{}] }], Array(101).fill(good)]) {
			const result = run(value, [], mode);
			assert.equal(result.exit, 2);
			assert.doesNotMatch(JSON.stringify(result), /private content/);
		}
		for (const response of [{ ok: false }, { ok: true, result: { runs: [], nextCursor: "more" } }, {}]) {
			assert.equal(monitor(mode, repo, id, () => response).exit, 2);
		}
	}
	for (const args of [["pr-check", repo, ""], ["pr-rehearse", repo, ""], ["pr-check", "-r/p", id], ["pr-report", "a/b;cmd", ""], ["run", repo, id]]) {
		let calls = 0;
		assert.equal(monitor(...args, () => calls++).exit, 2);
		assert.equal(calls, 0);
	}
});
test("a PR whose check list may be cut at gh's 100 is an error, unless a problem is already visible", () => {
	const checks = (n, last = "SUCCESS") => [...Array(n - 1).fill({ conclusion: "SUCCESS" }), { conclusion: last }];
	for (const mode of ["pr-check", "pr-rehearse", "pr-report"]) {
		assert.equal(run([{ ...good, statusCheckRollup: checks(99) }], [], mode).reason, "nothing-to-do");
		const cut = run([{ ...good, statusCheckRollup: checks(100) }], [], mode);
		assert.deepEqual([cut.exit, cut.reason], [2, "incomplete-pr"]);
		assert.deepEqual(run([{ ...good, statusCheckRollup: checks(100, "FAILURE") }], [], mode).numbers, [3]);
		assert.equal(run([{ ...good, isDraft: true, statusCheckRollup: checks(100) }], [], mode).reason, "nothing-to-do");
	}
});
test("history separates an explicit skip from arbitrary nonzero exits and run failures", () => {
	const skip = (exitCode, extra) => ({ status: "skipped_precheck", precheckResult: { exitCode, ...extra } });
	const clean = { stdout: JSON.stringify({ exit: 1, reason: "nothing-to-do" }) };
	const data = { ok: true, result: { runs: [
		skip(1, clean), skip(1), skip(1, { timedOut: true }), skip(2), skip(null, { error: "private" }),
		{ status: "completed" }, { status: "dispatched" }, { status: "dispatch_failed" },
		{ status: "pending" }, { status: "dispatching" }, { status: "skipped_missed" },
	] } };
	assert.deepEqual(summarize(data), { skipped: 1, unknownSkip: 1, precheckError: 3, completed: 1, pending: 1, dispatching: 1, running: 1, failed: 1, skippedByOrca: 1, other: 0 });
	assert.throws(() => summarize({}));
	assert.throws(() => summarize({ ...data, result: { ...data.result, nextCursor: "more" } }));
});
test("lead is routed to an on-demand disabled-first rehearsal instead of run-now as precheck", () => {
	const rule = fs.readFileSync(new URL("../config/three-tier.md", import.meta.url), "utf8");
	const guide = fs.readFileSync(new URL("../config/three-tier-workers.md", import.meta.url), "utf8");
	assert.match(rule, /automation/);
	for (const token of ["--disabled", "pr-check", "pr-rehearse", "pr-report", "orca-automation.mjs", "bypass", "--runs-in"]) assert.ok(guide.includes(token), token);
});
