// R7 env-sync layering (extensions/xiegent-ux/env-sync/*, docs/specs/2026-11-23-portable-env-design.md):
// resolveEffectiveManifest over public + private overlay + lock, manifestOverride on checkEnvDrift and
// applyEnvSync (old behavior when absent), buildExportCandidates routing new packages to the private
// side, and the session_start drift notice waiting for the portable-env startup steps.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpDir } from "./tmp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SYNC = await import(pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-ux", "env-sync", "sync.ts")).href);
const INDEX = await import(pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-ux", "env-sync", "index.ts")).href);
const SHARED = await import(
	pathToFileURL(path.join(HERE, "..", "extensions", "shared", "portable-env.ts")).href + "?integration=1"
);

const NO_PRIVATE = { XIEGENT_PRIVATE_DIR: tmpDir("envsync-no-private-") };

const PUBLIC_PACKAGES = ["npm:pi-example-b", "npm:pi-example-a"];

function platform(overrides = {}) {
	return {
		os: "linux",
		arch: "x64",
		runtime: "pi",
		homedir: "/home/u",
		env: NO_PRIVATE,
		hasBin: () => false,
		...overrides,
	};
}

function writeJson(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function setupRepo({ packages = PUBLIC_PACKAGES, minPiVersion = "1.4.0" } = {}) {
	const repoDir = tmpDir("envsync-int-repo-");
	writeJson(path.join(repoDir, "config", "packages.json"), { minPiVersion, packages });
	return repoDir;
}

function setupAgent(packages, extra = {}) {
	const agentDir = tmpDir("envsync-int-agent-");
	writeJson(path.join(agentDir, "settings.json"), { theme: "dark", packages, ...extra });
	return agentDir;
}

function setupPrivate() {
	const privateDir = tmpDir("envsync-int-private-");
	writeJson(path.join(privateDir, "overlay", "settings.overlay.json"), {
		defaultProvider: "anthropic",
		packages: ["npm:@llblab/pi-telegram", { source: "npm:win-only-pkg", when: { os: ["win32"] } }],
	});
	writeJson(path.join(privateDir, "overlay", "env-lock.json"), {
		schemaVersion: 1,
		packages: { "npm:pi-example-b": { version: "2.0.1", source: "public" } },
	});
	return privateDir;
}

test("resolveEffectiveManifest: without privateDir or overlay it gives exactly the public packages (7-1)", () => {
	const repoDir = setupRepo();
	const publicManifestPath = path.join(repoDir, "config", "packages.json");

	const direct = SYNC.checkEnvDrift({
		agentDir: setupAgent(PUBLIC_PACKAGES),
		repoDir,
		piVersion: "1.6.0",
		env: NO_PRIVATE,
		now: Date.now,
		startupTimeoutMs: 15_000,
	});
	assert.equal(direct.ok, true);

	for (const privateDir of [undefined, tmpDir("envsync-int-noprivate-")]) {
		const manifest = SYNC.resolveEffectiveManifest({ publicManifestPath, privateDir, platform: platform() });
		assert.deepEqual(manifest, { minPiVersion: "1.4.0", packages: PUBLIC_PACKAGES, skipped: [] });

		const overridden = SYNC.checkEnvDrift({
			agentDir: setupAgent(PUBLIC_PACKAGES),
			repoDir,
			piVersion: "1.6.0",
			env: NO_PRIVATE,
			now: Date.now,
			startupTimeoutMs: 15_000,
			manifestOverride: manifest,
		});
		assert.deepEqual(
			{ missing: overridden.missing, pinMismatch: overridden.pinMismatch, hasDrift: overridden.hasDrift },
			{ missing: direct.missing, pinMismatch: direct.pinMismatch, hasDrift: direct.hasDrift },
		);
		assert.equal(overridden.hasDrift, false);
	}
});

test("resolveEffectiveManifest: public + overlay + lock, when-filtered for linux and skipping win-only packages (7-2)", () => {
	const repoDir = setupRepo();
	const privateDir = setupPrivate();
	const publicManifestPath = path.join(repoDir, "config", "packages.json");

	const linux = SYNC.resolveEffectiveManifest({ publicManifestPath, privateDir, platform: platform() });
	assert.deepEqual(linux.packages, ["npm:pi-example-b@2.0.1", "npm:pi-example-a", "npm:@llblab/pi-telegram"]);
	assert.deepEqual(linux.skipped, [{ id: "npm:win-only-pkg", reason: "when not met (overlay)" }]);

	const win = SYNC.resolveEffectiveManifest({ publicManifestPath, privateDir, platform: platform({ os: "win32" }) });
	assert.deepEqual(win.packages, [
		"npm:pi-example-b@2.0.1",
		"npm:pi-example-a",
		"npm:@llblab/pi-telegram",
		{ source: "npm:win-only-pkg" },
	]);
	assert.deepEqual(win.skipped, []);
});

test("checkEnvDrift: a missing private package drifts while the OS-skipped one is never reported (7-2)", () => {
	const repoDir = setupRepo();
	const privateDir = setupPrivate();
	const manifestOverride = SYNC.resolveEffectiveManifest({
		publicManifestPath: path.join(repoDir, "config", "packages.json"),
		privateDir,
		platform: platform(),
	});

	const report = SYNC.checkEnvDrift({
		agentDir: setupAgent([...PUBLIC_PACKAGES, "npm:pi-example-b@2.0.1"]),
		repoDir,
		piVersion: "1.6.0",
		env: NO_PRIVATE,
		now: Date.now,
		startupTimeoutMs: 15_000,
		manifestOverride,
	});
	assert.deepEqual(
		report.missing.map((m) => m.source),
		["npm:@llblab/pi-telegram"],
	);
	assert.equal(report.hasDrift, true);
	assert.equal(
		report.missing.some((m) => m.source.includes("win-only-pkg")),
		false,
	);
});

test("checkEnvDrift: manifestOverride replaces config/packages.json instead of reading it", () => {
	const repoDir = setupRepo();
	fs.rmSync(path.join(repoDir, "config", "packages.json"));
	const agentDir = setupAgent(["npm:pi-example-b"]);

	const report = SYNC.checkEnvDrift({
		agentDir,
		repoDir,
		piVersion: "1.6.0",
		env: NO_PRIVATE,
		now: Date.now,
		startupTimeoutMs: 15_000,
		manifestOverride: { minPiVersion: "1.4.0", packages: ["npm:pi-example-b"], skipped: [] },
	});
	assert.equal(report.ok, true);
	assert.deepEqual(report.missing, []);
	assert.equal(report.hasDrift, false);

	const withoutOverride = SYNC.checkEnvDrift({ agentDir, repoDir, piVersion: "1.6.0", env: NO_PRIVATE, now: Date.now, startupTimeoutMs: 15_000 });
	assert.equal(withoutOverride.ok, false);
});

test("buildExportCandidates: with a private overlay connected every new package routes to private (7-3)", () => {
	const repoDir = setupRepo();
	const agentDir = setupAgent([...PUBLIC_PACKAGES, "npm:@llblab/pi-telegram"]);

	const legacy = SYNC.buildExportCandidates(agentDir, repoDir);
	assert.deepEqual(legacy, { ok: true, candidates: ["npm:@llblab/pi-telegram"] });

	const routed = SYNC.buildExportCandidates(agentDir, repoDir, { privateOverlay: { packages: [] } });
	assert.deepEqual(routed.candidates, ["npm:@llblab/pi-telegram"]);
	assert.deepEqual(routed.routedCandidates, [{ spec: "npm:@llblab/pi-telegram", target: "private" }]);
	assert.equal(
		routed.routedCandidates.filter((c) => c.target === "public").length,
		0,
	);
});

test("buildExportCandidates: packages already listed in the private overlay are not candidates", () => {
	const repoDir = setupRepo();
	const agentDir = setupAgent([...PUBLIC_PACKAGES, "npm:@llblab/pi-telegram"]);

	const routed = SYNC.buildExportCandidates(agentDir, repoDir, {
		privateOverlay: { packages: ["npm:@llblab/pi-telegram"] },
	});
	assert.deepEqual(routed.candidates, []);
	assert.deepEqual(routed.routedCandidates, []);
});

test("option-bearing public entry: drift is reported with and without manifestOverride, and applyEnvSync aligns it (R7.2/R7.3)", async () => {
	const OPTION_ENTRY = { source: "npm:context-mode", extensions: [], skills: ["skills/context-mode"] };
	const repoDir = setupRepo({ packages: [OPTION_ENTRY] });
	const publicManifestPath = path.join(repoDir, "config", "packages.json");
	const agentDir = setupAgent(["npm:context-mode"]);
	const baseOpts = { agentDir, repoDir, piVersion: "1.6.0", env: NO_PRIVATE, now: Date.now, startupTimeoutMs: 15_000 };

	const direct = SYNC.checkEnvDrift(baseOpts);
	assert.equal(direct.optionMismatch.length, 1);
	assert.equal(direct.hasDrift, true);

	const noOverlay = SYNC.resolveEffectiveManifest({ publicManifestPath, platform: platform() });
	assert.deepEqual(noOverlay.packages, [OPTION_ENTRY]);

	const privateDir = tmpDir("envsync-int-private-opts-");
	writeJson(path.join(privateDir, "overlay", "settings.overlay.json"), { packages: [] });
	const manifestOverride = SYNC.resolveEffectiveManifest({ publicManifestPath, privateDir, platform: platform() });
	assert.deepEqual(manifestOverride.packages, [OPTION_ENTRY]);

	const overridden = SYNC.checkEnvDrift({ ...baseOpts, manifestOverride });
	assert.equal(overridden.optionMismatch.length, 1);
	assert.equal(overridden.hasDrift, true);

	const outcome = await SYNC.applyEnvSync({ ...baseOpts, manifestOverride });
	assert.match(outcome.message, /옵션 정렬 1개/);
	const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
	assert.deepEqual(settings.packages, [OPTION_ENTRY]);
});

test("resolveEffectiveManifest: a top-level -<spec> overlay entry removes the public package with no invalid spec (R1.3)", () => {
	const repoDir = setupRepo({ packages: ["npm:pi-web-access", "npm:pi-example-b"] });
	const privateDir = tmpDir("envsync-int-private-minus-");
	writeJson(path.join(privateDir, "overlay", "settings.overlay.json"), { packages: ["-npm:pi-web-access"] });

	const manifestOverride = SYNC.resolveEffectiveManifest({
		publicManifestPath: path.join(repoDir, "config", "packages.json"),
		privateDir,
		platform: platform(),
	});
	assert.deepEqual(manifestOverride.packages, ["npm:pi-example-b"]);

	const report = SYNC.checkEnvDrift({
		agentDir: setupAgent(["npm:pi-example-b"]),
		repoDir,
		piVersion: "1.6.0",
		env: NO_PRIVATE,
		now: Date.now,
		startupTimeoutMs: 15_000,
		manifestOverride,
	});
	assert.deepEqual(report.invalidSpecs, []);
	assert.deepEqual(report.missing, []);
	assert.equal(report.hasDrift, false);
});

test("resolveEffectiveManifest: the lock ref replaces an older pinned ref on the public spec (R3)", () => {
	const repoDir = setupRepo({ packages: ["git:github.com/inhyoe/pi-stereo-view@2aae6fe"] });
	const privateDir = tmpDir("envsync-int-private-lock-");
	writeJson(path.join(privateDir, "overlay", "settings.overlay.json"), { packages: [] });
	writeJson(path.join(privateDir, "overlay", "env-lock.json"), {
		schemaVersion: 1,
		packages: { "git:github.com/inhyoe/pi-stereo-view": { ref: "3bbbbbb", source: "private" } },
	});

	const manifest = SYNC.resolveEffectiveManifest({
		publicManifestPath: path.join(repoDir, "config", "packages.json"),
		privateDir,
		platform: platform(),
	});
	assert.deepEqual(manifest.packages, ["git:github.com/inhyoe/pi-stereo-view@3bbbbbb"]);
});

test("buildExportCandidates: missing settings with a private overlay still returns routedCandidates, and one identity function matches .git specs", () => {
	const repoDir = setupRepo();
	const noSettings = tmpDir("envsync-int-nosettings-");
	assert.deepEqual(SYNC.buildExportCandidates(noSettings, repoDir), { ok: true, candidates: [] });
	assert.deepEqual(SYNC.buildExportCandidates(noSettings, repoDir, { privateOverlay: { packages: [] } }), {
		ok: true,
		candidates: [],
		routedCandidates: [],
	});

	const agentDir = setupAgent([...PUBLIC_PACKAGES, "git:github.com/o/r"]);
	const routed = SYNC.buildExportCandidates(agentDir, repoDir, {
		privateOverlay: { packages: ["git:github.com/o/r.git@abc1234"] },
	});
	assert.deepEqual(routed.candidates, []);
	assert.deepEqual(routed.routedCandidates, []);
});

function fakePi() {
	const handlers = new Map();
	const commands = new Map();
	return {
		api: {
			on: (event, handler) => {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
				return () => {};
			},
			registerTool: () => {},
			registerCommand: (name, def) => void commands.set(name, def),
			registerProvider: () => {},
			registerMessageRenderer: () => {},
			registerFlag: () => {},
			registerShortcut: () => {},
			sendMessage: async () => {},
			sendUserMessage: () => {},
		},
		handlers,
		commands,
	};
}

function fakeCtx(sessionId) {
	const notifications = [];
	const ctx = { ui: { notify: (msg, level) => void notifications.push({ msg, level }) } };
	if (sessionId) ctx.sessionManager = { getSessionId: () => sessionId };
	return { ctx, notifications };
}

test("session_start: one handler, and the drift notice waits for the portable-env startup steps (R7.4)", async () => {
	const KEY = SHARED.PORTABLE_ENV_STATE_KEY;
	const repoDir = setupRepo();
	const agentDir = setupAgent(["npm:pi-example-b"]);

	const pi = fakePi();
	const state = { notifiedKeys: new Set() };
	INDEX.envSyncExtension({ agentDir, repoDir, piVersion: "1.6.0", env: NO_PRIVATE, state, startupTimeoutMs: 15_000 })(pi.api);
	assert.equal(pi.handlers.get("session_start").length, 1);
	assert.equal(pi.handlers.get("session_start")[0] && pi.handlers.size, 1);

	const sid = "ses-startup-waits";
	const done = SHARED.beginStartup(sid);
	const { ctx, notifications } = fakeCtx(sid);
	// pi awaits each session_start handler in turn (runner.js emit): the handler must return at once
	// and wait in the background, or every later extension's session_start is held.
	const returnedAt = Date.now();
	assert.equal(await pi.handlers.get("session_start")[0]({ type: "session_start", reason: "startup" }, ctx), undefined);
	assert.ok(Date.now() - returnedAt < 50, "the handler must not hold session_start while startup runs");
	assert.ok(state.pending instanceof Promise, "the drift check runs in the background");

	// Startup steps 1-2 still running (they align the lock): no drift notice yet.
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.deepEqual(notifications, []);

	// Steps 1-2 finish: the drift check runs and reports the remaining mismatch only.
	done();
	await state.pending;
	assert.equal(notifications.length, 1);
	assert.match(notifications[0].msg, /누락 패키지 1개\(pi-example-a\)/);
	delete globalThis[KEY];
});

test("session_start: a tracked startup that never finishes falls back to the injected timeout, untracked is immediate", async () => {
	const KEY = SHARED.PORTABLE_ENV_STATE_KEY;
	const repoDir = setupRepo();
	const agentDir = setupAgent(["npm:pi-example-b"]);

	const pi = fakePi();
	const state = { notifiedKeys: new Set() };
	INDEX.envSyncExtension({ agentDir, repoDir, piVersion: "1.6.0", env: NO_PRIVATE, state, startupTimeoutMs: 60 })(pi.api);
	const onStart = pi.handlers.get("session_start")[0];

	const sid = "ses-startup-hangs";
	SHARED.beginStartup(sid); // never resolved
	const hanging = fakeCtx(sid);
	const startedAt = Date.now();
	await onStart({ type: "session_start", reason: "startup" }, hanging.ctx);
	assert.ok(Date.now() - startedAt < 50, "a hanging startup must not hold session_start");
	assert.deepEqual(hanging.notifications, [], "the notice waits in the background");
	await state.pending;
	const waited = Date.now() - startedAt;
	assert.equal(hanging.notifications.length, 1);
	assert.ok(waited >= 50, `the drift notice must wait for the fallback, waited ${waited} ms`);

	const untracked = fakeCtx("ses-startup-none");
	const untrackedStart = Date.now();
	await onStart({ type: "session_start", reason: "startup" }, untracked.ctx);
	assert.equal(untracked.notifications.length, 1);
	assert.ok(Date.now() - untrackedStart < 50, "no tracked startup means no wait");

	const noSession = fakeCtx();
	await onStart({ type: "session_start", reason: "startup" }, noSession.ctx);
	assert.equal(noSession.notifications.length, 1);
	delete globalThis[KEY];
});

test("env-sync factory: a connected overlay layers session_start, --check and --export; without one the old behavior stays", async () => {
	const repoDir = setupRepo();
	const privateDir = tmpDir("envsync-int-factory-private-");
	writeJson(path.join(privateDir, "overlay", "settings.overlay.json"), { packages: ["npm:@llblab/pi-telegram"] });

	const withPi = fakePi();
	INDEX.envSyncExtension({
		agentDir: setupAgent(PUBLIC_PACKAGES),
		repoDir,
		piVersion: "1.6.0",
		env: { XIEGENT_PRIVATE_DIR: privateDir },
		state: { notifiedKeys: new Set() },
	})(withPi.api);
	const started = fakeCtx();
	await withPi.handlers.get("session_start")[0]({ type: "session_start", reason: "startup" }, started.ctx);
	assert.equal(started.notifications.length, 1);
	assert.match(started.notifications[0].msg, /@llblab\/pi-telegram/);

	const checked = fakeCtx();
	await withPi.commands.get("xiegent-sync").handler("--check", checked.ctx);
	assert.match(checked.notifications[0].msg, /npm:@llblab\/pi-telegram/);

	const exportPi = fakePi();
	INDEX.envSyncExtension({
		agentDir: setupAgent([...PUBLIC_PACKAGES, "npm:@llblab/pi-telegram", "npm:brand-new-pkg"]),
		repoDir,
		piVersion: "1.6.0",
		env: { XIEGENT_PRIVATE_DIR: privateDir },
		state: { notifiedKeys: new Set() },
	})(exportPi.api);
	const exported = fakeCtx();
	await exportPi.commands.get("xiegent-sync").handler("--export", exported.ctx);
	assert.match(exported.notifications[0].msg, /npm:brand-new-pkg/);
	assert.doesNotMatch(exported.notifications[0].msg, /pi-telegram/);

	const plainPi = fakePi();
	INDEX.envSyncExtension({
		agentDir: setupAgent([...PUBLIC_PACKAGES, "npm:@llblab/pi-telegram"]),
		repoDir,
		piVersion: "1.6.0",
		env: { XIEGENT_PRIVATE_DIR: tmpDir("envsync-int-factory-nooverlay-") },
		state: { notifiedKeys: new Set() },
	})(plainPi.api);
	const plainExport = fakeCtx();
	await plainPi.commands.get("xiegent-sync").handler("--export", plainExport.ctx);
	assert.match(plainExport.notifications[0].msg, /npm:@llblab\/pi-telegram/);
});
