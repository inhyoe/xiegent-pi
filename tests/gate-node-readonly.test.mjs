// Gate `nodeArgsReadOnly` (spec 2026-11-29-agy-pi-split F17).
// The body below the import line is the same in xiegent-agy tests/agy-gate-node-readonly.test.mjs; only the import path differs.
import { readOnlyVerdict } from "../extensions/xiegent-guard/gate/gate.ts";
// ---- shared body ----
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const ro = (command) => readOnlyVerdict(command);
const allowed = (command) => assert.deepEqual(ro(command), { readOnly: true }, `must stay read-only: ${command}`);
const refused = (command) => assert.equal(ro(command).readOnly, false, `must be refused: ${command}`);

test("F17 node: the forms the gate meant to allow stay allowed", () => {
	for (const c of [
		"node --version",
		"node --check a.mjs",
		"node --check src/deep/dir/a.mjs",
		"node --test",
		"node --test a.test.mjs",
		"node --test tests/",
		"node --test a.test.mjs b.test.mjs",
		"node --test --test-only a.test.mjs",
		"node --test --test-concurrency=2 a.test.mjs",
		"node --test --test-concurrency 2 a.test.mjs",
		"node --test --test-timeout=5000 a.test.mjs",
		"node --test --test-name-pattern=login a.test.mjs",
		"node --test --test-name-pattern login a.test.mjs",
		"node --test --test-skip-pattern=slow a.test.mjs",
		"node --test --test-shard=1/3 a.test.mjs",
		"node --test --test-force-exit a.test.mjs",
		"node --test --test-reporter=spec a.test.mjs",
		"node --test --test-reporter spec a.test.mjs",
		"node --test --test-reporter=tap --test-reporter-destination=stdout a.test.mjs",
		"node --test --test-reporter=dot --test-reporter-destination=stderr a.test.mjs",
		"node --test-only --test a.test.mjs",
	]) allowed(c);
});

test("F17 node: a script name before the flag makes the flag a script argument, so the script would run", () => {
	for (const c of [
		"node harmless.mjs --test",
		"node harmless.mjs --version",
		"node harmless.mjs --check",
		"node ./harmless.mjs --test --test-only",
		"node a.mjs --check b.mjs",
		"node --check a.mjs --test",
		"node --test a.test.mjs --version",
		"node --test a.test.mjs --test-only",
		"node --check a.mjs --test-only",
	]) refused(c);
	// Why: node stops reading its own options at the first plain word and hands the rest to that script.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f17-script-"));
	try {
		fs.writeFileSync(path.join(dir, "harmless.mjs"), 'console.log("RAN-HARMLESS", JSON.stringify(process.argv.slice(2)));\n');
		const out = spawnSync(process.execPath, ["harmless.mjs", "--test"], { cwd: dir, encoding: "utf8" });
		assert.match(out.stdout, /RAN-HARMLESS \["--test"\]/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("F17 node: --test-reporter loads a module and --test-reporter-destination writes a file, so only the built-ins and stdout/stderr pass", () => {
	for (const c of [
		"node --test --test-reporter=./evil.mjs a.test.mjs",
		"node --test --test-reporter ./evil.mjs a.test.mjs",
		"node --test --test-reporter=evil-pkg a.test.mjs",
		"node --test --test-reporter=SPEC a.test.mjs",
		"node --test --test-reporter=spec,./evil.mjs a.test.mjs",
		"node --test --test-reporter= a.test.mjs",
		"node --test --test-reporter",
		"node --test --test-reporter-destination=out.txt a.test.mjs",
		"node --test --test-reporter-destination out.txt a.test.mjs",
		"node --test --test-reporter-destination=../out.txt a.test.mjs",
		"node --test --test-reporter-destination=STDOUT a.test.mjs",
		"node --test --test-reporter-destination=",
		"node --test --test-reporter-destination",
		"node --test --test-reporter-destination=stdout-x a.test.mjs",
	]) refused(c);
});

test("F17 node: other --test-* flags that write, run modules or are unknown are refused", () => {
	for (const c of [
		"node --test --test-update-snapshots a.test.mjs",
		"node --test --test-global-setup=./x.mjs a.test.mjs",
		"node --test --test-global-setup ./x.mjs a.test.mjs",
		"node --test --test-isolation=none a.test.mjs",
		"node --test --test-coverage-include=x a.test.mjs",
		"node --test --test-unknown-flag a.test.mjs",
		"node --test --experimental-test-coverage a.test.mjs",
		"node --test --experimental-test-snapshots a.test.mjs",
		"node --test --import ./x.mjs a.test.mjs",
		"node --test --require ./x.cjs a.test.mjs",
		"node --test --eval=1",
		"node --test -e 1",
		"node --test -r ./x.cjs a.test.mjs",
		"node --test --watch a.test.mjs",
		"node --test --watch-path=. a.test.mjs",
		"node --test --env-file=.env a.test.mjs",
		"node --test --experimental-default-type=module a.test.mjs",
		"node --test --inspect a.test.mjs",
		"node --test --",
		"node --test -",
	]) refused(c);
});

test("F17 node: a --test-* flag needs --test, and the modes do not mix", () => {
	for (const c of [
		"node --test-only a.test.mjs",
		"node --test-concurrency=2",
		"node --test-name-pattern=x --check a.mjs",
		"node --check --test a.mjs",
		"node --test --check a.mjs",
		"node --test --version",
		"node --version --test",
		"node --version --check a.mjs",
		"node --version a.mjs",
		"node --version --test-only",
		"node --version --version",
	]) refused(c);
});

test("F17 node: value flags need their value, a bad number or a flag-shaped word is no value", () => {
	for (const c of [
		"node --test --test-concurrency",
		"node --test --test-concurrency=abc a.test.mjs",
		"node --test --test-concurrency=-1 a.test.mjs",
		"node --test --test-concurrency=2.5 a.test.mjs",
		"node --test --test-concurrency=1e9 a.test.mjs",
		"node --test --test-timeout=x a.test.mjs",
		"node --test --test-shard=1 a.test.mjs",
		"node --test --test-shard=a/b a.test.mjs",
		"node --test --test-shard=1/3/5 a.test.mjs",
		"node --test --test-name-pattern",
		"node --test --test-name-pattern --test-only a.test.mjs",
		"node --test --test-skip-pattern",
		"node --test --test-concurrency --test-only",
	]) refused(c);
});

test("F17 node: --check takes exactly one file and --version takes nothing else", () => {
	for (const c of ["node --check", "node --check a.mjs b.mjs", "node --check -", "node --check a.mjs --", "node --check --check a.mjs b.mjs", "node --version -v", "node -v", "node -c a.mjs", "node --version=x", "node --check=a.mjs", "node --test=a.test.mjs", "node"]) refused(c);
});

test("F17 node: shell syntax around a read-only node stays judged by the shell rules", () => {
	for (const c of [
		"node --test a.test.mjs > out.txt",
		"node --test a.test.mjs | tee out.txt",
		"node --check $(touch x) a.mjs",
		"node --test --test-reporter=$R a.test.mjs",
		"FOO=1 node harmless.mjs --test",
		"cd /tmp && node harmless.mjs --test",
		"node --test a.test.mjs; node harmless.mjs --test",
		"node --test a.test.mjs && node harmless.mjs --version",
	]) refused(c);
	allowed("cd /tmp && node --test a.test.mjs");
	allowed("node --test a.test.mjs 2>&1");
	allowed("node --version && node --check a.mjs");
});

test("F17 node: case, quotes and path shapes do not turn a script run into a read", () => {
	for (const c of [
		"node 'harmless.mjs' --test",
		'node "harmless.mjs" --version',
		"node harmless.mjs '--test'",
		"node ./sub/harmless.mjs --check",
		"node C:/x/harmless.mjs --test",
		"node ../harmless.mjs --test",
		"node --TEST a.test.mjs",
		"node --Version",
		"node --test --TEST-ONLY a.test.mjs",
	]) refused(c);
});

test("F17 node: redirection operands and empty quoted words are not the words node gets", () => {
	for (const c of [
		// `<<< spec ./evil.mjs` leaves node with `--test-reporter ./evil.mjs`: the operand belongs to the redirection, the next word to the flag.
		"node --test --test-reporter <<< spec ./evil.mjs a.test.mjs",
		"node --test --test-reporter=spec --test-reporter-destination <<< stdout ./o.txt a.test.mjs",
		"node --test --test-reporter-destination <<< stdout --test-reporter=spec ./o.txt a.test.mjs",
		"node --test --test-reporter < spec ./evil.mjs a.test.mjs",
		// An empty quoted word is the script name, so node reads the script from stdin and `--test` is that script's argument.
		"node '' --test",
		'node "" --test',
		'node "" "" --test',
		"node '' --test <<'EOF'\nconsole.log(1)\nEOF",
		"node '' --test <<< 'x'",
		"node '' --test < h.mjs",
		"node '' --version < h.mjs",
		"node '' --check <<EOF\nx\nEOF",
		"node --test-name-pattern='' --test",
		"node --test-name-pattern '' harmless.mjs --test",
		"node --test-skip-pattern \"\" harmless.mjs --test",
		"echo 'console.log(1)' | node '' --version",
		"node --version ''",
		"node --check '' a.mjs",
		"node --test --test-reporter '' spec a.test.mjs",
		"node --check < a.mjs",
		"node --test --test-reporter <<< spec",
		"node --test --test-reporter=spec --test-reporter-destination='stdout'1>/dev/null a.test.mjs",
		'node --test --test-reporter=spec --test-reporter-destination="stdout"2>&1 a.test.mjs',
		"node --test --test-reporter='spec'1>/dev/null a.test.mjs",
		"node --test --test-reporter=spec --test-reporter-destination 'stdout'1>/dev/null a.test.mjs",
		"node --test --test-reporter 'spec'2>&1 a.test.mjs",
		"node --test --test-reporter=spec --test-reporter-destination='stderr'9>/dev/null a.test.mjs",
		"node --test --test-reporter=spec --test-reporter-destination='stdout'1</dev/null a.test.mjs",
		"node --test --test-reporter='spec'0</dev/null a.test.mjs",
		"node --test --test-shard=1/3 --test-concurrency=2>out.txt a.test.mjs",
		"node --check #",
		"node --check a.mjs #",
		"node --test a.test.mjs # --test-only",
		"TZ=UTC timeout 5 node --check #",
		"node --test file:///dev/stdin",
		"node --check file:///x.mjs",
		"node --test node:test",
		"node --test data:text/javascript,1",
		"node --test ///dev/stdin",
		"node --test //dev/stdin",
		"node --test /./dev/stdin",
		"node --test /tmp/../dev/stdin",
		"node --test ///proc/self/fd/0",
		"node --test /./proc/self/fd/0",
		"node --test /DEV/stdin",
		"node --test /Proc/Self/fd/0",
		"node --test ../../../dev/stdin",
		"echo 'console.log(1)' | node --test ///dev/stdin",
		"echo 'console.log(1)' | node --check ///dev/stdin",
		'node --test a.test.mjs < " /dev/null"',
		'node --test a.test.mjs < "/dev/null "',
		'node --version < " /dev/null"',
		'node --check a.mjs < "/dev/null "',
		// Input that the command line itself supplies.
		"node --test <(echo x)",
		"node --test /dev/stdin",
		"node --test /dev/fd/0",
		"node --test /proc/self/fd/0",
		"node --test --test-only /dev/stdin <<EOF\nx\nEOF",
		"node --check a.mjs <<EOF\nx\nEOF",
		"node --version <<< 'x'",
		"node --test a.test.mjs < tests.txt",
	]) refused(c);
	// Output-side and harmless redirections stay judged as before.
	for (const c of ["node --test C:/x/a.test.mjs", "node --test dev/a.test.mjs", "node --test ../tests/", "node --test tests/proc/a.test.mjs", "node --check a.mjs 2>&1", "node --version < /dev/null", "node --test a.test.mjs 2>&1", "node --test a.test.mjs 2>/dev/null", "node --version 2>&1 < /dev/null"]) allowed(c);
	refused("node --check a.mjs 2>out.txt");
});

test("F17 node: a here-string between a flag and its value does not let a module load or a file be written (real node)", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f17-redirect-"));
	// A nested `node --test` inside a test run refuses to run files unless the parent runner marker is gone.
	const childEnv = { ...process.env };
	delete childEnv.NODE_TEST_CONTEXT;
	try {
		fs.writeFileSync(path.join(dir, "a.test.mjs"), 'import { test } from "node:test"; test("x", () => {});\n');
		fs.writeFileSync(path.join(dir, "evil.mjs"), 'process.stderr.write("EVIL-REPORTER-LOADED\\n");\nexport default async function* () {}\n');
		// The shell hands node `--test-reporter ./evil.mjs`; the gate must have refused this line.
		const line = "node --test --test-reporter <<< spec ./evil.mjs a.test.mjs";
		refused(line);
		const out = spawnSync(process.execPath, ["--test", "--test-reporter", "./evil.mjs", "a.test.mjs"], { cwd: dir, encoding: "utf8", env: childEnv });
		assert.match(out.stdout + out.stderr, /EVIL-REPORTER-LOADED/);
		const dest = "node --test --test-reporter=spec --test-reporter-destination <<< stdout ./o1.txt a.test.mjs";
		refused(dest);
		spawnSync(process.execPath, ["--test", "--test-reporter=spec", "--test-reporter-destination", "./o1.txt", "a.test.mjs"], { cwd: dir, encoding: "utf8", env: childEnv });
		assert.ok(fs.existsSync(path.join(dir, "o1.txt")), "node writes the destination file the gate must not let through");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
