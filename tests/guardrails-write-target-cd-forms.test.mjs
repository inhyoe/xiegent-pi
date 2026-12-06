// The write-target parser (core findLiveBashTarget) and the directory changes of cmd.exe and PowerShell
// (xiegent-agy issue #53: `cd /d alias`, `cd -LiteralPath:alias`, `Set-Location -Path:alias`, a write through
// another name of a protected file). The body below the import block is the same in xiegent-agy
// tests/agy-write-target-cd-forms.test.mjs; only the two import paths differ.
import { findLiveBashTarget, walkSegments } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { canonicalPathForCompare } from "../extensions/xiegent-guard/guardrails/repo.ts";
// ---- shared body ----
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

/** A guarded folder `guarded`, a junction `alias` that leads to it (links are followed by `canonicalPathForCompare`), and a folder outside. */
function fixture(t) {
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "xg-cdforms-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const guarded = path.join(root, "guarded");
	const outside = path.join(root, "elsewhere");
	fs.mkdirSync(guarded);
	fs.mkdirSync(outside);
	fs.writeFileSync(path.join(guarded, "hooks.json"), "{}");
	fs.symlinkSync(guarded, path.join(root, "alias"), "junction");
	const hit = (command, extras = {}, cwd = root) => findLiveBashTarget(command, cwd, guarded, undefined, undefined, [guarded], canonicalPathForCompare, extras) !== undefined;
	const expectHit = (commands, extras) => {
		for (const c of commands) assert.ok(hit(c, extras), `must be refused: ${c}`);
	};
	const expectClear = (commands, extras) => {
		for (const c of commands) assert.ok(!hit(c, extras), `must be allowed: ${c}`);
	};
	return { root, guarded, outside, hit, expectHit, expectClear };
}

test("cd /d <dir> (cmd.exe's form) is followed, in bash words, chdir and inside cmd /c", (t) => {
	const { expectHit } = fixture(t);
	expectHit([
		"cd /d alias && echo x > hooks.json",
		"cd /D alias && echo x > hooks.json",
		"cd /d alias; echo x > hooks.json",
		'cd /d "alias" && echo x > hooks.json',
		"cd /d 'alias' && echo x > hooks.json",
		"chdir /d alias && echo x > hooks.json",
		"pushd /d alias && echo x > hooks.json",
		'cmd /c "cd /d alias && echo x > hooks.json"',
		'cmd.exe /d /s /c "cd /d alias && echo x > hooks.json"',
		'CMD /C "cd /d alias & echo x > hooks.json"',
		'cmd /k "cd /d alias & echo x > hooks.json"',
		'cmd /r "chdir /d alias && echo x > hooks.json"',
		'cmd /c "cd alias && echo x > hooks.json"',
	]);
});

test("PowerShell: cd /d <dir>, -Path:, -LiteralPath: and the other spellings of a directory change are followed", (t) => {
	const { expectHit } = fixture(t);
	expectHit([
		"cd /d alias; Set-Content hooks.json x",
		"Set-Location /d alias; sc hooks.json x",
		"cd /d alias && Set-Content hooks.json x",
		"cd -LiteralPath:alias; sc hooks.json x",
		"Set-Location -Path:alias; sc hooks.json x",
		"Set-Location -LiteralPath alias; sc hooks.json x",
		"Set-Location -Path alias; sc hooks.json x",
		"sl -lp:alias; sc hooks.json x",
		"Set-Location -LiteralPath:'alias'; sc hooks.json x",
		'Set-Location -Path:"alias"; sc hooks.json x',
		"Push-Location -LiteralPath:alias; sc hooks.json x",
		"Push-Location -Path:alias; sc hooks.json x",
		"Set-Location -PSPath:alias; sc hooks.json x",
		"cd -Path:alias; sc hooks.json x",
		"pushd alias; sc hooks.json x",
		"cd alias; Set-Content hooks.json x",
	]);
});

test("a directory change that does not reach the guarded folder, and cmd's own cd, stay allowed", (t) => {
	const { expectClear } = fixture(t);
	expectClear([
		"cd /d elsewhere && echo x > a.txt",
		"cd /d elsewhere; Set-Content a.txt x",
		"cd /D elsewhere && echo x > hooks.json",
		// A lone /d is a folder named d in bash; nothing there is guarded.
		"cd /d && echo x > a.txt",
		'cmd /c "echo hi"',
		'cmd /c "cd /d elsewhere && echo x > hooks.json"',
		// The cd runs in the child cmd: the parent shell stays where it was.
		'cmd /c "cd /d alias" ; echo x > hooks.json',
		"cd elsewhere; Set-Content hooks.json x",
		"Set-Location -Path:elsewhere; sc hooks.json x",
		"echo x > elsewhere/hooks.json",
	]);
});

test("walkSegments: cd /d <dir> moves the tracked folder, a lone /d does not", () => {
	const dir = process.platform === "win32" ? "C:/proj" : "/proj";
	const seen = (command) => {
		const rows = [];
		walkSegments(command, dir, (v) => rows.push(`${v.base}:${path.basename(v.cwd)}`));
		return rows.join(" ");
	};
	assert.equal(seen("cd /d sub && echo a"), "cd:proj echo:sub");
	assert.equal(seen("chdir /D sub; echo a"), "chdir:proj echo:sub");
	// A lone /d is a folder, not the switch: the tracked folder is no longer proj (a rooted-without-drive path is unknown on Windows).
	assert.doesNotMatch(seen("cd /d && echo a"), /echo:proj/);
	assert.match(seen('cmd /c "cd /d sub && echo a"'), /cmd:proj cd:proj echo:sub/);
});

test("a write through another name of a protected file (extras.linkedInto) and after an unreadable cd (extras.unknownDirName)", (t) => {
	const { outside, expectHit, expectClear } = fixture(t);
	const linked = { linkedInto: (abs) => path.basename(abs) === "hard.json" };
	expectHit(["Set-Content hard.json x", "echo x > hard.json", "Copy-Item a.json hard.json", "'x' | Out-File hard.json", "echo x >> hard.json"], linked);
	expectClear(["Set-Content other.json x", "echo x > other.json", "Get-Content hard.json", "cat hard.json"], linked);
	// Without the callback the parser judges folders alone, as before.
	expectClear(["Set-Content hard.json x", "echo x > hard.json"]);
	const unknown = { unknownDirName: (raw) => ["hooks.json", "mcp_config.json"].includes(path.basename(raw)) };
	expectHit(["cd $x; Set-Content hooks.json x", "Set-Location $x; sc mcp_config.json x", "cd $x && echo x > hooks.json", "cd /d $x && echo x > hooks.json", "cd (Join-Path . alias); Set-Content hooks.json x"], unknown);
	expectClear(["cd $x; Set-Content a.txt x", "cd /d $x && echo x > a.txt", "echo x > hooks.json"], unknown);
	// The name decides only while the folder is unknown: after a known cd to a folder outside it is allowed again.
	// A relative cd from an unknown folder is still unknown; a rooted one makes the folder known again.
	expectHit(["cd $x; cd elsewhere; Set-Content hooks.json x"], unknown);
	const known = outside.split(path.sep).join("/");
	expectClear([`cd $x; cd ${known}; Set-Content hooks.json x`, `cd $x; cd /d ${known} && echo x > hooks.json`], unknown);
	expectClear(["cd $x; Set-Content hooks.json x"]);
});

test("the extras are only asked for what they are for: a read, and a path that does not exist, are no hit", (t) => {
	const { hit } = fixture(t);
	let asked = 0;
	const linkedInto = () => {
		asked++;
		return false;
	};
	assert.equal(hit("Get-Content hard.json", { linkedInto }), false);
	assert.equal(asked, 0, "a read names no write target");
	assert.equal(hit("Set-Content nothing.json x", { linkedInto }), false);
	assert.ok(asked > 0, "a write target is asked about");
});
