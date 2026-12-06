// R1-2 and R5-S2 (docs/specs/2026-11-14-subagent-arch-design.md): the parallel_plan tool
// description carries the one-implementer sentence (driven through the real gate factory), and
// no built-in role body starts with a "You are" persona sentence. Reverting S1 fails the
// description assertion; reverting any R5 row fails the body-start assertions.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import xiegentGate from "../extensions/xiegent-guard/gate/index.ts";

test("R1-2: the parallel_plan description says shared parts are one part for one implementer", () => {
	const saved = { PI_TASK_DEPTH: process.env.PI_TASK_DEPTH, XIEGENT_PARALLEL_GATE: process.env.XIEGENT_PARALLEL_GATE };
	process.env.PI_TASK_DEPTH = "0";
	delete process.env.XIEGENT_PARALLEL_GATE;
	try {
		const tools = new Map();
		xiegentGate({
			on: () => () => {},
			registerTool: (tool) => tools.set(tool.name, tool),
			registerCommand: () => {},
			sendMessage: () => {},
			sendUserMessage: () => {},
		});
		const plan = tools.get("parallel_plan");
		assert.ok(plan, "parallel_plan is registered");
		assert.ok(
			plan.description.includes("Parts that share decisions or files are one part for one implementer: do not split one feature across implementers."),
			plan.description,
		);
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
});

const AGENTS_DIR = fileURLToPath(new URL("../extensions/xiegent-task/agents/", import.meta.url));

/** The body after the frontmatter and any leading HTML comment lines. */
function bodyOf(name) {
	const text = fs.readFileSync(path.join(AGENTS_DIR, name), "utf8");
	const afterFrontmatter = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
	return afterFrontmatter.replace(/^(?:\s*<!--[\s\S]*?-->\s*)+/, "").trimStart();
}

test("R5-S2: no built-in role body starts with 'You are'; explore and librarian start read-only", () => {
	const files = fs.readdirSync(AGENTS_DIR).filter((f) => f.endsWith(".md")).sort();
	assert.equal(files.length, 11, `the 11 built-in roles: ${files.join(", ")}`);
	for (const file of files) {
		const body = bodyOf(file);
		assert.ok(!body.startsWith("You are"), `${file} body must not start with a persona sentence: ${body.slice(0, 60)}`);
	}
	assert.ok(bodyOf("explore.md").startsWith("This run is read-only."), bodyOf("explore.md").slice(0, 60));
	assert.ok(bodyOf("librarian.md").startsWith("This run is read-only."), bodyOf("librarian.md").slice(0, 60));
	assert.ok(bodyOf("reviewer.md").startsWith("Judge the work independently of its author."), bodyOf("reviewer.md").slice(0, 60));
});
