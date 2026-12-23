// xiegent-ux/tool-guidelines: rules of other packages' tools that repeat the tool's own texts are left out, every other line stays.
import test from "node:test";
import assert from "node:assert/strict";

import toolGuidelines from "../extensions/xiegent-ux/tool-guidelines/index.ts";

function handler() {
	const handlers = [];
	toolGuidelines({ on: (event, fn) => handlers.push([event, fn]) });
	assert.deepEqual(handlers.map(([event]) => event), ["before_agent_start"]);
	return handlers[0][1];
}

// The lines as pi-ask-user 0.17.2, pi-webfetch, pi-lsp 0.49.12 and rpiv-todo 2.16.0 ship them. `true` marks a line that says something its tool does not.
const LINES = {
	ask_user: [
		["Before calling ask_user, gather context with tools (read/web/ref) and pass a short summary via the context field."],
		["Use ask_user when the user's intent is ambiguous, when a decision requires explicit user input, or when multiple valid options exist.", true],
		["Ask one focused question per ask_user call by default."],
		["Use questions (2-4 entries) only for independent decisions whose prerequisites are already settled; ask anything that depends on another answer in a later ask_user call.", true],
		["With questions, put every question inside questions. A top-level question is only shown as the batch heading and is never asked or answered."],
		["Do not combine multiple numbered, multipart, or unrelated questions into one question's text.", true],
	],
	webfetch: [["Use webfetch when a specific URL must be retrieved."], ["Prefer markdown format unless raw HTML or plain text is explicitly needed."], ["The tool is read-only and does not modify files."]],
	lsp_diagnostics: [
		["Use lsp_diagnostics when files need diagnostics from a configured LSP server."],
		["Use the server parameter only when the user asks for a specific configured LSP server or multiple servers match the same extension."],
		["If a configured server command is missing, report the configuration error and suggest installing it or updating the server's command in pi-lsp.json.", true],
	],
	lsp_fix: [["Use lsp_fix for files handled by a configured LSP code-action server."], ["Use kind when the server needs a specific source action kind such as source.organizeImports."]],
	todo: [
		["Use `todo` for complex work with 3+ steps, when the user gives you a list of tasks, or immediately after receiving new instructions to capture requirements. Skip it for single trivial tasks and purely conversational requests.", true],
		["When starting a task from the todo list, mark it in_progress BEFORE beginning work. Mark it completed IMMEDIATELY when done — never batch completions. Exactly one task in_progress at a time.", true],
		["Never mark a task completed if tests are failing, the implementation is partial, or you hit unresolved errors — keep it in_progress and create a new task for the blocker instead.", true],
		["Task status is a 4-state machine: pending → in_progress → completed, plus deleted as a tombstone. Pass activeForm (present-continuous label, e.g. 'researching existing tool') when marking in_progress."],
		['To change a task\'s status, call update with the task id and the target status, e.g. {"action":"update","id":3,"status":"completed"} or {"action":"update","id":3,"status":"in_progress","activeForm":"writing tests"}. status is the field that changes the task; an update without a mutable field (status or another) is rejected.'],
		["Use blockedBy to express dependencies (A is blocked by B). On create, pass blockedBy as the initial set. On update, use addBlockedBy / removeBlockedBy (additive merge — do not resend the full array). Cycles are rejected."],
		["To create several independent tasks at once, pass create with tasks: [{subject}, ...]. Do not also pass subject. tasks[] cannot blockedBy each other (ids do not exist until the call commits); create the prerequisite first, then the dependent with blockedBy. Dependency chains stay single-create."],
		["list hides tombstoned (deleted) tasks by default; pass includeDeleted:true to see them. Pass status to filter by a single status."],
		["Subject must be short and imperative (e.g. 'Research existing tool'); description is for long-form detail. activeForm is a present-continuous label shown while in_progress."],
	],
};
const all = (tool) => LINES[tool].map(([line]) => line);
const kept = (tool) => LINES[tool].filter(([, own]) => own).map(([line]) => line);

test("lines that repeat the tool's own texts go, the rules only the line states stay, also under the mcp__ name of the same tool", () => {
	const names = Object.keys(LINES);
	const toolGuidelinesOption = Object.fromEntries(names.flatMap((n) => [[n, all(n)], [`mcp__x__${n}`, all(n)]]));
	const event = { systemPromptOptions: { toolGuidelines: toolGuidelinesOption, promptGuidelines: all("webfetch") } };
	handler()(event);
	for (const n of names) {
		assert.deepEqual(toolGuidelinesOption[n], kept(n), n);
		assert.deepEqual(toolGuidelinesOption[`mcp__x__${n}`], kept(n), `${n}, second name`);
	}
	assert.deepEqual(event.systemPromptOptions.promptGuidelines, all("webfetch"), "only tool guidelines are touched");
});

test("a line that a new version adds or rewords stays, and so do the rules of pi's own tools", () => {
	const toolGuidelinesOption = {
		todo: ["A task status is one of five states.", "Archive finished tasks."],
		webfetch: ["Use webfetch when a specific URL must be retrieved. Ask before you download a large file."],
		read: ["Use read to examine files instead of cat or sed."],
		edit: ["Each edits[].oldText must exactly and uniquely match the original file."],
	};
	const before = structuredClone(toolGuidelinesOption);
	handler()({ systemPromptOptions: { toolGuidelines: toolGuidelinesOption } });
	assert.deepEqual(toolGuidelinesOption, before);
});

test("an event without these options, or with another shape, changes nothing", () => {
	const run = handler();
	for (const event of [undefined, {}, { systemPromptOptions: {} }, { systemPromptOptions: { toolGuidelines: null } }, { systemPromptOptions: { toolGuidelines: { todo: "text", x: [1, null] } } }]) {
		const before = structuredClone(event);
		assert.doesNotThrow(() => run(event));
		assert.deepEqual(event, before);
	}
});
