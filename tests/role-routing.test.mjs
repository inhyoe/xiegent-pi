// Mode A role routing (orca-xiegent spec 2026-12-04, section 4-A): the pure picker in
// extensions/xiegent-task/role-routing.ts. Login state and the table come in as arguments (no env seam).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadRoleModelTable, overlayDecidesRole, pickRoleModel } from "../extensions/xiegent-task/role-routing.ts";
import * as roleRoutingMod from "../extensions/xiegent-task/role-routing.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The shipped table names no pi model for OpenAI (an owner's ~/.pi/agent/role-model-table.json can): these tests route them as `openai/<id>`. */
const withOpenaiRefs = (t) => {
	for (const [id, m] of Object.entries(t.models)) if (m.company === "openai") m.pi = { ref: `openai/${id}`, canEdit: true };
	return t;
};
const TABLE = withOpenaiRefs(JSON.parse(fs.readFileSync(path.join(ROOT, "config", "role-model-table.json"), "utf8")));
const SHIPPED_AGENTS = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "xiegent-task.json"), "utf8")).agents;

/** A login state: `providers` are logged in; every ref whose provider is not in `known` is unknown to pi. */
const login = (providers, known = ["anthropic", "openai", "commandcode", "agy"]) => (ref) => {
	const provider = ref.split("/")[0];
	if (!known.includes(provider)) return "unknown-provider";
	return providers.includes(provider) ? undefined : "no-login";
};
const WITH_OPENAI = login(["anthropic", "openai", "commandcode"]);
const NO_OPENAI = login(["anthropic", "commandcode"]);
const NO_ANTHROPIC = login(["openai", "commandcode"]);

const pick = (role, hard, check) => pickRoleModel({ table: TABLE, role, hard, check });
const model = (r) => (r.ok ? r.model : undefined);

// ---------------------------------------------------------------- spec scenarios (table in the task brief)

test("R1: backend hard with every login -> Opus, nothing skipped", () => {
	const r = pick("backend", true, WITH_OPENAI);
	assert.equal(model(r), "anthropic/claude-opus-5-5");
	assert.deepEqual(r.skipped.map((s) => [s.id, s.reason]), []);
});

test("R2: backend hard without anthropic login -> Astra", () => {
	const r = pick("backend", true, NO_ANTHROPIC);
	assert.equal(model(r), "openai/gpt-6.2-astra");
	assert.deepEqual(r.skipped.map((s) => [s.id, s.reason]), [["claude-opus-5-5", "no-login"]]);
});

test("R3: backend other -> Sonnet; without anthropic -> Sol", () => {
	assert.equal(model(pick("backend", false, WITH_OPENAI)), "anthropic/claude-sonnet-5-5");
	const r = pick("backend", false, NO_ANTHROPIC);
	assert.equal(model(r), "openai/gpt-6.2-sol");
	assert.deepEqual(r.skipped.map((s) => s.id), ["claude-sonnet-5-5"]);
});

test("R4: debugger hard takes Opus, then Astra; debugger other takes Sonnet", () => {
	assert.equal(model(pick("debugger", true, WITH_OPENAI)), "anthropic/claude-opus-5-5");
	assert.equal(model(pick("debugger", true, NO_ANTHROPIC)), "openai/gpt-6.2-astra");
	assert.equal(model(pick("debugger", false, NO_OPENAI)), "anthropic/claude-sonnet-5-5");
});

test("R5: planner is Sonnet (other) and Opus (hard) at fixed xhigh; security-reviewer is Fable at xhigh, Opus when Fable is not usable", () => {
	const p = pick("planner", false, NO_OPENAI);
	assert.equal(model(p), "anthropic/claude-sonnet-5-5");
	assert.equal(p.thinking, "xhigh");
	const ph = pick("planner", true, NO_OPENAI);
	assert.equal(model(ph), "anthropic/claude-opus-5-5");
	assert.equal(ph.thinking, "xhigh");
	const s = pick("security-reviewer", true, WITH_OPENAI);
	assert.equal(model(s), "anthropic/claude-fable-5-2");
	assert.equal(s.thinking, "xhigh");
	const noFable = pickRoleModel({ table: TABLE, role: "security-reviewer", hard: true, check: (ref) => (ref.includes("fable") ? "unknown-model" : undefined) });
	assert.equal(model(noFable), "anthropic/claude-opus-5-5");
	assert.equal(noFable.thinking, "xhigh");
});

test("R6: explore, librarian, qa -> DeepSeek; devops -> Terra; frontend, designer -> Sonnet; effort rule jev leaves thinking to the caller", () => {
	for (const [role, want] of [["explore", "commandcode/deepseek/deepseek-v4.1-flash-fast"], ["librarian", "commandcode/deepseek/deepseek-v4.1-flash-fast"], ["qa", "commandcode/deepseek/deepseek-v4.1-flash-fast"], ["devops", "openai/gpt-6.1-terra"]]) {
		const r = pick(role, false, WITH_OPENAI);
		assert.equal(model(r), want, role);
		assert.equal(r.thinking, undefined, `${role}: jev effort is not fixed by the table`);
	}
	for (const role of ["frontend", "designer"]) assert.equal(model(pick(role, true, NO_OPENAI)), "anthropic/claude-sonnet-5-5", role);
});

test("R7: a provider that is logged out is skipped for every role (commandcode and anthropic logged out -> explore has no candidate)", () => {
	const r = pick("explore", false, login(["openai"]));
	assert.equal(r.ok, false);
	assert.match(r.reason, /no usable candidate/);
	assert.equal(r.skipped[0].reason, "no-login");
});

// ---------------------------------------------------------------- the skip rules

test("R8: an agy model is never a role child, even when the check would accept it", () => {
	const r = pickRoleModel({ table: TABLE, role: "backend", hard: true, check: () => undefined });
	assert.notEqual(model(r), "agy/gemini-4-neon");
	assert.equal(model(r), "anthropic/claude-opus-5-5");
	// a table with only agy models for a role -> nothing usable
	const t = structuredClone(TABLE);
	t.roles.backend.hard = ["gemini-4-neon", "gemini-4-hydrogen"];
	const only = pickRoleModel({ table: t, role: "backend", hard: true, check: () => undefined });
	assert.equal(only.ok, false);
	assert.deepEqual(only.skipped.map((s) => s.reason), ["agy-read-only", "agy-read-only"]);
});

test("R9: unknown provider, empty order, unknown model id and all-skipped fall back with a reason (never throw)", () => {
	const unknownProvider = pickRoleModel({ table: TABLE, role: "backend", hard: true, check: login(["openai"], ["openai"]) });
	assert.equal(model(unknownProvider), "openai/gpt-6.2-astra");
	assert.deepEqual(unknownProvider.skipped.map((s) => s.reason), ["unknown-provider"]);

	const empty = structuredClone(TABLE);
	empty.roles.backend.hard = [];
	const e = pickRoleModel({ table: empty, role: "backend", hard: true, check: WITH_OPENAI });
	assert.equal(e.ok, false);
	assert.match(e.reason, /empty order/);

	const bogus = structuredClone(TABLE);
	bogus.roles.backend.hard = ["not-a-model", "__proto__", "constructor", "claude-opus-5-5"];
	const b = pickRoleModel({ table: bogus, role: "backend", hard: true, check: WITH_OPENAI });
	assert.equal(model(b), "anthropic/claude-opus-5-5");
	assert.deepEqual(b.skipped.map((s) => s.reason), ["not-in-table", "not-in-table", "not-in-table"]);

	const none = pickRoleModel({ table: TABLE, role: "backend", hard: true, check: () => "no-login" });
	assert.equal(none.ok, false);
	assert.match(none.reason, /no usable candidate/);
});

test("R10: roles absent from the table, __proto__ / constructor roles and company-pair roles are not routed", () => {
	for (const role of ["nope", "__proto__", "constructor", "toString", "hasOwnProperty", ""]) {
		const r = pick(role, true, WITH_OPENAI);
		assert.equal(r.ok, false, role);
		assert.match(r.reason, /not in the table/, role);
	}
	for (const role of ["reviewer", "verifier"]) {
		const r = pick(role, true, WITH_OPENAI);
		assert.equal(r.ok, false, role);
		assert.match(r.reason, /company-pair/, role);
	}
});

test("R11: `hard` must be a boolean true to take the hard order; anything else is other", () => {
	assert.equal(model(pick("backend", undefined, WITH_OPENAI)), "anthropic/claude-sonnet-5-5");
	assert.equal(model(pick("backend", "true", WITH_OPENAI)), "anthropic/claude-sonnet-5-5");
	assert.equal(model(pick("backend", 1, WITH_OPENAI)), "anthropic/claude-sonnet-5-5");
	assert.equal(model(pick("backend", true, WITH_OPENAI)), "anthropic/claude-opus-5-5");
});

test("R12: the log line names the chosen model and every skipped one with its reason", () => {
	const r = pick("backend", true, NO_ANTHROPIC);
	assert.match(r.line, /backend \(hard\)/);
	assert.match(r.line, /openai\/gpt-6\.2-astra/);
	assert.match(r.line, /claude-opus-5-5: no-login/);
	assert.equal(r.line.includes("\n"), false);
	// Two skipped candidates: devops passes Terra and Sonnet (no login) and takes DeepSeek; the line names both reasons.
	const d = pick("devops", false, login(["commandcode"]));
	assert.equal(model(d), "commandcode/deepseek/deepseek-v4.1-flash-fast");
	assert.match(d.line, /gpt-6\.1-terra: no-login/);
	assert.match(d.line, /claude-sonnet-5-5: no-login/);
	assert.equal(d.line.includes("\n"), false);
});

test("R13: a check that throws counts as unusable, not as a crash", () => {
	const r = pickRoleModel({ table: TABLE, role: "backend", hard: true, check: () => { throw new Error("boom"); } });
	assert.equal(r.ok, false);
});

// ---------------------------------------------------------------- the table file

test("R14: loadRoleModelTable reads a good file, and warns instead of throwing on a missing, broken or wrong-shape file", () => {
	const good = loadRoleModelTable(() => JSON.stringify(TABLE));
	assert.equal(good.ok, true);
	const missing = loadRoleModelTable(() => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); });
	assert.equal(missing.ok, false);
	assert.match(missing.warning, /role-model-table/);
	const broken = loadRoleModelTable(() => "{ not json");
	assert.equal(broken.ok, false);
	assert.match(broken.warning, /role-model-table/);
	for (const body of ["null", "[]", "{}", '{"version":1}', '{"version":2,"models":{},"roles":{}}', '{"version":1,"models":[],"roles":{}}', '{"version":1,"models":{},"roles":[]}']) {
		const r = loadRoleModelTable(() => body);
		assert.equal(r.ok, false, body);
		assert.match(r.warning, /role-model-table/, body);
	}
});

test("R15: a table with a broken role entry routes the other roles and falls back for that one", () => {
	const t = structuredClone(TABLE);
	t.roles.backend = "oops";
	t.roles.qa.other = "not-an-array";
	assert.equal(pickRoleModel({ table: t, role: "backend", hard: true, check: WITH_OPENAI }).ok, false);
	assert.equal(pickRoleModel({ table: t, role: "qa", hard: false, check: WITH_OPENAI }).ok, false);
	assert.equal(model(pickRoleModel({ table: t, role: "planner", hard: false, check: WITH_OPENAI })), "anthropic/claude-sonnet-5-5");
});

// ---------------------------------------------------------------- the overlay

test("R16: the shipped config is not an overlay; a changed model, thinking, fallback or route for the role is", () => {
	for (const role of Object.keys(SHIPPED_AGENTS)) assert.equal(overlayDecidesRole(SHIPPED_AGENTS, SHIPPED_AGENTS, role), false, role);
	const mod = (patch) => ({ ...SHIPPED_AGENTS, backend: { ...SHIPPED_AGENTS.backend, ...patch } });
	assert.equal(overlayDecidesRole(mod({ model: "anthropic/claude-sonnet-5-5" }), SHIPPED_AGENTS, "backend"), true);
	assert.equal(overlayDecidesRole(mod({ thinking: "low" }), SHIPPED_AGENTS, "backend"), true);
	assert.equal(overlayDecidesRole(mod({ fallback: [] }), SHIPPED_AGENTS, "backend"), true);
	assert.equal(overlayDecidesRole(mod({ route: { simple: ["x/y"] } }), SHIPPED_AGENTS, "backend"), true);
	assert.equal(overlayDecidesRole(mod({ panel: [{ model: "x/y" }] }), SHIPPED_AGENTS, "backend"), true);
	// another role's overlay does not turn the table off for backend
	assert.equal(overlayDecidesRole({ ...SHIPPED_AGENTS, qa: { model: "x/y" } }, SHIPPED_AGENTS, "backend"), false);
	// a role the user's config does not define at all is not an overlay of it
	assert.equal(overlayDecidesRole({}, SHIPPED_AGENTS, "backend"), false);
	// a role the user defines but the shipped config does not is an overlay
	assert.equal(overlayDecidesRole({ ...SHIPPED_AGENTS, newrole: { model: "x/y" } }, SHIPPED_AGENTS, "newrole"), true);
});

// ---------------------------------------------------------------- review-fix regressions

test("R17: tableRoleModels returns only canEdit pi.refs of that role (never agy, arbitrary or company-pair)", () => {
	assert.equal(typeof roleRoutingMod.tableRoleModels, "function");
	const backend = roleRoutingMod.tableRoleModels(TABLE, "backend");
	assert.deepEqual(backend, ["anthropic/claude-opus-5-5", "openai/gpt-6.2-astra", "anthropic/claude-sonnet-5-5", "openai/gpt-6.2-sol"]);
	assert.equal(backend.some((m) => m.startsWith("agy/")), false);
	assert.deepEqual(roleRoutingMod.tableRoleModels(TABLE, "reviewer"), []);
	assert.deepEqual(roleRoutingMod.tableRoleModels(TABLE, "verifier"), []);
	for (const role of ["nope", "__proto__", "constructor", "toString"]) {
		assert.deepEqual(roleRoutingMod.tableRoleModels(TABLE, role), [], role);
	}
});

test("R18: loadRoleModelTable strips local absolute paths from missing/unreadable file warnings", () => {
	const winErr = Object.assign(new Error("ENOENT: no such file or directory, open 'C:\\Users\\alice\\repo\\config\\role-model-table.json'"), { code: "ENOENT" });
	const posixErr = Object.assign(new Error("ENOENT: no such file or directory, open '/Users/alice/repo/config/role-model-table.json'"), { code: "ENOENT" });
	const eacces = Object.assign(new Error("EACCES: permission denied, open '/home/alice/xiegent/config/role-model-table.json'"), { code: "EACCES" });
	for (const err of [winErr, posixErr, eacces]) {
		const r = loadRoleModelTable(() => { throw err; });
		assert.equal(r.ok, false);
		assert.match(r.warning, /config\/role-model-table\.json/);
		assert.match(r.warning, new RegExp(err.code));
		assert.equal(/[A-Za-z]:[\\/]|\/Users\/|\/home\//.test(r.warning), false, r.warning);
	}
});
