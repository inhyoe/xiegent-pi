import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { applyBatch, applyWrite, ensureRepo, git, listNotes, readLock } from "../extensions/xiegent-memory/store.ts";
import { createCommitOverlayPath } from "../extensions/xiegent-memory/sync-push.ts";
import { tmpDir } from "./tmp.mjs";

const note = (home, name) => ({ scope: "global", action: "add", target: `notes/${name}.md`, text: name, cwd: home });

function installHook(home) {
	const ready = path.join(home, ".git", "ready");
	const release = path.join(home, ".git", "release");
	fs.writeFileSync(path.join(home, ".git/hooks/pre-commit"), [
		"#!/bin/sh", "test -e .git/ready && exit 0", "touch .git/ready",
		"i=0", "while test ! -e .git/release && test \"$i\" -lt 200; do sleep .05; i=$((i+1)); done", "",
	].join("\n"), { mode: 0o755 });
	return { ready, release };
}

async function waitForFile(file) {
	const deadline = Date.now() + 30_000;
	while (!fs.existsSync(file)) {
		if (Date.now() >= deadline) assert.fail(`timed out waiting for ${file}`);
		await sleep(10);
	}
}

for (const mode of ["overlay", "directory alias"]) {
	test(`a concurrent ${mode} commit queues behind the current memory write`, async () => {
		const home = tmpDir("xmem-queue-");
		ensureRepo(home);
		const { ready, release } = installHook(home);
		const alias = path.join(tmpDir("xmem-alias-"), "store");
		fs.symlinkSync(home, alias, process.platform === "win32" ? "junction" : "dir");
		fs.mkdirSync(path.join(home, "overlay"));
		fs.writeFileSync(path.join(home, "overlay/env-lock.json"), "{}");
		const first = applyWrite(home, note(home, "one"));
		try {
			await waitForFile(ready);
			const commit = createCommitOverlayPath({ home, agentDir: home, sessionKey: "queue", lockWaitMs: 0 });
			const second = mode === "overlay"
				? commit("overlay/env-lock.json", "overlay update").then(r => assert.ok(r.committed, r.reason))
				: applyWrite(alias, note(home, "two"), 0);
			// Even a zero external-lock budget is enough: our own writer goes first.
			const timer = setTimeout(() => fs.writeFileSync(release, ""), 700);
			try { await second; } finally { clearTimeout(timer); }
		} finally {
			fs.writeFileSync(release, "");
			await first;
		}
		assert.equal(readLock(home), undefined);
		assert.equal(git(home, ["log", "-2", "--format=%s"]).split("\n")[1], "memory: add global notes/one.md");
	});
}

test("a synchronous note listing sees one batch atomically", async () => {
	const home = tmpDir("xmem-list-");
	ensureRepo(home);
	const cp = createRequire(import.meta.url)("node:child_process");
	const orig = cp.spawn;
	let observed;
	cp.spawn = function (file, args, ...rest) {
		if (file === "git" && args.includes("add") && args.includes("global/notes/one.md")) {
			observed = listNotes(home, "global", home);
		}
		return orig.call(this, file, args, ...rest);
	};
	syncBuiltinESMExports();
	try {
		await applyBatch(home, [note(home, "one"), note(home, "two")]);
	} finally {
		cp.spawn = orig;
		syncBuiltinESMExports();
	}
	assert.deepEqual(observed, []);
	assert.deepEqual(listNotes(home, "global", home).map(n => n.name), ["one.md", "two.md"]);
});

test("after a writer exits inside a real commit the next write waits for the surviving index owner", async () => {
	const home = tmpDir("xmem-restart-");
	ensureRepo(home);
	const { ready, release } = installHook(home);
	const store = new URL("../extensions/xiegent-memory/store.ts", import.meta.url).href;
	const req = JSON.stringify(note(home, "one"));
	const writer = spawn(process.execPath, ["--input-type=module", "-e", `
		import {applyWrite,waitForMemoryWrites} from ${JSON.stringify(store)};
		import fs from "node:fs";
		import {setTimeout as sleep} from "node:timers/promises";
		void applyWrite(${JSON.stringify(home)}, ${req});
		while (!fs.existsSync(${JSON.stringify(ready)})) await sleep(10);
		await waitForMemoryWrites(50);
		process.exit(0);
	`], { stdio: "ignore", windowsHide: true });
	const exited = new Promise((resolve, reject) => {
		writer.once("error", reject);
		writer.once("exit", resolve);
	});
	try {
		await waitForFile(ready);
		assert.equal(await exited, 0);
		if (process.platform === "win32") {
			// Windows has no detached survivor: the dead writer takes its git (and the hook) down, so nothing owns the index.
			fs.writeFileSync(release, "");
			await applyWrite(home, note(home, "two"), 90_000);
			assert.equal(readLock(home), undefined);
			const files = git(home, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n");
			for (const name of ["one", "two"]) {
				assert.ok(files.includes(`global/notes/${name}.md`), `${name}.md committed`);
				assert.match(fs.readFileSync(path.join(home, "global/notes", `${name}.md`), "utf8"), new RegExp(name));
			}
			assert.equal(git(home, ["status", "--porcelain", "--", "global"]), "");
			return;
		}
		assert.ok(fs.existsSync(path.join(home, ".git/index.lock")));
		// The dead host's memory lock must remain while its child still owns the index.
		const next = applyWrite(home, note(home, "two"), 20);
		try {
			await sleep(500);
			assert.equal(readLock(home)?.pid, writer.pid);
		} finally {
			fs.writeFileSync(release, "");
			await next;
		}
		assert.equal(git(home, ["log", "-2", "--format=%s"]), "memory: add global notes/two.md\nmemory: add global notes/one.md");
	} finally {
		fs.writeFileSync(release, "");
		if (writer.exitCode === null && writer.signalCode === null) writer.kill();
		await exited;
	}
});
