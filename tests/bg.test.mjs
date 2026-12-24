// xiegent-bg (extensions/xiegent-ux/bg, a sub of the xiegent-ux group): bg_run / bg_stop with the
// completion notification. Everything runs through the REAL factory (fake pi captures registerTool
// and sendMessage) and REAL bash child processes with short commands. macOS CI: temp paths are
// compared through realpath, and every test finishes well under 10 s.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { SLOW } from "./slow.mjs";
import { tmpDir } from "./tmp.mjs";

const EXT = new URL("../extensions/xiegent-ux/bg/index.ts", import.meta.url).href;
const PROCESS = new URL("../extensions/xiegent-ux/bg/process.ts", import.meta.url).href;
// Lead-only registration: this process may itself be a child worker (PI_TASK_DEPTH >= 1), so the
// lead case is made explicit before the factory reads the environment.
const SAVED_DEPTH = process.env.PI_TASK_DEPTH;
delete process.env.PI_TASK_DEPTH;
const { default: factory } = await import(EXT);
const { isAlive, killTree, spawnLoggedJob, resolveBash, WRAPPER } = await import(PROCESS);
const { getGitLifecycleState } = await import(new URL("../extensions/shared/git-lifecycle.ts", import.meta.url).href);
const { wakesQueued } = await import(new URL("../extensions/shared/wake-state.ts", import.meta.url).href);
const { tailLog, CUT_MARK } = await import(new URL("../extensions/xiegent-ux/bg/tail.ts", import.meta.url).href);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms, what) => {
	for (const end = Date.now() + ms; !cond(); ) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(25);
	}
};

/** Fake pi: records tools, message handlers and every sendMessage call. */
function fakePi(fireCtx) {
	const tools = new Map();
	const handlers = new Map();
	const sent = [];
	const pi = {
		registerTool: (t) => tools.set(t.name, t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		on: (name, fn) => {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(fn);
			return () => {};
		},
		sendMessage: async (msg, opts) => {
			sent.push({ msg, opts });
		},
	};
	return { pi, tools, sent, fire: (name, event) => Promise.all((handlers.get(name) ?? []).map((h) => h(event, fireCtx ?? ctx))) };
}

const ctx = { cwd: process.cwd(), ui: { notify() {} } };
const dir = tmpDir("xg-bg-");
const notifications = (sent) => sent.filter((s) => s.msg.customType === "xiegent-bg:completion");

const instances = [];
after(async () => {
	for (const { fire } of instances) await fire("session_shutdown", { reason: "quit" });
	if (SAVED_DEPTH !== undefined) process.env.PI_TASK_DEPTH = SAVED_DEPTH;
});

/** One isolated extension instance per test (no shared job map between tests). */
function harness(harnessCtx) {
	const { pi, tools, sent, fire } = fakePi(harnessCtx);
	factory(pi);
	const h = { tools, sent, fire, notifications: () => notifications(sent) };
	instances.push(h);
	return h;
}

/** Fake TUI ui: records setWidget calls, invokes the factory with an identity theme.
 * Tracks the CURRENT widget: a clear only counts when a widget was actually mounted
 * (session_start clears before any mount, so history-wide checks prove nothing). */
function fakeUi() {
	const calls = [];
	let currentWidget = undefined;
	let clearAfterMountCount = 0;
	let renders = 0;
	const tui = { requestRender: () => { renders++; } };
	const theme = { fg: (_color, text) => text };
	const ui = {
		notify() {},
		setWidget(key, content, options) {
			calls.push({ key, content, options });
			if (typeof content === "function") currentWidget = content(tui, theme);
			else if (content === undefined) {
				if (key === "xiegent-bg" && currentWidget !== undefined) clearAfterMountCount++;
				currentWidget = undefined;
			}
		},
	};
	return {
		ui,
		calls,
		render: (width = 120) => (currentWidget ? currentWidget.render(width) : []),
		renders: () => renders,
		isMounted: () => currentWidget !== undefined,
		get clearAfterMountCount() { return clearAfterMountCount; },
	};
}

const tuiCtx = (ui) => ({ cwd: process.cwd(), hasUI: true, mode: "tui", ui });

test("bg_run: sleep 2 then echo hi -> one completion, exit 0, output 'hi'", async () => {	const h = harness();
	const before = Date.now();
	const res = await h.tools.get("bg_run").execute("c", { command: "sleep 2; echo hi", label: "t" }, undefined, undefined, ctx);
	assert.ok(Date.now() - before < 1000, "bg_run must return at once");
	const text = res.content[0].text;
	assert.match(text, /You will get an xiegent-bg:completion notice when it ends\. Do not poll with sleep or tail; do other work\./);
	assert.match(res.details.id, /^b\d+$/);
	assert.equal(fs.realpathSync(path.dirname(res.details.log)), fs.realpathSync(path.join(os.tmpdir(), "xiegent-bg")));

	await until(() => h.notifications().length === 1, 8000, "the completion notice");
	const [n] = h.notifications();
	assert.equal(n.msg.display, true);
	assert.equal(n.opts.triggerTurn, true, "an idle lead is woken");
	assert.match(n.msg.content, /exit 0/);
	assert.match(n.msg.content, /\nhi\n/);
	assert.match(n.msg.content, new RegExp(res.details.id));
	await sleep(400);
	assert.equal(h.notifications().length, 1, "exactly one notice per job");
});

test("timeout_sec: 1 with sleep 30 -> timeout status and the process tree is gone", async () => {
	const h = harness();
	const res = await h.tools.get("bg_run").execute("c", { command: "sleep 30", label: "slow", timeout_sec: 1 }, undefined, undefined, ctx);
	assert.equal(res.details.timeoutSec, 1);
	await until(() => h.notifications().length === 1, 6000, "the timeout notice");
	const content = h.notifications()[0].msg.content;
	assert.match(content, /timeout/);
	assert.doesNotMatch(content, /exit \d/);
	await sleep(300);
	assert.equal(h.notifications().length, 1, "the killed process must not also report exit");
});

test("timeout_sec over the cap is reduced to 7200 and the result says so", async () => {
	const h = harness();
	const res = await h.tools.get("bg_run").execute("c", { command: "true", label: "cap", timeout_sec: 99999 }, undefined, undefined, ctx);
	assert.equal(res.details.timeoutSec, 7200);
	assert.match(res.content[0].text, /7200/);
	await until(() => h.notifications().length === 1, 6000, "the completion notice");
});

test("bg_stop: exactly one 'stopped' notice, no second exit notice", async () => {
	const h = harness();
	const res = await h.tools.get("bg_run").execute("c", { command: "sleep 30", label: "stoppable" }, undefined, undefined, ctx);
	const id = res.details.id;
	await sleep(200);
	const stop = await h.tools.get("bg_stop").execute("c", { id }, undefined, undefined, ctx);
	assert.match(stop.content[0].text, /Stopped/);
	await until(() => h.notifications().length === 1, 5000, "the stopped notice");
	assert.match(h.notifications()[0].msg.content, /stopped/);
	await sleep(600);
	assert.equal(h.notifications().length, 1, "bg_stop must not be followed by an exit notice");
});

test("bg exit 0 calls the git-lifecycle slot once; exit 3 and stopped do not", async () => {
	const st = getGitLifecycleState();
	const calls = [];
	st.onBgJobSucceeded = (command) => calls.push(command);
	try {
		const h = harness();
		await h.tools.get("bg_run").execute("c", { command: "gh() { :; }; gh pr merge 1; exit 0", label: "merge-ok" }, undefined, undefined, ctx);
		await until(() => h.notifications().length === 1, 8000, "exit 0 notice");
		assert.deepEqual(calls, ["gh() { :; }; gh pr merge 1; exit 0"]);
		await h.tools.get("bg_run").execute("c", { command: "exit 3", label: "fail" }, undefined, undefined, ctx);
		await until(() => h.notifications().length === 2, 8000, "exit 3 notice");
		assert.equal(calls.length, 1, "non-zero exit must not call the slot");
		const res = await h.tools.get("bg_run").execute("c", { command: "sleep 30", label: "stoppable2" }, undefined, undefined, ctx);
		await sleep(200);
		await h.tools.get("bg_stop").execute("c", { id: res.details.id }, undefined, undefined, ctx);
		await until(() => h.notifications().length === 3, 8000, "stopped notice");
		assert.equal(calls.length, 1, "stopped must not call the slot");
		await h.tools.get("bg_run").execute("c", { command: "sleep 30", label: "will-timeout", timeout_sec: 1 }, undefined, undefined, ctx);
		await until(() => h.notifications().length === 4, 8000, "timeout notice");
		assert.equal(calls.length, 1, "timeout must not call the slot");
	} finally {
		st.onBgJobSucceeded = undefined;
	}
});

test("bg slot throwing still sends exactly one completion notice", async () => {
	const st = getGitLifecycleState();
	st.onBgJobSucceeded = () => { throw new Error("slot boom"); };
	try {
		const h = harness();
		await h.tools.get("bg_run").execute("c", { command: "exit 0", label: "throw-slot" }, undefined, undefined, ctx);
		await until(() => h.notifications().length === 1, 8000, "notice despite throwing slot");
		await sleep(300);
		assert.equal(h.notifications().length, 1);
	} finally {
		st.onBgJobSucceeded = undefined;
	}
});

test("bg_stop on an unknown id is an error", async () => {	const h = harness();
	await assert.rejects(() => h.tools.get("bg_stop").execute("c", { id: "b99" }, undefined, undefined, ctx), /No background job b99/);
});

test("nonexistent cwd -> tool error and no job registered", async () => {
	const h = harness();
	const missing = path.join(dir, "does-not-exist");
	await assert.rejects(() => h.tools.get("bg_run").execute("c", { command: "echo x", label: "bad", cwd: missing }, undefined, undefined, ctx), /cwd does not exist/);
	await assert.rejects(() => h.tools.get("bg_stop").execute("c", { id: "b1" }, undefined, undefined, ctx), /No background job b1/);
	assert.equal(h.notifications().length, 0);
});

test("a secret straddling the 64KB log window is masked in the notice", async () => {
	const h = harness();
	const token = `ghp_${"a".repeat(36)}`;
	const log = path.join(dir, "boundary.log");
	assert.ok(fs.realpathSync(dir).length > 0);
	assert.equal(fs.existsSync(log), false);
	// Print exactly 64KB-3 bytes of filler, then the token: it spans the 64KB read boundary.
	const res = await h.tools.get("bg_run").execute(
		"c",
		{ command: `head -c ${64 * 1024 - 3} /dev/zero | tr '\\0' 'x'; printf ' %s\\n' '${token}'; true`, label: "secret" },
		undefined,
		undefined,
		ctx,
	);
	assert.ok(fs.realpathSync(path.dirname(res.details.log)).length > 0);
	assert.equal(fs.existsSync(log), false);
	await until(() => h.notifications().length === 1, 6000, "the completion notice");
	const content = h.notifications()[0].msg.content;
	assert.ok(!content.includes(token), "the token must never appear in the notice");
	assert.match(content, /REDACTED/);
});

test("a token cut by the 64KB window start leaks no fragment", async () => {
	const h = harness();
	const token = `ghp_${"a".repeat(36)}`;
	// The file is token + '\n' + 65,520 bytes of 'x': the 64KB window starts 3 bytes INTO the token,
	// so it opens with 33 bare 'a' characters whose 'ghp_' prefix is outside the read window.
	const filler = 65_520;
	const res = await h.tools.get("bg_run").execute(
		"c",
		{ command: `printf '%s\\n' '${token}'; head -c ${filler} /dev/zero | tr '\\0' 'x'; printf '\\nEND\\n'`, label: "cut" },
		undefined,
		undefined,
		ctx,
	);
	assert.ok(fs.realpathSync(path.dirname(res.details.log)).length > 0);
	await until(() => h.notifications().length === 1, 6000, "the completion notice");
	const content = h.notifications()[0].msg.content;
	assert.doesNotMatch(content, /a{15,}/, "no run of 15+ 'a' from the cut token may leak");
	assert.ok(!content.includes(token), "the token must never appear in the notice");
	assert.match(content, /END/, "the window itself is still shown");
});

test("a PEM whose BEGIN is 100 bytes before the 64KB window is fully masked", async () => {
	const h = harness();
	const body = "B".repeat(84);
	// 100-byte prefix, the whole key, then padding so the file ends 65,636 bytes after the prefix:
	// the 64KB window starts inside the key and would open with an orphaned body.
	const padding = 65_636 - 100 - ("-----BEGIN RSA PRIVATE KEY-----\n".length + body.length + 1 + "-----END RSA PRIVATE KEY-----".length + 1);
	const script = [
		`head -c 100 /dev/zero | tr '\\0' 'p'`,
		`printf '\\n-----BEGIN RSA PRIVATE KEY-----\\n'`,
		`head -c ${body.length} /dev/zero | tr '\\0' 'B'`,
		`printf '\\n-----END RSA PRIVATE KEY-----\\n'`,
		`head -c ${padding} /dev/zero | tr '\\0' 'x'`,
		`printf '\\nEND\\n'`,
	].join("; ");
	const res = await h.tools.get("bg_run").execute("c", { command: script, label: "pem" }, undefined, undefined, ctx);
	assert.ok(fs.realpathSync(path.dirname(res.details.log)).length > 0);
	await until(() => h.notifications().length === 1, 6000, "the completion notice");
	const content = h.notifications()[0].msg.content;
	assert.ok(!content.includes(body), "the key body must never appear in the notice");
	assert.doesNotMatch(content, /B{15,}/, "no run of key-body characters may leak");
});

test("a PEM body longer than the lookback leaks nothing (orphan END)", async () => {
	const h = harness();
	const body = "C".repeat(80 * 1024);
	// BEGIN is more than 72 KB before the end, so it is outside the 64KB+8KB lookback while the END
	// line is inside the window: only the orphan-PEM rule can save the body.
	const script = [
		`printf '\\n-----BEGIN RSA PRIVATE KEY-----\\n'`,
		`head -c ${80 * 1024} /dev/zero | tr '\\0' 'C'`,
		`printf '\\n-----END RSA PRIVATE KEY-----\\nEND\\n'`,
	].join("; ");
	const res = await h.tools.get("bg_run").execute("c", { command: script, label: "longpem" }, undefined, undefined, ctx);
	assert.ok(fs.realpathSync(path.dirname(res.details.log)).length > 0);
	await until(() => h.notifications().length === 1, 6000, "the completion notice");
	const content = h.notifications()[0].msg.content;
	assert.ok(!content.includes(body), "the long key body must never appear in the notice");
	assert.doesNotMatch(content, /C{15,}/, "no run of key-body characters may leak");
	assert.match(content, /REDACTED private key/, "the orphan PEM is replaced by the marker");
});

test("a job that ends while the lead runs asks for a turn too: pi steers it then, or holds it while agent_settled handlers run", async () => {
	const h = harness();
	// agent_settled handlers run after pi has marked the run over: a notice without triggerTurn would be stored and wake no one.
	await h.fire("agent_start", {});
	const queued = wakesQueued();
	await h.tools.get("bg_run").execute("c", { command: "true", label: "in-run" }, undefined, undefined, ctx);
	await until(() => h.notifications().length === 1, 6000, "the completion notice");
	assert.deepEqual(h.notifications()[0].opts, { triggerTurn: true });
	assert.equal(wakesQueued(), queued + 1, "the headless hold sees the queued notice");
});

const token = () => ["ghp", "a".repeat(36)].join("_");

test("tail: a \\r progress log of one line shows its last states and the final error", () => {
	const log = path.join(dir, "cr-progress.log");
	fs.writeFileSync(log, Array.from({ length: 60_000 }, (_, i) => `\r[${"#".repeat(i % 40)}] ${i}/60000`).join("") + "\rERROR: build failed at step 9");
	const lines = tailLog(log).split("\n");
	assert.equal(lines.length, 30);
	assert.equal(lines.at(-1), "ERROR: build failed at step 9");
	assert.match(lines.at(-2), / 59999\/60000$/);
});

test("tail: wide lines show their end, at most 500 characters each and 4,000 in all, and each cut says so", () => {
	const log = path.join(dir, "wide.log");
	fs.writeFileSync(log, Array.from({ length: 2500 }, (_, i) => `${"w".repeat(2040)}#${String(i).padStart(5, "0")}\n`).join(""));
	const tail = tailLog(log);
	assert.ok(tail.length <= 4000, String(tail.length));
	const [mark, ...lines] = tail.split("\n");
	assert.equal(mark, CUT_MARK, "dropped lines are marked");
	assert.ok(lines.length >= 7, String(lines.length));
	for (const line of lines) {
		assert.equal(Array.from(line).length, 500);
		assert.ok(line.startsWith(CUT_MARK), "a cut line is marked");
	}
	assert.ok(lines.at(-1).endsWith("#02499"), "the newest line is last, with its end");
	const short = path.join(dir, "short.log");
	fs.writeFileSync(short, "one\ntwo\n");
	assert.equal(tailLog(short), "one\ntwo", "a small log is shown whole, without marks");
});

test("tail: a window with no line break keeps its end, past the lookback; a secret is masked before any cut", () => {
	const log = path.join(dir, "one-line.log");
	// A token right at the read start (72 KB from the end) is cut by the read: no part of it may show.
	fs.writeFileSync(log, `${token()}${"z".repeat(100 * 1024)}${"q".repeat(600)} ${token()} LAST`);
	const tail = tailLog(log);
	assert.equal(Array.from(tail).length, 500);
	assert.ok(tail.startsWith(CUT_MARK));
	assert.ok(tail.endsWith("LAST"));
	assert.match(tail, /REDACTED/, "the token in the shown end is masked");
	assert.doesNotMatch(tail, /a{15,}/);
	// The line cut falls inside the second token's place: it was masked first, so no fragment is left.
	const cut = path.join(dir, "cut-line.log");
	fs.writeFileSync(cut, `${"x".repeat(600)} ${token()} ${"y".repeat(480)}\n`);
	const line = tailLog(cut);
	assert.ok(line.startsWith(CUT_MARK));
	assert.doesNotMatch(line, /a{5,}|ghp/);
});

test("the notice shows at most 300 characters of the command, masked before the cut", async () => {
	const h = harness();
	// The token straddles the 300th character: a cut before masking would leave its head.
	const command = `true ${"#".repeat(280)} ${token()} ${"#".repeat(400)}`;
	await h.tools.get("bg_run").execute("c", { command, label: "long-command" }, undefined, undefined, ctx);
	await until(() => h.notifications().length === 1, 6000, "the completion notice");
	const line = h.notifications()[0].msg.content.split("\n").find((l) => l.startsWith("command: "));
	const shown = line.slice("command: ".length);
	assert.equal(Array.from(shown).length, 300);
	assert.ok(shown.endsWith("…"));
	assert.doesNotMatch(shown, /ghp|a{5,}/);
});

test("session_shutdown during bg_run kills the job and sends no notice", async () => {
	const h = harness();
	const logRoot = path.join(os.tmpdir(), "xiegent-bg");
	const before = new Set(fs.existsSync(logRoot) ? fs.readdirSync(logRoot) : []);
	const run = h.tools.get("bg_run").execute("c", { command: "sleep 20", label: "race" }, undefined, undefined, ctx);
	await h.fire("session_shutdown", { reason: "quit" }); // before the spawn resolves
	const res = await run.catch(() => undefined);
	assert.equal(h.notifications().length, 0, "a job killed by shutdown must not notify");
	// The killed job reports its root pid, so liveness can be checked on every platform: on POSIX the
	// process group dies before the wrapper ever writes its pid file.
	const pid = res?.details?.pid;
	assert.equal(typeof pid, "number", "bg_run returns the root pid of a job killed during startup");
	await until(() => !isAlive(pid), 1000, `process ${pid} to die`);
	assert.equal(h.notifications().length, 0, "still no notice after the process died");
	// win32 only: the wrapper's MSYS pid file exists there (POSIX kill(-pid) beats the wrapper's write).
	if (process.platform === "win32") {
		const pids = (fs.existsSync(logRoot) ? fs.readdirSync(logRoot) : [])
			.filter((f) => f.endsWith(".pid") && !before.has(f))
			.map((f) => Number(fs.readFileSync(path.join(logRoot, f), "utf8").trim()))
			.filter((p) => p > 0);
		assert.ok(pids.length > 0, "the wrapper wrote its pid file");
		for (const msys of pids) {
			const probe = spawnSync("bash", ["-c", `ps -ef | awk '$2==${msys}{print "alive"}'`], { encoding: "utf8" });
			assert.doesNotMatch(probe.stdout, /alive/, `MSYS process ${msys} must be dead after shutdown`);
		}
	}
});

test("bg_stop kills MSYS grandchildren on win32", { skip: process.platform !== "win32" && "win32 only" }, async () => {
	const h = harness();
	const res = await h.tools
		.get("bg_run")
		.execute("c", { command: "sleep 20 & echo C1:$!; sleep 20 & echo C2:$!; wait", label: "msys" }, undefined, undefined, ctx);
	const log = res.details.log;
	const pids = () => {
		if (!fs.existsSync(log)) return [];
		return [...fs.readFileSync(log, "utf8").matchAll(/C[12]:(\d+)/g)].map((m) => Number(m[1]));
	};
	await until(() => pids().length === 2, 6000, "both child pids");
	await h.tools.get("bg_stop").execute("c", { id: res.details.id }, undefined, undefined, ctx);
	await sleep(800);
	for (const pid of pids()) {
		const probe = spawnSync("bash", ["-c", `ps -ef | awk '$2==${pid}{print "alive"}'`], { encoding: "utf8" });
		assert.doesNotMatch(probe.stdout, /alive/, `MSYS child ${pid} must be dead after bg_stop`);
	}
});

test("special characters in the command reach bash unchanged", async () => {
	// The command and the pid-file path travel through the environment, never argv: under Bun on
	// Windows the argv form arrived empty and the job logged nothing.
	const h = harness();
	const command = [
		`printf 'd1=%s\\n' "a b"`,
		`printf "d2=%s\\n" 'q'`,
		`printf 'd3=%s\\n' "$HOME"`,
		`printf 'd4=%s\\n' ';'`,
		`true && printf 'd5=and\\n'`,
		`printf 'd6=%s\\n' 'line2'`,
		`printf 'd7=%s\\n' '한국어'`,
		`true`,
	].join("; ");
	const res = await h.tools.get("bg_run").execute("c", { command, label: "chars" }, undefined, undefined, ctx);
	await until(() => h.notifications().length === 1, 8000, "the completion notice");
	// The notice echoes the command line, so the output is read from the log itself.
	const log = fs.readFileSync(res.details.log, "utf8");
	assert.match(h.notifications()[0].msg.content, /exit 0/);
	assert.match(log, /d1=a b/);
	assert.match(log, /d2=q/);
	assert.match(log, /d3=\//, "$HOME expanded by the job's bash");
	assert.match(log, /d4=;/);
	assert.match(log, /d5=and/);
	assert.match(log, /d6=line2/);
	assert.match(log, /d7=한국어/);
	assert.ok(fs.existsSync(`${res.details.log}.pid`), "the wrapper wrote its pid file from the environment path");
});

test("a command with a newline runs as written", async () => {
	const h = harness();
	const command = "echo first\necho second";
	const res = await h.tools.get("bg_run").execute("c", { command, label: "newline" }, undefined, undefined, ctx);
	await until(() => h.notifications().length === 1, 8000, "the completion notice");
	assert.match(h.notifications()[0].msg.content, /exit 0/);
	assert.equal(fs.readFileSync(res.details.log, "utf8"), "first\nsecond\n");
});

test("a command with a leading dash is a command, not a bash option", async () => {
	// `bash -c -- <command>` keeps `-echo x` in command position: it fails as "command not found"
	// (127), never as an invalid bash option.
	const h = harness();
	const res = await h.tools.get("bg_run").execute("c", { command: "-echo x", label: "dash" }, undefined, undefined, ctx);
	await until(() => h.notifications().length === 1, 8000, "the completion notice");
	assert.match(h.notifications()[0].msg.content, /exit 127/);
	const log = fs.readFileSync(res.details.log, "utf8");
	assert.match(log, /-echo: command not found/);
	assert.doesNotMatch(log, /invalid option/);
});

test("exit 97 is reported as exit 97", async () => {
	const h = harness();
	await h.tools.get("bg_run").execute("c", { command: "exit 97", label: "ninetyseven" }, undefined, undefined, ctx);
	await until(() => h.notifications().length === 1, 8000, "the completion notice");
	assert.match(h.notifications()[0].msg.content, /exit 97/);
});

test("an empty command is a tool error and no job starts", async () => {
	const h = harness();
	await assert.rejects(() => h.tools.get("bg_run").execute("c", { command: "   ", label: "empty" }, undefined, undefined, ctx), /command is empty/);
	assert.equal(h.notifications().length, 0);
	await assert.rejects(() => h.tools.get("bg_stop").execute("c", { id: "b1" }, undefined, undefined, ctx), /No background job b1/);
});

test("the spawn argv carries no user text; the pid file and command go through the environment", async () => {
	// Spies on node:child_process.spawn for one call and records argv plus env. syncBuiltinESMExports
	// makes the module-level `import { spawn }` in process.ts see the stub.
	const calls = [];
	const real = childProcess.spawn;
	childProcess.spawn = (file, args, opts) => {
		calls.push({ file, args, env: opts?.env });
		return real(file, args, opts);
	};
	syncBuiltinESMExports();
	const command = `echo "quoted" 'single' $HOME; echo "x" && echo y`;
	const logPath = path.join(dir, "argv.log");
	try {
		const { pidFile } = await spawnLoggedJob({ command, cwd: dir, logPath }, () => {});
		assert.equal(calls.length, 1);
		const [{ file, args, env }] = calls;
		// PATH bash comes first; Git for Windows bash.exe is only the ENOENT fallback.
		assert.match(path.basename(file), /^bash(\.exe)?$/);
		assert.equal(args.length, 2, "exactly [\"-c\", WRAPPER]");
		assert.equal(args[0], "-c");
		const argvText = JSON.stringify(args);
		for (const fragment of [command, pidFile, logPath, "quoted", "single", dir]) {
			assert.ok(!argvText.includes(fragment), `argv must not contain ${fragment}`);
		}
		assert.equal(env.XIEGENT_BG_PIDFILE, pidFile);
		assert.equal(env.XIEGENT_BG_CMD, command);
		assert.ok(!argvText.includes(env.XIEGENT_BG_CMD), "the command is only in the environment");
		await until(() => fs.existsSync(logPath) && /y\n/.test(fs.readFileSync(logPath, "utf8")), 8000, "the job output");
		assert.match(fs.readFileSync(logPath, "utf8"), /quoted single \//, "the real argv form still runs the command");
	} finally {
		childProcess.spawn = real;
		syncBuiltinESMExports();
	}
});

test("the 9th concurrent job is rejected", SLOW, async () => {
	const h = harness();
	for (let i = 0; i < 8; i++) {
		await h.tools.get("bg_run").execute("c", { command: "sleep 3", label: `j${i}`, timeout_sec: 3 }, undefined, undefined, ctx);
	}
	await assert.rejects(() => h.tools.get("bg_run").execute("c", { command: "true", label: "j9" }, undefined, undefined, ctx), /8 background jobs are already running/);
	await h.fire("session_shutdown", { reason: "quit" });
	await sleep(300);
});

// Production failure: the pi-bolt host resolved a bare `bash` through the Windows PATH and ran the
// WSL launcher (System32\bash.exe), which got no command and exited 0. win32 must name Git Bash.
test("resolveBash: win32 never returns the WSL launcher or the WindowsApps alias", () => {
	const all = () => true;
	const wsl = "C:\\Windows\\System32\\bash.exe";
	const store = "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe";
	assert.equal(resolveBash("win32", all, { XIEGENT_BG_BASH: wsl }), "C:\\Program Files\\Git\\bin\\bash.exe");
	assert.equal(resolveBash("win32", all, { XIEGENT_BG_BASH: store }), "C:\\Program Files\\Git\\bin\\bash.exe");
	const onlyForbidden = (p) => p === wsl || p === store;
	assert.equal(resolveBash("win32", onlyForbidden, { XIEGENT_BG_BASH: wsl }), undefined);
	assert.equal(resolveBash("win32", onlyForbidden, {}, "C:\\Windows\\System32\\git.exe"), undefined);
});

test("resolveBash: win32 order is Git override, Program Files, x86, then the git install", () => {
	const has = (...ps) => (p) => ps.includes(p);
	const pf = "C:\\Program Files\\Git\\bin\\bash.exe";
	const x86 = "C:\\Program Files (x86)\\Git\\bin\\bash.exe";
	const custom = "D:\\Tools\\Git\\bin\\bash.exe";
	assert.equal(resolveBash("win32", has(pf, custom), { XIEGENT_BG_BASH: custom }), custom);
	assert.equal(resolveBash("win32", has(pf), { XIEGENT_BG_BASH: "D:\\other\\bash.exe" }), pf, "a non-Git override is ignored");
	assert.equal(resolveBash("win32", has(pf, "C:\\Program Files\\Git\\usr\\bin\\bash.exe"), { XIEGENT_BG_BASH: "C:\\Program Files\\Git\\usr\\bin\\bash.exe" }), pf, "usr\\bin bash override is ignored");
	assert.ok(WRAPPER.includes('exec "$BASH"'), "the wrapper re-execs $BASH");
	assert.equal(resolveBash("win32", has(x86)), x86);
	assert.equal(resolveBash("win32", has(custom), {}, "D:\\Tools\\Git\\cmd\\git.exe"), custom);
	assert.equal(resolveBash("win32", has(custom), {}, "D:\\Tools\\Git\\mingw64\\bin\\git.exe"), custom);
	assert.equal(resolveBash("win32", has(), {}, "D:\\Tools\\Git\\cmd\\git.exe"), undefined);
	assert.equal(resolveBash("win32", () => { throw new Error("EACCES"); }), undefined, "an unreadable candidate is skipped");
});

test("resolveBash: other platforms use bash from PATH", () => {
	assert.equal(resolveBash("darwin", () => false), "bash");
	assert.equal(resolveBash("linux", () => false, { XIEGENT_BG_BASH: "/x/bash" }), "bash");
});

test("widget: TUI bg_run mounts belowEditor lines, reflects stopped/done, cleared on shutdown", async () => {
	const fake = fakeUi();
	const c = tuiCtx(fake.ui);
	const h = harness(c);
	await h.fire("session_start", {});
	const r1 = await h.tools.get("bg_run").execute("c", { command: "sleep 30", label: "first-job" }, undefined, undefined, c);
	assert.equal(r1.details.id, "b1");
	const mount = fake.calls.find((call) => call.key === "xiegent-bg" && typeof call.content === "function");
	assert.ok(mount, "widget factory mounted");
	assert.deepEqual(mount.options, { placement: "belowEditor" });
	let lines = fake.render(120);
	assert.equal(lines.length, 1);
	assert.match(lines[0], /first-job/);
	assert.match(lines[0], /\bbg\b/);
	assert.match(lines[0], /\bb1\b/);
	const r2 = await h.tools.get("bg_run").execute("c", { command: "sleep 1; echo hi", label: "second-job" }, undefined, undefined, c);
	assert.equal(r2.details.id, "b2");
	lines = fake.render(120);
	assert.equal(lines.length, 2, "two concurrent jobs render two lines");
	await h.tools.get("bg_stop").execute("c", { id: "b1" }, undefined, undefined, c);
	await until(() => h.notifications().length === 2, 8000, "stopped and exit notices");
	lines = fake.render(120);
	assert.equal(lines.length, 2);
	const first = lines.find((l) => l.includes("first-job"));
	const second = lines.find((l) => l.includes("second-job"));
	assert.match(first, /⊘/);
	assert.match(first, /stopped/);
	assert.match(second, /✓/);
	assert.match(second, /done/);
	assert.ok(fake.renders() > 0, "requestRender was called");
	assert.equal(fake.isMounted(), true, "widget still mounted before shutdown");
	await h.fire("session_shutdown", { reason: "quit" });
	assert.equal(fake.isMounted(), false, "shutdown clears the widget");
	assert.ok(fake.clearAfterMountCount >= 1, "widget was cleared after having been mounted");
});

test("widget: registered on start, cleared on finish, re-registered after a reload while a job remains", async () => {
	const fake1 = fakeUi();
	const c1 = tuiCtx(fake1.ui);
	const h1 = harness(c1);
	await h1.fire("session_start", {});
	await h1.tools.get("bg_run").execute("c", { command: "sleep 30", label: "long-job" }, undefined, undefined, c1);
	assert.ok(fake1.calls.some((x) => x.key === "xiegent-bg" && typeof x.content === "function"), "widget registered on start");
	assert.match(fake1.render(120).join("\n"), /long-job/);
	await h1.fire("session_shutdown", { reason: "reload" });
	assert.equal(fake1.isMounted(), false, "old copy releases the widget on reload");
	const fake2 = fakeUi();
	const c2 = tuiCtx(fake2.ui);
	const h2 = harness(c2);
	await h2.fire("session_start", { reason: "reload" });
	assert.equal(fake2.isMounted(), true, "widget registered again after reload");
	assert.match(fake2.render(120).join("\n"), /long-job/);
	await h2.tools.get("bg_stop").execute("c", { id: "b1" }, undefined, undefined, c2);
	await until(() => h2.notifications().length === 1, 8000, "stopped notice");
	const realNow = Date.now;
	Date.now = () => realNow() + 9000;
	try {
		await until(() => !fake2.isMounted(), 3000, "widget released when the job is done");
	} finally {
		Date.now = realNow;
	}
});

test("widget: finished job expires after RECENT_MS and widget is cleared", async () => {
	const fake = fakeUi();
	const c = tuiCtx(fake.ui);
	const h = harness(c);
	await h.fire("session_start", {});
	await h.tools.get("bg_run").execute("c", { command: "true", label: "quick-job" }, undefined, undefined, c);
	await until(() => h.notifications().length === 1, 8000, "completion notice");
	assert.match(fake.render(120).join("\n"), /quick-job/);
	assert.equal(fake.isMounted(), true, "finished job stays mounted within RECENT_MS");
	const realNow = Date.now;
	Date.now = () => realNow() + 9000;
	try {
		await until(() => !fake.isMounted() && fake.clearAfterMountCount >= 1, 3000, "widget cleared after RECENT_MS expiry");
	} finally {
		Date.now = realNow;
	}
	assert.equal(fake.isMounted(), false);
});

test("widget: non-TUI context never calls setWidget but still notifies", async () => {
	const fake = fakeUi();
	const c = { cwd: process.cwd(), hasUI: false, mode: "json", ui: fake.ui };
	const h = harness(c);
	await h.fire("session_start", {});
	await h.tools.get("bg_run").execute("c", { command: "true", label: "headless-job" }, undefined, undefined, c);
	await until(() => h.notifications().length === 1, 8000, "completion notice");
	assert.equal(fake.calls.length, 0, "setWidget never called headless");
});

test("widget: untrusted label is sanitized to one redacted line", async () => {
	const fake = fakeUi();
	const c = tuiCtx(fake.ui);
	const h = harness(c);
	await h.fire("session_start", {});
	const secret = "sk-" + "ant-" + "x".repeat(40);
	const label = "evil\ninjected\u001b[31mRED\u001b[0m\u0000 " + secret;
	await h.tools.get("bg_run").execute("c", { command: "sleep 30", label }, undefined, undefined, c);
	const lines = fake.render(200);
	assert.equal(lines.length, 1);
	const line = lines[0];
	assert.ok(!line.includes("\n"), "no newline in rendered line");
	assert.ok(!line.includes("\u001b"), "no escape char in rendered line");
	assert.ok(!line.includes("\u0000"), "no NUL in rendered line");
	assert.ok(!line.includes(secret), "secret must not appear");
	assert.match(line, /REDACTED/);
	assert.match(line, /evil injected/);
	assert.match(line, /RED/);
	await h.fire("session_shutdown", { reason: "quit" });
});

test("widget: fallback label from command is redacted before slicing (boundary secret)", async () => {
	const fake = fakeUi();
	const c = tuiCtx(fake.ui);
	const h = harness(c);
	await h.fire("session_start", {});
	// Whitespace-only label: the fallback slices the command to 60 chars. The token starts at
	// offset 49, so slice-first would keep only "sk-ant-api0" — too short for redactText to
	// match afterwards. Masking must run on the full command before the slice.
	const secret = "sk-" + "ant-api03-" + "a".repeat(40);
	const command = "true #" + " ".repeat(43) + secret;
	await h.tools.get("bg_run").execute("c", { command, label: " " }, undefined, undefined, c);
	const lines = fake.render(200);
	assert.equal(lines.length, 1);
	assert.ok(!lines[0].includes("sk-ant"), "no secret prefix fragment in the widget line");
	assert.ok(!lines[0].includes(secret), "secret must not appear");
	assert.match(lines[0], /REDACTED/);
	await until(() => h.notifications().length === 1, 8000, "completion notice");
	assert.ok(!h.notifications()[0].msg.content.includes("sk-ant"), "no secret prefix fragment in the notice");
});

test("widget: throwing setWidget/requestRender never breaks bg_run, bg_stop, or notifications", async () => {
	// setWidget always throws (session_start's clear, the mount, and shutdown's clear all hit it).
	const boomUi = { notify() {}, setWidget() { throw new Error("tui boom"); } };
	const c1 = tuiCtx(boomUi);
	const h1 = harness(c1);
	await h1.fire("session_start", {});
	const r1 = await h1.tools.get("bg_run").execute("c", { command: "sleep 30", label: "boom-widget" }, undefined, undefined, c1);
	assert.match(r1.details.id, /^b\d+$/);
	const stop = await h1.tools.get("bg_stop").execute("c", { id: r1.details.id }, undefined, undefined, c1);
	assert.match(stop.content[0].text, /Stopped/);
	await until(() => h1.notifications().length === 1, 8000, "stopped notice despite throwing setWidget");
	assert.match(h1.notifications()[0].msg.content, /stopped/);
	await h1.fire("session_shutdown", { reason: "quit" });

	// requestRender always throws (mount succeeds; refresh and ticker ticks hit it).
	let component = undefined;
	const renderBoomUi = {
		notify() {},
		setWidget(_key, content) {
			if (typeof content === "function") component = content({ requestRender() { throw new Error("tui boom"); } }, { fg: (_color, text) => text });
			else component = undefined;
		},
	};
	const c2 = tuiCtx(renderBoomUi);
	const h2 = harness(c2);
	await h2.fire("session_start", {});
	const r2 = await h2.tools.get("bg_run").execute("c", { command: "true", label: "boom-render" }, undefined, undefined, c2);
	assert.match(r2.details.id, /^b\d+$/);
	assert.ok(component, "widget factory was invoked");
	await until(() => h2.notifications().length === 1, 8000, "exit notice despite throwing requestRender");
	assert.match(h2.notifications()[0].msg.content, /exit 0/);
	await h2.fire("session_shutdown", { reason: "quit" });
});

// 'exit' can come before the child's stdout/stderr have drained: a background writer that outlives
// the job used to hit the already-ended log stream (ERR_STREAM_WRITE_AFTER_END, CI run 45817545484).
test("output a background child writes after the job's exit still reaches the log, never after end", async () => {
	const logPath = path.join(dir, "late-tail.log");
	const errors = [];
	const onUncaught = (e) => errors.push(e);
	process.on("uncaughtException", onUncaught);
	let exited;
	try {
		await spawnLoggedJob({ command: "(sleep 0.2; echo late-tail) & exit 0", cwd: dir, logPath }, (code) => {
			exited = code;
		});
		await until(() => exited !== undefined, 6000, "the exit callback");
		await sleep(400);
	} finally {
		process.off("uncaughtException", onUncaught);
	}
	assert.deepEqual(errors.map((e) => String(e?.code ?? e)), []);
	assert.equal(exited, 0);
	assert.match(fs.readFileSync(logPath, "utf8"), /late-tail/);
});

// After the drain deadline the pipes are detached from the log. A detached pipe that nobody reads
// fills up, and a background child writing more than the pipe buffer then blocks forever (#F18).
test("a background child writing 1 MB after the drain deadline is never blocked by the detached pipe", async () => {
	const logPath = path.join(dir, "orphan-1mb.log");
	const marker = path.join(dir, "orphan-1mb.done");
	let exited;
	await spawnLoggedJob(
		{ command: "(sleep 1.5; head -c 1000000 /dev/zero; echo done > orphan-1mb.done) & exit 0", cwd: dir, logPath },
		(code) => {
			exited = code;
		},
	);
	await until(() => exited !== undefined, 6000, "the exit callback");
	assert.equal(exited, 0);
	await until(() => fs.existsSync(marker), 10000, "the background child to finish its 1 MB write");
});

test("spawnLoggedJob: large output written just before exit is fully logged (no write-after-end)", async () => {
	// 'exit' can fire before stdout/stderr pipes drain; ending the log stream there made the last
	// buffered chunks hit a closed stream (ERR_STREAM_WRITE_AFTER_END) and lose the log tail.
	for (let i = 0; i < 3; i++) {
		const logPath = path.join(dir, `big-${i}.log`);
		const size = 256 * 1024;
		const exited = new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("onExit timed out")), 8000);
			spawnLoggedJob(
				{ command: `head -c ${size} /dev/zero | tr '\\0' 'x'; printf 'TAILMARKER\\n'`, cwd: dir, logPath },
				(code) => { clearTimeout(timer); resolve(code); },
			).catch(reject);
		});
		const code = await exited;
		assert.equal(code, 0);
		const log = fs.readFileSync(logPath, "utf8");
		assert.equal(log.length, size + "TAILMARKER\n".length, `iteration ${i}: log tail must not be lost`);
		assert.ok(log.endsWith("TAILMARKER\n"), `iteration ${i}: log must end with the last output`);
	}
});

test("spawnLoggedJob: grandchild holding the pipe does not delay onExit", async () => {
	const logPath = path.join(dir, "grandchild.log");
	const started = Date.now();
	const exited = new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("onExit timed out (grandchild kept the pipe)")), 4000);
		spawnLoggedJob(
			{ command: "(sleep 4; echo late) & printf 'MAIN\\n'", cwd: dir, logPath },
			(code) => { clearTimeout(timer); resolve(code); },
		).catch(reject);
	});
	const code = await exited;
	assert.equal(code, 0);
	assert.ok(Date.now() - started < 3000, "onExit must not wait for the grandchild to release the pipe");
	assert.match(fs.readFileSync(logPath, "utf8"), /MAIN/);
});

test("spawnLoggedJob: chatty grandchild holding the pipe does not delay onExit", async () => {
	const logPath = path.join(dir, "chatty-grandchild.log");
	const started = Date.now();
	let job;
	const exited = new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("onExit timed out (chatty grandchild kept resetting the drain wait)")), 4000);
		spawnLoggedJob(
			{ command: "(for i in $(seq 1 30); do echo tick; sleep 0.2; done) & echo $! > chatty-grandchild.pid; printf 'MAIN\\n'", cwd: dir, logPath },
			(code) => { clearTimeout(timer); resolve(code); },
		).then((j) => { job = j; }).catch(reject);
	});
	try {
		const code = await exited;
		assert.equal(code, 0);
		assert.ok(Date.now() - started < 3000, "onExit must fire on the fixed deadline even while the grandchild keeps writing");
		assert.match(fs.readFileSync(logPath, "utf8"), /MAIN/);
	} finally {
		// Kill the grandchild by the pid it recorded (killTree on the dead main pid cannot find a
		// reparented grandchild); the bounded loop also ends on its own ~6 s in.
		try {
			const gpid = Number(fs.readFileSync(path.join(dir, "chatty-grandchild.pid"), "utf8").trim());
			if (gpid > 0) {
				if (process.platform === "win32") spawnSync(resolveBash("win32", fs.existsSync, process.env) ?? "bash", ["-c", `kill -9 ${gpid} 2>/dev/null`], { encoding: "utf8" });
				else process.kill(gpid, "SIGKILL");
			}
		} catch {}
		if (job) killTree(job.pid, job.pidFile);
	}
});
