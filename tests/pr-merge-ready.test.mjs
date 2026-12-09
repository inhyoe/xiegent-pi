import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

delete process.env.PI_TASK_DEPTH;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const HELPER_PATH = path.resolve(REPO_ROOT, "scripts", "pr-merge-ready.mjs");
const HELPER_SLASH = HELPER_PATH.replaceAll("\\", "/");

const helper = await import(pathToFileURL(HELPER_PATH).href);
const gate = await import(pathToFileURL(path.join(REPO_ROOT, "extensions", "xiegent-guard", "guardrails", "gate.ts")).href);
const indexModule = await import(pathToFileURL(path.join(REPO_ROOT, "extensions", "xiegent-guard", "guardrails", "index.ts")).href);

const REAL_TMP = fs.realpathSync.native(os.tmpdir());
const PLAIN_DIR = fs.realpathSync.native(fs.mkdtempSync(path.join(REAL_TMP, "pr-merge-ready-plain-")));

function makeGuardHarness(opts = {}) {
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: () => {},
	};
	indexModule.wireGuardrails(pi, gate.emptyGuardrailsState(), { liveRoot: PLAIN_DIR, ...opts });
	const call = (toolName, input, cwd = PLAIN_DIR) => handlers.tool_call[0]({ toolName, input, toolCallId: "c1" }, { cwd });
	return {
		bash: (command, cwd = PLAIN_DIR) => call("bash", { command }, cwd),
		bgRun: (command, cwd = PLAIN_DIR) => call("bg_run", { label: "t", command, cwd }, PLAIN_DIR),
	};
}

function makeFakeGhDir(t, scriptBody) {
	const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(REAL_TMP, "fake-gh-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	if (process.platform === "win32") {
		fs.writeFileSync(path.join(dir, "fake-gh.mjs"), scriptBody, "utf8");
		fs.writeFileSync(path.join(dir, "gh.cmd"), '@"%~dp0\\fake-gh.mjs" %*\r\n', "utf8");
	} else {
		fs.writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env node\n${scriptBody}`, { mode: 0o755 });
	}
	return dir;
}

function runHelperCli(args, fakeGhDir) {
	const env = { ...process.env };
	const basePath = env.PATH ?? env.Path ?? "";
	const nextPath = fakeGhDir ? `${fakeGhDir}${path.delimiter}${basePath}` : basePath;
	delete env.Path;
	env.PATH = nextPath;
	return spawnSync(process.execPath, [HELPER_PATH, ...args], {
		encoding: "utf8",
		shell: false,
		windowsHide: true,
		env,
		timeout: 15_000,
	});
}

// ---------------------------------------------------------------------------
// 1. decide() unit tests
// ---------------------------------------------------------------------------

test("decide: all required pass + non-required CodeRabbit pending passes", () => {
	const res = helper.decide(
		[
			{ name: "test", bucket: "pass" },
			{ name: "typecheck", bucket: "pass" },
			{ name: "CodeRabbit", bucket: "pending" },
		],
		["test", "typecheck"],
	);
	assert.equal(res.status, "pass");
});

test("decide: one required check pending waits", () => {
	const res = helper.decide(
		[
			{ name: "test", bucket: "pass" },
			{ name: "typecheck", bucket: "pending" },
			{ name: "CodeRabbit", bucket: "pass" },
		],
		["test", "typecheck"],
	);
	assert.equal(res.status, "wait");
	assert.deepEqual(res.pending, ["typecheck(pending)"]);
});

test("decide: required check missing from checks list (not registered yet) waits", () => {
	const res = helper.decide([{ name: "CodeRabbit", bucket: "skipping" }], ["test"]);
	assert.equal(res.status, "wait");
	assert.deepEqual(res.missing, ["test"]);
});

test("decide: any fail or cancel fails immediately even for non-required check", () => {
	const failNonReq = helper.decide(
		[
			{ name: "test", bucket: "pass" },
			{ name: "CodeRabbit", bucket: "fail" },
		],
		["test"],
	);
	assert.equal(failNonReq.status, "fail");
	assert.deepEqual(failNonReq.failed, ["CodeRabbit(fail)"]);

	const cancelNonReq = helper.decide(
		[
			{ name: "test", bucket: "pass" },
			{ name: "lint", bucket: "cancel" },
		],
		["test"],
	);
	assert.equal(cancelNonReq.status, "fail");
	assert.deepEqual(cancelNonReq.failed, ["lint(cancel)"]);

	const cancelReq = helper.decide([{ name: "test", bucket: "cancel" }], ["test"]);
	assert.equal(cancelReq.status, "fail");
	assert.deepEqual(cancelReq.failed, ["test(cancel)"]);
});

test("decide: required check skipping does not pass", () => {
	const res = helper.decide(
		[
			{ name: "test", bucket: "skipping" },
			{ name: "CodeRabbit", bucket: "pass" },
		],
		["test"],
	);
	assert.notEqual(res.status, "pass");
	assert.equal(res.status, "wait");
	assert.deepEqual(res.pending, ["test(skipping)"]);

	// Duplicate entries with same required name: must all be pass.
	const dup = helper.decide(
		[
			{ name: "test", bucket: "pass" },
			{ name: "test", bucket: "skipping" },
		],
		["test"],
	);
	assert.notEqual(dup.status, "pass");
});

test("decide: empty required list waits on empty checks and passes only when all pass/skipping", () => {
	assert.equal(helper.decide([], []).status, "wait");
	assert.equal(
		helper.decide(
			[
				{ name: "test", bucket: "pass" },
				{ name: "opt", bucket: "skipping" },
			],
			[],
		).status,
		"pass",
	);
	assert.equal(
		helper.decide(
			[
				{ name: "test", bucket: "pass" },
				{ name: "CodeRabbit", bucket: "pending" },
			],
			[],
		).status,
		"wait",
	);
	assert.equal(helper.decide([{ name: "test", bucket: "cancel" }], []).status, "fail");
});

// ---------------------------------------------------------------------------
// 2. parseArgs / required extraction / polling & timeout logic
// ---------------------------------------------------------------------------

test("parseArgs: accepts exact `<PR> --repo <owner/name>` and rejects everything else", () => {
	assert.deepEqual(helper.parseArgs(["12", "--repo", "inhyoe/xiegent-pi"]), {
		ok: true,
		pr: "12",
		repo: "inhyoe/xiegent-pi",
	});
	for (const bad of [
		[],
		["12"],
		["12", "--repo"],
		["12", "-R", "inhyoe/xiegent-pi"],
		["12", "--repo=inhyoe/xiegent-pi"],
		["--repo", "inhyoe/xiegent-pi", "12"],
		["12", "--repo", "inhyoe/xiegent-pi", "--extra"],
		["0", "--repo", "inhyoe/xiegent-pi"],
		["012", "--repo", "inhyoe/xiegent-pi"],
		["abc", "--repo", "inhyoe/xiegent-pi"],
		["12", "--repo", "only-owner"],
		["12", "--repo", "../evil"],
		["12", "--repo", "a/.."],
		["12", "--repo", "a/b/c"],
	]) {
		assert.equal(helper.parseArgs(bad).ok, false, `must reject: ${JSON.stringify(bad)}`);
	}
});

test("runMergeReady: unions ruleset + classic protection, polls until required pass, handles 404 protection and timeout", async () => {
	// Union of ruleset and classic protection + 2-poll transition (pending -> pass)
	let clock = 1_000_000;
	const sleeps = [];
	let checkCall = 0;
	const logs = [];
	const code = await helper.runMergeReady(["42", "--repo", "inhyoe/xiegent-pi"], {
		now: () => clock,
		sleep: async (ms) => {
			sleeps.push(ms);
			clock += ms;
		},
		log: (line) => logs.push(line),
		intervalMs: 15_000,
		timeoutMs: 60_000,
		runGh: (args) => {
			const joined = args.join(" ");
			if (joined === "pr view 42 --repo inhyoe/xiegent-pi --json baseRefName") {
				return { status: 0, stdout: JSON.stringify({ baseRefName: "main" }), stderr: "" };
			}
			if (joined === "api repos/inhyoe/xiegent-pi/rules/branches/main") {
				return {
					status: 0,
					stdout: JSON.stringify([
						{
							type: "required_status_checks",
							parameters: { required_status_checks: [{ context: "test" }] },
						},
					]),
					stderr: "",
				};
			}
			if (joined === "api repos/inhyoe/xiegent-pi/branches/main/protection/required_status_checks") {
				return { status: 0, stdout: JSON.stringify({ contexts: ["typecheck"] }), stderr: "" };
			}
			if (joined === "pr checks 42 --repo inhyoe/xiegent-pi --json name,bucket") {
				checkCall++;
				if (checkCall === 1) {
					return {
						status: 8,
						stdout: JSON.stringify([
							{ name: "test", bucket: "pass" },
							{ name: "typecheck", bucket: "pending" },
						]),
						stderr: "",
					};
				}
				return {
					status: 8,
					stdout: JSON.stringify([
						{ name: "test", bucket: "pass" },
						{ name: "typecheck", bucket: "pass" },
						{ name: "CodeRabbit", bucket: "pending" },
					]),
					stderr: "",
				};
			}
			throw new Error(`unexpected gh args: ${joined}`);
		},
	});
	assert.equal(code, 0);
	assert.deepEqual(sleeps, [15_000]);
	assert.equal(checkCall, 2);
	assert.ok(logs.some((l) => l.includes("READY:")));

	// 404 classic protection is treated as empty; timeout returns exit 1
	clock = 2_000_000;
	const timeoutSleeps = [];
	const timeoutLogs = [];
	const timeoutCode = await helper.runMergeReady(["42", "--repo", "inhyoe/xiegent-pi"], {
		now: () => clock,
		sleep: async (ms) => {
			timeoutSleeps.push(ms);
			clock += ms;
		},
		log: (line) => timeoutLogs.push(line),
		intervalMs: 15_000,
		timeoutMs: 30_000,
		runGh: (args) => {
			const joined = args.join(" ");
			if (joined.startsWith("pr view ")) return { status: 0, stdout: '{"baseRefName":"main"}', stderr: "" };
			if (joined === "api repos/inhyoe/xiegent-pi/rules/branches/main") {
				return {
					status: 0,
					stdout: JSON.stringify([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }] } }]),
					stderr: "",
				};
			}
			if (joined.endsWith("/protection/required_status_checks")) {
				return { status: 1, stdout: '{"message":"Branch not protected","status":"404"}', stderr: "gh: Branch not protected (HTTP 404)" };
			}
			return { status: 8, stdout: JSON.stringify([{ name: "test", bucket: "pending" }]), stderr: "" };
		},
	});
	assert.equal(timeoutCode, 1);
	assert.deepEqual(timeoutSleeps, [15_000, 15_000]);
	assert.ok(timeoutLogs.some((l) => l.includes("TIMEOUT")));

	// Non-404 protection error (e.g. 403/network) fails immediately with exit 1 and never leaks stderr tokens
	const secretFragment = ["ghp", "fakeSecretDoNotPrint123456"].join("_");
	const errLogs = [];
	const errCode = await helper.runMergeReady(["42", "--repo", "inhyoe/xiegent-pi"], {
		log: (line) => errLogs.push(line),
		runGh: (args) => {
			const joined = args.join(" ");
			if (joined.startsWith("pr view ")) return { status: 0, stdout: '{"baseRefName":"main"}', stderr: "" };
			if (joined === "api repos/inhyoe/xiegent-pi/rules/branches/main") return { status: 0, stdout: "[]", stderr: "" };
			return { status: 1, stdout: "", stderr: `gh: HTTP 403 ${secretFragment}` };
		},
	});
	assert.equal(errCode, 1);
	assert.equal(errLogs.some((l) => l.includes(secretFragment)), false);
});

// ---------------------------------------------------------------------------
test("an ambiguous 404 or unreadable required-check metadata cannot establish readiness", async () => {
	const ok = (payload) => ({ status: 0, stdout: JSON.stringify(payload), stderr: "" });
	for (const [rules, protection] of [
		[ok([]), { status: 1, stdout: '{"status":"404","message":"Not Found"}', stderr: "gh: Not Found (HTTP 404)" }],
		[ok([]), { status: 1, stdout: "not JSON", stderr: "gh: Not Found (HTTP 404)" }],
		[ok([{ type: "required_status_checks", parameters: {} }]), ok({ contexts: [] })],
		[ok([]), ok({})],
	]) {
		const result = await helper.runMergeReady(["12", "--repo", "o/r"], {
			log: () => {}, runGh: (args) => args[1] === "view" ? ok({ baseRefName: "main" }) :
				args[0] === "api" ? (args[1].includes("/rules/") ? rules : protection) : ok([{ name: "CodeRabbit", bucket: "skipping" }]),
		});
		assert.equal(result, 1, `${rules.stdout} / ${protection.stdout}`);
	}
});

// A response arriving after the deadline must not turn a timeout into READY.
// This advances the clock inside gh, not just while the helper is asleep.
test("a passing checks response after the deadline is not ready", async () => {
	let clock = 0;
	const result = await helper.runMergeReady(["12", "--repo", "o/r"], {
		now: () => clock, timeoutMs: 30_000, log: () => {},
		runGh: (args) => {
			let payload;
			if (args[1] === "view") payload = { baseRefName: "main" };
			else if (args[1].includes("/rules/")) payload = [];
			else if (args[0] === "api") payload = { contexts: ["test"] };
			else { clock += 30_001; payload = [{ name: "test", bucket: "pass" }]; }
			return { status: 0, stdout: JSON.stringify(payload), stderr: "" };
		},
	});
	assert.equal(result, 1);
});

// 3. End-to-end with fake gh binary on PATH (no env seam)
// ---------------------------------------------------------------------------

test("e2e fake gh: invalid CLI args exit 2 with empty stderr", (t) => {
	const dir = makeFakeGhDir(t, "process.exit(99);\n");
	for (const bad of [["12"], ["12", "-R", "inhyoe/xiegent-pi"], ["12", "--repo", "inhyoe/xiegent-pi", "--gh", "x"]]) {
		const res = runHelperCli(bad, dir);
		assert.equal(res.status, 2, `args=${JSON.stringify(bad)} stdout=${res.stdout} stderr=${res.stderr}`);
		assert.equal(res.stderr, "", "stderr must stay empty");
	}
});

test("e2e fake gh: required checks pass with CodeRabbit pending (gh exit 8) exits 0 with empty stderr", (t) => {
	const dir = makeFakeGhDir(
		t,
		`const args = process.argv.slice(2).join(" ");
if (args === "pr view 12 --repo inhyoe/xiegent-pi --json baseRefName") {
  process.stdout.write(JSON.stringify({ baseRefName: "main" }));
  process.exit(0);
}
if (args === "api repos/inhyoe/xiegent-pi/rules/branches/main") {
  process.stdout.write(JSON.stringify([
    { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }, { context: "typecheck" }] } }
  ]));
  process.exit(0);
}
if (args === "api repos/inhyoe/xiegent-pi/branches/main/protection/required_status_checks") {
  process.stdout.write(JSON.stringify({ message: "Branch not protected", status: "404" }));
  process.stderr.write("gh: Branch not protected (HTTP 404)\\n");
  process.exit(1);
}
if (args === "pr checks 12 --repo inhyoe/xiegent-pi --json name,bucket") {
  process.stdout.write(JSON.stringify([
    { name: "test", bucket: "pass" },
    { name: "typecheck", bucket: "pass" },
    { name: "CodeRabbit", bucket: "pending" }
  ]));
  process.exit(8);
}
process.exit(9);
`,
	);
	const res = runHelperCli(["12", "--repo", "inhyoe/xiegent-pi"], dir);
	assert.equal(res.status, 0, `stdout=${res.stdout} stderr=${res.stderr}`);
	assert.equal(res.stderr, "", "stderr must stay empty");
	assert.match(res.stdout, /READY:/);
});

test("e2e fake gh: cancelled check exits 1 and prints check name on stdout with empty stderr", (t) => {
	const dir = makeFakeGhDir(
		t,
		`const args = process.argv.slice(2).join(" ");
if (args === "pr view 12 --repo inhyoe/xiegent-pi --json baseRefName") {
  process.stdout.write(JSON.stringify({ baseRefName: "main" }));
  process.exit(0);
}
if (args === "api repos/inhyoe/xiegent-pi/rules/branches/main") {
  process.stdout.write(JSON.stringify([
    { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }] } }
  ]));
  process.exit(0);
}
if (args === "api repos/inhyoe/xiegent-pi/branches/main/protection/required_status_checks") {
  process.stdout.write(JSON.stringify({ message: "Branch not protected", status: "404" }));
  process.exit(1);
}
if (args === "pr checks 12 --repo inhyoe/xiegent-pi --json name,bucket") {
  process.stdout.write(JSON.stringify([
    { name: "test", bucket: "pass" },
    { name: "lint", bucket: "cancel" }
  ]));
  process.exit(0);
}
process.exit(9);
`,
	);
	const res = runHelperCli(["12", "--repo", "inhyoe/xiegent-pi"], dir);
	assert.equal(res.status, 1, `stdout=${res.stdout} stderr=${res.stderr}`);
	assert.equal(res.stderr, "", "stderr must stay empty");
	assert.match(res.stdout, /FAILED:.*lint\(cancel\)/);
});

test("e2e fake gh: failed check (gh exit 1 with JSON) exits 1 and prints check name on stdout with empty stderr", (t) => {
	const dir = makeFakeGhDir(
		t,
		`const args = process.argv.slice(2).join(" ");
if (args === "pr view 12 --repo inhyoe/xiegent-pi --json baseRefName") {
  process.stdout.write(JSON.stringify({ baseRefName: "main" }));
  process.exit(0);
}
if (args === "api repos/inhyoe/xiegent-pi/rules/branches/main") {
  process.stdout.write(JSON.stringify([
    { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }] } }
  ]));
  process.exit(0);
}
if (args === "api repos/inhyoe/xiegent-pi/branches/main/protection/required_status_checks") {
  process.stdout.write(JSON.stringify({ message: "Branch not protected", status: "404" }));
  process.exit(1);
}
if (args === "pr checks 12 --repo inhyoe/xiegent-pi --json name,bucket") {
  process.stdout.write(JSON.stringify([
    { name: "test", bucket: "pass" },
    { name: "CodeRabbit", bucket: "fail" }
  ]));
  process.exit(1);
}
process.exit(9);
`,
	);
	const res = runHelperCli(["12", "--repo", "inhyoe/xiegent-pi"], dir);
	assert.equal(res.status, 1, `stdout=${res.stdout} stderr=${res.stderr}`);
	assert.equal(res.stderr, "", "stderr must stay empty");
	assert.match(res.stdout, /FAILED:.*CodeRabbit\(fail\)/);
});

// ---------------------------------------------------------------------------
// 4. Guardrails entry-point tests (wireGuardrails tool_call)
// ---------------------------------------------------------------------------

test("the guide works when the installed package is the protected checkout", (t) => {
	const liveRoot = fs.mkdtempSync(path.join(REAL_TMP, "pr-ready-live-"));
	t.after(() => fs.rmSync(liveRoot, { recursive: true, force: true }));
	fs.mkdirSync(path.join(liveRoot, ".git", "objects"), { recursive: true });
	fs.mkdirSync(path.join(liveRoot, ".git", "refs"));
	fs.writeFileSync(path.join(liveRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
	const helperPath = path.join(liveRoot, "scripts", "pr-merge-ready.mjs").replaceAll("\\", "/");
	const h = makeGuardHarness({ liveRoot, bucketHelper: { helperPath } });
	const guide = h.bash("gh pr merge 12 --repo o/r --squash").reason;
	const line = guide.split("\n")[1].trim().replaceAll("<n>", "12").replaceAll("<owner/name>", "o/r");
	assert.equal(h.bash(line), undefined);
	assert.equal(h.bgRun(line), undefined);
	// Recognizing the read-only helper must not exempt a different live script or an extra segment.
	assert.equal(h.bash(line.replace("pr-merge-ready.mjs", "other.mjs"))?.block, true);
	assert.equal(h.bash(`${line} && touch '${helperPath}'`)?.block, true);
});

test("the displayed helper guide passes for Windows installation paths with spaces", () => {
	const helperPath = "C:/Program Files/package/scripts/pr-merge-ready.mjs";
	const h = makeGuardHarness({ bucketHelper: { helperPath, platform: "win32" } });
	const guide = h.bash("gh pr merge 12 --repo o/r --squash").reason;
	const line = guide.split("\n")[1].trim().replaceAll("<n>", "12").replaceAll("<owner/name>", "o/r");
	assert.equal(h.bash(line), undefined);
	assert.equal(h.bgRun(line), undefined);
});

test("guardrails tool_call: allows exact helper path chained with && to matching gh pr merge", () => {
	const h = makeGuardHarness();
	const cmd = `node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash`;
	assert.equal(h.bash(cmd), undefined, `bash must allow: ${cmd}`);
	assert.equal(h.bgRun(cmd), undefined, `bg_run must allow: ${cmd}`);
});

test("guardrails tool_call: a helper chain starts only at the first top-level segment (node shadowed earlier is blocked)", () => {
	const h = makeGuardHarness();
	const chain = `node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash`;
	const shadowed = [
		`node() { :; }; ${chain}`,
		`function node { :; }; ${chain}`,
		`hash -p /usr/bin/true node; ${chain}`,
		`shopt -s expand_aliases; alias node=true\n${chain}`,
		`export PATH=/tmp/fake:$PATH; ${chain}`,
		`true && ${chain}`,
		`{ ${chain}; }`,
	];
	for (const cmd of shadowed) {
		assert.ok(h.bash(cmd) !== undefined, `bash must block: ${cmd}`);
		assert.ok(h.bgRun(cmd) !== undefined, `bg_run must block: ${cmd}`);
	}
	assert.equal(h.bash(chain), undefined, "the plain chain still passes");
});

test("guardrails tool_call: blocks unsafe helper paths, separators, mismatches, extra commands, and bash -c", () => {
	const h = makeGuardHarness();
	const otherSameName = process.platform === "win32" ? "C:/other/scripts/pr-merge-ready.mjs" : "/other/scripts/pr-merge-ready.mjs";
	const blockedCases = [
		// relative path
		`node scripts/pr-merge-ready.mjs 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash`,
		// same basename in another path
		`node ${otherSameName} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash`,
		// ./scripts/...
		`node ./scripts/pr-merge-ready.mjs 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash`,
		// semicolon separator
		`node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi ; gh pr merge 12 --repo inhyoe/xiegent-pi --squash`,
		// || separator
		`node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi || gh pr merge 12 --repo inhyoe/xiegent-pi --squash`,
		// pipe after helper
		`node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi | gh pr merge 12 --repo inhyoe/xiegent-pi --squash`,
		// pipe before helper
		`echo x | node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash`,
		// mismatched PR number
		`node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi && gh pr merge 13 --repo inhyoe/xiegent-pi --squash`,
		// merge missing --repo
		`node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --squash`,
		// mismatched repo
		`node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo other/repo --squash`,
		// command inserted between helper and merge
		`node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi && echo ok && gh pr merge 12 --repo inhyoe/xiegent-pi --squash`,
		// wrapped in bash -c / sh -c / eval
		`bash -c "node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash"`,
		`sh -c "node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash"`,
		`eval "node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash"`,
		// leading env assignment on helper segment
		`PATH=/tmp node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash`,
		// second merge chained after first consumed the helper chain
		`node ${HELPER_SLASH} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash && gh pr merge 12 --repo inhyoe/xiegent-pi --squash`,
	];
	for (const cmd of blockedCases) {
		const bRes = h.bash(cmd);
		assert.equal(bRes?.block, true, `bash must block: ${cmd}`);
		assert.ok(String(bRes.reason).includes(`node ${HELPER_SLASH} <n> --repo <owner/name> && gh pr merge <n> --repo <owner/name> --squash`), `reason includes helper guide: ${cmd}`);
		assert.equal(h.bgRun(cmd)?.block, true, `bg_run must block: ${cmd}`);
	}
});

test("guardrails platform case sensitivity: case-only difference allowed on win32, blocked on linux", () => {
	const winHelper = "C:/Work/Test/xiegent/scripts/pr-merge-ready.mjs";
	const winOtherCase = "c:/work/test/XIEGENT/scripts/PR-MERGE-READY.MJS";
	const winCmd = `node ${winOtherCase} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash`;

	const posixHelper = "/srv/Test/xiegent/scripts/pr-merge-ready.mjs";
	const posixOtherCase = "/srv/test/XIEGENT/scripts/PR-MERGE-READY.MJS";
	const posixCmd = `node ${posixOtherCase} 12 --repo inhyoe/xiegent-pi && gh pr merge 12 --repo inhyoe/xiegent-pi --squash`;

	// Direct gate check with platform parameter
	assert.equal(gate.findGhPrMergeBucketBlock(winCmd, { helperPath: winHelper, platform: "win32" }), undefined, "win32 allows case difference");
	assert.ok(gate.findGhPrMergeBucketBlock(posixCmd, { helperPath: posixHelper, platform: "linux" }) !== undefined, "linux blocks case difference");

	// Entry-point wireGuardrails check with injected bucketHelper platform
	const hWin = makeGuardHarness({ bucketHelper: { helperPath: winHelper, platform: "win32" } });
	assert.equal(hWin.bash(winCmd), undefined, "wireGuardrails win32 allows case difference");
	assert.equal(hWin.bgRun(winCmd), undefined, "wireGuardrails bg_run win32 allows case difference");

	const hPosix = makeGuardHarness({ bucketHelper: { helperPath: posixHelper, platform: "linux" } });
	assert.equal(hPosix.bash(posixCmd)?.block, true, "wireGuardrails linux blocks case difference");
	assert.equal(hPosix.bgRun(posixCmd)?.block, true, "wireGuardrails bg_run linux blocks case difference");
});
