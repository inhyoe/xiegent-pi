import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
	buildJudgeInput,
	findWardenFile,
	formatVerdict,
	parseWardenRules,
	rulesForFile,
	selectRules,
} from "../extensions/xiegent-review/warden/rules.ts";
import { globToRegExp } from "../extensions/shared/glob.ts";

const rule = (title, paths = [], body = "body") => ({ title, paths, body });

// --- parseWardenRules ---

test("ignores text before the first heading", () => {
	const rules = parseWardenRules("intro line\nanother line\n\n# Real\nbody here");
	assert.equal(rules.length, 1);
	assert.equal(rules[0].title, "Real");
	assert.equal(rules[0].body, "body here");
});

test("reads paths then source metadata in order", () => {
	const rules = parseWardenRules("# R\npaths: a, b\nsource: x\nBody line.");
	assert.equal(rules.length, 1);
	assert.deepEqual(rules[0].paths, ["a", "b"]);
	assert.equal(rules[0].source, "x");
	assert.equal(rules[0].body, "Body line.");
});

test("reads source then paths metadata in either order", () => {
	const rules = parseWardenRules("# R\nsource: x\npaths: a, b\nBody line.");
	assert.equal(rules.length, 1);
	assert.deepEqual(rules[0].paths, ["a", "b"]);
	assert.equal(rules[0].source, "x");
	assert.equal(rules[0].body, "Body line.");
});

test("rule without paths has empty paths and keeps body", () => {
	const rules = parseWardenRules("# Global rule\nJust a body.");
	assert.equal(rules.length, 1);
	assert.deepEqual(rules[0].paths, []);
	assert.equal(rules[0].source, undefined);
	assert.equal(rules[0].body, "Just a body.");
});

test("ignores '# ' inside a fenced block", () => {
	const md = "# Real\n```\n# Not a rule\n```\ntail";
	const rules = parseWardenRules(md);
	assert.equal(rules.length, 1);
	assert.equal(rules[0].title, "Real");
	assert.ok(rules[0].body.includes("# Not a rule"));
});

test("splits comma paths trimming spaces and dropping empties", () => {
	const rules = parseWardenRules("# R\npaths:  lib/**/*.dart , , test/**/*.dart ,, \nBody.");
	assert.deepEqual(rules[0].paths, ["lib/**/*.dart", "test/**/*.dart"]);
});

test("treats paths:/source: after body text as body, not metadata", () => {
	const rules = parseWardenRules("# R\nBody first\npaths: a");
	assert.deepEqual(rules[0].paths, []);
	assert.equal(rules[0].body, "Body first\npaths: a");
});

// --- globToRegExp ---

test("lib/**/*.dart matches nested dart files only", () => {
	const re = globToRegExp("lib/**/*.dart");
	assert.ok(re.test("lib/a.dart"));
	assert.ok(re.test("lib/x/y/a.dart"));
	assert.ok(!re.test("lib/a.dart.bak"));
	assert.ok(!re.test("test/a.dart"));
});

test("**/*.ts matches ts at any depth", () => {
	const re = globToRegExp("**/*.ts");
	assert.ok(re.test("a.ts"));
	assert.ok(re.test("x/y/a.ts"));
	assert.ok(!re.test("a.tsx"));
	assert.ok(!re.test("a.ts.bak"));
});

test("{a,b} alternation", () => {
	const re = globToRegExp("src/{main,util}.ts");
	assert.ok(re.test("src/main.ts"));
	assert.ok(re.test("src/util.ts"));
	assert.ok(!re.test("src/other.ts"));
});

test("? matches exactly one non-slash char", () => {
	const re = globToRegExp("test/?.ts");
	assert.ok(re.test("test/a.ts"));
	assert.ok(!re.test("test/ab.ts"));
	assert.ok(!re.test("test/a/b.ts"));
});

test("dots are literal", () => {
	const re = globToRegExp("lib/a.b.dart");
	assert.ok(re.test("lib/a.b.dart"));
	assert.ok(!re.test("lib/axb.dart"));
});

test("parentheses are literal", () => {
	const re = globToRegExp("a(b).ts");
	assert.ok(re.test("a(b).ts"));
	assert.ok(!re.test("ab.ts"));
	assert.ok(!re.test("axb.ts"));
});

// --- rulesForFile ---

test("paths=[] always applies", () => {
	const rules = [rule("global"), rule("scoped", ["nomatch/**"])];
	const hit = rulesForFile(rules, "any/file.txt");
	assert.deepEqual(hit.map((r) => r.title), ["global"]);
});

test("applies when any glob matches, excludes non-matches", () => {
	const rules = [rule("dart", ["lib/**/*.dart"]), rule("other", ["docs/**"])];
	assert.deepEqual(rulesForFile(rules, "lib/a.dart").map((r) => r.title), ["dart"]);
	assert.deepEqual(rulesForFile(rules, "README.md"), []);
});

test("relPath starting with ../ returns []", () => {
	assert.deepEqual(rulesForFile([rule("global")], "../x"), []);
});

test("absolute relPath returns []", () => {
	assert.deepEqual(rulesForFile([rule("global")], "/x/y.ts"), []);
});

// --- findWardenFile ---

test("finds nearest pi-warden.md walking upward", () => {
	const have = new Set(["/repo/a/b/pi-warden.md", "/repo/pi-warden.md"]);
	const found = findWardenFile("/repo/a/b/c.ts", "/repo", (p) => have.has(p));
	assert.equal(found, "/repo/a/b/pi-warden.md");
});

test("stop dir is inclusive", () => {
	const have = new Set(["/repo/pi-warden.md"]);
	const found = findWardenFile("/repo/sub/f.ts", "/repo", (p) => have.has(p));
	assert.equal(found, "/repo/pi-warden.md");
});

test("never searches above stop dir", () => {
	const found = findWardenFile("/repo/sub/f.ts", "/repo", (p) => p === "/pi-warden.md");
	assert.equal(found, undefined);
});

test("file outside stop dir returns undefined", () => {
	const found = findWardenFile("/other/f.ts", "/repo", () => true);
	assert.equal(found, undefined);
});

// --- buildJudgeInput ---

test("write returns String(content)", () => {
	assert.equal(buildJudgeInput("write", { content: "hello" }), "hello");
});

test("edit with edits[] joins blocks with markers", () => {
	const out = buildJudgeInput("edit", {
		edits: [
			{ oldText: "a", newText: "b" },
			{ oldText: "c", newText: "d" },
		],
	});
	assert.equal(out, "--- before\na\n+++ after\nb\n\n--- before\nc\n+++ after\nd");
});

test("edit with single {oldText,newText} wraps it", () => {
	assert.equal(buildJudgeInput("edit", { oldText: "a", newText: "b" }), "--- before\na\n+++ after\nb");
});

test("unknown tool returns undefined", () => {
	assert.equal(buildJudgeInput("read", { content: "x" }), undefined);
});

test("empty/whitespace returns undefined", () => {
	assert.equal(buildJudgeInput("write", { content: "   \n  " }), undefined);
	assert.equal(buildJudgeInput("write", { content: "" }), undefined);
});

test("too long input is truncated with marker", () => {
	assert.equal(buildJudgeInput("write", { content: "0123456789" }, 5), "01234\n[truncated]");
	assert.equal(buildJudgeInput("write", { content: "01234" }, 5), "01234");
});

// --- selectRules ---

test("scoped rules first, each group in file order", () => {
	const rules = [rule("g1"), rule("s1", ["a"]), rule("g2"), rule("s2", ["b"])];
	assert.deepEqual(selectRules(rules).map((r) => r.title), ["s1", "s2", "g1", "g2"]);
});

test("cuts at max", () => {
	const rules = [rule("s1", ["a"]), rule("s2", ["b"]), rule("g1")];
	assert.deepEqual(selectRules(rules, 2).map((r) => r.title), ["s1", "s2"]);
	assert.equal(selectRules(Array.from({ length: 13 }, (_, i) => rule(`g${i}`))).length, 12);
});

// --- formatVerdict ---

test("no likely violation message", () => {
	assert.equal(
		formatVerdict([{ title: "A", probability: 0.5 }]),
		"Jev warden: 1 rule(s) checked, no likely violation.",
	);
	assert.equal(formatVerdict([]), "Jev warden: 0 rule(s) checked, no likely violation.");
});

test("lists likely violations sorted by probability desc", () => {
	const out = formatVerdict([
		{ title: "A", probability: 0.71 },
		{ title: "B", probability: 0.95 },
		{ title: "C", probability: 0.2 },
	]);
	assert.equal(
		out,
		"Jev warden: 2 likely violation(s) of 3 rule(s) checked:\n" +
			"- B (p=0.95)\n- A (p=0.71)\n" +
			"Fix these before continuing, or state why the rule does not apply.",
	);
});

test("probability formatted to 2 decimals", () => {
	const out = formatVerdict([{ title: "A", probability: 0.816 }]);
	assert.ok(out.includes("- A (p=0.82)"));
});

test("0.7 boundary counts as likely violation", () => {
	const hit = formatVerdict([{ title: "A", probability: 0.7 }]);
	assert.ok(hit.includes("1 likely violation(s)"));
	const miss = formatVerdict([{ title: "A", probability: 0.6999 }]);
	assert.ok(miss.includes("no likely violation"));
});

// --- large rule-file fixture (synthetic; never reads external personal paths) ---
// The self-hosted mac runner executes tests from a launchd service context where
// macOS TCC permanently blocks open() under ~/Documents, so the default suite
// must not touch outside paths. To opt into checking a real file, run:
//   XIEGENT_WARDEN_MD=/path/to/pi-warden.md node --test tests/warden.test.mjs
const buildLargeFixtureMd = () => {
	const sections = [];
	for (let i = 0; i < 21; i++) {
		if (i === 0) {
			sections.push(
				"# Layers import only inward\n" +
					"paths: lib/**/*.dart\n" +
					"Layering is lib/domain -> lib/data -> lib/services -> lib/presentation.",
			);
		} else {
			sections.push(`# Synthetic rule ${i}\npaths: lib/**/*.dart\nBody for synthetic rule ${i}.`);
		}
	}
	return sections.join("\n\n");
};
const loadLargeFixture = () => parseWardenRules(buildLargeFixtureMd());

test("large rule-file fixture has more than 20 rules", () => {
	const rules = loadLargeFixture();
	assert.ok(rules.length > 20, `expected >20 rules, got ${rules.length}`);
});

test("large rule-file fixture rules all have non-empty title and body", () => {
	const rules = loadLargeFixture();
	for (const r of rules) {
		assert.ok(r.title.trim() !== "", "empty title");
		assert.ok(r.body.trim() !== "", `empty body for rule: ${r.title}`);
	}
});

test("welcome_view.dart is covered by 'Layers import only inward' in large fixture", () => {
	const rules = loadLargeFixture();
	const hit = rulesForFile(rules, "lib/presentation/views/welcome_view.dart");
	assert.ok(hit.some((r) => r.title === "Layers import only inward"));
});

// --- real pi-warden.md (opt-in only via XIEGENT_WARDEN_MD; skip if unset/absent) ---

const WARDEN_MD = process.env.XIEGENT_WARDEN_MD;
const loadWarden = () => {
	if (!WARDEN_MD || !existsSync(WARDEN_MD)) return undefined;
	return parseWardenRules(readFileSync(WARDEN_MD, "utf8"));
};

test("pi-warden.md (opt-in) has more than 20 rules", () => {
	const rules = loadWarden();
	if (!rules) return;
	assert.ok(rules.length > 20, `expected >20 rules, got ${rules.length}`);
});

test("pi-warden.md (opt-in) rules all have non-empty title and body", () => {
	const rules = loadWarden();
	if (!rules) return;
	for (const r of rules) {
		assert.ok(r.title.trim() !== "", "empty title");
		assert.ok(r.body.trim() !== "", `empty body for rule: ${r.title}`);
	}
});

test("welcome_view.dart is covered by 'Layers import only inward' in pi-warden.md (opt-in)", () => {
	const rules = loadWarden();
	if (!rules) return;
	const hit = rulesForFile(rules, "lib/presentation/views/welcome_view.dart");
	assert.ok(hit.some((r) => r.title === "Layers import only inward"));
});
