// xiegent-agy issue #177 (the pair of inhyoe/xiegent-agy#229) through pi's real entry point: the guardrails factory's tool_call
// handler for bash and bg_run, with the live root injected (the `liveRoot` option), as tests/guardrails-live-powershell-entry.test.mjs does.
// The live folder's name as a plain word (a repository slug in `gh --repo`, a sed program's text, a loop that compares a path, a stdin pwsh
// script that only mentions the name) is not a write to it, and a real write into the live checkout is refused, for bash and for bg_run.
// agy's hook-process test (tests/agy-live-guard-name-words-hooks.test.mjs) also drives the Claude PowerShell tool and agy's run_command;
// pi has neither entry, so the PowerShell-spelled lines of that test go through bash and bg_run here, where the same findLiveBashTarget runs.
// The judgement itself is in tests/guardrails-live-name-words.test.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const indexModule = await import(pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "index.ts")).href);

const LIVE_REASON = /Blocked a change to the live xiegent checkout/;
const NAME = "xiegent-pi";

function git(cwd, ...args) {
	const res = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
	assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
}

/** A temp root that holds the live checkout `<root>/xiegent-pi` (a main worktree), a linked worktree `<root>/orca/workspaces/xiegent-pi/fix-1`, and a sibling `<root>/xiegent-pi-old`. */
function liveRepo(t) {
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "xg-pi-177-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const live = path.join(root, NAME);
	const wt = path.join(root, "orca", "workspaces", NAME, "fix-1");
	const sib = path.join(root, `${NAME}-old`);
	const scratch = path.join(root, "scratch");
	for (const d of [live, sib, scratch]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(live, "package.json"), JSON.stringify({ name: NAME, version: "0.0.1" }));
	fs.writeFileSync(path.join(live, "README.md"), "live\n");
	git(live, "init", "-b", "main", "-q");
	git(live, "add", ".");
	git(live, "commit", "-qm", "init");
	fs.mkdirSync(path.dirname(wt), { recursive: true });
	git(live, "worktree", "add", "-q", "-b", "fix-1", wt);
	const slash = (p) => p.replace(/\\/g, "/");
	return { root, live, wt, scratch, SL: slash(live), WT: slash(wt), SCR: slash(scratch) };
}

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

const entries = (h) => [
	["bash", h.bash],
	["bg_run", h.bgRun],
];

function expectAllowed(h, commands, cwd) {
	for (const command of commands) {
		for (const [name, run] of entries(h)) assert.equal(run(command, cwd), undefined, `${name} must allow (cwd ${cwd}): ${JSON.stringify(command)}`);
	}
}

function expectBlocked(h, commands, cwd) {
	for (const command of commands) {
		for (const [name, run] of entries(h)) {
			const res = run(command, cwd);
			assert.equal(res?.block, true, `${name} must block (cwd ${cwd}): ${JSON.stringify(command)}`);
			assert.match(String(res.reason), LIVE_REASON, `${name}: ${command}`);
		}
	}
}

/** The refused shapes of the issue, run from a worktree whose path holds the live folder's name. */
function nameWordShapes(fx) {
	return [
		`cat > "$TEMP/pr.md" <<'EOF'\nFixes #200\n\nThe ${NAME} installer adds the rules.\nEOF\ngh pr create --repo inhyoe/${NAME} --base main --head inhyoe/fix-1 --title "fix" --body-file "$TEMP/pr.md"`,
		`gh issue view 177 --repo inhyoe/${NAME} --comments > "$TEMP/issue.txt"`,
		`curl -sL https://github.com/inhyoe/${NAME}/archive/main.zip -o "$TEMP/main.zip"`,
		`S=${fx.SCR} && sed 's#orca/workspaces/${NAME}/fix-1/core/a.ts#other/extensions/a.ts#' $S/a.mjs > $S/b.mjs`,
		`sed -i 's#see ${NAME}/README#see README#' docs/a.md`,
		`OUT=${fx.SCR}/locks.txt; git worktree list --porcelain | awk '/^worktree /{print substr($0,10)}' | while read -r wt; do [ "$wt" = "${fx.SL}" ] && continue; git -C "$wt" worktree lock --reason sweep "$wt" 2>/dev/null; echo "locked $wt" >> "$OUT"; done`,
		`echo 'gh pr list --repo owner/${NAME}' | pwsh`,
		`echo 'git commit -m "docs: update ${NAME} readme"' | pwsh`,
		`echo 'Write-Host "${NAME} build ok"' | pwsh`,
		`echo 'Invoke-WebRequest https://github.com/owner/${NAME}' | pwsh`,
		`'gh pr list --repo owner/${NAME}' | pwsh`,
		// The PowerShell spelling of a command run through the shell tool: a target the reader cannot name, and the slug in the same line.
		`$f = Join-Path $tmp pr.md; Set-Content $f 'Fixes #1'; gh pr create --repo inhyoe/${NAME} --body-file $f`,
	];
}

test("#177 through pi's entry point: bash and bg_run allow the repository name as a word, from the worktree and from elsewhere", (t) => {
	const fx = liveRepo(t);
	const h = harness(fx.live);
	expectAllowed(h, nameWordShapes(fx), fx.wt);
	expectAllowed(h, nameWordShapes(fx), fx.scratch);
	// From the live folder's parent a slug, a URL and a longer path still do not name it.
	expectAllowed(h, [`echo 'gh pr list --repo owner/${NAME}' | pwsh`, `echo 'Invoke-WebRequest https://github.com/owner/${NAME}' | pwsh`, `echo 'Write-Host my-${NAME}-notes' | pwsh`], fx.root);
	assert.equal(fs.readFileSync(path.join(fx.live, "README.md"), "utf8"), "live\n", "the guard only judges; the file is untouched");
});

test("#177 through pi's entry point: a real write into the live checkout is refused, also next to an allowed name word", (t) => {
	const fx = liveRepo(t);
	const h = harness(fx.live);
	const writes = [
		`echo x > ${fx.SL}/a.txt`,
		`echo x >> "${fx.SL}/a.txt"`,
		`echo x | tee ${fx.SL}/a.txt`,
		`cp notes.txt "${fx.SL}/"`,
		`rm -f ${fx.SL}/README.md`,
		`git -C ${fx.SL} reset --hard`,
		`cd ${fx.SL} && echo x >> README.md`,
		`cd "${fx.SL}" && git commit -am x`,
		`gh pr create --repo inhyoe/${NAME} --body-file "$TEMP/pr.md"; git -C ${fx.SL} reset --hard`,
		`gh pr create --repo inhyoe/${NAME} --body-file "$TEMP/pr.md"; echo x > ${fx.SL}/a.txt`,
		`sed -i 's#inhyoe/${NAME}#owner/repo#' ${fx.SL}/README.md`,
		`[ -d ${fx.SL} ] && echo x > ${fx.SL}/a.txt`,
		`[ -f notes.txt > ${fx.SL}/x.txt ]; echo y >> "$OUT"`,
		`LIVE=${fx.SL}; [ -d "$LIVE" ] && echo x > "$LIVE/a.txt"`,
		`echo 'gh pr list --repo owner/${NAME}; Remove-Item ${fx.SL}/README.md' | pwsh`,
		`echo 'Remove-Item ${fx.SL}/README.md' | pwsh`,
		// A script that moves its folder, climbs with .., or puts a variable in front of the name is still read by the name.
		`echo 'Set-Location ${path.dirname(fx.SL)}; Remove-Item ${NAME}/README.md' | pwsh`,
		`echo 'Remove-Item ../${NAME}/README.md' | pwsh`,
		`echo 'Remove-Item $p/${NAME}/README.md' | pwsh`,
		// The PowerShell spelling.
		`Remove-Item ${fx.SL}/README.md`,
		`'gh pr list --repo owner/${NAME}' | pwsh; Set-Content ${fx.SL}/a.txt x`,
		// A lone [ is no bash test: what follows a ; | or & up to a later ] is kept.
		`Write-Host [ start; gci ${fx.SL} | % Delete; Write-Host end ]`,
	];
	expectBlocked(h, writes, fx.wt);
	// A relative write run in the live checkout itself.
	expectBlocked(h, [`echo x > a.txt`, `rm README.md`, `sed -i 's/a/b/' README.md`, `git checkout -- .`], fx.live);
	// From the live folder's parent, a word that starts with the name is the live folder; the same word from the worktree is a folder below it.
	expectBlocked(h, [`echo 'Remove-Item ${NAME}/README.md' | pwsh`, `echo 'Remove-Item ${NAME} -Recurse' | pwsh`, `Set-Content (Join-Path ${NAME} a.txt) x`], fx.root);
	expectAllowed(h, [`echo 'Remove-Item ${NAME}/README.md' | pwsh`, `Set-Content (Join-Path ${NAME} a.txt) x`], fx.wt);
	assert.equal(fs.readFileSync(path.join(fx.live, "README.md"), "utf8"), "live\n", "the guard only judges; the file is untouched");
});

test("#177 review through pi's entry point: a path Join-Path or Path.Combine builds into the live checkout is refused, the sibling's is allowed", (t) => {
	const fx = liveRepo(t);
	const h = harness(fx.live);
	// The real layout: the home folder holds the live checkout (`~/xiegent-pi`), so `${env:USERPROFILE}` is its parent.
	const E = "${env:USERPROFILE}";
	const X = "${env:XG_B}";
	const shapes = (name) => [
		`echo 'Set-Content (Join-Path ${E} "${name}/x.txt") y' | pwsh`,
		`echo 'Set-Content ([IO.Path]::Combine($b, "q", "${name}", "x.txt")) y' | pwsh`,
		`echo 'Set-Content (Join-Path -ChildPath "${name}/x.txt" -Path $env:USERPROFILE) y' | pwsh`,
		`Set-Content (Join-Path ${E} '${name}/x.txt') y`,
		`Set-Content (Join-Path ${X} 'q' '${name}' 'x.txt') y`,
	];
	withHome(fx.root, () => {
		expectBlocked(h, shapes(NAME), fx.wt);
		expectAllowed(h, [...shapes(`${NAME}-old`), `echo 'Join-Path $env:USERPROFILE "orca/workspaces/${NAME}/wt"' | pwsh`], fx.wt);
	});
});
