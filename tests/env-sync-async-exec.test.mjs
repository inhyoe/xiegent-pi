// env-sync runs pi without blocking the event loop (extensions/xiegent-ux/env-sync/sync.ts runExec):
// `pi --version` at every session start and each `pi install` used execFileSync and froze the UI until
// they ended. The default runner now returns a promise with the same result. Real child processes:
// the running node binary stands in for pi, and on POSIX a sleeping shell script does.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { checkEnvDrift, resolveEnvSyncOpts } from "../extensions/xiegent-ux/env-sync/sync.ts";
import { tmpDir } from "./tmp.mjs";

function agentDir() {
	const dir = tmpDir("envsync-async-agent-");
	fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ packages: [] }));
	return dir;
}

test("checkEnvDrift with the default runner returns a promise and reads the binary's real version", async () => {
	const opts = resolveEnvSyncOpts({ agentDir: agentDir(), piBin: process.execPath, env: {} });
	const result = checkEnvDrift(opts);
	assert.equal(typeof result?.then, "function", "the default runner must not block: checkEnvDrift returns a promise");
	const report = await result;
	assert.equal(report.ok, true, JSON.stringify(report));
	assert.equal(report.piVersion.raw, process.version.replace(/^v/, ""), JSON.stringify(report.piVersion));
});

test("a missing binary gives execFileSync's spawn error text", async () => {
	const bin = path.join(tmpDir("envsync-async-none-"), "no-such-pi");
	const report = await checkEnvDrift(resolveEnvSyncOpts({ agentDir: agentDir(), piBin: bin, env: {} }));
	assert.equal(report.ok, true, JSON.stringify(report));
	assert.equal(report.piVersion.status, "unknown", JSON.stringify(report.piVersion));
	assert.equal(report.piVersion.reason, `spawnSync ${bin} ENOENT`);
});

/**
 * A fake pi made of `body` (JavaScript), started the way env-sync starts a user's pi from $PI: on Windows a
 * `.cmd` wrapper that env-sync unwraps to `node <script>`, elsewhere the script itself with a node shebang.
 * Returns the env for resolveEnvSyncOpts and the words env-sync puts before `--version`.
 */
function fakePi(body) {
	const dir = tmpDir("envsync-async-fake-");
	const script = path.join(dir, "fake-pi.js");
	if (process.platform === "win32") {
		fs.writeFileSync(script, body);
		const cmd = path.join(dir, "pi.cmd");
		fs.writeFileSync(cmd, '@"%~dp0\\fake-pi.js" %*\r\n');
		return { env: { PI: cmd, PATH: process.env.PATH }, words: [process.execPath, script] };
	}
	fs.writeFileSync(script, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
	return { env: { PI: script, PATH: process.env.PATH }, words: [script] };
}

const driftWith = (env) => checkEnvDrift(resolveEnvSyncOpts({ agentDir: agentDir(), env }));

test("a non-zero exit with empty stderr gives `Command failed: <file> <args>` without a trailing newline", async () => {
	const pi = fakePi("process.exit(3);\n");
	const report = await driftWith(pi.env);
	assert.equal(report.piVersion.reason, `Command failed: ${[...pi.words, "--version"].join(" ")}`);
});

test("a non-zero exit with stderr appends it after a newline, as execFileSync did", async () => {
	const pi = fakePi('process.stderr.write("broken pi\\n");\nprocess.exit(1);\n');
	const report = await driftWith(pi.env);
	assert.equal(report.piVersion.reason, `Command failed: ${[...pi.words, "--version"].join(" ")}\nbroken pi\n`);
});

test("more than 1 MiB of stdout and stderr together fails with ENOBUFS even when each stream is below it", async () => {
	const pi = fakePi('process.stdout.write("x".repeat(700000));\nprocess.stderr.write("y".repeat(700000));\n');
	const report = await driftWith(pi.env);
	assert.equal(report.piVersion.status, "unknown", JSON.stringify(report.piVersion).slice(0, 200));
	assert.equal(report.piVersion.reason, `spawnSync ${pi.words[0]} ENOBUFS`);
});

test("a stopped pi has exited before the result arrives: the next install cannot overlap it", { skip: process.platform === "win32" && "Windows has no SIGTERM handler to delay the exit" }, async () => {
	// The fake pi floods stdout (ENOBUFS stops it at once), then takes 1.5 s to exit on SIGTERM.
	const marker = path.join(tmpDir("envsync-async-exit-"), "exited");
	const pi = fakePi(
		`process.on("SIGTERM", () => setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.exit(0); }, 1500));\n` +
		`process.stdout.write("x".repeat(2 * 1024 * 1024));\nsetInterval(() => {}, 1000);\n`,
	);
	const report = await driftWith(pi.env);
	assert.equal(report.piVersion.reason, `spawnSync ${pi.words[0]} ENOBUFS`);
	assert.ok(fs.existsSync(marker), "the result came before the stopped pi had exited");
});

test("a pi that never answers ends at the 5 s timeout with ETIMEDOUT", async () => {
	const pi = fakePi("setTimeout(() => {}, 60000);\n");
	const t0 = Date.now();
	const report = await driftWith(pi.env);
	assert.equal(report.piVersion.reason, `spawnSync ${pi.words[0]} ETIMEDOUT`);
	assert.ok(Date.now() - t0 < 9000, `took ${Date.now() - t0} ms`);
});

test("the event loop keeps running while pi --version is slow", { skip: process.platform === "win32" && "a shell script cannot be run without a shell on Windows" }, async () => {
	const dir = tmpDir("envsync-async-slow-");
	const bin = path.join(dir, "pi");
	fs.writeFileSync(bin, "#!/bin/sh\nsleep 1\necho 1.6.0\n", { mode: 0o755 });
	let ticks = 0;
	const iv = setInterval(() => ticks++, 10);
	try {
		const report = await checkEnvDrift(resolveEnvSyncOpts({ agentDir: agentDir(), piBin: bin, env: {} }));
		assert.equal(report.piVersion.raw, "1.6.0", JSON.stringify(report.piVersion));
	} finally {
		clearInterval(iv);
	}
	assert.ok(ticks >= 40, `the event loop ticked only ${ticks} times during a 1 s pi --version`);
});
