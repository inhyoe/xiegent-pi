// Portable-env startup wiring (extensions/xiegent-ux/portable-env/index.ts):
// session_start order pull -> overlay -> lock -> ready -> missing-login, background execution,
// notice-once per session, overlay preflight, push-after-commit coalescing, child/copy seams.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createAutoReload, getAutoReloadState, requestAutoReload } from "../extensions/xiegent-ux/auto-reload/index.ts";
import { getPortableEnvState, PORTABLE_ENV_STATE_KEY } from "../extensions/shared/portable-env.ts";
import { applyBatch, ensureRepo } from "../extensions/xiegent-memory/store.ts";
import { applyEnvSync } from "../extensions/xiegent-ux/env-sync/sync.ts";
import { portableEnvExtension } from "../extensions/xiegent-ux/portable-env/index.ts";
import { startupMessages } from "../extensions/xiegent-ux/portable-env/notices.ts";
import { tmpDir } from "./tmp.mjs";

let seq = 0;
const nextSession = () => `startup-${++seq}`;

function resetShared() {
	delete globalThis[PORTABLE_ENV_STATE_KEY];
	return getPortableEnvState();
}

function fakePi() {
	const handlers = new Map();
	return {
		handlers,
		api: {
			on: (event, handler) => {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
				return () => {};
			},
			registerTool: () => {},
			registerCommand: () => {},
			registerProvider: () => {},
			registerMessageRenderer: () => {},
			registerFlag: () => {},
			registerShortcut: () => {},
			sendMessage: async () => {},
			sendUserMessage: () => {},
		},
	};
}

function fakeCtx(sessionId) {
	const notifications = [];
	const ctx = {
		ui: { notify: (msg, level) => void notifications.push({ msg, level }) },
		...(sessionId === undefined ? {} : { sessionManager: { getSessionId: () => sessionId } }),
	};
	return { ctx, notifications };
}

function makeDirs() {
	const root = tmpDir("xg-startup-");
	const dirs = {
		home: path.join(root, "memory"),
		privateDir: path.join(root, "memory"),
		agentDir: path.join(root, "agent"),
		repoDir: path.join(root, "repo"),
		homedir: path.join(root, "home"),
	};
	for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
	fs.mkdirSync(path.join(dirs.repoDir, "config"), { recursive: true });
	fs.writeFileSync(path.join(dirs.repoDir, "config", "packages.json"), JSON.stringify({ packages: [] }));
	return dirs;
}

const silentOverlay = async () => ({ linked: [], written: [], skipped: [], warnings: [] });
const silentLock = async () => ({ notices: [] });
const silentPull = async () => ({ status: "local-only", keptCopies: [] });

function baseOpts(dirs, extra = {}) {
	return {
		env: {},
		home: dirs.home,
		privateDir: dirs.privateDir,
		agentDir: dirs.agentDir,
		repoDir: dirs.repoDir,
		homedir: dirs.homedir,
		pullMemory: silentPull,
		applyOverlay: silentOverlay,
		runLockSync: silentLock,
		loginNotice: () => undefined,
		...extra,
	};
}

function start(pi, ctx) {
	const handler = pi.handlers.get("session_start")?.[0];
	assert.ok(handler, "one session_start handler is registered");
	return handler({ type: "session_start", reason: "startup" }, ctx);
}

test("order: pull -> overlay -> lock -> startup ready -> login, in the background while pull hangs", async () => {
	const state = resetShared();
	const dirs = makeDirs();
	const order = [];
	const seen = {};
	let releasePull;
	const pullGate = new Promise((resolve) => (releasePull = resolve));
	const runtime = {};
	const pi = fakePi();
	portableEnvExtension(
		baseOpts(dirs, {
			state: runtime,
			pullMemory: async (home, opts) => {
				order.push("pull");
				seen.pull = { home, opts };
				await pullGate;
				return { status: "fast-forward", keptCopies: [] };
			},
			applyOverlay: async (opts) => {
				order.push("overlay");
				seen.overlay = opts;
				return { linked: [], written: [], skipped: [], warnings: [] };
			},
			runLockSync: async (opts) => {
				order.push("lock");
				seen.lock = opts;
				return { notices: [] };
			},
			loginNotice: () => {
				order.push("login");
				return undefined;
			},
		}),
	)(pi.api);
	assert.equal(pi.handlers.get("session_start").length, 1);

	const sid = nextSession();
	const { ctx, notifications } = fakeCtx(sid);
	const t0 = Date.now();
	const ret = start(pi, ctx);
	assert.ok(Date.now() - t0 < 50, "handler returns within 50 ms while pull hangs");
	assert.equal(ret, undefined, "handler returns at once (work runs in the background)");
	assert.deepEqual(order, ["pull"], "only pull has started while it hangs");
	assert.ok(runtime.pending instanceof Promise, "in-flight promise kept on the injected state");
	assert.equal(state.pending, runtime.pending, "in-flight promise kept on the shared state");
	assert.equal(state.startupSessionKey, sid, "startup tracked from the start of steps 1-2");
	state.startupReadyPromise.then(() => void order.push("ready"));

	releasePull();
	await runtime.pending;
	assert.deepEqual(order, ["pull", "overlay", "lock", "ready", "login"]);
	assert.deepEqual(notifications, [], "silent steps show nothing");

	assert.equal(seen.pull.home, dirs.home);
	assert.equal(seen.pull.opts.sessionKey, sid);
	assert.equal(typeof seen.pull.opts.checkRemote, "function");
	assert.equal(typeof seen.pull.opts.mergeLock, "function");
	assert.equal(seen.overlay.repoDir, dirs.repoDir);
	assert.equal(seen.overlay.privateDir, dirs.privateDir);
	assert.equal(seen.overlay.agentDir, dirs.agentDir);
	assert.equal(seen.overlay.homedir, dirs.homedir);
	assert.equal(seen.overlay.sessionKey, sid, "overlay skip summary is deduped per session inside applyOverlay");
	assert.equal(typeof seen.overlay.preflight, "function");
	assert.equal(typeof seen.lock.commitOverlayPath, "function");
	assert.equal(typeof seen.lock.applyPackages, "function");
	assert.equal(seen.lock.pullFailed, false);
});

test("row 1: every step throws - handler still returns, startup resolves, nothing rejects, only the overlay failure is shown", async () => {
	const state = resetShared();
	const dirs = makeDirs();
	const runtime = {};
	const pi = fakePi();
	const boom = async () => {
		throw new Error("step failed");
	};
	portableEnvExtension(
		baseOpts(dirs, {
			state: runtime,
			pullMemory: boom,
			applyOverlay: boom,
			runLockSync: boom,
			loginNotice: () => {
				throw new Error("login failed");
			},
		}),
	)(pi.api);
	const sid = nextSession();
	const { ctx, notifications } = fakeCtx(sid);
	const t0 = Date.now();
	start(pi, ctx);
	assert.ok(Date.now() - t0 < 50, "handler returns within 50 ms");
	await runtime.pending; // must resolve, never reject
	await state.startupReadyPromise; // env-sync can proceed after its wait
	assert.deepEqual(notifications.map((n) => n.msg), [startupMessages.ko.overlayFailed]);
});

test("a failed overlay step is shown once in one line and skips the lock step for that start; a working overlay still runs it", async () => {
	for (const language of ["en", "ko"]) {
		resetShared();
		const dirs = makeDirs();
		fs.writeFileSync(path.join(dirs.agentDir, "xiegent-ui.json"), JSON.stringify({ version: 1, language }));
		const overlayDir = path.join(dirs.privateDir, "overlay");
		fs.mkdirSync(overlayDir, { recursive: true });
		fs.writeFileSync(path.join(overlayDir, "settings.overlay.json"), JSON.stringify({ defaultProvider: "anthropic" }));
		fs.writeFileSync(path.join(overlayDir, "mcp.json"), JSON.stringify({ mcpServers: {} }));
		let lockCalls = 0;
		const runtime = {};
		const pi = fakePi();
		const opts = baseOpts(dirs, { state: runtime, runLockSync: async () => (lockCalls++, { notices: [] }) });
		delete opts.applyOverlay; // the real overlay step
		portableEnvExtension(opts)(pi.api);
		const sid = nextSession();
		const { ctx, notifications } = fakeCtx(sid);

		start(pi, ctx);
		await runtime.pending;
		assert.equal(lockCalls, 1, `${language}: a working overlay runs the lock step`);

		for (const [file, text] of [
			[path.join(dirs.agentDir, "mcp.local.json"), "{broken"],
			[path.join(overlayDir, "settings.overlay.json"), "{broken"],
		]) {
			fs.writeFileSync(file, text);
			start(pi, ctx);
			await runtime.pending;
			assert.equal(lockCalls, 1, `${language}: ${path.basename(file)} broken - the lock step is skipped`);
		}
		const failed = notifications.filter((n) => n.msg === startupMessages[language].overlayFailed);
		assert.equal(failed.length, 1, `${language}: one notice per session: ${JSON.stringify(notifications)}`);
		assert.equal(failed[0].level, "warning");
		assert.doesNotMatch(failed[0].msg, /\n|broken/);
	}
});

test("row 2: pull blocked - lock still runs with pullFailed, one notice per session across two session_starts", async () => {
	resetShared();
	const dirs = makeDirs();
	const runtime = {};
	const lockCalls = [];
	const pi = fakePi();
	portableEnvExtension(
		baseOpts(dirs, {
			state: runtime,
			pullMemory: async () => ({
				status: "blocked",
				keptCopies: [],
				notice: "xiegent: memory pull blocked (unsafe remote)",
			}),
			runLockSync: async (opts) => {
				lockCalls.push(opts);
				return { notices: [] };
			},
		}),
	)(pi.api);
	const sid = nextSession();
	const { ctx, notifications } = fakeCtx(sid);
	start(pi, ctx);
	await runtime.pending;
	start(pi, ctx);
	await runtime.pending;
	assert.equal(lockCalls.length, 2, "lock step runs on local data after a blocked pull");
	assert.ok(lockCalls.every((o) => o.pullFailed === true), "lock sees S8 pullFailed");
	assert.equal(notifications.length, 1, "second session_start in the same session adds no notice");
	assert.match(notifications[0].msg, /memory pull blocked/);
});

test("row 3: overlay preflight blocks a literal mcp env value - nothing written, one path/rule notice without the secret", async () => {
	resetShared();
	const dirs = makeDirs();
	const overlayDir = path.join(dirs.privateDir, "overlay");
	fs.mkdirSync(overlayDir, { recursive: true });
	fs.writeFileSync(
		path.join(overlayDir, "settings.overlay.json"),
		JSON.stringify({ defaultProvider: "anthropic", defaultModel: "anthropic/test" }),
	);
	const fakeKey = ["plain", "secret", "value", "98765"].join("-");
	fs.writeFileSync(
		path.join(overlayDir, "mcp.json"),
		JSON.stringify({ mcpServers: { plane: { command: "npx", env: { PLANE_API_KEY: fakeKey } } } }),
	);
	const runtime = {};
	const pi = fakePi();
	const opts = baseOpts(dirs, { state: runtime });
	delete opts.applyOverlay; // real overlay + real default preflight
	portableEnvExtension(opts)(pi.api);
	const { ctx, notifications } = fakeCtx(nextSession());
	start(pi, ctx);
	await runtime.pending;
	assert.equal(fs.existsSync(path.join(dirs.agentDir, "settings.json")), false, "settings not written when preflight blocks");
	assert.equal(fs.existsSync(path.join(dirs.agentDir, "mcp.json")), false, "mcp.json not written when preflight blocks");
	assert.equal(notifications.length, 1, `one notice: ${JSON.stringify(notifications)}`);
	assert.match(notifications[0].msg, /overlay\/mcp\.json/);
	assert.match(notifications[0].msg, /mcp-env-literal/);
	assert.ok(!notifications.map((n) => n.msg).join("\n").includes(fakeKey), "the runtime-built fake key never appears in a notice");
});

test("row 4: three memory commits coalesce to one running push plus one queued, and all commits end up pushed", async () => {
	const state = resetShared();
	const dirs = makeDirs();
	const runtime = {};
	const commits = [];
	let pushedCount = 0;
	let calls = 0;
	let active = 0;
	let maxActive = 0;
	let releasePush;
	let gate = new Promise((resolve) => (releasePush = resolve));
	const pushSeen = [];
	const pi = fakePi();
	portableEnvExtension(
		baseOpts(dirs, {
			state: runtime,
			pushMemory: async (home, opts) => {
				calls += 1;
				pushSeen.push({ home, opts });
				const headAtStart = commits.length;
				active += 1;
				maxActive = Math.max(maxActive, active);
				await gate;
				active -= 1;
				pushedCount = Math.max(pushedCount, headAtStart);
				return { status: "pushed" };
			},
		}),
	)(pi.api);
	const sid = nextSession();
	const { ctx } = fakeCtx(sid);
	start(pi, ctx);
	await runtime.pending;

	assert.equal(typeof state.afterMemoryCommit, "function", "store hook registered");
	commits.push("c1");
	state.afterMemoryCommit(dirs.home);
	commits.push("c2");
	state.afterMemoryCommit(dirs.home);
	commits.push("c3");
	state.afterMemoryCommit(dirs.home);
	assert.equal(calls, 1, "only one push running while the first is in flight");

	gate = Promise.resolve();
	releasePush();
	await runtime.pushPending;
	assert.equal(calls, 2, "at most one queued re-run for commits 2 and 3");
	assert.equal(maxActive, 1, "pushes never overlap");
	assert.equal(pushedCount, 3, "all three commits end up pushed");
	assert.equal(pushSeen[0].opts.agentDir, dirs.agentDir);
	assert.equal(pushSeen[0].opts.sessionKey, sid);
	assert.equal(typeof pushSeen[0].opts.pullAndMerge, "function");
});

test("commits an earlier session could not push go up at the next start; with nothing ahead no push runs", async () => {
	for (const [pull, pushes] of [
		[{ status: "up-to-date", ahead: true }, 1],
		[{ status: "merged", ahead: true }, 1],
		[{ status: "up-to-date" }, 0],
		[{ status: "offline", notice: "offline" }, 0],
	]) {
		resetShared();
		const dirs = makeDirs();
		const runtime = {};
		const homes = [];
		const pi = fakePi();
		portableEnvExtension(baseOpts(dirs, { state: runtime, pullMemory: async () => pull, pushMemory: async (home) => (homes.push(home), { status: "pushed" }) }))(pi.api);
		start(pi, fakeCtx(nextSession()).ctx);
		await runtime.pending;
		await runtime.pushPending;
		assert.deepEqual(homes, Array(pushes).fill(dirs.home), JSON.stringify(pull));
	}
});

test("row 5 (real steps): local-only memory repo without overlay stays silent and creates no overlay or commit", async () => {
	resetShared();
	const dirs = makeDirs();
	ensureRepo(dirs.home);
	const headBefore = git(dirs.home, "rev-parse", "HEAD");
	fs.writeFileSync(
		path.join(dirs.agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "anthropic",
			enabledModels: ["anthropic/claude-x"],
			packages: ["npm:pinned-pkg@1.0.0", "npm:unpinned-pkg"],
		}),
	);
	fs.writeFileSync(
		path.join(dirs.agentDir, "xiegent-task.json"),
		JSON.stringify({ agents: { backend: { model: "anthropic/claude-x" } } }),
	);
	fs.writeFileSync(path.join(dirs.agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth" } }));
	const runtime = {};
	const pi = fakePi();
	const opts = baseOpts(dirs, { state: runtime, piBoltTxtPaths: [] });
	delete opts.pullMemory; // real pull, overlay, lock and login steps
	delete opts.runLockSync;
	delete opts.loginNotice;
	delete opts.applyOverlay; // real overlay: no overlay/ present
	portableEnvExtension(opts)(pi.api);

	const quiet = fakeCtx(nextSession());
	start(pi, quiet.ctx);
	await runtime.pending;
	assert.deepEqual(quiet.notifications, [], "no origin, no overlay, versions equal, logins present: zero notices");
	assert.equal(fs.existsSync(path.join(dirs.privateDir, "overlay")), false, "no overlay/ created in a local-only repo");
	assert.equal(git(dirs.home, "rev-parse", "HEAD"), headBefore, "no extra commit in a local-only repo");

	fs.writeFileSync(path.join(dirs.agentDir, "auth.json"), JSON.stringify({ google: { type: "oauth" } }));
	const missing = fakeCtx(nextSession());
	start(pi, missing.ctx);
	await runtime.pending;
	start(pi, missing.ctx);
	await runtime.pending;
	assert.equal(missing.notifications.length, 1);
	assert.equal(missing.notifications[0].msg, "xiegent: 로그인 필요: anthropic — /login을 실행하세요");
	// Same session, different notice text (auth became unreadable): still one missing-login notice per kind.
	fs.writeFileSync(path.join(dirs.agentDir, "auth.json"), "{broken");
	start(pi, missing.ctx);
	await runtime.pending;
	assert.equal(missing.notifications.length, 1, "missing-login notice is once per kind per session, not once per text");

	fs.writeFileSync(path.join(dirs.agentDir, "auth.json"), "{broken");
	const corrupt = fakeCtx(nextSession());
	start(pi, corrupt.ctx);
	await runtime.pending;
	assert.equal(corrupt.notifications.length, 1);
	assert.equal(corrupt.notifications[0].msg, "xiegent: 로그인 상태를 확인하지 못했습니다 — 공급자 연결에 실패하면 /login을 실행하세요");
});

test("session_start skips login warnings for roles covered by the owner's model table or a logged-in fallback", async () => {
	resetShared();
	const dirs = makeDirs();
	const writeJson = (dir, file, data) => fs.writeFileSync(path.join(dir, file), JSON.stringify(data));
	const configDir = path.join(dirs.repoDir, "config");
	writeJson(configDir, "xiegent-task.json", { agents: { backend: { model: "anthropic/claude-opus-5-5" } } });
	writeJson(configDir, "role-model-table.json", { models: { codex: { pi: { ref: "openai-codex/test" } } } });
	writeJson(dirs.agentDir, "xiegent-task.json", {
		agents: { explore: { model: "commandcode/test", fallback: ["openai-codex/test"] } },
	});
	writeJson(dirs.agentDir, "role-model-table.json", { roles: { backend: { other: ["codex"] } } });
	writeJson(dirs.agentDir, "auth.json", { "openai-codex": { type: "oauth" } });
	const runtime = {};
	const pi = fakePi();
	portableEnvExtension(baseOpts(dirs, { state: runtime, loginNotice: undefined }))(pi.api);

	const { ctx, notifications } = fakeCtx(nextSession());
	start(pi, ctx);
	await runtime.pending;
	assert.deepEqual(notifications, []);

	fs.unlinkSync(path.join(dirs.agentDir, "role-model-table.json"));
	start(pi, ctx);
	await runtime.pending;
	assert.deepEqual(notifications, [{ msg: "xiegent: 로그인 필요: anthropic — /login을 실행하세요", level: "warning" }]);
});

test("row 5 (real steps): memory home does not exist yet - zero notices and nothing created", async () => {
	resetShared();
	const dirs = makeDirs();
	fs.rmSync(dirs.home, { recursive: true, force: true });
	fs.writeFileSync(
		path.join(dirs.agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "anthropic",
			enabledModels: ["anthropic/claude-x"],
			packages: ["npm:pinned-pkg@1.0.0", "npm:unpinned-pkg"],
		}),
	);
	fs.writeFileSync(path.join(dirs.agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth" } }));
	const runtime = {};
	const pi = fakePi();
	const opts = baseOpts(dirs, { state: runtime, piBoltTxtPaths: [] });
	delete opts.pullMemory; // real pull, overlay, lock and login steps
	delete opts.runLockSync;
	delete opts.loginNotice;
	delete opts.applyOverlay;
	portableEnvExtension(opts)(pi.api);
	const { ctx, notifications } = fakeCtx(nextSession());
	start(pi, ctx);
	await runtime.pending;
	assert.deepEqual(notifications, [], "a fresh public-only install shows no blocked/lock warnings");
	assert.equal(fs.existsSync(path.join(dirs.privateDir, "overlay")), false, "no overlay/ created");
});

test("applyPackages: only the versions runLockSync chose are applied - when-skipped and S4/S5-omitted packages stay out", async () => {
	resetShared();
	const dirs = makeDirs();
	const overlayDir = path.join(dirs.privateDir, "overlay");
	fs.mkdirSync(overlayDir, { recursive: true });
	fs.writeFileSync(
		path.join(overlayDir, "settings.overlay.json"),
		JSON.stringify({
			packages: [
				{ source: "npm:win-only-pkg", when: { os: ["win32"] } },
				"npm:keep-pkg",
				"npm:s4-pkg",
				{ source: "npm:opt-pkg", extensions: [], skills: ["skills/opt"] },
			],
		}),
	);
	fs.writeFileSync(
		path.join(overlayDir, "env-lock.json"),
		JSON.stringify({
			schemaVersion: 1,
			piBolt: null,
			piBoltPackages: {},
			packages: {
				"npm:win-only-pkg": { version: "9.9.9" },
				"npm:keep-pkg": { version: "2.0.0" },
				"npm:s4-pkg": { version: "4.0.0" },
				"npm:opt-pkg": { version: "3.0.0" },
			},
		}),
	);
	// Settings already match every lock pin, so even a real applyEnvSync would install nothing.
	fs.writeFileSync(
		path.join(dirs.agentDir, "settings.json"),
		JSON.stringify({
			packages: [
				"npm:win-only-pkg@9.9.9",
				"npm:keep-pkg@2.0.0",
				"npm:s4-pkg@4.0.0",
				{ source: "npm:opt-pkg@3.0.0", extensions: [], skills: ["skills/opt"] },
			],
		}),
	);
	const envSyncCalls = [];
	let capturedLockOpts;
	const runtime = {};
	const pi = fakePi();
	portableEnvExtension(
		baseOpts(dirs, {
			state: runtime,
			platform: { os: "linux", arch: "x64", runtime: "pi", homedir: dirs.homedir, env: {}, hasBin: () => false },
			applyEnvSync: async (envOpts) => {
				envSyncCalls.push(envOpts);
				return { level: "info", message: "ok" };
			},
			runLockSync: async (lockOpts) => {
				capturedLockOpts = lockOpts;
				return { notices: [] };
			},
		}),
	)(pi.api);
	const { ctx } = fakeCtx(nextSession());
	start(pi, ctx);
	await runtime.pending;
	assert.ok(capturedLockOpts, "lock step ran and received applyPackages");
	// runLockSync chose keep/opt (and the win-only lock entry); s4-pkg is deliberately omitted (S4/S5).
	await capturedLockOpts.applyPackages({ "npm:win-only-pkg": "9.9.9", "npm:keep-pkg": "2.0.0", "npm:opt-pkg": "3.0.0" });
	assert.equal(envSyncCalls.length, 1, "the injected env-sync apply step is used exactly once");
	assert.deepEqual(envSyncCalls[0].manifestOverride.packages, [
		"npm:keep-pkg@2.0.0",
		{ source: "npm:opt-pkg@3.0.0", extensions: [], skills: ["skills/opt"] },
	]);
	await capturedLockOpts.applyPackages({ "npm:win-only-pkg": "9.9.9" });
	assert.equal(envSyncCalls.length, 1, "a versions map with only skipped packages applies nothing");
});

test("ids the effective manifest excludes (overlay -, when not met) reach the lock step as excluded and are never applied; kept ids are", async () => {
	resetShared();
	const dirs = makeDirs();
	const TG = "npm:@llblab/pi-telegram";
	fs.writeFileSync(path.join(dirs.repoDir, "config", "packages.json"), JSON.stringify({ packages: ["npm:public-pkg", "npm:public-removed"] }));
	const overlayDir = path.join(dirs.privateDir, "overlay");
	fs.mkdirSync(overlayDir, { recursive: true });
	fs.writeFileSync(
		path.join(overlayDir, "settings.overlay.json"),
		JSON.stringify({
			packages: [
				`-${TG}`,
				"-npm:public-removed",
				{ source: "npm:win-only-pkg", when: { os: ["win32"] } },
				{ source: "-npm:mac-removed", when: { os: ["darwin"] } },
				{ source: "npm:both-pkg", when: { os: ["win32"] } },
				"npm:both-pkg",
				"npm:keep-pkg",
			],
		}),
	);
	const envSyncCalls = [];
	let capturedLockOpts;
	const runtime = {};
	const pi = fakePi();
	portableEnvExtension(
		baseOpts(dirs, {
			state: runtime,
			platform: { os: "linux", arch: "x64", runtime: "pi", homedir: dirs.homedir, env: {}, hasBin: () => false },
			applyEnvSync: async (envOpts) => {
				envSyncCalls.push(envOpts);
				return { level: "info", message: "ok", changed: 1 };
			},
			runLockSync: async (lockOpts) => {
				capturedLockOpts = lockOpts;
				return { notices: [] };
			},
		}),
	)(pi.api);
	const { ctx, notifications } = fakeCtx(nextSession());
	start(pi, ctx);
	await runtime.pending;
	assert.deepEqual([...capturedLockOpts.excludedIds].sort(), [TG, "npm:public-removed", "npm:win-only-pkg"]);

	// A lock step that still hands over an excluded id: nothing is installed and no restart notice is shown.
	await capturedLockOpts.applyPackages({ [TG]: "0.9.0", "npm:win-only-pkg": "1.0.0" });
	assert.equal(envSyncCalls.length, 0);
	await capturedLockOpts.applyPackages({ [TG]: "0.9.0", "npm:keep-pkg": "2.0.0", "npm:mac-removed": "1.0.0" });
	assert.deepEqual(envSyncCalls[0].manifestOverride.packages, ["npm:keep-pkg@2.0.0", "npm:mac-removed@1.0.0"]);
	assert.deepEqual(notifications, []);
});

test("lock package apply: packages the env-sync step changed show one restart notice per session; an apply that changed nothing stays silent", async () => {
	const cases = [
		{ language: "en", runtime: "pi-bolt", changed: 2, expected: ["xiegent: updated 2 packages to locked versions — restart pi-bolt to apply"] },
		{ runtime: "pi-bolt", changed: 2, expected: ["xiegent: 패키지 2개를 lock 버전으로 갱신했습니다 — pi-bolt를 다시 시작해야 적용됩니다"] },
		{ runtime: "pi", changed: 1, expected: ["xiegent: 패키지 1개를 lock 버전으로 갱신했습니다 — pi를 다시 시작해야 적용됩니다"] },
		{ runtime: "pi-bolt", changed: 0, expected: [] },
		{ runtime: "pi-bolt", changed: undefined, expected: [] },
	];
	for (const { runtime: piRuntime, changed, expected, language } of cases) {
		resetShared();
		const dirs = makeDirs();
		if (language) fs.writeFileSync(path.join(dirs.agentDir, "xiegent-ui.json"), JSON.stringify({ version: 1, language }));
		// An overlay/ directory keeps the lock step running on a local-only memory repo (Scenario 2-6 skip).
		fs.mkdirSync(path.join(dirs.privateDir, "overlay"), { recursive: true });
		fs.writeFileSync(path.join(dirs.privateDir, "overlay", "settings.overlay.json"), JSON.stringify({ packages: [] }));
		const envSyncCalls = [];
		const runtime = {};
		const pi = fakePi();
		portableEnvExtension(
			baseOpts(dirs, {
				state: runtime,
				platform: { os: "linux", arch: "x64", runtime: piRuntime, homedir: dirs.homedir, env: {}, hasBin: () => false },
				applyEnvSync: async (envOpts) => {
					envSyncCalls.push(envOpts);
					return { level: "info", message: "ok", ...(changed === undefined ? {} : { changed }) };
				},
				runLockSync: async (lockOpts) => {
					await lockOpts.applyPackages({ "npm:pkg-a": "2.0.0", "npm:pkg-b": "1.0.0" });
					return { notices: [] };
				},
			}),
		)(pi.api);
		const { ctx, notifications } = fakeCtx(nextSession());
		start(pi, ctx);
		await runtime.pending;
		// The same session starting again (a /reload) must not repeat the notice.
		start(pi, ctx);
		await runtime.pending;
		assert.equal(envSyncCalls.length, 2, `changed=${changed}: the real applyPackages path reached env-sync on both starts`);
		const restart = notifications.filter((n) => /다시 시작해야|restart pi/.test(n.msg));
		assert.deepEqual(
			restart.map((n) => n.msg),
			expected,
			`runtime=${piRuntime} changed=${changed}`,
		);
		for (const n of restart) assert.equal(n.level, "warning");
	}
});

test("applyEnvSync reports changed 1 for one option-aligned package, then 0 once settings already match", async () => {
	const OPTION_ENTRY = { source: "npm:context-mode", extensions: [], skills: ["skills/context-mode"] };
	const repoDir = tmpDir("xg-startup-envsync-repo-");
	fs.mkdirSync(path.join(repoDir, "config"), { recursive: true });
	fs.writeFileSync(path.join(repoDir, "config", "packages.json"), JSON.stringify({ minPiVersion: "1.4.0", packages: [OPTION_ENTRY] }));
	const agentDir = tmpDir("xg-startup-envsync-agent-");
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ theme: "dark", packages: ["npm:context-mode"] }));
	// piVersion skips the `pi --version` call; the package is already listed, so nothing is installed.
	const opts = { agentDir, repoDir, piVersion: "1.6.0", env: {}, now: Date.now, startupTimeoutMs: 15_000 };
	const first = await applyEnvSync(opts);
	assert.match(first.message, /옵션 정렬 1개/);
	assert.equal(first.changed, 1);
	const second = await applyEnvSync(opts);
	assert.match(second.message, /이미 동기화됨/);
	assert.equal(second.changed, 0);
});

test("child session registers no handler and no push hook", () => {
	const state = resetShared();
	const dirs = makeDirs();
	const pi = fakePi();
	portableEnvExtension(baseOpts(dirs, { env: { PI_TASK_DEPTH: "1" } }))(pi.api);
	assert.equal(pi.handlers.size, 0);
	assert.equal(state.afterMemoryCommit, undefined);
});

test("untracked session (no session id) still runs the steps without startup tracking", async () => {
	const state = resetShared();
	const dirs = makeDirs();
	const runtime = {};
	const order = [];
	const pi = fakePi();
	portableEnvExtension(
		baseOpts(dirs, {
			state: runtime,
			pullMemory: async () => {
				order.push("pull");
				return { status: "local-only", keptCopies: [] };
			},
		}),
	)(pi.api);
	const { ctx, notifications } = fakeCtx(undefined);
	start(pi, ctx);
	await runtime.pending;
	assert.deepEqual(order, ["pull"]);
	assert.equal(state.startupSessionKey, undefined, "no id: steps run without tracking");
	assert.deepEqual(notifications, []);
});

test("?copy=1 and ?copy=2 module copies share the notice-once state", async () => {
	resetShared();
	const dirs = makeDirs();
	const href = pathToFileURL(path.resolve("extensions/xiegent-ux/portable-env/index.ts")).href;
	const copy1 = await import(`${href}?copy=1`);
	const copy2 = await import(`${href}?copy=2`);
	const sid = nextSession();
	const noticePull = async () => ({ status: "offline", keptCopies: [], notice: "xiegent: memory remote offline" });

	const runCopy = async (mod) => {
		const runtime = {};
		const pi = fakePi();
		mod.portableEnvExtension(baseOpts(dirs, { state: runtime, pullMemory: noticePull }))(pi.api);
		const c = fakeCtx(sid);
		start(pi, c.ctx);
		await runtime.pending;
		return c.notifications;
	};
	const n1 = await runCopy(copy1);
	const n2 = await runCopy(copy2);
	assert.equal(n1.length + n2.length, 1, "one notice across both module copies");
});

test("xiegent-ux group registers portable-env immediately before env-sync", () => {
	const src = fs.readFileSync(path.resolve("extensions/xiegent-ux/index.ts"), "utf8");
	const portable = src.indexOf('["portable-env"');
	const envSync = src.indexOf('["env-sync"');
	assert.ok(portable !== -1, "portable-env is registered in the group");
	assert.ok(envSync !== -1, "env-sync is registered in the group");
	assert.ok(portable < envSync, "portable-env session_start runs before env-sync");
	assert.equal(src.slice(portable + 1, envSync).includes('["'), false, "no other sub sits between portable-env and env-sync");
});

function git(cwd, ...args) {
	return execFileSync(
		"git",
		["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args],
		{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

test("end-to-end: real pull + overlay + lock on temp dirs pulls the commit and applies the settings, then stays silent on rerun", async () => {
	resetShared();
	const bare = tmpDir("xg-startup-bare-");
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "--bare", "-q"], {
		cwd: bare,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const pcA = tmpDir("xg-startup-a-");
	ensureRepo(pcA);
	git(pcA, "remote", "add", "origin", bare);
	git(pcA, "push", "-qu", "origin", "main");
	const pcB = tmpDir("xg-startup-b-");
	execFileSync("git", ["clone", "-q", "-b", "main", bare, pcB], { stdio: ["ignore", "pipe", "pipe"] });

	const cwd = tmpDir("xg-startup-work-");
	await applyBatch(pcA, [{ scope: "global", target: "notes/e2e.md", action: "add", text: "E2E\npulled note", cwd }]);
	const overlayDir = path.join(pcA, "overlay");
	fs.mkdirSync(overlayDir, { recursive: true });
	fs.writeFileSync(
		path.join(overlayDir, "settings.overlay.json"),
		JSON.stringify({ defaultProvider: "anthropic", enabledModels: ["anthropic/claude-x"] }),
	);
	fs.writeFileSync(
		path.join(overlayDir, "env-lock.json"),
		JSON.stringify({ schemaVersion: 1, updatedAt: "2026-11-23T00:00:00Z", piBolt: null, packages: {}, piBoltPackages: {} }),
	);
	git(pcA, "add", "--", "overlay/settings.overlay.json", "overlay/env-lock.json");
	git(pcA, "commit", "-qm", "overlay");
	git(pcA, "push", "-q", "origin", "main");
	const remoteHead = git(pcA, "rev-parse", "HEAD");

	const dirs = makeDirs();
	fs.writeFileSync(path.join(dirs.agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth" } }));
	const runtime = {};
	const pi = fakePi();
	portableEnvExtension({
		env: {},
		home: pcB,
		privateDir: pcB,
		agentDir: dirs.agentDir,
		repoDir: dirs.repoDir,
		homedir: dirs.homedir,
		state: runtime,
		piBoltTxtPaths: [],
		platform: { os: "linux", arch: "x64", runtime: "pi", homedir: dirs.homedir, env: {}, hasBin: () => false },
		applyPackages: async () => {
			throw new Error("no package install expected in the e2e case");
		},
		checkRemote: async () => ({ ok: true }),
	})(pi.api);

	const { ctx, notifications } = fakeCtx(nextSession());
	start(pi, ctx);
	await runtime.pending;
	assert.equal(git(pcB, "rev-parse", "HEAD"), remoteHead, "session_start pulled the remote commit");
	assert.ok(fs.existsSync(path.join(pcB, "global", "notes", "e2e.md")), "pulled note present");
	const settings = JSON.parse(fs.readFileSync(path.join(dirs.agentDir, "settings.json"), "utf8"));
	assert.equal(settings.defaultProvider, "anthropic", "overlay settings applied");
	assert.deepEqual(settings.enabledModels, ["anthropic/claude-x"]);
	assert.equal(notifications.length, 1, `only the reload line: ${JSON.stringify(notifications)}`);
	// 자동 다시 로드 하위가 등록되기 전이라 수동 명령을 안내한다.
	assert.equal(notifications[0].msg, MANUAL_NOTICE);

	start(pi, ctx);
	await runtime.pending;
	assert.equal(notifications.length, 1, "idempotent rerun changes nothing and stays silent");
});

// ---------------------------------- overlay 알림: 자동 다시 로드 연결(문구 A) / 꺼짐(기존 문구)

/**
 * The auto-reload handler must be registered in this process for the request to be accepted. It reads the
 * switches from the injected env, so the worker's own PI_TASK_DEPTH must not leak in.
 */
const autoReloadEnv = () => {
	const copy = { ...process.env };
	delete copy.PI_TASK_DEPTH;
	delete copy.XIEGENT_AUTO_RELOAD;
	return copy;
};

async function withAutoReloadSlot(run) {
	const symbol = Symbol.for("xiegent.auto-reload.v1");
	const original = globalThis[symbol];
	delete globalThis[symbol];
	try {
		return await run(getAutoReloadState());
	} finally {
		if (original === undefined) delete globalThis[symbol];
		else globalThis[symbol] = original;
	}
}

function fakeAutoReloadPi() {
	const handlers = new Map();
	const commands = [];
	return {
		api: {
			on: (event, handler) => {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
				return () => {};
			},
			registerTool: () => {},
			registerCommand: (name) => void commands.push(name),
			registerProvider: () => {},
			registerMessageRenderer: () => {},
			registerFlag: () => {},
			registerShortcut: () => {},
			sendMessage: async () => {},
			sendUserMessage: () => {},
		},
	};
}

const AUTO_NOTICE = "xiegent: 비공개 설정을 적용했습니다 — 첫 답이 끝나면 자동으로 다시 로드합니다";
const MANUAL_NOTICE = "xiegent: 비공개 설정을 적용했습니다 — /reload를 실행하세요";

async function overlayStartup({ autoReload, language }) {
	const dirs = makeDirs();
	if (language) fs.writeFileSync(path.join(dirs.agentDir, "xiegent-ui.json"), JSON.stringify({ version: 1, language }));
	const runtime = {};
	const pi = fakePi();
	portableEnvExtension(baseOpts(dirs, { state: runtime, applyOverlay: async () => ({ linked: [], written: ["settings.json"], skipped: [], warnings: [] }) }))(
		pi.api,
	);
	if (autoReload) {
		const ar = fakeAutoReloadPi();
		createAutoReload({ codeDir: dirs.repoDir, agentDir: dirs.agentDir, env: autoReloadEnv() })(ar.api);
	}
	const { ctx, notifications } = fakeCtx(nextSession());
	start(pi, ctx);
	await runtime.pending;
	return { notifications };
}

test("overlay changed: 자동 다시 로드가 등록돼 있으면 한국어 문구로 알리고 요청을 남긴다", async () => {
	await withAutoReloadSlot(async (state) => {
		resetShared();
		const { notifications } = await overlayStartup({ autoReload: true });
		assert.deepEqual(
			notifications.map((n) => n.msg),
			[AUTO_NOTICE],
		);
		assert.equal(state.forced, true, "첫 답이 끝난 settle에 다시 로드할 요청을 남긴다");
	});
});

test("overlay changed: XIEGENT_AUTO_RELOAD=off면 수동 다시 로드 안내만 하고 요청은 없다", async () => {
	await withAutoReloadSlot(async (state) => {
		resetShared();
		const dirs = makeDirs();
		const runtime = {};
		const pi = fakePi();
		portableEnvExtension(
			baseOpts(dirs, { state: runtime, applyOverlay: async () => ({ linked: [], written: ["settings.json"], skipped: [], warnings: [] }) }),
		)(pi.api);
		const ar = fakeAutoReloadPi();
		createAutoReload({ codeDir: dirs.repoDir, agentDir: dirs.agentDir, env: { ...autoReloadEnv(), XIEGENT_AUTO_RELOAD: "off" } })(ar.api);
		assert.equal(requestAutoReload(), false, "꺼짐: 핸들러가 등록되지 않아 요청을 받지 않는다");

		const { ctx, notifications } = fakeCtx(nextSession());
		start(pi, ctx);
		await runtime.pending;
		assert.deepEqual(
			notifications.map((n) => n.msg),
			[MANUAL_NOTICE],
		);
		assert.equal(state.forced, false);
		assert.equal(state.registered, false);
	});
});

test("overlay changed: auto-reload 하위가 로드되지 않았으면 수동 다시 로드 안내만 하고 요청은 없다", async () => {
	await withAutoReloadSlot(async (state) => {
		resetShared();
		const dirs = makeDirs();
		const runtime = {};
		const pi = fakePi();
		portableEnvExtension(
			baseOpts(dirs, { state: runtime, applyOverlay: async () => ({ linked: [], written: ["settings.json"], skipped: [], warnings: [] }) }),
		)(pi.api);
		assert.equal(requestAutoReload(), false, "핸들러가 없는 프로세스에서는 요청을 받지 않는다");
		const { ctx, notifications } = fakeCtx(nextSession());
		start(pi, ctx);
		await runtime.pending;
		assert.deepEqual(
			notifications.map((n) => n.msg),
			[MANUAL_NOTICE],
		);
		assert.equal(state.forced, false);
		assert.equal(state.registered, false);
	});
});

test("an English startup distinguishes a queued reload from the /reload action", async () => {
	for (const autoReload of [true, false]) {
		await withAutoReloadSlot(async (state) => {
			resetShared();
			const { notifications } = await overlayStartup({ autoReload, language: "en" });
			assert.equal(state.forced, autoReload);
			assert.deepEqual(notifications.map((item) => item.msg), [autoReload
				? "xiegent: private overlay applied — reloading automatically after the first reply"
				: "xiegent: private overlay applied — run /reload"]);
		});
	}
});
