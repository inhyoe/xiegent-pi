// /mapping seams without the TUI: the table merge (rotationOrder), draft validation, the personal-file store and the session
// placements. Every file lives under an OS temp directory; nothing touches the real agent dir or home.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { tmpDir } from "./tmp.mjs";
import { loadMergedRoleModelTable, mergeRoleTableOverlay } from "../extensions/xiegent-task/role-routing.ts";
import { SessionPlacements, applySession, allowedModels, checkPlacement, createMapping, describeRoles, hasPlacement, placementOf, withPlacement, withoutPlacement } from "../extensions/xiegent-task/role-mapping.ts";
import { readPersonal, savePersonal } from "../extensions/xiegent-task/role-mapping-store.ts";

const SOL = "model-sol", NEON = "gemini-4-neon", SONNET = "model-sonnet", OPUS = "claude-opus-5-5", ASTRA = "gpt-6.3-astra", HYDRO = "model-hydrogen";
const m = (label, company, cli, extra = {}) => ({ label, company, cli, pi: { ref: `${company}/${label.toLowerCase()}`, canEdit: true }, ...extra });
const table = () => ({
	version: 1,
	models: {
		[SOL]: m("Sol", "openai", "codex"),
		[NEON]: m("Neon", "google", "pi"),
		[SONNET]: m("Sonnet", "anthropic", "claude"),
		[OPUS]: m("Opus", "anthropic", "claude"),
		[ASTRA]: m("Astra", "openai", "codex"),
		[HYDRO]: { label: "Hydrogen", company: "google", cli: "agy", pi: { ref: "agy/hydrogen", canEdit: false } },
	},
	roles: {
		backend: { cli: ["pi", "claude", "codex"], hard: [SOL, NEON, SONNET], other: [SOL, NEON, SONNET], rotation: { [SOL]: 1, [NEON]: 1 }, effort: { rule: "jev" } },
		debugger: { cli: ["pi", "claude", "codex"], hard: [SOL, NEON], other: [SOL, NEON], rotation: { [SOL]: 1, [NEON]: 1 } },
		frontend: { cli: ["claude", "pi"], hard: [SONNET, NEON], other: [SONNET, NEON] },
		reviewer: { cli: "by-model", selection: "company-pair", hard: [OPUS, ASTRA, NEON], other: [OPUS, ASTRA, NEON], rotation: { [OPUS]: 1, [ASTRA]: 1, [NEON]: 1 } },
		verifier: { cli: "by-model", selection: "company-pair", hard: [OPUS, ASTRA, NEON], other: [OPUS, ASTRA, NEON] },
		"security-reviewer": { cli: ["claude"], hard: [OPUS], other: [OPUS] },
	},
});
const P = (hard, other, rotation) => ({ hard, other, rotation });

test("rotationOrder replaces the role's rotation: a removed default member does not come back, and order and weights are kept", () => {
	const shipped = { ...table(), roles: { backend: { ...table().roles.backend, rotation: { [SOL]: 1, [NEON]: 1, [SONNET]: 1 } } } };
	const merged = (rotationOrder) => mergeRoleTableOverlay(shipped, { roles: { backend: { rotationOrder } } }).roles.backend;
	assert.deepEqual(Object.entries(merged([[NEON, 2], [SOL, 1]]).rotation), [[NEON, 2], [SOL, 1]]);
	assert.deepEqual(Object.entries(merged([[SOL, 1], [SONNET, 1]]).rotation), [[SOL, 1], [SONNET, 1]]);
	assert.equal("rotation" in merged([]), false, "an empty array means sequential, not the shipped weights");
	assert.equal("rotation" in merged([[SOL, 0]]), false, "a malformed pair never resurrects the shipped rotation");
	assert.equal("rotation" in merged([[SOL, 1], [SOL, 2]]), false);
	// existing behaviour without the new key: objects merge key by key (the removed member returns), arrays replace.
	const legacy = mergeRoleTableOverlay(shipped, { roles: { backend: { rotation: { [SOL]: 3 }, hard: [NEON] } } }).roles.backend;
	assert.deepEqual(legacy.rotation, { [SOL]: 3, [NEON]: 1, [SONNET]: 1 });
	assert.deepEqual(legacy.hard, [NEON]);
});

test("loadMergedRoleModelTable reads rotationOrder from the owner's text and keeps bad JSON on the shipped table", () => {
	const shipped = JSON.stringify(table());
	const ok = loadMergedRoleModelTable(() => shipped, () => JSON.stringify({ roles: { debugger: { rotationOrder: [[NEON, 1]] } } }));
	assert.deepEqual(ok.table.roles.debugger.rotation, { [NEON]: 1 });
	assert.deepEqual(ok.table.roles.backend.rotation, { [SOL]: 1, [NEON]: 1 }, "an unedited role is unchanged");
	assert.deepEqual(loadMergedRoleModelTable(() => shipped, () => "{ nope").table, table());
});

test("checkPlacement refuses what the role cannot take and accepts a valid draft", () => {
	const t = table();
	assert.equal(checkPlacement(t, "backend", P([SONNET, SOL, NEON], [SONNET, SOL, NEON], [[SONNET, 1], [SOL, 1], [NEON, 1]])), undefined);
	assert.equal(checkPlacement(t, "backend", P([SOL], [SOL], [])), undefined, "sequential, no rotation");
	const bad = (role, p) => checkPlacement(t, role, p);
	assert.equal(bad("backend", P([SOL, "model-ghost"], [SOL], [])), "unknown-model");
	assert.equal(bad("backend", P([SOL, SOL], [SOL], [])), "duplicate");
	assert.equal(bad("backend", P([], [SOL], [])), "empty-list");
	assert.equal(bad("backend", P([SOL], [], [])), "empty-list");
	for (const w of [0, 10, 1.5, "2"]) assert.equal(bad("backend", P([SOL, NEON], [SOL, NEON], [[SOL, w]])), "bad-weight");
	assert.equal(bad("backend", P([SOL, NEON], [SOL, NEON], [[SOL, 1], [SOL, 1]])), "duplicate");
	assert.equal(bad("backend", P([SOL, NEON], [SOL], [[NEON, 1]])), "rotation-not-in-both");
	assert.equal(bad("backend", P([HYDRO], [HYDRO], [])), "model-not-allowed", "an agy model is never a typed candidate");
	assert.equal(bad("security-reviewer", P([SOL], [SOL], [])), "model-not-allowed", "the role's own CLI list still holds");
	assert.equal(bad("verifier", P([OPUS, ASTRA], [OPUS, ASTRA], [[OPUS, 1]])), "no-rotation", "a verifier has no free rotation");
	assert.equal(bad("reviewer", P([OPUS, ASTRA], [OPUS, ASTRA], [[OPUS, 1], [ASTRA, 1]])), undefined);
	assert.equal(bad("nope", P([SOL], [SOL], [])), "unknown-role");
	assert.equal(bad("__proto__", P([SOL], [SOL], [])), "unknown-role");
	assert.deepEqual(allowedModels(t, "frontend").sort(), [NEON, SONNET, OPUS].sort(), "cli list claude+pi; no codex, no agy");
});

test("withPlacement / withoutPlacement touch only the role's placement keys", () => {
	const personal = { keep: { deep: [1, 2] }, roles: { debugger: { hard: [NEON] }, backend: { effort: { rule: "fixed", value: "high" }, rotation: { [SOL]: 1 }, note: "mine" } } };
	const p = P([SONNET, SOL], [SONNET, SOL], [[SONNET, 2], [SOL, 1]]);
	const saved = withPlacement(personal, "backend", p);
	assert.deepEqual(saved.keep, { deep: [1, 2] });
	assert.deepEqual(saved.roles.debugger, { hard: [NEON] });
	assert.deepEqual(saved.roles.backend, { effort: { rule: "fixed", value: "high" }, note: "mine", hard: [SONNET, SOL], other: [SONNET, SOL], rotationOrder: [[SONNET, 2], [SOL, 1]] });
	assert.equal(hasPlacement(saved, "backend"), true);
	assert.equal(hasPlacement(personal, "frontend"), false);
	assert.deepEqual(personal.roles.backend.rotation, { [SOL]: 1 }, "the input is not mutated");
	const restored = withoutPlacement(saved, "backend");
	assert.deepEqual(restored.roles.backend, { effort: { rule: "fixed", value: "high" }, note: "mine" });
	assert.deepEqual(withoutPlacement({ roles: { backend: { hard: [SOL] } } }, "backend"), { roles: {} });
});

test("describeRoles: personal roles first, sources and limits told apart, labels sanitized, no rotation turn consumed", () => {
	const t = table();
	t.models[NEON].label = "Ne\u001b[31mon\u0007";
	t.roles.debugger.hard = [SOL];
	const key = Symbol.for("xiegent.roleTurn.v1");
	const turnsBefore = JSON.stringify(globalThis[key] ?? null);
	const personal = { roles: { backend: { rotationOrder: [[SOL, 1]] } } };
	const probes = [];
	const rows = describeRoles(mergeRoleTableOverlay(t, personal), {
		personal,
		sessionRoles: new Set(["frontend"]),
		taskConfigDecides: (role) => role === "verifier",
		probe: (ref) => (probes.push(ref), ref === "openai/sol" ? "no-login" : ref === "google/neon" ? "limit-rest" : undefined),
	});
	assert.deepEqual(rows.map((r) => r.role).slice(0, 3), ["backend", "frontend", "verifier"], "non-default sources first");
	const by = Object.fromEntries(rows.map((r) => [r.role, r]));
	assert.deepEqual([by.backend.source, by.frontend.source, by.debugger.source, by.verifier.source], ["pc", "session", "default", "task"]);
	assert.equal(by.verifier.editable, false);
	assert.equal(by.backend.editable, true);
	assert.equal(by.debugger.differs, true, "hard and normal differ");
	assert.deepEqual(by.backend.other.regular.map((x) => x.id), [SOL]);
	assert.deepEqual(by.backend.other.fallback.map((x) => x.id), [NEON, SONNET]);
	assert.equal(by.backend.other.fallback.find((x) => x.id === NEON).label, "Neon", "escape and control characters are dropped from labels");
	assert.deepEqual(by.backend.limits.map((l) => `${l.id}:${l.kind}`), [`${SOL}:login`, `${NEON}:rest`]);
	assert.ok(probes.length > 0);
	assert.equal(JSON.stringify(globalThis[key] ?? null), turnsBefore, "viewing never takes a rotation turn");
});

test("SessionPlacements bind to the session id and applySession leaves unedited roles equal", () => {
	const t = table();
	const s = new SessionPlacements();
	s.sync("s1");
	s.set("s1", "backend", P([SONNET], [SONNET], []));
	assert.equal(s.active("s2"), undefined, "another session sees nothing");
	const view = applySession(t, s.active("s1"));
	assert.deepEqual(placementOf(view, "backend"), P([SONNET], [SONNET], []));
	for (const role of Object.keys(t.roles).filter((r) => r !== "backend")) assert.deepEqual(view.roles[role], t.roles[role]);
	assert.deepEqual(t, table(), "the source table is not mutated");
	s.sync("s2");
	assert.equal(s.active("s1"), undefined, "a switch drops the old session's changes");
	s.set("s2", "frontend", P([NEON], [NEON], []));
	s.release("frontend");
	assert.equal(s.active("s2")?.size ?? 0, 0);
});

const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const setup = (personal) => {
	const root = tmpDir("xg-mapping-store-");
	const dir = path.join(root, "agent");
	fs.mkdirSync(dir, { recursive: true });
	const home = path.join(root, "home");
	fs.mkdirSync(home);
	const file = path.join(dir, "role-model-table.json");
	if (personal !== undefined) fs.writeFileSync(file, typeof personal === "string" ? personal : JSON.stringify(personal));
	return { root, dir, home, file };
};
const intended = P([SONNET, SOL, NEON], [SONNET, SOL, NEON], [[SONNET, 1], [SOL, 1], [NEON, 1]]);
const verifyFor = (role, p) => (parsed) => JSON.stringify(placementOf(mergeRoleTableOverlay(table(), parsed), role)) === JSON.stringify(p);
const edit = (role, p) => (json) => withPlacement(json, role, p);

test("store: absent file is created, an existing one keeps every other value, and no temp file is left", () => {
	const fresh = setup();
	const snap = readPersonal(fresh.dir, fresh.home);
	assert.equal(snap.ok, true);
	assert.deepEqual(savePersonal(snap.snap, edit("backend", intended), verifyFor("backend", intended)), { ok: true });
	assert.deepEqual(JSON.parse(fs.readFileSync(fresh.file, "utf8")), { roles: { backend: { hard: intended.hard, other: intended.other, rotationOrder: intended.rotation } } });
	assert.deepEqual(fs.readdirSync(fresh.dir), ["role-model-table.json"]);

	const own = { keep: { x: [1] }, models: { [SOL]: { label: "mine" } }, roles: { frontend: { hard: [NEON] }, backend: { effort: { rule: "fixed", value: "high" } } } };
	const s = setup(own);
	const r = readPersonal(s.dir, s.home);
	assert.equal(savePersonal(r.snap, edit("backend", intended), verifyFor("backend", intended)).ok, true);
	const after = JSON.parse(fs.readFileSync(s.file, "utf8"));
	assert.deepEqual({ ...after, roles: { ...after.roles, backend: undefined } }, { ...own, roles: { ...own.roles, backend: undefined } });
	assert.deepEqual(after.roles.backend.effort, own.roles.backend.effort);
	assert.deepEqual(fs.readdirSync(s.dir), ["role-model-table.json"]);
});

test("store: bad JSON, wrong shape and unknown version are refused without a write", () => {
	for (const [text, error] of [["{ nope", "bad-json"], ["[1]", "bad-shape"], ['{"roles":[]}', "bad-shape"], ['{"version":2}', "unknown-version"]]) {
		const s = setup(text);
		assert.deepEqual(readPersonal(s.dir, s.home), { ok: false, error });
		assert.equal(fs.readFileSync(s.file, "utf8"), text);
	}
});

test("store: never overwrite duplicate keys or rounded personal data", () => {
	for (const source of ['{"keep":{"x":1,"x":2}}', '{"keep":9007199254740993}', '{"keep":0.1234567890123456789}']) {
		const s = setup(source);
		const mp = mapping(s);
		assert.deepEqual(mp.savePc(mp.open("s1"), "backend", intended), { ok: false, error: "bad-shape" });
		assert.equal(fs.readFileSync(s.file, "utf8"), source);
	}
	const safe = setup('{"keep":"1:2","ratio":1.00e-1}');
	assert.equal(readPersonal(safe.dir, safe.home).ok, true, "formatting alone does not change a value");
});

test("store: two windows from the same original, the second save is a conflict and the first content stays", () => {
	const s = setup({ roles: { frontend: { hard: [NEON] } } });
	const a = readPersonal(s.dir, s.home).snap;
	const b = readPersonal(s.dir, s.home).snap;
	assert.equal(savePersonal(a, edit("backend", intended), verifyFor("backend", intended)).ok, true);
	const first = sha(s.file);
	assert.deepEqual(savePersonal(b, edit("debugger", P([NEON], [NEON], [])), () => true), { ok: false, error: "conflict" });
	assert.equal(sha(s.file), first);
	assert.deepEqual(fs.readdirSync(s.dir), ["role-model-table.json"]);
	// positive control: a fresh snapshot saves.
	assert.equal(savePersonal(readPersonal(s.dir, s.home).snap, edit("debugger", P([NEON], [NEON], [])), () => true).ok, true);
});

test("store: failed verification, a held lock and a stale lock", () => {
	const s = setup({ roles: {} });
	const before = sha(s.file);
	assert.deepEqual(savePersonal(readPersonal(s.dir, s.home).snap, edit("backend", intended), () => false), { ok: false, error: "verify-failed" });
	assert.equal(sha(s.file), before);
	assert.deepEqual(fs.readdirSync(s.dir), ["role-model-table.json"], "own temp file and lock removed");
	fs.writeFileSync(`${s.file}.lock`, "");
	assert.deepEqual(savePersonal(readPersonal(s.dir, s.home).snap, edit("backend", intended), () => true), { ok: false, error: "busy" });
	assert.equal(sha(s.file), before);
	const old = new Date(Date.now() - 3600_000);
	fs.utimesSync(`${s.file}.lock`, old, old);
	assert.equal(savePersonal(readPersonal(s.dir, s.home).snap, edit("backend", intended), () => true).ok, true);
});

test("store: only the installed trusted link is followed; other links and a directory are refused", (t) => {
	const s = setup();
	const trusted = path.join(s.home, ".xiegent", "memory", "overlay", "config", "role-model-table.json");
	fs.mkdirSync(path.dirname(trusted), { recursive: true });
	fs.writeFileSync(trusted, JSON.stringify({ roles: { frontend: { hard: [NEON] } } }));
	const other = path.join(s.root, "elsewhere.json");
	fs.writeFileSync(other, "{}");
	try {
		fs.symlinkSync(other, s.file, "file");
	} catch (e) {
		if (e.code === "EPERM" || e.code === "EACCES") return t.skip("symlinks not permitted here");
		throw e;
	}
	assert.deepEqual(readPersonal(s.dir, s.home), { ok: false, error: "unsafe-target" });
	assert.equal(fs.readFileSync(other, "utf8"), "{}");
	fs.unlinkSync(s.file);
	fs.symlinkSync(trusted, s.file, "file");
	const snap = readPersonal(s.dir, s.home);
	assert.equal(snap.ok, true);
	assert.equal(savePersonal(snap.snap, edit("backend", intended), verifyFor("backend", intended)).ok, true);
	assert.equal(fs.lstatSync(s.file).isSymbolicLink(), true, "the link itself is not replaced");
	assert.deepEqual(JSON.parse(fs.readFileSync(trusted, "utf8")).roles.frontend, { hard: [NEON] });
	assert.deepEqual(JSON.parse(fs.readFileSync(trusted, "utf8")).roles.backend.rotationOrder, intended.rotation);
	// broken link and a directory in the file's place
	fs.rmSync(trusted);
	assert.deepEqual(readPersonal(s.dir, s.home), { ok: false, error: "unsafe-target" });
	fs.unlinkSync(s.file);
	fs.mkdirSync(s.file);
	assert.deepEqual(readPersonal(s.dir, s.home), { ok: false, error: "unsafe-target" });
});

test("regressions: restorePc refuses without snap, unknown-model is unregistered, verifier rejects non-review companies, reclaim guards stale lock", () => {
	// 1) restorePc with broken personal file (no snap) and active session must fail, not falsely succeed
	const s = setup("{ broken");
	const sessions = new SessionPlacements();
	sessions.set("s1", "backend", P([SONNET], [SONNET], []));
	const m = createMapping({
		loadBase: () => ({ ok: true, table: table() }),
		shipped: () => ({ ok: true, table: table() }),
		invalidate: () => {},
		personalDir: s.dir,
		homeDir: s.home,
		sessions,
		sessionId: () => "s1",
		inactive: () => undefined,
		taskConfigDecides: () => false,
		probe: () => undefined,
	});
	const st = m.open("s1");
	assert.deepEqual(m.restorePc(st, "backend"), { ok: false, error: "bad-json" });
	assert.equal(sessions.has("backend"), true);
	assert.equal(fs.readFileSync(s.file, "utf8"), "{ broken");

	// 2) unknown-model is unregistered unless account detail reports login/subscription failure
	const t = table();
	const rows = describeRoles(t, {
		probe: (ref) =>
			ref === "openai/sol"
				? "unknown-model"
				: ref === "google/neon"
					? "unknown-model (no usable account: g2 no-login)"
					: undefined,
	});
	const be = rows.find((r) => r.role === "backend");
	assert.deepEqual(be.limits.map((l) => `${l.id}:${l.kind}`), [`${SOL}:unregistered`, `${NEON}:login`]);

	// 3) verifier only allows anthropic/openai/google models
	t.models["model-ds"] = { label: "DS", company: "deepseek", cli: "pi", pi: { ref: "commandcode/ds", canEdit: true } };
	assert.equal(allowedModels(t, "verifier").includes("model-ds"), false);
	assert.equal(checkPlacement(t, "verifier", P(["model-ds"], ["model-ds"], [])), "model-not-allowed");

	// 4) held reclaim lock stops a second writer from unlinking a stale lock
	const s2 = setup({ roles: {} });
	fs.writeFileSync(`${s2.file}.lock`, "");
	const old = new Date(Date.now() - 3600_000);
	fs.utimesSync(`${s2.file}.lock`, old, old);
	fs.writeFileSync(`${s2.file}.lock.reclaim`, "");
	assert.deepEqual(savePersonal(readPersonal(s2.dir, s2.home).snap, edit("backend", intended), () => true), { ok: false, error: "busy" });
	assert.equal(fs.existsSync(`${s2.file}.lock`), true, "stale lock stays untouched while another writer reclaims");
});

const mapping = (s, sessions = new SessionPlacements(), over = {}) =>
	createMapping({
		loadBase: () => ({ ok: true, table: table() }),
		shipped: () => ({ ok: true, table: table() }),
		invalidate: () => {},
		personalDir: s.dir,
		homeDir: s.home,
		sessions,
		sessionId: () => "s1",
		inactive: () => undefined,
		taskConfigDecides: () => false,
		probe: () => undefined,
		...over,
	});
const keep = { roles: { backend: { hard: [SONNET], other: [SONNET], rotationOrder: [] } } };

test("PR147 #8: a reviewer edit takes upper models only, never Sonnet or Sol", () => {
	const t = table();
	const lastResort = "deepseek-v4.1-flash-fast";
	t.models[lastResort] = m("DeepSeek", "deepseek", "pi");
	assert.deepEqual(allowedModels(t, "reviewer").sort(), [ASTRA, NEON, OPUS].sort());
	assert.equal(checkPlacement(t, "reviewer", P([lastResort], [lastResort], [])), "model-not-allowed");
	assert.equal(checkPlacement(t, "reviewer", P([OPUS, SONNET], [OPUS, SONNET], [])), "model-not-allowed");
	assert.equal(checkPlacement(t, "reviewer", P([OPUS, SOL], [OPUS, SOL], [[OPUS, 1], [SOL, 1]])), "model-not-allowed");
	assert.equal(checkPlacement(t, "reviewer", P([OPUS, NEON], [OPUS, NEON], [[OPUS, 1], [NEON, 1]])), undefined, "positive control");
});

test("PR147 #10: the screen and the conflict check come from the same personal snapshot", () => {
	const s = setup(keep);
	// loadBase stands for an earlier read of the file (before it changed): the opened state must follow the snapshot it keeps for saving
	const st = mapping(s).open("s1");
	assert.deepEqual(placementOf(st.base, "backend"), P([SONNET], [SONNET], []));
	assert.equal(st.rows.find((r) => r.role === "backend").source, "pc");
	assert.equal(st.snap.sha, sha(s.file));
	assert.deepEqual(placementOf(table(), "backend"), P([SOL, NEON, SONNET], [SOL, NEON, SONNET], [[SOL, 1], [NEON, 1]]), "the default is another placement");
});

test("PR147 #11: a save or restore whose merged table the router cannot read is refused and leaves the file", () => {
	const bad = { models: [], roles: {} };
	const s = setup(bad);
	const before = fs.readFileSync(s.file, "utf8");
	const mp = mapping(s);
	assert.deepEqual(mp.savePc(mp.open("s1"), "backend", intended), { ok: false, error: "verify-failed" });
	assert.equal(fs.readFileSync(s.file, "utf8"), before);
	const s2 = setup({ ...bad, roles: keep.roles });
	const before2 = fs.readFileSync(s2.file, "utf8");
	const mp2 = mapping(s2);
	assert.deepEqual(mp2.restorePc(mp2.open("s1"), "backend"), { ok: false, error: "verify-failed" });
	assert.equal(fs.readFileSync(s2.file, "utf8"), before2);
	// positive control: a readable personal file saves
	const s3 = setup({ roles: {} });
	const mp3 = mapping(s3);
	assert.deepEqual(mp3.savePc(mp3.open("s1"), "backend", intended), { ok: true });
});

test("PR147 #12: a restore or unchanged save that writes nothing still reports a file changed since it was shown", () => {
	const other = JSON.stringify(keep);
	const s = setup({ roles: {} });
	const mp = mapping(s);
	assert.deepEqual(mp.restorePc(mp.open("s1"), "backend"), { ok: true, unchanged: true }, "positive control: nothing changed");
	const st = mp.open("s1");
	fs.writeFileSync(s.file, other);
	assert.deepEqual(mp.restorePc(st, "backend"), { ok: false, error: "conflict" });
	assert.deepEqual(mp.savePc(st, "backend", placementOf(st.base, "backend")), { ok: false, error: "conflict" });
	assert.equal(fs.readFileSync(s.file, "utf8"), other);

	// a session-only change is not dropped on a stale screen either
	const s2 = setup({ roles: {} });
	const sessions = new SessionPlacements();
	sessions.set("s1", "backend", P([SONNET], [SONNET], []));
	const mp2 = mapping(s2, sessions);
	const st2 = mp2.open("s1");
	fs.writeFileSync(s2.file, other);
	assert.deepEqual(mp2.releaseSession(st2, "backend"), { ok: false, error: "conflict" });
	assert.equal(sessions.has("backend"), true, "release cannot reveal a different personal placement than the one shown");
	assert.deepEqual(mp2.saveSession(st2, "backend", placementOf(st2.base, "backend")), { ok: false, error: "conflict" });
	assert.equal(sessions.has("backend"), true, "reverting a session draft to the displayed base cannot silently release it either");
	assert.deepEqual(mp2.restorePc(st2, "backend"), { ok: false, error: "conflict" });
	assert.equal(sessions.has("backend"), true);
	assert.deepEqual(mp2.restorePc(mp2.open("s1"), "backend"), { ok: true }, "positive control: shown again, the session change is released");
});
