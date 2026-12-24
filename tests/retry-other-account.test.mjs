// A retry never goes to the account that just failed while another is free (routing D1, D2).
// D1: a child's pi retries a 429 on the same account for minutes; the harness ends that retry (RPC abort_retry)
// and the retrier starts the next account at once. D2: a non-limit retry takes the next free entry with
// wrap-around, the same model on another account first. Both go through the public seams: runChild with a
// fake `pi` process, and createRetrier(...).runWithRetry with a fake runChild.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createChildState, runChild } from "../extensions/xiegent-task/child-run.ts";
import { createRetrier, limitKind } from "../extensions/xiegent-task/retry.ts";

const RATE_LIMIT = '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}}';
const OVERLOADED = '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
/** pi's own first retry delay in the fake: long enough that a handover through it is clearly slower than one without it. */
const PI_RETRY_DELAY_MS = 2000;

function createStream() {
	const em = new EventEmitter();
	em.push = (chunk) => queueMicrotask(() => em.emit("data", String(chunk)));
	em.end = () => queueMicrotask(() => em.emit("end"));
	return em;
}

/** Fake child `pi` in RPC mode: `script(rec)` runs on each prompt; every other command is recorded on rec.commands. */
function fakePi(script) {
	const spawns = [];
	const spawnFn = (_command, args) => {
		const rec = {
			model: args[args.indexOf("--model") + 1],
			at: Date.now(),
			commands: [],
			onCommand: () => {},
			emit: (obj) => {
				if (proc.exitCode === null) rec.stdout.push(JSON.stringify(obj) + "\n");
			},
			error: (errorMessage) => {
				rec.emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage, provider: "p", model: "m" } });
			},
			answer: (text = "done") => {
				rec.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: "p", model: "m" } });
				rec.emit({ type: "agent_settled" });
			},
		};
		rec.stdout = createStream();
		rec.err = createStream();
		const proc = new EventEmitter();
		proc.pid = 91_000 + spawns.length;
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
				const cmd = JSON.parse(line);
				if (cmd.type === "prompt") {
					queueMicrotask(() => {
						rec.emit({ type: "response", command: "prompt", success: true });
						rec.emit({ type: "turn_start" });
						script(rec);
					});
				} else {
					rec.commands.push(cmd.type);
					queueMicrotask(() => rec.onCommand(cmd));
				}
			}
			return true;
		};
		stdin.end = () => {
			stdin.writableEnded = true;
		};
		proc.stdin = stdin;
		proc.kill = () => {
			if (proc.exitCode !== null) return true;
			proc.exitCode = 143;
			rec.stdout.end();
			rec.err.end();
			queueMicrotask(() => {
				proc.emit("exit", 143);
				proc.emit("close", 143);
			});
			return true;
		};
		spawns.push(rec);
		return proc;
	};
	return { spawnFn, spawns };
}

/**
 * pi after a retryable error: announces its retry, then either ends it on abort_retry (the run settles on the error)
 * or, when nobody aborts, runs the retry after its delay with `retryResult`.
 */
function retryingPi(rec, errorMessage, retryDelayMs, retryResult) {
	rec.error(errorMessage);
	rec.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 8, delayMs: retryDelayMs, errorMessage });
	rec.retryAnnouncedAt = Date.now();
	const timer = setTimeout(() => retryResult(rec), retryDelayMs);
	rec.onCommand = (cmd) => {
		if (cmd.type !== "abort_retry") return;
		clearTimeout(timer);
		rec.emit({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" });
		rec.emit({ type: "agent_settled" });
	};
}

function fixture() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-retry-account-")));
	const cwd = path.join(root, "project");
	fs.mkdirSync(cwd, { recursive: true });
	return { root, cwd };
}

const childSpec = (fx, model, fallback) => ({ label: "l", target: "agent:explore", prompt: "p", systemPrompt: "s", tools: ["read"], cwd: fx.cwd, timeoutMs: 20_000, model, fallback });
const childOpts = (fx, spawnFn) => ({
	spawnFn,
	// The fake child has a pid but no real process: never let the tree kill reach the OS.
	killFn: () => {},
	execFileFn: () => ({}),
	codegraphOpts: { cwd: fx.cwd, homeDir: fx.root, pathDirs: [], log: () => {}, baseEnv: { XIEGENT_DOCS_MCP: "off" } },
});

async function runTask(fx, script, model, fallback) {
	const { spawnFn, spawns } = fakePi(script);
	const spec = childSpec(fx, model, fallback);
	const state = await createRetrier({ runChild, rests: new Map(), maskModel: (m) => m }).runWithRetry(spec, createChildState(spec), 4, 2, undefined, () => {}, childOpts(fx, spawnFn));
	return { state, spawns };
}

test("a child's 429 retry by pi is ended and the next account starts at once", async () => {
	const fx = fixture();
	try {
		const { state, spawns } = await runTask(
			fx,
			(rec) => (rec.model === "anthropic-2/claude-sonnet-5-5" ? retryingPi(rec, RATE_LIMIT, PI_RETRY_DELAY_MS, (r) => r.answer("pi retry on the same account")) : rec.answer("other account")),
			"anthropic-2/claude-sonnet-5-5",
			["anthropic-3/claude-sonnet-5-5"],
		);
		assert.deepEqual(spawns.map((s) => s.model), ["anthropic-2/claude-sonnet-5-5", "anthropic-3/claude-sonnet-5-5"]);
		assert.deepEqual(spawns[0].commands.filter((c) => c === "abort_retry"), ["abort_retry"], "the harness ends pi's retry on the limited account");
		const handoverMs = spawns[1].at - spawns[0].retryAnnouncedAt;
		assert.ok(handoverMs < PI_RETRY_DELAY_MS / 2, `the next account starts without pi's retry delay (took ${handoverMs} ms)`);
		assert.equal(state.status, "completed");
		assert.equal(state.output, "other account");
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

test("with no other account or model left, pi's own 429 retry goes on", async () => {
	const fx = fixture();
	try {
		const { state, spawns } = await runTask(fx, (rec) => retryingPi(rec, RATE_LIMIT, 30, (r) => r.answer("pi retry on the same account")), "anthropic-2/claude-sonnet-5-5", []);
		assert.equal(spawns.length, 1);
		assert.deepEqual(spawns[0].commands.filter((c) => c === "abort_retry"), []);
		assert.equal(state.status, "completed");
		assert.equal(state.output, "pi retry on the same account");
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

test("an overload error keeps pi's own retry even when another account is free", async () => {
	const fx = fixture();
	try {
		const { state, spawns } = await runTask(fx, (rec) => retryingPi(rec, OVERLOADED, 30, (r) => r.answer("pi retry on the same account")), "anthropic-2/claude-sonnet-5-5", ["anthropic-3/claude-sonnet-5-5"]);
		assert.equal(spawns.length, 1);
		assert.deepEqual(spawns[0].commands.filter((c) => c === "abort_retry"), []);
		assert.equal(state.output, "pi retry on the same account");
	} finally {
		fs.rmSync(fx.root, { recursive: true, force: true });
	}
});

/** Same model on several accounts of one company (the account hook's accountGroupOf): `anthropic/<id>`. */
const accountGroup = (m) => {
	const hit = /^anthropic(?:-\d+)?\/(.+)$/.exec(m);
	return hit ? `anthropic/${hit[1]}` : undefined;
};

/** runWithRetry with a fake runChild: `errorFor(model, n)` is the error of the n-th attempt, or undefined for success. */
async function retryRun(spec, errorFor) {
	const seen = [];
	const runChildFake = async (s, state) => {
		seen.push(s.model);
		const error = errorFor(s.model, seen.length);
		Object.assign(state, { status: error ? "error" : "completed", error, limit: error ? limitKind(error) : undefined, output: error ? "" : "ok" });
		return state;
	};
	const state = { status: "queued", usage: { toolCalls: 0 }, failures: 0, items: [], output: "" };
	const started = Date.now();
	await createRetrier({ runChild: runChildFake, rests: new Map(), maskModel: (m) => m, accountGroup }).runWithRetry(
		{ tools: ["read", "edit", "bash"], prompt: "p", ...spec },
		state,
		4,
		2,
		undefined,
		() => {},
	);
	return { seen, state, ms: Date.now() - started };
}

test("a non-limit retry after the last account wraps around to another account, with no backoff", async () => {
	const { seen, state, ms } = await retryRun(
		{ model: "anthropic-2/claude-sonnet-5-5", fallback: ["anthropic-3/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"] },
		() => "fetch failed: ECONNRESET",
	);
	// Three accounts once each (account rotation), then the two retries go to the next accounts with wrap-around.
	assert.deepEqual(seen, ["anthropic-2/claude-sonnet-5-5", "anthropic-3/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5", "anthropic-2/claude-sonnet-5-5", "anthropic-3/claude-sonnet-5-5"]);
	for (let i = 1; i < seen.length; i++) assert.notEqual(seen[i], seen[i - 1], `attempt ${i + 1} must not repeat the account that just failed`);
	assert.equal(state.status, "error");
	assert.ok(ms < 1000, `a move to another account does not wait 1.5-3 s (took ${ms} ms)`);
});

test("a non-limit retry takes the same model on another account before a fallback model", async () => {
	const { seen, state } = await retryRun(
		{ model: "anthropic-2/claude-opus-5-5", fallback: ["anthropic-2/claude-sonnet-5-5", "anthropic-3/claude-opus-5-5"] },
		(_m, n) => (n === 1 ? "fetch failed: ECONNRESET" : undefined),
	);
	assert.deepEqual(seen, ["anthropic-2/claude-opus-5-5", "anthropic-3/claude-opus-5-5"]);
	assert.equal(state.status, "completed");
});

test("the failed entry runs again, after the backoff, only when no other entry is available", async () => {
	const { seen, state, ms } = await retryRun({ model: "anthropic/claude-sonnet-5-5", fallback: [] }, (_m, n) => (n === 1 ? "fetch failed: ECONNRESET" : undefined));
	assert.deepEqual(seen, ["anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"]);
	assert.equal(state.status, "completed");
	assert.ok(ms >= 1400, `a retry on the same entry keeps its backoff (took ${ms} ms)`);
});

test("a retry on another model of the same account keeps the backoff", async () => {
	const { seen, ms } = await retryRun({ model: "anthropic/claude-opus-5-5", fallback: ["anthropic/claude-sonnet-5-5"] }, (_m, n) => (n === 1 ? "fetch failed: ECONNRESET" : undefined));
	assert.deepEqual(seen, ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5"]);
	assert.ok(ms >= 1400, `the same account gets its backoff (took ${ms} ms)`);
});
