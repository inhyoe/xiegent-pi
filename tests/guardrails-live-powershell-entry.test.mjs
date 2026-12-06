// F16 through pi's real entry point: the guardrails factory's tool_call handler for bash and bg_run
// (spec 2026-11-29-agy-pi-split F16, to-do 28). The same findLiveBashTarget runs for the agy hooks;
// the judgement itself is covered by tests/guardrails-live-powershell.test.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const indexModule = await import(pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "index.ts")).href);

function git(dir, ...args) {
	return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
}

/** A temp main worktree standing in for the live xiegent checkout, and a folder outside it. */
function liveRepo(t) {
	const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "guardrails-f16-")));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const live = path.join(base, "xiegent");
	const out = path.join(base, "elsewhere");
	fs.mkdirSync(live);
	fs.mkdirSync(out);
	fs.writeFileSync(path.join(live, "package.json"), JSON.stringify({ name: "xiegent", version: "0.0.0" }));
	fs.writeFileSync(path.join(live, "README.md"), "live\n");
	git(live, "init", "-b", "main", "-q");
	git(live, "add", "-A");
	git(live, "commit", "-qm", "initial");
	return { live, out, SL: live.replace(/\\/g, "/"), BS: live.replace(/\//g, "\\") };
}

function harness(liveRoot) {
	const handlers = {};
	const commands = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: (name, spec) => {
			commands[name] = spec;
		},
	};
	indexModule.guardrailsExtension({ liveRoot })(pi);
	const call = (toolName, input, cwd) => handlers.tool_call[0]({ toolName, input, toolCallId: "c1" }, { cwd });
	return {
		bash: (command, cwd) => call("bash", { command }, cwd),
		bgRun: (command, cwd) => call("bg_run", { label: "t", command, cwd }, cwd),
		command: async (name, args, cwd) => commands[name].handler(args, { cwd, ui: { notify: () => {} } }),
	};
}

const LIVE_REASON = /Blocked a change to the live xiegent checkout/;

const blockedForms = (fx) => [
	`Remove-Item ${fx.SL}/README.md`,
	`Set-Content -Path ${fx.SL}/README.md -Value x`,
	`Set-Location ${fx.BS}; Remove-Item README.md`,
	`pwsh -c "Remove-Item ${fx.BS}\\README.md"`,
	`git -C ${fx.SL} checkout -- README.md`,
	`cd ${fx.SL} && git reset --hard`,
	`git --work-tree=${fx.SL} checkout -- README.md`,
	// Round 2: program-name case, git subcommands outside the builtins, a bash assignment or export in front of git or pwsh.
	`Git -C ${fx.SL} reset --hard`,
	`git -C ${fx.SL} stage README.md`,
	`FOO=1 pwsh -c "Remove-Item ${fx.SL}/README.md"`,
	`export GIT_DIR=${fx.SL}/.git; git reset --hard`,
	`Remove-Item ('${fx.SL}/README.md')`,
	`echo 'Remove-Item ${fx.SL}/README.md' | pwsh`,
	`Set-Item Env:/GIT_DIR ${fx.SL}/.git; git commit --allow-empty -m x`,
	`"pwsh" -c "Remove-Item ${fx.SL}/README.md"`,
];

test("F16 pi: bash and bg_run PowerShell writes and git work-tree writes into the live checkout are blocked", (t) => {
	const fx = liveRepo(t);
	const h = harness(fx.live);
	for (const command of blockedForms(fx)) {
		for (const [name, run] of [["bash", h.bash], ["bg_run", h.bgRun]]) {
			const res = run(command, fx.out);
			assert.equal(res?.block, true, `${name} must block: ${command}`);
			assert.match(String(res.reason), LIVE_REASON, `${name}: ${command}`);
		}
	}
});

test("F16 pi: reads, fetch, pull --ff-only and worktree add outside the live checkout are allowed", (t) => {
	const fx = liveRepo(t);
	const h = harness(fx.live);
	for (const command of [
		`git -C ${fx.SL} pull --ff-only`,
		`git -C ${fx.SL} fetch`,
		`git -C ${fx.SL} status`,
		`git -C ${fx.SL} log --oneline -5`,
		`git -C ${fx.SL} worktree add ../wt -b feat`,
		`Get-Content ${fx.SL}/README.md`,
		`cat ${fx.SL}/README.md`,
		`git -C ${fx.out} reset --hard`,
		`git -C ${fx.SL} worktree list --porcelain`,
		// Round 2: wildcard clean-ups in any project are no `.git` write.
		`rm -rf dist/*`,
		`rm build/*`,
		`mv dist/* old/`,
		`Remove-Item dist/* -Recurse`,
	]) {
		assert.equal(h.bash(command, fx.out), undefined, `must be allowed: ${command}`);
	}
});

test("F16 pi: /allow-live-edit on lets the blocked forms through, off blocks them again", async (t) => {
	const fx = liveRepo(t);
	const h = harness(fx.live);
	await h.command("allow-live-edit", "on", fx.out);
	for (const command of blockedForms(fx)) assert.equal(h.bash(command, fx.out), undefined, `allowed after on: ${command}`);
	await h.command("allow-live-edit", "off", fx.out);
	for (const command of blockedForms(fx)) assert.equal(h.bash(command, fx.out)?.block, true, `blocked after off: ${command}`);
});
