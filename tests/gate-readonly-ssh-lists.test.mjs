// Gate read-only widening (docs/specs/2026-11-19-gate-readonly-ssh-lists-design.md):
// R1 ssh one fixed form, R2 git ls-remote / gh auth status / gh label list /
// tasklist, R3 .com folding via the real factory force-push block.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CWD = path.resolve("/repo");
const REPO = path.resolve(HERE, "..");

delete process.env.PI_TASK_DEPTH;
delete process.env.XIEGENT_PARALLEL_GATE;
const { default: xiegentGate } = await import(
	pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "index.ts")).href
);
const { readOnlyVerdict } = await import(
	pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "gate.ts")).href
);

const GATE_ALTERNATIVE =
	"Read-only analysis needs no plan: use read/grep/find, or ctx_execute (language javascript) when available; a heredoc piped into node or python, or a redirect into a file, counts as a change.";
const NO_PLAN_REASON =
	"Call parallel_plan first: list the parts of this work, the role and files of each, and which can run at the same time. " + GATE_ALTERNATIVE;
const SSH_SENTENCE =
	" Gate check: ssh outside the read-only form. Instead: use ssh [-o BatchMode=yes] [-o ConnectTimeout=N] [-p PORT] host 'command' with one single-quoted read-only remote command.";

function expectReadOnly(cmd) {
	assert.deepEqual(readOnlyVerdict(cmd), { readOnly: true }, cmd);
}
function expectDenied(cmd, reason) {
	const v = readOnlyVerdict(cmd);
	assert.equal(v.readOnly, false, cmd);
	if (reason !== undefined) assert.equal(v.reason, reason, cmd);
}

// --- factory wire (read-only-analysis-hint.test.mjs shape) ---
function wire() {
	const handlers = {};
	const tools = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerTool: (tool) => {
			tools[tool.name] = tool;
		},
	};
	xiegentGate(pi);
	assert.equal(handlers.tool_call?.length, 1);
	let n = 0;
	return {
		call: (toolName, input) => handlers.tool_call[0]({ toolName, input, toolCallId: `c${++n}` }, { cwd: CWD }),
	};
}

// --- light wire (parallel-gate-light.test.mjs shape, for Scenario 3-2) ---
const scratchDirs = [];
after(() => {
	for (const d of scratchDirs) fs.rmSync(d, { recursive: true, force: true });
});
function scratch() {
	const d = fs.realpathSync(fs.mkdtempSync(path.join(REPO, "ssh-lists-test-")));
	scratchDirs.push(d);
	fs.mkdirSync(path.join(d, "src"));
	return d;
}
const tick = async () => {
	await new Promise((r) => setImmediate(r));
	await new Promise((r) => setImmediate(r));
};
function light() {
	return {
		thinking: "medium",
		tier: "ordinary",
		confidence: 0.9,
		risky: false,
		tierProbs: { mechanical: 0.7, ordinary: 0.2, hard: 0.1 },
		hardReported: true,
		log: "jev fake",
	};
}
function fixedClassify(answer) {
	return async () => answer;
}
function wireLight(opts = {}) {
	process.env.PI_TASK_DEPTH = "0";
	delete process.env.XIEGENT_PARALLEL_GATE;
	const cwd = scratch();
	const handlers = {};
	const tools = {};
	const statuses = [];
	const ctx = {
		cwd,
		hasUI: true,
		ui: { setStatus: (key, text) => statuses.push([key, text]) },
		modelRegistry: { fakeRegistry: true },
	};
	xiegentGate(
		{
			on: (name, handler) => {
				(handlers[name] ??= []).push(handler);
				return () => {};
			},
			registerTool: (tool) => {
				tools[tool.name] = tool;
			},
		},
		opts,
	);
	assert.equal(handlers.before_agent_start?.length, 1);
	assert.equal(handlers.tool_call?.length, 1);
	let n = 0;
	const call = async (toolName, input) => await handlers.tool_call[0]({ toolName, input, toolCallId: `c${++n}` }, ctx);
	return {
		prompt: async (prompt) => {
			const systemPromptOptions = { promptGuidelines: [] };
			handlers.before_agent_start[0]({ prompt, systemPromptOptions }, ctx);
			await tick();
			return systemPromptOptions.promptGuidelines;
		},
		bash: (command) => call("bash", { command }),
	};
}
const REQUEST = "src 안의 작은 버그를 고쳐줘, 대상은 몇 파일 되지 않아";

// --- Scenario 1-1 ---
test("Scenario 1-1: ssh fixed forms are read-only", () => {
	for (const cmd of [
		"ssh mac 'hostname'",
		"ssh -o BatchMode=yes mac 'hostname'",
		"ssh -o BatchMode=yes -o ConnectTimeout=8 -p 2222 alice@build-mac.local 'uname -a'",
		"timeout 20 ssh -o BatchMode=yes -o ConnectTimeout=8 mac 'hostname; ls ~/ | head -30' 2>&1 | head -40",
		"cd /c/x && ssh mac 'cd proj && git status --short | head -20'",
		"ssh mac 'cat build.log | tail -50'",
	]) expectReadOnly(cmd);
});

// --- Scenario 1-2 ---
test("Scenario 1-2: broken ssh inputs and fixed assertions", () => {
	const cases = [
		["ssh h 'cat x > y'", "ssh-form"],
		["ssh h 'ls; rm -rf ~/x'", "ssh-form"],
		["ssh -o ProxyCommand='sh -c id' h hostname", "ssh-form"],
		['ssh h "$(cat cmd.txt)"', "non-static-arg"],
		["gh $(echo issue) create", "non-static-arg"],
		["ssh host ls", "ssh-form"],
	];
	for (const [cmd, reason] of cases) expectDenied(cmd, reason);
});

// --- Scenario 1-3 ---
test("Scenario 1-3: ssh options, host, word count", () => {
	for (const cmd of [
		"ssh h",
		"ssh h hostname",
		"ssh h 'ls' 'pwd'",
		"ssh -t h 'ls'",
		"ssh -oBatchMode=yes h 'ls'",
		"ssh -o StrictHostKeyChecking=no h 'ls'",
		"ssh -o BatchMode=maybe h 'ls'",
		"ssh -o ConnectTimeout=0 h 'ls'",
		"ssh -E log.txt h 'ls'",
		"ssh -F cfg h 'ls'",
		"ssh -L 8080:localhost:80 h 'ls'",
		"ssh -p 22x h 'ls'",
		"ssh -- h 'ls'",
		"ssh 'h' 'ls'",
		`ssh "-oProxyCommand=id" h 'ls'`,
		`ssh h 'ls'"; id"`,
	]) expectDenied(cmd, "ssh-form");
});

// --- Scenario 1-4 ---
test("Scenario 1-4: forbidden chars in C and inner verdict", () => {
	for (const cmd of [
		"ssh h 'echo (id)'",
		"ssh h 'ls *(e:id:)'",
		"ssh h 'ls {a,b}'",
		"ssh h 'ls 2>/dev/null'",
		"ssh h 'ls 2>&1'",
		"ssh h 'cat < f'",
		"ssh h 'sleep 1 & ls'",
		"ssh h 'ls &'",
		"ssh h '=ls'",
		"ssh h 'echo $HOME'",
		"ssh h 'echo `id`'",
		"ssh h 'ls # x'",
		"ssh h 'ls \\x'",
		"ssh h 'sudo ls'",
		"ssh h 'ssh h2 ls'",
		"ssh h 'A=1 ls'",
	]) expectDenied(cmd, "ssh-form");
	for (const cmd of [
		"ssh h ''",
		"ssh h '' 'ls'",
		"ssh -o '' BatchMode=yes h 'ls'",
		"ssh h 'ls\t-l'",
		"ssh h 'ls\nid'",
		"ssh h 'ls 한글'",
		"ssh h 'ls\0x'",
	]) expectDenied(cmd);
});

// --- C length boundary ---
test("ssh remote command length boundary 1000/1001", () => {
	const ok = "echo " + "a".repeat(995);
	assert.equal(ok.length, 1000);
	expectReadOnly(`ssh h '${ok}'`);
	const tooLong = "echo " + "a".repeat(996);
	assert.equal(tooLong.length, 1001);
	expectDenied(`ssh h '${tooLong}'`, "ssh-form");
});

// --- Scenario 1-5 ---
test("Scenario 1-5: real examples A, B, D", () => {
	const a =
		"cd /c/dev/app && sed -n 1310,1335p pubspec.lock; timeout 20 ssh -o BatchMode=yes -o ConnectTimeout=8 mac 'hostname; xcodebuild -version | head -1; which patrol; patrol --version 2>/dev/null | tail -1; ls ~/ | head -30' 2>&1 | head -40";
	const b =
		"cd /c/dev/app && sed -n 1310,1335p pubspec.lock; timeout 25 ssh -o BatchMode=yes -o ConnectTimeout=8 mac 'hostname; xcodebuild -version | head -1; ls ~/.pub-cache/bin 2>/dev/null; ~/.pub-cache/bin/patrol --version 2>/dev/null | tail -2' 2>&1 | head -40";
	const d = String.raw`cd /c/dev/app && gh run view 44328800880 --log --job $(gh run view 44328800880 --json jobs --jq '.jobs[]|select(.name|test("iOS"))|.databaseId') 2>/dev/null | grep "Run patrol suites" | sed 's/^.*Z //' | grep -v "^\s*$" | tail -60`;
	expectDenied(a, "ssh-form");
	expectDenied(b, "ssh-form");
	expectDenied(d, "non-static-arg");
});

// --- Scenario 1-6 ---
test("Scenario 1-6: real factory blocks bad ssh with ssh-form sentence, allows good ssh", async () => {
	const g = wire();
	const blocked = await g.call("bash", { command: "ssh h 'ls; rm -rf ~/x'" });
	assert.equal(blocked?.block, true);
	assert.ok(blocked.reason.startsWith("[parallel-gate] " + NO_PLAN_REASON), blocked.reason);
	assert.ok(blocked.reason.endsWith(SSH_SENTENCE), blocked.reason);
	const allowed = await g.call("bash", { command: "ssh mac 'hostname'" });
	assert.notEqual(allowed?.block, true, JSON.stringify(allowed));
});

// --- Scenario 2-1 ---
test("Scenario 2-1: ls-remote / auth status / label list / tasklist read-only forms", () => {
	for (const cmd of [
		"git ls-remote",
		"git ls-remote origin",
		"git ls-remote --heads origin main",
		"git ls-remote --tags --refs origin 'v1.*'",
		"git ls-remote --get-url origin",
		"git ls-remote -q --exit-code https://github.com/o/r.git HEAD",
		"git -C proj ls-remote origin",
		"git ls-remote -b origin",
		"git ls-remote origin 2>/dev/null | head -5",
		"gh auth status",
		"gh auth status --active",
		"gh auth status --hostname github.com",
		"gh auth status --hostname=github.com",
		"gh auth status -a -h github.com",
		"gh auth status 2>&1 | head -3",
		"tasklist 2>&1 | grep -i node",
		"gh label list",
		"gh label list --json name --jq '.[].name'",
		"tasklist",
		"tasklist | grep -i node",
	]) expectReadOnly(cmd);
});

// --- Scenario 2-2 ---
test("Scenario 2-2: out-of-rule args stay blocked as tool-subcommand", () => {
	for (const cmd of [
		"git ls-remote --upload-pack=/tmp/x origin",
		"git ls-remote --upload-pack /tmp/x origin",
		"git ls-remote -u /tmp/x origin",
		"git ls-remote --exec=/tmp/x origin",
		"git ls-remote -o x origin",
		"git ls-remote --server-option=x origin",
		"git ls-remote -h",
		"git ls-remote ext::sh",
		"git ls-remote 'ext::sh -c id'",
		"git ls-remote file:///tmp/r",
		"git ls-remote http://x/y",
		"git ls-remote /tmp/r",
		"git ls-remote ../r",
		"git ls-remote git@github.com:o/r.git",
		"git ls-remote origin -- x",
		"gh auth status --show-token",
		"gh auth status -t",
		"gh auth status --json hosts",
		"gh auth status extra",
		"gh auth status -hgithub.com",
		"gh auth status --hostname",
		"tasklist /S host /U u /P p",
		"tasklist /FI x",
		"gh auth token",
		"gh auth login",
		"gh auth refresh",
		"gh label create x",
		"gh label delete x",
		"gh label edit x",
		"gh label clone o/r",
	]) expectDenied(cmd, "tool-subcommand");
});

// --- Scenario 2-3 ---
test("Scenario 2-3: dynamic args blocked as non-static-arg", () => {
	for (const cmd of ["git ls-remote $r", 'git ls-remote "$(cat r.txt)"', "gh label list --json $f"])
		expectDenied(cmd, "non-static-arg");
});

// --- Scenario 2-4 ---
test("Scenario 2-4: empty quoted args are not read-only", () => {
	for (const cmd of ["git ls-remote '' origin", 'gh auth status ""', "tasklist ''"]) expectDenied(cmd);
});

// --- Scenario 3-2 ---
test("Scenario 3-2: git.com force push is blocked through the real factory", async () => {
	const g = wireLight({ classify: fixedClassify(light()) });
	await g.prompt(REQUEST);
	const v = await g.bash("git.com push --force origin main");
	assert.equal(v?.block, true);
	assert.match(v.reason, /force push, amend, and branch deletion are blocked/);
});

// --- Scenario 3-3 ---
test("Scenario 3-3: read-only verdict unchanged for .com/.exe names", () => {
	for (const cmd of ["git.com status", "git.exe status", "rm.com x"]) expectDenied(cmd, "not-listed");
});
