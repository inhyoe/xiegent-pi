// Search nudge (extensions/shared/search-nudge.ts): the second empty keyword search in one request
// gets a csearch hint appended to its result. Driven through a fake pi and the registered handlers.
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { registerSearchNudge } from "../extensions/shared/search-nudge.ts";
import { registerTaskChild } from "../extensions/xiegent-task/child-entry.ts";

const CSEARCH = "mcp__csearch__semantic_search";
const SEARCH_NUDGE = "[xiegent-search-nudge] Two keyword searches returned nothing. If you are looking for behavior, flow, or where something is handled, query mcp__csearch__semantic_search once in natural language to narrow down line numbers.";
const NO_MATCH = "No matches found for pattern: foo";
const NO_FILES = "No files found matching pattern: *.zz";

function fakePi({ tools = [{ name: CSEARCH }], getAllTools } = {}) {
	const handlers = {};
	const pi = {
		on(event, handler) { (handlers[event] ??= []).push(handler); },
		registerTool() {},
		registerCommand() {},
		getAllTools: getAllTools ?? (() => tools),
	};
	const emit = (event, payload, ctx = {}) => {
		let out;
		for (const h of handlers[event] ?? []) out = h(payload, ctx) ?? out;
		return out;
	};
	return { pi, handlers, emit };
}

function setup(opts, env = {}) {
	const f = fakePi(opts);
	registerSearchNudge(f.pi, env);
	return f;
}

const result = (toolName, text, extra = {}) => ({ toolName, content: [{ type: "text", text }], ...extra });
const nudged = (out) => out?.content?.at(-1)?.text === SEARCH_NUDGE;

test("second empty grep in a request gets the nudge appended after its content", () => {
	const { emit } = setup();
	emit("agent_start", {});
	assert.equal(emit("tool_result", result("grep", NO_MATCH)), undefined);
	const out = emit("tool_result", result("ffgrep", NO_MATCH));
	assert.equal(out.content.length, 2);
	assert.equal(out.content[0].text, NO_MATCH);
	assert.equal(out.content[1].type, "text");
	assert.equal(out.content[1].text, SEARCH_NUDGE);
});

test("empty find and fffind are file-name lookups and do not count", () => {
	const { emit } = setup();
	emit("agent_start", {});
	emit("tool_result", result("find", NO_FILES));
	assert.equal(emit("tool_result", result("fffind", NO_FILES)), undefined);
	emit("tool_result", result("grep", NO_MATCH));
	assert.equal(emit("tool_result", result("find", NO_FILES)), undefined, "one grep miss is still only one");
	assert.ok(nudged(emit("tool_result", result("grep", NO_MATCH))), "control: a second grep miss");
});

test("only grep misses whose path lies inside the session cwd count", () => {
	const cwd = path.join(os.tmpdir(), "nudge-ws");
	const miss = (emit, p) => emit("tool_result", result("grep", NO_MATCH, { input: p === undefined ? { pattern: "foo" } : { pattern: "foo", path: p } }), { cwd });
	const outside = setup();
	outside.emit("agent_start", {});
	for (const p of ["~/.cache/uv", path.join(os.tmpdir(), "other"), "..", "../nudge-ws-2"]) assert.equal(miss(outside.emit, p), undefined, p);
	assert.equal(miss(outside.emit, undefined), undefined, "the first miss inside cwd");
	assert.ok(nudged(miss(outside.emit, "src")), "control: the second miss inside cwd");
	const inside = setup();
	inside.emit("agent_start", {});
	miss(inside.emit, path.join(cwd, "lib"));
	assert.ok(nudged(miss(inside.emit, ".")));
});

test("nudge comes once per request", () => {
	const { emit } = setup();
	emit("agent_start", {});
	emit("tool_result", result("grep", NO_MATCH));
	assert.ok(nudged(emit("tool_result", result("grep", NO_MATCH))));
	assert.equal(emit("tool_result", result("grep", NO_MATCH)), undefined);
	assert.equal(emit("tool_result", result("grep", NO_MATCH)), undefined);
});

test("no nudge after csearch was already called in the request", () => {
	const { emit } = setup();
	emit("agent_start", {});
	emit("tool_result", result("grep", NO_MATCH));
	emit("tool_result", result(CSEARCH, "hits"));
	assert.equal(emit("tool_result", result("grep", NO_MATCH)), undefined);
});

test("a pending csearch call suppresses the hint before its result arrives", () => {
	const { emit } = setup();
	emit("agent_start", {});
	emit("tool_result", result("grep", NO_MATCH));
	assert.equal(emit("tool_call", { toolName: CSEARCH }), undefined);
	assert.equal(emit("tool_result", result("grep", NO_MATCH)), undefined);
	emit("tool_result", result(CSEARCH, "hits"));
});

test("counter and once-flag start over with the next request", () => {
	const { emit } = setup();
	emit("agent_start", {});
	emit("tool_result", result("grep", NO_MATCH));
	emit("agent_end", {});
	emit("agent_start", {});
	assert.equal(emit("tool_result", result("grep", NO_MATCH)), undefined, "one miss per request is not two");
	assert.ok(nudged(emit("tool_result", result("grep", NO_MATCH))));
	emit("agent_end", {});
	emit("agent_start", {});
	emit("tool_result", result("grep", NO_MATCH));
	assert.ok(nudged(emit("tool_result", result("grep", NO_MATCH))), "nudge allowed again in a new request");
});

test("tool results outside agent_start..agent_end leave content and the next request alone", () => {
	const { emit } = setup();
	const miss = () => emit("tool_result", result("grep", NO_MATCH));
	assert.equal(miss(), undefined);
	assert.equal(miss(), undefined);
	emit("agent_start", {});
	assert.equal(miss(), undefined);
	assert.ok(nudged(miss()));
	emit("agent_end", {});
	assert.equal(miss(), undefined);
	assert.equal(miss(), undefined);
});

test("nothing happens when the session has no csearch tool", () => {
	for (const opts of [{ tools: [{ name: "grep" }] }, { tools: [] }, { tools: "x" }]) {
		const { emit } = setup(opts);
		emit("agent_start", {});
		emit("tool_result", result("grep", NO_MATCH));
		assert.equal(emit("tool_result", result("grep", NO_MATCH)), undefined);
	}
});

test("getAllTools missing or throwing leaves the result unchanged", () => {
	const missing = fakePi();
	delete missing.pi.getAllTools;
	const throwing = fakePi({ getAllTools: () => { throw new Error("boom"); } });
	for (const f of [missing, throwing]) {
		registerSearchNudge(f.pi, {});
		f.emit("agent_start", {});
		f.emit("tool_result", result("grep", NO_MATCH));
		assert.equal(f.emit("tool_result", result("grep", NO_MATCH)), undefined);
	}
});

test("a tool lookup failure on the second miss does not move the hint to a later result", () => {
	let unavailable = true;
	const { emit } = setup({ getAllTools() {
		if (unavailable) throw new Error("tool list unavailable");
		return [{ name: CSEARCH }];
	} });
	emit("agent_start", {});
	assert.equal(emit("tool_result", result("grep", NO_MATCH)), undefined);
	assert.equal(emit("tool_result", result("grep", NO_MATCH)), undefined);
	unavailable = false;
	assert.equal(emit("tool_result", result("grep", NO_MATCH)), undefined);
});

test("XIEGENT_SEARCH_NUDGE=0 or off turns it off", () => {
	for (const v of ["0", "off", " OFF "]) {
		const { emit } = setup({}, { XIEGENT_SEARCH_NUDGE: v });
		emit("agent_start", {});
		emit("tool_result", result("grep", NO_MATCH));
		assert.equal(emit("tool_result", result("grep", NO_MATCH)), undefined, v);
	}
	const { emit } = setup({}, { XIEGENT_SEARCH_NUDGE: "1" });
	emit("agent_start", {});
	emit("tool_result", result("grep", NO_MATCH));
	assert.ok(nudged(emit("tool_result", result("grep", NO_MATCH))));
});

test("malformed results are not counted and never throw", () => {
	const bad = [
		{ toolName: "grep", content: "No matches found" },
		{ toolName: "grep", content: [] },
		{ toolName: "grep", content: [{ type: "image", data: "x" }] },
		{ toolName: "grep" },
		{ toolName: "grep", content: [{ type: "text", text: 5 }] },
		null,
		undefined,
		result("grep", NO_MATCH, { isError: true }),
		result("grep", "3 matches\nNo matches found"),
		result("read", NO_MATCH),
		result("grep", NO_FILES),
		result("find", NO_MATCH),
	];
	const { emit } = setup();
	emit("agent_start", {});
	for (const b of bad) assert.equal(emit("tool_result", b), undefined);
	// none of them counted: the first real miss is still only the first
	assert.equal(emit("tool_result", result("grep", NO_MATCH)), undefined);
	assert.ok(nudged(emit("tool_result", result("grep", NO_MATCH))));
});

test("registerTaskChild registers the nudge handler (lead and child both call it)", () => {
	const f = fakePi();
	registerTaskChild(f.pi, { baseEnv: { ...process.env, XIEGENT_SEARCH_NUDGE: "" } });
	f.emit("agent_start", {});
	f.emit("tool_result", result("grep", NO_MATCH));
	assert.ok(nudged(f.emit("tool_result", result("grep", NO_MATCH))));
});
