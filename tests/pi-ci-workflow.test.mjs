// .github/workflows/test.yml runs on a GitHub-hosted runner with a read-only token. These tests hold the runner, the
// token's permissions, and no sudo and no gh in any step (so the same workflow also runs on a plain self-hosted runner).
// xiegent-agy is archived since 2026-12-05 (lead item 187): the sibling parity comparison steps were removed, and a
// test holds that no step reads or checks out the sibling again.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// A Windows checkout may hold CRLF.
const workflow = fs.readFileSync(path.join(repo, ".github", "workflows", "test.yml"), "utf8").replace(/\r\n/g, "\n");

/** Every step of the job: from its "      - " line to the line before the next one. */
function steps() {
	const lines = workflow.split("\n");
	const starts = lines.flatMap((l, i) => (/^ {6}- /.test(l) ? [i] : []));
	return starts.map((s, k) => {
		const end = lines.findIndex((l, i) => i > s && /^ {2}[\w-]+:$/.test(l));
		return lines.slice(s, Math.min(starts[k + 1] ?? lines.length, end < 0 ? lines.length : end));
	});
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
	assert.deepEqual(runsOn, Array(5).fill("    runs-on: ubuntu-latest"));
	assert.deepEqual([...workflow.matchAll(/^ {2}(lint|typecheck|test-shard|test|checks):$/gm)].map(m => m[1]), ["lint", "typecheck", "test-shard", "test", "checks"]);
	assert.doesNotMatch(workflow, /^ {4}continue-on-error:/m);
	for (const [job, commands] of Object.entries({ lint: ["npm run lint", "npm run deadcode"], typecheck: ["npm run typecheck"], "test-shard": ["node --test --test-concurrency=4"], checks: ["npm run parity:check -- --strict-coverage", "npm run public:check -- --ci"] })) {
		const body = workflow.split(new RegExp(`^  ${job}:$`, "m"))[1].split(/^  [\w-]+:$/m)[0];
		for (const command of commands) assert.ok(body.includes(command), `${job} must contain ${command}`);
	}
	assert.equal((workflow.match(/^ {4}timeout-minutes: (?:10|15)$/gm) || []).length, 4);
	assert.equal((workflow.match(/^ {10}persist-credentials: false$/gm) || []).length, 4);
	assert.equal((workflow.match(/^ {10}fetch-depth: 0$/gm) || []).length, 4);
	assert.equal((workflow.match(/^ {10}node-version: 24$/gm) || []).length, 4);
	assert.match(workflow, /cancel-in-progress: \$\{\{ github.event_name == 'pull_request' \}\}/);
	assert.match(workflow, /^permissions:\n {2}contents: read\n(?! {2})/m, "the whole workflow's token reads the repository only");
	assert.match(workflow, /^ {10}persist-credentials: false$/m);
	assert.doesNotMatch(workflow, /self-hosted|secrets\./);
	assert.match(workflow, /^ {4}timeout-minutes: 15$/m);
	assert.match(workflow, /node --test --test-concurrency=4 --test-shard=\$\{\{ matrix\.shard \}\}\/3 --import \.\/tests\/hermetic-env\.mjs tests\/\*\.test\.mjs/);
	assert.match(workflow, /node-version: 24\b/);
	assert.match(workflow, /fetch-depth: 0\b/);
});

test("test shards are aggregated under the required test check", () => {
	const shard = workflow.split(/^  test-shard:$/m)[1].split(/^  [\w-]+:$/m)[0];
	const aggregate = workflow.split(/^  test:$/m)[1].split(/^  [\w-]+:$/m)[0];
	assert.match(shard, /^    name: test-shard \(\$\{\{ matrix\.shard \}\}\/3\)$/m);
	assert.match(shard, /^      fail-fast: false\n      matrix:\n        shard: \[1, 2, 3\]$/m);
	assert.match(aggregate, /^    needs: test-shard$/m);
	assert.match(aggregate, /^    if: always\(\)$/m);
	assert.match(aggregate, /^    timeout-minutes: 5$/m);
	assert.match(aggregate, /^          SHARD_RESULT: \$\{\{ needs\.test-shard\.result \}\}\n        run: test "\$SHARD_RESULT" = success$/m);
	assert.equal((aggregate.match(/^      - /gm) || []).length, 1);
	assert.doesNotMatch(aggregate, /continue-on-error|actions\/checkout/);
	for (const job of ["lint", "typecheck", "test-shard", "checks"]) {
		const body = workflow.split(new RegExp(`^  ${job}:$`, "m"))[1].split(/^  [\w-]+:$/m)[0];
		assert.doesNotMatch(body, /^ {4}(?:needs|if):/m);
	}
});

test("the checks stay checks: the blocking steps block, lint and deadcode stay advisory", () => {
	const installs = steps().filter(lines => /run: npm ci --legacy-peer-deps --ignore-scripts/.test(lines.join("\n")));
	assert.equal(installs.length, 4);
	for (const step of installs) assert.doesNotMatch(step.join("\n"), /continue-on-error|^\s+if:/m);
	const blocking = [/run: npm run typecheck$/m, /run: node --test --test-concurrency=4 --test-shard=\$\{\{ matrix\.shard \}\}\/3 --import \.\/tests\/hermetic-env\.mjs tests\/\*\.test\.mjs$/m, /run: npm run parity:check -- --strict-coverage$/m, /run: npm run public:check -- --ci$/m];
	for (const re of blocking) {
		const step = stepMatching(re);
		assert.doesNotMatch(step, /continue-on-error/, `${re} must block`);
		assert.doesNotMatch(step, /^\s+if:/m, `${re} must always run`);
	}
	for (const re of [/run: npm run lint$/m, /run: npm run deadcode$/m]) assert.match(stepMatching(re), /continue-on-error: true/);
});

test("the long-command comparison runs after its original shard, even when that shard fails, and must pass", () => {
	const parallel = stepMatching(/^      - run: node --test --test-concurrency=4 --test-shard=\$\{\{ matrix\.shard \}\}\/3 --import \.\/tests\/hermetic-env\.mjs tests\/\*\.test\.mjs$/m);
	const comparison = stepMatching(/^      - name: Compare long-command timing in isolation$/m);
	const shard = workflow.split(/^  test-shard:$/m)[1].split(/^  [\w-]+:$/m)[0]
		.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
	assert.ok(shard.includes(`${parallel}\n${comparison}\n`), "the comparison must follow the mandatory parallel command in the same job");
	const selector = comparison.match(/^          comparison_shard=\$\(node -p '([^'\n]+)'\)$/m)?.[1];
	assert.ok(selector, "the target shard must be selected at run time");
	assert.deepEqual(comparison.split("\n"), [
		"      - name: Compare long-command timing in isolation",
		"        if: always()",
		"        shell: bash",
		"        env:",
		"          TEST_SHARD: ${{ matrix.shard }}",
		"        run: |",
		`          comparison_shard=$(node -p '${selector}')`,
		'          if [ "$TEST_SHARD" = "$comparison_shard" ]; then',
		"            node --test --import ./tests/hermetic-env.mjs tests/guard-long-command-time.test.mjs",
		"          fi",
	]);

	// Node 24 sorts the Node glob expansion, then assigns test files round-robin.
	const select = (files) => runInNewContext(selector, {
		require: (id) => {
			assert.equal(id, "node:fs");
			return { globSync: (pattern, { cwd }) => {
				assert.equal(pattern, "*.test.mjs");
				assert.equal(cwd, "tests");
				return [...files];
			} };
		},
	});
	const target = "guard-long-command-time.test.mjs";
	assert.equal(select(["z.test.mjs", target]), 1);
	assert.equal(select(["z.test.mjs", target, "a.test.mjs"]), 2);
	assert.equal(select(["z.test.mjs", "b.test.mjs", target, "a.test.mjs"]), 3);
	assert.equal(select(["z.test.mjs", "b.test.mjs", target, "a.test.mjs", "c.test.mjs"]), 1);
	assert.throws(() => select(["a.test.mjs"]), /Missing long-command timing test/);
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

test("install workflow runs isolated smoke on all three operating systems", () => {
	const install = fs.readFileSync(path.join(repo, ".github/workflows/install.yml"), "utf8").replace(/\r\n/g, "\n");
	const smoke = fs.readFileSync(path.join(repo, "scripts/install-smoke.sh"), "utf8");
	assert.match(install, /group: \$\{\{ github\.event_name == 'pull_request' && format\('install-pr-\{0\}', github\.event\.pull_request\.number\) \|\| format\('install-run-\{0\}', github\.run_id\) \}\}/);
	assert.match(install, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
	assert.match(install, /os: \[ubuntu-latest, macos-latest, windows-latest\]/);
	for (const re of [/push:/, /branches: \[main\]/, /pull_request:/, /workflow_dispatch:/, /shell: bash/, /bash scripts\/install-smoke\.sh/, /timeout-minutes: 10/, /contents: read/, /persist-credentials: false/]) assert.match(install, re);
	assert.doesNotMatch(install, /continue-on-error|secrets\.|\bsudo\b|\bgh (?:api|pr|run|auth|repo)\b/);
	for (const re of [/mktemp -d/, /HOME="\$tmp\/home"/, /PI_CODING_AGENT_DIR="\$tmp\/agent"/, /for run in 1 2/, /done\./, /readlink/, /models\.json/, /install \$REPO/, /--version/, /USERPROFILE=/, /XIEGENT_PRIVATE_DIR=/]) assert.match(smoke, re);
	for (const re of [/scripts\/get\.sh/, /XIEGENT_SOURCE=/, /XIEGENT_REF=/, /XIEGENT_DIR=/, /space home/, /smoke-update\.txt/, /expect_refusal/, /fast-forward/]) assert.match(smoke, re, `the smoke must exercise get.sh: ${re}`);
});

test("the installer smoke matrix proves the exact Node floor pinned by the Pi SDK lock", () => {
	const json = (name) => JSON.parse(fs.readFileSync(path.join(repo, name), "utf8"));
	const pkg = json("package.json");
	const lock = json("package-lock.json");
	const pinnedFloor = lock.packages["node_modules/@earendil-works/pi-coding-agent"].engines.node;
	assert.match(pinnedFloor, /^>=\d+\.\d+\.\d+$/);
	assert.equal(pkg.engines.node, pinnedFloor);
	assert.equal(lock.packages[""].engines.node, pinnedFloor);
	const min = pinnedFloor.slice(2);
	const install = fs.readFileSync(path.join(repo, ".github/workflows/install.yml"), "utf8");
	assert.ok(install.split(/\r?\n/).some((line) => line.trim() === 'node-version: "' + min + '"'));
	for (const doc of ["README.md", "README.ko.md", "docs/install-for-agents.md", "scripts/get.sh"]) {
		assert.ok(fs.readFileSync(path.join(repo, doc), "utf8").includes("Node.js " + min), doc);
	}
	assert.match(install, /python3 -B skills\/device-qa\/scripts\/test_ui\.py/);
});

test("install workflow runs get.ps1 once, on the Windows runner only, in pwsh with the same XIEGENT_* variables", () => {
	const install = fs.readFileSync(path.join(repo, ".github/workflows/install.yml"), "utf8").replace(/\r\n/g, "\n");
	const step = install.split(/^ {6}- /m).filter((s) => /get\.ps1/.test(s));
	assert.equal(step.length, 1, "exactly one step runs get.ps1");
	assert.match(step[0], /^ {8}if: runner\.os == 'Windows'$/m);
	assert.match(step[0], /^ {8}shell: pwsh$/m);
	assert.match(step[0], /& \.\/scripts\/get\.ps1/);
	for (const name of ["XIEGENT_SOURCE", "XIEGENT_REF", "XIEGENT_DIR", "PI_CODING_AGENT_DIR", "USERPROFILE"]) assert.match(step[0], new RegExp(`\\$env:${name} = `), `${name} is set before get.ps1 runs`);
	assert.match(step[0], /exit \$LASTEXITCODE/);
});

test("workflow lint is pinned and limited to workflow changes", () => {
	const lint = fs.readFileSync(path.join(repo, ".github/workflows/lint-workflows.yml"), "utf8");
	assert.match(lint, /group: \$\{\{ github\.event_name == 'pull_request' && format\('lint-workflows-pr-\{0\}', github\.event\.pull_request\.number\) \|\| format\('lint-workflows-run-\{0\}', github\.run_id\) \}\}/);
	assert.match(lint, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
	assert.equal((lint.match(/paths: \['\.github\/workflows\/\*\*'\]/g) || []).length, 2);
	assert.match(lint, /download-actionlint\.bash\) 1\.7\.10/);
	assert.match(lint, /\.\/actionlint -color -shellcheck=""/);
	assert.match(lint, /timeout-minutes: 5/);
});

test("CodeQL scans JavaScript and TypeScript without a build and can upload the result", () => {
	const codeql = fs.readFileSync(path.join(repo, ".github/workflows/codeql.yml"), "utf8").replace(/\r\n/g, "\n");
	assert.match(codeql, /group: \$\{\{ github\.event_name == 'pull_request' && format\('codeql-pr-\{0\}', github\.event\.pull_request\.number\) \|\| format\('codeql-run-\{0\}', github\.run_id\) \}\}/);
	assert.match(codeql, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
	assert.match(codeql, /actions\/checkout@v4/);
	assert.match(codeql, /github\/codeql-action\/init@v4/);
	assert.match(codeql, /github\/codeql-action\/analyze@v4/);
	assert.match(codeql, /languages: javascript-typescript/);
	assert.match(codeql, /build-mode: none/);
	assert.match(codeql, /security-events: write/);
	assert.match(codeql, /contents: read/);
	assert.match(codeql, /actions: read/);
	assert.match(codeql, /persist-credentials: false/);
	assert.match(codeql, /cron: "23 6 \* \* 1"/);
	assert.doesNotMatch(codeql, /continue-on-error|secrets\.|\bsudo\b|\bgh (?:api|pr|run|auth|repo)\b/);
});

test("no step calls gh: the runner has none", () => {
	const code = workflow.split("\n").filter((l) => !l.trim().startsWith("#"));
	assert.deepEqual(
		code.filter((l) => /\bgh (api|pr|run|auth|repo)\b/.test(l)),
		[],
	);
});

