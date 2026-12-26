// R2 / #140: Linked node_modules protection tests.
// Covers pure findLinkedDepsBlock, lead tool_call, child-entry tool_call,
// bg_run parity, all 11 break-input classes, special regressions, paired
// ordinary/linked shell chains, fail-closed error handling, and fake-binary
// non-execution proof.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LINKED_DEPS_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "linked-deps.ts");
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "index.ts");
const CHILD_ENTRY_PATH = path.join(HERE, "..", "extensions", "child-entry.ts");

const linkedDepsModule = await import(pathToFileURL(LINKED_DEPS_PATH).href);
const CLEAN_ENV = Object.freeze({});
const linkedDeps = {
	...linkedDepsModule,
	findLinkedDepsBlock: (command, cwd, opts = {}) =>
		linkedDepsModule.findLinkedDepsBlock(command, cwd, { env: CLEAN_ENV, ...opts }),
};
const indexModule = await import(pathToFileURL(INDEX_PATH).href);
const childEntryModule = await import(pathToFileURL(CHILD_ENTRY_PATH).href);

const slash = (p) => p.replace(/\\/g, "/");
const REAL_TMP = fs.realpathSync(os.tmpdir());
const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

function makeTempDir(t, prefix) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(REAL_TMP, prefix)));
	t.after(() => {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup.
		}
	});
	return dir;
}

/**
 * Builds a temp fixture set (never links to real repo dependencies):
 * - sourceNm: real directory holding a marker file
 * - linkedWt: worktree dir with .git file, package.json, linked node_modules -> sourceNm, packages/app
 * - ordinaryWt: truly clean worktree dir with .git file, package.json, real directory node_modules,
 *               and packages/app (ordinary only)
 * - linkedWsRoot: ordinary root node_modules with packages/app (ordinary) and packages/linked-ws (linked node_modules)
 * - emptyDir: plain dir with package.json and no node_modules
 */
function makeFixtures(t) {
	const root = makeTempDir(t, "linked-deps-r2-");
	const sourceNm = path.join(root, "shared-source-nm");
	fs.mkdirSync(path.join(sourceNm, "sentinel-pkg"), { recursive: true });
	const markerPath = path.join(sourceNm, "sentinel-pkg", "MARKER.txt");
	fs.writeFileSync(markerPath, "ORIGINAL_MARKER_DO_NOT_TOUCH\n", "utf8");

	const linkedWt = path.join(root, "linked-wt");
	fs.mkdirSync(path.join(linkedWt, "packages", "app"), { recursive: true });
	fs.writeFileSync(path.join(linkedWt, ".git"), "gitdir: ../fake-gitdir\n", "utf8");
	fs.writeFileSync(
		path.join(linkedWt, "package.json"),
		JSON.stringify({ name: "wt-root", workspaces: ["packages/*"], scripts: { typecheck: "echo ok", test: "echo ok" } }),
		"utf8",
	);
	fs.writeFileSync(
		path.join(linkedWt, "packages", "app", "package.json"),
		JSON.stringify({ name: "@wt/app" }),
		"utf8",
	);
	fs.symlinkSync(sourceNm, path.join(linkedWt, "node_modules"), LINK_TYPE);

	const ordinaryWt = path.join(root, "ordinary-wt");
	fs.mkdirSync(path.join(ordinaryWt, "node_modules", "own-pkg"), { recursive: true });
	fs.mkdirSync(path.join(ordinaryWt, "packages", "app"), { recursive: true });
	fs.writeFileSync(path.join(ordinaryWt, ".git"), "gitdir: ../fake-gitdir-2\n", "utf8");
	fs.writeFileSync(
		path.join(ordinaryWt, "package.json"),
		JSON.stringify({ name: "ord-root", workspaces: ["packages/*"], scripts: { typecheck: "echo ok", test: "echo ok" } }),
		"utf8",
	);
	fs.writeFileSync(path.join(ordinaryWt, "packages", "app", "package.json"), JSON.stringify({ name: "@ord/app" }), "utf8");

	const linkedWsRoot = path.join(root, "linked-ws-root");
	fs.mkdirSync(path.join(linkedWsRoot, "node_modules", "own-pkg"), { recursive: true });
	fs.mkdirSync(path.join(linkedWsRoot, "packages", "app"), { recursive: true });
	fs.mkdirSync(path.join(linkedWsRoot, "packages", "linked-ws"), { recursive: true });
	fs.writeFileSync(path.join(linkedWsRoot, ".git"), "gitdir: ../fake-gitdir-3\n", "utf8");
	fs.writeFileSync(
		path.join(linkedWsRoot, "package.json"),
		JSON.stringify({ name: "ws-linked-root", workspaces: ["packages/*"], scripts: { typecheck: "echo ok", test: "echo ok" } }),
		"utf8",
	);
	fs.writeFileSync(path.join(linkedWsRoot, "packages", "app", "package.json"), JSON.stringify({ name: "@lws/app" }), "utf8");
	fs.writeFileSync(
		path.join(linkedWsRoot, "packages", "linked-ws", "package.json"),
		JSON.stringify({ name: "@lws/linked-ws" }),
		"utf8",
	);
	fs.symlinkSync(sourceNm, path.join(linkedWsRoot, "packages", "linked-ws", "node_modules"), LINK_TYPE);

	const emptyDir = path.join(root, "empty-proj");
	fs.mkdirSync(emptyDir, { recursive: true });
	fs.writeFileSync(path.join(emptyDir, "package.json"), JSON.stringify({ name: "empty-proj" }), "utf8");

	return { root, sourceNm, markerPath, linkedWt, ordinaryWt, linkedWsRoot, emptyDir };
}

function wireLeadHarness(t, opts = {}) {
	const plainLive = opts.liveRoot ?? makeTempDir(t, "linked-deps-live-");
	const handlers = {};
	const commands = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: (name, spec) => {
			commands[name] = spec;
		},
	};
	const linkedDepsOpts = { env: CLEAN_ENV, ...opts.linkedDeps };
	indexModule.guardrailsExtension({ child: false, liveRoot: plainLive, ...opts, linkedDeps: linkedDepsOpts })(pi);
	const call = (toolName, input, cwd) => handlers.tool_call[0]({ toolName, input, toolCallId: "c1" }, { cwd });
	return {
		call,
		bash: (command, cwd) => call("bash", { command }, cwd),
		bgRun: (input, cwd) => call("bg_run", { label: "t", ...input }, cwd),
		command: async (name, args, cwd) => commands[name].handler(args, { cwd, ui: { notify: () => {} } }),
	};
}

async function wireChildEntryHarness(t) {
	// Model a fresh child, not the role (e.g. a read-only reviewer) running this test.
	// Keep every registered handler; only the mock entry point sees the fixture env.
	const home = makeTempDir(t, "linked-deps-child-");
	const childEnv = { PI_TASK_DEPTH: "1", HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: home };
	for (const key of ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) {
		if (process.env[key] !== undefined) childEnv[key] = process.env[key];
	}
	const inChild = async (run) => {
		const parent = process.env;
		try {
			process.env = childEnv;
			return await run();
		} finally {
			process.env = parent;
		}
	};
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: () => {},
		registerTool: () => {},
		registerFlag: () => {},
		registerShortcut: () => {},
		registerProvider: () => {},
		getFlag: () => undefined,
		sendMessage: () => {},
		appendEntry: () => {},
		events: { on: () => () => {}, emit: () => {} },
	};
	await inChild(() => childEntryModule.default(pi));
	const runToolCall = (toolName, input, cwd) => inChild(async () => {
		for (const h of handlers.tool_call ?? []) {
			const res = await h({ toolName, input, toolCallId: "child-1" }, { cwd });
			if (res?.block) return res;
		}
		return undefined;
	});
	return {
		bash: (command, cwd) => runToolCall("bash", { command }, cwd),
		bgRun: (input, cwd) => runToolCall("bg_run", { label: "t", ...input }, cwd),
	};
}

function assertSafeBlockReason(reason, label) {
	const text = String(reason ?? "");
	assert.match(text, /\[guardrails\]/, `${label}: must carry guardrails tag`);
	assert.match(text, /not run|blocked before execution/i, `${label}: must state command was not run`);
	assert.match(text, /worktree|dedicated/i, `${label}: must mention separate worktree guidance`);
	// Must NOT suggest deleting/unlinking node_modules or give a guessed removal command.
	assert.doesNotMatch(
		text,
		/\b(rm\s|rmdir\s|unlink\s|del\s|Remove-Item)/i,
		`${label}: reason must never suggest a removal command`,
	);
}

function assertBlocked(res, label) {
	assert.ok(res?.block === true || typeof res?.reason === "string", `${label}: expected block, got ${JSON.stringify(res)}`);
	assertSafeBlockReason(res.reason, label);
}

function assertAllowed(res, label) {
	assert.equal(res, undefined, `${label}: expected allow, got ${JSON.stringify(res)}`);
}

// ---------------------------------------------------------------------------
// 1. Existing baseline behavior pinned as regression (read-only guard)
// ---------------------------------------------------------------------------
test("baseline regression: read-only mode already blocks npm install in ordinary dir", async (t) => {
	const fx = makeFixtures(t);
	const h = wireLeadHarness(t);
	await h.command("readonly", "on", fx.ordinaryWt);
	const res = h.bash("npm install left-pad", fx.ordinaryWt);
	assert.ok(res?.block === true, "RO mode blocks npm install");
	assert.match(String(res.reason), /Read-only mode is on/);
	assertAllowed(h.bash("npm run typecheck", fx.ordinaryWt), "RO mode still allows npm run typecheck");
});

// ---------------------------------------------------------------------------
// 2. Core detection: entrypoints, subcommands/aliases, non-installs, error contract
// ---------------------------------------------------------------------------
test("pure findLinkedDepsBlock: blocks mutating npm entrypoints and aliases on linked worktree", (t) => {
	const fx = makeFixtures(t);
	const winNpmCmd = path.join(fx.root, "tools", "npm.cmd");
	const winNpmExe = path.join(fx.root, "tools", "NPM.EXE");
	const npmCli = path.join(fx.root, "tools", "npm-cli.js");

	const mutating = [
		"npm ci",
		"npm clean-install",
		"npm ic",
		"npm install-clean",
		"npm ci-test",
		"npm cit",
		"npm install-ci-test",
		"npm clean-install-test",
		"npm install",
		"npm i",
		"npm add lodash",
		"npm install-test",
		"npm it",
		"npm uninstall lodash",
		"npm un lodash",
		"npm remove lodash",
		"npm rm lodash",
		"npm r lodash",
		"npm update",
		"npm up",
		"npm upgrade",
		"npm dedupe",
		"npm ddp",
		"npm prune",
		"npm rebuild",
		"npm rb",
		"npm link",
		"npm ln",
		"npm audit fix",
		"NPM ci",
		"npm.cmd ci",
		"npm.exe install",
		"Npm.Cmd clean-install",
		`'npm' ci`,
		`"npm" install`,
		`"${winNpmCmd}" ci`,
		`"${slash(winNpmExe)}" install`,
		`node "${npmCli}" ci`,
		`node.exe --no-warnings "${slash(npmCli)}" install`,
		`./npm-cli.js ci`,
	];

	for (const cmd of mutating) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt), `linked: ${cmd}`);
	}

	// Ordinary folder and empty folder allow clean standalone installs.
	for (const cmd of ["npm ci", "npm install", "npm clean-install", `node "${npmCli}" ci`]) {
		assertAllowed(linkedDeps.findLinkedDepsBlock(cmd, fx.ordinaryWt), `ordinary: ${cmd}`);
		assertAllowed(linkedDeps.findLinkedDepsBlock(cmd, fx.emptyDir), `empty: ${cmd}`);
	}
});

test("pure findLinkedDepsBlock: allows clear non-install npm calls and string outputs on linked worktree", (t) => {
	const fx = makeFixtures(t);
	const allowed = [
		"npm test",
		"npm t",
		"npm run typecheck",
		"npm run-script build",
		"npm --version",
		"npm -v",
		"npm --help",
		"npm -h",
		"npm ls",
		"npm view typescript version",
		"npm outdated",
		"npm audit",
		"npm audit --json",
		"npm --silent run typecheck",
		`npm --prefix "${slash(fx.linkedWt)}" test`,
		`npm --prefix="${slash(fx.linkedWt)}" run typecheck`,
		`echo "npm ci"`,
		`printf '%s\n' 'npm install'`,
		`echo "npm ci" | grep npm`,
		`# npm ci`,
		`echo ok # npm ci`,
		`ls -la`,
		`git status`,
	];
	for (const cmd of allowed) {
		assertAllowed(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt), `non-install: ${cmd}`);
	}
});

// ---------------------------------------------------------------------------
// 3. All 11 break-input classes & special regressions
// ---------------------------------------------------------------------------
test("11 classes: prefixes (env/command/path), state changes (cd/pushd/subshell), re-entry & depth", (t) => {
	const fx = makeFixtures(t);
	const linkedSlash = slash(fx.linkedWt);
	const ordSlash = slash(fx.ordinaryWt);

	const blockedOnLinked = [
		// Class 1: prefix wrappers
		"env npm ci",
		"env FOO=1 npm ci",
		`env -S "npm ci"`,
		"command npm ci",
		"command -p npm install",
		"exec npm ci",
		"nohup npm ci",
		"time npm ci",
		"timeout 30 npm ci",
		"nice npm ci",
		// Class 2: state change (cd / pushd / subshell)
		`cd "${linkedSlash}" && npm ci`,
		`pushd "${linkedSlash}" && npm install`,
		`(cd "${linkedSlash}" && npm ci)`,
		`(cd "${ordSlash}" && true) && npm ci`, // subshell cd must not leak out to linked cwd!
		`cd "${ordSlash}" || npm ci`, // fallback runs in linked cwd!
		`cd "$UNKNOWN_DIR" && npm ci`,
		`popd && npm ci`,
		// Class 4: re-entry (sh -c, eval, cmd /c, substitutions, arithmetic substitution)
		`sh -c 'npm ci'`,
		`bash -lc "npm install"`,
		`eval "npm ci"`,
		`cmd /c "npm ci"`,
		`echo $(npm ci)`,
		"echo `npm ci`",
		`cat <(npm ci)`,
		`echo $(( $(npm ci) + 1 ))`,
		`(( $(npm ci) ))`,
		`sh <<'EOF'\nnpm ci\nEOF`,
		`echo "npm ci" | sh`,
		// Exceeding walkSegments MAX_WALK_DEPTH (4): 5 & 6 levels deep
		`sh -c 'sh -c "sh -c \\"sh -c \\\\\\"sh -c \\\\\\\\\\\\\\"npm ci\\\\\\\\\\\\\\"\\\\\\"\\""'`,
		`echo $(echo $(echo $(echo $(echo $(npm ci)))))`,
	];

	for (const cmd of blockedOnLinked) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt), `class 1/2/4 on linked: ${cmd}`);
	}

	// From ordinary cwd targeting linked via env -C / cd / pushd / subshell
	for (const cmd of [
		`env -C "${linkedSlash}" npm ci`,
		`env --chdir="${linkedSlash}" npm ci`,
		`cd "${linkedSlash}" && npm ci`,
		`pushd "${linkedSlash}" && npm ci`,
		`(cd "${linkedSlash}" && npm ci)`,
	]) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(cmd, fx.ordinaryWt), `from ordinary into linked: ${cmd}`);
	}
});

test("11 classes: expansion, empty arg shift, redirections, pipe/xargs, options/env-prefix, comments/continuations", (t) => {
	const fx = makeFixtures(t);
	const linkedSlash = slash(fx.linkedWt);
	const linkedWin = process.platform === "win32" ? fx.linkedWt.replace(/\//g, "\\") : "\\linked\\wt";
	if (process.platform !== "win32") {
		fs.symlinkSync(fx.linkedWt, path.resolve(fx.ordinaryWt, linkedWin));
	}
	assert.equal(
		fs.realpathSync(path.resolve(fx.ordinaryWt, linkedWin)),
		fs.realpathSync(fx.linkedWt),
		"linkedWin fixture must resolve to linkedWt",
	);

	// Blocked even when cwd is ordinary (dynamic/ambiguous OR explicit target is linked)
	const blockedFromOrdinary = [
		// Class 5: dynamic subcommand / option expansion
		"CMD=ci; npm $CMD",
		'npm "$CMD"',
		"npm ${SUB:-ci}",
		"npm $(echo ci)",
		"npm i*",
		"npm {ci,test}",
		"OPT=--prefix; npm $OPT . ci",
		"npm --prefix=$TARGET ci",
		"npm --prefix $TARGET ci",
		"npm $ARGS",
		"npm --unknown-opt install test",
		// Class 7: pipe / stdin xargs
		"echo ci | xargs npm",
		"printf 'install\\n' | xargs -n 1 npm",
		"echo lodash | xargs npm install",
		"echo fix | xargs npm audit",
		"xargs -I{} npm {} < list.txt",
		// Class 8: option injection pointing into linked tree or linked workspace
		`npm --prefix "${linkedSlash}" ci`,
		`npm --prefix="${linkedSlash}" ci`,
		`npm -C "${linkedSlash}" ci`,
		`npm -C"${linkedSlash}" ci`,
		`npm ci --prefix "${linkedSlash}"`,
		`npm ci --prefix="${linkedSlash}"`,
		`npm ci -C "${linkedSlash}"`,
		`npm ci -C"${linkedSlash}"`,
		`npm_config_prefix="${linkedSlash}" npm ci`,
		`NPM_CONFIG_PREFIX="${linkedSlash}" npm ci`,
		`env npm_config_prefix="${linkedSlash}" npm ci`,
		`export npm_config_prefix="${linkedSlash}" && npm ci`,
		`npm_config_prefix="$DIR" npm ci`,
		// Class 9: line continuations targeting linked tree
		`npm --pre\\\nfix="${linkedSlash}" ci`,
		// Class 11: Windows path quoting & backslashes targeting linked tree
		`npm --prefix "${linkedWin}" ci`,
		`npm --prefix="${linkedWin}" ci`,
		`cd "${linkedWin}" && npm ci`,
	];

	for (const cmd of blockedFromOrdinary) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(cmd, fx.ordinaryWt), `blocked from ordinary: ${cmd}`);
	}

	// Workspace option injection targeting a linked workspace under an ordinary root
	for (const cmd of [
		`npm --workspace packages/linked-ws ci`,
		`npm -w packages/linked-ws install`,
		`npm -wpackages/linked-ws ci`,
	]) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWsRoot), `blocked from linkedWsRoot: ${cmd}`);
	}

	// Blocked on linked tree (cwd is linkedWt)
	const blockedOnLinked = [
		// Special regression: empty arg shifting subcommand position (must NOT misread as `npm test`!)
		"npm --tag '' install test",
		'npm --tag "" ci test',
		"npm --loglevel '' install test",
		// Class 6: redirections around npm
		"npm ci > /dev/null 2>&1",
		"npm > out.log ci",
		"npm ci < /dev/null",
		// Class 7: pipe output from npm ci
		"npm ci | cat",
		// Class 8: workspaces on linked root
		"npm --workspace packages/app ci",
		"npm -w packages/app install",
		"npm --workspaces ci",
		"npm -ws ci",
		// Class 9: line continuations & newline chain
		"npm \\\nci",
		"np\\\nm c\\\ni",
		"echo ok\nnpm ci",
	];

	for (const cmd of blockedOnLinked) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt), `blocked on linked: ${cmd}`);
	}
});

test("11 classes: path/link variants (subdir, alias, broken link, remote UNC, lstat error) and stale state swap", (t) => {
	const fx = makeFixtures(t);

	// Subfolder of linked worktree
	const subDir = path.join(fx.linkedWt, "packages", "app");
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci", subDir), "subdir of linked worktree");

	// Non-existent nested subdir inside linked worktree
	const missingSub = path.join(fx.linkedWt, "packages", "new-pkg");
	assertBlocked(
		linkedDeps.findLinkedDepsBlock(`npm --prefix "${slash(missingSub)}" ci`, fx.ordinaryWt),
		"non-existent subdir under linked worktree",
	);

	// Path alias (symlink to linked worktree AND symlink directly to its subdir!)
	const aliasRoot = path.join(fx.root, "alias-wt");
	const aliasSub = path.join(fx.root, "alias-sub");
	fs.symlinkSync(fx.linkedWt, aliasRoot, LINK_TYPE);
	fs.symlinkSync(subDir, aliasSub, LINK_TYPE);
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci", aliasRoot), "path alias to linked worktree");
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci", aliasSub), "path alias directly to subdir of linked worktree");

	// Broken symlink / broken junction for node_modules
	const brokenProj = path.join(fx.root, "broken-proj");
	fs.mkdirSync(brokenProj, { recursive: true });
	const doomedTarget = path.join(fx.root, "doomed-nm");
	fs.mkdirSync(doomedTarget, { recursive: true });
	fs.symlinkSync(doomedTarget, path.join(brokenProj, "node_modules"), LINK_TYPE);
	fs.rmSync(doomedTarget, { recursive: true, force: true });
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci", brokenProj), "broken node_modules link");

	// Remote / UNC paths must be rejected WITHOUT calling lstatSync
	let lstatCalled = false;
	const spyFs = {
		lstatSync: () => {
			lstatCalled = true;
			throw new Error("should never probe remote path");
		},
		realpathSync: () => {
			lstatCalled = true;
			throw new Error("should never probe remote path");
		},
	};
	for (const remote of [
		`npm --prefix "//remote-host/share/proj" ci`,
		`npm --prefix '\\\\remote-host\\share\\proj' ci`,
		`npm --prefix "\\\\\\\\remote-host\\share\\proj" ci`,
		`npm --prefix '\\\\?\\UNC\\remote-host\\share\\proj' ci`,
	]) {
		lstatCalled = false;
		assertBlocked(linkedDeps.findLinkedDepsBlock(remote, fx.ordinaryWt, { fs: spyFs }), `remote: ${remote}`);
		assert.equal(lstatCalled, false, `must not probe fs for remote path: ${remote}`);
	}

	// lstat error (EACCES) fails closed both in pure helper and through guardrails tool_call (not turned to allow by outer catch)
	const errFs = {
		lstatSync: () => {
			const e = new Error("EACCES: permission denied");
			e.code = "EACCES";
			throw e;
		},
		realpathSync: (p) => p,
	};
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci", fx.ordinaryWt, { fs: errFs }), "pure lstat EACCES fails closed");
	const hErr = wireLeadHarness(t, { linkedDeps: { fs: errFs } });
	assertBlocked(hErr.bash("npm ci", fx.ordinaryWt), "tool_call lstat error must not fail open in outer catch");

	// Class 3: stale state reuse — swap real dir <-> link between calls (no caching)
	const swapProj = path.join(fx.root, "swap-proj");
	const swapNm = path.join(swapProj, "node_modules");
	fs.mkdirSync(swapNm, { recursive: true });
	assertAllowed(linkedDeps.findLinkedDepsBlock("npm ci", swapProj), "before swap: ordinary dir allowed");
	fs.rmSync(swapNm, { recursive: true, force: true });
	fs.symlinkSync(fx.sourceNm, swapNm, LINK_TYPE);
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci", swapProj), "after swap to link: immediately blocked");
	fs.rmSync(swapNm, { recursive: true, force: true });
	fs.mkdirSync(swapNm, { recursive: true });
	assertAllowed(linkedDeps.findLinkedDepsBlock("npm ci", swapProj), "after swap back to ordinary dir: allowed again");
});

test("R2: workspace metadata cannot trigger remote probes or silently skip an unresolved glob", () => {
	const root = path.resolve("fixture-workspaces");
	for (const pattern of ["//server/share/*", "\\\\server\\share\\*", "//server/share/app", "packages/**/app", "packages/*/*"]) {
		const probes = [];
		const fakeFs = {
			lstatSync(p) {
				if (p !== root && p !== path.join(root, ".git") && p !== path.join(root, "node_modules") && p !== path.join(root, "package.json")) probes.push(p);
				if (path.basename(p) === "node_modules") throw Object.assign(new Error(), { code: "ENOENT" });
				return { isSymbolicLink: () => false, isDirectory: () => true };
			},
			realpathSync(p) { if (p !== root) probes.push(p); return p; },
			readFileSync(p) { if (p !== path.join(root, "package.json")) probes.push(p); return JSON.stringify({ workspaces: [pattern] }); },
			readdirSync(p) { probes.push(p); return []; },
		};
		const result = linkedDeps.findLinkedDepsBlock("npm ci --workspaces", root, { fs: fakeFs, env: {} });
		assert.deepEqual(probes, [], pattern);
		assertBlocked(result, pattern);
	}
});

test("R2: a nested git marker or exhausted ancestor budget does not authorize installs; errors omit input", (t) => {
	const fx = makeFixtures(t);
	const nested = path.join(fx.linkedWt, "nested");
	fs.mkdirSync(path.join(nested, ".git"), { recursive: true });
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci", nested), "nested git dir without its own npm project");
	const noRoot = {
		lstatSync(p) {
			if ([".git", "node_modules"].includes(path.basename(p))) throw Object.assign(new Error(), { code: "ENOENT" });
			return { isDirectory: () => true, isSymbolicLink: () => false };
		},
		realpathSync: p => p,
	};
	const deep = path.resolve(fx.root, "d/".repeat(70));
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci", deep, { fs: noRoot, env: {} }), "incomplete ancestor walk");
	for (const cmd of ["npm ci", "npm --private-argument ci", "npm private-argument"]) {
		const res = linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt);
		assertBlocked(res, cmd);
		assert.doesNotMatch(res.reason, /private-argument|linked-wt|linked-deps-r2-/);
	}
});

test("R2: inherited npm config is consulted on each call, without touching unrelated values", (t) => {
	const fx = makeFixtures(t);
	const npmKeys = [
		"npm_config_prefix",
		"NPM_CONFIG_PREFIX",
		"npm_config_workspace",
		"NPM_CONFIG_WORKSPACE",
		"npm_config_workspaces",
		"NPM_CONFIG_WORKSPACES",
	];
	const saved = Object.fromEntries(npmKeys.map((k) => [k, process.env[k]]));
	try {
		for (const k of npmKeys) delete process.env[k];
		process.env.npm_config_prefix = fx.linkedWt;
		assertBlocked(linkedDepsModule.findLinkedDepsBlock("npm ci", fx.ordinaryWt), "inherited prefix");
		assertAllowed(linkedDepsModule.findLinkedDepsBlock("npm test", fx.ordinaryWt), "inherited prefix with non-install");
		process.env.npm_config_prefix = fx.ordinaryWt;
		assertAllowed(linkedDepsModule.findLinkedDepsBlock("npm ci", fx.ordinaryWt), "updated prefix");
		assertBlocked(linkedDepsModule.findLinkedDepsBlock("npm ci", fx.linkedWt), "global env prefix does not replace local cwd");
	} finally {
		for (const k of npmKeys) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}
	const env = { get unrelated() { throw new Error("unrelated environment read"); } };
	assertAllowed(linkedDepsModule.findLinkedDepsBlock("npm ci", fx.ordinaryWt, { env }), "no unrelated reads");
	// Extra linked workspace outside packages/* proves NPM_CONFIG_WORKSPACE itself triggers inspection
	const extraWs = path.join(fx.ordinaryWt, "extra-linked-ws");
	fs.mkdirSync(extraWs, { recursive: true });
	fs.symlinkSync(fx.sourceNm, path.join(extraWs, "node_modules"), LINK_TYPE);
	assertAllowed(linkedDepsModule.findLinkedDepsBlock("npm ci", fx.ordinaryWt, { env: {} }), "without inherited workspace stays allowed");
	assertBlocked(
		linkedDepsModule.findLinkedDepsBlock("npm ci", fx.ordinaryWt, { env: { NPM_CONFIG_WORKSPACE: "extra-linked-ws" } }),
		"inherited workspace",
	);
});

test("R2: argv quoting, boolean options and ambiguous cd cannot hide an install", (t) => {
	const fx = makeFixtures(t);
	const ordinary = slash(fx.ordinaryWt);
	const linked = slash(fx.linkedWt);
	const calls = [
		'command "-p" npm ci', 'env "-i" npm ci', 'env "FOO=bar" npm ci',
		'node "--no-warnings" npm-cli.js ci', 'node --inspect npm-cli.js ci',
		"npm --color install test", "npm --install-links install test", "npm --workspaces-update install test",
		`cd "${ordinary}/missing"; npm ci`, `cd "${ordinary}" | npm ci`,
		`npm_config_prefix="${ordinary}" npm ci`,
		"np''m ci", "n\\pm ci", "$'n\\x70m' ci",
	];
	const nested = [
		`env "npm_config_prefix=${linked}" npm ci`,
		`env -C "${linked}" sh -c 'npm ci'`,
		`npm_config_prefix="${linked}" sh -c 'npm ci'`,
		`ln -s target node_modules && sh -c 'npm ci'`,
	];
	assert.deepEqual([
		...calls.filter(cmd => !linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt)),
		...nested.filter(cmd => !linkedDeps.findLinkedDepsBlock(cmd, fx.ordinaryWt)),
	], []);
});

test("R2: everyday commands, incidental npm text and quoted non-install options stay usable", (t) => {
	const fx = makeFixtures(t);
	for (const cmd of [
		'npm "--silent" test', 'npm "--version"', "npm --color test", "npm --color false test", "npm --install-links run typecheck",
		"git grep npm", "node --test tests/npm-install.test.mjs", "node -e 'console.log(\"npm ci\")'",
		"cat <<'EOF'\nnpm ci\nEOF", "printf '%s' 'npm ci' | grep npm", "echo npm && npm test",
		"npm test -- --grep 'npm ci'", "npm run typecheck && npm --version",
	]) assertAllowed(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt), cmd);
});

test("special regressions: npm shadowing/redefinition, preceding link creation, and ambiguous compound chains", (t) => {
	const fx = makeFixtures(t);
	const srcSlash = slash(fx.sourceNm);

	const blockedEvenOnEmpty = [
		// npm function redefinition / shadowing
		`npm() { command npm ci; }; npm test`,
		`function npm { command npm ci; }; npm --version`,
		`alias npm='npm ci'; npm test`,
		`hash -p /fake/npm npm && npm test`,
		// Preceding link creation before install (node_modules does not exist yet at check time!)
		`ln -s "${srcSlash}" node_modules && npm ci`,
		`ln -snf "${srcSlash}" ./node_modules && npm install`,
		`mklink /J node_modules "${fx.sourceNm.replace(/\//g, "\\")}" && npm ci`,
		`cmd /c "mklink /J node_modules C:\\nonexistent" && npm ci`,
		`node -e "require('fs').symlinkSync('a','node_modules')" && npm ci`,
		`npm link && npm ci`,
	];

	for (const cmd of blockedEvenOnEmpty) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(cmd, fx.emptyDir), `special regression on empty dir: ${cmd}`);
	}
});

// ---------------------------------------------------------------------------
// 4. Paired ordinary vs linked normal shell chains (cd + npm ci + npm run typecheck, bg_run)
// ---------------------------------------------------------------------------
test("paired normal chains: literal cd + npm ci + npm run typecheck and bg_run cwd", (t) => {
	const fx = makeFixtures(t);
	const h = wireLeadHarness(t);

	const linkedChain = `cd "${slash(fx.linkedWt)}" && npm ci && npm run typecheck`;
	const ordinaryChain = `cd "${slash(fx.ordinaryWt)}" && npm ci && npm run typecheck`;
	const emptyChain = `cd "${slash(fx.emptyDir)}" && npm ci && npm run typecheck`;

	// Linked tree: blocked on both bash and bg_run
	assertBlocked(h.bash(linkedChain, fx.emptyDir), "bash literal cd + npm ci + typecheck on linked");
	assertBlocked(h.bgRun({ command: linkedChain }, fx.emptyDir), "bg_run literal cd + npm ci + typecheck on linked");
	assertBlocked(
		h.bgRun({ command: "npm ci && npm run typecheck", cwd: fx.linkedWt }, fx.emptyDir),
		"bg_run cwd=linked with npm ci && npm run typecheck",
	);

	// Ordinary / empty tree: kept usable when unambiguous
	assertAllowed(h.bash(ordinaryChain, fx.emptyDir), "bash literal cd + npm ci + typecheck on ordinary");
	assertAllowed(h.bgRun({ command: ordinaryChain }, fx.emptyDir), "bg_run literal cd + npm ci + typecheck on ordinary");
	assertAllowed(h.bash(emptyChain, fx.ordinaryWt), "bash literal cd + npm ci + typecheck on empty");
	assertAllowed(
		h.bgRun({ command: "npm ci && npm run typecheck", cwd: fx.ordinaryWt }, fx.emptyDir),
		"bg_run cwd=ordinary with npm ci && npm run typecheck",
	);
});

// ---------------------------------------------------------------------------
// 5. Lead & child-entry integration + allowLiveEdit independence + fake binary non-execution
// ---------------------------------------------------------------------------
test("lead & child-entry tool_call and bg_run: independent of allowLiveEdit, preserves marker via fake binary", async (t) => {
	const fx = makeFixtures(t);
	const lead = wireLeadHarness(t);
	const child = await wireChildEntryHarness(t);

	// Enable /allow-live-edit on — linked-deps guard MUST still block!
	await lead.command("allow-live-edit", "on", fx.linkedWt);
	assertBlocked(lead.bash("npm ci", fx.linkedWt), "lead bash blocked even with /allow-live-edit on");
	assertBlocked(
		lead.bgRun({ command: "npm ci", cwd: fx.linkedWt }, fx.ordinaryWt),
		"lead bg_run blocked in bg_run cwd even with /allow-live-edit on",
	);
	assertAllowed(lead.bash("npm run typecheck", fx.linkedWt), "lead bash allows non-install on linked");
	assertAllowed(lead.bash("npm ci", fx.ordinaryWt), "lead bash allows install on ordinary");

	// Child entry shares the exact same guardrails handler
	assertBlocked(await child.bash("npm ci", fx.linkedWt), "child-entry bash blocked on linked");
	assertBlocked(
		await child.bgRun({ command: "npm ci", cwd: fx.linkedWt }, fx.ordinaryWt),
		"child-entry bg_run blocked on linked cwd",
	);
	assertAllowed(await child.bash("npm run typecheck", fx.linkedWt), "child-entry bash allows typecheck on linked");
	assertAllowed(await child.bash("npm ci", fx.ordinaryWt), "child-entry bash allows standalone install on ordinary");

	// Fake executable proof: simulate tool dispatch wrapper using a fake npm script that writes a trace file if run.
	const fakeBinDir = path.join(fx.root, "fake-bin");
	fs.mkdirSync(fakeBinDir, { recursive: true });
	const traceFile = path.join(fx.root, "fake-npm-ran.txt");
	const fakeScript = path.join(fakeBinDir, "npm-cli.js");
	fs.writeFileSync(
		fakeScript,
		`require("node:fs").writeFileSync(${JSON.stringify(traceFile)}, "RAN:" + process.argv.slice(2).join(" "));\n`,
		"utf8",
	);

	const dispatch = (cmd, cwd) => {
		const verdict = lead.bash(cmd, cwd);
		if (verdict?.block) return { executed: false, verdict };
		// Only executes safe fake node script (never real npm!) when guard explicitly allowed.
		const res = spawnSync(process.execPath, [fakeScript, "ci"], {
			cwd,
			windowsHide: true,
			encoding: "utf8",
		});
		assert.equal(res.status, 0, "fake binary control must exit 0");
		return { executed: true, verdict };
	};

	// Negative case (linked): guard blocks before dispatch -> fake binary never executes, marker untouched
	const blockedRun = dispatch(`node "${slash(fakeScript)}" ci`, fx.linkedWt);
	assert.equal(blockedRun.executed, false, "blocked command must not dispatch");
	assertBlocked(blockedRun.verdict, "dispatch verdict on linked");
	assert.equal(fs.existsSync(traceFile), false, "fake binary must never have run on blocked call");
	assert.equal(
		fs.readFileSync(fx.markerPath, "utf8"),
		"ORIGINAL_MARKER_DO_NOT_TOUCH\n",
		"linked source marker must remain intact",
	);

	// Positive control (ordinary): guard allows -> fake binary runs and writes trace
	const allowedRun = dispatch(`node "${slash(fakeScript)}" ci`, fx.ordinaryWt);
	assert.equal(allowedRun.executed, true, "ordinary install must be allowed to dispatch");
	assert.equal(fs.existsSync(traceFile), true, "positive control fake binary ran");
});

// ---------------------------------------------------------------------------
// 6. Reviewer findings regressions (empty --prefix, .exe/non-benign preceding, npm exec)
// ---------------------------------------------------------------------------
test("R2 finding 1: empty --prefix / -C fails closed while unequivocal nonlinked prefix stays allowed", async (t) => {
	const fx = makeFixtures(t);
	const ordSlash = slash(fx.ordinaryWt);
	const lead = wireLeadHarness(t);
	const child = await wireChildEntryHarness(t);

	const ambiguousEmptyPrefix = [
		`npm ci --prefix "${ordSlash}" --prefix=`,
		`npm_config_prefix="${ordSlash}" npm ci --prefix ''`,
		`npm --prefix "${ordSlash}" --prefix '' ci`,
		`npm --prefix= ci`,
		`npm ci -C ''`,
	];

	for (const cmd of ambiguousEmptyPrefix) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt), `pure empty prefix: ${cmd}`);
		assertBlocked(lead.bash(cmd, fx.linkedWt), `lead bash empty prefix: ${cmd}`);
		assertBlocked(lead.bgRun({ command: cmd, cwd: fx.linkedWt }, fx.ordinaryWt), `lead bg_run empty prefix: ${cmd}`);
		assertBlocked(await child.bash(cmd, fx.linkedWt), `child bash empty prefix: ${cmd}`);
		assertBlocked(
			await child.bgRun({ command: cmd, cwd: fx.linkedWt }, fx.ordinaryWt),
			`child bg_run empty prefix: ${cmd}`,
		);
	}

	// Positive controls: unequivocal nonlinked target stays usable
	for (const cmd of [
		`npm --prefix "${ordSlash}" ci`,
		`npm ci --prefix "${ordSlash}"`,
		`npm --prefix "${ordSlash}" test`,
	]) {
		assertAllowed(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt), `pure unequivocal prefix: ${cmd}`);
		assertAllowed(lead.bash(cmd, fx.linkedWt), `lead bash unequivocal prefix: ${cmd}`);
		assertAllowed(await child.bash(cmd, fx.linkedWt), `child bash unequivocal prefix: ${cmd}`);
	}
});

test("R2 finding 2: Windows .exe and non-benign preceding commands fail closed; benign antecedents stay usable", async (t) => {
	const fx = makeFixtures(t);
	const ordSlash = slash(fx.ordinaryWt);
	const lead = wireLeadHarness(t);
	const child = await wireChildEntryHarness(t);

	const riskyPreceding = [
		`python.exe -c "pass"; npm ci`,
		`powershell.exe -Command "echo ok" && npm ci`,
		`git.exe status && npm ci`,
		`mv.exe a b && npm ci`,
		`custom-tool.exe && npm ci`,
		`make prepare && npm ci`,
	];

	for (const cmd of riskyPreceding) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(cmd, fx.emptyDir), `pure risky preceding: ${cmd}`);
		assertBlocked(lead.bash(cmd, fx.emptyDir), `lead bash risky preceding: ${cmd}`);
		assertBlocked(lead.bgRun({ command: cmd, cwd: fx.emptyDir }, fx.ordinaryWt), `lead bg_run risky preceding: ${cmd}`);
		assertBlocked(await child.bash(cmd, fx.emptyDir), `child bash risky preceding: ${cmd}`);
		assertBlocked(
			await child.bgRun({ command: cmd, cwd: fx.emptyDir }, fx.ordinaryWt),
			`child bg_run risky preceding: ${cmd}`,
		);
	}

	// Positive controls: literal cd + npm ci + typecheck and benign read-only antecedents stay usable on ordinary tree
	for (const cmd of [
		`cd "${ordSlash}" && npm ci && npm run typecheck`,
		`echo ok && npm ci`,
		`pwd && npm ci`,
		`df -h . | tail -1 && du -sh . && uptime && npm ci`,
	]) {
		assertAllowed(linkedDeps.findLinkedDepsBlock(cmd, fx.ordinaryWt), `pure benign antecedent: ${cmd}`);
		assertAllowed(lead.bash(cmd, fx.ordinaryWt), `lead bash benign antecedent: ${cmd}`);
		assertAllowed(await child.bash(cmd, fx.ordinaryWt), `child bash benign antecedent: ${cmd}`);
	}
});

test("R2 finding 3: npm exec with explicit nested npm install is blocked on linked tree; non-install exec stays allowed", async (t) => {
	const fx = makeFixtures(t);
	const npmCli = path.join(fx.root, "tools", "npm-cli.js");
	const lead = wireLeadHarness(t);
	const child = await wireChildEntryHarness(t);

	const nestedMutating = [
		`npm exec -- npm ci`,
		`npm exec npm ci`,
		`npm exec --yes -- npm.cmd clean-install`,
		`npm exec -- node "${slash(npmCli)}" ci`,
		`npm exec -c "npm ci"`,
	];

	for (const cmd of nestedMutating) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt), `pure npm exec nested: ${cmd}`);
		assertBlocked(lead.bash(cmd, fx.linkedWt), `lead bash npm exec nested: ${cmd}`);
		assertBlocked(lead.bgRun({ command: cmd, cwd: fx.linkedWt }, fx.ordinaryWt), `lead bg_run npm exec nested: ${cmd}`);
		assertBlocked(await child.bash(cmd, fx.linkedWt), `child bash npm exec nested: ${cmd}`);
		assertBlocked(
			await child.bgRun({ command: cmd, cwd: fx.linkedWt }, fx.ordinaryWt),
			`child bg_run npm exec nested: ${cmd}`,
		);
	}

	// Positive controls: unrelated exec and nested non-install stay usable on linked tree; ordinary tree allows exec npm ci
	for (const cmd of [
		`npm exec -- tsc --noEmit`,
		`npm exec -- npm test`,
		`npm exec -c "echo ok"`,
	]) {
		assertAllowed(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt), `linked safe npm exec: ${cmd}`);
		assertAllowed(lead.bash(cmd, fx.linkedWt), `lead bash safe npm exec: ${cmd}`);
		assertAllowed(await child.bash(cmd, fx.linkedWt), `child bash safe npm exec: ${cmd}`);
	}
	assertAllowed(linkedDeps.findLinkedDepsBlock(`npm exec -- npm ci`, fx.ordinaryWt), "ordinary npm exec -- npm ci");
});

test("R2 integration: exec call targets, nested relative prefixes, and executable lookalikes", (t) => {
	const fx = makeFixtures(t);
	const linked = slash(fx.linkedWt);
	const ordinary = slash(fx.ordinaryWt);
	const linkedWs = slash(fx.linkedWsRoot);
	const cases = [
		[fx.emptyDir, `npm exec -c 'npm ci' --prefix "${linked}"`],
		[fx.emptyDir, `npm exec --call='npm ci' --prefix="${linked}"`],
		[fx.linkedWsRoot, `npm exec --workspace packages/linked-ws --call 'npm ci'`],
		[fx.emptyDir, `npm exec --prefix "${linkedWs}" -- npm --prefix packages/linked-ws ci`],
		[fx.emptyDir, `npm exec --prefix "${linkedWs}" -- npm exec --prefix packages/linked-ws -c 'npm ci'`],
		[fx.linkedWt, `npm exec --prefix "${ordinary}" -c 'npm ci' --prefix=`],
		[fx.linkedWt, `npm --call='npm ci' exec`],
		[fx.linkedWt, `npm exec -c='npm ci'`],
		[fx.linkedWt, `npm exec -- env npm ci`],
		[fx.linkedWt, `npm exec -- sh -c 'npm ci'`],
		[fx.linkedWt, `./cd.exe "${ordinary}" && npm ci`],
		[fx.emptyDir, `./echo.cmd ok && npm ci`],
		[fx.emptyDir, `npm exec -c 'ln -s target node_modules' && npm ci`],
		[fx.emptyDir, `${"npm exec -- ".repeat(40)}npm ci`],
	];
	assert.deepEqual(cases.filter(([cwd, cmd]) => !linkedDeps.findLinkedDepsBlock(cmd, cwd)).map(([, cmd]) => cmd), []);
});

test("R2 integration: explicit non-installs and ordinary exec targets remain usable", (t) => {
	const fx = makeFixtures(t);
	const ordinary = slash(fx.ordinaryWt);
	const allowed = [
		`npm --prefix '' test`, `npm --prefix= run typecheck`, `npm --prefix '' --version`,
		`npm exec -c 'npm ci' --prefix "${ordinary}"`, `npm exec --prefix "${ordinary}" --call='npm ci'`,
		`npm exec -- env npm test`, `npm exec -- sh -c 'npm test'`, `npm exec --call='echo npm ci'`,
		`npm --call='npm test' exec`, `npm exec --prefix "${ordinary}" -- npm test -- "$FILTER"`,
	];
	assert.deepEqual(allowed.filter(cmd => linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt)), []);
});

// ---------------------------------------------------------------------------
// 7. PR review findings: default workspace scan, glob regular files, visitor
//    error fail-closed, nested shell && separator, and host env isolation
// ---------------------------------------------------------------------------
test("R2 review 1: default npm ci inspects workspaces even without -w/--workspaces (mock fs + real seams)", async (t) => {
	const fx = makeFixtures(t);
	const lead = wireLeadHarness(t);
	const child = await wireChildEntryHarness(t);

	// Real fixtures: ordinary root node_modules + linked workspace -> blocked on bare `npm ci` & `npm install`
	for (const cmd of ["npm ci", "npm install"]) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWsRoot), `pure bare ${cmd} on linkedWsRoot`);
		assertBlocked(lead.bash(cmd, fx.linkedWsRoot), `lead bash bare ${cmd} on linkedWsRoot`);
		assertBlocked(
			lead.bgRun({ command: cmd, cwd: fx.linkedWsRoot }, fx.ordinaryWt),
			`lead bg_run bare ${cmd} on linkedWsRoot`,
		);
		assertBlocked(await child.bash(cmd, fx.linkedWsRoot), `child bash bare ${cmd} on linkedWsRoot`);
		assertBlocked(
			await child.bgRun({ command: cmd, cwd: fx.linkedWsRoot }, fx.ordinaryWt),
			`child bg_run bare ${cmd} on linkedWsRoot`,
		);
	}
	// Positive control: truly clean ordinaryWt allows bare `npm ci`, marker intact
	assertAllowed(linkedDeps.findLinkedDepsBlock("npm ci", fx.ordinaryWt), "pure bare npm ci on clean ordinaryWt");
	assertAllowed(lead.bash("npm ci", fx.ordinaryWt), "lead bash bare npm ci on clean ordinaryWt");
	assertAllowed(await child.bash("npm ci", fx.ordinaryWt), "child bash bare npm ci on clean ordinaryWt");
	assert.equal(fs.readFileSync(fx.markerPath, "utf8"), "ORIGINAL_MARKER_DO_NOT_TOUCH\n", "marker untouched");

	// An inner .git without its own npm project does not stop npm's parent lookup.
	const nested = path.join(fx.linkedWsRoot, "nested");
	fs.mkdirSync(path.join(nested, ".git"), { recursive: true });
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci", nested), "implicit workspace above a nested git marker");
	assertBlocked(lead.bgRun({ command: "npm ci", cwd: nested }, fx.ordinaryWt), "nested bg_run inherits workspace root");

	// Mock filesystem: verify packages/linked-ws/node_modules is lstat-checked and blocks bare `npm ci`
	const root = path.resolve(fx.root, "mock-ws-proj");
	const wsDir = path.join(root, "packages", "linked-ws");
	const wsNm = path.join(wsDir, "node_modules");
	const probed = [];
	const mockFs = {
		lstatSync(p) {
			probed.push(p);
			if (p === wsNm) return { isSymbolicLink: () => true, isDirectory: () => false };
			if (p === path.join(root, "node_modules") || p === root || p === wsDir || p === path.join(root, ".git") || p === path.join(root, "package.json")) {
				return { isSymbolicLink: () => false, isDirectory: () => true };
			}
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		},
		realpathSync: (p) => p,
		readFileSync(p) {
			if (p === path.join(root, "package.json")) return JSON.stringify({ name: "mock-root", workspaces: ["packages/*"] });
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		},
		readdirSync(p) {
			if (p === path.join(root, "packages")) return ["linked-ws"];
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		},
	};
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci", root, { fs: mockFs }), "mock fs blocks bare npm ci");
	assert.ok(probed.includes(wsNm), `expected mock fs to lstat workspace node_modules (${wsNm})`);
});

test("R2 review 2: workspace glob skips regular files (README.md), inspects directory symlinks, and fails closed on stat error", async (t) => {
	const fx = makeFixtures(t);
	const lead = wireLeadHarness(t);
	const child = await wireChildEntryHarness(t);

	// Regular file alongside valid workspace under packages/* must NOT block npm ci or npm ci --workspaces
	fs.writeFileSync(path.join(fx.ordinaryWt, "packages", "README.md"), "# packages\n", "utf8");
	for (const cmd of ["npm ci", "npm ci --workspaces"]) {
		assertAllowed(linkedDeps.findLinkedDepsBlock(cmd, fx.ordinaryWt), `pure ${cmd} with packages/README.md`);
		assertAllowed(lead.bash(cmd, fx.ordinaryWt), `lead bash ${cmd} with packages/README.md`);
		assertAllowed(
			lead.bgRun({ command: cmd, cwd: fx.ordinaryWt }, fx.emptyDir),
			`lead bg_run ${cmd} with packages/README.md`,
		);
		assertAllowed(await child.bash(cmd, fx.ordinaryWt), `child bash ${cmd} with packages/README.md`);
	}

	// Directory symlink under packages/* pointing to a dir with linked node_modules MUST still be inspected and blocked
	const externalWs = path.join(fx.root, "external-ws-with-link");
	fs.mkdirSync(externalWs, { recursive: true });
	fs.writeFileSync(path.join(externalWs, "package.json"), JSON.stringify({ name: "@ext/ws" }), "utf8");
	fs.symlinkSync(fx.sourceNm, path.join(externalWs, "node_modules"), LINK_TYPE);
	fs.symlinkSync(externalWs, path.join(fx.ordinaryWt, "packages", "linked-dir"), LINK_TYPE);
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci", fx.ordinaryWt), "dir symlink workspace blocks npm ci");
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci --workspaces", fx.ordinaryWt), "dir symlink workspace blocks --workspaces");

	// Stat error on a glob candidate must stay fail-closed
	const root = path.resolve(fx.root, "mock-glob-err");
	const errFs = {
		lstatSync(p) {
			if (p === path.join(root, "packages", "unreadable")) {
				throw Object.assign(new Error("EACCES"), { code: "EACCES" });
			}
			if (p === root || p === path.join(root, ".git") || p === path.join(root, "package.json")) {
				return { isSymbolicLink: () => false, isDirectory: () => true };
			}
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		},
		realpathSync: (p) => p,
		readFileSync: (p) => {
			if (p === path.join(root, "package.json")) return JSON.stringify({ workspaces: ["packages/*"] });
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		},
		readdirSync: () => ["unreadable"],
	};
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci --workspaces", root, { fs: errFs }), "EACCES on glob entry fails closed");
});

test("R2 review 3: internal visitor error fails closed instead of turning into allow via walkSegments catch", (t) => {
	const fx = makeFixtures(t);
	// Returning a non-string from realpathSync triggers an uncaught TypeError inside the
	// walkSegments visitor callback (outside inner fs try/catch); without a local visitor
	// catch, walkSegments swallows it and returns undefined (allow).
	const brokenFs = {
		lstatSync(p) {
			if (path.basename(p) === "node_modules") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			return { isSymbolicLink: () => false, isDirectory: () => true };
		},
		realpathSync: () => 123,
	};
	assertBlocked(linkedDeps.findLinkedDepsBlock("npm ci", fx.ordinaryWt, { fs: brokenFs }), "pure visitor error fails closed");
	const lead = wireLeadHarness(t, { linkedDeps: { fs: brokenFs } });
	assertBlocked(lead.bash("npm ci", fx.ordinaryWt), "lead bash visitor error fails closed");
	assertBlocked(lead.bgRun({ command: "npm ci", cwd: fx.ordinaryWt }, fx.emptyDir), "lead bg_run visitor error fails closed");
});

test("R2 review 4: nested shell preserves && separator for literal cd while keeping ; / || / linked / complex chains fail-closed", async (t) => {
	const fx = makeFixtures(t);
	const ordSlash = slash(fx.ordinaryWt);
	const linkedSlash = slash(fx.linkedWt);
	const lead = wireLeadHarness(t);
	const child = await wireChildEntryHarness(t);

	const nestedOrdinaryAnd = `sh -c 'cd "${ordSlash}" && npm ci'`;
	assertAllowed(linkedDeps.findLinkedDepsBlock(nestedOrdinaryAnd, fx.linkedWt), "pure nested sh -c cd ordinary && npm ci");
	assertAllowed(lead.bash(nestedOrdinaryAnd, fx.linkedWt), "lead bash nested sh -c cd ordinary && npm ci");
	assertAllowed(
		lead.bgRun({ command: nestedOrdinaryAnd, cwd: fx.linkedWt }, fx.emptyDir),
		"lead bg_run nested sh -c cd ordinary && npm ci",
	);
	assertAllowed(await child.bash(nestedOrdinaryAnd, fx.linkedWt), "child bash nested sh -c cd ordinary && npm ci");

	// Must remain blocked: semicolon (runs even if cd fails), ||, linked target, and preceding state risk
	for (const cmd of [
		`sh -c 'cd "${ordSlash}"; npm ci'`,
		`sh -c 'cd "${ordSlash}" || npm ci'`,
		`sh -c 'cd "${linkedSlash}" && npm ci'`,
		`ln -s target node_modules && sh -c 'cd "${ordSlash}" && npm ci'`,
	]) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt), `nested fail-closed: ${cmd}`);
		assertBlocked(lead.bash(cmd, fx.linkedWt), `lead nested fail-closed: ${cmd}`);
	}
});

test("R2: nested DFS and comment-only sources cannot lend && to a sibling shell", (t) => {
	const fx = makeFixtures(t);
	// Only the last here-string supplies stdin. If cd fails, ';' runs npm in linkedWt.
	const unsafe = [
		`sh <<< '# cd ../missing && npm ci' <<< 'cd ../missing; npm ci'`,
		`sh <<< 'sh -c "echo noop # cd ../missing && npm ci"' <<< 'cd ../missing; npm ci'`,
	];
	assert.deepEqual(unsafe.filter(cmd => !linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt)), []);
	const lead = wireLeadHarness(t);
	for (const cmd of unsafe) {
		assertBlocked(lead.bash(cmd, fx.linkedWt), cmd);
		assertBlocked(lead.bgRun({ command: cmd, cwd: fx.linkedWt }, fx.ordinaryWt), cmd);
	}
	for (const cmd of [
		`sh <<< '# comment' <<< 'cd ../ordinary-wt && npm ci'`,
		`sh <<< 'sh -c "echo noop"' <<< 'cd ../ordinary-wt && npm ci'`,
	]) assertAllowed(linkedDeps.findLinkedDepsBlock(cmd, fx.linkedWt), cmd);
});

test("R2 review 5: host NPM_CONFIG_WORKSPACES=true does not leak into clean fixture tests or isolated lead harness", (t) => {
	const fx = makeFixtures(t);
	const prev = process.env.NPM_CONFIG_WORKSPACES;
	try {
		process.env.NPM_CONFIG_WORKSPACES = "true";
		const lead = wireLeadHarness(t);
		assertAllowed(linkedDeps.findLinkedDepsBlock("npm ci", fx.ordinaryWt), "clean helper isolated from host NPM_CONFIG_WORKSPACES");
		assertAllowed(lead.bash("npm ci", fx.ordinaryWt), "lead harness isolated from host NPM_CONFIG_WORKSPACES");
	} finally {
		if (prev === undefined) delete process.env.NPM_CONFIG_WORKSPACES;
		else process.env.NPM_CONFIG_WORKSPACES = prev;
	}
});

test("after `cd D` and `;`, a line break or a pipe, npm may run in D or where the shell was: both are judged, and the reason names the rule", (t) => {
	const { linkedWt, ordinaryWt, emptyDir } = makeFixtures(t);
	const h = wireLeadHarness(t);
	const ord = slash(ordinaryWt);
	for (const command of [`cd ${ord}; npm ci`, `cd ${ord}\nnpm ci | tail -3`, `cd ${ord}; (npm ci | tail -3)`, `cd ${ord} | npm ci`]) {
		assertAllowed(h.bash(command, emptyDir), command);
	}
	// The folder before the cd has linked node_modules: a failed cd installs there.
	const linked = h.bash(`cd ${ord}; npm ci`, linkedWt);
	assertBlocked(linked, "linked folder before the cd");
	assert.match(linked.reason, /Linked node_modules were found/);
	const into = h.bash(`cd ${slash(linkedWt)}; npm ci`, emptyDir);
	assertBlocked(into, "linked folder after the cd");
	assert.match(into.reason, /Linked node_modules were found/);
	// A program before npm in the same call keeps its own rule; a folder the guard cannot read keeps its own.
	const earlier = h.bash(`cd ${ord}; cp a b; npm ci`, emptyDir);
	assertBlocked(earlier, "a program before npm");
	assert.match(earlier.reason, /A program that ran earlier in this call/);
	const unknown = h.bash(`cd "$X" && npm ci`, emptyDir);
	assertBlocked(unknown, "a folder the guard cannot read");
	assert.match(unknown.reason, /cannot be determined/);
	assertBlocked(h.bash(`cd ${ord}; cd packages/app; npm ci`, emptyDir), "a cd from one of two candidate folders");
	for (const res of [linked, into, earlier, unknown]) assert.ok(!res.reason.includes(ord) && !res.reason.includes("npm ci"), "no paths and no argv");
});

test("after a chain of cd commands, npm may run in every folder the chain passed through, the one it started in too", (t) => {
	const { linkedWt, ordinaryWt, emptyDir } = makeFixtures(t);
	const h = wireLeadHarness(t);
	const ord = slash(ordinaryWt);
	const missing = `${slash(path.dirname(emptyDir))}/missing-dir`;
	// From the linked worktree: a failed first cd skips the rest of its && chain, and the npm after `;` installs where the shell started.
	const blocked = [
		`cd ${missing} && cd sub; npm ci`,
		`cd ${ord} && cd packages/app; npm ci`,
		`cd ${ord}; cd packages/app; npm ci`,
		`cd ${ord} || cd packages/app; npm ci`,
		`cd ${ord} && npm ci; npm ci`,
		`(cd ${ord} && cd packages/app); npm ci`,
		`cd ${ord} && (cd packages/app); npm ci`,
		`(cd ${missing} && cd sub; npm ci)`,
		`pushd ${missing} && pushd sub; npm ci`,
		`pushd ${ord} && popd; npm ci`,
		`sh -c 'cd ${missing} && cd sub; npm ci'`,
		// A cd after '||' may be skipped, and one in a pipeline runs in its own subshell.
		`true || cd ${ord} && npm ci`,
		`echo x | cd ${ord} && npm ci`,
		`cd ${ord} | cat && npm ci`,
	];
	for (const command of blocked) {
		assertBlocked(linkedDeps.findLinkedDepsBlock(command, linkedWt), command);
		assertBlocked(h.bash(command, linkedWt), command);
	}
	// npm that runs only after every cd of its && chain succeeded, and chains whose every folder is plain, stay allowed.
	for (const [command, cwd] of [
		[`cd ${ord} && cd packages/app && npm ci`, linkedWt],
		[`pushd ${ord} && npm ci`, linkedWt],
		[`(cd ${ord} && npm ci)`, linkedWt],
		[`cd ${ord} && cd packages/app; npm ci`, emptyDir],
	]) assertAllowed(h.bash(command, cwd), command);
});
