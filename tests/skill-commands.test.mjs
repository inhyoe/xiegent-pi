// `/<skill>` commands (extensions/xiegent-ux/skill-commands/index.ts; inhyoe/xiegent docs/specs/2026-11-29-agy-pi-split.md
// 2.6, U5, X4): every skill folder of this package gets a command with the skill's name that sends what typing
// `/skill:<name> <args>` sends. Covers: the real package list and the two skills with their own command, no name
// clash with any other command this package registers or with pi's built-in interactive commands, the idle and
// busy paths, arguments (trimmed, Markdown, code fences, Korean and English, NUL, 40,000 characters), a skill the
// session does not have, a throwing pi, lead-only registration, the off switch, and folder/name/frontmatter
// boundaries. Everything runs through the real module with a fake pi; the env is passed as an argument.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { OWN_COMMAND_SKILLS, registerSkillCommands, skillAliases, skillCommandText, skillDescription } from "../extensions/xiegent-ux/skill-commands/index.ts";
import { tmpDir } from "./tmp.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKILLS = path.join(ROOT, "skills");
const tmp = tmpDir("xg-skill-commands-");

function fakePi({ skills = null, getCommandsThrows = false } = {}) {
	const registered = [];
	const sent = [];
	const api = {
		registerCommand: (name, options) => void registered.push([name, options]),
		sendUserMessage: (text, options) => void sent.push([text, options]),
		getCommands: () => {
			if (getCommandsThrows) throw new Error("runtime gone");
			const names = skills ?? registered.map(([name]) => name);
			return [{ name: "tasks", source: "extension" }, ...names.map((name) => ({ name: `skill:${name}`, source: "skill" }))];
		},
	};
	return { api, registered, sent, command: (name) => registered.find(([n]) => n === name)?.[1] };
}

/** `signal` is set while an agent run streams; `waits` records each waitForIdle() call. */
function fakeCtx({ idle = true, signal = undefined, onWait = undefined } = {}) {
	const notes = [];
	const waits = [];
	const ctx = {
		isIdle: () => idle,
		signal,
		waitForIdle: async () => {
			waits.push("wait");
			await onWait?.();
		},
		ui: { notify: (text, type) => void notes.push([text, type]) },
	};
	return { notes, waits, ctx };
}

const REQUIRED_NEW_SKILLS = ["verify-and-stop", "code-review", "codebase-design"];
const OPTIONAL_SKILL_PATHS = [
	"security-review",
	"investigate-first",
	"improve-codebase-architecture",
	"ui-design/frontend-design",
	"ui-design/better-interface",
	"ui-design/emil-design-eng",
	"ui-design/impeccable",
	"colab-gpu",
	"device-qa",
];
const OPTIONAL_SKILL_NAMES = OPTIONAL_SKILL_PATHS.map((p) => p.split("/").at(-1));

const manifestSkillNames = () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
	const skills = pkg.pi.skills;
	assert.ok(Array.isArray(skills) && skills.length > 0, "package.json pi.skills must be a non-empty array");
	assert.ok(!skills.includes("./skills"), "package.json pi.skills must not expose the whole ./skills directory");
	return skills
		.map((entry) => {
			const match = /^\.\/skills\/([a-z0-9-]+)\/SKILL\.md$/.exec(entry);
			assert.ok(match, `expected explicit ./skills/<name>/SKILL.md entry, got: ${entry}`);
			assert.ok(fs.existsSync(path.join(ROOT, entry)), `manifest skill file missing: ${entry}`);
			return match[1];
		})
		.sort();
};

test("only root-manifest skills get /<name> except own-command skills; optional skills and xiegent-setup are excluded", () => {
	const allowed = manifestSkillNames();
	const aliases = skillAliases();
	const aliasNames = aliases.map((a) => a.name);
	assert.deepEqual(
		aliasNames,
		allowed.filter((name) => !OWN_COMMAND_SKILLS.has(name)),
	);
	assert.ok(aliasNames.includes("retro"), "/retro is the command the spec names (2.6)");
	for (const name of REQUIRED_NEW_SKILLS) {
		assert.ok(allowed.includes(name), `${name} must be in root pi.skills`);
		assert.ok(aliasNames.includes(name), `${name} must get a /<name> alias`);
	}
	for (const rel of OPTIONAL_SKILL_PATHS) {
		const name = rel.split("/").at(-1);
		assert.ok(fs.existsSync(path.join(SKILLS, ...rel.split("/"), "SKILL.md")), `${rel} exists on disk`);
		assert.ok(!allowed.includes(name), `optional skill ${rel} must not be in root pi.skills`);
		assert.ok(!aliasNames.includes(name), `optional skill ${rel} must not get a /<name> alias`);
	}
	assert.ok(OWN_COMMAND_SKILLS.has("xiegent-setup"), "xiegent-setup must be in OWN_COMMAND_SKILLS (R7)");
	assert.ok(!aliasNames.includes("xiegent-setup"), "xiegent-setup must not get a /xiegent-setup alias");
	// colab-gpu is an optional skill (setup checklist); the other own-command skills stay in the manifest.
	for (const name of OWN_COMMAND_SKILLS) assert.ok(name === "colab-gpu" || allowed.includes(name), `${name} is still a root-manifest skill`);
	for (const { name, description } of aliases) {
		const raw = fs.readFileSync(path.join(SKILLS, name, "SKILL.md"), "utf8");
		assert.ok(description.length > 0 && description.length <= 200, name);
		assert.ok(raw.includes(description.replace(/…$/, "")), `${name}: description is the frontmatter text`);
	}
});

// The lead loads these ten entries (package.json "pi.extensions"); the subs read process.env, so the lead case is
// set up the way tests/extension-groups.test.mjs does it and restored afterwards.
const SAVED_ENV = new Map();
for (const key of Object.keys(process.env)) {
	if (/^(PI_TASK_|XIEGENT_|ORCA_)/.test(key)) {
		SAVED_ENV.set(key, process.env[key]);
		delete process.env[key];
	}
}
after(() => {
	for (const [key, value] of SAVED_ENV) process.env[key] = value;
});

test("no /<skill> name is registered twice by this package, and each skill left out is registered by its own extension", async (t) => {
	// An empty csearch home: plain pi (no real ~/.csearch on this machine decides whether /colab-gpu shows).
	const savedCsearchHome = process.env.CSEARCH_HOME;
	process.env.CSEARCH_HOME = fs.mkdtempSync(path.join(tmpDir("xg-skill-cmds-"), "csearch-"));
	t.after(() => {
		if (savedCsearchHome === undefined) delete process.env.CSEARCH_HOME;
		else process.env.CSEARCH_HOME = savedCsearchHome;
	});
	const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
	const counts = new Map();
	const api = new Proxy(
		{
			registerCommand: (name) => void counts.set(name, (counts.get(name) ?? 0) + 1),
			on: () => () => {},
			getCommands: () => [],
			sendUserMessage: () => {},
			sendMessage: async () => {},
		},
		{ get: (target, key) => (key in target ? target[key] : () => {}) },
	);
	for (const entry of pkg.pi.extensions) {
		const mod = await import(new URL(`../${entry.replace(/^\.\//, "")}`, import.meta.url).href);
		await mod.default(api);
	}
	const twice = [...counts].filter(([, n]) => n > 1).map(([name]) => name);
	assert.deepEqual(twice, [], `pi would rename these to /<name>:1 and :2: ${twice.join(", ")}`);
	for (const { name } of skillAliases()) assert.equal(counts.get(name), 1, `/${name}`);
	for (const name of OWN_COMMAND_SKILLS) {
		// /colab-gpu registers only when csearch is set up; the hermetic CSEARCH_HOME is empty.
		assert.equal(counts.get(name), name === "colab-gpu" ? undefined : 1, `/${name} comes from its own extension`);
	}
	for (const name of OPTIONAL_SKILL_NAMES) assert.equal(counts.get(name), undefined, `optional /${name} must not be registered by default`);
	assert.equal(counts.get("tg-skill-reload"), undefined, "telegram command must not be registered by default");
});

test("no /<skill> name is one of pi's built-in interactive commands (those are matched before extension commands)", () => {
	const mode = path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "modes", "interactive", "interactive-mode.js");
	const source = fs.readFileSync(mode, "utf8");
	const builtins = new Set([...source.matchAll(/text === "\/([a-z][a-z0-9-]*)"/g)].map((m) => m[1]));
	assert.ok(builtins.has("reload") && builtins.has("model") && builtins.size >= 20, `parsed ${builtins.size} built-ins`);
	const clash = skillAliases().filter(({ name }) => builtins.has(name));
	assert.deepEqual(clash, []);
});

test("idle: /retro sends /skill:retro with skill expansion; arguments are trimmed and otherwise kept as typed", async () => {
	const pi = fakePi();
	registerSkillCommands(pi.api, { env: {} });
	const { ctx } = fakeCtx({ idle: true });
	const retro = pi.command("retro");
	await retro.handler("", ctx);
	await retro.handler("  지난번 PR review에서 놓친 것 \n", ctx);
	const fenced = "표를 봐:\n| a | b |\n|---|---|\n```ts\nconst x = 1;\n```";
	await retro.handler(fenced, ctx);
	const long = "x".repeat(40_000);
	await retro.handler(long, ctx);
	await retro.handler("a\u0000b", ctx);
	assert.deepEqual(pi.sent, [
		["/skill:retro", { expandPromptTemplates: true }],
		["/skill:retro 지난번 PR review에서 놓친 것", { expandPromptTemplates: true }],
		[`/skill:retro ${fenced}`, { expandPromptTemplates: true }],
		[`/skill:retro ${long}`, { expandPromptTemplates: true }],
		["/skill:retro a\u0000b", { expandPromptTemplates: true }],
	]);
});

test("busy with a streaming run: the expanded skill is steered, like a /skill: line typed while the agent runs", async () => {
	const pi = fakePi();
	registerSkillCommands(pi.api, { env: {} });
	const { ctx, notes, waits } = fakeCtx({ idle: false, signal: new AbortController().signal });
	await pi.command("tdd").handler("parser 먼저", ctx);
	assert.deepEqual(pi.sent, [["/skill:tdd parser 먼저", { expandPromptTemplates: true, deliverAs: "steer" }]]);
	assert.deepEqual(waits, []);
	assert.deepEqual(notes, []);
});

test("busy with no run (a compaction): it waits for idle and then sends, never steering into a refused prompt", async () => {
	const pi = fakePi();
	registerSkillCommands(pi.api, { env: {} });
	let sentBeforeIdle;
	const { ctx, waits } = fakeCtx({ idle: false, signal: undefined, onWait: () => void (sentBeforeIdle = pi.sent.length) });
	await pi.command("retro").handler("압축 중", ctx);
	assert.deepEqual(waits, ["wait"]);
	assert.equal(sentBeforeIdle, 0, "nothing is sent before idle");
	assert.deepEqual(pi.sent, [["/skill:retro 압축 중", { expandPromptTemplates: true }]]);
	// A waitForIdle that rejects (the session went away) is reported, not thrown, and sends nothing.
	const failing = fakePi();
	registerSkillCommands(failing.api, { env: {} });
	const broken = fakeCtx({ idle: false, onWait: () => Promise.reject(new Error("disposed")) });
	await assert.doesNotReject(() => failing.command("retro").handler("", broken.ctx));
	assert.deepEqual(failing.sent, []);
	assert.equal(broken.notes[0]?.[1], "error");
});

test("a skill the session does not have (filtered by settings) is reported, not sent as plain text", async () => {
	const pi = fakePi({ skills: ["tdd"] });
	registerSkillCommands(pi.api, { env: {} });
	const { ctx, notes } = fakeCtx();
	await pi.command("retro").handler("왜", ctx);
	assert.deepEqual(pi.sent, []);
	assert.equal(notes.length, 1);
	assert.equal(notes[0][1], "warning");
	assert.match(notes[0][0], /retro/);
});

test("a throwing pi or ctx never escapes the handler", async () => {
	const pi = fakePi({ getCommandsThrows: true });
	registerSkillCommands(pi.api, { env: {} });
	const { ctx, notes } = fakeCtx();
	await assert.doesNotReject(() => pi.command("retro").handler("", ctx));
	assert.equal(notes[0][1], "error");
	await assert.doesNotReject(() => pi.command("retro").handler("", { isIdle: () => true, ui: { notify: () => { throw new Error("stale"); } } }));
	await assert.doesNotReject(() => pi.command("retro").handler("", null));
	assert.deepEqual(pi.sent, []);
});

test("task children register nothing; XIEGENT_SKILL_COMMANDS=off registers nothing; other values keep it on", () => {
	for (const env of [{ PI_TASK_DEPTH: "1" }, { PI_TASK_DEPTH: "3" }, { XIEGENT_SKILL_COMMANDS: "off" }, { XIEGENT_SKILL_COMMANDS: " OFF " }]) {
		const pi = fakePi();
		assert.deepEqual(registerSkillCommands(pi.api, { env }), [], JSON.stringify(env));
		assert.equal(pi.registered.length, 0, JSON.stringify(env));
	}
	for (const env of [{}, { PI_TASK_DEPTH: "0" }, { XIEGENT_SKILL_COMMANDS: "0" }, { XIEGENT_SKILL_COMMANDS: "false" }, { XIEGENT_SKILL_COMMANDS: "" }]) {
		const pi = fakePi();
		assert.ok(registerSkillCommands(pi.api, { env }).includes("retro"), JSON.stringify(env));
	}
});

function skillsFixture(entries) {
	const dir = fs.mkdtempSync(path.join(tmp, "skills-"));
	for (const [name, body] of Object.entries(entries)) {
		if (body === "<file>") {
			fs.writeFileSync(path.join(dir, name), "not a folder");
			continue;
		}
		fs.mkdirSync(path.join(dir, name));
		if (body !== null) fs.writeFileSync(path.join(dir, name, "SKILL.md"), body);
	}
	return dir;
}

test("folder boundaries: invalid names, files, folders without SKILL.md and own-command skills are skipped", () => {
	const ok = (description) => `---\nname: x\ndescription: ${description}\n---\n\nbody\n`;
	const dir = skillsFixture({
		"good-one": ok("Good one."),
		"a": ok("Single letter."),
		[`a${"b".repeat(63)}`]: ok("64 chars."),
		[`a${"b".repeat(64)}`]: ok("65 chars."),
		"Upper": ok("Upper case."),
		"under_score": ok("Underscore."),
		"-lead": ok("Leading hyphen."),
		"trail-": ok("Trailing hyphen."),
		"no-skill-md": null,
		"plain-file": "<file>",
		"clarify": ok("Own command."),
		"colab-gpu": ok("Own command."),
		"xiegent-setup": ok("Own command."),
	});
	assert.deepEqual(
		skillAliases(dir).map((a) => a.name),
		["a", `a${"b".repeat(63)}`, "good-one"],
	);
	assert.deepEqual(skillAliases(path.join(tmp, "missing")), []);
});

test("descriptions: quotes, CRLF, missing or unclosed frontmatter, a body line, and the 200-character cap", () => {
	assert.equal(skillDescription('---\nname: a\ndescription: "Quoted: yes"\n---\n'), "Quoted: yes");
	assert.equal(skillDescription("---\r\nname: a\r\ndescription: 회고를 쓴다 - retro\r\n---\r\nbody"), "회고를 쓴다 - retro");
	assert.equal(skillDescription("no frontmatter\ndescription: body"), "");
	assert.equal(skillDescription("---\nname: a\ndescription: never closed\n"), "");
	assert.equal(skillDescription("---\nname: a\n---\ndescription: in the body\n"), "");
	const long = skillDescription(`---\ndescription: ${"가".repeat(300)}\n---\n`);
	assert.equal(long.length, 200);
	assert.ok(long.endsWith("…"));
	const dir = skillsFixture({ "no-desc": "---\nname: no-desc\n---\nbody\n" });
	assert.deepEqual(skillAliases(dir), [{ name: "no-desc", description: "/skill:no-desc" }]);
});

test("skillCommandText: the line a user would type", () => {
	assert.equal(skillCommandText("pr", undefined), "/skill:pr");
	assert.equal(skillCommandText("pr", "   "), "/skill:pr");
	assert.equal(skillCommandText("pr", 42), "/skill:pr");
	assert.equal(skillCommandText("pr", " 본문 쓰기 "), "/skill:pr 본문 쓰기");
});
