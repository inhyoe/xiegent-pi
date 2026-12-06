// Stage 1 regression tests for xiegent-memory: replacement text with `$` patterns must be
// stored literally, and projectId's synchronous `git rev-parse` must not run per note.
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import {
	applyBatch,
	applyWrite,
	ensureRepo,
	listNotes,
	memoryHome,
	notesDir,
	projectId,
	projectIdentity,
	readNote,
	readRules,
	replaceOnce,
	searchNotes,
	serializeRules,
	statNotes,
} from "../extensions/xiegent-memory/store.ts";
import { createTidier, validateTidyProposals } from "../extensions/xiegent-memory/tidy.ts";
import { tmpDir } from "./tmp.mjs";

// Every String.prototype.replace replacement pattern in one literal.
const DOLLARS = "cost $& and $$ and $' and $`";

function freshHome() {
	const d = tmpDir("xmem-home-");
	process.env.XIEGENT_MEMORY_HOME = d;
	ensureRepo(memoryHome());
	return memoryHome();
}
const freshWork = () => tmpDir("xmem-work-");

// ---------------------------------------------------------------- literal replacement

test("replaceOnce keeps $-patterns in the replacement literal", () => {
	assert.equal(replaceOnce("a MARK b", "MARK", DOLLARS), `a ${DOLLARS} b`);
	assert.equal(replaceOnce("MARK", "MARK", "$&$&"), "$&$&");
	assert.equal(replaceOnce("x MARK", "MARK", ""), "x ");
});

test("rules replace stores text containing $&, $$, $' and $` literally", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "original rule", cwd });
	await applyWrite(home, { scope: "global", target: "rules:all", action: "replace", old: "original rule", text: DOLLARS, cwd });
	const text = readRules(home, "global", cwd);
	assert.ok(text.split("\n").includes(`- ${DOLLARS}`), `rules file should hold the literal line, got:\n${text}`);
	assert.ok(!text.includes("original rule"), "$& must not re-insert the replaced text");
});

test("note replace stores text containing $&, $$, $' and $` literally", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "project", target: "notes/dollar.md", action: "add", text: "Dollar note\nthe price is PLACEHOLDER today", cwd });
	await applyWrite(home, { scope: "project", target: "notes/dollar.md", action: "replace", old: "PLACEHOLDER", text: DOLLARS, cwd });
	assert.equal(readNote(home, "project", cwd, "dollar.md"), `---\ndescription: Dollar note\n---\nthe price is ${DOLLARS} today\n`);
});

test("a batch with a replace chain keeps $-patterns literal across virtual states", async () => {
	const home = freshHome();
	const cwd = freshWork();
	await applyWrite(home, { scope: "global", target: "notes/chain.md", action: "add", text: "Chain\nAAA", cwd });
	await applyBatch(home, [
		{ scope: "global", target: "notes/chain.md", action: "replace", old: "AAA", text: "BBB $& BBB", cwd },
		{ scope: "global", target: "notes/chain.md", action: "replace", old: "BBB $& BBB", text: "$$ $' $`", cwd },
	]);
	assert.equal(readNote(home, "global", cwd, "chain.md"), "---\ndescription: Chain\n---\n$$ $' $`\n");
});

const rulesTextByScope = (globalAll) =>
	new Map([
		["global", serializeRules({ description: "", all: [...globalAll], coding: [], review: [] })],
		["project", serializeRules({ description: "", all: [], coding: [], review: [] })],
	]);
const CFG = { enabled: true, cooldownHours: 24, maxArchivePerRun: 3, maxRuleRemovalRatio: 0.25 };

test("validateTidyProposals simulates a replace with $-patterns literally (a shrinking replace is not 'growth')", () => {
	const old = "a".repeat(20);
	// Literal text is far shorter than the original; if `$&` expanded to the matched line the result would grow.
	const proposals = [{ scope: "global", target: "rules:all", action: "replace", old, text: "$&$&", reason: "shorten" }];
	const v = validateTidyProposals(proposals, { rulesTextByScope: rulesTextByScope([old]) }, CFG);
	assert.deepEqual(v, { ok: true });
});

// ---------------------------------------------------------------- projectId spawn count

/** Runs fn and returns how many `git rev-parse --show-toplevel` spawns store.ts made. */
function countTopLevelSpawns(fn) {
	const real = childProcess.spawnSync;
	let n = 0;
	childProcess.spawnSync = function (...args) {
		if (args[0] === "git" && Array.isArray(args[1]) && args[1].includes("--show-toplevel")) n++;
		return real.apply(this, args);
	};
	syncBuiltinESMExports();
	try {
		fn();
	} finally {
		childProcess.spawnSync = real;
		syncBuiltinESMExports();
	}
	return n;
}

function writeNotes(dir, n) {
	fs.mkdirSync(dir, { recursive: true });
	for (let i = 0; i < n; i++) {
		fs.writeFileSync(path.join(dir, `n${String(i).padStart(3, "0")}.md`), `---\ndescription: note ${i} about widgets\n---\nbody ${i} widgets\n`);
	}
}

test("spawn spy sees projectId's git call (guards the tests below against a silent no-op spy)", () => {
	const cwd = freshWork();
	assert.equal(countTopLevelSpawns(() => projectId(cwd)), 1);
});

test("git checkout: a whole listNotes/statNotes/searchNotes sequence spawns git once, whatever the note count", () => {
	for (const n of [2, 15]) {
		const home = tmpDir("xmem-home-");
		const cwd = freshWork();
		execFileSync("git", ["init", "-q"], { cwd });
		const spawns = countTopLevelSpawns(() => {
			writeNotes(notesDir(home, "project", cwd), n); // first projectId call: the only spawn
			assert.equal(listNotes(home, "project", cwd).length, n);
			assert.equal(listNotes(home, "project", cwd).length, n);
			assert.equal(statNotes(home, "project", cwd).length, n);
			assert.equal(searchNotes(home, "widgets", cwd, ["project"]).length, n);
			assert.equal(searchNotes(home, "widgets", cwd).length, n); // global scope holds no notes here
		});
		assert.equal(spawns, 1, `${n} notes`);
	}
});

test("git checkout: repeated projectId calls for one cwd spawn git once", () => {
	const work = freshWork();
	execFileSync("git", ["init", "-q"], { cwd: work });
	const inner = path.join(work, "inner");
	fs.mkdirSync(inner);
	const spawns = countTopLevelSpawns(() => {
		const a = projectId(inner);
		assert.equal(projectId(inner), a);
		assert.equal(projectId(path.join(inner, ".")), a); // same resolved cwd
	});
	assert.equal(spawns, 1);
});

test("non-git cwd: spawn count does not grow with the note count", () => {
	const ops = {
		listNotes: (home, cwd) => listNotes(home, "project", cwd),
		statNotes: (home, cwd) => statNotes(home, "project", cwd),
		searchNotes: (home, cwd) => searchNotes(home, "widgets", cwd, ["project"]),
	};
	const spawnsFor = (n, op) => {
		const home = tmpDir("xmem-home-");
		const cwd = freshWork();
		writeNotes(notesDir(home, "project", cwd), n);
		return countTopLevelSpawns(() => assert.equal(op(home, cwd).length, n));
	};
	for (const [name, op] of Object.entries(ops)) {
		assert.equal(spawnsFor(15, op), spawnsFor(2, op), `${name}: spawns must not depend on the note count`);
	}
	// writeNotes' notesDir call already asked git; the "not a checkout" answer is reused while no .git appears (#P10).
	assert.equal(spawnsFor(15, ops.listNotes), 0, "listNotes reuses the 'not a checkout' answer");
});

test("a non-git result is reused only while no .git appears, so a later `git init` is picked up", () => {
	const work = freshWork();
	const inner = path.join(work, "inner");
	fs.mkdirSync(inner);
	let bare = "";
	assert.equal(countTopLevelSpawns(() => { bare = projectId(inner); assert.equal(projectId(inner), bare); }), 1);
	assert.match(bare, /^inner-[0-9a-f]{8}$/);
	execFileSync("git", ["init", "-q"], { cwd: work });
	const top = projectId(inner);
	assert.equal(top, projectId(work));
	assert.notEqual(top, bare);
});

test("a cached hit is re-validated: `git init` inside the cached checkout recomputes to the inner repo", () => {
	const parent = freshWork();
	execFileSync("git", ["init", "-q"], { cwd: parent });
	const inner = path.join(parent, "inner");
	fs.mkdirSync(inner);
	const outer = projectId(inner);
	assert.equal(outer, projectId(parent));
	assert.equal(projectIdentity(inner).commonDir, fs.realpathSync(path.join(parent, ".git")));
	execFileSync("git", ["init", "-q"], { cwd: inner });
	const id = projectId(inner);
	assert.equal(projectIdentity(inner).commonDir, fs.realpathSync(path.join(inner, ".git")));
	assert.match(id, /^inner-[0-9a-f]{8}$/);
	assert.notEqual(id, outer);
	assert.equal(projectId(parent), outer, "the parent's own cache entry is untouched");
});

test("a cached hit is dropped when the cached toplevel loses its .git entry", () => {
	const work = freshWork();
	execFileSync("git", ["init", "-q"], { cwd: work });
	const before = projectId(work);
	assert.equal(projectIdentity(work).commonDir, fs.realpathSync(path.join(work, ".git")));
	fs.rmSync(path.join(work, ".git"), { recursive: true, force: true });
	const after = projectId(work);
	assert.notEqual(after, before, "a repo that is no longer a checkout must be recomputed");
	assert.equal(projectIdentity(work).commonDir, null);
});

// ---------------------------------------------------------------- tidy gate

test("createTidier: the automatic gate stats each scope's notes once", async () => {
	const calls = [];
	const deps = {
		home: "/tmp/tidy-home",
		mask: (t) => t,
		readRules: () => "",
		statNotes: (scope) => {
			calls.push(scope);
			return [];
		},
		readNote: () => {
			throw new Error("no such note");
		},
		readRecallLog: () => "",
		run: async () => "[]",
		parse: () => [],
		relPath: (scope, target) => `${scope}/${target}`,
		hashes: () => ({}),
		applyBatch: async () => ({ commit: "abc", files: [] }),
		notify: () => {},
		readLastTidy: () => Date.now(),
		writeLastTidy: () => {},
		appendLog: () => {},
	};
	const t = createTidier(deps, { config: CFG, now: () => Date.now() });
	await t.maybeRun("gate");
	assert.deepEqual(calls, ["global", "project"]);
});
