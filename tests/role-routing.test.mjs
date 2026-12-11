// Mode A role routing (orca-xiegent spec 2026-12-04, section 4-A): the pure picker in
// extensions/xiegent-task/role-routing.ts. Login state and the table come in as arguments (no env seam).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadRoleModelTable, overlayDecidesRole, pickReviewModel, pickRoleModel } from "../extensions/xiegent-task/role-routing.ts";
import * as roleRoutingMod from "../extensions/xiegent-task/role-routing.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The shipped table names no pi model for OpenAI (an owner's ~/.pi/agent/role-model-table.json can): these tests route them as `openai/<id>`. */
const withOpenaiRefs = (t) => {
	for (const [id, m] of Object.entries(t.models)) if (m.company === "openai") m.pi = { ref: `openai/${id}`, canEdit: true };
	return t;
};
// The table before the 2026-12-09 owner decision (review = Opus or Fable): the company-pair behavior these tests are about.
const TABLE = withOpenaiRefs(JSON.parse(fs.readFileSync(path.join(ROOT, "tests", "fixtures", "role-model-table.before-opus-fable.json"), "utf8")));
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

test("company-pair routes report the fixed review effort, including a last-resort reviewer", () => {
	for (const [role, check] of [["reviewer", WITH_OPENAI], ["verifier", WITH_OPENAI], ["reviewer", login([])]]) {
		const route = pickReviewModel({ table: TABLE, role, implModel: "anthropic/claude-sonnet-5-5", reviewerModel: "agy/gemini-4-neon", check });
		assert.equal(route.thinking, "xhigh");
		assert.match(route.line, /; thinking xhigh$/);
	}
});

test("company-pair routes leave thinking unset without a string fixed effort", () => {
	for (const effort of [undefined, { rule: "jev" }, { rule: "fixed", value: 42 }]) {
		const table = structuredClone(TABLE);
		table.roles.reviewer.effort = effort;
		const route = pickReviewModel({ table, role: "reviewer", implModel: "anthropic/claude-sonnet-5-5", check: WITH_OPENAI });
		assert.equal(route.ok, true);
		assert.equal("thinking" in route, false);
		assert.doesNotMatch(route.line, / thinking /);
	}
});

// ---------------------------------------------------------------- spec scenarios (table in the task brief)

test("R1: backend hard with every login -> Astra, nothing skipped", () => {
	const r = pick("backend", true, WITH_OPENAI);
	assert.equal(model(r), "openai/gpt-6.2-astra");
	assert.deepEqual(r.skipped.map((s) => [s.id, s.reason]), []);
});

test("R2: backend hard without openai login -> Max Opus, only the skipped Astra is recorded", () => {
	const r = pick("backend", true, NO_OPENAI);
	assert.equal(model(r), "anthropic/claude-opus-5-5");
	assert.deepEqual(r.skipped.map((s) => [s.id, s.reason]), [["gpt-6.2-astra", "no-login"]]);
});

test("R3: backend other -> Max Sonnet while agy writing is not enabled (Neon skipped); without anthropic -> Sol", () => {
	const r0 = pick("backend", false, WITH_OPENAI);
	assert.equal(model(r0), "anthropic/claude-sonnet-5-5");
	assert.deepEqual(r0.skipped.map((s) => [s.id, s.reason]), [["gemini-4-neon", "agy-write-not-enabled"]]);
	assert.match(r0.line, /gemini-4-neon: agy-write-not-enabled/);
	const r = pick("backend", false, NO_ANTHROPIC);
	assert.equal(model(r), "openai/gpt-6.2-sol");
	assert.deepEqual(r.skipped.map((s) => s.id), ["gemini-4-neon", "claude-sonnet-5-5"]);
	// agy excluded (fixture without an agy write pass-list and agy unknown): the Max Sonnet -> Sol order is kept.
	assert.deepEqual(pick("backend", false, login(["anthropic", "openai"], ["anthropic", "openai"])).candidates.map((c) => c.model), ["anthropic/claude-sonnet-5-5", "openai/gpt-6.2-sol"]);
});

test("R4: debugger hard takes Astra, then Max Opus; debugger other takes Max Sonnet while agy writing is not enabled", () => {
	assert.equal(model(pick("debugger", true, WITH_OPENAI)), "openai/gpt-6.2-astra");
	assert.equal(model(pick("debugger", true, NO_OPENAI)), "anthropic/claude-opus-5-5");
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

test("R8: an agy model is a role child only through the host write pass-list; a read-only agy model never is", () => {
	const r = pickRoleModel({ table: TABLE, role: "backend", hard: false, check: () => undefined });
	assert.equal(model(r), "anthropic/claude-sonnet-5-5");
	assert.deepEqual(r.skipped.map((s) => [s.id, s.reason]), [["gemini-4-neon", "agy-write-not-enabled"]]);
	// a table with only agy models for a role -> nothing usable, with or without the pass-list for Hydrogen (canEdit false)
	const t = structuredClone(TABLE);
	t.roles.backend.hard = ["gemini-4-neon", "gemini-4-hydrogen"];
	const only = pickRoleModel({ table: t, role: "backend", hard: true, check: () => undefined });
	assert.equal(only.ok, false);
	assert.deepEqual(only.skipped.map((s) => s.reason), ["agy-write-not-enabled", "agy-read-only"]);
	const hy = pickRoleModel({ table: t, role: "backend", hard: true, check: () => "no-login", agyWriteAllow: ["gemini-4-hydrogen"] });
	assert.deepEqual(hy.skipped.map((s) => [s.id, s.reason]), [["gemini-4-neon", "agy-write-not-enabled"], ["gemini-4-hydrogen", "agy-read-only"]]);
});

test("R9: unknown provider, empty order, unknown model id and all-skipped fall back with a reason (never throw)", () => {
	const unknownProvider = pickRoleModel({ table: TABLE, role: "backend", hard: false, check: login(["openai"], ["openai"]) });
	assert.equal(model(unknownProvider), "openai/gpt-6.2-sol");
	assert.deepEqual(unknownProvider.skipped.map((s) => s.reason), ["agy-write-not-enabled", "unknown-provider"]);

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
	assert.equal(model(pick("backend", true, WITH_OPENAI)), "openai/gpt-6.2-astra");
});

test("R12: the log line names the chosen model and every skipped one with its reason", () => {
	const r = pick("backend", true, NO_OPENAI);
	assert.match(r.line, /backend \(hard\)/);
	assert.match(r.line, /anthropic\/claude-opus-5-5/);
	assert.match(r.line, /gpt-6\.2-astra: no-login/);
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
	assert.deepEqual(backend, ["openai/gpt-6.2-astra", "anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5", "openai/gpt-6.2-sol"]);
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

// ---------------------------------------------------------------- balanced spec 2026-12-06, Requirement 1 (pure picker)

// agy is logged in here: what keeps an agy write child out is the pass-list, not a login.
const WITH_AGY = login(["anthropic", "openai", "commandcode", "agy"]);
const NO_OPENAI_AGY = login(["anthropic", "commandcode", "agy"]);
const rest = (models, base = WITH_AGY) => (ref) => (models.includes(ref) ? "limit-rest" : base(ref));
const AGY_ALL = ["gemini-4-neon", "agy-claude-opus-5-5", "agy-claude-sonnet-5-5"];

test("BM1-1: hard backend and debugger start on Astra; Max Opus when Astra cannot run; agy Opus after a Max Opus limit only through the pass-list", () => {
	for (const role of ["backend", "debugger", "backend", "debugger", "backend"]) assert.equal(model(pick(role, true, WITH_OPENAI)), "openai/gpt-6.2-astra", role);
	assert.equal(model(pick("backend", true, NO_OPENAI)), "anthropic/claude-opus-5-5");
	// Max Opus at its limit, no pass-list (R2 not shipped): agy Opus is skipped at that point and named in the line.
	const closed = pickRoleModel({ table: TABLE, role: "backend", hard: true, check: rest(["anthropic/claude-opus-5-5"], NO_OPENAI_AGY) });
	assert.equal(closed.ok, false);
	assert.deepEqual(closed.skipped.map((s) => [s.id, s.reason]), [["gpt-6.2-astra", "no-login"], ["claude-opus-5-5", "limit-rest"], ["agy-claude-opus-5-5", "agy-write-not-enabled"]]);
	assert.match(closed.line, /agy-claude-opus-5-5: agy-write-not-enabled/);
	const open = pickRoleModel({ table: TABLE, role: "backend", hard: true, check: rest(["anthropic/claude-opus-5-5"], NO_OPENAI_AGY), agyWriteAllow: AGY_ALL });
	assert.equal(model(open), "agy/claude-opus-5-5-high");
});

test("BM1-2: ordinary backend with the pass-list open: Neon (write effort medium) / Max Sonnet / agy Sonnet after a Max Sonnet limit / Sol", () => {
	const gemLow = (base) => (ref) => (ref.startsWith("agy/gemini-") ? "agy-usage-low" : base(ref));
	const r = (check) => pickRoleModel({ table: TABLE, role: "backend", hard: false, check, agyWriteAllow: AGY_ALL });
	assert.equal(model(r(WITH_AGY)), "agy/gemini-4-neon-medium");
	assert.equal(model(r(gemLow(WITH_AGY))), "anthropic/claude-sonnet-5-5");
	assert.equal(model(r(gemLow(rest(["anthropic/claude-sonnet-5-5"])))), "agy/claude-sonnet-5-5-high");
	const agySonnetDown = (ref) => (ref.startsWith("agy/claude-sonnet") ? "no-login" : gemLow(rest(["anthropic/claude-sonnet-5-5"]))(ref));
	assert.equal(model(r(agySonnetDown)), "openai/gpt-6.2-sol");
	// The 429 handoff list: agy Sonnet comes right after Max Sonnet, ahead of Sol; closed pass-list: no agy at all.
	assert.deepEqual(r(WITH_AGY).candidates.map((c) => c.model), ["agy/gemini-4-neon-medium", "anthropic/claude-sonnet-5-5", "agy/claude-sonnet-5-5-high", "openai/gpt-6.2-sol"]);
	assert.deepEqual(pick("backend", false, WITH_AGY).candidates.map((c) => c.model), ["anthropic/claude-sonnet-5-5", "openai/gpt-6.2-sol"]);
	const h = roleRoutingMod.nextOnLimit({ candidates: r(WITH_AGY).candidates, current: "anthropic/claude-sonnet-5-5", committed: false, resting: () => false });
	assert.equal(h.ok && h.model, "agy/claude-sonnet-5-5-high");
});

const codingTable = () => withOpenaiRefs(JSON.parse(fs.readFileSync(path.join(ROOT, "config", "role-model-table.json"), "utf8")));
const ROLE_TURN = Symbol.for("xiegent.roleTurn.v1");
const SOL = "gpt-6.2-sol", NEON = "gemini-4-neon", SONNET = "claude-sonnet-5-5";

test("coding turns: each role alternates across stages and module copies, with the picked model's effort and handoff order", async () => {
	const table = codingTable();
	const copy = await import("../extensions/xiegent-task/role-routing.ts?role-turn-copy");
	const roles = ["backend", "debugger", "planner", "devops"];
	globalThis[ROLE_TURN] = Object.fromEntries(roles.map(role => [role, 0]));
	for (const role of roles) {
		const args = { table, role, check: () => undefined };
		const sol = pickRoleModel(args);
		const neon = copy.pickRoleModel({ ...args, hard: true });
		const fallback = pickRoleModel({ ...args, check: ref => ref.endsWith(SONNET) ? undefined : "limit-rest" });
		assert.deepEqual(sol.candidates.map(c => c.modelId), [SOL, NEON, SONNET]);
		assert.deepEqual(neon.candidates.map(c => c.modelId), [NEON, SOL, SONNET]);
		assert.deepEqual([sol.modelId, neon.modelId, fallback.modelId], [SOL, NEON, SONNET]);
		assert.match(sol.line, /; turn 1\/2\b/);
		assert.match(neon.line, /; turn 2\/2\b/);
		assert.doesNotMatch(fallback.line, /; turn /);
		assert.deepEqual([sol, neon, fallback].map(r => r.thinking), role === "planner" ? ["xhigh", "xhigh", "xhigh"] : ["max", "xhigh", "max"]);
		assert.deepEqual([sol, neon, fallback].map(r => r.thinkingRange), role === "planner" ? [undefined, undefined, undefined] : [{ min: "high", max: "max" }, { min: "high", max: "xhigh" }, undefined]);
		assert.equal(globalThis[ROLE_TURN][role], 2);
	}
});

test("coding turns: one usable slot consumes one turn; a dry pick only previews the next slot", () => {
	globalThis[ROLE_TURN] = { backend: 0 };
	const args = { table: codingTable(), role: "backend", check: () => undefined };
	const single = pickRoleModel({ ...args, check: ref => ref.endsWith(SOL) ? "limit-rest" : undefined });
	assert.equal(single.modelId, NEON);
	assert.match(single.line, /; turn 1\/1\b/);
	assert.equal(globalThis[ROLE_TURN].backend, 1);
	assert.equal(pickRoleModel({ ...args, advanceTurn: false }).modelId, NEON);
	assert.equal(globalThis[ROLE_TURN].backend, 1);
});

test("coding turns: missing, empty or invalid rotation keeps table order without a turn", () => {
	globalThis[ROLE_TURN] = { backend: 1 };
	const table = codingTable();
	table.roles.backend.other = [SONNET, SOL, NEON];
	for (const rotation of [undefined, {}, { [SOL]: 1, [NEON]: 0 }, { [NEON]: -1 }, { [NEON]: 1.5 }, { [SOL]: 1, absent: 1 }]) {
		if (rotation === undefined) delete table.roles.backend.rotation;
		else table.roles.backend.rotation = rotation;
		const r = pickRoleModel({ table, role: "backend", check: () => undefined });
		assert.equal(r.modelId, SONNET);
		assert.deepEqual(r.candidates.map(c => c.modelId), [SONNET, SOL, NEON]);
		assert.doesNotMatch(r.line, /; turn /);
		assert.equal(globalThis[ROLE_TURN].backend, 1);
	}
});

test("BM1-4: frontend and designer take agy Sonnet when Max Sonnet cannot run and the pass-list admits it; planner, devops, qa keep their first models", () => {
	const noMax = (ref) => (ref === "anthropic/claude-sonnet-5-5" ? "no-login" : WITH_AGY(ref));
	for (const role of ["frontend", "designer"]) {
		assert.equal(model(pickRoleModel({ table: TABLE, role, hard: false, check: noMax, agyWriteAllow: AGY_ALL })), "agy/claude-sonnet-5-5-high", role);
		const closed = pickRoleModel({ table: TABLE, role, hard: false, check: noMax });
		assert.deepEqual(closed.skipped.map((s) => s.reason), ["no-login", "agy-write-not-enabled"], role);
		assert.equal(model(pick(role, false, WITH_OPENAI)), "anthropic/claude-sonnet-5-5", role);
	}
	assert.equal(model(pick("planner", false, WITH_OPENAI)), "anthropic/claude-sonnet-5-5");
	assert.equal(model(pick("devops", false, WITH_OPENAI)), "openai/gpt-6.1-terra");
	assert.equal(model(pick("qa", false, WITH_OPENAI)), "commandcode/deepseek/deepseek-v4.1-flash-fast");
});

test("BM1-4b: an ordinary planner after a Max Sonnet limit tries agy Sonnet, then Max Opus; without the pass-list Max Opus; a non-limit skip never inserts agy", () => {
	const limited = rest(["anthropic/claude-sonnet-5-5"]);
	assert.equal(model(pickRoleModel({ table: TABLE, role: "planner", hard: false, check: limited, agyWriteAllow: AGY_ALL })), "agy/claude-sonnet-5-5-high");
	const closed = pickRoleModel({ table: TABLE, role: "planner", hard: false, check: limited });
	assert.equal(model(closed), "anthropic/claude-opus-5-5");
	assert.deepEqual(closed.skipped.map((s) => [s.id, s.reason]), [["claude-sonnet-5-5", "limit-rest"], ["agy-claude-sonnet-5-5", "agy-write-not-enabled"]]);
	const noLogin = pickRoleModel({ table: TABLE, role: "planner", hard: false, check: (ref) => (ref === "anthropic/claude-sonnet-5-5" ? "no-login" : undefined), agyWriteAllow: AGY_ALL });
	assert.equal(model(noLogin), "anthropic/claude-opus-5-5");
});
