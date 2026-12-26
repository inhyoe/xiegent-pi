// The guards judge the file pi opens. They read a tool's path their own way before, so `file:///...` (which pi opens) named a file below the current
// folder: an edit of the live checkout passed, and the checks that look at the file's text looked at nothing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { defaultReachable, setDefaultReachable } from "../extensions/shared/network.ts";
import { piToolTarget, resolvePiReadPath, resolvePiToolPath, withoutMention } from "../extensions/shared/pi-path.ts";
import { isPiOlder, piVersionOf } from "../extensions/shared/pi-version.ts";
import { STORE_ENV, TURN_ENV } from "../extensions/xiegent-checkpoint/checkpoint.ts";
import xiegentCheckpoint from "../extensions/xiegent-checkpoint/index.ts";
import reads from "../extensions/xiegent-guard/reads/index.ts";
import { followupFileExtension, unreachableFile, unscopedParallelItems, withScopes } from "../extensions/xiegent-task/pre-guards.ts";
import { guardrailsExtension } from "../extensions/xiegent-guard/guardrails/index.ts";
import redact from "../extensions/xiegent-review/redact/index.ts";

function folders(t) {
	const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi path ")));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const live = path.join(base, "xiegent");
	const work = path.join(base, "work");
	fs.mkdirSync(live);
	fs.mkdirSync(work);
	fs.writeFileSync(path.join(live, "a.ts"), "export {};\n");
	execFileSync("git", ["init", "-q", live], { windowsHide: true });
	return { live, work };
}

const toolCall = (wire) => {
	const handlers = [];
	wire({ on: (name, fn) => name === "tool_call" && handlers.push(fn), registerCommand() {} });
	return async (toolName, input, cwd) => {
		for (const fn of handlers) {
			const res = await fn({ type: "tool_call", toolName, toolCallId: "1", input }, { cwd });
			if (res?.block) return res.reason;
		}
		return undefined;
	};
};

test("an edit or write of the live checkout is refused however its path is written", async (t) => {
	const { live, work } = folders(t);
	const call = toolCall(guardrailsExtension({ liveRoot: live, child: true }));
	const file = path.join(live, "a.ts");
	const spellings = [file, path.relative(work, file), pathToFileURL(file).href, pathToFileURL(file).href.replace("a.ts", "%61.ts")];
	if (process.platform === "win32") spellings.push(`/${file[0].toLowerCase()}${file.slice(2).replaceAll("\\", "/")}`);
	for (const spelling of spellings) {
		for (const tool of ["edit", "write"]) assert.match(String(await call(tool, { path: spelling }, work)), /live xiegent checkout/, `${tool} ${spelling}`);
	}
	const records = pathToFileURL(path.join(work, ".git", "xiegent-verify.json")).href;
	assert.match(String(await call("write", { path: records }, work)), /inside the git directory/);
	for (const spelling of ["a.ts", "@a.ts", pathToFileURL(path.join(work, "a.ts")).href, "file:///%ZZ"]) {
		assert.equal(await call("write", { path: spelling }, work), undefined, spelling);
	}
});

test("a file that already holds a redaction marker stays writable through a file URL", async (t) => {
	const { work } = folders(t);
	const call = toolCall(redact);
	const mark = ["[REDACTED", "token]"].join(":");
	const file = path.join(work, "notes.md");
	fs.writeFileSync(file, `kept ${mark}\n`);
	for (const spelling of ["notes.md", file, pathToFileURL(file).href]) {
		assert.equal(await call("write", { path: spelling, content: `still ${mark}\n` }, work), undefined, spelling);
		assert.match(String(await call("write", { path: spelling, content: `${mark} ${mark}\n` }, work)), /placeholder/, spelling);
	}
});

test("a required read counts for the file a URL names", async (t) => {
	const { work } = folders(t);
	const file = path.join(work, "a.ts");
	fs.writeFileSync(file, "export {};\n");
	fs.writeFileSync(path.join(work, "rules.md"), "one\ntwo\n");
	fs.mkdirSync(path.join(work, ".pi"));
	fs.writeFileSync(path.join(work, ".pi", "required-reads.json"), JSON.stringify({ rules: [{ paths: ["a.ts"], read: ["rules.md"] }] }));
	const handlers = { tool_call: [], tool_result: [] };
	reads({ on: (name, fn) => handlers[name]?.push(fn), registerCommand() {} });
	const url = (name) => pathToFileURL(path.join(work, name)).href;
	const edit = async () => {
		for (const fn of handlers.tool_call) {
			const res = await fn({ toolName: "edit", toolCallId: "1", input: { path: url("a.ts") } }, { cwd: work });
			if (res?.block) return res.reason;
		}
		return undefined;
	};
	assert.match(String(await edit()), /rules\.md/, "the edited file has a required read");
	for (const fn of handlers.tool_result) await fn({ toolName: "read", toolCallId: "2", input: { path: url("rules.md") }, content: [{ type: "text", text: "one\ntwo\n" }], isError: false }, { cwd: work });
	assert.equal(await edit(), undefined, "reading it through a URL counts");
});

test("a host that does not answer is not asked for other spellings", () => {
	const asked = [];
	const dead = (root) => {
		asked.push(root);
		return false;
	};
	const opts = { platform: "win32", home: "H:\\me", reachable: dead };
	const name = "\\\\deadhost\\share\\한글.md";
	const host = "\\\\deadhost\\share\\";
	assert.equal(piToolTarget("edit", name, "C:\\work", opts), name);
	assert.equal(resolvePiReadPath("file://deadhost/share/한글.md", "C:\\work", opts), name);
	assert.deepEqual(asked, [host, host], "asked once per path, by whoever resolves it");
	assert.equal(piToolTarget("read", "file://deadhost/share/notes.md", "C:\\work", opts), "\\\\deadhost\\share\\notes.md");
	assert.equal(piToolTarget("write", name, "C:\\work", opts), name);
	assert.equal(asked.length, 2, "a name with one spelling, and a write, need no answer");
	assert.equal(withoutMention("@src/a.ts", "\\\\deadhost\\share\\repo", opts), "@src/a.ts");
	assert.deepEqual(asked.slice(2), [host], "the folder's host is asked before a mention is looked up in it");
});

test("no guard opens a file of a host that does not answer", { skip: process.platform === "win32" ? false : "UNC paths are Windows paths" }, async (t) => {
	const { live, work } = folders(t);
	const saved = defaultReachable;
	setDefaultReachable(() => false);
	process.env[STORE_ENV] = path.join(work, "store");
	process.env[TURN_ENV] = "1";
	t.after(() => {
		setDefaultReachable(saved);
		delete process.env[STORE_ENV];
		delete process.env[TURN_ENV];
	});
	const calls = [guardrailsExtension({ liveRoot: live, child: true }), redact, reads, xiegentCheckpoint].map((wire) => toolCall(wire));
	const mark = ["[REDACTED", "token]"].join(":");
	const start = performance.now();
	for (const spelling of ["file://203.0.113.77/share/notes.md", "\\\\203.0.113.77\\share\\한글.md"]) {
		for (const call of calls) {
			await call("edit", { path: spelling, edits: [] }, work);
			await call("write", { path: spelling, content: mark }, work);
			await call("read", { path: spelling }, work);
		}
		const items = ["a", "b"].map((description) => ({ description, prompt: "x", subagent_type: "backend", files: [spelling] }));
		const specs = items.map(() => [{ tools: ["edit"], cwd: work, prompt: "x" }]);
		assert.deepEqual(unscopedParallelItems(items, specs), ["a", "b"]);
		assert.match(withScopes(items, specs)[0][0].files[0], /203\.0\.113\.77/);
	}
	assert.equal(unreachableFile(["a.ts", "@//203.0.113.77/share/x.md"], work), "@//203.0.113.77/share/x.md");
	const added = followupFileExtension("[Scope]\nEdit //203.0.113.77/share/src/x.ts too.", ["a.ts"], work);
	assert.deepEqual(added.added, []);
	assert.ok(performance.now() - start < 10_000, `${Math.round(performance.now() - start)} ms`);
});

test("a pi before 1.11 is judged by its own rule: one @ dropped, Unicode spaces read as plain ones", (t) => {
	const { work } = folders(t);
	const old = { beforePi111: true };
	const at = (...parts) => path.join(work, ...parts);
	for (const [raw, was, is] of [
		["@types/a.d.ts", at("types", "a.d.ts"), at("@types", "a.d.ts")],
		["@@types/a.d.ts", at("@types", "a.d.ts"), at("@@types", "a.d.ts")],
		["a\u3000b.md", at("a b.md"), at("a\u3000b.md")],
	]) {
		assert.equal(resolvePiToolPath(raw, work, old), was);
		assert.equal(resolvePiToolPath(raw, work), is);
	}
	fs.mkdirSync(at("types"));
	fs.writeFileSync(at("types", "a.d.ts"), "x");
	assert.equal(resolvePiReadPath("@types/a.d.ts", work, old), at("types", "a.d.ts"));
	assert.equal(withoutMention("@types/a.d.ts", work, old), "types/a.d.ts");
});

test("the version of the running pi is read from the package its cli.js belongs to", (t) => {
	const { work } = folders(t);
	const cli = (version, name = "@earendil-works/pi-coding-agent") => {
		const dir = path.join(work, `pi-${version}-${name.length}`);
		fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version }));
		fs.writeFileSync(path.join(dir, "dist", "cli.js"), "");
		return path.join(dir, "dist", "cli.js");
	};
	assert.deepEqual(piVersionOf(cli("1.10.4")), [1, 10, 4]);
	const than = [1, 11, 0];
	assert.deepEqual(["1.10.4", "0.80.0", "1.11.0", "1.12.0", "2.0.0", "1.10.0-beta.1"].map((v) => isPiOlder(cli(v), than)), [true, true, false, false, false, true]);
	assert.equal(isPiOlder(cli("1.0.0", "another"), than), false);
	assert.equal(isPiOlder(process.argv[1], than), false, "a test process is no pi");
	assert.equal(isPiOlder(undefined, than), false);
});
