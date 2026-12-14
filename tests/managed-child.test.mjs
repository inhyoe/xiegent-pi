// Managed-child opt-in IPC terminal contract (extensions/xiegent-task/managed-child.ts, child-run.ts,
// retry.ts, account-hooks.ts): only pi children selected by globalThis[ACCOUNT_HOOKS_KEY].managesRetry(model)
// open a Node IPC channel, exchange {version:1,type:'prepare'|'ready',runId} before each prompt, and
// report {version:1,runId,retryable:false,reason} before non-retryable failures. Managed failures (including
// missing/late ready, lost terminal, forged stdout, invalid channel) must never fall through to retries or
// model fallback, while unmanaged children keep their existing behavior.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ACCOUNT_HOOKS_KEY, managesRetry } from "../extensions/xiegent-task/account-hooks.ts";
import { createChildState, runChild } from "../extensions/xiegent-task/child-run.ts";
import { createRetrier } from "../extensions/xiegent-task/retry.ts";

const PROBE_EXT = fileURLToPath(new URL("./fixtures/synthetic-managed-ext.ts", import.meta.url));
const LOCAL_PI_CLI = fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", import.meta.url));

async function withHooks(hooks, fn) {
	const had = Object.prototype.hasOwnProperty.call(globalThis, ACCOUNT_HOOKS_KEY);
	const prev = globalThis[ACCOUNT_HOOKS_KEY];
	if (hooks === undefined) delete globalThis[ACCOUNT_HOOKS_KEY];
	else globalThis[ACCOUNT_HOOKS_KEY] = hooks;
	try {
		return await fn();
	} finally {
		if (had) globalThis[ACCOUNT_HOOKS_KEY] = prev;
		else delete globalThis[ACCOUNT_HOOKS_KEY];
	}
}

function makeFixture() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg managed child ")));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "work");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [], extensions: [] }));
	const env = {
		// Do not inherit provider credentials, config paths, or Node preload options.
		...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, APPDATA: root, LOCALAPPDATA: root } : {}),
		HOME: root,
		USERPROFILE: root,
		TMPDIR: root,
		TEMP: root,
		TMP: root,
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		PI_TELEMETRY: "0",
		XIEGENT_DOCS_MCP: "off",
		XIEGENT_CODEGRAPH: "off",
		XIEGENT_CSEARCH: "off",
		XIEGENT_CHILD_EXTENSIONS: "off",
	};
	return {
		root,
		agentDir,
		cwd,
		env,
		cleanup: () => {
			try {
				fs.rmSync(root, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		},
	};
}

function createStream() {
	const em = new EventEmitter();
	em.push = (chunk) => queueMicrotask(() => em.emit("data", String(chunk)));
	em.end = () => queueMicrotask(() => em.emit("end"));
	return em;
}

/**
 * Fake pi child process with optional Node IPC support (enabled when spawn options include "ipc").
 * Records spawn options, stdin commands, and IPC messages sent by the parent.
 */
function createFakePi(handlers = {}) {
	const spawns = [];
	const spawnFn = (command, args, spawnOpts = {}) => {
		const hasIpc = Array.isArray(spawnOpts.stdio) && spawnOpts.stdio.includes("ipc");
		const rec = {
			command,
			args: [...args],
			spawnOpts: { ...spawnOpts },
			hasIpc,
			prompts: [],
			commands: [],
			prepares: [],
			killedSignals: [],
			stdout: createStream(),
			stderrStream: createStream(),
			emitStdout: (obj) => {
				if (proc.exitCode !== null) return;
				rec.stdout.push(JSON.stringify(obj) + "\n");
			},
			emitRawStdout: (line) => {
				if (proc.exitCode !== null) return;
				rec.stdout.push(line);
			},
			emitStderr: (text) => {
				if (proc.exitCode !== null) return;
				rec.stderrStream.push(text);
			},
			sendIpc: (msg) => {
				queueMicrotask(() => proc.emit("message", msg));
			},
			disconnectIpc: () => {
				proc.connected = false;
				queueMicrotask(() => proc.emit("disconnect"));
			},
			answer: (text = "ok", model = "m", provider = "p") => {
				const message = {
					role: "assistant",
					content: [{ type: "text", text }],
					stopReason: "stop",
					provider,
					model,
					usage: { input: 1, output: 1 },
				};
				rec.emitStdout({ type: "response", command: "prompt", success: true });
				rec.emitStdout({ type: "turn_start" });
				rec.emitStdout({ type: "message_end", message });
				rec.emitStdout({ type: "agent_settled" });
			},
			failAnswer: (errorMessage, model = "m", provider = "p") => {
				const message = {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage,
					provider,
					model,
					usage: { input: 1, output: 0 },
				};
				rec.emitStdout({ type: "response", command: "prompt", success: true });
				rec.emitStdout({ type: "turn_start" });
				rec.emitStdout({ type: "message_end", message });
				rec.emitStdout({ type: "agent_settled" });
			},
			exitNow: (code = 0) => {
				if (proc.exitCode !== null) return;
				proc.exitCode = code;
				if (proc.connected) {
					proc.connected = false;
					queueMicrotask(() => proc.emit("disconnect"));
				}
				rec.stdout.end();
				rec.stderrStream.end();
				queueMicrotask(() => {
					proc.emit("exit", code);
					proc.emit("close", code);
				});
			},
		};

		const proc = new EventEmitter();
		proc.pid = 80_000 + spawns.length;
		proc.exitCode = null;
		proc.stdout = rec.stdout;
		proc.stderr = rec.stderrStream;
		proc.connected = hasIpc && handlers.channelBroken !== true;

		if (hasIpc && handlers.noSendFn !== true) {
			proc.send = (msg, cb) => {
				rec.prepares.push(msg);
				if (handlers.rejectSend === true) {
					if (typeof cb === "function") queueMicrotask(() => cb(new Error("IPC send rejected")));
					return false;
				}
				if (typeof cb === "function") queueMicrotask(() => cb(null));
				queueMicrotask(() => handlers.onPrepare?.(rec, msg, proc));
				return true;
			};
		}

		const stdin = new EventEmitter();
		stdin.destroyed = false;
		stdin.writableEnded = false;
		let buf = "";
		stdin.write = (chunk) => {
			if (stdin.destroyed || stdin.writableEnded) return false;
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
				rec.commands.push(cmd);
				if (cmd.type === "prompt") {
					rec.prompts.push(cmd);
					queueMicrotask(() => handlers.onPrompt?.(rec, cmd, proc));
				}
			}
			return true;
		};
		stdin.end = () => {
			stdin.writableEnded = true;
		};
		proc.stdin = stdin;
		proc.kill = (sig = "SIGTERM") => {
			rec.killedSignals.push(sig);
			if (sig === "SIGTERM" || sig === "SIGKILL") rec.exitNow(sig === "SIGKILL" ? 137 : 143);
			return true;
		};

		rec.proc = proc;
		spawns.push(rec);
		queueMicrotask(() => handlers.onSpawn?.(rec, proc));
		return proc;
	};
	return { spawnFn, spawns };
}

const makeSpec = (fx, over = {}) => ({
	label: "probe",
	target: "agent:explore",
	prompt: "hello",
	systemPrompt: "sys",
	tools: ["read"],
	cwd: fx.cwd,
	timeoutMs: 10_000,
	model: "synth/test-model",
	...over,
});

const makeOpts = (fx, spawnFn, extra = {}) => ({
	spawnFn,
	killFn: () => {},
	execFileFn: () => ({}),
	codegraphOpts: { agentDir: fx.agentDir, cwd: fx.cwd, homeDir: fx.root, pathDirs: [], log: () => {}, baseEnv: fx.env },
	...extra,
});

test("managesRetry hook returns false when absent, non-boolean, throwing, or empty model; agy models are never managed", async () => {
	await withHooks(undefined, () => {
		assert.equal(managesRetry("synth/test-model"), false);
		assert.equal(managesRetry(undefined), false);
	});
	await withHooks({ managesRetry: () => "yes" }, () => {
		assert.equal(managesRetry("synth/test-model"), false);
	});
	await withHooks({ managesRetry: () => { throw new Error("boom"); } }, () => {
		assert.equal(managesRetry("synth/test-model"), false);
	});
	await withHooks({ managesRetry: (m) => m === "synth/managed" }, () => {
		assert.equal(managesRetry("synth/managed"), true);
		assert.equal(managesRetry("synth/other"), false);
		assert.equal(managesRetry(""), false);
	});
	const fx = makeFixture();
	try {
		await withHooks({ managesRetry: () => true }, async () => {
			const { spawnFn, spawns } = createFakePi({
				onPrompt: (rec) => rec.answer("agy-skipped"),
			});
			const spec = makeSpec(fx, { model: "agy/some-model" });
			const state = await runChild(spec, createChildState(spec), 4, undefined, () => {}, makeOpts(fx, spawnFn));
			assert.equal(spawns.length, 1);
			assert.deepEqual(spawns[0].spawnOpts.stdio, ["pipe", "pipe", "pipe"], "agy model must not open managed IPC");
			assert.equal(state.status, "completed");
		});
	} finally {
		fx.cleanup();
	}
});

test("normal unmanaged positive control: no IPC, limit falls back through table to next candidate", async () => {
	const fx = makeFixture();
	try {
		await withHooks({ managesRetry: () => false }, async () => {
			const { spawnFn, spawns } = createFakePi({
				onPrompt: (rec) => {
					if (spawns.length === 1) rec.failAnswer("429 Rate limit reached for your account");
					else rec.answer("fallback ok");
				},
			});
			const spec = makeSpec(fx, {
				model: "synth/primary",
				fallback: ["synth/secondary"],
				limitRoute: {
					role: "explore",
					candidates: [
						{ model: "synth/primary", company: "c1" },
						{ model: "synth/secondary", company: "c2" },
					],
				},
			});
			const rests = new Map();
			const retrier = createRetrier({ runChild, rests, maskModel: (m) => m });
			const state = await retrier.runWithRetry(spec, createChildState(spec), 4, 2, undefined, () => {}, makeOpts(fx, spawnFn));

			assert.equal(spawns.length, 2, "unmanaged child must fall back to next candidate on limit");
			assert.deepEqual(spawns[0].spawnOpts.stdio, ["pipe", "pipe", "pipe"], "unmanaged child opens no IPC channel");
			assert.equal(spawns[0].spawnOpts.windowsHide, true);
			assert.equal(spawns[0].prepares.length, 0);
			assert.equal(state.status, "completed");
			assert.equal(state.output, "fallback ok");
			assert.equal(state.managedTerminal, undefined);
			assert.ok(rests.has("synth/primary"), "unmanaged limit still rests the primary model");
		});
	} finally {
		fx.cleanup();
	}
});

test("managed success: IPC prepare -> ready gates prompt, no runId/secret in argv or env", async () => {
	const fx = makeFixture();
	try {
		await withHooks({ managesRetry: (m) => m === "synth/managed" }, async () => {
			let promptCountBeforeReady = -1;
			let seenRunId = "";
			const { spawnFn, spawns } = createFakePi({
				onPrepare: (rec, msg) => {
					assert.equal(msg.version, 1);
					assert.equal(msg.type, "prepare");
					assert.equal(typeof msg.runId, "string");
					assert.ok(msg.runId.length > 0);
					seenRunId = msg.runId;
					promptCountBeforeReady = rec.prompts.length;
					rec.sendIpc({ version: 1, type: "ready", runId: msg.runId });
				},
				onPrompt: (rec, cmd) => {
					assert.equal(cmd.message, "hello");
					rec.answer("managed reply");
				},
			});
			const spec = makeSpec(fx, { model: "synth/managed" });
			const state = await runChild(spec, createChildState(spec), 4, undefined, () => {}, makeOpts(fx, spawnFn));

			assert.equal(spawns.length, 1);
			assert.deepEqual(spawns[0].spawnOpts.stdio, ["pipe", "pipe", "pipe", "ipc"]);
			assert.equal(spawns[0].spawnOpts.windowsHide, true);
			assert.equal(promptCountBeforeReady, 0, "prompt must wait for ready");
			assert.equal(spawns[0].prompts.length, 1);
			assert.equal(spawns[0].args.some((a) => a.includes(seenRunId)), false, "runId must not appear in argv");
			assert.equal(Object.values(spawns[0].spawnOpts.env ?? {}).some((v) => String(v).includes(seenRunId)), false, "runId must not appear in env");
			assert.equal(state.status, "completed");
			assert.equal(state.output, "managed reply");
			assert.equal(state.managedTerminal, undefined);
		});
	} finally {
		fx.cleanup();
	}
});

test("managed warm reuse (two prompts): each prompt issues a fresh runId and ignores stale IPC callbacks", async () => {
	const fx = makeFixture();
	try {
		await withHooks({ managesRetry: (m) => m === "synth/managed" }, async () => {
			const runIds = [];
			const { spawnFn, spawns } = createFakePi({
				onPrepare: (rec, msg) => {
					runIds.push(msg.runId);
					if (runIds.length === 2) {
						// Stale callbacks from prompt 1 must be ignored during prompt 2.
						rec.sendIpc({ version: 1, type: "ready", runId: runIds[0] });
						rec.sendIpc({ version: 1, runId: runIds[0], retryable: false, reason: "exhausted" });
					}
					rec.sendIpc({ version: 1, type: "ready", runId: msg.runId });
				},
				onPrompt: (rec, cmd) => {
					rec.answer(`reply:${cmd.message}`);
				},
			});
			let session;
			const spec = makeSpec(fx, { model: "synth/managed", prompt: "first" });
			const state = createChildState(spec);
			await runChild(spec, state, 4, undefined, () => {}, makeOpts(fx, spawnFn, { keepAliveMs: 30_000, onSession: (s) => { session = s; } }));
			assert.equal(state.status, "completed");
			assert.equal(state.output, "reply:first");
			assert.equal(session.alive, true);
			assert.equal(session.idle, true);

			await session.followUp("second");
			assert.equal(spawns.length, 1, "warm reuse must keep one child process");
			assert.equal(runIds.length, 2);
			assert.notEqual(runIds[0], runIds[1], "each prompt must receive a unique runId");
			assert.equal(spawns[0].prompts.length, 2);
			assert.equal(state.status, "completed");
			assert.equal(state.output, "reply:second");
			assert.equal(state.managedTerminal, undefined);
			session.close();
		});
	} finally {
		fx.cleanup();
	}
});

test("managed limit with table fallback: explicit IPC terminal stops with spawn count 1 and no next candidate", async () => {
	const fx = makeFixture();
	try {
		await withHooks({ managesRetry: (m) => m === "synth/managed" }, async () => {
			for (const reason of ["exhausted", "scope_unknown", "unsafe_resume", "identity_unknown"]) {
				let currentRunId = "";
				const { spawnFn, spawns } = createFakePi({
					onPrepare: (rec, msg) => {
						currentRunId = msg.runId;
						rec.sendIpc({ version: 1, type: "ready", runId: msg.runId });
					},
					onPrompt: (rec) => {
						rec.sendIpc({ version: 1, runId: currentRunId, retryable: false, reason });
						rec.failAnswer("429 Rate limit reached for your account (generation_stopped)");
					},
				});
				const spec = makeSpec(fx, {
					model: "synth/managed",
					fallback: ["synth/fallback-a", "synth/fallback-b"],
					limitRoute: {
						role: "backend",
						candidates: [
							{ model: "synth/managed", company: "c1" },
							{ model: "synth/next-candidate", company: "c2" },
						],
						fallback: [{ model: "synth/table-fallback", company: "c3" }],
					},
				});
				const rests = new Map();
				const notes = [];
				const retrier = createRetrier({ runChild, rests, maskModel: (m) => m, note: (l) => notes.push(l) });
				const state = await retrier.runWithRetry(spec, createChildState(spec), 4, 3, undefined, () => {}, makeOpts(fx, spawnFn));

				assert.equal(spawns.length, 1, `reason=${reason}: spawn count must be 1`);
				assert.equal(state.status, "error");
				assert.equal(state.failures, 0);
				assert.equal(rests.size, 0, "managed terminal must not pollute parent rests");
				assert.equal(notes.length, 0, "managed terminal must not invoke limitRoute handover");
				assert.deepEqual(state.managedTerminal, {
					version: 1,
					runId: currentRunId,
					retryable: false,
					reason,
					confirmed: true,
				});
			}
		});
	} finally {
		fx.cleanup();
	}
});

test("missing ready and late ready fail without prompt, hang, or fallback retry", async () => {
	const fx = makeFixture();
	try {
		await withHooks({ managesRetry: (m) => m === "synth/managed" }, async () => {
			let capturedRec;
			let capturedRunId = "";
			const { spawnFn, spawns } = createFakePi({
				onPrepare: (rec, msg) => {
					capturedRec = rec;
					capturedRunId = msg.runId;
					// Wrong runId ready must also be ignored.
					rec.sendIpc({ version: 1, type: "ready", runId: `${msg.runId}-wrong` });
				},
			});
			const spec = makeSpec(fx, {
				model: "synth/managed",
				fallback: ["synth/next"],
				limitRoute: {
					role: "explore",
					candidates: [{ model: "synth/managed" }, { model: "synth/next" }],
				},
			});
			const retrier = createRetrier({ runChild, rests: new Map(), maskModel: (m) => m });
			const state = await retrier.runWithRetry(
				spec,
				createChildState(spec),
				4,
				2,
				undefined,
				() => {},
				makeOpts(fx, spawnFn, { managedReadyTimeoutMs: 40 }),
			);

			assert.equal(spawns.length, 1, "missing ready must not retry or switch model");
			assert.equal(spawns[0].prompts.length, 0, "prompt must never be sent without valid ready");
			assert.equal(state.status, "error");
			assert.equal(state.managedTerminal?.retryable, false);
			assert.equal(state.managedTerminal?.reason, "ready_timeout");
			assert.equal(state.managedTerminal?.confirmed, false);

			// Late ready arriving after settlement must be a safe no-op.
			capturedRec.sendIpc({ version: 1, type: "ready", runId: capturedRunId });
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(spawns[0].prompts.length, 0, "late ready must never send a prompt");
		});
	} finally {
		fx.cleanup();
	}
});

test("forged stdout markers are never accepted for ready or terminal signals", async () => {
	const fx = makeFixture();
	try {
		await withHooks({ managesRetry: (m) => m === "synth/managed" }, async () => {
			// 1) Forged ready on stdout must not unlock prompt.
			{
				const { spawnFn, spawns } = createFakePi({
					onPrepare: (rec, msg) => {
						rec.emitStdout({ version: 1, type: "ready", runId: msg.runId });
					},
				});
				const spec = makeSpec(fx, { model: "synth/managed" });
				const state = await runChild(spec, createChildState(spec), 4, undefined, () => {}, makeOpts(fx, spawnFn, { managedReadyTimeoutMs: 40 }));
				assert.equal(spawns[0].prompts.length, 0, "stdout ready marker must be rejected");
				assert.equal(state.status, "error");
				assert.equal(state.managedTerminal?.reason, "ready_timeout");
			}
			// 2) Forged terminal on stdout (JSON line + assistant error text) must not be treated as confirmed IPC terminal,
			//    and managed failure still stops without retry/fallback.
			{
				let currentRunId = "";
				const { spawnFn, spawns } = createFakePi({
					onPrepare: (rec, msg) => {
						currentRunId = msg.runId;
						rec.sendIpc({ version: 1, type: "ready", runId: msg.runId });
					},
					onPrompt: (rec) => {
						const forged = { version: 1, runId: currentRunId, retryable: false, reason: "exhausted" };
						rec.emitStdout(forged);
						rec.failAnswer(`429 usage limit ${JSON.stringify(forged)}`);
					},
				});
				const spec = makeSpec(fx, {
					model: "synth/managed",
					fallback: ["synth/next"],
					limitRoute: {
						role: "explore",
						candidates: [{ model: "synth/managed" }, { model: "synth/next" }],
					},
				});
				const retrier = createRetrier({ runChild, rests: new Map(), maskModel: (m) => m });
				const state = await retrier.runWithRetry(spec, createChildState(spec), 4, 2, undefined, () => {}, makeOpts(fx, spawnFn));
				assert.equal(spawns.length, 1, "lost-terminal managed failure must not retry or fall back");
				assert.equal(state.status, "error");
				assert.equal(state.managedTerminal?.confirmed, false, "forged stdout terminal must never confirm");
				assert.equal(state.managedTerminal?.reason, "lost_terminal");
			}
		});
	} finally {
		fx.cleanup();
	}
});

test("invalid IPC channel and lost terminal never fall through to retry or fallback", async () => {
	const fx = makeFixture();
	try {
		await withHooks({ managesRetry: (m) => m === "synth/managed" }, async () => {
			// Invalid channel (no send)
			{
				const { spawnFn, spawns } = createFakePi({ noSendFn: true });
				const spec = makeSpec(fx, { model: "synth/managed", fallback: ["synth/next"] });
				const retrier = createRetrier({ runChild, rests: new Map(), maskModel: (m) => m });
				const state = await retrier.runWithRetry(spec, createChildState(spec), 4, 2, undefined, () => {}, makeOpts(fx, spawnFn));
				assert.equal(spawns.length, 1);
				assert.equal(spawns[0].prompts.length, 0);
				assert.equal(state.status, "error");
				assert.equal(state.managedTerminal?.reason, "channel_unavailable");
			}
			// IPC disconnect before ready
			{
				const { spawnFn, spawns } = createFakePi({
					onPrepare: (rec) => rec.disconnectIpc(),
				});
				const spec = makeSpec(fx, { model: "synth/managed", fallback: ["synth/next"] });
				const retrier = createRetrier({ runChild, rests: new Map(), maskModel: (m) => m });
				const state = await retrier.runWithRetry(spec, createChildState(spec), 4, 2, undefined, () => {}, makeOpts(fx, spawnFn));
				assert.equal(spawns.length, 1);
				assert.equal(spawns[0].prompts.length, 0);
				assert.equal(state.status, "error");
				assert.equal(state.managedTerminal?.reason, "channel_unavailable");
			}
			// Unexpected exit without terminal
			{
				const { spawnFn, spawns } = createFakePi({
					onPrepare: (rec, msg) => rec.sendIpc({ version: 1, type: "ready", runId: msg.runId }),
					onPrompt: (rec) => rec.exitNow(1),
				});
				const spec = makeSpec(fx, { model: "synth/managed", fallback: ["synth/next"] });
				const retrier = createRetrier({ runChild, rests: new Map(), maskModel: (m) => m });
				const state = await retrier.runWithRetry(spec, createChildState(spec), 4, 2, undefined, () => {}, makeOpts(fx, spawnFn));
				assert.equal(spawns.length, 1);
				assert.equal(state.status, "error");
				assert.equal(state.managedTerminal?.reason, "lost_terminal");
			}
		});
	} finally {
		fx.cleanup();
	}
});

test("managed stdout cannot finish before ready, after disconnect or after an incomplete turn", async (t) => {
	const fx = makeFixture();
	t.after(fx.cleanup);
	await withHooks({ managesRetry: () => true }, async () => {
		for (const mode of ["before", "disconnect", "incomplete", "terminal"]) {
			const { spawnFn, spawns } = createFakePi({
				onPrepare(rec, { runId }) {
					if (mode === "before") {
						rec.sendIpc({ version: 1, type: "ready", runId, retryable: false, reason: "exhausted" });
						rec.answer("stale success");
						rec.exitNow(0);
					} else rec.sendIpc({ version: 1, type: "ready", runId });
				},
				onPrompt(rec) {
					if (mode === "terminal") {
						rec.sendIpc({ version: 1, runId: rec.prepares[0].runId, retryable: false, reason: "exhausted" });
					} else if (mode === "incomplete") {
						rec.emitStdout({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "unfinished" }] } });
						rec.exitNow(0);
					} else {
						rec.disconnectIpc();
						rec.answer("stale success");
					}
				},
			});
			const spec = makeSpec(fx, { fallback: ["other/m"] });
			const retrier = createRetrier({ runChild, rests: new Map(), maskModel: (m) => m });
			const state = await retrier.runWithRetry(spec, createChildState(spec), 2, 2, undefined, () => {}, makeOpts(fx, spawnFn));
			assert.equal(spawns.length, 1, mode);
			assert.equal(spawns[0].prompts.length, mode === "before" ? 0 : 1, mode);
			assert.equal(state.status, "error", mode);
			assert.equal(state.managedTerminal?.retryable, false);
			assert.equal(state.managedTerminal?.confirmed, mode === "terminal");
			assert.doesNotMatch(state.output, /stale success/);
		}
	});
});

test("managed initial and warm steering wait for each ready and flush once in order", async (t) => {
	const fx = makeFixture();
	t.after(fx.cleanup);
	await withHooks({ managesRetry: () => true }, async () => {
		let session;
		const { spawnFn, spawns } = createFakePi({
			onPrepare(rec, msg) {
				assert.equal(session.steer("during"), true);
				const ready = { version: 1, type: "ready", runId: msg.runId };
				rec.sendIpc(ready);
				rec.sendIpc(ready);
			},
			onPrompt: (rec) => rec.answer(),
		});
		const spec = makeSpec(fx);
		await runChild(spec, createChildState(spec), 1, undefined, () => {}, makeOpts(fx, spawnFn, {
			keepAliveMs: 10000,
			onSession(s) { session = s; assert.equal(s.steer("first"), true); },
		}));
		const pending = session.followUp("warm");
		assert.equal(session.steer("second"), true);
		await pending;
		assert.deepEqual(spawns[0].commands.map(({ type, message }) => [type, message]), [
			["prompt", "hello"], ["steer", "first"], ["steer", "during"],
			["prompt", "warm"], ["steer", "second"], ["steer", "during"],
		]);
		session.close();
	});
});

test("cancel while awaiting ready aborts cleanly and blocks later ready from sending prompt", async () => {
	const fx = makeFixture();
	try {
		await withHooks({ managesRetry: (m) => m === "synth/managed" }, async () => {
			const ac = new AbortController();
			let savedRec;
			let savedRunId = "";
			const { spawnFn, spawns } = createFakePi({
				onPrepare: (rec, msg) => {
					savedRec = rec;
					savedRunId = msg.runId;
					ac.abort();
				},
			});
			const spec = makeSpec(fx, { model: "synth/managed", fallback: ["synth/next"] });
			const retrier = createRetrier({ runChild, rests: new Map(), maskModel: (m) => m });
			const state = await retrier.runWithRetry(spec, createChildState(spec), 4, 2, ac.signal, () => {}, makeOpts(fx, spawnFn));
			assert.equal(spawns.length, 1);
			assert.equal(spawns[0].prompts.length, 0);
			assert.equal(state.status, "cancelled");
			assert.equal(state.error, "aborted");

			savedRec.sendIpc({ version: 1, type: "ready", runId: savedRunId });
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(spawns[0].prompts.length, 0, "cancelled run must not accept late ready");
		});
	} finally {
		fx.cleanup();
	}
});

test("end-to-end isolated synthetic trial with the package-local pi CLI, runChild and createRetrier", async () => {
	assert.ok(fs.existsSync(LOCAL_PI_CLI), "package-local pi CLI is missing");
	const fx = makeFixture();
	const prevArgv1 = process.argv[1];
	try {
		fs.writeFileSync(path.join(fx.agentDir, "settings.json"), JSON.stringify({
			packages: [],
			extensions: [PROBE_EXT],
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
		}));
		const env = { ...fx.env, XIEGENT_CHILD_EXTENSIONS: "on" };
		process.argv[1] = LOCAL_PI_CLI;

		const runReal = async (prompt, overSpec = {}, extraOpts = {}) => {
			let spawnCount = 0;
			const spec = makeSpec(fx, {
				model: "synth-managed/probe-1",
				prompt,
				timeoutMs: 30_000,
				tools: ["read"],
				...overSpec,
			});
			const rests = new Map();
			const retrier = createRetrier({
				runChild: async (...args) => {
					spawnCount++;
					return runChild(...args);
				},
				rests,
				maskModel: (m) => m,
			});
			const state = await retrier.runWithRetry(spec, createChildState(spec), 2, 2, extraOpts.signal, () => {}, {
				codegraphOpts: { agentDir: fx.agentDir, cwd: fx.cwd, homeDir: fx.root, pathDirs: [], log: () => {}, baseEnv: env },
				...extraOpts.runOpts,
			});
			return { state, spawnCount, rests };
		};

		// 1) Managed success + warm reuse (two prompts on one real pi child process)
		await withHooks({ managesRetry: (m) => m === "synth-managed/probe-1" }, async () => {
			let session;
			try {
				const { state, spawnCount } = await runReal("SCENARIO:success-1", {}, {
					runOpts: { keepAliveMs: 30_000, onSession: (s) => { session = s; } },
				});
				assert.equal(spawnCount, 1);
				assert.equal(state.status, "completed", state.error);
				const m1 = /SYNTH_OK:1:([^\s]+)/.exec(state.output);
				assert.ok(m1 && m1[1] !== "unmanaged", `expected first managed runId: ${state.output}`);
				assert.equal(session.alive, true);
				assert.equal(session.idle, true);

				await session.followUp("SCENARIO:success-2");
				assert.equal(state.status, "completed", state.error);
				const m2 = /SYNTH_OK:2:([^\s]+)/.exec(state.output);
				assert.ok(m2 && m2[1] !== "unmanaged", `expected second managed runId: ${state.output}`);
				assert.notEqual(m1[1], m2[1], "second prompt must issue a distinct runId");
			} finally {
				session?.close();
			}
		});

		// 2) Managed exhausted with table fallback -> real pi sends IPC terminal + generation_stopped, spawnCount === 1
		await withHooks({ managesRetry: (m) => m === "synth-managed/probe-1" }, async () => {
			const { state, spawnCount, rests } = await runReal("SCENARIO:exhausted", {
				fallback: ["synth-managed/probe-fallback"],
				limitRoute: {
					role: "backend",
					candidates: [
						{ model: "synth-managed/probe-1", company: "c1" },
						{ model: "synth-managed/probe-fallback", company: "c2" },
					],
				},
			});
			assert.equal(spawnCount, 1, "real managed child exhaustion must not spawn a second child");
			assert.equal(state.status, "error");
			assert.equal(state.managedTerminal?.confirmed, true);
			assert.equal(state.managedTerminal?.reason, "exhausted");
			assert.equal(rests.size, 0);
		});

		// 3) Unmanaged positive control with real pi child -> no IPC, ordinary pi retry succeeds on transient network error
		await withHooks({ managesRetry: () => false }, async () => {
			const { state, spawnCount } = await runReal("SCENARIO:transient-retry");
			assert.equal(spawnCount, 1);
			assert.equal(state.status, "completed", state.error);
			assert.match(state.output, /SYNTH_TRANSIENT_RECOVERED/);
			assert.equal(state.managedTerminal, undefined);
		});
	} finally {
		process.argv[1] = prevArgv1;
		fx.cleanup();
	}
});
