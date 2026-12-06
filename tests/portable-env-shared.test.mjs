// Shared portable env contract (extensions/shared/portable-env.ts, private design notes):
// globalThis state shared across loader copies, one notice per kind per session, the startup
// ready promise with its timeout, the private dir lookup, the local state file, `when`, and package ids.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE_PATH = path.join(HERE, "..", "extensions", "shared", "portable-env.ts");

// Two copies, like two extensions loading the same module through separate jiti loaders.
const a = await import(pathToFileURL(MODULE_PATH).href + "?copy=1");
const b = await import(pathToFileURL(MODULE_PATH).href + "?copy=2");

const KEY = a.PORTABLE_ENV_STATE_KEY;

function clearState() {
	delete globalThis[KEY];
}
beforeEach(clearState);
afterEach(clearState);

function tmpDir(prefix) {
	return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function ctx(overrides = {}) {
	return {
		os: "linux",
		arch: "x64",
		runtime: "pi",
		homedir: "/home/u",
		env: {},
		hasBin: () => false,
		...overrides,
	};
}

test("two loader copies share one state object and one notice per kind per session", () => {
	assert.equal(a.PORTABLE_ENV_STATE_KEY, b.PORTABLE_ENV_STATE_KEY);
	assert.equal(a.noteOnce("s1", "offline"), true);
	assert.equal(b.noteOnce("s1", "offline"), false, "the second copy must see the first copy's notice");
	assert.equal(b.noteOnce("s1", "conflict"), true, "another kind is separate");
	assert.equal(a.noteOnce("s2", "offline"), true, "another session is separate");
	assert.equal(a.getPortableEnvState(), b.getPortableEnvState(), "same object, updated in place");
});

test("a foreign value under the key is replaced by a fresh state", () => {
	globalThis[KEY] = { noticesShown: "not a set" };
	const s = a.getPortableEnvState();
	assert.ok(s.noticesShown instanceof Set);
	assert.equal(a.noteOnce("s", "k"), true);
});

test("awaitStartupReady waits for the tracked session and returns once beginStartup's done runs", async () => {
	const done = a.beginStartup("s1");
	let finished = false;
	const waiting = b.awaitStartupReady("s1", 5_000).then(() => {
		finished = true;
	});
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(finished, false, "must still wait before done()");
	done();
	await waiting;
	assert.equal(finished, true);
});

test("awaitStartupReady returns at once with no startup or another session, and falls back on timeout", async () => {
	const t0 = Date.now();
	await a.awaitStartupReady("none", 5_000);
	assert.ok(Date.now() - t0 < 1_000, "no tracked startup returns at once");
	a.beginStartup("s1");
	const t1 = Date.now();
	await a.awaitStartupReady("other", 5_000);
	assert.ok(Date.now() - t1 < 1_000, "another session returns at once");
	const t2 = Date.now();
	await a.awaitStartupReady("s1", 50);
	const waited = Date.now() - t2;
	assert.ok(waited >= 40 && waited < 2_000, `timeout fallback after ~50 ms, waited ${waited}`);
});

test("resolvePrivateDir: XIEGENT_PRIVATE_DIR, then XIEGENT_MEMORY_HOME, then ~/.xiegent/memory; empty counts as unset", () => {
	assert.equal(a.resolvePrivateDir({ XIEGENT_PRIVATE_DIR: "/p", XIEGENT_MEMORY_HOME: "/m" }, "/h"), "/p");
	assert.equal(a.resolvePrivateDir({ XIEGENT_PRIVATE_DIR: "", XIEGENT_MEMORY_HOME: "/m" }, "/h"), "/m");
	assert.equal(a.resolvePrivateDir({ XIEGENT_MEMORY_HOME: "" }, "/h"), path.join("/h", ".xiegent", "memory"));
	assert.equal(a.resolvePrivateDir({}, "/h"), path.join("/h", ".xiegent", "memory"));
});

test("existingOverlayDir: only a real overlay directory counts", () => {
	const root = tmpDir("pe-overlay-");
	assert.equal(a.existingOverlayDir(root), undefined, "missing");
	fs.writeFileSync(path.join(root, "overlay"), "x");
	assert.equal(a.existingOverlayDir(root), undefined, "a file is not an overlay dir");
	fs.unlinkSync(path.join(root, "overlay"));
	fs.mkdirSync(path.join(root, "overlay"));
	assert.equal(a.existingOverlayDir(root), path.join(root, "overlay"));
});

test("local state: missing, corrupt, then atomic update with mode 0600 and merged fields", () => {
	const agent = tmpDir("pe-agent-");
	assert.deepEqual(a.readEnvLocalState(agent), { state: { schemaVersion: 1 }, exists: false, corrupt: false });
	fs.writeFileSync(path.join(agent, a.ENV_STATE_FILE), "{broken");
	assert.deepEqual(a.readEnvLocalState(agent), { state: { schemaVersion: 1 }, exists: true, corrupt: true });
	fs.writeFileSync(path.join(agent, a.ENV_STATE_FILE), JSON.stringify({ schemaVersion: 2 }));
	assert.equal(a.readEnvLocalState(agent).corrupt, true, "an unknown schemaVersion is not trusted");

	a.updateEnvLocalState(agent, { pinnedPrivateRemote: "github.com/o/private" });
	const second = a.updateEnvLocalState(agent, { verifiedPrivate: true });
	assert.deepEqual(second, { schemaVersion: 1, pinnedPrivateRemote: "github.com/o/private", verifiedPrivate: true });
	assert.deepEqual(a.readEnvLocalState(agent), { state: second, exists: true, corrupt: false });
	const leftovers = fs.readdirSync(agent).filter((n) => n.endsWith(".tmp"));
	assert.deepEqual(leftovers, [], "no tmp file left behind");
	if (process.platform !== "win32") {
		assert.equal(fs.statSync(path.join(agent, a.ENV_STATE_FILE)).mode & 0o777, 0o600);
	}
});

test("detectRuntime: /$bunfs/ argv[1] is pi-bolt, anything else is pi", () => {
	assert.equal(a.detectRuntime("/$bunfs/root/pi-bolt"), "pi-bolt");
	assert.equal(a.detectRuntime("C:/Users/u/.pi/agent/bin/pi"), "pi");
	assert.equal(a.detectRuntime(undefined), "pi");
});

test("evalWhen: AND across keys, OR inside a key, empty arrays fail, wrong shapes fail", () => {
	const linuxPi = ctx();
	assert.equal(a.evalWhen(undefined, linuxPi), true);
	assert.equal(a.evalWhen({}, linuxPi), true);
	assert.equal(a.evalWhen({ os: ["win32", "linux"] }, linuxPi), true);
	assert.equal(a.evalWhen({ os: ["win32", "darwin"] }, linuxPi), false);
	assert.equal(a.evalWhen({ os: [] }, linuxPi), false, "an empty array matches nothing");
	assert.equal(a.evalWhen({ os: ["linux"], runtime: ["pi-bolt"] }, linuxPi), false, "keys AND together");
	assert.equal(a.evalWhen({ runtime: ["pi-bolt"] }, ctx({ runtime: "pi-bolt" })), true);
	assert.equal(a.evalWhen({ env: ["ORCA_X", "ORCA_Y"] }, ctx({ env: { ORCA_Y: "1" } })), true);
	assert.equal(a.evalWhen({ env: ["ORCA_X"] }, ctx({ env: { ORCA_X: "" } })), false, "an empty variable is unset");
	assert.equal(a.evalWhen({ bin: ["adb"] }, ctx({ hasBin: (n) => n === "adb" })), true);
	assert.equal(a.evalWhen({ bin: ["adb"] }, linuxPi), false);
	assert.equal(a.evalWhen({ os: "linux" }, linuxPi), false, "a non-array value fails closed");
	assert.equal(a.evalWhen(["linux"], linuxPi), false, "an array condition fails closed");
});

test("hasBinOnPath finds a file on PATH and rejects names with separators or NUL", () => {
	const dir = tmpDir("pe-bin-");
	const name = process.platform === "win32" ? "fakebin.cmd" : "fakebin";
	fs.writeFileSync(path.join(dir, name), "");
	const sep = process.platform === "win32" ? ";" : ":";
	const env = { PATH: `${dir}${sep}`, PATHEXT: ".CMD" };
	assert.equal(a.hasBinOnPath("fakebin", env), true);
	assert.equal(a.hasBinOnPath("missingbin", env), false);
	assert.equal(a.hasBinOnPath("../fakebin", env), false);
	assert.equal(a.hasBinOnPath("fake\u0000bin", env), false);
});

test("packageId drops -, npm version (keeping the scope @) and git ref", () => {
	assert.equal(a.packageId("npm:pi-ask-user"), "npm:pi-ask-user");
	assert.equal(a.packageId("npm:opensec-pi-todo@2.13.1"), "npm:opensec-pi-todo");
	assert.equal(a.packageId("npm:@example/pi-example-a"), "npm:@example/pi-example-a");
	assert.equal(a.packageId("npm:@example/pi-provider-x@3.1.12"), "npm:@example/pi-provider-x");
	assert.equal(a.packageId("-npm:pi-web-access"), "npm:pi-web-access");
	assert.equal(a.packageId("git:github.com/inhyoe/pi-stereo-view@2aae6fe"), "git:github.com/inhyoe/pi-stereo-view");
	assert.equal(a.packageId("git:github.com/code-yeongyu/pi-webfetch"), "git:github.com/code-yeongyu/pi-webfetch");
	assert.equal(a.packageEntrySpec({ source: "npm:context-mode", extensions: [] }), "npm:context-mode");
	assert.equal(a.packageEntrySpec("npm:x"), "npm:x");
});
