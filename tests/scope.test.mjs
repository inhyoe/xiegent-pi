// Parallel editing by scope (extensions/xiegent-task/pre-guards.ts): the <scope> block built for parallel
// editors. withScopes is pure, so the block is asserted behaviourally through its return value.
import assert from "node:assert/strict";
import fs from "node:fs";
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

test("only parts that may reach the same files are named", () => {
	const b = (over) => item({ description: "Change B", ...over });
	const named = (items, cwd = {}) => unscopedParallelItems(items, items.map((_, i) => [spec(cwd[i] ? { cwd: cwd[i] } : {})]));
	const a = item({ files: ["lib/a.ts"] });
	assert.deepEqual(named([a, b({ files: ["lib/b.ts"] })]), [], "separate files");
	assert.deepEqual(named([a, b({ files: ["lib/a.ts.md", "lib/a/"] })]), [], "a longer name is another path");
	assert.deepEqual(named([a, b({ files: ["lib/a.ts"] })]), ["Change A", "Change B"], "one file, no scope");
	assert.deepEqual(named([a, b({ files: ["lib/"] })]), ["Change A", "Change B"], "a folder around it");
	assert.deepEqual(named([a, b({ files: [path.join(work, "lib", "x", "..", "a.ts")], scope: "Footer." })]), ["Change A"], "the part that says nothing");
	assert.deepEqual(named([a, b({ files: ["a.ts"] })], { 1: path.join(work, "lib") }), ["Change A", "Change B"], "each entry resolves in its own cwd");
	assert.deepEqual(named([a, b({}), item({ description: "Change C", files: ["c.ts"] })]), ["Change B"], "no files");
	assert.deepEqual(named([a, b({ worktree: true })]), [], "a worktree of its own");
	assert.deepEqual(named([a, b({ worktree: true }), item({ description: "Change C" })]), ["Change C"]);
});

test("files without a scope: the block lists the peers", () => {
	const items = [item({ files: ["a.ts"], scope: "A." }), item({ description: "Change B", files: ["b.ts"] })];
	const specs = [[spec()], [spec()]];
	assert.deepEqual(unscopedParallelItems(items, specs), []);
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

test("scope entries resolve like the file tools: ~/ goes home, @ and U+3000 are part of the name", () => {
	const out = withScopes([item({ files: ["~/shared.ts", "@lib/b.ts", "@types/", "a\u3000b.ts"], scope: "S." })], [[spec()]]);
	assert.deepEqual(out[0][0].files, [path.join(os.homedir(), "shared.ts"), path.join(work, "@lib/b.ts"), `${path.join(work, "@types")}/`, path.join(work, "a\u3000b.ts")]);
});

test("a files entry written as a mention names the file after the @, unless a folder has the name with it", () => {
	const cwd = tmpDir("xg-mention-");
	for (const dir of ["src", "types", "@types"]) fs.mkdirSync(path.join(cwd, dir));
	const files = (...list) => withScopes([item({ files: list, scope: "S." })], [[spec({ cwd })]])[0][0].files;
	assert.deepEqual(files("@src/a.ts", "@src/", `@${path.join(cwd, "src", "b.ts")}`), [path.join(cwd, "src/a.ts"), `${path.join(cwd, "src")}/`, path.join(cwd, "src/b.ts")]);
	assert.deepEqual(files("@types/a.d.ts", "@new/a.ts"), [path.join(cwd, "@types/a.d.ts"), path.join(cwd, "@new/a.ts")]);
	const named = unscopedParallelItems([item({ files: ["@src/a.ts"] }), item({ description: "Change B", files: ["src/a.ts"] })], [[spec({ cwd })], [spec({ cwd })]]);
	assert.deepEqual(named, ["Change A", "Change B"], "both name one file");
});

test("a files entry typed with another space names the existing file, which is the one an edit opens", () => {
	const cwd = tmpDir("xg-spelling-");
	fs.writeFileSync(path.join(cwd, "Shot 9.41\u202FAM.txt"), "x\n");
	const out = withScopes([item({ files: ["Shot 9.41 AM.txt"], scope: "S." })], [[spec({ cwd })]]);
	assert.deepEqual(out[0][0].files, [path.join(cwd, "Shot 9.41\u202FAM.txt")]);
});

test("@types/ and types/ are two folders to parallel parts", () => {
	const named = (a, b) => unscopedParallelItems([item({ files: [a] }), item({ description: "Change B", files: [b] })], [[spec()], [spec()]]);
	assert.deepEqual(named("@types/a.d.ts", "types/a.d.ts"), []);
	assert.deepEqual(named("@types/a.d.ts", "@types/"), ["Change A", "Change B"], "one folder around the other's file");
});
