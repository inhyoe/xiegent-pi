// Feature table (spec 2.5, 2.6, 3.2 `feature`): parity/features.json says, per feature, what each platform
// has and where. Both repositories hold the same file (parity:check compares them); this test file is `same`
// in both and checks the side of the repository it runs in: the status words, and that every file the table
// names for this platform exists. A feature that a platform lacks or does only in part says why, and one that
// cannot be done on agy names its spec section 10 id.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const platform = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).name === "xiegent-agy" ? "agy" : "pi";
const table = JSON.parse(fs.readFileSync(path.join(repo, "parity", "features.json"), "utf8"));

const STATUS = ["yes", "partial", "none", "substitute", "impossible", "n/a"];
const NEEDS_FILES = new Set(["yes", "partial"]);
const NEEDS_NO_FILES = new Set(["none", "substitute", "impossible", "n/a"]);
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const X_RE = /^X\d{1,3}$/;
const sideKeys = (s) => Object.keys(s).sort().join(",");

/** The problems of one feature side, one line each (the shape rules both platforms' sides obey). */
function sideProblems(id, who, side) {
	const out = [];
	const at = `${id}.${who}`;
	if (typeof side !== "object" || side === null || Array.isArray(side)) return [`${at}: not an object`];
	for (const key of Object.keys(side)) if (!["status", "files", "x", "todo"].includes(key)) out.push(`${at}: unknown field ${JSON.stringify(key)}`);
	if (!STATUS.includes(side.status)) out.push(`${at}: status must be one of ${STATUS.join(", ")}`);
	if (!Array.isArray(side.files) || side.files.some((f) => typeof f !== "string" || f === "" || f.includes("\\") || f.startsWith("/") || f.split("/").includes(".."))) out.push(`${at}: files must be repo-relative paths with /`);
	else {
		if (NEEDS_FILES.has(side.status) && side.files.length === 0) out.push(`${at}: ${side.status} names the files that do it`);
		if (NEEDS_NO_FILES.has(side.status) && side.files.length > 0) out.push(`${at}: ${side.status} has no files of its own`);
		if (new Set(side.files).size !== side.files.length) out.push(`${at}: a file is listed twice`);
	}
	if (side.x !== undefined && !(typeof side.x === "string" && X_RE.test(side.x))) out.push(`${at}: x must be a spec section 10 id like X7`);
	if (side.status === "impossible" && side.x === undefined) out.push(`${at}: impossible names its spec section 10 id (x)`);
	if (side.todo !== undefined && !(typeof side.todo === "string" && side.todo.trim() !== "" && !side.todo.includes("\n"))) out.push(`${at}: todo must be one line`);
	if ((side.status === "partial" || side.status === "none") && side.todo === undefined) out.push(`${at}: ${side.status} says why in todo`);
	return out;
}

/** The problems of a feature table (features and commands), one line each. */
function tableProblems(t) {
	const out = [];
	if (typeof t !== "object" || t === null || Array.isArray(t) || sideKeys(t) !== "commands,features,version" || t.version !== 1) return ["the table is { version: 1, features, commands }"];
	for (const [section, byId] of [["features", t.features], ["commands", t.commands]]) {
		if (typeof byId !== "object" || byId === null || Array.isArray(byId) || Object.keys(byId).length === 0) {
			out.push(`${section}: not a non-empty object`);
			continue;
		}
		for (const [id, e] of Object.entries(byId)) {
			if (!ID_RE.test(id)) out.push(`${section}.${id}: id must be kebab-case`);
			if (typeof e !== "object" || e === null) {
				out.push(`${section}.${id}: not an object`);
				continue;
			}
			if (typeof e.title !== "string" || e.title.trim() === "") out.push(`${section}.${id}: needs a title`);
			if (section === "features") {
				for (const key of Object.keys(e)) if (!["title", "pi", "agy"].includes(key)) out.push(`${section}.${id}: unknown field ${JSON.stringify(key)}`);
				out.push(...sideProblems(id, "pi", e.pi), ...sideProblems(id, "agy", e.agy));
			} else {
				for (const key of Object.keys(e)) if (!["title", "pi", "agy"].includes(key)) out.push(`${section}.${id}: unknown field ${JSON.stringify(key)}`);
				for (const who of ["pi", "agy"]) {
					const c = e[who];
					if (typeof c !== "object" || c === null || sideKeys(c) !== "files,name" || typeof c.name !== "string" || c.name.trim() === "" || !Array.isArray(c.files) || c.files.some((f) => typeof f !== "string" || f === "" || f.includes("\\") || f.split("/").includes(".."))) out.push(`${section}.${id}.${who}: needs { name, files }`);
				}
			}
		}
	}
	return out;
}

test("the feature table has the documented shape", () => {
	assert.deepEqual(tableProblems(table), []);
	assert.ok(Object.keys(table.features).length >= 40, "the rows of spec 2.5");
	assert.ok(Object.keys(table.commands).length >= 8, "the rows of spec 2.6");
});

test("every file the table names for this platform exists in this repository", () => {
	const missing = [];
	for (const section of [table.features, table.commands]) for (const [id, e] of Object.entries(section)) for (const rel of e[platform].files) if (!fs.existsSync(path.join(repo, ...rel.split("/")))) missing.push(`${id}: ${rel}`);
	assert.deepEqual(missing, []);
});

test("a feature this platform has is not claimed missing, and one it lacks has no files (this platform's side)", () => {
	for (const [id, e] of Object.entries(table.features)) {
		const side = e[platform];
		if (side.status === "yes" || side.status === "partial") for (const rel of side.files) assert.ok(fs.statSync(path.join(repo, ...rel.split("/"))).isFile() || fs.statSync(path.join(repo, ...rel.split("/"))).isDirectory(), `${id}: ${rel}`);
		if (side.status === "none" || side.status === "impossible") assert.deepEqual(side.files, [], `${id}: nothing to point at`);
	}
});

test("the pi side names files only the pi repository has and the agy side only the agy repository's, by layout", () => {
	for (const [id, e] of Object.entries(table.features)) {
		for (const rel of e.pi.files) assert.ok(!rel.startsWith("hooks/") && !rel.startsWith("core/") && !rel.startsWith("mcp/"), `${id}: pi file ${rel} is in the agy layout`);
		for (const rel of e.agy.files) assert.ok(!rel.startsWith("extensions/"), `${id}: agy file ${rel} is in the pi layout`);
	}
});

test("shape rules refuse what they must: unknown status, missing files, impossible without an id, a gap without a reason", () => {
	const ok = { status: "yes", files: ["a.ts"] };
	assert.deepEqual(sideProblems("f", "pi", ok), []);
	assert.deepEqual(sideProblems("f", "pi", { status: "substitute", files: [] }), []);
	assert.deepEqual(sideProblems("f", "agy", { status: "impossible", files: [], x: "X1" }), []);
	assert.deepEqual(sideProblems("f", "agy", { status: "partial", files: ["a"], x: "X7", todo: "one line" }), []);
	const bad = (side, re) => assert.ok(sideProblems("f", "pi", side).some((p) => re.test(p)), JSON.stringify(side));
	bad({ status: "maybe", files: [] }, /status must be one of/);
	bad({ status: "yes", files: [] }, /names the files that do it/);
	bad({ status: "none", files: ["a"], todo: "x" }, /has no files of its own/);
	bad({ status: "impossible", files: [] }, /names its spec section 10 id/);
	bad({ status: "impossible", files: [], x: "7" }, /x must be a spec section 10 id/);
	bad({ status: "none", files: [] }, /says why in todo/);
	bad({ status: "partial", files: ["a"] }, /says why in todo/);
	bad({ status: "yes", files: ["../a"] }, /repo-relative/);
	bad({ status: "yes", files: ["a\\b"] }, /repo-relative/);
	bad({ status: "yes", files: ["/a"] }, /repo-relative/);
	bad({ status: "yes", files: ["a", "a"] }, /listed twice/);
	bad({ status: "yes", files: ["a"], todo: "two\nlines" }, /todo must be one line/);
	bad({ status: "yes", files: ["a"], extra: 1 }, /unknown field "extra"/);
	bad({ status: "yes" }, /repo-relative/);
	assert.deepEqual(sideProblems("f", "pi", null), ["f.pi: not an object"]);
	assert.deepEqual(sideProblems("f", "pi", []), ["f.pi: not an object"]);
	assert.ok(tableProblems({ version: 2, features: {}, commands: {} }).length > 0);
	assert.ok(tableProblems({ version: 1, features: { "Bad Id": { title: "t", pi: ok, agy: ok } }, commands: { c: { title: "t", pi: { name: "/c", files: [] }, agy: { name: "/c", files: [] } } } }).some((p) => /kebab-case/.test(p)));
	assert.ok(tableProblems({ version: 1, features: { f: { title: "t", pi: ok, agy: ok } }, commands: { c: { title: "t", pi: { name: "", files: [] }, agy: { name: "/c", files: [] } } } }).some((p) => /needs \{ name, files \}/.test(p)));
});
