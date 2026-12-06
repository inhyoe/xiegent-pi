import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import memory from "../extensions/xiegent-memory/index.ts";
import { applyBatch, appendWorklog, ensureRepo, git, legacySha8, projectId, updateLedger } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

const cp = createRequire(import.meta.url)("node:child_process");
for (const mode of ["project tool", "global tool", "worklog", "project ledger", "first batch", "EOL migration", "legacy project merge"]) {
	test(`memory write runs every git asynchronously through ${mode}`, async () => {
		const cwd = tmpDir("xmem-project-");
		const home = tmpDir("xmem-repo-");
		git(cwd, ["init", "-q"]);
		if (mode !== "first batch") ensureRepo(home);
		if (mode === "EOL migration") {
			fs.writeFileSync(path.join(home, ".gitattributes"), "* text=auto\n");
			git(home, ["commit", "-qam", "previous attributes"]);
		}
		if (mode === "legacy project merge") {
			const slug = projectId(cwd).replace(/-[0-9a-f]{8}$/, "");
			const hash = legacySha8(git(cwd, ["rev-parse", "--show-toplevel"]));
			const dir = path.join(home, "projects", slug + "-" + hash, "notes");
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "old.md"), "---\ndescription: old note\n---\nold body\n");
			git(home, ["add", "--", "projects"]);
			git(home, ["commit", "-qm", "legacy project"]);
		}
		const calls = [];
		const original = cp.spawnSync;
		cp.spawnSync = function (file, args, ...rest) {
			if (file === "git") calls.push(args);
			return original.call(this, file, args, ...rest);
		};
		syncBuiltinESMExports();
		try {
			const scope = mode === "project tool" || mode === "legacy project merge" ? "project" : "global";
			const req = { scope, action: "add", target: "notes/new.md", text: "new note", cwd };
			if (mode.endsWith("tool")) {
				let tool;
				memory({ on() {}, registerCommand() {}, registerTool(t) { if (t.name === "memory") tool = t; } }, { memoryHome: home, env: { PI_TASK_DEPTH: "0" } });
				const result = await tool.execute("id", req, undefined, undefined, { cwd });
				assert.match(result.content[0].text, /^Saved to /);
			} else if (mode === "worklog") {
				const { rel } = await appendWorklog(home, cwd, "entry");
				assert.ok(fs.existsSync(path.join(home, rel)));
			} else if (mode === "project ledger") {
				await updateLedger(home, "project", cwd, () => ({ next: "{}", result: true }));
			} else {
				await applyBatch(home, [req]);
			}
		} finally {
			cp.spawnSync = original;
			syncBuiltinESMExports();
		}
		assert.deepEqual(calls, []);
		assert.equal(git(home, ["status", "--porcelain"]), "");
	});
}

test("memory git enforces the combined stdout and stderr buffer limit", async () => {
	const home = tmpDir("xmem-buffer-");
	ensureRepo(home);
	const head = git(home, ["rev-parse", "HEAD"]);
	const original = cp.spawn;
	cp.spawn = function (file, args, options) {
		if (file === "git" && args.includes("rev-parse") && args.includes("HEAD")) {
			const emit = "const fs=require('node:fs'); fs.writeSync(1,Buffer.alloc(640*1024,32)); fs.writeSync(1,process.argv[1]); fs.writeSync(2,Buffer.alloc(640*1024,33));";
			return original.call(this, process.execPath, ["-e", emit, head], options);
		}
		return original.call(this, file, args, options);
	};
	syncBuiltinESMExports();
	try {
		await assert.rejects(applyBatch(home, []), { code: "ENOBUFS" });
	} finally {
		cp.spawn = original;
		syncBuiltinESMExports();
	}
});
