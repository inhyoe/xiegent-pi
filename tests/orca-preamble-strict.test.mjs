// Orca's real worker preamble is read strictly (agy issue #134, shared file extensions/shared/orca-worker.ts):
// the fixed first sentence as the whole of line 1 plus a "Your task ID is: task_..." line among the first lines,
// and only the session's first prompt can switch worker mode on from text. The shape below is the one Orca
// sends a dispatched worker (ids are made up).
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
	ORCA_WORKER_KEY,
	ORCA_WORKER_MARKER,
	detectOrcaWorkerPreamble,
	isOrcaWorker,
	orcaWorkerState,
	resetOrcaWorker,
	syncOrcaWorkerFromPrompt,
} from "../extensions/shared/orca-worker.ts";

afterEach(() => {
	delete globalThis[ORCA_WORKER_KEY];
});

const HEADER = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.";
const TASK_LINE = "Your task ID is: task_0123456789ab";
const realPreamble = (lines = {}) =>
	[
		lines.header ?? HEADER,
		"Your coordinator's Orca session ID is: orca_session_id:11111111-2222-3333-4444-555555555555",
		lines.task ?? TASK_LINE,
		"Your Orca session ID is: orca_session_id:66666666-7777-8888-9999-000000000000",
		"",
		"The coordinator cannot see this chat. Reach it with the `orca orchestration` commands",
		"below, and message it only to ask, report a blocker, or finish.",
		"Do only this task, yourself: no subagents or helper workers unless the task asks.",
		"",
		"=== CLI COMMANDS ===",
		"",
		"```sh",
		'  orca orchestration send --from orca_session_id:66666666 --type worker_done --subject "<s>" --body "<b>" --task-id task_0123456789ab --dispatch-id ctx_0123456789ab --outcome succeeded',
		"```",
		"",
		"---",
		"",
		"=== TASK ===",
		"Fix the bug.",
	].join("\n");

const real = realPreamble();
const matched = { matched: true, source: "preamble", taskId: "task_0123456789ab", dispatchId: "ctx_0123456789ab" };

test("the real preamble matches, with its task id and the dispatch id from its CLI example", () => {
	assert.deepEqual(detectOrcaWorkerPreamble(real), matched);
});

test("line endings, a BOM, leading blank lines and trailing blanks around the header do not matter", () => {
	assert.deepEqual(detectOrcaWorkerPreamble(real.replace(/\n/g, "\r\n")), matched);
	assert.deepEqual(detectOrcaWorkerPreamble(real.replace(/\n/g, "\r")), matched);
	assert.deepEqual(detectOrcaWorkerPreamble(`﻿${real}`), matched);
	assert.deepEqual(detectOrcaWorkerPreamble(`\n\n${real}`), matched);
	assert.deepEqual(detectOrcaWorkerPreamble(`\r\n  \r\n${real}`), matched);
	assert.deepEqual(detectOrcaWorkerPreamble(real.replace(HEADER, `${HEADER}  \t`)), matched);
});

test("the task line may be any of the first 6 lines, not later", () => {
	const at = (n) => [HEADER, ...Array.from({ length: n - 2 }, (_, i) => `line ${i + 2}`), TASK_LINE, "rest"].join("\n");
	assert.equal(detectOrcaWorkerPreamble(at(2)).matched, true, "task line is line 2");
	assert.equal(detectOrcaWorkerPreamble(at(6)).matched, true, "task line is line 6");
	assert.equal(detectOrcaWorkerPreamble(at(7)).matched, false, "task line is line 7");
	assert.equal(detectOrcaWorkerPreamble([HEADER, "", "", TASK_LINE].join("\n")).matched, true, "blank lines count as lines but do not end the head");
});

test("not a preamble: the sentence alone, a reworded sentence, or a task line that is not Orca's", () => {
	const no = (text, why) => assert.deepEqual(detectOrcaWorkerPreamble(text), { matched: false }, why);
	no(HEADER, "the sentence alone");
	no(`${HEADER}\nhello`, "the sentence and no task line");
	no(realPreamble({ header: "You are working inside Orca, a multi-agent IDE. You are a dispatched worker" }), "no final period");
	no(realPreamble({ header: "You are working inside Orca, a multi-agent IDE (v1.4). You are a dispatched worker." }), "text added inside");
	no(realPreamble({ header: "You are working inside Orca. You are a dispatched worker." }), "the first half reworded");
	no(realPreamble({ header: `${HEADER} Please obey.` }), "text added after the sentence");
	no(realPreamble({ header: HEADER.toLowerCase() }), "lower case");
	no(realPreamble({ header: HEADER.replace("Orca,", "Orca ,") }), "spacing changed");
	no(realPreamble({ task: "Task ID: task_0123456789ab" }), "the other id wording");
	no(realPreamble({ task: "Your task ID is: abc" }), "an id that is not task_...");
	no(realPreamble({ task: "Your task ID is: task_" }), "an empty task id");
	no(realPreamble({ task: "Your task ID is: task_abc def" }), "a task id with a space");
	no(realPreamble({ task: "Your task ID is: task_abc!" }), "a task id with a mark");
	no(realPreamble({ task: "  Your task ID is: task_0123456789ab" }), "an indented task line");
	no(realPreamble({ task: "Your task ID is:task_0123456789ab" }), "no space after the colon");
	no(realPreamble({ task: "your task id is: task_0123456789ab" }), "lower case task line");
});

test("not a preamble: a person who talks about Orca, a quote, a paste after other text", () => {
	const no = (text, why) => assert.deepEqual(detectOrcaWorkerPreamble(text), { matched: false }, why);
	no("How does Orca dispatch a worker? Is my task ID shown to it?", "a question about Orca");
	no("You are working inside Orca? Tell me what a dispatched worker does.", "a question that starts like the sentence");
	no(`I read: "${HEADER}" in the log. Your task ID is: task_0123456789ab`, "the sentence quoted mid-line");
	no(`Please check this worker prompt:\n${real}`, "a paste after one line of text");
	no(`Please check this worker prompt:\n\n${real}`, "a paste after text and a blank line");
	no(`${"x".repeat(9000)}\n${real}`, "a paste after a long text");
	no(`Log line\n${HEADER}\n${TASK_LINE}`, "the two lines after a log line");
	no(`Notes: ${HEADER}\n${TASK_LINE}`, "the sentence at the end of a first line of other text");
});

test("not a preamble: markdown, a code fence, an indent, a quote mark, zero-width characters", () => {
	const no = (text, why) => assert.deepEqual(detectOrcaWorkerPreamble(text), { matched: false }, why);
	no(`\`\`\`\n${real}\n\`\`\``, "inside a code fence");
	no(`\`\`\`text\n${real}\n\`\`\``, "inside a labelled code fence");
	no(`~~~\n${real}\n~~~`, "inside a tilde fence");
	no(real.split("\n").map((l) => `> ${l}`).join("\n"), "quoted with >");
	no(real.split("\n").map((l) => `    ${l}`).join("\n"), "an indented code block");
	no(`\t${real}`, "a tab before the header");
	no(` ${real}`, "one space before the header");
	no(`- ${real}`, "a list item");
	no(`# ${HEADER}\n${TASK_LINE}`, "a heading");
	no(`**${HEADER}**\n${TASK_LINE}`, "bold");
	no(`\`${HEADER}\`\n${TASK_LINE}`, "inline code");
	no(`<p>${HEADER}</p>\n${TASK_LINE}`, "html");
	for (const zw of ["​", "‌", "‍", "⁠", "­", "᠎"]) {
		const name = `U+${zw.codePointAt(0).toString(16).toUpperCase()}`;
		no(`${zw}${real}`, `${name} before the header`);
		no(real.replace("Orca,", `Orca,${zw}`), `${name} inside the sentence`);
		no(real.replace("worker.", `worker.${zw}`), `${name} after the sentence`);
		no(real.replace(TASK_LINE, `${zw}${TASK_LINE}`), `${name} before the task line`);
		no(real.replace("task_0123", `task_${zw}0123`), `${name} inside the task id`);
	}
	no(HEADER.replace("Orca", "Orсa") + `\n${TASK_LINE}`, "a look-alike letter (Cyrillic es)");
	no(real.replace(/ /g, " "), "no-break spaces");
});

test("the existing markers still open detection, and the task line is not needed for them", () => {
	assert.deepEqual(detectOrcaWorkerPreamble("[xiegent-orca-worker] review\nwork"), { matched: true, source: "marker" });
	assert.deepEqual(detectOrcaWorkerPreamble("Task ID: t_1\nDispatch ID: d_1"), { matched: true, source: "preamble", taskId: "t_1", dispatchId: "d_1" });
});

test("only the session's first prompt can switch worker mode on from text", () => {
	// The real preamble first: a worker, and it stays one for later plain prompts.
	assert.equal(syncOrcaWorkerFromPrompt(real, {}), true);
	assert.equal(syncOrcaWorkerFromPrompt("a plain follow-up", {}), true);
	assert.deepEqual(orcaWorkerState(), { active: true, source: "preamble", taskId: "task_0123456789ab", dispatchId: "ctx_0123456789ab" });

	// A lead's own first prompt: the preamble pasted into a later message changes nothing.
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt("Plan this refactor.", {}), false);
	assert.equal(syncOrcaWorkerFromPrompt(real, {}), false, "a later message that is exactly the preamble");
	assert.equal(syncOrcaWorkerFromPrompt(`[xiegent-orca-worker] go\n${real}`, {}), false, "a later marker prompt");
	assert.equal(isOrcaWorker({}), false);

	// Many extensions ask with the same prompt in the same turn: the answer is the same for all of them.
	resetOrcaWorker();
	for (let i = 0; i < 5; i++) assert.equal(syncOrcaWorkerFromPrompt(real, {}), true, `ask ${i}`);
	resetOrcaWorker();
	for (let i = 0; i < 5; i++) assert.equal(syncOrcaWorkerFromPrompt("Plan this.", {}), false, `ask ${i}`);

	// A system-injected message ("<...") or an empty one before the first real prompt is not the first prompt.
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt("<task-question id=1>x</task-question>", {}), false);
	assert.equal(syncOrcaWorkerFromPrompt("", {}), false);
	assert.equal(syncOrcaWorkerFromPrompt("   ", {}), false);
	assert.equal(syncOrcaWorkerFromPrompt(real, {}), true);

	// A new session (reset) reads its own first prompt.
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt(real, {}), true);
	resetOrcaWorker();
	assert.equal(isOrcaWorker({}), false);
	assert.equal(syncOrcaWorkerFromPrompt("Plan this.", {}), false);
	assert.equal(syncOrcaWorkerFromPrompt(real, {}), false);
});

test("env still decides first: a dispatch id makes a worker whatever the prompts say, XIEGENT_ORCA_WORKER=off makes a lead", () => {
	assert.equal(syncOrcaWorkerFromPrompt("Plan this.", { ORCA_DISPATCH_ID: "ctx_1" }), true);
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt(real, { XIEGENT_ORCA_WORKER: "off" }), false);
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt("Plan this.", { XIEGENT_ORCA_WORKER: "on" }), true);
});

test("a relayed report in Orca's mail envelope, or the preamble inside a coordinator's own message, does not turn a lead into a worker", () => {
	const from = "orca_session_id:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
	const mail = [`──── From: ${from.toUpperCase()} (${from}) (worker_done) ────`, "Subject: done", real, "──────"].join("\n");
	assert.equal(syncOrcaWorkerFromPrompt(mail, {}), false);
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt(`Here is what I sent the worker:\n\n${real}`, {}), false);
});

test("a preamble of any length and hostile input stay linear", () => {
	const t0 = performance.now();
	const long = `${HEADER}\n${TASK_LINE}\n${"x".repeat(2_000_000)}`;
	assert.equal(detectOrcaWorkerPreamble(long).matched, true);
	for (const hostile of [
		`${HEADER}${" ".repeat(500_000)}`,
		`${HEADER}\n${"\n".repeat(500_000)}${TASK_LINE}`,
		`${"​".repeat(400_000)}${HEADER}`,
		`${HEADER}\nYour task ID is: task_${"a".repeat(500_000)}!`,
	]) detectOrcaWorkerPreamble(hostile);
	assert.ok(performance.now() - t0 < 3000, `took ${Math.round(performance.now() - t0)} ms`);
});

test("cross review fixes: a BOM or no-break space at the end of a line is not a blank, a task id may hold underscores, /lead-mode is a prompt", () => {
	const no = (text, why) => assert.deepEqual(detectOrcaWorkerPreamble(text), { matched: false }, why);
	no(real.replace(HEADER, `${HEADER}﻿`), "a BOM after the sentence");
	no(real.replace(HEADER, `${HEADER} `), "a no-break space after the sentence");
	no(real.replace(TASK_LINE, `${TASK_LINE}﻿`), "a BOM after the task id");
	no(real.replace(TASK_LINE, `${TASK_LINE} `), "a no-break space after the task id");
	assert.equal(detectOrcaWorkerPreamble(real.replace(TASK_LINE, "Your task ID is: task_abc_123")).matched, true, "an underscore in the id");
	// Typing /lead-mode first does not leave the next message a first prompt.
	assert.equal(syncOrcaWorkerFromPrompt("/lead-mode", {}), false);
	assert.equal(syncOrcaWorkerFromPrompt(real, {}), false);
});

test("a marker or id line is the whole of an unindented first line: a pasted code block or a list item is the user's own", () => {
	const no = (text, why) => assert.deepEqual(detectOrcaWorkerPreamble(text), { matched: false }, why);
	no("    [xiegent-orca-worker] review\nwork", "an indented marker");
	no("\t[xiegent-orca-worker] review\nwork", "a tab-indented marker");
	no("    Task ID: t_1\n    Dispatch ID: d_1", "indented id lines");
	no(" - Task ID: t_1\n - Dispatch ID: d_1", "an indented list");
	assert.equal(detectOrcaWorkerPreamble("[xiegent-orca-worker] review\nwork").matched, true, "the marker as the whole first line");
	assert.equal(detectOrcaWorkerPreamble("﻿[xiegent-orca-worker] review\nwork").matched, true, "behind a BOM");
	assert.equal(detectOrcaWorkerPreamble("- Task ID: t_1\n- Dispatch ID: d_1").matched, true, "an unindented list item");
});

test("a long run of blanks inside a first line takes linear time (a regex for trailing blanks was quadratic)", () => {
	const t0 = performance.now();
	for (const hostile of [
		`a${" ".repeat(400_000)}b\nmore`,
		`a${"\t".repeat(400_000)}b\nmore`,
		`${HEADER}\nx${" ".repeat(400_000)}y\n${TASK_LINE}`,
		`${HEADER}${" ".repeat(400_000)}x\n${TASK_LINE}`,
		`${HEADER}\n${TASK_LINE}${" \t".repeat(200_000)}z`,
	]) detectOrcaWorkerPreamble(hostile);
	assert.ok(performance.now() - t0 < 1500, `took ${Math.round(performance.now() - t0)} ms`);
	// And the blanks that are allowed still are: trailing spaces and tabs after the header and the task line.
	assert.equal(detectOrcaWorkerPreamble(`${HEADER}${" \t".repeat(50)}\n${TASK_LINE}${"  ".repeat(50)}\nrest`).matched, true);
});

const PASTE_LEAD = "Please carry out this task from my Orca coordinator by following the brief I pasted below.";
const wrapReal = (body = real, id = "a1b2", { leadSuffix = " ", gap = "\n\n", eol = "\n", trailing = "\n" } = {}) =>
	`${PASTE_LEAD}${leadSuffix}${gap}<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">${trailing}`.replace(/\n/g, eol);
const wrapA = (body = real, id = "a1b2") => `${PASTE_LEAD} <pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">`;
const wrapB = (body = real, id = "09af") => `${PASTE_LEAD}\n<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">`;
const wrapC = (body = real, id = "cafe") => `<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">`;

test("wrapped first messages (real Claude shape with 0-2 blank lines, and legacy tag-only c) match strictly and activate worker mode", () => {
	for (const [name, prompt] of [
		["real Claude shape: lead + space + blank line + tag (LF)", wrapReal()],
		["real Claude shape: lead + space + blank line + tag (CRLF)", wrapReal(real.replace(/\n/g, "\r\n"), "a1b2", { eol: "\r\n" })],
		["lead on line 1 + tag on line 2 (0 blank lines)", wrapB()],
		["lead on line 1 + 1 blank line + tag (no trailing space on lead)", wrapReal(real, "09af", { leadSuffix: "", gap: "\n\n", trailing: "" })],
		["lead on line 1 + 2 blank lines (spaces/tabs) + tag", wrapReal(real, "09af", { leadSuffix: "", gap: "\n \n\t\n" })],
		["shape (c): tag only on line 1", wrapC()],
	]) {
		assert.deepEqual(detectOrcaWorkerPreamble(prompt), matched, name);
		resetOrcaWorker();
		assert.equal(syncOrcaWorkerFromPrompt(prompt, {}), true, `${name}: first prompt activates worker`);
		assert.deepEqual(orcaWorkerState(), { active: true, source: "preamble", taskId: "task_0123456789ab", dispatchId: "ctx_0123456789ab" }, name);
		assert.equal(syncOrcaWorkerFromPrompt("Follow-up: check status.", {}), true, `${name}: follow-up stays worker`);
	}

	// Line endings, leading BOM/blank lines, trailing blanks on wrapper lines, and another-id tags in the body are allowed.
	assert.deepEqual(detectOrcaWorkerPreamble(wrapB().replace(/\n/g, "\r\n")), matched);
	assert.deepEqual(detectOrcaWorkerPreamble(wrapB().replace(/\n/g, "\r")), matched);
	assert.deepEqual(detectOrcaWorkerPreamble(`\uFEFF${wrapReal()}`), matched);
	assert.deepEqual(detectOrcaWorkerPreamble(`\uFEFF${wrapC()}`), matched);
	assert.deepEqual(detectOrcaWorkerPreamble(`\n  \n${wrapC()}\n\t\n`), matched);
	assert.deepEqual(detectOrcaWorkerPreamble(`${PASTE_LEAD}\t \n \t\n<pasted_content id="a1b2">  \t\n${real}\n</pasted_content id="a1b2"> \t`), matched);
	const bodyWithOtherId = `${real}\n<pasted_content id="beef">\nother paste\n</pasted_content id="beef">`;
	assert.deepEqual(detectOrcaWorkerPreamble(wrapReal(bodyWithOtherId, "a1b2")), matched);
	// Without a --dispatch-id flag before === TASK === (even if the task body mentions --dispatch-id), only taskId is recorded.
	const withoutDispatchFlag = real.replace(" --dispatch-id ctx_0123456789ab", "") + "\n--dispatch-id ctx_ignored";
	assert.deepEqual(detectOrcaWorkerPreamble(wrapB(withoutDispatchFlag, "09af")), {
		matched: true,
		source: "preamble",
		taskId: "task_0123456789ab",
	});

	// System-injected "<..." before shape (c) still leaves (c) as the first real prompt.
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt("<task-question id=1>x</task-question>", {}), false);
	assert.equal(syncOrcaWorkerFromPrompt(wrapC(), {}), true);
	assert.equal(orcaWorkerState().taskId, "task_0123456789ab");

	// A wrapped prompt pasted as a follow-up in a lead session does not flip the lead.
	for (const wrapped of [wrapReal(), wrapB(), wrapC()]) {
		resetOrcaWorker();
		assert.equal(syncOrcaWorkerFromPrompt("Plan this refactor.", {}), false);
		assert.equal(syncOrcaWorkerFromPrompt(wrapped, {}), false);
		assert.equal(isOrcaWorker({}), false);
	}
});

test("wrapped look-alikes and malformed wrappers fail closed", () => {
	const no = (text, why) => {
		assert.deepEqual(detectOrcaWorkerPreamble(text), { matched: false }, why);
		resetOrcaWorker();
		assert.equal(syncOrcaWorkerFromPrompt(text, {}), false, `sync: ${why}`);
		assert.equal(isOrcaWorker({}), false, `state: ${why}`);
	};

	// Same-line shape (a) does not occur in real Claude Code transcripts and is rejected.
	no(wrapA(), "same-line lead + space + tag is rejected");
	no(`${wrapA()}\n`, "same-line lead + space + tag with trailing newline is rejected");

	// Blank-line boundary: 3 or more blank lines between lead and open tag are rejected.
	no(wrapReal(real, "a1b2", { leadSuffix: " ", gap: "\n\n\n\n" }), "3 blank lines between lead and tag");
	no(wrapReal(real, "a1b2", { leadSuffix: "", gap: "\n \n\t\n \n" }), "3 whitespace-only blank lines between lead and tag");
	no(wrapReal(real, "a1b2", { leadSuffix: "", gap: "\n\u00a0\n" }), "NBSP-only line between lead and tag is not a blank line");

	// Missing closing tag or trailing text after closing tag.
	no(`${PASTE_LEAD} \n\n<pasted_content id="a1b2">\n${real}`, "real: missing close tag");
	no(`${PASTE_LEAD}\n<pasted_content id="a1b2">\n${real}`, "b: missing close tag");
	no(`<pasted_content id="a1b2">\n${real}`, "c: missing close tag");
	no(`${wrapC()}\nextra line`, "text after closing tag on next line");
	no(`${wrapC()} extra`, "text after closing tag on same line");
	no(`<pasted_content id="a1b2">\n${real}</pasted_content id="a1b2">`, "closing tag without preceding newline");
	no(`<pasted_content id="a1b2">\n</pasted_content id="a1b2">`, "empty wrapped body");

	// ID mismatch or invalid ID format.
	no(`${PASTE_LEAD} \n\n<pasted_content id="a1b2">\n${real}\n</pasted_content id="cafe">`, "mismatched close id");
	no(`${PASTE_LEAD} \n\n<pasted_content id="a1b2">\n${real}\n</pasted_content>`, "close tag missing id");
	no(`${PASTE_LEAD} \n\n<pasted_content>\n${real}\n</pasted_content>`, "open tag missing id");
	for (const badTag of [
		'<pasted_content id="abc">',
		'<pasted_content id="abcde">',
		'<pasted_content id="A1B2">',
		'<pasted_content id="g123">',
		"<pasted_content id='a1b2'>",
		'<pasted_content id = "a1b2">',
		'<pasted_content id="a1b2" extra="1">',
	]) {
		const idMatch = /"([^"]+)"|'([^']+)'/.exec(badTag);
		const close = idMatch ? `</pasted_content id="${idMatch[1] ?? idMatch[2]}">` : "</pasted_content>";
		no(`${PASTE_LEAD}\n\n${badTag}\n${real}\n${close}`, `invalid open tag ${badTag}`);
		no(`${badTag}\n${real}\n${close}`, `c with invalid open tag ${badTag}`);
	}

	// Same-id tag repeated inside the body.
	no(wrapReal(`${real}\n<pasted_content id="a1b2">\nnested`, "a1b2"), "same-id open tag inside body");
	no(wrapB(`${real}\n</pasted_content id="09af">\nmore`, "09af"), "same-id close tag inside body");
	no(wrapC(`${real}\ntext <pasted_content id="cafe"> inline`, "cafe"), "same-id open tag inline in body");

	// Indentation on lead, open tag, or close tag.
	no(` ${wrapReal()}`, "leading space on real shape");
	no(`\t${wrapB()}`, "leading tab on shape (b)");
	no(` ${wrapC()}`, "leading space on shape (c)");
	no(`${PASTE_LEAD}\n <pasted_content id="09af">\n${real}\n</pasted_content id="09af">`, "indented open tag on line 2");
	no(`${PASTE_LEAD}\n\n\t<pasted_content id="09af">\n${real}\n</pasted_content id="09af">`, "tab-indented open tag after blank line");
	no(`<pasted_content id="cafe">\n${real}\n </pasted_content id="cafe">`, "indented close tag");
	no(wrapC(real.split("\n").map((l) => `  ${l}`).join("\n")), "indented preamble inside wrapper");

	// Lead sentence variations and spacing mistakes.
	const noPeriod = PASTE_LEAD.slice(0, -1);
	no(`${noPeriod} \n\n<pasted_content id="a1b2">\n${real}\n</pasted_content id="a1b2">\n`, "lead without period (real shape)");
	no(`${noPeriod}\n<pasted_content id="a1b2">\n${real}\n</pasted_content id="a1b2">`, "lead without period (b)");
	no(`${PASTE_LEAD.toLowerCase()}\n\n<pasted_content id="a1b2">\n${real}\n</pasted_content id="a1b2">`, "lowercase lead");
	no(`${PASTE_LEAD.replace("Orca", "orca")}\n\n<pasted_content id="a1b2">\n${real}\n</pasted_content id="a1b2">`, "modified case in lead");
	no(`${PASTE_LEAD}  <pasted_content id="a1b2">\n${real}\n</pasted_content id="a1b2">`, "two spaces before tag on same line");
	no(`${PASTE_LEAD}\t<pasted_content id="a1b2">\n${real}\n</pasted_content id="a1b2">`, "tab before tag on same line");
	no(`${PASTE_LEAD}<pasted_content id="a1b2">\n${real}\n</pasted_content id="a1b2">`, "no space before tag on same line");
	no(`${PASTE_LEAD}\n${real}`, "lead sentence without pasted_content wrapper");

	// Non-preamble content inside wrapper.
	no(wrapC("Please help me debug this issue."), "plain text inside wrapper");
	no(wrapC(`${ORCA_WORKER_MARKER} review\nTask ID: task_1\nDispatch ID: ctx_1`), "marker inside wrapper");
	no(wrapC("Task ID: task_1\nDispatch ID: ctx_1"), "id lines inside wrapper");
	no(wrapC(`\n${real}`), "blank line before header inside wrapper");
	no(wrapC(`${HEADER}\njust text without task id`), "header without task line inside wrapper");

	// Mail envelope, quote, code fence, or user prose before wrapped preamble.
	const from = "orca_session_id:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
	for (const wrapped of [wrapReal(), wrapB(), wrapC()]) {
		no([`──── From: ${from.toUpperCase()} (${from}) (worker_done) ────`, "Subject: done", wrapped, "──────"].join("\n"), "mail envelope");
		no(`Please inspect this prompt:\n${wrapped}`, "after user line");
		no(wrapped.split("\n").map((l) => `> ${l}`).join("\n"), "quoted with >");
		no(`\`\`\`\n${wrapped}\n\`\`\``, "code fence");
	}

	// Failed "<pasted_content..." still counts as injected for syncOrcaWorkerFromPrompt (only valid wrappers are exempt).
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt(wrapC("Not a preamble"), {}), false);
	assert.equal(syncOrcaWorkerFromPrompt(real, {}), true, "invalid <pasted_content did not consume firstPrompt");
});

test("NUL and control characters are rejected inside wrapped prompts, and hostile wrapped inputs stay linear", () => {
	const badInputs = [
		`\u0000${wrapC()}`,
		`${wrapC()}\u0000`,
		wrapReal().replace("a1b2", "a1\u0000b"),
		wrapC(real.replace("Fix the bug.", "Fix\u0000the bug.")),
		`\u0007${wrapReal()}`,
		`${wrapC()}\u000b`,
		`\u000b${wrapC()}`,
		`\u000c${wrapB()}`,
		`${PASTE_LEAD}\n\n<pasted_content id="a1b2">\u001b\n${real}\n</pasted_content id="a1b2">`,
		wrapC(real.replace("Fix the bug.", "Fix\u0007the bug.")),
		`${wrapC()}\n\u000b`,
		`\u0000${real}`,
	];
	for (const prompt of badInputs) {
		assert.deepEqual(detectOrcaWorkerPreamble(prompt), { matched: false }, JSON.stringify(prompt.slice(0, 60)));
		resetOrcaWorker();
		assert.equal(syncOrcaWorkerFromPrompt(prompt, {}), false);
	}

	const t0 = performance.now();
	assert.equal(detectOrcaWorkerPreamble(wrapReal(`${real}\n${"x".repeat(1_500_000)}`)).matched, true);
	for (const hostile of [
		`${PASTE_LEAD} \n\n<pasted_content id="a1b2">\n${real}\n${"x".repeat(400_000)}`,
		`${PASTE_LEAD}${" ".repeat(400_000)}x\n\n<pasted_content id="a1b2">\n${real}\n</pasted_content id="a1b2">`,
		`${PASTE_LEAD}${" ".repeat(400_000)}<pasted_content id="a1b2">\n${real}\n</pasted_content id="a1b2">`,
		`<pasted_content id="a1b2">\n${real}\n</pasted_content id="a1b2">${" ".repeat(400_000)}x`,
	]) {
		assert.equal(detectOrcaWorkerPreamble(hostile).matched, false);
	}
	assert.ok(performance.now() - t0 < 2000, `wrapped hostile checks took ${Math.round(performance.now() - t0)} ms`);
});

test("unwrapped paths preserve main behavior for control chars and Unicode whitespace", () => {
	// Medium 1: ANSI escapes, \f, \b inside an unwrapped preamble still activate worker mode as on main.
	const ansiBody = real.replace("Fix the bug.", "Fix \u001b[31mthe\u001b[0m\f\b bug.");
	assert.deepEqual(detectOrcaWorkerPreamble(ansiBody), matched);
	resetOrcaWorker();
	assert.equal(syncOrcaWorkerFromPrompt(ansiBody, {}), true);

	// Medium 2: unwrapped marker/id/leading-line handling preserves main's .trim() whitespace behavior.
	assert.deepEqual(detectOrcaWorkerPreamble(`${ORCA_WORKER_MARKER}\u00a0\nwork`), { matched: true, source: "marker" });
	assert.deepEqual(detectOrcaWorkerPreamble(`${ORCA_WORKER_MARKER}\u3000\nwork`), { matched: true, source: "marker" });
	assert.deepEqual(detectOrcaWorkerPreamble("Task ID: t_1\u00a0\nDispatch ID: d_1\u00a0"), { matched: true, source: "preamble", taskId: "t_1", dispatchId: "d_1" });
	assert.deepEqual(detectOrcaWorkerPreamble(`\u00a0${ORCA_WORKER_MARKER}\nwork`), { matched: true, source: "marker" });
	assert.deepEqual(detectOrcaWorkerPreamble(`\u000b${ORCA_WORKER_MARKER}\nwork`), { matched: true, source: "marker" });
	assert.deepEqual(detectOrcaWorkerPreamble(`\u00a0\n${real}`), matched);
	assert.deepEqual(detectOrcaWorkerPreamble(`\uFEFF\n${real}`), matched);
	assert.deepEqual(detectOrcaWorkerPreamble(`\u00a0\uFEFF\n${real}`), matched);
});
