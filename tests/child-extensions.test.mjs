// A child `pi` process loads only the extensions a child uses and its model's provider package
// (extensions/xiegent-task/child-extensions.ts), so a task no longer waits for the lead-only set
// (telegram bridge, webfetch, LSP/IDE, ask_user, opensec, Orca UI) before its first prompt.
// Whenever the user's extension list cannot be reproduced the child keeps loading everything ([]),
// and xiegent itself (the child guards) is in every reduced list.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { BUILTINS, CHILD_EXTENSIONS_ENV, childExtensionArgs, runningPiBuiltins } from "../extensions/xiegent-task/child-extensions.ts";
import { createChildState, runChild } from "../extensions/xiegent-task/child-run.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const PACKAGES = [
	"npm:@llblab/pi-telegram",
	"npm:pi-other-tool",
	"git:github.com/code-yeongyu/pi-webfetch",
	"npm:pi-ask-user",
	{ source: "npm:context-mode", extensions: [], skills: ["skills/context-mode"] },
	"npm:@narumitw/pi-lsp",
	"git:github.com/example/pi-provider-c",
	"npm:@example/pi-provider-b",
	"npm:@example/pi-provider-a",
	"npm:@example/pi-anthropic-patch",
	"npm:pi-web-access",
	"npm:@juicesharp/rpiv-todo",
];

/** `providerPackages` of ~/.pi/agent/xiegent-task.json: package name -> the providers it serves. */
const PROVIDER_PACKAGES = {
	"pi-provider-a": ["vendor-a"],
	"pi-provider-b": ["vendor-b"],
	"pi-provider-c": ["vendor-c"],
	"pi-anthropic-patch": ["anthropic"],
};

/** A user agent dir with every package installed where pi installs it, plus a separate xiegent root. */
function fixture({ settings = {}, xiegentInSettings = false, taskConfig = JSON.stringify({ providerPackages: PROVIDER_PACKAGES }) } = {}) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-child-ext-")));
	const agentDir = path.join(root, "agent");
	const selfRoot = path.join(root, "xiegent-running");
	const cwd = path.join(root, "project");
	for (const d of [agentDir, selfRoot, cwd]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(selfRoot, "package.json"), JSON.stringify({ name: "xiegent" }));
	const installed = {};
	for (const p of [...PACKAGES, "npm:opensec-pi-todo@2.13.1"]) {
		const source = typeof p === "string" ? p : p.source;
		const spec = source.replace(/^(npm|git):/, "").replace(/@\d[\w.-]*$/, "");
		const dir = source.startsWith("npm:") ? path.join(agentDir, "npm", "node_modules", ...spec.split("/")) : path.join(agentDir, "git", ...spec.split("/"));
		fs.mkdirSync(dir, { recursive: true });
		installed[path.basename(spec)] = dir;
	}
	const extDir = path.join(agentDir, "extensions");
	fs.mkdirSync(extDir, { recursive: true });
	for (const f of ["orca-agent-status.ts", "telegram-skill-menu.ts", "my-provider.ts", "todo.ts.disabled"]) fs.writeFileSync(path.join(extDir, f), "");
	const packages = [...PACKAGES];
	let settingsXiegent;
	if (xiegentInSettings) {
		settingsXiegent = path.join(root, "xiegent-settings");
		fs.mkdirSync(settingsXiegent, { recursive: true });
		fs.writeFileSync(path.join(settingsXiegent, "package.json"), JSON.stringify({ name: "xiegent" }));
		packages.splice(1, 0, "../xiegent-settings");
	}
	const body = {
		packages,
		piBolt: { packages: ["-npm:pi-web-access", "npm:opensec-pi-todo@2.13.1"], packagesOverlay: true },
		...settings,
	};
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(body));
	if (taskConfig !== null) fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), taskConfig);
	return { root, agentDir, selfRoot, cwd, installed, extDir, settingsXiegent };
}

/** Built-in extensions of pi 1.4.0 (dist/extensions/index.js): no `usage`. */
const PI_1_4_BUILTINS = new Set(["llama.cpp", "codemode", "tool-search", "mcp"]);
const run = (fx, model, env = {}, builtins = PI_1_4_BUILTINS) =>
	childExtensionArgs({ model, cwd: fx.cwd, agentDir: fx.agentDir, env, selfRoot: fx.selfRoot, builtins });
const normPath = (p) => {
	let r = path.resolve(p);
	try {
		r = fs.realpathSync(r);
	} catch {
		/* keep resolved path when missing */
	}
	return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
};
/** The values that follow each `-e`. */
const loaded = (args) => args.flatMap((a, i) => (args[i - 1] === "-e" ? [a] : []));
const has = (args, p) => loaded(args).some((a) => normPath(a) === normPath(p));
const countPath = (args, p) => loaded(args).filter((a) => normPath(a) === normPath(p)).length;

test("a deepseek child skips the lead-only extensions and every provider package, and keeps the rest", () => {
	const fx = fixture();
	const args = run(fx, "commandcode/deepseek/deepseek-v4.1-flash-fast");
	assert.equal(args[0], "--no-extensions", args.join(" "));
	for (const name of ["pi-telegram", "pi-webfetch", "pi-ask-user", "pi-lsp", "pi-web-access", "opensec-pi-todo", "rpiv-todo", "context-mode"]) {
		assert.ok(!has(args, fx.installed[name]), `${name} must not load in a child: ${args.join(" ")}`);
	}
	for (const name of ["pi-provider-c", "pi-provider-b", "pi-provider-a", "pi-anthropic-patch"]) {
		assert.ok(!has(args, fx.installed[name]), `provider package ${name} is not the deepseek provider: ${args.join(" ")}`);
	}
	assert.ok(has(args, fx.installed["pi-other-tool"]), `an unknown package keeps loading: ${args.join(" ")}`);
	assert.ok(has(args, path.join(fx.extDir, "my-provider.ts")), `an unknown agent extension keeps loading: ${args.join(" ")}`);
	for (const f of ["orca-agent-status.ts", "telegram-skill-menu.ts", "todo.ts.disabled"]) {
		assert.ok(!has(args, path.join(fx.extDir, f)), `${f} must not load in a child: ${args.join(" ")}`);
	}
	for (const b of ["mcp", "codemode", "tool-search"]) assert.ok(loaded(args).includes(`builtin:${b}`), `builtin:${b} must come back: ${args.join(" ")}`);
});

test("each provider package loads only for a child whose model uses that provider; an unknown model loads all four", () => {
	const fx = fixture();
	const cases = [
		["anthropic/claude-sonnet-5-5", "pi-anthropic-patch"],
		["vendor-b/model-y", "pi-provider-b"],
		["vendor-a/model-x", "pi-provider-a"],
		["vendor-c/model-z", "pi-provider-c"],
	];
	const all = cases.map(([, name]) => name);
	for (const [model, want] of cases) {
		const args = run(fx, model);
		for (const name of all) assert.equal(has(args, fx.installed[name]), name === want, `${model}: ${name} loaded=${has(args, fx.installed[name])}: ${args.join(" ")}`);
	}
	for (const model of [undefined, "bare-model-id"]) {
		const args = run(fx, model);
		for (const name of all) assert.ok(has(args, fx.installed[name]), `${String(model)}: ${name} must load when the provider is unknown: ${args.join(" ")}`);
	}
});

test("no usable providerPackages in xiegent-task.json (missing file or key, broken JSON, an array, a string) loads every provider package", () => {
	const names = Object.keys(PROVIDER_PACKAGES);
	for (const [label, taskConfig] of [
		["no file", null],
		["no key", JSON.stringify({ agents: {} })],
		["broken JSON", "{ providerPackages: "],
		["array", JSON.stringify({ providerPackages: [["pi-provider-a", "vendor-a"]] })],
		["string", JSON.stringify({ providerPackages: "pi-provider-a" })],
		["null config", "null"],
	]) {
		const fx = fixture({ taskConfig });
		const args = run(fx, "commandcode/deepseek/deepseek-v4.1-flash-fast");
		assert.equal(args[0], "--no-extensions", `${label}: ${args.join(" ")}`);
		for (const name of names) assert.ok(has(args, fx.installed[name]), `${label}: ${name} must load: ${args.join(" ")}`);
	}
	// An entry whose providers are not a string list is dropped; the valid entries still filter.
	const fx = fixture({ taskConfig: JSON.stringify({ providerPackages: { "pi-provider-a": "vendor-a", "pi-provider-c": ["vendor-c"] } }) });
	const args = run(fx, "commandcode/deepseek/deepseek-v4.1-flash-fast");
	assert.ok(has(args, fx.installed["pi-provider-a"]), args.join(" "));
	assert.ok(!has(args, fx.installed["pi-provider-c"]), args.join(" "));
});

test("xiegent (the child guards) is in every reduced list: the running copy when settings names none, else the settings copy only", () => {
	const fx = fixture();
	const args = run(fx, "anthropic/x");
	assert.ok(has(args, fx.selfRoot), `the running xiegent must be passed when settings names none: ${args.join(" ")}`);

	const fx2 = fixture({ xiegentInSettings: true });
	const args2 = run(fx2, "anthropic/x");
	assert.ok(has(args2, fx2.settingsXiegent), `the settings copy of xiegent must load: ${args2.join(" ")}`);
	assert.ok(!has(args2, fx2.selfRoot), `a second xiegent copy would register every tool twice: ${args2.join(" ")}`);

	const fx3 = fixture();
	fs.rmSync(path.join(fx3.selfRoot, "package.json"));
	assert.deepEqual(run(fx3, "anthropic/x"), [], "without a readable xiegent package the child must load everything");
});

test("the child loads everything ([]) whenever the extension list cannot be reproduced", () => {
	const write = (fx, body) => fs.writeFileSync(path.join(fx.agentDir, "settings.json"), body);
	const cases = [
		["switch off", () => ({ env: { [CHILD_EXTENSIONS_ENV]: " OFF " } })],
		["no settings file", (fx) => fs.rmSync(path.join(fx.agentDir, "settings.json"))],
		["settings not JSON", (fx) => write(fx, "{ packages: [")],
		["settings is an array", (fx) => write(fx, "[]")],
		["packages is not an array", (fx) => write(fx, JSON.stringify({ packages: "npm:x" }))],
		["package filter", (fx) => write(fx, JSON.stringify({ packages: [{ source: "npm:pi-other-tool", extensions: ["extensions/a.ts"] }] }))],
		["url source", (fx) => write(fx, JSON.stringify({ packages: ["https://github.com/o/r"] }))],
		["git source of another shape", (fx) => write(fx, JSON.stringify({ packages: ["git:github.com/o"] }))],
		["package not installed", (fx) => write(fx, JSON.stringify({ packages: ["npm:not-installed-anywhere"] }))],
		["overlay without packagesOverlay", (fx) => write(fx, JSON.stringify({ packages: [], piBolt: { packages: ["npm:pi-other-tool"] } }))],
		["negated extension path", (fx) => write(fx, JSON.stringify({ packages: [], extensions: ["!foo.ts"] }))],
		["missing extension path", (fx) => write(fx, JSON.stringify({ packages: [], extensions: ["./missing.ts"] }))],
		["project settings", (fx) => { fs.mkdirSync(path.join(fx.cwd, ".pi")); fs.writeFileSync(path.join(fx.cwd, ".pi", "settings.json"), "{}"); }],
		["project extensions", (fx) => fs.mkdirSync(path.join(fx.cwd, ".pi", "extensions"), { recursive: true })],
	];
	for (const [name, setup] of cases) {
		const fx = fixture();
		const extra = setup(fx);
		const args = run(fx, "anthropic/claude-sonnet-5-5", extra?.env ?? {});
		assert.deepEqual(args, [], `${name}: expected the full set (no args), got ${args.join(" ")}`);
	}
	// Control: the same fixture without a change gives a reduced list, so each case above fails for its own reason.
	assert.equal(run(fixture(), "anthropic/claude-sonnet-5-5")[0], "--no-extensions");
});

test("a builtin disabled in settings stays off; one named there is added", () => {
	const fx = fixture({ settings: { extensions: ["-builtin:mcp", "builtin:extra-one"] } });
	const args = loaded(run(fx, "anthropic/x"));
	assert.ok(!args.includes("builtin:mcp"), `-builtin:mcp must keep MCP off: ${args.join(" ")}`);
	assert.ok(args.includes("builtin:codemode") && args.includes("builtin:extra-one"), args.join(" "));
	assert.equal(args.filter((a) => a === "builtin:codemode").length, 1);
});

test("a built-in the running pi lacks is not passed: pi 1.4.0 has no usage, and -e builtin:usage stops the child at start", () => {
	const args = loaded(run(fixture(), "anthropic/claude-sonnet-5-5"));
	assert.ok(!args.includes("builtin:usage"), `pi 1.4.0 has no usage built-in: ${args.join(" ")}`);
	for (const b of PI_1_4_BUILTINS) assert.ok(args.includes(`builtin:${b}`), `builtin:${b} must come back: ${args.join(" ")}`);
	const withUsage = loaded(run(fixture(), "anthropic/claude-sonnet-5-5", {}, new Set(BUILTINS)));
	assert.ok(withUsage.includes("builtin:usage"), `a pi that has usage gets it back: ${withUsage.join(" ")}`);
});

test("the child loads everything ([]) when the running pi's built-in names are unknown", () => {
	assert.deepEqual(run(fixture(), "anthropic/claude-sonnet-5-5", {}, null), []);
});

/** A pi package laid out like the managed install: package.json, dist/extensions/index.js, dist/bundle/cli.js. */
function fakePiPackage(indexSource) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-pi-pkg-")));
	const pkg = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
	fs.mkdirSync(path.join(pkg, "dist", "extensions"), { recursive: true });
	fs.mkdirSync(path.join(pkg, "dist", "bundle"), { recursive: true });
	fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.4.0" }));
	fs.writeFileSync(path.join(pkg, "dist", "extensions", "index.js"), indexSource);
	const cli = path.join(pkg, "dist", "bundle", "cli.js");
	fs.writeFileSync(cli, "");
	return { root, cli };
}

test("runningPiBuiltins reads the names from the pi package that holds the running script", () => {
	const { root, cli } = fakePiPackage(
		[
			'export const builtInExtensions = [',
			'    { name: "llama.cpp", factory: llamaExtension, builtin: true },',
			'    { name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },',
			'    { name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },',
			'    { name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },',
			"];",
		].join("\n"),
	);
	const noPi = path.join(root, "no-pi-here");
	fs.mkdirSync(noPi);
	assert.deepEqual([...(runningPiBuiltins(cli, noPi) ?? [])].sort(), [...PI_1_4_BUILTINS].sort());
});

test("runningPiBuiltins keeps BUILTINS for compiled Pi-Bolt and is undefined when no pi package can be read", () => {
	assert.deepEqual([...(runningPiBuiltins("/$bunfs/root/pi-bolt") ?? [])].sort(), [...BUILTINS].sort());
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-no-pi-")));
	const script = path.join(root, "launcher", "cli.js");
	fs.mkdirSync(path.dirname(script), { recursive: true });
	fs.writeFileSync(script, "");
	const self = path.join(root, "self");
	fs.mkdirSync(self);
	fs.writeFileSync(path.join(self, "package.json"), JSON.stringify({ name: "xiegent" }));
	assert.equal(runningPiBuiltins(script, self), undefined);
	const { cli: emptyCli } = fakePiPackage("export const builtInExtensions = [];");
	assert.equal(runningPiBuiltins(emptyCli, self), undefined, "an index without names is not a list");
});

test("runChild spawns the child with the reduced list (real spawn entry point)", async () => {
	const fx = fixture();
	const spec = { label: "l", target: "agent:explore", prompt: "p", systemPrompt: "s", tools: ["read"], cwd: fx.cwd, timeoutMs: 10_000, model: "commandcode/deepseek/deepseek-v4.1-flash-fast" };
	const seen = [];
	const stubSpawn = (command, args) => {
		seen.push([...args]);
		throw new Error("stop after capturing spawn args");
	};
	await runChild(spec, createChildState(spec), 4, undefined, () => {}, {
		spawnFn: stubSpawn,
		codegraphOpts: { agentDir: fx.agentDir, cwd: fx.cwd, homeDir: fx.root, pathDirs: [], log: () => {}, baseEnv: { XIEGENT_DOCS_MCP: "off", PI_CODING_AGENT_DIR: fx.agentDir } },
	}).catch(() => {});
	assert.equal(seen.length, 1);
	const args = seen[0];
	assert.ok(args.includes("--no-extensions"), `the child must not load every extension: ${args.join(" ")}`);
	assert.ok(!has(args, fx.installed["pi-telegram"]), `the telegram bridge must not load in a child: ${args.join(" ")}`);
	assert.ok(loaded(args).some((a) => /xiegent/i.test(a)), `xiegent must load in the child: ${args.join(" ")}`);
	assert.equal(args[args.indexOf("--model") + 1], spec.model, "the model argument is unchanged");
});

test("childExtensionArgs uses extensions/child-entry.ts when it is a file, falls back to package root when absent or a directory, and avoids duplicate selfRoot", () => {
	// 1. File exists in selfRoot -> passes selfRoot/extensions/child-entry.ts (not selfRoot root).
	const fxFile = fixture();
	const selfEntry = path.join(fxFile.selfRoot, "extensions", "child-entry.ts");
	fs.mkdirSync(path.dirname(selfEntry), { recursive: true });
	fs.writeFileSync(selfEntry, "");
	const argsFile = run(fxFile, "anthropic/x");
	assert.equal(countPath(argsFile, selfEntry), 1, argsFile.join(" "));
	assert.ok(!has(argsFile, fxFile.selfRoot), `package root must not also be passed: ${argsFile.join(" ")}`);

	// 2. Absent -> falls back to package root (not []).
	const fxAbsent = fixture();
	const argsAbsent = run(fxAbsent, "anthropic/x");
	assert.equal(argsAbsent[0], "--no-extensions");
	assert.equal(countPath(argsAbsent, fxAbsent.selfRoot), 1, argsAbsent.join(" "));

	// 3. Directory instead of file -> falls back to package root (not []).
	const fxDir = fixture();
	fs.mkdirSync(path.join(fxDir.selfRoot, "extensions", "child-entry.ts"), { recursive: true });
	const argsDir = run(fxDir, "anthropic/x");
	assert.equal(argsDir[0], "--no-extensions");
	assert.equal(countPath(argsDir, fxDir.selfRoot), 1, argsDir.join(" "));
	assert.ok(!has(argsDir, path.join(fxDir.selfRoot, "extensions", "child-entry.ts")), argsDir.join(" "));

	// 4. settings.json packages has xiegent with child-entry.ts AND selfRoot also has child-entry.ts -> settings copy only.
	const fxPkg = fixture({ xiegentInSettings: true });
	const pkgEntry = path.join(fxPkg.settingsXiegent, "extensions", "child-entry.ts");
	fs.mkdirSync(path.dirname(pkgEntry), { recursive: true });
	fs.writeFileSync(pkgEntry, "");
	const fxPkgSelfEntry = path.join(fxPkg.selfRoot, "extensions", "child-entry.ts");
	fs.mkdirSync(path.dirname(fxPkgSelfEntry), { recursive: true });
	fs.writeFileSync(fxPkgSelfEntry, "");
	const argsPkg = run(fxPkg, "anthropic/x");
	assert.equal(countPath(argsPkg, pkgEntry), 1, argsPkg.join(" "));
	assert.ok(!has(argsPkg, fxPkg.settingsXiegent), argsPkg.join(" "));
	assert.ok(!has(argsPkg, fxPkg.selfRoot), argsPkg.join(" "));
	assert.ok(!has(argsPkg, fxPkgSelfEntry), argsPkg.join(" "));

	// 5. settings.json extensions names xiegent directory -> substituted once, selfRoot not added.
	const fxExtDir = fixture();
	const extXiegent = path.join(fxExtDir.root, "xiegent-ext");
	fs.mkdirSync(path.join(extXiegent, "extensions"), { recursive: true });
	fs.writeFileSync(path.join(extXiegent, "package.json"), JSON.stringify({ name: "xiegent" }));
	const extXiegentEntry = path.join(extXiegent, "extensions", "child-entry.ts");
	fs.writeFileSync(extXiegentEntry, "");
	fs.writeFileSync(path.join(fxExtDir.agentDir, "settings.json"), JSON.stringify({ packages: [], extensions: [extXiegent] }));
	const argsExtDir = run(fxExtDir, "anthropic/x");
	assert.equal(countPath(argsExtDir, extXiegentEntry), 1, argsExtDir.join(" "));
	assert.ok(!has(argsExtDir, extXiegent), argsExtDir.join(" "));
	assert.ok(!has(argsExtDir, fxExtDir.selfRoot), argsExtDir.join(" "));

	// 6. settings.json extensions names xiegent/extensions/child-entry.ts directly -> kept once, selfRoot not added.
	const fxExtFile = fixture();
	const extXiegent2 = path.join(fxExtFile.root, "xiegent-ext");
	fs.mkdirSync(path.join(extXiegent2, "extensions"), { recursive: true });
	fs.writeFileSync(path.join(extXiegent2, "package.json"), JSON.stringify({ name: "xiegent" }));
	const extXiegentEntry2 = path.join(extXiegent2, "extensions", "child-entry.ts");
	fs.writeFileSync(extXiegentEntry2, "");
	fs.writeFileSync(path.join(fxExtFile.agentDir, "settings.json"), JSON.stringify({ packages: [], extensions: [extXiegentEntry2] }));
	const argsExtFile = run(fxExtFile, "anthropic/x");
	assert.equal(countPath(argsExtFile, extXiegentEntry2), 1, argsExtFile.join(" "));
	assert.ok(!has(argsExtFile, fxExtFile.selfRoot), argsExtFile.join(" "));
});

test("runChild spawns with the real repository extensions/child-entry.ts (and not the bare root)", async () => {
	const fx = fixture();
	const spec = { label: "l", target: "agent:explore", prompt: "p", systemPrompt: "s", tools: ["read"], cwd: fx.cwd, timeoutMs: 10_000, model: "commandcode/deepseek/deepseek-v4.1-flash-fast" };
	const seen = [];
	const stubSpawn = (_command, args) => {
		seen.push([...args]);
		throw new Error("stop after capturing spawn args");
	};
	await runChild(spec, createChildState(spec), 4, undefined, () => {}, {
		spawnFn: stubSpawn,
		codegraphOpts: { agentDir: fx.agentDir, cwd: fx.cwd, homeDir: fx.root, pathDirs: [], log: () => {}, baseEnv: { XIEGENT_DOCS_MCP: "off", PI_CODING_AGENT_DIR: fx.agentDir } },
	}).catch(() => {});
	assert.equal(seen.length, 1);
	const args = seen[0];
	const realChildEntry = path.join(REPO_ROOT, "extensions", "child-entry.ts");
	assert.equal(countPath(args, realChildEntry), 1, `expected ${realChildEntry} in spawn args: ${args.join(" ")}`);
	assert.ok(!has(args, REPO_ROOT), `bare repo root must not be passed when child-entry.ts exists: ${args.join(" ")}`);
});

function createRecordingPi() {
	const tools = [];
	const commands = [];
	const providers = [];
	const mcpServers = [];
	const eventLog = [];
	const handlers = new Map();
	const api = {
		on: (event, handler) => {
			eventLog.push(event);
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerTool: (tool) => void tools.push(tool.name),
		registerCommand: (name) => void commands.push(name),
		registerProvider: (name) => void providers.push(name),
		registerMcpServer: (name, config) => void mcpServers.push([name, config]),
		registerMessageRenderer: () => {},
		registerFlag: () => {},
		registerShortcut: () => {},
		getAllTools: () => [],
		sendMessage: async () => {},
		sendUserMessage: () => {},
	};
	return { api, tools, commands, providers, mcpServers, eventLog, handlers };
}

function eventCounts(handlers) {
	return Object.fromEntries([...handlers.entries()].map(([k, v]) => [k, v.length]).sort(([a], [b]) => a.localeCompare(b)));
}

async function withCleanChildEnv(overrides, fn) {
	const saved = new Map();
	const inherited = Object.keys(process.env).filter(
		(k) => /^(PI_TASK_|PI_DESIGN_|XIEGENT_)/.test(k) && !k.startsWith("XIEGENT_TEST_"),
	);
	for (const k of new Set([...inherited, ...Object.keys(overrides)])) {
		saved.set(k, Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined);
		if (Object.prototype.hasOwnProperty.call(overrides, k)) {
			if (overrides[k] === undefined) delete process.env[k];
			else process.env[k] = overrides[k];
		} else {
			delete process.env[k];
		}
	}
	try {
		return await fn();
	} finally {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

test("extensions/child-entry.ts matches package.json 10 entries identically at PI_TASK_DEPTH=1 (and no-ops at depth 0)", async () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
	const childEntryHref = new URL("../extensions/child-entry.ts", import.meta.url).href;
	const colabStatusHref = new URL("../extensions/xiegent-ux/colab-status/index.ts", import.meta.url).href;
	const telegramMenuHref = new URL("../extensions/telegram-skill-menu/telegram-skill-menu.ts", import.meta.url).href;
	const mailboxDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-parity-mb-")));

	try {
		for (const docsMode of ["off", undefined]) {
			await withCleanChildEnv({ PI_TASK_DEPTH: "1", PI_TASK_MAILBOX: mailboxDir, XIEGENT_DOCS_MCP: docsMode, ORCA_PANE_KEY: "test-child-pane" }, async () => {
				const full = createRecordingPi();
				for (const rel of pkg.pi.extensions) {
					const mod = await import(new URL(`../${rel.replace(/^\.\//, "")}`, import.meta.url).href);
					await mod.default(full.api);
				}
				const child = createRecordingPi();
				const childMod = await import(childEntryHref);
				await childMod.default(child.api);

				// The 4 new lead-only root entries (3 Orca + role-model-recommend) must register nothing in children.
				for (const rel of [
					"./extensions/orca-agent-status.ts",
					"./extensions/orca-prefill.ts",
					"./extensions/orca-titlebar-spinner.ts",
					"./extensions/role-model-recommend.ts",
				]) {
					const rec = createRecordingPi();
					const mod = await import(new URL(`../${rel.replace(/^\.\//, "")}`, import.meta.url).href);
					await mod.default(rec.api);
					assert.deepEqual(rec.tools, [], `${rel} must register no tools in child`);
					assert.deepEqual(rec.commands, [], `${rel} must register no commands in child`);
					assert.deepEqual(rec.providers, [], `${rel} must register no providers in child`);
					assert.equal(rec.handlers.size, 0, `${rel} must register no handlers in child`);
				}

				// Optional telegram-skill-menu also registers nothing when loaded in a child (R2.2/R2.3).
				const tgChild = createRecordingPi();
				const tgMod = await import(telegramMenuHref);
				await tgMod.default(tgChild.api);
				assert.deepEqual(tgChild.tools, [], "telegram-skill-menu must register no tools in child");
				assert.deepEqual(tgChild.commands, [], "telegram-skill-menu must register no commands in child");
				assert.equal(tgChild.handlers.size, 0, "telegram-skill-menu must register no handlers in child");

				// colab-status registers its session_start / session_shutdown handlers unconditionally and
				// checks `if (isChild(env)) return;` inside the session_start callback. child-entry.ts omits
				// colab-status to avoid loading it in children, so full has exactly colab-status's no-op delta.
				const colabOnly = createRecordingPi();
				const colabMod = await import(colabStatusHref);
				await colabMod.default(colabOnly.api);
				assert.deepEqual(eventCounts(colabOnly.handlers), { session_shutdown: 1, session_start: 1 });
				assert.deepEqual(colabOnly.tools, []);
				assert.deepEqual(colabOnly.commands, []);
				assert.deepEqual(colabOnly.providers, []);

				assert.deepEqual(child.tools, full.tools, `tools mismatch (XIEGENT_DOCS_MCP=${String(docsMode)})`);
				assert.deepEqual(child.commands, full.commands, `commands mismatch (XIEGENT_DOCS_MCP=${String(docsMode)})`);
				assert.deepEqual(child.providers, full.providers, `providers mismatch (XIEGENT_DOCS_MCP=${String(docsMode)})`);

				const expectedCounts = eventCounts(full.handlers);
				for (const [ev, n] of Object.entries(eventCounts(colabOnly.handlers))) {
					expectedCounts[ev] -= n;
				}
				assert.deepEqual(eventCounts(child.handlers), expectedCounts, `handler counts mismatch (XIEGENT_DOCS_MCP=${String(docsMode)})`);

				// Exact pi.on() registration sequence matches once colab-status's [session_start, session_shutdown]
				// pair (immediately after thinking-pin's before_provider_request) is removed.
				const colabStartIdx = full.eventLog.indexOf("before_provider_request") + 3;
				assert.deepEqual(full.eventLog.slice(colabStartIdx, colabStartIdx + 2), colabOnly.eventLog);
				const expectedOrder = [...full.eventLog.slice(0, colabStartIdx), ...full.eventLog.slice(colabStartIdx + 2)];
				assert.deepEqual(child.eventLog, expectedOrder, `event registration sequence mismatch (XIEGENT_DOCS_MCP=${String(docsMode)})`);
				if (docsMode === undefined) {
					const fullDocs = full.mcpServers.map(([n]) => n).filter((n) => n === "context7" || n === "grep_app");
					const childDocs = child.mcpServers.map(([n]) => n).filter((n) => n === "context7" || n === "grep_app");
					assert.deepEqual(childDocs, fullDocs);
					assert.deepEqual(childDocs, ["context7", "grep_app"]);
				} else {
					assert.equal(child.mcpServers.filter(([n]) => n === "context7" || n === "grep_app").length, 0);
				}
				assert.ok(child.tools.includes("ask_lead") && child.tools.includes("report_lead"), `missing child-comm tools: ${child.tools.join(", ")}`);
				assert.ok(child.providers.includes("commandcode"), `missing jev provider: ${child.providers.join(", ")}`);
				assert.ok((child.handlers.get("tool_call")?.length ?? 0) > 0 && (child.handlers.get("tool_result")?.length ?? 0) > 0);
			});
		}

		await withCleanChildEnv({ PI_TASK_DEPTH: undefined }, async () => {
			const lead = createRecordingPi();
			const childMod = await import(childEntryHref);
			await childMod.default(lead.api);
			assert.deepEqual(lead.tools, []);
			assert.deepEqual(lead.commands, []);
			assert.deepEqual(lead.providers, []);
			assert.equal(lead.handlers.size, 0);

			// Positive control: telegram-skill-menu registers its command and handlers in a lead session.
			const tgLead = createRecordingPi();
			const tgMod = await import(telegramMenuHref);
			await tgMod.default(tgLead.api);
			assert.deepEqual(tgLead.commands, ["tg-skill-reload"]);
			assert.deepEqual(eventCounts(tgLead.handlers), { session_shutdown: 1, session_start: 1 });
		});
	} finally {
		fs.rmSync(mailboxDir, { recursive: true, force: true });
	}
});

test("extensions/child-entry.ts enforces child-guards, design-gate, and redact in a child session", async () => {
	await withCleanChildEnv(
		{
			PI_TASK_DEPTH: "1",
			PI_TASK_BASH_ALLOW: "git status",
			XIEGENT_DOCS_MCP: "off",
		},
		async () => {
			const child = createRecordingPi();
			const childMod = await import(new URL("../extensions/child-entry.ts", import.meta.url).href);
			await childMod.default(child.api);

			const runToolCall = async (event) => {
				for (const h of child.handlers.get("tool_call") ?? []) {
					const res = await h(event, { cwd: REPO_ROOT });
					if (res?.block) return res;
				}
				return undefined;
			};

			// 1. child-guards blocks disallowed bash commands.
			const blockedBash = await runToolCall({ toolName: "bash", toolCallId: "b-deny", input: { command: "rm -rf /tmp/x" } });
			assert.equal(blockedBash?.block, true, "disallowed bash command must be blocked");
			const allowedBash = await runToolCall({ toolName: "bash", toolCallId: "b-ok", input: { command: "git status" } });
			assert.equal(allowedBash, undefined, "allowlisted bash command must pass");

			// 2. design-gate blocks editing protected xiegent-guard/index.ts.
			const blockedDesign = await runToolCall({
				toolName: "edit",
				toolCallId: "e-guard",
				input: { path: "extensions/xiegent-guard/index.ts", edits: [{ oldText: "a", newText: "b" }] },
			});
			assert.equal(blockedDesign?.block, true, "design-gate must block protected extension edits in child");
			assert.match(blockedDesign.reason, /design-gate|xiegent-guard|protected/i);

			// 3. redact masks secret patterns in tool_result.
			const secretToken = "ghp_" + "a1b2c3d4e5f6g7h8i9j0k1l2";
			let content = [{ type: "text", text: `output token=${secretToken}` }];
			for (const h of child.handlers.get("tool_result") ?? []) {
				const res = await h({ toolName: "bash", toolCallId: "b-ok", content, isError: false }, { cwd: REPO_ROOT });
				if (res?.content) content = res.content;
			}
			const combined = content.filter((p) => p.type === "text").map((p) => p.text).join("\n");
			assert.ok(!combined.includes(secretToken), `secret leaked in tool_result: ${combined}`);
			assert.ok(combined.includes("[" + "REDACTED:github-token]"), `expected redaction placeholder: ${combined}`);
		},
	);
});
