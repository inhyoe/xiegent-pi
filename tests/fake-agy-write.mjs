// Fake agy for the write (R2) and resume (R3) tests, shaped like the stream-json of agy 1.5.21 (phase-0 capture, 2026-12-07).
// The child env is built from an empty map, so the fake reads nothing from env: its plan, log and state are files next to the
// script (plan.json, log.jsonl, state.json, usage.json). Run it with node (resolveAgyBin does this for a .mjs).
import fs from "node:fs";
import path from "node:path";
import { usageStart, USAGE_END } from "./fake-agy-usage.mjs";

const SCRIPT = `import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
const DIR = path.dirname(fileURLToPath(import.meta.url));
const readJson = (name, fallback) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, name), "utf8")); } catch { return fallback; } };
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const argValue = (flag) => { const i = process.argv.indexOf(flag); return i < 0 ? undefined : process.argv[i + 1]; };
const ZERO_USAGE = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
%USAGE_START%
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
let content = null;
try {
	const msg = JSON.parse(input.split("\\n").find((l) => l.trim()) ?? "");
	if (msg && msg.event === "user" && typeof msg.message?.content === "string" && msg.message.content !== "") content = msg.message.content;
} catch {}
fs.appendFileSync(path.join(DIR, "log.jsonl"), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), envKeys: Object.keys(process.env).sort(), depth: process.env.PI_TASK_DEPTH ?? null, stdinContent: content }) + "\\n");
const state = readJson("state.json", {});
const plans = readJson("plan.json", {});
let plan = Array.isArray(plans) ? plans[Object.keys(state).length] ?? {} : plans;
if (plans.reviewStages) {
	const turns = fs.readFileSync(path.join(DIR, "log.jsonl"), "utf8").trim().split("\\n").map(l => JSON.parse(l));
	const writes = turns.filter(r => r.argv.includes("accept-edits")).length;
	const stage = argValue("--mode") === "accept-edits" ? plans.reviewStages.repair : content?.includes("Narrow read-only re-check:") ? plans.reviewStages.narrow : plans.reviewStages.judge;
	plan = Array.isArray(stage) ? stage[Math.min(writes - 1, stage.length - 1)] : stage;
}
const resume = argValue("--conversation");
const hasResume = process.argv.includes("--conversation");
const fail = (id, error) => {
	out({ event: "result", result: { conversation_id: id, status: "ERROR", response: "", error, duration_seconds: 0, num_turns: 0, usage: ZERO_USAGE, finished_reason: "error" } });
	process.exit(1);
};
if (hasResume && !Object.hasOwn(state, resume ?? "")) fail(resume ?? "", "conversation " + JSON.stringify(resume ?? "") + " not found");
if (content === null) fail("", "no user message on stdin");
const id = hasResume ? resume : (plan.conversationId ?? randomUUID());
const numTurns = (state[id] ?? 0) + 1;
// A relative write stays inside cwd: no ".." way out, and no existing link (symlink or junction) on the way that leads
// outside. An absolute path is the plan's deliberate outside write (a child breaking the rules) and is not checked.
const realCwd = fs.realpathSync(process.cwd());
const within = (p) => {
	const r = path.relative(realCwd, p);
	return r === "" || (r !== ".." && !r.startsWith(".." + path.sep) && !path.isAbsolute(r));
};
for (const a of plan.actions ?? []) {
	if (!a.write || path.isAbsolute(a.write.path)) continue;
	const target = path.resolve(process.cwd(), a.write.path);
	const rel = path.relative(process.cwd(), target);
	if (rel === "" || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) fail(id, "relative path escapes cwd: " + a.write.path);
	let anc = target;
	while (!fs.existsSync(anc) && path.dirname(anc) !== anc) anc = path.dirname(anc);
	let linked = false;
	try { linked = fs.lstatSync(target).isSymbolicLink(); } catch {}
	if (linked || !within(fs.realpathSync(anc))) fail(id, "relative path escapes cwd through a link: " + a.write.path);
}
out({ event: "init", conversation_id: id, init: { model: argValue("--model") ?? "", cwd: process.cwd(), tools: Array.from({ length: 60 }, (_, i) => (i === 0 ? "write_file" : "tool_" + i)), permission_mode: argValue("--mode") ?? "default" } });
if (plan.stderr) process.stderr.write(plan.stderr);
let step = 1;
out({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "planner_response", conversation_id: id } });
for (const a of plan.actions ?? []) {
	if (!a.write) continue;
	const target = path.resolve(process.cwd(), a.write.path);
	step++;
	out({ event: "step_update", step_update: { step_index: step, state: "ACTIVE", step_type: "tool", tool_name: "write_file", conversation_id: id } });
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, a.write.content ?? "");
	out({ event: "step_update", step_update: { step_index: step, state: "DONE", step_type: "tool", tool_name: "write_file", duration_seconds: 0.1, tool_info: { name: "write_file", parameters: { TargetFile: target }, output: "ok" }, conversation_id: id } });
}
for (const text of plan.answers ?? []) {
	step++;
	out({ event: "step_update", step_update: { step_index: step, step_type: "agent_response", state: "ACTIVE", text_delta: text } });
	out({ event: "step_update", step_update: { step_index: step, step_type: "agent_response", state: "DONE", text_delta: "" } });
}
if (plan.delayMs) await sleep(plan.delayMs);
state[id] = numTurns;
fs.writeFileSync(path.join(DIR, "state.json"), JSON.stringify(state));
const result = { conversation_id: id, status: plan.status ?? "SUCCESS", response: plan.response ?? "done", error: "", duration_seconds: 0.5, num_turns: numTurns, usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 }, finished_reason: "stop" };
if (Array.isArray(plan.denied) && plan.denied.length) result.denied_actions = plan.denied;
out({ event: "result", result });
process.exitCode = plan.exitCode ?? 0;
%USAGE_END%
`;

/** Writes the fake into `dir` and returns its path plus helpers that set the plan and read what the fake recorded. */
export function makeFakeAgyWrite(dirArg) {
	const dir = path.resolve(dirArg);
	fs.mkdirSync(dir, { recursive: true });
	const bin = path.join(dir, "fake-agy-write.mjs");
	fs.writeFileSync(
		bin,
		SCRIPT.replace("%USAGE_START%", () => usageStart(path.join(dir, "usage.json"))).replace("%USAGE_END%", () => USAGE_END),
	);
	const readJson = (name, fallback) => {
		try {
			return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
		} catch {
			return fallback;
		}
	};
	return {
		bin,
		setPlan: (plan) => fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan)),
		readLog: () =>
			fs.existsSync(path.join(dir, "log.jsonl"))
				? fs.readFileSync(path.join(dir, "log.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
				: [],
		readState: () => readJson("state.json", {}),
	};
}
