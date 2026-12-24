// Managed-child opt-in IPC terminal contract (extensions/xiegent-task/managed-child.ts, child-run.ts,
// retry.ts, account-hooks.ts): only pi children selected by globalThis[ACCOUNT_HOOKS_KEY].managesRetry(model)
// open a Node IPC channel, exchange {version:1,type:'prepare'|'ready',runId} before each prompt, and
// report {version:1,runId,retryable:false,reason} before non-retryable failures. Only a confirmed identity
// failure or the parent's ready timeout may switch accounts, and only before the prompt.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ACCOUNT_HOOKS_KEY, managesRetry } from "../extensions/xiegent-task/account-hooks.ts";
import { createChildState, runChild } from "../extensions/xiegent-task/child-run.ts";
import { createRetrier, LIMIT_COOLDOWN_MS } from "../extensions/xiegent-task/retry.ts";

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

const accounts = ["synth-4/m", "synth/m", "synth-2/m"];
const refOf = (rec) => rec.args[rec.args.indexOf("--model") + 1];

async function managedChain(t, models, stops, {
	table = true, resume, steer, heads, rests = new Map(), unconfirmed, maskModel = (m) => m,
	fallback = models.slice(1), siblings = accounts, route, agy, advanceClock = false,
} = {}) {
	const fx = makeFixture();
	t.after(fx.cleanup);
	const ac = new AbortController();
	const notes = [];
	const agyPrompts = [];
	let now = 100;
	let session;
	const { spawnFn, spawns } = createFakePi({
		onPrepare(rec, { runId }) {
			if (advanceClock && spawns.length === 2) now += LIMIT_COOLDOWN_MS + 1;
			const reason = stops[spawns.length - 1];
			if (steer && spawns.length === 1) {
				assert.equal(session.steer("one"), true);
				assert.equal(session.steer("two"), true);
			}
			if (reason === "ready_timeout") return;
			if (reason === "disconnect") return rec.disconnectIpc();
			if (reason === "identity_unknown") rec.emitStderr("private account details: person@example.invalid");
			if (reason === "cancel") return ac.abort();
			const terminal = { version: 1, runId, retryable: false, reason: "identity_unknown" };
			if (reason === "wrong-run") rec.sendIpc({ ...terminal, runId: `${runId}-wrong` });
			else if (reason === "stdout") rec.emitStdout(terminal);
			else if (reason) return rec.sendIpc({ ...terminal, reason });
			rec.sendIpc({ version: 1, type: "ready", runId });
		},
		onPrompt(rec) {
			const [provider, model] = refOf(rec).split("/");
			if (provider === "ordinary") rec.failAnswer("429 rate limit", model, provider);
			else rec.answer("ok", model, provider);
		},
	});
	const spec = makeSpec(fx, {
		model: models[0], fallback: fallback.length ? fallback : undefined,
		limitRoute: route ?? (table ? { candidates: models.map((model) => ({ model, company: model.startsWith("other/") ? "other" : "synth" })) } : undefined),
		session: resume ? { dir: fx.cwd, resume: path.join(fx.cwd, "continued.jsonl") } : undefined,
	});
	const retrier = createRetrier({
		async runChild(...args) {
			const [attempt, state] = args;
			if (attempt.model.startsWith("agy/")) {
				agyPrompts.push(attempt.prompt);
				return Object.assign(state, { status: agy ? "error" : "completed", error: agy });
			}
			const result = await runChild(...args);
			// Simulate a child result without IPC confirmation at the retrier boundary.
			if (unconfirmed && result.managedTerminal) result.managedTerminal.confirmed = false;
			return result;
		},
		rests, maskModel, note: (line) => notes.push(line), now: () => now,
		accountGroup: (m) => siblings.includes(m) ? siblings[0] : undefined,
		headOf: () => heads?.shift(),
	});
	const state = await withHooks({ managesRetry: (m) => m !== "ordinary/m" && m !== "unmanaged/m" }, () =>
		retrier.runWithRetry(spec, createChildState(spec), 1, 0, ac.signal, () => {}, makeOpts(fx, spawnFn, {
			onSession: (s) => { session = s; }, managedReadyTimeoutMs: 40,
		})));
	const attempts = state.items.map((item) => item.text).filter((text) => text?.startsWith("attempt "));
	return { state, notes, rests, spawns, attempts, spec, agyPrompts, now };
}

function checkMoves({ spawns, notes, attempts, rests }, refs, prompts, rested) {
	assert.deepEqual(spawns.map(refOf), refs);
	assert.deepEqual(spawns.map((rec) => rec.prompts.length), prompts);
	assert.deepEqual([...rests], rested.map((ref) => [ref, 100 + LIMIT_COOLDOWN_MS]));
	assert.equal(attempts.length, refs.length - 1);
	for (let i = 0; i < attempts.length; i++) {
		assert.ok(attempts[i].startsWith(`attempt ${i + 1} failed (`));
		for (const line of [notes[i], attempts[i]]) {
			assert.ok(line.includes(refs[i]) && line.includes(refs[i + 1]), line);
		}
	}
}

test("managed pre-prompt A1: two confirmed dead accounts move immediately without retries", async (t) => {
	const result = await managedChain(t, [...accounts, "other/n"], ["identity_unknown", "identity_unknown"]);
	checkMoves(result, accounts, [0, 0, 1], accounts.slice(0, 2));
	assert.equal(result.state.status, "completed");
	assert.equal(result.state.managedTerminal, undefined);
	assert.equal(result.notes.length, 2);
});

test("G1: two ready timeouts reach the third account without a rest", async (t) => {
	const result = await managedChain(t, accounts, ["ready_timeout", "ready_timeout"], { table: false });
	checkMoves(result, accounts, [0, 0, 1], []);
	assert.equal(result.state.status, "completed");
});

test("G1: all accounts time out once and never cross companies", async (t) => {
	const result = await managedChain(t, [...accounts, "other/n"], accounts.map(() => "ready_timeout"));
	checkMoves(result, accounts, [0, 0, 0], []);
	assert.equal(result.notes.length, 2);
	assert.equal(result.state.managedTerminal.reason, "ready_timeout");
});

test("G1: timeout then identity_unknown reaches a healthy table sibling", async (t) => {
	const result = await managedChain(t, accounts, ["ready_timeout", "identity_unknown"], { fallback: [] });
	checkMoves(result, accounts, [0, 0, 1], [accounts[1]]);
	assert.equal(result.state.status, "completed");
});

test("G1: a left ref stays excluded even after its shared cooldown expires", async (t) => {
	const result = await managedChain(t, [...accounts, accounts[0]], ["identity_unknown", "ready_timeout", "ready_timeout"], { advanceClock: true });
	assert.ok(result.now > result.rests.get(accounts[0]));
	checkMoves(result, accounts, [0, 0, 0], [accounts[0]]);
	assert.equal(result.state.status, "error");
});

for (const configured of [true, false]) {
	test(`G2: resting Neon hands over to Sol and its table sibling (configured fallback: ${configured})`, async (t) => {
		const neon = "google-ai-ultra/gemini-4-neon";
		const sol = ["openai-codex/gpt-6.2-sol", "openai-codex-2/gpt-6.2-sol"];
		const sonnet = "anthropic/claude-sonnet-5-6";
		const result = await managedChain(t, [neon, ...sol, sonnet], ["ready_timeout"], {
			fallback: configured ? [sonnet] : [], siblings: sol, rests: new Map([[neon, 100 + LIMIT_COOLDOWN_MS]]),
		});
		assert.deepEqual(result.spawns.map(refOf), sol);
		assert.deepEqual(result.spawns.map((r) => r.prompts.length), [0, 1]);
		assert.equal(result.state.status, "completed");
		assert.deepEqual([...result.rests.keys()], [neon]);
		assert.match(result.notes.at(-1), /ready_timeout.*openai-codex-2/);
	});
}

test("G2: earlier table sibling precedes route fallback, then chain", async (t) => {
	const refs = [...accounts, "synth-3/m"];
	const route = { candidates: [{ model: refs[1] }, { model: refs[0] }], fallback: [{ model: refs[2] }] };
	const result = await managedChain(t, [refs[0], refs[3]], refs.slice(1).map(() => "ready_timeout"), { route, siblings: refs });
	checkMoves(result, refs, [0, 0, 0, 1], []);
	assert.equal(result.state.status, "completed");
});

for (const agy of ["agy-usage-low", "failed", undefined, "unmanaged"]) {
	test(`G3: buffered steers survive handover once (${agy ?? "agy completed"})`, async (t) => {
		const models = agy === "unmanaged" ? [accounts[0], "unmanaged/m"] : [accounts[0], "agy/neon", accounts[1]];
		const result = await managedChain(t, models, ["identity_unknown"], { steer: true, agy });
		assert.equal(result.state.status, "completed");
		assert.deepEqual(result.spawns[0].commands, []);
		assert.deepEqual(result.agyPrompts, agy === "unmanaged" ? [] : ["hello\n\none\n\ntwo"]);
		assert.deepEqual(result.spawns.map(refOf), agy ? [accounts[0], models.at(-1)] : [accounts[0]]);
		if (agy) assert.deepEqual(result.spawns[1].commands.map(({ type, message }) => [type, message]), [
			["prompt", "hello"], ["steer", "one"], ["steer", "two"],
		]);
	});
}

test("managed pre-prompt A4: continued session keeps its file and finishes on the new account", async (t) => {
	const result = await managedChain(t, accounts, ["identity_unknown"], { resume: true, table: false });
	checkMoves(result, accounts.slice(0, 2), [0, 1], [accounts[0]]);
	for (const rec of result.spawns) assert.equal(rec.args[rec.args.indexOf("--session") + 1], result.spec.session.resume);
	assert.equal(result.state.status, "completed");
	assert.equal(result.state.model, accounts[1], "the account pin is taken from the final state");
});

test("managed pre-prompt A5: all accounts dead, each tried once and the last names the login", async (t) => {
	const result = await managedChain(t, [...accounts, accounts[0]], accounts.map(() => "identity_unknown"));
	checkMoves(result, accounts, [0, 0, 0], accounts);
	assert.equal(result.state.status, "error");
	assert.match(result.state.error, /\/login synth-2\b/);
	assert.equal(result.state.managedTerminal.confirmed, true);
	assert.doesNotMatch([result.state.error, ...result.notes, ...result.attempts].join("\n"), /private account|@/);
});

test("managed pre-prompt A5: table moves and stops use only the display names", async (t) => {
	const refs = ["private-first/m", "private-last/m"];
	const maskModel = (m) => accounts[refs.indexOf(m)];
	const result = await managedChain(t, refs, ["identity_unknown", "identity_unknown"], { maskModel });
	assert.deepEqual(result.spawns.map(refOf), refs);
	assert.deepEqual(result.spawns.map((rec) => rec.prompts.length), [0, 0]);
	assert.deepEqual([...result.rests.keys()], refs);
	assert.match(result.state.error, /\/login synth\b/);
	for (const line of [result.notes[0], result.attempts[0]]) assert.ok(line.includes(accounts[0]) && line.includes(accounts[1]), line);
	assert.doesNotMatch([result.state.error, ...result.notes, ...result.state.items.map((item) => item.text)].join("\n"), /private-/);
});

test("managed pre-prompt A1: without a sibling take the next open table model", async (t) => {
	const refs = ["solo/m", "other/n"];
	const result = await managedChain(t, refs, ["identity_unknown"]);
	checkMoves(result, refs, [0, 1], [refs[0]]);
	assert.equal(result.state.status, "completed");
});

test("managed pre-prompt A2: a timeout skips a resting sibling but never crosses companies", async (t) => {
	const rests = new Map([[accounts[1], 100 + LIMIT_COOLDOWN_MS]]);
	const result = await managedChain(t, [...accounts, "other/n"], ["ready_timeout"], { rests });
	checkMoves(result, [accounts[0], accounts[2]], [0, 1], [accounts[1]]);
	assert.equal(result.state.status, "completed");
	const alone = await managedChain(t, [accounts[0], "other/n"], ["ready_timeout"]);
	checkMoves(alone, [accounts[0]], [0], []);
	assert.equal(alone.notes.length, 0);
	assert.equal(alone.state.managedTerminal.reason, "ready_timeout");
});

test("managed pre-prompt A3: other terminals and cancellation never move", async (t) => {
	for (const stop of ["exhausted", "scope_unknown", "unsafe_resume", "disconnect", "cancel"]) {
		const result = await managedChain(t, accounts, [stop]);
		checkMoves(result, [accounts[0]], [0], []);
		assert.equal(result.notes.length, 0);
		assert.equal(result.state.status, stop === "cancel" ? "cancelled" : "error");
		if (stop !== "cancel") assert.equal(result.state.managedTerminal.reason, stop === "disconnect" ? "channel_unavailable" : stop);
	}
});

test("managed pre-prompt A3: an unconfirmed identity_unknown cannot move a child", async (t) => {
	const result = await managedChain(t, accounts, ["identity_unknown"], { unconfirmed: true });
	checkMoves(result, [accounts[0]], [0], []);
	assert.equal(result.notes.length, 0);
	assert.equal(result.state.managedTerminal.confirmed, false);
	assert.equal(result.state.managedTerminal.promptNotSent, true);
});

test("managed pre-prompt A3: wrong runId or stdout identity_unknown cannot move a child", async (t) => {
	for (const stop of ["wrong-run", "stdout"]) {
		const result = await managedChain(t, accounts, [stop]);
		checkMoves(result, [accounts[0]], [1], []);
		assert.equal(result.notes.length, 0);
		assert.equal(result.state.status, "completed");
	}
});

test("managed pre-prompt A1: a previous commit prevents switching company", async (t) => {
	const refs = ["ordinary/m", accounts[0]];
	const result = await managedChain(t, [...refs, "other/n"], [null, "identity_unknown"], { heads: ["before", "after", "after"] });
	checkMoves(result, refs, [1, 0], refs);
	assert.equal(result.state.status, "error");
	assert.match(result.state.error, /\/login synth-4\b/);
});

test("managed pre-prompt move carries buffered steers once after the new prompt", async (t) => {
	const result = await managedChain(t, accounts, ["identity_unknown"], { steer: true });
	checkMoves(result, accounts.slice(0, 2), [0, 1], [accounts[0]]);
	assert.deepEqual(result.spawns[0].commands, []);
	assert.deepEqual(result.spawns[1].commands.map(({ type, message }) => [type, message]), [
		["prompt", "hello"], ["steer", "one"], ["steer", "two"],
	]);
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
				assert.equal(spawns[0].prompts.length, 1);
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
					promptNotSent: false,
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
