// Run with: node tests/memory-large-store.bench.mjs <baseline checkout>
import "./hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as current from "../extensions/xiegent-memory/store.ts";

const baselineDir = process.argv[2];
if (!baselineDir) throw new Error("Pass a local checkout of the baseline revision.");
const baseline = await import(pathToFileURL(path.resolve(baselineDir, "extensions/xiegent-memory/store.ts")).href);
const root = process.env.XIEGENT_TEST_HERMETIC_ROOT;
const fixture = path.join(root, "fixture");
const git = (cwd, args, input) => execFileSync("git", args, { cwd, input, encoding: "utf8", windowsHide: true });
const blob = (name, text) => `M 100644 inline ${name}\ndata ${Buffer.byteLength(text)}\n${text}\n`;

fs.mkdirSync(fixture);
git(fixture, ["init", "-q", "-b", "main"]);
const identity = git(fixture, ["var", "GIT_COMMITTER_IDENT"]).trim().replace(/ \d+ [+-]\d{4}$/, "");
const stream = [];
for (let i = 0; i < 1400; i++) {
	const subject = `fixture ${i}`;
	stream.push(`commit refs/heads/main\ncommitter ${identity} ${1600000000 + i} +0000\ndata ${subject.length}\n${subject}\n`);
	if (i === 0) {
		stream.push(blob(".gitattributes", "* text=auto eol=lf\n"), blob("global/rules.md", "## all\n"));
		for (let j = 0; j < 748; j++) stream.push(blob(`global/notes/n${j}.md`, `note ${j}\n`));
	} else {
		stream.push(blob("global/notes/n0.md", `revision ${i}\n`));
	}
	stream.push("\n");
}
git(fixture, ["fast-import", "--quiet"], stream.join("") + "done\n");
git(fixture, ["reset", "--hard", "HEAD"]);
assert.equal(git(fixture, ["rev-list", "--count", "HEAD"]).trim(), "1400");
assert.equal(git(fixture, ["ls-files"]).trim().split("\n").length, 750);

const cp = createRequire(import.meta.url)("node:child_process");
for (const [index, version] of ["main", "PR", "PR", "main", "main", "PR"].entries()) {
	const home = path.join(root, `trial-${index}`);
	git(root, ["clone", "--quiet", "--local", fixture, home]);
	const calls = { spawn: 0, spawnSync: 0 };
	const original = { spawn: cp.spawn, spawnSync: cp.spawnSync };
	for (const method of Object.keys(original)) {
		cp[method] = function (file, ...args) {
			if (file === "git") calls[method]++;
			return original[method].call(this, file, ...args);
		};
	}
	syncBuiltinESMExports();
	const start = performance.now();
	let last = start;
	let maxGap = 0;
	const tick = () => {
		const now = performance.now();
		maxGap = Math.max(maxGap, now - last);
		last = now;
	};
	const timer = setInterval(tick, 10);
	try {
		const store = version === "main" ? baseline : current;
		await store.applyBatch(home, [{ scope: "global", target: "notes/new.md", action: "add", text: "review note", cwd: root }]);
		tick();
		console.log(version, JSON.stringify({ ...calls, maxGapMs: Math.round(maxGap), elapsedMs: Math.round(last - start) }));
		assert.ok(calls.spawn + calls.spawnSync > 0);
		if (version === "PR") assert.equal(calls.spawnSync, 0);
	} finally {
		clearInterval(timer);
		Object.assign(cp, original);
		syncBuiltinESMExports();
	}
}
