// Memory auto-tidy tests: the run gate, parent-side proposal validation,
// the tidier orchestration with fake deps, and the archive store contract.
// Fakes only, except the last test which uses a temp memory repo.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
	applyBatch,
	applyWrite,
	ensureRepo,
	fileHashes,
	listNotes,
	memoryHome,
	readNote,
	readRules,
	relPath,
	searchNotes,
	serializeRules,
	statNotes,
} from "../extensions/xiegent-memory/store.ts";
import { autoApplyBatch } from "../extensions/xiegent-memory/index.ts";
import { createTidier, shouldRunTidy, validateTidyProposals } from "../extensions/xiegent-memory/tidy.ts";
import { buildTidyPrompt, parseTidyProposals } from "../extensions/xiegent-memory/tidy-run.ts";
import { tmpDir } from "./tmp.mjs";

const NOW = Date.parse("2026-10-27T00:00:00.000Z");
const DAY = 86400000;
const CFG = { enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 };
const OFF = { ...CFG, enabled: false };

function gateInput(overrides = {}) {
	return {
		rulesBytes: [100, 100],
		noteCounts: [2, 3],
		totalNotes: 5,
		lastTidyMs: NOW - 2 * DAY,
		nowMs: NOW,
		...overrides,
	};
}

test("shouldRunTidy: rules over 12800 bytes in any scope fire the gate", () => {
	assert.equal(shouldRunTidy(gateInput({ rulesBytes: [14000, 100] }), CFG), true);
	assert.equal(shouldRunTidy(gateInput({ rulesBytes: [100, 12801] }), CFG), true);
	assert.equal(shouldRunTidy(gateInput({ rulesBytes: [12800, 12800] }), CFG), false);
});

test("shouldRunTidy: more than 30 notes in any scope fire the gate", () => {
	assert.equal(shouldRunTidy(gateInput({ noteCounts: [31, 0], totalNotes: 31 }), CFG), true);
	assert.equal(shouldRunTidy(gateInput({ noteCounts: [30, 30], totalNotes: 15 }), CFG), false);
});

test("shouldRunTidy: a week of quiet with enough notes or rules fires the gate", () => {
	assert.equal(shouldRunTidy(gateInput({ lastTidyMs: null, totalNotes: 16 }), CFG), true);
	assert.equal(shouldRunTidy(gateInput({ lastTidyMs: NOW - 8 * DAY, totalNotes: 16 }), CFG), true);
	assert.equal(shouldRunTidy(gateInput({ rulesBytes: [8001, 0], totalNotes: 5, lastTidyMs: null }), CFG), true);
	assert.equal(shouldRunTidy(gateInput({ rulesBytes: [8000, 0], totalNotes: 5, lastTidyMs: null }), CFG), false);
});

test("shouldRunTidy: a fresh week of quiet fires nothing", () => {
	assert.equal(shouldRunTidy(gateInput({ totalNotes: 100, rulesBytes: [10000, 10000] }), CFG), false);
});

test("shouldRunTidy: inside the cooldown even a firing gate stays off", () => {
	assert.equal(shouldRunTidy(gateInput({ rulesBytes: [14000, 100], lastTidyMs: NOW - 3600000 }), CFG), false);
});

test("shouldRunTidy: disabled fires nothing; quiet stays off", () => {
	assert.equal(shouldRunTidy(gateInput({ rulesBytes: [14000, 100], lastTidyMs: null }), OFF), false);
	assert.equal(shouldRunTidy(gateInput(), CFG), false);
});

const rulesTextByScope = (globalAll) =>
	new Map([
		["global", serializeRules({ description: "", all: [...globalAll], coding: [], review: [] })],
		["project", serializeRules({ description: "", all: [], coding: [], review: [] })],
	]);

test("validateTidyProposals: more archives than the cap are rejected", () => {
	const proposals = [0, 1, 2, 3].map((i) => ({
		scope: "global",
		target: `notes/old-${i}.md`,
		action: "archive",
		reason: "stale",
	}));
	const v = validateTidyProposals(proposals, { rulesTextByScope: rulesTextByScope([]) }, CFG);
	assert.equal(v.ok, false);
	assert.match(v.error, /too many archives \(4 > 3\)/);
});

test("validateTidyProposals: rule removals over 25% of the scope are rejected", () => {
	const proposals = [
		{ scope: "global", target: "rules:all", action: "remove", old: "- drop one", reason: "dupe" },
		{ scope: "global", target: "rules:all", action: "remove", old: "- drop two", reason: "dupe" },
	];
	const v = validateTidyProposals(proposals, { rulesTextByScope: rulesTextByScope(["keep a", "drop one", "drop two", "keep b"]) }, CFG);
	assert.equal(v.ok, false);
	assert.match(v.error, /removes too many global rules \(2\/4\)/);
});

test("validateTidyProposals: rules that would grow after simulation are rejected", () => {
	const proposals = [{ scope: "global", target: "rules:all", action: "add", text: "brand new line", reason: "missing" }];
	const v = validateTidyProposals(proposals, { rulesTextByScope: rulesTextByScope(["a"]) }, CFG);
	assert.equal(v.ok, false);
	assert.match(v.error, /would grow; tidy must shrink or hold/);
});

test("validateTidyProposals: more than 12 proposals are rejected", () => {
	const proposals = Array.from({ length: 13 }, (_, i) => ({
		scope: "global",
		target: `notes/n-${i}.md`,
		action: "archive",
		reason: "stale",
	}));
	const v = validateTidyProposals(proposals, { rulesTextByScope: rulesTextByScope([]) }, { ...CFG, maxArchivePerRun: 20 });
	assert.equal(v.ok, false);
	assert.match(v.error, /too many proposals \(13 > 12\)/);
});

test("validateTidyProposals: one archive plus a shrinking replace pass", () => {
	const proposals = [
		{ scope: "global", target: "notes/old.md", action: "archive", reason: "past deadline" },
		{ scope: "global", target: "rules:all", action: "replace", old: "aaa bbb", text: "a", reason: "merge" },
	];
	const v = validateTidyProposals(proposals, { rulesTextByScope: rulesTextByScope(["aaa bbb", "ccc"]) }, CFG);
	assert.deepEqual(v, { ok: true });
});

// --- An `old` mismatch says how often it was found, now and before the batch, so a log line alone tells the cause.

test("validateTidyProposals: an old the rules do not contain reports found 0", () => {
	const proposals = [{ scope: "global", target: "rules:all", action: "replace", old: "not there", text: "x", reason: "merge" }];
	const v = validateTidyProposals(proposals, { rulesTextByScope: rulesTextByScope(["aaa bbb", "ccc"]) }, CFG);
	assert.equal(v.ok, false);
	assert.equal(v.error, 'tidy: proposal 0: "old" must occur exactly once (found 0, 0 before this batch)');
});

test("validateTidyProposals: an old that occurs twice reports found 2", () => {
	const proposals = [{ scope: "global", target: "rules:all", action: "replace", old: "zzq", text: "x", reason: "merge" }];
	const v = validateTidyProposals(proposals, { rulesTextByScope: rulesTextByScope(["zzq one", "zzq two"]) }, CFG);
	assert.equal(v.ok, false);
	assert.equal(v.error, 'tidy: proposal 0: "old" must occur exactly once (found 2, 2 before this batch)');
});

test("validateTidyProposals: an old an earlier proposal of the batch already rewrote reports 1 before this batch", () => {
	const proposals = [
		{ scope: "global", target: "rules:all", action: "replace", old: "aaa bbb", text: "a", reason: "merge" },
		{ scope: "global", target: "rules:all", action: "replace", old: "aaa bbb", text: "b", reason: "merge again" },
	];
	const v = validateTidyProposals(proposals, { rulesTextByScope: rulesTextByScope(["aaa bbb", "ccc"]) }, CFG);
	assert.equal(v.ok, false);
	assert.equal(v.error, 'tidy: proposal 1: "old" must occur exactly once (found 0, 1 before this batch)');
});

test("validateTidyProposals: a replace condensing four rule lines into one exceeds the removal ratio", () => {
	const proposals = [
		{
			scope: "global",
			target: "rules:all",
			action: "replace",
			old: "- alpha one\n- alpha two\n- alpha three\n- alpha four",
			text: "- alpha merged",
			reason: "merge dupes",
		},
	];
	const before = { rulesTextByScope: rulesTextByScope(["alpha one", "alpha two", "alpha three", "alpha four"]) };
	const v = validateTidyProposals(proposals, before, CFG);
	assert.equal(v.ok, false);
	assert.match(v.error, /removes too many global rules \(3\/4\)/);
});

test("validateTidyProposals: a replace smuggling in non-bullet prose is rejected as growth", () => {
	const prose = "A long prose explanation that is not a bullet item and only makes the file longer without adding any rule";
	const proposals = [
		{ scope: "global", target: "rules:all", action: "replace", old: "- a", text: `- a\n${prose}`, reason: "clarify" },
	];
	const v = validateTidyProposals(proposals, { rulesTextByScope: rulesTextByScope(["a"]) }, CFG);
	assert.equal(v.ok, false);
	assert.match(v.error, /would grow/);
});

test("validateTidyProposals: replacing a Korean rule with a more-chars but fewer-UTF8-bytes English rule passes", () => {
	const ko = "한글 열글자 규칙입니다"; // 12 chars, 32 UTF-8 bytes
	const en = "short rule of twenty chars"; // 26 chars, 26 UTF-8 bytes
	assert.ok(en.length > ko.length);
	assert.ok(Buffer.byteLength(en, "utf8") < Buffer.byteLength(ko, "utf8"));
	const pass = validateTidyProposals(
		[{ scope: "global", target: "rules:all", action: "replace", old: `- ${ko}`, text: `- ${en}`, reason: "shorter bytes" }],
		{ rulesTextByScope: rulesTextByScope([ko]) },
		CFG,
	);
	assert.deepEqual(pass, { ok: true });
	const grow = validateTidyProposals(
		[{ scope: "global", target: "rules:all", action: "replace", old: `- ${en}`, text: `- ${ko}`, reason: "more bytes" }],
		{ rulesTextByScope: rulesTextByScope([en]) },
		CFG,
	);
	assert.equal(grow.ok, false);
	assert.match(grow.error, /would grow/);
});

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

async function waitFor(fn, timeout = 2000) {
	const t0 = Date.now();
	for (;;) {
		if (fn()) return;
		if (Date.now() - t0 > timeout) throw new Error("waitFor timed out");
		await new Promise((r) => setTimeout(r, 5));
	}
}

function makeTidyFake(overrides = {}) {
	const calls = {
		run: [],
		parse: [],
		readRules: [],
		statNotes: [],
		applyBatch: [],
		notify: [],
		appendLog: [],
		writeLastTidy: [],
		hashes: [],
		readRecallLog: [],
		mask: [],
	};
	const fake = {
		calls,
		home: overrides.home ?? "/tmp/tidy-home",
		mask: (t) => {
			calls.mask.push(t);
			return overrides.mask ? overrides.mask(t) : t;
		},
		readRules: (scope) => {
			calls.readRules.push(scope);
			return overrides.readRules ? overrides.readRules(scope) : "";
		},
		statNotes: (scope) => {
			calls.statNotes.push(scope);
			return overrides.statNotes ? overrides.statNotes(scope) : [];
		},
		readNote: () => {
			throw new Error("no such note");
		},
		readRecallLog: () => {
			calls.readRecallLog.push(1);
			return "";
		},
		run: async (prompt, signal) => {
			calls.run.push({ prompt, signal });
			if (overrides.run) return overrides.run(prompt, signal);
			return "[]";
		},
		parse: (text) => {
			calls.parse.push(text);
			if (overrides.parse) return overrides.parse(text);
			return [];
		},
		relPath: (scope, target) => `${scope}/${target}`,
		hashes: (rels) => {
			calls.hashes.push([...rels]);
			return {};
		},
		applyBatch: async (items, expect, message) => {
			calls.applyBatch.push({ items, expect, message });
			if (overrides.applyBatch) return overrides.applyBatch(items, expect, message);
			return { commit: "abc", files: ["x"] };
		},
		notify: (line) => {
			calls.notify.push(line);
		},
		readLastTidy: () => (overrides.readLastTidy !== undefined ? overrides.readLastTidy : null),
		writeLastTidy: (ms) => {
			calls.writeLastTidy.push(ms);
		},
		appendLog: (line) => {
			calls.appendLog.push(line);
		},
	};
	return fake;
}

const firingRules = (scope) =>
	scope === "global" ? serializeRules({ description: "", all: ["x".repeat(14000)], coding: [], review: [] }) : "";
const archiveJson = JSON.stringify([{ scope: "global", target: "notes/x.md", action: "archive", reason: "stale" }]);

test("createTidier: a firing gate runs the model, applies one batch, records lastTidy, and notifies", async () => {
	const fake = makeTidyFake({ readRules: firingRules, parse: (t) => parseTidyProposals(t), run: async () => archiveJson });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("gate");
	assert.equal(fake.calls.run.length, 1);
	assert.equal(fake.calls.applyBatch.length, 1);
	assert.equal(fake.calls.applyBatch[0].message, "tidy: 1 changes");
	assert.deepEqual(fake.calls.writeLastTidy, [NOW]);
	assert.equal(fake.calls.notify.length, 1);
	assert.match(fake.calls.notify[0], /memory tidy: archived 1 notes, merged 0 rules/);
	assert.match(fake.calls.notify[0], new RegExp(`git -C ${fake.home} revert HEAD`));
	assert.equal(fake.calls.appendLog.length, 1);
	assert.equal(JSON.parse(fake.calls.appendLog[0]).applied, 1);
});

test("createTidier: a second trigger while running is ignored; a manual run then says already running", async () => {
	const gate = deferred();
	const fake = makeTidyFake({ readRules: firingRules, run: () => gate.promise });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	t.maybeRun("first");
	await waitFor(() => fake.calls.run.length === 1);
	t.maybeRun("second");
	await t.runNow();
	assert.equal(fake.calls.run.length, 1);
	assert.deepEqual(fake.calls.notify, ["memory tidy: already running"]);
	gate.resolve("[]");
	await waitFor(() => fake.calls.notify.length === 2);
	assert.equal(fake.calls.notify[1], "memory tidy: nothing new");
	assert.equal(fake.calls.applyBatch.length, 0);
});

test("createTidier: a 5,000-character failure message is capped at 300 chars in the notify line", async () => {
	const fake = makeTidyFake({ readRules: firingRules, run: async () => Promise.reject(new Error("e".repeat(5000))) });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("gate");
	assert.deepEqual(fake.calls.notify, [`memory tidy failed: ${"e".repeat(300)}…`]);
});

test("createTidier: a short failure message reaches the notify line unchanged", async () => {
	const fake = makeTidyFake({ readRules: firingRules, run: async () => Promise.reject(new Error("boom")) });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("gate");
	assert.deepEqual(fake.calls.notify, ["memory tidy failed: boom"]);
});

test("createTidier: a failing gate read is capped at 300 chars too", async () => {
	let first = true;
	const fake = makeTidyFake({
		readRules: () => {
			if (first) {
				first = false;
				throw new Error("g".repeat(5000));
			}
			return "";
		},
	});
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("gate");
	assert.deepEqual(fake.calls.notify, [`memory tidy failed: ${"g".repeat(300)}…`]);
});

test("createTidier: a failing model still records lastTidy, notifies once, and throws nothing", async () => {
	const fake = makeTidyFake({ readRules: firingRules, run: async () => Promise.reject(new Error("boom")) });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("gate");
	assert.deepEqual(fake.calls.notify, ["memory tidy failed: boom"]);
	assert.equal(fake.calls.applyBatch.length, 0);
	// The run reached the model, so the cooldown records it even though the model failed.
	assert.deepEqual(fake.calls.writeLastTidy, [NOW]);
});

test("createTidier: a stale batch is not applied but lastTidy is still recorded", async () => {
	const fake = makeTidyFake({
		readRules: firingRules,
		parse: (t) => parseTidyProposals(t),
		run: async () => archiveJson,
		applyBatch: async () => {
			throw new Error("xiegent-memory: stale memory snapshot; global/rules.md changed since hashing, refusing batch");
		},
	});
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("gate");
	assert.equal(fake.calls.notify.length, 1);
	assert.match(fake.calls.notify[0], /memory tidy failed: .*stale/);
	// The model ran, so the automatic-run cooldown records the attempt even though nothing was applied.
	assert.deepEqual(fake.calls.writeLastTidy, [NOW]);
	assert.ok(fake.calls.appendLog.some((l) => JSON.parse(l).error?.includes("stale")));
});

test("createTidier: an empty model result still records lastTidy and notifies nothing new", async () => {
	const fake = makeTidyFake({ readRules: firingRules, parse: (t) => parseTidyProposals(t), run: async () => "[]" });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("gate");
	assert.equal(fake.calls.run.length, 1);
	assert.equal(fake.calls.applyBatch.length, 0);
	assert.deepEqual(fake.calls.writeLastTidy, [NOW]);
	assert.deepEqual(fake.calls.notify, ["memory tidy: nothing new"]);
});

test("createTidier: note bodies are dropped so the model prompt fits maxInputBytes", async () => {
	const bigBody = "B".repeat(5000);
	let seen = "";
	const fake = makeTidyFake({
		readRules: () => "- small rule",
		statNotes: (scope) => (scope === "global" ? [{ name: "big.md", description: "big note", bytes: 5000, mtimeMs: NOW }] : []),
		readNote: () => bigBody,
		run: async (prompt) => {
			seen = prompt;
			return "[]";
		},
		parse: (t) => parseTidyProposals(t),
	});
	const t = createTidier(fake, { config: CFG, maxInputBytes: 6000, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 1);
	assert.ok(Buffer.byteLength(seen, "utf8") <= 6000, `prompt is ${Buffer.byteLength(seen, "utf8")} bytes`);
	assert.doesNotMatch(seen, /BBBB/);
	assert.deepEqual(fake.calls.writeLastTidy, [NOW]);
});

test("createTidier: rules alone over maxInputBytes give up without running the model", async () => {
	const fake = makeTidyFake({ readRules: () => "x".repeat(5000) });
	const t = createTidier(fake, { config: CFG, maxInputBytes: 2000, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 0);
	assert.deepEqual(fake.calls.writeLastTidy, []);
	assert.equal(fake.calls.notify.length, 1);
	assert.match(fake.calls.notify[0], /giving up/);
});

// ---------------------------------------------------------------- R5: tidy may not touch protected rules lines
const PROTECTED = "- 한국어로 답한다 (2026-11-09 사용자 지시).";

/** A temp memory repo holding rules [P, a, b, c] in global/rules:all. */
async function tidyHome() {
	const home = freshHome();
	const cwd = freshWork();
	await applyBatch(
		home,
		[PROTECTED, "- a", "- b", "- c"].map((text) => ({ scope: "global", target: "rules:all", action: "add", text, cwd })),
	);
	return { home, cwd };
}

/** createTidier wired to the real store through autoApplyBatch, with a fixed model answer; returns the notice lines. */
async function runStoreTidier(home, cwd, proposals) {
	const notices = [];
	const t = createTidier(
		{
			home,
			mask: (t) => t,
			readRules: (scope) => readRules(home, scope, cwd),
			statNotes: (scope) => statNotes(home, scope, cwd),
			readNote: (scope, name) => readNote(home, scope, cwd, name),
			readRecallLog: () => "",
			run: async () => JSON.stringify(proposals),
			parse: (t) => parseTidyProposals(t),
			relPath: (scope, target) => relPath(scope, target, cwd),
			hashes: (rels) => fileHashes(home, rels),
			applyBatch: (items, expect, message) =>
				autoApplyBatch(
					home,
					items.map((p) => ({ scope: p.scope, target: p.target, action: p.action, text: p.text, old: p.old, cwd })),
					{ expect, message },
				),
			notify: (line) => {
				notices.push(line);
			},
			readLastTidy: () => null,
			writeLastTidy: () => {},
			appendLog: () => {},
		},
		{ config: CFG, now: () => NOW },
	);
	await t.runNow();
	return notices;
}

test("R5: buildTidyPrompt tells the child never to replace or remove a rules line marked as a user instruction", () => {
	const prompt = buildTidyPrompt({ rules: [{ scope: "global", text: "## all\n- x" }], notes: [] });
	assert.ok(
		prompt.includes("never replace or remove a rules line that contains 사용자 지시 or 사용자 결정: a batch with such a proposal is rejected whole"),
	);
	// Existing instructions stay unchanged.
	assert.ok(prompt.includes("- overlapping rules merge into one line (UPDATE via replace)"));
	assert.ok(prompt.includes("- a rule with long details moves to a note and the rule line becomes a short pointer (replace the rule, add the note)"));
	assert.ok(prompt.includes("notes are NEVER deleted: use action archive with target notes/<name>.md, never remove"));
	assert.ok(prompt.includes("Now output ONLY the JSON array of proposals. No headings, no prose before or after."));
});

test("R5: tidy that merges the protected line away and removes plain lines is refused whole", async () => {
	const { home, cwd } = await tidyHome();
	const before = readRules(home, "global", cwd);
	const notices = await runStoreTidier(home, cwd, [
		{ scope: "global", target: "rules:all", action: "replace", old: PROTECTED, text: "- x\n- y\n- z", reason: "merge" },
		{ scope: "global", target: "rules:all", action: "remove", old: "- a", reason: "merge" },
		{ scope: "global", target: "rules:all", action: "remove", old: "- b", reason: "merge" },
	]);
	assert.equal(readRules(home, "global", cwd), before);
	assert.equal(notices.length, 1);
	assert.match(notices[0], /^memory tidy failed: /);
	assert.match(notices[0], /protected rules line/);
	assert.doesNotMatch(notices[0], /merged|revert HEAD/);
});

test("R5: tidy that shortens the protected line is refused whole", async () => {
	const { home, cwd } = await tidyHome();
	const before = readRules(home, "global", cwd);
	const notices = await runStoreTidier(home, cwd, [
		{ scope: "global", target: "rules:all", action: "replace", old: PROTECTED, text: "- 짧게.", reason: "shorten" },
		{ scope: "global", target: "rules:all", action: "add", text: "- 더한 줄.", reason: "pointer" },
	]);
	assert.equal(readRules(home, "global", cwd), before);
	assert.equal(notices.length, 1);
	assert.match(notices[0], /^memory tidy failed: /);
	assert.doesNotMatch(notices[0], /merged|revert HEAD/);
});

test("R5: a single proposal removing the protected line fails without a merged or revert hint", async () => {
	const { home, cwd } = await tidyHome();
	const before = readRules(home, "global", cwd);
	const notices = await runStoreTidier(home, cwd, [{ scope: "global", target: "rules:all", action: "remove", old: PROTECTED, reason: "stale" }]);
	assert.equal(readRules(home, "global", cwd), before);
	assert.equal(notices.length, 1);
	assert.match(notices[0], /^memory tidy failed: /);
	assert.match(notices[0], /protected rules line/);
	assert.doesNotMatch(notices[0], /merged|revert HEAD/);
});

test("tidy removes a resolved normal rule but rejects removing a resolved protected rule", async () => {
	const resolved = "- 임시 우회책을 적용한다 [해결: PR #1].";
	const protectedResolved = "- 한국어로 답한다 (2026-11-09 사용자 지시) [해결].";
	const setup = async () => {
		const home = freshHome();
		const cwd = freshWork();
		await applyBatch(
			home,
			[resolved, protectedResolved, "- keep a", "- keep b", "- keep c", "- keep d"].map((text) => ({
				scope: "global",
				target: "rules:all",
				action: "add",
				text,
				cwd,
			})),
		);
		return { home, cwd };
	};

	{
		const { home, cwd } = await setup();
		const notices = await runStoreTidier(home, cwd, [
			{
				scope: "global",
				target: "rules:all",
				action: "remove",
				old: resolved,
				reason: "rule line bears [해결: PR #1]",
			},
		]);
		assert.equal(readRules(home, "global", cwd).includes(resolved), false);
		assert.equal(notices.length, 1);
		assert.doesNotMatch(notices[0], /^memory tidy failed: /);
	}

	{
		const { home, cwd } = await setup();
		const before = readRules(home, "global", cwd);
		const notices = await runStoreTidier(home, cwd, [
			{
				scope: "global",
				target: "rules:all",
				action: "remove",
				old: protectedResolved,
				reason: "rule line bears [해결]",
			},
		]);
		assert.equal(readRules(home, "global", cwd), before);
		assert.equal(notices.length, 1);
		assert.match(notices[0], /^memory tidy failed: /);
		assert.match(notices[0], /protected rules line/);
	}
});

function git(home, ...args) {
	return execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
		{ cwd: home, encoding: "utf8" },
	).trim();
}
const logCount = (home) => Number(git(home, "rev-list", "--count", "HEAD"));

function freshHome() {
	const d = tmpDir("xmem-tidy-home-");
	process.env.XIEGENT_MEMORY_HOME = d;
	ensureRepo(memoryHome());
	return memoryHome();
}
const freshWork = () => tmpDir("xmem-tidy-work-");

test("store archive: bytes-identical move to notes/archive, hidden from lists and search, one commit", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "global", target: "notes/old.md", action: "add", text: "Old note\ndetails here", cwd });
	assert.equal(searchNotes(home, "details", cwd).length, 1);
	const before = fs.readFileSync(path.join(home, "global", "notes", "old.md"), "utf8");
	const n0 = logCount(home);
	const res = await applyBatch(
		home,
		[{ scope: "global", target: "notes/old.md", action: "archive", cwd }],
		{ message: "tidy: 1 changes" },
	);
	assert.match(res.commit, /^[0-9a-f]{40}$/);
	assert.equal(logCount(home), n0 + 1);
	assert.equal(git(home, "log", "-1", "--format=%s"), "tidy: 1 changes");
	assert.equal(fs.existsSync(path.join(home, "global", "notes", "old.md")), false);
	assert.equal(fs.readFileSync(path.join(home, "global", "notes", "archive", "old.md"), "utf8"), before);
	assert.ok(!listNotes(home, "global", cwd).some((n) => n.name === "old.md"));
	assert.equal(searchNotes(home, "details", cwd).length, 0);
	assert.equal(git(home, "status", "--porcelain"), "");
});

test("validateTidyProposals: replace+add on header-less raw rules is rejected as growth", () => {
	// Port of /tmp/repro-review.test.mjs repro4 (validator half): the raw file
	// has no frontmatter, so the add re-serializes with a header and the real
	// file would grow even though the replace shrinks it.
	const raw = "## all\n- abcdefghij\n- b\n- c\n- d\n## coding\n\n## review\n";
	const proposals = [
		{ scope: "global", target: "rules:all", action: "replace", old: "abcdefghij", text: "a", reason: "shrink" },
		{ scope: "global", target: "rules:all", action: "add", text: "z", reason: "new rule" },
	];
	const v = validateTidyProposals(
		proposals,
		{ rulesTextByScope: new Map([["global", raw], ["project", ""]]) },
		CFG,
	);
	assert.equal(v.ok, false);
	assert.match(v.error, /would grow/);
});

test("createTidier: first and retry prompts both stay within maxInputBytes", async () => {
	// Port of repro3: rules text sized so the built prompt lands just under
	// the cap; whatever reaches the model (first try, retry) must fit.
	const prompts = [];
	const fake = makeTidyFake({
		readRules: () => `---\ndescription: x\n---\n## all\n${"- rule\n".repeat(4490)}`,
		run: async (prompt) => {
			prompts.push(prompt);
			return "not json at all";
		},
		parse: (t) => parseTidyProposals(t),
	});
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.runNow();
	assert.ok(prompts.length >= 1);
	for (const p of prompts) {
		assert.ok(Buffer.byteLength(p, "utf8") <= 65536, `prompt is ${Buffer.byteLength(p, "utf8")} bytes, over the 65536 cap`);
	}
});

test("createTidier: running is true mid-run and whenIdle settles after it, at once when idle", async () => {
	const gate = deferred();
	const fake = makeTidyFake({ readRules: firingRules, run: () => gate.promise });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	// Idle: whenIdle resolves at once.
	await t.whenIdle();
	assert.equal(t.running, false);
	const run = t.runNow();
	await waitFor(() => fake.calls.run.length === 1);
	assert.equal(t.running, true);
	let idle = false;
	const idleP = t.whenIdle().then(() => {
		idle = true;
	});
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(idle, false);
	gate.resolve("[]");
	await run;
	await idleP;
	assert.equal(idle, true);
	assert.equal(t.running, false);
});

// A repeating automatic failure line must not be shown again on every trigger.
const tidyFailureLines = (fake) => fake.calls.notify.filter((l) => l.startsWith("memory tidy failed:"));

test("createTidier: a repeating automatic failure notifies once", async () => {
	const fake = makeTidyFake({ readRules: firingRules, run: async () => Promise.reject(new Error("boom")) });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("first");
	await t.maybeRun("second");
	assert.equal(fake.calls.run.length, 2);
	assert.deepEqual(fake.calls.notify, ["memory tidy failed: boom"]);
});

test("createTidier: automatic failures with different messages each notify", async () => {
	const errors = ["A", "B"];
	const fake = makeTidyFake({
		readRules: firingRules,
		run: async () => {
			throw new Error(errors.shift() ?? "?");
		},
	});
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("first");
	await t.maybeRun("second");
	assert.deepEqual(tidyFailureLines(fake), ["memory tidy failed: A", "memory tidy failed: B"]);
});

test("createTidier: a successful run in between makes the same automatic failure notify again", async () => {
	let n = 0;
	const fake = makeTidyFake({
		readRules: firingRules,
		run: async () => {
			n += 1;
			if (n === 2) return "[]";
			throw new Error("A");
		},
	});
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("first");
	await t.maybeRun("second");
	assert.equal(fake.calls.notify[1], "memory tidy: nothing new");
	await t.maybeRun("third");
	assert.deepEqual(tidyFailureLines(fake), ["memory tidy failed: A", "memory tidy failed: A"]);
});

test("createTidier: a manual run always notifies the failure line, even when it repeats", async () => {
	const fake = makeTidyFake({ readRules: firingRules, run: async () => Promise.reject(new Error("A")) });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("first");
	await t.runNow();
	assert.deepEqual(tidyFailureLines(fake), ["memory tidy failed: A", "memory tidy failed: A"]);
});

// --- The tidy log's error text is masked and turned into one capped line.

const loggedTidy = (fake) => fake.calls.appendLog.map((l) => JSON.parse(l));

// Masking comes before the cut: the token starts at index 296, inside the 300 cap.
const secretMask = (t) => t.replaceAll("SECRETVALUE", "[masked]");

test("createTidier log: a failing run logs a masked, single-line error", async () => {
	const fake = makeTidyFake({
		readRules: firingRules,
		run: async () => Promise.reject(new Error(`${"a\nb\u0000c\td"} SECRETVALUE`)),
		mask: secretMask,
	});
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("gate");
	assert.equal(fake.calls.appendLog.length, 1);
	const raw = fake.calls.appendLog[0];
	assert.equal(raw.split("\n").length, 1);
	assert.equal(/[\u0000-\u001F\u007F]/.test(raw), false, raw);
	// The notify line is unchanged: still the raw (uncollapsed) short error.
	assert.deepEqual(fake.calls.notify, ["memory tidy failed: a\nb\u0000c\td SECRETVALUE"]);
	const e = loggedTidy(fake)[0];
	assert.equal(e.trigger, "gate");
	assert.deepEqual(e.proposals, []);
	assert.equal(e.applied, 0);
	assert.equal(e.error, "a b c d [masked]");
});

test("createTidier log: an error straddling the 300-char cut leaks no secret prefix", async () => {
	const message = `${"x".repeat(296)}SECRETVALUE${"y".repeat(300)}`;
	const fake = makeTidyFake({ readRules: firingRules, run: async () => Promise.reject(new Error(message)), mask: secretMask });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("gate");
	const e = loggedTidy(fake)[0];
	assert.equal(e.error.includes("SECRET"), false, e.error);
	assert.ok(e.error.startsWith(`${"x".repeat(296)}[ma`), e.error);
	assert.ok(e.error.length <= 301, `logged error is ${e.error.length} chars`);
});

test("createTidier log: a gate-check failure writes one line with error and trigger", async () => {
	const fake = makeTidyFake({
		readRules: () => {
			throw new Error(`gate broke\nSECRETVALUE`);
		},
		mask: secretMask,
	});
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.maybeRun("gate");
	assert.deepEqual(fake.calls.notify, ["memory tidy failed: gate broke\nSECRETVALUE"]);
	assert.equal(fake.calls.appendLog.length, 1);
	assert.deepEqual(loggedTidy(fake)[0], {
		t: new Date(NOW).toISOString(),
		trigger: "gate",
		proposals: [],
		applied: 0,
		error: "gate broke [masked]",
	});
});

// --- A logged proposal reason is masked whole, then flattened and capped at 200.

const archiveProposal = (reason) => ({ scope: "global", target: "notes/x.md", action: "archive", reason });

test("createTidier log: a rejected batch logs reasons masked, single-line and capped at 200", async () => {
	const longReason = `SECRETVALUE ${"x".repeat(400)}`;
	const fake = makeTidyFake({
		parse: () => [0, 1, 2, 3].map(() => ({ scope: "global", target: "notes/x.md", action: "archive", reason: longReason })),
		mask: secretMask,
	});
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.runNow();
	// 4 archives over the cap of 3: the validation-reject path logs the proposals.
	assert.match(fake.calls.notify[0], /too many archives \(4 > 3\)/);
	for (const line of fake.calls.appendLog) assert.equal(/[\u0000-\u001F\u007F]/.test(line), false, line);
	// The validation line carries the proposals; the outer catch then logs the failure itself.
	const entries = loggedTidy(fake);
	assert.equal(entries.length, 2);
	assert.equal(entries[1].proposals.length, 0);
	const e = entries[0];
	assert.equal(e.proposals.length, 4);
	const reason = e.proposals[0].reason;
	assert.equal(reason.includes("SECRETVALUE"), false, reason);
	assert.equal(reason.includes("SECRET"), false, reason);
	assert.ok(reason.startsWith("[masked] xx"), reason);
	assert.ok(reason.length <= 201, `logged reason is ${reason.length} chars`);
	for (const p of e.proposals) assert.equal(p.reason, reason);
});

test("createTidier log: a successful run logs a reason over 200 chars capped with its secret masked", async () => {
	const longReason = `SECRETVALUE ${"y".repeat(300)}`;
	const fake = makeTidyFake({ parse: () => [archiveProposal(longReason)], mask: secretMask });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.appendLog.length, 1);
	const e = loggedTidy(fake)[0];
	assert.equal(e.applied, 1);
	assert.equal("error" in e, false);
	const reason = e.proposals[0].reason;
	assert.equal(reason.includes("SECRETVALUE"), false, reason);
	assert.equal(reason, `[masked] ${"y".repeat(191)}…`);
	assert.ok(reason.length <= 201, `logged reason is ${reason.length} chars`);
});

test("createTidier log: a secret straddling the 200-char reason cut leaves no prefix", async () => {
	// The token starts at index 196, so a cut-then-mask would leave "SECR" in the log.
	const reason = `${"z".repeat(196)}SECRETVALUE${"w".repeat(300)}`;
	const fake = makeTidyFake({ parse: () => [archiveProposal(reason)], mask: secretMask });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.runNow();
	const logged = loggedTidy(fake)[0].proposals[0].reason;
	assert.equal(logged.includes("SECRET"), false, logged);
	assert.ok(logged.startsWith(`${"z".repeat(196)}[ma`), logged);
	assert.ok(logged.length <= 201, `logged reason is ${logged.length} chars`);
});

test("createTidier log: a proposal without a string reason logs no reason key", async () => {
	const fake = makeTidyFake({ parse: () => [archiveProposal(42), { scope: "global", target: "notes/y.md", action: "archive" }] });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.runNow();
	const proposals = loggedTidy(fake)[0].proposals;
	assert.equal(proposals.length, 2);
	assert.deepEqual(proposals[0], { scope: "global", target: "notes/x.md", action: "archive" });
	assert.deepEqual(proposals[1], { scope: "global", target: "notes/y.md", action: "archive" });
});

// --- Tidy prompt budget: dated filenames alone must not make every note a candidate.

const RETRY_SUFFIX_BYTES = Buffer.byteLength(
	"\n\nYour previous answer was not valid JSON. Output ONLY a JSON array of proposals, nothing else.",
	"utf8",
);

test("S1: 200 notes dated only in their filenames still run the model within maxInputBytes", async () => {
	const notes = Array.from({ length: 200 }, (_, i) => ({
		name: `retro-2020-01-01-${i}.md`,
		// ~300 bytes of Korean; a syllable unique to this note keeps descriptions dissimilar.
		description: String.fromCodePoint(0xac00 + i).repeat(100),
		bytes: 100,
		mtimeMs: NOW,
	}));
	const fake = makeTidyFake({
		readRules: () => "- small rule",
		statNotes: (scope) => (scope === "global" ? notes : []),
	});
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 1, fake.calls.notify.join("\n"));
	assert.ok(Buffer.byteLength(fake.calls.run[0].prompt, "utf8") + RETRY_SUFFIX_BYTES <= 65536);
	assert.equal(fake.calls.appendLog.some((l) => l.includes("giving up")), false, fake.calls.appendLog.join("\n"));
	assert.equal(fake.calls.notify.some((l) => l.includes("giving up")), false, fake.calls.notify.join("\n"));
	// The trimmed notes were non-candidates, not deadline candidates rescued by candidate dropping.
	assert.ok(loggedTidy(fake).every((e) => !e.droppedCandidates), fake.calls.appendLog.join("\n"));
});

async function deadlineCandidate(name, description) {
	const body = "DEADLINE-CANDIDATE-BODY";
	const fake = makeTidyFake({
		readRules: () => "- small rule",
		statNotes: (scope) => (scope === "global" ? [{ name, description, bytes: 100, mtimeMs: NOW }] : []),
	});
	fake.readNote = () => body;
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 1);
	return fake.calls.run[0].prompt.includes(body);
}

test("S2: past-deadline candidacy needs a deadline expression next to a past date in the description", async () => {
	assert.equal(await deadlineCandidate("plain.md", "2020-01-01까지 유지"), true);
	assert.equal(await deadlineCandidate("plain.md", "until 2020-01-01"), true);
	assert.equal(await deadlineCandidate("retro-2020-01-01-x.md", "no date in this description"), false);
	assert.equal(await deadlineCandidate("plain.md", "2020-01-01 회고"), false);
	assert.equal(await deadlineCandidate("plain.md", "2999-01-01까지"), false);
});

test("S4: an empty or malformed-date description is no deadline candidate and throws nothing", async () => {
	assert.equal(await deadlineCandidate("plain.md", ""), false);
	assert.equal(await deadlineCandidate("plain.md", "2020-13-45까지"), false);
});

test("S3: deadline-only candidates drop before similar ones, leave rels, and the drop count is logged", async () => {
	const words = (prefix, n) => Array.from({ length: n }, (_, j) => `${prefix}word${j}`).join(" ");
	const deadlineNotes = Array.from({ length: 4 }, (_, i) => ({
		name: `deadline-${i}.md`,
		description: `${words(`a${i}`, 50)} 2020-01-01까지`,
		bytes: 100,
		mtimeMs: NOW - 10 * DAY,
	}));
	const similarNotes = Array.from({ length: 2 }, (_, i) => ({
		name: `similar-${i}.md`,
		description: `${words("shared", 50)} tail${i}`,
		bytes: 100,
		mtimeMs: NOW - DAY,
	}));
	const notes = [...deadlineNotes, ...similarNotes];
	const fake = makeTidyFake({
		readRules: () => "- small rule",
		statNotes: (scope) => (scope === "global" ? notes : []),
	});
	const t = createTidier(fake, { config: CFG, maxInputBytes: 4700, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 1);
	assert.equal(fake.calls.hashes.length, 1);
	const rels = fake.calls.hashes[0];
	const dropped = notes.filter((n) => !rels.includes(`global/notes/${n.name}`));
	assert.ok(dropped.length > 0, rels.join("\n"));
	assert.ok(dropped.every((n) => n.name.startsWith("deadline-")), dropped.map((n) => n.name).join(","));
	for (const n of similarNotes) assert.ok(rels.includes(`global/notes/${n.name}`), rels.join("\n"));
	const logged = loggedTidy(fake);
	assert.equal(logged.length, 1);
	assert.equal(logged[0].droppedCandidates, dropped.length);
});

// --- Archive/proposal caps: prompt states them and a limit-only failure retries once.

const CFG2 = { ...CFG, maxArchivePerRun: 2 };
const archivesJson = (n) =>
	JSON.stringify(Array.from({ length: n }, (_, i) => ({ scope: "global", target: `notes/n-${i}.md`, action: "archive", reason: "stale" })));
const queuedRun = (answers) => async () => answers.shift() ?? "[]";

test("T1: the tidy prompt states the archive and proposal caps from config", async () => {
	const fake = makeTidyFake({ parse: (t) => parseTidyProposals(t), run: async () => "[]" });
	const t = createTidier(fake, { config: CFG2, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 1);
	const prompt = fake.calls.run[0].prompt;
	assert.ok(prompt.includes("- archive at most 2 notes in this run; a batch with more archives is rejected whole. Pick the clearest 2 and leave the rest for a later run."), prompt);
	assert.ok(prompt.includes("- at most 12 proposals in total per run"), prompt);
});

test("T2: an over-cap archive batch retries once with the limit suffix and the trimmed batch applies", async () => {
	const fake = makeTidyFake({ parse: (t) => parseTidyProposals(t), run: queuedRun([archivesJson(5), archivesJson(2)]) });
	const t = createTidier(fake, { config: CFG2, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 2);
	assert.ok(
		fake.calls.run[1].prompt.endsWith("\n\nYour previous answer had 5 archive proposals and 5 proposals; the limits are 2 archives and 12 proposals. Output ONLY a JSON array within these limits."),
		fake.calls.run[1].prompt.slice(-220),
	);
	assert.equal(fake.calls.applyBatch.length, 1);
	assert.equal(fake.calls.applyBatch[0].items.length, 2);
});

test("T3: a second over-cap batch fails with too many archives and applies nothing", async () => {
	const fake = makeTidyFake({ parse: (t) => parseTidyProposals(t), run: queuedRun([archivesJson(5), archivesJson(5)]) });
	const t = createTidier(fake, { config: CFG2, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 2);
	assert.equal(fake.calls.applyBatch.length, 0);
	assert.ok(fake.calls.appendLog.some((l) => l.includes("too many archives")), fake.calls.appendLog.join("\n"));
	assert.ok(fake.calls.notify.some((l) => l.includes("too many archives")), fake.calls.notify.join("\n"));
});

test("T4: a non-limit validation failure does not retry", async () => {
	const rules = serializeRules({ description: "", all: ["한국어로 답한다 (2026-11-09 사용자 지시).", "a", "b", "c"], coding: [], review: [] });
	const proposal = JSON.stringify([{ scope: "global", target: "rules:all", action: "replace", old: PROTECTED, text: `- ${"x".repeat(200)}`, reason: "merge" }]);
	const fake = makeTidyFake({ readRules: (scope) => (scope === "global" ? rules : ""), parse: (t) => parseTidyProposals(t), run: queuedRun([proposal]) });
	const t = createTidier(fake, { config: CFG2, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 1);
	assert.equal(fake.calls.applyBatch.length, 0);
	assert.ok(fake.calls.notify.some((l) => l.startsWith("memory tidy failed:")), fake.calls.notify.join("\n"));
});

test("T5: a non-JSON limit-retry answer fails without leaking an exception", async () => {
	const fake = makeTidyFake({ parse: (t) => parseTidyProposals(t), run: queuedRun([archivesJson(5), "not json at all"]) });
	const t = createTidier(fake, { config: CFG2, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 2);
	assert.equal(fake.calls.applyBatch.length, 0);
	assert.ok(fake.calls.notify.some((l) => l.startsWith("memory tidy failed:")), fake.calls.notify.join("\n"));
});

test("T6: after a JSON-recovery retry, an over-cap batch fails without a third model call", async () => {
	const fake = makeTidyFake({ parse: (t) => parseTidyProposals(t), run: queuedRun(["not json", archivesJson(5), archivesJson(2)]) });
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 2);
	assert.equal(fake.calls.applyBatch.length, 0);
	assert.ok(fake.calls.appendLog.some((l) => l.includes("too many archives")), fake.calls.appendLog.join("\n"));
	assert.ok(fake.calls.notify.some((l) => l.includes("too many archives")), fake.calls.notify.join("\n"));
});

test("byte budget: the longest limit-retry prompt stays within maxInputBytes on the S1 input", async () => {
	const notes = Array.from({ length: 200 }, (_, i) => ({
		name: `retro-2020-01-01-${i}.md`,
		description: String.fromCodePoint(0xac00 + i).repeat(100),
		bytes: 100,
		mtimeMs: NOW,
	}));
	const fake = makeTidyFake({
		readRules: () => "- small rule",
		statNotes: (scope) => (scope === "global" ? notes : []),
		parse: (t) => parseTidyProposals(t),
		run: queuedRun([archivesJson(5), archivesJson(2)]),
	});
	const t = createTidier(fake, { config: CFG2, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 2, fake.calls.notify.join("\n"));
	for (const { prompt } of fake.calls.run) assert.ok(Buffer.byteLength(prompt, "utf8") <= 65536, `${Buffer.byteLength(prompt, "utf8")}`);
	const worstLimitSuffix = "\n\nYour previous answer had 999 archive proposals and 999 proposals; the limits are 999 archives and 999 proposals. Output ONLY a JSON array within these limits.";
	assert.ok(Buffer.byteLength(fake.calls.run[0].prompt, "utf8") + Buffer.byteLength(worstLimitSuffix, "utf8") <= 65536);
});

test("candidate bodies survive: non-candidate list entries trim before candidate bodies on a real-store shape", async () => {
	const nonCandidates = Array.from({ length: 150 }, (_, i) => ({
		name: `nc-${i}.md`,
		// ~351 bytes of Korean; a syllable unique to this note keeps descriptions dissimilar.
		description: String.fromCodePoint(0xac00 + i).repeat(117),
		bytes: 100,
		mtimeMs: NOW,
	}));
	const candBodies = {
		"cand-alpha.md": `CAND_BODY_ALPHA ${"a".repeat(1480)}`,
		"cand-beta.md": `CAND_BODY_BETA ${"b".repeat(1483)}`,
		"cand-gamma.md": `CAND_BODY_GAMMA ${"c".repeat(1481)}`,
	};
	const candidates = [
		{ name: "cand-alpha.md", description: "alpha unique words one two three four five six seven 2020-01-01까지", bytes: 1500, mtimeMs: NOW },
		{ name: "cand-beta.md", description: "beta distinct terms eight nine ten eleven twelve thirteen 2020-01-01까지", bytes: 1500, mtimeMs: NOW },
		{ name: "cand-gamma.md", description: "gamma separate vocabulary fourteen fifteen sixteen seventeen 2020-01-01까지", bytes: 1500, mtimeMs: NOW },
	];
	const notes = [...nonCandidates, ...candidates];
	const fake = makeTidyFake({
		readRules: () => "- small rule",
		statNotes: (scope) => (scope === "global" ? notes : []),
		parse: (t) => parseTidyProposals(t),
	});
	fake.readNote = (scope, name) => candBodies[name] ?? `distinct-body-${name}`;
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 1, fake.calls.notify.join("\n"));
	const seen = fake.calls.run[0].prompt;
	assert.ok(Buffer.byteLength(seen, "utf8") + RETRY_SUFFIX_BYTES <= 65536, `prompt is ${Buffer.byteLength(seen, "utf8")} bytes`);
	assert.ok(loggedTidy(fake).every((e) => !e.droppedCandidates), fake.calls.appendLog.join("\n"));
	assert.ok(seen.includes("CAND_BODY_ALPHA"), "alpha candidate body missing");
	assert.ok(seen.includes("CAND_BODY_BETA"), "beta candidate body missing");
	assert.ok(seen.includes("CAND_BODY_GAMMA"), "gamma candidate body missing");
});

test("multi-candidate overflow keeps a masked 1024-byte preview and masks a boundary secret before slicing", async () => {
	const secretBody = `${"A".repeat(1015)}sk-ant-api03-${"x".repeat(40)} TAIL_AFTER ${"y".repeat(4000)}`.slice(0, 4000);
	const bodies = {
		"cand-0.md": secretBody,
		"cand-1.md": `PREVIEW_BETA ${"B".repeat(3986)}`,
		"cand-2.md": `PREVIEW_GAMMA ${"C".repeat(3985)}`,
		"cand-3.md": `PREVIEW_DELTA ${"D".repeat(3985)}`,
	};
	// Oldest-first body keeping in collectInputs keeps the youngest bodies first,
	// so the secret candidate (mtime NOW) is among the bodies entering the view.
	const notes = [
		{ name: "cand-0.md", description: "alpha unique description words", bytes: 4000, mtimeMs: NOW },
		{ name: "cand-1.md", description: "beta distinct description terms", bytes: 4000, mtimeMs: NOW - DAY },
		{ name: "cand-2.md", description: "gamma separate description vocabulary", bytes: 4000, mtimeMs: NOW - 2 * DAY },
		{ name: "cand-3.md", description: "delta unrelated description wording", bytes: 4000, mtimeMs: NOW - 3 * DAY },
	];
	const fake = makeTidyFake({
		readRules: () => "- small rule",
		statNotes: (scope) => (scope === "global" ? notes : []),
		parse: (t) => parseTidyProposals(t),
		// Only the FULL token masks: a slice-then-mask would leave "sk-ant" behind.
		mask: (t) => t.replace(/sk-ant-api03-x{40}/g, "[masked]"),
	});
	fake.readNote = (scope, name) => bodies[name];
	const t = createTidier(fake, { config: CFG, maxInputBytes: 12000, now: () => NOW });
	await t.runNow();
	assert.equal(fake.calls.run.length, 1, fake.calls.notify.join("\n"));
	const seen = fake.calls.run[0].prompt;
	assert.ok(Buffer.byteLength(seen, "utf8") <= 12000, `prompt is ${Buffer.byteLength(seen, "utf8")} bytes`);
	assert.doesNotMatch(seen, /sk-ant/);
	assert.ok(seen.includes("…[truncated]"), "preview truncation marker missing");
	assert.ok(seen.includes("A".repeat(500)), "secret candidate body preview missing");
});

// ---------------------------------------------------------------- claim before the model call; event-loop turns
/** Two tidiers over one last-tidy stamp, as two sessions share `.git/xiegent-memory.last-tidy`. */
function sharedStampFakes(initial, overrides) {
	const stamp = { value: initial, writes: [] };
	const make = () => {
		const fake = makeTidyFake({ readRules: firingRules, ...overrides });
		fake.readLastTidy = () => stamp.value;
		fake.writeLastTidy = (ms) => {
			stamp.writes.push(ms);
			stamp.value = ms > 0 ? ms : null;
		};
		return fake;
	};
	return { stamp, a: make(), b: make() };
}

test("claim: a second session's gate skips tidy while the first waits for its model", async () => {
	const gate = deferred();
	const { stamp, a, b } = sharedStampFakes(null, { run: () => gate.promise });
	// The second session's model answers at once, so a missing claim shows as its model call, not as a wait.
	b.run = async (prompt) => {
		b.calls.run.push({ prompt });
		return "[]";
	};
	const first = createTidier(a, { config: CFG, now: () => NOW });
	const second = createTidier(b, { config: CFG, now: () => NOW + 60_000 });
	const running = first.maybeRun("reflection");
	await waitFor(() => a.calls.run.length === 1);
	await second.maybeRun("reflection");
	assert.equal(b.calls.run.length, 0, "the second session must see the claim");
	gate.resolve("[]");
	await running;
	assert.equal(stamp.value, NOW);
	assert.deepEqual(stamp.writes, [NOW]);
});

test("claim: a shutdown during the model call gives the previous stamp back; a model error keeps the claim", async () => {
	const before = NOW - 48 * 3600_000;
	const gate = deferred();
	const aborted = sharedStampFakes(before, { run: (_prompt, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("tidy child aborted")))) });
	const t = createTidier(aborted.a, { config: CFG, now: () => NOW });
	const running = t.maybeRun("reflection");
	await waitFor(() => aborted.a.calls.run.length === 1);
	assert.equal(aborted.stamp.value, NOW, "claimed before the model call");
	t.shutdown();
	await running;
	assert.equal(aborted.stamp.value, before);
	assert.deepEqual(aborted.stamp.writes, [NOW, before]);

	const never = sharedStampFakes(null, { run: (_prompt, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("tidy child aborted")))) });
	const t2 = createTidier(never.a, { config: CFG, now: () => NOW });
	const running2 = t2.runNow();
	await waitFor(() => never.a.calls.run.length === 1);
	t2.shutdown();
	await running2;
	assert.equal(never.stamp.value, null, "no earlier stamp: the claim is cleared");

	const failing = sharedStampFakes(before, { run: () => gate.promise });
	const t3 = createTidier(failing.a, { config: CFG, now: () => NOW });
	const running3 = t3.maybeRun("reflection");
	await waitFor(() => failing.a.calls.run.length === 1);
	gate.reject(new Error("boom"));
	await running3;
	assert.equal(failing.stamp.value, NOW);
	assert.deepEqual(failing.stamp.writes, [NOW]);
});

test("collecting inputs gives the event loop turns before the model call", async () => {
	const notes = Array.from({ length: 40 }, (_, i) => ({ name: `n${i}.md`, description: `note ${i}`, bytes: 10, mtimeMs: NOW }));
	const fake = makeTidyFake({ statNotes: (scope) => (scope === "global" ? notes : []) });
	// Each read takes 2 ms, so collecting runs about 80 ms in total.
	fake.readNote = () => {
		const until = performance.now() + 2;
		while (performance.now() < until);
		return "body";
	};
	let ticked = false;
	let tickedBeforeRun;
	fake.run = async () => {
		tickedBeforeRun = ticked;
		return "[]";
	};
	const t = createTidier(fake, { config: CFG, now: () => NOW });
	const running = t.runNow();
	setImmediate(() => {
		ticked = true;
	});
	await running;
	assert.equal(tickedBeforeRun, true);
});
