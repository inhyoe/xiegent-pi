// F12 (spec docs/specs/2026-11-29-agy-pi-split.md 8.2, D22): the guards are one file in xiegent-pi and
// xiegent-agy, and the names they print (the edit tool, the package "loaded by pi") and the names they
// match (the live checkout's package name, the design-gate folder) come from shared/platform.ts, the one
// `adapted` file of the pair. This test file is `same` in both repositories: it finds the modules by the
// repository it runs in and holds each platform to its own names, and to none of the other's.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const isAgy = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).name === "xiegent-agy";
const where = isAgy
	? { platform: "core/shared/platform.ts", bashGuard: "core/guard/reads/bash-guard.ts", gate: "core/guard/guardrails/gate.ts", repoTs: "core/guard/guardrails/repo.ts", designGate: "core/guard/design-gate/gate.ts" }
	: { platform: "extensions/shared/platform.ts", bashGuard: "extensions/xiegent-guard/reads/bash-guard.ts", gate: "extensions/xiegent-guard/guardrails/gate.ts", repoTs: "extensions/xiegent-guard/guardrails/repo.ts", designGate: "extensions/xiegent-guard/design-gate/gate.ts" };
const load = (rel) => import(pathToFileURL(path.join(repo, rel)).href);
const platformMod = await load(where.platform);
const bashGuard = await load(where.bashGuard);
const gate = await load(where.gate);
const repoMod = await load(where.repoTs);
const designGate = await load(where.designGate);

/**
 * The exact names and wording of each platform. The pi text is the text pi printed before F12, character for
 * character (pi must print and decide as before); the agy text is what an agy user reads now.
 */
const GOLDEN = {
	pi: {
		live: ["xiegent"],
		dirs: ["xiegent-guard/design-gate/"],
		text: {
			editTool: "Use the edit tool (or write for new files) so the read guard and the Jev review see the change.",
			readOnlyAnalysis: "For read-only data analysis, use read/grep/find, or ctx_execute (language javascript) when available, instead of a bash script.",
			liveCheckout: "the package currently loaded by pi (a main worktree). A syntax error there breaks every new child agent.",
		},
	},
	agy: {
		live: ["xiegent", "xiegent-agy"],
		dirs: ["xiegent-guard/design-gate/", "core/guard/design-gate/"],
		text: {
			editTool: "Use replace_file_content or multi_replace_file_content (or edit_file), or write_to_file (or write_file) for new files, so the read guard sees the change.",
			readOnlyAnalysis: "For read-only data analysis, use view_file (or read_file) and the xiegent grep, find and ls tools (call_mcp_tool) instead of a bash script.",
			liveCheckout: "the checkout the installed agy plugin was built from (a main worktree). A syntax error there is built into the next plugin install and breaks the hooks of every new session.",
		},
	},
};
const golden = isAgy ? GOLDEN.agy : GOLDEN.pi;

/** Words that only the other platform's messages may hold. */
const PI_WORDS = ["Jev", "the edit tool", "read/grep/find", "ctx_execute", "loaded by pi", "child agent"];
const AGY_WORDS = ["replace_file_content", "write_to_file", "view_file", "call_mcp_tool", "installed agy plugin", "plugin install"];
const other = isAgy ? PI_WORDS : AGY_WORDS;

function assertOwnWordsOnly(text, label) {
	for (const w of other) assert.ok(!text.includes(w), `${label} must not name ${JSON.stringify(w)}: ${text}`);
}

test("platform.ts names the platform and exports the three constants every shared guard reads", () => {
	assert.equal(platformMod.PLATFORM, isAgy ? "agy" : "pi");
	assert.deepEqual(Object.keys(platformMod).sort(), ["DESIGN_GATE_DIRS", "GUARD_TEXT", "LIVE_PACKAGE_NAMES", "PLATFORM"]);
	assert.deepEqual(Object.keys(platformMod.GUARD_TEXT).sort(), ["editTool", "liveCheckout", "readOnlyAnalysis"]);
	for (const text of Object.values(platformMod.GUARD_TEXT)) assert.ok(typeof text === "string" && text.length > 20 && !text.includes("\n"), "one-line text");
	assert.ok(platformMod.LIVE_PACKAGE_NAMES.includes("xiegent"));
	assert.equal(platformMod.LIVE_PACKAGE_NAMES.includes("xiegent-agy"), isAgy, "only agy treats xiegent-agy as the live checkout");
	assert.ok(platformMod.DESIGN_GATE_DIRS.length > 0 && platformMod.DESIGN_GATE_DIRS.every((d) => d === d.toLowerCase() && d.endsWith("/") && !d.includes("\\")));
});

test("the constants are exactly the platform's golden values and cannot be changed at run time", () => {
	assert.deepEqual([...platformMod.LIVE_PACKAGE_NAMES], golden.live);
	assert.deepEqual([...platformMod.DESIGN_GATE_DIRS], golden.dirs);
	assert.deepEqual({ ...platformMod.GUARD_TEXT }, golden.text);
	for (const [name, value] of [["LIVE_PACKAGE_NAMES", platformMod.LIVE_PACKAGE_NAMES], ["DESIGN_GATE_DIRS", platformMod.DESIGN_GATE_DIRS], ["GUARD_TEXT", platformMod.GUARD_TEXT]]) {
		assert.ok(Object.isFrozen(value), `${name} is frozen`);
		assert.throws(() => (Array.isArray(value) ? value.push("x") : Object.assign(value, { editTool: "x" })), TypeError, `${name} cannot be changed`);
	}
});

test("the platform's own wording names its own tools and none of the other platform's", () => {
	const t = platformMod.GUARD_TEXT;
	if (isAgy) {
		assert.match(t.editTool, /replace_file_content/);
		assert.match(t.editTool, /write_to_file/);
		assert.match(t.readOnlyAnalysis, /view_file/);
		assert.match(t.liveCheckout, /installed agy plugin/);
	} else {
		assert.match(t.editTool, /edit tool/);
		assert.match(t.readOnlyAnalysis, /read\/grep\/find/);
		assert.match(t.liveCheckout, /loaded by pi/);
	}
	for (const [key, text] of Object.entries(t)) assertOwnWordsOnly(text, `GUARD_TEXT.${key}`);
});

/** Commands the bash write guard refuses, one for each way the message is built. */
const REFUSED = [
	"sed -i s/a/b/ src/app.ts",
	"echo x > src/app.ts",
	"printf x | tee src/app.ts",
	"perl -pi -e s/a/b/ src/app.ts",
	`node -e "require('fs').writeFileSync('src/app.ts', 'x')"`,
	"cp /tmp/x.ts src/app.ts",
];

test("the bash write guard refusal names the platform's tools (the current implementation)", () => {
	for (const command of REFUSED) {
		const reason = bashGuard.bashWriteViolation(command);
		assert.equal(typeof reason, "string", `a refusal for ${command}`);
		assert.ok(reason.startsWith("Do not modify source files through bash ("), reason);
		assert.ok(reason.includes(platformMod.GUARD_TEXT.editTool), `${command}: the edit instruction of this platform`);
		assert.ok(reason.includes(platformMod.GUARD_TEXT.readOnlyAnalysis), `${command}: the analysis instruction of this platform`);
		assert.ok(reason.includes("Generators such as dart format, flutter gen-l10n and dart run stay allowed."), "the shared sentence stays");
		assertOwnWordsOnly(reason, command);
	}
});

test("the bash write guard refusal of the legacy implementation names the platform's tools too", () => {
	assert.equal(typeof bashGuard.__legacyRawViolationForTest, "function");
	for (const command of ["sed -i s/a/b/ src/app.ts", "perl -pi -e s/a/b/ src/app.ts", "printf x | tee src/app.ts"]) {
		const reason = bashGuard.__legacyRawViolationForTest(command);
		assert.equal(typeof reason, "string", `a refusal for ${command}`);
		assert.ok(reason.includes(platformMod.GUARD_TEXT.editTool) && reason.includes(platformMod.GUARD_TEXT.readOnlyAnalysis), reason);
		assertOwnWordsOnly(reason, `legacy ${command}`);
	}
});

test("the bash write guard still lets generators and temp-folder writes through", () => {
	for (const command of ["dart format lib", "echo x > /tmp/scratch.ts", "git status"]) assert.equal(bashGuard.bashWriteViolation(command), undefined, command);
});

test("the live checkout refusal names the platform's own way of loading Xiegent and keeps the shared advice", () => {
	const reason = gate.buildLiveReason("C:/code/xiegent/a.ts", "C:/code/xiegent");
	assert.ok(reason.includes("Blocked a change to the live xiegent checkout: C:/code/xiegent/a.ts is inside C:/code/xiegent, "));
	assert.ok(reason.includes(platformMod.GUARD_TEXT.liveCheckout));
	assert.ok(reason.includes("git worktree add") && reason.includes("/allow-live-edit on"), "the advice both platforms give");
	assertOwnWordsOnly(reason, "buildLiveReason");
	if (isAgy) assert.ok(!/\bpi\b/.test(reason), `an agy user never reads the word pi: ${reason}`);
});

const made = [];
after(() => {
	for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function packageTree(name, raw) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-platform-")));
	made.push(root);
	fs.mkdirSync(path.join(root, "a", "b"), { recursive: true });
	fs.writeFileSync(path.join(root, "package.json"), raw ?? JSON.stringify({ name }));
	return { root, start: path.join(root, "a", "b") };
}

test("findPackageRoot finds the live package by the platform's own package names", () => {
	const yes = ["xiegent", ...(isAgy ? ["xiegent-agy"] : [])];
	const no = ["xiegent-pi", "xiegent-agy-extra", "xiegent2", "Xiegent", " xiegent", "", ...(isAgy ? [] : ["xiegent-agy"])];
	for (const name of yes) {
		const t = packageTree(name);
		assert.equal(repoMod.findPackageRoot(t.start), t.root, `${name} is the live package`);
	}
	for (const name of no) {
		const t = packageTree(name);
		const found = repoMod.findPackageRoot(t.start);
		assert.ok(found === undefined || !found.startsWith(t.root), `${JSON.stringify(name)} is not the live package`);
	}
});

test("findPackageRoot ignores a package.json that is not an object with a string name, and keeps walking up", () => {
	for (const raw of ["null", "[]", '"xiegent"', "123", "{bad json", '{"name":123}', '{"name":null}', '{"name":["xiegent"]}', '{"name":{"x":"xiegent"}}', "{}"]) {
		const t = packageTree("x", raw);
		const found = repoMod.findPackageRoot(t.start);
		assert.ok(found === undefined || !found.startsWith(t.root), `${raw} is no live package.json`);
	}
	const outer = packageTree("xiegent");
	fs.writeFileSync(path.join(outer.root, "a", "package.json"), JSON.stringify({ name: "something-else" }));
	assert.equal(repoMod.findPackageRoot(outer.start), outer.root, "a nested package of another name does not hide the live one above it");
});

test("isProtectedPath protects the design-gate folders of this platform, as before", () => {
	const ownDir = isAgy ? "core/guard/design-gate/gate.ts" : "extensions/xiegent-guard/design-gate/gate.ts";
	assert.equal(designGate.isProtectedPath(ownDir), true);
	assert.equal(designGate.isProtectedPath(ownDir.toUpperCase()), true, "case does not matter");
	assert.equal(designGate.isProtectedPath(`/home/u/work/${ownDir}`), true);
	assert.equal(designGate.isProtectedPath("extensions/xiegent-guard/design-gate/gate.ts"), true, "the xiegent-guard folder name is protected on both platforms");
	assert.equal(designGate.isProtectedPath("core/guard/design-gate/gate.ts"), isAgy, "pi keeps its old list: only agy protects core/guard/design-gate");
	for (const p of ["extensions/xiegent-guard/design-gatekeeper/x.ts", "core/guard/design-gates/x.ts", "src/design-gate.ts", "", "docs/design-gate/readme.md"]) assert.equal(designGate.isProtectedPath(p), false, p);
	assert.equal(designGate.isProtectedPath(".pi/design-gate.json"), true, "the config file stays protected");
});
