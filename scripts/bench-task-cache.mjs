// Offline sensitivity model for #173. No provider, tokenizer, child, or network calls.
// See docs/task-cache-sensitivity.md for the pinned weights, ignored surfaces and replay protocol.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { createTaskRegistry } from "../extensions/xiegent-task/task-registry.ts";

const STATUS = "xiegent-task:status";
const NOW = 1700000000000;
const STATIC = { baseline: 3108, skill: 1798, runtime: 1798 };
const hidden = (m) => m.role === "custom" && m.customType === STATUS && m.display === false;

// Explicit stand-in for the unmerged candidate. The CLI can instead exercise its actual pure filter.
function latestOnly(messages, current) {
	const last = messages.findLastIndex((m) => hidden(m) && m.content === current);
	return messages.filter((m, i) => !hidden(m) || i === last);
}

function statuses() {
	const tasks = createTaskRegistry({ send() {}, now: () => NOW });
	for (let i = 0; i < 8; i++) {
		const state = { label: `job ${i}`, target: "agent:backend", status: "running", startedAt: NOW };
		tasks.register({ state, controller: new AbortController(), done: Promise.resolve(), finish() {} });
	}
	const blocks = Array.from({ length: 20 }, (_, i) => tasks.statusBlock(NOW + i * 60_000));
	assert.equal(createHash("sha256").update(blocks.join("\n")).digest("hex"),
		"6ac685d8273f0204926de6b7e294ebdd2eb46136e155174a2a934715a989ed21",
		"recount the status weights before comparing a changed fixture");
	return blocks;
}

/** Only the identical block prefix of the immediately preceding request is reused. */
export function replay(stage, toolTokens, { filter = latestOnly, stress = false } = {}) {
	const history = [];
	let previous = [];
	let raw = 0, reused = 0, requests = 0, retries = 0, rereads = 0;
	function request(current) {
		const source = Object.freeze(history.slice());
		const view = stage === "runtime" ? filter(source, current.content) ?? source : source;
		// Stronger than matching prompt length: retain each correction, tool, notice and latest status in order.
		assert.deepEqual(view, stage === "runtime" ? source.filter((m) => !hidden(m) || m === current) : source);
		let samePrefix = true;
		for (const [i, m] of view.entries()) {
			raw += m.tokens;
			samePrefix &&= isDeepStrictEqual(previous[i], m);
			if (samePrefix) reused += m.tokens;
		}
		previous = view;
		requests++;
	}
	history.push(Object.freeze({ role: "system", tokens: STATIC[stage] }));
	for (const [turn, block] of statuses().entries()) {
		const status = Object.freeze({ role: "custom", customType: STATUS, display: false, content: block, tokens: 212 });
		history.push(Object.freeze({ role: "user", content: `correction ${turn}`, tokens: 0 }), status);
		request(status);
		const tool = Object.freeze({ role: "toolResult", content: `evidence ${turn}`, tokens: toolTokens });
		history.push(tool, Object.freeze({ role: "custom", customType: "xiegent-task", display: false, content: `<task-notification> ${turn}`, tokens: 0 }));
		request(status);
		if (stress && turn === 9) {
			retries++;
			request(status); // repeat the same request once
			rereads++;
			history.push(tool); // replay one actual result at a new position
			request(status);
		}
	}
	const uncached = raw - reused;
	return {
		stage, toolTokens, requests, retries, rereads, raw, reused, uncached,
		dynamicRaw: raw - requests * STATIC[stage],
		dynamicUncached: uncached - STATIC[stage],
		weighted10: Math.round(uncached + 0.1 * reused),
		weighted50: Math.round(uncached + 0.5 * reused),
	};
}

if (import.meta.main) {
	const candidate = process.argv[2];
	const filter = candidate
		? (await import(pathToFileURL(resolve(candidate, "extensions/xiegent-task/task-registry.ts")).href)).filterTaskStatus
		: latestOnly;
	assert.equal(typeof filter, "function", "candidate must export filterTaskStatus");
	const rows = [];
	for (const toolTokens of [0, 64, 2048, 8192]) {
		for (const stage of Object.keys(STATIC)) {
			rows.push(replay(stage, toolTokens, { filter }), replay(stage, toolTokens, { filter, stress: true }));
		}
	}
	console.log(JSON.stringify({ mode: candidate ? "candidate filter" : "simulated filter", offline: true, rows }, null, 2));
}
