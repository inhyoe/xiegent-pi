// Parallel editing by scope (extensions/xiegent-task/pre-guards.ts): the <scope> block built for parallel
// editors. withScopes is pure, so the block is asserted behaviourally through its return value.
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { unscopedParallelItems, withScopes } from "../extensions/xiegent-task/pre-guards.ts";
import { tmpDir } from "./tmp.mjs";

const work = tmpDir("xg-scopes-");
const item = (over = {}) => ({ description: "Change A", prompt: "Do the change.", subagent_type: "backend", ...over });
const spec = (over = {}) => ({ tools: ["read", "edit"], cwd: work, prompt: "Do the change.", ...over });

test("a single editing task with files and scope gets a scope block", () => {
	const before = spec();
	const abs = path.join(work, "lib/a.ts");
	const out = withScopes([item({ files: ["lib/a.ts"], scope: "Headers." })], [[before]]);
	assert.equal(out.length, 1);
	assert.equal(out[0].length, 1);
	const s = out[0][0];
	assert.deepEqual(s.files, [abs]);
	assert.ok(s.prompt.startsWith("Do the change.\n\n<scope>\n"), s.prompt);
	assert.ok(s.prompt.includes("Your part: Headers."), s.prompt);
	assert.ok(s.prompt.includes(`Files you may edit: ${abs}. Edits to other files are blocked.`), s.prompt);
	assert.ok(!s.prompt.includes("Other workers"), s.prompt);
	assert.ok(s.prompt.includes("Change only your part."), s.prompt);
	assert.ok(s.prompt.endsWith("\n</scope>"), s.prompt);
	assert.equal(s.routeText, "Do the change.\n\nScope: Headers.");
	assert.equal(before.prompt, "Do the change.", "the input spec is not mutated");
	assert.equal(before.files, undefined);
});

test("two editing tasks without files and scope are told of each other; the lead's own text stays in ownPrompt", () => {
	const items = [item(), item({ description: "Change B" })];
	const specs = [[spec()], [spec()]];
	assert.deepEqual(unscopedParallelItems(items, specs), ["Change A", "Change B"]);
	for (const [s] of withScopes(items, specs)) {
		assert.equal(s.prompt, "Do the change.\n\nOther tasks edit the same repository at the same time. Files they named: none.");
		assert.equal(s.ownPrompt, "Do the change.");
		assert.equal(s.files, undefined);
	}
});

test("only the part missing files or scope is named and told", () => {
	const items = [item({ files: ["a.ts"], scope: "A." }), item({ description: "Change B", files: ["b.ts"] })];
	const specs = [[spec()], [spec()]];
	assert.deepEqual(unscopedParallelItems(items, specs), ["Change B"]);
	const out = withScopes(items, specs);
	assert.ok(!out[0][0].prompt.includes("Other tasks edit"), out[0][0].prompt);
	assert.ok(out[0][0].prompt.includes("- backend: b.ts"), out[0][0].prompt);
	// Files without a scope: the block lists the peers, so no second peer line, and no empty "Your part".
	assert.ok(!out[1][0].prompt.includes("Other tasks edit"), out[1][0].prompt);
	assert.ok(out[1][0].prompt.includes("Other workers are changing these parts at the same time:\n- backend: A."), out[1][0].prompt);
	assert.ok(!out[1][0].prompt.includes("Your part"), out[1][0].prompt);
	assert.ok(out[0][0].prompt.includes("Your part: A."), out[0][0].prompt);
	assert.deepEqual(out[1][0].files, [path.join(work, "b.ts")]);
});

test("an editing task without files still gets the peer line next to a scoped one", () => {
	const out = withScopes([item({ files: ["a.ts"], scope: "A." }), item({ description: "Change B" })], [[spec()], [spec()]]);
	assert.equal(out[1][0].prompt, "Do the change.\n\nOther tasks edit the same repository at the same time. Files they named: a.ts.");
});

test("two scoped tasks see each other as peers", () => {
	const out = withScopes(
		[item({ files: ["a.ts"], scope: "Headers." }), item({ description: "Change B", files: ["b.ts"], scope: "Footers." })],
		[[spec()], [spec()]],
	);
	assert.ok(out[0][0].prompt.includes("Other workers are changing these parts at the same time:"), out[0][0].prompt);
	assert.ok(out[0][0].prompt.includes("- backend: Footers."), out[0][0].prompt);
	assert.ok(out[1][0].prompt.includes("- backend: Headers."), out[1][0].prompt);
});

test("tasks that are alone or read-only need no files or scope and are untouched", () => {
	const lone = spec({ tools: ["read"] });
	const out = withScopes([item({ category: "quick", subagent_type: undefined })], [[lone]]);
	assert.equal(out[0][0], lone);
	assert.equal(lone.files, undefined);
	const single = spec();
	const out2 = withScopes([item()], [[single]]);
	assert.equal(out2[0][0], single);
});

test("a trailing slash marks a directory for new files", () => {
	const out = withScopes([item({ files: ["new/"], scope: "New files." })], [[spec()]]);
	const dir = `${path.join(work, "new")}/`;
	assert.deepEqual(out[0][0].files, [dir]);
	assert.ok(out[0][0].prompt.includes(`Files you may edit: ${dir}.`), out[0][0].prompt);
});

test("every spec of a part gets the block", () => {
	const out = withScopes([item({ files: ["a.ts"], scope: "A." })], [[spec(), spec({ prompt: "Second." })]]);
	assert.equal(out[0].length, 2);
	assert.ok(out[0][0].prompt.includes("<scope>"), out[0][0].prompt);
	assert.ok(out[0][1].prompt.startsWith("Second.\n\n<scope>"), out[0][1].prompt);
	assert.equal(out[0][0].routeText, out[0][1].routeText);
});

test("scope entries resolve like the file tools: ~/ goes home, @ is stripped", () => {
	const out = withScopes([item({ files: ["~/shared.ts", "@lib/b.ts"], scope: "S." })], [[spec()]]);
	assert.deepEqual(out[0][0].files, [path.join(os.homedir(), "shared.ts"), path.join(work, "lib/b.ts")]);
});
