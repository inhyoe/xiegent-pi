// Runs the guard judgment corpus (guard-corpus/cases.jsonl): commands from issues and reviews with the verdict the live-checkout guard owes them.
// Each one goes through the real tool_call handler against a temp checkout, home folder and linked worktree. None is run.
// A case with `known` is an accepted gap: it may differ from `expect`, and the test says so when it no longer does.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { guardrailsExtension } from "../extensions/xiegent-guard/guardrails/index.ts";

const NAME = "xiegent-pi";
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "guard-corpus-")));
const home = path.join(root, "home");
const live = path.join(home, NAME);
const worktree = path.join(home, "orca", "workspaces", NAME, "wt");
const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
after(() => {
	for (const [key, value] of Object.entries(savedHome)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	fs.rmSync(root, { recursive: true, force: true });
});

const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: live, windowsHide: true });
fs.mkdirSync(path.join(live, "extensions"), { recursive: true });
fs.writeFileSync(path.join(live, "package.json"), JSON.stringify({ name: "xiegent" }));
fs.writeFileSync(path.join(live, "README.md"), "live\n");
git("init", "-q", "-b", "main");
git("add", "-A");
git("commit", "-qm", "first");
fs.mkdirSync(path.dirname(worktree), { recursive: true });
git("worktree", "add", "-q", worktree, "-b", "wt");

/** What the guard does with a bash command: "block", "allow", or "protected" when it runs write-protected (live-shield.ts). */
function guard(shield) {
	const handlers = [];
	guardrailsExtension({ liveRoot: live, child: true, shield })({ on: (name, fn) => name === "tool_call" && handlers.push(fn), registerCommand() {} });
	return (command, cwd) => {
		const event = { type: "tool_call", toolName: "bash", toolCallId: "1", input: { command } };
		if (handlers.some((fn) => fn(event, { cwd })?.block)) return "block";
		return event.input.command === command ? "allow" : "protected";
	};
}

const slash = (p) => p.replace(/\\/g, "/");
const fill = (command) =>
	[["<live>", slash(live)], ["<homebs>", slash(home).replaceAll("/", "\\")], ["<home>", slash(home)], ["<wt>", slash(worktree)], ["<name>", NAME]].reduce((text, [mark, value]) => text.replaceAll(mark, value), command);
const folders = { live, home, worktree };

const cases = fs
	.readFileSync(new URL("./guard-corpus/cases.jsonl", import.meta.url), "utf8")
	.split(/\r?\n/)
	.filter((line) => line !== "" && !line.startsWith("#"))
	.map((line) => JSON.parse(line))
	// The other entries belong to xiegent-agy, whose own folders they guard.
	.filter((c) => c.shell === "bash" && c.entry.includes("hooks"));

test(`the live guard answers ${cases.length} recorded commands as expected`, () => {
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	const wrong = [];
	const solved = [];
	const judge = guard(false);
	const shielding = guard(true);
	for (const c of cases) {
		const command = fill(c.command);
		const verdict = judge(command, folders[c.cwd]);
		// With the protection a refused command is still refused or runs protected, and an allowed one runs as typed.
		const shielded = shielding(command, folders[c.cwd]);
		if (verdict === "allow" ? shielded !== "allow" : shielded === "allow") wrong.push(`${c.id}: ${verdict}, with the protection ${shielded}: ${c.command.slice(0, 160)}`);
		if (c.known !== undefined && verdict === c.expect) solved.push(c.id);
		if (c.known === undefined && verdict !== c.expect) wrong.push(`${c.id}: ${verdict}, expected ${c.expect}: ${c.command.slice(0, 160)}`);
	}
	assert.ok(cases.length >= 180, `${cases.length} cases read`);
	assert.deepEqual(wrong, []);
	assert.deepEqual(solved, [], "these answer as expected now: remove their `known` mark");
});
