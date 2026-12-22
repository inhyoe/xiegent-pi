import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import xiegentReads from "../extensions/xiegent-guard/reads/index.ts";
import { createScenario } from "./helpers/scenario-session.mjs";
import { tmpDir } from "./tmp.mjs";
import {
	ReadCoverage,
	expandBraces,
	extractMustReads,
	formatBlockReason,
	missingReads,
	missingReports,
	readRange,
	requiredByConfig,
	skillNames,
} from "../extensions/shared/reads.ts";

// ---------- expandBraces ----------

test("expandBraces: single group", () => {
	assert.deepEqual(expandBraces("a/{b,c}/d"), ["a/b/d", "a/c/d"]);
});

test("expandBraces: multiple groups expand left-to-right", () => {
	assert.deepEqual(expandBraces("{a,b}/{c,d}"), ["a/c", "a/d", "b/c", "b/d"]);
});

test("expandBraces: nested groups", () => {
	assert.deepEqual(expandBraces("a/{b,{c,d}}/e"), ["a/b/e", "a/c/e", "a/d/e"]);
});

test("expandBraces: no braces returns input", () => {
	assert.deepEqual(expandBraces("plain/path.md"), ["plain/path.md"]);
});

// ---------- extractMustReads ----------

const cwd = "/work/repo";
const home = "/home/user";
const mkExists = (list) => {
	const set = new Set(list);
	return (abs) => set.has(abs);
};

test("extractMustReads: SKILL.md taken anywhere without read word", () => {
	// path.resolve makes abs the platform's native form (drive + backslashes on Windows),
	// so this also guards that a native absolute path in a prompt tokenizes as one path.
	const abs = path.resolve(cwd, "skills/foo/SKILL.md");
	const out = extractMustReads(`see ${abs} for details`, {
		cwd,
		home,
		exists: mkExists([abs]),
	});
	assert.deepEqual(out, [abs]);
});

test("extractMustReads: .md on a Read line is taken", () => {
	const abs = path.resolve(cwd, "docs/guide.md");
	const out = extractMustReads("Please read docs/guide.md now", {
		cwd,
		home,
		exists: mkExists([abs]),
	});
	assert.deepEqual(out, [abs]);
});

test("extractMustReads: .md on a Korean read line is taken", () => {
	const abs = path.resolve(cwd, "docs/guide.md");
	const out = extractMustReads("이 문서를 읽어주세요: docs/guide.md", {
		cwd,
		home,
		exists: mkExists([abs]),
	});
	assert.deepEqual(out, [abs]);
});

test("extractMustReads: .md on other lines ignored", () => {
	const out = extractMustReads("see docs/other.md for info", {
		cwd,
		home,
		exists: mkExists([path.resolve(cwd, "docs/other.md")]),
	});
	assert.deepEqual(out, []);
});

test("extractMustReads: ~/ resolves against home", () => {
	const abs = path.join(home, "notes/tip.md");
	const out = extractMustReads("Read ~/notes/tip.md first", {
		cwd,
		home,
		exists: mkExists([abs]),
	});
	assert.deepEqual(out, [abs]);
});

test("extractMustReads: relative resolves against cwd", () => {
	const abs = path.resolve(cwd, "docs/a.md");
	const out = extractMustReads("Read docs/a.md first", {
		cwd,
		home,
		exists: mkExists([abs]),
	});
	assert.deepEqual(out, [abs]);
});

test("extractMustReads: strips backticks and trailing punctuation", () => {
	const abs = path.resolve(cwd, "docs/a.md");
	const out = extractMustReads("Read \`docs/a.md\`, then continue.", {
		cwd,
		home,
		exists: mkExists([abs]),
	});
	assert.deepEqual(out, [abs]);
});

test("extractMustReads: strips trailing paren", () => {
	const abs = path.resolve(cwd, "docs/a.md");
	const out = extractMustReads("Read (docs/a.md) for context", {
		cwd,
		home,
		exists: mkExists([abs]),
	});
	assert.deepEqual(out, [abs]);
});

test("extractMustReads: exists filter drops missing files", () => {
	const out = extractMustReads("Read docs/gone.md now", {
		cwd,
		home,
		exists: mkExists([]),
	});
	assert.deepEqual(out, []);
});

test("extractMustReads: dedupes first-seen order", () => {
	const a = path.resolve(cwd, "docs/a.md");
	const b = path.resolve(cwd, "docs/b.md");
	const out = extractMustReads("Read docs/a.md and docs/b.md then docs/a.md again", {
		cwd,
		home,
		exists: mkExists([a, b]),
	});
	assert.deepEqual(out, [a, b]);
});

test("extractMustReads: brace expansion inside prompt", () => {
	const a = path.resolve(cwd, "docs/a.md");
	const b = path.resolve(cwd, "docs/b.md");
	const out = extractMustReads("Read docs/{a,b}.md now", {
		cwd,
		home,
		exists: mkExists([a, b]),
	});
	assert.deepEqual(out, [a, b]);
});

test("extractMustReads: max cap keeps first-seen", () => {
	const abs = [0, 1, 2].map((i) => path.resolve(cwd, `docs/m${i}.md`));
	const out = extractMustReads("Read docs/m0.md docs/m1.md docs/m2.md", {
		cwd,
		home,
		exists: mkExists(abs),
		max: 2,
	});
	assert.deepEqual(out, abs.slice(0, 2));
});

test("extractMustReads: default max is 30", () => {
	const abs = Array.from({ length: 35 }, (_, i) => path.resolve(cwd, `docs/n${i}.md`));
	const prompt = `Read ${abs.map((_, i) => `docs/n${i}.md`).join(" ")}`;
	const out = extractMustReads(prompt, { cwd, home, exists: mkExists(abs) });
	assert.equal(out.length, 30);
	assert.deepEqual(out, abs.slice(0, 30));
});

test("extractMustReads: URLs are never must-reads, even if exists says yes", () => {
	const always = { cwd, home, exists: () => true };
	// SKILL.md is normally taken anywhere and y.md would be taken on a read line;
	// as URLs they name remote documents, not local files to read.
	assert.deepEqual(extractMustReads("see https://example.com/a/SKILL.md", always), []);
	assert.deepEqual(extractMustReads("Read http://x/y.md first", always), []);
});

test("extractMustReads: URL and foreign Windows path do not fall back to a local same-name file", () => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "reads-local-")));
	try {
		fs.writeFileSync(path.join(dir, "SKILL.md"), "local skill\n");
		fs.writeFileSync(path.join(dir, "y.md"), "local note\n");
		const opts = { cwd: dir, home, exists: (abs) => fs.existsSync(abs) };
		assert.deepEqual(extractMustReads("see https://example.com/a/SKILL.md", opts), []);
		assert.deepEqual(extractMustReads("Read http://x/y.md first", opts), []);
		// Before `:` and `\\` became token chars only the last segment matched, so a
		// Windows path to a missing file resolved to the local SKILL.md instead.
		assert.deepEqual(extractMustReads(String.raw`see C:\xiegent-no-such-dir\SKILL.md`, opts), []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("extractMustReads: file:line for a non-.md file is ignored", () => {
	const out = extractMustReads("Read foo.ts:12 and src/a.ts:12:5 first", {
		cwd,
		home,
		exists: mkExists([path.resolve(cwd, "foo.ts"), path.resolve(cwd, "src/a.ts")]),
	});
	assert.deepEqual(out, []);
});

test("extractMustReads: file:line for a .md file takes the path part only", () => {
	const a = path.resolve(cwd, "docs/a.md");
	const skill = path.resolve(cwd, "docs/SKILL.md");
	const opts = { cwd, home, exists: mkExists([a, skill]) };
	assert.deepEqual(extractMustReads("Read docs/a.md:12 first", opts), [a]);
	assert.deepEqual(extractMustReads("see docs/SKILL.md:12:5", opts), [skill]);
});

test("extractMustReads: markdown boundaries around SKILL.md still take it", () => {
	const abs = path.resolve(cwd, "SKILL.md");
	const opts = { cwd, home, exists: mkExists([abs]) };
	for (const prompt of ["(see SKILL.md)", "see `SKILL.md` here", "It is in SKILL.md.", "Start with SKILL.md:"]) {
		assert.deepEqual(extractMustReads(prompt, opts), [abs], prompt);
	}
});

test("extractMustReads: markdown boundaries do not promote a plain .md mention", () => {
	const abs = path.resolve(cwd, "docs/other.md");
	const opts = { cwd, home, exists: mkExists([abs]) };
	for (const prompt of [
		"(see docs/other.md)",
		"see `docs/other.md` here",
		"It is in docs/other.md.",
		"Start with docs/other.md:",
	]) {
		assert.deepEqual(extractMustReads(prompt, opts), [], prompt);
	}
});

test("extractMustReads: Windows drive paths stay one token", () => {
	const backslash = path.resolve(cwd, String.raw`C:\x\SKILL.md`);
	const slash = path.resolve(cwd, "C:/x/SKILL.md");
	// The read word keeps the backslash case meaningful on POSIX too, where a
	// backslash is a filename character rather than a separator.
	assert.deepEqual(
		extractMustReads(String.raw`Read C:\x\SKILL.md first`, { cwd, home, exists: mkExists([backslash]) }),
		[backslash],
	);
	assert.deepEqual(extractMustReads("see C:/x/SKILL.md", { cwd, home, exists: mkExists([slash]) }), [slash]);
});

test("extractMustReads: ~\\ resolves against home", () => {
	const abs = path.join(home, String.raw`x\SKILL.md`);
	const out = extractMustReads(String.raw`Read ~\x\SKILL.md first`, {
		cwd,
		home,
		exists: mkExists([abs]),
	});
	assert.deepEqual(out, [abs]);
});

// ---------- skillNames ----------

test("skillNames: parent dirs deduped in order", () => {
	assert.deepEqual(
		skillNames(["/x/foo/SKILL.md", "/x/foo/SKILL.md", "/y/bar/SKILL.md"]),
		["/x/foo", "/y/bar"],
	);
});

// ---------- requiredByConfig ----------

const cfgOpts = { cwd, home };

test("requiredByConfig: matching rule resolves read", () => {
	const config = { rules: [{ paths: ["src/**"], read: ["docs/a.md"] }] };
	const out = requiredByConfig(config, "src/x.ts", cfgOpts);
	assert.deepEqual(out, { read: [path.resolve(cwd, "docs/a.md")], report: [] });
});

test("requiredByConfig: no match gives empty", () => {
	const config = { rules: [{ paths: ["src/**"], read: ["docs/a.md"] }] };
	assert.deepEqual(requiredByConfig(config, "other/x.ts", cfgOpts), {
		read: [],
		report: [],
	});
});

test("requiredByConfig: union over matching rules with dedupe", () => {
	const config = {
		rules: [
			{ paths: ["src/**"], read: ["docs/a.md"], report: ["alpha"] },
			{ paths: ["src/*.ts"], read: ["docs/a.md", "docs/b.md"], report: ["alpha", "beta"] },
		],
	};
	const out = requiredByConfig(config, "src/x.ts", cfgOpts);
	assert.deepEqual(out, {
		read: [path.resolve(cwd, "docs/a.md"), path.resolve(cwd, "docs/b.md")],
		report: ["alpha", "beta"],
	});
});

test("requiredByConfig: star does not cross slash", () => {
	const config = { rules: [{ paths: ["src/*.ts"], read: ["docs/a.md"] }] };
	assert.deepEqual(requiredByConfig(config, "src/sub/a.ts", cfgOpts), {
		read: [],
		report: [],
	});
});

test("requiredByConfig: brace in read expands", () => {
	const config = { rules: [{ paths: ["**"], read: ["docs/{a,b}.md"] }] };
	const out = requiredByConfig(config, "x/y.ts", cfgOpts);
	assert.deepEqual(out.read, [
		path.resolve(cwd, "docs/a.md"),
		path.resolve(cwd, "docs/b.md"),
	]);
});

test("requiredByConfig: malformed config gives empty", () => {
	assert.deepEqual(requiredByConfig({}, "src/x.ts", cfgOpts), { read: [], report: [] });
	assert.deepEqual(requiredByConfig({ rules: null }, "src/x.ts", cfgOpts), {
		read: [],
		report: [],
	});
	assert.deepEqual(requiredByConfig({ rules: "nope" }, "src/x.ts", cfgOpts), {
		read: [],
		report: [],
	});
});

// ---------- ReadCoverage ----------

test("ReadCoverage: overlapping marks merge", () => {
	const cov = new ReadCoverage();
	cov.mark("/a.md", 1, 5);
	cov.mark("/a.md", 3, 8);
	assert.equal(cov.covered("/a.md"), 8);
});

test("ReadCoverage: adjacent marks merge", () => {
	const cov = new ReadCoverage();
	cov.mark("/a.md", 1, 2);
	cov.mark("/a.md", 3, 4);
	assert.equal(cov.covered("/a.md"), 4);
});

test("ReadCoverage: unmarked file has 0 coverage and is not full", () => {
	const cov = new ReadCoverage();
	assert.equal(cov.covered("/missing.md"), 0);
	assert.equal(cov.isFull("/missing.md", 10), false);
});

test("ReadCoverage: isFull when fully marked", () => {
	const cov = new ReadCoverage();
	cov.mark("/a.md", 1, 10);
	assert.equal(cov.isFull("/a.md", 10), true);
});

test("ReadCoverage: partial mark is not full", () => {
	const cov = new ReadCoverage();
	cov.mark("/a.md", 1, 5);
	assert.equal(cov.isFull("/a.md", 10), false);
});

test("ReadCoverage: zero lines is full once marked", () => {
	const cov = new ReadCoverage();
	assert.equal(cov.isFull("/a.md", 0), false);
	cov.mark("/a.md", 1, 1);
	assert.equal(cov.isFull("/a.md", 0), true);
});

// ---------- readRange ----------

test("readRange: defaults to 2000 lines", () => {
	assert.deepEqual(readRange({}, 5000), [1, 2000]);
	assert.deepEqual(readRange({}, 100), [1, 100]);
});

test("readRange: offset shifts start", () => {
	assert.deepEqual(readRange({ offset: 10 }, 100), [10, 100]);
});

test("readRange: limit bounds the range", () => {
	assert.deepEqual(readRange({ offset: 5, limit: 10 }, 100), [5, 14]);
});

test("readRange: capped at 2000 lines", () => {
	assert.deepEqual(readRange({ offset: 1, limit: 5000 }, 10000), [1, 2000]);
});

test("readRange: clamps to end of file", () => {
	assert.deepEqual(readRange({ offset: 90, limit: 50 }, 100), [90, 100]);
});

test("readRange: zero lines gives empty range", () => {
	assert.deepEqual(readRange({}, 0), [1, 0]);
});

test("readRange: null offset and limit use defaults", () => {
	assert.deepEqual(readRange({ offset: null, limit: null }, 50), [1, 50]);
});

// ---------- missingReads ----------

test("missingReads: keeps input order, skips full files", () => {
	const cov = new ReadCoverage();
	cov.mark("/b.md", 1, 10);
	const out = missingReads(["/a.md", "/b.md", "/c.md"], cov, (abs) =>
		abs === "/c.md" ? 20 : 10,
	);
	assert.deepEqual(out, [
		{ path: "/a.md", covered: 0, total: 10 },
		{ path: "/c.md", covered: 0, total: 20 },
	]);
});

test("missingReads: partially read file reported with counts", () => {
	const cov = new ReadCoverage();
	cov.mark("/a.md", 1, 3);
	const out = missingReads(["/a.md"], cov, () => 10);
	assert.deepEqual(out, [{ path: "/a.md", covered: 3, total: 10 }]);
});

// ---------- formatBlockReason ----------

test("formatBlockReason: exact block text", () => {
	const out = formatBlockReason(
		[
			{ path: "/a.md", covered: 0, total: 10 },
			{ path: "/b.md", covered: 3, total: 10 },
		],
		(abs) => `<${abs}>`,
	);
	assert.equal(
		out,
		"Read these files in full with the read tool before editing (your instructions or the project rules require it):\n" +
			"- </a.md> (not read)\n" +
			"- </b.md> (lines read: 3 of 10; read the rest with offset)\n" +
			"Then retry the edit.",
	);
});

// ---------- missingReports ----------

test("missingReports: case-insensitive, input order", () => {
	assert.deepEqual(missingReports("Did FOO and bar stuff", ["foo", "bar", "baz"]), [
		"baz",
	]);
});

// ---------- must-read coverage through pi's real read tool ----------

/** A child edits after the given reads of a must-read file of 1,500 lines (about 155 KB, so pi cuts an unranged read at 50 KB). */
async function editAfterReads(reads) {
	const cwd = tmpDir("xg-reads-cover-");
	const big = path.join(cwd, "big.md");
	fs.writeFileSync(big, Array.from({ length: 1500 }, (_, i) => `line ${i} ${"z".repeat(95)}`).join("\n") + "\n");
	const target = path.join(cwd, "x.ts");
	fs.writeFileSync(target, "a\n");
	const s = await createScenario({
		cwd,
		env: { PI_TASK_DEPTH: "1", PI_TASK_MUST_READ: JSON.stringify([big]) },
		factories: [xiegentReads],
		tools: ["read", "edit"],
		responses: [
			...reads.map((r) => fauxAssistantMessage([fauxToolCall("read", { path: big, ...r })])),
			fauxAssistantMessage([fauxToolCall("edit", { path: target, edits: [{ oldText: "a", newText: "b" }] })]),
			fauxAssistantMessage("done"),
		],
	});
	try {
		await s.prompt("read then edit");
		assert.equal(s.lastAssistantText(), "done");
		return { result: s.toolResultTexts().at(-1), content: fs.readFileSync(target, "utf8") };
	} finally {
		s.dispose();
	}
}

test("must-read coverage counts only the lines pi showed when it cut the read at 50 KB", async () => {
	const { result, content } = await editAfterReads([{}]);
	assert.match(result, /Read these files in full[\s\S]*big\.md \(lines read: \d+ of 1500; read the rest with offset\)/);
	assert.equal(content, "a\n");
});

test("must-read file read in ranges under the cap allows the edit", async () => {
	const { result, content } = await editAfterReads([1, 401, 801, 1201].map((offset) => ({ offset, limit: 400 })));
	assert.doesNotMatch(result, /Read these files in full/);
	assert.equal(content, "b\n");
});
