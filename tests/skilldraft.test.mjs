// Tests for extensions/xiegent-skilldraft (draft.ts + index.ts): the draft store, its linter,
// the `skill_draft` tool, and the `/skill-drafts` approve/discard command. Temp roots only.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { parse as parseYaml } from "yaml";
import {
	createDraft,
	discardDraft,
	draftPath,
	installDraft,
	installPlan,
	lintDraft,
	listDrafts,
	MAX_BODY,
	patchDraft,
	readDraft,
	renderDraft,
	parseDraft,
} from "../extensions/xiegent-memory/skilldraft/draft.ts";
import registerSkilldraft from "../extensions/xiegent-memory/skilldraft/index.ts";
import { tmpDir } from "./tmp.mjs";

const DESC = "Run the release checklist for this repository, in order.";
const body = (extra = "") => `# Release\n\n1. Run npm test.\n2. Push the tag.${extra ? `\n${extra}` : ""}`;
const fields = (over = {}) => ({ name: "release-check", description: DESC, body: body(), ...over });

const ENV_KEYS = ["PI_TASK_DEPTH", "XIEGENT_SKILLDRAFT"];
let savedEnv = {};
beforeEach(() => {
	savedEnv = {};
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
	delete process.env.PI_TASK_DEPTH;
	delete process.env.XIEGENT_SKILLDRAFT;
});
afterEach(() => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
});

/** A stub pi that keeps the registered tool and command definitions. */
function stubPi() {
	const calls = { on: [], tools: [], commands: [], handlers: {} };
	const pi = {
		on: (event, handler) => {
			calls.on.push(event);
			calls.handlers[event] = handler;
		},
		registerTool: (tool) => calls.tools.push(tool),
		registerCommand: (name, def) => calls.commands.push({ name, def }),
	};
	return { calls, pi };
}

/** A stub extension context: notifications and confirmations are recorded, not shown. */
function stubCtx({ hasUI = true, answer = true } = {}) {
	const notes = [];
	const asks = [];
	const ctx = {
		hasUI,
		mode: "tui",
		cwd: process.cwd(),
		ui: {
			notify: (text, level) => notes.push({ text, level }),
			confirm: async (title, message) => {
				asks.push({ title, message });
				return answer;
			},
		},
	};
	return { ctx, notes, asks, last: () => notes[notes.length - 1]?.text ?? "" };
}

/** Registers the extension over a stub pi with temp roots, returning the tool and command. */
function boot({ hasUI = true, answer = true, installFs } = {}) {
	const draftRoot = tmpDir("xskill-draft-");
	const skillsRoot = tmpDir("xskill-skills-");
	const f = stubPi();
	registerSkilldraft(f.pi, { draftRoot, skillsRoot, installFs });
	const tool = f.calls.tools.find((t) => t.name === "skill_draft");
	const command = f.calls.commands.find((c) => c.name === "skill-drafts");
	const ui = stubCtx({ hasUI, answer });
	return { draftRoot, skillsRoot, calls: f.calls, tool, command, ...ui };
}

const run = (tool, params) => tool.execute("call-1", params, undefined, undefined, {});

// ---------- create / list / show / patch happy path ----------

test("create writes SKILL.md with frontmatter; list and show read it back", async () => {
	const b = boot();
	const created = await run(b.tool, { action: "create", name: "release-check", description: DESC, body: body() });
	assert.notEqual(created.isError, true);
	const file = draftPath(b.draftRoot, "release-check");
	assert.equal(created.content[0].text.includes(file), true, "the result names the draft path");
	assert.match(fs.readFileSync(file, "utf8"), /^---\nname: "release-check"\ndescription: ".+"\n---\n\n# Release/);
	assert.deepEqual(readDraft(b.draftRoot, "release-check"), fields());

	const listed = await run(b.tool, { action: "list" });
	assert.equal(listed.isError, undefined);
	assert.match(listed.content[0].text, /release-check — Run the release checklist/);
	assert.equal(listDrafts(b.draftRoot).length, 1);

	const shown = await run(b.tool, { action: "show", name: "release-check" });
	assert.match(shown.content[0].text, /Run npm test\./);
	assert.match(shown.content[0].text, /Lint: ok/);
});

test("patch replaces old exactly once and only in the body", async () => {
	const b = boot();
	createDraft(b.draftRoot, fields());
	const res = await run(b.tool, { action: "patch", name: "release-check", old: "2. Push the tag.", new: "2. Push the tag, then watch CI." });
	assert.notEqual(res.isError, true);
	const after = readDraft(b.draftRoot, "release-check");
	assert.match(after.body, /watch CI/);
	assert.equal(after.description, DESC, "frontmatter is untouched by a body patch");

	const missing = await run(b.tool, { action: "patch", name: "release-check", old: "not in the body", new: "x" });
	assert.equal(missing.isError, true);
	assert.match(missing.content[0].text, /does not occur/);

	assert.equal(patchDraft(b.draftRoot, "release-check", "no such text", "x").ok, false);
	assert.equal(patchDraft(b.draftRoot, "absent-draft", "a", "b").ok, false);
});

test("a patch inserts $& and $1 literally instead of expanding them", async () => {
	const b = boot();
	createDraft(b.draftRoot, fields({ body: "Run the deploy step." }));
	const res = patchDraft(b.draftRoot, "release-check", "the deploy step", "the deploy step, then $& and $1 and $`");
	assert.equal(res.ok, true);
	assert.match(readDraft(b.draftRoot, "release-check").body, /then \$& and \$1 and \$`/);
});

// ---------- linter: every rule rejects, with all reasons ----------

test("the linter rejects every rule and lists all reasons at once", () => {
	assert.deepEqual(lintDraft(fields()), []);
	// name
	for (const bad of ["Release", "r", "-release", "release_check", "a".repeat(41), ""]) {
		assert.equal(lintDraft(fields({ name: bad })).length > 0, true, `name ${JSON.stringify(bad)} must be rejected`);
	}
	assert.match(lintDraft(fields({ name: "../escape" })).join("\n"), /path separator|name must match/);
	// description length and single line
	assert.match(lintDraft(fields({ description: "too short" })).join("\n"), /description must be 20\.\.1024/);
	assert.match(lintDraft(fields({ description: "x".repeat(1025) })).join("\n"), /description must be 20\.\.1024/);
	assert.match(lintDraft(fields({ description: `${DESC}\nsecond line here` })).join("\n"), /single line/);
	// body
	assert.match(lintDraft(fields({ body: "   \n\n" })).join("\n"), /body must not be empty/);
	assert.match(lintDraft(fields({ body: "y".repeat(MAX_BODY + 1) })).join("\n"), /at most 20000/);
	assert.match(lintDraft(fields({ body: "---\nname: other\ndescription: nested frontmatter here\n---\n# Body" })).join("\n"), /own frontmatter/);
	// secrets
	assert.match(lintDraft(fields({ body: `${body()}\nexport TOKEN=ghp_${"a".repeat(30)}` })).join("\n"), /secret/);
	assert.match(lintDraft(fields({ body: `${body()}\napi_key=supersecretvalue123` })).join("\n"), /secret/);

	// all reasons in one list, not just the first
	const all = lintDraft({ name: "BAD NAME", description: "short", body: "" });
	assert.equal(all.length >= 3, true, `expected several reasons, got ${JSON.stringify(all)}`);
});

test("create refuses a duplicate name and every lint failure without touching the file", () => {
	const root = tmpDir("xskill-draft-");
	assert.equal(createDraft(root, fields()).ok, true);
	const before = fs.readFileSync(draftPath(root, "release-check"), "utf8");
	const dup = createDraft(root, fields({ body: "different body here" }));
	assert.equal(dup.ok, false);
	assert.match(dup.problems.join("\n"), /already exists/);
	assert.equal(fs.readFileSync(draftPath(root, "release-check"), "utf8"), before);

	const bad = createDraft(root, fields({ name: "Bad_Name" }));
	assert.equal(bad.ok, false);
	assert.equal(fs.existsSync(draftPath(root, "Bad_Name")), false);
});

// ---------- approve / discard ----------

test("approve moves the draft into the skills root", async () => {
	const b = boot();
	createDraft(b.draftRoot, fields());
	await b.command.def.handler("approve release-check", b.ctx);
	assert.equal(b.asks.length, 1, "the user is asked first");
	assert.match(b.asks[0].message, new RegExp(draftPath(b.skillsRoot, "release-check").replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")));
	assert.equal(fs.existsSync(draftPath(b.skillsRoot, "release-check")), true);
	assert.equal(fs.existsSync(draftPath(b.draftRoot, "release-check")), false);
	assert.match(b.last(), /Installed release-check/);
});

test("approve refuses when a skill with that name already exists", async () => {
	const b = boot();
	createDraft(b.draftRoot, fields());
	fs.mkdirSync(path.join(b.skillsRoot, "release-check"), { recursive: true });
	fs.writeFileSync(draftPath(b.skillsRoot, "release-check"), renderDraft(fields({ body: "user's own copy" })), "utf8");
	const userCopy = fs.readFileSync(draftPath(b.skillsRoot, "release-check"), "utf8");
	await b.command.def.handler("approve release-check", b.ctx);
	assert.equal(b.asks.length, 0, "a clash is refused before asking");
	assert.equal(fs.readFileSync(draftPath(b.skillsRoot, "release-check"), "utf8"), userCopy);
	assert.equal(fs.existsSync(draftPath(b.draftRoot, "release-check")), true);
	assert.match(b.last(), /already exists/);
	assert.equal(installPlan(b.draftRoot, b.skillsRoot, "release-check").problems.length, 1);
	assert.equal(installDraft(b.draftRoot, b.skillsRoot, "release-check").ok, false);
});

test("approve refuses a draft that no longer lints", async () => {
	const b = boot();
	// A hand-edited draft, written past createDraft: the install-time lint must still refuse it.
	fs.mkdirSync(path.join(b.draftRoot, "release-check"), { recursive: true });
	fs.writeFileSync(
		draftPath(b.draftRoot, "release-check"),
		renderDraft({ name: "release-check", description: "short", body: `${body()}\nghp_${"b".repeat(30)}` }),
		"utf8",
	);
	await b.command.def.handler("approve release-check", b.ctx);
	assert.equal(b.asks.length, 0);
	assert.equal(fs.existsSync(draftPath(b.skillsRoot, "release-check")), false);
	assert.match(b.last(), /cannot be installed[\s\S]*description[\s\S]*secret/);
});

test("confirm=false leaves the draft (approve) and deletes nothing (discard)", async () => {
	const b = boot({ answer: false });
	createDraft(b.draftRoot, fields());
	await b.command.def.handler("approve release-check", b.ctx);
	assert.equal(b.asks.length, 1);
	assert.equal(fs.existsSync(draftPath(b.draftRoot, "release-check")), true);
	assert.equal(fs.existsSync(draftPath(b.skillsRoot, "release-check")), false);
	assert.match(b.last(), /cancelled/);

	await b.command.def.handler("discard release-check", b.ctx);
	assert.equal(fs.existsSync(draftPath(b.draftRoot, "release-check")), true);
	assert.equal(b.asks.length, 2);

	const yes = boot({ answer: true });
	createDraft(yes.draftRoot, fields());
	await yes.command.def.handler("discard release-check", yes.ctx);
	assert.equal(fs.existsSync(path.join(yes.draftRoot, "release-check")), false);
	assert.equal(discardDraft(yes.draftRoot, "release-check").ok, false, "a missing draft is reported");
});

test("without UI, approve and discard refuse and touch nothing", async () => {
	const b = boot({ hasUI: false });
	createDraft(b.draftRoot, fields());
	await b.command.def.handler("approve release-check", b.ctx);
	await b.command.def.handler("discard release-check", b.ctx);
	assert.equal(b.asks.length, 0, "no dialog is even attempted");
	assert.equal(fs.existsSync(draftPath(b.draftRoot, "release-check")), true);
	assert.equal(fs.existsSync(draftPath(b.skillsRoot, "release-check")), false);
	assert.match(b.last(), /needs a dialog UI/);
	// listing still works without UI
	await b.command.def.handler("", b.ctx);
	assert.match(b.last(), /release-check — Run the release checklist/);
});

test("approve of a missing draft is reported, not installed", async () => {
	const b = boot();
	await b.command.def.handler("approve no-such-draft", b.ctx);
	assert.equal(b.asks.length, 0);
	assert.match(b.last(), /no draft named/);
});

// ---------- registration ----------

test("registers the tool and command on the lead, and nothing in a child run", () => {
	const draftRoot = tmpDir("xskill-draft-");
	const skillsRoot = tmpDir("xskill-skills-");
	process.env.PI_TASK_DEPTH = "1";
	let f = stubPi();
	registerSkilldraft(f.pi, { draftRoot, skillsRoot });
	assert.deepEqual([f.calls.tools.length, f.calls.commands.length], [0, 0]);

	process.env.PI_TASK_DEPTH = "0";
	f = stubPi();
	registerSkilldraft(f.pi, { draftRoot, skillsRoot });
	assert.deepEqual(f.calls.tools.map((t) => t.name), ["skill_draft"]);
	assert.deepEqual(f.calls.commands.map((c) => c.name), ["skill-drafts"]);
	assert.match(f.calls.tools[0].description, /draft/i);
	assert.match(f.calls.tools[0].description, /user installs it|user must|only the user/i);

	process.env.XIEGENT_SKILLDRAFT = "off";
	f = stubPi();
	registerSkilldraft(f.pi, { draftRoot, skillsRoot });
	assert.deepEqual([f.calls.tools.length, f.calls.commands.length], [0, 0]);
});

// ---------- the same rules through the real factory ----------

test("the registered tool refuses lint failures (no file, error result) and accepts a clean draft", async () => {
	const b = boot();
	const rejected = await run(b.tool, { action: "create", name: "release-check", description: "short", body: "" });
	assert.equal(rejected.isError, true);
	assert.match(rejected.content[0].text, /description must be 20\.\.1024[\s\S]*body must not be empty/);
	assert.equal(fs.existsSync(path.join(b.draftRoot, "release-check")), false, "a rejected draft writes nothing");

	const secret = await run(b.tool, { action: "create", name: "leaky", description: DESC, body: `token=ghp_${"c".repeat(30)}` });
	assert.equal(secret.isError, true);
	assert.match(secret.content[0].text, /secret/);
	assert.equal(fs.existsSync(path.join(b.draftRoot, "leaky")), false);

	const empty = await run(b.tool, { action: "list" });
	assert.match(empty.content[0].text, /No skill drafts/);
	const shown = await run(b.tool, { action: "show", name: "release-check" });
	assert.equal(shown.isError, true);
	assert.match(shown.content[0].text, /no draft named/);
});

test("patch through the tool refuses text found twice", async () => {
	const b = boot();
	createDraft(b.draftRoot, fields({ body: "Step one.\nStep one.\n" }));
	const res = await run(b.tool, { action: "patch", name: "release-check", old: "Step one.", new: "Step two." });
	assert.equal(res.isError, true);
	assert.match(res.content[0].text, /occurs 2 times/);
	assert.equal(readDraft(b.draftRoot, "release-check").body, "Step one.\nStep one.");
});

// ---------- frontmatter must survive the YAML round trip (docs/skills.md: malformed = not loaded) ----------

/** The frontmatter pi reads: the real `yaml` parser pi itself uses (node_modules/@earendil-works/pi-coding-agent). */
function frontmatter(file) {
	const text = fs.readFileSync(file, "utf8");
	assert.match(text, /^---\n/, "SKILL.md starts with frontmatter");
	const end = text.indexOf("\n---", 3);
	assert.notEqual(end, -1, "frontmatter is closed by a --- line");
	return parseYaml(text.slice(4, end));
}

test("YAML-significant description characters survive create, patch and approve", async () => {
	const b = boot();
	const tricky = 'Check "quoted" and \'single\' marks: run #build before release, or C:\\tmp\\bin; keep 100% of the steps.';
	const created = await run(b.tool, { action: "create", name: "release-check", description: tricky, body: body() });
	assert.notEqual(created.isError, true, created.content[0].text);
	assert.equal(frontmatter(draftPath(b.draftRoot, "release-check")).description, tricky, "draft frontmatter parses in YAML");
	assert.equal(readDraft(b.draftRoot, "release-check").description, tricky, "parseDraft reads the quoted value back");

	const patched = await run(b.tool, { action: "patch", name: "release-check", old: "2. Push the tag.", new: "2. Push the tag, then watch CI." });
	assert.notEqual(patched.isError, true, patched.content[0].text);
	assert.equal(readDraft(b.draftRoot, "release-check").description, tricky, "a body patch keeps the description verbatim");

	await b.command.def.handler("approve release-check", b.ctx);
	assert.match(b.last(), /Installed release-check/);
	const installed = frontmatter(draftPath(b.skillsRoot, "release-check"));
	assert.equal(installed.name, "release-check");
	assert.equal(installed.description, tricky, "the installed skill keeps its description through YAML");
	assert.equal(typeof installed.description, "string", "the description is one scalar, not a comment or a map");
});

test("parseDraft still accepts an unquoted legacy draft and keeps its text", () => {
	const legacy = `---\nname: release-check\ndescription: ${DESC}\n---\n\n# Release\n`;
	assert.deepEqual(parseDraft(legacy), { name: "release-check", description: DESC, body: "# Release" });
});

// ---------- install move: only EXDEV falls back to copy, and a failure cleans up ----------

const exdev = () => Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });

function approve(b) {
	return b.command.def.handler("approve release-check", b.ctx);
}

/** Re-registers the extension over the same temp roots with different install seams. */
function reboot(b, installFs) {
	const f = stubPi();
	registerSkilldraft(f.pi, { draftRoot: b.draftRoot, skillsRoot: b.skillsRoot, installFs });
	return {
		...b,
		...stubCtx({ hasUI: true, answer: true }),
		tool: f.calls.tools.find((t) => t.name === "skill_draft"),
		command: f.calls.commands.find((c) => c.name === "skill-drafts"),
	};
}

/** A working EXDEV copy path: the first rename fails across devices, the temp move succeeds. */
function copyAuthor() {
	let renames = 0;
	return {
		rename: (from, to) => {
			renames += 1;
			if (renames === 1) throw exdev();
			fs.renameSync(from, to);
		},
	};
}

/** The installed target must be absent, the draft intact, and no temp directory left behind. */
function assertCleanFailure(b) {
	assert.equal(fs.existsSync(draftPath(b.skillsRoot, "release-check")), false, "no half-installed target");
	assert.equal(fs.existsSync(path.join(b.draftRoot, "release-check", "SKILL.md")), true, "the draft is kept");
	const leftovers = fs.readdirSync(b.skillsRoot).filter((e) => e.startsWith(".release-check.tmp-"));
	assert.deepEqual(leftovers, [], "no temp sibling is left behind");
	assert.match(b.last(), /could not copy the draft/);
	assert.match(b.last(), /retry/);
}

test("a failed copy keeps the draft, leaves no target and no temp, and a retry succeeds", async () => {
	const b = boot({
		installFs: {
			rename: () => {
				throw exdev();
			},
			copyFile: () => {
				throw new Error("disk full");
			},
		},
	});
	createDraft(b.draftRoot, fields());
	await approve(b);
	assert.equal(b.asks.length, 1);
	assertCleanFailure(b);

	// Same roots, a working cross-device copy: the retry must succeed where a leftover target would refuse it.
	const retry = reboot(b, copyAuthor());
	await approve(retry);
	assert.match(retry.last(), /Installed release-check/);
	assert.equal(fs.existsSync(draftPath(b.skillsRoot, "release-check")), true);
	assert.equal(fs.existsSync(draftPath(b.draftRoot, "release-check")), false);
});

test("a failed rename of the temp copy into place also cleans up and keeps the draft", async () => {
	const b = boot();
	createDraft(b.draftRoot, fields());
	let renames = 0;
	const failing = reboot(b, {
		rename: () => {
			renames += 1;
			if (renames === 1) throw exdev();
			throw new Error("target busy");
		},
	});
	await approve(failing);
	assert.equal(renames, 2, "the move was tried, then the temp rename");
	assertCleanFailure(failing);

	// The retry, with a working rename chain, installs cleanly.
	const retry = reboot(b, copyAuthor());
	await approve(retry);
	assert.match(retry.last(), /Installed release-check/);
	assert.equal(fs.existsSync(draftPath(b.skillsRoot, "release-check")), true);
});

test("a rename failure other than EXDEV does not fall back to copying", async () => {
	const b = boot({ installFs: { rename: () => {
		throw Object.assign(new Error("permission denied"), { code: "EPERM" });
	} } });
	createDraft(b.draftRoot, fields());
	await approve(b);
	assert.match(b.last(), /could not move the draft/);
	assert.equal(fs.existsSync(draftPath(b.skillsRoot, "release-check")), false);
	assert.equal(fs.existsSync(path.join(b.draftRoot, "release-check", "SKILL.md")), true);
});

// ---------- install race: another session installing first is not ours to delete ----------

const THEIR_SKILL = `---\nname: "release-check"\ndescription: "installed by the other session first"\n---\n\n# Theirs\n`;

/** Creates the target dir another session would have installed, and returns its SKILL.md. */
function otherSessionsInstall(skillsRoot) {
	const file = draftPath(skillsRoot, "release-check");
	fs.mkdirSync(path.join(skillsRoot, "release-check"), { recursive: true });
	fs.writeFileSync(file, THEIR_SKILL, "utf8");
	return file;
}

test("losing the temp rename race keeps the other session's skill, ours' temp removed, draft kept", async () => {
	const b = boot();
	createDraft(b.draftRoot, fields());
	let renames = 0;
	let theirFile = "";
	const racing = reboot(b, {
		rename: (from, to) => {
			renames += 1;
			if (renames === 1) throw exdev();
			// The other session finishes its install between our copy and our temp rename.
			theirFile = otherSessionsInstall(b.skillsRoot);
			throw Object.assign(new Error("EEXIST: file already exists, rename"), { code: "EEXIST" });
		},
	});
	await approve(racing);
	assert.equal(renames, 2, "the move was tried, then the temp rename");
	assert.equal(fs.readFileSync(theirFile, "utf8"), THEIR_SKILL, "their install survives our failed rename");
	assert.deepEqual(
		fs.readdirSync(b.skillsRoot).filter((e) => e.startsWith(".release-check.tmp-")),
		[],
		"our own temp copy is removed",
	);
	assert.equal(fs.existsSync(path.join(b.draftRoot, "release-check", "SKILL.md")), true, "our draft is untouched");
	assert.match(racing.last(), /already exists/);
});

test("a direct move that loses the race also leaves the other session's skill alone", async () => {
	const b = boot();
	createDraft(b.draftRoot, fields());
	let theirFile = "";
	const losing = reboot(b, {
		rename: () => {
			theirFile = otherSessionsInstall(b.skillsRoot);
			throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
		},
	});
	await approve(losing);
	assert.equal(fs.readFileSync(theirFile, "utf8"), THEIR_SKILL, "their install is not deleted by the failed move");
	assert.equal(fs.existsSync(path.join(b.draftRoot, "release-check", "SKILL.md")), true, "our draft is untouched");
	assert.match(losing.last(), /already exists/);
});

// ---------- Windows reserved device names ----------

test("a Windows reserved device name is refused through the tool on every platform", async () => {
	const b = boot();
	for (const name of ["con", "prn", "aux", "nul", "com1", "com9", "lpt1", "lpt9", "CON", "Nul", "CoM3", "LpT4"]) {
		const opts = { action: "create", name, description: DESC, body: body() };
		if (name !== name.toLowerCase()) {
			// Name rule already refuses uppercase; the reserved list is checked case-insensitively.
			assert.match(lintDraft({ name, description: DESC, body: body() }).join("\n"), /reserved device name/);
			continue;
		}
		const res = await run(b.tool, opts);
		assert.equal(res.isError, true, `${name} must be refused`);
		assert.match(res.content[0].text, /reserved device name/);
		assert.match(res.content[0].text, /con, prn, aux, nul, com1-com9, lpt1-lpt9/);
		assert.equal(fs.existsSync(path.join(b.draftRoot, name)), false, `no file for ${name}`);
	}
	// A name that merely contains a reserved word is fine.
	const ok = await run(b.tool, { action: "create", name: "console-check", description: DESC, body: body() });
	assert.notEqual(ok.isError, true, ok.content[0].text);
});

test("lintDraft refuses a secret split between the description and the body, or over lines of the body", () => {
	const token = ["ghp", "_", "A1b2C3d4E5".repeat(4)].join("");
	const split = lintDraft(fields({ description: `${DESC} ${token.slice(0, 12)}`, body: token.slice(12) }));
	assert.equal(split.length, 1);
	assert.match(split[0], /^description and body together must not contain a secret \(matches a known secret shape/);
	assert.ok(!split[0].includes(token.slice(12, 18)));
	assert.match(lintDraft(fields({ description: `${DESC} password=Correct`, body: "HorseBattery" })).join("\n"), /together must not contain a secret/);
	assert.match(lintDraft(fields({ body: `${body()}\n${token.slice(0, 12)}\n${token.slice(12)}` })).join("\n"), /^body must not contain a secret/);
	assert.deepEqual(lintDraft(fields({ description: `${DESC} It needs a token`, body: "sk-learn\nnumpy-array-tools" })), []);
});
