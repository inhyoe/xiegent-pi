// warden on Windows paths (extensions/xiegent-review/warden/rules.ts findWardenFile, warden/index.ts).
// 2026-12-09: ~/.xiegent/warden-log.jsonl had no entry after 2026-10-19 although Windows sessions edited a project with a
// pi-warden.md. findWardenFile walked the tree with the posix path module, whose dirname() cannot split a backslash path,
// so every file under a Windows cwd (C:\...) failed the stop-dir check before the filesystem was probed once.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { findWardenFile } from "../extensions/xiegent-review/warden/rules.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

// warden/index.ts fixes its log path from os.homedir() at import time.
const home = tmpHome("warden-win-home-");
const { default: xiegentWarden } = await import("../extensions/xiegent-review/warden/index.ts");

const finder = (...present) => {
	const have = new Set(present);
	const probed = [];
	return { probed, exists: (p) => (probed.push(p), have.has(p)) };
};

// --- findWardenFile with Windows path shapes (pure string work, so these run on any host) ---

test("windows: finds the nearest pi-warden.md walking up a backslash path", () => {
	const f = finder("C:\\repo\\a\\b\\pi-warden.md", "C:\\repo\\pi-warden.md");
	assert.equal(findWardenFile("C:\\repo\\a\\b\\c.ts", "C:\\repo", f.exists), "C:\\repo\\a\\b\\pi-warden.md");
	const g = finder("C:\\repo\\pi-warden.md");
	assert.equal(findWardenFile("C:\\repo\\a\\b\\c.ts", "C:\\repo", g.exists), "C:\\repo\\pi-warden.md");
	assert.deepEqual(g.probed, ["C:\\repo\\a\\b\\pi-warden.md", "C:\\repo\\a\\pi-warden.md", "C:\\repo\\pi-warden.md"]);
});

test("windows: the stop dir is inclusive and nothing above it is probed", () => {
	const f = finder("C:\\pi-warden.md", "C:\\dev\\pi-warden.md");
	assert.equal(findWardenFile("C:\\dev\\repo\\sub\\f.ts", "C:\\dev\\repo", f.exists), undefined);
	assert.deepEqual(f.probed, ["C:\\dev\\repo\\sub\\pi-warden.md", "C:\\dev\\repo\\pi-warden.md"]);
});

test("windows: a file outside the stop dir finds nothing, including a sibling whose name starts with the stop dir's", () => {
	const f = finder("D:\\other\\pi-warden.md", "C:\\repo-wt\\pi-warden.md", "C:\\pi-warden.md");
	assert.equal(findWardenFile("D:\\other\\f.ts", "C:\\repo", f.exists), undefined);
	assert.equal(findWardenFile("C:\\repo-wt\\f.ts", "C:\\repo", f.exists), undefined);
	assert.equal(findWardenFile("C:\\f.ts", "C:\\repo", f.exists), undefined);
	assert.deepEqual(f.probed, [], "no probe may happen for a file outside the stop dir");
});

test("windows: drive letter case, forward slashes and a trailing separator do not matter; the result keeps the file's own form", () => {
	const f = finder("C:\\repo\\pi-warden.md");
	assert.equal(findWardenFile("C:\\repo\\sub\\f.ts", "c:/repo", f.exists), "C:\\repo\\pi-warden.md");
	assert.equal(findWardenFile("C:/repo/sub/f.ts", "C:\\repo\\", f.exists), "C:\\repo\\pi-warden.md");
	// Windows paths compare case-insensitively: a file spelled c:\REPO\... is inside C:\repo, and the probe keeps the file's spelling.
	const g = finder("c:\\REPO\\pi-warden.md");
	assert.equal(findWardenFile("c:\\REPO\\sub\\f.ts", "C:\\repo", g.exists), "c:\\REPO\\pi-warden.md");
});

test("windows: a UNC path and a drive root work as stop dirs", () => {
	const unc = finder("\\\\srv\\share\\repo\\pi-warden.md");
	assert.equal(
		findWardenFile("\\\\srv\\share\\repo\\sub\\f.ts", "\\\\srv\\share\\repo", unc.exists),
		"\\\\srv\\share\\repo\\pi-warden.md",
	);
	const root = finder("C:\\pi-warden.md");
	assert.equal(findWardenFile("C:\\a\\b\\f.ts", "C:\\", root.exists), "C:\\pi-warden.md");
});

test("posix shapes keep working, including a backslash inside a posix file name", () => {
	const f = finder("/repo/a\\b/pi-warden.md");
	assert.equal(findWardenFile("/repo/a\\b/c.ts", "/repo", f.exists), "/repo/a\\b/pi-warden.md");
	const g = finder("/pi-warden.md");
	assert.equal(findWardenFile("/repo-wt/f.ts", "/repo", g.exists), undefined);
	assert.deepEqual(g.probed, []);
});

// --- the extension on this host's own path flavor (C:\... on Windows) ---

const RULES = [
	"# Global rule",
	"Always keep it small.",
	"",
	"# Dart only",
	"paths: lib/**/*.dart",
	"Dart files import inward only.",
	"",
].join("\n");

function project(rules = RULES) {
	const dir = tmpDir("warden-win-proj-");
	fs.mkdirSync(path.join(dir, "lib", "deep"), { recursive: true });
	fs.writeFileSync(path.join(dir, "pi-warden.md"), rules, "utf8");
	return dir;
}

function makeRegistry(probability = 0.1) {
	return {
		calls: [],
		findOfType(type, provider) {
			return type === "classifier" && provider === "commandcode" ? { provider, id: "typesafe/jev" } : undefined;
		},
		async classify(_model, context) {
			this.calls.push(context);
			const answers = Object.fromEntries(Object.keys(context.questions).map((k) => [k, { type: "bool", probability }]));
			return { answers, stopReason: "stop" };
		},
	};
}

function handlerFor() {
	let handler;
	xiegentWarden({ on: (ev, h) => ev === "tool_result" && (handler = h) });
	return handler;
}

const noteOf = (res) => res?.content?.[res.content.length - 1]?.text;
const logLines = () => {
	const file = path.join(home, ".xiegent", "warden-log.jsonl");
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
};

test("a write under the cwd is judged against the project's pi-warden.md and logged", async () => {
	const cwd = project();
	const registry = makeRegistry();
	const before = logLines().length;
	const res = await handlerFor()(
		{ toolName: "write", isError: false, input: { path: "lib/deep/a.dart", content: "void main() {}" }, content: [{ type: "text", text: "ok" }] },
		{ cwd, modelRegistry: registry },
	);
	assert.equal(noteOf(res), "Jev warden: 2 rule(s) checked, no likely violation.");
	assert.equal(registry.calls.length, 1);
	assert.equal(registry.calls[0].state.file, "lib/deep/a.dart", "the rule path is relative to the pi-warden.md dir with forward slashes");
	const added = logLines().slice(before);
	assert.equal(added.length, 1);
	assert.equal(added[0].project, cwd);
	assert.equal(added[0].file, "lib/deep/a.dart");
	assert.deepEqual(added[0].rules, ["Dart only", "Global rule"]);
});

test("an absolute path with forward slashes (as a model writes C:/...) and one with native separators are judged too", async () => {
	const cwd = project();
	for (const input of [path.join(cwd, "lib", "a.dart").split(path.sep).join("/"), path.join(cwd, "lib", "a.dart")]) {
		const registry = makeRegistry(0.9);
		const res = await handlerFor()(
			{ toolName: "edit", isError: false, input: { path: input, edits: [{ oldText: "a", newText: "b" }] }, content: [] },
			{ cwd, modelRegistry: registry },
		);
		assert.match(noteOf(res) ?? "", /^Jev warden: 2 likely violation\(s\) of 2 rule\(s\) checked:/, `input ${input}`);
	}
});

test("nothing is judged for a file outside the cwd (even beside a pi-warden.md), a failed tool call, a scoped-out file, or XIEGENT_WARDEN=off", async () => {
	const cwd = project();
	const sibling = project(); // another project with its own pi-warden.md, outside cwd
	const registry = makeRegistry();
	const run = (event, ctx = { cwd, modelRegistry: registry }) => handlerFor()(event, ctx);
	const write = (p, extra = {}) => ({ toolName: "write", isError: false, input: { path: p, content: "x" }, content: [], ...extra });

	assert.equal(await run(write(path.join(sibling, "lib", "a.dart"))), undefined, "outside the cwd");
	assert.equal(await run(write("lib/a.dart", { isError: true })), undefined, "failed write");
	assert.equal(await run({ toolName: "read", isError: false, input: { path: "lib/a.dart" }, content: [] }), undefined, "not a write or edit");
	const scoped = project("# Dart only\npaths: lib/**/*.dart\nBody.\n");
	assert.equal(await run(write("README.md"), { cwd: scoped, modelRegistry: registry }), undefined, "no rule applies to README.md");
	const prev = process.env.XIEGENT_WARDEN;
	process.env.XIEGENT_WARDEN = "off";
	try {
		assert.equal(await run(write("lib/a.dart")), undefined, "XIEGENT_WARDEN=off");
	} finally {
		if (prev === undefined) delete process.env.XIEGENT_WARDEN;
		else process.env.XIEGENT_WARDEN = prev;
	}
	assert.equal(registry.calls.length, 0, "no judgment was requested for any of the cases above");
});
