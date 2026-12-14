import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS_DIR = path.join(REPO_ROOT, "skills");

const EXPECTED_SKILLS = [
	"accessibility",
	"caveman-explore",
	"clarify",
	"delegation-brief",
	"device-qa",
	"dev-team",
	"diagnosing-bugs",
	"domain-modeling",
	"doubt-driven-development",
	"focus-lens",
	"guard-runtime-input-review",
	"pr",
	"prototype",
	"retro",
	"source-driven-development",
	"tdd",
	"visualize",
	"wayfinder",
	"writing-for-agents",
	"xiegent-setup",
];

function stripBalancedQuotes(raw) {
	const trimmed = raw.trim();
	if (trimmed.length >= 2) {
		if (
			(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
			(trimmed.startsWith("'") && trimmed.endsWith("'"))
		) {
			return trimmed.slice(1, -1);
		}
	}
	return trimmed;
}

function parseBlockScalar(fmLines, startIndex, style, chompSpec) {
	const chomp = chompSpec.includes("-")
		? "strip"
		: chompSpec.includes("+")
			? "keep"
			: "clip";
	const explicitIndentMatch = chompSpec.match(/[1-9]/);
	const rawBlockLines = [];
	let idx = startIndex;
	while (idx < fmLines.length) {
		const line = fmLines[idx];
		if (line.trim() === "" || /^[ \t]/.test(line)) {
			rawBlockLines.push(line);
			idx++;
		} else {
			break;
		}
	}

	let indent = explicitIndentMatch ? Number(explicitIndentMatch[0]) : 0;
	if (!indent) {
		for (const line of rawBlockLines) {
			if (line.trim() !== "") {
				const m = line.match(/^( +)/);
				indent = m ? m[1].length : 0;
				break;
			}
		}
	}

	const unindented = rawBlockLines.map((line) => {
		if (line.trim() === "") {
			return line.length > indent ? line.slice(indent) : "";
		}
		return line.slice(indent);
	});

	let trailingNewlines = 0;
	while (unindented.length > 0 && unindented[unindented.length - 1] === "") {
		unindented.pop();
		trailingNewlines++;
	}

	let text;
	if (style === "|") {
		text = unindented.join("\n");
	} else {
		const out = [];
		for (let j = 0; j < unindented.length; j++) {
			const cur = unindented[j];
			if (cur === "") {
				out.push("\n");
			} else {
				const prev = j > 0 ? unindented[j - 1] : null;
				if (prev !== null && prev !== "") {
					out.push(` ${cur}`);
				} else {
					out.push(cur);
				}
			}
		}
		text = out.join("");
	}

	if (chomp === "keep") {
		text += "\n".repeat(trailingNewlines + 1);
	} else if (chomp === "clip" && text.length > 0) {
		text += "\n";
	}
	return { value: text, nextIndex: idx };
}

export function parseSkillMarkdown(raw) {
	const normalized = raw.replace(/\r\n/g, "\n");
	const lines = normalized.split("\n");
	if (lines[0] !== "---") {
		return { ok: false, error: "frontmatter missing: first line must be '---'" };
	}

	let closeIdx = -1;
	for (let i = 1; i < lines.length; i++) {
		if (/^---[ \t]*$/.test(lines[i])) {
			closeIdx = i;
			break;
		}
	}
	if (closeIdx === -1) {
		return { ok: false, error: "frontmatter unterminated: missing closing '---'" };
	}

	const fmLines = lines.slice(1, closeIdx);
	const scalars = {};

	for (let i = 0; i < fmLines.length; ) {
		const line = fmLines[i];
		const keyMatch = line.match(/^([A-Za-z0-9_-]+)[ \t]*:(.*)$/);
		if (!keyMatch) {
			i++;
			continue;
		}

		const key = keyMatch[1];
		const rest = keyMatch[2];
		const blockMatch = rest
			.trim()
			.match(/^([|>])([+-]?[0-9]*|[0-9]*[+-]?)[ \t]*(?:#.*)?$/);

		if (blockMatch) {
			const { value, nextIndex } = parseBlockScalar(
				fmLines,
				i + 1,
				blockMatch[1],
				blockMatch[2] ?? "",
			);
			scalars[key] = value;
			i = nextIndex;
			continue;
		}

		const contLines = [];
		let idx = i + 1;
		while (idx < fmLines.length) {
			const nextLine = fmLines[idx];
			if (nextLine.trim() === "" || /^[ \t]/.test(nextLine)) {
				contLines.push(nextLine);
				idx++;
			} else {
				break;
			}
		}

		while (contLines.length > 0 && contLines[contLines.length - 1].trim() === "") {
			contLines.pop();
		}

		if (contLines.length > 0) {
			const parts = [];
			if (rest.trim() !== "") {
				parts.push(rest.trim());
			}
			for (const cl of contLines) {
				const trimmed = cl.trim();
				if (trimmed !== "") {
					parts.push(trimmed);
				}
			}
			scalars[key] = stripBalancedQuotes(parts.join(" "));
		} else {
			scalars[key] = stripBalancedQuotes(rest);
		}
		i = idx;
	}

	const body = lines.slice(closeIdx + 1).join("\n");
	const bodyLines =
		body === "" ? 0 : body.replace(/\n$/, "").split("\n").length;

	return {
		ok: true,
		name: scalars.name,
		description: scalars.description,
		body,
		bodyLines,
	};
}

export function validateSkillDir(skillDir) {
	let realDir;
	try {
		realDir = fs.realpathSync.native(skillDir);
	} catch (err) {
		return {
			ok: false,
			errors: [`skill directory not accessible: ${err.message}`],
		};
	}

	const folderName = path.basename(realDir);
	const skillMdPath = path.join(realDir, "SKILL.md");
	if (!fs.existsSync(skillMdPath) || !fs.statSync(skillMdPath).isFile()) {
		return { ok: false, errors: [`SKILL.md missing in "${folderName}"`] };
	}

	const raw = fs.readFileSync(skillMdPath, "utf8");
	const parsed = parseSkillMarkdown(raw);
	if (!parsed.ok) {
		return { ok: false, errors: [parsed.error] };
	}

	const errors = [];
	const { name, description, bodyLines } = parsed;

	if (typeof name !== "string") {
		errors.push("name is missing in frontmatter");
	} else {
		if (name.length < 1 || name.length > 64) {
			errors.push(`name length must be 1..64 characters (got ${name.length})`);
		}
		if (name.length > 0 && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
			errors.push(
				`name "${name}" must match /^[a-z0-9]+(?:-[a-z0-9]+)*$/`,
			);
		}
		if (name.length > 0 && name !== folderName) {
			errors.push(
				`name "${name}" does not match folder name "${folderName}"`,
			);
		}
	}

	if (typeof description !== "string") {
		errors.push("description is missing in frontmatter");
	} else {
		if (description.trim().length < 1) {
			errors.push("description must not be blank");
		}
		if (description.length > 1024) {
			errors.push(
				`description exceeds 1024 characters (got ${description.length})`,
			);
		}
	}

	if (bodyLines >= 500) {
		errors.push(`body must be fewer than 500 lines (got ${bodyLines})`);
	}

	return { ok: errors.length === 0, errors };
}

describe("Agent Skills specification (skills/*/SKILL.md)", () => {
	test("Scenario 1-1: all repository skills (>= 14) pass validateSkillDir", () => {
		function collectSkillDirs(dir, relPrefix = "") {
			const out = [];
			for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
				if (!e.isDirectory()) continue;
				const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
				const full = path.join(dir, e.name);
				const skillMd = path.join(full, "SKILL.md");
				if (fs.existsSync(skillMd) && fs.statSync(skillMd).isFile()) {
					out.push(rel);
				} else {
					out.push(...collectSkillDirs(full, rel));
				}
			}
			return out;
		}
		const skillDirs = collectSkillDirs(SKILLS_DIR).sort();

		assert.ok(
			skillDirs.length >= 14,
			`expected at least 14 skills, found ${skillDirs.length}`,
		);
		for (const expected of EXPECTED_SKILLS) {
			assert.ok(
				skillDirs.includes(expected),
				`expected skill "${expected}" to exist under skills/`,
			);
		}
		assert.ok(
			skillDirs.some((d) => d.startsWith("ui-design/")),
			"expected nested skills under skills/ui-design/ to be validated",
		);

		for (const dirName of skillDirs) {
			const res = validateSkillDir(path.join(SKILLS_DIR, dirName));
			assert.deepEqual(
				res,
				{ ok: true, errors: [] },
				`skill "${dirName}" failed validation: ${res.errors.join("; ")}`,
			);
		}
	});
});

describe("Agent Skills fixture boundary and single-rule violation tests", () => {
	const tmpRoot = fs.realpathSync.native(
		fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-skills-spec-")),
	);
	after(() => {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	});

	function writeFixture(folderName, content) {
		const dir = path.join(tmpRoot, folderName);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "SKILL.md"), content, "utf8");
		return dir;
	}

	function makeLines(count) {
		return Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n");
	}

	test("Scenario 1-2 (positive): valid-skill with 499-line body passes", () => {
		const dir = writeFixture(
			"valid-skill",
			`---\nname: valid-skill\ndescription: "Valid skill at 499 body lines."\n---\n${makeLines(499)}\n`,
		);
		const res = validateSkillDir(dir);
		assert.deepEqual(res, { ok: true, errors: [] });
	});

	test("Scenario 1-2 (positive): markdown horizontal rule '---' in body passes", () => {
		const dir = writeFixture(
			"valid-hr-skill",
			[
				"---",
				"name: valid-hr-skill",
				"description: Valid skill containing horizontal rules in body.",
				"---",
				"",
				"# Heading",
				"",
				"---",
				"",
				"After rule.",
				"",
			].join("\r\n"),
		);
		const res = validateSkillDir(dir);
		assert.deepEqual(res, { ok: true, errors: [] });
	});

	test("positive: YAML block (|) and folded (>) scalars and indented continuation lines pass", () => {
		const dirBlock = writeFixture(
			"valid-block-scalar",
			[
				"---",
				"name: 'valid-block-scalar'",
				"description: |-",
				"  First line of block description.",
				"  Second line of block description.",
				"---",
				"Body",
				"",
			].join("\n"),
		);
		assert.deepEqual(validateSkillDir(dirBlock), { ok: true, errors: [] });

		const dirFolded = writeFixture(
			"valid-folded-scalar",
			[
				"---",
				"name: valid-folded-scalar",
				"description: >",
				"  Folded line one",
				"  folded line two.",
				"---",
				"Body",
				"",
			].join("\n"),
		);
		assert.deepEqual(validateSkillDir(dirFolded), { ok: true, errors: [] });

		const dirIndented = writeFixture(
			"valid-indented-scalar",
			[
				"---",
				"name: valid-indented-scalar",
				"description:",
				"  Indented continuation line one",
				"  and line two.",
				"---",
				"Body",
				"",
			].join("\n"),
		);
		assert.deepEqual(validateSkillDir(dirIndented), { ok: true, errors: [] });
	});

	test("violation: missing frontmatter fails with frontmatter missing reason", () => {
		const dir = writeFixture(
			"no-frontmatter",
			"# Just a heading\n\nNo frontmatter here.\n",
		);
		const res = validateSkillDir(dir);
		assert.equal(res.ok, false);
		assert.ok(
			res.errors.some((e) => /frontmatter missing/i.test(e)),
			`expected frontmatter missing error, got: ${JSON.stringify(res.errors)}`,
		);
	});

	test("violation: unterminated frontmatter fails with unterminated reason", () => {
		const dir = writeFixture(
			"unterminated-fm",
			"---\nname: unterminated-fm\ndescription: Missing closing delimiter.\n# Body\n",
		);
		const res = validateSkillDir(dir);
		assert.equal(res.ok, false);
		assert.ok(
			res.errors.some((e) => /frontmatter unterminated/i.test(e)),
			`expected frontmatter unterminated error, got: ${JSON.stringify(res.errors)}`,
		);
	});

	test("violation: name !== folderName fails with folder mismatch reason", () => {
		const dir = writeFixture(
			"folder-name",
			"---\nname: different-name\ndescription: Valid description.\n---\nBody\n",
		);
		const res = validateSkillDir(dir);
		assert.equal(res.ok, false);
		assert.equal(res.errors.length, 1);
		assert.match(res.errors[0], /does not match folder name/i);
	});

	test("violation: name 0 chars fails with length reason", () => {
		const dir = writeFixture(
			"empty-name-skill",
			'---\nname: ""\ndescription: Valid description.\n---\nBody\n',
		);
		const res = validateSkillDir(dir);
		assert.equal(res.ok, false);
		assert.equal(res.errors.length, 1);
		assert.match(res.errors[0], /name length must be 1\.\.64.*got 0/i);
	});

	test("violation: name 65 chars fails with length reason", () => {
		const longName = "a".repeat(65);
		const dir = writeFixture(
			longName,
			`---\nname: ${longName}\ndescription: Valid description.\n---\nBody\n`,
		);
		const res = validateSkillDir(dir);
		assert.equal(res.ok, false);
		assert.equal(res.errors.length, 1);
		assert.match(res.errors[0], /name length must be 1\.\.64.*got 65/i);
	});

	for (const badName of ["Bad-Name", "bad_name", "-bad", "bad-", "bad--skill"]) {
		test(`violation: invalid name "${badName}" fails with pattern reason`, () => {
			const dir = writeFixture(
				badName,
				`---\nname: ${badName}\ndescription: Valid description.\n---\nBody\n`,
			);
			const res = validateSkillDir(dir);
			assert.equal(res.ok, false);
			assert.equal(
				res.errors.length,
				1,
				`expected exactly 1 error for "${badName}", got: ${JSON.stringify(res.errors)}`,
			);
			assert.match(res.errors[0], /must match \/\^\[a-z0-9\]/i);
		});
	}

	test("violation: description missing fails with missing reason", () => {
		const dir = writeFixture(
			"missing-desc",
			"---\nname: missing-desc\n---\nBody\n",
		);
		const res = validateSkillDir(dir);
		assert.equal(res.ok, false);
		assert.equal(res.errors.length, 1);
		assert.match(res.errors[0], /description is missing/i);
	});

	test("violation: description blank fails with blank reason", () => {
		const dir = writeFixture(
			"blank-desc",
			'---\nname: blank-desc\ndescription: "   "\n---\nBody\n',
		);
		const res = validateSkillDir(dir);
		assert.equal(res.ok, false);
		assert.equal(res.errors.length, 1);
		assert.match(res.errors[0], /description must not be blank/i);
	});

	test("violation: description 1025 chars fails with length reason", () => {
		const longDesc = "d".repeat(1025);
		const dir = writeFixture(
			"long-desc",
			`---\nname: long-desc\ndescription: ${longDesc}\n---\nBody\n`,
		);
		const res = validateSkillDir(dir);
		assert.equal(res.ok, false);
		assert.equal(res.errors.length, 1);
		assert.match(res.errors[0], /description exceeds 1024.*got 1025/i);
	});

	test("violation: body exactly 500 lines fails with body line count reason", () => {
		const dir = writeFixture(
			"too-long-body",
			`---\nname: too-long-body\ndescription: Valid description.\n---\n${makeLines(500)}\n`,
		);
		const res = validateSkillDir(dir);
		assert.equal(res.ok, false);
		assert.equal(res.errors.length, 1);
		assert.match(res.errors[0], /fewer than 500 lines.*got 500/i);
	});
});
