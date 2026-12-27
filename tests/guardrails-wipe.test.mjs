// No task removes the home folder, the disk or a system folder. Where the live checkout is not below the home folder, `rm -rf ~` passed every
// guard. The commands are only judged here, through the real tool_call handler; none is run.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findWipeTarget } from "../extensions/xiegent-guard/guardrails/gate.ts";
import { guardrailsExtension } from "../extensions/xiegent-guard/guardrails/index.ts";

const POSIX = process.platform !== "win32";
const HOME = os.homedir().replace(/\\/g, "/");

function harness(t) {
	// Not a git repository: no live checkout to protect, as with an installed package.
	const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wipe-")));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const handlers = [];
	guardrailsExtension({ liveRoot: base, child: false })({ on: (name, fn) => name === "tool_call" && handlers.push(fn), registerCommand() {}, sendMessage() {} });
	return (command, toolName = "bash", cwd = base) => handlers.map((fn) => fn({ type: "tool_call", toolName, toolCallId: "1", input: { command, label: "t" } }, { cwd })).find((r) => r?.block);
}

test("removing or moving the home folder is refused, in bash and bg_run", (t) => {
	const call = harness(t);
	for (const command of ["rm -rf ~", "rm -rf ~/", "rm -rf $HOME", 'rm -rf "$HOME"', "rm -rf ~/*", 'rm -rf "$HOME"/*', "cd ~ && rm -rf .", "cd ~ && rm -rf *", "cd ~/x/.. && rm -rf ./", `rm -rf "${HOME}"`, `rm -rf "${path.posix.dirname(HOME)}"`, "mv ~ /tmp/old", "find ~ -delete", "find ~ -type f -delete", "bash -c 'rm -rf ~'", "true; sudo rm -fr -- ~"]) {
		for (const tool of ["bash", "bg_run"]) assert.match(String(call(command, tool)?.reason), /was not run: it removes or moves/, `${tool}: ${command}`);
	}
	assert.match(String(call("rm -rf *", "bash", os.homedir())?.reason), /was not run/, "a session that runs in the home folder");
});

test("the GNU names of the removing commands count as the plain ones", (t) => {
	const call = harness(t);
	for (const command of ["grm -rf ~", "gmv ~ /tmp/old", "grmdir ~", "gunlink ~", "gshred ~", "/opt/homebrew/bin/grm -rf ~", "find /tmp -name x -exec grm -rf ~ {} +"]) {
		assert.match(String(call(command)?.reason), /was not run: it removes or moves/, command);
	}
	for (const command of ["grm -rf ./build", "gmv ~/a ~/b", "gfind ~ -name .DS_Store -delete"]) assert.equal(call(command), undefined, command);
});

test("a find test that may take the start folder or everything in it does not excuse the removal", (t) => {
	const call = harness(t);
	for (const command of [
		"find ~ -name '*' -delete",
		"find ~ -name \\* -delete",
		"find ~ -iname '?*' -delete",
		"find ~ -name '*.*' -type f -delete",
		"find ~ -path '*' -delete",
		'find ~ -path "$HOME/*" -delete',
		"cd ~ && find . -path './*' -delete",
		"find ~ -regex '.*' -delete",
		"find ~ -size +0 -delete",
		"find ~ -size +0 -print0 | xargs -0 rm -f",
		"find ~ -type d -mtime +0 -exec rm -rf {} +",
		"find ~ -mtime +0 -delete",
		"find ~ -user me -delete",
		// Tests that pick something, but not what is removed.
		"find ~ -not -name keep -delete",
		"find ~ '!' -name keep -delete",
		"find ~ -not \\( -name a -o -name b \\) -delete",
		"find ~ ! \\( -type d -name x \\) -delete",
		"find ~ -not \\( \\( -name a \\) \\) -delete",
		"find ~ '!' '(' -type d -name x ')' -delete",
		"find ~ -path '~/*' -delete",
		"find ~ -path ~ -delete",
		"find ~ -path ~ -exec rm -rf {} +",
		'find ~ -wholename "$HOME" -exec rm -rf {} +',
		`find ~ -path "${HOME}" -delete`,
		"find ~ -not \\( -path ~/Library -prune \\) -delete",
		"find ~ -name keep -o -not \\( -name a \\) -delete",
		"find ~ -not \\( -name a -delete \\) -name b",
		"find ~ -not \\( -type f '-delete' \\) -name b",
		"find ~ -not \\( -type f -print0 \\) -name b | xargs -0 rm",
		"find ~ -delete -name x",
		"find ~ -name keep -prune -o -delete",
		"find ~ \\( -name x -o -type f \\) -delete",
		"find ~ -name '*.log' -print -o -exec rm {} +",
		"bash -c 'find ~ -name \"*\" -delete'",
		"bash -c 'find ~ -name '\\''*'\\'' -delete' && echo 'x'",
		// A command find runs is judged by its own words.
		"find /tmp -name x -exec rm -rf ~ {} +",
		"find /tmp -name '*.log' -exec rm {} \\; -exec rm -rf ~ \\;",
		"find /tmp -name x -exec /bin/echo {} + -exec rm -rf ~ {} +",
		"find /tmp -name x -exec /bin/echo '{}'  + -exec rm -rf ~ {} +",
		"find /tmp -name x -exec rm -rf ~ +",
		// Every spelling of `{} +` ends the command.
		"find ~ -name x -exec echo \\{\\} + -o -delete",
		"find /tmp -name x -exec /bin/echo \\{\\} + -exec rm -rf ~ \\{\\} +",
		"find /tmp -name x -exec /bin/echo {} \\\n  + -exec rm -rf ~ {} +",
		"find ~ -name x -exec echo {}        + -o -delete",
		"find ~ -name x -exec echo {} +\\\n -o -delete",
		"find ~ -name x -exec echo {} +>/dev/null -o -delete",
		'bash -c "find ~ -name x -exec echo \\"{}\\" + -o -delete"',
		"find ~ -name .DS_Store -exec sh -c 'rm -rf ~' \\;",
		"find /tmp -name x -exec find ~ -name '*' -delete \\;",
	]) {
		assert.match(String(call(command)?.reason), /was not run: it removes or moves/, command);
	}
});

test("removing the disk or a system folder is refused", { skip: POSIX ? false : "POSIX paths" }, (t) => {
	const call = harness(t);
	for (const command of ["rm -rf /", "rm -rf /*", "rm -rf --no-preserve-root /", "cd / && rm -rf *", "sudo rm -rf /usr", "rm -rf /etc/", "rm -rf /usr/*", "rm -rf /var /tmp/x", "find / -delete"]) {
		assert.match(String(call(command)?.reason), /was not run: it removes or moves/, command);
	}
});

test("a brace list that names the home folder or a system folder is refused", (t) => {
	const call = harness(t);
	const lists = ["~/{,b}", '"$HOME"/{.,b}', "~/{b,..}", "{~,b}", "{/tmp/x,$HOME}", "~{,/b}", "{a,{b,~}}", `~/${"{a,}".repeat(9)}`, "~/{,$(echo b)}"];
	for (const list of lists) for (const command of [`rm -rf ${list}`, `sudo rm -rf ${list}`, `if true; then rm -rf ${list}; fi`]) assert.match(String(call(command)?.reason), /was not run: it removes or moves/, command);
	for (const command of ["bash -c 'rm -rf ~/{,b}'", 'bash -lc "rm -rf ~/{,b}"', "eval 'rm -rf ~/{,b}'", "bash <<'E'\nrm -rf ~/{,b}\nE"]) assert.match(String(call(command)?.reason), /was not run: it removes or moves/, command);
	if (POSIX) assert.match(String(call("rm -rf /{usr,etc}")?.reason), /was not run: it removes or moves/);
	for (const command of ["rm -rf ~/{a,b}", "rm -rf ~/x{,.bak}", "rm -rf '{~,b}'", 'rm -rf "{~,b}"', "ls ~/{,b}", "mkdir -p ~/{,b}"]) assert.equal(call(command), undefined, command);
	const started = performance.now();
	for (const list of [`/tmp/${"{a,b}".repeat(500)}`, `${"{a,".repeat(1000)}b${"}".repeat(1000)}`, "{a,".repeat(1000)]) call(`rm -rf ${list}`);
	// What is spelled out has a bound, and behind it the folder in front of a list still counts.
	assert.equal(findWipeTarget(`rm -rf ${"{a,b}".repeat(20_000)}`, "/work"), undefined);
	assert.ok(findWipeTarget(`rm -rf ${"{a,b}".repeat(20_000)} ~/{,b}`, "/work"));
	assert.ok(performance.now() - started < 10_000);
});

test("ordinary removals pass", (t) => {
	const call = harness(t);
	for (const command of [
		"rm -rf ./dist node_modules",
		"rm -rf /tmp/x /tmp/y/*",
		"rm -rf /private/tmp/x",
		"rm -rf ~/x/build",
		"rm -rf ~/Library/Developer/Xcode/DerivedData/*",
		"rm -f ~/Down*.tmp",
		"rm -f /usr/local/bin/tool",
		// One word for bash, two for the PowerShell reading.
		'rm -rf "$HOME"/.cache/foo',
		'sudo rm -rf "$OUT"/lib',
		'if [ -d "$OUT" ]; then rm -rf "$OUT"/*; fi',
		'if true; then rm -rf "$HOME"/{.cache,.npm}/foo; fi',
		'rm -f "$HOME"/x.log',
		'mv a.txt "$HOME"/b.txt',
		'OUT=$(mktemp -d); npm test; rm -rf "$OUT"/*',
		'rm -rf "$PREFIX"/lib "$PREFIX"/bin',
		'rm -rf "$OUT"/',
		'mv "$TMP"/* out/',
		"rm -rf ~/{.cache,.npm}/foo",
		'cd "$HOME"/proj && rm -rf *',
		"find ~ -name .DS_Store -delete",
		"find ~/x -type d -empty -delete",
		"find / -name core -mtime +3 -delete 2>/dev/null",
		"find ~ -maxdepth 2 -name '*.log' -print0 | xargs -0 rm -f",
		"find ~ \\( -name '*.log' -o -name '*.tmp' \\) -delete",
		"find ~ \\\n  -name '*.log' \\\n  -delete",
		"find ~ -name '* copy*' -delete",
		"find ~ -name '*~' -delete",
		"find ~ -not \\( -path ~/Library -prune \\) -name .DS_Store -exec rm {} +",
		"find ~ ! \\( -path '*/keep/*' -o -path '*/old/*' \\) -name '*.log' -delete",
		"find ~ -path ~/Library/Caches/'*' -name '*.tmp' -delete",
		"find /tmp -name x -exec /bin/echo + -exec rm -rf ~ {} +",
		"find ~ -name '._*' -delete",
		"find ~ -name '*.log' ! \\( -path '*/keep/*' -o -path '*/old/*' \\) -delete",
		"find ~ -name node_modules -prune -exec rm -rf {} +",
		"find ~ -path '*/.git' -prune -o -name '*.pyc' -print | xargs rm",
		"cd ~ && find . -name lib -exec rm -rf {} +",
		"find ~ -type d -empty -delete",
		"find ~/x -name '*' -delete",
		"find /tmp -name '*.pdf' -exec mv {} ~ \\;",
		'find "/private/tmp/$n" -type l -delete 2>/dev/null',
		'find "$D"/ -name bin -exec rm -rf {} +',
		"bash -c \"find ~ -name '*.log' -delete\" && echo \"x\"",
		"mv ~/a ~/b",
		"mv a.txt ~",
		"cp -r . ~",
		"ls ~ && rm x",
		"cat <<'E' > notes.md\nnever run rm -rf ~\nE",
		"git commit -m 'refuse rm -rf ~'",
		"echo 'rm -rf /'",
		'T=$(mktemp -d); rm -rf "$T"',
	]) {
		assert.equal(call(command), undefined, command);
	}
});

test("a long find is read in time that grows with its length", () => {
	const n = 40_000;
	const texts = ["find ~ " + "-name '*a*b' ".repeat(n / 10), "find ~ -name '" + "*a".repeat(n) + "b'", "find ~ " + "\\( ".repeat(n), "find ~ " + "! ".repeat(n), "find " + '\\"'.repeat(n), "find " + "$(".repeat(n), "find " + "/".repeat(n) + "x -name x", "find ~ -regex " + "[^/".repeat(n / 2), "find ~ -name x; ".repeat(n / 10)];
	for (const text of texts) {
		const t0 = performance.now();
		findWipeTarget(`${text} -delete`, "/w");
		assert.ok(performance.now() - t0 < 5000, text.slice(0, 40));
	}
});

test("only commands with a removing word are read", () => {
	const long = `echo ${"x ".repeat(100_000)}`;
	const t0 = performance.now();
	for (let i = 0; i < 20; i++) assert.equal(findWipeTarget(long, "/w"), undefined);
	assert.ok(performance.now() - t0 < 1000);
});
