// Parity lock tool (spec docs/specs/2026-11-29-agy-pi-split.md 3.2, D3, D28). This file is `same` in
// xiegent-pi and xiegent-agy. The tool is driven by argument (`root`, `sibling`, `platform`), never by an
// environment variable: each case builds two small repositories in a temp folder and runs the check on them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { adaptedProblems, diffHunks, extractSection, main, manifestProblems, normalizeBytes, parseAllow, pathProblem, platformOf, readSide, runParity, suggestAllow, updateManifest } from "../scripts/parity-check.mjs";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const script = path.join(repo, "scripts", "parity-check.mjs");
const CONTRACTS = { version: 1, roles: { reviewer: ["The first line of your final message is exactly PASS or FAIL."] } };

function tmp(label) {
	return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `xg-parity-${label}-`)));
}
function put(root, rel, text) {
	const abs = path.join(root, ...rel.split("/"));
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, text);
}
const read = (root, rel) => fs.readFileSync(path.join(root, ...rel.split("/")), "utf8");
const jsonOf = (v) => `${JSON.stringify(v, null, 2)}\n`;
/** A directory junction (no privilege needed on Windows) or symlink; undefined when this platform cannot make one. */
function link(target, at) {
	try {
		fs.symlinkSync(target, at, "junction");
		return at;
	} catch {
		return undefined;
	}
}

const BIG_TS = "// header\nimport x from 'y';\n\nexport type Block = 1;\nconst a = 1;\nexport function f() {}\n\n// ---- rest ----\nconst tail = 2;\n";
const SMALL_TS = "// other header\n\nexport type Block = 1;\nconst a = 1;\nexport function f() {}\n";
const ALLOW_B = { reason: "platform words", hunks: [{ pi: ["PI-LINE"], agy: ["AGY-LINE"], before: "l1", after: "l3", why: "platform word" }] };

/** Two repositories, `pi` and `agy`, with every kind of entry and a manifest whose hashes are right. */
function pair() {
	const base = tmp("pair");
	const pi = path.join(base, "pi");
	const agy = path.join(base, "agy");
	for (const [root, name] of [[pi, "xiegent"], [agy, "xiegent-agy"]]) put(root, "package.json", jsonOf({ name }));
	put(pi, "shared/a.txt", "one\ntwo\nthree\n");
	put(agy, "lib/a.txt", "one\ntwo\nthree\n");
	put(pi, "shared/b.txt", "l1\nPI-LINE\nl3\n");
	put(agy, "lib/b.txt", "l1\nAGY-LINE\nl3\n");
	put(pi, "shared/c.txt", "pi only text\n");
	put(agy, "lib/c.txt", "agy only text\n");
	put(pi, "skills/s/SKILL.md", "# s\n");
	put(pi, "skills/s/notes/n.md", "n\n");
	put(agy, "skills/s/SKILL.md", "# s\n");
	put(agy, "skills/s/notes/n.md", "n\n");
	put(pi, "big.ts", BIG_TS);
	put(agy, "small.ts", SMALL_TS);
	const sec = { pi: { path: "big.ts", from: "export type Block", to: "// ----" }, agy: { path: "small.ts", from: "export type Block" } };
	const entries = [
		{ id: "same-file", kind: "same", pi: "shared/a.txt", agy: "lib/a.txt", sha256: readSide(pi, "shared/a.txt").digest },
		{ id: "adapted-file", kind: "adapted", pi: "shared/b.txt", agy: "lib/b.txt", piSha256: readSide(pi, "shared/b.txt").digest, agySha256: readSide(agy, "lib/b.txt").digest },
		{ id: "independent-file", kind: "independent", pi: "shared/c.txt", agy: "lib/c.txt", reason: "different programs" },
		{ id: "same-folder", kind: "same", pi: "skills/s", agy: "skills/s", sha256: readSide(pi, "skills/s").digest },
		{ id: "same-block", kind: "same", pi: sec.pi, agy: sec.agy, sha256: readSide(pi, sec.pi).digest },
	];
	const manifest = { version: 1, coverage: { agy: [{ dir: "lib", ext: ".txt" }] }, entries };
	for (const root of [pi, agy]) {
		put(root, "parity/manifest.json", jsonOf(manifest));
		put(root, "parity/role-contracts.json", jsonOf(CONTRACTS));
		put(root, "parity/adapted/adapted-file.allow", jsonOf(ALLOW_B));
	}
	return { base, pi, agy, manifest };
}
const run = (p, extra = {}) => runParity({ root: p.pi, platform: "pi", sibling: p.agy, ...extra });
const failedIds = (r) => r.failures.map((f) => f.split(":")[0]);
/** A pair whose adapted entry has the given texts and allow file, hashes right. */
function adaptedPair(piText, agyText, allow) {
	const p = pair();
	put(p.pi, "shared/b.txt", piText);
	put(p.agy, "lib/b.txt", agyText);
	for (const root of [p.pi, p.agy]) put(root, "parity/adapted/adapted-file.allow", jsonOf(allow));
	const m = structuredClone(p.manifest);
	m.entries[1].piSha256 = readSide(p.pi, "shared/b.txt").digest;
	m.entries[1].agySha256 = readSide(p.agy, "lib/b.txt").digest;
	for (const root of [p.pi, p.agy]) put(root, "parity/manifest.json", jsonOf(m));
	return p;
}

test("a consistent pair passes alone and against the sibling, in both directions", () => {
	const p = pair();
	for (const [root, platform, sibling] of [[p.pi, "pi", p.agy], [p.agy, "agy", p.pi]]) {
		const alone = runParity({ root, platform });
		assert.deepEqual(alone.failures, []);
		assert.equal(alone.compared, false);
		const both = runParity({ root, platform, sibling });
		assert.deepEqual(both.failures, []);
		assert.equal(both.compared, true);
		assert.equal(both.entries, 5);
	}
});

test("one changed line in a same file fails: alone (hash) and against the sibling (difference)", () => {
	const p = pair();
	put(p.agy, "lib/a.txt", "one\nTWO\nthree\n");
	const alone = runParity({ root: p.agy, platform: "agy" });
	assert.deepEqual(failedIds(alone), ["same-file"]);
	assert.match(alone.failures[0], /changed since the manifest was written/);
	const both = run(p);
	assert.ok(both.failures.some((f) => f.startsWith("same-file: pi and agy differ (first difference at line 2")), both.failures.join("\n"));
	assert.equal(both.ok, false);
});

test("the same change made on both sides still fails until the manifest hash follows (alone), and --update then repairs it", () => {
	const p = pair();
	put(p.pi, "shared/a.txt", "one\ntwo\nthree\nfour\n");
	put(p.agy, "lib/a.txt", "one\ntwo\nthree\nfour\n");
	assert.deepEqual(failedIds(runParity({ root: p.pi, platform: "pi" })), ["same-file"]);
	const upd = updateManifest({ root: p.pi, platform: "pi", sibling: p.agy });
	assert.deepEqual(upd, { changed: ["same-file"], errors: [] });
	assert.deepEqual(runParity({ root: p.pi, platform: "pi" }).failures, []);
	// the agy manifest is the old one: the sibling comparison names the entry that differs
	const r = run(p);
	assert.ok(r.failures.some((f) => f.startsWith("parity/manifest.json: differs between the repositories (entries that differ: same-file)")), r.failures.join("\n"));
	updateManifest({ root: p.agy, platform: "agy", sibling: p.pi });
	assert.deepEqual(run(p).failures, []);
});

test("line endings do not count; a missing final newline, a lone CR, a BOM and bytes that are not UTF-8 do", () => {
	const p = pair();
	put(p.agy, "lib/a.txt", "one\r\ntwo\r\nthree\r\n");
	assert.deepEqual(run(p).failures, []);
	for (const text of ["one\ntwo\nthree", "one\ntwo\r\rthree\n", "\uFEFFone\ntwo\nthree\n", "one\ntwo\nthree\n\n"]) {
		put(p.agy, "lib/a.txt", text);
		assert.ok(run(p).failures.length > 0, JSON.stringify(text));
	}
	assert.equal(normalizeBytes(Buffer.from("a\r\nb")), "a\nb");
	const bin = Buffer.from([0x61, 0x0d, 0x0a, 0x00]);
	assert.equal(normalizeBytes(bin), bin, "bytes with a NUL are not text and stay as they are");
	const bad = Buffer.from([0x61, 0x80, 0x0a]);
	assert.equal(normalizeBytes(bad), bad, "bytes that do not decode as UTF-8 stay as they are");
	// two different invalid bytes must not collapse into the same replacement character
	fs.writeFileSync(path.join(p.pi, "shared/a.txt"), Buffer.from([0x61, 0x80, 0x0a]));
	fs.writeFileSync(path.join(p.agy, "lib/a.txt"), Buffer.from([0x61, 0x81, 0x0a]));
	assert.notEqual(readSide(p.pi, "shared/a.txt").digest, readSide(p.agy, "lib/a.txt").digest);
});

test("adapted: only the listed hunks may differ", () => {
	const p = pair();
	assert.deepEqual(run(p).failures, []);
	put(p.agy, "lib/b.txt", "l1\nAGY-LINE\nl3 changed\n");
	const unlisted = run(p).failures.find((f) => /differing hunk/.test(f));
	assert.match(unlisted, /^adapted-file: 1 differing hunk\(s\) are not in parity\/adapted\/adapted-file\.allow: pi line 2 "PI-LINE ⏎ l3" \/ agy line 2 "AGY-LINE ⏎ l3 changed" \(between "l1" and the file end\)$/);
	put(p.agy, "lib/b.txt", "l1\nPI-LINE\nl3\n"); // the difference is gone: the allow list is stale
	const stale = run(p).failures.filter((f) => f.startsWith("adapted-file:"));
	assert.ok(stale.some((f) => /lists 1 hunk\(s\) that no longer differ: pi "PI-LINE" \/ agy "AGY-LINE" \(between "l1" and "l3"\)/.test(f)), stale.join("\n"));
	// a hunk listed with its sides swapped does not excuse the difference
	put(p.agy, "lib/b.txt", "l1\nAGY-LINE\nl3\n");
	put(p.pi, "parity/adapted/adapted-file.allow", jsonOf({ reason: "r", hunks: [{ pi: ["AGY-LINE"], agy: ["PI-LINE"], before: "l1", after: "l3", why: "w" }] }));
	assert.ok(run(p).failures.some((f) => f.startsWith("adapted-file:")));
});

test("adapted: a listed line that moves to another place is caught (it makes two other hunks)", () => {
	const allow = { reason: "r", hunks: [{ pi: ["PI-LINE"], agy: ["AGY-LINE"], before: "fn1", after: "end1", why: "w" }] };
	const inPlace = adaptedPair("fn1\nPI-LINE\nend1\nfn2\ncommon\nend2\n", "fn1\nAGY-LINE\nend1\nfn2\ncommon\nend2\n", allow);
	assert.deepEqual(run(inPlace).failures, [], "the listed replacement in place passes");
	const moved = adaptedPair("fn1\nPI-LINE\nend1\nfn2\ncommon\nend2\n", "fn1\nend1\nfn2\ncommon\nAGY-LINE\nend2\n", allow);
	const r = run(moved);
	assert.ok(r.failures.some((f) => f.startsWith("adapted-file: 2 differing hunk(s) are not in")), r.failures.join("\n"));
	assert.ok(r.failures.some((f) => /lists 1 hunk\(s\) that no longer differ/.test(f)), r.failures.join("\n"));
	const dropped = adaptedPair("fn1\nPI-LINE\nend1\n", "fn1\nend1\n", allow);
	assert.ok(run(dropped).failures.some((f) => f.startsWith("adapted-file:")), "a listed line deleted on one side is not the listed replacement");
});

test("adapted: every occurrence is listed with its neighbours, once, in file order", () => {
	const hunk = (pi, agy, before, after) => ({ pi, agy, before, after, why: "w" });
	const allow = (...hunks) => ({ reason: "r", hunks });
	const piText = "a\nX\nb\nX\n";
	const agyText = "a\nb\n";
	const first = hunk(["X"], [], "a", "b");
	const second = hunk(["X"], [], "b", null);
	assert.deepEqual(adaptedProblems("e", piText, agyText, allow(first, second)), []);
	assert.match(adaptedProblems("e", piText, agyText, allow(first))[0], /^e: 1 differing hunk\(s\) are not in parity\/adapted\/e\.allow: pi line 4 "X" \/ agy line 3 "" \(between "b" and the file end\)$/);
	assert.match(adaptedProblems("e", "a\nX\nb\n", agyText, allow(first, second))[0], /lists 1 hunk\(s\) that no longer differ: pi "X" \/ agy "" \(between "b" and the file end\)/);
	assert.deepEqual(adaptedProblems("e", piText, agyText, allow(second, first)), ["e: parity/adapted/e.allow lists the hunks in another order than they occur in the files"]);
	assert.equal(adaptedProblems("e", piText, agyText, allow(hunk(["X"], [], "a", "c"), second)).length, 2, "the right text with the wrong neighbour is a different hunk");
});

test("adapted: a difference at another place, in another order, or in the final newline does not pass", () => {
	const hunk = (pi, agy, before, after) => ({ pi, agy, before, after, why: "w" });
	const allow = (...hunks) => ({ reason: "r", hunks });
	// 1. a listed line that exists on one side only moves from fn1 to fn2
	const moved = adaptedProblems("e", "fn1() {\n\tdoA()\n}\nfn2() {\n\tdoB()\n}\n", "fn1() {\n\tdoA()\n}\nfn2() {\n\tdoB()\n\tAGY_ONLY()\n}\n", allow(hunk([], ["\tAGY_ONLY()"], "\tdoA()", "}")));
	assert.ok(moved.length > 0, "an agy-only line listed for fn1 is not excused in fn2");
	assert.deepEqual(adaptedProblems("e", "fn1() {\n\tdoA()\n}\nfn2() {\n\tdoB()\n}\n", "fn1() {\n\tdoA()\n\tAGY_ONLY()\n}\nfn2() {\n\tdoB()\n}\n", allow(hunk([], ["\tAGY_ONLY()"], "\tdoA()", "}"))), [], "in place it passes");
	// 2. the same common text at two sites: the difference must be at the listed site
	const twoSites = (agy) => adaptedProblems("e", 'fn1() {\n\tconst x = "pi";\n}\nfn2() {\n\tconst x = "pi";\n}\n', agy, allow(hunk(['\tconst x = "pi";'], ['\tconst x = "agy";'], "fn2() {", "}")));
	assert.deepEqual(twoSites('fn1() {\n\tconst x = "pi";\n}\nfn2() {\n\tconst x = "agy";\n}\n'), []);
	assert.ok(twoSites('fn1() {\n\tconst x = "agy";\n}\nfn2() {\n\tconst x = "pi";\n}\n').length > 0, "the listed difference at the other site fails");
	// 3. repeated hunks shifted: three listed sites out of four, the unlisted one drifts instead
	const piRepeat = "f1\n\tP\nf2\n\tP\nf3\n\tP\nf4\n\tP\n";
	const listedThree = allow(hunk(["\tP"], ["\tA"], "f1", "f2"), hunk(["\tP"], ["\tA"], "f2", "f3"), hunk(["\tP"], ["\tA"], "f3", "f4"));
	assert.deepEqual(adaptedProblems("e", piRepeat, "f1\n\tA\nf2\n\tA\nf3\n\tA\nf4\n\tP\n", listedThree), []);
	assert.ok(adaptedProblems("e", piRepeat, "f1\n\tP\nf2\n\tA\nf3\n\tA\nf4\n\tA\n", listedThree).length > 0, "f1 left alone and f4 changed is not the listed set");
	// 4. two listed hunks in the other order
	assert.deepEqual(adaptedProblems("e", "a\nb\nc\n", "a\nH2\nb\nH1\nc\n", allow(hunk([], ["H2"], "a", "b"), hunk([], ["H1"], "b", "c"))), []);
	assert.ok(adaptedProblems("e", "a\nb\nc\n", "a\nH2\nb\nH1\nc\n", allow(hunk([], ["H1"], "b", "c"), hunk([], ["H2"], "a", "b"))).length > 0);
	// 5. a missing final newline is not a blank line, and neither excuses the other
	assert.ok(adaptedProblems("e", "a\nb\n", "a\nb", allow(hunk([""], [], "b", null))).length > 0);
	assert.deepEqual(adaptedProblems("e", "a\nb\n", "a\nb", allow(hunk([], ["\n(no newline at end of file)"], "b", null))), []);
	// ... and no file can hold that marker as a line of its own, whatever its text says
	assert.ok(adaptedProblems("e", "a\n\\ No newline at end of file\n", "a", allow()).length > 0);
	assert.ok(adaptedProblems("e", "a\n(no newline at end of file)\n", "a", allow()).length > 0);
	assert.ok(adaptedProblems("e", "a\n", "a\n(no newline at end of file)\n", allow(hunk([], ["\n(no newline at end of file)"], "a", null))).length > 0, "a real line with that text is not the marker");
	// 6. the neighbour lines are shown long enough that an edit near the end of a long one is visible in the message
	const longLine = (tail) => `${"x".repeat(150)}${tail}`;
	const piLong = `a\nPI\n${longLine("E-O1")}\n`;
	const agyLong = `a\nAGY\n${longLine("E-O2")}\n`;
	const listed = allow(hunk(["PI"], ["AGY"], "a", longLine("E-O1")));
	assert.deepEqual(adaptedProblems("e", piLong, `a\nAGY\n${longLine("E-O1")}\n`, listed), []);
	const messages = adaptedProblems("e", piLong.replace("E-O1", "E-O2"), agyLong, listed);
	assert.equal(messages.length, 2);
	assert.ok(messages[0].includes("E-O2") && messages[1].includes("E-O1"), "the unlisted hunk names the new neighbour, the stale one the old: they can be told apart");
	assert.deepEqual(adaptedProblems("e", "a\nb\n\n", "a\nb\n", allow(hunk([""], [], "b", null))), []);
});

test("independent: both names must exist; a manifest that names a missing file fails", () => {
	const p = pair();
	fs.rmSync(path.join(p.agy, "lib/c.txt"));
	const r = run(p);
	assert.ok(r.failures.some((f) => f.startsWith("independent-file: pi side") || f.startsWith("independent-file: agy side")), r.failures.join("\n"));
	assert.ok(failedIds(runParity({ root: p.agy, platform: "agy" })).includes("independent-file"));
});

test("a folder is one entry: an extra, changed, missing or empty-folder difference fails and names the file", () => {
	const p = pair();
	put(p.agy, "skills/s/extra.md", "x\n");
	assert.ok(run(p).failures.some((f) => f === "same-folder: pi and agy differ (only in agy: extra.md)"), run(p).failures.join("\n"));
	fs.rmSync(path.join(p.agy, "skills/s/extra.md"));
	assert.deepEqual(run(p).failures, []);
	put(p.agy, "skills/s/notes/n.md", "changed\n");
	assert.ok(run(p).failures.some((f) => f === "same-folder: pi and agy differ (changed: notes/n.md)"), run(p).failures.join("\n"));
	put(p.agy, "skills/s/notes/n.md", "n\n");
	fs.rmSync(path.join(p.agy, "skills/s/notes"), { recursive: true });
	assert.ok(run(p).failures.some((f) => f === "same-folder: pi and agy differ (only in pi: notes/, notes/n.md)"), run(p).failures.join("\n"));
	put(p.agy, "skills/s/notes/n.md", "n\n");
	assert.deepEqual(run(p).failures, []);
	fs.mkdirSync(path.join(p.agy, "skills/s/empty-dir"));
	assert.ok(run(p).failures.some((f) => f === "same-folder: pi and agy differ (only in agy: empty-dir/)"), run(p).failures.join("\n"));
	fs.rmdirSync(path.join(p.agy, "skills/s/empty-dir"));
	const outside = tmp("outside");
	if (!link(outside, path.join(p.agy, "skills/s/link"))) return; // a platform that cannot make a link here cannot test this part
	const r = runParity({ root: p.agy, platform: "agy" });
	assert.ok(r.failures.some((f) => f.startsWith("same-folder:") && /holds a link/.test(f)), r.failures.join("\n"));
});

test("a block entry compares only the block: a change inside fails, a change outside does not", () => {
	const p = pair();
	put(p.pi, "big.ts", BIG_TS.replace("const tail = 2;", "const tail = 3;").replace("// header", "// changed header"));
	assert.deepEqual(run(p).failures, [], "lines outside the block may change");
	put(p.pi, "big.ts", BIG_TS.replace("const a = 1;", "const a = 2;"));
	assert.ok(run(p).failures.some((f) => f.startsWith("same-block: pi and agy differ")), run(p).failures.join("\n"));
	put(p.pi, "big.ts", BIG_TS.replace("export type Block", "export type Other"));
	assert.ok(run(p).failures.some((f) => /same-block: pi side: big\.ts: no line starts with "export type Block"/.test(f)), run(p).failures.join("\n"));
});

test("a block end marker that also starts a line inside the block ends the block there: the tighter marker is the one to use", () => {
	const text = "x\nexport type Block = 1;\n// ------ inner\nconst MALICIOUS = 1;\n// ------------- real end\ntail\n";
	assert.deepEqual(extractSection(text, "export type Block", "// ------"), { text: "export type Block = 1;\n" });
	assert.deepEqual(extractSection(text, "export type Block", "// ------------- real"), { text: "export type Block = 1;\n// ------ inner\nconst MALICIOUS = 1;\n" });
});

test("extractSection: start, end and the missing-marker cases", () => {
	assert.deepEqual(extractSection("a\nB1\nB2\n\n// x\nz\n", "B1", "// x"), { text: "B1\nB2\n" });
	assert.deepEqual(extractSection("a\nB1\nB2\n", "B1"), { text: "B1\nB2\n" });
	assert.match(extractSection("a\n", "B1").error, /no line starts with "B1"/);
	assert.match(extractSection("B1\nz\n", "B1", "// x").error, /no line after the start begins with "\/\/ x"/);
	assert.match(extractSection("// x\nB1\n", "B1", "// x").error, /no line after the start/, "an end marker before the start does not count");
	assert.deepEqual(extractSection("xB1\nB1y\n", "B1"), { text: "B1y\n" }, "a marker is a line prefix, not a substring");
});

test("a block or a folder entry cannot be read from a file that is not text", () => {
	const p = pair();
	fs.writeFileSync(path.join(p.pi, "shared/bin.ts"), Buffer.from([0x61, 0x00, 0x62]));
	assert.match(readSide(p.pi, { path: "shared/bin.ts", from: "NON_EXISTENT_MARKER" }).error, /is not text; from\/to need a text file/);
	assert.ok(readSide(p.pi, "shared/bin.ts").digest, "the same file as a whole is hashed as bytes");
	assert.match(readSide(p.pi, { path: "skills/s", from: "x" }).error, /is a folder; from\/to need a file/);
});

test("the manifests of the two repositories must be the same file; the difference names the entries", () => {
	const p = pair();
	const edited = structuredClone(p.manifest);
	edited.entries[2].reason = "another reason";
	put(p.agy, "parity/manifest.json", jsonOf(edited));
	const r = run(p);
	assert.ok(r.failures.includes("parity/manifest.json: differs between the repositories (entries that differ: independent-file)"), r.failures.join("\n"));
	const extra = structuredClone(p.manifest);
	extra.entries.push({ id: "more", kind: "independent", pi: "shared/c.txt", agy: "lib/c.txt", reason: "r" });
	put(p.agy, "parity/manifest.json", jsonOf(extra));
	assert.ok(run(p).failures.some((f) => /entries that differ: more/.test(f)));
});

test("the contract file and the allow files must match across the repositories, and be well formed", () => {
	const p = pair();
	put(p.agy, "parity/role-contracts.json", jsonOf({ version: 1, roles: { reviewer: ["The first line of your final message is exactly PASS."] } }));
	assert.ok(run(p).failures.includes("parity/role-contracts.json: differs between the repositories"));
	put(p.agy, "parity/role-contracts.json", jsonOf(CONTRACTS));
	put(p.agy, "parity/adapted/adapted-file.allow", jsonOf({ ...ALLOW_B, reason: "other" }));
	assert.ok(run(p).failures.includes("parity/adapted/adapted-file.allow: differs between the repositories"));
	put(p.agy, "parity/adapted/adapted-file.allow", jsonOf(ALLOW_B));
	put(p.pi, "parity/adapted/orphan.allow", jsonOf(ALLOW_B));
	assert.ok(run(p).failures.some((f) => /orphan\.allow has no adapted entry/.test(f)));
	fs.rmSync(path.join(p.pi, "parity/adapted/orphan.allow"));
	for (const bad of [{ version: 2, roles: {} }, { version: 1, roles: { r: [] } }, { version: 1, roles: { r: ["a\nb"] } }, { version: 1, roles: { r: ["a", "a"] } }, { version: 1, roles: { r: ["ok"] }, extra: 1 }, { version: 1, roles: [] }]) {
		put(p.pi, "parity/role-contracts.json", jsonOf(bad));
		assert.ok(runParity({ root: p.pi, platform: "pi" }).failures.some((f) => f.startsWith("parity/role-contracts.json")), JSON.stringify(bad));
	}
	put(p.pi, "parity/role-contracts.json", "{not json");
	assert.ok(runParity({ root: p.pi, platform: "pi" }).failures.includes("parity/role-contracts.json is not valid JSON"));
	fs.rmSync(path.join(p.pi, "parity/role-contracts.json"));
	assert.ok(runParity({ root: p.pi, platform: "pi" }).failures.includes("parity/role-contracts.json is missing"));
});

test("an optional contract file (skill-contracts, features) must exist on both sides or neither", () => {
	const p = pair();
	put(p.pi, "parity/skill-contracts.json", "{}\n");
	assert.ok(run(p).failures.includes("parity/skill-contracts.json: only the pi repository has it"));
	put(p.agy, "parity/skill-contracts.json", "{}\n");
	assert.deepEqual(run(p).failures, []);
});

test("the parity folder cannot be a link out of the repository", () => {
	const p = pair();
	const outside = tmp("outside");
	fs.cpSync(path.join(p.pi, "parity"), path.join(outside, "parity"), { recursive: true });
	fs.rmSync(path.join(p.pi, "parity"), { recursive: true });
	if (!link(path.join(outside, "parity"), path.join(p.pi, "parity"))) return;
	const r = runParity({ root: p.pi, platform: "pi" });
	assert.equal(r.ok, false);
	assert.ok(r.failures.some((f) => /parity\/manifest\.json leaves the repository through a link/.test(f)), r.failures.join("\n"));
});

test("allow files: a missing, broken or extra-field file fails", () => {
	const hunk = (over = {}) => jsonOf({ reason: "r", hunks: [{ pi: ["a"], agy: ["b"], before: "x", after: null, why: "w", ...over }] });
	const noBefore = jsonOf({ reason: "r", hunks: [{ pi: ["a"], agy: ["b"], after: null, why: "w" }] });
	const noAfter = jsonOf({ reason: "r", hunks: [{ pi: ["a"], agy: ["b"], before: null, why: "w" }] });
	for (const bad of ["", "[]", "{not json", jsonOf({ reason: "", hunks: [] }), jsonOf({ reason: "r", hunks: "x" }), hunk({ pi: "a" }), hunk({ agy: [1] }), hunk({ pi: ["a\nb"] }), hunk({ agy: ["a\0b"] }), hunk({ pi: ["a\rb"] }), hunk({ pi: [], agy: [] }), hunk({ pi: ["same"], agy: ["same"] }), hunk({ why: " " }), hunk({ more: 1 }), hunk({ before: 1 }), hunk({ after: ["x"] }), hunk({ before: "a\nb" }), noBefore, noAfter, jsonOf({ reason: "r", hunks: [], more: 1 }), jsonOf({ reason: "r", hunks: ["x"] })]) {
		assert.ok(parseAllow(bad).error, JSON.stringify(bad));
	}
	assert.ok(parseAllow(jsonOf({ reason: "r", hunks: [{ pi: [], agy: ["\tkeeps the tab, 한국어"], before: null, after: "다음 줄", why: "w" }] })).allow);
	const p = pair();
	fs.rmSync(path.join(p.pi, "parity/adapted/adapted-file.allow"));
	assert.ok(runParity({ root: p.pi, platform: "pi" }).failures.some((f) => f.startsWith("adapted-file: parity/adapted/adapted-file.allow: file is missing")));
});

test("manifest validation refuses bad ids, kinds, hashes, fields and paths", () => {
	const sha = "a".repeat(64);
	const good = { id: "e", kind: "same", pi: "a", agy: "b", sha256: sha };
	const wrap = (...entries) => ({ version: 1, entries });
	assert.deepEqual(manifestProblems(wrap(good)), []);
	assert.deepEqual(manifestProblems(wrap({ ...good, note: "a note" })), []);
	const bad = (entry, re) => assert.ok(manifestProblems(wrap(entry)).some((p) => re.test(p)), `${JSON.stringify(entry)} -> ${manifestProblems(wrap(entry)).join(" | ")}`);
	bad({ ...good, id: "Has Space" }, /id must match/);
	bad({ ...good, id: "" }, /id must match/);
	bad({ ...good, kind: "mirror" }, /kind must be one of/);
	bad({ ...good, sha256: "abc" }, /sha256 must be 64 hex/);
	bad({ ...good, sha256: sha.toUpperCase() }, /sha256 must be 64 hex/);
	bad({ ...good, sha256: undefined }, /sha256 must be 64 hex/);
	bad({ ...good, typo: 1 }, /unknown field "typo"/);
	bad({ ...good, note: 123 }, /note must be a string/);
	bad({ ...good, reason: "x" }, /unknown field "reason" for kind same/);
	bad({ ...good, pi: "../x" }, /\.\. segment/);
	bad({ ...good, pi: "a/../x" }, /\.\. segment/);
	bad({ ...good, pi: "/etc/passwd" }, /absolute/);
	bad({ ...good, pi: "C:/x" }, /absolute/);
	bad({ ...good, pi: "a\\b" }, /backslash/);
	bad({ ...good, pi: "a//b" }, /empty, \. or \.\. segment/);
	bad({ ...good, pi: "./a" }, /empty, \. or \.\. segment/);
	bad({ ...good, pi: "a/" }, /empty, \. or \.\. segment/);
	bad({ ...good, pi: "a\0b" }, /NUL/);
	bad({ ...good, pi: "" }, /path is empty/);
	bad({ ...good, pi: undefined }, /must be a path or/);
	bad({ ...good, pi: { path: "a", to: "x" } }, /to needs/);
	bad({ ...good, pi: { path: "a", from: "" } }, /from must be a non-empty string/);
	bad({ ...good, pi: { path: "a", extra: 1 } }, /unknown field "extra"/);
	bad({ id: "e", kind: "independent", pi: "a", agy: "b" }, /independent needs a reason/);
	bad({ id: "e", kind: "adapted", pi: "a", agy: "b", piSha256: sha }, /agySha256 must be 64 hex/);
	assert.ok(manifestProblems(wrap(good, good)).some((p) => /duplicate id/.test(p)));
	const withCoverage = (coverage) => manifestProblems({ version: 1, entries: [good], coverage });
	assert.deepEqual(withCoverage({ agy: [{ dir: "core", ext: ".ts" }] }), []);
	assert.ok(withCoverage({ windows: [] }).some((p) => /coverage/.test(p)));
	assert.ok(withCoverage({ agy: [{ dir: "../core", ext: ".ts" }] }).some((p) => /\.\. segment/.test(p)));
	for (const c of [{ dir: "core", ext: "ts" }, { dir: "core", ext: "." }, { dir: "core", ext: ".ts", typo: 1 }, { dir: "core" }, "core"]) assert.ok(withCoverage({ agy: [c] }).length > 0, JSON.stringify(c));
	assert.ok(manifestProblems({ version: 1, entries: [good], extra: 1 }).some((p) => /unknown field "extra"/.test(p)));
	assert.deepEqual(manifestProblems(null), ["manifest is not an object"]);
	assert.deepEqual(manifestProblems([]), ["manifest is not an object"]);
	assert.ok(manifestProblems({ version: 1, entries: {} }).some((p) => /not an array/.test(p)));
	assert.ok(manifestProblems(wrap("text")).some((p) => /not an object/.test(p)));
	assert.ok(manifestProblems({ version: 2, entries: [] }).some((p) => /version must be 1/.test(p)));
});

test("pathProblem accepts plain relative paths with / only", () => {
	for (const ok of ["a", "a/b.ts", ".github/workflows/test.yml", "a b/c d", "한국어/파일.md"]) assert.equal(pathProblem(ok), undefined, ok);
	for (const bad of ["", "..", "a/..", "../a", "/a", "a\\b", "c:x", "a//b", "a/./b", "a\0"]) assert.ok(pathProblem(bad), JSON.stringify(bad));
	assert.ok(pathProblem(42));
});

test("a manifest path that leaves the repository through a link, or has the wrong letter case, is refused", () => {
	const p = pair();
	const outside = tmp("outside");
	put(outside, "secret.txt", "s\n");
	assert.match(readSide(p.pi, "missing/none.txt").error, /missing: missing\/none\.txt/);
	const linked = link(outside, path.join(p.pi, "escape"));
	if (linked) assert.match(readSide(p.pi, "escape/secret.txt").error, /leaves the repository through a link/);
	// a path whose letters differ from the file on disk must not pass on a case-insensitive disk (Windows, macOS)
	// and then fail on Linux CI: it is an error everywhere (on a case-sensitive disk the file is simply missing)
	const wrong = readSide(p.pi, "Shared/A.txt");
	assert.match(wrong.error, /differs in letter case from shared\/a\.txt on disk|missing: Shared\/A\.txt/);
	assert.equal(readSide(p.pi, "shared/a.txt").error, undefined);
});

test("a broken manifest fails with its problems and checks nothing else", () => {
	const p = pair();
	put(p.pi, "parity/manifest.json", "{nope");
	assert.deepEqual(runParity({ root: p.pi, platform: "pi" }).failures, ["parity/manifest.json is not valid JSON"]);
	put(p.pi, "parity/manifest.json", jsonOf({ version: 1, entries: [{ id: "A", kind: "same" }] }));
	assert.ok(runParity({ root: p.pi, platform: "pi" }).failures.length >= 2);
	fs.rmSync(path.join(p.pi, "parity/manifest.json"));
	assert.deepEqual(runParity({ root: p.pi, platform: "pi" }).failures, ["parity/manifest.json is missing"]);
});

test("the sibling must be an existing repository of the other platform; only a repository without a manifest yet is reported, not failed", () => {
	const p = pair();
	assert.ok(runParity({ root: p.pi, platform: "pi", sibling: p.pi }).failures.some((f) => /another pi repository/.test(f)));
	const typo = runParity({ root: p.pi, platform: "pi", sibling: path.join(p.base, "does-not-exist-typo") });
	assert.equal(typo.ok, false);
	assert.match(typo.failures[0], /does-not-exist-typo is not a folder/);
	const notRepo = tmp("notrepo");
	const unknown = runParity({ root: p.pi, platform: "pi", sibling: notRepo });
	assert.equal(unknown.ok, false);
	assert.match(unknown.failures[0], /is not a agy repository|is not an? agy repository/);
	put(notRepo, "package.json", jsonOf({ name: "something-else" }));
	assert.equal(runParity({ root: p.pi, platform: "pi", sibling: notRepo }).ok, false);
	const bare = tmp("bare");
	put(bare, "package.json", jsonOf({ name: "xiegent-agy" }));
	const r = runParity({ root: p.pi, platform: "pi", sibling: bare });
	assert.deepEqual(r.failures, []);
	assert.equal(r.compared, false);
	assert.equal(r.unverified.length, 1);
	assert.match(r.unverified[0], /^미확인: 형제 저장소 비교 못 함/);
});

test("platformOf reads the package name; an unknown repository needs --platform", () => {
	const p = pair();
	assert.equal(platformOf(p.pi), "pi");
	assert.equal(platformOf(p.agy), "agy");
	assert.equal(platformOf(p.base), undefined);
	put(p.base, "package.json", "{bad");
	assert.equal(platformOf(p.base), undefined);
	const r = runParity({ root: p.base });
	assert.equal(r.ok, false);
	assert.match(r.failures[0], /cannot tell the platform/);
});

test("coverage: an unlisted file under a listed folder warns, and fails with strictCoverage", () => {
	const p = pair();
	put(p.agy, "lib/new.txt", "new\n");
	const warn = runParity({ root: p.agy, platform: "agy" });
	assert.deepEqual(warn.failures, []);
	assert.deepEqual(warn.warnings, ["1 .txt file(s) under lib/ are not in the manifest: lib/new.txt"]);
	const strict = runParity({ root: p.agy, platform: "agy", strictCoverage: true });
	assert.equal(strict.ok, false);
	assert.ok(strict.failures.some((f) => /lib\/new\.txt/.test(f)));
	assert.deepEqual(runParity({ root: p.pi, platform: "pi" }).warnings, [], "the pi side lists no coverage folder");
});

test("#63 coverage: a missing coverage dir or a file at that path warns, and fails with strictCoverage", () => {
	for (const [label, setup] of [
		["missing dir", () => {}],
		["file instead of dir", (agy) => put(agy, "ghost", "not a folder\n")],
	]) {
		const p = pair();
		setup(p.agy);
		const m = JSON.parse(read(p.agy, "parity/manifest.json"));
		m.coverage.agy.push({ dir: "ghost", ext: ".ts" });
		put(p.agy, "parity/manifest.json", JSON.stringify(m, null, 2));

		const warn = runParity({ root: p.agy, platform: "agy" });
		assert.equal(warn.ok, true, `${label}: non-strict mode warns only: ${JSON.stringify(warn)}`);
		assert.ok(
			warn.warnings.some((w) => w.includes("ghost")),
			`${label}: expected warning naming ghost, got ${JSON.stringify(warn.warnings)}`,
		);

		const strict = runParity({ root: p.agy, platform: "agy", strictCoverage: true });
		assert.equal(strict.ok, false, `${label}: strictCoverage must fail`);
		assert.ok(
			strict.failures.some((f) => f.includes("ghost")),
			`${label}: expected failure naming ghost, got ${JSON.stringify(strict.failures)}`,
		);
	}
});

test("--update writes the hashes only when every entry is allowed to be pinned", () => {
	const p = pair();
	put(p.agy, "lib/a.txt", "one\nTWO\nthree\n");
	const before = read(p.pi, "parity/manifest.json");
	const r = updateManifest({ root: p.pi, platform: "pi", sibling: p.agy });
	assert.deepEqual(r.changed, []);
	assert.equal(r.errors.length, 1);
	assert.match(r.errors[0], /^same-file: pi and agy differ \(first difference at line 2.*\); make them equal first/);
	assert.equal(read(p.pi, "parity/manifest.json"), before, "nothing is written when an entry is refused");
	put(p.agy, "lib/a.txt", "one\ntwo\nthree\n");
	put(p.pi, "shared/b.txt", "l1\nPI-LINE\nl3\n\n");
	put(p.agy, "lib/b.txt", "l1\nAGY-LINE\nl3\n\n");
	const ok = updateManifest({ root: p.pi, platform: "pi", sibling: p.agy });
	assert.deepEqual(ok, { changed: ["adapted-file"], errors: [] });
	assert.equal(JSON.parse(read(p.pi, "parity/manifest.json")).entries[1].piSha256, readSide(p.pi, "shared/b.txt").digest);
	assert.equal(updateManifest({ root: p.pi, platform: "pi", sibling: p.agy }).changed.length, 0, "a second run changes nothing");
	assert.ok(updateManifest({ root: p.pi, platform: "pi", sibling: p.pi }).errors[0].includes("another pi repository"));
	assert.match(updateManifest({ root: p.pi, platform: "pi", sibling: path.join(p.base, "typo") }).errors[0], /is not an xiegent repository/);
});

test("--update does not pin an adapted entry whose drift the allow file does not list", () => {
	const p = pair();
	put(p.pi, "shared/b.txt", "l1 drifted\nPI-LINE\nl3\n");
	const before = read(p.pi, "parity/manifest.json");
	const r = updateManifest({ root: p.pi, platform: "pi", sibling: p.agy });
	assert.deepEqual(r.changed, []);
	assert.ok(r.errors.some((e) => e.startsWith('adapted-file: 1 differing hunk(s) are not in parity/adapted/adapted-file.allow: pi line 1 "l1 drifted ⏎ PI-LINE"')), r.errors.join("\n"));
	assert.equal(read(p.pi, "parity/manifest.json"), before, "nothing is written");
	assert.deepEqual(failedIds(runParity({ root: p.pi, platform: "pi" })), ["adapted-file"], "so the lone check still fails on the pinned hash");
	// an allow file that is missing or broken also refuses the update
	put(p.pi, "shared/b.txt", "l1\nPI-LINE\nl3\n");
	fs.rmSync(path.join(p.pi, "parity/adapted/adapted-file.allow"));
	assert.ok(updateManifest({ root: p.pi, platform: "pi", sibling: p.agy }).errors.some((e) => /adapted-file\.allow: file is missing/.test(e)));
});

test("--suggest-allow prints the differing hunks of an adapted entry with a TODO reason", () => {
	const p = pair();
	const r = suggestAllow({ root: p.pi, platform: "pi", sibling: p.agy, id: "adapted-file" });
	assert.deepEqual(JSON.parse(r.text), { reason: "TODO", hunks: [{ pi: ["PI-LINE"], agy: ["AGY-LINE"], before: "l1", after: "l3", why: "TODO" }] });
	assert.deepEqual(parseAllow(r.text).error, undefined);
	const filled = JSON.parse(r.text);
	filled.reason = "filled in";
	for (const h of filled.hunks) h.why = "filled in";
	for (const root of [p.pi, p.agy]) put(root, "parity/adapted/adapted-file.allow", jsonOf(filled));
	assert.deepEqual(run(p).failures, [], "the suggested hunks, with their reasons filled in, are exactly the ones the check wants");
	assert.match(suggestAllow({ root: p.pi, platform: "pi", sibling: p.pi, id: "adapted-file" }).error, /--sibling is another pi repository/);
	assert.match(suggestAllow({ root: p.pi, platform: "pi", sibling: p.agy, id: "nope" }).error, /no entry nope/);
	assert.ok(suggestAllow({ root: p.pi, platform: "pi", sibling: p.agy, id: "same-folder" }).error);
	assert.match(suggestAllow({ root: p.pi, platform: "pi", sibling: path.join(p.base, "typo"), id: "adapted-file" }).error, /is not a folder/);
});

test("a diff too large to compute is a FAIL line or an error value, never an uncaught exception", () => {
	const x = Array.from({ length: 4500 }, (_, i) => `a${i}`).join("\n");
	const y = Array.from({ length: 4500 }, (_, i) => `b${i}`).join("\n");
	const p = adaptedPair(`${x}\n`, `${y}\n`, ALLOW_B);
	assert.match(suggestAllow({ root: p.pi, platform: "pi", sibling: p.agy, id: "adapted-file" }).error, /^adapted-file: files differ in too many lines to compare \(4500 x 4500\)/);
	assert.ok(run(p).failures.some((f) => f.startsWith("adapted-file: files differ in too many lines to compare")));
	const cli = spawnSync(process.execPath, [script, "--root", p.pi, "--platform", "pi", "--sibling", p.agy, "--suggest-allow", "adapted-file"], { encoding: "utf8" });
	assert.equal(cli.status, 1);
	assert.match(cli.stderr, /^parity: adapted-file: files differ in too many lines to compare/);
	assert.doesNotMatch(cli.stderr, /\bat \w+.*:\d+:\d+/, "no stack trace");
});

test("diffHunks groups the changed lines into hunks", () => {
	assert.deepEqual(diffHunks("a\nb\nc\n", "a\nb\nc\n"), []);
	assert.deepEqual(diffHunks("a\nb\nc\n", "a\nX\nc\n"), [{ aLine: 2, bLine: 2, a: ["b"], b: ["X"], before: "a", after: "c" }]);
	assert.deepEqual(diffHunks("a\nc\n", "a\nb\nc\n"), [{ aLine: 2, bLine: 2, a: [], b: ["b"], before: "a", after: "c" }]);
	assert.deepEqual(diffHunks("", "x\n"), [{ aLine: 1, bLine: 1, a: [], b: ["x"], before: null, after: null }]);
	assert.deepEqual(diffHunks("a\nb\nc\nd\ne\n", "a\nB\nc\nD\ne\n").map((h) => [h.a, h.b, h.before, h.after]), [[["b"], ["B"], "a", "c"], [["d"], ["D"], "c", "e"]], "a common line between two changes makes two hunks");
	const moved = diffHunks("a\nb\nc\nd\n", "d\na\nb\nc\n");
	assert.equal(moved.length, 2, "a moved line is one removal and one addition, two hunks");
	assert.deepEqual(diffHunks("a\nb\n", "a\nb"), [{ aLine: 3, bLine: 3, a: [], b: ["\n(no newline at end of file)"], before: "b", after: null }], "a missing final newline is a line of its own");
	assert.deepEqual(diffHunks("a\nb\n", "a\nb\n\n"), [{ aLine: 3, bLine: 3, a: [], b: [""], before: "b", after: null }], "a blank line at the end is another");
	const big = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n");
	assert.deepEqual(diffHunks(big, big.replace("line 1500", "line 1500 changed")), [{ aLine: 1501, bLine: 1501, a: ["line 1500"], b: ["line 1500 changed"], before: "line 1499", after: "line 1501" }]);
	const x = Array.from({ length: 5000 }, (_, i) => `a${i}`).join("\n");
	const y = Array.from({ length: 5000 }, (_, i) => `b${i}`).join("\n");
	assert.throws(() => diffHunks(x, y), /too many lines/);
});

// Item 187: xiegent-agy is archived (12-05), so a `same` file may change in pi alone. --update without
// --sibling pins this repository's side and leaves the other side's hash as it was.
test("item 187: a pi-only change to a same file fails alone until --update without --sibling pins it", () => {
	const p = pair();
	put(p.pi, "shared/a.txt", "one\ntwo\nthree\nfour\n");
	const before = runParity({ root: p.pi, platform: "pi" });
	assert.deepEqual(failedIds(before), ["same-file"]);
	assert.match(before.failures[0], /run parity:check -- --update\b(?! --sibling)/, before.failures[0]);
	assert.doesNotMatch(before.failures[0], /must change in both repositories/);
	const upd = updateManifest({ root: p.pi, platform: "pi" });
	assert.deepEqual(upd, { changed: ["same-file"], errors: [] });
	const m = JSON.parse(read(p.pi, "parity/manifest.json"));
	assert.equal(m.entries[0].sha256, readSide(p.pi, "shared/a.txt").digest);
	assert.deepEqual(runParity({ root: p.pi, platform: "pi", strictCoverage: true }).failures, []);
	assert.deepEqual(updateManifest({ root: p.pi, platform: "pi" }), { changed: [], errors: [] }, "a second run changes nothing");
	assert.equal(read(p.agy, "parity/manifest.json"), jsonOf(p.manifest), "the sibling is never written");
});

test("item 187: --update without --sibling pins only this side of an adapted entry, and a block or folder entry too", () => {
	const p = pair();
	put(p.pi, "shared/b.txt", "l1\nPI-LINE changed\nl3\n");
	put(p.pi, "big.ts", BIG_TS.replace("const a = 1;", "const a = 2;"));
	put(p.pi, "skills/s/notes/n.md", "n2\n");
	assert.deepEqual(failedIds(runParity({ root: p.pi, platform: "pi" })).sort(), ["adapted-file", "same-block", "same-folder"]);
	const upd = updateManifest({ root: p.pi, platform: "pi" });
	assert.deepEqual(upd.errors, []);
	assert.deepEqual(upd.changed.sort(), ["adapted-file", "same-block", "same-folder"]);
	const m = JSON.parse(read(p.pi, "parity/manifest.json"));
	assert.equal(m.entries[1].piSha256, readSide(p.pi, "shared/b.txt").digest);
	assert.equal(m.entries[1].agySha256, p.manifest.entries[1].agySha256, "the agy hash stays as it was");
	assert.deepEqual(runParity({ root: p.pi, platform: "pi" }).failures, []);
});

test("item 187: --update without --sibling writes nothing when a side cannot be read", () => {
	const p = pair();
	put(p.pi, "shared/a.txt", "changed\n");
	fs.rmSync(path.join(p.pi, "skills", "s"), { recursive: true });
	const before = read(p.pi, "parity/manifest.json");
	const upd = updateManifest({ root: p.pi, platform: "pi" });
	assert.ok(upd.errors.some((e) => e.startsWith("same-folder:")), upd.errors.join("\n"));
	assert.equal(read(p.pi, "parity/manifest.json"), before, "nothing written");
});

test("item 187: the command line --update works without --sibling", () => {
	const p = pair();
	put(p.pi, "shared/a.txt", "one\ntwo\nthree\nfour\n");
	const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
	assert.equal(cli("--root", p.pi).status, 1);
	const upd = cli("--root", p.pi, "--update");
	assert.equal(upd.status, 0, upd.stderr);
	assert.match(upd.stdout, /^parity: updated 1 entry: same-file \(this repository only\)\n$/);
	const ok = cli("--root", p.pi, "--strict-coverage");
	assert.equal(ok.status, 0, ok.stderr);
});

test("the command line: exit codes, output and refused arguments", () => {
	const p = pair();
	const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
	const ok = cli("--root", p.pi, "--platform", "pi", "--sibling", p.agy);
	assert.equal(ok.status, 0, ok.stderr);
	assert.match(ok.stdout, /^parity: ok \(5 entries, compared with the sibling repository\)\n$/);
	assert.equal(cli("--root", p.pi).status, 0, "the platform comes from package.json");
	put(p.agy, "lib/a.txt", "one\nTWO\nthree\n");
	const bad = cli("--root", p.pi, "--sibling", p.agy);
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /^FAIL same-file: pi and agy differ/m);
	assert.match(bad.stderr, /parity: 1 failure\(s\)/);
	const unknown = cli("--root", p.pi, "--frobnicate");
	assert.equal(unknown.status, 1);
	assert.match(unknown.stderr, /unknown argument "--frobnicate"/);
	assert.equal(cli("--root", p.pi, "--platform", "windows").status, 1);
	assert.match(cli("--sibling").stderr, /--sibling needs a value/);
	assert.match(cli("--root", p.pi, "--suggest-allow", "adapted-file").stderr, /--suggest-allow needs --sibling/);
	const missing = cli("--root", p.pi, "--sibling", path.join(p.base, "no-such-repo"));
	assert.equal(missing.status, 1, "a mistyped sibling path is a failure, not a pass");
	assert.match(missing.stderr, /no-such-repo is not a folder/);
	const bare = tmp("bare");
	put(bare, "package.json", jsonOf({ name: "xiegent-agy" }));
	const note = cli("--root", p.pi, "--sibling", bare);
	assert.equal(note.status, 0);
	assert.match(note.stdout, /^미확인: 형제 저장소 비교 못 함/m);
});

test("the command line checks when started through a link or a junction to the script", () => {
	const p = pair();
	const holder = tmp("linkhome");
	const linked = link(repo, path.join(holder, "repo-link"));
	if (!linked) return; // this platform cannot make a link here
	put(p.pi, "shared/a.txt", "one\ntwo\nCHANGED\n");
	const viaLink = spawnSync(process.execPath, [path.join(linked, "scripts", "parity-check.mjs"), "--root", p.pi, "--platform", "pi"], { encoding: "utf8" });
	assert.equal(viaLink.status, 1, `a run through a link must still check: ${viaLink.stdout}${viaLink.stderr}`);
	assert.match(viaLink.stderr, /^FAIL same-file: /m);
	const direct = spawnSync(process.execPath, [script, "--root", p.pi, "--platform", "pi"], { encoding: "utf8" });
	assert.equal(direct.status, viaLink.status);
});

test("main() reports through its callbacks and never exits the process", () => {
	const p = pair();
	let out = "";
	let err = "";
	const io = { out: (s) => (out += s), err: (s) => (err += s) };
	assert.equal(main(["--root", p.pi, "--sibling", p.agy], io), 0);
	assert.match(out, /parity: ok/);
	assert.equal(err, "");
	out = "";
	assert.equal(main(["--root", p.agy, "--sibling", p.pi, "--suggest-allow", "adapted-file"], io), 0);
	assert.deepEqual(JSON.parse(out).hunks.map((h) => [h.pi, h.agy]), [[["PI-LINE"], ["AGY-LINE"]]]);
	assert.equal(main(["--root", p.pi, "--update", "--sibling", p.agy], io), 0);
	assert.match(out, /manifest already current/);
	put(p.agy, "lib/a.txt", "x\n");
	assert.equal(main(["--root", p.pi, "--update", "--sibling", p.agy], io), 1);
	assert.match(err, /nothing written/);
});

// ---- platform-only entries and folder / file coverage rules ----

/** Rewrites the manifest of both repositories of a pair from the base one: extra entries added, coverage replaced when given. */
function withManifest(p, { entries = [], coverage }) {
	const m = structuredClone(p.manifest);
	m.entries.push(...entries);
	if (coverage !== undefined) m.coverage = coverage;
	for (const root of [p.pi, p.agy]) put(root, "parity/manifest.json", jsonOf(m));
	return m;
}
const onlyAgy = (id, at, reason = "an agy-only thing") => ({ id, kind: "platform-only", platform: "agy", path: at, reason });
const strictOf = (root, platform) => runParity({ root, platform, strictCoverage: true });

test("platform-only: a path that exists only in its platform's repository passes, alone and in both directions", () => {
	const p = pair();
	put(p.agy, "skills/only-agy/SKILL.md", "# only agy\n");
	withManifest(p, { entries: [onlyAgy("skill-only-agy", "skills/only-agy")] });
	for (const [root, platform, sibling] of [[p.pi, "pi", p.agy], [p.agy, "agy", p.pi]]) {
		assert.deepEqual(runParity({ root, platform }).failures, [], `${platform} alone`);
		const both = runParity({ root, platform, sibling });
		assert.deepEqual(both.failures, [], `${platform} with the sibling`);
		assert.equal(both.entries, 6);
	}
});

test("platform-only: missing in its own repository fails there; present in both repositories fails the comparison", () => {
	const p = pair();
	withManifest(p, { entries: [onlyAgy("skill-only-agy", "skills/only-agy")] });
	const alone = runParity({ root: p.agy, platform: "agy" });
	assert.deepEqual(alone.failures, ["skill-only-agy: agy side: missing: skills/only-agy"]);
	assert.deepEqual(runParity({ root: p.pi, platform: "pi" }).failures, [], "the other platform has nothing to check");
	assert.ok(run(p).failures.includes("skill-only-agy: agy side: missing: skills/only-agy"), "the comparison says the owner lacks it");
	put(p.agy, "skills/only-agy/SKILL.md", "# only agy\n");
	assert.deepEqual(run(p).failures, []);
	put(p.pi, "skills/only-agy/SKILL.md", "# now pi has one too\n");
	const both = run(p);
	assert.deepEqual(both.failures, ["skill-only-agy: skills/only-agy exists in both repositories; list it as same, adapted or independent, not platform-only"]);
	assert.deepEqual(runParity({ root: p.agy, platform: "agy", sibling: p.pi }).failures, both.failures, "the same sentence from the owner's side");
});

test("platform-only: the entry of one platform whose path only the other platform has fails on the named platform", () => {
	const p = pair();
	put(p.agy, "lib/lonely.txt", "x\n");
	withManifest(p, { entries: [{ id: "lonely", kind: "platform-only", platform: "pi", path: "lib/lonely.txt", reason: "claimed for pi" }] });
	assert.deepEqual(runParity({ root: p.pi, platform: "pi" }).failures, ["lonely: pi side: missing: lib/lonely.txt"]);
	assert.deepEqual(runParity({ root: p.agy, platform: "agy" }).failures, []);
});

test("platform-only entries and coverage rules are validated", () => {
	const good = { id: "e", kind: "platform-only", platform: "agy", path: "x/y", reason: "why" };
	const wrap = (...entries) => ({ version: 1, entries });
	assert.deepEqual(manifestProblems(wrap(good)), []);
	assert.deepEqual(manifestProblems(wrap({ ...good, note: "a note" })), []);
	const bad = (entry, re) => assert.ok(manifestProblems(wrap(entry)).some((q) => re.test(q)), `${JSON.stringify(entry)} -> ${manifestProblems(wrap(entry)).join(" | ")}`);
	bad({ ...good, platform: "windows" }, /platform must be pi or agy/);
	bad({ ...good, platform: undefined }, /platform must be pi or agy/);
	bad({ ...good, reason: " " }, /platform-only needs a reason/);
	bad({ ...good, reason: undefined }, /platform-only needs a reason/);
	bad({ ...good, path: "../x" }, /\.\. segment/);
	bad({ ...good, path: "/abs" }, /absolute/);
	bad({ ...good, path: "a\\b" }, /backslash/);
	bad({ ...good, path: undefined }, /path is empty/);
	bad({ ...good, pi: "a" }, /unknown field "pi" for kind platform-only/);
	bad({ ...good, sha256: "x" }, /unknown field "sha256" for kind platform-only/);
	bad({ ...good, note: 1 }, /note must be a string/);
	const withCoverage = (coverage) => manifestProblems({ version: 1, entries: [good], coverage });
	assert.deepEqual(withCoverage({ agy: [{ dir: "core", ext: ".ts" }, { dir: "skills", folders: true }, { dir: "config", files: true }], pi: [{ dir: "skills", folders: true }] }), []);
	for (const rule of [{ dir: "s", folders: false }, { dir: "s", folders: "yes" }, { dir: "s", files: 1 }, { dir: "s" }, { dir: "s", ext: ".ts", folders: true }, { dir: "s", files: true, folders: true }, { dir: "s", folders: true, extra: 1 }, { dir: "../s", folders: true }, { folders: true }, { dir: "s", ext: "ts" }, "skills"]) {
		assert.ok(withCoverage({ agy: [rule] }).length > 0, JSON.stringify(rule));
	}
});

test("coverage folders: a folder directly in dir must be listed; a folder that only shares a name prefix with a listed one is not", () => {
	const p = pair();
	const coverage = { agy: [{ dir: "skills", folders: true }], pi: [{ dir: "skills", folders: true }] };
	withManifest(p, { coverage });
	assert.deepEqual(strictOf(p.agy, "agy").failures, [], "skills/s is listed (same-folder)");
	put(p.agy, "skills/README.md", "a file, not a folder\n");
	assert.deepEqual(strictOf(p.agy, "agy").failures, [], "a file does not count for a folders rule");
	put(p.agy, "skills/s2/SKILL.md", "x\n"); // skills/s is listed, skills/s2 only starts with the same letters
	const warn = runParity({ root: p.agy, platform: "agy" });
	assert.deepEqual(warn.failures, []);
	assert.deepEqual(warn.warnings, ["1 folder(s) under skills/ are not in the manifest: skills/s2"]);
	const strict = strictOf(p.agy, "agy");
	assert.equal(strict.ok, false);
	assert.deepEqual(strict.failures, ["1 folder(s) under skills/ are not in the manifest: skills/s2"]);
	assert.deepEqual(strictOf(p.pi, "pi").failures, [], "the pi tree has no such folder");
	withManifest(p, { coverage, entries: [onlyAgy("skill-s2", "skills/s2")] });
	assert.deepEqual(strictOf(p.agy, "agy").failures, [], "a platform-only entry accounts for it");
	assert.deepEqual(strictOf(p.pi, "pi").failures, [], "and costs the other platform nothing");
});

test("coverage files: a file directly in dir must be listed; files in sub-folders are not items", () => {
	const p = pair();
	put(p.agy, "config/a.md", "a\n");
	put(p.agy, "config/b.md", "b\n");
	put(p.agy, "config/sub/c.md", "c\n");
	const coverage = { agy: [{ dir: "config", files: true }] };
	withManifest(p, { coverage, entries: [onlyAgy("config-a", "config/a.md")] });
	const warn = runParity({ root: p.agy, platform: "agy" });
	assert.deepEqual(warn.warnings, ["1 file(s) under config/ are not in the manifest: config/b.md"]);
	assert.equal(strictOf(p.agy, "agy").ok, false);
	withManifest(p, { coverage, entries: [onlyAgy("config-a", "config/a.md"), onlyAgy("config-b", "config/b.md")] });
	assert.deepEqual(strictOf(p.agy, "agy").failures, []);
	assert.deepEqual(runParity({ root: p.agy, platform: "agy" }).warnings, []);
});

test("coverage ext: an entry for a folder accounts for the files below it, an entry for a similar name does not", () => {
	const p = pair();
	withManifest(p, { coverage: { agy: [{ dir: "skills", ext: ".md" }], pi: [{ dir: "skills", ext: ".md" }] } });
	assert.deepEqual(strictOf(p.agy, "agy").failures, [], "skills/s/SKILL.md and skills/s/notes/n.md sit below the listed folder skills/s");
	put(p.agy, "skills/s-extra/SKILL.md", "x\n");
	assert.deepEqual(strictOf(p.agy, "agy").failures, ["1 .md file(s) under skills/ are not in the manifest: skills/s-extra/SKILL.md"]);
});

test("coverage: a link in a covered place is an item that must be listed, for the ext, folders and files rules (security review F1)", (t) => {
	const p = pair();
	const outside = path.join(tmp("outside"), "target");
	fs.mkdirSync(outside, { recursive: true });
	const at = (rel) => {
		const abs = path.join(p.agy, ...rel.split("/"));
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		return abs;
	};
	if (link(outside, at("core/linked.ts")) === undefined) return t.skip("this platform cannot make a link");
	link(outside, at("core/sub/nested.ts"));
	link(outside, at("core/linked-folder"));
	link(outside, at("skills/linked-skill"));
	link(outside, at("config/linked.json"));
	withManifest(p, { coverage: { agy: [{ dir: "core", ext: ".ts" }, { dir: "skills", folders: true }, { dir: "config", files: true }] } });
	const strict = strictOf(p.agy, "agy");
	assert.equal(strict.ok, false);
	const said = strict.failures.join("\n");
	for (const name of ["core/linked.ts", "core/sub/nested.ts", "core/linked-folder", "skills/linked-skill", "config/linked.json"]) assert.ok(said.includes(name), `${name} is named in: ${said}`);
	const warn = runParity({ root: p.agy, platform: "agy" });
	assert.ok(warn.warnings.join("\n").includes("core/linked.ts"), "without --strict-coverage it is a warning");
	assert.ok(!warn.failures.join("\n").includes("linked"), "and not a failure");
	// The other platform has no such places, so a link there costs it nothing.
	assert.deepEqual(strictOf(p.pi, "pi").failures, []);
});

test("the command line: --strict-coverage exits 1 and names the unlisted item, without it the item only warns", () => {
	const p = pair();
	withManifest(p, { coverage: { agy: [{ dir: "skills", folders: true }] } });
	put(p.agy, "skills/brand-new/SKILL.md", "x\n");
	const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
	const lax = cli("--root", p.agy);
	assert.equal(lax.status, 0, lax.stderr);
	assert.match(lax.stdout, /^warn 1 folder\(s\) under skills\/ are not in the manifest: skills\/brand-new$/m);
	const strict = cli("--root", p.agy, "--strict-coverage");
	assert.equal(strict.status, 1);
	assert.match(strict.stderr, /^FAIL 1 folder\(s\) under skills\/ are not in the manifest: skills\/brand-new$/m);
	assert.equal(cli("--root", p.pi, "--strict-coverage").status, 0, "the pi tree of the pair is complete");
});

test("--update and --suggest-allow leave a platform-only entry alone and report it plainly", () => {
	const p = pair();
	put(p.agy, "skills/only-agy/SKILL.md", "x\n");
	withManifest(p, { entries: [onlyAgy("skill-only-agy", "skills/only-agy")] });
	assert.deepEqual(updateManifest({ root: p.pi, platform: "pi", sibling: p.agy }), { changed: [], errors: [] });
	assert.deepEqual(updateManifest({ root: p.agy, platform: "agy", sibling: p.pi }), { changed: [], errors: [] });
	assert.match(suggestAllow({ root: p.pi, platform: "pi", sibling: p.agy, id: "skill-only-agy" }).error, /is a platform-only entry; an allow file belongs to an adapted one/);
});

// ---- this repository ----

const here = platformOf(repo);
const manifestOfRepo = () => JSON.parse(read(repo, "parity/manifest.json"));
/** The path of an entry in this repository's tree, or undefined when the entry belongs to the other platform only. */
const sideFile = (e) => (e.kind === "platform-only" ? (e.platform === here ? e.path : undefined) : typeof e[here] === "string" ? e[here] : e[here].path);
/** A temp copy of every file this repository lists in its manifest, plus parity/. */
function copyOfRepo(label) {
	const copy = tmp(label);
	for (const e of manifestOfRepo().entries) {
		const rel = sideFile(e);
		if (rel !== undefined) fs.cpSync(path.join(repo, ...rel.split("/")), path.join(copy, ...rel.split("/")), { recursive: true });
	}
	fs.cpSync(path.join(repo, "parity"), path.join(copy, "parity"), { recursive: true });
	return copy;
}

test("this repository's own manifest is current (parity:check alone passes)", () => {
	assert.ok(here, "package.json names the platform");
	const r = runParity({ root: repo, platform: here });
	assert.deepEqual(r.failures, []);
	assert.ok(r.entries > 20, "the manifest lists the shared files");
});

test("a temporary copy of this repository's shared files fails on one changed line in a same file", () => {
	const copy = copyOfRepo("self");
	assert.deepEqual(runParity({ root: copy, platform: here }).failures, [], "the unchanged copy passes");

	const victim = manifestOfRepo().entries.find((e) => e.kind === "same" && typeof e[here] === "string" && /\.(ts|mjs)$/.test(e[here]) && e[here] !== "scripts/parity-check.mjs");
	assert.ok(victim, "a same source file is listed");
	const file = path.join(copy, ...victim[here].split("/"));
	const lines = fs.readFileSync(file, "utf8").split("\n");
	const at = lines.findIndex((l) => l.trim() !== "" && !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/*"));
	lines[at] = `${lines[at]} `; // one line, one added space
	fs.writeFileSync(file, lines.join("\n"));
	const r = runParity({ root: copy, platform: here });
	assert.equal(r.ok, false);
	assert.ok(r.failures.some((f) => f.startsWith(`${victim.id}: ${victim[here]} changed since the manifest was written`)), r.failures.join("\n"));
	assert.equal(r.failures.length, 1, "only that entry fails");
});

test("a temporary copy fails when a folder entry of this repository changes by one line", () => {
	const copy = copyOfRepo("self2");
	const folder = manifestOfRepo().entries.find((e) => e.kind === "same" && typeof e[here] === "string" && fs.statSync(path.join(repo, e[here])).isDirectory());
	assert.ok(folder, "a same skill folder is listed");
	fs.appendFileSync(path.join(copy, ...folder[here].split("/"), "SKILL.md"), "one more line\n");
	assert.ok(runParity({ root: copy, platform: here }).failures.some((f) => f.startsWith(`${folder.id}:`)));
});

test("a temporary copy fails when a line inside a block entry of this repository changes, and not when a line outside it does", () => {
	const block = manifestOfRepo().entries.find((e) => e.kind === "same" && typeof e[here] === "object");
	assert.ok(block, "a same block entry is listed (the check-validate block)");
	const spec = block[here];
	const edit = (copy, pick) => {
		const file = path.join(copy, ...spec.path.split("/"));
		const lines = fs.readFileSync(file, "utf8").split("\n");
		const start = lines.findIndex((l) => l.startsWith(spec.from));
		const after = spec.to === undefined ? lines.length : start + 1 + lines.slice(start + 1).findIndex((l) => l.startsWith(spec.to));
		const at = pick(start, after, lines);
		lines[at] = `${lines[at]} `;
		fs.writeFileSync(file, lines.join("\n"));
	};
	const inside = copyOfRepo("block-in");
	edit(inside, (start, after, lines) => lines.findIndex((l, i) => i > start && i < after && l.trim() !== ""));
	const r = runParity({ root: inside, platform: here });
	assert.ok(r.failures.some((f) => f.startsWith(`${block.id}: ${spec.path} changed since the manifest was written`)), r.failures.join("\n"));
	const outside = copyOfRepo("block-out");
	edit(outside, (start) => lines0(outside, spec.path).findIndex((l, i) => i < start && l.trim() !== ""));
	assert.ok(!runParity({ root: outside, platform: here }).failures.some((f) => f.startsWith(`${block.id}:`)), "a line before the block is not the block");
});
function lines0(root, rel) {
	return fs.readFileSync(path.join(root, ...rel.split("/")), "utf8").split("\n");
}

test("a new shared file that the manifest does not list yet only warns, so other PRs that add one do not fail CI", () => {
	const manifest = manifestOfRepo();
	const copy = copyOfRepo("unlisted");
	const rules = manifest.coverage?.[here] ?? [];
	for (const c of rules) {
		const at = path.join(copy, ...c.dir.split("/"));
		// One new item for each rule: a file with the extension, a folder, or a file.
		if (c.ext !== undefined) {
			fs.mkdirSync(path.join(at, "brand-new-copy"), { recursive: true });
			fs.writeFileSync(path.join(at, "brand-new-copy", `unlisted${c.ext}`), "export const added = 1;\n");
		} else if (c.folders) fs.mkdirSync(path.join(at, "brand-new-folder"), { recursive: true });
		else fs.writeFileSync(path.join(at, "brand-new-file.txt"), "new\n");
	}
	const r = runParity({ root: copy, platform: here });
	assert.deepEqual(r.failures, [], "an unlisted item is not a failure");
	assert.equal(r.ok, true);
	assert.equal(r.warnings.length, rules.length, "one warning for each rule");
	for (const w of r.warnings) assert.match(w, /not in the manifest: .*(unlisted\.|brand-new-folder|brand-new-file\.txt)/);
	if (rules.length > 0) assert.equal(runParity({ root: copy, platform: here, strictCoverage: true }).ok, false, "only --strict-coverage makes it a failure");
	// the command line exits 0 with the warning
	const cli = spawnSync(process.execPath, [script, "--root", copy, "--platform", here], { encoding: "utf8" });
	assert.equal(cli.status, 0, cli.stderr);
	if (rules.length > 0) assert.match(cli.stdout, /^warn \d+ \S+ .*under .*not in the manifest/m);
	// and with --strict-coverage it exits 1 and names each unlisted item
	const strict = spawnSync(process.execPath, [script, "--root", copy, "--platform", here, "--strict-coverage"], { encoding: "utf8" });
	assert.equal(strict.status, rules.length > 0 ? 1 : 0, strict.stdout + strict.stderr);
	if (rules.length > 0) assert.match(strict.stderr, /^FAIL \d+ \S+ .*under .*not in the manifest/m);
});

test("this repository's own manifest is complete: strict coverage finds nothing unlisted", () => {
	const r = runParity({ root: repo, platform: here, strictCoverage: true });
	assert.deepEqual(r.failures, []);
	assert.deepEqual(r.warnings, []);
});

test("every adapted entry of this repository has a reasoned allow file, and every independent entry a reason", () => {
	for (const e of manifestOfRepo().entries) {
		if (e.kind === "adapted") {
			const parsed = parseAllow(read(repo, `parity/adapted/${e.id}.allow`));
			assert.ok(parsed.allow, `${e.id}: ${parsed.error}`);
			assert.ok(parsed.allow.hunks.length > 0, `${e.id}: an adapted entry lists at least one differing hunk`);
		}
		if (e.kind === "independent") assert.ok(e.reason.length > 20, `${e.id}: a reason`);
	}
});
