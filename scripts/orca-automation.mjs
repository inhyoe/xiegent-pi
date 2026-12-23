// Read-only probes. Never run the stored precheck, enable an automation or send a message.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

function query(binary, args) {
	return JSON.parse(execFileSync(binary, args, {
		cwd: fileURLToPath(new URL("..", import.meta.url)), windowsHide: true, timeout: 20_000,
		maxBuffer: 16 * 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
	}));
}

export function summarize(data) {
	const runs = data?.result?.runs;
	if (data?.ok !== true || !Array.isArray(runs) || data.result.nextCursor) throw new Error("Incomplete run history");
	const counts = {
		skipped: 0, unknownSkip: 0, precheckError: 0, completed: 0,
		pending: 0, dispatching: 0, running: 0, failed: 0, skippedByOrca: 0, other: 0,
	};
	for (const run of runs) {
		if (run.status === "skipped_precheck") {
			const p = run.precheckResult;
			if (p?.timedOut || p?.error || p?.exitCode !== 1) {
				counts.precheckError++;
				continue;
			}
			let skip;
			try { skip = JSON.parse(p.stdout); } catch { /* old prechecks do not share an exit code convention */ }
			if (!p.stdoutTruncated && skip?.exit === 1 && ["busy", "nothing-to-do"].includes(skip.reason)) counts.skipped++;
			else counts.unknownSkip++;
		} else if (["completed", "pending", "dispatching"].includes(run.status)) counts[run.status]++;
		else if (run.status === "dispatched") counts.running++;
		else if (run.status === "dispatch_failed") counts.failed++;
		else if (["skipped_missed", "skipped_unavailable", "skipped_needs_interactive_auth"].includes(run.status)) counts.skippedByOrca++;
		else counts.other++;
	}
	return counts;
}

const FAILURES = new Set(["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "CANCELLED", "STALE"]);
const OTHER = new Set(["SUCCESS", "NEUTRAL", "SKIPPED", "PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"]);
function failed(check) {
	const state = check.conclusion || check.state || check.status;
	if (FAILURES.has(state)) return true;
	if (!OTHER.has(state)) throw new Error("Unknown check result");
	return false;
}

export function monitor(mode, repo, id, read = query) {
	const precheck = mode === "pr-check";
	if ((!precheck && mode !== "pr-report") || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(repo) ||
		(precheck && (!id || !/^[a-z0-9][a-z0-9_-]*$/i.test(id)))) return { exit: 2, reason: "invalid-target" };
	if (precheck) {
		try {
			const history = summarize(read("orca", ["automations", "runs", "--id", id, "--json"]));
			if (history.other) return { exit: 2, reason: "unknown-run-state" };
			// Orca records this scheduled run as dispatching before invoking its precheck.
			// A manual rehearsal has no such row. A pending or dispatched row is never ours.
			if (history.running || history.pending || history.dispatching > 1) return { exit: 1, reason: "busy" };
		} catch { return { exit: 2, reason: "history-unavailable" }; }
	}
	try {
		const prs = read("gh", ["pr", "list", "--repo", repo, "--state", "open", "--limit", "101",
			"--json", "number,isDraft,reviewDecision,statusCheckRollup"]);
		if (!Array.isArray(prs) || prs.length > 100) return { exit: 2, reason: "incomplete-list" };
		const numbers = [];
		for (const pr of prs) {
			if (!Number.isSafeInteger(pr.number) || pr.number < 1 || typeof pr.isDraft !== "boolean" ||
				!Array.isArray(pr.statusCheckRollup) || typeof pr.reviewDecision !== "string") return { exit: 2, reason: "incomplete-pr" };
			if (pr.isDraft) continue;
			if (pr.reviewDecision === "CHANGES_REQUESTED" || pr.statusCheckRollup.some(failed)) numbers.push(pr.number);
			// gh pr list returns only the first 100 checks of a PR and does not say when there are more.
			else if (pr.statusCheckRollup.length >= 100) return { exit: 2, reason: "incomplete-pr" };
		}
		return numbers.length ? { exit: 0, reason: "actionable", numbers } : { exit: precheck ? 1 : 0, reason: "nothing-to-do" };
	} catch { return { exit: 2, reason: "github-unavailable" }; }
}

// Older Node 23 and early Node 24 lack import.meta.main. Compare real paths there.
function invokedDirectly() {
	if (typeof import.meta.main === "boolean") return import.meta.main;
	return process.argv[1] && relative(realpathSync(process.argv[1]), realpathSync(fileURLToPath(import.meta.url))) === "";
}

if (invokedDirectly()) {
	const [mode, repo, id] = process.argv.slice(2);
	if (mode === "history") {
		try { console.log(JSON.stringify(summarize(JSON.parse(readFileSync(0, "utf8"))))); }
		catch { console.error("history-unavailable"); process.exitCode = 2; }
	} else {
		const result = monitor(mode, repo, id);
		console.log(JSON.stringify(result));
		process.exitCode = result.exit;
	}
}
