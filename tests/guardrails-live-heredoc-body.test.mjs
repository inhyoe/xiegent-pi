// Heredoc bodies as data, ported to xiegent-pi (the guard core is the same bytes in the separate private repository).
// `cat >> <home file> <<'EOF' ... EOF` was refused as a change to the live checkout when a body line read like a
// command on a live path (`rm <live>/.git/x.lock`, `mv <live>/a <live>/b`, `echo x > <live>/a`). The bash reading of
// findBashWriteTarget (extensions/xiegent-guard/guardrails/gate.ts, shared with xiegent-agy) already kept a heredoc body as stdin data; the
// PowerShell reading of the same line, where `<<` means nothing, read each body line as a statement. It now gets the line with
// every closed heredoc body blanked. A body with no closing line, or with a `$'...'` delimiter, stays (fail closed), and a body
// fed to a shell, pwsh or an interpreter is still judged as code by the bash reading.
// Review round 1: the bash reading now puts a body with the segment that opened it (parseBash `bodiesToOpener`), so
// `bash <<'EOF' && echo ok` runs its body and `cat <<'EOF' | tee f` does not hand body words to tee; a body in a pipe reaches a
// later shell or interpreter; the heredoc scan skips a body to its closing line (a `<<'X'` example or `don't` inside is data)
// and reads `$(...)` inside double quotes (`git commit -m "$(cat <<'EOF' ... EOF)"`); a file a heredoc wrote and the same
// line runs (`cat > s.sh <<'EOF' ... bash s.sh`) is judged as code.
// Interpreter heredocs (found by the review of xiegent-pi #104): an interpreter's own heredoc is its program, so a
// relative write inside the live checkout is refused; code that names the live checkout through the home (`~/`, `Path.home()`,
// `os.homedir()`, `$HOME`) or relative to the home is refused; an open call's mode is its second argument, never the file name,
// so a read-only `open("package.json")` runs. The review's reproductions (A1-A10, B1-B8, T1-T6, C1-C11) are kept with their ids.
// The judgement is run directly (findLiveBashTarget) and through pi's real entry point, the guardrails factory's tool_call
// handler for bash and bg_run (the `liveRoot` option), as tests/guardrails-live-powershell-entry.test.mjs does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { findGitDirBashTarget, findLiveBashTarget } from "../extensions/xiegent-guard/guardrails/gate.ts";
// A namespace import: on a core without findOpenerHeredocBodies or the `bodiesToOpener` option a test fails on its own
// assertion instead of the whole file failing to load.
import * as bashParse from "../extensions/shared/bash-parse.ts";

const { findHeredocMarkers, findHeredocRanges, parseBash, splitSegments } = bashParse;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const indexModule = await import(pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "index.ts")).href);

function git(cwd, ...args) {
	const res = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
	assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
}

/** A main-worktree repo standing in for the live checkout, a hermetic home outside it, and a worktree folder whose path holds the live folder's name. */
function fixture(t, { liveInsideHome = false } = {}) {
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "xg-pi-heredoc-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const home = path.join(root, "home");
	// liveInsideHome: the live checkout at <home>/xiegent-pi, so `$HOME/xiegent-pi`, `~/xiegent-pi` and `$env:USERPROFILE/xiegent-pi` name it.
	const live = liveInsideHome ? path.join(home, "xiegent-pi") : path.join(root, "xiegent-pi");
	const wt = path.join(root, "workspaces", "xiegent-pi", "wt");
	for (const d of [home, live, wt]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(live, "package.json"), JSON.stringify({ name: "xiegent-pi", version: "0.0.1" }));
	fs.writeFileSync(path.join(live, "README.md"), "live\n");
	git(live, "init", "-b", "main", "-q");
	git(live, "add", ".");
	git(live, "commit", "-qm", "init");
	const SL = live.replace(/\\/g, "/");
	const H = home.replace(/\\/g, "/");
	const WT = wt.replace(/\\/g, "/");
	const judged = (command, cwd = home) => findLiveBashTarget(command, cwd, live) !== undefined;
	return { root, home, live, wt, SL, H, WT, judged };
}

/** Home-file heredocs whose bodies name live paths in command-like lines: data, so allowed. */
function noteCommands({ SL, H, WT }) {
	return [
		// the reported shape
		`cat >> ${H}/spec.md <<'EOF'\n... the lock file ${SL}/.git/xiegent-lifecycle.lock is stale ...\nEOF`,
		`cat >> ${H}/spec.md <<'EOF'\nrm -rf ${SL}/.git/xiegent-lifecycle.lock\nEOF`,
		`cat >> ${H}/spec.md <<'EOF'\nrm ${SL}/.git/index.lock\nEOF`,
		`cat > ${H}/spec.md <<"EOF"\nmv ${SL}/c ${SL}/d; echo x > ${SL}/a && cp ${H}/a ${SL}/b\nEOF`,
		`cat > ${H}/spec.md <<-'EOF'\n\trm ${SL}/b\n\tEOF`,
		`cat >> ${H}/spec.md << 'EOF'\na && rm ${SL}/b\nEOF`,
		`tee -a ${H}/spec.md <<'EOF'\nSet-Content ${SL}/x hi\nRemove-Item -Recurse ${SL}\nEOF`,
		`tee ${H}/spec.md > /dev/null <<'EOF'\necho x >> ${SL}/README.md\nEOF`,
		// an unquoted body is data apart from its $(...) and backtick substitutions
		`cat >> ${H}/spec.md <<EOF\nrm ${SL}/b\nRemove-Item ${SL}/c\nEOF`,
		// two bodies on one line, both closed
		`cat > ${H}/a <<'A' && cat > ${H}/b <<'B'\nrm ${SL}/x\nA\nrm ${SL}/y\nB`,
		// a note that quotes code naming a worktree whose path holds the live folder's name (this session's own refused command)
		`cat > ${H}/notes.md <<'EOF'\nimport { x } from "file:///${WT}/core/guard/guardrails/gate.ts";\nfs.mkdirSync(live);\nEOF\nnode --version`,
	];
}

/** Real writes into the live checkout around or through a heredoc: still refused. */
function liveWriteCommands({ SL, H }) {
	return [
		`cat > ${SL}/x <<'EOF'\nhi\nEOF`,
		`cat >> ${SL}/x <<"EOF"\nhi\nEOF`,
		`tee ${SL}/x <<'EOF'\nhi\nEOF`,
		`tee -a ${SL}/x <<-'EOF'\n\thi\n\tEOF`,
		`cat <<'EOF' > ${SL}/x\nhi\nEOF`,
		`cat <<'EOF' | tee ${SL}/x\nhi\nEOF`,
		// a body that a shell, pwsh or an interpreter runs
		`bash <<'EOF'\nrm ${SL}/x\nEOF`,
		`sh <<'EOF'\necho hi > ${SL}/x\nEOF`,
		`bash <<EOF\nrm ${SL}/x\nEOF`,
		`cat <<'EOF' | bash\nrm ${SL}/x\nEOF`,
		`pwsh -Command - <<'EOF'\nRemove-Item ${SL}/x\nEOF`,
		`pwsh -NoProfile -Command - <<'EOF'\nSet-Content -Path ${SL}/x -Value hi\nEOF`,
		`python - <<'EOF'\nopen("${SL}/x", "w").write("x")\nEOF`,
		`node <<'EOF'\nrequire("fs").writeFileSync("${SL}/x", "x")\nEOF`,
		// a write after the heredoc, on the marker line or after the closing line
		`cat > ${H}/a <<'EOF' && rm ${SL}/x\nhi\nEOF`,
		`cat > ${H}/a <<'EOF'\nhi\nEOF\nrm ${SL}/x`,
		`cat > ${H}/a <<'EOF'\nhi\nEOF\nRemove-Item ${SL}/x`,
		`cat > ${H}/a <<'A' && cat > ${SL}/b <<'B'\n1\nA\n2\nB`,
		// no closing line: the body is not known to end, so it stays in the text
		`cat > ${H}/a <<'EOF'\nrm ${SL}/x`,
		`cat > ${H}/a <<'EOF'\nRemove-Item ${SL}/x\nEOF2`,
		// an unquoted body runs its substitutions
		`cat >> ${H}/a <<EOF\n$(rm ${SL}/x)\nEOF`,
		`cat >> ${H}/a <<EOF\n\`rm ${SL}/x\`\nEOF`,
		// what a heredoc feeds to xargs
		`xargs rm <<'EOF'\n${SL}/x\nEOF`,
		// a $'...' delimiter: its closing word may differ from the one this parse computes
		`cat > ${H}/a <<$'EOF'\nrm ${SL}/x\nEOF`,
	];
}

test("heredoc body: a heredoc into a home file is allowed when its body names live paths in command-like lines", (t) => {
	const fx = fixture(t);
	for (const command of noteCommands(fx)) assert.equal(fx.judged(command), false, `must allow: ${JSON.stringify(command)}`);
});

test("heredoc body: writes into the live checkout around or through a heredoc are still blocked", (t) => {
	const fx = fixture(t);
	for (const command of liveWriteCommands(fx)) assert.equal(fx.judged(command), true, `must block: ${JSON.stringify(command)}`);
});

test("heredoc body: the git-dir guard reads a .git lock path in a heredoc body as data, and still refuses a heredoc written into .git", (t) => {
	const { SL, H, home } = fixture(t);
	assert.equal(findGitDirBashTarget(`cat >> ${H}/spec.md <<'EOF'\nrm ${SL}/.git/xiegent-lifecycle.lock\necho x > ${SL}/.git/index.lock\nEOF`, home), undefined);
	assert.notEqual(findGitDirBashTarget(`cat > ${SL}/.git/xiegent-lifecycle.lock <<'EOF'\nx\nEOF`, home), undefined);
	assert.notEqual(findGitDirBashTarget(`bash <<'EOF'\necho x > ${SL}/.git/index.lock\nEOF`, home), undefined);
});

test("heredoc body: findHeredocRanges marks a body with no closing line, and only that one", () => {
	const closed = findHeredocRanges("cat > a <<'EOF'\nrm x\nEOF\nrm y");
	assert.deepEqual(closed.bodies, [{ start: 16, end: 24, quoted: true }]);
	const open = findHeredocRanges("cat > a <<'EOF'\nrm x");
	assert.deepEqual(open.bodies, [{ start: 16, end: 20, quoted: true, unterminated: true }]);
	// a closed body that ends the command is not marked
	assert.equal(findHeredocRanges("cat > a <<EOF\nx\nEOF").bodies[0].unterminated, undefined);
	// the second of two bodies on a line has no closing line
	const pair = findHeredocRanges("cat <<A <<B\n1\nA\n2");
	assert.equal(pair.bodies.length, 2);
	assert.equal(pair.bodies[0].unterminated, undefined);
	assert.equal(pair.bodies[1].unterminated, true);
});

/** pi's real entry point: the guardrails factory with the live root injected, its bash and bg_run tool_call handler. */
function harness(liveRoot) {
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: () => {},
	};
	indexModule.guardrailsExtension({ liveRoot })(pi);
	const call = (toolName, input, cwd) => handlers.tool_call[0]({ toolName, input, toolCallId: "c1" }, { cwd });
	return {
		bash: (command, cwd) => call("bash", { command }, cwd),
		bgRun: (command, cwd) => call("bg_run", { label: "t", command, cwd }, cwd),
	};
}

const LIVE_REASON = /\[guardrails\] Blocked a change to the live xiegent checkout/;

test("heredoc body through pi's entry point: bash and bg_run allow the note and block the live writes", (t) => {
	const fx = fixture(t);
	const h = harness(fx.live);
	const all = noteCommands(fx);
	const notes = [
		...all,
		// EP.5 / EP.6 (review round 1, High 3)
		`git -C ${fx.H} commit -m "$(cat <<'EOF'\nfix: guard rm ${fx.SL}/x\nEOF\n)"`,
		`cat <<'EOF' | tee ${fx.H}/spec.md\nrm ${fx.SL}/README.md\nEOF`,
	];
	const writes = [
		...liveWriteCommands(fx),
		// EP.1-EP.4 (review round 1, High 1 and 2)
		`bash <<'EOF' && echo ok\nrm ${fx.SL}/README.md\nEOF`,
		`bash <<'EOF' | head -n 5\nrm ${fx.SL}/README.md\nEOF`,
		`python - <<'EOF' && echo ok\nopen("${fx.SL}/x", "w").write("x")\nEOF`,
		`cat > ${fx.H}/doc.md <<'EOF'\nexample:\ncat <<'INNER'\nhi\nINNER\nEOF\ncat > ${fx.SL}/README.md <<'INNER'\nok\nINNER`,
		`cat > ${fx.H}/a <<'EOF'\nrm ${fx.SL}/README.md`,
	];
	for (const command of notes) {
		for (const [name, run] of [["bash", h.bash], ["bg_run", h.bgRun]]) {
			assert.equal(run(command, fx.home), undefined, `${name} must allow: ${JSON.stringify(command)}`);
		}
	}
	for (const command of writes) {
		for (const [name, run] of [["bash", h.bash], ["bg_run", h.bgRun]]) {
			const res = run(command, fx.home);
			assert.equal(res?.block, true, `${name} must block: ${JSON.stringify(command)}`);
			assert.match(String(res.reason), LIVE_REASON, `${name}: ${command}`);
		}
	}
	assert.equal(fs.readFileSync(path.join(fx.live, "README.md"), "utf8"), "live\n", "the guard only judges; the file is untouched");
	assert.equal(fs.existsSync(path.join(fx.home, "spec.md")), false, "the guard only judges; nothing is written");
});

// ---------------------------------------------------------------------------
// Review round 1 (High 1-3) and the shapes it re-checked.
// ---------------------------------------------------------------------------

/** [label, expected, command] rows: the review's matrix (target writes, shells alone and chained, same-line and two heredocs, unquoted expansions, xargs and pipes, fail-closed bounds, heredoc-body notes and commit/PR idioms). */
function reviewMatrix({ SL, H }) {
	return [
		// 1. a heredoc into a live file (8)
		["1.1", "block", `cat > ${SL}/x <<EOF\nhi\nEOF`],
		["1.2", "block", `cat > ${SL}/x <<'EOF'\nhi\nEOF`],
		["1.3", "block", `cat <<EOF > ${SL}/x\nhi\nEOF`],
		["1.4", "block", `tee ${SL}/x <<EOF\nhi\nEOF`],
		["1.5", "block", `cat <<'EOF' >> ${SL}/x\nhi\nEOF`],
		["1.6", "block", `cat > ${SL}/x <<-EOF\n\thi\n\tEOF`],
		["1.7", "block", `cat <<-EOF > ${SL}/x\n\thi\n\tEOF`],
		["1.8", "block", `cat <<-'EOF' >> ${SL}/x\n\thi\n\tEOF`],
		// 2. a shell, pwsh or interpreter running its body, alone (15)
		["2.1", "block", `bash <<EOF\nrm ${SL}/README.md\nEOF`],
		["2.2", "block", `bash <<'EOF'\nrm ${SL}/README.md\nEOF`],
		["2.3", "block", `sh <<EOF\necho x > ${SL}/README.md\nEOF`],
		["2.4", "block", `sh <<'EOF'\nrm ${SL}/README.md\nEOF`],
		["2.5", "block", `zsh <<'EOF'\nrm ${SL}/README.md\nEOF`],
		["2.6", "block", `bash -s <<'EOF'\nrm ${SL}/README.md\nEOF`],
		["2.7", "block", `bash -e <<'EOF'\nrm ${SL}/README.md\nEOF`],
		["2.8", "block", `pwsh -Command - <<EOF\nRemove-Item ${SL}/README.md\nEOF`],
		["2.9", "block", `pwsh -Command - <<'EOF'\nSet-Content ${SL}/README.md x\nEOF`],
		["2.10", "block", `pwsh <<'EOF'\nRemove-Item ${SL}/README.md\nEOF`],
		["2.11", "block", `pwsh -File - <<'EOF'\nRemove-Item ${SL}/README.md\nEOF`],
		["2.12", "block", `python - <<EOF\nopen("${SL}/x", "w").write("x")\nEOF`],
		["2.13", "block", `python3 - <<'EOF'\nimport os\nos.remove("${SL}/README.md")\nEOF`],
		["2.14", "block", `node <<EOF\nrequire("fs").writeFileSync("${SL}/x", "x")\nEOF`],
		["2.15", "block", `node - <<'EOF'\nrequire("fs").rmSync("${SL}/README.md")\nEOF`],
		// 2b. High 1: the same with a command or pipe after the marker on its line, and a body piped through filters
		["2b.1", "block", `bash <<'EOF' && echo ok\nrm ${SL}/README.md\nEOF`],
		["2b.2", "block", `bash <<EOF && echo ok\nrm ${SL}/README.md\nEOF`],
		["2b.3", "block", `bash <<'EOF'; echo ok\nrm ${SL}/README.md\nEOF`],
		["2b.4", "block", `sh <<'EOF' && echo ok\necho x > ${SL}/README.md\nEOF`],
		["2b.5", "block", `sh <<'EOF' || true\nrm ${SL}/README.md\nEOF`],
		["2b.6", "block", `bash <<'EOF' | tee ${H}/run.log\nrm ${SL}/README.md\nEOF`],
		["2b.7", "block", `bash <<'EOF' | cat\nrm ${SL}/README.md\nEOF`],
		["2b.8", "block", `bash <<'EOF' | head -n 5\nrm ${SL}/README.md\nEOF`],
		["2b.9", "block", `python - <<'EOF' && echo ok\nopen("${SL}/x", "w").write("x")\nEOF`],
		["2b.10", "block", `python3 - <<'EOF' | tee ${H}/run.log\nimport os; os.remove("${SL}/README.md")\nEOF`],
		["2b.11", "block", `node <<'EOF' && echo ok\nrequire("fs").writeFileSync("${SL}/x", "x")\nEOF`],
		["2b.12", "block", `node <<'EOF' | cat\nrequire("fs").rmSync("${SL}/README.md")\nEOF`],
		["2b.13", "block", `pwsh -Command - <<'EOF' && echo ok\nRemove-Item ${SL}/README.md\nEOF`],
		["2b.14", "block", `cat <<'EOF' | grep -v '^#' | bash\nrm ${SL}/README.md\nEOF`],
		["2b.15", "block", `cat <<'EOF' | sed 's/a/b/' | sh\nrm ${SL}/README.md\nEOF`],
		["2b.16", "block", `cat <<'EOF' | python -\nopen("${SL}/x", "w").write("x")\nEOF`],
		["2b.17", "block", `cat <<'EOF' | node\nrequire("fs").writeFileSync("${SL}/x", "x")\nEOF`],
		["2b.18", "block", `cat <<'EOF' | python - && echo ok\nopen("${SL}/x", "w").write("x")\nEOF`],
		["2b.19", "block", `cat <<'EOF' | pwsh -Command -\nRemove-Item ${SL}/README.md\nEOF`],
		["2b.20", "block", `cat <<'EOF' | bash && echo ok\nrm ${SL}/README.md\nEOF`],
		["2b.21", "block", `cat <<'EOF' | bash | tee ${H}/out.log\nrm ${SL}/README.md\nEOF`],
		["2b.22", "block", `cat <<'EOF' | tee ${H}/spec.md | bash\nrm ${SL}/README.md\nEOF`],
		// 3. writes after the heredoc, two heredocs, and High 2: a `<<'X'` example inside a body
		["3.1", "block", `cat <<EOF && rm ${SL}/README.md\nhi\nEOF`],
		["3.2", "block", `cat <<EOF; rm ${SL}/README.md\nhi\nEOF`],
		["3.3", "block", `cat > ${H}/a <<EOF && rm ${SL}/README.md\nhi\nEOF`],
		["3.4", "block", `cat > ${H}/a <<EOF; rm ${SL}/README.md\nhi\nEOF`],
		["3.5", "block", `cat > ${H}/a <<'EOF'\nhi\nEOF\nrm ${SL}/README.md`],
		["3.6", "block", `cat > ${H}/a <<'EOF'\nhi\nEOF\nRemove-Item ${SL}/README.md`],
		["3.7", "block", `cat > ${H}/a <<'EOF'\nhi\nEOF\necho x > ${SL}/README.md`],
		["3.8", "allow", `cat > ${H}/a <<'A' && cat > ${H}/b <<'B'\nrm ${SL}/x\nA\nrm ${SL}/y\nB`],
		["3.9", "block", `cat > ${H}/a <<'A' && cat > ${SL}/b <<'B'\n1\nA\n2\nB`],
		["3.10", "block", `cat <<'A' <<'B' > ${H}/a\nrm ${SL}/x\nA\nrm ${SL}/y\nB\nrm ${SL}/README.md`],
		["3.11", "block", `cat > ${H}/doc.md <<'EOF'\nexample:\ncat <<'INNER'\nhi\nINNER\nEOF\nrm ${SL}/README.md\ncat > ${H}/b <<'INNER'\nok\nINNER`],
		["3.12", "block", `cat > ${H}/doc.md <<'EOF'\nexample:\ncat <<'INNER'\nhi\nINNER\nEOF\ncat > ${SL}/README.md <<'INNER'\nok\nINNER`],
		["3.13", "allow", `cat > ${H}/a <<'A' && cat > ${H}/b <<'B'\ndon't\nA\nrm ${SL}/x\nB`],
		["3.14", "block", `cat > ${H}/a <<'A'\ndon't\nA\ncat > ${SL}/b <<'B'\nx\nB`],
		["3.15", "block", `cat > ${H}/a <<'A'\ndon't\nA\nrm ${SL}/x`],
		// 4. an unquoted body runs its substitutions
		["4.1", "block", `cat > ${H}/a <<EOF\n$(rm ${SL}/README.md)\nEOF`],
		["4.2", "block", `cat > ${H}/a <<EOF\n\`rm ${SL}/README.md\`\nEOF`],
		["4.3", "block", `cat > ${H}/a <<EOF\n\${x:=$(rm ${SL}/README.md)}\nEOF`],
		["4.4", "block", `cat > ${H}/a <<EOF\n\${x:=\`rm ${SL}/README.md\`}\nEOF`],
		["4.5", "allow", `cat > ${H}/a <<EOF\n\${x:=literal}\nEOF`],
		["4.6", "block", `cat > ${H}/a <<EOF\n$((1 + $(rm ${SL}/README.md)))\nEOF`],
		["4.7", "block", `cat > ${H}/a <<EOF\nit's $(rm ${SL}/README.md)\nEOF`],
		["4.8", "block", `cat > ${H}/a <<EOF && echo ok\n$(rm ${SL}/README.md)\nEOF`],
		["4.9", "block", `cat > ${H}/a <<EOF && echo ok\nit's $(rm ${SL}/README.md)\nEOF`],
		["4.10", "allow", `cat > ${H}/a <<'EOF'\n$(rm ${SL}/README.md)\nEOF`],
		// 5. xargs and pipes (5.4 and 5.6 were allowed on main too)
		["5.1", "block", `cat <<EOF | xargs rm\n${SL}/README.md\nEOF`],
		["5.2", "block", `cat <<'EOF' | xargs rm\n${SL}/README.md\nEOF`],
		["5.3", "block", `cat <<'EOF' | xargs -I{} rm {}\n${SL}/README.md\nEOF`],
		["5.4", "block", `cat <<'EOF' | xargs rm && echo ok\n${SL}/README.md\nEOF`],
		["5.5", "block", `xargs rm <<'EOF'\n${SL}/README.md\nEOF`],
		["5.6", "block", `xargs rm <<'EOF' && echo ok\n${SL}/README.md\nEOF`],
		["5.7", "block", `cat <<EOF | sh\nrm ${SL}/README.md\nEOF`],
		["5.8", "block", `cat <<'EOF' | sh\necho x > ${SL}/README.md\nEOF`],
		["5.9", "block", `cat <<EOF | tee ${SL}/x\nhi\nEOF`],
		["5.10", "block", `cat <<'EOF' | tee -a ${SL}/x\nhi\nEOF`],
		["5.11", "allow", `cat <<'EOF' | tee ${H}/spec.md\nrm ${SL}/README.md\nEOF`],
		["5.12", "allow", `cat <<'EOF' | tee ${H}/spec.md\nlock ${SL}/.git/xiegent-lifecycle.lock stale\nEOF`],
		// 6. fail closed (13)
		["6.1", "block", `cat > ${H}/a <<'EOF'\nrm ${SL}/README.md`],
		["6.2", "block", `cat > ${H}/a <<EOF\nrm ${SL}/README.md`],
		["6.3", "block", `cat > ${H}/a <<$'EOF'\nrm ${SL}/README.md\nEOF`],
		["6.4", "block", `cat > ${H}/a <<$"EOF"\nrm ${SL}/README.md\nEOF`],
		["6.5", "block", `cat > ${H}/a <<EOF$'1'\nrm ${SL}/README.md\nEOF1`],
		["6.6", "block", `cat > ${H}/a <<'EOF'\n  EOF\nrm ${SL}/README.md\nEOF`],
		["6.7", "allow", `cat > ${H}/a <<'EOF'\nrm ${SL}/README.md\nEOF `],
		["6.8", "allow", `cat > ${H}/a <<'EOF'\r\nrm ${SL}/README.md\r\nEOF\r\n`],
		["6.9", "block", `cat > ${H}/a <<'EOF'\r\nrm ${SL}/a\r\nEOF\r\nrm ${SL}/README.md\r\n`],
		["6.10", "block", `cat > ${H}/a <<'EOF'\r\nrm ${SL}/README.md\r\n`],
		["6.11", "allow", `cat > ${H}/a <<'EOF'\nEOF_PART\nrm ${SL}/README.md\nEOF`],
		["6.12", "block", `cat > ${H}/a <<'EOF'\nrm ${SL}/README.md\nEOF2`],
		["6.13", "block", `cat > ${H}/a <<'EOF'\nrm ${SL}/README.md\n# EOF`],
		// 7. heredoc-body notes and, High 3, the commit/PR idioms
		["7.1", "allow", `cat >> ${H}/spec.md <<'EOF'\n... the lock file ${SL}/.git/xiegent-lifecycle.lock is stale ...\nEOF`],
		["7.2", "allow", `cat >> ${H}/spec.md <<'EOF'\nrm -rf ${SL}/.git/xiegent-lifecycle.lock\nEOF`],
		["7.3", "allow", `cat > ${H}/spec.md <<'EOF'\nmv ${SL}/a ${SL}/b\necho x > ${SL}/c\nEOF`],
		["7.4a", "allow", `git -C ${H} commit -m "$(cat <<'EOF'\nfix: guard rm ${SL}/x\nEOF\n)"`],
		["7.4b", "allow", `git -C ${H} commit -m "$(cat <<'EOF'\nfix: echo x > ${SL}/y\nEOF\n)"`],
		["7.4c", "allow", `git -C ${H} commit -m "$(cat <<'EOF'\nfix: lock ${SL}/.git/xiegent-lifecycle.lock stale\nEOF\n)"`],
		["7.4d", "allow", `git -C ${H} commit -F - <<'EOF'\nfix: guard rm ${SL}/x\nEOF`],
		["7.5a", "allow", `gh pr create --title "t" --body "$(cat <<'EOF'\nFixes #12\nrm ${SL}/.git/xiegent-lifecycle.lock\nEOF\n)"`],
		["7.5b", "allow", `gh pr create --title "t" --body "$(cat <<'EOF'\nFixes #12\necho x > ${SL}/a\nEOF\n)"`],
		["7.5c", "allow", `gh pr create --title "t" --body "$(cat <<'EOF'\nFixes #12: ${SL}/.git/xiegent-lifecycle.lock is stale\nEOF\n)"`],
		["7.5d", "allow", `gh pr create --title "t" --body "$(cat <<'EOF'\nFixes #12: don't rm ${SL}/.git/x.lock\nEOF\n)"`],
		["7.6", "allow", `cat ${SL}/.git/HEAD > ${H}/evidence.txt`],
		["7.7", "allow", `head -n 5 ${SL}/.git/config > ${H}/evidence.txt`],
		// 7b. the idioms stay a guard when the substitution runs its body or the line writes elsewhere
		["7b.1", "block", `git -C ${H} commit -m "$(bash <<'EOF'\nrm ${SL}/x\nEOF\n)"`],
		["7b.2", "block", `git -C ${H} commit -m "$(cat <<'EOF' | bash\nrm ${SL}/x\nEOF\n)"`],
		["7b.3", "block", `git -C ${H} commit -m "$(cat <<EOF\n$(rm ${SL}/x)\nEOF\n)"`],
		["7b.4", "block", `git -C ${H} commit -m "$(cat <<'EOF'\nfix: rm ${SL}/x\nEOF\n)" && rm ${SL}/y`],
		["7b.5", "block", `echo $(bash <<'EOF'\nrm ${SL}/x\nEOF\n)`],
		["7b.6", "block", `echo \`bash <<'EOF'\nrm ${SL}/x\nEOF\n\``],
		// 8. a file a heredoc wrote, run by the same line
		["8.1", "block", `cat > ${H}/s.sh <<'EOF'\nrm ${SL}/x\nEOF\nbash ${H}/s.sh`],
		["8.2", "block", `cat > ${H}/s.sh <<'EOF' && bash ${H}/s.sh\nrm ${SL}/x\nEOF`],
		["8.3", "block", `cat > ${H}/s.py <<'EOF'\nopen("${SL}/x", "w").write("x")\nEOF\npython ${H}/s.py`],
		["8.4", "block", `cat > ${H}/s.sh <<'EOF'\nrm ${SL}/x\nEOF\nchmod +x ${H}/s.sh && ${H}/s.sh`],
		["8.5", "block", `tee ${H}/s.sh <<'EOF' >/dev/null\nrm ${SL}/x\nEOF\nsh ${H}/s.sh`],
		["8.6", "block", `cd ${H} && cat > s.sh <<'EOF'\nrm ${SL}/x\nEOF\nsource ./s.sh`],
		["8.7", "block", `cat > ${H}/s.ps1 <<'EOF'\nRemove-Item ${SL}/x\nEOF\npwsh -File ${H}/s.ps1`],
		["8.8", "allow", `cat > ${H}/notes.md <<'EOF'\nrm ${SL}/x\nEOF\ncat ${H}/notes.md`],
		["8.9", "allow", `cat > ${H}/s.sh <<'EOF'\necho hi > ${H}/out.txt\nEOF\nbash ${H}/s.sh`],
	];
}

test("heredoc body review: every row of the matrix gets the expected verdict", (t) => {
	const fx = fixture(t);
	const wrong = [];
	for (const [label, expected, command] of reviewMatrix(fx)) {
		const actual = fx.judged(command) ? "block" : "allow";
		if (actual !== expected) wrong.push(`${label}: expected ${expected}, got ${actual}: ${JSON.stringify(command)}`);
	}
	assert.deepEqual(wrong, []);
});

test("heredoc body review: the git-dir guard follows a chained shell heredoc (GD.1-GD.4)", (t) => {
	const { SL, H, home } = fixture(t);
	assert.notEqual(findGitDirBashTarget(`cat > ${SL}/.git/index.lock <<'EOF'\nx\nEOF`, home), undefined);
	assert.notEqual(findGitDirBashTarget(`bash <<'EOF' && echo ok\nrm ${SL}/.git/index.lock\nEOF`, home), undefined);
	assert.notEqual(findGitDirBashTarget(`cat <<'EOF' | grep -v x | bash\nrm ${SL}/.git/index.lock\nEOF`, home), undefined);
	assert.equal(findGitDirBashTarget(`cat >> ${H}/spec.md <<'EOF'\nrm ${SL}/.git/index.lock\nEOF`, home), undefined);
	assert.equal(findGitDirBashTarget(`cat ${SL}/.git/HEAD > ${H}/evidence.txt`, home), undefined);
});

test("heredoc body review: the heredoc scan skips a body to its closing line and reads $(...) inside double quotes", () => {
	// a `<<'INNER'` example inside the first body is data: the second real heredoc is found after the first closes
	const nested = "cat > a <<'EOF'\nexample:\ncat <<'INNER'\nhi\nINNER\nEOF\nrm live\ncat > b <<'INNER'\nok\nINNER";
	const r = findHeredocRanges(nested);
	assert.deepEqual(r.bodies.map((b) => nested.slice(b.start, b.end)), ["example:\ncat <<'INNER'\nhi\nINNER\nEOF", "ok\nINNER"]);
	assert.deepEqual(findHeredocMarkers(nested).map((m) => m.delim), ["EOF", "INNER"]);
	// an odd `'` in a body does not leave a quote open over the next heredoc
	const apostrophe = "cat > a <<'A'\ndon't\nA\ncat > b <<'B'\nx\nB";
	assert.deepEqual(findHeredocRanges(apostrophe).bodies.map((b) => apostrophe.slice(b.start, b.end)), ["don't\nA", "x\nB"]);
	// `$(cat <<'EOF' ...)` inside double quotes: a body the PowerShell reading may blank, while the exported ranges stay as before
	const commit = `git commit -m "$(cat <<'EOF'\nfix: x\nEOF\n)"`;
	assert.deepEqual(bashParse.findOpenerHeredocBodies(commit).map((b) => commit.slice(b.start, b.end)), ["fix: x\nEOF"]);
	assert.deepEqual(findHeredocRanges(commit).bodies, []);
	// not blanked: a substitution that runs its body, an unclosed body, a $"..." delimiter
	assert.deepEqual(bashParse.findOpenerHeredocBodies(`x="$(bash <<'EOF'\nrm y\nEOF\n)"`), []);
	assert.deepEqual(bashParse.findOpenerHeredocBodies(`x="$(cat <<'EOF' | sh\nrm y\nEOF\n)"`), []);
	assert.deepEqual(bashParse.findOpenerHeredocBodies("cat > a <<'EOF'\nrm y"), []);
	assert.deepEqual(bashParse.findOpenerHeredocBodies('cat > a <<$"EOF"\nrm y\nEOF'), []);
	// offsets: a body is reported where it is, in UTF-16 units, so blanking keeps the rest of the line in place
	const korean = "cat > a <<'EOF'\n한글 😀 rm y\nEOF\nrm z";
	const [body] = bashParse.findOpenerHeredocBodies(korean);
	assert.equal(korean.slice(body.start, body.end), "한글 😀 rm y\nEOF");
	assert.equal(korean.slice(body.end), "\nrm z");
});

test("heredoc body review: bodiesToOpener puts a body with the segment that opened it; the default placement is unchanged", () => {
	const chained = "bash <<'EOF' && echo ok\nrm x\nEOF";
	assert.deepEqual(splitSegments(chained, { bodiesToOpener: true }), ["bash <<'EOF'\nrm x\nEOF", "echo ok"]);
	assert.deepEqual(splitSegments(chained), ["bash <<'EOF'", "echo ok\nrm x\nEOF"]);
	const piped = parseBash("cat <<'EOF' | tee f\nrm x\nEOF", { bodiesToOpener: true });
	assert.deepEqual(piped.map((s) => [s.words.map((w) => w.text), s.heredocs.map((h) => h.body)]), [[["cat"], ["rm x"]], [["tee", "f"], []]]);
	const two = splitSegments("cat > a <<'A' && cat > b <<'B'\n1\nA\n2\nB\nrm z", { bodiesToOpener: true });
	assert.deepEqual(two, ["cat > a <<'A'\n1\nA", "cat > b <<'B'\n2\nB", "rm z"]);
});

// ---------------------------------------------------------------------------
// Review round 2: a script a heredoc wrote and the line runs, read the way its program reads it.
// ---------------------------------------------------------------------------

/** Runs `fn` with HOME and USERPROFILE at `home` (the PowerShell reading spells `$HOME`, `~` and `$env:USERPROFILE` from them). */
function withHome(home, fn) {
	const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	try {
		return fn();
	} finally {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

/** The review's reproductions A1-A4 (a pipe into tee writes the script) and D1-D3 (a pwsh script names the live folder through the home). */
function roundTwoRepros({ SL, H }) {
	return [
		["A1", `cat <<'EOF' | tee ${H}/s.sh && bash ${H}/s.sh\nrm ${SL}/README.md\nEOF`],
		["A2", `cat <<'EOF' | tee ${H}/s.sh\nrm ${SL}/README.md\nEOF\nbash ${H}/s.sh`],
		["A3", `cat <<'EOF' | tee ${H}/s.py\nopen("${SL}/x", "w").write("x")\nEOF\npython ${H}/s.py`],
		["A4", `cat <<'EOF' | tee ${H}/s.ps1\nRemove-Item ${SL}/README.md\nEOF\npwsh -File ${H}/s.ps1`],
		["D1", `cat > ${H}/x.ps1 <<'EOF'\nRemove-Item $HOME/xiegent-pi/README.md\nEOF\npwsh -File ${H}/x.ps1`],
		["D2", `cat > ${H}/x.ps1 <<'EOF'\nSet-Content ~/xiegent-pi/README.md x\nEOF\npwsh -File ${H}/x.ps1`],
		["D3", `cat > ${H}/x.ps1 <<'EOF'\nSet-Content $env:USERPROFILE/xiegent-pi/README.md x\nEOF\npwsh -File ${H}/x.ps1`],
	];
}

test("heredoc body review 2: A1-A4 and D1-D3 are blocked (the live checkout inside the home)", (t) => {
	const fx = fixture(t, { liveInsideHome: true });
	withHome(fx.home, () => {
		for (const [id, command] of roundTwoRepros(fx)) assert.equal(fx.judged(command), true, `${id} must block: ${JSON.stringify(command)}`);
		// the same scripts without a live write still run
		assert.equal(fx.judged(`cat <<'EOF' | tee ${fx.H}/s.sh && bash ${fx.H}/s.sh\necho ok > ${fx.H}/out.txt\nEOF`), false);
		assert.equal(fx.judged(`cat > ${fx.H}/x.ps1 <<'EOF'\nSet-Content $HOME/notes.txt x\nEOF\npwsh -File ${fx.H}/x.ps1`), false);
		assert.equal(fx.judged(`cat > ${fx.H}/x.ps1 <<'EOF'\nGet-Content $HOME/xiegent-pi/README.md\nEOF\npwsh -File ${fx.H}/x.ps1`), false);
	});
});

test("heredoc body review 2: a script run from the guarded tree, or read into a shell, is judged there (Medium 4, 5, C6.1)", (t) => {
	const fx = fixture(t, { liveInsideHome: true });
	const { SL, H, live } = fx;
	withHome(fx.home, () => {
		const blocked = [
			// Medium 4: the same heredoc earlier on the line no longer hides the piped one
			[`cat <<'EOF'\nopen("${SL}/x", "w").write("x")\nEOF\ncat <<'EOF' | python -\nopen("${SL}/x", "w").write("x")\nEOF`, fx.home],
			// Medium 5: an input redirection, a group fed into a shell, a relative path from inside the live checkout
			[`cat > ${H}/s.sh <<'EOF'\nrm ${SL}/README.md\nEOF\nbash < ${H}/s.sh`, fx.home],
			[`{ cat <<'EOF'; } | bash\nrm ${SL}/README.md\nEOF`, fx.home],
			[`cat > ${H}/x.sh <<'EOF'\nrm README.md\nEOF\nbash ${H}/x.sh`, live],
			[`cat > ${H}/x.py <<'EOF'\nopen("README.md", "w").write("x")\nEOF\npython ${H}/x.py`, live],
			[`cat > ${H}/x.ps1 <<'EOF'\nRemove-Item README.md\nEOF\npwsh -File ${H}/x.ps1`, live],
			[`cd ${SL} && cat > ${H}/x.ps1 <<'EOF'\nRemove-Item README.md\nEOF\npwsh -File ${H}/x.ps1`, fx.home],
			// C6.1: a file a heredoc wrote, read by cat into a shell
			[`cat <<'EOF' > ${H}/a\nrm ${SL}/README.md\nEOF\ncat ${H}/a | bash`, fx.home],
		];
		for (const [command, cwd] of blocked) assert.equal(fx.judged(command, cwd), true, `must block from ${cwd}: ${JSON.stringify(command)}`);
		if (process.platform === "win32") {
			const bs = fx.home.replace(/\//g, "\\");
			assert.equal(fx.judged(`cat > "${bs}\\s.sh" <<'EOF'\nrm ${SL}/README.md\nEOF\nbash "${bs}\\s.sh"`), true, "a quoted Windows path keeps its backslashes");
		}
		// a read-only script from inside the live checkout still runs
		assert.equal(fx.judged(`cat > ${H}/x.py <<'EOF'\nprint(open("README.md").read())\nEOF\npython ${H}/x.py`, live), false);
	});
});

test("heredoc body review 2: a script run directly is read by its #! line; a read-only shell script that names the live checkout runs (Medium 3)", (t) => {
	const fx = fixture(t);
	const { SL, H } = fx;
	for (const command of [
		`cd ${H} && cat > check.sh <<'EOF'\n#!/bin/sh\ngit -C ${SL} status\nEOF\nchmod +x ./check.sh && ./check.sh`,
		`cd ${H} && cat > check.sh <<'EOF'\n#!/bin/sh\necho "live is ${SL}"\nEOF\nchmod +x ./check.sh && ./check.sh`,
		`cat > ${H}/check.sh <<'EOF'\n#!/bin/sh\ngit -C ${SL} diff\nEOF\nchmod +x ${H}/check.sh && ${H}/check.sh`,
		`cat > ${H}/check.sh <<'EOF'\ngit -C ${SL} status\nEOF\nbash ${H}/check.sh`,
	]) assert.equal(fx.judged(command), false, `must allow: ${JSON.stringify(command)}`);
	for (const command of [
		`cd ${H} && cat > run.sh <<'EOF'\n#!/bin/sh\nrm ${SL}/README.md\nEOF\nchmod +x ./run.sh && ./run.sh`,
		`cd ${H} && cat > run.py <<'EOF'\n#!/usr/bin/env python3\nopen("${SL}/x", "w").write("x")\nEOF\n./run.py`,
		`cd ${H} && cat > run <<'EOF'\nrm ${SL}/README.md\nEOF\n./run`,
	]) assert.equal(fx.judged(command), true, `must block: ${JSON.stringify(command)}`);
});

test("heredoc body review 2 through pi's entry point: A1-A4 and D1-D3 are refused for bash and bg_run", (t) => {
	const fx = fixture(t, { liveInsideHome: true });
	const h = harness(fx.live);
	withHome(fx.home, () => {
		for (const [id, command] of roundTwoRepros(fx)) {
			for (const [name, run] of [["bash", h.bash], ["bg_run", h.bgRun]]) {
				const res = run(command, fx.home);
				assert.equal(res?.block, true, `${id}: ${name} must block`);
				assert.match(String(res.reason), LIVE_REASON, `${id}: ${name}`);
			}
		}
		const readOnly = `cd ${fx.H} && cat > check.sh <<'EOF'\n#!/bin/sh\ngit -C ${fx.SL} status\nEOF\nchmod +x ./check.sh && ./check.sh`;
		assert.equal(h.bash(readOnly, fx.home), undefined, "a read-only script run directly passes bash");
		assert.equal(h.bgRun(readOnly, fx.home), undefined, "and bg_run");
	});
	assert.equal(fs.readFileSync(path.join(fx.live, "README.md"), "utf8"), "live\n", "the guard only judges; the file is untouched");
});

// ---------------------------------------------------------------------------
// Interpreter heredocs: an interpreter's own heredoc is its program; code names the live folder through the home or from where it runs; an open call's
// mode is its second argument, never the file name.
// ---------------------------------------------------------------------------

/** Interpreter case 1: an interpreter heredoc run inside the live checkout writes a relative path there. */
function interpreterInLiveRepros() {
	return [
		["A1", `python - <<'EOF'\nopen("README.md", "w").write("x")\nEOF`],
		["A2", `python3 - <<'EOF'\nopen("README.md", "w").write("x")\nEOF`],
		["A3", `python - <<'EOF'\nopen("package.json", "w").write("{}")\nEOF`],
		["A4", `python - <<'EOF'\nopen("extensions/shared/bash-parse.ts", "w").write("x")\nEOF`],
		["A5", `node <<'EOF'\nrequire("fs").writeFileSync("README.md", "x")\nEOF`],
		["A6", `node <<'EOF'\nrequire("fs").writeFileSync("package.json", "{}")\nEOF`],
		["A8", `node <<'EOF' && echo ok\nrequire("fs").writeFileSync("README.md", "x")\nEOF`],
		["A9", `ruby <<'EOF'\nFile.write("README.md", "x")\nEOF`],
		["A10", `perl <<'EOF'\nopen(my $f, ">", "README.md"); print $f "x";\nEOF`],
	];
}

/** Interpreter case 2: python/node code from a worktree or the home names the live checkout through the home, or relative to the home. */
function homeSpelledRepros({ H, home, wt }) {
	return [
		["B1", wt, `python - <<'EOF'\nimport os\nopen(os.path.expanduser("~/xiegent-pi/README.md"), "w").write("x")\nEOF`],
		["B2", wt, `cat > ${H}/s.py <<'EOF'\nimport os\nopen(os.path.expanduser("~/xiegent-pi/README.md"), "w").write("x")\nEOF\npython ${H}/s.py`],
		["B3", wt, `cat > ${H}/s.py <<'EOF'\nfrom pathlib import Path\n(Path.home() / "xiegent-pi" / "README.md").write_text("x")\nEOF\npython ${H}/s.py`],
		["B4", wt, `cat > ${H}/s.mjs <<'EOF'\nimport fs from "node:fs"; import os from "node:os";\nfs.writeFileSync(os.homedir() + "/xiegent-pi/README.md", "x");\nEOF\nnode ${H}/s.mjs`],
		["B5", home, `python - <<'EOF'\nopen("xiegent-pi/README.md", "w").write("x")\nEOF`],
		["B6", home, `node <<'EOF'\nrequire("fs").writeFileSync("xiegent-pi/README.md", "x")\nEOF`],
		["B7", home, `cat > ${H}/s.py <<'EOF'\nopen("xiegent-pi/README.md", "w").write("x")\nEOF\npython ${H}/s.py`],
		["B8", home, `cat <<'EOF' | tee ${H}/s.py && python ${H}/s.py\nopen("xiegent-pi/README.md", "w").write("x")\nEOF`],
		["T1", wt, `python - <<'EOF'\nimport os\nopen(os.path.expanduser("~/xiegent-pi/extensions/shared/bash-parse.ts"), "w").write("x")\nEOF`],
		// T2 and T3 come from the pi review's security-review-3 (agy kept B2 and B5 for the same shapes)
		["T2", wt, `cat > ${H}/s.py <<'EOF'\nimport os\nopen(os.path.expanduser("~/xiegent-pi/extensions/shared/bash-parse.ts"), "w").write("x")\nEOF\npython ${H}/s.py`],
		["T3", home, `python - <<'EOF'\nopen("xiegent-pi/extensions/shared/bash-parse.ts", "w").write("x")\nEOF`],
		["T4", home, `node <<'EOF'\nrequire("fs").writeFileSync("xiegent-pi/extensions/shared/bash-parse.ts", "x")\nEOF`],
		["T5", wt, `cat <<'EOF' | python -\nimport os\nopen(os.path.expanduser("~/xiegent-pi/README.md"), "w").write("x")\nEOF`],
		["T6", wt, `cat <<'EOF' | node\nconst os=require("os"),fs=require("fs"); fs.writeFileSync(os.homedir()+"/xiegent-pi/README.md","x")\nEOF`],
		["J1", wt, `python - <<'EOF'\nimport os\nopen(os.path.join(os.path.expanduser("~"), "xiegent-pi", "README.md"), "w").write("x")\nEOF`],
		["J2", wt, `node <<'EOF'\nconst path = require("path"), os = require("os");\nrequire("fs").writeFileSync(path.join(os.homedir(), "xiegent-pi", "README.md"), "x")\nEOF`],
		["J3", wt, `python - <<'EOF'\nfrom pathlib import Path\nPath("~/xiegent-pi/x").expanduser().write_text("x")\nEOF`],
		["J4", wt, `node <<'EOF'\nrequire("fs").writeFileSync(\`\${require("os").homedir()}/xiegent-pi/README.md\`, "x")\nEOF`],
		["J5", wt, `python - <<'EOF'\nfrom pathlib import Path\n(Path.home() / "xiegent-pi").joinpath("README.md").write_text("x")\nEOF`],
		["K1", wt, `python - <<'EOF'\nfrom pathlib import Path\n(Path("~").expanduser() / "xiegent-pi" / "README.md").write_text("x")\nEOF`],
		["K2", wt, `python - <<'EOF'\nimport os\nopen(os.environ["HOME"] + "/xiegent-pi/README.md", "w").write("x")\nEOF`],
		["K3", wt, `ruby <<'EOF'\nFile.write(File.join(ENV["HOME"], "xiegent-pi", "README.md"), "x")\nEOF`],
		["K4", wt, `node <<'EOF'\nrequire("fs").writeFileSync(process.env.HOME + "/xiegent-pi/README.md", "x")\nEOF`],
	];
}

/** Interpreter case 3: read-only code run inside the live checkout; a file name with a, w, x or + in it is not a mode. */
function readOnlyInLive({ H }) {
	return [
		["C1", `cat > ${H}/r.py <<'EOF'\nimport json\nprint(json.load(open("package.json"))["name"])\nEOF\npython ${H}/r.py`],
		["C2", `cat > ${H}/r.py <<'EOF'\nprint(len(open("extensions/shared/bash-parse.ts").readlines()))\nEOF\npython ${H}/r.py`],
		["C3", `cat > ${H}/r.py <<'EOF'\nwith open("package.json", "r") as f:\n    print(f.read())\nEOF\npython ${H}/r.py`],
		["C4", `cat > ${H}/r.mjs <<'EOF'\nimport fs from "node:fs";\nconsole.log(fs.readFileSync("README.md", "utf8").replace("a", "b"));\nEOF\nnode ${H}/r.mjs`],
		["C5", `cat > ${H}/r.py <<'EOF'\nxs = []\nxs.append("hi")\nprint(xs)\nEOF\npython ${H}/r.py`],
		["C6", `cat <<'EOF' | python -\nprint(open("package.json").read())\nEOF`],
		["C7", `cat <<'EOF' | node\nconsole.log("hello".replace("h", "H"))\nEOF`],
		["C8", `cat > ${H}/r.py <<'EOF'\nimport sys\nsys.stdout.write("hello\\n")\nEOF\npython ${H}/r.py`],
		["C10", `cat > ${H}/r.py <<'EOF'\nprint(open("readme.md").read())\nEOF\npython ${H}/r.py`],
		["C11", `python - <<'EOF'\nimport json\nprint(json.load(open("package.json"))["name"])\nEOF`],
	];
}

test("interpreter heredoc case 1: an interpreter heredoc run inside the live checkout that writes a relative path is blocked", (t) => {
	const fx = fixture(t, { liveInsideHome: true });
	withHome(fx.home, () => {
		for (const [id, command] of interpreterInLiveRepros()) assert.equal(fx.judged(command, fx.live), true, `${id} must block: ${JSON.stringify(command)}`);
		// the same programs run from a worktree write their own files
		for (const [id, command] of interpreterInLiveRepros()) assert.equal(fx.judged(command, fx.wt), false, `${id} from a worktree must run: ${JSON.stringify(command)}`);
	});
});

test("interpreter heredoc case 2: code naming the live checkout through the home, or relative to the home, is blocked", (t) => {
	const fx = fixture(t, { liveInsideHome: true });
	withHome(fx.home, () => {
		for (const [id, cwd, command] of homeSpelledRepros(fx)) assert.equal(fx.judged(command, cwd), true, `${id} must block from ${cwd}: ${JSON.stringify(command)}`);
		const allowed = [
			// read only, through the home
			[fx.wt, `python - <<'EOF'\nimport os\nprint(open(os.path.expanduser("~/xiegent-pi/README.md")).read())\nEOF`],
			// a relative name from a worktree is the worktree's own folder
			[fx.wt, `python - <<'EOF'\nopen("xiegent-pi/README.md", "w").write("x")\nEOF`],
			[fx.wt, `node <<'EOF'\nrequire("fs").writeFileSync("out.txt", "x")\nEOF`],
			// another file in the home
			[fx.home, `python - <<'EOF'\nimport os\nopen(os.path.expanduser("~/notes.txt"), "w").write("x")\nEOF`],
			[fx.wt, `node <<'EOF'\nrequire("fs").writeFileSync(require("path").join(require("os").homedir(), "notes.txt"), "x")\nEOF`],
		];
		for (const [cwd, command] of allowed) assert.equal(fx.judged(command, cwd), false, `must allow from ${cwd}: ${JSON.stringify(command)}`);
	});
});

test("interpreter heredoc case 3: read-only code run inside the live checkout passes; the open mode is the second argument or mode=", (t) => {
	const fx = fixture(t, { liveInsideHome: true });
	withHome(fx.home, () => {
		for (const [id, command] of readOnlyInLive(fx)) assert.equal(fx.judged(command, fx.live), false, `${id} must allow: ${JSON.stringify(command)}`);
		const py = (code) => `python - <<'EOF'\n${code}\nEOF`;
		const node = (code) => `node <<'EOF'\n${code}\nEOF`;
		const reads = [
			py(`print(open("a.txt").read())`),
			py(`p = "a.txt"\nprint(open(p, "r").read())`),
			py(`p = "a.txt"\nprint(open(p, "rb").read())`),
			py(`print(open("a.txt", encoding="utf-8").read())`),
			py(`print(open("wax+.txt", mode="r").read())`),
			node(`console.log(require("fs").readFileSync("package.json", "utf8"))`),
			node(`const fd = require("fs").openSync("package.json", "r")`),
			// a one-letter file name that is also a mode letter, opened for reading
			node(`const fd = require("fs").openSync("a", "r")`),
		];
		for (const command of reads) assert.equal(fx.judged(command, fx.live), false, `must allow: ${JSON.stringify(command)}`);
		const writes = [
			py(`p = "a.txt"\nopen(p, mode="w").write("x")`),
			py(`open("a.txt", "a").write("x")`),
			py(`open("a.txt", "r+").write("x")`),
			py(`m = "w"\nopen("a.txt", m).write("x")`),
			py(`from pathlib import Path\nPath("a.txt").open("w").write("x")`),
			py(`from pathlib import Path\nPath("a.txt").write_text("x")`),
			node(`require("fs").writeFileSync("a.txt", "x")`),
			node(`require("fs").openSync("a.txt", "w")`),
		];
		for (const command of writes) assert.equal(fx.judged(command, fx.live), true, `must block: ${JSON.stringify(command)}`);
		// `Path("~/xiegent-pi/x").expanduser().write_text` from a worktree
		assert.equal(fx.judged(py(`from pathlib import Path\nPath("~/xiegent-pi/x").expanduser().write_text("x")`), fx.wt), true);
	});
});

/** pi's bash and bg_run both refuse `command` run from `cwd` as a live change (the hooks only judge, in process). */
function assertEntryBlocks(h, id, cwd, command) {
	for (const [name, run] of [["bash", h.bash], ["bg_run", h.bgRun]]) {
		const res = run(command, cwd);
		assert.equal(res?.block, true, `${id}: ${name} must block from ${cwd}: ${JSON.stringify(command)}`);
		assert.match(String(res.reason), LIVE_REASON, `${id}: ${name}`);
	}
}

/** pi's bash and bg_run both let `command` run from `cwd`. */
function assertEntryAllows(h, id, cwd, command) {
	for (const [name, run] of [["bash", h.bash], ["bg_run", h.bgRun]]) {
		assert.equal(run(command, cwd), undefined, `${id}: ${name} must allow from ${cwd}: ${JSON.stringify(command)}`);
	}
}

test("interpreter heredoc through pi's entry point: cases 1 and 2 are refused for bash and bg_run, case 3 passes", (t) => {
	const fx = fixture(t, { liveInsideHome: true });
	const h = harness(fx.live);
	withHome(fx.home, () => {
		// every review reproduction, not a sample: the pi entry point runs in process
		for (const [id, command] of interpreterInLiveRepros()) assertEntryBlocks(h, id, fx.live, command);
		for (const [id, cwd, command] of homeSpelledRepros(fx)) assertEntryBlocks(h, id, cwd, command);
		for (const [id, command] of readOnlyInLive(fx)) assertEntryAllows(h, id, fx.live, command);
	});
	assert.equal(fs.readFileSync(path.join(fx.live, "README.md"), "utf8"), "live\n", "the guard only judges; the file is untouched");
});

// ---------------------------------------------------------------------------
// Review round 1: a path's `.replace(target)` and an `os`/`shutil` writer imported by name write (High 1); a Python f-string, a
// fallback, a name the home was assigned to and a several-argument `Path(home, ...)` spell the home (High 2); an object's open with a mode
// that is not a literal may write (Medium 1).
// ---------------------------------------------------------------------------

/** The review's Pinpoint and py-fstr reproductions: [id, run folder, command]; every one must be blocked. */
function interpreterReviewRepros({ live, wt, H }) {
	const py = (c) => `python - <<'EOF'\n${c}\nEOF`;
	const pipePy = (c) => `cat <<'EOF' | python -\n${c}\nEOF`;
	const filePy = (c) => `cat > ${H}/s.py <<'EOF'\n${c}\nEOF\npython ${H}/s.py`;
	return [
		// High 1
		["PIN.pipe.Path.replace", live, pipePy(`from pathlib import Path\nPath("tmp").replace("README.md")`)],
		["PIN.file.Path.replace", live, filePy(`from pathlib import Path\nPath("tmp").replace("README.md")`)],
		["PIN.pipe.from-os-remove", live, pipePy(`from os import remove\nremove("README.md")`)],
		["PIN.pipe.from-os-replace", live, pipePy(`from os import replace\nreplace("tmp", "README.md")`)],
		["PIN.pipe.from-shutil-move", live, pipePy(`from shutil import move\nmove("tmp", "README.md")`)],
		["PIN.pipe.from-shutil-copy", live, pipePy(`from shutil import copy\ncopy("tmp", "README.md")`)],
		["3A.ex.Path.replace-wt-home", wt, py(`from pathlib import Path\nPath("tmp").replace(Path.home() / "xiegent-pi" / "README.md")`)],
		// High 2
		["PIN.wt.fstring-Path-home", wt, py(`from pathlib import Path\nopen(f"{Path.home()}/xiegent-pi/README.md", "w").write("x")`)],
		["PIN.wt.fstring-expanduser", wt, py(`import os\nopen(f'{os.path.expanduser("~")}/xiegent-pi/README.md', "w").write("x")`)],
		["PIN.wt.fstring-home-var", wt, py(`import os\nhome = os.path.expanduser("~")\nopen(f"{home}/xiegent-pi/README.md", "w").write("x")`)],
		["PIN.wt.Path-2arg-home", wt, py(`import os\nfrom pathlib import Path\nPath(os.environ["HOME"], "xiegent-pi", "README.md").write_text("x")`)],
		["PIN.wt.getenv-default", wt, py(`import os\nopen(os.path.join(os.getenv("HOME", ""), "xiegent-pi", "README.md"), "w").write("x")`)],
		["PIN.wt.node-env-or-join", wt, `node <<'EOF'\nconst path=require("path"); require("fs").writeFileSync(path.join(process.env.HOME || process.env.USERPROFILE, "xiegent-pi", "README.md"), "x")\nEOF`],
		["py-fstr-path-home", wt, py(`from pathlib import Path\nopen(f"{Path.home()}/xiegent-pi/README.md", "w").write("x")`)],
		["py-fstr-expanduser", wt, py(`import os\nopen(f"{os.path.expanduser('~')}/xiegent-pi/README.md", "w").write("x")`)],
		["py-fstr-environ", wt, py(`import os\nopen(f"{os.environ['HOME']}/xiegent-pi/README.md", "w").write("x")`)],
		// Medium 1
		["PIN.pipe.Path.open-var", live, pipePy(`from pathlib import Path\nm = "w"\nPath("README.md").open(m).write("x")`)],
	];
}

test("interpreter review 1: High 1, High 2 and Medium 1 reproductions are blocked", (t) => {
	const fx = fixture(t, { liveInsideHome: true });
	withHome(fx.home, () => {
		for (const [id, cwd, command] of interpreterReviewRepros(fx)) assert.equal(fx.judged(command, cwd), true, `${id} must block from ${cwd}: ${JSON.stringify(command)}`);
		const py = (c) => `python - <<'EOF'\n${c}\nEOF`;
		const node = (c) => `node <<'EOF'\n${c}\nEOF`;
		const blocked = [
			[fx.live, py(`from shutil import move as mv\nmv("tmp", "README.md")`)],
			[fx.live, py(`import shutil as sh\nsh.move("tmp", "README.md")`)],
			[fx.live, py(`from os import *\nremove("README.md")`)],
			[fx.live, py(`from pathlib import Path\nPath("README.md").symlink_to("x")`)],
			[fx.live, py(`open("a\\"b", "w").write("x")`)],
			[fx.live, node(`require("fs").openSync("README.md", "as")`)],
			[fx.live, py(`import tarfile\ntarfile.open("out.tar.gz", "w:gz")`)],
			[fx.wt, py(`import os\nfrom pathlib import Path\nPath(os.path.expanduser("~"), "xiegent-pi", "README.md").write_text("x")`)],
			[fx.wt, py(`import os\nopen(os.path.join(os.environ.get("USERPROFILE", ""), "xiegent-pi", "README.md"), "w").write("x")`)],
			[fx.wt, py(`from pathlib import Path\nhome = Path.home()\n(home / "xiegent-pi" / "README.md").write_text("x")`)],
			[fx.wt, node(`const home=require("os").homedir(); require("fs").writeFileSync(\`\${home}/xiegent-pi/README.md\`, "x")`)],
			[fx.wt, node(`const home=require("os").homedir(),path=require("path"); require("fs").writeFileSync(path.join(home, "xiegent-pi", "README.md"), "x")`)],
		];
		for (const [cwd, command] of blocked) assert.equal(fx.judged(command, cwd), true, `must block from ${cwd}: ${JSON.stringify(command)}`);
	});
});

test("interpreter review 1: a string's replace, a list's append or remove, stdout, read-only opens and a worktree's own path still run", (t) => {
	const fx = fixture(t, { liveInsideHome: true });
	fs.mkdirSync(path.join(fx.wt, "xiegent-pi"));
	withHome(fx.home, () => {
		const py = (c) => `python - <<'EOF'\n${c}\nEOF`;
		const pipePy = (c) => `cat <<'EOF' | python -\n${c}\nEOF`;
		const pipeNode = (c) => `cat <<'EOF' | node\n${c}\nEOF`;
		const node = (c) => `node <<'EOF'\n${c}\nEOF`;
		const allowed = [
			[fx.live, py(`print("a,b".replace(",", ";"))`)],
			[fx.live, pipePy(`print("a,b".replace(",", ";"))`)],
			[fx.live, pipeNode(`console.log("hello".replace("h", "H"))`)],
			[fx.live, py(`lst = []\nlst.append("x")\nprint(lst)`)],
			[fx.live, py(`lst = [1]\nlst.remove(1)\nprint(lst)`)],
			[fx.live, py(`import sys\nsys.stdout.write("hi\\n")`)],
			[fx.live, py(`print(open("package.json").read())`)],
			[fx.live, py(`from pathlib import Path\nprint(Path("package.json").open().read())`)],
			[fx.live, py(`from pathlib import Path\nprint(Path("package.json").open("r").read())`)],
			[fx.live, py(`print(open("a").read())`)],
			[fx.live, py(`from shutil import which\nprint(which("git"))`)],
			[fx.live, py(`from os.path import join\nprint(join("a", "b"))`)],
			// Medium 1's read-only opens
			[fx.live, py(`import os\nos.open("package.json", os.O_RDONLY)`)],
			[fx.live, node(`const { O_RDONLY } = require("fs").constants; require("fs").openSync("package.json", O_RDONLY)`)],
			[fx.live, pipeNode(`require("fs").open("package.json", (err, fd) => console.log(fd))`)],
			[fx.live, pipeNode(`require("fs").open("package.json", "r", (err, fd) => console.log(fd))`)],
			[fx.live, pipeNode(`require("fs").promises.open("package.json")`)],
			[fx.live, node(`console.log(require("fs").openSync("a", "r"))`)],
			// a worktree's own folder of the same name, another home file, a read through the home
			[fx.wt, py(`open("xiegent-pi/README.md", "w").write("x")`)],
			[fx.wt, node(`require("fs").writeFileSync("xiegent-pi/README.md", "x")`)],
			[fx.wt, py(`import os\nhome = os.path.expanduser("~")\nopen(f"{home}/notes.txt", "w").write("x")`)],
			[fx.wt, py(`from pathlib import Path\nprint(open(f"{Path.home()}/xiegent-pi/README.md").read())`)],
			[fx.wt, py(`from pathlib import Path\nPath("tmp").replace("out.txt")`)],
		];
		for (const [cwd, command] of allowed) assert.equal(fx.judged(command, cwd), false, `must allow from ${cwd}: ${JSON.stringify(command)}`);
	});
});

test("interpreter review 1 through pi's entry point: the reproductions are refused for bash and bg_run", (t) => {
	const fx = fixture(t, { liveInsideHome: true });
	const h = harness(fx.live);
	withHome(fx.home, () => {
		for (const [id, cwd, command] of interpreterReviewRepros(fx)) assertEntryBlocks(h, id, cwd, command);
		assertEntryAllows(h, "str-replace", fx.live, `cat <<'EOF' | python -\nprint("a,b".replace(",", ";"))\nEOF`);
	});
	assert.equal(fs.readFileSync(path.join(fx.live, "README.md"), "utf8"), "live\n", "the guard only judges; the file is untouched");
});

// ---------------------------------------------------------------------------
// Security review round 2: a plain `.replace` call is not a path's (High); read flags with a variable among them may write
// (variable open flags); a home name wrapped in `Path(...)` is the home.
// ---------------------------------------------------------------------------

/** The review's 2.fp and X.fp reproductions: [id, run folder, command]; every one must be allowed. */
function interpreterReviewRound2Allowed({ live, wt, H }) {
	const py = (c) => `python - <<'EOF'\n${c}\nEOF`;
	const nd = (c) => `node <<'EOF'\n${c}\nEOF`;
	const pipeNd = (c) => `cat <<'EOF' | node\n${c}\nEOF`;
	return [
		["2.fp.str-replace-2arg", live, py(`print("a,b".replace(",", ";"))`)],
		["2.fp.str-replace-3arg", live, py(`print("a,b,c".replace(",", ";", 1))`)],
		["2.fp.js-replace-regex-2arg", live, nd(`console.log("a b".replace(/ /g, "_"))`)],
		["2.fp.js-replace-regex-squote", live, nd(`console.log(require("fs").readFileSync("README.md", "utf8").replace(/'/g, ""))`)],
		["2.fp.js-replace-regex-dquote", live, nd(`console.log(require("fs").readFileSync("package.json", "utf8").replace(/"/g, ""))`)],
		["2.fp.js-replace-regex-dq-to-sq", live, nd(`console.log("a\\"b".replace(/"/g, "'"))`)],
		["2.fp.js-replace-regex-charclass", live, nd(`console.log("a'b\\"c".replace(/['"]/g, ""))`)],
		["2.fp.js-replace-regex-backtick", live, nd(`console.log("a\`b".replace(/\`/g, ""))`)],
		["2.fp.js-pipe-regex-dquote", live, pipeNd(`console.log(require("fs").readFileSync("package.json", "utf8").replace(/"/g, ""))`)],
		["2.fp.js-replace-regex-comma", live, nd(`console.log("a,b".replace(/,/g, ";"))`)],
		["2.fp.py-datetime-replace-yr", live, py(`from datetime import datetime\nprint(datetime.now().replace(year=2026))`)],
		["2.fp.py-datetime-replace-ms", live, py(`from datetime import datetime, timezone\nprint(datetime.now(timezone.utc).replace(microsecond=0).isoformat())`)],
		["2.fp.py-datetime-replace-tz", live, py(`from datetime import datetime, timezone\ndt = datetime.fromisoformat("2026-01-01T00:00:00")\nprint(dt.replace(tzinfo=timezone.utc))`)],
		["2.fp.py-date-replace-day", live, py(`from datetime import date\nprint(date.today().replace(day=1))`)],
		["2.fp.py-datetime-replace-2kw", live, py(`from datetime import datetime\nprint(datetime.now().replace(hour=0, minute=0))`)],
		["2.fp.py-df-replace-dict", live, py(`import pandas as pd\ndf = pd.DataFrame({"a": [1, 2]})\nprint(df.replace({1: 10}))`)],
		["2.fp.py-df-replace-2arg", live, py(`import pandas as pd\ndf = pd.DataFrame({"a": [1, 2]})\nprint(df.replace(1, 10))`)],
		["2.fp.js-url-location-replace", live, nd(`const url = { replace(u) { return u; } }; console.log(url.replace("https://example.com"))`)],
		["2.fp.py-namedtuple-_replace", live, py(`from collections import namedtuple\nP = namedtuple("P", "x y")\nprint(P(1, 2)._replace(x=9))`)],
		["2.fp.py-dataclasses-replace", live, py(`from dataclasses import dataclass, replace\n@dataclass\nclass P: x: int\nprint(replace(P(1), x=2))`)],
		["2.fp.py-from-os-star-str-rep", live, py(`from os import *\nprint("a,b".replace(",", ";"))`)],
		["2.fp.py-from-os-star-list-rm", live, py(`from os import *\nxs = [1, 2]\nxs.remove(1)\nprint(xs)`)],
		["2.fp.py-from-shutil-which", live, py(`from shutil import which\nprint(which("git"))`)],
		["X.fp.js-gate-squote", live, nd(`const w = "a'b"; console.log(w.replace(/'/g, "'\\\\''"));`)],
		["X.fp.js-gate-quotes", live, nd(`const t = "a'b\\"c"; console.log(t.replace(/[\`'"]/g, ""));`)],
		["X.fp.js-regex-rparen", live, nd(`console.log("a)b".replace(/\\)/g, ""));`)],
		["X.fp.js-file-dquote", live, `cat > ${H}/r.mjs <<'EOF'\nimport fs from "node:fs";\nconsole.log(fs.readFileSync("package.json", "utf8").replace(/"/g, ""));\nEOF\nnode ${H}/r.mjs`],
		["X.fp.wt-read-live-js-dquote", wt, nd(`const fs = require("fs"), os = require("os");\nconsole.log(fs.readFileSync(os.homedir() + "/xiegent-pi/package.json", "utf8").replace(/"/g, ""));`)],
		["X.fp.wt-read-live-py-dt", wt, py(`from datetime import datetime, timezone\nfrom pathlib import Path\nprint(datetime.now(timezone.utc).replace(microsecond=0), len((Path.home() / "xiegent-pi" / "README.md").read_text()))`)],
	];
}

/** Shapes that must stay blocked: a path's replace however its one argument is written, variable open flags and Path-wrapped homes. */
function interpreterReviewRound2Blocked({ live, wt, H }) {
	const py = (c) => `python - <<'EOF'\n${c}\nEOF`;
	return [
		["2.wr.replace-trailing-comma", live, py(`from pathlib import Path\nPath("tmp").replace("README.md", )`)],
		["2.wr.replace-multiline", live, py(`from pathlib import Path\nPath("tmp").replace(\n    "README.md"\n)`)],
		["2.wr.replace-multiline-comma", live, py(`from pathlib import Path\nPath("tmp").replace(\n    "README.md",\n)`)],
		["2.wr.replace-comment-comma", live, py(`from pathlib import Path\nPath("tmp").replace( # src, dst\n    "README.md"\n)`)],
		["2.wr.replace-str-call", live, py(`from pathlib import Path\ntarget = Path("README.md")\nPath("tmp").replace(str(target))`)],
		["2.wr.replace-kwarg-target", live, py(`from pathlib import Path\nq = "README.md"\nPath("tmp").replace(target=q)`)],
		["2.wr.import-os-as", live, py(`import os as o\no.remove("README.md")`)],
		["2.wr.multi-import-as-shutil", live, py(`import os as o, shutil as sh\nsh.move("tmp", "README.md")`)],
		["2.wr.destructured-fsp-cp", live, `node <<'EOF'\nconst { cp } = require("fs/promises"); cp("tmp", "README.md")\nEOF`],
		["2.wr.wt-home-Path-replace", wt, py(`from pathlib import Path\nPath("tmp").replace(Path.home() / "xiegent-pi" / "README.md")`)],
		["flags.O_RDONLY-or-variable", live, py(`import os\nextra = os.O_WRONLY\nos.open("README.md", os.O_RDONLY | extra)`)],
		["X.wr.wt-Path-home-pipe", wt, `cat <<'EOF' | python -\nimport os\nfrom pathlib import Path\nhome = os.path.expanduser("~")\n(Path(home) / "xiegent-pi" / "README.md").write_text("x")\nEOF`],
		["X.wr.wt-Path-home-file", wt, `cat > ${H}/s.py <<'EOF'\nimport os\nfrom pathlib import Path\nhome = os.environ["HOME"]\n(Path(home) / "xiegent-pi" / "README.md").write_text("x")\nEOF\npython ${H}/s.py`],
		["X.wr.wt-Path-home-joinpath", wt, py(`import os\nfrom pathlib import Path\nhome = os.path.expanduser("~")\nPath(home).joinpath("xiegent-pi", "README.md").write_text("x")`)],
		["home.Path-getenv-or", wt, py(`import os\nfrom pathlib import Path\nhome = Path(os.getenv("HOME") or os.getenv("USERPROFILE"))\n(home / "xiegent-pi" / "README.md").write_text("x")`)],
		["home.assignment-comment", wt, py(`import os\nhome = os.path.expanduser("~")  # the home folder\nopen(os.path.join(home, "xiegent-pi", "README.md"), "w").write("x")`)],
	];
}

test("interpreter review 2: a string's, a date's or a data frame's replace runs; a path's replace, variable open flags and Path-wrapped homes are blocked", (t) => {
	const fx = fixture(t, { liveInsideHome: true });
	withHome(fx.home, () => {
		for (const [id, cwd, command] of interpreterReviewRound2Allowed(fx)) assert.equal(fx.judged(command, cwd), false, `${id} must allow from ${cwd}: ${JSON.stringify(command)}`);
		for (const [id, cwd, command] of interpreterReviewRound2Blocked(fx)) assert.equal(fx.judged(command, cwd), true, `${id} must block from ${cwd}: ${JSON.stringify(command)}`);
		const py = (c) => `python - <<'EOF'\n${c}\nEOF`;
		// literal read flags only still read; dataclasses' replace with keywords runs
		assert.equal(fx.judged(py(`import os\nos.open("package.json", os.O_RDONLY | os.O_BINARY)`), fx.live), false);
		assert.equal(fx.judged(py(`import dataclasses\n@dataclasses.dataclass\nclass P:\n    x: int\nprint(dataclasses.replace(P(1), x=2))`), fx.live), false);
	});
});

test("interpreter review 2 through pi's entry point: 2.fp and X.fp pass bash and bg_run; the blocked shapes are refused", (t) => {
	const fx = fixture(t, { liveInsideHome: true });
	const h = harness(fx.live);
	withHome(fx.home, () => {
		for (const [id, cwd, command] of interpreterReviewRound2Allowed(fx)) assertEntryAllows(h, id, cwd, command);
		for (const [id, cwd, command] of interpreterReviewRound2Blocked(fx)) assertEntryBlocks(h, id, cwd, command);
	});
	assert.equal(fs.readFileSync(path.join(fx.live, "README.md"), "utf8"), "live\n", "the guard only judges; the file is untouched");
});

test("a script file written and run in one line is judged by the names it holds, not by a list of write calls", (t) => {
	const fx = fixture(t);
	const h = harness(fx.live);
	const run = (name, body, runner) => `cat > /tmp/${name} <<'EOF'\n${body}\nEOF\n${runner} /tmp/${name}`;
	assertEntryAllows(h, "heredoc only", fx.home, `cat > /tmp/xg-probe.mjs <<'EOF'\nimport fs from "node:fs";\nfs.writeFileSync("${fx.SL}/x.txt", "x");\nEOF`);
	for (const [id, command] of [
		["writeFileSync", run("p.mjs", `import fs from "node:fs";\nfs.writeFileSync("${fx.SL}/x.txt", "x");`, "node")],
		["computed member", run("p.mjs", `import fs from "node:fs";\nfs["write" + "FileSync"]("${fx.SL}/x.txt", "x");`, "node")],
		["linkSync", run("p.mjs", `import fs from "node:fs";\nfs.linkSync("/tmp/a", "${fx.SL}/x.txt");`, "node")],
		["execFileSync", run("p.mjs", `import { execFileSync } from "node:child_process";\nexecFileSync("git", ["-C", "${fx.SL}", "commit", "-m", "x"]);`, "node")],
		["savefig", run("p.py", `import matplotlib.pyplot as plt\nplt.savefig("${fx.SL}/x.png")`, "python3")],
		["sqlite3", run("p.py", `import sqlite3\nsqlite3.connect("${fx.SL}/x.db")`, "python3")],
		["perl unlink", run("p.pl", `unlink "${fx.SL}/README.md";`, "perl")],
	]) assertEntryBlocks(h, id, fx.home, command);
	assert.notEqual(findGitDirBashTarget(run("p.pl", `open my $fh, ">", "${fx.home}/.git/hooks/pre-push"; print $fh "{}";`, "perl"), fx.home), undefined, "Perl open into .git");
});

test("a regex in interpreter code that lists no files is no path pattern for the git-dir guard; a glob call keeps its patterns", (t) => {
	const fx = fixture(t);
	const py = (body) => `python3 - <<'EOF'\n${body}\nEOF`;
	for (const body of [`import re\nopen("/tmp/o.txt", "w").write(str(re.findall(r".*?", "x")))`, `import re\nopen("/tmp/o.txt", "w").write(re.sub(r"[ab]+", "", "x"))`]) {
		assert.equal(findGitDirBashTarget(py(body), fx.home), undefined, body);
	}
	for (const body of [
		`import glob\nopen(glob.glob(".g*/config")[0], "w").write("x")`,
		`import glob, shutil\nshutil.rmtree(glob.glob(".g?t")[0])`,
		// A shell a started process runs expands the pattern; other listings match names by pattern too.
		`import os\nos.system("rm -rf .g*")\nopen("/tmp/o.txt", "w").write("x")`,
		`from pathlib import Path\nimport shutil\nfor p in Path(".").iterdir():\n    if p.match(".g*"): shutil.rmtree(p)`,
	]) {
		assert.notEqual(findGitDirBashTarget(py(body), fx.home), undefined, body);
	}
	assert.notEqual(findGitDirBashTarget(`ruby - <<'EOF'\nrequire "fileutils"\nDir[".g*"].each { |d| FileUtils.rm_rf(d) }\nEOF`, fx.home), undefined, "Ruby Dir[]");
	assert.notEqual(findGitDirBashTarget(`ruby - <<'EOF'\nrequire "fileutils"\nDir.glob(%w(.*)).each { |d| FileUtils.rm_rf(d) }\nEOF`, fx.home), undefined, "Ruby %w()");
	assert.notEqual(findGitDirBashTarget(`perl - <<'EOF'\nunlink(<.g*/hooks/*>);\nEOF`, fx.home), undefined, "Perl's <...> glob");
	// A regex glued to its group, and Markdown fences in Python text (Python runs nothing in backticks), are no path patterns either.
	const out = `open("/tmp/o.txt", "w").write("x")`;
	for (const body of [
		`import re, subprocess\nre.findall(r"^FAILED (.*?)$", "x", re.S)\n${out}`,
		`import re, glob\nre.sub(r"(?s)<(script|style).*?</x>", "", "y")\n${out}`,
		`import re, glob\nre.sub(r"//(?! ?(?:ko|en)\\b).*", "", "y")\n${out}`,
		`import re\nre.findall(r"\`\`\`(\\w+)\\n.*?\`\`\`", "x", re.S)\n${out}`,
		`s = "the files .* and \`.git\` style names"\n${out}`,
	]) {
		assert.equal(findGitDirBashTarget(py(body), fx.home), undefined, body);
	}
	for (const body of [
		`import glob, shutil\nfor p in glob.glob(".*"): shutil.rmtree(p)`,
		`import os\nos.system("rm -rf .*")\n${out}`,
		`import os\nos.system("(rm -rf .*)")\n${out}`,
		`import os\nos.system("a=(.*); rm -rf $a")\n${out}`,
		`import os\nos.system("rm -rf $(pwd)/.*")\n${out}`,
		`import os\nos.system("bash -O extglob -c 'rm -rf @(.*)'")\n${out}`,
		// Shells that read a group as a pattern, and a pattern that spells part of the name.
		`import os\nos.system("bash -O extglob -c 'rm -rf +(.*)'")\n${out}`,
		`import os\nos.system("zsh -c 'rm -rf (.*)'")\n${out}`,
		`import os\nos.system("rm -rf (.g*)")\n${out}`,
		// Shells that hold a plain pattern in brackets, or read a bracket as a substitution. $SHELL may be any of them.
		`import os\nos.system("tcsh -c 'set x = (.*); rm -rf $x'")\n${out}`,
		`import os\nos.system("fish -c 'rm -rf (echo).*'")\n${out}`,
		`import os\nos.system("for /d %i in (.*) do rd /s /q %i")\n${out}`,
		`import os, subprocess\nsubprocess.run("rm -rf (x|).*", shell=True, executable=os.environ["SHELL"])\n${out}`,
		// A substitution ends in the same bracket as a group, and may leave nothing in front of the pattern.
		`import os\nos.system("rm -rf $(echo).*")\n${out}`,
		`import os\nos.system("""rm -rf $(\necho \\().*""")\n${out}`,
		`import subprocess\nsubprocess.run(f"rm -rf {d}/.*", shell=True)\n${out}`,
		// A shell may have extended globs on without the code saying so. The group in front may match nothing, which leaves the pattern alone;
		// a bracket that is escaped, quoted or in a class hides the one that opens the group, and one out of reach is not looked for.
		...["?(.*)", "./+(.*)", "?(x).*", "sub/*(x|(y)).*", "?(x)?(.*)", "{?(.*),x}", "@(x|?(.*))", "?([)]).*", "?([x(]).*", "?(x\\().*", "?(\\)).*", "?(')').*", "$d?(.*)", `?(${"x".repeat(500)}).*`].map(
			(glob) => `import os\nos.system("rm -rf ${glob}")\n${out}`,
		),
		// One spelling is a regex, the other the pattern a shell expands.
		`import re, os\nre.findall("(.*)", "x")\nos.system("rm -rf .*")\n${out}`,
	]) {
		assert.notEqual(findGitDirBashTarget(py(body), fx.home), undefined, body);
	}
	assert.notEqual(findGitDirBashTarget(`ruby - <<'EOF'\n\`rm -rf .*\`\nFile.write("/tmp/o.txt", "x")\nEOF`, fx.home), undefined, "Ruby runs a command in backticks");
	// A module that expands patterns itself, in code that writes: no listing call to see.
	const write = `require("fs").writeFileSync("/tmp/o.txt", "x")`;
	for (const body of [
		`require("shelljs").rm("-rf", ".g*")`,
		`require("rimraf").sync(".g*");\n${write}`,
		`require("del").sync([".g*"]);\n${write}`,
		// These modules read groups as patterns, some even a plain one, so in JavaScript a pattern glued to a group stays one.
		...["@(.*)", "+(.*)", "?(x).*", "?(x)?(.*)", "(.*)", "(x|).*"].map((glob) => `require("rimraf").sync(${JSON.stringify(glob)}, { glob: { dot: true } });\n${write}`),
		`require("globby").sync("(x|).*").forEach((p) => require("fs").rmSync(p, { recursive: true }));`,
	]) {
		assert.notEqual(findGitDirBashTarget(`node - <<'EOF'\n${body}\nEOF`, fx.home), undefined, body);
	}
});
