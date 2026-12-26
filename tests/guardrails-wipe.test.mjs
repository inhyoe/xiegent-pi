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
	for (const command of ["rm -rf ~", "rm -rf ~/", "rm -rf $HOME", 'rm -rf "$HOME"', "rm -rf ~/*", 'rm -rf "$HOME"/*', "cd ~ && rm -rf .", "cd ~ && rm -rf *", "cd ~/x/.. && rm -rf ./", `rm -rf ${HOME}`, `rm -rf ${path.posix.dirname(HOME)}`, "mv ~ /tmp/old", "find ~ -delete", "find ~ -type f -delete", "bash -c 'rm -rf ~'", "true; sudo rm -fr -- ~"]) {
		for (const tool of ["bash", "bg_run"]) assert.match(String(call(command, tool)?.reason), /was not run: it removes or moves/, `${tool}: ${command}`);
	}
	assert.match(String(call("rm -rf *", "bash", os.homedir())?.reason), /was not run/, "a session that runs in the home folder");
});

test("removing the disk or a system folder is refused", { skip: POSIX ? false : "POSIX paths" }, (t) => {
	const call = harness(t);
	for (const command of ["rm -rf /", "rm -rf /*", "rm -rf --no-preserve-root /", "cd / && rm -rf *", "sudo rm -rf /usr", "rm -rf /etc/", "rm -rf /usr/*", "rm -rf /var /tmp/x", "find / -delete"]) {
		assert.match(String(call(command)?.reason), /was not run: it removes or moves/, command);
	}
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
		"find ~ -name .DS_Store -delete",
		"find ~/x -type d -empty -delete",
		"find / -name core -mtime +3 -delete 2>/dev/null",
		"find ~ -maxdepth 2 -name '*.log' -print0 | xargs -0 rm -f",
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

test("only commands with a removing word are read", () => {
	const long = `echo ${"x ".repeat(100_000)}`;
	const t0 = performance.now();
	for (let i = 0; i < 20; i++) assert.equal(findWipeTarget(long, "/w"), undefined);
	assert.ok(performance.now() - t0 < 1000);
});
