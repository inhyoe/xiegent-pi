// Spec Requirement R2 (private design notes): every child `pi` process
// runs with `--no-skills`, so the discovered skill list (~14k chars, 29 skills) is not in its prompt.
// The flag must appear exactly once for a new session, a resume, and with session persistence off,
// and the arguments that were there before must keep their values.
import assert from "node:assert/strict";
import { test } from "node:test";

import { childSpawnArgs } from "../extensions/xiegent-task/child-run.ts";

const base = (over = {}) => ({
	label: "l",
	target: "agent:devops",
	prompt: "p",
	systemPrompt: "s",
	tools: ["read"],
	cwd: "/work",
	timeoutMs: 1000,
	...over,
});

const count = (args, flag) => args.filter((a) => a === flag).length;
const valueOf = (args, flag) => args[args.indexOf(flag) + 1];

// The three specs of the scenarios below: a new session, a resume, and no session directory.
const fresh = () => base({ session: { dir: "/sessions", id: "task-abc" } });
const resume = () => base({ session: { dir: "/sessions", id: "task-new", resume: "/sessions/2026_task-old.jsonl" } });
const noSession = () => base();

test("R2.1 a new child gets --no-skills exactly once", () => {
	const args = childSpawnArgs(fresh(), "/tmp/system.md", ["read", "ask_lead"]);
	assert.equal(count(args, "--no-skills"), 1, `a new child must get --no-skills once: ${args.join(" ")}`);
});

test("R2.2 a resume gets --no-skills exactly once and keeps --session <file>", () => {
	const args = childSpawnArgs(resume(), "/tmp/system.md", ["read"]);
	assert.equal(count(args, "--no-skills"), 1, `a resumed child must get --no-skills once: ${args.join(" ")}`);
	assert.equal(valueOf(args, "--session"), "/sessions/2026_task-old.jsonl", `a resume must keep --session: ${args.join(" ")}`);
	assert.ok(!args.includes("--session-id"), `a resumed child must not claim a new id: ${args.join(" ")}`);
});

test("R2.3 without a session directory both --no-session and --no-skills are present", () => {
	const args = childSpawnArgs(noSession(), "/tmp/system.md", ["read"]);
	assert.ok(args.includes("--no-session"), `resume off must keep --no-session: ${args.join(" ")}`);
	assert.equal(count(args, "--no-skills"), 1, `resume off must still get --no-skills once: ${args.join(" ")}`);
});

test("R2.4 the existing arguments keep their values in all three cases", () => {
	const tools = ["read", "ask_lead"];
	const cases = [
		["new", fresh()],
		["resume", resume()],
		["no session", noSession()],
	];
	for (const [name, spec] of cases) {
		const args = childSpawnArgs(spec, "/tmp/system.md", tools);
		assert.deepEqual(args.slice(0, 2), ["--mode", "rpc"], `${name}: --mode rpc must stay first: ${args.join(" ")}`);
		assert.equal(valueOf(args, "--tools"), "read,ask_lead", `${name}: --tools must keep its value: ${args.join(" ")}`);
		assert.equal(count(args, "--tools"), 1, `${name}: --tools must appear once: ${args.join(" ")}`);
		assert.equal(valueOf(args, "--append-system-prompt"), "/tmp/system.md", `${name}: --append-system-prompt must keep its value: ${args.join(" ")}`);
		assert.equal(count(args, "--append-system-prompt"), 1, `${name}: --append-system-prompt must appear once: ${args.join(" ")}`);
	}
});

test("R2 model and thinking arguments still follow the prompt argument", () => {
	const spec = base({ session: { dir: "/sessions", id: "task-abc" }, model: "example-sdk/model-a", thinking: "high" });
	const args = childSpawnArgs(spec, "/tmp/system.md", ["read"]);
	assert.equal(valueOf(args, "--model"), "example-sdk/model-a");
	assert.equal(valueOf(args, "--thinking"), "high");
	// The scope is the child's own model, so enabledModels entries without a login print no startup warning.
	assert.equal(valueOf(args, "--models"), "example-sdk/model-a");
	assert.ok(!childSpawnArgs(base(), "/tmp/system.md", ["read"]).includes("--models"), "a child without a model keeps the settings scope it picks its model from");
	assert.equal(args.indexOf("--no-skills"), args.indexOf("--tools") - 1, `--no-skills sits right after the session arguments and before --tools: ${args.join(" ")}`);
});
