// Orca binary discovery and availability (extensions/shared/orca-install.ts):
// findOrcaBin, isOrcaInstalled, isOrcaSessionActive, isOrcaAvailable.
// Uses real temp files built via path.join so tests pass on Windows, Linux, and macOS alike.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import {
	findOrcaBin,
	hasOrcaManagedCopy,
	isOrcaAvailable,
	isOrcaInstalled,
	isOrcaSessionActive,
} from "../extensions/shared/orca-install.ts";
import orcaAgentStatus from "../extensions/orca-agent-status.ts";
import orcaPrefill from "../extensions/orca-prefill.ts";
import orcaTitlebarSpinner from "../extensions/orca-titlebar-spinner.ts";

const dirs = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(prefix = "xg-orca-install-") {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	dirs.push(d);
	return d;
}

function makeFile(dir, name, mode = 0o755) {
	const p = path.join(dir, name);
	fs.writeFileSync(p, "#!/bin/sh\nexit 0\n");
	if (process.platform !== "win32") fs.chmodSync(p, mode);
	return p;
}

describe("findOrcaBin / isOrcaInstalled: XIEGENT_ORCA_BIN override", () => {
	test("valid executable file in XIEGENT_ORCA_BIN is returned without consulting PATH", () => {
		const dir = mkTmp();
		const bin = makeFile(dir, process.platform === "win32" ? "custom-orca.exe" : "custom-orca", 0o755);
		const env = { XIEGENT_ORCA_BIN: bin, PATH: "" };
		assert.equal(findOrcaBin(env, process.platform), bin);
		assert.equal(isOrcaInstalled(env, process.platform), true);
	});

	test("empty or whitespace-only XIEGENT_ORCA_BIN forces not-installed even when PATH has orca", () => {
		const dir = mkTmp();
		makeFile(dir, process.platform === "win32" ? "orca.exe" : "orca", 0o755);
		for (const val of ["", "   ", "\t\n"]) {
			const env = { XIEGENT_ORCA_BIN: val, PATH: dir, PATHEXT: ".EXE;.CMD" };
			assert.equal(findOrcaBin(env, process.platform), undefined, JSON.stringify(val));
			assert.equal(isOrcaInstalled(env, process.platform), false, JSON.stringify(val));
		}
	});

	test("non-existent path or directory path in XIEGENT_ORCA_BIN returns undefined (no PATH fallback)", () => {
		const dir = mkTmp();
		makeFile(dir, process.platform === "win32" ? "orca.exe" : "orca", 0o755);
		const sub = path.join(dir, "subdir");
		fs.mkdirSync(sub);
		const missing = path.join(dir, "does-not-exist");
		for (const bad of [missing, sub]) {
			const env = { XIEGENT_ORCA_BIN: bad, PATH: dir, PATHEXT: ".EXE;.CMD" };
			assert.equal(findOrcaBin(env, process.platform), undefined, bad);
			assert.equal(isOrcaInstalled(env, process.platform), false, bad);
		}
	});

	test("POSIX non-executable file (0o644) in XIEGENT_ORCA_BIN is rejected", { skip: process.platform === "win32" }, () => {
		const dir = mkTmp();
		const bin = makeFile(dir, "orca", 0o644);
		assert.equal(findOrcaBin({ XIEGENT_ORCA_BIN: bin }, "linux"), undefined);
		assert.equal(isOrcaInstalled({ XIEGENT_ORCA_BIN: bin }, "linux"), false);
	});
});

describe("findOrcaBin / isOrcaInstalled: PATH discovery", () => {
	test("empty or missing PATH returns undefined", () => {
		for (const env of [{}, { PATH: "" }, { PATH: "   " }]) {
			assert.equal(findOrcaBin(env, "win32"), undefined, JSON.stringify(env));
			assert.equal(findOrcaBin(env, "linux"), undefined, JSON.stringify(env));
			assert.equal(isOrcaInstalled(env, process.platform), false, JSON.stringify(env));
		}
	});

	test("Windows PATH honors PATHEXT case-insensitively (both .EXE and lowercase .exe / .cmd)", () => {
		const dir1 = mkTmp("xg-orca-win1-");
		const dir2 = mkTmp("xg-orca-win2-");
		const exeLower = makeFile(dir1, "orca.exe");
		const cmdLower = makeFile(dir2, "orca.cmd");

		// PATHEXT uppercase .EXE finds lowercase orca.exe (important on case-sensitive FS too).
		const env1 = { PATH: `${dir1};${dir2}`, PATHEXT: ".EXE;.CMD" };
		assert.equal(findOrcaBin(env1, "win32"), exeLower);
		assert.equal(isOrcaInstalled(env1, "win32"), true);

		// Mixed-case PATHEXT finds orca.cmd when dir1 has no matching extension.
		const env2 = { Path: `"${dir2}"`, PATHEXT: ".EXE;.cmd" };
		assert.equal(findOrcaBin(env2, "win32"), cmdLower);
		assert.equal(isOrcaInstalled(env2, "win32"), true);

		// A directory named orca.exe on PATH is ignored; falls through to dir2.
		const dirWithSub = mkTmp("xg-orca-windir-");
		fs.mkdirSync(path.join(dirWithSub, "orca.exe"));
		const env3 = { PATH: `${dirWithSub};${dir2}`, PATHEXT: ".EXE;.CMD" };
		assert.equal(findOrcaBin(env3, "win32"), cmdLower);
	});

	test("POSIX PATH finds executable orca (0o755) and skips directories and non-executable files (0o644)", { skip: process.platform === "win32" }, () => {
		const dirBad = mkTmp("xg-orca-posix-bad-");
		const dirNonExec = mkTmp("xg-orca-posix-noexec-");
		const dirGood = mkTmp("xg-orca-posix-good-");
		fs.mkdirSync(path.join(dirBad, "orca"));
		makeFile(dirNonExec, "orca", 0o644);
		const good = makeFile(dirGood, "orca", 0o755);

		assert.equal(findOrcaBin({ PATH: `${dirBad}:${dirNonExec}` }, "linux"), undefined);
		assert.equal(isOrcaInstalled({ PATH: `${dirBad}:${dirNonExec}` }, "linux"), false);
		assert.equal(findOrcaBin({ PATH: `${dirBad}:${dirNonExec}:${dirGood}` }, "linux"), good);
		assert.equal(isOrcaInstalled({ PATH: `${dirBad}:${dirNonExec}:${dirGood}` }, "linux"), true);
	});

	test("POSIX PATH preserves directory names containing spaces (including trailing spaces) and skips empty entries", { skip: process.platform === "win32" }, () => {
		const base = mkTmp("xg-orca-posix-space-");
		const innerSpace = path.join(base, "my orca bin");
		const trailingSpace = path.join(base, "my orca bin ");
		fs.mkdirSync(innerSpace);
		fs.mkdirSync(trailingSpace);
		const innerBin = makeFile(innerSpace, "orca", 0o755);
		const trailingBin = makeFile(trailingSpace, "orca", 0o755);

		assert.equal(findOrcaBin({ PATH: `:${innerSpace}:` }, "linux"), innerBin);
		assert.equal(findOrcaBin({ PATH: `::${trailingSpace}` }, "linux"), trailingBin);
		assert.equal(isOrcaInstalled({ PATH: trailingSpace }, "linux"), true);
	});

	test("PATH with spaces in a directory name works on the current platform", () => {
		const base = mkTmp("xg-orca-space-");
		const spacedDir = path.join(base, "my orca bin");
		fs.mkdirSync(spacedDir);
		const bin = makeFile(spacedDir, process.platform === "win32" ? "orca.exe" : "orca", 0o755);
		const sep = process.platform === "win32" ? ";" : ":";
		const env = { PATH: `${sep}${spacedDir}${sep}`, PATHEXT: ".EXE;.CMD" };
		assert.equal(findOrcaBin(env, process.platform), bin);
		assert.equal(isOrcaInstalled(env, process.platform), true);
	});

	test("POSIX PATH ignores directory named orca on all platforms", () => {
		const dir = mkTmp("xg-orca-dir-");
		fs.mkdirSync(path.join(dir, "orca"));
		assert.equal(findOrcaBin({ PATH: dir }, "linux"), undefined);
	});
});

describe("isOrcaSessionActive / isOrcaAvailable", () => {
	test("isOrcaSessionActive requires at least one non-blank Orca session env var", () => {
		for (const env of [
			{},
			{ ORCA_PANE_KEY: "" },
			{ ORCA_PANE_KEY: "   ", ORCA_TAB_ID: "\t", ORCA_WORKTREE_ID: "", ORCA_TERMINAL_HANDLE: " ", ORCA_STRUCTURED_SESSION: "" },
		]) {
			assert.equal(isOrcaSessionActive(env), false, JSON.stringify(env));
		}
		for (const env of [
			{ ORCA_PANE_KEY: "p1" },
			{ ORCA_TAB_ID: "t1" },
			{ ORCA_WORKTREE_ID: "w1" },
			{ ORCA_TERMINAL_HANDLE: "term_1" },
			{ ORCA_STRUCTURED_SESSION: "1" },
		]) {
			assert.equal(isOrcaSessionActive(env), true, JSON.stringify(env));
		}
	});

	test("isOrcaAvailable is true only when BOTH Orca session is active AND orca is installed", () => {
		const dir = mkTmp();
		const bin = makeFile(dir, process.platform === "win32" ? "orca.exe" : "orca", 0o755);

		// Orca active + orca installed -> true
		assert.equal(isOrcaAvailable({ ORCA_PANE_KEY: "p1", XIEGENT_ORCA_BIN: bin }), true);
		assert.equal(isOrcaAvailable({ ORCA_PANE_KEY: "p1", PATH: dir, PATHEXT: ".EXE;.CMD" }), true);

		// Orca active + PATH empty or orca missing -> false
		assert.equal(isOrcaAvailable({ ORCA_PANE_KEY: "p1", PATH: "" }), false);
		assert.equal(isOrcaAvailable({ ORCA_PANE_KEY: "p1", XIEGENT_ORCA_BIN: "" }), false);

		// orca installed + outside Orca (mode A) -> false
		assert.equal(isOrcaAvailable({ XIEGENT_ORCA_BIN: bin }), false);
		assert.equal(isOrcaAvailable({ PATH: dir, PATHEXT: ".EXE;.CMD" }), false);

		// orcaInstalled seam override works
		assert.equal(isOrcaAvailable({ ORCA_PANE_KEY: "p1" }, { orcaInstalled: () => true }), true);
		assert.equal(isOrcaAvailable({ ORCA_PANE_KEY: "p1" }, { orcaInstalled: () => false }), false);
		assert.equal(isOrcaAvailable({}, { orcaInstalled: () => true }), false);
	});

	test("hostile env never throws", () => {
		const hostile = new Proxy({}, {
			get: () => { throw new Error("boom"); },
			ownKeys: () => { throw new Error("boom"); },
		});
		assert.equal(findOrcaBin(hostile), undefined);
		assert.equal(isOrcaInstalled(hostile), false);
		assert.equal(isOrcaSessionActive(hostile), false);
		assert.equal(isOrcaAvailable(hostile), false);
	});
});

describe("Orca standalone extensions gate on BOTH Orca session env AND isOrcaInstalled()", () => {
	const extensions = [
		["orca-agent-status.ts", orcaAgentStatus],
		["orca-prefill.ts", orcaPrefill],
		["orca-titlebar-spinner.ts", orcaTitlebarSpinner],
	];

	function fakePi() {
		const handlers = new Map();
		return {
			handlers,
			api: {
				on(event, fn) {
					handlers.set(event, [...(handlers.get(event) ?? []), fn]);
				},
				registerCommand() {},
				registerTool() {},
				getSessionName: () => undefined,
			},
		};
	}

	function withEnv(overrides, fn) {
		const keys = [
			"PI_TASK_DEPTH",
			"ORCA_PANE_KEY",
			"ORCA_STRUCTURED_SESSION",
			"XIEGENT_ORCA_BIN",
			"ORCA_PI_STATUS_OWNED",
			"ORCA_PI_TITLE_MARKER_OWNED",
			"PI_CODING_AGENT_DIR",
		];
		const saved = new Map();
		for (const k of keys) {
			if (Object.prototype.hasOwnProperty.call(process.env, k)) saved.set(k, process.env[k]);
			delete process.env[k];
		}
		for (const [k, v] of Object.entries(overrides)) {
			if (v !== undefined) process.env[k] = v;
		}
		try {
			return fn();
		} finally {
			const owners = globalThis[Symbol.for("orca.pi.titlebar.owners")];
			if (owners instanceof Map) {
				for (const [key, dispose] of owners.entries()) {
					if (key === "test-orca-install-pane") {
						dispose?.();
						owners.delete(key);
					}
				}
			}
			for (const k of keys) delete process.env[k];
			for (const [k, v] of saved) process.env[k] = v;
		}
	}

	test("all three stay silent when inside Orca without orca installed, or outside Orca with orca installed, and activate only when both hold", () => {
		const dir = mkTmp("xg-orca-ext-");
		const bin = makeFile(dir, process.platform === "win32" ? "orca.exe" : "orca", 0o755);

		// Inside Orca pane, but XIEGENT_ORCA_BIN="" (not installed) -> silent
		withEnv({ ORCA_PANE_KEY: "test-orca-install-pane", ORCA_STRUCTURED_SESSION: "1", XIEGENT_ORCA_BIN: "" }, () => {
			for (const [name, factory] of extensions) {
				const f = fakePi();
				factory(f.api);
				assert.equal(f.handlers.size, 0, `${name}: must not register handlers when orca is not installed`);
			}
			assert.equal(process.env.ORCA_PI_STATUS_OWNED, undefined);
			assert.equal(process.env.ORCA_PI_TITLE_MARKER_OWNED, undefined);
		});

		// Outside Orca (no ORCA_PANE_KEY / ORCA_STRUCTURED_SESSION), with valid orca binary -> silent
		withEnv({ XIEGENT_ORCA_BIN: bin }, () => {
			for (const [name, factory] of extensions) {
				const f = fakePi();
				factory(f.api);
				assert.equal(f.handlers.size, 0, `${name}: must not register handlers outside Orca`);
			}
		});

		withEnv({ ORCA_PANE_KEY: "  ", ORCA_STRUCTURED_SESSION: "\t", XIEGENT_ORCA_BIN: bin }, () => {
			for (const [name, factory] of extensions) {
				const f = fakePi();
				factory(f.api);
				assert.equal(f.handlers.size, 0, `${name}: whitespace is not a session`);
			}
		});

		// Inside Orca AND valid orca binary -> all three register handlers (positive control)
		withEnv({ ORCA_PANE_KEY: "test-orca-install-pane", XIEGENT_ORCA_BIN: bin }, () => {
			for (const [name, factory] of extensions) {
				const f = fakePi();
				factory(f.api);
				assert.ok(f.handlers.size > 0, `${name}: must register handlers when inside Orca with orca installed`);
			}
		});
	});

	test("each stays silent when Orca's own copy is in the agent dir, so one pi process reports a status event once", () => {
		const dir = mkTmp("xg-orca-ext-");
		const bin = makeFile(dir, process.platform === "win32" ? "orca.exe" : "orca", 0o755);
		const agentDir = path.join(dir, "agent");
		fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
		for (const [name, factory] of extensions) {
			const copy = path.join(agentDir, "extensions", name);
			const registered = () =>
				withEnv({ ORCA_PANE_KEY: "test-orca-install-pane", XIEGENT_ORCA_BIN: bin, PI_CODING_AGENT_DIR: agentDir }, () => {
					const f = fakePi();
					factory(f.api);
					return f.handlers.size;
				});
			assert.ok(registered() > 0, `${name}: no copy in the agent dir`);
			fs.writeFileSync(copy, "export default function () {}\n");
			assert.ok(registered() > 0, `${name}: a file of that name that Orca did not write`);
			fs.writeFileSync(copy, "// @orca-managed-pi-extension\nexport default function () {}\n");
			assert.equal(registered(), 0, `${name}: Orca's own copy is loaded by pi already`);
			for (const entry of [`-extensions/${name}`, `!${path.join(agentDir, "extensions", name)}`]) {
				fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ extensions: [entry] }));
				assert.ok(registered() > 0, `${name}: switched off by ${entry}, so the package's copy takes over`);
			}
			fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ extensions: ["-extensions/other.ts", `+extensions/${name}`] }));
			assert.equal(registered(), 0, `${name}: entries about other files or that enable it change nothing`);
			fs.rmSync(path.join(agentDir, "settings.json"));
		}
	});

	test("the package's status copy leaves the shared queue to Orca's own copy, and joins it when it is the one that reports", async () => {
		const dir = mkTmp("xg-orca-queue-");
		const bin = makeFile(dir, process.platform === "win32" ? "orca.exe" : "orca", 0o755);
		const agentDir = path.join(dir, "agent");
		fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
		const saved = globalThis.__orcaPiStatusPostQueue;
		const orcasDrain = () => {};
		/** Loads a fresh package copy after Orca's copy set up the queue, as pi does, and returns who drains the queue then. */
		const drainAfterLoad = async (copy) => {
			globalThis.__orcaPiStatusPostQueue = { activePost: null, pendingPost: null, latestPost: null, finalPosts: [], finalRetryTimer: null, postRevision: 0, retryTimer: null, drain: orcasDrain };
			const { default: factory } = await import(`../extensions/orca-agent-status.ts?queue=${copy}`);
			withEnv({ ORCA_PANE_KEY: "test-orca-install-pane", XIEGENT_ORCA_BIN: bin, PI_CODING_AGENT_DIR: agentDir }, () => factory(fakePi().api));
			return globalThis.__orcaPiStatusPostQueue.drain;
		};
		try {
			assert.notEqual(await drainAfterLoad(1), orcasDrain, "no copy of Orca's: this one reports, so it drains");
			fs.writeFileSync(path.join(agentDir, "extensions", "orca-agent-status.ts"), "// @orca-managed-pi-extension\nexport default function () {}\n");
			assert.equal(await drainAfterLoad(2), orcasDrain, "Orca's copy reports, with its own subagent list");
		} finally {
			if (saved === undefined) delete globalThis.__orcaPiStatusPostQueue;
			else globalThis.__orcaPiStatusPostQueue = saved;
		}
	});

	test("hasOrcaManagedCopy expands a leading ~ like pi does", () => {
		const home = os.homedir();
		const dir = fs.mkdtempSync(path.join(home, "xg-orca-home-"));
		dirs.push(dir);
		fs.mkdirSync(path.join(dir, "extensions"));
		fs.writeFileSync(path.join(dir, "extensions", "orca-prefill.ts"), "// @orca-managed-pi-extension\n");
		assert.equal(hasOrcaManagedCopy("orca-prefill.ts", { PI_CODING_AGENT_DIR: `~/${path.basename(dir)}` }), true);
	});

	test("hasOrcaManagedCopy: a missing folder or a hostile env is no copy", () => {
		assert.equal(hasOrcaManagedCopy("orca-prefill.ts", { PI_CODING_AGENT_DIR: path.join(mkTmp(), "none") }), false);
		assert.equal(hasOrcaManagedCopy("orca-prefill.ts", new Proxy({}, { get: () => { throw new Error("boom"); } })), false);
	});
});
