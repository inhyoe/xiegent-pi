// A-task requirements of docs/specs/2026-11-12-team-specialization-design.md:
// A3 (the reviewer bash allowlist reaches security-reviewer and debugger through the task tool),
// A8 (isJevReviewTarget marks reviewer and security-reviewer output).
// A3 drives the real extension factory with temp role definition files and a fake child that logs
// the PI_TASK_BASH_ALLOW it was given, then feeds that value into the real in-child bash guard.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { SLOW } from "./slow.mjs";
import { pathToFileURL } from "node:url";

import { registerChildGuards } from "../extensions/xiegent-task/child-guards.ts";
import { isJevReviewTarget } from "../extensions/xiegent-task/verify.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

process.env.XIEGENT_DIFFICULTY = "off"; // no Jev routing: these tests only read the child environment
tmpHome("xg-team-roles-task-home-"); // the extension's session store resolves ~ through os.homedir()

const tmp = tmpDir("xg-team-roles-task-");
const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

delete process.env.PI_TASK_DEPTH;
delete globalThis[Symbol.for("xiegent.task.handoff")];

const ROLES = ["reviewer", "security-reviewer", "debugger"];

// ---- fake child: records the role (from the system prompt body) and the bash allowlist it got

const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
// The fake child appends one line per spawn while `until` polls this file, so the last line can be half
// written: parse only lines that already end in a newline.
const spawns = () => {
	if (!fs.existsSync(spawnLog)) return [];
	const lines = fs.readFileSync(spawnLog, "utf8").split("\n");
	lines.pop();
	return lines.filter(Boolean).map((l) => JSON.parse(l));
};
const fakeChild = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	fakeChild,
	[
		'import fs from "node:fs";',
		"const argv = process.argv;",
		'const file = argv[argv.indexOf("--append-system-prompt") + 1] ?? "";',
		'let sys = "";',
		"try { sys = fs.readFileSync(file, \"utf8\"); } catch {}",
		'const role = /ROLE=([a-z-]+)/.exec(sys)?.[1] ?? "unknown";',
		'const tools = argv[argv.indexOf("--tools") + 1] ?? "";',
		'const allow = process.env.PI_TASK_BASH_ALLOW ?? "";',
		'fs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ role, tools, allow }) + "\\n");',
		'const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");',
		'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"",
	].join("\n"),
);

/** A role definition whose body marks the role, so the fake child can name it. */
const roleFile = (name) =>
	["---", `name: ${name}`, `description: ${name} agent`, "tools: read, grep, find, ls, bash", "---", "", `ROLE=${name}`].join("\n");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 20000, what = "condition") => {
	for (const end = Date.now() + ms; ; ) {
		if (await cond()) return;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
};

/**
 * Runs one task per given role through the task tool with the given config (by default one that sets no
 * bashAllow), and returns role -> the PI_TASK_BASH_ALLOW its child received.
 */
async function captureAllows({ config = { retries: 0 }, roles = ROLES, extraRoles = [] } = {}) {
	const root = path.join(tmp, "root");
	fs.cpSync(new URL("../extensions/", import.meta.url), path.join(root, "extensions"), { recursive: true });
	fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
	fs.cpSync(path.join(tmp, "node_modules"), path.join(root, "node_modules"), { recursive: true });
	const agentDir = path.join(tmp, "agent");
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify(config));
	for (const role of [...roles, ...extraRoles]) fs.writeFileSync(path.join(agentDir, "agents", `${role}.md`), roleFile(role));

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevArgv1 = process.argv[1];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.argv[1] = fakeChild;
	try {
		const href = pathToFileURL(path.join(root, "extensions", "xiegent-task", "index.ts")).href;
		const { default: factory } = await import(href);
		const handlers = {};
		const tools = {};
		factory({
			on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
			registerTool: (t) => (tools[t.name] = t),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: async () => {},
		});
		const ctx = { hasUI: true, mode: "tui", ui: { notify() {}, setWidget() {} }, cwd: tmp, modelRegistry: undefined };
		await Promise.all((handlers.session_start ?? []).map((h) => h({ reason: "startup" }, ctx)));
		for (const role of roles) {
			const before = spawns().length;
			await tools.task.execute(
				"call",
				{ description: `${role} work`, prompt: "look", subagent_type: role, single_reason: "one prompt check of one task; nothing to split" },
				undefined,
				undefined,
				ctx,
			);
			await until(() => spawns().length > before, 20000, `a spawn of ${role}`);
		}
		await Promise.all((handlers.session_shutdown ?? []).map((h) => h({ reason: "quit" }, ctx)));
		const out = {};
		for (const s of spawns()) out[s.role] = s.allow;
		return out;
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		process.argv[1] = prevArgv1;
		await sleep(300);
	}
}

let allowsPromise;
const allows = () => (allowsPromise ??= captureAllows());

// ---- the real in-child bash guard, driven with the captured allowlist

const work = tmpDir("xg-team-roles-work-");
/** One bash tool call through every tool_call handler of the in-child guards, with `allow` as the allowlist. */
async function bashCheck(allow, command) {
	const handlers = {};
	registerChildGuards({ on: (ev, fn) => ((handlers[ev] ??= []).push(fn)) }, { PI_TASK_BASH_ALLOW: allow });
	let res;
	for (const h of handlers.tool_call ?? []) {
		res = await h({ toolName: "bash", toolCallId: "c1", input: { command } }, { cwd: work });
		if (res?.block) break;
	}
	return res;
}

// ---------------------------------------------------------------- A3-1

test("A3-1: security-reviewer and debugger children may run the read-only review commands", async () => {
	const a = await allows();
	for (const role of ["security-reviewer", "debugger"]) {
		for (const command of ["git diff", "npm test", "node --test tests/x.test.mjs"]) {
			assert.equal(await bashCheck(a[role], command), undefined, `${role} must allow: ${command}`);
		}
	}
});

// ---------------------------------------------------------------- A3-2

test("A3-2: the same children are blocked on writes, operators and option injection, as reviewer is", async () => {
	const a = await allows();
	const blocked = ["git commit -m x", "rm -rf tmp", "npm test && rm x", "npm test; rm x", 'node -e "1"', "git -c core.pager=sh diff"];
	for (const role of ["reviewer", "security-reviewer", "debugger"]) {
		for (const command of blocked) {
			assert.equal((await bashCheck(a[role], command))?.block, true, `${role} must block: ${command}`);
		}
	}
});

// ---------------------------------------------------------------- A3-2b (issue #229, design S7)

test("A3-2b: the review children may read a PR and a failed CI log with gh, and nothing else of gh", async () => {
	const a = await allows();
	for (const role of ["reviewer", "security-reviewer", "debugger"]) {
		for (const command of ["gh pr view 229", "gh run view 45393458945 --log-failed"]) {
			assert.equal(await bashCheck(a[role], command), undefined, `${role} must allow: ${command}`);
		}
		for (const command of ["gh pr merge 229", "gh pr view 229 --web"]) {
			assert.equal((await bashCheck(a[role], command))?.block, true, `${role} must block: ${command}`);
		}
	}
});

// ---------------------------------------------------------------- A3-2c (issue #307, launchers design S5)

test("A3-2c: the review children may run a check through uv, and nothing else through it", async () => {
	const a = await allows();
	for (const role of ["reviewer", "security-reviewer", "debugger"]) {
		assert.equal(await bashCheck(a[role], "uv run pytest -k x"), undefined, `${role} must allow: uv run pytest -k x`);
		assert.equal((await bashCheck(a[role], 'uv run python -c "x"'))?.block, true, `${role} must block: uv run python -c "x"`);
	}
});

// ---------------------------------------------------------------- A3-2d (issue #310, node --test options design S12)

test("A3-2d: the review children run node --test with a preload file from the repository, not with code from the command line", async () => {
	const a = await allows();
	for (const role of ["reviewer", "security-reviewer", "debugger"]) {
		const scoped = "node --test --import ./tests/hermetic-env.mjs tests/x.test.mjs";
		assert.equal(await bashCheck(a[role], scoped), undefined, `${role} must allow: ${scoped}`);
		const blocked = await bashCheck(a[role], 'node --test --import "data:text/javascript,1"');
		assert.equal(blocked?.block, true, `${role} must block a data: preload`);
		assert.ok(blocked.reason.startsWith("node --test is limited for this agent: value for --import. "), blocked.reason.slice(0, 90));
	}
});

// ---------------------------------------------------------------- A3-2e (issue #310, check forms design S13)

test("A3-2e: the review children run npm scripts, pytest and tsc in their fixed forms only", async () => {
	const a = await allows();
	for (const role of ["reviewer", "security-reviewer", "debugger"]) {
		for (const ok of ["npm run typecheck", "npx tsc --noEmit"]) assert.equal(await bashCheck(a[role], ok), undefined, `${role} must allow: ${ok}`);
		const npm = await bashCheck(a[role], "npm test --node-options=--import=data:text/javascript,1");
		assert.equal(npm?.block, true, `${role} must block code handed to node through npm`);
		assert.ok(npm.reason.startsWith("npm test is limited for this agent: option "), npm.reason.slice(0, 90));
		const py = await bashCheck(a[role], "pytest --junitxml=/tmp/j.xml");
		assert.equal(py?.block, true, `${role} must block a report file outside the working directory`);
		assert.ok(py.reason.startsWith("pytest is limited for this agent: option "), py.reason.slice(0, 90));
	}
});

// ---------------------------------------------------------------- A3-2f (issue #310, check forms rest design T7)

test("A3-2f: the review children run mypy, make, go and vitest with no option", async () => {
	const a = await allows();
	for (const role of ["reviewer", "security-reviewer", "debugger"]) {
		for (const ok of ["go test ./...", "npx vitest run"]) assert.equal(await bashCheck(a[role], ok), undefined, `${role} must allow: ${ok}`);
		const mypy = await bashCheck(a[role], "mypy --python-executable /tmp/x a.py");
		assert.equal(mypy?.block, true, `${role} must block a program named to mypy`);
		assert.ok(mypy.reason.startsWith("mypy is limited for this agent: option "), mypy.reason.slice(0, 90));
		const make = await bashCheck(a[role], "make test SHELL=/bin/x");
		assert.equal(make?.block, true, `${role} must block a make variable`);
		assert.ok(make.reason.startsWith("make test is limited for this agent: argument "), make.reason.slice(0, 90));
	}
});

// ---------------------------------------------------------------- A3-2g (issue #321, flutter and dart forms design F9)

test("A3-2g: the review children run flutter and dart checks on paths inside the working directory, with no program or settings file named", async () => {
	const a = await allows();
	const blocked = [
		["flutter test ../x_test.dart", "flutter test is limited for this agent: path "],
		["flutter analyze --dart-sdk=/tmp/sdk", "flutter analyze is limited for this agent: option "],
		["dart test --configuration /tmp/x.yaml", "dart test is limited for this agent: option "],
	];
	for (const role of ["reviewer", "security-reviewer", "debugger"]) {
		for (const ok of ["flutter test test/widget_test.dart --name smoke", "dart format --output=none --set-exit-if-changed ."]) {
			assert.equal(await bashCheck(a[role], ok), undefined, `${role} must allow: ${ok}`);
		}
		for (const [command, start] of blocked) {
			const res = await bashCheck(a[role], command);
			assert.equal(res?.block, true, `${role} must block: ${command}`);
			assert.ok(res.reason.startsWith(start), res.reason.slice(0, 90));
		}
	}
});

// ---------------------------------------------------------------- A3-3

test("A3-3: with no bashAllow in the config, security-reviewer and debugger children get the reviewer list", async () => {
	const a = await allows();
	for (const role of ROLES) assert.ok(a[role]?.length, `${role} must receive a non-empty allowlist, got ${JSON.stringify(a[role])}`);
	assert.equal(a["security-reviewer"], a.reviewer, "security-reviewer gets the reviewer list");
	assert.equal(a.debugger, a.reviewer, "debugger gets the reviewer list");
});

// ---------------------------------------------------------------- A3-4

/** The default allowlist string the review roles get (A3-3 runs first and fills the cache). */
async function reviewerDefault() {
	const a = await allows();
	assert.ok(a.reviewer?.length, `the reviewer default list must be non-empty, got ${JSON.stringify(a.reviewer)}`);
	return a.reviewer;
}

/** Runs one role with one config and returns the PI_TASK_BASH_ALLOW its child received. */
async function allowWith(role, bashAllow) {
	const out = await captureAllows({ config: { retries: 0, agents: { [role]: { bashAllow } } }, roles: [role] });
	return out[role];
}

test("A3-4: an emptied or unusable configured bashAllow falls back to the role default; a real one overrides", SLOW, async () => {
	const reviewer = await reviewerDefault();
	assert.equal(await allowWith("debugger", []), reviewer, "debugger with bashAllow [] gets the reviewer default list");
	assert.equal(await allowWith("security-reviewer", ["  ", ""]), reviewer, "blank entries leave security-reviewer on the reviewer default list");
	assert.equal(await allowWith("reviewer", []), reviewer, "reviewer with bashAllow [] gets the reviewer default list");
	assert.equal(await allowWith("debugger", [" git diff "]), "git diff", "a non-empty configured entry overrides the default, trimmed");
	assert.equal(await allowWith("debugger", ["git diff,rm"]), reviewer, "a comma entry is dropped; nothing is left, so the default applies");
	assert.equal(await allowWith("debugger", ["git log", "git diff,rm"]), "git log", "a comma entry is dropped and the other entry survives");
});

test("A3-4: a role with no default allowlist and bashAllow [] still gets no restriction", async () => {
	assert.equal(
		(await captureAllows({ config: { retries: 0, agents: { tmpworker: { bashAllow: [] } } }, roles: ["tmpworker"], extraRoles: ["tmpworker"] })).tmpworker,
		"",
		"a role without a default list is unchanged: no PI_TASK_BASH_ALLOW restriction",
	);
});

// ---------------------------------------------------------------- A8-1

test("A8-1: isJevReviewTarget marks exactly the two review targets", () => {
	assert.equal(isJevReviewTarget("agent:reviewer"), true);
	assert.equal(isJevReviewTarget("agent:security-reviewer"), true);
	for (const target of ["agent:debugger", "agent:planner", "agent:backend", "category:reviewer", undefined]) {
		assert.equal(isJevReviewTarget(target), false, `not a review target: ${String(target)}`);
	}
});
