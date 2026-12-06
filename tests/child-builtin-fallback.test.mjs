// PR #255: a child started with `-e builtin:<name>` for a built-in its pi does not have dies at once
// with "Unknown built-in extension". runChild then loads every extension ([]) once and runs the task
// again; the same task never loops, never rests the model for it, and later children skip the reduced
// list through the process-global flag. Built-in names are passed through for every name the running
// pi has, not only the ones child-extensions.ts knows.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { childExtensionArgs, childFullLoad, runningPiBuiltins } from "../extensions/xiegent-task/child-extensions.ts";
import { createChildState, runChild } from "../extensions/xiegent-task/child-run.ts";
import { createRetrier } from "../extensions/xiegent-task/retry.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const FLAG = Symbol.for("xiegent.childExtensions.v1");
const UNKNOWN = "Unknown built-in extension: usage";

/** The process flag is global by design: every test restores what it found. */
async function withCleanFlag(fn) {
	const had = Object.prototype.hasOwnProperty.call(globalThis, FLAG);
	const prev = globalThis[FLAG];
	delete globalThis[FLAG];
	try {
		return await fn();
	} finally {
		if (had) globalThis[FLAG] = prev;
		else delete globalThis[FLAG];
	}
}

/** A user agent dir whose settings name only xiegent: a reduced list, built from the given built-ins. */
function fixture(builtins = new Set(["mcp", "codemode", "tool-search"])) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-builtin-fallback-")));
	const agentDir = path.join(root, "agent");
	const selfRoot = path.join(root, "xiegent-running");
	const cwd = path.join(root, "project");
	for (const d of [agentDir, selfRoot, cwd]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(selfRoot, "package.json"), JSON.stringify({ name: "xiegent" }));
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [], extensions: [] }));
	const env = { XIEGENT_DOCS_MCP: "off", PI_CODING_AGENT_DIR: agentDir };
	const args = childExtensionArgs({ model: "anthropic/claude-sonnet-5-5", cwd, agentDir, env, selfRoot, builtins });
	return { root, agentDir, selfRoot, cwd, env, args };
}

function createStream() {
	const em = new EventEmitter();
	em.push = (chunk) => queueMicrotask(() => em.emit("data", String(chunk)));
	em.end = () => queueMicrotask(() => em.emit("end"));
	return em;
}

/**
 * Fake child `pi`: on each prompt, `script(rec, cmd)` decides what happens. A rec can emit JSON
 * events, write stderr, exit now, or stay silent (an abort/timeout test kills it).
 */
function fakePi(script) {
	const spawns = [];
	const spawnFn = (_command, args) => {
		const rec = {
			args: [...args],
			emit: (obj) => {
				if (proc.exitCode !== null) return;
				rec.stdout.push(JSON.stringify(obj) + "\n");
			},
			stderr: (text) => {
				if (proc.exitCode !== null) return;
				rec.err.push(text);
			},
			answer: (text = "done") => {
				const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };
				rec.emit({ type: "response", command: "prompt", success: true });
				rec.emit({ type: "turn_start" });
				rec.emit({ type: "message_end", message });
				rec.emit({ type: "agent_settled" });
			},
			exitNow: (code = 0) => {
				if (proc.exitCode !== null) return;
				proc.exitCode = code;
				rec.stdout.end();
				rec.err.end();
				queueMicrotask(() => {
					proc.emit("exit", code);
					proc.emit("close", code);
				});
			},
		};
		rec.stdout = createStream();
		rec.err = createStream();
		const proc = new EventEmitter();
		proc.pid = 90_000 + spawns.length;
		proc.exitCode = null;
		proc.stdout = rec.stdout;
		proc.stderr = rec.err;
		const stdin = new EventEmitter();
		stdin.destroyed = false;
		stdin.writableEnded = false;
		let buf = "";
		stdin.write = (chunk) => {
			buf += String(chunk);
			let nl;
			while ((nl = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				if (!line.trim()) continue;
				let cmd;
				try {
					cmd = JSON.parse(line);
				} catch {
					continue;
				}
				if (cmd.type === "prompt") queueMicrotask(() => script(rec, cmd));
			}
			return true;
		};
		stdin.end = () => {
			stdin.writableEnded = true;
		};
		proc.stdin = stdin;
		proc.kill = (sig = "SIGTERM") => {
			if (sig === "SIGTERM" || sig === "SIGKILL") rec.exitNow(sig === "SIGKILL" ? 137 : 143);
			return true;
		};
		spawns.push(rec);
		return proc;
	};
	return { spawnFn, spawns };
}

const spec = (fx) => ({ label: "l", target: "agent:explore", prompt: "p", systemPrompt: "s", tools: ["read"], cwd: fx.cwd, timeoutMs: 10_000, model: "anthropic/claude-sonnet-5-5" });
const opts = (fx, spawnFn, extra = {}) => ({
	spawnFn,
	// The fake child has a pid but no real process: never let the tree kill reach the OS.
	killFn: () => {},
	execFileFn: () => ({}),
	codegraphOpts: { agentDir: fx.agentDir, cwd: fx.cwd, homeDir: fx.root, pathDirs: [], log: () => {}, baseEnv: fx.env },
	...extra,
});

/** First attempt dies on the unknown built-in before any activity, second answers. */
const firstDiesThenAnswers = () => (rec, cmd) => {
	if (cmd.id === "p1") {
		rec.stderr(`${UNKNOWN}\n`);
		rec.exitNow(1);
	} else rec.answer("second try");
};

test("a child that stops on an unknown built-in name runs once more with every extension", async () => {
	await withCleanFlag(async () => {
		const fx = fixture();
		assert.ok(fx.args.includes("--no-extensions"), `the fixture must give a reduced list: ${fx.args.join(" ")}`);
		const { spawnFn, spawns } = fakePi(firstDiesThenAnswers());
		const state = await runChild(spec(fx), createChildState(spec(fx)), 4, undefined, () => {}, opts(fx, spawnFn));

		assert.equal(spawns.length, 2, "exactly one restart");
		assert.ok(spawns[0].args.includes("--no-extensions"), spawns[0].args.join(" "));
		assert.ok(!spawns[1].args.includes("--no-extensions"), `the restart loads every extension: ${spawns[1].args.join(" ")}`);
		assert.ok(!spawns[1].args.some((a) => a.startsWith("builtin:")), `no built-in name on the restart: ${spawns[1].args.join(" ")}`);
		assert.equal(state.status, "completed", state.error);
		assert.equal(state.output, "second try");
		assert.equal(state.limit, undefined, "an unknown built-in is not a model limit");
		assert.equal(globalThis[FLAG]?.fullLoad, true, "later children skip the reduced list");
	});
});

test("a child stopped by a parent abort or a timeout is not restarted", async () => {
	await withCleanFlag(async () => {
		const fx = fixture();
		const ac = new AbortController();
		const { spawnFn, spawns } = fakePi((rec) => {
			rec.stderr(`${UNKNOWN}\n`);
			ac.abort();
		});
		const state = await runChild(spec(fx), createChildState(spec(fx)), 4, ac.signal, () => {}, opts(fx, spawnFn));
		assert.equal(spawns.length, 1, "an aborted child is not restarted");
		assert.equal(state.status, "cancelled");
	});

	await withCleanFlag(async () => {
		const fx = fixture();
		let clock = 1_000;
		const timers = [];
		const { spawnFn, spawns } = fakePi((rec) => rec.stderr(`${UNKNOWN}\n`));
		const shortSpec = { ...spec(fx), timeoutMs: 30_000 };
		const done = runChild(shortSpec, createChildState(shortSpec), 4, undefined, () => {}, opts(fx, spawnFn, {
			now: () => clock,
			setTimer: (fn, ms) => {
				const h = { fn, ms, at: clock + ms };
				timers.push(h);
				return h;
			},
			clearTimer: (h) => {
				const i = timers.indexOf(h);
				if (i >= 0) timers.splice(i, 1);
			},
		}));
		while (spawns.length === 0) await new Promise((r) => setTimeout(r, 5));
		clock += 31_000;
		for (const h of [...timers]) if (h.at <= clock) h.fn();
		const state = await done;
		assert.equal(spawns.length, 1, "a timed-out child is not restarted");
		assert.match(String(state.error ?? ""), /timed out/);
	});
});

test("no restart when the failing attempt had activity, used the full list, or its stderr is unreadable", async () => {
	// 1. a tool call ran before the failure: the child was not stopped at startup.
	await withCleanFlag(async () => {
		const fx = fixture();
		const { spawnFn, spawns } = fakePi((rec) => {
			rec.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: {} });
			rec.stderr(`${UNKNOWN}\n`);
			rec.exitNow(1);
		});
		const state = await runChild(spec(fx), createChildState(spec(fx)), 4, undefined, () => {}, opts(fx, spawnFn));
		assert.equal(spawns.length, 1, "activity means the child started: no restart");
		assert.equal(state.status, "error");
	});

	// 2. the attempt already loaded everything: a restart would loop on the same error.
	await withCleanFlag(async () => {
		const fx = fixture();
		const { spawnFn, spawns } = fakePi((rec) => {
			rec.stderr(`${UNKNOWN}\n`);
			rec.exitNow(1);
		});
		const full = { ...spec(fx) };
		const state = await runChild(full, createChildState(full), 4, undefined, () => {}, opts(fx, spawnFn, {
			codegraphOpts: { agentDir: fx.agentDir, cwd: fx.cwd, homeDir: fx.root, pathDirs: [], log: () => {}, baseEnv: { ...fx.env, XIEGENT_CHILD_EXTENSIONS: "off" } },
		}));
		assert.equal(spawns.length, 1, "a full-list attempt is never restarted");
		assert.ok(!spawns[0].args.includes("--no-extensions"), spawns[0].args.join(" "));
		assert.equal(state.status, "error");
		assert.match(String(state.error), /Unknown built-in extension/);
	});

	// 3. stderr over the limit is dropped (undefined): not classified.
	await withCleanFlag(async () => {
		const fx = fixture();
		const { spawnFn, spawns } = fakePi((rec) => {
			rec.stderr(`${UNKNOWN}\n${"x".repeat(1_000_001)}`);
			rec.exitNow(1);
		});
		const state = await runChild(spec(fx), createChildState(spec(fx)), 4, undefined, () => {}, opts(fx, spawnFn));
		assert.equal(spawns.length, 1, "unreadable stderr is not classified");
		assert.equal(state.status, "error");
	});
});

test("a second failure on the same built-in name is reported as it is: no third try, no limit", async () => {
	await withCleanFlag(async () => {
		const fx = fixture();
		const { spawnFn, spawns } = fakePi((rec) => {
			rec.stderr(`${UNKNOWN}\n`);
			rec.exitNow(1);
		});
		const state = await runChild(spec(fx), createChildState(spec(fx)), 4, undefined, () => {}, opts(fx, spawnFn));
		assert.equal(spawns.length, 2, "one restart, never a third attempt");
		assert.equal(state.status, "error");
		assert.match(String(state.error), /Unknown built-in extension/);
		assert.equal(state.limit, undefined);
	});
});

test("the restart is not a retry: a panel child with retries 0 still gets it", async () => {
	await withCleanFlag(async () => {
		const fx = fixture();
		const { spawnFn, spawns } = fakePi(firstDiesThenAnswers());
		const panelSpec = { ...spec(fx), retries: 0 };
		const state = await createRetrier({ runChild, rests: new Map(), maskModel: (m) => m }).runWithRetry(panelSpec, createChildState(panelSpec), 4, 0, undefined, () => {}, opts(fx, spawnFn));
		assert.equal(spawns.length, 2, "retries 0 does not block the full-load restart");
		assert.equal(state.status, "completed", state.error);
		assert.equal(state.failures, 0, "the restart is not counted as a retry");
	});
});

test("the restarted task never shows the startup failure as its result", async () => {
	await withCleanFlag(async () => {
		const fx = fixture();
		const { spawnFn } = fakePi(firstDiesThenAnswers());
		const state = createChildState(spec(fx));
		const seen = [];
		await runChild(spec(fx), state, 4, undefined, () => seen.push([state.status, state.endedAt]), opts(fx, spawnFn));
		assert.equal(state.status, "completed", state.error);
		assert.ok(!seen.some(([status]) => status === "error"), `a subscriber must not see the startup failure: ${JSON.stringify(seen)}`);
	});
});

test("a follow-up failing on the same stderr is not restarted: runChild has already returned", async () => {
	await withCleanFlag(async () => {
		const fx = fixture();
		let prompts = 0;
		const { spawnFn, spawns } = fakePi((rec) => {
			prompts++;
			if (prompts === 1) rec.answer("first");
			else {
				rec.stderr(`${UNKNOWN}\n`);
				rec.exitNow(1);
			}
		});
		let session;
		const state = await runChild(spec(fx), createChildState(spec(fx)), 4, undefined, () => {}, opts(fx, spawnFn, { keepAliveMs: 60_000, onSession: (s) => { session = s; } }));
		assert.equal(state.status, "completed", state.error);
		const after = await session.followUp("again");
		assert.equal(spawns.length, 1, "a follow-up cannot restart; runChild is gone");
		assert.equal(after.status, "error");
		assert.match(String(after.error), /Unknown built-in extension/);
	});
});

test("a close or abort in the gap before the restart releases the slot and closes the session", async () => {
	await withCleanFlag(async () => {
		const fx = fixture();
		let session;
		const { spawnFn, spawns } = fakePi((rec) => {
			rec.stderr(`${UNKNOWN}\n`);
			rec.exitNow(1);
		});
		// The lead closes the task from onRunEnd: that runs before runChild decides to restart.
		const raceSpec = spec(fx);
		const state = await runChild(raceSpec, createChildState(raceSpec), 1, undefined, () => {}, opts(fx, spawnFn, {
			keepAliveMs: 60_000,
			onSession: (s) => { session = s; },
			onRunEnd: () => { try { session?.close("closed by the lead"); } catch { /* ignore */ } },
		}));
		assert.equal(spawns.length, 1, "no restart after the session closed");
		assert.equal(state.status, "cancelled");
		assert.equal(session.alive, false, "the session must be closed, not left running");
		assert.equal(fs.existsSync(state.mailbox), false, "the tmpDir of the closed task must be removed");
		// maxConcurrent 1: a leaked slot would block this second task forever (the flag is already armed, so
		// this child loads every extension and just answers).
		const second = spec(fx);
		const ok = await runChild(second, createChildState(second), 1, undefined, () => {}, opts(fx, fakePi((rec) => rec.answer("next task")).spawnFn));
		assert.equal(ok.status, "completed", `the slot must be released: ${ok.error}`);
	});
});

test("the full-load flag is shared between module copies (child-extensions.ts ?copy=)", async () => {
	await withCleanFlag(async () => {
		const href = new URL("../extensions/xiegent-task/child-extensions.ts", import.meta.url).href;
		const copy = await import(`${href}?copy=fallback`);
		assert.notEqual(copy.childExtensionArgs, childExtensionArgs, "a separate module instance");
		assert.notEqual(copy.childFullLoad, childFullLoad, "a separate module instance");
		const fx = fixture();
		const common = { model: "anthropic/x", cwd: fx.cwd, agentDir: fx.agentDir, env: fx.env, selfRoot: fx.selfRoot, builtins: new Set(["mcp"]) };
		assert.equal(childExtensionArgs(common)[0], "--no-extensions");
		copy.armChildFullLoad();
		assert.equal(copy.childFullLoad(), true);
		assert.deepEqual(childExtensionArgs(common), [], "the other copy sees the flag and loads everything");
		assert.deepEqual(copy.childExtensionArgs(common), []);
	});
});

/** A pi package whose dist/extensions/index.js lists `names`, laid out like the managed install. */
function fakePiPackage(names) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-fake-pi-")));
	const pkg = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
	fs.mkdirSync(path.join(pkg, "dist", "extensions"), { recursive: true });
	fs.mkdirSync(path.join(pkg, "dist", "bundle"), { recursive: true });
	fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.5.0" }));
	fs.writeFileSync(path.join(pkg, "dist", "extensions", "index.js"), names.map((n) => `export const e = { name: "${n}", builtin: true };`).join("\n"));
	const cli = path.join(pkg, "dist", "bundle", "cli.js");
	fs.writeFileSync(cli, "");
	return { root, cli };
}

test("a built-in the fake pi package has and BUILTINS does not is passed as -e builtin:<name>, after the known order", () => {
	const { cli } = fakePiPackage(["mcp", "codemode", "tool-search", "newthing", "aaa"]);
	const fx = fixture();
	const known = runningPiBuiltins(cli);
	assert.ok(known?.has("newthing"), "the name comes from the pi package, not from a hand-made set");
	const args = childExtensionArgs({ model: "anthropic/x", cwd: fx.cwd, agentDir: fx.agentDir, env: fx.env, selfRoot: fx.selfRoot, builtins: known });
	const builtins = args.flatMap((a) => (a.startsWith("builtin:") ? [a.slice("builtin:".length)] : []));
	assert.deepEqual(builtins, ["mcp", "codemode", "tool-search", "aaa", "newthing"], args.join(" "));
});

test("every built-in name of the running pi is passed, not only the ones BUILTINS lists", () => {
	const fx = fixture(new Set(["mcp", "codemode", "tool-search", "llama.cpp", "newthing", "aaa"]));
	const builtins = fx.args.flatMap((a) => (a.startsWith("builtin:") ? [a.slice("builtin:".length)] : []));
	assert.deepEqual(builtins, ["mcp", "codemode", "tool-search", "llama.cpp", "aaa", "newthing"], fx.args.join(" "));
});

test("runningPiBuiltins reads mcp, codemode and tool-search from the installed pi package", () => {
	const pkgDir = path.join(REPO_ROOT, "node_modules", "@earendil-works", "pi-coding-agent");
	assert.ok(fs.existsSync(path.join(pkgDir, "package.json")), `the real pi package must be installed: ${pkgDir}`);
	const known = runningPiBuiltins(path.join(pkgDir, "dist", "bundle", "cli.js"));
	assert.ok(known, "the installed pi package lists its built-ins");
	for (const name of ["mcp", "codemode", "tool-search"]) assert.ok(known.has(name), `${name} must be read from the installed pi: ${[...known].join(",")}`);
});
