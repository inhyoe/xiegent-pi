// The owner's installed config files hold their differences over the shipped files (plans/2026-12-09-adversarial-fixes.md,
// unit A): extensions/shared/config-overlay.ts (the merge), role-routing.ts loadMergedRoleModelTable (the role table) and
// login-notice.ts (the login notice reads the same merged task config). Pure tests: every file and path is an argument.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { tmpDir } from "./tmp.mjs";
import * as overlay from "../extensions/shared/config-overlay.ts";
import { loadMergedRoleModelTable, loadRoleModelTable, overlayDecidesRole, pickReviewModel, pickRoleModel } from "../extensions/xiegent-task/role-routing.ts";
import { parseTaskConfig } from "../extensions/xiegent-task/spec.ts";
import * as loginNotice from "../extensions/xiegent-ux/portable-env/login-notice.ts";
import * as sharedEnv from "../extensions/shared/portable-env.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHIPPED_TABLE = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "role-model-table.json"), "utf8"));
const SHIPPED_CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "xiegent-task.json"), "utf8"));
const taskMerge = (shipped, user) => overlay.mergeTaskConfig(shipped, user);

// ---------------------------------------------------------------- the merge

test("mergeOverlay: a key the user file lacks keeps the shipped value, a key it sets wins, objects merge key by key", () => {
	const shipped = { a: 1, nested: { x: 1, y: { deep: "s", keep: true } }, only: "shipped" };
	const user = { a: 2, nested: { y: { deep: "u" }, z: 3 }, added: "user" };
	const { value } = overlay.mergeOverlay(shipped, user);
	assert.deepEqual(value, { a: 2, nested: { x: 1, y: { deep: "u", keep: true }, z: 3 }, only: "shipped", added: "user" });
});

test("mergeOverlay: arrays are replaced, never concatenated, also an empty one", () => {
	const shipped = { list: ["a", "b"], nested: { models: ["m1", "m2"] }, rules: [{ match: "x" }] };
	assert.deepEqual(overlay.mergeOverlay(shipped, { list: ["c"] }).value.list, ["c"]);
	assert.deepEqual(overlay.mergeOverlay(shipped, { nested: { models: [] } }).value.nested.models, []);
	assert.deepEqual(overlay.mergeOverlay(shipped, { rules: [] }).value.rules, []);
	assert.deepEqual(overlay.mergeOverlay(shipped, {}).value, shipped);
});

test("mergeOverlay: a scalar over an object, an object over a scalar and null all take the user's value", () => {
	assert.deepEqual(overlay.mergeOverlay({ g: { roles: ["a"] } }, { g: false }).value, { g: false });
	assert.deepEqual(overlay.mergeOverlay({ g: false }, { g: { roles: ["a"] } }).value, { g: { roles: ["a"] } });
	assert.deepEqual(overlay.mergeOverlay({ g: { roles: ["a"] } }, { g: null }).value, { g: null });
	assert.deepEqual(overlay.mergeOverlay({ g: ["a"] }, { g: { roles: ["a"] } }).value, { g: { roles: ["a"] } });
});

test("mergeOverlay: a user file that is not an object is the user's value (the caller's own check rejects it)", () => {
	for (const user of [[], null, "text", 7, true]) {
		const r = overlay.mergeOverlay({ a: 1 }, user);
		assert.deepEqual(r.value, user);
		assert.deepEqual(r.overridden, []);
	}
});

test("mergeOverlay: replaceWhole takes the user's whole entry at that path, the other entries stay", () => {
	const shipped = { agents: { reviewer: { model: "a/x", thinking: "xhigh", fallback: ["a/y"] }, qa: { model: "b/z" } }, categories: { c: { description: "d", model: "a/x" } } };
	const user = { agents: { reviewer: { model: "a/other" }, extra: { model: "e/e" } }, categories: { c: { model: "a/other" } } };
	const { value } = taskMerge(shipped, user);
	assert.deepEqual(value.agents, { reviewer: { model: "a/other" }, qa: { model: "b/z" }, extra: { model: "e/e" } });
	// a category is not replaced whole: the shipped description stays
	assert.deepEqual(value.categories, { c: { description: "d", model: "a/other" } });
});

test("mergeOverlay: the overridden paths are the shipped values the user changed, not additions, equal values or comments", () => {
	const shipped = { _comment: "old", maxConcurrent: 16, same: { k: 1 }, nested: { a: 1, list: ["x"] }, agents: { reviewer: { model: "a/x" }, qa: { model: "b/z" } } };
	const user = { _comment: "new", maxConcurrent: 4, same: { k: 1 }, nested: { a: 1, list: ["y"], extra: 1 }, added: 1, agents: { reviewer: { model: "a/other" }, qa: { model: "b/z" }, extra: { model: "e/e" } } };
	const { overridden } = taskMerge(shipped, user);
	assert.deepEqual(overridden.sort(), ["agents.reviewer", "maxConcurrent", "nested.list"]);
	assert.deepEqual(taskMerge(shipped, structuredClone(shipped)).overridden, []);
});

test("mergeOverlay: neither input is changed by the merge or by a later change of the result", () => {
	const shipped = { a: { b: [1] }, top: { x: 1 } };
	const user = { a: { c: { d: 1 } }, list: [{ k: 1 }] };
	const before = JSON.stringify([shipped, user]);
	const { value } = overlay.mergeOverlay(shipped, user);
	assert.equal(JSON.stringify([shipped, user]), before);
	value.a.b.push(2);
	value.a.c.d = 99;
	value.top.x = 2;
	value.list[0].k = 2;
	assert.equal(JSON.stringify([shipped, user]), before);
});

test("mergeOverlay: a __proto__ or constructor key in the user file is an own key of the result and pollutes nothing", () => {
	const user = JSON.parse('{"__proto__": {"polluted": 1}, "constructor": {"prototype": {"polluted2": 1}}, "nested": {"__proto__": {"polluted3": 1}}}');
	const shipped = { nested: { a: 1 }, constructor: "shipped" };
	const { value } = overlay.mergeOverlay(shipped, user);
	assert.equal({}.polluted, undefined);
	assert.equal({}.polluted2, undefined);
	assert.equal({}.polluted3, undefined);
	assert.equal(Object.getPrototypeOf(value), Object.prototype);
	assert.equal(value.polluted, undefined, "the key did not become the prototype");
	assert.equal(Object.hasOwn(value, "__proto__"), true);
	assert.deepEqual(Object.keys(value).sort(), ["__proto__", "constructor", "nested"]);
	assert.equal(Object.getPrototypeOf(value.nested), Object.prototype);
	assert.equal(value.nested.a, 1);
});

test("formatOverrides: nothing changed gives no line, a long list is cut with the rest counted", () => {
	assert.equal(overlay.formatOverrides([], "xiegent-task.json"), undefined);
	assert.equal(overlay.formatOverrides(["agents.reviewer", "maxConcurrent"], "xiegent-task.json"), "xiegent-task.json overrides shipped values: agents.reviewer, maxConcurrent");
	const many = Array.from({ length: 15 }, (_, i) => `k${i}`);
	const line = overlay.formatOverrides(many, "xiegent-task.json");
	assert.match(line, /k0, k1, .*, k11 \(\+3 more\)$/);
	assert.doesNotMatch(line, /k12/);
});

// ---------------------------------------------------------------- reading the files

test("readShippedJson: a missing file is silent, a broken one or a non-object is a problem without a path in it", () => {
	const dir = tmpDir("xg-overlay-shipped-");
	const file = path.join(dir, "shipped.json");
	assert.deepEqual(overlay.readShippedJson(file), {});
	assert.deepEqual(overlay.readShippedJson(path.join(dir, "nope", "shipped.json")), {}, "a missing folder is a missing file");
	fs.writeFileSync(file, '{"a":1}');
	assert.deepEqual(overlay.readShippedJson(file), { value: { a: 1 } });
	for (const body of ["{ nope", "[]", "null", "7", ""]) {
		fs.writeFileSync(file, body);
		const r = overlay.readShippedJson(file);
		assert.equal(r.value, undefined, body);
		assert.equal(typeof r.problem, "string", body);
		assert.equal(r.problem.includes(dir), false, "no path in the problem text");
	}
	assert.equal(typeof overlay.readShippedJson(dir).problem, "string", "a folder where the file should be is a problem");
});

test("loadTaskConfigRaw: user file over shipped file; a broken or missing user file throws as before; a missing or broken shipped file leaves the user file alone", () => {
	const dir = tmpDir("xg-overlay-raw-");
	const userFile = path.join(dir, "user.json");
	const shippedFile = path.join(dir, "shipped.json");
	fs.writeFileSync(shippedFile, JSON.stringify({ maxConcurrent: 16, agents: { qa: { model: "b/z" } } }));
	fs.writeFileSync(userFile, JSON.stringify({ maxConcurrent: 4, providerPackages: { p: ["x"] } }));
	const merged = overlay.loadTaskConfigRaw(userFile, shippedFile);
	assert.deepEqual(merged.raw, { maxConcurrent: 4, agents: { qa: { model: "b/z" } }, providerPackages: { p: ["x"] } });
	assert.deepEqual(merged.overridden, ["maxConcurrent"]);
	assert.equal(merged.shippedProblem, undefined);

	fs.rmSync(shippedFile);
	const noShipped = overlay.loadTaskConfigRaw(userFile, shippedFile);
	assert.deepEqual(noShipped.raw, { maxConcurrent: 4, providerPackages: { p: ["x"] } });
	assert.deepEqual(noShipped.overridden, []);
	assert.equal(noShipped.shippedProblem, undefined, "a missing shipped file is not a problem");

	fs.writeFileSync(shippedFile, "{ broken");
	const brokenShipped = overlay.loadTaskConfigRaw(userFile, shippedFile);
	assert.deepEqual(brokenShipped.raw, { maxConcurrent: 4, providerPackages: { p: ["x"] } });
	assert.equal(typeof brokenShipped.shippedProblem, "string");

	fs.writeFileSync(userFile, "{ broken");
	assert.throws(() => overlay.loadTaskConfigRaw(userFile, shippedFile), SyntaxError);
	assert.throws(() => overlay.loadTaskConfigRaw(path.join(dir, "missing.json"), shippedFile), /ENOENT/);
});

test("loadTaskConfigRaw: the shipped config plus a providerPackages-only user file leaves every role as shipped", () => {
	const dir = tmpDir("xg-overlay-pp-");
	const userFile = path.join(dir, "user.json");
	fs.writeFileSync(userFile, JSON.stringify({ providerPackages: { "pi-antigravity": ["antigravity"] } }));
	const r = overlay.loadTaskConfigRaw(userFile, path.join(ROOT, "config", "xiegent-task.json"));
	assert.deepEqual(r.overridden, []);
	const agents = parseTaskConfig(r.raw).config.agents;
	const shipped = parseTaskConfig(SHIPPED_CONFIG).config.agents;
	assert.deepEqual(agents, shipped);
	for (const role of Object.keys(shipped)) assert.equal(overlayDecidesRole(agents, shipped, role), false, role);
});

test("a user agents.<role> that differs from the shipped one replaces that whole role and stays the owner's decision", () => {
	const shipped = parseTaskConfig(SHIPPED_CONFIG).config.agents;
	const user = { agents: { backend: { model: "anthropic/claude-sonnet-5-5" } } };
	const { value, overridden } = taskMerge(SHIPPED_CONFIG, user);
	const merged = parseTaskConfig(value).config.agents;
	assert.deepEqual(merged.backend, { model: "anthropic/claude-sonnet-5-5" }, "no shipped thinking or fallback mixed in");
	assert.equal(overlayDecidesRole(merged, shipped, "backend"), true);
	assert.equal(overlayDecidesRole(merged, shipped, "debugger"), false);
	assert.deepEqual(overridden, ["agents.backend"]);
	// the same role written out exactly as the shipped one is not a decision
	const same = taskMerge(SHIPPED_CONFIG, { agents: { backend: structuredClone(SHIPPED_CONFIG.agents.backend) } });
	assert.equal(overlayDecidesRole(parseTaskConfig(same.value).config.agents, shipped, "backend"), false);
	assert.deepEqual(same.overridden, []);
});

test("an empty agents.<role> entry replaces the shipped role and so keeps that role on the parent's model; an entry that is not an object is dropped by the parser", () => {
	const shipped = parseTaskConfig(SHIPPED_CONFIG).config.agents;
	const empty = taskMerge(SHIPPED_CONFIG, { agents: { qa: {} } });
	const merged = parseTaskConfig(empty.value).config.agents;
	assert.deepEqual(merged.qa, {});
	assert.equal(overlayDecidesRole(merged, shipped, "qa"), true);
	assert.deepEqual(empty.overridden, ["agents.qa"]);
	// null or a string for a role is the owner's value as well; parseTaskConfig warns and leaves the role out
	for (const entry of [null, "x", []]) {
		const r = parseTaskConfig(taskMerge(SHIPPED_CONFIG, { agents: { qa: entry } }).value);
		assert.equal("qa" in r.config.agents, false, JSON.stringify(entry));
		assert.match(r.warnings.join("\n"), /agents\.qa: expected an object/, JSON.stringify(entry));
	}
});

// ---------------------------------------------------------------- the role table

const text = (v) => () => JSON.stringify(v);
const throwing = (code) => () => {
	throw Object.assign(new Error(code), { code });
};
const pi = (ref) => ({ pi: { ref, canEdit: true } });

test("loadMergedRoleModelTable: a user table with only models.*.pi keeps every shipped role, and the reviewer effort stays range high..xhigh", () => {
	const user = { models: { "gpt-6.3-astra": pi("openai/gpt-6.3-astra"), "gpt-6.2-sol": pi("openai/gpt-6.2-sol"), "gpt-6.1-terra": pi("openai/gpt-6.1-terra") } };
	const t = loadMergedRoleModelTable(text(SHIPPED_TABLE), text(user));
	assert.equal(t.ok, true);
	assert.deepEqual(t.table.roles, SHIPPED_TABLE.roles);
	assert.deepEqual(t.table.roles.reviewer.effort, {
		rule: "range",
		min: "high",
		max: "xhigh",
		byModel: { "claude-opus-5-6": { min: "high", max: "high" }, "claude-opus-5-5": { min: "high", max: "high" }, "gpt-6.3-astra": { min: "xhigh", max: "xhigh" }, "gemini-4-neon": { min: "xhigh", max: "xhigh" } },
	});
	assert.equal(t.table.models["gpt-6.3-astra"].pi.ref, "openai/gpt-6.3-astra");
	assert.equal(t.table.models["gpt-6.3-astra"].company, "openai", "the shipped fields of the model stay");
	assert.deepEqual(t.table.models["claude-opus-5-6"], SHIPPED_TABLE.models["claude-opus-5-6"]);
	// the routing function reads the merged reviewer effort
	const route = pickReviewModel({ table: t.table, role: "reviewer", implModel: "anthropic/claude-sonnet-5-6", advanceTurn: false, check: () => undefined });
	assert.equal(route.ok, true);
	// A Sonnet implementation is reviewed by Astra or Neon, both at xhigh (byModel).
	assert.equal(route.thinking, "xhigh");
	assert.deepEqual(route.thinkingRange, { min: "xhigh", max: "xhigh" });
});

for (const role of ["reviewer", "verifier", "backend", "debugger", "frontend", "designer", "devops"]) {
	test(`a personal ${role} list keeps the shipped effort for native Claude 5.5 and 5.6`, () => {
		const review = role === "reviewer" || role === "verifier";
		for (const version of ["5-6", "5-5"]) {
			const id = `claude-${review ? "opus" : "sonnet"}-${version}`;
			const user = { roles: { [role]: { hard: [id], other: [id], rotationOrder: [[id, 1]] } } };
			const merged = loadMergedRoleModelTable(text(SHIPPED_TABLE), text(user));
			assert.equal(merged.ok, true);
			for (const hard of [true, false]) {
				const args = { table: merged.table, role, hard, advanceTurn: false, check: () => undefined };
				const route = review ? pickReviewModel({
					...args, implModel: "gpt-6.3-astra", reviewerModel: role === "verifier" ? "gemini-4-neon" : undefined,
				}) : pickRoleModel(args);
				assert.equal(route.ok, true, route.line);
				assert.equal(route.model, `anthropic/${id}`);
				assert.equal(route.thinking, review ? "high" : "max", id);
				assert.deepEqual(route.thinkingRange, review ? { min: "high", max: "high" } : undefined, id);
			}
		}
	});
}

test("loadMergedRoleModelTable: a key the user sets wins, an array is replaced, the shipped table text is not changed", () => {
	const user = { roles: { reviewer: { effort: { rule: "jev" } }, backend: { hard: ["claude-opus-5-5"] } } };
	const shippedText = JSON.stringify(SHIPPED_TABLE);
	const t = loadMergedRoleModelTable(() => shippedText, text(user));
	assert.equal(t.ok, true);
	assert.equal(t.table.roles.reviewer.effort.rule, "jev");
	assert.deepEqual(t.table.roles.backend.hard, ["claude-opus-5-5"]);
	assert.deepEqual(t.table.roles.backend.other, SHIPPED_TABLE.roles.backend.other);
	assert.equal(JSON.stringify(SHIPPED_TABLE), shippedText);
	assert.deepEqual(loadMergedRoleModelTable(() => shippedText).table.roles.backend.hard, SHIPPED_TABLE.roles.backend.hard, "no earlier call leaked into the shipped table");
});

test("loadMergedRoleModelTable: no user file, a broken one or one of the wrong shape or version gives the shipped table, as before", () => {
	const shipped = loadRoleModelTable(text(SHIPPED_TABLE));
	assert.deepEqual(loadMergedRoleModelTable(text(SHIPPED_TABLE)), shipped);
	assert.deepEqual(loadMergedRoleModelTable(text(SHIPPED_TABLE), throwing("ENOENT")), shipped);
	assert.deepEqual(loadMergedRoleModelTable(text(SHIPPED_TABLE), throwing("EACCES")), shipped);
	for (const body of ["", "{ nope", "null", "[]", '"x"', "7", '{"version":2}', '{"models":[]}', '{"roles":"x"}', '{"models":null}']) {
		assert.deepEqual(loadMergedRoleModelTable(text(SHIPPED_TABLE), () => body), shipped, JSON.stringify(body));
	}
});

test("loadMergedRoleModelTable: with a shipped table that is missing or broken a complete user table still works, a partial one gives the shipped warning", () => {
	const complete = loadMergedRoleModelTable(throwing("ENOENT"), text(SHIPPED_TABLE));
	assert.equal(complete.ok, true);
	assert.deepEqual(complete.table.roles, SHIPPED_TABLE.roles);
	assert.equal(loadMergedRoleModelTable(() => "{ nope", text(SHIPPED_TABLE)).ok, true);
	for (const readShipped of [throwing("ENOENT"), () => "{ nope"]) {
		const partial = loadMergedRoleModelTable(readShipped, text({ models: { x: pi("p/x") } }));
		assert.equal(partial.ok, false);
		assert.match(partial.warning, /role-model-table/);
		assert.deepEqual(partial, loadRoleModelTable(readShipped));
		assert.deepEqual(loadMergedRoleModelTable(readShipped, throwing("ENOENT")), loadRoleModelTable(readShipped));
	}
});

test("loadMergedRoleModelTable: a __proto__ key in the user table pollutes nothing", () => {
	const user = '{"models": {"__proto__": {"polluted": 1}, "gpt-6.3-astra": {"pi": {"ref": "openai/gpt-6.3-astra", "canEdit": true}}}}';
	const t = loadMergedRoleModelTable(text(SHIPPED_TABLE), () => user);
	assert.equal(t.ok, true);
	assert.equal({}.polluted, undefined);
	assert.equal(t.table.models.polluted, undefined);
	assert.equal(t.table.models["gpt-6.3-astra"].pi.ref, "openai/gpt-6.3-astra");
});

// ---------------------------------------------------------------- the login notice

function agentDirWith(files) {
	const dir = tmpDir("xg-overlay-login-");
	fs.writeFileSync(path.join(dir, "xiegent-ui.json"), JSON.stringify({ version: 1, language: "en" }));
	for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
	return dir;
}
const AUTH = { anthropic: { type: "oauth" } };
const SHIPPED_AGENTS = { agents: { backend: { model: "anthropic/claude-opus-5-5" }, qa: { model: "commandcode/deepseek/x" } } };

function notice(agentDir, extra = {}) {
	const key = sharedEnv.PORTABLE_ENV_STATE_KEY;
	delete globalThis[key];
	try {
		return loginNotice.checkMissingLoginNotice({ agentDir, env: {}, sessionKey: `ses-${Math.random()}`, settings: {}, ...extra });
	} finally {
		delete globalThis[key];
	}
}

test("login notice: a providerPackages-only user file still needs the providers of the shipped roles", () => {
	const dirs = tmpDir("xg-overlay-login-shipped-");
	const shippedFile = path.join(dirs, "xiegent-task.json");
	fs.writeFileSync(shippedFile, JSON.stringify(SHIPPED_AGENTS));
	const agentDir = agentDirWith({ "auth.json": AUTH, "xiegent-task.json": { providerPackages: { p: ["x"] } } });
	assert.equal(notice(agentDir, { shippedTaskConfigPath: shippedFile }), "xiegent: missing login for commandcode — run /login");
});

test("login notice: a role the user file replaces needs its own providers, not the shipped ones", () => {
	const dirs = tmpDir("xg-overlay-login-replace-");
	const shippedFile = path.join(dirs, "xiegent-task.json");
	fs.writeFileSync(shippedFile, JSON.stringify(SHIPPED_AGENTS));
	const agentDir = agentDirWith({ "auth.json": AUTH, "xiegent-task.json": { agents: { qa: { model: "google/gemini-x" } } } });
	assert.equal(notice(agentDir, { shippedTaskConfigPath: shippedFile }), "xiegent: missing login for google — run /login");
});

test("login notice: a missing or broken user file or shipped file reads as before (user file alone, or nothing)", () => {
	const dirs = tmpDir("xg-overlay-login-edges-");
	const shippedFile = path.join(dirs, "xiegent-task.json");
	fs.writeFileSync(shippedFile, JSON.stringify(SHIPPED_AGENTS));
	// no user file: no task-config providers (the shipped file is not read without the user file)
	assert.equal(notice(agentDirWith({ "auth.json": AUTH }), { shippedTaskConfigPath: shippedFile }), undefined);
	// a broken user file: the same
	assert.equal(notice(agentDirWith({ "auth.json": AUTH, "xiegent-task.json": "{ nope" }), { shippedTaskConfigPath: shippedFile }), undefined);
	// the shipped file missing or broken: the user file alone
	const user = { agents: { qa: { model: "google/gemini-x" } } };
	assert.equal(notice(agentDirWith({ "auth.json": AUTH, "xiegent-task.json": user }), { shippedTaskConfigPath: path.join(dirs, "none.json") }), "xiegent: missing login for google — run /login");
	fs.writeFileSync(shippedFile, "{ nope");
	assert.equal(notice(agentDirWith({ "auth.json": AUTH, "xiegent-task.json": user }), { shippedTaskConfigPath: shippedFile }), "xiegent: missing login for google — run /login");
});

test("login notice: readTaskConfig gives the merged agents the lead runs on, undefined without a usable user file", () => {
	const dirs = tmpDir("xg-overlay-login-read-");
	const shippedFile = path.join(dirs, "xiegent-task.json");
	fs.writeFileSync(shippedFile, JSON.stringify(SHIPPED_AGENTS));
	const agentDir = agentDirWith({ "xiegent-task.json": { agents: { qa: { model: "google/gemini-x" } } } });
	assert.deepEqual(loginNotice.readTaskConfig(agentDir, shippedFile).agents, { backend: { model: "anthropic/claude-opus-5-5" }, qa: { model: "google/gemini-x" } });
	assert.deepEqual(loginNotice.requiredProviders({}, loginNotice.readTaskConfig(agentDir, shippedFile)), ["anthropic", "google"]);
	assert.equal(loginNotice.readTaskConfig(tmpDir("xg-overlay-login-none-"), shippedFile), undefined);
});
