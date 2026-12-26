// Brief guard (docs/specs/2026-11-16-delegation-brief-design.md R1-R5): a delegation prompt
// with a missing or empty required field starts anyway, and the lead gets one note that names the field.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildChecksFailurePrompt, buildInvalidVerdictRetryPrompt, buildJevRecheckPrompt, buildReviewerFindingsPrompt, buildReviewerPrompt, buildTreeChangedPrompt } from "../extensions/xiegent-task/auto-review.ts";
import { BRIEF_FIX_FIELDS, BRIEF_FOLLOWUP_FIELDS, briefFollowupMissing, briefGuardViolations, briefRequiredFields, followupFileExtension, followupScopeViolations } from "../extensions/xiegent-task/pre-guards.ts";
import { pendingQuestions, postQuestion } from "../extensions/shared/task-mailbox.ts";
import { getGitLifecycleState } from "../extensions/shared/git-lifecycle.ts";
import { parseTaskConfig } from "../extensions/xiegent-task/spec.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

delete process.env.XIEGENT_BRIEF_GUARD; // hermetic-env turns it off for other suites; this suite tests it on
tmpHome("xg-brief-guard-home-");

const COMMON = ["목적", "확인된 사실", "범위", "예산", "종료 조건", "출력 계약"];
/** A filled prompt for `role` (or a category) from the code's own field list; field lists are pinned by R1-1/R2 tests. */
function filledPrompt(role, { omit = [], empty = [], values = {} } = {}) {
	const item = role ? { subagent_type: role } : { category: "quick" };
	return briefRequiredFields(item)
		.filter((f) => !omit.includes(f))
		.map((f) => (empty.includes(f) ? `[${f}]` : `[${f}] ${values[f] ?? "내용"}`))
		.join("\n");
}
const commonPrompt = () => COMMON.map((f) => `[${f}] 내용`).join("\n");
const one = (prompt, over = {}) => [{ description: "작업", prompt, subagent_type: "devops", ...over }];

test("R1-1: skill template field sets equal the code's required fields per role", () => {
	const skill = fs.readFileSync(new URL("../skills/delegation-brief/SKILL.md", import.meta.url), "utf8").split(/\r\n|\n/);
	const formLabels = (heading) => {
		const i = skill.indexOf(heading);
		assert.ok(i >= 0, `heading ${heading}`);
		const labels = [];
		let inFence = false;
		for (let j = i + 1; j < skill.length && !skill[j].startsWith("## "); j++) {
			if (skill[j].startsWith("```")) { if (inFence) break; inFence = true; continue; }
			const m = inFence && skill[j].match(/^\[([^\]]+)\]/);
			if (m) labels.push(m[1]);
		}
		return new Set(labels);
	};
	const common = formLabels("## New task (every role)");
	assert.deepEqual(common, new Set(["Purpose", "Scope", "Stop conditions", "Output contract"]));
	// A role group adds one field, named in the first sentence of its section: Add `[Field]`.
	const added = new Map();
	for (const [i, line] of skill.entries()) {
		const field = line.startsWith("## ") && /^Add `\[([^\]]+)\]`/.exec(skill[i + 1] ?? "")?.[1];
		if (field) for (const [, roles] of line.matchAll(/\(([^)]+)\)/g)) for (const role of roles.split(",")) added.set(role.trim(), field);
	}
	assert.deepEqual(Object.fromEntries(added), { backend: "Requirements", frontend: "Requirements", planner: "Requirements", designer: "Requirements", reviewer: "Acceptance criteria", "security-reviewer": "Acceptance criteria" });
	for (const role of ["debugger", "devops", "qa", "explore", "librarian", ...added.keys()]) {
		assert.deepEqual(new Set(briefRequiredFields({ subagent_type: role })), new Set([...common, ...(added.has(role) ? [added.get(role)] : [])]), role);
	}
	assert.deepEqual(formLabels("## Fix and follow-up (`task_send`, `resume`)"), new Set(BRIEF_FOLLOWUP_FIELDS));
	assert.deepEqual(BRIEF_FIX_FIELDS, ["Finding", "Reproduction", "Fix scope", "Completion criteria"], "the old fix form still counts");
});

test("R1-2: prompt-standards rule 11 names the delegation-brief input contract", () => {
	const doc = fs.readFileSync(new URL("../docs/prompt-standards.md", import.meta.url), "utf8");
	const rule11 = doc.split(/\r\n|\n/).find((l) => l.startsWith("11.")) ?? "";
	assert.match(rule11, /skills\/delegation-brief/);
	assert.match(rule11, /입력 계약/);
});

test("R2-1: a role field that is missing is named; explore and librarian need only the common fields", () => {
	for (const [role, field] of [["reviewer", "Acceptance criteria"], ["backend", "Requirements"]]) {
		assert.deepEqual(briefGuardViolations(one(commonPrompt(), { subagent_type: role })).map((v) => v.missing), [[field]], role);
	}
	for (const role of ["explore", "librarian"]) assert.deepEqual(briefGuardViolations(one(commonPrompt(), { subagent_type: role })), [], role);
});

test("every old label, English or Korean, still starts a field instead of filling the one above it", () => {
	const old = [
		"Verified facts", "Budget", "Requirements", "Tests", "Edge cases", "Environment", "Evidence criteria", "Fixed structure", "Acceptance criteria", "Finding", "Reproduction", "Fix scope", "Completion criteria",
		"확인된 사실", "예산", "요구사항 원문", "시험", "깨질 입력", "실행 환경", "증거 조건", "정해진 구조", "승인 기준", "Finding 원문", "재현 프로브", "고칠 범위", "완료 조건",
	];
	for (const label of old) {
		const prompt = `[목적] 내용\n[범위]\n[${label}] 내용\n[종료 조건] 내용\n[출력 계약] 내용`;
		assert.deepEqual(briefGuardViolations(one(prompt)).map((v) => v.missing), [["Scope"]], label);
	}
	assert.deepEqual(briefGuardViolations(one(`${commonPrompt()}\n[요구사항 원문] 내용`, { subagent_type: "backend" })), [], "a Korean brief is read as filled");
});

test("R2-2: devops with only the common fields passes; a category also needs only common fields", () => {
	assert.deepEqual(briefGuardViolations(one(commonPrompt())), []);
	assert.deepEqual(briefGuardViolations([{ description: "작업", prompt: commonPrompt(), category: "quick" }]), []);
});

test("R2-3: [Requirements] 없음 with a reason counts as filled", () => {
	const prompt = filledPrompt("backend", { values: { Requirements: "없음 - 문서 오탈자만 고침" } });
	assert.deepEqual(briefGuardViolations(one(prompt, { subagent_type: "backend" })), []);
});

test("R3-2: placeholders (TODO, TBD, -, …, ..., ?) alone are an empty field", () => {
	for (const p of ["TODO", "TBD", "-", "…", "...", "?"]) {
		const prompt = filledPrompt("devops", { values: { Scope: p } });
		const out = briefGuardViolations(one(prompt));
		assert.equal(out.length, 1, `placeholder ${p}`);
		assert.ok(out[0].missing.includes("Scope"), `placeholder ${p}: ${JSON.stringify(out[0].missing)}`);
	}
});

test("R3-2 regression: a bullet-only body (`* `, `+ `, `- `) is an empty field", () => {
	for (const bullet of ["*", "+", "-"]) {
		const prompt = filledPrompt("backend").replace("[Stop conditions] 내용", `[Stop conditions]\n${bullet} `);
		const out = briefGuardViolations(one(prompt, { subagent_type: "backend" }));
		assert.equal(out.length, 1, `bullet ${bullet}`);
		assert.deepEqual(out[0].missing, ["Stop conditions"], `bullet ${bullet}`);
	}
});

test("R3-3: a label mid-line is not a field", () => {
	const prompt = commonPrompt().replace("[목적] 내용", "리뷰 인용: 중간에 있는 [목적] 은 칸이 아니다");
	const out = briefGuardViolations(one(prompt));
	assert.equal(out.length, 1);
	assert.deepEqual(out[0].missing, ["Purpose"]);
});

test("깨질 입력: full-width and unknown labels are not fields", () => {
	for (const label of ["【목적】", "［목적］", "[Goal]"]) {
		const prompt = commonPrompt().replace("[목적] 내용", `${label} 내용`);
		const out = briefGuardViolations(one(prompt));
		assert.equal(out.length, 1, label);
		assert.ok(out[0].missing.includes("Purpose"), label);
	}
});

test("R3-4: bullet, heading and indented prefixes with an optional colon count as fields", () => {
	const prompt = [
		"- [목적]: 내용",
		"### [확인된 사실]",
		"내용",
		"  [범위] 내용",
		"* [예산]: 내용",
		"## [종료 조건] 내용",
		"[출력 계약]: 내용",
	].join("\n");
	assert.deepEqual(briefGuardViolations(one(prompt)), []);
});

test("R3: a duplicated field counts when one occurrence has content", () => {
	assert.deepEqual(briefGuardViolations(one(`[목적]\n${commonPrompt()}`)), []);
});

const formPrompt = (fields) => fields.map((f) => `[${f}] 내용`).join("\n");

test("R3-6: a resume item with only the R7 follow-up form passes; a field-less resume is refused", () => {
	assert.deepEqual(briefGuardViolations(one(formPrompt(BRIEF_FOLLOWUP_FIELDS), { resume: "t1@12345678", subagent_type: "backend" })), []);
	assert.deepEqual(briefGuardViolations(one(formPrompt(BRIEF_FIX_FIELDS), { resume: "t1@12345678", subagent_type: "backend" })), []);
	assert.equal(briefGuardViolations(one("계속해줘", { resume: "t1@12345678" })).length, 1);
});

test("a new task accepts `Purpose:` labels at the start of a line as well as `[Purpose]`", () => {
	const colon = "Purpose: speed up notices.\nScope: task-registry.ts\n- Stop conditions: 30 minutes.\nOutput contract: Done/Verified/Open.";
	assert.deepEqual(briefGuardViolations(one(colon)), []);
	assert.deepEqual(briefGuardViolations(one(colon.replace("Scope:", "[Scope]"))), [], "both styles mix");
	// Still a note: an empty `Purpose:`, a label inside a sentence, or a name that is no field.
	assert.deepEqual(briefGuardViolations(one(colon.replace("Purpose: speed up notices.", "Purpose:")))[0]?.missing, ["Purpose"]);
	assert.deepEqual(briefGuardViolations(one(colon.replace("Purpose: speed up notices.", "We want this. Purpose: speed up notices.")))[0]?.missing, ["Purpose"]);
	assert.deepEqual(briefGuardViolations(one(colon.replace("Purpose: speed up notices.", "Goal: speed up notices.")))[0]?.missing, ["Purpose"]);
});

test("R3-8: an unknown [...] line right after a field label is that field's content, not a boundary", () => {
	const prompt = commonPrompt().replace("[출력 계약] 내용", "[출력 계약]\n[1] 첫 줄은 PASS/FAIL\n[stdout exceeded the limit]");
	assert.deepEqual(briefGuardViolations(one(prompt)), []);
});

test("R7-5: a part of each follow-up form does not add up to a form", () => {
	assert.deepEqual(BRIEF_FOLLOWUP_FIELDS, ["Purpose", "Scope", "Stop conditions"]);
	const prompt = formPrompt([...BRIEF_FOLLOWUP_FIELDS.slice(0, 2), ...BRIEF_FIX_FIELDS.slice(0, 3)]);
	assert.ok(briefFollowupMissing(prompt).length > 0);
	assert.equal(briefGuardViolations(one(prompt, { resume: "t1@12345678" })).length, 1);
});

test("R6-1: buildReviewerPrompt fills the reviewer form, with or without allowed files, and for a spec review", () => {
	for (const over of [{ allowedFiles: ["a.ts"], scope: "part A" }, {}, { implTarget: "agent:planner", allowedFiles: ["spec.md"] }]) {
		const prompt = buildReviewerPrompt({ effectiveContract: "Do X.", round: 1, checksSummary: "checks: none", gitRaw: "M a.ts", implOutput: "Done\n[목적]\n[출력 계약]", ...over });
		assert.ok(prompt.startsWith("[Effective Requirement Contract]"));
		assert.ok(prompt.includes("\n\n[Scope & Checks Contract]"));
		assert.ok(prompt.includes("first non-empty line"));
		assert.deepEqual(briefGuardViolations([{ description: "리뷰", prompt, subagent_type: "reviewer" }]), [], JSON.stringify(over));
	}
});

test("R6-2: the FAIL relay and the checks-failure prompt fill the fix form and keep their old lines", () => {
	for (const over of [{ allowedFiles: ["a.ts"], scope: "part A" }, {}]) {
		const relay = buildReviewerFindingsPrompt("FAIL\na.ts:1 broken\n[목적]\n[완료 조건]", 1, over);
		assert.ok(relay.includes("Fix all blocking findings"));
		assert.deepEqual(briefFollowupMissing(relay), []);
	}
	const checks = buildChecksFailurePrompt([{ command: "npm test", reason: "exit 1", output: "boom [고칠 범위]", code: 1 }], 1, 1);
	assert.ok(checks.includes("The deterministic checks failed"));
	assert.ok(checks.includes("npm test"));
	assert.deepEqual(briefFollowupMissing(checks), []);
});

test("R6-4: the three re-check messages fill the follow-up form and keep their old lines", () => {
	for (const over of [{ allowedFiles: ["a.ts"], scope: "part A" }, {}]) {
		const jev = buildJevRecheckPrompt(over);
		assert.ok(jev.includes("jev:check"));
		assert.deepEqual(briefFollowupMissing(jev), []);
		const tree = buildTreeChangedPrompt("M a.ts", over);
		assert.ok(tree.includes("The working tree changed during review"));
		assert.deepEqual(briefFollowupMissing(tree), []);
		const retry = buildInvalidVerdictRetryPrompt(over);
		assert.ok(retry.includes("did not start with PASS or FAIL alone on the first non-empty line"));
		assert.deepEqual(briefFollowupMissing(retry), []);
	}
});

test("R3-7: CRLF line endings pass like LF", () => {
	assert.deepEqual(briefGuardViolations(one(commonPrompt().replaceAll("\n", "\r\n"))), []);
});

test("깨질 입력: an empty template inside a code fence is still empty", () => {
	const prompt = "```text\n" + COMMON.map((f) => `[${f}]`).join("\n") + "\n```";
	const out = briefGuardViolations(one(prompt));
	assert.equal(out.length, 1);
	assert.deepEqual(out[0].missing, briefRequiredFields({}));
});

test("R5/default: the guard is on by default, and briefGuard:false turns it off", () => {
	assert.notEqual(parseTaskConfig({}).config.briefGuard, false);
	assert.equal(briefGuardViolations(one(filledPrompt("devops", { empty: ["Stop conditions"] }))).length, 1);
	assert.equal(parseTaskConfig({ briefGuard: false }).config.briefGuard, false);
	assert.deepEqual(briefGuardViolations(one(filledPrompt("devops", { empty: ["Stop conditions"] })), false), []);
});

// ---- wiring: R3-1, R3-5, R4-1, R5-1 through the real task tool (pattern from tests/parallel-guard.test.mjs) ----

process.env.XIEGENT_DIFFICULTY = "off";

const tmp = tmpDir("xg-brief-guard-");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });
const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir);
const BASE_CONFIG = { agents: { backend: { model: "p/m" }, devops: { model: "p/m" }, reviewer: { model: "p/m" } }, retries: 0 };
const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean) : []);
// The fake child writes its spawn line once node is up, later than state "running" (child-run.ts sets it before the spawn).
// Wait for the lines of the children just started, so a later `before` count cannot pick one up late.
async function untilSpawns(n) {
	for (let i = 0; i < 200 && spawns().length < n; i++) await new Promise((r) => setTimeout(r, 25));
	assert.ok(spawns().length >= n, `expected ${n} spawn lines, got ${spawns().length}`);
}
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	`import fs from "node:fs";
import path from "node:path";
fs.appendFileSync(process.env.XG_SPAWN_LOG, "spawn\\n");
const args = process.argv;
const sdir = args[args.indexOf("--session-dir") + 1];
const sid = args.includes("--session-id") ? args[args.indexOf("--session-id") + 1] : undefined;
if (args.includes("--session-dir") && sid) { fs.mkdirSync(sdir, { recursive: true }); fs.writeFileSync(path.join(sdir, sid + ".jsonl"), "{}\\n"); }
const ref = args[args.indexOf("--model") + 1] ?? "p/m";
const cut = ref.indexOf("/");
const message = { role: "assistant", content: [{ type: "text", text: "Done: fake child ran\\nVerified: fake\\nOpen: none" }], stopReason: "stop", provider: ref.slice(0, cut), model: ref.slice(cut + 1), usage: { input: 1, output: 1 } };
// Ends with the test run: a runner that is killed cannot stop its children.
const runner = process.ppid;
const stay = () => setInterval(() => { try { process.kill(runner, 0); } catch { process.exit(1); } }, 1000);
if (process.env.XG_FAKE_HANG) stay(); else {
process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");
if (process.env.XG_FAKE_IDLE) { process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n"); process.stdin.on("data", () => {}); stay(); }
}
`,
);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
process.argv[1] = child;
delete globalThis[Symbol.for("xiegent.task.handoff")];
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

async function instance(config = BASE_CONFIG, ctxOver = {}) {
	fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify(config));
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const handlers = {};
	const tools = {};
	const completions = new EventEmitter();
	const notified = new Set();
	factory({
		on: (e, h) => ((handlers[e] ??= []).push(h), () => {}),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage(message) {
			if (message.customType !== "xiegent-task:completion") return;
			for (const task of message.details.tasks) {
				notified.add(task.id);
				completions.emit(task.id);
			}
		},
	});
	const waitForCompletion = async (state) => {
		if (!notified.has(state.id)) await once(completions, state.id, { signal: AbortSignal.timeout(30_000) });
		assert.equal(state.status, "completed");
	};
	const ctx = { hasUI: false, mode: "print", ui: undefined, cwd: tmp, modelRegistry: { findOfType: () => undefined, classify: async () => ({ answers: {}, stopReason: "stop" }) }, ...ctxOver };
	const toolCall = async (toolName, input) => {
		for (const h of handlers.tool_call ?? []) {
			const r = await h({ toolName, input }, ctx);
			if (r?.block) return r;
		}
		return undefined;
	};
	const toolResult = async (toolName, input) => {
		for (const h of handlers.tool_result ?? []) {
			const r = await h({ toolName, input, content: [{ type: "text", text: "ok" }], details: {} }, ctx);
			if (r?.content) return r.content;
		}
		return undefined;
	};
	return { waitForCompletion, toolResult, run: (params) => tools.task.execute("call", params, undefined, undefined, ctx), send: (params) => tools.task_send.execute("call", params), cancel: (task_id) => tools.task_cancel.execute("call", { task_id }), close: (task_id) => tools.task_close.execute("call", { task_id }), toolCall, tools };
}

const reason = "one connected change; parts cannot run apart";
const emptyFieldPrompt = filledPrompt("backend", { empty: ["Stop conditions"] });

const noteLines = (res) => res.content[0].text.split("\n").filter((l) => l.startsWith("note: "));

test("R3-1: a backend task with an empty [종료 조건] starts, and one note names the item and the field", async () => {
	const t = await instance();
	const before = spawns().length;
	const res = await t.run({ description: "구현 작업", prompt: emptyFieldPrompt, subagent_type: "backend", single_reason: reason });
	assert.equal(spawns().length, before + 1);
	assert.equal(res.details.children[0].status, "completed");
	assert.deepEqual(noteLines(res), ['note: brief "구현 작업" (backend): missing or empty: [Stop conditions]']);
});

test("R3-5: one incomplete brief in a batch of 3 starts all three and notes only that item", async () => {
	const t = await instance();
	const before = spawns().length;
	const res = await t.run({
		tasks: [
			{ description: "좋은 작업 하나", prompt: filledPrompt("devops"), subagent_type: "devops", files: ["a.ts"], scope: "a" },
			{ description: "틀린 작업", prompt: emptyFieldPrompt, subagent_type: "backend", files: ["b.ts"], scope: "b" },
			{ description: "좋은 작업 둘", prompt: filledPrompt("devops"), subagent_type: "devops", files: ["c.ts"], scope: "c" },
		],
	});
	assert.equal(spawns().length, before + 3);
	assert.deepEqual(noteLines(res), ['note: brief "틀린 작업" (backend): missing or empty: [Stop conditions]']);
});

test("R4-1: two empty fields of one item share one note line", async () => {
	const t = await instance();
	const before = spawns().length;
	const prompt = filledPrompt("reviewer", { empty: ["Scope", "Acceptance criteria"] });
	const res = await t.run({ description: "리뷰 작업", prompt, subagent_type: "reviewer", single_reason: reason });
	assert.equal(spawns().length, before + 1);
	assert.deepEqual(noteLines(res), ['note: brief "리뷰 작업" (reviewer): missing or empty: [Scope], [Acceptance criteria]']);
});

test("an empty prompt and an unknown role stay errors that start nothing", async () => {
	const t = await instance();
	const before = spawns().length;
	await assert.rejects(t.run({ description: "빈 작업", prompt: "", subagent_type: "backend", single_reason: reason }), /prompt/i);
	await assert.rejects(t.run({ description: "모르는 역할", prompt: filledPrompt("backend"), subagent_type: "nobody", single_reason: reason }), /nobody/);
	assert.equal(spawns().length, before);
});

test("a parallel editor without files starts with one note and sees what the others named", async () => {
	const t = await instance();
	const before = spawns().length;
	const res = await t.run({
		tasks: [
			{ description: "파일 있음", prompt: filledPrompt("devops"), subagent_type: "devops", files: ["src/a.ts"], scope: "a only" },
			{ description: "파일 없음", prompt: filledPrompt("devops"), subagent_type: "devops" },
		],
	});
	assert.equal(spawns().length, before + 2);
	assert.deepEqual(noteLines(res), ['note: parallel editing tasks that may reach the same files: "파일 없음"; each was told which files the others named']);
	const [named, bare] = res.details.children.map((c) => c.prompt);
	const line = "Other tasks edit the same repository at the same time. Files they named: src/a.ts.";
	assert.ok(bare.includes(line), bare);
	assert.ok(!named.includes(line), named);
});

test("R5-1: XIEGENT_BRIEF_GUARD=off lets the same empty-field prompt spawn a child", async () => {
	process.env.XIEGENT_BRIEF_GUARD = "off";
	try {
		const t = await instance();
		const before = spawns().length;
		const res = await t.run({ description: "구현 작업", prompt: emptyFieldPrompt, subagent_type: "backend", single_reason: reason });
		assert.equal(spawns().length, before + 1);
		assert.equal(res.details.children[0].status, "completed");
	} finally {
		delete process.env.XIEGENT_BRIEF_GUARD;
	}
});

test("R5: config briefGuard:false lets the same empty-field prompt spawn a child", async () => {
	const t = await instance({ ...BASE_CONFIG, briefGuard: false });
	const before = spawns().length;
	const res = await t.run({ description: "구현 작업", prompt: emptyFieldPrompt, subagent_type: "backend", single_reason: reason });
	assert.equal(spawns().length, before + 1);
	assert.equal(res.details.children[0].status, "completed");
});

test("R1: the task tool's prompt description points at the delegation-brief fields", async () => {
	const t = await instance();
	assert.match(JSON.stringify(t.tools.task.parameters), /skills\/delegation-brief\/SKILL\.md/);
});

test("the task tool tells the lead that a reviewer fixes the blocking defects it finds", async () => {
	const t = await instance();
	assert.match(t.tools.task.description, /^- reviewer: .*\bfix the blocking defects it finds\.$/m);
});

test("R7-1: a resume item whose prompt is only 이어서 해 starts with a note", async () => {
	const t = await instance();
	const res = await t.run({ description: "첫 작업", prompt: filledPrompt("devops"), subagent_type: "devops", single_reason: reason });
	const key = res.details.children[0].resumeKey;
	assert.ok(key, "the finished child must record a resume key");
	const before = spawns().length;
	const again = await t.run({ description: "이어가기", prompt: "이어서 해", resume: key, subagent_type: "devops", single_reason: reason });
	assert.equal(spawns().length, before + 1);
	assert.equal(again.details.children[0].target, "agent:devops");
	const notes = noteLines(again);
	assert.equal(notes.length, 1, notes.join("\n"));
	assert.ok(notes[0].startsWith('note: brief "이어가기" (devops): missing or empty: [Finding]') && notes[0].includes("[Purpose]"), notes[0]);
	await assert.rejects(t.run({ description: "이어가기", prompt: "이어서 해", resume: key, subagent_type: "backend", single_reason: reason }), /a resume cannot change its role/);
	assert.equal(spawns().length, before + 1);
});

test("a batch item without a role inherits the call's subagent_type; a batch with no role anywhere is still refused", async () => {
	const t = await bgInstance();
	const before = spawns().length;
	const res = await t.run({ subagent_type: "devops", tasks: [{ description: "첫째", prompt: filledPrompt("devops") }, { description: "둘째", prompt: filledPrompt("devops"), subagent_type: "devops" }] });
	assert.deepEqual(res.details.children.map((s) => s.target), ["agent:devops", "agent:devops"]);
	await untilSpawns(before + 2);
	await assert.rejects(t.run({ tasks: [{ description: "첫째", prompt: filledPrompt("devops") }] }), /Give exactly one of subagent_type or category/);
	await assert.rejects(t.run({ subagent_type: "devops", category: "quick", tasks: [{ description: "첫째", prompt: filledPrompt("devops") }] }), /Give exactly one of subagent_type or category/);
	assert.equal(spawns().length, before + 2);
});

test("timeout_minutes sets the run limit, items inherit the call's value, and out of range is clamped with one note", async () => {
	const t = await bgInstance();
	const before = spawns().length;
	process.env.XG_FAKE_HANG = "1";
	const started = [];
	try {
		const res = await t.run({ subagent_type: "devops", timeout_minutes: 45, tasks: [{ description: "더 길게", prompt: filledPrompt("devops") }, { description: "너무 길게", prompt: filledPrompt("devops"), timeout_minutes: 90 }, { description: "기본", prompt: filledPrompt("devops"), timeout_minutes: 0.4 }] });
		started.push(...res.details.children);
		await untilSpawns(before + 3);
		const limits = res.details.children.map((s) => (s.runDeadlineAt - s.runStartedAt) / 60_000);
		assert.deepEqual(limits, [45, 60, 1]);
		assert.deepEqual(noteLines(res).filter((l) => l.includes("timeout_minutes")), ['note: "너무 길게": timeout_minutes 90 set to 60 (whole minutes, 1 to 60)', 'note: "기본": timeout_minutes 0.4 set to 1 (whole minutes, 1 to 60)']);
		const plain = await t.run({ description: "설정값", prompt: filledPrompt("devops"), subagent_type: "devops" });
		await untilSpawns(before + 4);
		const s = plain.details.children[0];
		started.push(s);
		assert.equal((s.runDeadlineAt - s.runStartedAt) / 60_000, 20, "without it the configured limit stays");
	} finally {
		delete process.env.XG_FAKE_HANG;
		for (const c of started) await t.cancel(c.id);
	}
});

async function runningDevops(t) {
	const pre = spawns().length;
	process.env.XG_FAKE_HANG = "1";
	try {
		const res = await t.run({ description: "도는 작업", prompt: filledPrompt("devops"), subagent_type: "devops", single_reason: reason });
		await untilSpawns(pre + 1);
		return res.details.children[0];
	} finally {
		delete process.env.XG_FAKE_HANG;
	}
}
const bgInstance = () => instance(BASE_CONFIG, { hasUI: true, mode: "tui" });

test("R7-4: a task_send gets no brief note: the child already has the context", async () => {
	const t = await bgInstance();
	const state = await runningDevops(t);
	try {
		for (const message of ["그냥 계속해", "Purpose: finish the fix.\nScope: extensions/a.ts\nStop conditions: 10 minutes."]) {
			const res = await t.send({ task_id: state.id, message });
			assert.match(res.content[0].text, /Sent to running|Follow-up started|Queued for/);
			assert.deepEqual(noteLines(res), [], res.content[0].text);
		}
	} finally {
		await t.cancel(state.id);
	}
});

test("R7 regression: a field-less task_send to a closed task returns the closed text with the previous answer, not a brief error", async () => {
	const t = await bgInstance();
	const res = await t.run({ description: "닫힐 작업", prompt: filledPrompt("devops"), subagent_type: "devops", single_reason: reason });
	const state = res.details.children[0];
	for (let i = 0; i < 100 && state.status !== "completed"; i++) await new Promise((r) => setTimeout(r, 50));
	assert.equal(state.status, "completed");
	await t.close(state.id);
	const before = spawns().length;
	const out = await t.send({ task_id: state.id, message: "계속해" });
	assert.match(out.content[0].text, /is closed; (?:continue it with task resume: "[^"]+"|it cannot be continued)/);
	assert.match(out.content[0].text, /Previous answer:/);
	assert.match(out.content[0].text, /fake child ran/);
	assert.doesNotMatch(out.content[0].text, /Brief guard/);
	assert.equal(spawns().length, before);
});

test("R7-2: a task_send with the fix form filled passes the brief guard", async () => {
	const t = await bgInstance();
	const state = await runningDevops(t);
	try {
		const res = await t.send({ task_id: state.id, message: formPrompt(BRIEF_FIX_FIELDS) });
		assert.doesNotMatch(res.content[0].text, /Brief guard/);
		assert.match(res.content[0].text, /Sent to running|Follow-up started|Queued for/);
	} finally {
		await t.cancel(state.id);
	}
});

test("R7-3: a field-less answer to a pending question is delivered as that answer", async () => {
	const t = await bgInstance();
	const state = await runningDevops(t);
	try {
		assert.ok(state.mailbox, "the child state must carry its mailbox dir");
		fs.mkdirSync(path.join(state.mailbox, "questions"), { recursive: true });
		const qid = postQuestion(state.mailbox, "그대로 진행할까요?");
		const res = await t.send({ task_id: state.id, message: "예, 그렇게 해" });
		assert.match(res.content[0].text, new RegExp(`Answered question ${qid}`));
		assert.deepEqual(pendingQuestions(state.mailbox), []);
	} finally {
		await t.cancel(state.id);
	}
});

async function plantedLoop(t) {
	const pre = spawns().length;
	process.env.XG_FAKE_HANG = "1";
	let res;
	try {
		res = await t.run({
			tasks: [
				{ description: "구현 작업", prompt: filledPrompt("backend"), subagent_type: "backend" },
				{ description: "리뷰 작업", prompt: filledPrompt("reviewer"), subagent_type: "reviewer" },
			],
		});
		await untilSpawns(pre + 2);
	} finally {
		delete process.env.XG_FAKE_HANG;
	}
	const [impl, rev] = res.details.children;
	const { getAutoReviewState } = await import(pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "auto-review.ts")).href);
	const loop = {
		implId: impl.id, implTarget: "agent:backend", gen: 1, cwdReal: tmp, cwd: tmp, effectiveContract: "Do X.", leadAdditions: [],
		relookUsed: false, phase: "reviewing", lastPhaseChangeAt: Date.now(), round: 1, checksFailStreak: 0, jevRetryUsed: false,
		verdictRetryUsed: false, revId: rev.id, cumulativeImplRuns: 0, cumulativeRevRuns: 0, cumulativeTokens: 0, cumulativeCostUsd: 0, activeElapsedMs: 0,
	};
	const state = getAutoReviewState();
	const prevLoop = state.loops.get(impl.id);
	state.loops.set(impl.id, loop);
	const cleanup = async () => {
		if (prevLoop) state.loops.set(impl.id, prevLoop); else state.loops.delete(impl.id);
		if (loop.wallTimer) loop.wallTimer.clearTimer(loop.wallTimer.handle);
		await t.cancel(impl.id);
		await t.cancel(rev.id);
	};
	return { impl, rev, loop, cleanup };
}

test("R7-6: in a loop, a field-less answer to the reviewer's question sent to the implementer id is delivered unchanged", async () => {
	const t = await bgInstance();
	const { impl, rev, cleanup } = await plantedLoop(t);
	try {
		assert.ok(rev.mailbox);
		fs.mkdirSync(path.join(rev.mailbox, "questions"), { recursive: true });
		const qid = postQuestion(rev.mailbox, "이 기준으로 볼까요?");
		const res = await t.send({ task_id: impl.id, message: "예, 그렇게 해" });
		assert.match(res.content[0].text, new RegExp(`Answered question ${qid}`));
		assert.deepEqual(pendingQuestions(rev.mailbox), []);
	} finally {
		await cleanup();
	}
});

test("R7-7: a field-less loop intervention enters the loop without a brief note", async () => {
	const t = await bgInstance();
	const { impl, loop, cleanup } = await plantedLoop(t);
	try {
		const res = await t.send({ task_id: impl.id, message: "방향을 바꿔" });
		assert.match(res.content[0].text, /Applied lead instruction/);
		assert.equal(noteLines(res).length, 0, res.content[0].text);
		assert.ok(loop.leadAdditions.length > 0);
	} finally {
		await cleanup();
	}
});

test("R8-1: a Plan Agent call without [요구사항 원문] is not blocked; its result carries the note", async () => {
	const t = await instance();
	const input = { prompt: commonPrompt(), subagent_type: "Plan" };
	assert.equal(await t.toolResult("Agent", { ...input, subagent_type: "Explore" }), undefined, "Explore needs only the common fields");
	assert.equal(await t.toolCall("Agent", input), undefined);
	assert.equal(await t.toolCall("Agent", { prompt: "이어서 해", resume: "abc" }), undefined);
	const content = await t.toolResult("Agent", input);
	assert.deepEqual(content.map((c) => c.text), ["ok", "note: brief: missing or empty: [Requirements]"]);
});

test("R8-2: a steer_subagent message is never blocked; only an incomplete one gets a note", async () => {
	const t = await instance();
	assert.equal(await t.toolCall("steer_subagent", { message: "계속해" }), undefined);
	assert.match((await t.toolResult("steer_subagent", { message: "계속해" })).at(-1).text, /^note: brief: missing or empty: \[Finding\]/);
	assert.equal(await t.toolResult("steer_subagent", { message: formPrompt(BRIEF_FOLLOWUP_FIELDS) }), undefined);
});

test("R8-4: SubagentWorkflow is not blocked while the guard is on", async () => {
	const t = await instance();
	for (const input of [{ script: "x" }, { scriptPath: "x.js" }, { name: "w" }]) assert.equal(await t.toolCall("SubagentWorkflow", input), undefined, JSON.stringify(input));
});

test("R8-3: XIEGENT_BRIEF_GUARD=off blocks none of Agent, steer_subagent or SubagentWorkflow", async () => {
	const t = await instance();
	process.env.XIEGENT_BRIEF_GUARD = "off";
	try {
		assert.equal(await t.toolCall("Agent", { prompt: "칸 없음", subagent_type: "Explore" }), undefined);
		assert.equal(await t.toolCall("steer_subagent", { message: "계속해" }), undefined);
		assert.equal(await t.toolCall("SubagentWorkflow", { script: "x" }), undefined);
	} finally {
		delete process.env.XIEGENT_BRIEF_GUARD;
	}
});

const withField = (role, name, value) => filledPrompt(role, { values: { [name]: value } });
const reasonOf = (out) => out[0].missing.join("\n");

test("brief content: budget minutes and re-search phrases are not judged any more", () => {
	assert.deepEqual(briefGuardViolations(one(commonPrompt().replace("[예산] 내용", "[Budget] 120 minutes"))), []);
	assert.deepEqual(briefGuardViolations(one(withField("planner", "Requirements", "직접 찾아 쓴다. search again"), { subagent_type: "planner" })), []);
});

test("brief adb: a debugger adb command is noted; prose, qa and backend pass", () => {
	for (const cmd of ["adb shell dumpsys", "`adb logcat -d`", "adb devices", "adb install a.apk", "adb exec-out screencap", "adb pull /sdcard/a", "adb push a /sdcard/", "adb -s emulator-5560 shell dumpsys", "adb -s R3CR123 logcat -d", "adb -d pull /sdcard/a", "adb -e exec-out screencap"]) {
		const out = briefGuardViolations(one(withField("debugger", "Scope", cmd), { subagent_type: "debugger" }));
		assert.equal(out.length, 1, cmd);
		assert.match(reasonOf(out), /Split device reads into a qa task/);
	}
	assert.deepEqual(briefGuardViolations(one(withField("debugger", "Scope", "실기 확인은 qa가 adb로 한다"), { subagent_type: "debugger" })), []);
	assert.deepEqual(briefGuardViolations(one(withField("debugger", "Scope", "qa가 adb -s serial로 확인한다"), { subagent_type: "debugger" })), []);
	for (const role of ["qa", "backend"]) assert.deepEqual(briefGuardViolations(one(withField(role, "Scope", "adb shell dumpsys"), { subagent_type: role })), [], role);
});

test("brief content checks: only the bad item of a batch is named", () => {
	const out = briefGuardViolations([
		{ description: "좋은", prompt: commonPrompt(), subagent_type: "devops" },
		{ description: "나쁜", prompt: withField("debugger", "Scope", "adb devices"), subagent_type: "debugger" },
	]);
	assert.deepEqual(out.map((v) => v.description), ["나쁜"]);
});

const scopeBrief = (scope, field = "Scope") => `[목적] 이어 하기\n[${field}] ${scope}\n[종료 조건] 끝\n[출력 계약] 보고`;
const FILES = ["extensions/a.ts", "tests/"];
const CWD = path.resolve("/work");
const outside = (scope, files = FILES, cwd = CWD, platform) => followupScopeViolations(scopeBrief(scope), files, cwd, platform);

test("follow-up scope: files and a trailing-slash folder pass; a file outside is named", () => {
	assert.deepEqual(outside("extensions/a.ts 와 tests/x.test.mjs"), []);
	assert.deepEqual(outside("extensions/a.ts, extensions/b.ts"), ["extensions/b.ts"]);
	assert.deepEqual(outside("./tests.mjs"), ["./tests.mjs"], "a folder entry does not allow a sibling sharing its prefix");
});

test("follow-up scope: ./, backslash and absolute paths normalize to the same path", () => {
	assert.deepEqual(outside("./extensions/a.ts extensions\\a.ts tests\\x.test.mjs"), []);
	assert.deepEqual(outside(`${CWD}/extensions/a.ts`), []);
	assert.deepEqual(outside("./extensions/b.ts"), ["./extensions/b.ts"]);
});

test("follow-up scope: a negated or read-only sentence is not judged, a bare file name is not a path", () => {
	assert.deepEqual(outside("extensions/b.ts는 건드리지 않는다."), []);
	assert.deepEqual(outside("extensions/a.ts를 고친다. extensions/b.ts는 읽기만 한다."), []);
	assert.deepEqual(outside("extensions/b.ts 말고 extensions/a.ts\nother/c.ts 제외"), []);
	assert.deepEqual(outside("extensions/b.ts를 고친다"), ["extensions/b.ts"]);
	assert.deepEqual(outside("extensions/a.ts는 건드리지 않는다. extensions/b.ts를 고친다."), ["extensions/b.ts"]);
	assert.deepEqual(outside("index.ts만 바꾼다"), []);
});

test("follow-up scope: English exclusions are not judged either, and a real English write still is", () => {
	assert.deepEqual(outside("extensions/a.ts only. Do not touch extensions/b.ts."), []);
	assert.deepEqual(outside("Edit extensions/a.ts. Leave extensions/b.ts unchanged (read-only)."), []);
	assert.deepEqual(outside("Everything under tests/ except other/c.ts.\nextensions/b.ts is out of scope."), []);
	assert.deepEqual(outside("Fix extensions/a.ts without touching extensions/b.ts."), []);
	assert.deepEqual(outside("Edit extensions/a.ts and extensions/b.ts."), ["extensions/b.ts"]);
	assert.deepEqual(outside("Do not touch extensions/a.ts. Rewrite extensions/b.ts."), ["extensions/b.ts"]);
	assert.deepEqual(outside("Update docs/notes.md with the unexpected result."), ["docs/notes.md"], "a word that only contains a negation is not one");
});

test("follow-up scope: an English sentence that names a write and an exclusion is still judged for the write", () => {
	assert.deepEqual(outside("Edit extensions/b.ts instead of extensions/a.ts"), ["extensions/b.ts"]);
	assert.deepEqual(outside("Update extensions/b.ts and keep extensions/a.ts unchanged."), ["extensions/b.ts"]);
	assert.deepEqual(outside("Edit extensions/b.ts, do not modify extensions/a.ts."), ["extensions/b.ts"]);
	assert.deepEqual(outside("Do not touch extensions/a.ts, but edit extensions/b.ts."), ["extensions/b.ts"]);
	assert.deepEqual(outside("other/c.ts stays unchanged; rewrite extensions/b.ts."), ["extensions/b.ts"]);
	assert.deepEqual(outside("Edit extensions/b.ts and other/c.ts, leaving other/d.ts untouched"), ["extensions/b.ts", "other/c.ts"]);
	assert.deepEqual(outside("Edit extensions/b.ts so it does not import extensions/a.ts"), ["extensions/b.ts"], "a negation that is not about editing excludes nothing");
	assert.deepEqual(outside("Do not touch extensions/b.ts."), []);
	assert.deepEqual(outside("Edit extensions/a.ts, do not modify extensions/b.ts or other/c.ts."), []);
	assert.deepEqual(outside("extensions/b.ts and other/c.ts are read-only."), []);
	assert.deepEqual(outside("Edit extensions/a.ts rather than extensions/b.ts"), []);
});

test("follow-up scope: only actual English exclusion clauses can hide a path", () => {
	const cases = [
		["Do not touch extensions/a.ts but edit extensions/b.ts", "extensions/b.ts"],
		["Edit extensions/b.ts, leaving extensions/a.ts unchanged", "extensions/b.ts"],
		["Don't skip extensions/b.ts", "extensions/b.ts"],
		["Edit extensions/unchanged.ts", "extensions/unchanged.ts"],
		["Edit extensions/except/file.ts and extensions/b.ts", "extensions/except/file.ts", "extensions/b.ts"],
		["Edit extensions/b.ts instead of `extensions/a.ts`", "extensions/b.ts"],
		["Edit extensions/b.ts `unchanged`", "extensions/b.ts"],
		["Do not touch extensions/a.ts and then touch extensions/b.ts", "extensions/b.ts"],
		["Instead of touching extensions/a.ts, please edit extensions/b.ts", "extensions/b.ts"],
		["Edit extensions/b.ts while extensions/a.ts remains unchanged", "extensions/b.ts"],
		["Do not touch extensions/a.ts\nEdit extensions/b.ts", "extensions/b.ts"],
		["Edit extensions/b.ts instead of extensions/a.ts (read-only)", "extensions/b.ts"],
		["Do not touch extensions/a.ts — edit extensions/b.ts", "extensions/b.ts"],
		["Edit extensions/b.ts and other/c.ts instead of `extensions/a.ts`", "extensions/b.ts", "other/c.ts"],
		["Edit extensions/b.ts without touching extensions/a.ts (unchanged)", "extensions/b.ts"],
		["Do not touch extensions/b.ts."],
		["extensions/b.ts must not be changed."],
	];
	assert.deepEqual(cases.map(([brief]) => [brief, ...outside(brief)]), cases);
});

for (const brief of [
	"Update extensions/b.ts to respect the read-only flag.",
	"Fix extensions/b.ts so it handles the unchanged input.",
	"Edit extensions/b.ts to remove the read-only attribute from the helper.",
	"Do not touch other/c.ts, only extensions/b.ts",
]) {
	test(`follow-up scope: preserve the write in "${brief}"`, () => {
		assert.deepEqual(outside(brief), ["extensions/b.ts"]);
	});
}

test("follow-up scope: an exclusion binds only to the adjacent path or list", () => {
	assert.deepEqual(outside("Edit extensions/b.ts, leaving extensions/a.ts unchanged."), ["extensions/b.ts"]);
	assert.deepEqual(outside("Do not touch extensions/b.ts."), []);
	assert.deepEqual(outside("Keep extensions/b.ts read-only and leave other/c.ts as is."), []);
	assert.deepEqual(outside("Leave extensions/b.ts and other/c.ts alone."), []);
	assert.deepEqual(outside("Edit the unchanged input in extensions/b.ts."), ["extensions/b.ts"]);
	assert.deepEqual(outside("Edit extensions/b.ts and leave the read-only flag alone."), ["extensions/b.ts"]);
	assert.deepEqual(outside("Do not change other/c.ts or other/d.ts, only extensions/b.ts."), ["extensions/b.ts"]);
});

for (const predicate of [
	"must stay untouched", "must remain unchanged", "should stay read-only", "needs to stay as is",
	"must not change", "should not change", "will not be changed", "cannot be modified", "cannot be touched",
	"cannot change", "cannot be changed", "has to stay untouched", "have to remain unchanged",
	"will stay unchanged", "shall be read-only",
]) {
	test(`follow-up scope: adjacent modal predicate "${predicate}"`, () => {
		assert.deepEqual(outside(`Edit extensions/b.ts. other/c.ts ${predicate}.`), ["extensions/b.ts"]);
	});
}

for (const tail of [
	"(extensions/a.ts is read-only)", ": extensions/a.ts stays unchanged", "-> extensions/a.ts unchanged",
	"& keep extensions/a.ts unchanged", "so that extensions/a.ts stays unchanged", "yet keep extensions/a.ts unchanged",
	"extensions/a.ts unchanged", "so it must stay read-only", "; it must not change other/c.ts",
]) {
	test(`follow-up scope: preserve the earlier write before "${tail}"`, () => {
		const brief = "Edit extensions/b.ts" + (/^[:;]/.test(tail) ? "" : " ") + tail;
		assert.deepEqual(outside(brief), tail.includes("other/c.ts") ? ["extensions/b.ts", "other/c.ts"] : ["extensions/b.ts"]);
	});
}

for (const predicate of [
	"cannot stay unchanged", "can't stay unchanged", "mustn't stay unchanged", "won't remain unchanged",
	"might stay unchanged", "may remain read-only", "shouldn't stay unchanged", "can stay unchanged",
	"would stay untouched", "could remain read-only",
]) {
	test(`follow-up scope: weak or negated modal "${predicate}" keeps the write`, () => {
		assert.deepEqual(outside(`Edit extensions/b.ts. other/c.ts ${predicate}.`), ["extensions/b.ts", "other/c.ts"]);
	});
}

test("follow-up scope: only the subject of the keep predicate is excluded after a write", () => {
	assert.deepEqual(outside("Update extensions/a.ts and other/c.ts must stay unchanged."), []);
	assert.deepEqual(outside("Update other/c.ts and extensions/a.ts must stay unchanged."), ["other/c.ts"]);
});

test("follow-up scope: case is ignored only on win32", () => {
	assert.deepEqual(outside("Extensions/A.ts", FILES, CWD, "win32"), []);
	assert.deepEqual(outside("Extensions/A.ts", FILES, CWD, "linux"), ["Extensions/A.ts"]);
});

test("follow-up scope: backtick commands, URLs, fences, other fields and non-path words are not paths", () => {
	assert.deepEqual(outside("`node --test other/x.test.mjs` 실행, https://example.com/a/b.html 참고, R2 구간 e.g. 예"), []);
	assert.deepEqual(followupScopeViolations("[목적] other/z.ts\n[범위] extensions/a.ts\n[종료 조건] other/y.ts", FILES, CWD), []);
	assert.deepEqual(followupScopeViolations("[범위]\n```\nother/f.ts\n```\nextensions/a.ts", FILES, CWD), []);
});

test("follow-up scope: a word with an extension outside the files is refused, and [고칠 범위] is checked too", () => {
	assert.deepEqual(outside("src/replycheck.ts의 R2 구간"), ["src/replycheck.ts"]);
	assert.deepEqual(followupScopeViolations(scopeBrief("other/b.ts", "Fix scope"), FILES, CWD), ["other/b.ts"]);
});

test("follow-up scope: no files or no [범위] passes", () => {
	assert.deepEqual(followupScopeViolations(scopeBrief("other/b.ts"), undefined, CWD), []);
	assert.deepEqual(outside("other/b.ts", []), []);
	assert.deepEqual(followupScopeViolations("[목적] other/b.ts", FILES, CWD), []);
});

const notAdded = (id, paths) => `note: not added to the files ${id} may edit: ${paths}; to let it edit them, continue it with resume or start a new task`;
const gitRoot = () => {
	const root = path.join(tmpDir("xg-brief-files-"), "repo");
	fs.mkdirSync(path.join(root, ".git"), { recursive: true });
	return root;
};

test("follow-up scope: task_send is delivered with one note on the paths outside the child's files, brief guard on or off", async () => {
	const t = await instance(BASE_CONFIG, { hasUI: true, mode: "tui", cwd: gitRoot() });
	const start = async (over) => {
		process.env.XG_FAKE_HANG = "1";
		try {
			const res = await t.run({ description: "범위 작업", prompt: filledPrompt("devops"), subagent_type: "devops", ...over });
			await waitForMailbox(res.details.children[0]);
			return res.details.children[0];
		} finally {
			delete process.env.XG_FAKE_HANG;
		}
	};
	const state = await start({ files: ["extensions/a.ts", "tests/"] });
	try {
		const own = await t.send({ task_id: state.id, message: scopeBrief("extensions/a.ts, tests/x.test.mjs") });
		assert.deepEqual(noteLines(own), []);
		for (const guard of [undefined, "off"]) {
			if (guard) process.env.XIEGENT_BRIEF_GUARD = guard;
			try {
				const res = await t.send({ task_id: state.id, message: scopeBrief("extensions/b.ts, ../elsewhere/c.ts, .git/hooks/run.sh") });
				assert.match(res.content[0].text, /Sent to running/);
				assert.deepEqual(noteLines(res), [notAdded(state.id, "extensions/b.ts, ../elsewhere/c.ts, .git/hooks/run.sh")], `guard ${guard}`);
			} finally {
				delete process.env.XIEGENT_BRIEF_GUARD;
			}
		}
		assert.equal(fs.existsSync(path.join(state.mailbox, "files.json")), false, "no file list in a folder the child can write");
	} finally {
		await t.cancel(state.id);
	}
	const free = await start({});
	try {
		assert.deepEqual(noteLines(await t.send({ task_id: free.id, message: scopeBrief("extensions/b.ts") })), [], "a child without a files list has no limit");
	} finally {
		await t.cancel(free.id);
	}
});

test("follow-up scope: a resume extends the files the call gives, else the recorded ones, brief guard on or off", async () => {
	const root = gitRoot();
	const outside = path.join(path.dirname(root), "outside");
	fs.mkdirSync(outside);
	fs.symlinkSync(outside, path.join(root, "link"), "junction");
	const t = await instance(BASE_CONFIG, { cwd: root });
	const first = await t.run({ description: "첫 작업", prompt: filledPrompt("devops"), subagent_type: "devops", files: ["src/a.ts"] });
	const resume = first.details.children[0].resumeKey;
	const allowed = (res) => /Files you may edit: (.*)\. Edits to other files/.exec(res.details.children[0].prompt)[1].split(", ").map((f) => path.relative(root, f).replace(/\\/g, "/"));
	for (const guard of [undefined, "off"]) {
		if (guard) process.env.XIEGENT_BRIEF_GUARD = guard;
		try {
			const given = await t.run({ description: "이어가기", prompt: scopeBrief("src/a.ts"), resume, subagent_type: "devops", files: ["src/c.ts"] });
			assert.deepEqual(allowed(given), ["src/c.ts", "src/a.ts"], `guard ${guard}`);
			assert.ok(noteLines(given).some((l) => /^note: added to the files .* may edit: src\/a\.ts$/.test(l)), given.content[0].text);
			const recorded = await t.run({ description: "이어가기", prompt: scopeBrief("src/b.ts, ../elsewhere/c.ts, .git/config.sh, link/x.ts"), resume, subagent_type: "devops" });
			assert.deepEqual(allowed(recorded), ["src/a.ts", "src/b.ts"], `guard ${guard}`);
			assert.ok(noteLines(recorded).some((l) => l.startsWith("note: not added") && l.endsWith(": ../elsewhere/c.ts, .git/config.sh, link/x.ts")), recorded.content[0].text);
		} finally {
			delete process.env.XIEGENT_BRIEF_GUARD;
		}
	}
});

test("files written as mentions: a resume keeps the mentioned file, and a worktree task gets its own copy of it", async () => {
	const root = gitRoot();
	fs.mkdirSync(path.join(root, "src"), { recursive: true });
	fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
	const g = (...a) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], { cwd: root, stdio: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
	g("init", "-q", "-b", "main");
	g("add", ".");
	g("commit", "-q", "-m", "base");
	const t = await instance(BASE_CONFIG, { cwd: root });
	const allowed = (res) => /Files you may edit: (.*)\. Edits to other files/.exec(res.details.children[0].prompt)[1];
	const first = await t.run({ description: "멘션", prompt: filledPrompt("devops"), subagent_type: "devops", files: ["@src/a.ts"] });
	assert.equal(allowed(first), path.join(root, "src", "a.ts"));
	const again = await t.run({ description: "이어가기", prompt: scopeBrief("src/b.ts"), resume: first.details.children[0].resumeKey, subagent_type: "devops" });
	assert.equal(allowed(again), [path.join(root, "src", "a.ts"), path.join(root, "src", "b.ts")].join(", "));
	const wt = await t.run({ description: "워크트리", prompt: filledPrompt("devops"), subagent_type: "devops", files: [`@${path.join(root, "src", "a.ts")}`], worktree: true });
	assert.equal(allowed(wt), path.join(wt.details.children[0].worktree.path, "src", "a.ts"), "not the shared checkout");
});

test("follow-up scope: an @ path is the folder of that name when there is one, else a mention of the path after the @", () => {
	const root = gitRoot();
	const added = (scope, files) => followupFileExtension(scopeBrief(scope), files, root).added.map((a) => path.relative(root, a.file).replace(/\\/g, "/"));
	fs.mkdirSync(path.join(root, "src"), { recursive: true });
	assert.deepEqual(outside("@src/a.ts", ["src/a.ts"], root), [], "a mention of the child's own file");
	assert.deepEqual(outside("@src/b.ts", ["src/a.ts"], root), ["@src/b.ts"]);
	assert.deepEqual(added("@src/b.ts", ["src/a.ts"]), ["src/b.ts"], "the mentioned file is added, not one under @src");

	fs.mkdirSync(path.join(root, "types"));
	assert.deepEqual(outside("@types/new.d.ts", ["@types/"], root), [], "a folder the child was given and has not made yet");
	fs.mkdirSync(path.join(root, "@types"));
	assert.deepEqual(outside("@types/a.d.ts", ["@types/a.d.ts"], root), []);
	assert.deepEqual(outside("@types/a.d.ts", ["types/a.d.ts"], root), ["@types/a.d.ts"], "types/ is another folder");
	assert.deepEqual(added("@types/a.d.ts", ["src/a.ts"]), ["@types/a.d.ts"]);
});

test("follow-up scope: one-line triple backticks, double backticks and ~/ forms, and a root folder", () => {
	assert.deepEqual(outside("```node --test tests/x.test.mjs``` 그리고 extensions/b.ts"), ["extensions/b.ts"]);
	assert.deepEqual(outside("``extensions/b.ts`` extensions/a.ts"), []);
	assert.deepEqual(outside("~/x/b.ts"), ["~/x/b.ts"]);
	assert.deepEqual(outside("~/x/b.ts", [path.join(os.homedir(), "x", "b.ts")]), []);
	assert.deepEqual(outside("extensions/a.ts", [path.parse(CWD).root]), [], "a root folder covers everything under it");
});

async function waitForMailbox(state) {
	for (let i = 0; i < 100 && !(state.status === "running" && state.mailbox); i++) await new Promise((r) => setTimeout(r, 50));
	assert.ok(state.mailbox);
}

async function waitFor(state, status) {
	for (let i = 0; i < 100 && state.status !== status; i++) await new Promise((r) => setTimeout(r, 50));
	assert.equal(state.status, status);
}

test("follow-up scope: a finished idle-open task keeps its files and the follow-up names the path outside them", async () => {
	const t = await bgInstance();
	process.env.XG_FAKE_IDLE = "1";
	let state;
	try {
		const res = await t.run({ description: "끝난 작업", prompt: filledPrompt("devops"), subagent_type: "devops", files: ["extensions/a.ts"], single_reason: reason });
		state = res.details.children[0];
		await waitFor(state, "completed");
	} finally {
		delete process.env.XG_FAKE_IDLE;
	}
	try {
		const wide = await t.send({ task_id: state.id, message: scopeBrief("extensions/b.ts") });
		assert.match(wide.content[0].text, /Follow-up started/);
		assert.deepEqual(noteLines(wide), [notAdded(state.id, "extensions/b.ts")]);
		const ok = await t.send({ task_id: state.id, message: scopeBrief("extensions/a.ts") });
		assert.doesNotMatch(ok.content[0].text, /Brief guard|closed/);
	} finally {
		await t.close(state.id);
	}
});

test("follow-up scope: with XIEGENT_TASK_RESUME=off a running task's follow-up still names the path outside its files", async () => {
	const prev = process.env.XIEGENT_TASK_RESUME;
	process.env.XIEGENT_TASK_RESUME = "off";
	try {
		const t = await bgInstance();
		process.env.XG_FAKE_HANG = "1";
		let state;
		try {
			const res = await t.run({ description: "저장소 없음", prompt: filledPrompt("devops"), subagent_type: "devops", files: ["extensions/a.ts"], single_reason: reason });
			state = res.details.children[0];
			await waitFor(state, "running");
		} finally {
			delete process.env.XG_FAKE_HANG;
		}
		try {
			await waitForMailbox(state);
			assert.deepEqual(noteLines(await t.send({ task_id: state.id, message: scopeBrief("extensions/b.ts") })), [notAdded(state.id, "extensions/b.ts")]);
		} finally {
			await t.cancel(state.id);
		}
	} finally {
		if (prev === undefined) delete process.env.XIEGENT_TASK_RESUME;
		else process.env.XIEGENT_TASK_RESUME = prev;
	}
});

test("follow-up scope: a worktree task takes the shared-tree path of its own file, and another one is named in a note", async () => {
	const root = path.join(tmpDir("xg-brief-wt-"), "repo").replace(/\\/g, "/");
	fs.mkdirSync(path.join(root, "extensions"), { recursive: true });
	fs.writeFileSync(path.join(root, "extensions", "a.ts"), "export const a = 1;\n");
	const g = (...a) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], { cwd: root, stdio: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
	g("init", "-q", "-b", "main");
	g("add", ".");
	g("commit", "-q", "-m", "base");
	const t = await instance(BASE_CONFIG, { hasUI: true, mode: "tui", cwd: root });
	process.env.XG_FAKE_HANG = "1";
	let state;
	try {
		const res = await t.run({ description: "워크트리 작업", prompt: filledPrompt("backend"), subagent_type: "backend", files: [`${root}/extensions/a.ts`], worktree: true, single_reason: reason });
		state = res.details.children[0];
		await waitFor(state, "running");
	} finally {
		delete process.env.XG_FAKE_HANG;
	}
	try {
		const ok = await t.send({ task_id: state.id, message: scopeBrief(`${root}/extensions/a.ts`) });
		assert.deepEqual(noteLines(ok), []);
		const wide = noteLines(await t.send({ task_id: state.id, message: scopeBrief(`${root}/extensions/b.ts`) }));
		assert.equal(wide.length, 1);
		assert.match(wide[0], /^note: not added to the files t\d+ may edit: .*extensions[\\/]b\.ts; to let it edit them, /);
	} finally {
		await t.cancel(state.id);
	}
});

test("follow-up scope: resuming a worktree task takes the shared-tree path of its own file, and adds another inside its worktree", async () => {
	const root = path.join(tmpDir("xg-brief-wt-resume-"), "repo").replace(/\\/g, "/");
	fs.mkdirSync(path.join(root, "extensions"), { recursive: true });
	fs.writeFileSync(path.join(root, "extensions", "a.ts"), "export const a = 1;\n");
	const g = (...a) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], { cwd: root, stdio: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
	g("init", "-q", "-b", "main");
	g("add", ".");
	g("commit", "-q", "-m", "base");
	const t = await instance(BASE_CONFIG, { hasUI: true, mode: "tui", cwd: root });
	const res = await t.run({ description: "워크트리 작업", prompt: filledPrompt("backend"), subagent_type: "devops", files: [`${root}/extensions/a.ts`], worktree: true, single_reason: reason });
	const state = res.details.children[0];
	// "completed" precedes verification. Until the notification, the previous task can still
	// protect this same worktree and hide whether the resumed idle child holds its own lease.
	await t.waitForCompletion(state);
	const again = (scope) => t.run({ description: "이어가기", prompt: scopeBrief(scope), resume: state.resumeKey, subagent_type: "devops", single_reason: reason });
	await t.close(state.id);
	const checkResume = async (inst, resume) => {
		let resumed;
		process.env.XG_FAKE_IDLE = "1";
		try {
			const ok = await resume(`${root}/extensions/a.ts`);
			assert.equal(ok.details.children.length, 1);
			resumed = ok.details.children[0];
			await inst.waitForCompletion(resumed);
			const wt = state.worktree.path;
			const snap = getGitLifecycleState().taskProvider.snapshot();
			assert.deepEqual({
				promptInWorktree: resumed.prompt.replace(/\\/g, "/").includes(`[Scope] ${wt.replace(/\\/g, "/")}/extensions/a.ts`),
				leasedWhileOpen: snap.paths.includes(wt) && snap.branches.includes(state.worktree.branch),
			}, { promptInWorktree: true, leasedWhileOpen: true });
		} finally {
			delete process.env.XG_FAKE_IDLE;
			if (resumed) await inst.close(resumed.id);
		}
		assert.ok(!getGitLifecycleState().taskProvider.snapshot().paths.includes(state.worktree.path));
	};
	await checkResume(t, again);
	// A new extension instance has no task list: the worktree must come from the stored record.
	const t2 = await instance(BASE_CONFIG, { hasUI: true, mode: "tui", cwd: root });
	const cross = (scope) => t2.run({ description: "이어가기", prompt: scopeBrief(scope), resume: state.resumeKey, cwd: state.cwd, subagent_type: "devops", single_reason: reason });
	const wide = await cross(`${root}/extensions/b.ts, ${root}/../elsewhere/c.ts`);
	await t2.waitForCompletion(wide.details.children[0]);
	const allowed = /Files you may edit: (.*)\. Edits to other files/.exec(wide.details.children[0].prompt)[1].split(", ");
	assert.deepEqual(allowed.map((f) => path.relative(state.worktree.path, f)), [path.join("extensions", "a.ts"), path.join("extensions", "b.ts")]);
	const notes = noteLines(wide);
	assert.equal(notes.length, 2, wide.content[0].text);
	assert.match(notes[0], /^note: added to the files .* may edit: .*extensions[\\/]b\.ts$/);
	assert.match(notes[1], /^note: not added .*elsewhere\/c\.ts$/);
	await checkResume(t2, cross);
});
