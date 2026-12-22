// Model notes (extensions/xiegent-ux/model-notes/index.ts): config/model-prompts.md blocks reach the
// `<model_notes>` system-prompt section for the session's own model, in the lead and in children.
// The wiring tests drive the real xiegent-ux group entry (the file package.json pi.extensions loads)
// with stub pi packages, so dropping the group registration fails them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	MAX_NOTE_CHARS,
	MODEL_NOTES_SECTION,
	NOTES_INTRO,
	noteFor,
	noteSection,
	parseModelPrompts,
	registerModelPrompts,
} from "../extensions/xiegent-ux/model-notes/index.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-model-notes-home-");
const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

const SAMPLE = [
	"# Title",
	"intro text that is not a block",
	"",
	"## claude-opus-5-5 Claude Opus 5.5 (lead)",
	"- opus rule one <!-- E-O1 -->",
	"- opus rule two",
	"",
	"## deepseek-v4.1-flash DeepSeek",
	"- deepseek rule <!-- a comment",
	"spanning lines -->",
	"",
	"## gemini Gemini family",
	"- gemini family rule",
	"## gemini-4-neon Neon (never reached: the family block above matches first)",
	"- neon rule",
	"## empty-block",
	"<!-- only a comment -->",
].join("\r\n");

test("parseModelPrompts: blocks in file order, comments and CRLF removed, title and empty blocks skipped", () => {
	const notes = parseModelPrompts(SAMPLE);
	assert.deepEqual(
		notes.map((n) => n.match),
		["claude-opus-5-5", "deepseek-v4.1-flash", "gemini", "gemini-4-neon"],
	);
	assert.equal(notes[0].text, "- opus rule one\n- opus rule two");
	assert.equal(notes[1].text, "- deepseek rule");
	assert.ok(notes.every((n) => !n.text.includes("\r") && !n.text.includes("<!--")));
});

test("noteFor: case-insensitive fragment match on provider/id, first block wins, no model means none", () => {
	const notes = parseModelPrompts(SAMPLE);
	assert.equal(noteFor(notes, "Anthropic/Claude-Opus-5-5")?.match, "claude-opus-5-5");
	assert.equal(noteFor(notes, "commandcode/deepseek/deepseek-v4.1-flash-fast")?.match, "deepseek-v4.1-flash");
	assert.equal(noteFor(notes, "google/antigravity-gemini-4-neon")?.match, "gemini", "the earlier family block wins");
	assert.equal(noteFor(notes, "anthropic/claude-sonnet-5-5"), undefined);
	// Opus/Sonnet 5.6 without a block of their own use the 5.5 block; nothing else borrows it.
	assert.equal(noteFor(notes, "anthropic/claude-opus-5-6")?.match, "claude-opus-5-5");
	assert.equal(noteFor(notes, "anthropic/claude-sonnet-5-6"), undefined, "no Sonnet 5.5 block in SAMPLE to fall back to");
	assert.equal(noteFor(notes, "anthropic/claude-opus-5-7"), undefined);
	// Only the exact final id borrows: a longer id or a 5.6 path segment does not.
	assert.equal(noteFor(notes, "anthropic/claude-opus-5-60"), undefined);
	assert.equal(noteFor(notes, "claude-opus-5-6/another-model"), undefined);
	const sonnet = parseModelPrompts("## claude-sonnet-5-5\n- s55\n");
	assert.equal(noteFor(sonnet, "anthropic/claude-sonnet-5-6")?.text, "- s55", "Sonnet 5.6 uses the Sonnet 5.5 block");
	assert.equal(noteFor(sonnet, "anthropic/claude-sonnet-5-60"), undefined);
	const own = parseModelPrompts("## claude-opus-5-5\n- old\n## claude-opus-5-6\n- new\n");
	assert.equal(noteFor(own, "anthropic/claude-opus-5-6")?.text, "- new", "a 5.6 block of its own wins over the 5.5 fallback");
	assert.equal(noteFor(notes, undefined), undefined);
	assert.equal(noteFor(notes, ""), undefined);
});

test("parseModelPrompts caps a block body at MAX_NOTE_CHARS", () => {
	const [note] = parseModelPrompts(`## big\n${"x".repeat(MAX_NOTE_CHARS + 500)}`);
	assert.equal(note.text.length, MAX_NOTE_CHARS);
});

/** before_agent_start handlers of one registerModelPrompts call on a fake pi. */
function hooks(opts) {
	const handlers = [];
	registerModelPrompts({ on: (ev, fn) => ev === "before_agent_start" && handlers.push(fn) }, opts);
	return handlers;
}

function fire(handlers, model, sections = {}) {
	for (const h of handlers) h({ systemPromptOptions: { sections } }, { model });
	return sections;
}

test("registerModelPrompts: sets the section for a matching model and clears it when the model has no block", () => {
	const dir = tmpDir("xg-model-notes-");
	const file = path.join(dir, "model-prompts.md");
	fs.writeFileSync(file, SAMPLE);
	const h = hooks({ file, env: {} });
	const sections = fire(h, { provider: "anthropic", id: "claude-opus-5-5" });
	assert.equal(sections[MODEL_NOTES_SECTION], `${NOTES_INTRO}\n- opus rule one\n- opus rule two`);
	const again = sections[MODEL_NOTES_SECTION];
	fire(h, { provider: "anthropic", id: "claude-opus-5-5" }, sections);
	assert.equal(sections[MODEL_NOTES_SECTION], again, "same file, same model: byte-identical section");
	fire(h, { provider: "anthropic", id: "claude-sonnet-5-5" }, sections);
	assert.equal(MODEL_NOTES_SECTION in sections, false, "a model switch to one without a block removes the old notes");
});

test("registerModelPrompts: inherited Opus notes keep the guidance without claiming evidence for 5.6", () => {
	const file = path.join(tmpDir("xg-model-notes-inherited-"), "model-prompts.md");
	fs.writeFileSync(file, SAMPLE);
	const h = hooks({ file, env: {} });
	const sections = fire(h, { provider: "anthropic", id: "claude-opus-5-6" });
	assert.equal(sections[MODEL_NOTES_SECTION], [
		"Failure patterns documented in two or more independent reports or past sessions. Before you report, check your own work against each one:",
		"- opus rule one",
		"- opus rule two",
	].join("\n"));
});

test("registerModelPrompts: missing file, missing model, or missing sections never throw and add nothing", () => {
	const h = hooks({ file: path.join(tmpDir("xg-model-notes-missing-"), "nope.md"), env: {} });
	assert.deepEqual(fire(h, { provider: "anthropic", id: "claude-opus-5-5" }), {});
	const dir = tmpDir("xg-model-notes-nomodel-");
	const file = path.join(dir, "model-prompts.md");
	fs.writeFileSync(file, SAMPLE);
	const h2 = hooks({ file, env: {} });
	assert.deepEqual(fire(h2, undefined), {});
	assert.deepEqual(fire(h2, { provider: "anthropic" }), {});
	for (const fn of h2) assert.doesNotThrow(() => fn({}, { model: { provider: "anthropic", id: "claude-opus-5-5" } }));
});

test("registerModelPrompts: XIEGENT_MODEL_NOTES=off registers nothing", () => {
	assert.equal(hooks({ file: "unused", env: { XIEGENT_MODEL_NOTES: "off" } }).length, 0);
	assert.equal(hooks({ file: "unused", env: { XIEGENT_MODEL_NOTES: "" } }).length, 1);
});

test("registerModelPrompts: an edited file is picked up on the next turn", () => {
	const dir = tmpDir("xg-model-notes-edit-");
	const file = path.join(dir, "model-prompts.md");
	fs.writeFileSync(file, "## claude-opus-5-5\n- old\n");
	const h = hooks({ file, env: {} });
	assert.equal(fire(h, { provider: "anthropic", id: "claude-opus-5-5" })[MODEL_NOTES_SECTION], `${NOTES_INTRO}\n- old`);
	fs.writeFileSync(file, "## claude-opus-5-5\n- a newer and longer rule\n");
	assert.equal(fire(h, { provider: "anthropic", id: "claude-opus-5-5" })[MODEL_NOTES_SECTION], `${NOTES_INTRO}\n- a newer and longer rule`);
});

// ---- the real xiegent-ux group entry: lead and child sessions ----

const tmp = tmpDir("xg-model-notes-factory-");
fs.cpSync(path.join(repoRoot, "extensions"), path.join(tmp, "extensions"), { recursive: true });
fs.mkdirSync(path.join(tmp, "config"));
fs.writeFileSync(path.join(tmp, "config", "model-prompts.md"), SAMPLE);
const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\nexport const buildSessionProjection = () => ({ entries: [] });\nexport const estimateTokens = () => 0;\nexport const findCutPoint = () => ({ firstKeptEntryIndex: 0 });\nexport const SettingsManager = {};\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text {}\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");
const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir);

/** All before_agent_start handlers the real xiegent-ux group entry registers under `depth`. */
async function factoryHooks(depth) {
	const prev = { depth: process.env.PI_TASK_DEPTH, agent: process.env.PI_CODING_AGENT_DIR };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	if (depth === undefined) delete process.env.PI_TASK_DEPTH;
	else process.env.PI_TASK_DEPTH = String(depth);
	delete globalThis[Symbol.for("xiegent.task.handoff")];
	try {
		const { default: factory } = await import(`${pathToFileURL(path.join(tmp, "extensions", "xiegent-ux", "index.ts")).href}?depth=${depth ?? "lead"}`);
		const handlers = [];
		await factory({
			on: (ev, fn) => {
				if (ev === "before_agent_start") handlers.push(fn);
				return () => {};
			},
			registerTool: () => {},
			registerProvider: () => {},
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			registerShortcut: () => {},
			registerFlag: () => {},
			sendMessage: async () => {},
			sendUserMessage: async () => {},
			appendEntry: () => {},
			setActiveTools: () => {},
			getActiveTools: () => [],
			getAllTools: () => [],
			events: { on: () => () => {}, emit: () => {} },
		});
		return handlers;
	} finally {
		if (prev.depth === undefined) delete process.env.PI_TASK_DEPTH;
		else process.env.PI_TASK_DEPTH = prev.depth;
		process.env.PI_CODING_AGENT_DIR = prev.agent;
	}
}

/** Runs every handler like pi does, ignoring handlers that need more of ctx than this test gives. */
async function fireAll(handlers, model) {
	const sections = {};
	for (const h of handlers) {
		try {
			await h({ type: "before_agent_start", prompt: "hi", systemPromptOptions: { sections } }, { model, cwd: tmp, ui: { notify() {} } });
		} catch {
			/* other handlers may need a fuller ctx; only the model notes section is checked */
		}
	}
	return sections;
}

test("lead session (real xiegent-ux entry): the lead model's block reaches <model_notes>", async () => {
	const sections = await fireAll(await factoryHooks(undefined), { provider: "anthropic", id: "claude-opus-5-5" });
	assert.equal(sections[MODEL_NOTES_SECTION], noteSection(parseModelPrompts(SAMPLE)[0]));
});

test("child session (real xiegent-ux entry, PI_TASK_DEPTH=1): the attempt model's block reaches <model_notes>", async () => {
	const sections = await fireAll(await factoryHooks(1), { provider: "commandcode", id: "deepseek/deepseek-v4.1-flash-fast" });
	assert.equal(sections[MODEL_NOTES_SECTION], `${NOTES_INTRO}\n- deepseek rule`);
});

// ---- the shipped notes file ----

test("config/model-prompts.md: every block parses under the cap and every E- id has an entry in the evidence doc", () => {
	const src = fs.readFileSync(path.join(repoRoot, "config", "model-prompts.md"), "utf8");
	const evidence = fs.readFileSync(path.join(repoRoot, "docs", "model-prompts-evidence.md"), "utf8");
	const notes = parseModelPrompts(src);
	assert.ok(notes.length >= 1, "the shipped file has at least one block");
	for (const n of notes) assert.ok(n.text.length < MAX_NOTE_CHARS, `${n.match}: ${n.text.length} chars reaches the cap`);
	const ids = [...src.matchAll(/<!--\s*(E-[A-Z]\d+)\s*-->/g)].map((m) => m[1]);
	assert.ok(ids.length >= notes.length, "every block cites at least one evidence id");
	for (const id of ids) assert.ok(evidence.includes(`**${id}**`), `${id} has no entry in docs/model-prompts-evidence.md`);
	const lines = notes.flatMap((n) => n.text.split("\n").filter((l) => l.startsWith("- ")));
	const raw = src.split(/\r?\n/).filter((l) => l.startsWith("- ") && /<!--\s*E-[A-Z]\d+\s*-->/.test(l));
	assert.equal(lines.length, raw.length, "every rule line in a block carries an evidence id");
});

// ---- blocks vs the shipped model mapping ----

// Every `provider/id` string anywhere in the parsed xiegent-task.json (role models, fallbacks, routes).
// Strings with spaces (the description) are not model ids.
function modelIdsIn(value, out = []) {
	if (typeof value === "string") {
		if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._\/-]+$/.test(value)) out.push(value);
	} else if (Array.isArray(value)) {
		for (const v of value) modelIdsIn(v, out);
	} else if (value && typeof value === "object") {
		for (const v of Object.values(value)) modelIdsIn(v, out);
	}
	return out;
}

// Fragments of blocks that no model picks through noteFor: renamed away, or shadowed by an earlier block.
function unmatchedFragments(notes, modelIds, exempt) {
	const picked = new Set(modelIds.map((m) => noteFor(notes, m)?.match).filter(Boolean));
	return notes.map((n) => n.match).filter((f) => !exempt.has(f) && !picked.has(f));
}

// The lead model comes from pi settings, not from xiegent-task.json.
const LEAD_FRAGMENTS = new Set(["claude-opus-5-5"]);

test("config/model-prompts.md: every non-lead block is picked by some model in config/xiegent-task.json", () => {
	const notes = parseModelPrompts(fs.readFileSync(path.join(repoRoot, "config", "model-prompts.md"), "utf8"));
	const ids = modelIdsIn(JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xiegent-task.json"), "utf8")));
	assert.ok(ids.length >= 1, "the mapping names at least one model");
	assert.ok(!ids.some((id) => /\s/.test(id)), "no description text counted as a model id");
	assert.deepEqual(unmatchedFragments(notes, ids, LEAD_FRAGMENTS), []);
});

test("unmatchedFragments: a renamed model, a shadowed block, case and the lead exemption", () => {
	const shipped = [
		{ match: "claude-opus-5-5", text: "- o" },
		{ match: "claude-sonnet-5-5", text: "- s" },
		{ match: "model-b", text: "- m" },
	];
	const ids = ["Anthropic/Claude-Sonnet-5-5", "vendor/model-b-1.0"];
	assert.deepEqual(unmatchedFragments(shipped, ids, LEAD_FRAGMENTS), []);
	// The model-b id changes: its notes would stop silently, so the check names the block.
	assert.deepEqual(unmatchedFragments(shipped, [ids[0], "vendor/model-other-2.0"], LEAD_FRAGMENTS), ["model-b"]);
	// Without the exemption the lead block is reported too.
	assert.deepEqual(unmatchedFragments(shipped, ids, new Set()), ["claude-opus-5-5"]);
	// SAMPLE: the `gemini` family block sits above `gemini-4-neon`, so a neon model never reaches it.
	const sample = parseModelPrompts(SAMPLE);
	assert.deepEqual(
		unmatchedFragments(sample, ["google/antigravity-gemini-4-neon", "commandcode/deepseek/deepseek-v4.1-flash-fast"], LEAD_FRAGMENTS),
		["gemini-4-neon"],
	);
	assert.deepEqual(modelIdsIn({ description: "model = provider/id, thinking = off", roles: { a: { model: "x/y", fallback: ["p/q/r"] } } }), [
		"x/y",
		"p/q/r",
	]);
});
